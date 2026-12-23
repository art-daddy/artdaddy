// art-daddy/backlog#772: on the lean path a transition's window ran a `geq` over the incoming clip's alpha plane, an expression worked out for every
// sample of every frame of the window, and a dip drew its colour layer with another. At 1080p a whip's window cost about 34 processor seconds and a
// crossfade's about 9, where a cut costs none. Each factor depends only on the frame's time and the column, so it is now worked out on one row a
// frame, stretched down the frame (neighbour scaling repeats the row) and merged into the alpha plane with `blend`'s darken (the smaller of the two
// alphas, so a contained clip's transparent bars stay transparent on any frame, whatever size the recording arrives at), wherever the source has no
// alpha and the stage before the `geq` is exactly `format=yuva420p`. Anything else keeps today's text.
//
// Each shape below is planned by the export's own builder (buildLeanRenderCommand: the lean switches as they stand, ffmpeg's answers, the second
// build). Today's text is the same plan with its masks read back into the `geq`s they replaced (__leanTransitions.ts; leanTransitions.test.ts
// proves the read-back is the text staging builds). Two kinds of test, kept apart:
// - OUTCOME GUARDS render. Each command's picture just before the encoder (its inputs and graph, its mapped video to framemd5; never the encoded
//   file, which the encoder's threads change from run to run) goes through the shipped ffmpeg: the masks give today's pictures bit for bit, every
//   frame is there and moves, a mask one frame early gives other pictures (so the comparison can fail), and a whip costs under half of today's
//   processor time. One exception: a recording that changes size inside the window makes ffmpeg rebuild its graph at the change, and which of
//   the window's earlier frames come out is then left to its threads, in today's way too (art-daddy/backlog#1100). Those frames are left out
//   of the comparison, every other frame stays bit for bit, and a mask that replaces the alpha (#296's first fault) is shown to fail it.
// - ROUTE CHECKS read the plans and render nothing: which clips and dips took a mask, one for each full-frame geq it replaced. They catch a silent
//   return to the `geq`, and prove nothing about pixels.
//   npx vitest run --config vitest.smoke.config.ts src/timeline/leanTransitions.smoke.e2e.ts
import { promises as fsp } from "node:fs";
import os from "node:os";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { ff, nodeRunner } from "../tools/__e2e";
import { joinPath } from "../tools/store";
import {
  CLIP_MASK,
  count,
  DIP_MASK,
  FULL_FRAME_GEQ,
  masksEarly,
  todaysText,
} from "./__leanTransitions";
import type { Timeline } from "./model";
import { buildLeanRenderCommand, graphFromFile, type RenderPlan } from "./render";
import { TRANSITION_KINDS, type TransitionKind } from "./transition";

const ROOT = joinPath(os.tmpdir(), `artdaddy-lean-transitions-${Date.now()}`);
const OUT = joinPath(ROOT, "out.mp4");
const media = {
  a: "",
  b: "",
  b10: "",
  a2997: "",
  b2997: "",
  wideA: "",
  wideB: "",
  b43: "",
  varying: "",
  rotated: "",
  alpha: "",
};

