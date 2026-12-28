// What the legacy estimate golden (estimateLegacy.golden.json: 0.27.0's numbers, captured once) says after a later, deliberate change of the
// engine rule, case by case, so the golden itself stays the file captured from 0.27.0 (its hash is pinned) and every number that moved is
// explained by a rule rather than by a regenerated file.
//
// art-daddy/backlog#474, fix 2 (8 Dec 2026): a picture above 2560 x 1440 that the graphics chip encodes runs in one pass under the Automatic
// policy (the streamed engine exists to bound x264's frame and lookahead memory, which a file the chip encodes does not have). The export
// dialog assumes the engine the planner will choose, so the dialog's cases whose route is the chip (Fast with a chip named), whose picture is
// above 2560 x 1440 with few layers (at most four, and one picture at a time above 1080p) and few clips (at most eight), whose length the
// streamed engine draws in one part (at most a minute of its whole frames a second; review of art-daddy/artdaddy#154, 9 Dec 2026) and whose delivered
// picture one of the chip's size classes stands for are read for the ONE-PASS engine: their number is 0.27.0's own function (`estimateExport`) for that engine. Every other
// case says what the golden says. A change of the rule shows up as a change of ONE_PASS_ON_CHIP_CASES or ONE_PASS_ON_CHIP_CHANGED.
// Since the rule asks for one part of the streamed engine (and a whole frame rate), it reaches no case of the golden: the dialog's 4K project
// is 150 seconds and longer, which the streamed engine draws in more than one part, so every case says what the golden says again.
//
// art-daddy/backlog#474, phase 3 (10 Dec 2026, review of art-daddy/artdaddy#170, S4): a long export the AMD chip encodes is drawn in segments
// (exportSegments.ts), and its runs are measured as a population of their own (exportOptions.ts `CalibrationEngine`, `segments-v1`), which the
// dialog reads for such an export: its number is 0.27.0's own function (`estimateExport`) for that population. The golden has no run of it, so
// such a case says what 0.27.0 says of the streamed export it replaces (its time and file; the memory of segments is nobody's until they have
// run). A change of that rule shows up as a change of SEGMENTS_ON_CHIP_CASES or SEGMENTS_ON_CHIP_CHANGED.
//
// 13 Dec 2026 (confirm review of art-daddy/artdaddy#178, N1): the dialog counts the scratch of the sound only where sound clips play, as the
// planner counts it only where the export has a sound mix, which only they make; it counted the sound for every export. No case of the golden
// moves: every workload of it longer than a minute has sound clips, so SEGMENTS_ON_CHIP_CASES and SEGMENTS_ON_CHIP_CHANGED stay as they were.
//
// art-daddy/backlog#596 (13 Dec 2026): the streamed engine's final x264 runs four threads up to DCI 4K (4096 x 2160 pixels) at the normal
// setting, where it ran one up to 1080p and two above, and an export is estimated and remembered under the encoder it runs (`x264-crf-threads4`).
// The cases whose encoder is the processor's normal setting (Full, or Fast with no chip named), whose engine is the streamed one and whose
// delivered picture is at most DCI 4K are read for that encoder, the dialog's and the plan's (export) alike: their number is 0.27.0's own
// function (`estimateExport`) for it. No sample of the golden ran on four threads, so it reads the same export built frugal, on the threads
// the final had before (the encoder the golden recorded), and says the golden's time and sizes, which four threads never exceed or move,
// without its memory: four threads hold more frames than one or two. A guess from the size is the same for any thread count. The chip's
// cases, the faster setting's (it keeps the threads it had: four made it no faster where it was measured), the one-pass engine's and a
// picture above DCI 4K, whose final keeps its two threads, say what the golden says. A change of the rule shows up as a change of
// THREADS4_CASES or THREADS4_CHANGED.
//
// 20 Dec 2026 (art-daddy/backlog#604): the scratch is counted as the AMD chip writes at the export's quality, the picture twice (the segments
// and the joined file) with the joined file's sound, against what jobs.rs gives an export's files (exportSegments.ts `segmentScratchBytes`);
// it was 0.3 bits a pixel once whatever the quality, against 12 GB. No case of the golden moves: the 15 it reached fit either count, and none
// it did not reach was kept out by the scratch, so SEGMENTS_ON_CHIP_CASES and SEGMENTS_ON_CHIP_CHANGED stay as they were.
//
// 24 Dec 2026 (review of art-daddy/artdaddy#257 round 1, F2 and F3): the old count is held beside the measured one until a restart in one
// piece exports the version captured at Export and an export queued behind a segmented one cannot start with less room than its parts leave:
// an export is segmented only when both counts admit it. No case of the golden moves: the 15 it reached fit either count, so
// SEGMENTS_ON_CHIP_CASES and SEGMENTS_ON_CHIP_CHANGED stay as they were.
import { sizeClassOf, type ExportEncoder } from "../exportEncoder";
import {
  exceedsFileSequencePicture,
  type CalibrationEngine,
  type ExportEngine,
  type ExportMode,
  type ExportQuality,
} from "../exportOptions";
import { SEGMENT_SCRATCH_BYTES, segmentScratchBytes } from "../exportSegments";
import type { RenderWorkload } from "../renderPlan";

