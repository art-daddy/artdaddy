// ONE canvas resolver, shared by set_project_settings (which mutates the ACTIVE
// timeline and then mirrors it into project.json) and manage_project's create. There used to be
// TWO canvas tools resolving sizes independently, so a bound added to one silently
// missed the other: both accepted a 1x1 canvas, which is how the model destroyed a
// project and was told "ok". Worse, the project-settings one wrote a default that
// nothing read — it reported success while the video was unchanged.
//
// The governing rule: an omitted field KEEPS ITS CURRENT VALUE. The model sent
// `width: 0` (and then `1`) because it didn't know the size and we made it say
// something anyway — remove the need to guess and the bad values stop.
import { toolDefinition } from "../contract";
import { readNumbersWrittenAsText } from "../contract/clamp";
import { DEFAULT_CANVAS } from "./model";

export type Args = Record<string, unknown>;

/** Aspect presets -> their canonical 1080-short-edge size. */
export const ASPECT: Record<string, [number, number]> = {
  "16:9": [1920, 1080],
  "9:16": [1080, 1920],
  "1:1": [1080, 1080],
  "4:3": [1440, 1080],
  "2.4:1": [2560, 1080],
  "9:14": [1080, 1680],
};
/** Quality presets -> short-edge target px (mirrors other NLEs' QualityPreset). */
export const QUALITY_SHORT: Record<string, number> = {
  "720p": 720,
  "1080p": 1080,
  "2K": 1440,
  "4K": 2160,
};

export const MIN_EDGE = 64;
export const MAX_EDGE = 8192;
export const MIN_FPS = 1;
export const MAX_FPS = 120;

function intOr(v: unknown, fallback: unknown): number {
  if (typeof v === "number" && !Number.isNaN(v)) return Math.trunc(v);
  const n = Number(fallback);
  return Number.isNaN(n) ? 0 : Math.trunc(n);
}

/** Round to an even integer >= 2 (odd frame sizes break some video encoders). */
function evenDim(n: number): number {
  const i = Math.round(n);
  return Math.max(2, i - (i % 2));
}

/** Scale (w,h) so the SHORT edge hits `target` px, preserving aspect. */
function scaleShortEdge(w: number, h: number, target: number): [number, number] {
  return w <= h
    ? [evenDim(target), evenDim((target * h) / w)]
    : [evenDim((target * w) / h), evenDim(target)];
}

const aspectRatioOf = (label: string): number | null => {
  const [a, b] = label.split(":").map(Number);
  return a > 0 && b > 0 ? a / b : null;
};

const gcd = (a: number, b: number): number => (b ? gcd(b, a % b) : a);
export function aspectLabel(w: number, h: number): string {
  const g = gcd(w, h) || 1;
  return `${Math.round(w / g)}:${Math.round(h / g)}`;
}

export interface ResolvedCanvas {
  width: number;
  height: number;
  fps: number;
  note?: string;
}

/** The "WIDTHxHEIGHT" text this tool reports the canvas back as. */
const WXH = /^\s*(\d{2,5})\s*[x×]\s*(\d{2,5})\s*$/;

/** `size` as the value it stands for when it came as the JSON text of a size: of a size object
 *  ('{"width": 1920, "height": 1080}'), of the "WIDTHxHEIGHT" text ('"1080x1920"'), or of null
 *  ('null', which leaves the canvas as it is). Some models write a value of `size`, which takes
 *  an object or text, as the JSON text of the object, and the text "null" when they mean null;
 *  read that way, the call does what the value itself would. Anything else comes back as it came,
 *  so a text that is no size is refused as before, in the same words. */
function sizeFromJsonText(size: unknown): unknown {
  if (typeof size !== "string") return size;
  let value: unknown;
  try {
    value = JSON.parse(size);
  } catch {
    return size; // "WIDTHxHEIGHT" itself lands here too: it is not JSON
  }
  if (typeof value === "string") return WXH.test(value) ? value : size;
  // Null (an object to typeof) or an object, as the dispatch boundary would have handed it on:
  // numbers written as text inside it included.
  if (typeof value !== "object" || Array.isArray(value)) return size;
  const schema = toolDefinition("set_project_settings")?.parameters?.properties?.size;
  return schema ? readNumbersWrittenAsText(schema, value) : value;
}

/**
 * Resolve a requested canvas against the CURRENT one.
 *
 * Conflicts are NOT hard errors: explicit width+height are the most specific, so
 * they win and a disagreeing preset is dropped with a loud note. Rejecting instead
 * makes weaker models loop re-sending the same conflict — the thrash this whole
 * change exists to remove. Genuinely unusable input (out of range, unknown preset,
 * nothing to change) still fails, with the current values in the message so the
 * model never has to guess them.
 */
