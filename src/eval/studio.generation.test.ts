// The generation stand-ins answer as the app's own tools do (tools/generation.ts): list_models from the app's catalog,
// and generate_image's and generate_video's refusals before anything is spent, word for word. An agent that looks up a
// model, or asks for a size or a list of references the app refuses, must be told here what the app would tell it, or a
// case about it measures the rig (the stand-in once listed two models the app does not have, and made a 4K picture with
// a model whose largest size is 2K).
import { describe, expect, it, vi } from "vitest";

// The app's tool reaches the provider, the image encoder and the job queue only after its checks; none of that runs
// here (as tools/generation.test.ts does it).
vi.mock("../api/ai", () => ({
  callAiProxy: vi.fn(async () => {
    throw new Error("no provider call in this test");
  }),
  toB64: () => "b64data",
  fromB64: () => new Uint8Array([1, 2, 3]),
}));
vi.mock("../tools/geminiEncode", () => ({
  encodeImageForGemini: vi.fn(async () => "C:/proj/internals/cache/vision/enc.jpg"),
}));
vi.mock("../tools/genJobs", () => ({
  submitGeneration: vi.fn(async (spec: { count: number }) => ({
    media_refs: Array.from({ length: spec.count }, (_, i) => `media_gen_${i}`),
    job_id: "job_1",
  })),
}));

import { registerAudioTools } from "../tools/audio";
import { registerGenerationTools } from "../tools/generation";
import { IMAGE_MODELS } from "../tools/genModels";
import { ClientToolRegistry } from "../tools/registry";
import { joinPath, ProjectStoreAccess, type FsLike } from "../tools/store";
import { registerJobStubs } from "./jobs";
import { timeline } from "./scenarios/helpers";
import { emptyStudioState, registerStudioStubs, STUDIO_VOICEOVER_REF } from "./studio";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

const DIR = "C:/proj";
const LOOKS = ["look-0.png", "look-1.png", "look-2.png", "look-3.png", "look-4.png", "look-5.png"];

/** A project folder holding the reference pictures and the project's timeline (the shape a call that names no aspect ratio
 *  follows), and the bytes the (mocked) encoder hands back. */
function projectFs(): FsLike {
  const files = new Set([
    ...LOOKS.map((n) => joinPath(DIR, n)),
    joinPath(DIR, "internals/cache/vision/enc.jpg"),
  ]);
  return {
    exists: async (p) => files.has(joinPath(p)),
    readTextFile: async (p) => {
      if (joinPath(p) === joinPath(DIR, "internals/timeline.json"))
        return JSON.stringify(timeline([]));
      throw new Error("ENOENT");
    },
    writeTextFile: async () => undefined,
    mkdir: async () => undefined,
    readBytes: async () => new Uint8Array([1, 2, 3]),
  };
}

function appTools(): ClientToolRegistry {
  const store = new ProjectStoreAccess(DIR, projectFs());
  const reg = new ClientToolRegistry();
  const ctx = () =>
    ({ store, runner: { run: async () => ({ code: 0, stdout: "", stderr: "" }) } }) as Any;
  registerGenerationTools(reg, ctx);
  registerAudioTools(reg, ctx);
  return reg;
}
function studioTools(): ClientToolRegistry {
  const reg = new ClientToolRegistry();
  registerStudioStubs(reg, emptyStudioState(), 30, async () => timeline([]));
  return reg;
}
function jobTools(): ClientToolRegistry {
  const reg = studioTools();
  registerJobStubs(
    reg,
    emptyStudioState(),
    {},
    {
      store: new ProjectStoreAccess(DIR, projectFs()),
      timeline: async () => timeline([]),
    },
  );
  return reg;
}

const app = appTools();
const run = async (reg: ClientToolRegistry, name: string, args: Record<string, unknown>) =>
  (await reg.run(name, args)) as Any;

describe("list_models answers from the app's catalog", () => {
  it.each([{}, { type: "image" }, { type: "video" }, { type: "audio" }, { type: "  IMAGE " }])(
    "%j",
    async (args) => {
      expect(await run(studioTools(), "list_models", args)).toEqual(
        await run(app, "list_models", args),
      );
    },
  );

  it("lists every image model the app offers, each with its sizes and reference limit", async () => {
    const listed = (await run(studioTools(), "list_models", { type: "image" })).models as Any[];
    expect(listed.map((m) => m.id).sort()).toEqual(IMAGE_MODELS.map((m) => m.id).sort());
    expect(listed.find((m) => m.id === "mai-image-2.7-flash")).toMatchObject({
      resolutions: ["1K", "2K"],
      max_reference_images: 5,
    });
  });
});

