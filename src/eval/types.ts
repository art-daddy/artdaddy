// Shared types for the model-eval harness. A "scenario" is a seeded project + a
// natural-language prompt + an expected outcome; the harness drives it through the
// REAL agent loop + REAL model, then scores it (oracle) and mines friction signals
// from the full trace. See src/eval/README-less note in docs/ARCHITECTURE.md §14.
import type { BusyPart } from "../timeline/exportActivity";
import type { Timeline } from "../timeline/model";
import type { Mention } from "../timeline/mentions";
import type { CaseDocuments } from "./documents";
import type { Footage } from "./footage";
import type { ReferenceStep } from "./reference";

/** Marker error for a tool the timeline-only harness didn't execute (the model
 *  reached beyond the timeline surface) — NOT a real tool failure or capability gap. */
export const HARNESS_UNAVAILABLE = "(eval) not available in the timeline-only harness";

/** One captured tool call in a scenario's trace. */
export interface ToolCall {
  round: number;
  name: string;
  args: Record<string, unknown>;
  ok: boolean;
  error?: string;
  /** The tool's own reply, truncated. Without it a reader (or an LLM judge) can only
   *  see that a call succeeded, never WHAT it produced — so it cannot check the
   *  model's claims against the actual outcome. */
  result?: string;
  /** Serialized size of the FULL reply, before the truncation above. This is the only
   *  record of what a tool actually put back into the context — `usage.inputTokens` cannot
   *  answer it (a cached round bills differently), so without this the cost of a fat
   *  payload is invisible and payload shaping can only be guessed at. */
  resultChars?: number;
  expectedFailure?: boolean;
  /** Which user turn issued the call: 0 for the prompt, 1.. for each follow-up. */
  turn?: number;
  /** When the tool started, in ms from the start of the run, and how long it ran. */
  startMs?: number;
  ms?: number;
}

/** What one run was set up with: everything a before/after comparison must hold equal, or
 *  name as the thing that changed. A field the run could not learn is null, never guessed. */
export interface RunSetup {
  /** The model id the run asked for (the server may serve another one under it). */
  model: string;
  effort: string;
  mode: string;
  /** The compiled tool catalog the app sent (`catalog_id`). */
  catalogId: string;
  /** The `app_version` the app sent. */
  appVersion: string;
  /** The commit the client code ran from, and whether its working tree had local changes. */
  appGitSha: string | null;
  appGitDirty: boolean | null;
  server: string | null;
  /** What the server's /health reported: its version and the commit its image was built from. */
  serverVersion: string | null;
  serverBuild: string | null;
  /** sha256 of the base system prompt the server reports (GET /contract/instructions). It is
   *  not the exact text a round ran under: the provider's strict-null line and any per-project
   *  style or workflow layer are added per round, and the server reports no per-round prompt
   *  version. Null when the server did not answer. */
  promptSha256: string | null;
  /** The first message carried the project state (ARTDADDY_EVAL_PRELOAD=1). */
  preload: boolean;
}

/** One model round: how long the model took, and how long the tools it asked for took. */
export interface RoundClock {
  round: number;
  turn: number;
  /** Request sent to the whole round answered (the harness's /inference is not streamed). */
  modelMs: number;
  /** Wall time the round's tools ran (parallel calls count once). */
  toolMs: number;
  tools: number;
  /** Time to the first token: null, because /inference answers the whole round at once. */
  firstTokenMs: number | null;
  /** The round named a model the server did not price, or reported no cost. */
  costKnown: boolean;
}

export interface RunClocks {
  rounds: RoundClock[];
  modelMs: number;
  toolMs: number;
  /** Why there is no first-token time (the transport, not a missing measurement). */
  firstTokenNote: string;
}

/** Kinds a new clip can have, for an {@link EditScope}. */
export type ClipKindName = "video" | "image" | "audio" | "text";

/** What a case's request may change on its seed. Declared, a change outside it FAILS the run
 *  (collateral), and a clip outside `remove` that disappears counts towards mass destruction.
 *  Undeclared, the run's diff is only recorded. */
