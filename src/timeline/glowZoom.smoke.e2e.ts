// art-daddy/backlog#739: a video that zooms (fit cover, scale keyframes) under a glow kept today's per-pixel `geq` for its zoom's
// aperture, an expression of the eased zoom evaluated for every pixel of every frame at the picture's pre-scaled size, and its export
// crawled at a fiftieth of real time. The glow's bloom runs before the alpha stage, on the opaque picture, so such a clip now takes the
// exact mask stream any other zoom takes. This runs the export's own graph through the shipped ffmpeg both ways and judges the run and
// the frames: the faster route must cost well under half of today's processor time, and give today's pictures, bit for bit.
//   npx vitest run --config vitest.smoke.config.ts src/timeline/glowZoom.smoke.e2e.ts
import { promises as fsp } from "node:fs";
import os from "node:os";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { ff, nodeRunner } from "../tools/__e2e";
import { joinPath } from "../tools/store";
import type { LeanOptions } from "./leanOptions";
import { probeLean } from "./leanProbe";
import type { Timeline } from "./model";
import { buildRenderCommand } from "./render";

const ROOT = joinPath(os.tmpdir(), `artdaddy-glow-zoom-${Date.now()}`);
const FPS = 30;
const SECONDS = 1;
let film = "";

beforeAll(async () => {
  await fsp.mkdir(ROOT, { recursive: true });
  // A camera clip with highlights for the bloom to catch: testsrc2's white areas pass its threshold.
  film = joinPath(ROOT, "film.mp4");
  await ff([
    "-y",
    "-f",
    "lavfi",
    "-i",
    `testsrc2=s=320x180:r=${FPS}:d=${SECONDS}`,
    "-pix_fmt",
    "yuv420p",
    film,
  ]);
}, 60_000);
afterAll(async () => {
  await fsp.rm(ROOT, { recursive: true, force: true }).catch(() => undefined);
});

/** The shape of the film the card was found on: a portrait project, a cover clip that eases in by 5%, a glow and a vignette from the
 *  effects list. */
function glowingZoom(file: string): Timeline {
  return {
    canvas: { width: 108, height: 192, fps: FPS },
    tracks: [
      {
        id: "v",
        kind: "video",
        z: 0,
        clips: [
          {
            id: "c",
            kind: "video",
            media_ref: file,
            source_in: 0,
            source_out: SECONDS,
            timeline_in: 0,
            timeline_out: SECONDS,
            fit: "cover",
            transform: {
              position: { x: 0.5, y: 0.5 },
              scale: [
                { t: 0, v: 1, ease: "ease-in-out" },
                { t: SECONDS, v: 1.05 },
              ],
            },
            effects: [
              { type: "glow", params: { intensity: 14, opacity: 0.18 } },
              { type: "vignette", params: { vignette: 0.12 } },
            ],
          },
        ],
      },
    ],
  } as unknown as Timeline;
}

/** The picture just before the encoder (the plan's inputs and graph, its video output to framemd5), and the processor time ffmpeg
 *  itself measured making it: `-benchmark`'s user plus system time, the sum over all of its threads, so a busy machine moves it little. */
async function picturesAndTime(
  args: readonly string[],
  out: string,
): Promise<{ frames: string[]; cpuS: number }> {
  const graph = args.indexOf("-filter_complex");
  const map = args.indexOf("-map", graph);
  expect(graph).toBeGreaterThan(0);
  expect(map).toBeGreaterThan(graph);
  // `-benchmark` reports at the info level; the plan asks for warnings only
  const level = args.indexOf("-loglevel");
  const head = args.slice(0, graph + 2);
  if (level >= 0) head[level + 1] = "info";
  const argv = ["-benchmark", ...head, "-map", args[map + 1], "-f", "framemd5", out];
  const result = await nodeRunner.run("ffmpeg", argv);
  expect(result.code, result.stderr.slice(-800)).toBe(0);
  const bench = /bench: utime=([\d.]+)s stime=([\d.]+)s/.exec(result.stderr);
  expect(bench, "ffmpeg's own -benchmark line").not.toBeNull();
  const text = await fsp.readFile(out, "utf8");
  return {
    frames: text.split(/\r?\n/).filter((line) => line && !line.startsWith("#")),
    cpuS: Number(bench![1]) + Number(bench![2]),
  };
}

describe("art-daddy/backlog#739: a zoom under a glow takes the mask stream", () => {
  it("costs well under half of today's processor time and gives today's frames, bit for bit", async () => {
    const timeline = glowingZoom(film);
    const out = joinPath(ROOT, "glow.mp4");
    const asked: LeanOptions = { zoom: true, requests: [] };
    buildRenderCommand(timeline, out, { lean: asked });
    const probed = await probeLean(nodeRunner, asked.requests ?? [], undefined);
    const fast = buildRenderCommand(timeline, out, { lean: { zoom: true, probed } });
    const today = buildRenderCommand(timeline, out, { lean: { zoom: false } });
    // The faster route runs first, so the first read of the film falls on it.
    const a = await picturesAndTime(fast.args, joinPath(ROOT, "fast.md5"));
    const b = await picturesAndTime(today.args, joinPath(ROOT, "today.md5"));
    const told =
      `the faster route ${a.cpuS.toFixed(3)} s, today's ${b.cpuS.toFixed(3)} s ` +
      `(lean ${JSON.stringify(fast.lean)}, ${probed.size} probe answer(s))`;
    expect(a.cpuS, told).toBeLessThan(0.5 * b.cpuS);
    expect(a.frames.length).toBeGreaterThanOrEqual(SECONDS * FPS - 1);
    expect(a.frames).toEqual(b.frames);
    // ...and the frames move: the film is in them.
    expect(new Set(a.frames.map((line) => line.split(",").pop())).size).toBeGreaterThan(10);
    // The comparison proves something only if the two routes really differ, and both carry the glow.
    expect(fast.lean?.ran).toEqual(["zoom"]);
    expect(fast.filterComplex).toContain("alphamerge");
    expect(today.filterComplex).toContain("gte(X,(W-");
    for (const plan of [fast, today]) expect(plan.filterComplex).toContain("blend=c0_mode=screen");
  }, 180_000);
});
