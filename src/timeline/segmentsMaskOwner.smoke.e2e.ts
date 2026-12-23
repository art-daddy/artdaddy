// art-daddy/backlog#739 and art-daddy/backlog#831 together: what exists only once both are in. A segmented export (exportSegments.ts,
// art-daddy/backlog#474 phase 3) draws each of its parts with the builder that part's producer is drawn by, so it must decide every lean mask
// as that producer decides it. #739 lets a glowing zoom take the mask, but only the room the zooms without a glow leave of the export's one
// mask budget, and only where one owner holds that budget over every command that spends it (leanZoom.ts `ownMaskBudget`): the streamed
// export's producers are built under one (render.ts `segmentedRenderPlan`), and the segments over #831's part ranges under one too
// (`segmentedChipPlan` around `segmentedChipPlanOnce`). Built segment by segment instead, each segment owning the budget for itself alone,
// the first segment's glowing zooms take room that a grain-only zoom of the second had in the streamed export, and that zoom keeps its
// per-pixel geq there, which over grain gives other pictures (noise grains the alpha plane, which the mask replaces).
// The shape: 80 s at 30 fps, over one of today's parts, so the streamed engine halves it at frame 1,200, a frame of the chip's key frame grid
// (240); 40 cuts below it, more sources than one command takes, so Automatic streams it; above them four glowing zooms over the first half
// and three grain-only zooms over the second, each a cover zoom whose box turns from tall to wide and back (`pingPong`), so its aperture
// moves on nearly every frame, its mask takes about two boxes a frame, and the seven masks do not all fit the budget's 12,000 boxes.
// Planned as the export plans it (buildLeanRenderCommand: the lean switches as they stand, ffmpeg's answers, the second build), in segments
// and streamed (`segments: false`), each run command by command (its parts side by side, then the command that takes them) with every chip
// encode swapped for a lossless one on the chip's grid (exportSegments.smoke.e2e.ts `lossless`), and read back frame by frame:
// - route check (nothing rendered): the budget binds (the streamed export gives every grain-only zoom its mask and keeps a glowing zoom on
//   its geq), and each segment merges as many masks, of as many boxes, and keeps as many geqs as the producer of its part;
// - outcome guards: every frame handed to the encoder is the streamed export's; the segments joined have exactly the streamed (one-piece)
//   file's key frames, the chip's grid; and with the zoom switch off (every zoom on its geq) the second half's frames differ while the
//   first half's do not, so the comparison can fail where the grain is, and the glowing zooms' masks draw what their geq draws.
//   npx vitest run --config vitest.smoke.config.ts src/timeline/segmentsMaskOwner.smoke.e2e.ts
import { promises as fsp } from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { __resetExportFlags, __setExportFlag } from "../api/exportFlags";
import { ff, nodeRunner } from "../tools/__e2e";
import { chipVideoArgs } from "./exportEncoder";
import type { ExportOptions } from "./exportOptions";
import { LEAN_MAX_MASK_BOXES } from "./leanZoom";
import type { Timeline } from "./model";
import { buildLeanRenderCommand, type RenderPlan } from "./render";

const ROOT = path.join(os.tmpdir(), `artdaddy-segments-mask-owner-${Date.now()}`);
const CANVAS = { width: 96, height: 54, fps: 30 };
/** 80 s: over one of today's parts (exportParts.ts `STREAMED_PART_SECONDS`), so the streamed engine halves it. */
const FRAMES = 2400;
const HALF = FRAMES / 2;
const CUTS = 40;
/** The chip's key frame grid in its transcoding usage: an IDR every 240 frames (keyframeGrid.ts). */
const GRID = 240;
/** A zoom's box turns from tall to wide, or back, over this many frames. */
const RAMP = 48;
const GLOWS = 4;
const GRAINS = 3;
const chip = chipVideoArgs("amd", "medium");
const OPTIONS: ExportOptions = { engine: "auto", mode: "fast", chip: "amd", quality: "medium" };
const media = { cuts: "", zoom: "" };

beforeAll(async () => {
  await fsp.mkdir(ROOT, { recursive: true });
  media.cuts = path.join(ROOT, "cuts.mp4");
  media.zoom = path.join(ROOT, "zoom.mp4");
  await ff(["-y", "-v", "error", "-f", "lavfi", "-i", `testsrc2=s=96x54:r=30:d=3`, "-pix_fmt", "yuv420p", media.cuts]); // prettier-ignore
  await ff(["-y", "-v", "error", "-f", "lavfi", "-i", `testsrc2=s=192x108:r=30:d=41`, "-pix_fmt", "yuv420p", media.zoom]); // prettier-ignore
}, 120_000);
afterAll(async () => {
  await fsp.rm(ROOT, { recursive: true, force: true }).catch(() => undefined);
});

