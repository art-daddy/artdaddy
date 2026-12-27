// The billing screen's state and every action it can take.
//
// The rules that matter for money live here, in one place a test can reach:
//  * Billing work only under the billing grant (./session.ts). Each action captures the grant it starts under and
//    every request, write, payment page and timer read it makes is checked against it at the last moment: a sign-out,
//    a change of server or billing closing in between makes it commit nothing (an answer that arrives afterwards is
//    dropped without a trace). When a grant ends the store is emptied at once, so a later visitor never sees this
//    account's plan.
//  * One action at a time (`busy`): a second click while the first is in flight does nothing, so a
//    nervous double click cannot start two purchases.
//  * A purchase's request id comes from ./intents and is kept, per server and account, until the SERVER says how the
//    purchase ended (paid, refused outright, or a payment that failed without taking money). Until then the same id
//    is re-sent, and the server hands back what it already made; an answer that was lost is asked for by that id.
//    Time alone never replaces it. The account is the one /me named for the grant's own server and sign-in
//    (src/store/auth.ts): an older answer about who is signed in never picks the id, and without one nothing is bought.
//  * The screen shows what the SERVER says (plans, prices, credits, what can be done). It never
//    adds, converts or predicts a number of its own, except the plain product of a whole-dollar
//    top-up and the rate the server published, which the server re-checks and grants itself.
//  * A change of plan is exactly the one the person saw (./planChange.ts). A question about one stays on screen only while
//    the account and the plan list shown agree with it; when it is answered all of it is read again, and what the person
//    saw goes with the request, so the server makes that change or none. It is never sent without it. What was made is
//    announced, and its payment link opened, only once the account has been read again: a request id kept from a lost
//    answer brings that answer back later, when the change may have been undone, so that read waits until the server
//    looks at Dodo again. Keeping the plan is held to what was seen in the same way: the switch that was on screen is
//    withdrawn, or none.
//  * "Waiting for payment" ends only when a read of the account SHOWS what the page was opened to buy (the plan, or
//    more top-up credits), never because a link was opened or came back, or because something else in the account
//    changed: the return link and a window focus only ask for a fresh read. A top-up spent before it is read shows no
//    more credits, so its own checkout is asked too: paid ends the wait, without claiming what the read does not show.
import { create } from "zustand";

import { readSubscriptionWith, refreshUsage } from "../api/usage";
import { isExpected, toUserMessage } from "../lib/errors";
import { captureError } from "../observability/sentry";
import { verifiedAccount } from "../store/auth";
import { billingApi, type BillingApi } from "./api";
import { BillingError } from "./errors";
import { formatDate, planLabel } from "./format";
import {
  changeIntent,
  clearIntent,
  heldIntent,
  intentId,
  intentsStored,
  planIntent,
  topupIntent,
} from "./intents";
import { UNSAVED_REQUEST, billingMessage, messageForCode, movedSwitchMessage } from "./messages";
import { openBillingLink } from "./openLink";
import { BillingParseError } from "./parse";
import {
  changeInAccount,
  isChangeSeen,
  planQuestion,
  questionStands,
  sameQuestion,
  sameSwitch,
  switchShown,
  type PlanQuestion,
} from "./planChange";
import { toldSwitchAfter, type ToldSwitch } from "./planStatus";
import {
  BillingClosed,
  billingAllowed,
  billingGrant,
  onBillingRevoked,
  type BillingGrant,
} from "./session";
import { subscriptionStanding } from "./subscription";
import type { BillingState, CheckoutView, PlanChangeView, PlansView, SeenChange } from "./types";

export interface BillingDeps {
  api: BillingApi;
  openLink: (url: string, grant: BillingGrant) => Promise<boolean>;
  now: () => number;
  /** Let this much time go by. */
  wait: (ms: number) => Promise<void>;
  /** The balance readout elsewhere in the app follows what billing learns. */
  onChanged: () => void;
  /** The account the server verified (/me) for the server and the sign-in `grant` was given for: a purchase's request
   *  id is kept for it alone. Null while it is not known for exactly those (not read yet, or read for another server
   *  or an earlier sign-in), and then nothing is bought. */
  account: (grant: BillingGrant) => string | null;
}

export interface WaitingFor {
  since: number;
  /** What the payment page was opened to buy; a read of the account that shows it ends the wait. A top-up is shown
   *  by more top-up credits than `topupOver`, the fewest read since the page opened (a purchase only adds to them,
   *  spending only takes away); null until the account has been read. */
  buys: { plan: string } | { topupOver: number | null };
  /** The checkout says the top-up is paid, but no read has shown its credits yet. */
  paid?: boolean;
}

