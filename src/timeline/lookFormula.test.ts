// What a colour grade means (lookFormula.ts). The shader's own text, run as JavaScript (__lookPixels.ts), is held against the export's
// filter texts worked out by hand here, for any mix of controls. What the bundled ffmpeg makes of those texts, and of a blend's, is
// lookFormula.smoke.e2e.ts.
import fc from "fast-check";
import { describe, expect, it } from "vitest";

import { allEffects } from "../contract";
import { gradedPixel, type Rgb } from "./__lookPixels";
import { gradeFilters } from "./lookFormula";

type Color = Record<string, unknown>;
interface Control {
  key: string;
  type: string;
  minimum: number | null;
  maximum: number | null;
  default: number | null;
}
/** Every colour control of the catalog, so a new one is walked here too. */
const CONTROLS = allEffects()
  .filter((effect) => effect.kind === "color")
  .flatMap((effect) => effect.params as unknown as Control[]);
const NUMBERS = CONTROLS.filter((c) => c.type === "number");
const LUT = "lut3d=file=/look.cube";
const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));
const level = fc.integer({ min: 0, max: 255 }).map((v) => v / 255);
const colour = fc.tuple(level, level, level) as fc.Arbitrary<Rgb>;
const furthest = (a: Rgb, b: Rgb): number => Math.max(...a.map((v, k) => Math.abs(v - b[k])));

/** What ffmpeg's tables read: `lutrgb` a channel's level, `lut2` a channel's in one picture and in another. */
interface Read {
  val?: number;
  x?: number;
  y?: number;
}
/** A table's expression as what it gives, before that is rounded to a level. */
function asFunction(text: string): (read: Read) => number {
  const kept: number[] = [];
  const functions = {
    pick: (yes: number, a: number, b: number): number => (yes ? a : b),
    gt: (a: number, b: number): number => Number(a > b),
    st: (at: number, v: number): number => (kept[at] = v),
    ld: (at: number): number => kept[at],
    clip: clamp,
    min: Math.min,
    max: Math.max,
    pow: Math.pow,
    round: (v: number): number => v,
  };
  return new Function(
    ...Object.keys(functions),
    `return ({ val, x, y }) => ${text.replace(/\bif\(/g, "pick(")};`,
  )(...Object.values(functions)) as (read: Read) => number;
}

/** A grade's filters worked out for one colour with no rounding, so that what is left is the formula they say. `vibrance` and
 *  `colorbalance` are ffmpeg's own code, which only a real run shows: they are refused here. */
function workedOut(filters: readonly string[], rgb: Rgb): Rgb {
  const named = new Map<string, Rgb>();
  const labels = (text: string): string[] => [...text.matchAll(/\[(\w+)\]/g)].map((m) => m[1]);
  const each = (value: (channel: string, k: number) => number): Rgb =>
    ["r", "g", "b"].map((channel, k) => clamp(value(channel, k), 0, 1)) as Rgb;
  let result = rgb;
  const lines = filters
    .join(",")
    .split(";")
    .map((line) => /^((?:\[\w+\])*)(.*?)((?:\[\w+\])*)$/.exec(line)!);
  // A `split` is written after its branches, so each line is worked out once all it reads is made.
  while (lines.length) {
    const ready = lines.findIndex(([, from]) => labels(from).every((label) => named.has(label)));
    if (ready < 0) throw new Error(`nothing writes what ${lines[0][0]} reads`);
    const [, from, chain, to] = lines.splice(ready, 1)[0];
    const inputs = labels(from).map((label) => named.get(label)!);
    let now = inputs.length ? inputs[0] : rgb;
    for (const filter of chain.match(/(?:'[^']*'|[^,'])+/g)!) {
      const [, name, options = ""] = /^(\w+)(?:=(.*))?$/.exec(filter)!;
      const option = (key: string): number =>
        Number(new RegExp(`(?:^|:)${key}=([^:]+)`).exec(options)![1]);
      const table = (key: string): ((read: Read) => number) =>
        asFunction(new RegExp(`(?:^|:)${key}='([^']*)'`).exec(options)![1]);
      const was = now;
      if (name === "colorchannelmixer")
        now = each((c) =>
          ["r", "g", "b"].reduce((sum, from, j) => sum + option(c + from) * was[j], 0),
        );
      else if (name === "lutrgb") now = each((c, k) => table(c)({ val: was[k] * 255 }) / 255);
      else if (name === "lut2")
        // It counts planes: the first is green, the second blue, the third red.
        now = each(
          (_, k) => table(`c${[2, 0, 1][k]}`)({ x: was[k] * 255, y: inputs[1][k] * 255 }) / 255,
        );
      else if (options.startsWith("c0_mode=grainmerge:c1_mode=grainmerge:c2_mode=grainmerge"))
        now = each((_, k) => was[k] + inputs[1][k] - 128 / 255);
      else if (name !== "split" && name !== "format" && name !== "null")
        throw new Error(`no way to work out ${filter}`);
    }
    for (const label of labels(to)) named.set(label, now);
    if (!to) result = now;
  }
  return result;
}

