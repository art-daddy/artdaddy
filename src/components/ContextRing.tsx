// The context ring under the message box, on the right (the owner's design of 11 Dec 2026): how full the chat's
// context window is, as a percent of the model's whole window, grey, then amber at 75% and red at 90%. Resting the
// pointer on it or clicking it opens the details: the window's use, one bar with the room kept for the reply hatched,
// the credits this chat has used, "Compact now" and "Start a new chat". The numbers are the server's
// (agent/contextWindow.ts); where it has given none, the app's estimate, said with "about".
import { useCallback, useEffect, useRef, useState } from "react";

import {
  chatCredits,
  contextUse,
  formatChatCredits,
  formatTokens,
  type ContextLevel,
} from "../agent/contextWindow";
import type { ContextMeterAction, ContextMeterReading, ContextMeterVia } from "../api/agentEvents";
import type { SessionState } from "../api/types";
import { refreshUsage } from "../api/usage";
import { chatTotalCredits } from "../agent/toolCredits";
import { POPOVER, TIP } from "./ChoiceMenu";
import { Button, cn } from "./ui";
import { useDismiss, type DismissReason } from "./useDismiss";

/** How long the pointer must rest on the ring before the details open: the ring sits under Send, and a pointer only
 *  passing over it on its way there must not put the details in its path. */
export const HOVER_OPEN_MS = 300;
/** How long the pointer may be away (on its way from the ring to the details) before details it opened close. */
export const HOVER_CLOSE_MS = 200;
/** How long details the pointer opened must stay open to count as looked at. */
export const HOVER_LOOK_MS = 600;
const CIRCUMFERENCE = 2 * Math.PI * 6;
const NEW_CHAT_TITLE =
  "Every step re-reads the whole chat, so a long one is slower and uses more credits. Your timeline and media are not changed.";

const RING_TEXT: Record<ContextLevel, string> = {
  ok: "text-neutral-400",
  amber: "text-warning",
  red: "text-error",
};
const ARC: Record<ContextLevel, string> = {
  ok: "stroke-neutral-300",
  amber: "stroke-warning",
  red: "stroke-error",
};
const BAR: Record<ContextLevel, string> = {
  ok: "bg-neutral-300",
  amber: "bg-warning",
  red: "bg-error",
};
const HATCH =
  "repeating-linear-gradient(-45deg, rgba(212,212,212,.6) 0 1.5px, transparent 1.5px 4.5px), #2e2e2e";

