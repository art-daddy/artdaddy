// A change of plan is exactly the one the person saw: from this plan, to this plan, up or down, at this monthly price
// (art-daddy/backlog#1085). A question left open used to be answered with the plan's name alone, so an account that had
// moved meanwhile (on the website, in another window) could be moved in a way nobody had agreed to: "upgrade to Pro",
// asked on Starter and answered once the account was on Max, set a move down.
//
// The same four steps as on the website's account page keep the rule:
//  1. A question is asked only when the server's preview, the account and the plan list agree (`planQuestion`).
//  2. It closes as soon as the account or the list on screen no longer agrees with it (`questionStands`, which the store
//     asks on every change of what is shown).
//  3. When it is answered, all three are read again and compared with what was shown before anything is sent
//     (`sameQuestion`).
//  4. What the person saw goes with the request (`seen`), and the server compares it with the plan and the price it has
//     then, right before it makes the change. Only that covers a move between the last read here and the change there.
// This module only compares: it reads, sends and keeps nothing.
import { formatDate } from "./format";
import type {
  BillingState,
  PlanChangeView,
  PlanInfo,
  PlanPreviewView,
  PlansView,
  SeenChange,
} from "./types";

/** A change of plan the person is asked about: the server's preview of it, what they agree to by answering it (`seen`),
 *  and what the account was like beside it (`shape`). */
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

/** What about the account a question about its plan rests on: the plan, its status, a switch or an end that is set, an
 *  upgrade waiting for payment, whether the plan can be changed, a block. When any of it moves the question closes.
 *  Credits and dates are not in it: spending credits changes nothing about a change of plan, and the day a question
 *  names is compared when it is answered (`sameQuestion`). */
export function planShape(state: BillingState): string {
  const sub = state.subscription;
  return JSON.stringify([
    sub?.plan ?? null,
    sub?.status ?? null,
    sub?.scheduled_plan ?? null,
    sub !== null && sub.cancels_at !== null,
    state.pending_change !== null,
    state.pending_change?.to_plan ?? null,
    state.can_change_plan,
    state.blocked,
  ]);
}

/** Whether a question may stay on screen beside this account and this plan list: the account is as it was when it was
 *  asked and on the plan it starts from, and the plan it goes to is in the list, on the same side and at the same price. */
export function questionStands(
  question: Pick<PlanQuestion, "seen" | "shape">,
  state: BillingState | null,
  plans: PlansView | null,
): boolean {
  const { seen, shape } = question;
  if (state === null || plans === null || !state.can_change_plan) return false;
  if (state.subscription?.plan !== seen.from_plan || planShape(state) !== shape) return false;
  const to = plans.plans.find((p) => p.key === seen.to_plan);
  if (to === undefined || to.price_cents !== seen.new_price_cents) return false;
  const direction = planDirection(seen.from_plan, to, plans.plans);
  return direction === "change" || direction === seen.kind;
}

/** The question a preview makes beside this account and this plan list, or null when they do not agree: a plan the list
 *  does not have, another price than the list's, another plan to start from than the account's, the other direction than
 *  the list's, or a move down with something to pay (the words of a move down name no payment). An upgrade's preview
 *  names no monthly price, so what the person saw of it is the list's. */
export function planQuestion(
  preview: PlanPreviewView,
  state: BillingState | null,
  plans: PlansView | null,
): PlanQuestion | null {
  const to = plans?.plans.find((p) => p.key === preview.to_plan);
  if (state === null || to === undefined) return null;
  if (preview.new_price_cents !== null && preview.new_price_cents !== to.price_cents) return null;
  if (preview.kind === "downgrade" && preview.collect !== "none") return null;
  const question: PlanQuestion = {
    ...preview,
    seen: {
      from_plan: preview.from_plan,
      to_plan: preview.to_plan,
      kind: preview.kind,
      new_price_cents: to.price_cents,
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
  };
  return planQuestion(preview, state, plans);
}

/** Two days the screen shows the same, or one of them not given ("at your next renewal"), which contradicts neither. */
const sameDay = (a: number | null, b: number | null): boolean =>
  a === null || b === null || formatDate(a) === formatDate(b);

/** Whether the question as the server puts it now is still the one the person answered: the same change, beside the same
 *  account, paid the same way, and no other day of the switch or amount charged at once than they were told. An amount
 *  that is paid on the payment page is not compared: that page names it again before anything is paid. */
export function sameQuestion(shown: PlanQuestion, now: PlanQuestion): boolean {
  if (
    shown.seen.from_plan !== now.seen.from_plan ||
    shown.seen.to_plan !== now.seen.to_plan ||
    shown.seen.kind !== now.seen.kind ||
    shown.seen.new_price_cents !== now.seen.new_price_cents ||
    shown.shape !== now.shape ||
    shown.collect !== now.collect
  )
    return false;
  if (now.kind === "downgrade") return sameDay(shown.effective_at, now.effective_at);
  return (
    now.collect !== "saved_method" ||
    (shown.total_amount === now.total_amount && shown.currency === now.currency)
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
