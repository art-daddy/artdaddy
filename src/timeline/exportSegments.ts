// Long exports in segments (art-daddy/backlog#474, phase 3; the processor's, art-daddy/backlog#606): which exports the streamed engine's
// parts are each encoded into a file of their own by the final's own encoder, and joined by copying, instead of being written losslessly into
// one pipe that one final command reads back and encodes. Pure: nothing here builds a command, reads the PC or starts anything (render.ts
// builds the segments; the app process runs them as a plain sequence of steps, jobs.rs).
//
// What a segment changes and what it does not (the choice of 10 Dec 2026 for art-daddy/backlog#474: all long videos faster, a difference
// nobody can see): every segment is one of today's parts, drawn by today's builder over its frames and handed to the final's encoder exactly
// as today's final hands those frames to it; the sound is today's one continuous mix, encoded once. Each segment is its own encode, so it
// starts on a key frame of its own. On the chip it keeps the single encode's key frames from its first frame of the single encode's grid on
// (keyframeGrid.ts, art-daddy/backlog#831), so the joined file's key frames are the single encode's. Where every clip the export draws is read
// alike during the export's own preparation (the same colour, read from its file and said for certain, and nothing drawn through a clip of its
// own: render.ts `joinsMayMove`, never what an earlier export kept: review of art-daddy/artdaddy#236 round 3), the parts are cut on that grid
// (`segmentedOnTheSameBudget`): each segment starts on a frame of the grid, where the single encode starts a group of pictures too, and on AMD
// its frames are the single encode's own (the decision of 18 Dec 2026 on door bar 8 of art-daddy/artdaddy#174; exportSegments.smoke.e2e.ts
// compares them). Everywhere else they are today's parts (the old cut): ffmpeg settles a command's colour from the clips it draws, so a part
// drawn over other clips than today's may draw a clip otherwise (116 of 248 frames, review of art-daddy/artdaddy#236 round 2), and only the
// frames from each join to the next grid frame are another encode. (0.32.0's segments were cut at the middle and each counted a grid of its
// own, so every frame from the first join on was another encode: 45.1 dB PSNR on average and 42.4 dB at the lowest frame against the single
// encode, AMD, 10 Dec 2026.) An export whose part must be cut again where it holds no frame of the grid keeps today's parts too. The
// processor's x264 has no such grid (keyframeGrid.ts knows none for it): its segments are today's parts, each with x264's own key frames, and
// were measured against the true pictures, as its single encode is: on the lab's 10-minute edit within 0.01 dB of the single encode's average
// PSNR and 0.003 of its VMAF, the frames beside a join 0.13 VMAF lower, and its lowest frame 0.6 dB lower, the frame before a join (20 Dec
// 2026, art-daddy/backlog#606). The frames, their times, the length and the sound are today's. A slideshow, below 4 frames a second, is never
// segmented (SEGMENT_MIN_FPS; the choice of 11 Dec 2026).
//
// The scratch (art-daddy/backlog#604, 20 Dec 2026): until the join's file is delivered, the segments, the lossless sound and the joined file
// all sit in the export's scratch, which the app process gives one payload of files (jobs.rs), so every picture byte is there twice. An export
// is segmented only when that, counted from what its encoder (its maker's chip, or x264 at SEGMENT_X264_ENCODER) was measured to write at its
// quality and a quarter over it, fits the payload. Until then the picture was counted once, at 0.3 bits a pixel whatever the quality, against
// 12 GB: the report's hour of 4K, 6.35 GB on the AMD chip, was counted at 33.6 GB and never segmented, while High in HD was counted below what
// the chip writes. For now that count is held too (24 Dec 2026, review of art-daddy/artdaddy#257 round 1), for the chip's segments and the
// processor's alike: an export is segmented only when both counts admit it, so no export 0.32.x made in one piece for its size is made in
// parts while the restart in one piece re-reads the project (F2) and an export queued behind a segmented one can start with less room than its
// parts leave once removed (F3). The measured count only narrows 0.32.x's door (long High in HD keeps today's path); long 4K, the report's
// hour among it, is made in parts once both are fixed and the old count goes.

import type { ChipMaker, ExportEncoder } from "./exportEncoder";
import type { ExportQuality, FinalEncoderKind } from "./exportOptions";
import { STREAMED_PART_SECONDS } from "./exportParts";

/** The makers whose chip encodes segments. The picture difference a join makes was measured on AMD only; NVIDIA and Intel encode with other
 *  rate control and B-frames, and join the list once their difference is measured on such a PC, their key frame grid is known
 *  (keyframeGrid.ts: without it no export is drawn in segments) and the rows their scratch is counted by are written
 *  (SEGMENT_PICTURE_BITS: a maker without rows does not compile). */
