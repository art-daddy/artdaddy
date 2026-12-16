// What inspect_media shows of a source: frames from a video or the still itself, fitted to 512 px
// with the coordinate grid, plus, for video, each frame's sharpness and noise measured on a grey
// copy of exactly those pixels (never on the JPEG, whose grid and compression would move the
// numbers). One ffmpeg per frame decodes it once and writes both. A file whose seeks read it from
// its start (no seek index: seekIndex.ts) is read once instead, by one ffmpeg for all its frames
// (keyframePass.ts).
import { stderrExcerpt } from "./command";
import type { ClientToolContext } from "./context";
import { withAssScratch } from "./assScratch";
import { laplacianVariance, noiseSigma } from "./frameMeasures";
import { fitDims, gridAss, gridFilter, OVERLAY_FONT_FILE, OVERLAY_REV } from "./inspectOverlay";
import { framesPass, PASS_LOGLEVEL, passFrameTimes, pickFrames } from "./keyframePass";
import { lookDecoder } from "./lookDecode";
import { beginLook, lookRunner } from "./lookPool";
import type { FrameMode, LookStats } from "./lookReport";
import { quarterTurn, shortHash } from "./media";
import { gopMs } from "./seekIndex";
import { runScratchDirName } from "./tempNames";
import { STOPPED_ERROR } from "../lib/stopped";
import { seenGraph } from "../media/seenBackground";
import { seenBackgroundOf } from "../media/seenPicture";

/** Longest edge of a frame inspect_media attaches. */
export const MEDIA_FRAME_EDGE = 512;
/** ffmpeg's mjpeg quantizer (2 = best, 31 = worst) for frames the agent sees. */
const FRAME_JPEG_Q = "4";
/** Frame decodes at once: each is its own ffmpeg, and a low-core machine must not be thrashed. */
const LANES = 4;
/** ffmpeg's own ceiling when it picks a decoder's threads itself. */
const AUTO_THREADS_MAX = 16;

/** The decoder threads for each of `lanes` frame decodes that run at once: the PC's logical processors shared
 *  between them, never more than ffmpeg would pick itself. Left to ffmpeg, every lane takes up to 16, and a decoder
 *  with N threads keeps N frames in flight: decoding forward from a keyframe to the frame a look wants, it also
 *  decodes frames after it, for nothing, and four lanes ask for four times the machine. Measured on 4K phone clips
 *  (2 s between keyframes, decoded on the processor), four looks side by side took about a fifth longer that way
 *  (art-daddy/backlog#273). Decoding is exact at any thread count, in software and on the GPU, so this changes how long
 *  a frame takes and never its bytes. Empty (ffmpeg's own choice) when the PC does not say how many processors it has. */
export function laneThreads(
  lanes: number,
  cores: number = Number(globalThis.navigator?.hardwareConcurrency),
): string[] {
  if (!Number.isFinite(cores) || cores < 1 || !Number.isFinite(lanes) || lanes < 1) return [];
  const each = Math.min(AUTO_THREADS_MAX, Math.max(1, Math.ceil(cores / Math.floor(lanes))));
  return ["-threads", String(each)];
}

function ratio(v: unknown): number {
  const m = /^(\d+)[:/](\d+)$/.exec(String(v ?? "").trim());
  return m && Number(m[2]) > 0 ? Number(m[1]) / Number(m[2]) : 0;
}

/** The shape a source is SHOWN in: the probe's rotation-aware width and height, with the width
 *  stretched by the pixel aspect when pixels are not square (HDV, DV, some broadcast files). A
 *  rotated source's pixel aspect turns with it. Null when the probe has no usable size. */
export function displaySize(
  video: Record<string, unknown> | null,
): { w: number; h: number } | null {
  const w = Number(video?.width);
  const h = Number(video?.height);
  if (!(w > 0) || !(h > 0)) return null;
  const sar = ratio(video?.sample_aspect_ratio);
  const rot = Number(video?.rotation);
  const turned = Number.isFinite(rot) && quarterTurn(rot);
  const pixel = sar > 0 ? (turned ? 1 / sar : sar) : 1;
  return { w: Math.max(1, Math.round(w * pixel)), h };
}

