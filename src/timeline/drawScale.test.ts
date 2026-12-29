// The rules of drawScale.ts against the registries the timeline is written in and against the command the export builds. Fast draws the
// whole timeline at its delivered size (art-daddy/backlog#609), so its picture must be the Quality picture made smaller: a 4K timeline
// drawn small must draw what the same timeline on a 1080p canvas draws, except where a rule says a size in the canvas's pixels is scaled
// (the number is then the canvas's times the factor) or the setting cannot be scaled (the export is then Quality's, drawn at the canvas).
// A setting added to a registry, or a field the export starts to read, without a rule fails the first block; a rule the export does not
// keep fails the second.
import { describe, expect, it } from "vitest";

import { allEffects } from "../contract";
import schema from "../contract/timeline.schema.json";
import { drawnFit } from "../test/drawnTwin";
import { ANIM_PROPS, writeAnim } from "./animProps";
import {
  ANIM_DRAW_RULES,
  CANVAS_DRAW_RULES,
  CLIP_DRAW_RULES,
  type DrawRule,
  drawsAtCanvas,
  EFFECT_DRAW_RULES,
  TRACK_DRAW_RULES,
  TRANSITION_DRAW_RULES,
} from "./drawScale";
import type { ExportOptions } from "./exportOptions";
import { drawnWorkload } from "./exportRoute";
import type { Clip, Timeline } from "./model";
import { summarizeEstimateWorkload } from "./renderPlan";
import {
  buildRenderCommand,
  calibrationWorkloadOf,
  drawnComposite,
  type RenderPlan,
} from "./render";
import { TRANSITION_KINDS } from "./transition";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

const UHD = { width: 3840, height: 2160, fps: 30 };
const HD = { width: 1920, height: 1080, fps: 30 };
/** The factor a 3840 x 2160 canvas is drawn at for a 1080p export. */
const FACTOR = 0.5;

interface Param {
  key: string;
  type: string;
  minimum?: number | null;
  maximum?: number | null;
}
const EFFECTS = allEffects().map((e) => ({
  id: e.id,
  kind: String(e.kind),
  params: (e.params ?? []) as Param[],
}));
const CLIP_PROPERTIES = Object.keys(
  (schema as Any).$defs.clip.properties as Record<string, unknown>,
);

const clipOf =
  (base: Record<string, unknown>) =>
  (extra: Record<string, unknown> = {}): Any => ({ ...base, ...extra });
const video = clipOf({
  id: "v1",
  kind: "video",
  media_ref: "/clip.mp4",
  source_in: 0,
  source_out: 4,
  timeline_in: 0,
  timeline_out: 4,
});
const audio = clipOf({
  id: "a1",
  kind: "audio",
  media_ref: "/voice.wav",
  source_in: 0,
  source_out: 4,
  timeline_in: 0,
  timeline_out: 4,
});
const text = clipOf({ id: "t1", kind: "text", text: "Caption", timeline_in: 0, timeline_out: 4 });

/** A seconds-view timeline (what buildRenderCommand reads) on `canvas`: one track per clip, in order, then `tracks` as given. */
function timeline(canvas: typeof UHD, clips: Any[], tracks: Any[] = []): Timeline {
  return {
    canvas: { ...canvas },
    tracks: [
      ...clips.map((clip, i) => ({
        id: `${clip.kind === "audio" ? "a" : clip.kind === "text" ? "t" : "v"}${i}`,
        kind: clip.kind === "image" ? "video" : clip.kind,
        z: i,
        clips: [{ ...clip }],
      })),
      ...tracks.map((track) => ({ ...track, clips: track.clips.map((c: Any) => ({ ...c })) })),
    ],
  } as Timeline;
}

