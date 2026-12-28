// Where a running export publishes itself.
//
// The render happens inside the tool host, several layers below React, and the export dialog is a
// component that can be dismissed and reopened while the job keeps going. Rather than thread a
// callback down through the tool context, a render announces itself here and the UI subscribes.
// One job at a time, matching the one ffmpeg process.
import { create } from "zustand";
import { COST_FEATURES, type FeatureLoads } from "../timeline/costShape";
import { attempts } from "../timeline/exportAttempts";
import { ENCODER_IDS, type ExportEncoder } from "../timeline/exportEncoder";
import {
  CALIBRATION_ENGINES,
  learnedHistory,
  withLearned,
  type CalibrationEngine,
  type ExportCalibration,
  type ExportEngine,
} from "../timeline/exportOptions";
import {
  NO_TIME_LEFT,
  notePace,
  startPace,
  type PaceState,
  type TimeLeft,
} from "../timeline/exportTimeLeft";
import type { BusyPart } from "../timeline/exportActivity";
import type { LiveFacts, LiveStageName } from "../timeline/exportWords";

const ENGINE_KEY = "artdaddy-export-routing-v2";
// Not per release: a measurement stays usable until EXPORT_SPEED_REVISION says the pipeline changed.
const CALIBRATION_KEY = "artdaddy-export-calibration-v4";
/** The finished exports remembered: the newest, all kinds together. */
const CALIBRATIONS_KEPT = 24;

/** A guard against garbage, not a limit of the product (the cost shape's own). */
const MAX_COST_LOAD = 1e9;

/** The compact cost summary a record may carry: each feature by the frames it ran on. Whole or nothing: one entry that is not believable and the summary is not
 *  believed at all, because a feature left out would read as free. Never throws. */
function costOf(value: unknown): FeatureLoads | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const known: readonly string[] = COST_FEATURES;
  if (Object.keys(raw).some((key) => !known.includes(key))) return null;
  const amount = (n: unknown): number | null =>
    typeof n === "number" && Number.isFinite(n) && n >= 0 && n <= MAX_COST_LOAD ? n : null;
  const loads: FeatureLoads = {};
  for (const feature of COST_FEATURES) {
    if (!Object.prototype.hasOwnProperty.call(raw, feature)) continue;
    const entry = raw[feature];
    if (!entry || typeof entry !== "object") return null;
    const frames = amount((entry as Record<string, unknown>).frames);
    const windowFrames = amount((entry as Record<string, unknown>).windowFrames);
    const mp = amount((entry as Record<string, unknown>).mp);
    if (frames === null || windowFrames === null || mp === null || windowFrames > frames)
      return null;
    loads[feature] = { frames, windowFrames, mp };
  }
  return loads;
}

