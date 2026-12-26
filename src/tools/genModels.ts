// AI generation model catalog (client-side). Ported from the server's
// generation.py (IMAGE_MODELS / VIDEO_MODELS) + audio.py (TTS/music + voices).
// The client owns model selection + validation now; the thin /ai/generate/*
// proxies just make the authed provider call. The agent reads these models from
// list_models (the tool texts name none); the server prices and admits the same
// ones (config/model_catalog.json there, genModels.server.conformance.test.ts here).

export interface GenModel {
  id: string;
  kind: "image" | "video";
  provider: "gemini" | "gpt-image" | "mai";
  backend_id: string;
  label: string;
  aspect_ratios: string[];
  durations?: number[];
  resolutions?: string[];
  /** The one size of a model that has no choice of size, where its size is known: a call that asks for exactly that asks for
   *  nothing the model cannot do, so it runs. */
  fixed_resolution?: string;
  qualities?: string[];
  /** The quality a call sends when it asks for none. Only on a model whose server row names one: the server fills the same one
   *  for an older app that sends none, so the picture and its price do not depend on which app asked. */
  default_quality?: string;
  max_images?: number;
  supports_start_frame?: boolean;
  supports_end_frame?: boolean;
  supports_reference_images?: boolean;
  max_reference_images?: number;
  /** From reference pictures the model makes one picture, at a shape and size of its own, whatever is asked: a call that names
   *  several, a shape or a size together with them is refused before anything is spent. */
  references_own_size?: boolean;
  /** What a video model's reference pictures may show, where that is narrower than anything. */
  reference_images_of?: string;
  /** Said on every video model: false for one that always makes its sound, so a call that asks for a silent clip is refused.
   *  Never left out on a video model, so a missing field never has to be read as a yes. */
  can_be_silent?: boolean;
  /** Whether the model has a field of its own for what to leave out (a negative prompt). For any other the app writes it into
   *  the prompt as one more line (genCalls.ts callWords), so a call can always say it and list_models need not. */
  supports_negative_prompt: boolean;
  /** Whether a seed makes what the model makes repeatable. */
  supports_seed: boolean;
  /** The price of a call is known before it is made (a video priced by the second), so the approval bar can say "up to" it. */
  fixed_price?: boolean;
  /** What list_models says the model is better at than the others of its kind. */
  good_for?: string;
  /** A fact list_models says about the model that no other field carries. */
  notes?: string;
}

/** The sizes of a GPT Image model's 4K tier, as the server asks for them (pricing_table.GPT2_SIZES). */
const GPT_4K_NOTE = "4K is 3840x2160 or 2160x3840; a square is 2880x2880.";
/** MAI makes one picture from reference pictures, at a shape and size of its own choosing (references_own_size). It has no field
 *  for what to leave out, and a thing named in a prompt can turn up in the picture. */
const MAI_NOTE =
  "With reference pictures it makes one picture, at a shape and size of its own. Naming a thing to leave out can make it appear: say what should be there instead.";
/** Veo's reference pictures: what the model's reference mode is for. */
const VEO_REFERENCES_OF = "one person, character or product";