export interface BillingStore {
  plans: PlansView | null;
  state: BillingState | null;
  loading: boolean;
  error: string | null;
  /** The error on screen is about a change that was answered while the account could not be read after it: the person
   *  can ask for another look (`checkAgain`). */
  unseen: boolean;
  notice: string | null;
  /** The action in flight (`plan:pro`, `topup`, `portal`, ...); null when idle. */
  busy: string | null;
  waiting: WaitingFor | null;
  /** The question about a change of plan the person is looking at, not yet answered. It closes by itself when the
   *  account or the plan list shown no longer agrees with it. */
  preview: PlanQuestion | null;
  load: () => Promise<void>;
  /** Ask the server (which asks Dodo) what the account is. `quiet` keeps a failure off the screen;
   *  `force` skips this side's pause between reads (the server keeps its own). */
  refresh: (options?: { quiet?: boolean; force?: boolean }) => Promise<void>;
  /** The top bar's read of the account while the plans screen is closed: the fast read alone. It shows the account and
   *  nothing else (no balance re-read, no words on the screen, never Dodo), and leaves the account to the plans screen
   *  while that is open or opening. */
  readState: () => Promise<void>;
  buyPlan: (plan: string) => Promise<void>;
  buyTopup: (usd: number) => Promise<void>;
  previewChange: (plan: string) => Promise<void>;
  dismissPreview: () => void;
  /** Yes to the question on screen. */
  confirmChange: () => Promise<void>;
  /** Yes to the downgrade dialog's question, as the dialog asked it. Like the one above, it is made only when the server,
   *  asked again, still puts it that way; otherwise the question as it is now is shown, to be answered there. */
  downgrade: (question: PlanQuestion) => Promise<void>;
  /** Read the account again after a change that could not be seen in it (`unseen`). It sends nothing. */
  checkAgain: () => Promise<void>;
  /** Withdraw the switch of plan that is on screen, and only that one. */
  keepPlan: () => Promise<void>;
  openPortal: () => Promise<void>;
  continueUpgrade: () => Promise<void>;
  stopWaiting: () => void;
  reset: () => void;
}

/** What changes when money moves: the plan, its status, a scheduled or open change, the credits, a hold or a block. */
export function signatureOf(state: BillingState): string {
  return JSON.stringify([
    state.subscription?.plan ?? null,
    state.subscription?.status ?? null,
    state.subscription?.scheduled_plan ?? null,
    state.pending_change?.to_plan ?? null,
    state.wallet?.plan ?? 0,
    state.wallet?.topup ?? 0,
    state.wallet?.operator ?? 0,
    state.wallet?.frozen ?? false,
    state.blocked,
  ]);
}

const topupOf = (state: BillingState): number => state.wallet?.topup ?? 0;

const toppingUp = (waiting: WaitingFor | null): boolean =>
  waiting !== null && "topupOver" in waiting.buys;

/** Whether a read of the account shows what a payment page was opened to buy. */
function shows(state: BillingState, buys: WaitingFor["buys"]): boolean {
  if ("plan" in buys) return state.subscription?.plan === buys.plan;
  return buys.topupOver !== null && topupOf(state) > buys.topupOver;
}

/** What is still waited for after a read that does not show it. */
function stillBuying(state: BillingState, buys: WaitingFor["buys"]): WaitingFor["buys"] {
  if ("plan" in buys) return buys;
  return { topupOver: Math.min(buys.topupOver ?? Infinity, topupOf(state)) };
}

/** Has the server said how this checkout ended: paid, refused outright, or a payment that failed without taking money?
 *  Only then may its request id be given up. */
export function checkoutEnded(view: CheckoutView): boolean {
  return (
    view.state === "rejected" ||
    view.payment_status === "succeeded" ||
    view.payment_status === "failed" ||
    view.payment_status === "cancelled"
  );
}

const MIN_REFRESH_GAP_MS = 5_000;

/** The server asks Dodo about an account at most once in 5 s, and answers a refresh in between with what it noted then.
 *  A refresh asked for this long after something was done shows it. */
const LOOKED_SINCE_MS = 5_500;

/** The actions that keep a request id for another try of theirs. */
const KEEPS_AN_ID: ReadonlySet<string> = new Set(["plan", "topup", "change", "check"]);

/** The server could not say what a request did (no answer, one that cannot be read, or it says it is unresolved): read,
 *  do not guess. */
function outcomeUnsure(e: unknown): boolean {
  return (
    e instanceof BillingParseError ||
    (e instanceof BillingError &&
      (e.outcomeUnknown ||
        e.code === "billing_checkout_unresolved" ||
        e.code === "billing_change_unresolved"))
  );
}

/** Refusals that say the account is not what the screen shows: what the person was looking at is closed, and the account
 *  read again. */
const ACCOUNT_MOVED: ReadonlySet<string> = new Set([
  "billing_same_plan",
  "billing_plan_not_active",
  "billing_no_subscription",
  "billing_change_pending",
  "billing_subscription_mismatch",
  "billing_plan_unknown",
  "billing_blocked",
]);

/** The refusals of a change of plan that say this request made nothing: the server gives them before it does anything.
 *  Any other failure leaves open what the request did, a block too (it can come up after the change was made). */
const MADE_NOTHING: ReadonlySet<string> = new Set([
  "billing_change_stale",
  "billing_same_plan",
  "billing_plan_not_active",
  "billing_no_subscription",
  "billing_change_pending",
  "billing_subscription_mismatch",
  "billing_plan_unknown",
  "billing_price_unexpected",
  "invalid_request",
]);

