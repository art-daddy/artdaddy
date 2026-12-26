// What the agent actually DID: every tool call it made, every one the user refused, and the
// answer it finally gave.
//
// The agent loop runs here, not on the server, so a tool call that failed, was denied, or
// returned nothing leaves no trace anywhere. The spend ledger records that a round happened
// and nothing about whether it worked -- which is why a user could burn credits, produce no
// video, and leave behind a row indistinguishable from a successful session.
//
// Batched, not per-event: the analytics container shares the credit ledger's single 1000 RU/s
// pool and that ledger fails CLOSED, so a write per tool call would let a busy turn deny
// somebody else's paid request. Unsent batches can still be lost on an outage or forced exit.
//
// Carries NO identity: the server takes that from the authenticated request.
import { apiBase } from "./config";
import { reportExport } from "./exportEvents";
import { exportOwnerOf } from "./exportOwner";
import type { ExportLimit, ExportStarter, TraceEvent } from "./exportVocabulary";
import { authedFetch, hasSession } from "./auth";
import { accountFetch, isSomeoneElses, owned, workNow, type Work } from "./sessionGate";
import type { TurnSummary } from "../agent/turnTiming";
import {
  LOOK_METHODS,
  SEEK_INDEX_WORDS,
  type LookMethod,
  type LookReport,
  type SeekIndexWord,
} from "../tools/lookReport";
import { readFileRecord } from "../tools/read/record";
import { legalText } from "../observability/recentFailures";
import { isAbortFailure, STOPPED_ERROR, stoppedAnswer } from "../lib/stopped";
import { hostInfo } from "../platform/host";
import { useAuth } from "../store/auth";

// The words and bounds of the turn and approval events. They are written down again on the server
// (analytics.py), and tests/unit/test_turn_telemetry.py there compares the two from THIS file, so a word added
// to one side and not the other fails a test instead of dropping rows.
export const AGENT_EVENT_KINDS = [
  "tool_call",
  "tool_denied",
  "agent_output",
  "turn_start",
  "turn_end",
  "approval_requested",
  "approval_decided",
  "look",
] as const;
export const TURN_OUTCOMES = ["done", "stopped", "error", "abandoned"] as const;
export const TURN_TRIGGERS = ["user", "system", "retry"] as const;
/** How the project reached the model on a turn's first message (agent/stateBlock.ts), said on the turn's end: the
 *  whole listing, an outline of a project too big to list, or a read that did not finish. A turn that asked for no read
 *  says nothing. */
export const TURN_STATE_READS = ["full", "summary", "failed"] as const;
export const APPROVAL_DECISIONS = ["approved", "declined", "stopped", "abandoned"] as const;
export const TURN_MS_FIELDS = [
  "wall_ms",
  "prep_ms",
  "request_ms",
  "think_ms",
  "stream_ms",
  "tool_ms",
  "wait_ms",
  "approval_ms",
  "other_ms",
] as const;
export const TURN_COUNT_FIELDS = [
  "rounds",
  "tools",
  "approvals",
  "reconnects",
  "busy_waits",
  "frames",
] as const;
/** Where the SERVER's time went across a turn's rounds, summed from the `timing` frame each streamed round sends (the
 *  server's round_timing.py). They sit inside `request_ms`, `think_ms` and `stream_ms`, so they are not parts of the wall
 *  time. `srv_rounds` is how many rounds reported; a turn where none did says nothing at all (not zeros). */
export const TURN_SERVER_FIELDS = [
  "srv_rounds",
  "srv_intake_ms",
  "srv_line_ms",
  "srv_admit_ms",
  "srv_vendor_ms",
  "srv_settle_ms",
] as const;
/** How one look at footage ended (tools/lookReport.ts): every frame made, some made, none made, or Stop. */
export const LOOK_OUTCOMES = ["done", "partial", "failed", "stopped"] as const;
/** A look's frame counts: wanted, reused from an earlier look's files, decoded by the graphics chip, decoded by it and
 *  failed there so software redid them, and not made at all; and the most sources any one frame opened. */
export const LOOK_COUNT_FIELDS = [
  "frames",
  "cached",
  "gpu",
  "retried",
  "failed",
  "layers",
] as const;
/** The time making a look's frames took, and its slowest single frame. (The look's own total is `ms`, as on a tool call.) */
export const LOOK_MS_FIELDS = ["frames_ms", "slowest_ms"] as const;
/** Rounded facts about the source of a look's slowest frame: pixels, seconds, and kilobits a second. (Its codec is one label.) */
export const LOOK_FACT_FIELDS = ["width", "height", "dur_s", "kbps"] as const;
/** Where a look's slowest made frame spent its time, whole milliseconds (tools/lookReport.ts `LookPhases`): waiting for a
 *  turn to run, before its process, the process, the decoding ffmpeg said it did, and after it. Each only when measured. */
