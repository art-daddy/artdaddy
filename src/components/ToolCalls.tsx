import { useState, useSyncExternalStore } from "react";

import { getUsage, subscribeUsage } from "../api/usage";
import {
  CREDIT_LIMIT_REACHED,
  FREE_AI_PAUSED,
  isOutOfCredits,
  OUT_OF_CREDITS,
  pausedWithPlansOpen,
} from "../lib/outOfCredits";
import { useLiveWait, type LiveCall } from "../store/liveWait";
import DiscordCreditsCta from "./DiscordCreditsCta";
import NotEnoughCreditsLink from "./NotEnoughCreditsLink";
import { useNow } from "./liveClock";
import { rowSummary, type SummaryContext, type ToolCallView } from "./toolSummary";
import { Spinner } from "./ui";
import { clockText, rowClock } from "./waitStatus";

const NOTHING_LIVE: readonly LiveCall[] = [];

/** A folded run of tool calls: one sentence about what changed, with the raw arguments and
 *  results one click away. The payloads are not hidden, just not the story — a user reading
 *  their own edit history should not have to parse `set_clip_properties`. While a call of the
 *  run is going, the line also says how long it has been going ("Looking at media 0:07") and,
 *  when the tool counts its own work, how far it is on a small line under it ("2 of 4 frames"),
 *  so a long look never sits there silent. */
export default function ToolCalls({ calls, ctx }: { calls: ToolCallView[]; ctx: SummaryContext }) {
  const [open, setOpen] = useState(false);
  // Where paid plans are open, a call refused for credits says the case as the chat's plate does: the credit limit, or
  // while free AI is paused for everyone, that pause, never that the person's own credits ran out.
  const plansOpen = useSyncExternalStore(subscribeUsage, () => getUsage().billing !== undefined);
  const paused = useSyncExternalStore(subscribeUsage, () => pausedWithPlansOpen(getUsage()));
  const running = calls.some((c) => c.running);
  const runningIds = running
    ? calls.filter((c) => c.running && c.callId).map((c) => c.callId as string)
    : [];
  // Only a row with a running call listens to the live record, so the rest of the history never re-renders with it,
  // and only it reads the clock (the same clock as the line under the turn, so the two never disagree).
  const live = useLiveWait((s) => (running ? s.calls : NOTHING_LIVE));
  const now = useNow(running);
  if (calls.length === 0) return null;

  const clock = running ? rowClock(runningIds, live, now) : null;
  const failed = calls.filter((c) => !c.ok);
  const interrupted = !running && !failed.length && calls.some((c) => c.interrupted);
  const waiting = !running && !failed.length && !interrupted && calls.some((c) => c.pending);
  const summary = rowSummary(calls, ctx);

  return (
    <div className="text-xs">
      <button
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-center gap-1.5 text-left text-neutral-400 hover:text-neutral-200"
        aria-expanded={open}
      >
        <span className="text-neutral-600">{open ? "▾" : "▸"}</span>
        {running ? (
          <Spinner />
        ) : interrupted ? (
          <span className="text-neutral-500" title="stopped before it finished">
            ⊘
          </span>
        ) : waiting ? (
          <span className="text-amber-400" title="still going in the background">
            …
          </span>
        ) : (
          <span className={failed.length ? "text-red-400" : "text-emerald-500/70"}>
            {failed.length ? "✗" : "✓"}
          </span>
        )}
        <span className="min-w-0 truncate">{summary}</span>
        {clock?.showElapsed && (
          <span className="shrink-0 tabular-nums text-neutral-500" data-testid="tool-clock">
            {clockText(clock.elapsedS)}
          </span>
        )}
      </button>

      {/* How far the tool says it is, on a line of its own: the chat pane is narrow, and beside the
          words and the time it was cut off first. */}
      {clock?.showElapsed && clock.progress && (
        <div className="mt-0.5 pl-5 text-neutral-500" data-testid="tool-progress">
          {clock.progress}
        </div>
      )}

      {/* The first failure's real message, without expanding: a summary that only said
          "Couldn't export the video" would leave the user with nowhere to go. */}
      {!open && failed.length > 0 && failed[0].error && (
        <div className="mt-0.5 pl-5 text-red-300/80">
          {isOutOfCredits(failed[0].error) ? (
            <>
              {paused ? FREE_AI_PAUSED : plansOpen ? CREDIT_LIMIT_REACHED : OUT_OF_CREDITS}{" "}
              <DiscordCreditsCta />
            </>
          ) : (
            <>
              {failed[0].error}
              <NotEnoughCreditsLink text={failed[0].error} className="ml-1" />
            </>
          )}
        </div>
      )}

      {open && (
        <div className="mt-1 space-y-2 border-l border-edge pl-3">
          {calls.map((c, i) => (
            <div key={i}>
              <div className="flex items-center gap-2">
                <code className="text-accent">{c.name}</code>
                <span className="text-neutral-500">{c.text}</span>
              </div>
              {Object.keys(c.args).length > 0 && (
                <pre className="mt-1 overflow-x-auto text-[11px] text-neutral-500">
                  {JSON.stringify(c.args, null, 2)}
                </pre>
              )}
              {c.error && <div className="mt-1 text-[11px] text-red-300">{c.error}</div>}
              {isOutOfCredits(c.error) && (
                <DiscordCreditsCta className="mt-1 block text-[11px] text-red-300" />
              )}
              <NotEnoughCreditsLink
                text={c.error}
                className="mt-1 block text-[11px] text-red-300"
              />
              {c.result && !c.error && (
                <pre className="mt-1 overflow-x-auto text-[11px] text-neutral-600">
                  {JSON.stringify(c.result, null, 2)}
                </pre>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
