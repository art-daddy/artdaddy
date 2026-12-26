import { beforeEach, describe, expect, it, vi } from "vitest";

import type { CommandRunner } from "./command";
import type { ClientToolContext } from "./context";
import { registerGenerationTools } from "./generation";
import { AUDIO_MODELS, DEFAULTS, IMAGE_IDS, IMAGE_MODELS, VIDEO_IDS } from "./genModels";
import { ClientToolRegistry } from "./registry";
import { ProjectStoreAccess, joinPath, type FsLike } from "./store";

// generation.ts leans on three side-effects: the hosted /ai/generate/* proxy
// call, the local image pre-encode (reference frames), and library persistence.
// Mock all three so no network / ffmpeg / real content-hash fs write runs.
// toB64/fromB64 are stubbed so the (mocked-away) encoded bytes never have to be
// real; registerLibraryClip returns a fixed library entry so assets are stable.
vi.mock("../api/ai", () => ({
  callAiProxy: vi.fn(),
  toB64: () => "b64data",
  fromB64: () => new Uint8Array([1, 2, 3]),
}));
vi.mock("./geminiEncode", () => ({
  encodeImageForGemini: vi.fn(),
}));
// generate_* now SUBMITS: it publishes placeholders and fires the paid call detached. The mock
// still invokes run() so every assertion about what reaches the proxy keeps its teeth, and
// swallows a throw the way the real background settle does.
vi.mock("./genJobs", () => ({
  submitGeneration: vi.fn(),
}));

import { callAiProxy } from "../api/ai";
import { encodeImageForGemini } from "./geminiEncode";
import { submitGeneration } from "./genJobs";

class MockFs implements FsLike {
  files = new Map<string, string>();
  bytes = new Map<string, Uint8Array>();
  touch(p: string): void {
    this.files.set(joinPath(p), "");
  }
  set(p: string, c: string): void {
    this.files.set(joinPath(p), c);
  }
  putBytes(p: string, b: Uint8Array): void {
    this.bytes.set(joinPath(p), b);
  }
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
    const n = joinPath(p);
    const b = this.bytes.get(n);
    if (b !== undefined) return b;
    const t = this.files.get(n);
    if (t !== undefined) return new TextEncoder().encode(t);
    throw new Error("ENOENT");
  }
  async writeBytes(p: string, b: Uint8Array): Promise<void> {
    this.bytes.set(joinPath(p), b);
  }
  async mkdir(): Promise<void> {}
}

const DIR = "C:/proj";
// The path the mocked encodeImageForGemini "returns"; ctxWith seeds its bytes so
// the real ProjectStoreAccess.readBytes call in the tools never throws ENOENT.
const ENCODED = joinPath(DIR, "internals/cache/vision/enc.jpg");

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

// A runner that never shells out (encode is mocked; generation never probes).
function noopRunner(): CommandRunner {
  return { run: vi.fn(async () => ({ code: 0, stdout: "", stderr: "" })) };
}
function ctxWith(fs: MockFs = new MockFs()): ClientToolContext {
  fs.putBytes(ENCODED, new Uint8Array([1, 2, 3]));
  return { store: new ProjectStoreAccess(DIR, fs), runner: noopRunner() };
}
// A context whose project holds the given resolvable reference stills.
function ctxWithFiles(...names: string[]): ClientToolContext {
  const fs = new MockFs();
  for (const n of names) fs.touch(joinPath(DIR, n));
  return ctxWith(fs);
}

async function runTool(
  name: string,
  args: Record<string, unknown>,
  ctx: ClientToolContext | null,
): Promise<Any> {
  const reg = new ClientToolRegistry();
  registerGenerationTools(reg, () => ctx);
  return (await reg.run(name, args)) as Any;
}

const proxy = vi.mocked(callAiProxy);
const encode = vi.mocked(encodeImageForGemini);
const submit = vi.mocked(submitGeneration);

/** The error a submitted job settled with, or null when it succeeded. */
let jobError: string | null = null;

// Resolve the proxy with a full {result, media?} DTO envelope.
function proxyDto(dto: Record<string, unknown>): void {
  proxy.mockResolvedValue(dto as Any);
}
// The (name, body) of the most recent proxy call.
function lastCall(): { name: string; body: Any } {
  const c = proxy.mock.calls[proxy.mock.calls.length - 1];
  return { name: c[0] as string, body: c[1] as Any };
}
// Resolve the proxy with a successful video DTO (1 downloadable file).
function videoOk(result: Record<string, unknown> = {}): void {
  proxyDto({ result: { ok: true, ...result }, media: [{ b64: "b", ext: ".mp4", kind: "video" }] });
}

beforeEach(() => {
  encode.mockReset().mockResolvedValue(ENCODED);
  jobError = null;
  submit.mockReset().mockImplementation(async (spec: Any) => {
    // Run the paid call exactly as the real settle does, and swallow its failure the same way:
    // the TOOL has already succeeded by returning a placeholder, so a provider error surfaces
    // later as a job failure, not as this call's result.
    try {
      await spec.run({
        orderId: "0123456789abcdef0123456789abcdef",
        orderAccepted: () => undefined,
      });
    } catch (e) {
      jobError = e instanceof Error ? e.message : String(e);
    }
    return {
      media_refs: Array.from({ length: spec.count as number }, (_, i) => `media_gen_${i}`),
      job_id: "job_1",
    };
  });
  proxy.mockReset();
  // Default: a successful single-image generation (overridden per-test as needed).
  proxyDto({ result: { ok: true }, media: [{ b64: "b", ext: ".png", kind: "image" }] });
});

