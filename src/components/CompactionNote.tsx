// A compaction, as the chat shows it: one dim line in the turn it was made in, which opens to what the editor now
// works from in place of the older steps. The chat itself keeps every step.
import { useState, type ReactNode } from "react";

import { type CompactionPart } from "../agent/compaction";
import { formatTokens } from "../agent/contextWindow";

/** What a compaction costs, as the chat writes it ("2 credits", "1 credit", "0.4 credits": whole from 10 up, else to
 *  one decimal), or null when the amount is not known. */
export function creditsText(credits: unknown): string | null {
  if (typeof credits !== "number" || !Number.isFinite(credits) || credits < 0) return null;
  const n =
    credits >= 10 || Number.isInteger(credits)
      ? String(Math.round(credits))
      : credits.toFixed(1).replace(/\.0$/, "");
  return `${n} credit${n === "1" ? "" : "s"}`;
}

const CLEARED =
  "Old tool results were cleared from what the editor re-reads; the latest of each stays.";

/** A clip or library id in the summary's words (clip_81c2f07a, media_97a96bef9baa). */
const ID = /\b((?:clip|media)_[0-9a-f]{6,})\b/;

/** The text with each id in it set in a mono face. Only text: markup in the words shows as written. */
function withIds(text: string): ReactNode[] {
  return text.split(ID).map((piece, i) =>
    i % 2 === 1 ? (
      <span key={i} className="font-mono text-[10.5px]">
        {piece}
      </span>
    ) : (
      piece
    ),
  );
}

// The part was read from the chat's file, so each field is checked before it is shown.
const words = (v: unknown): string => (typeof v === "string" ? v.trim() : "");
const lines = (v: unknown): string[] => (Array.isArray(v) ? v.map(words).filter(Boolean) : []);
const count = (v: unknown): number =>
  typeof v === "number" && Number.isInteger(v) && v > 0 ? v : 0;

/** The files the agent read before the summary: "path (kind): what was shown". */
function fileLines(part: CompactionPart): string[] {
  const files: unknown[] = Array.isArray(part.files_read) ? part.files_read : [];
  return files.flatMap((file) => {
    const f = (typeof file === "object" && file !== null ? file : {}) as Record<string, unknown>;
    const path = words(f.path);
    const kind = words(f.kind);
    const shown = words(f.shown);
    return path ? [`${path}${kind ? ` (${kind})` : ""}${shown ? `: ${shown}` : ""}`] : [];
  });
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div>
      <h5 className="mb-px font-medium text-neutral-400">{title}</h5>
      {children}
    </div>
  );
}

function ListSection({ title, items }: { title: string; items: string[] }) {
  if (items.length === 0) return null;
  return (
    <Section title={title}>
      <ul className="list-disc pl-4">
        {items.map((item, i) => (
          <li key={i} className="my-px">
            {withIds(item)}
          </li>
        ))}
      </ul>
    </Section>
  );
}

function SummarySections({ part }: { part: CompactionPart }) {
  const s = part.summary;
  const goal = words(s?.goal);
  const earlier = words(s?.earlier_requests);
  // One list, so the numbers run on from the requests carried past an earlier summary.
  const requests = [...lines(part.carried), ...lines(s?.requests_verbatim)];
  const dropped = count(part.carried_dropped);
  const droppedLine =
    dropped === 1
      ? "(1 older request is in the whole chat.)"
      : `(${dropped} older requests are in the whole chat.)`;
  return (
    <>
      {goal && <Section title="Goal">{withIds(goal)}</Section>}
      {(dropped > 0 || earlier || requests.length > 0) && (
        <Section title="Your requests, word for word">
          {dropped > 0 && <p>{droppedLine}</p>}
          {earlier && <p>Earlier requests, in short: {withIds(earlier)}</p>}
          {requests.length > 0 && (
            <ol className="list-decimal pl-4">
              {requests.map((request, i) => (
                <li key={i} className="my-px whitespace-pre-wrap">
                  “{withIds(request)}”
                </li>
              ))}
            </ol>
          )}
        </Section>
      )}
      <ListSection title="Done so far" items={lines(s?.done)} />
      <ListSection title="Decisions" items={lines(s?.decisions)} />
      <ListSection title="Still to do" items={lines(s?.todo)} />
      <ListSection title="Tried and failed" items={lines(s?.failed)} />
      <ListSection title="Files read" items={fileLines(part)} />
    </>
  );
}

export default function CompactionNote({
  part,
  undoable,
  busy,
  onUndo,
}: {
  part: CompactionPart;
  undoable: boolean;
  busy: boolean;
  onUndo: () => void;
}) {
  const [open, setOpen] = useState(false);
  const cost = part.method === "cleared" ? "no credits used" : creditsText(part.credits);
  // The size after is the app's estimate until the next round counts it, so it says "about".
  const line = [
    "Conversation compacted",
    `${formatTokens(part.before_tokens)} → about ${formatTokens(part.after_tokens)}`,
    ...(cost ? [cost] : []),
  ].join(" · ");

  return (
    <div className="text-xs">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="text-left italic text-neutral-500 hover:text-neutral-300"
      >
        <span aria-hidden>{open ? "▾ " : "▸ "}</span>
        {line}
      </button>
      {open && (
        <div className="mt-1 flex flex-col gap-2 break-words border-l border-edge pl-2 text-neutral-500">
          {part.method === "cleared" ? <p>{CLEARED}</p> : <SummarySections part={part} />}
          {undoable && (
            <div className="flex items-baseline gap-1.5 text-neutral-600">
              <button
                type="button"
                onClick={() => onUndo()}
                disabled={busy}
                className="font-medium text-accent hover:text-brand-hi disabled:cursor-not-allowed disabled:opacity-40"
              >
                Undo
              </button>
              <span>until your next message</span>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