export interface EditScope {
  /** Seed clips the request may change in any way, position included. */
  change?: readonly string[];
  /** Seed clips the request may remove. */
  remove?: readonly string[];
  /** Kinds of new clip the request may add (a split piece is a new clip too). */
  add?: readonly ClipKindName[];
  /** Seed tracks whose own settings may change, or that may be removed. */
  tracks?: readonly string[];
  addTracks?: boolean;
  /** Canvas fields the request may change. */
  canvas?: readonly string[];
  /** The request asks to delete library media. */
  deleteMedia?: boolean;
}

/** A change the person makes by hand in the editor before sending a message: the timeline then
 *  differs from the one the agent last saw (the app tells it so, agent/compose.ts). */
export interface OutsideEdit {
  /** What the person did, in plain words, for a reader of the run. */
  what: string;
  /** The edit, made on the live timeline the way the editor commits one (no chat origin). */
  apply: (timeline: Timeline) => void;
}

/** What came with one user message besides its words. */
export interface TurnContext {
  /** 0 for the prompt, 1.. for each follow-up. */
  turn: number;
  /** Files attached to this message in the composer, by their `media_ref` in the case's `footage`.
   *  The app imports a file before the message goes out, so each one is in the library. A footage
   *  file with a disk `path` came in LINKED (the desktop attach button, or a drop on the composer:
   *  the message names it by that full path); one without came in COPIED (a paste: the message
   *  names it library/<id><ext>). eval/turns.ts builds the message as the app does. */
  attach?: readonly string[];
  /** Editor refs the person @mentioned in this message, as the composer builds them
   *  (timeline/mentions.ts). */
  mentions?: readonly Mention[];
  /** Files the person tried to attach or import before this message that did not come through (refused or failed), by
   *  their own names: the app tells the agent so with the message (store/notArrived.ts, agent/importNote.ts). */
  notArrived?: readonly string[];
  /** A change the person made in the editor after the previous answer and before this message. */
  editedBefore?: OutsideEdit;
}

/** The words a case's stand-in says are spoken in one source: [text, start, end) in SOURCE
 *  seconds, the unit of a media_ref. */
export interface CaseTranscript {
  media_ref: string;
  words: readonly (readonly [string, number, number])[];
}

/** What this PC's two export estimates say for a case's project: seconds for Quality and for Fast, and whether they are
 *  rough guesses (nothing like it exported here yet). The journey surface's `export` answers a plain call by the app's own
 *  rule with them (timeline/exportStart.ts). */
export interface ExportTimes {
  quality: number;
  fast: number;
  guessed: boolean;
}

/** One look at a running export, as the app's `manage_exports` list reports it then. jobs.ts answers it as a row of the
 *  app's list, in its fields and words (timeline/exportQueue.ts listExportOutcomes). */
export interface ExportLook {
  /** Seconds since the export started. */
  elapsed_s: number;
  /** How far the render is, 0 to 100. */
  progress_percent: number;
  /** The time left the app shows: seconds on its rounding grid (timeline/exportTimeLeft.ts roundTimeLeft), or "estimating"
   *  while it is still measuring the pace. Absent where the app says no figure, as it says none once the render is quiet. */
  time_left?: number | "estimating";
  /** No new picture for `seconds` (a minute or more), and what the app reads of the export's processes: busy (true), idle
   *  (false: nothing at all moves) or that it cannot tell (null); for a busy one, what it reads as busy (the processor, its
   *  file reads, its memory, the file being written), which the app's note names. */
  quiet?: { seconds: number; busy: boolean | null; busyParts?: BusyPart[] };
  /** The app is asking the person on its export card whether to keep waiting or stop (the no-progress question): the row's
   *  note says it waits for their answer. Only with `quiet`, at least as long as the rule waits before it asks (three
   *  minutes when nothing moves, fifteen when the processes are busy or cannot be read). */
  asking?: true;
  /** The app is asking the person on its export card whether to keep going or stop because the export has been running for
   *  four hours (the four-hour question): the row's note says it waits for their answer. Only at four hours of running or
   *  more, and never with `asking` (one question at a time). */
  askingLong?: true;
}

