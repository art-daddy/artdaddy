// art-daddy/backlog#869: a glow after an RGB grade brightened only green. ffmpeg runs the RGB grades (every colour knob
// but the five that are `eq`) in planar RGB, and the glow's screen blend followed it there, where its first plane is
// green: the bloom went into green alone and the picture turned green where it should turn brighter. Every colour knob of
// the catalog (read from the registry, so a new one is walked too) grades a light, even picture, once alone (A) and once
// followed by the glow effect (B), and the same glow is drawn over A's colours with no grade before it (C, A's lossless
// export as the clip's footage). B must be brighter than A in red, green and blue, and match C within TOLERANCE in each,
// in the export and in a look at one frame. Every video effect of the catalog before the glow is walked the same way (a
// custom effect's text can hold any filter, so it carries an RGB one here). A photo with a transparent half keeps that
// half transparent through a grade and a glow (the layer beneath shows), and its opaque half blooms in all three channels.
// Run: npx vitest run --config vitest.smoke.config.ts src/timeline/glowAfterGrade.smoke.e2e.ts
import { spawn } from "node:child_process";
import { promises as fsp } from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterAll, beforeAll, expect, it } from "vitest";

import { allEffects } from "../contract";
import { ff, mkCtx } from "../tools/__e2e";
import type { ClientToolContext } from "../tools/context";
import { shippedSidecar, shippedSidecarPath } from "../test/sidecars";
import { resolveEffect, resolveGrade } from "./effectRegistry";
import type { Timeline } from "./model";
import { buildRenderCommand, runRenderPlan } from "./render";

type Any = any; // eslint-disable-line @typescript-eslint/no-explicit-any

const W = 320;
const H = 180;
const FPS = 30;
/** The frame each case reads, and the clip's length in frames. */
const FRAME = 6;
const LENGTH = 12;
/** The most the glow after a grade may differ from the glow over the graded colours, per channel, in 8-bit levels of the
 *  mean over the middle block (measured at 2 at most with the bundled ffmpeg). */
const TOLERANCE = 3;
/** The least the glow must brighten each channel. Measured at 10 to 25 with the glow below; before the fix red and blue
 *  did not move at all. */
const LIFT = 8;
/** The light, even picture every knob grades: its luma (about 210 of 235) is past the glow's bloom threshold (200), and
 *  each channel is low enough to brighten. */
const BASE = "0xE0E6DA";
/** A value of each colour knob that keeps the graded picture bright enough to bloom (luma 204 or more) with room to
 *  brighten in every channel (each picked by measurement). A hue turns its wheel's amount, so it carries one. */
const VALUES: Record<string, () => Record<string, unknown>> = {
  exposure: () => ({ exposure: 0.05 }),
  brightness: () => ({ brightness: 0.02 }),
  contrast: () => ({ contrast: 1.1 }),
  saturation: () => ({ saturation: 1.2 }),
  gamma: () => ({ gamma: 1.1 }),
  vibrance: () => ({ vibrance: 0.3 }),
  temperature: () => ({ temperature: 6200 }),
  tint: () => ({ tint: 0.1 }),
  highlights: () => ({ highlights: -0.1 }),
  shadows: () => ({ shadows: 0.2 }),
  blacks: () => ({ blacks: 0.1 }),
  whites: () => ({ whites: 0.05 }),
  shadowsHue: () => ({ shadowsHue: 200, shadowsAmount: 0.3 }),
  shadowsAmount: () => ({ shadowsAmount: 0.3 }),
  shadowsLum: () => ({ shadowsLum: 0.2 }),
  midsHue: () => ({ midsHue: 200, midsAmount: 0.3 }),
  midsAmount: () => ({ midsAmount: 0.3 }),
  midsGamma: () => ({ midsGamma: 1.1 }),
  highsHue: () => ({ highsHue: 200, highsAmount: 0.2 }),
  highsAmount: () => ({ highsAmount: 0.15 }),
  highsGain: () => ({ highsGain: 0.97 }),
  masterCurve: () => ({ masterCurve: curve(0.55) }),
  redCurve: () => ({ redCurve: curve(0.45) }),
  greenCurve: () => ({ greenCurve: curve(0.45) }),
  blueCurve: () => ({ blueCurve: curve(0.55) }),
  lut: () => ({ lut }),
};
const curve = (mid: number): number[][] => [
  [0, 0],
  [0.5, mid],
  [1, 1],
];
const KNOBS = allEffects()
  .filter((effect) => effect.kind === "color")
  .flatMap((effect) => (effect.params as Array<{ key: string }>).map((p) => p.key));
