// Long exports in segments (art-daddy/backlog#474, phase 3): which exports the streamed engine's parts are each encoded by the graphics chip
// into a file of their own and joined by copying, instead of being written losslessly into one pipe that one final command reads back and
// encodes. Pure: nothing here builds a command, reads the PC or starts anything (render.ts builds the segments; the app process runs them as a
// plain sequence of steps, jobs.rs).
//
// What a segment changes and what it does not (the choice of 10 Dec 2026 for art-daddy/backlog#474: all long videos faster, a difference
// nobody can see): every segment is one of today's parts, drawn by today's builder over its frames and handed to the chip exactly as today's
// final hands those frames to it; the sound is today's one continuous mix, encoded once. Each segment is its own encode, so it starts on a key
// frame of its own; it keeps the single encode's key frames from its first frame of the single encode's grid on (keyframeGrid.ts,
// art-daddy/backlog#831), so the joined file's key frames are the single encode's. Where every clip the export draws is read alike during the
// export's own preparation (the same colour, read from its file and said for certain, and nothing drawn through a clip of its own: render.ts
// `joinsMayMove`, never what an earlier export kept: review of art-daddy/artdaddy#236 round 3), the parts are cut on that grid
// (`segmentedOnTheSameBudget`): each segment starts on a frame of the grid, where the single encode starts a group of pictures too, and on AMD
// its frames are the single encode's own (the decision of 18 Dec 2026 on door bar 8 of art-daddy/artdaddy#174; exportSegments.smoke.e2e.ts
// compares them). Everywhere else they are today's parts (the old cut): ffmpeg settles a command's colour from the clips it draws, so a part
// drawn over other clips than today's may draw a clip otherwise (116 of 248 frames, review of art-daddy/artdaddy#236 round 2), and only the
// frames from each join to the next grid frame are another encode. (0.32.0's segments were cut at the middle and each counted a grid of its
// own, so every frame from the first join on was another encode: 45.1 dB PSNR on average and 42.4 dB at the lowest frame against the single
// encode, AMD, 10 Dec 2026.) An export whose part must be cut again where it holds no frame of the grid keeps today's parts too. The frames,
// their times, the length and the sound are today's. A slideshow, below 4 frames a second, is never segmented (SEGMENT_MIN_FPS; the choice of
// 11 Dec 2026).

import type { ChipMaker } from "./exportEncoder";
import type { FinalEncoderKind } from "./exportOptions";
import { STREAMED_PART_SECONDS } from "./exportParts";

/** The makers whose chip encodes segments. The picture difference a join makes was measured on AMD only; NVIDIA and Intel encode with other
 *  rate control and B-frames, and join the list once their difference is measured on such a PC and their key frame grid is known
 *  (keyframeGrid.ts: without it no export is drawn in segments). */
export const SEGMENT_MAKERS: readonly ChipMaker[] = ["amd"];

/** The most the segments and the sound of one export may take in its scratch, in bytes. The app process gives an export's scratch 20 GB,
 *  18 GB of it for files (jobs.rs `EXPORT_SCRATCH_LIMIT_BYTES`), and refuses a step that starts with the scratch past it; this keeps a
 *  third of it free for what the estimate cannot see. */
export const SEGMENT_SCRATCH_BYTES = 12_000_000_000;

/** What a segment's picture is counted at for the scratch, in bits per delivered pixel: the chip's files at the app's quality measured 0.13
 *  (the lab's 10- and 60-minute edits of busy footage, 611 MB and 3.5 GB), counted at more than twice that so grainy footage fits too. */
export const SEGMENT_BITS_PER_PIXEL = 0.3;

/** One second of today's continuous sound as the segments' sound step writes it: lossless 64-bit samples, two channels at 48 kHz. */
export const SOUND_BYTES_PER_SECOND = 48_000 * 2 * 8;

/** How many segments the app process may encode at once: the job's `renderParallel` width (render.ts `prepareRenderSubmission`; the app process
 *  runs that many side by side, art-daddy/artdaddy#172). Each segment's clip decoders are budgeted on this share of the export's memory ceiling
 *  (render.ts `segmentedChipPlan`, decoderBudget.ts), so that the segments running at once hold no more than one command may. */
