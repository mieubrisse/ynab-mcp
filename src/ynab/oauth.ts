import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFile, rename, writeFile } from "node:fs/promises";

import type { AccessTokenProvider } from "./client.js";

/**
 * The only scope this server ever asks for. YNAB rejects every write made
 * with a token that carries it, whatever this code does.
 */
export const READ_ONLY_SCOPE = "read-only";

export const DEFAULT_OAUTH_URL = "https://app.ynab.com/oauth";

/** Refresh this long before expiry, so a token never lapses mid-request. */
const EXPIRY_MARGIN_MS = 5 * 60 * 1000;

/** What an HTTP header can carry. Anything else in a token is refused. */
const HEADER_SAFE_TOKEN = /^[\x21-\x7e]+$/;

const TOKEN_REQUEST_TIMEOUT_MS = 30_000;

const OWNER_ONLY_FILE_MODE = 0o600;

export interface OAuthClientConfig {
  clientId: string;
  clientSecret: string;
  /** Base URL holding `/authorize` and `/token`. */
  oauthUrl: string;
}

export interface OAuthTokens {
  accessToken: string;
  refreshToken: string;
  expiresInMs: number;
}

interface TokenResponseBody {
  access_token?: unknown;
  refresh_token?: unknown;
  expires_in?: unknown;
  scope?: unknown;
  error?: unknown;
}

export interface PkcePair {
  verifier: string;
  challenge: string;
}

export function createPkcePair(): PkcePair {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

export function buildAuthorizeUrl(
  client: Pick<OAuthClientConfig, "clientId" | "oauthUrl">,
  params: { redirectUri: string; state: string; codeChallenge: string },
): string {
  const url = new URL(`${client.oauthUrl}/authorize`);
  url.search = new URLSearchParams({
    client_id: client.clientId,
    redirect_uri: params.redirectUri,
    response_type: "code",
    scope: READ_ONLY_SCOPE,
    state: params.state,
    code_challenge: params.codeChallenge,
    code_challenge_method: "S256",
  }).toString();
  return url.toString();
}

export async function exchangeAuthorizationCode(
  client: OAuthClientConfig,
  params: { code: string; redirectUri: string; codeVerifier: string },
): Promise<OAuthTokens> {
  return requestTokens(client, {
    grant_type: "authorization_code",
    code: params.code,
    redirect_uri: params.redirectUri,
    code_verifier: params.codeVerifier,
  });
}

export async function refreshTokens(
  client: OAuthClientConfig,
  refreshToken: string,
): Promise<OAuthTokens> {
  return requestTokens(
    client,
    { grant_type: "refresh_token", refresh_token: refreshToken },
    refreshToken,
  );
}

/**
 * The one request this server makes that is not a GET. It goes to YNAB's
 * sign-in host, never to the API that holds budget data.
 */
async function requestTokens(
  client: OAuthClientConfig,
  grant: Record<string, string>,
  currentRefreshToken?: string,
): Promise<OAuthTokens> {
  const response = await fetch(`${client.oauthUrl}/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: client.clientId,
      client_secret: client.clientSecret,
      ...grant,
    }),
    redirect: "error",
    signal: AbortSignal.timeout(TOKEN_REQUEST_TIMEOUT_MS),
  });

  const body = (await response.json().catch(() => ({}))) as TokenResponseBody;

  // Error messages carry the status and the OAuth error code only. The rest
  // of the body is never echoed, because a token response holds credentials.
  if (!response.ok) {
    const code = typeof body.error === "string" ? body.error : "no error code";
    throw new Error(
      `YNAB refused the '${grant.grant_type}' token request (HTTP ${response.status}, '${code}').` +
        (code === "invalid_grant"
          ? " The stored sign-in is no longer valid: its owner must run this server's login command again."
          : ""),
    );
  }

  const refreshToken = body.refresh_token ?? currentRefreshToken;
  if (
    typeof body.access_token !== "string" ||
    typeof refreshToken !== "string" ||
    typeof body.expires_in !== "number"
  ) {
    throw new Error(
      `YNAB's '${grant.grant_type}' token response lacks an access token, a refresh token or an expiry.`,
    );
  }

  // fetch quotes a header value it rejects in its error, and errors reach
  // callers, so a token that cannot be a header must never get that far.
  if (!HEADER_SAFE_TOKEN.test(body.access_token)) {
    throw new Error(
      `YNAB's '${grant.grant_type}' token response holds a malformed access token.`,
    );
  }

  // YNAB's documentation does not promise a scope field, so its absence proves
  // nothing and is let through; a wider scope is refused.
  if (body.scope !== undefined && body.scope !== READ_ONLY_SCOPE) {
    throw new Error(
      `YNAB granted the scope '${String(body.scope)}' instead of '${READ_ONLY_SCOPE}'; refusing to use the token.`,
    );
  }

  return {
    accessToken: body.access_token,
    refreshToken,
    expiresInMs: body.expires_in * 1000,
  };
}

