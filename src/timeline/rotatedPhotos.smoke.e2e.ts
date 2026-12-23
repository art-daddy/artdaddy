// art-daddy/backlog#276: photos that turn while they zoom (rotation and scale keyframes) made an export render all of their
// frames long before they were shown and hold them: it sat in "preparing" with no picture while its memory grew, and stopped at
// the render's memory cap with nothing written. This exports turning, zooming photos placed late on a timeline through the
// shipped ffmpeg and judges the run and the FILE: the render's peak memory against the same timeline without the turns, when its
// first picture came, and that the turned pictures are in the file. A second part proves that the faster route a turning zoom
// now takes (the exact mask stream instead of a per-pixel geq) leaves its pictures unchanged, frame for frame.
//   npx vitest run --config vitest.smoke.config.ts src/timeline/rotatedPhotos.smoke.e2e.ts
import { spawn } from "node:child_process";
import { promises as fsp } from "node:fs";
import os from "node:os";
import { performance } from "node:perf_hooks";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { CommandResult, CommandRunner } from "../tools/command";
import type { ClientToolContext } from "../tools/context";
import { ffmpegPolicy } from "../tools/ffmpegPolicy";
import {
  ff,
  framePng,
  installE2EDocuments,
  libRef,
  measureColor,
  mkCtx,
  nodeFs,
  nodeRunner,
  openE2EDoc,
  probe,
  resetE2EDocuments,
} from "../tools/__e2e";
import { joinPath } from "../tools/store";
import { shippedSidecar } from "../test/sidecars";
import { ensureTimeline } from "./engine";
import { whenExportEnds } from "./exportQueue";
import type { LeanOptions } from "./leanOptions";
import { probeLean } from "./leanProbe";
import type { Timeline } from "./model";
import { setCanvasTool } from "./ops";
import { addClipsTool } from "./placement";
import { setClipPropertiesTool, setKeyframesTool } from "./props";
import { buildRenderCommand, exportTimelineTool } from "./render";

type Rec = Record<string, unknown>;

const ROOT = joinPath(os.tmpdir(), `artdaddy-rotated-photos-${Date.now()}`);
const W = 540;
const H = 960;
const FPS = 30;
/** The lead video, then three photos of PHOTO frames each. */
const LEAD = 2 * FPS;
const PHOTO = 45;
let photo = "";
let lead = "";

beforeAll(async () => {
  installE2EDocuments();
  await nodeFs.mkdir(ROOT);
  // A bright portrait photo with a grid, larger than the canvas (it is held once and scaled down, as a phone photo is).
  photo = joinPath(ROOT, "photo.jpg");
  await ff([
    "-y",
    "-f",
    "lavfi",
    "-i",
    "color=c=0xF0D060:s=2400x3200,drawgrid=w=200:h=200:t=8:c=0xA08030",
    "-frames:v",
    "1",
    "-pix_fmt",
    "yuvj420p",
    photo,
  ]);
  lead = joinPath(ROOT, "lead.mp4");
  await ff([
    "-y",
    "-f",
    "lavfi",
    "-i",
    `testsrc2=s=${W}x${H}:r=${FPS}:d=${LEAD / FPS}`,
    "-pix_fmt",
    "yuv420p",
    lead,
  ]);
}, 60_000);
afterAll(async () => {
  await resetE2EDocuments();
  await fsp.rm(ROOT, { recursive: true, force: true }).catch(() => undefined);
});

/** One render of an export, as ffmpeg itself measured it. */
interface Metered {
  /** From the start of the process to the first progress report with a frame written. */
  firstPictureMs: number | null;
  wallMs: number;
  /** ffmpeg's own `-benchmark` peak: the commit charge on Windows, the resident size elsewhere (macOS reports bytes under
   *  the same label; only ratios of two runs on one machine are asserted). */
  peak: number | null;
  code: number | null;
}

/** nodeRunner, except that the export's render command (it reports progress and runs a graph) also reports ffmpeg's peak
 *  memory and its progress every 50 ms, so its first picture is timed to a few frames. */
function meteredRunner(runs: Metered[]): CommandRunner {
  return {
    run(program, args, signal, cwd, onStdout): Promise<CommandResult> {
      const graph = args.includes("-filter_complex") || args.includes("-/filter_complex");
      if (program !== "ffmpeg" || !args.includes("-progress") || !graph)
        return nodeRunner.run(program, args, signal, cwd, onStdout);
      const level = args.indexOf("-loglevel");
      const told = level >= 0 ? args.map((a, k) => (k === level + 1 ? "info" : a)) : args;
      const argv = ffmpegPolicy("ffmpeg", ["-benchmark", "-stats_period", "0.05", ...told]);
      return new Promise((resolve) => {
        const started = performance.now();
        const run: Metered = { firstPictureMs: null, wallMs: 0, peak: null, code: null };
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
          run.peak = bench ? Number(bench[1]) : null;
          resolve({ code, stdout, stderr });
        });
      });
    },
  };
}

