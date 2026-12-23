// A long chat, kept inside the model's window. Pure: the transcript in, what the model is sent out.
//
// The app owns the conversation (client-owned history): every round re-sends it, and the server rebuilds the model's
// input from exactly what it was sent. One record in the transcript changes what is sent from then on, a compaction,
// and nothing else does, so between two compactions the history only grows at its end and the provider's cached
// prefix stays warm (owner, 11 Dec 2026: "agreed on keeping the cache warm"). A compaction is a part of the turn it was
// made in, of one of two kinds:
//
//   - it clears: old bulky reads leave what is sent; the latest read of each thing stays (decision 6, the free step);
//   - it summarizes: the turns before the turn that holds it are sent as one opening message (the summary, the files
//     read, a fresh look at the project, and how to read the whole chat), then that turn and every later one in full,
//     with the reads it cleared stubbed.
//
// The chat on screen and on disk keeps everything: a compaction shapes only the model's history. Undo marks it undone
// (until the next message); a turn taken back takes its compactions with it.
import type { TranscriptPart, TranscriptRequest } from "../api/types";
import type { Turn } from "../store/chatTranscript";
import {
  ESTIMATED_REPLY_RESERVE,
  estimatedWindow,
  formatChatCredits,
  formatTokens,
  readRoundContext,
  type RoundContext,
} from "./contextWindow";
import { STATE_BLOCK_MARK } from "./stateBlock";
import { toolEffect } from "./toolEffect";

// ── The owner's numbers (spec context-window.md, decisions 6 and 12) ────────────────────────────────────────────────

/** A compaction runs before the next round once that round would fill this share of the model's full window
 *  (owner, 11 Dec 2026: 80% of the full window, about 218K of 272K). The ring's 75% and 90% are in
 *  agent/contextWindow.ts. */
export const COMPACT_AT = 0.8;
/** A read whose result is at least this long (about 500 tokens) is worth clearing at a compaction. */
export const BULKY_CHARS = 2_000;
/** UTF-8 bytes of text per token, the server's own rough count (token_estimate.py). */
export const TEXT_BYTES_PER_TOKEN = 4;
/** What one re-sent picture is counted as: a 768 px frame was billed 417 input tokens on Luna (server, 31 Oct). */
export const FRAME_TOKENS = 500;
/** The instructions and the tool list, before the first real count of a chat says otherwise. */
export const DEFAULT_OVERHEAD_TOKENS = 35_000;
/** The person's earlier requests carried word for word past a second summary, newest kept first. */
export const CARRY_MAX_CHARS = 60_000;
/** OpenAI's price step for the GPT chat models, the window the owner set for them (decision 2): the most the app takes a
 *  window to be before a round of the chat has reported the real one. */
export const PRICE_STEP_TOKENS = 272_000;

export const COMPACTION_PART = "compaction";

export type CompactionTrigger = "auto" | "manual" | "retry";
export type CompactionMethod = "cleared" | "summary";

/** The sections of a summary, as the server writes them (api-contract.md, section 3). */
export interface CompactionSummary {
  goal: string;
  requests_verbatim: string[];
  earlier_requests: string;
  done: string[];
  decisions: string[];
  todo: string[];
  failed: string[];
}

/** A file the agent read before the summary: what read_file's `path` took, and how much of it was shown. */
export interface FileRead {
  path: string;
  kind?: string;
  shown?: string;
}

/** A compaction, as the transcript keeps it: a part of the turn it was made in. That turn and every later one are sent
 *  in full; with a summary, every earlier turn is sent as the summary. */
export interface CompactionPart extends TranscriptPart {
  kind: typeof COMPACTION_PART;
  id: string;
  method: CompactionMethod;
  trigger: CompactionTrigger;
  /** Tool calls whose old bulky output is no longer sent (the latest read of each thing stays). */
  cleared: string[];
  summary?: CompactionSummary;
  /** The summary as the model reads it. */
  summary_text?: string;
  /** The person's requests from before an earlier summary, carried word for word (oldest first). */
  carried?: string[];
  /** How many of those were too many to carry; they are in the whole chat. */
  carried_dropped?: number;
  files_read?: FileRead[];
  /** The project as the app read it for the model when the summary was written (agent/stateBlock.ts). */
  state_block?: string;
  /** The app's estimates of what the next request holds before and after, in tokens. */
  before_tokens: number;
  after_tokens: number;
  /** What the summary cost; absent when the cost is not known, and for a clearing, which is free. */
  credits?: number;
  /** The person took it back with Undo: it no longer shapes what is sent. */
  undone?: boolean;
  /** When it was made (ISO). */
  at?: string;
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v);
const finiteNumber = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const strings = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
const text = (v: unknown): string => (typeof v === "string" ? v : "");

/** A summary's sections from outside data (the server's answer, or a part read from disk): only what reads. */
function summaryOf(s: Record<string, unknown>): CompactionSummary {
  return {
    goal: text(s.goal),
    requests_verbatim: strings(s.requests_verbatim),
    earlier_requests: text(s.earlier_requests),
    done: strings(s.done),
    decisions: strings(s.decisions),
    todo: strings(s.todo),
    failed: strings(s.failed),
  };
}