export const SEGMENT_MAKERS = ["amd"] as const satisfies readonly ChipMaker[];

/** The scratch the app process gives one export, as jobs.rs sets it (exportSegments.test.ts reads them there): 20 GB in all
 *  (`EXPORT_SCRATCH_LIMIT_BYTES`), 18 GB of it for the export's files (`EXPORT_WORKSPACE_PAYLOAD_BYTES`), of which the file a step delivers
 *  leaves 64 MiB to the others (`EXPORT_ADMISSION_HEADROOM_BYTES`). A step that would write past it ends the export. */
export const NATIVE_SCRATCH_LIMIT_BYTES = 20_000_000_000;
export const NATIVE_SCRATCH_PAYLOAD_BYTES = NATIVE_SCRATCH_LIMIT_BYTES - 2_000_000_000;
export const NATIVE_OUTPUT_HEADROOM_BYTES = 64 * 1024 * 1024;

/** What the count leaves of the payload to the files it does not count: each segment's graph, input paths and captions, and the join's list. */
export const SEGMENT_SCRATCH_RESERVE_BYTES = 256 * 1024 * 1024;

/** The most one export's segments, sound and joined file may be counted at, in bytes: the payload less the delivered file's headroom and the
 *  reserve, 17.66 GB. */
export const SEGMENT_SCRATCH_BYTES =
  NATIVE_SCRATCH_PAYLOAD_BYTES - NATIVE_OUTPUT_HEADROOM_BYTES - SEGMENT_SCRATCH_RESERVE_BYTES;

/** How many times the picture sits in the scratch when the join ends: in the segments and in the joined file (the segments are removed with
 *  the scratch, after the joined file is delivered). */
export const SEGMENT_PICTURE_COPIES = 2;

/** The one setting of the processor's x264 whose segments were measured: the normal setting on the streamed final's four threads
 *  (exportOptions.ts `finalEncoderPolicy`), which each segment runs as the final does. The faster setting, x264 on the threads before
 *  art-daddy/backlog#596 (built frugal, or with a switch of the four threads off) and the large picture's one thread keep today's path
 *  (art-daddy/backlog#606). Its scratch is counted by rows of its own (SEGMENT_PICTURE_BITS). */
export const SEGMENT_X264_ENCODER = "x264-crf-threads4" satisfies ExportEncoder;

/** The fewest logical processors a PC must report (ExportOptions `processors`) for the processor's segments: two segments at once run two
 *  x264s of four threads each beside their producers' decoders and graphs, which the lab's PC of 8 cores and 16 logical processors ran in 0.62
 *  of one streamed final's time on the 10-minute edit (art-daddy/backlog#606). A PC that reports fewer, or none, keeps today's path. */
export const SEGMENT_X264_MIN_PROCESSORS = 16;

/** The largest delivered picture, in pixels, the processor's segments are drawn for: 1080p's, the largest measured (art-daddy/backlog#606).
 *  Above it each of x264's frames takes longer and holds more memory, and two such encodes at once were not measured. */
export const SEGMENT_X264_MAX_PIXELS = 1920 * 1080;

/** What the count adds over the most the encoder was measured to write for an export's kind: a quarter. */
export const SEGMENT_COUNT_MARGIN = 1.25;

/** What each frame of the picture and each packet of the sound is counted at for the files' headers and indexes, in bytes. */
export const SEGMENT_INDEX_BYTES = 64;

/** One second of today's continuous sound as the segments' sound step writes it: lossless 64-bit samples, two channels at 48 kHz. */
export const SOUND_BYTES_PER_SECOND = 48_000 * 2 * 8;

/** One second of the joined file's sound at its most: AAC takes at most 6,144 bits a channel for each packet of 1,024 samples, and two
 *  channels at 48 kHz make 46.875 packets a second. */
export const AAC_BYTES_PER_SECOND = (6_144 / 8) * 2 * (48_000 / 1_024);
const AAC_PACKETS_PER_SECOND = 48_000 / 1_024;

/** One row of what an encoder writes, in bits per delivered pixel at each quality: the most it wrote for the files the row was measured on,
 *  rounded up. A row counts an export's own picture and rate up to its `pixels` and `fps` and no further, so a bigger picture or a faster
 *  rate is counted at no fewer bits a second than the files it was measured on; it counts only an export faster than `above` frames a second. */
interface SegmentPictureRow {
  readonly pixels: number;
  readonly fps: number;
  readonly above: number;
  readonly bits: Readonly<Record<ExportQuality, number>>;
}