export interface MediaFrame {
  /** Source seconds the frame was taken at. */
  t: number;
  /** The JPEG the model sees, when the frame could be read. */
  path?: string;
  /** Variance of the Laplacian of the 512 px grey frame. */
  sharpness?: number;
  /** Immerkaer noise sigma (edges excluded) of the 512 px grey frame, 0-255 luma. */
  noise?: number;
  error?: string;
}

let seq = 0;
const token = (): string => `${Date.now().toString(36)}${(seq = (seq + 1) % 1e6).toString(36)}`;

/** Move a finished temp file into place, unless an identical run got there first. */
async function settle(ctx: ClientToolContext, tmp: string, final: string): Promise<void> {
  if (tmp === final) return;
  if (await ctx.store.exists(final)) await ctx.store.remove(tmp).catch(() => undefined);
  else await ctx.store.rename(tmp, final);
}

/** The ffmpeg log level of a frame's run: `verbose` so ffmpeg says which decoder really ran, `level` so its errors can be
 *  told from the rest. A pass logs at keyframePass.ts `PASS_LOGLEVEL`. */
const LOOK_LOGLEVEL = "level+verbose";

/** What ffmpeg last said went wrong: its last line tagged as an error (`[error]`, `[fatal]`, `[panic]`), without the tag,
 *  else the last line it wrote; without the time a look's runs stamp each line with (lookPhases.ts). Undefined when it
 *  wrote nothing. */
export function ffmpegFailure(stderr: string): string | undefined {
  const unstamped = (l: string): string => l.replace(/^\d{2}:\d{2}:\d{2}\.\d{3} /, "");
  const lines = (stderr ?? "")
    .split(/\r?\n/)
    .filter((l) => l.trim())
    .map(unstamped);
  const tagged = lines.filter((l) => /\[(error|fatal|panic)\]/.test(l));
  if (tagged.length)
    return tagged[tagged.length - 1]
      .replace(/^(\[[^\]]*@[^\]]*\]\s*)*\[(error|fatal|panic)\]\s*/, "")
      .trim();
  const last = stderrExcerpt(stderr, 200).split(/\r?\n/).filter(Boolean).pop();
  return last === undefined ? undefined : unstamped(last);
}

/** Pixel formats a decoder of the graphics chip hands to the filters: the frames it copies back from the chip. */
const CHIP_FORMATS =
  /^(nv12|nv21|p010|p012|p016|p210|p410|y210|d3d11|dxva2_vld|videotoolbox_vld|vaapi|cuda|qsv)/;

/** Whether the graphics chip really decoded a run's frames, from what ffmpeg itself said: the pixel format its filters
 *  were handed (said at `verbose`, or by showinfo for each frame at `info`), and whether the chip's setup failed (a
 *  warning). ffmpeg falls back to the processor inside the same run when the chip cannot decode a stream, and the run
 *  still succeeds. False for a run that did not ask for the chip. Undefined when ffmpeg did not say. */
export function chipSaid(stderr: string, asked: boolean): boolean | undefined {
  if (!asked) return false;
  if (/Failed setup for format|hwaccel initiali[sz]ation returned error/i.test(stderr))
    return false;
  const m =
    /input from stream \d+:\d+[^\n]*?\bpixfmt:([\w]+)/.exec(stderr) ??
    /Parsed_showinfo_\d+[^\n]*?\bfmt:([\w]+)/.exec(stderr);
  return m ? CHIP_FORMATS.test(m[1]) : undefined;
}

/** How a frame's own ffmpeg went, for its look's report. */
interface RunFacts {
  chip?: boolean;
}

/** A pass over a file with no seek index: what the caller knows about the span and the source. */
export interface OnePass {
  /** The span the frames must come from, source seconds. */
  span: readonly [number, number];
  /** The source's frame rate, when known. */
  fps: number | null;
}

/** What one look's frames came to, beside the frames: how they were made, and the keyframe gap a pass met. */
export interface FramesFacts {
  method: "frames" | "keyframes" | "exact";
  gop_ms?: number;
}

