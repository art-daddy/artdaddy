// "Approve `get_page_image`?" is our vocabulary, not the user's. These walk the REAL approval
// sets rather than a hand-written list, so a new paid tool shipped without plain-English copy
// fails here instead of reaching a tester as a raw identifier.
import { describe, expect, it } from "vitest";

import { EXTERNAL_FETCH_TOOLS, PAID_TOOLS, needsApproval } from "../agent/loop";
import { settledCall } from "../tools/genCalls";
import { IMAGE_MODELS, VIDEO_MODELS } from "../tools/genModels";
import { approvalReason, describeApproval, priceLine, settingsLines } from "./approvalCopy";

describe("every gated tool has copy a non-engineer can read", () => {
  for (const name of [...PAID_TOOLS, ...EXTERNAL_FETCH_TOOLS]) {
    it(`${name} reads as an action, not an identifier`, () => {
      const copy = describeApproval(name);
      expect(copy).not.toBeNull();
      expect(copy!.action).not.toBe(name); // the fallback -> nobody wrote copy for it
      expect(copy!.action).not.toMatch(/_/); // still a snake_case tool name
      expect(copy!.because).toBeTruthy();
    });
  }

  it("covers the destructive call too, which is classified by an argument", () => {
    const copy = describeApproval("library_op", { action: "delete", media_ref: "clip.mp4" });
    expect(copy?.reason).toBe("destructive");
    expect(copy?.action).not.toBe("library_op");
    expect(copy?.approveLabel).toBe("Delete");
  });
});

describe("it never invents a reason", () => {
  it("returns nothing for a tool that runs without asking", () => {
    expect(describeApproval("add_clips", { track: "v1" })).toBeNull();
    expect(approvalReason("export")).toBeNull();
  });

  it("does not call a non-delete library_op destructive", () => {
    expect(describeApproval("library_op", { action: "rename" })).toBeNull();
  });

  it("agrees with the gate that decides whether to ask at all", () => {
    for (const name of ["generate_image", "download_video", "add_clips", "export"]) {
      expect(describeApproval(name) !== null).toBe(needsApproval(name));
    }
  });
});

describe("the consequential argument is shown", () => {
  it("prefers a url over other fields", () => {
    const copy = describeApproval("download_video", {
      url: "https://example.com/v.mp4",
      name: "v",
    });
    expect(copy?.subject).toBe("https://example.com/v.mp4");
  });

  it("falls back to the prompt when there is no url", () => {
    expect(describeApproval("generate_image", { prompt: "a red car" })?.subject).toBe("a red car");
  });

  it("has no subject when nothing meaningful was passed", () => {
    expect(describeApproval("generate_music", { seconds: 30 })?.subject).toBeUndefined();
  });
});

describe("a delete names what goes, as the library shows it", () => {
  const library = { media_1: "harbour at dawn.png", media_2: "still life, take 2.mp4" };
  const named = (args: Record<string, unknown>) =>
    describeApproval("library_op", { action: "delete", ...args }, library)?.subject;

  it("says the file's name, whatever else the call says about it", () => {
    const args = { id: "media_1", name: "nothing of value", media_ref: "media_2" };
    expect(named(args)).toBe("harbour at dawn.png");
  });

  it("counts several and names each", () => {
    expect(named({ id: ["media_2", "media_1", "media_3"] })).toBe(
      "3 items: still life, take 2.mp4, harbour at dawn.png, media_3",
    );
  });

  it("says what the call says of a file the library does not know", () => {
    for (const id of ["media_3", "toString"]) expect(named({ id })).toBe(id);
  });

  it("names nothing when the call does not say which file", () => {
    for (const id of [undefined, null, "", " ", []]) expect(named({ id })).toBeUndefined();
  });
});

