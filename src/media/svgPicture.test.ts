// The rules an SVG is held to before it is drawn (art-daddy/backlog#338): how large its picture is drawn, how much
// drawing it may come to, and what its text may grow to. Pure, so the rules are walked over generated inputs as well as
// the real shapes of the files they exist for (an icon, a print-size page, a "billion laughs" file, a <use> bomb).
import { describe, expect, it } from "vitest";
import fc from "fast-check";

import {
  asLinkRead,
  convolutionCells,
  drawnWork,
  drawPlan,
  filterInputs,
  filterRegionShare,
  isSvgStill,
  layerDepth,
  linksDocument,
  noiseOctaves,
  planDrawing,
  predictDraw,
  svgByContent,
  svgSniff,
  SVG_DRAW_BUDGET_MS,
  SVG_DRAWS_SLOWLY,
  SVG_MAX_BYTES,
  SVG_MAX_EDGE,
  SVG_MAX_EFFECT_WORK,
  SVG_MAX_ELEMENTS,
  SVG_MAX_LAYER_DEPTH,
  SVG_MAX_SLOWNESS,
  SVG_MAX_STATED_EDGE,
  SVG_MIN_EDGE,
  SVG_OPENS_LIKE_ONE,
  SVG_READS_OUTSIDE,
  SVG_STEADY_MS,
  SVG_TEXT_GROWS,
  SVG_TOO_MANY,
  SVG_TOO_SLOW,
  SVG_TRIAL_LIMIT_MS,
  SVG_UNDRAWABLE,
  SVG_YARDSTICK_MS,
  svgDrawnSize,
  svgDrawSize,
  svgLengthPx,
  svgOwnSize,
  svgSizeProblem,
  svgTextOf,
  svgTextProblem,
  svgTooBig,
  svgTooBigToTell,
  svgTrialSize,
  svgViewBox,
  trialAllowed,
  type FilterStep,
  type SvgProblem,
  type TrialDrawer,
} from "./svgPicture";

const own = (w: number, h: number) => ({ w, h });

describe("the size an SVG's picture is drawn at", () => {
  it("keeps the SVG's own size when its long edge is already inside 1024..4096", () => {
    expect(svgDrawSize(own(1920, 1080))).toEqual({ width: 1920, height: 1080 });
    expect(svgDrawSize(own(1024, 10))).toEqual({ width: 1024, height: 10 });
    expect(svgDrawSize(own(3000, 4096))).toEqual({ width: 3000, height: 4096 });
  });

  it("draws a small icon up to a 1024-pixel long edge, and a huge page down to 4096, shape kept", () => {
    expect(svgDrawSize(own(24, 24))).toEqual({ width: 1024, height: 1024 });
    expect(svgDrawSize(own(100, 50))).toEqual({ width: 1024, height: 512 });
    expect(svgDrawSize(own(50, 100))).toEqual({ width: 512, height: 1024 });
    expect(svgDrawSize(own(20000, 10000))).toEqual({ width: 4096, height: 2048 });
  });

  it("never rounds a thin picture's short edge away to nothing", () => {
    expect(svgDrawSize(own(100000, 1))).toEqual({ width: 4096, height: 1 });
    expect(svgDrawSize(own(1, 100000))).toEqual({ width: 1, height: 4096 });
  });

  it("puts the long edge in 1024..4096 and keeps the shape, for any size a picture can state", () => {
    const edge = fc.double({ min: 1e-3, max: SVG_MAX_STATED_EDGE, noNaN: true });
    fc.assert(
      fc.property(edge, edge, (w, h) => {
        const { width, height } = svgDrawSize(own(w, h));
        expect(Number.isInteger(width) && Number.isInteger(height)).toBe(true);
        expect(Math.min(width, height)).toBeGreaterThanOrEqual(1);
        const long = Math.max(width, height);
        expect(long).toBeGreaterThanOrEqual(SVG_MIN_EDGE);
        expect(long).toBeLessThanOrEqual(SVG_MAX_EDGE);
        // The short edge is the long one times the SVG's own shape, to within the rounding to whole pixels.
        const ratio = Math.min(w, h) / Math.max(w, h);
        expect(Math.abs(Math.min(width, height) - Math.max(1, long * ratio))).toBeLessThanOrEqual(
          1,
        );
      }),
      { numRuns: 500 },
    );
  });
});

describe("the size an SVG says it is", () => {
  it("reads its width and height in the units SVG allows, at 96 pixels an inch", () => {
    expect(svgOwnSize({ width: "300", height: "150" })).toEqual(own(300, 150));
    expect(svgOwnSize({ width: "1in", height: "72pt" })).toEqual(own(96, 96));
    const a4 = svgOwnSize({ width: "210mm", height: "297mm" });
    expect(a4.w).toBeCloseTo(793.7, 1);
    expect(a4.h).toBeCloseTo(1122.5, 1);
  });

  it("takes the viewBox's shape when a side is a percentage or missing", () => {
    expect(svgOwnSize({ width: "100%", height: "100%", viewBox: "0 0 640 480" })).toEqual(
      own(640, 480),
    );
    expect(svgOwnSize({ width: "200", viewBox: "0,0,100,50" })).toEqual(own(200, 100));
    expect(svgOwnSize({ height: "200", viewBox: "-10 -10 100 50" })).toEqual(own(400, 200));
    expect(svgOwnSize({ viewBox: "0 0 24 24" })).toEqual(own(24, 24));
  });

  it("falls back to the 300 x 150 a browser gives a picture that states no size", () => {
    expect(svgOwnSize({})).toEqual(own(300, 150));
    expect(svgOwnSize({ width: "50%", viewBox: "0 0 0 10" })).toEqual(own(300, 150));
    expect(svgOwnSize({ width: "500" })).toEqual(own(500, 150));
  });

  it("refuses a size no picture has, in words, and takes a large real one", () => {
    expect(svgSizeProblem(own(5_000_000, 100))).toMatchObject({ tooBig: true });
    expect(svgSizeProblem(own(5_000_000, 100))?.why).toContain("5,000,000 x 100 pixels");
    expect(svgSizeProblem(own(Infinity, 1))).not.toBeNull();
    expect(svgSizeProblem(own(200_000, 200_000))).toBeNull(); // a large-format print page
  });

  it("reads a length as a positive size or as nothing, never as a wrong number, whatever it is given", () => {
    expect(svgLengthPx("12px")).toBe(12);
    expect(svgLengthPx(" 1.5e2 ")).toBe(150);
    expect(svgLengthPx("2em")).toBe(32);
    for (const bad of ["", "auto", "12furlongs", "-3", "0", "50%", "1e999", "px", "1 2", null]) {
      expect(svgLengthPx(bad), String(bad)).toBeNull();
    }
    fc.assert(
      fc.property(fc.string({ maxLength: 20 }), (s) => {
        const px = svgLengthPx(s);
        expect(px === null || (Number.isFinite(px) && px > 0)).toBe(true);
      }),
      { numRuns: 500 },
    );
  });

  it("reads every way SVG writes a number, and every unit, at 96 pixels an inch", () => {
    for (const [length, px] of [
      ["+12", 12],
      [".25", 0.25],
      ["1e+2", 100],
      ["2e10", 2e10],
      ["1PX", 1],
      ["1pc", 16],
      ["2.54cm", 96],
      ["101.6Q", 96],
      ["25.4mm", 96],
      ["72pt", 96],
      ["1in", 96],
      ["1ex", 8],
    ] as const)
      expect(svgLengthPx(length), length).toBeCloseTo(px, 6);
  });

  it("reads a viewBox only when it has four numbers and a size above zero", () => {
    expect(svgViewBox("0 0 10 20")).toEqual({ w: 10, h: 20 });
    expect(svgViewBox(" -5,-5  10 ,\t20 ")).toEqual({ w: 10, h: 20 });
    for (const bad of [
      "0 0 10",
      "0 0 -10 20",
      "0 0 10 0",
      "a b c d",
      "a 0 10 20",
      "0 0 10 20 30",
      null,
    ])
      expect(svgViewBox(bad), String(bad)).toBeNull();
  });

  it("keeps its own width and height when a viewBox of another shape is there too", () => {
    expect(svgOwnSize({ width: "100", height: "100", viewBox: "0 0 200 100" })).toEqual(
      own(100, 100),
    );
  });

  it("takes a stated size up to a million pixels on either edge, and refuses one past it", () => {
    expect(svgSizeProblem(own(SVG_MAX_STATED_EDGE, 5))).toBeNull();
    expect(svgSizeProblem(own(5, SVG_MAX_STATED_EDGE))).toBeNull();
    expect(svgSizeProblem(own(SVG_MAX_STATED_EDGE + 1, 5))).not.toBeNull();
    expect(svgSizeProblem(own(5, SVG_MAX_STATED_EDGE + 1))).not.toBeNull();
  });
});

/** An element, as the count of a drawing sees it (drawnWork): its children and the element a <use> points at. */
interface Node {
  kids: Node[];
  target: Node | null;
}
const node = (kids: Node[] = [], target: Node | null = null): Node => ({ kids, target });
const count = (root: Node, limit = SVG_MAX_ELEMENTS): number =>
  drawnWork(
    root,
    { kids: (n) => n.kids, refs: (n) => (n.target ? [[n.target, 1] as const] : []) },
    limit,
  );

/** A <use> bomb: each level holds `fan` copies of the level below. `levels` levels draw about fan^levels elements. */
function bomb(levels: number, fan: number): Node {
  let level = node([node()]);
  const defs: Node[] = [level];
  for (let i = 1; i < levels; i++) {
    level = node(Array.from({ length: fan }, () => node([], level)));
    defs.push(level);
  }
  return node([node(defs), node([], level)]);
}

describe("how many elements a drawing comes to with every <use> copied out", () => {
  it("counts each element once, and a <use> as well as everything it points at", () => {
    const shape = node([node(), node()]);
    expect(count(node([shape]))).toBe(4);
    expect(count(node([shape, node([], shape), node([], shape)]))).toBe(12);
  });

  it("stops just past the limit on a bomb of a few elements that asks for billions", () => {
    const root = bomb(30, 10); // 10^29 elements
    expect(count(root)).toBe(SVG_MAX_ELEMENTS + 1);
    expect(count(bomb(5, 10))).toBeLessThan(SVG_MAX_ELEMENTS); // ~10^4: a real drawing with repeats
  });

  it("counts a <use> that leads back to itself as nothing, and still ends", () => {
    const a = node();
    const b = node([], a);
    a.kids.push(node([], b)); // a holds a <use> of b, and b is a <use> of a
    const self = node();
    self.target = self;
    expect(count(node([a, b, self]))).toBeLessThan(10);
  });

  it("walks a chain of a hundred thousand <use>s without running out of stack", () => {
    let last = node();
    const all = [last];
    for (let i = 0; i < 100_000; i++) {
      last = node([], last);
      all.push(last);
    }
    expect(count(node([node([], last)]), 10 ** 12)).toBeGreaterThan(100_000);
  });

  it("agrees with copying every <use> out by hand, on any drawing whose <use>s point backwards", () => {
    const spec = fc.array(
      fc.record({ plain: fc.nat(3), uses: fc.array(fc.nat(), { maxLength: 3 }) }),
      { maxLength: 8 },
    );
    fc.assert(
      fc.property(spec, fc.integer({ min: 1, max: 2000 }), (defs, limit) => {
        const made: Node[] = [];
        for (const d of defs) {
          const kids = Array.from({ length: d.plain }, () => node());
          for (const u of d.uses) if (made.length) kids.push(node([], made[u % made.length]));
          made.push(node(kids));
        }
        const root = node(made);
        const byHand = (n: Node): number =>
          1 + n.kids.reduce((s, k) => s + byHand(k), 0) + (n.target ? byHand(n.target) : 0);
        expect(count(root, limit)).toBe(Math.min(byHand(root), limit + 1));
      }),
      { numRuns: 300 },
    );
  });
});

