// art-daddy/backlog#739 and art-daddy/backlog#771 together: what exists only once both are in. #739 lets a zoom under a glow take the
// lean mask (the bloom's output, `picture`, is what the mask merges with), and only while the filters before the alpha stage keep an
// opaque alpha plane opaque (`preAlphaOpaque`); #771 puts a contained clip's transparent bars after its glow (`barsAfterGlow`), or
// before a `custom` effect, whose box the glow then blooms premultiplied (`glowOnBars`), and records where each custom sits in the
// clip's filters (`customs`, counted past the grade). The merged glow block takes both: the branch that merges a mask carries no bars
// (the mask is a zooming cover box's, the bars a contained box's that does not zoom), the other appends the bars before the alpha
// stage. Rendered on the shipped ffmpeg, losslessly, and read back pixel by pixel (over a black layer and over a white one, which
// gives the alpha each pixel is drawn with):
// 1. a contained clip that zooms (scale 1 to 0.7) under an effects glow and a grade, as an export and as a look: at three frames the
//    picture is drawn whole exactly where the zoom puts it (a square the box's height, centred), nothing around it is drawn (its bars
//    stay transparent), it shrinks from frame to frame (the zoom moves), the glow brightens it and the grade changes it;
// 2. the same clip without its zoom, as an export and as a look: the picture drawn whole in the middle of its box, the bars clear, the
//    glow and the grade on it;
// 3. a glowing, graded cover zoom in picture (#739's own shape), as an export: it takes the mask, and its pictures are those of the
//    per-pixel aperture (`lean_zoom` off) at three frames, the box that the mask cuts moving as its keyframes say;
// 4. a contained clip with a grade, then a custom effect that fills the top-left corner of its box, then a glow, as an export and as
//    a look: the corner and the picture drawn, nothing else, the glow and the grade on the picture.
// Six wrong merges of the two designs each made a case here fail: the bars left out of the finish (case 2), #771's glow block taken
// as it was, so a glowing zoom never merges its mask (case 3), `effectFilters` called without `customs` (case 4), the customs not
// counted past the grade (case 4), the bloom's output not handed on (every case) and the grade left out before the alpha stage
// (every case).
//   npx vitest run --config vitest.smoke.config.ts src/timeline/containGlowZoom.smoke.e2e.ts
import { spawn } from "node:child_process";
import { promises as fsp } from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterAll, beforeAll, expect, it } from "vitest";

import { __setExportFlag } from "../api/exportFlags";
import { ff, mkCtx } from "../tools/__e2e";
import type { ClientToolContext } from "../tools/context";
import { shippedSidecar, shippedSidecarPath } from "../test/sidecars";
import type { Timeline } from "./model";
import {
  buildLeanRenderCommand,
  buildRenderCommand,
  runRenderPlan,
  type RenderPlan,
} from "./render";

type Any = any; // eslint-disable-line @typescript-eslint/no-explicit-any

const W = 320;
const H = 180;
const FPS = 30;
/** Every clip's length, in frames. */
const N = 24;
/** The frames read: early, in the middle and late in the zoom. */
const FRAMES = [3, 12, 20];
const MID = 12;
/** One raw yuv420p frame. */
const SIZE = (W * H * 3) / 2;
const dir = path.join(os.tmpdir(), `artdaddy-containglowzoom-${Date.now()}`);
let ctx: ClientToolContext;
/** Without loss: a black and a white layer, a dark grey square with a white block in its middle (the block bright enough for the
 *  bloom to catch, the grey around it dark enough to show it), and a wide picture of the same kind. */
const media = { black: "", white: "", square: "", wide: "" };

beforeAll(async () => {
  await fsp.mkdir(dir, { recursive: true });
  ctx = mkCtx(dir);
  const lossless = ["-c:v", "libx264", "-qp", "0", "-pix_fmt", "yuv420p"];
  const make = async (name: keyof typeof media, source: string) => {
    media[name] = path.join(dir, `${name}.mp4`);
    await ff(["-y", "-f", "lavfi", "-i", source, ...lossless, media[name]]);
  };
  await make("black", `color=c=black:s=${W}x${H}:r=${FPS}:d=1`);
  await make("white", `color=c=white:s=${W}x${H}:r=${FPS}:d=1`);
  await make(
    "square",
    `color=c=0x303030:s=180x180:r=${FPS}:d=1,drawbox=x=60:y=60:w=60:h=60:color=white:t=fill`,
  );
  await make(
    "wide",
    `color=c=0x303030:s=${W}x${H}:r=${FPS}:d=1,drawbox=x=110:y=60:w=100:h=60:color=white:t=fill`,
  );
}, 60_000);
afterAll(async () => {
  await fsp.rm(dir, { recursive: true, force: true }).catch(() => undefined);
});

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

