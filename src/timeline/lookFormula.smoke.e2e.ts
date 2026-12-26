// An exported picture has the colours its look means (art-daddy/backlog#116 and #118). A table of 512 colours is exported for real under every
// colour control of the catalog and every blend mode, and every decoded colour is held against the formula (__lookPixels.ts): a grade against the
// preview's own shader text, run as JavaScript, and a blend against its mode's textbook equation. Then HD footage that moves, at other speeds; the
// same films as a streamed export's parts; and looks at single frames.
// Run: npx vitest run --config vitest.smoke.config.ts src/timeline/lookFormula.smoke.e2e.ts
import { spawn } from "node:child_process";
import { promises as fsp } from "node:fs";
import path from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { allEffects } from "../contract";
import { shippedSidecar, shippedSidecarPath } from "../test/sidecars";
import { ff, mkCtx } from "../tools/__e2e";
import type { ClientToolContext } from "../tools/context";
import { blendedPixel, gradedPixel, type Rgb } from "./__lookPixels";
import type { Timeline } from "./model";
import { buildLeanRenderCommand, buildRenderCommand, runRenderPlan } from "./render";
import { BLEND_KINDS, type BlendKind } from "./renderPlan";

type Any = any; // eslint-disable-line @typescript-eslint/no-explicit-any
type Color = Record<string, unknown>;

const FPS = 30;
/** The table: 32 colours across and 16 down. */
const COLUMNS = 32;
const ROWS = 16;
const VALUES = [0, 20, 60, 100, 140, 190, 230, 255].map((v) => v / 255);
/** Every mix of the values, one a cell. */
const BELOW = VALUES.flatMap((r) => VALUES.flatMap((g) => VALUES.map((b): Rgb => [r, g, b])));
/** What a layer over it shows: the channels changed round, so that in each of them every value meets every other. */
const LAYER = BELOW.map(([r, g, b]): Rgb => [g, b, r]);
/** How much of the see-through layer is there, by its row. */
const coverage = (cell: number): number =>
  [255, 191, 128, 64][Math.floor(cell / COLUMNS) % 4] / 255;

const DIR = path.resolve("reports/qa/exporter/look-formula");
const FFMPEG = shippedSidecar("ffmpeg") ?? shippedSidecarPath("ffmpeg");
const SRC = {
  below: path.join(DIR, "below.png"),
  layer: path.join(DIR, "layer.png"),
  clear: path.join(DIR, "clear.png"),
  moving: path.join(DIR, "moving.mp4"),
};
let ctx: ClientToolContext;

/** ffmpeg's stdout as bytes. */
function ffBytes(args: string[]): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = spawn(FFMPEG, ["-hide_banner", "-nostdin", "-loglevel", "error", ...args], {
      cwd: DIR,
      windowsHide: true,
    });
    const out: Buffer[] = [];
    let err = "";
    child.stdout.on("data", (d: Buffer) => out.push(d));
    child.stderr.on("data", (d) => (err += String(d)));
    child.on("error", reject);
    child.on("close", (code) =>
      code === 0
        ? resolve(Buffer.concat(out))
        : reject(new Error(`ffmpeg ${code}: ${err.slice(-2000)}`)),
    );
  });
}

/** A film of the test: shots of one length one after another, its export's frames and how to read their colours. */
interface Film {
  timeline: Timeline;
  /** Its matrix: BT.709 for HD, else BT.601. */
  hd: boolean;
  frames: Buffer[];
}

function framesOf(film: Pick<Film, "timeline">, yuv: Buffer): Buffer[] {
  const { width, height } = film.timeline.canvas;
  const size = (width * height * 3) / 2;
  expect(yuv.length % size, "whole frames").toBe(0);
  return Array.from({ length: yuv.length / size }, (_, k) =>
    yuv.subarray(k * size, (k + 1) * size),
  );
}

