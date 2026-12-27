// Chat transcript model + shaping: the client-owned `Turn` type and the pure
// turns<->transcript-requests transforms. Mirrors the backend turn/transcript.py
// (the transcript is the durable conversation; turns are its UI projection).
import type { Attachment, TranscriptPart, TranscriptRequest } from "../api/types";
import { wordedNow } from "../api/usage";
import { attachmentRef } from "../agent/attachmentRef";
import { composeModelText } from "../agent/compose";
import {
  COMPACTION_PART,
  compactionOf,
  historyView,
  isCutReply,
  type CompactionRequest,
} from "../agent/compaction";
import { isContinuePrompt } from "../agent/cutReply";
import type { RoundInput, ToolResultItem } from "../agent/types";
import type { Mention } from "../timeline/mentions";
import type { Timeline } from "../timeline/model";
import { JOB_WAKE_CARRY_ON, JOB_WAKE_LEAD } from "./jobNotes";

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
  /** What the app told the model about files the person tried to attach or import that did not come through, when this
   *  message was sent (agent/importNote.ts `notArrivedNote`, art-daddy/backlog#1043). */
  notArrivedNote?: string;
  /** Stop ended the turn before its message reached the model: the chat still shows it, the model is not given its words
   *  (forModel). */
  unsent?: boolean;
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

/** Whether a turn holds a summary in force. The model reads only what comes after the summary in force (historyView in
 *  agent/compaction.ts), so a turn shown before it is never sent. */
function summarizes(turn: Turn): boolean {
  return turn.parts.some((p) => {
    const c = compactionOf(p);
    return c?.method === "summary" && !c.undone;
  });
}

/** Whether a turn leaves a Restore Checkpoint's way back open when it comes after the hidden turns: only the app's own
 *  turn about a finished job does. The person's own message moves the chat on, and so does "Continue" under a reply cut
 *  at its length limit, though the app writes its words: the person pressed it, and it carries on the reply the restore
 *  left last, which the hidden turns, brought back, would come between. */
export function leavesRestoreOpen(turn: Pick<Turn, "system" | "userText">): boolean {
  return Boolean(turn.system) && !isContinuePrompt(turn.userText);
}

/** The turns hidden at the chat's end, from `start` up to (not including) `end`; `start` is -1 when there are none. Only
 *  those can come back. A message the person sends after a restore moves the chat on, and what it hid is then gone for
 *  good. The app's own turns about a finished job after them are not the person's and do not (leavesRestoreOpen): `end`
 *  is before them, and Undo restore brings the hidden turns back before them. An app's turn holding a summary in force
 *  ends the way back as a message does: the summary was made without the hidden turns, and the model reads only what
 *  comes after it. */
function hiddenEnd(turns: readonly Turn[]): { start: number; end: number } {
  let end = turns.length;
  while (end > 0) {
    const t = turns[end - 1];
    if (!leavesRestoreOpen(t) || t.undone || summarizes(t)) break;
    end -= 1;
  }
  let start = -1;
  for (let k = end - 1; k >= 0 && turns[k].undone; k--) start = k;
  return { start, end };
}

/** What "Undo restore" brings back now, or null when nothing hidden at the chat's end can come back.
 *
 *  The chat's last Restore Checkpoint first, while the turn it went back before is still hidden at the chat's end: the
 *  newest restore is undone with its own record, so what was on screen when it was made (the agent's work and hand
 *  edits alike) comes back. Turns hidden before that turn were hidden before it was sent, so a message has moved the
 *  chat past them: they are gone for good, and never come back in its place. Undoing it offers the restore it was made
 *  on top of (`prev`), and so on. With no such record, the first hidden turn on its own, with the timeline it ended on
 *  (or, when it never recorded an end, the one the next hidden turn began on): an older build's composer Undo hid turns
 *  one at a time and kept no record, and its Redo brought them back the same way. A turn that never replaced the
 *  timeline brings nothing back but itself. The app's own turns about a finished job after the hidden ones stay where they
 *  are, after them (see hiddenEnd). */
