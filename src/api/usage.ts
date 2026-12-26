// Client-side mirror of the caller's credit balance, for the readout + the
// "limit reached" UX. Metering is a server concern; this just reflects what the
// backend reports (via GET /usage) and any 402 it returns. A tiny external
// store (useSyncExternalStore-friendly) so the meter re-renders on change.
//
// The same reply says whether paid plans are open for this account (`billing`), and whether the server wants this
// computer's hash (`device_hash`). Each is off unless the newest reply says exactly so: an older server says neither.
// Both belong to the server that said it and the account it said it for: a reply is read for the server and identity
// it was sent under (src/api/identity.ts), and any change of either ends them at once (src/billing/session.ts).
import { authedFetch } from "./auth";
import { apiBase } from "./config";
import { noteDeviceHashAnswer } from "./device";
import { identityChanged, identityEpoch, onIdentityChange } from "./identity";
import { ArtDaddyError } from "../lib/errors";
import { DISCORD_URL } from "../lib/community";
import { formatDate } from "../billing/format";
import { freeGrantMessage } from "../billing/messages";
import { parseFreeGrant } from "../billing/parse";
import { billingGrant, setBillingGrant, type BillingGrant } from "../billing/session";
import type { SubscriptionStanding } from "../billing/subscription";
import type { FreeGrant } from "../billing/types";
import {
  CREDIT_LIMIT,
  CREDIT_LIMIT_REACHED,
  CREDITS_PAUSED,
  FREE_AI_PAUSED,
  MORE_ON_THE_CREDITS_PAGE,
  NO_FREE_CREDITS,
  NO_OTHER_WAY,
  NOT_ENOUGH_CREDITS,
  OPEN_CREDITS_IN_THE_APP,
  OUT_OF_CREDITS,
  OUT_OF_CREDITS_WORDS,
  OVERDUE_ON_THE_CREDITS_PAGE,
  PAID_PLANS_STILL_WORK,
  PAYMENT_OVERDUE,
  REQUEST_NOT_SUBMITTED,
  UPGRADE_ON_THE_CREDITS_PAGE,
  USED_ALL_CREDITS,
  isCreditRefusal,
  markOutOfCredits,
} from "../lib/outOfCredits";

export interface UsageState {
  metered: boolean;
  used: number;
  limit: number;
  remaining: number;
  over: boolean;
  /** Free AI is paused for everyone (the shared window is spent), as the newest word on it in the app's own order says: a
   *  reading, or a refusal for the shared window heard for a call this run sent. Only a reading ends it (#289). */
  globalPaused?: true;
  /** The part of `used` reserved for generations still running; it comes back if they fail. Absent when nothing is held. */
  held?: number;
  /** `live` or `test` while paid plans are open for this account. Absent otherwise, and then the app shows nothing of
   *  billing at all. */
  billing?: "live" | "test";
  /** Paid credits by kind, for an account that has paid for any. Only while `billing` is set. */
  wallet?: { plan: number; topup: number; spendable: number; frozen: boolean };
  /** Why the account has no free credits, when it has none. Only while `billing` is set. */
  freeGrant?: FreeGrant;
}

type BillingFields = Pick<UsageState, "billing" | "wallet" | "freeGrant">;

const NO_BILLING: BillingFields = { billing: undefined, wallet: undefined, freeGrant: undefined };

/** The billing fields of a /usage reply. Billing is on only for exactly `live` or `test`; anything else is off, and
 *  then the other fields are not read at all. A field that is not what it should be is dropped. */
function billingFields(raw: Record<string, unknown>): BillingFields {
  if (raw.billing !== "live" && raw.billing !== "test") return NO_BILLING;
  const w =
    typeof raw.wallet === "object" && raw.wallet !== null && !Array.isArray(raw.wallet)
      ? (raw.wallet as Record<string, unknown>)
      : null;
  return {
    billing: raw.billing,
    wallet:
      w && [w.plan, w.topup, w.spendable].every(Number.isFinite)
        ? {
            plan: Number(w.plan),
            topup: Number(w.topup),
            spendable: Number(w.spendable),
            frozen: w.frozen === true,
          }
        : undefined,
    freeGrant: parseFreeGrant(raw.free_grant) ?? undefined,
  };
}

function sameBilling(a: UsageState, b: UsageState): boolean {
  return (
    a.billing === b.billing &&
    a.wallet?.plan === b.wallet?.plan &&
    a.wallet?.topup === b.wallet?.topup &&
    a.wallet?.spendable === b.wallet?.spendable &&
    a.wallet?.frozen === b.wallet?.frozen &&
    a.freeGrant?.reason === b.freeGrant?.reason &&
    a.freeGrant?.resumes_at === b.freeGrant?.resumes_at
  );
}

let state: UsageState = { metered: false, used: 0, limit: 0, remaining: 0, over: false };

/** Where a verdict on the balance (a /usage reading, a refusal for credits) stands. The server numbers its verdicts on an
 *  account's own credits in the order it makes them (`balance_seq`): of two for one account, the one with the larger number is
 *  the newer, whatever order they arrive in (art-daddy/backlog#1020). The app counts its own order (`clock`): when it asked for
 *  a reading, and when each verdict landed. */
interface Placed {
  /** The server's number on it; null for none (an older server, an account that is not metered). */
  seq: number | null;
  /** The identity it counts for (./identity.ts): the one it was asked or heard for; a reading asked before a change of
   *  identity and taken as before (refreshUsage) counts for the identity of now. */
  epoch: number;
  /** When the app asked for it: a reading. Null for a refusal, which the server may have made at any time before it was heard. */
  asked: number | null;
  /** Where it stands in the app's own order: a reading as of when it was asked for, a refusal as of when it was heard. */
  at: number;
  /** When it landed. */
  landed: number;
}

