// art-daddy/backlog#771: a clip fitted with `contain` shows the layers beneath it through its bars, whatever grade or
// effect it carries. The bars are padded transparent (`black@0`); padded before the grade and the effects, they went
// through them: exposure, temperature, tint, vibrance, levels, wheels, curves, denoise, vignette and a chroma key made
// them opaque black, a blur spread the picture into them and grain drew its noise on them, in the export and in every
// look. Every colour knob and every video effect of the catalog (read from the registry, so a new one is walked too)
// renders a square picture contained in a 16:9 box over a red layer, through buildRenderCommand on the bundled ffmpeg,
// as an export and as a look at one frame; and a contained photo, held once and graded once, held and graded on every
// frame, or read for every frame. Every pixel of both bars must be the layer beneath, the picture must be drawn, and
// its grade or effect must still change it. The bars now come after the effects, so a custom effect that enlarges the
// picture past its box must still render.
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
/** The contained picture is a square, so its box (the canvas) keeps bars of 70 pixels on each side of it. */
const SIDE = 180;
const LEFT = (W - SIDE) / 2;
/** The frame each case reads: past what a temporal effect (motion, denoise) looks back on. */
const FRAME = 12;
const dir = path.join(os.tmpdir(), `artdaddy-containbars-${Date.now()}`);
let ctx: ClientToolContext;
let beneath: string;
let video: string;
let photo: string;
let lut: string;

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
/** The red layer, and over it (unless `contained` is null) `media` contained in the canvas with `contained`'s fields. */
const scene = (contained: Any | null, media = video): Timeline =>
  ({
    canvas: { width: W, height: H, fps: FPS },
    tracks: [
      layer("beneath", 0, beneath, { fit: "stretch" }),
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

const PLANES: Array<[name: string, offset: number, width: number, height: number]> = [
  ["Y", 0, W, H],
  ["U", W * H, W / 2, H / 2],
  ["V", (W * H * 5) / 4, W / 2, H / 2],
];
/** The columns of the bars and of the picture, kept 2 pixels clear of the picture's edge. */
const inBars = (x: number): boolean => x < LEFT - 2 || x >= LEFT + SIDE + 2;
const inPicture = (x: number): boolean => x >= LEFT + 2 && x < LEFT + SIDE - 2;

/** The largest difference between two yuv420p frames over the columns `keep` takes (a chroma sample counts when both
 *  columns it covers are taken), and where it is. */
function worst(a: Buffer, b: Buffer, keep: (x: number) => boolean): { diff: number; at: string } {
  expect(a.length, "frame size").toBe((W * H * 3) / 2);
  expect(b.length, "frame size").toBe((W * H * 3) / 2);
  let diff = 0;
  let at = "nowhere";
  for (const [name, offset, width, height] of PLANES) {
    const step = W / width;
    for (let y = 0; y < height; y++)
      for (let x = 0; x < width; x++) {
        if (!keep(x * step) || !keep(x * step + step - 1)) continue;
        const i = offset + y * width + x;
        const d = Math.abs(a[i] - b[i]);
        if (d > diff) {
          diff = d;
          at = `${name}(${x},${y}) ${a[i]} where beneath is ${b[i]}`;
        }
      }
  }
  return { diff, at };
}

/** The share of the picture's pixels whose luma or chroma differs from `b`'s by more than 8. */
function shareDiffering(a: Buffer, b: Buffer): number {
  let differing = 0;
  let all = 0;
  for (let y = 0; y < H; y++)
    for (let x = 0; x < W; x++) {
      if (!inPicture(x)) continue;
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

/** The three things every case must show, in one of its frames. A quarter of the picture differing from the layer
 *  beneath is enough to say it is drawn: a chroma key takes a third of the test picture off, and some of it is red. */
function expectContained(kind: string, got: Buffer, under: Buffer, plain: Buffer | null): void {
  const bars = worst(got, under, inBars);
  const where = `${kind}: the bars cover the layer beneath at ${bars.at}`;
  expect(bars.diff, where).toBeLessThanOrEqual(1);
  expect(shareDiffering(got, under), `${kind}: the picture is drawn`).toBeGreaterThan(0.25);
  if (plain)
    expect(
      worst(got, plain, inPicture).diff,
      `${kind}: the grade or effect reaches the picture`,
    ).toBeGreaterThan(0);
}

/** A value of each colour knob that changes the picture (exportRange.smoke.e2e.ts picks them the same way), with what it needs. */
function gradeFor(key: string, type: string, def: unknown): Record<string, unknown> {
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
  const context = key.endsWith("Hue") ? { [key.replace(/Hue$/, "Amount")]: 0.35 } : {};
  const resolved = resolveGrade({ ...context, [key]: value });
  expect(resolved.error).toBeUndefined();
  return resolved.grade!;
}

const COLOUR_KNOBS = allEffects()
  .filter((effect) => effect.kind === "color")
  .flatMap((effect) => effect.params as Array<{ key: string; type: string; default: unknown }>);
const CASES: Array<{ name: string; fields: () => Any }> = [
  ...COLOUR_KNOBS.map((knob) => ({
    name: `colour ${knob.key}`,
    fields: () => ({ color: gradeFor(knob.key, knob.type, knob.default) }),
  })),
  ...typesFor("video").map((type) => ({
    name: `effect ${type}`,
    fields: () => {
      const resolved = resolveEffect(
        { type, ...(type === "custom" ? { params: { expr: "hue=s=0" } } : {}) },
        "video",
      );
      expect(resolved.error).toBeUndefined();
      return { effects: [resolved.effect] };
    },
  })),
];

let under: { export: Buffer; look: Buffer };
let plain: { export: Buffer; look: Buffer };

beforeAll(async () => {
  await fsp.mkdir(dir, { recursive: true });
  ctx = mkCtx(dir);
  const enc = ["-c:v", "libx264", "-pix_fmt", "yuv420p"];
  beneath = path.join(dir, "beneath.mp4");
  await ff(["-y", "-f", "lavfi", "-i", `color=c=red:s=${W}x${H}:r=${FPS}:d=1`, ...enc, beneath]);
  const square = `testsrc2=size=${SIDE}x${SIDE}:rate=${FPS}`;
  video = path.join(dir, "square.mp4");
  await ff(["-y", "-f", "lavfi", "-i", `${square}:duration=1`, ...enc, video]);
  photo = path.join(dir, "square.png");
  await ff(["-y", "-f", "lavfi", "-i", square, "-frames:v", "1", "-pix_fmt", "rgb24", photo]);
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
  plain = {
    export: await exportFrame(scene({}), "plain"),
    look: await lookFrame(scene({}), "plain"),
  };
}, 120_000);

afterAll(async () => {
  await fsp.rm(dir, { recursive: true, force: true }).catch(() => undefined);
});

it("an ungraded contained picture shows the layer beneath through its bars (the control)", () => {
  expectContained("export", plain.export, under.export, null);
  expectContained("look", plain.look, under.look, null);
});

it("the walk holds the knob the card was found with, so it cannot pass empty", () => {
  expect(CASES.map((c) => c.name)).toEqual(
    expect.arrayContaining(["colour vibrance", "effect vignette", "effect chroma"]),
  );
});

it.each(CASES)(
  "$name: the bars stay transparent in the export and in a look",
  async ({ name, fields }) => {
    const tl = scene(fields());
    const tag = name.replace(/\W+/g, "-");
    expectContained("export", await exportFrame(tl, tag), under.export, plain.export);
    expectContained("look", await lookFrame(tl, tag), under.look, plain.look);
  },
  60_000,
);

it("a custom effect that enlarges the picture past its box still renders, in the export and in a look", async () => {
  // The bars now come after the effects, and a pad smaller than its input would fail the whole graph.
  const resolved = resolveEffect(
    { type: "custom", params: { expr: "scale=iw*2+1:ih*2+1" } },
    "video",
  );
  expect(resolved.error).toBeUndefined();
  const tl = scene({ effects: [resolved.effect] });
  const exported = await exportFrame(tl, "custom-enlarges");
  const looked = await lookFrame(tl, "custom-enlarges");
  expect(shareDiffering(exported, under.export), "export: the picture is drawn").toBeGreaterThan(
    0.25,
  );
  expect(shareDiffering(looked, under.look), "look: the picture is drawn").toBeGreaterThan(0.25);
}, 60_000);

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

it.each(PHOTO_CASES)(
  "$name: the bars stay transparent",
  async ({ name, fields, options, ran }) => {
    const tag = name.replace(/\W+/g, "-");
    const red = await exportFrame(scene(null), `${tag}-beneath`, options);
    const photoPlain = await exportFrame(scene({}, photo), `${tag}-plain`, options);
    const got = await exportFrame(scene(fields, photo), tag, options, ran);
    expectContained("export", got, red, photoPlain);
  },
  60_000,
);