function calibration(value: unknown): ExportCalibration | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  if (
    !raw.workload ||
    typeof raw.workload !== "object" ||
    !raw.output ||
    typeof raw.output !== "object"
  )
    return null;
  const workload = raw.workload as Record<string, unknown>;
  const output = raw.output as Record<string, unknown>;
  const number = (value: unknown): number | null =>
    typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
  const keys = [
    "width",
    "height",
    "fps",
    "durationSeconds",
    "visualClips",
    "captionClips",
    "audioClips",
    "peakVisualLayers",
    "peakMediaLayers",
  ] as const;
  if (
    keys.some((key) => number(workload[key]) === null) ||
    ["width", "height", "fps"].some((key) => !number(output[key]))
  )
    return null;
  // Which settings its peak was measured with (exportOptions.ts): anything but the one word is today's command, as every measurement saved before it.
  const settings = raw.settings === "extra_memory" ? raw.settings : null;
  // A stop (exportOptions.ts `stopped`) measured a peak with those settings and nothing else: no time, no file. Anything else that says it is one is
  // not a measurement at all, so a damaged stop cannot reach the estimate as a run that took no time.
  const stopped = raw.stopped === true;
  if (
    stopped &&
    (settings === null ||
      raw.elapsedSeconds !== 0 ||
      raw.finalBytes !== 0 ||
      !number(raw.memoryBytes))
  )
    return null;
  if (
    !number(workload.width) ||
    !number(workload.height) ||
    !number(workload.fps) ||
    !number(workload.durationSeconds) ||
    (!stopped && !number(raw.elapsedSeconds)) ||
    (!stopped && !number(raw.finalBytes)) ||
    !["high", "medium", "low"].includes(String(raw.quality)) ||
    !(CALIBRATION_ENGINES as readonly string[]).includes(String(raw.engine)) ||
    (raw.encoder !== undefined && !(ENCODER_IDS as readonly string[]).includes(String(raw.encoder)))
  )
    return null;
  const revision = number(raw.revision);
  // The setting the export ran at, when it was below the normal one (exportPlan.ts): what its peak means
  // depends on it, so a measurement that loses it is worse than none.
  const rung = raw.rung === 1 || raw.rung === 2 ? raw.rung : null;
  // A summary that is damaged is dropped and the measurement stays: it is worth more without it than not at all.
  const cost = Object.prototype.hasOwnProperty.call(raw, "cost") ? costOf(raw.cost) : null;
  // What its time is worth (exportOptions.ts): anything but the two words is a measurement saved before them (savedCalibrations says what that means).
  const timing = raw.timing === "watched" || raw.timing === "disproved" ? raw.timing : null;
  // Its run's longest standstill, kept only as a time: a damaged one is none, and none never makes a time easier to disprove.
  const standstill =
    typeof raw.standstillSeconds === "number" &&
    Number.isFinite(raw.standstillSeconds) &&
    raw.standstillSeconds > 0
      ? raw.standstillSeconds
      : null;
  // What its time says of this PC's pace (exportOptions.ts): a damaged one is none, so its time says it.
  const pace = number(raw.paceSeconds);
  return {
    workload: Object.fromEntries(
      keys.map((key) => [key, workload[key]]),
    ) as unknown as ExportCalibration["workload"],
    output: { width: Number(output.width), height: Number(output.height), fps: Number(output.fps) },
    quality: String(raw.quality),
    engine: raw.engine as CalibrationEngine,
    // An encoder that is not named is the processor's normal one (every measurement made before S4 says nothing).
    encoder: (ENCODER_IDS as readonly string[]).includes(String(raw.encoder))
      ? (raw.encoder as ExportEncoder)
      : "x264-crf",
    ...(revision === null ? {} : { revision }),
    ...(rung === null ? {} : { rung }),
    ...(cost === null ? {} : { cost }),
    ...(timing === null ? {} : { timing }),
    ...(standstill === null ? {} : { standstillSeconds: standstill }),
    ...(pace === null ? {} : { paceSeconds: pace }),
    ...(settings === null ? {} : { settings }),
    ...(stopped ? { stopped: true as const } : {}),
    elapsedSeconds: Number(raw.elapsedSeconds),
    finalBytes: Number(raw.finalBytes),
    memoryBytes: number(raw.memoryBytes),
    temporaryBytes: number(raw.temporaryBytes),
  };
}

function savedCalibrations(): ExportCalibration[] {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(CALIBRATION_KEY) ?? "[]");
    // Read the way the samples were learned, so the time of one an older build kept stops counting once a later one disproves it
    // (what else it measured, the memory peak the plan reads among it, is kept).
    return Array.isArray(raw)
      ? learnedHistory(
          raw
            .slice(-CALIBRATIONS_KEPT)
            .map(calibration)
            .filter((sample): sample is ExportCalibration => sample !== null)
            // Every export the app watched measured its memory. One saved with neither that nor a watch's word was finished by a later launch of an
            // older build, which timed it from when it was asked for (art-daddy/backlog#365): its time says nothing. One that did measure its
            // memory is read as before, until a later export of its kind disproves it (art-daddy/backlog#366).
            .map((sample) =>
              sample.timing === undefined && sample.memoryBytes === null && !sample.stopped
                ? { ...sample, timing: "disproved" as const }
                : sample,
            ),
          CALIBRATIONS_KEPT,
        )
      : [];
  } catch {
    return [];
  }
}

