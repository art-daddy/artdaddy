// How each picture setting of a timeline is drawn when an export draws the whole timeline at its delivered size (Fast,
// art-daddy/backlog#609: ExportOptions `drawSmall`, render.ts `drawnComposite`). The Fast picture must be the Quality picture made
// smaller, so every setting the timeline can carry has one rule here. drawScale.test.ts walks the registries the timeline is written
// in (the effect registry of the contract, the clip's schema, the animatable properties and the transition kinds) and records every field
// of a clip, a track and the canvas the export reads, fails on one without a rule, and checks each rule against the command the export
// builds: a 4K timeline drawn small must draw what its 1080p twin draws, except where a rule says the canvas's pixels are scaled, or
// the timeline is drawn at the canvas (`drawsAtCanvas`: burned-in text, a moving zoom, a hand-written effect). Pure data and one pure
// reader; nothing here runs ffmpeg.
import type { Clip, Timeline } from "./model";
import { clipPlays, outputGate } from "./visibility";

export type DrawRule =
  /** A length in canvas pixels: drawn times the factor (render.ts `pxScale`): a blur's radius, a glow's size, denoise's spatial strength. */
  | "pixels"
  /** The strength of the noise each pixel gets: times the factor, so the delivered picture keeps the grain that the canvas-size picture
   *  keeps once made smaller (a smaller picture averages its pixels' noise). */
  | "grain"
  /** A fraction of the canvas or of the clip's box (position, size, crop, a wipe's edge): the same fraction of the smaller canvas. */
  | "fraction"
  /** No size: an amount, a colour, an angle, a mode. */
  | "unitless"
  /** A fact of the source file (which file, how it opens, its own frames and pixel size): the same at any size the picture is drawn at. */
  | "source"
  /** Frames or seconds. */
  | "time"
  /** Sound only. */
  | "sound"
  /** Not read by the export. */
  | "unread"
  /** Cannot be drawn smaller: a hand-written ffmpeg filter (its pixel values cannot be read) or burned-in text (libass draws smaller
   *  text with other letter shapes and boxes). A timeline that uses one is drawn at the canvas and made smaller at the end, as every
   *  export was before. */
  | "canvas";

/** Every parameter of every effect of the contract's registry (`allEffects()`), keyed `kind:id`. Sizes an effect holds in canvas pixels
 *  that are not parameters (the sharpen and clarity kernels) are scaled with the factor as well (render.ts `effectFilters`). */
export const EFFECT_DRAW_RULES: Readonly<Record<string, Readonly<Record<string, DrawRule>>>> = {
  "video:blur": { radius: "pixels" },
  "video:sharpen": { sharpness: "unitless" },
  "video:motion": { frames: "time" },
  "video:denoise": { strength: "pixels" },
  "video:grain": { grain: "grain" },
  "video:vignette": { vignette: "unitless" },
  "video:glow": { intensity: "pixels", opacity: "unitless" },
  "video:clarity": { clarity: "unitless", dehaze: "unitless" },
  "video:chroma": { color: "unitless", similarity: "unitless", blend: "unitless" },
  "video:custom": { expr: "canvas" },
  "audio:denoise": { reduction_db: "sound" },
  "audio:eq": { bass: "sound", treble: "sound" },
  "audio:compressor": { threshold: "sound", ratio: "sound" },
  "audio:reverb": { room: "sound" },
  "audio:pan": { balance: "sound" },
  "audio:loudnorm": { target: "sound" },
  "color:primaries": {
    exposure: "unitless",
    brightness: "unitless",
    contrast: "unitless",
    saturation: "unitless",
    gamma: "unitless",
    vibrance: "unitless",
    temperature: "unitless",
    tint: "unitless",
  },
  "color:levels": {
    highlights: "unitless",
    shadows: "unitless",
    blacks: "unitless",
    whites: "unitless",
  },
  "color:wheels": {
    shadowsHue: "unitless",
    shadowsAmount: "unitless",
    shadowsLum: "unitless",
    midsHue: "unitless",
    midsAmount: "unitless",
    midsGamma: "unitless",
    highsHue: "unitless",
    highsAmount: "unitless",
    highsGain: "unitless",
  },
  "color:curves": {
    masterCurve: "unitless",
    redCurve: "unitless",
    greenCurve: "unitless",
    blueCurve: "unitless",
  },
  "color:lut": { lut: "unitless" },
};

/** A clip property's rule, or "each-effect": the property holds the effect registry's parameters, each with its own rule
 *  (EFFECT_DRAW_RULES: `effects` the video effects, `audio_effects` the audio ones, `color` the colour grade's keys). */
export type ClipDrawRule = DrawRule | "each-effect";

/** Every property of a clip in the timeline's schema (`$defs.clip.properties`) and every other field of a clip the export reads
 *  (drawScale.test.ts records each read). `layout` is the model's box in canvas pixels, which the export does not read (it draws
 *  `transform`); `stretch` and `audio_filter` are not read by the export either. `decoded_frame`, `decoded_as_stored`, `still_*` and
 *  `picture_change` are what the export itself read in the source's bytes. */
