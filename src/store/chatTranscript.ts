// Chat transcript model + shaping: the client-owned `Turn` type and the pure
// turns<->transcript-requests transforms. Mirrors the backend turn/transcript.py
// (the transcript is the durable conversation; turns are its UI projection).
import type { Attachment, TranscriptPart, TranscriptRequest } from "../api/types";
import { composeModelText } from "../agent/compose";
import type { RoundInput, ToolResultItem } from "../agent/types";
import type { Mention } from "../timeline/mentions";
import type { Timeline } from "../timeline/model";
import { JOB_WAKE_LEAD } from "./jobNotes";

export type TurnStatus = "streaming" | "awaiting" | "done" | "error" | "interrupted";

const unfinished = (s: TurnStatus) => s === "streaming" || s === "awaiting" || s === "interrupted";

export interface Turn {
  id: string;
  userText: string;
  attachments: Attachment[];
  mentions?: Mention[];
  parts: TranscriptPart[];
  status: TurnStatus;
  /** The app wrote this prompt, not the user (a background job finishing). */
  system?: boolean;
  /** Timeline BEFORE this turn (client-owned undo restores it). */
  checkpoint?: Timeline | null;
  /** Timeline AFTER this turn (client-owned redo restores it). */
  timelineAfter?: Timeline | null;
  undone?: boolean;
  /** The turn's message told the model the timeline changed outside the chat (UJ-028). */
  timelineChanged?: boolean;
  /** What the app read of the project for the model before its first round (agent/stateBlock.ts). */
  stateBlock?: string;
  /** What the app told the model about files still importing when this message was sent (agent/importNote.ts, UJ-088). */
  importNote?: string;
}

/** A chat's last Restore Checkpoint, kept until its next message so one click can undo it. It is the
 *  chat's own record (saved beside the transcript, never sent to the server): the timeline that was on
 *  screen, which a restore replaces and cannot otherwise bring back, and the turns the restore hid. */
export interface RestoreRecord {
  /** The turn the chat went back to before. */
  turnId: string;
  before: Timeline | null;
  hid: string[];
  /** The restore this one was made on top of, while that one could still be undone: undoing this one offers it next,
   *  so going back twice loses neither step. An older build reads the record without it. */
  prev?: RestoreRecord;
}

/** A record read from disk is trusted only in this shape; anything else is no record. */
export function isRestoreRecord(v: unknown): v is RestoreRecord {
  if (!v || typeof v !== "object") return false;
  const r = v as Partial<RestoreRecord>;
  return (
    typeof r.turnId === "string" &&
    Array.isArray(r.hid) &&
    r.hid.every((id) => typeof id === "string") &&
    (r.before === null || (typeof r.before === "object" && r.before !== undefined)) &&
    (r.prev === undefined || isRestoreRecord(r.prev))
  );
}

/** Where the turns hidden at the chat's end begin, or -1 when its last turn is shown. Only those can come back: a
 *  message sent after a restore moves the chat on, and what it hid is then gone for good. */
function hiddenEndStart(turns: readonly Turn[]): number {
  let start = -1;
  for (let k = turns.length - 1; k >= 0 && turns[k].undone; k--) start = k;
  return start;
}

/** What "Undo restore" brings back now, or null when nothing hidden at the chat's end can come back.
 *
 *  The chat's last Restore Checkpoint first, while the turn it went back before is still hidden at the chat's end: the
 *  newest restore is undone with its own record, so what was on screen when it was made (the agent's work and hand
 *  edits alike) comes back. Turns hidden before that turn were hidden before it was sent, so a message has moved the
 *  chat past them: they are gone for good, and never come back in its place. Undoing it offers the restore it was made
 *  on top of (`prev`), and so on. With no such record, the first hidden turn on its own, with the timeline it ended on
 *  (or, when it never recorded an end, the one the next turn began on): an older build's composer Undo hid turns one
 *  at a time and kept no record, and its Redo brought them back the same way. A turn that never replaced the timeline
 *  brings nothing back but itself. */
