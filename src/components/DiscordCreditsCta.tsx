import { useSyncExternalStore } from "react";

import { billingSaid, getUsage, subscribeUsage, WAYS_TO_GET_MORE, wordedNow } from "../api/usage";
import { requestBillingScreen } from "../billing/returnLink";
import { openDiscord } from "../lib/community";
import { GET_MORE_CREDITS } from "../lib/outOfCredits";
import { useRefusalWording } from "./useRefusalWording";

/** The out-of-credits offer, worded once. Every surface that says credits ran out shows it
 *  (`isOutOfCredits` decides which do); a second literal is how the offer gets reworded in one
 *  place and left stale in another. Colour is inherited so it reads correctly on the red error
 *  plate and on neutral surfaces alike.
 *
 *  Where the server says paid plans are open for the account, the way out is the plans screen (a navigation REQUEST,
 *  not a router call: this renders in places that have no router), also while free AI is paused for everyone, since a
 *  paid plan keeps working. Everywhere else it is the Discord, exactly as it always was, with one exception: before the
 *  server says whether paid plans are open, beside a refusal that, read now (wordedNow), still names the way to get more
 *  it was made with. A refusal made while they were open keeps it then, so the offer shows nothing until the server
 *  says, and never the Discord, which is never the way where paid plans are open (art-daddy/backlog#848,
 *  art-daddy/backlog#1082). `refusal` is the refusal the offer is shown beside, as saved: null where it is shown for the
 *  balance. */
export default function DiscordCreditsCta({
  refusal,
  className,
}: {
  refusal?: string | null;
  className?: string;
}) {
  const billing = useSyncExternalStore(subscribeUsage, () => getUsage().billing !== undefined);
  // The refusal is read as a refusal made now: asked again as the billing state arrives.
  useRefusalWording();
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
  if (refusal && !billingSaid()) {
    const read = wordedNow(refusal);
    if (WAYS_TO_GET_MORE.some((way) => read.includes(way))) return null;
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
