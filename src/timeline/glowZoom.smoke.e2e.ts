// art-daddy/backlog#739: a video that zooms (fit cover, scale keyframes) under a glow kept today's per-pixel `geq` for its zoom's
// aperture, an expression of the eased zoom evaluated for every pixel of every frame at the picture's pre-scaled size, and its export
// crawled at a fiftieth of real time. The glow's bloom runs before the alpha stage, on the opaque picture, so such a clip now takes the
// exact mask stream any other zoom takes, merged with the bloom's output. Not over grain: its noise grains the alpha plane too, which the
// mask would replace, so a glowing clip with grain keeps the geq.
//
// Each shape below is planned as the export plans it (the lean switches as they stand, ffmpeg's answers, the second build), with the zoom
// switch on and off. Off keeps the geq for every zoom, as every glowing one did before this fix. Two kinds of test, kept apart:
// - OUTCOME GUARDS render. Each command's picture just before the encoder (its inputs and graph, its mapped video to framemd5; never the
//   encoded file, which the encoder's threads change from run to run) goes through the shipped ffmpeg: the switch on gives the switch
//   off's pictures bit for bit, every frame is there and moves, a mask merged one frame early gives other pictures (so the comparison can
//   fail), and the card's shape costs under half the processor time.
// - ROUTE CHECKS read the plans and render nothing: which clips took the mask in place of the geq, where, and why another did not. They
//   catch a silent return to the geq, and prove nothing about pixels.
//   npx vitest run --config vitest.smoke.config.ts src/timeline/glowZoom.smoke.e2e.ts
import { promises as fsp } from "node:fs";
import os from "node:os";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { ff, nodeRunner } from "../tools/__e2e";
import { joinPath } from "../tools/store";
import type { ExportOptions } from "./exportOptions";
import {
  readLeanFlags,
  type LeanMaskBudget,
  type LeanOptions,
  type LeanProbed,
} from "./leanOptions";
import { probeLean } from "./leanProbe";
import { LEAN_MAX_MASK_CHARS } from "./leanZoom";
import type { Timeline } from "./model";
import {
  buildLeanRenderCommand,
  buildRenderCommand,
  graphFromFile,
  opaqueSources,
  type RenderPlan,
} from "./render";

const ROOT = joinPath(os.tmpdir(), `artdaddy-glow-zoom-${Date.now()}`);
const OUT = joinPath(ROOT, "out.mp4");
const CENTRE = { x: 0.5, y: 0.5 };
const media = { film30: "", port30: "", still: "", land25: "", land30: "" };

beforeAll(async () => {
  await fsp.mkdir(ROOT, { recursive: true });
  // testsrc2: highlights for the bloom to catch (its white areas pass the threshold), and a picture that moves.
  const make = async (name: keyof typeof media, file: string, source: string, extra: string[]) => {
    media[name] = joinPath(ROOT, file);
    await ff(["-y", "-f", "lavfi", "-i", source, ...extra, media[name]]);
  };
  const video = ["-pix_fmt", "yuv420p"];
  await make("film30", "film30.mp4", "testsrc2=s=320x180:r=30:d=1", video);
  await make("port30", "port30.mp4", "testsrc2=s=180x320:r=30:d=2", video);
  await make("still", "still.jpg", "testsrc2=s=480x360:d=1", ["-frames:v", "1"]);
  await make("land25", "land25.mp4", "testsrc2=s=320x180:r=25:d=3", video);
  await make("land30", "land30.mp4", "testsrc2=s=320x180:r=30:d=3", video);
}, 60_000);
afterAll(async () => {
  await fsp.rm(ROOT, { recursive: true, force: true }).catch(() => undefined);
});

/** The export's plan as buildLeanRenderCommand makes it for prepareRender (the lean switches as they stand, all on by their compiled
 *  default; ffmpeg's answers to the builder's questions; the second build), with the zoom switch on or off. The mask budget is the
 *  builder's own, not an export option, so the budget shape hands its second build here one that earlier masks have spent. */
