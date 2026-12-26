// What the approval bar may quote before the user says yes (UJ-047), and why the quote can be trusted.
//
// The server HOLDS credits when a generation is sent. The bar shows "Up to N credits" beforehand by asking the server to
// price the same call, which is only honest if the app asks about the SAME call. So the inputs that move the price
// (model, count, seconds, script length) are derived by the code the tools themselves use, and this file drives the REAL
// tools through the REAL registry (the paid call is a recorder) to prove the two never disagree.
//
// quotedArgs.json is the contract with the server: the server's tests read it from the sibling checkout and prove the
// price depends on exactly these arguments, and on a script only through its length.
import { beforeEach, describe, expect, it, vi } from "vitest";
import fc from "fast-check";

import contract from "./__fixtures__/quotedArgs.json";
import { registerAudioTools } from "./audio";
import type { CommandRunner } from "./command";
import type { ClientToolContext } from "./context";
import { registerGenerationTools } from "./generation";
import { IMAGE_MODELS, MUSIC_MODELS, TTS_MODELS, VIDEO_MODELS } from "./genModels";
import { QUOTE_CONTRACT, QUOTE_TEXT_CAP, holdInputs, priceIsCeiling } from "./holdInputs";
import { ClientToolRegistry } from "./registry";
import { ProjectStoreAccess, joinPath, type FsLike } from "./store";

vi.mock("../api/ai", () => ({
  callAiProxy: vi.fn(),
  toB64: () => "b64data",
  fromB64: () => new Uint8Array([1, 2, 3]),
}));
// Lets one test narrow a range the served contract declares (the registry clamps to it before a handler runs).
const narrowed = vi.hoisted(() => ({ imageCountMax: null as number | null }));
vi.mock("../contract", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../contract")>();
  return {
    ...actual,
    paramSchema: (name: string) => {
      const schema = actual.paramSchema(name);
      if (
        narrowed.imageCountMax === null ||
        name !== "generate_image" ||
        !schema?.properties?.count
      )
        return schema;
      return {
        ...schema,
        properties: {
          ...schema.properties,
          count: { ...schema.properties.count, maximum: narrowed.imageCountMax },
        },
      };
    },
  };
});
vi.mock("./geminiEncode", () => ({ encodeImageForGemini: vi.fn() }));
vi.mock("./genJobs", () => ({ submitGeneration: vi.fn() }));
vi.mock("./import", () => ({ registerLibraryClip: vi.fn() }));
vi.mock("./transcribe", () => ({ runWhisper: vi.fn() }));

import { callAiProxy } from "../api/ai";
import { encodeImageForGemini } from "./geminiEncode";
import { submitGeneration } from "./genJobs";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;
type Args = Record<string, unknown>;

class MockFs implements FsLike {
  files = new Map<string, string>();
  bytes = new Map<string, Uint8Array>();
  async exists(p: string): Promise<boolean> {
    const n = joinPath(p);
    return this.files.has(n) || this.bytes.has(n);
  }
  async readTextFile(p: string): Promise<string> {
    const v = this.files.get(joinPath(p));
    if (v === undefined) throw new Error("ENOENT");
    return v;
  }
  async writeTextFile(p: string, c: string): Promise<void> {
    this.files.set(joinPath(p), c);
  }
  async readBytes(p: string): Promise<Uint8Array> {
    const b = this.bytes.get(joinPath(p));
    if (b === undefined) throw new Error("ENOENT");
    return b;
  }
  async writeBytes(p: string, b: Uint8Array): Promise<void> {
    this.bytes.set(joinPath(p), b);
  }
  async mkdir(): Promise<void> {}
}

const DIR = "C:/proj";
const ENCODED = joinPath(DIR, "internals/cache/vision/enc.jpg");

