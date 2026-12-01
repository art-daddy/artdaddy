// art-daddy/backlog#315: before an export renders, each photo is decoded ONCE and shrunk ONCE to the largest size the export draws it at, and that one copy
// feeds every frame (leanStills.ts; render.ts preScaleText). Judged on what ffmpeg itself makes, never on the graph's text:
//   - the PICTURE: every frame compared is the frame the code before the change exported (frozen references written from client staging 22d29892, block means,
//     within the export tolerance of the parity lane), through the whole-timeline door and the clip door, for a photo that zooms, turns, both or neither, and
//     for the failure directions (a photo shown smaller than the frame, one zoomed past its own pixels, a 0 and a 360 degree turn, a 10x zoom, a tiny photo, a
//     portrait photo in a landscape frame);
//   - the COPY: the one frame a held photo keeps, measured by ffmpeg running the plan's own chain up to its repeat: never bigger than the photo, and for a photo
//     shown smaller than the frame the size it is shown at, never the frame's;
//   - the GUARDS: a 4K project with a 48-megapixel photo that turns and zooms, and 20 of them in a row, under a peak-memory budget and with their first frame
//     out of the graph within a time budget (art-daddy/backlog#220, rule 4).
//
//   npx vitest run --config vitest.smoke.config.ts src/timeline/photoShrink.smoke.e2e.ts
//
// ARTDADDY_SHRINK_WRITE=1 writes the references instead: run it ONLY on the code before the change (it says so and stops otherwise), never to make this test
// pass. ARTDADDY_SHRINK_MEASURE=<scenarios> runs the long measurements of the pull request (s1-whole-z20, s20-whole-z14, ...: see `scenarioOf`), opt in.
import { spawn } from "node:child_process";
import { existsSync, promises as fsp, readFileSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { useExportJob } from "../store/exportJob";
import {
  EXPORT_TOLERANCE,
  type Picture,
  describe as told,
  difference,
  pool,
  within,
} from "../test/frameParity";
import { decodePng, encodePng } from "../test/png";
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
import { ensureTimeline } from "./engine";
import { exportTool } from "./exportItems";
import { whenExportEnds } from "./exportQueue";
import { parseShowinfo } from "./leanProbe";
import { setCanvasTool } from "./ops";
import { addClipsTool } from "./placement";
import { setClipPropertiesTool, setKeyframesTool } from "./props";
import {
  buildLeanRenderCommand,
  buildRenderCommand,
  exportTimelineTool,
  graphFromFile,
  loadForRender,
  type RenderPlan,
} from "./render";

type Rec = Record<string, unknown>;

const WRITE = process.env.ARTDADDY_SHRINK_WRITE === "1";
const MEASURE = (process.env.ARTDADDY_SHRINK_MEASURE ?? "").split(",").filter(Boolean);
const ROOT = joinPath(os.tmpdir(), `artdaddy-photo-shrink-${Date.now()}`);
/** Big generated photos, made once per machine (a 48-megapixel JPEG takes seconds to make). */
const FIXTURES = joinPath(os.tmpdir(), "artdaddy-photo-shrink-fixtures");
const REFERENCES = path.resolve(process.cwd(), "src/timeline/__fixtures__/photoShrink");
const REPORT =
  process.env.ARTDADDY_SHRINK_REPORT ??
  path.resolve(process.cwd(), "reports/qa/exporter/photo-shrink");
const TOLERANCE = process.arch === "arm64" ? EXPORT_TOLERANCE.arm64 : EXPORT_TOLERANCE.x64;
/** The block of the parity lane's references (frameParity.ts): 4 x 4 pixels. */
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
}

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
        const child = spawn(shippedSidecar("ffmpeg") ?? "ffmpeg", argv, { cwd, windowsHide: true });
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
        child.on("error", (e) => resolve({ code: -1, stdout, stderr: String(e) }));
        child.on("close", (code) => {
          signal?.removeEventListener("abort", onAbort);
          run.wallMs = performance.now() - started;
          run.code = code;
          const bench = /maxrss=(\d+)\s*(?:KiB|kB)/.exec(stderr);
          run.peakKiB = bench ? Number(bench[1]) : null;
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

/** What a person gives one photo in the Inspector: Fit cover, and Scale and Rotate keyframes on its first and last frame (in frames of the clip). */
interface Motion {
  /** The box's scale of the canvas, first and last frame; a fixed box when both are the same. */
  zoom: readonly [number, number];
  /** Degrees, first and last frame; no Rotate keyframes when absent. */
  turn?: readonly [number, number];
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
  const fit = (await setClipPropertiesTool({ clip_ids: [id], fit: "cover" }, ctx)) as Rec;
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

/** A photo-like picture of `w` x `h`: ffmpeg's test card (fine lines, gradients, colour) as a JPEG, as a camera writes one. Made once per machine. */
async function photoOf(w: number, h: number, hue = 0): Promise<string> {
  const file = joinPath(FIXTURES, `card-${w}x${h}-h${hue}.jpg`);
  if (existsSync(file) && statSync(file).size > 0) return file;
  await ff([
    ...["-y", "-f", "lavfi", "-i", `testsrc2=s=${w}x${h}:d=1,hue=h=${hue}`],
    ...["-frames:v", "1", "-q:v", "3", file],
  ]);
  return file;
}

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
  motion: Motion;
  frames: readonly number[];
}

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
    what: "a small photo (400 x 300) zoomed past its own pixels, 1 to 3: the copy stays at the photo's size and the zoom enlarges it frame by frame",
    photo: [400, 300],
    motion: { zoom: [1, 3], turn: [0, 10] },
    frames: [0, 29],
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
    name: "zoom-x10",
    what: "an extreme zoom, 1 to 10",
    photo: [1600, 1200],
    motion: { zoom: [1, 10] },
    frames: [0, 29],
  },
  {
    name: "tiny",
    what: "a tiny photo (32 x 24) that zooms and turns",
    photo: [32, 24],
    motion: { zoom: [1, 1.5], turn: [0, 15] },
    frames: [0, 29],
  },
  {
    name: "portrait",
    what: "a portrait photo (900 x 1600) in a landscape frame, Fit cover, zooming and turning",
    photo: [900, 1600],
    motion: { zoom: [1, 1.4], turn: [0, 12] },
    frames: [0, 29],
  },
];

