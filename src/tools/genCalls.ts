// One call of a generation tool, worked out in ONE place: the model that makes it, the settings and the words it is sent with,
// or why it is refused before anything is spent. The tools (generation.ts, audio.ts), the price shown beforehand
// (holdInputs.ts), the settings the person approves (store/chat.ts) and the evals' stand-in (eval/studio.ts) all read it, so
// what is shown, priced and sent is one call.
//
// A setting the model does not have is refused, with a model that has it: the person would pay for less than was asked. A
// value that asks for nothing (genModels.ts askedFor), or for the one size the model makes anyway, is no such request.
import { clampArgs, dropStrictNulls, numbersFromText } from "../contract/clamp";
import { unknownParams } from "../contract/params";
import {
  askedFor,
  type AudioModel,
  callAspect,
  callPrompt,
  callQuality,
  callResolution,
  type CanvasShape,
  DEFAULT_VOICE,
  defaultFirst,
  DEFAULTS,
  type GenModel,
  IMAGE_IDS,
  IMAGE_MODELS,
  imageCount,
  imageReferences,
  leaveOutLine,
  MUSIC_IDS,
  MUSIC_MODELS,
  resolveGenModel,
  resolveMusicModel,
  resolveTtsBackend,
  TTS_IDS,
  TTS_MODELS,
  TTS_VOICES,
  VIDEO_IDS,
  VIDEO_MODELS,
  videoAudio,
  videoReferences,
  videoRefusal,
  videoSeconds,
  voiceoverScript,
} from "./genModels";

/** A call that is not made, in the words its caller reads. */
export interface Refused {
  error: string;
}

/** The words a picture or a video call sends, and the ones it was asked with. */
export interface CallWords {
  /** The prompt as it is sent: with the line below at its end, when there is one. */
  prompt: string;
  /** What to leave out, for a model with a field of its own for it. */
  negative_prompt?: string;
  /** What to leave out as the prompt's last line, for a model without one. */
  line?: string;
  /** The two apart, as they were asked: what is stored with what is made, so making it again on another model puts what to leave
   *  out where that model takes it. */
  asked: { prompt: string; negative_prompt?: string };
}

/** The words a call sends. What to leave out goes into the model's own field, or, on a model without one, into the prompt as one
 *  more line: once, and never dropped. */
export function callWords(m: GenModel, rawPrompt: unknown, rawNegative: unknown): CallWords {
  const prompt = callPrompt(rawPrompt);
  const line = leaveOutLine(rawNegative);
  if (!line) return { prompt, asked: { prompt } };
  const negative_prompt = String(rawNegative).trim();
  const asked = { prompt, negative_prompt };
  return m.supports_negative_prompt
    ? { prompt, negative_prompt, asked }
    : { prompt: `${prompt}\n${line}`, line, asked };
}

/** Said in the reply when what to leave out went into the prompt. */
export const LINE_NOTE =
  "negative_prompt went into the prompt as its last line: this model has no field for it";

const same = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();
const ids = (models: { id: string }[]): string => models.map((m) => m.id).join(", ");

/** The other models of a model's kind that can do something, the default first. */
function others(m: GenModel, can: (other: GenModel) => boolean): GenModel[] {
  const models: GenModel[] = m.kind === "image" ? IMAGE_MODELS : VIDEO_MODELS;
  return defaultFirst(models, DEFAULTS[m.kind]).filter((other) => other.id !== m.id && can(other));
}

/** A size or a quality as a model writes it ("4k" for "4K"), or undefined when it has no such one. */
function asWritten(m: GenModel, setting: "resolution" | "quality", asked: string) {
  return (setting === "resolution" ? m.resolutions : m.qualities)?.find((v) => same(v, asked));
}