export const IMAGE_MODELS: (GenModel & { max_reference_images: number })[] = [
  {
    id: "nano-banana",
    kind: "image",
    provider: "gemini",
    backend_id: "gemini-2.5-flash-image",
    label: "Nano Banana",
    aspect_ratios: ["9:16", "16:9", "1:1"],
    fixed_resolution: "1K",
    max_images: 4,
    supports_reference_images: true,
    max_reference_images: 3,
    // The server writes it into the prompt as "Negative prompt: ...".
    supports_negative_prompt: true,
    supports_seed: true,
  },
  {
    id: "nano-banana-pro",
    kind: "image",
    provider: "gemini",
    backend_id: "gemini-3-pro-image",
    label: "Nano Banana Pro",
    aspect_ratios: ["9:16", "16:9", "1:1"],
    resolutions: ["1K", "2K", "4K"],
    max_images: 4,
    supports_reference_images: true,
    max_reference_images: 14,
    supports_negative_prompt: true,
    supports_seed: true,
    good_for: "on-screen text and layout",
  },
  {
    id: "nano-banana-2",
    kind: "image",
    provider: "gemini",
    backend_id: "gemini-3.1-flash-image",
    label: "Nano Banana 2",
    aspect_ratios: ["9:16", "16:9", "1:1"],
    resolutions: ["1K", "2K", "4K"],
    max_images: 4,
    supports_reference_images: true,
    max_reference_images: 14,
    supports_negative_prompt: true,
    supports_seed: true,
  },
  {
    id: "nano-banana-2-lite",
    kind: "image",
    provider: "gemini",
    backend_id: "gemini-3.1-flash-lite-image",
    label: "Nano Banana 2 Lite",
    aspect_ratios: ["9:16", "16:9", "1:1"],
    // 1K only: Google publishes no 2K/4K token count for this model, so offering
    // a higher resolution would bill at a guessed rate.
    resolutions: ["1K"],
    max_images: 4,
    supports_reference_images: true,
    max_reference_images: 1,
    supports_negative_prompt: true,
    supports_seed: true,
    good_for: "cheaper",
  },
  // The GPT and MAI models have no field for a negative prompt and take no seed. (An older app's negative prompt the server
  // drops, or refuses for GPT Image 2.5 and 2.6.)
  {
    id: "gpt-image-1.5",
    kind: "image",
    provider: "gpt-image",
    backend_id: "gpt-image-1.5",
    label: "GPT Image 1.5",
    aspect_ratios: ["9:16", "16:9", "1:1"],
    fixed_resolution: "1K",
    qualities: ["low", "medium", "high"],
    max_images: 4,
    supports_reference_images: true,
    max_reference_images: 16,
    supports_negative_prompt: false,
    supports_seed: false,
    good_for: "on-screen text and layout",
  },
  {
    id: "gpt-image-2",
    kind: "image",
    provider: "gpt-image",
    backend_id: "gpt-image-2",
    label: "GPT Image 2",
    aspect_ratios: ["9:16", "16:9", "1:1"],
    resolutions: ["1K", "2K", "4K"],
    qualities: ["low", "medium", "high"],
    max_images: 4,
    supports_reference_images: true,
    max_reference_images: 16,
    supports_negative_prompt: false,
    supports_seed: false,
    good_for: "on-screen text and layout",
    notes: GPT_4K_NOTE,
  },
  // GPT Image 2.6 (Azure, version 2026-11-04). Its quality defaults to high, as the server fills it.
  {
    id: "gpt-image-2.6-sunburst",
    kind: "image",
    provider: "gpt-image",
    backend_id: "gpt-image-2.6-sunburst",
    label: "GPT Image 2.6 Sunburst",
    aspect_ratios: ["9:16", "16:9", "1:1"],
    resolutions: ["1K", "2K", "4K"],
    qualities: ["low", "medium", "high", "xhigh", "max"],
    default_quality: "high",
    max_images: 4,
    supports_reference_images: true,
    max_reference_images: 16,
    supports_negative_prompt: false,
    supports_seed: false,
    good_for: "on-screen text and layout",
    notes: GPT_4K_NOTE,
  },
  {
    id: "gpt-image-2.6-flare",
    kind: "image",
    provider: "gpt-image",
    backend_id: "gpt-image-2.6-flare",
    label: "GPT Image 2.6 Flare",
    aspect_ratios: ["9:16", "16:9", "1:1"],
    resolutions: ["1K", "2K", "4K"],
    qualities: ["low", "medium", "high", "xhigh", "max"],
    default_quality: "high",
    max_images: 4,
    supports_reference_images: true,
    max_reference_images: 16,
    supports_negative_prompt: false,
    supports_seed: false,
    good_for: "quick",
    notes: GPT_4K_NOTE,
  },
  // GPT Image 2.5 (Azure, version 2026-09-08). Its quality defaults to high, as the server fills it for an app that sends none.
  {
    id: "gpt-image-2.5-sunburst",
    kind: "image",
    provider: "gpt-image",
    backend_id: "gpt-image-2.5-sunburst",
    label: "GPT Image 2.5 Sunburst",
    aspect_ratios: ["9:16", "16:9", "1:1"],
    resolutions: ["1K", "2K", "4K"],
    qualities: ["low", "medium", "high", "xhigh", "max"],
    default_quality: "high",
    max_images: 4,
    supports_reference_images: true,
    max_reference_images: 16,
    supports_negative_prompt: false,
    supports_seed: false,
    good_for: "on-screen text and layout",
    notes: GPT_4K_NOTE,
  },
  {
    id: "gpt-image-2.5-flare",
    kind: "image",
    provider: "gpt-image",
    backend_id: "gpt-image-2.5-flare",
    label: "GPT Image 2.5 Flare",
    aspect_ratios: ["9:16", "16:9", "1:1"],
    resolutions: ["1K", "2K", "4K"],
    qualities: ["low", "medium", "high", "xhigh", "max"],
    default_quality: "high",
    max_images: 4,
    supports_reference_images: true,
    max_reference_images: 16,
    supports_negative_prompt: false,
    supports_seed: false,
    notes: GPT_4K_NOTE,
  },
  {
    id: "mai-image-2.7",
    kind: "image",
    provider: "mai",
    backend_id: "MAI-Image-2.7",
    label: "MAI Image 2.7",
    aspect_ratios: ["9:16", "16:9", "1:1"],
    resolutions: ["1K", "2K"],
    max_images: 4,
    supports_reference_images: true,
    max_reference_images: 5,
    references_own_size: true,
    supports_negative_prompt: false,
    supports_seed: false,
    notes: MAI_NOTE,
  },
  {
    id: "mai-image-2.7-flash",
    kind: "image",
    provider: "mai",
    backend_id: "MAI-Image-2.7-Flash",
    label: "MAI Image 2.7 Flash",
    aspect_ratios: ["9:16", "16:9", "1:1"],
    resolutions: ["1K", "2K"],
    max_images: 4,
    supports_reference_images: true,
    max_reference_images: 5,
    references_own_size: true,
    supports_negative_prompt: false,
    supports_seed: false,
    notes: MAI_NOTE,
  },
];

