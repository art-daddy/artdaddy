// "Compact the conversation", asked for by hand, with an optional line on what the summary must keep. The chat shows
// the compaction itself (its progress, then its note with Undo), so the dialog closes as soon as Compact is pressed.
// Where the chat's server cannot take a compaction at all (an older one), the dialog says so and offers a new chat.
import { useEffect, useRef, useState } from "react";

import { captureError } from "../observability/sentry";
import { closeCompactDialog, useCompactDialog } from "../store/compactDialog";
import { creditsText } from "./CompactionNote";
import { useAskForAttention } from "./useAttention";

/** The longest focus line the field takes. */
const FOCUS_MAX = 2000;
const UNDO_LINE = "You can undo it until your next message.";

export default function CompactDialog({
  onCompact,
  creditsEstimate,
  disabled,
  blockedReason,
  unavailable,
  onNewChat,
}: {
  onCompact: (focus?: string) => void | Promise<unknown>;
  creditsEstimate: number | null;
  disabled: boolean;
  /** Why Compact cannot be pressed while it is disabled, on hover. */
  blockedReason?: string;
  /** Why no compaction can be made in this chat at all (its server cannot take one), or null: then the dialog says so and
   *  offers what can be done instead, never Compact. */
  unavailable?: string | null;
  onNewChat?: () => void;
}) {
  const open = useCompactDialog((s) => s.open);
  const [focus, setFocus] = useState("");
  const fieldRef = useRef<HTMLTextAreaElement>(null);
  // Only a press that began on the scrim closes the dialog, so selecting text in the field and letting go outside it
  // keeps what was typed.
  const pressedScrim = useRef(false);

  useEffect(() => {
    if (!open) return;
    setFocus("");
    fieldRef.current?.focus();
  }, [open]);
  useAskForAttention(open);

  if (!open) return null;

  const compact = () => {
    if (disabled || unavailable) return;
    const keep = focus.trim();
    closeCompactDialog();
    // Not waited for: the chat shows how it goes. A failure is reported rather than left unhandled.
    try {
      void Promise.resolve(onCompact(keep || undefined)).catch(report);
    } catch (e) {
      report(e);
    }
  };
  const newChat = () => {
    closeCompactDialog();
    onNewChat?.();
  };

  const cost = creditsText(creditsEstimate);
  const price = cost ? `About ${cost}.` : "It costs about as much as one step.";

  return (
    <div
      className="fixed inset-0 z-[80] flex items-center justify-center bg-black/60 p-6"
      onKeyDown={(e) => {
        if (e.key !== "Escape") return;
        e.stopPropagation();
        closeCompactDialog();
      }}
      onPointerDown={(e) => {
        pressedScrim.current = e.target === e.currentTarget;
      }}
      onClick={(e) => {
        if (pressedScrim.current && e.target === e.currentTarget) closeCompactDialog();
        pressedScrim.current = false;
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="compact-dialog-title"
        aria-describedby="compact-dialog-text"
        tabIndex={-1}
        className="w-full max-w-sm rounded-xl border border-neutral-800 bg-neutral-900 p-6 text-neutral-100 shadow-xl outline-none"
      >
        <h1 id="compact-dialog-title" className="text-lg font-semibold tracking-tight">
          Compact the conversation
        </h1>
        {unavailable ? (
          // Nothing here can compact this chat: the dialog says so plainly and offers what can be done instead.
          <>
            <p id="compact-dialog-text" className="mt-2 text-sm text-neutral-400">
              {unavailable}
            </p>
            <div className="mt-5 flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => closeCompactDialog()}
                className="rounded-md px-3 py-1.5 text-sm text-neutral-300 hover:bg-neutral-800"
              >
                Cancel
              </button>
              {onNewChat && (
                <button
                  type="button"
                  onClick={newChat}
                  className="rounded-md bg-neutral-100 px-3 py-1.5 text-sm font-medium text-neutral-900 hover:bg-white"
                >
                  Start a new chat
                </button>
              )}
            </div>
          </>
        ) : (
          <>
            <p id="compact-dialog-text" className="mt-2 text-sm text-neutral-400">
              Older steps become a summary for the editor. Your chat and project stay as they are.
            </p>
            <label htmlFor="compact-dialog-focus" className="mt-4 block text-xs text-neutral-300">
              Anything it must keep? (optional)
            </label>
            <textarea
              id="compact-dialog-focus"
              ref={fieldRef}
              value={focus}
              onChange={(e) => setFocus(e.target.value)}
              maxLength={FOCUS_MAX}
              placeholder="e.g. the brand colours and the caption style"
              className="mt-1.5 block h-[60px] w-full resize-y rounded-md border border-neutral-700 bg-neutral-950 px-3 py-2 text-sm text-neutral-100 placeholder:text-neutral-600 focus:border-accent focus:outline-none"
            />
            <p className="mt-2 text-xs text-neutral-500">{`${price} ${UNDO_LINE}`}</p>
            <div className="mt-5 flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => closeCompactDialog()}
                className="rounded-md px-3 py-1.5 text-sm text-neutral-300 hover:bg-neutral-800"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={compact}
                disabled={disabled}
                title={disabled ? blockedReason : undefined}
                className="rounded-md bg-neutral-100 px-3 py-1.5 text-sm font-medium text-neutral-900 hover:bg-white disabled:opacity-50"
              >
                Compact
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

function report(e: unknown): void {
  captureError(e, { scope: "compact_dialog" });
}