// How much drawing a file comes to once every part of it that draws another is drawn out, how deep its layers sit, and
// how much work its filters ask for (art-daddy/backlog#347): each walked against working the same out by hand, on any
// drawing whose references point backwards.
describe("how much drawing a file comes to, counted before any of it is drawn", () => {
  interface G {
    kids: G[];
    refs: [G, number][];
    layer: boolean;
    weight: number;
  }
  const g = (kids: G[] = [], refs: [G, number][] = [], layer = false, weight = 1): G => ({
    kids,
    refs,
    layer,
    weight,
  });
  const graph = { kids: (n: G) => n.kids, refs: (n: G) => n.refs };
  /** A drawing of a few definitions, each of a few shapes and references (weighted) to definitions before it. */
  const drawing = fc.array(
    fc.record({
      plain: fc.nat(3),
      refs: fc.array(fc.tuple(fc.nat(), fc.nat(5)), { maxLength: 3 }),
      layer: fc.boolean(),
      weight: fc.nat(4),
    }),
    { maxLength: 8 },
  );
  const build = (
    defs: { plain: number; refs: [number, number][]; layer: boolean; weight: number }[],
  ): G => {
    const made: G[] = [];
    for (const d of defs) {
      const refs: [G, number][] = made.length
        ? d.refs.map(([at, times]) => [made[at % made.length], times])
        : [];
      made.push(
        g(
          Array.from({ length: d.plain }, () => g()),
          refs,
          d.layer,
          d.weight,
        ),
      );
    }
    return g(made);
  };

  it("draws out every reference as many times as it is drawn, up to just past the limit", () => {
    const byHand = (n: G, weight: (n: G) => number): number =>
      weight(n) +
      n.kids.reduce((s, k) => s + byHand(k, weight), 0) +
      n.refs.reduce((s, [t, k]) => s + k * byHand(t, weight), 0);
    fc.assert(
      fc.property(drawing, fc.integer({ min: 1, max: 5000 }), (defs, limit) => {
        const root = build(defs);
        expect(drawnWork(root, graph, limit)).toBe(
          Math.min(
            byHand(root, () => 1),
            limit + 1,
          ),
        );
        // Each node weighing what it is given: the work of a filter's steps, where a plain element weighs nothing.
        const weight = (n: G) => n.weight;
        expect(drawnWork(root, graph, limit, weight)).toBe(
          Math.min(byHand(root, weight), limit + 1),
        );
      }),
      { numRuns: 300 },
    );
    // A marker of a hundred shapes at each of fifty thousand corners: five million, told at once.
    const marker = g(Array.from({ length: 100 }, () => g()));
    expect(drawnWork(g([marker, g([], [[marker, 50_000]])]), graph)).toBe(SVG_MAX_ELEMENTS + 1);
    // A weight past the limit is past it at once; one that is no number is taken as past it.
    expect(drawnWork(g([], [], false, 10 ** 12), graph, 100, (n) => n.weight)).toBe(101);
    expect(drawnWork(g(), graph, 100, () => Number.NaN)).toBe(101);
  });

  it("counts layers by the deepest way down, through children and references alike", () => {
    const byHand = (n: G): number =>
      (n.layer ? 1 : 0) +
      Math.max(
        0,
        ...n.kids.map(byHand),
        ...n.refs.filter(([, k]) => k > 0).map(([t]) => byHand(t)),
      );
    fc.assert(
      fc.property(drawing, fc.integer({ min: 1, max: 10 }), (defs, limit) => {
        const root = build(defs);
        expect(layerDepth(root, graph, (n) => n.layer, limit)).toBe(
          Math.min(byHand(root), limit + 1),
        );
      }),
      { numRuns: 300 },
    );
    let deep = g([], [], true);
    for (let i = 0; i < 100_000; i++) deep = g([deep], [], true);
    expect(layerDepth(deep, graph, (n) => n.layer)).toBe(SVG_MAX_LAYER_DEPTH + 1);
  });

  // A filter's steps as svgDraw.ts walks them: each step reads the steps filterInputs finds for it.
  const stepsWork = (steps: FilterStep[], limit = 10 ** 9, weights: number[] = []): number => {
    const inputs = filterInputs(steps);
    const byInputs = {
      kids: () => [],
      refs: (at: number) => inputs[at].map((from) => [from, 1] as const),
    };
    return drawnWork(steps.length - 1, byInputs, limit, (at) => weights[at] ?? 1);
  };

  it("works out a filter's steps anew wherever each is read, as the browsers do", () => {
    const fan = (n: number): FilterStep[] => [
      { result: "r0", reads: [] },
      ...Array.from({ length: n }, (_, i) => ({ result: `r${i + 1}`, reads: [`r${i}`, `r${i}`] })),
    ];
    expect(stepsWork(fan(3))).toBe(15); // 1 + 2 + 4 + 8
    expect(stepsWork(fan(32), SVG_MAX_EFFECT_WORK)).toBe(SVG_MAX_EFFECT_WORK + 1); // 2^33 - 1
    // A drop shadow: blur the outline, move it, lay the picture over it.
    const shadow: FilterStep[] = [
      { reads: ["SourceAlpha"] },
      { result: "moved", reads: [""] },
      { reads: ["moved", "SourceGraphic"] },
    ];
    expect(stepsWork(shadow)).toBe(3);
    // A name is the closest step before that gives it; an unknown name, or none, is the step before.
    expect(
      filterInputs([
        { result: "a", reads: [] },
        { result: "a", reads: [] },
        { reads: ["a", "nobody", ""] },
      ]),
    ).toEqual([[], [], [1, 1, 1]]);
    // ...even when steps come between: the shape a drop shadow lays its picture back over, read by name four steps on.
    expect(
      filterInputs([
        { result: "outline", reads: ["SourceAlpha"] },
        { result: "blurred", reads: [""] },
        { reads: ["blurred"] },
        { reads: ["", "outline"] },
      ]),
    ).toEqual([[], [0], [1], [2, 0]]);
    // Only what the last step reads is drawn.
    expect(stepsWork([{ result: "x", reads: [] }, { reads: [] }])).toBe(1);
    // A step heavier than the limit (a noise of a million octaves) is past it on its own.
    expect(stepsWork([{ reads: [] }], SVG_MAX_EFFECT_WORK, [1_000_000])).toBe(
      SVG_MAX_EFFECT_WORK + 1,
    );
    expect(stepsWork([{ reads: [] }], SVG_MAX_EFFECT_WORK, [SVG_MAX_EFFECT_WORK])).toBe(
      SVG_MAX_EFFECT_WORK,
    );
  });

  it("works out a filter's steps as reading each by hand does, on any filter", () => {
    const steps = fc.array(
      fc.record({
        result: fc.option(fc.constantFrom("a", "b", "c"), { nil: undefined }),
        reads: fc.array(fc.constantFrom("", "a", "b", "c", "SourceGraphic"), { maxLength: 3 }),
        weight: fc.integer({ min: 1, max: 50 }),
      }),
      { minLength: 1, maxLength: 10 },
    );
    fc.assert(
      fc.property(steps, (s) => {
        const inputs = filterInputs(s);
        const byHand = (at: number): number =>
          s[at].weight + inputs[at].reduce((t, i) => t + byHand(i), 0);
        expect(
          stepsWork(
            s,
            10 ** 9,
            s.map((step) => step.weight),
          ),
        ).toBe(byHand(s.length - 1));
      }),
      { numRuns: 300 },
    );
  });

  it("weighs a convolution by its kernel's cells and a noise by its octaves", () => {
    expect(convolutionCells(null)).toBe(9);
    expect(convolutionCells("3")).toBe(9);
    expect(convolutionCells("1")).toBe(1);
    expect(convolutionCells(" 5 3 ")).toBe(15);
    expect(convolutionCells(" 5 7 ")).toBe(35);
    expect(convolutionCells("5  7")).toBe(35);
    expect(convolutionCells("5,3")).toBe(15);
    expect(convolutionCells("1000")).toBe(1_000_000);
    for (const nonsense of ["", "0", "-4", "abc", "2.9"])
      expect(convolutionCells(nonsense), nonsense).toBe(nonsense === "2.9" ? 4 : 9);
    expect(noiseOctaves(null)).toBe(1);
    expect(noiseOctaves("4")).toBe(4);
    expect(noiseOctaves("100000")).toBe(100_000);
    for (const nonsense of ["", "0", "-3", "many"])
      expect(noiseOctaves(nonsense), nonsense).toBe(1);
  });

  it("weighs a filter by how much larger its region is than the shape, or the picture", () => {
    const picture = { w: 400, h: 200 };
    const share = (width: string | null, height: string | null, units: string | null = null) =>
      filterRegionShare({ units, width, height }, picture);
    // The region a filter has when it gives none: 120% of the shape each way.
    expect(share(null, null)).toBeCloseTo(1.44);
    expect(share("150%", "150%")).toBeCloseTo(2.25);
    expect(share(" 150% ", "150%")).toBeCloseTo(2.25);
    expect(share("2", "3")).toBe(6);
    // A shadow under a thin line: many times its height, as wide as it.
    expect(share("100%", "1100%")).toBeCloseTo(11);
    // Smaller than the shape still counts the shape once.
    expect(share("50%", "10%")).toBe(1);
    // In the picture's own space: against the picture.
    expect(share("400", "200", "userSpaceOnUse")).toBe(1);
    expect(share("25600", "12800", "userSpaceOnUse")).toBe(64 * 64);
    expect(share("200%", "100%", "userSpaceOnUse")).toBe(2);
    expect(share("100cm", "200", "userSpaceOnUse")).toBeCloseTo((100 * 96) / 2.54 / 400);
    // The browsers read the units' name exactly: anything else is the shape's own box, the default.
    expect(share("400", "200", " userSpaceOnUse ")).toBe(400 * 200);
    // What no browser reads as a size is the region a filter has when it gives none; a negative one, its size.
    expect(share("wide", "-300%")).toBeCloseTo(1.2 * 3);
    // Never less than once, and never less for a larger region.
    fc.assert(
      fc.property(
        fc.double({ min: 0, max: 1e6, noNaN: true }),
        fc.double({ min: 0, max: 1e6, noNaN: true }),
        fc.double({ min: 1, max: 4, noNaN: true }),
        fc.boolean(),
        (w, h, grow, user) => {
          const units = user ? "userSpaceOnUse" : null;
          const at = share(String(w), String(h), units);
          expect(at).toBeGreaterThanOrEqual(1);
          expect(share(String(w * grow), String(h), units)).toBeGreaterThanOrEqual(at);
        },
      ),
      { numRuns: 300 },
    );
  });
});