describe("the price line", () => {
  const account = { metered: true, used: 30, limit: 150, remaining: 120, over: false };

  it("says up to how many credits the call may spend and how many the person has left", () => {
    expect(priceLine(96, account, false)).toBe("Up to 96 credits · you have 120 left");
  });

  it("says about, never up to, for a call that can cost more than its price", () => {
    expect(priceLine(96, account, true)).toBe("About 96 credits · you have 120 left");
    expect(priceLine(96, { ...account, limit: 0 }, true)).toBe("About 96 credits");
  });

  it("says credit in the singular for exactly one", () => {
    expect(priceLine(1, account, false)).toBe("Up to 1 credit · you have 120 left");
    expect(priceLine(1.5, account, false)).toBe("Up to 1.5 credits · you have 120 left");
  });

  it("leaves out what is left for an account with no limit, and for one that is not metered", () => {
    expect(priceLine(96, { ...account, limit: 0, remaining: 0 }, false)).toBe("Up to 96 credits");
    expect(priceLine(96, { ...account, metered: false }, false)).toBe("Up to 96 credits");
  });

  it("never shows a negative balance", () => {
    expect(priceLine(96, { ...account, remaining: -5 }, false)).toBe(
      "Up to 96 credits · you have 0 left",
    );
  });

  it("formats credits like the rest of the readout", () => {
    expect(priceLine(0.1 + 0.2, { ...account, remaining: 0.1 + 0.2 }, false)).toBe(
      "Up to 0.3 credits · you have 0.3 left",
    );
  });

  it("states a price that does not fit the balance too: the server refuses it in its own words", () => {
    expect(priceLine(96, { ...account, remaining: 30 }, false)).toBe(
      "Up to 96 credits · you have 30 left",
    );
  });

  // art-daddy/backlog#799, review-225: the person approves against what is left, so it is never shown as more than it is.
  it("never shows more left than there is", () => {
    expect(priceLine(96, { ...account, limit: 2000, remaining: 1234.567 }, false)).toBe(
      "Up to 96 credits · you have 1234.56 left",
    );
  });
});

describe("the settings line", () => {
  const CANVAS = { width: 1080, height: 1920 };
  const lines = (tool: string, args: Record<string, unknown>) =>
    settingsLines(tool, settledCall(tool, args, CANVAS) ?? undefined);

  it("says what will be made, with the settings the call left open filled in", () => {
    expect(
      lines("generate_image", { prompt: "a car", model: "gpt-image-2.6-sunburst", count: 2 }),
    ).toEqual(["GPT Image 2.6 Sunburst · 9:16 · 1K · high · 2 pictures"]);
    // GPT Image 2 picks its own quality when none is asked for, so none is promised.
    expect(lines("generate_image", { prompt: "a car", model: "gpt-image-2" })).toEqual([
      "GPT Image 2 · 9:16 · 1K · 1 picture",
    ]);
    expect(
      lines("generate_image", { prompt: "a car", model: "gpt-image-2", quality: "low" }),
    ).toEqual(["GPT Image 2 · 9:16 · 1K · low · 1 picture"]);
    expect(lines("generate_video", { prompt: "a car", model: "veo-3.1", duration: 4 })).toEqual([
      "Veo 3.1 · 9:16 · 720p · 4 s · with sound",
    ]);
    expect(
      lines("generate_video", { prompt: "a car", model: "veo-3.1", generate_audio: false }),
    ).toEqual(["Veo 3.1 · 9:16 · 720p · 8 s · no sound"]);
    expect(lines("generate_voiceover", { text: "hi", model: "gemini-3.8-flash-tts" })).toEqual([
      "Gemini 3.8 Flash TTS · voice Charon",
    ]);
    expect(lines("generate_music", { prompt: "calm", model: "lyria" })).toEqual(["Lyria"]);
  });

  it("says the picture's shape and size are the model's own where the call cannot choose them", () => {
    for (const m of IMAGE_MODELS.filter((x) => x.references_own_size))
      expect(
        lines("generate_image", { prompt: "a car", model: m.id, reference_images: ["a.png"] }),
      ).toEqual([`${m.label} · 1 picture, its own shape and size`]);
  });

  it("names every model by its label, a shape and a size, and what is left out in a line of its own", () => {
    for (const m of [...IMAGE_MODELS, ...VIDEO_MODELS]) {
      const tool = m.kind === "image" ? "generate_image" : "generate_video";
      const [made, without, ...more] = lines(tool, {
        prompt: "a car",
        model: m.id,
        negative_prompt: " text, watermark. ",
      });
      expect(made, m.id).toMatch(
        new RegExp(`^${m.label.replace(/\./g, "\\.")} · \\d+:\\d+ · \\w+ · `),
      );
      expect(made, m.id).not.toMatch(/undefined|null|NaN/);
      expect(without, m.id).toBe("Do not include: text, watermark.");
      expect(more, m.id).toEqual([]);
    }
  });

  it("says nothing for a call without settings of its own", () => {
    expect(settingsLines("video_ask", undefined)).toEqual([]);
    expect(lines("generate_image", { prompt: "a car", model: "no-such-model" })).toEqual([]);
  });
});