export const SEGMENTS_AT_ONCE = 2;

/** The fewest frames a second, as the project states its rate, that an export is drawn in segments at. Below it an export is a slideshow,
 *  with fewer than 240 frames a minute to encode, so segments would save it little time, while every frame from the first join on would be
 *  another encode of its picture: such an export keeps today's path (the owner's choice of 11 Dec 2026 for art-daddy/backlog#474, with
 *  option A). */
export const SEGMENT_MIN_FPS = 4;

/** What the rule reads about one export, as its planner knows it. */
export interface SegmentFacts {
  /** The engine policy the export asked for: only the Automatic one segments, never an engine chosen by hand. */
  readonly policy: string;
  /** Whether today's planner streams this export (render.ts `planRenderCommand`). */
  readonly streamed: boolean;
  /** How many parts today's streamed engine draws it in (one producer each). */
  readonly parts: number;
  /** Built frugal (ExportOptions `frugal`): today's lean command, never segmented. */
  readonly frugal: boolean;
  /** A look at one frame (a frame window), not an export. */
  readonly look: boolean;
  /** The lean render paths: absent (`none`: a working render, a clip exported on its own), a plain Try again (`plain`), or on (`on`, a
   *  whole-timeline deliverable from the Export dialog, the chat or MCP). */
  readonly lean: "none" | "plain" | "on";
  /** Cut at a length shorter than the timeline (ExportOptions `maxDurationSec`). */
  readonly capped: boolean;
  /** The export's door switched segments off (ExportOptions `segments: false`). */
  readonly switchedOff: boolean;
  /** Who makes the file: the graphics chip or the processor (above 4096 x 4096 the processor's large picture: exportOptions.ts
   *  `finalEncoderKind`, the one reading of it). Only the chip's file is segmented. */
  readonly encoder: FinalEncoderKind;
  /** The chip's maker, when the chip makes it. */
  readonly maker: ChipMaker | null;
  /** The whole frames a second the render counts (the canvas's rate cut to a whole number: 29 at 29.97). The render's clock: the export's
   *  frames, its length and the join's list are counted in it. */
  readonly fps: number;
  /** The frames a second the project itself states (its canvas's rate as it carries it, never cut: 29.97 at 29.97). Only a project whose own
   *  rate is whole is drawn at the rate it states, so only such a project is segmented, and only at SEGMENT_MIN_FPS or more. */
  readonly canvasFps: number;
  /** The frames a second of the delivered file. */
  readonly outFps: number;
  /** The frames of the export's window (render.ts `streamedWindow`). */
  readonly frames: number;
  /** The delivered picture. */
  readonly width: number;
  readonly height: number;
  /** Whether the export has sound. */
  readonly sound: boolean;
}

/** Why an export keeps today's path; null when it is drawn in segments. One word per rule, checked in this order. */
export type SegmentRefusal =
  | "switched_off"
  | "policy"
  | "look"
  | "frugal"
  | "capped"
  | "not_lean"
  | "plain"
  | "not_streamed"
  | "one_part"
  | "short"
  | "processor"
  | "maker"
  | "frame_rate"
  | "slideshow"
  | "scratch";

/** The scratch an export's segments and sound are counted at, in bytes (see SEGMENT_BITS_PER_PIXEL and SOUND_BYTES_PER_SECOND). */
export function segmentScratchBytes(
  facts: Pick<SegmentFacts, "frames" | "fps" | "width" | "height" | "sound">,
): number {
  const picture = (facts.frames * facts.width * facts.height * SEGMENT_BITS_PER_PIXEL) / 8;
  const sound = facts.sound ? (facts.frames / facts.fps) * SOUND_BYTES_PER_SECOND : 0;
  return Math.ceil(picture + sound);
}

