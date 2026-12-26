// What a colour grade and a blend mode MEAN, and the ffmpeg filters that draw them (art-daddy/backlog#116 and #118). The export
// once had a meaning of its own: it lifted highlights with a curve where the preview goes by brightness, warmed a picture by another
// scale and blended ffmpeg's YUV planes instead of colours, so a film came out in other colours than the ones chosen on the stage.
//
// A grade: every control becomes numbers ONCE (`gradeOf`, `curvesOf`), the formula is the preview shader's own text (`GRADE_GLSL`),
// and `gradeFilters` says the same in ffmpeg's filters. A blend mode: the table at `blendLines`. lookFormula.smoke.e2e.ts holds
// frames of the bundled ffmpeg to both on a table of colours, for every control and every mode, so a change to one side alone
// fails there.
import type { BlendKind } from "./renderPlan";

/** The brightness weights of the shader's saturation, highlights and shadows (BT.601's). */
const LUMA = [0.299, 0.587, 0.114] as const;
/** The brightness weights of ffmpeg's `vibrance` (BT.709's; it had red and blue the wrong way round until July 2025). */
const VIBRANCE_LUMA = [0.212656, 0.715158, 0.072186] as const;

export interface Grade {
  /** brightness, contrast, saturation, gamma */
  eq: [number, number, number, number];
  /** stops */
  exposure: number;
  /** The gain of red, green and blue the temperature and the tint give. */
  wb: [number, number, number];
  /** black in, white in, black out, white out */
  levels: [number, number, number, number];
  /** highlights, shadows */
  hs: [number, number];
  /** Absent when it is 0. */
  vibrance?: number;
  /** The three colour wheels' pushes: shadows r g b, mids r g b, highs r g b. Absent when no wheel is turned. */
  wheels?: number[];
}

export const NEUTRAL_GRADE: Grade = {
  eq: [0, 1, 1, 1],
  exposure: 0,
  wb: [1, 1, 1],
  levels: [0, 1, 0, 1],
  hs: [0, 0],
};

const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));

type Knob = (key: string, neutral: number, lo?: number, hi?: number) => number;
/** Reads a control of a clip's `color`: its number held in lo..hi, or `neutral` when it is not one. */
function knobs(color: unknown): Knob {
  const c = (color && typeof color === "object" ? color : {}) as Record<string, unknown>;
  return (key, neutral, lo = -1e6, hi = 1e6) => {
    const v = c[key];
    return typeof v === "number" && Number.isFinite(v) ? clamp(v, lo, hi) : neutral;
  };
}

/** The pure colour of a hue in degrees, each channel 0..1. */
function hueRgb(degrees: number): [number, number, number] {
  const channel = (at: number): number => {
    const d = Math.abs(((((degrees - at) % 360) + 540) % 360) - 180);
    return clamp(2 - d / 60, 0, 1);
  };
  return [channel(0), channel(120), channel(240)];
}

/** A clip's `color` as the numbers of the formula. The limits only keep the arithmetic finite (a gamma of 0, a temperature past
 *  the point where blue is gone); every value a panel or the assistant can set is inside them. More Kelvin is a WARMER picture, as in
 *  every editor; ffmpeg's own `colortemperature` goes the other way. */
export function gradeOf(color: unknown): Grade {
  if (!color || typeof color !== "object") return NEUTRAL_GRADE;
  const n = knobs(color);
  const warmth = (n("temperature", 6500) - 6500) / 6500;
  const blacks = n("blacks", 0, -1, 1);
  const whites = n("whites", 0, -1, 1);
  const vibrance = n("vibrance", 0, -2, 2);
  const wheels = ["shadows", "mids", "highs"].flatMap((zone) => {
    const amount = n(`${zone}Amount`, 0, 0, 1);
    return hueRgb(n(`${zone}Hue`, 0)).map((v) => (v - 0.5) * amount);
  });
  return {
    eq: [n("brightness", 0), n("contrast", 1), n("saturation", 1, 0, 4), n("gamma", 1, 0.1, 10)],
    exposure: n("exposure", 0, -10, 10),
    wb: [
      Math.max(0, 1 + warmth * 0.2),
      Math.max(0, 1 + n("tint", 0) * 0.1),
      Math.max(0, 1 - warmth * 0.2),
    ],
    levels: [
      blacks < 0 ? -blacks * 0.5 : 0,
      whites > 0 ? 1 - whites * 0.5 : 1,
      blacks > 0 ? blacks * 0.5 : 0,
      whites < 0 ? 1 + whites * 0.5 : 1,
    ],
    hs: [n("highlights", 0, -1, 1), n("shadows", 0, -1, 1)],
    ...(vibrance !== 0 ? { vibrance } : {}),
    ...(wheels.some((v) => v !== 0) ? { wheels } : {}),
  };
}