// How large a picture is drawn so the drawing ends within its time (art-daddy/backlog#347): trial drawings at small
// sizes predict the full one, and the picture is drawn at the largest size predicted to end in time.
describe("the size a picture is drawn at, from small trial drawings", () => {
  const BUDGET = 5000;
  /** A drawing's true cost at `s` of its full size: fixed, growing with its area, and with the cube of its size. */
  const cost = (c: { fixed: number; area: number; cube: number }) => (s: number) =>
    c.fixed + c.area * s * s + c.cube * s ** 3;
  const costs = fc.record({
    fixed: fc.double({ min: 0, max: 3000, noNaN: true }),
    area: fc.double({ min: 0, max: 1e6, noNaN: true }),
    cube: fc.double({ min: 0, max: 1e6, noNaN: true }),
  });
  const trialPairs = fc.constantFrom<[number, number]>(
    [1 / 64, 1 / 32],
    [1 / 32, 1 / 16],
    [1 / 16, 1 / 8],
    [1 / 8, 1 / 4],
  );
  const minScales = fc.constantFrom(1, 0.5, 0.25);

  it("never draws at a size whose drawing takes longer than the time, for any drawing that grows no faster than a cube", () => {
    fc.assert(
      fc.property(costs, trialPairs, minScales, (c, [s1, s2], min) => {
        const t = cost(c);
        const scale = drawPlan(
          [
            { scale: s1, ms: t(s1) },
            { scale: s2, ms: t(s2) },
          ],
          BUDGET,
          min,
        );
        if (scale === null) return;
        expect(scale).toBeGreaterThanOrEqual(min);
        expect(scale).toBeLessThanOrEqual(1);
        expect(t(scale)).toBeLessThanOrEqual(BUDGET * (1 + 1e-9));
      }),
      { numRuns: 1000 },
    );
  });

  it("draws at full size, exactly as before, a drawing that takes a fraction of the time", () => {
    fc.assert(
      fc.property(costs, fc.double({ min: 0, max: 1, noNaN: true }), (c, share) => {
        // However its cost splits between fixed and area, a drawing taking under a quarter of the time at full size.
        const t = cost({ fixed: c.fixed, area: c.area, cube: 0 });
        const full = t(1);
        if (!(full > 1e-3)) return;
        const k = ((BUDGET / 4) * share) / full;
        const fit = (s: number) => t(s) * k;
        expect(
          drawPlan(
            [
              { scale: 1 / 8, ms: fit(1 / 8) },
              { scale: 1 / 4, ms: fit(1 / 4) },
            ],
            BUDGET,
            0.25,
          ),
        ).toBe(1);
      }),
      { numRuns: 500 },
    );
  });

  it("draws no larger for slower trials, and refuses only when not even the smallest size would end in time", () => {
    fc.assert(
      fc.property(
        fc.double({ min: 0, max: 4000, noNaN: true }),
        fc.double({ min: 0, max: 8000, noNaN: true }),
        fc.double({ min: 0, max: 2000, noNaN: true }),
        minScales,
        (a, b, more, min) => {
          const pair = (x: number, y: number) =>
            [
              { scale: 1 / 16, ms: x },
              { scale: 1 / 8, ms: y },
            ] as const;
          const fast = drawPlan(pair(a, b), BUDGET, min);
          const slow = drawPlan(pair(a + more, b + more), BUDGET, min);
          if (fast === null) expect(slow).toBeNull();
          else if (slow !== null) expect(slow).toBeLessThanOrEqual(fast);
          if (fast === null) expect(predictDraw(pair(a, b), min)).toBeGreaterThan(BUDGET);
        },
      ),
      { numRuns: 500 },
    );
    expect(
      drawPlan(
        [
          { scale: 1 / 8, ms: NaN },
          { scale: 1 / 4, ms: 1 },
        ],
        BUDGET,
        0.25,
      ),
    ).toBeNull();
  });

  it("predicts a drawing of a fixed cost and one that grows with the cube of its size exactly, from two trials in either order", () => {
    fc.assert(
      fc.property(
        fc.double({ min: 0, max: 3000, noNaN: true }),
        fc.double({ min: 0, max: 1e6, noNaN: true }),
        trialPairs,
        fc.double({ min: 0, max: 1, noNaN: true }),
        (fixed, cube, [s1, s2], at) => {
          const t = (s: number) => fixed + cube * s ** 3;
          const a = { scale: s1, ms: t(s1) };
          const b = { scale: s2, ms: t(s2) };
          expect(Math.abs(predictDraw([a, b], at) - t(at))).toBeLessThanOrEqual(
            1e-9 * Math.max(1, t(at)),
          );
          expect(predictDraw([b, a], at)).toBe(predictDraw([a, b], at));
        },
      ),
      { numRuns: 500 },
    );
    // A trial that took no number of milliseconds (a clock that failed) predicts no drawing ends in time.
    for (const ms of [NaN, Infinity, -Infinity])
      expect(
        predictDraw(
          [
            { scale: 1 / 8, ms },
            { scale: 1 / 4, ms: 1 },
          ],
          1,
        ),
        String(ms),
      ).toBe(Infinity);
    expect(
      predictDraw(
        [
          { scale: 1 / 8, ms: 1 },
          { scale: 1 / 4, ms: 2 },
        ],
        NaN,
      ),
    ).toBe(Infinity);
  });

  it("draws at the largest size predicted to end in time, not merely one that does", () => {
    fc.assert(
      fc.property(costs, trialPairs, minScales, (c, [s1, s2], min) => {
        const t = cost(c);
        const trials = [
          { scale: s1, ms: t(s1) },
          { scale: s2, ms: t(s2) },
        ] as const;
        const scale = drawPlan(trials, BUDGET, min);
        if (scale === null || scale === 1) return;
        expect(predictDraw(trials, scale)).toBeLessThanOrEqual(BUDGET);
        expect(predictDraw(trials, Math.min(1, scale * (1 + 1e-6)))).toBeGreaterThan(BUDGET);
      }),
      { numRuns: 1000 },
    );
  });

  it("draws a trial only while those before predict it ends within the trial's own limit", () => {
    // The first always; the second as an area grows from the first; later ones as the last two predict.
    expect(trialAllowed([], 1 / 64, 2000)).toBe(true);
    expect(trialAllowed([{ scale: 1 / 64, ms: 500 }], 1 / 32, 2000)).toBe(true); // 2,000
    expect(trialAllowed([{ scale: 1 / 64, ms: 501 }], 1 / 32, 2000)).toBe(false);
    // One slow trial of all fixed cost, and one at half its size as slow: the next is as slow, and is drawn.
    const fixed = [
      { scale: 1 / 128, ms: 600 },
      { scale: 1 / 64, ms: 600 },
    ];
    expect(trialAllowed(fixed, 1 / 32, 2000)).toBe(true);
    const growing = [
      { scale: 1 / 128, ms: 75 },
      { scale: 1 / 64, ms: 600 },
    ];
    expect(trialAllowed(growing, 1 / 32, 2000)).toBe(false);
  });

  it("draws a picture no larger on either edge than a trial at the same share or a larger one, whatever its pixels round to", () => {
    // What makes the time of such a trial bound the drawing's (planDrawing): its long edge is rounded down, a trial's to
    // the nearest pixel, and the other edge follows it.
    const check = (full: { width: number; height: number }, s: number, t: number) => {
      const drawn = svgDrawnSize(full, s);
      const trial = svgTrialSize(full, t);
      const said = JSON.stringify({ full, s, t, drawn, trial });
      expect(drawn.width, said).toBeLessThanOrEqual(trial.width);
      expect(drawn.height, said).toBeLessThanOrEqual(trial.height);
    };
    fc.assert(
      fc.property(
        fc.integer({ min: SVG_MIN_EDGE, max: SVG_MAX_EDGE }),
        fc.integer({ min: 1, max: SVG_MAX_EDGE }),
        fc.boolean(),
        fc.double({ min: 0, max: 1, noNaN: true }),
        fc.double({ min: 0, max: 1, noNaN: true }),
        (long, other, wide, u, v) => {
          const short = Math.min(long, other);
          const full = wide ? { width: long, height: short } : { width: short, height: long };
          // Every share planDrawing may give, from SVG_MIN_EDGE's up, and a trial at it or past it.
          const min = Math.min(1, SVG_MIN_EDGE / long);
          const s = min + (1 - min) * u;
          check(full, s, s + (1 - s) * v);
        },
      ),
      { numRuns: 3000 },
    );
    // The smallest share exactly, which a long edge of 3,000 pixels times it puts a hair under SVG_MIN_EDGE.
    for (const long of [1025, 2047, 3000, 3333, 4095, 4096])
      for (const short of [1, 3, 999, long]) {
        const min = SVG_MIN_EDGE / long;
        check({ width: long, height: short }, min, min);
        check({ width: short, height: long }, min, min);
      }
  });
});

