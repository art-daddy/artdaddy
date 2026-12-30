// Fix 1 in the real builder (Phase 3a): which clips take the exact mask stream, which keep 0.27.0's per-pixel geq and why, and that "off" is 0.27.0 byte for byte.
// The pixels themselves are proved against real ffmpeg by the sweep harness (framemd5 of the picture before the encoder, flag off against on); these tests pin the
// decision and the graph.
import { describe, expect, it } from "vitest";
import type { ExportOptions } from "./exportOptions";
import type { Timeline } from "./model";
import { buildLeanRenderCommand, buildRenderCommand, type RenderPlan } from "./render";
import { LEAN_FIXES, LEAN_KEPT_REASONS, LeanTally, mergeLeanRecords } from "./leanRecord";
import {
  LEAN_MAX_MASK_BOXES,
  LEAN_MAX_MASK_CHARS,
  leanZoomMask,
  preAlphaIsLeanSafe,
} from "./leanZoom";
import { COMPILED_FLAG_DEFAULTS, EXPORT_FLAG_NAMES } from "../api/exportFlags";
import {
  LEAN_FLAG_NAMES,
  type LeanMaskBudget,
  type LeanOptions,
  type LeanProbed,
} from "./leanOptions";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

const timeline = (tracks: Any[], canvas = { width: 1920, height: 1080, fps: 30 }): Timeline =>
  ({ canvas, tracks }) as Timeline;

/** A Ken-Burns cover zoom, the shape the corpus test freezes: 1.0 to 1.2 over the clip. */
function zoomClip(seconds: number, extra: Record<string, unknown> = {}) {
  return {
    media_ref: "/a.mp4",
    source_in: 0,
    source_out: seconds,
    timeline_in: 0,
    timeline_out: seconds,
    fit: "cover",
    transform: {
      position: { x: 0.5, y: 0.5 },
      scale: [
        { t: 0, v: 1 },
        { t: seconds, v: 1.2 },
      ],
    },
    ...extra,
  };
}
const oneClip = (seconds = 2, extra: Record<string, unknown> = {}) =>
  timeline([{ id: "v", kind: "video", z: 0, clips: [zoomClip(seconds, extra)] }]);

const OUT = "/out.mp4";
const PRESCALE = "scale=w=2304:h=1296:force_original_aspect_ratio=increase:force_divisible_by=2";
const probed = (fmt = "yuv420p", more: Partial<LeanProbed> = {}): LeanProbed => ({
  fmt,
  source: [1920, 1080],
  scaled: [2304, 1296],
  codec: "h264",
  single: false,
  ...more,
});
const key = `/a.mp4\n${PRESCALE}`;
const withProbe = (fmt?: string, zoom = true, more: Partial<LeanProbed> = {}): LeanOptions => ({
  zoom,
  probed: new Map([[key, probed(fmt, more)]]),
});

/** The size the mask of the probe above was drawn for: the merge takes it only where the picture has this size (art-daddy/backlog#965). */
const FITS = "eq(w,2304)*eq(h,1296)";
/** Clip `i`'s mask taken out of a lean graph again: the split's branch that reads the picture's size, the mask stream, the scale that fits the mask to that
 *  size, the merge (and the darken a glow over grain or custom text merges through), and the `enable` that keeps today's aperture `geq` off at the mask's
 *  size. Each must be there exactly as written; what is left is today's graph when the mask was the only thing the lean path changed. */
function unmask(fc: string, i = 0): string {
  const fits = String.raw`eq\(w,(\d+)\)\*eq\(h,(\d+)\)`;
  const mask =
    String.raw`color=c=white:s=(\d+)x(\d+):[^[]*\[leanmask${i}\];` +
    String.raw`\[leanref${i}\]trim=end_frame=1\[leansize${i}\];\[leanmask${i}\]\[leansize${i}\]scale=w=rw:h=rh\[leanfit${i}\];` +
    String.raw`\[leanpic${i}\]\[leanfit${i}\]alphamerge=enable='${fits}'`;
  const plain = new RegExp(String.raw`,split=2\[leanpic${i}\]\[leanref${i}\];${mask},`);
  // a darken merge splits the picture three ways that meet again, so its split stands after them (render.splitOrder.test.ts)
  const darkened = new RegExp(
    String.raw`\[leanhead${i}\];${mask}\[leanmasked${i}\];\[leanhead${i}\]split=3\[leanpic${i}\]\[leankeep${i}\]\[leanref${i}\];` +
      String.raw`\[leankeep${i}\]\[leanmasked${i}\]blend=c3_mode=darken,`,
  );
  const merge = darkened.test(fc) ? darkened : plain;
  const m = merge.exec(fc);
  if (!m) throw new Error(`no size-safe mask merge for clip ${i}`);
  const [, width, height, fitW, fitH] = m;
  // the merge takes the mask at the size it was drawn for
  expect([fitW, fitH]).toEqual([width, height]);
  const gate = `:enable='not(eq(w,${width})*eq(h,${height}))'`;
  const rest = fc.replace(merge, ",");
  expect(
    rest.split(gate).length - 1,
    "today's aperture geq is there once, off at the mask's size",
  ).toBe(1);
  return rest.replace(gate, "");
}