function context(): ClientToolContext {
  const fs = new MockFs();
  fs.files.set(joinPath(DIR, "ref.png"), "");
  fs.bytes.set(ENCODED, new Uint8Array([1, 2, 3]));
  const runner: CommandRunner = { run: vi.fn(async () => ({ code: 0, stdout: "", stderr: "" })) };
  return { store: new ProjectStoreAccess(DIR, fs), runner };
}

const proxy = vi.mocked(callAiProxy);

beforeEach(() => {
  narrowed.imageCountMax = null;
  proxy.mockReset().mockResolvedValue({ result: { ok: false, error: "stop here" } } as Any);
  vi.mocked(encodeImageForGemini).mockReset().mockResolvedValue(ENCODED);
  // The real submit publishes placeholders and fires the paid call detached; only the call matters here.
  vi.mocked(submitGeneration)
    .mockReset()
    .mockImplementation((async (spec: Any) => {
      try {
        await spec.run({
          orderId: "0123456789abcdef0123456789abcdef",
          orderAccepted: () => undefined,
        });
      } catch {
        /* a job that settled as failed: the call it made is all this file looks at */
      }
      return {
        media_refs: Array.from({ length: spec.count }, (_, i) => `media_gen_${i}`),
        job_id: "job_1",
      };
    }) as Any);
});

/** The paid call the REAL tool made for these model arguments (through the real registry), or null if it made none. */
async function paidCall(tool: string, args: Args): Promise<{ name: string; args: Args } | null> {
  const ctx = context();
  const registry = new ClientToolRegistry();
  registerGenerationTools(registry, () => ctx);
  registerAudioTools(registry, () => ctx);
  proxy.mockClear();
  await registry.run(tool, args);
  const call = proxy.mock.calls.at(-1);
  return call ? { name: call[0] as string, args: (call[1] as Any).args } : null;
}

const codePoints = (value: unknown): number => Array.from(String(value)).length;

/** How the server measures each argument the app quotes as a number (quotedArgs.json, `measured`), worked out here with Node's
 *  own UTF-8 encoder rather than the app's: a prompt by its UTF-8 bytes, a list of references by how many there are. */
const MEASURES: Record<string, (value: unknown) => number> = {
  prompt_bytes: (value) => Buffer.byteLength(String(value ?? ""), "utf8"),
  reference_count: (value) => (Array.isArray(value) ? value.length : 0),
};
const measuredOf = (proxy: string): Record<string, string> =>
  (contract.measured as Record<string, Record<string, string>>)[proxy] ?? {};
/** The keys a quote for this proxy carries: the contracted arguments, each measured one replaced by its measure. */
const quotedKeys = (proxy: string): string[] =>
  (contract.args as Record<string, string[]>)[proxy]
    .map((name) => measuredOf(proxy)[name] ?? name)
    .sort();

interface Row {
  label: string;
  tool: string;
  args: Args;
  /** Whether the real tool should get as far as the paid call. Asserted, so a harness that stops short cannot pass. */
  call: boolean;
}

/** Image prompts whose length in bytes differs from their length in characters, and the edges of trimming. */
const PROMPTS: [string, string][] = [
  ["ascii", "a red car"],
  ["padded", "   a red car   "],
  ["japanese", "夕暮れの湖に浮かぶ紙の船"],
  ["astral", "😀 a boat 𝒳 ".repeat(30)],
  ["combining", "e\u0301 cafe\u0301 nai\u0308ve"],
  ["a lone surrogate", `broken \ud800 prompt`],
  ["long", "a very detailed prompt, ".repeat(900)],
];

