import { useEffect, useSyncExternalStore } from "react";

import { getUsage, subscribeUsage } from "../api/usage";
import type { Work } from "../api/sessionGate";
import type { PendingApproval } from "../api/types";
import { BRAND } from "../brand";
import { useEditor } from "../store/editor";
import { useAnswerShield } from "./answerShield";
import { describeApproval, priceLine, settingsLines } from "./approvalCopy";
import { Button, cn } from "./ui";
import { useGenerationQuote } from "./useGenerationQuote";

/** Ten characters, the most that a price of a thousandth of a credit or more is written with (api/usage.ts, formatCredits):
 *  what its place is kept for. */
const LONGEST_PRICE = 0.00888888;

interface Asked {
  /** Whose call it is: its price is asked for them (src/api/sessionGate.ts). */
  work: Work | undefined;
  /** Told the price once the bar shows one, so the chat can keep it with what was waiting (store/approvalNote.ts). */
  onPrice?: (callId: string, credits: number, estimate: boolean) => void;
}

/** The one place the agent stops and asks. It has to be readable by someone who has never
 *  heard of our tool names, so it leads with the action and says why it is being asked. A
 *  generation also says what will be made, with every setting the call left open filled in (that
 *  same call is what an Allow runs), and what it may cost, once the server has said; the price is
 *  advice, so the buttons never wait for it.
 *
 *  It takes its shape from its own width, by wrapping alone: the buttons stand beside the last lines
 *  (the reason, and the price where there is one) while those keep a readable width, and in a row of
 *  their own under them when they would not. It is never higher than its room: the text above the last
 *  lines scrolls, and where not even those fit, all of it does, under the buttons. The buttons end the
 *  card and the price has its place from the start, so nothing that arrives later moves them from
 *  under the pointer. */
export default function ApprovalBar({
  pending,
  work,
  onApprove,
  onDeny,
  onPrice,
}: Asked & {
  pending: PendingApproval;
  /** Told which click of a gesture it was, 0 for a key (answerShield.ts). */
  onApprove: (clicks: number) => void;
  onDeny: (clicks: number) => void;
}) {
  const mediaNames = useEditor((s) => s.mediaNames);
  const copy = describeApproval(pending.name, pending.arguments, mediaNames);
  const action = copy?.action ?? pending.name;
  const detail = copy?.subject ?? pending.rationale;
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
    <div className="group flex max-h-full shrink-0 flex-col gap-2 overflow-y-auto break-words border-t border-amber-500/30 px-[min(1.25rem,8%)] pt-[min(0.75rem,5%)]">
      <div className="min-h-5 overflow-y-auto text-sm">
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
      </div>
      <div className="flex shrink-0 flex-wrap items-end gap-x-3">
        <div className="flex min-w-0 flex-[999_1_16rem] flex-col self-center pb-[min(0.75rem,5%)] text-xs">
          {copy && <p className="text-neutral-400">{copy.because}</p>}
          {price && (
            // Where no price comes, its place is given up by a card alone, which stands on the message box. Among several
            // that would move the buttons of the others, so there it goes above the reason.
            <div
              data-longest={priceLine(LONGEST_PRICE, usage, estimate)}
              className={cn(
                "grid tabular-nums text-amber-200 before:invisible before:content-[attr(data-longest)] before:[grid-area:1/1]",
                quote === null && "order-first group-only:hidden",
              )}
            >
              {quote && (
                <p className="[grid-area:1/1]">{priceLine(quote.credits, usage, estimate)}</p>
              )}
            </div>
          )}
        </div>
        {/* In the card's own colours, for the text that goes under them in a very small room. */}
        <div className="sticky bottom-0 flex flex-[1_1_9rem] flex-wrap justify-end gap-2 bg-panel bg-gradient-to-r from-amber-500/10 to-amber-500/10 pb-[min(0.75rem,5%)]">
          <Button variant="primary" className={button} onClick={(e) => onApprove(e.detail)}>
            {copy?.approveLabel ?? "Allow"}
          </Button>
          <Button variant="danger" className={button} onClick={(e) => onDeny(e.detail)}>
            Deny
          </Button>
        </div>
      </div>
    </div>
  );
}

/** Every gated call in the round, together: one interruption instead of one per call, but each still allowed or denied on its
 *  own. Each is at most as high as the room they share, so its buttons are always in sight with the rest of it, and what has
 *  no room scrolls. An answered card goes and another can slide to where the pointer is, so one gesture answers one card. */
export function ApprovalStack({
  pending,
  onApprove,
  onDeny,
  ...asked
}: Asked & {
  pending: PendingApproval[];
  onApprove: (callId: string) => void | Promise<void>;
  onDeny: (callId: string) => void | Promise<void>;
}) {
  const answer = useAnswerShield();
  return (
    <div className="flex min-h-0 flex-col overflow-y-auto bg-amber-500/10">
      {pending.map((p) => (
        <ApprovalBar
          key={p.call_id}
          {...asked}
          pending={p}
          onApprove={(clicks) => answer(() => void onApprove(p.call_id), clicks)}
          onDeny={(clicks) => answer(() => void onDeny(p.call_id), clicks)}
        />
      ))}
    </div>
  );
}
