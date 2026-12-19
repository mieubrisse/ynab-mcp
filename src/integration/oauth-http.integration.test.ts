import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer, request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { serveHttp } from "../http.js";
import { extractAuthorizationCode, login } from "../login.js";
import { createAppContext, createMcpServer } from "../server.js";
import { CacheManager, MAX_CACHED_BUDGETS } from "../ynab/cache.js";
import { YnabClient } from "../ynab/client.js";
import {
  type OAuthClientConfig,
  OAuthTokenProvider,
  RefreshTokenFile,
} from "../ynab/oauth.js";
import { FakeBudgetBuilder } from "./fake-ynab/builder.js";
import {
  createFakeYnabServer,
  type FakeYnabServer,
} from "./fake-ynab/server.js";
import { FakeYnabState } from "./fake-ynab/state.js";
import { seedStandardBudget } from "./seed.js";

const REDIRECT_URI = "https://localhost/signed-in";
const SCOPE_REFUSAL = {
  error: { id: "403.3", name: "unauthorized_scope", detail: "Read-only" },
};

function portOf(server: Server): number {
  return (server.address() as AddressInfo).port;
}

async function closeServer(server: Server): Promise<void> {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
}

/** YNAB's token endpoint: every refresh rotates, and retires the old token. */
class FakeTokenEndpoint {
  readonly requests: URLSearchParams[] = [];
  validRefreshToken = "refresh-0";
  expiresInSeconds = 7200;
  extraFields: Record<string, unknown> = {};
  omitRefreshToken = false;
  beforeResponse: () => Promise<void> = async () => {};
  private issued = 0;
  private server!: Server;

  async start(): Promise<void> {
    this.server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const params = new URLSearchParams(Buffer.concat(chunks).toString());
      this.requests.push(params);
      res.setHeader("Content-Type", "application/json");
      if (
        params.get("grant_type") === "refresh_token" &&
        params.get("refresh_token") !== this.validRefreshToken
      ) {
        res.statusCode = 400;
        res.end(JSON.stringify({ error: "invalid_grant" }));
        return;
      }
      await this.beforeResponse();
      this.issued += 1;
      if (!this.omitRefreshToken) {
        this.validRefreshToken = `refresh-${this.issued}`;
      }
      res.end(
        JSON.stringify({
          access_token: `access-${this.issued}`,
          token_type: "bearer",
          expires_in: this.expiresInSeconds,
          ...(this.omitRefreshToken
            ? {}
            : { refresh_token: this.validRefreshToken }),
          ...this.extraFields,
        }),
      );
    });
    await new Promise<void>((resolve) =>
      this.server.listen(0, "127.0.0.1", resolve),
    );
  }

  get client(): OAuthClientConfig {
    return {
      clientId: "client-id",
      clientSecret: "client-secret",
      oauthUrl: `http://127.0.0.1:${portOf(this.server)}`,
    };
  }

  close(): Promise<void> {
    return closeServer(this.server);
  }
}

let directory: string;
let tokenFilePath: string;
let tokenFile: RefreshTokenFile;
let endpoint: FakeTokenEndpoint;
let ynab: FakeYnabServer;
let state: FakeYnabState;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "ynab-oauth-"));
  tokenFilePath = join(directory, "refresh-token");
  tokenFile = new RefreshTokenFile(tokenFilePath);
  endpoint = new FakeTokenEndpoint();
  await endpoint.start();
  state = new FakeYnabState();
  seedStandardBudget(new FakeBudgetBuilder(state, "budget-1"));
  ynab = await createFakeYnabServer(state);
});

afterEach(async () => {
  vi.useRealTimers();
  await ynab.close();
  await endpoint.close();
  await rm(directory, { recursive: true, force: true });
});

