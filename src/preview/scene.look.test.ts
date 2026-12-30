// The look a clip previews with: its colour grade, its effect stack and its tone curves, as the
// numbers the shader reads. A grade or an effect that reaches the shader as the wrong number previews
// a picture the export will not make, and nothing on screen says so. Where the export has a default
// for an effect parameter, an effect with no parameters must preview at that same default
// (render.ts effectFilters: blur 8, sharpen 1, grain 15, vignette 0.3, motion 3 frames, denoise 4,
// chroma #00FF00 at 0.3 / 0.1), and the levels a grade previews are the export's colorlevels points.
import fc from "fast-check";
import { describe, expect, it } from "vitest";

import { bakeCurves } from "../timeline/lookFormula";
import type { Timeline } from "../timeline/model";
import { buildScene, effectsOf, NEUTRAL_FX, type Layer } from "./scene";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

function still(extra: Record<string, unknown>): Layer {
  const timeline = {
    units: "frames",
    canvas: { width: 100, height: 100, fps: 30 },
    tracks: [
      {
        id: "v",
        kind: "video",
        z: 0,
        clips: [{ id: "a", media_ref: "a.png", timeline_in: 0, timeline_out: 30, ...extra }],
      },
    ],
  } as Any as Timeline;
  const layers = buildScene(timeline, 0, new Map()).layers;
  expect(layers).toHaveLength(1);
  return layers[0];
}

describe("an effect previews the parameter it was given", () => {
  it.each([
    ["blur", { radius: 10 }, (f: Any) => f.a[0], 10],
    ["sharpen", { sharpness: 2.5 }, (f: Any) => f.a[1], 2.5],
    ["grain", { grain: 40 }, (f: Any) => f.a[2], 0.4],
    ["vignette", { vignette: 0.7 }, (f: Any) => f.a[3], 0.7],
    ["glow", { intensity: 60 }, (f: Any) => f.b[0], 0.6],
    ["clarity", { clarity: 0.9 }, (f: Any) => f.b[2], 0.9],
    ["clarity", { dehaze: 0.4 }, (f: Any) => f.b[3], 0.4],
    ["motion", { frames: 6 }, (f: Any) => f.c[0], 9],
    ["denoise", { strength: 8 }, (f: Any) => f.c[1], 2],
    ["chroma", { similarity: 0.15 }, (f: Any) => f.c[2], 0.15],
    ["chroma", { blend: 0.4 }, (f: Any) => f.c[3], 0.4],
  ])("%s %j", (type, params, read, want) => {
    expect(read(effectsOf([{ type, params }]))).toBeCloseTo(want, 9);
  });

  it.each([
    ["blur", (f: Any) => f.a[0], 8],
    ["sharpen", (f: Any) => f.a[1], 1],
    ["grain", (f: Any) => f.a[2], 0.15],
    ["vignette", (f: Any) => f.a[3], 0.3],
    ["glow", (f: Any) => f.b[0], 0.25],
    ["clarity", (f: Any) => f.b[2], 0.3],
    ["motion", (f: Any) => f.c[0], 4.5],
    ["denoise", (f: Any) => f.c[1], 1],
    ["chroma", (f: Any) => f.c[2], 0.3],
    ["chroma", (f: Any) => f.c[3], 0.1],
  ])("%s with no parameters previews at the export's default", (type, read, want) => {
    // No `params` at all, the way an agent or an old project can write it.
    expect(read(effectsOf([{ type }]))).toBeCloseTo(want, 9);
  });

  it("leaves every slot it does not own neutral", () => {
    const fx = effectsOf([{ type: "blur", params: { radius: 5 } }]);
    expect(fx).toEqual({ ...NEUTRAL_FX, a: [5, 0, 0, 0] });
    expect(effectsOf([{ type: "clarity", params: { clarity: 0.5 } }]).b).toEqual([0, 0, 0.5, 0]);
  });

  it("caps the denoise smear at 4 px however strong the denoise", () => {
    expect(effectsOf([{ type: "denoise", params: { strength: 40 } }]).c[1]).toBe(4);
    expect(effectsOf([{ type: "denoise", params: { strength: 16 } }]).c[1]).toBe(4);
    expect(effectsOf([{ type: "denoise", params: { strength: 12 } }]).c[1]).toBe(3);
  });

  it("a glow with its own opacity keeps it; one without asks the shader for its default (-1)", () => {
    expect(effectsOf([{ type: "glow", params: { intensity: 40, opacity: 0.6 } }]).b).toEqual([
      0.4, 0.6, 0, 0,
    ]);
    expect(effectsOf([{ type: "glow", params: { intensity: 40 } }]).b[1]).toBe(-1);
  });

  it("stacks every effect of the list, in any order, and skips entries that are not effects", () => {
    const fx = effectsOf([
      null,
      7,
      "blur",
      { type: "vignette", params: { vignette: 0.5 } },
      { type: "custom", params: { expr: "hflip" } },
      { type: "blur", params: { radius: 3 } },
      { type: "chroma", params: { color: "#0000FF", similarity: 0.2, blend: 0.05 } },
    ]);
    expect(fx.a).toEqual([3, 0, 0, 0.5]);
    expect(fx.c).toEqual([0, 0, 0.2, 0.05]);
    expect(fx.key).toEqual([0, 0, 1]);
  });

  it("reads only numeric parameters: a number written as text falls back to the default", () => {
    expect(effectsOf([{ type: "blur", params: { radius: "20" } }]).a[0]).toBe(8);
  });
});

