// art-daddy/backlog#315: before an export renders, each photo is decoded ONCE and shrunk ONCE to the largest size the export draws it at, and that one copy
// feeds every frame (leanStills.ts; render.ts preScaleText). Judged on what ffmpeg itself makes, never on the graph's text:
//   - the PICTURE: every frame compared is the frame the export made before the change, made on the same machine (the photo switch off: 0.27.0's recipe, the
//     one staging used for these photos), in block means within the export tolerance of the parity lane, through the whole-timeline door and the clip door,
//     for a photo that zooms, turns, both or neither, and for the failure directions (a photo shown smaller than the frame, one zoomed past its own pixels, a 0
//     and a 360 degree turn, a 10x zoom, a tiny photo, a portrait photo in a landscape frame);
//   - the COPY: the one frame a held photo keeps, measured by ffmpeg running the plan's own chain up to its repeat: never bigger than the photo, and for a photo
//     shown smaller than the frame the size it is shown at, never the frame's;
//   - the GUARDS: a 4K project with a 48-megapixel photo that turns and zooms, and 20 of them in a row, under a peak-memory budget and with their first frame
//     out of the graph early in the run (art-daddy/backlog#220, rule 4; FIRST_FRAME_SHARE).
//
//   npx vitest run --config vitest.smoke.config.ts src/timeline/photoShrink.smoke.e2e.ts
//
// ARTDADDY_SHRINK_MEASURE=<scenarios> runs the long measurements of the pull request (s1-whole-z20, g20-auto-z20, ...: see the measurements below), opt in.
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, promises as fsp, readFileSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";

import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import { __setExportFlag } from "../api/exportFlags";
import { useExportJob } from "../store/exportJob";
import {
  EXPORT_TOLERANCE,
  type Picture,
  describe as told,
  difference,
  pool,
  within,
} from "../test/frameParity";
import { encodePng } from "../test/png";
import { shippedSidecar } from "../test/sidecars";
import type { CommandResult, CommandRunner } from "../tools/command";
import type { ClientToolContext } from "../tools/context";
import { ffmpegPolicy } from "../tools/ffmpegPolicy";
import {
  ff,
  installE2EDocuments,
  libRef,
  mkCtx,
  nodeFs,
  nodeRunner,
  openE2EDoc,
  probe,
  resetE2EDocuments,
} from "../tools/__e2e";
import { joinPath } from "../tools/store";
import { typesFor } from "./effectRegistry";
import { ensureTimeline } from "./engine";
import { exportTool } from "./exportItems";
import { whenExportEnds } from "./exportQueue";
import { parseShowinfo } from "./leanProbe";
import { setCanvasTool } from "./ops";
import { addClipsTool } from "./placement";
import { applyColorTool, applyEffectsTool, setClipPropertiesTool, setKeyframesTool } from "./props";
import {
  buildLeanRenderCommand,
  buildRenderCommand,
  exportTimelineTool,
  graphFromFile,
  loadForRender,
  type RenderPlan,
} from "./render";

type Rec = Record<string, unknown>;

/** A folder: every compared frame is also kept there at full size, to look at. */
const KEEP = process.env.ARTDADDY_SHRINK_FRAMES ?? "";
const MEASURE = (process.env.ARTDADDY_SHRINK_MEASURE ?? "").split(",").filter(Boolean);
const ROOT = joinPath(os.tmpdir(), `artdaddy-photo-shrink-${Date.now()}`);
/** Big generated photos, made once per machine (a 48-megapixel JPEG takes seconds to make). */
const FIXTURES = joinPath(os.tmpdir(), "artdaddy-photo-shrink-fixtures");
const REPORT =
  process.env.ARTDADDY_SHRINK_REPORT ??
  path.resolve(process.cwd(), "reports/qa/exporter/photo-shrink");
const TOLERANCE = process.arch === "arm64" ? EXPORT_TOLERANCE.arm64 : EXPORT_TOLERANCE.x64;
/** The block of the parity lane's comparisons (frameParity.ts): 4 x 4 pixels. */
const BLOCK = 4;