describe("OAuthTokenProvider", () => {
  it("refreshes once for concurrent callers and saves the rotated token", async () => {
    await writeFile(tokenFilePath, "refresh-0\n");
    const provider = new OAuthTokenProvider(endpoint.client, tokenFile);

    const tokens = await Promise.all([
      provider.getAccessToken(),
      provider.getAccessToken(),
    ]);

    expect(tokens).toEqual(["access-1", "access-1"]);
    expect(await provider.getAccessToken()).toBe("access-1");
    expect(endpoint.requests).toHaveLength(1);
    expect(await tokenFile.read()).toBe("refresh-1");
    expect((await stat(tokenFilePath)).mode & 0o777).toBe(0o600);
  });

  it("refreshes again before the access token expires", async () => {
    await writeFile(tokenFilePath, "refresh-0");
    const provider = new OAuthTokenProvider(endpoint.client, tokenFile);
    await provider.getAccessToken();

    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 7200 * 1000 - 60_000);

    expect(await provider.getAccessToken()).toBe("access-2");
    expect(await tokenFile.read()).toBe("refresh-2");
  });

  it("keeps the stored token when YNAB does not send a new one", async () => {
    await writeFile(tokenFilePath, "refresh-0");
    endpoint.omitRefreshToken = true;
    await new OAuthTokenProvider(endpoint.client, tokenFile).getAccessToken();
    expect(await tokenFile.read()).toBe("refresh-0");
  });

  it("says who must act when there is no sign-in or it has lapsed, then recovers", async () => {
    const provider = new OAuthTokenProvider(endpoint.client, tokenFile);
    await expect(provider.getAccessToken()).rejects.toThrow(
      /not signed in to YNAB yet/,
    );

    await writeFile(tokenFilePath, "revoked-token");
    const refusal = await provider.getAccessToken().catch(String);
    expect(refusal).toMatch(/must run this server's login command again/);
    expect(refusal).not.toMatch(/revoked-token|client-secret/);

    await writeFile(tokenFilePath, "refresh-0");
    expect(await provider.getAccessToken()).toBe("access-1");
  });

  it("does not refresh on every call when tokens are short-lived", async () => {
    await writeFile(tokenFilePath, "refresh-0");
    endpoint.expiresInSeconds = 60;
    const provider = new OAuthTokenProvider(endpoint.client, tokenFile);
    await provider.getAccessToken();
    await provider.getAccessToken();
    expect(endpoint.requests).toHaveLength(1);
  });

  it("never echoes a token that cannot be a header", async () => {
    await writeFile(tokenFilePath, "refresh-0");
    endpoint.extraFields = { access_token: "SECRET\nx" };
    const refusal = await new OAuthTokenProvider(endpoint.client, tokenFile)
      .getAccessToken()
      .catch(String);
    expect(refusal).toMatch(/malformed access token/);
    expect(refusal).not.toMatch(/SECRET/);
  });

  it("leaves a sign-in that arrived during a refresh in place", async () => {
    await writeFile(tokenFilePath, "refresh-0");
    const provider = new OAuthTokenProvider(endpoint.client, tokenFile);
    endpoint.beforeResponse = () => writeFile(tokenFilePath, "newer-sign-in");
    await provider.getAccessToken();
    expect(await tokenFile.read()).toBe("newer-sign-in");
  });

  it("refuses a token whose stated scope is wider than read-only", async () => {
    await writeFile(tokenFilePath, "refresh-0");
    endpoint.extraFields = { scope: "public" };
    await expect(
      new OAuthTokenProvider(endpoint.client, tokenFile).getAccessToken(),
    ).rejects.toThrow(/refusing to use the token/);
  });
});

