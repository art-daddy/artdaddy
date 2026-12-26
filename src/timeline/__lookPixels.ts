// What one pixel of an exported frame must show, for tests. A grade: the TEXT of the preview's shader (lookFormula.ts) turned into
// JavaScript and run, so a test holds a frame against what the stage draws and not against a copy of the formula kept in the test. The
// text keeps to scalar arithmetic for this (JavaScript cannot add two vectors), which `run` relies on. A blend: the textbook's formulas.
import { GRADE_GLSL, bakeCurves, gradeOf } from "./lookFormula";
import type { BlendKind } from "./renderPlan";

/** Red, green, blue, 0..1. */
export type Rgb = [number, number, number];
interface Vec {
  r: number;
  g: number;
  b: number;
  a: number;
  x: number;
  y: number;
  z: number;
  w: number;
}
const vec = (x: number, y: number, z = 0, w = 0): Vec => ({ r: x, g: y, b: z, a: w, x, y, z, w });
const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));

/** GLSL's functions the text uses, `texture` reading a 256x1 ramp as the GPU does: linearly between texel centres. */
const GLSL = {
  clamp,
  max: Math.max,
  min: Math.min,
  pow: Math.pow,
  sign: Math.sign,
  vec2: vec,
  vec3: vec,
  smoothstep: (lo: number, hi: number, v: number): number => {
    const t = clamp((v - lo) / (hi - lo), 0, 1);
    return t * t * (3 - 2 * t);
  },
  texture: (ramp: Uint8Array, at: Vec): Vec => {
    const x = clamp(at.x * 256 - 0.5, 0, 255);
    const i = Math.min(254, Math.floor(x));
    const read = (k: number): number =>
      (ramp[i * 4 + k] + (ramp[i * 4 + 4 + k] - ramp[i * 4 + k]) * (x - i)) / 255;
    return vec(read(0), read(1), read(2), read(3));
  },
};

const TYPE = String.raw`\b(?:float|int|vec[234]|mat3|sampler2D)\s+`;
/** The functions of a GLSL text, as JavaScript. */
function run(text: string): Record<string, (...args: unknown[]) => Vec> {
  const names: string[] = [];
  const js = text
    .replace(
      new RegExp(`${TYPE}(\\w+)\\(([^)]*)\\)\\s*\\{`, "g"),
      (_, name: string, params: string) => {
        names.push(name);
        return `function ${name}(${params.replace(new RegExp(TYPE, "g"), "")}) {`;
      },
    )
    .replace(new RegExp(`${TYPE}(\\w+)\\s*=`, "g"), "let $1 =");
  return new Function(...Object.keys(GLSL), `${js}\nreturn { ${names.join(", ")} };`)(
    ...Object.values(GLSL),
  );
}
const grade = run(GRADE_GLSL);
const rgbOf = (v: Vec): Rgb => [v.r, v.g, v.b];

/** A pixel as the stage grades it with a clip's `color`. */
export function gradedPixel(color: unknown, rgb: Rgb): Rgb {
  const g = gradeOf(color);
  const ramp = bakeCurves(color);
  const wheels = g.wheels ?? [0, 0, 0, 0, 0, 0, 0, 0, 0];
  const stops = 2 ** g.exposure;
  return rgbOf(
    grade.artdaddy_grade(
      vec(...rgb),
      vec(g.wb[0] * stops, g.wb[1] * stops, g.wb[2] * stops),
      vec(...g.eq),
      vec(...g.levels),
      vec(...g.hs),
      g.vibrance ?? 0,
      [0, 3, 6].map((k) => vec(wheels[k], wheels[k + 1], wheels[k + 2])),
      ramp ? 1 : 0,
      ramp,
    ),
  );
}

/** What a mode makes of a layer's `s` over `d` where the layer is wholly there (W3C, Compositing and Blending; `add` is Photoshop's
 *  Linear Dodge). */
const BLENDED: Record<BlendKind, (d: number, s: number) => number> = {
  normal: (_, s) => s,
  multiply: (d, s) => d * s,
  screen: (d, s) => 1 - (1 - d) * (1 - s),
  overlay: (d, s) => (d < 0.5 ? 2 * d * s : 1 - 2 * (1 - d) * (1 - s)),
  add: (d, s) => Math.min(1, d + s),
};

/** A pixel where a layer's `s`, its alpha `a`, lies over `d` in a blend mode: that share of the way from `d` to the whole blend. */
export function blendedPixel(mode: BlendKind, s: Rgb, a: number, d: Rgb): Rgb {
  return d.map((v, k) => (1 - a) * v + a * BLENDED[mode](v, s[k])) as Rgb;
}