export const LOOK_PHASE_FIELDS = ["wait_ms", "prep_ms", "run_ms", "write_ms"] as const;
/** More counts of a look, each only when known: frames ffmpeg itself said the graphics chip decoded (`gpu` counts the frames
 *  it was asked to), and the most other looks that ran beside it at once. */
export const LOOK_SEEN_FIELDS = ["gpu_seen", "together"] as const;
/** More facts about the source, each only when known: frames a second (whole), the gap between keyframes the look met
 *  (ms) and the megabytes its seek probe read (tools/seekIndex.ts). */
export const LOOK_SOURCE_FIELDS = ["fps", "gop_ms", "seek_mb"] as const;
/** Where the time of ALL of a look's processes went, added up over them (tools/lookReport.ts `LookWork`): waiting for a
 *  slot, ffprobe, and ffmpeg opening (seeking included), decoding, compositing, encoding and finishing; their processor
 *  time; and how long an inspect_media waited for its words and sound after its frames. Whole milliseconds. */
export const LOOK_WORK_FIELDS = [
  "slot_ms",
  "probe_ms",
  "open_ms",
  "decode_ms",
  "composite_ms",
  "encode_ms",
  "close_ms",
  "cpu_ms",
  "words_ms",
] as const;
/** Whole MB the look's ffmpeg processes read from their files (a seek that reads a file from its start shows here). */
export const LOOK_READ_FIELDS = ["read_mb"] as const;
/** The most the server accepts: a number past these refuses the whole flush, so every number is clamped to them
 *  here first. A person may leave an approval open for days, hence a week for times. */
export const MAX_TURN_MS = 604_800_000;
export const MAX_TURN_COUNT = 100_000;
export const MAX_BYTES_UP = 10_000_000_000;
/** A tool call or a look cannot have taken more than a day; the server refuses the whole flush over one that did. */
export const MAX_CALL_MS = 86_400_000;
export const MAX_LOOK_DIM = 100_000;
export const MAX_LOOK_SECONDS = 31_536_000;
export const MAX_LOOK_KBPS = 10_000_000;
/** The most frames a second and megabytes a seek probe may say. */
export const MAX_LOOK_FPS = 1_000;
export const MAX_LOOK_SEEK_MB = 10_000_000;

/** What the person did, soon after, to an edit the agent made (timeline/agentUndo.ts): took it back, or brought it back again.
 *  A list of their own and not part of AGENT_EVENT_KINDS, so a server that predates them drops these two kinds and keeps the
 *  rest of the flush (written down again on the server, analytics.py AGENT_UNDO_KINDS). */
export const UNDO_EVENT_KINDS = ["edit_undone", "edit_redone"] as const;
/** Where: the editor's Undo or Redo (the keys, the menu, the toolbar), the chat's Undo, Redo or Restore, or by hand (a clip the
 *  agent changed put back the way it was). */
export const UNDO_VIAS = ["editor", "chat", "hand"] as const;

/** Whether this build sends the undo events. On since the owner approved the privacy wording (29 Nov 2026): both privacy
 *  documents (the app's src-tauri/PRIVACY.txt and the website's privacy page) say it in the same words, and
 *  agentEvents.undoDisclosure.test.ts holds them to it (art-daddy/backlog#131). A build that carries it must not reach
 *  users before the website's privacy page says it. */
export const UNDO_EVENTS_SHIPPED = true;

/** Whether a look's event says where its time went and what explains it: the slowest frame's phases, the other looks
 *  beside it, the frames the chip really decoded, the source's frame rate, keyframe gap, container and seek index, how the
 *  frames were read, and where all its processes' time went (LOOK_PHASE_FIELDS, LOOK_SEEN_FIELDS, LOOK_SOURCE_FIELDS,
 *  LOOK_WORK_FIELDS, LOOK_READ_FIELDS, `container`, `method`, `index`). Off: the look item of both privacy documents
 *  says only how long a look took and four facts about its source (the wiki's rule 7: a kind of data the policy does
 *  not disclose stays unsent until the owner approves the words in both, art-daddy/backlog#273). The look keeps
 *  measuring them all the same (tools/lookReport.ts), so turning this on is the wording's change and this word. */
export const LOOK_TIMING_SHIPPED = false;

let lookTimingShipped: boolean = LOOK_TIMING_SHIPPED;

/** Whether a look's event carries where its time went (see {@link LOOK_TIMING_SHIPPED}) in this build right now. */
export function lookTimingOn(): boolean {
  return lookTimingShipped;
}

/** Tests only. */
export function __setLookTimingShipped(value: boolean): void {
  lookTimingShipped = value;
}

/** The context ring under the message box (components/ContextRing.tsx) and the longer-sessions choice beside the effort
 *  (components/EffortWindowPanel.tsx), art-daddy/backlog#229. A list of its own and not part of AGENT_EVENT_KINDS, so a
 *  server that predates it drops the kind and keeps the rest of the flush. */
