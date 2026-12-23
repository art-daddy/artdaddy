// Where a paid plan stands, in the words the Credits screen and the website's account page share.
//
// Only an active plan says when it renews or ends. A plan whose last payment failed says the payment is overdue and
// names no renewal: the dates that come with it belong to the next billing period, not to the payment that is owed,
// and "Renews on" would read as if all were well. Any other status names no date at all; the banner says what it means.
import { formatDate } from "./format";
import type { SubscriptionView } from "./types";

/** The statuses of a plan whose payment is owed: the plan is kept by updating the payment method in Manage billing. */
export const UNPAID_STATUSES: ReadonlySet<string> = new Set(["past_due", "on_hold"]);

export function isUnpaid(sub: Pick<SubscriptionView, "status">): boolean {
  return UNPAID_STATUSES.has(sub.status);
}

export interface PlanFact {
  label: string;
  value: string;
  /** Shown as a warning. */
  warn: boolean;
}

/** The line under the plan's name that says where it stands, or null when there is nothing to say there. */
export function planFact(
  sub: Pick<SubscriptionView, "status" | "renews_at" | "cancels_at">,
): PlanFact | null {
  if (isUnpaid(sub)) return { label: "Payment", value: "Overdue", warn: true };
  if (sub.status !== "active") return null;
  if (sub.cancels_at !== null)
    return { label: "Ends on", value: formatDate(sub.cancels_at), warn: false };
  if (sub.renews_at !== null)
    return { label: "Renews on", value: formatDate(sub.renews_at), warn: false };
  return null;
}

/** What to say about a switch of plan the person set, or null when none is set. Its date is a renewal's, so only an
 *  active plan names it. */
export function scheduledSwitchSentence(
  sub: Pick<SubscriptionView, "status" | "scheduled_plan" | "scheduled_at">,
  toLabel: string,
): string | null {
  if (!sub.scheduled_plan) return null;
  if (sub.status !== "active") return `Your plan is set to switch to ${toLabel}.`;
  return sub.scheduled_at !== null
    ? `Your plan switches to ${toLabel} on ${formatDate(sub.scheduled_at)}.`
    : `Your plan switches to ${toLabel} at your next renewal.`;
}

/** Said where the plans would be, while a payment is owed and the plan cannot be changed. */
export const UNPAID_NO_CHANGE =
  "Your plan cannot be changed while a payment is outstanding. Update your payment method first.";

/** A switch of plan the person was told about when they set it. */
export interface ToldSwitch {
  /** The plan it switches to. */
  plan: string;
  /** The day they were told it happens, or null when they were told "at your next renewal". */
  at: number | null;
  /** A read of the account asked for after the switch was set has shown it. */
  seen: boolean;
}

/** What is left of a switch the person was told about once the account reads `sub`: the same switch (marked seen once
 *  a read shows it), or null when the read does not agree with what they were told. Only an active plan that is not on
 *  that plan yet and is not set to end agrees, and only while it shows no other switch and no other day for this one
 *  (days compared as the screen shows them). A read that has not shown the switch yet may be behind the change and still
 *  agrees; once a read has shown it, a read without it means the switch was made or undone. `knows` is false for a read
 *  asked for before the switch was set: what it says of a switch is from before, so only its status, plan and end
 *  count. */
export function toldSwitchAfter<T extends ToldSwitch>(
  told: T,
  sub: Pick<
    SubscriptionView,
    "status" | "plan" | "cancels_at" | "scheduled_plan" | "scheduled_at"
  > | null,
  knows: boolean,
): T | null {
  if (sub === null || sub.status !== "active" || sub.plan === told.plan || sub.cancels_at !== null)
    return null;
  if (!knows) return told;
  if (!sub.scheduled_plan) return told.seen ? null : told;
  if (sub.scheduled_plan !== told.plan) return null;
  if (
    sub.scheduled_at !== null &&
    told.at !== null &&
    formatDate(sub.scheduled_at) !== formatDate(told.at)
  )
    return null;
  return told.seen ? told : { ...told, seen: true };
}
