// The editor opens at once and the saved sign-in is checked behind it (art-daddy/backlog#224).
//
// A desktop start used to show "Starting ArtDaddy…" until the keychain was read, the session renewed, checked by the
// server and the build checked too: 3.6 s at the median and 7 s at the slowest tenth, before anything could be done.
// When this PC was signed in last time (./signInHint.ts) and this build on this server was found supported last time
// (the compatibility receipt), the editor opens straight away instead, and everything that needs the account waits
// for the check (./sessionGate.ts). If the check refuses the session, the sign-in screen takes the editor's place and
// the editor is kept underneath, hidden and as it was (AuthProvider, KeptUnderSignIn).
//
// Decided once, before the first render, so the whole process renders one way.
import { platform } from "../platform";
import { authBypassed, useAuth } from "../store/auth";
import { allowFromReceipt } from "../update/compatibility";
import { expectSessionOf } from "./desktopAuth";
import { holdUntilVerified, openedForAccount } from "./sessionGate";
import { readSignInHint } from "./signInHint";

let decided: boolean | null = null;
let openedFor: string | null = null;

/** Open the editor before the session is confirmed, when this PC was signed in and this build was supported last time.
 *  True when it does. Only the first call decides. */
export function decideEarlyStart(): boolean {
  if (decided !== null) return decided;
  decided = false;
  if (platform.name !== "tauri" || authBypassed()) return decided;
  // Before anything can send, and whichever way this start goes: every request of an account in this process goes out
  // only for the session the server has confirmed.
  holdUntilVerified();
  const hint = readSignInHint();
  if (!hint || !allowFromReceipt()) return decided;
  expectSessionOf(hint.account);
  openedForAccount(hint.account);
  useAuth.setState({ early: true });
  openedFor = hint.account;
  decided = true;
  return decided;
}

/** The account the editor was opened for before the check: the one this PC was signed in with last time. Null when the
 *  process did not open early. */
export function earlyAccount(): string | null {
  return openedFor;
}

export const __testing = {
  reset(): void {
    decided = null;
    openedFor = null;
  },
};
