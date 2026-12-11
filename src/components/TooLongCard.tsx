// A message too long for the model's window: nothing was sent. The turn's error part is shown as this notice, and the
// actions under it are what the person can do instead.
import { tooLongSentence } from "../agent/compaction";
import type { TranscriptPart } from "../api/types";
import { Button } from "./ui";

/** A size the refusal gave, or null when it gave none that reads. */
const size = (v: unknown): number | null =>
  typeof v === "number" && Number.isFinite(v) && v > 0 ? v : null;

export function TooLongNotice({ part, model }: { part: TranscriptPart; model: string }) {
  // The sizes are said only against a named model: without one the sentence would have no subject.
  const named = Boolean(model?.trim());
  const tokens = named ? size(part.input_tokens) : null;
  const holds = named ? size(part.window) : null;
  return (
    <div role="alert" className="rounded bg-red-500/10 px-3 py-2 text-xs text-red-300">
      <b className="mb-0.5 block font-medium text-red-200">⚠ Too long for this chat</b>
      {tooLongSentence(tokens, holds, model)}
    </div>
  );
}

export function TooLongActions({
  canCompact,
  busy,
  onCompactAndRetry,
  onNewChat,
}: {
  canCompact: boolean;
  busy: boolean;
  onCompactAndRetry: () => void;
  onNewChat: () => void;
}) {
  return (
    <div className="flex flex-wrap items-center gap-3">
      {canCompact && (
        <Button variant="primary" disabled={busy} onClick={() => onCompactAndRetry()}>
          Compact and retry
        </Button>
      )}
      <Button variant="default" disabled={busy} onClick={() => onNewChat()}>
        Start a new chat
      </Button>
    </div>
  );
}