export function restoreOffer(
  record: RestoreRecord | null | undefined,
  turns: readonly Turn[],
): RestoreRecord | null {
  const start = hiddenEndStart(turns);
  if (start < 0) return null;
  if (record && turns.findIndex((t) => t.id === record.turnId) >= start) return record;
  const first = turns[start];
  const before = first.checkpoint
    ? (first.timelineAfter ?? turns[start + 1]?.checkpoint ?? null)
    : null;
  return { turnId: first.id, before, hid: [first.id] };
}

/** The most characters of its first message a chat is called by. */
export const CHAT_TITLE_MAX = 40;

/** What to call a chat: its first message, on one line and cut short. The app's own wake prompts are
 *  not the person's words, so they never name a chat. */
export function chatTitle(messages: Iterable<string>): string {
  for (const raw of messages) {
    const text = raw.replace(/\s+/g, " ").trim();
    if (!text || text.startsWith(JOB_WAKE_LEAD)) continue;
    // By code point: cutting a UTF-16 pair in half would leave a broken character in the list.
    const chars = Array.from(text);
    return chars.length > CHAT_TITLE_MAX
      ? `${chars.slice(0, CHAT_TITLE_MAX).join("").trimEnd()}…`
      : text;
  }
  return "New chat";
}

/** The timeline the chat last left the project at: where its last kept turn ended, or began if it
 *  never recorded an end. Null when no kept turn holds one. */
export function lastKeptTimeline(turns: readonly Turn[]): Timeline | null {
  const last = [...turns].reverse().find((t) => !t.undone);
  return last?.timelineAfter ?? last?.checkpoint ?? null;
}

/** Persisted transcript requests -> UI turns. */
export function mapRequests(reqs: TranscriptRequest[]): Turn[] {
  return reqs.map((r) => ({
    id: r.id,
    userText: r.message?.text ?? "",
    attachments: (r.message?.attachments ?? []).map((a) => ({
      path: a.path ?? "",
      kind: a.kind ?? null,
      caption: a.caption ?? a.name ?? null,
    })),
    ...(r.message?.mentions?.length ? { mentions: r.message.mentions } : {}),
    ...(r.message?.timeline_changed ? { timelineChanged: true } : {}),
    ...(r.message?.state_block ? { stateBlock: r.message.state_block } : {}),
    ...(r.message?.import_note ? { importNote: r.message.import_note } : {}),
    parts: r.response ?? [],
    // Written while the turn had not ended, and never rewritten: a reload or a crash cut it short.
    status: (r.unfinished
      ? "interrupted"
      : r.response?.at(-1)?.kind === "error"
        ? "error"
        : "done") as TurnStatus,
    checkpoint: (r.checkpoint?.timeline as Timeline | undefined) ?? null,
    timelineAfter: (r.checkpoint?.timeline_after as Timeline | undefined) ?? null,
    undone: r.undone ?? false,
  }));
}

/** Turns -> transcript requests for sending + persisting (inverse of mapRequests).
 *
 *  Streamed `partial` parts are dropped here, at the ONE boundary both the persisted
 *  transcript and the history sent back to the model pass through. They are live
 *  presentation that the round's authoritative part replaces; one that outlives its
 *  round (a tool-call round streams prose that never becomes a `text` part) would
 *  otherwise be written to disk AND re-sent as context the model never said. */
export function buildRequests(turns: Turn[]): TranscriptRequest[] {
  return turns.map((t) => ({
    id: t.id,
    message: {
      text: t.userText,
      attachments: t.attachments.map((a) => ({
        path: a.path,
        kind: a.kind ?? undefined,
        caption: a.caption ?? undefined,
      })),
      // Saved because the model's message is rebuilt from them on every later round, also after
      // a reload; a turn that lost them would show the model different words than it got.
      ...(t.mentions?.length ? { mentions: t.mentions } : {}),
      ...(t.timelineChanged ? { timeline_changed: true } : {}),
      ...(t.stateBlock ? { state_block: t.stateBlock } : {}),
      ...(t.importNote ? { import_note: t.importNote } : {}),
    },
    response: t.parts.filter((p) => !p.partial),
    checkpoint: {
      timeline: t.checkpoint ?? undefined,
      timeline_after: t.timelineAfter ?? undefined,
    },
    undone: t.undone ?? false,
    ...(unfinished(t.status) ? { unfinished: true } : {}),
  }));
}