// ---------------------------------------------------------------------------
// The curves: the end of a grade, one value in and one out

export type Point = [number, number];

/** A tone curve's points in 0..1, in order. */
function curvePoints(v: unknown): Point[] {
  if (!Array.isArray(v)) return [];
  return v
    .filter((p): p is unknown[] => Array.isArray(p) && Number.isFinite(p[0]))
    .map((p): Point => [clamp(p[0] as number, 0, 1), clamp(Number(p[1]), 0, 1)])
    .filter(([, y]) => !Number.isNaN(y))
    .sort((a, b) => a[0] - b[0]);
}

/** A curve at `x`: straight lines between its points, flat outside them; no points: `x`. */
export function curveAt(points: readonly Point[], x: number): number {
  if (points.length === 0) return x;
  if (x <= points[0][0]) return points[0][1];
  for (let i = 1; i < points.length; i++) {
    const [x0, y0] = points[i - 1];
    const [x1, y1] = points[i];
    if (x <= x1) return x1 === x0 ? y0 : y0 + ((y1 - y0) * (x - x0)) / (x1 - x0);
  }
  return points[points.length - 1][1];
}

/** What runs on each channel after the wheels, in this order. */
interface Curves {
  /** The wheels' own brightness: the shadows' lift and the highlights' gain. */
  lum: Point[];
  /** The mids wheel's gamma; 1: none. */
  gamma: number;
  master: Point[];
  /** red, green, blue */
  own: [Point[], Point[], Point[]];
}

function curvesOf(color: unknown): Curves | null {
  if (!color || typeof color !== "object") return null;
  const c = color as Record<string, unknown>;
  const n = knobs(color);
  const lift = n("shadowsLum", 0);
  const gain = n("highsGain", 1);
  const curves: Curves = {
    lum:
      lift === 0 && gain === 1
        ? []
        : [
            [0, 0],
            [0.2, clamp(0.2 + lift * 0.3, 0, 1)],
            [0.8, clamp(0.8 * gain, 0, 1)],
            [1, 1],
          ],
    gamma: n("midsGamma", 1, 0.1, 10),
    master: curvePoints(c.masterCurve),
    own: [curvePoints(c.redCurve), curvePoints(c.greenCurve), curvePoints(c.blueCurve)],
  };
  const none =
    !curves.lum.length &&
    curves.gamma === 1 &&
    !curves.master.length &&
    curves.own.every((points) => !points.length);
  return none ? null : curves;
}

/** The curves as the shader reads them: a 256x1 RGBA ramp, each channel's own curve in R, G and B and what runs before it, the
 *  same for the three, in A. Undefined when the grade has none, so the common path uploads nothing. */
export function bakeCurves(color: unknown): Uint8Array | undefined {
  const curves = curvesOf(color);
  if (!curves) return undefined;
  const out = new Uint8Array(256 * 4);
  for (let i = 0; i < 256; i++) {
    const x = i / 255;
    curves.own.forEach((points, k) => {
      out[i * 4 + k] = Math.round(255 * curveAt(points, x));
    });
    const shared = curveAt(curves.master, curveAt(curves.lum, x) ** (1 / curves.gamma));
    out[i * 4 + 3] = Math.round(255 * shared);
  }
  return out;
}