/** Image models their vendor retired, by the id the app offered them under, and the model that makes their pictures now.
 *  A call or a price quote that still names one (an agent's call, an outside agent's, a project's notes, an old eval case)
 *  runs as its replacement instead of being refused; the server serves the old vendor id the same way. */
export const RETIRED_IMAGE_MODELS: Readonly<Record<string, string>> = {
  // Retired by Microsoft on 24 Nov 2026; MAI Image 2.7 and 2.7 Flash replace it (art-daddy/backlog#13).
  "mai-image-2.5": "mai-image-2.7",
};

export const VIDEO_MODELS: GenModel[] = [
  {
    id: "veo-3.1",
    kind: "video",
    provider: "gemini",
    backend_id: "veo-3.1-generate-001",
    label: "Veo 3.1",
    aspect_ratios: ["9:16", "16:9"],
    durations: [4, 6, 8],
    resolutions: ["720p", "1080p"],
    supports_start_frame: true,
    supports_end_frame: true,
    supports_reference_images: true,
    // Up to three pictures of one subject, as the generate_video text said before the limits moved here.
    max_reference_images: 3,
    reference_images_of: VEO_REFERENCES_OF,
    can_be_silent: true,
    supports_negative_prompt: true,
    supports_seed: true,
    fixed_price: true,
  },
  {
    id: "veo-3.1-fast",
    kind: "video",
    provider: "gemini",
    backend_id: "veo-3.1-fast-generate-001",
    label: "Veo 3.1 Fast",
    aspect_ratios: ["9:16", "16:9"],
    durations: [4, 6, 8],
    resolutions: ["720p", "1080p"],
    supports_start_frame: true,
    supports_end_frame: true,
    supports_reference_images: true,
    max_reference_images: 3,
    reference_images_of: VEO_REFERENCES_OF,
    can_be_silent: true,
    supports_negative_prompt: true,
    supports_seed: true,
    fixed_price: true,
    good_for: "cheaper, quicker",
  },
  {
    id: "veo-3.1-lite",
    kind: "video",
    provider: "gemini",
    backend_id: "veo-3.1-lite-generate-001",
    label: "Veo 3.1 Lite",
    aspect_ratios: ["9:16", "16:9"],
    durations: [4, 6, 8],
    resolutions: ["720p", "1080p"],
    supports_start_frame: true,
    supports_end_frame: true,
    // Lite has no reference mode: reference pictures are for Veo 3.1 and 3.1 Fast only (card #816).
    supports_reference_images: false,
    can_be_silent: true,
    supports_negative_prompt: true,
    supports_seed: true,
    fixed_price: true,
  },
  // Google's successor to Veo (art-daddy/backlog#937). It makes 3 to 15 seconds; the app offers the lengths the tool offers.
  {
    id: "gemini-omni-1.2-flash",
    kind: "video",
    provider: "gemini",
    backend_id: "gemini-omni-1.2-flash",
    label: "Gemini Omni 1.2 Flash",
    aspect_ratios: ["9:16", "16:9"],
    durations: [4, 6, 8],
    resolutions: ["720p", "360p", "1080p", "4k"],
    supports_start_frame: true,
    supports_end_frame: true,
    supports_reference_images: true,
    // The server's own cap (ai_proxy's Omni check).
    max_reference_images: 10,
    can_be_silent: false,
    supports_negative_prompt: false,
    supports_seed: true,
  },
];