function savedEngine(): ExportEngine {
  try {
    const saved = localStorage.getItem(ENGINE_KEY);
    return saved === "partition-pipes-v1" || saved === "file-sequence-v1" ? saved : "auto";
  } catch {
    return "auto";
  }
}

export type ExportPhase = "idle" | "preparing" | "rendering" | "done" | "failed" | "cancelled";

export interface ExportJob {
  phase: ExportPhase;
  /** The queue's id for the export this job follows, once the export has been admitted (a little after the job
   *  begins), so the dialog can read that export's own feed and no other's. Null before that. */
  jobId: string | null;
  /** 0..1, or null while ffmpeg has not reported a position yet. */
  fraction: number | null;
  /** Seconds remaining, or null when there is not enough information to say. The render's own raw pace (ffmpeg's speed), kept as the producers
   *  publish it: what a person is told is `timeLeft`. */
  etaSec: number | null;
  /** Encoding rate as a multiple of realtime. */
  speed: number;
  frame: number;
  /** What may be said about the time left of this job's feed (timeline/exportTimeLeft.ts), advanced by every report it takes. */
  timeLeft: TimeLeft;
  /** The rule's memory of this job's feed: its latches (finishing, taking longer, the best share seen) belong to one run, so `begin` starts them afresh. */
  pace: PaceState;
  /** Where it landed, once it has. */
  savedTo: string | null;
  error: string | null;
  startedAt: number;
  /** The export waits for a test of this PC's graphics chip before it is queued (art-daddy/backlog#750): what the dialog says while its job has no id. */
  checkingChip: boolean;
  /** The export waits for the check of the saved sign-in, which decides what it carries (art-daddy/backlog#1143): likewise. */
  checkingSignIn: boolean;
}

const IDLE: ExportJob = {
  phase: "idle",
  jobId: null,
  fraction: null,
  etaSec: null,
  speed: 0,
  frame: 0,
  timeLeft: NO_TIME_LEFT,
  pace: startPace(),
  savedTo: null,
  error: null,
  startedAt: 0,
  checkingChip: false,
  checkingSignIn: false,
};

/** The export that is running right now, whoever asked for it: what the chat card shows. Unlike the job
 *  above (begun by the Export menu only, so an export an assistant started never moved it) this is begun
 *  by the queue when an export's turn comes, and ended when it settles. */
export interface ExportLive extends LiveFacts {
  readonly jobId: string;
  readonly speed: number;
  readonly frame: number;
  /** The output's size as ffmpeg last said it (`total_size`), when it has said it. */
  readonly bytes?: number;
  /** How much of the output ffmpeg has written, in ms of its time (`out_time`), when it has said: it moves with the sound
   *  before the first picture, so it is movement, and it is never the share made (the pictures are). */
  readonly position?: number;
  /** The share of the export's pictures made, where its reporter says it apart from the bar (a long export made in segments, whose bar keeps
   *  the join's last tenth: render.ts `segmentedProgress`): what the restart's quarter rule reads (exportRestart.ts `producedFraction`). It never
   *  goes back within an attempt. Absent for every other render, whose bar is that share. */
  readonly made?: number | null;
  /** What may be said about the time left of THIS attempt: the rule's answer after the last report (exportTimeLeft.ts). */
  readonly timeLeft: TimeLeft;
  /** The rule's memory of this attempt. A new attempt is a new object (`beginLive`), so nothing of an earlier one's latches is carried into it. */
  readonly pace: PaceState;
}

