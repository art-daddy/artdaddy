// A change of plan is exactly the one the person saw: from this plan, to this plan, up or down, at this monthly price
// (art-daddy/backlog#1085). A question left open used to be answered with the plan's name alone, so an account that had
// moved meanwhile (on the website, in another window) could be moved in a way nobody had agreed to: "upgrade to Pro",
// asked on Starter and answered once the account was on Max, set a move down.
//
// Five steps keep the rule; the first four are the ones of the website's account page:
//  1. A question is asked only when the server's preview, the account and the plan list agree (`planQuestion`).
//  2. It closes as soon as the account or the list on screen no longer agrees with it (`questionStands`, which the store
//     asks on every change of what is shown).
//  3. When it is answered, all three are read again and compared with what was shown before anything is sent
//     (`sameQuestion`).
//  4. What the person saw goes with the request (`seen`), and the server compares it with the account and the price it
//     has then, right before it makes the change. Only that covers a move between the last read here and the change there.
//     A few moments remain between that comparison and the change itself, and the plan can renew in them.
//  5. What is announced, or opened to be paid, is what the account shows once the server has answered (`changeInAccount`).
//     The answer alone may be an old one: the server repeats the one it kept for a request id it has dealt with before.
//     A switch that starts on another day than the one shown, or from another plan, is told of as that.
//
// Undoing a switch is held to what was on screen in the same way (`sameSwitch`): that switch is withdrawn, or none.
//
// Two facts about the account are part of what the person sees, as long as the server holds the change to them in step 4
// (its plan list says so): the switch that is already set, which the change takes the place of, and the day the plan
// renews, which is the day a move down starts. With a server that does not, either could move after the last read and
// nothing would stop the change, so no day is named for it and a switch that may be set is only spoken of in general.
// This module only compares: it reads, sends and keeps nothing.
import { formatDate } from "./format";
import type {
  BillingState,
  PlanChangeView,
  PlanInfo,
  PlanPreviewView,
  PlansView,
  SeenChange,
  SeenSwitch,
  SubscriptionView,
} from "./types";

/** A change of plan the person is asked about: the server's preview of it, what they agree to by answering it (`seen`),
 *  and what the account was like beside it (`shape`). `effective_at` is the day a move down starts, or null when the server
 *  does not hold the change to one. */
export interface PlanQuestion extends PlanPreviewView {
  seen: SeenChange;
  shape: string;
}

/** Where a plan stands from another: a plan the list cannot place against it is a plain "change". */
export type PlanDirection = "upgrade" | "downgrade" | "change";

export function planDirection(
  from: string | null | undefined,
  to: PlanInfo,
  plans: readonly PlanInfo[],
): PlanDirection {
  const rank = plans.find((p) => p.key === from)?.rank;
  if (rank === undefined || rank === to.rank) return "change";
  return to.rank > rank ? "upgrade" : "downgrade";
}

/** The two facts, by the names the server's plan list gives them (`PlansView.seen_fields`). Both or neither: a question
 *  that names one of them would leave the other to move unseen. */
const ACCOUNT_FACTS = ["scheduled_plan", "current_renews_at"] as const;

const holdsToFacts = (plans: PlansView): boolean =>
  ACCOUNT_FACTS.every((fact) => plans.seen_fields?.includes(fact));

/** The same date of the server's, or none given on either side. Under a second apart is how a date is written, not
 *  another date (the server compares them the same way). */
const sameMoment = (a: number | null | undefined, b: number | null | undefined): boolean =>
  typeof a === "number" && typeof b === "number" ? Math.abs(a - b) < 1 : a === b;

/** Stands for the plan of a switch the server has no name for. No plan has this key, so such a switch is never taken for
 *  one the person was shown, nor for none at all. */
const UNNAMED_SWITCH = "?";

/** The plan the switch that is set goes to; null when none is set. */
const switchOf = (sub: SubscriptionView): string | null =>
  sub.scheduled_plan ?? (sub.scheduled_at !== null ? UNNAMED_SWITCH : null);