// ── registration ────────────────────────────────────────────────────────────
describe("registerGenerationTools", () => {
  it("registers exactly list_models + generate_image + generate_video", () => {
    const reg = new ClientToolRegistry();
    registerGenerationTools(reg, () => null);
    expect(reg.names().sort()).toEqual(["generate_image", "generate_video", "list_models"]);
  });
});

// ── list_models ─────────────────────────────────────────────────────────────
describe("list_models", () => {
  it("returns image + video + audio models and the defaults when no type is given", async () => {
    const r = await runTool("list_models", {}, null);
    expect(r.ok).toBe(true);
    const kinds = new Set((r.models as Any[]).map((m) => m.kind));
    expect(kinds).toEqual(new Set(["image", "video", "audio"]));
    expect(r.defaults).toEqual({
      image: "gpt-image-2.5-sunburst",
      video: "gemini-omni-1.2-flash",
      tts: "gemini-3.8-flash-tts",
      music: "lyria",
    });
    expect(proxy).not.toHaveBeenCalled();
  });

  it("filters to image models when type=image", async () => {
    const r = await runTool("list_models", { type: "image" }, null);
    expect((r.models as Any[]).every((m) => m.kind === "image")).toBe(true);
    // Derived from the catalog: adding a model shouldn't need this test edited. The default comes first.
    expect((r.models as Any[]).map((m) => m.id)).toEqual([
      DEFAULTS.image,
      ...IMAGE_IDS.filter((id) => id !== DEFAULTS.image),
    ]);
  });

  it("filters to video models when type=video", async () => {
    const r = await runTool("list_models", { type: "video" }, null);
    expect((r.models as Any[]).every((m) => m.kind === "video")).toBe(true);
    expect((r.models as Any[]).map((m) => m.id)).toEqual([
      DEFAULTS.video,
      ...VIDEO_IDS.filter((id) => id !== DEFAULTS.video),
    ]);
  });

  it("filters to audio models when type=audio (upper-cased + padded input)", async () => {
    const r = await runTool("list_models", { type: "  AUDIO  " }, null);
    expect((r.models as Any[]).every((m) => m.kind === "audio")).toBe(true);
    // Derived from the catalog, not a hand-kept number: the point of this case is that the
    // FILTER is right, and a literal count only re-fails every time a model is added.
    expect((r.models as Any[]).length).toBe(AUDIO_MODELS.length);
    expect((r.models as Any[]).length).toBeGreaterThan(0);
  });
});

// ── generate_image: guards & validation ─────────────────────────────────────
describe("generate_image — guards & validation", () => {
  it.each(IMAGE_MODELS)(
    "enforces the advertised reference limit for $id without dropping inputs",
    async (model) => {
      const listed = await runTool("list_models", { type: "image" }, null);
      expect(listed.models.find((entry: Any) => entry.id === model.id).max_reference_images).toBe(
        model.max_reference_images,
      );
      for (const count of new Set([
        0,
        1,
        2,
        model.max_reference_images,
        model.max_reference_images + 1,
      ])) {
        proxy.mockClear();
        submit.mockClear();
        encode.mockClear();
        const refs = Array.from({ length: count }, (_, index) => `reference-${index}.png`);
        const result = await runTool(
          "generate_image",
          { prompt: "Create a headshot", model: model.id, reference_images: refs },
          ctxWithFiles(...refs),
        );
        if (count > model.max_reference_images) {
          expect(result.ok).toBe(false);
          expect(String(result.error)).toContain(String(model.max_reference_images));
          expect(submit).not.toHaveBeenCalled();
          expect(proxy).not.toHaveBeenCalled();
          expect(encode).not.toHaveBeenCalled();
        } else {
          expect(result.ok).toBe(true);
          expect(submit).toHaveBeenCalledTimes(1);
          expect(lastCall().body.args.reference_images ?? []).toEqual(
            refs.map((_, index) => `ref${index}`),
          );
          expect(encode).toHaveBeenCalledTimes(count);
        }
      }
    },
  );

  it.each(["reference.png", [null], [42], [""], ["   "]])(
    "rejects malformed references before side effects (%j)",
    async (refs) => {
      const result = await runTool(
        "generate_image",
        { prompt: "Create a headshot", reference_images: refs },
        ctxWithFiles("reference.png"),
      );
      expect(result.ok).toBe(false);
      expect(result.error).toContain("reference_images");
      expect(submit).not.toHaveBeenCalled();
      expect(proxy).not.toHaveBeenCalled();
    },
  );

  // The MAI edits route takes up to five references (owner, 1 Dec 2026, art-daddy/backlog#13); MAI Image 2.5 took one.
  it("lets the MAI 2.7 models take five reference images, and refuses a sixth before creating a job or calling the provider", async () => {
    const five = Array.from({ length: 5 }, (_, index) => `look-${index}.png`);
    for (const model of ["mai-image-2.7", "mai-image-2.7-flash"]) {
      proxy.mockClear();
      submit.mockClear();
      encode.mockClear();
      const taken = await runTool(
        "generate_image",
        { prompt: "Create a headshot", model, reference_images: five },
        ctxWithFiles(...five),
      );
      expect(taken.ok, model).toBe(true);
      expect(lastCall().body.args.reference_images, model).toEqual(
        five.map((_, index) => `ref${index}`),
      );
      proxy.mockClear();
      submit.mockClear();
      encode.mockClear();
      const six = [...five, "look-5.png"];
      const result = await runTool(
        "generate_image",
        { prompt: "Create a headshot", model, reference_images: six },
        ctxWithFiles(...six),
      );
      expect(result.ok, model).toBe(false);
      expect(String(result.error)).toContain(`${model} supports at most 5 reference image(s)`);
      expect(submit).not.toHaveBeenCalled();
      expect(proxy).not.toHaveBeenCalled();
      expect(encode).not.toHaveBeenCalled();
    }
  });

  it("returns NOT_READY when the runtime context is null", async () => {
    const r = await runTool("generate_image", { prompt: "a cat" }, null);
    expect(r.ok).toBe(false);
    expect(String(r.error)).toContain("runtime not ready");
    expect(proxy).not.toHaveBeenCalled();
  });

  it("rejects a missing prompt", async () => {
    const r = await runTool("generate_image", {}, ctxWith());
    expect(r.ok).toBe(false);
    expect(String(r.error)).toContain("prompt is required");
  });

  it("rejects a whitespace-only prompt", async () => {
    const r = await runTool("generate_image", { prompt: "   " }, ctxWith());
    expect(r.ok).toBe(false);
    expect(String(r.error)).toContain("prompt is required");
  });

  it("rejects an unknown image model and lists the options", async () => {
    const r = await runTool("generate_image", { prompt: "x", model: "made-up" }, ctxWith());
    expect(r.ok).toBe(false);
    expect(String(r.error)).toContain("unknown image model");
    expect(String(r.error)).toContain("nano-banana");
  });

  it("rejects a video model id for an image request (wrong kind)", async () => {
    const r = await runTool("generate_image", { prompt: "x", model: "veo-3.1" }, ctxWith());
    expect(r.ok).toBe(false);
    expect(String(r.error)).toContain("unknown image model");
  });

  it("rejects an invalid quality for a model that declares qualities", async () => {
    const r = await runTool(
      "generate_image",
      { prompt: "x", model: "gpt-image-1.5", quality: "ultra" },
      ctxWith(),
    );
    expect(r.ok).toBe(false);
    expect(String(r.error)).toContain("quality must be one of");
  });

  it("rejects an invalid resolution for a model that declares resolutions", async () => {
    const r = await runTool(
      "generate_image",
      { prompt: "x", model: "nano-banana-pro", resolution: "8K" },
      ctxWith(),
    );
    expect(r.ok).toBe(false);
    expect(String(r.error)).toContain("resolution must be one of");
  });

  it("rejects an aspect ratio the model does not support", async () => {
    const r = await runTool(
      "generate_image",
      { prompt: "x", model: "nano-banana", aspect_ratio: "21:9" },
      ctxWith(),
    );
    expect(r.ok).toBe(false);
    expect(String(r.error)).toContain("aspect_ratio must be one of");
  });

  it("errors when a reference image cannot be resolved", async () => {
    const r = await runTool(
      "generate_image",
      { prompt: "x", model: "nano-banana", reference_images: ["nope.png"] },
      ctxWith(),
    );
    expect(r.ok).toBe(false);
    expect(String(r.error)).toContain("reference image not found: nope.png");
  });
});