const referenceFile = (name: string, n: number): string =>
  path.join(REFERENCES, `${name}@${n}.png`);

describe("art-daddy/backlog#315: a photo's frames are the frames the code before the shrink exported", () => {
  beforeAll(() => {
    // The references are written from the code before the change, and only there: that code read a cover zoom's photo for every frame until ffmpeg had told it
    // the size of its pre-scale; the change holds it without asking.
    if (!WRITE) return;
    const zooming = {
      canvas: { width: 64, height: 36, fps: 30 },
      tracks: [
        {
          id: "v",
          kind: "video",
          z: 0,
          clips: [
            {
              id: "p",
              kind: "image",
              media_ref: "/p.jpg",
              timeline_in: 0,
              timeline_out: 1,
              fit: "cover",
              transform: {
                position: { x: 0.5, y: 0.5 },
                scale: [
                  { t: 0, v: 1 },
                  { t: 1, v: 2 },
                ],
              },
            },
          ],
        },
      ],
    } as unknown as Parameters<typeof buildRenderCommand>[0];
    const before = buildRenderCommand(zooming, "/o.mp4", { lean: { stills: true } });
    expect(
      before.args.join(" "),
      "ARTDADDY_SHRINK_WRITE runs only on the code before the shrink",
    ).toContain("-loop 1");
  });

  it("every case has a reference for every frame it compares, and nothing else is kept", () => {
    if (WRITE) return;
    const wanted = new Set(PIXEL_CASES.flatMap((c) => c.frames.map((n) => `${c.name}@${n}.png`)));
    for (const name of wanted) expect(existsSync(path.join(REFERENCES, name)), name).toBe(true);
  });

  const seen = new Map<string, Picture>();
  for (const c of PIXEL_CASES) {
    it(`${c.name}: ${c.what}`, async () => {
      useExportJob.setState({ engine: "auto" });
      const ctx = await project(`pix-${c.name}`, SMALL);
      const id = await placePhoto(ctx, await photoOf(...c.photo), 0, CLIP_FRAMES, c.motion);
      const doors: [string, string][] = [["whole timeline", await exportWhole(ctx, c.name)]];
      if (!WRITE) doors.push(["clip on its own", await exportClip(ctx, id)]);
      for (const [door, file] of doors) {
        const size = await probe(file);
        expect([size.width, size.height], door).toEqual([SMALL.width, SMALL.height]);
        for (const n of c.frames) {
          const blocks = pool(await frame(file, n, SMALL.width, SMALL.height), BLOCK);
          if (WRITE) {
            await fsp.mkdir(REFERENCES, { recursive: true });
            writeFileSync(referenceFile(c.name, n), encodePng(blocks));
            continue;
          }
          seen.set(`${c.name}@${n}`, blocks);
          const d = difference(blocks, decodePng(readFileSync(referenceFile(c.name, n))));
          console.log(`[backlog#315] ${c.name}@${n} (${door}): ${told(d)}`);
          expect(
            within(d, TOLERANCE),
            `${c.name}@${n} through the ${door}: ${told(d)} (allowed mean ${TOLERANCE.mean}, max ${TOLERANCE.max})`,
          ).toBe(true);
        }
      }
    }, 240_000);
  }

  it("a photo that moves is exported at its own moment: its first and last frames differ", () => {
    if (WRITE) return;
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

describe("art-daddy/backlog#315: the copy a held photo keeps", () => {
  const cases: {
    name: string;
    photo: [number, number];
    zoom: [number, number];
    copy: (c: [number, number]) => void;
  }[] = [
    {
      // 1.6 times a 640 x 360 frame is a 1024 x 576 box; covered by a 4:3 photo, 1024 x 768. Smaller than the photo: shrunk to exactly that.
      name: "a photo bigger than its largest box is shrunk to it",
      photo: [1600, 1200],
      zoom: [1, 1.6],
      copy: (c) => expect(c).toEqual([1024, 768]),
    },
    {
      // Its largest box is 0.35 of the frame (224 x 126, covered at 224 x 168): never the frame's 640 x 480.
      name: "a photo shown smaller than the frame is shrunk to its own box, not the frame",
      photo: [1600, 1200],
      zoom: [0.25, 0.35],
      copy: (c) => expect(c).toEqual([224, 168]),
    },
    {
      name: "a photo zoomed past its own pixels keeps its own size",
      photo: [400, 300],
      zoom: [1, 3],
      copy: (c) => expect(c).toEqual([400, 300]),
    },
    {
      name: "an extreme zoom (10x) keeps the photo's own size, where it used to make a 6400 x 4800 copy",
      photo: [1600, 1200],
      zoom: [1, 10],
      copy: (c) => expect(c).toEqual([1600, 1200]),
    },
    {
      name: "a tiny photo is never enlarged",
      photo: [32, 24],
      zoom: [1, 1.5],
      copy: (c) => expect(c).toEqual([32, 24]),
    },
    {
      // 1.4 times the frame is 896 x 504; a 9:16 photo covers it at 896 x 1593 (made even: 896 x 1594), under its own 900 x 1600.
      name: "a portrait photo in a landscape frame is shrunk to the box it covers",
      photo: [900, 1600],
      zoom: [1, 1.4],
      copy: (c) => {
        expect(c[0]).toBe(896);
        expect(c[1]).toBeGreaterThanOrEqual(1592);
        expect(c[1]).toBeLessThanOrEqual(1600);
      },
    },
  ];
  for (const c of cases) {
    it(
      c.name,
      async () => {
        const ctx = await project(`copy-${c.name.slice(0, 24).replace(/\W+/g, "-")}`, SMALL);
        const id = await placePhoto(ctx, await photoOf(...c.photo), 0, CLIP_FRAMES, {
          zoom: c.zoom,
          turn: [0, 10],
        });
        const loaded = await loadForRender(ctx, "working");
        expect(loaded.ok).toBe(true);
        if (!loaded.ok) return;
        const out = joinPath(ROOT, "copy.mp4");
        // Both doors: the whole timeline's lean build and a clip on its own.
        const whole = await buildLeanRenderCommand(ctx, loaded.seconds, out, {
          engine: "file-sequence-v1",
        });
        const clip = buildRenderCommand(loaded.seconds, out, {
          range: { from: 0, to: CLIP_FRAMES },
          holdPictures: true,
        });
        for (const plan of [whole, clip]) {
          const copy = await heldCopy(plan, 0);
          expect(copy[0]).toBeLessThanOrEqual(c.photo[0]);
          expect(copy[1]).toBeLessThanOrEqual(c.photo[1]);
          c.copy(copy);
        }
        void id;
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
}

/** The plan the Export dialog builds for the whole timeline (the lean paths and their probes, on Standard: one ffmpeg for every photo, the shape a 1080p
 *  project and every Standard export take), run by ffmpeg with the graph's picture going to a null sink instead of the encoder, for its first `frames`
 *  frames. The encoder is left out on purpose: it is the same whatever the graph does, and its look-ahead would hide when the graph's first frame came. */
async function graphRun(
  ctx: ClientToolContext,
  runs: Metered[],
  frames: number,
  door: "whole" | "clip" = "whole",
): Promise<GraphRun> {
  const started = performance.now();
  const loaded = await loadForRender(ctx, "working");
  expect(loaded.ok).toBe(true);
  if (!loaded.ok) throw new Error("not loaded");
  const cwd = joinPath(ROOT, `graph-${Math.random().toString(36).slice(2)}`);
  await fsp.mkdir(cwd, { recursive: true });
  const out = joinPath(cwd, "out.mp4");
  // The clip door's own options (exportItems.ts): the clip's span, and the photo switch without the other lean paths.
  const plan =
    door === "whole"
      ? await buildLeanRenderCommand(ctx, loaded.seconds, out, { engine: "file-sequence-v1" })
      : buildRenderCommand(loaded.seconds, out, {
          engine: "file-sequence-v1",
          range: { from: 0, to: frames },
          holdPictures: true,
        });
  const staged = graphFromFile(plan.args, plan.assFiles, "graph.ffgraph", true);
  for (const file of staged.files) await fsp.writeFile(path.join(cwd, file.name), file.content);
  const map = staged.args.indexOf("-map");
  const args = [...staged.args.slice(0, map + 2), "-frames:v", String(frames), "-f", "null", "-"];
  const buildMs = performance.now() - started;
  const before = runs.length;
  const r = await ctx.runner.run("ffmpeg", args, undefined, cwd);
  expect(r.code, r.stderr.slice(-1500)).toBe(0);
  const run = runs[before];
  expect(run?.role).toBe("render");
  const frameAt = [...r.stdout.matchAll(/^frame=(\d+)/gm)].map((m) => Number(m[1]));
  expect(Math.max(0, ...frameAt), "the frames asked for left the graph").toBe(frames);
  return {
    buildMs,
    peakMiB: Math.round((run.peakKiB ?? NaN) / 1024),
    firstFrameMs: run.firstPictureMs ?? NaN,
    lastFrameMs: run.wallMs,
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

/** Budgets, from the measurements of the pull request (Windows lab PC, 16 threads; see its table) with a margin. A GitHub runner has fewer threads, which
 *  lowers the memory (fewer frames in flight) and raises the times. */
const BUDGET = {
  one: { peakMiB: 0, firstFrameMs: 0, lastFrameMs: 0 },
  twenty: { peakMiB: 0, firstFrameMs: 0, lastFrameMs: 0 },
};

describe("art-daddy/backlog#315 guards: 4K, 48-megapixel photos that turn and zoom", () => {
  it("one photo for 10 s: its first frame leaves the graph within budget, its first second within budget, and ffmpeg's peak memory is under budget", async () => {
    const runs: Metered[] = [];
    const { ctx } = await reel4k("guard-1", 1, KEN_BURNS, runs);
    const r = await graphRun(ctx, runs, GUARD_FRAMES);
    console.log(`[backlog#315] guard one photo: ${JSON.stringify(r)}`);
    expect(r.peakMiB).toBeLessThan(BUDGET.one.peakMiB);
    expect(r.buildMs + r.firstFrameMs).toBeLessThan(BUDGET.one.firstFrameMs);
    expect(r.buildMs + r.lastFrameMs).toBeLessThan(BUDGET.one.lastFrameMs);
  }, 600_000);

  it("20 such photos in a row: the same, for the graph that opens all 20", async () => {
    const runs: Metered[] = [];
    const { ctx } = await reel4k("guard-20", 20, KEN_BURNS, runs);
    const r = await graphRun(ctx, runs, GUARD_FRAMES);
    console.log(`[backlog#315] guard 20 photos: ${JSON.stringify(r)}`);
    expect(r.peakMiB).toBeLessThan(BUDGET.twenty.peakMiB);
    expect(r.buildMs + r.firstFrameMs).toBeLessThan(BUDGET.twenty.firstFrameMs);
    expect(r.buildMs + r.lastFrameMs).toBeLessThan(BUDGET.twenty.lastFrameMs);
  }, 900_000);
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------
// 4. The measurements of the pull request (opt in: ARTDADDY_SHRINK_MEASURE=<scenario>,...). A scenario is <shape>-<door>-<zoom>:
//    shape  s<n>: n photos, exported in full;  g<n>: n photos, the graph's first 60 frames to a null sink (graphRun)
//    door   whole: the Export dialog's whole timeline on Standard (one ffmpeg);  clip: one clip on its own;  stream: the streamed engine's parts run one
//           after another into files, then its final encode (what Automatic picks over 2560 x 1440; the app pipes them instead)
//    zoom   z20: 2 -> 1 (KEN_BURNS);  z14: 1 -> 1.4.  Every photo also turns 0 -> 12 degrees.
// Rows go to REPORT/measurements.jsonl (ARTDADDY_SHRINK_REPORT moves it), with ARTDADDY_SHRINK_HEAD naming the code that ran.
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
        const motion: Motion = zoomName === "z14" ? { zoom: [1, 1.4], turn: [0, 12] } : KEN_BURNS;
        const runs: Metered[] = [];
        const { ctx, ids } = await reel4k(scenario, n, motion, runs);
        useExportJob.setState({ engine: "file-sequence-v1" });
        const t0 = performance.now();
        const { peakRss, value } = await sampledRss(async (): Promise<unknown> => {
          if (shape.startsWith("g"))
            return graphRun(ctx, runs, 60, door === "clip" ? "clip" : "whole");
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