/** The refresh token, kept in one owner-only file that is replaced whole. */
export class RefreshTokenFile {
  constructor(private readonly filePath: string) {}

  async read(): Promise<string> {
    let contents: string;
    try {
      contents = await readFile(this.filePath, "utf-8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        throw new Error(
          "This server is not signed in to YNAB yet: its owner must run its login command.",
        );
      }
      throw error;
    }
    const refreshToken = contents.trim();
    if (!refreshToken) {
      throw new Error(`The refresh token file '${this.filePath}' is empty.`);
    }
    return refreshToken;
  }

  async write(refreshToken: string): Promise<void> {
    const temporaryPath = `${this.filePath}.${randomUUID()}.tmp`;
    await writeFile(temporaryPath, `${refreshToken}\n`, {
      mode: OWNER_ONLY_FILE_MODE,
    });
    await rename(temporaryPath, this.filePath);
  }
}

/**
 * Hands out a live access token, refreshing it when it nears expiry. Access
 * tokens stay in memory. The refresh token is read from its file each time, so
 * a new sign-in is picked up, and a rotated one is saved before the access
 * token that came with it is used, because using that may retire the old one.
 */
export class OAuthTokenProvider implements AccessTokenProvider {
  private current: { accessToken: string; expiresAt: number } | undefined;

  private inFlightRefresh: Promise<string> | undefined;

  constructor(
    private readonly client: OAuthClientConfig,
    private readonly refreshTokenFile: RefreshTokenFile,
  ) {}

  async getAccessToken(): Promise<string> {
    if (this.current && Date.now() < this.current.expiresAt) {
      return this.current.accessToken;
    }
    // Concurrent callers share one refresh: a second one would present a
    // refresh token the first may already have retired.
    this.inFlightRefresh ??= this.refresh().finally(() => {
      this.inFlightRefresh = undefined;
    });
    return this.inFlightRefresh;
  }

  discardAccessToken(rejected: string): void {
    // Only if it is still the current one: another request may have replaced it.
    if (this.current?.accessToken === rejected) {
      this.current = undefined;
    }
  }

  private async refresh(): Promise<string> {
    const storedRefreshToken = await this.refreshTokenFile.read();
    const tokens = await refreshTokens(this.client, storedRefreshToken);
    // A file that changed meanwhile holds a newer sign-in, which must win.
    if (
      tokens.refreshToken !== storedRefreshToken &&
      (await this.refreshTokenFile.read()) === storedRefreshToken
    ) {
      await this.refreshTokenFile.write(tokens.refreshToken);
    }
    this.current = {
      accessToken: tokens.accessToken,
      expiresAt:
        Date.now() +
        tokens.expiresInMs -
        Math.min(EXPIRY_MARGIN_MS, tokens.expiresInMs / 2),
    };
    return tokens.accessToken;
  }
}
