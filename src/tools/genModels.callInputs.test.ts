// The functions the generation tools AND the approval bar's price quote both derive a call's inputs from (genModels.ts).
// holdInputs.test.ts proves the tools and the quote agree; these pin each rule on its own, because a mistake in a shared
// function changes both sides at once and an agreement test cannot see it.
import fc from "fast-check";
import { describe, expect, it } from "vitest";

import {
  AUDIO_BY_ID,
  DEFAULT_TTS_BACKEND,
  DEFAULTS,
  GEN_BY_ID,
  IMAGE_MODELS,
  MUSIC_MODELS,
  RETIRED_IMAGE_MODELS,
  RETIRED_TTS_MODELS,
  TTS_MODELS,
  VIDEO_MODELS,
  askedFor,
  imageCount,
  leaveOutLine,
  resolveGenModel,
  resolveMusicModel,
  resolveTtsBackend,
  videoReferences,
  videoSeconds,
  voiceoverScript,
} from "./genModels";

// What a model can send: any JSON value.
const json = fc.oneof(
  fc.constant(undefined),
  fc.constant(null),
  fc.integer(),
  fc.double(),
  fc.string(),
  fc.boolean(),
  fc.array(fc.integer(), { maxLength: 3 }),
  fc.constant({}),
);

describe("imageCount", () => {
  it("is a whole number from one to what the model allows, whatever was asked", () => {
    fc.assert(
      fc.property(fc.constantFrom(...IMAGE_MODELS), json, (m, asked) => {
        const n = imageCount(m, asked);
        return Number.isInteger(n) && n >= 1 && n <= (m.max_images ?? 1);
      }),
    );
  });

  it("asks for one image when told nothing, and honours a count that fits", () => {
    const m = IMAGE_MODELS[0];
    expect(imageCount(m, undefined)).toBe(1);
    expect(imageCount(m, null)).toBe(1);
    expect(imageCount(m, 3)).toBe(3);
    expect(imageCount(m, "2")).toBe(2);
    expect(imageCount(m, 2.9)).toBe(2);
    expect(imageCount(m, "many")).toBe(1);
  });

  it("never gives less than one, or more than the model allows", () => {
    const m = IMAGE_MODELS[0];
    expect(m.max_images).toBeGreaterThan(1);
    for (const asked of [0, -1, -3, -1e9]) expect(imageCount(m, asked)).toBe(1);
    for (const asked of [m.max_images! + 1, 99, 1e9])
      expect(imageCount(m, asked)).toBe(m.max_images);
  });

  it("allows one image from a model that does not say how many it can make", () => {
    expect(imageCount({ ...IMAGE_MODELS[0], max_images: undefined }, 4)).toBe(1);
  });
});

describe("askedFor", () => {
  it("hears nothing in a blank, or in a word that only says as usual, however it is written", () => {
    for (const usual of [undefined, null, "", "   ", "auto", "Default", " standard ", "AUTO"])
      expect(askedFor(usual), JSON.stringify(usual)).toBeUndefined();
  });

  it("hears anything else as it was written, less the space around it", () => {
    fc.assert(
      fc.property(fc.string(), (said) => {
        const words = said.trim();
        fc.pre(!["", "auto", "default", "standard"].includes(words.toLowerCase()));
        expect(askedFor(` ${said} `)).toBe(words);
      }),
    );
    expect(askedFor(4)).toBe("4");
  });
});

