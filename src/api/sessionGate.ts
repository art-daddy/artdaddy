// Whose a request is, and the one place a request of an account leaves this PC (art-daddy/backlog#224).
//
// The editor can open before the server has confirmed the saved sign-in (./earlyStart.ts), and someone else can sign in
// while work of the account before is still going. So a request that carries an account goes out only
//   - while the server it is for has confirmed the session that is held now, and
//   - for whoever it was asked for: the sign-in it was started under or, for a paid order, the account that placed it.
// `accountFetch` checks both at the moment of the send, for a first try and for every retry alike. `authedFetch`
// (./auth.ts) is how the app gets there: it writes down whose the request is, waits here for the confirmation and puts
// the current token on it. Every other `fetch` of the app is listed, with why it carries no account, in
// sendBoundary.test.ts.
//
// It is on in the desktop app from before its first request (`holdUntilVerified`). Where it is not (the web build, the
// local/e2e bypass, a test that does not turn it on), nothing waits and nothing is refused.
import { apiBase, sameServer } from "./config";
import { isOurApi } from "./device";
import { identityEpoch, onIdentityChange } from "./identity";
import { SessionExpiredError, SessionRenewalUnavailableError } from "./sessionErrors";
import { accountOf } from "./tokenClaims";

/** Whose a request is. What someone asks for on the screen is theirs for as long as that sign-in lasts: its server and
 *  its number (`epoch`, ./identity.ts). What outlives a sign-in, a paid order kept on disk, is its account's. */
export interface Work {
  readonly server: string;
  readonly epoch?: number;
  readonly account?: string;
}

/** The session the server said yes to: on which server, under which sign-in, and the account its token named (null for a
 *  token that names nobody). Good only while server and sign-in are still those. */
export interface Confirmation {
  readonly server: string;
  readonly epoch: number;
  readonly account: string | null;
}

/** What the server's check of the saved session came to. */
export type SessionVerdict = "verified" | "refused" | "unreachable";

/** The longest a request waits for the check before it fails unsent. Renewal and check take about 2 s at the field's
 *  median and 5 s at its slowest tenth, and the start stops waiting for the server after 15 s (AuthProvider). */
export const VERIFY_WAIT_MS = 20_000;

type Waiter = { work: Work; settle: (error?: unknown) => void };

let holding = false;
let confirmed: Confirmation | null = null;
const waiters = new Set<Waiter>();
const confirmedListeners = new Set<() => void>();
let stopWatching: (() => void) | null = null;
let askForCheck: () => boolean = () => true;

function fail(error: () => Error): void {
  for (const waiter of [...waiters]) waiter.settle(error());
}

/** From now on nothing of an account leaves before the server has confirmed the session. Called once per process,
 *  before anything can send (./earlyStart.ts). */
export function holdUntilVerified(): void {
  if (holding) return;
  holding = true;
  // A sign-out, a sign-in or another server while a request waits: it was asked for someone who is gone, and must not
  // go out under whoever comes next.
  stopWatching ??= onIdentityChange(() => fail(() => new SessionExpiredError()));
}

/** Work asked for now, by whoever is signed in now. Undefined where nothing is held. */
export function workNow(): (Work & { readonly epoch: number }) | undefined {
  return holding ? { server: apiBase(), epoch: identityEpoch() } : undefined;
}

/** Work that belongs to `account` on `server`, under whichever sign-in it goes on. Undefined where nothing is held. */
export function workOfAccount(server: string, account: string): Work | undefined {
  return holding ? { server, account } : undefined;
}

const WORK = Symbol("work");
type OwnedInit = RequestInit & { [WORK]?: Work };

/** `init`, marked as part of `work`. The mark travels on the request, through every copy a retry makes of it. */
export function owned(work: Work | undefined, init: RequestInit): RequestInit {
  return work ? ({ ...init, [WORK]: work } as OwnedInit) : init;
}

/** Whose work `init` was marked as. */
export function workOf(init: RequestInit): Work | undefined {
  return (init as OwnedInit)[WORK];
}

function confirmation(): Confirmation | null {
  return confirmed !== null && confirmed.server === apiBase() && confirmed.epoch === identityEpoch()
    ? confirmed
    : null;
}

/** True when `work` cannot go out for its own any more, as things are: the app is on another server, under another
 *  sign-in, or another account is the confirmed one. */
export function isSomeoneElses(work: Work | undefined): boolean {
  if (!work) return false;
  if (!sameServer(work.server, apiBase())) return true;
  if (work.epoch !== undefined && work.epoch !== identityEpoch()) return true;
  const now = confirmation();
  return work.account !== undefined && now !== null && now.account !== work.account;
}