function rows(): Row[] {
  const out: Row[] = [];
  const add = (label: string, tool: string, args: Args, call = true) =>
    out.push({ label, tool, args, call });
  add("image: the default model, nothing else", "generate_image", { prompt: "a red car" });
  for (const m of IMAGE_MODELS) {
    for (const count of [undefined, null, 0, -3, 1, 2.9, "3", 4, 9, "many"]) {
      add(`image ${m.id} count=${JSON.stringify(count)}`, "generate_image", {
        prompt: "a red car",
        model: m.id,
        ...(count === undefined ? {} : { count }),
      });
    }
    // The resolution is what moves a Gemini image's price: asked for, or left out (the tool then defaults it). One the model does
    // not make is refused; the one size of a model without the lever is no choice, so it is not sent.
    for (const resolution of [undefined, null, "", "auto", "1K", "2K", "4K"]) {
      const offered =
        !resolution ||
        resolution === "auto" ||
        resolution === m.fixed_resolution ||
        Boolean(m.resolutions?.includes(resolution));
      add(
        `image ${m.id} resolution=${JSON.stringify(resolution)}`,
        "generate_image",
        {
          prompt: "a red car",
          model: m.id,
          ...(resolution === undefined ? {} : { resolution }),
        },
        offered,
      );
    }
    add(
      `image ${m.id} resolution="8K" (not offered)`,
      "generate_image",
      { prompt: "a red car", model: m.id, resolution: "8K" },
      false,
    );
    // An image's references and its prompt move its hold by how many and how long: none up to the model's cap (one over is
    // refused, so nothing is quoted), and prompts in several scripts, padded, long, and with a lone surrogate.
    for (let n = 0; n <= m.max_reference_images + 1; n++)
      add(
        `image ${m.id} with ${n} reference image(s)`,
        "generate_image",
        { prompt: "a red car", model: m.id, reference_images: Array(n).fill("ref.png") },
        n <= m.max_reference_images,
      );
    for (const [name, prompt] of PROMPTS)
      add(`image ${m.id} prompt ${name}`, "generate_image", { prompt, model: m.id });
    // What to leave out goes into the prompt of a model without a field for it, so it is part of what that prompt is measured by.
    for (const negative_prompt of ["text, 透かし", "  "])
      add(`image ${m.id} negative_prompt=${JSON.stringify(negative_prompt)}`, "generate_image", {
        prompt: "a red car",
        model: m.id,
        negative_prompt,
      });
    // A model whose picture from references has a shape, a size and a number of its own refuses a call that names one.
    for (const asked of [{ count: 2 }, { resolution: "1K" }, { aspect_ratio: "9:16" }])
      if (m.max_reference_images > 0)
        add(
          `image ${m.id} with a reference image and ${JSON.stringify(asked)}`,
          "generate_image",
          { prompt: "a red car", model: m.id, reference_images: ["ref.png"], ...asked },
          !m.references_own_size &&
            (!("resolution" in asked) ||
              m.fixed_resolution === "1K" ||
              Boolean(m.resolutions?.includes("1K"))),
        );
    // The quality and the aspect ratio size a GPT Image picture, so they are quoted as the call sends them: each the model
    // offers, none (the vendor's default), and one it does not offer, which the tool refuses.
    for (const quality of [undefined, "standard", ...(m.qualities ?? []), "ultra"])
      add(
        `image ${m.id} quality=${JSON.stringify(quality)}`,
        "generate_image",
        { prompt: "a red car", model: m.id, ...(quality === undefined ? {} : { quality }) },
        quality !== "ultra",
      );
    for (const aspect_ratio of [undefined, ...m.aspect_ratios, "21:9"])
      add(
        `image ${m.id} aspect_ratio=${JSON.stringify(aspect_ratio)}`,
        "generate_image",
        {
          prompt: "a red car",
          model: m.id,
          ...(aspect_ratio === undefined ? {} : { aspect_ratio }),
        },
        aspect_ratio !== "21:9",
      );
  }
  add("video: the default model, nothing else", "generate_video", { prompt: "a van" });
  for (const m of VIDEO_MODELS) {
    for (const [duration, made] of [
      ...[undefined, null, 0, "", "auto", 4, 6, 8, "8"].map((d) => [d, true] as const),
      ...[5.7, 12, 99, -4, "5", "soon"].map((d) => [d, false] as const),
    ]) {
      add(
        `video ${m.id} duration=${JSON.stringify(duration)}`,
        "generate_video",
        { prompt: "a van", model: m.id, ...(duration === undefined ? {} : { duration }) },
        made,
      );
    }
    // Resolution and sound are what move a video's price once its length is set (720p and 1080p, with and without audio). A
    // model that always makes its sound refuses a silent clip, so nothing is sent and nothing is quoted.
    for (const resolution of [undefined, null, "", ...(m.resolutions ?? [])]) {
      for (const generate_audio of [undefined, null, true, false]) {
        add(
          `video ${m.id} resolution=${JSON.stringify(resolution)} generate_audio=${JSON.stringify(generate_audio)}`,
          "generate_video",
          {
            prompt: "a van",
            model: m.id,
            duration: 4,
            ...(resolution === undefined ? {} : { resolution }),
            ...(generate_audio === undefined ? {} : { generate_audio }),
          },
          !(m.can_be_silent === false && generate_audio === false),
        );
      }
    }
    // What to leave out does not move a clip's price, and no model refuses it.
    for (const negative_prompt of ["shaky", "   "])
      add(`video ${m.id} negative_prompt=${JSON.stringify(negative_prompt)}`, "generate_video", {
        prompt: "a van",
        model: m.id,
        negative_prompt,
      });
    // A resolution the model does not offer is refused by the tool, so nothing is sent and nothing is quoted.
    add(
      `video ${m.id} resolution="4K" (not offered)`,
      "generate_video",
      { prompt: "a van", model: m.id, resolution: "4K" },
      false,
    );
    for (const duration of [undefined, 4, 6, 8]) {
      add(
        `video ${m.id} in reference mode, duration=${duration}`,
        "generate_video",
        {
          prompt: "a van",
          model: m.id,
          reference_images: ["ref.png"],
          ...(duration === undefined ? {} : { duration }),
        },
        Boolean(m.supports_reference_images) && (duration ?? 8) === 8,
      );
    }
  }
  const scripts: [string, string][] = [
    ["short", "hello there"],
    ["padded", "   padded   "],
    ["astral", "😀 hello 𝒳".repeat(40)],
    ["a lone surrogate", `broken \ud800 text`],
    ["over the server cap", "x".repeat(6000)],
    ["over the quote cap", "y".repeat(QUOTE_TEXT_CAP + 1500)],
  ];
  const models: (string | undefined)[] = [undefined, ...TTS_MODELS.map((m) => m.id)];
  for (const model of models) {
    for (const [name, text] of scripts) {
      for (const style of [undefined, "calm", "calm::", "  "]) {
        add(
          `voiceover ${model ?? "default"} ${name} style=${JSON.stringify(style)}`,
          "generate_voiceover",
          {
            text,
            ...(model ? { model } : {}),
            ...(style === undefined ? {} : { style }),
          },
        );
      }
    }
  }
  add("music: the default model", "generate_music", { prompt: "lofi beat" });
  for (const m of MUSIC_MODELS) {
    add(`music ${m.id}`, "generate_music", { prompt: "lofi beat", model: m.id });
    for (const [setting, taken] of [
      ["lyrics", m.supports_lyrics],
      ["style_instructions", m.supports_style_instructions],
    ] as const)
      for (const words of ["la la", "  "])
        add(
          `music ${m.id} ${setting}=${JSON.stringify(words)}`,
          "generate_music",
          { prompt: "lofi beat", model: m.id, [setting]: words },
          Boolean(taken) || !words.trim(),
        );
  }
  return out;
}

