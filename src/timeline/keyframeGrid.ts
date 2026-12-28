// The key frames of a segmented export (exportSegments.ts, art-daddy/backlog#831): every key frame of the one-piece file is a key frame of the
// segments joined, so a cut that starts on the one-piece file's key frame starts on one in the joined file too. Pure: it reads the commands
// render.ts builds and returns the arguments a segment's encode takes; it builds, reads and runs nothing else.
//
// The one-piece file's key frames are its encoder's own grid: the chip makes a key frame (an IDR picture) every `interval` frames from the
// file's first frame, whatever the frame rate. A segment is an encode of its own, so it starts on a key frame of its own and, left alone,
// counts its grid again from there (0.32.0: every one-piece key frame that fell inside a segment's grid was missing from the joined file). So
// each segment forces an IDR picture on every frame of the one-piece grid it holds, counted from the export's first frame. The chip counts
// its interval again from a forced IDR, so from a segment's first grid frame on, its key frames are the one-piece file's. And where every clip
// the export draws is read alike, the planner cuts the segments on the grid (`keyframeInterval`, render.ts `segmentedOnTheSameBudget`): each
// segment then starts on a frame of the grid, where the one-piece encode starts a new group of pictures too, so from its first frame on its
// pictures are the one-piece file's, where a join off the grid left the frames from the join to the next grid frame encoded differently.
// Elsewhere the segments keep today's parts (a part drawn over other clips than today's may draw a clip in other colours, review of
// art-daddy/artdaddy#236 round 2), their key frames still forced onto the grid.
//
// The grid is known only for the encoders and usages measured below; for any other command, or one that sets or moves key frames itself, it
// is unknown and the chip's export is not drawn in segments (render.ts `segmentedPlan`). The processor's x264 has none either: its segments
// keep x264's own key frames at today's parts (render.ts `segmentedOnTheSameBudget`, art-daddy/backlog#606).
//
// AMD (`h264_amf`): AMD's documentation gives the transcoding usage an IDR period of 240 frames, and ffmpeg sets that period only from `-g`,
// which no export command passes. Measured with the shipped ffmpeg on an AMD laptop's chip (18 Dec 2026): an IDR every 240 frames at 4, 24,
// 25, 30, 50, 60 and 120 frames a second and in a 1080 by 1920 picture; a part from frame 100 that forces `expr:eq(mod(n+100,240),0)` with
// `-forced_idr 1` has its key frames exactly at 0, 140, 380, 620 and 860 (at 4, 30 and 60 frames a second), and from its frame 140 on every
// decoded frame is the one-piece encode's; without `-forced_idr` the forced pictures are I pictures that are not key frames and the grid
// stays the segment's own. Residual: AMD's documentation asks for an IDR period of 0 when pictures are forced, and the chip honoured the
// force without it; a driver that ignored the force would give a segment its own grid again (0.32.0's key frames), never fewer. An IDR
// period of 0 is not passed because on such a driver a segment would have no key frame but its first.
//
// NVIDIA (`h264_nvenc`) and Intel (`h264_qsv`): not measured, so their interval is null and their exports are not drawn in segments
// (art-daddy/backlog#603). No export command passes `-g` to either, so the interval is the encoder's or its driver's own; `npm run kit:segments`
// (scripts/qa/segmentKit.ts) reads it from the one-piece files the PC's chip makes. What a row holds already is each encoder's own option for
// making a forced picture an IDR, which the two spell differently.

/** What one encoder's grid is: how many frames its key frames are apart (null: not measured, so not known), the usage it was measured in, as
 *  the command names it (null: this encoder's commands name none), and the options that make a forced picture a key frame (an IDR). */
interface GridRule {
  readonly interval: number | null;
  readonly usage: string | null;
  readonly idr: readonly string[];
}

/** The encoders with a rule, by the name a command gives them after `-c:v`. The app only reads it, here: an interval is filled in from outside
 *  by nothing but `test/asIfMeasured.ts`, in the process of a test or of the measuring kit. */
