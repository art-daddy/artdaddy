// Client-side media tools (run on the desktop via the Tauri shell + fs plugins).
// Ported from src/akaru/v4/tools/mechanical.py to match the server contracts.
import { stderrExcerpt, stderrTail, type CommandRunner } from "./command";
import type { ClientToolContext } from "./context";
import { fillArgs, restorePlaceholders } from "./ffmpegArgs";
import { AAC_SAMPLE_RATE, replacedRates } from "./ffmpegPolicy";
import { shortHash } from "./hash";
import { stillPicture } from "../media/stillPicture";
import { isSinglePicture, SINGLE_PICTURE } from "../media/pictureLength";
import { dropOwnedOutput, prepareOwnedOutput, registerOwnedOutput } from "./import";
import { unresolvedReadReply, unresolvedRefError } from "./refState";
import type { ClientToolRegistry } from "./registry";
import { kindOf } from "../media/formats";

type Result = Record<string, unknown>;

/** Media kind from an output filename's extension, or null for a non-media file. */
const mediaKindOf = kindOf;

/** "30/1" -> 30, "30000/1001" -> 29.97, else null (mirrors _parse_fraction). */
export function parseFraction(s: unknown): number | null {
  if (typeof s !== "string" || !s.includes("/")) return null;
  const [a, b] = s.split("/");
  const n = Number(a);
  const d = Number(b);
  if (!d || Number.isNaN(n) || Number.isNaN(d)) return null;
  return n / d;
}

interface FfStream {
  codec_type?: string;
  width?: number;
  height?: number;
  r_frame_rate?: string;
  avg_frame_rate?: string;
  codec_name?: string;
  codec_tag_string?: string;
  duration?: string;
  profile?: string;
  pix_fmt?: string;
  field_order?: string;
  color_range?: string;
  color_transfer?: string;
  color_primaries?: string;
  sample_aspect_ratio?: string;
  display_aspect_ratio?: string;
  nb_frames?: string;
  sample_rate?: string;
  channels?: number;
  channel_layout?: string;
  side_data_list?: Array<Record<string, unknown>>;
  tags?: Record<string, unknown>;
}
interface FfProbe {
  format?: { format_name?: string; duration?: string; size?: string };
  streams?: FfStream[];
}

export function numOrNull(v: unknown): number | null {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isNaN(n) ? null : n;
}

/** Does a display rotation swap width and height? Only a quarter turn does; 180 is still the same
 *  shape. The one rule for every source of a rotation (stream matrix, rotate tag, frame matrix). */
export function quarterTurn(rotation: number | null): boolean {
  return rotation !== null && Math.abs(Math.round(rotation)) % 180 === 90;
}

/** What a caller of the probe may ask for beyond the tools' contract. */
export interface ProbeOptions {
  /** Add ffprobe's `profile`, `field_order`, `color_range`, `color_transfer`, `color_primaries` and the sample entry's
   *  tag (`codec_tag`, from codec_tag_string) to `video`: the facts the preview's decode approval reads
   *  (preview/decodeKinds.ts); and the picture's own length (`duration_s`), which the file's can exceed by its sound
   *  (preview/lighterMaker.ts). Off for the tools, whose returns the tool catalog documents. */
  decodeFacts?: boolean;
  /** Stops both of the probe's processes, the stream's and a still's first frame (`turnByFrame`), when it aborts: an
   *  export's read of its sources gives this its deadline and its Cancel. */
  signal?: AbortSignal;
}