// The whole plan, on computers made up to be slow, busy, or both (art-daddy/backlog#423): on GitHub's macOS 15 runner
// the drawer refused a card with five shadows and a hundred small glows "as too long to draw" while the whole test drew
// them in 4.6 s, and drew a crafted file of 300 colour steps whole in 16 s.
describe("planning a drawing on a slow or busy computer", () => {
  const BUDGET = SVG_DRAW_BUDGET_MS;
  /** How long the PC the times were set on draws SVG_YARDSTICK in the web view the app ships for each engine, as the drawer
   *  draws it, measured there on 6 Dec 2026 with nothing else of ours running (WebView2 with its graphics chip and without:
   *  1.33 to 1.50 ms; Playwright's WebKit: 3.1 to 4.1 ms): what the computers made up below draw it in, whatever the
   *  planner takes it to be. */
  const LAB_YARDSTICK = { chromium: 1.4, webkit: 3.4 } as const;
  type Engine = keyof typeof LAB_YARDSTICK;
  /** A computer made up for planDrawing, on a clock of its own, in Chromium or (unless told) WebKit. A drawing of `work`
   *  ms, as the PC the times were set on draws it, takes `slowness` times that here, plus every stop of the computer that
   *  falls inside it: one that runs `duty.run` ms and then stands still `duty.stop` ms, over and over (Chromium slowed
   *  down: 0.1 to 0.65 s at a time), and `pause.ms` more inside its `pause.at`-th trial drawing. Between drawings, a
   *  millisecond of other work. */
  function computer(c: {
    cost: (s: number) => number;
    slowness?: number;
    engine?: Engine;
    duty?: { run: number; stop: number; from?: number };
    pause?: { at: number; ms: number };
    pauses?: { at: number; ms: number }[];
  }) {
    let clock = c.duty?.from ?? 0;
    const trials: number[] = [];
    let yardsticks = 0;
    const engine = c.engine ?? "webkit";
    /** Every drawing the planner asked for, in order: the yardstick's, or a trial's at its size. */
    const drawn: { yardstick: boolean; ms: number; scale?: number }[] = [];
    const draw = (work: number): number => {
      const started = clock;
      let left = work * (c.slowness ?? 1);
      if (!c.duty) {
        clock += left;
        return left;
      }
      const period = c.duty.run + c.duty.stop;
      while (left > 1e-9) {
        const into = clock % period;
        if (into >= c.duty.run) clock += period - into;
        else {
          const step = Math.max(1e-6, Math.min(c.duty.run - into, left));
          clock += step;
          left -= step;
        }
      }
      return clock - started;
    };
    const drawer = {
      engine,
      trial: async (scale: number): Promise<number> => {
        let ms = draw(c.cost(scale));
        for (const p of [...(c.pause ? [c.pause] : []), ...(c.pauses ?? [])])
          if (p.at === trials.length) {
            clock += p.ms;
            ms += p.ms;
          }
        trials.push(scale);
        drawn.push({ yardstick: false, ms, scale });
        clock += 1;
        return ms;
      },
      yardstick: async (): Promise<number> => {
        yardsticks++;
        const ms = draw(LAB_YARDSTICK[engine]);
        drawn.push({ yardstick: true, ms });
        clock += 1;
        return ms;
      },
    };
    /** How long drawing at `scale` takes on this computer, from now. */
    const final = (scale: number) => draw(c.cost(scale));
    const sum = (ds: { ms: number }[]) => ds.reduce((all, d) => all + d.ms, 0);
    /** How long the trials of the second look took together: every trial drawn once the computer was first read. */
    const secondLook = () => {
      const read = drawn.findIndex((d) => d.yardstick);
      return read < 0 ? 0 : sum(drawn.slice(read).filter((d) => !d.yardstick));
    };
    /** How long reading the computer took: every drawing of the yardstick. */
    const reading = () => sum(drawn.filter((d) => d.yardstick));
    /** The sizes of the first look's trials: every trial drawn before the computer was first read. */
    const firstLook = () => {
      const read = drawn.findIndex((d) => d.yardstick);
      return (read < 0 ? drawn : drawn.slice(0, read)).map((d) => d.scale ?? 0);
    };
    return {
      drawer,
      trials,
      yardsticks: () => yardsticks,
      final,
      clock: () => clock,
      secondLook,
      reading,
      firstLook,
    };
  }
  /** A drawing's cost on the PC at `s` of its full size: fixed, growing with its area, and with the cube of its size. */
  const cost = (c: { fixed: number; area: number; cube: number }) => (s: number) =>
    c.fixed + c.area * s * s + c.cube * s ** 3;
  /** What a plan says, in a word: the share drawn at, or whose time a refusal says ran out. */
  const whose = (plan: number | SvgProblem) =>
    typeof plan === "number"
      ? plan
      : plan === SVG_DRAWS_SLOWLY
        ? "the computer's"
        : plan === SVG_TOO_SLOW
          ? "the file's"
          : plan.why;
  /** Milliseconds (or times slower) from `min` to `max`, spread evenly over the values, to the hundredth: fc.double spreads
   *  its picks over the numbers a double can hold, most of them a tiny fraction of the range. */
  const evenly = (max: number, min = 0) =>
    fc.integer({ min: Math.round(min * 100), max: Math.round(max * 100) }).map((n) => n / 100);
  /** The share of its full size a square picture whose smallest share is `min` is drawn at for `scale` of it, its pixels
   *  rounded as the drawer rounds them (svgDrawnSize). */
  const drawnShare = (scale: number, min: number) => {
    const edge = Math.round(SVG_MIN_EDGE / min);
    return svgDrawnSize({ width: edge, height: edge }, scale).width / edge;
  };
  const costs = fc.record({
    fixed: fc.double({ min: 0, max: 3000, noNaN: true }),
    area: fc.double({ min: 0, max: 1e6, noNaN: true }),
    cube: fc.double({ min: 0, max: 1e6, noNaN: true }),
  });
  /** Effects as design tools write them: a few milliseconds of fixed cost and the rest growing with the area, the whole
   *  of it under a second on the PC (the five design samples take 25 to 310 ms there). */
  const designs = fc.record({
    fixed: fc.double({ min: 0, max: 50, noNaN: true }),
    area: fc.double({ min: 1, max: 900, noNaN: true }),
    cube: fc.constant(0),
  });
  /** A card with ten drop shadows, as Chromium draws it on the PC (210 to 260 ms at 1024 pixels). */
  const CARD = cost({ fixed: 3, area: 250, cube: 0 });

  it("never starts a drawing longer than the person is given on this computer, for any drawing that grows no faster than a cube", async () => {
    await fc.assert(
      fc.asyncProperty(
        costs,
        fc.double({ min: 1, max: 64, noNaN: true }),
        fc.constantFrom(1, 0.5),
        async (c, slowness, min) => {
          const pc = computer({ cost: cost(c), slowness });
          const scale = await planDrawing(pc.drawer, min);
          if (typeof scale !== "number") return;
          expect(scale).toBeGreaterThanOrEqual(min);
          expect(scale).toBeLessThanOrEqual(1);
          // Larger than the smallest size: within the time. The smallest: within as many times it as the computer is
          // slower, up to SVG_MAX_SLOWNESS times.
          const given =
            scale > min ? BUDGET : BUDGET * Math.min(SVG_MAX_SLOWNESS, Math.max(1, slowness));
          expect(cost(c)(scale) * slowness).toBeLessThanOrEqual(given * (1 + 1e-9));
        },
      ),
      { numRuns: 400 },
    );
  });

  it("draws on a computer up to SVG_MAX_SLOWNESS times slower whatever the PC draws from the same trials", async () => {
    // Drawings near the time on the PC, where a slower computer needs the longer time, and drawings of every size.
    const near = fc.record({
      fixed: fc.double({ min: 0, max: 500, noNaN: true }),
      area: fc.double({ min: 0, max: 4000, noNaN: true }),
      cube: fc.double({ min: 0, max: 4000, noNaN: true }),
    });
    await fc.assert(
      fc.asyncProperty(
        fc.oneof(near, costs),
        fc.double({ min: 1, max: SVG_MAX_SLOWNESS, noNaN: true }),
        fc.constantFrom(1, 0.5, 0.25),
        async (c, slowness, min) => {
          const pc = computer({ cost: cost(c) });
          const here = computer({ cost: cost(c), slowness });
          const onPc = await planDrawing(pc.drawer, min);
          const onHere = await planDrawing(here.drawer, min);
          // Only where this computer's first trials came as far as the PC's: they are what both judge by. Where they
          // come less far, its second look draws trials again and on, out of the time it is given with the drawing, and
          // a picture near the PC's own limit can then be drawn smaller or refused (the bound of the second look, below).
          const sizes = (t: number[]) => JSON.stringify([...new Set(t)].sort((a, b) => a - b));
          if (sizes(here.firstLook()) !== sizes(pc.firstLook())) return;
          if (typeof onPc === "number")
            expect(onHere, JSON.stringify({ c, slowness, min, onPc })).toEqual(expect.any(Number));
        },
      ),
      { numRuns: 500 },
    );
    // Such as one the PC draws whole, from trials up to half its size, in 1.5 s, on a computer two and a half times
    // slower: its first trials come as far as the PC's, and it is drawn whole only because the smallest size is given
    // the longer time.
    const pc = computer({ cost: cost({ fixed: 0, area: 1500, cube: 0 }) });
    const here = computer({ cost: cost({ fixed: 0, area: 1500, cube: 0 }), slowness: 2.5 });
    expect(await planDrawing(pc.drawer, 1)).toBe(1);
    expect(await planDrawing(here.drawer, 1)).toBe(1);
    expect(here.firstLook()).toEqual(pc.firstLook());
    expect(here.yardsticks()).toBeGreaterThan(0);
  });

  it("draws effects as design tools write them at full size on a computer up to SVG_MAX_SLOWNESS times slower than the PC", async () => {
    // Up to 1.6 s on the PC (the five design samples take 25 to 310 ms there), which draws all of them at full size: there,
    // its trials reach half the size; here, where each trial takes as many times longer, they are let take that much
    // longer too, and reach it as well, and the trials drawn again and the drawing fit the time together. Heavier still,
    // a slower computer's trials and the drawing the trials predict can come to more than its time (the cube that the
    // trials are laid through predicts 1.75 times what a drawing that grows with its area takes): smaller, or refused.
    const heavier = fc.record({
      fixed: fc.double({ min: 0, max: 50, noNaN: true }),
      area: fc.double({ min: 1, max: 1600, noNaN: true }),
      cube: fc.constant(0),
    });
    await fc.assert(
      fc.asyncProperty(
        heavier,
        fc.double({ min: 1, max: SVG_MAX_SLOWNESS, noNaN: true }),
        async (c, slowness) => {
          expect(await planDrawing(computer({ cost: cost(c) }).drawer, 1)).toBe(1);
          const here = computer({ cost: cost(c), slowness });
          expect(await planDrawing(here.drawer, 1), JSON.stringify({ c, slowness })).toBe(1);
        },
      ),
      { numRuns: 400 },
    );
    // And one as light as a card with ten shadows, on one sixteen times slower: a quarter of a second there is 4 s here.
    expect(await planDrawing(computer({ cost: CARD, slowness: 16 }).drawer, 1)).toBe(1);
  });

  it("does not let one stop of a busy computer inside one trial refuse a picture the quiet computer draws", async () => {
    // The stop of GitHub's macOS runner, 0.1 to 0.65 s, anywhere: in the first trials, or in the ones drawn again.
    await fc.assert(
      fc.asyncProperty(
        designs,
        fc.nat({ max: 40 }),
        fc.double({ min: 0, max: 1500, noNaN: true }),
        async (c, at, ms) => {
          const quiet = await planDrawing(computer({ cost: cost(c) }).drawer, 1);
          fc.pre(quiet === 1);
          const busy = computer({ cost: cost(c), pause: { at, ms } });
          expect(await planDrawing(busy.drawer, 1), JSON.stringify({ c, at, ms })).toBe(1);
        },
      ),
      { numRuns: 400 },
    );
  });

  it("nor a second stop inside the trials it draws again, which it draws over and over and takes the average of", async () => {
    // One stop sent it to look again; another falls inside what it looks at again. Drawn once more, a trial of a few
    // milliseconds with a stop of half a second in it would read as a drawing a hundred times longer once more.
    const light = fc.record({
      fixed: fc.double({ min: 0, max: 20, noNaN: true }),
      area: fc.double({ min: 1, max: 280, noNaN: true }),
      cube: fc.constant(0),
    });
    await fc.assert(
      fc.asyncProperty(
        light,
        fc.nat({ max: 12 }),
        fc.nat({ max: 60 }),
        fc.double({ min: 100, max: 650, noNaN: true }),
        fc.double({ min: 100, max: 650, noNaN: true }),
        async (c, at, then, ms1, ms2) => {
          const busy = computer({
            cost: cost(c),
            pauses: [
              { at, ms: ms1 },
              { at: at + 1 + then, ms: ms2 },
            ],
          });
          expect(await planDrawing(busy.drawer, 1), JSON.stringify({ c, at, then, ms1, ms2 })).toBe(
            1,
          );
        },
      ),
      { numRuns: 1500 },
    );
  });

  it("draws a card with ten shadows on a computer slowed twelve times over in stops of half a second, and the drawing it starts ends in the time it is given", async () => {
    // Chromium's CPU slowed twelve times runs the page about 50 ms, then stands it still about 550 ms.
    for (let from = 0; from < 600; from += 37) {
      const here = computer({ cost: CARD, duty: { run: 50, stop: 550, from } });
      const scale = await planDrawing(here.drawer, 1);
      expect(scale, `starting ${from} ms into a run`).toBe(1);
      expect(here.final(1)).toBeLessThanOrEqual(BUDGET * SVG_MAX_SLOWNESS);
    }
  });

  it("draws effects as design tools write them on a computer that stops for a tenth of a second or more at a time, wherever its stops fall", async () => {
    // Light ones (up to 0.3 s on the PC), on a computer up to sixteen times slower in all, in stops of 0.1 to 0.65 s: a
    // trial of a few milliseconds is drawn whole between two stops or across one, by luck.
    const light = fc.record({
      fixed: fc.double({ min: 0, max: 20, noNaN: true }),
      area: fc.double({ min: 1, max: 280, noNaN: true }),
      cube: fc.constant(0),
    });
    await fc.assert(
      fc.asyncProperty(
        light,
        fc.integer({ min: 40, max: 80 }),
        fc.integer({ min: 100, max: 650 }),
        fc.double({ min: 0, max: 2000, noNaN: true }),
        async (c, run, stop, from) => {
          fc.pre((run + stop) / run <= 16);
          const here = computer({ cost: cost(c), duty: { run, stop, from } });
          expect(await planDrawing(here.drawer, 1), JSON.stringify({ c, run, stop, from })).toBe(1);
        },
      ),
      { numRuns: 2000 },
    );
  });

  it("on such a computer still refuses, or draws smaller in its time, a drawing that grows past what the PC draws in time", async () => {
    // A morphology as wide as the picture grows with the cube of its size: 3.5 s at a quarter of 4096 pixels on the PC,
    // which draws it there; twelve times slower, 42 s.
    const morphology = cost({ fixed: 5, area: 0, cube: 3500 * 64 });
    for (let from = 0; from < 600; from += 37) {
      const here = computer({ cost: morphology, duty: { run: 50, stop: 550, from } });
      const scale = await planDrawing(here.drawer, 0.25);
      if (typeof scale !== "number") expect([SVG_TOO_SLOW, SVG_DRAWS_SLOWLY]).toContain(scale);
      else expect(here.final(scale)).toBeLessThanOrEqual(BUDGET * SVG_MAX_SLOWNESS);
    }
  });

  it("never says it is the computer on a computer as fast as the PC, nor for a picture whose first trial alone the PC would take longer than any drawing may over", async () => {
    await fc.assert(
      fc.asyncProperty(
        costs,
        fc.double({ min: 0.25, max: 64, noNaN: true }),
        fc.constantFrom(1, 0.5, 0.25),
        async (c, slowness, min) => {
          const said = await planDrawing(computer({ cost: cost(c), slowness }).drawer, min);
          if (typeof said === "number") return;
          expect([SVG_TOO_SLOW, SVG_DRAWS_SLOWLY]).toContain(said);
          // What a computer as fast as the PC, and as quiet, refuses, the PC refuses too.
          if (slowness <= 1) expect(said).toBe(SVG_TOO_SLOW);
        },
      ),
      { numRuns: 400 },
    );
    // The PC refuses at once a picture whose first trial, a 64th of its size, takes longer than any drawing may: so does any
    // computer, in the file's words, however much slower than the PC it is.
    await fc.assert(
      fc.asyncProperty(
        evenly(20_000, SVG_DRAW_BUDGET_MS + 1),
        evenly(1e6),
        evenly(64, 0.25),
        fc.constantFrom<Engine>("chromium", "webkit"),
        fc.constantFrom(1, 0.5, 0.25),
        async (fixed, cube, slowness, engine, min) => {
          const c = cost({ fixed, area: 0, cube });
          expect(await planDrawing(computer({ cost: c, engine }).drawer, min)).toBe(SVG_TOO_SLOW);
          const said = await planDrawing(computer({ cost: c, slowness, engine }).drawer, min);
          if (typeof said !== "number")
            expect(whose(said), JSON.stringify({ fixed, cube, slowness, engine, min })).toBe(
              "the file's",
            );
        },
      ),
      { numRuns: 300 },
    );
    // A card the PC draws in a quarter of a second, on a computer drawing a hundred times more slowly: the computer's.
    expect(await planDrawing(computer({ cost: CARD, slowness: 100 }).drawer, 1)).toBe(
      SVG_DRAWS_SLOWLY,
    );
    expect(SVG_DRAWS_SLOWLY.tooBig).toBe(false);
  });

  // QA of art-daddy/artdaddy#131: designs whose cost is in their shapes, not their size (a shadow under each of 1,000 thin
  // lines, 60,000 small squares each through a filter of its own), which the PC draws in a second or two, are refused on
  // a slow computer. Their trials there take seconds each, too long to draw again, and either one trial alone is all there
  // is, or the cube through two of them reads a stop as a drawing that grows a thousandfold. Round 4 called them the
  // computer's, by the least the drawing takes; but the very same trials come from pictures the PC cannot draw in time,
  // which nothing in them tells apart, so the words are the file's (the review of round 4, below).
  it("says it is the file when its trials were too long to draw again here and bound nothing of the PC's drawing at the smallest size, as the same trials come from pictures the PC cannot draw in time", async () => {
    // A shadow under each of 1,000 thin lines (800 x 5,020): drawn whole on the PC in half a second. Chromium slowed sixteen
    // times over: its trial at a 64th of the size took 3.2 s, the one at half that 2.3 s, and the computer read as 57 times
    // slower than the PC (6 Dec, heavier-thin-1000.svg; on the PC those trials take 40 to 60 ms).
    const thin = (slower: number): TrialDrawer => ({
      engine: "chromium",
      trial: async (s) => (s === 1 / 64 ? 3200 : s === 1 / 128 ? 2272 : 60_000),
      yardstick: async () => SVG_YARDSTICK_MS.chromium * slower,
    });
    expect(whose(await planDrawing(thin(57), 0.25))).toBe("the file's");
    // The same two trials, 57 times slower, from a fixed cost and one growing with the cube of the size laid through them:
    // 76 s at the smallest size on the PC.
    const [lo, hi] = [2272 / 57, 3200 / 57];
    const growth = (hi - lo) / (1 / 64 ** 3 - 1 / 128 ** 3);
    const steep = cost({ fixed: lo - growth / 128 ** 3, area: 0, cube: growth });
    expect(steep(0.25)).toBeGreaterThan(70_000);
    const steepHere = computer({ cost: steep, slowness: 57, engine: "chromium" });
    expect(whose(await planDrawing(steepHere.drawer, 0.25))).toBe("the file's");
    expect(steepHere.trials).toEqual([1 / 64, 1 / 128]);
    // The same two trials on the PC itself are where its own trials would end too: the file's.
    expect(whose(await planDrawing(thin(1), 0.25))).toBe("the file's");
    // 60,000 small squares, each through a filter of its own: 1.37 s on the PC whatever the size, which it draws whole.
    // Chromium slowed four times over: the first trial alone takes 5.1 s, longer than any drawing may, and nothing more is
    // drawn (6 Dec, heavier-offsets-60000.svg). The same one trial comes from a picture of 400 s more growing with the cube
    // of its size, which the PC cannot draw in time: the file's.
    const squares = cost({ fixed: 1370, area: 0, cube: 0 });
    const squaresSteep = cost({ fixed: 1370 - 400_000 / 64 ** 3, area: 0, cube: 400_000 });
    expect(await planDrawing(computer({ cost: squares, engine: "chromium" }).drawer, 1)).toBe(1);
    expect(squaresSteep(1)).toBeGreaterThan(400_000);
    for (const c of [squares, squaresSteep]) {
      const here = computer({ cost: c, slowness: 3.72, engine: "chromium" });
      expect(whose(await planDrawing(here.drawer, 1))).toBe("the file's");
      expect(here.trials).toEqual([1 / 64]);
    }
    // One alone that the PC itself would take longer than any drawing may over: the file's, however slow the computer.
    const heavy = cost({ fixed: 6000, area: 0, cube: 0 });
    for (const slowness of [1, 2, 4, 16])
      expect(
        whose(await planDrawing(computer({ cost: heavy, slowness, engine: "chromium" }).drawer, 1)),
        String(slowness),
      ).toBe("the file's");
    // Trials the second look drew again say what the PC's would: a drawing that grows with the cube of its size, which the
    // PC refuses, on a computer sixteen times slower, whose trials end at an eighth of the size where the PC's would go on
    // to a quarter. The cube through them is the PC's own word: the file's.
    const cubic = cost({ fixed: 10, area: 0, cube: 100_000 });
    expect(whose(await planDrawing(computer({ cost: cubic, engine: "chromium" }).drawer, 1))).toBe(
      "the file's",
    );
    const sixteen = computer({ cost: cubic, slowness: 16, engine: "chromium" });
    expect(whose(await planDrawing(sixteen.drawer, 1))).toBe("the file's");
    expect(sixteen.trials).toContain(1 / 8);
    expect(sixteen.trials).not.toContain(1 / 4);
  });

  // The review of round 4 (art-daddy/artdaddy#131): when the trials were too long to draw again, the words went by the
  // least the drawing takes, a trial's time divided by the slowness, which says nothing of how much more a drawing sixteen
  // times larger takes. 2 s whatever the size and 400 s more growing with the cube of it at full size, on the PC: 8.25 s
  // at a quarter of 4,096 pixels, its smallest size, which the PC refuses. Three times slower, its first trial alone takes
  // 6,004.58 ms, longer than any drawing may, and nothing more is drawn: it was called the computer's.
  it("never says it is the computer for a picture the PC cannot draw in time at its smallest size, though its one trial is quick there", async () => {
    const steep = cost({ fixed: 2000, area: 0, cube: 400_000 });
    expect(steep(0.25)).toBe(8250);
    for (const engine of ["chromium", "webkit"] as const) {
      expect(whose(await planDrawing(computer({ cost: steep, engine }).drawer, 0.25)), engine).toBe(
        "the file's",
      );
      const here = computer({ cost: steep, slowness: 3, engine });
      expect(whose(await planDrawing(here.drawer, 0.25)), engine).toBe("the file's");
      expect(here.trials, engine).toEqual([1 / 64]);
    }
  });

  // What the words promise: the computer's only when the PC would have drawn the picture at its smallest size within
  // SVG_DRAW_BUDGET_MS. The trials can say it only by a time no drawing at that size goes over (boundDraw): a trial at that
  // size or larger, or the cube through the two largest past them, for a cost that grows no faster than a cube.
  it("says it is the computer only when the PC would have drawn the picture at its smallest size in time, for any drawing that grows no faster than a cube, on a computer up to sixty-four times slower, in either engine", async () => {
    // Up to 6 s whatever the size (one trial alone can take longer than any drawing may), and up to far past what the PC
    // draws in time growing with the area and with the cube, each now and then nothing at all (a design whose cost is in
    // its shapes).
    const part = (max: number) => fc.oneof(fc.constant(0), evenly(max));
    const any = fc.record({
      fixed: evenly(6000),
      area: fc.oneof(part(20_000), part(1e6)),
      cube: fc.oneof(part(20_000), part(1e6)),
    });
    await fc.assert(
      fc.asyncProperty(
        any,
        evenly(64, 1),
        fc.constantFrom<Engine>("chromium", "webkit"),
        fc.constantFrom(1, 0.5, 0.25),
        async (c, slowness, engine, min) => {
          const said = await planDrawing(computer({ cost: cost(c), slowness, engine }).drawer, min);
          if (said === SVG_DRAWS_SLOWLY)
            expect(cost(c)(min), JSON.stringify({ c, slowness, engine, min })).toBeLessThanOrEqual(
              BUDGET * (1 + 1e-9),
            );
        },
      ),
      { numRuns: 1000 },
    );
  });

  it("draws a picture the first trials say draws in time after those trials alone, with no second look and no yardstick", async () => {
    await fc.assert(
      fc.asyncProperty(costs, fc.constantFrom(1, 0.5, 0.25), async (c, min) => {
        const pc = computer({ cost: cost(c) });
        const scale = await planDrawing(pc.drawer, min);
        if (typeof scale !== "number" || pc.yardsticks() > 0) return;
        // Each trial size drawn once, the first twice (cold, then warm), and none past the time a trial may take.
        const counts = new Map<number, number>();
        for (const s of pc.trials) counts.set(s, (counts.get(s) ?? 0) + 1);
        for (const [s, n] of counts) expect(n, String(s)).toBeLessThanOrEqual(s === 1 / 64 ? 2 : 1);
      }),
      { numRuns: 300 },
    );
    // A card on the PC: drawn at once.
    const pc = computer({ cost: CARD });
    expect(await planDrawing(pc.drawer, 1)).toBe(1);
    expect(pc.yardsticks()).toBe(0);
    expect(pc.trials.length).toBe(7);
  });

  it("says why it cannot draw when the drawer cannot read the picture, and draws no more", async () => {
    const drawer: TrialDrawer = {
      engine: "webkit",
      trial: async () => SVG_UNDRAWABLE,
      yardstick: async () => 1,
    };
    expect(await planDrawing(drawer, 1)).toBe(SVG_UNDRAWABLE);
    // Read for the first look, then not when it is drawn again: why, all the same.
    let calls = 0;
    const later: TrialDrawer = {
      engine: "webkit",
      trial: async (s) => (++calls > 7 ? SVG_UNDRAWABLE : s === 1 / 2 ? 6000 : 5),
      yardstick: async () => SVG_YARDSTICK_MS.webkit,
    };
    expect(await planDrawing(later, 0.25)).toBe(SVG_UNDRAWABLE);
    // Drawn whole, the same picture would take longer than its half, past the 5 s this computer gives the second look's
    // trials and the drawing together: refused at once, and nothing drawn again.
    calls = 0;
    expect(await planDrawing(later, 1)).toBe(SVG_TOO_SLOW);
    expect(calls).toBe(7);
    // Or only at a size the first look never came to, and the second climbs to.
    const halfUnread = (pauseAt: number) => {
      let n = 0;
      const drawer: TrialDrawer = {
        engine: "webkit",
        trial: async (s) => (s === 1 / 2 ? SVG_UNDRAWABLE : 5 + (n++ === pauseAt ? 600 : 0)),
        yardstick: async () => SVG_YARDSTICK_MS.webkit,
      };
      return drawer;
    };
    // A stop at the sixteenth ends the first look there; the second climbs to the half, which cannot be read.
    expect(await planDrawing(halfUnread(3), 1)).toBe(SVG_UNDRAWABLE);
    // Without the stop the first look itself comes to the half.
    expect(await planDrawing(halfUnread(-1), 1)).toBe(SVG_UNDRAWABLE);
  });

  it("ends the trials at one longer than any drawing may take, draws it only once and nothing larger, and refuses", async () => {
    // Cheap up to an eighth of the size, then a quarter takes 6 s: what is known says nothing smaller than full size fits.
    const jump = computer({ cost: (s) => (s < 0.2 ? 5 : 6000) });
    expect(await planDrawing(jump.drawer, 1)).toBe(SVG_TOO_SLOW);
    expect(jump.trials.filter((s) => s === 1 / 4)).toEqual([1 / 4]);
    expect(jump.trials).not.toContain(1 / 2);
  });

  it("gives the PC itself no more time than SVG_DRAW_BUDGET_MS, and a computer as many times slower as it measures", async () => {
    // Predicted at 7 s on the PC: refused there; on one four times slower, the PC's 7 s is 28 s: refused too.
    const seven = cost({ fixed: 0, area: 4000, cube: 0 });
    expect(await planDrawing(computer({ cost: seven }).drawer, 1)).toBe(SVG_TOO_SLOW);
    expect(await planDrawing(computer({ cost: seven, slowness: 4 }).drawer, 1)).toBe(SVG_TOO_SLOW);
    // Predicted at 3 s on the PC, on one three times slower: 9 s there, within the 15 s it is given.
    const three = cost({ fixed: 0, area: 3000 / 1.75, cube: 0 });
    expect(await planDrawing(computer({ cost: three, slowness: 3 }).drawer, 1)).toBe(1);
  });

  it("looks again at the two trials it ended on and no others, and draws a picture larger than the smallest at a size above it, within the time", async () => {
    // A picture twice the smallest size, drawn whole on the PC in 2 s; a stop of 0.65 s in the trial at a quarter of its
    // size says not even the smallest size draws in time. A second look at the eighth and the quarter, then the half, and
    // no other, draws it all the same, as large as the 5 s the PC gives the second look's trials and the drawing together
    // still hold once those trials took theirs: nearly whole.
    const big = cost({ fixed: 2, area: 2000, cube: 0 });
    const quiet = computer({ cost: big });
    expect(await planDrawing(quiet.drawer, 0.5)).toBe(1);
    const busy = computer({ cost: big, pause: { at: 5, ms: 650 } });
    const scale = await planDrawing(busy.drawer, 0.5);
    expect(scale).toBeGreaterThan(0.95);
    expect(busy.trials.slice(0, 6)).toEqual([1 / 64, 1 / 64, 1 / 32, 1 / 16, 1 / 8, 1 / 4]);
    expect(new Set(busy.trials.slice(6))).toEqual(new Set([1 / 8, 1 / 4, 1 / 2]));
    // And it costs the person about a second and a half more on a quiet computer, not a second for each trial.
    expect(busy.clock() - quiet.clock() - 650).toBeLessThan(3000);
    expect(busy.secondLook() + busy.final(scale as number)).toBeLessThanOrEqual(BUDGET);
  });

  it("averages a trial drawn again until no one stop of the computer holds a third of its time", async () => {
    // The case the properties found: a few-millisecond drawing; one stop sends it to look again, and another falls in the
    // first drawing of a trial it looks at again. Drawn once more, or only three times, that trial reads as a drawing that
    // grows a hundredfold.
    const light = cost({ fixed: 20, area: 7, cube: 0 });
    for (const ms2 of [230, 450, 650, 900]) {
      const busy = computer({
        cost: light,
        pauses: [
          { at: 2, ms: 220 },
          { at: 15, ms: ms2 },
        ],
      });
      expect(await planDrawing(busy.drawer, 1), String(ms2)).toBe(1);
    }
    // And a stop of more than half the averaging in the first drawing of a trial the second look climbs to: that drawing
    // alone says nothing of how long the next takes, so the trial is drawn on until the stop is averaged out.
    const designed = cost({ fixed: 20, area: 13, cube: 0 });
    const sends = { at: 2, ms: 400 };
    const probe = computer({ cost: designed, pause: sends });
    expect(await planDrawing(probe.drawer, 1)).toBe(1);
    const climbed = probe.trials.indexOf(1 / 8);
    expect(probe.yardsticks()).toBeGreaterThan(0);
    const stopped = computer({ cost: designed, pauses: [sends, { at: climbed, ms: 650 }] });
    expect(await planDrawing(stopped.drawer, 1)).toBe(1);
    expect(stopped.trials.filter((s) => s === 1 / 8).length).toBeGreaterThan(3);
  });

  it("draws, after a second look on the PC, only as large as the time left once its trials took theirs", async () => {
    // A drawing that grows with the cube of its size, which trials predict exactly, twice the smallest size; one stop of
    // 1.5 s in its trial at a quarter of the size says not even the smallest size draws in time. The trials drawn again
    // take a second of the 5 s; the size it draws at is the largest the four seconds left hold, not the 5 s alone.
    const cubic = cost({ fixed: 10, area: 0, cube: 16_000 });
    const busy = computer({ cost: cubic, pause: { at: 5, ms: 1500 } });
    const scale = await planDrawing(busy.drawer, 0.5);
    expect(scale).toEqual(expect.any(Number));
    expect(scale).toBeGreaterThan(0.5);
    expect(busy.secondLook() + busy.final(scale as number)).toBeLessThanOrEqual(
      BUDGET * (1 + 1e-9),
    );
  });

  it("never draws a trial again that took longer than a trial may, and refuses a first trial longer than any drawing may", async () => {
    // WebKit works a filter out over its whole region at any size: 9.7 s for a 64-pixel trial (art-daddy/backlog#347).
    const region = computer({ cost: () => 9700 });
    expect(await planDrawing(region.drawer, 1)).toBe(SVG_TOO_SLOW);
    expect(region.trials).toEqual([1 / 64]);
    // Over the time a trial may take, but not over the time a drawing may: drawn once, never again over and over.
    const heavy = computer({ cost: (s) => 2500 + 1e6 * s ** 3 });
    expect(await planDrawing(heavy.drawer, 1)).toBe(SVG_TOO_SLOW);
    expect(heavy.trials).toEqual([1 / 64, 1 / 128]);
    expect(SVG_TRIAL_LIMIT_MS).toBeLessThan(2500);
  });

  // The review of the second look (art-daddy/artdaddy#131): its trials were limited one by one, never together, so on a
  // computer four times slower they could take 25 s before a drawing of 6 s more; and Chromium's slowness was told against
  // WebKit's time for the yardstick, so a Chromium computer four times slower read as 2.7 times and was refused what it
  // could draw.
  it("never lets the second look's trials and the drawing together take longer than SVG_DRAW_BUDGET_MS as many times over as the computer is slower, up to SVG_MAX_SLOWNESS, in either engine", async () => {
    // Drawings whose trials and drawing come near the time on a slower computer, a fixed cost included (a map of many
    // shapes), spread evenly over their milliseconds, and drawings of every size.
    const near = fc.record({
      fixed: evenly(2500),
      area: evenly(5000),
      cube: evenly(5000),
    });
    await fc.assert(
      fc.asyncProperty(
        fc.oneof(near, costs),
        fc.oneof(evenly(4, 0.5), fc.double({ min: 0.5, max: 16, noNaN: true })),
        fc.constantFrom<Engine>("chromium", "webkit"),
        fc.constantFrom(1, 0.5, 0.25),
        async (c, slowness, engine, min) => {
          const here = computer({ cost: cost(c), slowness, engine });
          const scale = await planDrawing(here.drawer, min);
          const drawing = typeof scale === "number" ? here.final(drawnShare(scale, min)) : 0;
          const given = BUDGET * Math.min(SVG_MAX_SLOWNESS, Math.max(1, slowness));
          const said = JSON.stringify({ c, slowness, engine, min, scale });
          expect(here.secondLook() + drawing, said).toBeLessThanOrEqual(given * (1 + 1e-9));
          // Reading the computer first: its window, and at most one drawing of the yardstick past it.
          expect(here.reading(), said).toBeLessThanOrEqual(
            SVG_STEADY_MS * 4 + LAB_YARDSTICK[engine] * slowness,
          );
        },
      ),
      { numRuns: 600 },
    );
    // And drawings of each kind of cost at once, in this computer's own milliseconds, on every computer up to
    // SVG_MAX_SLOWNESS times slower: trials of a second or more, which take most of the time the computer is given, so the
    // time left, not SVG_DRAW_BUDGET_MS, says how large it is drawn, between the trials at a quarter and a half of the size
    // too, where the cube laid through those two predicts less than a drawing whose cost grows with its area takes.
    const mixed = fc.record({
      fixed: evenly(3500),
      area: evenly(12_000),
      cube: evenly(12_000),
    });
    await fc.assert(
      fc.asyncProperty(
        mixed,
        evenly(SVG_MAX_SLOWNESS, 1),
        fc.constantFrom<Engine>("chromium", "webkit"),
        // Pictures of 2,048 and 4,096 pixels, and of 3,000, whose smallest size lies between the trials at a quarter and
        // a half of it.
        fc.constantFrom(0.5, 0.25, SVG_MIN_EDGE / 3000),
        async (m, slowness, engine, min) => {
          const c = { fixed: m.fixed / slowness, area: m.area / slowness, cube: m.cube / slowness };
          const here = computer({ cost: cost(c), slowness, engine });
          const scale = await planDrawing(here.drawer, min);
          const drawing = typeof scale === "number" ? here.final(drawnShare(scale, min)) : 0;
          const said = JSON.stringify({ c, slowness, engine, min, scale });
          expect(here.secondLook() + drawing, said).toBeLessThanOrEqual(
            BUDGET * slowness * (1 + 1e-9),
          );
          // And no smaller than a trial at the smallest size or larger whose time fits what was left for the drawing: a
          // drawing no larger than that trial ends no later.
          if (here.yardsticks() === 0) return;
          const room = Math.min(BUDGET, BUDGET * slowness - here.secondLook()) * (1 - 1e-6);
          for (const t of here.trials)
            if (t >= min && cost(c)(t) * slowness <= room)
              expect(scale, `${said} ${t}`).toBeGreaterThanOrEqual(t);
          // A trial of the second look at the smallest size or larger starts only when the drawing there still fits after
          // it, so it never leaves the picture refused.
          if (here.trials.slice(here.firstLook().length).some((t) => t >= min))
            expect(scale, said).toEqual(expect.any(Number));
        },
      ),
      { numRuns: 5000 },
    );
  });

  it("on the PC the times were set on, draws a picture whose smallest size draws in time there, after the first trials alone, and refuses only one that does not", async () => {
    // A fixed cost and one that grows with the cube of the size, which two trials predict exactly: what the PC draws in
    // time is known, so a bound on the second look that took the PC's own time away from it would show here.
    const exact = fc.record({
      fixed: evenly(6000),
      area: fc.constant(0),
      cube: fc.oneof(evenly(20_000), evenly(1e6)),
    });
    await fc.assert(
      fc.asyncProperty(
        exact,
        fc.constantFrom<Engine>("chromium", "webkit"),
        fc.constantFrom(1, 0.5, 0.25),
        async (c, engine, min) => {
          const pc = computer({ cost: cost(c), engine });
          const scale = await planDrawing(pc.drawer, min);
          const said = JSON.stringify({ c, engine, min, scale });
          if (cost(c)(min) <= BUDGET) {
            expect(scale, said).toEqual(expect.any(Number));
            expect(pc.yardsticks(), said).toBe(0);
          } else expect(scale, said).toBe(SVG_TOO_SLOW);
          if (typeof scale === "number")
            expect(cost(c)(scale), said).toBeLessThanOrEqual(BUDGET * (1 + 1e-9));
        },
      ),
      { numRuns: 600 },
    );
  });

  it("refuses, or draws within its time counting every drawing, a picture of a fixed cost on a computer four times slower", async () => {
    // The review's case: 1,225 ms whatever the size and 300 ms more at full size on the PC, which draws it at full size;
    // four times slower, the second look drew five trials of 25 s together, then the picture in 6.1 s: 31 s.
    const map = cost({ fixed: 1225, area: 300, cube: 0 });
    expect(await planDrawing(computer({ cost: map }).drawer, 1)).toBe(1);
    const here = computer({ cost: map, slowness: 4 });
    const scale = await planDrawing(here.drawer, 1);
    if (typeof scale === "number")
      expect(here.secondLook() + here.final(scale)).toBeLessThanOrEqual(BUDGET * 4);
    // Refused, it is the computer's time that ran out: the PC draws it in time.
    else expect(scale).toBe(SVG_DRAWS_SLOWLY);
    expect(here.secondLook()).toBeLessThanOrEqual(BUDGET * 4);
  });

  it("tells how much slower a Chromium computer is by Chromium's own time for the yardstick, and draws there what it would draw at the smallest size in time", async () => {
    // The review's case: half a second whatever the size, and the rest growing with the cube of it; the PC draws it at a
    // little over the smallest size. Chromium four times slower draws the smallest in 18 s, within the 20 s it is given.
    const deep = cost({ fixed: 500, area: 0, cube: 256_000 });
    expect(
      await planDrawing(computer({ cost: deep, engine: "chromium" }).drawer, 0.25),
    ).toBeCloseTo(0.26001, 4);
    const here = computer({ cost: deep, slowness: 4, engine: "chromium" });
    expect(await planDrawing(here.drawer, 0.25)).toBe(0.25);
    expect(here.secondLook() + here.final(0.25)).toBeLessThanOrEqual(BUDGET * 4);
    // And what it refuses, it refuses in the same words as WebKit as many times slower: a picture the PC draws in 4.5 s,
    // five times slower, is the computer's to refuse, not the file's.
    const heavy = cost({ fixed: 500, area: 0, cube: 4000 });
    expect(await planDrawing(computer({ cost: heavy }).drawer, 1)).toBe(1);
    for (const engine of ["chromium", "webkit"] as const)
      expect(
        await planDrawing(computer({ cost: heavy, slowness: 5, engine }).drawer, 1),
        engine,
      ).toBe(SVG_DRAWS_SLOWLY);
  });

  // QA of art-daddy/artdaddy#131: the PC's yardstick times had been taken in Playwright's browsers at an hour the PC was
  // short of memory (3.4 ms in Chromium, 5 ms in WebKit), while the app's own WebView2 draws it in 1.4 ms there: a
  // computer four times slower read as 1.6 times and was given 8 s, not 20 s.
  it("gives a computer four times slower than the PC in the app's web view four times the PC's time, in either engine", async () => {
    // Half a second whatever the size and the rest growing with the cube of it: 4.5 s at the smallest size on the PC, 18 s
    // on a computer four times slower, within the 20 s it is given.
    const deep = cost({ fixed: 500, area: 0, cube: 256_000 });
    // Twice that, which the PC refuses (9 s at the smallest size): refused there too, in the file's words.
    const twice = cost({ fixed: 1000, area: 0, cube: 512_000 });
    for (const engine of ["chromium", "webkit"] as const) {
      const here = computer({ cost: deep, slowness: 4, engine });
      expect(await planDrawing(here.drawer, 0.25), engine).toBe(0.25);
      expect(here.secondLook() + here.final(0.25), engine).toBeLessThanOrEqual(BUDGET * 4);
      expect(
        whose(await planDrawing(computer({ cost: twice, slowness: 4, engine }).drawer, 0.25)),
        engine,
      ).toBe("the file's");
    }
  });

  it("draws, after the second look's trials, only a size whose drawing they bound within the time left, between two trials as well", async () => {
    // The review's case (art-daddy/artdaddy#131): 650 ms whatever the size, and 1,200 ms more growing with the area and
    // 2,000 with the cube of it at full size, on the PC; a picture of 4,096 pixels, four times slower. The second look's
    // trials took 15.7 s up to half the size, and it was drawn at 0.45 of it, between the trials at a quarter and a half,
    // where the cube laid through them predicts less than a drawing that grows with its area takes: 4.3 s, 20.05 s in all.
    const mixed = cost({ fixed: 650, area: 1200, cube: 2000 });
    for (const engine of ["chromium", "webkit"] as const) {
      const here = computer({ cost: mixed, slowness: 4, engine });
      const scale = await planDrawing(here.drawer, 0.25);
      expect(scale, engine).toEqual(expect.any(Number));
      expect(here.trials, engine).toContain(1 / 2);
      expect(
        here.secondLook() + here.final(drawnShare(scale as number, 0.25)),
        engine,
      ).toBeLessThanOrEqual(BUDGET * 4);
    }
  });
});