/** Why a size or a quality the model does not have is refused, and what has it. */
function settingRefusal(m: GenModel, setting: "resolution" | "quality", raw: unknown): string {
  const asked = askedFor(raw) ?? "";
  const takers = others(m, (other) => asWritten(other, setting, asked) !== undefined);
  const elsewhere = takers.length
    ? `models with ${asWritten(takers[0], setting, asked)}: ${ids(takers)}`
    : `no ${m.kind} model has ${asked}`;
  const own = setting === "resolution" ? m.resolutions : m.qualities;
  if (own?.length) {
    const list = `${m.id} ${setting} must be one of ${JSON.stringify(own)}`;
    // It has the one asked for, written another way: its own list says how.
    return asWritten(m, setting, asked) ? list : `${list}; ${elsewhere}`;
  }
  const has =
    setting === "resolution"
      ? `has no choice of size, it makes ${m.fixed_resolution ?? "one size"}: leave resolution out`
      : "has no choice of quality: leave quality out";
  return `${m.id} ${has} (${elsewhere})`;
}

/** Why a model refuses a call's reference pictures, or null: it takes none, or fewer than the call has. */
export function referenceRefusal(m: GenModel, count: number): string | null {
  if (!count) return null;
  const most = m.supports_reference_images ? (m.max_reference_images ?? 0) : 0;
  if (count <= most) return null;
  const takers = ids(
    others(
      m,
      (other) =>
        Boolean(other.supports_reference_images) && (other.max_reference_images ?? 0) >= count,
    ),
  );
  if (!most)
    return `${m.id} does not support reference images: leave reference_images out${takers ? `, or use a model that takes ${count}: ${takers}` : ""}`;
  return `${m.id} supports at most ${most} reference image(s) per ArtDaddy request; got ${count}. Use fewer reference_images${takers ? `, or a model that takes ${count}: ${takers}` : ""}.`;
}

/** Why a model that makes one picture of its own shape and size from reference pictures (references_own_size) refuses a call that
 *  names several, a size or a shape together with them, or null. */
function ownSizeRefusal(
  m: GenModel,
  args: Record<string, unknown>,
  references: number,
): string | null {
  const refusal = (
    why: string,
    wanted: string | number,
    can: (other: GenModel) => boolean,
  ): string => {
    const takers = ids(
      others(
        m,
        (other) =>
          !other.references_own_size &&
          (other.max_reference_images ?? 0) >= references &&
          can(other),
      ),
    );
    return `${m.id} ${why}${takers ? `, or use a model that makes ${wanted}: ${takers}` : ""}`;
  };
  const count = imageCount(m, args.count);
  if (count > 1)
    return refusal(
      "makes one picture with reference_images: leave count out",
      count,
      (other) => (other.max_images ?? 1) >= count,
    );
  const size = askedFor(args.resolution);
  if (size !== undefined)
    return refusal(
      "picks the size itself with reference_images: leave resolution out",
      size,
      (other) =>
        asWritten(other, "resolution", size) !== undefined ||
        same(other.fixed_resolution ?? "", size),
    );
  const shape = String(args.aspect_ratio ?? "").trim();
  if (shape)
    return refusal(
      "picks the shape itself with reference_images: leave aspect_ratio out",
      shape,
      (other) => other.aspect_ratios.includes(shape),
    );
  return null;
}

const shapeRefusal = (m: GenModel): string =>
  `${m.id} aspect_ratio must be one of ${JSON.stringify(m.aspect_ratios)}`;

/** A picture or a video call whose seed its model takes, or its refusal: a model without seeds would drop it and charge in
 *  full. Checked last, so the models offered for the seed are those that make the rest of the call (`again`). */
function withSeed<C extends { model: GenModel }>(
  call: C,
  args: Record<string, unknown>,
  again: (args: Record<string, unknown>) => object,
): C | Refused {
  const m = call.model;
  if (m.supports_seed || askedFor(args.seed) === undefined) return call;
  const seeded = others(m, (other) => other.supports_seed);
  const takers = seeded.filter((other) => !("error" in again({ ...args, model: other.id })));
  const instead = takers.length
    ? `, or use a model that takes one: ${ids(takers)}`
    : ` (${ids(seeded)} take one, but not this call's other settings)`;
  return { error: `${m.id} takes no seed: leave seed out${instead}` };
}