describe("videoSeconds", () => {
  it("is a length the model makes, or null for one it does not, whatever was asked", () => {
    fc.assert(
      fc.property(fc.constantFrom(...VIDEO_MODELS), json, fc.boolean(), (m, asked, referenced) => {
        const seconds = videoSeconds(m, asked, referenced);
        return seconds === null || (referenced ? seconds === 8 : m.durations!.includes(seconds));
      }),
    );
  });

  it("is 8 when told nothing, 0 or as usual, with reference images or without", () => {
    for (const m of VIDEO_MODELS)
      for (const asked of [undefined, null, 0, "", "auto", "default", 8, "8"])
        for (const referenced of [false, true])
          expect(videoSeconds(m, asked, referenced), `${m.id} ${JSON.stringify(asked)}`).toBe(8);
  });

  it("is every length the model lists, and never another length in place of one it does not make", () => {
    for (const m of VIDEO_MODELS) {
      for (const s of m.durations!) expect(videoSeconds(m, s, false), `${m.id} ${s}`).toBe(s);
      for (const other of [-4, 1, 5, 5.7, 7.9, 12, 60, "soon", NaN])
        expect(videoSeconds(m, other, false), `${m.id} ${other}`).toBeNull();
    }
  });

  it("is refused at any length but 8 from reference images, which always make 8 seconds", () => {
    for (const m of VIDEO_MODELS)
      for (const asked of [4, 6, 10, "4"]) expect(videoSeconds(m, asked, true), m.id).toBeNull();
  });
});

describe("leaveOutLine", () => {
  it("is one sentence with one full stop, and nothing for a blank", () => {
    expect(leaveOutLine("text, watermark")).toBe("Do not include: text, watermark.");
    expect(leaveOutLine("  text,\n  watermark.  ")).toBe("Do not include: text, watermark.");
    expect(leaveOutLine("text...")).toBe("Do not include: text.");
    expect(leaveOutLine("any people!")).toBe("Do not include: any people!");
    for (const blank of [undefined, null, "", "  ", "\n", "."])
      expect(leaveOutLine(blank), JSON.stringify(blank)).toBe("");
  });

  it("keeps every word it was given, on one line", () => {
    fc.assert(
      fc.property(
        fc.array(fc.stringMatching(/^[a-z,]{1,8}$/), { minLength: 1, maxLength: 6 }),
        (w) => {
          expect(leaveOutLine(w.join("  \n "))).toBe(`Do not include: ${w.join(" ")}.`);
        },
      ),
    );
  });
});

describe("videoReferences", () => {
  it("is the named references with the blank ones dropped, in order", () => {
    expect(videoReferences(["a.png", "", "  ", "b.png"])).toEqual(["a.png", "b.png"]);
    expect(videoReferences([])).toEqual([]);
  });

  it("is empty when what was sent is not a list", () => {
    for (const raw of [undefined, null, "a.png", 7, {}])
      expect(videoReferences(raw), String(raw)).toEqual([]);
  });
});