/** What a caller may change of the job: everything but the time-left rule's answer and memory, which only a progress report moves. */
type JobPatch = Partial<Omit<ExportJob, "timeLeft" | "pace">>;
/** A progress report: the job's fields it names, for a render made in parts which part (0-based) of how many, the
 *  bytes ffmpeg says the output has grown to (`total_size`) and how far its output time has got (`out_time`, ms): output
 *  that grows is movement as much as a new frame is. */
type ProgressPatch = JobPatch & {
  step?: number | null;
  steps?: number | null;
  bytes?: number;
  position?: number;
  /** The share of the pictures made, where the bar is not that share (see {@link ExportLive.made}). */
  made?: number | null;
};

interface ExportState extends ExportJob {
  /** The export that is rendering right now: progress reports are about this one. */
  live: ExportLive | null;
  /** Exports whose render has ended but which have not settled (the file is being checked or saved) when
   *  the next export's turn begins: each keeps its own stage, so the card can still say where it is. */
  finishing: Readonly<Record<string, ExportLive>>;
  calibrations: readonly ExportCalibration[];
  rememberCalibration: (sample: ExportCalibration) => void;
  /** Whether the Export dialog had its Mode row on screen when Export was last pressed there; null until it has said. What `mode_shown` may claim of an
   *  export started from the menu (timeline/render.ts): the dialog leaves the row out where the Graphics chip row is drawn, and a row nobody saw is not reported as shown. */
  modeRowOnScreen: boolean | null;
  setModeRowOnScreen: (onScreen: boolean) => void;
  engine: ExportEngine;
  setEngine: (engine: ExportEngine) => void;
  /** Set while a render is in flight, so the dialog can offer Cancel. */
  abort: (() => void) | null;
  begin: (abort: (() => void) | null) => void;
  /** Whether the dialog's export waits for a chip's test now (timeline/render.ts `chipWaitSaid`). Only while the job prepares and has no id: a late answer, or one about
   *  another export once this one has an id, changes nothing; false always ends it. */
  setCheckingChip: (checking: boolean) => void;
  /** Whether the dialog's export waits now for the check of the saved sign-in (timeline/render.ts `signInWaitSaid`), by the same rule. */
  setCheckingSignIn: (checking: boolean) => void;
  /** Says which export the job follows, once the queue has given it an id. Ignored once the job has ended: an answer
   *  that arrives late follows nothing. */
  attach: (jobId: string) => void;
  /** A progress report. Moves the dialog's job while that job is running, and the live feed whenever
   *  an export is live. `step` and `steps` say which part of a streamed render this is. Each feed's time-left rule (exportTimeLeft.ts) takes the
   *  report with the clock of the moment it lands. */
  update: (patch: ProgressPatch) => void;
  finish: (patch: JobPatch) => void;
  reset: () => void;
  beginLive: (jobId: string) => void;
  /** A finished file is checked by a page that did not see it rendered (one an earlier launch of the app left, played through before it is saved):
   *  the export gets a feed that says so. The export that is rendering, and one that has a feed already, stay as they are. */
  beginChecking: (jobId: string) => void;
  setLiveStage: (jobId: string, stage: LiveStageName) => void;
  /** What the export's processors are doing, as the watch reads it (true busy, false idle, null unknown), and what was
   *  busy (the processor, its file reads, its memory, the file being written) so the words can name it: the card's line
   *  says "Still working" for a quiet but busy render. Only a change is a change. The quiet itself is ffmpeg's own (no
   *  new picture, position or size): bytes that still reach the file while its lines stand still make the processes
   *  busy here, and keep the watch from stopping the export, but they are not a new picture and do not keep a time
   *  left on screen. */
  setLiveBusy: (jobId: string, busy: boolean | null, parts?: readonly BusyPart[]) => void;
  /** Whether the no-progress question is up for this export (exportTrace.ts RunWatch, through the queue): the card and the
   *  Export dialog ask the person, Keep waiting or Stop. Only a change is a change. */
  setLiveAsking: (jobId: string, asking: boolean) => void;
  /** Whether the four-hour question is up for this export (exportTrace.ts RunWatch, through the queue): the card and the
   *  Export dialog ask the person, Keep going or Stop. Only a change is a change. */
  setLiveAskingLong: (jobId: string, askingLong: boolean) => void;
  endLive: (jobId: string) => void;
}

