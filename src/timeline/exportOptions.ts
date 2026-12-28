// Export delivery options: the size, quality and rate the finished video is written at.
//
// Deliberately applied at the OUTPUT stage rather than by rebuilding the composite at a different
// canvas size: the timeline composes at its own resolution and is scaled once on the way out, so
// changing a preset can never move a clip, resize a caption, or perturb the filtergraph a default
// export produces. A default export must stay byte-identical to what it was before presets
// existed, and there is a golden gate that says so.
export type ExportResolution = "source" | "2160p" | "1440p" | "1080p" | "720p" | "480p";
export type ExportQuality = "high" | "medium" | "low";
export type ExportEngine = "file-sequence-v1" | "partition-pipes-v1" | "auto";
export type ExportMode = "quality" | "fast";
export type { ExportEncoder } from "./exportEncoder";

import { exportFlag } from "../api/exportFlags";
import type { Branding } from "./branding";
import type { FeatureLoads } from "./costShape";
import type { ChoiceFacts } from "./exportChoice";
import { PC_CORRECTED_ESTIMATE } from "./estimateRule";
import {
  CHIP_CAUTIOUS_GAIN,
  FASTER_X264_GAIN,
  encoderIdFor,
  sizeClassOf,
  type ChipMaker,
  type ExportEncoder,
  type X264Threads,
} from "./exportEncoder";
import { rungOf, type PeakSample, type Plan, type Rung } from "./exportPlan";
import { STREAMED_PART_SECONDS, STREAMED_SOURCE_INPUTS } from "./exportParts";
import { segmentRefusal } from "./exportSegments";
import { segmentMakerSwitchedOff } from "./segmentMakers";
import type { LeanOptions } from "./leanOptions";
import type { RenderWorkload } from "./renderPlan";
import type { ExportResources } from "../platform/host";

/** Bump when exports get faster, slower or hungrier; measurements from before then stop estimating. 2: 0.28.0's lean render paths and gentler
 *  rungs made many exports faster and hungrier in other ways, so the times and peaks 0.27.0 stored (revision 1) no longer describe them. */
export const EXPORT_SPEED_REVISION = 2;

/** The largest picture whose streamed final x264 runs STREAMED_X264_THREADS threads: DCI 4K. Above it (6K, 8K) nothing was measured, and the
 *  final keeps the count it had: two, and one above LARGE_PICTURE_PIXELS (`finalEncoderPolicy`). */
export const STREAMED_X264_MAX_PIXELS = 4096 * 2160;

/** The threads the streamed engine's final x264 runs up to STREAMED_X264_MAX_PIXELS at the normal setting (art-daddy/backlog#596, 13 Dec
 *  2026). Measured in pairs on the public client's GitHub runners (4 processors on Windows and Linux, 3 on the Mac) on a ten-minute 1080 x 1920
 *  export: 1.60 to 1.65 times as fast as one thread and 1.09 to 1.17 times as fast as two, its peak at most half a GiB above one thread's and far
 *  under the least memory a worker is given (src-tauri/src/jobs/budget.rs); at 4K 1.06 to 1.07 times as fast as two. x264's own count (one and a
 *  half per processor) gained at most a few percent more there and grows with the PC, as its memory does (what made the one-pass engine leave
 *  4K: FILE_SEQUENCE_MAX_PIXELS), so the count is pinned and the file does not depend on the PC's processor count. The faster setting (x264
 *  veryfast) was measured the same way and four threads gained it nothing (0.93 to 1.05 times at 1080 x 1920, 0.99 to 1.00 at 4K): it keeps
 *  the counts it had. And only while the switches of the app's own restart are on ({@link extraThreadsSwitchedOn}): off, nothing runs it. */
export const STREAMED_X264_THREADS = 4;

/** What the STREAMED_X264_THREADS threads may add to an export's memory peak over the threads it ran before art-daddy/backlog#596, for the plan
 *  that reads this PC's runs of the same export at the old count where it has none of its own at four (render.ts `planned`). The largest rise
 *  any measured pair showed, rounded up: +699 MiB on the Mac runner at 720 x 1280 (13 Dec 2026, the peak of every ffmpeg of the export sampled
 *  every 2 s); most pairs rose 50 to 410 MiB (Windows: +405 at 1080 x 1920, +158 at 4K). A prediction, never a guarantee: a stop the
 *  four threads cause is started again on the old count wherever it comes (exportRestart.ts, the row `extra_memory`). */
export const STREAMED_X264_EXTRA_BYTES = 768 * 1024 * 1024;

/** Whether an encoder id is the streamed final's x264 on STREAMED_X264_THREADS: a count no frugal build runs (`finalEncoderPolicy` gives a
 *  frugal build the threads before art-daddy/backlog#596), so a memory stop of it can always start again on fewer. The id names the count. */
export function runsExtraThreads(encoder: ExportEncoder | null | undefined): boolean {
  return encoder === encoderIdFor({ kind: "x264", threads: STREAMED_X264_THREADS });
}

/** Whether the server's switches let the streamed final's x264 run STREAMED_X264_THREADS (art-daddy/backlog#596): those of the app's own
 *  restart after a memory stop, the net the four threads run on (exportRestart.ts, the row `extra_memory`). Read again at every build and
 *  every choice (`finalEncoderPolicy`): with either off, an export is built, chosen and estimated as before #596, its encoder id and the
 *  history its choice reads included, and one already built on four threads is built again before the app process is handed it
 *  (render.ts `prepareRenderSubmission`, its `replan`). */
export function extraThreadsSwitchedOn(): boolean {
  return exportFlag("auto_restart") && exportFlag("memory_restart");
}

/** The encoder an export runs and is remembered under. The chip is used only when Fast was chosen AND a chip is named
 *  (exportEncoder.ts `chooseEncoder` decides that); the faster setting only for Full quality's processor path. The one-pass engine's
 *  x264 is today's encoder, id for id. The streamed engine pins its final x264's threads, and the id names the count: at the normal
 *  setting four up to STREAMED_X264_MAX_PIXELS and above it the count it had before art-daddy/backlog#596, two (one above
 *  LARGE_PICTURE_PIXELS, art-daddy/backlog#599). Built frugal (render.ts ExportOptions `frugal`), or on the threads before
 *  (ExportOptions `threadsBefore`, which render.ts passes here as `frugal`), or while the switches of the four threads are off
 *  ({@link extraThreadsSwitchedOn}), it keeps the counts it had before art-daddy/backlog#596, one up to 1080p, two above and one above
 *  LARGE_PICTURE_PIXELS (`streamedOnTwoThreads`), so a stop for memory starts again on the command that ran before, and with the switches
 *  off every reader of this policy (the builder, the encoder's choice, the estimates) is as before #596; the faster setting keeps them too
 *  (STREAMED_X264_THREADS). */
export function finalEncoderPolicy(
  output: { width: number; height: number },
  engine: ExportEngine,
  mode: ExportMode = "quality",
  route: { chip?: ChipMaker | null; faster?: boolean; frugal?: boolean } = {},
): { encoder: ExportEncoder; threads: X264Threads | null } {
  return encoderPolicy(output, engine, mode, route, extraThreadsSwitchedOn());
}

/** `finalEncoderPolicy` with the switches' answer given: `extraThreads` false is the policy before art-daddy/backlog#596. */
function encoderPolicy(
  output: { width: number; height: number },
  engine: ExportEngine,
  mode: ExportMode,
  route: { chip?: ChipMaker | null; faster?: boolean; frugal?: boolean },
  extraThreads: boolean,
): { encoder: ExportEncoder; threads: X264Threads | null } {
  const chip = mode === "fast" ? (route.chip ?? null) : null;
  const streamed = engine === "partition-pipes-v1";
  if (chip !== null)
    return { encoder: encoderIdFor({ kind: chip, threads: null }), threads: streamed ? 1 : null };
  if (!streamed)
    return {
      encoder: encoderIdFor({ kind: route.faster ? "x264_fast" : "x264", threads: null }),
      threads: null,
    };
  const pixels = output.width * output.height;
  // The counts the streamed final x264 ran before art-daddy/backlog#596 (one above LARGE_PICTURE_PIXELS since art-daddy/backlog#599).
  const before = streamedOnTwoThreads(output, engine) ? 2 : 1;
  if (route.faster)
    return { encoder: encoderIdFor({ kind: "x264_fast", threads: before }), threads: before };
  const threads: X264Threads =
    route.frugal || !extraThreads
      ? before
      : pixels <= STREAMED_X264_MAX_PIXELS
        ? STREAMED_X264_THREADS
        : before;
  return { encoder: encoderIdFor({ kind: "x264", threads }), threads };
}

/** A picture above this many pixels (6K and 8K; 4096 x 4096 holds every canvas up to 5K) is too large for the memory a 16 GB PC gives it
 *  when the streamed engine draws it as it draws smaller ones. The limits a 16 GB PC got until 16 Dec 2026 (no export has had one since:
 *  3.5 GiB resident and 4 GiB committed at the least) stopped 2 seconds of an 8K canvas at once: its producer's lossless ffv1 encode holds
 *  a packet buffer of about 1.2 GB for each frame, and x264 holds about 87 MB for each frame in its lookahead (40 at its default preset),
 *  its B-frames and its threads, and 151 MB for each reference. Measured on 13 Dec 2026, with the shipped ffmpeg, producer and final
 *  together: 8,696 MiB committed and 7,438 MiB resident (about 2,100 MiB the producer). So above it, and on the streamed engine only (its
 *  producers draw the canvas, its final encodes the picture the export delivers, and each is held by its own size):
 *  - the producers hand their frames over raw (render.ts `rawIntermediate`): the same pixels as ffv1 (the delivered file was the same, byte
 *    for byte, on both encoder settings), 848 MiB in the producer instead of about 2.1 GiB; the frames cross a pipe and are never stored;
 *  - the processor's final encode runs on one thread instead of two (`streamedOnTwoThreads`), so x264 holds the frames of one thread;
 *  - x264 looks at most 10 frames ahead (render.ts `LARGE_PICTURE_LOOKAHEAD`, the faster setting's own default), as many as it would
 *    hold at the faster setting.
 *  Together 3,730 MiB committed and 3,450 MiB resident at the normal setting, 3,678 and 3,413 at the faster one. At the faster setting (the
 *  one the app picks for a long export) the file was the same quality (PSNR 43.9474 and SSIM 0.98988 against its source, before and after) and
 *  the export took 0.44 to 0.88 times as long; at the normal setting the file was 0.65% smaller and 0.22 dB lower in PSNR (SSIM 0.9934 against
 *  0.9941) and the export took 0.93 to 1.34 times as long (two windows of a busy 16-thread PC each). The same settings on every PC and in a
 *  frugal build (ExportOptions `frugal`), so what is made never depends on the PC (art-daddy/backlog#599). With the end card, the watermark and
 *  sound that still peaked over the least resident limit, so where the streamed engine would draw the export with one producer the Automatic
 *  policy draws it in one command, with the same settings and the same file (`finalEncoderKind`'s `processor-large`). */
export const LARGE_PICTURE_PIXELS = 4096 * 4096;

/** Whether the streamed engine's processor encode of a delivered `output` runs on two threads: above HD, up to LARGE_PICTURE_PIXELS. Any other
 *  population an export is measured under (one pass, segments) is not the streamed engine's. */
function streamedOnTwoThreads(
  output: { width: number; height: number },
  engine: CalibrationEngine,
): boolean {
  const pixels = output.width * output.height;
  return engine === "partition-pipes-v1" && pixels > 1920 * 1080 && pixels <= LARGE_PICTURE_PIXELS;
}