describe("resolveGenModel", () => {
  it("finds a model of the kind asked for, ignoring surrounding space", () => {
    for (const m of IMAGE_MODELS)
      expect(resolveGenModel(`  ${m.id} `, "image", DEFAULTS.image)).toBe(m);
    for (const m of VIDEO_MODELS) expect(resolveGenModel(m.id, "video", DEFAULTS.video)).toBe(m);
  });

  it("falls back to the default only for an empty id; an id of only spaces names nothing", () => {
    expect(resolveGenModel("", "image", DEFAULTS.image)).toBe(GEN_BY_ID[DEFAULTS.image]);
    expect(resolveGenModel("", "video", DEFAULTS.video)).toBe(GEN_BY_ID[DEFAULTS.video]);
    expect(resolveGenModel("  ", "video", DEFAULTS.video)).toBeNull();
  });

  it("refuses a model of the other kind and one that does not exist", () => {
    expect(resolveGenModel(VIDEO_MODELS[0].id, "image", DEFAULTS.image)).toBeNull();
    expect(resolveGenModel(IMAGE_MODELS[0].id, "video", DEFAULTS.video)).toBeNull();
    expect(resolveGenModel("no-such-model", "image", DEFAULTS.image)).toBeNull();
  });

  // MAI Image 2.5 was retired by Microsoft on 24 Nov 2026 and is no longer offered. An agent, an outside agent, a project's
  // notes or an old eval case can still name it, by its id, its vendor id or its label: the call runs as MAI Image 2.7.
  const replacement = GEN_BY_ID["mai-image-2.7"];

  it("finds the replacement of a retired image model, however its name is written", () => {
    expect(replacement?.backend_id).toBe("MAI-Image-2.7");
    for (const name of [
      "mai-image-2.5",
      " MAI-Image-2.5 ",
      "MAI Image 2.5",
      "mai_image_2.5",
      "MAI--Image__2.5",
      "\uFF2D\uFF21\uFF29\uFF0D\uFF29\uFF4D\uFF41\uFF47\uFF45\uFF0D\uFF12\uFF0E\uFF15", // full-width
    ])
      expect(resolveGenModel(name, "image", DEFAULTS.image), JSON.stringify(name)).toBe(
        replacement,
      );
  });

  it("finds it for any letter case and any run of spaces, underscores or dashes between the words", () => {
    const separator = fc
      .array(fc.constantFrom(" ", "_", "-", "\t"), { minLength: 1, maxLength: 3 })
      .map((s) => s.join(""));
    const word = (w: string) =>
      fc
        .array(fc.boolean(), { minLength: w.length, maxLength: w.length })
        .map((upper) => [...w].map((c, i) => (upper[i] ? c.toUpperCase() : c)).join(""));
    fc.assert(
      fc.property(word("mai"), separator, word("image"), separator, (a, s1, b, s2) => {
        return resolveGenModel(`${a}${s1}${b}${s2}2.5`, "image", DEFAULTS.image) === replacement;
      }),
    );
  });

  it("maps only a retired model's own name, to an offered image model, and never for a video", () => {
    expect(resolveGenModel("mai-image-2.5", "video", DEFAULTS.video)).toBeNull();
    for (const near of ["mai-image-2.6", "mai-image-2.5-flash", "mai-image-25", "mai-image", "2.5"])
      expect(resolveGenModel(near, "image", DEFAULTS.image), near).toBeNull();
    for (const [gone, by] of Object.entries(RETIRED_IMAGE_MODELS)) {
      expect(GEN_BY_ID[gone], `${gone} is retired, so it is not offered`).toBeUndefined();
      expect(GEN_BY_ID[by]?.kind, `${gone} is made by an offered image model`).toBe("image");
    }
  });
});

describe("resolveTtsBackend", () => {
  it("is the default voice backend when no model is named", () => {
    expect(DEFAULT_TTS_BACKEND).toBe(AUDIO_BY_ID[DEFAULTS.tts].backend_id);
    for (const none of [undefined, null, "", 0])
      expect(resolveTtsBackend(none)).toBe(DEFAULT_TTS_BACKEND);
  });

  it("is the backend of the voice model named, and nothing for any other model", () => {
    for (const m of TTS_MODELS) expect(resolveTtsBackend(` ${m.id} `)).toBe(m.backend_id);
    for (const other of [...IMAGE_MODELS, ...VIDEO_MODELS, ...MUSIC_MODELS])
      expect(resolveTtsBackend(other.id), other.id).toBeNull();
    expect(resolveTtsBackend("no-such-model")).toBeNull();
  });

  // The voices Google shuts down on 18 Dec 2026 can still be named, by the app's old id, Google's id or the label, written any way
  // the server would also read them; each runs its replacement (the mapping itself is held to the owner's choice in
  // genModels.offer.conformance.test.ts).
  it("finds the replacement of a retired voice, however its name is written", () => {
    for (const [name, by] of [
      ["gemini-tts-pro-2.5", "gemini-3.8-flash-tts"],
      [" GEMINI_TTS_PRO_2.5 ", "gemini-3.8-flash-tts"],
      ["Gemini 2.5 Pro TTS", "gemini-3.8-flash-tts"],
      ["gemini-2.5-pro-preview-tts", "gemini-3.8-flash-tts"],
      ["Gemini Flash TTS", "gemini-3.8-flash-tts"],
      ["GEMINI-3.1-FLASH-TTS-PREVIEW", "gemini-3.8-flash-tts"],
      ["gemini tts flash 2.5", "gemini-3.8-flash-lite-tts"],
      [
        "\uFF47\uFF45\uFF4D\uFF49\uFF4E\uFF49\uFF0D\uFF54\uFF54\uFF53\uFF0D\uFF46\uFF4C\uFF41\uFF53\uFF48",
        "gemini-3.8-flash-tts",
      ], // full-width
    ])
      expect(resolveTtsBackend(name), JSON.stringify(name)).toBe(by);
  });

  it("finds it for any letter case and any run of spaces, underscores or dashes between the words", () => {
    const separator = fc
      .array(fc.constantFrom(" ", "_", "-", "\t"), { minLength: 1, maxLength: 3 })
      .map((s) => s.join(""));
    fc.assert(
      fc.property(
        fc.constantFrom(...Object.keys(RETIRED_TTS_MODELS)),
        fc.infiniteStream(fc.boolean()),
        fc.infiniteStream(separator),
        (name, upper, gaps) => {
          const written = name
            .split("-")
            .map((word) =>
              [...word].map((c) => (upper.next().value ? c.toUpperCase() : c)).join(""),
            )
            .reduce((acc, word) => `${acc}${gaps.next().value}${word}`);
          return resolveTtsBackend(written) === RETIRED_TTS_MODELS[name];
        },
      ),
    );
  });

  it("maps only a retired voice's own name, always to a voice on offer, never one on offer to another", () => {
    for (const near of [
      "gemini-tts-flash-2",
      "gemini-tts-flash-3.8",
      "gemini-tts",
      "gemini-tts-pro",
      "gemini-tts-pro-2.6",
      "gemini-3.1-flash-tts",
      "gemini-3.9-flash-tts",
      "gemini-2.5-flash",
      "Gemini 3.8 Flash TTS",
    ])
      expect(resolveTtsBackend(near), near).toBeNull();
    const onOffer = TTS_MODELS.map((m) => m.id);
    for (const [gone, by] of Object.entries(RETIRED_TTS_MODELS)) {
      expect(onOffer, `${gone} is retired, so it is not offered`).not.toContain(gone);
      expect(AUDIO_BY_ID[by]?.category, `${gone} is spoken by a voice on offer`).toBe("tts");
    }
    for (const m of TTS_MODELS) expect(resolveTtsBackend(m.id), m.id).toBe(m.backend_id);
  });
});