describe("login", () => {
  let challenge: string | null;

  const runLogin = async (): Promise<string[]> => {
    const printed: string[] = [];
    await login({
      client: endpoint.client,
      redirectUri: REDIRECT_URI,
      apiUrl: ynab.url,
      refreshTokenFile: tokenFile,
      print: (line) => printed.push(line),
      readRedirectedUrl: async () => {
        const url = printed.find((line) => line.includes("/authorize?"));
        const params = new URL(url ?? "").searchParams;
        expect(params.get("scope")).toBe("read-only");
        expect(params.get("code_challenge_method")).toBe("S256");
        challenge = params.get("code_challenge");
        return `${REDIRECT_URI}?code=the-code&state=${params.get("state")}\n`;
      },
    });
    return printed;
  };

  it("stores the refreshed token once YNAB refuses a write for scope", async () => {
    ynab.injectFault({ method: "POST", status: 403, body: SCOPE_REFUSAL });
    const fetchSpy = vi.spyOn(globalThis, "fetch");

    const printed = await runLogin();

    const probe = fetchSpy.mock.calls.find(([url]) =>
      String(url).startsWith(ynab.url),
    );
    fetchSpy.mockRestore();
    expect(new Headers(probe?.[1]?.headers).get("Authorization")).toBe(
      "Bearer access-2",
    );

    expect(endpoint.requests.map((r) => r.get("grant_type"))).toEqual([
      "authorization_code",
      "refresh_token",
    ]);
    const verifier = endpoint.requests[0].get("code_verifier") ?? "";
    expect(createHash("sha256").update(verifier).digest("base64url")).toBe(
      challenge,
    );
    expect(await tokenFile.read()).toBe("refresh-2");
    expect(printed.join("\n")).not.toMatch(/access-|refresh-\d|client-secret/);
  });

  it.each([
    [404, { error: { id: "404.2", name: "resource_not_found" } }],
    [403, { error: { id: "403.1", name: "subscription_lapsed" } }],
  ])("stores nothing when the write is refused for another reason (%i)", async (status, body) => {
    ynab.injectFault({ method: "POST", status, body });
    await expect(runLogin()).rejects.toThrow(/Nothing was stored/);
    await expect(stat(tokenFilePath)).rejects.toThrow(/ENOENT/);
  });

  it("rejects a pasted address from another attempt, a denial, or junk", () => {
    const extract = (url: string) => extractAuthorizationCode(url, "s1");
    expect(() => extract(`${REDIRECT_URI}?code=c&state=s2`)).toThrow(
      /different sign-in/,
    );
    expect(() => extract(`${REDIRECT_URI}?error=access_denied`)).toThrow(
      /access_denied/,
    );
    expect(() => extract("the-code")).toThrow(/not an address/);
    expect(extract(`${REDIRECT_URI}?code=c&state=s1`)).toBe("c");
  });
});

describe("read-only mode refuses anything but GET", () => {
  it("stops a write that skips the operation-level check", async () => {
    const client = new YnabClient("fake-token", ynab.url, { readOnly: true });
    const { api } = client as unknown as {
      api: {
        transactions: {
          deleteTransaction(plan: string, id: string): Promise<unknown>;
        };
      };
    };
    const requestsBefore = ynab.stats.totalRequests;
    await expect(
      api.transactions.deleteTransaction("budget-1", "tx-1"),
    ).rejects.toThrow(/Refused to send a 'DELETE' request/);
    expect(ynab.stats.totalRequests).toBe(requestsBefore);
  });
});