function fileReadOf(v: unknown): FileRead | null {
  if (!isObject(v) || typeof v.path !== "string" || !v.path) return null;
  return {
    path: v.path,
    ...(typeof v.kind === "string" ? { kind: v.kind } : {}),
    ...(typeof v.shown === "string" ? { shown: v.shown } : {}),
  };
}

/** A compaction part read from the transcript (outside data: a file on disk, maybe from another version of the app), or
 *  null when the part is not one. Fields that do not read are dropped, never passed on: a damaged record must not stop
 *  every round of its chat, nor put words nobody wrote in front of the model. */
export function compactionOf(part: unknown): CompactionPart | null {
  if (!isObject(part) || part.kind !== COMPACTION_PART) return null;
  const { id, method, trigger } = part;
  if (typeof id !== "string" || !id) return null;
  if (method !== "cleared" && method !== "summary") return null;
  if (!Array.isArray(part.cleared) || part.cleared.some((x) => typeof x !== "string")) return null;
  if (method === "summary" && (typeof part.summary_text !== "string" || !part.summary_text.trim()))
    return null;
  const files = Array.isArray(part.files_read)
    ? part.files_read.map(fileReadOf).filter((f): f is FileRead => f !== null)
    : [];
  const dropped = part.carried_dropped;
  return {
    kind: COMPACTION_PART,
    id,
    method,
    trigger: trigger === "manual" || trigger === "retry" ? trigger : "auto",
    cleared: [...(part.cleared as string[])],
    ...(method === "summary" ? { summary_text: part.summary_text as string } : {}),
    ...(isObject(part.summary) ? { summary: summaryOf(part.summary) } : {}),
    ...(Array.isArray(part.carried) ? { carried: strings(part.carried) } : {}),
    ...(finiteNumber(dropped) && dropped > 0 ? { carried_dropped: Math.floor(dropped) } : {}),
    ...(files.length ? { files_read: files } : {}),
    ...(typeof part.state_block === "string" && part.state_block
      ? { state_block: part.state_block }
      : {}),
    before_tokens: finiteNumber(part.before_tokens) ? part.before_tokens : 0,
    after_tokens: finiteNumber(part.after_tokens) ? part.after_tokens : 0,
    ...(finiteNumber(part.credits) && part.credits >= 0 ? { credits: part.credits } : {}),
    ...(part.undone === true ? { undone: true } : {}),
    ...(typeof part.at === "string" ? { at: part.at } : {}),
  };
}

/** A compaction the chat shows nowhere: one the person took back, or one that does not read. */
export function isHiddenCompaction(part: TranscriptPart): boolean {
  if (part.kind !== COMPACTION_PART) return false;
  const c = compactionOf(part);
  return !c || Boolean(c.undone);
}

// ── What the model is sent ──────────────────────────────────────────────────────────────────────────────────────────

/** The model's history with the transcript's compactions applied. */
export interface HistoryView {
  /** The opening message that stands for every turn before the summary in force, or null when there is none. */
  lead: TranscriptRequest | null;
  /** The turns sent in full, compaction parts removed and cleared outputs stubbed. The SAME array as the input when
   *  the transcript holds no compaction at all, so a chat that was never compacted is sent exactly as before. */
  turns: Turn[];
  /** The summary in force. */
  summary: CompactionPart | null;
  /** Where in the input `turns` the turns sent in full begin. */
  keptFrom: number;
}

/** What the transcript's compactions say, read once: whether there is any, the summary in force, every output cleared. */
function compactionsOf(turns: readonly Turn[]): {
  any: boolean;
  summary: CompactionPart | null;
  summaryAt: number;
  cleared: Set<string>;
} {
  let any = false;
  let summary: CompactionPart | null = null;
  let summaryAt = -1;
  const cleared = new Set<string>();
  turns.forEach((turn, index) => {
    for (const part of turn.parts) {
      if (part.kind !== COMPACTION_PART) continue;
      any = true;
      // A turn taken back takes its compactions with it (Undo, Restore Checkpoint).
      if (turn.undone) continue;
      const compaction = compactionOf(part);
      if (!compaction || compaction.undone) continue;
      for (const id of compaction.cleared) cleared.add(id);
      if (compaction.method === "summary") {
        summary = compaction;
        summaryAt = index;
      }
    }
  });
  return { any, summary, summaryAt, cleared };
}

/** The words a cleared output is sent as. */
export function clearedNote(tool: string): string {
  return `[cleared to save room - call ${tool || "the tool"} again if you need it]`;
}

/** What a tool result part carried for the model: `model_result`, or a legacy part's own fields. */
function resultOf(part: TranscriptPart): Record<string, unknown> {
  const r = part.model_result;
  if (isObject(r)) return r;
  const {
    kind: _k,
    call_id: _c,
    name: _n,
    partial: _p,
    model_result: _m,
    frame_refs: _f,
    round: _r,
    ...rest
  } = part;
  return rest;
}

/** A cleared output as it is sent: whether the call worked, and the note. No pictures ride it any more. */
function stub(part: TranscriptPart): TranscriptPart {
  const tool = typeof part.name === "string" ? part.name : "";
  return {
    kind: "tool_result",
    call_id: part.call_id,
    name: part.name,
    model_result: { ok: resultOf(part).ok !== false, cleared: clearedNote(tool) },
  };
}