beforeAll(async () => {
  await fsp.mkdir(ROOT, { recursive: true });
  // testsrc2: a picture that moves every frame; the second clip's hue is turned so the two differ everywhere.
  const make = async (
    name: keyof typeof media,
    file: string,
    source: string,
    pixFmt = "yuv420p",
  ) => {
    media[name] = joinPath(ROOT, file);
    await ff([
      "-y",
      "-f",
      "lavfi",
      "-i",
      source,
      "-c:v",
      "libx264",
      "-pix_fmt",
      pixFmt,
      "-g",
      "15",
      media[name],
    ]);
  };
  await make("a", "a.mp4", "testsrc2=s=192x108:r=30:d=3");
  await make("b", "b.mp4", "testsrc2=s=192x108:r=30:d=3,hue=h=120");
  await make("b10", "b10.mp4", "testsrc2=s=192x108:r=30:d=3,hue=h=60", "yuv420p10le");
  await make("a2997", "a2997.mp4", "testsrc2=s=192x108:r=30000/1001:d=3");
  await make("b2997", "b2997.mp4", "testsrc2=s=192x108:r=30000/1001:d=3,hue=h=120");
  await make("wideA", "wideA.mp4", "testsrc2=s=320x180:r=30:d=4");
  await make("wideB", "wideB.mp4", "testsrc2=s=320x180:r=30:d=4,hue=h=120");
  // Bars on every frame: a 4:3 picture in the 16:9 box.
  await make("b43", "b43.mp4", "testsrc2=s=144x108:r=30:d=3,hue=h=120");
  // Review of art-daddy/artdaddy#296 (F1): a recording that changes its frame size mid-stream (16:9 for a second, then square), stream-copied
  // into one file as a capture or a joined recording is. The probe reads its first frame, which fills the box; the square frames have bars.
  await make("varying", "varying-wide.mp4", "testsrc2=s=192x108:r=30:d=1,hue=h=120");
  const wide = media.varying;
  await make("varying", "varying-square.mp4", "testsrc2=s=108x108:r=30:d=2,hue=h=240");
  const list = joinPath(ROOT, "varying.ffconcat");
  await fsp.writeFile(
    list,
    `ffconcat version 1.0\nfile '${wide.replace(/\\/g, "/")}'\nfile '${media.varying.replace(/\\/g, "/")}'\n`,
  );
  media.varying = joinPath(ROOT, "varying.mp4");
  await ff(["-y", "-f", "concat", "-safe", "0", "-i", list, "-c", "copy", media.varying]);
  // A phone recording: landscape pixels turned a quarter by the file's display matrix, on a 9:16 canvas.
  await make("rotated", "rotated-pixels.mp4", "testsrc2=s=192x108:r=30:d=3,hue=h=120");
  const pixels = media.rotated;
  media.rotated = joinPath(ROOT, "rotated.mp4");
  await ff(["-y", "-display_rotation", "90", "-i", pixels, "-c", "copy", media.rotated]);
  // Its own alpha (a see-through ramp across the picture): the clip keeps today's geq.
  media.alpha = joinPath(ROOT, "alpha.mov");
  await ff([
    "-y",
    "-f",
    "lavfi",
    "-i",
    "testsrc2=s=192x108:r=30:d=3,format=rgba,geq=r='r(X,Y)':g='g(X,Y)':b='b(X,Y)':a='64+X'",
    "-c:v",
    "qtrle",
    "-pix_fmt",
    "argb",
    media.alpha,
  ]);
}, 60_000);
afterAll(async () => {
  await fsp.rm(ROOT, { recursive: true, force: true }).catch(() => undefined);
});

const clip = (
  ref: string,
  from: number,
  to: number,
  sourceIn: number,
  extra: Record<string, unknown> = {},
) => ({
  kind: "video",
  media_ref: ref,
  timeline_in: from,
  timeline_out: to,
  source_in: sourceIn,
  source_out: sourceIn + to - from,
  ...extra,
});

interface Variant {
  name: string;
  /** The incoming clip's own settings. */
  extra?: Record<string, unknown>;
  /** The incoming clip's file, when not the plain 8-bit one. */
  b?: () => string;
  /** The frame the incoming clip starts on (30 unless said). */
  cut?: number;
  /** The incoming clip's first source frame (6 unless said). */
  sourceIn?: number;
  /** The timeline frame where the incoming file first shows a new picture size. ffmpeg rebuilds its graph there, and the window's frames
   *  before it come out as its threads happen to run, in today's way as much as with the masks (CI saw 4 of them change; art-daddy/backlog#1100). */
  rebuildAt?: number;
  /** The canvas (96x54 unless said). */
  canvas?: [number, number];
  /** The clips sit on a second track over a full-length clip (a blend mode needs a picture under it). */
  over?: boolean;
  fps?: number;
  /** False when the clip keeps today's `geq`: an opacity before its alpha stage, or a wipe right whose window stays open. */
  masked?: (kind: TransitionKind) => boolean;
}