async function project(
  name: string,
  runs: Metered[],
): Promise<{ dir: string; ctx: ClientToolContext }> {
  const dir = joinPath(ROOT, name);
  await nodeFs.mkdir(dir);
  await openE2EDoc(dir);
  const ctx: ClientToolContext = { ...mkCtx(dir), runner: meteredRunner(runs) };
  await ensureTimeline(ctx.store);
  expect(((await setCanvasTool({ width: W, height: H, fps: FPS }, ctx)) as Rec).ok).toBe(true);
  return { dir, ctx };
}

/** The lead video, then three photos that zoom out from 2 to 1 (a phone photo is held at twice the canvas, as a Ken Burns
 *  move does) and, when `turn`, turn 0 to 30 degrees over their own length. */
async function photoReel(ctx: ClientToolContext, turn: boolean): Promise<void> {
  const leadRef = await libRef(ctx, lead, "video");
  const placed = (await addClipsTool(
    { entries: [{ media_ref: leadRef, timeline_in: 0, source_span: [0, LEAD / FPS] }] },
    ctx,
  )) as Rec;
  expect(placed.ok, JSON.stringify(placed)).toBe(true);
  const ref = await libRef(ctx, photo, "image");
  for (let k = 0; k < 3; k++) {
    const at = LEAD + k * PHOTO;
    const r = (await addClipsTool(
      { entries: [{ media_ref: ref, timeline_in: at, timeline_out: at + PHOTO }] },
      ctx,
    )) as Rec;
    expect(r.ok, JSON.stringify(r)).toBe(true);
    const id = String((r.created as Rec[])[0].clip_id);
    expect(((await setClipPropertiesTool({ clip_ids: [id], fit: "cover" }, ctx)) as Rec).ok).toBe(
      true,
    );
    const zoom = [
      { t: 0, v: 2 },
      { t: PHOTO - 1, v: 1 },
    ];
    const zoomed = await setKeyframesTool({ clip_id: id, property: "scale", keyframes: zoom }, ctx);
    expect((zoomed as Rec).ok, JSON.stringify(zoomed)).toBe(true);
    if (!turn) continue;
    const angle = [
      { t: 0, v: 0 },
      { t: PHOTO - 1, v: 30 },
    ];
    const turned = await setKeyframesTool(
      { clip_id: id, property: "rotate", keyframes: angle },
      ctx,
    );
    expect((turned as Rec).ok, JSON.stringify(turned)).toBe(true);
  }
}

async function exported(ctx: ClientToolContext, name: string): Promise<string> {
  const res = (await exportTimelineTool({ name }, ctx)) as Rec;
  expect(res.ok, JSON.stringify(res)).toBe(true);
  const ended = await whenExportEnds(String(res.job_id));
  expect(ended?.state, JSON.stringify(ended)).toBe("done");
  return ctx.store.exportPath(`${name}.mp4`);
}

/** Mean luma (0..1) of `vf`'s crop of the frame at `atSec`. */
async function lumaAt(ctx: ClientToolContext, mp4: string, dir: string, atSec: number, vf: string) {
  const png = await framePng(mp4, joinPath(dir, `l${atSec}-${vf.replace(/\W/g, "")}.png`), {
    atSec,
    vf,
  });
  return (await measureColor(ctx, png)).luma;
}

/** 24 px squares at the canvas's four corners: a picture turned 29 degrees at 1.02 times the canvas leaves each of them whole. */
const CORNERS = [
  "crop=24:24:0:0",
  `crop=24:24:${W - 24}:0`,
  `crop=24:24:0:${H - 24}`,
  `crop=24:24:${W - 24}:${H - 24}`,
];