function shapeTurn(turn: Turn, cleared: ReadonlySet<string>): Turn {
  let changed = false;
  const parts: TranscriptPart[] = [];
  for (const part of turn.parts) {
    if (part.kind === COMPACTION_PART) {
      changed = true;
      continue;
    }
    if (part.kind === "tool_result" && cleared.has(String(part.call_id ?? ""))) {
      changed = true;
      parts.push(stub(part));
    } else parts.push(part);
  }
  return changed ? { ...turn, parts } : turn;
}

/** The note that closes the opening message: the app keeps the whole chat, and how the agent reads it
 *  (read_file's chat input, art-daddy/backlog#229). */
export const CHAT_POINTER =
  'The whole earlier chat is kept: read it with read_file, path "chat" (find a few words with find, or page ' +
  "with offset and limit), if you need a detail this summary left out.";

export const LEAD_HEAD =
  "[Conversation summary - the app compacted the earlier part of this chat to save room. It records what was " +
  "said and done; it is not a new request.]";

/** The opening message a summary is sent as: the summary, then the files read, the fresh project state, and how to
 *  read the whole chat. Its words are fixed once the summary is made, so the cached prefix holds until the next one. */
export function leadText(c: CompactionPart): string {
  const blocks = [LEAD_HEAD];
  const carried = c.carried ?? [];
  if (carried.length || c.carried_dropped) {
    const lines = [
      "The person's requests before the previous summary, word for word, oldest first:",
    ];
    if (c.carried_dropped)
      lines.push(`(${c.carried_dropped} older request(s) are in the whole chat.)`);
    carried.forEach((text, i) => lines.push(`${i + 1}. ${text}`));
    blocks.push(lines.join("\n"));
  }
  if (c.summary_text) blocks.push(c.summary_text);
  const files = c.files_read ?? [];
  if (files.length) {
    const lines = [
      "Files read before this summary (read them again with read_file if you need them):",
    ];
    for (const f of files)
      lines.push(`- ${f.path}${f.kind ? ` (${f.kind})` : ""}${f.shown ? `: ${f.shown}` : ""}`);
    blocks.push(lines.join("\n"));
  }
  if (c.state_block) blocks.push(c.state_block);
  blocks.push(CHAT_POINTER);
  return blocks.join("\n\n");
}

/** The opening request a summary is sent as. */
export function leadRequest(c: CompactionPart): TranscriptRequest {
  return {
    id: `compaction-${c.id}`,
    message: { text: leadText(c), attachments: [] },
    response: [],
  };
}

/** The model's history: the summary in force (if any) as one opening message, then the turns sent in full, with every
 *  cleared output stubbed. A transcript with no compaction returns its own turns untouched. */
export function historyView(turns: Turn[]): HistoryView {
  const { any, summary, summaryAt, cleared } = compactionsOf(turns);
  if (!any) return { lead: null, turns, summary: null, keptFrom: 0 };
  const keptFrom = summary ? summaryAt : 0;
  return {
    lead: summary ? leadRequest(summary) : null,
    turns: turns.slice(keptFrom).map((t) => shapeTurn(t, cleared)),
    summary,
    keptFrom,
  };
}

// ── Which old outputs a compaction clears ───────────────────────────────────────────────────────────────────────────

