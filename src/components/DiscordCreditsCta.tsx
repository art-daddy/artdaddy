import { useSyncExternalStore } from "react";

import { getUsage, subscribeUsage } from "../api/usage";
import { requestBillingScreen } from "../billing/returnLink";
import { openDiscord } from "../lib/community";
import { GET_MORE_CREDITS, pausedWithPlansOpen } from "../lib/outOfCredits";

/** The out-of-credits offer, worded once. Every surface that says credits ran out shows it
 *  (`isOutOfCredits` decides which do); a second literal is how the offer gets reworded in one
 *  place and left stale in another. Colour is inherited so it reads correctly on the red error
 *  plate and on neutral surfaces alike.
 *
 *  Where the server says paid plans are open for the account, the way out is the plans screen (a navigation REQUEST,
 *  not a router call: this renders in places that have no router), and nothing at all while AI is paused for everyone,
 *  since more credits would not help. Everywhere else it is the Discord, exactly as it always was. */
export default function DiscordCreditsCta({ className }: { className?: string }) {
  const billing = useSyncExternalStore(subscribeUsage, () => getUsage().billing !== undefined);
  const paused = useSyncExternalStore(subscribeUsage, () => pausedWithPlansOpen(getUsage()));
  if (paused) return null;
  if (billing) {
    return (
      <span className={className}>
        <button
          type="button"
          onClick={() => requestBillingScreen("open")}
          className="font-medium underline underline-offset-2 hover:opacity-80"
        >
          {GET_MORE_CREDITS}
        </button>{" "}
        to keep going.
      </span>
    );
  }
  return (
    <span className={className}>
      For more credits,{" "}
      <button
        type="button"
        onClick={() => void openDiscord()}
        className="font-medium underline underline-offset-2 hover:opacity-80"
      >
        Join our Discord
      </button>{" "}
      and raise a request.
    </span>
  );
}