const open = new Set(["wipe-r"]);
const VARIANTS: Variant[] = [
  { name: "8-bit" },
  { name: "10-bit", b: () => media.b10 },
  { name: "a turn", extra: { rotate: 12 }, masked: (kind) => !open.has(kind) },
  { name: "a fade", extra: { fade: { in: 5, out: 5 } } },
  { name: "a glow", extra: { glow: 40 }, masked: (kind) => !open.has(kind) },
  {
    name: "a blend mode",
    extra: { blend: "screen" },
    over: true,
    masked: (kind) => !open.has(kind),
  },
  { name: "an opacity", extra: { opacity: 0.72 }, masked: () => false },
  { name: "a start before the transition's", cut: 4 },
  { name: "29.97 fps", fps: 29.97 },
  { name: "bars on every frame (4:3 in 16:9)", b: () => media.b43 },
  {
    name: "a recording that changes size, trimmed past the change",
    b: () => media.varying,
    sourceIn: 36,
  },
  {
    name: "a recording that changes size inside the window",
    b: () => media.varying,
    sourceIn: 27,
    // its square frames start at source frame 30: timeline frame 30 + (30 - 27)
    rebuildAt: 33,
  },
  { name: "a rotated phone recording on a 9:16 canvas", b: () => media.rotated, canvas: [54, 96] },
  { name: "its own alpha", b: () => media.alpha, masked: () => false },
];

interface Shape {
  name: string;
  kind: TransitionKind;
  timeline: () => Timeline;
  /** The incoming clip took the mask. */
  clip: boolean;
  /** The dip's colour layer took the mask. */
  dip: boolean;
  /** Timeline frames [from, to) that two runs of the same text may give differently (Variant.rebuildAt); the comparisons leave them out. */
  unsettled?: readonly [number, number];
}

/** Two clips on a 96x54 canvas, the second coming in over 12 frames, as the variant says. */
function shapeOf(kind: TransitionKind, v: Variant): Shape {
  const fps = v.fps ?? 30;
  const cut = v.cut ?? 30;
  const [width, height] = v.canvas ?? [96, 54];
  return {
    name: `${kind}, ${v.name}`,
    kind,
    clip: v.masked?.(kind) ?? true,
    dip: kind === "dip-to-black" || kind === "dip-to-white",
    // from the window's first frame (half of its 12 frames before the cut) to the rebuild
    ...(v.rebuildAt === undefined ? {} : { unsettled: [cut - 6, v.rebuildAt] as const }),
    timeline: () => {
      // Read when the plan is made: the files are named in beforeAll, after the shapes are.
      const a = fps === 30 ? media : { ...media, a: media.a2997, b: media.b2997 };
      const incoming = clip(v.b?.() ?? a.b, cut, 60, v.sourceIn ?? 6, {
        transition_in: { kind, duration: 12 },
        ...v.extra,
      });
      const clips = [clip(a.a, 0, cut, 0), incoming];
      const tracks = v.over
        ? [
            { id: "v0", kind: "video", z: 0, clips: [clip(a.a, 0, 60, 20)] },
            { id: "v1", kind: "video", z: 1, clips },
          ]
        : [{ id: "v0", kind: "video", z: 0, clips }];
      return {
        units: "frames",
        canvas: { width, height, fps },
        tracks,
      } as unknown as Timeline;
    },
  };
}
const SHAPES: Shape[] = TRANSITION_KINDS.flatMap((kind) => VARIANTS.map((v) => shapeOf(kind, v)));

/** The card's shape, larger: a whip over 30 frames of a 320x180 export. */
const CARD: Shape = {
  name: "a whip at 320x180",
  kind: "whip",
  clip: true,
  dip: false,
  timeline: () =>
    ({
      units: "frames",
      canvas: { width: 320, height: 180, fps: 30 },
      tracks: [
        {
          id: "v0",
          kind: "video",
          z: 0,
          clips: [
            clip(media.wideA, 0, 45, 0),
            clip(media.wideB, 45, 90, 15, { transition_in: { kind: "whip", duration: 30 } }),
          ],
        },
      ],
    }) as unknown as Timeline,
};

const plans = new Map<Shape, Promise<RenderPlan>>();
/** A shape's plan as the export makes it (buildLeanRenderCommand: the lean switches as they stand, ffmpeg's answers, the second build), made once. */
function planOf(shape: Shape): Promise<RenderPlan> {
  if (!plans.has(shape))
    plans.set(
      shape,
      buildLeanRenderCommand({ runner: nodeRunner, signal: undefined }, shape.timeline(), OUT, {}),
    );
  return plans.get(shape)!;
}