export function restoreOffer(
  record: RestoreRecord | null | undefined,
  turns: readonly Turn[],
): RestoreRecord | null {
  const { start, end } = hiddenEnd(turns);
  if (start < 0) return null;
  const at = record ? turns.findIndex((t) => t.id === record.turnId) : -1;
  if (record && at >= start && at < end) return record;
  const first = turns[start];
  const next = start + 1 < end ? turns[start + 1].checkpoint : null;
  const before = first.checkpoint ? (first.timelineAfter ?? next ?? null) : null;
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

/** Persisted transcript requests -> UI turns. An attachment is read by its ref and its own name (agent/attachmentRef.ts):
 *  a chat an earlier version saved named a linked file by its full path, which must not reach the model again with the
 *  history, nor go back into the message box with a restored prompt (art-daddy/backlog#80). */
export function mapRequests(reqs: TranscriptRequest[]): Turn[] {
  return reqs.map((r) => ({
    id: r.id,
    userText: r.message?.text ?? "",
    attachments: (r.message?.attachments ?? []).map((a) => ({
      path: attachmentRef(a.path) ?? "",
      kind: a.kind ?? null,
      caption: attachmentRef(a.caption ?? a.name) ?? null,
    })),
    ...(r.message?.mentions?.length ? { mentions: r.message.mentions } : {}),
    ...(r.message?.timeline_changed ? { timelineChanged: true } : {}),
    ...(r.message?.state_block ? { stateBlock: r.message.state_block } : {}),
    ...(r.message?.import_note ? { importNote: r.message.import_note } : {}),
    ...(r.message?.not_arrived_note ? { notArrivedNote: r.message.not_arrived_note } : {}),
    ...(r.message?.unsent ? { unsent: true } : {}),
    // The app wrote this message (a finished job's note): said only by the mark the app saved with it when it wrote it,
    // never guessed from the words, which a person may type too. A file saved before the mark existed reads as the
    // person's: their words are never taken from the model on a guess.
    ...(r.message?.from_app === true ? { system: true as const } : {}),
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
 *  otherwise be written to disk AND re-sent as context the model never said.
 *
 *  For the same reason an attachment leaves here by its ref and its own name only (agent/attachmentRef.ts): every copy of
 *  the chat the app saves or sends (each round's history, a summary's request, a problem report) is made here, so none of
 *  them can name where a file is on this computer (art-daddy/backlog#80). */
export function buildRequests(turns: Turn[]): TranscriptRequest[] {
  return turns.map((t) => ({
    id: t.id,
    message: {
      text: t.userText,
      attachments: t.attachments.map((a) => ({
        path: attachmentRef(a.path) ?? "",
        kind: a.kind ?? undefined,
        caption: attachmentRef(a.caption) ?? undefined,
      })),
      // Saved because the model's message is rebuilt from them on every later round, also after
      // a reload; a turn that lost them would show the model different words than it got.
      ...(t.mentions?.length ? { mentions: t.mentions } : {}),
      ...(t.timelineChanged ? { timeline_changed: true } : {}),
      ...(t.stateBlock ? { state_block: t.stateBlock } : {}),
      ...(t.importNote ? { import_note: t.importNote } : {}),
      ...(t.notArrivedNote ? { not_arrived_note: t.notArrivedNote } : {}),
      // Saved so a reopened chat still knows the app wrote it: a summary must never quote it as the person's words.
      ...(t.system ? { from_app: true as const } : {}),
      ...(t.unsent ? { unsent: true as const } : {}),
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
 *    bytes.
 *  - A compaction in the transcript is applied here, the one place every history sent is built
 *    (agent/compaction.ts): its summary stands for the turns before it, and the reads it cleared
 *    are stubbed. A chat with no compaction is sent exactly as it always was.
 *  - A failure a tool reported, and a message the app wrote, are sent as the app tells them now
 *    (readNow): a refusal for credits names the way out for the billing state now. */
export function requestsForHistory(turns: Turn[]): TranscriptRequest[] {
  const view = historyView(turns);
  const shown = forModel(view.turns);
  if (!view.lead && shown === turns) return historyRequests(turns);
  return [...(view.lead ? [view.lead] : []), ...historyRequests(shown)];
}

/** The turns as the model is given them. A message Stop ended before it reached the model is one the person took back,
 *  so its words are left out. What happened anyway stays: the files it brought, and, for a finished job's note, what
 *  finished, without the line telling the agent to carry on. */
export function forModel(turns: Turn[]): Turn[] {
  if (!turns.some((t) => t.unsent)) return turns;
  return turns.flatMap((t) => {
    if (!t.unsent) return [t];
    const finished =
      t.system && t.userText.startsWith(JOB_WAKE_LEAD)
        ? t.userText.split(`\n\n${JOB_WAKE_CARRY_ON}`)[0]
        : "";
    if (!finished && !t.attachments.length) return [];
    const { id, attachments, checkpoint, undone } = t;
    return [
      {
        id,
        userText: finished,
        attachments,
        system: true,
        parts: [],
        status: "done" as const,
        checkpoint,
        undone,
      },
    ];
  });
}

function historyRequests(turns: Turn[]): TranscriptRequest[] {
  return historyRequestsAsSaved(turns).map((r, i) => readNow(r, turns[i].system === true));
}

/** A request as the agent reads it now: each failure a tool reported in it as the app tells it now (api/usage.ts
 *  wordedNow), so a refusal for credits kept in the chat names the way out a refusal made now would, never one that no
 *  longer holds (art-daddy/backlog#1001). Its message is read so only where the app wrote it (a finished job's note says
 *  what failed): what the person typed goes word for word. What the chat keeps is never changed, and a request with
 *  nothing to word is returned as it is. */
function readNow(request: TranscriptRequest, fromApp: boolean): TranscriptRequest {
  const text = request.message?.text;
  const said = fromApp && text !== undefined ? wordedNow(text) : text;
  const parts = request.response;
  const response = parts?.map((p) => (p.kind === "tool_result" ? wordedNow(p) : p));
  if (said === text && (response ?? []).every((p, i) => p === parts?.[i])) return request;
  return {
    ...request,
    ...(said === text ? {} : { message: { ...request.message, text: said } }),
    ...(response ? { response } : {}),
  };
}

/** A saved request as the agent reads it now (readNow), its message read so where the chat says the app wrote it. */
function savedReadNow(request: TranscriptRequest): TranscriptRequest {
  return readNow(request, request.message?.from_app === true);
}

function historyRequestsAsSaved(turns: Turn[]): TranscriptRequest[] {
  return buildRequests(turns).map(
    ({ checkpoint: _checkpoint, unfinished: _unfinished, ...rest }, i) => ({
      ...rest,
      message: {
        text: composeModelText(turns[i].userText, turns[i].attachments, turns[i].mentions ?? [], {
          timelineChanged: turns[i].timelineChanged,
          stateBlock: turns[i].stateBlock,
          importNote: turns[i].importNote,
          notArrivedNote: turns[i].notArrivedNote,
        }),
        attachments: rest.message?.attachments,
      },
      // The text a refused round showed before it stopped part-way is the chat's record of what was read and paid for,
      // never the model's answer: the round that wrote it is sent again as it was.
      response: (rest.response ?? []).filter((p) => !isCutReply(p)),
    }),
  );
}

/** What a summary is asked for (POST /inference/compact): the history as the chat's rounds send it, up to the turn the
 *  compaction is made in, which stays in full. The same bytes as the rounds' own prefix, so the provider's cache serves
 *  it. Each message carries the person's own words (`typed`), or says the app wrote it (`from_app`: a finished job's
 *  note, or an earlier summary), so the server quotes only what the person typed. Turns taken back are left out. */
export function requestsForCompaction(turns: Turn[], keepFrom: string): CompactionRequest[] {
  const view = historyView(turns);
  const at = view.turns.findIndex((t) => t.id === keepFrom);
  const earlier = forModel((at < 0 ? [] : view.turns.slice(0, at)).filter((t) => !t.undone));
  const lead: CompactionRequest[] = view.lead
    ? [{ ...view.lead, message: { ...view.lead.message, from_app: true } }]
    : [];
  return [
    ...lead,
    ...historyRequests(earlier).map((r, i) => ({
      ...r,
      message: {
        ...r.message,
        ...(earlier[i].system ? { from_app: true as const } : { typed: earlier[i].userText }),
      },
    })),
  ];
}

/** One entry of a chat as read_file's chat input pages through it (art-daddy/backlog#229). */
export interface ChatHistoryEntry {
  /** Position in the chat, 1-based, oldest first. */
  n: number;
  turn_id: string;
  /** user: what the person typed. app: a message the app wrote (a finished job). reply: the agent's words. call: a
   *  tool the agent called, with its input. result: what the tool returned, whole, as the model saw it then, but for a
   *  failure it reported, which reads as the app tells it now (readNow), as does a message the app wrote.
   *  summary: a compaction's summary as the model read it, or what a clearing left out. */
  role: "user" | "app" | "reply" | "call" | "result" | "summary";
  text: string;
  tool?: string;
  call_id?: string;
  /** The turn was taken back (Undo, Restore Checkpoint): the model does not see it. */
  undone?: true;
  /** Before the latest summary: the model now sees it only through that summary. */
  compacted?: true;
}

/** The WHOLE conversation, the compacted part included, oldest first: what read_file's chat input reads in pieces.
 *  Read-only; the results are the originals, never the stubs a compaction sends in their place. */
export function chatHistory(turns: Turn[]): ChatHistoryEntry[] {
  const keptFrom = historyView(turns).keptFrom;
  const out: ChatHistoryEntry[] = [];
  turns.forEach((turn, index) => {
    const flags = {
      ...(turn.undone ? { undone: true as const } : {}),
      ...(!turn.undone && index < keptFrom ? { compacted: true as const } : {}),
    };
    const push = (e: Omit<ChatHistoryEntry, "n" | "turn_id">) =>
      out.push({ n: out.length + 1, turn_id: turn.id, ...e, ...flags });
    // A message Stop ended before it was sent reads as the model is given it (forModel): without its words.
    const [sent] = forModel([turn]);
    const said = !sent ? "" : turn.system ? wordedNow(sent.userText) : sent.userText;
    if (said || (sent && turn.unsent)) push({ role: turn.system ? "app" : "user", text: said });
    for (const part of turn.parts) {
      if (part.partial) continue;
      const tool = typeof part.name === "string" ? part.name : undefined;
      const callId = typeof part.call_id === "string" ? part.call_id : undefined;
      const ids = { ...(tool ? { tool } : {}), ...(callId ? { call_id: callId } : {}) };
      if (part.kind === "text" && typeof part.text === "string" && part.text)
        push({ role: "reply", text: part.text });
      else if (part.kind === "tool_call")
        push({ role: "call", text: JSON.stringify(part.args ?? part.arguments ?? {}), ...ids });
      else if (part.kind === "tool_result")
        push({
          role: "result",
          text: JSON.stringify(wordedNow(part.model_result ?? part)) ?? "",
          ...ids,
        });
      else if (part.kind === COMPACTION_PART) {
        const c = compactionOf(part);
        if (!c || c.undone) continue;
        push({
          role: "summary",
          text:
            c.method === "summary"
              ? (c.summary_text ?? "")
              : `Old tool results were cleared from what the agent re-reads (${c.cleared.length}).`,
        });
      }
    }
  });
  return out;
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
 *  set; it only matters for the cold first round + Gemini. Either is sent as the
 *  agent reads it now (readNow). */
export function transcriptForRound(
  base: { requests: unknown[] },
  roundInput: RoundInput,
  turns: Turn[],
): { requests: unknown[] } {
  if (roundInput.user_text != null) {
    const requests = (base.requests as TranscriptRequest[]).map(savedReadNow);
    return requests.every((r, i) => r === base.requests[i]) ? base : { requests };
  }
  const exclude = new Set((roundInput.tool_results ?? []).map((t) => t.call_id));
  const seen = forModel(turns);
  const requests = buildRequests(seen).map((r, i) => {
    if (i < seen.length - 1) return r;
    const parts = (r.response ?? []).filter(
      (p) =>
        !(
          (p as { kind?: string }).kind === "tool_result" &&
          exclude.has((p as { call_id?: string }).call_id ?? "")
        ),
    );
    return { ...r, response: parts };
  });
  return { requests: requests.map(savedReadNow) };
}

/** A round's input as the agent reads it now (readNow): a failure each tool reports in it as the app tells it now (a
 *  result can carry one kept from before, as a job's or a ref's), and its message too where the app wrote it. */
export function inputReadNow(input: RoundInput, fromApp: boolean): RoundInput {
  const told = <T>(value: T): T => (fromApp ? wordedNow(value) : value);
  const userText = told(input.user_text);
  const extras = input.extra_texts?.map((text) => told(text));
  const results = wordedNow(input.tool_results);
  const same = (extras ?? []).every((text, i) => text === input.extra_texts?.[i]);
  if (userText === input.user_text && same && results === input.tool_results) return input;
  return {
    ...input,
    ...(userText === input.user_text ? {} : { user_text: userText }),
    ...(same ? {} : { extra_texts: extras }),
    ...(results === input.tool_results ? {} : { tool_results: results }),
  };
}
