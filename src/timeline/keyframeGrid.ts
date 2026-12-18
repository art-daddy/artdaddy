// The key frames of a segmented export (exportSegments.ts, art-daddy/backlog#831): every key frame of the one-piece file is a key frame of the
// segments joined, so a cut that starts on the one-piece file's key frame starts on one in the joined file too. Pure: it reads the commands
// render.ts builds and returns the arguments a segment's encode takes; it builds, reads and runs nothing else.
//
// The one-piece file's key frames are its encoder's own grid: the chip makes a key frame (an IDR picture) every `interval` frames from the
// file's first frame, whatever the frame rate. A segment is an encode of its own, so it starts on a key frame of its own and, left alone,
// counts its grid again from there (0.32.0: every one-piece key frame that fell inside a segment's grid was missing from the joined file). So
// each segment forces an IDR picture on every frame of the one-piece grid it holds, counted from the export's first frame. The chip counts
// its interval again from a forced IDR, so from a segment's first grid frame on, its key frames are the one-piece file's, and only the frames
// from a join to the next grid frame are encoded differently.
//
// The grid is known only for the encoders and usages measured below; for any other command, or one that sets or moves key frames itself, it
// is unknown and the export is not drawn in segments (render.ts `segmentedChipPlan`).
//
// AMD (`h264_amf`): AMD's documentation gives the transcoding usage an IDR period of 240 frames, and ffmpeg sets that period only from `-g`,
// which no export command passes. Measured with the shipped ffmpeg on an AMD laptop's chip (18 Dec 2026): an IDR every 240 frames at 4, 24,
// 25, 30, 50, 60 and 120 frames a second and in a 1080 by 1920 picture; a part from frame 100 that forces `expr:eq(mod(n+100,240),0)` with
// `-forced_idr 1` has its key frames exactly at 0, 140, 380, 620 and 860 (at 4, 30 and 60 frames a second), and from its frame 140 on every
// decoded frame is the one-piece encode's; without `-forced_idr` the forced pictures are I pictures that are not key frames and the grid
// stays the segment's own. Residual: AMD's documentation asks for an IDR period of 0 when pictures are forced, and the chip honoured the
// force without it; a driver that ignored the force would give a segment its own grid again (0.32.0's key frames), never fewer. An IDR
// period of 0 is not passed because on such a driver a segment would have no key frame but its first.

/** What one encoder's grid is: the interval each usage gives it, and the options that make a forced picture a key frame (an IDR). */
interface GridRule {
  readonly byUsage: ReadonlyMap<string, number>;
  readonly idr: readonly string[];
}

/** The encoders whose grid is known, by the name a command gives them after `-c:v`. */
const GRIDS: ReadonlyMap<string, GridRule> = new Map([
  ["h264_amf", { byUsage: new Map([["transcoding", 240]]), idr: ["-forced_idr", "1"] }],
]);

/** The options that set or move an encoder's key frames: ffmpeg's own, x264's, and AMF's pre-analysis and intra refresh. */
const SETS_KEYFRAMES =
  /^-(?:g|keyint_min|sc_threshold|force_key_frames|forced_idr|forced-idr|intra_refresh_mb|preanalysis|pa_[a-z_]+)(?::|$)/;

/** A video codec named any way but `-c:v`, which the grid would not read. */
const OTHER_VIDEO_CODEC = /^-(?:c|codec|vcodec|codec:v(?::.*)?|c:v:.*)$/;

/** The grid of an encode: its encoder, the interval of its usage and the options that force an IDR, read from the options after its last
 *  input (the options of its one output). Null when it names no encoder whose grid is known, a usage that was not measured, a video codec
 *  another way, or an option that sets or moves key frames. */
function gridOf(
  args: readonly string[],
): { codec: string; interval: number; idr: readonly string[] } | null {
  const input = args.lastIndexOf("-i");
  if (input < 0) return null;
  const options = args.slice(input + 2);
  let codec: string | undefined;
  let usage: string | undefined;
  for (const [at, option] of options.entries()) {
    if (SETS_KEYFRAMES.test(option) || OTHER_VIDEO_CODEC.test(option)) return null;
    if (option === "-c:v") codec = options[at + 1];
    if (option === "-usage") usage = options[at + 1];
  }
  const rule = codec === undefined ? undefined : GRIDS.get(codec);
  const interval = usage === undefined ? undefined : rule?.byUsage.get(usage);
  if (codec === undefined || rule === undefined || interval === undefined) return null;
  return { codec, interval, idr: rule.idr };
}

/** The options a segment's encode takes so its key frames fall on the one-piece file's grid: an IDR forced on every frame whose place in the
 *  export (`first`, the segment's first frame, plus the frame's own place in the segment) is a multiple of the grid's interval. Null when the
 *  grid of either command is unknown or the two differ (the export then keeps its one-piece plan). */
export function segmentKeyframeArgs(
  onePiece: readonly string[],
  segment: readonly string[],
  first: number,
): string[] | null {
  if (!Number.isSafeInteger(first) || first < 0) return null;
  const whole = gridOf(onePiece);
  const part = gridOf(segment);
  if (!whole || !part || whole.codec !== part.codec || whole.interval !== part.interval)
    return null;
  const { interval } = whole;
  return ["-force_key_frames", `expr:eq(mod(n+${first % interval},${interval}),0)`, ...whole.idr];
}
