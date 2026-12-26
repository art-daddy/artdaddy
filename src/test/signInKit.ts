// Whose session a test holds, and whose a request the stand-in for the server received was.

/** A token as the server mints it for `account`; `nth` tells a renewed one from the first. Unsigned: no test here
 *  verifies it. */
export function tokenFor(account: string, nth = 1): string {
  const claims = { sub: account, iat: nth, exp: 4_000_000_000 };
  return `h.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.s`;
}

/** `account` signs in and the server says yes, with the session held as the desktop app holds it: what is asked for from
 *  now on is theirs. `sessionGate`'s `__testing.reset()` ends that again. */
export async function signInAs(account: string, nth = 1): Promise<void> {
  // Loaded here, so that a test which loads the app afresh signs in to the app it loaded.
  const { holdUntilVerified, sessionConfirmed } = await import("../api/sessionGate");
  const { identityChanged, identityEpoch } = await import("../api/identity");
  const { setClerkTokenProvider } = await import("../api/auth");
  const { apiBase } = await import("../api/config");
  holdUntilVerified();
  identityChanged();
  setClerkTokenProvider(async () => tokenFor(account, nth));
  sessionConfirmed({ server: apiBase(), epoch: identityEpoch(), account });
}

/** Whom the token on a request names ("nobody" without one), and which of theirs it is when it is not the first. */
export function nameOn(init?: RequestInit): string {
  const token = new Headers(init?.headers).get("Authorization")?.slice("Bearer ".length);
  if (!token) return "nobody";
  const { sub, iat } = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString());
  return iat > 1 ? `${sub} (token ${iat})` : sub;
}
