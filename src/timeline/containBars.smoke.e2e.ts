// art-daddy/backlog#771: a clip fitted with `contain` shows the layers beneath it through its bars, whatever grade or
// effect it carries. The bars are padded transparent (`black@0`); padded before the grade and the effects, they went
// through them: exposure, temperature, tint, vibrance, levels, wheels, curves, denoise, vignette and a chroma key made
// them opaque black, a blur spread the picture into them and grain drew its noise on them, in the export and in every
// look; and a glow's bloom took their black in at the picture's edges. Every colour knob and every video effect of the
// catalog (read from the registry, so a new one is walked too, and a param that does nothing at its default is walked
// on its own) renders a picture contained in a 16:9 box over a red layer, with bars left and right of it (a square) and
// above and below it (a wide picture), through buildRenderCommand on the bundled ffmpeg, as an export and as a look at
// one frame; and so does a contained photo, held once and graded once, held and graded on every frame, or read for every
// frame. Every pixel of the bars, up to the picture's edge, must be the layer beneath, the picture must be drawn, and its
// grade or effect must still change it (a wheel's hue, from the same amount at the neutral hue). A glow must bloom a
// contained picture as it blooms the same picture with no bars. A `custom` effect is ffmpeg text written against the box
// with its bars, so it still gets that box, in the format it had there: a fixed-size crop of it keeps rendering, an odd
// crop keeps its last row and column, a crop one column wide that ends in a format of its own (8 or 10 bits) keeps its
// column, and a custom that shrinks or enlarges it is drawn from the box's corner, every pixel of it, as it always was.
// The built-in effects after a custom keep the bars transparent too (each video effect of the catalog is walked after
// one), those that read around each pixel (classed from the registry) draw a light grey square to its edges as they draw
// it with no bars, and draw stripes that a custom leaves translucent, with bars or none, as they draw them with no bars
// (only the bars are filled), and a glow after a custom blooms the picture alone. Every colour knob draws a contained
// white square as it draws it with no bars (lifted blacks once drew the layer beneath through it).
// Run: npx vitest run --config vitest.smoke.config.ts src/timeline/containBars.smoke.e2e.ts
import { spawn } from "node:child_process";
import { promises as fsp } from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterAll, beforeAll, expect, it } from "vitest";

import { allEffects } from "../contract";
import { ff, mkCtx } from "../tools/__e2e";
import type { ClientToolContext } from "../tools/context";
import { shippedSidecar, shippedSidecarPath } from "../test/sidecars";
import { resolveEffect, resolveGrade, typesFor } from "./effectRegistry";
import type { ExportOptions } from "./exportOptions";
import type { Timeline } from "./model";
import { buildRenderCommand, runRenderPlan } from "./render";

type Any = any; // eslint-disable-line @typescript-eslint/no-explicit-any

const W = 320;
const H = 180;
const FPS = 30;
/** The frame each case reads: past what a temporal effect (motion, denoise) looks back on. */
const FRAME = 12;
const dir = path.join(os.tmpdir(), `artdaddy-containbars-${Date.now()}`);
let ctx: ClientToolContext;
/** The red layer every contained picture is drawn over. */
let beneath: string;
/** A black and a white layer, without loss: a layer's alpha is read from the same frame drawn over each. */
let blackLayer: string;
let whiteLayer: string;
/** A white square, all of it bright enough for a glow's bloom, without loss. */
let whiteSquare: string;
/** A light grey square (luma 181), without loss: no effect at its strongest takes it to full white, where an edge drawn
 *  wrong could not show. */
let greySquare: string;
/** Black and white stripes (columns 3 and 4 of every 8 white), without loss, the size of the canvas and a square: detail
 *  that a blur of the picture laid under it would smear. The square's run from its right edge (mirrored), so its first
 *  column is white beside black (TRANSLUCENT says why that edge). */
let stripes: string;
let stripeSquare: string;
let lut: string;

/** Where a picture lands on the canvas, in pixels: [x, x + w) by [y, y + h). */
interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}
const centred = (w: number, h: number): Rect => ({ x: (W - w) / 2, y: (H - h) / 2, w, h });
/** The contained pictures: a square keeps bars left and right of it, a wide picture above and below it. Every edge of
 *  each falls on an even pixel, where the frame's 4:2:0 chroma has one. */
const SHAPES: Array<Rect & { name: string; tag: string }> = [
  { name: "a square, bars left and right", tag: "square", ...centred(180, 180) },
  { name: "a wide picture, bars above and below", tag: "wide", ...centred(320, 100) },
];
const SQUARE = SHAPES[0];
interface Frames {
  export: Buffer;
  look: Buffer;
}
/** Each shape's picture, as a video and as a photo, and the frames it gives contained with no grade. */
const pictures = new Map<string, { video: string; photo: string; plain: Frames }>();
/** The frames of the red layer alone. */
let under: Frames;

/** The ffmpeg the app ships. */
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
const layer = (id: string, z: number, media: string, extra: Any = {}): Any => ({
  id: `${id}-track`,
  kind: "video",
  z,
  clips: [
    {
      id,
      media_ref: media,
      timeline_in: 0,
      timeline_out: sec(24),
      source_in: 0,
      source_out: sec(24),
      ...extra,
    },
  ],
});
/** `below` (the red layer unless told), and over it (unless `contained` is null) `media` contained in the canvas with
 *  `contained`'s fields. */
const scene = (contained: Any | null, media = "", below = beneath): Timeline =>
  ({
    canvas: { width: W, height: H, fps: FPS },
    tracks: [
      layer("beneath", 0, below, { fit: "stretch" }),
      ...(contained ? [layer("contained", 1, media, { fit: "contain", ...contained })] : []),
    ],
  }) as Timeline;