/** Why this export keeps today's path, or null when its streamed parts are each encoded by the chip and joined by copying. Only a long export
 *  (over one part's STREAMED_PART_SECONDS) is segmented: the owner's choice was for long videos, one part has nothing to join, and fix 2
 *  already draws a 4K picture the chip encodes in one pass; a shorter export the streamed engine draws in several parts for its many sources
 *  keeps today's frames. The processor never segments: x264 is that export's slowest stage, and its bits run across a join (lookahead). A
 *  frame-rate change is left alone, because each segment would change its rate from its own start; so is a project whose own rate is not
 *  whole (29.97, 59.94, 23.976), which the render counts at another rate than the one it states (`canvasFps` against `fps`); and so is a
 *  slideshow, a project below SEGMENT_MIN_FPS frames a second (read as the project states it, which by then is the render's rate and the
 *  delivered one). This rule is the one door: the planner draws segments only where it gives null, and the Export dialog reads it too. */
export function segmentRefusal(facts: SegmentFacts): SegmentRefusal | null {
  if (facts.switchedOff) return "switched_off";
  if (facts.policy !== "auto") return "policy";
  if (facts.look) return "look";
  if (facts.frugal) return "frugal";
  if (facts.capped) return "capped";
  if (facts.lean === "none") return "not_lean";
  if (facts.lean === "plain") return "plain";
  if (!facts.streamed) return "not_streamed";
  if (!(facts.parts > 1)) return "one_part";
  if (!(facts.frames > facts.fps * STREAMED_PART_SECONDS)) return "short";
  if (facts.encoder !== "chip") return "processor";
  const measured: readonly (ChipMaker | null)[] = SEGMENT_MAKERS;
  if (!measured.includes(facts.maker)) return "maker";
  if (!(
    Number.isInteger(facts.canvasFps) &&
    facts.canvasFps > 0 &&
    facts.fps === facts.canvasFps &&
    facts.outFps === facts.fps
  ))
    return "frame_rate";
  if (!(facts.canvasFps >= SEGMENT_MIN_FPS)) return "slideshow";
  const scratch = segmentScratchBytes(facts);
  if (!(Number.isFinite(scratch) && scratch <= SEGMENT_SCRATCH_BYTES)) return "scratch";
  return null;
}

/** The scratch file a segment is written to, and the prefix of the files its command reads (its graph, its short input paths, its captions). */
export function segmentFile(index: number): string {
  return `seg${index}.nut`;
}
export function segmentPrefix(index: number): string {
  return `seg${index}_`;
}

/** The list the join reads (the concat demuxer): every segment in order, each with its length, so frame k of the export is at k / fps after
 *  the join whatever each segment's file says. The demuxer reads a duration to whole microseconds and drops any further digits
 *  (av_parse_time), and starts each file at the sum of the durations before it: lengths written to nine places lost up to a microsecond a
 *  segment, and on LONG's 64 segments of 1,687 and 1,688 frames at 30 the loss passed half a tick of the join's time base, so every frame
 *  from segment 17 came a tick early and the sound lost its last AAC frame (P4, art-daddy/backlog#474). Each length is therefore the
 *  difference of the segment's two boundaries rounded to whole microseconds, written to six places: every segment starts within half a
 *  microsecond of its first frame's time, however many there are. (Today's streamed final keeps its own nine-place list, render.ts: it
 *  encodes its frames again at the rate, so the list's times never reach its file; this list is copied, so its times are the file's.) */
export function segmentsConcat(
  segments: readonly { name: string; frames: number }[],
  fps: number,
): string {
  const boundary = (frame: number): number => Math.round((frame * 1_000_000) / fps);
  const seconds = (microseconds: number): string =>
    `${(microseconds - (microseconds % 1_000_000)) / 1_000_000}.${String(microseconds % 1_000_000).padStart(6, "0")}`;
  let start = 0;
  return `ffconcat version 1.0\n${segments
    .map((segment) => {
      const end = start + segment.frames;
      const length = boundary(end) - boundary(start);
      start = end;
      return `file '${segment.name}'\nduration ${seconds(length)}`;
    })
    .join("\n")}\n`;
}
