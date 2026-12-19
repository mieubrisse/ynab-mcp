#!/usr/bin/env node

import { readFile } from "node:fs/promises";
import { createInterface } from "node:readline/promises";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { BASE_PATH } from "ynab";

import { serveHttp } from "./http.js";
import { login } from "./login.js";
import {
  type CreateServerOptions,
  createAppContext,
  createMcpServer,
  createYnabMcpServer,
} from "./server.js";
// Compiled in rather than read from package.json at runtime: this server runs
// with no filesystem access, and a require() of package.json is a file read.
import { SERVER_VERSION } from "./version.js";
import {
  DEFAULT_OAUTH_URL,
  type OAuthClientConfig,
  OAuthTokenProvider,
  RefreshTokenFile,
} from "./ynab/oauth.js";

// Commands, rather than variables that switch modes: the stdio server runs under
// a sandbox that names every variable it may read, and reading one more would
// stop it at startup.
const LOGIN_COMMAND = "login";
const SERVE_HTTP_COMMAND = "serve-http";

function parseTtlSecondsEnv(
  name: string,
  value: string | undefined,
): number | undefined {
  if (value === undefined) {
    return undefined;
  }

  const seconds = Number(value);
  if (!Number.isFinite(seconds) || seconds <= 0) {
    throw new Error(
      `Invalid ${name} value "${value}". Use a positive number of seconds.`,
    );
  }

  return seconds * 1000;
}

function parsePositiveIntEnv(
  name: string,
  value: string | undefined,
): number | undefined {
  if (value === undefined) {
    return undefined;
  }

  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(
      `Invalid ${name} value "${value}". Use a positive whole number.`,
    );
  }

  return parsed;
}

function parseBooleanEnv(
  name: string,
  value: string | undefined,
): boolean | undefined {
  if (value === undefined) {
    return undefined;
  }

  if (value === "true" || value === "1") {
    return true;
  }

  if (value === "false" || value === "0") {
    return false;
  }

  throw new Error(
    `Invalid ${name} value "${value}". Use "true", "false", "1", or "0".`,
  );
}

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`${name} is not set.`);
  }
  return value;
}

/**
 * The OAuth client comes from files, not variables, so a service manager can
 * hand it over without it showing in the process's environment.
 */
async function readOAuthClient(): Promise<OAuthClientConfig> {
  const readSecretFile = async (name: string): Promise<string> =>
    (await readFile(requireEnv(name), "utf-8")).trim();
  return {
    clientId: await readSecretFile("YNAB_OAUTH_CLIENT_ID_FILE"),
    clientSecret: await readSecretFile("YNAB_OAUTH_CLIENT_SECRET_FILE"),
    oauthUrl: process.env.YNAB_OAUTH_URL ?? DEFAULT_OAUTH_URL,
  };
}

async function runLogin(): Promise<void> {
  const terminal = createInterface({
    input: process.stdin,
    output: process.stdout,
  });
  // Without this, Ctrl-C or Ctrl-D at the prompt leaves the question forever
  // unanswered and the process exits 0, as if the sign-in had worked.
  const cancelled = new Promise<never>((_resolve, reject) => {
    terminal.once("close", () =>
      reject(new Error("Sign-in cancelled; nothing was stored.")),
    );
  });
  cancelled.catch(() => {});
  try {
    await login({
      client: await readOAuthClient(),
      redirectUri: requireEnv("YNAB_OAUTH_REDIRECT_URI"),
      apiUrl: process.env.YNAB_API_URL ?? BASE_PATH,
      refreshTokenFile: new RefreshTokenFile(
        requireEnv("YNAB_OAUTH_REFRESH_TOKEN_FILE"),
      ),
      print: (line) => process.stdout.write(`${line}\n`),
      readRedirectedUrl: () => Promise.race([terminal.question(""), cancelled]),
    });
  } finally {
    terminal.close();
  }
}