export const GEN_BY_ID: Record<string, GenModel> = Object.fromEntries(
  [...IMAGE_MODELS, ...VIDEO_MODELS].map((m) => [m.id, m]),
);
export const IMAGE_IDS = IMAGE_MODELS.map((m) => m.id);
export const VIDEO_IDS = VIDEO_MODELS.map((m) => m.id);

// NOTE: aspect_ratio/resolution -> vendor pixel size lives SERVER-side now
// (ai_proxy._gpt_image_size / _mai_wh). The client sends only the levers (other NLEs split).

export interface AudioModel {
  id: string;
  category: "tts" | "music" | "sfx";
  backend_id: string;
  label: string;
  supports_instrumental?: boolean;
  supports_lyrics?: boolean;
  supports_style_instructions?: boolean;
  /** Whether a seed makes the music repeatable. */
  supports_seed?: boolean;
  interactions?: boolean;
}

// The voices on offer are Google's 3.8 voices, under the ids the server knows them by. The three the app offered before (3.1
// Flash TTS, 2.5 Flash TTS and 2.5 Pro TTS) shut down on 18 Dec 2026: RETIRED_TTS_MODELS below still takes their names.
export const TTS_MODELS: AudioModel[] = [
  {
    id: "gemini-3.8-flash-tts",
    category: "tts",
    backend_id: "gemini-3.8-flash-tts",
    label: "Gemini 3.8 Flash TTS",
  },
  {
    id: "gemini-3.8-flash-lite-tts",
    category: "tts",
    backend_id: "gemini-3.8-flash-lite-tts",
    label: "Gemini 3.8 Flash-Lite TTS",
  },
];

/** The voices Google shuts down on 18 Dec 2026, by every name the app offered or recorded them under (the app's id, Google's id
 *  and the label, as canonicalModelName writes them), and the 3.8 voice that speaks for each now, by the owner's mapping
 *  (art-daddy/backlog#16): 3.1 Flash TTS and 2.5 Pro TTS by 3.8 Flash, 2.5 Flash TTS by 3.8 Flash-Lite. A call that still names
 *  one (an older chat, an outside agent, a project's notes, the library row of an older voice-over) runs as its replacement
 *  instead of being refused; the server serves an older app's call for them the same way. */
export const RETIRED_TTS_MODELS: Readonly<Record<string, string>> = {
  "gemini-tts-flash": "gemini-3.8-flash-tts",
  "gemini-3.1-flash-tts-preview": "gemini-3.8-flash-tts",
  "gemini-flash-tts": "gemini-3.8-flash-tts",
  "gemini-tts-pro-2.5": "gemini-3.8-flash-tts",
  "gemini-2.5-pro-preview-tts": "gemini-3.8-flash-tts",
  "gemini-2.5-pro-tts": "gemini-3.8-flash-tts",
  "gemini-tts-flash-2.5": "gemini-3.8-flash-lite-tts",
  "gemini-2.5-flash-preview-tts": "gemini-3.8-flash-lite-tts",
  "gemini-2.5-flash-tts": "gemini-3.8-flash-lite-tts",
};
export const MUSIC_MODELS: AudioModel[] = [
  {
    id: "lyria",
    category: "music",
    backend_id: "lyria-002",
    label: "Lyria",
    supports_instrumental: true,
    supports_seed: true,
  },
  {
    id: "lyria-3-clip",
    category: "music",
    backend_id: "lyria-3-clip-preview",
    label: "Lyria 3 Clip",
    supports_instrumental: true,
    supports_lyrics: true,
    supports_style_instructions: true,
    interactions: true,
  },
  {
    id: "lyria-3-pro",
    category: "music",
    backend_id: "lyria-3-pro-preview",
    label: "Lyria 3 Pro",
    supports_instrumental: true,
    supports_lyrics: true,
    supports_style_instructions: true,
    interactions: true,
  },
];
export const AUDIO_MODELS: AudioModel[] = [...TTS_MODELS, ...MUSIC_MODELS];
export const AUDIO_BY_ID: Record<string, AudioModel> = Object.fromEntries(
  AUDIO_MODELS.map((m) => [m.id, m]),
);
export const TTS_IDS = TTS_MODELS.map((m) => m.id);
export const MUSIC_IDS = MUSIC_MODELS.map((m) => m.id);