/** The "billion laughs" file: ten entities, each ten of the one before. */
const LAUGHS =
  `<?xml version="1.0"?>\n<!DOCTYPE svg [\n <!ENTITY lol "lol">\n` +
  Array.from(
    { length: 9 },
    (_, i) => ` <!ENTITY lol${i + 1} "${`&lol${i === 0 ? "" : i};`.repeat(10)}">\n`,
  ).join("") +
  `]>\n<svg xmlns="http://www.w3.org/2000/svg"><text>&lol9;</text></svg>`;

/** What Illustrator writes at the top of an SVG: a DOCTYPE whose entities name its namespaces, each used once. */
const ILLUSTRATOR =
  `<?xml version="1.0" encoding="utf-8"?>\n` +
  `<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd" [\n` +
  `\t<!ENTITY ns_extend "http://ns.adobe.com/Extensibility/1.0/">\n` +
  `\t<!ENTITY ns_ai "http://ns.adobe.com/AdobeIllustrator/10.0/">\n` +
  `\t<!ENTITY ns_svg "http://www.w3.org/2000/svg">\n` +
  `\t<!ENTITY ns_xlink "http://www.w3.org/1999/xlink">\n]>\n` +
  `<svg version="1.1" xmlns:x="&ns_extend;" xmlns:i="&ns_ai;" xmlns="&ns_svg;" xmlns:xlink="&ns_xlink;" ` +
  `width="100px" height="50px" viewBox="0 0 100 50"><rect width="10" height="10"/></svg>`;