/** Frame FRAME of the export: its own graph, encoded losslessly, then decoded to raw yuv420p. `ran`: a lean path the
 *  export must have taken, so the case really reaches the branch it is about. */
async function exportFrame(
  tl: Timeline,
  tag: string,
  options: ExportOptions = {},
  ran?: string,
): Promise<Buffer> {
  const out = path.join(dir, `${tag}.mkv`);
  const plan = buildRenderCommand(tl, out, options);
  if (ran) expect(plan.lean?.ran, `${tag}: the lean path taken`).toContain(ran);
  const args = [...plan.args];
  const i = args.indexOf("-c:v");
  args.splice(i, 2, "-c:v", "libx264", "-qp", "0", "-preset", "ultrafast");
  const r = await runRenderPlan(ctx, { ...plan, args });
  expect(r.code, r.stderr.slice(-600)).toBe(0);
  return ffBytes([
    "-i",
    out,
    "-vf",
    `select=eq(n\\,${FRAME})`,
    "-frames:v",
    "1",
    "-f",
    "rawvideo",
    "-pix_fmt",
    "yuv420p",
    "-",
  ]);
}

/** A look at frame FRAME (a frame window), written as raw yuv420p so nothing converts it. */
async function lookFrame(tl: Timeline, tag: string): Promise<Buffer> {
  const out = path.join(dir, `${tag}_look.yuv`);
  const plan = buildRenderCommand(
    tl,
    out,
    {},
    { frame: FRAME, outputArgs: ["-f", "rawvideo", "-pix_fmt", "yuv420p"] },
  );
  const r = await runRenderPlan(ctx, plan);
  expect(r.code, r.stderr.slice(-600)).toBe(0);
  return fsp.readFile(out);
}

/** The export and the look, each read at frame FRAME. */
const RENDERS: Array<[kind: keyof Frames, render: (tl: Timeline, tag: string) => Promise<Buffer>]> =
  [
    ["export", (tl, tag) => exportFrame(tl, tag)],
    ["look", lookFrame],
  ];

/** yuv420p: each plane, where it starts, and how many pixels a side one of its samples covers. */
const PLANES: Array<[name: string, offset: number, sub: number]> = [
  ["Y", 0, 1],
  ["U", W * H, 2],
  ["V", (W * H * 5) / 4, 2],
];
type Mask = (x: number, y: number) => boolean;
const inside =
  (r: Rect): Mask =>
  (x, y) =>
    x >= r.x && x < r.x + r.w && y >= r.y && y < r.y + r.h;
const outside =
  (r: Rect): Mask =>
  (x, y) =>
    !inside(r)(x, y);

/** The largest difference between frame `a` and frame `b` moved by (dx, dy) over every pixel `keep` takes, up to its
 *  edge (a chroma sample counts when all the pixels it covers are taken), and where it is. The luma alone when `luma`,
 *  or when a shift is odd (the 4:2:0 chroma has no sample there). */
function worst(
  a: Buffer,
  b: Buffer,
  keep: Mask,
  dx = 0,
  dy = 0,
  luma = false,
): { diff: number; at: string } {
  expect(a.length, "frame size").toBe((W * H * 3) / 2);
  expect(b.length, "frame size").toBe((W * H * 3) / 2);
  let diff = 0;
  let at = "nowhere";
  const planes = luma || dx % 2 !== 0 || dy % 2 !== 0 ? PLANES.slice(0, 1) : PLANES;
  for (const [name, offset, sub] of planes) {
    const width = W / sub;
    for (let y = 0; y < H / sub; y++)
      for (let x = 0; x < width; x++) {
        let kept = true;
        for (let j = 0; j < sub; j++)
          for (let i = 0; i < sub; i++) kept &&= keep(x * sub + i, y * sub + j);
        if (!kept) continue;
        const p = a[offset + y * width + x];
        const q = b[offset + (y + dy / sub) * width + x + dx / sub];
        if (Math.abs(p - q) > diff) {
          diff = Math.abs(p - q);
          at = `${name}(${x},${y}) ${p} where the other is ${q}`;
        }
      }
  }
  return { diff, at };
}

/** The share of the pixels `keep` takes whose luma or chroma differs from `b`'s by more than 8. */
function shareDiffering(a: Buffer, b: Buffer, keep: Mask): number {
  let differing = 0;
  let all = 0;
  for (let y = 0; y < H; y++)
    for (let x = 0; x < W; x++) {
      if (!keep(x, y)) continue;
      all++;
      const c = (y >> 1) * (W / 2) + (x >> 1);
      const d = Math.max(
        Math.abs(a[y * W + x] - b[y * W + x]),
        Math.abs(a[W * H + c] - b[W * H + c]),
        Math.abs(a[(W * H * 5) / 4 + c] - b[(W * H * 5) / 4 + c]),
      );
      if (d > 8) differing++;
    }
  return differing / all;
}

/** The three things every case must show, in one of its frames: every pixel of the bars is the layer `below`, the
 *  picture is drawn, and the grade or effect changes it from `without` (the same clip without them). A quarter of the
 *  picture differing from the layer beneath is enough to say it is drawn: a chroma key takes a third of the test
 *  picture off, and some of it is red. */