interface Three {
  /** The 4K timeline drawn small for a 1080p export (Fast). */
  a: RenderPlan;
  /** The same timeline on a 1080p canvas: its twin, with each fixed fit rounded to even as a timeline drawn small rounds it (drawnTwin.ts). */
  b: RenderPlan;
  /** The 4K timeline drawn at the canvas and made smaller at the end (Quality at 1080p). */
  c: RenderPlan;
}
const DRAWN_SMALL = { drawSmall: true, resolution: "1080p" } as const;
function three(clips: Any[], tracks: Any[] = []): Three {
  const twin = buildRenderCommand(timeline(HD, clips, tracks), "/o.mp4", { resolution: "1080p" });
  return {
    a: buildRenderCommand(timeline(UHD, clips, tracks), "/o.mp4", DRAWN_SMALL),
    b: { ...twin, args: twin.args.map(drawnFit) },
    c: buildRenderCommand(timeline(UHD, clips, tracks), "/o.mp4", { resolution: "1080p" }),
  };
}
const graphOf = (plan: RenderPlan): string => plan.args[plan.args.indexOf("-filter_complex") + 1];
const scriptsOf = (plan: RenderPlan): string[] => plan.assFiles.map((file) => file.content);
const numbers = (graph: string, re: RegExp): number[] =>
  [...graph.matchAll(re)].map((m) => Number(m[1]));

/** Each size `masks` finds replaced by one word, so the rest of a command can be compared with the twin's word for word. */
const without = (args: string[], masks: RegExp[]): string[] =>
  args.map((arg) => masks.reduce((s, re) => s.replace(re, "SIZE"), arg));
/** The unsharp kernels of sharpen and clarity: no parameter holds them (render.ts `effectFilters` scales them; checked below). */
const KERNELS = /luma_msize_[xy]=\d+/g;

/** A value of a registry parameter that is inside its range and differs from the usual one. */
function sampleOf(param: Param): unknown {
  if (param.type === "number") {
    const lo = param.minimum ?? 0;
    const hi = param.maximum ?? lo + 1;
    const v = lo + (hi - lo) * 0.7;
    return hi - lo >= 4 ? Math.round(v) : Math.round(v * 1000) / 1000;
  }
  if (param.type === "array")
    return [
      [0, 0],
      [0.5, 0.62],
      [1, 1],
    ];
  if (param.key === "color") return "#0000FF";
  if (param.key === "lut") return "/look.cube";
  return "hue=s=0";
}
/** Parameters that draw nothing on their own, with what they need beside them. */
const COMPANIONS: Record<string, Record<string, unknown>> = {
  shadowsHue: { shadowsAmount: 0.5 },
  midsHue: { midsAmount: 0.5 },
  highsHue: { highsAmount: 0.5 },
};
/** The clips of a sample of one effect parameter: `params` null is the clip without the effect. */
function effectClips(
  effect: (typeof EFFECTS)[number],
  key: string,
  params: Record<string, unknown> | null,
): Any[] {
  const companions = COMPANIONS[key] ?? {};
  if (effect.kind === "color") return [video({ color: { ...companions, ...(params ?? {}) } })];
  const effects = params ? [{ type: effect.id, params: { ...companions, ...params } }] : [];
  return effect.kind === "audio"
    ? [video(), audio({ audio_effects: effects })]
    : [video({ effects })];
}

/** Where each number a "pixels" or "grain" rule scales sits in the graph (`find`), and the whole filter it sits in (`mask`). A parameter
 *  with one of those rules and no probe fails, so a new one is checked against the command and not only listed. */
const PROBES: Record<string, { find: RegExp; mask: RegExp }> = {
  "video:blur.radius": { find: /gblur=sigma=([0-9.]+)/g, mask: /gblur=sigma=[0-9.]+/g },
  "video:denoise.strength": {
    find: /hqdn3d=(?:luma_spatial=)?([0-9.]+)/g,
    mask: /hqdn3d=[0-9.:a-z_=]+/g,
  },
  "video:glow.intensity": { find: /gblur=sigma=([0-9.]+)/g, mask: /gblur=sigma=[0-9.]+/g },
  "video:grain.grain": { find: /noise=alls=([0-9.]+)/g, mask: /noise=alls=[0-9.]+/g },
};
/** What a parameter of `effect` is compared with the twin without: the kernels, and the numbers of the effect's parameters whose rule
 *  scales them (each checked on its own). An effect with neither is compared word for word, so a size whose rule says it is none fails. */
const masksOf = (effect: string): RegExp[] => [
  KERNELS,
  ...Object.entries(EFFECT_DRAW_RULES[effect] ?? {})
    .filter(([, rule]) => rule === "pixels" || rule === "grain")
    .map(([key]) => PROBES[`${effect}.${key}`]?.mask)
    .filter((mask): mask is RegExp => mask !== undefined),
];

