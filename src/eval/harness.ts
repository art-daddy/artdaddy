// The scenario driver — seeds a real fs-backed project, drives the REAL client
// agent loop (ClientTurnRunner) in autopilot against the REAL model via /inference,
// executing REAL timeline tools, then captures the full trace + scores it. Mirrors
// src/agent/synclock.e2e.ts, generalized to any scenario + model + budget guard.
// Every round goes out as the app sends it (store/chat.ts): the whole conversation as
// client history, through the app's compaction gate (agent/compactor.ts sendRound).
// A test can pass `send` to script the model's rounds: the same loop, tools, oracle and
// records then run with no network and no model.
//
// Timeline-only tool surface (like synclock): guarantees ZERO surprise generation/
// network spend. A non-timeline tool the model reaches for is recorded as
// `notRunInHarness` (a signal), not a real error.
import { randomBytes } from "node:crypto";
import { promises as fsp } from "node:fs";
import os from "node:os";
import path from "node:path";

import { ClientTurnRunner, PAID_TOOLS, type LoopDeps } from "../agent/loop";
import { readStateBlock } from "../agent/stateBlock";
import { agentEventContext } from "../api/agentEvents";
import type { InferenceAttachment, RoundInput, RoundResultDTO, Usage } from "../agent/types";
import {
  historyEstimate,
  sendRound,
  withPart,
  type CompactRequestBody,
  type CompactorDeps,
  type OutgoingRound,
  type RoundGate,
} from "../agent/compactor";
import {
  assumedWindow,
  autoCompactionAllowed,
  requestUnits,
  windowReadingOf,
  type Calibration,
  type CompactionTrigger,
  type HistoryMode,
  type WindowReading,
} from "../agent/compaction";
import { RoundHttpError, serverCodeOf } from "../agent/failureCopy";
import { scrubAbsolutePaths } from "../agent/scrubPaths";
import { capToolResult } from "../agent/truncate";
import type { TranscriptPart, TranscriptRequest } from "../api/types";
import { authedFetch } from "../api/auth";
import { attachmentsFromUploads } from "../components/chatMedia";
import { catalogIdentity, replacedToolReply } from "../contract";
import { DEFAULT_EFFORT } from "../store/chatControls";
import { requestsForHistory, buildRequests, type Turn } from "../store/chatTranscript";
import { persistSession } from "../store/transcriptFile";
import { ensureTimeline, loadTimeline } from "../timeline/engine";
import type { Timeline } from "../timeline/model";
import { registerTimelineTools } from "../timeline/ops";
import { agentToolContext } from "../tools/agentStore";
import { setProjectSettingsTool } from "../tools/project";
import { readFileTool } from "../tools/read/readFile";
import type { CommandResult, CommandRunner } from "../tools/command";
import type { ClientToolContext } from "../tools/context";
import type { ToolHost } from "../tools/host";
import { ClientToolRegistry } from "../tools/registry";
import { INTERNAL_DIR, ProjectStoreAccess, joinPath, type FsLike } from "../tools/store";
import { gradeRun } from "./oracle";
import { stageFaults } from "./faults";
import { useFootage } from "./footage";
import { useDocuments } from "./documents";
import { registerJourneyStubs } from "./journey";
import { registerJobStubs, type JobBoard } from "./jobs";
import {
  emptyStudioState,
  registerStudioStubs,
  studioRefIsAudio,
  type StudioState,
} from "./studio";
import { registerLookStubs } from "./look";
import { carriesSound, registerLoudnessLook } from "./loudness";
import { ProjectDocument } from "../project/ProjectDocument";
import { setOpenDocumentResolver } from "../project/openDocuments";
import { asProjectId } from "../project/types";
import { type Budget, costFromUsage } from "./pricing";
import { analyzeTrace } from "./signals";
import type { CampaignSetup } from "./setup";
import { RecoveryRuntime, recoveryContext, recoveryProjectDir } from "./recovery";
import {
  applyOutsideEdit,
  attachedFiles,
  composeTurn,
  gradingBaseline,
  turnContextOf,
  turnMentions,
  turnNotArrivedNote,
  uploadOf,
} from "./turns";
import {
  HARNESS_UNAVAILABLE as HARNESS_MARK,
  type CompactionRecord,
  type PriorTurn,
  type JobDelivery,
  type JobEnd,
  type RoundClock,
  type RunClocks,
  type RunSetup,
  type Scenario,
  type ScenarioResult,
  type ToolCall,
  type Trace,
} from "./types";

const nodeFs: FsLike = {
  async exists(p) {
    try {
      await fsp.access(p);
      return true;
    } catch {
      return false;
    }
  },
  readTextFile: (p) => fsp.readFile(p, "utf8"),
  async writeTextFile(p, c) {
    await fsp.mkdir(path.dirname(p), { recursive: true });
    await fsp.writeFile(p, c);
  },
  async mkdir(p) {
    await fsp.mkdir(p, { recursive: true });
  },
};

const probeRunner: CommandRunner = {
  run: async (program, args): Promise<CommandResult> => {
    // Sources must have a SIZE, or every rule that depends on one (how far a clip may be
    // zoomed before it stops being a picture) is invisible to every scenario. A ref that
    // names its resolution gets it; anything else is 1080p, the common case. Answered in the
    // shape the size owner (tools/media probePath) asks for: if this stops matching, sizes
    // silently become unknown and the zoom ceiling is skipped in every scenario.
    if (program === "ffprobe" && args.includes("-show_streams")) {
      const ref = String(args[args.length - 1] ?? "");
      if (studioRefIsAudio(ref))
        return { code: 0, stdout: JSON.stringify({ format: {}, streams: [] }), stderr: "" };
      const [width, height] = /480p/i.test(ref) ? [854, 480] : [1920, 1080];
      return {
        code: 0,
        stdout: JSON.stringify({
          format: { format_name: "mov,mp4,m4a,3gp,3g2,mj2" },
          streams: [{ codec_type: "video", width, height }],
        }),
        stderr: "",
      };
    }
    // Timeline-only harness: no real files to probe. Emulate a plain VIDEO source
    // for STREAM probes so a newly added media_ref (e.g. outro.mp4) places as video.
    // A code-0/empty ffprobe reads as "no video stream" and misfires sourceHasVideo,
    // downgrading the clip to audio (which then can't sit on a video track) — the
    // add_clip_after / insert_between failure. Report a video stream, no audio;
    // everything else (duration, etc.) stays a benign no-op.
    if (program === "ffprobe" && args.includes("-select_streams")) {
      const kind = args[args.indexOf("-select_streams") + 1];
      // ...but an AUDIO asset must not claim a video stream, or a generated
      // voiceover/music bed would place onto a video track and every audio
      // scenario would fail on the harness instead of on the model.
      const audio = args.some((a) => typeof a === "string" && studioRefIsAudio(a));
      if (audio) return { code: 0, stdout: kind === "a" ? "0" : "", stderr: "" };
      return { code: 0, stdout: kind === "v" ? "0" : "", stderr: "" };
    }
    return { code: 0, stdout: "", stderr: "" };
  },
};