function expectContained(
  kind: string,
  got: Buffer,
  below: Buffer,
  without: Buffer | null,
  picture: Rect,
): void {
  const bars = worst(got, below, outside(picture));
  const where = `${kind}: the bars cover the layer beneath at ${bars.at}`;
  expect(bars.diff, where).toBeLessThanOrEqual(1);
  expect(
    shareDiffering(got, below, inside(picture)),
    `${kind}: the picture is drawn`,
  ).toBeGreaterThan(0.25);
  if (without)
    expect(
      worst(got, without, inside(picture)).diff,
      `${kind}: the grade or effect reaches the picture`,
    ).toBeGreaterThan(0);
}

/** A grade as the registry stores it. */
function graded(patch: Record<string, unknown>): Record<string, unknown> {
  const resolved = resolveGrade(patch);
  expect(resolved.error).toBeUndefined();
  return resolved.grade!;
}

/** A video effect with `params` (the rest at their defaults), as the registry stores it. */
function effect(type: string, params: Record<string, unknown> = {}): Record<string, unknown> {
  const resolved = resolveEffect({ type, params }, "video");
  expect(resolved.error, type).toBeUndefined();
  return resolved.effect!;
}

/** A value of each colour knob that changes the picture (exportRange.smoke.e2e.ts picks them the same way), with what
 *  it needs to act, and that alone (`without`): a wheel's hue turns its amount, so a hue must change the picture from
 *  the same amount at the neutral hue, or a hue that went nowhere would pass on its amount. */
function gradeFor(
  key: string,
  type: string,
  def: unknown,
): { color: Record<string, unknown>; without: Record<string, unknown> | null } {
  const value =
    key === "lut"
      ? lut
      : type === "array"
        ? [
            [0, 0],
            [0.4, 0.65],
            [1, 1],
          ]
        : key.endsWith("Hue")
          ? 120
          : typeof def === "number"
            ? def + (def > 1 ? def * 0.25 : 0.25)
            : undefined;
  expect(value, `new colour knob ${key} needs a value that changes the picture`).toBeDefined();
  const context = key.endsWith("Hue") ? { [key.replace(/Hue$/, "Amount")]: 0.35 } : null;
  return { color: graded({ ...context, [key]: value }), without: context && graded(context) };
}

type Param = { key: string; type: string; default: unknown; maximum: number | null };
const COLOUR_KNOBS = allEffects()
  .filter((effect) => effect.kind === "color")
  .flatMap((effect) => effect.params as Param[]);
/** A video effect's param that does nothing at its default (0) is walked on its own too: at half its maximum, its
 *  effect's other numbers at 0, so it must reach the picture by itself (clarity's dehaze, under its default sharpening,
 *  was never walked). */
const ALONE = allEffects()
  .filter((effect) => effect.kind === "video")
  .flatMap((effect) => {
    const numbers = (effect.params as Param[]).filter((p) => p.type === "number");
    return numbers
      .filter((p) => p.default === 0)
      .map((p) => ({
        name: `effect ${effect.id}, ${p.key} alone`,
        type: effect.id,
        params: Object.fromEntries(numbers.map((q) => [q.key, q === p ? (p.maximum ?? 1) / 2 : 0])),
      }));
  });
/** Every case: the contained clip's fields, and the fields of the same clip without what the case is about (null: no
 *  grade or effect at all). */
const CASES: Array<{ name: string; make: () => { fields: Any; without: Any | null } }> = [
  ...COLOUR_KNOBS.map((knob) => ({
    name: `colour ${knob.key}`,
    make: () => {
      const { color, without } = gradeFor(knob.key, knob.type, knob.default);
      return { fields: { color }, without: without && { color: without } };
    },
  })),
  ...typesFor("video").map((type) => ({
    name: `effect ${type}`,
    make: () => ({
      fields: { effects: [effect(type, type === "custom" ? { expr: "hue=s=0" } : {})] },
      without: null,
    }),
  })),
  ...ALONE.map(({ name, type, params }) => ({
    name,
    make: () => ({ fields: { effects: [effect(type, params)] }, without: null }),
  })),
];
const WALK = SHAPES.flatMap((shape) =>
  CASES.map((c) => ({ ...c, shape, label: `${c.name}, ${shape.name}` })),
);