describe("leanRecord", () => {
  it("the six lean switches are the names lane L2 released, in the agreed order, each one a real flag that is compiled ON (disable-only)", () => {
    expect(LEAN_FIXES.map((fix) => LEAN_FLAG_NAMES[fix])).toEqual([
      "lean_zoom",
      "lean_fades",
      "lean_dip",
      "lean_stills",
      "lean_grade",
      "lean_decoders",
    ]);
    for (const fix of LEAN_FIXES) {
      expect(EXPORT_FLAG_NAMES).toContain(LEAN_FLAG_NAMES[fix]);
      expect(COMPILED_FLAG_DEFAULTS[LEAN_FLAG_NAMES[fix]]).toBe(true);
    }
  });

  it("lists are distinct, in list order, and only closed words", () => {
    const tally = new LeanTally();
    tally.kept("error");
    tally.kept("see_through");
    tally.kept("see_through");
    tally.ran("zoom");
    tally.ran("zoom");
    expect(tally.record()).toEqual({ ran: ["zoom"], kept: ["see_through", "error"] });
    expect(tally.counts().kept.see_through).toBe(2);
    const merged = mergeLeanRecords([
      tally.record(),
      undefined,
      { ran: ["decoders", "zoom"], kept: ["flag_off"] },
    ]);
    expect(merged).toEqual({
      ran: ["zoom", "decoders"],
      kept: ["see_through", "flag_off", "error"],
    });
    for (const w of merged.ran) expect(LEAN_FIXES).toContain(w);
    for (const w of merged.kept) expect(LEAN_KEPT_REASONS).toContain(w);
  });
});

