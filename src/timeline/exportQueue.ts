// Exports run in the background, one at a time.
//
// An export is minutes of ffmpeg, and blocking the turn on it froze the whole conversation —
// there is no other way to export, so the user could not even ask a question while waiting.
// other NLEs' ExportQueue is the reference: enqueue, return a job id, notify on completion.
//
// Three rules, and none of them is about the timeline. The render already snapshots that
// (prepareRender loads timeline.json once, before any encoding), so a later edit cannot reach
// a running export:
//
//   single file  - ffmpeg writes to a staging sibling and the finished file is RENAMED into
//                  place. A crash, a quit or a failure therefore never leaves a half-encoded
//                  video where the user expects a finished one, and never destroys the previous
//                  export at that path.
//   single flight- one encode at a time. Two concurrent ffmpegs fight for the same cores and
//                  both take longer than running them in sequence.
//   one owner    - a destination already queued is REFUSED rather than raced, so two exports
//                  cannot interleave writes to one path.
import { openProjectJobs } from "../tools/genJobs";
import { newJobId } from "../project/jobLedger";
import { joinPath, type ProjectStoreAccess } from "../tools/store";
import { currentLaunch } from "../tools/launch";
import type { ClientToolContext } from "../tools/context";
import {
  EXPORT_PROTOCOL_VERSION,
  jobResult,
  jobSupervisor,
  jobStderr,
  whenJobEnds,
  type JobSupervisor,
  type JobView,
  type ExportDeliveryPort,
  type ExportDelivery,
} from "../tools/jobSupervisor";
import type { MutationOrigin } from "../project/MutationGate";
import { notifyJobSettled, type SettledJob } from "../store/jobNotes";
import { exportRunning, useExportJob, liveFeedOf } from "../store/exportJob";
import { beginSessionActivity } from "../observability/crashWatch";
import { recordStaging, releaseStaging } from "./exportStaging";
import { newestProgressBlock } from "./ffmpegProgress";
import { apiBase } from "../api/config";
import { exportOwnerNow } from "../api/exportOwner";
import { workOfAccount } from "../api/sessionGate";
import { setExportsBusy } from "../tools/workGate";
import { projectKeyOfDir } from "../tools/dataRoot";
import { resolveExportResources, type ExportResources } from "../platform/host";
import { confirmExport } from "../lib/confirm";
import { markChipSuspect } from "./chipTest";
import {
  NOT_ADMITTED_3C,
  __resetAdmission3c,
  admitted3c,
  forgetAdmission3c,
  learnFromRun3c,
  noteWatchTick3c,
  withHonestTime,
  type Admission3c,
} from "./estimateAdmission";
import { beginExportAsk } from "./exportAsk";
import {
  __resetHelp3c,
  endHelp3c,
  helpRowOf3c,
  keepGoing3c,
  noteHelpTick3c,
  withLowerAdvice3c,
} from "./exportHelpWatch";
import type { HonestEstimate, PcClass, RouteKind } from "./exportTypes3c";
import type { ChoiceFacts } from "./exportChoice";
import type { LeanRecord } from "./leanRecord";
import {
  CHIP_MAKERS,
  type ChipMaker,
  type EncoderKind,
  type ModeReason,
  type SizeClass,
} from "./exportEncoder";
import { askQuestion, hostMounted, type QuestionOutcome } from "../store/exportQuestionHost";
import {
  AWAITING_STATE,
  createAwaitingRegistry,
  endedCancelAnswer,
  laneRow,
  type Lane,
  type LaneFile,
  type LaneOutcome,
} from "./exportAwaiting";
import { __resetPreparations, exportsPreparing, stopPreparations } from "./exportPreparation";
import {
  assessExport,
  drivesShort,
  estimateExport,
  expectationOf,
  isKnownProblem,
  peakSamples,
  roomNeeded,
  shownEstimate,
  sureOfKind,
  type ExportAssessment,
  type ExportCalibration,
  type ExportEstimates,
  type ExportPreflightReason,
  type Expectation,
} from "./exportOptions";
import {
  RUNG_NAMES,
  cleanLadder,
  denseLadder,
  planRung,
  retryRung,
  rungOf,
  type Ladder,
  type Plan,
  type Rung,
} from "./exportPlan";
import { exportFlag, refreshExportFlags, type ExportFlagName } from "../api/exportFlags";
import { askForAttention } from "../lib/attention";
import { noProgressQuestionOn } from "./noProgressQuestion";
import {
  bandOf,
  driveOf,
  folderOf,
  planQuestions,
  questionAsText,
  type ExportQuestion,
  type ExportQuestionKind,
  type PreflightPicture,
} from "./exportQuestions";
import type { RenderWorkload } from "./renderPlan";
import { runProjectMutation } from "../tools/coordinator";
import {
  EXPORT_CHIPS,
  EXPORT_ENCODERS,
  type ExportChip,
  type ExportEncoderKind,
  type ExportEngine,
  type ExportLimit,
  type ExportStarter,
  type ExportTraceValue,
} from "../api/exportVocabulary";
import {
  ANSWERER_CODE,
  BUSY_RUN_CEILING_SECONDS,
  ExportStory,
  RunWatch,
  SleepWatch,
  STAGE_CODES,
  STANDSTILL_SECONDS,
  agreedSpanMs,
  markClocks,
  type ClockMark,
  type StallKind,
} from "./exportTrace";
import {
  FOLDER_REFUSED_AGAIN_LINE,
  KEPT_UNREADABLE_LINE,
  QUIET_SECONDS,
  canSaveElsewhere,
  UNSURE_SAVED,
  describeChipFailure,
  expectationForAssistant,
  failureOf,
  longRunNoteForAssistant,
  plainFailure,
  quietNoteForAssistant,
  quietSeconds,
  restartSavedBesideNote,
  savedBesideNote,
  shownTimeLeftSeconds,
  timeLeftNow,
  waitingNoteForAssistant,
} from "./exportWords";
import {
  diskFullReached,
  limitThatFired,
  mibBand,
  outputCapReached,
  parseNativeDiagnostics,
  type NativeRunFacts,
} from "./nativeDiagnostics";
import { causeAt, causeOf } from "../api/exportReason";
import { withoutNames } from "../api/failureNames";
import { CHIP_CAN_CAUSE } from "./chipRestart";
import { attempts, type Restarted, type RestartLink } from "./exportAttempts";
import { checkForExport } from "./exportReads";
import { RESTART_SOURCES_CHANGED, SEGMENTS_RESTART_REASON } from "./segmentsRestart";
import {
  RESTARTED_AS,
  SEND_RESTART_FACTS,
  anchorBytes,
  decideRestart,
  producedFraction,
  recordOf,
  restartRow,
  restartSwitchedOn,
  stopFactsOf,
  wasCancelAsked,
  type RestartDecision,
  type RestartFacts,
  type RestartRecord,
} from "./exportRestart";

/** Who stopped an export (a value of the report's trace vocabulary). */
export type ExportCanceller = Extract<
  ExportTraceValue,
  "person_dialog" | "person_card" | "person_queue" | "assistant" | "app"
>;

/** Who answered the no-progress question with a cancel, as the trace says it (`dialog_choice`'s `m`): the queue's pane is
 *  a person outside the dialog, as the card is. */
const ANSWERED_BY: Readonly<Record<ExportCanceller, number>> = {
  person_dialog: ANSWERER_CODE.dialog,
  person_card: ANSWERER_CODE.card,
  person_queue: ANSWERER_CODE.card,
  assistant: ANSWERER_CODE.assistant,
  app: ANSWERER_CODE.app,
};

/** Destinations with an export queued or running, by its job id (its admission's own holder until it has one), so a second one
 *  is refused rather than raced. */
const reserved = new Map<string, string>();
let admissions = 0;
/** The destinations of films kept for another look, by job id. Such a film holds its name against no export: it goes beside what
 *  is there when it is saved (jobs.rs `move_into_place`). Only the names the app picks itself pass them over. */
const keptNames = new Map<string, string>();
/** Exports that kept their destination reserved because their end is still to be confirmed: the next look at one may let it go. */
const unconfirmed = new Set<string>();

/** The story of each export in flight, by job id: what happened to it so far (see exportTrace.ts). */
const stories = new Map<string, ExportStory>();

/** The four-hour question across the attempts of one export (exportAttempts.ts), by the id of its first attempt: how long
 *  its attempts that have ended ran (as the watch counts it), and whether the person said Keep going. An attempt the app
 *  started again is the same export to the person, so its hours go on from there, and a Keep going holds for it. */
const longRuns = new Map<string, { ranMs: number; keptGoing: boolean }>();
const longRunKey = (jobId: string): string => attempts.chainOf(jobId)[0] ?? jobId;

/** The exports of this page that are on the PC, by job id, from the start of each one's run until its file is saved (or its run has
 *  failed or been cancelled): whether it is still rendering, and whether another started beside it while it rendered (`inRender`) or
 *  while its file was checked and saved (`afterRender`). Exports render one at a time, but the next one's render starts as soon as the
 *  last one's process is over, while that one's file is still checked (a decode of the whole file) and saved, and a copy runs beside
 *  either. Neither run's time then says this PC's pace to the person (exportOptions.ts `paceSeconds`); the app decides with it as
 *  before (art-daddy/backlog#366). */
const onThePc = new Map<string, { rendering: boolean; inRender: boolean; afterRender: boolean }>();

/** Serializes encodes across every project in the process. */
let queueTail: Promise<unknown> = Promise.resolve();

/** Serializes copies. Their own lane: a copy is disk work, and must not wait behind an encode. */
let copyTail: Promise<unknown> = Promise.resolve();

/** Export calls that deliver several files: the agent is woken once, after the last one settles. A file's record is finished then, and not before (the last
 *  of a note): an app closed in between tells the file at its next start. */
const batches = new Map<
  string,
  {
    open: number;
    sealed: boolean;
    notes: Array<[dir: string, job: SettledJob, finish?: () => Promise<void>]>;
  }
>();

function batchOf(id: string) {
  let b = batches.get(id);
  if (!b) {
    b = { open: 0, sealed: false, notes: [] };
    batches.set(id, b);
  }
  return b;
}

/** Every file of the call is queued: its one wake may go once the last of them settles. */
export function sealExportBatch(id: string): void {
  batchOf(id).sealed = true;
  void flushBatch(id);
}

async function flushBatch(id: string): Promise<void> {
  const b = batches.get(id);
  if (!b || !b.sealed || b.open > 0) return;
  batches.delete(id);
  for (const [dir, job] of b.notes) notifyJobSettled(dir, job);
  for (const [, , finish] of b.notes) await finish?.();
}

/** In-flight exports, awaited by {@link whenExportsSettle}. */
const inflight = new Map<string, { task: Promise<unknown>; retry?: () => Promise<unknown> }>();

/** Per-job cancellation. Making the export outlive its turn removed the only way to stop one —
 *  the turn's own abort — so the queue owns that now. */
const controllers = new Map<string, AbortController>();
const deliveryPorts = new Map<string, ExportDeliveryPort>();

/** The signal of an automatic restart's gap, by the export's public id: a Cancel that reaches the gap fires it, so every
 *  await of the restart's start stops (the retry closure is handed this signal). */
const restartGaps = new Map<string, AbortController>();

/** The failure an automatic restart was started for, by the id of the attempt that failed, held while the restart is started ({@link
 *  continueRestart}): the row as it shows that failure and what the assistant is told of it. A restart refused as it was about to start, its
 *  switches turned off since it was decided (render.ts `handOverGate`, {@link RestartRefusedError}), ran nothing: this failure is then the
 *  export's outcome, as it would have been with the switches off ({@link settle}). Taken by the restart's own settle, whatever its end. */
const heldFailures = new Map<string, { row: ExportRecord; failure: SettledJob | null }>();

/** The failure held for the restart `jobId` is ({@link heldFailures}), taken: null when it is no automatic restart or none is held. */
function takeHeldFailure(jobId: string): { row: ExportRecord; failure: SettledJob | null } | null {
  const link = attempts.incomingLink(jobId);
  if (!link || link.kind !== "auto") return null;
  const held = heldFailures.get(link.from) ?? null;
  heldFailures.delete(link.from);
  return held;
}

/** Exports a Cancel was asked of and that have not settled. Noted at once, before the delivery owner answers, so the
 *  decision to start an export again never misses a Cancel that is still on its way. */
const cancelAsked = new Set<string>();

/** Requests asked over MCP that wait on the person's yes, and those that ended without being admitted
 *  (exportAwaiting.ts). manage_exports lists and cancels them under the job ids their callers were given, which are the
 *  ids they are admitted under, so the same id follows the export from the question to its end. */
const awaiting = createAwaitingRegistry({
  newId: newJobId,
  now: () => Date.now(),
  changed: () => changed(),
});

/** A request is about to be made over MCP: its lane, whose signal the request is made with. The call's cancel reaches the
 *  request through it until the request waits on the person; from then on only a cancel of the export does. Its
 *  `waiting` resolves at that moment, which is when the caller is answered (exportItems.ts `exportToolCall`). */
export function openExportLane(call: AbortSignal | undefined): Lane {
  return awaiting.open(call);
}

/** The files of a lane's request as its caller is told of them: the ids they are admitted under, their names and the
 *  question the person is asked. */
export function exportLaneFiles(lane: Lane): LaneFile[] {
  return awaiting.filesOf(lane);
}

/** A lane's request is over (its caller had the answer to it, or was answered while it waited): the files of it that were
 *  not admitted end as `outcome`, and are returned. */
export function endExportLane(lane: Lane, outcome: LaneOutcome | null, error?: string): LaneFile[] {
  return awaiting.end(lane, outcome, error);
}

const RESTART_LOG_LIMIT = 50;
/** What each decision to start an export again came to, newest last: a local record for a bug report. Nothing is sent.
 *  The decision's own entry carries the failure it was made on (its code, the guard that fired, the kind and length
 *  of the app's own stop for standing still, and whether its output reached its cap), so a reason's row can be checked
 *  against what it was shown. */
const restartLog: Array<{
  id: string;
  at: number;
  record: RestartRecord;
  failure?: RestartFacts["failure"];
}> = [];

export function restartDecisions(): ReadonlyArray<{
  id: string;
  at: number;
  record: RestartRecord;
  failure?: RestartFacts["failure"];
}> {
  return restartLog.map((entry) => ({ ...entry }));
}

function noteRestartDecision(
  id: string,
  record: RestartRecord | null,
  failure?: RestartFacts["failure"],
): void {
  if (record === null) return;
  restartLog.push({
    id: attempts.publicId(id),
    at: Date.now(),
    record,
    ...(failure ? { failure } : {}),
  });
  if (restartLog.length > RESTART_LOG_LIMIT)
    restartLog.splice(0, restartLog.length - RESTART_LOG_LIMIT);
}

/** What each render export's files were when its delivery was prepared: what {@link localDeliveryPort} holds a restart
 *  to, as the app process's record does (src-tauri jobs.rs `restart_sources`). */
const deliverySources = new Map<string, Promise<ReadonlyMap<string, string | null>>>();
const DELIVERY_SOURCES_LIMIT = 50;

export function localDeliveryPort(store: ProjectStoreAccess): ExportDeliveryPort {
  const entries = new Map<string, ExportDelivery>();
  const replaceable = new Set<string>();
  const scratch = new Map<string, string>();
  // The order in which names were chosen, to hold to the app process's rule that a later choice of a name wins it.
  let order = 0;
  const preparedAt = new Map<string, number>();
  const claims = new Map<string, { key: string; at: number }>();
  const chosenSince = (value: ExportDelivery) => {
    const key = normalizeDest(value.dest_path);
    const since = preparedAt.get(value.id)!;
    return (
      [...claims.values()].some((claim) => claim.key === key && claim.at > since) ||
      [...entries.values()].some(
        (other) =>
          preparedAt.get(other.id)! > since &&
          normalizeDest(other.dest_path) === key &&
          !["published", "cancelled", "failed"].includes(other.state),
      )
    );
  };
  const entry = (id: string) => {
    const value = entries.get(id);
    if (!value) throw new Error("unknown export intent");
    return value;
  };
  const identity = async (file: string) => {
    const probe = await store.probeMedia(file, 0);
    if (!probe || probe.size <= 0) throw new Error("streaming artifact identity is unavailable");
    return { sha256: probe.sha256, size: probe.size };
  };
  // What the native delivery saves beside a file it may not replace (jobs.rs `beside_destination`).
  const besideName = async (dest: string) => {
    const dot = dest.lastIndexOf(".");
    const named = dot > dest.lastIndexOf("/") + 1;
    const [stem, ext] = named ? [dest.slice(0, dot), dest.slice(dot)] : [dest, ""];
    const claimed = new Set([...claims.values()].map((claim) => claim.key));
    for (let n = 2; n <= 1000; n++) {
      const path = `${stem} ${n}${ext}`;
      if (!claimed.has(normalizeDest(path)) && !(await store.exists(path))) return path;
    }
    throw new Error("no free name beside the export's destination");
  };
  // Where the finished file is, asked as the app process asks it: a record that says "publishing" does not say whether the file landed.
  // A saved export has no partial to look for.
  const landed = async (value: ExportDelivery): Promise<"staged" | "here" | "nowhere"> => {
    if (value.state !== "published" && (await store.exists(value.stage_path).catch(() => true)))
      return "staged";
    const found = await identity(value.dest_path).catch(() => null);
    return found && found.sha256 === value.identity?.sha256 && found.size === value.identity.size
      ? "here"
      : "nowhere";
  };
  const end = async (id: string, state: "cancelled" | "failed"): Promise<boolean> => {
    const value = entry(id);
    const over = () => value.state === "published" || value.state === "cancelled";
    if (over()) return false;
    // Nothing is waited for before a file was checked: a Cancel that comes then has to let go of the destination at once.
    if (value.identity && (await landed(value)) === "here" && !over()) value.state = "published";
    if (over()) return false;
    value.state = state;
    return true;
  };
  // What each file a render reads is, as far as this stand-in can tell. One that cannot be read counts as unchanged
  // while it stays so: the render fails on it by itself.
  const readSources = async (paths: readonly string[]) => {
    const read = new Map<string, string | null>();
    for (const path of paths)
      read.set(
        path,
        await identity(path).then(
          (file) => `${file.size}:${file.sha256}`,
          () => null,
        ),
      );
    return read;
  };
  /** Keeps what export `id` reads; for the restart of `restartOf`, the promise that it reads what that one read. */
  const holdSources = (id: string, paths: readonly string[], restartOf?: string) => {
    const reading = readSources(paths);
    const first = restartOf === undefined ? undefined : deliverySources.get(restartOf);
    deliverySources.set(id, reading);
    for (const key of deliverySources.keys()) {
      if (deliverySources.size <= DELIVERY_SOURCES_LIMIT) break;
      deliverySources.delete(key);
    }
    if (restartOf === undefined) return undefined;
    return Promise.all([first, reading]).then(([then, now]) => {
      if (!then || [...now].some(([path, file]) => then.get(path) !== file))
        throw new Error(
          `${RESTART_SOURCES_CHANGED}: a file this export reads is not what its first attempt read`,
        );
    });
  };
  return {
    protocol: async () => EXPORT_PROTOCOL_VERSION,
    claim: async (token, destPath) =>
      void claims.set(token, { key: normalizeDest(destPath), at: ++order }),
    release: async (token) => void claims.delete(token),
    stageScratch: async (id, files, fonts) => {
      const value = entry(id);
      if (value.state !== "prepared" || value.source?.kind !== "render")
        throw new Error("render staging intent is no longer eligible");
      if (scratch.has(id)) throw new Error("render scratch is already staged");
      const first = await store.prepareWork(`renderer/export-${id}/.reserved`);
      const cwd = first.slice(0, first.lastIndexOf("/"));
      scratch.set(id, cwd);
      for (const file of files) {
        if (entry(id).state !== "prepared") throw new Error("render staging was cancelled");
        await store.writeText(joinPath(cwd, file.name), file.content);
      }
      if (fonts.length) {
        const fontRoot = await (await import("../tools/assScratch")).bundledFontDir();
        if (!fontRoot) throw new Error("bundled render font root is unavailable");
        for (const font of fonts) {
          if (entry(id).state !== "prepared") throw new Error("render font staging was cancelled");
          await store.writeBytes(
            joinPath(cwd, "fonts", font),
            await store.readBytes(joinPath(fontRoot, font)),
          );
        }
      }
      return cwd;
    },
    prepare: async (id, projectDir, stagePath, destPath, source, replace, restartOf) => {
      if (!store.canRename || stagePath === destPath)
        throw new Error("export needs a distinct atomic staging path");
      if (replace) replaceable.add(id);
      // Only a restart waits for the reading: a first attempt is prepared as fast as it was.
      if (source.kind === "render") {
        const held = holdSources(id, source.paths, restartOf);
        if (held) await held;
      }
      const value: ExportDelivery = {
        version: 1,
        id,
        project_dir: projectDir,
        stage_path: stagePath,
        dest_path: destPath,
        state: "prepared",
        identity: null,
        created_at: Date.now(),
        followups_done: false,
        told: false,
        source,
        ...(restartOf ? { restart_of: restartOf } : {}),
      };
      entries.set(id, value);
      preparedAt.set(id, ++order);
      // Not waited for: a Cancel that comes now has to let go of the destination at once.
      void currentLaunch().then((launch) => (value.admitted_launch = launch));
      return { ...value };
    },
    verify: async (id) => {
      const value = entry(id);
      if (value.state !== "prepared" && value.state !== "verified")
        throw new Error("export intent cannot be verified");
      const proof = await identity(value.stage_path);
      const currentState = entry(id).state;
      if (currentState === "cancelled" || currentState === "failed")
        throw new Error("export intent was cancelled or failed");
      value.identity = proof;
      value.state = "verified";
      return { ...value };
    },
    publish: async (id, replace) => {
      const value = entry(id);
      if (value.state !== "verified" && value.state !== "publishing" && value.state !== "published")
        throw new Error("export intent is not verified");
      const where = await landed(value);
      if (where === "nowhere") throw new Error("the finished file is not at its destination");
      if (where === "staged") {
        const actual = await identity(value.stage_path);
        if (
          !value.identity ||
          actual.sha256 !== value.identity.sha256 ||
          actual.size !== value.identity.size
        )
          throw new Error("export artifact identity changed");
      }
      const currentState = entry(id).state;
      if (currentState === "cancelled" || currentState === "failed")
        throw new Error("export intent was cancelled or failed");
      if (where === "staged") {
        // The app's own restart replaces no file, whatever leave it carried, as the app process does (jobs.rs `move_into_place`).
        if (
          chosenSince(value) ||
          ((value.restart_of || !(replace && replaceable.has(id))) &&
            (await store.exists(value.dest_path)))
        )
          value.dest_path = await besideName(value.dest_path);
        await store.rename(value.stage_path, value.dest_path);
      }
      value.state = "published";
      return { ...value };
    },
    cancel: (id) => end(id, "cancelled"),
    fail: (id) => end(id, "failed"),
    list: async () => [...entries.values()].map((value) => ({ ...value })),
    complete: async (id) => {
      const cwd = scratch.get(id);
      if (cwd) {
        await store.remove(cwd);
        scratch.delete(id);
      }
      entry(id).followups_done = true;
      return true;
    },
    told: async (id) => {
      entry(id).told = true;
      return true;
    },
    copy: async (id) => {
      const value = entry(id);
      if (value.state !== "prepared" || value.source?.kind !== "copy")
        throw new Error("copy intent is unavailable");
      await store.copyFile(value.source.path, value.stage_path);
    },
  };
}

export interface QueuedExport {
  job_id: string;
  filename: string;
  state: "running" | "queued";
}

export type ExportState = "queued" | "running" | "done" | "failed" | "cancelled";

/** One row of the export list. Kept AFTER the job settles, which the queue itself did not do:
 *  `controllers` is cleared on settle, so a finished or failed export vanished the instant it
 *  ended and the only record left was a toast. A user who looked away learned nothing. */
