// The "Effort · Window" button inside the message box and its panel (the owner's design of 11 Dec 2026, like Copilot's):
// the effort as one segmented row, the context size as another. Longer sessions (1M) are shown but cannot be chosen
// until the quota allows, with what they would cost said in relative terms only, never a price per token. The context
// size is remembered per chat (store/contextSize.ts). It is worked from the keyboard as the native selects it replaced
// were: Enter, Space or an arrow on the button opens the panel onto the effort in use, each row is one stop for Tab, the
// arrows, Home and End choose within a row (passing over 1M while it cannot be chosen), Enter or Space chooses the
// segment the focus is on, and Escape closes the panel onto the button.
import { useCallback, useEffect, useRef, useState } from "react";
import type { KeyboardEvent } from "react";

import { formatTokens } from "../agent/contextWindow";
import { effortLabel, effortsFor, modelLabel } from "../store/chatControls";
import { chooseSize, LONG_WINDOW, useContextSize, useContextSizes } from "../store/contextSize";
import { PICK_BUTTON, POPOVER, stepTo } from "./ChoiceMenu";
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
  const effortButtons = useRef(new Map<string, HTMLButtonElement>());
  const sizeButtons = useRef(new Map<"standard" | "long", HTMLButtonElement>());
  // The keys that opened the panel put the focus on the effort in use once it is drawn; a pointer leaves it on the
  // button.
  const keyed = useRef(false);
  const focusOnOpen = useRef(false);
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
  const offered = effortsFor(model);
  // Each row is one stop for Tab: the choice in use, or the row's first when none of its choices is in use.
  const effortStop = offered.includes(effort) ? effort : offered[0];

  const pressLong = () => {
    if (longAvailable) chooseSize(chatId, "long");
    else onLongSessionsPressed?.();
  };

  const openByKeys = () => {
    focusOnOpen.current = true;
    setOpen(true);
  };
  useEffect(() => {
    if (!open || !focusOnOpen.current) return;
    focusOnOpen.current = false;
    if (effortStop) effortButtons.current.get(effortStop)?.focus();
  }, [open, effortStop]);

  const onButtonKey = (e: KeyboardEvent<HTMLButtonElement>) => {
    if (e.key === "Enter" || e.key === " ") keyed.current = true;
    else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (open) {
        if (effortStop) effortButtons.current.get(effortStop)?.focus();
      } else openByKeys();
    }
  };
  // The arrows choose as they move, as a select's did; Home and End go to a row's ends.
  const onEffortKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const at = offered.findIndex((v) => effortButtons.current.get(v) === document.activeElement);
    const to = stepTo(e.key, at, offered.length, "both");
    if (to === null) return;
    e.preventDefault();
    effortButtons.current.get(offered[to])?.focus();
    if (offered[to] !== effort) onEffort(offered[to]);
  };
  const onSizeKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const sizes: readonly ("standard" | "long")[] = longAvailable
      ? ["standard", "long"]
      : ["standard"];
    const at = sizes.findIndex((v) => sizeButtons.current.get(v) === document.activeElement);
    const to = stepTo(e.key, at, sizes.length, "both");
    if (to === null) return;
    e.preventDefault();
    sizeButtons.current.get(sizes[to])?.focus();
    if (sizes[to] !== size) chooseSize(chatId, sizes[to]);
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
        onKeyDown={onButtonKey}
        onMouseDown={() => {
          keyed.current = false;
        }}
        onClick={() => {
          const byKeys = keyed.current;
          keyed.current = false;
          if (open) setOpen(false);
          else if (byKeys) openByKeys();
          else setOpen(true);
        }}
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
          <div role="radiogroup" aria-label="Effort" onKeyDown={onEffortKey} className={SEGMENTS}>
            {offered.map((e) => (
              <button
                key={e}
                ref={(el) => {
                  if (el) effortButtons.current.set(e, el);
                  else effortButtons.current.delete(e);
                }}
                type="button"
                role="radio"
                aria-checked={e === effort}
                tabIndex={e === effortStop ? 0 : -1}
                onClick={() => e !== effort && onEffort(e)}
                className={cn(SEGMENT, "flex-auto", e === effort && SEGMENT_ON)}
              >
                {effortLabel(e)}
              </button>
            ))}
          </div>
          <div className={HEADING}>Context size</div>
          <div
            role="radiogroup"
            aria-label="Context size"
            onKeyDown={onSizeKey}
            className={SEGMENTS}
          >
            <button
              ref={(el) => {
                if (el) sizeButtons.current.set("standard", el);
                else sizeButtons.current.delete("standard");
              }}
              type="button"
              role="radio"
              aria-checked={size === "standard"}
              tabIndex={size === "long" ? -1 : 0}
              onClick={() => size !== "standard" && chooseSize(chatId, "standard")}
              className={cn(SEGMENT, "flex-1", size === "standard" && SEGMENT_ON)}
            >
              {standard}
            </button>
            <button
              ref={(el) => {
                if (el) sizeButtons.current.set("long", el);
                else sizeButtons.current.delete("long");
              }}
              type="button"
              role="radio"
              aria-checked={size === "long"}
              aria-disabled={!longAvailable}
              tabIndex={size === "long" ? 0 : -1}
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
