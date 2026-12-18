import { useSyncExternalStore } from "react";

import { getUsage, subscribeUsage } from "../api/usage";
import { requestBillingScreen } from "../billing/returnLink";
import { GET_MORE_CREDITS, isOutOfCredits } from "../lib/outOfCredits";

// How the words a refusal for not enough credits gives the person begin (`notEnoughWords`, src/api/usage.ts). Only a
// refusal made while paid plans are open says them.
const NOT_ENOUGH = "You don't have enough credits";

/** "Get more credits" beside a refusal for not enough credits (a request that needs more than is left), opening the
 *  plans screen as the out-of-credits offer does. Where paid plans are closed it shows nothing, and a text that also
 *  says credits ran out already carries that offer (`DiscordCreditsCta`), so the way out is offered once. */
export default function NotEnoughCreditsLink({
  text,
  className,
}: {
  text: string | undefined;
  className?: string;
}) {
  const plansOpen = useSyncExternalStore(subscribeUsage, () => getUsage().billing !== undefined);
  if (!plansOpen || !text?.includes(NOT_ENOUGH) || isOutOfCredits(text)) return null;
  return (
    <span className={className}>
      <button
        type="button"
        onClick={() => requestBillingScreen("open")}
        className="font-medium underline underline-offset-2 hover:opacity-80"
      >
        {GET_MORE_CREDITS}
      </button>
    </span>
  );
}
