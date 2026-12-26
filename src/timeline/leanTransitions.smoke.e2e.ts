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
//   frame is there at its time and they move, a mask one frame early gives other pictures (so the comparison can fail), and a whip costs under
//   half of today's processor time. A recording that changes size inside the window makes ffmpeg build its graph a second time. When the change
//   is later than the clip's second frame the film varies from run to run: a masked run must then equal one of today's (`meeting`) and have at
//   least 59 frames. When it is on the second frame there is one right film: each frame of those films is also held against the one picture it
//   must show, with the masks and in today's way, and one wrong picture, one lost frame and a mask that replaces the alpha (#296's first fault)
//   are each shown to fail that. What ffmpeg does at such a change in today's way too is art-daddy/backlog#1100: with the change on the second
//   frame the film runs a frame longer, which `faults` writes down as it is, and a later change can leave ffmpeg waiting for ever. An export now
//   keeps its first graph for the common clip shapes (the #1100 tests at the end); these plans carry no facts from the export's load, so ffmpeg
//   still rebuilds it here, as it does for the other shapes.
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
import { noteDecodedFrames } from "./decodedFrames";
import type { ExportOptions } from "./exportOptions";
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
  turnsSquare: "",
  square: "",
  still: "",
  tall: "",
  resizing: "",
  flipped: "",
  allWide: "",
  allTall: "",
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
    encode = ["-g", "15"],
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
      ...encode,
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
  const square = media.varying;
  // Two files stream-copied into one, as a capture or a joined recording is.
  const joined = async (file: string, first: string, second: string): Promise<string> => {
    const list = joinPath(ROOT, `${file}.ffconcat`);
    await fsp.writeFile(
      list,
      `ffconcat version 1.0\nfile '${first.replace(/\\/g, "/")}'\nfile '${second.replace(/\\/g, "/")}'\n`,
    );
    const out = joinPath(ROOT, file);
    await ff(["-y", "-f", "concat", "-safe", "0", "-i", list, "-c", "copy", out]);
    return out;
  };
  media.varying = await joined("varying.mp4", wide, square);
  // The same change after three seconds, for the case that has one right film. Kept without loss (-qp 0), so a square picture is the same here
  // and in `square`, the recording had it been square from its start (its first picture stands for those three seconds). The one key frame in
  // them makes ffmpeg read all 90 wide frames before the first square one, which so comes long after the outgoing clip's first frame: were it
  // there before, ffmpeg would build its graph for square frames only.
  const exact = (name: keyof typeof media, file: string, source: string) =>
    make(name, file, source, "yuv420p", ["-qp", "0", "-g", "90"]);
  await exact(
    "still",
    "still.mp4",
    "testsrc2=s=192x108:r=30,trim=end_frame=1,tpad=stop_mode=clone:stop_duration=3",
  );
  await exact(
    "square",
    "square.mp4",
    "testsrc2=s=108x108:r=30:d=2,hue=h=240,tpad=start_mode=clone:start_duration=3",
  );
  await exact("turnsSquare", "turns-square-wide.mp4", "testsrc2=s=192x108:r=30:d=3,hue=h=120");
  const wide90 = media.turnsSquare;
  await exact("turnsSquare", "turns-square-end.mp4", "testsrc2=s=108x108:r=30:d=2,hue=h=240");
  media.turnsSquare = await joined("turns-square.mp4", wide90, media.turnsSquare);
  // art-daddy/backlog#1100: a recording whose size changes in both directions (landscape for a second, then portrait, as a phone
  // turned during a call), and the two one-size recordings made of the same pieces.
  await make("tall", "tall.mp4", "testsrc2=s=108x192:r=30:d=2,hue=h=240");
  media.resizing = await joined("resizing.mp4", wide, media.tall);
  // The same recording, its picture flipped by a display orientation message in the H.264 frames (nothing on the stream).
  const flip = async (file: string, out: string): Promise<string> => {
    const to = joinPath(ROOT, out);
    await ff([
      "-y",
      "-i",
      file,
      "-c",
      "copy",
      "-bsf:v",
      "h264_metadata=display_orientation=insert:flip=vertical",
      to,
    ]);
    return to;
  };
  media.flipped = await joined(
    "flipped.mp4",
    await flip(wide, "flipped-wide.mp4"),
    await flip(media.tall, "flipped-tall.mp4"),
  );
  await make("allWide", "wide2.mp4", "testsrc2=s=192x108:r=30:d=2,hue=h=240");
  media.allWide = await joined("all-wide.mp4", wide, media.allWide);
  await make("allTall", "tall1.mp4", "testsrc2=s=108x192:r=30:d=1,hue=h=120");
  media.allTall = await joined("all-tall.mp4", media.allTall, media.tall);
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
  /** The outgoing clip's file, when not the plain 8-bit one. */
  a?: () => string;
  /** The incoming clip's file, when not the plain 8-bit one. */
  b?: () => string;
  /** The frame the incoming clip starts on (30 unless said). */
  cut?: number;
  /** The incoming clip's first source frame (6 unless said). */
  sourceIn?: number;
  /** The incoming recording's picture size changes on the second frame the clip shows (see `faults`). */
  resized?: boolean;
  /** How many frames the film has (the timeline's 60 unless said). */
  frames?: number;
  /** The canvas (96x54 unless said). */
  canvas?: [number, number];
  /** The clips sit on a second track over a full-length clip (a blend mode needs a picture under it). */
  over?: boolean;
  fps?: number;
  /** False when the clip keeps today's `geq`: an opacity before its alpha stage, or a wipe right whose window stays open. */
  masked?: (kind: TransitionKind) => boolean;
  /** The recording changes size inside the window, so ffmpeg rebuilds its graph there and a run's pictures vary (`meeting`). */
  reinits?: boolean;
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
  // The renderer counts whole frames a second, 29 at 29.97: 59 of them start in the timeline's 2.002 s.
  { name: "29.97 fps", fps: 29.97, frames: 59 },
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
    reinits: true,
  },
  {
    name: "resized on 2nd frame",
    // A still picture: ffmpeg's second graph starts the outgoing clip over from whichever frame that clip had got to.
    a: () => media.still,
    b: () => media.turnsSquare,
    // Source frame 90, the first square one, is the second frame the clip shows. ffmpeg gives out no frame of the window before it has read
    // that one, so its second graph draws the whole window. Were the change later, its threads would decide how much of the window the first
    // graph still draws, and it could wait for ever for more of the outgoing clip (art-daddy/backlog#1100).
    sourceIn: 89,
    resized: true,
    frames: 61,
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
  reinits: boolean;
  /** As in Variant. */
  resized?: boolean;
  frames?: number;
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
    reinits: v.reinits === true,
    resized: v.resized,
    frames: v.frames,
    timeline: () => {
      // Read when the plan is made: the files are named in beforeAll, after the shapes are.
      const a = fps === 30 ? media : { ...media, a: media.a2997, b: media.b2997 };
      const incoming = clip(v.b?.() ?? a.b, cut, 60, v.sourceIn ?? 6, {
        transition_in: { kind, duration: 12 },
        ...v.extra,
      });
      const clips = [clip(v.a?.() ?? a.a, 0, cut, 0), incoming];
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
  reinits: false,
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

/** How often a plan is asked for. The export gives ffmpeg 10 s for its answer about a clip, and on a full PC a plan and its two films, 1 to 3 s
 *  otherwise, have taken up to 63 s. */
const ROUNDS = 6;
/** A shape's plan as the export makes it (buildLeanRenderCommand: the lean switches as they stand, ffmpeg's answers, the second build). When an
 *  answer does not come in time the export draws that clip in today's way, as it should, but the plan then says nothing about the masks: it is
 *  asked for again. A plan that had its answers is taken as it is, with its mask or without. */
async function askedFor(shape: Shape): Promise<RenderPlan> {
  for (let round = 0; round < ROUNDS; round++) {
    let unanswered = 0;
    const runner: typeof nodeRunner = {
      run: async (...args) => {
        unanswered++;
        const result = await nodeRunner.run(...args);
        if (result.code === 0) unanswered--;
        return result;
      },
    };
    const plan = await buildLeanRenderCommand(
      { runner, signal: undefined },
      shape.timeline(),
      OUT,
      {},
    );
    if (unanswered === 0) return plan;
  }
  throw new Error(`ffmpeg gave no answer in the export's time, ${ROUNDS} times in a row`);
}

const plans = new Map<Shape, Promise<RenderPlan>>();
/** A shape's plan, made once. */
function planOf(shape: Shape): Promise<RenderPlan> {
  if (!plans.has(shape)) plans.set(shape, askedFor(shape));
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

interface Pictures {
  /** Each command's framemd5 lines. */
  frames: string[][];
  /** ffmpeg's own `-benchmark` user plus system time over the commands: the sum over all of its threads, so a busy machine moves it little. */
  cpuS: number;
}
/** A film's frames as they came: each one's time (framemd5's third field, in frames) and picture (its last, a hash). */
const framesOf = (film: Pictures): { at: number; picture: string }[] =>
  film.frames.flat().map((line) => {
    const fields = line.split(",");
    return { at: Number(fields[2]), picture: fields[5].trim() };
  });

/** Each command's picture just before the encoder: its inputs and graph (read from a file when the command is long, as runRenderPlan stages it),
 *  its first mapped video to framemd5. `edit` changes the graphs' text first; `signal` kills a command that hangs (else each is ended after
 *  90 s). */
async function render(
  plan: RenderPlan,
  tag: string,
  edit: (text: string) => string = (text) => text,
  signal?: AbortSignal,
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
    // One that waits for ever (art-daddy/backlog#1100) is ended, so that it fails here and does not outlive the test.
    const result = await nodeRunner.run("ffmpeg", argv, signal ?? AbortSignal.timeout(90_000), dir);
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
/** Today's text over the recording as it is when square from its start (see `faults`). */
const squareAllAlong = (text: string): string =>
  text === media.turnsSquare ? media.square : todaysText(text);
/** One wrong picture: the clip mask is turned round on the third frame of the window, frame 27 of a film that `faults` reads. */
const oneTurned = (text: string): string =>
  text.replace(/geq=lum=0:a='255\*([^']+)'/, "geq=lum=0:a='if(eq(N,2),255-255*$1,255*$1)'");
/** One frame lost: that same frame is taken out where the film's frames are numbered, and the later ones keep their times. */
const oneLost = (text: string): string =>
  text.replace("setpts=N,", "setpts='N+gte(N,27)',select='not(eq(n,26))',");

const renders = new Map<string, Promise<Pictures>>();
const ARMS = {
  masked: undefined,
  today: todaysText,
  early: masksEarly,
  opaque: masksReplaceAlpha,
  square: squareAllAlong,
  turned: oneTurned,
  lost: oneLost,
};
/** A shape's pictures with its masks as they are, or with the text changed as the arm says; each rendered once. */
function pictures(shape: Shape, arm: keyof typeof ARMS): Promise<Pictures> {
  const tag = `${shape === CARD ? "card" : SHAPES.indexOf(shape)}-${arm}`;
  if (!renders.has(tag))
    renders.set(
      tag,
      planOf(shape).then((plan) => render(plan, tag, ARMS[arm])),
    );
  return renders.get(tag)!;
}

/** When ffmpeg rebuilds its graph for a new frame size, which frames the old graph still held depends on thread timing, so each arm, today's
 *  `geq` too, gives one of several pictures from run to run (art-daddy/backlog#1080, Linux). Renders both again until a masked run's pictures
 *  are one of today's runs', and returns that pair, or else the first pair: what the mask drew otherwise never meets. */
async function meeting(shape: Shape): Promise<readonly [masked: Pictures, today: Pictures]> {
  const masked = [await pictures(shape, "masked")];
  const today = [await pictures(shape, "today")];
  const pair = () => {
    for (const m of masked)
      for (const t of today)
        if (JSON.stringify(m.frames) === JSON.stringify(t.frames)) return [m, t] as const;
    return null;
  };
  const plan = await planOf(shape);
  for (let again = 1; again <= 8 && !pair(); again++) {
    masked.push(await render(plan, `${SHAPES.indexOf(shape)}-masked-${again}`));
    today.push(await render(plan, `${SHAPES.indexOf(shape)}-today-${again}`, todaysText));
  }
  return pair() ?? [masked[0], today[0]];
}

const RESIZED = SHAPES.filter((shape) => shape.resized);
/** What is wrong with a film of a recording that changes size inside the window, frame by frame; empty when each frame has the one picture it
 *  must have. ffmpeg builds its second graph for square frames only and fills the time before the clip with the first of them, so those
 *  pictures are the ones of a film whose recording is square from its start. The second graph also starts its time again, so they come a frame
 *  late, the film is a frame longer than the timeline, and the wide picture due before the change never shows. None of that is right, but
 *  today's text gives the same (art-daddy/backlog#1100). Once the rebuild is repaired for plans like these too this fails: ask then for the
 *  timeline's 60 frames, each at its own time, with the wide picture up to the change. */
async function faults(shape: Shape, arm: keyof typeof ARMS): Promise<string[]> {
  const square = framesOf(await pictures(shape, "square")).map((frame) => frame.picture);
  const right = [square[0], ...square];
  const film = framesOf(await pictures(shape, arm));
  return [
    ...right.flatMap((picture, at) => {
      const shown = film.find((frame) => frame.at === at);
      if (shown?.picture === picture) return [];
      return `frame ${at}: ${shown ? "another picture" : "missing"}`;
    }),
    ...film
      .filter((frame, k) => frame.at >= right.length || frame.at === film[k - 1]?.at)
      .map((frame) => `frame ${frame.at}: one too many`),
  ];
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
      const [masked, today] = shape.reinits
        ? await meeting(shape)
        : [await pictures(shape, "masked"), await pictures(shape, "today")];
      const film = framesOf(masked);
      // What a `reinits` film holds varies from run to run (`meeting`), so only the number of its frames is asked for.
      if (shape.reinits) expect(film.length).toBeGreaterThanOrEqual(59);
      else expect(film.map((frame) => frame.at)).toEqual([...Array(shape.frames ?? 60).keys()]);
      // ...and the frames move: the films are in them
      expect(new Set(film.map((frame) => frame.picture)).size).toBeGreaterThan(10);
      expect(masked.frames).toEqual(today.frames);
    },
    180_000,
  );

  it.each(RESIZED)(
    "$name: every frame has the one picture it must have, with the masks and in today's way",
    async (shape) => {
      expect(await faults(shape, "masked")).toEqual([]);
      expect(await faults(shape, "today")).toEqual([]);
    },
    180_000,
  );

  it.each(RESIZED)(
    "$name: one wrong picture and one lost frame are each found, at frame 27",
    async (shape) => {
      expect(await faults(shape, "turned")).toEqual(["frame 27: another picture"]);
      expect(await faults(shape, "lost")).toEqual(["frame 27: missing"]);
    },
    180_000,
  );

  // A dip to black is left out: its black covers the outgoing picture wherever the bars are, so the fault shows nothing there.
  it.each(RESIZED.filter((shape) => shape.kind !== "dip-to-black"))(
    "$name: a mask that replaces the alpha gives other pictures",
    async (shape) => {
      const plan = await planOf(shape);
      const replaced = /\[xfmask\d+\]blend=c3_mode=normal:c3_opacity=0:enable=/g;
      expect(counted(plan, replaced, masksReplaceAlpha)).toBe(counted(plan, CLIP_MASK));
      expect(await faults(shape, "opaque")).not.toEqual([]);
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
    // More than a plan's six rounds take, so one that never had its answers fails with that reason.
    90_000,
  );
});

// art-daddy/backlog#1100: a recording whose picture size changes partway made ffmpeg rebuild the export's whole graph at the change. The rebuild
// could wait for ever on an earlier clip that had ended, and the pictures after it came out wrong. The export now keeps its first graph
// (render.ts `takesNewSizes`). It reads each source as the export's load does (decodedFrames.ts), so these plans are the app's.
describe("art-daddy/backlog#1100: a recording whose picture size changes partway", () => {
  /** Two clips on the 96x54 canvas, the second from `b`, as the load leaves them; `change` is the output frame that shows its 30th source frame. */
  const SHAPES_1100 = [
    { name: "inside a transition", sourceIn: 27, change: 33, kind: "crossfade" },
    { name: "mid-clip, after an earlier clip", sourceIn: 6, change: 54, kind: null },
  ];
  const timelineOf = (b: string, shape: (typeof SHAPES_1100)[number]): Timeline =>
    ({
      units: "frames",
      canvas: { width: 96, height: 54, fps: 30 },
      tracks: [
        {
          id: "v0",
          kind: "video",
          z: 0,
          clips: [
            clip(media.a, 0, 30, 0),
            clip(b, 30, 90, shape.sourceIn, {
              ...(shape.kind ? { transition_in: { kind: shape.kind, duration: 12 } } : {}),
            }),
          ],
        },
      ],
    }) as unknown as Timeline;
  const loaded = async (timeline: Timeline): Promise<Timeline> => {
    await noteDecodedFrames(
      {
        store: { byteSize: async (file: string) => (await fsp.stat(file)).size },
        runner: nodeRunner,
      } as unknown as Parameters<typeof noteDecodedFrames>[0],
      timeline,
      { deadline: new AbortController().signal, cancel: undefined },
    );
    return timeline;
  };
  const framesOf = async (
    timeline: Timeline,
    engine: ExportOptions["engine"],
    tag: string,
  ): Promise<string[]> => {
    const plan = await buildLeanRenderCommand(
      { runner: nodeRunner, signal: undefined },
      timeline,
      OUT,
      { engine },
    );
    // A command that hangs is killed, and fails.
    return (await render(plan, tag, undefined, AbortSignal.timeout(30_000))).frames.flat();
  };

  it.each(
    SHAPES_1100.flatMap((shape) =>
      (["file-sequence-v1", "partition-pipes-v1"] as const).map(
        (engine) => [shape.name, engine, shape] as const,
      ),
    ),
  )(
    "%s (%s): it finishes with the pictures of one-size recordings, whose own are as before",
    async (_name, engine, shape) => {
      const tag = `1100-${shape.change}-${engine}`;
      const varying = await framesOf(
        await loaded(timelineOf(media.resizing, shape)),
        engine,
        `${tag}-v`,
      );
      const wide = await framesOf(
        await loaded(timelineOf(media.allWide, shape)),
        engine,
        `${tag}-w`,
      );
      const tall = await framesOf(
        await loaded(timelineOf(media.allTall, shape)),
        engine,
        `${tag}-h`,
      );
      expect(tall.length).toBe(90);
      expect(wide.slice(shape.change)).not.toEqual(tall.slice(shape.change));
      expect(varying).toEqual([...wide.slice(0, shape.change), ...tall.slice(shape.change)]);
      // Without the load's facts the builder makes today's graph: a one-size recording's pictures are the same with them.
      expect(tall).toEqual(await framesOf(timelineOf(media.allTall, shape), engine, `${tag}-t`));
    },
    150_000,
  );

  // The review of art-daddy/artdaddy#322: ffmpeg flips such a recording with a filter of its own, sized at the first frame, and it crashed
  // where the graph was kept.
  it.each(["file-sequence-v1", "partition-pipes-v1"] as const)(
    "one that ffmpeg flips itself (%s) keeps today's graph, and finishes",
    async (engine) => {
      const single = (): Timeline =>
        ({
          units: "frames",
          canvas: { width: 96, height: 54, fps: 30 },
          tracks: [{ id: "v0", kind: "video", z: 0, clips: [clip(media.flipped, 0, 80, 0)] }],
        }) as unknown as Timeline;
      const flipped = await framesOf(await loaded(single()), engine, `1100-flip-${engine}`);
      // The render helper maps the graph's picture without the command's own length cut, so it can hold one frame more than the clip.
      expect(flipped.length).toBeGreaterThanOrEqual(80);
      expect(flipped).toEqual(await framesOf(single(), engine, `1100-flip-today-${engine}`));
    },
    150_000,
  );
});