// ffmpeg opens every input of a command at the start and decodes each on its own pool of frame threads, so the decoders hold (inputs x
// threads) decoded frames at once. Its default thread count follows the processor count, up to 16, so memory grew with the machine as well as
// the project: 21 clips of 1080p peaked at 3.2 GiB of the 3.5 GiB a worker may use on a 16-processor machine and 1.4 GiB with one thread per
// input, and at each of 4, 8 and 16 processors the delivered file was byte for byte the same with and without the limit. A command therefore
// shares a budget of decoder frame threads between its video inputs instead of giving each a pool: floor(24 / inputs) each, so 8 for 3 inputs, 4
// for 6, 3 for 8, 2 up to 12 and 1 from 13 (at least one each, so past 24 inputs the total is the number of inputs). That keeps the parallelism
// where there are few inputs to decode and bounds the memory where there are many. Up to FRAME_THREADED_INPUTS_MAX inputs a command keeps
// ffmpeg's defaults, so the commands of small projects do not change. The streamed engine decodes every input on one thread. A count that is not
// a whole number of inputs gets the most conservative answer, one thread. This is the count of a command built with no memory ceiling, and the
// floor of one that has one: a one-pass export the graphics chip encodes, planned on a PC whose free memory was read, raises it to what a share of
// its ceiling holds (decoderBudget.ts, art-daddy/backlog#474), except when it is built frugal (ExportOptions `frugal`), which keeps this count.
export const FRAME_THREADED_INPUTS_MAX = 2;
export const DECODER_FRAME_THREAD_BUDGET = 24;

export function decoderThreads(engine: ExportEngine, videoInputs: number): number | null {
  if (engine === "partition-pipes-v1") return 1;
  if (!Number.isInteger(videoInputs) || videoInputs < 0) return 1;
  if (videoInputs <= FRAME_THREADED_INPUTS_MAX) return null;
  return Math.max(1, Math.floor(DECODER_FRAME_THREAD_BUDGET / videoInputs));
}

// The one-pass engine's software encoder keeps frame and lookahead buffers per thread, and its default thread count follows the processor
// count (one and a half per processor), so its memory grows with the machine as well as the picture. At 4K with every default, one clip failed
// outright on a 16-processor Windows machine (the 4 GiB job limit, x264 could not allocate a frame) and finished at 74 % of the resident cutoff on
// 8; eight clips failed on 4, 8 and 16. The streamed engine, whose final encoder was pinned to two threads then (four up to DCI 4K since
// art-daddy/backlog#596: STREAMED_X264_THREADS, a count that does not grow with the PC), finished the same projects at 2.1-2.7
// GiB on 4, 8 and 16 processors. Pictures above this size therefore leave the one-pass engine under the Automatic policy when the processor (x264)
// encodes, up to LARGE_PICTURE_PIXELS: above that x264 runs on one thread with a short lookahead on either engine, and such a picture is drawn as the
// chip's is (`exceedsOnePass`). The graphics chip keeps no such buffers on the processor, so a picture the chip encodes stays in one pass (`exceedsOnePass`) where the
// project has few clips (CHIP_ONE_PASS_MAX_CLIPS). The size is the one the render composites at (the authored canvas made even), and a delivery
// preset never exceeds it because presets never upscale.
export const FILE_SEQUENCE_MAX_PIXELS = 2560 * 1440;

// One command opens every input at the start, and each video input holds its decoder's frames until its clip is drawn, about 150 MB for a 4K
// clip on one decoder thread; the streamed engine opens only one part's inputs at a time (a part is at most 60 s). Measured on 4K cuts (8 Dec
// 2026, peak commit): one command held 0.75 GB with 4 clips, 1.2 GB with 8, 2.5 GB with 16 and 5.1 GB with 32, where a streamed producer held
// 0.9 GB with 4 and 1.4 GB with 8, its final beside it. So a picture above FILE_SEQUENCE_MAX_PIXELS that the chip encodes stays in one pass only
// for at most this many clips (video and pictures); a project with more keeps the streamed engine, as it did.
export const CHIP_ONE_PASS_MAX_CLIPS = 8;

// How the streamed engine divides an export (its parts' length, the sources one command reads) lives in exportParts.ts, which the rule of long
// exports in segments reads too; re-exported here for everything that reads it from the export's options.
export { STREAMED_PART_SECONDS, STREAMED_SOURCE_INPUTS } from "./exportParts";

/** Whether the streamed engine draws an export of this length in one part: its frames, at most STREAMED_PART_SECONDS of the whole frames a
 *  second the streamed engine counts in (render.ts `segmentedRenderPlan` cuts a longer span). The frames are counted at the canvas's own rate,
 *  never fewer than the streamed engine counts, so an export it cuts is never read as one part (at a rate that is not whole, a little
 *  shorter one is read as cut too: from 58.1 s at 29.97 frames a second, from 57.6 s at 23.976; such a rate keeps the streamed engine on the
 *  chip anyway, `streamedOnCanvasFrames`). A length that is not a number is not one part. */
export function streamedInOnePart(
  workload: Pick<RenderWorkload, "durationSeconds" | "fps">,
): boolean {
  const frames = Math.round(workload.durationSeconds * workload.fps);
  return Number.isFinite(frames) && frames <= renderedFps(workload.fps) * STREAMED_PART_SECONDS;
}

/** Whether the streamed engine counts an export's frames as its canvas does: at a whole frame rate. The render counts whole frames a second
 *  (render.ts: the canvas's rate cut to a whole number), and the streamed engine draws the frames of that count that its window holds, so at a
 *  rate that is not whole (29.97, 59.94, 23.976) its window is not the canvas's length, and one pass drawing the canvas's own length ends its
 *  picture elsewhere: the end card one frame later at 29.97 (59 of 88 frames differed), one frame more at 59.94 (180 against 179; the narrow
 *  check of art-daddy/artdaddy#154, 9 Dec 2026). So the chip keeps a picture above FILE_SEQUENCE_MAX_PIXELS in one pass only at a whole rate,
 *  where the two windows are the same frames. A rate that is not a number is not whole. */
export function streamedOnCanvasFrames(workload: Pick<RenderWorkload, "fps">): boolean {
  return Number.isInteger(workload.fps) && workload.fps > 0;
}

export function exceedsFileSequencePicture(canvas: { width: number; height: number }): boolean {
  return canvas.width * canvas.height > FILE_SEQUENCE_MAX_PIXELS;
}

export interface ExportEstimates {
  readonly memoryBytes: number | null;
  readonly temporaryBytes: number | null;
  readonly finalBytes: number | null;
  readonly seconds: number | null;
  /** The low end of the range `seconds` stands behind, when it has one. The warning that an export cannot finish inside the PC's execution limit
   *  reads this and not `seconds`, so a pessimistic estimate never blocks an export 0.27.0 let through. Absent (or not a time at or under `seconds`):
   *  `seconds` itself. */
  readonly secondsLow?: number | null;
  /** `seconds` is a guess from the size of the export, not a measurement made on this device. */
  readonly secondsGuessed?: boolean;
  /** How `seconds` was made ({@link TimeBasis}). Absent from the decision estimate ({@link estimateExport}), and from the shown one under the
   *  rule before art-daddy/backlog#366 (estimateRule.ts). */
  readonly basis?: TimeBasis;
}

/** How an estimate's time was made: `same-kind`, from at least {@link FEW_EXPORTS} of this PC's exports of exactly its kind; `few-of-kind`,
 *  from one or two of them; `pc-scaled`, the guess from the export's size corrected by this PC's other exports (a segmented export's streamed
 *  ones and the four threads' frugal ones among them); `guess`, the guess from the size alone. Only `same-kind` is sure: every other time is
 *  a rough guess, held near the guess without history ({@link FEW_EXPORTS_REACH}). */
export type TimeBasis = "same-kind" | "few-of-kind" | "pc-scaled" | "guess";

export interface ExportBudgets {
  readonly memoryBytes: number | null;
  readonly temporaryBytes: number | null;
  readonly executionSeconds: number | null;
}

export interface ExportCalibration {
  readonly workload: RenderWorkload;
  readonly output: { width: number; height: number; fps: number };
  readonly quality: string;
  /** The population this measurement belongs to ({@link CalibrationEngine}): the engine that ran it, or `segments-v1` for a long export drawn in
   *  segments, whose steps run as a plain sequence on the one-pass engine's backend but whose time and memory are their own. */
  readonly engine: CalibrationEngine;
  readonly encoder?: ExportEncoder;
  readonly revision?: number;
  readonly elapsedSeconds: number;
  /** What its time says of this PC's pace, for the time a person reads, where that is not `elapsedSeconds`: 0 when its run cannot say it
   *  (another export shared the PC with it, or its wall and monotonic clocks disagreed), else its time by the monotonic clock, where the
   *  wall clock was a second or more off it. What the app decides by itself reads `elapsedSeconds`, so the correction never changes an export
   *  by itself (art-daddy/artdaddy#303). Absent: it says its `elapsedSeconds`, as every measurement saved before. */
  readonly paceSeconds?: number;
  readonly finalBytes: number;
  readonly memoryBytes: number | null;
  readonly temporaryBytes: number | null;
  /** The rung the export ran at (exportPlan.ts); absent is the normal one, which is what every measurement
   *  made before rungs existed ran at. */
  readonly rung?: Rung;
  /** A compact summary of the project it measured: its features by the frames they ran on. Absent on every measurement made before there were
   *  summaries, which are valid as they are. Nothing reads it yet. */
  readonly cost?: FeatureLoads;
  /** What its TIME is worth to the estimate (art-daddy/backlog#366); everything else it measured (the memory peak and the rung the plan
   *  reads, the temporary space, the file's size) is worth the same whatever this says. `watched`: the run's watch saw it working from its
   *  start to its end, so its time is this PC's pace (every measurement learned since that rule). `disproved`: a later export of its kind
   *  took less than an {@link OUTRUN_FACTOR}th of the time it says, and nothing it measured explains that (see {@link disproves}), or an
   *  older build saved it for a run nobody watched (store/exportJob.ts), so the estimate does not read its time. Absent: saved before that
   *  rule, and nothing has disproved it. */
  readonly timing?: CalibrationTiming;
  /** For a measurement learned under that rule: its run's longest standstill, in seconds, when it stood still that long at all
   *  (exportTrace.ts `STANDSTILL_SECONDS`; the time before its first picture counts), its processes busy or unread. A standstill can
   *  be waiting the watch could not prove, so a later export of its kind can disprove the time it explains ({@link disproves}). Absent:
   *  its run never stood still that long, or it was saved before such stretches were recorded. */
  readonly standstillSeconds?: number;
  /** Which settings its memory peak was measured with (art-daddy/backlog#474): `extra_memory` when its command spent extra memory for
   *  speed (render.ts `spendsExtraMemory`), absent for today's command, which every measurement made before such settings existed ran. */
  readonly settings?: "extra_memory";
  /** The run stopped for memory (its own ceiling or the PC's floor) before it finished: its peak, at least the limit it stopped at, is
   *  all it measured. It has no time and no file (`elapsedSeconds` and `finalBytes` are 0), so no estimate and no rung reads it; only the
   *  plan's choice of the frugal command does ({@link extraMemoryPeaks}). Kept only for a run that spent extra memory. */
  readonly stopped?: true;
}

export type CalibrationTiming = "watched" | "disproved";

/** Which population of this PC's measurements an export's time, memory and size are kept under and read from: the engine that runs it, except
 *  a long export drawn in segments (exportSegments.ts), which is `segments-v1` whatever runs its steps. Its steps run as a plain sequence on the
 *  one-pass engine's backend (its selection's `file-sequence-v1`), so the backend cannot say it: a segmented run kept under the backend shared a
 *  key with real one-pass runs of the same shape, and a dialog that reads a long 4K export as streamed never read it (review of #170, S4). Until
 *  this PC has a segmented run of a kind, its estimate is the streamed export's time and file ({@link estimateExport}), and its memory nobody's.
 *  Local only: what the app reports names the engine as it did ("one_pass"), with no new value (exportQueue.ts). The plan's own is render.ts
 *  `calibrationEngineOf`; the Export dialog's reading of it from the project, before a plan exists, is {@link dialogCalibrationEngine}. */
export type CalibrationEngine = ExportEngine | "segments-v1";