/** Who writes a segment's picture, as its scratch is counted: a maker's chip SEGMENT_MAKERS names, or the processor's x264 at
 *  SEGMENT_X264_ENCODER. */
export type SegmentWriter = (typeof SEGMENT_MAKERS)[number] | typeof SEGMENT_X264_ENCODER;

/** Who writes an export's segments, or null where no writer was measured: the chip's maker when the chip makes the file and SEGMENT_MAKERS
 *  names it, x264 when the processor makes it at SEGMENT_X264_ENCODER. */
export function segmentWriterOf(
  facts: Pick<SegmentFacts, "encoder" | "maker" | "encoderId">,
): SegmentWriter | null {
  if (facts.encoder === "chip") {
    const measured: readonly (ChipMaker | null)[] = SEGMENT_MAKERS;
    return measured.includes(facts.maker) ? (facts.maker as (typeof SEGMENT_MAKERS)[number]) : null;
  }
  return facts.encoder === "processor" && facts.encoderId === SEGMENT_X264_ENCODER
    ? SEGMENT_X264_ENCODER
    : null;
}

/** What a segment's picture is counted at, by writer: the most of its rows, with SEGMENT_COUNT_MARGIN over it.
 *
 *  AMD, measured: the chip's files with the app's own arguments on the lab's AMD PC on 20 Dec 2026 (30 s of the lab's bench footage at 30 and
 *  60 frames a second, at each quality the dialog offers), and the 0.31.0 export report's files on the same PC (its hours of 4K and HD, ten
 *  minutes of 4K at 60 and its short 4K edits). The rows measured at 60 frames a second count only an export above 30: they were measured on
 *  busy footage, and an export at 30 is counted by the rows measured at 30.
 *
 *  Busy 4K at 30 is the one kind counted short: the chip wrote 0.255, 0.112 and 0.053 bits a pixel for it at High, Medium and Low, against the
 *  0.172, 0.057 and 0.023 of the calm 4K the report's hour is made of (6.35 GB), and counting it in full would keep that hour from segments.
 *  Such an export, when its files fill the scratch, starts again in one piece (segmentsRestart.ts). So may any export whose footage the chip
 *  writes past its row and the quarter over it; none of the files measured did.
 *
 *  Not measured, and so not counted: NVIDIA and Intel. The 0.31.0 report carries what their chips wrote: NVIDIA (a T4, Medium only) 0.232 at
 *  HD, 0.172 at 4K and 0.162 at 4K at 60, and Intel the same bytes at every quality, 0.060 at HD and 0.023 at 4K; such a maker joins
 *  SEGMENT_MAKERS with rows of its own (art-daddy/backlog#603).
 *
 *  x264, measured: the processor's x264 with a segment's own command (render.ts, for a part with ExportOptions `segmentPart`: libx264 at the
 *  dialog's CRF, its default preset, on the final's four threads) on the lab's PC on 23 Dec 2026, on 20 s of the same bench footage (60 s of
 *  busy HD at Medium), at the pictures its segments are drawn for (SEGMENT_X264_MAX_PIXELS): busy HD, the busy vertical and busy 720p at 30,
 *  and street footage at HD and the busy 4K drawn at HD and at 720p at 60, at each quality the dialog offers; still and street footage at 30
 *  at Medium, where they wrote fewer bits than busy HD; and the lab's 10-minute vertical edit and hour of HD on 20 Dec 2026 (Medium: 0.0833
 *  and 0.0707 bits a pixel, art-daddy/backlog#606). Its rows at HD count a bigger picture at HD's bits a pixel: x264 never segments one
 *  (`segmentRefusal`). */
