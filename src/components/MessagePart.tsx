import { useState } from "react";
import type { ReactNode } from "react";

import type { TranscriptPart } from "../api/types";
import { CUT_LINE, isCappedReply } from "../agent/cutReply";
import { CREDIT_LIMIT } from "../lib/outOfCredits";
import { NOT_RUN_NOTICE } from "../store/replacedTurn";
import DiscordCreditsCta from "./DiscordCreditsCta";

export default function MessagePart({ part }: { part: TranscriptPart }) {
  const kind = part.kind;

  if (kind === "reasoning") {
    // While it is still arriving, hold it open: reasoning is collapsed by default, so a
    // streamed block would otherwise tick away entirely unseen. It collapses itself once
    // the authoritative part lands.
    const streaming = Boolean(part.partial);
    return (
      <Collapsible
        label={streaming ? "\u{1F4AD} thinking\u2026" : "\u{1F4AD} reasoning"}
        forceOpen={streaming}
      >
        {String(part.text ?? "")}
      </Collapsible>
    );
  }
  if (kind === "text" || kind === "final") {
    const text = String(part.text ?? "");
    if (!text) return null;
    const body = (
      <div className="whitespace-pre-wrap break-words text-sm text-neutral-200">{text}</div>
    );
    if (!isCappedReply(part)) return body;
    // The server cut this reply at the length limit for one reply, after its own continuations: the person is told, in
    // the reply's own type (text for the person is never the small grey of the app's notes).
    return (
      <div>
        {body}
        <p data-testid="cut-line" className="mt-2 text-sm text-neutral-200">
          {CUT_LINE}
        </p>
      </div>
    );
  }
  if (kind === "tool_call" || kind === "tool_result") {
    // ChatView folds these into a ToolCalls row (buildRows), which owns the summary and
    // the raw payload behind its chevron. Reaching here means a caller bypassed that.
    return null;
  }
  if (kind === "notice") {
    const text = String(part.text ?? "");
    if (!text) return null;
    // A call a new message, or going back to an earlier point, stopped from running (backlog#840) is told to the person
    // in the reply's own words and type.
    if (part.code === NOT_RUN_NOTICE)
      return <div className="whitespace-pre-wrap break-words text-sm text-neutral-200">{text}</div>;
    // Something the app did on the person's behalf, said once (UJ-046). Not an error: nothing failed, and the answer follows.
    return (
      <div className="rounded-md border border-neutral-800 bg-neutral-900/60 px-3 py-1.5 text-[11px] text-neutral-400">
        {text}
      </div>
    );
  }
  if (kind === "error") {
    return (
      <div className="rounded bg-red-500/10 px-3 py-2 text-xs text-red-300">
        ⚠ {String(part.error ?? "error")}
        {/* Keyed off the thrown error's stable `code`, not its prose — the sentence is free
            to change without silently dropping the only way out of this dead end. */}
        {part.code === CREDIT_LIMIT && (
          <DiscordCreditsCta
            refusal={typeof part.error === "string" ? part.error : null}
            className="mt-1 block"
          />
        )}
      </div>
    );
  }
  return null;
}

function Collapsible({
  label,
  children,
  forceOpen = false,
}: {
  label: string;
  children: ReactNode;
  forceOpen?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const shown = forceOpen || open;
  return (
    <div className="text-xs">
      <button
        onClick={() => setOpen((v) => !v)}
        className="italic text-neutral-500 hover:text-neutral-300"
      >
        {shown ? "▾" : "▸"} {label}
      </button>
      {shown && (
        <div className="mt-1 whitespace-pre-wrap break-words border-l border-edge pl-2 text-neutral-500">
          {children}
        </div>
      )}
    </div>
  );
}