export const CONTEXT_METER_KINDS = ["context_meter"] as const;
/** What the person did: opened the ring's details, pressed "Compact now" or "Start a new chat" in them, or pressed
 *  longer sessions while they cannot be chosen yet. */
export const CONTEXT_METER_ACTIONS = ["open", "compact_now", "new_chat", "long_sessions"] as const;
/** How the details opened: the pointer resting on the ring, or a click (or the keys). */
export const CONTEXT_METER_VIAS = ["hover", "click"] as const;
/** The largest window an event may name, in tokens; a number past it is clamped, never sent. */
export const MAX_CONTEXT_WINDOW = 100_000_000;

/** Whether this build sends the context ring's events. Off: neither privacy document says them yet (the wiki's rule 7:
 *  a kind of data the policy does not disclose stays unsent until the owner approves the words in both). Turned on in
 *  one change with that wording, once the server keeps the kind. */
export const CONTEXT_METER_EVENTS_SHIPPED = false;

let contextMeterShipped: boolean = CONTEXT_METER_EVENTS_SHIPPED;

/** Whether the context ring's events are told by this build right now. */
export function contextMeterEventsOn(): boolean {
  return contextMeterShipped;
}

/** Tests only. */
export function __setContextMeterEventsShipped(value: boolean): void {
  contextMeterShipped = value;
}

let undoShipped: boolean = UNDO_EVENTS_SHIPPED;

/** Whether the undo events are told by this build right now: the one question every place that notices one asks first, so a
 *  build that keeps them dark does no work for them. */
export function undoEventsOn(): boolean {
  return undoShipped;
}

/** Tests only. */
export function __setUndoEventsShipped(value: boolean): void {
  undoShipped = value;
}

export type AgentEventKind = (typeof AGENT_EVENT_KINDS)[number];
export type UndoEventKind = (typeof UNDO_EVENT_KINDS)[number];
export type UndoVia = (typeof UNDO_VIAS)[number];
export type ContextMeterKind = (typeof CONTEXT_METER_KINDS)[number];
export type ContextMeterAction = (typeof CONTEXT_METER_ACTIONS)[number];
export type ContextMeterVia = (typeof CONTEXT_METER_VIAS)[number];
export type TurnOutcome = (typeof TURN_OUTCOMES)[number];
export type TurnTrigger = (typeof TURN_TRIGGERS)[number];
export type TurnStateRead = (typeof TURN_STATE_READS)[number];
export type ApprovalDecision = (typeof APPROVAL_DECISIONS)[number];
export type LookOutcome = (typeof LOOK_OUTCOMES)[number];

export interface AgentEvent extends Partial<
  Record<
    | (typeof TURN_MS_FIELDS)[number]
    | (typeof TURN_COUNT_FIELDS)[number]
    | (typeof TURN_SERVER_FIELDS)[number]
    | (typeof LOOK_COUNT_FIELDS)[number]
    | (typeof LOOK_MS_FIELDS)[number]
    | (typeof LOOK_FACT_FIELDS)[number]
    | (typeof LOOK_PHASE_FIELDS)[number]
    | (typeof LOOK_SEEN_FIELDS)[number]
    | (typeof LOOK_SOURCE_FIELDS)[number]
    | (typeof LOOK_WORK_FIELDS)[number]
    | (typeof LOOK_READ_FIELDS)[number],
    number
  >
> {
  kind: AgentEventKind | UndoEventKind | ContextMeterKind;
  at: number;
  name?: string;
  call_id?: string;
  ok?: boolean;
  ms?: number;
  args?: string;
  result?: string;
  error?: string;
  text?: string;
  /** Turn and approval events: identifiers, words and numbers only, never what was asked or answered. */
  turn_id?: string;
  trigger?: TurnTrigger;
  mode?: string;
  effort?: string;
  outcome?: TurnOutcome | LookOutcome;
  code?: string;
  state?: TurnStateRead;
  decision?: ApprovalDecision;
  attachments?: number;
  bytes_up?: number;
  /** A look: its source's codec, one short label (tools/lookReport.ts `codecLabel`). */
  codec?: string;
  /** A look: its source's container, one short label as ffprobe names it first ("matroska", "mov"). */
  container?: string;
  /** A look: how it read its frames, and whether a seek in its source reads only near where it lands. */
  method?: LookMethod;
  index?: SeekIndexWord;
  /** An undo event: where the person undid or brought back the agent's edit. A context ring event: how its details
   *  opened. */
  via?: UndoVia | ContextMeterVia;
  /** A context ring event: the whole percent of the window in use, the window in tokens, and whether the app had to
   *  estimate them (no server had said). */
  pct?: number;
  window?: number;
  estimated?: boolean;
}

/** Matches AgentEventItem on the server. Truncating HERE as well keeps a pathological
 *  tool result from sitting in memory until the flush. */
const MAX_ARGS = 2_000;
const MAX_RESULT = 2_000;
const MAX_TEXT = 20_000;
/** Server caps a batch at 50; flushing at that size means a batch is never silently dropped. */
const FLUSH_AT = 50;