/** Frames of `src` at `times` (source seconds), each a grid JPEG fitted into `dims` plus its
 *  measures. Cached by file, size, time and look, so a repeat costs a file read. A frame that
 *  cannot be read is reported, and the rest still return. `video` is the probe's picture stream:
 *  it is what lets a frame decode on the GPU when this PC has proved it identical (lookDecode.ts).
 *
 *  `pass` is for a file whose seeks read it from its start (no seek index): its frames are then made by ONE ffmpeg that
 *  reads the file once (keyframePass.ts). Over a wide span each frame is the keyframe nearest its time, so a frame's `t`
 *  is its own time, not the time asked, and two times near one keyframe share it (the frames come back once each, in
 *  time order). A time with no keyframe near it is seeked to as before. `facts` hears how the frames were made. */
export async function sampleFrames(
  ctx: ClientToolContext,
  src: string,
  times: readonly number[],
  dims: { w: number; h: number },
  sizeKey: string,
  video: Record<string, unknown> | null = null,
  look?: LookStats,
  pass?: OnePass,
  facts?: (f: FramesFacts) => void,
): Promise<MediaFrame[]> {
  const grid = { name: `grid_${dims.w}x${dims.h}.ass`, content: gridAss(dims.w, dims.h) };
  const decoder = ctx.lookDecode ?? lookDecoder();
  // One look in the app's pool of look processes (lookPool.ts): its processes wait for a slot there, and it hears how
  // many other looks run beside it. A pass is one process, so it asks for one lane and gets the threads of four.
  const lanes = pass ? 1 : Math.min(LANES, Math.max(1, times.length));
  const pooled = beginLook(lanes, (others) => look?.together(others));
  const threadsNow = (n: number): string[] => {
    const share = pooled.threads();
    return share === null ? laneThreads(n) : ["-threads", String(share)];
  };
  const one = async (t: number, cwd: string | undefined): Promise<MediaFrame> => {
    const began = Date.now();
    // How this frame came to exist, for the look's own report: reused unless the run below says otherwise.
    let mode: FrameMode = "cached";
    let ran: RunFacts | null = null;
    let ranAt = 0;
    let waited = 0;
    let ranFor = 0;
    const runner = lookRunner(ctx.runner, (x) => {
      waited += x.wait_ms;
      ranFor += x.run_ms;
    });
    const key = shortHash(`${src}|${sizeKey}|${t.toFixed(3)}|${dims.w}x${dims.h}|g${OVERLAY_REV}`);
    const jpg = await ctx.store.prepareArtifact(`inspect/mf_${key}.jpg`);
    const grey = jpg.replace(/\.jpg$/, ".gray");
    if (!((await ctx.store.exists(jpg)) && (await ctx.store.exists(grey)))) {
      if (ctx.signal?.aborted) return { t, error: STOPPED_ERROR };
      // Written under temporary names and renamed into place: a parallel look at the same frame
      // never reads half a file, and a frame a round has shown is never rewritten under it.
      const tmp = ctx.store.canRename ? `.${token()}.tmp` : "";
      const tmpJpg = jpg.replace(/\.jpg$/, `${tmp}.jpg`);
      const tmpGrey = `${grey}${tmp}`;
      // The GPU may decode this frame when this PC has proved it identical; a run that does not succeed is
      // redone in software, so a driver can cost time and never a failed look.
      const r = await decoder.run(
        runner,
        src,
        video,
        ctx.signal,
        async (flags) => {
          ranAt ||= Date.now();
          const res = await runner.run(
            "ffmpeg",
            [
              "-y",
              "-hide_banner",
              "-nostats",
              "-loglevel",
              LOOK_LOGLEVEL,
              "-ss",
              Math.max(0, t).toFixed(3),
              ...flags,
              ...threadsNow(lanes),
              "-i",
              src,
              "-filter_complex",
              // showinfo (no checksums): the frame coming out of the decoder, the look's mark between decoding and the
              // filters (lookPhases.ts). It passes the picture through unchanged.
              `[0:v]showinfo=checksum=0,scale=${dims.w}:${dims.h},setsar=1,split=2[s][m];[s]${gridFilter(grid.name)}[g];[m]format=gray[k]`,
              "-map",
              "[g]",
              "-frames:v",
              "1",
              "-q:v",
              FRAME_JPEG_Q,
              tmpJpg,
              "-map",
              "[k]",
              "-frames:v",
              "1",
              "-f",
              "rawvideo",
              tmpGrey,
            ],
            ctx.signal,
            cwd,
          );
          ran = { chip: chipSaid(res.stderr, flags.length > 0) };
          const made =
            res.code === 0 && (await ctx.store.exists(tmpJpg)) && (await ctx.store.exists(tmpGrey));
          return { ok: made, value: res };
        },
        (how) => {
          mode = how;
        },
      );
      if (r.code !== 0 || !(await ctx.store.exists(tmpJpg)) || !(await ctx.store.exists(tmpGrey))) {
        if (tmp) {
          await ctx.store.remove(tmpJpg).catch(() => undefined);
          await ctx.store.remove(tmpGrey).catch(() => undefined);
        }
        look?.frame({ mode: "failed", ms: Date.now() - began });
        const why = ffmpegFailure(r.stderr);
        return {
          t,
          error: `the frame at ${t.toFixed(2)}s could not be read${why ? ` — ${why}` : ""}`,
        };
      }
      await settle(ctx, tmpGrey, grey);
      await settle(ctx, tmpJpg, jpg);
    }
    const settled = Date.now();
    const shot: MediaFrame = { t, path: jpg };
    const px = await ctx.store.readBytes(grey).catch(() => null);
    if (px && px.length === dims.w * dims.h) {
      shot.sharpness = laplacianVariance(px, dims.w, dims.h);
      shot.noise = noiseSigma(px, dims.w, dims.h);
    }
    const facts = ran as RunFacts | null;
    look?.frame({
      mode,
      ms: Date.now() - began,
      ...(facts
        ? {
            phases: {
              prep_ms: Math.max(0, ranAt - began),
              wait_ms: waited,
              run_ms: ranFor,
              write_ms: Math.max(0, Date.now() - settled),
            },
            ...(facts.chip === undefined ? {} : { chip: facts.chip }),
          }
        : {}),
    });
    return shot;
  };
  const seekEach = async (
    ts: readonly number[],
    cwd: string | undefined,
  ): Promise<MediaFrame[]> => {
    const shots: MediaFrame[] = new Array(ts.length);
    let next = 0;
    await Promise.all(
      Array.from({ length: Math.min(LANES, ts.length) }, async () => {
        for (let i = next++; i < ts.length; i = next++) shots[i] = await one(ts[i], cwd);
      }),
    );
    return shots;
  };
  try {
    return await withAssScratch(ctx, [grid], [OVERLAY_FONT_FILE], async (cwd) => {
      if (!pass || !times.length) {
        const shots = await seekEach(times, cwd);
        facts?.({ method: "frames" });
        return shots;
      }
      const made = await onePassFrames(
        ctx,
        src,
        times,
        dims,
        sizeKey,
        video,
        pass,
        grid.name,
        cwd,
        threadsNow(1),
        look,
      );
      const rest = made.leftover.length ? await seekEach(made.leftover, cwd) : [];
      look?.plan(made.shots.length + made.leftover.length);
      facts?.({ method: made.mode, ...(made.gop_ms ? { gop_ms: made.gop_ms } : {}) });
      return [...made.shots, ...rest].sort((a, b) => a.t - b.t);
    });
  } finally {
    pooled.end();
  }
}