/** The harness's stand-in for ffprobe, exposed so a guard test can prove sizes still reach the zoom
 *  rule through it (if its answers stop matching what the size owner asks, every scenario silently
 *  loses that rule). */
export const harnessProbeRunner: CommandRunner = probeRunner;

/** The stand-in ffprobe, plus how long the media the import stand-in brought in runs. Without it a
 *  file placed whole got the 5 s that a source of unknown length defaults to, while the import had
 *  told the model it runs 10 s. */
function probeWithImports(
  imported: () => readonly { media_ref: string; duration_s: number }[],
): CommandRunner {
  return {
    run: async (program, args) => {
      if (program === "ffprobe" && args.includes("format=duration")) {
        const source = String(args[args.length - 1] ?? "");
        const hit = imported().find((m) => m.media_ref === source);
        if (hit) return { code: 0, stdout: String(hit.duration_s), stderr: "" };
      }
      return probeRunner.run(program, args);
    },
  };
}

/** What every eval project is called, as a person's own project would be. Named after the case,
 *  it told the model what the task was before it read the request. */
export const EVAL_PROJECT_NAME = "My project";

/** Make a run's project folder inside its temp folder, named the way the app names a new project
 *  (its name's slug and six hex digits, tools/project.ts). The folder's name is the project id the
 *  model is shown; the case's id stays on the temp folder above it. */
async function evalProjectDir(root: string): Promise<string> {
  const dir = path.join(root, `my_project_${randomBytes(3).toString("hex")}`);
  await fsp.mkdir(dir, { recursive: true });
  return dir;
}

/** The JSON body of one /inference round, as the harness sends it: every round in the app's client-owned form
 *  (store/chat.ts buildRound), so none carries a chain the vendor keeps (provider_snapshot.previous_response_id), which
 *  the server refuses without the conversation since art-daddy/Akaru#50 round 3. */
export interface InferenceRequest {
  round_input: RoundInput;
  /** None in a new chat, then none kept after a round the server rebuilt from the conversation (`{}`), as the app's. */
  provider_snapshot: Record<string, unknown> | null;
  model: string;
  effort: string;
  mode: string;
  catalog_id: string;
  app_version: string;
  /** The whole conversation, which the server rebuilds the model's input from, and the pictures it re-sends (none
   *  here: the harness attaches no frames). */
  transcript: { requests: TranscriptRequest[] };
  history_mode: "client";
  history_frames: InferenceAttachment[];
}

/** The JSON body of one POST /inference/compact, as the harness sends it: the app's body (agent/compactor.ts) and the
 *  catalog and version every paid call carries. */
export type CompactRequest = CompactRequestBody & { catalog_id: string; app_version: string };

/** The window and reply reserve the server's model catalog gives the app's chat models: what the last round of a
 *  case's prior chat reported, so the gate knows the window before the case's first round. Every round the case sends
 *  reports the real one (its `context`), which replaces it. */
export const EVAL_CHAT_WINDOW = { window: 272_000, reply_reserve: 32_768 } as const;
/** The transcript id a case's conversation is sent under. */
export const EVAL_TRANSCRIPT_ID = "eval-chat";

const PART_EVENTS = new Set(["reasoning", "reasoning_item", "tool_call", "tool_result", "text"]);

/** A case's prior chat as the app's transcript holds it: each call as agent/loop.ts emits it (with its round), each
 *  result as the loop hands it on (paths scrubbed, capped, spread for the chat beside `model_result`, what the model
 *  saw) and as store/chat.ts records it, then the reply. */
export function priorTurns(prior: readonly PriorTurn[]): Turn[] {
  let round = 0;
  return prior.map((exchange, t): Turn => {
    const parts: TranscriptPart[] = [];
    for (const calls of exchange.rounds ?? []) {
      round += 1;
      const ids = calls.map((_, k) => `prior_${t + 1}_${round}_${k + 1}`);
      calls.forEach((c, k) =>
        parts.push({ call_id: ids[k], name: c.name, args: c.args, round, kind: "tool_call" }),
      );
      calls.forEach((c, k) => {
        const result = capToolResult(scrubAbsolutePaths(c.result));
        parts.push({
          ...result,
          call_id: ids[k],
          name: c.name,
          model_result: result,
          kind: "tool_result",
        });
      });
    }
    if (exchange.reply) parts.push({ text: exchange.reply, kind: "text" });
    return {
      id: `prior-${t + 1}`,
      userText: exchange.message,
      attachments: [],
      parts,
      status: "done",
    };
  });
}

/** What the chat store's `apply` does with an event of the loop (store/chat.ts), on the last turn: a whole part
 *  replaces the streamed partials and lands after them, an app note rewrites the output it rides, an error is added. */
function recordEvent(turns: Turn[], event: string, data: Record<string, unknown>): Turn[] {
  const last = turns[turns.length - 1];
  if (!last) return turns;
  let parts: TranscriptPart[] | null = null;
  if (PART_EVENTS.has(event))
    parts = [...last.parts.filter((p) => !p.partial), { ...data, kind: event }];
  else if (event === "tool_result_note") {
    const id = String(data.call_id ?? "");
    parts = last.parts.map((p) =>
      p.kind === "tool_result" && String(p.call_id ?? "") === id
        ? { ...p, model_result: data.model_result }
        : p,
    );
  } else if (event === "error") parts = [...last.parts, { kind: "error", ...data }];
  return parts ? [...turns.slice(0, -1), { ...last, parts }] : turns;
}

