// A small menu in the message box: a button that names the current choice and opens a list above it, the current
// choice ticked. The model picker and the permission mode use it; a choice can carry a sentence shown beside it while
// the pointer rests on it (or it has the keyboard's focus). It is worked from the keyboard as the native select it
// replaced was: Enter, Space or an arrow on the button opens the list onto the current choice, the arrows, Home and End
// move through it, Enter or Space chooses, and Escape closes it onto the button.
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import type { KeyboardEvent } from "react";

import { cn } from "./ui";
import { useDismiss, type DismissReason } from "./useDismiss";

export interface MenuChoice<T extends string> {
  value: T;
  label: string;
  /** Shown beside the choice while it is pointed at. */
  tip?: string;
}

/** The look of a picker's button in the message box. It gives way in a narrow pane: its words are cut short first. */
export const PICK_BUTTON =
  "inline-flex h-6 min-w-0 items-center gap-[5px] whitespace-nowrap rounded px-1.5 text-xs leading-4 text-neutral-300 hover:bg-neutral-800 hover:text-neutral-100 disabled:opacity-40 disabled:hover:bg-transparent";

/** The look of a popover above the message box. */
export const POPOVER =
  "absolute z-40 rounded-lg border border-edge bg-neutral-900 text-xs leading-4 text-neutral-300 shadow-2xl";

/** The look of a tip beside a choice, or under a bar. Its words bring their own size and colour: a sentence for the
 *  person is for-person, a figure stays small. */
export const TIP =
  "pointer-events-none absolute z-[95] rounded-md border border-edge bg-surface shadow-2xl";

const TIP_WIDTH = 200;
const TIP_GAP = 12;

/** The keys that move the focus through a row: a list moves with Up and Down, a row of segments with all four arrows. */
export type KeyAxis = "vertical" | "both";

/** Where a key moves the focus in a row of `count` items from `at` (-1: none of them has it), wrapping at the ends, or
 *  null for a key that moves nothing. The menus and the effort panel share it. */
export function stepTo(
  key: string,
  at: number,
  count: number,
  axis: KeyAxis = "vertical",
): number | null {
  if (count <= 0) return null;
  const next = axis === "both" ? ["ArrowDown", "ArrowRight"] : ["ArrowDown"];
  const prev = axis === "both" ? ["ArrowUp", "ArrowLeft"] : ["ArrowUp"];
  if (key === "Home") return 0;
  if (key === "End") return count - 1;
  if (next.includes(key)) return at < 0 ? 0 : (at + 1) % count;
  if (prev.includes(key)) return at <= 0 ? count - 1 : at - 1;
  return null;
}

export function Caret() {
  return (
    <svg
      viewBox="0 0 10 6"
      width="9"
      height="6"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.4"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
      className="shrink-0 text-neutral-500"
    >
      <path d="M1 1l4 4 4-4" />
    </svg>
  );
}

