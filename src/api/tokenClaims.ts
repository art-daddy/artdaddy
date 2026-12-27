/** What an access token says about itself, read without checking its signature: whose it is and how long it lives. Used
 *  to keep two accounts apart on this PC and to name a person in an error report, never to let anyone in (the server
 *  checks the token on every request). */
export interface TokenClaims {
  sub?: string;
  email?: string;
  exp?: number;
  iat?: number;
}

/** Empty for anything that is not a token of ours. */
export function claimsOf(token: string): TokenClaims {
  try {
    const payload = token.split(".")[1];
    const json = atob(payload.replace(/-/g, "+").replace(/_/g, "/"));
    return JSON.parse(json) as TokenClaims;
  } catch {
    return {};
  }
}

/** The account a token was issued to, or null when it names none. */
export function accountOf(token: string): string | null {
  return claimsOf(token).sub || null;
}
