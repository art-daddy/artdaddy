// The decoder threads an export's command may use, as a budget in bytes (art-daddy/backlog#474, fix 3). Pure: nothing here reads the PC or a file.
//
// ffmpeg opens every input of a command at the start and decodes each on its own pool of frame threads, and a frame thread holds the frame it is
// decoding and its share of the frames waiting for the graph. Today a command shares a fixed count of threads between its inputs
// (exportOptions.ts `decoderThreads`: 24 on the one-pass engine, one each on the streamed one), which bounds the memory but holds a project of many
// clips to one thread a clip: its 14 clip decoders set the time of a 2-minute 1080p edit (44.9 s against 19.7 s with ffmpeg's own threads,
// identical frames), and 16 layers took 98 s for 30 s of 1080p (art-daddy/backlog#220).
//
// The budget gives a command as many threads as fit in a share of what the export may use: video inputs x threads x the source's decoded frame x
// the frames a thread holds stays inside DECODER_SHARE of the plan's ceiling (exportPlan.ts `ceilingBytes` of the memory free when the export was
// planned). A PC with room gives every clip many threads; a small one fewer; the rungs cap it further (exportPlan.ts `RUNG_THREAD_CAPS`); and it
// never gives fewer threads than today's rule. A thread count changes how a frame is decoded, never what it is.
//
// Where it applies (render.ts `buildSingleRenderCommand`): only a one-pass command the graphics chip encodes, where the clips' decoders set the
// pace, and the segments of a long export (exportSegments.ts), each budgeted on its share of the ceiling (`SEGMENTS_AT_ONCE` may run at once):
// no final paces a segment either, and one segment of a 10-minute vertical edit on the chip took 40.0 s on one thread a clip against 19.6 s on
// four, every packet the chip made the same (E-THREADS, 10 Dec 2026). Measured in the app, same-window pairs on this PC (8 Dec 2026): that
// 2-minute edit on the chip took 44 to 64 s against 84 to 108 s. Where
// x264 encodes, it is the slowest stage and takes every processor it can, and in a streamed export the final paces its parts: there the same
// threads took processor time from them, so the edit on x264 took 110 to 137 s against 101 to 111 s and a 10-minute vertical edit streamed on the
// chip 619 to 755 s against 506 to 568 s. Those commands keep today's counts.
//
// FRAMES_PER_THREAD is measured (8 Dec 2026, the shipped ffmpeg, a streamed part's own command with its clips on 1 to 8 threads and ffmpeg's own,
// the peak working set of the process): what the part held beyond today's command, plus about two frames a clip for its one thread today, came to
// 6.1 to 6.9 frames a clip at two threads, 8.6 to 10.3 at three, 11.0 to 11.8 at four, 18.1 to 21.2 at eight and 34.5 to 38.1 at ffmpeg's own
// sixteen, over three 4K cuts, fourteen 1080p cuts and a grid of sixteen 4K layers (with the graph on ffmpeg's threads; that alone added 30 to
// 140 MiB). Per thread that is 3.1 to 3.5 at two threads, 2.9 to 3.4 at three and 2.2 to 3.0 from four on (each clip's first extra thread costs
// most), so 4 errs high on every reading.

/** The share of the plan's ceiling a command's video decoders may hold together; the rest is the graph's, the encoder's and the intermediate's. */
export const DECODER_SHARE = 0.25;
/** Decoded frames one frame thread is counted at, erring high on every reading (see the header). */
export const FRAMES_PER_THREAD = 4;
/** The most frame threads ffmpeg gives a decoder of its own accord (libavcodec `MAX_AUTO_THREADS`): a budget at or above it leaves the count to ffmpeg,
 *  which also never gives more than one thread a processor and one. */
export const FFMPEG_AUTO_THREADS = 16;
/** The decoded frame of a source whose size or pixel format could not be read: a 3840 x 2160 picture at 10 bits (3 bytes a pixel), as large as
 *  the sources a phone records by default. */
export const UNKNOWN_FRAME_BYTES = 3840 * 2160 * 3;

/** What a probe said about a source's video, as it is kept on the render's copy of a clip (render.ts `loadForRender`). */
export interface DecodedFrameFacts {
  /** The coded picture's width and height in pixels. */
  readonly width: number;
  readonly height: number;
  /** ffmpeg's name of the decoded pixel format, or null when the probe did not say. */
  readonly pixFmt: string | null;
  /** ffprobe's names of the stream's colour range, matrix, primaries, transfer and chroma siting, each absent when the probe did not say: what
   *  a segmented export reads to know its clips are drawn alike (render.ts `drawsAlike`). */
  readonly range?: string;
  readonly space?: string;
  readonly primaries?: string;
  readonly transfer?: string;
  readonly chroma?: string;
  /** The display matrix's rotation in degrees, absent without one: ffmpeg then turns the frames with filters sized at the first frame. */
  readonly rotation?: number;
}