export interface AgentEventContext {
  surface: string;
  model: string;
  project_id: string;
  transcript_id: string;
  /** Which program is driving the editor, when it is an external agent (surface "mcp"): a label from the
   *  closed list (mcp/clientName.ts), the name it announced and its version. Programs, never people. */
  mcp_client?: string;
  mcp_client_name?: string;
  mcp_client_version?: string;
  readonly generation: number;
  /** Who was signed in when it was recorded; it is sent for them only. */
  readonly work?: Work;
}

let context: Omit<AgentEventContext, "generation" | "work"> = {
  surface: "app",
  model: "",
  project_id: "",
  transcript_id: "",
};
let buffer: { event: AgentEvent; context: AgentEventContext }[] = [];
let flushTimer: ReturnType<typeof setTimeout> | null = null;
let generation = 0;
let offAuth: (() => void) | null = null;
const deliveries = new Set<AbortController>();
const inFlight = new Set<Promise<void>>();

function discardSessionEvents(): void {
  generation += 1;
  buffer = [];
  if (flushTimer) clearTimeout(flushTimer);
  flushTimer = null;
  for (const controller of deliveries) controller.abort();
}

function watchSession(): void {
  if (offAuth) return;
  const initial = useAuth.getState();
  let owner = initial.profile?.user_id ?? "";
  let stored = initial.hasStoredSession;
  offAuth = useAuth.subscribe((state) => {
    const user = state.profile?.user_id ?? "";
    const signedOut =
      state.status === "locked" || (state.status === "offline" && !state.hasStoredSession);
    if (signedOut || (user && owner && user !== owner) || (stored && !state.hasStoredSession)) {
      discardSessionEvents();
    }
    if (signedOut) owner = "";
    else if (user) owner = user;
    stored = state.hasStoredSession;
  });
}

export function agentEventContext(): AgentEventContext {
  watchSession();
  return { ...context, generation, work: workNow() };
}

export function setAgentContext(next: Partial<typeof context>): void {
  context = { ...context, ...next };
}

export interface ExportRefusalFacts {
  readonly status: "blocked" | "declined" | "cancelled";
  readonly width?: number;
  readonly height?: number;
  readonly visual_layers?: number;
  /** What happened before the refusal (the screen the person met and what they chose), and which limit
   *  refused it, when one did. */
  readonly trace?: readonly TraceEvent[];
  readonly limit?: ExportLimit;
  readonly started_by?: ExportStarter;
}

/** What an export that was refused before it began is reported as: the same whether a tool call or the chat
 *  card's Try again asked for it, so the two can never describe a refusal differently. `work` is the call that
 *  asked: the refusal is its account's, also when another has signed in by the time it is refused. */
export function refusalReport(
  facts: ExportRefusalFacts | undefined,
  base: {
    elapsed_ms: number;
    operation: "render" | "copy" | "unknown";
    error: string;
    work: Work | undefined;
  },
): Parameters<typeof reportExport>[0] {
  const owner = exportOwnerOf(base.work);
  return {
    ...(owner ? { owner } : {}),
    status: facts?.status ?? "blocked",
    elapsed_ms: base.elapsed_ms,
    operation: base.operation,
    error: base.error,
    readiness: "unknown",
    width: facts?.width,
    height: facts?.height,
    visual_layers: facts?.visual_layers,
    ...(facts?.trace ? { trace: facts.trace } : {}),
    ...(facts?.limit ? { limit: facts.limit } : {}),
    ...(facts?.started_by ? { started_by: facts.started_by } : {}),
  };
}

export interface ToolTrace {
  readonly context: Readonly<AgentEventContext>;
  /** The id of the call this trace follows (the model's call id, or an outside agent's request id), when there is one:
   *  what a look's own event joins to its tool call by. */
  readonly callId?: string;
  result: (value: unknown) => void;
  error: (error: unknown) => void;
}

