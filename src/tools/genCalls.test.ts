// What the person says yes to is what runs. A generation call is worked out before the question (settledCall), shown, and sent as
// its result: so whatever was asked, and whatever became of the project's shape before the answer, the call that is sent is the
// call that was shown. Walked over every model there is, with the settings it has and a few it has not.
import fc from "fast-check";
import { describe, expect, it } from "vitest";

import { forThePerson } from "../lib/forThePerson";
import {
  callArguments,
  GENERATION_TOOLS,
  imageCall,
  musicCall,
  refusedCall,
  settledCall,
  videoCall,
  voiceCall,
} from "./genCalls";
import {
  type CanvasShape,
  type GenModel,
  IMAGE_MODELS,
  MUSIC_MODELS,
  RETIRED_IMAGE_MODELS,
  RETIRED_TTS_MODELS,
  TTS_MODELS,
  TTS_VOICES,
  VIDEO_MODELS,
} from "./genModels";

type Asked = Record<string, unknown>;

const VERTICAL = { width: 1080, height: 1920 };
const WIDE = { width: 1920, height: 1080 };

const shape = fc.constantFrom<CanvasShape | null>(
  VERTICAL,
  WIDE,
  { width: 1080, height: 1080 },
  { width: 1080, height: 1350 },
  { width: 2560, height: 1080 },
  null, // no project's shape is known
);

/** Left out, left empty, or one of these. */
const setting = (...values: unknown[]) => fc.constantFrom<unknown>(undefined, null, "", ...values);

const words = {
  prompt: fc.constantFrom("a red kite over the bay", "  a red kite \n"),
  negative_prompt: setting("text, watermark", "blur."),
  seed: setting(7, "7"),
};

const picture = (m: GenModel): fc.Arbitrary<Asked> =>
  fc.record({
    ...words,
    model: fc.constant(m.id),
    aspect_ratio: setting(...m.aspect_ratios, "5:7"),
    resolution: setting("auto", "1K", "9K", ...(m.resolutions ?? [])),
    quality: setting("default", "9", ...(m.qualities ?? [])),
    count: setting(1, 2, "3", 9),
    reference_images: setting([], ["a"], ["a", "b"]),
  });

const clip = (m: GenModel): fc.Arbitrary<Asked> =>
  fc.record({
    ...words,
    model: fc.constant(m.id),
    aspect_ratio: setting(...m.aspect_ratios, "5:7"),
    resolution: setting("auto", "9K", ...(m.resolutions ?? [])),
    duration: setting("8", 5, ...(m.durations ?? [])),
    generate_audio: setting(true, false),
    start_frame: setting("a"),
    end_frame: setting("b"),
    reference_images: setting([], ["a"]),
  });

const voice = (id: string): fc.Arbitrary<Asked> =>
  fc.record({
    model: fc.constant(id),
    text: fc.constantFrom("Hello there", "  Hello \n"),
    style: setting("warm"),
    voice: setting(...Object.keys(TTS_VOICES), "Nobody"),
  });

const music = (id: string): fc.Arbitrary<Asked> =>
  fc.record({
    model: fc.constant(id),
    prompt: setting("slow piano"),
    mood: setting("calm"),
    lyrics: setting("La la"),
    style_instructions: setting("airy"),
    instrumental: setting(true, false),
    seed: setting(7),
  });

const EVERY_MODEL: [string, string, fc.Arbitrary<Asked>][] = [
  ...IMAGE_MODELS.map((m) => [m.id, "generate_image", picture(m)] as never),
  ...VIDEO_MODELS.map((m) => [m.id, "generate_video", clip(m)] as never),
  ...TTS_MODELS.map((m) => [m.id, "generate_voiceover", voice(m.id)] as never),
  ...MUSIC_MODELS.map((m) => [m.id, "generate_music", music(m.id)] as never),
];

/** What the tool makes of a call at the moment it runs. */
function runs(tool: string, asked: Asked, at: CanvasShape | null) {
  const args = callArguments(tool, asked);
  if (!args) throw new Error(`${tool} does not take ${JSON.stringify(asked)}`);
  if (tool === "generate_image") return imageCall(args, at);
  if (tool === "generate_video") return videoCall(args, at);
  return tool === "generate_voiceover" ? voiceCall(args) : musicCall(args);
}

