// Who was signed in on this computer when the app last confirmed a session, for the server it talks to
// (art-daddy/backlog#224). It is what lets the editor open at once on the next start while the saved sign-in is renewed
// and checked behind it (src/api/earlyStart.ts): a hint, never a session. It holds no token and grants nothing: every
// request still waits for the renewed token, and a renewal that names another account is not kept (src/api/desktopAuth.ts).
//
// Written when a session is confirmed, removed when one is refused, when a sign-in starts and at a sign-out, so a start
// after any of those waits for the check as before.
import { apiBase } from "./config";

export interface SignInHint {
  /** The account the confirmed session named (its user id). */
  readonly account: string;
}

const key = (): string => `artdaddy.signin-hint:${apiBase()}`;

/** The hint for the current server, or null when there is none or storage cannot be read. Never throws. */
export function readSignInHint(): SignInHint | null {
  try {
    const value = JSON.parse(localStorage.getItem(key()) ?? "null") as unknown;
    if (typeof value !== "object" || value === null) return null;
    const account = (value as { account?: unknown }).account;
    return typeof account === "string" && account.length > 0 ? { account } : null;
  } catch {
    return null;
  }
}

/** Remember that `account` was signed in for the current server. Never throws. */
export function writeSignInHint(account: string): void {
  if (!account) return;
  try {
    localStorage.setItem(key(), JSON.stringify({ account }));
  } catch {
    /* storage disabled: the next start waits for the check, as before */
  }
}

/** Forget the hint for the current server. Never throws. */
export function clearSignInHint(): void {
  try {
    localStorage.removeItem(key());
  } catch {
    /* storage disabled: there is nothing to read back either */
  }
}
