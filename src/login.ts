import { randomBytes } from "node:crypto";

import {
  buildAuthorizeUrl,
  createPkcePair,
  exchangeAuthorizationCode,
  type OAuthClientConfig,
  type RefreshTokenFile,
  refreshTokens,
} from "./ynab/oauth.js";

/** A well-formed plan id that no plan has, so the write below cannot land. */
const NONEXISTENT_PLAN_ID = "00000000-0000-0000-0000-000000000000";

/** YNAB's documented error id for a token whose scope does not allow a call. */
const UNAUTHORIZED_SCOPE_ERROR_ID = "403.3";

export interface LoginOptions {
  client: OAuthClientConfig;
  redirectUri: string;
  apiUrl: string;
  refreshTokenFile: RefreshTokenFile;
  print: (line: string) => void;
  /** Reads the address the browser ended on after the sign-in. */
  readRedirectedUrl: () => Promise<string>;
}

/**
 * Signs in once and stores the refresh token, but only after YNAB itself has
 * refused a write made with a refreshed token. The probe uses a refreshed
 * token because that is the only kind the server ever uses, and YNAB does not
 * document that a refresh keeps the scope.
 */
export async function login(options: LoginOptions): Promise<void> {
  const { client, redirectUri, print } = options;
  const state = randomBytes(16).toString("base64url");
  const pkce = createPkcePair();

  print("Open this address in a browser and approve read-only access:");
  print("");
  print(
    buildAuthorizeUrl(client, {
      redirectUri,
      state,
      codeChallenge: pkce.challenge,
    }),
  );
  print("");
  print(
    `The browser then goes to ${redirectUri}, which may fail to load. That is expected.`,
  );
  print("Copy the whole address from the address bar, paste it here, Enter:");

  const code = extractAuthorizationCode(
    await options.readRedirectedUrl(),
    state,
  );
  const initial = await exchangeAuthorizationCode(client, {
    code,
    redirectUri,
    codeVerifier: pkce.verifier,
  });
  const refreshed = await refreshTokens(client, initial.refreshToken);

  await assertWritesAreRefused(options.apiUrl, refreshed.accessToken);
  print("PASS: YNAB refused a write made with a refreshed token (403.3).");

  await options.refreshTokenFile.write(refreshed.refreshToken);
  print("Signed in. The refresh token is stored.");
}

export function extractAuthorizationCode(
  redirectedUrl: string,
  expectedState: string,
): string {
  let params: URLSearchParams;
  try {
    params = new URL(redirectedUrl.trim()).searchParams;
  } catch {
    throw new Error(
      "That is not an address. Paste everything in the address bar, from 'https://' on.",
    );
  }
  const error = params.get("error");
  if (error) {
    throw new Error(`YNAB did not grant access: '${error}'.`);
  }
  if (params.get("state") !== expectedState) {
    throw new Error(
      "That address belongs to a different sign-in attempt. Run login again and use the link it prints.",
    );
  }
  const code = params.get("code");
  if (!code) {
    throw new Error("That address carries no authorization code.");
  }
  return code;
}

async function assertWritesAreRefused(
  apiUrl: string,
  accessToken: string,
): Promise<void> {
  const response = await fetch(
    `${apiUrl}/plans/${NONEXISTENT_PLAN_ID}/transactions`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ transactions: [] }),
      redirect: "error",
    },
  );
  const body = (await response.json().catch(() => ({}))) as {
    error?: { id?: unknown; name?: unknown };
  };
  if (
    response.status !== 403 ||
    body.error?.id !== UNAUTHORIZED_SCOPE_ERROR_ID
  ) {
    throw new Error(
      "YNAB did not refuse a write for lack of scope, so this sign-in may be able to change the budget. " +
        "Nothing was stored. Remove the app's access in YNAB's settings. " +
        `(HTTP ${response.status}, error '${String(body.error?.id)}' '${String(body.error?.name)}')`,
    );
  }
}
