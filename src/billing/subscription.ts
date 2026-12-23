import type { BillingState } from "./types";

/** Whether the account has an active subscription: one the server offers a top-up to (`can_topup`, its own rule: a plan
 *  active or past due, on an account that is not blocked). One rule, so the agent's words and the Credits page never
 *  disagree (art-daddy/backlog#847). A state not read yet is no subscription. */
export function hasActiveSubscription(state: BillingState | null | undefined): boolean {
  return state?.can_topup === true;
}