export const SEGMENT_PICTURE_BITS: Readonly<Record<SegmentWriter, readonly SegmentPictureRow[]>> = {
  amd: [
    // 720p at 30, busy.
    {
      pixels: 1280 * 720,
      fps: 30,
      above: 0,
      bits: { high: 0.53086, medium: 0.24731, low: 0.10983 },
    },
    // HD at 30: busy, still and street footage, the vertical edit and the report's hour.
    {
      pixels: 1920 * 1080,
      fps: 30,
      above: 0,
      bits: { high: 0.38681, medium: 0.17901, low: 0.0835 },
    },
    // HD at 60, street.
    {
      pixels: 1920 * 1080,
      fps: Infinity,
      above: 30,
      bits: { high: 0.20824, medium: 0.10284, low: 0.0468 },
    },
    // 4K at 30, calm: the talk footage, the report's hour and its short edit; not busy 4K at 30 (above).
    { pixels: Infinity, fps: 30, above: 0, bits: { high: 0.17209, medium: 0.05671, low: 0.02254 } },
    // 4K at 60, busy: the bench footage, the report's ten minutes and its short edit.
    {
      pixels: Infinity,
      fps: Infinity,
      above: 30,
      bits: { high: 0.2118, medium: 0.0976, low: 0.04136 },
    },
  ],
  "x264-crf-threads4": [
    // 720p at 30, busy.
    {
      pixels: 1280 * 720,
      fps: 30,
      above: 0,
      bits: { high: 0.21569, medium: 0.11244, low: 0.06074 },
    },
    // 720p at 60: the busy 4K drawn at 720p.
    {
      pixels: 1280 * 720,
      fps: Infinity,
      above: 30,
      bits: { high: 0.13099, medium: 0.06628, low: 0.03522 },
    },
    // HD at 30: busy, still and street footage, the busy vertical, and the lab's 10-minute vertical edit and hour of HD.
    { pixels: Infinity, fps: 30, above: 0, bits: { high: 0.1838, medium: 0.09771, low: 0.05308 } },
    // HD at 60: street, and the busy 4K drawn at HD.
    {
      pixels: Infinity,
      fps: Infinity,
      above: 30,
      bits: { high: 0.10761, medium: 0.05522, low: 0.03032 },
    },
  ],
};

/** How many segments the app process may encode at once: the job's `renderParallel` width (render.ts `prepareRenderSubmission`; the app process
 *  runs that many side by side, art-daddy/artdaddy#172). Each segment's clip decoders are budgeted on this share of the export's memory ceiling
 *  where the chip encodes (render.ts `segmentedPlan`, decoderBudget.ts), so that the segments running at once hold no more than one command
 *  may; where x264 encodes, the planner keeps the segments only where this many of them fit the memory free (render.ts `segmentsKept`). */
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
   *  `finalEncoderKind`, the one reading of it). The chip's file is segmented, and the processor's at SEGMENT_X264_ENCODER. */
  readonly encoder: FinalEncoderKind;
  /** The chip's maker, when the chip makes it. */
  readonly maker: ChipMaker | null;
  /** The id of the encoder the export runs and is remembered under (exportOptions.ts `finalEncoderPolicy`, the one reading of it). */
  readonly encoderId: ExportEncoder;
  /** The logical processors the PC reports (ExportOptions `processors`); 0 where it reports none. */
  readonly processors: number;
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
  /** The quality the export asked for (ExportOptions `quality`, Medium when it names none): its encoder's files are counted at it. */
  readonly quality: ExportQuality;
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
  | "processors"
  | "picture"
  | "maker"
  | "frame_rate"
  | "slideshow"
  | "scratch";

/** The bits a second a segment's picture is counted at: the most any of its writer's rows counts for this quality, picture and rate, with
 *  SEGMENT_COUNT_MARGIN over it (SEGMENT_PICTURE_BITS). Undefined when there is no number for it: no writer measured (segmentWriterOf), a
 *  quality without numbers, or no picture or rate. */
export function segmentBitsPerSecond(
  writer: SegmentWriter | null,
  quality: ExportQuality,
  pixels: number,
  fps: number,
): number | undefined {
  if (
    writer === null ||
    !Object.hasOwn(SEGMENT_PICTURE_BITS, writer) ||
    !(pixels > 0 && pixels < Infinity) ||
    !(fps > 0 && fps < Infinity)
  )
    return undefined;
  let most: number | undefined;
  for (const row of SEGMENT_PICTURE_BITS[writer]) {
    if (!(fps > row.above)) continue;
    const bits: unknown = Object.hasOwn(row.bits, quality) ? row.bits[quality] : undefined;
    if (typeof bits !== "number" || !(bits > 0)) return undefined;
    const counted =
      bits * SEGMENT_COUNT_MARGIN * Math.min(row.pixels, pixels) * Math.min(row.fps, fps);
    if (most === undefined || counted > most) most = counted;
  }
  return most;
}

/** The scratch an export's files are counted at until its joined file is delivered, in bytes: its picture twice (the segments and the joined
 *  file), every frame's and every sound packet's share of the files' indexes, and its sound twice (today's lossless mix, and the joined
 *  file's AAC at its most). Infinity when there is no number to count it by (segmentBitsPerSecond), no picture (a side that is not
 *  positive, so two negative sides are no picture either) or no length. */