/** The colour facts {@link DecodedFrameFacts} may carry. */
const COLOUR_FACTS = ["range", "space", "primaries", "transfer", "chroma"] as const;

const isSide = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value > 0 && value <= 65536;

/** Bytes one pixel of a decoded frame takes in an ffmpeg pixel format, or null for a name this does not know. Planar formats count their samples
 *  (4:2:0 one and a half a pixel, 4:2:2 two, 4:4:4 three, an alpha plane one more), at two bytes a sample above 8 bits. */
export function bytesPerPixel(pixFmt: string | null | undefined): number | null {
  if (typeof pixFmt !== "string" || !pixFmt) return null;
  const name = pixFmt.toLowerCase();
  const deep = /f32(?:le|be)$/.test(name)
    ? 4
    : /(?:9|10|12|14|16)(?:le|be)$|f16(?:le|be)$/.test(name)
      ? 2
      : 1;
  if (/^(?:rgb|bgr)a64/.test(name)) return 8;
  if (/^(?:rgb|bgr)48/.test(name)) return 6;
  if (/^(?:rgba|bgra|argb|abgr|0rgb|rgb0|0bgr|bgr0)$/.test(name)) return 4;
  if (/^(?:rgb|bgr)24$/.test(name)) return 3;
  if (/^gbrap/.test(name)) return 4 * deep;
  if (/^gbrp/.test(name)) return 3 * deep;
  if (/^yuva420p/.test(name)) return 2.5 * deep;
  if (/^yuva422p/.test(name)) return 3 * deep;
  if (/^yuva444p/.test(name)) return 4 * deep;
  if (/^yuvj?420p/.test(name) || /^nv(?:12|21)$/.test(name)) return 1.5 * deep;
  if (/^p01[026]/.test(name)) return 3;
  if (/^yuvj?422p/.test(name) || /^nv16$/.test(name)) return 2 * deep;
  if (/^yuvj?444p/.test(name)) return 3 * deep;
  if (/^ya(?:8|16)/.test(name)) return 2 * deep;
  if (/^gray/.test(name)) return deep;
  return null;
}

/** The bytes of one decoded frame of a source: its picture at its pixel format, a format this does not know taken at 3 bytes a pixel (10-bit
 *  4:2:0); a source whose size is unknown is {@link UNKNOWN_FRAME_BYTES}. Never below one byte a pixel. */
export function decodedFrameBytes(facts: DecodedFrameFacts | null | undefined): number {
  if (!facts || !isSide(facts.width) || !isSide(facts.height)) return UNKNOWN_FRAME_BYTES;
  return Math.ceil(facts.width * facts.height * (bytesPerPixel(facts.pixFmt) ?? 3));
}

/** The facts a probe of a source gave, or null when they are not usable (the render's copy of a clip carries them as `decoded_frame`). */
export function frameFactsOf(value: unknown): DecodedFrameFacts | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  const { width, height, pixFmt } = record;
  if (!isSide(width) || !isSide(height)) return null;
  const colour: Record<string, string> = {};
  for (const key of COLOUR_FACTS) {
    const said = record[key];
    if (typeof said === "string" && said) colour[key] = said;
  }
  const { rotation } = record;
  return {
    width,
    height,
    pixFmt: typeof pixFmt === "string" && pixFmt ? pixFmt : null,
    ...colour,
    ...(typeof rotation === "number" && Number.isFinite(rotation) ? { rotation } : {}),
  };
}

/** The frame threads each video input of one command may have so that together they hold at most {@link DECODER_SHARE} of `ceilingBytes`:
 *  null when every input may take ffmpeg's own count ({@link FFMPEG_AUTO_THREADS} fit), else at least one. `frames` is each video input's decoded
 *  frame in bytes. No input: null. A ceiling that is not a number above 0 gives one thread. */
export function budgetThreads(frames: readonly number[], ceilingBytes: number): number | null {
  if (frames.length === 0) return null;
  if (!Number.isFinite(ceilingBytes) || ceilingBytes <= 0) return 1;
  const perThread = frames.reduce(
    (total, bytes) =>
      total +
      (Number.isFinite(bytes) && bytes > 0 ? bytes : UNKNOWN_FRAME_BYTES) * FRAMES_PER_THREAD,
    0,
  );
  const threads = Math.floor((ceilingBytes * DECODER_SHARE) / perThread);
  if (threads >= FFMPEG_AUTO_THREADS) return null;
  return Math.max(1, threads);
}

/** Today's thread count for a command's video inputs (exportOptions.ts `decoderThreads`: null is ffmpeg's own) raised to the budget where the budget
 *  allows more, and never lowered: a command with no ceiling, or whose budget is below today's count, keeps today's. */
export function withinBudget(
  today: number | null,
  frames: readonly number[],
  ceilingBytes: number | undefined,
): number | null {
  if (ceilingBytes === undefined || today === null) return today;
  const budget = budgetThreads(frames, ceilingBytes);
  return budget === null ? null : Math.max(today, budget);
}
