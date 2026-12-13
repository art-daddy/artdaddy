// A message too long for the model's window. The turn's error part is shown as this notice, and the actions under it are
// what the person can do instead. Nothing was sent, or (after the server's round 2) the answer stopped part-way after a
// model call that was charged: the notice says which (agent/compaction.ts tooLongCard).
import { tooLongCard } from "../agent/compaction";
import type { TranscriptPart } from "../api/types";
import { Button } from "./ui";

export function TooLongNotice({ part, model }: { part: TranscriptPart; model: string }) {
  return (
    <div role="alert" className="rounded bg-red-500/10 px-3 py-2 text-xs text-red-300">
      <b className="mb-0.5 block font-medium text-red-200">⚠ Too long for this chat</b>
      {tooLongCard(part, model ?? "")}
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