/** The populations a measurement may be saved under (store/exportJob.ts keeps no other). */
export const CALIBRATION_ENGINES: readonly CalibrationEngine[] = [
  "file-sequence-v1",
  "partition-pipes-v1",
  "segments-v1",
];

/** The engine a population's exports run on: a segmented export's steps run as a plain sequence, as the one-pass engine's backend runs. */
export function executionEngineOf(population: CalibrationEngine): ExportEngine {
  return population === "segments-v1" ? "file-sequence-v1" : population;
}

/** The engine whose final encoder a population's exports run, for its encoder id (`finalEncoderPolicy`): each segment of a segmented export is
 *  encoded as the streamed final encodes its frames (render.ts `segmentedPlan`), so on the streamed engine's encoder, the chip or x264 on the
 *  final's threads (art-daddy/backlog#606), though its steps run as the one-pass engine's backend runs them ({@link executionEngineOf}). */
export function encoderEngineOf(population: CalibrationEngine): ExportEngine {
  return population === "segments-v1" ? "partition-pipes-v1" : population;
}

/** Where the processor's frugal measurements of the same export are kept (the held estimate reads them, estimator.ts): a frugal build is
 *  never drawn in segments, so the processor's frugal run of an export drawn in segments is a streamed one. */
export function processorPopulationOf(population: CalibrationEngine): CalibrationEngine {
  return population === "segments-v1" ? "partition-pipes-v1" : population;
}

/** Whether the estimate reads a measurement's time ({@link ExportCalibration.timing}). */
const timeCounts = (sample: ExportCalibration): boolean => sample.timing !== "disproved";

/** Whether a measurement's time says this PC's pace to a person: the estimate reads it, its run could say it
 *  ({@link ExportCalibration.paceSeconds}), and its engine and encoder are words: a record kept with a list holding one
 *  (exportJob.ts) says no pace, as the reads of the pace ask them for more than equality (review of art-daddy/artdaddy#303, F4). */
const paceCounts = (sample: ExportCalibration): boolean =>
  timeCounts(sample) &&
  sample.paceSeconds !== 0 &&
  typeof sample.engine === "string" &&
  typeof (sample.encoder ?? "x264-crf") === "string";

/** Whether a measurement is of the same kind of export: the same picture, layers, rate, quality, population ({@link CalibrationEngine}) and
 *  encoder, under the current speed revision. */
function ofKind(
  sample: ExportCalibration,
  workload: RenderWorkload,
  output: ExportCalibration["output"],
  quality: string,
  engine: CalibrationEngine,
  encoder: ExportEncoder,
): boolean {
  return (
    (sample.encoder ?? "x264-crf") === encoder &&
    sample.revision === EXPORT_SPEED_REVISION &&
    sample.quality === quality &&
    sample.engine === engine &&
    sample.workload.width === workload.width &&
    sample.workload.height === workload.height &&
    sample.workload.fps === workload.fps &&
    sample.output.width === output.width &&
    sample.output.height === output.height &&
    sample.output.fps === output.fps &&
    sample.workload.peakMediaLayers === workload.peakMediaLayers &&
    sample.workload.peakVisualLayers === workload.peakVisualLayers
  );
}

/** The earlier exports a measurement may speak for: the same picture, layers, rate, quality, engine and
 *  encoder, under the current speed revision. The ONE filter, so the estimate and the plan's peak
 *  prediction can never disagree about what matches. A stop ({@link ExportCalibration.stopped}) has no time and no file, so
 *  it is never one of them. The native exporter QA counts a pass's history with it too (scripts/qa/exporterHistory.ts). */
export function matchingCalibrations(
  workload: RenderWorkload,
  output: ExportCalibration["output"],
  quality: string,
  engine: CalibrationEngine,
  history: readonly ExportCalibration[],
  encoder: ExportEncoder,
): ExportCalibration[] {
  return history.filter(
    (sample) =>
      ofKind(sample, workload, output, quality, engine, encoder) &&
      sample.workload.durationSeconds > 0 &&
      sample.elapsedSeconds > 0 &&
      Number.isFinite(sample.elapsedSeconds) &&
      sample.finalBytes > 0 &&
      Number.isFinite(sample.finalBytes),
  );
}

/** The peak memory earlier exports of this shape reached on this PC, each with the rung it ran at and the settings it ran with:
 *  what the plan predicts from. */
export function peakSamples(
  workload: RenderWorkload,
  output: ExportCalibration["output"],
  quality: string,
  engine: CalibrationEngine,
  history: readonly ExportCalibration[],
  encoder: ExportEncoder = "x264-crf",
): PeakSample[] {
  return matchingCalibrations(workload, output, quality, engine, history, encoder).map(
    (sample) => ({
      rung: rungOf(sample.rung),
      bytes: sample.memoryBytes,
      ...(sample.settings === "extra_memory" ? { settings: sample.settings } : {}),
    }),
  );
}

/** The peaks this PC reached on this shape with an encoder, each at its rung: every finished run's, with the settings it ran with (the tag
 *  `extra_memory` kept where it ran them), and every stop's, which is recorded only for a command that spends extra memory for speed and is
 *  at least the limit it stopped at. What the plan reads of a count of threads that ran here, whatever else the run spent (render.ts
 *  `fourThreadsKept`). */
export function encoderPeaks(
  workload: RenderWorkload,
  output: ExportCalibration["output"],
  quality: string,
  engine: CalibrationEngine,
  history: readonly ExportCalibration[],
  encoder: ExportEncoder = "x264-crf",
): PeakSample[] {
  const finished = peakSamples(workload, output, quality, engine, history, encoder);
  const stops = history
    .filter(
      (sample) =>
        sample.stopped === true &&
        sample.settings === "extra_memory" &&
        ofKind(sample, workload, output, quality, engine, encoder),
    )
    .map((sample) => ({
      rung: rungOf(sample.rung),
      bytes: sample.memoryBytes,
      settings: "extra_memory" as const,
    }));
  return [...finished, ...stops];
}

/** The peaks this PC reached on this shape with the settings that spend extra memory for speed, finished or stopped, each at its rung:
 *  what the plan reads to build an export frugal at once (render.ts `planned`). The one reader of a stop. */
export function extraMemoryPeaks(
  workload: RenderWorkload,
  output: ExportCalibration["output"],
  quality: string,
  engine: CalibrationEngine,
  history: readonly ExportCalibration[],
  encoder: ExportEncoder = "x264-crf",
): PeakSample[] {
  return encoderPeaks(workload, output, quality, engine, history, encoder).filter(
    (sample) => sample.settings === "extra_memory",
  );
}

export function estimateExportFromHistory(
  workload: RenderWorkload,
  output: ExportCalibration["output"],
  quality: string,
  engine: CalibrationEngine,
  history: readonly ExportCalibration[],
  encoder: ExportEncoder = "x264-crf",
): ExportEstimates {
  const samples = matchingCalibrations(workload, output, quality, engine, history, encoder);
  const maximum = (values: (number | null)[]) => {
    const valid = values.filter(
      (value): value is number => value !== null && Number.isFinite(value) && value >= 0,
    );
    return valid.length ? Math.ceil(Math.max(...valid)) : null;
  };
  const scale = (sample: ExportCalibration) =>
    Math.max(
      workload.durationSeconds / sample.workload.durationSeconds,
      workload.visualClips / Math.max(1, sample.workload.visualClips),
      workload.captionClips / Math.max(1, sample.workload.captionClips),
      workload.audioClips / Math.max(1, sample.workload.audioClips),
    );
  return {
    // The time is read only from measurements whose time counts (a disproved one's does not, art-daddy/backlog#366); the sizes and the
    // memory from every match, so a disproved time never takes what else a measurement measured from an estimate.
    seconds: maximum(
      samples.filter(timeCounts).map((sample) => sample.elapsedSeconds * scale(sample)),
    ),
    finalBytes: maximum(
      samples.map(
        (sample) =>
          (sample.finalBytes * workload.durationSeconds) / sample.workload.durationSeconds,
      ),
    ),
    memoryBytes: maximum(samples.map((sample) => sample.memoryBytes)),
    temporaryBytes: maximum(
      samples.map((sample) =>
        sample.temporaryBytes === null
          ? null
          : sample.temporaryBytes *
            Math.max(
              1,
              workload.visualClips / Math.max(1, sample.workload.visualClips),
              workload.captionClips / Math.max(1, sample.workload.captionClips),
            ),
      ),
    ),
  };
}

/** What counts as a long export: past this the person is asked, measured or guessed. */
export const LONG_EXPORT_SECONDS = 20 * 60;

/** How many times longer than a later export of the same kind took an earlier measurement may say it would take, before the later
 *  one shows that the earlier one's time was not this PC working: it waited (a stall, a sleep, a question, a closed app), which builds
 *  before the rule of art-daddy/backlog#366 learned, or stood still in a way its watch could not prove was waiting. The estimate keeps
 *  the slowest matching time, so without this one such time would hold every later estimate of its kind until 24 newer exports pushed
 *  it out. Generous on purpose: two projects of one kind can differ several times over in their effects, and the slower one is kept. */
export const OUTRUN_FACTOR = 8;

/** Whether `later` disproves `earlier`'s time: `earlier` says more than {@link OUTRUN_FACTOR} times what `later` took for `later`'s
 *  project, read the way the estimate reads it (so the two cannot disagree about what matches or how a measurement scales), and
 *  nothing `earlier` measured explains that. A measurement saved before the rule of art-daddy/backlog#366 (no `timing`) has nothing to
 *  explain it. One learned under the rule (`watched`) was seen working, except for its longest standstill (`standstillSeconds`): its
 *  time is disproved only when its run stood still at least as long as it moved, and without that standstill it would not say more
 *  than that. One that never stood still, a heavy project that moved all along, is never disproved by a lighter one. Only a time the
 *  estimate itself reads (the current speed revision, not disproved) can disprove another one. */
function disproves(later: ExportCalibration, earlier: ExportCalibration): boolean {
  if (earlier.timing === "disproved") return false;
  if (later.timing === "disproved" || later.revision !== EXPORT_SPEED_REVISION) return false;
  if (!Number.isFinite(later.elapsedSeconds) || later.elapsedSeconds <= 0) return false;
  const limit = OUTRUN_FACTOR * later.elapsedSeconds;
  const reading = (sample: ExportCalibration) =>
    estimateExportFromHistory(
      later.workload,
      later.output,
      later.quality,
      later.engine,
      [sample],
      later.encoder ?? "x264-crf",
    ).seconds;
  const said = reading(earlier);
  if (said === null || said <= limit) return false;
  if (earlier.timing === undefined) return true;
  const standstill = earlier.standstillSeconds ?? 0;
  const moving = earlier.elapsedSeconds - standstill;
  if (!(standstill > 0) || moving > standstill) return false;
  if (!(moving > 0)) return true;
  const without = reading({ ...earlier, elapsedSeconds: moving });
  return without !== null && without <= limit;
}

/** The history once a finished export's measurement is learned: the measurement last, the time of each earlier one it disproves
 *  ({@link disproves}) marked `disproved` and the rest of it kept as it was (the memory peak and the rung the plan reads, the sizes),
 *  and the newest `limit` kept. Nothing else changes: another kind of export (another picture, layers, rate, quality, engine, encoder or
 *  speed revision: what the estimate does not match) is never touched, and nor is a measurement whose own time explains it. Pure. */
export function withLearned(
  history: readonly ExportCalibration[],
  sample: ExportCalibration,
  limit: number,
): ExportCalibration[] {
  const judged = history.map((earlier) =>
    disproves(sample, earlier) ? { ...earlier, timing: "disproved" as const } : earlier,
  );
  return [...judged, sample].slice(-limit);
}

/** A history as it was saved, read the way it is learned: each measurement in turn, oldest first ({@link withLearned}). So the time of
 *  a measurement an older build kept stops counting once a later one in the same history disproves it. Pure. */
export function learnedHistory(
  samples: readonly ExportCalibration[],
  limit: number,
): ExportCalibration[] {
  return samples.reduce<ExportCalibration[]>(
    (history, sample) => withLearned(history, sample, limit),
    [],
  );
}