let clock = 0;
/** Where the last reading asked for, verdict heard or sign-out stands in the app's own order. */
let touched = 0;
/** The verdict whose figures the balance shows; null while none is (at the start, after a sign-out). */
let shownAccount: Placed | null = null;
/** The newest word on whether free AI is paused for everyone, with where it stands in the app's own order; null while nothing
 *  has said. The pause is not the account's row, so the server's number on a verdict says nothing of it: the app's own order
 *  alone places it (#289). */
let shownPause: { paused: boolean; epoch: number; at: number } | null = null;
/** Whether the account's own figures shown say it is out of credits, whatever the shared pause says. */
let accountOver = false;
/** Whether the server has said, for the account and server the app acts for now, whether paid plans are open: a /usage
 *  reply taken in for them. Until then a refusal for credits cannot tell billing off from billing live (a refusal does not
 *  say), and its words are those true in both (wayOutForTheModel). */
let billingHeard = false;
const listeners = new Set<() => void>();

export function getUsage(): UsageState {
  return state;
}

export function formatCredits(value: number): string {
  return String(Number(value.toPrecision(6)));
}

/** What is left to spend, as a person reads it: six figures like formatCredits, but cut rather than rounded, so a balance
 *  is never shown as more than it is (1234.567 left reads 1234.56, never 1234.57; art-daddy/backlog#799). The digits cut
 *  are the value's own, as it arrives, never rounded first: 0.9999999999999999 left reads 0.999999, never 1. */
export function formatCreditsLeft(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return formatCredits(value);
  const [digits, exponent] = value.toExponential().split("e");
  return String(Number(`${digits.slice(0, 7)}e${exponent}`));
}

/** Hover text of the credit readout. `held` is the part of `used` reserved for generations in progress. */
export function creditsTitle(u: Pick<UsageState, "used" | "limit" | "held">): string {
  const base = `${formatCredits(u.used)} / ${formatCredits(u.limit)} credits used`;
  return typeof u.held === "number" && u.held > 0
    ? `${base} (${formatCredits(u.held)} reserved for generations in progress)`
    : base;
}