// ── generate_image: model + param resolution ────────────────────────────────
describe("generate_image — model & param resolution", () => {
  it("uses the default model (GPT Image 2.5 Sunburst at high quality) and 9:16 with no project open", async () => {
    const r = await runTool("generate_image", { prompt: "a cat" }, ctxWith());
    expect(r.ok).toBe(true);
    expect(r.model).toBe("gpt-image-2.5-sunburst");
    const { name, body } = lastCall();
    expect(name).toBe("generate_image");
    expect(body.args.provider).toBe("gpt-image");
    expect(body.args.backend_id).toBe("gpt-image-2.5-sunburst");
    expect(body.args.aspect_ratio).toBe("9:16");
    expect(body.args.count).toBe(1);
    expect(body.args.resolution).toBe("1K"); // defaulted to the model's first so the server enforces aspect (R11-1)
    // Always sent: the vendor's own default is auto, which may pick its dearest quality.
    expect(body.args.quality).toBe("high");
  });

  it("sends a call that names no aspect ratio in the shape nearest the open project's", async () => {
    for (const [canvas, aspect] of [
      [{ width: 1920, height: 1080 }, "16:9"],
      [{ width: 1080, height: 1080 }, "1:1"],
      [{ width: 1440, height: 1080 }, "16:9"],
      [{ width: 1080, height: 1440 }, "9:16"],
      [{ width: 1080, height: 1350 }, "1:1"],
    ] as const) {
      const fs = new MockFs();
      fs.set(
        joinPath(DIR, "internals/timeline.json"),
        JSON.stringify({ canvas: { ...canvas, fps: 30 } }),
      );
      const r = await runTool("generate_image", { prompt: "a cat" }, ctxWith(fs));
      expect(r.ok, JSON.stringify(canvas)).toBe(true);
      expect(lastCall().body.args.aspect_ratio, JSON.stringify(canvas)).toBe(aspect);
      // What was asked for wins over the project's shape.
      await runTool("generate_image", { prompt: "a cat", aspect_ratio: "9:16" }, ctxWith(fs));
      expect(lastCall().body.args.aspect_ratio).toBe("9:16");
    }
  });

  // What to leave out reaches every image model (genModels.conformance.test.ts walks them all): in the model's own field, or as
  // the prompt's last line. The agent is told which, and what is kept with the picture holds the two apart.
  it("puts what to leave out at the end of the prompt on a model without a field for it, and says so", async () => {
    const r = await runTool(
      "generate_image",
      { prompt: "a cat", model: "gpt-image-2.5-sunburst", negative_prompt: " text, watermark. " },
      ctxWith(),
    );
    expect(r.ok).toBe(true);
    expect(lastCall().body.args.prompt).toBe("a cat\nDo not include: text, watermark.");
    expect(lastCall().body.args).not.toHaveProperty("negative_prompt");
    expect(String(r.note)).toContain("went into the prompt");
    expect(submit.mock.calls.at(-1)?.[0].source).toMatchObject({
      prompt: "a cat",
      negative_prompt: "text, watermark.",
    });
    const own = await runTool(
      "generate_image",
      { prompt: "a cat", model: "nano-banana-pro", negative_prompt: "text" },
      ctxWith(),
    );
    expect(lastCall().body.args).toMatchObject({ prompt: "a cat", negative_prompt: "text" });
    expect(own.note).toBeUndefined();
  });

  it("passes a valid gemini resolution through as a resolution lever", async () => {
    await runTool(
      "generate_image",
      { prompt: "x", model: "nano-banana-pro", resolution: "2K" },
      ctxWith(),
    );
    expect(lastCall().body.args.resolution).toBe("2K");
    expect(lastCall().body.args.size).toBeUndefined(); // client never sends raw pixels
  });

  it("refuses a size or a quality the model has no choice of, before anything is spent, and names one that has", async () => {
    for (const [asked, taker] of [
      [{ resolution: "2K" }, "nano-banana-pro"],
      [{ resolution: "4K" }, "nano-banana-pro"],
      [{ quality: "high" }, "gpt-image-2"],
      [{ quality: "max" }, "gpt-image-2.5-sunburst"],
      [{ quality: "ultra" }, "no image model has ultra"],
    ] as const) {
      const r = await runTool(
        "generate_image",
        { prompt: "x", model: "nano-banana", ...asked },
        ctxWith(),
      );
      expect(r.ok, JSON.stringify(asked)).toBe(false);
      expect(String(r.error), JSON.stringify(asked)).toContain("nano-banana has no choice of");
      expect(String(r.error), JSON.stringify(asked)).toContain(taker);
    }
    expect(proxy).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
  });

  it("makes the picture when the size is the one the model makes, or a setting only says as usual", async () => {
    for (const asked of [
      { resolution: "1K" },
      { resolution: "1k" },
      ...["", "auto", "default", "standard"].flatMap((usual) => [
        { resolution: usual },
        { quality: usual },
      ]),
    ]) {
      const r = await runTool(
        "generate_image",
        { prompt: "x", model: "nano-banana", ...asked },
        ctxWith(),
      );
      expect(r.ok, `${JSON.stringify(asked)}: ${String(r.error)}`).toBe(true);
      expect(lastCall().body.args.resolution, JSON.stringify(asked)).toBeUndefined();
      expect(lastCall().body.args.quality, JSON.stringify(asked)).toBeUndefined();
    }
  });

  // From reference pictures MAI makes one picture at a shape and size of its own, whatever was asked.
  it("refuses more than one picture, a size or a shape from a MAI model's reference pictures, before anything is spent", async () => {
    for (const model of ["mai-image-2.7", "mai-image-2.7-flash"])
      for (const [asked, says] of [
        [{ count: 2 }, "makes one picture with reference_images"],
        [{ resolution: "2K" }, "picks the size itself with reference_images"],
        [{ aspect_ratio: "16:9" }, "picks the shape itself with reference_images"],
      ] as const) {
        const r = await runTool(
          "generate_image",
          { prompt: "x", model, reference_images: ["ref.png"], ...asked },
          ctxWithFiles("ref.png"),
        );
        expect(r.ok, `${model} ${JSON.stringify(asked)}`).toBe(false);
        expect(String(r.error)).toContain(`${model} ${says}`);
        expect(String(r.error), "names a model that can").toMatch(/use a model that makes .*: \w/);
      }
    expect(proxy).not.toHaveBeenCalled();
    expect(encode).not.toHaveBeenCalled();
  });

  it("sends gpt-image-1.5 the levers (aspect_ratio + quality), never a pixel size", async () => {
    await runTool(
      "generate_image",
      { prompt: "x", model: "gpt-image-1.5", quality: "high" },
      ctxWith(),
    );
    const { body } = lastCall();
    expect(body.args.provider).toBe("gpt-image");
    expect(body.args.aspect_ratio).toBe("9:16");
    expect(body.args.quality).toBe("high");
    expect(body.args.size).toBeUndefined();
  });

  it("sends gpt-image-2 the resolution lever, never a pixel size", async () => {
    await runTool(
      "generate_image",
      { prompt: "x", model: "gpt-image-2", aspect_ratio: "16:9", resolution: "4K" },
      ctxWith(),
    );
    const { body } = lastCall();
    expect(body.args.aspect_ratio).toBe("16:9");
    expect(body.args.resolution).toBe("4K");
    expect(body.args.size).toBeUndefined();
  });

  it("defaults gpt-image-2's resolution to the model's first + sends no pixel size (R11-1)", async () => {
    await runTool("generate_image", { prompt: "x", model: "gpt-image-2" }, ctxWith());
    const { body } = lastCall();
    expect(body.args.aspect_ratio).toBe("9:16");
    expect(body.args.resolution).toBe("1K"); // parity with established NLEs: default so the server maps a concrete size
    expect(body.args.size).toBeUndefined(); // no client-derived pixel size -> server maps aspect+resolution
  });

  it("sends a MAI 2.7 model the aspect_ratio and resolution levers (1K unless 2K is asked), never width/height", async () => {
    for (const [model, backend] of [
      ["mai-image-2.7", "MAI-Image-2.7"],
      ["mai-image-2.7-flash", "MAI-Image-2.7-Flash"],
    ]) {
      await runTool("generate_image", { prompt: "x", model, aspect_ratio: "16:9" }, ctxWith());
      const { body } = lastCall();
      expect(body.args.provider, model).toBe("mai");
      expect(body.args.backend_id, model).toBe(backend);
      expect(body.args.aspect_ratio, model).toBe("16:9");
      expect(body.args.resolution, model).toBe("1K");
      expect(body.args.width, model).toBeUndefined();
      expect(body.args.height, model).toBeUndefined();
      await runTool("generate_image", { prompt: "x", model, resolution: "2K" }, ctxWith());
      expect(lastCall().body.args.resolution, model).toBe("2K");
    }
  });

  it("refuses 4K on a MAI 2.7 model, whose largest size is 2K, before calling the provider", async () => {
    for (const model of ["mai-image-2.7", "mai-image-2.7-flash"]) {
      proxy.mockClear();
      const r = await runTool(
        "generate_image",
        { prompt: "x", model, resolution: "4K" },
        ctxWith(),
      );
      expect(r.ok, model).toBe(false);
      expect(String(r.error)).toContain(`${model} resolution must be one of ["1K","2K"]`);
      expect(proxy).not.toHaveBeenCalled();
    }
  });

  // MAI Image 2.5 was retired by Microsoft and is no longer offered, but an agent, an outside agent, a project's notes or
  // an old eval case can still name it: by its id, its vendor id or its label. Such a call is made by MAI Image 2.7, with
  // the references 2.7 takes (2.5 took one), and is never refused for naming it.
  it.each(["mai-image-2.5", "MAI-Image-2.5", "MAI Image 2.5", " mai_image_2.5 "])(
    "makes a call that names the retired MAI Image 2.5 (%j) with MAI Image 2.7",
    async (name) => {
      const refs = ["first.png", "second.png"];
      const r = await runTool(
        "generate_image",
        { prompt: "Create a headshot", model: name, reference_images: refs },
        ctxWithFiles(...refs),
      );
      expect(r.ok, String(r.error)).toBe(true);
      expect(r.model).toBe("mai-image-2.7");
      expect(submit.mock.calls.at(-1)?.[0].model).toBe("mai-image-2.7");
      const { name: proxyName, body } = lastCall();
      expect(proxyName).toBe("generate_image");
      expect(body.args.provider).toBe("mai");
      expect(body.args.backend_id).toBe("MAI-Image-2.7");
      // With references its picture has a shape and a size of its own, so neither is asked of it.
      expect(body.args).not.toHaveProperty("resolution");
      expect(body.args).not.toHaveProperty("aspect_ratio");
      expect(body.args.reference_images).toEqual(["ref0", "ref1"]);
      expect(jobError).toBeNull();
    },
  );

  it("does not let a retired image model's name reach the video tool", async () => {
    const r = await runTool("generate_video", { prompt: "x", model: "mai-image-2.5" }, ctxWith());
    expect(r.ok).toBe(false);
    expect(String(r.error)).toContain("unknown video model");
    expect(proxy).not.toHaveBeenCalled();
  });

  it("clamps count to the model's max_images and forwards seed + negative_prompt", async () => {
    await runTool(
      "generate_image",
      { prompt: "x", model: "nano-banana", count: 10, seed: 42, negative_prompt: "blurry" },
      ctxWith(),
    );
    const { body } = lastCall();
    expect(body.args.count).toBe(4);
    expect(body.args.seed).toBe(42);
    expect(body.args.negative_prompt).toBe("blurry");
  });

  it("floors count=0 back up to 1", async () => {
    await runTool("generate_image", { prompt: "x", model: "nano-banana", count: 0 }, ctxWith());
    expect(lastCall().body.args.count).toBe(1);
  });

  it("encodes a resolvable reference image and forwards it as a media key", async () => {
    const r = await runTool(
      "generate_image",
      { prompt: "x", model: "nano-banana", reference_images: ["ref.png"] },
      ctxWithFiles("ref.png"),
    );
    expect(r.ok).toBe(true);
    expect(encode).toHaveBeenCalledTimes(1);
    const { body } = lastCall();
    expect(body.args.reference_images).toEqual(["ref0"]);
    expect(body.media.ref0).toEqual({ b64: "b64data", ext: ".jpg" });
  });
});