describe("holdInputs states the contract the server is tested against", () => {
  it("is exactly quotedArgs.json, which the server's tests read", () => {
    expect(QUOTE_CONTRACT).toEqual(contract);
    expect(QUOTE_TEXT_CAP).toBe(contract.text_cap);
  });
});

describe("what the bar quotes is what the tool sends", () => {
  const all = rows();

  it("walks every model of every generation tool", () => {
    const labels = all.map((r) => r.label).join("\n");
    for (const m of [...IMAGE_MODELS, ...VIDEO_MODELS, ...TTS_MODELS, ...MUSIC_MODELS])
      expect(labels).toContain(m.id);
    expect(all.length).toBeGreaterThan(200);
  });

  for (const row of all) {
    it(row.label, async () => {
      const sent = await paidCall(row.tool, row.args);
      expect(
        sent !== null,
        row.call
          ? "the real tool should have made its paid call"
          : "the real tool should have refused",
      ).toBe(row.call);
      const quoted = holdInputs(row.tool, row.args);
      if (!sent) return; // refused before any paid call: nothing is spent, so a price shown would be harmless
      expect(
        quoted,
        "the tool made a paid call, so the app has to be able to quote it",
      ).not.toBeNull();
      expect(quoted!.proxy).toBe(sent.name);
      const names = (contract.args as Record<string, string[]>)[sent.name];
      expect(Object.keys(quoted!.args).sort()).toEqual(quotedKeys(sent.name));
      const lengthOnly = (contract.length_only as Record<string, string[]>)[sent.name] ?? [];
      const measured = measuredOf(sent.name);
      for (const name of names) {
        if (measured[name]) {
          expect(quoted!.args[measured[name]], `${name} as ${measured[name]}`).toBe(
            MEASURES[measured[name]](sent.args[name]),
          );
        } else if (lengthOnly.includes(name)) {
          expect(codePoints(quoted!.args[name])).toBe(
            Math.min(codePoints(sent.args[name]), QUOTE_TEXT_CAP),
          );
        } else {
          expect(quoted!.args[name], name).toEqual(sent.args[name]);
        }
      }
    });
  }
});