const HD30_PIXELS_PER_SECOND = 1920 * 1080 * 30;

/** What an encoder does to the processor's time before it has run on this PC: the gain the lab saw, taken cautiously
 *  (exportEncoder.ts). 1 for the processor's normal setting. */
function encoderGain(encoder: ExportEncoder): number {
  if (encoder.startsWith("chip-")) return CHIP_CAUTIOUS_GAIN;
  if (encoder.startsWith("x264-fast")) return FASTER_X264_GAIN;
  return 1;
}

/** The processor's normal setting that an encoder is measured against: a run on the threads the encoder itself runs, or on the threads the
 *  streamed engine gave x264 before art-daddy/backlog#596 (one up to 1080p, two above and one above LARGE_PICTURE_PIXELS). The faster setting:
 *  the normal setting on its own threads, so a streamed export is compared with the processor run it would have been. The chip: the run the
 *  estimate read before. A run on the four threads the normal setting gets since is faster, and the gain divided into it would promise the
 *  faster setting or the chip more than it gives. Where no such run exists (the normal setting's new streamed exports are remembered on four
 *  threads), the rule before guesses from the size; this PC's pace reads the four-thread run carried by {@link FOUR_THREADS_CARRY}. */
function processorEquivalent(
  encoder: ExportEncoder,
  engine: CalibrationEngine,
  output: { width: number; height: number },
): ExportEncoder {
  if (encoder === "x264-fast") return "x264-crf";
  if (encoder === "x264-fast-threads2") return "x264-crf-threads2";
  if (encoder.startsWith("chip-"))
    return streamedOnTwoThreads(output, engine) ? "x264-crf-threads2" : "x264-crf";
  return encoder;
}

/** The encoder the same export runs built frugal (render.ts ExportOptions `frugal`), where that is another one: the normal setting on
 *  the streamed engine's STREAMED_X264_THREADS threads runs the threads it had before art-daddy/backlog#596 (one up to 1080p, two above)
 *  when it is built frugal. Null for every other encoder, the frugal build's own included: a run on fewer threads may speak for more (it
 *  took 1.06 to 1.65 times as long in every pair measured), never the other way round. Whatever the switches say now: an id names its
 *  count, and an export built on four threads before they were turned off is estimated as it runs. */
function frugalEquivalent(
  encoder: ExportEncoder,
  engine: ExportEngine,
  output: { width: number; height: number },
): ExportEncoder | null {
  if (encoderPolicy(output, engine, "quality", {}, true).encoder !== encoder) return null;
  const frugal = encoderPolicy(output, engine, "quality", { frugal: true }, true).encoder;
  return frugal === encoder ? null : frugal;
}

/** The guess's measure of an export's work, in seconds of the processor's normal setting before it is rounded: ten seconds to start, then
 *  the length at the larger of the project's and the delivered picture's pixel rates against 1080p30, a tenth more for each layer past one.
 *  Null where a size is not a number above 0. */
function guessWork(workload: RenderWorkload, output: ExportCalibration["output"]): number | null {
  const sizes = [
    workload.width,
    workload.height,
    workload.fps,
    workload.durationSeconds,
    output.width,
    output.height,
    output.fps,
  ];
  if (!sizes.every((value) => Number.isFinite(value) && value > 0)) return null;
  const pixelRate = (width: number, height: number, fps: number) =>
    (width * height * fps) / HD30_PIXELS_PER_SECOND;
  const picture = Math.max(
    pixelRate(workload.width, workload.height, workload.fps),
    pixelRate(output.width, output.height, output.fps),
  );
  const layers = Number.isFinite(workload.peakVisualLayers)
    ? Math.max(1, workload.peakVisualLayers)
    : 1;
  return 10 + workload.durationSeconds * picture * (1 + 0.1 * (layers - 1));
}

/** A rough time for an export no measurement on this device matches, from its size alone. */
export function guessExportSeconds(
  workload: RenderWorkload,
  output: ExportCalibration["output"],
  encoder: ExportEncoder = "x264-crf",
): number | null {
  const work = guessWork(workload, output);
  if (work === null) return null;
  // Measured on one fast laptop: 1080p30 took 0.6-1.2x the video's length (one x264 thread caps it at 2x), 4K about 4x.
  const processorSeconds = Math.ceil(work);
  // The chip and the faster setting have no measurement of their own until they have run on this PC: the processor's
  // figure divided by a cautious gain (exportEncoder.ts), so a guess never promises more than the lab saw.
  const gain = encoderGain(encoder);
  return gain === 1 ? processorSeconds : Math.ceil(processorSeconds / gain);
}

/** How much longer an export in parts (streamed, or drawn in segments) takes than the same work in one pass, where a PC's pace is carried
 *  from one to the other: the receipts of art-daddy/backlog#366 measured 1.4 to 5.6 times, and 2 kept the most of them within a factor of 2. */
const PARTS_PACE = 2;

/** How much longer than the streamed final's STREAMED_X264_THREADS threads the counts before them took, at most, in the pairs measured (1.60 to
 *  1.65 times for one thread, 1.06 to 1.17 for two). What a run on four threads says for an export on any other encoder is carried by it, so
 *  no other encoder is promised four's speed (art-daddy/backlog#596: a run on fewer threads may speak for more, never the other way round). */
const FOUR_THREADS_CARRY = 1.65;

/** How many of this PC's exports of exactly an export's kind make its time sure: from this many, the upper middle of what they say moves at
 *  most to a neighbour's time for one odd export. With fewer, the time a person reads is a rough guess ({@link TimeBasis}). */
export const FEW_EXPORTS = 3;

/** How many times the guess without history ({@link guessExportSeconds}), or what fraction of it, a rough time may be: one or two exports,
 *  or exports of other kinds, can move the time a person reads at most this far from what the export's size alone says. A one-second
 *  export that took two minutes would otherwise make a 30-minute export read hours (review of art-daddy/artdaddy#303, F5), and anchored to
 *  the decision estimate, an estimate already far off moved further (its round 2, S1). A wider reach follows a PC far from the guess more
 *  closely and lets a strange export move the time further: the receipts of art-daddy/backlog#366 and their replay (estimateReplay.test.ts)
 *  say what this one gives. */
export const FEW_EXPORTS_REACH = 3;

const inParts = (engine: CalibrationEngine): boolean => engine !== "file-sequence-v1";
const onChip = (encoder: ExportEncoder | undefined): boolean =>
  (encoder ?? "x264-crf").startsWith("chip-");

/** What a finished export on this PC says an export of `work` (the guess's measure, {@link guessWork}) on `encoder` takes: its own time,
 *  times how many times its work the export's is and how much faster its own encoder was ({@link encoderGain}; a run on four threads for
 *  another encoder, {@link FOUR_THREADS_CARRY}). So it says its own time again for the same project, and its pace (how many times its own
 *  guess it took) for any other. Null for a time the estimate does not read (disproved, another speed revision, a stop), a time or a file
 *  that is not a number above 0, and sizes that give no guess. */
function saidBy(sample: ExportCalibration, work: number, encoder: ExportEncoder): number | null {
  if (!paceCounts(sample) || sample.revision !== EXPORT_SPEED_REVISION || sample.stopped === true)
    return null;
  const measured = sample.paceSeconds ?? sample.elapsedSeconds;
  if (!(measured > 0) || !(sample.finalBytes > 0)) return null;
  const own = guessWork(sample.workload, sample.output);
  if (own === null) return null;
  const carry =
    runsExtraThreads(sample.encoder) && !runsExtraThreads(encoder) ? FOUR_THREADS_CARRY : 1;
  const seconds =
    measured *
    carry *
    (encoderGain(sample.encoder ?? "x264-crf") / encoderGain(encoder)) *
    (work / own);
  return Number.isFinite(seconds) && seconds > 0 ? seconds : null;
}

/** The middle of what a PC's exports say, the slower of two middles: a promise a little too long annoys less than one too short. One of
 *  them far off the others moves it at most to its neighbour. */
function upperMiddle(said: readonly number[]): number {
  return [...said].sort((left, right) => left - right)[Math.floor(said.length / 2)];
}

/** This PC's exports of the export's own kind whose time says its pace ({@link paceCounts}), read as the rule before read them: a segmented
 *  export's streamed ones until it has its own, and for the normal setting on four threads that has not run here, the same export built
 *  frugal ({@link frugalEquivalent}). Only exports of exactly its kind make a time sure ({@link sureOfKind}): what the others say is
 *  rough. */
function ownKind(
  workload: RenderWorkload,
  output: ExportCalibration["output"],
  quality: string,
  engine: CalibrationEngine,
  history: readonly ExportCalibration[],
  encoder: ExportEncoder,
): ExportCalibration[] {
  const own = matchingCalibrations(workload, output, quality, engine, history, encoder);
  if (own.some(paceCounts)) return own.filter(paceCounts);
  if (engine === "segments-v1")
    return ownKind(workload, output, quality, "partition-pipes-v1", history, encoder);
  const frugal = frugalEquivalent(encoder, engine, output);
  return frugal === null
    ? []
    : matchingCalibrations(workload, output, quality, engine, history, frugal).filter(paceCounts);
}

/** What this PC's exports of exactly an export's kind ({@link matchingCalibrations}) say it takes ({@link saidBy}), one time for each
 *  whose time says this PC's pace. None where the export's sizes give no guess. */
function saidByOwnKind(
  workload: RenderWorkload,
  output: ExportCalibration["output"],
  quality: string,
  engine: CalibrationEngine,
  history: readonly ExportCalibration[],
  encoder: ExportEncoder,
): number[] {
  const work = guessWork(workload, output);
  if (work === null) return [];
  return matchingCalibrations(workload, output, quality, engine, history, encoder).flatMap(
    (sample) => {
      const seconds = saidBy(sample, work, encoder);
      return seconds === null ? [] : [seconds];
    },
  );
}

/** {@link sureOfKind} on what the exports of exactly the export's kind say ({@link saidByOwnKind}). */
function sureFrom(exact: readonly number[]): boolean {
  return exact.length >= FEW_EXPORTS;
}

/** Whether an export's time is sure: at least {@link FEW_EXPORTS} of this PC's exports of exactly its kind say what it takes. The ONE test,
 *  so the time a person reads in the dialog, on the card and from the assistant (its `basis` `same-kind`) and the words a question puts
 *  after the time it asks about (exportQueue.ts, exportQuestions.ts `secondsSure`) cannot disagree about which times are sure. Under the
 *  rule before (estimateRule.ts off): any time the decision estimate measured, as that rule said it. */
export function sureOfKind(
  workload: RenderWorkload,
  output: ExportCalibration["output"],
  quality: string,
  engine: CalibrationEngine,
  history: readonly ExportCalibration[],
  encoder: ExportEncoder = "x264-crf",
): boolean {
  if (!PC_CORRECTED_ESTIMATE)
    return (
      estimateExport(workload, output, quality, engine, history, encoder).secondsGuessed !== true
    );
  return sureFrom(saidByOwnKind(workload, output, quality, engine, history, encoder));
}

/** The time an export takes on this PC (art-daddy/backlog#366): the upper middle of what its finished exports say ({@link saidBy}), so the
 *  guess from its size times this PC's pace. Sure (`same-kind`) from {@link FEW_EXPORTS} or more of its exports of exactly its kind, as
 *  they say it. Otherwise rough, read from the first of: its one or two exports of its kind (`few-of-kind`); the exports the rule before
 *  read for it ({@link ownKind}: a segmented export's streamed ones, the four threads' frugal ones); its other exports on the same encoder
 *  family (the chip or the processor) and the same engine shape (one pass or parts); all of its exports, what one in one pass says carried
 *  to parts by {@link PARTS_PACE} and back (all three `pc-scaled`). A rough time stays within {@link FEW_EXPORTS_REACH} times the guess
 *  without history either way, so few or strange exports never move it further than that. Null when it has none or the export's size gives
 *  no guess. */
