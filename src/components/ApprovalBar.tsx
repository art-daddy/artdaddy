import { useEffect, useSyncExternalStore } from "react";

import { getUsage, subscribeUsage } from "../api/usage";
import type { Work } from "../api/sessionGate";
import type { PendingApproval } from "../api/types";
import { BRAND } from "../brand";
import { useEditor } from "../store/editor";
import { describeApproval, priceLine, settingsLines } from "./approvalCopy";
import { Button } from "./ui";
import { useGenerationQuote } from "./useGenerationQuote";

/** As many figures as the price of one call gets: what its place is kept for before it is here. */
const LONGEST_PRICE = 888.88;

/** The one place the agent stops and asks. It has to be readable by someone who has never
 *  heard of our tool names, so it leads with the action and says why it is being asked. A
 *  generation also says what will be made, with every setting the call left open filled in (that
 *  same call is what an Allow runs), and what it may cost, once the server has said; the price is
 *  advice, so the buttons never wait for it.
 *
 *  It takes its shape from its own width, by wrapping alone: the buttons stand beside the last line
 *  (the price, or the reason of a call without one) while that line keeps a readable width, and in a
 *  row of their own under it when it would not. With less room than it needs, the text above the last
 *  line scrolls. The buttons end the card and the price has its place from the start, so nothing that
 *  arrives later moves them from under the pointer. */
export default function ApprovalBar({
  pending,
  work,
  onApprove,
  onDeny,
  onPrice,
}: {
  pending: PendingApproval;
  /** Whose call it is: its price is asked for them (src/api/sessionGate.ts). */
  work: Work | undefined;
  onApprove: () => void | Promise<void>;
  onDeny: () => void | Promise<void>;
  /** Told the price once the bar shows one, so the chat can keep it with what was waiting (store/approvalNote.ts). */
  onPrice?: (callId: string, credits: number, estimate: boolean) => void;
}) {
  const mediaNames = useEditor((s) => s.mediaNames);
  const copy = describeApproval(pending.name, pending.arguments, mediaNames);
  const action = copy?.action ?? pending.name;
  const detail = copy?.subject ?? pending.rationale;
  const because = copy && <p className="mt-0.5 text-xs text-neutral-400">{copy.because}</p>;
  const settings = settingsLines(pending.name, pending.settled);
  const price = useGenerationQuote(pending.name, pending.settled ?? pending.arguments, work);
  const quote = price?.quote;
  const estimate = price?.estimate ?? false;
  const usage = useSyncExternalStore(subscribeUsage, getUsage);
  useEffect(() => {
    if (quote) onPrice?.(pending.call_id, quote.credits, estimate);
  }, [quote, estimate, onPrice, pending.call_id]);

  const button = "max-w-[4.25rem] grow !px-1";
  return (
    <div className="group flex shrink-0 flex-col gap-2 break-words border-t border-amber-500/30 px-[min(1.25rem,8%)] py-[min(0.75rem,5%)] only:min-h-0 only:shrink">
      {/* A card alone shrinks to the room there is. Several keep their height and scroll as one
          (ChatView), so the text of each is held to what leaves the rest of its card in sight. */}
      <div className="max-h-[max(6rem,calc(100vh-28rem))] min-h-5 overflow-y-auto text-sm group-only:max-h-none">
        <p className="text-amber-200">
          {BRAND.displayName} wants to: <span className="font-medium text-amber-100">{action}</span>
        </p>
        {detail && (
          <p title={detail} className="mt-0.5 line-clamp-3 text-xs text-neutral-400">
            “{detail}”
          </p>
        )}
        {settings.map((line) => (
          <p key={line} className="mt-0.5 text-xs text-neutral-300">
            {line}
          </p>
        ))}
        {price && because}
      </div>
      <div className="flex shrink-0 flex-wrap items-end justify-end gap-x-3 gap-y-2">
        <div className="min-w-0 flex-[1_1_16rem] self-center">
          {price ? (
            <div
              data-longest={priceLine(LONGEST_PRICE, usage, estimate)}
              className="grid items-end text-xs tabular-nums text-amber-200 before:invisible before:content-[attr(data-longest)] before:[grid-area:1/1]"
            >
              {quote && (
                <p className="[grid-area:1/1]">{priceLine(quote.credits, usage, estimate)}</p>
              )}
            </div>
          ) : (
            because
          )}
        </div>
        <div className="flex flex-[0_1_9rem] flex-wrap justify-end gap-2">
          <Button variant="primary" className={button} onClick={() => void onApprove()}>
            {copy?.approveLabel ?? "Allow"}
          </Button>
          <Button variant="danger" className={button} onClick={() => void onDeny()}>
            Deny
          </Button>
        </div>
      </div>
    </div>
  );
}