/** A feed before anything was reported to it. Every attempt starts the time-left rule afresh: no latch of an earlier one (finishing, taking longer, the
 *  best share seen) is carried into it. */
const freshFeed = (jobId: string, stage: LiveStageName, now: number): ExportLive => ({
  jobId,
  stage,
  startedAt: now,
  fraction: null,
  etaSec: null,
  speed: 0,
  frame: 0,
  step: null,
  steps: null,
  lastMoveAt: now,
  timeLeft: NO_TIME_LEFT,
  pace: startPace(),
});

export const useExportJob = create<ExportState>((set, get) => ({
  ...IDLE,
  live: null,
  finishing: {},
  calibrations: savedCalibrations(),
  rememberCalibration: (value) => {
    const sample = calibration(value);
    if (!sample) return;
    const calibrations = withLearned(get().calibrations, sample, CALIBRATIONS_KEPT);
    try {
      localStorage.setItem(CALIBRATION_KEY, JSON.stringify(calibrations));
    } catch {}
    set({ calibrations });
  },
  modeRowOnScreen: null,
  setModeRowOnScreen: (onScreen) => set({ modeRowOnScreen: onScreen }),
  engine: savedEngine(),
  setEngine: (engine) => {
    const selected =
      engine === "partition-pipes-v1" || engine === "auto" ? engine : "file-sequence-v1";
    try {
      localStorage.setItem(ENGINE_KEY, selected);
    } catch {}
    set({ engine: selected });
  },
  abort: null,
  begin: (abort) => set({ ...IDLE, phase: "preparing", startedAt: Date.now(), abort }),
  setCheckingChip: (checking) =>
    set((s) =>
      checking
        ? s.phase === "preparing" && s.jobId === null && !s.checkingChip
          ? { checkingChip: true }
          : s
        : s.checkingChip
          ? { checkingChip: false }
          : s,
    ),
  setCheckingSignIn: (checking) =>
    set((s) =>
      s.checkingSignIn !== checking && (!checking || (s.phase === "preparing" && s.jobId === null))
        ? { checkingSignIn: checking }
        : s,
    ),
  attach: (jobId) =>
    set((s) =>
      s.phase === "preparing" || s.phase === "rendering"
        ? { jobId, checkingChip: false, checkingSignIn: false }
        : s,
    ),
  // Progress must never resurrect a job that already finished: ffmpeg's last blocks can arrive
  // after the process exits, and a bar that jumps back to 90% after saying "done" reads as a bug.
  update: (patch) =>
    set((s) => {
      const { step, steps, bytes, position, made, ...job } = patch;
      const now = Date.now();
      const live = s.live ? advanced(s.live, patch, now) : null;
      // The dialog's job follows the export that is rendering: its bar is that feed's, which never goes back.
      const share = live && job.fraction !== undefined ? { fraction: live.fraction } : {};
      const moved =
        s.phase === "preparing" || s.phase === "rendering"
          ? { ...s, ...job, ...share, ...jobPaced(s, patch, now) }
          : s;
      return live ? { ...moved, live } : moved;
    }),
  finish: (patch) =>
    set((s) => ({ ...s, ...patch, abort: null, checkingChip: false, checkingSignIn: false })),
  reset: () => set({ ...IDLE, abort: null }),
  beginLive: (jobId) => {
    const now = Date.now();
    set((s) => ({
      // The dialog's own job is moved by whichever export is rendering (see `update`): its rule starts again with each new feed, so what an
      // earlier attempt latched (finishing, taking longer) is not said of this one while the job is all the dialog has to read.
      timeLeft: NO_TIME_LEFT,
      pace: startPace(),
      live: freshFeed(jobId, "preparing", now),
      // The one that was rendering is not any more, but it has not settled: it may still be checking the
      // file or saving it, and it keeps saying so. The next turn only comes once its render process is
      // over (even one that failed or was stopped, which never said "checking"), so it is never left
      // looking like a render that stands still.
      finishing:
        s.live && s.live.jobId !== jobId
          ? {
              ...s.finishing,
              [s.live.jobId]: {
                ...s.live,
                stage:
                  s.live.stage === "preparing" || s.live.stage === "rendering"
                    ? "checking"
                    : s.live.stage,
              },
            }
          : s.finishing,
    }));
  },
  beginChecking: (jobId) =>
    set((s) =>
      s.live?.jobId === jobId || jobId in s.finishing
        ? s
        : { finishing: { ...s.finishing, [jobId]: freshFeed(jobId, "checking", Date.now()) } },
    ),
  // A word about an export is about that export, whether it is the one rendering or one finishing; a word
  // about one that already settled is about nothing.
  setLiveStage: (jobId, stage) =>
    set((s) => {
      const now = Date.now();
      if (s.live && s.live.jobId === jobId) return { live: { ...s.live, stage, lastMoveAt: now } };
      const other = s.finishing[jobId];
      return other
        ? { finishing: { ...s.finishing, [jobId]: { ...other, stage, lastMoveAt: now } } }
        : s;
    }),
  endLive: (jobId) =>
    set((s) => {
      const ending = s.live !== null && s.live.jobId === jobId;
      if (!ending && !(jobId in s.finishing)) return s;
      const rest = { ...s.finishing };
      delete rest[jobId];
      return {
        live: ending ? null : s.live,
        finishing: rest,
        // The dialog's own job follows whichever export renders (see `update`): when that feed has ended its answer is no one's, and the next
        // attempt's (a restart waits for its turn) must not be told what the last one latched.
        ...(ending ? { timeLeft: NO_TIME_LEFT, pace: startPace() } : {}),
      };
    }),
  setLiveBusy: (jobId, busy, parts = []) =>
    set((s) => {
      const busyParts = busy === true ? [...parts] : [];
      const same = (feed: ExportLive): boolean =>
        feed.busy === busy && (feed.busyParts ?? []).join() === busyParts.join();
      if (s.live && s.live.jobId === jobId)
        return same(s.live) ? s : { live: { ...s.live, busy, busyParts } };
      const other = s.finishing[jobId];
      return other && !same(other)
        ? { finishing: { ...s.finishing, [jobId]: { ...other, busy, busyParts } } }
        : s;
    }),
  setLiveAsking: (jobId, asking) =>
    set((s) => {
      if (s.live && s.live.jobId === jobId)
        return (s.live.asking === true) === asking ? s : { live: { ...s.live, asking } };
      const other = s.finishing[jobId];
      return other && (other.asking === true) !== asking
        ? { finishing: { ...s.finishing, [jobId]: { ...other, asking } } }
        : s;
    }),
  setLiveAskingLong: (jobId, askingLong) =>
    set((s) => {
      if (s.live && s.live.jobId === jobId)
        return (s.live.askingLong === true) === askingLong
          ? s
          : { live: { ...s.live, askingLong } };
      const other = s.finishing[jobId];
      return other && (other.askingLong === true) !== askingLong
        ? { finishing: { ...s.finishing, [jobId]: { ...other, askingLong } } }
        : s;
    }),
}));