describe("what an image's quote measures is what the server measures", () => {
  it("measures exactly the arguments this file knows how to measure", () => {
    const named = Object.values(
      contract.measured as Record<string, Record<string, string>>,
    ).flatMap((byArg) => Object.values(byArg));
    expect(named.sort()).toEqual(Object.keys(MEASURES).sort());
  });

  it("quotes a reference list the tool refuses (over the cap, or malformed) as nothing", async () => {
    for (const m of IMAGE_MODELS) {
      for (const refs of [
        Array(m.max_reference_images + 1).fill("ref.png"),
        "ref.png",
        [""],
        [7],
      ]) {
        const args = { prompt: "a red car", model: m.id, reference_images: refs };
        expect(await paidCall("generate_image", args), `${m.id}: the tool refused`).toBeNull();
        expect(holdInputs("generate_image", args), m.id).toBeNull();
      }
    }
  });

  it("quotes a quality or an aspect ratio the model does not offer as nothing", async () => {
    for (const m of IMAGE_MODELS) {
      for (const asked of [{ aspect_ratio: "21:9" }, { quality: "ultra" }]) {
        const args = { prompt: "a red car", model: m.id, ...asked };
        expect(await paidCall("generate_image", args), `${m.id}: the tool refused`).toBeNull();
        expect(holdInputs("generate_image", args), `${m.id} ${JSON.stringify(asked)}`).toBeNull();
      }
    }
  });
});

describe("a video call its model refuses is quoted as nothing", () => {
  it("a silent clip from a model that always makes its sound, or a length it does not make", async () => {
    const refused = VIDEO_MODELS.flatMap((m) => [
      ...(m.can_be_silent === false ? [{ model: m.id, generate_audio: false }] : []),
      ...(m.supports_reference_images
        ? [{ model: m.id, duration: 4, reference_images: ["ref.png"] }]
        : []),
      { model: m.id, duration: 5 },
    ]);
    for (const asked of refused) {
      const args = { prompt: "a van", ...asked };
      const said = JSON.stringify(asked);
      expect(await paidCall("generate_video", args), `${said}: the tool refused`).toBeNull();
      expect(holdInputs("generate_video", args), said).toBeNull();
    }
    expect(refused.some((asked) => "generate_audio" in asked)).toBe(true);
    expect(refused.some((asked) => "reference_images" in asked)).toBe(true);
  });
});

