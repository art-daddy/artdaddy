import { useSyncExternalStore } from "react";

import { getUsage, subscribeUsage, wordedNow } from "../api/usage";
import { requestBillingScreen } from "../billing/returnLink";
import { GET_MORE_CREDITS, isOutOfCredits } from "../lib/outOfCredits";
import { useRefusalWording } from "./useRefusalWording";

// How the words a refusal for not enough credits gives the person begin (`notEnoughWords`, src/api/usage.ts). Only a
// refusal made while paid plans are open says them.
const NOT_ENOUGH = "You don't have enough credits";

/** Does `text` refuse a request for not enough credits (one that needs more than is left), and not also say credits ran
 *  out? Only a refusal made while paid plans are open says these words, and a saved one is read as a refusal made now
 *  would be (wordedNow, art-daddy/backlog#1001). */
export function saysNotEnoughCredits(text: string | undefined): boolean {
  return !!text && wordedNow(text).includes(NOT_ENOUGH) && !isOutOfCredits(text);
}

/** Whether "Get more credits" is offered beside `text`: a refusal for not enough credits (a request that needs more than is
 *  left), made while paid plans are open. A text that also says credits ran out already carries that offer
 *  (`DiscordCreditsCta`), so the way out is offered once. */
export function useNotEnoughCreditsOffer(text: string | undefined): boolean {
  const plansOpen = useSyncExternalStore(subscribeUsage, () => getUsage().billing !== undefined);
  // The text is read as a refusal made now (saysNotEnoughCredits): asked again as the billing state arrives.
  useRefusalWording();
  return plansOpen && saysNotEnoughCredits(text);
}

/** "Get more credits" beside a refusal for not enough credits, opening the plans screen as the out-of-credits offer does.
 *  Where paid plans are closed, or the text says something else, it shows nothing (`useNotEnoughCreditsOffer`). */
export default function NotEnoughCreditsLink({
  text,
  className,
}: {
  text: string | undefined;
  className?: string;
}) {
  const offered = useNotEnoughCreditsOffer(text);
  if (!offered) return null;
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
