// The editor can open before the server has confirmed the saved sign-in (art-daddy/backlog#224, ./earlyStart.ts). Until
// it has, no request that carries the account leaves this PC except the check itself (/auth/verify): every other one
// waits here, in authedFetch (./auth.ts), the one way a request carries the session's token. So no paid call, no upload
// and nothing filed under the account goes out on a session the server may still refuse, and none is sent with a token
// that was never confirmed.
//
// A process that did not open early is never held, and one that was is released for good by the first confirmation:
// from then on it is an ordinary signed-in process.
import { SessionExpiredError, SessionRenewalUnavailableError } from "./http";
import { onIdentityChange } from "./identity";

/** What the server's check of the saved session came to. */
export type SessionVerdict = "verified" | "refused" | "unreachable";

/** The longest a request waits for the check before it fails unsent. Renewal and check take about 2 s at the field's
 *  median and 5 s at its slowest tenth, and the start stops waiting for the server after 15 s (AuthProvider). */
export const VERIFY_WAIT_MS = 20_000;

type Waiter = { settle: (error?: unknown) => void };

let held = false;
const waiters = new Set<Waiter>();
let stopWatching: (() => void) | null = null;

function release(error?: () => unknown): void {
  for (const waiter of [...waiters]) waiter.settle(error?.());
}

/** Hold every request that carries the account until the saved session is confirmed. Called once, by the decision to
 *  open the editor before the check (./earlyStart.ts). */
export function holdUntilVerified(): void {
  if (held) return;
  held = true;
  // A sign-out, a sign-in or another server while a request waits: it was asked for someone who is gone, and must not
  // go out under whoever comes next.
  stopWatching ??= onIdentityChange(() => release(() => new SessionExpiredError()));
}

/** True while requests are held: before the first confirmation of an early-opened editor. */
export function sessionHeld(): boolean {
  return held;
}

/** The check came to `verdict` (src/store/auth.ts reports every one). Confirmed releases everything, for the rest of
 *  the process. Refused or unreachable fails the requests that wait, unsent; later ones wait for the next check (a
 *  sign-in, a retry, the network coming back). Ignored in a process that is not held. */
export function sessionSettled(verdict: SessionVerdict): void {
  if (!held) return;
  if (verdict === "verified") {
    held = false;
    stopWatching?.();
    stopWatching = null;
    release();
    return;
  }
  release(() =>
    verdict === "refused" ? new SessionExpiredError() : new SessionRenewalUnavailableError(),
  );
}

function aborted(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException("Aborted", "AbortError");
}

/** Resolves when a request may carry the account: at once in a process that is not held, else when the session is
 *  confirmed. Rejects, so that nothing is sent, when the check refused the session (SessionExpiredError), could not
 *  reach the server or took longer than VERIFY_WAIT_MS (SessionRenewalUnavailableError), the identity changed meanwhile
 *  (SessionExpiredError), or `signal` aborted. */
export function whenSessionVerified(signal?: AbortSignal | null): Promise<void> {
  if (!held) return Promise.resolve();
  if (signal?.aborted) return Promise.reject(aborted(signal));
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => waiter.settle(signal ? aborted(signal) : undefined);
    const timer = setTimeout(
      () => waiter.settle(new SessionRenewalUnavailableError()),
      VERIFY_WAIT_MS,
    );
    const waiter: Waiter = {
      settle: (error) => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        waiters.delete(waiter);
        if (error === undefined) resolve();
        else reject(error);
      },
    };
    waiters.add(waiter);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export const __testing = {
  reset(): void {
    release(() => new SessionExpiredError());
    stopWatching?.();
    stopWatching = null;
    held = false;
  },
};