/** A command's arguments with another encoder than its own. */
function encodedAs(args: readonly string[], ...encoder: string[]): string[] {
  const a = [...args];
  const at = a.indexOf("-c:v");
  a.splice(at, 2, ...encoder);
  for (const flag of ["-crf", "-preset", "-slices", "-level"]) {
    const own = a.indexOf(flag, at + encoder.length);
    if (own >= 0) a.splice(own, 2);
  }
  return a;
}

/** The film exported by the command the app builds, encoded without loss, and decoded; `signal` stops it. */
async function exported(
  name: string,
  timeline: Timeline,
  hd: boolean,
  signal?: AbortSignal,
): Promise<Film> {
  const file = path.join(DIR, `${name}.mkv`);
  const run = signal ? { ...ctx, signal } : ctx;
  const plan = await buildLeanRenderCommand(run, timeline, file, {});
  expect(plan.steps, "in one piece").toBeUndefined();
  const args = encodedAs(plan.args, "-c:v", "libx264", "-qp", "0", "-preset", "ultrafast");
  const r = await runRenderPlan(run, { ...plan, args });
  expect(r.code, r.stderr.slice(-2000)).toBe(0);
  const yuv = await ffBytes(["-i", file, "-f", "rawvideo", "-pix_fmt", "yuv420p", "-"]);
  return { timeline, hd, frames: framesOf({ timeline }, yuv) };
}

/** The colour in the middle of every cell of a frame. */
function colours({ timeline, hd }: Film, frame: Buffer): Rgb[] {
  const { width, height } = timeline.canvas;
  const [kr, kb] = hd ? [0.2126, 0.0722] : [0.299, 0.114];
  return BELOW.map((_, cell) => {
    const x = Math.floor((((cell % COLUMNS) + 0.5) * width) / COLUMNS);
    const y = Math.floor(((Math.floor(cell / COLUMNS) + 0.5) * height) / ROWS);
    const chroma = width * height + ((y >> 1) * width) / 2 + (x >> 1);
    const light = (frame[y * width + x] - 16) / 219;
    const blue = light + (2 * (1 - kb) * (frame[chroma] - 128)) / 224;
    const red = light + (2 * (1 - kr) * (frame[chroma + (width * height) / 4] - 128)) / 224;
    const green = (light - kr * red - kb * blue) / (1 - kr - kb);
    return [red, green, blue].map((v) => Math.min(1, Math.max(0, v))) as Rgb;
  });
}

/** The most one channel of one colour may be off, and all of them on average, in levels of 255: the export's trip through 8-bit YUV, and
 *  back here, is 3 and 0.7 of them by itself. */
const MOST = 6;
const MEAN = 1.5;

function expectColours(got: readonly Rgb[], want: readonly Rgb[]): void {
  let sum = 0;
  let worst = { off: -1, said: "" };
  const levels = (c: Rgb): string => c.map((v) => Math.round(v * 255)).join(",");
  got.forEach((c, cell) =>
    c.forEach((v, k) => {
      const off = Math.abs(v - want[cell][k]) * 255;
      sum += off;
      if (off > worst.off)
        worst = {
          off,
          said: `where the table has ${levels(BELOW[cell])} the export shows ${levels(c)} and not ${levels(want[cell])}`,
        };
    }),
  );
  expect(worst.off, worst.said).toBeLessThanOrEqual(MOST);
  expect(sum / got.length / 3, `on average; ${worst.said}`).toBeLessThanOrEqual(MEAN);
}

const track = (id: string, z: number, clips: Any[]): Any => ({ id, kind: "video", z, clips });

// ---------------------------------------------------------------------------
// The table as a picture: shots of two frames

const SHOT = 2;
/** The table's picture (or the layer's) over the shots `from` up to `to`. */
const picture = (media: keyof typeof SRC, from: number, to = from + 1, extra: Any = {}): Any => ({
  id: `${media}-${from}`,
  kind: "image",
  media_ref: SRC[media],
  timeline_in: (from * SHOT) / FPS,
  timeline_out: (to * SHOT) / FPS,
  fit: "stretch",
  ...extra,
});