describe("generate_image refuses what the app refuses, before anything is spent, in its words", () => {
  const refused: [string, Record<string, unknown>][] = [
    ["no prompt", { prompt: "  " }],
    ["a model the app does not have", { prompt: "x", model: "mai-image-3" }],
    ["a model named by its label", { prompt: "x", model: "MAI Image 2.7 Flash" }],
    ["a video model", { prompt: "x", model: "veo-3.1" }],
    ["4K from a MAI 2.7 model", { prompt: "x", model: "mai-image-2.7", resolution: "4K" }],
    [
      "a size written in lower case",
      { prompt: "x", model: "mai-image-2.7-flash", resolution: "2k" },
    ],
    ["4K through the retired MAI name", { prompt: "x", model: "MAI-Image-2.5", resolution: "4K" }],
    [
      "six references to a MAI 2.7 model",
      { prompt: "x", model: "mai-image-2.7", reference_images: LOOKS },
    ],
    [
      "two references to a one-reference model",
      { prompt: "x", model: "nano-banana-2-lite", reference_images: LOOKS.slice(0, 2) },
    ],
    ["a reference that is not a name", { prompt: "x", reference_images: ["look-0.png", ""] }],
    ["references that are not a list", { prompt: "x", reference_images: "look-0.png" }],
    ["a quality the model does not offer", { prompt: "x", model: "gpt-image-2", quality: "ultra" }],
    [
      "a quality from a model without one",
      { prompt: "x", model: "mai-image-2.7", quality: "high" },
    ],
    [
      "a size from MAI 2.7 Flash with references, which it sizes itself",
      {
        prompt: "x",
        model: "mai-image-2.7-flash",
        resolution: "2K",
        reference_images: LOOKS.slice(0, 5),
      },
    ],
    [
      "two pictures from MAI with references, which makes one",
      { prompt: "x", model: "mai-image-2.7", count: 2, reference_images: LOOKS.slice(0, 2) },
    ],
    ["a shape no model makes", { prompt: "x", aspect_ratio: "4:3" }],
  ];

  it.each(refused)("%s", async (_what, args) => {
    const expected = await run(app, "generate_image", args);
    expect(expected.ok, "the app refuses it").toBe(false);
    expect(await run(studioTools(), "generate_image", args)).toEqual(expected);
    expect(await run(jobTools(), "generate_image", args)).toEqual(expected);
  });
});

describe("generate_image answers what the app makes of an accepted call", () => {
  const accepted: [string, Record<string, unknown>][] = [
    ["no model named: the default", { prompt: "x" }],
    [
      "MAI 2.7 Flash with five references",
      { prompt: "x", model: "mai-image-2.7-flash", reference_images: LOOKS.slice(0, 5) },
    ],
    [
      "the retired MAI name, made by MAI 2.7",
      { prompt: "x", model: "MAI Image 2.5", resolution: "2K" },
    ],
    [
      "settings that ask for nothing, on a model without them",
      { prompt: "x", model: "nano-banana", quality: "auto", resolution: "1K" },
    ],
    [
      "what to leave out, on a model without a field for it",
      { prompt: "x", model: "gpt-image-2", negative_prompt: "text, watermark" },
    ],
    ["more pictures than a call makes", { prompt: "x", count: 9 }],
  ];

  it.each(accepted)("%s", async (_what, args) => {
    const expected = await run(app, "generate_image", args);
    expect(expected.ok, String(expected.error)).toBe(true);
    const fields = (r: Any) => ({
      ok: r.ok,
      model: r.model,
      status: r.status,
      count: r.count,
      assets: r.assets.length,
    });
    expect(fields(await run(studioTools(), "generate_image", args))).toEqual(fields(expected));
    expect(fields(await run(jobTools(), "generate_image", args))).toEqual(fields(expected));
  });
});