const tracksWithTransition = (transition: Any): Any[] => [
  {
    id: "v",
    kind: "video",
    z: 0,
    clips: [
      video({ id: "first", timeline_out: 2, source_out: 2 }),
      video({
        id: "second",
        media_ref: "/second.mp4",
        timeline_in: 2,
        timeline_out: 4,
        source_out: 2,
        ...(transition ? { transition_in: transition } : {}),
      }),
    ],
  },
];
/** A sample of each clip field with a rule of its own. `quiet`: a fact the export read itself, which changes no command built without
 *  the export's probes (the decoder budget, a still's reader). */
const CLIP_SAMPLES: Record<string, { clips: Any[]; tracks?: Any[]; quiet?: true }> = {
  id: { clips: [video({ id: "another" })] },
  kind: { clips: [video(), video({ id: "k", kind: "audio", media_ref: "/voice.wav" })] },
  media_ref: { clips: [video({ media_ref: "/other.mp4" })] },
  decoded_frame: {
    clips: [video({ decoded_frame: { width: 3840, height: 2160, pixFmt: "yuv420p" } })],
    quiet: true,
  },
  decoded_as_stored: { clips: [video({ decoded_as_stored: true })] },
  still_reader: {
    clips: [video({ kind: "image", media_ref: "/still.gif", still_reader: "gif" })],
    quiet: true,
  },
  still_facts: {
    clips: [
      video({
        kind: "image",
        media_ref: "/still.gif",
        still_facts: { known: true, plays: 0, frames: 12, width: 640, height: 480 },
      }),
    ],
    quiet: true,
  },
  disabled: { clips: [video({ id: "under" }), video({ disabled: true, media_ref: "/top.mp4" })] },
  fit: { clips: [video({ fit: "cover", transform: { scale: 0.5 } })] },
  source_in: { clips: [video({ source_in: 1, source_out: 5 })] },
  source_out: { clips: [video({ source_in: 1, source_out: 4, timeline_out: 3 })] },
  timeline_in: { clips: [video({ timeline_in: 1, timeline_out: 5 })] },
  timeline_out: { clips: [video({ timeline_out: 3, source_out: 3 })] },
  speed: { clips: [video({ speed: 2, source_out: 8 })] },
  layout: { clips: [video({ layout: { x: 100, y: 200, w: 800, h: 600 } })] },
  rotate: { clips: [video({ rotate: 15 })] },
  opacity: { clips: [video({ opacity: 0.5 })] },
  crop: { clips: [video({ crop: { left: 0.1, top: 0.2, right: 0.05, bottom: 0.1 } })] },
  flip: { clips: [video({ flip: { h: true } })] },
  glow: { clips: [video({ glow: 50 })] },
  blend: { clips: [video({ id: "under" }), video({ blend: "screen", media_ref: "/top.mp4" })] },
  transition_in: {
    clips: [],
    tracks: tracksWithTransition({ kind: "crossfade", duration: 0.5 }),
  },
  volume: { clips: [video(), audio({ volume: 0.5 })] },
  fade: { clips: [video(), audio({ fade: { in: 0.5, out: 0.5 } })] },
  duck: {
    clips: [
      video(),
      audio({ duck: { against: "a2" } }),
      audio({ id: "a2", media_ref: "/music.wav" }),
    ],
  },
  loop: { clips: [video(), audio({ loop: true, source_out: 1 })] },
  stretch: { clips: [video(), audio({ stretch: true, source_out: 2 })] },
  audio_filter: { clips: [video(), audio({ audio_filter: "highpass=f=200" })] },
  content: { clips: [video(), text({ text: undefined, content: "Another caption" })] },
  text: { clips: [video(), text({ text: "Words on screen" })] },
  raw_ass: { clips: [video(), text({ raw_ass: "{\\pos(960,540)\\fs90}Placed by hand" })] },
  style: {
    clips: [
      video(),
      text({
        style: {
          size: 120,
          outline: { color: "#000000", width: 6 },
          shadow: { color: "#000000", depth: 5 },
        },
      }),
    ],
  },
  transform: { clips: [video({ transform: { position: { x: 0.3, y: 0.6 }, scale: 0.5 } })] },
  animation: { clips: [video(), text({ animation: { build: "word-by-word" } })] },
  picture_change: {
    clips: [video({ picture_change: { ends: null, resizes: true, sameShape: true } })],
  },
};
/** The sample without the field, to show the field reaches the command. */
const bareOf = (key: string, clips: Any[]): Any[] =>
  clips.map((clip) => {
    if (key === "id" || !(key in clip)) return clip;
    const { [key]: _gone, ...rest } = clip;
    return key === "content" ? { ...rest, text: "Caption" } : rest;
  });