describe("fix 1: the builder", () => {
  it("without the lean option the plan is 0.27.0's and carries no lean record", () => {
    const plan = buildRenderCommand(oneClip(), OUT);
    expect(plan.lean).toBeUndefined();
    expect(plan.filterComplex).toContain("gte(X,(W-");
    expect(plan.filterComplex).not.toContain("alphamerge");
  });

  it("with the switch off the graph and the command are byte-identical, and the clip is counted as kept: flag_off", () => {
    const base = buildRenderCommand(oneClip(), OUT);
    const off = buildRenderCommand(oneClip(), OUT, { lean: { zoom: false } });
    expect(off.filterComplex).toBe(base.filterComplex);
    expect(off.args).toEqual(base.args);
    expect(off.lean).toEqual({ ran: [], kept: ["flag_off"] });
  });

  it("with the switch on it first asks ffmpeg what size the picture is, and meanwhile keeps today's graph (counted as unknown)", () => {
    const base = buildRenderCommand(oneClip(), OUT);
    const lean: LeanOptions = { zoom: true, requests: [] };
    const asked = buildRenderCommand(oneClip(), OUT, { lean });
    expect(asked.filterComplex).toBe(base.filterComplex);
    expect(lean.requests).toHaveLength(1);
    expect(lean.requests![0]).toEqual({
      key,
      path: "/a.mp4",
      filters: `setsar=1,showinfo,${PRESCALE},showinfo`,
    });
    expect(asked.lean).toEqual({ ran: [], kept: ["unknown_source"] });
  });

  it("with the answer it takes the mask: alphamerge right after the picture's alpha plane exists, today's geq only off the mask's size, nothing else moved", () => {
    const base = buildRenderCommand(oneClip(), OUT);
    const plan = buildRenderCommand(oneClip(), OUT, { lean: withProbe() });
    const fc = plan.filterComplex;
    expect(plan.lean).toEqual({ ran: ["zoom"], kept: [] });
    expect(fc).toMatch(
      /,format=yuva420p,split=2\[leanpic0\]\[leanref0\];color=c=white:s=2304x1296:r=30:d=[\d.]+,format=gray/,
    );
    expect(fc).toContain(
      `,setpts=PTS+0[leanmask0];[leanref0]trim=end_frame=1[leansize0];[leanmask0][leansize0]scale=w=rw:h=rh[leanfit0];` +
        `[leanpic0][leanfit0]alphamerge=enable='${FITS}',geq=`,
    );
    // today's aperture geq, in its place before the zoom, runs only where the picture is not the size the mask was drawn for
    expect(fc).toMatch(
      /a='alpha\(X,Y\)\*gte\(X,\(W-[^']*':enable='not\(eq\(w,2304\)\*eq\(h,1296\)\)',scale=w='max\(2,round\(/,
    );
    // everything that is not the mask is the same text: take the mask out and the two graphs are equal
    expect(unmask(fc)).toBe(base.filterComplex);
  });

  it("a see-through source (alpha) keeps today's graph, counted as see_through; an unknown format as unknown_source", () => {
    const base = buildRenderCommand(oneClip(), OUT);
    const alpha = buildRenderCommand(oneClip(), OUT, { lean: withProbe("rgba") });
    expect(alpha.filterComplex).toBe(base.filterComplex);
    expect(alpha.lean).toEqual({ ran: [], kept: ["see_through"] });
    const palette = buildRenderCommand(oneClip(), OUT, { lean: withProbe("pal8") });
    expect(palette.filterComplex).toBe(base.filterComplex);
    expect(palette.lean).toEqual({ ran: [], kept: ["unknown_source"] });
  });

  // Review of art-daddy/artdaddy#296 (round 2): a PNG or ProRes join can turn half see-through after an opaque first frame, and `alphamerge` would put the
  // aperture's 255 in place of that alpha. Only a file shown to be opaque throughout takes the mask: a single picture, or a codec that never brings alpha in.
  it("a file whose codec can bring alpha in after an opaque first frame keeps today's graph, counted as unknown_source", () => {
    const base = buildRenderCommand(oneClip(), OUT);
    for (const more of [
      { codec: "png" },
      { codec: "prores" },
      { codec: "qtrle" },
      { codec: null },
    ] as Partial<LeanProbed>[]) {
      const plan = buildRenderCommand(oneClip(), OUT, { lean: withProbe("rgb24", true, more) });
      expect(plan.filterComplex, String(more.codec)).toBe(base.filterComplex);
      expect(plan.lean, String(more.codec)).toEqual({ ran: [], kept: ["unknown_source"] });
    }
    for (const [fmt, more] of [
      ["yuv420p10le", { codec: "hevc" }],
      ["rgb24", { codec: "png", single: true }],
    ] as [string, Partial<LeanProbed>][])
      expect(
        buildRenderCommand(oneClip(), OUT, { lean: withProbe(fmt, true, more) }).lean,
        JSON.stringify(more),
      ).toEqual({ ran: ["zoom"], kept: [] });
  });

  it("shapes the proof does not cover keep today's graph, counted as not_proven", () => {
    for (const extra of [{ speed: 2 }, { flip: { h: true } }]) {
      const t = oneClip(2, extra);
      const base = buildRenderCommand(t, OUT);
      const plan = buildRenderCommand(t, OUT, { lean: withProbe() });
      expect(plan.filterComplex, JSON.stringify(extra)).toBe(base.filterComplex);
      expect(plan.lean?.ran, JSON.stringify(extra)).toEqual([]);
    }
  });

  // art-daddy/backlog#276: a photo that turns while it zooms kept the per-pixel geq on every frame. The turn runs after the alpha stage, on the
  // masked picture, so it takes the mask like any zoom; its pixels are proved against today's geq in rotatedPhotos.smoke.e2e.ts.
  it("a clip that turns while it zooms takes the mask, and the turn runs on the masked picture: nothing else in the graph moved", () => {
    for (const rotate of [
      10,
      [
        { t: 0, v: 4 },
        { t: 2, v: -2 },
      ],
    ]) {
      const t = oneClip(2, { rotate });
      const base = buildRenderCommand(t, OUT);
      const plan = buildRenderCommand(t, OUT, { lean: withProbe() });
      const fc = plan.filterComplex;
      expect(plan.lean, JSON.stringify(rotate)).toEqual({ ran: ["zoom"], kept: [] });
      expect(fc).toMatch(
        /\[leanpic0\]\[leanfit0\]alphamerge=enable='[^']*',geq=[^;]*:enable='not\([^']*\)',null\[turn0\];/,
      );
      expect(unmask(fc)).toBe(base.filterComplex);
    }
  });

  // art-daddy/backlog#739: a video that zoomed under a glow kept the per-pixel geq on every frame, and its export crawled. The bloom runs before the
  // alpha stage, on the opaque picture, so the mask merges with the bloom's output. A ROUTE CHECK: it reads the graph and proves which route the
  // plan takes, not its pictures; the pictures (old route against new, frame for frame) and the time are the outcome guards of glowZoom.smoke.e2e.ts.
  it("route: a clip that zooms under a glow takes the mask after the bloom: nothing else in the graph moved", () => {
    for (const extra of [
      { glow: { amount: 40 } },
      // the card's clips: a glow and a vignette from the effects list
      {
        effects: [
          { type: "glow", params: { intensity: 14, opacity: 0.18 } },
          { type: "vignette", params: { vignette: 0.12 } },
        ],
      },
      { glow: 30, rotate: 10 },
      { glow: { amount: 40, opacity: 0.4 }, fade: { in: 9, out: 9 } },
    ]) {
      const what = JSON.stringify(extra);
      const t = oneClip(2, extra);
      const base = buildRenderCommand(t, OUT).filterComplex;
      const plan = buildRenderCommand(t, OUT, { lean: withProbe() });
      const fc = plan.filterComplex;
      expect(plan.lean?.ran, what).toEqual(["zoom"]);
      expect(plan.lean?.kept, what).not.toContain("not_proven");
      expect(fc, what).toMatch(
        /\[g0a\]\[g0bl\]blend=c0_mode=screen:c0_opacity=[\d.]+\[g0o\];\[g0o\]format=yuva420p,split=2\[leanpic0\]\[leanref0\];color=c=white:/,
      );
      // the lean graph without its mask is today's graph: the bloom, the alpha steps after it, the aperture, the turn and the zoom are the same text
      expect(unmask(fc), what).toBe(base);
    }
  });

  it("a plain build (the person's Try again after a failure) keeps today's graph whatever the switches say, and counts nothing", () => {
    const base = buildRenderCommand(oneClip(), OUT);
    const plan = buildRenderCommand(oneClip(), OUT, { lean: { ...withProbe(), plain: true } });
    expect(plan.filterComplex).toBe(base.filterComplex);
    expect(plan.args).toEqual(base.args);
    expect(plan.lean).toEqual({ ran: [], kept: [] });
  });

  it("a look (frame window) and the audio pass never take a lean path", () => {
    const plan = buildRenderCommand(oneClip(), OUT, { lean: withProbe() }, { frame: 10 });
    expect(plan.filterComplex).toContain("gte(X,(W-");
    expect(plan.lean).toBeUndefined();
  });

  it("a clip with a crossfade keeps its alpha steps AFTER the mask, in the order 0.27.0 ran them", () => {
    const t = timeline([
      {
        id: "v",
        kind: "video",
        z: 0,
        clips: [
          { media_ref: "/b.mp4", source_in: 0, source_out: 2, timeline_in: 0, timeline_out: 2 },
          zoomClip(2, {
            media_ref: "/a.mp4",
            timeline_in: 2,
            timeline_out: 4,
            transition_in: { kind: "crossfade", duration: 0.5 },
          }),
        ],
      },
    ]);
    const plan = buildRenderCommand(t, OUT, { lean: withProbe() });
    const fc = plan.filterComplex;
    expect(plan.lean?.ran).toEqual(["zoom"]);
    const after = fc.split(/alphamerge=enable='[^']*',/)[1];
    expect(after.indexOf("geq=")).toBeGreaterThan(-1);
    expect(after.indexOf("geq=")).toBeLessThan(after.indexOf("scale=w='max(2"));
    // the crossfade's geq, then today's aperture geq (off at the mask's size), then the zoom: 0.27.0's order, and nothing else moved
    const zoomAt = after.indexOf("scale=w='max(2");
    expect(after.slice(0, zoomAt).split("geq=")).toHaveLength(3);
    expect(after.slice(0, zoomAt)).toMatch(/:enable='not\([^']*\)',$/);
    const zoomed = /\[leanpic(\d+)\]/.exec(fc)![1];
    expect(unmask(fc, Number(zoomed))).toBe(buildRenderCommand(t, OUT).filterComplex);
  });

  it("a long, slowly changing zoom stays inside the budget or keeps today's graph, never an enormous graph", () => {
    const plan = buildRenderCommand(oneClip(600), OUT, { lean: withProbe() });
    const drawboxes = (plan.filterComplex.match(/drawbox=/g) ?? []).length;
    expect(drawboxes).toBeLessThanOrEqual(LEAN_MAX_MASK_BOXES);
    if (plan.lean?.ran.length === 0) expect(plan.lean.kept).toContain("over_budget");
  });

  it("on the streamed engine each part is built with the lean paths, the mask is stamped in project time, and the plan's record is their union", () => {
    const t = oneClip(70);
    const plan = buildRenderCommand(t, OUT, { engine: "partition-pipes-v1", lean: withProbe() });
    const graphs = plan.assFiles.filter((f) => f.name.endsWith(".ffgraph")).map((f) => f.content);
    const text = [plan.filterComplex, ...graphs].join("\n");
    expect(plan.lean).toEqual({ ran: ["zoom"], kept: [] });
    expect(text.match(/alphamerge/g)!.length).toBeGreaterThanOrEqual(2);
    expect(text).toContain(",setpts=PTS+0[leanmask0]");
    expect(text).toContain(",setpts=PTS+1050[leanmask0]");
    expect(plan.steps).toHaveLength(2);
  });
});

describe("fix 1: the decision, one clip at a time", () => {
  const base = {
    path: "/a.mp4",
    preScale: PRESCALE,
    widthExpr:
      "((max(2,round(1000/2)*2))/(max((max(2,round(1000/2)*2))/W,(max(2,round(300/2)*2))/H)))",
    heightExpr:
      "((max(2,round(300/2)*2))/(max((max(2,round(1000/2)*2))/W,(max(2,round(300/2)*2))/H)))",
    fps: 30,
    from: 0,
    to: 30,
    unproven: false,
    glow: false,
  };
  const run = (lean: LeanOptions, over: Partial<typeof base> & { unproven?: boolean } = {}) => {
    const tally = new LeanTally();
    const budget = { chars: 0, boxes: 0, glowChars: 0, glowBoxes: 0 };
    const mask = leanZoomMask({ lean, tally, budget, ...base, ...over });
    return { mask, record: tally.record(), budget };
  };

  it("only ever answers with a mask or null, and every refusal is a closed word", () => {
    const cases: Array<[LeanOptions, Partial<typeof base>]> = [
      [{ zoom: false }, {}],
      [{ zoom: true }, { unproven: true }],
      [{ zoom: true }, {}],
      [withProbe("rgba"), {}],
      [withProbe("pal8"), {}],
      [withProbe(), { widthExpr: "sin(T)" }],
      [withProbe(), { to: 0 }],
      [withProbe(), {}],
    ];
    for (const [lean, over] of cases) {
      const { mask, record } = run(lean, over);
      for (const w of record.kept) expect(LEAN_KEPT_REASONS).toContain(w);
      expect(mask === null || record.ran.includes("zoom")).toBe(true);
      expect(mask !== null && record.kept.length > 0).toBe(false);
    }
  });

  it("counts an expression it cannot read as error, and a spent budget as over_budget", () => {
    expect(run(withProbe(), { widthExpr: "sin(T)" }).record.kept).toEqual(["error"]);
    const tally = new LeanTally();
    const budget = { chars: 0, boxes: LEAN_MAX_MASK_BOXES, glowChars: 0, glowBoxes: 0 };
    const mask = leanZoomMask({ lean: withProbe(), tally, budget, ...base });
    expect(mask).toBeNull();
    expect(tally.record().kept).toEqual(["over_budget"]);
  });

  it("charges the budget for what it emits", () => {
    const { mask, budget } = run(withProbe());
    expect(mask).not.toBeNull();
    expect(budget.chars).toBe(mask!.text.length);
    expect(budget.boxes).toBe(mask!.boxes);
  });

  it("names the size it drew the mask for, the one the merge checks each picture against (art-daddy/backlog#965)", () => {
    const { mask } = run(withProbe());
    expect(mask).toMatchObject({ width: 2304, height: 1296 });
    expect(mask!.text.startsWith(`color=c=white:s=${mask!.width}x${mask!.height}:`)).toBe(true);
  });
});

describe("fix 1: shapes where the mask would change the picture keep today's geq (review of 14 Nov)", () => {
  const todays = (extra: Record<string, unknown>) => buildRenderCommand(oneClip(2, extra), OUT);
  const lean = (extra: Record<string, unknown>) =>
    buildRenderCommand(oneClip(2, extra), OUT, { lean: withProbe() });

  it.each<[string, Record<string, unknown>]>([
    [
      "a chroma key: chromakey writes the alpha plane that alphamerge would replace",
      { effects: [{ type: "chroma", params: { color: "#00FF00" } }] },
    ],
    [
      "a custom colorkey effect",
      { effects: [{ type: "custom", params: { expr: "colorkey=0x00FF00:0.3:0.1" } }] },
    ],
    [
      "a custom crop: the picture's size changes after the probe measured it",
      { effects: [{ type: "custom", params: { expr: "crop=iw/2:ih/2" } }] },
    ],
    [
      "a custom chain of two filters that starts with an allowed one",
      { effects: [{ type: "custom", params: { expr: "eq=contrast=1.2,pad=2400:1400" } }] },
    ],
    [
      "a constant opacity below 1: the opacity mixer changes the pixel format in front of the zoom scale",
      { opacity: 0.5 },
    ],
  ])("%s", (_what, extra) => {
    const plan = lean(extra);
    expect(plan.filterComplex).toBe(todays(extra).filterComplex);
    expect(plan.lean).toEqual({ ran: [], kept: ["not_proven"] });
  });

  // art-daddy/backlog#867: a glowing zoom over a filter that can write the alpha plane kept the per-pixel geq, because the mask's alphamerge
  // REPLACES that plane, which the bloom carries (grain's noise grains it, a custom tmix can dim it). Its mask now merges through a darken
  // blend that keeps the alpha it carries inside the aperture and clears it outside, as the geq's 0-or-1 multiply does. A ROUTE CHECK: the
  // pictures (the geq's against the mask's, bit for bit, and the plain merge's differing) are the outcome guards of glowZoom.smoke.e2e.ts.
  it.each<[string, Record<string, unknown>]>([
    [
      "a legacy glow over grain: noise grains the alpha plane too",
      { glow: 30, effects: [{ type: "grain", params: { grain: 10 } }] },
    ],
    [
      "a glow from the effects list over a custom noise filter that grains every plane",
      {
        effects: [
          { type: "custom", params: { expr: "noise=alls=8:allf=t" } },
          { type: "glow", params: { intensity: 14, opacity: 0.18 } },
        ],
      },
    ],
    [
      "a glow over a custom tmix that halves the alpha plane alone (review of art-daddy/artdaddy#228, round 2)",
      {
        effects: [
          { type: "custom", params: { expr: "tmix=frames=2:planes=8:scale=0.25" } },
          { type: "glow", params: { intensity: 30, opacity: 0.3 } },
        ],
      },
    ],
    [
      "a glow over a custom gblur: custom text is not the builder's, whatever filter it names",
      { glow: 30, effects: [{ type: "custom", params: { expr: "gblur=sigma=2" } }] },
    ],
  ])("route: %s takes the mask through the darken merge that keeps that alpha", (what, extra) => {
    const base = todays(extra).filterComplex;
    const plan = lean(extra);
    const fc = plan.filterComplex;
    expect(plan.lean, what).toEqual({ ran: ["zoom"], kept: [] });
    expect(fc, what).toMatch(/\[g0o\]format=yuva420p\[leanhead0\];color=c=white:/);
    expect(fc, what).toMatch(
      /\[leanpic0\]\[leanfit0\]alphamerge=enable='[^']*'\[leanmasked0\];\[leanhead0\]split=3\[leanpic0\]\[leankeep0\]\[leanref0\];\[leankeep0\]\[leanmasked0\]blend=c3_mode=darken,/,
    );
    // the lean graph without its mask, merge and darken is today's graph: nothing else in the graph moved
    expect(unmask(fc), what).toBe(base);
  });

  // A route check (which effects take the mask); the glow's pictures are the outcome guards of glowZoom.smoke.e2e.ts. Grain takes the mask
  // although its noise grains the alpha plane too (leanZoom.ts, PRE_ALPHA_SAFE): without a glow its mask replaces that grained alpha (the
  // plain merge since Phase 3a); under a glow it merges through the darken blend that keeps it (the test above).
  it("walks every effect type the builder knows: only the ones that leave size, alpha and format alone take the mask", () => {
    const effects: Array<[string, Record<string, unknown>, boolean]> = [
      ["blur", { radius: 3 }, true],
      ["denoise", { strength: 3 }, true],
      ["sharpen", { sharpness: 1 }, true],
      ["grain", { grain: 10 }, true],
      ["vignette", { vignette: 0.4 }, true],
      ["motion", { frames: 3 }, true],
      ["clarity", { clarity: 0.5, dehaze: 0.3 }, true],
      ["chroma", { color: "#00FF00" }, false],
      ["glow", { intensity: 14, opacity: 0.18 }, true],
      ["custom", { expr: "hue=s=2" }, false],
    ];
    for (const [type, params, takes] of effects) {
      const plan = lean({ effects: [{ type, params }] });
      expect(plan.lean?.ran.includes("zoom"), type).toBe(takes);
      // without a glow every mask is the plain merge staging draws, over grain too (its pictures are staging's)
      expect(plan.filterComplex, type).not.toContain("blend=c3_mode=darken");
      if (!takes)
        expect(plan.filterComplex, type).toBe(
          todays({ effects: [{ type, params }] }).filterComplex,
        );
    }
  });

  // Under a glow a clip takes the mask wherever it takes it without one. Where the builder wrote every filter before it and knows each keeps an
  // opaque alpha plane opaque (render.ts, `effectFilters`; glowZoom.smoke.e2e.ts renders each against the geq) the mask replaces that plane, as
  // #739 merged it; where one can write alpha (grain's noise; custom text, which is not the builder's even when it names an allowed filter) it
  // merges through the darken blend that keeps the alpha the bloom carries (art-daddy/backlog#867). A chroma key and a filter off the
  // allow-list keep the geq, as they do without a glow.
  it("walks every effect type the builder knows under a glow: the mask where it is taken without one, the darken merge where alpha can arrive written", () => {
    const effects: Array<[string, Record<string, unknown>, "mask" | "carry" | "geq"]> = [
      ["blur", { radius: 3 }, "mask"],
      ["denoise", { strength: 3 }, "mask"],
      ["sharpen", { sharpness: 1 }, "mask"],
      ["grain", { grain: 10 }, "carry"],
      ["vignette", { vignette: 0.4 }, "mask"],
      ["motion", { frames: 3 }, "mask"],
      ["clarity", { clarity: 0.5, dehaze: 0.3 }, "mask"],
      ["chroma", { color: "#00FF00" }, "geq"],
      ["custom", { expr: "eq=contrast=1.1" }, "carry"],
      ["custom", { expr: "hue=s=2" }, "geq"],
    ];
    for (const [type, params, route] of effects) {
      const what = `${type} ${JSON.stringify(params)}`;
      const extra = {
        effects: [
          { type, params },
          { type: "glow", params: { intensity: 14, opacity: 0.18 } },
        ],
      };
      const plan = lean(extra);
      expect(plan.lean?.ran.includes("zoom"), what).toBe(route !== "geq");
      expect(plan.filterComplex.includes("blend=c3_mode=darken"), what).toBe(route === "carry");
      if (route === "geq") expect(plan.filterComplex, what).toBe(todays(extra).filterComplex);
    }
  });

  it("a clip with every grade knob set takes the mask: a grade's filters keep the size and an opaque alpha, whatever its values", () => {
    const color = {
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
    };
    const plan = lean({ color });
    expect(plan.filterComplex).toContain("colorbalance=");
    expect(plan.filterComplex).toContain("vibrance=");
    expect(plan.lean).toEqual({ ran: ["zoom"], kept: [] });
  });
});