// The voiceover stand-ins left out the app's note to place the voice once it has landed, so the agent under test was not
// told to wait, and they named a voice and a model the app does not have (art-daddy/backlog#1051).
describe("generate_voiceover answers in the app's shape and words", () => {
  const calls: [string, Record<string, unknown>][] = [
    ["no voice, model or language named: the app's defaults", { text: "Hello there." }],
    [
      "a voice, a model, a delivery note and a language",
      {
        text: "Hello there.",
        voice: "Kore",
        model: "gemini-3.8-flash-lite-tts",
        style: "calm",
        language: "ru",
      },
    ],
    ["a voice the app does not have", { text: "Hello there.", voice: "alloy" }],
    ["a model the app does not have", { text: "Hello there.", model: "tts-1" }],
  ];
  const sansRef = ({ media_ref: _, ...reply }: Any) => reply;

  it.each(calls)("%s", async (_what, args) => {
    const expected = await run(app, "generate_voiceover", args);
    for (const stand of [studioTools(), jobTools()]) {
      const reply = await run(stand, "generate_voiceover", args);
      expect(sansRef(reply)).toStrictEqual(sansRef(expected));
      expect(reply.media_ref).toBe(expected.ok ? STUDIO_VOICEOVER_REF : undefined);
    }
  });
});

// The video stand-ins made any clip they were asked for, at any size, from any model name, so a case about a model's
// sizes or its sound measured the rig: they made a 4K shot with Veo, which the app refuses.
describe("generate_video refuses what the app refuses, before anything is spent, in its words", () => {
  const refused: [string, Record<string, unknown>][] = [
    ["no prompt", { prompt: "  " }],
    ["a model the app does not have", { prompt: "x", model: "sora-2" }],
    ["an image model", { prompt: "x", model: "mai-image-2.7" }],
    ["4k from Veo", { prompt: "x", model: "veo-3.1", resolution: "4k" }],
    [
      "a size written in upper case",
      { prompt: "x", model: "gemini-omni-1.2-flash", resolution: "4K" },
    ],
    [
      "a silent clip from Omni",
      { prompt: "x", model: "gemini-omni-1.2-flash", generate_audio: false },
    ],
    [
      "a length the model does not make",
      { prompt: "x", model: "gemini-omni-1.2-flash", duration: 10 },
    ],
    [
      "4 seconds from references, which always make 8",
      { prompt: "x", model: "veo-3.1", duration: 4, reference_images: ["look-0.png"] },
    ],
    ["an end frame without a start frame", { prompt: "x", end_frame: "look-1.png" }],
    [
      "references with a start frame",
      { prompt: "x", start_frame: "look-0.png", reference_images: ["look-1.png"] },
    ],
    ["a shape no model makes", { prompt: "x", aspect_ratio: "4:3" }],
  ];

  it.each(refused)("%s", async (_what, args) => {
    const expected = await run(app, "generate_video", args);
    expect(expected.ok, "the app refuses it").toBe(false);
    expect(await run(studioTools(), "generate_video", args)).toEqual(expected);
    expect(await run(jobTools(), "generate_video", args)).toEqual(expected);
  });
});

describe("generate_video answers what the app makes of an accepted call", () => {
  const accepted: [string, Record<string, unknown>][] = [
    ["no model named: the default", { prompt: "x" }],
    [
      "Omni at 4k from a start frame",
      { prompt: "x", model: "gemini-omni-1.2-flash", resolution: "4k", start_frame: "look-0.png" },
    ],
    [
      "what to leave out, to Omni, which has no field for it",
      { prompt: "x", model: "gemini-omni-1.2-flash", negative_prompt: "people" },
    ],
    [
      "Veo at 1080p in 16:9",
      { prompt: "x", model: "veo-3.1", resolution: "1080p", aspect_ratio: "16:9" },
    ],
    [
      "Omni from references",
      { prompt: "x", model: "gemini-omni-1.2-flash", reference_images: LOOKS.slice(0, 3) },
    ],
  ];

  it.each(accepted)("%s", async (_what, args) => {
    const expected = await run(app, "generate_video", args);
    expect(expected.ok, String(expected.error)).toBe(true);
    const fields = (r: Any) => ({ ok: r.ok, model: r.model, kind: r.kind, status: r.status });
    expect(fields(await run(studioTools(), "generate_video", args))).toEqual(fields(expected));
    expect(fields(await run(jobTools(), "generate_video", args))).toEqual(fields(expected));
  });
});