describe("the chroma key colour", () => {
  it.each([
    ["#FF0000", [1, 0, 0]],
    ["#00ff00", [0, 1, 0]],
    ["0000FF", [0, 0, 1]],
    ["#F00", [1, 0, 0]],
    ["#0F0", [0, 1, 0]],
    ["#00F", [0, 0, 1]],
    ["#336699", [0x33 / 255, 0x66 / 255, 0x99 / 255]],
    ["#36C", [0x33 / 255, 0x66 / 255, 0xcc / 255]],
    ["#336699FF", [0x33 / 255, 0x66 / 255, 0x99 / 255]],
  ])("%s keys out %j", (color, rgb) => {
    const key = effectsOf([{ type: "chroma", params: { color } }]).key;
    key.forEach((v, i) => expect(v).toBeCloseTo(rgb[i], 9));
  });

  it("keys out green when no colour is given", () => {
    expect(effectsOf([{ type: "chroma", params: { similarity: 0.2 } }]).key).toEqual([0, 1, 0]);
  });
});

describe("the clip-level glow", () => {
  it("a number is the glow strength in percent, with the shader's default opacity", () => {
    const fx = effectsOf(undefined, 80);
    expect(fx.b).toEqual([0.8, -1, 0, 0]);
    expect(fx.a).toEqual([0, 0, 0, 0]);
  });

  it("an object carries its amount and its opacity", () => {
    expect(effectsOf([], { amount: 50, opacity: 0.7 }).b).toEqual([0.5, 0.7, 0, 0]);
    expect(effectsOf([], { amount: 50 }).b).toEqual([0.5, -1, 0, 0]);
  });

  it("no glow at all is neutral: zero, a negative, a missing or a non-numeric amount", () => {
    for (const glow of [0, -20, {}, { amount: 0 }, { amount: "50" }, null, "80"])
      expect(effectsOf([], glow), JSON.stringify(glow)).toEqual(NEUTRAL_FX);
  });

  it("wins over a glow in the effect list, opacity included, while the rest of the list still applies", () => {
    const fx = effectsOf(
      [
        { type: "glow", params: { intensity: 10, opacity: 0.2 } },
        { type: "blur", params: { radius: 4 } },
      ],
      { amount: 30, opacity: 0.9 },
    );
    expect(fx.b).toEqual([0.3, 0.9, 0, 0]);
    expect(fx.a[0]).toBe(4);
  });
});