/** Where a picture is drawn on the canvas, in pixels: [x, x + w) by [y, y + h). */
interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}
const CENTRE = { x: 0.5, y: 0.5 };
/** The nearest even number: a zoom's box is always an even number of pixels a side. */
const even = (v: number): number => 2 * Math.round(v / 2);

const clip = (id: string, media_ref: string, fields: Any): Any => ({
  id,
  kind: "video",
  media_ref,
  source_in: 0,
  source_out: N,
  timeline_in: 0,
  timeline_out: N,
  ...fields,
});
/** A clip of `picture` with `fields` over a layer of `below` that fills the canvas. */
const scene = (fields: Any, picture: string, below: string): Timeline =>
  ({
    units: "frames",
    canvas: { width: W, height: H, fps: FPS },
    tracks: [
      { id: "below", kind: "video", z: 0, clips: [clip("below", below, { fit: "stretch" })] },
      { id: "over", kind: "video", z: 1, clips: [clip("over", picture, fields)] },
    ],
  }) as unknown as Timeline;

/** Every frame of the export as the app plans it (buildLeanRenderCommand: the lean switches as they stand, ffmpeg's answers, the second
 *  build), encoded without loss and decoded to raw yuv420p. `route` reads the plan. */
async function exportFrames(
  tl: Timeline,
  tag: string,
  route?: (plan: RenderPlan) => void,
): Promise<Buffer[]> {
  const out = path.join(dir, `${tag}.mkv`);
  const plan = await buildLeanRenderCommand(ctx, tl, out, {});
  route?.(plan);
  const args = [...plan.args];
  const c = args.indexOf("-c:v");
  args.splice(c, 2, "-c:v", "libx264", "-qp", "0", "-preset", "ultrafast");
  const r = await runRenderPlan(ctx, { ...plan, args });
  expect(r.code, `${tag}: ${r.stderr.slice(-600)}`).toBe(0);
  const raw = await ffBytes(["-i", out, "-an", "-f", "rawvideo", "-pix_fmt", "yuv420p", "-"]);
  expect(raw.length, `${tag}: its frames`).toBeGreaterThanOrEqual(SIZE * (Math.max(...FRAMES) + 1));
  return Array.from({ length: Math.floor(raw.length / SIZE) }, (_, k) =>
    raw.subarray(k * SIZE, (k + 1) * SIZE),
  );
}

/** A look at frame `frame` (a frame window), written as raw yuv420p so nothing converts it. */
async function lookFrame(tl: Timeline, tag: string, frame: number): Promise<Buffer> {
  const out = path.join(dir, `${tag}-${frame}.yuv`);
  const plan = buildRenderCommand(
    tl,
    out,
    {},
    { frame, outputArgs: ["-f", "rawvideo", "-pix_fmt", "yuv420p"] },
  );
  const r = await runRenderPlan(ctx, plan);
  expect(r.code, `${tag}: ${r.stderr.slice(-600)}`).toBe(0);
  const bytes = await fsp.readFile(out);
  expect(bytes.length, `${tag}: one frame`).toBe(SIZE);
  return bytes;
}

type Kind = "export" | "look";
const KINDS: Kind[] = ["export", "look"];
/** A timeline's frame `frame`, from its export (rendered once, every frame kept) or from a look at that frame. */
function reader(kind: Kind): (tl: Timeline, tag: string, frame: number) => Promise<Buffer> {
  const done = new Map<string, Promise<Buffer[]> | Promise<Buffer>>();
  return async (tl, tag, frame) => {
    const name = `${tag}-${kind}`;
    if (kind === "export") {
      if (!done.has(name)) done.set(name, exportFrames(tl, name));
      return ((await done.get(name)) as Buffer[])[frame];
    }
    const key = `${name}-${frame}`;
    if (!done.has(key)) done.set(key, lookFrame(tl, name, frame));
    return (await done.get(key)) as Buffer;
  };
}

/** The alpha the clip is drawn with at each pixel: the same frame over the black layer and over the white one differs by (1 - alpha)
 *  times what the two layers differ by, whatever the clip's colours. */
