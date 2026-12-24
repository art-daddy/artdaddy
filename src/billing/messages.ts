// What a person is told when billing refuses or cannot answer. Every code the server can send has
// its own sentence (a test walks the server's real list), so a new server code cannot reach a
// customer as "Something went wrong". Wording rules: plain, no jargon, and never a promise the
// money rules do not keep (no "you were not charged" unless the server said the call was refused).
import type { MaxNudge, RenewalProcessing } from "./nudges";
import type { FreeGrant } from "./types";

export const SUPPORT = "support@artdaddy.app";

const BY_CODE: Record<string, string> = {
  billing_blocked: `Buying is paused on this account. Please contact ${SUPPORT}.`,
  billing_not_available: "Billing isn't available for this account yet.",
  billing_unauthorized: "Please sign in again to continue.",
  billing_plan_exists:
    "You already have a plan. Change it below, or manage it in the billing portal.",
  billing_topup_needs_plan: "Top-ups are for accounts with an active plan.",
  billing_checkout_open:
    "You have an unfinished checkout. Finish it (you can change plan afterwards), wait a moment if it is still being prepared, or try again within 24 hours.",
  billing_checkout_unresolved:
    "We couldn't confirm that checkout yet. Please try again in a moment: it picks up the same checkout, not a new one.",
  billing_request_conflict: "That request no longer matches. Please try again.",
  billing_checkout_not_found: "We couldn't find that checkout.",
  billing_plan_unknown: "That plan isn't available.",
  billing_topup_amount: "A top-up is a whole number of dollars within the allowed range.",
  billing_product_not_supported: "That isn't available right now. Please try again later.",
  billing_no_subscription: "You don't have a plan to change.",
  billing_subscription_mismatch:
    "That plan isn't on your account. Refresh this page and try again.",
  billing_plan_not_active: "Your plan can only be changed while it is active.",
  billing_same_plan: "That is already your plan.",
  billing_price_unexpected: `The price for this change isn't what we expected, so we stopped. Please contact ${SUPPORT} if this continues.`,
  billing_change_pending:
    "You have an upgrade waiting for payment. Finish it, or let it expire, before changing plan again.",
  billing_change_stale:
    "Your plan or its price changed after you saw this change, so nothing was changed. Look at it again.",
  billing_change_unresolved:
    "We couldn't confirm that change yet. Please check your plan again later; trying again now won't make a second change.",
  billing_no_scheduled_change: "There is no scheduled change to cancel.",
  billing_customer_not_found:
    "You don't have billing details yet. They are created when you buy a plan.",
  billing_customer_unresolved: `Your billing profile needs a look from us. Please contact ${SUPPORT}.`,
  billing_provider_unavailable:
    "We couldn't get a confirmation from our payment provider. Check your plan below before trying again, so you are not charged twice.",
  billing_conflict: "Something else changed at the same moment. Please try again.",
  billing_storage_unavailable: "Billing is temporarily unavailable. Please try again in a moment.",
  billing_ledger_unavailable: "Billing is temporarily unavailable. Please try again in a moment.",
  billing_auth_unavailable: "Billing is temporarily unavailable. Please try again in a moment.",
  billing_profile_unavailable: "Billing is temporarily unavailable. Please try again in a moment.",
  network: "We couldn't reach the server. Check your connection and try again.",
  timeout:
    "That took too long, so we can't tell whether it went through. Check your plan below before trying again.",
  // The app's own: no server sends these.
  billing_account_unknown: "We couldn't confirm your account yet. Please try again in a moment.",
  billing_payment_failed: "That payment didn't go through. You can start a new one.",
  billing_change_unchecked:
    "We couldn't check this change with the server, so nothing was changed. Please try again in a moment.",
  // The next two are said while an earlier try of the same change was never answered, so neither says that nothing was
  // changed.
  billing_change_still_unsure:
    "We couldn't check this change with the server, so it wasn't made this time. We still can't tell whether your earlier try went through: check your plan below before trying again.",
  billing_change_moved:
    "Your plan or its price changed after you saw this change. Look at it again before you confirm.",
  billing_change_not_shown:
    "Your account doesn't show this change now. Look at it again before you confirm.",
  // The change was answered, and the account could not be read after it.
  billing_change_unseen:
    "We couldn't check whether this change went through. Check your plan again before you try again.",
};

/** Added to what is said of a lost answer when this computer did not take the request's id (./intents.ts). */
export const UNSAVED_REQUEST =
  "This computer couldn't save your request. Check your plan before you close ArtDaddy: after a restart, another try would be a new one.";

/** The sentence for a server error code, or null when the code has none (a test fails on that). */
export function messageForCode(code: string): string | null {
  return Object.hasOwn(BY_CODE, code) ? BY_CODE[code] : null;
}