/** Every field of a clip, a track, the canvas and the timeline the export reads while it builds the commands of every sample here, drawn
 *  small and not: each object goes through a recorder of the names read on it, present or not. */
function fieldsTheExportReads(): Record<"clip" | "track" | "canvas" | "timeline", Set<string>> {
  const read = {
    clip: new Set<string>(),
    track: new Set<string>(),
    canvas: new Set<string>(),
    timeline: new Set<string>(),
  };
  const recorded = <T extends object>(target: T, into: Set<string>): T =>
    new Proxy(target, {
      get(obj, key, receiver) {
        if (typeof key === "string") into.add(key);
        return Reflect.get(obj, key, receiver);
      },
      has(obj, key) {
        if (typeof key === "string") into.add(key);
        return Reflect.has(obj, key);
      },
    });
  const samples: { clips: Any[]; tracks?: Any[] }[] = [
    ...Object.values(CLIP_SAMPLES),
    ...EFFECTS.flatMap((e) =>
      e.params.map((p) => ({ clips: effectClips(e, p.key, { [p.key]: sampleOf(p) }) })),
    ),
    ...TRANSITION_KINDS.map((kind) => ({
      clips: [],
      tracks: tracksWithTransition({ kind, duration: 0.5 }),
    })),
  ];
  for (const sample of samples)
    for (const options of [DRAWN_SMALL, { resolution: "1080p" as const }, {}]) {
      const plain = timeline(UHD, sample.clips, sample.tracks);
      const watched = recorded(
        {
          canvas: recorded(plain.canvas, read.canvas),
          tracks: plain.tracks.map((track) =>
            recorded(
              { ...track, clips: (track.clips ?? []).map((clip) => recorded(clip, read.clip)) },
              read.track,
            ),
          ),
        },
        read.timeline,
      );
      buildRenderCommand(watched as Timeline, "/o.mp4", options);
    }
  // Names every object answers (a JSON copy's `toJSON`, an array's own), not fields of the timeline.
  for (const set of Object.values(read))
    for (const name of [...set])
      if (/^(toJSON|then|constructor|length)$/.test(name)) set.delete(name);
  return read;
}

describe("every setting a timeline can carry has a rule for an export drawn small (drawScale.ts)", () => {
  it("every parameter of every effect in the contract's registry, and no rule for one that is not there", () => {
    const listed = new Set<string>();
    const missing: string[] = [];
    for (const effect of EFFECTS)
      for (const param of effect.params) {
        const name = `${effect.kind}:${effect.id}.${param.key}`;
        listed.add(name);
        if (!EFFECT_DRAW_RULES[`${effect.kind}:${effect.id}`]?.[param.key]) missing.push(name);
      }
    const stale = Object.entries(EFFECT_DRAW_RULES)
      .flatMap(([effect, params]) => Object.keys(params).map((key) => `${effect}.${key}`))
      .filter((name) => !listed.has(name));
    expect(missing, "give each a rule in drawScale.ts EFFECT_DRAW_RULES").toEqual([]);
    expect(stale, "rules for parameters the registry no longer has").toEqual([]);
    expect(listed.size).toBeGreaterThan(40);
  });

  it("every property of a clip in the timeline's schema, and every field of a clip, a track and the canvas the export reads", () => {
    const read = fieldsTheExportReads();
    expect(read.clip.has("audio_effects"), "the recorder sees reads of absent fields").toBe(true);
    const clipFields = new Set([...CLIP_PROPERTIES, ...read.clip]);
    expect([...clipFields].filter((key) => !CLIP_DRAW_RULES[key])).toEqual([]);
    expect(Object.keys(CLIP_DRAW_RULES).filter((key) => !clipFields.has(key))).toEqual([]);
    expect([...read.track].filter((key) => !TRACK_DRAW_RULES[key])).toEqual([]);
    expect([...read.canvas].filter((key) => !CANVAS_DRAW_RULES[key])).toEqual([]);
    expect([...read.timeline].sort()).toEqual(["canvas", "tracks", "units"]);
  });

  it("every animatable property and every transition kind", () => {
    expect(Object.keys(ANIM_DRAW_RULES).sort()).toEqual(ANIM_PROPS.map((p) => p.path).sort());
    expect(Object.keys(TRANSITION_DRAW_RULES).sort()).toEqual([...TRANSITION_KINDS].sort());
  });

  it("every parameter whose rule scales a number has a probe that finds it in the command", () => {
    const scaled = Object.entries(EFFECT_DRAW_RULES).flatMap(([effect, params]) =>
      Object.entries(params)
        .filter(([, rule]) => rule === "pixels" || rule === "grain")
        .map(([key]) => `${effect}.${key}`),
    );
    expect(scaled.length).toBeGreaterThan(0);
    expect(scaled.filter((name) => !PROBES[name])).toEqual([]);
  });
});