describe("the call that was shown is the call that runs", () => {
  it.each(EVERY_MODEL)("%s", (id, tool, asks) => {
    let shown = 0;
    fc.assert(
      fc.property(asks, shape, shape, (asked, atTheQuestion, atTheAnswer) => {
        const settled = settledCall(tool, asked, atTheQuestion);
        if (!settled) return;
        shown += 1;
        expect(settled.model).toBe(id);
        expect(runs(tool, settled, atTheAnswer)).toEqual(runs(tool, asked, atTheQuestion));
        expect(settledCall(tool, settled, atTheAnswer)).toEqual(settled);
      }),
      { numRuns: 300 },
    );
    expect(shown).toBeGreaterThan(20); // it was not all refusals
  });

  it("and it is worked out for the four tools that cost money, no other", () => {
    expect([...GENERATION_TOOLS].sort()).toEqual([
      "generate_image",
      "generate_music",
      "generate_video",
      "generate_voiceover",
    ]);
    expect(settledCall("add_clips", { prompt: "a kite" }, VERTICAL)).toBeNull();
  });
});

describe("a call that leaves its settings open is shown with the ones it will be made with", () => {
  it.each(IMAGE_MODELS)("$id", (m) => {
    const settled = settledCall("generate_image", { model: m.id, prompt: "a kite" }, WIDE)!;
    expect(settled).toMatchObject({ count: 1, aspect_ratio: "16:9" });
    // A setting the model has no choice of is not shown as one, nor is a quality the model picks for itself.
    if (m.resolutions) expect(m.resolutions).toContain(settled.resolution);
    else expect(settled).not.toHaveProperty("resolution");
    if (m.default_quality) expect(settled.quality).toBe(m.default_quality);
    else expect(settled).not.toHaveProperty("quality");
  });

  it.each(VIDEO_MODELS)("$id", (m) => {
    const settled = settledCall("generate_video", { model: m.id, prompt: "a kite" }, VERTICAL)!;
    expect(settled).toMatchObject({ aspect_ratio: "9:16", duration: 8, generate_audio: true });
  });

  it("names the model that replaced a retired one, not the name that was asked for", () => {
    for (const [gone, by] of Object.entries(RETIRED_IMAGE_MODELS))
      expect(
        settledCall("generate_image", { model: gone, prompt: "a kite" }, WIDE),
        gone,
      ).toMatchObject({ model: by });
    for (const [gone, by] of Object.entries(RETIRED_TTS_MODELS))
      expect(
        settledCall("generate_voiceover", { model: gone, text: "Hello" }, WIDE),
        gone,
      ).toMatchObject({ model: by });
  });
});

describe("a call that will not be sent has no settings to show", () => {
  it.each<[string, string, Asked]>([
    ["no words for a picture", "generate_image", { prompt: "  " }],
    ["no words for a clip", "generate_video", {}],
    ["nothing to say", "generate_voiceover", { text: " " }],
    ["music with nothing said of it", "generate_music", { instrumental: true }],
    ["a size no model has", "generate_image", { prompt: "a kite", resolution: "9K" }],
    ["a model there is not", "generate_video", { prompt: "a kite", model: "sora-2" }],
    ["an argument the tool does not have", "generate_image", { prompt: "a kite", colour: "red" }],
  ])("%s", (_why, tool, asked) => {
    expect(settledCall(tool, asked, VERTICAL)).toBeNull();
  });
});