/** What about the account a question about its plan rests on: the plan, its status, a switch or an end that is set, an
 *  upgrade waiting for payment, whether the plan can be changed, a block. When any of it moves the question closes.
 *  Credits and dates are not in it: spending credits changes nothing about a change of plan, and the one date a question
 *  can name is compared on its own (`questionStands`). */
export function planShape(state: BillingState): string {
  const sub = state.subscription;
  return JSON.stringify([
    sub?.plan ?? null,
    sub?.status ?? null,
    sub === null ? null : switchOf(sub),
    sub !== null && sub.cancels_at !== null,
    state.pending_change !== null,
    state.pending_change?.to_plan ?? null,
    state.can_change_plan,
    state.blocked,
  ]);
}

/** Whether a question may stay on screen beside this account and this plan list: the account is as it was when it was
 *  asked and on the plan it starts from, the switch and the renewal it names are the account's, and the plan it goes to is
 *  in the list, on the same side and at the same price. */
export function questionStands(
  question: Pick<PlanQuestion, "seen" | "shape">,
  state: BillingState | null,
  plans: PlansView | null,
): boolean {
  const { seen, shape } = question;
  if (state === null || plans === null || !state.can_change_plan) return false;
  const sub = state.subscription;
  if (sub?.plan !== seen.from_plan || planShape(state) !== shape) return false;
  if (seen.scheduled_plan !== undefined && seen.scheduled_plan !== switchOf(sub)) return false;
  if (seen.current_renews_at !== undefined && !sameMoment(seen.current_renews_at, sub.renews_at))
    return false;
  const to = plans.plans.find((p) => p.key === seen.to_plan);
  if (to === undefined || to.price_cents !== seen.new_price_cents) return false;
  const direction = planDirection(seen.from_plan, to, plans.plans);
  return direction === "change" || direction === seen.kind;
}

/** The question a preview makes beside this account and this plan list, or null when they do not agree: a plan the list
 *  does not have, another price than the list's, another plan to start from than the account's, another switch set or
 *  another renewal, the other direction than the list's, or a move down with something to pay (the words of a move down
 *  name no payment). An upgrade's preview names no monthly price, so what the person saw of it is the list's. */
export function planQuestion(
  preview: PlanPreviewView,
  state: BillingState | null,
  plans: PlansView | null,
): PlanQuestion | null {
  const to = plans?.plans.find((p) => p.key === preview.to_plan);
  if (state === null || plans === null || to === undefined) return null;
  if (preview.new_price_cents !== null && preview.new_price_cents !== to.price_cents) return null;
  if (preview.kind === "downgrade" && preview.collect !== "none") return null;
  const { scheduled_plan, current_renews_at } = preview;
  const facts =
    holdsToFacts(plans) && scheduled_plan !== undefined && current_renews_at !== undefined
      ? { scheduled_plan, current_renews_at }
      : null;
  const question: PlanQuestion = {
    ...preview,
    // The day that is named is the one that is sent, and that the server compares.
    effective_at: preview.kind === "downgrade" && facts ? facts.current_renews_at : null,
    seen: {
      from_plan: preview.from_plan,
      to_plan: preview.to_plan,
      kind: preview.kind,
      new_price_cents: to.price_cents,
      ...facts,
    },
    shape: planShape(state),
  };
  return questionStands(question, state, plans) ? question : null;
}

/** The question the downgrade dialog asks (./DowngradeDialog.tsx), made from what is on screen so that it appears at
 *  once: what the server's preview of that move says when nothing has moved. Its preview is read, and compared with
 *  this, when the dialog is answered. Null when the move is not down. */
export function downgradeQuestion(
  state: BillingState,
  plans: PlansView,
  to: string,
): PlanQuestion | null {
  const sub = state.subscription;
  const plan = plans.plans.find((p) => p.key === to);
  if (!sub?.plan || plan === undefined) return null;
  if (planDirection(sub.plan, plan, plans.plans) !== "downgrade") return null;
  const preview: PlanPreviewView = {
    kind: "downgrade",
    from_plan: sub.plan,
    to_plan: plan.key,
    collect: "none",
    currency: null,
    total_amount: null,
    tax_amount: null,
    credits_added: null,
    renews_at: null,
    effective_at: sub.renews_at,
    new_price_cents: plan.price_cents,
    // The server's preview does not name a switch it has no name for either.
    ...(switchOf(sub) === UNNAMED_SWITCH ? {} : { scheduled_plan: sub.scheduled_plan }),
    current_renews_at: sub.renews_at,
  };
  return planQuestion(preview, state, plans);
}