export interface ExportRecord {
  job_id: string;
  filename: string;
  /** Final destination, so a finished row can be revealed on disk. */
  destPath: string;
  /** The project the export belongs to, so a card shows only its own project's exports. */
  projectDir: string;
  state: ExportState;
  error?: string;
  /** Process diagnostics kept separate from the user-facing summary. */
  stderrTail?: string;
  warnings?: string[];
  /** Library ref for the delivered file, so it can be inspected like any other asset. */
  mediaRef?: string;
  /** A cancel has been asked and the export has not stopped yet (it may still be waiting its turn to
   *  notice). Said at once, so nobody is left looking at a row that ignored the button. */
  cancelling?: boolean;
  /** The setting the export runs at when it is below the normal one (exportPlan.ts), so the card can say so. */
  rung?: 1 | 2;
  /** What the export is expected to take, worked out once as it was admitted ({@link estimateRead}'s shown estimate): what the card says
   *  under the status line for the whole run. Absent for an export nothing describes (a copy, one adopted after a
   *  restart), which is then said nothing about. A guess is kept (the help banner's slow watch reads it); the card
   *  leaves it out, and so does an assistant's list and answer (`expectationForAssistant`, exportWords.ts). */
  expected?: Expectation;
  /** The decision estimate's time when the export was admitted (exportOptions.ts `estimateExport`, or the held honest time; staging's
   *  `expected.seconds`, exactly): what the app's own restart judges a route's length on. `expected` is what a person reads, and the
   *  correction it carries never moves the restart (art-daddy/backlog#366). Absent where `expected` would have had no time. */
  decisionSeconds?: number;
  /** The honest estimate the export was admitted with: its range and where the number came from. `expected` carries its central value for the
   *  readers that only need a number. Absent when the new estimate is off or could not be made. */
  estimate?: HonestEstimate;
  /** The PC's speed class when the export was admitted, so a guess made because the speed check could not finish is said as that. */
  estimateClass?: PcClass;
  /** The gentlest rung this export's command really has, when the plan said (render.ts `gentlestRung`): what Try
   *  again may ask for. Absent: what the engine has. */
  maxRung?: Rung;
  /** The rungs this export really has (exportPlan.ts `Ladder`): Try again steps to the next one on it. Absent: the
   *  rungs with no gaps up to `maxRung`. */
  ladder?: readonly Rung[];
  /** How the encoder was chosen (exportChoice.ts), kept when it is not the processor's normal setting so the card can
   *  say what the export runs on. */
  encoder?: EncoderKind;
  reason?: ModeReason;
  /** Set only for an export that runs as Fast (the person's choice in the Export dialog); absent is Quality, so the record of a Quality export is what it always was. */
  route?: RouteKind;
  /** The delivered picture's width x height in pixels ("1920x1080"), for a render admitted in this session: an assistant's list says it, with the Export
   *  window's choice it was made with (`route`). Absent for a library copy and for an export adopted after a restart, whose choice is not known. */
  size?: string;
  /** The export failed in a way a chip can cause, and it ran on one: Try again runs it on the processor. */
  chipFailed?: true;
  /** Its plan ran a lean render path (leanRecord.ts, Phase 3a) or joined spans (fix 4, `LeanRecord.joined`): when it fails, Try again builds 0.27.0's recipe
   *  (`plain` of {@link ExportRetry}), so a lean path cannot make the same project fail twice; not after a failure no recipe can cause (ENVIRONMENT_FAILURES). */
  lean?: true;
  /** It was drawn in segments (`LeanRecord.segmented`, exportSegments.ts): whatever it failed of, a full drive included, it is never started again in
   *  segments (`unsegmented` of {@link ExportRetry}), and neither is any later attempt of it. Segments write files of their own that today's streamed
   *  command does not, so a retry in segments could fail the same way. */
  segmented?: true;
  /** A way to start this export again is offered (see {@link offerExportRetry}): the card shows Try again on it
   *  once it has failed. */
  canRetry?: true;
  /** Its film was made and is kept, but could not be checked or saved: Try again looks for it again and makes nothing anew. */
  kept?: true;
  /** A {@link kept} file is a copy of a library file. */
  copy?: true;
  /** A {@link kept} film that was checked can also be saved in a folder the person chooses (Save somewhere else): that film, copied there. */
  canMove?: true;
  /** A {@link kept} film waiting out of sight for the copy of it made in another folder (Save somewhere else), the job here: it goes
   *  once that copy is saved and is the same film, and shows again if not. */
  replacedBy?: string;
  /** Try again was pressed and the new export is being started. */
  retrying?: true;
  /** The app is starting this export again by itself (its attempt ended for lack of memory): what the row says in the
   *  meantime. The row stays `running` until the new attempt is admitted, which replaces it, or the restart is given up,
   *  which lets the failure show. */
  restarting?: string;
  /** Which attempt of the export this is, from 2, and how it came about: what the card says on a row the app started again. */
  attempt?: number;
  restarted?: Restarted;
  /** The reason that started it again (a row of exportRestart.ts's table): its words are the row's. */
  restartReason?: string;
  /** What the card says when starting again did not work (the new export was refused). */
  note?: string;
  startedAt: number;
  /** When the export's turn came (it began running), so "took" does not count the wait in line. */
  ranAt?: number;
  endedAt?: number;
  /** It ran in an earlier launch of the app, which kept no time of it: nobody knows how long it took. */
  timeUnknown?: true;
}

/** Bounded like the persisted ledger's terminal set: this is a session view, not an archive. */
const KEEP_TERMINAL = 50;
/** How often a running export is checked for standing still (log only, see RunWatch). */
const WATCH_TICK_MS = 5_000;
const records: ExportRecord[] = [];
const listeners = new Set<() => void>();
// A snapshot rebuilt on every change, because `records` is mutated in place: a subscriber that
// compared the array's identity would never see an update.
let snapshot: readonly ExportRecord[] = [];

function changed(): void {
  // A way to start an export again goes with its row, however the row went, and so does what is held of its kept film.
  for (const id of retries.keys()) if (!records.some((r) => r.job_id === id)) retries.delete(id);
  for (const id of keptFilms.keys())
    if (!records.some((r) => r.job_id === id)) keptFilms.delete(id);
  snapshot = records.map((r) => ({
    ...r,
    ...(r.kept && retries.has(r.job_id) && keptFilms.has(r.job_id)
      ? { canMove: true as const }
      : {}),
  }));
  // The indexer starts nothing while an export is queued or running (workGate.ts).
  setExportsBusy(records.some((r) => r.state === "running" || r.state === "queued"));
  for (const fn of listeners) fn();
}

function patch(jobId: string, next: Partial<ExportRecord>): void {
  const r = records.find((x) => x.job_id === jobId);
  if (!r) return;
  Object.assign(r, next);
  changed();
}

/** Every export this session, oldest first. Terminal rows stay until dismissed. */
export function listExportRecords(): readonly ExportRecord[] {
  return snapshot;
}