describe("resolveMusicModel", () => {
  it("is the default music model when none is named", () => {
    for (const none of [undefined, null, "", 0])
      expect(resolveMusicModel(none)).toBe(AUDIO_BY_ID[DEFAULTS.music]);
  });

  it("is the music model named, and nothing for any other model", () => {
    for (const m of MUSIC_MODELS) expect(resolveMusicModel(` ${m.id} `)).toBe(m);
    for (const other of [...IMAGE_MODELS, ...VIDEO_MODELS, ...TTS_MODELS])
      expect(resolveMusicModel(other.id), other.id).toBeNull();
    expect(resolveMusicModel("no-such-model")).toBeNull();
  });
});

describe("voiceoverScript", () => {
  // Whitespace JavaScript trims, in any mix: a note made only of it says nothing.
  const blank = fc
    .array(fc.constantFrom(" ", "\t", "\n", "\r", "\u00a0", "\u2003", "\u3000", "\ufeff"), {
      maxLength: 6,
    })
    .map((s) => s.join(""));

  it("sends the words as they were asked, and never the note in front of them", () => {
    fc.assert(
      fc.property(fc.string(), fc.oneof(fc.string(), blank, json), (words, note) => {
        expect(voiceoverScript(words, note).text).toBe(words.trim());
      }),
    );
    expect(voiceoverScript("  hi there ", "calm and reassuring")).toEqual({
      text: "hi there",
      style: "calm and reassuring",
    });
    expect(voiceoverScript("hi", "calm:")).toEqual({ text: "hi", style: "calm:" });
  });

  it("sends a note that says something apart, as it was written less the space around it", () => {
    fc.assert(
      fc.property(blank, fc.string({ minLength: 1 }), blank, (before, note, after) => {
        fc.pre(note.trim() !== "");
        expect(voiceoverScript("hi", `${before}${note}${after}`).style).toBe(note.trim());
      }),
    );
  });

  it("sends no style at all for a note that is missing or blank", () => {
    fc.assert(
      fc.property(fc.oneof(blank, fc.constant(undefined), fc.constant(null)), (note) => {
        expect(Object.keys(voiceoverScript("hi", note))).toEqual(["text"]);
      }),
    );
  });
});