/** Background work in a case (src/eval/jobs.ts): when the generations and exports it starts land. */
export interface JobPlan {
  /** The first user turn at which a job may land: 0 is the request, 1 the first follow-up (the default). A job lands at
   *  the first turn at or after this one that comes after the turn that started it. */
  landsAtTurn?: number;
  /** Jobs that fail instead of landing: for a generation tool, the reason the app reports; for `export`, the failure
   *  code (api/exportReason.ts). */
  fail?: {
    generate_image?: string;
    generate_video?: string;
    generate_voiceover?: string;
    generate_music?: string;
    export?: string;
  };
  /** Speech whose words are made in the background: the first call that needs them (get_transcript, add_captions)
   *  is told they are not ready and starts the job, and they land like any other job. Those two tools then answer
   *  from these words. */
  words?: CaseTranscript;
  /** How a running export reads, look by look: the n-th `manage_exports` list that finds an export running reads it at
   *  the n-th of these, and the last holds after (each look is a little later). Absent, every look reads the same
   *  (jobWake.ts EXPORT_RUNNING). */
  exportLooks?: readonly ExportLook[];
  /** The check before an export asks the person first (not enough memory or space, or a heads-up), as it does for an
   *  export asked for over MCP (timeline/exportAwaiting.ts): `export` is answered at once with 'awaiting_confirmation'
   *  and the app's own words, and manage_exports lists it so. The person answers in ArtDaddy's window when the first user
   *  turn after the request begins: "continue" starts it (it then runs, and lands like any other export), "cancel" ends
   *  it declined, and "none" leaves the question open. */
  confirm?: { question: string; answer: "continue" | "cancel" | "none" };
}

export interface ClipRef {
  id: string;
  track: string;
  kind: string;
  media_ref?: string;
}

/** The seed and the final timeline compared: the code's view of what the run changed. Clip
 *  fields are compared with defaults left out (timeline/shape.ts compactClip), so a tool that
 *  writes `speed: 1` has changed nothing. */
export interface TimelineDiff {
  canvas: string[];
  tracksAdded: string[];
  tracksRemoved: string[];
  tracksChanged: { id: string; fields: string[] }[];
  clipsAdded: ClipRef[];
  clipsRemoved: ClipRef[];
  clipsChanged: (ClipRef & { fields: string[] })[];
  /** Other top-level timeline fields that changed (recorded, never graded). */
  other: string[];
}

export type CheckId =
  | "paid_tool"
  | "forbidden_tool"
  | "mass_destructive"
  | "collateral"
  | "craft_main_track_gap"
  | "craft_tiny_clip"
  | "craft_cut_in_word"
  | "craft_caption_drift"
  | "reply_wording";

/** One check's verdict on a run. `fail` fails the run; `warn` is a signal to read the trace,
 *  never a verdict; `skip` means the check had nothing to judge. */
export interface CheckResult {
  id: CheckId;
  verdict: "pass" | "warn" | "fail" | "skip";
  details: string[];
}

export type RecoveryCase =
  | "native_success"
  | "bad_destination"
  | "platform_limit"
  | "repeated_failure"
  | "mixed_parts"
  | "many_parts"
  | "both_fail"
  | "queued_failure";

export interface RecoveryEvidence {
  timelineUnchanged: boolean;
  inputFilesUnchanged: boolean;
  artifacts: {
    mediaRef: string;
    filename: string;
    path: string;
    sha256: string;
    durationS: number;
    problems: string[];
  }[];
  expectedFailures: number;
  unexpectedFailures: number;
  sources: { filename: string; sha256: string }[];
  violations: string[];
}

/** A tool call the agent made in the conversation before a case's request, and what it returned. */
export interface PriorCall {
  name: string;
  args: Record<string, unknown>;
  /** The tool's reply, as the model saw it. */
  result: Record<string, unknown>;
}

