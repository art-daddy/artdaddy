// art-daddy/backlog#772: a transition's window worked out on one row and merged into the alpha plane (leanTransitions.ts), alone and in the real
// builder. These tests pin the decision and the graph: which clips and dip layers take the mask, that the mask has a frame for exactly the frames
// the window is open on, and that every other shape keeps today's text byte for byte. The pictures are proved against the bundled ffmpeg by
// leanTransitions.smoke.e2e.ts (each command's picture before the encoder, the mask against today's geq).
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { CLIP_MASK, DIP_MASK, FULL_FRAME_GEQ, count, todaysText } from "./__leanTransitions";
import type { LeanOptions, LeanProbed, LeanProbeRequest } from "./leanOptions";
import { dipColourLayer, transitionMask, type TransitionMaskRequest } from "./leanTransitions";
import type { Timeline } from "./model";
import { buildRenderCommand } from "./render";
import { TRANSITION_KINDS, type TransitionKind } from "./transition";

const P = "clip((T-1.733333)/0.533333,0,1)";
const STEP = `clip((${P}-X/W+0.12)/0.12,0,1)`;
const WHIP = `(${STEP})*(${STEP})*(3-2*(${STEP}))`;
const geq = (factor: string, theta = "2.283333") =>
  `geq=lum='lum(X,Y)':cb='cb(X,Y)':cr='cr(X,Y)':a='alpha(X,Y)*${factor}':enable='lt(t,${theta})'`;
const FIT = "scale=64:36:force_original_aspect_ratio=decrease";
const PAD = "pad=64:36:(ow-iw)/2:(oh-ih)/2:color=black@0";
const KEY = `/b.mp4\n${FIT}`;

interface Case {
  /** The request's own fields. */
  req?: Partial<Omit<TransitionMaskRequest, "lean">>;
  /** The switches and anything else of the lean option. */
  lean?: LeanOptions;
  /** What ffmpeg said about the picture. */
  answer?: Partial<LeanProbed>;
}

/** A whip whose cut is at frame 60 of a 30 fps project, 16 frames long, the picture answered (or not) as opaque, in a 64 x 36 box: the clip's
 *  first frame (its first lead-in clone) is frame 52 and the window is open up to frame 68. */
function whip(c: Case = {}, answered = true): TransitionMaskRequest {
  const answer: LeanProbed = {
    fmt: "yuv420p",
    source: [64, 36],
    scaled: [64, 36],
    codec: "h264",
    single: false,
    ...c.answer,
  };
  return {
    lean: {
      fades: true,
      ...(answered ? { probed: new Map([[KEY, answer]]) } : { requests: [] }),
      ...c.lean,
    },
    stage: ["format=yuva420p", geq(WHIP)],
    path: "/b.mp4",
    toBox: [FIT, PAD],
    width: 64,
    height: 36,
    fps: 30,
    first: 52,
    unproven: false,
    ...c.req,
  };
}