/** Every control of the catalog but the LUT, which the stage does not draw: two fifths of the way to either of its ends. */
const SINGLES = allEffects()
  .filter((effect) => effect.kind === "color")
  .flatMap((effect) => effect.params as Any[])
  .flatMap(({ key, type, minimum, maximum, default: rest }): Color[] => {
    if (key === "lut") return [];
    if (type === "array")
      return [
        {
          [key]: [
            [0, 0.1],
            [0.4, 0.65],
            [1, 0.9],
          ],
        },
      ];
    if (key.endsWith("Hue")) return [{ [key]: 205, [key.replace(/Hue$/, "Amount")]: 0.4 }];
    return [maximum, minimum]
      .filter((end) => end !== rest)
      .map((end) => ({ [key]: rest + 0.4 * (end - rest) }));
  });
/** Controls at their ends, and together: the order they run in counts. */
const MIXES: Color[] = [
  { brightness: 0.06, contrast: 1.2, saturation: 1.35 },
  { saturation: 4 },
  { temperature: 40000 },
  { vibrance: -2 },
  { saturation: 0.5, highlights: -1, shadows: 1 },
  { saturation: 3, highlights: 1, shadows: -1 },
  {
    exposure: 1.5,
    saturation: 1.6,
    highlights: -1,
    redCurve: [
      [0, 0.1],
      [1, 0.8],
    ],
    blueCurve: [
      [0, 0],
      [0.4, 0.6],
      [1, 1],
    ],
  },
  { blacks: 0.3, whites: -0.3, gamma: 1.4, tint: -0.5, vibrance: -0.5, midsGamma: 1.3 },
  {
    exposure: 0.7,
    temperature: 8000,
    contrast: 1.2,
    saturation: 1.3,
    vibrance: 0.4,
    shadowsHue: 210,
    shadowsAmount: 0.3,
    highsHue: 40,
    highsAmount: 0.2,
    highsGain: 1.1,
    masterCurve: [
      [0, 0],
      [0.25, 0.18],
      [0.75, 0.84],
      [1, 1],
    ],
    blueCurve: [
      [0, 0.06],
      [1, 0.94],
    ],
  },
];
const GRADES: Color[] = [{}, ...SINGLES, ...MIXES];

interface Blend {
  name: string;
  mode: BlendKind;
  media: "layer" | "clear";
  opacity: number;
  /** Whether the table is below it, or nothing. */
  over: boolean;
  color?: Color;
}
const BLENDS: Blend[] = BLEND_KINDS.flatMap((mode) => [
  ...[1, 0.5, 0.2].map((opacity): Blend => ({
    name: `${mode} at opacity ${opacity}`,
    mode,
    media: "layer",
    opacity,
    over: true,
  })),
  { name: `${mode} of a see-through picture`, mode, media: "clear", opacity: 0.8, over: true },
  {
    name: `${mode} of a graded see-through picture`,
    mode,
    media: "clear",
    opacity: 1,
    over: true,
    color: { exposure: 0.4, saturation: 1.3, shadows: 0.5 },
  },
  { name: `${mode} with nothing below it`, mode, media: "layer", opacity: 0.7, over: false },
]);
const OVER = BLENDS.filter((b) => b.over);
/** The shots: the grades, the blends over the table, the table by itself, the blends over nothing. */
const ALONE = GRADES.length + OVER.length;
const LAYERS = [
  ...OVER.map((blend, k) => ({ blend, shot: GRADES.length + k })),
  ...BLENDS.filter((b) => !b.over).map((blend, k) => ({ blend, shot: ALONE + 1 + k })),
];
const PICTURES = {
  canvas: { width: 512, height: 256, fps: FPS },
  tracks: [
    track("below", 0, [
      ...GRADES.map((color, k) => picture("below", k, k + 1, { color })),
      picture("below", GRADES.length, ALONE + 1),
    ]),
    track(
      "layers",
      1,
      LAYERS.map(({ blend: { mode, media, opacity, color }, shot }) =>
        picture(media, shot, shot + 1, { blend: mode, opacity, ...(color ? { color } : {}) }),
      ),
    ),
  ],
} as unknown as Timeline;