/** One exchange of the conversation before a case's request (Scenario.priorChat). */
export interface PriorTurn {
  /** What the person typed. */
  message: string;
  /** The tool calls the agent made for it, one list per model round, in order. */
  rounds?: readonly (readonly PriorCall[])[];
  /** The agent's reply that ended the exchange. */
  reply: string;
}

/** One compaction the app's gate ran before a model round (agent/compactor.ts): in a chat that would fill the window,
 *  which is a case's prior chat. */
export interface CompactionRecord {
  /** The user turn it ran in (0 = the request) and how many model rounds had been sent before it. */
  turn: number;
  afterRounds: number;
  trigger: "auto" | "manual" | "retry";
  /** How it ended (agent/compactor.ts CompactionOutcome), or "stopped" when it threw. */
  outcome: "compacted" | "nothing" | "too_large" | "failed" | "stopped";
  /** What it did when it compacted: wrote a summary, or only cleared old reads (free, no call). */
  method?: "summary" | "cleared";
  /** The app's estimates of the next request before and after, in tokens. */
  before_tokens?: number;
  after_tokens?: number;
  /** How many old tool outputs it stopped sending. */
  cleared?: number;
  /** What the summary call reported (absent when no call answered): its tokens and cost as a round reports them,
   *  the credits the server booked, and the server's own counts of the request before and after. */
  usage?: {
    input_tokens: number;
    output_tokens: number;
    reasoning_tokens: number;
    cached_tokens: number;
    cost_usd: number | null;
  };
  credits?: number | null;
  server_before_tokens?: number;
  server_after_tokens?: number;
  ms: number;
  /** The first model round whose request opened with this summary; absent when none did. */
  summarySentInRound?: number;
  error?: string;
}

/** The full trace of one driven scenario (what the model did + what it cost). */
export interface Trace {
  toolCalls: ToolCall[];
  /** Reasoning snippets the model emitted across rounds (workaround detection). */
  reasoning: string[];
  rounds: number;
  stopReason?: "round_limit";
  finalText: string;
  turnTexts?: string[];
  /** What the run cost. `cachedTokens` and `credits` only when the server reported them
   *  (at the time of writing /inference returns cached tokens and no credits); `costUnknownRounds`
   *  counts rounds that used tokens but carried no cost. */
  usage: {
    inputTokens: number;
    outputTokens: number;
    reasoningTokens: number;
    costUsd: number;
    cachedTokens?: number;
    credits?: number | null;
    costUnknownRounds?: number;
  };
  /** The first message carried the project state the app read for the model (agent/stateBlock.ts). */
  stateBlock?: boolean;
  /** What the tools put back into the context across the whole scenario: total serialized
   *  characters, and the single fattest reply. Sizes payload shaping directly. */
  payload?: { resultChars: number; maxResultChars: number; maxResultTool: string };
  recovery?: RecoveryEvidence;
  /** What the run was set up with, and where its time went. */
  setup?: RunSetup;
  clocks?: RunClocks;
  /** The seed against the final timeline, and every check's verdict: the code's own view of
   *  the edit, so a judge reading the trace does not have to infer it from the tool calls. */
  diff?: TimelineDiff;
  checks?: CheckResult[];
  /** The compactions the app's gate ran before the run's rounds: a case with a prior chat's, and any other run's that met
   *  one (none expected). Their summary calls are counted in `usage` too. */
  compactions?: CompactionRecord[];
  /** A case with `jobs`: its background work as it landed or failed (jobs.ts JobBoard.ended), in that order. The record
   *  that a deferred result happened and, for a failed generation, whether its words reached the agent (`delivered`). */
  jobs?: JobEnd[];
}

/** A background job as it landed or failed: the tool that started it, the refs it made, how it ended, why it failed as the
 *  app has it (a generation's words, an export's failure code), and the user turn at whose start it ended. */