// ---------------------------------------------------------------------------
// The formula: the shader's text

/** A number as GLSL takes a float: `1` alone is an int there, and the whole compositor would fail to compile. */
const f = (n: number): string => n.toFixed(8);
const weigh = (w: readonly [number, number, number]): string =>
  `${f(w[0])} * c.r + ${f(w[1])} * c.g + ${f(w[2])} * c.b`;

/** The whole grade of one pixel, `artdaddy_grade`, in the order it runs. Only the arithmetic __lookPixels.ts can run as well. */
export const GRADE_GLSL = `// One channel: white balance and exposure (gain), gamma, contrast, brightness, then the levels.
float artdaddy_point(float v, float gain, vec4 eq, vec4 levels) {
  float x = pow(max(v * gain, 0.0), 1.0 / eq.w);
  x = (x - 0.5) * eq.y + 0.5 + eq.x;
  x = clamp((x - levels.x) / max(0.0001, levels.y - levels.x), 0.0, 1.0);
  return x * (levels.w - levels.z) + levels.z;
}
// Shadows and highlights by the pixel's brightness, and saturation.
vec3 artdaddy_tone(vec3 c, vec2 hs, float saturation) {
  float l = ${weigh(LUMA)};
  float lift = hs.y * 0.3 * (1.0 - smoothstep(0.0, 0.5, l)) + hs.x * 0.3 * smoothstep(0.5, 1.0, l);
  return vec3(
    clamp(l + (c.r - l) * saturation + lift, 0.0, 1.0),
    clamp(l + (c.g - l) * saturation + lift, 0.0, 1.0),
    clamp(l + (c.b - l) * saturation + lift, 0.0, 1.0));
}
// ffmpeg's vibrance.
vec3 artdaddy_vibrance(vec3 c, float amount) {
  float l = ${weigh(VIBRANCE_LUMA)};
  float spread = max(c.r, max(c.g, c.b)) - min(c.r, min(c.g, c.b));
  float k = 1.0 + amount * (1.0 + sign(amount) * spread);
  return vec3(
    clamp(l + (c.r - l) * k, 0.0, 1.0),
    clamp(l + (c.g - l) * k, 0.0, 1.0),
    clamp(l + (c.b - l) * k, 0.0, 1.0));
}
// ffmpeg's colorbalance: one channel's push in the shadows (s), the mids (m) and the highs (h), l the brightest plus the darkest channel.
float artdaddy_wheel(float v, float l, float s, float m, float h) {
  float shadows = clamp((0.333 - l) * 4.0 + 0.5, 0.0, 1.0);
  float mids = clamp((l - 0.333) * 4.0 + 0.5, 0.0, 1.0) * clamp((0.667 - l) * 4.0 + 0.5, 0.0, 1.0);
  float highs = clamp((l - 0.667) * 4.0 + 0.5, 0.0, 1.0);
  return clamp(v + 0.7 * (s * shadows + m * mids + h * highs), 0.0, 1.0);
}
vec3 artdaddy_wheels(vec3 c, mat3 w) {
  float l = max(c.r, max(c.g, c.b)) + min(c.r, min(c.g, c.b));
  return vec3(
    artdaddy_wheel(c.r, l, w[0].r, w[1].r, w[2].r),
    artdaddy_wheel(c.g, l, w[0].g, w[1].g, w[2].g),
    artdaddy_wheel(c.b, l, w[0].b, w[1].b, w[2].b));
}
// The ramp of bakeCurves: what the three channels share (a), then each channel's own curve.
vec3 artdaddy_curves(vec3 c, sampler2D ramp) {
  float r = texture(ramp, vec2((c.r * 255.0 + 0.5) / 256.0, 0.5)).a;
  float g = texture(ramp, vec2((c.g * 255.0 + 0.5) / 256.0, 0.5)).a;
  float b = texture(ramp, vec2((c.b * 255.0 + 0.5) / 256.0, 0.5)).a;
  return vec3(
    texture(ramp, vec2((r * 255.0 + 0.5) / 256.0, 0.5)).r,
    texture(ramp, vec2((g * 255.0 + 0.5) / 256.0, 0.5)).g,
    texture(ramp, vec2((b * 255.0 + 0.5) / 256.0, 0.5)).b);
}
vec3 artdaddy_grade(vec3 c, vec3 gain, vec4 eq, vec4 levels, vec2 hs, float vibrance, mat3 wheels, int curved, sampler2D ramp) {
  vec3 o = vec3(
    artdaddy_point(c.r, gain.r, eq, levels),
    artdaddy_point(c.g, gain.g, eq, levels),
    artdaddy_point(c.b, gain.b, eq, levels));
  o = artdaddy_tone(o, hs, eq.z);
  if (vibrance != 0.0) o = artdaddy_vibrance(o, vibrance);
  o = artdaddy_wheels(o, wheels);
  if (curved == 1) o = artdaddy_curves(o, ramp);
  return o;
}`;