describe("what the text alone says before anything parses it", () => {
  it("lets through what design tools write, DOCTYPE and entities included", () => {
    expect(svgTextProblem(ILLUSTRATOR)).toBeNull();
    expect(svgTextProblem('<svg xmlns="http://www.w3.org/2000/svg"><rect/></svg>')).toBeNull();
    // A ']' or '>' inside a quoted literal of the DOCTYPE is not its end.
    expect(
      svgTextProblem(
        `<!DOCTYPE svg [<!ENTITY a "x>]y">]><svg xmlns="http://www.w3.org/2000/svg">&a;</svg>`,
      ),
    ).toBeNull();
  });

  it("refuses entities that would grow it to gigabytes, in words", () => {
    expect(svgTextProblem(LAUGHS)).toBe(SVG_TEXT_GROWS);
    // One big entity written out many times grows as surely.
    const quadratic =
      `<!DOCTYPE svg [<!ENTITY big "${"x".repeat(50_000)}">]>` +
      `<svg xmlns="http://www.w3.org/2000/svg"><text>${"&big;".repeat(100)}</text></svg>`;
    expect(svgTextProblem(quadratic)).toBe(SVG_TEXT_GROWS);
    const loop = `<!DOCTYPE svg [<!ENTITY a "&b;"><!ENTITY b "&a;">]><svg>&a;</svg>`;
    expect(svgTextProblem(loop)).toBe(SVG_TEXT_GROWS);
  });

  it("refuses entities that would make the XML reader read other files", () => {
    const system = `<!DOCTYPE svg [<!ENTITY x SYSTEM "file:///C:/Windows/win.ini">]><svg>&x;</svg>`;
    expect(svgTextProblem(system)).toBe(SVG_READS_OUTSIDE);
    const web = `<!DOCTYPE svg [<!ENTITY x PUBLIC "-//x//" "http://127.0.0.1/x">]><svg>&x;</svg>`;
    expect(svgTextProblem(web)).toBe(SVG_READS_OUTSIDE);
    const param = `<!DOCTYPE svg [<!ENTITY % p "x"> %p;]><svg/>`;
    expect(svgTextProblem(param)).toBe(SVG_READS_OUTSIDE);
    const spaced = `<!DOCTYPE svg [<!ENTITY   x\tSYSTEM "f">]><svg/>`;
    expect(svgTextProblem(spaced)).toBe(SVG_READS_OUTSIDE);
  });

  it("finds the DOCTYPE's declarations past quoted literals and comments that hold its own brackets", () => {
    const outside = `<!ENTITY x SYSTEM "f">`;
    // A '>' in a quoted identifier is not the DOCTYPE's end, so the declarations after it are read.
    expect(svgTextProblem(`<!DOCTYPE svg PUBLIC "a>b" "c" [${outside}]><svg/>`)).toBe(
      SVG_READS_OUTSIDE,
    );
    // A ']' in a quoted value or a comment is not the end of the declarations.
    expect(svgTextProblem(`<!DOCTYPE svg [<!ENTITY a "]">${outside}]><svg/>`)).toBe(
      SVG_READS_OUTSIDE,
    );
    expect(svgTextProblem(`<!DOCTYPE svg [<!-- ] -->${outside}]><svg/>`)).toBe(SVG_READS_OUTSIDE);
    // ...and a '[' in a quoted identifier does not open them.
    expect(svgTextProblem(`<!DOCTYPE svg SYSTEM "[${outside}]"><svg/>`)).toBeNull();
    // A DOCTYPE with no declarations has none to grow.
    expect(svgTextProblem(`<!DOCTYPE svg PUBLIC "a" "b"><svg>&x;&x;</svg>`)).toBeNull();
  });

  // The declarations measured are the ones the XML reader reads (art-daddy/backlog#350): the DOCTYPE the sniff found, read
  // the way it is.
  it("reads the declarations past processing instructions that hold its brackets, and not a DOCTYPE inside a comment", () => {
    const outside = `<!ENTITY x SYSTEM "f">`;
    expect(svgTextProblem(`<!DOCTYPE svg [<?pi ] > ?>${outside}]><svg/>`)).toBe(SVG_READS_OUTSIDE);
    const laughs = LAUGHS.replace("<!DOCTYPE svg [", "<!DOCTYPE svg [<?editor ]>?>");
    expect(laughs).not.toBe(LAUGHS);
    expect(svgTextProblem(laughs)).toBe(SVG_TEXT_GROWS);
    // A comment that holds what looks like a DOCTYPE is a comment: the real one after it is the one read...
    const decoy = LAUGHS.replace(
      "<!DOCTYPE svg [",
      `<!-- <!DOCTYPE svg [<!ENTITY lol0 "x">]> -->\n<!DOCTYPE svg [`,
    );
    expect(decoy).not.toBe(LAUGHS);
    expect(svgTextProblem(decoy)).toBe(SVG_TEXT_GROWS);
    // ...and with no real one, there are no declarations to refuse.
    expect(svgTextProblem(`<!-- <!DOCTYPE svg [${outside}]> --><svg>&x;</svg>`)).toBeNull();
  });

  it("measures what entities write out, as XML writes them", () => {
    const doc = (decls: string, body: string) =>
      `<!DOCTYPE svg [${decls}]><svg xmlns="http://www.w3.org/2000/svg"><text>${body}</text></svg>`;
    const kb = "x".repeat(1024);
    // Exactly the limit is taken; a byte more is not.
    expect(svgTextProblem(doc(`<!ENTITY a "${kb}">`, "&a;".repeat(1024)))).toBeNull();
    expect(svgTextProblem(doc(`<!ENTITY a "${kb}x">`, "&a;".repeat(1024)))).toBe(SVG_TEXT_GROWS);
    // Single-quoted values count as double-quoted ones do.
    expect(svgTextProblem(doc(`<!ENTITY a '${kb}x'>`, "&a;".repeat(1024)))).toBe(SVG_TEXT_GROWS);
    // An entity's references to others are written out too: 1000 of a 10-character one are 10,000 characters.
    const ten = `<!ENTITY a "${"x".repeat(10)}"><!ENTITY b "${"&a;".repeat(1000)}">`;
    expect(svgTextProblem(doc(ten, "&b;".repeat(80)))).toBeNull(); // 800,000
    expect(svgTextProblem(doc(ten, "&b;".repeat(120)))).toBe(SVG_TEXT_GROWS); // 1,200,000
    // References inside the declarations themselves are not the document's.
    const big = `<!ENTITY a "${kb}"><!ENTITY b "${"&a;".repeat(1000)}">`;
    expect(svgTextProblem(doc(big, "&b;"))).toBeNull(); // 1,024,000
    // The first declaration of a name is the one that counts.
    const twice = `<!ENTITY a "x"><!ENTITY a "${kb}">`;
    expect(svgTextProblem(doc(twice, "&a;".repeat(2000)))).toBeNull();
    // A reference to an entity it does not declare (an HTML one) grows nothing here; the parser refuses it.
    expect(svgTextProblem(doc(`<!ENTITY a "&nbsp;x">`, "&a;&nbsp;&amp;&#38;"))).toBeNull();
  });

  it("refuses a file that declares more entities than any drawing needs", () => {
    const decls = (n: number) =>
      Array.from({ length: n }, (_, i) => `<!ENTITY e${i} "x">`).join("");
    expect(svgTextProblem(`<!DOCTYPE svg [${decls(1000)}]><svg/>`)).toBeNull();
    expect(svgTextProblem(`<!DOCTYPE svg [${decls(1001)}]><svg/>`)).toBe(SVG_TEXT_GROWS);
  });

  it("refuses more elements than may be drawn, before a parser builds them", () => {
    const many = `<svg xmlns="http://www.w3.org/2000/svg">${"<g/>".repeat(SVG_MAX_ELEMENTS + 1)}</svg>`;
    expect(svgTextProblem(many)).toBe(SVG_TOO_MANY);
    const enough = `<svg xmlns="http://www.w3.org/2000/svg">${"<g/>".repeat(SVG_MAX_ELEMENTS - 1)}</svg>`;
    expect(svgTextProblem(enough)).toBeNull();
    // Text is not elements, however long.
    const words = `<svg xmlns="http://www.w3.org/2000/svg"><text>${"a b ".repeat(SVG_MAX_ELEMENTS)}</text></svg>`;
    expect(svgTextProblem(words)).toBeNull();
  });

  it("counts as an element every tag an XML name can start, and nothing else after a '<'", () => {
    const tags = (start: string) => `<${start}x/>`.repeat(SVG_MAX_ELEMENTS + 1);
    for (const start of ["A", "Z", "a", "z", "_", ":", "\u00e9"])
      expect(svgTextProblem(tags(start)), start).toBe(SVG_TOO_MANY);
    for (const start of ["@", "[", "`", "{", "\u007f", "1", "!", "?", "/", " "])
      expect(svgTextProblem(tags(start)), JSON.stringify(start)).toBeNull();
  });

  it("says a file over the size limit is too big, with its size", () => {
    expect(svgTooBig(40 * 1024 * 1024)).toEqual({
      why: "it is 40.0 MB, and an SVG picture can be at most 16.0 MB",
      tooBig: true,
    });
  });

  it("never throws on junk, a DOCTYPE cut short included", () => {
    const junk = fc.oneof(
      fc.string({ maxLength: 300 }),
      fc
        .array(
          fc.constantFrom("<!DOCTYPE", "[", "]", ">", "<!ENTITY ", '"', "'", "&a;", "a ", "<g"),
        )
        .map((parts) => parts.join("")),
    );
    fc.assert(
      fc.property(junk, (text) => {
        const problem = svgTextProblem(text);
        expect(problem === null || typeof problem.why === "string").toBe(true);
      }),
      { numRuns: 1000 },
    );
  });
});