export interface ImageCall {
  model: GenModel;
  count: number;
  /** The media_refs of the reference pictures. */
  references: string[];
  /** Not sent when the model picks the shape itself. */
  aspect?: string;
  /** Not sent when the model has no choice of size, or picks it itself. */
  resolution?: string;
  quality?: string;
  words: CallWords;
}

/** What generate_image makes of a call, `canvas` being the open project's shape. A blank prompt is the tool's own refusal, and
 *  whether each reference is in the library is found there too. */
export function imageCall(
  args: Record<string, unknown>,
  canvas: CanvasShape | null | undefined,
): ImageCall | Refused {
  const m = resolveGenModel(String(args.model ?? ""), "image", DEFAULTS.image);
  if (!m)
    return {
      error: `unknown image model ${JSON.stringify(args.model)}; call list_models (options: ${IMAGE_IDS.join(", ")})`,
    };
  const references = imageReferences(args.reference_images);
  if (!references)
    return { error: "reference_images must be an array of non-empty media_ref strings" };
  const referencesRefused = referenceRefusal(m, references.length);
  if (referencesRefused) return { error: referencesRefused };
  const quality = callQuality(m, args.quality);
  if (quality === null) return { error: settingRefusal(m, "quality", args.quality) };
  const words = callWords(m, args.prompt, args.negative_prompt);
  const again = (asked: Record<string, unknown>) => imageCall(asked, canvas);
  if (references.length && m.references_own_size) {
    const refused = ownSizeRefusal(m, args, references.length);
    return refused
      ? { error: refused }
      : withSeed({ model: m, count: 1, references, quality, words }, args, again);
  }
  const resolution = callResolution(m, args.resolution, true);
  if (resolution === null) return { error: settingRefusal(m, "resolution", args.resolution) };
  const aspect = callAspect(m, args.aspect_ratio, canvas);
  if (!m.aspect_ratios.includes(aspect)) return { error: shapeRefusal(m) };
  const count = imageCount(m, args.count);
  return withSeed({ model: m, count, references, aspect, resolution, quality, words }, args, again);
}

export interface VideoCall {
  model: GenModel;
  /** The media_refs of the first and last frame, "" for none, and of the reference pictures. */
  start: string;
  end: string;
  references: string[];
  seconds: number;
  aspect: string;
  /** Not sent unless it was asked for: the provider then makes the model's first, and it is priced as that. */
  resolution?: string;
  audio: boolean;
  words: CallWords;
}

/** Why a length the model does not make is refused, and what makes it. */
function lengthRefusal(m: GenModel, raw: unknown, withReferences: boolean): string {
  if (withReferences)
    return `${m.id} makes 8 seconds with reference_images: leave duration out, or make it without reference_images`;
  const asked = Number(askedFor(raw));
  const takers = ids(others(m, (other) => Boolean(other.durations?.includes(asked))));
  return `${m.id} duration must be one of ${JSON.stringify(m.durations ?? [])} seconds${takers ? `; models with ${asked}: ${takers}` : ""}`;
}

/** What generate_video makes of a call, `canvas` being the open project's shape. A blank prompt is the tool's own refusal, and
 *  whether each frame is in the library is found there too. */