beforeAll(async () => {
  await fsp.mkdir(dir, { recursive: true });
  ctx = mkCtx(dir);
  const enc = ["-c:v", "libx264", "-pix_fmt", "yuv420p"];
  const lossless = ["-c:v", "libx264", "-qp", "0", "-pix_fmt", "yuv420p"];
  const solid = async (name: string, colour: string, size: string, codec: string[]) => {
    const file = path.join(dir, `${name}.mp4`);
    await ff([
      "-y",
      "-f",
      "lavfi",
      "-i",
      `color=c=${colour}:s=${size}:r=${FPS}:d=1`,
      ...codec,
      file,
    ]);
    return file;
  };
  beneath = await solid("beneath", "red", `${W}x${H}`, enc);
  blackLayer = await solid("black", "black", `${W}x${H}`, lossless);
  whiteLayer = await solid("white", "white", `${W}x${H}`, lossless);
  whiteSquare = await solid("white-square", "white", `${SQUARE.w}x${SQUARE.h}`, lossless);
  greySquare = await solid("grey-square", "0xC0C0C0", `${SQUARE.w}x${SQUARE.h}`, lossless);
  const striped = async (name: string, size: string, mirrored = false) => {
    const file = path.join(dir, `${name}.mp4`);
    const lines = "geq=lum='16+219*between(mod(X,8),3,4)':cb=128:cr=128";
    await ff([
      "-y",
      "-f",
      "lavfi",
      "-i",
      `color=c=black:s=${size}:r=${FPS}:d=1,${lines}${mirrored ? ",hflip" : ""}`,
      ...lossless,
      file,
    ]);
    return file;
  };
  stripes = await striped("stripes", `${W}x${H}`);
  stripeSquare = await striped("stripe-square", `${SQUARE.w}x${SQUARE.h}`, true);
  // A LUT that turns red over (the one exportRange.smoke.e2e.ts grades with).
  lut = path.join(dir, "contain-bars.cube");
  const rows = ['TITLE "Contain bars"', "LUT_3D_SIZE 2", "DOMAIN_MIN 0 0 0", "DOMAIN_MAX 1 1 1"];
  for (const blue of [0, 1])
    for (const green of [0, 1]) for (const red of [0, 1]) rows.push(`${1 - red} ${green} ${blue}`);
  await fsp.writeFile(lut, `${rows.join("\n")}\n`);
  under = {
    export: await exportFrame(scene(null), "beneath"),
    look: await lookFrame(scene(null), "beneath"),
  };
  for (const shape of SHAPES) {
    const source = `testsrc2=size=${shape.w}x${shape.h}:rate=${FPS}`;
    const video = path.join(dir, `${shape.tag}.mp4`);
    await ff(["-y", "-f", "lavfi", "-i", `${source}:duration=1`, ...enc, video]);
    const photo = path.join(dir, `${shape.tag}.png`);
    await ff(["-y", "-f", "lavfi", "-i", source, "-frames:v", "1", "-pix_fmt", "rgb24", photo]);
    const plain = {
      export: await exportFrame(scene({}, video), `${shape.tag}-plain`),
      look: await lookFrame(scene({}, video), `${shape.tag}-plain`),
    };
    pictures.set(shape.tag, { video, photo, plain });
  }
}, 300_000);

afterAll(async () => {
  await fsp.rm(dir, { recursive: true, force: true }).catch(() => undefined);
});

it.each(SHAPES)(
  "$name, ungraded, shows the layer beneath through its bars (the control)",
  (shape) => {
    const { plain } = pictures.get(shape.tag)!;
    for (const [kind] of RENDERS) expectContained(kind, plain[kind], under[kind], null, shape);
  },
);

it("the walk holds the knob the card was found with, a wheel's hue and dehaze, so it cannot pass empty", () => {
  expect(CASES.map((c) => c.name)).toEqual(
    expect.arrayContaining([
      "colour vibrance",
      "colour midsHue",
      "effect vignette",
      "effect chroma",
      "effect glow",
      "effect clarity, dehaze alone",
    ]),
  );
});

// A loop, not it.each: it.each cuts a $value in a test's name at 40 characters.
for (const { name, make, shape, label } of WALK)
  it(`${label}: the bars stay transparent in the export and in a look`, async () => {
    const { fields, without } = make();
    const { video, plain } = pictures.get(shape.tag)!;
    const tag = `${shape.tag}-${name.replace(/\W+/g, "-")}`;
    for (const [kind, render] of RENDERS) {
      const base = without ? await render(scene(without, video), `${tag}-without`) : plain[kind];
      expectContained(kind, await render(scene(fields, video), tag), under[kind], base, shape);
    }
  }, 60_000);

// art-daddy/backlog#771, reviewed twice: a built-in effect after a `custom` effect runs on the box with its bars, as the
// custom does, so it must keep them transparent: a chroma key wrote their alpha over, and denoise, vignette, a blur and
// grain (none takes a format with alpha) painted them. Each video effect of the catalog runs after a custom that leaves
// the box as it is: every pixel of the bars is the layer beneath, and the effect changes the picture from the custom alone.
const KEEPS_THE_BOX = "hue=s=1";
const AFTER_A_CUSTOM = typesFor("video").filter((type) => type !== "custom");
/** The frames of each shape with the custom alone, rendered once. */
const customAlone = new Map<string, Promise<Buffer>>();
it("the walk after a custom effect holds the effects found painting the bars, so it cannot pass empty", () => {
  expect(AFTER_A_CUSTOM).toEqual(
    expect.arrayContaining(["chroma", "denoise", "vignette", "blur", "grain"]),
  );
});
for (const shape of SHAPES)
  for (const type of AFTER_A_CUSTOM)
    it(`effect ${type} after a custom effect, ${shape.name}: the bars stay transparent in the export and in a look`, async () => {
      const { video } = pictures.get(shape.tag)!;
      const box = effect("custom", { expr: KEEPS_THE_BOX });
      for (const [kind, render] of RENDERS) {
        const alone = `${shape.tag}-${kind}`;
        if (!customAlone.has(alone))
          customAlone.set(
            alone,
            render(scene({ effects: [box] }, video), `${shape.tag}-custom-alone`),
          );
        const got = await render(
          scene({ effects: [box, effect(type)] }, video),
          `${shape.tag}-${type}-after-a-custom`,
        );
        expectContained(kind, got, under[kind], await customAlone.get(alone)!, shape);
      }
    }, 60_000);

it.each([
  { name: "alone", fields: {} },
  { name: "after a grade", fields: { color: { vibrance: 1 } } },
])(
  "a custom effect that enlarges the box past the canvas still renders, $name, in the export and in a look",
  async ({ name, fields }) => {
    // A custom effect gets the box with its bars (below), and a pad smaller than its input fails the whole graph.
    const tl = scene(
      { ...fields, effects: [effect("custom", { expr: "scale=iw*2+1:ih*2+1" })] },
      pictures.get(SQUARE.tag)!.video,
    );
    for (const [kind, render] of RENDERS)
      expect(
        shareDiffering(
          await render(tl, `custom-enlarges-${name.replace(/\W+/g, "-")}`),
          under[kind],
          inside(SQUARE),
        ),
        `${kind}: the picture is drawn`,
      ).toBeGreaterThan(0.25);
  },
  60_000,
);