/** Two days the screen shows the same, or no day in either. */
const sameDay = (a: number | null, b: number | null): boolean =>
  a === null || b === null ? a === b : formatDate(a) === formatDate(b);

/** Whether the question as the server puts it now is still the one the person answered: the same change, beside the same
 *  account, taking the place of the same switch, at the same renewal, paid the same way. Of an upgrade that is charged or
 *  made at once, the amount and the day it renews are compared too. What is paid on the payment page is not: the question
 *  gives that amount as an estimate, the page names the exact one before anything is paid, and the day depends on when
 *  it is. */
export function sameQuestion(shown: PlanQuestion, now: PlanQuestion): boolean {
  if (
    shown.seen.from_plan !== now.seen.from_plan ||
    shown.seen.to_plan !== now.seen.to_plan ||
    shown.seen.kind !== now.seen.kind ||
    shown.seen.new_price_cents !== now.seen.new_price_cents ||
    shown.seen.scheduled_plan !== now.seen.scheduled_plan ||
    !sameMoment(shown.seen.current_renews_at, now.seen.current_renews_at) ||
    shown.shape !== now.shape ||
    shown.collect !== now.collect
  )
    return false;
  if (now.kind === "downgrade" || now.collect === "payment_link") return true;
  return (
    shown.total_amount === now.total_amount &&
    shown.currency === now.currency &&
    sameDay(shown.renews_at, now.renews_at)
  );
}

/** Whether the change the server answers with is the one that was asked for. A request id kept from an answer that was
 *  lost can bring back the change made under it then, which may have started from another plan or gone the other way. */
export function isChangeSeen(view: PlanChangeView, seen: SeenChange): boolean {
  return (
    view.kind === seen.kind &&
    (view.from_plan === null || view.from_plan === seen.from_plan) &&
    (view.to_plan === null || view.to_plan === seen.to_plan)
  );
}

/** What the account shows, read after the server answered that it made a change: the change ("made"), the account just as
 *  it was before ("behind"), or something else ("gone"). "behind" has two readings. The answer to a request made just now
 *  is about that request, and the account is a moment late to show it. An answer that may be an old one the server
 *  repeats is about a change that was undone since, or whose payment link has run out: the caller knows which it can be.
 *  An upgrade that waits for its payment under another link is another upgrade, and one that waits on another plan than
 *  the person was shown is not the one they agreed to pay for. */
export function changeInAccount(
  view: PlanChangeView,
  question: Pick<PlanQuestion, "seen" | "shape">,
  state: BillingState,
): "made" | "behind" | "gone" {
  const { seen, shape } = question;
  const { subscription: sub, pending_change: waiting } = state;
  const shows =
    sub?.plan === seen.to_plan ||
    (view.payment_link !== null
      ? sub?.plan === seen.from_plan &&
        waiting?.to_plan === seen.to_plan &&
        waiting.payment_link === view.payment_link
      : seen.kind === "downgrade" && sub?.scheduled_plan === seen.to_plan);
  if (shows) return "made";
  return planShape(state) === shape ? "behind" : "gone";
}

/** The switch the account shows, as the person sees it when they choose to keep their plan; null when none is set. */
export function switchShown(state: BillingState | null): SeenSwitch | null {
  const sub = state?.subscription ?? null;
  if (sub === null || switchOf(sub) === null) return null;
  return { plan: sub.plan, scheduled_plan: sub.scheduled_plan, scheduled_at: sub.scheduled_at };
}

/** Whether two looks at the account show the same switch: from the same plan, to the same plan, at the same renewal. */
export const sameSwitch = (a: SeenSwitch, b: SeenSwitch): boolean =>
  a.plan === b.plan &&
  a.scheduled_plan === b.scheduled_plan &&
  sameMoment(a.scheduled_at, b.scheduled_at);