// name -> vibe. The model picks a voice by vibe (surfaced via list_models).
export const TTS_VOICES: Record<string, string> = {
  Zephyr: "bright, clear",
  Puck: "upbeat, energetic, hype",
  Charon: "informative, neutral narrator (good default for explainers)",
  Kore: "firm, confident, authoritative",
  Fenrir: "excitable, high-energy",
  Leda: "youthful, casual",
  Orus: "firm",
  Aoede: "breezy, casual, light",
  Callirrhoe: "easy-going",
  Autonoe: "bright",
  Enceladus: "breathy",
  Iapetus: "clear",
  Umbriel: "easy-going",
  Algieba: "smooth, calm",
  Despina: "smooth",
  Erinome: "clear",
  Algenib: "gravelly",
  Rasalgethi: "informative",
  Laomedeia: "upbeat",
  Achernar: "soft",
  Alnilam: "firm",
  Schedar: "even",
  Gacrux: "mature",
  Pulcherrima: "forward",
  Achird: "friendly, warm, approachable",
  Zubenelgenubi: "casual",
  Vindemiatrix: "gentle, soft",
  Sadachbia: "lively",
  Sadaltager: "knowledgeable documentary expert",
  Sulafat: "warm storyteller",
};
export const TTS_LANGUAGES: string[] = [
  "ar",
  "bn",
  "nl",
  "en",
  "fr",
  "de",
  "hi",
  "id",
  "it",
  "ja",
  "ko",
  "mr",
  "pl",
  "pt",
  "ro",
  "ru",
  "es",
  "ta",
  "te",
  "th",
  "tr",
  "uk",
  "vi",
  "af",
  "sq",
  "am",
  "hy",
  "az",
  "eu",
  "be",
  "bg",
  "my",
  "ca",
  "ceb",
  "cmn",
  "hr",
  "cs",
  "da",
  "et",
  "fil",
  "fi",
  "gl",
  "ka",
  "el",
  "gu",
  "ht",
  "he",
  "hu",
  "is",
  "jv",
  "kn",
  "kok",
  "lo",
  "la",
  "lv",
  "lt",
  "lb",
  "mk",
  "mai",
  "mg",
  "ms",
  "ml",
  "mn",
  "ne",
  "nb",
  "nn",
  "or",
  "ps",
  "fa",
  "pa",
  "sr",
  "sd",
  "si",
  "sk",
  "sl",
  "sw",
  "sv",
  "ur",
];
export const DEFAULT_VOICE = "Charon";
/** The model of each kind a call uses when it names none. The server has no default for a picture or a video: changing one
 *  is this line, and it reaches people with an app release. */
export const DEFAULTS = {
  image: "gpt-image-2.6-sunburst",
  video: "gemini-omni-1.2-flash",
  tts: "gemini-3.8-flash-tts",
  music: "lyria",
};

/** A canvas's shape: what the aspect ratio a call sends by default is chosen from. */
export interface CanvasShape {
  width: number;
  height: number;
}

/** Per-model capability payload for list_models (ports generation.py _model_info). `canvas` is the open project's, or none:
 *  the default aspect ratio it reports is the one a call that names none is sent with. */
export function modelInfo(m: GenModel, canvas?: CanvasShape | null): Record<string, unknown> {
  const info: Record<string, unknown> = {
    id: m.id,
    kind: m.kind,
    label: m.label,
  };
  if (DEFAULTS[m.kind] === m.id) info.default = true;
  if (m.good_for) info.good_for = m.good_for;
  info.aspect_ratios = m.aspect_ratios;
  info.default_aspect_ratio = callAspect(m, undefined, canvas);
  if (m.durations?.length) {
    info.durations = m.durations;
    info.default_duration = videoSeconds(m, undefined, false);
  }
  if (m.resolutions?.length) {
    info.resolutions = m.resolutions;
    // An image is sent at its first resolution; a video is sent with none, which the provider (and the server's price) reads as
    // the first.
    info.default_resolution = m.resolutions[0];
  }
  if (m.qualities?.length) info.qualities = m.qualities;
  if (m.default_quality) info.default_quality = m.default_quality;
  if (m.kind === "image") {
    info.max_images = m.max_images;
    info.supports_reference_images = m.supports_reference_images;
    info.max_reference_images = m.max_reference_images;
  } else {
    info.supports_start_frame = m.supports_start_frame;
    info.supports_end_frame = m.supports_end_frame;
    info.supports_reference_images = Boolean(m.supports_reference_images);
    if (m.supports_reference_images) {
      info.max_reference_images = m.max_reference_images;
      if (m.reference_images_of) info.reference_images_of = m.reference_images_of;
      info.reference_seconds = videoSeconds(m, undefined, true);
    }
    info.can_be_silent = m.can_be_silent !== false;
  }
  info.supports_seed = m.supports_seed;
  if (m.notes) info.notes = m.notes;
  return info;
}

