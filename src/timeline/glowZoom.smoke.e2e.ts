// art-daddy/backlog#739: a video that zooms (fit cover, scale keyframes) under a glow kept today's per-pixel `geq` for its zoom's
// aperture, an expression of the eased zoom evaluated for every pixel of every frame at the picture's pre-scaled size, and its export
// crawled at a fiftieth of real time. The glow's bloom runs before the alpha stage, on the opaque picture, so such a clip now takes the
// exact mask stream any other zoom takes, merged with the bloom's output. Where every filter before it is one the builder writes and keeps
// an opaque alpha plane opaque, the mask replaces that plane (alphamerge). Where one can write it (grain's noise grains it, and a custom
// effect is text the builder does not know: `tmix=planes=8` dims it) the bloom carries that alpha, so a replaced plane would change the
// picture; such a clip's mask merges through a darken blend, which keeps the alpha it carries inside the aperture and clears it outside, as
// the geq's multiply by 0 or 1 does (art-daddy/backlog#867; until then such a clip kept the geq).
// And a glowing zoom's mask only takes what the zooms without a glow leave of the mask budget, which they spend as before.
//
// Each shape below is planned as the export plans it (the lean switches as they stand, ffmpeg's answers, the second build), with the zoom
// switch on and off. Off keeps the geq for every zoom. Staging kept it for every glowing zoom and gave the mask to a zoom without a glow; no
// such zoom here carries grain or a custom effect, on which the two can differ, so off's picture is staging's. Where one does (an export
// with room for one of two masks, which staging gave the grain-only zoom), a test of its own compares the plan with room for one with the
// plan with room for both. Two kinds of test, kept apart:
// - OUTCOME GUARDS render. Each command's picture just before the encoder (its inputs and graph, its mapped video to framemd5; never the
//   encoded file, which the encoder's threads change from run to run) goes through the shipped ffmpeg: the switch on gives the switch
//   off's pictures bit for bit, every frame is there and moves, a mask merged one frame early gives other pictures (so the comparison can
//   fail), a plain merge in place of the darken one gives other pictures where the alpha arrives written (so the darken merge is what keeps
//   them), and the card's shape, and the card's shape with grain under its glow, cost under half the processor time.
// - ROUTE CHECKS read the plans and render nothing: which clips took the mask in place of the geq, where, and why another did not. They
//   catch a silent return to the geq, and prove nothing about pixels.
// And a recording whose frame size changes mid-stream (a phone turned during a take; art-daddy/backlog#965): the probe measures its first
// frame, so its mask is drawn at that size, and a merge with a picture of any other size made the whole export fail. Its guards export
// the file as the export tool does and read it back, against the plain recipe's file.
//   npx vitest run --config vitest.smoke.config.ts src/timeline/glowZoom.smoke.e2e.ts
import { promises as fsp } from "node:fs";
import os from "node:os";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { ff, mkCtx, nodeRunner } from "../tools/__e2e";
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
  runRenderPlan,
  type RenderPlan,
} from "./render";

const ROOT = joinPath(os.tmpdir(), `artdaddy-glow-zoom-${Date.now()}`);
const OUT = joinPath(ROOT, "out.mp4");
const CENTRE = { x: 0.5, y: 0.5 };
const media = { film30: "", port30: "", still: "", land25: "", land30: "" };
/** A small LUT that is not the identity: warmer, its blacks lifted. */
const LUT = joinPath(ROOT, "warm.cube");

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
  const corners = [0, 1].flatMap((b) =>
    [0, 1].flatMap((g) =>
      [0, 1].map((r) =>
        [0.08 + 0.9 * r, 0.04 + 0.86 * g, 0.02 + 0.7 * b].map((v) => v.toFixed(4)).join(" "),
      ),
    ),
  );
  await fsp.writeFile(LUT, `LUT_3D_SIZE 2\n${corners.join("\n")}\n`);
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
/** A clip that took the mask: its picture merged with its mask stream, fitted to the picture's size. */
const MASK = /\[leanpic\d+\]\[leanfit\d+\]alphamerge/g;
/** Where a mask stream starts in project time. */
const MASK_START = /setpts=PTS\+\d+\[leanmask\d+\]/g;
/** A clip that kept today's per-pixel aperture on every frame. A masked clip keeps it too, off while the picture is the size the mask was drawn
 *  for (`enable`), so a recording that changes its frame size mid-stream has an aperture at any other size (art-daddy/backlog#965). */