describe("a price is called the most a call can cost only where the charge cannot pass it", () => {
  it("is so for the models sold at one price a clip or a track, and for no picture, no voice and no other clip", () => {
    const calls: [string, Args, string][] = [
      ...IMAGE_MODELS.map((m): [string, Args, string] => ["generate_image", { prompt: "p" }, m.id]),
      ...VIDEO_MODELS.map((m): [string, Args, string] => ["generate_video", { prompt: "p" }, m.id]),
      ...TTS_MODELS.map((m): [string, Args, string] => ["generate_voiceover", { text: "p" }, m.id]),
      ...MUSIC_MODELS.map((m): [string, Args, string] => ["generate_music", { prompt: "p" }, m.id]),
    ];
    const ceilings = calls
      .filter(([tool, args, model]) => priceIsCeiling(holdInputs(tool, { ...args, model })!))
      .map(([, , id]) => id);
    expect(ceilings.sort()).toEqual(
      [
        ...VIDEO_MODELS.filter((m) => m.id.startsWith("veo-")).map((m) => m.id),
        ...MUSIC_MODELS.map((m) => m.id),
      ].sort(),
    );
    expect(ceilings).not.toContain("gemini-omni-1.2-flash");
  });
});

describe("a call that names a retired model is quoted as the model that makes it", () => {
  // MAI Image 2.5 is retired and MAI Image 2.7 makes its pictures (genModels.ts, RETIRED_IMAGE_MODELS): the person is
  // shown the price of 2.7, the model the call is sent to, never no price and never 2.5's.
  it.each(["mai-image-2.5", "MAI-Image-2.5", "MAI Image 2.5"])(
    "%j: the quote and the call both name MAI Image 2.7",
    async (model) => {
      for (const resolution of [undefined, "2K"]) {
        const args = { prompt: "a red car", model, ...(resolution ? { resolution } : {}) };
        const sent = await paidCall("generate_image", args);
        expect(sent?.args.backend_id, "the call is sent to the replacement").toBe("MAI-Image-2.7");
        expect(holdInputs("generate_image", args)).toEqual({
          proxy: "generate_image",
          args: {
            backend_id: "MAI-Image-2.7",
            count: 1,
            resolution: resolution ?? "1K",
            aspect_ratio: "9:16",
            quality: undefined,
            prompt_bytes: 9,
            reference_count: 0,
          },
        });
        expect(sent?.args.resolution).toBe(resolution ?? "1K");
      }
    },
  );

  // The voices Google shuts down on 18 Dec 2026 run as the 3.8 voice that replaces each (genModels.ts, RETIRED_TTS_MODELS): the
  // person is shown the price of the voice the call is sent to, never no price and never the retired one's.
  it.each([
    ["gemini-tts-flash", "gemini-3.8-flash-tts"],
    ["gemini-tts-pro-2.5", "gemini-3.8-flash-tts"],
    ["Gemini 2.5 Pro TTS", "gemini-3.8-flash-tts"],
    ["gemini-3.1-flash-tts-preview", "gemini-3.8-flash-tts"],
    ["gemini-tts-flash-2.5", "gemini-3.8-flash-lite-tts"],
    ["gemini-2.5-flash-preview-tts", "gemini-3.8-flash-lite-tts"],
  ])("%j: the quote and the call both name %s", async (model, runs) => {
    const args = { text: "Welcome back.", style: "calm", model };
    const sent = await paidCall("generate_voiceover", args);
    expect(sent?.args.model, "the call is sent to the replacement").toBe(runs);
    expect(holdInputs("generate_voiceover", args)).toEqual({
      proxy: "voiceover",
      args: { model: runs, text: "x".repeat("Welcome back.".length) },
    });
  });
});