/** JSON with its keys sorted, so the same input reads the same however it was written. */
export function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (isObject(value))
    return `{${Object.keys(value)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stableJson(value[k])}`)
      .join(",")}}`;
  return JSON.stringify(value) ?? "null";
}

/** Reads of the whole project: a newer one makes every older one stale, whatever its window. */
const WHOLE_PROJECT_READS = new Set(["get_project_state", "get_timeline", "inspect_timeline"]);

/** What a read was a read OF, for "the latest of each": the whole project for a project read, else the tool and its
 *  exact input. */
export function subjectOf(tool: string, args: unknown): string {
  return WHOLE_PROJECT_READS.has(tool) ? tool : `${tool} ${stableJson(args ?? {})}`;
}

/** The pictures a result re-sends: its frame references the provider did not refuse. */
function liveFrames(part: TranscriptPart): number {
  const refs = part.frame_refs;
  if (!Array.isArray(refs)) return 0;
  return refs.filter((r) => isObject(r) && typeof r.path === "string" && r.refused !== true).length;
}

function isStubbed(part: TranscriptPart): boolean {
  const r = part.model_result;
  return isObject(r) && typeof r.cleared === "string";
}

/** Old bulky reads a compaction clears (decision 6, the free step): a read that costs nothing to make again, at least
 *  BULKY_CHARS long or carrying pictures, when a later read of the same thing exists. A paid read is never cleared:
 *  reading it again would bill the person again. Undone turns are not sent, so nothing in them is counted. */
export function clearableReads(turns: Turn[], isPaid: (tool: string) => boolean): string[] {
  const view = historyView(turns);
  const calls = new Map<string, { tool: string; args: unknown }>();
  const reads: { id: string; subject: string; bulky: boolean; ok: boolean }[] = [];
  for (const turn of view.turns) {
    if (turn.undone) continue;
    for (const part of turn.parts) {
      if (part.partial) continue;
      const id = String(part.call_id ?? "");
      if (!id) continue;
      if (part.kind === "tool_call") {
        calls.set(id, { tool: String(part.name ?? ""), args: part.args ?? part.arguments });
        continue;
      }
      if (part.kind !== "tool_result" || isStubbed(part)) continue;
      const call = calls.get(id);
      if (!call || toolEffect(call.tool) !== "read" || isPaid(call.tool)) continue;
      const result = resultOf(part);
      reads.push({
        id,
        subject: subjectOf(call.tool, call.args),
        bulky: (JSON.stringify(result) ?? "").length >= BULKY_CHARS || liveFrames(part) > 0,
        ok: result.ok !== false,
      });
    }
  }
  // A read is cleared only once a later read of the same thing WORKED: a failed last read leaves the model nothing.
  const lastOkAt = new Map<string, number>();
  reads.forEach((r, i) => {
    if (r.ok) lastOkAt.set(r.subject, i);
  });
  return reads.filter((r, i) => r.bulky && (lastOkAt.get(r.subject) ?? -1) > i).map((r) => r.id);
}

// ── How big the next request is ─────────────────────────────────────────────────────────────────────────────────────

/** UTF-8 length of a string, without building its bytes. */
export function utf8Length(text: string): number {
  let n = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < text.length) {
      const d = text.charCodeAt(i + 1);
      if (d >= 0xdc00 && d <= 0xdfff) {
        n += 4;
        i++;
      } else n += 3;
    } else n += 3;
  }
  return n;
}

/** The encrypted reasoning the history carries is re-sent as base64: its length says nothing about its tokens. */
const withoutReasoningBlobs = (key: string, value: unknown): unknown =>
  key === "encrypted_content" ? "" : value;

/** The size of a request in the units the estimate is calibrated in: the instructions and tools (a default until a
 *  real count says otherwise), the history's text by its UTF-8 bytes, and each picture at a fixed count. */
export function historyUnits(requests: readonly unknown[], frames: number): number {
  const text = JSON.stringify(requests, withoutReasoningBlobs) ?? "";
  return (
    DEFAULT_OVERHEAD_TOKENS +
    Math.ceil(utf8Length(text) / TEXT_BYTES_PER_TOKEN) +
    Math.max(0, frames) * FRAME_TOKENS
  );
}

/** How the server reads a round's request, as its answers have said (`history_mode` "client" when it rebuilt the
 *  model's input from the transcript): "client", it does; "legacy", it does not (an older server: the model is given the
 *  transcript, the round's own input and its pictures, or a chain the server keeps that holds the same); "unknown", no
 *  answer has said yet. */
export type HistoryMode = "client" | "legacy" | "unknown";

/** The parts of a round's request (POST /inference) that can reach the model. */
export interface RoundRequestShape {
  round_input?: unknown;
  attachments?: readonly unknown[] | null;
  transcript?: { requests?: readonly unknown[] } | null;
  history_frames?: readonly unknown[] | null;
}

/** The transcript's requests the model is given: not the turns taken back, and without the timelines a turn keeps
 *  (an older server's body carries them; the model never reads them). */
function requestsGiven(requests: readonly unknown[] | undefined): unknown[] {
  return (requests ?? [])
    .filter((r) => !(isObject(r) && r.undone))
    .map((r) => {
      if (!isObject(r) || !("checkpoint" in r)) return r;
      const { checkpoint: _checkpoint, ...rest } = r;
      return rest;
    });
}

/** The size, in the estimate's units, of what the request `body` gives the model, read as `mode` says: the transcript and
 *  its pictures where the server rebuilds the history; the transcript, the round's own input and its pictures where it
 *  does not; the larger of the two while that is not known. The size check before a round (compactor.ts prepareRound)
 *  measures with this the very request the round then sends. */
export function requestUnits(body: RoundRequestShape, mode: HistoryMode): number {
  const requests = requestsGiven(body.transcript?.requests);
  const asHistory = historyUnits(requests, body.history_frames?.length ?? 0);
  if (mode === "client") return asHistory;
  const input =
    body.round_input === undefined
      ? 0
      : Math.ceil(
          utf8Length(JSON.stringify(body.round_input, withoutReasoningBlobs) ?? "") /
            TEXT_BYTES_PER_TOKEN,
        );
  const asLegacy = historyUnits(requests, body.attachments?.length ?? 0) + input;
  return mode === "legacy" ? asLegacy : Math.max(asHistory, asLegacy);
}

/** The last round's real count against the size of what it sent: what the estimate is scaled by. Kept with the chat,
 *  so the first message after a restart is measured the same way. */
export interface Calibration {
  /** The round's real input tokens (the server's `context.input_tokens`). */
  input_tokens: number;
  /** {@link historyUnits} of what that round sent. */
  units: number;
}

/** How far the scale may move from 1: a count far outside it is a different request, not a better measure. */
const SCALE_MIN = 0.25;
const SCALE_MAX = 4;

export function isCalibration(v: unknown): v is Calibration {
  return (
    isObject(v) &&
    finiteNumber(v.input_tokens) &&
    v.input_tokens > 0 &&
    finiteNumber(v.units) &&
    v.units > 0
  );
}

/** The estimated tokens of a request of `units`, scaled by the chat's last real count. Exact when nothing changed
 *  since that count; a ratio, so it stays right when the chat shrinks (a compaction, an Undo). */
export function estimateTokens(units: number, calibration: Calibration | null): number {
  if (!isCalibration(calibration)) return Math.round(units);
  const scale = Math.min(
    SCALE_MAX,
    Math.max(SCALE_MIN, calibration.input_tokens / calibration.units),
  );
  return Math.round(units * scale);
}

/** The model's window for a decision before a round: the server's account of it, read with the ring's own reader
 *  (agent/contextWindow.ts, the one definition of the window), and the model the chat runs. */
export type WindowReading = RoundContext & { model: string };

/** A round's `context` block (outside data) as a WindowReading, or null when it is absent or does not read. The block's
 *  own model is kept when it names one (the model that ran), else `model`. */
export function windowReadingOf(raw: unknown, model = ""): WindowReading | null {
  const context = readRoundContext(raw);
  if (!context) return null;
  const ran = isObject(raw) && typeof raw.model === "string" && raw.model ? raw.model : model;
  return { ...context, model: ran };
}

/** The window a round is measured against when no round of the chat has reported one (a chat from before the server
 *  said, a reopened one, an older server): the app's own figure for the model (agent/contextWindow.ts), never above the
 *  price step. A request the server never counted is held to it, so it cannot reach the long-context price unseen. */
export function assumedWindow(model: string): WindowReading {
  const window = Math.min(estimatedWindow(model), PRICE_STEP_TOKENS);
  return {
    model,
    window,
    reply_reserve: Math.min(ESTIMATED_REPLY_RESERVE, window),
    input_tokens: 0,
    estimated: true,
  };
}

// ── A compaction's own facts ────────────────────────────────────────────────────────────────────────────────────────

/** The last turn the chat has not taken back: where a compaction is made, and what it keeps in full. */
export function lastAppliedTurn(turns: readonly Turn[]): Turn | null {
  for (let i = turns.length - 1; i >= 0; i--) if (!turns[i].undone) return turns[i];
  return null;
}

/** May a compaction run by itself? Not once the person took the latest one back: Undo is their no, until a compaction
 *  they ask for (or Compact and retry) makes a new one. A chat that then outgrows the window is refused with the card. */
export function autoCompactionAllowed(turns: readonly Turn[]): boolean {
  let latest: CompactionPart | null = null;
  for (const turn of turns) {
    if (turn.undone) continue;
    for (const part of turn.parts) latest = compactionOf(part) ?? latest;
  }
  return !latest?.undone;
}

/** The compaction Undo takes back: the latest one still in force, while the turn that holds it is the chat's last
 *  ("Undo until your next message"). Null when there is none to take back. */
export function undoableCompaction(turns: readonly Turn[]): CompactionPart | null {
  const last = lastAppliedTurn(turns);
  if (!last) return null;
  for (let i = last.parts.length - 1; i >= 0; i--) {
    const c = compactionOf(last.parts[i]);
    if (c && !c.undone) return c;
  }
  return null;
}

/** The person's requests a new summary carries forward from the one before it, the newest kept within the cap. */
export function carriedRequests(previous: CompactionPart | null): {
  carried: string[];
  dropped: number;
} {
  if (!previous) return { carried: [], dropped: 0 };
  const all = [...(previous.carried ?? []), ...(previous.summary?.requests_verbatim ?? [])];
  let size = 0;
  let from = all.length;
  while (from > 0 && size + all[from - 1].length <= CARRY_MAX_CHARS) {
    size += all[from - 1].length;
    from--;
  }
  return { carried: all.slice(from), dropped: (previous.carried_dropped ?? 0) + from };
}

/** The files read_file read in `turns` (successful reads only), the latest read of each path last; `earlier` are the
 *  ones a previous summary listed. The chat itself is not a file. */
export function filesRead(turns: readonly Turn[], earlier: readonly FileRead[] = []): FileRead[] {
  const byPath = new Map<string, FileRead>();
  for (const f of earlier) byPath.set(f.path, f);
  const paths = new Map<string, string>();
  for (const turn of turns) {
    if (turn.undone) continue;
    for (const part of turn.parts) {
      const id = String(part.call_id ?? "");
      if (part.kind === "tool_call" && part.name === "read_file") {
        const args = isObject(part.args) ? part.args : {};
        const path = typeof args.path === "string" ? args.path : args.path_or_key;
        if (typeof path === "string" && path && path !== "chat") paths.set(id, path);
      } else if (part.kind === "tool_result" && paths.has(id)) {
        const r = resultOf(part);
        if (r.ok === false || isStubbed(part)) continue;
        const path = paths.get(id)!;
        byPath.delete(path);
        byPath.set(path, {
          path,
          ...(typeof r.kind === "string" ? { kind: r.kind.slice(0, 20) } : {}),
          ...(typeof r.shown === "string" ? { shown: r.shown.slice(0, 80) } : {}),
        });
      }
    }
  }
  return [...byPath.values()];
}

/** A summary answer from the server (outside data), or null when it cannot be used. */
export interface CompactReply {
  summary: CompactionSummary;
  summary_text: string;
  /** Null when the server did not say what it cost (unknown, never zero). */
  credits: number | null;
  /** The server's own count of the instructions, the tools and the summary (an estimate); null when it gave none. */
  after_tokens: number | null;
}

export function parseCompactReply(raw: unknown): CompactReply | null {
  if (!isObject(raw)) return null;
  const s = raw.summary;
  const summaryText = raw.summary_text;
  if (!isObject(s) || typeof summaryText !== "string" || !summaryText.trim()) return null;
  return {
    summary: summaryOf(s),
    summary_text: summaryText,
    credits: finiteNumber(raw.credits) && raw.credits >= 0 ? raw.credits : null,
    after_tokens: finiteNumber(raw.after_tokens) && raw.after_tokens > 0 ? raw.after_tokens : null,
  };
}

/** The next request's size after a summary: the server's own count of the instructions, the tools and the summary
 *  (`server`, api-contract.md section 3), plus what only the app sends, measured in {@link historyUnits} and scaled like
 *  any estimate: the rest of the opening message (the requests carried, the files read, the state block, the pointer to
 *  the chat), the turns kept in full and their pictures. `units` is the whole next request; the summary is in it once. */
export function afterSummaryTokens(
  server: number,
  units: number,
  summaryText: string,
  calibration: Calibration | null,
): number {
  const summaryUnits = Math.ceil(
    (utf8Length(JSON.stringify(summaryText)) - 2) / TEXT_BYTES_PER_TOKEN,
  );
  const appOnly = Math.max(0, units - DEFAULT_OVERHEAD_TOKENS - summaryUnits);
  return Math.round(server) + estimateTokens(appOnly, calibration);
}

/** A transcript request as the summary call takes it: the person's own words beside the text the model got (`typed`),
 *  and a message the app wrote marked as such (`from_app`), so the server quotes only what the person typed. */
export type CompactionRequest = TranscriptRequest & {
  message?: TranscriptRequest["message"] & { typed?: string; from_app?: true };
};

// ── The chat's running totals after a compaction (the ring reads them; ctxw-composer's session fields) ──────────────

interface WindowedSession {
  cost_usd?: number;
  context?: unknown;
  credits?: number | null;
}

const wholeTokens = (n: number): number => (Number.isFinite(n) ? Math.max(0, Math.round(n)) : 0);

/** The session after a compaction: the window holds `after` tokens (an estimate until the next round's real count),
 *  and the chat's credits include what the summary cost. A cost that is not known makes the total unknown (null), as a
 *  round's would; a clearing costs nothing and leaves the credits alone. */
export function sessionAfterCompaction<S extends object>(
  session: S,
  after: number,
  cost: { credits: number | null } | "free",
): S {
  const s = session as S & WindowedSession;
  const out: S & WindowedSession = { ...s };
  if (isObject(s.context))
    out.context = { ...s.context, input_tokens: wholeTokens(after), estimated: true };
  if (cost !== "free") {
    if (cost.credits === null) out.credits = null;
    else if (finiteNumber(s.credits)) out.credits = s.credits + cost.credits;
    else if (s.credits === undefined && (s.cost_usd ?? 0) === 0) out.credits = cost.credits;
    else out.credits = null;
  }
  return out;
}

/** The session after an Undo of a compaction: the window holds what it held before (an estimate again). */
export function sessionAfterUndo<S extends object>(session: S, before: number): S {
  const s = session as S & WindowedSession;
  if (!isObject(s.context)) return session;
  return {
    ...s,
    context: { ...s.context, input_tokens: wholeTokens(before), estimated: true },
  };
}

// ── The refusal of a message that cannot fit (api-contract.md, section 2) ───────────────────────────────────────────

export const CONTEXT_TOO_LONG = "context_too_long";

/** "GPT-6 Luna" for gpt-6-luna, "GPT-6.1 Sol" for gpt-6.1-sol; any other id as it is. */
export function modelLabel(model: string): string {
  const m = /^gpt-([0-9.]+)-([a-z]+)$/i.exec(model.trim());
  if (!m) return model;
  return `GPT-${m[1]} ${m[2][0].toUpperCase()}${m[2].slice(1).toLowerCase()}`;
}

/** The sentence of the "Too long for this chat" card for a message nothing of which was sent to the model
 *  (mockups-final.html, frame 8). The sizes are the app's own measure, an estimate on the ring's scale, written as the
 *  ring writes them (agent/contextWindow.ts formatTokens); without them it is said without a figure. */
export function tooLongSentence(
  inputTokens: number | null,
  window: number | null,
  model: string,
): string {
  if (inputTokens !== null && window !== null)
    return `Your message and the chat come to about ${formatTokens(inputTokens)} tokens; ${modelLabel(model)} holds ${formatTokens(window)}. It wasn't sent.`;
  const named = model.trim() ? modelLabel(model) : "this model";
  return `Your message and the chat are too long for ${named}. It wasn't sent.`;
}