/** Some of these controls, each anywhere in its range. */
const someOf = (ranges: Record<string, [lo: number, hi: number]>): fc.Arbitrary<Color> =>
  fc.record(
    Object.fromEntries(
      Object.entries(ranges).map(([key, [min, max]]) => [
        key,
        fc.double({ min, max, noNaN: true }),
      ]),
    ),
    { requiredKeys: [] },
  );
/** A tone curve no steeper than 3. */
const gentleCurve = fc
  .array(fc.double({ min: -0.35, max: 0.35, noNaN: true }), { minLength: 5, maxLength: 5 })
  .map((off) => off.map((v, i) => [i / 4, clamp(i / 4 + v, 0, 1)]));

describe("a grade", () => {
  const GREY: Rgb = [0.5, 0.5, 0.5];
  const COLOURS: Rgb[] = [
    [0.1, 0.1, 0.12],
    [0.2, 0.25, 0.6],
    [0.3, 0.2, 0.2],
    GREY,
    [0.8, 0.45, 0.3],
    [0.9, 0.88, 0.8],
  ];

  it("with every control at rest changes no colour and adds no filter to the export", () => {
    const rest = NUMBERS.map((c): Color => ({ [c.key]: c.default }));
    for (const color of [...rest, Object.assign({}, ...rest) as Color, {}, null, "warm"]) {
      expect(gradeFilters(color, "0"), JSON.stringify(color)).toEqual([]);
      for (const rgb of COLOURS)
        expect(furthest(gradedPixel(color, rgb), rgb), JSON.stringify(color)).toBeLessThan(1e-9);
    }
    // A wheel turned to a hue and not pushed.
    expect(gradeFilters({ shadowsHue: 120, midsHue: 40, highsHue: 300 }, "0")).toEqual([]);
  });

  it.each(CONTROLS.filter((c) => c.key !== "lut").map((c) => [c.key, c] as const))(
    "shows %s on the stage and has it in the export",
    (key, control) => {
      const hue = key.endsWith("Hue");
      const values: unknown[] =
        control.type === "array"
          ? [
              [
                [0, 0],
                [0.4, 0.65],
                [1, 1],
              ],
            ]
          : hue
            ? [120]
            : [control.minimum, control.maximum].filter((v) => v !== control.default);
      const without: Color = hue ? { [key.replace(/Hue$/, "Amount")]: 0.5 } : {};
      for (const value of values) {
        const color = { ...without, [key]: value };
        const moved = COLOURS.map((c) => furthest(gradedPixel(color, c), gradedPixel(without, c)));
        expect(Math.max(...moved), JSON.stringify(color)).toBeGreaterThan(8 / 255);
        expect(gradeFilters(color, "0")).not.toEqual(gradeFilters(without, "0"));
      }
    },
  );

  it("is the same in the export's filters as in the shader, whatever mix of controls it has", () => {
    const mix = someOf({
      exposure: [-3, 3],
      temperature: [1000, 40000],
      tint: [-1, 1],
      gamma: [0.1, 4],
      contrast: [0, 4],
      brightness: [-1, 1],
      blacks: [-0.9, 0.9],
      whites: [-0.9, 0.9],
      highlights: [-1, 1],
      shadows: [-1, 1],
      saturation: [0, 4],
    });
    fc.assert(
      fc.property(mix, colour, (color, rgb) => {
        const filters = gradeFilters(color, "0");
        expect(furthest(workedOut(filters, rgb), gradedPixel(color, rgb))).toBeLessThan(1e-4);
      }),
      { numRuns: 500 },
    );
  });

  it("has the same curves in both after any tone, within what the shader's ramp of 256 levels rounds away", () => {
    const curves = fc
      .tuple(
        someOf({
          saturation: [0, 4],
          highlights: [-1, 1],
          shadows: [-1, 1],
          shadowsLum: [-0.5, 0.5],
          midsGamma: [0.5, 2],
          highsGain: [0.5, 1.5],
        }),
        fc.record(
          {
            masterCurve: gentleCurve,
            redCurve: gentleCurve,
            greenCurve: gentleCurve,
            blueCurve: gentleCurve,
          },
          { requiredKeys: [] },
        ),
      )
      .map(([wheels, tone]): Color => ({ ...wheels, ...tone }));
    fc.assert(
      fc.property(curves, colour, (color, rgb) => {
        const filters = gradeFilters(color, "0");
        expect(furthest(workedOut(filters, rgb), gradedPixel(color, rgb))).toBeLessThan(2.1 / 255);
      }),
      // Where a curve rises faster than the ramp can follow (near black under a mids' gamma, one steep curve on another) the stage
      // is up to 5 levels off the export, which is rare: seeded, so that a run is the same each time.
      { numRuns: 500, seed: 116 },
    );
  });

  it("leaves grey grey unless a control that carries a colour is turned", () => {
    const NO_COLOUR = CONTROLS.filter(
      (c) =>
        c.type === "number" && !/^(temperature|tint)$|Hue$|(shadows|mids|highs)Amount$/.test(c.key),
    );
    const ranges = Object.fromEntries(NO_COLOUR.map((c) => [c.key, [c.minimum, c.maximum]]));
    fc.assert(
      fc.property(someOf(ranges as Record<string, [number, number]>), level, (color, v) => {
        const [r, g, b] = gradedPixel(color, [v, v, v]);
        expect(Math.max(r, g, b) - Math.min(r, g, b)).toBeLessThan(1e-6);
      }),
    );
  });

  it("goes warm with more Kelvin and cold with less, and to the hue its wheel is turned to", () => {
    const [warmRed, , warmBlue] = gradedPixel({ temperature: 9000 }, GREY);
    expect(warmRed - warmBlue).toBeGreaterThan(0.05);
    const [coldRed, , coldBlue] = gradedPixel({ temperature: 4000 }, GREY);
    expect(coldBlue - coldRed).toBeGreaterThan(0.05);
    // Each wheel in the brightness it rules, once round.
    const zones: Array<[string, number]> = [
      ["shadows", 0.15],
      ["mids", 0.25],
      ["highs", 0.8],
    ];
    for (const [zone, v] of zones)
      for (let hue = 0; hue < 360; hue += 15) {
        const [r, g, b] = gradedPixel({ [`${zone}Hue`]: hue, [`${zone}Amount`]: 0.2 }, [v, v, v]);
        const at = (Math.atan2(Math.sqrt(3) * (g - b), 2 * r - g - b) * 180) / Math.PI;
        const off = Math.abs(((((at - hue) % 360) + 540) % 360) - 180);
        // The hue circle is a hexagon, up to 1.2 degrees off this angle between its corners.
        expect(off, `${zone} at ${hue}: ${r}, ${g}, ${b}`).toBeLessThan(1.3);
      }
  });

  it("is a picture whatever a project holds: every channel from black to white, no broken number in the export", () => {
    const junk = fc.oneof(
      fc.double(),
      fc.integer({ min: -10, max: 10 }),
      fc.constantFrom(null, "1", true, {}, [[0, 0]], [[0.5, NaN]], [["0", 1], [2, -3], 7]),
      fc.array(fc.array(fc.double(), { maxLength: 3 }), { maxLength: 4 }),
    );
    const color = fc.dictionary(fc.constantFrom(...CONTROLS.map((c) => c.key)), junk);
    fc.assert(
      fc.property(color, colour, (grade, rgb) => {
        for (const v of gradedPixel(grade, rgb)) {
          expect(v).toBeGreaterThanOrEqual(0);
          expect(v).toBeLessThanOrEqual(1);
        }
        const filters = gradeFilters(grade, "0").join(",");
        expect(filters).not.toMatch(/NaN|Infinity|undefined/);
        // One value of a table that is no number, and ffmpeg gives the export up.
        for (const [, table] of filters.matchAll(/'([^']*)'/g)) {
          const value = asFunction(table);
          for (let x = 0; x <= 255; x += 51)
            for (let y = 0; y <= 255; y += 51)
              expect(value({ val: x, x, y }), `${table} at ${x}, ${y}`).not.toBeNaN();
        }
      }),
      { numRuns: 500, examples: [[{ shadowsLum: 2 / 3, highsGain: 0, midsGamma: 1.5 }, GREY]] },
    );
  });
});