// An Allow charges for the call, so nothing asked of it may be left out after it: a model that cannot give what was asked
// refuses the call, before the person is asked (agent/loop.ts).
describe("a seed or vocals a model cannot give are refused, never left out", () => {
  const refusal = (tool: string, asked: Asked): string => {
    const call = runs(tool, asked, WIDE);
    const error = "error" in call ? call.error : "";
    expect(refusedCall(tool, asked, WIDE) ?? "", "what the question is skipped for").toBe(error);
    if (error) expect(settledCall(tool, asked, WIDE)).toBeNull();
    return error;
  };

  it.each<[string, GenModel]>(
    [...IMAGE_MODELS, ...VIDEO_MODELS].map((m): [string, GenModel] => [m.id, m]),
  )("%s takes a seed, or refuses it and names the models that do", (_id, m) => {
    const tool = m.kind === "image" ? "generate_image" : "generate_video";
    const error = refusal(tool, { model: m.id, prompt: "a kite", seed: 7 });
    expect(error === "").toBe(m.supports_seed);
    if (!error) return;
    const seeded = (m.kind === "image" ? IMAGE_MODELS : VIDEO_MODELS).filter(
      (o) => o.supports_seed,
    );
    expect(error.split("takes one: ")[1]?.split(", ").sort()).toEqual(
      seeded.map((o) => o.id).sort(),
    );
  });

  it("a seed with no model is refused on a default that takes none, and runs where it is taken", () => {
    expect(refusal("generate_image", { prompt: "a blue square", seed: 42 })).toMatch(
      /takes no seed: .*nano-banana/,
    );
    expect(refusal("generate_video", { prompt: "a kite", seed: 42 })).toBe("");
    for (const seed of ["", "auto", null])
      expect(refusal("generate_image", { prompt: "a kite", seed }), String(seed)).toBe("");
  });

  it("offers no model that would refuse something else the call asks", () => {
    const error = refusal("generate_image", { prompt: "a kite", quality: "high", seed: 7 });
    expect(error).toContain("takes no seed: leave seed out");
    expect(error).not.toContain("takes one:");
  });

  it.each(MUSIC_MODELS)("$id takes a seed and vocals, or refuses them", (m) => {
    const seed = refusal("generate_music", { model: m.id, prompt: "slow piano", seed: 7 });
    expect(seed === "").toBe(Boolean(m.supports_seed));
    if (seed) expect(seed).toContain("takes no seed: use a model that takes one (lyria)");
    const sung = refusal("generate_music", { model: m.id, prompt: "a song", instrumental: false });
    expect(sung === "").toBe(Boolean(m.supports_lyrics));
    if (sung) expect(sung).toContain("takes no vocals: use a model that takes them (lyria-3-clip,");
  });

  it("says to leave the seed out when no music model takes it with the rest", () => {
    const lyrics = { prompt: "a song", lyrics: "La la", seed: 7 };
    expect(refusal("generate_music", lyrics)).toContain(
      "takes no lyrics, and no music model takes a seed with lyrics: leave seed out and use lyria-3-clip,",
    );
    expect(refusal("generate_music", { model: "lyria-3-clip", ...lyrics })).toBe(
      "lyria-3-clip takes no seed, and no music model takes a seed with lyrics: leave seed out",
    );
  });
});

// A refusal tells the model what to change; the card of the failed tool tells the person what is wrong and none of that
// (lib/forThePerson.ts). Every model is asked for what it does not do, so each refusal is read here with its real values;
// components/toolCardWords.test.tsx holds the same of every string the source has.
describe("the card of a refused call says what is wrong, and nothing the model is told to do about it", () => {
  const MANY = Array.from({ length: 20 }, (_, i) => `picture-${i}`);
  const ASKED: Record<string, Asked[]> = {
    generate_image: [
      { prompt: "a kite", reference_images: MANY },
      { prompt: "a kite", quality: "9" },
      { prompt: "a kite", resolution: "9K" },
      { prompt: "a kite", aspect_ratio: "5:7" },
      { prompt: "a kite", reference_images: ["a"], count: 3 },
      { prompt: "a kite", reference_images: ["a"], resolution: "1K" },
      { prompt: "a kite", reference_images: ["a"], aspect_ratio: "16:9" },
      { prompt: "a kite", seed: 7 },
      { prompt: "a kite", seed: 7, quality: "high" },
    ],
    generate_video: [
      { prompt: "a kite", reference_images: MANY },
      { prompt: "a kite", resolution: "9K" },
      { prompt: "a kite", aspect_ratio: "5:7" },
      { prompt: "a kite", duration: 5 },
      { prompt: "a kite", reference_images: ["a"], duration: 5 },
      { prompt: "a kite", reference_images: ["a"], start_frame: "a" },
      { prompt: "a kite", generate_audio: false },
    ],
    generate_voiceover: [{ text: "Hello", voice: "Nobody" }],
    generate_music: [
      { prompt: "slow piano", lyrics: "La la" },
      { prompt: "slow piano", style_instructions: "airy" },
      { prompt: "slow piano", lyrics: "La la", style_instructions: "airy" },
      { prompt: "slow piano", seed: 7 },
      { prompt: "slow piano", instrumental: false },
      { prompt: "slow piano", lyrics: "La la", seed: 7 },
    ],
  };
  const ORDER = /\b(?:leave|use|choose|call|put|don't) /i;

  it("for every model and everything it refuses", () => {
    const orders: string[] = [];
    for (const [id, tool] of EVERY_MODEL)
      for (const asked of ASKED[tool]) {
        const call = runs(tool, { model: id, ...asked }, WIDE);
        if (!("error" in call)) continue;
        const shown = forThePerson(`${tool}: ${call.error}`, tool);
        expect(shown, call.error).not.toBeNull();
        expect(shown, call.error).not.toMatch(ORDER);
        // Which model it is about stays: the person may never have chosen one.
        if (call.error.startsWith(id)) expect(shown?.toLowerCase(), call.error).toContain(id);
        if (ORDER.test(call.error)) orders.push(call.error);
      }
    expect(orders.length).toBeGreaterThan(20); // refusals that do tell the model something
  });
});