/**
 * The shared, long-lived server. Always read-only: any process on the machine
 * can call the port, so it never offers writes.
 */
async function runHttpServer(): Promise<void> {
  const port = parsePositiveIntEnv(
    "YNAB_MCP_HTTP_PORT",
    requireEnv("YNAB_MCP_HTTP_PORT"),
  ) as number;
  const tokenProvider = new OAuthTokenProvider(
    await readOAuthClient(),
    new RefreshTokenFile(requireEnv("YNAB_OAUTH_REFRESH_TOKEN_FILE")),
  );
  const context = createAppContext({
    ...readCommonOptions(),
    accessToken: tokenProvider,
    readOnly: true,
  });
  await serveHttp(port, () => createMcpServer(context, SERVER_VERSION));
  process.stderr.write(`Serving MCP on 127.0.0.1:${port}, read-only\n`);
}

async function runStdioServer(): Promise<void> {
  const accessToken = process.env.YNAB_ACCESS_TOKEN;
  if (!accessToken) {
    throw new Error(
      "YNAB_ACCESS_TOKEN is not set. This server expects the token to be " +
        "injected into its environment at launch, so it never passes through " +
        "a config file or a caller.",
    );
  }

  const { server } = createYnabMcpServer({
    ...readCommonOptions(),
    accessToken,
    version: SERVER_VERSION,
    readOnly:
      parseBooleanEnv("YNAB_READ_ONLY", process.env.YNAB_READ_ONLY) ?? false,
  });

  const transport = new StdioServerTransport();
  await server.connect(transport);
}

function readCommonOptions(): Pick<
  CreateServerOptions,
  | "endpointUrl"
  | "dataDirectory"
  | "cacheTtlMs"
  | "pastMonthCacheTtlMs"
  | "undoHistoryLimit"
> {
  // Where undo history is kept. Deliberately REQUIRED with no default: the
  // obvious fallback is a shared path under the home directory, and a shared
  // undo store lets one agent's undo history be read and rewritten by another
  // agent working a different task. The launcher supplies a directory unique to
  // the calling session, and the Deno sandbox grants write access to that
  // directory and nothing else.
  const dataDirectory = process.env.YNAB_MCP_DATA_DIR;
  if (!dataDirectory) {
    throw new Error(
      "YNAB_MCP_DATA_DIR is not set. It must name a directory private to this " +
        "session, where undo history is stored. There is no default on purpose: " +
        "a shared location would let concurrent sessions overwrite each other's " +
        "undo history.",
    );
  }

  return {
    endpointUrl: process.env.YNAB_API_URL,
    dataDirectory,
    cacheTtlMs: parseTtlSecondsEnv(
      "YNAB_CACHE_TTL",
      process.env.YNAB_CACHE_TTL,
    ),
    pastMonthCacheTtlMs: parseTtlSecondsEnv(
      "YNAB_PAST_MONTH_CACHE_TTL",
      process.env.YNAB_PAST_MONTH_CACHE_TTL,
    ),
    undoHistoryLimit: parsePositiveIntEnv(
      "YNAB_UNDO_HISTORY_LIMIT",
      process.env.YNAB_UNDO_HISTORY_LIMIT,
    ),
  };
}

async function main(): Promise<void> {
  const command = process.argv[2];
  switch (command) {
    case undefined:
      return runStdioServer();
    case SERVE_HTTP_COMMAND:
      return runHttpServer();
    case LOGIN_COMMAND:
      return runLogin();
    default:
      throw new Error(
        `Unknown command '${command}'. Run with no argument for a stdio ` +
          `server, '${SERVE_HTTP_COMMAND}' for the shared read-only one, or ` +
          `'${LOGIN_COMMAND}' to sign that one in.`,
      );
  }
}

main().catch((error) => {
  const message =
    error instanceof Error ? (error.stack ?? error.message) : String(error);
  process.stderr.write(`${message}\n`);
  process.exit(1);
});