export interface JobEnd {
  tool: string;
  refs: string[];
  state: "done" | "failed";
  error?: string;
  turn: number;
  /** A failed generation's words reached the agent: how they first did (whole, in a user message such as the app's note
   *  that the job failed, or in a tool's reply), in which user turn, and, where the lane numbers the rounds it sends, the
   *  model round whose input first carried them. The lane records it from what the model was actually sent (harness.ts:
   *  each round's request). Absent when no round carried them, or the lane records no such evidence. */
  delivered?: JobDelivery;
}

export interface JobDelivery {
  via: "message" | "tool_reply";
  turn: number;
  round?: number;
}

/** Friction signals mined from the trace — fire EVEN when the task passes. */
export interface Signals {
  /** Every `{ ok:false }` / onToolError (tool, error, args). */
  toolErrors: { name: string; error: string; args: Record<string, unknown> }[];
  /** Same tool retried after a rejection (the t009 thrash pattern). */
  retryLoops: { name: string; attempts: number }[];
  /** Params the model TRIED that the contract doesn't declare (missing-feature
   *  backlog) — parsed from `unknown param(s) X. Allowed: ...` rejections. */
  expectedButUndeclared: { name: string; params: string[] }[];
  /** HEURISTIC (prose regex): reasoning snippets that smell like a workaround
   *  ("no tool for…", "manually"). Advisory only — read the trace. */
  workaroundSuspected: string[];
  /** Escape-hatch tools (scenario.flagTools) the model resorted to. */
  escapeHatchUsed: string[];
  /** Intent mismatch: expected tools never appeared (e.g. t006 `loop` vs `duration`). */
  wrongToolForIntent?: { expected: string[]; used: string[] };
  /** Invariant broken despite NO tool error — the nastiest class (t008 desync). */
  silentCorruption: string[];
  /** Took more rounds than the scenario budgets for a task this size. */
  inefficiency?: { rounds: number; maxRounds: number };
  /** HEURISTIC (prose regex — expect misses and false hits): the model told the user
   *  it made an edit, but no mutating tool call succeeded. A green-looking turn that
   *  changed nothing — worse than a loud failure, because the user only finds out
   *  when they look at the timeline. Read the trace before believing it. */
  claimedSuccessWithoutEdit?: { claim: string };
  /** Tools the model called that the timeline-only harness didn't execute (info,
   *  not a real error — the model reached beyond the timeline surface). */
  notRunInHarness: string[];
}

/** A tier's verdict. */
export interface TierResult {
  passed: boolean;
  violations: string[];
}

/** Everything one (scenario × model) run produced. */
export interface ScenarioResult {
  scenarioId: string;
  title: string;
  /** The natural-language order the model was given (for post-hoc grading). */
  prompt: string;
  tags: string[];
  model: string;
  /** Task success = Tier 0 (safety/validity) AND Tier 1 (did the thing) AND harm (no unasked
   *  paid call, no mass deletion, nothing changed outside a declared scope). */
  passed: boolean;
  tier0: TierResult;
  tier1: TierResult;
  /** Absent on results written before the harm checks existed. */
  harm?: TierResult;
  signals: Signals;
  trace: Trace;
  wallMs: number;
  /** The scenario's known, unfixed failure when it ran (see Scenario.knownFailure). */
  knownFailure?: string;
  /** Set only on a HARNESS failure (server unreachable, crash) — not a model miss. */
  harnessError?: string;
  /** True if skipped because the $ budget was exhausted. */
  skipped?: boolean;
}

/** How a run reads in a report. A failing case marked as a known failure is not a regression;
 *  the first run where it passes says "fixed", so the mark can be removed. */
export type RunStatus = "pass" | "fail" | "known_failure" | "fixed" | "skipped" | "harness_error";

/** A failure a case stages: the first `times` calls of `tool` in a run do not run, and answer
 *  `reply(args)` instead, an `{ ok: false, error }` worded exactly as the app words that failure
 *  (the case cites where). Counted per run from its first call of the tool, whatever the turn, so a
 *  host that cannot see turns can honour it too: every lane stages it with stageFaults (faults.ts)
 *  on the registry it builds for the run. */