export default function ChoiceMenu<T extends string>({
  name,
  value,
  choices,
  onChoose,
  caret = false,
  disabled = false,
  menuClassName,
}: {
  /** What is being chosen: the menu's name, and the first words of its button's. */
  name: string;
  value: T;
  choices: readonly MenuChoice<T>[];
  onChoose: (value: T) => void;
  caret?: boolean;
  disabled?: boolean;
  /** Where the list sits and how wide it is (it is placed against the nearest positioned row). */
  menuClassName?: string;
}) {
  const [open, setOpen] = useState(false);
  const [pointed, setPointed] = useState<T | null>(null);
  const [tipAt, setTipAt] = useState<{ above: boolean; top: number; maxWidth?: number }>({
    above: false,
    top: 0,
  });
  const root = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const items = useRef(new Map<T, HTMLButtonElement>());
  const tipId = `${useId()}-tip`;
  // The keys that opened the list put the focus on the current choice once it is drawn; a pointer leaves it on the
  // button, so no sentence shows by itself.
  const keyed = useRef(false);
  const focusOnOpen = useRef(false);
  const close = useCallback((reason?: DismissReason | "chosen") => {
    setOpen(false);
    setPointed(null);
    // The keyboard's focus goes back to the button, not to the page, when the list goes by a key or a choice.
    if (reason === "escape" || reason === "chosen") button.current?.focus();
  }, []);
  useDismiss(open, root, close);
  const label = choices.find((c) => c.value === value)?.label ?? value;
  const tip = choices.find((c) => c.value === pointed)?.tip;
  const leave = (v: T) => setPointed((p) => (p === v ? null : p));
  const focusAt = (i: number) => {
    const c = choices[i];
    if (c) items.current.get(c.value)?.focus();
  };
  const current = () =>
    Math.max(
      0,
      choices.findIndex((c) => c.value === value),
    );
  const openByKeys = () => {
    focusOnOpen.current = true;
    setOpen(true);
  };

  // Only the opening places the focus: the flag is spent at once, so later renders leave it where the keys moved it.
  useEffect(() => {
    if (!open || !focusOnOpen.current) return;
    focusOnOpen.current = false;
    const at = Math.max(
      0,
      choices.findIndex((c) => c.value === value),
    );
    const c = choices[at];
    if (c) items.current.get(c.value)?.focus();
  }, [open, choices, value]);

  const onButtonKey = (e: KeyboardEvent<HTMLButtonElement>) => {
    if (e.key === "Enter" || e.key === " ") keyed.current = true;
    else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (open) focusAt(current());
      else openByKeys();
    }
  };
  const onMenuKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const at = choices.findIndex((c) => items.current.get(c.value) === document.activeElement);
    const to = stepTo(e.key, at, choices.length);
    if (to === null) return;
    e.preventDefault();
    focusAt(to);
  };

  // Beside the pointed choice, as drawn, while the pane has room on that side; above the list when it has not, so a
  // narrow pane does not cut the sentence off.
  useLayoutEffect(() => {
    if (!open || pointed === null || !menu.current) return;
    const box = menu.current.getBoundingClientRect();
    const pane = menu.current.closest("section")?.getBoundingClientRect();
    const item = items.current.get(pointed);
    const top = item ? item.offsetTop + item.offsetHeight / 2 : 0;
    if (!pane || pane.width === 0 || box.right + TIP_GAP + TIP_WIDTH <= pane.right)
      setTipAt({ above: false, top });
    else setTipAt({ above: true, top, maxWidth: Math.max(120, pane.right - box.left - 8) });
  }, [open, pointed]);

  // No box of its own: one outside-press check covers the button and the list, while the list is placed against the
  // row the button sits in.
  return (
    <div ref={root} className="contents">
      <button
        ref={button}
        type="button"
        disabled={disabled}
        aria-label={`${name}: ${label}`}
        aria-haspopup="menu"
        aria-expanded={open}
        onKeyDown={onButtonKey}
        onMouseDown={() => {
          keyed.current = false;
        }}
        onClick={() => {
          const byKeys = keyed.current;
          keyed.current = false;
          if (open) close();
          else if (byKeys) openByKeys();
          else setOpen(true);
        }}
        className={cn(PICK_BUTTON, open && "bg-neutral-800 text-neutral-100")}
      >
        <span className="min-w-0 truncate">{label}</span>
        {caret && <Caret />}
      </button>
      {open && (
        <div
          ref={menu}
          role="menu"
          aria-label={name}
          onKeyDown={onMenuKey}
          className={cn(POPOVER, "p-1", menuClassName)}
        >
          {choices.map((c) => (
            <button
              key={c.value}
              ref={(el) => {
                if (el) items.current.set(c.value, el);
                else items.current.delete(c.value);
              }}
              type="button"
              role="menuitemradio"
              tabIndex={-1}
              aria-checked={c.value === value}
              aria-describedby={tip && pointed === c.value ? tipId : undefined}
              onMouseEnter={() => setPointed(c.value)}
              onMouseLeave={() => leave(c.value)}
              onFocus={() => setPointed(c.value)}
              onBlur={() => leave(c.value)}
              onClick={() => {
                close("chosen");
                if (c.value !== value) onChoose(c.value);
              }}
              className={cn(
                "flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-neutral-200",
                pointed === c.value && "bg-neutral-800/60 text-neutral-100",
              )}
            >
              <span aria-hidden className="w-3 shrink-0 text-brand">
                {c.value === value ? "✓" : ""}
              </span>
              {c.label}
            </button>
          ))}
          {tip && (
            <div
              id={tipId}
              role="tooltip"
              className={cn(
                TIP,
                "for-person w-[200px] p-2.5",
                tipAt.above
                  ? "bottom-[calc(100%+6px)] left-0"
                  : "left-[calc(100%+12px)] -translate-y-1/2",
              )}
              style={tipAt.above ? { maxWidth: tipAt.maxWidth } : { top: tipAt.top }}
            >
              {tip}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