export function resolveCanvas(
  args: Args,
  cur: { width: number; height: number; fps: number },
): ResolvedCanvas | { error: string } {
  // The contract nests the sizing knobs under `size` so "leave the canvas alone" is ONE
  // null instead of four independent blank-or-fill decisions — flat-per-knob, both
  // models volunteered an aspect_ratio on a frame-rate-only request and reshaped the
  // video. The manual editor still calls this with flat args, so accept both.
  const nested = sizeFromJsonText(args.size);
  if (nested !== undefined) {
    // A "1080x1920" STRING is accepted because it is the form this tool REPORTS the canvas back
    // in (`resolution`), and read-then-write-it-back is the obvious round-trip. Refusing it with
    // "must be object" made the tool disagree with its own output.
    const wh = typeof nested === "string" ? WXH.exec(nested) : null;
    args = wh
      ? { ...args, width: Number(wh[1]), height: Number(wh[2]) }
      : nested !== null && typeof nested === "object" && !Array.isArray(nested)
        ? { ...args, ...(nested as Args) }
        : args;
    if (typeof nested === "string" && !wh)
      return {
        error: `size '${nested}' is not a canvas. Pass "WIDTHxHEIGHT" (e.g. "1080x1920") or {width, height}.`,
      };
  }
  const has = (k: string): boolean => args[k] !== undefined && args[k] !== null;
  if (!has("width") && !has("height") && !has("aspect_ratio") && !has("quality") && !has("fps"))
    return { error: "pass at least one of: fps, width+height, aspect_ratio, quality" };

  let fps = cur.fps;
  if (has("fps")) {
    const f = intOr(args.fps, cur.fps);
    if (f < MIN_FPS || f > MAX_FPS)
      return { error: `fps must be between ${MIN_FPS} and ${MAX_FPS} (got ${String(args.fps)})` };
    fps = f;
  }

  const aspect = typeof args.aspect_ratio === "string" ? args.aspect_ratio : undefined;
  const quality = typeof args.quality === "string" ? args.quality : undefined;
  // hasOwn, not truthiness: ASPECT["__proto__"] is Object.prototype, which is truthy,
  // so a bare lookup let an inherited key past this guard and then blew up destructuring it.
  if (aspect && !Object.hasOwn(ASPECT, aspect))
    return {
      error: `unknown aspect_ratio '${aspect}' (use one of: ${Object.keys(ASPECT).join(", ")})`,
    };
  if (quality && !Object.hasOwn(QUALITY_SHORT, quality))
    return {
      error: `unknown quality '${quality}' (use one of: ${Object.keys(QUALITY_SHORT).join(", ")})`,
    };

  let width: number;
  let height: number;
  let note: string | undefined;

  if (has("width") && has("height")) {
    width = intOr(args.width, cur.width);
    height = intOr(args.height, cur.height);
    const conflicts: string[] = [];
    if (aspect) {
      const target = aspectRatioOf(aspect) ?? ASPECT[aspect][0] / ASPECT[aspect][1];
      if (Math.abs(width / height - target) / target > 0.05)
        conflicts.push(`aspect_ratio "${aspect}"`);
    }
    if (
      quality &&
      Math.abs(Math.min(width, height) - QUALITY_SHORT[quality]) / QUALITY_SHORT[quality] > 0.05
    )
      conflicts.push(`quality "${quality}"`);
    if (conflicts.length)
      note = `used your explicit ${width}x${height}; ignored ${conflicts.join(" and ")} — they disagreed.`;
  } else if (aspect) {
    if (has("width") || has("height"))
      note = "used aspect_ratio; ignored the lone width/height — pass BOTH for an exact size.";
    const base = ASPECT[aspect];
    const t = quality ? QUALITY_SHORT[quality] : undefined;
    [width, height] = t ? scaleShortEdge(base[0], base[1], t) : base;
  } else if (quality) {
    if (has("width") || has("height"))
      note = "used quality; ignored the lone width/height — pass BOTH for an exact size.";
    [width, height] = scaleShortEdge(cur.width, cur.height, QUALITY_SHORT[quality]);
  } else if (has("width") !== has("height")) {
    return {
      error:
        `width and height must be given together (got only ${has("width") ? "width" : "height"}). ` +
        `Omit both to keep the current ${cur.width}x${cur.height}, or use aspect_ratio/quality.`,
    };
  } else {
    width = cur.width;
    height = cur.height;
  }

  if (!Number.isFinite(width) || !Number.isFinite(height))
    return { error: "width and height must be numbers" };
  if (width < MIN_EDGE || height < MIN_EDGE || width > MAX_EDGE || height > MAX_EDGE)
    return {
      error:
        `canvas must be ${MIN_EDGE}..${MAX_EDGE}px on each edge (got ${width}x${height}). ` +
        `Omit width/height to keep the current ${cur.width}x${cur.height}, or use aspect_ratio/quality.`,
    };
  return { width, height, fps, ...(note ? { note } : {}) };
}

/** The canvas manage_project's `create` makes: `aspect` (default 9:16) scaled to `quality` (default the preset's own
 *  1080 short edge) at `fps` (default 30), or why it cannot, in the parameter's own name. The app's tool, the MCP door
 *  and the evals' stand-in all read a new project's shape and rate here, so one of them cannot take what the others refuse. */
export function newProjectCanvas(args: Args): ResolvedCanvas | { error: string } {
  const given = (v: unknown): string | undefined =>
    v === undefined || v === null || v === "" ? undefined : String(v);
  const aspect = given(args.aspect) ?? "9:16";
  // hasOwn, as resolveCanvas does: an inherited key ("__proto__") is no shape.
  if (!Object.hasOwn(ASPECT, aspect))
    return { error: `unknown aspect '${aspect}' (use one of: ${Object.keys(ASPECT).join(", ")})` };
  // Refused, not pulled into range: a project made at another rate than the one asked for looks right until it is exported.
  const fps = given(args.fps) === undefined ? DEFAULT_CANVAS.fps : args.fps;
  if (!Number.isInteger(fps) || (fps as number) < MIN_FPS || (fps as number) > MAX_FPS)
    return {
      error: `fps must be a whole number between ${MIN_FPS} and ${MAX_FPS} (got ${JSON.stringify(args.fps)})`,
    };
  return resolveCanvas({ aspect_ratio: aspect, quality: given(args.quality), fps }, DEFAULT_CANVAS);
}