/** The whole transcript as the model's history (client-owned history, Phase 1 option A): every
 *  turn, this round's results included, which the server rebuilds the input from.
 *  - Each user message is the text the MODEL got (`composeModelText`: the user's words plus the
 *    editor context and attachment notes), not the raw text the chat shows. The model saw the
 *    composed text on the first round; every later round must show it the same bytes.
 *  - The timeline checkpoints are left out: the model never reads them, and they are most of the
 *    bytes. */
export function requestsForHistory(turns: Turn[]): TranscriptRequest[] {
  return buildRequests(turns).map(
    ({ checkpoint: _checkpoint, unfinished: _unfinished, ...rest }, i) => ({
      ...rest,
      message: {
        text: composeModelText(turns[i].userText, turns[i].attachments, turns[i].mentions ?? [], {
          timelineChanged: turns[i].timelineChanged,
          stateBlock: turns[i].stateBlock,
          importNote: turns[i].importNote,
        }),
        attachments: rest.message?.attachments,
      },
    }),
  );
}

/** Tool calls the transcript shows were never answered, back to the last proof of settlement.
 *
 *  The provider keeps the conversation on its side and refuses the next request until every
 *  call it issued has exactly one output. A turn stopped mid-batch hands its debt over in
 *  memory, but a session that is KILLED loses that with the process, and the first message
 *  after the crash was refused. The transcript survives the crash, so the debt is recovered
 *  from it here.
 *
 *  How far back is not a guess. An ANSWERED call is proof the provider accepted a round at
 *  that point, which it would not have done with an outstanding debt — so everything before it
 *  was already settled, and re-answering earns the OPPOSITE refusal ("No tool call found for
 *  function call output"), which this app has also seen. Walk back from the end and stop at
 *  that evidence.
 *
 *  Reading the LAST turn alone was the bug: `takeUnsentResults()` CLEARS the in-memory debt,
 *  so a send that then failed to reach the provider dropped it, and once another turn followed,
 *  nothing looked further back. Every later request was refused with "No tool output found for
 *  function call ..." until the chat was reset. */
export function unansweredCalls(turns: Turn[]): ToolResultItem[] {
  const owed: ToolResultItem[] = [];
  for (let i = turns.length - 1; i >= 0; i--) {
    const parts = turns[i].parts;
    const answered = new Set(
      parts.filter((p) => p.kind === "tool_result").map((p) => String(p.call_id ?? "")),
    );
    const batch: ToolResultItem[] = [];
    for (const p of parts) {
      if (p.kind !== "tool_call") continue;
      const id = String(p.call_id ?? "");
      if (!id || answered.has(id)) continue;
      batch.push({
        call_id: id,
        name: String(p.name ?? ""),
        result: { ok: false, error: "not run — the app closed before this tool call finished" },
      });
    }
    owed.unshift(...batch); // whole turn at once: within a round the calls keep their order
    if (answered.size) break; // this round was accepted: nothing before it is still owed
  }
  return owed;
}

/** The transcript to send for a round: pre-turn history on the first (user)
 *  round; the full live history minus the current tool results on a follow-up
 *  round — so a provider without a server-side chain (Gemini) rebuilds mid-turn
 *  context without double-feeding the delta. Azure ignores it once its token is
 *  set; it only matters for the cold first round + Gemini. */
export function transcriptForRound(
  base: { requests: unknown[] },
  roundInput: RoundInput,
  turns: Turn[],
): { requests: unknown[] } {
  if (roundInput.user_text != null) return base;
  const exclude = new Set((roundInput.tool_results ?? []).map((t) => t.call_id));
  const requests = buildRequests(turns).map((r, i) => {
    if (i < turns.length - 1) return r;
    const parts = (r.response ?? []).filter(
      (p) =>
        !(
          (p as { kind?: string }).kind === "tool_result" &&
          exclude.has((p as { call_id?: string }).call_id ?? "")
        ),
    );
    return { ...r, response: parts };
  });
  return { requests };
}