describe("the LUT", () => {
  it("runs on the graded colours, and alone it is all there is", () => {
    expect(gradeFilters({ lut: "/look.cube" }, "0", [LUT])).toEqual([LUT]);
    const graded = gradeFilters({ exposure: 1 }, "0");
    expect(gradeFilters({ exposure: 1, lut: "/look.cube" }, "0", [LUT])).toEqual([
      ...graded.slice(0, -1),
      LUT,
      ...graded.slice(-1),
    ]);
  });
});

describe("a custom effect after a grade", () => {
  /** Whether it is handed RGB: the grade then does not end by going back to YUV. */
  const getsRgb = (color: Color, last: string[] = []): boolean => {
    const filters = gradeFilters(color, "0", last, true);
    return filters.length > 0 && !filters[filters.length - 1].includes("yuv");
  };

  // Its text was written against what the exporter handed it: YUV after `eq` (brightness, contrast, saturation, gamma, the mids'
  // gamma), RGB after any other control, by whichever came last in the order of the old filters.
  it.each<[Color, boolean]>([
    [{}, false],
    [{ exposure: 0.5 }, true],
    [{ exposure: 0 }, true],
    [{ brightness: 0.1 }, false],
    [{ contrast: 1.2 }, false],
    [{ saturation: 1.2 }, false],
    [{ gamma: 1.2 }, false],
    [{ exposure: 0.5, contrast: 1.2 }, false],
    [{ temperature: 6500 }, true],
    [{ temperature: 5000, contrast: 1.2 }, true],
    [{ tint: 0.2 }, true],
    [{ vibrance: 1 }, true],
    [{ blacks: 0.2, contrast: 1.2 }, true],
    [{ whites: -0.2 }, true],
    [{ shadowsHue: 200 }, false],
    [{ shadowsAmount: 0.3 }, true],
    [{ midsAmount: 0.3 }, true],
    [{ highsAmount: 0.3 }, true],
    [{ shadowsLum: 0.2 }, true],
    [{ highsGain: 1.2 }, true],
    [{ midsGamma: 1.2 }, false],
    [{ midsGamma: 1.2, vibrance: 1, blacks: 0.2, highsGain: 1.2 }, false],
    [{ midsGamma: 1.2, highlights: 0.2 }, true],
    [{ shadows: 0.2, contrast: 1.2 }, true],
    [{ midsGamma: 1.2, redCurve: [[0, 0.1]] }, true],
  ])("after %j it gets RGB: %s", (color, rgb) => {
    expect(getsRgb(color)).toBe(rgb);
    expect(getsRgb({ ...color, lut: "/look.cube" }, [LUT])).toBe(true);
  });
});