export default function ContextRing({
  session,
  model,
  toolCredits = 0,
  onNewChat,
  onCompactNow,
  blocked,
  onReport,
}: {
  session: SessionState | null;
  /** The model the next round runs on: what the estimate assumes when no server has given a window. */
  model: string;
  /** What the chat's paid tools were charged (agent/toolCredits.ts), or null when a charge is not known: part of "Credits
   *  used by this chat". */
  toolCredits?: number | null;
  onNewChat: () => void;
  onCompactNow: () => void;
  /** Why neither action can be taken now (the assistant is working, the chat is empty), or nothing when both can. */
  blocked?: string;
  /** Tell what the person did with the details (api/agentEvents.ts `recordContextMeter`). */
  onReport?: (
    action: ContextMeterAction,
    reading: ContextMeterReading,
    via?: ContextMeterVia,
  ) => void;
}) {
  const use = contextUse(session, model);
  const credits = chatTotalCredits(chatCredits(session), toolCredits);
  const [open, setOpen] = useState<ContextMeterVia | null>(null);
  const [reserveTip, setReserveTip] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Whether this opening of the details has been told yet: one look is one event, however it was opened.
  const told = useRef(false);
  const reading = useRef<ContextMeterReading>({ pct: 0, window: 0, estimated: false });
  reading.current = { pct: use.pct, window: use.window, estimated: use.estimated };
  const report = useRef(onReport);
  report.current = onReport;
  // Telling is never worth the ring: a report that fails is dropped, and the details still open and act.
  const tell = (action: ContextMeterAction, via?: ContextMeterVia) => {
    try {
      if (via) report.current?.(action, reading.current, via);
      else report.current?.(action, reading.current);
    } catch {
      // nothing: the event is lost, not the ring
    }
  };
  const tellRef = useRef(tell);
  tellRef.current = tell;

  // The credits are on the status bar, which reads the balance when it appears; a turn changes it, so it is read
  // again after each one, here, where the turn's cost is known.
  useEffect(() => {
    void refreshUsage();
  }, [session?.cost_usd, session?.credits]);

  const stopTimer = useCallback(() => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
  }, []);
  useEffect(() => stopTimer, [stopTimer]);

  const close = useCallback(
    (reason?: DismissReason) => {
      stopTimer();
      setOpen(null);
      setReserveTip(false);
      if (reason === "escape") button.current?.focus();
    },
    [stopTimer],
  );
  useDismiss(open !== null, root, close);

  // Opened by a click: told at once. Opened by the pointer: told once it has stayed open long enough to be read.
  useEffect(() => {
    if (open === null) {
      told.current = false;
      return;
    }
    if (told.current) return;
    const look = () => {
      told.current = true;
      tellRef.current("open", open);
    };
    if (open === "click") {
      look();
      return;
    }
    const timer = setTimeout(look, HOVER_LOOK_MS);
    return () => clearTimeout(timer);
  }, [open]);

  const enter = () => {
    stopTimer();
    if (open) return;
    timer.current = setTimeout(() => {
      timer.current = null;
      setOpen((o) => o ?? "hover");
    }, HOVER_OPEN_MS);
  };
  const leave = () => {
    stopTimer();
    if (open !== "hover") return;
    timer.current = setTimeout(() => {
      timer.current = null;
      setOpen((o) => (o === "hover" ? null : o));
    }, HOVER_CLOSE_MS);
  };
  const act = (action: ContextMeterAction, run: () => void) => {
    if (blocked) return;
    tell(action);
    close();
    run();
  };

  const about = use.estimated ? "about " : "";
  const used = formatTokens(use.used);
  const whole = formatTokens(use.window);
  const reserve = formatTokens(use.reserve);
  const usedWidth = Math.min(100, (use.used / use.window) * 100);
  const reserveWidth = Math.min(100, (use.reserve / use.window) * 100);

  // No box of its own: the details are placed against the row under the message box, so they can be as wide as that
  // row allows in a narrow pane; the pointer's coming and going is still followed over the ring and the details both.
  return (
    <div ref={root} className="contents" onMouseEnter={enter} onMouseLeave={leave}>
      <button
        ref={button}
        type="button"
        aria-label={`Context window: ${about}${used} of ${whole} used (${use.pct}%)`}
        aria-haspopup="dialog"
        aria-expanded={open !== null}
        onClick={() => {
          stopTimer();
          setOpen((o) => (o === "click" ? null : "click"));
        }}
        className={cn(
          "inline-flex shrink-0 items-center gap-[5px] whitespace-nowrap rounded px-1.5 py-1 text-[11px] leading-4 tabular-nums",
          open ? "bg-neutral-800 text-neutral-200" : RING_TEXT[use.level],
        )}
      >
        <svg viewBox="0 0 16 16" className="h-3.5 w-3.5 shrink-0 -rotate-90" aria-hidden>
          <circle
            cx="8"
            cy="8"
            r="6"
            fill="none"
            strokeWidth="2.25"
            className="stroke-neutral-700"
          />
          <circle
            cx="8"
            cy="8"
            r="6"
            fill="none"
            strokeWidth="2.25"
            strokeDasharray={`${(use.pct / 100) * CIRCUMFERENCE} ${CIRCUMFERENCE}`}
            className={ARC[use.level]}
          />
        </svg>
        {use.pct}%
      </button>
      {open && (
        <div
          role="dialog"
          aria-label="Context window"
          className={cn(
            POPOVER,
            "bottom-[calc(100%+6px)] right-[-2px] w-[300px] max-w-[calc(100%+4px)] p-3",
          )}
        >
          <div className="flex flex-wrap items-baseline gap-x-2">
            <span className="font-semibold text-neutral-100">Context window</span>
            <span className="ml-auto tabular-nums text-neutral-300">
              {`${about}${used} / ${whole} · ${use.pct}%`}
            </span>
          </div>
          <div
            className="relative mb-[18px] mt-2.5"
            role="img"
            aria-label={`${about}${used} in use, ${reserve} kept for the reply`}
            onMouseEnter={() => setReserveTip(true)}
            onMouseLeave={() => setReserveTip(false)}
          >
            <div className="relative h-2 overflow-hidden rounded-full bg-neutral-800">
              <div className={cn("h-full", BAR[use.level])} style={{ width: `${usedWidth}%` }} />
              <div
                className="absolute inset-y-0 right-0"
                style={{ width: `${reserveWidth}%`, background: HATCH }}
              />
            </div>
            {reserveTip && (
              <div
                role="tooltip"
                className={cn(
                  TIP,
                  "right-[-4px] top-3 whitespace-nowrap px-2 py-[3px] text-[11px] leading-4 text-ink",
                )}
              >
                {`Kept for the reply · ${reserve}`}
              </div>
            )}
          </div>
          <div className="-mx-3 my-2.5 h-px bg-edge" />
          <div className="flex items-center gap-2">
            <span>Credits used by this chat</span>
            <span
              className="ml-auto tabular-nums text-neutral-200"
              title={credits === null ? "Not known for this chat" : undefined}
            >
              {credits === null ? "—" : formatChatCredits(credits)}
            </span>
          </div>
          <div className="-mx-3 my-2.5 h-px bg-edge" />
          <div className="flex flex-wrap items-center gap-x-3.5 gap-y-2">
            <Button
              disabled={Boolean(blocked)}
              title={blocked}
              onClick={() => act("compact_now", onCompactNow)}
            >
              Compact now
            </Button>
            <button
              type="button"
              disabled={Boolean(blocked)}
              title={blocked ?? NEW_CHAT_TITLE}
              onClick={() => act("new_chat", onNewChat)}
              className="whitespace-nowrap text-sm font-medium text-brand underline underline-offset-2 hover:text-brand-hi disabled:cursor-not-allowed disabled:opacity-40"
            >
              Start a new chat
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