async function exportPlan(
  t: Timeline,
  zoom: boolean,
  options: ExportOptions = {},
  budget?: LeanMaskBudget,
): Promise<RenderPlan> {
  const flags = { ...readLeanFlags(), zoom };
  const asked: LeanOptions = { ...flags, requests: [], spanAsks: [] };
  const first = buildRenderCommand(t, OUT, { ...options, lean: asked });
  const requests = asked.requests ?? [];
  const asks = asked.spanAsks ?? [];
  if (requests.length === 0 && asks.length === 0) return first;
  const probed = requests.length
    ? await probeLean(nodeRunner, requests, undefined)
    : new Map<string, LeanProbed>();
  const opaque = asks.length
    ? await opaqueSources(nodeRunner, asks, undefined)
    : new Map<string, boolean>();
  if (probed.size === 0 && opaque.size === 0) return first;
  return buildRenderCommand(t, OUT, {
    ...options,
    lean: {
      ...flags,
      ...(probed.size ? { probed } : {}),
      ...(opaque.size ? { opaque } : {}),
      ...(budget ? { budget } : {}),
    },
  });
}

const graphs = (plan: RenderPlan): string[] => [
  plan.filterComplex,
  ...plan.assFiles.filter((f) => f.name.endsWith(".ffgraph")).map((f) => f.content),
];
const count = (plan: RenderPlan, pattern: RegExp): number =>
  graphs(plan).reduce((n, graph) => n + (graph.match(pattern)?.length ?? 0), 0);