/** What a saved pass says: its frames (time, file, measures) and the times it had no frame for. */
interface PassRecord {
  frames: Array<{ t: number; path: string; sharpness?: number; noise?: number }>;
  leftover: number[];
  mode: "keyframes" | "exact";
  gop_ms?: number;
}

/** The frames of `times` made by one ffmpeg that reads the file once (keyframePass.ts), each written into the look
 *  cache under a name of the pass and kept with its own time. Times it found no frame for come back as `leftover`. */
async function onePassFrames(
  ctx: ClientToolContext,
  src: string,
  times: readonly number[],
  dims: { w: number; h: number },
  sizeKey: string,
  video: Record<string, unknown> | null,
  pass: OnePass,
  gridName: string,
  cwd: string | undefined,
  threads: readonly string[],
  look?: LookStats,
): Promise<{
  shots: MediaFrame[];
  leftover: number[];
  mode: "keyframes" | "exact";
  gop_ms?: number;
}> {
  const began = Date.now();
  const plan = framesPass(times, pass.span, pass.fps);
  const key = shortHash(
    `${src}|${sizeKey}|${times.map((t) => t.toFixed(3)).join(",")}|${pass.span[0].toFixed(3)}-${pass.span[1].toFixed(3)}|${dims.w}x${dims.h}|g${OVERLAY_REV}|${plan.mode}|kp1`,
  );
  const meta = await ctx.store.prepareArtifact(`inspect/kp_${key}.json`);
  const reuse = await readPass(ctx, meta);
  if (reuse) {
    for (const _ of reuse.frames) look?.frame({ mode: "cached", ms: Date.now() - began });
    return {
      shots: reuse.frames.map((f) => ({ ...f })),
      leftover: reuse.leftover,
      mode: reuse.mode,
      ...(reuse.gop_ms ? { gop_ms: reuse.gop_ms } : {}),
    };
  }
  if (ctx.signal?.aborted) return { shots: [], leftover: [...times], mode: plan.mode };
  // ffmpeg's image writer does not create directories: preparing a file in it makes the work dir. The dir is this run's
  // own (tempNames.ts): the same look asked twice at once never writes into, or removes, the other's frames, and a run
  // the page did not outlive leaves a dir the project's temp sweep clears.
  const marker = await ctx.store.prepareArtifact(
    `inspect/${runScratchDirName("kp", key)}/frames.txt`,
  );
  const work = marker.slice(0, marker.lastIndexOf("/"));
  const decoder = ctx.lookDecode ?? lookDecoder();
  let mode: FrameMode = "software";
  let ranAt = 0;
  let waited = 0;
  let runMs = 0;
  let chip: boolean | undefined;
  const runner = lookRunner(ctx.runner, (x) => {
    waited += x.wait_ms;
    runMs += x.run_ms;
  });
  try {
    const keep = plan.mode === "exact" ? `select=${plan.select},` : "";
    const r = await decoder.run(
      runner,
      src,
      video,
      ctx.signal,
      async (flags) => {
        ranAt ||= Date.now();
        const res = await runner.run(
          "ffmpeg",
          [
            "-y",
            "-hide_banner",
            "-nostats",
            "-loglevel",
            PASS_LOGLEVEL,
            "-ss",
            plan.ss.toFixed(3),
            ...(plan.drop ? ["-bsf:v", `noise=drop=${plan.drop}`] : []),
            ...flags,
            ...threads,
            "-i",
            src,
            "-filter_complex",
            `[0:v]trim=end=${plan.end},${keep}showinfo,scale=${dims.w}:${dims.h},setsar=1,split=2[s][m];[s]${gridFilter(gridName)}[g];[m]format=gray[k]`,
            "-map",
            "[g]",
            "-fps_mode",
            "passthrough",
            "-q:v",
            FRAME_JPEG_Q,
            "-start_number",
            "0",
            "-f",
            "image2",
            `${work}/k_%03d.jpg`,
            "-map",
            "[k]",
            "-fps_mode",
            "passthrough",
            "-f",
            "rawvideo",
            `${work}/k.gray`,
          ],
          ctx.signal,
          cwd,
        );
        chip = chipSaid(res.stderr, flags.length > 0);
        return { ok: res.code === 0, value: res };
      },
      (how) => {
        mode = how;
      },
    );
    const settled = Date.now();
    const made = r.code === 0 ? passFrameTimes(r.stderr, plan.ss) : [];
    const pick = pickFrames(made, times, plan.mode);
    const leftover = times.filter((_, i) => pick[i] === null);
    const chosen = [...new Set(pick.filter((p): p is number => p !== null))].sort(
      (a, b) => made[a] - made[b],
    );
    const greys = chosen.length
      ? await ctx.store.readBytes(`${work}/k.gray`).catch(() => null)
      : null;
    const frames: PassRecord["frames"] = [];
    const size = dims.w * dims.h;
    for (const i of chosen) {
      const from = `${work}/k_${String(i).padStart(3, "0")}.jpg`;
      if (!(await ctx.store.exists(from))) continue;
      const jpg = await ctx.store.prepareArtifact(`inspect/kp_${key}_${i}.jpg`);
      await settle(ctx, from, jpg);
      const f: PassRecord["frames"][number] = { t: made[i], path: jpg };
      const px =
        greys && greys.length >= (i + 1) * size ? greys.subarray(i * size, (i + 1) * size) : null;
      if (px) {
        f.sharpness = laplacianVariance(px, dims.w, dims.h);
        f.noise = noiseSigma(px, dims.w, dims.h);
      }
      frames.push(f);
    }
    const missed = times.filter(
      (_, i) => pick[i] !== null && !frames.some((f) => f.t === made[pick[i]!]),
    );
    const gop = plan.mode === "keyframes" ? gopMs(made) : undefined;
    const record: PassRecord = {
      frames,
      leftover: [...leftover, ...missed],
      mode: plan.mode,
      ...(gop ? { gop_ms: gop } : {}),
    };
    if (r.code === 0 && !ctx.signal?.aborted)
      await ctx.store.writeText(meta, JSON.stringify(record)).catch(() => undefined);
    for (const _ of frames)
      look?.frame({
        mode,
        ms: Date.now() - began,
        phases: {
          prep_ms: Math.max(0, ranAt - began),
          wait_ms: waited,
          run_ms: runMs,
          write_ms: Math.max(0, Date.now() - settled),
        },
        ...(chip === undefined ? {} : { chip }),
      });
    return {
      shots: frames.map((f) => ({ ...f })),
      leftover: record.leftover,
      mode: plan.mode,
      ...(gop ? { gop_ms: gop } : {}),
    };
  } finally {
    await ctx.store.remove(work).catch(() => undefined);
  }
}