function pcCorrectedSeconds(
  workload: RenderWorkload,
  output: ExportCalibration["output"],
  quality: string,
  engine: CalibrationEngine,
  history: readonly ExportCalibration[],
  encoder: ExportEncoder,
): { seconds: number; basis: Exclude<TimeBasis, "guess"> } | null {
  const work = guessWork(workload, output);
  const guess = guessExportSeconds(workload, output, encoder);
  if (work === null || guess === null) return null;
  const said = (samples: readonly ExportCalibration[], carried: boolean): number[] =>
    samples.flatMap((sample) => {
      const seconds = saidBy(sample, work, encoder);
      if (seconds === null) return [];
      if (!carried || inParts(sample.engine) === inParts(engine)) return [seconds];
      return [inParts(engine) ? seconds * PARTS_PACE : seconds / PARTS_PACE];
    });
  const whole = (seconds: number) => {
    const rounded = Math.max(1, Math.ceil(seconds));
    return Number.isFinite(rounded) ? rounded : null;
  };
  const exact = saidByOwnKind(workload, output, quality, engine, history, encoder);
  if (sureFrom(exact)) {
    const seconds = whole(upperMiddle(exact));
    return seconds === null ? null : { seconds, basis: "same-kind" };
  }
  const levels: [Exclude<TimeBasis, "guess" | "same-kind">, number[]][] = [
    ["few-of-kind", exact],
    ["pc-scaled", said(ownKind(workload, output, quality, engine, history, encoder), false)],
    [
      "pc-scaled",
      said(
        history.filter(
          (sample) =>
            paceCounts(sample) &&
            onChip(sample.encoder) === onChip(encoder) &&
            inParts(sample.engine) === inParts(engine),
        ),
        false,
      ),
    ],
    ["pc-scaled", said(history, true)],
  ];
  const found = levels.find(([, values]) => values.length > 0);
  if (!found) return null;
  const [basis, values] = found;
  const seconds = whole(
    Math.min(Math.max(upperMiddle(values), guess / FEW_EXPORTS_REACH), guess * FEW_EXPORTS_REACH),
  );
  return seconds === null ? null : { seconds, basis };
}

/** The decision estimate: what the app decides with by itself (the encoder's setting, the questions that hold an export, its execution
 *  limit, the queue's admission, a restart's route). The rule before art-daddy/backlog#366, exactly ({@link slowestEstimate}): the
 *  correction a person reads ({@link shownEstimate}) never changes or holds an export by itself. Two exceptions follow the card's time
 *  (art-daddy/artdaddy#255): where the Quality | Fast choice starts (exportEstimates.ts, art-daddy/backlog#609), and a call's question
 *  about a long export, which needs the shown time to say so too (exportQueue.ts `measurePreflight`). Which reader gets which of the two
 *  is listed in estimateReaders.conformance.test.ts. */
export function estimateExport(
  workload: RenderWorkload,
  output: ExportCalibration["output"],
  quality: string,
  engine: CalibrationEngine,
  history: readonly ExportCalibration[],
  encoder: ExportEncoder = "x264-crf",
): ExportEstimates {
  return slowestEstimate(workload, output, quality, engine, history, encoder);
}

/** The shown estimate: what a person reads (the dialog, the Mode row, the card, the assistant, the help banner), and where the Quality |
 *  Fast choice starts. Its sizes and memory as
 *  {@link estimateExport} reads them, and its time corrected by this PC's own exports ({@link pcCorrectedSeconds}), or, with none, the
 *  guess from its size. Its time is a rough guess unless enough exports of exactly its kind measured it ({@link sureOfKind}). An export
 *  whose sizes give no guess (an empty timeline: nothing to draw) has no time, never zero (review of art-daddy/artdaddy#303, F7). Under the
 *  rule before (estimateRule.ts off): the decision estimate, so the two are one. */
export function shownEstimate(
  workload: RenderWorkload,
  output: ExportCalibration["output"],
  quality: string,
  engine: CalibrationEngine,
  history: readonly ExportCalibration[],
  encoder: ExportEncoder = "x264-crf",
): ExportEstimates {
  const decision = estimateExport(workload, output, quality, engine, history, encoder);
  if (!PC_CORRECTED_ESTIMATE) return decision;
  const sizes = {
    memoryBytes: decision.memoryBytes,
    temporaryBytes: decision.temporaryBytes,
    finalBytes: decision.finalBytes,
  };
  const guess = guessExportSeconds(workload, output, encoder);
  if (guess === null) return { ...sizes, seconds: null };
  const corrected = pcCorrectedSeconds(workload, output, quality, engine, history, encoder);
  if (corrected === null) return { ...sizes, seconds: guess, secondsGuessed: true, basis: "guess" };
  const { seconds, basis } = corrected;
  return {
    ...sizes,
    seconds,
    ...(basis === "same-kind" ? {} : { secondsGuessed: true }),
    basis,
  };
}

/** What the history says, and a guess at the time where it says nothing: the rule before art-daddy/backlog#366, kept for one release behind
 *  estimateRule.ts, and still what reads the sizes and the memory. An encoder nothing was measured for yet (the
 *  graphics chip, the faster setting) is estimated from the processor's measurement of the same export when this PC has
 *  one, divided by the cautious gain: a ten-minute export is never "eight seconds" on a chip that has not run here. Only
 *  the time is inferred; sizes and memory are not claimed for an encoder that has not run on this PC. An export drawn in
 *  segments is read from segmented runs; until this PC has one of its kind, its time and file are those of the streamed
 *  export it replaces (the same project on today's path), and its memory is unknown: the segments read their clips on
 *  other threads, so no other population's peak speaks for theirs. The normal setting on the streamed engine's four threads
 *  (art-daddy/backlog#596), before they ran here, says what the same export built frugal measured ({@link frugalEquivalent}):
 *  its time, which they never took longer than, and its sizes, which the thread count does not move, never its memory. */
function slowestEstimate(
  workload: RenderWorkload,
  output: ExportCalibration["output"],
  quality: string,
  engine: CalibrationEngine,
  history: readonly ExportCalibration[],
  encoder: ExportEncoder = "x264-crf",
): ExportEstimates {
  const measured = estimateExportFromHistory(workload, output, quality, engine, history, encoder);
  if (measured.seconds !== null) return measured;
  if (engine === "segments-v1") {
    const streamed = slowestEstimate(
      workload,
      output,
      quality,
      "partition-pipes-v1",
      history,
      encoder,
    );
    return {
      ...streamed,
      memoryBytes: measured.memoryBytes,
      temporaryBytes: measured.temporaryBytes,
    };
  }
  const frugal = frugalEquivalent(encoder, engine, output);
  if (frugal !== null) {
    const before = estimateExportFromHistory(workload, output, quality, engine, history, frugal);
    // The file moved by under 0.05 % with the thread count where it was measured, and the parts do not depend on it. Four threads
    // hold more frames than one or two, so the memory stays the one their own runs measured, if any.
    if (before.seconds !== null)
      return {
        ...measured,
        seconds: before.seconds,
        finalBytes: measured.finalBytes ?? before.finalBytes,
        temporaryBytes: measured.temporaryBytes ?? before.temporaryBytes,
      };
  }
  const gain = encoderGain(encoder);
  if (gain > 1) {
    const processor = estimateExportFromHistory(
      workload,
      output,
      quality,
      engine,
      history,
      processorEquivalent(encoder, engine, output),
    );
    if (processor.seconds !== null)
      return { ...measured, seconds: Math.ceil(processor.seconds / gain), secondsGuessed: true };
  }
  const guess = guessExportSeconds(workload, output, encoder);
  return guess === null ? measured : { ...measured, seconds: guess, secondsGuessed: true };
}

/** Which encoder makes the delivered file, as the engine rule reads it: the graphics chip; the processor's x264 delivering a picture
 *  above LARGE_PICTURE_PIXELS (`processor-large`); or the processor's x264 at any other size. */
export type FinalEncoderKind = "chip" | "processor-large" | "processor";

/** Whether the graphics chip is the final encoder of an export with these settings: Fast with a chip named, read as
 *  `finalEncoderPolicy` reads it (exportEncoder.ts `chooseEncoder` names only a chip that passed its test for the delivered
 *  picture's size class), and a delivered picture one of the chip's size classes stands for. Anything else is the processor:
 *  `processor-large` for a delivered picture above LARGE_PICTURE_PIXELS, where x264 runs on one thread and looks at most 10
 *  frames ahead on either engine (`finalEncoderPolicy`, render.ts `LARGE_PICTURE_LOOKAHEAD`), so its frame and lookahead
 *  memory is the same in one command as in the streamed final (`exceedsOnePass` says what follows from that).
 *  The ONE reading of the encoder for the engine rule: the planner, the export dialog's estimate and the held estimator ask it. */
export function finalEncoderKind(
  output: { width: number; height: number; fps: number },
  mode: ExportMode | undefined,
  route: { chip?: ChipMaker | null } = {},
): FinalEncoderKind {
  const chip = mode === "fast" ? (route.chip ?? null) : null;
  if (chip !== null && sizeClassOf(output.width, output.height, output.fps) !== null) return "chip";
  return output.width * output.height > LARGE_PICTURE_PIXELS ? "processor-large" : "processor";
}

/** Whether a project's picture or layers are too much for one pass, so that the Automatic policy uses the
 *  streamed one. The ONE rule: the render's planner (`buildRenderCommand`) and the export dialog's estimate
 *  both read it here, with the encoder that will make the file, so the engine the estimate assumes is the one
 *  the export will choose. `composite` is the size the render composites at (the authored canvas made even).
 *  The layers decide for every encoder. The picture decides for the processor: the streamed engine exists
 *  to bound x264's frame and lookahead memory above 2560 x 1440 (FILE_SEQUENCE_MAX_PIXELS), and a file the
 *  graphics chip encodes has no such buffers, so a picture the chip encodes is drawn and encoded in one command
 *  (render.ts builds that command with the streamed engine's thread limits). So is a picture x264 delivers above
 *  LARGE_PICTURE_PIXELS (`processor-large`): there x264 holds the frames of one thread and a 10-frame lookahead on either
 *  engine, and the streamed engine only adds its producer and the raw frames queued on both sides of the pipe between it and
 *  the final, about 600 MiB at 8K (art-daddy/backlog#599: 2 s of 8192 x 4096 with the end card, the watermark and sound peaked
 *  at 3,721 MiB resident streamed, 81 to 119 MiB over the least limits, and at 3,111 MiB in one command, the same file byte for
 *  byte). One command opens all of its inputs at once, and draws what the streamed engine's producers draw part by part, so for
 *  both the picture decides past CHIP_ONE_PASS_MAX_CLIPS clips, for an export the streamed engine draws in more than one part
 *  (`streamedInOnePart`), and at a frame rate that is not whole, where the streamed engine's frame window is not the canvas's
 *  (`streamedOnCanvasFrames`). A delivered picture is never larger than the composite (no resolution preset upscales), so
 *  `processor-large` is read so only for a composite above LARGE_PICTURE_PIXELS too, and as `processor` for any other. */
export function exceedsOnePass(
  workload: Pick<
    RenderWorkload,
    | "width"
    | "height"
    | "peakVisualLayers"
    | "peakMediaLayers"
    | "visualClips"
    | "durationSeconds"
    | "fps"
  >,
  composite: { width: number; height: number },
  encoder: FinalEncoderKind,
): boolean {
  const asTheChip =
    encoder === "chip" ||
    (encoder === "processor-large" && composite.width * composite.height > LARGE_PICTURE_PIXELS);
  return (
    workload.peakVisualLayers > 4 ||
    (workload.width * workload.height > 1920 * 1080 && workload.peakMediaLayers > 1) ||
    (exceedsFileSequencePicture(composite) &&
      (!asTheChip ||
        workload.visualClips > CHIP_ONE_PASS_MAX_CLIPS ||
        !streamedInOnePart(workload) ||
        !streamedOnCanvasFrames(workload)))
  );
}