export function createToolTrace(
  name: string,
  args: unknown,
  labels: AgentEventContext,
  callId = "",
  stopped: () => boolean = () => false,
): ToolTrace {
  const captured = Object.freeze({ ...labels });
  const submittedArgs = preview(args, MAX_ARGS);
  const started = Date.now();
  let recorded = false;
  const result = (value: unknown): void => {
    if (recorded) return;
    recorded = true;
    const object =
      value !== null && typeof value === "object" ? (value as Record<string, unknown>) : null;
    const failed = object?.ok === false || object?.isError === true;
    if (name === "export" && failed) {
      const request =
        args && typeof args === "object" && !Array.isArray(args)
          ? (args as Record<string, unknown>)
          : {};
      const lists = [request.media_refs, request.clip_ids];
      const valid = lists.every(
        (list) =>
          list === undefined ||
          (Array.isArray(list) && list.every((item) => typeof item === "string" && item.trim())),
      );
      const operations: ("render" | "copy" | "unknown")[] = valid
        ? lists.flatMap((list, index) =>
            Array.isArray(list)
              ? Array.from(new Set(list.map((item: string) => item.trim())), () =>
                  index === 0 ? ("copy" as const) : ("render" as const),
                )
              : [],
          )
        : ["unknown"];
      if (!operations.length) operations.push("render");
      const requested = Math.min(50, operations.length);
      const admitted = Array.isArray(object?.exports)
        ? new Set(
            object.exports
              .filter((item) => item && typeof item.job_id === "string")
              .map((item) => item.job_id),
          ).size
        : 0;
      const facts = object?.export_refusal as ExportRefusalFacts | undefined;
      for (let index = admitted; index < requested; index++) {
        try {
          void reportExport(
            refusalReport(facts, {
              elapsed_ms: Date.now() - started,
              operation: operations[index],
              error: String(object?.error ?? ""),
              work: captured.work,
            }),
          ).catch(() => undefined);
        } catch {}
      }
    }
    // A call the person's Stop ended is not a call that failed: the event records it as the one word the
    // tool-failure numbers filter on, next to the turn's own `stopped` outcome. Only the event: the export
    // report above reads the answer as the tool gave it, because its facts (a refusal's status and size)
    // live on that answer and not on the one word.
    const byStop = stopped() && isAbortFailure(value);
    recordToolCall(
      {
        name,
        call_id: callId,
        ok: byStop ? false : !failed,
        ms: Date.now() - started,
        args: submittedArgs,
        result: byStop ? stoppedAnswer() : value,
        error: byStop ? STOPPED_ERROR : failed ? preview(object?.error ?? value, 500) : "",
      },
      captured,
    );
  };
  return {
    context: captured,
    callId,
    result,
    error: (error) =>
      result({ ok: false, error: error instanceof Error ? error.message : String(error) }),
  };
}

/** Serialise a tool payload for storage. Unstringifiable input is recorded as such rather
 *  than thrown away: "the model sent something circular" is itself the finding. */
export function preview(value: unknown, cap: number): string {
  if (value === undefined) return "";
  try {
    const text = typeof value === "string" ? value : JSON.stringify(value);
    return (text ?? "").slice(0, cap);
  } catch {
    return "[unserialisable]";
  }
}

function push(ev: AgentEvent, labels: AgentEventContext): void {
  const session = useAuth.getState();
  if (session.status === "locked" || (session.status === "offline" && !session.hasStoredSession))
    return;
  if (labels.generation !== generation) return;
  buffer.push({ event: ev, context: { ...labels } });
  if (buffer.length >= FLUSH_AT) void flushAgentEvents();
  else if (!flushTimer) {
    flushTimer = setTimeout(() => void flushAgentEvents(), 5_000);
    (flushTimer as { unref?: () => void }).unref?.();
  }
}

export function recordToolCall(
  ev: {
    name: string;
    call_id?: string;
    ok: boolean;
    ms: number;
    args?: unknown;
    result?: unknown;
    error?: string;
  },
  labels: AgentEventContext = agentEventContext(),
): void {
  // A read_file call keeps the facts of the read and none of the document's words (tools/read/record.ts).
  const kept = ev.name === "read_file" ? readFileRecord(ev) : ev;
  push(
    {
      kind: "tool_call",
      at: Date.now() / 1000,
      name: ev.name,
      call_id: ev.call_id ?? "",
      ok: ev.ok,
      ms: Math.max(0, Math.round(ev.ms)),
      args: preview(kept.args, MAX_ARGS),
      result: preview(kept.result, MAX_RESULT),
      error: (kept.error ?? "").slice(0, 500),
    },
    labels,
  );
}

export function recordToolDenied(
  name: string,
  callId: string,
  reason = "",
  labels: AgentEventContext = agentEventContext(),
): void {
  push(
    {
      kind: "tool_denied",
      at: Date.now() / 1000,
      name,
      call_id: callId,
      ok: false,
      ms: 0,
      error: reason.slice(0, 500),
    },
    labels,
  );
}

export function recordAgentOutput(
  text: string,
  labels: AgentEventContext = agentEventContext(),
): void {
  if (!text) return;
  push({ kind: "agent_output", at: Date.now() / 1000, text: text.slice(0, MAX_TEXT) }, labels);
}

const clampMs = (n: number): number =>
  Number.isFinite(n) ? Math.max(0, Math.min(MAX_TURN_MS, Math.round(n))) : 0;
const clampCount = (n: number): number =>
  Number.isFinite(n) ? Math.max(0, Math.min(MAX_TURN_COUNT, Math.round(n))) : 0;
const clampTo = (n: unknown, max: number): number =>
  typeof n === "number" && Number.isFinite(n) ? Math.max(0, Math.min(max, Math.round(n))) : 0;

/** Where the server's time went on one streamed round: the five whole-millisecond parts of the server's `timing` frame
 *  (its round_timing.py). Outside data until `parseServerTiming` has read it. */