/** A pass saved earlier, when every file it names is still there. */
async function readPass(ctx: ClientToolContext, meta: string): Promise<PassRecord | null> {
  try {
    if (!(await ctx.store.exists(meta))) return null;
    const rec = JSON.parse(await ctx.store.readText(meta)) as PassRecord;
    if (!Array.isArray(rec?.frames) || !Array.isArray(rec?.leftover)) return null;
    for (const f of rec.frames) if (!(await ctx.store.exists(f.path))) return null;
    return rec;
  } catch {
    return null;
  }
}

/** A still fitted into `dims` with the grid drawn on, as a JPEG; null when ffmpeg cannot read it
 *  (the caller then falls back to the plain downscale). Cached like the frames. A still with
 *  transparency is laid on its background first, as every picture a model sees is
 *  (media/seenBackground.ts): a JPEG has none. */
export async function stillWithGrid(
  ctx: ClientToolContext,
  src: string,
  dims: { w: number; h: number },
  sizeKey: string,
): Promise<string | null> {
  const grid = { name: `grid_${dims.w}x${dims.h}.ass`, content: gridAss(dims.w, dims.h) };
  const background = await seenBackgroundOf(ctx, src);
  const key = shortHash(
    `${src}|${sizeKey}|still|${dims.w}x${dims.h}|g${OVERLAY_REV}${background ? `|on ${background}` : ""}`,
  );
  const jpg = await ctx.store.prepareArtifact(`inspect/mi_${key}.jpg`);
  if (await ctx.store.exists(jpg)) return jpg;
  const tmp = ctx.store.canRename ? jpg.replace(/\.jpg$/, `.${token()}.tmp.jpg`) : jpg;
  const fitted = `scale=${dims.w}:${dims.h},setsar=1,${gridFilter(grid.name)}`;
  const r = await withAssScratch(ctx, [grid], [OVERLAY_FONT_FILE], (cwd) =>
    ctx.runner.run(
      "ffmpeg",
      [
        "-y",
        "-hide_banner",
        "-loglevel",
        "error",
        "-i",
        src,
        "-filter_complex",
        background ? seenGraph(background, fitted, "g") : `[0:v]${fitted}[g]`,
        "-map",
        "[g]",
        "-frames:v",
        "1",
        "-q:v",
        FRAME_JPEG_Q,
        tmp,
      ],
      ctx.signal,
      cwd,
    ),
  );
  if (r.code !== 0 || !(await ctx.store.exists(tmp))) {
    if (tmp !== jpg) await ctx.store.remove(tmp).catch(() => undefined);
    return null;
  }
  await settle(ctx, tmp, jpg);
  return jpg;
}

/** The size frames of a `display`-shaped source come out at. */
export function mediaFrameDims(display: { w: number; h: number }): { w: number; h: number } {
  return fitDims(display.w, display.h, MEDIA_FRAME_EDGE);
}