export interface DialogEstimate {
  readonly seconds: number | null;
  /** `seconds` is a rough guess: fewer than {@link FEW_EXPORTS} of this PC's exports of exactly its kind say it (`basis` anything but
   *  `same-kind`). Of the decision estimate ({@link decisionForDialog}): nothing on this PC measured it, as the rule before said. */
  readonly guessed: boolean;
  readonly finalBytes: number | null;
  /** How `seconds` was made ({@link TimeBasis}): `estimateForDialog` always says it; what an export's record expected and a caller's own
   *  figures leave it out. */
  readonly basis?: TimeBasis;
}

/** The size the render composites a canvas at: each side cut to a whole number and made even, at least 2 (4:2:0 halves the colour). The
 *  ONE reading of it, for the planner (render.ts `canvasPx`), the route choice (exportRoute.ts) and the time a person reads
 *  ({@link recordedPicture}): 2561 x 1439 composites at 2562 x 1440, which is over the one-pass size (art-daddy/backlog#521). */
export function compositeSize(canvas: { width: number; height: number }): {
  width: number;
  height: number;
} {
  const even = (side: number) => Math.max(2, Math.round(Math.trunc(side) / 2) * 2);
  return { width: even(canvas.width), height: even(canvas.height) };
}

/** The picture an export delivers: the project's size and rate after the person's resolution and frame-rate choices. The
 *  ONE definition, so the estimate and the encoder choice (the chip is tested at this size) cannot disagree. Everything the app
 *  decides by itself reads it; the time a person reads takes the picture the render records ({@link recordedPicture}), so the
 *  correction never changes an export by itself (art-daddy/artdaddy#303). */
export function deliveredPicture(
  workload: Pick<RenderWorkload, "width" | "height" | "fps">,
  settings: { resolution?: ExportResolution; fps?: number | null },
): ExportCalibration["output"] {
  const resized = outputSize(workload.width, workload.height, settings.resolution);
  return {
    width: resized?.w ?? workload.width,
    height: resized?.h ?? workload.height,
    fps: outputFps(workload.fps, settings.fps ?? undefined),
  };
}

/** The picture an export records (render.ts, its plan's output): {@link deliveredPicture} of the canvas as the render composites it
 *  ({@link compositeSize}) at the rate the render draws it ({@link renderedFps}). Only the time a person reads takes it, so this PC's exports
 *  of the project are found again where its canvas is odd or its rate not whole (art-daddy/artdaddy#303, F6). A canvas with a side that is
 *  not a number above 0 is read as it is: no export of it is a picture. */
export function recordedPicture(
  workload: Pick<RenderWorkload, "width" | "height" | "fps">,
  settings: { resolution?: ExportResolution; fps?: number | null },
): ExportCalibration["output"] {
  const sides = workload.width > 0 && workload.height > 0 ? compositeSize(workload) : workload;
  return deliveredPicture({ ...sides, fps: renderedFps(workload.fps) }, settings);
}

/** The population ({@link CalibrationEngine}) an export's measurements are kept under, as the Export dialog can tell it from the project before a
 *  plan exists: the streamed engine where the Automatic policy streams it for its picture or layers (`exceedsOnePass`), the segments where the
 *  rule of exportSegments.ts would draw that streamed export in segments, read with the facts the dialog has (Automatic, a deliverable with the
 *  lean paths, not frugal, not capped, the delivered picture, rate and quality, the length at the render's whole count of frames a second, sound
 *  counted in where sound clips play, as the planner counts it where the export has a sound mix, which only they make: confirm review of #178,
 *  N1), else the one-pass engine. The planner also streams an export for its many sources, and for those the segments are told by the
 *  same count of sources the planner reads (its clips' inputs: STREAMED_SOURCE_INPUTS); outside the rule nothing here moves (the
 *  dialog still reads such an export as one pass, as before). The server's switch is read here as the export's door reads it
 *  (`exportFlag("segments")`, and the chip maker's own, segmentMakers.ts): with either off the dialog reads the streamed export or one pass the
 *  door then builds. What the dialog cannot see keeps the plan's own population apart from this one: a frugal build, a plain Try again, a
 *  start again of a segmented export (which the door builds without segments), a command too long, the switch turning between the dialog
 *  and the hand-over, or, at the edge of the limit, a sound clip whose file proves to have no sound stream, which the render drops. Where the
 *  processor's x264 encodes, the route says what the plan is built with (the faster setting, the threads before art-daddy/backlog#596, the
 *  PC's logical processors: art-daddy/backlog#606); the planner's own memory checks (render.ts `segmentsKept`, `fourThreadsKept`) are not
 *  seen here either. */
export function dialogCalibrationEngine(
  workload: RenderWorkload,
  output: ExportCalibration["output"],
  mode: ExportMode,
  route: {
    chip?: ChipMaker | null;
    faster?: boolean;
    threadsBefore?: boolean;
    processors?: number;
  },
  quality: ExportQuality,
  /** The canvas whose picture the one-pass size is judged by: the project's, as everything the app decides with reads it, or, for the time a
   *  person reads, the one the render composites ({@link compositeSize}). */
  canvas: { width: number; height: number } = workload,
): CalibrationEngine {
  const encoder = finalEncoderKind(output, mode, route);
  const byPicture = exceedsOnePass(workload, canvas, encoder);
  const bySources = workload.visualClips + workload.audioClips > STREAMED_SOURCE_INPUTS;
  if (byPicture || bySources) {
    const fps = renderedFps(workload.fps);
    const frames = Math.round(workload.durationSeconds * fps);
    const refusal = segmentRefusal({
      policy: "auto",
      streamed: true,
      parts: frames > fps * STREAMED_PART_SECONDS ? 2 : 1,
      frugal: false,
      look: false,
      lean: "on",
      capped: false,
      switchedOff:
        !exportFlag("segments") || segmentMakerSwitchedOff(encoder === "chip" ? route.chip : null),
      encoder,
      maker: route.chip ?? null,
      encoderId: finalEncoderPolicy(output, "partition-pipes-v1", mode, {
        chip: route.chip,
        faster: route.faster,
        frugal: route.threadsBefore,
      }).encoder,
      processors: route.processors ?? 0,
      fps,
      canvasFps: workload.fps,
      outFps: output.fps,
      frames,
      width: output.width,
      height: output.height,
      sound: workload.audioClips > 0,
      quality,
    });
    if (refusal === null) return "segments-v1";
  }
  return byPicture ? "partition-pipes-v1" : "file-sequence-v1";
}

/** What the export dialog tells the person before they click Export: roughly how long it will take and
 *  how big the file will be, for the settings they have chosen. Read-only information: it starts and
 *  decides nothing. It is the shown estimate ({@link shownEstimate}) of the same history the pre-start check
 *  reads, with the engine and encoder the planner would choose for these settings, so the line and the
 *  later check cannot disagree about what a measurement matches. The engine is the Automatic policy's
 *  choice from the project's size and layers and the encoder that will make the file (`exceedsOnePass`); the
 *  two triggers only the built plan knows (more than 32 sources, a very long command) are not visible here and
 *  are left out, except that an export the planner would draw in segments is read from segmented runs
 *  ({@link dialogCalibrationEngine}). It is read for the picture the render records ({@link recordedPicture}, {@link compositeSize}). */
export function estimateForDialog(
  workload: RenderWorkload,
  settings: DialogSettings,
  history: readonly ExportCalibration[],
  /** The chip Fast would run on, and whether the faster processor setting is meant: which encoder is estimated. `threadsBefore`: the
   *  streamed final's x264 on the threads before art-daddy/backlog#596, as the switches of the four threads being off build it. `processors`:
   *  the PC's logical processors ({@link logicalProcessors}), on which the processor's long export may be drawn in segments
   *  (art-daddy/backlog#606). */
  route: DialogRoute = {},
): DialogEstimate {
  const output = recordedPicture(workload, settings);
  const canvas = compositeSize(workload);
  return dialogEstimateBy(shownEstimate, workload, { output, canvas }, settings, history, route);
}

/** The same export's decision estimate ({@link estimateExport}): what the encoder's choice reads (exportChoice.ts), never a line a person
 *  reads. Read as the app has always decided, for the picture of the project as it is ({@link deliveredPicture}). */
export function decisionForDialog(
  workload: RenderWorkload,
  settings: DialogSettings,
  history: readonly ExportCalibration[],
  route: DialogRoute = {},
): DialogEstimate {
  const output = deliveredPicture(workload, settings);
  const picture = { output, canvas: workload };
  return dialogEstimateBy(estimateExport, workload, picture, settings, history, route);
}

interface DialogSettings {
  resolution: ExportResolution;
  quality: ExportQuality;
  fps: number | null;
  mode: ExportMode;
}

interface DialogRoute {
  chip?: ChipMaker | null;
  faster?: boolean;
  threadsBefore?: boolean;
  processors?: number;
}

/** `picture`: the picture the estimate is read for, and the canvas whose size decides the engine ({@link dialogCalibrationEngine}). */
function dialogEstimateBy(
  read: typeof estimateExport,
  workload: RenderWorkload,
  picture: { output: ExportCalibration["output"]; canvas: { width: number; height: number } },
  settings: DialogSettings,
  history: readonly ExportCalibration[],
  route: DialogRoute,
): DialogEstimate {
  const { output, canvas } = picture;
  const population = dialogCalibrationEngine(
    workload,
    output,
    settings.mode,
    route,
    settings.quality,
    canvas,
  );
  const { encoder } = finalEncoderPolicy(output, encoderEngineOf(population), settings.mode, {
    chip: route.chip,
    faster: route.faster,
    frugal: route.threadsBefore,
  });
  const estimate = read(workload, output, settings.quality, population, history, encoder);
  const guessed = estimate.secondsGuessed === true;
  return {
    seconds: estimate.seconds,
    guessed,
    finalBytes: estimate.finalBytes,
    basis: estimate.basis ?? (guessed || estimate.seconds === null ? "guess" : "same-kind"),
  };
}

/** What an export is expected to take, as a fact the chat card and an assistant's answer are made from: a time that is a number,
 *  whether it is a guess, and the size when this PC has measured one. The card leaves a guess out, and an assistant is told only a time
 *  that is not one (`expectationForAssistant`, exportWords.ts). */
export interface Expectation {
  readonly seconds: number;
  /** `seconds` is a rough guess: fewer than {@link FEW_EXPORTS} of this PC's exports of exactly its kind measured it, or none did and it is
   *  a guess from the size of the export (art-daddy/backlog#366). */
  readonly guessed: boolean;
  readonly finalBytes: number | null;
}

/** The expectation an estimate gives, or null when it has no time worth saying: a copy, an export nothing describes, a
 *  number that is not a time. The ONE reading of an estimate that the card and the answer share with the dialog, which
 *  shows the same fields before the click ({@link estimateForDialog}). */
export function expectationOf(
  estimates: Pick<ExportEstimates, "seconds" | "secondsGuessed" | "finalBytes">,
): Expectation | null {
  const { seconds, finalBytes } = estimates;
  if (seconds === null || !Number.isFinite(seconds) || seconds < 0) return null;
  return {
    seconds,
    guessed: estimates.secondsGuessed === true,
    finalBytes:
      finalBytes !== null && Number.isFinite(finalBytes) && finalBytes >= 0 ? finalBytes : null,
  };
}

/** The expectation of several exports that run one after another, or null when any of them has none: a total that
 *  leaves one out would promise less than the files will take. It is a guess when any part is, and has a size only when
 *  every part has one. */
export function totalExpectation(
  parts: ReadonlyArray<Expectation | null | undefined>,
): Expectation | null {
  if (parts.length === 0) return null;
  let seconds = 0;
  let guessed = false;
  let bytes: number | null = 0;
  for (const part of parts) {
    if (!part) return null;
    seconds += part.seconds;
    guessed = guessed || part.guessed;
    bytes = bytes !== null && part.finalBytes !== null ? bytes + part.finalBytes : null;
  }
  return { seconds, guessed, finalBytes: bytes };
}