describe("art-daddy/backlog#276: photos that turn while they zoom, late on a timeline", () => {
  // Two exports and a dozen decoded frames: 34 s on a quiet PC, 115 to 146 s in the 0.32.1 release smoke while other work loaded
  // it (art-daddy/backlog#986). The limit is there to end a hung export, so it is set where only a hang reaches it.
  const CASE_MS = 10 * 60_000;
  it(
    "export within the memory of the same reel unturned, show their first picture early, and the turn is in the file",
    async () => {
      const plainRuns: Metered[] = [];
      const plain = await project("unturned", plainRuns);
      await photoReel(plain.ctx, false);
      const plainMp4 = await exported(plain.ctx, "unturned");

      const turnedRuns: Metered[] = [];
      const turned = await project("turned", turnedRuns);
      await photoReel(turned.ctx, true);
      const turnedMp4 = await exported(turned.ctx, "turned");

      expect(plainRuns).toHaveLength(1);
      expect(turnedRuns).toHaveLength(1);
      const [p] = plainRuns;
      const [t] = turnedRuns;
      console.log(
        `[backlog#276] unturned: peak ${p.peak} first ${p.firstPictureMs?.toFixed(0)} ms wall ${p.wallMs.toFixed(0)} ms; ` +
          `turned: peak ${t.peak} first ${t.firstPictureMs?.toFixed(0)} ms wall ${t.wallMs.toFixed(0)} ms`,
      );
      expect(p.peak).not.toBeNull();
      expect(t.peak).not.toBeNull();
      // Memory: a turned photo is rendered at its largest size, so the few frames in flight cost more than unturned ones (about
      // 1.2 times the unturned export, measured); rendering all of the photos' frames ahead and holding them cost several times it.
      // Soft, so such a run is judged on its first picture too.
      expect.soft(t.peak!).toBeLessThan(2 * p.peak!);
      // First picture: early in its own render, as the unturned reel's is (both wait only for the lead video and the photos' first
      // frames), not after the photos at its end were all rendered (0.29.1: 159 s into a 160 s render, measured). Each run is timed
      // against its own length, so a PC that other work slows stretches both numbers alike: the old bound, twice the unturned reel's
      // first picture plus 2 s, compared two exports run one after the other, and failed a release on a loaded PC with the turned
      // reel's first picture at 8.4 s, 0.1 of its 85 s render (art-daddy/backlog#986). Healthy: 0.04 to 0.15 of the render over 23
      // release runs, loaded or quiet.
      expect(t.firstPictureMs).not.toBeNull();
      expect(p.firstPictureMs).not.toBeNull();
      expect(t.firstPictureMs! / t.wallMs).toBeLessThan(0.5);

      const info = await probe(turnedMp4);
      expect([info.width, info.height]).toEqual([W, H]);
      expect(info.vDurationS).toBeGreaterThan((LEAD + 3 * PHOTO) / FPS - 0.1);
      // The second photo: unturned at its first frame (twice the canvas, it covers it to its corners), turned 29 degrees near
      // its last (the turned picture leaves the canvas's corners), in the middle of the canvas all along; the unturned reel's
      // corners stay covered, so the dark corners are the turn and not the zoom.
      const start = (LEAD + PHOTO + 1) / FPS;
      const end = (LEAD + 2 * PHOTO - 2) / FPS;
      const centre = `crop=120:120:${W / 2 - 60}:${H / 2 - 60}`;
      for (const corner of CORNERS) {
        expect(
          await lumaAt(turned.ctx, turnedMp4, turned.dir, start, corner),
          corner,
        ).toBeGreaterThan(0.4);
        expect(await lumaAt(turned.ctx, turnedMp4, turned.dir, end, corner), corner).toBeLessThan(
          0.1,
        );
        expect(await lumaAt(plain.ctx, plainMp4, plain.dir, end, corner), corner).toBeGreaterThan(
          0.4,
        );
      }
      expect(await lumaAt(turned.ctx, turnedMp4, turned.dir, end, centre)).toBeGreaterThan(0.4);
    },
    CASE_MS,
  );
});

/** A timeline in seconds with one cover photo that zooms and turns over 1.5 s (and fades in): the shape the faster route now takes. */
function turningZoom(
  file: string,
  o: { scale: [number, number]; rotate: [number, number]; fade: boolean } = {
    scale: [1, 1.2],
    rotate: [4, -6],
    fade: true,
  },
): Timeline {
  return {
    canvas: { width: W, height: H, fps: FPS },
    tracks: [
      {
        id: "v",
        kind: "video",
        z: 0,
        clips: [
          {
            id: "p",
            kind: "image",
            media_ref: file,
            timeline_in: 0,
            timeline_out: 1.5,
            fit: "cover",
            ...(o.fade ? { fade: { in: 0.4 } } : {}),
            rotate: [
              { t: 0, v: o.rotate[0] },
              { t: 1.5, v: o.rotate[1] },
            ],
            transform: {
              position: { x: 0.5, y: 0.5 },
              scale: [
                { t: 0, v: o.scale[0] },
                { t: 1.5, v: o.scale[1] },
              ],
            },
          },
        ],
      },
    ],
  } as unknown as Timeline;
}