const graphs = (plan: RenderPlan): string[] => [
  plan.filterComplex,
  ...plan.assFiles.filter((f) => f.name.endsWith(".ffgraph")).map((f) => f.content),
];
const counted = (
  plan: RenderPlan,
  pattern: RegExp,
  edit: (text: string) => string = (text) => text,
): number => graphs(plan).reduce((n, graph) => n + count(edit(graph), pattern), 0);
/** Each command's framemd5 lines without those whose time (the third field, in frames) falls in the shape's unsettled span. */
const settled = (shape: Shape, frames: string[][]): string[][] =>
  frames.map((lines) =>
    lines.filter((line) => {
      const [from, to] = shape.unsettled ?? [0, 0];
      const pts = Number(line.split(",")[2]);
      return !(pts >= from && pts < to);
    }),
  );

interface Pictures {
  /** Each command's framemd5 lines. */
  frames: string[][];
  /** ffmpeg's own `-benchmark` user plus system time over the commands: the sum over all of its threads, so a busy machine moves it little. */
  cpuS: number;
}

/** Each command's picture just before the encoder: its inputs and graph (read from a file when the command is long, as runRenderPlan stages it),
 *  its first mapped video to framemd5. `edit` changes the graphs' text first. */
async function render(
  plan: RenderPlan,
  tag: string,
  edit: (text: string) => string = (text) => text,
): Promise<Pictures> {
  const dir = joinPath(ROOT, tag);
  await fsp.mkdir(dir, { recursive: true });
  const files = plan.assFiles.map((f) =>
    f.name.endsWith(".ffgraph") ? { ...f, content: edit(f.content) } : f,
  );
  const commands = plan.steps?.length
    ? plan.steps.filter((step) => step.role !== "audio").map((step) => step.args)
    : [plan.args];
  const pictures: Pictures = { frames: [], cpuS: 0 };
  for (const [k, command] of commands.entries()) {
    const staged = graphFromFile(command.map(edit), files);
    for (const f of staged.files) await fsp.writeFile(joinPath(dir, f.name), f.content);
    const args = staged.args;
    const graph = Math.max(args.indexOf("-filter_complex"), args.indexOf("-/filter_complex"));
    const map = args.indexOf("-map", graph);
    expect(graph).toBeGreaterThan(0);
    expect(map).toBeGreaterThan(graph);
    // `-benchmark` reports at the info level; the plan asks for warnings only
    const head = args.slice(0, graph + 2);
    for (const flag of ["-loglevel", "-v"])
      if (head.includes(flag)) head[head.indexOf(flag) + 1] = "info";
    const out = joinPath(dir, `${k}.framemd5`);
    const argv = ["-y", "-benchmark", ...head, "-map", args[map + 1], "-f", "framemd5", out];
    const result = await nodeRunner.run("ffmpeg", argv, undefined, dir);
    expect(result.code, result.stderr.slice(-800)).toBe(0);
    const bench = /bench: utime=([\d.]+)s stime=([\d.]+)s/.exec(result.stderr);
    pictures.cpuS += bench ? Number(bench[1]) + Number(bench[2]) : NaN;
    const text = await fsp.readFile(out, "utf8");
    pictures.frames.push(text.split(/\r?\n/).filter((line) => line && !line.startsWith("#")));
  }
  return pictures;
}

/** #296's first fault put back: each clip mask replaces the picture's alpha (the blend keeps its second input, the mask, on the alpha
 *  plane) instead of taking the smaller of the two, so a see-through bar takes the mask's alpha. */
const masksReplaceAlpha = (text: string): string =>
  text.replace(/(\[xfmask\d+\])blend=c3_mode=darken:/g, "$1blend=c3_mode=normal:c3_opacity=0:");

const renders = new Map<string, Promise<Pictures>>();
const ARMS = { masked: undefined, today: todaysText, early: masksEarly, opaque: masksReplaceAlpha };
/** A shape's pictures with its masks, with them read back into today's `geq`s, with every mask one frame early, or with masks that
 *  replace the alpha; each rendered once. */
function pictures(shape: Shape, arm: keyof typeof ARMS): Promise<Pictures> {
  const tag = `${shape === CARD ? "card" : SHAPES.indexOf(shape)}-${arm}`;
  if (!renders.has(tag))
    renders.set(
      tag,
      planOf(shape).then((plan) => render(plan, tag, ARMS[arm])),
    );
  return renders.get(tag)!;
}