function matte(overBlack: Buffer, overWhite: Buffer, label: string): Float64Array {
  let span = 0;
  for (let i = 0; i < W * H; i++) span = Math.max(span, overWhite[i] - overBlack[i]);
  expect(span, `${label}: the layers show where nothing is drawn`).toBeGreaterThan(200);
  const alpha = new Float64Array(W * H);
  for (let i = 0; i < W * H; i++) alpha[i] = 1 - (overWhite[i] - overBlack[i]) / span;
  return alpha;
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

const within = (r: Rect, x: number, y: number, by: number): boolean =>
  x >= r.x + by && x < r.x + r.w - by && y >= r.y + by && y < r.y + r.h - by;

/** Every pixel `edge` or more inside one of `rects` is drawn whole, and every pixel `edge` or more outside all of them is not drawn at
 *  all: the layer beneath shows there untouched. */
function expectDrawnIn(
  alpha: Float64Array,
  rects: readonly Rect[],
  edge: number,
  label: string,
): void {
  let least = { a: 1, at: "nowhere" };
  let most = { a: 0, at: "nowhere" };
  for (let y = 0; y < H; y++)
    for (let x = 0; x < W; x++) {
      const a = alpha[y * W + x];
      if (rects.some((r) => within(r, x, y, edge))) {
        if (a < least.a) least = { a, at: `(${x},${y})` };
      } else if (!rects.some((r) => within(r, x, y, -edge)) && a > most.a)
        most = { a, at: `(${x},${y})` };
    }
  expect(
    least.a,
    `${label}: the picture is drawn whole (least at ${least.at})`,
  ).toBeGreaterThanOrEqual(0.98);
  expect(
    most.a,
    `${label}: nothing around it is drawn, its bars stay transparent (most at ${most.at})`,
  ).toBeLessThanOrEqual(0.02);
}

/** The most frame `a`'s luma is above frame `b`'s inside `r`. */
function rise(a: Buffer, b: Buffer, r: Rect): number {
  let most = 0;
  for (let y = r.y; y < r.y + r.h; y++)
    for (let x = r.x; x < r.x + r.w; x++) most = Math.max(most, a[y * W + x] - b[y * W + x]);
  return most;
}

/** The largest difference between frames `a` and `b` inside `r`, in the luma or in a chroma sample all of whose pixels are inside. */
function differ(a: Buffer, b: Buffer, r: Rect): number {
  let most = 0;
  for (let y = r.y; y < r.y + r.h; y++)
    for (let x = r.x; x < r.x + r.w; x++)
      most = Math.max(most, Math.abs(a[y * W + x] - b[y * W + x]));
  for (const offset of [W * H, (W * H * 5) / 4])
    for (let y = Math.ceil(r.y / 2); y < Math.floor((r.y + r.h) / 2); y++)
      for (let x = Math.ceil(r.x / 2); x < Math.floor((r.x + r.w) / 2); x++) {
        const k = offset + y * (W / 2) + x;
        most = Math.max(most, Math.abs(a[k] - b[k]));
      }
  return most;
}

/** The largest difference between two whole frames, luma and chroma. */
function differAll(a: Buffer, b: Buffer): { diff: number; at: number } {
  let diff = 0;
  let at = -1;
  for (let k = 0; k < SIZE; k++)
    if (Math.abs(a[k] - b[k]) > diff) [diff, at] = [Math.abs(a[k] - b[k]), k];
  return { diff, at };
}

/** An effects glow at full intensity: a bloom wide enough (sigma 14) and strong enough (opacity 0.55) to show. */
const GLOW = { type: "glow", params: { intensity: 100 } };
/** A grade that runs before the glow: exposure lifts the grey, vibrance is the RGB kind of colour knob. */
const GRADE = { exposure: 0.3, vibrance: 0.5 };
/** The glow, and the grade, at frame MID over the black layer: the glow must brighten the picture (`rise` against the same clip without
 *  it) and the grade must change it (against the same clip without it). */
async function expectGlowAndGrade(
  read: (tl: Timeline, tag: string, frame: number) => Promise<Buffer>,
  fields: (glow: boolean, grade: boolean) => Any,
  picture: string,
  tag: string,
  inside: Rect,
  label: string,
): Promise<void> {
  const full = await read(scene(fields(true, true), picture, media.black), `${tag}-black`, MID);
  const noGlow = await read(scene(fields(false, true), picture, media.black), `${tag}-noglow`, MID);
  const noGrade = await read(
    scene(fields(true, false), picture, media.black),
    `${tag}-nograde`,
    MID,
  );
  expect(
    rise(full, noGlow, inside),
    `${label}: the glow brightens the picture`,
  ).toBeGreaterThanOrEqual(20);
  expect(
    differ(full, noGrade, inside),
    `${label}: the grade changes the picture`,
  ).toBeGreaterThanOrEqual(5);
}

/** The contained clip's zoom: its box from the canvas to 0.7 of it, evenly, from frame 0 to frame 23 (the eased default is linear). */
const ZOOM = {
  position: CENTRE,
  scale: [
    { t: 0, v: 1 },
    { t: 23, v: 0.7 },
  ],
};
const zoomAt = (frame: number): number => 1 - (0.3 * frame) / 23;

for (const kind of KINDS)
  it(`${kind}: a contained clip zooming under a glow and a grade is drawn whole where its zoom puts it, its bars clear, the glow and the grade on it`, async () => {
    const read = reader(kind);
    const fields = (glow: boolean, grade: boolean): Any => ({
      fit: "contain",
      transform: ZOOM,
      ...(glow ? { effects: [GLOW] } : {}),
      ...(grade ? { color: GRADE } : {}),
    });
    const drawn: Rect[] = [];
    for (const frame of FRAMES) {
      const label = `${kind}, frame ${frame}`;
      const alpha = matte(
        await read(scene(fields(true, true), media.square, media.black), "zoom-black", frame),
        await read(scene(fields(true, true), media.square, media.white), "zoom-white", frame),
        label,
      );
      const at = bounds(alpha);
      const side = even(H * zoomAt(frame));
      const where = `${label}: drawn at ${JSON.stringify(at)}`;
      expect(
        Math.abs(at.w - side),
        `${where}, the zoom's square is ${side} a side`,
      ).toBeLessThanOrEqual(2);
      expect(at.h, `${where}: a square`).toBe(at.w);
      expect(Math.abs(at.x + at.w / 2 - W / 2), `${where}: centred across`).toBeLessThanOrEqual(1);
      expect(Math.abs(at.y + at.h / 2 - H / 2), `${where}: centred down`).toBeLessThanOrEqual(1);
      expectDrawnIn(alpha, [at], 0, label);
      drawn.push(at);
    }
    expect(
      drawn[0].w - drawn[drawn.length - 1].w,
      `${kind}: the zoom moves (sides ${drawn.map((r) => r.w).join(", ")})`,
    ).toBeGreaterThanOrEqual(30);
    await expectGlowAndGrade(read, fields, media.square, "zoom", drawn[FRAMES.indexOf(MID)], kind);
  }, 180_000);

/** A square contained in the 16:9 box: bars left and right of it. */
const STILL_PICTURE: Rect = { x: 70, y: 0, w: 180, h: 180 };

for (const kind of KINDS)
  it(`${kind}: a contained clip under a glow and a grade that does not zoom is drawn in the middle of its box, its bars clear`, async () => {
    const read = reader(kind);
    const fields = (glow: boolean, grade: boolean): Any => ({
      fit: "contain",
      ...(glow ? { effects: [GLOW] } : {}),
      ...(grade ? { color: GRADE } : {}),
    });
    const alpha = matte(
      await read(scene(fields(true, true), media.square, media.black), "still-black", MID),
      await read(scene(fields(true, true), media.square, media.white), "still-white", MID),
      kind,
    );
    expect(bounds(alpha), `${kind}: where it is drawn`).toEqual(STILL_PICTURE);
    expectDrawnIn(alpha, [STILL_PICTURE], 0, kind);
    await expectGlowAndGrade(read, fields, media.square, "still", STILL_PICTURE, kind);
  }, 180_000);

/** #739's picture in picture: a cover zoom whose box's width grows (0.5 to 0.6 of the canvas) while its height shrinks (0.6 to 0.5), so
 *  the box the mask cuts changes shape on every frame. */
const PIP = {
  position: CENTRE,
  scale_x: [
    { t: 0, v: 0.5 },
    { t: 23, v: 0.6 },
  ],
  scale_y: [
    { t: 0, v: 0.6 },
    { t: 23, v: 0.5 },
  ],
};
const pipAt = (frame: number): { w: number; h: number } => ({
  w: even(W * (0.5 + (0.1 * frame) / 23)),
  h: even(H * (0.6 - (0.1 * frame) / 23)),
});

it("export: a glowing, graded cover zoom in picture takes the mask and draws the pictures the per-pixel aperture draws", async () => {
  const fields = (glow: boolean, grade: boolean): Any => ({
    fit: "cover",
    transform: PIP,
    ...(glow ? { effects: [GLOW] } : {}),
    ...(grade ? { color: GRADE } : {}),
  });
  const masked = (plan: RenderPlan) =>
    expect(plan.lean?.ran, "the zoom took the mask").toContain("zoom");
  const on = await exportFrames(
    scene(fields(true, true), media.wide, media.black),
    "pip-black",
    masked,
  );
  const onWhite = await exportFrames(
    scene(fields(true, true), media.wide, media.white),
    "pip-white",
    masked,
  );
  // `lean_zoom` off: the per-pixel aperture of every zoom before #739, which the mask must equal.
  __setExportFlag("lean_zoom", false);
  let off: Buffer[];
  try {
    off = await exportFrames(
      scene(fields(true, true), media.wide, media.black),
      "pip-off",
      (plan) => expect(plan.lean?.ran ?? [], "lean_zoom off: no mask").not.toContain("zoom"),
    );
  } finally {
    __setExportFlag("lean_zoom", true);
  }
  const drawn: Rect[] = [];
  for (const frame of FRAMES) {
    const label = `frame ${frame}`;
    const same = differAll(on[frame], off[frame]);
    expect(
      same.diff,
      `${label}: the mask's picture is the aperture's (byte ${same.at})`,
    ).toBeLessThanOrEqual(1);
    const alpha = matte(on[frame], onWhite[frame], label);
    const at = bounds(alpha);
    const box = pipAt(frame);
    const where = `${label}: drawn at ${JSON.stringify(at)}, the box is ${box.w} x ${box.h}`;
    expect(Math.abs(at.w - box.w), where).toBeLessThanOrEqual(2);
    expect(Math.abs(at.h - box.h), where).toBeLessThanOrEqual(2);
    expect(Math.abs(at.x + at.w / 2 - W / 2), `${where}: centred across`).toBeLessThanOrEqual(1);
    expect(Math.abs(at.y + at.h / 2 - H / 2), `${where}: centred down`).toBeLessThanOrEqual(1);
    expectDrawnIn(alpha, [at], 2, label);
    drawn.push(at);
  }
  const [first, last] = [drawn[0], drawn[drawn.length - 1]];
  expect(last.w - first.w, "the box widens").toBeGreaterThanOrEqual(16);
  expect(first.h - last.h, "the box gets shorter").toBeGreaterThanOrEqual(8);
  const mid = drawn[FRAMES.indexOf(MID)];
  const inside = { x: mid.x + 2, y: mid.y + 2, w: mid.w - 4, h: mid.h - 4 };
  await expectGlowAndGrade(reader("export"), fields, media.wide, "pip", inside, "export");
}, 180_000);

/** A custom effect is ffmpeg text written against the box with its bars: this one fills the box's top-left corner, opaque, in the bars. */
const FILL_CORNER = "drawbox=x=0:y=0:w=16:h=16:color=red@1:t=fill:replace=1";
const CORNER: Rect = { x: 0, y: 0, w: 16, h: 16 };

for (const kind of KINDS)
  it(`${kind}: a contained clip with a grade, a custom effect on its box and a glow draws the custom's corner and the picture, nothing else`, async () => {
    const read = reader(kind);
    const fields = (glow: boolean, grade: boolean): Any => ({
      fit: "contain",
      effects: [{ type: "custom", params: { expr: FILL_CORNER } }, ...(glow ? [GLOW] : [])],
      ...(grade ? { color: { exposure: 0.3 } } : {}),
    });
    const alpha = matte(
      await read(scene(fields(true, true), media.square, media.black), "custom-black", MID),
      await read(scene(fields(true, true), media.square, media.white), "custom-white", MID),
      kind,
    );
    expect(bounds(alpha), `${kind}: from the box's corner to the picture's far edge`).toEqual({
      x: 0,
      y: 0,
      w: STILL_PICTURE.x + STILL_PICTURE.w,
      h: H,
    });
    expectDrawnIn(alpha, [CORNER, STILL_PICTURE], 0, kind);
    await expectGlowAndGrade(read, fields, media.square, "custom", STILL_PICTURE, kind);
  }, 180_000);