/** What keeps this request here right now, or null when it may go. */
function refusal(url: string, init: RequestInit): Error | null {
  if (!holding) return null;
  const work = workOf(init);
  const token = new Headers(init.headers).get("Authorization")?.replace(/^Bearer\s+/i, "") ?? null;
  if (!work && token === null) return null; // nothing of an account in it
  // A token on a request that nobody answers for, or on its way to another server than the app's, does not go either.
  if (!work || isSomeoneElses(work) || (token !== null && !isOurApi(url, apiBase())))
    return new SessionExpiredError();
  const now = confirmation();
  if (now && (token === null || accountOf(token) === now.account)) return null;
  // Not confirmed, or the token is not the confirmed account's: whoever holds it has to be checked before it goes.
  confirmed = null;
  return new SessionRenewalUnavailableError();
}

/** `fetch` for everything of an account: a prompt, a paid call, an upload, a poll, a download, an acknowledgement, a
 *  report. Nothing is awaited between the check and the send, so no wait, renewal or retry before it can let a request
 *  out under another account or an unconfirmed session. Refused, it rejects and nothing was sent. */
export function accountFetch(url: string, init: RequestInit = {}): Promise<Response> {
  const error = refusal(url, init);
  return error ? Promise.reject(error) : fetch(url, init);
}

/** The server said yes to the session asked about (verifyAccess, ./auth.ts). A yes about a session that is no longer the
 *  one held confirms nothing. */
export function sessionConfirmed(by: Confirmation): void {
  if (!holding || by.server !== apiBase() || by.epoch !== identityEpoch()) return;
  confirmed = by;
  for (const waiter of [...waiters])
    waiter.settle(isSomeoneElses(waiter.work) ? new SessionExpiredError() : undefined);
  for (const heard of [...confirmedListeners]) heard();
}

/** The check came to `verdict` (src/store/auth.ts reports every one). Refused takes the confirmation away and fails the
 *  requests that wait. Unreachable fails them too, but an earlier confirmation stands: an outage signs nobody out. */
export function sessionSettled(verdict: SessionVerdict): void {
  if (!holding) return;
  if (verdict === "verified") {
    // Whom it confirmed is written down by the check itself, which knows the token it sent. Without that, a yes names
    // nobody, and no request with someone's token goes out on it.
    if (!confirmation())
      sessionConfirmed({ server: apiBase(), epoch: identityEpoch(), account: null });
    return;
  }
  if (verdict === "refused") confirmed = null;
  fail(() =>
    verdict === "refused" ? new SessionExpiredError() : new SessionRenewalUnavailableError(),
  );
}

/** How a request that finds the session unconfirmed gets it checked (src/store/auth.ts). `ask` returns true when an
 *  answer is on its way, false when nobody is signed in to ask about. */
export function setSessionChecker(ask: () => boolean): void {
  askForCheck = ask;
}

/** True while a request of `work` (by default, one asked for now) cannot go out as things are. */
export function sessionHeld(work: Work | undefined = workNow()): boolean {
  return work !== undefined && (isSomeoneElses(work) || confirmation() === null);
}

function aborted(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException("Aborted", "AbortError");
}

/** Resolves when a request of `work` may go out: at once when the session is confirmed, else when the check that is out,
 *  or the one asked for here, says yes. Rejects, so that nothing is sent, when the work is someone else's by now or the
 *  check refused the session (SessionExpiredError), when the server could not be reached or took longer than
 *  VERIFY_WAIT_MS (SessionRenewalUnavailableError), or when `signal` aborted. */
export function whenSessionVerified(
  signal?: AbortSignal | null,
  work: Work | undefined = workNow(),
): Promise<void> {
  if (!work) return Promise.resolve();
  if (signal?.aborted) return Promise.reject(aborted(signal));
  if (isSomeoneElses(work)) return Promise.reject(new SessionExpiredError());
  if (confirmation()) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => waiter.settle(signal ? aborted(signal) : undefined);
    const timer = setTimeout(
      () => waiter.settle(new SessionRenewalUnavailableError()),
      VERIFY_WAIT_MS,
    );
    const waiter: Waiter = {
      work,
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
    if (!askForCheck()) waiter.settle(new SessionExpiredError());
  });
}

/** Called each time the server confirms a session. */
export function onSessionConfirmed(heard: () => void): () => void {
  confirmedListeners.add(heard);
  return () => {
    confirmedListeners.delete(heard);
  };
}

/** Resolves once the account `work` belongs to is the confirmed one, however long that takes: at once when it is. A paid
 *  order whose account is not signed in waits here, and nothing about it is asked meanwhile. */
export function whenOwnerConfirmed(work: Work): Promise<void> {
  if (!sessionHeld(work)) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const off = onSessionConfirmed(() => {
      if (sessionHeld(work)) return;
      off();
      resolve();
    });
  });
}

/** True when `account` is the one the server has confirmed as signed in now. Always true where nothing is held. */
export function isConfirmedAccount(account: string | null): boolean {
  if (!holding) return true;
  const now = confirmation();
  return now !== null && now.account === account;
}

export const __testing = {
  reset(): void {
    fail(() => new SessionExpiredError());
    stopWatching?.();
    stopWatching = null;
    confirmed = null;
    holding = false;
  },
};