/** Parse ffprobe JSON into the trimmed contract (mirrors _probe_media_path). */
export function parseProbe(path: string, raw: string, options: ProbeOptions = {}): Result {
  let data: FfProbe;
  try {
    data = JSON.parse(raw) as FfProbe;
  } catch (e) {
    return { ok: false, error: `ffprobe JSON parse failed: ${String(e)}` };
  }
  // A corrupted/garbage ffprobe payload can parse to a non-object, carry a
  // non-array `streams`, or hold non-object stream/side-data entries; treat all
  // of that as "no usable metadata" instead of crashing.
  const d = (data !== null && typeof data === "object" ? data : {}) as FfProbe;
  const isObj = (s: unknown): s is Record<string, unknown> => s !== null && typeof s === "object";
  const fmt = d.format ?? {};
  const streams = Array.isArray(d.streams) ? d.streams : [];
  const v = streams.find((s) => isObj(s) && s.codec_type === "video");
  const a = streams.find((s) => isObj(s) && s.codec_type === "audio");

  let video: Result | null = null;
  if (v) {
    let rotation: number | null = null;
    const sideList = Array.isArray(v.side_data_list) ? v.side_data_list : [];
    for (const sd of sideList) {
      if (isObj(sd) && "rotation" in sd) {
        rotation = numOrNull(sd.rotation);
        break;
      }
    }
    if (rotation === null) rotation = numOrNull((v.tags ?? {}).rotate);
    // DISPLAY dimensions, not coded ones. A phone shoots portrait by recording a 1920x1080
    // frame plus a 90° display matrix, and everything that shows the clip honours it: ffmpeg
    // auto-rotates (nothing here passes -noautorotate), a <video> does, and the preview, which
    // decodes the file itself, turns it by the same matrix (preview/orientation.ts; it did not
    // until UJ-015). Reporting 1920x1080 told the model the clip was landscape, so on a 9:16
    // canvas it "corrected" a video that was already upright and the export came out on its side.
    const turned = quarterTurn(rotation);
    const cw = numOrNull(v.width);
    const ch = numOrNull(v.height);
    video = {
      width: (turned ? ch : cw) ?? null,
      height: (turned ? cw : ch) ?? null,
      fps: parseFraction(v.r_frame_rate),
      avg_fps: parseFraction(v.avg_frame_rate),
      codec: v.codec_name ?? null,
      pix_fmt: v.pix_fmt ?? null,
      sample_aspect_ratio: v.sample_aspect_ratio ?? null,
      display_aspect_ratio: v.display_aspect_ratio ?? null,
      rotation,
      nb_frames: v.nb_frames ?? null,
      ...(options.decodeFacts
        ? {
            profile: v.profile ?? null,
            field_order: v.field_order ?? null,
            color_range: v.color_range ?? null,
            color_transfer: v.color_transfer ?? null,
            color_primaries: v.color_primaries ?? null,
            codec_tag: v.codec_tag_string ?? null,
            duration_s: numOrNull(v.duration),
          }
        : {}),
    };
  }
  let audio: Result | null = null;
  if (a) {
    audio = {
      codec: a.codec_name ?? null,
      sample_rate: a.sample_rate ?? null,
      channels: a.channels ?? null,
      channel_layout: a.channel_layout ?? null,
    };
  }
  return {
    ok: true,
    path,
    // A single picture has no length of its own, whatever ffprobe says (media/pictureLength.ts).
    duration_s: isSinglePicture(path, fmt.format_name, streams) ? null : numOrNull(fmt.duration),
    format: fmt.format_name ?? null,
    size_bytes: numOrNull(fmt.size),
    n_streams: streams.length,
    has_audio: a !== undefined,
    video,
    audio,
  };
}

export async function probePath(
  runner: CommandRunner,
  path: string,
  options: ProbeOptions = {},
): Promise<Result> {
  const r = await runner.run(
    "ffprobe",
    ["-v", "error", "-print_format", "json", "-show_format", "-show_streams", path],
    options.signal,
  );
  if (r.code !== 0 || !r.stdout.trim()) {
    return { ok: false, error: stderrExcerpt(r.stderr || "ffprobe produced no output") };
  }
  const res = parseProbe(path, r.stdout, options);
  // Never expose the absolute system path in probe results (model sees refs only).
  if (res.ok) delete (res as Record<string, unknown>).path;
  if (res.ok) await turnByFrame(runner, path, res, options.signal);
  return res;
}

/** A still turned by its EXIF orientation is decoded UPRIGHT everywhere (ffmpeg and the WebView
 *  alike), but ffprobe's STREAM keeps the stored size: the orientation reaches only the decoded
 *  FRAME, as a display matrix. A portrait phone JPEG was therefore reported landscape, and the
 *  frame inspect_media showed the model was squashed into that shape. Measured on the shipped
 *  ffprobe for all 8 orientations (JPEG and PNG eXIf): stream 640x320, frame rotation -90/90 for
 *  5-8, and ffmpeg decodes 320x640. So a single-picture file whose stream carries no turn of its
 *  own is asked about its first frame, and parseProbe's rule is applied to what it says. A frame
 *  probe that fails or says nothing leaves the stored size: no worse than before. `signal` stops it,
 *  and a probe already stopped does not start it. */