const APERTURE = /gte\(X,\(W-[^']*'(?!:enable='not\(eq\(w,)/g;
/** A glow's bloom. */
const BLOOM = /blend=c0_mode=screen/g;
/** The bloom's output is the picture its mask merges with (held for the merge where it keeps the alpha the clip carries). */
const AFTER_BLOOM = /\[g\d+o\]format=yuva420p(?:,split=2\[leanpic\d+\]|\[leanhead\d+\])/g;
/** A mask merged through the darken blend: the picture's own copy keeps every plane but alpha, and alpha is the lower of the two
 *  (art-daddy/backlog#867). */
const CARRY = /\[leankeep\d+\]\[leanmasked\d+\]blend=c3_mode=darken/g;
/** Every mask stream one frame early (picture frame k merged with mask frame k + 1): the fault a mask paired or cut at the wrong frame would make. */
const early = (text: string): string =>
  text.replace(/setpts=PTS\+(\d+)\[leanmask(\d+)\]/g, "setpts=PTS+$1-1[leanmask$2]");
/** Every darken merge undone into #739's plain merge, whose mask replaces the alpha plane: the fault of a merge that drops the alpha the
 *  clip carries. */
const plainMerge = (text: string): string =>
  text
    .replace(
      /split=3\[leanpic(\d+)\]\[leankeep\d+\]\[leanref(\d+)\]/g,
      "split=2[leanpic$1][leanref$2]",
    )
    .replace(/\[leankeep\d+\]\[leanmasked(\d+)\]blend=c3_mode=darken/g, "[leanmasked$1]null");

interface Shape {
  name: string;
  timeline: () => Timeline;
  options?: ExportOptions;
  /** Each command's frames: a segmented export draws each segment with a command of its own. */
  frames: number[];
  /** The masks the switch on draws, over all commands (a clip across a segment cut is drawn on both sides). */
  masks: number;
  /** Those merged with a bloom's output (all of them unless said). */
  afterBloom?: number;
  /** Those merged through the darken blend that keeps the alpha the clip carries, because a filter before the glow may write it (none unless
   *  said). */
  carry?: number;
  /** That alpha arrives written (grained, dimmed), so a plain merge, which replaces it, draws other pictures. */
  written?: true;
  /** Planned for an export whose earlier masks left room for one of this shape's two masks and not for both. */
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
/** Clips on a track above a video that fills the canvas for `frames` frames: where a clip's alpha is not whole, the video shows through. */
const overVideo = (frames: number, clips: object[]): Timeline =>
  ({
    units: "frames",
    canvas: { width: 96, height: 54, fps: 30 },
    tracks: [
      {
        id: "under",
        kind: "video",
        z: 0,
        clips: [
          {
            id: "u",
            kind: "video",
            media_ref: media.land30,
            source_in: 0,
            source_out: frames,
            timeline_in: 0,
            timeline_out: frames,
          },
        ],
      },
      { id: "v", kind: "video", z: 1, clips },
    ],
  }) as unknown as Timeline;
/** A picture in picture: a glowing cover zoom at about half the canvas, its box's width and height moving the opposite way, over the video below
 *  (`overVideo`), with these effects before its glow. */
const pip = (id: string, at: number, n: number, effects: object[], extra: object = {}) => ({
  id,
  kind: "video",
  media_ref: media.land30,
  source_in: 89 - at - n,
  source_out: 89 - at,
  timeline_in: at,
  timeline_out: at + n,
  fit: "cover",
  transform: { position: CENTRE, ...stretch(0.5, 0.6, n, "ease-in-out") },
  effects: [...effects, { type: "glow", params: { intensity: 30, opacity: 0.3 } }],
  ...extra,
});
/** Every knob of the grade, and the LUT last. */
const GRADE = () => ({
  exposure: 0.2,
  brightness: 0.05,
  contrast: 1.1,
  saturation: 1.2,
  gamma: 1.05,
  temperature: 5600,
  tint: 0.1,
  vibrance: 0.3,
  blacks: 0.1,
  whites: -0.1,
  shadowsHue: 200,
  shadowsAmount: 0.2,
  midsHue: 30,
  midsAmount: 0.1,
  highsHue: 50,
  highsAmount: 0.2,
  shadowsLum: 0.1,
  highsGain: 0.9,
  midsGamma: 1.1,
  highlights: -0.2,
  shadows: 0.2,
  masterCurve: [
    [0, 0],
    [0.5, 0.55],
    [1, 1],
  ],
  redCurve: [
    [0, 0],
    [1, 0.95],
  ],
  lut: LUT,
});
/** A custom effect under a glow is text the builder did not write, so it cannot know the alpha plane leaves it whole: the clip's mask merges
 *  through the darken blend, and no zoom keeps the geq. (Not `kept` without "not_proven": its reasons name no feature, and a fade the window
 *  functions cannot bound counts one too, leanFades.ts.) */
const carries = (on: RenderPlan) => {
  expect(on.lean?.ran).toContain("zoom");
  expect(count(on, CARRY)).toBe(1);
  expect(count(on, APERTURE)).toBe(0);
};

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

/** The card's film with grain under its glow, which #228's branch kept on the geq (art-daddy/backlog#867). Grain's noise grains the alpha
 *  plane, so the mask merges through the darken blend. The card's vignette, which has no format with alpha, drops that alpha again before
 *  the bloom (measured on the shipped ffmpeg), so a plain merge draws the same pictures here: the shape is not `written`. */
const GRAIN_CARD: Shape = {
  name: "the card with grain under its glow: the darken merge",
  timeline: () => {
    const t = CARD.timeline() as unknown as { tracks: { clips: { effects: object[] }[] }[] };
    t.tracks[0].clips[0].effects.unshift({ type: "grain", params: { grain: 10 } });
    return t as unknown as Timeline;
  },
  frames: [30],
  masks: 1,
  carry: 1,
  route: carries,
};

const SHAPES: Shape[] = [
  CARD,
  GRAIN_CARD,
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
    // grain's noise grains the alpha plane too, which a plain mask would replace (the picture would change wherever the clip shows), so that
    // clip's mask merges through the darken blend that keeps it; the other clip's alpha arrives whole and takes the plain merge
    name: "a glowing zoom over grain takes the mask through the darken merge, beside a glowing zoom that takes the plain merge (landscape, 30 fps)",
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
    masks: 2,
    carry: 1,
    written: true,
    route: (on) => {
      expect(on.lean?.kept ?? []).not.toContain("not_proven");
      expect(on.filterComplex).toContain("[leankeep0][leanmasked0]blend=c3_mode=darken");
      expect(on.filterComplex).toMatch(/\[leanpic1\]\[leanfit1\]alphamerge=enable='[^']*',/);
      expect(count(on, APERTURE)).toBe(0);
    },
  },
  {
    // Review of art-daddy/artdaddy#228, round 2: `planes=8:scale=0.25` makes tmix halve the alpha plane alone, so the clip shows at about
    // half strength over the video; a plain mask, which replaces that plane, would show it whole.
    name: "a custom tmix that dims the alpha plane, under a glow, takes the mask through the darken merge: a zooming picture in picture over video (landscape, 30 fps)",
    timeline: () =>
      overVideo(24, [
        pip("p", 0, 24, [
          { type: "custom", params: { expr: "tmix=frames=2:planes=8:scale=0.25" } },
        ]),
      ]),
    frames: [24],
    masks: 1,
    carry: 1,
    written: true,
    route: carries,
  },
  {
    // The control: this custom text keeps the alpha plane whole, and takes the darken merge all the same.
    name: "a custom gblur under a glow takes the darken merge too: a zooming picture in picture over video (landscape, 30 fps)",
    timeline: () =>
      overVideo(24, [pip("p", 0, 24, [{ type: "custom", params: { expr: "gblur=sigma=2" } }])]),
    frames: [24],
    masks: 1,
    carry: 1,
    route: carries,
  },
  {
    // A custom noise that grains every plane, its alpha then faded, dimmed by a moving opacity and turned: each of those runs after the merge
    // and multiplies the alpha the darken blend kept, as it multiplied the geq's.
    name: "a custom noise over every plane under a glow, faded, dimmed and turned after the merge: a zooming picture in picture over video (landscape, 30 fps)",
    timeline: () =>
      overVideo(24, [
        pip("p", 0, 24, [{ type: "custom", params: { expr: "noise=alls=20:allf=t" } }], {
          fade: { in: 6, out: 6 },
          opacity: [
            { t: 0, v: 1 },
            { t: 24, v: 0.6 },
          ],
          rotate: 6,
        }),
      ]),
    frames: [24],
    masks: 1,
    carry: 1,
    written: true,
    route: (on) => {
      carries(on);
      // the opacity's and the fade's geq, then the aperture's (off while the picture has the size the mask was drawn for: art-daddy/backlog#965),
      // then the turn, run after the merge
      const after = on.filterComplex.slice(on.filterComplex.indexOf("blend=c3_mode=darken"));
      expect(after.match(/geq=/g)).toHaveLength(3);
      expect(
        after.match(/gte\(X,\(W-[^']*':enable='not\(eq\(w,\d+\)\*eq\(h,\d+\)\)'/g),
      ).toHaveLength(1);
      expect(after.match(APERTURE)).toBeNull();
      expect(after).toContain("rotate=");
    },
  },
  {
    // Each effect the builder writes and counts as keeping an opaque alpha plane opaque (render.ts, `effectFilters`), at a strong setting, and
    // every knob of the grade with a LUT: each glowing zoom takes the mask, and its pictures are the geq's over the video below.
    name: "every effect the builder counts as keeping alpha whole, and a full grade with a LUT, under a glow over video (landscape, 30 fps)",
    timeline: () =>
      overVideo(84, [
        pip("blur", 0, 12, [{ type: "blur", params: { radius: 24 } }]),
        pip("denoise", 12, 12, [{ type: "denoise", params: { strength: 12 } }]),
        pip("sharpen", 24, 12, [{ type: "sharpen", params: { sharpness: 2.5 } }]),
        pip("vignette", 36, 12, [{ type: "vignette", params: { vignette: 1 } }]),
        pip("motion", 48, 12, [{ type: "motion", params: { frames: 7 } }]),
        pip("clarity", 60, 12, [{ type: "clarity", params: { clarity: 1, dehaze: 1 } }]),
        pip("grade", 72, 12, [], { color: GRADE() }),
      ]),
    frames: [84],
    masks: 7,
    route: (on) => {
      expect(on.lean?.kept ?? []).not.toContain("not_proven");
      expect(count(on, APERTURE)).toBe(0);
      for (const filter of ["gblur=", "hqdn3d=", "unsharp=", "vignette=", "tmix=", "eq=", "lut3d="])
        expect(on.filterComplex, filter).toContain(filter);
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
    // Review of art-daddy/artdaddy#228, round 2: staging never gave a glowing zoom a mask, so the zoom-only clip took this room; the glowing
    // zoom takes only what the zooms without a glow leave.
    name: "the mask budget: the zoom-only clip keeps the mask staging gave it, and the glowing zoom before it, left too little, keeps the geq",
    timeline: () =>
      inFrames(96, 54, 25, [
        { ...zoom25("g", 0), effects: [{ type: "glow", params: { intensity: 25 } }] },
        zoom25("z", 25),
      ]),
    frames: [50],
    masks: 1,
    afterBloom: 0,
    budget: true,
    route: (on) => {
      expect(on.lean?.kept).toContain("over_budget");
      expect(on.filterComplex).toContain("[leanpic1][leanfit1]alphamerge");
      expect(on.filterComplex).not.toContain("[leanpic0]");
      expect(count(on, APERTURE)).toBe(1);
    },
  },
];

/** A fresh mask budget, and one that earlier masks of the export have spent but for `room` characters. */
const freshBudget = (): LeanMaskBudget => ({ chars: 0, boxes: 0, glowChars: 0, glowBoxes: 0 });
const spentBut = (room: number): LeanMaskBudget => ({
  ...freshBudget(),
  chars: LEAN_MAX_MASK_CHARS - room,
});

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
          // What all of the shape's masks take from a fresh budget; an export with one character less than that left fits one only.
          const fresh = freshBudget();
          await exportPlan(t, true, shape.options, fresh);
          budget = () => spentBut(fresh.chars + fresh.glowChars - 1);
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
/** A shape's pictures with the switch on or off, or on with every mask merged one frame early, or on with every darken merge undone into a
 *  plain one; each rendered once. */
function pictures(shape: Shape, arm: "on" | "off" | "early" | "plain"): Promise<Pictures> {
  const tag = `${SHAPES.indexOf(shape)}-${arm}`;
  const edits = { on: undefined, early, plain: plainMerge };
  if (!renders.has(tag))
    renders.set(
      tag,
      plansOf(shape).then((p) =>
        arm === "off" ? render(p.off, tag) : render(p.on, tag, edits[arm]),
      ),
    );
  return renders.get(tag)!;
}

describe("art-daddy/backlog#739 outcome guards: the pictures before the encoder, rendered by the shipped ffmpeg", () => {
  it.each([CARD, GRAIN_CARD])(
    "$name: costs under half of the processor time it costs with the switch off",
    async (shape) => {
      // The switch on renders first, so the first read of the film falls on it.
      const on = await pictures(shape, "on");
      const off = await pictures(shape, "off");
      const told = `switch on ${on.cpuS.toFixed(3)} s, off ${off.cpuS.toFixed(3)} s`;
      expect(Number.isFinite(on.cpuS + off.cpuS), `ffmpeg's own -benchmark line (${told})`).toBe(
        true,
      );
      expect(on.cpuS, told).toBeLessThan(0.5 * off.cpuS);
    },
    180_000,
  );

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

  it.each(SHAPES.filter((shape) => shape.masks > 0))(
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

  it.each(SHAPES.filter((shape) => shape.written))(
    "$name: a plain merge in place of the darken one gives other pictures, so the darken merge is what keeps them",
    async (shape) => {
      const { on: plan } = await plansOf(shape);
      // the fault undoes every darken merge the switch on draws
      expect(count(plan, CARRY)).toBeGreaterThan(0);
      expect(graphs(plan).map(plainMerge).join()).not.toMatch(CARRY);
      const plain = await pictures(shape, "plain");
      expect(plain.frames).toHaveLength(shape.frames.length);
      expect(plain.frames).not.toEqual((await pictures(shape, "on")).frames);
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
    "$name: each mask stands where the switch off draws the geq, merged after the bloom where the clip glows",
    async (shape) => {
      const { on, off } = await plansOf(shape);
      if (shape.masks > 0) expect(on.lean?.ran).toContain("zoom");
      else expect(on.lean?.ran ?? []).not.toContain("zoom");
      expect(count(on, MASK)).toBe(shape.masks);
      expect(count(off, MASK)).toBe(0);
      // one for one: each mask stands where the switch off draws the geq, and the blooms are the same
      expect(count(on, MASK) + count(on, APERTURE)).toBe(count(off, APERTURE));
      expect(count(on, BLOOM)).toBeGreaterThan(0);
      expect(count(on, BLOOM)).toBe(count(off, BLOOM));
      expect(count(on, AFTER_BLOOM)).toBe(shape.afterBloom ?? shape.masks);
      // the darken merge stands exactly where a filter before the glow may write the alpha; every other mask is #739's plain merge
      expect(count(on, CARRY)).toBe(shape.carry ?? 0);
      shape.route?.(on, off);
    },
    60_000,
  );
});

/** Review of art-daddy/artdaddy#228, round 2: an export whose earlier masks left room for one of its two masks. Staging, which never gave a
 *  glowing zoom a mask, gave it to the grain-only zoom; the glowing zoom before that one must not take it. Over grain the mask and the geq give
 *  other pictures (noise grains the alpha plane, which the mask replaces: photoShrink.smoke.e2e.ts), so taken room would change the grain-only
 *  zoom's pictures, frames 24 to 47. */
const EVICTION = (): Timeline =>
  inFrames(96, 54, 30, [
    {
      ...clip24("g", 0, 10, 1, 1.1),
      effects: [{ type: "glow", params: { intensity: 35, opacity: 0.3 } }],
    },
    { ...clip24("n", 24, 34, 1.1, 1), effects: [{ type: "grain", params: { grain: 10 } }] },
  ]);
let eviction: Promise<{ roomy: RenderPlan; tight: RenderPlan; off: RenderPlan }> | undefined;
/** Its plans, made once: with room for both masks, with one character less than that, and with the zoom switch off. */
function evictionPlans(): Promise<{ roomy: RenderPlan; tight: RenderPlan; off: RenderPlan }> {
  if (!eviction)
    eviction = (async () => {
      const t = EVICTION();
      const fresh = freshBudget();
      const roomy = await exportPlan(t, true, {}, fresh);
      const tight = await exportPlan(t, true, {}, spentBut(fresh.chars + fresh.glowChars - 1));
      return { roomy, tight, off: await exportPlan(t, false) };
    })();
  return eviction;
}

describe("art-daddy/backlog#739: a glowing zoom takes no mask room a zoom without a glow had", () => {
  it("outcome guard: with room for one of the two masks the pictures are those with room for both, and the switch off's differ", async () => {
    const { roomy, tight, off } = await evictionPlans();
    const wide = await render(roomy, "evict-roomy");
    expect(wide.frames).toHaveLength(1);
    expect(wide.frames[0].length).toBeGreaterThanOrEqual(47);
    expect((await render(tight, "evict-tight")).frames).toEqual(wide.frames);
    // the comparison can fail: on the grain-only zoom the geq gives other pictures than its mask
    expect((await render(off, "evict-off")).frames).not.toEqual(wide.frames);
  }, 180_000);

  it("route check: the grain-only zoom keeps its mask and the glowing zoom before it keeps the geq; with room for both, both take one", async () => {
    const { roomy, tight } = await evictionPlans();
    expect(count(roomy, MASK)).toBe(2);
    expect(tight.filterComplex).toContain("[leanpic1][leanfit1]alphamerge");
    expect(tight.filterComplex).not.toContain("[leanpic0]");
    expect(tight.lean?.kept).toContain("over_budget");
    expect(count(tight, APERTURE)).toBe(1);
  }, 60_000);
});

/** art-daddy/backlog#965: a recording whose frame size and shape change mid-stream, as a phone turned during a take writes it. The probe
 *  measures the file's first frame and the mask is drawn at that size, so a merge with a picture of another size (a trim past the change, or
 *  a change inside the trimmed range) failed the whole export: alphamerge could not configure its output, and no frame after the change was
 *  written. Staging's zooms without a glow failed so (Phase 3a), and art-daddy/artdaddy#228's glowing zooms and the darken merge
 *  (art-daddy/backlog#867) with them. Each merge now runs only while the picture has the size its mask was drawn for, and today's aperture geq
 *  at any other size. The sizes of each source's sections, in order: */
const TURNS = {
  l2p: ["160x90", "90x160"],
  p2l: ["90x160", "160x90"],
  aba: ["160x90", "90x160", "160x90"],
} as const;
const turned: Record<keyof typeof TURNS, string> = { l2p: "", p2l: "", aba: "" };

/** The size of the frame the decoder hands on at `atS` seconds. */
async function decodedSize(file: string, atS: number): Promise<string | undefined> {
  const r = await nodeRunner.run("ffmpeg", [
    ...["-hide_banner", "-v", "info", "-ss", atS.toFixed(2), "-i", file],
    ...["-frames:v", "1", "-vf", "showinfo", "-f", "null", "-"],
  ]);
  return /\bs:(\d+x\d+)\b/.exec(r.stderr)?.[1];
}

/** A recording whose sections, `secs` seconds each at 30 fps, have these sizes in turn: each section coded with its own parameter sets, the
 *  streams joined and stored as avc3, which keeps those sets in the stream, so the one file decodes at each size in turn. */
async function sections(name: string, sizes: readonly string[], secs: number): Promise<string> {
  const pieces: Buffer[] = [];
  for (const [k, size] of sizes.entries()) {
    const part = joinPath(ROOT, `${name}-${k}.h264`);
    await ff([
      ...["-y", "-f", "lavfi", "-i", `testsrc2=s=${size}:r=30:d=${secs}`, "-c:v", "libx264"],
      ...["-pix_fmt", "yuv420p", "-preset", "ultrafast", "-tune", "zerolatency"],
      ...["-x264-params", "keyint=1:repeat-headers=1", "-f", "h264", part],
    ]);
    pieces.push(await fsp.readFile(part));
  }
  const stream = joinPath(ROOT, `${name}.h264`);
  await fsp.writeFile(stream, Buffer.concat(pieces));
  const file = joinPath(ROOT, `${name}.mp4`);
  await ff([
    ...["-y", "-fflags", "+genpts", "-r", "30", "-f", "h264", "-i", stream],
    ...["-c", "copy", "-tag:v", "avc3", file],
  ]);
  // a file that decodes at one size would test nothing below
  for (const [k, size] of sizes.entries())
    expect(await decodedSize(file, k * secs + 0.1), `${name}, section ${k}`).toBe(size);
  return file;
}

/** A mask merged with its picture, however the merge's inputs are named. */
const MERGES = /alphamerge/g;
const GLOW = { type: "glow", params: { intensity: 80, opacity: 0.6 } };
const GRAIN = { type: "grain", params: { grain: 20 } };
/** Text the builder does not know, which halves the alpha plane alone. */
const TMIX = { type: "custom", params: { expr: "tmix=frames=2:planes=8:scale=0.25" } };
interface Turn {
  name: string;
  source: keyof typeof TURNS;
  /** The trim's first source frame; the clip runs 12 frames. */
  from: number;
  effects: object[];
}
/** Every route that merges a mask: grain or a custom effect under a glow (the darken merge, art-daddy/backlog#867), a glow alone
 *  (art-daddy/artdaddy#228), no effect and grain (staging's). Grain without a glow only past the change: there the mask and the geq give other
 *  pictures (noise grains the alpha plane, which the plain merge replaces), so such a clip matches the plain recipe only where no frame takes
 *  the mask. */
const TURN_CASES: Turn[] = [
  {
    name: "the review's case (art-daddy/artdaddy#250, round 1): landscape to portrait, trimmed into the portrait section, with grain and a glow",
    source: "l2p",
    from: 21,
    effects: [GRAIN, GLOW],
  },
  {
    name: "portrait to landscape, trimmed into the landscape section, with grain and a glow",
    source: "p2l",
    from: 21,
    effects: [GRAIN, GLOW],
  },
  {
    name: "landscape to portrait inside the trimmed range, with grain and a glow",
    source: "l2p",
    from: 12,
    effects: [GRAIN, GLOW],
  },
  {
    name: "landscape to portrait, trimmed into the portrait section, with a custom effect and a glow",
    source: "l2p",
    from: 21,
    effects: [TMIX, GLOW],
  },
  {
    name: "portrait to landscape inside the trimmed range, with a custom effect and a glow",
    source: "p2l",
    from: 12,
    effects: [TMIX, GLOW],
  },
  {
    name: "landscape to portrait, trimmed into the portrait section, with a glow (art-daddy/artdaddy#228's merge)",
    source: "l2p",
    from: 21,
    effects: [GLOW],
  },
  {
    name: "portrait to landscape, trimmed into the landscape section, with a glow",
    source: "p2l",
    from: 21,
    effects: [GLOW],
  },
  {
    name: "landscape to portrait inside the trimmed range, with a glow",
    source: "l2p",
    from: 12,
    effects: [GLOW],
  },
  {
    name: "landscape to portrait, trimmed into the portrait section, with no effect (staging's merge)",
    source: "l2p",
    from: 21,
    effects: [],
  },
  {
    name: "portrait to landscape inside the trimmed range, with no effect",
    source: "p2l",
    from: 12,
    effects: [],
  },
  {
    name: "landscape to portrait, trimmed into the portrait section, with grain (staging's merge)",
    source: "l2p",
    from: 21,
    effects: [GRAIN],
  },
  {
    name: "portrait to landscape, trimmed into the landscape section, with grain",
    source: "p2l",
    from: 21,
    effects: [GRAIN],
  },
  {
    name: "landscape, portrait, landscape: both changes inside the trimmed range, with a glow",
    source: "aba",
    from: 3,
    effects: [GLOW],
  },
];
/** The case's clip: 12 frames of the trim, fit cover, zooming in from 0.8 to 1.11 of the canvas. */
const turnTimeline = (c: Turn, effects: object[] = c.effects): Timeline =>
  inFrames(96, 54, 30, [
    {
      id: "turned",
      kind: "video",
      media_ref: turned[c.source],
      source_in: c.from,
      source_out: c.from + 12,
      timeline_in: 0,
      timeline_out: 12,
      fit: "cover",
      transform: {
        position: CENTRE,
        scale_x: [
          { t: 0, v: 0.8 },
          { t: 12, v: 1.11 },
        ],
        scale_y: [
          { t: 0, v: 0.8 },
          { t: 12, v: 1.11 },
        ],
      },
      effects: JSON.parse(JSON.stringify(effects)) as object[],
    },
  ]);

/** A rectangle of the delivered 96x54 frame, its ends excluded. At the zoom's smallest (frame 0, 0.8 of the canvas) the clip's box spans 9.6
 *  to 86.4 across and 5.4 to 48.6 down: the corners outside it are clear, so the black canvas shows there, and its middle glows. */
type Rect = readonly [x0: number, y0: number, x1: number, y1: number];
const CLEAR: Rect[] = [
  [0, 0, 6, 3],
  [90, 51, 96, 54],
];
const MIDDLE: Rect = [14, 8, 82, 46];
/** The delivered frame in twelve 24x18 tiles. */
const TILES: Rect[] = [0, 18, 36].flatMap((y) =>
  [0, 24, 48, 72].map((x): Rect => [x, y, x + 24, y + 18]),
);
const samples = ([x0, y0, x1, y1]: Rect): number[] => {
  const at: number[] = [];
  for (let y = y0; y < y1; y++)
    for (let x = x0; x < x1; x++) for (let c = 0; c < 3; c++) at.push((y * 96 + x) * 3 + c);
  return at;
};
/** A rectangle's mean level, 0 to 255. */
const level = (frame: Buffer, rect: Rect): number => {
  const at = samples(rect);
  return at.reduce((sum, i) => sum + frame[i], 0) / at.length;
};

/** What ffprobe reads of a delivered file's video: its size, its frames (counted by decoding them) and its length. */
async function delivered(
  file: string,
): Promise<{ size: string; frames: number; durationS: number }> {
  const r = await nodeRunner.run("ffprobe", [
    ...["-v", "error", "-count_frames", "-select_streams", "v:0"],
    ...["-show_entries", "stream=width,height,nb_read_frames,duration", "-of", "json", file],
  ]);
  expect(r.code, r.stderr.slice(-400)).toBe(0);
  const [video] = (JSON.parse(r.stdout) as { streams: Record<string, string | number>[] }).streams;
  return {
    size: `${video.width}x${video.height}`,
    frames: Number(video.nb_read_frames),
    durationS: Number(video.duration),
  };
}
/** Every frame of a delivered file, decoded to rgb24. */
async function rgbFrames(file: string): Promise<Buffer[]> {
  const raw = `${file}.rgb`;
  await ff(["-y", "-v", "error", "-i", file, "-f", "rawvideo", "-pix_fmt", "rgb24", raw]);
  const bytes = await fsp.readFile(raw);
  const size = 96 * 54 * 3;
  expect(bytes.length % size).toBe(0);
  return Array.from({ length: bytes.length / size }, (_, k) =>
    bytes.subarray(k * size, (k + 1) * size),
  );
}
const meanOf = (values: number[]): number => values.reduce((a, b) => a + b, 0) / values.length;

describe("art-daddy/backlog#965: a recording whose frame size changes mid-stream exports as the plain recipe exports it", () => {
  beforeAll(async () => {
    turned.l2p = await sections("l2p", TURNS.l2p, 0.6);
    turned.p2l = await sections("p2l", TURNS.p2l, 0.6);
    turned.aba = await sections("aba", TURNS.aba, 0.2);
  }, 60_000);

  it.each(TURN_CASES)(
    "$name: the export delivers a file as long as the plain recipe's, every frame at its levels, its clear corners clear",
    async (c) => {
      const k = TURN_CASES.indexOf(c);
      const file = (arm: string) => joinPath(ROOT, `turn${k}-${arm}.mp4`);
      const t = turnTimeline(c);
      // the export's own plan, and the plain recipe's: the one Try again builds
      const on = await buildLeanRenderCommand(
        { runner: nodeRunner, signal: undefined },
        t,
        file("on"),
        {},
      );
      const plain = buildRenderCommand(t, file("plain"), { lean: { plain: true } });
      // the clip takes the mask: given the geq, nothing here would test a merge
      expect(count(on, MERGES)).toBe(1);
      expect(count(plain, MERGES)).toBe(0);
      const ctx = mkCtx(ROOT);
      const ran = await runRenderPlan(ctx, on);
      expect(ran.code, ran.stderr.slice(-900)).toBe(0);
      const control = await runRenderPlan(ctx, plain);
      expect(control.code, control.stderr.slice(-900)).toBe(0);
      const got = await delivered(file("on"));
      const want = await delivered(file("plain"));
      expect(got.size).toBe("96x54");
      expect(got.frames).toBeGreaterThanOrEqual(12);
      expect(got.frames).toBe(want.frames);
      expect(got.durationS).toBeGreaterThan(11.5 / 30);
      expect(got.durationS).toBeCloseTo(want.durationS, 3);
      const frames = await rgbFrames(file("on"));
      const wanted = await rgbFrames(file("plain"));
      expect(frames).toHaveLength(got.frames);
      for (const corner of CLEAR)
        expect(level(frames[0], corner), `corner ${corner.join(",")}`).toBeLessThan(24);
      // Every frame's tiles at the plain recipe's levels, not every sample: an encoded file can change from run to run (one of three exports of
      // one plan decoded to other pictures, and a frame sat 3 levels from plain's in the mean of its samples' differences while the pictures
      // before the encoder were equal), which hardly moves a tile's mean. The next test compares the pictures before the encoder bit for bit.
      frames.forEach((frame, n) =>
        TILES.forEach((tile) =>
          expect(
            Math.abs(level(frame, tile) - level(wanted[n], tile)),
            `frame ${n}, tile ${tile.join(",")}`,
          ).toBeLessThan(6),
        ),
      );
      if (c.effects.includes(GLOW)) {
        // the comparison sees the glow: the same export without it has a darker middle
        const bare = buildRenderCommand(
          turnTimeline(
            c,
            c.effects.filter((effect) => effect !== GLOW),
          ),
          file("bare"),
          { lean: { plain: true } },
        );
        const unlit = await runRenderPlan(ctx, bare);
        expect(unlit.code, unlit.stderr.slice(-900)).toBe(0);
        const dark = await rgbFrames(file("bare"));
        expect(meanOf(frames.map((frame) => level(frame, MIDDLE)))).toBeGreaterThan(
          meanOf(dark.map((frame) => level(frame, MIDDLE))) + 2,
        );
      }
    },
    180_000,
  );

  it.each(TURN_CASES)(
    "$name: the pictures before the encoder are the plain recipe's, bit for bit, every frame, and they move",
    async (c) => {
      const k = TURN_CASES.indexOf(c);
      const t = turnTimeline(c);
      const on = await buildLeanRenderCommand(
        { runner: nodeRunner, signal: undefined },
        t,
        OUT,
        {},
      );
      const plain = buildRenderCommand(t, OUT, { lean: { plain: true } });
      expect(count(on, MERGES)).toBe(1);
      const got = await render(on, `turn${k}-on`);
      const want = await render(plain, `turn${k}-plain`);
      expect(got.frames).toHaveLength(1);
      expect(got.frames[0].length).toBeGreaterThanOrEqual(12);
      expect(new Set(got.frames[0].map((line) => line.split(",").pop())).size).toBeGreaterThan(10);
      expect(got.frames).toEqual(want.frames);
    },
    180_000,
  );
});