// ---------------------------------------------------------------------------
// The table as HD footage that moves on by 37 cells a frame: shots of six frames

const LENGTH = 6;
const footage = (shot: number, speed: number, extra: Any = {}): Any => ({
  id: `moving-${shot}-${Object.keys(extra).join("-")}`,
  media_ref: SRC.moving,
  timeline_in: (shot * LENGTH) / FPS,
  timeline_out: ((shot + 1) * LENGTH) / FPS,
  source_in: 0,
  source_out: (LENGTH * speed) / FPS,
  speed,
  fit: "stretch",
  ...extra,
});
const SPEEDS = [1, 2, 0.5];
/** Highlights, shadows and a saturation: the grade that works on two copies of the picture. */
const LOOK: Color = { contrast: 1.1, saturation: 1.35, highlights: -0.8, shadows: 0.8 };
const OPACITY = 0.6;
const GRADED = SPEEDS.length;
const BLENDED = GRADED + SPEEDS.length;
const LAST = BLENDED + BLEND_KINDS.length;
/** The shots: the footage at each speed, the same graded, the footage over itself at another speed in every mode, and the first again. */
const MOVING = {
  canvas: { width: 1280, height: 720, fps: FPS },
  tracks: [
    track("below", 0, [
      ...SPEEDS.map((speed, k) => footage(k, speed)),
      ...SPEEDS.map((speed, k) => footage(GRADED + k, speed, { color: LOOK })),
      ...BLEND_KINDS.map((_, k) => footage(BLENDED + k, 2)),
      footage(LAST, 1),
    ]),
    track(
      "layers",
      1,
      BLEND_KINDS.map((blend, k) => footage(BLENDED + k, 1, { blend, opacity: OPACITY })),
    ),
  ],
} as unknown as Timeline;

beforeAll(async () => {
  await fsp.rm(DIR, { recursive: true, force: true });
  await fsp.mkdir(DIR, { recursive: true });
  ctx = mkCtx(DIR);
  const bytes = (cells: readonly (readonly number[])[]): Buffer =>
    Buffer.from(cells.flatMap((c) => c.map((v) => Math.round(v * 255))));
  await fsp.writeFile(path.join(DIR, "below.raw"), bytes(BELOW));
  await fsp.writeFile(path.join(DIR, "layer.raw"), bytes(LAYER));
  await fsp.writeFile(
    path.join(DIR, "clear.raw"),
    bytes(LAYER.map((c, cell) => [...c, coverage(cell)])),
  );
  const steps = Array.from({ length: LENGTH * Math.max(...SPEEDS) }, (_, n) =>
    BELOW.map((_c, cell) => BELOW[(cell + 37 * n) % BELOW.length]),
  );
  await fsp.writeFile(path.join(DIR, "moving.raw"), bytes(steps.flat()));
  const raw = (name: string, format: string): string[] => [
    ...["-f", "rawvideo", "-pix_fmt", format, "-s", `${COLUMNS}x${ROWS}`, "-r", `${FPS}`],
    ...["-i", path.join(DIR, `${name}.raw`)],
  ];
  const still = ["-vf", "scale=512:256:flags=neighbor", "-frames:v", "1"];
  const bt709 = "color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv";
  await ff([
    "-y",
    ...raw("below", "rgb24"),
    ...raw("layer", "rgb24"),
    ...raw("clear", "rgba"),
    ...raw("moving", "rgb24"),
    ...["-map", "0", ...still, SRC.below],
    ...["-map", "1", ...still, SRC.layer],
    ...["-map", "2", ...still, SRC.clear],
    ...["-map", "3", "-vf"],
    `scale=1280:720:flags=neighbor:out_color_matrix=bt709:out_range=tv,format=yuv420p,setparams=${bt709}`,
    ...["-c:v", "libx264", "-qp", "0", "-g", "6", SRC.moving],
  ]);
}, 120_000);
afterAll(async () => {
  await fsp.rm(DIR, { recursive: true, force: true }).catch(() => undefined);
});