/** "under a minute", "about 4 min", "about 1 h 20 min": a time to plan around, not a promise. */
export function describeExportTime(seconds: number | null): string {
  if (seconds === null || !Number.isFinite(seconds) || seconds < 0) return "";
  if (seconds < 45) return "under a minute";
  const minutes = Math.max(1, Math.round(seconds / 60));
  if (minutes < 60) return `about ${minutes} min`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest ? `about ${hours} h ${rest} min` : `about ${hours} h`;
}

/** "about 120 MB", "about 1.4 GB": the size of a file, to one or two figures. */
export function describeExportSize(bytes: number | null): string {
  if (bytes === null || !Number.isFinite(bytes) || bytes <= 0) return "";
  if (bytes < 1e9) return `about ${Math.max(1, Math.round(bytes / 1e6))} MB`;
  const gigabytes = bytes / 1e9;
  return `about ${gigabytes < 10 ? gigabytes.toFixed(1) : Math.round(gigabytes)} GB`;
}

// Memory is never a finding that holds an export (the owner, 16 Dec 2026: "dont pause exports on low memory, let the pc handle it"):
// the plan still chooses how gently an export runs, and `memory_unknown` only says nothing was measured.
export type ExportPreflightReason =
  | "outside_promise"
  | "memory_unknown"
  | "disk_unknown"
  | "disk_shortage"
  | "temporary_limit"
  | "time_unknown"
  | "execution_limit"
  | "slow"
  | "long";

// The user is asked about a problem the export is known to have, never about a measurement that is missing.
const KNOWN_PROBLEM: Record<ExportPreflightReason, boolean> = {
  outside_promise: true,
  disk_shortage: true,
  temporary_limit: true,
  execution_limit: true,
  memory_unknown: false,
  disk_unknown: false,
  time_unknown: false,
  slow: false,
  long: false,
};

export const isKnownProblem = (reason: ExportPreflightReason): boolean => KNOWN_PROBLEM[reason];

export interface ExportAssessment {
  readonly promiseLine: PromiseLine;
  readonly severity: "none" | "notice" | "warning";
  readonly reasons: readonly ExportPreflightReason[];
  readonly estimates: ExportEstimates;
}

export type PromiseLine = "hd" | "heavy_hd" | "4k" | "outside";

/** The time the hard warning is judged on: the low end of the estimate's range when it is a time at or under the central one, else the central time itself. */
function lowEndOf(seconds: number, low: number | null | undefined): number {
  return typeof low === "number" && Number.isFinite(low) && low >= 0
    ? Math.min(low, seconds)
    : seconds;
}

/** Which of the product's promises a project falls under: ordinary HD, heavy HD, 4K, or none. The ONE rule: the
 *  assessment and the encoder choice (the faster setting is used when an export would run past its line) both read it. */
export function promiseLineOf(
  workload: Pick<
    RenderWorkload,
    "width" | "height" | "fps" | "durationSeconds" | "visualClips" | "peakVisualLayers"
  >,
): PromiseLine {
  const short = Math.min(workload.width, workload.height);
  const long = Math.max(workload.width, workload.height);
  const usable =
    Number.isFinite(short) &&
    Number.isFinite(long) &&
    short > 0 &&
    Number.isFinite(workload.fps) &&
    workload.fps > 0 &&
    Number.isFinite(workload.durationSeconds) &&
    workload.durationSeconds > 0;
  const hd = usable && short <= 1080 && long <= 1920;
  const withinHd = hd && workload.durationSeconds <= 7200 && workload.visualClips <= 1000;
  const within4k =
    usable &&
    !hd &&
    short <= 2160 &&
    long <= 3840 &&
    workload.durationSeconds <= 1800 &&
    workload.peakVisualLayers <= 4 &&
    workload.fps <= 30;
  const normalHd = withinHd && workload.peakVisualLayers <= 4 && workload.fps <= 60;
  const heavyHd = withinHd && workload.peakVisualLayers <= 8 && workload.fps <= 30;
  return normalHd ? "hd" : heavyHd ? "heavy_hd" : within4k ? "4k" : "outside";
}

/** How many times the video's length an export is promised to stay within: two for ordinary HD, four for the rest. */
export function promiseMultipleOf(line: PromiseLine): 2 | 4 {
  return line === "hd" ? 2 : 4;
}

/** What each export of a request finds on the drives it writes to: everything the request puts on the drive its file goes to, and everything it
 *  puts on the drive the exporter keeps its temporary files on. The two add up only where they are one drive. A drive the PC could not name is
 *  taken to be the same one, so a question can come too early and never too late. A size nothing has measured (null) counts as nothing: each
 *  figure is the least the request needs there. */
export function roomNeeded(
  exports: readonly {
    readonly finalBytes: number | null;
    readonly temporaryBytes: number | null;
    readonly resources: Pick<ExportResources, "scratch_volume" | "destination_volume">;
  }[],
): { readonly destination: number; readonly scratch: number }[] {
  const same = (a: string | undefined, b: string | undefined): boolean =>
    a === undefined || b === undefined || a === b;
  const putOn = (drive: string | undefined): number =>
    exports.reduce(
      (total, { finalBytes, temporaryBytes, resources }) =>
        total +
        (same(drive, resources.destination_volume) ? (finalBytes ?? 0) : 0) +
        (same(drive, resources.scratch_volume) ? (temporaryBytes ?? 0) : 0),
      0,
    );
  return exports.map(({ resources }) => ({
    destination: putOn(resources.destination_volume),
    scratch: putOn(resources.scratch_volume),
  }));
}

/** The first export of a request whose file goes to a drive with less room than the request needs there, and the first whose temporary files do
 *  (its place in the list, -1 for none). An export says so only where its own share of that drive is known: one that nothing is known of, as a
 *  copy from the library, hides no shortage of the others and takes no blame for it (art-daddy/backlog#86). */
export function drivesShort(
  exports: readonly {
    readonly finalBytes: number | null;
    readonly temporaryBytes: number | null;
    readonly resources: Pick<
      ExportResources,
      "scratch_volume" | "destination_volume" | "scratch_free_bytes" | "destination_free_bytes"
    >;
  }[],
  needed = roomNeeded(exports),
): { readonly destination: number; readonly scratch: number } {
  const short = (own: number | null, need: number, free: number | null): boolean =>
    own !== null && free !== null && need > free;
  return {
    destination: exports.findIndex(({ finalBytes, resources }, index) =>
      short(finalBytes, needed[index].destination, resources.destination_free_bytes),
    ),
    scratch: exports.findIndex(({ temporaryBytes, resources }, index) =>
      short(temporaryBytes, needed[index].scratch, resources.scratch_free_bytes),
    ),
  };
}

export function assessExport(
  workload: RenderWorkload,
  resources: ExportResources,
  measured: ExportEstimates,
  budgets: ExportBudgets,
  /** The exporter's plan of a rung (exportPlan.ts), when there is one: it says only whether this PC measured anything
   *  like the export. Without it, whether the measured peak and the PC's figures are known. Memory never makes a
   *  finding that holds an export (16 Dec 2026). */
  memoryPlan?: Plan,
): ExportAssessment {
  const valid = (value: number | null): value is number =>
    value !== null && Number.isFinite(value) && value >= 0;
  const estimates: ExportEstimates = {
    memoryBytes: valid(measured.memoryBytes) ? measured.memoryBytes : null,
    temporaryBytes: valid(measured.temporaryBytes) ? measured.temporaryBytes : null,
    finalBytes: valid(measured.finalBytes) ? measured.finalBytes : null,
    seconds: valid(measured.seconds) ? measured.seconds : null,
    ...(valid(measured.seconds) && measured.secondsGuessed ? { secondsGuessed: true } : {}),
  };
  const promiseLine = promiseLineOf(workload);
  const reasons: ExportPreflightReason[] = [];
  if (promiseLine === "outside") reasons.push("outside_promise");
  // Nothing measured is still said (the report counts it); it asks nothing.
  if (memoryPlan) {
    if (memoryPlan.basis === "unmeasured" || memoryPlan.basis === "unknown_pc")
      reasons.push("memory_unknown");
  } else if (
    estimates.memoryBytes === null ||
    !valid(resources.available_memory_bytes) ||
    !valid(budgets.memoryBytes)
  )
    reasons.push("memory_unknown");
  const temporary = estimates.temporaryBytes;
  const final = estimates.finalBytes;
  if (
    temporary === null ||
    final === null ||
    !valid(resources.scratch_free_bytes) ||
    !valid(resources.destination_free_bytes) ||
    !valid(budgets.temporaryBytes)
  )
    reasons.push("disk_unknown");
  else {
    if (temporary + final > budgets.temporaryBytes) reasons.push("temporary_limit");
    const short = drivesShort([{ finalBytes: final, temporaryBytes: temporary, resources }]);
    if (short.destination >= 0 || short.scratch >= 0) reasons.push("disk_shortage");
  }
  if (estimates.seconds === null || !valid(budgets.executionSeconds)) reasons.push("time_unknown");
  else if (lowEndOf(estimates.seconds, measured.secondsLow) > budgets.executionSeconds)
    reasons.push("execution_limit");
  else if (estimates.seconds >= LONG_EXPORT_SECONDS) reasons.push("long");
  else if (!estimates.secondsGuessed && estimates.seconds > workload.durationSeconds * 2)
    reasons.push("slow");
  return {
    promiseLine,
    estimates,
    reasons,
    severity: reasons.some(isKnownProblem)
      ? "warning"
      : reasons.some((reason) => reason === "slow" || reason === "long")
        ? "notice"
        : "none",
  };
}