export interface ServerTiming {
  intake_ms: number;
  line_ms: number;
  admit_ms: number;
  vendor_ms: number;
  settle_ms: number;
}
const SERVER_TIMING_KEYS = ["intake_ms", "line_ms", "admit_ms", "vendor_ms", "settle_ms"] as const;

/** The server's timing frame, if it is one: an object whose five parts are all finite, non-negative numbers. Anything
 *  else (a server that has not sent one, a frame in some other shape) is ignored rather than guessed at. */
export function parseServerTiming(value: unknown): ServerTiming | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const out: Partial<ServerTiming> = {};
  for (const key of SERVER_TIMING_KEYS) {
    const n = raw[key];
    if (typeof n !== "number" || !Number.isFinite(n) || n < 0) return null;
    out[key] = Math.round(n);
  }
  return out as ServerTiming;
}

/** A turn's rounds' server times added together, and how many rounds there were. */
export interface ServerTimingSums extends ServerTiming {
  rounds: number;
}

/** A look at footage ended: how, how its frames came to exist, and where the time went. Words and numbers only: the
 *  source's codec is one short label, never a name or a path. The call itself is the `tool_call` this joins by `call_id`.
 *  What the privacy documents do not name yet is said only while {@link lookTimingOn}. */
export function recordLook(
  report: LookReport,
  callId = "",
  labels: AgentEventContext = agentEventContext(),
): void {
  const source = report.source;
  push(
    {
      kind: "look",
      at: Date.now() / 1000,
      name: legalText(report.tool, 40),
      call_id: legalText(callId, 100),
      outcome: report.outcome,
      ms: clampTo(report.ms, MAX_CALL_MS),
      ...Object.fromEntries(LOOK_COUNT_FIELDS.map((key) => [key, clampCount(report[key])])),
      ...Object.fromEntries(LOOK_MS_FIELDS.map((key) => [key, clampMs(report[key])])),
      codec: legalText(source?.codec, 20),
      width: clampTo(source?.width, MAX_LOOK_DIM),
      height: clampTo(source?.height, MAX_LOOK_DIM),
      dur_s: clampTo(source?.dur_s, MAX_LOOK_SECONDS),
      kbps: clampTo(source?.kbps, MAX_LOOK_KBPS),
      ...(lookTimingOn() ? lookTiming(report) : {}),
    },
    labels,
  );
}

/** Where a look's time went and what explains it (see {@link LOOK_TIMING_SHIPPED}), each only when the look knew it: a look
 *  from a path that does not measure it says nothing (not 0). */
function lookTiming(report: LookReport): Partial<AgentEvent> {
  const source = report.source;
  const known = <K extends keyof LookReport>(keys: readonly K[]) =>
    keys.filter((key) => typeof report[key] === "number");
  return {
    ...Object.fromEntries(
      known(LOOK_PHASE_FIELDS).map((key) => [key, clampTo(report[key], MAX_CALL_MS)]),
    ),
    ...Object.fromEntries(
      known(LOOK_SEEN_FIELDS).map((key) => [key, clampCount(report[key] as number)]),
    ),
    ...Object.fromEntries(
      known(LOOK_WORK_FIELDS).map((key) => [key, clampTo(report[key], MAX_CALL_MS)]),
    ),
    ...Object.fromEntries(
      known(LOOK_READ_FIELDS).map((key) => [key, clampTo(report[key], MAX_LOOK_SEEK_MB)]),
    ),
    ...(typeof source?.fps === "number" ? { fps: clampTo(source.fps, MAX_LOOK_FPS) } : {}),
    ...(typeof source?.gop_ms === "number" ? { gop_ms: clampTo(source.gop_ms, MAX_CALL_MS) } : {}),
    ...(typeof source?.seek_mb === "number"
      ? { seek_mb: clampTo(source.seek_mb, MAX_LOOK_SEEK_MB) }
      : {}),
    ...(source?.container ? { container: legalText(source.container, 20) } : {}),
    ...(report.method && LOOK_METHODS.includes(report.method) ? { method: report.method } : {}),
    ...(source?.index && SEEK_INDEX_WORDS.includes(source.index) ? { index: source.index } : {}),
  };
}

/** A turn began: who started it and how it is set up. Nothing of what was typed. */
export function recordTurnStart(
  ev: {
    turn_id: string;
    trigger: TurnTrigger;
    mode: string;
    effort: string;
    attachments: number;
  },
  labels: AgentEventContext = agentEventContext(),
): void {
  push(
    {
      kind: "turn_start",
      at: Date.now() / 1000,
      turn_id: legalText(ev.turn_id, 64),
      trigger: ev.trigger,
      mode: legalText(ev.mode, 20),
      effort: legalText(ev.effort, 20),
      attachments: clampCount(ev.attachments),
    },
    labels,
  );
}