/** Audio catalog payload for list_models (ports audio.py audio_models_info). */
export function audioModelsInfo(category?: string): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (const m of AUDIO_MODELS) {
    if (category && m.category !== category) continue;
    const info: Record<string, unknown> = {
      id: m.id,
      kind: "audio",
      category: m.category,
      label: m.label,
    };
    if (DEFAULTS[m.category as "tts" | "music"] === m.id) info.default = true;
    if (m.category === "tts") {
      info.default_voice = DEFAULT_VOICE;
      info.voices = { ...TTS_VOICES };
      info.language_detection = "auto";
      info.languages = TTS_LANGUAGES;
    } else if (m.category === "music") {
      info.supports_instrumental = Boolean(m.supports_instrumental);
      info.supports_lyrics = Boolean(m.supports_lyrics);
      info.supports_style_instructions = Boolean(m.supports_style_instructions);
      info.supports_seed = Boolean(m.supports_seed);
    }
    out.push(info);
  }
  return out;
}

/** The models of one kind with its default first, so a caller reading from the top meets it first. */
export function defaultFirst<T extends { id: string }>(models: T[], defaultId: string): T[] {
  return [...models.filter((m) => m.id === defaultId), ...models.filter((m) => m.id !== defaultId)];
}

/** list_models' reply (ports list_models_tool), for the app's tool and the eval stand-in alike. `canvas` is the open
 *  project's, or null: each model's default aspect ratio is the one a call that names none is sent with in this project. */
export function listModelsReply(
  args: Record<string, unknown>,
  canvas: CanvasShape | null,
): Record<string, unknown> {
  const kind = String(args.type ?? "")
    .trim()
    .toLowerCase();
  const models: Record<string, unknown>[] = [];
  if (kind === "" || kind === "image")
    models.push(...defaultFirst(IMAGE_MODELS, DEFAULTS.image).map((m) => modelInfo(m, canvas)));
  if (kind === "" || kind === "video")
    models.push(...defaultFirst(VIDEO_MODELS, DEFAULTS.video).map((m) => modelInfo(m, canvas)));
  if (kind === "" || kind === "audio") models.push(...audioModelsInfo());
  const shape = canvas ? projectAspectLabel(canvas) : null;
  return {
    ok: true,
    ...(shape ? { project_aspect_ratio: shape } : {}),
    defaults: {
      image: DEFAULTS.image,
      video: DEFAULTS.video,
      tts: DEFAULTS.tts,
      music: DEFAULTS.music,
    },
    models,
  };
}

// ── What a generation call is made of ────────────────────────────────────────────────────────────────────────────
// One value at a time. genCalls.ts puts them together into the call that is sent, shown and priced.

/** A model name as retired names are compared, the way the server compares them: compatibility characters folded,
 *  letter case folded, and each run of spaces, underscores or dashes one dash. So the id, the vendor id and the label
 *  of a retired model ("mai-image-2.5", "MAI-Image-2.5", "MAI Image 2.5") are one name. */
