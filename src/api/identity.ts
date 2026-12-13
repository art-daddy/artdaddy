// Who the app is acting for, as one number that changes the moment that could change: a sign-out starts, a sign-in
// starts or completes, the session is found gone (a lock, a failed check), or the app is pointed at another server.
//
// Work that belongs to one account on one server captures this number when it starts and commits nothing once it has
// moved: billing (src/billing/session.ts) and the computer's hash (./device.ts). Comparing a number, rather than
// asking "is someone signed in", is what makes the order of events irrelevant: an answer that left before a change
// can never be taken for one that left after it, even when the same server or the same account comes back.
//
// A change of server is heard only once something has asked for the number, so a module that merely imports this one
// registers nothing (and a test that stands in for ./config without it is not disturbed).
import { onApiBaseChange } from "./config";

let epoch = 0;
let watching = false;
const listeners = new Set<() => void>();

function watchServer(): void {
  if (watching) return;
  watching = true;
  onApiBaseChange(() => identityChanged());
}

/** The current identity, as a number. Equal numbers mean nothing changed in between. */
export function identityEpoch(): number {
  watchServer();
  return epoch;
}

/** The account or the server the app acts for may have changed: everything captured before is from someone else.
 *  Synchronous: every listener has run when this returns. */
export function identityChanged(): void {
  epoch += 1;
  for (const fn of [...listeners]) fn();
}

/** Called, synchronously, on every change. */
export function onIdentityChange(fn: () => void): () => void {
  watchServer();
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}