/** The params of each video effect before the glow, picked like VALUES. */
const EFFECT_VALUES: Record<string, Record<string, unknown>> = {
  blur: { radius: 4 },
  sharpen: { sharpness: 1 },
  motion: { frames: 3 },
  denoise: { strength: 4 },
  grain: { grain: 10 },
  vignette: { vignette: 0.3 },
  clarity: { clarity: 0.3, dehaze: 0.1 },
  chroma: { color: "#00FF00", similarity: 0.1, blend: 0.05 },
  custom: { expr: "colorchannelmixer=rr=1:gg=1:bb=1" },
};
const EFFECTS = allEffects()
  .filter((effect) => effect.kind === "video" && effect.id !== "glow")
  .map((effect) => effect.id);

const dir = path.join(os.tmpdir(), `artdaddy-glowgrade-${Date.now()}`);
let ctx: ClientToolContext;
/** The light, even picture, without loss. */
let even: string;
/** A red layer, without loss. */
let red: string;
/** A photo of the light colour whose left half is transparent. */
let halfClear: string;
/** A mild warm LUT, which keeps the picture light. */
let lut: string;

function ffmpegPath(): string {
  return shippedSidecar("ffmpeg") ?? shippedSidecarPath("ffmpeg");
}

/** ffmpeg's stdout as BYTES (the shared runner decodes stdout as text). */
function ffBytes(args: string[]): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = spawn(ffmpegPath(), ["-hide_banner", "-loglevel", "error", ...args], {
      windowsHide: true,
    });
    const out: Buffer[] = [];
    let err = "";
    child.stdout.on("data", (d: Buffer) => out.push(d));
    child.stderr.on("data", (d) => (err += String(d)));
    child.on("error", reject);
    child.on("close", (code) =>
      code === 0 ? resolve(Buffer.concat(out)) : reject(new Error(`ffmpeg ${code}: ${err}`)),
    );
  });
}

const sec = (frames: number): number => frames / FPS;
const track = (id: string, z: number, media: string, extra: Any = {}): Any => ({
  id: `${id}-track`,
  kind: "video",
  z,
  clips: [
    {
      id,
      media_ref: media,
      timeline_in: 0,
      timeline_out: sec(LENGTH),
      source_in: 0,
      source_out: sec(LENGTH),
      fit: "stretch",
      ...extra,
    },
  ],
});
const scene = (...tracks: Any[]): Timeline =>
  ({ canvas: { width: W, height: H, fps: FPS }, tracks }) as Timeline;
/** One clip of `media` filling the canvas, with `fields`. */
const alone = (media: string, fields: Any = {}): Timeline => scene(track("clip", 0, media, fields));

/** Frame FRAME of the export, encoded losslessly: the file, and the frame as raw rgb24. */
async function exportFrame(tl: Timeline, tag: string): Promise<{ file: string; rgb: Buffer }> {
  const file = path.join(dir, `${tag}.mkv`);
  const plan = buildRenderCommand(tl, file);
  const args = [...plan.args];
  const i = args.indexOf("-c:v");
  args.splice(i, 2, "-c:v", "libx264", "-qp", "0", "-preset", "ultrafast");
  const r = await runRenderPlan(ctx, { ...plan, args });
  expect(r.code, r.stderr.slice(-600)).toBe(0);
  const rgb = await ffBytes([
    "-i",
    file,
    "-vf",
    `select=eq(n\\,${FRAME})`,
    "-frames:v",
    "1",
    "-f",
    "rawvideo",
    "-pix_fmt",
    "rgb24",
    "-",
  ]);
  return { file, rgb };
}

/** A look at frame FRAME (a frame window), written as raw rgb24. */
async function lookFrame(tl: Timeline, tag: string): Promise<Buffer> {
  const out = path.join(dir, `${tag}_look.rgb`);
  const plan = buildRenderCommand(
    tl,
    out,
    {},
    { frame: FRAME, outputArgs: ["-f", "rawvideo", "-pix_fmt", "rgb24"] },
  );
  const r = await runRenderPlan(ctx, plan);
  expect(r.code, r.stderr.slice(-600)).toBe(0);
  return fsp.readFile(out);
}