function canonicalModelName(name: string): string {
  return name
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\s_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/** The model a generation call names (the default when it names none; its replacement when it names a retired one), or
 *  null when that is not a model of this kind. */
export function resolveGenModel(
  id: string,
  kind: "image" | "video",
  dflt: string,
): GenModel | null {
  const name = (id || dflt).trim();
  const m = GEN_BY_ID[name] ?? GEN_BY_ID[RETIRED_IMAGE_MODELS[canonicalModelName(name)] ?? ""];
  return m && m.kind === kind ? m : null;
}

/** The prompt a generation call sends: what was asked, without the space around it. */
export function callPrompt(raw: unknown): string {
  return String(raw ?? "").trim();
}

/** The reference images an image call names, each without the space around it, or null when the list is not one the tool
 *  takes (not a list, or an entry that is not a non-empty media_ref). */
export function imageReferences(raw: unknown): string[] | null {
  const supplied = raw ?? [];
  if (!Array.isArray(supplied) || supplied.some((ref) => typeof ref !== "string" || !ref.trim()))
    return null;
  return supplied.map((ref: string) => ref.trim());
}

/** How long a text is in UTF-8 bytes, as the server measures a prompt for its hold: no token stands for less than one byte,
 *  so in any language or script a prompt is at most this many tokens. */
export function utf8Length(text: string): number {
  return new TextEncoder().encode(text).length;
}

/** How many images a call asks for: at least one, never more than the model allows. */
export function imageCount(m: GenModel, requested: unknown): number {
  return Math.max(1, Math.min(m.max_images ?? 1, Math.trunc(Number(requested ?? 1)) || 1));
}

/** The reference images a video call names, blank entries dropped. */
export function videoReferences(raw: unknown): string[] {
  return (Array.isArray(raw) ? raw : []).map(String).filter((s) => s.trim());
}

/** Words a model writes in a setting it does not mean to choose. */
const AS_USUAL: ReadonlySet<string> = new Set(["", "auto", "default", "standard"]);

/** What a call asks of a size, a quality or a length: the words, or undefined when it asks for nothing (left out, blank, or a word
 *  that only says "as usual"), so a model that fills in every setting does not lose a turn over one it did not mean. */
export function askedFor(raw: unknown): string | undefined {
  const text = raw == null ? "" : String(raw).trim();
  return AS_USUAL.has(text.toLowerCase()) ? undefined : text;
}

/** The seconds a video call makes, or `null` for a length the model does not make, which the tool refuses: the person would pay
 *  for another clip than the one asked for. Nothing asked (0 included) is 8. From reference pictures a clip is always 8 seconds. */
export function videoSeconds(
  m: GenModel,
  requested: unknown,
  withReferences: boolean,
): number | null {
  const asked = Number(askedFor(requested) ?? 0);
  const seconds = asked === 0 ? 8 : asked;
  if (withReferences) return seconds === 8 ? 8 : null;
  return m.durations?.includes(seconds) ? seconds : null;
}

/** The resolution a call sends for a model, from what was asked: a string to send, `undefined` to send none (the model has no
 *  choice of size and the one asked for is the one it makes, or none was asked and the provider's own default applies), or `null`
 *  when the model does not make the size asked for, which the tool refuses. An image defaults to the model's first resolution
 *  (R11-1); a video sends none unless told, and the server prices that as the model's first. */
export function callResolution(
  m: GenModel,
  requested: unknown,
  defaultToFirst: boolean,
): string | undefined | null {
  const asked = askedFor(requested);
  if (asked === undefined) return defaultToFirst ? m.resolutions?.[0] : undefined;
  if (m.resolutions?.includes(asked)) return asked;
  return asked.toLowerCase() === m.fixed_resolution?.toLowerCase() ? undefined : null;
}

/** The quality a call sends for a model, from what was asked: a string to send, `undefined` to send none (none was asked and the
 *  model has no default of its own, so the vendor's applies), or `null` when the model does not offer the quality asked for, or no
 *  choice of quality at all, which the tool refuses. A model with a default quality is always sent one. */
export function callQuality(m: GenModel, requested: unknown): string | undefined | null {
  const asked = askedFor(requested);
  if (asked === undefined) return m.default_quality;
  return m.qualities?.includes(asked) ? asked : null;
}

/** The line that tells a model without a field for it what to leave out: "Do not include: text, watermark." One full stop at the
 *  end, unless the words end a sentence of their own. "" when there is nothing to leave out. */
export function leaveOutLine(raw: unknown): string {
  const words = String(raw ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[\s.]+$/, "");
  return words && `Do not include: ${words}${/\p{Sentence_Terminal}$/u.test(words) ? "" : "."}`;
}

/** The width-to-height ratio of an aspect ratio written "W:H" ("16:9", "2.4:1"), or null for anything else. */
function ratioOf(label: string): number | null {
  const parts = /^(\d+(?:\.\d+)?):(\d+(?:\.\d+)?)$/.exec(label.trim());
  if (!parts) return null;
  const ratio = Number(parts[1]) / Number(parts[2]);
  return Number.isFinite(ratio) && ratio > 0 ? ratio : null;
}

/** -1 for a tall shape, 1 for a wide one, 0 for a square. */
function orientationOf(ratio: number): number {
  const log = Math.log(ratio);
  return Math.abs(log) < 1e-9 ? 0 : Math.sign(log);
}

const TIE = 1e-9;

/** The aspect ratio a generation call sends: what was asked (a blank one asks nothing), else the one of the model's nearest the
 *  open project's shape, so what is made fills the project. "Nearest" compares ratios on a log scale, so twice as wide and twice as tall are equally far.
 *  On a tie the one of the project's orientation wins (a 4:3 project gets 16:9 over 1:1); a square project on a model without
 *  1:1, and a call with no project open, get vertical (9:16). */
export function callAspect(m: GenModel, requested: unknown, canvas?: CanvasShape | null): string {
  const asked = String(requested ?? "").trim();
  if (asked) return asked;
  const vertical = m.aspect_ratios.includes("9:16") ? "9:16" : (m.aspect_ratios[0] ?? "9:16");
  const project =
    canvas && canvas.width > 0 && canvas.height > 0 ? canvas.width / canvas.height : null;
  if (project === null || !Number.isFinite(project)) return vertical;
  let nearest: string[] = [];
  let best = Infinity;
  for (const label of m.aspect_ratios) {
    const ratio = ratioOf(label);
    if (ratio === null) continue;
    const distance = Math.abs(Math.log(project) - Math.log(ratio));
    if (distance < best - TIE) {
      nearest = [label];
      best = distance;
    } else if (distance <= best + TIE) nearest.push(label);
  }
  if (nearest.length <= 1) return nearest[0] ?? vertical;
  const sameWay = nearest.find(
    (label) => orientationOf(ratioOf(label) as number) === orientationOf(project),
  );
  return sameWay ?? (nearest.includes(vertical) ? vertical : nearest[0]);
}

/** Known shapes a project's aspect ratio is named by, within about 1%. */
const PROJECT_SHAPES = ["16:9", "9:16", "1:1", "4:3", "3:4", "4:5", "2.4:1", "9:14", "21:9"];

/** How list_models names the open project's shape: a known aspect ratio within about 1%, else its width-to-height ratio
 *  ("1.85:1"). */
export function projectAspectLabel(canvas: CanvasShape): string | null {
  if (!(canvas.width > 0 && canvas.height > 0)) return null;
  const ratio = canvas.width / canvas.height;
  if (!Number.isFinite(ratio)) return null;
  const known = PROJECT_SHAPES.find(
    (label) => Math.abs(Math.log(ratio) - Math.log(ratioOf(label) as number)) < 0.01,
  );
  return known ?? `${ratio.toFixed(2)}:1`;
}

/** Whether a video call asks for sound: yes, unless it says no. Sound is a dearer rate, so the price follows it. */
export function videoAudio(requested: unknown): boolean {
  return requested !== false;
}

/** Why a model refuses a video call's sound, or null: a silent clip from a model that always makes its sound. */
export function videoRefusal(m: GenModel, generateAudio: unknown): string | null {
  if (m.can_be_silent === false && !videoAudio(generateAudio))
    return `${m.id} always makes its audio: leave generate_audio on, or choose a Veo model`;
  return null;
}

export const DEFAULT_TTS_BACKEND = AUDIO_BY_ID[DEFAULTS.tts]?.backend_id ?? "gemini-3.8-flash-tts";

/** The backend a voiceover call uses for the model it names (the default when it names none; the 3.8 voice that replaces it when
 *  it names a retired one), or null for anything else. */
export function resolveTtsBackend(model: unknown): string | null {
  if (!model) return DEFAULT_TTS_BACKEND;
  const name = String(model).trim();
  const am = AUDIO_BY_ID[name] ?? AUDIO_BY_ID[RETIRED_TTS_MODELS[canonicalModelName(name)] ?? ""];
  return am && am.category === "tts" ? am.backend_id : null;
}

/** The music model a call uses for the model it names (the default when it names none), or null for anything else. */
export function resolveMusicModel(model: unknown): AudioModel | null {
  if (!model) return AUDIO_BY_ID[DEFAULTS.music];
  const am = AUDIO_BY_ID[String(model).trim()];
  return am && am.category === "music" ? am : null;
}

/** What a voiceover call sends besides its voice and language: the words to speak as `text`, and the delivery note on its own as
 *  `style`. The 3.8 voices read a note only there; written in front of the text they would speak it. A blank note is no note, so
 *  the call then carries no `style` at all. */
export function voiceoverScript(text: unknown, style: unknown): { text: string; style?: string } {
  const note = String(style ?? "").trim();
  return { text: String(text ?? "").trim(), ...(note ? { style: note } : {}) };
}