/** A reply that arrived after the store was reset, or after its grant ended: dropped without a trace. */
class StaleReply extends Error {}

function report(e: unknown, action: string): void {
  if (!isExpected(e)) captureError(e, { phase: "billing", action });
}

/** A read that failed before a change was sent. This try is not in doubt then: unlike a lost answer it closes no question,
 *  and nobody is told that it may have gone through or that they may have been charged. What became of an earlier try
 *  whose answer was lost (`earlier`) is still in doubt, and then nobody is told that nothing was changed either. */
function beforeSending(e: unknown, earlier: boolean): unknown {
  const unreadable = e instanceof BillingParseError;
  if (!unreadable && !(e instanceof BillingError && e.outcomeUnknown)) return e;
  if (unreadable) report(e, "change"); // the person is told in the words below, which are not a fault to report
  const doubts = unreadable || e.code === "timeout" || e.code === "billing_provider_unavailable";
  const code = earlier
    ? "billing_change_still_unsure"
    : doubts || messageForCode(e.code) === null
      ? "billing_change_unchecked"
      : e.code;
  return new BillingError(409, code, e.message);
}

/** A change of plan that was sent, and whose answer does not say what it did. No sentence may say then that nothing was
 *  changed or simply ask for another try, so the failures without words for that doubt get the ones that have them. */
function lostAnswer(e: unknown): unknown {
  const unreadable = e instanceof BillingParseError;
  if (unreadable) report(e, "change");
  else if (!(e instanceof BillingError)) return e;
  else if (e.code === "timeout" || e.code === "billing_provider_unavailable") return e;
  else if (!e.outcomeUnknown && e.code !== "billing_conflict") return e;
  return new BillingError(409, "billing_change_unresolved", e.message);
}

/** One piece of billing work: the grant it runs under, and the store's generation when it started. */
interface Work {
  grant: BillingGrant;
  mine: number;
}

/** A checkout whose payment page was opened, waited for: its outcome is asked for once the account shows it, and, for a
 *  top-up, after each read that does not. */
interface Awaiting {
  key: string;
  id: string;
  account: string;
  asking?: boolean;
}