describe("art-daddy/backlog#772 outcome guards: the pictures before the encoder, rendered by the shipped ffmpeg", () => {
  it("a whip costs under half of the processor time today's text costs", async () => {
    // The masks render first, so the first read of the films falls on them.
    const masked = await pictures(CARD, "masked");
    const today = await pictures(CARD, "today");
    const told = `masks ${masked.cpuS.toFixed(3)} s, today ${today.cpuS.toFixed(3)} s`;
    expect(
      Number.isFinite(masked.cpuS + today.cpuS),
      `ffmpeg's own -benchmark line (${told})`,
    ).toBe(true);
    expect(masked.cpuS, told).toBeLessThan(0.5 * today.cpuS);
    expect(masked.frames).toEqual(today.frames);
  }, 180_000);

  it.each(SHAPES.filter((shape) => shape.clip || shape.dip))(
    "$name: the masks give today's pictures, bit for bit, every frame, and they move",
    async (shape) => {
      const masked = await pictures(shape, "masked");
      const today = await pictures(shape, "today");
      const lines = masked.frames.flat();
      expect(lines.length).toBeGreaterThanOrEqual(59);
      // ...and the frames move: the films are in them
      expect(new Set(lines.map((line) => line.split(",").pop())).size).toBeGreaterThan(10);
      // a size change inside the window: its frames before the change are left out (Variant.rebuildAt), and nothing else
      const compared = settled(shape, masked.frames);
      expect(compared.flat().length < lines.length).toBe(shape.unsettled !== undefined);
      expect(compared).toEqual(settled(shape, today.frames));
    },
    180_000,
  );

  // A dip to black is left out: its black covers the outgoing picture wherever the bars are, so the fault shows nothing there.
  it.each(SHAPES.filter((s) => s.unsettled && s.clip && s.kind !== "dip-to-black"))(
    "$name: a mask that replaces the alpha gives other pictures in the frames still compared",
    async (shape) => {
      const plan = await planOf(shape);
      const replaced = /\[xfmask\d+\]blend=c3_mode=normal:c3_opacity=0:enable=/g;
      expect(counted(plan, replaced, masksReplaceAlpha)).toBe(counted(plan, CLIP_MASK));
      const opaque = await pictures(shape, "opaque");
      const today = await pictures(shape, "today");
      expect(settled(shape, opaque.frames)).not.toEqual(settled(shape, today.frames));
    },
    180_000,
  );

  it.each(SHAPES.filter((shape) => shape.name.endsWith("8-bit")))(
    "$name: a mask one frame early gives other pictures, so the comparison can fail",
    async (shape) => {
      const plan = await planOf(shape);
      expect(counted(plan, /,format=(?:gray|yuva420p),geq=lum=/g)).toBe(
        counted(plan, CLIP_MASK) + counted(plan, DIP_MASK),
      );
      expect(counted(plan, /flags=neighbor,setpts=PTS-1\[/g, masksEarly)).toBe(
        counted(plan, CLIP_MASK) + counted(plan, DIP_MASK),
      );
      const moved = await pictures(shape, "early");
      expect(moved.frames).not.toEqual((await pictures(shape, "masked")).frames);
    },
    180_000,
  );
});

describe("art-daddy/backlog#772 route checks: which graph the plan builds (nothing is rendered)", () => {
  it.each(SHAPES)(
    "$name: each mask stands where today's text draws a full-frame geq",
    async (shape) => {
      const plan = await planOf(shape);
      expect(counted(plan, CLIP_MASK)).toBe(shape.clip ? 1 : 0);
      expect(counted(plan, DIP_MASK)).toBe(shape.dip ? 1 : 0);
      if (shape.clip || shape.dip) expect(plan.lean?.ran).toContain("fades");
      // one for one: read back, each mask is a full-frame geq again, and nothing else moves
      expect(counted(plan, FULL_FRAME_GEQ, todaysText)).toBe(
        counted(plan, FULL_FRAME_GEQ) + (shape.clip ? 1 : 0) + (shape.dip ? 1 : 0),
      );
      expect(counted(plan, CLIP_MASK, todaysText) + counted(plan, DIP_MASK, todaysText)).toBe(0);
    },
    60_000,
  );
});