describe("HTTP service", () => {
  let http: Server;
  let url: URL;

  beforeEach(async () => {
    await writeFile(tokenFilePath, "refresh-0");
    const context = createAppContext({
      accessToken: new OAuthTokenProvider(endpoint.client, tokenFile),
      endpointUrl: ynab.url,
      dataDirectory: directory,
      readOnly: true,
    });
    http = await serveHttp(0, () => createMcpServer(context, "1.2.3"));
    url = new URL(`http://localhost:${portOf(http)}/mcp`);
  });

  afterEach(() => closeServer(http));

  const connect = async (): Promise<Client> => {
    const client = new Client({ name: "test-client", version: "1.0" });
    await client.connect(new StreamableHTTPClientTransport(url));
    return client;
  };

  const rawStatus = (
    headers: Record<string, string>,
    path = "/mcp",
    method = "POST",
  ): Promise<number | undefined> =>
    new Promise((resolve, reject) => {
      const req = request(
        { host: "127.0.0.1", port: url.port, path, method, headers },
        (res) => {
          res.resume();
          resolve(res.statusCode);
        },
      );
      req.on("error", reject);
      req.end("{}");
    });

  it("serves reads to several clients from one cache and refuses writes", async () => {
    const [first, second] = await Promise.all([connect(), connect()]);
    expect(first.getInstructions()).toMatch(/^READ-ONLY/);

    const names = (await first.listTools()).tools.map((tool) => tool.name);
    expect(names).toContain("search_transactions");
    expect(names).not.toContain("create_transactions");

    const read = { name: "list_budgets", arguments: {} };
    const result = JSON.stringify(await first.callTool(read));
    expect(result).toContain("budget-1");
    const requestsAfterFirstRead = ynab.stats.totalRequests;
    expect(JSON.stringify(await second.callTool(read))).toBe(result);
    expect(ynab.stats.totalRequests).toBe(requestsAfterFirstRead);

    const write = await first.callTool({
      name: "delete_transactions",
      arguments: { transaction_ids: ["tx-1"] },
    });
    expect(write.isError).toBe(true);
    await Promise.all([first.close(), second.close()]);
  });

  it("turns away web pages, other hosts, other paths and other methods", async () => {
    const host = url.host;
    expect(await rawStatus({ host: "evil.example" })).toBe(403);
    expect(await rawStatus({ host, origin: "https://evil.example" })).toBe(403);
    expect(await rawStatus({ host }, "/other")).toBe(404);
    expect(await rawStatus({ host }, "/mcp", "GET")).toBe(405);
  });

  it("recovers within one call when YNAB stops honouring the token", async () => {
    const client = await connect();
    const sync = { name: "sync_budget_data", arguments: {} };
    expect((await client.callTool(sync)).isError).toBeFalsy();
    ynab.injectFault({ status: 401, times: 1 });
    expect((await client.callTool(sync)).isError).toBeFalsy();
    expect(endpoint.requests).toHaveLength(2);
    await client.close();
  });

  it("does not spend the rate limit on calls that never reached YNAB", async () => {
    await rm(tokenFilePath);
    const client = await connect();
    const read = { name: "list_budgets", arguments: {} };
    for (let i = 0; i < 200; i++) {
      expect(JSON.stringify(await client.callTool(read))).toMatch(
        /not signed in to YNAB yet/,
      );
    }
    await writeFile(tokenFilePath, "refresh-0");
    expect((await client.callTool(read)).isError).toBeFalsy();
    await client.close();
  });

  it("refuses an oversized or malformed body and caps connections", async () => {
    const post = (body: string) =>
      fetch(url, { method: "POST", body }).then((res) => res.status);
    expect(await post(JSON.stringify("x".repeat(2 * 1024 * 1024)))).toBe(413);
    expect(await post("{")).toBe(400);
    expect(http.maxConnections).toBe(100);
  });

  it("keeps no unbounded state for budget ids that do not exist", async () => {
    const client = new YnabClient("fake-token", ynab.url, { readOnly: true });
    await expect(client.getAccounts("x".repeat(101))).rejects.toThrow(
      /36-character UUID/,
    );
    const cache = new CacheManager();
    const first = cache.getBudgetCache("0");
    for (let i = 1; i <= MAX_CACHED_BUDGETS; i++) cache.getBudgetCache(`${i}`);
    expect(cache.getBudgetCache("0")).not.toBe(first);
  });

  it("listens on loopback only", () => {
    expect((http.address() as AddressInfo).address).toBe("127.0.0.1");
  });
});

describe("last-used budget", () => {
  const withNewerBudget = async (readOnly: boolean): Promise<string> => {
    const client = new YnabClient("fake-token", "http://unused", { readOnly });
    const listBudgets = vi.spyOn(client, "listBudgets");
    const budget = (id: string, last_modified_on: string) =>
      ({ id, name: id, last_modified_on }) as Awaited<
        ReturnType<YnabClient["listBudgets"]>
      >[number];
    listBudgets.mockResolvedValue([budget("old", "2026-01-01")]);
    expect(await client.resolveRealBudgetId()).toBe("old");
    listBudgets.mockResolvedValue([
      budget("old", "2026-01-01"),
      budget("new", "2026-02-01"),
    ]);
    const resolved = await client.resolveRealBudgetId();
    expect(client.resolveBudgetId()).toBe(resolved);
    return resolved;
  };

  it("follows the budget list in read-only mode and stays pinned otherwise", async () => {
    expect(await withNewerBudget(true)).toBe("new");
    expect(await withNewerBudget(false)).toBe("old");
  });
});

it("writes the refresh token file whole, leaving no temporary behind", async () => {
  await tokenFile.write("abc");
  expect(await readFile(tokenFilePath, "utf-8")).toBe("abc\n");
  await expect(stat(`${tokenFilePath}.tmp`)).rejects.toThrow(/ENOENT/);
});
