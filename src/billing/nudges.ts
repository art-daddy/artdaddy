// Two quiet hints on the billing screen. This file decides WHEN one is due; ./messages words it.
//
// Both are pure: the typed amount and the clock come in as arguments, so a test controls them and
// nothing here reads the page or Date.now. Times are epoch SECONDS, like everything the server sends.
//
// The numbers the app works out here (the break-even, and the plan's credits plus the typed top-up)
// come from the server's own plan list and top-up rate. They are only ever shown with "about", and
// they never say what a person will be charged or granted: the server decides that at checkout.
import { topupCredits } from "./format";
import type { BillingState, PlanInfo, PlansView, SubscriptionView, TopupInfo } from "./types";

/**
 * The credits a month above which `next` costs less than `current` plus top-ups: what `current`
 * already includes, plus what the extra price of `next` would buy at the top-up rate. It works from
 * the regular prices, never the introductory ones: someone who already has a plan is not offered
 * the introductory price again. Null when that makes no sense (the next plan is not dearer, a
 * top-up buys nothing, or a number is missing or not finite).
 */
export function breakEvenCredits(
  current: PlanInfo,
  next: PlanInfo,
  topup: TopupInfo,
): number | null {
  const own = current.monthly_credits;
  const rate = topup.credits_per_usd;
  if (!Number.isFinite(own) || own < 0) return null;
  if (!Number.isFinite(current.price_cents) || current.price_cents < 0) return null;
  if (!Number.isFinite(next.price_cents) || next.price_cents <= current.price_cents) return null;
  if (!Number.isFinite(rate) || rate <= 0) return null;
  const credits = own + ((next.price_cents - current.price_cents) / 100) * rate;
  return Number.isFinite(credits) && credits > own ? credits : null;
}

export interface MaxNudge {
  /** The plan one rank above the person's own: the one the hint is about. */
  nextPlan: PlanInfo;
  /** The credits a month above which `nextPlan` costs less than the person's plan plus top-ups. */
  breakEven: number;
  /** The person's plan credits plus what the typed top-up buys. */
  projectedCredits: number;
}

export interface MaxNudgeInput {
  state: BillingState;
  plans: PlansView;
  /** The typed top-up in whole dollars, as `parseTopupDollars` read it; null when it is not one. */
  usd: number | null;
}

/** The plan with the next higher rank. Only the order of ranks matters, not gaps or list order. */
function planAbove(current: PlanInfo, all: readonly PlanInfo[]): PlanInfo | null {
  let next: PlanInfo | null = null;
  for (const plan of all) {
    if (!Number.isFinite(plan.rank) || !(plan.rank > current.rank)) continue;
    if (
      next === null ||
      plan.rank < next.rank ||
      (plan.rank === next.rank && plan.key < next.key)
    ) {
      next = plan;
    }
  }
  return next;
}

/** A whole number of dollars inside the range the server allows, which is all it accepts. */
function isTopupAmount(usd: number | null, info: TopupInfo): usd is number {
  return (
    usd !== null && Number.isInteger(usd) && usd > 0 && usd >= info.min_usd && usd <= info.max_usd
  );
}

/**
 * Whether to say, under the top-up amount, that the next plan up costs less than this plan plus
 * top-ups. Only for a plan the person can top up in (the server's own rule: active or past due, and
 * not blocked), only when a plan one rank higher exists, and only once the typed top-up takes this
 * plan's credits to the break-even. Nothing for the top plan, and nothing for an amount the server
 * would refuse.
 */
export function maxNudge({ state, plans, usd }: MaxNudgeInput): MaxNudge | null {
  const sub = state.subscription;
  if (!sub || (sub.status !== "active" && sub.status !== "past_due")) return null;
  if (state.can_topup !== true || state.blocked !== false) return null;
  const current = plans.plans.find((plan) => plan.key === sub.plan);
  if (!current) return null;
  const nextPlan = planAbove(current, plans.plans);
  if (!nextPlan) return null;
  const breakEven = breakEvenCredits(current, nextPlan, plans.topup);
  // A next plan that does not even include the break-even is never the cheaper way to reach it.
  if (breakEven === null || !(breakEven < nextPlan.monthly_credits)) return null;
  if (!isTopupAmount(usd, plans.topup)) return null;
  const projectedCredits = current.monthly_credits + topupCredits(usd, plans.topup);
  if (!Number.isFinite(projectedCredits) || projectedCredits < breakEven) return null;
  return { nextPlan, breakEven, projectedCredits };
}

/**
 * Slow bank mandates (UPI, RuPay) settle about 48 to 51 hours after the renewal date. Past this
 * long, something is probably wrong, so the note stops saying it will sort itself out.
 */
export const RENEWAL_STALE_AFTER_SECONDS = 72 * 60 * 60;

export interface RenewalProcessing {
  /** The renewal date that has passed, in epoch seconds. */
  since: number;
  /** More than 72 hours late. */
  stale: boolean;
}

/**
 * A plainly active plan whose renewal date has passed: the new month's payment is still settling,
 * and the old month's credits keep working meanwhile. Nothing for any other status (those have
 * their own notes), for a plan that is set to end, or before the date. `nowSeconds` is the
 * clock in epoch seconds, handed in so a test controls it.
 */
export function renewalProcessing(
  sub: SubscriptionView | null,
  nowSeconds: number,
): RenewalProcessing | null {
  if (!sub || sub.status !== "active" || sub.cancels_at !== null) return null;
  const due = sub.renews_at;
  if (due === null || !Number.isFinite(due) || !Number.isFinite(nowSeconds)) return null;
  if (nowSeconds <= due) return null;
  return { since: due, stale: nowSeconds - due > RENEWAL_STALE_AFTER_SECONDS };
}