// art-daddy/backlog#771, reviewed twice: a `custom` effect is ffmpeg text saved against the box with its bars, in the
// format it had there. `crop=300:150` takes 300 x 150 of the 320 x 180 box, centred, and the overlay draws it at the box's
// corner; given the 180 x 180 picture alone, ffmpeg refuses it and the whole export fails. ffmpeg moves a 4:2:0 crop's top
// up to an even row (14, not 15); after an RGB grade (vibrance) the box is RGB and the crop keeps row 15, as it always did.
// A custom that ends in `format=rgba` gets the box in RGB too: an odd crop keeps its last column and row (in yuva420p, both
// went) and a crop one column wide renders (in yuva420p, it aborted the export). Each crop keeps the box's picture from where
// it starts, drawn at the box's corner, against the same clip without the crop (or with only its `format=rgba`, the same
// colours): its luma when its size is odd, as an odd-sized frame's chroma is resampled at a ratio other than two. Reviewed
// three times: a saved crop that ends in a 10-bit format with alpha (gbrap10le, yuva444p10le) aborted the export once the
// bars' formats were 8-bit alone, where before them it drew its column.
const SAVED_CROPS: Array<{
  name: string;
  make: () => { fields: Any; whole: Any };
  kept: Rect;
  from: [x: number, y: number];
}> = [
  {
    name: "alone",
    make: () => ({ fields: { effects: [effect("custom", { expr: "crop=300:150" })] }, whole: {} }),
    kept: { x: 60, y: 0, w: 180, h: 150 },
    from: [10, 14],
  },
  {
    name: "after a grade",
    make: () => ({
      fields: { color: { vibrance: 1 }, effects: [effect("custom", { expr: "crop=300:150" })] },
      whole: { color: { vibrance: 1 } },
    }),
    kept: { x: 60, y: 0, w: 180, h: 150 },
    from: [10, 15],
  },
  {
    name: "an odd crop that ends in format=rgba",
    make: () => ({
      fields: { effects: [effect("custom", { expr: "crop=171:151:76:16,format=rgba" })] },
      whole: { effects: [effect("custom", { expr: "format=rgba" })] },
    }),
    kept: { x: 0, y: 0, w: 171, h: 151 },
    from: [76, 16],
  },
  {
    name: "a crop one column wide that ends in format=rgba",
    make: () => ({
      fields: { effects: [effect("custom", { expr: "crop=1:150:160:14,format=rgba" })] },
      whole: { effects: [effect("custom", { expr: "format=rgba" })] },
    }),
    kept: { x: 0, y: 0, w: 1, h: 150 },
    from: [160, 14],
  },
  ...["gbrap10le", "yuva444p10le"].map((format) => ({
    name: `a crop one column wide that ends in format=${format}`,
    make: () => ({
      fields: { effects: [effect("custom", { expr: `crop=1:150:160:14,format=${format}` })] },
      whole: { effects: [effect("custom", { expr: `format=${format}` })] },
    }),
    kept: { x: 0, y: 0, w: 1, h: 150 },
    from: [160, 14] as [number, number],
  })),
  {
    name: "an odd crop after a grade",
    make: () => ({
      fields: {
        color: { vibrance: 1 },
        effects: [effect("custom", { expr: "crop=171:151:76:16" })],
      },
      whole: { color: { vibrance: 1 } },
    }),
    kept: { x: 0, y: 0, w: 171, h: 151 },
    from: [76, 16],
  },
];
for (const { name, make, kept, from } of SAVED_CROPS)
  it(`a saved custom crop of the box with its bars still renders and keeps its effect, ${name}`, async () => {
    const { fields, whole } = make();
    const { video } = pictures.get(SQUARE.tag)!;
    const tag = `custom-crop-${name.replace(/\W+/g, "-")}`;
    const odd = kept.w % 2 !== 0 || kept.h % 2 !== 0;
    for (const [kind, render] of RENDERS) {
      const got = await render(scene(fields, video), tag);
      const uncropped = await render(scene(whole, video), `${tag}-uncropped`);
      const around = worst(got, under[kind], outside(kept));
      expect(
        around.diff,
        `${kind}: around what it keeps, the layer beneath, at ${around.at}`,
      ).toBeLessThanOrEqual(1);
      const picture = worst(got, uncropped, inside(kept), from[0], from[1], odd);
      expect(
        picture.diff,
        `${kind}: what it keeps is the box's picture from (${from}), drawn at the box's corner, every pixel of it, at ${picture.at}`,
      ).toBeLessThanOrEqual(1);
    }
  }, 60_000);