// ---------------------------------------------------------------------------
// The same grade in ffmpeg's filters

/** A number as ffmpeg's options and expressions read it. */
const num = (v: number): string => String(Number(v.toPrecision(8)));

const CHANNELS = ["r", "g", "b"] as const;
/** What a graded clip is worked in: planar RGB of 8 bits, with alpha when the clip has it.
 *
 *  Three traps in the ffmpeg the app ships, each found the hard way. A filter shares a frame out among threads, and a row of short ones
 *  can leave all of them waiting for good on a busy computer: as few filters as can be, and one thread where that costs nothing.
 *  `colorlevels` gives black at 10 to 14 bits. And `haldclut`, one table for all colours, reads planar RGB in the wrong order (right
 *  only since ffmpeg's master of December 2026). */
const RGB = "format=pix_fmts=gbrp|gbrap";
/** What a graded clip goes on in: 4:2:0 as every other clip, or 4:4:4 when a filter after it needs every pixel's colour (a saved
 *  custom crop one pixel wide). */
const GRADED = "format=pix_fmts=yuv420p|yuva420p|yuv444p|yuva444p";

/** A level 0..255: the value `from` (0..1) through `steps`, each an expression of the value so far (`ld(0)`). */
const through = (from: string, steps: readonly string[]): string =>
  `0*st(0,${from})+${steps.map((step) => `0*st(0,${step})+`).join("")}round(255*ld(0))`;
/** A table for each channel, one value in and one out. The filter works it out for 65536 values, so the ones 8 bits have no use for are
 *  cut first. */
const tables = (each: ReadonlyArray<readonly string[]>): string =>
  `lutrgb=${CHANNELS.map((c, k) => `${c}='if(gt(val,255),0,${through("val/255", each[k])})'`).join(":")}`;

/** `artdaddy_point` for one channel: one step, or none when it changes nothing. */
function pointSteps(grade: Grade, channel: number): string[] {
  const gain = grade.wb[channel] * 2 ** grade.exposure;
  const [brightness, contrast, , gamma] = grade.eq;
  const [inBlack, inWhite, outBlack, outWhite] = grade.levels;
  const span = Math.max(1e-4, inWhite - inBlack);
  const slope = contrast / span;
  const shift = (0.5 - 0.5 * contrast + brightness - inBlack) / span;
  const levelled = outBlack !== 0 || outWhite !== 1;
  if (gain === 1 && gamma === 1 && slope === 1 && shift === 0 && !levelled) return [];
  const gained = gain === 1 ? "ld(0)" : `${num(gain)}*ld(0)`;
  const curved = gamma === 1 ? gained : `pow(${gained},${num(1 / gamma)})`;
  const point = `clip(${num(slope)}*${curved}+${num(shift)},0,1)`;
  return [levelled ? `${num(outBlack)}+${num(outWhite - outBlack)}*${point}` : point];
}