export interface ExportOptions {
  __qaPieceSpanSeconds?: 180;
  engine?: ExportEngine;
  mode?: ExportMode;
  /** The graphics chip a Fast export runs on (exportEncoder.ts). Used only with `mode: "fast"`; without a chip Fast
   *  is the processor's encoder, as Full is. */
  chip?: ChipMaker;
  /** The processor's faster setting (x264 `veryfast`), chosen for a slow export on a PC with no usable chip. */
  faster?: boolean;
  /** This export alone is made without the graphics chip: no chip is looked for, offered or used, as if the person's Graphics chip switch were Off (the `export` tool's
   *  `advanced.graphics_chip` 'off', exportToolArgs.ts). Absent: the app's own rule, which reads that switch itself. */
  chipOff?: boolean;
  /** How the encoder was chosen (exportChoice.ts): carried onto the plan, and onto every rebuild of it. */
  choice?: ChoiceFacts;
  /** How gentle the export runs (exportPlan.ts): 0, the default, is today's command; 1 and 2 use fewer decoder
   *  and encoder threads, so less memory, and change nothing else about what is made. */
  rung?: Rung;
  /** The ceiling of what this export may use (exportPlan.ts `ceilingBytes` of the memory free when it was planned), in bytes: in a one-pass
   *  command the graphics chip encodes, the clips' decoders get as many threads as fit in a share of it (decoderBudget.ts); every other command
   *  ignores it, and so does a frugal build (`frugal`). Set by one place, the export's planner (render.ts `planned`); absent (every other build,
   *  and a PC whose free memory cannot be read) is today's thread counts, byte for byte. */
  memoryCeiling?: number;
  /** Build today's proven command: none of the settings that spend extra memory for speed (art-daddy/backlog#474). Each
   *  such setting is built only while this is not set, and that is the whole of what a new one has to do to be covered:
   *  an export whose frugal build is another command spends extra memory (render.ts `spendsExtraMemory`), and one that
   *  stops for memory is started again frugal (exportRestart.ts, the row `extra_memory`). Today's settings that spend it:
   *  the streamed final's read of its intermediate on as many threads as it has slices, when the graphics chip encodes
   *  (render.ts `intermediateDecoder`; measured +6.4% and +7.1% of a 4K chip export's memory on 4 threads, and more on
   *  the 8 the producers' slices give it now: the final one to two decoded frames more per added thread), the producers'
   *  8 slices themselves, whichever encoder the final runs (ffv1 keeps buffers for every slice; a frugal build cuts today's
   *  lean 4, render.ts `LEAN_INTERMEDIATE_SLICES`), and the clips' decoder threads a memory ceiling gives a one-pass command
   *  the graphics chip encodes beyond today's count (`memoryCeiling`, decoderBudget.ts: 1.0 to 1.1 GB more on a 2-minute
   *  edit of 14 HD clips), and the streamed final's x264 on four threads up to DCI 4K at the normal setting, where today's command
   *  runs one up to 1080p and two above (`finalEncoderPolicy`, art-daddy/backlog#596: at most half a GiB more at the peak on the
   *  runners it was measured on). A frugal plan never changes what is drawn, only how; the file differs only as x264's encode of it does
   *  on another thread count (the same settings, its size within 0.05% where measured), and for an export whose encoder's choice made on four
   *  threads at the normal setting is another on the threads it runs (the faster setting), as that other choice's encode does (`choiceBefore`,
   *  render.ts `choiceOnItsThreads`: what an export started with the switches of the four threads off runs). It is held to what staging 0a8cffaf built,
   *  leaner only for a streamed picture above LARGE_PICTURE_PIXELS (the frugal fixtures of exportFullGuard.test.ts). Left out
   *  of a frugal build too, so that it stays today's command, though
   *  they spend less memory and so make no export one that spends extra memory: the spans fix 4 joins end to end (render.ts
   *  `joinPlan`), and the watermark made once (a frugal build draws it as that build did, `markEachFrame`). */
  frugal?: boolean;
  /** Draw the watermark as every export did before art-daddy/backlog#474 made it once: its picture read, decoded and scaled again for every
   *  frame. Absent: read, decoded and scaled once per export and that frame repeated for every frame of the video, the same pictures (render.ts).
   *  A frugal build always draws it this way. In the app only render.ts `spendsExtraMemory` sets it, to compare a plan with its frugal build on the
   *  same mark: the mark made once holds one picture where this decodes one for every frame, so it is not a setting that spends extra memory. */
  markEachFrame?: boolean;
  /** Build the streamed final's x264 on the threads it ran before art-daddy/backlog#596 (one up to 1080p, two above: a frugal build's count,
   *  `finalEncoderPolicy`), and nothing else of a frugal build: the command before #596, byte for byte, its other settings that spend extra
   *  memory for speed kept. Set by the export's planner (render.ts `planned`, through `rebuildSwitchedOff`, with `choiceBefore`):
   *  for an export the app could not start again by itself after a memory stop (a clip exported on its own has no Try again to start it again
   *  through, an attempt the app started again has used the one restart an export has, and the switches for restarts may be off), because the
   *  four threads are safe only where such a stop is started again on the old count (exportRestart.ts, the row `extra_memory`, at whatever
   *  point it comes); and for one whose runs at the old count on this PC say the four threads will not fit (STREAMED_X264_EXTRA_BYTES). And by
   *  render.ts `rebuildThreadsBefore`, for the encoder id the old count's runs are filed under. Absent: the policy's count. */
  threadsBefore?: boolean;
  /** The encoder's choice on the threads before art-daddy/backlog#596 (exportChoice.ts, the decision's `before`), where it is another than
   *  `faster` and `choice`: what the export is built with wherever it runs on those threads instead of four: once a switch of the four threads
   *  turned off after its choice was made (render.ts `rebuildSwitchedOff`), where the planner does not keep the four threads (render.ts
   *  `planned`), and in every build on those threads (frugal, or `threadsBefore`) of a choice made at x264's normal setting (render.ts
   *  `choiceOnItsThreads`: the planner's frugal build and the app's own restart after a memory stop). So every run the app moves to the old
   *  count runs what an export started with the switch off runs, its preset included. Kept beside the plan, never in it. */
  choiceBefore?: { faster?: true; choice: ChoiceFacts };
  resolution?: ExportResolution;
  quality?: ExportQuality;
  fps?: number;
  /** Absolute paths to the watermark + end card a DELIVERABLE carries. Absent on the working
   *  renders (`renderTimelineTool`, the model's preview frames), which are not deliverables. */
  branding?: Branding;
  /** libx264 `-preset`. Absent leaves the encoder on its own default (medium) so a deliverable is
   *  unchanged; inspect_timeline sets it because that render is a FRAME SOURCE nobody watches. */
  preset?: string;
  /** Stop the output here when it is shorter than the timeline. inspect_timeline samples frames by
   *  absolute time, so everything after the last one it asked for is encoded and thrown away. */
  maxDurationSec?: number;
  /** Deliver only project frames [from, to): exactly the whole export's frames and sound there. */
  range?: { from: number; to: number };
  /** The lean render paths (leanOptions.ts, Phase 3a). Absent: 0.27.0's plan, byte for byte. Only one production boundary passes it: a whole-timeline export (`prepareRender`); a clip on its own keeps 0.27.0's recipe apart from its pictures (`holdPictures`), and a working render keeps it whole. */
  lean?: LeanOptions;
  /** Each picture decoded once and fitted once (leanStills.ts, art-daddy/backlog#315) in a plan without the lean paths: a clip exported on its own
   *  (exportItems.ts) passes the `lean_stills` switch here and keeps every other part of 0.27.0's recipe. A whole-timeline export holds its pictures
   *  through `lean.stills` instead. Absent or false: each picture is read for every frame, as in 0.27.0. */
  holdPictures?: boolean;
  /** Long exports in segments (exportSegments.ts, art-daddy/backlog#474 phase 3): false keeps today's streamed plan for an export the rule would
   *  draw in segments (the export's door passes the server's switch here). Absent: segments wherever `segmentRefusal` admits them. */
  segments?: boolean;
  /** Draw the whole timeline at the delivered size from the start (art-daddy/backlog#609): every frame is drawn on a canvas of
   *  `outputSize(canvas, resolution)`, as if the project had been made at that size, instead of drawn at the project's size and shrunk at
   *  the end. Every pixel-valued setting is scaled by the one factor (drawScale.ts holds the rule for each). Set by one place, `prepareRender`
   *  for a Fast export (the Export window's, or the `export` tool's `mode` 'fast' from the chat or MCP); absent (Quality, a clip on its own, a
   *  working render) is today's plan, byte for byte. A size that would not shrink, burned-in text, a moving zoom or a hand-written ffmpeg effect
   *  draws at the project's size as before (render.ts `drawnComposite`). */
  drawSmall?: boolean;
  /** The logical processors this PC reports ({@link logicalProcessors}), read once by the export's door (render.ts `prepareRender`) for a
   *  deliverable: the processor's x264 draws a long export in segments only on a PC of SEGMENT_X264_MIN_PROCESSORS or more (exportSegments.ts,
   *  art-daddy/backlog#606). Kept on every rebuild of the plan, so a start again is drawn for the PC its export was planned on. Absent (every
   *  other build) or 0: a PC that did not say, whose x264 keeps today's streamed plan. Nothing else reads it. */
  processors?: number;
  /** Set by render.ts alone, on the build of ONE segment of a segmented export: the part drawn as its producer draws it, then finished as the
   *  streamed final finishes it (the step that drops the colour tags the lossless intermediate drops, the delivery scale, the watermark, and the
   *  end card on the last segment) and encoded as the streamed final encodes it, by the chip or by x264 on the final's threads, into its own
   *  file. */
  segmentPart?: true;
}

/** The logical processors this PC reports (`navigator.hardwareConcurrency`), or 0 where it reports none or cannot be read. Read by the export's
 *  door alone (render.ts `prepareRender`), never by the builder, so a plan is built from its options only. A Mac's and a Linux PC's web view
 *  report at most 8, so their x264 never draws a long export in segments (art-daddy/backlog#606). */
export function logicalProcessors(): number {
  try {
    const count = Number(globalThis.navigator?.hardwareConcurrency);
    return Number.isFinite(count) && count > 0 ? Math.floor(count) : 0;
  } catch {
    return 0;
  }
}

/** The SHORTER side each preset targets. Reading presets off the short side means "1080p" is the
 *  same promise for a 1920x1080 landscape project and a 1080x1920 vertical one, which is how
 *  people actually use the word. */
const SHORT_SIDE: Record<Exclude<ExportResolution, "source">, number> = {
  "2160p": 2160,
  "1440p": 1440,
  "1080p": 1080,
  "720p": 720,
  "480p": 480,
};

/** libx264 CRF. Lower is better and bigger; 23 is the encoder's own default. */
const CRF: Record<ExportQuality, number> = { high: 18, medium: 23, low: 28 };

/** Output pixel size for a canvas under a preset, aspect preserved and both sides made EVEN.
 *
 *  Odd dimensions are not a rounding detail: yuv420p subsamples chroma by two, and ffmpeg refuses
 *  to encode an odd width or height at all ("width not divisible by 2"). Returns null when the
 *  canvas already matches, so no scale filter is emitted. */
export function outputSize(
  canvasW: number,
  canvasH: number,
  resolution: ExportResolution | undefined,
): { w: number; h: number } | null {
  if (!resolution || resolution === "source") return null;
  const target = SHORT_SIDE[resolution];
  if (!(canvasW > 0) || !(canvasH > 0) || !target) return null;
  const short = Math.min(canvasW, canvasH);
  // Never upscale: asking for 2160p from a 720p project invents detail and multiplies the
  // encode cost for nothing.
  if (short <= target) return null;
  const scale = target / short;
  const even = (v: number) => Math.max(2, Math.round(v / 2) * 2);
  const w = even(canvasW * scale);
  const h = even(canvasH * scale);
  return w === canvasW && h === canvasH ? null : { w, h };
}

/** A project's picture size when it can be read: both sides finite numbers above 0. The ONE reading of "can be read" for the size the Export
 *  dialog goes by, shared with `resolutionChoices`, so the two cannot disagree about which size there is. */
export function usableCanvas(
  width: unknown,
  height: unknown,
): { width: number; height: number } | null {
  return typeof width === "number" &&
    typeof height === "number" &&
    Number.isFinite(width) &&
    Number.isFinite(height) &&
    width > 0 &&
    height > 0
    ? { width, height }
    : null;
}

/** The picture sizes the Export dialog lists for a project: "source" (Same as project) first, then every preset that would make the picture
 *  smaller, largest first (the order `SHORT_SIDE` is written in). The rule is `outputSize`'s and no other: a preset is on offer exactly when
 *  `outputSize` would resize to it, so nothing as large as the project, and nothing larger, is listed. A canvas that cannot be read (none,
 *  or a side that is not a finite number above 0) offers "source" alone: nothing is said to be smaller than a project whose size is not
 *  known. Only the dialog's list is held to this: the `export` tool still takes every preset, and `outputSize` leaves a picture it would not
 *  shrink as it is. */
export function resolutionChoices(
  canvas: { width: number; height: number } | null | undefined,
): ExportResolution[] {
  const size = canvas ? usableCanvas(canvas.width, canvas.height) : null;
  if (!size) return ["source"];
  const presets = Object.keys(SHORT_SIDE) as Exclude<ExportResolution, "source">[];
  return [
    "source",
    ...presets.filter((preset) => outputSize(size.width, size.height, preset) !== null),
  ];
}

/** The `-crf` value, or null to leave libx264 on its own default. */
export function crfFor(quality: ExportQuality | undefined): number | null {
  return quality ? CRF[quality] : null;
}

/** The frames a second the render draws a canvas at: its rate cut to a whole number (29 at 29.97, 59 at 59.94, 23 at 23.976). The ONE reading
 *  of it: the render counts its frames at this rate and delivers it where no other rate is asked (render.ts), and the Export dialog reads the
 *  picture it delivers at it ({@link deliveredPicture}), so an export of a canvas at a rate that is not whole is found again among this PC's
 *  exports by the rate it recorded (art-daddy/artdaddy#303, F6). */
export function renderedFps(canvasFps: number): number {
  return Math.trunc(canvasFps);
}

/** The output frame rate: the requested one when it is usable, else the canvas rate. */
export function outputFps(canvasFps: number, requested: number | undefined): number {
  if (typeof requested !== "number" || !Number.isFinite(requested)) return canvasFps;
  const r = Math.round(requested);
  return r >= 1 && r <= 120 ? r : canvasFps;
}