/** What is known about an export's run: the feed of the one rendering, or of one that is finishing. The id may be any attempt's of
 *  the export (the Export dialog holds the first's): the feed is the live attempt's (exportAttempts.ts). */
export function liveFeedOf(
  state: Pick<ExportState, "live" | "finishing">,
  jobId: string,
): ExportLive | null {
  const id = attempts.current(jobId);
  if (state.live && state.live.jobId === id) return state.live;
  return state.finishing[id] ?? null;
}

/** The live feed after a progress report. Movement is a change in the frame count, the output position, the output's
 *  size or the part being made: ffmpeg prints a block every half second even when it is stuck, and a stuck one repeats
 *  the same numbers, so a block arriving is not a sign of life, a block that differs is. The share shown (the bar) never
 *  goes back within an attempt: a report of less is the share already made, as the time-left rule reads it.
 *  The time-left rule (exportTimeLeft.ts) takes every report, moved or not, at the moment it landed: a report that
 *  says nothing new is the rule's evidence that the pace has dropped. */
function advanced(live: ExportLive, patch: ProgressPatch, now: number): ExportLive {
  const bytes = patch.bytes !== undefined && patch.bytes > 0 ? patch.bytes : live.bytes;
  const position =
    patch.position !== undefined && Number.isFinite(patch.position)
      ? patch.position
      : live.position;
  // The pictures' share, like the bar, never goes back within an attempt.
  const made = patch.made !== undefined ? forward(live.made ?? null, patch.made) : live.made;
  const next: ExportLive = {
    ...live,
    fraction: patch.fraction !== undefined ? forward(live.fraction, patch.fraction) : live.fraction,
    etaSec: patch.etaSec !== undefined ? patch.etaSec : live.etaSec,
    speed: patch.speed !== undefined ? patch.speed : live.speed,
    frame: patch.frame !== undefined ? patch.frame : live.frame,
    step: patch.step !== undefined ? patch.step : live.step,
    steps: patch.steps !== undefined ? patch.steps : live.steps,
    ...(bytes !== undefined ? { bytes } : {}),
    ...(position !== undefined ? { position } : {}),
    ...(made !== undefined ? { made } : {}),
  };
  const moved =
    next.frame !== live.frame ||
    next.fraction !== live.fraction ||
    next.step !== live.step ||
    next.bytes !== live.bytes ||
    next.position !== live.position;
  const pace = notePace(live.pace ?? startPace(), {
    at: now,
    fraction: next.fraction ?? Number.NaN,
    step: next.step,
    steps: next.steps,
  });
  const reported = { ...next, pace, timeLeft: pace.value };
  return moved ? { ...reported, lastMoveAt: now } : reported;
}