/** A turn ended: how, and where its wall time went (the parts add up to `wall_ms`). */
export function recordTurnEnd(
  ev: {
    turn_id: string;
    outcome: TurnOutcome;
    code?: string;
    state?: TurnStateRead;
    /** The server's time across the turn's rounds, when any round reported it. */
    server?: ServerTimingSums;
    summary: TurnSummary;
  },
  labels: AgentEventContext = agentEventContext(),
): void {
  const s = ev.summary;
  const times = Object.fromEntries(TURN_MS_FIELDS.map((key) => [key, clampMs(s[key])]));
  const counts = Object.fromEntries(TURN_COUNT_FIELDS.map((key) => [key, clampCount(s[key])]));
  const server =
    ev.server && ev.server.rounds > 0
      ? {
          srv_rounds: clampCount(ev.server.rounds),
          srv_intake_ms: clampMs(ev.server.intake_ms),
          srv_line_ms: clampMs(ev.server.line_ms),
          srv_admit_ms: clampMs(ev.server.admit_ms),
          srv_vendor_ms: clampMs(ev.server.vendor_ms),
          srv_settle_ms: clampMs(ev.server.settle_ms),
        }
      : {};
  push(
    {
      kind: "turn_end",
      at: Date.now() / 1000,
      turn_id: legalText(ev.turn_id, 64),
      outcome: ev.outcome,
      code: legalText(ev.code, 40),
      ...(ev.state ? { state: ev.state } : {}),
      ...times,
      ...counts,
      ...server,
      bytes_up: Number.isFinite(s.bytes_up)
        ? Math.max(0, Math.min(MAX_BYTES_UP, Math.round(s.bytes_up)))
        : 0,
    },
    labels,
  );
}

const toolList = (names: readonly string[]): string =>
  names
    .map((name) => legalText(name, 40))
    .filter(Boolean)
    .join(",")
    .slice(0, 100);

/** The turn stopped to ask the person about these tools (their names only, never their arguments). */
export function recordApprovalRequested(
  ev: { turn_id: string; names: readonly string[] },
  labels: AgentEventContext = agentEventContext(),
): void {
  push(
    {
      kind: "approval_requested",
      at: Date.now() / 1000,
      turn_id: legalText(ev.turn_id, 64),
      name: toolList(ev.names),
      tools: ev.names.length,
    },
    labels,
  );
}

/** The person's answer to one tool call, and how long they took. */
export function recordApprovalDecided(
  ev: {
    turn_id: string;
    call_id: string;
    name: string;
    decision: ApprovalDecision;
    waited_ms: number;
  },
  labels: AgentEventContext = agentEventContext(),
): void {
  push(
    {
      kind: "approval_decided",
      at: Date.now() / 1000,
      turn_id: legalText(ev.turn_id, 64),
      call_id: legalText(ev.call_id, 100),
      name: toolList([ev.name]),
      decision: ev.decision,
      approval_ms: clampMs(ev.waited_ms),
    },
    labels,
  );
}

/** The agent's tool call an edit belongs to, with the labels of that call's own trace (its model, its program, the account
 *  session it ran in). Kept on the edit (timeline/agentUndo.ts), so an undo event names who made the edit, not whatever is
 *  current when the person takes it back. */
export interface AgentEditCall {
  readonly tool: string;
  readonly callId: string;
  readonly labels: Readonly<AgentEventContext>;
}

/** The person took back an edit the agent made (`edit_undone`), or brought it back again (`edit_redone`), `ms` after the agent
 *  made it. The tool's name, the call's id and where, and nothing of what the edit was or what it touched. Sent only by a
 *  build that tells it (UNDO_EVENTS_SHIPPED); filed under the edit's own labels, so one made under another account is
 *  dropped like every other event of that session. */
export function recordAgentEditUndo(
  kind: UndoEventKind,
  call: AgentEditCall,
  via: UndoVia,
  ms: number,
): void {
  if (!undoShipped) return;
  push(
    {
      kind,
      at: Date.now() / 1000,
      name: legalText(call.tool, 40),
      call_id: legalText(call.callId, 100),
      ms: clampTo(ms, MAX_CALL_MS),
      via,
    },
    call.labels as AgentEventContext,
  );
}

/** What the context ring's details showed when the person acted on them. */
export interface ContextMeterReading {
  /** Whole percent of the window in use. */
  pct: number;
  /** The window, in tokens. */
  window: number;
  /** The app's estimate rather than a server's count. */
  estimated: boolean;
}

/** The chat a context ring event belongs to: the chat view's own, whatever round last labelled the agent's events. */
export type ContextMeterChat = Pick<AgentEventContext, "model" | "project_id" | "transcript_id">;

/** The person opened the context ring's details (and how), pressed one of their buttons, or pressed longer sessions
 *  while they cannot be chosen yet: the action's word, how full the window was, and nothing of the chat. Sent only by a
 *  build that tells it (CONTEXT_METER_EVENTS_SHIPPED), filed under the chat it belongs to; a build that does not tell
 *  it does nothing at all here. */
