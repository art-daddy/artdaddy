// QA of art-daddy/artdaddy#85 (art-daddy/backlog#315): each photo is decoded once and fitted once, in every export door. Written by the QA worker, not the
// builder, whose own cases are photoShrink.smoke.e2e.ts. Judged on what ffmpeg makes, never on the graph's text.
//
// What a person meets that the builder's file does not cover:
//   - phone photos turned by their EXIF orientation (6 and 8, stored landscape and stored portrait) that zoom and turn: exported UPRIGHT through the
//     whole-timeline door and the clip door, with the frames the export made with the photo switch off (0.27.0's recipe);
//   - a slideshow's clip door: one photo on its own, and a section (the span of a sound clip laid over two photos), with the frames the switch off made.
//
// Same-window pairs against staging's own code (the QA run of the pull request): with ARTDADDY_QA_ARM=<staging|change> and ARTDADDY_QA_OUT=<folder>,
// every export here, and the cases only that run needs (effects, small and odd pictures), is kept in <folder>/<arm>/ with its decoded frames' hashes and
// ffmpeg's peak memory; ARTDADDY_QA_COMPARE="<staging folder>;<change folder>" then compares the two arms export by export. ARTDADDY_QA_MEASURE=<shapes>
// measures slideshows of 20 large photos (section 4). None of these is set in CI.
//
//   npx vitest run --config vitest.smoke.config.ts src/timeline/photoShrink.qa.smoke.e2e.ts
import { type ChildProcess, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  promises as fsp,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";

import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import { __setExportFlag } from "../api/exportFlags";
import { useExportJob } from "../store/exportJob";
import { jpegWithOrientation } from "../test/exifFixtures";
import {
  EXPORT_TOLERANCE,
  type Picture,
  describe as told,
  difference,
  pool,
  within,
} from "../test/frameParity";
import { type Chroma, quadrants, sameLayout } from "../test/pictureChecks";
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
  srcTone,
} from "../tools/__e2e";
import { joinPath } from "../tools/store";
import { ensureTimeline } from "./engine";
import { exportTool } from "./exportItems";
import { whenExportEnds } from "./exportQueue";
import { setCanvasTool } from "./ops";
import { addClipsTool } from "./placement";
import { applyColorTool, applyEffectsTool, setClipPropertiesTool, setKeyframesTool } from "./props";
import { buildLeanRenderCommand, exportTimelineTool, graphFromFile, loadForRender } from "./render";

type Rec = Record<string, unknown>;

const ARM = process.env.ARTDADDY_QA_ARM ?? "";
const OUT = process.env.ARTDADDY_QA_OUT ?? "";
/** The A/B run: every export is kept for the comparison of the two arms. */
const AB = ARM !== "" && OUT !== "";
const COMPARE = (process.env.ARTDADDY_QA_COMPARE ?? "").split(";").filter(Boolean);
const MEASURE = (process.env.ARTDADDY_QA_MEASURE ?? "").split(",").filter(Boolean);
/** The picture cases run unless this run only compares or only measures. */
const PICTURES = COMPARE.length === 0 && MEASURE.length === 0;
const ROOT = joinPath(os.tmpdir(), `artdaddy-photo-shrink-qa-${Date.now()}`);
const FIXTURES = joinPath(os.tmpdir(), "artdaddy-photo-shrink-qa-fixtures");
/** The builder's fixtures, where its odd-sized PNG is made (photoShrink.smoke.e2e.ts `pngOf`: ffmpeg's `testsrc`, drawn in RGB, so any size is kept). */
const BUILDER_FIXTURES = joinPath(os.tmpdir(), "artdaddy-photo-shrink-fixtures");
const TOLERANCE = process.arch === "arm64" ? EXPORT_TOLERANCE.arm64 : EXPORT_TOLERANCE.x64;
const SMALL = { width: 640, height: 360, fps: 30 } as const;
/** Each picture case is one clip of 15 frames (half a second). */
const FRAMES = 15;
/** A measurement can be put under a memory cap (a Windows Job Object, kill on close), so it cannot take the PC down: ARTDADDY_QA_CAP_MB=<MB> with
 *  ARTDADDY_QA_CAPMEM=<capmem.py>. Never set in CI. */
const CAP_MB = Number(process.env.ARTDADDY_QA_CAP_MB ?? "");
const CAPMEM = process.env.ARTDADDY_QA_CAPMEM ?? "";
/** ffmpeg prints its peak as `maxrss=<n>KiB`; on macOS the number is bytes. */
const MAXRSS_PER_KIB = process.platform === "darwin" ? 1024 : 1;