// ── generate_image: submission & proxy responses ────────────────────────────
describe("generate_image — submission & proxy responses", () => {
  const spec = (): Any => submit.mock.calls[0][0] as Any;

  it("hands back a placeholder per image instead of waiting for the call", async () => {
    proxyDto({ result: { ok: true }, media: [{ b64: "b", ext: ".png", kind: "image" }] });
    const r = await runTool("generate_image", { prompt: "x", model: "nano-banana" }, ctxWith());
    expect(r.ok).toBe(true);
    expect(r.model).toBe("nano-banana");
    expect(r.status).toBe("generating");
    expect(r.count).toBe(1);
    expect(r.assets).toEqual([{ media_ref: "media_gen_0", kind: "image" }]);
    expect(spec().tool).toBe("generate_image");
    expect(spec().mediaKind).toBe("image");
  });

  it("uses an explicit name when supplied", async () => {
    await runTool("generate_image", { prompt: "x", model: "nano-banana", name: "hero" }, ctxWith());
    expect(spec().filename(0)).toBe("hero");
  });

  // The name is chosen BEFORE the call, so it cannot depend on what came back.
  it("names the placeholder without consulting the provider's response", async () => {
    proxyDto({ result: { ok: true }, media: [{ b64: "b" }] });
    await runTool("generate_image", { prompt: "x", model: "nano-banana" }, ctxWith());
    expect(spec().filename(0)).toBe("generated-1.png");
  });

  it("asks for one placeholder per requested image", async () => {
    proxyDto({
      result: { ok: true },
      media: [
        { b64: "a", ext: ".png" },
        { b64: "b", ext: ".jpg" },
      ],
    });
    const r = await runTool(
      "generate_image",
      { prompt: "x", model: "nano-banana", count: 2 },
      ctxWith(),
    );
    expect(r.count).toBe(2);
    expect((r.assets as Any[]).length).toBe(2);
    expect(spec().count).toBe(2);
    expect(spec().filename(1)).toBe("generated-2.png");
  });

  it("treats a missing result envelope as success (dto.result ?? {})", async () => {
    proxyDto({ media: [{ b64: "b", ext: ".png" }] });
    const r = await runTool("generate_image", { prompt: "x", model: "nano-banana" }, ctxWith());
    expect(r.ok).toBe(true);
    expect(jobError).toBeNull();
  });

  // Every case below used to fail the CALL. Now the call has already succeeded by handing back a
  // placeholder, so the reason has to reach the JOB instead -- if it did not, the failure would
  // be invisible to everyone.
  it("fails the job on a rate-limit, with the switch-model hint", async () => {
    proxyDto({ result: { ok: false, reason: "rate_limited" } });
    const r = await runTool("generate_image", { prompt: "x", model: "nano-banana" }, ctxWith());
    expect(r.ok).toBe(true);
    expect(String(jobError)).toContain("rate-limited");
    expect(String(jobError)).toContain("DIFFERENT image model");
  });

  it("fails the job with the model-side error", async () => {
    proxyDto({ result: { ok: false, error: "provider down" } });
    const r = await runTool("generate_image", { prompt: "x", model: "nano-banana" }, ctxWith());
    expect(r.ok).toBe(true);
    expect(jobError).toBe("provider down");
  });

  it("fails the job with a default message when the model gives none", async () => {
    proxyDto({ result: { ok: false } });
    await runTool("generate_image", { prompt: "x", model: "nano-banana" }, ctxWith());
    expect(jobError).toBe("image generation failed");
  });

  it("fails the job when the proxy returns no images", async () => {
    proxyDto({ result: { ok: true }, media: [] });
    await runTool("generate_image", { prompt: "x", model: "nano-banana" }, ctxWith());
    expect(String(jobError)).toContain("returned no images");
  });

  it("fails the job when the proxy omits media entirely (dto.media ?? [])", async () => {
    proxyDto({ result: { ok: true } });
    await runTool("generate_image", { prompt: "x", model: "nano-banana" }, ctxWith());
    expect(String(jobError)).toContain("returned no images");
  });

  it("fails the job on a proxy transport failure (Error)", async () => {
    proxy.mockRejectedValue(new Error("net down"));
    const r = await runTool("generate_image", { prompt: "x", model: "nano-banana" }, ctxWith());
    expect(r.ok).toBe(true);
    expect(jobError).toBe("net down");
  });

  it("fails the job on a proxy transport failure (non-Error)", async () => {
    proxy.mockRejectedValue("boom");
    const r = await runTool("generate_image", { prompt: "x", model: "nano-banana" }, ctxWith());
    expect(r.ok).toBe(true);
    expect(jobError).toBe("boom");
  });
});