describe("the text of an SVG file", () => {
  const bytes = (...b: number[]) => new Uint8Array(b);
  const utf8 = (s: string) => new TextEncoder().encode(s);

  it("is read as UTF-8, with or without its byte-order mark", () => {
    expect(svgTextOf(utf8("<svg>é</svg>"))).toBe("<svg>é</svg>");
    expect(svgTextOf(new Uint8Array([0xef, 0xbb, 0xbf, ...utf8("<svg/>")]))).toBe("<svg/>");
  });

  it("takes a byte-order mark only when all of it is there, and drops nothing else", () => {
    for (const lead of [
      [0xef, 0xbb, 0x20],
      [0xef, 0x20, 0xbf],
      [0x20, 0xbb, 0xbf],
      [0xff, 0x20, 0x20],
      [0x20, 0xfe, 0x20],
      [0xfe, 0x20, 0x20],
      [0x20, 0xff, 0x20],
    ]) {
      const text = svgTextOf(new Uint8Array([...lead, ...utf8("<svg/>")]));
      expect(text, JSON.stringify(lead)).toContain("<svg/>");
      expect(text.length, JSON.stringify(lead)).toBeGreaterThan("<svg/>".length);
    }
  });

  it("is read as UTF-16 when it starts with that byte-order mark", () => {
    const le = [0xff, 0xfe, ...[..."<svg/>"].flatMap((c) => [c.charCodeAt(0), 0])];
    expect(svgTextOf(new Uint8Array(le))).toBe("<svg/>");
    const be = [0xfe, 0xff, ...[..."<svg/>"].flatMap((c) => [0, c.charCodeAt(0)])];
    expect(svgTextOf(new Uint8Array(be))).toBe("<svg/>");
  });

  it("is read in the encoding its XML declaration names", () => {
    const head = utf8(`<?xml version="1.0" encoding="ISO-8859-1"?><svg>`);
    expect(svgTextOf(new Uint8Array([...head, 0xe9, ...utf8("</svg>")]))).toContain("<svg>é</svg>");
    const spaced = utf8(`<?xml version="1.0" encoding = 'windows-1252' ?><svg>`);
    // 0xE9 is é in windows-1252 on every Node (some read the label as latin1, which differs only at 0x80-0x9F) and is
    // no character at all in UTF-8: only a declaration that was honoured gives é.
    expect(svgTextOf(new Uint8Array([...spaced, 0xe9, ...utf8("</svg>")]))).toContain(
      "<svg>é</svg>",
    );
    // A name this platform does not know is read as UTF-8, not refused.
    expect(svgTextOf(utf8(`<?xml version="1.0" encoding="x-nonsense"?><svg/>`))).toContain(
      "<svg/>",
    );
  });

  it("never throws, whatever the bytes", () => {
    fc.assert(
      fc.property(fc.uint8Array({ maxLength: 300 }), (b) => {
        expect(typeof svgTextOf(b)).toBe("string");
      }),
      { numRuns: 500 },
    );
    expect(svgTextOf(bytes())).toBe("");
  });
});

describe("which files are SVG", () => {
  it("goes by the name, any case and any folder", () => {
    expect(isSvgStill("logo.svg")).toBe(true);
    expect(isSvgStill("D:\\Art\\LOGO.SVG")).toBe(true);
    expect(isSvgStill("logo.svgz")).toBe(false);
    expect(isSvgStill("svg")).toBe(false);
    expect(isSvgStill("media_ab12cd34ef56")).toBe(false);
  });
});