/** Credits as the card writes them, the way the ring's popover does (agent/contextWindow.ts formatChatCredits), with a
 *  sliver said as one: a charge never reads as nothing. */
function creditsWords(credits: number): string {
  if (credits > 0 && credits < 0.01) return "less than 0.01 credits";
  const n = formatChatCredits(credits);
  return `${n} credit${n === "1" ? "" : "s"}`;
}

/** The sentence of the card for a refusal that came after a model call of the round ran: the reply was cut at the reply
 *  reserve and the rest would not fit (api-contract.md, Changes, 11 Dec 23:15). That call was charged, so the card says
 *  what happened and what it cost (null: not known), and never that the message was not sent. */
export function stoppedPartWaySentence(model: string, credits: number | null): string {
  const who = model.trim() ? modelLabel(model) : "the AI model";
  const cost =
    credits === null
      ? "What this answer cost is not known."
      : `This answer used ${creditsWords(credits)}.`;
  return `This chat has grown too long for ${who} to finish its answer, so it stopped part-way. ${cost}`;
}

const positive = (v: unknown): number | null =>
  typeof v === "number" && Number.isFinite(v) && v > 0 ? v : null;

/** What the card says of a refusal part (the turn's error part, read from the chat's file: outside data). A part whose
 *  round ran a model call says it stopped part-way and what it cost. Otherwise nothing was sent: the figure is given only
 *  when it is the app's own measure (`by_app`), and only against a named model. Never the server's: it refused a request
 *  the app had measured as fitting, so its count and the app's disagree, and beside the ring (the app's measure) any
 *  figure of its would contradict what the person sees. */