async function turnByFrame(
  runner: CommandRunner,
  path: string,
  res: Result,
  signal?: AbortSignal,
): Promise<void> {
  const video = res.video as Result | null;
  if (!video || video.rotation !== null || !SINGLE_PICTURE.test(String(res.format ?? ""))) return;
  if (signal?.aborted) return;
  const r = await runner.run(
    "ffprobe",
    [
      "-v",
      "error",
      "-select_streams",
      "v:0",
      "-read_intervals",
      "%+#1",
      "-show_entries",
      "frame_side_data=rotation",
      "-of",
      "json",
      path,
    ],
    signal,
  );
  if (r.code !== 0) return;
  let rotation: number | null = null;
  try {
    const frames = (JSON.parse(r.stdout) as { frames?: unknown }).frames;
    const side = Array.isArray(frames)
      ? (frames[0] as { side_data_list?: unknown })?.side_data_list
      : null;
    for (const sd of Array.isArray(side) ? side : [])
      if (sd && typeof sd === "object" && "rotation" in sd) {
        rotation = numOrNull((sd as { rotation: unknown }).rotation);
        break;
      }
  } catch {
    return;
  }
  if (rotation === null) return;
  video.rotation = rotation;
  if (quarterTurn(rotation)) [video.width, video.height] = [video.height, video.width];
}

export async function probeMediaTool(
  args: Record<string, unknown>,
  ctx: ClientToolContext | null,
): Promise<Result> {
  if (!ctx) return { ok: false, error: "client tool runtime not ready" };
  const mediaRef = String(args.media_ref ?? "").trim();
  const path = await ctx.store.resolveMediaRef(mediaRef);
  if (!path) {
    return unresolvedReadReply(
      ctx,
      mediaRef,
      `media not found: ${mediaRef}. Pass a library asset id or filename (not a system path).`,
    );
  }
  return probePath(ctx.runner, path);
}

export async function runFfmpegTool(
  args: Record<string, unknown>,
  ctx: ClientToolContext | null,
): Promise<Result> {
  if (!ctx) return { ok: false, error: "client tool runtime not ready" };
  const inputs = args.inputs;
  const rawArgs = args.args;
  const outputName = String(args.output_name ?? "").trim();

  if (!Array.isArray(inputs) || !inputs.every((x) => typeof x === "string")) {
    return { ok: false, error: "inputs must be a list of strings." };
  }
  if (
    !Array.isArray(rawArgs) ||
    rawArgs.length === 0 ||
    !rawArgs.every((x) => typeof x === "string")
  ) {
    return { ok: false, error: "args must be a non-empty list of strings." };
  }
  if (inputs.length > 12) return { ok: false, error: "too many inputs (max 12)." };
  if (!outputName) return { ok: false, error: "output_name is required." };
  if (/[\\/]|\.\./.test(outputName)) {
    return { ok: false, error: `invalid output_name ${outputName} (simple filename only).` };
  }

  const inPaths: string[] = [];
  for (let i = 0; i < inputs.length; i++) {
    const p = await ctx.store.resolveMediaRef(inputs[i] as string);
    if (!p) {
      return unresolvedRefError(
        ctx,
        String(inputs[i]),
        `input ${i} not found: ${String(inputs[i])}. Pass a library asset id or filename (not a system path).`,
      );
    }
    // A HEIF-family still is handed over as its decoded picture: `-vf` on a tiled iPhone photo
    // fails, and `[0:v]` is its first tile, neither of which the command's author could know.
    const picture = await stillPicture(ctx.store, ctx.runner, p, ctx.signal);
    if ("error" in picture) return { ok: false, error: `input ${i}: ${picture.error}` };
    inPaths.push(picture.path);
  }

  // A folder of this execution's own: a file found there afterwards can only be what this command
  // wrote, and no other call can replace it before it is in the library.
  const out = await prepareOwnedOutput(ctx.store, "ffmpeg", outputName);
  const outPath = out.path;
  const files: Record<string, string> = { out: outPath };
  inPaths.forEach((p, i) => {
    files[`in${i}`] = p;
  });

  // In a filtergraph a path is escaped for ffmpeg's two parsers (ffmpegArgs.ts): pasted in as it
  // is, a Windows drive's colon ended the option and every such command failed with -22.
  const filled = fillArgs(rawArgs as string[], files);
  if (filled.unknown.length) {
    await dropOwnedOutput(ctx.store, out);
    return {
      ok: false,
      error: `unknown placeholder(s) ${JSON.stringify(filled.unknown)}; available: ${JSON.stringify(Object.keys(files).sort())}.`,
    };
  }
  if (!(rawArgs as string[]).some((a) => a.includes("{out}"))) {
    await dropOwnedOutput(ctx.store, out);
    return { ok: false, error: "args must reference the output via {out} at least once." };
  }
  if (filled.refused) {
    await dropOwnedOutput(ctx.store, out);
    return { ok: false, error: filled.refused };
  }

  const cmd = ["-y", "-nostdin", ...filled.args];
  const r = await ctx.runner.run("ffmpeg", cmd);
  // The runner rewrites a command the agent cannot see. When it overrode a rate the agent asked
  // for, say so: QA watched an agent asked for 16 kHz AAC get 48 kHz back with no reason given and
  // try eleven more spellings over 4.5 minutes.
  const replaced = replacedRates("ffmpeg", cmd);
  const note = replaced.length
    ? `${replaced.join(" and ")} did not apply: AAC is always encoded at ${AAC_SAMPLE_RATE / 1000} kHz ` +
      `here, and no option changes that. To keep another sample rate, write a format that is not ` +
      `AAC, such as WAV, FLAC, MP3 or Opus.`
    : undefined;
  // The END of stderr, where ffmpeg says what stopped it, with each path put back as the placeholder
  // the agent wrote: its own command, and no folder of the person's.
  const tail = stderrTail(restorePlaceholders(r.stderr ?? "", filled.shown));
  const exists = await ctx.store.exists(outPath).catch(() => false);
  if (r.code !== 0 || !exists) {
    await dropOwnedOutput(ctx.store, out);
    return {
      ok: false,
      error: `ffmpeg failed (code=${r.code}). Read stderr_tail and fix your args.`,
      stderr_tail: tail,
      ...(note ? { note } : {}),
    };
  }
  const probe = await probePath(ctx.runner, outPath);
  const kind = mediaKindOf(outputName);
  if (kind) {
    // Register the output as a library asset so the model gets a portable refid
    // (media_…) it can place directly — never a cache/system path. Handed over by path, never read
    // whole: a join of rendered parts is routinely several GB.
    const entry = await registerOwnedOutput(
      ctx.store,
      out,
      outputName,
      kind,
      { added_by: "run_ffmpeg" },
      { origin: ctx.origin, signal: ctx.signal },
    );
    return {
      ok: true,
      media_ref: entry.id,
      filename: entry.filename,
      kind,
      duration_s: probe.ok ? probe.duration_s : null,
      video: probe.ok ? probe.video : null,
      audio: probe.ok ? probe.audio : null,
      ...(note ? { note } : {}),
    };
  }
  // Non-media output (e.g. a text artifact): a project-relative ref, no system path. Its run folder
  // stays: the ref reads it.
  return {
    ok: true,
    output_ref: ctx.store.toRef(outPath),
    duration_s: probe.ok ? probe.duration_s : null,
    ...(note ? { note } : {}),
  };
}