/** How many cases of the golden the rule reaches, and how many of those say another number (a measurement of the streamed engine no longer
 *  speaks for one pass; a guess from the size is the same for either engine): none since the rule asks for one part of the streamed engine. */
export const ONE_PASS_ON_CHIP_CASES = 0;
export const ONE_PASS_ON_CHIP_CHANGED = 0;
/** The cases the rule reached before it asked for one part of the streamed engine (8 Dec 2026: the dialog cases of the 4K project on each
 *  maker's chip, at four delivered sizes; 26 of them said another number): what the length keeps out. */
export const ONE_PASS_ON_CHIP_WITHOUT_LENGTH = 35;

/** Whether fix 2's rule reaches a case: the dialog's estimate of a picture above 2560 x 1440 with few layers and clips, in one streamed part, on the
 *  chip, delivered at a picture a size class stands for. Written from the rule, not from the code that applies it. */
export function onePassOnChip(
  entry: {
    call: "dialog" | "export";
    route: { mode: ExportMode; chip: string | null };
  },
  workload: RenderWorkload,
  output: { width: number; height: number; fps: number },
  { length = true }: { length?: boolean } = {},
): boolean {
  return (
    entry.call === "dialog" &&
    entry.route.mode === "fast" &&
    entry.route.chip !== null &&
    exceedsFileSequencePicture(workload) &&
    workload.peakVisualLayers <= 4 &&
    workload.peakMediaLayers <= 1 &&
    workload.visualClips <= 8 &&
    // One part of the streamed engine: it cuts a span of more than a minute of its whole frames a second.
    (!length ||
      Math.round(workload.durationSeconds * workload.fps) <= Math.trunc(workload.fps) * 60) &&
    // A whole frame rate: at another the streamed engine's window of the timeline is its own count of frames.
    Number.isInteger(workload.fps) &&
    sizeClassOf(output.width, output.height, output.fps) !== null
  );
}

/** Whether the segments' population reaches a case: the dialog's estimate of an export the planner draws in segments. Written from the rule
 *  (exportSegments.ts and its design), not from the code that applies it: Fast on an AMD chip at a picture a size class stands for; an export
 *  the Automatic policy streams (the golden recorded the streamed engine for it, or it has more than 32 sources); longer than one part of the
 *  streamed engine (a minute of its whole frames a second); a whole frame rate of 4 frames a second or more (below it a slideshow keeps
 *  today's path: the owner's choice of 11 Dec 2026), delivered at that rate; and its files within the scratch, as the AMD chip's are counted at
 *  the case's quality, with its sound where sound clips play (an export without them has no sound): exportSegments.ts `segmentScratchBytes`,
 *  and for now within 0.32.x's count too (its picture once at 0.3 bits a pixel and its lossless sound, against 12 GB). */