describe("the quote follows what the registry does to the arguments before a tool runs", () => {
  it("honours a range the served contract narrows, the way the tool does", async () => {
    narrowed.imageCountMax = 2;
    const args = { prompt: "p", model: "nano-banana", count: 4 };
    const sent = await paidCall("generate_image", args);
    expect(sent?.args.count, "the registry clamped count to the contract before the tool ran").toBe(
      2,
    );
    expect(holdInputs("generate_image", args)?.args.count).toBe(2);
  });

  it("treats a blank or null the model filled in as not set, the way the tool does", async () => {
    for (const args of [
      { prompt: "p", model: "", duration: null },
      { prompt: "p", duration: "" },
    ]) {
      const sent = await paidCall("generate_video", args);
      expect(holdInputs("generate_video", args)?.args).toEqual({
        backend_id: sent?.args.backend_id,
        duration: sent?.args.duration,
        resolution: sent?.args.resolution,
        generate_audio: sent?.args.generate_audio,
      });
    }
  });
});

describe("a price is only ever shown for a call that can be priced", () => {
  const refused: [string, string, Args][] = [
    ["an unknown image model", "generate_image", { prompt: "p", model: "no-such-model" }],
    [
      "a video model given to the image tool",
      "generate_image",
      { prompt: "p", model: VIDEO_MODELS[0].id },
    ],
    ["an unknown video model", "generate_video", { prompt: "p", model: "no-such-model" }],
    [
      "an image model given to the video tool",
      "generate_video",
      { prompt: "p", model: IMAGE_MODELS[0].id },
    ],
    ["a voiceover with no text", "generate_voiceover", { text: "   " }],
    ["an unknown voice model", "generate_voiceover", { text: "hi", model: "no-such-model" }],
    ["an unknown voice", "generate_voiceover", { text: "hi", voice: "Nobody" }],
    [
      "a music model given to the voiceover tool",
      "generate_voiceover",
      { text: "hi", model: MUSIC_MODELS[0].id },
    ],
    ["an unknown music model", "generate_music", { prompt: "p", model: "no-such-model" }],
    [
      "a voice model given to the music tool",
      "generate_music",
      { prompt: "p", model: TTS_MODELS[0].id },
    ],
  ];
  for (const [label, tool, args] of refused) {
    it(`${label}: the tool refuses and nothing is quoted`, async () => {
      expect(await paidCall(tool, args), "the tool really did refuse").toBeNull();
      expect(holdInputs(tool, args)).toBeNull();
    });
  }

  it.each([
    "get_timeline",
    "add_clips",
    "video_ask",
    "image_ask",
    "vision_describe",
    "find_content",
    "extract_style",
    "download_video",
    "get_page_image",
    "library_op",
    "export",
    "",
    "constructor",
    "__proto__",
  ])("%s is not a generation: nothing is quoted", (tool) => {
    expect(holdInputs(tool, { prompt: "x", model: IMAGE_MODELS[0].id })).toBeNull();
  });
});