beforeAll(async () => {
  installE2EDocuments();
  await nodeFs.mkdir(ROOT);
  await fsp.mkdir(FIXTURES, { recursive: true });
}, 60_000);
afterAll(async () => {
  useExportJob.setState({ engine: "auto" });
  await resetE2EDocuments();
  await fsp.rm(ROOT, { recursive: true, force: true }).catch(() => undefined);
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------
// Running ffmpeg: every command a test starts goes through this runner, which also reads ffmpeg's own peak memory and when the first frame came out
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------

interface Metered {
  role: "render" | "probe" | "other";
  args: string[];
  /** From the start of the process to the first progress report with a frame written. */
  firstPictureMs: number | null;
  wallMs: number;
  /** ffmpeg's own `-benchmark` peak, in KiB: the commit charge on Windows, the resident size elsewhere. */
  peakKiB: number | null;
  code: number | null;
  startedAt: number;
  /** Under a memory cap (CAP below): the job's own peak, and whether ffmpeg was refused memory at the cap. */
  cap?: { peakMiB: number; hit: boolean };
}

/** ffmpeg prints its peak as `maxrss=<n>KiB` from getrusage, whose ru_maxrss is KiB on Linux and BYTES on macOS (rotatedPhotos.smoke.e2e.ts saw the same):
 *  there the number it prints is bytes. */
const MAXRSS_PER_KIB = process.platform === "darwin" ? 1024 : 1;

/** A measurement on the lab PC can be put under a memory cap, so that it cannot take the PC down (20 photos at 4K in one graph took 22 GB and
 *  more, 1 Dec 2026): ARTDADDY_SHRINK_CAP_MB=<cap> with ARTDADDY_SHRINK_CAPMEM=<a capmem.py, which runs a command in a Windows Job Object with
 *  that per-process limit and says its peak and whether the limit refused it memory>. Never set in CI. */
const CAP_MB = Number(process.env.ARTDADDY_SHRINK_CAP_MB ?? "");
const CAPMEM = process.env.ARTDADDY_SHRINK_CAPMEM ?? "";

/** Every ffmpeg a test started that has not ended. A test that runs out of time leaves its ffmpeg running, and the next test's numbers would be measured
 *  beside it (1 Dec 2026): it is stopped when its test ends, whatever the outcome. */
const LIVE = new Set<ChildProcess>();
afterEach(() => {
  for (const child of LIVE) child.kill("SIGKILL");
  LIVE.clear();
});

/** nodeRunner, except that every ffmpeg reports its peak memory (`-benchmark`), and a render (it reports progress and runs a graph) reports its progress every
 *  50 ms, so its first picture is timed to a few frames. */
function meteredRunner(runs: Metered[]): CommandRunner {
  return {
    run(program, args, signal, cwd, onStdout): Promise<CommandResult> {
      if (program !== "ffmpeg") return nodeRunner.run(program, args, signal, cwd, onStdout);
      const graph = args.includes("-filter_complex") || args.includes("-/filter_complex");
      const role: Metered["role"] =
        args.includes("-progress") && graph
          ? "render"
          : args.some((a) => a.includes("showinfo"))
            ? "probe"
            : "other";
      const level = args.indexOf("-loglevel");
      const told = level >= 0 ? args.map((a, k) => (k === level + 1 ? "info" : a)) : args;
      const argv = ffmpegPolicy(
        "ffmpeg",
        role === "render"
          ? ["-benchmark", "-stats_period", "0.05", ...told]
          : ["-benchmark", ...args],
      );
      const binary = shippedSidecar("ffmpeg") ?? "ffmpeg";
      const capped = CAP_MB > 0 && CAPMEM !== "";
      return new Promise((resolve) => {
        const started = performance.now();
        const run: Metered = {
          role,
          args,
          firstPictureMs: null,
          wallMs: 0,
          peakKiB: null,
          code: null,
          startedAt: started,
        };
        runs.push(run);
        const child = capped
          ? spawn("python", [CAPMEM, "--limit-mb", String(CAP_MB), "--", binary, ...argv], {
              cwd,
              windowsHide: true,
            })
          : spawn(binary, argv, { cwd, windowsHide: true });
        LIVE.add(child);
        let stdout = "";
        let stderr = "";
        const onAbort = () => child.kill("SIGKILL");
        signal?.addEventListener("abort", onAbort, { once: true });
        child.stdout.on("data", (d) => {
          const chunk = d.toString();
          stdout += chunk;
          onStdout?.(chunk);
          if (run.firstPictureMs === null && /^frame=[1-9]/m.test(chunk))
            run.firstPictureMs = performance.now() - started;
        });
        child.stderr.on("data", (d) => (stderr += d.toString()));
        child.on("error", (e) => {
          LIVE.delete(child);
          resolve({ code: -1, stdout, stderr: String(e) });
        });
        child.on("close", (code) => {
          LIVE.delete(child);
          signal?.removeEventListener("abort", onAbort);
          run.wallMs = performance.now() - started;
          run.code = code;
          const bench = /maxrss=(\d+)\s*(?:KiB|kB)/.exec(stderr);
          run.peakKiB = bench ? Number(bench[1]) / MAXRSS_PER_KIB : null;
          const job = /capmem: peak_mib=(\d+) limit_mib=\d+ hit=(yes|no)/.exec(stderr);
          if (job) run.cap = { peakMiB: Number(job[1]), hit: job[2] === "yes" };
          resolve({ code, stdout, stderr });
        });
      });
    },
  };
}

async function project(
  name: string,
  canvas: { width: number; height: number; fps: number },
  runs: Metered[] = [],
): Promise<ClientToolContext> {
  const dir = joinPath(ROOT, name);
  await nodeFs.mkdir(dir);
  await openE2EDoc(dir);
  const ctx: ClientToolContext = { ...mkCtx(dir), runner: meteredRunner(runs) };
  await ensureTimeline(ctx.store);
  expect(((await setCanvasTool(canvas, ctx)) as Rec).ok).toBe(true);
  // The clip door stages beside the destination folder, which the whole-timeline door makes and this lane's store does not.
  await fsp.mkdir(path.dirname(await ctx.store.exportPath("x.mp4")), { recursive: true });
  return ctx;
}

/** What a person gives one photo in the Inspector: Fit cover (or `fit`), and Scale and Rotate keyframes on its first and last frame (in frames of the clip). */
interface Motion {
  /** The box's scale of the canvas, first and last frame; a fixed box when both are the same. */
  zoom: readonly [number, number];
  /** Degrees, first and last frame; no Rotate keyframes when absent. */
  turn?: readonly [number, number];
  fit?: "cover" | "contain";
  /** Effects of the registry, as apply_effects adds them (its defaults where no params are given). */
  effects?: readonly { type: string; params?: Record<string, unknown> }[];
  /** A colour grade, as apply_color sets it. */
  grade?: Record<string, number>;
  /** A crop of the picture, fractions of each side, as the Inspector sets it. */
  crop?: { left?: number; right?: number; top?: number; bottom?: number };
}

/** A photo placed at `at` for `frames` frames with `motion`; its clip id. */
async function placePhoto(
  ctx: ClientToolContext,
  file: string,
  at: number,
  frames: number,
  motion: Motion,
): Promise<string> {
  const ref = await libRef(ctx, file, "image");
  const r = (await addClipsTool(
    { entries: [{ media_ref: ref, timeline_in: at, timeline_out: at + frames }] },
    ctx,
  )) as Rec;
  expect(r.ok, JSON.stringify(r)).toBe(true);
  const id = String((r.created as Rec[])[0].clip_id);
  const fit = (await setClipPropertiesTool(
    { clip_ids: [id], fit: motion.fit ?? "cover" },
    ctx,
  )) as Rec;
  expect(fit.ok, JSON.stringify(fit)).toBe(true);
  const last = frames - 1;
  const keyed: [string, readonly [number, number]][] = [["scale", motion.zoom]];
  if (motion.turn) keyed.push(["rotate", motion.turn]);
  for (const [property, [from, to]] of keyed) {
    const set = (await setKeyframesTool(
      {
        clip_id: id,
        property,
        keyframes: [
          { t: 0, v: from },
          { t: last, v: to },
        ],
      },
      ctx,
    )) as Rec;
    expect(set.ok, JSON.stringify(set)).toBe(true);
  }
  if (motion.crop) {
    const crop = { left: 0, right: 0, top: 0, bottom: 0, ...motion.crop };
    const r2 = (await setClipPropertiesTool({ clip_ids: [id], crop }, ctx)) as Rec;
    expect(r2.ok, JSON.stringify(r2)).toBe(true);
  }
  if (motion.effects) {
    const r2 = (await applyEffectsTool({ clip_ids: [id], add: [...motion.effects] }, ctx)) as Rec;
    expect(r2.ok, JSON.stringify(r2)).toBe(true);
  }
  if (motion.grade) {
    const r2 = (await applyColorTool({ clip_ids: [id], ...motion.grade }, ctx)) as Rec;
    expect(r2.ok, JSON.stringify(r2)).toBe(true);
  }
  return id;
}

/** Export the whole timeline through the export tool; the delivered file. */
async function exportWhole(ctx: ClientToolContext, name: string): Promise<string> {
  const res = (await exportTimelineTool({ name }, ctx)) as Rec;
  expect(res.ok, JSON.stringify(res)).toBe(true);
  const ended = await whenExportEnds(String(res.job_id));
  expect(ended?.state, JSON.stringify(ended)).toBe("done");
  return ctx.store.exportPath(`${name}.mp4`);
}

/** Export one clip on its own through the export tool (a section: the clip's span of the timeline); the delivered file. */
async function exportClip(ctx: ClientToolContext, clipId: string): Promise<string> {
  const res = (await exportTool({ clip_ids: [clipId] }, ctx)) as Rec;
  expect(res.ok, JSON.stringify(res)).toBe(true);
  const jobs = (res.exports as Rec[] | undefined) ?? [];
  expect(jobs).toHaveLength(1);
  const ended = await whenExportEnds(String(jobs[0].job_id));
  expect(ended?.state, JSON.stringify(ended)).toBe("done");
  return String(ended?.destPath);
}

/** Frame `n` of `file` as ffmpeg decodes it, the picture a player shows. */
async function frame(file: string, n: number, w: number, h: number): Promise<Picture> {
  const raw = joinPath(ROOT, `frame-${process.pid}-${Math.random().toString(36).slice(2)}.rgb`);
  await ff([
    ...["-y", "-v", "error", "-i", file],
    ...["-vf", `select=eq(n\\,${n})`, "-fps_mode", "passthrough", "-frames:v", "1"],
    ...["-f", "rawvideo", "-pix_fmt", "rgb24", raw],
  ]);
  const rgb = new Uint8Array(readFileSync(raw));
  expect(rgb.length, `frame ${n} of ${path.basename(file)}`).toBe(w * h * 3);
  return { w, h, rgb };
}

/** A generated picture of exactly `w` x `h`, made once per machine: a cached file of another size (a fixture made by an older generator) is made again, and the
 *  size it was encoded at is asserted, so a case never runs on a picture other than the one it names. */
async function fixtureOf(file: string, w: number, h: number, make: () => Promise<unknown>) {
  const cached = existsSync(file) && statSync(file).size > 0 ? await probe(file) : null;
  if (!(cached?.width === w && cached?.height === h)) await make();
  const made = await probe(file);
  expect([made.width, made.height], `${path.basename(file)} as encoded`).toEqual([w, h]);
  return file;
}

/** A photo-like picture of `w` x `h`: ffmpeg's test card (fine lines, gradients, colour) as a JPEG, as a camera writes one. */
async function photoOf(w: number, h: number, hue = 0): Promise<string> {
  const file = joinPath(FIXTURES, `card-${w}x${h}-h${hue}.jpg`);
  return fixtureOf(file, w, h, () =>
    ff([
      ...["-y", "-f", "lavfi", "-i", `testsrc2=s=${w}x${h}:d=1,hue=h=${hue}`],
      ...["-frames:v", "1", "-q:v", "3", file],
    ]),
  );
}

/** A test card as an RGB PNG, any size, odd ones too. `testsrc` draws in RGB; testsrc2 draws in YUV 4:2:0 and rounds an odd size down to even before the PNG is
 *  written (asked for 31 x 23, it wrote 30 x 22: the review of 2 Dec 2026), and the `card-W x H.png` files it left in the fixtures folder are not used. */
async function pngOf(w: number, h: number): Promise<string> {
  const file = joinPath(FIXTURES, `card-rgb-${w}x${h}.png`);
  return fixtureOf(file, w, h, () =>
    ff(["-y", "-f", "lavfi", "-i", `testsrc=s=${w}x${h}:d=1`, "-frames:v", "1", file]),
  );
}

const pictureOf = (c: { photo: readonly [number, number]; png?: true }): Promise<string> =>
  c.png ? pngOf(...c.photo) : photoOf(...c.photo);

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------
// 1. The picture: the frames the code before the change exported
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------

const SMALL = { width: 640, height: 360, fps: 30 } as const;
/** Each case is one photo of 30 frames (1 s), compared at its first frame, its last and, where the zoom peaks elsewhere, there too. */
const CLIP_FRAMES = 30;

interface PixelCase {
  name: string;
  what: string;
  photo: readonly [number, number];
  /** The picture is a PNG (RGB: any size), not a JPEG. */
  png?: true;
  motion: Motion;
  frames: readonly number[];
  /** The whole timeline is exported with the zoom mask (lean_zoom) off as well, as the frames before are: see the grain case. */
  noZoomMask?: true;
  /** A canvas, clip length and time budget of the case's own, where SMALL, CLIP_FRAMES and PIXEL_CASE_MS would cost too much: see MINI. */
  canvas?: { width: number; height: number; fps: number };
  clipFrames?: number;
  timeoutMs?: number;
}

/** The frame of the cases whose photo is zoomed past its own pixels. 0.27.0's recipe pre-scales such a photo to its box for every frame and runs the per-pixel
 *  aperture over that, in the frames before and through the clip door, so the cost follows the box: in the 640 x 360 frame these cases made this file take 65 min
 *  on CI's Windows runner and 72 on its macOS one (art-daddy/artdaddy#85, 2 Dec 2026). One case stays at 640 x 360: the review's own (review-blur).
 *  Not smaller: in a smaller frame x264 does not encode the same frames the same way twice. In a 160 x 90 frame one export command gave up to 6 different
 *  pictures in 8 runs, from about the 13th frame on (its macroblock tree: with mbtree=0 every run matched; the frames it was given matched every time), and
 *  192 x 108 and 224 x 126 did too; at 256 x 144 each of 3 commands gave one picture in 12 runs (the lab PC, 2 Dec 2026). Those cases failed on the encoder
 *  alone, by up to mean 3.63 and max 21. */
const MINI = { width: 256, height: 144, fps: 30 } as const;
/** A MINI case's budget, far over what one takes: 8 to 13 s on the lab PC, zoom-x10 18 s (2 Dec 2026). CI's macOS runner took about 5 times the lab PC's time
 *  for the 640 x 360 cases. */
const MINI_CASE_MS = 240_000;
/** The photo zoomed past its pixels in the MINI frame: zoomed 1 to 3, its box peaks at 768 x 576, 8 times past it (1920 x 1440 is 4.8 times past a 400 x 300
 *  photo in the 640 x 360 frame). Even sides: testsrc2 draws the JPEG in YUV 4:2:0, which rounds an odd side down. */
const PAST: readonly [number, number] = [96, 72];
const pastPixels = (motion: Motion) => ({
  photo: PAST,
  motion: { ...motion, zoom: [1, 3] as const },
  canvas: MINI,
  frames: [0, 15, 29],
  timeoutMs: MINI_CASE_MS,
});

const PIXEL_CASES: readonly PixelCase[] = [
  {
    name: "neither",
    what: "a photo bigger than the frame, Fit cover, no zoom and no turn",
    photo: [1600, 1200],
    motion: { zoom: [1, 1] },
    frames: [0, 29],
  },
  {
    name: "zoom",
    what: "a photo that zooms in, 1 to 1.6 (the biggest zoom on its last frame)",
    photo: [1600, 1200],
    motion: { zoom: [1, 1.6] },
    frames: [0, 29],
  },
  {
    name: "turn",
    what: "a photo that turns 0 to 25 degrees in a fixed box",
    photo: [1600, 1200],
    motion: { zoom: [1, 1], turn: [0, 25] },
    frames: [0, 29],
  },
  {
    name: "both",
    what: "a photo that zooms out from 2 (the biggest zoom on its first frame) while it turns 0 to 20 degrees",
    photo: [1600, 1200],
    motion: { zoom: [2, 1], turn: [0, 20] },
    frames: [0, 15, 29],
  },
  {
    name: "smaller-than-frame",
    what: "a photo shown smaller than the frame (its box grows from 0.25 to 0.35 of it): shrunk to its box, never enlarged to the frame",
    photo: [1600, 1200],
    motion: { zoom: [0.25, 0.35], turn: [0, 10] },
    frames: [0, 29],
  },
  {
    name: "past-original",
    what: "a 96 x 72 photo zoomed past its own pixels, 1 to 3, in a 256 x 144 frame (its box 768 x 576): held at its largest box, as the export always drew it",
    ...pastPixels({ zoom: [1, 3] }),
  },
  {
    // Never red on the capped code of db4a9d18, which kept a turning photo's largest box (the turn resamples the copy): red where that cap reaches it too.
    name: "past-original-turned",
    what: "a 96 x 72 photo zoomed past its own pixels, 1 to 3, while it turns 0 to 10 degrees, in a 256 x 144 frame (its box 768 x 576)",
    ...pastPixels({ zoom: [1, 3], turn: [0, 10] }),
  },
  {
    name: "zero-turn",
    what: "Rotate keyframes that stay at 0 degrees",
    photo: [1600, 1200],
    motion: { zoom: [1, 1.2], turn: [0, 0] },
    frames: [0, 29],
  },
  {
    name: "full-turn",
    what: "a full turn, 0 to 360 degrees",
    photo: [1600, 1200],
    motion: { zoom: [1, 1.2], turn: [0, 360] },
    frames: [0, 15, 29],
  },
  {
    // In the 640 x 360 frame a 1600 x 1200 photo zoomed 10 times had every frame of 0.27.0's recipe pre-scale the photo to 6400 x 4800 and run the per-pixel
    // aperture over it: the case took 773 s on CI's Linux runner and over 900 s on its Windows and macOS ones (art-daddy/artdaddy#85, 2 Dec 2026). Here the box
    // peaks at 2560 x 1920, 6.4 times past the photo's pixels, over 6 frames (with 10 it took 27 s on the lab PC).
    name: "zoom-x10",
    what: "an extreme zoom, 1 to 10, of a 400 x 300 photo in a 256 x 144 frame (its box 2560 x 1920 at the peak)",
    photo: [400, 300],
    motion: { zoom: [1, 10] },
    canvas: MINI,
    clipFrames: 6,
    frames: [0, 3, 5],
    timeoutMs: MINI_CASE_MS,
  },
  {
    name: "tiny",
    what: "a tiny photo (32 x 24) that zooms and turns",
    photo: [32, 24],
    motion: { zoom: [1, 1.5], turn: [0, 15] },
    frames: [0, 15, 29],
  },
  {
    name: "portrait",
    what: "a portrait photo (900 x 1600) in a landscape frame, Fit cover, zooming and turning",
    photo: [900, 1600],
    motion: { zoom: [1, 1.4], turn: [0, 12] },
    frames: [0, 29],
  },
  {
    name: "odd-png",
    what: "an odd-sized PNG (31 x 23, as encoded) zoomed 1 to 1.5: its shape is kept (the cap rounded it down to 30 x 22, and it covered the frame 4 rows shorter)",
    photo: [31, 23],
    png: true,
    motion: { zoom: [1, 1.5] },
    frames: [0, 29],
  },
  {
    name: "odd-crop",
    what: "a 100 x 75 PNG cropped to an odd width (99 of its columns) zoomed 1 to 3 in a 256 x 144 frame: its shape is kept",
    photo: [100, 75],
    png: true,
    motion: { zoom: [1, 3], crop: { left: 0.01 } },
    canvas: MINI,
    frames: [0, 29],
    timeoutMs: MINI_CASE_MS,
  },
  {
    name: "grade",
    what: "a colour grade on a 96 x 72 photo zoomed 1 to 3 in a 256 x 144 frame (its box 768 x 576): the grade runs on the copy at the size it always ran at",
    ...pastPixels({ zoom: [1, 3], grade: { contrast: 1.3, saturation: 1.4 } }),
  },
  {
    // The review's own case, at its own size (2 Dec 2026: with the copy stopped at 400 x 300 this blur came out 4.8 times as wide, mean error 35): the one case of a
    // photo zoomed past its pixels kept in the 640 x 360 frame, as the guard for that report.
    name: "review-blur",
    what: "blur on a 400 x 300 photo zoomed 1 to 3 in the 640 x 360 frame (its box 1920 x 1440): the review's case",
    photo: [400, 300],
    motion: { zoom: [1, 3], effects: [{ type: "blur" }] },
    frames: [0, 15, 29],
  },
  // Every video effect of the registry (effectRegistry.ts, from the bundled contract), on a photo zoomed past its own pixels, as the review's blur was: an effect
  // runs on the copy, so its result depends on the copy's size (a blur's radius is in pixels).
  ...typesFor("video").map((type): PixelCase => ({
    name: `effect-${type}`,
    what: `${type} on a 96 x 72 photo zoomed 1 to 3 in a 256 x 144 frame (its box 768 x 576): the effect runs on the copy at the size it always ran at`,
    ...pastPixels({
      zoom: [1, 3],
      effects: [{ type, ...(type === "custom" ? { params: { expr: "boxblur=2" } } : {}) }],
    }),
    // Grain is noise on every plane, the picture's alpha too: the per-pixel aperture of 0.27.0's recipe keeps that noisy alpha, the zoom mask (lean_zoom,
    // shipped before this change, which held such a photo already) replaces it, so the two differ by the grain's own size (mean 4.02 in the 640 x 360 frame,
    // 2 Dec 2026) whatever the copy. The clip door has no mask; the whole timeline is compared with the mask off, which isolates the hold.
    ...(type === "grain" ? { noZoomMask: true as const } : {}),
  })),
];

/** A 640 x 360 case's time budget. The slowest of those left took 219 s on CI's macOS runner (the review's blur, then effect-blur; portrait 155 s; 2 Dec 2026), the
 *  frames before running 0.27.0's recipe. */
const PIXEL_CASE_MS = 600_000;

describe("art-daddy/backlog#315: a photo's frames are the frames the export made before the shrink", () => {
  // The frames before the shrink are made on the same machine, by this build with the photo switch off: 0.27.0's recipe (the picture read for every frame, a zoom
  // pre-scaled to its largest box), which is what staging exported for every case here (with the switch off no plan moved: exportFullGuard.test.ts). Frozen
  // references from the lab PC did not travel: the first CI run (PR #85, 1 Dec 2026) found the Windows runner a few levels off them on five cases with the
  // lab PC's own ffmpeg, while the Linux runner matched them to the bit.
  // The encoder is held the same for both: the dialog picks x264's faster preset, a chip or a gentler rung from its estimate, which learns from the exports
  // this file has already run (on 2 Dec a slow 0.27.0 render of the 10x zoom put the next export of it on the faster preset, 3% less detail).
  const ENCODER_FLAGS = ["faster_x264", "chip_default", "plan_rung"] as const;
  beforeAll(() => {
    for (const flag of ENCODER_FLAGS) __setExportFlag(flag, false);
  });
  afterAll(() => {
    for (const flag of ENCODER_FLAGS) __setExportFlag(flag, true);
  });
  afterEach(() => {
    __setExportFlag("lean_stills", true);
    __setExportFlag("lean_zoom", true);
  });
  const seen = new Map<string, Picture>();
  for (const c of PIXEL_CASES) {
    it(
      `${c.name}: ${c.what}`,
      async () => {
        useExportJob.setState({ engine: "auto" });
        const canvas = c.canvas ?? SMALL;
        const ctx = await project(`pix-${c.name}`, canvas);
        const id = await placePhoto(
          ctx,
          await pictureOf(c),
          0,
          c.clipFrames ?? CLIP_FRAMES,
          c.motion,
        );
        __setExportFlag("lean_stills", false);
        const before = await exportWhole(ctx, `${c.name}-before`);
        __setExportFlag("lean_stills", true);
        if (c.noZoomMask) __setExportFlag("lean_zoom", false);
        const doors: [string, string][] = [
          ["whole timeline", await exportWhole(ctx, c.name)],
          ["clip on its own", await exportClip(ctx, id)],
        ];
        const failed: string[] = [];
        for (const n of c.frames) {
          const was = await frame(before, n, canvas.width, canvas.height);
          const wasBlocks = pool(was, BLOCK);
          for (const [door, file] of doors) {
            const size = await probe(file);
            expect([size.width, size.height], door).toEqual([canvas.width, canvas.height]);
            const full = await frame(file, n, canvas.width, canvas.height);
            if (KEEP) {
              await fsp.mkdir(KEEP, { recursive: true });
              writeFileSync(path.join(KEEP, `${c.name}@${n}.before.png`), encodePng(was));
              writeFileSync(
                path.join(KEEP, `${c.name}@${n}.${door.split(" ")[0]}.png`),
                encodePng(full),
              );
            }
            const blocks = pool(full, BLOCK);
            if (door === "whole timeline") seen.set(`${c.name}@${n}`, blocks);
            const d = difference(blocks, wasBlocks);
            const label = `${c.name}@${n} through the ${door}`;
            console.log(`[backlog#315] ${label}: ${told(d)}`);
            if (!within(d, TOLERANCE)) failed.push(`${label}: ${told(d)}`);
          }
        }
        expect(failed, `allowed mean ${TOLERANCE.mean}, max ${TOLERANCE.max}`).toEqual([]);
      },
      c.timeoutMs ?? PIXEL_CASE_MS,
    );
  }

  it("a photo that moves is exported at its own moment: its first and last frames differ", () => {
    for (const c of PIXEL_CASES.filter(
      (p) => p.motion.zoom[0] !== p.motion.zoom[1] || p.motion.turn?.[1],
    )) {
      const a = seen.get(`${c.name}@${c.frames[0]}`);
      const b = seen.get(`${c.name}@${c.frames[c.frames.length - 1]}`);
      if (!a || !b) continue;
      expect(difference(a, b).max, c.name).toBeGreaterThan(TOLERANCE.max * 4);
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------
// 2. The copy: the one frame a held photo keeps, as ffmpeg makes it
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------

/** The size of the frame a held picture repeats: the plan's own chain for that input, from the file up to its repeat, run by ffmpeg and read back with showinfo. */
async function heldCopy(plan: RenderPlan, input: number): Promise<[number, number]> {
  const head = `[${input}:v]`;
  const chain = plan.filterComplex.split(";").find((c) => c.startsWith(head));
  expect(chain, `the chain of input ${input}`).toBeDefined();
  const repeat = chain!.indexOf(",loop=loop=-1:size=1:start=0");
  expect(repeat, "the picture is held: its chain repeats one frame").toBeGreaterThan(0);
  const inputs = plan.args.flatMap((a, i) => (a === "-i" ? [plan.args[i + 1]] : []));
  const file = inputs[input];
  const r = await nodeRunner.run("ffmpeg", [
    ...["-hide_banner", "-nostdin", "-v", "info", "-i", file],
    ...[
      "-vf",
      `${chain!.slice(head.length, repeat)},showinfo`,
      "-frames:v",
      "1",
      "-f",
      "null",
      "-",
    ],
  ]);
  expect(r.code, r.stderr.slice(-1500)).toBe(0);
  const shown = parseShowinfo(r.stderr);
  expect(shown.length).toBeGreaterThan(0);
  return [shown[0].width, shown[0].height];
}

/** The size the export makes of the same picture when it reads it for every frame (0.27.0's recipe, `plan` built without holding it): its chain from the file
 *  through the zoom's pre-scale, run the same way. A held picture's copy must be exactly this: the size every effect, grade and turn after it has always run at. */
async function readEveryFrame(plan: RenderPlan, input: number): Promise<[number, number]> {
  const head = `[${input}:v]`;
  const chain = plan.filterComplex.split(";").find((c) => c.startsWith(head));
  expect(chain, `the chain of input ${input}`).toBeDefined();
  expect(chain!.includes("loop=loop=-1"), "the picture is read for every frame").toBe(false);
  const preScale = /scale=w=\d+:h=\d+:force_original_aspect_ratio=\w+:force_divisible_by=2/.exec(
    chain!,
  );
  expect(preScale, "its chain pre-scales the picture for its zoom").not.toBeNull();
  const inputs = plan.args.flatMap((a, i) => (a === "-i" ? [plan.args[i + 1]] : []));
  const r = await nodeRunner.run("ffmpeg", [
    ...["-hide_banner", "-nostdin", "-v", "info", "-i", inputs[input]],
    ...["-vf", `${chain!.slice(head.length, preScale!.index + preScale![0].length)},showinfo`],
    ...["-frames:v", "1", "-f", "null", "-"],
  ]);
  expect(r.code, r.stderr.slice(-1500)).toBe(0);
  const shown = parseShowinfo(r.stderr);
  expect(shown.length).toBeGreaterThan(0);
  return [shown[0].width, shown[0].height];
}

/** The copy staging's own code makes of the 31 x 23 PNG zoomed 1 to 1.5: its chain read for every frame, and its whole timeline's held copy, both 186 x 138 with
 *  the product files at origin/staging 39c21aed (2 Dec 2026). */
const ODD_PNG_COPY: [number, number] = [186, 138];

describe("art-daddy/backlog#315: the copy a held photo keeps", () => {
  // The copy is the size the export always drew the picture from (its fit, or its zoom's largest box): shrunk once when the photo is bigger, and never
  // capped at the photo's own size when it is smaller, because every effect, grade and turn after it runs at that size (the review of 2 Dec 2026: a blur on
  // a 400 x 300 photo zoomed 1 to 3 came out 4.8 times as wide with the copy stopped at 400 x 300). Each case is also checked against the size the same
  // export makes when it reads the picture for every frame.
  const cases: {
    name: string;
    photo: [number, number];
    png?: true;
    motion: Motion;
    copy: (c: [number, number]) => void;
  }[] = [
    {
      // 1.6 times a 640 x 360 frame is a 1024 x 576 box; covered by a 4:3 photo, 1024 x 768. Smaller than the photo: shrunk to exactly that.
      name: "a photo bigger than its largest box is shrunk to it",
      photo: [1600, 1200],
      motion: { zoom: [1, 1.6] },
      copy: (c) => expect(c).toEqual([1024, 768]),
    },
    {
      name: "a turning photo bigger than its largest box is shrunk to it",
      photo: [1600, 1200],
      motion: { zoom: [1, 1.6], turn: [0, 10] },
      copy: (c) => expect(c).toEqual([1024, 768]),
    },
    {
      // Its largest box is 0.35 of the frame (224 x 126, covered at 224 x 168): never the frame's 640 x 480.
      name: "a photo shown smaller than the frame is shrunk to its own box, not the frame",
      photo: [1600, 1200],
      motion: { zoom: [0.25, 0.35] },
      copy: (c) => expect(c).toEqual([224, 168]),
    },
    {
      // 3 times the frame is a 1920 x 1080 box, covered at 1920 x 1440.
      name: "a photo zoomed past its own pixels is held at its largest box, where the export always drew it from",
      photo: [400, 300],
      motion: { zoom: [1, 3] },
      copy: (c) => expect(c).toEqual([1920, 1440]),
    },
    {
      name: "the same photo with a blur is held at that box too: the blur runs at the size it always ran at",
      photo: [400, 300],
      motion: { zoom: [1, 3], effects: [{ type: "blur" }] },
      copy: (c) => expect(c).toEqual([1920, 1440]),
    },
    {
      name: "a turning photo zoomed past its own pixels is held at its largest box",
      photo: [400, 300],
      motion: { zoom: [1, 3], turn: [0, 10] },
      copy: (c) => expect(c).toEqual([1920, 1440]),
    },
    {
      name: "an extreme zoom (10x) is held at its largest box",
      photo: [1600, 1200],
      motion: { zoom: [1, 10] },
      copy: (c) => expect(c).toEqual([6400, 4800]),
    },
    {
      // The box the export gives this tiny photo at the zoom's peak, as staging 22d29892 made it (192 x 144; the code with the cap kept 32 x 24).
      name: "a tiny photo is held at its largest box",
      photo: [32, 24],
      motion: { zoom: [1, 1.5] },
      copy: (c) => expect(c).toEqual([192, 144]),
    },
    {
      // 1.4 times the frame is 896 x 504; a 9:16 photo covers it at 896 x 1593 (made even: 896 x 1594), under its own 900 x 1600.
      name: "a portrait photo in a landscape frame is shrunk to the box it covers",
      photo: [900, 1600],
      motion: { zoom: [1, 1.4] },
      copy: (c) => {
        expect(c[0]).toBe(896);
        expect(c[1]).toBeGreaterThanOrEqual(1592);
        expect(c[1]).toBeLessThanOrEqual(1600);
      },
    },
    {
      // Its box at the zoom's peak, as staging makes it of this picture (pinned below from staging's own code); the cap had held it at its sides rounded down to
      // even and scaled every frame from that, which changed its covered size (the review: 470 rows instead of 474 at a width of 640).
      name: "an odd-sized PNG (31 x 23) is held at the box the export always made of it",
      photo: [31, 23],
      png: true,
      motion: { zoom: [1, 1.5] },
      copy: (c) => expect(c).toEqual(ODD_PNG_COPY),
    },
    {
      // 399 x 300 after the crop, covered at 1920 x 1444 (staging's own code, origin/staging 39c21aed); the cap had held 400 x 300.
      name: "a PNG cropped to an odd width (399 x 300) is held at the box the export always made of it",
      photo: [400, 300],
      png: true,
      motion: { zoom: [1, 3], crop: { left: 0.0025 } },
      copy: (c) => expect(c).toEqual([1920, 1444]),
    },
  ];
  for (const c of cases) {
    it(
      c.name,
      async () => {
        const ctx = await project(`copy-${c.name.slice(0, 24).replace(/\W+/g, "-")}`, SMALL);
        await placePhoto(ctx, await pictureOf(c), 0, CLIP_FRAMES, c.motion);
        const loaded = await loadForRender(ctx, "working");
        expect(loaded.ok).toBe(true);
        if (!loaded.ok) return;
        const out = joinPath(ROOT, "copy.mp4");
        const range = { from: 0, to: CLIP_FRAMES };
        // Both doors: the whole timeline's lean build and a clip on its own; and the same clip read for every frame, as before.
        const whole = await buildLeanRenderCommand(ctx, loaded.seconds, out, {
          engine: "file-sequence-v1",
        });
        const clip = buildRenderCommand(loaded.seconds, out, { range, holdPictures: true });
        const before = await readEveryFrame(buildRenderCommand(loaded.seconds, out, { range }), 0);
        console.log(`[backlog#315] copy ${c.name}: read for every frame ${before.join(" x ")}`);
        for (const [door, plan] of [
          ["whole timeline", whole],
          ["clip on its own", clip],
        ] as const) {
          const copy = await heldCopy(plan, 0);
          console.log(`[backlog#315] copy ${c.name}: held ${copy.join(" x ")} through the ${door}`);
          expect(copy, "the copy is the size the export made before it was held").toEqual(before);
          c.copy(copy);
        }
      },
      120_000,
    );
  }
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------
// 3. The guards (art-daddy/backlog#220, rule 4): a 4K project with a 48-megapixel photo that turns and zooms for 10 s, and 20 of them in a row
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------

const UHD = { width: 3840, height: 2160, fps: 30 } as const;
const PHOTO_SECONDS = 10;
/** A phone photo held at twice the frame and turned, as a Ken Burns move does (rotatedPhotos.smoke.e2e.ts): zoom out 2 to 1, turn 0 to 12 degrees. */
const KEN_BURNS: Motion = { zoom: [2, 1], turn: [0, 12] };

/** A 48-megapixel photo (8000 x 6000) with fine detail everywhere, as a phone writes one; then `n - 1` more with the same pixels and other bytes (a JPEG
 *  comment after its first marker), so the library keeps `n` distinct files and the export opens and decodes each of them, as it would `n` photos. */
async function photos48(n: number): Promise<string[]> {
  const first = joinPath(FIXTURES, "photo48_8000x6000.jpg");
  if (!(existsSync(first) && statSync(first).size > 0))
    await ff([
      ...["-y", "-f", "lavfi", "-i", "testsrc2=s=8000x6000:d=1,noise=alls=24:allf=u"],
      ...["-frames:v", "1", "-q:v", "3", first],
    ]);
  const bytes = readFileSync(first);
  const files = [first];
  for (let k = 1; k < n; k++) {
    const file = joinPath(FIXTURES, `photo48_8000x6000-${k}.jpg`);
    if (!existsSync(file)) {
      const note = Buffer.from(`artdaddy photo ${k}`);
      const segment = Buffer.concat([
        Buffer.from([0xff, 0xfe, (note.length + 2) >> 8, (note.length + 2) & 0xff]),
        note,
      ]);
      writeFileSync(file, Buffer.concat([bytes.subarray(0, 2), segment, bytes.subarray(2)]));
    }
    files.push(file);
  }
  return files;
}

interface GraphRun {
  /** From the start of the build (the export's probes included) to ffmpeg's start. */
  buildMs: number;
  /** ffmpeg's own peak memory, MiB. */
  peakMiB: number;
  /** From ffmpeg's start to the first and to the last frame out of the graph. */
  firstFrameMs: number;
  lastFrameMs: number;
  /** How many photos the measured ffmpeg opened. */
  inputs: number;
  /** Under a memory cap (CAP_MB): the job's peak, and whether the cap refused ffmpeg memory (then the run is cut short and `frames` says how far it got). */
  cap?: { peakMiB: number; hit: boolean };
  frames: number;
  /** What the plan's lean paths did, how long each probe of the build took, and whether the measured graph pays a per-pixel aperture (geq) on every frame:
   *  the export's own record of why a run was slow. */
  lean: { ran: string[]; kept: string[] } | null;
  probesMs: number[];
  aperture: boolean;
}

/** What the Export dialog builds for the whole timeline (the lean paths and their probes) and runs first, by ffmpeg with the graph's picture going to a null
 *  sink instead of the encoder, for its first `frames` frames. `auto` is the engine the dialog picks by itself: for a picture over 2560 x 1440 the streamed
 *  one, whose first part (at most a minute of the timeline, its own ffmpeg) is what is run. `standard` is one ffmpeg for every photo (the shape a 1080p
 *  project and every Standard export take). `clip` is a clip on its own (exportItems.ts: its span, the photo switch without the other lean paths). The
 *  encoder is left out on purpose: it is the same whatever the graph does, and its look-ahead would hide when the graph's first frame came. */
async function graphRun(
  ctx: ClientToolContext,
  runs: Metered[],
  frames: number,
  door: "auto" | "standard" | "clip" = "auto",
): Promise<GraphRun> {
  const started = performance.now();
  const loaded = await loadForRender(ctx, "working");
  expect(loaded.ok).toBe(true);
  if (!loaded.ok) throw new Error("not loaded");
  const cwd = joinPath(ROOT, `graph-${Math.random().toString(36).slice(2)}`);
  await fsp.mkdir(cwd, { recursive: true });
  const out = joinPath(cwd, "out.mp4");
  const plan =
    door === "clip"
      ? buildRenderCommand(loaded.seconds, out, {
          engine: "file-sequence-v1",
          range: { from: 0, to: frames },
          holdPictures: true,
        })
      : await buildLeanRenderCommand(ctx, loaded.seconds, out, {
          engine: door === "auto" ? "auto" : "file-sequence-v1",
        });
  let args: string[];
  let written: { name: string; content: string }[];
  if (plan.transport) {
    // The streamed engine: its parts' graphs are already staged files of the plan, and the first part is the ffmpeg that renders the first frames.
    written = plan.assFiles;
    args = [...(plan.steps?.[0]?.args ?? [])];
  } else {
    const staged = graphFromFile(plan.args, plan.assFiles, "graph.ffgraph", true);
    written = staged.files;
    args = staged.args;
  }
  for (const file of written) await fsp.writeFile(path.join(cwd, file.name), file.content);
  const graphName = args[args.indexOf("-/filter_complex") + 1];
  const graphText = written.find((file) => file.name === graphName)?.content ?? "";
  expect(graphText.length, "the measured graph was found").toBeGreaterThan(0);
  const map = args.indexOf("-map");
  expect(map).toBeGreaterThan(0);
  args = [...args.slice(0, map + 2), "-frames:v", String(frames), "-f", "null", "-"];
  const inputs = args.filter((a) => a === "-i").length;
  const buildMs = performance.now() - started;
  const before = runs.length;
  const r = await ctx.runner.run("ffmpeg", args, undefined, cwd);
  const run = runs[before];
  expect(run?.role).toBe("render");
  const reached = Math.max(0, ...[...r.stdout.matchAll(/^frame=(\d+)/gm)].map((m) => Number(m[1])));
  if (!run.cap?.hit) {
    expect(r.code, r.stderr.slice(-1500)).toBe(0);
    expect(reached, "the frames asked for left the graph").toBe(frames);
  }
  return {
    buildMs,
    peakMiB: Math.round((run.peakKiB ?? NaN) / 1024),
    firstFrameMs: run.firstPictureMs ?? NaN,
    lastFrameMs: run.wallMs,
    inputs,
    ...(run.cap ? { cap: run.cap } : {}),
    frames: reached,
    lean: plan.lean ? { ran: [...plan.lean.ran], kept: [...plan.lean.kept] } : null,
    probesMs: runs
      .slice(0, before)
      .filter((p) => p.role === "probe")
      .map((p) => Math.round(p.wallMs)),
    aperture: graphText.includes("geq="),
  };
}

/** A 4K project of `n` photos in a row, each PHOTO_SECONDS long, with `motion`. */
async function reel4k(name: string, n: number, motion: Motion, runs: Metered[]) {
  const ctx = await project(name, UHD, runs);
  const files = await photos48(n);
  const ids: string[] = [];
  for (let k = 0; k < n; k++)
    ids.push(
      await placePhoto(ctx, files[k], k * PHOTO_SECONDS * UHD.fps, PHOTO_SECONDS * UHD.fps, motion),
    );
  return { ctx, ids };
}

/** The graph's first second (30 frames): where every photo's input is opened and its first frame made, which is where the memory peaks. */
const GUARD_FRAMES = 30;

interface Budget {
  peakMiB: number;
}
/** Budgets with a margin over what was measured (art-daddy/backlog#220, rule 4: a CI runner's from its own runs, PR #85). The dialog's engine runs each part's
 *  graph on one thread and decodes each picture on one, so ffmpeg's memory is nearly the same on every machine; the times are not.
 *    lab PC (Windows, 16 logical processors, busy with other workers' jobs; each ffmpeg alone under a 12 GB cap), 1 Dec 2026:
 *      one photo: this change 1628-1629 MiB, its first frame 3.2-7.7 s after the build began (five runs); the code before 2106-2107 MiB, 6.1 and 7.6 s.
 *      20 photos: this change 5868-5869 MiB (the first part opens 5 of them), 21.2-28.2 s (five runs); the code before 11095 MiB, 50.6 and 65.7 s.
 *    CI, two runs each: ubuntu-22.04 one 1639-1656 MiB, 2.6 and 3.4 s; twenty 5871-5885 MiB, 15.2 and 27.6 s.
 *                       windows-latest one 1627-1629 MiB, 3.4 and 2.6 s; twenty 5866-5869 MiB, 18.1 and 15.2 s.
 *                       macos-15 (arm64, 3 processors, 7 GB: twenty skipped), one run: one 1548 MiB, 4.2 s.
 *  The memory budgets sit between this change and the code before, on every machine: they are what fails the code before. The first frame's time is
 *  FIRST_FRAME_SHARE's. Any other machine gets the lab PC's. */
const BUDGETS: Record<"lab" | "linux" | "win32" | "darwin", { one: Budget; twenty: Budget }> = {
  lab: { one: { peakMiB: 1900 }, twenty: { peakMiB: 7000 } },
  linux: { one: { peakMiB: 1900 }, twenty: { peakMiB: 7000 } },
  win32: { one: { peakMiB: 1900 }, twenty: { peakMiB: 7000 } },
  darwin: { one: { peakMiB: 1900 }, twenty: { peakMiB: 7000 } },
};
const RUNNER =
  process.env.CI && process.platform in BUDGETS
    ? (process.platform as keyof typeof BUDGETS)
    : "lab";
const BUDGET = BUDGETS[RUNNER];
/** When the first frame leaves the graph, as a share of the whole run, both counted from when the build began. #68's bug made the first frame wait for
 *  the frames made ahead (minutes): it left near the run's end, a share near 1. A share compares the run with itself, so a busy PC slows both ends of it:
 *  the release lanes of 0.30.0 to 0.32.1, quiet and busy, measured one photo 0.03-0.06 and twenty 0.13-0.29, the 0.26 and 0.29 in the two 0.31.0 runs
 *  that took 42.4 s and 46.6 s and failed the fixed 40 s budget this replaced (art-daddy/backlog#563). The shrink's own gain (the code before took about 2.4 times as
 *  long) was never this rule's to catch: the memory budgets catch the code before. */
const FIRST_FRAME_SHARE = 0.5;
const firstFrameShare = (r: { buildMs: number; firstFrameMs: number; lastFrameMs: number }) =>
  (r.buildMs + r.firstFrameMs) / (r.buildMs + r.lastFrameMs);
/** The first part of the streamed export of 20 such photos opens five of them, several GB: a machine with less than this is not asked to (macOS CI has 7 GB). */
const TWENTY_NEEDS_BYTES = 14 * 2 ** 30;

describe("art-daddy/backlog#315 guards: 4K, 48-megapixel photos that turn and zoom, as the Export dialog exports them", () => {
  it("one photo for 10 s: its first frame leaves the graph within budget, and ffmpeg's peak memory is under budget", async () => {
    const runs: Metered[] = [];
    const { ctx } = await reel4k("guard-1", 1, KEN_BURNS, runs);
    const r = await graphRun(ctx, runs, GUARD_FRAMES);
    console.log(`[backlog#315] guard one photo: ${JSON.stringify({ ...r, RUNNER })}`);
    expect(r.inputs).toBe(1);
    expect(r.peakMiB).toBeLessThan(BUDGET.one.peakMiB);
    expect(firstFrameShare(r), "the first frame's share of the run").toBeLessThan(
      FIRST_FRAME_SHARE,
    );
    expect(r.cap?.hit ?? false, "ffmpeg was refused memory by the cap").toBe(false);
  }, 1_200_000);

  const small = os.totalmem() < TWENTY_NEEDS_BYTES;
  if (small)
    console.log(
      `[backlog#315] guard 20 photos SKIPPED: ${(os.totalmem() / 2 ** 30).toFixed(1)} GiB here, it needs ${TWENTY_NEEDS_BYTES / 2 ** 30} GiB`,
    );
  it.skipIf(small)(
    "20 such photos in a row (200 s): the first part of the streamed export, which holds the first of them, keeps its first frame and its peak memory within budget",
    async () => {
      const runs: Metered[] = [];
      const { ctx } = await reel4k("guard-20", 20, KEN_BURNS, runs);
      const r = await graphRun(ctx, runs, GUARD_FRAMES);
      console.log(`[backlog#315] guard 20 photos: ${JSON.stringify({ ...r, RUNNER })}`);
      // At 4K the dialog's engine is the streamed one: parts of at most a minute, each its own ffmpeg one after another, so this part opens a few of the 20.
      expect(r.inputs).toBeGreaterThan(1);
      expect(r.inputs).toBeLessThan(20);
      expect(r.peakMiB).toBeLessThan(BUDGET.twenty.peakMiB);
      expect(firstFrameShare(r), "the first frame's share of the run").toBeLessThan(
        FIRST_FRAME_SHARE,
      );
      expect(r.cap?.hit ?? false, "ffmpeg was refused memory by the cap").toBe(false);
    },
    1_500_000,
  );
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------
// 4. The measurements of the pull request (opt in: ARTDADDY_SHRINK_MEASURE=<scenario>,...). A scenario is <shape>-<door>-<zoom>:
//    shape  s<n>: n photos, exported in full;  g<n>: n photos, the graph's first 60 frames to a null sink (graphRun)
//    door   for s: whole: the Export dialog's whole timeline on Standard (one ffmpeg);  clip: one clip on its own;  stream: the streamed engine's parts
//           run one after another into files, then its final encode (what Automatic picks over 2560 x 1440; the app pipes them instead)
//           for g: auto: the dialog's own engine (at 4K the streamed one: its first part);  standard: one ffmpeg for every photo;  clip: a clip on its own
//    zoom   z20: 2 -> 1 (KEN_BURNS);  z14: 1 -> 1.4;  c20: KEN_BURNS with Fit contain (no per-pixel aperture: a cover zoom's clip on its own pays
//           0.27.0's per-pixel aperture on every frame, art-daddy/backlog#293, which this change does not touch).  Every photo also turns 0 -> 12 degrees.
// Rows go to REPORT/measurements.jsonl (ARTDADDY_SHRINK_REPORT moves it), with ARTDADDY_SHRINK_HEAD naming the code that ran. Run one at a time, on a
// quiet PC, under ARTDADDY_SHRINK_CAP_MB: twenty such photos in one graph took 22 GB and more on 1 Dec 2026.
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------

/** The node process's own resident size, sampled while `work` runs: the app's side of an export in this lane. */
async function sampledRss<T>(work: () => Promise<T>): Promise<{ value: T; peakRss: number }> {
  let peakRss = process.memoryUsage().rss;
  const timer = setInterval(() => {
    peakRss = Math.max(peakRss, process.memoryUsage().rss);
  }, 100);
  try {
    const value = await work();
    return { value, peakRss: Math.max(peakRss, process.memoryUsage().rss) };
  } finally {
    clearInterval(timer);
  }
}

async function exportStreamed(ctx: ClientToolContext, name: string): Promise<void> {
  const loaded = await loadForRender(ctx, "working");
  expect(loaded.ok).toBe(true);
  if (!loaded.ok) return;
  const cwd = joinPath(ROOT, `${name}-job`);
  await fsp.mkdir(cwd, { recursive: true });
  const plan = await buildLeanRenderCommand(ctx, loaded.seconds, joinPath(cwd, `${name}.mp4`), {
    engine: "partition-pipes-v1",
  });
  expect(plan.transport).toBe("partition-pipes-v1");
  for (const file of plan.assFiles) await fsp.writeFile(path.join(cwd, file.name), file.content);
  for (const step of plan.steps ?? []) {
    const r = await ctx.runner.run("ffmpeg", step.args, undefined, cwd);
    expect(r.code, r.stderr.slice(-2000)).toBe(0);
  }
  const r = await ctx.runner.run("ffmpeg", plan.args, undefined, cwd);
  expect(r.code, r.stderr.slice(-2000)).toBe(0);
}

describe.skipIf(MEASURE.length === 0)("art-daddy/backlog#315 measurements", () => {
  for (const scenario of MEASURE) {
    it(
      scenario,
      async () => {
        const [shape, door, zoomName] = scenario.split("-");
        const n = Number(shape.slice(1));
        const motion: Motion =
          zoomName === "z14"
            ? { zoom: [1, 1.4], turn: [0, 12] }
            : zoomName === "c20"
              ? { ...KEN_BURNS, fit: "contain" }
              : KEN_BURNS;
        const runs: Metered[] = [];
        const { ctx, ids } = await reel4k(scenario, n, motion, runs);
        useExportJob.setState({ engine: "file-sequence-v1" });
        const t0 = performance.now();
        const { peakRss, value } = await sampledRss(async (): Promise<unknown> => {
          if (shape.startsWith("g"))
            return graphRun(ctx, runs, 60, door as "auto" | "standard" | "clip");
          if (door === "whole") return exportWhole(ctx, scenario);
          if (door === "stream") return exportStreamed(ctx, scenario);
          return exportClip(ctx, ids[0]);
        });
        const renders = runs.filter((r) => r.role === "render");
        const probes = runs.filter((r) => r.role === "probe");
        const row = {
          scenario,
          at: new Date().toISOString(),
          head: process.env.ARTDADDY_SHRINK_HEAD ?? "",
          totalMs: Math.round(performance.now() - t0),
          appPeakRssMiB: Math.round(peakRss / 2 ** 20),
          ...(shape.startsWith("g") ? { graph: value } : {}),
          renders: renders.map((r) => ({
            startMs: Math.round(r.startedAt - t0),
            firstPictureMs: r.firstPictureMs === null ? null : Math.round(r.firstPictureMs),
            wallMs: Math.round(r.wallMs),
            peakMiB: r.peakKiB === null ? null : Math.round(r.peakKiB / 1024),
            code: r.code,
            ...(r.cap ? { cap: r.cap } : {}),
          })),
          probes: {
            count: probes.length,
            peakMiB: Math.max(0, ...probes.map((p) => Math.round((p.peakKiB ?? 0) / 1024))),
            lastEndMs: Math.round(Math.max(0, ...probes.map((p) => p.startedAt + p.wallMs - t0))),
          },
        };
        console.log(`[b315] ${JSON.stringify(row)}`);
        await fsp.mkdir(REPORT, { recursive: true });
        await fsp.appendFile(path.join(REPORT, "measurements.jsonl"), `${JSON.stringify(row)}\n`);
      },
      6 * 3600_000,
    );
  }
});