/** `curveAt` for `ld(0)`: the first point's height, then each line's rise. */
function curveStep(points: readonly Point[]): string {
  const rises = [num(points[0][1])];
  for (let i = 1; i < points.length; i++) {
    const [x0, y0] = points[i - 1];
    const [x1, y1] = points[i];
    if (y1 === y0) continue;
    rises.push(
      x1 === x0
        ? `${num(y1 - y0)}*gt(ld(0),${num(x0)})`
        : `${num((y1 - y0) / (x1 - x0))}*clip(ld(0)-${num(x0)},0,${num(x1 - x0)})`,
    );
  }
  return rises.join("+");
}

/** ffmpeg's channel mixer; it takes -2 to 2 for a share. */
const mixer = (rows: ReadonlyArray<readonly number[]>): string =>
  `colorchannelmixer=${rows
    .flatMap((row, k) => row.map((v, j) => `${CHANNELS[k]}${CHANNELS[j]}=${num(v)}`))
    .join(":")}`;
/** Every channel `saturation` times as far from the pixel's brightness. */
const saturated = (saturation: number): string =>
  mixer(
    LUMA.map((_, k) =>
      LUMA.map((w, j) => (j === k ? w + (1 - w) * saturation : w * (1 - saturation))),
    ),
  );

/** What `artdaddy_tone` adds for the highlights and the shadows at a brightness `ld(0)`; nothing when both are 0. */
function liftOf([highlights, shadows]: Grade["hs"]): string {
  const [low, high] = ["ld(1)", "ld(2)"].map((x) => `${x}*${x}*(3-2*${x})`);
  return [
    shadows === 0 ? "" : `+0*st(1,min(2*ld(0),1))+${num(shadows * 0.3)}*(1-${low})`,
    highlights === 0 ? "" : `+0*st(2,max(2*ld(0)-1,0))+${num(highlights * 0.3)}*${high}`,
  ].join("");
}

/** A copy of the picture is made grey, each pixel its brightness, and goes through `grey`; `both` takes the picture and that copy. The
 *  `split` is written after the copy's way, as in `blendLines`, so one frame asked of `both` asks the picture for one frame, not two. */
function withBrightness(label: string, grey: string, both: string): string {
  const [head, picture, copy, made] = ["h", "a", "b", "c"].map((part) => `[grade${label}${part}]`);
  return (
    `null${head};` +
    `${copy}${mixer([LUMA, LUMA, LUMA])}${grey}${made};` +
    `${head}split=2${picture}${copy};` +
    `${picture}${made}${both}`
  );
}

/** Highlights and shadows alone: what each pixel gets, added as a grain, whose half is nothing. */
function lifting(hs: Grade["hs"], label: string): string {
  const lift = [`${num(128 / 255)}${liftOf(hs)}`];
  return withBrightness(
    label,
    `,${tables([lift, lift, lift])}`,
    "blend=c0_mode=grainmerge:c1_mode=grainmerge:c2_mode=grainmerge:threads=1",
  );
}

/** Tables of two values, the channel's own (`x`) and the pixel's brightness: a step starts from the brightness as `ld(0)`. `lut2` counts
 *  planes, and planar RGB is stored green, blue, red. */
const tablesByBrightness = (each: ReadonlyArray<readonly string[]>, label: string): string =>
  withBrightness(
    label,
    "",
    `lut2=${[1, 2, 0].map((k, plane) => `c${plane}='${through("y/255", each[k])}'`).join(":")}`,
  );

/** Whether a `custom` effect after this grade gets RGB. Its text is the assistant's, written against the colours the exporter gave it
 *  when brightness, contrast, saturation and gamma ran as ffmpeg's `eq`, which hands on YUV, and every other control as an RGB filter,
 *  in the order below from the last one up. It goes on getting those, so no saved effect changes its look. */