describe("preAlphaIsLeanSafe", () => {
  it("accepts one named allowed filter each, with quoted commas inside an option, and an empty stage", () => {
    expect(preAlphaIsLeanSafe([])).toBe(true);
    expect(
      preAlphaIsLeanSafe([
        "exposure=exposure=0.2000",
        "eq=brightness=0.0500:contrast=1.1000",
        "curves=master='0/0 0.2/0.3 0.8/0.7 1/1'",
        "vignette=angle=0.4712",
        "vibrance=intensity=0.3000:threads=1",
        "lut3d=file=C\\:/luts/a.cube",
      ]),
    ).toBe(true);
  });

  it("refuses a filter that writes alpha or can resize, a chain, a label, and anything it does not know", () => {
    for (const text of [
      "chromakey=0x00FF00:0.3000:0.1000:threads=1",
      "colorkey=0x00FF00:0.3:0.1",
      "crop=iw/2:ih/2",
      "scale=100:100",
      "pad=2400:1400",
      "format=rgba",
      "eq=contrast=1.2,pad=2400:1400",
      "eq=contrast=1.2;scale=1:1",
      "eq=contrast=1.2[x]",
      "unknownfilter=1",
      "",
    ])
      expect(preAlphaIsLeanSafe(["eq=gamma=1.0000", text]), text).toBe(false);
  });
});