// ── generate_video: guards & validation ─────────────────────────────────────
describe("generate_video — guards & validation", () => {
  it("returns NOT_READY when the runtime context is null", async () => {
    const r = await runTool("generate_video", { prompt: "a dog" }, null);
    expect(r.ok).toBe(false);
    expect(String(r.error)).toContain("runtime not ready");
    expect(proxy).not.toHaveBeenCalled();
  });

  it("rejects a missing prompt", async () => {
    const r = await runTool("generate_video", {}, ctxWith());
    expect(r.ok).toBe(false);
    expect(String(r.error)).toContain("prompt is required");
  });

  it("rejects an unknown video model and lists the options", async () => {
    const r = await runTool("generate_video", { prompt: "x", model: "made-up" }, ctxWith());
    expect(r.ok).toBe(false);
    expect(String(r.error)).toContain("unknown video model");
    expect(String(r.error)).toContain("veo-3.1");
  });

  it("rejects an image model id for a video request (wrong kind)", async () => {
    const r = await runTool("generate_video", { prompt: "x", model: "nano-banana" }, ctxWith());
    expect(r.ok).toBe(false);
    expect(String(r.error)).toContain("unknown video model");
  });

  it("rejects an end frame without a start frame", async () => {
    const r = await runTool("generate_video", { prompt: "x", end_frame: "b.png" }, ctxWith());
    expect(r.ok).toBe(false);
    expect(String(r.error)).toContain("end_frame requires start_frame");
  });

  it("rejects combining reference images with a start frame", async () => {
    const r = await runTool(
      "generate_video",
      { prompt: "x", start_frame: "a.png", reference_images: ["r.png"] },
      ctxWith(),
    );
    expect(r.ok).toBe(false);
    expect(String(r.error)).toContain("reference_images is a separate mode");
  });

  it("rejects an invalid resolution", async () => {
    const r = await runTool("generate_video", { prompt: "x", resolution: "4K" }, ctxWith());
    expect(r.ok).toBe(false);
    expect(String(r.error)).toContain("resolution must be one of");
  });

  it("rejects an aspect ratio the model does not support", async () => {
    const r = await runTool("generate_video", { prompt: "x", aspect_ratio: "1:1" }, ctxWith());
    expect(r.ok).toBe(false);
    expect(String(r.error)).toContain("aspect_ratio must be one of");
  });

  it("errors (via the encode try/catch) when a start frame cannot be resolved", async () => {
    videoOk();
    const r = await runTool("generate_video", { prompt: "x", start_frame: "nope.png" }, ctxWith());
    expect(r.ok).toBe(false);
    expect(String(r.error)).toContain("frame not found: nope.png");
  });
});