export function segmentScratchBytes(
  facts: Pick<
    SegmentFacts,
    "encoder" | "maker" | "encoderId" | "quality" | "frames" | "fps" | "width" | "height" | "sound"
  >,
): number {
  if (!(facts.width > 0 && facts.height > 0)) return Infinity;
  const bitsPerSecond = segmentBitsPerSecond(
    segmentWriterOf(facts),
    facts.quality,
    facts.width * facts.height,
    facts.fps,
  );
  if (bitsPerSecond === undefined || !(facts.frames >= 0 && facts.frames < Infinity))
    return Infinity;
  const seconds = facts.frames / facts.fps;
  const picture =
    (SEGMENT_PICTURE_COPIES * bitsPerSecond * seconds) / 8 + facts.frames * SEGMENT_INDEX_BYTES;
  const sound = facts.sound
    ? seconds * (SOUND_BYTES_PER_SECOND + AAC_BYTES_PER_SECOND) +
      Math.ceil(seconds * AAC_PACKETS_PER_SECOND) * SEGMENT_INDEX_BYTES
    : 0;
  return Math.ceil(picture + sound);
}

/** The count 0.32.x held an export's segments and sound to (staging 495cc387): the picture once, at this many bits a delivered pixel whatever
 *  the quality, and the lossless sound, against SEGMENT_LEGACY_SCRATCH_BYTES. */
export const SEGMENT_LEGACY_BITS_PER_PIXEL = 0.3;
export const SEGMENT_LEGACY_SCRATCH_BYTES = 12_000_000_000;

/** The scratch an export is counted at by 0.32.x's count, in bytes: held beside the measured one (`segmentRefusal`) until the restart in one
 *  piece exports the version captured at Export and an export queued behind a segmented one cannot start with less room than its parts leave
 *  (review of art-daddy/artdaddy#257 round 1, F2 and F3). Infinity when there is no picture (a side that is not positive), no rate or no
 *  length to count. */
export function segmentLegacyScratchBytes(
  facts: Pick<SegmentFacts, "frames" | "fps" | "width" | "height" | "sound">,
): number {
  if (
    !(facts.width > 0 && facts.height > 0 && facts.fps > 0) ||
    !(facts.frames >= 0 && facts.frames < Infinity)
  )
    return Infinity;
  const picture = (facts.frames * facts.width * facts.height * SEGMENT_LEGACY_BITS_PER_PIXEL) / 8;
  const sound = facts.sound ? (facts.frames / facts.fps) * SOUND_BYTES_PER_SECOND : 0;
  return Math.ceil(picture + sound);
}

/** Why this export keeps today's path, or null when its streamed parts are each encoded by the final's encoder and joined by copying. Only a
 *  long export (over one part's STREAMED_PART_SECONDS) is segmented: the owner's choice was for long videos, one part has nothing to join, and
 *  fix 2 already draws a 4K picture the chip encodes in one pass; a shorter export the streamed engine draws in several parts for its many
 *  sources keeps today's frames. The processor segments only at SEGMENT_X264_ENCODER, on a PC of SEGMENT_X264_MIN_PROCESSORS logical
 *  processors or more, up to SEGMENT_X264_MAX_PIXELS: there x264 is the export's slowest stage, and two segments at once each run it on four
 *  threads where today's final runs one; elsewhere it was not measured, or the PC has no threads to spare (art-daddy/backlog#606). A
 *  frame-rate change is left alone, because each segment would change its rate from its own start; so is a project whose own rate is not
 *  whole (29.97, 59.94, 23.976), which the render counts at another rate than the one it states (`canvasFps` against `fps`); and so is a
 *  slideshow, a project below SEGMENT_MIN_FPS frames a second (read as the project states it, which by then is the render's rate and the
 *  delivered one). Its files must fit the scratch by the measured count (segmentScratchBytes) and, for now, by 0.32.x's count too
 *  (segmentLegacyScratchBytes): either refusal is `scratch`. This rule is the one door: the planner draws segments only where it gives null,
 *  and the Export dialog reads it too. */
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
  if (facts.encoder !== "chip") {
    if (facts.encoder !== "processor" || facts.encoderId !== SEGMENT_X264_ENCODER)
      return "processor";
    if (!(facts.processors >= SEGMENT_X264_MIN_PROCESSORS)) return "processors";
    if (!(facts.width * facts.height <= SEGMENT_X264_MAX_PIXELS)) return "picture";
  } else {
    const measured: readonly (ChipMaker | null)[] = SEGMENT_MAKERS;
    if (!measured.includes(facts.maker)) return "maker";
  }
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
  const legacy = segmentLegacyScratchBytes(facts);
  if (!(Number.isFinite(legacy) && legacy <= SEGMENT_LEGACY_SCRATCH_BYTES)) return "scratch";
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