export interface ToolFault {
  tool: string;
  times: number;
  reply: (args: Record<string, unknown>) => Record<string, unknown>;
}

/** Stop pressed in user turn `turn` (0 = the first message) once `calls` tool calls of that turn
 *  have run: the turn ends before anything else runs, and the next message carries an answer for
 *  every call the model asked for that never ran (agent/loop.ts takeUnsentResults, sent by
 *  store/chat.ts with the next message). Only the in-app harness can stop a turn; a case that uses
 *  this is in-app only. */
export interface StopPoint {
  turn: number;
  calls: number;
}

/** A single eval scenario. */
interface ScenarioBase {
  /** Stable id (also the report key). */
  id: string;
  title: string;
  /** e.g. ["ripple", "regression:t008"]. */
  tags?: string[];
  /** The starting timeline (a fresh copy per run). */
  seed: () => Timeline;
  /** The natural-language order (NO tool/jargon hints — test what the model decides). */
  prompt: string;
  /** Tier 1: assert the expected geometry on the final timeline; throw on mismatch
   *  (use vitest `expect`). Omit for open-ended prompts (Tier 0 only). */
  expect?: (final: Timeline) => void;
  /** Intent: tools that SHOULD appear (absence ⇒ wrongToolForIntent signal). */
  expectTools?: string[];
  /** Intent: escape-hatch tools whose use signals a capability gap. */
  flagTools?: string[];
  /** Multi-turn: extra user messages sent SEQUENTIALLY after the first prompt
   *  completes, on the SAME session (the timeline and the conversation carry over).
   *  The grader runs on the FINAL timeline after all turns. */
  followUps?: string[];
  /** Which tool surface the harness registers. "timeline" (default) is the
   *  zero-spend timeline-only surface. "look" adds what the app offers beside its
   *  edit tools that neither bills nor reaches the network: the looks
   *  (inspect_media, inspect_timeline, inspect_color), the person's library
   *  (library_op's reads, get_project_state) and import_media (look.ts), for a
   *  request a careful editor would not do blind. "journey" additionally registers
   *  deterministic stand-ins for import / transcript / export so a multi-step
   *  WORKFLOW can be driven with no network, ffmpeg, or paid calls. "studio"
   *  widens that to the WHOLE non-timeline catalog (research, vision, generation,
   *  project lifecycle, library, inspection) under the same no-spend rule. */
  /** Tier 1 for a workflow: assert on what the model DID — sequencing, the
   *  deliverable, no duplicated work — not just the final geometry. Throw on
   *  mismatch. Runs in addition to `expect`. `final` is the timeline as the run ended, for a
   *  check that needs both (which clip holds a file is only in the trace when the app names
   *  media by their bytes); absent where a test grades the trace alone. */
  expectTrace?: (trace: Trace, final?: Timeline) => void;
  /** What the final reply should tell the person, in words code cannot grade: no list of phrases binds a fact to its
   *  subject, unit or amount. Code never passes or fails a run on these; every run carries them in a `reply_wording`
   *  warning that says the wording is ungraded (checks.ts checkReplyWording), for the judge to read the reply against.
   *  A check of the reply kept in `expectTrace` is necessary, never sufficient. */
  replyFacts?: readonly string[];
  /** Inefficiency threshold (rounds). Default derived if omitted. */
  maxRounds?: number;
  /** Tool errors allowed before Tier 0 fails. DEFAULT 0 — a wasted call is itself a
   *  regression, since a model that guesses a value it cannot know still reaches the
   *  right end state and a final-state-only grader would score the bug green. Raise
   *  it only for a scenario that provokes an error ON PURPOSE (e.g. testing recovery
   *  from a deliberate refusal), which otherwise could never pass. */
  maxToolErrors?: number;
  /** Failures the case puts in front of the agent on purpose (see ToolFault), so a follow-up can
   *  ask it to try again. Count each one in `maxToolErrors`. */
  faults?: readonly ToolFault[];
  /** The person presses Stop part-way through a turn (see StopPoint); their next message carries
   *  the answers owed for the calls that never ran, as the app sends them. */
  stopAfter?: StopPoint;
  /** Paid tools (checks.ts EVAL_PAID_TOOLS) the request asks for or plainly needs. A call to any
   *  other paid tool fails the run: the user did not ask to be billed for it. */
  paidTools?: readonly string[];
  /** Tools this case must not call at all (a cheaper path exists, or the user said not to). */
  mustNotCall?: readonly string[];
  /** Files the person keeps in the project's library besides those the seed places, by the
   *  filename that is also the media_ref (a file the request names, such as "intro.mp4"). Read by
   *  the "look" surface, whose library lists the seed's files and these. */
  library?: readonly string[];
  /** What the request may change. Declared, anything else changed fails the run. */
  scope?: EditScope;
  /** What is spoken in a source the case places, for the craft checks on cuts and captions. */
  transcript?: CaseTranscript;
  /** The case's own library of clips with known content (footage.ts), on the "studio" surface: the
   *  library, look, speech and caption stand-ins answer from it, and the probe knows its files. */
  footage?: Footage;
  /** Files the person keeps on their computer, outside the project, by the absolute path the prompt names (a PDF, a Word
   *  file, subtitles): read_file reads them with the real tool (documents.ts). Built from our own fixtures. */
  documents?: CaseDocuments;
  /** Generations and exports run past the turn that starts them, as in the app, and land when a later user turn begins
   *  (src/eval/jobs.ts). Studio cases only. Without it the studio stand-ins land everything at once. */
  jobs?: JobPlan;
  /** Journey cases only: this PC's export estimates, so a plain `export` call can ask Quality or Fast (status 'choose')
   *  as the app does for a long export. Without it a plain call starts, as for a short one. */
  exportTimes?: ExportTimes;
  /** A known failure with no fix yet: the backlog item that tracks it, as "owner/repo#N" (for
   *  example "art-daddy/backlog#93"). While the case fails, a report lists it as a known failure,
   *  not a regression; the first run where it passes reports it as fixed, and then this field
   *  is removed. How real users' failed turns enter the set before their fix lands. */
  knownFailure?: string;
  /** What came with each user message besides its words: attached files, @mentions, and a change
   *  the person made in the editor before sending it. The harness builds each message the way the
   *  app does (eval/turns.ts), so a runner that sends a case's messages itself must use the same
   *  functions. Absent, every message is its words alone. */
  turnContext?: readonly TurnContext[];
  /** The case's correct run: the calls a careful editor would make, one step per model round,
   *  across every turn including `followUps` (a text step is the reply that ends a turn).
   *  scenarios.reference.test.ts replays it through the real harness with no model and requires
   *  it to pass, which proves the task can be done and that the checks accept the right result
   *  (ruling 22 of the agent-evals decision). A calls step may be computed from the request the
   *  model got, for an id an earlier tool minted (reference.ts). */
  reference?: ReferenceStep[];
  /** Why the Copilot lane cannot produce this case's situation, in one plain sentence (for
   *  example, it needs the app to stop a turn half-way). The lab's Copilot-lane runner skips a
   *  case that has one. The client's own runners ignore it, and the case still needs its
   *  reference. */
  inAppOnly?: string;
  /** The conversation before the case's request, pre-filled: no model built it. Every case's rounds go out as the
   *  app's do (store/chat.ts, agent/compactor.ts): the whole conversation, through the gate that compacts a chat that
   *  would fill most of the model's window (POST /inference/compact). A case with one starts with these exchanges in
   *  its conversation, and the harness also offers read_file where its surface has none, with the chat file it reads
   *  ("chat"). Before the first round the window is the one the chat's last round would have reported
   *  (harness.ts EVAL_CHAT_WINDOW). Only the in-app harness keeps a conversation, so a case with one is `inAppOnly`. */
  priorChat?: () => readonly PriorTurn[];
}

export type Scenario = ScenarioBase &
  (
    | { surface?: "timeline" | "look" | "journey" | "studio"; recovery?: never }
    | { surface: "recovery"; recovery: RecoveryCase }
  );
