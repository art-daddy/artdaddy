// The question asked before a move to a lower plan (the owner, 19 Dec 2026: "when downgrading: show a dialog to the user
// telling them what all they will lose, and ask them to confirm again"). Nothing is sent while it is open: Keep, Escape
// and a click outside keep the plan, and only Downgrade goes on, and only when pressed on purpose (./ConfirmButton.tsx).
// Everything it says comes from the server's plan list and the account's state, and only what the billing code settles
// is said: a move to a lower paid plan happens at the next renewal, when the lower plan's credits replace the plan
// credits; a plan cancelled for Free keeps its plan credits to the end of the period paid for; top-up credits stay either
// way.
import { useEffect, useId, useRef, useState } from "react";
import type { KeyboardEvent as ReactKeyboardEvent } from "react";

import { formatCredits } from "../api/usage";
import { Button } from "../components/ui";
import { useAskForAttention } from "../components/useAttention";
import { lostLines } from "./bestValue";
import ConfirmButton from "./ConfirmButton";
import { formatDate, formatUsd } from "./format";
import type { PlanInfo, PlanLine } from "./types";

export interface DowngradeDialogProps {
  /** The account's plan as the server's list has it; null when the list does not have it, and then nothing is claimed
   *  about its credits or its lines. */
  from: PlanInfo | null;
  /** The account's plan by name, in the list or not. */
  fromLabel: string;
  /** The lower plan; null for Free, which is reached by cancelling the plan in billing. */
  to: PlanInfo | null;
  /** Free's name and lines, as the server sent them. */
  free: { label: string; includes: readonly PlanLine[] };
  /** The day the switch happens, in epoch seconds; null when none can be named. */
  startsAt: number | null;
  /** What is said of the switch of plan this one takes the place of; null when there is nothing to say. */
  replaces: string | null;
  busy: boolean;
  /** Why this is asked again; null or left out the first time. */
  why?: string | null;
  onKeep: () => void;
  onDowngrade: () => void;
}

export default function DowngradeDialog({
  from,
  fromLabel,
  to,
  free,
  startsAt,
  replaces,
  busy,
  why = null,
  onKeep,
  onDowngrade,
}: DowngradeDialogProps) {
  useAskForAttention(true);
  const titleId = useId();
  const bodyId = useId();
  const lostId = useId();
  const panel = useRef<HTMLDivElement>(null);
  // Where the keyboard was when the question came up (the button that asked it): it goes back there after.
  const [opener] = useState(() =>
    document.activeElement instanceof HTMLElement ? document.activeElement : null,
  );
  // A click outside is one that starts and ends outside: a press inside that is let go outside is not.
  const pressedOutside = useRef(false);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.stopPropagation();
      onKeep();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onKeep]);

  // Keep is the answer Enter gives. When the question goes, the keyboard goes back to where it was.
  useEffect(() => {
    // Without scrolling: in a window too short for the whole question, it is read from its top.
    panel.current
      ?.querySelector<HTMLButtonElement>("button[data-keep]")
      ?.focus({ preventScroll: true });
    return () => opener?.focus();
  }, [opener]);

  // The keyboard stays in the question while it is open: Tab goes round its buttons.
  const keepTabInside = (e: ReactKeyboardEvent) => {
    if (e.key !== "Tab" || !panel.current) return;
    const buttons = Array.from(panel.current.querySelectorAll("button")).filter((b) => !b.disabled);
    if (buttons.length === 0) return;
    const first = buttons[0];
    const last = buttons[buttons.length - 1];
    if (e.shiftKey ? document.activeElement === first : document.activeElement === last) {
      e.preventDefault();
      (e.shiftKey ? last : first).focus();
    }
  };

  const toLabel = to?.label ?? free.label;
  const lost = from ? lostLines(from.includes, to?.includes ?? free.includes) : [];
  const sentences = to
    ? [
        startsAt === null
          ? "The switch happens at your next renewal."
          : `The switch happens at your next renewal, on ${formatDate(startsAt)}.`,
        `From then on ${to.label} costs ${formatUsd(to.price_cents)}/month.`,
        `Until then you keep ${fromLabel} and its credits.`,
        `At the switch, ${to.label}'s ${formatCredits(to.monthly_credits)} credits replace your plan credits, and unused plan credits don't carry over.`,
        ...(replaces === null ? [] : [replaces]),
        "Your top-up credits stay as they are.",
      ]
    : [
        "Your plan credits stay usable until the end of the period you've paid for.",
        "Your top-up credits stay as they are.",
        "Downgrade opens Manage billing in your browser, where you cancel your plan.",
      ];
  // Everything the question says, so that a word of it that changes while it is open makes Downgrade wait again.
  const question = JSON.stringify([
    why,
    fromLabel,
    toLabel,
    from?.monthly_credits ?? null,
    lost.map((line) => line.text),
    sentences,
  ]);

  return (
    <div
      className="fixed inset-0 z-[80] flex items-center justify-center bg-black/60 p-6"
      onMouseDown={(e) => {
        pressedOutside.current = e.target === e.currentTarget;
      }}
      onClick={(e) => {
        if (pressedOutside.current && e.target === e.currentTarget) onKeep();
        pressedOutside.current = false;
      }}
    >
      <div
        ref={panel}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={bodyId}
        onKeyDown={keepTabInside}
        className="max-h-full w-[440px] max-w-[92vw] overflow-y-auto rounded-xl border border-edge bg-panel p-6 text-ink shadow-2xl"
      >
        <h2 id={titleId} className="text-lg font-semibold tracking-tight text-ink">
          {`Downgrade to ${toLabel}?`}
        </h2>
        <div id={bodyId} className="mt-3 space-y-3 text-sm leading-normal text-ink">
          {why && (
            <p role="alert" className="for-person border-l-2 border-red-400 pl-2">
              {why}
            </p>
          )}
          {from && (
            <p className="font-semibold">
              {`Credits each month: ${formatCredits(from.monthly_credits)} → ${formatCredits(to?.monthly_credits ?? 0)}`}
            </p>
          )}
          {lost.length > 0 && (
            <div>
              <p id={lostId}>{"You'll lose:"}</p>
              <ul aria-labelledby={lostId} className="mt-2 space-y-1.5">
                {lost.map((line, i) => (
                  <li key={`${i}:${line.id}`} className="flex gap-2">
                    <span aria-hidden="true" className="font-bold text-red-400">
                      ✕
                    </span>
                    <span className="min-w-0">{line.text}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}
          <div className="space-y-1">
            {sentences.map((sentence) => (
              <p key={sentence}>{sentence}</p>
            ))}
          </div>
        </div>
        <div className="mt-6 flex items-center justify-end gap-2">
          <ConfirmButton
            variant="quiet"
            disabled={busy}
            question={question}
            onConfirm={onDowngrade}
          >
            Downgrade
          </ConfirmButton>
          <Button variant="primary" data-keep="" onClick={onKeep}>
            {`Keep ${fromLabel}`}
          </Button>
        </div>
      </div>
    </div>
  );
}