describe("fix 1: a retry and the mask budget", () => {
  it("a plain build keeps today's graph and counts nothing, whatever the switches say (the Try again path of buildLeanRenderCommand)", async () => {
    const base = buildRenderCommand(oneClip(), OUT);
    const plan = await buildLeanRenderCommand(
      { runner: { run: async () => ({ code: 1, stdout: "", stderr: "" }) } },
      oneClip(),
      OUT,
      { lean: { plain: true, zoom: true } },
    );
    expect(plan.filterComplex).toBe(base.filterComplex);
    expect(plan.lean).toEqual({ ran: [], kept: [] });
  });

  it("the parts of a streamed export spend ONE mask budget: later parts keep geq once it is gone, and a rebuilt part gives back what its first build spent", () => {
    const clips = [0, 1, 2, 3].map((i) => ({
      ...zoomClip(70),
      timeline_in: i * 70,
      timeline_out: (i + 1) * 70,
    }));
    const t = timeline([{ id: "v", kind: "video", z: 0, clips }]);
    const one = buildRenderCommand(
      timeline([{ id: "v", kind: "video", z: 0, clips: [zoomClip(70)] }]),
      OUT,
      { lean: withProbe() },
    );
    const boxesPerClip = (one.filterComplex.match(/drawbox=/g) ?? []).length;
    expect(boxesPerClip).toBeGreaterThan(50);
    // room for a little more than one clip's boxes: the first part takes its mask, the later ones cannot
    const budget = {
      chars: 0,
      boxes: LEAN_MAX_MASK_BOXES - Math.ceil(boxesPerClip * 1.5),
      glowChars: 0,
      glowBoxes: 0,
    };
    const plan = buildRenderCommand(t, OUT, {
      engine: "partition-pipes-v1",
      lean: { ...withProbe(), budget },
    });
    const drawn = plan.assFiles
      .filter((f) => f.name.endsWith(".ffgraph"))
      .reduce((n, f) => n + (f.content.match(/drawbox=/g) ?? []).length, 0);
    expect(drawn).toBeGreaterThan(0);
    expect(drawn).toBeLessThanOrEqual(Math.ceil(boxesPerClip * 1.5));
    expect(plan.lean?.ran).toEqual(["zoom"]);
    expect(plan.lean?.kept).toContain("over_budget");
  });
});