/** A cover zoom's scale keyframes over `frames`: its box turns from tall (a quarter of the canvas wide, all of it high) to wide (all of it wide,
 *  a quarter high) and back every RAMP frames, starting wide or tall. The aperture's rectangle moves on nearly every frame, so the mask takes a
 *  group of strips for nearly every frame (leanMasks.ts `maskStream`: one group per run of equal rectangles), two boxes each. */
function pingPong(frames: number, wide: boolean) {
  const keys = (full: boolean) =>
    Array.from({ length: Math.floor(frames / RAMP) + 1 }, (_, k) => ({
      t: k * RAMP,
      v: (k % 2 === 0) === full ? 1 : 0.25,
    }));
  return { scale_x: keys(wide), scale_y: keys(!wide) };
}
const GLOW = { type: "glow", params: { intensity: 35, opacity: 0.3 } };
const GRAIN = { type: "grain", params: { grain: 10 } };
/** The k-th zoom over [at, at + HALF), on a track of its own, left, middle or right of the canvas. */
const zoom = (id: string, at: number, k: number, effect: object) => ({
  id: `${id}-track`,
  kind: "video",
  clips: [
    {
      id,
      kind: "video",
      media_ref: media.zoom,
      source_in: 5 * k,
      source_out: 5 * k + HALF,
      timeline_in: at,
      timeline_out: at + HALF,
      fit: "cover",
      transform: { position: { x: 0.3 + 0.2 * (k % 3), y: 0.5 }, ...pingPong(HALF, k % 2 === 1) },
      effects: [effect],
    },
  ],
});
function timeline(): Timeline {
  const each = FRAMES / CUTS;
  const tracks = [
    {
      id: "cuts",
      kind: "video",
      clips: Array.from({ length: CUTS }, (_, k) => ({
        id: `c${k}`,
        kind: "video",
        media_ref: media.cuts,
        source_in: (k * 7) % 29,
        source_out: ((k * 7) % 29) + each,
        timeline_in: k * each,
        timeline_out: (k + 1) * each,
      })),
    },
    ...Array.from({ length: GLOWS }, (_, k) => zoom(`g${k}`, 0, k, GLOW)),
    ...Array.from({ length: GRAINS }, (_, k) => zoom(`n${k}`, HALF, k, GRAIN)),
  ];
  return {
    units: "frames",
    canvas: CANVAS,
    tracks: tracks.map((track, z) => ({ ...track, z })),
  } as unknown as Timeline;
}

/** The export's plan as the app builds it (buildLeanRenderCommand), in segments or streamed. */
const plan = (segments: boolean, out: string): Promise<RenderPlan> =>
  buildLeanRenderCommand(
    { runner: nodeRunner, signal: undefined },
    timeline(),
    out,
    segments ? OPTIONS : { ...OPTIONS, segments: false },
  );

/** A value made once, when a test first asks for it, for every test that reads it. */
function once<T>(make: () => Promise<T>): () => Promise<T> {
  let made: Promise<T> | undefined;
  return () => {
    if (made === undefined) made = make();
    return made;
  };
}

const plans = once(async () => ({
  segmented: await plan(true, path.join(ROOT, "segmented", "film.mp4")),
  streamed: await plan(false, path.join(ROOT, "streamed", "film.mp4")),
}));

