// The decoder threads an export's command may use, as a budget in bytes (art-daddy/backlog#474, fix 3). Pure: nothing here reads the PC or a file.
//
// ffmpeg opens every input of a command at the start and decodes each on its own pool of frame threads, and a frame thread holds the frame it is
// decoding and its share of the frames waiting for the graph: measured on this exporter's own commands, each extra thread held 2.0 to 2.3 decoded
// frames of its source (21 clips of 1080p: 3.2 GiB with ffmpeg's own threads against 1.4 GiB with one each; a 2-minute 1080p edit of 14 clips
// 0.77 against 2.2 GB; three 4K clips 1.0 against 2.2 GB; a 10-minute vertical edit's producers 0.77 against 2.1 GB). Today a command shares a fixed
// count of threads between its inputs (exportOptions.ts `decoderThreads`: 24 on the one-pass engine, one each on the streamed one), which bounds the
// memory but holds a project of many clips to one thread a clip: its 14 clip decoders set the time of the 2-minute edit (44.9 s against 19.7 s with
// ffmpeg's own threads, identical frames), and 16 layers took 98 s for 30 s of 1080p.
//
// The budget gives a command as many threads as fit in a share of what the export may use: video inputs x threads x the source's decoded frame x
// the frames a thread holds stays inside DECODER_SHARE of the plan's ceiling (exportPlan.ts `ceilingBytes` of the memory free when the export was
// planned). A PC with room gives every clip ffmpeg's own count; a small one fewer; the rungs cap it further (exportPlan.ts `RUNG_THREAD_CAPS`); and
// it never gives fewer threads than today's rule, so no export gets slower or leaner than it was. A thread count changes how a frame is decoded,
// never what it is.

/** The share of the plan's ceiling a command's video decoders may hold together; the rest is the graph's, the encoder's and the intermediate's. */
export const DECODER_SHARE = 0.25;
/** Decoded frames one frame thread holds, erring high on the 2.0 to 2.3 measured (see the header). */
export const FRAMES_PER_THREAD = 2.5;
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
}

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
  const { width, height, pixFmt } = value as Record<string, unknown>;
  if (!isSide(width) || !isSide(height)) return null;
  return { width, height, pixFmt: typeof pixFmt === "string" && pixFmt ? pixFmt : null };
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