/** The share to show after a report of `reported`: never less than the share already shown. A report with no share
 *  (null) leaves a share already shown as it is. */
function forward(shown: number | null, reported: number | null): number | null {
  if (reported === null || !Number.isFinite(reported)) return shown ?? reported;
  return shown !== null && Number.isFinite(shown) ? Math.max(shown, reported) : reported;
}

/** What a report does to the dialog's own job: its time-left rule takes the report (its share, and the part it names) at the moment it landed.
 *  A report that names no share is the share the job already has. */
function jobPaced(
  job: Pick<ExportJob, "fraction" | "pace">,
  patch: ProgressPatch,
  now: number,
): Pick<ExportJob, "pace" | "timeLeft"> {
  const fraction = patch.fraction !== undefined ? patch.fraction : job.fraction;
  const pace = notePace(job.pace ?? startPace(), {
    at: now,
    fraction: fraction ?? Number.NaN,
    step: patch.step,
    steps: patch.steps,
  });
  return { pace, timeLeft: pace.value };
}

/** True while a render is running — the menu uses this to refuse a second one. */
export function exportRunning(): boolean {
  const p = useExportJob.getState().phase;
  return p === "preparing" || p === "rendering";
}

/** Whether the dialog's own export says it waits for the chip's test (art-daddy/backlog#750): only while that job prepares and
 *  has no id yet. A word left over from a wait that another export ended late never shows on a job that is past it. */
export const saysCheckingChip = (s: ExportJob): boolean =>
  s.phase === "preparing" && s.jobId === null && s.checkingChip;

/** The same for the wait for the check of the saved sign-in (art-daddy/backlog#1143). */
export const saysCheckingSignIn = (s: ExportJob): boolean =>
  s.phase === "preparing" && s.jobId === null && s.checkingSignIn;