type RGB = [number, number, number];
/** The mean red, green and blue of a raw rgb24 frame over [x0, x1) by [y0, y1). */
function mean(frame: Buffer, x0: number, x1: number, y0: number, y1: number): RGB {
  expect(frame.length, "a whole rgb24 frame").toBe(W * H * 3);
  const sum: RGB = [0, 0, 0];
  for (let y = y0; y < y1; y++)
    for (let x = x0; x < x1; x++) for (let c = 0; c < 3; c++) sum[c] += frame[(y * W + x) * 3 + c];
  const n = (x1 - x0) * (y1 - y0);
  return sum.map((s) => s / n) as RGB;
}
/** The middle block, away from the frame's edges (the glow's blur reads past them). */
const middle = (frame: Buffer): RGB => mean(frame, W / 2 - 32, W / 2 + 32, H / 2 - 32, H / 2 + 32);
const show = (v: RGB): string => v.map((c) => c.toFixed(1)).join(", ");
const CHANNELS = ["red", "green", "blue"];

/** The glow effect, authored as the tool authors it, at full intensity. */
function glow(): Record<string, unknown> {
  const { effect, error } = resolveEffect({ type: "glow", params: { intensity: 100 } }, "video");
  expect(error, "resolveEffect refused the glow").toBeUndefined();
  return effect!;
}
/** A grade, clamped as the tool clamps it. */
function graded(patch: Record<string, unknown>): Record<string, unknown> {
  const { grade, error } = resolveGrade(patch);
  expect(error, `resolveGrade refused ${JSON.stringify(patch)}`).toBeUndefined();
  return grade!;
}

/**
 * The glow after `before` (a clip's grade or effects) brightens red, green and blue, as the glow does over the colours
 * `before` gives with nothing before it, in the export and in a look. `withGlow` is `before` with the glow added.
 */
async function bloomsAfter(tag: string, before: Any, withGlow: Any): Promise<void> {
  const graph = (fields: Any): string =>
    buildRenderCommand(alone(even, fields), path.join(dir, "graph.mp4")).filterComplex;
  expect(graph(withGlow), `${tag}: it is in the export`).not.toBe(graph({ effects: [glow()] }));
  const a = await exportFrame(alone(even, before), `${tag}-a`);
  const renders: Array<[kind: string, render: (tl: Timeline, tag: string) => Promise<Buffer>]> = [
    ["export", async (tl, name) => (await exportFrame(tl, name)).rgb],
    ["look", lookFrame],
  ];
  for (const [kind, render] of renders) {
    const alonePicture = middle(
      kind === "export" ? a.rgb : await render(alone(even, before), `${tag}-a`),
    );
    const got = middle(await render(alone(even, withGlow), `${tag}-b`));
    const want = middle(await render(alone(a.file, { effects: [glow()] }), `${tag}-c`));
    const said = `${kind}, ${tag}: alone ${show(alonePicture)}, then the glow ${show(got)}, the glow over its colours with nothing before it ${show(want)}`;
    for (let c = 0; c < 3; c++) {
      expect(
        want[c] - alonePicture[c],
        `${said}: the glow over the colours brightens ${CHANNELS[c]} (else this case proves nothing)`,
      ).toBeGreaterThanOrEqual(LIFT);
      expect(
        got[c] - alonePicture[c],
        `${said}: the glow after it brightens ${CHANNELS[c]}`,
      ).toBeGreaterThanOrEqual(LIFT);
      expect(
        Math.abs(got[c] - want[c]),
        `${said}: ${CHANNELS[c]} as with nothing before the glow`,
      ).toBeLessThanOrEqual(TOLERANCE);
    }
  }
}