// Whether a file IS an SVG is told from what is in it (the import door decides with this), never from its name or its
// type, which a caller chooses (art-daddy/backlog#338).
describe("what a file's first bytes say it is", () => {
  const utf8 = (s: string) => new TextEncoder().encode(s);
  const sniff = (s: string | Uint8Array, whole = true) =>
    svgSniff(typeof s === "string" ? utf8(s) : s, whole);
  const utf16 = (s: string, le: boolean): Uint8Array => {
    const out = [le ? 0xff : 0xfe, le ? 0xfe : 0xff];
    for (const c of s) out.push(...(le ? [c.charCodeAt(0), 0] : [0, c.charCodeAt(0)]));
    return new Uint8Array(out);
  };

  it("text before any markup is no SVG's, and a DOCTYPE that declares nothing, or is cut off, reads as the XML reader reads it", () => {
    // However it goes on, and from a head too short to hold an element's name.
    expect(sniff("svg is not markup")).toBe("not-svg");
    expect(sniff("ab", false)).toBe("not-svg");
    // A DOCTYPE that names its DTD and declares nothing of its own.
    const named =
      `<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd">\n` +
      `<svg xmlns="http://www.w3.org/2000/svg"/>`;
    expect(sniff(named)).toBe("svg");
    expect(svgTextProblem(named)).toBeNull();
    // Cut off inside its declarations: not known from a head, no SVG when that is all of the file.
    const cut = `<!DOCTYPE svg [<!ENTITY a "b">`;
    expect(sniff(cut, false)).toBe("unknown");
    expect(sniff(cut)).toBe("not-svg");
    // A declaration written in the document's own notes declares nothing: what refers to it is the parser's to refuse.
    const noted =
      `<!DOCTYPE svg [ ]><svg xmlns="http://www.w3.org/2000/svg"><!-- <!ENTITY a "${"a".repeat(1000)}">` +
      `<!ENTITY b "${"&a;".repeat(2000)}"> --><text>&b;</text></svg>`;
    expect(svgTextProblem(noted)).toBeNull();
  });

  it("an SVG, after whatever XML lets come before its first element", () => {
    for (const text of [
      `<svg xmlns="http://www.w3.org/2000/svg"/>`,
      ` \r\n\t<svg>`,
      `<?xml version="1.0" encoding="UTF-8" standalone="no"?>\n<!-- Generator: Adobe Illustrator 27.0 -->\n<svg>`,
      ILLUSTRATOR,
      `<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd"><svg>`,
      `<?xml-stylesheet href="a.css"?><svg:svg xmlns:svg="http://www.w3.org/2000/svg"/>`,
      `<!DOCTYPE svg [<!ENTITY a "]>"><!-- ]> ' --><!ENTITY b '>'>]><svg/>`,
      `<!DOCTYPE svg [<!--]>-->]><svg/>`, // a comment shorter than its own markers
      // A processing instruction in the declarations holds brackets of its own (art-daddy/backlog#350).
      `<!DOCTYPE svg [<?editor value ] > still-inside-pi?>]><svg/>`,
      `<!DOCTYPE svg [<?a "?><!ENTITY b ']>'>]><svg/>`, // and a quote in one opens no literal
      `<svg width="10" height="10"><path d="M0 0h10"/></svg>`, // copied out of a web page
    ])
      expect(sniff(text), text).toBe("svg");
    expect(sniff(new Uint8Array([0xef, 0xbb, 0xbf, ...utf8("<svg/>")]))).toBe("svg");
    expect(sniff(utf16("<?xml version='1.0'?><svg/>", true))).toBe("svg");
    expect(sniff(utf16("<svg/>", false))).toBe("svg");
  });

  it("not an SVG when anything else comes first, however much like markup it looks", () => {
    for (const text of [
      "",
      " \n ",
      "hello",
      "<html><body><svg/></body></html>",
      "<!DOCTYPE html><html>",
      `<?xml version="1.0"?><root><svg/></root>`,
      "<svgx/>",
      "<SVG/>",
      "<svg", // a download cut off before anything of it
      "<!-- never closed",
      "<?xml never closed",
      `<!DOCTYPE svg [<!ENTITY a "b">`,
      // XML has one DOCTYPE: a second is no prolog of an SVG (and its declarations are none the check would read).
      `<!DOCTYPE svg><!DOCTYPE svg [<!ENTITY a "b">]><svg/>`,
    ])
      expect(sniff(text), JSON.stringify(text)).toBe("not-svg");
    for (const bytes of [
      [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], // PNG
      [0xff, 0xd8, 0xff, 0xe0], // JPEG
      [0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70], // MP4
      [0x52, 0x49, 0x46, 0x46], // WAV
      [0x1f, 0x8b, 0x08], // a gzipped SVG (.svgz), which is not one until unzipped
    ])
      expect(sniff(new Uint8Array(bytes)), JSON.stringify(bytes)).toBe("not-svg");
  });

  it("not yet known only from the start of a file that ends before its first element's name does", () => {
    for (const text of [
      "",
      "<!-- long",
      "<?xml version='1.0'?>",
      `<!DOCTYPE svg [<!ENTITY a "b">`,
      "<sv",
      "<svg",
    ])
      expect(sniff(text, false), JSON.stringify(text)).toBe("unknown");
    expect(sniff("<svg ", false)).toBe("svg");
    expect(sniff("<svgx ", false)).toBe("not-svg");
    expect(sniff("hello", false)).toBe("not-svg");
    expect(sniff(new Uint8Array([0x89, 0x50]), false)).toBe("not-svg");
  });

  // The rule that holds wherever a file is cut: nothing is decided before the first element's name is complete, and an
  // SVG is told once it is, whatever came before it.
  it("never decides before the first element's name is complete, and tells an SVG once it is", () => {
    const text = fc.stringMatching(/^[a-zA-Z0-9 .,;:=#/]*$/);
    const misc = fc.oneof(
      fc.constantFrom(" ", "\n", "\t", "\r\n"),
      text.map((s) => `<!--${s}-->`),
      text.map((s) => `<?pi ${s}?>`),
    );
    const decl = fc.oneof(
      text.map((s) => `<!ENTITY e "${s}>]'">`),
      text.map((s) => `<!ENTITY e '${s}>]"'>`),
      text.map((s) => `<!--${s} ]> -->`),
      text.map((s) => `<?pi ${s} ]> '"?>`),
    );
    const doctype = fc.array(decl, { maxLength: 4 }).map((ds) => `<!DOCTYPE svg [${ds.join("")}]>`);
    fc.assert(
      fc.property(
        fc.option(fc.constant(`<?xml version="1.0" encoding="UTF-8"?>`), { nil: "" }),
        fc.array(misc, { maxLength: 4 }),
        fc.option(doctype, { nil: "" }),
        fc.array(misc, { maxLength: 3 }),
        fc.constantFrom("svg", "svg:svg", "svgx", "html"),
        (xmlDecl, before, dt, after, root) => {
          const prolog = xmlDecl + before.join("") + dt + after.join("");
          const file = `${prolog}<${root} width="1"/>`;
          const named = prolog.length + 1 + root.length;
          for (let cut = 0; cut <= named; cut++)
            if (sniff(file.slice(0, cut), false) !== "unknown") return false;
          const verdict = root === "svg" || root === "svg:svg" ? "svg" : "not-svg";
          return sniff(file.slice(0, named + 1), false) === verdict && sniff(file) === verdict;
        },
      ),
      { numRuns: 300 },
    );
  });
});

// What a door makes of a file from what is in it (art-daddy/backlog#350): its first bytes, and all of it when its notes
// run on past those, so an SVG is never taken for something else because of how much a door looked at first.
describe("what a file is, told from as much of it as that takes", () => {
  const utf8 = (s: string) => new TextEncoder().encode(s);
  const SVG = `<svg xmlns="http://www.w3.org/2000/svg"/>`;
  const told = async (file: string, headBytes: number) => {
    const bytes = utf8(file);
    let reads = 0;
    const verdict = await svgByContent(bytes.subarray(0, headBytes), bytes.length, async () => {
      reads++;
      return bytes;
    });
    return { verdict, reads };
  };

  it("reads no further than the first bytes when they say what it is", async () => {
    expect(await told(SVG, 8)).toEqual({ verdict: { sniff: "svg", bytes: null }, reads: 0 });
    expect(await told("hello, world", 4)).toEqual({
      verdict: { sniff: "not-svg", bytes: null },
      reads: 0,
    });
  });

  it("reads all of one whose notes run past its first bytes, and tells an SVG from it", async () => {
    const file = `<!--${"n".repeat(100)}-->${SVG}`;
    expect(await told(file, 50)).toEqual({
      verdict: { sniff: "svg", bytes: utf8(file) },
      reads: 1,
    });
    expect(await told(`<!--${"n".repeat(100)}--><html/>`, 50)).toEqual({
      verdict: SVG_OPENS_LIKE_ONE,
      reads: 1,
    });
  });

  it("refuses, without reading on, one that starts like an SVG and is larger than one may be", async () => {
    const head = utf8(`<!--${"n".repeat(100)}`);
    let reads = 0;
    const readAll = async () => {
      reads++;
      return head;
    };
    expect(await svgByContent(head, SVG_MAX_BYTES + 1, readAll)).toEqual(
      svgTooBigToTell(SVG_MAX_BYTES + 1),
    );
    expect(reads).toBe(0);
    expect(svgTooBigToTell(SVG_MAX_BYTES + 1).tooBig).toBe(true);
    // At the limit it may still be an SVG, so all of it is read.
    expect(await svgByContent(head, SVG_MAX_BYTES, readAll)).toBe(SVG_OPENS_LIKE_ONE);
    expect(reads).toBe(1);
  });

  // The rule wherever the first look ends: an SVG is told as one, and nothing else is.
  it("calls an SVG one and nothing else one, wherever the first look ends", async () => {
    const text = fc.stringMatching(/^[a-zA-Z0-9 .,;:=#/]*$/);
    const misc = fc.oneof(
      fc.constantFrom(" ", "\n"),
      text.map((s) => `<!--${s}-->`),
      text.map((s) => `<?pi ${s}?>`),
    );
    const doctype = fc.constantFrom("", `<!DOCTYPE svg [<?pi ]> ?><!ENTITY e "]>">]>`);
    await fc.assert(
      fc.asyncProperty(
        fc.array(misc, { maxLength: 3 }),
        doctype,
        fc.array(misc, { maxLength: 3 }),
        fc.constantFrom("svg", "svg:svg", "svgx", "html"),
        fc.nat(),
        async (before, dt, after, root, at) => {
          const file = `${before.join("")}${dt}${after.join("")}<${root} width="1"/>`;
          const bytes = utf8(file);
          const head = bytes.subarray(0, at % (bytes.length + 1));
          const verdict = await svgByContent(head, bytes.length, async () => bytes);
          const firstLook = svgSniff(head, head.length >= bytes.length);
          if (root === "svg" || root === "svg:svg")
            return "sniff" in verdict && verdict.sniff === "svg";
          // Not one: said so, or refused in words when the first look could not say.
          return "sniff" in verdict
            ? verdict.sniff === "not-svg"
            : verdict === SVG_OPENS_LIKE_ONE && firstLook === "unknown";
        },
      ),
      { numRuns: 400 },
    );
  });
});

/** `text` written any way a browser reads the same: each character as itself, as a CSS hex escape (`\2f `) or a CSS
 *  character escape (`\/`, for one that is not a hex digit), each after a tab or line break a link loses, or none. */
function writtenAnyWay(text: string): fc.Arbitrary<string> {
  const way = fc.record({
    how: fc.constantFrom("itself", "hex", "char"),
    gap: fc.constantFrom("", "", "\t", "\n", "\r"),
  });
  return fc.array(way, { minLength: text.length, maxLength: text.length }).map((ways) =>
    [...text]
      .map((c, i) => {
        const { how, gap } = ways[i];
        if (how === "itself") return gap + c;
        if (how === "char" && !/[0-9a-f]/i.test(c)) return `${gap}\\${c}`;
        return `${gap}\\${c.codePointAt(0)!.toString(16)} `;
      })
      .join(""),
  );
}

/** Where a link sits: alone in an attribute, in a style, in a style sheet's rule or import, in a filter or fill. */
const PLACES: ((link: string) => string)[] = [
  (link) => `${link},%3Csvg%2F%3E`,
  (link) => `${link} ,%3Csvg%2F%3E`, // a space before the comma, which the link drops
  (link) => ` ${link};base64,PHN2Zy8+`,
  (link) => `mask-image: url(${link},%3Csvg%2F%3E)`,
  (link) => `rect { mask-image: url("${link};charset=utf-8,%3Csvg%2F%3E") }`,
  (link) => `@import url('${link};base64,cmVjdHtmaWxsOnJlZH0=');`,
  (link) => `url(${link},%3Csvg%2F%3E#f)`,
  (link) => `image-set("${link},x" 1x)`,
];

describe("a document written into an SVG, which the browser would draw unchecked", () => {
  // Each was measured loading and drawing in the Chromium the app ships or in WebKit, as an image, a mask, a filter or
  // a fill, or (a style sheet) as more style.
  const DOCUMENTS = [
    "image/svg+xml",
    "IMAGE/SVG+XML",
    "application/xml",
    "text/xml",
    "text/css",
    "text/html",
    "application/xhtml+xml",
  ];
  const INERT = [
    "image/png",
    "image/jpeg",
    "image/gif",
    "image/webp",
    "image/avif",
    "font/woff2",
    "application/font-woff",
    "application/x-font-ttf",
    "application/vnd.ms-fontobject",
    "application/octet-stream",
    "text/plain",
    "",
  ];

  it("is found however it is written and wherever it sits", () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...DOCUMENTS).chain((kind) => writtenAnyWay(`data:${kind}`)),
        fc.constantFrom(...PLACES),
        (link, place) => linksDocument(place(link)),
      ),
      { numRuns: 2000 },
    );
  });

  it("never takes a picture of pixels, a font or plain text for one, however it is written", () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...INERT).chain((kind) => writtenAnyWay(`data:${kind}`)),
        fc.constantFrom(...PLACES),
        (link, place) => !linksDocument(place(link)),
      ),
      { numRuns: 2000 },
    );
  });

  it("is found in the forms measured drawing in a browser", () => {
    for (const text of [
      "data:image/s\nvg+xml,%3Csvg/%3E", // WebKit drops the line break
      "data: image/svg+xml,%3Csvg/%3E", // both engines drop the space
      'mask-image: url("data:image\\2f svg\\2b xml,%3Csvg%3E")', // Chromium reads the escapes
      'mask-image: url("data:image/s\\\nvg+xml,%3Csvg%3E")', // a line continued in a CSS string
      'mask-image: url("da\tta:image/svg+xml,%3Csvg%3E")',
      '@import url("data:text/css;base64,cmVjdHtmaWxsOnJlZH0=");',
      "filter: url(data:application/xml,%3Csvg%3E#f)",
      "data:image%2Fsvg%2Bxml,%3Csvg%3E", // percent escapes, in case an engine reads them
    ])
      expect(linksDocument(text), JSON.stringify(text)).toBe(true);
  });

  it("is not seen in text that only looks like one", () => {
    for (const text of [
      'font-family: "\\5FAE\\8F6F\\96C5\\9ED1"', // Microsoft YaHei, as Illustrator writes it
      'content: "\\2014"',
      "metadata:text/css", // another scheme's name ends in "data"
      "Picture data: 2024",
      "url(#gradient)",
      "data:image/png;base64,iVBORw0KGgo\nAAAANSUhEUg", // a picture's base64, wrapped at 76 characters
    ])
      expect(linksDocument(text), JSON.stringify(text)).toBe(false);
  });

  it("reads CSS escapes as CSS does, and a code point no text can hold as the replacement character", () => {
    expect(asLinkRead("\\64 ata:\\69mage\\/png")).toBe("data:image/png");
    expect(asLinkRead("a\tb\nc\rd\fe")).toBe("abcde");
    expect(asLinkRead("\\0 \\110000 \\d800 x")).toBe("\uFFFD\uFFFD\uFFFDx");
    expect(asLinkRead("\\10ffff")).toBe(String.fromCodePoint(0x10ffff));
    expect(asLinkRead("end\\")).toBe("end\\");
  });
});