/** A clip that took the mask: its picture merged with its mask stream. */
const MASK = /\[leanpic\d+\]\[leanmask\d+\]alphamerge/g;
/** Where a mask stream starts in project time. */
const MASK_START = /setpts=PTS\+\d+\[leanmask\d+\]/g;
/** A clip that kept today's per-pixel aperture. */
const APERTURE = /gte\(X,\(W-/g;
/** A glow's bloom. */
const BLOOM = /blend=c0_mode=screen/g;
/** The bloom's output is the picture its mask merges with. */
const AFTER_BLOOM = /\[g\d+o\]format=yuva420p\[leanpic\d+\]/g;
/** Every mask stream one frame early (picture frame k merged with mask frame k + 1): the fault a mask paired or cut at the wrong frame would make. */
const early = (text: string): string =>
  text.replace(/setpts=PTS\+(\d+)\[leanmask(\d+)\]/g, "setpts=PTS+$1-1[leanmask$2]");

interface Shape {
  name: string;
  timeline: () => Timeline;
  options?: ExportOptions;
  /** Each command's frames: a segmented export draws each segment with a command of its own. */
  frames: number[];
  /** The masks the switch on draws, over all commands (a clip across a segment cut is drawn on both sides). */
  masks: number;
  /** Planned for an export whose earlier masks left room for this shape's first mask and not for its second. */
  budget?: true;
  /** What else this shape's route must show. */
  route?: (on: RenderPlan, off: RenderPlan) => void;
}

const track = (clips: object[]) => [{ id: "v", kind: "video", z: 0, clips }];
const inFrames = (width: number, height: number, fps: number, clips: object[]): Timeline =>
  ({
    units: "frames",
    canvas: { width, height, fps },
    tracks: track(clips),
  }) as unknown as Timeline;
/** A zoom whose width and height move the opposite way (a to b, and b to a): the box's shape, and with it the cover aperture, changes on
 *  every frame, so a mask merged at the wrong frame changes the picture. */
const stretch = (a: number, b: number, n: number, ease?: string) => ({
  scale_x: [
    { t: 0, v: a, ...(ease ? { ease } : {}) },
    { t: n, v: b },
  ],
  scale_y: [
    { t: 0, v: b, ...(ease ? { ease } : {}) },
    { t: n, v: a },
  ],
});
const clip24 = (id: string, at: number, from: number, a: number, b: number) => ({
  id,
  kind: "video",
  media_ref: media.land30,
  source_in: from,
  source_out: from + 24,
  timeline_in: at,
  timeline_out: at + 24,
  fit: "cover",
  transform: { position: CENTRE, ...stretch(a, b, 24, "ease-in-out") },
});
const zoom25 = (id: string, at: number) => ({
  id,
  kind: "video",
  media_ref: media.land25,
  source_in: at,
  source_out: at + 25,
  timeline_in: at,
  timeline_out: at + 25,
  fit: "cover",
  transform: { position: CENTRE, ...stretch(1, 1.1, 25, "ease-in-out") },
});

/** The shape of the film the card was found on: a portrait project, a cover clip that eases in by 5%, a glow and a vignette from the
 *  effects list. */
const CARD: Shape = {
  name: "the card: a portrait video at 30 fps easing in by 5% under an effects glow and a vignette",
  timeline: () =>
    ({
      canvas: { width: 108, height: 192, fps: 30 },
      tracks: track([
        {
          id: "c",
          kind: "video",
          media_ref: media.film30,
          source_in: 0,
          source_out: 1,
          timeline_in: 0,
          timeline_out: 1,
          fit: "cover",
          transform: {
            position: CENTRE,
            scale: [
              { t: 0, v: 1, ease: "ease-in-out" },
              { t: 1, v: 1.05 },
            ],
          },
          effects: [
            { type: "glow", params: { intensity: 14, opacity: 0.18 } },
            { type: "vignette", params: { vignette: 0.12 } },
          ],
        },
      ]),
    }) as unknown as Timeline,
  frames: [30],
  masks: 1,
  route: (on) => expect(on.lean?.ran).toEqual(["zoom"]),
};

const SHAPES: Shape[] = [
  CARD,
  {
    name: "a legacy glow with an animated turn, an opacity ramp and fades (portrait, 30 fps)",
    timeline: () =>
      inFrames(72, 128, 30, [
        {
          id: "p",
          kind: "video",
          media_ref: media.port30,
          source_in: 6,
          source_out: 51,
          timeline_in: 0,
          timeline_out: 45,
          fit: "cover",
          transform: { position: CENTRE, ...stretch(1, 1.12, 45, "ease-in-out") },
          glow: { amount: 45, opacity: 0.4 },
          rotate: [
            { t: 0, v: -4 },
            { t: 45, v: 6 },
          ],
          opacity: [
            { t: 0, v: 0.35 },
            { t: 18, v: 1 },
            { t: 45, v: 0.7 },
          ],
          fade: { in: 8, out: 10 },
        },
      ]),
    frames: [45],
    masks: 1,
  },
  {
    name: "a held still: a turned image zooming out under an effects glow and a vignette (square, 24 fps)",
    timeline: () =>
      inFrames(96, 96, 24, [
        {
          id: "i",
          kind: "image",
          media_ref: media.still,
          timeline_in: 0,
          timeline_out: 36,
          fit: "cover",
          transform: { position: CENTRE, ...stretch(1.15, 1, 36, "ease-out") },
          rotate: 3,
          effects: [
            { type: "glow", params: { intensity: 30, opacity: 0.3 } },
            { type: "vignette", params: { vignette: 0.2 } },
          ],
        },
      ]),
    frames: [36],
    masks: 1,
    route: (on) => expect(on.lean?.ran).toContain("stills"),
  },
  {
    name: "landscape at 25 fps: a numeric glow over a grade and a pan, then an {amount} glow crossfading in",
    timeline: () =>
      inFrames(96, 54, 25, [
        {
          id: "a",
          kind: "video",
          media_ref: media.land25,
          source_in: 0,
          source_out: 30,
          timeline_in: 0,
          timeline_out: 30,
          fit: "cover",
          transform: {
            position: {
              x: [
                { t: 0, v: 0.46 },
                { t: 30, v: 0.54 },
              ],
              y: 0.5,
            },
            ...stretch(1, 1.1, 30),
          },
          glow: 40,
          color: { exposure: 0.15, contrast: 1.1, saturation: 1.2 },
        },
        {
          id: "b",
          kind: "video",
          media_ref: media.land25,
          source_in: 30,
          source_out: 60,
          timeline_in: 30,
          timeline_out: 60,
          fit: "cover",
          transform: { position: CENTRE, ...stretch(1.12, 1, 30, "ease-in-out") },
          glow: { amount: 25 },
          transition_in: { kind: "crossfade", duration: 12 },
        },
      ]),
    frames: [60],
    masks: 2,
  },
  {
    name: "transitions at 30 fps: a wipe into a screen-blended glow, a dip to white into an opacity ramp, a whip into a turned glow",
    timeline: () =>
      inFrames(96, 54, 30, [
        { ...clip24("a", 0, 10, 1, 1.1), glow: 30 },
        {
          ...clip24("b", 24, 34, 1.1, 1),
          effects: [{ type: "glow", params: { intensity: 35, opacity: 0.3 } }],
          blend: "screen",
          transition_in: { kind: "wipe-r", duration: 10 },
        },
        {
          ...clip24("c", 48, 10, 1, 1.08),
          glow: { amount: 50, opacity: 0.5 },
          opacity: [
            { t: 0, v: 1 },
            { t: 24, v: 0.6 },
          ],
          transition_in: { kind: "dip-to-white", duration: 10 },
        },
        {
          ...clip24("d", 72, 40, 1.15, 1),
          glow: 35,
          rotate: -5,
          transition_in: { kind: "whip", duration: 10 },
        },
      ]),
    frames: [96],
    masks: 4,
  },
  {
    // grain's noise grains the alpha plane too, which a mask would replace (the picture would change wherever the clip shows), so that clip
    // keeps today's geq
    name: "a glowing zoom over grain keeps the geq, beside a glowing zoom that takes the mask (landscape, 30 fps)",
    timeline: () =>
      inFrames(96, 54, 30, [
        {
          ...clip24("a", 0, 10, 1, 1.1),
          glow: 30,
          effects: [{ type: "grain", params: { grain: 10 } }],
        },
        {
          ...clip24("b", 24, 34, 1.1, 1),
          effects: [{ type: "glow", params: { intensity: 35, opacity: 0.3 } }],
        },
      ]),
    frames: [48],
    masks: 1,
    route: (on) => {
      expect(on.lean?.kept).toContain("not_proven");
      expect(on.filterComplex).not.toContain("[leanpic0]");
      expect(on.filterComplex).toContain("[leanpic1][leanmask1]alphamerge");
      expect(count(on, APERTURE)).toBe(1);
    },
  },
  {
    // More sources than one command takes (32), so Automatic streams it, and 80 s, over one part, so the engine halves it at frame 240
    // (clip 20's start, inside its wipe): each half is a segment of its own, drawn by a command of its own (exportSegments.ts).
    name: "a segmented export (Automatic, Fast, the AMD chip) cut inside a wipe between two glowing zooms (6 fps)",
    timeline: () =>
      inFrames(
        96,
        54,
        6,
        Array.from({ length: 40 }, (_, k) => {
          const from = k === 19 ? 2 : k === 20 ? 4 : (k * 5) % 7;
          return {
            id: `s${k}`,
            kind: "video",
            media_ref: media.land25,
            source_in: from,
            source_out: from + 12,
            timeline_in: k * 12,
            timeline_out: k * 12 + 12,
            ...(k === 19
              ? {
                  fit: "cover",
                  transform: { position: CENTRE, ...stretch(1, 1.1, 12, "ease-in-out") },
                  effects: [{ type: "glow", params: { intensity: 30, opacity: 0.3 } }],
                }
              : {}),
            ...(k === 20
              ? {
                  fit: "cover",
                  transform: { position: CENTRE, ...stretch(1.12, 1, 12) },
                  glow: { amount: 35 },
                  transition_in: { kind: "wipe-r", duration: 4 },
                }
              : {}),
          };
        }),
      ),
    options: { engine: "auto", mode: "fast", chip: "amd" },
    frames: [240, 240],
    masks: 4,
    route: (on, off) => {
      for (const plan of [on, off]) {
        expect(plan.segments).toEqual({ count: 2, frames: [240, 240] });
        expect(plan.steps?.filter((step) => step.role === "segment")).toHaveLength(2);
      }
    },
  },
  {
    name: "the mask budget: a glowing zoom takes the last of it, so the zoom-only clip after it keeps the geq",
    timeline: () =>
      inFrames(96, 54, 25, [
        { ...zoom25("g", 0), effects: [{ type: "glow", params: { intensity: 25 } }] },
        zoom25("z", 25),
      ]),
    frames: [50],
    masks: 1,
    budget: true,
    route: (on) => {
      expect(on.lean?.kept).toContain("over_budget");
      expect(on.filterComplex).toContain("[leanpic0][leanmask0]alphamerge");
      expect(on.filterComplex).not.toContain("[leanpic1]");
      expect(count(on, APERTURE)).toBe(1);
    },
  },
];

const plans = new Map<Shape, Promise<{ on: RenderPlan; off: RenderPlan }>>();
/** A shape's plans with the zoom switch on and off, made once. */
function plansOf(shape: Shape): Promise<{ on: RenderPlan; off: RenderPlan }> {
  if (!plans.has(shape))
    plans.set(
      shape,
      (async () => {
        const t = shape.timeline();
        let budget: (() => LeanMaskBudget) | undefined;
        if (shape.budget) {
          // What all of the shape's masks take from a fresh budget; an export with one character less than that left fits the first only.
          const fresh = { chars: 0, boxes: 0 };
          await exportPlan(t, true, shape.options, fresh);
          budget = () => ({ chars: LEAN_MAX_MASK_CHARS - fresh.chars + 1, boxes: 0 });
        }
        return {
          on: await exportPlan(t, true, shape.options, budget?.()),
          off: await exportPlan(t, false, shape.options, budget?.()),
        };
      })(),
    );
  return plans.get(shape)!;
}

interface Pictures {
  /** Each command's framemd5 lines. */
  frames: string[][];
  /** ffmpeg's own `-benchmark` user plus system time over the commands: the sum over all of its threads, so a busy machine moves it little. */
  cpuS: number;
}

/** Each command's picture just before the encoder: its inputs and graph (read from a file when the command is long, as runRenderPlan
 *  stages it), its first mapped video to framemd5. `edit` changes the graphs' text first. */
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

const renders = new Map<string, Promise<Pictures>>();
/** A shape's pictures with the switch on or off, or on with every mask merged one frame early; each rendered once. */
function pictures(shape: Shape, arm: "on" | "off" | "early"): Promise<Pictures> {
  const tag = `${SHAPES.indexOf(shape)}-${arm}`;
  if (!renders.has(tag))
    renders.set(
      tag,
      plansOf(shape).then((p) =>
        arm === "off" ? render(p.off, tag) : render(p.on, tag, arm === "early" ? early : undefined),
      ),
    );
  return renders.get(tag)!;
}

describe("art-daddy/backlog#739 outcome guards: the pictures before the encoder, rendered by the shipped ffmpeg", () => {
  it("the card's shape costs under half of the processor time it costs with the switch off", async () => {
    // The switch on renders first, so the first read of the film falls on it.
    const on = await pictures(CARD, "on");
    const off = await pictures(CARD, "off");
    const told = `switch on ${on.cpuS.toFixed(3)} s, off ${off.cpuS.toFixed(3)} s`;
    expect(Number.isFinite(on.cpuS + off.cpuS), `ffmpeg's own -benchmark line (${told})`).toBe(
      true,
    );
    expect(on.cpuS, told).toBeLessThan(0.5 * off.cpuS);
  }, 180_000);

  it.each(SHAPES)(
    "$name: the switch on gives the pictures the switch off gives, bit for bit, every frame, and they move",
    async (shape) => {
      const on = await pictures(shape, "on");
      const off = await pictures(shape, "off");
      expect(on.frames).toHaveLength(shape.frames.length);
      on.frames.forEach((lines, k) => {
        expect(lines.length, `command ${k}`).toBeGreaterThanOrEqual(shape.frames[k] - 1);
        // ...and the frames move: the film is in them
        const distinct = new Set(lines.map((line) => line.split(",").pop()));
        expect(distinct.size, `command ${k}`).toBeGreaterThan(10);
      });
      expect(on.frames).toEqual(off.frames);
    },
    180_000,
  );

  it.each(SHAPES)(
    "$name: a mask merged one frame early gives other pictures, so the comparison can fail",
    async (shape) => {
      const { on: plan } = await plansOf(shape);
      // the fault moves every mask stream the switch on draws
      expect(count(plan, MASK)).toBeGreaterThan(0);
      expect(count(plan, MASK_START)).toBe(count(plan, MASK));
      const moved = await pictures(shape, "early");
      expect(moved.frames).not.toEqual((await pictures(shape, "on")).frames);
    },
    180_000,
  );
});

describe("art-daddy/backlog#739 route checks: which graph the plan builds (nothing is rendered)", () => {
  it.each(SHAPES.filter((shape) => !shape.budget))(
    "$name: the plan tested here is the export's own (buildLeanRenderCommand)",
    async (shape) => {
      const own = await buildLeanRenderCommand(
        { runner: nodeRunner, signal: undefined },
        shape.timeline(),
        OUT,
        shape.options ?? {},
      );
      const { on } = await plansOf(shape);
      expect(on.args).toEqual(own.args);
      expect(on.assFiles).toEqual(own.assFiles);
      expect(on.steps?.map((step) => step.args)).toEqual(own.steps?.map((step) => step.args));
      expect(on.lean).toEqual(own.lean);
    },
    60_000,
  );

  it.each(SHAPES)(
    "$name: the glowing zooms take the mask in place of the geq, merged after the bloom",
    async (shape) => {
      const { on, off } = await plansOf(shape);
      expect(on.lean?.ran).toContain("zoom");
      expect(count(on, MASK)).toBe(shape.masks);
      expect(count(off, MASK)).toBe(0);
      // one for one: each mask stands where the switch off draws the geq, and the blooms are the same
      expect(count(on, MASK) + count(on, APERTURE)).toBe(count(off, APERTURE));
      expect(count(on, BLOOM)).toBeGreaterThan(0);
      expect(count(on, BLOOM)).toBe(count(off, BLOOM));
      expect(count(on, AFTER_BLOOM)).toBe(shape.masks);
      shape.route?.(on, off);
    },
    60_000,
  );
});