describe("each rule is what the export draws: the 4K timeline drawn small against its 1080p twin", () => {
  it("the timeline drawn small names no size of the canvas and is not made smaller at the end; Quality is", () => {
    const { a, c } = three([video({ transform: { position: { x: 0.3, y: 0.6 }, scale: 0.5 } })]);
    expect(graphOf(a)).toContain("s=1920x1080");
    expect(a.args.join(" ")).not.toMatch(/3840|2160/);
    expect(graphOf(a)).not.toContain("flags=lanczos[scaled]");
    expect(graphOf(c)).toContain("s=3840x2160");
    expect(graphOf(c)).toContain("scale=1920:1080:flags=lanczos[scaled]");
  });

  it("the unsharp kernels of sharpen and clarity are the odd number nearest the canvas's times the factor, 3 at the least", () => {
    const { a, b } = three([
      video({
        effects: [
          { type: "sharpen", params: { sharpness: 1 } },
          { type: "clarity", params: { clarity: 0.5 } },
        ],
      }),
    ]);
    const drawn = numbers(graphOf(a), /luma_msize_x=(\d+)/g);
    const twin = numbers(graphOf(b), /luma_msize_x=(\d+)/g);
    expect(twin.length).toBe(2);
    expect(numbers(graphOf(a), /luma_msize_y=(\d+)/g)).toEqual(drawn);
    drawn.forEach((n, i) => {
      expect(n % 2).toBe(1);
      expect(n).toBeGreaterThanOrEqual(3);
      expect(Math.abs(n - twin[i] * FACTOR)).toBeLessThanOrEqual(1);
    });
  });

  it("denoise: its spatial strengths are the twin's times the factor, its temporal ones are the twin's", () => {
    const { a, b } = three([video({ effects: [{ type: "denoise", params: { strength: 6 } }] })]);
    // The twin names luma_spatial only; hqdn3d derives the rest: chroma 3/4 of it, temporal 3/2, chroma temporal 9/8.
    const [s] = numbers(graphOf(b), /hqdn3d=([0-9.]+)/g);
    const m =
      /hqdn3d=luma_spatial=([0-9.]+):chroma_spatial=([0-9.]+):luma_tmp=([0-9.]+):chroma_tmp=([0-9.]+)/.exec(
        graphOf(a),
      );
    expect(m).not.toBeNull();
    const [ls, cs, lt, ct] = (m as RegExpExecArray).slice(1).map(Number);
    expect(ls).toBeCloseTo(s * FACTOR, 3);
    expect(cs).toBeCloseTo(s * 0.75 * FACTOR, 3);
    expect(lt).toBeCloseTo(s * 1.5, 3);
    expect(ct).toBeCloseTo(s * 1.125, 3);
  });

  describe.each(
    EFFECTS.flatMap((e) =>
      e.params.map((p) => [`${e.kind}:${e.id}.${p.key}`, e, p] as [string, typeof e, Param]),
    ),
  )("the effect parameter %s", (name, effect, param) => {
    const rule: DrawRule = EFFECT_DRAW_RULES[`${effect.kind}:${effect.id}`]?.[param.key];
    const masks = masksOf(`${effect.kind}:${effect.id}`);
    const value = sampleOf(param);
    const withIt = (): Three => three(effectClips(effect, param.key, { [param.key]: value }));

    it(`reaches the command (${JSON.stringify(value)})`, () => {
      const without = three(effectClips(effect, param.key, effect.kind === "color" ? {} : null));
      expect(withIt().a.args).not.toEqual(without.a.args);
    });

    if (rule === "canvas")
      it("canvas: cannot be scaled, so the export is drawn at the canvas, as Quality's", () => {
        const at4k = timeline(UHD, effectClips(effect, param.key, { [param.key]: value }));
        expect(drawsAtCanvas(at4k)).toBe(true);
        expect(drawnComposite(at4k, DRAWN_SMALL)).toBeNull();
        const got = withIt();
        expect(got.a.args).toEqual(got.c.args);
        expect(graphOf(got.a)).toContain("s=3840x2160");
      });
    else if (rule === "pixels" || rule === "grain")
      it(`${rule}: the number is the canvas's times ${FACTOR}, and the rest is the twin's`, () => {
        const got = withIt();
        const drawn = numbers(graphOf(got.a), PROBES[name].find);
        const twin = numbers(graphOf(got.b), PROBES[name].find);
        expect(twin.length).toBeGreaterThan(0);
        expect(drawn.length).toBe(twin.length);
        drawn.forEach((n, i) =>
          rule === "grain"
            ? expect(n).toBe(Math.round(twin[i] * FACTOR))
            : expect(n).toBeCloseTo(twin[i] * FACTOR, 3),
        );
        expect(without(got.a.args, masks)).toEqual(without(got.b.args, masks));
      });
    else
      it(`${rule}: the twin's command, word for word (the effect's scaled sizes aside)`, () => {
        expect(rule).toBeDefined();
        const got = withIt();
        expect(without(got.a.args, masks)).toEqual(without(got.b.args, masks));
      });
  });

  describe.each(Object.entries(CLIP_DRAW_RULES))("the clip's %s (%s)", (key, rule) => {
    if (rule === "each-effect") {
      it("each-effect: each parameter's own rule, above", () => {
        expect(["effects", "audio_effects", "color"]).toContain(key);
      });
      return;
    }
    const sample = CLIP_SAMPLES[key];
    it("has a sample here", () => expect(sample, `add a sample for ${key}`).toBeDefined());
    if (!sample) return;
    const got = (): Three => three(sample.clips, sample.tracks);
    const bare = (): Three =>
      sample.tracks ? three([], tracksWithTransition(null)) : three(bareOf(key, sample.clips));

    if (rule === "unread")
      it("unread: the command is the one without it, and the twin's", () => {
        const { a, b } = got();
        if (key !== "id") expect(a.args).toEqual(bare().a.args);
        expect(a.args).toEqual(b.args);
      });
    else if (rule === "pixels")
      it("pixels: the glow's size is the canvas's times the factor, and the rest is the twin's", () => {
        const { a, b } = got();
        const glow = PROBES["video:glow.intensity"];
        const drawn = numbers(graphOf(a), glow.find);
        const twin = numbers(graphOf(b), glow.find);
        expect(twin.length).toBeGreaterThan(0);
        expect(drawn.length).toBe(twin.length);
        drawn.forEach((n, i) => expect(n).toBeCloseTo(twin[i] * FACTOR, 3));
        expect(without(a.args, [glow.mask])).toEqual(without(b.args, [glow.mask]));
      });
    else if (rule === "canvas")
      it("canvas: burned-in text is drawn at the canvas, so the export is Quality's, and the field reaches its script", () => {
        expect(drawsAtCanvas(timeline(UHD, sample.clips, sample.tracks))).toBe(true);
        const { a, c } = got();
        expect(a.drawn).toBeUndefined();
        expect(a.args).toEqual(c.args);
        expect(scriptsOf(a)).toEqual(scriptsOf(c));
        expect(scriptsOf(a)[0]).toContain("PlayResX: 3840");
        expect(scriptsOf(a)).not.toEqual(scriptsOf(bare().a));
      });
    else
      it(`${rule}: the twin's command, word for word${sample.quiet ? "" : ", and the field reaches it"}`, () => {
        const { a, b } = got();
        expect(a.args).toEqual(b.args);
        if (!sample.quiet) expect(a.args).not.toEqual(bare().a.args);
      });
  });

  describe.each(ANIM_PROPS.map((p) => [p.path, ANIM_DRAW_RULES[p.path], p] as const))(
    "the animated %s (%s)",
    (path, rule, prop) => {
      it("the twin's command, word for word (a moving zoom's: Quality's, at the canvas), and the keyframes reach it", () => {
        expect(rule).not.toBe("pixels");
        const from = prop.fallback * 0.5 + (prop.path === "rotate" ? 10 : 0.1);
        const to = prop.max !== undefined ? Math.min(prop.max, from + 0.3) : from + 0.3;
        const keyframes = [
          { t: 0, v: from },
          { t: 2, v: to },
        ];
        const base = prop.group === "audio" ? audio() : video();
        const animated = { ...base, ...writeAnim(base as Clip, path, keyframes as Any) };
        const others = prop.group === "audio" ? [video()] : [];
        const { a, b, c } = three([...others, animated]);
        expect(a.args).toEqual(path.startsWith("transform.scale") ? c.args : b.args);
        expect(a.args).not.toEqual(three([...others, base]).a.args);
      });
    },
  );

  describe.each(TRANSITION_KINDS.map((kind) => [kind, TRANSITION_DRAW_RULES[kind]] as const))(
    "the transition %s (%s)",
    (kind) => {
      it("the twin's command, word for word, and the transition reaches it", () => {
        const { a, b } = three(
          [],
          tracksWithTransition({
            kind,
            duration: 0.5,
            ...(kind === "custom" ? { expr: "fade" } : {}),
          }),
        );
        expect(a.args).toEqual(b.args);
        expect(a.args).not.toEqual(three([], tracksWithTransition(null)).a.args);
      });
    },
  );
});