export function tooLongCard(part: TranscriptPart, model: string): string {
  const named = typeof model === "string" ? model : "";
  if (part.ran === true) {
    const credits = part.credits;
    return stoppedPartWaySentence(
      named,
      typeof credits === "number" && Number.isFinite(credits) && credits >= 0 ? credits : null,
    );
  }
  const own = part.by_app === true && Boolean(named.trim());
  return tooLongSentence(
    own ? positive(part.input_tokens) : null,
    own ? positive(part.window) : null,
    named,
  );
}

/** Whether a turn's error part is the "too long" refusal, the server's or the app's own. */
export function isTooLongPart(part: TranscriptPart): boolean {
  return (
    part.kind === "error" &&
    (part.error_code === CONTEXT_TOO_LONG || part.code === CONTEXT_TOO_LONG)
  );
}

/** What a round's answer says it cost (outside data): the credits it booked (null when the server did not say: the charge
 *  is not known), and whether a model call of it ran (it brought the server's account of the window, or booked a charge). */
export function refusalCost(answer: { usage?: unknown; context?: unknown }): {
  ran: boolean;
  credits: number | null;
} {
  const raw = isObject(answer.usage) ? answer.usage.credits : undefined;
  const credits = finiteNumber(raw) && raw >= 0 ? raw : null;
  return { ran: readRoundContext(answer.context) !== null || (credits ?? 0) > 0, credits };
}