/** Shapes the mask is not proved for, and builds that keep today's text whatever the shape: none of them asks ffmpeg anything. */
const SHAPES: [string, Case][] = [
  ["a plain build (the person's Try again)", { lean: { plain: true } }],
  ["the windows' switch off", { lean: { fades: false } }],
  ["a shape the proof does not cover", { req: { unproven: true } }],
  [
    "an opacity before the transition",
    { req: { stage: ["format=yuva420p", "colorchannelmixer=aa=0.5000", geq(WHIP)] } },
  ],
  ["an alpha stage that is not the clip's", { req: { stage: ["format=yuva444p", geq(WHIP)] } }],
  [
    "a transition without a window",
    { req: { stage: ["format=yuva420p", geq(WHIP).replace(/:enable='[^']*'$/, "")] } },
  ],
  ["a factor that reads the row", { req: { stage: ["format=yuva420p", geq(`lt(Y,H*${P})`)] } }],
  [
    "a factor that reads the picture",
    { req: { stage: ["format=yuva420p", geq(`alpha(X,Y)*${P}`)] } },
  ],
  [
    "a factor with words of its own",
    { req: { stage: ["format=yuva420p", geq("if(gt(random(1),0.5),1,0)")] } },
  ],
  [
    "a factor longer than a mask is worth",
    { req: { stage: ["format=yuva420p", geq(`${"1*".repeat(1_000)}${P}`)] } },
  ],
  ["an odd width", { req: { width: 63 } }],
  ["an odd height", { req: { height: 35 } }],
  ["no width", { req: { width: 0 } }],
  ["a width ffmpeg does not draw", { req: { width: 40_000 } }],
  ["no rate", { req: { fps: 0 } }],
  ["a rate that is not a number", { req: { fps: Number.NaN } }],
  ["a first frame between two frames", { req: { first: 52.5 } }],
  [
    "a window that does not close half a frame before a frame",
    { req: { stage: ["format=yuva420p", geq(WHIP, "2.300000")] } },
  ],
  ["a window closed on the clip's first frame", { req: { first: 69 } }],
  ["a window closed before the clip's first frame", { req: { first: 80 } }],
  ["nothing but bars to the box", { req: { toBox: [PAD] } }],
];
/** Answers that keep today's text. */
const ANSWERS: [string, Case][] = [
  ["a source with an alpha plane", { answer: { fmt: "yuva420p" } }],
  ["a source in RGB with alpha", { answer: { fmt: "rgba" } }],
  ["a source of a format the table does not know", { answer: { fmt: "pal8" } }],
  // Review of art-daddy/artdaddy#296 (round 2): a file whose first frame is opaque but whose codec can bring alpha in later (a PNG or ProRes join).
  ["a PNG file with an opaque first frame", { answer: { fmt: "rgb24", codec: "png" } }],
  ["a ProRes file with an opaque first frame", { answer: { fmt: "yuv422p10le", codec: "prores" } }],
  ["a QuickTime Animation file", { answer: { fmt: "rgb24", codec: "qtrle" } }],
  ["a VP9 file", { answer: { codec: "vp9" } }],
  ["a file whose decoder the log did not name", { answer: { codec: null } }],
  ["a single picture with alpha", { answer: { fmt: "rgba", codec: "png", single: true } }],
];

describe("transitionMask", () => {
  it("works the geq's own factor out on one row, from the clip's first frame to the window's last, and passes every later frame through", () => {
    expect(transitionMask(whip())).toEqual({
      mask: `color=c=black:s=64x1:r=30:d=0.550000,setpts=PTS+52,format=yuva420p,geq=lum=0:a='255*${WHIP}',scale=64:36:flags=neighbor`,
      merge: "blend=c3_mode=darken:enable='lt(t,2.283333)':eof_action=pass",
    });
    // A clip whose lead-in the timeline's start cuts is stamped from before frame 0; one that starts on frame 0 is not moved.
    expect(
      transitionMask(whip({ req: { first: -4, stage: ["format=yuva420p", geq(P, "0.383333")] } }))
        ?.mask,
    ).toBe(
      `color=c=black:s=64x1:r=30:d=0.516667,setpts=PTS-4,format=yuva420p,geq=lum=0:a='255*${P}',scale=64:36:flags=neighbor`,
    );
    expect(
      transitionMask(whip({ req: { first: 0, stage: ["format=yuva420p", geq(P, "0.383333")] } }))
        ?.mask,
    ).toBe(
      `color=c=black:s=64x1:r=30:d=0.383333,setpts=PTS,format=yuva420p,geq=lum=0:a='255*${P}',scale=64:36:flags=neighbor`,
    );
  });

  // Review of art-daddy/artdaddy#296 (F1): a recording that changes its frame size mid-stream has bars on some frames only, so the size of the
  // frame the probe read proves nothing about the others. The merge keeps the smaller alpha, never the mask's alone, and needs no size at all.
  it.each<[string, [number, number]]>([
    ["fills its box on the frame the probe read", [64, 36]],
    ["is narrower than its box there (bars)", [48, 36]],
    ["is shorter than its box there (bars)", [64, 34]],
  ])("takes the mask whatever size the picture arrives at: it %s", (_, scaled) => {
    const made = transitionMask(whip({ answer: { scaled } }));
    expect(made).toEqual(transitionMask(whip()));
    // Darken: the bars' alpha (0) is the smaller one, so they stay transparent; alphamerge put the mask in their place (opaque black).
    expect(made?.merge).toMatch(/^blend=c3_mode=darken:/);
    expect(made?.merge).not.toContain("alphamerge");
  });

  it("the mask has a frame for each frame the window is open on from the clip's first, and none after, at every rate", () => {
    fc.assert(
      fc.property(
        fc.constantFrom(23.976, 24, 25, 29.97, 30, 48, 50, 59.94, 60, 120),
        fc.integer({ min: -60, max: 200_000 }),
        fc.integer({ min: 1, max: 240 }),
        (fps, first, open) => {
          // The window as fix 2 writes it: open on the frames before `closes`, its edge half a frame before that frame.
          const closes = first + open;
          const theta = ((closes - 0.5) / fps).toFixed(6);
          const made = transitionMask(
            whip({ req: { fps, first, stage: ["format=yuva420p", geq(P, theta)] } }),
          );
          if (!made) return false;
          const m = /^color=c=black:s=64x1:r=([\d.]+):d=([\d.]+),setpts=PTS([-+]\d+)?,/.exec(
            made.mask,
          );
          if (!m || Number(m[1]) !== fps || Number(m[3] ?? 0) !== first) return false;
          // `color` makes frames 0, 1, ... while a frame's time (to the microsecond) is before its duration; setpts stamps frame k with first + k.
          const until = Math.round(Number(m[2]) * 1e6);
          let frames = 0;
          while (Math.round((frames / fps) * 1e6) < until) frames++;
          // The merge's `enable` is on for a frame whose time is before the window's edge.
          const on = (frame: number) => frame / fps < Number(theta);
          return (
            frames === open &&
            on(first + frames - 1) &&
            !on(first + frames) &&
            made.merge === `blend=c3_mode=darken:enable='lt(t,${theta})':eof_action=pass`
          );
        },
      ),
      { numRuns: 2_000 },
    );
  });

  it.each([...SHAPES, ...ANSWERS])("keeps today's geq: %s", (_, c) => {
    expect(transitionMask(whip(c))).toBeNull();
  });

  it.each<[string, Partial<LeanProbed>]>([
    ["H.264", { codec: "h264" }],
    ["HEVC, 10-bit", { fmt: "yuv420p10le", codec: "hevc" }],
    ["MPEG-4", { codec: "mpeg4" }],
    ["MPEG-2", { codec: "mpeg2video" }],
    [
      "a single PNG picture (its first frame is every frame)",
      { fmt: "rgb24", codec: "png", single: true },
    ],
    ["a single JPEG picture", { fmt: "yuvj420p", codec: "mjpeg", single: true }],
  ])("takes the mask for a file shown to be opaque throughout: %s", (_, answer) => {
    expect(transitionMask(whip({ answer }))).toEqual(transitionMask(whip()));
  });

  it("asks ffmpeg once what the picture is, only for a shape it can take, and keeps today's geq until it is answered", () => {
    const asked = whip({}, false);
    expect(transitionMask(asked)).toBeNull();
    expect(transitionMask(asked)).toBeNull();
    expect(asked.lean.requests).toEqual<LeanProbeRequest[]>([
      { key: KEY, path: "/b.mp4", filters: `setsar=1,showinfo,${FIT},showinfo` },
    ]);
    expect(transitionMask({ ...asked, lean: { fades: true } })).toBeNull();
    for (const [name, c] of SHAPES) {
      const shape = whip(c, false);
      expect(transitionMask(shape), name).toBeNull();
      expect(shape.lean.requests, name).toEqual([]);
    }
  });

  it("never throws, whatever it is handed", () => {
    fc.assert(
      fc.property(fc.anything(), fc.anything(), fc.anything(), fc.anything(), (a, b, c, d) => {
        const made = transitionMask({
          ...whip(),
          stage: a,
          toBox: b,
          first: c,
          width: d,
        } as unknown as TransitionMaskRequest);
        return made === null || (typeof made.mask === "string" && typeof made.merge === "string");
      }),
    );
    const hostile = new Map<string, LeanProbed>();
    hostile.get = () => {
      throw new Error("unreadable");
    };
    expect(transitionMask(whip({ lean: { probed: hostile } }))).toBeNull();
    expect(transitionMask(null as unknown as TransitionMaskRequest)).toBeNull();
  });
});

const RAMP = "clip(2*(T-1.733333)/0.533333,0,1)";
const dipLine = (rgb: string, { label = "1", from = "+52", ramp = RAMP } = {}) =>
  `color=c=black:s=64x36:r=30:d=0.550000,setpts=PTS${from},format=rgba,geq=r='${rgb}':g='${rgb}':b='${rgb}':a='255*${ramp}'[dip${label}]`;
const BOTH: LeanOptions = { fades: true, dip: true };

describe("dipColourLayer", () => {
  it("draws the colour once and its ramp on one row, with the short layer's length, first frame and label", () => {
    expect(dipColourLayer(BOTH, dipLine("0"))).toEqual([
      "color=c=black:s=64x36:r=30:d=0.550000,setpts=PTS+52,format=gbrap[dipc1]",
      `color=c=black:s=64x1:r=30:d=0.550000,setpts=PTS+52,format=gray,geq=lum='255*${RAMP}',scale=64:36:flags=neighbor[dipm1]`,
      "[dipc1][dipm1]alphamerge[dip1]",
    ]);
    expect(dipColourLayer(BOTH, dipLine("255", { label: "3_1" }))).toEqual([
      "color=c=white:s=64x36:r=30:d=0.550000,setpts=PTS+52,format=gbrap[dipc3_1]",
      `color=c=black:s=64x1:r=30:d=0.550000,setpts=PTS+52,format=gray,geq=lum='255*${RAMP}',scale=64:36:flags=neighbor[dipm3_1]`,
      "[dipc3_1][dipm3_1]alphamerge[dip3_1]",
    ]);
  });

  it.each<[string, LeanOptions | null, string]>([
    ["no lean option", null, dipLine("0")],
    ["a plain build", { ...BOTH, plain: true }, dipLine("0")],
    ["the short layer's switch off", { fades: true, dip: false }, dipLine("0")],
    ["the windows' switch off", { fades: false, dip: true }, dipLine("0")],
    ["a layer that starts before frame 0", BOTH, dipLine("0", { from: "+-4" })],
    ["a ramp that reads the row", BOTH, dipLine("0", { ramp: `${RAMP}*lt(Y,H/2)` })],
    ["a colour other than black or white", BOTH, dipLine("128")],
    ["today's full-length layer", BOTH, dipLine("0").replace(",setpts=PTS+52", "")],
    ["another line", BOTH, "color=c=black:s=64x36:r=30:d=0.550000[dip1]"],
  ])("keeps today's line: %s", (_, lean, line) => {
    expect(dipColourLayer(lean, line)).toBeNull();
  });
});

// The real builder: two clips cut at frame 60 of a 120-frame 1080p timeline, the second coming in over 16 frames.
const OUT = "/out.mp4";
const BOX = "scale=1920:1080:force_original_aspect_ratio=decrease";
const clip = (ref: string, from: number, to: number, extra: Record<string, unknown> = {}) => ({
  kind: "video",
  media_ref: ref,
  timeline_in: from,
  timeline_out: to,
  source_in: 0,
  source_out: to - from,
  ...extra,
});
function pair(kind: TransitionKind, extra: Record<string, unknown> = {}, cut = 60): Timeline {
  return {
    units: "frames",
    canvas: { width: 1920, height: 1080, fps: 30 },
    tracks: [
      {
        id: "v",
        kind: "video",
        z: 0,
        clips: [
          clip("/a.mp4", 0, cut),
          clip("/b.mp4", cut, 120, { transition_in: { kind, duration: 16 }, ...extra }),
        ],
      },
    ],
  } as unknown as Timeline;
}
/** The switches of both masks, with ffmpeg's answer for the incoming clip (opaque and filling its box unless said). */
const answered = (
  lean: LeanOptions = {},
  answer: Partial<LeanProbed> = {},
  box = BOX,
): LeanOptions => ({
  fades: true,
  dip: true,
  probed: new Map([
    [
      `/b.mp4\n${box}`,
      {
        fmt: "yuv420p",
        source: [1920, 1080],
        scaled: [1920, 1080],
        codec: "h264",
        single: false,
        ...answer,
      } as LeanProbed,
    ],
  ]),
  ...lean,
});
const graphOf = (t: Timeline, lean?: LeanOptions) =>
  buildRenderCommand(t, OUT, lean ? { lean } : {}).filterComplex;

const DIPS: readonly TransitionKind[] = ["dip-to-black", "dip-to-white"];
const masks = (graph: string) => ({
  clip: count(graph, CLIP_MASK) > 0,
  dip: count(graph, DIP_MASK) > 0,
});
const fullFrameGeqs = (graph: string) => count(graph, FULL_FRAME_GEQ);
/** Each mask takes one of them away. */
const fewer = (kind: TransitionKind) => (DIPS.includes(kind) ? 2 : 1);
/** A timeline's text as staging builds it: without ffmpeg's answer the transition keeps its geq, and the dip's colour layer, which
 *  needs no answer, is read back from its mask (its text is pinned to staging's below). */
const todays = (t: Timeline) => todaysText(graphOf(t, BOTH));

describe("in the builder", () => {
  it.each(TRANSITION_KINDS)(
    "%s: the window is a one-row mask merged into the picture's alpha, and the graph is otherwise today's lean graph",
    (kind) => {
      const t = pair(kind);
      const plan = buildRenderCommand(t, OUT, { lean: answered() });
      expect(masks(plan.filterComplex)).toEqual({ clip: true, dip: DIPS.includes(kind) });
      expect(fullFrameGeqs(plan.filterComplex)).toBe(fullFrameGeqs(todays(t)) - fewer(kind));
      expect(todaysText(plan.filterComplex)).toBe(todays(t));
      if (!DIPS.includes(kind)) expect(todays(t)).toBe(graphOf(t, BOTH));
      expect(plan.lean).toEqual(buildRenderCommand(t, OUT, { lean: BOTH }).lean);
    },
  );

  it.each<[TransitionKind, string]>([
    ["dip-to-black", "0"],
    ["dip-to-white", "255"],
  ])(
    "%s: the colour layer needs no answer, and read back from its mask it is the text staging writes for this cut",
    (kind, v) => {
      const graph = graphOf(pair(kind), BOTH);
      expect(masks(graph)).toEqual({ clip: false, dip: true });
      // 495cc387's own line for a 16-frame dip at frame 60 of a 30 fps 1080p timeline
      expect(todaysText(graph)).toContain(
        `;color=c=black:s=1920x1080:r=30:d=0.616667,setpts=PTS+51,format=rgba,geq=r='${v}':g='${v}':b='${v}':a='255*clip(2*(T-1.733333)/0.533333,0,1)'[dip1];`,
      );
    },
  );

  it.each(TRANSITION_KINDS)(
    "%s: the first build asks ffmpeg what the incoming picture is, once",
    (kind) => {
      const lean: LeanOptions = { fades: true, dip: true, requests: [] };
      expect(masks(graphOf(pair(kind), lean)).clip).toBe(false);
      expect(lean.requests).toEqual<LeanProbeRequest[]>([
        {
          key: `/b.mp4\n${BOX}`,
          path: "/b.mp4",
          filters: `setsar=1,showinfo,${BOX},showinfo`,
        },
      ]);
    },
  );

  it.each<[string, Record<string, unknown>, Partial<LeanProbed>]>([
    ["a turn", { rotate: 12 }, {}],
    ["a fade", { fade: { in: 10, out: 10 } }, {}],
    ["a glow", { glow: 40 }, {}],
    ["a blend mode", { blend: "screen" }, {}],
    ["a 10-bit source", {}, { fmt: "yuv420p10le" }],
    ["a cover fit", { fit: "cover" }, {}],
    ["bars (a picture narrower than its box)", {}, { scaled: [1440, 1080] }],
  ])("a clip with %s takes the mask too", (_, extra, answer) => {
    const box =
      extra.fit === "cover"
        ? "scale=1920:1080:force_original_aspect_ratio=increase,crop=1920:1080"
        : BOX;
    for (const kind of TRANSITION_KINDS) {
      // a wipe right under a turn, a glow or a blend mode keeps today's open window (below)
      if (kind === "wipe-r" && ("rotate" in extra || "glow" in extra || "blend" in extra)) continue;
      const t = pair(kind, extra);
      const graph = graphOf(t, answered({}, answer, box));
      expect(masks(graph), kind).toEqual({ clip: true, dip: DIPS.includes(kind) });
      expect(fullFrameGeqs(graph), kind).toBe(fullFrameGeqs(todays(t)) - fewer(kind));
      expect(todaysText(graph), kind).toBe(todays(t));
    }
  });

  it("a clip whose lead-in starts before the timeline does takes the mask from before frame 0", () => {
    for (const kind of TRANSITION_KINDS) {
      const t = pair(kind, {}, 4);
      const graph = graphOf(t, answered());
      expect(masks(graph), kind).toEqual({ clip: true, dip: DIPS.includes(kind) });
      expect(graph, kind).toContain(",setpts=PTS-4,format=yuva420p,geq=lum=0:a=");
      expect(todaysText(graph), kind).toBe(todays(t));
    }
  });

  // Review of art-daddy/artdaddy#296 (F1): a contained recording that changes its frame size mid-stream (16:9, then square) has transparent bars
  // on the frames after the change only, wherever the export seeks. The graph cannot depend on the size ffmpeg read on one frame: the same text
  // for every answer, its merge keeping the bars' alpha (darken) instead of putting the mask in their place (alphamerge). The frames are the
  // smoke's (leanTransitions.smoke.e2e.ts, a recording that changes size before the seek and inside the window).
  it("a contained clip takes the same mask whatever size its picture arrives at, and keeps the bars' alpha", () => {
    for (const kind of TRANSITION_KINDS) {
      const t = pair(kind);
      const graph = graphOf(t, answered());
      for (const scaled of [
        [1440, 1080],
        [1080, 1080],
        [1920, 810],
      ] as [number, number][])
        expect(graphOf(t, answered({}, { scaled })), `${kind} ${scaled.join("x")}`).toBe(graph);
      expect(count(graph, CLIP_MASK), kind).toBe(1);
      expect(graph, kind).not.toMatch(/\[xfmask\d+\]alphamerge/);
      expect(todaysText(graph), kind).toBe(todays(t));
    }
  });

  it.each<[string, Record<string, unknown>, Partial<LeanProbed>]>([
    ["an opacity", { opacity: 0.72 }, {}],
    [
      "an opacity curve",
      {
        opacity: [
          { t: 0, v: 0.3 },
          { t: 30, v: 1 },
        ],
      },
      {},
    ],
    ["a speed", { speed: 1.5 }, {}],
    ["a source with alpha", {}, { fmt: "yuva420p" }],
    ["a PNG file with an opaque first frame", {}, { fmt: "rgb24", codec: "png" }],
    ["a ProRes file with an opaque first frame", {}, { fmt: "yuv422p10le", codec: "prores" }],
    [
      "a zoom",
      {
        fit: "cover",
        transform: {
          position: { x: 0.5, y: 0.5 },
          scale: [
            { t: 0, v: 1 },
            { t: 60, v: 1.3 },
          ],
        },
      },
      {},
    ],
    ["a grain", { effects: [{ type: "grain", params: { grain: 20 } }] }, {}],
    ["a custom effect", { effects: [{ type: "custom", params: { filter: "tmix=frames=2" } }] }, {}],
  ])("a clip with %s keeps today's geq, byte for byte", (_, extra, answer) => {
    for (const kind of TRANSITION_KINDS) {
      const t = pair(kind, extra);
      const graph = graphOf(t, answered({}, answer));
      expect(masks(graph).clip, kind).toBe(false);
      // the dip's colour layer does not depend on the clip
      expect(todaysText(graph), kind).toBe(todays(t));
    }
  });

  it("a wipe right that keeps today's open window (a turn) keeps today's geq", () => {
    const t = pair("wipe-r", { rotate: 12 });
    expect(graphOf(t, answered())).toBe(graphOf(t, BOTH));
  });

  it("a plain build, or either switch off, is today's text", () => {
    for (const kind of TRANSITION_KINDS) {
      const t = pair(kind);
      expect(graphOf(t, answered({ plain: true })), kind).toBe(graphOf(t));
      expect(graphOf(t, answered({ fades: false })), kind).toBe(
        graphOf(t, { fades: false, dip: true }),
      );
      const dipOff = graphOf(t, answered({ dip: false }));
      expect(masks(dipOff), kind).toEqual({ clip: true, dip: false });
      expect(todaysText(dipOff), kind).toBe(graphOf(t, { fades: true, dip: false }));
    }
  });
});