/** Each drawing command's graph in order (a producer's, or a segment's), read from the file the plan stages it in. */
function graphs(p: RenderPlan): string[] {
  const files = new Map(p.assFiles.map((file) => [file.name, file.content]));
  return (p.steps ?? [])
    .filter((step) => step.role !== "audio")
    .map((step) => {
      const at = step.args.findIndex((a) => a === "-filter_complex" || a === "-/filter_complex");
      expect(at, "the command's graph").toBeGreaterThan(0);
      const graph =
        step.args[at] === "-/filter_complex" ? files.get(step.args[at + 1]) : step.args[at + 1];
      expect(graph, "the command's graph").toBeTruthy();
      return graph!;
    });
}
/** What a command's graph does with its zooms: the masks it merges, the boxes their streams draw, the zooms it leaves on the geq. */
const decisions = (graph: string) => ({
  masks: graph.match(/\[leanpic\d+\]\[leanfit\d+\]alphamerge/g)?.length ?? 0,
  boxes: graph
    .split(";")
    .filter((chain) => /\[leanmask\d+\]\s*$/.test(chain))
    .reduce((sum, chain) => sum + (chain.match(/drawbox=/g)?.length ?? 0), 0),
  // a masked zoom keeps today's aperture geq too, off while the picture is the size its mask was drawn for (art-daddy/backlog#965): not counted here
  geq: graph.match(/gte\(X,\(W-[^']*'(?!:enable='not\(eq\(w,)/g)?.length ?? 0,
});

const sequence = (args: readonly string[], seq: readonly string[], from = 0): number => {
  for (let i = from; i + seq.length <= args.length; i++)
    if (seq.every((token, offset) => args[i + offset] === token)) return i;
  return -1;
};

/** A command with the chip's encode swapped for a lossless one on the chip's key frame grid (a forced key frame an IDR that counts the grid
 *  again, as the chip's does: exportSegments.smoke.e2e.ts); a command that does not encode on the chip as it is. */
function lossless(args: readonly string[]): string[] {
  const out = [...args];
  const at = out.lastIndexOf("-c:v");
  if (at < 0 || out[at + 1] !== chip.codec) return out;
  const rate = sequence(out, chip.rate, at);
  expect(rate, "the chip's own rate control").toBeGreaterThan(at);
  out.splice(rate, chip.rate.length, "-preset", "ultrafast", "-qp", "0", "-g", String(GRID), "-sc_threshold", "0"); // prettier-ignore
  out[at + 1] = "libx264";
  const idr = sequence(out, ["-forced_idr", "1"], at);
  if (idr >= 0) out[idr] = "-forced-idr";
  return out;
}

/** Runs a plan's commands in a folder of its own: the streamed plan's producers (each writes its part to a file, the bytes the app's pipe
 *  carries) and final; the segmented plan's segments and join. Every chip encode is lossless. The commands before the last each write a file
 *  of their own and read none of the others' (the last reads them all), so they run side by side: each is one ffmpeg graph on one core, a
 *  part's masks (thousands of `drawbox`es) or geqs take minutes of it, and one after another they ran past the case's deadline on a busy PC. */
async function runPlan(p: RenderPlan, dir: string): Promise<void> {
  await fsp.mkdir(dir, { recursive: true });
  for (const file of p.assFiles) await fsp.writeFile(path.join(dir, file.name), file.content);
  const run = async (command: readonly string[]) => {
    const args = lossless(command);
    const r = await nodeRunner.run("ffmpeg", args, undefined, dir);
    expect(r.code, `${args.slice(-1)[0]}: ${r.stderr.slice(-1500)}`).toBe(0);
  };
  const before = [...(p.audio ? [p.audio.args] : []), ...(p.steps ?? []).map((step) => step.args)];
  const files = before.map((args) => args[args.length - 1]);
  expect(new Set(files).size, "each command before the last writes a file of its own").toBe(
    files.length,
  );
  expect(
    before.filter((args) => args.slice(0, -1).some((arg) => files.includes(arg))),
    "the commands before the last that read another's file",
  ).toEqual([]);
  await Promise.all(before.map(run));
  await run(p.args);
}

/** Every decoded video frame's checksum, in order. */
async function frames(file: string): Promise<string[]> {
  const r = await nodeRunner.run("ffmpeg", ["-v", "error", "-i", file, "-map", "0:v:0", "-f", "framemd5", "-"]); // prettier-ignore
  expect(r.code, r.stderr.slice(-600)).toBe(0);
  return r.stdout
    .split(/\r?\n/)
    .filter((line) => line && !line.startsWith("#"))
    .map((line) => line.split(",").at(-1)!.trim());
}

/** The video's frame count and its key frames by frame number: the packets the file marks as keys, in the order of their times. */
async function keyframes(file: string): Promise<{ frames: number; keys: number[] }> {
  const r = await nodeRunner.run("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries", "packet=pts,flags", "-of", "csv=p=0", file]); // prettier-ignore
  expect(r.code, r.stderr.slice(-600)).toBe(0);
  const packets = r.stdout
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => {
      const [pts, flags = ""] = line.split(",");
      return { pts: Number(pts), key: flags.includes("K") };
    });
  expect(packets.every((packet) => Number.isFinite(packet.pts))).toBe(true);
  packets.sort((x, y) => x.pts - y.pts);
  return {
    frames: packets.length,
    keys: packets.flatMap((packet, frame) => (packet.key ? [frame] : [])),
  };
}

/** Both plans run, with their files: `a` the segments joined, `b` the streamed export. */
const runs = once(async () => {
  const { segmented, streamed } = await plans();
  await Promise.all([
    runPlan(segmented, path.join(ROOT, "segmented")),
    runPlan(streamed, path.join(ROOT, "streamed")),
  ]);
  return {
    segmented,
    a: path.join(ROOT, "segmented", "film.mp4"),
    b: path.join(ROOT, "streamed", "film.mp4"),
  };
});

describe("a segmented export's glowing zooms take only the mask room its zooms without a glow leave, across its segments", () => {
  it("route check: the budget binds, and each segment decides every mask as the producer of its part", async () => {
    const { segmented, streamed } = await plans();
    const producers = graphs(streamed).map(decisions);
    const told = JSON.stringify({ producers, segments: graphs(segmented).map(decisions) });
    expect(streamed.transport, told).toBe("partition-pipes-v1");
    expect(segmented.segments, told).toEqual({ count: 2, frames: [HALF, HALF] });
    expect(producers, told).toHaveLength(2);
    // The second part: every grain-only zoom takes its mask. The first: its glowing zooms take what those leave, some of them and not all.
    expect(producers[1], told).toMatchObject({ masks: GRAINS, geq: 0 });
    expect(producers[0].masks + producers[0].geq, told).toBe(GLOWS);
    expect(producers[0].masks, told).toBeGreaterThan(0);
    expect(producers[0].geq, told).toBeGreaterThan(0);
    expect(producers[0].boxes + producers[1].boxes, told).toBeLessThanOrEqual(LEAN_MAX_MASK_BOXES);
    // Had the first part's glowing zooms the whole budget, as a segment that owns it alone gives them, the grain-only zooms would not all fit.
    const perGlow = producers[0].boxes / producers[0].masks;
    expect(GLOWS * perGlow + producers[1].boxes, told).toBeGreaterThan(LEAN_MAX_MASK_BOXES);
    expect(graphs(segmented).map(decisions), told).toEqual(producers);
  }, 120_000);

  it("outcome guard: every frame handed to the encoder is the streamed export's", async () => {
    const { a, b } = await runs();
    const pictures = { segmented: await frames(a), streamed: await frames(b) };
    expect(pictures.streamed.length, "the streamed export's frames").toBe(FRAMES);
    expect(pictures.segmented.length, "as many frames").toBe(FRAMES);
    expect(new Set(pictures.streamed).size, "the frames move").toBeGreaterThan(FRAMES / 2);
    expect(
      pictures.segmented.flatMap((sum, k) => (sum === pictures.streamed[k] ? [] : [k])),
      "the frames handed to the encoder that differ",
    ).toEqual([]);
  }, 900_000);

  it("outcome guard: the segments joined have exactly the one-piece file's key frames, the chip's grid", async () => {
    const { segmented, a, b } = await runs();
    const starts = segmented.segments!.frames.map((_, k, all) =>
      all.slice(0, k).reduce((sum, n) => sum + n, 0),
    );
    expect(starts).toEqual([0, HALF]);
    expect(
      starts.filter((start) => start % GRID !== 0),
      "the joins off the grid",
    ).toEqual([]);
    const one = await keyframes(b);
    const joined = await keyframes(a);
    expect(joined.frames, "as many frames").toBe(one.frames);
    expect(one.keys, "the streamed export's key frames: the grid").toEqual(
      Array.from({ length: Math.ceil(one.frames / GRID) }, (_, k) => k * GRID),
    );
    expect(joined.keys, "the key frames of the segments joined: the streamed export's").toEqual(
      one.keys,
    );
  }, 900_000);

  it("outcome guard: with the zoom switch off the second half's frames differ and the first half's do not, so the comparison can fail", async () => {
    __setExportFlag("lean_zoom", false);
    let off: RenderPlan;
    try {
      off = await plan(false, path.join(ROOT, "off", "film.mp4"));
    } finally {
      __resetExportFlags();
    }
    expect(graphs(off).map(decisions)).toEqual([
      { masks: 0, boxes: 0, geq: GLOWS },
      { masks: 0, boxes: 0, geq: GRAINS },
    ]);
    await runPlan(off, path.join(ROOT, "off"));
    const { b } = await runs();
    const pictures = { off: await frames(path.join(ROOT, "off", "film.mp4")), on: await frames(b) };
    expect(pictures.off.length).toBe(FRAMES);
    const differ = pictures.off.flatMap((sum, k) => (sum === pictures.on[k] ? [] : [k]));
    expect(
      differ.filter((k) => k < HALF),
      "the first half's frames that differ",
    ).toEqual([]);
    expect(differ.length, "the second half's frames that differ").toBeGreaterThan(HALF / 2);
  }, 900_000);
});