/** A tool's result as the harness records it: without the frames it showed (`frame_refs`). The harness collects none of
 *  the loop's attachments and sends no frames (`history_frames` is empty), and a frame the conversation names without its
 *  picture is one the server tells the model was left out, to be asked for again, which no app round says of a result
 *  it just showed. Without them, the model reads the result as the round's own tool output carries it. */
const withoutFrames = ({ frame_refs: _frames, ...part }: Record<string, unknown>) => part;

const isRecord = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v);
const countOf = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);
const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** What a transcript's tool_result carries around the result: one with no `model_result` reaches the model as the part
 *  without these (the server's responses_history.py `_ENVELOPE`). */
const RESULT_ENVELOPE = new Set([
  "kind",
  "call_id",
  "name",
  "partial",
  "model_result",
  "frame_refs",
  "round",
]);

function* stringsIn(v: unknown): Generator<string> {
  if (typeof v === "string") yield v;
  else if (Array.isArray(v)) for (const x of v) yield* stringsIn(x);
  else if (isRecord(v)) for (const x of Object.values(v)) yield* stringsIn(x);
}

/** How a round's request hands the model `words` whole, if it does, read as the server rebuilds the model's input from
 *  the conversation (responses_history.py): in the turn's message, or in the reply to a call the turn made that is still
 *  open (a reply is its `model_result` where the app wrote one; a partial part, or a reply to no open call, is not sent).
 *  Only the request being answered is read: a job ends at the start of a turn, so nothing in an earlier one came from it. */
function carriedIn(
  request: TranscriptRequest | undefined,
  words: string,
): JobDelivery["via"] | null {
  if (!request || request.undone) return null;
  if (request.message?.text?.includes(words)) return "message";
  const open = new Set<string>();
  let round: unknown = null;
  for (const part of request.response ?? []) {
    if (part.partial) continue;
    const id = String(part.call_id ?? "");
    if (part.kind === "tool_call") {
      const r = part.round ?? null;
      if (open.size && r !== null && round !== null && r !== round) open.clear();
      if (r !== null) round = r;
      if (id) open.add(id);
    } else if (part.kind === "tool_result" && open.delete(id)) {
      const reply =
        "model_result" in part
          ? part.model_result
          : Object.fromEntries(Object.entries(part).filter(([k]) => !RESULT_ENVELOPE.has(k)));
      for (const s of stringsIn(reply)) if (s.includes(words)) return "tool_reply";
    } else if (part.kind === "reasoning_item" || part.kind === "text") {
      open.clear();
      round = null;
    }
  }
  return null;
}

export interface DriveOpts {
  server: string;
  budget: Budget;
  effort?: string; // reasoning effort, default the picker's (store/chatControls.ts)
  mode?: string; // loop mode, default "autopilot"
  artifactDir?: string;
  /** What the campaign runs against (eval.e2e.ts reads it once); recorded on every run. */
  setup?: CampaignSetup;
  /** Sends one round. Default: POST it to `${server}/inference`. A test passes a scripted one,
   *  which drives the same loop, tools, oracle and records with no network and no model. */
  send?: (request: InferenceRequest) => Promise<RoundResultDTO>;
  /** Sends one compaction, when the app's gate makes one (a chat that would fill the window: a case's prior chat).
   *  Default: POST it to `${server}/inference/compact`. A test passes a scripted one (reference.ts). */
  compact?: (request: CompactRequest) => Promise<unknown>;
  /** Where each run's throwaway project folder is made (default: the OS temp folder). */
  workDir?: string;
}

/** What a round reports that the app's Usage type does not name (yet). */
type RoundUsage = Usage & { cached_tokens?: number; credits?: number };

/** Wall time covered by a set of [start, end) intervals: parallel tool calls count once. */
function coveredMs(spans: [number, number][]): number {
  const sorted = [...spans].sort((a, b) => a[0] - b[0]);
  let total = 0;
  let end = -Infinity;
  for (const [s, e] of sorted) {
    if (e <= end) continue;
    total += e - Math.max(s, end);
    end = e;
  }
  return total;
}

const FIRST_TOKEN_NOTE =
  "not measured: the harness sends each round to /inference, which answers the whole round at once; " +
  "a first-token time needs the streamed route (/inference/stream)";

/** Per-round model and tool time, from the rounds' clocks and the calls each round asked for. */
function clocksOf(rounds: RoundClock[], calls: ToolCall[]): RunClocks {
  const byRound = new Map<number, [number, number][]>();
  for (const c of calls) {
    if (typeof c.startMs !== "number" || typeof c.ms !== "number") continue;
    const spans = byRound.get(c.round) ?? [];
    spans.push([c.startMs, c.startMs + c.ms]);
    byRound.set(c.round, spans);
  }
  const out = rounds.map((r) => {
    const spans = byRound.get(r.round) ?? [];
    return { ...r, toolMs: Math.round(coveredMs(spans)), tools: spans.length };
  });
  return {
    rounds: out,
    modelMs: out.reduce((n, r) => n + r.modelMs, 0),
    toolMs: out.reduce((n, r) => n + r.toolMs, 0),
    firstTokenNote: FIRST_TOKEN_NOTE,
  };
}

/** What the tools handed back across a scenario. Reported per run so payload shaping can be
 *  sized from data: `usage.inputTokens` cannot answer it, because a cached round bills a fat
 *  payload the same as a lean one. */
function payloadOf(calls: ToolCall[]): Trace["payload"] {
  let total = 0;
  let max = 0;
  let maxTool = "";
  for (const c of calls) {
    const n = c.resultChars ?? 0;
    total += n;
    if (n > max) {
      max = n;
      maxTool = c.name;
    }
  }
  return { resultChars: total, maxResultChars: max, maxResultTool: maxTool };
}

/** Drive one (scenario × model) run end-to-end and return its scored result. */
export async function driveScenario(
  scenario: Scenario,
  model: string,
  opts: DriveOpts,
): Promise<ScenarioResult> {
  const started = Date.now();
  const now = (): number => Date.now() - started;
  const toolCalls: ToolCall[] = [];
  const reasoning: string[] = [];
  let rounds = 0;
  let turn = 0;
  let finalText = "";
  const turnTexts: string[] = [];
  let recovery: RecoveryRuntime | null = null;
  let board: JobBoard | null = null;
  // A failed generation's words reaching the agent, by the job's place in board.ended() (JobEnd.delivered).
  const delivery = new Map<number, JobDelivery>();
  const jobsOf = (b: JobBoard): JobEnd[] =>
    b.ended().map((end, i) => {
      const delivered = delivery.get(i);
      return delivered ? { ...end, delivered } : end;
    });
  let providerError = "";
  let roundLimitReached = false;
  // The person's Stop (Scenario.stopAfter): set once the turn's calls reach the stop point.
  let stopPressed = false;
  // The compactions the app's gate ran before the run's rounds (a chat that would fill the window: a prior chat's).
  const compactions: CompactionRecord[] = [];
  const usage: Trace["usage"] = {
    inputTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    costUsd: 0,
    cachedTokens: 0,
    credits: null,
    costUnknownRounds: 0,
  };
  const effort = opts.effort ?? DEFAULT_EFFORT;
  const mode = opts.mode ?? "autopilot";
  /** Count what one paid call reported into the run's usage and budget, and return its cost: null when it used tokens
   *  and named no cost, which is unknown (counted as such), never free. */
  const countUsage = (u: RoundUsage): number | null => {
    usage.inputTokens += u.input_tokens ?? 0;
    usage.outputTokens += u.output_tokens ?? 0;
    usage.reasoningTokens += u.reasoning_tokens ?? 0;
    if (typeof u.cached_tokens === "number" && u.cached_tokens > 0)
      usage.cachedTokens = (usage.cachedTokens ?? 0) + u.cached_tokens;
    if (typeof u.credits === "number" && Number.isFinite(u.credits))
      usage.credits = (usage.credits ?? 0) + u.credits;
    const cost = costFromUsage(u);
    if (cost === null) usage.costUnknownRounds = (usage.costUnknownRounds ?? 0) + 1;
    else {
      usage.costUsd += cost;
      opts.budget.add(cost);
    }
    return cost;
  };
  const appVersion = process.env.ARTDADDY_EVAL_APP_VERSION ?? "0.24.0";
  const setup: RunSetup = {
    model,
    effort,
    mode,
    catalogId: catalogIdentity(),
    appVersion,
    appGitSha: opts.setup?.appGitSha ?? null,
    appGitDirty: opts.setup?.appGitDirty ?? null,
    server: opts.setup?.server ?? opts.server ?? null,
    serverVersion: opts.setup?.serverVersion ?? null,
    serverBuild: opts.setup?.serverBuild ?? null,
    promptSha256: opts.setup?.promptSha256 ?? null,
    preload: process.env.ARTDADDY_EVAL_PRELOAD === "1",
  };
  const roundClocks: RoundClock[] = [];
  // `prompt` is persisted so a later reader (report, LLM judge) can grade what the
  // model did against what was actually asked, not just the scenario's title.
  const meta = {
    scenarioId: scenario.id,
    title: scenario.title,
    prompt: scenario.prompt,
    tags: scenario.tags ?? [],
    model,
    ...(scenario.knownFailure ? { knownFailure: scenario.knownFailure } : {}),
  };
  let docCleanup: (() => Promise<void>) | null = null;
  let dir: string | null = null;

  try {
    if (opts.workDir) await fsp.mkdir(opts.workDir, { recursive: true });
    dir = await fsp.mkdtemp(
      path.join(opts.workDir ?? os.tmpdir(), `artdaddy-eval-${scenario.id}-`),
    );
    const realContext =
      scenario.surface === "recovery" ? recoveryContext(recoveryProjectDir(dir)) : null;
    const store = realContext?.store ?? new ProjectStoreAccess(await evalProjectDir(dir), nodeFs);
    await ensureTimeline(store);
    // Seed by WRITING timeline.json, not via replaceTimeline: that path restores
    // into an open ProjectDocument's live session and is a documented no-op for a
    // bare store (`return false`), which silently left every scenario running on an
    // EMPTY timeline. Write-then-verify so a future change can't reintroduce that.
    await store.writeTextAtomic(
      joinPath(store.projectDir, INTERNAL_DIR, "timeline.json"),
      JSON.stringify(scenario.seed(), null, 2),
    );
    const seeded = await loadTimeline(store);
    const wantTracks = (scenario.seed().tracks ?? []).length;
    if ((seeded.tracks ?? []).length !== wantTracks) {
      throw new Error(
        `seed failed: wrote ${wantTracks} track(s), read back ${(seeded.tracks ?? []).length}`,
      );
    }

    // Every mutation now commits through an open ProjectDocument (applyOp rejects a
    // bare store with "no open project for this store"), so the harness must open one
    // exactly like the app does — otherwise EVERY editing scenario fails on the
    // harness rather than on the model.
    // Keyed by the project folder's BASENAME: that is how the coordinator maps a store's
    // projectDir onto a document id.
    const projectId = asProjectId(path.basename(store.projectDir));
    const doc = new ProjectDocument(projectId, {
      open: async () => "loaded",
      dispose: async () => {},
    });
    await doc.open();
    setOpenDocumentResolver((id) => (String(id) === String(projectId) ? doc : undefined));
    docCleanup = async () => {
      setOpenDocumentResolver(() => undefined);
      await doc.close().catch(() => undefined);
    };
    // What the journey and studio stand-ins record (imports among it), read by the probe below.
    const studio: StudioState = emptyStudioState();
    const ctx =
      realContext ??
      ({ store, runner: probeWithImports(() => studio.imported) } as ClientToolContext);

    const registry = new ClientToolRegistry();
    registerTimelineTools(registry, () => ctx);
    // The canvas tool lives with the PROJECT tools (it edits the active timeline and
    // mirrors the result into project.json), so the timeline-only surface has to opt
    // it in explicitly or every canvas scenario silently loses its only tool.
    registry.register("set_project_settings", (args) => setProjectSettingsTool(args, ctx));
    // The app answers get_project_state; a timeline-only harness did not, so a model that asked for it spent a
    // round on "not available". Both arms of an eval get the same answer the app gives: the project's name and
    // canvas, and an empty library unless a stub surface below says otherwise.
    registry.register("get_project_state", async () => {
      const tl = await loadTimeline(store);
      return {
        ok: true,
        project_id: String(projectId),
        name: EVAL_PROJECT_NAME,
        canvas: tl.canvas ?? null,
        library: [],
        library_count: 0,
      };
    });
    // A workflow scenario also needs import / transcript / export. Those are
    // deterministic stand-ins (see journey.ts) so the run still costs nothing
    // beyond the model itself and cannot touch the network. The "studio" surface
    // widens that to the WHOLE non-timeline catalog (see studio.ts) — same rule:
    // no network, no paid inference, no ffmpeg.
    if (scenario.surface === "journey")
      registerJourneyStubs(registry, studio, 30, () => loadTimeline(store), scenario.exportTimes);
    else if (scenario.surface === "studio") {
      registerStudioStubs(registry, studio, 30, () => loadTimeline(store), ctx);
      // A case with its own footage: the library, looks, speech and probe answer from it.
      if (scenario.footage) useFootage(registry, ctx, scenario.footage);
      // A case whose person keeps documents on their computer: read_file reads them (documents.ts).
      if (scenario.documents) useDocuments(registry, ctx, scenario.documents);
      // Generations and exports that run past the turn, landing when a later user turn begins (jobs.ts).
      if (scenario.jobs)
        board = registerJobStubs(registry, studio, scenario.jobs, {
          store,
          timeline: () => loadTimeline(store),
        });
    } else if (scenario.surface === "recovery") {
      recovery = new RecoveryRuntime(scenario.recovery, ctx);
      await recovery.initialize();
      const surfaceResponse = await authedFetch(`${opts.server}/contract/tools`);
      if (!surfaceResponse.ok)
        throw new Error("recovery tool-surface preflight failed before inference");
      const surface = (await surfaceResponse.json()) as { tools: { name: string }[] };
      if (
        JSON.stringify(surface.tools.map((tool) => tool.name).sort()) !==
        JSON.stringify(recovery.toolNames())
      )
        throw new Error(
          "model catalog and executable recovery handlers differ; no paid inference permitted",
        );
    }
    // The "look" surface: the timeline tools plus the app's free looks and the person's library
    // (look.ts). The Copilot lane's host registers it the same way.
    if (scenario.surface === "look")
      registerLookStubs(
        registry,
        scenario,
        studio,
        { id: String(projectId), name: EVAL_PROJECT_NAME },
        () => loadTimeline(store),
      );
    // The timeline-only surface answers one look: how loud a sound on the timeline is, which the app's rules ask for
    // before a volume change (loudness.ts). The Copilot lane's host registers it the same way.
    if ((scenario.surface ?? "timeline") === "timeline" && carriesSound(seeded))
      registerLoudnessLook(registry, seeded, () => loadTimeline(store), HARNESS_MARK);
    // A failure the case stages on purpose (faults.ts), after every stand-in is in place.
    stageFaults(registry, scenario.faults);

    // How the app reads the project for the model (agent/stateBlock.ts), through the registry.
    const stateHost: Pick<ToolHost, "has" | "run"> = {
      has: (n) => registry.has(n),
      run: async (n, a, o) => registry.run(n, a, o.trace?.context ?? agentEventContext(), o.trace),
    };

    // Every case runs the app's client-owned history (store/chat.ts), as every app the server accepts does: the
    // conversation kept as the chat store keeps it, the compaction gate before every round (agent/compactor.ts), and
    // every round sent with the whole conversation, never a chain the vendor keeps (art-daddy/Akaru#50 round 3 refuses
    // one). A case with a prior chat starts with that conversation in it; every other case starts with none.
    const prior = scenario.priorChat?.() ?? null;
    if (prior && scenario.stopAfter)
      throw new Error(
        "a case with a prior chat cannot press Stop: its owed outputs are not carried",
      );
    const chat = {
      turns: prior ? priorTurns(prior) : ([] as Turn[]),
      /** The window as the chat's last round reported it: a prior chat's own (EVAL_CHAT_WINDOW), and none in a new chat
       *  until its first round reports one, when the gate measures against the window the app assumes (gate.window). */
      reading: null as WindowReading | null,
      calibration: null as Calibration | null,
      /** How the server reads the case's rounds: not known until one answers (a case runs only against a server
       *  that rebuilds the history, checked after each round). */
      history: "unknown" as HistoryMode,
      /** An automatic compaction could not help in this user turn: none runs again until the next message. */
      blocked: false,
    };
    if (prior)
      chat.reading = {
        model,
        ...EVAL_CHAT_WINDOW,
        input_tokens: historyEstimate(chat.turns, null),
      };
    // A summary tells the agent the whole chat is kept and how to read it: read_file, path "chat" (agent/compaction.ts
    // CHAT_POINTER). So a case with a prior chat offers the real read_file where its surface offers none, and before
    // each read the harness writes the conversation to the project's chat file as the app keeps it
    // (store/transcriptFile.ts), which is where read_file's chat input reads it from (tools/read/chat.ts). A case
    // without one keeps its surface's tools, and its project no chat file, as before.
    if (prior && !registry.has("read_file"))
      registry.register("read_file", (args) =>
        readFileTool(args, agentToolContext({ ...ctx, surface: "app" })),
      );
    const writeChatFile = async (): Promise<void> => {
      await persistSession(ctx.store, {
        requests: buildRequests(chat.turns),
        providerSnapshot: null,
        transcriptId: EVAL_TRANSCRIPT_ID,
        session: null,
      });
    };
    /** The turn the app adds when the person sends message `index` (0 = the request): the words they typed and what
     *  came with them, which the history composes into the model's text as composeTurn does. Its @mentions are read
     *  against `timeline`, the project as the app reads it when the message goes out (eval/turns.ts `turnMentions`). */
    const userTurn = (
      index: number,
      text: string,
      extra: { timelineChanged?: boolean; stateBlock?: string; timeline?: Timeline },
    ): Turn => {
      const mentions = turnMentions(scenario, index, extra.timeline);
      const notArrivedNote = turnNotArrivedNote(scenario, index);
      return {
        id: `turn-${index + 1}`,
        userText: text,
        attachments: attachmentsFromUploads(attachedFiles(scenario, index).map(uploadOf)),
        ...(mentions.length ? { mentions } : {}),
        ...(extra.timelineChanged ? { timelineChanged: true } : {}),
        ...(extra.stateBlock ? { stateBlock: extra.stateBlock } : {}),
        ...(notArrivedNote ? { notArrivedNote } : {}),
        parts: [],
        status: "streaming",
      };
    };
    /** The project as the app reads it when message `index` goes out with an @mention (store/chat.ts `send`). */
    const timelineAtSend = async (index: number): Promise<Timeline | undefined> =>
      turnContextOf(scenario, index)?.mentions?.length ? await loadTimeline(store) : undefined;
    const addUserTurn = (turnRecord: Turn): void => {
      chat.turns = [...chat.turns, turnRecord];
      chat.blocked = false;
    };

    // A summary is a paid call on the chat's model: the budget is checked before it, and its tokens and cost count
    // with the rounds'. One that used tokens and named no cost stops the run, as a round does.
    const compactSend =
      opts.compact ??
      (async (request: CompactRequest): Promise<unknown> => {
        const res = await authedFetch(`${opts.server}/inference/compact`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(request),
        });
        const body = await res.text().catch(() => "");
        // Thrown as the app's own call throws it (agent/api.ts), so the compactor reads the server's typed refusals.
        if (!res.ok) throw new RoundHttpError(res.status, serverCodeOf(body), body);
        return JSON.parse(body) as unknown;
      });
    let compactStop: Error | null = null;
    let compactAnswer: Record<string, unknown> | null = null;
    let compactTrigger: CompactionTrigger = "auto";
    let compactStarted = 0;
    let compactSeq = 0;
    /** A summary made and not yet sent: the id its opening request goes by (agent/compaction.ts leadRequest). */
    let unsentLead: { record: CompactionRecord; id: string } | null = null;
    const compactor: CompactorDeps = {
      turns: () => chat.turns,
      commit: (turnId, part) => {
        chat.turns = withPart(chat.turns, turnId, part);
        return true;
      },
      send: async (body) => {
        opts.budget.startRound();
        const raw = await compactSend({
          ...body,
          catalog_id: setup.catalogId,
          app_version: appVersion,
        });
        const answer = isRecord(raw) ? raw : null;
        compactAnswer = answer;
        const cost = countUsage(
          answer && isRecord(answer.usage) ? (answer.usage as RoundUsage) : {},
        );
        // A summary names what it booked beside its usage, not inside it as a round does.
        if (typeof answer?.credits === "number" && Number.isFinite(answer.credits))
          usage.credits = (usage.credits ?? 0) + answer.credits;
        if (cost === null) {
          const reason = "a compaction used tokens and its reply carried no cost (usage.cost_usd)";
          opts.budget.stop(reason);
          compactStop = new Error(`eval stopped: ${reason}`);
          throw compactStop;
        }
        return raw;
      },
      stateBlock: (signal) => readStateBlock(stateHost, undefined, signal),
      frames: async () => [],
      calibration: () => chat.calibration,
      isPaid: (tool) => PAID_TOOLS.has(tool),
      identity: () => ({
        model,
        effort,
        project: null,
        project_id: String(projectId),
        transcript_id: EVAL_TRANSCRIPT_ID,
      }),
      newId: () => `eval${++compactSeq}`,
    };
    const gate: Omit<RoundGate<InferenceRequest>, "build"> = {
      window: () => chat.reading ?? assumedWindow(model),
      takeRequest: () => null,
      autoAllowed: () => !chat.blocked && autoCompactionAllowed(chat.turns),
      started: (trigger) => {
        compactTrigger = trigger;
        compactStarted = now();
        compactAnswer = null;
      },
      ended: (outcome) => {
        const answer = compactAnswer;
        const u = answer && isRecord(answer.usage) ? (answer.usage as RoundUsage) : null;
        const record: CompactionRecord = {
          turn,
          afterRounds: rounds,
          trigger: compactTrigger,
          outcome: outcome?.kind ?? "stopped",
          ms: now() - compactStarted,
          ...(outcome?.kind === "compacted"
            ? {
                method: outcome.part.method,
                before_tokens: outcome.part.before_tokens,
                after_tokens: outcome.part.after_tokens,
                cleared: outcome.part.cleared.length,
              }
            : {}),
          ...(outcome?.kind === "failed" ? { error: errorText(outcome.error) } : {}),
          ...(u
            ? {
                usage: {
                  input_tokens: countOf(u.input_tokens),
                  output_tokens: countOf(u.output_tokens),
                  reasoning_tokens: countOf(u.reasoning_tokens),
                  cached_tokens: countOf(u.cached_tokens),
                  cost_usd: costFromUsage(u),
                },
              }
            : {}),
          ...(answer
            ? {
                credits: typeof answer.credits === "number" ? answer.credits : null,
                server_before_tokens: countOf(answer.before_tokens),
                server_after_tokens: countOf(answer.after_tokens),
              }
            : {}),
        };
        compactions.push(record);
        if (outcome?.kind === "compacted" && outcome.part.method === "summary")
          unsentLead = { record, id: `compaction-${outcome.part.id}` };
        if (outcome?.kind !== "compacted") chat.blocked = true;
      },
    };
    /** A round, from its request to the answer, through the app's own gate (agent/compactor.ts sendRound), whatever the
     *  case: it builds the round's request with `build`, compacts when it would fill the window, measures the request it
     *  then hands to `sendOne` as it is, or refuses it; and when the server refuses it as too long before any model call
     *  (for free), compacts once more and sends it once more, as the app does. A compaction that failed, or that even the
     *  summary request was too long for, ends the run before a round is sent: the app would send the whole conversation
     *  as it is, which costs a round and cannot show what the case is about. */
    const gateRound = async (
      build: () => Promise<OutgoingRound<InferenceRequest>>,
      sendOne: (body: InferenceRequest) => Promise<RoundResultDTO>,
    ): Promise<RoundResultDTO> => {
      const ran = compactions.length;
      let sent = 0;
      const stopBeforeRound = (): void => {
        if (compactStop) throw compactStop;
        const last = compactions.length > ran ? compactions[compactions.length - 1] : null;
        if (!sent && last && (last.outcome === "failed" || last.outcome === "too_large"))
          throw new Error(
            `the compaction before round ${rounds + 1} ended ${last.outcome}` +
              `${last.error ? ` (${last.error})` : ""}; no round was sent`,
          );
      };
      let answer: RoundResultDTO;
      try {
        answer = await sendRound(
          compactor,
          { ...gate, build },
          async ({ body }) => {
            stopBeforeRound();
            sent += 1;
            return sendOne(body);
          },
          new AbortController().signal,
        );
      } catch (e) {
        const last = compactions[compactions.length - 1];
        if (last && compactions.length > ran && last.outcome === "stopped")
          last.error = errorText(e);
        throw compactStop ?? e;
      }
      stopBeforeRound();
      return answer;
    };

    let snapshot: Record<string, unknown> | null = null;
    const send =
      opts.send ??
      (async (request: InferenceRequest): Promise<RoundResultDTO> => {
        const res = await authedFetch(`${opts.server}/inference`, {
          method: "POST",
          // This posts to /inference itself rather than going through src/agent/api.ts, so it
          // has to carry the auth header too — against a gated server it 401s without one.
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(request),
        });
        if (!res.ok)
          throw new Error(`/inference ${res.status}: ${await res.text().catch(() => "")}`);
        return (await res.json()) as RoundResultDTO;
      });
    const infer = async (roundInput: RoundInput): Promise<RoundResultDTO> => {
      if (recovery && rounds >= (scenario.maxRounds ?? 16)) {
        roundLimitReached = true;
        throw new Error("recovery scenario model-round limit reached");
      }
      /** The request this round sends, as the app sends it (store/chat.ts buildRound): the whole conversation as client
       *  history, which the server rebuilds the model's input from. Its snapshot is the app's too: none in a new chat, and
       *  none kept after a round the server rebuilt, so no round carries a chain the vendor keeps. */
      const build = async (): Promise<OutgoingRound<InferenceRequest>> => ({
        history: chat.history,
        body: {
          round_input: roundInput,
          provider_snapshot: snapshot,
          model,
          effort,
          mode,
          // The server refuses a call that does not name the tool catalog it was built against (426), as the app does.
          catalog_id: setup.catalogId,
          app_version: appVersion,
          transcript: { requests: requestsForHistory(chat.turns) },
          history_mode: "client",
          history_frames: [],
        },
      });
      /** One request out, as it is, counted and paid for as a round, and what its answer says. */
      const sendOne = async (body: InferenceRequest): Promise<RoundResultDTO> => {
        opts.budget.startRound();
        // Its size as a server that rebuilds the history reads it: what that round's real count is set against.
        const units = requestUnits(body, "client");
        const sentAt = now();
        const dto = await send(body);
        const modelMs = now() - sentAt;
        snapshot = dto.history_mode === "client" ? {} : (dto.provider_snapshot ?? snapshot);
        rounds += 1;
        // The first answered round whose input carried a failed generation's words: what the agent was told, not
        // what a turn's number or a clipped preview suggests.
        if (board && dto.kind !== "error")
          board.ended().forEach((end, i) => {
            if (delivery.has(i) || end.state !== "failed" || end.tool === "export" || !end.error)
              return;
            const via = carriedIn(body.transcript.requests.at(-1), end.error);
            if (via) delivery.set(i, { via, turn, round: rounds });
          });
        const cost = countUsage(dto.usage ?? {});
        roundClocks.push({
          round: rounds,
          turn,
          modelMs,
          toolMs: 0,
          tools: 0,
          firstTokenMs: null,
          costKnown: cost !== null,
        });
        if (cost === null) {
          // Tokens were spent and the server named no price: the cap can no longer bound the
          // campaign, so it ends here rather than counting the round as free.
          const reason = "a model round used tokens and its reply carried no cost (usage.cost_usd)";
          opts.budget.stop(reason);
          throw new Error(`eval stopped: ${reason}`);
        }
        // The window and the real count the round reports (api-contract section 1); a round that reports none leaves the
        // last ones in place, as the app keeps its last number.
        const reading = windowReadingOf((dto as RoundResultDTO & { context?: unknown }).context);
        if (reading) {
          chat.reading = reading;
          if (reading.input_tokens > 0)
            chat.calibration = { input_tokens: reading.input_tokens, units };
        }
        if (unsentLead && body.transcript.requests[0]?.id === unsentLead.id) {
          unsentLead.record.summarySentInRound = rounds;
          unsentLead = null;
        }
        // A server that answered without rebuilding the input from the conversation (an older one) ran the round on a
        // chain of its own. The app falls back to that chain with such a server; an eval measures the app against
        // today's server, so the run ends here.
        if (dto.history_mode === "client") chat.history = "client";
        else if (dto.kind !== "error")
          throw new Error(
            "the server did not rebuild the model's input from the conversation (no history_mode in its reply): " +
              "an eval round is sent as the app sends it, and needs a server that does",
          );
        return dto;
      };
      return gateRound(build, sendOne);
    };

    const deps: LoopDeps = {
      eventContext: agentEventContext,
      infer,
      runTool: async (name, args, trace) => {
        const a = (args ?? {}) as Record<string, unknown>;
        const startMs = now();
        // A name the catalog replaced gets the app's own answer (tools/host.ts, store/chat.ts): the sentence naming
        // the tool and action to call instead. That is a real tool error, not a gap in this harness.
        const replaced = !recovery && !registry.has(name) ? replacedToolReply(name) : null;
        if (!recovery && !replaced && !registry.has(name)) {
          toolCalls.push({
            round: rounds,
            turn,
            name,
            args: a,
            ok: false,
            error: HARNESS_MARK,
            startMs,
            ms: 0,
          });
          return { ok: false, error: `tool '${name}' is not available in this eval harness` };
        }
        if (prior && name === "read_file") await writeChatFile();
        const r = (
          replaced
            ? { ok: false, error: replaced }
            : recovery
              ? await recovery.execute(name, a, rounds)
              : await registry.run(name, a, trace.context, trace)
        ) as {
          ok?: boolean;
          error?: string;
        };
        const ms = now() - startMs;
        const ok = r?.ok !== false;
        const serialized = JSON.stringify(r ?? null);
        toolCalls.push({
          round: rounds,
          turn,
          name,
          args: a,
          ok,
          result: serialized.slice(0, 1200),
          resultChars: serialized.length,
          error: ok ? undefined : String(r?.error ?? ""),
          expectedFailure: recovery?.expectedErrors.has(r),
          startMs,
          ms,
        });
        if (
          scenario.stopAfter &&
          turn === scenario.stopAfter.turn &&
          toolCalls.filter((c) => c.turn === turn).length >= scenario.stopAfter.calls
        )
          stopPressed = true;
        return r;
      },
      emit: (event, data) => {
        if (event === "text" && typeof data.text === "string") finalText = data.text;
        if (event === "reasoning" && typeof data.text === "string") reasoning.push(data.text);
        // A provider failure comes back as HTTP 200 with kind:"error", so res.ok proves nothing
        // and the runner just ends the turn. Left unhandled it scores as rounds=1, zero tool
        // calls, empty text — indistinguishable from "the model chose to do nothing", which is
        // how 24 scenarios in one campaign were recorded as capability gaps.
        if (event === "error") providerError = String(data.error ?? "unknown provider error");
        // The conversation is kept as the chat store keeps it (a result without the frames no round sends): every later
        // round is rebuilt from it.
        chat.turns = recordEvent(
          chat.turns,
          event,
          event === "tool_result" ? withoutFrames(data) : data,
        );
      },
      mode: () => mode as "autopilot",
      stopped: () => opts.budget.exceeded() || stopPressed,
      onUsage: () => {},
      session: () => ({}),
    };

    const runner = new ClientTurnRunner(deps);
    // The app reads the project for the model before its first round (store/chat.ts, agent/stateBlock.ts). The
    // flag lets an eval measure that: the same scenarios, with and without it. The app reads it for a conversation's
    // first message, so not for a case that continues a prior chat.
    const preload = process.env.ARTDADDY_EVAL_PRELOAD === "1" && !recovery;
    const readBlock = () => readStateBlock(stateHost, undefined);
    const firstBlock = preload && !prior ? await readBlock() : null;
    const stateBlock = !!firstBlock;
    const firstTimeline = await timelineAtSend(0);
    addUserTurn(
      userTurn(0, scenario.prompt, {
        stateBlock: firstBlock ?? undefined,
        timeline: firstTimeline,
      }),
    );
    // Each message as the app composes it: the words, plus what came with them (eval/turns.ts).
    await runner.start(
      composeTurn(scenario, 0, scenario.prompt, {
        stateBlock: firstBlock ?? undefined,
        timeline: firstTimeline,
      }),
    );
    turnTexts.push(finalText);
    await recovery?.recordClaim(finalText);
    if (providerError && !roundLimitReached) throw new Error(`provider error: ${providerError}`);
    // Multi-turn: replay each follow-up as a new user turn on the SAME runner
    // (the timeline and the conversation carry over) before scoring the final state.
    const followUps =
      scenario.followUps ??
      (recovery?.jobs.some((job) => job.status === "exporting")
        ? [
            "The background export job has now settled. Check its result and finish the requested video if a valid recovery is available. Leave the editable project unchanged. Reply in the same JSON format.",
          ]
        : []);
    for (const followUp of followUps) {
      if (opts.budget.exceeded() || roundLimitReached) break;
      recovery?.releaseQueuedFailure();
      turn += 1;
      // After a Stop the app sends the next message with an answer for every call left
      // unanswered (store/chat.ts carriedDebt); otherwise nothing is owed and this is empty.
      stopPressed = false;
      // Work due by this turn lands before any of its calls run, as the app's job lands before its message arrives.
      await board?.atTurn(turn);
      // The person changed the timeline by hand before this message: made as the editor makes it,
      // and the message then says so, or carries a fresh read of the project instead (store/chat.ts).
      const edit = turnContextOf(scenario, turn)?.editedBefore;
      if (edit) await applyOutsideEdit(store, edit);
      const block = edit && preload ? await readBlock() : null;
      const timeline = await timelineAtSend(turn);
      addUserTurn(
        userTurn(turn, followUp, {
          timelineChanged: !!edit,
          stateBlock: block ?? undefined,
          timeline,
        }),
      );
      await runner.start(
        composeTurn(scenario, turn, followUp, {
          timelineChanged: !!edit,
          stateBlock: block ?? undefined,
          timeline,
        }),
        runner.takeUnsentResults(),
      );
      turnTexts.push(finalText);
      await recovery?.recordClaim(finalText);
      if (providerError && !roundLimitReached) throw new Error(`provider error: ${providerError}`);
    }

    await doc.autosave.flush();
    const final = await loadTimeline(store);
    const trace: Trace = {
      toolCalls,
      reasoning,
      rounds,
      ...(roundLimitReached ? { stopReason: "round_limit" as const } : {}),
      finalText,
      turnTexts,
      usage,
      ...(stateBlock ? { stateBlock: true } : {}),
      payload: payloadOf(toolCalls),
      ...(recovery
        ? {
            recovery: await recovery.evidence(
              opts.artifactDir ?? path.resolve("reports/eval/artifacts", path.basename(dir)),
            ),
          }
        : {}),
      setup,
      clocks: clocksOf(roundClocks, toolCalls),
      ...(scenario.priorChat || compactions.length ? { compactions } : {}),
      ...(board ? { jobs: jobsOf(board) } : {}),
    };
    // A wasted tool call can BE the regression, so tool errors fail the run (tier0
    // only looks at the end state, which the model usually still reaches). The
    // budget defaults to 0 and is raised only by a scenario that provokes an error
    // on purpose — see evalTier0. The diff runs from the seed AS LOADED, so nothing the
    // load itself normalises reads as the model's change.
    const grade = gradeRun(scenario, gradingBaseline(scenario, seeded), final, trace);
    trace.diff = grade.diff;
    trace.checks = grade.checks;
    const signals = analyzeTrace(scenario, trace, grade.tier0.violations);
    await docCleanup?.();
    docCleanup = null;
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => undefined);

    return {
      ...meta,
      wallMs: Date.now() - started,
      passed: grade.passed,
      tier0: grade.tier0,
      tier1: grade.tier1,
      harm: grade.harm,
      signals,
      trace,
    };
  } catch (e) {
    await docCleanup?.();
    // A run that errors must not leave its project folder behind either.
    if (dir) await fsp.rm(dir, { recursive: true, force: true }).catch(() => undefined);
    const trace: Trace = {
      toolCalls,
      reasoning,
      rounds,
      finalText,
      turnTexts,
      usage,
      payload: payloadOf(toolCalls),
      setup,
      clocks: clocksOf(roundClocks, toolCalls),
      ...(scenario.priorChat || compactions.length ? { compactions } : {}),
      ...(board ? { jobs: jobsOf(board) } : {}),
    };
    const empty = { passed: false, violations: [] as string[] };
    return {
      ...meta,
      wallMs: Date.now() - started,
      passed: false,
      tier0: empty,
      tier1: empty,
      harm: empty,
      signals: analyzeTrace(scenario, trace, []),
      trace,
      harnessError: e instanceof Error ? e.message : String(e),
    };
  }
}
