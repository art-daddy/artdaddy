// Whose a request is, and the one place a request of an account leaves this PC (art-daddy/backlog#224).
//
// The editor can open before the server has confirmed the saved sign-in (./earlyStart.ts), and someone else can sign in
// while work of the account before is still going. So a request that carries an account goes out only
//   - while the server it is for has confirmed the session that is held now, and
//   - for whoever it was asked for: the sign-in it was started under or, for a paid order, the account that placed it.
// `accountFetch` checks both at the moment of the send, for a first try and for every retry alike, and that the request
// names its account to the server at all: one without a token stays here. `authedFetch` (./auth.ts) is how the app gets
// there: it writes down whose the request is, waits here for the confirmation and puts the current token on it. A file
// of the account that goes to or comes from an address signed for it has a door of its own, `transferFetch`: the same
// two checks, and never a token. Every other `fetch` of the app is listed, with why it carries no account, in
// sendBoundary.test.ts.
//
// One question leaves before that yes: whether this build may go on, asked beside a sign-in so that both answers are
// waited for at once. It is free and uploads nothing, it goes only while the check of that very sign-in is out
// (`buildCheckFetch`), and its answer is used only once the server has said yes (src/update/compatibility.ts).
//
// Whose a request is, is settled when it is ACCEPTED: at the send button, at the approval, when an agent app's call
// arrives. Where work waits on the way (for a project to open, for an answer of the person), what was written down then
// goes along with it (`Work`), and nothing further down asks again who is signed in.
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
/** Whose each sign-in of this process was. Kept after the sign-in is over: work that waits for its person (an approval,
 *  "Try again") is still theirs when they sign in again, and still nobody else's. */
const accounts = new Map<number, string | null>();
const waiters = new Set<Waiter>();
const confirmedListeners = new Set<() => void>();
/** The sessions the server is being asked about right now (verifyAccess, ./auth.ts). */
const checksOut = new Set<Work>();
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