/** The sentence for any failed billing call: its own code first, then what the status means. */
export function billingMessage(code: string, status: number): string {
  const known = messageForCode(code);
  if (known) return known;
  if (status === 401) return "Your session expired. Please sign in again.";
  if (status === 403) return "You don't have access to that.";
  if (status === 404) return "We couldn't find what you asked for.";
  if (status === 429) return "The service is busy. Please try again in a moment.";
  if (status >= 500) return "The service had a problem. Please try again in a moment.";
  return "Something went wrong with that request. Please try again.";
}

/** What a question about a change of plan says of the switch the change takes the place of, by the name of the plan that
 *  one goes to. Null (nothing is said) when none is set. Undefined when the server does not hold the change to the switch
 *  that is set: another one could be set unseen, so it is only said that a switch would go. */
export function replacedSwitchMessage(to: string | null | undefined): string | null {
  if (to === null) return null;
  return to === undefined
    ? "This replaces any other switch of plan you have set."
    : `This replaces your switch to ${to}.`;
}

/** What is said of a switch of plan that was made otherwise than the person was shown, because the plan renewed just as
 *  it was being made: it starts on another day (`shownDay` is the day they were shown, null when it is that day), or from
 *  another plan (`planNow`, null when it is the one they were on). The true day is said, and how to undo it. `inAccount`
 *  is false while the account does not show the switch yet. */
export function movedSwitchMessage({
  to,
  day,
  shownDay,
  planNow,
  inAccount,
}: {
  to: string;
  day: string | null;
  shownDay: string | null;
  planNow: string | null;
  inAccount: boolean;
}): string {
  if (!inAccount)
    return `Your switch to ${to} went through, for ${day} and not for ${shownDay} as you were shown. It can take a moment to show in your plan below; to undo it, choose "Keep my current plan" there.`;
  const on = planNow === null ? "" : `You are on ${planNow} now. `;
  const when = day === null ? "at your next renewal" : `on ${day}`;
  const instead = shownDay === null ? "" : `, not on ${shownDay} as you were shown`;
  return `${on}Your plan will switch to ${to} ${when}${instead}. You keep your current plan until then. To undo the switch, choose "Keep my current plan" below.`;
}

export const FREE_GRANT_REASONS = ["no_device", "device_claimed", "grants_paused", "unavailable"];

/** Why this account has no free credits, in words. `canBuy` adds the way forward only when buying is open. A time free
 *  credits resume that is already past is no time to give, so none is said. */
export function freeGrantMessage(
  grant: FreeGrant,
  options: { canBuy: boolean; formatDate: (seconds: number) => string },
): string {
  const buy = options.canBuy ? " You can still buy a plan." : "";
  switch (grant.reason) {
    case "no_device":
      return `We couldn't identify this computer, so no free credits were added. If that's a mistake, contact ${SUPPORT}.${buy}`;
    case "device_claimed":
      return `This computer has already received its free credits on another account.${buy}`;
    case "grants_paused":
      return grant.resumes_at === null || grant.resumes_at * 1000 <= Date.now()
        ? `New free credits are paused for now because shared capacity is nearly used up.${buy}`
        : `New free credits are paused for now because shared capacity is nearly used up. They resume around ${options.formatDate(grant.resumes_at)}.${buy}`;
    case "unavailable":
      return "We couldn't check your free credits just now. Please try again in a moment.";
    default:
      return `Free credits aren't available on this account right now.${buy}`;
  }
}

// Two quiet hints on the billing screen (./nudges decides when one is due; these only say it). Neither
// promises more than the server's own numbers: "about", never a saving in dollars, and no figure is
// written here, every one is handed in already formatted.

/** The line under the top-up amount when the next plan up costs less than this plan plus top-ups. */
export function maxNudgeMessage(
  nudge: MaxNudge,
  options: {
    currentLabel: string;
    credits: (credits: number) => string;
    usd: (cents: number) => string;
  },
): string {
  const { nextPlan, breakEven, projectedCredits } = nudge;
  const about = (credits: number) => options.credits(Math.round(credits));
  return (
    `Your plan's credits plus this top-up add up to about ${about(projectedCredits)} credits this month. ` +
    `${nextPlan.label} includes ${options.credits(nextPlan.monthly_credits)} credits for ${options.usd(nextPlan.price_cents)} a month, ` +
    `and costs less than ${options.currentLabel} plus top-ups above about ${about(breakEven)} credits a month.`
  );
}

/** The note for an active plan whose renewal date has passed while the new month's payment settles. */
export function renewalProcessingMessage(
  renewal: RenewalProcessing,
  options: { formatDate: (seconds: number) => string },
): string {
  if (renewal.stale) {
    return `Renewal processing is taking longer than expected. Your plan was due to renew on ${options.formatDate(renewal.since)}. Please contact ${SUPPORT} so we can check it.`;
  }
  return "Renewal processing: your bank is confirming this month's payment. Some banks take about two days. Your current credits keep working.";
}
