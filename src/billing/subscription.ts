import { isUnpaid } from "./planStatus";
import type { BillingState } from "./types";

/** Whether the account has an active subscription: one the server offers a top-up to (`can_topup`, its own rule: a plan
 *  active or past due, on an account that is not blocked). One rule, so the agent's words and the Credits page never
 *  disagree (art-daddy/backlog#847). A state not read yet is no subscription. */
export function hasActiveSubscription(state: BillingState | null | undefined): boolean {
  return state?.can_topup === true;
}

/** Where the account's subscription stands for the way to more credits the agent names: none, an active subscription
 *  (`subscribed`), or an active subscription whose payment is owed (`overdue`, planStatus.ts's rule), whose plan cannot
 *  be changed until the payment method is updated (art-daddy/backlog#1007). A plan on hold is offered no top-up, so it
 *  is none, as the Credits page shows it. */
export type SubscriptionStanding = "none" | "subscribed" | "overdue";

export function subscriptionStanding(state: BillingState | null | undefined): SubscriptionStanding {
  if (!state || !hasActiveSubscription(state)) return "none";
  return state.subscription && isUnpaid(state.subscription) ? "overdue" : "subscribed";
}