/** What the server says is held for generations in progress: a positive finite number, else nothing. */
function heldFrom(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

/** The server's number on a verdict about the balance (a /usage reading, the detail of a refusal for credits): a whole number
 *  of 0 or more, else none (an older server, an account that is not metered, a value no server sends). */
export function balanceSeqOf(raw: unknown): number | null {
  if (!raw || typeof raw !== "object") return null;
  const seq = (raw as { balance_seq?: unknown }).balance_seq;
  return typeof seq === "number" && Number.isSafeInteger(seq) && seq >= 0 ? seq : null;
}

/** Whether verdict `x` is newer for the account's own figures than the one shown. Never one that counts for another
 *  identity than the one the app acts for now. With nothing shown for this identity, one heard for a call this run sent is
 *  newer, and one heard late (`late`: for an order the app took over, or after its result was ready) cannot be placed, so it
 *  is not. A reading asked for after the verdict shown landed is newer whatever its number: the server made it later (after a
 *  restore its numbers may have gone back). Otherwise the larger number, where both have one and they differ; else the later
 *  in the app's own order, in which a verdict heard late has no place. */
function newerForTheAccount(x: Placed, late: boolean): boolean {
  if (x.epoch !== identityEpoch()) return false;
  const shown = shownAccount;
  if (shown === null || shown.epoch !== x.epoch) return !late;
  if (x.asked !== null && x.asked > shown.landed) return true;
  if (x.seq !== null && shown.seq !== null && x.seq !== shown.seq) return x.seq > shown.seq;
  return !late && x.at > shown.at;
}

/** Note what verdict `x` says of the shared pause when it stands later in the app's own order than the word shown, for the
 *  identity the app acts for now: whether it moved the pause. */
function placePause(paused: boolean, x: Placed): boolean {
  if (x.epoch !== identityEpoch()) return false;
  const shown = shownPause;
  if (shown !== null && shown.epoch === x.epoch && x.at <= shown.at) return false;
  shownPause = { paused, epoch: x.epoch, at: x.at };
  return true;
}

/** Whether free AI is paused for everyone, as the newest word on it for the identity the app acts for now says. */
function paused(): boolean {
  return shownPause !== null && shownPause.paused && shownPause.epoch === identityEpoch();
}

/** The shared pause alone moved: the figures stay those of the verdict shown. */
function showPause(): void {
  const p = paused();
  set({ over: state.metered && (accountOver || p), globalPaused: p ? true : undefined });
}

/** What a reading says of the shared pause: on, off, or nothing (a reply that does not say, as an older server's may not). */
function pauseSaidBy(j: {
  metered?: unknown;
  over?: unknown;
  pause_scope?: unknown;
}): boolean | null {
  if (!j.metered || j.over === false) return false;
  if (j.over !== true) return null;
  return j.pause_scope === "global" ? true : j.pause_scope === "user" ? false : null;
}

export function subscribeUsage(fn: () => void): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

/** Whether the balance shown was taken in after the server said whether paid plans are open (billingHeard). */
let shownHeard = false;

function set(next: Partial<UsageState>): void {
  const merged = { ...state, ...next };
  if (!merged.metered || !merged.over || merged.globalPaused !== true) delete merged.globalPaused;
  if (!merged.metered || !(typeof merged.held === "number" && merged.held > 0)) delete merged.held;
  // Billing exists only for a metered account whose server said so; without it, nothing of it is kept.
  if (!merged.metered || merged.billing === undefined) {
    delete merged.billing;
    delete merged.wallet;
    delete merged.freeGrant;
  }
  if (merged.wallet === undefined) delete merged.wallet;
  if (merged.freeGrant === undefined) delete merged.freeGrant;
  // The permission ends with what is shown, and before anyone is told: billing work never outlives the screen's word.
  if (merged.billing === undefined) setBillingGrant(null);
  // Keep object identity stable when nothing changed (avoids useSyncExternalStore churn). Whether the server has said if
  // paid plans are open is part of what is shown: a balance that changed only in that is a new one, and is told, as the
  // words of a refusal read now change with it (refusalWording).
  if (
    merged.metered === state.metered &&
    merged.used === state.used &&
    merged.limit === state.limit &&
    merged.remaining === state.remaining &&
    merged.over === state.over &&
    merged.globalPaused === state.globalPaused &&
    merged.held === state.held &&
    sameBilling(merged, state) &&
    shownHeard === billingHeard
  ) {
    return;
  }
  shownHeard = billingHeard;
  state = merged;
  for (const fn of [...listeners]) fn();
}

/** Billing (and the device answer, ./device.ts) belong to the account on the server that said so: any change of
 *  either ends them at once, before anything else can read them. Listened for from the first read of /usage, the only
 *  thing that can open billing, so nothing is ever open without it. */
let listening = false;
function listenForIdentityChanges(): void {
  if (listening) return;
  listening = true;
  onIdentityChange(() => {
    billingHeard = false;
    set({ ...NO_BILLING });
  });
}

/** The grant a reply carries, for the server and identity it was sent under: the one already held when nothing about
 *  it changed (so work under it carries on), a new one otherwise. */
function grantFor(server: string, epoch: number, mode: UsageState["billing"]): BillingGrant | null {
  if (mode === undefined) return null;
  const held = billingGrant();
  return held && held.server === server && held.epoch === epoch && held.mode === mode
    ? held
    : { server, epoch, mode };
}

/** Fetch the caller's credit balance. No-op visual when unmetered/unreachable. */
export async function refreshUsage(): Promise<void> {
  // Counted before anything is awaited: the app's order is the order it asked in.
  const asked = ++clock;
  touched = asked;
  const server = apiBase();
  const epoch = identityEpoch();
  listenForIdentityChanges();
  let askedForTheHash = false;
  try {
    const res = await authedFetch(`${server}/usage`);
    if (!res.ok) return;
    const j = (await res.json()) as Partial<UsageState> & { pause_scope?: unknown };
    const raw = j as unknown as Record<string, unknown>;
    // A reading asked before the app came to act for another account or server with no sign-out between is taken as it
    // always was: only when nothing was asked, heard or signed out of after it was asked, and then as the word of now, its
    // number set aside (it numbers another identity's row).
    const before = epoch !== identityEpoch();
    if (before && touched !== asked) return;
    const reading: Placed = {
      seq: j.metered && !before ? balanceSeqOf(raw) : null,
      epoch: identityEpoch(),
      asked,
      at: asked,
      landed: ++clock,
    };
    // How the shared pause stands is placed by the order the app asked in, whatever this reading's figures are worth.
    const pause = pauseSaidBy(j);
    const pauseMoved = pause !== null && placePause(pause, reading);
    if (!newerForTheAccount(reading, false)) {
      if (pauseMoved) showPause();
      return;
    }
    shownAccount = reading;
    askedForTheHash = noteDeviceHashAnswer(raw.device_hash === "send", server, epoch);
    // What this reply says about billing counts only for the server and the account it was sent for: one that lands
    // after either changed opens nothing.
    const current = server === apiBase() && epoch === identityEpoch();
    if (current) billingHeard = true;
    if (!j.metered) {
      accountOver = false;
      set({ metered: false, over: false, globalPaused: undefined, ...NO_BILLING });
      return;
    }
    const limit = Number(j.limit ?? 0);
    const remaining = Number(j.remaining ?? 0);
    accountOver = (j.over === true && j.pause_scope !== "global") || (limit > 0 && remaining <= 0);
    const billing = current ? billingFields(raw) : NO_BILLING;
    setBillingGrant(grantFor(server, epoch, billing.billing));
    const p = paused();
    set({
      metered: true,
      used: Number(j.used ?? 0),
      limit,
      remaining,
      over: accountOver || p,
      globalPaused: p ? true : undefined,
      held: heldFrom(j.held),
      ...billing,
    });
  } catch {
    /* offline / unreachable — leave the last known balance */
  } finally {
    // The reply that asked for the hash was sent without it, so what it says about free credits was decided without
    // this computer: read again, this time with it.
    if (askedForTheHash) void refreshUsage();
  }
}

/** A refusal for credits, placed as `x` (`late`: heard for an order the app took over, or after its result was ready). A
 *  refusal for the shared window heard for a call this run sent says free AI is paused, as of when it was heard; one heard
 *  late cannot be placed against what was said of the pause, and a refusal for the account's own credits says nothing of
 *  it, so neither starts or ends it: only a reading ends a pause (#289). Its figures are shown when it is newer for the
 *  account (newerForTheAccount), with its own words on what is left. */
function placeRefusal(detail: unknown, x: Placed, late: boolean): void {
  const global = isGlobal(detail);
  const pauseMoved = global && !late && placePause(true, x);
  if (!newerForTheAccount(x, late)) {
    if (pauseMoved) showPause();
    return;
  }
  shownAccount = x;
  const reservation = unaffordableReservation(detail);
  if (reservation) {
    accountOver = false;
    const p = paused();
    set({
      metered: true,
      used: reservation.used,
      limit: reservation.limit,
      remaining: reservation.remaining,
      over: p,
      globalPaused: p ? true : undefined,
    });
    return;
  }
  const d = (detail && typeof detail === "object" ? detail : {}) as {
    used?: number;
    limit?: number;
    remaining?: number;
    scope?: string;
  };
  const used = Number(d.used ?? state.used);
  const limit = Number(d.limit ?? state.limit);
  const headroom = Number.isFinite(d.remaining)
    ? Number(d.remaining)
    : state.metered && state.used === used && state.limit === limit
      ? state.remaining
      : limit - used;
  const remaining = global ? Math.max(0, headroom) : 0;
  accountOver = !global || (limit > 0 && remaining <= 0);
  const p = paused();
  set({
    metered: true,
    over: accountOver || p,
    used,
    limit,
    remaining,
    globalPaused: p ? true : undefined,
    // A refusal that says why an account without free credits has none is shown at once. One that says nothing of it
    // keeps the reason the balance gave, for the profile, while the refusal is still at a limit of 0 with no paid credits
    // on record; a refusal at a limit above 0 ends it. The words of a refusal never use it (outOfAllCreditsWords). Kept
    // only where billing is on (`set` drops it otherwise).
    freeGrant:
      parseFreeGrant((detail as { free_grant?: unknown } | null)?.free_grant) ??
      (!global && withoutAnyCredits(limit, state.wallet) ? state.freeGrant : undefined),
  });
}

/** Reflect a 402 at once, before the next reading lands. `askedUnder` is the identity (./identity.ts) the refused call was
 *  made for, read when it was sent (left out, the identity of now). A refusal heard after that identity changed is another
 *  account's and writes nothing; one the server numbered below the verdict shown is older than it, and its figures are not
 *  shown (art-daddy/backlog#1020). One numbered the same or higher, or with no number to compare, is shown, as it always
 *  was. Each is reported, as before. */
export function markOverLimit(detail: unknown, askedUnder: number = identityEpoch()): void {
  const heard = ++clock;
  touched = heard;
  placeRefusal(
    detail,
    { seq: balanceSeqOf(detail), epoch: askedUnder, asked: null, at: heard, landed: heard },
    false,
  );
  if (unaffordableReservation(detail)) return;
  const d = (detail && typeof detail === "object" ? detail : {}) as {
    used?: number;
    limit?: number;
    scope?: string;
  };
  // Reported HERE rather than at the three 402 call sites: ai.ts and both agent round senders
  // all funnel through this, so one of them growing a fourth caller cannot miss it. A hard stop
  // mid-project is indistinguishable from churn in the funnel otherwise -- the ledger knows, the
  // event stream did not.
  void import("./appEvents")
    .then((m) =>
      m.reportCreditsExhausted(
        `${d.scope ?? "user"} limit: ${Number(d.used ?? state.used)}/${Number(d.limit ?? state.limit)}`,
      ),
    )
    .catch(() => undefined);
}

/** A refusal for credits heard for an order the app took over, or after its result was ready (./creditWall.ts
 *  creditWallWords). The app cannot place it against what it shows except by the server's number on it, so its figures are
 *  shown only when numbered above the verdict shown, for the identity it was heard for (`heardUnder`), and it never starts
 *  or ends the shared pause (#289). Nothing is reported, as before. */
export function markIfNewer(detail: unknown, heardUnder: number): void {
  const heard = ++clock;
  touched = heard;
  placeRefusal(
    detail,
    { seq: balanceSeqOf(detail), epoch: heardUnder, asked: null, at: heard, landed: heard },
    true,
  );
}

/** Drop the balance when the identity goes away — a signed-out or revoked session
 *  must never keep showing the previous account's credits. Billing and the server's answer about the device hash go
 *  with it: they belong to that account (src/api/identity.ts tells everything that holds one). `signInOver` is false
 *  only where another account has signed in already and the server has just confirmed it: its sign-in began before, and
 *  ending it here would take back that yes and end what was held for it. */
export function clearUsage(signInOver = true): void {
  touched = ++clock;
  shownAccount = null;
  shownPause = null;
  accountOver = false;
  billingHeard = false;
  if (signInOver) identityChanged();
  set({
    metered: false,
    used: 0,
    limit: 0,
    remaining: 0,
    over: false,
    globalPaused: undefined,
    ...NO_BILLING,
  });
  // A new identity gets a fresh wall; without this, the next account's first 402 is silent.
  void import("./appEvents").then((m) => m.resetCreditsExhausted()).catch(() => undefined);
}

/** Where the account's subscription stands, as the app's billing state says (src/billing/store.ts gives the reader and how
 *  to watch what it reads, src/billing/subscription.ts the rule; this module cannot import the store, which imports it).
 *  Until a reader is given, no account has one, and the words are those true for anyone. */
let standing: () => SubscriptionStanding = () => "none";
let unwatchStanding: () => void = () => undefined;
/** Whoever shows the words of a refusal read now (subscribeRefusalWording), told when where the subscription stands may
 *  have changed. */
const wordingListeners = new Set<() => void>();

/** `read` says where the subscription stands now; `watch` calls back whenever what it reads changes, and gives back how
 *  to stop. */
export function readSubscriptionWith(
  read: () => SubscriptionStanding,
  watch: (changed: () => void) => () => void,
): void {
  unwatchStanding();
  standing = read;
  unwatchStanding = watch(() => {
    for (const fn of [...wordingListeners]) fn();
  });
}

/** The one way to get more the words name in the app, for where the account's subscription stands (the owner's words of
 *  19 Dec): anyone without one is told to get more credits, an active subscriber to upgrade the plan or add credits, and
 *  one whose payment is overdue, whose plan cannot be changed, that it is overdue and to update the payment method or
 *  add credits (art-daddy/backlog#1007). Each is on the Credits page. */
const WAY_FOR: Readonly<Record<SubscriptionStanding, string>> = {
  none: MORE_ON_THE_CREDITS_PAGE,
  subscribed: UPGRADE_ON_THE_CREDITS_PAGE,
  overdue: OVERDUE_ON_THE_CREDITS_PAGE,
};

/** Every way to get more a refusal can name in the app (WAY_FOR), so the way a saved one names can be found. */
export const WAYS_TO_GET_MORE: ReadonlyArray<string> = Object.values(WAY_FOR);

/** The one way to get more a refusal made now names in the app (WAY_FOR): where paid plans are open for the account, the
 *  way for where its subscription stands now, and otherwise the way for anyone, though no refusal names a way then
 *  (wayOutForTheModel). A refusal made now and a saved one worded when it is read both take their way from here, so the
 *  two never name different ways. */
export function wayToGetMore(plansOpen = state.billing !== undefined): string {
  return WAY_FOR[plansOpen ? standing() : "none"];
}

/** What the words of a refusal for credits read now are chosen by (wordedNow, forThePerson): whether paid plans are open
 *  (or the server has not said yet) and the one way to get more they name. It is the same while a saved refusal reads the
 *  same, so a surface that shows one renders again exactly when its words change (src/components/useRefusalWording.ts;
 *  art-daddy/backlog#1082). */
export function refusalWording(): string {
  const mode = billingMode();
  return `${mode} ${wayToGetMore(mode === "open")}`;
}

/** Whether the server has said, for this account and server, whether paid plans are open. Until it has, a saved refusal
 *  that names a way to get more keeps it (wordedNow), and the out-of-credits offer beside it shows nothing
 *  (src/components/DiscordCreditsCta.tsx). */
export function billingSaid(): boolean {
  return billingMode() !== "unknown";
}

/** Calls `fn` whenever the words of a refusal for credits read now may have changed (refusalWording): the balance, which
 *  says whether paid plans are open and whether the server has said, or where the subscription stands. Gives back how to
 *  stop. */
export function subscribeRefusalWording(fn: () => void): () => void {
  wordingListeners.add(fn);
  const stop = subscribeUsage(fn);
  return () => {
    wordingListeners.delete(fn);
    stop();
  };
}

/** Thrown by the request wrappers on an HTTP 402 (credit limit reached). */
export class CreditLimitError extends ArtDaddyError {
  readonly code: string;
  readonly expected = true;
  detail: unknown;
  /** Whether the server said paid plans were open for the account when the refusal was made: the words are chosen then. */
  private readonly plansOpen: boolean;
  /** Whether the refusal was at a limit of 0 for an account with no paid credits on record (see outOfAllCredits). */
  private readonly outOfAll: boolean;
  /** `context` is what the caller knows that a 402 does not, e.g. that nothing was submitted. */
  constructor(detail: unknown, context?: string) {
    // `message` is what a tool result carries to the MODEL, so it has to say STOP. Without that
    // a model reads "limit reached" as this call failing and tries the next paid tool, which
    // cannot succeed either -- the same mistake the 401 path already paid for. The way out is
    // spelled out (wayOutForTheModel) because over MCP this sentence is all a person is shown;
    // the MCP door says there to open the same screen in the ArtDaddy app (outsideTheApp).
    const global = isGlobal(detail);
    const reservation = unaffordableReservation(detail);
    // Billing is off only once the server said so for this account: until then a refusal cannot tell off from live, and
    // is worded for both (wayOutForTheModel).
    const mode = billingMode();
    const plansOpen = mode === "open";
    const outOfAll = plansOpen && !global && !reservation && outOfAllCredits(detail);
    // The one way to get more the words name, chosen with them from where the subscription stands then.
    const way = wayToGetMore(plansOpen);
    // What the caller knows and the refusal are sentences of their own, billing on or off (art-daddy/backlog#797). With
    // billing off and nothing said before it, a refusal keeps the words it always had, to the byte.
    const told = context ? `${capital(context)}. ` : "";
    const refusal = (text: string): string => (plansOpen || context ? capital(text) : text);
    super(
      reservation
        ? `${told}${reservationMessage(reservation)} ${REQUEST_NOT_SUBMITTED} ` +
            reservationWayOut(mode, reservationNumbers(reservation), way)
        : markOutOfCredits(
            told +
              refusal(
                global
                  ? "ArtDaddy's shared AI budget is used up for now"
                  : outOfAll
                    ? "this account is out of credits"
                    : "the credit limit is reached",
              ) +
              ", so no paid call can succeed right now. Do NOT retry this or any other paid tool — tell the user" +
              wayOutForTheModel(global, mode, outOfAll ? outOfAllCreditsWords(detail) : null, way),
            plansOpen ? (global ? "paused" : outOfAll ? "out" : "limit") : undefined,
          ),
    );
    this.code = reservation ? "credit_request_unaffordable" : CREDIT_LIMIT;
    this.name = "CreditLimitError";
    this.detail = detail;
    this.plansOpen = plansOpen;
    this.outOfAll = outOfAll;
  }

  /** What a person sees; `message` is aimed at the model. Free credits are one-time, so it
   *  must never promise they come back on their own. An account at a limit of 0 with no paid credits on record is out of
   *  credits, never at a limit it reached. */
  get userMessage(): string {
    const reservation = unaffordableReservation(this.detail);
    if (reservation) return reservationMessage(reservation);
    if (isGlobal(this.detail)) return this.plansOpen ? FREE_AI_PAUSED : CREDITS_PAUSED;
    return this.plansOpen && !this.outOfAll ? CREDIT_LIMIT_REACHED : OUT_OF_CREDITS;
  }
}

interface ReservationRefusal {
  used: number;
  limit: number;
  remaining: number;
  requested: number;
}

/** Whether paid plans are open for the account (`open`), the server said they are not (`off`), or it has not said yet for
 *  this account and server (`unknown`: no /usage reply taken in since, see billingHeard). */
type BillingMode = "open" | "off" | "unknown";

/** The billing mode as the app knows it now: what a refusal made now is worded for, and a saved one read now. */
function billingMode(): BillingMode {
  return state.billing !== undefined ? "open" : billingHeard ? "off" : "unknown";
}

/** What the model is told to tell the person, chosen when the refusal is made. Where the server says paid plans are open
 *  for the account, the words to say for each case, in quotes and in short sentences: the credits are used up, free AI is
 *  paused for everyone while paid plans still work, or the account is out of credits (`outWords`, see
 *  outOfAllCreditsWords). Each ends with the one way to get more (`way`): the Credits page, never where on the screen it
 *  is (the app shows its button with the reply), which the MCP door turns into opening Credits in the ArtDaddy app
 *  (outsideTheApp); and the agent is told to suggest no other (art-daddy/backlog#847). Where the server said they are
 *  not, the Discord, exactly as it always was. Where it has not said yet, only what is true either way, with no way to
 *  more credits named and none to be suggested: paid plans may be open, and then the Discord is never the way
 *  (art-daddy/backlog#848). */
function wayOutForTheModel(
  global: boolean,
  mode: BillingMode,
  outWords: string | null,
  way: string,
): string {
  const what = global
    ? "AI generation is paused for everyone right now"
    : "they are out of credits";
  if (mode === "off")
    return (
      ` ${what}, tell them they can ` +
      `join the ArtDaddy Discord (${DISCORD_URL}) and raise a request, and stop.`
    );
  if (mode === "unknown") return ` ${what}, and stop. ${NO_OTHER_WAY}`;
  const words = global
    ? `${FREE_AI_PAUSED} ${PAID_PLANS_STILL_WORK} ${way}`
    : `${outWords ?? USED_ALL_CREDITS} ${way}`;
  return `, in these words or close to them: "${words}", and stop. ${NO_OTHER_WAY}`;
}

/** What the model is told to tell the person when one request needs more than is left, where paid plans are open: both
 *  numbers, and the one way to get more. Never that the credit limit is reached: other work that fits still runs. */
function notEnoughWords(
  { requested, remaining }: { requested: string; remaining: string },
  way: string,
): string {
  return `${NOT_ENOUGH_CREDITS}. It needs up to ${requested} and you have ${remaining} left. ${way}`;
}

/** What the model is told after one request that needs more than is left was refused, for the billing mode: where paid
 *  plans are open, the words to say with both numbers and the one way to get more, and to suggest no other; otherwise to
 *  ask before anything smaller is made, with no way named, and where the server has not said, none to be suggested. */
function reservationWayOut(
  mode: BillingMode,
  numbers: { requested: string; remaining: string },
  way: string,
): string {
  return (
    (mode === "open"
      ? `Tell the user, in these words or close to them: "${notEnoughWords(numbers, way)}". ${NO_OTHER_WAY} ` +
        "Then offer a smaller or cheaper request, and ask the user to approve it before substituting anything; "
      : (mode === "unknown" ? `${NO_OTHER_WAY} ` : "") +
        "Ask the user to approve a smaller or cheaper request before substituting anything; ") +
    "other work that fits the remaining credit is not blocked."
  );
}

/** The ways to get more a refusal names in the app, each with what it is told outside the app, where there is no screen
 *  to click: to open the same page in the ArtDaddy app, never a web page (the owner, 19 Dec; art-daddy/backlog#847). */
const OUTSIDE_THE_APP: ReadonlyArray<readonly [string, string]> = [
  [MORE_ON_THE_CREDITS_PAGE, `${OPEN_CREDITS_IN_THE_APP} to get more credits`],
  [UPGRADE_ON_THE_CREDITS_PAGE, `${OPEN_CREDITS_IN_THE_APP} to upgrade your plan or add credits`],
  [
    OVERDUE_ON_THE_CREDITS_PAGE,
    `${PAYMENT_OVERDUE} ${OPEN_CREDITS_IN_THE_APP} to update your payment method or add credits`,
  ],
];

/** A text as it is told outside the app (the MCP door, src/mcp/bridge.ts): a refusal for credits says to open Credits in
 *  the ArtDaddy app in place of the app's Credits page, which a program outside the app cannot open. Any other text is
 *  returned as it is. */
export function outsideTheApp(text: string): string {
  if (!isCreditRefusal(text)) return text;
  return OUTSIDE_THE_APP.reduce((told, [inApp, outside]) => told.split(inApp).join(outside), text);
}

// A refusal for credits is kept as it was made: in a chat, on a ref, in a job's record. The agent reads it again with
// each round, and over MCP when it asks, maybe after paid plans opened or closed, or the subscription changed. So it is
// worded when it is read, as a refusal made then would be (art-daddy/backlog#1001): what it was made for as saved, and the
// way out for the billing mode and the subscription now. What is saved is never changed.

/** Whole patterns one after another, as one that finds every match in a text. Each piece is a pattern by itself: one
 *  written in the code cannot hold half a group. */
function inTurn(...parts: RegExp[]): RegExp {
  return new RegExp(parts.map((part) => part.source).join(""), "g");
}

/** A refusal for credits (CreditLimitError) as every build wrote one. How it begins is kept as saved: the case it was made
 *  for, its first letter as written, and never to retry. Then the way out it named: the words to say (`words`, where paid
 *  plans were open), the Discord (billing off), or none (before the server said, and in the first builds). Then, where
 *  it was given, the instruction to suggest no other way. */
const savedRefusal = inTurn(
  /(?<head>(?:(?<budget>ArtDaddy's shared AI budget is used up for now)|[Tt]he credit limit is reached|(?<outOfAll>[Tt]his account is out of credits)|(?<noGrant>[Tt]his account has no free credits)), so no paid call can succeed right now\. Do NOT retry this or any other paid tool — tell the user)/,
  /(?:, in these words or close to them: "(?<words>[^"]*)", and stop\.| (?:they are out of credits|their credits are exhausted|(?<paused>AI generation is paused for everyone right now)), tell them they can [^\n]*?, and stop\.| (?:they are out of credits|their credits are exhausted|(?<pausedAlone>AI generation is paused for everyone right now)),? and stop\.)/,
  /(?: Do not suggest any other app, service, tool or workaround, or any other way to get credits\.)?/,
);

interface SavedRefusalParts {
  head: string;
  budget?: string;
  outOfAll?: string;
  noGrant?: string;
  words?: string;
  paused?: string;
  pausedAlone?: string;
}

/** A refusal of one request that needs more than is left, as every build wrote one. Both numbers and that nothing was
 *  submitted are kept as saved. Then what the agent was told to say (`said`, where paid plans were open) and do, with or
 *  without the instruction to suggest no other way. */
const savedReservation = inTurn(
  /(?<head>This request needs up to (?<need>\S+) credits?; (?<left>\S+) credits? remains?\. The request was not submitted and you were not charged\. Do NOT retry the same request\. )/,
  /(?:Tell the user, in these words or close to them: "(?<said>[^"]*)"\. (?:Do not suggest any other app, service, tool or workaround, or any other way to get credits\. )?Then offer a smaller or cheaper request, and ask the user to approve it before substituting anything; |(?:Do not suggest any other app, service, tool or workaround, or any other way to get credits\. )?Ask the user to approve a smaller or cheaper request before substituting anything; )/,
  /other work that fits the remaining credit is not blocked\./,
);

interface SavedReservationParts {
  head: string;
  need: string;
  left: string;
  said?: string;
}

/** The way to get more that words to say end with, where it is one a refusal names now (WAYS_TO_GET_MORE). */
function wayIn(words: string): string | null {
  return (
    [...WAYS_TO_GET_MORE]
      .sort((a, b) => b.length - a.length)
      .find((way) => words === way || words.endsWith(` ${way}`)) ?? null
  );
}

/** The words a saved refusal for the account's own credits gives to say before its way to get more, where paid plans are
 *  open: those it was given, before a way named now (`named`) or before the one builds named until the Credits page, which
 *  began "You can get more"; else those a refusal made now for its case is given (null: wayOutForTheModel's own). */
function wordsBefore(parts: SavedRefusalParts, named: string | null): string | null {
  const { words } = parts;
  const given =
    words === undefined
      ? undefined
      : named !== null
        ? words.slice(0, words.length - named.length)
        : /^(.*?) ?You can get more\b/.exec(words)?.[1];
  if (given?.trim()) return given.trim();
  if (parts.outOfAll !== undefined) return OUT_OF_CREDITS_WORDS;
  return parts.noGrant !== undefined ? NO_FREE_CREDITS : null;
}

/** A saved refusal for credits worded for the billing mode now: how it begins as saved, then the way out a refusal made
 *  now for the same case is given (wayOutForTheModel), with the words it was given to say before its way, where paid
 *  plans are open. Before the server says whether they are, words to say that end with a way named now are kept (a
 *  refusal made where paid plans are open, as the app's evals make them); any other way out, the Discord or a screen
 *  or page no longer named, becomes none. */
function refusalNow(
  saved: string,
  parts: SavedRefusalParts,
  mode: BillingMode,
  way: string,
): string {
  const global = [parts.budget, parts.paused, parts.pausedAlone].some(Boolean);
  const named = parts.words === undefined ? null : wayIn(parts.words);
  if (mode === "unknown" && named !== null) return saved;
  const outWords = mode === "open" && !global ? wordsBefore(parts, named) : null;
  return parts.head + wayOutForTheModel(global, mode, outWords, way);
}

/** A saved refusal of one request that needs more than is left, worded for the billing mode now: both numbers and that
 *  nothing was submitted as saved, then what a refusal made now tells the agent (reservationWayOut). Before the server
 *  says, words to say that end with a way named now are kept, as in refusalNow. */
function reservationNow(
  saved: string,
  parts: SavedReservationParts,
  mode: BillingMode,
  way: string,
): string {
  if (mode === "unknown" && parts.said !== undefined && wayIn(parts.said) !== null) return saved;
  const numbers = { requested: parts.need, remaining: parts.left };
  return parts.head + reservationWayOut(mode, numbers, way);
}

/** A text with each refusal for credits in it worded for the billing mode now, and every other word as it is. */
function wordedFor(text: string, mode: BillingMode, way: string): string {
  if (!/Do NOT retry/.test(text)) return text;
  return text
    .replace(savedRefusal, (saved: string, ...rest: unknown[]) =>
      refusalNow(saved, rest.at(-1) as SavedRefusalParts, mode, way),
    )
    .replace(savedReservation, (saved: string, ...rest: unknown[]) =>
      reservationNow(saved, rest.at(-1) as SavedReservationParts, mode, way),
    );
}

/** Whether a field of a reply reports a failure: `error`, or a name ending `_error` (inspect_color's `reference_error`). */
export function isFailureKey(key: string): boolean {
  return key === "error" || key.endsWith("_error");
}

/** A failure as the agent reads it now, in the app or outside it: each refusal for credits in it worded as a refusal made
 *  now would be, for the billing mode and the subscription now (art-daddy/backlog#1001). A text is a failure the app
 *  tells. In a reply, only what it reports as failed is read so (a field isFailureKey names, at any depth, and all within
 *  it): what a tool read or a person wrote passes word for word, a refusal quoted in it included. Nothing given is
 *  changed: a value with nothing worded otherwise is returned as it is, and any other as a copy. */
export function wordedNow<T>(value: T): T {
  const mode = billingMode();
  const way = wayToGetMore(mode === "open");
  const copies = [new Map<object, unknown>(), new Map<object, unknown>()];
  const read = (item: unknown, failure: boolean): unknown => {
    if (typeof item === "string") return failure ? wordedFor(item, mode, way) : item;
    if (!item || typeof item !== "object") return item;
    const copied = copies[failure ? 1 : 0];
    if (copied.has(item)) return copied.get(item);
    // A value met again inside itself is read as it is.
    copied.set(item, item);
    let copy: unknown = item;
    if (Array.isArray(item)) {
      const items = item.map((each: unknown) => read(each, failure));
      if (items.some((each, i) => each !== item[i])) copy = items;
    } else if ([Object.prototype, null].includes(Object.getPrototypeOf(item))) {
      const fields = Object.entries(item);
      const now = fields.map(([key, each]) => read(each, failure || isFailureKey(key)));
      if (now.some((each, i) => each !== fields[i][1]))
        copy = Object.fromEntries(fields.map(([key], i) => [key, now[i]]));
    }
    copied.set(item, copy);
    return copy;
  };
  return read(value, typeof value === "string") as T;
}

/** Whether a refusal for the account's own credits is at a limit of 0 or less while the balance shows no paid credits on
 *  record. Such an account may never have had credits to spend, so it is told it is out of credits, never that it
 *  reached its credit limit (art-daddy/backlog#800); one with paid credits on record, all spent, is at its credit limit. */
function outOfAllCredits(detail: unknown): boolean {
  const d = (detail && typeof detail === "object" ? detail : {}) as { limit?: unknown };
  return withoutAnyCredits(Number(d.limit ?? state.limit), state.wallet);
}

function withoutAnyCredits(limit: number, wallet: UsageState["wallet"]): boolean {
  return Number.isFinite(limit) && limit <= 0 && wallet === undefined;
}

/** The words the agent is told to say to an account that is out of credits: the reason the refusal itself gives, where
 *  it is one the person can act on (free credits are paused, or this account has none), and otherwise only that it is
 *  out of credits. A reason an earlier balance gave may no longer hold, so it is never repeated here, and a paid call
 *  just refused is never one to try again (review-225). */
function outOfAllCreditsWords(detail: unknown): string {
  const grant = parseFreeGrant((detail as { free_grant?: unknown } | null)?.free_grant);
  if (!grant || grant.reason === "unavailable") return OUT_OF_CREDITS_WORDS;
  return grant.reason === "grants_paused"
    ? freeGrantMessage(grant, { canBuy: false, formatDate })
    : NO_FREE_CREDITS;
}

/** Whether the balance is that of an account refused for its own credits at a limit of 0 or less with no paid credits on
 *  record (see outOfAllCredits): then it is out of credits, never at a credit limit. Only where paid plans are open. */
export function withoutFreeCredits(usage: UsageState): boolean {
  return (
    usage.billing !== undefined &&
    usage.over &&
    usage.globalPaused !== true &&
    withoutAnyCredits(usage.limit, usage.wallet)
  );
}

/** Credit balances are fractional and arrive as decimals, so the server's `remaining` and this side's `limit - used` can
 *  differ by floating-point rounding (500.4 - 0.6 is 499.79999999999995, not 499.8). Within a few units in the last place
 *  of the larger number they agree: a millionth of a credit is still told apart at ten million credits. */
function roundingOf(...values: number[]): number {
  return 64 * Number.EPSILON * Math.max(1, ...values.map(Math.abs));
}

function unaffordableReservation(detail: unknown): ReservationRefusal | null {
  if (!detail || typeof detail !== "object") return null;
  const candidate = detail as Record<string, unknown>;
  if (candidate.scope !== "user") return null;
  const values = [candidate.used, candidate.limit, candidate.remaining, candidate.requested];
  if (!values.every(Number.isFinite)) return null;
  const refusal = candidate as unknown as ReservationRefusal;
  const headroom = refusal.limit - refusal.used;
  return refusal.used >= 0 &&
    refusal.remaining > 0 &&
    refusal.remaining <= headroom + roundingOf(refusal.limit, refusal.used) &&
    refusal.requested > refusal.remaining
    ? refusal
    : null;
}

/** Both numbers as a person reads them: what is left never more than it is (formatCreditsLeft), and never rounded into a
 *  request that seems to fit. */
function reservationNumbers(refusal: ReservationRefusal): { requested: string; remaining: string } {
  const requested = formatCredits(refusal.requested);
  const remaining = formatCreditsLeft(refusal.remaining);
  return Number(requested) <= Number(remaining)
    ? { requested: String(refusal.requested), remaining: String(refusal.remaining) }
    : { requested, remaining };
}

function reservationMessage(refusal: ReservationRefusal): string {
  const { requested, remaining } = reservationNumbers(refusal);
  return (
    `This request needs up to ${requested} credit${requested === "1" ? "" : "s"}; ` +
    `${remaining} credit${remaining === "1" ? " remains" : "s remain"}.`
  );
}

function isGlobal(detail: unknown): boolean {
  return (
    !!detail && typeof detail === "object" && (detail as { scope?: unknown }).scope === "global"
  );
}

/** A part of a refusal that starts a sentence of its own. */
function capital(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}