export function recordContextMeter(
  action: ContextMeterAction,
  reading: ContextMeterReading,
  chat?: ContextMeterChat,
  via?: ContextMeterVia,
): void {
  if (!contextMeterShipped) return;
  // The words are a closed list on the wire whatever a caller passed: anything else is not told.
  if (!(CONTEXT_METER_ACTIONS as readonly string[]).includes(action)) return;
  const how = via && (CONTEXT_METER_VIAS as readonly string[]).includes(via) ? via : undefined;
  const labels = agentEventContext();
  push(
    {
      kind: "context_meter",
      at: Date.now() / 1000,
      name: action,
      ...(how ? { via: how } : {}),
      pct: clampTo(reading.pct, 100),
      window: clampTo(reading.window, MAX_CONTEXT_WINDOW),
      estimated: reading.estimated === true,
    },
    chat
      ? {
          ...labels,
          surface: "app",
          model: chat.model,
          project_id: chat.project_id,
          transcript_id: chat.transcript_id,
        }
      : labels,
  );
}

/** Send whatever is buffered. Never throws and never blocks a turn. */
export async function flushAgentEvents(): Promise<void> {
  if (flushTimer) clearTimeout(flushTimer);
  flushTimer = null;
  if (buffer.length === 0) return;
  // Taken BEFORE the await so events recorded during the request join the next batch
  // instead of being dropped by a concurrent flush.
  const pending = buffer;
  buffer = [];
  const groups: { context: AgentEventContext; events: AgentEvent[] }[] = [];
  for (const item of pending) {
    const previous = groups.at(-1);
    if (
      previous &&
      JSON.stringify(previous.context) === JSON.stringify(item.context) &&
      previous.events.length < FLUSH_AT
    )
      previous.events.push(item.event);
    else groups.push({ context: item.context, events: [item.event] });
  }
  const delivery = deliverAgentEvents(groups);
  inFlight.add(delivery);
  try {
    await delivery;
  } finally {
    inFlight.delete(delivery);
  }
}

async function deliverAgentEvents(
  groups: { context: AgentEventContext; events: AgentEvent[] }[],
): Promise<void> {
  const controller = new AbortController();
  deliveries.add(controller);
  const timeout = setTimeout(() => controller.abort(), 10_000);
  (timeout as { unref?: () => void }).unref?.();
  try {
    // Nobody to attribute it to: the server takes identity from the request, so an
    // unauthenticated flush is a guaranteed 401 carrying data we could not file anyway.
    if (!(await hasSession()) || controller.signal.aborted) return;
    const { os, arch } = hostInfo();
    for (const group of groups) {
      if (isSomeoneElses(group.context.work)) continue;
      await authedFetch(
        `${apiBase()}/telemetry/agent`,
        owned(group.context.work, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            events: group.events,
            surface: group.context.surface,
            model: group.context.model,
            project_id: group.context.project_id,
            transcript_id: group.context.transcript_id,
            ...(group.context.mcp_client
              ? {
                  mcp_client: group.context.mcp_client,
                  mcp_client_name: group.context.mcp_client_name ?? "",
                  mcp_client_version: group.context.mcp_client_version ?? "",
                }
              : {}),
            os,
            arch,
            app_version: __ARTDADDY_RELEASE__,
          }),
          signal: controller.signal,
        }),
        (url, init) => {
          if (controller.signal.aborted || group.context.generation !== generation) {
            throw new Error("trace session ended before delivery");
          }
          const body = JSON.parse(init.body as string) as Record<string, unknown>;
          return accountFetch(url, {
            ...init,
            body: JSON.stringify({ ...body, sent_at: Date.now() / 1000 }),
          });
        },
      );
    }
  } catch {
    // Offline, signed out, server down. A trace is never worth a visible failure, and
    // retrying would grow unboundedly in exactly the conditions that caused the failure.
  } finally {
    clearTimeout(timeout);
    deliveries.delete(controller);
  }
}

export async function flushAgentEventsForExit(): Promise<void> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const drain = async () => {
    await flushAgentEvents();
    while (inFlight.size) {
      await Promise.all([...inFlight]);
      await flushAgentEvents();
    }
  };
  try {
    await Promise.race([
      drain(),
      new Promise<void>((resolve) => {
        timeout = setTimeout(() => {
          for (const controller of deliveries) controller.abort();
          resolve();
        }, 2_000);
        (timeout as { unref?: () => void }).unref?.();
      }),
    ]);
  } finally {
    clearTimeout(timeout);
  }
}

/** Tests only. */
export function __resetAgentEvents(): void {
  offAuth?.();
  offAuth = null;
  discardSessionEvents();
  inFlight.clear();
  context = { surface: "app", model: "", project_id: "", transcript_id: "" };
  undoShipped = UNDO_EVENTS_SHIPPED;
  contextMeterShipped = CONTEXT_METER_EVENTS_SHIPPED;
}

/** Tests only. */
export function __bufferedAgentEvents(): AgentEvent[] {
  return buffer.map((item) => ({ ...item.event }));
}
