import { describe, expect, it } from "vitest";

import {
  AUDIO_BY_ID,
  AUDIO_MODELS,
  audioModelsInfo,
  DEFAULT_VOICE,
  DEFAULTS,
  GEN_BY_ID,
  IMAGE_IDS,
  IMAGE_MODELS,
  modelInfo,
  MUSIC_IDS,
  MUSIC_MODELS,
  TTS_IDS,
  TTS_LANGUAGES,
  TTS_MODELS,
  TTS_VOICES,
  VIDEO_IDS,
  VIDEO_MODELS,
  type GenModel,
} from "./genModels";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

// ── catalog wiring ──────────────────────────────────────────────────────────
describe("catalog constants", () => {
  it("GEN_BY_ID indexes every image + video model by id (same object refs)", () => {
    for (const m of [...IMAGE_MODELS, ...VIDEO_MODELS]) expect(GEN_BY_ID[m.id]).toBe(m);
    expect(Object.keys(GEN_BY_ID)).toHaveLength(IMAGE_MODELS.length + VIDEO_MODELS.length);
  });

  it("IMAGE_IDS / VIDEO_IDS mirror the catalog order", () => {
    expect(IMAGE_IDS).toEqual(IMAGE_MODELS.map((m) => m.id));
    expect(VIDEO_IDS).toEqual(VIDEO_MODELS.map((m) => m.id));
    expect(IMAGE_IDS).toContain("nano-banana");
    expect(VIDEO_IDS).toContain("veo-3.1");
  });

  it("every image model is kind=image and every video model is kind=video", () => {
    expect(IMAGE_MODELS.every((m) => m.kind === "image")).toBe(true);
    expect(VIDEO_MODELS.every((m) => m.kind === "video")).toBe(true);
  });

  it("AUDIO_BY_ID + TTS/MUSIC id lists mirror the audio catalogs", () => {
    for (const m of AUDIO_MODELS) expect(AUDIO_BY_ID[m.id]).toBe(m);
    expect(AUDIO_MODELS).toHaveLength(TTS_MODELS.length + MUSIC_MODELS.length);
    expect(TTS_IDS).toEqual(TTS_MODELS.map((m) => m.id));
    expect(MUSIC_IDS).toEqual(MUSIC_MODELS.map((m) => m.id));
  });

  it("DEFAULTS point at real catalog entries of the right kind/category", () => {
    expect(GEN_BY_ID[DEFAULTS.image]?.kind).toBe("image");
    expect(GEN_BY_ID[DEFAULTS.video]?.kind).toBe("video");
    expect(AUDIO_BY_ID[DEFAULTS.tts]?.category).toBe("tts");
    expect(AUDIO_BY_ID[DEFAULTS.music]?.category).toBe("music");
  });
});