function customGetsRgb(color: unknown, lut: boolean): boolean {
  const c = (color && typeof color === "object" ? color : {}) as Record<string, unknown>;
  const n = knobs(color);
  const turned = (neutral: number, ...keys: string[]): boolean =>
    keys.some((key) => n(key, neutral) !== neutral);
  const given = (...keys: string[]): boolean => keys.some((key) => Number.isFinite(c[key]));
  const curves = ["masterCurve", "redCurve", "greenCurve", "blueCurve"];
  if (lut || turned(0, "highlights", "shadows")) return true;
  if (curves.some((key) => curvePoints(c[key]).length > 0)) return true;
  if (turned(1, "midsGamma")) return false;
  const wheels = ["shadowsAmount", "midsAmount", "highsAmount", "shadowsLum"];
  if (turned(0, "blacks", "whites", ...wheels) || turned(1, "highsGain")) return true;
  if (given("temperature", "tint", "vibrance")) return true;
  if (turned(0, "brightness") || turned(1, "contrast", "saturation", "gamma")) return false;
  return given("exposure");
}

/** A clip's `color` as ffmpeg filters, one an entry, that draw `artdaddy_grade`: none for a grade that changes nothing. They keep
 *  the picture's size and an opaque alpha opaque, whatever the values (the lean paths rest on it). `label` names what is this
 *  clip's alone inside the graph; `last` runs on the graded RGB (the LUT); `beforeCustom`: a `custom` effect comes after them. */
export function gradeFilters(
  color: unknown,
  label: string,
  last: readonly string[] = [],
  beforeCustom = false,
): string[] {
  const grade = gradeOf(color);
  const curves = curvesOf(color);
  const saturation = grade.eq[2];
  const lifted = grade.hs.some((v) => v !== 0);
  const out: string[] = [];
  // What each channel has yet to go through. One filter takes all of it, so it is written out only when another one is next.
  let steps = CHANNELS.map((_, k) => pointSteps(grade, k));
  let write = tables;
  const next = (filter?: string): void => {
    if (steps.some((s) => s.length)) out.push(write(steps));
    steps = CHANNELS.map(() => []);
    write = tables;
    if (filter) out.push(filter);
  };
  if (saturation > 2 || (lifted && saturation !== 1)) {
    // One step: a saturation pushes a colour past white or black where the lift brings it back. And the mixer stops at 2.
    next();
    const tone = `${num(saturation / 255)}*x+${num(1 - saturation)}*ld(0)${liftOf(grade.hs)}`;
    steps = CHANNELS.map(() => [`clip(${tone},0,1)`]);
    write = (each) => tablesByBrightness(each, label);
  } else {
    if (lifted) next(lifting(grade.hs, label));
    if (saturation !== 1) next(saturated(saturation));
  }
  // ffmpeg's shared copy of the frame can overwrite the next slice's first sample: one thread.
  if (grade.vibrance !== undefined) next(`vibrance=intensity=${num(grade.vibrance)}:threads=1`);
  if (grade.wheels) {
    const names = ["s", "m", "h"].flatMap((zone) => CHANNELS.map((c) => c + zone));
    next(`colorbalance=${names.map((name, k) => `${name}=${num(grade.wheels![k])}`).join(":")}`);
  }
  if (curves) {
    const shared = [
      ...(curves.lum.length ? [curveStep(curves.lum)] : []),
      // A line down to 0 can end a rounding below it, and one value that is not a number ends the whole export.
      ...(curves.gamma === 1 ? [] : [`pow(max(ld(0),0),${num(1 / curves.gamma)})`]),
      ...(curves.master.length ? [curveStep(curves.master)] : []),
    ];
    steps.forEach((own, k) => {
      own.push(...shared, ...(curves.own[k].length ? [curveStep(curves.own[k])] : []));
    });
  }
  next();
  const filters = out.length ? [RGB, ...out, ...last] : [...last];
  // A custom effect can ask for alpha, which would turn the picture's 4:2:0 into RGB with alpha from the start: ffmpeg
  // interpolates the colour there and not without alpha, so hard edges differ. The `scale` adds the alpha afterwards.
  if (beforeCustom && customGetsRgb(color, last.length > 0))
    return out.length || !last.length ? [RGB, ...out, "scale", RGB, ...last] : filters;
  return out.length ? [...filters, GRADED] : filters;
}

