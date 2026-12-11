// The "Effort · Window" button inside the message box and its panel (the owner's design of 11 Dec 2026, like Copilot's):
// the effort as one segmented row, the context size as another. Longer sessions (1M) are shown but cannot be chosen
// until the quota allows, with what they would cost said in relative terms only, never a price per token. The context
// size is remembered per chat (store/contextSize.ts).
import { useCallback, useRef, useState } from "react";

import { formatTokens } from "../agent/contextWindow";
import { effortLabel, effortsFor, modelLabel } from "../store/chatControls";
import { chooseSize, LONG_WINDOW, useContextSize, useContextSizes } from "../store/contextSize";
import { PICK_BUTTON, POPOVER } from "./ChoiceMenu";
import { cn } from "./ui";
import { useDismiss, type DismissReason } from "./useDismiss";

// The rows wrap rather than spill out of a narrow pane (the chat pane starts at a fifth of the window).
const SEGMENTS = "flex flex-wrap gap-0.5 rounded-md border border-edge bg-neutral-950 p-0.5";
const SEGMENT =
  "inline-flex h-6 items-center justify-center gap-1.5 whitespace-nowrap rounded px-1.5 text-[11.5px] leading-4 text-neutral-400";
const SEGMENT_ON = "bg-neutral-800 font-medium text-neutral-100 shadow-[inset_0_0_0_1px_#525252]";
const HEADING = "mb-1.5 mt-3 text-[11px] leading-[14px] text-neutral-400";
const NOTE = "mt-1.5 text-[11px] leading-[15px] text-neutral-500";

export default function EffortWindowPanel({
  model,
  effort,
  onEffort,
  chatId,
  standardWindow,
  onLongSessionsPressed,
}: {
  model: string;
  effort: string;
  onEffort: (effort: string) => void;
  /** The chat the context size is remembered for. */
  chatId: string | null;
  /** The model's standard window, in tokens: the server's figure when it has given one. */
  standardWindow: number;
  /** Longer sessions were pressed while they cannot be chosen. */
  onLongSessionsPressed?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const close = useCallback((reason: DismissReason) => {
    setOpen(false);
    if (reason === "escape") button.current?.focus();
  }, []);
  useDismiss(open, root, close);
  const size = useContextSize(chatId);
  const longAvailable = useContextSizes((s) => s.longAvailable);
  const standard = formatTokens(standardWindow);
  const long = formatTokens(LONG_WINDOW);
  const label = `${effortLabel(effort)} · ${size === "long" ? long : standard}`;

  const pressLong = () => {
    if (longAvailable) chooseSize(chatId, "long");
    else onLongSessionsPressed?.();
  };

  // No box of its own: the panel is placed against the row the button sits in, as drawn.
  return (
    <div ref={root} className="contents">
      <button
        ref={button}
        type="button"
        aria-label={`Effort and context size: ${label}`}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className={cn(PICK_BUTTON, open && "bg-neutral-800 text-neutral-100")}
      >
        <span className="min-w-0 truncate">{label}</span>
      </button>
      {open && (
        <div
          role="dialog"
          aria-label="Effort and context size"
          className={cn(
            POPOVER,
            "bottom-[calc(100%+6px)] left-[-2px] w-[300px] max-w-[calc(100%+24px)] p-3",
          )}
        >
          <div className="font-semibold text-neutral-100">{modelLabel(model)}</div>
          <div className={HEADING}>Effort</div>
          <div role="radiogroup" aria-label="Effort" className={SEGMENTS}>
            {effortsFor(model).map((e) => (
              <button
                key={e}
                type="button"
                role="radio"
                aria-checked={e === effort}
                onClick={() => e !== effort && onEffort(e)}
                className={cn(SEGMENT, "flex-auto", e === effort && SEGMENT_ON)}
              >
                {effortLabel(e)}
              </button>
            ))}
          </div>
          <div className={HEADING}>Context size</div>
          <div role="radiogroup" aria-label="Context size" className={SEGMENTS}>
            <button
              type="button"
              role="radio"
              aria-checked={size === "standard"}
              onClick={() => size !== "standard" && chooseSize(chatId, "standard")}
              className={cn(SEGMENT, "flex-1", size === "standard" && SEGMENT_ON)}
            >
              {standard}
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={size === "long"}
              aria-disabled={!longAvailable}
              onClick={pressLong}
              className={cn(
                SEGMENT,
                "flex-1",
                size === "long" && SEGMENT_ON,
                !longAvailable && "cursor-not-allowed opacity-[.45]",
              )}
            >
              {long}{" "}
              <em className="rounded-full bg-[rgba(251,191,36,.14)] px-1.5 text-[10px] font-medium not-italic leading-[15px] text-amber-300">
                Higher cost
              </em>
            </button>
          </div>
          <p className={NOTE}>Higher cost: about 2x per step above {standard}</p>
          {!longAvailable && (
            <p className={NOTE}>Longer sessions, available when our quota allows.</p>
          )}
        </div>
      )}
    </div>
  );
}