// ── modelInfo ───────────────────────────────────────────────────────────────
describe("modelInfo", () => {
  it("emits an image payload with no resolutions/qualities/durations for a bare model", () => {
    const info = modelInfo(GEN_BY_ID["nano-banana"]);
    expect(info).toMatchObject({
      id: "nano-banana",
      kind: "image",
      label: "Nano Banana",
      aspect_ratios: ["9:16", "16:9", "1:1"],
      max_images: 4,
      supports_reference_images: true,
    });
    expect(info.durations).toBeUndefined();
    expect(info.resolutions).toBeUndefined();
    expect(info.qualities).toBeUndefined();
    expect(info.supports_start_frame).toBeUndefined();
  });

  it("includes resolutions when the image model declares them", () => {
    const info = modelInfo(GEN_BY_ID["nano-banana-pro"]);
    expect(info.resolutions).toEqual(["1K", "2K", "4K"]);
    expect(info.qualities).toBeUndefined();
  });

  it("includes qualities (and no resolutions) for gpt-image-1.5", () => {
    const info = modelInfo(GEN_BY_ID["gpt-image-1.5"]);
    expect(info.qualities).toEqual(["low", "medium", "high"]);
    expect(info.resolutions).toBeUndefined();
  });

  it("includes both resolutions and qualities for gpt-image-2", () => {
    const info = modelInfo(GEN_BY_ID["gpt-image-2"]);
    expect(info.resolutions).toEqual(["1K", "2K", "4K"]);
    expect(info.qualities).toEqual(["low", "medium", "high"]);
  });

  it("emits a video payload with durations/resolutions + frame-support flags", () => {
    const info = modelInfo(GEN_BY_ID["veo-3.1"]);
    expect(info).toMatchObject({
      id: "veo-3.1",
      kind: "video",
      durations: [4, 6, 8],
      resolutions: ["720p", "1080p"],
      supports_start_frame: true,
      supports_end_frame: true,
      supports_reference_images: true,
    });
    expect(info.max_images).toBeUndefined();
    expect(info.qualities).toBeUndefined();
  });

  it("tells the agent which video model can make a silent clip and how many references it takes", () => {
    expect(modelInfo(GEN_BY_ID["gemini-omni-1.2-flash"])).toMatchObject({
      can_be_silent: false,
      supports_reference_images: true,
      max_reference_images: 10,
      resolutions: ["720p", "360p", "1080p", "4k"],
    });
    for (const id of ["veo-3.1", "veo-3.1-fast"])
      expect(modelInfo(GEN_BY_ID[id]), id).toMatchObject({
        can_be_silent: true,
        max_reference_images: 3,
        reference_images_of: "one person, character or product",
        reference_seconds: 8,
      });
    const lite = modelInfo(GEN_BY_ID["veo-3.1-lite"]);
    expect(lite).toMatchObject({
      can_be_silent: true,
      supports_reference_images: false,
    });
    expect(lite).not.toHaveProperty("max_reference_images");
    expect(lite).not.toHaveProperty("reference_seconds");
    for (const m of VIDEO_MODELS) expect(modelInfo(m), m.id).not.toHaveProperty("audio_always");
  });

  it("names the default quality a GPT Image 2.6 call is sent with when it asks for none", () => {
    for (const id of ["gpt-image-2.6-sunburst", "gpt-image-2.6-flare"])
      expect(modelInfo(GEN_BY_ID[id]), id).toMatchObject({
        qualities: ["low", "medium", "high", "xhigh", "max"],
        default_quality: "high",
        default_resolution: "1K",
      });
    expect(modelInfo(GEN_BY_ID["gpt-image-2"])).not.toHaveProperty("default_quality");
  });

  // A seed the vendor takes and ignores looks obeyed: the next picture is another one, at the full price. GPT Image and MAI take
  // none, and neither does Lyria 3.
  it("says a seed works only where the vendor takes one", () => {
    const seeded = [...IMAGE_MODELS, ...VIDEO_MODELS].filter((m) => modelInfo(m).supports_seed);
    expect(seeded.map((m) => m.id)).toEqual(
      [...IMAGE_MODELS, ...VIDEO_MODELS].filter((m) => m.provider === "gemini").map((m) => m.id),
    );
    const music = audioModelsInfo("music").filter((m) => m.supports_seed);
    expect(music.map((m) => m.id)).toEqual(["lyria"]);
  });

  // With reference pictures such a model has no size to choose, and the agent asks the person before it makes anything: a
  // listing that offered 2K for that case got the call refused after their yes (art-daddy/backlog#1213).
  it("lists the sizes per case for each model that picks them itself from reference pictures", () => {
    const own = IMAGE_MODELS.filter((m) => m.references_own_size);
    expect(own.map((m) => m.provider)).toEqual(["mai", "mai"]);
    for (const m of IMAGE_MODELS) {
      const cases = modelInfo(m).sizes_by_case as Record<string, unknown> | undefined;
      if (!m.references_own_size) {
        expect(cases, m.id).toBeUndefined();
        continue;
      }
      expect(cases?.from_text, m.id).toEqual(["1K", "2K"]);
      expect(cases?.with_reference_images, m.id).toMatch(
        /picks the size and shape itself and makes one picture, never 2K/,
      );
    }
  });

  it("names the default aspect ratio from the open project's shape, and vertical with none open", () => {
    const m = GEN_BY_ID[DEFAULTS.image];
    expect(modelInfo(m).default_aspect_ratio).toBe("9:16");
    expect(modelInfo(m, { width: 1920, height: 1080 }).default_aspect_ratio).toBe("16:9");
    expect(modelInfo(m, { width: 1080, height: 1080 }).default_aspect_ratio).toBe("1:1");
    expect(
      modelInfo(GEN_BY_ID[DEFAULTS.video], { width: 1080, height: 1080 }).default_aspect_ratio,
    ).toBe("9:16");
  });

  it("maps every catalog model without throwing", () => {
    for (const m of [...IMAGE_MODELS, ...VIDEO_MODELS]) {
      const info = modelInfo(m);
      expect(info.id).toBe(m.id);
      expect(info.kind).toBe(m.kind);
    }
  });
});