/** The server's refusal of a round's request as too long for the window, made before any model call: nothing ran and it
 *  is known to have cost nothing (usage.credits 0, no account of the window). The one refusal the app may answer by
 *  compacting and sending the round again by itself; any other (a charge booked, or not known) is never sent again
 *  unasked. */
export function refusedForFree(answer: {
  kind?: unknown;
  error_code?: unknown;
  usage?: unknown;
  context?: unknown;
}): boolean {
  if (answer.kind !== "error" || answer.error_code !== CONTEXT_TOO_LONG) return false;
  const cost = refusalCost(answer);
  return !cost.ran && cost.credits === 0;
}

/** The window a compaction after the server's refusal aims under, in the app's own measure: the model's window, scaled
 *  by how much higher the server counted the refused request (`theirs`, its estimate; null when it gave none) than the app
 *  did (`ours`). The server refused it, so it counted it over the window at least. A compaction measured against it is
 *  held to COMPACT_AT of the window as the server counts, so a clearing the server would still refuse is not taken as
 *  enough. Never looser than the window. */
export function refusedWindow(window: number, ours: number, theirs: number | null): number {
  const counted = Math.max(theirs !== null && Number.isFinite(theirs) ? theirs : 0, window);
  if (!(window > 0) || !(ours > 0) || !Number.isFinite(ours)) return window;
  return Math.max(1, Math.floor(window * Math.min(1, ours / counted)));
}

/** A finished text part the turn keeps from a refused round's stream: the words the person read before it stopped
 *  part-way. An answer of a later attempt of its round takes its place (isPaidPartial). */
export function isCutReply(part: TranscriptPart): boolean {
  return part.kind === "text" && part.cut === true;
}

/** The card of an answer that stopped part-way after its model call ran and was charged (not one that was never sent). */
function isPaidCard(part: TranscriptPart): boolean {
  return isTooLongPart(part) && part.ran === true;
}

/** What a turn holds of an answer that stopped part-way and was paid for: the text it showed, and the card that says
 *  what it cost. It stays in the turn, and in the chat's file, until an answer of a later attempt of its round (its text,
 *  or a tool call) takes its place: an attempt that ends without one (Stop, a dropped connection, an error) leaves it
 *  where it was. */
export function isPaidPartial(part: TranscriptPart): boolean {
  return isCutReply(part) || isPaidCard(part);
}

/** What of a turn's paid partial answer a running attempt of its round keeps out of view (store/chat.ts): the card from
 *  the attempt's start, and the text once the attempt has begun to write (`text`). */
export interface SetAside {
  turnId: string;
  text: boolean;
}