/** Notify on any queue change. Returns the unsubscribe. */
export function subscribeExports(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/** Resolve when this job stops running. `submitExport` returns the moment the render is QUEUED,
 *  so a caller that treats that answer as the finish reports 100% while ffmpeg is still going —
 *  and the progress the renderer pushes afterwards is dropped, because the job store ignores
 *  updates once the phase leaves `rendering`. Null means the job is not in the queue, which the
 *  caller must not read as success. */
export function whenExportEnds(jobId: string): Promise<ExportRecord | null> {
  const settled = (r: ExportRecord | undefined) =>
    r && r.state !== "queued" && r.state !== "running" ? r : null;
  // The id the caller holds is the export's first attempt's; when the app starts it again the live attempt is another
  // job, and the wait goes on with that one (resolved at every look).
  const live = (): ExportRecord | undefined =>
    records.find((x) => x.job_id === attempts.current(jobId));
  const now = live();
  if (!now) return Promise.resolve(null);
  const already = settled(now);
  if (already) return Promise.resolve({ ...already });

  return new Promise((resolve) => {
    const stop = subscribeExports(() => {
      const done = settled(live());
      if (!done) return;
      stop();
      resolve({ ...done });
    });
  });
}

/** Drop a SETTLED row. A running one is left alone — cancel it first. */
export function dismissExport(jobId: string): boolean {
  const id = attempts.current(jobId);
  const i = records.findIndex((x) => x.job_id === id);
  if (i < 0 || records[i].state === "running" || records[i].state === "queued") return false;
  records.splice(i, 1);
  forgetChainWithoutRows(id);
  changed();
  return true;
}

/** A chain whose last row is gone is forgotten: its ids resolve to themselves again. */
function forgetChainWithoutRows(id: string): void {
  forgetAdmission3c(id);
  const chain = attempts.chainOf(id);
  if (!chain.some((attempt) => records.some((r) => r.job_id === attempt))) {
    for (const attempt of chain) forgetAdmission3c(attempt);
    longRuns.delete(chain[0] ?? id);
    attempts.forget(id);
  }
}

/** How to start an export again, given by whoever started it: told the gentlest rung to start at, it queues a
 *  new export of the same project with the same settings. `processor` says the graphics chip failed it: the new export
 *  runs on the processor's own encoder, whatever the app would have chosen. `saveTo` is a folder the person chose
 *  for it instead (the card's Save somewhere else): the new export starts there, and so does every Try again after it.
 *  `plain` says the export that failed ran a lean render path (Phase 3a): the new export is built with 0.27.0's recipe. */
export type ExportRetry = (
  minRung: Rung,
  failedRung: Rung,
  options: {
    store?: ProjectStoreAccess;
    processor?: true;
    /** The export that failed ran a lean render path (Phase 3a): the new export is built with 0.27.0's recipe. */
    plain?: true;
    /** The export that failed was drawn in segments (exportSegments.ts): the new export, and every one started again after it, is built without them,
     *  on today's command, whatever the failure was. */
    unsegmented?: true;
    /** The export that failed spent extra memory for speed and stopped for memory: the new export is built frugal, today's proven
     *  command (ExportOptions `frugal`). Only the app's own restart asks it; a person's Try again is planned as any export is. */
    frugal?: true;
    saveTo?: string;
    /** The attempt this one continues, when the app starts the export again by itself (exportAttempts.ts). */
    restart?: RestartLink;
    /** Stops the new export's start (a Cancel in the gap before it is admitted). */
    signal?: AbortSignal;
  },
) => Promise<{ ok: boolean; error?: string; declined?: boolean; job_id?: string }>;
const retries = new Map<string, ExportRetry>();

/** A kept film that passed the app process's check, by its row: what Save somewhere else copies, and the one way to give it up. */
interface KeptFilm {
  stagePath: string;
  destPath: string;
  filename: string;
  store: ProjectStoreAccess;
  supervisor?: JobSupervisor;
  identity: NonNullable<ExportDelivery["identity"]>;
  /** Drop the app process's record of it and its file: only once a copy of this very film is saved. */
  retire: () => Promise<void>;
}
const keptFilms = new Map<string, KeptFilm>();
/** The `copyOf` of a kept film's copy (the app process keeps it with the job, over a reload too): the film's job id after this. */
const KEPT_COPY_OF = "kept:";
const keptJobOf = (copyOf: string | undefined): string | null =>
  copyOf?.startsWith(KEPT_COPY_OF) ? copyOf.slice(KEPT_COPY_OF.length) : null;

/** Offer a way to start this export again if it fails (the card's Try again). The page that started an export has one from its first
 *  moment; a page that takes one over has the one kept with its job ({@link finishAdopted}), which a job of an older version lacks. */
export function offerExportRetry(jobId: string, retry: ExportRetry): void {
  if (!records.some((r) => r.job_id === jobId)) return;
  retries.set(jobId, retry);
  patch(jobId, { canRetry: true });
}

/** The failures no recipe can cause: the drive is full or cannot be written or read, the finished file is not where it was put, a source file is gone or changed under the export, a picture cannot be made ready, or Windows will not let the app's own ffmpeg run. A Try again after one of them keeps the recipe the export had (a lean export is not made plain: 0.27.0's recipe would only be slower). */
const ENVIRONMENT_FAILURES: ReadonlySet<string> = new Set([
  "source_unavailable",
  "storage_unavailable",
  "storage_full",
  "helper_blocked",
  "picture_unreadable",
  "source_changed",
  "not_at_destination",
  "destination_unread",
]);

/** Whether starting a failed export again builds 0.27.0's recipe (`plain` of {@link ExportRetry}): it ran a lean render path or joined spans (fix 4), so that
 *  recipe cannot fail the same project twice. Not after a failure no recipe can cause (ENVIRONMENT_FAILURES). The ONE rule: the person's Try again ({@link retryExport}) and the app's own restart on the
 *  processor ({@link continueRestart}) both read it, so after the same failure they build the same export. */
function startsPlain(
  record: Pick<ExportRecord, "lean"> | undefined,
  error: string | undefined,
): boolean {
  return record?.lean === true && !ENVIRONMENT_FAILURES.has(failureOf(error).code);
}

/** Whether starting a failed export again builds it without segments (`unsegmented` of {@link ExportRetry}): it was drawn in segments. Whatever the
 *  failure, those no recipe can cause included: unlike 0.27.0's recipe, today's command is not slower, and segments write files of their own. The ONE rule
 *  beside {@link startsPlain}: the person's Try again and every restart the app starts by itself read it, and the attempt started from it carries it on
 *  (render.ts `retryOf`), so no later attempt of the export is drawn in segments either. */
function startsUnsegmented(record: Pick<ExportRecord, "segmented"> | undefined): boolean {
  return record?.segmented === true;
}

/** What starting an export again reads of the plan it ran with: its rung, the rungs its command has, and whether it ran a lean render path or was drawn in
 *  segments ({@link startsPlain}, {@link startsUnsegmented}). */
function planOnRecord(
  meta: ExportSpec["meta"],
): Pick<ExportRecord, "rung" | "maxRung" | "ladder" | "lean" | "segmented"> {
  const plan = meta?.plan;
  const rung = rungOf(plan?.rung);
  return {
    ...(rung > 0 ? { rung: rung as 1 | 2 } : {}),
    ...(plan?.max_rung !== undefined ? { maxRung: rungOf(plan.max_rung) } : {}),
    ...(plan?.ladder ? { ladder: cleanLadder(plan.ladder) } : {}),
    ...(plan?.lean?.ran?.length || plan?.lean?.joined ? { lean: true as const } : {}),
    ...(plan?.lean?.segmented ? { segmented: true as const } : {}),
  };
}

/** The rungs Try again may step through on this export: the ones its command really has, and only the normal one
 *  while the switch for rungs is off (nothing gentler is then offered, and nothing is promised). */
export function ladderOfRecord(record: Pick<ExportRecord, "maxRung" | "ladder">): Ladder {
  if (!exportFlag("plan_rung")) return [0];
  return record.ladder ? cleanLadder(record.ladder) : denseLadder(record.maxRung);
}

/** The gentlest rung Try again may ask for on this export: the last of its ladder. */
export function gentlestRungOf(record: Pick<ExportRecord, "maxRung" | "ladder">): Rung {
  const ladder = ladderOfRecord(record);
  return ladder[ladder.length - 1];
}

/** Start a failed export again, one click: a new export (new job, same settings), one rung gentler after a
 *  failure for lack of memory or time, decided afresh by the plan after any other. The failed row goes once the
 *  new export is queued; when it is refused the row stays and says why, and the button may be pressed again.
 *  `store` is the project as it is open now: it replaces the one the export was asked on when that session has
 *  since ended (the project was closed and opened again). `options.saveTo` starts it in the folder the person
 *  chose instead. Nothing here retries by itself: the person asked. */
export async function retryExport(
  jobId: string,
  store?: ProjectStoreAccess,
  options: { saveTo?: string } = {},
): Promise<void> {
  // The card holds the live attempt's id and the assistant the first's: Try again works on the live one.
  const failedId = attempts.current(jobId);
  const record = records.find((r) => r.job_id === failedId);
  if (!record || record.state !== "failed" || record.retrying || record.replacedBy) return;
  // A kept film is never made again: it is checked and saved where it is, or copied to the folder the person chose.
  if (record.kept)
    return options.saveTo
      ? saveKeptElsewhere(failedId, options.saveTo, rungOf(record.rung), store)
      : lookAgain(failedId);
  const retry = retries.get(failedId);
  if (!retry) return;
  patch(failedId, { retrying: true, note: undefined });
  const failedRung = rungOf(record.rung);
  // A failure only the chip can explain is tried again on the processor, from its normal rung: the processor has rungs
  // of its own. Any other failure steps down the rungs, as before, except a stop at the ceiling of the no-progress rule:
  // a busy export that made no picture for that long is not helped by a gentler rung, so it starts again as it was.
  const processor = record.chipFailed === true;
  const minRung = processor
    ? 0
    : isCeilingStop(record.error)
      ? failedRung
      : retryRung(failedRung, failureOf(record.error).code, ladderOfRecord(record));
  let result: Awaited<ReturnType<ExportRetry>>;
  try {
    result = await retry(minRung, failedRung, {
      store,
      ...(processor ? { processor: true as const } : {}),
      // A lean render path ran: the person's click builds 0.27.0's recipe. Not after a failure no recipe can cause (a full or unwritable drive, a source file
      // that is gone): 0.27.0's recipe would only be slower there, and a retry in another folder keeps the speed.
      ...(startsPlain(record, record.error) ? { plain: true as const } : {}),
      // Drawn in segments: never again in segments, whatever the failure (a full drive included).
      ...(startsUnsegmented(record) ? { unsegmented: true as const } : {}),
      ...(options.saveTo ? { saveTo: options.saveTo } : {}),
    });
  } catch (error) {
    result = { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
  if (result.ok) {
    dismissExport(failedId);
    return;
  }
  // A question the person turned down is their own choice, not something that went wrong.
  patch(failedId, {
    retrying: undefined,
    note: result.declined ? undefined : startAgainNote(result.error, options.saveTo),
  });
}

/** What the row says of a Try again, or of Save somewhere else into `saveTo`, that was refused: a failure about the place the
 *  file was going in the card's own words, never the system's. */
function startAgainNote(error: string | undefined, saveTo: string | undefined): string {
  const reason = failureOf(error).code;
  const folderRefused = [FOLDER_REFUSAL, "the folder for the finished file could not be used"].some(
    (words) => error?.includes(words),
  );
  if (saveTo && folderRefused && reason !== "storage_full") return FOLDER_REFUSED_AGAIN_LINE;
  if (canSaveElsewhere(reason)) return `Couldn't start again: ${plainFailure(reason)}`;
  return `Could not start again: ${error ?? "unknown error"}`;
}

/** Try again on a kept film: the app process's record of it is taken up again, as after a reload, so it is checked and saved. */
async function lookAgain(jobId: string): Promise<void> {
  patch(jobId, { retrying: true, note: undefined });
  let why = "ArtDaddy no longer holds it";
  try {
    if (await adoptExports({ only: jobId })) return;
  } catch (error) {
    why = error instanceof Error ? error.message : String(error);
  }
  patch(jobId, { retrying: undefined, note: `Could not check it again: ${why}` });
}

/** Save somewhere else on a kept film: that film, copied to the folder the person chose and checked there, whatever the project says
 *  by now. It is given up only once its copy is saved and is the same film ({@link settle}). */
async function saveKeptElsewhere(
  jobId: string,
  saveTo: string,
  rung: Rung,
  store: ProjectStoreAccess | undefined,
): Promise<void> {
  const film = keptFilms.get(jobId);
  if (!film) return;
  // Its own folder again: looked for there, as Try again does.
  if (normalizeDest(saveTo) === normalizeDest(film.destPath.replace(/[\\/][^\\/]+$/, "")))
    return lookAgain(jobId);
  patch(jobId, { retrying: true, note: undefined });
  const started = Date.now();
  const owner = exportOwnerNow();
  try {
    const { stagingPathFor } = await import("./render");
    const destPath = joinPath(saveTo, film.filename);
    const { job_id: next } = await submitExport({
      store: store?.projectDir === film.store.projectDir ? store : film.store,
      ...(film.supervisor ? { supervisor: film.supervisor } : {}),
      dependencies: [film.stagePath],
      destPath,
      stagePath: stagingPathFor(destPath),
      outputDirectory: saveTo,
      filename: film.filename,
      copyOf: `${KEPT_COPY_OF}${jobId}`,
      retry: { from: rung, to: rung, moved: true },
      run: async () => ({ warnings: [] }),
    });
    patch(jobId, { retrying: undefined, replacedBy: next });
    void whenExportEnds(next).then((done) => {
      if (done?.state !== "done") patch(jobId, { replacedBy: undefined });
    });
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e);
    const refused = e instanceof ExportRequestError ? e : undefined;
    // A refused Save somewhere else is reported, as a refused Try again is.
    void Promise.all([import("../api/agentEvents"), import("../api/exportEvents")])
      .then(([{ refusalReport }, { reportExport }]) =>
        reportExport(
          refusalReport(
            { status: refused?.status ?? "blocked", trace: refused?.story?.trace.snapshot() },
            {
              elapsed_ms: Date.now() - started,
              operation: "copy",
              error,
              work: workOfAccount(apiBase(), owner),
            },
          ),
        ),
      )
      .catch(() => undefined);
    patch(jobId, {
      retrying: undefined,
      // A question the person turned down is their own choice, not something that went wrong.
      note:
        refused?.status === "declined"
          ? undefined
          : failureOf(error).code === "source_unavailable"
            ? KEPT_UNREADABLE_LINE
            : startAgainNote(error, saveTo),
    });
  }
}

/** The app stopped this export at the ceiling of its no-progress rule: it had been busy and made no picture for 15 to 30
 *  minutes (stalledMessage). The words are the app's own, so they are read back here; Try again starts such an export again
 *  as it was, and the card says so (describeTryAgain). */
export function isCeilingStop(error: string | undefined): boolean {
  return typeof error === "string" && /although the PC stayed busy/.test(error);
}

/** Drop every settled row. */
export function clearFinishedExports(): void {
  for (let i = records.length - 1; i >= 0; i--) {
    const s = records[i].state;
    // A kept film out of sight while it is made again elsewhere is not finished.
    if (s === "running" || s === "queued" || records[i].replacedBy) continue;
    const [gone] = records.splice(i, 1);
    forgetChainWithoutRows(gone.job_id);
  }
  changed();
}

/** Exports not yet finished, oldest first. In-flight view only — see {@link listExportRecords}
 *  for the one that includes outcomes. */
export function listExports(): QueuedExport[] {
  const out: QueuedExport[] = [];
  for (const r of records) {
    if (r.state === "running" || r.state === "queued")
      out.push({ job_id: r.job_id, filename: r.filename, state: r.state });
  }
  return out;
}

/** What `manage_exports action='list'` answers with: every export this session, INCLUDING the
 *  settled ones and why a failed one failed.
 *
 *  The queue keeps terminal rows precisely so an outcome survives the job (see `ExportRecord`),
 *  but this tool — the only route an agent has to an async export's fate — was reading the
 *  in-flight view, so a FAILED export vanished the instant it ended and `list` answered `[]`.
 *  Indistinguishable from "it worked", which is the reading an agent takes. The path is omitted
 *  for the same reason `export` answers with `saved_to: <filename>`: it is the user's private
 *  directory, and media is never addressed by path here. */
export function listExportOutcomes(): Array<Record<string, unknown>> {
  const now = Date.now();
  const feeds = useExportJob.getState();
  const waiting = records.filter((r) => r.state === "queued" && !r.cancelling);
  const rows = records.map((r) => {
    // The assistant holds the export's first attempt's id for as long as the export lasts, so that is the id it is shown
    // whichever attempt is the live one (exportAttempts.ts).
    const attempt = attempts.describe(r.job_id);
    // Each running export has its own feed: one that is still being checked or saved keeps saying so
    // while the next one renders.
    const running = r.state === "running" ? liveFeedOf(feeds, r.job_id) : null;
    const rendering = running !== null && running.stage === "rendering";
    const quiet = running ? quietSeconds(running, now) : 0;
    const watch = running ? stories.get(r.job_id)?.watch : undefined;
    const busy = watch?.busy() ?? null;
    const left = running ? shownTimeLeftSeconds(running, now) : null;
    const estimating = running !== null && timeLeftNow(running, now).kind === "estimating";
    const failure =
      r.state === "failed" ? failureForAssistant(r.error, r.chipFailed === true) : null;
    // The attempt the row shows and how it came about, as the card reads them: the row's own, set as it was admitted, which is the chain's
    // except on a row that shows the failure an automatic restart was started for, the restart refused as it was about to start (settle).
    const shown = r.attempt ?? 1;
    const restartNote = shown > 1 ? restartNoteOf(r.restartReason) : null;
    // A running export that is slower than said: the two facts, and what the assistant is to do about them (not cancel and start again).
    const slow = r.state === "running" && !r.cancelling ? helpRowOf3c(r.job_id) : null;
    // What was expected of it, as an assistant may be told (expectationForAssistant): while it is going, and only a time worked out from this PC's own earlier exports.
    const told = isOpen(r) ? expectationForAssistant(r.expected) : null;
    const quietFor = running && quiet >= QUIET_SECONDS ? quiet : 0;
    // The person is being asked whether to keep waiting or stop it (the no-progress question): the row says it waits for
    // their answer, in the card's own count, in place of the quiet note. Or whether to keep going after four hours of
    // running (the four-hour question, never up beside the other): the row says that.
    const asking = running !== null && (watch?.asking() ?? null) !== null;
    const askingLong = running !== null && !asking && (watch?.askingLong() ?? null) !== null;
    const notes = [
      ...(restartNote ? [restartNote] : []),
      ...(asking
        ? [waitingNoteForAssistant(quiet, busy, watch?.busyParts())]
        : askingLong
          ? [longRunNoteForAssistant()]
          : quietFor
            ? [quietNoteForAssistant(quietFor, busy, watch?.busyParts(), noProgressQuestionOn())]
            : []),
      ...(slow ? [slow.note] : []),
    ];
    return {
      job_id: attempt.publicId,
      filename: r.filename,
      state: r.state,
      // A restart the app made by itself (or the person's Switch): the same export, a later attempt.
      ...(shown > 1
        ? {
            attempt: shown,
            ...(r.restarted ? { restarted: r.restarted } : {}),
          }
        : {}),
      // The app is starting it again by itself, and the row is waiting for the new attempt.
      ...(r.restarting ? { restarting: true } : {}),
      // A render says the Export window's choice it was made with and the size it makes (the `export` reply's own two words).
      ...(r.size ? { mode: r.route === "quick" ? "fast" : "quality", size: r.size } : {}),
      ...(r.mediaRef ? { media_ref: r.mediaRef } : {}),
      ...(r.error ? { error: r.error } : {}),
      ...(r.warnings?.length ? { warnings: r.warnings } : {}),
      // How long the export itself took: from when its turn came, not from when it was asked for.
      ...(r.endedAt && !r.timeUnknown
        ? { duration_s: Math.round((r.endedAt - (r.ranAt ?? r.startedAt)) / 100) / 10 }
        : {}),
      // How long an unfinished export has been at it (or waiting), so an agent can judge it.
      ...(isOpen(r) ? { elapsed_s: Math.max(0, Math.round((now - r.startedAt) / 1000)) } : {}),
      // What it was expected to take when it was admitted (the estimate the card and the `export` answer give), so an
      // agent can say how long to wait for one it did not start in this call. A guess is left out, as the card leaves it out.
      ...(told ? { expected_s: Math.round(told.seconds) } : {}),
      // A cancel was asked and the export has not stopped yet.
      ...(r.cancelling && isOpen(r) ? { cancelling: true } : {}),
      // The setting it runs at, when it is below the normal one: why it may be slower.
      ...(r.rung ? { setting: RUNG_NAMES[r.rung] } : {}),
      // What it runs on, when that is not the processor's normal setting.
      ...(r.encoder && r.encoder !== "x264"
        ? { encoder: r.encoder === "x264_fast" ? "faster_setting" : "graphics_chip" }
        : {}),
      // Where the run is, for an export that is running: the stage, how far a render is and how long it
      // thinks is left, and for how long it has made no progress. The same facts the chat card shows.
      ...(running ? { stage: running.stage } : {}),
      ...(rendering && running.fraction !== null && Number.isFinite(running.fraction)
        ? { progress_percent: Math.round(Math.min(1, Math.max(0, running.fraction)) * 100) }
        : {}),
      // The figure the card says, on its rounding grid, in whole seconds: absent where the card says no figure (before the rule has one, "Finishing", "taking
      // longer than expected", a render that has stopped moving or is not at its render). While the rule is still measuring the pace it says so.
      ...(left !== null ? { time_left_s: Math.round(left) } : {}),
      ...(estimating ? { time_left: "estimating" } : {}),
      ...(slow ? slow.fields : {}),
      // No new picture for a minute or more. Working (the processes busy now) is said as working; stalled only when
      // nothing at all moves (idle: no processor time, reads, paging or output); when the app cannot tell, only how long
      // it has been quiet. None of them is a reason for the assistant to cancel (the note says so).
      ...(quietFor
        ? busy === true
          ? { working: true, quiet_for_s: quietFor }
          : busy === false
            ? { stalled_for_s: quietFor }
            : { quiet_for_s: quietFor }
        : {}),
      ...(notes.length ? { note: notes.join(" ") } : {}),
      // A waiting export: its place in line (1 is next).
      ...(r.state === "queued" && !r.cancelling ? { queue_position: waiting.indexOf(r) + 1 } : {}),
      // A failed export: the reason as a code, and in plain words the person can act on.
      ...(failure ? { ...failure, ...(r.chipFailed ? { chip_failed: true } : {}) } : {}),
    };
  });
  // Requests asked over MCP that wait on the person's yes, or ended without being admitted (exportAwaiting.ts), in the
  // order they started waiting among the exports that were admitted.
  const lanes = awaiting.views();
  if (lanes.length === 0) return rows;
  return [
    ...rows.map((row, index) => ({ at: records[index].startedAt, row })),
    ...lanes.map((file) => ({
      at: file.since,
      row: laneRow(
        file,
        now,
        file.state === "failed" ? failureForAssistant(file.error, false) : undefined,
      ),
    })),
  ]
    .sort((a, b) => a.at - b.at)
    .map((entry) => entry.row);
}

/** What the assistant is told about a failed export, in `manage_exports` and in the wake alike: 0.27.0's sentence (the chip's, when the chip
 *  stopped it) with what to lower after it where there is something true to say, and the failure code. The encoder's own words are not part
 *  of it: they can name a path on the person's PC, and the assistant can read them, scrubbed, by asking `manage_exports`. */
function failureForAssistant(
  error: string | undefined,
  chipFailed: boolean,
): { failure_code: string; failure: string } {
  const { code, plain } = failureOf(error);
  return {
    failure_code: code,
    failure: withLowerAdvice3c(
      chipFailed ? describeChipFailure("assistant") : plain,
      code,
      chipFailed,
    ),
  };
}

/** Where a tool-run export request came from, for its story: the in-app chat (the turn that asked is
 *  known), an outside assistant over MCP, or the Export menu (which runs the same tool with neither). */
export function exportVia(
  ctx: Pick<ClientToolContext, "origin" | "surface"> | null | undefined,
): "menu" | "chat" | "mcp" {
  if (ctx?.origin) return "chat";
  return ctx?.surface === "mcp" ? "mcp" : "menu";
}

/** The encoders and chips the server's report lists (api/exportVocabulary.ts). The report leaves out one it does not list
 *  yet (a Mac's chip, until the server learns it first): the export still says the rest. */
const isReportedEncoder = (encoder: string): encoder is ExportEncoderKind =>
  (EXPORT_ENCODERS as readonly string[]).includes(encoder);
const isReportedChip = (chip: string): chip is ExportChip =>
  (EXPORT_CHIPS as readonly string[]).includes(chip);

/** A chip's maker as the trace says it: 1 AMD, 2 NVIDIA, 3 Intel, and 10 more for the 4K size class at 30 frames a second and 20 more for the one at 60
 *  (the server keeps any whole number, so a class costs nothing there). A maker the server's list does not name yet (a Mac's
 *  chip, until the server and both privacy texts name it) is told as 0: the test's result, class and time still go, its maker does not. */
const MAKER_CODES: Record<ExportChip, number> = { amd: 1, nvidia: 2, intel: 3 };
const CLASS_CODES: Record<SizeClass, number> = { hd: 0, uhd: 10, uhd60: 20 };
export function makerCode(maker: ChipMaker, sizeClass?: SizeClass): number {
  return (
    (isReportedChip(maker) ? MAKER_CODES[maker] : 0) + (sizeClass ? CLASS_CODES[sizeClass] : 0)
  );
}

const isChipEncoder = (encoder: string): encoder is ChipMaker =>
  (CHIP_MAKERS as readonly string[]).includes(encoder);

/** The graphics chip's part of an export's story (exportChoice.ts): its tests, the Mode row the person was shown, and the
 *  mode the export ran in. A PC with no chip has nothing to tell. */
function recordChoice(story: ExportStory, choice: ChoiceFacts): void {
  for (const test of choice.tests)
    story.trace.record("chip_test", test.result, makerCode(test.maker, test.sizeClass), test.ms);
  if (choice.shown)
    story.trace.record(
      "mode_shown",
      choice.shown,
      Math.round(choice.fullSeconds ?? 0),
      Math.round(choice.fastSeconds ?? 0),
    );
  if (choice.chip || choice.shown || choice.reason !== "none") {
    const onChip = isChipEncoder(choice.encoder);
    story.trace.record(
      "mode_selected",
      onChip ? "fast" : "full",
      Math.round((onChip ? choice.fastSeconds : choice.fullSeconds) ?? 0),
    );
  }
}

/** The words a hardware encoder's own errors use: its ffmpeg encoder name, its API, or the library it loads. */
const HARDWARE_ENCODER_WORDS =
  /\bh264_(?:amf|nvenc|qsv|videotoolbox)\b|\b(?:amf|nvenc|qsv|mfx|nvcuda|cuda|videotoolbox)\b/i;

/** Whether a failure's cause names a hardware encoder ({@link HARDWARE_ENCODER_WORDS}), read from the app process's account of the
 *  failure that came first (`causeOf`): an encoder that only logged its name before another worker failed did not fail, and a file
 *  named after one is no encoder (`withoutNames`). */
function namesHardwareEncoder(error: string): boolean {
  return HARDWARE_ENCODER_WORDS.test(causeOf(withoutNames(error)));
}

/** Words that say something failed. A hardware encoder that names itself with them says it failed; without them it only says
 *  something at its start: AMD's encoder warns at every export the app sends it ("VBAQ is not supported by cqp Rate Control
 *  Method, automatically disabled", art-daddy/backlog#591), and that is not the chip failing. */
const FAILURE_WORDS = /\b(?:errors?|fail(?:s|ed|ure)?|cannot|can't|could not|unable)\b/i;

/** Whether a worker said, anywhere in `stderr`, that a hardware encoder failed: a line that names one with words of a failure. */
function hardwareEncoderFailedIn(stderr: string): boolean {
  return withoutNames(stderr)
    .split(/\r?\n/)
    .some((line) => HARDWARE_ENCODER_WORDS.test(line) && FAILURE_WORDS.test(line));
}

/** What the app process and the page kept of a failed run, for the rule below. `step` is the evidence of the step the app
 *  process selected as the one the run failed on, alone (jobs.rs `JobView::failed_step_stderr`): all that step printed, which can
 *  hold the line that names the encoder where the failure's own words carry only an excerpt, and the app process's own word on
 *  how that step's worker ended and why it failed. What another step said (a segment that ended well beside it, its chip's
 *  warning at its start among it, a decoder's warning that mentions "artifacts") is never in it: the job's whole output is the
 *  report's and the memory rows', not this rule's (review 187-r3, rounds 5 and 7). `null`: the app process ran the export and
 *  names no step it failed on (a run it never saw fail, an export it found ended after a restart, a step refused before it
 *  started with no other account in the job). Absent: no app process ran it (the page did), and the failed command's own words
 *  are all there is. `engine` is the engine the run was on. `checkFailed`: the run's error is the page's own check of the
 *  finished file finding its picture broken (render.ts `validateRendered`), a thing the page saw, never a word read in a text.
 *  `stop`: how the app's own stop for standing still ended the run (exportRestart.ts `stopFactsOf`), null when it did not. */
export interface FailedRunEvidence {
  readonly step?: string | null;
  readonly engine?: string;
  readonly checkFailed?: boolean;
  readonly stop?: "idle" | "ceiling" | null;
}

/** The chip's encoder gave out by itself, as the app process saw the worker that ran it (it prints nothing of its own when it
 *  crashes): that worker crashed, or, on the streamed engine where the final encoder only encodes what the parts hand it, it
 *  ended with an error before anything else was stopped. A worker that also reads the sources (one pass, a segment) and ended
 *  with an error is told by its words alone. A worker that did not run the chip's encoder (a part of a sequence, the sound, the
 *  join that copies the segments, a step that never started) is never the chip's. */
function encoderGaveOut(end: NativeRunFacts["encoder"], engine: string | undefined): boolean {
  if (!end?.chip) return false;
  return end.ended === "faulted" || (end.ended === "failed" && engine === "partition-pipes-v1");
}

/** Whether `text` (one step's evidence, or one failure's own account) gives a reason a chip can be behind (chipRestart.ts
 *  `CHIP_CAN_CAUSE`). A veto only: a reason read from words never blames the chip by itself, here or in the restart. */
const chipCanCause = (text: string): boolean => CHIP_CAN_CAUSE.has(failureOf(text).code);

/** THE rule for a failure the graphics chip can cause, which everything that answers for one reads: the chip set aside, the
 *  export's story, Try again on the processor and the app's own restart on it (the restart's facts carry this answer, and the
 *  chip's row restarts exactly the failures it names: chipRestart.ts). It names the maker of the chip the export ran on from the
 *  selected failure alone, never from the job's whole output, whose words (an "artifacts" in a decoder's warning, a "stalled" or
 *  a "verification" in a log) can come from a step that ended well or never ran the chip (review 187-r3, round 7):
 *  - an event the page saw: the page's own check found the finished file's picture broken (`checkFailed`), or the app stopped the
 *    export for standing still while the PC was idle (`stop`); a stop at the busy ceiling is a PC working, not a chip that hung;
 *  - the evidence of the step the app process selected as the one the run failed on ({@link FailedRunEvidence}), when the run
 *    has one: its cause names the chip's encoder; its worker said the chip's encoder failed, unless the app process says the
 *    encoder was stopped for something else first (a part, a limit, a Cancel); or the chip's encoder gave out by itself (a crash
 *    prints nothing). Never when the app process says that step ran no chip's encoder (a part, the sound, the join that copies the
 *    segments, a step that never started), nor for what another step said (review 187-r3, B2 and round 5);
 *  - with an app process that names no failed step, only its own account of why the run failed (its cause, the last it told);
 *    without one, the failed command's own words; either must name the chip's encoder.
 *  The failure's words, which can carry the whole output, rule the chip out and never in: a reason no chip causes (a full or
 *  unwritable drive, a source that is gone, the PC's memory, an interrupted app), in them or in the failed step's evidence, or a
 *  time limit the app's stop while the PC was idle did not give, is never the chip's, the same refusals as the chip's row of the
 *  restarts. A broken source file or a filter that cannot be made fails the same way on any encoder and names neither. */
export function chipFailureOf(
  choice: ChoiceFacts | undefined,
  error: string,
  run: FailedRunEvidence = {},
): ChipMaker | null {
  if (!choice || !isChipEncoder(choice.encoder)) return null;
  const chip = choice.encoder;
  const code = failureOf(error).code;
  if (!CHIP_CAN_CAUSE.has(code) || (code === "time_limit" && run.stop !== "idle")) return null;
  if (run.stop) return run.stop === "idle" ? chip : null;
  if (run.checkFailed) return chip;
  if (run.step === undefined) return namesHardwareEncoder(error) ? chip : null;
  if (run.step === null) return causeAt(error) >= 0 && namesHardwareEncoder(error) ? chip : null;
  const step = run.step;
  if (!chipCanCause(step)) return null;
  const encoder = parseNativeDiagnostics(step).encoder;
  if (encoder && !encoder.chip) return null;
  if (causeAt(step) >= 0 && namesHardwareEncoder(step)) return chip;
  if (encoder?.ended !== "stopped" && hardwareEncoderFailedIn(step)) return chip;
  return encoderGaveOut(encoder, run.engine) ? chip : null;
}

/** Say at once that a cancel was asked for this export, whether or not it has stopped yet. */
function markCancelling(jobId: string): void {
  const record = records.find((r) => r.job_id === jobId);
  if (record && isOpen(record) && !record.cancelling) patch(jobId, { cancelling: true });
}

/** What a cancel will say in the export's story: who, and where the export was at the moment it was asked
 *  (queued, or which stage and how far). Taken now, said later: the story must only tell a cancel that
 *  was accepted, and once, however many times the button is pressed. A cancel accepted while the no-progress
 *  question is up answers it, so the story tells that the cancel followed the question. */
function captureCancel(jobId: string, by: ExportCanceller): (() => void) | null {
  const story = stories.get(jobId);
  if (!story || story.cancelNoted || story.stalledOut) return null;
  const queued = records.find((r) => r.job_id === jobId)?.state === "queued";
  const stage = STAGE_CODES[queued ? "queued" : story.stage];
  const percent = story.watch?.percentReached() ?? 0;
  return () => {
    if (story.cancelNoted || story.stalledOut) return;
    story.cancelNoted = true;
    const asked = story.watch?.asking() ?? undefined;
    if (story.watch?.answer("cancel", ANSWERED_BY[by])) story.stoppedOnQuestion = asked;
    story.trace.record("cancelled", by, stage, percent);
  };
}

/** Say in the export's story who stopped it and where it was, for a cancel already accepted. */
function noteCancelled(jobId: string, by: ExportCanceller): void {
  captureCancel(jobId, by)?.();
}

/** Stop an export. Returns false when it already finished — a settled job cannot be recalled.
 *  `by` says who stopped it, for the report's story: the person (in the export dialog, on the card,
 *  in the queue), the assistant, or the app itself (quitting). */
export function cancelExport(jobId: string, by: ExportCanceller = "app"): boolean {
  // A request that waits on the person's yes has no job yet (exportAwaiting.ts): it stops, and its question is put away.
  if (awaiting.cancel(jobId)) return true;
  // A Cancel that reaches the gap between an attempt's end and the next one's start (exportAttempts.ts): the restart must
  // not start, and the export ends cancelled. Looked at before anything else, because the ended attempt has no controller.
  if (attempts.cancelPending(jobId)) {
    restartGaps.get(attempts.publicId(jobId))?.abort();
    markCancelling(attempts.current(jobId));
    return true;
  }
  // The id given is any attempt's of the export (the assistant holds the first's): the Cancel goes to the live one.
  const live = attempts.current(jobId);
  const c = controllers.get(live);
  if (!c) return false;
  cancelAsked.add(live);
  const note = captureCancel(live, by);
  const port = deliveryPorts.get(live);
  if (port)
    // The cancel is said (in the row and in the story) once it was accepted: a refused one (the file was
    // already being saved) or one that never arrived must not leave a row that claims it is stopping while
    // it carries on, nor a story that says it was cancelled and then that it finished.
    void port
      .cancel(live)
      .then((cancelled) => {
        if (!cancelled) return;
        note?.();
        markCancelling(live);
        c.abort();
      })
      .catch(() => undefined);
  else {
    note?.();
    markCancelling(live);
    c.abort();
  }
  return true;
}

/** The person's Keep waiting on the no-progress question, on the chat card or in the Export dialog: the question goes and
 *  the export carries on; it comes back only if the export then stands still for the whole interval again. Stop is the
 *  person's cancel ({@link cancelExport}), through the same door as every other cancel. Read at the click: a question
 *  that has already gone (the export moved again, it was answered elsewhere, the run ended) is not answered, and false
 *  says so. The id given is any attempt's of the export. */
export function keepWaitingOnExport(jobId: string, from: "card" | "dialog"): boolean {
  const live = attempts.current(jobId);
  const waited =
    stories.get(live)?.watch?.answer("continue", ANSWERER_CODE[from], "no_progress") === true;
  // The stopped-moving banner says much the same: one Keep waiting answers both, so it does not come straight back.
  if (waited) keepGoing3c(live, "quiet", "rendering");
  return waited;
}

/** A question the app puts to the person about a running export (exportTrace.ts RunWatch): the no-progress question, when
 *  its stall rule fired and the export has not moved, been answered or ended since, or the four-hour question, when it has
 *  been running for four hours. While it is up the card says so (`show`), the assistant's list says it waits for their
 *  answer, and the person is called to the window (lib/attention.ts: the taskbar flashes while the window is behind). The
 *  call is a wait on the person that ends when the question goes, however it goes: an answer on the card, in the Export
 *  dialog or from the assistant (in the app or over MCP), the export moving again, the switch turned off, the four-hour
 *  question making way for the no-progress one, the run ending. So the taskbar stops calling the person to a question that
 *  is no longer there (art-daddy/backlog#359). A question that comes back is a new wait. */
function runQuestion(show: (up: boolean) => void): { up: () => void; gone: () => void } {
  let wait: AbortController | null = null;
  return {
    up: () => {
      wait?.abort();
      wait = new AbortController();
      show(true);
      void askForAttention(wait.signal).catch(() => undefined);
    },
    gone: () => {
      wait?.abort();
      wait = null;
      show(false);
    },
  };
}

/** The person's Keep going on the four-hour question (Still exporting after 4 hours), on the chat card or in the Export
 *  dialog: the question goes for good, for this export and any attempt of it the app starts again, and the export carries
 *  on as it always does. Stop is the person's cancel ({@link cancelExport}). Read at the click: a question that is not up
 *  (answered elsewhere, made way for the no-progress question, the run ended) is not answered, and false says so. The id
 *  given is any attempt's of the export. */
export function keepGoingOnLongExport(jobId: string, from: "card" | "dialog"): boolean {
  const live = attempts.current(jobId);
  const kept =
    stories.get(live)?.watch?.answer("continue", ANSWERER_CODE[from], "long_run") === true;
  if (kept) {
    const key = longRunKey(live);
    longRuns.set(key, { ranMs: longRuns.get(key)?.ranMs ?? 0, keptGoing: true });
  }
  return kept;
}

/** What the app says about an export it stopped for standing still (the words the failure is read from, see
 *  exportReason.ts: a time limit). A stop at a ceiling, where the PC stayed busy, says so; the idle limits are under
 *  the ceilings, so the length tells the two apart. Nothing in this build stops an export for that (the person is asked
 *  instead, art-daddy/backlog#286); the words stay for a story that has such a stop (ExportStory.stalledOut). */
function stalledMessage(kind: StallKind, seconds: number): string {
  const minutes = Math.max(1, Math.round(seconds / 60));
  if (kind === "spinning" || seconds >= BUSY_RUN_CEILING_SECONDS)
    return kind === "slow_start"
      ? `export stopped: it made no picture in ${minutes} min although the PC stayed busy (stalled)`
      : `export stopped: it made no new picture for ${minutes} min although the PC stayed busy (stalled)`;
  return kind === "frozen"
    ? `export stopped: it made no progress for ${minutes} min (stalled)`
    : `export stopped: it had not started making progress after ${minutes} min (stalled)`;
}

/** Why a cancel found nothing to stop, by how the export had already ended. */
const NOTHING_TO_CANCEL: Partial<Record<ExportState, string>> = {
  done: "that export had already finished; nothing to cancel",
  failed: "that export had already failed; nothing to cancel",
  cancelled: "that export was already cancelled",
};

/** Longest one `manage_exports` call waits for exports to end. */
export const MAX_EXPORT_WAIT_S = 60;

/** The wait a caller asked for, in ms: 0 (no wait, today's answer) unless it is a finite number
 *  above zero, never above {@link MAX_EXPORT_WAIT_S}. Anything else is not an error, just no wait
 *  (the same reading `inspect_media` gives its own `wait_seconds`). */
export function exportWaitMs(raw: unknown): number {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) return 0;
  return Math.round(Math.min(raw, MAX_EXPORT_WAIT_S) * 1000);
}

const isOpen = (r: ExportRecord): boolean => r.state === "running" || r.state === "queued";

/** Resolve when no export (or, given `jobId`, that one) is running or queued, after at most `ms`,
 *  or when `signal` aborts (Stop). Always resolves: what it found is read afterwards. */
export function waitForExports(
  jobId: string | null,
  ms: number,
  signal?: AbortSignal,
): Promise<void> {
  const open = (): boolean =>
    awaiting.isWaiting(jobId) ||
    records.some((r) => (jobId === null || r.job_id === attempts.current(jobId)) && isOpen(r));
  if (ms <= 0 || signal?.aborted || !open()) return Promise.resolve();
  return new Promise((resolve) => {
    const finish = (): void => {
      clearTimeout(timer);
      stop();
      signal?.removeEventListener("abort", finish);
      resolve();
    };
    const stop = subscribeExports(() => {
      if (!open()) finish();
    });
    const timer = setTimeout(finish, ms);
    signal?.addEventListener("abort", finish, { once: true });
  });
}

/** What manage_exports adds to a list that still holds unfinished exports: the model is told not
 *  to poll, because a polling agent asked 237 times in one session. */
function unfinishedHint(open: number, waitedMs: number): Record<string, unknown> {
  const what = open === 1 ? "1 export is" : `${open} exports are`;
  return {
    retry_after_s: waitedMs > 0 ? MAX_EXPORT_WAIT_S : 15,
    note:
      waitedMs > 0
        ? `${what} still unfinished after waiting ${Math.round(waitedMs / 1000)} s. Do other work, or call manage_exports again with wait_seconds: it answers the moment they end.`
        : `${what} unfinished. Do not call this in a loop: pass wait_seconds (up to ${MAX_EXPORT_WAIT_S}) and it answers the moment they end.`,
  };
}

/** manage_exports: the only route to cancellation. Without it an async export could be started
 *  and never stopped, which is a capability the synchronous version had. `signal` is the turn's
 *  Stop: a wait ends the moment it fires. */
export async function manageExportsTool(
  args: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  const action = String(args.action ?? "list").trim() || "list";
  if (action === "list") {
    const only = String(args.job_id ?? "").trim() || null;
    if (only && !awaiting.view(only) && !records.some((r) => r.job_id === attempts.current(only)))
      return {
        ok: false,
        error: `no export with job_id '${only}' in this session; manage_exports action='list' shows them`,
      };
    const waitedMs = exportWaitMs(args.wait_seconds);
    await waitForExports(only, waitedMs, signal);
    const rows = listExportOutcomes().filter(
      (r) => only === null || r.job_id === attempts.publicId(only),
    );
    // One that waits on the person's yes is not finished either (exportAwaiting.ts).
    const open = rows.filter(
      (r) => r.state === "running" || r.state === "queued" || r.state === AWAITING_STATE,
    ).length;
    return { ok: true, exports: rows, ...(open > 0 ? unfinishedHint(open, waitedMs) : {}) };
  }
  if (action !== "cancel")
    return { ok: false, error: `unknown action '${action}'; use 'list' or 'cancel'` };

  const askedId = String(args.job_id ?? "").trim();
  if (!askedId) return { ok: false, error: "job_id is required to cancel an export" };
  // A request that waits on the person's yes (exportAwaiting.ts): it stops before anything is admitted, and its question is
  // put away. One that already ended that way says how.
  if (awaiting.cancel(askedId)) return { ok: true, cancelled: true };
  const unadmitted = awaiting.view(askedId);
  if (unadmitted && unadmitted.state !== AWAITING_STATE) return endedCancelAnswer(unadmitted.state);
  // The id the assistant holds is the export's first attempt's: a Cancel in the gap before the app's restart, or after
  // it, reaches the live attempt (exportAttempts.ts).
  if (attempts.hasPending(askedId))
    return { ok: cancelExport(askedId, "assistant"), cancelled: true };
  const jobId = attempts.current(askedId);
  const port = deliveryPorts.get(jobId);
  if (port && controllers.has(jobId)) {
    cancelAsked.add(jobId);
    try {
      const cancelled = await port.cancel(jobId);
      if (cancelled) {
        noteCancelled(jobId, "assistant");
        markCancelling(jobId);
        controllers.get(jobId)?.abort();
      }
      return {
        ok: true,
        cancelled,
        ...(cancelled ? {} : { state: "done", note: "the verified export was already published" }),
      };
    } catch (error) {
      return { ok: false, error: `export cancellation could not be committed: ${String(error)}` };
    }
  }
  if (cancelExport(jobId, "assistant")) return { ok: true, cancelled: true };
  const record = records.find((r) => r.job_id === jobId);
  if (!record)
    return {
      ok: false,
      error: `no export with job_id '${askedId}' in this session; manage_exports action='list' shows them`,
    };
  // Not an error: the export ended before the request arrived. Say HOW it ended — "finished" for
  // a run that was cancelled or failed told the agent a file was delivered when none was (QA
  // 2026-10-07), and "failed" for one sitting on disk would send it hunting for a fault.
  const note = NOTHING_TO_CANCEL[record.state];
  return { ok: true, cancelled: false, state: record.state, ...(note ? { note } : {}) };
}

export interface ExportSubmission {
  job_id: string;
  /** How many exports are ahead of this one. 0 means it starts immediately. */
  queue_position: number;
  /** What it is expected to take (the record's own), for the answer to whoever asked; absent when nothing describes it. It keeps a guess: the answer is made
   *  with `expectationForAssistant` (exportWords.ts) and says nothing for one. */
  expected?: Expectation;
}

/** How the refusal for a folder that could not be made begins. A request that asked for a folder the
 *  computer would not make is refused whole, before anything is queued; the one place that tells the
 *  assistant what to do about it (exportItems.ts) recognises it by this. */
export const FOLDER_REFUSAL = "could not make the folder ";

export class ExportRequestError extends Error {
  result?: Record<string, unknown>;
  constructor(
    message: string,
    readonly submitted: readonly ExportSubmission[],
    readonly status: "blocked" | "declined" | "cancelled" = "blocked",
    readonly workload?: RenderWorkload,
    /** What happened to the request before it was refused, for the refusal's report. */
    readonly story?: ExportStory,
  ) {
    super(message);
    this.name = "ExportRequestError";
  }
}

/** Where the person chose to save the video instead (the Save to box of the question about its room, or the
 *  failed export's card), and the story of the request that was moved, so the one report tells all of it. */
export interface MovedTo {
  readonly dir: string;
  readonly story?: ExportStory;
  /** What the person already said Start anyway to in the request that moved, so the restart does not ask it again. */
  readonly waived?: readonly ExportQuestionKind[];
}

/** The person answered the question about the exported file's room by choosing another folder. Not a
 *  failure and not a refusal: nothing was admitted, reserved or written, and the caller starts the request
 *  again at the folder, because the render command, the staging file and the reservation all derive from the
 *  destination and a request cannot be pointed somewhere else after the fact. */
export class ExportMoveRequest extends Error {
  constructor(
    readonly folder: string,
    /** What happened to the request so far, carried to the one that starts at the folder. */
    readonly story?: ExportStory,
    readonly workload?: RenderWorkload,
    /** The kinds of question the person already said Start anyway to: the restart does not ask them again. */
    readonly waived: readonly ExportQuestionKind[] = [],
  ) {
    super("the export was moved to another folder");
    this.name = "ExportMoveRequest";
  }
}

export interface ExportSpec {
  store: ProjectStoreAccess;
  dependencies: readonly string[];
  /** Final destination. Reserved until the job settles. */
  destPath: string;
  /** Where the encode actually writes. Chosen by the caller, because the ffmpeg plan is built
   *  against it before the job is queued. Equal to destPath when the fs cannot rename. */
  stagePath: string;
  /** Filename shown to the user and the model; never the full path. */
  filename: string;
  /** The chat execution that asked for this export, when THIS CHAT asked. The Export menu and an
   *  external MCP agent run the SAME tool (deliberately — one renderer), so this is the only thing
   *  that tells them apart: it decides who started the export, once, as the first attempt is
   *  admitted, and with that whether finishing resumes the conversation. The export's chain keeps
   *  the answer (exportAttempts.ts `startedBy`); an attempt the app starts again carries no origin. */
  origin?: MutationOrigin;
  submissionSignal?: AbortSignal;
  workload?: RenderWorkload;
  /** The size a Fast export draws its whole timeline at (render.ts RenderPlan `drawn`, art-daddy/backlog#609); absent on every other export.
   *  Its run is learned at this size (render.ts `calibrationWorkloadOf`) and its estimate is read there ({@link calibratedWorkloadOf}). */
  drawn?: { width: number; height: number };
  outputDirectory?: string;
  /** What is being delivered, for the export metric. Describes the PLANNED artifact, so it is
   *  still reportable when the encode fails and no file exists to measure. */
  meta?: {
    duration_s: number;
    width: number;
    height: number;
    fps: number;
    quality: string;
    project_id: string;
    visual_layers?: number;
    project_width?: number;
    project_height?: number;
    readiness?: "ready" | "not_ready" | "unknown";
    /** The account that asked for this export, stamped when it is admitted so it travels with the
     *  job (and its native record) to the report, whoever is signed in when the export ends. */
    owner?: string;
    calibration?: Pick<
      ExportCalibration,
      "workload" | "output" | "quality" | "engine" | "encoder" | "revision" | "rung"
    >;
    /** What the plan decided when the command was captured (exportPlan.ts): the rung the export runs at and the
     *  numbers it was decided on. Absent for an export nothing planned (a copy, an adopted one). */
    plan?: {
      rung: 0 | 1 | 2;
      /** The gentlest rung this export's command really has, for Try again (render.ts `gentlestRung`). */
      max_rung?: 0 | 1 | 2;
      /** The rungs it really has (render.ts `ladderOf`), gentlest last: Try again steps to the next one on it. */
      ladder?: readonly (0 | 1 | 2)[];
      basis?: Plan["basis"];
      predicted_bytes?: number | null;
      free_bytes?: number | null;
      fits?: boolean;
      needed_free_bytes?: number | null;
      /** Which lean render paths ran for this export and the distinct reasons a clip kept 0.27.0's recipe (leanRecord.ts, Phase 3a): the typed
       *  local record the report's `lean_ran` and `lean_kept` facts are read from, and whether fix 4 joined spans (read only here, for Try again).
       *  Absent when the export was built without any lean path. */
      lean?: LeanRecord;
    };
    /** How the encoder was chosen (exportChoice.ts): the story's chip test and mode events, the report's encoder, chip and
     *  reason, and the chip's device to set aside if it fails the export. */
    choice?: ChoiceFacts;
    /** The project as this export was admitted on it (its fingerprint): an automatic restart goes on only with this one. */
    snapshot_sha256?: string;
  };
  /** The app process's job supervisor, when the encode runs as one of its jobs (3h part 7). It
   *  keeps the order then, so this queue does not hold a job back, and a job's state comes from it. */
  supervisor?: JobSupervisor;
  /** A library file delivered as it is: no encode, and the delivered row names
   *  this library ref rather than cataloguing the same bytes a second time. */
  copyOf?: string;
  /** The person chose `destPath` with Save As for this export, the one case in which saving may replace a file there; any
   *  other export is saved beside what it finds (src-tauri jobs.rs `move_into_place`). */
  mayReplace?: true;
  /** The account that asked for this export, captured as the request is submitted (before the
   *  confirmation, the native admission or any other wait, in any of which the signed-in account can
   *  change). It is what the export is reported under. A render also carries it in its telemetry meta
   *  so the native job record keeps it through a restart; a copy has no such record to put it in. */
  owner?: string;
  /** The export call this job is one file of (see {@link sealExportBatch}). */
  batch?: string;
  /** Where the request came from, for the report's story: the Export menu, the in-app chat or an
   *  outside assistant over MCP. */
  via?: "menu" | "chat" | "mcp";
  /** Set when this export is a Try again of one that failed: the rung that one ran at and the rung this one was
   *  asked to start at, so the story says so (the `retry` event). `moved` says the person also chose another
   *  folder for it (the card's Save somewhere else). */
  retry?: { from: number; to: number; moved?: true };
  /** Set only for an export that runs as Fast: kept on the record. Absent for Quality, a clip, a library copy and anything else no route was decided for. */
  route?: RouteKind;
  /** Its command spends extra memory for speed: its frugal build is another command (render.ts `spendsExtraMemory`). Kept here, beside the
   *  job and never in what the app process is handed: a memory stop of it is started again frugal (exportRestart.ts, the row `extra_memory`),
   *  and what it measured is learned as measured with those settings (exportOptions.ts `ExportCalibration.settings`). */
  extraMemory?: true;
  /** The request can be started again at another folder (a whole-timeline export, whose tool chose the
   *  destination), so the question about the exported file's room offers a Save to box. A batch of files, which
   *  have their names in one chosen folder, is not. */
  movable?: true;
  /** Kinds of question the person already said Start anyway to, in the request this one starts again at a folder they
   *  chose: they are not asked a second time (the PC and the project are the same). */
  waived?: readonly ExportQuestionKind[];
  /** The attempt this export continues, when the app (or the person's Switch) started it again: the admission links the
   *  two, so they are one export to the person and to the assistant (exportAttempts.ts). An automatic one never asks the
   *  person anything. */
  restart?: RestartLink;
  /** How to start this export again (the card's Try again, and the app's own restart): registered with the export as it is
   *  admitted, so even an export that fails at once has it (see {@link offerExportRetry}). Absent: there is none. */
  startAgain?: ExportRetry;
  /** What happened to this export so far (see exportTrace.ts). Set by the queue when the request
   *  arrives; a caller leaves it out. */
  story?: ExportStory;
  /** The same export as the server's switches allow it now, or null while they still allow it as it was built (render.ts: a long export drawn
   *  in segments, once the `segments` switch is off, is built again on the same snapshot as today's command and fingerprinted afresh; and one
   *  whose streamed final x264 runs STREAMED_X264_THREADS, once a switch of the app's own restart after a memory stop is off, is built again
   *  on the threads before art-daddy/backlog#596, as is one whose restart is no longer the app's to run). Asked at
   *  the queue's door ({@link confirmExportRequest}), before the export is measured and again before it is admitted: an export is handed to the
   *  app process as the switches stand then. One the app process holds already (queued there behind another export, or running) runs as it was
   *  handed over, as with every switch that shapes a command. The same switches are read once more as the render is handed over (render.ts
   *  `handOverGate`, read by the spec's `run` after the supervisor's last wait): one turned off after the door hands nothing over, and the
   *  export fails with nothing started, Try again building it as they stand then. The app's own restart of a failed export is also asked whether
   *  its switches are still on (exportRestart.ts `restartSwitchedOn`), whatever its plan's shape: one turned off refuses it at the door (it throws)
   *  and at the hand-over ({@link RestartRefusedError}), and the failure it was started for shows. */
  replan?: () => Promise<ExportSpec | null>;
  /** What the card says from the start (a start again that goes beside a file at its destination). */
  note?: string;
  /** Runs the encode. Rejects with a message on failure. `jobId` names the job everywhere: the
   *  ledger, this queue and the supervisor. */
  run: (
    signal: AbortSignal,
    jobId: string,
    meta: ExportSpec["meta"],
  ) => Promise<{ warnings?: string[] }>;
}

/** A background encode failed after producing process diagnostics. Keeping this typed prevents
 *  the queue from flattening stderr into a generic message before it reaches the durable ledger.
 *  `checkFailed`: the page's own check of the finished file found its picture broken (render.ts `validateRendered`), a thing
 *  the page saw, which the one rule for a failure the graphics chip can cause reads ({@link chipFailureOf}).
 *  `checkNotMade`: that check could not be made, which says nothing about the file: the app process keeps it. */
export class ExportRunError extends Error {
  constructor(
    message: string,
    readonly stderrTail?: string,
    readonly checkFailed?: boolean,
    readonly checkNotMade?: boolean,
  ) {
    super(message);
    this.name = "ExportRunError";
  }
}

/** The app's own restart of a failed export, refused as it was about to start because its switches were turned off after the restart was decided
 *  (exportRestart.ts `restartSwitchedOn`, read by render.ts `handOverGate` at the queue's door and again as the render is handed over): nothing ran.
 *  The queue shows the failure the restart was started for, as it would have shown it with the switches off, with the person's Try again, and starts
 *  nothing else by itself ({@link settle}). */
export class RestartRefusedError extends ExportRunError {
  constructor(message: string) {
    super(message);
    this.name = "RestartRefusedError";
  }
}

export function isDestinationReserved(destPath: string): boolean {
  return holds(normalizeDest(destPath));
}

/** Whether the app must not pick `destPath` for a new export: an export holds it, or a film kept for another look is to have it. */
export function isNameSpokenFor(destPath: string): boolean {
  const key = normalizeDest(destPath);
  return holds(key) || [...keptNames.values()].includes(key);
}

function holds(key: string): boolean {
  return [...reserved.values()].includes(key);
}

function normalizeDest(p: string): string {
  return p.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

/** Publish a delivered export into the library, LINKED in place. Never fatal: the file is already
 *  on disk and the user has it, so a catalog failure must not turn a good export into a failed one.
 *  Committed WITHOUT the asking turn's origin: the export belongs to the queue (UJ-022), so it is
 *  catalogued even when it finishes after that turn was stopped or retired by the next message,
 *  which the gate's origin fence would refuse. The close fence still applies. `notes` is what the library says about the
 *  file (an export saved beside a file that was already at its name says why). */
async function registerExportInLibrary(
  store: ProjectStoreAccess,
  spec: Pick<ExportSpec, "destPath" | "filename"> & { jobId: string },
  identity: ExportDelivery["identity"],
  notes?: string,
): Promise<string | null> {
  try {
    const { registerLibraryClip, stageByPath } = await import("../tools/import");
    const src = store.canStreamImport
      ? await stageByPath(store, spec.destPath, false)
      : await store.readBytes(spec.destPath);
    const entry = await registerLibraryClip(
      store,
      src,
      spec.filename,
      "video",
      { kind: "export", job_id: spec.jobId, identity },
      spec.destPath,
      notes ? { notes } : undefined,
    );
    return entry.id;
  } catch {
    return null;
  }
}

/** Resolve once every export started in this process has settled (tests and a deliberate drain). */ export async function whenExportsSettle(): Promise<void> {
  while (inflight.size)
    await Promise.allSettled([...inflight.values()].map((activity) => activity.task));
}

/** The exports whose video is made and waits to be checked and saved (the app process's records). A quit neither stops them nor
 *  waits for them: the next start checks and saves them. */
export async function finishedFilms(): Promise<Set<string>> {
  try {
    const intents = (await (await jobSupervisor())?.delivery?.list()) ?? [];
    return new Set(
      intents
        .filter(
          (intent) =>
            intent.producer_complete &&
            intent.source?.kind !== "copy" &&
            ["prepared", "verified", "publishing"].includes(intent.state),
        )
        .map((intent) => intent.id),
    );
  } catch {
    return new Set();
  }
}

/** Whether quitting the app now would end an export (App.tsx asks first when it would): one queued or running, one between an attempt
 *  and the app's own start of the next, one waiting on the person's yes, or one preparing, from the Save As or the tool's call on
 *  (exportPreparation.ts). The export runs from the person's yes to its end, whichever of these it is in. A row in `kept`
 *  ({@link finishedFilms}) is not counted. */
export function exportsInFlight(kept: ReadonlySet<string> = new Set()): boolean {
  return (
    listExports().some((row) => !kept.has(attempts.current(row.job_id))) ||
    exportsPreparing() > 0 ||
    restartGaps.size > 0 ||
    awaiting.isWaiting(null)
  );
}

/** The quit's Cancel, for every export {@link exportsInFlight} counts: each preparing one stops (its signal), and every other is
 *  cancelled as the person's Cancel would, by the app. Then, once the preparations have let go, whatever one of them had admitted
 *  as it was stopped is cancelled too, and this resolves when every such export has settled. Each export is cancelled once; one
 *  whose video is already made is left to the next start ({@link finishedFilms}). */
export async function stopExportsForQuit(): Promise<void> {
  const kept = await finishedFilms();
  const cancelled = new Set<string>();
  const cancel = (id: string): void => {
    if (cancelled.has(id) || kept.has(attempts.current(id))) return;
    cancelled.add(id);
    cancelExport(id, "app");
  };
  const cancelAll = (): void => {
    for (const id of [...restartGaps.keys()]) cancel(id);
    for (const file of awaiting.views()) if (file.state === AWAITING_STATE) cancel(file.id);
    for (const row of listExports()) cancel(row.job_id);
  };
  const prepared = stopPreparations();
  cancelAll();
  await prepared;
  cancelAll();
  const stopping = () =>
    [...inflight].filter(([id]) => !kept.has(id)).map(([, activity]) => activity.task);
  for (let tasks = stopping(); tasks.length; tasks = stopping()) await Promise.allSettled(tasks);
}

/** In-flight export metrics. Separate from `inflight` on purpose — see the call site. */
const beacons = new Set<Promise<void>>();

/** Tests only. The metric is fire-and-forget in production, so this is the only way to observe
 *  it without making the assertion race the network. */
export async function whenExportTelemetrySettles(): Promise<void> {
  while (beacons.size) await Promise.allSettled([...beacons]);
}

/** Report one settled export to the server's analytics. Fire-and-forget by contract: the file is
 *  already delivered, so nothing here may fail, delay or alter the export. */
async function reportSettledExport(
  spec: Pick<
    ExportSpec,
    "store" | "destPath" | "meta" | "supervisor" | "copyOf" | "owner" | "extraMemory"
  > & {
    jobId?: string;
    /** What happened to this export (see exportTrace.ts). Absent for one a later launch finished. */
    story?: ExportStory;
    startedBy?: ExportStarter;
  },
  outcome: {
    status: "done" | "failed" | "cancelled";
    elapsedMs: number;
    warnings: number;
    error: string;
    finalSizeBytes?: number;
    /** A later launch of the app finished this export (see `finishAdopted`). */
    recovered?: boolean;
    /** How much of the project had been produced when it ended, 0 to 100 (read only when the held disclosure is on). */
    percentDone?: number;
    /** The run's time, as `elapsedMs` measures it, was the export working: its watch saw it working until the render ended
     *  (RunWatch.timedWork) and the PC did not sleep through the check and the saving after it (art-daddy/backlog#366). */
    timed?: boolean;
    /** Another export was on the PC beside this one from its run's start until its file was saved. */
    overlapped?: boolean;
    /** The span of `elapsedMs` by the monotonic clock: null when the wall clock and the monotonic one disagree about it (exportTrace.ts
     *  `agreedSpanMs`), absent for an export no watch followed. Like `overlapped`, it changes only what a person reads of this PC's pace
     *  (exportOptions.ts `paceSeconds`), never what the app decides with. */
    workMs?: number | null;
  },
): Promise<void> {
  try {
    // Read first and for every outcome: the app process still holds the job here, and the span it
    // measured is the only run time that excludes the time the app was not running.
    const native =
      spec.supervisor && spec.jobId
        ? (await spec.supervisor.list()).find((view) => view.id === spec.jobId)
        : null;
    const activeMs =
      native && native.started_at !== null && native.ended_at !== null
        ? Math.max(0, native.ended_at - native.started_at)
        : 0;
    // What the app process printed at the end of the run: the memory it used and the limits it ran
    // under. One reading serves the estimate below and the report.
    const stderr = native ? jobStderr(native) : "";
    const facts = parseNativeDiagnostics(stderr);
    // Only a delivered file has a size; a failed encode leaves nothing to measure.
    const size =
      outcome.status === "done"
        ? (outcome.finalSizeBytes ?? (await spec.store.byteSize(spec.destPath)) ?? 0)
        : 0;
    // What the estimate learns: this run's time, as this PC's pace. The estimate reads the upper middle of what this PC's
    // exports say (exportOptions.ts; the MAXIMUM of the matching samples before, and still behind the switch in estimateRule.ts),
    // so one run whose time was not the export working, while its kind has two runs or fewer, would make every later estimate
    // read as hours or days (art-daddy/backlog#366). Only a run this page watched from its start to its end,
    // and saw working all along, teaches it (`timed`): not one that stood still long enough to be asked about or waited (a
    // shorter standstill with its processes idle), one past the four-hour question or one the PC slept through (the check and
    // the saving included), and not one a later launch finished (`recovered`: its elapsed time spans however long the app was
    // closed) or a reloaded page took over (no watch saw its run). What it learns says so (`timing`), with its longest standstill, when
    // it had one the watch could not call waiting: a later export of its kind can disprove the time that explains. A run another export
    // shared the PC with, or one whose two clocks disagree, is learned as before, for what the app decides with; what a person reads as
    // this PC's pace takes none of it, or the time the monotonic clock measured (`paceSeconds`).
    if (
      outcome.status === "done" &&
      !spec.copyOf &&
      !outcome.recovered &&
      outcome.timed === true &&
      spec.meta?.calibration &&
      size > 0
    ) {
      const queuedMs = native?.started_at ? Math.max(0, native.started_at - native.queued_at) : 0;
      const standstill = spec.story?.longestGapS ?? 0;
      // Absent where it says nothing `elapsedSeconds` does not: the wall clock was within a second of the monotonic one.
      const paceMs =
        outcome.overlapped === true || outcome.workMs === null
          ? 0
          : typeof outcome.workMs === "number" &&
              Math.abs(outcome.elapsedMs - outcome.workMs) >= 1000
            ? Math.max(0, outcome.workMs - queuedMs)
            : undefined;
      useExportJob.getState().rememberCalibration({
        ...spec.meta.calibration,
        elapsedSeconds: Math.max(0, outcome.elapsedMs - queuedMs) / 1000,
        ...(paceMs !== undefined ? { paceSeconds: paceMs / 1000 } : {}),
        finalBytes: size,
        memoryBytes: facts.residentPeakBytes ?? null,
        temporaryBytes: facts.temporaryPeakBytes ?? null,
        timing: "watched",
        ...(standstill >= STANDSTILL_SECONDS ? { standstillSeconds: standstill } : {}),
        ...(spec.extraMemory ? { settings: "extra_memory" as const } : {}),
      });
    }
    // Which limit ended a failed export, and how it ended: the last lines of the story.
    const limit: ExportLimit | undefined =
      outcome.status === "failed"
        ? limitThatFired(`${outcome.error}\n${stderr}`, facts)
        : undefined;
    // A run that spent extra memory for speed and stopped for memory measured one thing: those settings need at least what it reached, or the
    // limit it stopped at. Kept as a stop (exportOptions.ts `stopped`), so the next export of its kind on this PC is built frugal at once while
    // that is more than the PC can give it (render.ts `planned`). Whatever happens next: the restart, a refusal, the person's Try again.
    const stopBytes =
      limit && spec.extraMemory && !spec.copyOf && spec.meta?.calibration
        ? anchorBytes(limit, facts.residentPeakBytes ?? null, facts.residentLimitBytes ?? null)
        : null;
    if (stopBytes !== null && spec.meta?.calibration)
      useExportJob.getState().rememberCalibration({
        ...spec.meta.calibration,
        settings: "extra_memory",
        stopped: true,
        elapsedSeconds: 0,
        finalBytes: 0,
        memoryBytes: stopBytes,
        temporaryBytes: null,
      });
    const story = spec.story;
    if (story) {
      if (limit && limit !== "other")
        story.trace.record(
          "guard_tripped",
          limit === "os" ? "os_refusal" : limit,
          mibBand(facts.residentPeakBytes) ?? 0,
          mibBand(facts.residentLimitBytes) ?? 0,
        );
      story.trace.record(
        "outcome",
        outcome.status,
        Math.round(outcome.elapsedMs / 1000),
        // How far along the export was when it ended: one of the two facts the held disclosure covers (rule E3b-18).
        SEND_RESTART_FACTS ? Math.min(100, Math.max(0, Math.round(outcome.percentDone ?? 0))) : 0,
      );
    }
    const engine = spec.meta?.calibration?.engine;
    const choice = spec.meta?.choice;
    const { reportExport } = await import("../api/exportEvents");
    await reportExport({
      status: outcome.status,
      operation: spec.copyOf ? "copy" : "render",
      readiness: spec.meta?.readiness ?? "unknown",
      duration_s: spec.meta?.duration_s ?? 0,
      size_bytes: size,
      elapsed_ms: outcome.elapsedMs,
      active_ms: activeMs,
      recovered: outcome.recovered === true,
      width: spec.meta?.project_width ?? spec.meta?.width ?? 0,
      height: spec.meta?.project_height ?? spec.meta?.height ?? 0,
      fps: spec.meta?.fps ?? 0,
      quality: spec.meta?.quality ?? "",
      warnings: outcome.warnings,
      error: outcome.error,
      project_id: spec.meta?.project_id ?? "",
      visual_layers: spec.meta?.visual_layers,
      owner: spec.owner ?? spec.meta?.owner,
      ...(story ? { trace: story.trace.snapshot() } : {}),
      // The report has two engines only: an export drawn in segments (its local population `segments-v1`) runs as a plain step sequence on the
      // one-pass engine's backend and is reported as one pass, as it was before its runs were measured apart. A value of its own would be a
      // new fact sent to the server.
      ...(engine
        ? { engine: (engine === "partition-pipes-v1" ? "streamed" : "one_pass") as ExportEngine }
        : {}),
      ...(limit ? { limit } : {}),
      ...(choice
        ? {
            ...(isReportedEncoder(choice.encoder) ? { encoder: choice.encoder } : {}),
            ...(choice.chip && isReportedChip(choice.chip) ? { chip: choice.chip } : {}),
            mode_reason: choice.reason,
          }
        : {}),
      ...(spec.startedBy ? { started_by: spec.startedBy } : {}),
      peak_resident_mib: mibBand(facts.residentPeakBytes),
      peak_commit_mib: mibBand(facts.commitPeakBytes),
      resident_limit_mib: mibBand(facts.residentLimitBytes),
      commit_limit_mib: mibBand(facts.commitLimitBytes),
      ram_total_gib: story?.ramTotalGib,
      ram_free_gib: story?.ramFreeGib,
      longest_gap_s: story?.longestGapS,
    });
  } catch {
    /* telemetry is never worth disturbing a finished export over */
  }
}

/** Tests only. */
export function __resetExportQueue(): void {
  stories.clear();
  longRuns.clear();
  onThePc.clear();
  retries.clear();
  keptFilms.clear();
  reserved.clear();
  keptNames.clear();
  unconfirmed.clear();
  inflight.clear();
  beacons.clear();
  controllers.clear();
  deliveryPorts.clear();
  restartGaps.clear();
  heldFailures.clear();
  cancelAsked.clear();
  restartLog.length = 0;
  attempts.reset();
  awaiting.reset();
  __resetAdmission3c();
  __resetHelp3c();
  records.length = 0;
  snapshot = [];
  setExportsBusy(false);
  listeners.clear();
  queueTail = Promise.resolve();
  copyTail = Promise.resolve();
  batches.clear();
  __resetPreparations();
}

/** Record the job, queue the encode, and return immediately. */
export async function submitExport(spec: ExportSpec): Promise<ExportSubmission> {
  return (await submitExports([spec]))[0];
}

/** What the pre-start check found, measured now. */
interface Preflight {
  picture: PreflightPicture;
  /** Whether the room for the files is established (the readiness the export records). */
  storageReady: boolean;
}

/** The smallest of the numbers that are known, or null when none is. */
function least(values: ReadonlyArray<number | null>): number | null {
  const known = values.filter((value): value is number => value !== null);
  return known.length > 0 ? Math.min(...known) : null;
}

/** The size and layers of what an export renders: the project's own numbers when the plan captured them, else what its
 *  telemetry describes. */
function workloadOf(spec: ExportSpec): RenderWorkload {
  return (
    spec.workload ?? {
      width: spec.meta?.project_width ?? spec.meta?.width ?? 0,
      height: spec.meta?.project_height ?? spec.meta?.height ?? 0,
      fps: spec.meta?.fps ?? 0,
      durationSeconds: spec.meta?.duration_s ?? 0,
      visualClips: 0,
      captionClips: 0,
      audioClips: 0,
      peakVisualLayers: spec.meta?.visual_layers ?? 0,
      peakMediaLayers: 0,
    }
  );
}

/** The workload an export's estimate is read under: its own ({@link workloadOf}) at the size it draws its timeline at (ExportSpec `drawn`, a
 *  Fast export drawn at its delivered size), which is the size its run is learned under (render.ts `calibrationWorkloadOf`). Every other export
 *  reads {@link workloadOf}, as before. The check of what ArtDaddy was tested with still reads the project's own numbers ({@link workloadOf}). */
function calibratedWorkloadOf(spec: ExportSpec): RenderWorkload {
  const own = workloadOf(spec);
  return spec.drawn ? { ...own, width: spec.drawn.width, height: spec.drawn.height } : own;
}

/** What an export is estimated to take and to use, from this PC's own history where it has some and a guess where it has
 *  not. The ONE reading of the estimate: the pre-start check and the expectation the export is admitted with both come
 *  from here, so what a person was told before it started and what the card says while it runs cannot disagree. Nothing
 *  for an export no plan describes (a copy). With the new estimate on, the time is the honest one (see estimateAdmission.ts):
 *  the sizes and the memory are still 0.27.0's. `legacy` is 0.27.0's figures alone (see {@link estimateOf}). `estimates` and `legacy`
 *  are decision estimates (exportOptions.ts `estimateExport`): the check, its questions and the restart read them. `shown` is what a
 *  person reads of the same export (the window, the card, the assistant, the help banner, and a call's question about a long export):
 *  this PC's corrected time (`shownEstimate`), or the honest one where the new estimate is on, which is already both. */
function estimateRead(spec: ExportSpec): {
  estimates: ExportEstimates;
  read: Admission3c;
  legacy: ExportEstimates;
  shown: ExportEstimates;
} {
  const descriptor = spec.meta?.calibration;
  if (!descriptor) {
    const none = { memoryBytes: null, temporaryBytes: null, finalBytes: null, seconds: null };
    return { estimates: none, read: NOT_ADMITTED_3C, legacy: none, shown: none };
  }
  const workload = calibratedWorkloadOf(spec);
  const history = useExportJob.getState().calibrations;
  const legacy = estimateExport(
    workload,
    descriptor.output,
    descriptor.quality,
    descriptor.engine,
    history,
    descriptor.encoder,
  );
  const honest = withHonestTime(legacy, {
    workload,
    output: descriptor.output,
    quality: descriptor.quality,
    engine: descriptor.engine,
    encoder: descriptor.encoder,
    rung: descriptor.rung,
  });
  return {
    ...honest,
    legacy,
    shown: honest.read.v2
      ? honest.estimates
      : shownEstimate(
          workload,
          descriptor.output,
          descriptor.quality,
          descriptor.engine,
          history,
          descriptor.encoder,
        ),
  };
}

/** What the pre-start check judges an export on. An export the app starts again by itself is judged on 0.27.0's own
 *  figure for its time: the hard warning that it cannot finish inside the PC's execution limit reads it as it always did
 *  (the honest one prices the gentler setting, or the slower encoder after a chip failure, it goes to). Its time raises
 *  no heads-up whatever the figure ({@link raisedFor}). Its card and the assistant still say the honest time (the record
 *  is made from {@link estimateRead}).
 *  `shown`: the time a person reads of this export, which the Export window shows before it is pressed; a call's heads-up
 *  about the time needs it too (see {@link measurePreflight}).
 *  `sure`: whether that time may be said without "a rough guess": it comes from enough of this PC's exports of exactly its
 *  kind, the one rule the Export dialog's line also says its time by (exportOptions.ts `sureOfKind`). The honest estimate,
 *  held off in this build, keeps its own meaning: its basis. All come from ONE reading of the estimate, so the check reads
 *  it once per export, as it did before the words had a label (an estimate that fails to be worked out stops the check where
 *  it always did, and the admission's own reading is the next one). */
function estimateOf(spec: ExportSpec): {
  estimates: ExportEstimates;
  shown: ExportEstimates;
  sure: boolean;
} {
  const { estimates, legacy, read, shown } = estimateRead(spec);
  const auto = spec.restart?.kind === "auto";
  const descriptor = spec.meta?.calibration;
  const sure = !descriptor
    ? false
    : !auto && read.v2
      ? estimates.secondsGuessed !== true
      : sureOfKind(
          calibratedWorkloadOf(spec),
          descriptor.output,
          descriptor.quality,
          descriptor.engine,
          useExportJob.getState().calibrations,
          descriptor.encoder,
        );
  return { estimates: auto ? legacy : estimates, shown, sure };
}

/** A heads-up about an export's time, which the window never asks: it has just shown the time. */
const isHeadsUp = (reason: ExportPreflightReason): boolean =>
  reason === "long" || reason === "slow";

/** What the check found for one export, as far as it may be raised. A copy renders nothing: it has no size, rate or length to be outside what ArtDaddy was
 *  tested with (its zero workload is "unknown", not "huge"), so that finding is not raised for it. An export the app starts again by itself is the same
 *  export carrying on, and nobody is there to answer: a heads-up about its time ("long", "slow") would be a question, and a question refuses it, over a
 *  figure that is not the one the first attempt was judged on (the gentler setting, the slower encoder, 0.27.0's guess), so it raises none, whatever
 *  figure it is judged on. The hard warning on time (`execution_limit`) is not one of those heads-ups and is raised as before. */
function raisedFor(
  spec: ExportSpec,
  reasons: readonly ExportPreflightReason[],
): readonly ExportPreflightReason[] {
  let raised = reasons;
  if (spec.copyOf) raised = raised.filter((reason) => reason !== "outside_promise");
  if (spec.restart?.kind === "auto") raised = raised.filter((reason) => !isHeadsUp(reason));
  return raised;
}

/** Measure the PC and the requested exports and say what the check found. Everything is read afresh,
 *  so closing programs or freeing space between two calls really counts. */
async function measurePreflight(
  specs: readonly ExportSpec[],
  refuse: (status: "cancelled" | "declined" | "blocked") => Promise<never>,
): Promise<Preflight> {
  const checks: ExportAssessment[] = [];
  const snapshots: ExportResources[] = [];
  const sure: boolean[] = [];
  /** For a call, the time the window shows for each export; null for the window's own request. */
  const windowTimes: Array<ExportEstimates | null> = [];
  for (const spec of specs) {
    if (spec.submissionSignal?.aborted || !spec.store.sessionLive()) return refuse("cancelled");
    const resources = await resolveExportResources(spec.destPath, spec.submissionSignal);
    snapshots.push(resources);
    spec.story?.noteMachine(resources);
    const workload = workloadOf(spec);
    const descriptor = spec.meta?.calibration;
    const judged = estimateOf(spec);
    const estimates = judged.estimates;
    const shown = spec.via === "menu" ? null : judged.shown;
    windowTimes.push(shown);
    sure.push(judged.sure);
    // The plan the check reads is the one of the rung the command was CAPTURED at (it cannot change now). It holds no export for
    // memory (the owner, 16 Dec 2026: "dont pause exports on low memory, let the pc handle it"); it says only whether this PC measured
    // anything like the export. A command that spends no extra memory for speed is read with what today's command measured (render.ts
    // `planned`).
    const memoryPlan =
      descriptor && exportFlag("plan_rung")
        ? (() => {
            const captured = rungOf(spec.meta?.plan?.rung);
            return planRung({
              samples: peakSamples(
                calibratedWorkloadOf(spec),
                descriptor.output,
                descriptor.quality,
                descriptor.engine,
                useExportJob.getState().calibrations,
                descriptor.encoder,
              ).filter((sample) => spec.extraMemory === true || sample.settings === undefined),
              freeBytes: resources.available_memory_bytes,
              minRung: captured,
              maxRung: captured,
            });
          })()
        : undefined;
    const check = assessExport(workload, resources, estimates, resources.budgets, memoryPlan);
    // The check reads the slowest run. A call's heads-up about the time must hold on the window's time too, or the call is
    // asked what the window would not be for the same project (art-daddy/artdaddy#255).
    checks.push(
      shown?.seconds != null && check.reasons.some(isHeadsUp)
        ? {
            ...assessExport(
              workload,
              resources,
              { ...estimates, seconds: Math.min(estimates.seconds!, shown.seconds) },
              resources.budgets,
              memoryPlan,
            ),
            estimates: check.estimates,
          }
        : check,
    );
  }
  if (specs.some((spec) => spec.submissionSignal?.aborted || !spec.store.sessionLive()))
    return refuse("cancelled");
  const reasons = new Set(checks.flatMap((check, index) => raisedFor(specs[index], check.reasons)));
  // What is known is the least the request needs, and each drive is compared with what the request puts on that drive. Most exports run as
  // one command, which has no working files of its own, and a copy from the library has no size here: what nothing has measured counts as
  // nothing, so it keeps no drive from being compared with the rest and takes no blame, for the working files' limit neither
  // (art-daddy/backlog#86).
  const exports = checks.map(({ estimates: { finalBytes, temporaryBytes } }, index) => ({
    finalBytes,
    temporaryBytes,
    resources: snapshots[index],
  }));
  const needed = roomNeeded(exports);
  const short = drivesShort(exports, needed);
  if (short.destination >= 0 || short.scratch >= 0) reasons.add("disk_shortage");
  const working = exports.reduce(
    (total, { finalBytes, temporaryBytes }) =>
      temporaryBytes === null ? total : total + (finalBytes ?? 0) + temporaryBytes,
    0,
  );
  if (snapshots.some(({ budgets }) => working > (budgets.temporaryBytes ?? Infinity)))
    reasons.add("temporary_limit");
  const storageReady = !["disk_unknown", "disk_shortage", "temporary_limit"].some((reason) =>
    reasons.has(reason as (typeof checks)[number]["reasons"][number]),
  );
  // The export the question is about: the first whose file does not fit, else whose working files do not, else the first.
  const asked = Math.max(0, short.destination < 0 ? short.scratch : short.destination);
  const known = exports.some((one) => one.finalBytes !== null || one.temporaryBytes !== null);
  const { scratch_volume: workingDrive, destination_volume: savingDrive } = snapshots[asked];
  const apart =
    workingDrive !== undefined && savingDrive !== undefined && workingDrive !== savingDrive;
  // A notice that only says an export is long says the window's time; one about anything else keeps the check's, as the
  // window's own notice does. (The space questions say no time.)
  const problem = [...reasons].some(
    (reason) => isKnownProblem(reason) && reason !== "disk_shortage",
  );
  const said = checks.map((check, index) => {
    const shown = problem ? null : windowTimes[index];
    return shown?.seconds != null ? shown : check.estimates;
  });
  const seconds = said.every((one) => one.seconds !== null)
    ? said.reduce((total, one) => total + one.seconds!, 0)
    : null;
  return {
    storageReady,
    picture: {
      via: specs[0].via ?? (specs[0].origin ? "chat" : "other"),
      count: specs.length,
      reasons,
      spaceNeededBytes: known ? needed[asked].destination : null,
      ...(known && apart ? { scratchNeededBytes: needed[asked].scratch } : {}),
      destinationFreeBytes:
        short.destination < 0
          ? least(snapshots.map((snapshot) => snapshot.destination_free_bytes))
          : snapshots[asked].destination_free_bytes,
      scratchFreeBytes: least(snapshots.map((snapshot) => snapshot.scratch_free_bytes)),
      destinationShort: short.destination >= 0,
      scratchShort: short.scratch >= 0,
      drive: driveOf(specs[asked].destPath),
      movable: specs.length === 1 && specs[0].movable === true,
      seconds,
      // The shown estimate says "a guess" of anything its kind did not measure; "from the size" is only its basis "guess".
      secondsGuessed: said.some((one) =>
        one.basis ? one.basis === "guess" : one.secondsGuessed === true,
      ),
      secondsSure: sure.every(Boolean),
      executionLimitSeconds: least(snapshots.map((snapshot) => snapshot.budgets.executionSeconds)),
    },
  };
}
/** How many times one request may be asked before it is refused. A person can press Continue as often
 *  as they like; a program answering for them must not loop for ever. */
const MAX_QUESTION_ROUNDS = 100;

/** The heads-up (a `notice` question) each request's person saw and continued past, as the bits of its reasons (the question's
 *  own band), by the request's story. An export the app starts again by itself carries them, so it is not asked about what the
 *  person was already told; any reason that is not in them is new, and the restart is refused. */
const noticesContinued = new WeakMap<ExportStory, number>();
function noteNoticeContinued(specs: readonly ExportSpec[], question: ExportQuestion): void {
  if (question.kind !== "notice") return;
  for (const spec of specs)
    if (spec.story)
      noticesContinued.set(spec.story, (noticesContinued.get(spec.story) ?? 0) | question.bands.m);
}

/** The shortages each request was started despite, by the request's story, written as its confirmation lets it in: the kinds of question (the
 *  file's room, the working space) its person answered with Start anyway, or with the message box's Continue (the box has no Start anyway, and
 *  its Continue starts the export as it is), and the kinds the request carried in (a move to another folder, the attempt the app started again).
 *  An export the app starts again by itself carries them (exportAttempts.ts `RestartLink.waived`): it is the same export, so the person's choice
 *  is not asked again, and undone, by a restart that may ask nobody. */
const startedAnyway = new WeakMap<ExportStory, readonly ExportQuestionKind[]>();
function noteStartedAnyway(
  specs: readonly ExportSpec[],
  waived: ReadonlySet<ExportQuestionKind>,
): void {
  for (const spec of specs) {
    if (!spec.story) continue;
    if (waived.size > 0) startedAnyway.set(spec.story, [...waived]);
    else startedAnyway.delete(spec.story);
  }
}

/** One signal for a request of several exports: it aborts when any of theirs does. */
function requestSignal(specs: readonly ExportSpec[]): AbortSignal | undefined {
  const signals = specs
    .map((spec) => spec.submissionSignal)
    .filter((signal): signal is AbortSignal => signal !== undefined);
  if (signals.length <= 1) return signals[0];
  const joined = new AbortController();
  for (const signal of signals) {
    if (signal.aborted) joined.abort();
    else signal.addEventListener("abort", () => joined.abort(), { once: true });
  }
  return joined.signal;
}

/** Put a question to the person in the dialog and wait. The story of every export in the request
 *  says which screen it was, how big the problem was, who answered and how long it took. */
async function askInDialog(
  specs: readonly ExportSpec[],
  question: ExportQuestion,
): Promise<QuestionOutcome> {
  for (const spec of specs)
    spec.story?.trace.record("dialog_shown", question.code, question.bands.n, question.bands.m);
  const outcome = await askQuestion(question, {
    projectDir: specs[0].store.projectDir,
    signal: requestSignal(specs),
    // The box is only ever on a question about a request of one export, whose folder it is.
    ...(question.folderBox ? { folderNow: folderOf(specs[0].destPath) } : {}),
    onIgnored: (answer, by, winner) => {
      for (const spec of specs)
        spec.story?.trace.record(
          "answer_ignored",
          answer,
          ANSWERER_CODE[by],
          ANSWERER_CODE[winner],
        );
    },
  });
  for (const spec of specs)
    spec.story?.trace.record(
      "dialog_choice",
      outcome.answer === "aborted" || outcome.answer === "unavailable"
        ? "dismiss"
        : "folder" in outcome && outcome.folder !== undefined
          ? "browse"
          : outcome.answer,
      Math.round(outcome.waitedMs / 1000),
      ANSWERER_CODE[outcome.by],
    );
  return outcome;
}

/** The same question as a native message box, for when no dialog is mounted to ask it. A native box
 *  has two buttons and cannot be closed from code, so it is asked once and never repeats. */
async function askNatively(
  specs: readonly ExportSpec[],
  question: ExportQuestion,
): Promise<"continue" | "cancel" | "unavailable"> {
  for (const spec of specs)
    spec.story?.trace.record("dialog_shown", question.code, question.bands.n, question.bands.m);
  const started = Date.now();
  const { message, warning } = questionAsText(question);
  const decision = await confirmExport(message, warning);
  for (const spec of specs)
    spec.story?.trace.record(
      "dialog_choice",
      decision === "continue" ? "continue" : decision === "cancel" ? "cancel" : "dismiss",
      Math.round((Date.now() - started) / 1000),
      ANSWERER_CODE.dialog,
    );
  return decision;
}

/** Check the request before anything is admitted, and ask the person about what they can fix: not
 *  enough room on a drive, a heads-up. Never about memory (the owner, 16 Dec 2026). One question at a time,
 *  and after *Continue* on a space question the PC is measured again, so freeing space really counts and a
 *  repeat is the same question with the new numbers. Resolves with whether the
 *  room for the files is established; throws {@link ExportRequestError} when nothing may start. A request asked over
 *  MCP (`lane`) has its caller answered the moment it first asks the person, and goes on waiting without the call
 *  (exportAwaiting.ts).
 *
 *  It is also the queue's door for the server's switches that shape a command (ExportSpec `replan`): every export, from the menu, the chat,
 *  MCP, Try again or the app's own restart, is admitted through here and handed to the app process at once after it, so a plan a switch took
 *  away since it was built (planned, or held by a question here) is built again on the same snapshot before the PC is measured for it, and
 *  once more as the request is let through; one built again is measured again before it is admitted, and a heads-up the person already
 *  continued past is not put again about it. `specs` is replaced in place. */
async function confirmExportRequest(specs: ExportSpec[], lane?: Lane): Promise<boolean> {
  const refuse = async (status: "cancelled" | "declined" | "blocked"): Promise<never> => {
    throw new ExportRequestError(
      status === "blocked"
        ? "export could not be confirmed; no job was submitted"
        : "export cancelled before submission",
      [],
      status,
      specs[0].workload,
      specs[0].story,
    );
  };
  const stopped = () =>
    specs.some((spec) => spec.submissionSignal?.aborted || !spec.store.sessionLive());
  // Whether a plan of the request was built again for the switches: from then on, a heads-up the person already continued past says nothing new.
  let replanned = false;
  /** Builds again, in place, every plan of the request a switch no longer allows as it was built (ExportSpec `replan`), keeping what the queue
   *  gave the request (its owner and its story). True when one was. */
  const replan = async (): Promise<boolean> => {
    let any = false;
    for (let index = 0; index < specs.length; index++) {
      const spec = specs[index];
      if (!spec.replan) continue;
      let next: ExportSpec | null;
      try {
        next = await spec.replan();
      } catch {
        return refuse(stopped() ? "cancelled" : "blocked");
      }
      if (!next) continue;
      specs[index] = {
        ...next,
        ...(spec.owner ? { owner: spec.owner } : {}),
        dependencies: [...next.dependencies],
        ...(next.meta ? { meta: structuredClone(next.meta) } : {}),
        ...(next.workload ? { workload: structuredClone(next.workload) } : {}),
        story: spec.story,
      };
      any = true;
    }
    if (any) replanned = true;
    return any;
  };
  // Over MCP, the person is about to be asked: the caller is answered now with the ids its files will be admitted under,
  // and from here the request no longer follows the call, so the question stays until the person answers it.
  const waitOnPerson = (question: ExportQuestion): void => {
    if (!lane) return;
    awaiting.ask(
      lane,
      specs.map((spec) => ({
        filename: spec.filename,
        operation: spec.copyOf ? ("copy" as const) : ("render" as const),
      })),
      question.title,
    );
  };
  // The plan's choice is part of every export's story, once, before anything is asked.
  for (const spec of specs) {
    const plan = spec.meta?.plan;
    if (plan && spec.story)
      spec.story.trace.record(
        "plan_chosen",
        RUNG_NAMES[rungOf(plan.rung)],
        bandOf(plan.predicted_bytes ?? null),
        bandOf(plan.free_bytes ?? null),
      );
    if (spec.meta?.choice && spec.story) recordChoice(spec.story, spec.meta.choice);
  }
  // What the person already waived with *Start anyway*: not asked again in this request, nor in the one that starts again at a folder they
  // chose (a move carries what was waived before it), nor in an attempt the app starts again by itself (its link carries what the attempt it
  // continues was started despite).
  const waived = new Set<ExportQuestionKind>([
    ...(specs[0].waived ?? []),
    ...(specs[0].restart?.waived ?? []),
  ]);
  // The request is let in: what it was started despite is kept for an automatic restart of it.
  const admitted = (ready: boolean): boolean => {
    noteStartedAnyway(specs, waived);
    return ready;
  };
  for (let round = 0; round < MAX_QUESTION_ROUNDS; round++) {
    await replan();
    const { picture, storageReady } = await measurePreflight(specs, refuse);
    const continued = specs[0].story ? (noticesContinued.get(specs[0].story) ?? 0) : 0;
    const questions = planQuestions(picture, waived).filter(
      (question) =>
        !(replanned && question.kind === "notice" && (question.bands.m & ~continued) === 0),
    );
    // The request is let through as the switches stand now; a plan built again is measured again first.
    if (questions.length === 0) {
      if (await replan()) continue;
      return admitted(storageReady);
    }
    // An export the app starts again by itself asks nobody anything: no one may be there (an assistant started it), and a
    // question means the room it bet on is not there. It is a refusal, and the first attempt's plain failure stands. Not asked,
    // so no refusal: a shortage the person chose to start the attempt it continues despite (in `waived`, above), and a heads-up
    // whose every reason the person already continued past in that attempt: it is not a shortage and nothing in it is new.
    // (Its time raises none of its own: see raisedFor.)
    if (specs[0].restart?.kind === "auto") {
      const seen = specs[0].restart?.noticesAnswered ?? 0;
      const nothingNew = questions.every(
        (question) => question.kind === "notice" && (question.bands.m & ~seen) === 0,
      );
      if (!nothingNew) return refuse("declined");
      if (await replan()) continue;
      return admitted(storageReady);
    }
    if (!hostMounted()) {
      for (const question of questions) {
        waitOnPerson(question);
        const decision = await askNatively(specs, question);
        if (stopped()) return refuse("cancelled");
        if (decision === "cancel") return refuse("declined");
        if (decision === "unavailable") return refuse("blocked");
        noteNoticeContinued(specs, question);
        // The box has no Start anyway: its Continue on a shortage starts the export as it is, the same choice.
        if (question.kind !== "notice") waived.add(question.kind);
      }
      if (await replan()) continue;
      return admitted(storageReady);
    }
    const question = questions[0];
    waitOnPerson(question);
    const outcome = await askInDialog(specs, question);
    if (stopped()) return refuse("cancelled");
    switch (outcome.answer) {
      case "cancel":
        return refuse("declined");
      case "aborted":
        return refuse("cancelled");
      case "unavailable":
        return refuse("blocked");
      case "start_anyway":
        waived.add(question.kind);
        break;
      case "continue":
        // A notice is a heads-up, not a shortage: nothing to measure again, unless a plan was built again while it was up.
        if (question.kind === "notice") {
          noteNoticeContinued(specs, question);
          if (await replan()) continue;
          return admitted(storageReady);
        }
        // The person chose another folder for the video: this request ends here and the caller starts it
        // again there. Checked after the request's own stop, above, so a request that was stopped as the
        // answer arrived is cancelled, not moved.
        if (question.folderBox && "folder" in outcome && outcome.folder !== undefined)
          throw new ExportMoveRequest(
            outcome.folder,
            specs[0].story,
            specs[0].workload,
            // The room for the file is a new question at the new folder; what else was waived stays waived.
            [...waived].filter((kind) => kind !== "output_space"),
          );
        break;
    }
  }
  return refuse("blocked");
}

export async function submitExports(request: readonly ExportSpec[]): Promise<ExportSubmission[]> {
  if (!request.length || request.length > 50)
    throw new Error("one export request must contain between 1 and 50 files");
  // Which of the exporter's safety behaviours the server has switched off: asked beside the export, never
  // waited for. What it says applies from the next decision (a stall stop reads it at every tick).
  void refreshExportFlags();
  // Decided now, before the first await: the confirmation, the native admission and the render all
  // take time, and the signed-in account can change in any of them.
  const owner = exportOwnerNow();
  const specs = request.map((spec) => ({
    ...spec,
    ...(spec.owner || owner ? { owner: spec.owner || owner } : {}),
    dependencies: [...spec.dependencies],
    ...(spec.meta ? { meta: structuredClone(spec.meta) } : {}),
    ...(spec.workload ? { workload: structuredClone(spec.workload) } : {}),
    story: spec.story ?? new ExportStory(),
  }));
  // The story starts with who asked, and whether this is a second try of one that failed. A request that
  // starts again at a folder the person chose arrives with the story it already has: it is the same request,
  // told once.
  for (const spec of specs) {
    if (spec.story.trace.has("requested")) continue;
    spec.story.trace.record("requested", spec.via ?? (spec.origin ? "chat" : "other"));
    if (spec.retry) {
      const automatic = spec.restart?.kind === "auto";
      // The restarted export's report says the app started it again (`app`), once the owner has approved that disclosure
      // (rule E3b-18): until then nothing of the restart is in the report. The person's own Try again is as it was.
      if (!automatic || SEND_RESTART_FACTS)
        spec.story.trace.record(
          "retry",
          automatic ? "app" : spec.retry.moved ? "browse" : "try_again",
          spec.retry.from,
          automatic ? (spec.restart?.meta.route ?? spec.retry.to) : spec.retry.to,
        );
    }
  }
  const destinations = new Set<string>();
  const projectDir = specs[0].store.projectDir;
  for (const spec of specs) {
    if (spec.store.projectDir !== projectDir)
      throw new Error("one export request belongs to one project");
    if (spec.stagePath === spec.destPath || !spec.store.canRename)
      throw new Error(
        "export requires atomic destination-volume staging; direct-output fallback is not supported",
      );
    const key = normalizeDest(spec.destPath);
    if (holds(key) || destinations.has(key))
      throw new Error("export destination is already reserved");
    destinations.add(key);
  }
  // The request is being asked its questions: the PC's speed check stops, and does not start, until it is admitted or refused.
  const asking = beginExportAsk();
  // A request asked over MCP (exportAwaiting.ts): every file of it carries its lane's signal.
  const lane = awaiting.laneOf(specs.map((spec) => spec.submissionSignal));
  const storageReady = await confirmExportRequest(specs, lane).finally(asking);
  const submitted: ExportSubmission[] = [];
  try {
    for (let index = 0; index < specs.length; index++) {
      // Admitted under the id its caller was given while it waited on the person, when it was given one.
      const given = lane ? awaiting.idOf(lane, index) : undefined;
      submitted.push(await admitExport(specs[index], storageReady, given));
      if (lane) awaiting.admitted(lane, index);
    }
  } catch (error) {
    const failed = specs[submitted.length];
    throw new ExportRequestError(
      error instanceof Error ? error.message : String(error),
      [...submitted],
      failed.submissionSignal?.aborted || !failed.store.sessionLive() ? "cancelled" : "blocked",
      failed.workload,
      failed.story,
    );
  }
  return submitted;
}

/** An export the app process refused as it was admitted, about the place its file was going (another program holds the old file
 *  there, say), made nothing: it gets the card's row all the same, with Try again and Save somewhere else. A Try again or a
 *  restart that is refused stays on the row it came from. */
function showRefused(spec: ExportSpec, jobId: string, error: unknown): void {
  const message = error instanceof Error ? error.message : String(error);
  if (!spec.startAgain || spec.retry || spec.restart) return;
  if (spec.submissionSignal?.aborted || !spec.store.sessionLive()) return;
  if (!canSaveElsewhere(failureOf(message).code)) return;
  records.push({
    job_id: jobId,
    filename: spec.filename,
    destPath: spec.destPath,
    projectDir: spec.store.projectDir,
    state: "failed",
    error: message,
    ...planOnRecord(spec.meta),
    canRetry: true,
    startedAt: Date.now(),
    endedAt: Date.now(),
  });
  retries.set(jobId, spec.startAgain);
  changed();
}

/** Admit one confirmed export. `given` is the job id its caller already holds (a request asked over MCP that waited on the
 *  person's yes, exportAwaiting.ts): the export is admitted under exactly that id, or not at all. */
async function admitExport(
  spec: ExportSpec,
  storageReady: boolean,
  given?: string,
): Promise<ExportSubmission> {
  spec = {
    ...spec,
    dependencies: [...spec.dependencies],
    ...(spec.meta ? { meta: { ...spec.meta } } : {}),
  };
  if (spec.stagePath === spec.destPath || !spec.store.canRename)
    throw new Error(
      "export requires atomic destination-volume staging; direct-output fallback is not supported",
    );
  const key = normalizeDest(spec.destPath);
  if (holds(key)) throw new Error("export destination is already reserved");
  const holder = `admitting-${++admissions}`;
  reserved.set(holder, key);
  let supervisor: JobSupervisor | null;
  try {
    supervisor = spec.supervisor ?? (await jobSupervisor());
  } catch (error) {
    reserved.delete(holder);
    throw error;
  }
  if (
    typeof window !== "undefined" &&
    (window.__TAURI_INTERNALS__ ?? window.__TAURI__) &&
    !supervisor?.delivery
  ) {
    reserved.delete(holder);
    throw new Error("desktop export requires the verified native delivery protocol");
  }
  if (supervisor) spec = { ...spec, supervisor };
  const port = supervisor?.delivery ?? localDeliveryPort(spec.store);
  let ledger: Ledger;
  try {
    // Opening the project's job ledger reads its file and the library's catalog: a check of the export's start, which the request's Cancel
    // ends with no deadline (exportReads.ts `checkForExport`); the ledger goes on opening, for the next request.
    ledger = await checkForExport(spec.submissionSignal, () => openProjectJobs(spec.store));
  } catch (error) {
    reserved.delete(holder);
    throw error;
  }
  // A supervised export lives as long as the app does, not the page: its record says so, or the
  // next page's ledger would call it interrupted while it is still running (jobLedger.ts).
  const session = spec.supervisor
    ? await spec.supervisor.launchId().catch(() => undefined)
    : undefined;
  let jobId = "";
  try {
    await runProjectMutation(
      spec.store.projectDir,
      "admit confirmed export",
      async (_document, lease) => {
        if (!spec.store.sessionLive() || spec.submissionSignal?.aborted)
          throw new Error("export belongs to a closed or cancelled request");
        lease?.assertCanCommit();
        if (spec.outputDirectory) {
          if (
            normalizeDest(spec.outputDirectory) !==
            normalizeDest(spec.destPath.replace(/[\\/][^\\/]+$/, ""))
          )
            throw new Error("export output folder differs from its captured destination");
          try {
            await spec.store.ensureDir(spec.outputDirectory);
          } catch (error) {
            throw new Error(
              `${FOLDER_REFUSAL}${spec.outputDirectory}: ${error instanceof Error ? error.message : String(error)}`,
            );
          }
          lease?.assertCanCommit();
        }
        jobId = await ledger.begin({
          kind: "export",
          tool: "export",
          label: `the export ${spec.filename}`,
          ...(session ? { session } : {}),
          ...(given ? { id: given } : {}),
        });
        if (given && jobId !== given)
          throw new Error("the export could not be admitted under the job id its caller was given");
        // The file a library export copies is resolved again here, after its record was begun: a check of the export's start, which the
        // request's Cancel ends with no deadline (exportReads.ts `checkForExport`), so a Cancel reaches the rollback below at once.
        // A kept film's copy reads the film's own file.
        const copyOf = spec.copyOf;
        const keptJob = keptJobOf(copyOf);
        const copyPath =
          keptJob !== null
            ? (keptFilms.get(keptJob)?.stagePath ?? null)
            : copyOf
              ? await checkForExport(spec.submissionSignal, () =>
                  spec.store.resolveMediaRef(copyOf),
                )
              : null;
        if (copyOf && !copyPath) throw new Error("copy export source is unavailable");
        lease?.assertCanCommit();
        await port.prepare(
          jobId,
          spec.store.projectDir,
          spec.stagePath,
          spec.destPath,
          spec.copyOf
            ? { kind: "copy", path: copyPath!, media_ref: spec.copyOf }
            : { kind: "render", paths: [...spec.dependencies] },
          spec.mayReplace,
          // The restart of an export drawn in segments replaces no file, and reads only what its first attempt read.
          spec.restart?.kind === "auto" && spec.restart.meta.reason === SEGMENTS_RESTART_REASON
            ? spec.restart.from
            : undefined,
        );
        lease?.assertCanCommit();
        if (!spec.store.sessionLive() || spec.submissionSignal?.aborted)
          throw new Error("export cancelled during native preparation");
        if (spec.meta) {
          spec.meta = {
            ...spec.meta,
            readiness: storageReady ? "ready" : "unknown",
            ...(spec.owner ? { owner: spec.owner } : {}),
          };
        }
        lease?.markCommitted();
      },
      { origin: spec.origin, signal: spec.submissionSignal },
    );
  } catch (error) {
    reserved.delete(holder);
    if (jobId) {
      const retired = await port.cancel(jobId).catch(() => false);
      if (retired) await port.complete(jobId).catch(() => false);
      await ledger.settle(jobId, {
        status:
          spec.submissionSignal?.aborted || !spec.store.sessionLive() ? "cancelled" : "failed",
        error: String(error),
      });
      showRefused(spec, jobId, error);
    }
    throw error;
  }
  // One export across attempts (exportAttempts.ts). A first attempt starts its chain, and the chain is told who started the
  // export: this is the one place a chain's starter is decided, because an attempt the app starts again carries no turn (the
  // export belongs to the queue) and answers its chain instead. One the app started again is linked to the attempt it
  // continues here, in the same synchronous run as its own admission and the failed row's retirement below: nothing is
  // awaited between "the new attempt exists" and "the old row is gone", so nobody sees both, or neither.
  let notLinked: string | null = null;
  if (spec.restart) {
    const linked = attempts.link(spec.restart.from, jobId, spec.restart.kind, spec.restart.meta);
    if (!linked.ok) notLinked = linked.why;
  } else attempts.begin(jobId, spec.origin ? "chat" : "elsewhere");
  if (notLinked !== null) {
    // A Cancel reached the gap, or the chain has no room for this attempt: the new export's intent is retired through the
    // normal path and nothing is left behind.
    reserved.delete(holder);
    const retired = await port.cancel(jobId).catch(() => false);
    if (retired) await port.complete(jobId).catch(() => false);
    await ledger.settle(jobId, {
      status: "cancelled",
      error: `the export was not started again (${notLinked})`,
    });
    throw new Error("export cancelled before it was started again");
  }
  reserved.delete(holder);
  reserved.set(jobId, key);
  deliveryPorts.set(jobId, port);
  controllers.set(jobId, new AbortController());
  // One file of a call that delivers several holds one place in that call's one wake. An attempt the app started again by itself
  // continues the place of the attempt it replaces (whose settle kept it open for it): the call is woken once, when the file
  // finally lands or fails, whichever attempt delivers it.
  const continued = spec.restart?.kind === "auto" ? spec.restart.batch : undefined;
  if (continued !== undefined) spec = { ...spec, batch: continued };
  else if (spec.batch) batchOf(spec.batch).open++;
  const queuePosition = Math.max(0, reserved.size - 1);
  if (spec.story) {
    stories.set(jobId, spec.story);
    if (queuePosition > 0) spec.story.trace.record("queued", "", queuePosition);
  }
  // What it is expected to take, for whoever is told about it: worked out once, here, and kept with the record.
  // It is information, so working it out can fail without stopping an export that has already been checked and
  // admitted.
  let expected: Expectation | undefined;
  let decisionSeconds: number | undefined;
  let admission: Admission3c = NOT_ADMITTED_3C;
  try {
    const read = estimateRead(spec);
    expected = expectationOf(read.shown) ?? undefined;
    decisionSeconds = expectationOf(read.estimates)?.seconds;
    admission = read.read;
  } catch {
    expected = undefined;
    decisionSeconds = undefined;
    admission = NOT_ADMITTED_3C;
  }
  records.push({
    job_id: jobId,
    filename: spec.filename,
    destPath: spec.destPath,
    projectDir: spec.store.projectDir,
    state: queuePosition === 0 ? "running" : "queued",
    ...planOnRecord(spec.meta),
    ...(spec.meta?.choice && spec.meta.choice.encoder !== "x264"
      ? { encoder: spec.meta.choice.encoder, reason: spec.meta.choice.reason }
      : {}),
    ...(expected ? { expected } : {}),
    ...(decisionSeconds !== undefined ? { decisionSeconds } : {}),
    ...(expected && admission.honest
      ? { estimate: admission.honest.estimate, estimateClass: admission.honest.pcClass }
      : {}),
    ...(spec.route ? { route: spec.route } : {}),
    ...(spec.meta ? { size: `${spec.meta.width}x${spec.meta.height}` } : {}),
    ...(spec.restart
      ? {
          attempt: attempts.attemptNumber(jobId),
          ...(spec.restart.meta.restarted ? { restarted: spec.restart.meta.restarted } : {}),
          ...(spec.restart.meta.reason ? { restartReason: spec.restart.meta.reason } : {}),
        }
      : {}),
    ...(spec.startAgain ? { canRetry: true as const } : {}),
    ...(spec.note ? { note: spec.note } : {}),
    startedAt: Date.now(),
  });
  // Its way to start again is there from its first moment: an export that fails at once is offered Try again, and the app's own
  // restart, like any other.
  if (spec.startAgain) retries.set(jobId, spec.startAgain);
  // The attempt this one continues is no longer shown or listed: the new attempt is the export now (the same synchronous run
  // as the link above).
  if (spec.restart) {
    const retired = records.findIndex((r) => r.job_id === spec.restart?.from);
    if (retired >= 0) records.splice(retired, 1);
    restartGaps.delete(attempts.publicId(jobId));
  }
  // Terminal rows are trimmed on ADMISSION rather than on settle, so a long session cannot grow
  // the list without bound while still keeping every finished export the user can currently see.
  let terminal = records.filter((r) => r.state !== "running" && r.state !== "queued").length;
  for (let i = 0; i < records.length && terminal > KEEP_TERMINAL; i++) {
    const s = records[i].state;
    if (s !== "running" && s !== "queued") {
      const [gone] = records.splice(i--, 1);
      forgetChainWithoutRows(gone.job_id);
      terminal--;
    }
  }
  // What was said about its time, noted locally, and what the pace log will be taught against when it ends.
  admitted3c(jobId, admission);
  changed();

  // The supervisor runs one export at a time itself, and keeps doing so with no page attached; in
  // the page alone, this queue does.
  const task = spec.copyOf
    ? (copyTail = copyTail.then(() => encode(spec, ledger, jobId, key)))
    : spec.supervisor
      ? encode(spec, ledger, jobId, key)
      : (queueTail = queueTail.then(() => encode(spec, ledger, jobId, key)));
  track(jobId, task);
  return { job_id: jobId, queue_position: queuePosition, ...(expected ? { expected } : {}) };
}

function track(jobId: string, task: Promise<unknown>): void {
  const activity: { task: Promise<unknown>; retry?: () => Promise<unknown> } = { task };
  const release = async () => {
    if (inflight.get(jobId) !== activity) return;
    inflight.delete(jobId);
    await activity.retry?.().catch(() => undefined);
  };
  activity.task = task.then(release, release);
  inflight.set(jobId, activity);
}

type Ledger = Awaited<ReturnType<typeof openProjectJobs>>;

/** How a run ended, before its file is committed. `checkFailed`: its error is the page's check of the finished file finding
 *  the picture broken ({@link ExportRunError.checkFailed}). `restartRefused`: it was the app's own restart of a failed export, refused as it
 *  was about to start ({@link RestartRefusedError}): nothing ran, and the failure it was started for is what shows ({@link settle}).
 *  `saveRefused`: the app process would not save the finished file, so its own record says how the export ended ({@link howItEnded}). */
interface RunOutcome {
  error: string | null;
  cancelled: boolean;
  stderrTail?: string;
  checkFailed?: boolean;
  /** The page's own check of the finished file failed: true when it could not be made (the app process then keeps the film), false
   *  when the check looked and found the file wrong. */
  unchecked?: boolean;
  restartRefused?: true;
  saveRefused?: true;
  warnings: string[];
}

async function encode(spec: ExportSpec, ledger: Ledger, jobId: string, key: string): Promise<void> {
  const startedAt = Date.now();
  // The same moment on the monotonic clock too, for what a person reads of this run's time (exportOptions.ts `paceSeconds`).
  const startMark = markClocks();
  const staged = spec.stagePath !== spec.destPath;
  const signal = controllers.get(jobId)?.signal ?? new AbortController().signal;
  const story = spec.story;
  // Who started the export, as its chain has had it since the first attempt was admitted: the same for every attempt of it,
  // and not the asking turn's, which an attempt the app started again does not carry.
  const startedBy = attempts.startedBy(jobId);

  const run: RunOutcome = { error: null, cancelled: false, warnings: [] };
  let finishActivity: (() => void) | null = null;
  let unfollow: (() => void) | undefined;
  let watchTimer: ReturnType<typeof setInterval> | undefined;
  let begun = false;
  // When the render ended, however it ended: the held-off honest estimate is taught that (estimateAdmission.ts), and not the file's
  // check and saving after it.
  let renderEndedAt: number | undefined;
  // From the render's end to the settling, which the estimate of earlier exports learns as part of the export's time: whether the PC
  // slept through it (art-daddy/backlog#366). Only for a run a watch followed; its timer goes when the export has settled.
  let afterRender: SleepWatch | undefined;
  let afterTimer: ReturnType<typeof setInterval> | undefined;
  // The export's turn has come (the supervisor started it, or it runs in the page): the story says
  // how long it waited, and a watch on its run starts. Once.
  const begin = (): void => {
    if (begun) return;
    begun = true;
    // From here this export shares the PC with whatever else is on it, and they with it.
    const beside = onThePc.size > 0;
    for (const other of onThePc.values()) {
      if (other.rendering) other.inRender = true;
      else other.afterRender = true;
    }
    onThePc.set(jobId, { rendering: true, inRender: beside, afterRender: false });
    patch(jobId, { ranAt: Date.now() });
    if (!story) return;
    const waited = Math.round(
      (Date.now() - (records.find((r) => r.job_id === jobId)?.startedAt ?? startedAt)) / 1000,
    );
    if (waited >= 1 && !spec.copyOf) story.trace.record("dequeued", "", waited);
    story.enter("preparing");
    if (spec.copyOf) return;
    // The card follows this export from now on: its stage as the story moves through it, its progress
    // as the reporters publish it. Ended when the export settles.
    useExportJob.getState().beginLive(jobId);
    story.onEnter = (stage) => useExportJob.getState().setLiveStage(jobId, stage);
    // Only a run the supervisor follows has progress to watch; one that runs in the page alone is never
    // asked about, because its silence is the page's not reporting, not the render standing still. The app never
    // stops an export for making no progress: when the rule fires it asks the person (No progress for N min: Keep
    // waiting / Stop), and only their cancel ends it (the owner, 2 Dec 2026, art-daddy/backlog#286). With
    // `stall_stop` or `idle_rule` off nothing is asked and nothing is stopped; the stall is only logged. Nothing stops an
    // export for running long either: at four hours of running the person is asked once whether to keep going (the owner,
    // 2 Dec 2026), and it runs on whatever they answer.
    const carried = longRuns.get(longRunKey(jobId));
    const noProgress = runQuestion((up) => useExportJob.getState().setLiveAsking(jobId, up));
    const fourHours = runQuestion((up) => useExportJob.getState().setLiveAskingLong(jobId, up));
    const stallPolicy = spec.supervisor
      ? {
          enforce: noProgressQuestionOn,
          idleRule: () => exportFlag("idle_rule"),
          onStall: noProgress.up,
          onCleared: noProgress.gone,
          longRun: {
            ranBeforeMs: carried?.ranMs ?? 0,
            keptGoing: carried?.keptGoing === true,
            onAsk: fourHours.up,
            onCleared: fourHours.gone,
          },
        }
      : undefined;
    story.watch = new RunWatch(
      story.trace,
      Math.max(0, (spec.meta?.duration_s ?? 0) * 1000),
      Date.now,
      () => story.enter("rendering"),
      stallPolicy,
      // A long export drawn in segments may run its steps side by side (render.ts `renderParallel`): each is watched for its own silence.
      spec.meta?.plan?.lean?.segmented === true,
    );
    // A sleep is a gap between two marks of the same clock, so the first mark is the run's start.
    noteWatchTick3c(jobId);
    watchTimer = setInterval(() => {
      story.watch?.tick();
      noteWatchTick3c(jobId);
      // What the processors are doing, and what of them is busy, for the card's line.
      useExportJob
        .getState()
        .setLiveBusy(jobId, story.watch?.busy() ?? null, story.watch?.busyParts() ?? []);
      // The slow banner reads the feed as it is now, including what the line above just said about the processors.
      noteHelpTick3c(jobId, {
        record: records.find((r) => r.job_id === jobId),
        feed: liveFeedOf(useExportJob.getState(), jobId),
      });
    }, WATCH_TICK_MS);
  };
  // The render ended, however it ended: the watch's last word, before the checks that follow it
  // (which take their own time and are not the render standing still).
  const endWatch = (): void => {
    if (watchTimer !== undefined) clearInterval(watchTimer);
    watchTimer = undefined;
    if (renderEndedAt === undefined) renderEndedAt = Date.now();
    const mine = onThePc.get(jobId);
    if (mine) mine.rendering = false;
    endHelp3c(jobId);
    if (story?.watch && story.longestGapS === undefined) {
      story.longestGapS = story.watch.finish();
      // What the estimate may learn from this run, as far as the render: the check and the saving that follow are part of the
      // export's time, and from here only a sleep of the PC is watched for in them.
      story.timedWork = story.watch.timedWork();
      const watching = new SleepWatch();
      afterRender = watching;
      afterTimer = setInterval(() => watching.tick(), WATCH_TICK_MS);
      // The hours this attempt ran count for the next attempt of the same export, should the app start it again.
      const key = longRunKey(jobId);
      const before = longRuns.get(key);
      longRuns.set(key, {
        ranMs: (before?.ranMs ?? 0) + story.watch.ranMs(),
        keptGoing: before?.keptGoing === true,
      });
    }
  };
  try {
    // Cancelled while still queued: never start an encode nobody is waiting for.
    if (signal.aborted) throw new Error("export cancelled");
    if (spec.supervisor)
      unfollow = spec.supervisor.subscribe(
        (v) => {
          if (v.id !== jobId) return;
          if (v.state === "running") {
            patch(jobId, { state: "running" });
            begin();
          } else if (v.state === "exited") {
            // The render process is over. What follows (the check that decodes the whole file, run
            // outside the supervisor and so silent, then the save) is not the render standing still,
            // and a cancel from here on happens while checking.
            endWatch();
            if (!v.killed && v.code === 0) story?.enter("checking");
          }
        },
        (id, chunk) => {
          if (id === jobId) story?.watch?.chunk(chunk);
        },
      );
    else {
      patch(jobId, { state: "running" });
      begin();
    }
    // An encode is the heaviest thing the app does and the likeliest moment to be killed for
    // memory; if the process dies here the crash marker will say so.
    finishActivity = beginSessionActivity("export");
    // Listed until it is renamed into place or removed, so a partial a crash or a quit leaves
    // behind is removed at the next launch (exportStaging.ts).
    if (staged) await recordStaging(spec.stagePath);
    if (signal.aborted) throw new Error("export cancelled");
    if (spec.copyOf) {
      const port = deliveryPorts.get(jobId);
      if (!port) throw new Error("copy delivery owner is missing");
      await port.copy(jobId);
    } else {
      try {
        run.warnings = (await spec.run(signal, jobId, spec.meta)).warnings ?? [];
      } finally {
        endWatch();
      }
    }
    if (signal.aborted) throw new Error("export cancelled");
    const port = deliveryPorts.get(jobId);
    if (!port) throw new Error("export delivery owner is missing");
    story?.enter("checking");
    await port.verify(jobId);
    if (signal.aborted) throw new Error("export cancelled");
  } catch (e) {
    // A killed ffmpeg reports its own confusing error; the reason the user needs is the cancel. Unless the
    // app stopped it for standing still before anyone cancelled: that is a failure, and says so.
    run.cancelled = signal.aborted;
    const stalledOut = run.cancelled ? story?.stalledOut : undefined;
    if (stalledOut) run.cancelled = false;
    run.error = run.cancelled
      ? "export cancelled"
      : stalledOut
        ? stalledMessage(stalledOut.kind, stalledOut.seconds)
        : e instanceof Error
          ? e.message
          : String(e);
    if (!run.cancelled && e instanceof ExportRunError) run.stderrTail = e.stderrTail;
    if (!run.cancelled && !stalledOut && e instanceof ExportRunError && e.checkFailed === true)
      run.checkFailed = true;
    if (!run.cancelled && !stalledOut && e instanceof ExportRunError && e.checkNotMade)
      run.unchecked = true;
    if (!run.cancelled && !stalledOut && e instanceof RestartRefusedError)
      run.restartRefused = true;
  } finally {
    unfollow?.();
    endWatch();
    finishActivity?.();
  }
  try {
    await settle({
      jobId,
      key,
      store: spec.store,
      destPath: spec.destPath,
      stagePath: spec.stagePath,
      filename: spec.filename,
      meta: spec.meta,
      ...(spec.extraMemory ? { extraMemory: true as const } : {}),
      owner: spec.owner,
      startedBy,
      startedAt,
      ledger,
      supervisor: spec.supervisor,
      copyOf: spec.copyOf,
      mayReplace: spec.mayReplace,
      batch: spec.batch,
      run,
      story,
      renderEndedAt,
      afterRender,
      startMark,
    });
  } finally {
    if (afterTimer !== undefined) clearInterval(afterTimer);
    onThePc.delete(jobId);
  }
}

interface Settle {
  jobId: string;
  key: string;
  store: ProjectStoreAccess;
  destPath: string;
  stagePath: string;
  filename: string;
  meta?: ExportSpec["meta"];
  /** Its command spent extra memory for speed ({@link ExportSpec.extraMemory}); absent for an adopted export, which does not know. */
  extraMemory?: true;
  /** The account that asked for the export (an adopted render carries it in `meta`). */
  owner?: string;
  /** Who started the export: its chain's own fact, the same for every attempt of it (exportAttempts.ts). An adopted export, whose chain
   *  did not survive the page, carries what its native record says. */
  startedBy: "chat" | "elsewhere";
  startedAt: number;
  /** Null when its project is not there: it has no record to write to, and no library that could take the file. */
  ledger: Ledger | null;
  /** Its project cannot be reached now: a saved file's record stays open, and a look that finds the project gives the file to the library. */
  projectAway?: true;
  supervisor?: JobSupervisor;
  copyOf?: string;
  /** {@link ExportSpec.mayReplace}; absent for an adopted export. */
  mayReplace?: true;
  batch?: string;
  run: RunOutcome;
  /** Its receipt, when an earlier launch already put the file in its place: the file is the person's now, wherever they took it since, so it is not
   *  published again. */
  saved?: ExportDelivery;
  /** False: its destination is not reserved for it, so there is nothing to let go. */
  holds?: boolean;
  /** What happened to this export so far, to be finished and reported (absent for an adopted one). */
  story?: ExportStory;
  /** A later launch of the app is finishing this export; see `finishAdopted`. */
  recovered?: boolean;
  /** When the render ended (absent for an adopted export, which only knows when it settles). */
  renderEndedAt?: number;
  /** Watches the PC from the render's end through the check and the saving, which the estimate learns as part of the export's time
   *  (absent for an export no watch followed). */
  afterRender?: SleepWatch;
  /** The export's start on both clocks ({@link markClocks}; absent for an adopted export, which no watch followed). */
  startMark?: ClockMark;
}

/** The name an export was saved under, when it is not the one asked for: a recovery, and the app's own restart, leave what they
 *  find at the destination as it was and save the export beside it (src-tauri jobs.rs `move_into_place`). */
function savedBeside(
  destPath: string,
  saved: ExportDelivery,
): { filename: string; destPath: string; note: string } | null {
  const filename = saved.dest_path.split(/[\\/]/).pop() ?? "";
  const cut = Math.max(destPath.lastIndexOf("/"), destPath.lastIndexOf("\\"));
  const asked = destPath.slice(cut + 1);
  if (!filename || !asked || filename === asked) return null;
  return {
    filename,
    destPath: `${destPath.slice(0, cut + 1)}${filename}`,
    note: (saved.restart_of ? restartSavedBesideNote : savedBesideNote)(asked, filename),
  };
}

/** How an export ended whose save was refused, by the app process's record of it: `kept`, its finished film is still with the app process, which would
 *  not give it up; `unknown`, the record cannot be read either. */
type Ending =
  | { is: "saved"; receipt: ExportDelivery }
  | { is: "kept"; receipt: ExportDelivery }
  | { is: "failed" | "cancelled" | "unknown" };

/** Asks the app process how an export ended, instead of asking it to save the file again. A record that is still open is asked to end as failed, which
 *  the app process refuses when the checked file is in its place after all (a record alone that says "publishing" does not say it landed), and for a
 *  finished film that nobody could check or move (`checked`: the page's own check could not be made). */
async function howItEnded(
  port: ExportDeliveryPort | undefined,
  id: string,
  checked?: { unchecked: boolean },
): Promise<Ending> {
  const failed = await (checked ? port?.fail(id, checked) : port?.fail(id))?.catch(() => false);
  if (failed) return { is: "failed" };
  const receipt = (await port?.list().catch(() => []))?.find((intent) => intent.id === id);
  if (receipt?.state === "published") return { is: "saved", receipt };
  if (receipt?.state === "failed" || receipt?.state === "cancelled") return { is: receipt.state };
  if (receipt?.producer_complete && ["prepared", "verified", "publishing"].includes(receipt.state))
    return { is: "kept", receipt };
  return { is: "unknown" };
}

/** Commit the file, then the project's records. The one path for an export this page ran and for
 *  one it adopted after a crash of the page, so both end exactly the same way. */
async function settle(x: Settle): Promise<void> {
  const delivery = deliveryPorts.get(x.jobId);
  // The first attempt's id and the restart this attempt was, for the wake: read before anything is awaited, because a row that is
  // dismissed while this settle is in flight forgets its chain.
  const publicId = attempts.publicId(x.jobId);
  const restartedAs = attempts.describe(x.jobId).restarted;
  // The failure held for this attempt when it is the app's own restart of a failed export (continueRestart), taken whatever the end: it is the
  // export's outcome when the restart was refused as it was about to start (RestartRefusedError, its switches turned off since it was decided),
  // which ran nothing, chose nothing and cannot have been the chip's fault, so nothing else is started by itself after it.
  const held = takeHeldFailure(x.jobId);
  const refused = x.run.restartRefused === true && !x.run.cancelled ? held : null;
  // What the card's feed said when the run ended, read before the feed is closed: the decision to start the export again
  // wants how much of the project had been produced.
  const live = x.story ? liveFeedOf(useExportJob.getState(), x.jobId) : null;
  // Committing by rename keeps the destination either untouched or complete. When the fs cannot
  // rename, the caller already pointed the encode at the destination and there is nothing to move.
  const staged = x.stagePath !== x.destPath;
  let { error, cancelled, stderrTail, saveRefused } = x.run;
  let saved: ExportDelivery | undefined;
  // The app process's record of the export stays open and a later look ends it: its film is kept, or nobody can say whether it was saved.
  let publicationPending = false;
  // The film was made and is whole, but could not be checked or saved: the app process keeps it, and Try again looks for it again.
  let kept = false;
  /** What the app process's check found in a kept film, when it was checked. */
  let keptIdentity = null as ExportDelivery["identity"];
  // This export is a kept film's copy (Save somewhere else): the row of that film.
  const copiedFrom = keptJobOf(x.copyOf);
  // Such a film holds its name against no export, unless its move is under way.
  let setAside = false;
  let warnings = x.run.warnings;
  let besideNote: string | undefined;
  if (!error && staged) {
    if (!delivery) error = "export delivery owner is missing";
    else
      try {
        x.story?.enter("saving");
        // An adopted export has no story to move the card along.
        if (!x.story) useExportJob.getState().setLiveStage(x.jobId, "saving");
        try {
          saved = x.saved ?? (await delivery.publish(x.jobId, x.mayReplace));
        } catch (e) {
          // The reply can be lost after the move: a checked file whose record says it is being saved, or is saved, is asked again.
          const receipt = (await delivery.list()).find((intent) => intent.id === x.jobId);
          if (
            !receipt?.identity ||
            (receipt.state !== "publishing" && receipt.state !== "published")
          )
            throw e;
          saved = await delivery.publish(x.jobId, x.mayReplace);
        }
      } catch (e) {
        error = e instanceof Error ? e.message : String(e);
        saveRefused = true;
      }
  }
  if (error && staged) {
    // The page's own check of the film says whether it was made: the app process keeps a film nobody could check.
    const checked =
      x.run.unchecked !== undefined && error === x.run.error && !cancelled
        ? { unchecked: x.run.unchecked }
        : undefined;
    const ending = await howItEnded(delivery, x.jobId, checked);
    // The app process may say by now that the film is at its destination after all (it could not be read right after the move): the
    // export is saved when the app process finds it there again.
    if (saveRefused && ending.is === "saved")
      saved = await delivery?.publish(x.jobId).catch(() => undefined);
    if (saved) error = null;
    else {
      // A Stop ends the check of a finished file, and the check's answer can be here before the Stop's own: the export was stopped, not refused.
      if (ending.is === "cancelled" && !refused && !x.story?.stalledOut) {
        cancelled = true;
        error = "export cancelled";
        stderrTail = undefined;
      }
      kept = !cancelled && ending.is === "kept";
      keptIdentity = !cancelled && ending.is === "kept" ? ending.receipt.identity : null;
      publicationPending =
        kept || (saveRefused === true && (ending.is === "saved" || ending.is === "unknown"));
      // Only a move under way keeps the name here: where the film may otherwise be at it (its partial gone), the app process,
      // which looks at each new export's start, refuses it (jobs.rs `set_aside`). A drive that is away comes back.
      setAside = kept && ending.is === "kept" && ending.receipt.state !== "publishing";
      if (saveRefused && ending.is === "unknown") error = UNSURE_SAVED;
      // Never leave a partial file where a finished export belongs. One that cannot be removed now
      // stays listed, for the next launch to remove.
      if (!publicationPending)
        await x.store.remove(x.stagePath).then(
          () => releaseStaging(x.stagePath),
          () => undefined,
        );
    }
  }
  const publishedIdentity = saved?.identity ?? null;
  if (saved) {
    await releaseStaging(x.stagePath);
    // An app process asked to replace nothing, to finish an export of an earlier launch, or to restart one drawn in parts, saves
    // the export beside a file it finds at the destination (src-tauri jobs.rs `move_into_place`): from here the export is the
    // file it was saved as, and the person, the assistant and the library are told why its name is not the one asked.
    const beside = savedBeside(x.destPath, saved);
    if (beside) {
      besideNote = beside.note;
      x = { ...x, filename: beside.filename, destPath: beside.destPath };
      warnings = [...warnings, besideNote];
      patch(x.jobId, { filename: x.filename, destPath: x.destPath, note: besideNote });
    }
  }
  // The file is saved, or the run is over: an export that starts from here does not share the PC with this one. What shared it with
  // this one is read now, for what a person is told of this PC's pace below.
  const shared = onThePc.get(x.jobId);
  onThePc.delete(x.jobId);
  // What the app process kept of a failed run (all it printed, its own word on how the encoder ended, and the evidence of the step it
  // failed on alone): the one rule for a failure the graphics chip can cause reads that step's, for every export that failed, a clip
  // of a call or an export a later page adopted included. And the decision to start the export again by itself wants the whole of it
  // (the memory it reached, the limit that fired), with how much memory the PC has now. Read here, while a Cancel still reaches the
  // export, and for any failure of an export this page started: the reasons decide which of them is theirs (a memory stop, a stop for
  // standing still, a chip), and the others are refused with their own word.
  const evidence = error && !cancelled ? await readRunEvidence(x) : null;
  const failedRun =
    evidence && x.story && !kept && retries.has(x.jobId)
      ? { ...evidence, freeBytes: await freeBytesNow(x.destPath) }
      : null;
  // From here a page that takes over must not touch the file again.
  if (!publicationPending) await x.supervisor?.commit(x.jobId).catch(() => false);
  // A Cancel that was asked, whether or not the delivery owner has answered yet, is read before the export's controller goes.
  // The app's own stop for standing still aborts the controller too and is not a Cancel (its story, `stalledOut`, is set only
  // when no Cancel was accepted before it); a Cancel asked on top of it is still seen in `cancelAsked`.
  const cancelRequested = wasCancelAsked({
    aborted: controllers.get(x.jobId)?.signal.aborted === true,
    appStopped: x.story?.stalledOut !== undefined,
    asked: cancelAsked.has(x.jobId),
  });
  controllers.delete(x.jobId);
  deliveryPorts.delete(x.jobId);
  stories.delete(x.jobId);
  // The run is over (after the stages of checking and saving): the card has no live export any more.
  useExportJob.getState().endLive(x.jobId);
  // A failure the chip can cause sets that chip aside for a day and is told once, in the story, before its end; Try again and the app's
  // own restart read the same answer (`chipFailed` on the row, `chipCaused` in the restart's facts). What the rule reads is the failed
  // step's own evidence and the events the page saw (its check of the finished file, its stop for standing still), never the job's
  // whole output (review 187-r3, round 7).
  const chipFailure =
    error && !cancelled && !refused && !kept
      ? chipFailureOf(x.meta?.choice, error, {
          step: evidence?.failedStep,
          engine: x.meta?.calibration?.engine,
          checkFailed: x.run.checkFailed === true && error === x.run.error,
          stop: stopFactsOf(x.story?.stalledOut, BUSY_RUN_CEILING_SECONDS).stopKind,
        })
      : null;
  // What the estimate learns from this run, whatever its end: done, failed or cancelled. A run that stood still while idle is a
  // hang and teaches nothing, whether the app stopped it (no rule does since 2 Dec 2026) or the person stopped it when asked; nor
  // does any run whose time was not the export working, as its watch saw it (art-daddy/backlog#366).
  learnFromRun3c({
    jobId: x.jobId,
    ended: error ? (cancelled ? "cancelled" : "failed") : "done",
    hung:
      (x.story?.stalledOut !== undefined && !isCeilingStop(error ?? undefined)) ||
      x.story?.stoppedOnQuestion?.idle === true,
    produced: error ? (live ? producedFraction(live) : 0) : 1,
    // The bar of a render made in steps covers its parts only (see producedFraction), so one that stopped part-way cannot say how long the whole takes.
    stepped: typeof live?.steps === "number" && live.steps > 1,
    runSeconds:
      ((x.renderEndedAt ?? Date.now()) -
        (records.find((r) => r.job_id === x.jobId)?.ranAt ?? x.startedAt)) /
      1000,
    beforeFirstPicture: !!error && cancelled && !(live && live.frame >= 1),
    timed: x.story?.timedWork === true,
  });
  if (chipFailure) {
    if (x.meta?.choice?.adapter) markChipSuspect(x.meta.choice.adapter);
    x.story?.trace.record(
      "chip_failed",
      "chip",
      makerCode(chipFailure),
      Math.round((Date.now() - x.startedAt) / 1000),
    );
  }
  // From here to the registration of the pending restart nothing is awaited: a Cancel that arrives later finds it. An export that may
  // have been saved is not made a second time by itself.
  const takeover =
    failedRun && !refused && !publicationPending
      ? startRestart(x, error as string, failedRun, live, cancelRequested, chipFailure !== null)
      : null;
  if (refused) {
    // The restart ran nothing: the row shows the failure it was started for, as it would have with the restart's switches off, and the person's
    // Try again is this attempt's own (retryExport reads the row as that failure left it). Nothing else is started by itself.
    noteRestartDecision(
      x.jobId,
      x.run.error?.includes(RESTART_SOURCES_CHANGED) ? "refused_at_door" : "flag_off",
    );
    const at = records.findIndex((r) => r.job_id === x.jobId);
    if (at >= 0) {
      records[at] = {
        ...refused.row,
        job_id: x.jobId,
        filename: records[at].filename,
        destPath: records[at].destPath,
        projectDir: records[at].projectDir,
        endedAt: Date.now(),
        canRetry: retries.has(x.jobId) ? (true as const) : undefined,
      };
      changed();
    }
  } else
    patch(
      x.jobId,
      takeover
        ? // The failure is not shown while the app starts the export again; its report and its cleanup are not deferred.
          { restarting: takeover.words.gap }
        : {
            state: error ? (cancelled ? "cancelled" : "failed") : "done",
            endedAt: Date.now(),
            error: error && !cancelled ? error : undefined,
            ...(chipFailure ? { chipFailed: true as const } : {}),
            ...(stderrTail ? { stderrTail } : {}),
            ...(warnings.length ? { warnings } : {}),
            ...(kept
              ? {
                  kept: true as const,
                  canRetry: true as const,
                  ...(x.copyOf && !copiedFrom ? { copy: true as const } : {}),
                }
              : {}),
          },
    );
  keptFilms.delete(x.jobId);
  if (keptIdentity) {
    const film = x;
    keptFilms.set(film.jobId, {
      stagePath: film.stagePath,
      destPath: film.destPath,
      filename: film.filename,
      store: film.store,
      ...(film.supervisor ? { supervisor: film.supervisor } : {}),
      identity: keptIdentity,
      retire: async () => {
        // A copy of it is saved in another folder: the kept film goes, as after a Stop. One the app process will not give up shows again.
        if (!(await delivery?.cancel(film.jobId).catch(() => false)))
          return patch(film.jobId, { replacedBy: undefined });
        await film.supervisor?.commit(film.jobId).catch(() => false);
        await film.store.remove(film.stagePath).then(
          () => releaseStaging(film.stagePath),
          () => undefined,
        );
        if (await delivery?.complete(film.jobId).catch(() => false))
          await film.supervisor?.forget(film.jobId).catch(() => false);
        reserved.delete(film.jobId);
        unconfirmed.delete(film.jobId);
        keptNames.delete(film.jobId);
        dismissExport(film.jobId);
      },
    });
    changed();
  }

  // Before the library, which reads the whole file (seconds, for a long one).
  // The end of a job in the project's record is best effort by contract (it cannot reject). It is guarded all the same: from the decision to
  // start the export again to its start nothing may throw, or the restart would be registered and never started.
  try {
    await x.ledger?.settle(
      x.jobId,
      error
        ? {
            status: cancelled ? "cancelled" : "failed",
            error,
            ...(stderrTail ? { stderr_tail: stderrTail } : {}),
          }
        : { status: "done" },
    );
  } catch {
    /* best effort: the next write of the record carries it */
  }

  // Who was told is a fact of its own: the project's record can say how the export ended before anybody heard it, and not say it although everybody
  // did. The person has heard it by the row above. The assistant hears of an export it asked for with the notice at the end, so an app closed before
  // that notice tells it at its next start. A kept film, or one nobody can say the fate of, has not ended: its end is still to be told.
  let heard = false;
  const markTold = async (): Promise<void> => {
    if (heard || publicationPending) return;
    try {
      heard = (await delivery?.told(x.jobId)) === true;
    } catch {
      /* told once more at the next start, rather than never */
    }
  };
  if (!takeover && x.startedBy !== "chat") await markTold();

  // The delivered file enters the library like any other asset, so the ONE thing an agent could
  // not do was look at what it had actually shipped: `inspect_timeline` inspects the timeline, and
  // the export was reachable only by a filesystem path, which is not an address this product has.
  // Linked, never copied — the destination is often outside the project and can be hundreds of MB.
  // A cancelled run sets `error`, so nothing half-written is ever catalogued. A copy of a library
  // file is that file's bytes, so it is that file's ref.
  const libraryCopy = copiedFrom ? undefined : x.copyOf;
  const mediaRef =
    error || !x.ledger
      ? null
      : (libraryCopy ?? (await registerExportInLibrary(x.store, x, publishedIdentity, besideNote)));
  if (mediaRef) patch(x.jobId, { mediaRef });
  if (setAside) keptNames.set(x.jobId, x.key);
  else keptNames.delete(x.jobId);
  // An end still to be confirmed keeps its destination for the retry of the save; a film set aside holds it against no export.
  // A move under way holds it even for a film that was set aside when it was taken up.
  if (publicationPending && !setAside) {
    if (x.holds !== false || kept) {
      unconfirmed.add(x.jobId);
      reserved.set(x.jobId, x.key);
    }
  } else {
    unconfirmed.delete(x.jobId);
    reserved.delete(x.jobId);
  }
  // A kept film's copy was saved: the kept one is given up, but only for that very film.
  if (copiedFrom && !error) {
    const film = keptFilms.get(copiedFrom);
    const row = records.find((r) => r.job_id === copiedFrom);
    const same =
      film &&
      publishedIdentity?.sha256 === film.identity.sha256 &&
      publishedIdentity.size === film.identity.size;
    if (same && row?.kept) await film.retire();
    else patch(copiedFrom, { replacedBy: undefined });
  }
  // Reported from HERE rather than from the export tool: the tool returns as soon as the job is
  // QUEUED, so anything measured there would describe an encode that had not happened yet. This
  // is also the one place every door ends up — menu, agent and MCP all queue through submitExport.
  //
  // Deliberately NOT in `inflight`: that set is what a drain on quit waits for, and making
  // someone's app hang on a telemetry socket to save a metric row is the wrong trade.
  {
    const beacon = reportSettledExport(x, {
      status: error ? (cancelled ? "cancelled" : "failed") : "done",
      finalSizeBytes: publishedIdentity?.size,
      elapsedMs: Date.now() - x.startedAt,
      warnings: warnings.length,
      error: error && !cancelled ? error : "",
      recovered: x.recovered,
      percentDone: error ? (live ? Math.round(producedFraction(live) * 100) : 0) : 100,
      // Read with the elapsed time above: the watch's word on the render, and no sleep of the PC since it ended.
      timed: x.story?.timedWork === true && x.afterRender?.slept() === false,
      // Read with them too: whether another export was on the PC beside this one from its run's start until its file was saved, and the
      // same span on the monotonic clock.
      overlapped: shared?.inRender === true || shared?.afterRender === true,
      workMs: x.startMark ? agreedSpanMs(x.startMark, markClocks()) : undefined,
    });
    beacons.add(beacon);
    void beacon.finally(() => beacons.delete(beacon));
  }
  // A later launch asks the library once: a record that waited for it was told again at every start (art-daddy/backlog#87).
  const finishRecord = async (): Promise<void> => {
    if (publicationPending || (x.projectAway && !error)) return;
    if (!(error || mediaRef || libraryCopy || x.recovered)) return;
    if (await delivery?.complete(x.jobId).catch(() => false))
      await x.supervisor?.forget(x.jobId).catch(() => false);
  };
  const note = warnings.length
    ? `saved as ${x.filename} (${warnings.length} warning${warnings.length > 1 ? "s" : ""}: ${warnings.join("; ")})`
    : `saved as ${x.filename}`;
  // The assistant knows the export by its first attempt's id and is told how it ended once: a restart in between is part of
  // the same export (exportAttempts.ts), and is said when it happened.
  const settled: SettledJob | null = cancelled
    ? null
    : refused
      ? // What the assistant would have been told of the failure the restart was started for, once.
        refused.failure
      : {
          id: publicId,
          tool: "export",
          label: `the export ${x.filename}`,
          status: error ? "failed" : "done",
          startedBy: x.startedBy,
          // Told to whoever asked for it. One nobody can be named for is told to nobody.
          work: workOfAccount(apiBase(), x.owner ?? x.meta?.owner ?? ""),
          ...(error
            ? { error, ...failureForAssistant(error, chipFailure !== null) }
            : {
                detail: restartedAs
                  ? `${note} (restarted once ${RESTARTED_PHRASE[restartedAs]})`
                  : note,
              }),
        };
  cancelAsked.delete(x.jobId);
  if (takeover) {
    // The failure waits for the restart: only the final attempt's ending is told.
    await finishRecord();
    await continueRestart(x, takeover, error as string, settled, {
      chipFailure,
      stderrTail,
      warnings,
    });
    return;
  }
  const finish = async (): Promise<void> => {
    await markTold();
    await finishRecord();
  };
  if (x.batch) {
    const b = batchOf(x.batch);
    b.open--;
    if (settled) b.notes.push([x.store.projectDir, settled, finish]);
    else await finish();
    await flushBatch(x.batch);
  } else {
    if (settled) notifyJobSettled(x.store.projectDir, settled);
    await finish();
  }
}

/** What the app process said about a failed run: everything it printed, and the facts read from it. Nothing for an export the
 *  page ran itself (its failure's own words are all there is). */
interface RunEvidence {
  stderr: string;
  diagnostics: ReturnType<typeof parseNativeDiagnostics>;
  /** The evidence of the step the app process says the run failed on, alone (`FailedRunEvidence.step`): `null` when it names
   *  none, absent when no app process ran the export. */
  failedStep?: string | null;
}

/** What the app process said about a failed run, and what the PC has now: what a decision to start the export again reads. */
interface FailedRun extends RunEvidence {
  freeBytes: number | null;
}

async function readRunEvidence(x: Settle): Promise<RunEvidence> {
  if (!x.supervisor) return { stderr: "", diagnostics: parseNativeDiagnostics("") };
  const views = await x.supervisor.list().catch(() => [] as JobView[]);
  const native = views.find((view) => view.id === x.jobId);
  const stderr = native ? jobStderr(native) : "";
  return {
    stderr,
    diagnostics: parseNativeDiagnostics(stderr),
    failedStep: native?.failed_step_stderr ?? null,
  };
}

async function freeBytesNow(destPath: string): Promise<number | null> {
  try {
    const raw = (await resolveExportResources(destPath))?.available_memory_bytes;
    return typeof raw === "number" && Number.isFinite(raw) && raw >= 0 ? raw : null;
  } catch {
    return null;
  }
}

/** A restart that has been decided and registered, and is waiting to be started. */
interface Takeover {
  decision: Extract<RestartDecision, { restart: true }>;
  words: NonNullable<ReturnType<typeof restartRow>>["words"];
  publicId: string;
  /** Fired by a Cancel that reaches the gap. */
  gap: AbortController;
}

/** What the assistant is told of a restart, by how it started again. */
const RESTARTED_PHRASE: Readonly<Record<Restarted, string>> = {
  gentler_setting: "on a gentler setting",
  memory_light_route: "on the memory-light route",
  processor: "on the processor",
  in_one_piece: "in one piece",
  quick: "on the quick setting",
};

/** The words the assistant is given about an attempt the app started again: its reason's own. */
function restartNoteOf(reason: string | undefined): string | null {
  return reason ? (restartRow(reason)?.words.assistantNote ?? null) : null;
}

/** What the card says about an attempt the app started again, by the reason that did it (exportRestart.ts): the line the
 *  row keeps once it runs, and what is said if it fails the same way. */
export function restartWords(
  reason: string | undefined,
): { after: string; failedAgain: string } | null {
  const words = reason ? restartRow(reason)?.words : undefined;
  return words ? { after: words.after, failedAgain: words.failedAgain } : null;
}

/** What the card says of an attempt the app started again that failed: its reason's own `failedAgain` words when the reason's row
 *  says this failure is the one they are about (exportRestart.ts `failedAgainOn`, read from the record's error and the end of its
 *  log), else null, and the failure's own plain sentence stands (review of #257 round 1, F4). */
export function failedAgainWords(
  reason: string | undefined,
  error: string | undefined,
  stderr: string | undefined,
): string | null {
  const row = reason ? restartRow(reason) : null;
  return row && row.failedAgainOn(error ?? "", stderr ?? "") ? row.words.failedAgain : null;
}

/** The decision to start a failed export again by itself (exportRestart.ts). One synchronous run, nothing awaited: it
 *  builds the facts, decides, notes the decision in the local record and, when the answer is to restart, registers the
 *  pending restart, so a Cancel from here on finds it. Null when the export is not started again. `chipCaused` is the one
 *  rule's answer ({@link chipFailureOf}), so the restart and the chip set aside never disagree about a failure. */
function startRestart(
  x: Settle,
  error: string,
  run: FailedRun,
  live: ReturnType<typeof liveFeedOf>,
  cancelRequested: boolean,
  chipCaused: boolean,
): Takeover | null {
  const record = records.find((r) => r.job_id === x.jobId);
  const limit = limitThatFired(`${error}\n${run.stderr}`, run.diagnostics);
  const choice = x.meta?.choice;
  const sticky = attempts.describe(x.jobId).restarted;
  const now = Date.now();
  const facts: RestartFacts = {
    failure: {
      // Read from the words of the failure, which say which reason's rows it is for (a memory stop, a full disk): a word can rule
      // the chip's row out, never in. Whether the chip caused it is `chipCaused` alone.
      code: failureOf(error).code,
      guard: limit && limit !== "other" ? limit : null,
      // The app's own stop for standing still, told apart by its length: an idle limit is under the busy ceilings.
      ...stopFactsOf(x.story?.stalledOut, BUSY_RUN_CEILING_SECONDS),
      chipCaused,
      outputCap: outputCapReached(`${error}\n${run.stderr}`),
      diskFull: diskFullReached(`${error}\n${run.stderr}`),
    },
    attempt: {
      number: attempts.attemptNumber(x.jobId),
      rung: rungOf(record?.rung),
      ladder: record ? ladderOfRecord(record) : [0],
      engine:
        x.meta?.calibration?.engine === "partition-pipes-v1"
          ? "partition-pipes-v1"
          : "file-sequence-v1",
      encoder: x.meta?.calibration?.encoder ?? "x264-crf",
      chipMaker: choice && isChipEncoder(choice.encoder) ? choice.encoder : null,
      stickyRoute: RESTARTED_AS.find((kind) => kind === sticky) ?? null,
      extraMemory: x.extraMemory === true,
      segmented: record?.segmented === true,
    },
    progress: {
      producedFraction: live ? producedFraction(live) : Number.NaN,
      elapsedSeconds: Math.max(0, Math.round((now - x.startedAt) / 1000)),
      activeSeconds: Math.max(0, Math.round((now - (record?.ranAt ?? x.startedAt)) / 1000)),
      expectedSeconds: record?.decisionSeconds ?? null,
    },
    machine: {
      freeBytes: run.freeBytes,
      failedPeakBytes: run.diagnostics.residentPeakBytes ?? null,
      limitBytes: run.diagnostics.residentLimitBytes ?? null,
    },
    request: {
      retryClosureExists: retries.has(x.jobId),
      // Checked where the new export is prepared (render.ts): its fingerprint against the first attempt's.
      snapshotUnchanged: true,
      aborted: cancelRequested || x.run.cancelled,
      flags: {
        auto_restart: exportFlag("auto_restart"),
        memory_restart: exportFlag("memory_restart"),
        restart_streamed: exportFlag("restart_streamed"),
        plan_rung: exportFlag("plan_rung"),
        chip_restart: exportFlag("chip_restart"),
        segments: exportFlag("segments"),
      },
      autoRestartsUsed: attempts.autoRestartsUsed(x.jobId),
    },
    workload: null,
  };
  const decision = decideRestart(facts);
  noteRestartDecision(x.jobId, recordOf(decision), facts.failure);
  if (!decision.restart) return null;
  const row = restartRow(decision.reason);
  if (!row || !attempts.registerPending(x.jobId, "auto")) {
    noteRestartDecision(x.jobId, "second");
    return null;
  }
  const gap = new AbortController();
  restartGaps.set(attempts.publicId(x.jobId), gap);
  return { decision, words: row.words, publicId: attempts.publicId(x.jobId), gap };
}

/** Start the export again, now that the failed attempt is cleaned up and reported: through the retry closure the card's
 *  Try again uses, which prepares the new export and asks the person nothing (an automatic restart's question is a
 *  refusal; what the person already chose to start the failed attempt despite, and the heads-ups they continued past,
 *  travel with it and are not asked). The admission links the two attempts and retires the failed row in one synchronous
 *  run, so this has nothing more to do when it works. When it does not (the project changed, the PC has no room, a
 *  question would have been asked, a Cancel arrived), the failure that was held back shows, exactly as it would have
 *  without the restart, or the export ends cancelled. */
async function continueRestart(
  x: Settle,
  takeover: Takeover,
  error: string,
  failure: SettledJob | null,
  kept: { chipFailure: ChipMaker | null; stderrTail?: string; warnings: string[] },
): Promise<void> {
  const { decision, gap, publicId } = takeover;
  const retry = retries.get(x.jobId);
  const noticesAnswered = x.story ? (noticesContinued.get(x.story) ?? 0) : 0;
  const waived = x.story ? (startedAnyway.get(x.story) ?? []) : [];
  let result: Awaited<ReturnType<ExportRetry>> = {
    ok: false,
    error: "there is no way to start this export again",
  };
  if (retry && !gap.signal.aborted && !attempts.isPendingCancelled(x.jobId)) {
    // The failure the restart is started for, as the row would show it without the restart: what shows if the restart is refused as it is about
    // to start, after this attempt's row has gone (settle, `RestartRefusedError`).
    const row = records.find((r) => r.job_id === x.jobId);
    if (row)
      heldFailures.set(x.jobId, {
        row: {
          ...row,
          restarting: undefined,
          state: "failed",
          error,
          ...(kept.chipFailure ? { chipFailed: true as const } : {}),
          ...(kept.stderrTail ? { stderrTail: kept.stderrTail } : {}),
          ...(kept.warnings.length ? { warnings: kept.warnings } : {}),
        },
        failure,
      });
    try {
      // The restart waits on its new attempt through the export's boundary (exportReads.ts `checkForExport`): the gap's Cancel ends the wait
      // at once, and the export ends cancelled below, whatever the new attempt is still waiting on; that attempt stops at its own next check,
      // and the queue refuses it at its door (its signal is the gap's).
      result = await checkForExport(gap.signal, () =>
        retry(rungOf(decision.override.rung), rungOf(decision.failedRungN), {
          store: x.store,
          signal: gap.signal,
          // A failed chip is started again on the processor's own encoder, from its normal setting, and built as Try again would build it (plain after a lean
          // path: two of the chip's three triggers, a failed check and an idle stall, cannot tell the chip from the recipe, and the same recipe on x264 would fail
          // the same way). The memory rows change one thing at a time, the rung: a lean export stays lean (rule E3b-09). A run that spent extra memory for speed
          // and stopped for memory is built frugal: today's proven command, the one thing that spent it left out (the row `extra_memory`).
          ...(decision.override.frugal ? { frugal: true as const } : {}),
          ...(decision.override.processor
            ? {
                processor: true as const,
                ...(startsPlain(
                  records.find((r) => r.job_id === x.jobId),
                  error,
                )
                  ? { plain: true as const }
                  : {}),
              }
            : {}),
          // Drawn in segments: the restart is not, whatever its row (the frugal and the processor's builds never are), and neither is any Try again after it.
          // The segments' own row (segmentsRestart.ts) asks for that one change.
          ...(decision.override.unsegmented ||
          startsUnsegmented(records.find((r) => r.job_id === x.jobId))
            ? { unsegmented: true as const }
            : {}),
          restart: {
            kind: "auto",
            from: x.jobId,
            snapshot: x.meta?.snapshot_sha256,
            ...(noticesAnswered ? { noticesAnswered } : {}),
            ...(waived.length ? { waived: [...waived] } : {}),
            // One file of a call that delivers several: the new attempt keeps this one's place in the call's one wake.
            ...(x.batch ? { batch: x.batch } : {}),
            meta: {
              reason: decision.reason,
              restarted: decision.restarted,
              failedRung: decision.failedRungN,
              route: decision.routeM,
            },
          },
        }),
      );
    } catch (thrown) {
      result = { ok: false, error: thrown instanceof Error ? thrown.message : String(thrown) };
    }
  }
  if (result.ok && attempts.isSuperseded(x.jobId)) {
    // The new attempt is the export now: it was admitted, linked and its predecessor's row retired in one run.
    restartGaps.delete(publicId);
    return;
  }
  heldFailures.delete(x.jobId);
  const cancelled = gap.signal.aborted || attempts.isPendingCancelled(x.jobId);
  if (!cancelled)
    noteRestartDecision(
      x.jobId,
      /edited/.test(result.error ?? "")
        ? "edited"
        : // Its switches were turned off before it reached the queue's door (render.ts `handOverGate`, which refused it there).
          !restartSwitchedOn(decision.reason, (name) => exportFlag(name as ExportFlagName))
          ? "flag_off"
          : "refused_at_door",
    );
  attempts.clearPending(x.jobId);
  restartGaps.delete(publicId);
  patch(x.jobId, {
    restarting: undefined,
    state: cancelled ? "cancelled" : "failed",
    endedAt: Date.now(),
    ...(cancelled ? {} : { error }),
    ...(kept.chipFailure && !cancelled ? { chipFailed: true as const } : {}),
    ...(kept.stderrTail ? { stderrTail: kept.stderrTail } : {}),
    ...(kept.warnings.length ? { warnings: kept.warnings } : {}),
  });
  if (x.batch) {
    // Its place in the call's one wake was kept for the restart: the call is told now, of this failure, once.
    const b = batchOf(x.batch);
    b.open--;
    if (!cancelled && failure) b.notes.push([x.store.projectDir, failure]);
    await flushBatch(x.batch);
  } else if (!cancelled && failure) notifyJobSettled(x.store.projectDir, failure);
}

/** What render.ts gives an export job, for a page that did not start it. */
interface ExportJobMeta {
  kind: "export" | "export_copy";
  projectDir: string;
  destPath: string;
  stagePath: string;
  filename: string;
  startedBy: "chat" | "elsewhere";
  submittedAt: number;
  plan?: import("./render").ExportJobPlan;
  copyOf?: string;
  telemetry?: ExportSpec["meta"];
  /** The request it was asked with, to start it again. */
  again?: import("./render").KeptRequest;
  scratch?: string | null;
}

function exportMeta(v: JobView): ExportJobMeta | null {
  const m = v.meta as Partial<ExportJobMeta> | undefined;
  const failed = v.state === "exited" && (v.killed || v.code !== 0);
  if (v.lane !== "export" || (m?.kind !== "export" && m?.kind !== "export_copy")) return null;
  if (
    !m.projectDir ||
    !m.destPath ||
    !m.stagePath ||
    !m.filename ||
    (m.kind === "export" ? !m.plan && !failed : !m.copyOf)
  )
    return null;
  return m as ExportJobMeta;
}

/** The steps of a job the app process says have ended well while its steps run side by side (src-tauri/src/jobs.rs, art-daddy/artdaddy#172: the
 *  job's view carries `_native_steps_done` in its meta, the job's command numbers in ascending order, every step below `JobView.step` among them;
 *  absent outside such a range, and written by the app process alone). Anything else is not read at all: a value that is not a list of whole
 *  numbers, none below 0, in ascending order says nothing a page may count on, and the page counts what it would without it. */
function stepsDoneOf(meta: JobView["meta"] | undefined): number[] {
  const told = meta?._native_steps_done;
  if (!Array.isArray(told)) return [];
  const steps: number[] = [];
  for (const step of told) {
    if (typeof step !== "number" || !Number.isSafeInteger(step) || step < 0) return [];
    if (steps.length > 0 && step <= steps[steps.length - 1]) return [];
    steps.push(step);
  }
  return steps;
}

/** The reader of a render's progress for a page that joins the render where it is: the way the page that started it read it, from the newest block of what the app process kept of its output
 *  (a step marker first for a render made in parts, so that block is read as the part it belongs to). Not the whole of that output: it holds minutes of a long render, and read in one instant it
 *  would look like progress made in no time (ffmpegProgress.ts, `newestProgressBlock`). A long export made in segments is told, once, every step the app process says is over (each one before
 *  the step it is at, and each it names done while its steps run side by side) and each other step's newest report in that output (render.ts `joinedSegmentsReporter`), so its one bar counts
 *  them all from the start and nothing it made before the page came is taken for progress made since. */
export async function joinedProgressReader(
  plan: Parameters<(typeof import("./render"))["exportProgressReporter"]>[0],
  v: Pick<JobView, "stdout_tail" | "step"> & { meta?: JobView["meta"] },
): Promise<(chunk: string) => void> {
  const { exportProgressReporter, joinedSegmentsReporter } = await import("./render");
  const step = v.step ?? 0;
  const segmented = joinedSegmentsReporter(plan, {
    step,
    done: stepsDoneOf(v.meta),
    tail: v.stdout_tail,
  });
  if (segmented) return segmented;
  const read = exportProgressReporter(plan);
  if (plan.stepDurations) read(`artdaddy_step=${step}\n`);
  read(newestProgressBlock(v.stdout_tail));
  return read;
}

/** Follow a running export's progress into the export dialog's job, the way the page that started
 *  it did. */
async function followProgress(
  sup: JobSupervisor,
  v: JobView,
  plan: import("./render").ExportJobPlan,
): Promise<() => void> {
  const read = await joinedProgressReader(plan, v);
  return sup.subscribe(
    () => {},
    (id, chunk) => {
      if (id === v.id) read(chunk);
    },
  );
}

/** After a reload or a crash of the page: take over the exports the app process still holds.
 *  One that ended while no page was there is checked and committed now; one still queued or
 *  running is followed, and committed when it ends. Its records, file and project follow-ups end
 *  exactly as if this page had started it (3h part 7). One whose end was told already gets no row and no word: only its
 *  record is finished ({@link closeTold}). */
export async function adoptExports(
  opts: {
    contextFor?: (projectDir: string) => ClientToolContext;
    projectId?: string;
    /** The one export to take up again ({@link lookAgain}). */
    only?: string;
  } = {},
): Promise<number> {
  const sup = await jobSupervisor();
  if (!sup) return 0;
  const port = sup.delivery;
  if (!port) throw new Error("page adoption requires verified native delivery state");
  const intents = await port.list();
  const launch = await sup.launchId();
  const looks: Promise<void>[] = [];
  const contextFor = opts.contextFor ?? (await import("../tools/tauri")).makeTauriContext;
  let adopted = 0;
  for (const v of await sup.list()) {
    const m = exportMeta(v);
    if (!m || (opts.only && v.id !== opts.only)) continue;
    if (opts.projectId && projectKeyOfDir(m.projectDir) !== opts.projectId) continue;
    const active = inflight.get(v.id);
    if (active) {
      active.retry = () => adoptExports({ ...opts });
      continue;
    }
    const intent = intents.find((intent) => intent.id === v.id);
    if (!intent) continue;
    if (intent.followups_done) {
      await sup.forget(v.id).catch(() => false);
      continue;
    }
    adopted++;
    const key = normalizeDest(m.destPath);
    const earlier = intent.admitted_launch !== launch;
    // A film that waits to be saved holds its name against no export: the app process says which (jobs.rs `set_aside`), and
    // the stand-in port, which says nothing, leaves it to the films this page keeps.
    const waiting = intent.set_aside ?? !!records.find((record) => record.job_id === v.id)?.kept;
    // A destination is an export's own until its file is there, or its end was told: after that the person may export to the same place, or be doing so
    // now. One whose end is still to be confirmed kept it.
    const own =
      !waiting &&
      (unconfirmed.has(v.id) ||
        (!v.committed &&
          !intent.told &&
          !(earlier && intent.state === "published") &&
          !holds(key)));
    if (waiting) {
      reserved.delete(v.id);
      keptNames.set(v.id, key);
    } else {
      keptNames.delete(v.id);
      if (own) reserved.set(v.id, key);
    }
    const controller = new AbortController();
    controller.signal.addEventListener("abort", () => void sup.kill(v.id).catch(() => false));
    controllers.set(v.id, controller);
    deliveryPorts.set(v.id, port);
    const x: Adoption = { sup, v, m, key, contextFor, port, intent, earlier, holds: own };
    if (v.state !== "exited") {
      showAdopted(v, m);
      track(v.id, finishAdopted(x));
      continue;
    }
    // One that has ended gets its row, or none, once the project's record of it was read.
    let looked: () => void = () => undefined;
    looks.push(new Promise((resolve) => (looked = resolve)));
    track(v.id, finishAdopted(x, looked).finally(looked));
  }
  await Promise.all(looks);
  return adopted;
}

/** An export taken up from the app process's record. */
interface Adoption {
  sup: JobSupervisor;
  v: JobView;
  m: ExportJobMeta;
  key: string;
  contextFor: (projectDir: string) => ClientToolContext;
  port: ExportDeliveryPort;
  intent: ExportDelivery;
  /** An earlier launch of the app admitted it. */
  earlier: boolean;
  /** Its destination is reserved for it, and is let go when its record is finished. */
  holds: boolean;
}

function showAdopted(v: JobView, m: ExportJobMeta): void {
  const state = v.state === "queued" ? ("queued" as const) : ("running" as const);
  const current = records.find((record) => record.job_id === v.id);
  if (current)
    Object.assign(current, {
      state,
      error: undefined,
      endedAt: undefined,
      // A kept film's card is taken up again: what it said of the check that could not be made goes.
      ...(current.kept
        ? {
            kept: undefined,
            copy: undefined,
            canRetry: retries.has(v.id) ? true : undefined,
            retrying: undefined,
            stderrTail: undefined,
            warnings: undefined,
          }
        : {}),
    });
  else
    records.push({
      job_id: v.id,
      filename: m.filename,
      destPath: m.destPath,
      projectDir: m.projectDir,
      state,
      startedAt: m.submittedAt || v.queued_at,
      ...(v.state !== "queued" && v.started_at ? { ranAt: v.started_at } : {}),
      ...(v.state === "exited" && !v.started_at ? { timeUnknown: true as const } : {}),
    });
  changed();
}

/** Removes an export's own scratch folder, when its record names one. */
async function dropScratch(store: ProjectStoreAccess, m: ExportJobMeta): Promise<void> {
  if (m.scratch) await store.remove(m.scratch).catch(() => undefined);
}

/** A drive's top folder, or a folder drives appear in. */
const DRIVE_TOP =
  /^(?:[a-z]:|\/(?:volumes|mnt)(?:\/[^/]+)?|\/(?:run\/)?media(?:\/[^/]+){0,2})?\/?$/i;

/** Where an export's project is. Deleted needs proof, a folder that is there and does not hold it: a project on a drive that was taken out looks just as
 *  missing. One at the top of a drive is never taken for deleted, because the letter can be another drive's by now. */
async function whereIsProject(store: ProjectStoreAccess): Promise<"here" | "deleted" | "away"> {
  const dir = store.projectDir.replace(/\\/g, "/").replace(/\/+$/, "");
  const parent = folderOf(dir);
  try {
    if (await store.existsSure(dir)) return "here";
    return !DRIVE_TOP.test(parent) && (await store.existsSure(parent)) ? "deleted" : "away";
  } catch {
    return "away";
  }
}

/** Lets go of what an adoption took, for an export that does not go through {@link settle}. */
function letGo({ v }: Adoption): void {
  unconfirmed.delete(v.id);
  reserved.delete(v.id);
  controllers.delete(v.id);
  deliveryPorts.delete(v.id);
}

/** Finishes the record of an export whose end was told already (`told`), or that nobody is left to be told of (its project was deleted): no row, no word,
 *  no report, nothing learned. One that was told and saved is offered to the library once more, and a row that could not say at first whether it was saved
 *  says it now. */
async function closeTold(
  x: Adoption,
  store: ProjectStoreAccess,
  ledger: Ledger | null,
  told: boolean,
): Promise<void> {
  const { sup, v, m, port } = x;
  try {
    const ending = await howItEnded(port, v.id);
    // Asked again at the next look: nobody can say yet, or the app process still keeps a finished film it could not check.
    if (ending.is === "unknown" || ending.is === "kept") return;
    keptNames.delete(v.id);
    if (ending.is === "saved") {
      const beside = savedBeside(m.destPath, ending.receipt);
      const { filename, destPath } = beside ?? m;
      if (records.some((record) => record.job_id === v.id && record.state !== "done"))
        patch(v.id, { state: "done", error: undefined, filename, destPath, note: beside?.note });
      if (told && ledger) {
        await ledger.settle(v.id, { status: "done" });
        const mediaRef =
          (keptJobOf(m.copyOf) ? undefined : m.copyOf) ??
          (await registerExportInLibrary(
            store,
            { jobId: v.id, filename, destPath },
            ending.receipt.identity,
            beside?.note,
          ));
        if (mediaRef) patch(v.id, { mediaRef });
        else if (!x.earlier) return; // the library is asked again at this launch's next look
      }
      await releaseStaging(m.stagePath);
    } else
      await store.remove(m.stagePath).then(
        () => releaseStaging(m.stagePath),
        () => undefined,
      );
    await dropScratch(store, m);
    await sup.commit(v.id).catch(() => false);
    if (await port.complete(v.id).catch(() => false)) await sup.forget(v.id).catch(() => false);
  } finally {
    letGo(x);
  }
}

/** Whether the end of an export was told, for a record that an older version kept and that does not say: by its project's records, which that version
 *  wrote as it told it. They keep the last ones only, so one they have no word of was told long ago. Their "failed" for a record that is not over is a
 *  film that version kept, which nobody was given. */
function toldBefore(x: Adoption, ledger: Ledger | null, landed: boolean, over: boolean): boolean {
  if (!ledger?.readable) return false;
  const written = ledger.list().find((record) => record.id === x.v.id)?.status;
  if (written === undefined) return x.earlier && (landed || over);
  if (written === "done") return true;
  return !landed && (written === "failed" ? over : written === "cancelled" && (over || x.earlier));
}

/** Whether a finished film is still where it was made and nobody was told of its end. */
async function filmUnsaved(
  { v, m, port, intent }: Adoption,
  store: ProjectStoreAccess,
): Promise<boolean> {
  const receipt =
    (await port.list().catch(() => [])).find((listed) => listed.id === v.id) ?? intent;
  const made =
    receipt.state === "verified" ||
    receipt.state === "publishing" ||
    (receipt.state === "prepared" && !!receipt.producer_complete);
  return !receipt.told && made && (await store.existsSure(m.stagePath).catch(() => false));
}

/** Takes an adopted export to its end. `looked` is given for one that has ended already: called once it is known whether its end is still to be told. */
async function finishAdopted(x: Adoption, looked?: () => void): Promise<void> {
  const { sup, v, m, key, contextFor, port } = x;
  let unfollowState: (() => void) | undefined;
  let unfollowProgress: (() => void) | undefined;
  let ended: JobView | null = v.state === "exited" ? v : null;
  let copyError: string | null = null;
  if (!ended) {
    unfollowState = sup.subscribe((c) => {
      if (c.id === v.id && c.state === "running")
        patch(v.id, { state: "running", ranAt: c.started_at ?? Date.now() });
    });
    if (v.state === "running" && m.plan) {
      // The dialog follows this export's own feed, as it does one it started, unless it is another export's already.
      if (!exportRunning()) {
        useExportJob.getState().begin(() => cancelExport(v.id));
        useExportJob.getState().attach(v.id);
      }
      // The card follows it too: this page took the export over, so it is running now.
      useExportJob.getState().beginLive(v.id);
      useExportJob.getState().setLiveStage(v.id, "rendering");
      unfollowProgress = await followProgress(sup, v, m.plan);
    }
    if (m.copyOf && v.state === "queued") {
      try {
        await port.copy(v.id);
      } catch (error) {
        copyError = error instanceof Error ? error.message : String(error);
      }
    }
    ended = copyError
      ? ((await sup.list()).find((job) => job.id === v.id) ?? null)
      : await whenJobEnds(sup, v.id);
    unfollowState?.();
    unfollowProgress?.();
    // The process is over; the file is checked next. Without this the card would go on saying the render
    // has made no progress for as long as the check takes.
    useExportJob.getState().setLiveStage(v.id, "checking");
  }
  const ctx = contextFor(m.projectDir);
  const project = x.earlier ? await whereIsProject(ctx.store) : "here";
  if (
    looked &&
    project === "away" &&
    !records.some((record) => record.job_id === v.id && record.kept) &&
    !(await filmUnsaved(x, ctx.store))
  ) {
    // Its drive is not here now: what was told cannot be read, and the library cannot take the file. It waits, unsaid, for a look that finds the project.
    // Two go on: a kept film whose card asked for another look, and a finished film that has yet to reach the person, whose destination can be here.
    letGo(x);
    looked();
    return;
  }
  // Never opened for a project that is not there: an empty ledger would be kept for this launch, and written over the real one if the project came back.
  const ledger = project === "here" ? await openProjectJobs(ctx.store) : null;
  // The ledger closes a job's record as `interrupted` when the app LAUNCH that owned it is gone, and
  // keeps it `running` when only the page died (the app process still holds the job). So an
  // interrupted record here means an earlier run of the app ended mid-export -- a crash, a
  // force-quit, a shutdown, a power cut -- and this launch is finishing what it left. The app process says the
  // same of an export whose record is gone with its project.
  const written = ledger?.list().find((record) => record.id === v.id)?.status;
  const recovered = x.earlier || written === "interrupted";
  let saved: ExportDelivery | undefined;
  if (looked) {
    const listed = await port.list().catch(() => []);
    const receipt = listed.find((intent) => intent.id === v.id) ?? x.intent;
    const landed = receipt.state === "published";
    const over =
      receipt.state === "failed" || receipt.state === "cancelled" || v.killed || v.code !== 0;
    // Told already: this page's row has its end, or its record says so. A kept film has not ended. A row whose save is still to be confirmed (its
    // view was never committed) has not told its end: the retry of the move is followed. The project's own "done" is the word of a saved file whose
    // record could not be written as "published".
    const row = records.find((record) => record.job_id === v.id);
    const told =
      !row?.kept &&
      (((row?.state === "done" || row?.state === "failed" || row?.state === "cancelled") &&
        v.committed) ||
        (receipt.told ?? toldBefore(x, ledger, landed, over)) ||
        (written === "done" && receipt.state === "publishing"));
    if (told || (project === "deleted" && (landed || over))) {
      looked();
      await closeTold(x, ctx.store, ledger, told);
      return;
    }
    if (x.earlier && landed) saved = receipt;
    showAdopted(v, m);
    looked();
  }
  if (m.again && !retries.has(v.id)) {
    patch(v.id, planOnRecord(m.telemetry));
    offerExportRetry(v.id, (await import("./render")).retryOfKept(m.again, ctx));
  }
  const delivery =
    !copyError && ended?.code === 0 && !ended.killed
      ? ((await port.list().catch(() => [])).find((intent) => intent.id === v.id) ?? x.intent)
      : undefined;
  // A page had this file checked before. One that still lies where it was made has not been saved: the app process checks it once more
  // and plays one of an earlier launch through. The page's own check was made then, maybe by an older version, and is not made again.
  // A drive that does not answer says nothing about the file: that check finds out.
  const wasChecked =
    !!delivery?.identity && ["verified", "publishing", "published"].includes(delivery.state);
  const waits =
    wasChecked &&
    delivery?.state !== "published" &&
    (await ctx.store.existsSure(m.stagePath).catch(() => true));
  // Why this page cannot check the file by its plan: it has none, or an older version of the app made it.
  const unreadable = m.copyOf
    ? null
    : m.plan
      ? (await import("./render")).renderContractError(m.plan)
      : "unsupported render contract; export again with the current client";
  // A film whose encoder ended well, which no page had checked: an older plan does not make it bad, and the app process checks it.
  const unchecked = !wasChecked && ended?.code === 0;
  const run: RunOutcome = { error: null, cancelled: false, warnings: m.plan?.warnings ?? [] };
  if (saved) {
    await dropScratch(ctx.store, m);
  } else if (copyError && !ended?.killed) {
    run.error = copyError;
  } else if (!ended || ended.killed) {
    run.cancelled = true;
    run.error = "export cancelled";
    await dropScratch(ctx.store, m);
  } else if (delivery?.state === "failed" || delivery?.state === "cancelled") {
    // The app process's record says it is over, so it is not checked again here: what lies there now can be another file that plays just as well.
    // An earlier launch's says why in its own words.
    run.error =
      (m.copyOf || ended.started_at === null ? jobStderr(ended).trim() : "") || "export failed";
    run.saveRefused = true;
    await dropScratch(ctx.store, m);
  } else if ((m.copyOf || !m.plan) && ended.code !== 0) {
    run.stderrTail = jobResult(ended).stderr;
    run.error =
      run.stderrTail ||
      `${m.copyOf ? "native library copy" : "native export"} failed (code=${ended.code ?? "unknown"})`;
  } else if (unreadable && !waits && !unchecked) {
    run.error = unreadable;
  } else if (wasChecked && !waits) {
    await dropScratch(ctx.store, m);
  } else {
    if (ended.code === 0) useExportJob.getState().beginChecking(v.id);
    const { finishRenderJob } = await import("./render");
    const res = (
      m.copyOf || waits || (unchecked && unreadable)
        ? { ok: true }
        : await finishRenderJob(ctx, { ...m, plan: m.plan! }, jobResult(ended))
    ) as {
      ok?: boolean;
      error?: string;
      stderr_tail?: string;
      checkFailed?: boolean;
      checkNotMade?: boolean;
      warnings?: string[];
    };
    if (!res.ok) {
      run.error = String(res.error ?? "render failed");
      if (typeof res.stderr_tail === "string") run.stderrTail = res.stderr_tail;
      if (res.checkFailed === true) run.checkFailed = true;
      run.unchecked = res.checkNotMade === true;
    } else {
      try {
        const checked = await port.verify(v.id);
        if (delivery?.identity && checked.identity?.sha256 !== delivery.identity.sha256)
          throw new Error("export artifact identity differs from the verified one");
      } catch (error) {
        run.error = String(error);
        run.saveRefused = true;
      }
    }
  }
  await settle({
    jobId: v.id,
    key,
    store: ctx.store,
    destPath: m.destPath,
    stagePath: m.stagePath,
    filename: m.filename,
    meta: m.telemetry,
    startedBy: m.startedBy,
    startedAt: m.submittedAt || v.queued_at,
    ledger,
    ...(project === "away" ? { projectAway: true as const } : {}),
    supervisor: sup,
    copyOf: m.copyOf,
    run,
    recovered,
    holds: x.holds,
    ...(saved ? { saved } : {}),
  });
  // The dialog can be another export's by now, started while this one's file was being checked or read: that one keeps its progress and its Cancel.
  const dialog = useExportJob.getState();
  const done = records.find((r) => r.job_id === v.id);
  if (
    done &&
    dialog.abort &&
    dialog.jobId === v.id &&
    done.state !== "running" &&
    done.state !== "queued"
  )
    dialog.finish({
      phase: done.state === "done" ? "done" : done.state === "cancelled" ? "cancelled" : "failed",
      savedTo: done.state === "done" ? done.destPath : null,
      error: done.error ?? null,
    });
}