describe("a moving zoom is drawn at the canvas (art-daddy/backlog#609: drawn small, a slow zoom stands still and then jumps)", () => {
  const ramp = [
    { t: 0, v: 1 },
    { t: 4, v: 1.3 },
  ];
  const zoomed = (transform: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
    video({ transform, ...extra });

  it.each([
    ["scale", [zoomed({ scale: ramp })]],
    ["scale_x alone", [zoomed({ scale_x: ramp })]],
    ["scale_y alone", [zoomed({ scale_y: ramp })]],
    ["a photo's", [zoomed({ scale: ramp }, { kind: "image", media_ref: "/photo.jpg" })]],
    ["one ramp after a jump", [zoomed({ scale: [{ t: 0, v: 1, ease: "hold" }, ...ramp] })]],
  ])("%s zoom: the whole export is drawn at the canvas", (_, clips) => {
    expect(drawsAtCanvas(timeline(UHD, clips))).toBe(true);
    expect(drawnComposite(timeline(UHD, clips), DRAWN_SMALL)).toBeNull();
  });

  it.each([
    ["keyframes holding one size", [zoomed({ scale: ramp.map((k) => ({ ...k, v: 1.3 })) })], []],
    [
      "a jump cut's hold keyframe",
      [zoomed({ scale: [{ ...ramp[0], ease: "hold" }, ramp[1]] })],
      [],
    ],
    ["a pan", [zoomed({ position: { x: ramp, y: 0.5 }, scale: 0.5 })], []],
    [
      "a ramp that a fixed width and height replace",
      [zoomed({ scale: ramp, scale_x: 1, scale_y: 1 })],
      [],
    ],
    ["a disabled clip's", [video(), zoomed({ scale: ramp }, { disabled: true })], []],
    [
      "a hidden track's",
      [video()],
      [{ id: "v9", kind: "video", z: 9, hidden: true, clips: [zoomed({ scale: ramp })] }],
    ],
  ])("%s does not: drawn small", (_, clips, tracks) => {
    expect(drawsAtCanvas(timeline(UHD, clips, tracks))).toBe(false);
  });

  it("Fast exports it as Quality does at the canvas, and the dialog prices and learns it there", () => {
    const { a, c } = three([zoomed({ scale: ramp })]);
    expect(a.drawn).toBeUndefined();
    expect(a.args).toEqual(c.args);
    expect(calibrationWorkloadOf(a)).toMatchObject({ width: 3840, height: 2160 });
    const asked = summarizeEstimateWorkload(timeline(UHD, [zoomed({ scale: ramp })]));
    expect(drawnWorkload(asked, "1080p")).toMatchObject({ width: 3840, height: 2160 });
    const still = summarizeEstimateWorkload(timeline(UHD, [video()]));
    expect(still).not.toHaveProperty("drawsAtCanvas");
  });
});

describe("burned-in text is drawn at the canvas (art-daddy/backlog#609: libass drew a 720p frame's text unlike the 1080p one made smaller)", () => {
  it("a timeline with a title: drawn at the canvas", () => {
    const titled = timeline(UHD, [video(), text({ style: { size: "xl" } })]);
    expect(drawsAtCanvas(titled)).toBe(true);
    expect(drawnComposite(titled, DRAWN_SMALL)).toBeNull();
  });

  it.each([
    ["a disabled text's", [video(), text({ disabled: true })], []],
    [
      "a hidden track's",
      [video()],
      [{ id: "t9", kind: "text", z: 9, hidden: true, clips: [text()] }],
    ],
  ])("%s does not count: drawn small", (_, clips, tracks) => {
    expect(drawsAtCanvas(timeline(UHD, clips, tracks))).toBe(false);
  });
});

describe("a drawn-small export drops the source's colour tags where Quality's does (art-daddy/backlog#609: kept, a BT.709 clip's end card came out another colour)", () => {
  // Past one pass at the canvas's size, the export is drawn as the streamed engine draws it (its parts, or its one pass on the graphics chip),
  // and that keeps none of the source's colour tags.
  const dropsTags = (plan: RenderPlan): boolean =>
    plan.transport === "partition-pipes-v1" || graphOf(plan).includes("colorspace=unknown");
  const TWO_LAYERS = [video(), video({ id: "v2", media_ref: "/top.mp4" })];
  it.each([
    ["a 4K canvas", UHD, [video()], "1080p", {}, true],
    [
      "a 4K canvas the chip encodes in one pass",
      UHD,
      [video()],
      "1080p",
      { mode: "fast", chip: "amd" },
      true,
    ],
    [
      "two layers on a 1440p canvas",
      { width: 2560, height: 1440, fps: 30 },
      TWO_LAYERS,
      "1080p",
      {},
      true,
    ],
    ["a 1080p canvas", HD, [video()], "720p", {}, false],
    [
      "a 4K canvas under the standard policy",
      UHD,
      [video()],
      "1080p",
      { engine: "file-sequence-v1" },
      false,
    ],
  ])("%s", (_, canvas, clips, resolution, extra, drops) => {
    const options = { engine: "auto", resolution, ...extra } as ExportOptions;
    const small = buildRenderCommand(timeline(canvas, clips), "/o.mp4", {
      ...options,
      drawSmall: true,
    });
    const quality = buildRenderCommand(timeline(canvas, clips), "/o.mp4", options);
    expect(small.drawn).toBeDefined();
    expect(dropsTags(quality)).toBe(drops);
    expect(dropsTags(small)).toBe(drops);
  });
});

describe("the size a plan drew at is the size this PC's measurements of it are kept under (calibrationWorkloadOf)", () => {
  const sizeOf = (w: { width: number; height: number }) => ({ width: w.width, height: w.height });

  it("drawn small: the plan says so, its measurements are kept at that size and match the dialog's price of Fast; Quality's stay at the canvas", () => {
    const { a, b, c } = three([video()]);
    expect(a.drawn).toEqual({ width: 1920, height: 1080 });
    expect(sizeOf(a.workload)).toEqual({ width: 3840, height: 2160 });
    expect(sizeOf(calibrationWorkloadOf(a))).toEqual({ width: 1920, height: 1080 });
    expect(calibrationWorkloadOf(a)).toEqual(drawnWorkload(a.workload, "1080p"));
    // What is learned from it is what its 1080p twin is learned under, but for the project's length, layers and rate, which stay its own.
    expect(calibrationWorkloadOf(a)).toEqual({ ...a.workload, ...sizeOf(b.workload) });
    expect(a.output).toEqual(c.output);
    expect(c.drawn).toBeUndefined();
    expect(calibrationWorkloadOf(c)).toBe(c.workload);
  });

  it("a hand-written effect, or a size that is not smaller both ways, is drawn at the canvas and measured as Quality is", () => {
    const custom = timeline(UHD, [
      video({ effects: [{ type: "custom", params: { expr: "hue=s=0" } }] }),
    ]);
    const handWritten = buildRenderCommand(custom, "/o.mp4", DRAWN_SMALL);
    expect(handWritten.drawn).toBeUndefined();
    expect(calibrationWorkloadOf(handWritten)).toBe(handWritten.workload);
    for (const resolution of ["source", "2160p"] as const) {
      const plan = buildRenderCommand(timeline(UHD, [video()]), "/o.mp4", {
        drawSmall: true,
        resolution,
      });
      expect(plan.drawn, resolution).toBeUndefined();
      expect(plan.args, resolution).toEqual(
        buildRenderCommand(timeline(UHD, [video()]), "/o.mp4", { resolution }).args,
      );
    }
  });
});