// list_models is what the agent picks by: every row, the least typical included, says the same facts in the same shape, and a
// default it names is one the model makes, whatever shape the open project has.
describe("list_models says the same facts about every model", () => {
  const SHAPES = [
    null,
    { width: 1920, height: 1080 },
    { width: 1080, height: 1920 },
    { width: 1080, height: 1080 },
    { width: 1440, height: 1080 },
    { width: 2560, height: 1080 },
    { width: 0, height: 1080 },
  ];
  it.each([...IMAGE_MODELS, ...VIDEO_MODELS].map((m) => [m.id, m] as const))("%s", (_id, m) => {
    for (const canvas of SHAPES) {
      const info = modelInfo(m, canvas);
      const on = `${m.id} on ${JSON.stringify(canvas)}`;
      expect(typeof info.supports_seed, on).toBe("boolean");
      // What to leave out can be said to every model, so no row makes the agent choose by it.
      expect(info, on).not.toHaveProperty("supports_negative_prompt");
      expect(m.aspect_ratios, on).toContain(info.default_aspect_ratio);
      if (info.default_quality !== undefined)
        expect(info.qualities, on).toContain(info.default_quality);
      if (info.default_resolution !== undefined)
        expect(info.resolutions, on).toContain(info.default_resolution);
      if (m.kind === "image") {
        expect(info.max_reference_images, on).toBeGreaterThan(0);
        continue;
      }
      expect(typeof info.can_be_silent, on).toBe("boolean");
      expect(typeof info.supports_reference_images, on).toBe("boolean");
      if (info.supports_reference_images) {
        expect(info.max_reference_images, on).toBeGreaterThan(0);
        expect(info.reference_seconds, on).toBe(8);
      } else expect(info, on).not.toHaveProperty("max_reference_images");
    }
  });

  it("marks exactly one default of each kind, the DEFAULTS entry", () => {
    const marked = (models: readonly GenModel[]) =>
      models.filter((m) => modelInfo(m).default === true).map((m) => m.id);
    expect(marked(IMAGE_MODELS)).toEqual([DEFAULTS.image]);
    expect(marked(VIDEO_MODELS)).toEqual([DEFAULTS.video]);
    const audio = audioModelsInfo();
    const markedAudio = (category: string) =>
      audio.filter((m) => m.default === true && m.category === category).map((m) => m.id);
    expect(markedAudio("tts")).toEqual([DEFAULTS.tts]);
    expect(markedAudio("music")).toEqual([DEFAULTS.music]);
  });
});

// ── audioModelsInfo ─────────────────────────────────────────────────────────
describe("audioModelsInfo", () => {
  it("returns every audio model with tts + music payloads when no category is given", () => {
    const all = audioModelsInfo();
    expect(all).toHaveLength(AUDIO_MODELS.length);

    const tts = all.filter((m) => m.category === "tts");
    const music = all.filter((m) => m.category === "music");
    expect(tts).toHaveLength(TTS_MODELS.length);
    expect(music).toHaveLength(MUSIC_MODELS.length);

    const t0 = tts[0] as Any;
    expect(t0.kind).toBe("audio");
    // Every voice with its vibe: the agent picks by vibe from list_models, not from a sample of three names.
    expect(t0.default_voice).toBe(DEFAULT_VOICE);
    expect(t0.voices).toEqual(TTS_VOICES);
    expect(t0).not.toHaveProperty("voicesSample");
    expect(t0).not.toHaveProperty("defaultVoice");
    expect(t0.language_detection).toBe("auto");
    expect(t0.languages).toEqual(TTS_LANGUAGES);
    expect(t0.supports_instrumental).toBeUndefined();
  });

  it("emits the instrumental/lyrics/style flags for music models", () => {
    const all = audioModelsInfo();
    const lyria = all.find((m) => m.id === "lyria") as Any;
    expect(lyria.supports_instrumental).toBe(true);
    expect(lyria.supports_lyrics).toBe(false);
    expect(lyria.supports_style_instructions).toBe(false);
    expect(lyria.languages).toBeUndefined();

    const lyria3 = all.find((m) => m.id === "lyria-3-clip") as Any;
    expect(lyria3.supports_instrumental).toBe(true);
    expect(lyria3.supports_lyrics).toBe(true);
    expect(lyria3.supports_style_instructions).toBe(true);
  });

  it("filters to tts-only when category=tts", () => {
    const tts = audioModelsInfo("tts");
    expect(tts).toHaveLength(TTS_MODELS.length);
    expect(tts.every((m) => m.category === "tts")).toBe(true);
  });

  it("filters to music-only when category=music", () => {
    const music = audioModelsInfo("music");
    expect(music).toHaveLength(MUSIC_MODELS.length);
    expect(music.every((m) => m.category === "music")).toBe(true);
  });

  it("returns nothing for a category with no models (skips every entry)", () => {
    expect(audioModelsInfo("sfx")).toEqual([]);
  });
});

// ── voice / language tables ─────────────────────────────────────────────────
describe("voice + language tables", () => {
  it("DEFAULT_VOICE is a real entry in TTS_VOICES", () => {
    expect(TTS_VOICES[DEFAULT_VOICE]).toBeDefined();
    expect(typeof TTS_VOICES[DEFAULT_VOICE]).toBe("string");
  });

  it("TTS_LANGUAGES holds unique ISO-ish codes including English", () => {
    expect(TTS_LANGUAGES).toContain("en");
    expect(new Set(TTS_LANGUAGES).size).toBe(TTS_LANGUAGES.length);
  });
});