describe("the colour grade a clip previews with", () => {
  it("passes every primary through as set", () => {
    const l = still({ color: { brightness: -0.1, contrast: 1.3, saturation: 0.4, gamma: 1.6 } });
    expect(l.eq).toEqual([-0.1, 1.3, 0.4, 1.6]);
  });

  it("keeps unset or non-numeric primaries at identity", () => {
    expect(still({ color: { exposure: 0.5 } }).eq).toEqual([0, 1, 1, 1]);
    expect(still({ color: { brightness: "0.5", contrast: null } }).eq).toEqual([0, 1, 1, 1]);
  });

  it("a grade that is not an object is no grade", () => {
    for (const color of ["warm", 3, true, null]) {
      const l = still({ color });
      expect([l.eq, l.exposure, l.wb, l.levels, l.hs]).toEqual([
        [0, 1, 1, 1],
        0,
        [1, 1, 1],
        [0, 1, 0, 1],
        [0, 0],
      ]);
    }
  });

  it("carries exposure, highlights and shadows as set", () => {
    const l = still({ color: { exposure: -0.7, highlights: 0.3, shadows: -0.2 } });
    expect(l.exposure).toBe(-0.7);
    expect(l.hs).toEqual([0.3, -0.2]);
  });

  it("6500 K is neutral; warmer pushes red up and blue down by the same amount, and cooler the reverse", () => {
    expect(still({ color: { temperature: 6500 } }).wb).toEqual([1, 1, 1]);
    const warm = still({ color: { temperature: 13000 } }).wb;
    const cool = still({ color: { temperature: 0 } }).wb;
    expect(warm[0]).toBeCloseTo(1.2, 9);
    expect(warm[2]).toBeCloseTo(0.8, 9);
    expect(cool[0]).toBeCloseTo(0.8, 9);
    expect(cool[2]).toBeCloseTo(1.2, 9);
    expect([warm[1], cool[1]]).toEqual([1, 1]); // temperature never moves green
  });

  it("tint moves green only", () => {
    expect(still({ color: { tint: 1 } }).wb).toEqual([1, 1.1, 1]);
    const magenta = still({ color: { tint: -0.5 } }).wb;
    expect(magenta[1]).toBeCloseTo(0.95, 9);
    expect([magenta[0], magenta[2]]).toEqual([1, 1]);
  });

  // [input black, input white, output black, output white]: the export's colorlevels
  // rimin/rimax/romin/romax for the same grade.
  it.each([
    [{ blacks: -0.4 }, [0.2, 1, 0, 1]],
    [{ blacks: 0.4 }, [0, 1, 0.2, 1]],
    [{ whites: 0.4 }, [0, 0.8, 0, 1]],
    [{ whites: -0.4 }, [0, 1, 0, 0.8]],
    [{ blacks: 0.6, whites: -0.2 }, [0, 1, 0.3, 0.9]],
    [{}, [0, 1, 0, 1]],
  ])("levels for %j are the export's black and white points %j", (color, want) => {
    const got = still({ color }).levels;
    got.forEach((v, i) => expect(v).toBeCloseTo(want[i], 9));
  });
});