export function videoCall(
  args: Record<string, unknown>,
  canvas: CanvasShape | null | undefined,
): VideoCall | Refused {
  const m = resolveGenModel(String(args.model ?? ""), "video", DEFAULTS.video);
  if (!m)
    return {
      error: `unknown video model ${JSON.stringify(args.model)}; call list_models (options: ${VIDEO_IDS.join(", ")})`,
    };
  const start = args.start_frame != null ? String(args.start_frame) : "";
  const end = args.end_frame != null ? String(args.end_frame) : "";
  const references = videoReferences(args.reference_images);
  if (start && !m.supports_start_frame)
    return { error: `${m.id} does not support a start frame (image-to-video)` };
  if (end && !m.supports_end_frame)
    return { error: `${m.id} does not support an end frame (interpolation)` };
  const referencesRefused = referenceRefusal(m, references.length);
  if (referencesRefused) return { error: referencesRefused };
  if (end && !start)
    return {
      error: "end_frame requires start_frame (the clip interpolates start_frame -> end_frame)",
    };
  if (references.length && (start || end))
    return {
      error: "reference_images is a separate mode; don't combine it with start_frame/end_frame",
    };
  const silent = videoRefusal(m, args.generate_audio);
  if (silent) return { error: silent };
  const resolution = callResolution(m, args.resolution, false);
  if (resolution === null) return { error: settingRefusal(m, "resolution", args.resolution) };
  const aspect = callAspect(m, args.aspect_ratio, canvas);
  if (!m.aspect_ratios.includes(aspect)) return { error: shapeRefusal(m) };
  const seconds = videoSeconds(m, args.duration, references.length > 0);
  if (seconds === null) return { error: lengthRefusal(m, args.duration, references.length > 0) };
  return withSeed(
    {
      model: m,
      start,
      end,
      references,
      seconds,
      aspect,
      resolution,
      audio: videoAudio(args.generate_audio),
      words: callWords(m, args.prompt, args.negative_prompt),
    },
    args,
    (asked) => videoCall(asked, canvas),
  );
}

export interface VoiceCall {
  model: AudioModel;
  voice: string;
  /** The words to speak, and the note on how, apart. */
  text: string;
  style?: string;
}

/** What generate_voiceover makes of a call. */
export function voiceCall(args: Record<string, unknown>): VoiceCall | Refused {
  const { text, style } = voiceoverScript(args.text, args.style);
  if (!text) return { error: "text must be a non-empty string" };
  const voice = String(args.voice ?? "").trim() || DEFAULT_VOICE;
  if (!(voice in TTS_VOICES))
    return {
      error: `unknown voice '${voice}'; choose one of ${JSON.stringify(Object.keys(TTS_VOICES).sort())}`,
    };
  const backend = resolveTtsBackend(args.model);
  const model = TTS_MODELS.find((m) => m.backend_id === backend);
  if (!model) return { error: `unknown tts model '${args.model}'; options: ${TTS_IDS.join(", ")}` };
  return { model, voice, text, style };
}

export interface MusicCall {
  model: AudioModel;
  /** "" for none. */
  lyrics: string;
  style: string;
}

/** What generate_music makes of a call's model, its lyrics and its style note. A model that cannot give something the call
 *  asks would leave it out at the full price (lyrics or a style note it does not take, vocals from an instrumental model, a
 *  seed), so such a call is refused. */
export function musicCall(args: Record<string, unknown>): MusicCall | Refused {
  const model = resolveMusicModel(args.model);
  if (!model)
    return { error: `unknown music model '${args.model}'; options: ${MUSIC_IDS.join(", ")}` };
  const lyrics = String(args.lyrics ?? "").trim();
  const style = String(args.style_instructions ?? "").trim();
  // What the call asks that not every model gives: its name, what to do without it, and whether a model gives it.
  const asks = [
    {
      asked: Boolean(lyrics),
      what: "lyrics",
      without: "leave lyrics out",
      by: (m: AudioModel) => Boolean(m.supports_lyrics),
    },
    {
      asked: Boolean(style),
      what: "style_instructions",
      without: "put the style in the prompt",
      by: (m: AudioModel) => Boolean(m.supports_style_instructions),
    },
    {
      // Lyrics are sung whatever `instrumental` says, so only a call without them asks for vocals this way.
      asked: !lyrics && args.instrumental === false,
      what: "vocals",
      without: "leave instrumental on",
      by: (m: AudioModel) => Boolean(m.supports_lyrics),
    },
    {
      asked: askedFor(args.seed) !== undefined,
      what: "seed",
      without: "leave seed out",
      by: (m: AudioModel) => Boolean(m.supports_seed),
    },
  ].filter((ask) => ask.asked);
  const missing = asks.filter((ask) => !ask.by(model));
  if (!missing.length) return { model, lyrics, style };
  const makers = (wanted: typeof asks) => MUSIC_MODELS.filter((m) => wanted.every((a) => a.by(m)));
  const instead = (wanted: typeof asks) => wanted.map((a) => a.without).join(" and ");
  const takes = `${model.id} takes no ${missing.map((a) => a.what).join(" and no ")}`;
  const takers = makers(asks);
  if (takers.length) {
    const them =
      missing.length > 2
        ? "all"
        : missing.length === 2
          ? "both"
          : missing[0].what === "seed"
            ? "one"
            : "them";
    return {
      error: `${takes}: use a model that takes ${them} (${ids(takers)}), or ${instead(missing)}`,
    };
  }
  // No model takes a seed with the rest of what was asked, so the seed is what goes.
  const rest = asks.filter((a) => a.what !== "seed");
  const unmet = missing.filter((a) => a.what !== "seed");
  const use = unmet.length ? ` and use ${ids(makers(rest))}, or ${instead(unmet)}` : "";
  return {
    error: `${takes}, and no music model takes a seed with ${rest.map((a) => a.what).join(" and ")}: leave seed out${use}`,
  };
}