beforeAll(async () => {
  await fsp.mkdir(dir, { recursive: true });
  ctx = mkCtx(dir);
  const lossless = ["-c:v", "libx264", "-qp", "0", "-pix_fmt", "yuv420p"];
  even = path.join(dir, "even.mp4");
  await ff([
    "-y",
    "-f",
    "lavfi",
    "-i",
    `color=c=${BASE}:s=${W}x${H}:r=${FPS}:d=1`,
    ...lossless,
    even,
  ]);
  red = path.join(dir, "red.mp4");
  await ff(["-y", "-f", "lavfi", "-i", `color=c=red:s=${W}x${H}:r=${FPS}:d=1`, ...lossless, red]);
  halfClear = path.join(dir, "half-clear.png");
  await ff([
    "-y",
    "-f",
    "lavfi",
    "-i",
    `color=c=${BASE}:s=${W}x${H},format=rgba,geq=r='r(X,Y)':g='g(X,Y)':b='b(X,Y)':a='255*gte(X,${W / 2})'`,
    "-frames:v",
    "1",
    "-pix_fmt",
    "rgba",
    halfClear,
  ]);
  lut = path.join(dir, "warm.cube");
  const rows = ['TITLE "Warm"', "LUT_3D_SIZE 2", "DOMAIN_MIN 0 0 0", "DOMAIN_MAX 1 1 1"];
  for (const blue of [0, 1])
    for (const green of [0, 1])
      for (const r of [0, 1]) rows.push(`${0.04 + 0.96 * r} ${green} ${0.08 + 0.9 * blue}`);
  await fsp.writeFile(lut, `${rows.join("\n")}\n`);
}, 60_000);
afterAll(async () => {
  await fsp.rm(dir, { recursive: true, force: true }).catch(() => undefined);
});

it("every colour knob of the catalog has a value here, so the walk below misses none", () => {
  expect([...KNOBS].sort()).toEqual(Object.keys(VALUES).sort());
});

it("every video effect of the catalog has params here, so the walk below misses none", () => {
  expect([...EFFECTS].sort()).toEqual(Object.keys(EFFECT_VALUES).sort());
});

it.each(KNOBS)(
  "a glow after the %s knob brightens red, green and blue as it does over the same colours with no grade",
  async (key) => {
    expect(VALUES[key], `colour knob ${key} needs a value in VALUES`).toBeDefined();
    const grade = graded(VALUES[key]());
    await bloomsAfter(key, { color: grade }, { color: grade, effects: [glow()] });
  },
  120_000,
);

it.each(EFFECTS)(
  "a glow after the %s effect brightens red, green and blue as it does over the same colours with no effect",
  async (id) => {
    expect(EFFECT_VALUES[id], `video effect ${id} needs params in EFFECT_VALUES`).toBeDefined();
    const { effect, error } = resolveEffect({ type: id, params: EFFECT_VALUES[id] }, "video");
    expect(error, `resolveEffect refused ${id}`).toBeUndefined();
    await bloomsAfter(`fx-${id}`, { effects: [effect] }, { effects: [effect, glow()] });
  },
  120_000,
);

it("a photo's transparent half stays transparent through a grade and a glow, and its opaque half blooms in every channel", async () => {
  const fields = { color: graded({ vibrance: 0.3 }) };
  const over = (extra: Any): Timeline =>
    scene(track("red", 0, red), track("photo", 1, halfClear, { ...fields, ...extra }));
  const renders: Array<[kind: string, render: (tl: Timeline, tag: string) => Promise<Buffer>]> = [
    ["export", async (tl, tag) => (await exportFrame(tl, tag)).rgb],
    ["look", lookFrame],
  ];
  for (const [kind, render] of renders) {
    const beneath = await render(scene(track("red", 0, red)), "red-alone");
    const gradeAlone = await render(over({}), "half-a");
    const got = await render(over({ effects: [glow()] }), "half-b");
    // The clear half, away from the edge between the halves (4:2:0 chroma spans two pixels, the bloom's blur far more).
    const clear = (f: Buffer): RGB => mean(f, 16, W / 2 - 48, 16, H - 16);
    const opaque = (f: Buffer): RGB => mean(f, W / 2 + 64, W - 16, H / 2 - 32, H / 2 + 32);
    for (let c = 0; c < 3; c++) {
      expect(
        Math.abs(clear(got)[c] - clear(beneath)[c]),
        `${kind}: the clear half shows the red layer (${show(clear(got))} over ${show(clear(beneath))})`,
      ).toBeLessThanOrEqual(TOLERANCE);
      expect(
        opaque(got)[c] - opaque(gradeAlone)[c],
        `${kind}: the glow brightens the opaque half's ${CHANNELS[c]} (${show(opaque(gradeAlone))} to ${show(opaque(got))})`,
      ).toBeGreaterThanOrEqual(LIFT);
    }
  }
}, 120_000);