// ── generate_video: model + param resolution ────────────────────────────────
describe("generate_video — model & param resolution", () => {
  it("uses the default model (Gemini Omni 1.2 Flash) with 8s duration + audio on, 9:16 with no project open", async () => {
    videoOk();
    const r = await runTool("generate_video", { prompt: "a dog" }, ctxWith());
    expect(r.ok).toBe(true);
    expect(r.model).toBe("gemini-omni-1.2-flash");
    const { name, body } = lastCall();
    expect(name).toBe("generate_video");
    expect(body.args.provider).toBe("gemini");
    expect(body.args.backend_id).toBe("gemini-omni-1.2-flash");
    expect(body.args.aspect_ratio).toBe("9:16");
    expect(body.args.duration).toBe(8);
    expect(body.args.generate_audio).toBe(true);
  });

  it("sends a clip that names no aspect ratio in a wide project's shape", async () => {
    videoOk();
    const fs = new MockFs();
    fs.set(
      joinPath(DIR, "internals/timeline.json"),
      JSON.stringify({ canvas: { width: 1920, height: 1080, fps: 30 } }),
    );
    expect((await runTool("generate_video", { prompt: "a dog" }, ctxWith(fs))).ok).toBe(true);
    expect(lastCall().body.args.aspect_ratio).toBe("16:9");
  });

  it("refuses more reference pictures than the model takes, and any on a model with none, before anything is spent", async () => {
    for (const [model, refs] of [
      ["veo-3.1", ["a.png", "b.png", "c.png", "d.png"]],
      ["veo-3.1-lite", ["a.png"]],
    ] as const) {
      proxy.mockClear();
      const r = await runTool(
        "generate_video",
        { prompt: "x", model, reference_images: [...refs] },
        ctxWithFiles(...refs),
      );
      expect(r.ok, model).toBe(false);
      expect(proxy, model).not.toHaveBeenCalled();
    }
  });

  it("forwards resolution, seed, negative_prompt and generate_audio=false", async () => {
    videoOk();
    await runTool(
      "generate_video",
      {
        prompt: "x",
        model: "veo-3.1-fast",
        resolution: "1080p",
        seed: 7,
        negative_prompt: "shaky",
        generate_audio: false,
      },
      ctxWith(),
    );
    const { body } = lastCall();
    expect(body.args.resolution).toBe("1080p");
    expect(body.args.seed).toBe(7);
    expect(body.args.negative_prompt).toBe("shaky");
    expect(body.args.generate_audio).toBe(false);
  });

  it("encodes start + end frames into interpolation media keys", async () => {
    videoOk();
    const r = await runTool(
      "generate_video",
      { prompt: "x", start_frame: "ref.png", end_frame: "ref2.png" },
      ctxWithFiles("ref.png", "ref2.png"),
    );
    expect(r.ok).toBe(true);
    expect(encode).toHaveBeenCalledTimes(2);
    const { body } = lastCall();
    expect(body.args.start_frame).toBe("start_frame");
    expect(body.args.end_frame).toBe("end_frame");
    expect(body.media.start_frame).toEqual({ b64: "b64data", ext: ".jpg" });
    expect(body.media.end_frame).toEqual({ b64: "b64data", ext: ".jpg" });
  });

  it("encodes reference images into an 8 s clip", async () => {
    videoOk();
    const r = await runTool(
      "generate_video",
      { prompt: "x", reference_images: ["ref.png"] },
      ctxWithFiles("ref.png"),
    );
    expect(r.ok).toBe(true);
    const { body } = lastCall();
    expect(body.args.reference_images).toEqual(["vref0"]);
    expect(body.media.vref0).toEqual({ b64: "b64data", ext: ".jpg" });
    expect(body.args.duration).toBe(8);
  });

  it("refuses another length than 8 s from reference images before anything is spent", async () => {
    videoOk();
    for (const model of ["veo-3.1", "gemini-omni-1.2-flash"]) {
      const asked = { prompt: "x", model, reference_images: ["ref.png"] };
      const r = await runTool("generate_video", { ...asked, duration: 4 }, ctxWithFiles("ref.png"));
      expect(r).toMatchObject({ ok: false });
      expect(String(r.error)).toContain(`${model} makes 8 seconds with reference_images`);
      expect(proxy, model).not.toHaveBeenCalled();
      expect(encode, model).not.toHaveBeenCalled();
      const eight = await runTool(
        "generate_video",
        { ...asked, duration: 8 },
        ctxWithFiles("ref.png"),
      );
      expect(eight.ok, model).toBe(true);
      proxy.mockClear();
      encode.mockClear();
    }
  });

  it("refuses a length the model does not make before anything is spent, never making another one instead", async () => {
    videoOk();
    for (const duration of [5, 5.7, 12, 60, -4]) {
      const r = await runTool(
        "generate_video",
        { prompt: "x", model: "veo-3.1", duration },
        ctxWith(),
      );
      expect(r, String(duration)).toMatchObject({ ok: false });
      expect(String(r.error)).toContain("veo-3.1 duration must be one of [4,6,8] seconds");
    }
    expect(proxy).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
  });

  it("honours a non-default duration when there are no reference images", async () => {
    videoOk();
    await runTool("generate_video", { prompt: "x", duration: 6 }, ctxWith());
    expect(lastCall().body.args.duration).toBe(6);
  });

  it("falls back to an 8s duration when duration=0", async () => {
    videoOk();
    await runTool("generate_video", { prompt: "x", duration: 0 }, ctxWith());
    expect(lastCall().body.args.duration).toBe(8);
  });

  // Gemini Omni always makes its sound; the server refuses a silent one after the person approved the price, so the tool refuses it
  // first, in the server's words, and spends nothing. It has no field for what to leave out, so that goes into the prompt.
  it("refuses a silent clip on gemini-omni-1.2-flash before anything is sent", async () => {
    videoOk();
    const model = "gemini-omni-1.2-flash";
    const silent = await runTool(
      "generate_video",
      { prompt: "x", model, generate_audio: false },
      ctxWith(),
    );
    expect(silent).toMatchObject({ ok: false });
    expect(String(silent.error)).toContain(`${model} always makes its audio`);
    expect(proxy).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
  });

  it("puts what to leave out at the end of the prompt on gemini-omni-1.2-flash, and says so", async () => {
    videoOk();
    const r = await runTool(
      "generate_video",
      { prompt: "x", model: "gemini-omni-1.2-flash", negative_prompt: "shaky" },
      ctxWith(),
    );
    expect(r).toMatchObject({ ok: true });
    expect(String(r.note)).toContain("went into the prompt");
    expect(lastCall().body.args.prompt).toBe("x\nDo not include: shaky.");
    expect(lastCall().body.args).not.toHaveProperty("negative_prompt");
  });

  it("makes a gemini-omni-1.2-flash clip with its sound, sending no blank negative prompt", async () => {
    videoOk();
    const r = await runTool(
      "generate_video",
      { prompt: "x", model: "gemini-omni-1.2-flash", negative_prompt: "  ", resolution: "4k" },
      ctxWith(),
    );
    expect(r).toMatchObject({ ok: true, model: "gemini-omni-1.2-flash" });
    const { body } = lastCall();
    expect(body.args).toMatchObject({
      provider: "gemini",
      backend_id: "gemini-omni-1.2-flash",
      resolution: "4k",
      generate_audio: true,
    });
    expect(body.args).not.toHaveProperty("negative_prompt");
  });
});