export const KEYFRAME_GRIDS: ReadonlyMap<string, GridRule> = new Map<string, GridRule>([
  ["h264_amf", { interval: 240, usage: "transcoding", idr: ["-forced_idr", "1"] }],
  ["h264_nvenc", { interval: null, usage: null, idr: ["-forced-idr", "1"] }],
  ["h264_qsv", { interval: null, usage: null, idr: ["-forced_idr", "1"] }],
]);

/** The options that set or move an encoder's key frames, by name: ffmpeg's own, x264's, and AMF's pre-analysis (whose scene detection makes
 *  IDRs), intra refresh and frame skipping; then those of NVENC and Quick Sync (look-ahead places I pictures at scene cuts). */
const SETS_KEYFRAMES = [
  /^(?:g|keyint_min|sc_threshold|force_key_frames|forced_idr|forced-idr|intra_refresh_mb|preanalysis|pa_[a-z_]+|frame_skipping)$/,
  /^(?:no-scenecut|rc-lookahead|intra-refresh|single-slice-intra-refresh|strict_gop|idr_interval|adaptive_i|look_ahead(?:_depth)?|int_ref_[a-z_]+)$/,
];

/** The names ffmpeg takes a codec under. */
const CODEC = /^(?:c|codec|vcodec)$/;

/** An option as ffmpeg reads one, `-[/]name[:stream]` (a `/` reads its value from a file), or null for a value. */
function optionOf(arg: string): { name: string; stream: string | null; file: boolean } | null {
  const match = /^-(\/?)([A-Za-z][\w-]*)(?::(.*))?$/.exec(arg);
  return match ? { name: match[2], stream: match[3] ?? null, file: match[1] === "/" } : null;
}

/** The grid of an encode: its encoder, the interval of its usage and the options that force an IDR, read from the options of its one output:
 *  those after its last input, or all of them when it has no input (a part ffmpeg draws from its graph alone, a black gap with no watermark:
 *  ffmpeg reads each option of such a command as its output's or as a global one). Null when it names no encoder whose grid is known or a
 *  usage that was not measured, when it names either other than once and exactly as render.ts writes them (`-c:v`, `-usage`: a stream
 *  (`-usage:v`, `-codec:0`, `-c:v:0`), another name (`-vcodec`, `-c`) or a value read from a file could set them another way), or when it
 *  has an option that sets or moves key frames, for any stream. */
function gridOf(
  args: readonly string[],
): { codec: string; interval: number; idr: readonly string[] } | null {
  const input = args.lastIndexOf("-i");
  const options = input < 0 ? args : args.slice(input + 2);
  let codec: string | undefined;
  let usage: string | undefined;
  for (const [at, arg] of options.entries()) {
    const option = optionOf(arg);
    if (option === null) continue;
    const { name, stream, file } = option;
    if (SETS_KEYFRAMES.some((names) => names.test(name))) return null;
    if (CODEC.test(name)) {
      // The sound's codec, as render.ts names it.
      if (name === "c" && stream === "a" && !file) continue;
      if (name !== "c" || stream !== "v" || file || codec !== undefined) return null;
      codec = options[at + 1];
    } else if (name === "usage") {
      if (stream !== null || file || usage !== undefined) return null;
      usage = options[at + 1];
    }
  }
  const rule = codec === undefined ? undefined : KEYFRAME_GRIDS.get(codec);
  if (codec === undefined || !rule || rule.interval === null || (usage ?? null) !== rule.usage)
    return null;
  return { codec, interval: rule.interval, idr: rule.idr };
}

/** The interval of an encode's key frame grid (`gridOf`), or null when it is not known: where a segmented export may join its segments
 *  (render.ts `segmentedOnTheSameBudget`). */
export function keyframeInterval(args: readonly string[]): number | null {
  return gridOf(args)?.interval ?? null;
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