describe("a table of 512 colours", () => {
  let film: Film;
  beforeAll(async () => {
    film = await exported("pictures", PICTURES, false);
  }, 180_000);
  const shown = (shot: number): Rgb[] => colours(film, film.frames[shot * SHOT + 1]);

  it.each(GRADES.map((color, shot) => [JSON.stringify(color), color, shot] as const))(
    "graded %s has the stage's colours",
    (_, color, shot) => {
      expectColours(
        shown(shot),
        BELOW.map((c) => gradedPixel(color, c)),
      );
    },
  );

  it.each(LAYERS.map(({ blend, shot }) => [blend.name, blend, shot] as const))(
    "%s has the colours of the mode's equation",
    (_, { mode, media, opacity, over, color }, shot) => {
      expectColours(
        shown(shot),
        LAYER.map((c, cell) =>
          blendedPixel(
            mode,
            color ? gradedPixel(color, c) : c,
            opacity * (media === "clear" ? coverage(cell) : 1),
            over ? BELOW[cell] : [0, 0, 0],
          ),
        ),
      );
    },
  );

  it("is not touched where no blended layer is on it", () => {
    expect(film.frames).toHaveLength((ALONE + 1 + BLEND_KINDS.length) * SHOT);
    const [plain] = film.frames;
    for (const n of [0, 1])
      expect(film.frames[ALONE * SHOT + n].equals(plain), `frame ${n} after them`).toBe(true);
  });

  it("is the same, frame for frame, in a streamed export's parts", async () => {
    const plan = buildRenderCommand(PICTURES, path.join(DIR, "streamed.mp4"), {
      engine: "partition-pipes-v1",
    });
    expect(plan.steps!.length, "parts").toBeGreaterThan(1);
    for (const file of plan.assFiles) await fsp.writeFile(path.join(DIR, file.name), file.content);
    const parts: Buffer[] = [];
    for (const step of plan.steps!) {
      const args = encodedAs(step.args, "-c:v", "rawvideo");
      args.splice(args.lastIndexOf("-f"), 2, "-f", "rawvideo");
      const part = args[args.length - 1];
      await ffBytes(args);
      parts.push(await fsp.readFile(path.join(DIR, part)));
    }
    const streamed = framesOf(film, Buffer.concat(parts));
    expect(streamed).toHaveLength(film.frames.length);
    const off = streamed.flatMap((frame, n) => (frame.equals(film.frames[n]) ? [] : [n]));
    expect(off, "frames that differ").toEqual([]);
  }, 180_000);
});