// ── generate_video: submission & proxy responses ────────────────────────────
describe("generate_video — submission & proxy responses", () => {
  const spec = (): Any => submit.mock.calls[0][0] as Any;

  it("hands back a placeholder instead of waiting for the render", async () => {
    videoOk({ controls: { seed: 9 } });
    const r = await runTool("generate_video", { prompt: "x" }, ctxWith());
    expect(r.ok).toBe(true);
    expect(r.kind).toBe("video");
    expect(r.model).toBe(DEFAULTS.video);
    expect(r.status).toBe("generating");
    expect(r.media_ref).toBe("media_gen_0");
    expect(r.path).toBeUndefined(); // the model gets a ref, never a path
    expect(spec().tool).toBe("generate_video");
    expect(spec().mediaKind).toBe("video");
    // `controls` can no longer be echoed: it is only known once the call returns, and by then
    // this result is long gone.
    expect(r.controls).toBeUndefined();
  });

  it("carries the requested duration onto the placeholder", async () => {
    videoOk();
    await runTool("generate_video", { prompt: "x", duration: 6 }, ctxWith());
    expect(spec().durationS).toBe(6);
    expect(spec().label).toContain("6s");
  });

  it("uses an explicit name when supplied", async () => {
    videoOk();
    await runTool("generate_video", { prompt: "x", name: "clip" }, ctxWith());
    expect(spec().filename(0)).toBe("clip");
  });

  it("names the placeholder without consulting the provider's response", async () => {
    proxyDto({ result: { ok: true }, media: [{ b64: "b" }] });
    await runTool("generate_video", { prompt: "x" }, ctxWith());
    expect(spec().filename(0)).toBe("generated.mp4");
  });

  it("treats a missing result envelope as success (dto.result ?? {})", async () => {
    proxyDto({ media: [{ b64: "b", ext: ".mp4" }] });
    const r = await runTool("generate_video", { prompt: "x" }, ctxWith());
    expect(r.ok).toBe(true);
    expect(jobError).toBeNull();
  });

  it("fails the job with the model-side error", async () => {
    proxyDto({ result: { ok: false, error: "render failed" } });
    const r = await runTool("generate_video", { prompt: "x" }, ctxWith());
    expect(r.ok).toBe(true);
    expect(jobError).toBe("render failed");
  });

  it("fails the job with a default message when the model gives none", async () => {
    proxyDto({ result: { ok: false } });
    await runTool("generate_video", { prompt: "x" }, ctxWith());
    expect(jobError).toBe("video generation failed");
  });

  it("fails the job when the proxy returns no downloadable file", async () => {
    proxyDto({ result: { ok: true }, media: [] });
    await runTool("generate_video", { prompt: "x" }, ctxWith());
    expect(String(jobError)).toContain("no downloadable file");
  });

  it("fails the job when the proxy omits media entirely (dto.media ?? [])", async () => {
    proxyDto({ result: { ok: true } });
    await runTool("generate_video", { prompt: "x" }, ctxWith());
    expect(String(jobError)).toContain("no downloadable file");
  });

  it("fails the job on a proxy transport failure (Error)", async () => {
    proxy.mockRejectedValue(new Error("net down"));
    const r = await runTool("generate_video", { prompt: "x" }, ctxWith());
    expect(r.ok).toBe(true);
    expect(jobError).toBe("net down");
  });

  it("fails the job on a proxy transport failure (non-Error)", async () => {
    proxy.mockRejectedValue("boom");
    const r = await runTool("generate_video", { prompt: "x" }, ctxWith());
    expect(r.ok).toBe(true);
    expect(jobError).toBe("boom");
  });
});