// art-daddy/backlog#771, reviewed: a glow blooms a picture's highlights (a blur of them, screened back on), so a
// contained picture must bloom as the same picture with no bars at all does (stretched into a box of its own size, where
// the contained one sits). Padded first, the blur took the bars' black in at the picture's edges and the glow faded
// there; the bars go in after the bloom, and before a turn, which still turns the box about its centre. After a custom
// effect, which gets the box with its bars, the bloom leaves the bars out (weighted by their alpha). The grade is one
// ffmpeg runs in YUV: after an RGB one (vibrance) it blooms in RGB, where white is already full and cannot brighten.
const UNPADDED = {
  fit: "stretch",
  transform: { position: { x: 0.5, y: 0.5 }, scale_x: SQUARE.w / W, scale_y: 1 },
};
const GLOWS: Array<{ name: string; fields: () => Any }> = [
  { name: "the glow effect", fields: () => ({ effects: [effect("glow", { intensity: 100 })] }) },
  { name: "a clip's own glow", fields: () => ({ glow: { amount: 80, opacity: 0.6 } }) },
  {
    name: "a grade, then the glow effect",
    fields: () => ({ color: { saturation: 1.5 }, effects: [effect("glow", { intensity: 100 })] }),
  },
  {
    name: "the glow effect, turned a quarter",
    fields: () => ({ effects: [effect("glow", { intensity: 100 })], rotate: 90 }),
  },
  {
    name: "a custom effect, then the glow effect",
    fields: () => ({
      effects: [effect("custom", { expr: KEEPS_THE_BOX }), effect("glow", { intensity: 100 })],
    }),
  },
  {
    name: "a custom effect, then its own glow",
    fields: () => ({
      effects: [effect("custom", { expr: KEEPS_THE_BOX })],
      glow: { amount: 80, opacity: 0.6 },
    }),
  },
];
it.each(GLOWS)(
  "$name blooms a contained white square evenly to its edges, as it blooms the same square with no bars",
  async ({ name, fields }) => {
    const tag = `glow-${name.replace(/\W+/g, "-")}`;
    for (const [kind, render] of RENDERS) {
      const got = await render(scene(fields(), whiteSquare), tag);
      const want = await render(
        scene({ ...fields(), ...UNPADDED }, whiteSquare),
        `${tag}-unpadded`,
      );
      const off = worst(got, want, () => true);
      const row = [...got.subarray((H / 2) * W + SQUARE.x, (H / 2) * W + SQUARE.x + SQUARE.w)];
      expect(off.diff, `${kind}: off the square with no bars at ${off.at}`).toBeLessThanOrEqual(1);
      expect(
        Math.max(...row) - Math.min(...row),
        `${kind}: the middle row's luma, edge to edge: ${row.slice(0, 6)} ... ${row.slice(-6)}`,
      ).toBeLessThanOrEqual(1);
      expect(row[SQUARE.w / 2], `${kind}: the glow brightens the white`).toBeGreaterThan(240);
    }
  },
  120_000,
);

// art-daddy/backlog#771, reviewed three times: after a custom that leaves the box as it is, an effect that reads the pixels
// around each one read the bars' black at the picture's edges: a blur took a white square's edge column to 135 where the
// rest of it is 235. Each such effect after a custom must draw a contained square as it draws the same square with no
// bars, every pixel of it and its middle row flat edge to edge, in the export and in a look, at its defaults and at its
// strongest (a blur of sigma 50 reads 150 pixels, past the 70 of the bars). The square is light grey: at its strongest
// clarity raises the contrast, which takes a white square to full white whether its edge is drawn right or wrong. Every
// video effect of the catalog is classed, so a new one is walked here or said not to read around its pixels. Denoise
// passed before the fix too: ffmpeg's hqdn3d leaves an edge of more than a few levels alone, so it reads the bars only
// beside a picture within a few levels of black.
const SPATIAL = ["blur", "clarity", "denoise", "sharpen"];
const NOT_SPATIAL: Record<string, string> = {
  chroma: "keys each pixel by its own colour",
  custom: "ffmpeg text, which runs as it is",
  glow: "blooms the picture alone after a custom (the glow walk above)",
  grain: "adds noise to each pixel",
  motion: "mixes each pixel with the same pixel of the frames before it",
  vignette: "darkens each pixel by where it is",
};
it("every video effect is classed as reading around its pixels or not, so the edge walk misses none", () => {
  expect([...typesFor("video")].sort()).toEqual([...SPATIAL, ...Object.keys(NOT_SPATIAL)].sort());
});
/** Each number param of a video effect at its maximum. */
function strongest(type: string): Record<string, unknown> {
  const params = allEffects().find((e) => e.kind === "video" && e.id === type)!.params as Param[];
  return Object.fromEntries(
    params.filter((p) => p.type === "number").map((p) => [p.key, p.maximum ?? 1]),
  );
}
for (const type of SPATIAL)
  for (const at of ["at its defaults", "at its strongest"])
    it(`effect ${type} after a custom effect, ${at}, draws a contained grey square to its edges, as with no bars`, async () => {
      const params = at === "at its strongest" ? strongest(type) : {};
      const fields = {
        effects: [effect("custom", { expr: KEEPS_THE_BOX }), effect(type, params)],
      };
      const tag = `edge-${type}-${at.replace(/\W+/g, "-")}`;
      for (const [kind, render] of RENDERS) {
        const got = await render(scene(fields, greySquare), tag);
        const want = await render(scene({ ...fields, ...UNPADDED }, greySquare), `${tag}-unpadded`);
        const off = worst(got, want, () => true);
        const row = [...got.subarray((H / 2) * W + SQUARE.x, (H / 2) * W + SQUARE.x + SQUARE.w)];
        expect(off.diff, `${kind}: off the square with no bars at ${off.at}`).toBeLessThanOrEqual(
          1,
        );
        expect(
          Math.max(...row) - Math.min(...row),
          `${kind}: the middle row's luma, edge to edge: ${row.slice(0, 6)} ... ${row.slice(-6)}`,
        ).toBeLessThanOrEqual(1);
      }
    }, 120_000);