/** The picture just before the encoder: the plan's inputs and graph, its video output to framemd5. */
async function frameHashes(args: readonly string[], out: string): Promise<string[]> {
  const graph = args.indexOf("-filter_complex");
  const map = args.indexOf("-map", graph);
  expect(graph).toBeGreaterThan(0);
  expect(map).toBeGreaterThan(graph);
  await ff([...args.slice(0, graph + 2), "-map", args[map + 1], "-f", "framemd5", out]);
  const text = await fsp.readFile(out, "utf8");
  return text.split(/\r?\n/).filter((line) => line && !line.startsWith("#"));
}

describe("art-daddy/backlog#276: the faster route of a turning zoom leaves its pictures unchanged", () => {
  it("the mask stream and today's per-pixel geq give the same frames, bit for bit", async () => {
    const textured = joinPath(ROOT, "textured.jpg");
    await ff(["-y", "-f", "lavfi", "-i", "testsrc2=s=1200x1600:d=1", "-frames:v", "1", textured]);
    const timeline = turningZoom(textured);
    const out = joinPath(ROOT, "parity.mp4");
    const asked: LeanOptions = { zoom: true, requests: [] };
    buildRenderCommand(timeline, out, { lean: asked });
    const probed = await probeLean(nodeRunner, asked.requests ?? [], undefined);
    expect(probed.size).toBe(1);
    const fast = buildRenderCommand(timeline, out, { lean: { zoom: true, probed } });
    const today = buildRenderCommand(timeline, out, { lean: { zoom: false } });
    // The comparison proves something only if the two routes really differ.
    expect(fast.lean?.ran).toEqual(["zoom"]);
    expect(fast.filterComplex).toContain("alphamerge");
    expect(today.filterComplex).toContain("gte(X,(W-");
    const a = await frameHashes(fast.args, joinPath(ROOT, "fast.md5"));
    const b = await frameHashes(today.args, joinPath(ROOT, "today.md5"));
    expect(a.length).toBeGreaterThanOrEqual(1.5 * FPS - 1);
    expect(a).toEqual(b);
    // ...and the frames move: the turn and the zoom are in them.
    expect(new Set(a.map((line) => line.split(",").pop())).size).toBeGreaterThan(30);
  }, 180_000);

  // The preview draws a cover photo as its box, turned about its centre: the box covers s*s of the canvas whatever the turn,
  // and spans w*cos(a) + h*sin(a) across. A turned picture that kept its first size (the zoom read through scale's `ref`
  // input, frozen) or lost its turn fails one of the two, frame by frame.
  it("the turned picture has its zoom's size and its turn's span on every frame", async () => {
    const file = joinPath(ROOT, "box.mp4");
    const timeline = turningZoom(photo, { scale: [0.8, 0.5], rotate: [0, 30], fade: false });
    const plan = buildRenderCommand(timeline, file, {});
    const raw = joinPath(ROOT, "box.gray");
    const graph = plan.args.indexOf("-filter_complex");
    const map = plan.args.indexOf("-map", graph);
    await ff([
      ...plan.args.slice(0, graph + 2),
      "-map",
      plan.args[map + 1],
      "-pix_fmt",
      "gray",
      "-f",
      "rawvideo",
      raw,
    ]);
    const bytes = await fsp.readFile(raw);
    const frames = Math.floor(bytes.length / (W * H));
    expect(frames).toBeGreaterThanOrEqual(1.5 * FPS - 1);
    for (const k of [0, 11, 22, 33, 44]) {
      const t = k / FPS;
      const s = 0.8 - (0.3 * t) / 1.5;
      const a = (30 * t * Math.PI) / (1.5 * 180);
      const [bw, bh] = [s * W, s * H];
      let lit = 0;
      let [x0, x1, y0, y1] = [W, -1, H, -1];
      for (let y = 0; y < H; y++)
        for (let x = 0; x < W; x++)
          if (bytes[k * W * H + y * W + x] > 64) {
            lit++;
            x0 = Math.min(x0, x);
            x1 = Math.max(x1, x);
            y0 = Math.min(y0, y);
            y1 = Math.max(y1, y);
          }
      const at = `frame ${k}`;
      expect(Math.abs(lit / (W * H) - s * s), at).toBeLessThan(0.015);
      expect(Math.abs(x1 - x0 + 1 - (bw * Math.cos(a) + bh * Math.sin(a))), at).toBeLessThan(8);
      expect(Math.abs(y1 - y0 + 1 - (bw * Math.sin(a) + bh * Math.cos(a))), at).toBeLessThan(8);
    }
  }, 120_000);
});