export const CLIP_DRAW_RULES: Readonly<Record<string, ClipDrawRule>> = {
  id: "unread",
  kind: "unitless",
  media_ref: "source",
  decoded_frame: "source",
  decoded_as_stored: "source",
  still_reader: "source",
  still_facts: "source",
  picture_change: "source",
  disabled: "unitless",
  fit: "fraction",
  audio_effects: "each-effect",
  raw_ass: "canvas",
  source_in: "time",
  source_out: "time",
  timeline_in: "time",
  timeline_out: "time",
  speed: "time",
  layout: "unread",
  rotate: "unitless",
  opacity: "unitless",
  crop: "fraction",
  flip: "unitless",
  glow: "pixels",
  blend: "unitless",
  color: "each-effect",
  effects: "each-effect",
  transition_in: "fraction",
  volume: "sound",
  fade: "time",
  duck: "sound",
  loop: "sound",
  stretch: "unread",
  audio_filter: "unread",
  content: "canvas",
  text: "canvas",
  style: "canvas",
  transform: "fraction",
  animation: "canvas",
};

/** Every animatable property (animProps.ts `ANIM_PROPS`), by its path. */
export const ANIM_DRAW_RULES: Readonly<Record<string, DrawRule>> = {
  "transform.position.x": "fraction",
  "transform.position.y": "fraction",
  "transform.scale": "fraction",
  "transform.scale_x": "fraction",
  "transform.scale_y": "fraction",
  rotate: "unitless",
  opacity: "unitless",
  volume: "sound",
};

/** Every transition kind (transition.ts `TRANSITION_KINDS`): each is drawn from the picture's own width (`X/W`), so it is a fraction. */
export const TRANSITION_DRAW_RULES: Readonly<Record<string, DrawRule>> = {
  crossfade: "fraction",
  "dip-to-black": "fraction",
  "dip-to-white": "fraction",
  whip: "fraction",
  "wipe-l": "fraction",
  "wipe-r": "fraction",
  custom: "fraction",
};

/** Every field of a track the export reads: none is a size. */
export const TRACK_DRAW_RULES: Readonly<Record<string, DrawRule>> = {
  id: "unitless",
  kind: "unitless",
  z: "unitless",
  clips: "unitless",
  hidden: "unitless",
  solo: "unitless",
  mute: "sound",
};

/** Every field of the canvas the export reads: its size is the one an export drawn small replaces with the drawn size (render.ts
 *  `drawnComposite`), so it has no rule of its own; `fps` is time. */
export const CANVAS_DRAW_RULES: Readonly<Record<string, DrawRule | "drawn">> = {
  width: "drawn",
  height: "drawn",
  fps: "time",
};

/** The video effects with a parameter that cannot be scaled (rule "canvas"). */
const CANVAS_EFFECTS: ReadonlySet<string> = new Set(
  Object.entries(EFFECT_DRAW_RULES)
    .filter(([key, params]) => key.startsWith("video:") && Object.values(params).includes("canvas"))
    .map(([key]) => key.slice("video:".length)),
);

/** Whether a clip's picture zooms as it plays: the box the render draws it in (`transform.scale_x ?? scale`, `scale_y ?? scale`,
 *  render.ts `transformAnims`) changes size from one keyframe to the next (a `hold` keyframe jumps instead of moving). The per-frame
 *  zoom rounds that box to even pixels of the picture it draws, so drawn small a slow zoom stands still for frames and then jumps
 *  (art-daddy/backlog#609). Audio has no picture. */
function zooms(clip: Clip): boolean {
  if (clip.kind === "audio") return false;
  const t = clip.transform;
  return [t?.scale_x ?? t?.scale, t?.scale_y ?? t?.scale].some(
    (size) =>
      Array.isArray(size) &&
      size.some((k, i) => k.ease !== "hold" && i + 1 < size.length && size[i + 1].v !== k.v),
  );
}

/** Whether a timeline must be drawn at its canvas: it draws burned-in text (libass draws smaller text with other letter shapes and
 *  boxes, not the canvas's made smaller: a 1080p timeline drawn at 720p scored 2.5 dB below the picture made smaller,
 *  art-daddy/backlog#609), a picture it draws zooms as it plays (`zooms`), or a clip carries an enabled hand-written filter (the string
 *  `effectFilters` injects as written, whose pixel values cannot be scaled; `filter` is its older name). */
export function drawsAtCanvas(timeline: Timeline): boolean {
  const gate = outputGate(timeline);
  if (
    gate.tracks.some((track) =>
      (track.clips ?? []).some(
        (clip) =>
          clipPlays(clip) &&
          gate.admits(track, String(clip.kind)) &&
          (clip.kind === "text" || zooms(clip)),
      ),
    )
  )
    return true;
  for (const track of timeline.tracks ?? [])
    for (const clip of track.clips ?? []) {
      if (!Array.isArray(clip.effects)) continue;
      for (const fx of clip.effects as unknown[]) {
        if (!fx || typeof fx !== "object") continue;
        const e = fx as Record<string, unknown>;
        if (e.enabled === false || !CANVAS_EFFECTS.has(String(e.type ?? ""))) continue;
        const p = (e.params ?? {}) as Record<string, unknown>;
        if (String(p.expr ?? p.filter ?? "").trim()) return true;
      }
    }
  return false;
}