// art-daddy/backlog#771, reviewed four times: the fill that gave the edge walk above the picture's edges in the bars was laid
// under every pixel by what its alpha leaves (a blur of the picture), so a custom that leaves the picture itself translucent
// had its detail blurred before the effect, bars or none: black and white stripes at alpha 64 of 255, a blur of radius 0.1
// after the custom, drawn over red with no bars at all, came out 66 67 75 106 106 75 67 66 across a white pair where they
// are 65 65 65 119 119 65 65 65 (the bundled ffmpeg). Only the bars are filled now (barsFill), from the picture's edge lines:
// a translucent clip that fills its box draws as the same clip stretched, and a translucent picture with bars (its alpha a
// quarter of the box's, so the bars stay clear) draws as the same picture with no bars, every pixel of it, its edges
// included, in the export and in a look. Its white column beside black is its left edge: ffmpeg's blur repeats a picture's
// left and top edges past them exactly but only nears that at its right and bottom ones, and the fill repeats every edge
// exactly. Such a column, opaque, at sigma 1, is 189 with its edge repeated, 176 at ffmpeg's right edge and 139 beside
// black bars (measured on the bundled ffmpeg), so stripes that ended white at the right edge drew 4 levels off the picture
// with no bars there.
const TRANSLUCENT: Array<{
  name: string;
  media: () => string;
  alpha: string;
  radius: number;
  without: Any;
  row: [from: number, to: number];
}> = [
  {
    name: "a translucent clip that fills its box, blurred after a custom, draws as the same clip stretched",
    media: () => stripes,
    alpha: "64",
    radius: 0.1,
    without: { fit: "stretch" },
    row: [120, 128],
  },
  {
    name: "a translucent picture with bars, blurred after a custom, draws as the same picture with no bars, its edges included",
    media: () => stripeSquare,
    alpha: "'alpha(X,Y)/4'",
    radius: 1,
    without: UNPADDED,
    row: [SQUARE.x - 2, SQUARE.x + 6],
  },
];
for (const { name, media, alpha, radius, without, row } of TRANSLUCENT)
  it(
    name,
    async () => {
      const custom = `format=yuva444p,geq=lum='lum(X,Y)':cb='cb(X,Y)':cr='cr(X,Y)':a=${alpha}`;
      const fields = { effects: [effect("custom", { expr: custom }), effect("blur", { radius })] };
      const tag = `translucent-${alpha.replace(/\W+/g, "-")}`;
      const luma = (frame: Buffer): string =>
        [...frame.subarray((H / 2) * W + row[0], (H / 2) * W + row[1])].join(" ");
      for (const [kind, render] of RENDERS) {
        const got = await render(scene(fields, media()), tag);
        const want = await render(scene({ ...fields, ...without }, media()), `${tag}-without`);
        const off = worst(got, want, () => true);
        expect(
          off.diff,
          `${kind}: off the clip with no bars at ${off.at}; the middle row's luma from column ${row[0]}: ${luma(got)}, with no bars ${luma(want)}`,
        ).toBeLessThanOrEqual(1);
      }
    },
    120_000,
  );

// art-daddy/backlog#771, reviewed three times, then its CI: the filter before the bars' pad wrote the pad's own frame, which
// is wider than the picture, and lifted blacks (colorlevels, in a format with alpha after round 3) wrote it wrongly when the
// frame it got was one it could not change in place: a third of the picture's alpha came out 0, so the layer beneath showed
// through, and the frames changed from run to run (CI run 50341033359, joinSpans.smoke.e2e.ts). The walk above did not see
// it: such a picture still differs from the layer beneath and from the clip ungraded. A grade works on each pixel alone, so
// every colour knob must draw a contained white square as it draws the same square graded with no bars, every pixel within
// 4 levels: after an RGB grade the picture with bars goes to YUV in another place than the one with none, 232 for 235 at
// most (measured on the bundled ffmpeg, before and after the fix); lifted blacks drew the red beneath, 81 for 235.
for (const knob of COLOUR_KNOBS)
  it(`colour ${knob.key} draws a contained white square as it draws it with no bars`, async () => {
    const { color } = gradeFor(knob.key, knob.type, knob.default);
    const tag = `square-${knob.key}`;
    for (const [kind, render] of RENDERS) {
      const got = await render(scene({ color }, whiteSquare), tag);
      const want = await render(scene({ color, ...UNPADDED }, whiteSquare), `${tag}-unpadded`);
      const off = worst(got, want, () => true);
      expect(off.diff, `${kind}: off the square with no bars at ${off.at}`).toBeLessThanOrEqual(4);
    }
  }, 120_000);

/** The alpha the contained layer is drawn with at each pixel: the same frame over a black layer and over a white one
 *  differs by (1 - alpha) times what the two layers differ by, wherever it is drawn, whatever its colours. */
async function mattes(
  fields: Any,
  tag: string,
): Promise<Array<[kind: string, alpha: Float64Array]>> {
  const { video } = pictures.get(SQUARE.tag)!;
  const out: Array<[string, Float64Array]> = [];
  for (const [kind, render] of RENDERS) {
    const overBlack = await render(scene(fields, video, blackLayer), `${tag}-black`);
    const overWhite = await render(scene(fields, video, whiteLayer), `${tag}-white`);
    // Where nothing is drawn, the two layers differ in full.
    let span = 0;
    for (let i = 0; i < W * H; i++) span = Math.max(span, overWhite[i] - overBlack[i]);
    expect(span, `${kind}: the layers show where nothing is drawn`).toBeGreaterThan(200);
    const alpha = new Float64Array(W * H);
    for (let i = 0; i < W * H; i++) alpha[i] = 1 - (overWhite[i] - overBlack[i]) / span;
    out.push([kind, alpha]);
  }
  return out;
}