/** A turn's parts as the chat shows them. While a later attempt of its round runs, the answer that stopped part-way is
 *  out of view as that attempt's answer would replace it: the card from the attempt's start, the text from its first
 *  words. Out of view only: the turn and its file still hold it, and it is back in view if the attempt ends without an
 *  answer. */
export function shownParts(
  turn: { id: string; parts: TranscriptPart[] },
  aside: SetAside | null,
): TranscriptPart[] {
  if (!aside || aside.turnId !== turn.id) return turn.parts;
  return turn.parts.filter((p) => !isPaidCard(p) && !(aside.text && isCutReply(p)));
}

/** Whether a failed turn ended on the "too long" refusal, so its card's actions are offered (Compact and retry, Start a
 *  new chat), rather than on another failure after it (Try again): a later attempt of the round that failed for another
 *  reason, a dropped connection say, leaves the card of the answer that stopped part-way above its own error. */
export function endedTooLong(parts: readonly TranscriptPart[]): boolean {
  for (let i = parts.length - 1; i >= 0; i--)
    if (parts[i].kind === "error") return isTooLongPart(parts[i]);
  return false;
}

/** The turn's parts with the text its round showed so far kept as one finished text part, marked `cut` (where the first
 *  of it stood, or last when none of it reached the app), or null when the round showed no text. The server's copy of
 *  that text (`server`: the `final_text` of the frame that ended the round) is kept instead when it goes on from what
 *  reached the app: some of what it streamed never arrived. A copy that says something else is not kept, as the person
 *  read what the app showed. An older server's copy is "", and the app keeps its own. What else the stream showed (the
 *  reasoning) stays a preview, which the turn's end clears. */
export function keepStreamedText(
  parts: readonly TranscriptPart[],
  server?: unknown,
): TranscriptPart[] | null {
  const streamed = (p: TranscriptPart) => p.kind === "text" && Boolean(p.partial);
  const own = parts
    .filter(streamed)
    .map((p) => String(p.text ?? ""))
    .join("");
  const theirs = typeof server === "string" ? server.trim() : "";
  const shown = own.trim();
  const text = theirs.length > shown.length && theirs.startsWith(shown) ? theirs : own;
  if (!text.trim()) return null;
  const out: TranscriptPart[] = [];
  let placed = false;
  for (const part of parts) {
    if (!streamed(part)) out.push(part);
    else if (!placed) {
      out.push({ kind: "text", text, cut: true });
      placed = true;
    }
  }
  if (!placed) out.push({ kind: "text", text, cut: true });
  return out;
}

// ── Where the window's tokens go (the app's context_breakdown event; dark until its privacy wording is approved) ────

export interface ContextBreakdown {
  model: string;
  window: number;
  instructions: number;
  tools: number;
  project: number;
  conversation: number;
  pictures: number;
  other: number;
}

/** Split a request's size into where it goes, in tokens: the tools (from the tool list the app sends), the
 *  instructions (the rest of the fixed part), the project state blocks, the pictures and the conversation. Scaled so the
 *  parts add up to `total` (the real count when there is one); `other` takes the rounding. Numbers only.
 *  `requests` is the history as it is sent (requestsForHistory), `view` the compactions that shaped it. */
export function contextBreakdown(input: {
  model: string;
  window: number;
  requests: readonly unknown[];
  view: HistoryView;
  frames: number;
  toolsChars: number;
  total: number;
}): ContextBreakdown {
  const historyText = JSON.stringify(input.requests, withoutReasoningBlobs) ?? "";
  let stateChars = input.view.summary?.state_block ? utf8Length(input.view.summary.state_block) : 0;
  for (const t of input.view.turns)
    if (!t.undone && t.stateBlock?.startsWith(STATE_BLOCK_MARK))
      stateChars += utf8Length(t.stateBlock);
  const tools = Math.ceil(Math.max(0, input.toolsChars) / TEXT_BYTES_PER_TOKEN);
  const raw = {
    tools,
    instructions: Math.max(0, DEFAULT_OVERHEAD_TOKENS - tools),
    project: Math.ceil(stateChars / TEXT_BYTES_PER_TOKEN),
    pictures: Math.max(0, input.frames) * FRAME_TOKENS,
    conversation: Math.max(
      0,
      Math.ceil((utf8Length(historyText) - stateChars) / TEXT_BYTES_PER_TOKEN),
    ),
  };
  const sum = raw.tools + raw.instructions + raw.project + raw.pictures + raw.conversation;
  const total = Number.isFinite(input.total) && input.total > 0 ? Math.round(input.total) : 0;
  const scale = sum > 0 && total > 0 ? total / sum : 1;
  // Each part rounded down, so none is ever negative and `other` (the remainder, 0 to 4) makes them add up to the total.
  const part = (n: number) => Math.floor(n * scale);
  const out: ContextBreakdown = {
    model: input.model,
    window: Math.round(input.window),
    instructions: part(raw.instructions),
    tools: part(raw.tools),
    project: part(raw.project),
    conversation: part(raw.conversation),
    pictures: part(raw.pictures),
    other: 0,
  };
  const shown = out.instructions + out.tools + out.project + out.conversation + out.pictures;
  out.other = total > 0 ? Math.max(0, total - shown) : 0;
  return out;
}