// ---------------------------------------------------------------------------
// The blend modes
//
// As in every editor (and the W3C's compositing), the mode makes a colour `B` of the layer's `s` and the picture below it `d`, and the
// layer's alpha `a` (its opacity, its fade and its own transparency) mixes that with the picture below:
//
//   result = (1 - a) * d + a * B(d, s)
//
//   normal     s
//   multiply   d * s
//   screen     1 - (1 - d) * (1 - s)
//   overlay    d < 0.5 ? 2 * d * s : 1 - 2 * (1 - d) * (1 - s)
//   add        min(1, d + s)
//
// for red, green and blue each, 0..1 as a screen gets them. So half of a blend is half way to it, whatever the mode.

/** Each mode as ffmpeg names it, and the colour that changes nothing in it: what lies beside the layer on the canvas it is drawn
 *  on, as the 4:2:0 chroma along the layer's edge takes some of it in. */
const BLEND_FFMPEG: Record<Exclude<BlendKind, "normal">, { mode: string; nothing: string }> = {
  add: { mode: "addition", nothing: "black" },
  multiply: { mode: "multiply", nothing: "white" },
  screen: { mode: "screen", nothing: "black" },
  overlay: { mode: "overlay", nothing: "0x808080" },
};

export interface BlendPlan {
  mode: Exclude<BlendKind, "normal">;
  /** The labels of the picture below, of the layer and of what comes out. */
  below: string;
  layer: string;
  out: string;
  /** What the labels in between start with; this layer's alone in the graph. */
  prefix: string;
  /** Makes a colour source that runs as long as the command's picture does. */
  src: (spec: string) => string;
  /** Where the layer goes: `overlay`'s x and y. */
  x: string;
  y: string;
  /** The gate of the layer's frames (`frameGate`), and the first frame after them. */
  gate: string;
  end: number;
  fps: number;
}

/** The graph lines that blend a layer over the picture below it: `B` in RGB, the layer's alpha beside it, and the last overlay mixes the
 *  two by that alpha. The frames the layer is not on pass untouched. */
export function blendLines(plan: BlendPlan): string[] {
  const { mode, nothing } = BLEND_FFMPEG[plan.mode];
  const { prefix: p, gate, fps } = plan;
  // Only the layer's own frames need the work. One frame in 4 goes along beside them: an overlay holds its first input's frames until
  // its second input has come past them, so a branch with nothing before the layer's start would hold all of them in memory.
  const some = `select='${gate}+not(mod(round(t*${fps}),4))'`;
  const until = `trim=end=${((plan.end + 0.5) / fps).toFixed(6)}`;
  const planes = [0, 1, 2].map((k) => `c${k}_mode=${mode}`).join(":");
  // Written from the end to the start, with the `split` last and its branches' conversions as filters of their own (`scale`): ffmpeg runs the
  // first filter in the text that has something to do. While it waits for an input's frame, a split that stands before the two branches it
  // feeds passes each one's request on by itself, so every blended layer would double the work of all those below it: 25 would never end.
  return [
    `[${p}cb][${p}brg]overlay=x=0:y=0:enable='${gate}':eof_action=pass[${plan.out}]`,
    // The picture below goes first: ffmpeg's overlay mode decides by its first input. The fourth plane is the layer's alpha, passed on
    // as it is.
    `[${p}caf][${p}top]blend=${planes}:c3_mode=normal:c3_opacity=0:shortest=1,scale,format=yuva420p[${p}brg]`,
    `[${p}ca]${some},scale,format=gbrap[${p}caf]`,
    // One thread: overlaying onto this transparent canvas races between slice threads when the layer is semi-transparent, so two
    // exports of one project differed in 89 of 90 frames.
    `[${p}ct][${p}ci]overlay=x=${plan.x}:y=${plan.y}:enable='${gate}':eof_action=pass:format=gbrp:threads=1[${p}top]`,
    `[${plan.layer}]format=gbrap[${p}ci]`,
    `${plan.src(`c=${nothing}@0`)},${until},${some},format=gbrap[${p}ct]`,
    `[${plan.below}]split=2[${p}ca][${p}cb]`,
  ];
}
