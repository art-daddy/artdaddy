import { useEffect, useState } from "react";

import { isOutOfCredits, OUT_OF_CREDITS } from "../lib/outOfCredits";
import { useLiveWait, type LiveCall } from "../store/liveWait";
import DiscordCreditsCta from "./DiscordCreditsCta";
import { rowSummary, type SummaryContext, type ToolCallView } from "./toolSummary";
import { Spinner } from "./ui";
import { clockText, rowClock } from "./waitStatus";

const NOTHING_LIVE: readonly LiveCall[] = [];

/** The clock, re-read every second while `active`; no timer at all otherwise (a row from history never ticks). */
function useTick(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [active]);
  return now;
}

/** A folded run of tool calls: one sentence about what changed, with the raw arguments and
 *  results one click away. The payloads are not hidden, just not the story — a user reading
 *  their own edit history should not have to parse `set_clip_properties`. While a call of the
 *  run is going, the line also says how long it has been going and, when the tool says so, how
 *  far it is ("— 2 of 4 frames 0:07"), so a long look never sits there silent. */
export default function ToolCalls({ calls, ctx }: { calls: ToolCallView[]; ctx: SummaryContext }) {
  const [open, setOpen] = useState(false);
  const running = calls.some((c) => c.running);
  const runningIds = running
    ? calls.filter((c) => c.running && c.callId).map((c) => c.callId as string)
    : [];
  // Only a row with a running call listens to the live record, so the rest of the history never re-renders with it.
  const live = useLiveWait((s) => (running ? s.calls : NOTHING_LIVE));
  const now = useTick(running);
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
        <span className="truncate">{summary}</span>
        {clock?.showElapsed && (
          <>
            {clock.progress && (
              <span className="shrink-0 text-neutral-500">— {clock.progress}</span>
            )}
            <span className="shrink-0 tabular-nums text-neutral-500" data-testid="tool-clock">
              {clockText(clock.elapsedS)}
            </span>
          </>
        )}
      </button>

      {/* The first failure's real message, without expanding: a summary that only said
          "Couldn't export the video" would leave the user with nowhere to go. */}
      {!open && failed.length > 0 && failed[0].error && (
        <div className="mt-0.5 pl-5 text-red-300/80">
          {isOutOfCredits(failed[0].error) ? (
            <>
              {OUT_OF_CREDITS} <DiscordCreditsCta />
            </>
          ) : (
            failed[0].error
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