export function segmentsOnChip(
  entry: {
    call: "dialog" | "export";
    route: { mode: ExportMode; chip: string | null };
    engine: ExportEngine;
    settings: { quality: ExportQuality };
  },
  workload: RenderWorkload,
  output: { width: number; height: number; fps: number },
): boolean {
  const fps = Math.trunc(workload.fps);
  const frames = Math.round(workload.durationSeconds * fps);
  const sound = workload.audioClips > 0;
  const scratch = segmentScratchBytes({
    encoder: "chip",
    maker: "amd",
    encoderId: "chip-amd",
    quality: entry.settings.quality,
    frames,
    fps,
    width: output.width,
    height: output.height,
    sound,
  });
  const scratch032 = Math.ceil(
    (frames * output.width * output.height * 0.3) / 8 + (sound ? (frames / fps) * 768_000 : 0),
  );
  return (
    entry.call === "dialog" &&
    entry.route.mode === "fast" &&
    entry.route.chip === "amd" &&
    sizeClassOf(output.width, output.height, output.fps) !== null &&
    (entry.engine === "partition-pipes-v1" || workload.visualClips + workload.audioClips > 32) &&
    frames > fps * 60 &&
    Number.isInteger(workload.fps) &&
    workload.fps >= 4 &&
    output.fps === workload.fps &&
    scratch <= SEGMENT_SCRATCH_BYTES &&
    scratch032 <= 12_000_000_000
  );
}

/** How many cases of the golden the segments' population reaches (the dialog cases of the long 4K and busy projects on the AMD chip), and how
 *  many of those say another time, guess or file than the golden: none, since the golden has no segmented run and each of them read the streamed
 *  export, which is what a segmented export reads until it has run. */
export const SEGMENTS_ON_CHIP_CASES = 15;
export const SEGMENTS_ON_CHIP_CHANGED = 0;

/** The population a case's dialog estimate reads now: the one-pass engine where fix 2 reaches it, the segments where they reach it, else the
 *  engine the golden recorded. */
export function engineNow(
  entry: {
    call: "dialog" | "export";
    route: { mode: ExportMode; chip: string | null };
    engine: ExportEngine;
    settings: { quality: ExportQuality };
  },
  workload: RenderWorkload,
  output: { width: number; height: number; fps: number },
): CalibrationEngine {
  if (onePassOnChip(entry, workload, output)) return "file-sequence-v1";
  if (segmentsOnChip(entry, workload, output)) return "segments-v1";
  return entry.engine;
}

/** How many cases of the golden art-daddy/backlog#596's rule reaches, and how many of those say another number. Counted from the golden with the
 *  rule below when the rule was made (13 Dec 2026), never set to whatever a run finds: the rule reaches the 22 cases of the processor's normal
 *  setting on the streamed engine (15 at x264-crf, delivered at 1080p, and 7 at x264-crf-threads2, at 1440p and 2160p; none is above DCI 4K).
 *  15 read a measurement, and the 14 of them that claimed a memory peak say none; their time and sizes, the one case without a peak and the 7
 *  guesses from the size do not move. (The first form of the rule moved the faster setting's 23 cases too, 45 cases; the second read nothing
 *  for four threads, and the 15 measured cases became guesses.) */
export const THREADS4_CASES = 22;
export const THREADS4_CHANGED = 14;

/** The encoder a case's estimate reads now (art-daddy/backlog#596): the four-thread variant of the processor's normal setting on the streamed
 *  engine up to DCI 4K, else the one the golden recorded. Written from the rule, not from the code that applies it. */
export function encoderNow(
  entry: { encoder: ExportEncoder },
  output: { width: number; height: number },
  engine: CalibrationEngine,
): ExportEncoder {
  if (
    !entry.encoder.startsWith("x264-crf") ||
    engine !== "partition-pipes-v1" ||
    output.width * output.height > 4096 * 2160
  )
    return entry.encoder;
  return "x264-crf-threads4";
}