export function createBillingStore(deps: BillingDeps) {
  return create<BillingStore>()((write, get) => {
    /** Every change of what is shown goes through here, so a question about a change of plan is never on screen beside
     *  an account or a plan list it no longer agrees with, whichever read or action brought them. */
    const set = (next: Partial<BillingStore>): void => {
      const { preview, state, plans } = { ...get(), ...next };
      const stands = preview === null || questionStands(preview, state, plans);
      write(stands ? next : { ...next, preview: null });
    };
    let lastRefreshAt = -Infinity;
    let refreshing: Promise<void> | null = null;
    let readingState: Promise<void> | null = null;
    /** Bumped by `reset`: what was asked before it must not reach what is shown after it. */
    let epoch = 0;
    /** The grant what is shown belongs to. */
    let session: BillingGrant | null = null;
    let awaiting: Awaiting | null = null;
    /** Reads of the account are numbered when they are asked for, an action's answer when it arrives (any read asked
     *  for before then may be from before the action). `shown` is the number of the read on screen: an answer older
     *  than it never replaces it. */
    let asked = 0;
    let shown = 0;
    /** The plan list's reads are numbered the same way, on their own. */
    let plansAsked = 0;
    let plansShown = 0;
    let lastPlansAt = -Infinity;
    /** The switch of plan the notice on screen tells of (a downgrade the server made), and the last read asked for
     *  before the change was sent (`since`). */
    let announced: (ToldSwitch & { notice: string; since: number }) | null = null;

    /** Start a piece of billing work, under the grant in force now; null (and nothing happens) while billing is off. */
    const begin = (): Work | null => {
      const grant = billingGrant();
      if (grant === null) return null;
      if (session !== null && session !== grant) get().reset(); // shown under an older grant
      session = grant;
      return { grant, mine: epoch };
    };

    /** May work that started as `w` still commit anything? */
    const live = (w: Work): boolean => w.mine === epoch && billingAllowed(w.grant);

    /** An api call whose answer, or failure, is thrown away if the store was reset, or its grant ended, while it was
     *  out. */
    const fresh = async <T>(w: Work, call: Promise<T>): Promise<T> => {
      let value: T;
      try {
        value = await call;
      } catch (e) {
        throw live(w) && !(e instanceof BillingClosed) ? e : new StaleReply();
      }
      if (!live(w)) throw new StaleReply();
      return value;
    };

    /** The account the work's purchase is for: the one /me named under the work's own grant, or a refusal. */
    const account = (w: Work): string => {
      const verified = deps.account(w.grant);
      if (!verified)
        throw new BillingError(409, "billing_account_unknown", "the account is not known yet");
      return verified;
    };

    /** The server ended this purchase (paid, refused, failed without money): its id may go. Only that id. */
    const ended = (w: Work, a: Awaiting): void => {
      if (live(w)) clearIntent(w.grant, a.account, a.key, a.id);
    };

    /** Ask what became of a checkout that was waited for. A failure says nothing: the next purchase of the same thing
     *  re-sends the id, and the server answers for it then. */
    const confirmEnded = async (w: Work, a: Awaiting): Promise<void> => {
      try {
        if (checkoutEnded(await fresh(w, deps.api.checkout(w.grant, a.id)))) ended(w, a);
      } catch {
        /* see above */
      }
    };

    /** Whether an earlier try of a change to `plan` was never answered: its request id is still held, and the change may
     *  have been made under it. Asked before the id for a new try is taken, which is then that same one. */
    const unanswered = (w: Work, plan: string): boolean => {
      const who = deps.account(w.grant);
      return !!who && heldIntent(w.grant, who, changeIntent(plan)) !== null;
    };

    /** The plan list as read by the read numbered `ticket`; nothing when a newer one is already on screen. */
    const withPlans = (plans: PlansView, ticket: number): { plans?: PlansView } => {
      if (ticket < plansShown) return {};
      plansShown = ticket;
      return { plans };
    };

    /** The account as read by the read numbered `ticket`, for every place that shows a read; null when a newer read is
     *  already on screen. A notice about a switch of plan goes with the first read that does not agree with it
     *  (./planStatus.ts), so it never names a switch or a date the account as last read does not have. */
    const withState = (
      state: BillingState,
      ticket: number,
    ): { state: BillingState; notice?: null } | null => {
      if (ticket < shown) return null;
      shown = ticket;
      if (announced === null || get().notice !== announced.notice) {
        announced = null;
        return { state };
      }
      announced = toldSwitchAfter(announced, state.subscription, ticket > announced.since);
      return announced !== null ? { state } : { state, notice: null };
    };

    const apply = (w: Work, state: BillingState, ticket: number) => {
      if (!live(w)) return;
      const { waiting, state: previous } = get();
      const read = withState(state, ticket);
      if (read === null) return;
      const changed = previous === null || signatureOf(previous) !== signatureOf(state);
      const landed = waiting !== null && shows(state, waiting.buys);
      set({
        ...read,
        ...(landed
          ? { waiting: null, notice: "Your account has been updated." }
          : waiting !== null
            ? { waiting: { ...waiting, buys: stillBuying(state, waiting.buys) } }
            : {}),
      });
      if (landed && awaiting !== null) {
        const waitedFor = awaiting;
        awaiting = null;
        void confirmEnded(w, waitedFor);
      } else if (!landed && awaiting !== null && toppingUp(waiting)) {
        void askPaid(w, awaiting);
      }
      if (changed) deps.onChanged(); // the balance shown elsewhere follows, but only when something moved
    };

    /** A fresh read of the account, for work already under way (it runs under that work's grant). Answers with the account
     *  now shown, or null when it could not be read. */
    const reread = async (w: Work): Promise<BillingState | null> => {
      if (!live(w)) return null;
      lastRefreshAt = deps.now();
      const ticket = ++asked;
      try {
        apply(w, await fresh(w, deps.api.refresh(w.grant)), ticket);
        return get().state;
      } catch {
        return null; // quiet: the screen shows what it has
      }
    };

    /** The same, late enough that the server looks at Dodo again: what it answers right now can be the account from
     *  before something that was done a moment ago, here or somewhere else. */
    const rereadLater = async (w: Work): Promise<BillingState | null> => {
      await deps.wait(LOOKED_SINCE_MS);
      return reread(w);
    };

    /** Ask the checkout a top-up is waited for whether it was paid. Once it was, that is said, and the account is read
     *  again, late enough for the server to have booked it. The wait goes on until a read shows the credits, or the
     *  screen stops looking for them: the checkout can say paid before they are booked. */
    const askPaid = async (w: Work, a: Awaiting): Promise<void> => {
      if (a.asking) return;
      a.asking = true;
      try {
        const view = await fresh(w, deps.api.checkout(w.grant, a.id));
        if (view.payment_status !== "succeeded") return;
        ended(w, a);
        const { waiting } = get();
        if (awaiting !== a || !waiting || !toppingUp(waiting)) return; // over already, or waiting for something else
        awaiting = null;
        set({ waiting: { ...waiting, paid: true }, notice: "Your payment went through." });
        await rereadLater(w);
      } catch {
        /* the next read asks again */
      } finally {
        a.asking = false;
      }
    };

    /** The plan list again, beside a read of the account, while it is on screen: its prices are part of what a question
     *  about a change of plan rests on. Quiet, and no more often than the account. */
    const rereadPlans = async (w: Work): Promise<void> => {
      if (get().plans === null || deps.now() - lastPlansAt < MIN_REFRESH_GAP_MS) return;
      lastPlansAt = deps.now();
      const ticket = ++plansAsked;
      try {
        set(withPlans(await fresh(w, deps.api.plans(w.grant)), ticket));
      } catch (e) {
        if (!(e instanceof StaleReply)) report(e, "plans");
      }
    };

    /** One action at a time. Returns without doing anything when another is running, or while billing is off. */
    const run = async (key: string, work: (w: Work) => Promise<void>) => {
      const w = begin();
      if (w === null || get().busy !== null) return;
      set({ busy: key, error: null, unseen: false, notice: null });
      try {
        await work(w);
      } catch (e) {
        if (e instanceof StaleReply || e instanceof BillingClosed || !live(w)) return;
        const action = key.split(":")[0];
        report(e, action);
        const unseen = e instanceof BillingError && e.code === "billing_change_unseen";
        const unsure = unseen || outcomeUnsure(e);
        const words = toUserMessage(e);
        // Another try is the same request, but after a restart only where storage took its id.
        const unsaved = unsure && KEEPS_AN_ID.has(action) && !intentsStored();
        set({ error: unsaved ? `${words} ${UNSAVED_REQUEST}` : words, unseen });
        if (unsure || (e instanceof BillingError && ACCOUNT_MOVED.has(e.code))) {
          // What the request did is not known, or the account is not what is shown, so what the person was looking at
          // may be stale: close it and show what the account really is before anything is tried again. Where that very
          // read failed it is the person who asks for the next one (`checkAgain`): right now the server would answer
          // with the account from before.
          set({ preview: null });
          if (!unseen) void reread(w);
        }
      } finally {
        if (w.mine === epoch) set({ busy: null });
      }
    };

    /** A wait, from now, for the purchase of `plan`, or of top-up credits (null). */
    const waitFor = (plan: string | null): WaitingFor => {
      const { state } = get();
      const buys = plan !== null ? { plan } : { topupOver: state ? topupOf(state) : null };
      return { since: deps.now(), buys };
    };

    /** Open a payment page and wait for the account to show what it buys (`plan`, or top-up credits: null). When it does
     *  not open, or the work ended while the browser was being asked, nothing is waited for. `a` is the checkout that
     *  page pays for, when it is one. */
    const openAndWait = async (
      w: Work,
      url: string,
      plan: string | null,
      a?: Awaiting,
    ): Promise<void> => {
      const opened = await deps.openLink(url, w.grant);
      if (!live(w)) return;
      if (!opened) {
        set({ error: "We couldn't open your browser. Please try again." });
        return;
      }
      if (a) awaiting = a; // before the wait shows: a read may ask this checkout about it at once
      set({ waiting: waitFor(plan) });
    };

    /** What to do with the checkout a request answered with: open its payment page, or say why not. */
    const present = async (
      w: Work,
      view: CheckoutView,
      a: Awaiting,
      plan: string | null,
    ): Promise<void> => {
      if (view.state === "rejected") {
        ended(w, a); // Dodo refused it outright, so nothing exists and a new request is safe
        throw new BillingError(400, "billing_product_not_supported", "rejected");
      }
      if (view.state !== "ready" || !view.checkout_url) {
        // Still being made, or its outcome is not known: the id stays, so a retry reads this same request.
        throw new BillingError(409, "billing_checkout_unresolved", `checkout is ${view.state}`);
      }
      if (view.payment_status === "succeeded") {
        ended(w, a); // paid: the next purchase of this is a new one
        set({ notice: "That payment has already gone through." });
        await reread(w);
        return;
      }
      if (view.payment_status === "failed" || view.payment_status === "cancelled") {
        ended(w, a); // no money moved, and its page is a dead end: the next try is a new payment
        throw new BillingError(402, "billing_payment_failed", `payment ${view.payment_status}`);
      }
      if (view.payment_status === "processing") {
        // On its way: the id stays (if it fails, the same page lets the person pay again).
        awaiting = a;
        set({
          notice: "Your payment is being processed. This page updates as soon as it lands.",
          waiting: waitFor(plan),
        });
        return;
      }
      // Opened or not, the id stays until the server says how this purchase ended: a retry gets this same checkout.
      await openAndWait(w, view.checkout_url, plan, a);
    };

    const checkout = async (
      w: Work,
      key: string,
      plan: string | null,
      request: (id: string) => Promise<CheckoutView>,
    ): Promise<void> => {
      const a: Awaiting = { key, account: account(w), id: "" };
      a.id = intentId(w.grant, a.account, key);
      let view: CheckoutView;
      try {
        view = await fresh(w, request(a.id));
      } catch (e) {
        if (!(e instanceof BillingError) || e.code !== "billing_checkout_unresolved") throw e;
        // The server is still making this checkout, or lost the answer. It says to read that
        // request's status and never to start a new request, so the id stays and its status is read.
        view = await fresh(w, deps.api.checkout(w.grant, a.id));
      }
      await present(w, view, a, plan);
    };

    /** The question about a change to `plan` as the server puts it now: the account and the plan list are read again beside
     *  its preview, and shown, so what is asked and what is compared with an answer is never older than this. Null when
     *  the three do not agree (./planChange.ts). It only reads. */
    const look = async (w: Work, plan: string): Promise<PlanQuestion | null> => {
      const ticket = ++asked;
      const list = ++plansAsked;
      lastPlansAt = deps.now();
      const asking = deps.api.previewChange(w.grant, plan);
      asking.catch(() => undefined); // its failure is taken below, once the account it is about is on screen
      const [state, plans] = await fresh(
        w,
        Promise.all([deps.api.state(w.grant), deps.api.plans(w.grant)]),
      );
      set(withPlans(plans, list));
      apply(w, state, ticket);
      const preview = await fresh(w, asking);
      // Beside what is on screen rather than what was read here: a newer read may have come back in between.
      const question = planQuestion(preview, get().state, get().plans);
      return question?.to_plan === plan ? question : null;
    };

    const upgradeWaits = (): boolean => (get().state?.pending_change ?? null) !== null;

    /** The same, and when the three do not agree once more after a refresh: the preview is the account as it is now, and
     *  the fast read beside it a copy that can be behind it until the server is asked to look. When the server has only
     *  just looked, a refresh brings that same copy, so there is one more after the server looks again. (An upgrade that
     *  waits for its payment is no such case: there is nothing to ask while it does.) */
    const askFresh = async (w: Work, plan: string): Promise<PlanQuestion | null> => {
      try {
        const question = await look(w, plan);
        if (question !== null || (await reread(w)) === null) return question;
        const second = await look(w, plan);
        if (second !== null || upgradeWaits() || (await rereadLater(w)) === null) return second;
        return await look(w, plan);
      } catch (e) {
        throw beforeSending(e, unanswered(w, plan));
      }
    };

    /** The question once more, after a change that was not made or that the account does not show. Null when there is none
     *  to ask, or it could not be read; the account is read again all the same. */
    const askAgain = async (w: Work, plan: string): Promise<PlanQuestion | null> => {
      try {
        return await askFresh(w, plan);
      } catch {
        await reread(w);
        return null;
      }
    };

    /** What the person asked about, or said yes to, is not what is on offer now. They are told why (`code`), and the
     *  question as it is now takes its place, if there is one. */
    const moved = (w: Work, now: PlanQuestion | null, code: string): void => {
      if (live(w)) set({ preview: now, error: billingMessage(code, 409) });
    };

    /** Why a change was not sent: the account, the price or the switch it replaces moved. That nothing was changed is said
     *  only when no earlier try of it is still in doubt. */
    const notSent = (w: Work, plan: string): string =>
      unanswered(w, plan) ? "billing_change_moved" : "billing_change_stale";

    /** Tell of a change that was made in the terms of the account as read after it, or open its payment page. `made` says
     *  whether the account shows it yet; `since` is the last read asked for before the change was sent. */
    const announce = async (
      w: Work,
      seen: SeenChange,
      view: PlanChangeView,
      made: boolean,
      since: number,
    ): Promise<void> => {
      const { state, plans } = get();
      const sub = state?.subscription ?? null;
      const plan = seen.to_plan;
      if (sub?.plan === plan) {
        set({ notice: "Your account has been updated." });
      } else if (view.payment_link !== null) {
        await openAndWait(w, view.payment_link, plan);
      } else if (seen.kind === "upgrade") {
        set({
          notice:
            "Your upgrade is being processed. Your new credits arrive when the payment lands.",
        });
      } else {
        const listed = plans?.plans ?? [];
        const to = planLabel(plan, listed);
        // The day the account has for the switch, or the one the server answered with while the account does not show it.
        const day = made ? (sub?.scheduled_at ?? null) : view.effective_at;
        // The plan can renew just as the change is made. The switch then starts a period later than the person was shown,
        // or from another plan, and that is said, with the way to undo it. Only a server that is held to a day has one
        // shown, and it answers with the day Dodo set.
        const held = seen.current_renews_at;
        const otherDay =
          typeof held === "number" && day !== null && formatDate(day) !== formatDate(held);
        const otherPlan = made && sub !== null && sub.plan !== seen.from_plan;
        // One the account does not show yet has no day to name, unless it is not the day they were shown.
        const at = made || otherDay ? day : null;
        // A switch the account does not keep (the plan is set to end, or its payment failed) is not told of: the plan's
        // own lines speak.
        const told = made
          ? toldSwitchAfter({ plan, at, seen: false }, sub, true)
          : { plan, at, seen: false };
        if (told === null) return;
        const when = at !== null ? `on ${formatDate(at)}` : "at your next renewal";
        const notice =
          otherDay || otherPlan
            ? movedSwitchMessage({
                to,
                day: at === null ? null : formatDate(at),
                shownDay: otherDay ? formatDate(held) : null,
                planNow: otherPlan ? planLabel(sub.plan, listed) : null,
                inAccount: made,
              })
            : made
              ? `Your plan will switch to ${to} ${when}. You keep your current plan until then.`
              : `Your switch to ${to} went through. It can take a moment to show in your plan below.`;
        announced = { ...told, notice, since };
        set({ notice });
      }
    };

    /** Make a change of plan the person has confirmed, under the work's grant, exactly as they saw it (`seen`), and tell of
     *  it only what the account bears out.
     *
     *  A try that was never answered left its request id behind, and this one goes out under it: the same id can never
     *  make a second change. The server then answers with what it did that time, however long ago, and the change may have
     *  been undone since, or its payment link have run out. So under such an id "ready" says that the change was made
     *  once, and only the account can say that it stands, read once the server looks at Dodo again; when it does not
     *  stand, the person is asked again.
     *
     *  An id is given up here alone, once the answer to it says how the request ended. A read of the account never does
     *  it: a switch it shows to the same plan may be an older one, with this request still on its way. */
    const change = async (w: Work, question: PlanQuestion): Promise<void> => {
      const { seen } = question;
      const earlier = unanswered(w, seen.to_plan);
      const a: Awaiting = { key: changeIntent(seen.to_plan), account: account(w), id: "" };
      a.id = intentId(w.grant, a.account, a.key);
      /** This request made nothing. That settles an id of its own; an earlier try under the same one may still land. */
      const madeNothing = (): void => {
        if (!earlier) ended(w, a);
      };
      const since = asked;
      let view: PlanChangeView;
      try {
        view = await fresh(w, deps.api.changePlan(w.grant, a.id, seen));
      } catch (e) {
        if (!(e instanceof BillingError) || !MADE_NOTHING.has(e.code)) throw lostAnswer(e);
        madeNothing();
        if (e.code === "billing_change_stale") {
          // It moved after the last look: the question as it is now takes its place.
          return moved(w, await askAgain(w, seen.to_plan), notSent(w, seen.to_plan));
        }
        if (e.code === "invalid_request") {
          // A server from before `seen` refuses the whole request. It is not sent again without `seen`: that would make
          // whatever move the plan's name means by now.
          const code = earlier ? "billing_change_still_unsure" : "billing_change_unchecked";
          throw new BillingError(409, code, e.reason);
        }
        throw e;
      }
      if (view.request_id !== a.id) {
        // An upgrade to that plan already waits for its payment, started somewhere else: this request made none, and the
        // one that waits is shown with the account.
        madeNothing();
        throw new BillingError(409, "billing_change_pending", "another request's upgrade waits");
      }
      const unresolved = (reason: string) =>
        new BillingError(409, "billing_change_unresolved", reason);
      if (view.state === "rejected") {
        // Nothing is left of the earlier try: the server took back its payment link, unpaid, for a later change. A yes to
        // the question as it is now is a new request.
        ended(w, a);
        return moved(w, await askAgain(w, seen.to_plan), "billing_change_not_shown");
      }
      if (view.state !== "ready") throw unresolved(`change is ${view.state}`);
      if (!isChangeSeen(view, seen)) {
        // The answer to the earlier try, which started from another plan or went the other way. The one the person agreed
        // to now was not made.
        ended(w, a);
        return moved(w, await askAgain(w, seen.to_plan), "billing_change_not_shown");
      }
      // The server looks at the account itself right after it makes a change, but not when it repeats an old answer.
      const now = earlier ? await rereadLater(w) : await reread(w);
      if (now === null)
        throw new BillingError(409, "billing_change_unseen", "could not read the account");
      const standing = changeInAccount(view, question, now);
      const stands = standing === "made" || (standing === "behind" && !earlier);
      // An upgrade that is charged at once may have been paid for, so it is not put to the person again: its id stays, and
      // a retry can never charge a second time.
      if (!stands && seen.kind === "upgrade" && question.collect === "saved_method")
        throw unresolved("the account does not show it");
      ended(w, a); // it was made, and the next change to this plan is a new decision
      if (!stands) {
        const again = await askAgain(w, seen.to_plan);
        const code = upgradeWaits() ? "billing_change_pending" : "billing_change_not_shown";
        return moved(w, again, code);
      }
      set({ preview: null });
      await announce(w, seen, view, standing === "made", since);
    };

    /** The person said yes to a question. Everything it rests on is read again first, and the change is sent only when
     *  the question would be put to them in the same way now. */
    const confirmed = async (w: Work, question: PlanQuestion): Promise<void> => {
      const now = await askFresh(w, question.to_plan);
      if (now !== null && sameQuestion(question, now)) await change(w, question);
      else moved(w, now, notSent(w, question.to_plan));
    };

    // A grant that ends (sign-out, a change of server, billing closing) takes everything shown with it, at once.
    onBillingRevoked(() => get().reset());

    return {
      plans: null,
      state: null,
      loading: false,
      error: null,
      unseen: false,
      notice: null,
      busy: null,
      waiting: null,
      preview: null,

      load: async () => {
        const w = begin();
        if (w === null) return;
        set({ loading: true, error: null, unseen: false });
        const ticket = ++asked;
        const list = ++plansAsked;
        lastPlansAt = deps.now();
        try {
          const [plans, state] = await fresh(
            w,
            Promise.all([deps.api.plans(w.grant), deps.api.state(w.grant)]),
          );
          set({ ...withPlans(plans, list), ...withState(state, ticket), loading: false });
        } catch (e) {
          if (e instanceof StaleReply) return;
          report(e, "load");
          set({ loading: false, error: toUserMessage(e) });
          return;
        }
        // The fast read is on screen; now the one that asks Dodo, which also finds a payment whose
        // notification never arrived.
        void get().refresh({ quiet: true });
      },

      refresh: async (options) => {
        const w = begin();
        if (w === null) return;
        if (refreshing) return refreshing;
        if (!options?.force && deps.now() - lastRefreshAt < MIN_REFRESH_GAP_MS) return;
        lastRefreshAt = deps.now();
        const list = rereadPlans(w);
        const ticket = ++asked;
        const reading = (async () => {
          try {
            apply(w, await fresh(w, deps.api.refresh(w.grant)), ticket);
          } catch (e) {
            if (e instanceof StaleReply) return;
            report(e, "refresh");
            if (!options?.quiet) set({ error: toUserMessage(e), unseen: false });
          } finally {
            if (w.mine === epoch) refreshing = null;
          }
        })();
        refreshing = reading;
        await Promise.all([reading, list]);
      },

      readState: async () => {
        const w = begin();
        if (w === null) return;
        if (readingState) return readingState;
        if (get().loading || get().plans !== null) return;
        const ticket = ++asked;
        const reading = (async () => {
          try {
            const state = await fresh(w, deps.api.state(w.grant));
            const read = !get().loading && get().plans === null ? withState(state, ticket) : null;
            if (read !== null) set(read);
          } catch (e) {
            if (!(e instanceof StaleReply)) report(e, "state");
          } finally {
            if (w.mine === epoch) readingState = null;
          }
        })();
        readingState = reading;
        return reading;
      },

      buyPlan: (plan) =>
        run(`plan:${plan}`, (w) =>
          checkout(w, planIntent(plan), plan, (id) =>
            deps.api.createCheckout(w.grant, { request_id: id, kind: "plan", plan }),
          ),
        ),

      buyTopup: (usd) =>
        run("topup", (w) =>
          checkout(w, topupIntent(usd), null, (id) =>
            deps.api.createCheckout(w.grant, { request_id: id, kind: "topup", topup_usd: usd }),
          ),
        ),

      previewChange: (plan) =>
        run(`preview:${plan}`, async (w) => {
          const question = await askFresh(w, plan);
          if (question === null) moved(w, null, notSent(w, plan));
          else set({ preview: question });
        }),

      dismissPreview: () => set({ preview: null }),

      confirmChange: async () => {
        const question = get().preview;
        if (question === null) return;
        await run(`change:${question.to_plan}`, (w) => confirmed(w, question));
      },

      downgrade: (question) => run(`change:${question.to_plan}`, (w) => confirmed(w, question)),

      checkAgain: () =>
        run("check", async (w) => {
          if ((await rereadLater(w)) === null)
            throw new BillingError(409, "billing_change_unseen", "could not read the account");
        }),

      keepPlan: async () => {
        const seen = switchShown(get().state);
        if (seen === null) return;
        await run("keep", async (w) => {
          // The switch that is set may be another by now, or none: the one they saw is withdrawn, or nothing is.
          const now = await reread(w);
          if (now === null)
            throw new BillingError(409, "billing_change_unchecked", "could not read the account");
          const standing = switchShown(now);
          if (standing === null)
            throw new BillingError(409, "billing_no_scheduled_change", "no switch is set");
          if (!sameSwitch(seen, standing))
            throw new BillingError(409, "billing_change_stale", "another switch is set");
          let kept: BillingState;
          try {
            kept = await fresh(w, deps.api.cancelScheduledChange(w.grant, seen));
          } catch (e) {
            // It moved after that read: the switch that is set now is shown before the person decides again.
            if (e instanceof BillingError && e.code === "billing_change_stale")
              await rereadLater(w);
            throw e;
          }
          apply(w, kept, ++asked);
          set({ notice: "Your plan will stay as it is." });
        });
      },

      openPortal: () =>
        run("portal", async (w) => {
          const { portal_url } = await fresh(w, deps.api.portal(w.grant));
          if (!(await deps.openLink(portal_url, w.grant)) && live(w)) {
            set({ error: "We couldn't open your browser. Please try again." });
          }
        }),

      continueUpgrade: () =>
        run("continue", async (w) => {
          const pending = get().state?.pending_change;
          // The server names the plan of every upgrade it keeps; without a name the wait is ended by hand.
          if (pending?.payment_link)
            await openAndWait(w, pending.payment_link, pending.to_plan ?? "");
        }),

      stopWaiting: () => set({ waiting: null }),

      reset: () => {
        epoch += 1;
        refreshing = null;
        readingState = null;
        lastRefreshAt = -Infinity;
        lastPlansAt = -Infinity;
        session = null;
        awaiting = null;
        announced = null;
        set({
          plans: null,
          state: null,
          loading: false,
          error: null,
          unseen: false,
          notice: null,
          busy: null,
          waiting: null,
          preview: null,
        });
      },
    };
  });
}

export const useBilling = createBillingStore({
  api: billingApi,
  openLink: (url, grant) => openBillingLink(url, grant),
  now: () => Date.now(),
  wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  onChanged: () => void refreshUsage(),
  account: (grant) => verifiedAccount(grant.server, grant.epoch),
});

// The agent's words for a refusal for credits name the way out the account has (src/api/usage.ts), from this state; a
// refusal already on screen is worded again when it changes.
readSubscriptionWith(() => subscriptionStanding(useBilling.getState().state), useBilling.subscribe);