describe("the tone-curve ramp", () => {
  const at = (lut: Uint8Array, i: number, ch: number) => lut[i * 4 + ch];

  it("bakes each channel's curve into its own lane and leaves the others at identity", () => {
    const half: [number, number][] = [
      [0, 0],
      [1, 0.5],
    ];
    for (const [key, lane] of [
      ["redCurve", 0],
      ["greenCurve", 1],
      ["blueCurve", 2],
      ["masterCurve", 3],
    ] as const) {
      const lut = bakeCurves({ [key]: half })!;
      expect(lut, key).toBeDefined();
      for (let ch = 0; ch < 4; ch++)
        expect([key, ch, at(lut, 255, ch)]).toEqual([key, ch, ch === lane ? 128 : 255]);
      expect(at(lut, 100, lane)).toBe(Math.round(255 * (100 / 255) * 0.5));
    }
  });

  it("the identity curve is the identity ramp in every lane", () => {
    const id: [number, number][] = [
      [0, 0],
      [1, 1],
    ];
    const lut = bakeCurves({ masterCurve: id, redCurve: id, greenCurve: id, blueCurve: id })!;
    for (let i = 0; i < 256; i++) for (let ch = 0; ch < 4; ch++) expect(at(lut, i, ch)).toBe(i);
  });

  it("is flat before the first control point and after the last", () => {
    const lut = bakeCurves({
      masterCurve: [
        [0.4, 0.2],
        [0.6, 1],
      ],
    })!;
    for (const i of [0, 50, 102]) expect(at(lut, i, 3)).toBe(51);
    for (const i of [153, 154, 200, 255]) expect(at(lut, i, 3)).toBe(255);
    // In between it rises along the straight line joining the two points: 255 * (4x - 1.4).
    expect(at(lut, 115, 3)).toBe(103);
    expect(at(lut, 128, 3)).toBe(155);
  });

  it("goes through every control point and is straight between neighbours", () => {
    // Control points on whole steps of the ramp, so each lands on an entry.
    fc.assert(
      fc.property(
        fc.uniqueArray(fc.integer({ min: 0, max: 255 }), { minLength: 2, maxLength: 6 }),
        fc.array(fc.integer({ min: 0, max: 255 }), { minLength: 6, maxLength: 6 }),
        (xs, ys) => {
          const sorted = [...xs].sort((a, b) => a - b);
          const pts = sorted.map((x, i) => [x / 255, ys[i] / 255] as [number, number]);
          // Handed over in reverse: the ramp must not depend on the order they are stored in.
          const lut = bakeCurves({ masterCurve: [...pts].reverse() })!;
          sorted.forEach((x, i) => expect(at(lut, x, 3)).toBe(ys[i]));
          for (let k = 1; k < sorted.length; k++) {
            const [x0, x1] = [sorted[k - 1], sorted[k]];
            if (x1 - x0 < 2) continue;
            const mid = Math.floor((x0 + x1) / 2);
            const want = ys[k - 1] + ((ys[k] - ys[k - 1]) * (mid - x0)) / (x1 - x0);
            expect(Math.abs(at(lut, mid, 3) - want)).toBeLessThanOrEqual(0.5 + 1e-6);
          }
        },
      ),
    );
  });

  it("ignores control points that are not [number, number] pairs and clamps the rest into 0..1", () => {
    const lut = bakeCurves({
      masterCurve: [null, "x", [null, 1], ["0.5", 1], [-0.5, -1], [1.5, "1"], 3],
    })!;
    // What is left is (0, 0) and (1, 1): the identity.
    for (const i of [0, 64, 128, 255]) expect(at(lut, i, 3)).toBe(i);
  });

  it("a curve list that is not a list, or holds no usable point, is no curve", () => {
    expect(bakeCurves({ masterCurve: "S" })).toBeUndefined();
    expect(bakeCurves({ masterCurve: [[null, 1]], redCurve: {} })).toBeUndefined();
    expect(bakeCurves("curves")).toBeUndefined();
    expect(bakeCurves(null)).toBeUndefined();
  });

  it("a graded clip carries its ramp to the shader; an ungraded one carries none", () => {
    const graded = still({
      color: {
        blueCurve: [
          [0, 1],
          [1, 0],
        ],
      },
    });
    expect(graded.curve).toBeInstanceOf(Uint8Array);
    expect(at(graded.curve!, 0, 2)).toBe(255);
    expect(at(graded.curve!, 255, 2)).toBe(0);
    expect(still({ color: { exposure: 1 } }).curve).toBeUndefined();
    expect("curve" in still({})).toBe(false);
  });

  it("a clip's effect stack and glow reach its layer", () => {
    const l = still({ effects: [{ type: "vignette", params: { vignette: 0.6 } }], glow: 40 });
    expect(l.fx.a[3]).toBe(0.6);
    expect(l.fx.b).toEqual([0.4, -1, 0, 0]);
    expect(still({}).fx).toEqual(NEUTRAL_FX);
  });
});
