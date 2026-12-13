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
import { sizeClassOf, type ExportEncoder } from "../exportEncoder";
import { exceedsFileSequencePicture, type ExportEngine, type ExportMode } from "../exportOptions";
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

/** The engine a case's dialog estimate reads now: the one-pass engine where fix 2 reaches it, else the one the golden recorded. */
export function engineNow(
  entry: {
    call: "dialog" | "export";
    route: { mode: ExportMode; chip: string | null };
    engine: ExportEngine;
  },
  workload: RenderWorkload,
  output: { width: number; height: number; fps: number },
): ExportEngine {
  return onePassOnChip(entry, workload, output) ? "file-sequence-v1" : entry.engine;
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
  engine: ExportEngine,
): ExportEncoder {
  if (
    !entry.encoder.startsWith("x264-crf") ||
    engine !== "partition-pipes-v1" ||
    output.width * output.height > 4096 * 2160
  )
    return entry.encoder;
  return "x264-crf-threads4";
}