export const GENERATION_TOOLS: ReadonlySet<string> = new Set([
  "generate_image",
  "generate_video",
  "generate_voiceover",
  "generate_music",
]);

/** A generation call's arguments as its tool gets them (the registry's own clean-up, tools/registry.ts), or null for another tool
 *  and for a call the registry refuses because it names an argument the tool does not have. */
export function callArguments(tool: string, raw: unknown): Record<string, unknown> | null {
  if (!GENERATION_TOOLS.has(tool) || !raw || typeof raw !== "object" || Array.isArray(raw))
    return null;
  const args = numbersFromText(tool, dropStrictNulls(tool, raw as Record<string, unknown>));
  return unknownParams(tool, args).length ? null : clampArgs(tool, args);
}

/** Why a generation call is refused as it stands, in its tool's words, or null (another tool, or nothing here refuses it).
 *  Read before the person is asked, so they are never asked to allow a call that will not be made. */
export function refusedCall(
  tool: string,
  raw: unknown,
  canvas: CanvasShape | null | undefined,
): string | null {
  const args = callArguments(tool, raw);
  if (!args) return null;
  const call =
    tool === "generate_image"
      ? imageCall(args, canvas)
      : tool === "generate_video"
        ? videoCall(args, canvas)
        : tool === "generate_voiceover"
          ? voiceCall(args)
          : musicCall(args);
  return "error" in call ? call.error : null;
}

/** The call as it will be sent, for the person to say yes to: its arguments with every setting it left open filled in (the
 *  model, the shape, the size, the quality, how many, how long, with sound or not) and every one that is not sent left out. The
 *  same call worked out again from these arguments is the same call, whatever became of the project's shape in between. The words
 *  stay as they were asked. Null when nothing would be sent: another tool, or a call its tool refuses. */
export function settledCall(
  tool: string,
  raw: unknown,
  canvas: CanvasShape | null | undefined,
): Record<string, unknown> | null {
  const args = callArguments(tool, raw);
  if (!args) return null;
  const settle = (settings: Record<string, unknown>): Record<string, unknown> =>
    Object.fromEntries(
      Object.entries({ ...args, ...settings }).filter(([, value]) => value !== undefined),
    );
  switch (tool) {
    case "generate_image": {
      const call = imageCall(args, canvas);
      if ("error" in call || !call.words.asked.prompt) return null;
      const { model, count, aspect, resolution, quality } = call;
      return settle({ model: model.id, count, aspect_ratio: aspect, resolution, quality });
    }
    case "generate_video": {
      const call = videoCall(args, canvas);
      if ("error" in call || !call.words.asked.prompt) return null;
      const { model, seconds, aspect, resolution, audio } = call;
      return settle({
        model: model.id,
        aspect_ratio: aspect,
        resolution,
        duration: seconds,
        generate_audio: audio,
      });
    }
    case "generate_voiceover": {
      const call = voiceCall(args);
      return "error" in call ? null : settle({ model: call.model.id, voice: call.voice });
    }
    default: {
      const call = musicCall(args);
      const described = [args.prompt, args.mood, args.genre].some((v) => callPrompt(v));
      return "error" in call || !described ? null : settle({ model: call.model.id });
    }
  }
}