/** Stable 12-hex digest for deterministic artifact filenames. Lives in the leaf module hash.ts so the
 *  still-picture owner can reach it without an import cycle; re-exported for existing callers. */
export { shortHash };

/** Trim a clip to cache/cuts/ via ffmpeg (mirrors clip_video). */
export async function clipVideoTool(
  args: Record<string, unknown>,
  ctx: ClientToolContext | null,
): Promise<Result> {
  if (!ctx) return { ok: false, error: "client tool runtime not ready" };
  const inputRef = String(args.media_ref ?? "").trim();
  const startS = numOrNull(args.start_s);
  const endS = numOrNull(args.end_s);
  const outputName = String(args.output_name ?? "").trim();
  const reencode = args.reencode === true;

  if (!inputRef) return { ok: false, error: "media_ref is required." };
  if (startS === null || endS === null) {
    return { ok: false, error: "start_s and end_s are required numbers." };
  }
  if (endS <= startS) return { ok: false, error: "end_s must be > start_s" };
  if (!outputName) return { ok: false, error: "output_name is required." };
  if (/[\\/]|\.\./.test(outputName)) {
    return { ok: false, error: `invalid output_name ${outputName} (simple filename only).` };
  }

  const resolved = await ctx.store.resolveRef(inputRef);
  if (!resolved)
    return unresolvedRefError(
      ctx,
      inputRef,
      `input not found: ${inputRef}. Pass a library id or filename (import_media a local file first).`,
    );
  // A HEIF-family still is read as its decoded picture, as every other tool reads it.
  const picture = await stillPicture(ctx.store, ctx.runner, resolved, ctx.signal);
  if ("error" in picture) return { ok: false, error: picture.error };
  const src = picture.path;

  const out = await prepareOwnedOutput(ctx.store, "cuts", outputName);
  const outPath = out.path;
  const cmd = ["-y", "-ss", startS.toFixed(3), "-to", endS.toFixed(3), "-i", src];
  if (reencode) cmd.push("-c:v", "libx264", "-preset", "fast", "-c:a", "aac");
  else cmd.push("-c", "copy");
  cmd.push(outPath);

  const r = await ctx.runner.run("ffmpeg", cmd);
  const exists = await ctx.store.exists(outPath).catch(() => false);
  if (r.code !== 0 || !exists) {
    await dropOwnedOutput(ctx.store, out);
    return { ok: false, error: stderrExcerpt(r.stderr || r.stdout || "ffmpeg failed", 500) };
  }
  const probe = await probePath(ctx.runner, outPath);
  const entry = await registerOwnedOutput(
    ctx.store,
    out,
    outputName,
    mediaKindOf(outputName) ?? "video",
    { added_by: "clip_video" },
  );
  return {
    ok: true,
    media_ref: entry.id,
    filename: entry.filename,
    size_bytes: probe.ok ? probe.size_bytes : null,
  };
}