beforeAll(async () => {
  installE2EDocuments();
  await nodeFs.mkdir(ROOT);
  await fsp.mkdir(FIXTURES, { recursive: true });
  await fsp.mkdir(BUILDER_FIXTURES, { recursive: true });
}, 60_000);
afterAll(async () => {
  useExportJob.setState({ engine: "auto" });
  await resetE2EDocuments();
  await fsp.rm(ROOT, { recursive: true, force: true }).catch(() => undefined);
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------
// ffmpeg, metered: its own peak memory (-benchmark) and when a render's first frame came out
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------

interface Metered {
  role: "render" | "probe" | "other";
  firstPictureMs: number | null;
  wallMs: number;
  peakKiB: number | null;
  code: number | null;
  cap?: { peakMiB: number; hit: boolean };
  /** What the render was asked to do: its filter graph's hash, how many inputs it opens and how many of them it reads again for every frame
   *  (`-loop 1`). Two renders with the same plan differ in memory only by the noise of one process's peak. */
  plan?: { graph: string; inputs: number; looped: number };
}

/** The plan of an ffmpeg render: its graph (inline, or the file `-/filter_complex` names in its folder) and its inputs. */
function planOf(args: readonly string[], cwd: string | undefined): Metered["plan"] {
  const inline = args.indexOf("-filter_complex");
  const file = args.indexOf("-/filter_complex");
  let graph = inline >= 0 ? args[inline + 1] : "";
  if (file >= 0) {
    try {
      graph = readFileSync(path.resolve(cwd ?? "", args[file + 1]), "utf8");
    } catch {
      graph = `unread:${args[file + 1]}`;
    }
  }
  return {
    graph: createHash("sha256").update(graph).digest("hex").slice(0, 16),
    inputs: args.filter((a) => a === "-i").length,
    looped: args.filter((a, k) => a === "-loop" && args[k + 1] === "1").length,
  };
}

/** Every ffmpeg a test started that has not ended: stopped when its test ends, so the next test is never measured beside it. */
const LIVE = new Set<ChildProcess>();
afterEach(() => {
  for (const child of LIVE) child.kill("SIGKILL");
  LIVE.clear();
});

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
      const capped = CAP_MB > 0 && CAPMEM !== "";
      // ffmpeg prints its -benchmark peak at the info level: a render's own -loglevel (error) would hide it, and the level changes nothing it makes.
      const level = args.indexOf("-loglevel");
      const told = level >= 0 ? args.map((a, k) => (k === level + 1 ? "info" : a)) : args;
      const argv = ffmpegPolicy(
        "ffmpeg",
        role === "render"
          ? ["-benchmark", "-stats_period", "0.05", ...told]
          : ["-benchmark", ...args],
      );
      const binary = shippedSidecar("ffmpeg") ?? "ffmpeg";
      return new Promise((resolve) => {
        const started = performance.now();
        const run: Metered = { role, firstPictureMs: null, wallMs: 0, peakKiB: null, code: null };
        if (role === "render") run.plan = planOf(args, cwd);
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

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------
// A project, a photo on it with what a person gives it in the Inspector, and the two export doors
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------

async function project(
  name: string,
  canvas: { width: number; height: number; fps: number },
  runs: Metered[],
): Promise<ClientToolContext> {
  const dir = joinPath(ROOT, `${name}-${Math.random().toString(36).slice(2, 8)}`);
  await nodeFs.mkdir(dir);
  await openE2EDoc(dir);
  const ctx: ClientToolContext = { ...mkCtx(dir), runner: meteredRunner(runs) };
  await ensureTimeline(ctx.store);
  expect(((await setCanvasTool(canvas, ctx)) as Rec).ok).toBe(true);
  // The clip door stages beside the destination folder, which the whole-timeline door makes and this lane's store does not.
  await fsp.mkdir(path.dirname(await ctx.store.exportPath("x.mp4")), { recursive: true });
  return ctx;
}

interface Motion {
  /** The box's scale of the canvas on the clip's first and last frame. */
  zoom: readonly [number, number];
  /** Degrees on the first and last frame; no Rotate keyframes when absent. */
  turn?: readonly [number, number];
  effects?: readonly { type: string; params?: Record<string, unknown> }[];
  grade?: Record<string, number>;
  crop?: { left?: number; right?: number; top?: number; bottom?: number };
}

/** A photo placed at `at` for `frames` frames, Fit cover, with Scale (and Rotate) keyframes on its first and last frame; its clip id. */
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
  const fit = (await setClipPropertiesTool({ clip_ids: [id], fit: "cover" }, ctx)) as Rec;
  expect(fit.ok, JSON.stringify(fit)).toBe(true);
  const keyed: [string, readonly [number, number]][] = [["scale", motion.zoom]];
  if (motion.turn) keyed.push(["rotate", motion.turn]);
  for (const [property, [from, to]] of keyed) {
    const set = (await setKeyframesTool(
      {
        clip_id: id,
        property,
        keyframes: [
          { t: 0, v: from },
          { t: frames - 1, v: to },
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

/** The whole timeline through the export tool (the Export dialog's door); the delivered file. */
async function exportWhole(ctx: ClientToolContext, name: string): Promise<string> {
  const res = (await exportTimelineTool({ name }, ctx)) as Rec;
  expect(res.ok, JSON.stringify(res)).toBe(true);
  const ended = await whenExportEnds(String(res.job_id));
  expect(ended?.state, JSON.stringify(ended)).toBe("done");
  return ctx.store.exportPath(`${name}.mp4`);
}

/** One clip's span on its own (the clip door, exportItems.ts: the agent's and MCP's `export` of clip_ids); the delivered file. */
async function exportClip(ctx: ClientToolContext, clipId: string): Promise<string> {
  const res = (await exportTool({ clip_ids: [clipId] }, ctx)) as Rec;
  expect(res.ok, JSON.stringify(res)).toBe(true);
  const jobs = (res.exports as Rec[] | undefined) ?? [];
  expect(jobs).toHaveLength(1);
  const ended = await whenExportEnds(String(jobs[0].job_id));
  expect(ended?.state, JSON.stringify(ended)).toBe("done");
  return String(ended?.destPath);
}

const sha256 = (file: string): string =>
  createHash("sha256").update(readFileSync(file)).digest("hex");

/** Each decoded video frame of `file` as `<pts>:<md5>` (ffmpeg's framemd5): two files with the same list show the same pictures. */
async function frameHashes(file: string): Promise<string[]> {
  const r = await nodeRunner.run("ffmpeg", [
    "-v",
    "error",
    "-i",
    file,
    "-map",
    "0:v:0",
    "-f",
    "framemd5",
    "-",
  ]);
  expect(r.code, r.stderr.slice(-500)).toBe(0);
  return r.stdout
    .split(/\r?\n/)
    .filter((line) => line && !line.startsWith("#"))
    .map((line) => line.split(",").map((f) => f.trim()))
    .map((f) => `${f[2]}:${f[5]}`);
}

/** Frame `n` of `file` as ffmpeg decodes it. */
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

/** Run one export and, in the A/B run, keep it: the file, its frames' hashes and the peak of each ffmpeg render it ran. */
async function exported(
  runs: Metered[],
  name: string,
  work: () => Promise<string>,
): Promise<string> {
  const before = runs.length;
  const file = await work();
  if (AB) {
    const renders = runs.slice(before).filter((r) => r.role === "render");
    const dir = path.join(OUT, ARM);
    await fsp.mkdir(dir, { recursive: true });
    await fsp.copyFile(file, path.join(dir, `${name}.mp4`));
    const size = await probe(file);
    const row = {
      name,
      arm: ARM,
      head: process.env.ARTDADDY_QA_HEAD ?? "",
      at: new Date().toISOString(),
      width: size.width,
      height: size.height,
      sha256: sha256(file),
      frames: await frameHashes(file),
      renders: renders.map((r) => ({
        peakMiB: r.peakKiB === null ? null : Math.round(r.peakKiB / 1024),
        wallMs: Math.round(r.wallMs),
        firstPictureMs: r.firstPictureMs === null ? null : Math.round(r.firstPictureMs),
        code: r.code,
        plan: r.plan ?? null,
      })),
    };
    writeFileSync(path.join(dir, `${name}.json`), JSON.stringify(row, null, 1));
  }
  return file;
}

/** Every frame of `file` against the same frame of `ref`, in the parity lane's 4 x 4 blocks; the worst, and whether every frame is the same to the bit. */
async function against(
  file: string,
  ref: string,
  w: number,
  h: number,
): Promise<{ identical: boolean; worst: ReturnType<typeof difference> | null; at: number }> {
  const [a, b] = [await frameHashes(file), await frameHashes(ref)];
  expect(a.length, `${path.basename(file)} has as many frames as ${path.basename(ref)}`).toBe(
    b.length,
  );
  let worst: ReturnType<typeof difference> | null = null;
  let at = -1;
  for (let n = 0; n < a.length; n++) {
    if (a[n] === b[n]) continue;
    const d = difference(pool(await frame(file, n, w, h), 4), pool(await frame(ref, n, w, h), 4));
    if (!worst || d.mean > worst.mean || d.max > worst.max) [worst, at] = [d, n];
  }
  return { identical: worst === null, worst, at };
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------
// Fixtures: phone photos with an EXIF orientation, test cards, and the builder's odd-sized PNG
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------

/** The picture a person sees: four colours (red, lime / blue, yellow) under a fine dark grid, so a turn or a mirror and any resampling both show. */
const uprightFilter = (w: number, h: number): string => {
  const [x, y] = [Math.floor(w / 2), Math.floor(h / 2)];
  return (
    `color=c=red:s=${w}x${h}:d=1,drawbox=x=${x}:y=0:w=${w - x}:h=${y}:color=lime:t=fill,` +
    `drawbox=x=0:y=${y}:w=${x}:h=${h - y}:color=blue:t=fill,drawbox=x=${x}:y=${y}:w=${w - x}:h=${h - y}:color=yellow:t=fill,` +
    `drawgrid=w=${Math.round(w / 24)}:h=${Math.round(h / 24)}:t=2:c=black@0.5`
  );
};

/** A phone JPEG that SHOWS `shown` (w x h) upright when its EXIF orientation `o` is applied: stored turned the other way, as a phone writes it
 *  (6: stored a quarter turn anticlockwise, shown turned clockwise; 8: the opposite). Also the upright picture as a PNG, the reference. */
async function phonePhoto(
  shown: readonly [number, number],
  o: 6 | 8,
): Promise<{ file: string; upright: string; stored: [number, number] }> {
  const [w, h] = shown;
  const upright = joinPath(FIXTURES, `upright-${w}x${h}.png`);
  if (!existsSync(upright))
    await ff([
      "-y",
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      uprightFilter(w, h),
      "-frames:v",
      "1",
      upright,
    ]);
  const file = joinPath(FIXTURES, `phone-${w}x${h}-o${o}.jpg`);
  if (!existsSync(file)) {
    const plain = joinPath(FIXTURES, `phone-${w}x${h}-o${o}-plain.jpg`);
    const transpose = o === 6 ? "transpose=2" : "transpose=1";
    await ff([
      "-y",
      "-v",
      "error",
      "-i",
      upright,
      "-vf",
      transpose,
      "-pix_fmt",
      "yuvj420p",
      "-q:v",
      "3",
      plain,
    ]);
    writeFileSync(file, jpegWithOrientation(new Uint8Array(readFileSync(plain)), o));
  }
  return { file, upright, stored: [h, w] };
}

/** ffmpeg's test card as a JPEG, as a camera writes one (the builder's `photoOf` recipe and folder). */
async function cardJpeg(w: number, h: number): Promise<string> {
  const file = joinPath(BUILDER_FIXTURES, `card-${w}x${h}-h0.jpg`);
  if (!(existsSync(file) && statSync(file).size > 0))
    await ff([
      "-y",
      "-f",
      "lavfi",
      "-i",
      `testsrc2=s=${w}x${h}:d=1,hue=h=0`,
      "-frames:v",
      "1",
      "-q:v",
      "3",
      file,
    ]);
  return file;
}

/** The builder's RGB PNG test card (photoShrink.smoke.e2e.ts `pngOf`: `testsrc` draws in RGB, so an odd size is kept), in its folder and under its name. */
async function cardPng(w: number, h: number): Promise<string> {
  const file = joinPath(BUILDER_FIXTURES, `card-rgb-${w}x${h}.png`);
  if (!(existsSync(file) && statSync(file).size > 0))
    await ff(["-y", "-f", "lavfi", "-i", `testsrc=s=${w}x${h}:d=1`, "-frames:v", "1", file]);
  return file;
}

/** A PNG's own header (IHDR): its size as stored and its colour type (2 = RGB). */
function pngHeader(file: string): { w: number; h: number; colourType: number; depth: number } {
  const b = readFileSync(file);
  expect(b.subarray(1, 4).toString("ascii"), `${path.basename(file)} is a PNG`).toBe("PNG");
  expect(b.subarray(12, 16).toString("ascii"), "its first chunk is IHDR").toBe("IHDR");
  return { w: b.readUInt32BE(16), h: b.readUInt32BE(20), depth: b[24], colourType: b[25] };
}

/** The four quadrants after a quarter turn clockwise: what a photo shown on its side would put in each place. */
const turnedClockwise = (q: Chroma[]): Chroma[] => [q[2], q[0], q[3], q[1]];

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------
// 1. Phone photos turned by their EXIF orientation, zooming and turning: upright, and the frames before the change
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------

const ENCODER_FLAGS = ["faster_x264", "chip_default", "plan_rung"] as const;
/** The encoder is held the same for every render (the dialog's estimate learns from the exports already run and may move one onto another route). */
function holdEncoder(): void {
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
}

/** Phone sizes (12 MP) in the A/B run, where ffmpeg's memory is compared; a quarter of that in CI, where only the orientation and the frames are checked
 *  (the export suite is long already: every frame of the reference is the photo read again). */
const PHONE_SIDE: readonly [number, number] = AB ? [4032, 3024] : [2016, 1512];
const PHONE: readonly { name: string; shown: readonly [number, number]; o: 6 | 8 }[] = [
  { name: "exif6-portrait", shown: [PHONE_SIDE[1], PHONE_SIDE[0]], o: 6 },
  { name: "exif8-portrait", shown: [PHONE_SIDE[1], PHONE_SIDE[0]], o: 8 },
  { name: "exif6-landscape", shown: PHONE_SIDE, o: 6 },
  { name: "exif8-landscape", shown: PHONE_SIDE, o: 8 },
];
/** A phone photo that zooms in and turns, as a Ken Burns move does; upright on its first frame (no zoom, no turn yet). */
const PHONE_MOTION: Motion = { zoom: [1, 1.3], turn: [0, 10] };

describe.skipIf(!PICTURES)(
  "QA of art-daddy/backlog#315: phone photos turned by their EXIF orientation",
  () => {
    holdEncoder();
    for (const c of PHONE) {
      it(`${c.name}: stored ${c.shown[1]} x ${c.shown[0]} with orientation ${c.o}, it zooms and turns; exported upright through both doors, as before the change`, async () => {
        useExportJob.setState({ engine: "auto" });
        const runs: Metered[] = [];
        const ctx = await project(`exif-${c.name}`, SMALL, runs);
        const photo = await phonePhoto(c.shown, c.o);
        expect(
          await probe(photo.file).then((p) => [p.width, p.height]),
          "stored on its side",
        ).toEqual(photo.stored);
        const id = await placePhoto(ctx, photo.file, 0, FRAMES, PHONE_MOTION);
        const doors: [string, string][] = [
          ["whole", await exported(runs, `${c.name}.whole`, () => exportWhole(ctx, c.name))],
          ["clip", await exported(runs, `${c.name}.clip`, () => exportClip(ctx, id))],
        ];
        const want = await quadrants(photo.upright);
        for (const [door, file] of doors) {
          const got = await quadrants(file);
          expect(
            sameLayout(`${c.name} through the ${door} door`, got, want, 24),
            "upright",
          ).toEqual([]);
          // The check can fail: the same frame does not pass for the picture on its side.
          expect(sameLayout("on its side", got, turnedClockwise(want), 24).length).toBeGreaterThan(
            0,
          );
        }
        if (AB) return;
        __setExportFlag("lean_stills", false);
        const before = await exportWhole(ctx, `${c.name}-before`);
        const clipBefore = await exportClip(ctx, id);
        for (const [door, file, ref] of [
          ["whole", doors[0][1], before],
          ["clip", doors[1][1], clipBefore],
        ] as const) {
          const d = await against(file, ref, SMALL.width, SMALL.height);
          console.log(
            `[qa#85] ${c.name} through the ${door} door against the switch off: ${d.identical ? "every frame identical" : `frame ${d.at}: ${told(d.worst!)}`}`,
          );
          expect(d.identical || within(d.worst!, TOLERANCE), `${c.name} ${door}`).toBe(true);
        }
      }, 600_000);
    }
  },
);

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------
// 2. A slideshow's clip door: one photo on its own, and a section (a sound clip's span over two photos)
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------

/** Four photos of 15 frames each, zooming 2 to 1 and turning 0 to +-12 degrees; in the A/B run as big as phones make them (48 and 24 megapixels, one shown
 *  portrait by its EXIF orientation), in CI smaller. */
const SLIDES: readonly { shown: readonly [number, number]; exif?: 6 }[] = AB
  ? [
      { shown: [8000, 6000] },
      { shown: [6000, 4000] },
      { shown: [4000, 6000], exif: 6 },
      { shown: [8000, 6000] },
    ]
  : [
      { shown: [2400, 1800] },
      { shown: [3000, 2000] },
      { shown: [2000, 3000], exif: 6 },
      { shown: [2400, 1800] },
    ];

async function slideFile(k: number): Promise<string> {
  const s = SLIDES[k];
  if (s.exif) return (await phonePhoto(s.shown, s.exif)).file;
  return cardJpeg(...s.shown);
}

describe.skipIf(!PICTURES)("QA of art-daddy/backlog#315: a slideshow's clip door", () => {
  holdEncoder();
  it("one photo on its own and a section over two photos: the frames the clip door made before the change", async () => {
    useExportJob.setState({ engine: "auto" });
    const runs: Metered[] = [];
    const ctx = await project("slideshow", SMALL, runs);
    const ids: string[] = [];
    for (let k = 0; k < SLIDES.length; k++)
      ids.push(
        await placePhoto(ctx, await slideFile(k), k * FRAMES, FRAMES, {
          zoom: [2, 1],
          turn: [0, k % 2 ? -12 : 12],
        }),
      );
    const tone = await srcTone(joinPath(FIXTURES, "section-tone.wav"), { freq: 440, dur: 2 });
    const r = (await addClipsTool(
      {
        entries: [
          {
            media_ref: await libRef(ctx, tone, "audio"),
            timeline_in: FRAMES,
            timeline_out: 3 * FRAMES,
          },
        ],
      },
      ctx,
    )) as Rec;
    expect(r.ok, JSON.stringify(r)).toBe(true);
    const section = String((r.created as Rec[])[0].clip_id);
    const files = {
      whole: await exported(runs, "slideshow.whole", () => exportWhole(ctx, "slideshow")),
      clip: await exported(runs, "slideshow.clip-photo2", () => exportClip(ctx, ids[1])),
      section: await exported(runs, "slideshow.section-photos2-3", () => exportClip(ctx, section)),
    };
    // The whole timeline may end on the end card; a clip on its own never does.
    expect((await frameHashes(files.whole)).length, "whole: its frames").toBeGreaterThanOrEqual(
      SLIDES.length * FRAMES,
    );
    expect((await frameHashes(files.clip)).length, "clip: its frames").toBe(FRAMES);
    expect((await frameHashes(files.section)).length, "section: its frames").toBe(2 * FRAMES);
    if (AB) return;
    __setExportFlag("lean_stills", false);
    const refs = {
      whole: await exportWhole(ctx, "slideshow-before"),
      clip: await exportClip(ctx, ids[1]),
      section: await exportClip(ctx, section),
    };
    for (const door of ["whole", "clip", "section"] as const) {
      const d = await against(files[door], refs[door], SMALL.width, SMALL.height);
      console.log(
        `[qa#85] slideshow ${door} against the switch off: ${d.identical ? "every frame identical" : `frame ${d.at}: ${told(d.worst!)}`}`,
      );
      expect(d.identical || within(d.worst!, TOLERANCE), door).toBe(true);
    }
  }, 900_000);
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------
// 3. The A/B run only: effects on a photo, and small and odd pictures, through both doors (the builder's file compares them with the switch off)
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------

interface AbCase {
  name: string;
  picture: () => Promise<string>;
  motion: Motion;
}

const AB_CASES: readonly AbCase[] = [
  ...["blur", "glow", "sharpen", "grain"].map((type) => ({
    name: `effect-${type}`,
    picture: () => cardJpeg(400, 300),
    motion: { zoom: [1, 3] as const, effects: [{ type }] },
  })),
  {
    name: "grade",
    picture: () => cardJpeg(400, 300),
    motion: { zoom: [1, 3], grade: { contrast: 1.3, saturation: 1.4 } },
  },
  { name: "past-original", picture: () => cardJpeg(400, 300), motion: { zoom: [1, 3] } },
  {
    name: "odd-png-31x23",
    picture: async () => {
      const file = await cardPng(31, 23);
      expect(pngHeader(file), "a true 31 x 23 RGB PNG, as its header says").toMatchObject({
        w: 31,
        h: 23,
        colourType: 2,
      });
      return file;
    },
    motion: { zoom: [1, 1.5] },
  },
  {
    name: "odd-crop-399x300",
    picture: () => cardPng(400, 300),
    motion: { zoom: [1, 3], crop: { left: 0.0025 } },
  },
];

describe.skipIf(!(PICTURES && AB))(
  "QA of art-daddy/backlog#315: effects and small pictures, kept for the comparison of the two arms",
  () => {
    holdEncoder();
    for (const c of AB_CASES) {
      it(`${c.name}: both doors`, async () => {
        useExportJob.setState({ engine: "auto" });
        const runs: Metered[] = [];
        const ctx = await project(c.name, SMALL, runs);
        const id = await placePhoto(ctx, await c.picture(), 0, FRAMES, c.motion);
        await exported(runs, `${c.name}.whole`, () => exportWhole(ctx, c.name));
        await exported(runs, `${c.name}.clip`, () => exportClip(ctx, id));
      }, 600_000);
    }
  },
);

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------
// 4. Measurements (opt in): a slideshow of 20 photos of 24 and 48 megapixels that zoom and turn, the graph's first frames to a null sink
//    A shape is <height>p-<photos>x<frames>f-<door>: 1080p or 2160p at 30 fps; each photo `frames` long, zooming 2 to 1 and turning 0 to +-12 degrees; door
//    auto (the engine the Export dialog picks: one graph up to 2560 x 1440, the streamed engine's first part above) or standard (one graph for every photo).
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------

/** Photo k of the measured slideshows (the real-app lane's 12-photo-slideshow.mjs makes the same set): 48 MP, 24 MP, 48 MP, and a 24 MP phone portrait
 *  stored on its side with EXIF orientation 6, in turn; each with its own colours, so each is its own file to decode. */
async function bigPhoto(k: number): Promise<string> {
  const kind = k % 4;
  const [w, h] = kind === 0 || kind === 2 ? [8000, 6000] : kind === 1 ? [6000, 4000] : [4000, 6000];
  const file = joinPath(FIXTURES, `slide-${k}-${w}x${h}${kind === 3 ? "-o6" : ""}.jpg`);
  if (existsSync(file) && statSync(file).size > 0) return file;
  const draw = `testsrc2=s=${w}x${h}:d=1,hue=h=${k * 18},noise=alls=16:allf=u`;
  const jpeg = ["-frames:v", "1", "-pix_fmt", "yuvj420p", "-q:v", "3"];
  if (kind !== 3) {
    await ff(["-y", "-v", "error", "-f", "lavfi", "-i", draw, ...jpeg, file]);
    return file;
  }
  const plain = file.replace(/\.jpg$/, "-plain.jpg");
  await ff(["-y", "-v", "error", "-f", "lavfi", "-i", `${draw},transpose=2`, ...jpeg, plain]);
  writeFileSync(file, jpegWithOrientation(new Uint8Array(readFileSync(plain)), 6));
  return file;
}

async function graphRun(ctx: ClientToolContext, runs: Metered[], door: "auto" | "standard") {
  const started = performance.now();
  const loaded = await loadForRender(ctx, "working");
  if (!loaded.ok) throw new Error("not loaded");
  const cwd = joinPath(ROOT, `graph-${Math.random().toString(36).slice(2)}`);
  await fsp.mkdir(cwd, { recursive: true });
  const plan = await buildLeanRenderCommand(ctx, loaded.seconds, joinPath(cwd, "out.mp4"), {
    engine: door === "auto" ? "auto" : "file-sequence-v1",
  });
  let args: string[];
  let written: { name: string; content: string }[];
  if (plan.transport) {
    written = plan.assFiles;
    args = [...(plan.steps?.[0]?.args ?? [])];
  } else {
    const staged = graphFromFile(plan.args, plan.assFiles, "graph.ffgraph", true);
    written = staged.files;
    args = staged.args;
  }
  for (const file of written) await fsp.writeFile(path.join(cwd, file.name), file.content);
  const map = args.indexOf("-map");
  args = [
    ...args.slice(0, map + 2),
    "-frames:v",
    String(Number(process.env.ARTDADDY_QA_FRAMES ?? 30)),
    "-f",
    "null",
    "-",
  ];
  const buildMs = performance.now() - started;
  const before = runs.length;
  const r = await ctx.runner.run("ffmpeg", args, undefined, cwd);
  const run = runs[before];
  const reached = Math.max(0, ...[...r.stdout.matchAll(/^frame=(\d+)/gm)].map((m) => Number(m[1])));
  return {
    engine: plan.transport ?? "file-sequence-v1",
    parts: plan.steps?.length ?? 1,
    inputs: args.filter((a) => a === "-i").length,
    buildMs: Math.round(buildMs),
    firstFrameMs: run.firstPictureMs === null ? null : Math.round(run.firstPictureMs),
    wallMs: Math.round(run.wallMs),
    peakMiB: run.peakKiB === null ? null : Math.round(run.peakKiB / 1024),
    frames: reached,
    code: r.code,
    ...(run.cap ? { cap: run.cap } : {}),
    lean: plan.lean ? { ran: [...plan.lean.ran], kept: [...plan.lean.kept] } : null,
    // How many pictures the measured graph decodes once and repeats.
    held: (
      [...written.map((f) => f.content), ...args].join("\n").match(/loop=loop=-1:size=1/g) ?? []
    ).length,
  };
}

describe.skipIf(MEASURE.length === 0)("QA of art-daddy/backlog#315: slideshow measurements", () => {
  holdEncoder();
  for (const shape of MEASURE) {
    it(
      shape,
      async () => {
        const m = /^(1080|2160)p-(\d+)x(\d+)f-(auto|standard)$/.exec(shape);
        expect(m, `shape ${shape}`).not.toBeNull();
        const [, height, n, frames, door] = m!;
        const canvas =
          height === "1080"
            ? { width: 1920, height: 1080, fps: 30 }
            : { width: 3840, height: 2160, fps: 30 };
        const runs: Metered[] = [];
        const ctx = await project(`measure-${shape}`, canvas, runs);
        for (let k = 0; k < Number(n); k++)
          await placePhoto(ctx, await bigPhoto(k), k * Number(frames), Number(frames), {
            zoom: [2, 1],
            turn: [0, k % 2 ? -12 : 12],
          });
        const row = {
          shape,
          arm: ARM,
          head: process.env.ARTDADDY_QA_HEAD ?? "",
          at: new Date().toISOString(),
          ...(await graphRun(ctx, runs, door as "auto" | "standard")),
        };
        console.log(`[qa#85 measure] ${JSON.stringify(row)}`);
        if (OUT) {
          await fsp.mkdir(path.join(OUT, ARM || "unnamed"), { recursive: true });
          await fsp.appendFile(
            path.join(OUT, ARM || "unnamed", "measure.jsonl"),
            `${JSON.stringify(row)}\n`,
          );
        }
      },
      3 * 3600_000,
    );
  }
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------
// 5. The comparison of the two arms (opt in): every export the staging arm kept against the change's, to the bit, and their memory
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------

describe.skipIf(COMPARE.length !== 2)(
  "QA of art-daddy/backlog#315: staging's exports against the change's",
  () => {
    const [staging, change] = COMPARE;
    const names = existsSync(staging)
      ? readdirSync(staging)
          .filter((f) => f.endsWith(".json"))
          .sort()
      : [];
    it("every export of the staging arm has its twin in the change's", () => {
      expect(names.length).toBeGreaterThan(0);
      expect(names.filter((n) => !existsSync(path.join(change, n)))).toEqual([]);
    });
    for (const n of names) {
      it(n.replace(/\.json$/, ""), async () => {
        const a = JSON.parse(readFileSync(path.join(staging, n), "utf8")) as Rec;
        const b = JSON.parse(readFileSync(path.join(change, n), "utf8")) as Rec;
        const [fa, fb] = [a.frames as string[], b.frames as string[]];
        expect(fb.length, "as many frames").toBe(fa.length);
        let worst: ReturnType<typeof difference> | null = null;
        let at = -1;
        const w = Number(a.width);
        const h = Number(a.height);
        for (let k = 0; k < fa.length; k++) {
          if (fa[k] === fb[k]) continue;
          const d = difference(
            pool(await frame(path.join(staging, n.replace(/\.json$/, ".mp4")), k, w, h), 4),
            pool(await frame(path.join(change, n.replace(/\.json$/, ".mp4")), k, w, h), 4),
          );
          if (!worst || d.mean > worst.mean || d.max > worst.max) [worst, at] = [d, k];
        }
        const peak = (r: Rec) =>
          Math.max(0, ...((r.renders as Rec[]) ?? []).map((x) => Number(x.peakMiB) || 0));
        const plans = (r: Rec) => JSON.stringify(((r.renders as Rec[]) ?? []).map((x) => x.plan));
        const samePlan = plans(a) === plans(b);
        console.log(
          `[qa#85 compare] ${n.replace(/\.json$/, "")}: file ${a.sha256 === b.sha256 ? "byte-identical" : "bytes differ"}; ` +
            `${worst ? `frame ${at}: ${told(worst)}` : `all ${fa.length} frames identical`}; ffmpeg peak staging ${peak(a)} MiB, change ${peak(b)} MiB; ` +
            `${samePlan ? "the same plan" : `plan staging ${plans(a)}, change ${plans(b)}`}`,
        );
        expect(
          worst === null ? "identical" : told(worst),
          "every decoded frame is staging's, to the bit",
        ).toBe("identical");
        expect(peak(a), "staging's render reported its peak").toBeGreaterThan(0);
        if (samePlan)
          // The same graph and the same inputs (staging held these pictures already): the two peaks differ only by run-to-run noise, measured at up to
          // 36 MiB of 575 (threads that decode and encode in parallel allocate as they get there).
          expect(Math.abs(peak(b) - peak(a)), "the same plan, the same memory").toBeLessThanOrEqual(
            peak(a) * 0.1 + 16,
          );
        // The change held a picture that staging read for every frame: lower or equal, with room for that noise's floor.
        else
          expect(peak(b), "the change's render peaks no higher than staging's").toBeLessThanOrEqual(
            peak(a) * 1.02 + 8,
          );
      });
    }
  },
);