/** The editor opens for `account` before the check (./earlyStart.ts): what is asked for under this sign-in is theirs. */
export function openedForAccount(account: string): void {
  accounts.set(identityEpoch(), account);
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

/** The account `work` belongs to: the one it names, else the one its sign-in was. Null when neither says. */
export function accountOfWork(work: Work | undefined): string | null {
  if (!work) return null;
  return work.account ?? (work.epoch === undefined ? null : (accounts.get(work.epoch) ?? null));
}

/** `work` that stood still for a while (until its person pressed something: an approval, "Continue", "Try again"; or
 *  until a project was open), as it goes on now: as it was while its sign-in lasts, under the sign-in of now when the
 *  same account has signed in again, and null when another account has, or when nobody can say whose it was. Waiting
 *  never hands work to another account. While the new sign-in is still being checked it goes on for its own account, and
 *  is held at the send like any other. */
export function resumedWork(work: Work | undefined): Work | undefined | null {
  const now = workNow();
  if (!now) return work; // nothing is held here
  if (!work) return null;
  if (!isSomeoneElses(work)) return work;
  const owner = accountOfWork(work);
  if (!owner || !sameServer(work.server, now.server)) return null;
  const current = confirmation();
  return current && current.account !== owner ? null : { ...now, account: owner };
}

/** What keeps a request of `work` here right now, or null when its owner is the one the server has confirmed. */
function heldBack(work: Work | undefined): Error | null {
  if (!work || isSomeoneElses(work)) return new SessionExpiredError();
  return confirmation() ? null : new SessionRenewalUnavailableError();
}

function tokenOn(init: RequestInit): string | null {
  return new Headers(init.headers).get("Authorization")?.replace(/^Bearer\s+/i, "") || null;
}

/** What keeps this request to the app's server here right now, or null when it may go. */
function refusal(url: string, init: RequestInit): Error | null {
  if (!holding) return null;
  const token = tokenOn(init);
  // Without a token the server could not tell whose it is, and its body would have left the PC all the same. With one,
  // it goes to no other server than the app's.
  if (token === null || !isOurApi(url, apiBase())) return new SessionExpiredError();
  const held = heldBack(workOf(init));
  if (held) return held;
  if (accountOf(token) === confirmation()?.account) return null;
  // The token is not the confirmed account's: whoever holds it has to be checked before it goes.
  confirmed = null;
  return new SessionRenewalUnavailableError();
}

function sendUnless(error: Error | null, url: string, init: RequestInit): Promise<Response> {
  return error ? Promise.reject(error) : fetch(url, init);
}

/** `fetch` for everything of an account at the app's server: a prompt, a paid call, a poll, an acknowledgement, a
 *  report. Nothing is awaited between the check and the send, so no wait, renewal or retry before it can let a request
 *  out under another account, an unconfirmed session or no session at all. Refused, it rejects and nothing was sent. */
export function accountFetch(url: string, init: RequestInit = {}): Promise<Response> {
  return sendUnless(refusal(url, init), url, init);
}

/** `fetch` for a file of an account at an address the server signed for it: a clip on its way to the bucket, a finished
 *  result on its way back. The address is the permission, so the account's token never goes with it: a request with one
 *  is refused. It is still its owner's file, and leaves or arrives only while they are the one confirmed. */
export function transferFetch(url: string, init: RequestInit = {}): Promise<Response> {
  const error =
    tokenOn(init) !== null
      ? new Error("a signed address takes no token")
      : holding
        ? heldBack(workOf(init))
        : null;
  return sendUnless(error, url, init);
}

/** The server is being asked about the session of `work` until the returned function is called (verifyAccess,
 *  ./auth.ts). */
export function checkingSession(work: Work): () => void {
  checksOut.add(work);
  return () => {
    checksOut.delete(work);
  };
}

/** True while the server's check of exactly this sign-in is out and has not said yes. */
function beingChecked(work: Work | undefined): boolean {
  if (!work || isSomeoneElses(work) || confirmation()) return false;
  return [...checksOut].some((c) => c.server === work.server && c.epoch === work.epoch);
}

/** `fetch` for the question beside a sign-in: whether this build may go on (src/update/compatibility.ts). While the
 *  check of its own sign-in is out it goes before the yes, to that one path of the app's server and with a token; at
 *  any other time, and for anything else, it is `accountFetch`. */
export function buildCheckFetch(url: string, init: RequestInit = {}): Promise<Response> {
  const early =
    holding &&
    url === `${apiBase()}/client/compatibility` &&
    tokenOn(init) !== null &&
    beingChecked(workOf(init));
  return early ? fetch(url, init) : accountFetch(url, init);
}

/** The server said yes to the session asked about (verifyAccess, ./auth.ts). A yes about a session that is no longer the
 *  one held confirms nothing. */
export function sessionConfirmed(by: Confirmation): void {
  if (!holding || by.server !== apiBase() || by.epoch !== identityEpoch()) return;
  confirmed = by;
  accounts.set(by.epoch, by.account);
  for (const waiter of [...waiters])
    waiter.settle(isSomeoneElses(waiter.work) ? new SessionExpiredError() : undefined);
  for (const heard of [...confirmedListeners]) {
    try {
      heard();
    } catch (error) {
      // Reported as any uncaught error is, and never taken for the check's own failure: the server did say yes.
      queueMicrotask(() => {
        throw error;
      });
    }
  }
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

/** The token the session was confirmed with is gone (src/api/desktopAuth.ts drops it when a renewal is refused), and the
 *  confirmation goes with it: whatever is asked for from now on waits for the server's next yes. The sign-in itself is
 *  ended by the check that follows, so its number stays. */
export function sessionEnded(): void {
  confirmed = null;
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

/** The account the server has confirmed as signed in now; null while there is none, and where nothing is held. */
export function confirmedAccount(): string | null {
  return confirmation()?.account ?? null;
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
    accounts.clear();
    checksOut.clear();
    holding = false;
  },
};