/** Crop an image to cache/crops/ via the ffmpeg crop filter (mirrors crop_image; PIL -> ffmpeg). */
export async function cropImageTool(
  args: Record<string, unknown>,
  ctx: ClientToolContext | null,
): Promise<Result> {
  if (!ctx) return { ok: false, error: "client tool runtime not ready" };
  const ref = String(args.media_ref ?? "").trim();
  if (!ref) return { ok: false, error: "media_ref is required." };

  const src = await ctx.store.resolveRef(ref);
  if (!src)
    return unresolvedRefError(
      ctx,
      ref,
      `image not found: ${ref}. Pass a library id or filename (import_media a local file first).`,
    );

  const bbox = (args.bbox ?? {}) as Record<string, unknown>;
  const bx = numOrNull(bbox.x) ?? 0;
  const by = numOrNull(bbox.y) ?? 0;
  const bw = numOrNull(bbox.w) ?? numOrNull(bbox.width) ?? 0;
  const bh = numOrNull(bbox.h) ?? numOrNull(bbox.height) ?? 0;
  if (bw <= 0 || bh <= 0) return { ok: false, error: "bbox width and height must be positive" };

  // A HEIF-family still is cropped from its decoded picture: on a tiled iPhone photo the crop filter
  // fails outright, and the probe reports the size of one tile.
  const picture = await stillPicture(ctx.store, ctx.runner, src, ctx.signal);
  if ("error" in picture) return { ok: false, error: picture.error };
  const pic = picture.path;
  const probe = await probePath(ctx.runner, pic);
  const v = probe.ok ? (probe.video as Result | null) : null;
  const wImg = v ? numOrNull(v.width) : null;
  const hImg = v ? numOrNull(v.height) : null;
  if (wImg === null || hImg === null) {
    return { ok: false, error: `could not read image dimensions: ${ref}` };
  }

  const x0 = Math.round(Math.max(0, bx));
  const y0 = Math.round(Math.max(0, by));
  const x1 = Math.round(Math.min(wImg, bx + bw));
  const y1 = Math.round(Math.min(hImg, by + bh));
  const cw = x1 - x0;
  const ch = y1 - y0;
  if (cw <= 0 || ch <= 0) return { ok: false, error: "bbox does not overlap the image" };

  const digest = shortHash(`${pic}|${x0},${y0},${x1},${y1}`);
  const out = await prepareOwnedOutput(ctx.store, "crops", `${digest}.png`);
  const outPath = out.path;
  const r = await ctx.runner.run("ffmpeg", [
    "-y",
    "-nostdin",
    "-i",
    pic,
    "-vf",
    `crop=${cw}:${ch}:${x0}:${y0}`,
    "-frames:v",
    "1",
    outPath,
  ]);
  const exists = await ctx.store.exists(outPath).catch(() => false);
  if (r.code !== 0 || !exists) {
    await dropOwnedOutput(ctx.store, out);
    return { ok: false, error: stderrExcerpt(r.stderr || r.stdout || "ffmpeg crop failed", 500) };
  }
  // The crop is a first-class library asset (like clip_video), addressed by a
  // media_ref every other tool accepts — not an ad-hoc artifact id.
  const entry = await registerOwnedOutput(ctx.store, out, `crop_${digest}.png`, "image", {
    added_by: "crop_image",
  });
  return {
    ok: true,
    media_ref: entry.id,
    filename: entry.filename,
    source_media_ref: ctx.store.toRef(src),
    source_size: { w: wImg, h: hImg },
    bbox: { x: x0, y: y0, w: cw, h: ch },
    size: { w: cw, h: ch },
  };
}

export function registerMediaTools(
  registry: ClientToolRegistry,
  getCtx: () => ClientToolContext | null,
): void {
  registry.register("probe_media", (args) => probeMediaTool(args, getCtx()));
  registry.register("run_ffmpeg", (args) => runFfmpegTool(args, getCtx()));
  registry.register("clip_video", (args) => clipVideoTool(args, getCtx()));
  registry.register("crop_image", (args) => cropImageTool(args, getCtx()));
}