describe("the quote carries no content of the user's", () => {
  it("sends a script as a same-length placeholder, never the words", () => {
    const quoted = holdInputs("generate_voiceover", { text: "my secret launch plan is Tuesday" });
    expect(quoted?.proxy).toBe("voiceover");
    expect(String(quoted?.args.text)).toMatch(/^x+$/);
    expect(JSON.stringify(quoted)).not.toMatch(/secret|launch|Tuesday/);
  });

  // The 3.8 voices take the delivery note on its own (`style`) and the server holds for the words alone, so a note is priced as
  // nothing: the quote of a styled call is the quote of the same words with no note, and the note never travels in it.
  it("prices a voice-over's words alone, whatever delivery note it carries", () => {
    fc.assert(
      fc.property(
        fc.string({ minLength: 1, maxLength: 200 }).filter((s) => s.trim() !== ""),
        fc.oneof(fc.string({ maxLength: 120 }), fc.constant("calm and reassuring")),
        fc.constantFrom(undefined, ...TTS_MODELS.map((m) => m.id)),
        (text, style, model) => {
          const plain = holdInputs("generate_voiceover", { text, ...(model ? { model } : {}) });
          const styled = holdInputs("generate_voiceover", {
            text,
            style,
            ...(model ? { model } : {}),
          });
          expect(styled).toEqual(plain);
          expect(styled?.args).not.toHaveProperty("style");
          expect(codePoints(styled?.args.text)).toBe(codePoints(text.trim()));
        },
      ),
      { numRuns: 200 },
    );
  });

  it("never carries the prompt, a media reference or a name", () => {
    const secret = "the-private-prompt";
    for (const [tool, args] of [
      ["generate_image", { prompt: secret, name: secret, reference_images: [secret] }],
      ["generate_video", { prompt: secret, start_frame: secret, name: secret }],
      [
        "generate_music",
        { prompt: secret, lyrics: secret, mood: secret, model: "lyria-3-pro" },
      ],
      ["generate_voiceover", { text: "hello", style: secret, voice: "Charon" }],
    ] as [string, Args][]) {
      const quoted = holdInputs(tool, args);
      expect(quoted, `${tool} is priced`).not.toBeNull();
      expect(JSON.stringify(quoted), tool).not.toContain(secret);
    }
  });

  it("sends an image's prompt and references only as how long and how many", () => {
    const quoted = holdInputs("generate_image", {
      prompt: "my secret launch plan",
      reference_images: ["media_secret_face"],
    });
    expect(quoted?.args.prompt_bytes).toBe(21);
    expect(quoted?.args.reference_count).toBe(1);
    expect(quoted?.args).not.toHaveProperty("prompt");
    expect(quoted?.args).not.toHaveProperty("reference_images");
    expect(JSON.stringify(quoted)).not.toMatch(/secret|launch|face/);
  });
});

describe("holdInputs never throws, whatever the model sent", () => {
  const junk = fc.oneof(
    fc.constant(null),
    fc.constant(undefined),
    fc.string(),
    fc.double({ noNaN: false }),
    fc.integer(),
    fc.boolean(),
    fc.array(fc.oneof(fc.string(), fc.integer(), fc.constant(null)), { maxLength: 4 }),
    fc.dictionary(fc.string({ maxLength: 6 }), fc.oneof(fc.string(), fc.integer()), { maxKeys: 3 }),
  );
  const tools = fc.constantFrom(
    "generate_image",
    "generate_video",
    "generate_voiceover",
    "generate_music",
    "other",
  );

  it("returns null or exactly the contracted arguments", () => {
    fc.assert(
      fc.property(
        tools,
        fc.record({
          model: junk,
          count: junk,
          duration: junk,
          text: junk,
          style: junk,
          reference_images: junk,
          prompt: junk,
        }),
        (tool, args) => {
          const quoted = holdInputs(tool, args as Args);
          if (quoted === null) return true;
          return (
            JSON.stringify(Object.keys(quoted.args).sort()) ===
            JSON.stringify(quotedKeys(quoted.proxy))
          );
        },
      ),
      { numRuns: 400 },
    );
  });

  it.each([null, undefined, 7, "text", [], [1, 2]])(
    "a non-object argument list (%j) quotes nothing",
    (args) => {
      expect(holdInputs("generate_image", args as Any)).toBeNull();
    },
  );

  it("counts a script in characters the way the server does, for any text", () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.integer({ min: 0, max: 0x10ffff }).filter((cp) => cp < 0xd800 || cp > 0xdfff),
          { minLength: 1, maxLength: 300 },
        ),
        (points) => {
          const text = String.fromCodePoint(...points);
          if (!text.trim()) return true;
          const quoted = holdInputs("generate_voiceover", { text });
          return (
            quoted !== null &&
            codePoints(quoted.args.text) === Math.min(codePoints(text.trim()), QUOTE_TEXT_CAP)
          );
        },
      ),
      { numRuns: 300 },
    );
  });
});