describe("HD footage that moves", () => {
  let film: Film;
  beforeAll(async () => {
    film = await exported("moving", MOVING, true);
  }, 180_000);
  const shown = (shot: number, n: number): Rgb[] => colours(film, film.frames[shot * LENGTH + n]);

  it.each(SPEEDS.map((speed, k) => [speed, k] as const))(
    "at speed %s is graded frame for frame as on the stage",
    (_, k) => {
      for (let n = 0; n < LENGTH; n++)
        expectColours(
          shown(GRADED + k, n),
          shown(k, n).map((c) => gradedPixel(LOOK, c)),
        );
      expect(film.frames[k * LENGTH].equals(film.frames[k * LENGTH + 5]), "it moves").toBe(false);
    },
  );

  it.each(BLEND_KINDS.map((mode, k) => [mode, BLENDED + k] as const))(
    "is blended over itself in %s by the mode's equation",
    (mode, shot) => {
      for (let n = 0; n < LENGTH; n++) {
        const below = shown(1, n);
        expectColours(
          shown(shot, n),
          shown(0, n).map((c, cell) => blendedPixel(mode, c, OPACITY, below[cell])),
        );
      }
    },
  );

  it("is not touched after the last blended layer", () => {
    expect(film.frames).toHaveLength((LAST + 1) * LENGTH);
    for (let n = 0; n < LENGTH; n++)
      expect(film.frames[LAST * LENGTH + n].equals(film.frames[n]), `frame ${n}`).toBe(true);
  });

  it.each([
    ["a retimed graded clip", GRADED * LENGTH + 9],
    ["the last frame of a blended layer", LAST * LENGTH - 1],
    ["the first frame after it", LAST * LENGTH],
  ])(
    "a look at %s shows the export's frame",
    async (_, frame) => {
      const out = path.join(DIR, `look-${frame}.yuv`);
      const outputArgs = ["-f", "rawvideo", "-pix_fmt", "yuv420p"];
      const plan = buildRenderCommand(MOVING, out, {}, { frame, outputArgs });
      const r = await runRenderPlan(ctx, plan);
      expect(r.code, r.stderr.slice(-2000)).toBe(0);
      const looked = await fsp.readFile(out);
      expect(looked.equals(film.frames[frame]), "the same frame, byte for byte").toBe(true);
      expect(looked.equals(film.frames[frame - 1]), "and not the one before it").toBe(false);
    },
    120_000,
  );
});

// art-daddy/backlog#116: each blended layer doubled the work of all the ones before it, so from about 25 of them an export never ended
// (render.splitOrder.test.ts). Of films: a still picture is repeated inside the graph and never doubled. Seconds now; one that doubles again
// is stopped after a minute.
describe("thirty blended layers one after another", () => {
  const LAYERED = 30;
  const MODES = BLEND_KINDS.filter((mode) => mode !== "normal");
  const films = { below: path.join(DIR, "below.mp4"), layer: path.join(DIR, "layer.mp4") };
  const clip = (media: "below" | "layer", from: number, to: number, extra: Any = {}): Any =>
    picture(media, from, to, {
      kind: "video",
      media_ref: films[media],
      source_in: 0,
      source_out: ((to - from) * SHOT) / FPS,
      ...extra,
    });
  const thirty = {
    canvas: { width: 512, height: 256, fps: FPS },
    tracks: [
      track("below", 0, [clip("below", 0, LAYERED)]),
      track(
        "layers",
        1,
        Array.from({ length: LAYERED }, (_, k) =>
          clip("layer", k, k + 1, { blend: MODES[k % MODES.length], opacity: 0.7 }),
        ),
      ),
    ],
  } as unknown as Timeline;

  beforeAll(async () => {
    const bt601 = "color_primaries=smpte170m:color_trc=smpte170m:colorspace=smpte170m:range=tv";
    for (const media of ["below", "layer"] as const)
      await ff([
        ...["-y", "-loop", "1", "-framerate", `${FPS}`, "-i", SRC[media]],
        ...["-frames:v", `${LAYERED * SHOT}`, "-vf"],
        `scale=out_color_matrix=bt601:out_range=tv,format=yuv444p,setparams=${bt601}`,
        ...["-c:v", "libx264", "-qp", "0", films[media]],
      ]);
  }, 60_000);

  it("export, and the last layer has its mode's colours", async () => {
    const film = await exported("thirty", thirty, false, AbortSignal.timeout(60_000));
    expect(film.frames).toHaveLength(LAYERED * SHOT);
    const mode = MODES[(LAYERED - 1) % MODES.length];
    expectColours(
      colours(film, film.frames[LAYERED * SHOT - 1]),
      LAYER.map((c, cell) => blendedPixel(mode, c, 0.7, BELOW[cell])),
    );
  }, 90_000);
});