// Review of art-daddy/artdaddy#228, round 2: staging never gave a glowing zoom a mask, so every mask a zoom without a glow took was the room
// staging gave it; a glowing zoom that newly takes one must take only what those leave, wherever it stands. Route checks (which clip takes the
// mask); glowZoom.smoke.e2e.ts renders the grain-only zoom that would otherwise change its pictures.
describe("art-daddy/backlog#739: a glowing zoom's mask takes only the room the zooms without a glow leave", () => {
  const fresh = (): LeanMaskBudget => ({ chars: 0, boxes: 0, glowChars: 0, glowBoxes: 0 });
  const graphsOf = (plan: RenderPlan): string =>
    [
      plan.filterComplex,
      ...plan.assFiles.filter((f) => f.name.endsWith(".ffgraph")).map((f) => f.content),
    ].join("\n");
  const masksIn = (plan: RenderPlan): number =>
    (graphsOf(plan).match(/\[leanpic\d+\]\[leanfit\d+\]alphamerge/g) ?? []).length;
  /** The masks merged with a bloom's output: a glowing clip's. */
  const bloomedIn = (plan: RenderPlan): number =>
    (
      graphsOf(plan).match(/\[g\d+o\]format=yuva420p(?:,split=2\[leanpic\d+\]|\[leanhead\d+\])/g) ??
      []
    ).length;
  /** The plan with room for every mask, and the plan (and its budget) with one character, or one box, less than those masks take. */
  const roomyAndTight = (t: Timeline, short: "chars" | "boxes", options: ExportOptions = {}) => {
    const roomy = fresh();
    const wide = buildRenderCommand(t, OUT, {
      ...options,
      lean: { ...withProbe(), budget: roomy },
    });
    const tight = fresh();
    tight[short] =
      (short === "chars" ? LEAN_MAX_MASK_CHARS : LEAN_MAX_MASK_BOXES) -
      (short === "chars" ? roomy.chars + roomy.glowChars : roomy.boxes + roomy.glowBoxes) +
      1;
    const narrow = buildRenderCommand(t, OUT, {
      ...options,
      lean: { ...withProbe(), budget: tight },
    });
    return { wide, narrow, tight };
  };

  it.each([0, 1])(
    "with room for one of two masks the zoom without a glow takes it, wherever the glowing one stands (the glowing clip is clip %i)",
    (glowing) => {
      const clips = [0, 1].map((k) => ({
        ...zoomClip(2, k === glowing ? { glow: 30 } : {}),
        id: `c${k}`,
        timeline_in: 2 * k,
        timeline_out: 2 * k + 2,
      }));
      const { wide, narrow, tight } = roomyAndTight(
        timeline([{ id: "v", kind: "video", z: 0, clips }]),
        "chars",
      );
      expect(masksIn(wide)).toBe(2);
      expect(bloomedIn(wide)).toBe(1);
      const plain = 1 - glowing;
      expect(narrow.filterComplex).toContain(`[leanpic${plain}][leanfit${plain}]alphamerge`);
      expect(narrow.filterComplex).not.toContain(`[leanpic${glowing}]`);
      expect(narrow.lean?.kept).toContain("over_budget");
      expect(tight.chars + tight.glowChars).toBeLessThanOrEqual(LEAN_MAX_MASK_CHARS);
    },
  );

  it("across the parts of a streamed export: a glowing zoom in the first parts leaves every mask the later zooms take with room for all", () => {
    const clips = [0, 1, 2, 3].map((k) => ({
      ...zoomClip(70, k === 0 ? { glow: 30 } : {}),
      id: `c${k}`,
      timeline_in: k * 70,
      timeline_out: (k + 1) * 70,
    }));
    const { wide, narrow, tight } = roomyAndTight(
      timeline([{ id: "v", kind: "video", z: 0, clips }]),
      "boxes",
      { engine: "partition-pipes-v1" },
    );
    expect(wide.steps?.length).toBeGreaterThan(4);
    const glowing = bloomedIn(wide);
    expect(glowing).toBeGreaterThanOrEqual(2);
    expect(masksIn(narrow) - bloomedIn(narrow)).toBe(masksIn(wide) - glowing);
    expect(bloomedIn(narrow)).toBeLessThan(glowing);
    expect(narrow.lean?.kept).toContain("over_budget");
    expect(tight.boxes + tight.glowBoxes).toBeLessThanOrEqual(LEAN_MAX_MASK_BOXES);
  });
});