/** The rectangle around every pixel drawn more than half. */
function bounds(alpha: Float64Array): Rect {
  let [x0, y0, x1, y1] = [W, H, -1, -1];
  for (let y = 0; y < H; y++)
    for (let x = 0; x < W; x++)
      if (alpha[y * W + x] > 0.5) {
        [x0, y0] = [Math.min(x0, x), Math.min(y0, y)];
        [x1, y1] = [Math.max(x1, x), Math.max(y1, y)];
      }
  return { x: x0, y: y0, w: x1 - x0 + 1, h: y1 - y0 + 1 };
}

// art-daddy/backlog#771, reviewed: a custom that shrinks the box to half its width and one row more than half its height
// (91 rows, odd). On the box with its bars, the 180 x 180 picture becomes 90 x 91 at column 35 of a 160 x 91 frame that
// the overlay draws at the box's corner, every row of it; a pad after it took its last row off and moved it to even
// columns.
const SHRINK = "scale=iw/2:ih/2+1:flags=neighbor";
const SHRUNK: Rect = { x: 35, y: 0, w: 90, h: 91 };
it.each([
  { name: "alone", fields: {} },
  { name: "after a grade", fields: { color: { vibrance: 1 } } },
])(
  "a custom effect that shrinks the box is drawn whole at the box's corner, $name",
  async ({ name, fields }) => {
    const shrunk = { ...fields, effects: [effect("custom", { expr: SHRINK })] };
    for (const [kind, alpha] of await mattes(shrunk, `shrink-${name.replace(/\W+/g, "-")}`)) {
      expect(bounds(alpha), `${kind}: where it is drawn`).toEqual(SHRUNK);
      let [least, most] = [1, 0];
      for (let y = 0; y < H; y++)
        for (let x = 0; x < W; x++)
          if (inside(SHRUNK)(x, y)) least = Math.min(least, alpha[y * W + x]);
          else most = Math.max(most, alpha[y * W + x]);
      expect(least, `${kind}: every pixel of it is drawn whole`).toBeGreaterThan(0.99);
      expect(most, `${kind}: nothing around it is drawn`).toBeLessThan(0.01);
    }
  },
  120_000,
);

// Turned, the frame the custom made turns about its own centre, which the overlay puts on the box's. ffmpeg's turn repeats
// the edge of the picture's odd side by a pixel at each end, and the overlay moves a turned picture to the chroma's even
// grid, so this asks for the whole picture about the centre, not for its exact pixels.
it("a custom effect that shrinks the box, turned a quarter, is drawn whole about the box's centre", async () => {
  const turned = { effects: [effect("custom", { expr: SHRINK })], rotate: 90 };
  for (const [kind, alpha] of await mattes(turned, "shrink-turned")) {
    let [sum, sx, sy] = [0, 0, 0];
    for (let y = 0; y < H; y++)
      for (let x = 0; x < W; x++) {
        const a = alpha[y * W + x];
        [sum, sx, sy] = [sum + a, sx + a * (x + 0.5), sy + a * (y + 0.5)];
      }
    const at = `(${(sx / sum).toFixed(2)}, ${(sy / sum).toFixed(2)})`;
    expect(
      bounds(alpha).w,
      `${kind}: its ${SHRUNK.h} rows, turned, are as many columns`,
    ).toBeGreaterThanOrEqual(SHRUNK.h);
    expect(
      sum,
      `${kind}: all ${SHRUNK.w} x ${SHRUNK.h} of its pixels are drawn`,
    ).toBeGreaterThanOrEqual(SHRUNK.w * SHRUNK.h - 2);
    expect(
      sum,
      `${kind}: nothing but its edge, repeated by the turn, is drawn around it`,
    ).toBeLessThanOrEqual((SHRUNK.w + 2) * (SHRUNK.h + 2));
    expect(
      Math.abs(sx / sum - W / 2),
      `${kind}: its centre ${at} is the box's, across`,
    ).toBeLessThanOrEqual(2);
    expect(
      Math.abs(sy / sum - H / 2),
      `${kind}: its centre ${at} is the box's, down`,
    ).toBeLessThanOrEqual(2);
  }
}, 120_000);

/** A contained photo's grade runs in one of three places in its chain: once on the held frame (with its bars), on
 *  every repeat of it, or on every frame read. */
const PHOTO_CASES: Array<{ name: string; fields: Any; options: ExportOptions; ran?: string }> = [
  {
    name: "a photo held once and graded once, before its repeat",
    fields: { color: { vibrance: 1 } },
    options: { lean: { stills: true, grade: true } },
    ran: "grade",
  },
  {
    name: "a photo held once and vignetted on every frame, after its repeat",
    fields: { effects: [{ type: "vignette", params: { vignette: 0.6 } }] },
    options: { holdPictures: true },
  },
  {
    name: "a photo read for every frame",
    fields: { color: { vibrance: 1 } },
    options: {},
  },
];
const PHOTOS = SHAPES.flatMap((shape) =>
  PHOTO_CASES.map((c) => ({ ...c, shape, label: `${c.name}, ${shape.name}` })),
);

for (const { name, fields, options, ran, shape, label } of PHOTOS)
  it(`${label}: the bars stay transparent`, async () => {
    const tag = `${shape.tag}-${name.replace(/\W+/g, "-")}`;
    const { photo } = pictures.get(shape.tag)!;
    const red = await exportFrame(scene(null), `${tag}-beneath`, options);
    const photoPlain = await exportFrame(scene({}, photo), `${tag}-plain`, options);
    const got = await exportFrame(scene(fields, photo), tag, options, ran);
    expectContained("export", got, red, photoPlain, shape);
  }, 60_000);
