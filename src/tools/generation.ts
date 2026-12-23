// AI generation tools (client): model selection + validation + result persistence
// live here; the thin /ai/generate/* proxies make only the authed provider call.
// list_models has NO external call at all — it's a pure client-side catalog.
import { callAiProxy, toB64 } from "../api/ai";
import { RateLimitError } from "../api/http";
import { RATE_LIMITED_TOLD } from "../lib/forThePerson";
import { openDocumentByDir } from "../project/openDocuments";
import type { Timeline } from "../timeline/model";
import type { ClientToolContext } from "./context";
import {
  callAspect,
  callPrompt,
  callQuality,
  callResolution,
  type CanvasShape,
  DEFAULTS,
  IMAGE_IDS,
  imageCount,
  imageReferences,
  imageRefusal,
  listModelsReply,
  resolveGenModel,
  videoAudio,
  videoReferenceRefusal,
  videoReferences,
  videoRefusal,
  videoSeconds,
  VIDEO_IDS,
} from "./genModels";
import { encodeImageForGemini } from "./geminiEncode";
import { submitGeneration } from "./genJobs";
import { decodeImages, decodeVideo, GeneratedResultError } from "./generationResults";
import type { ClientToolRegistry } from "./registry";
import { unresolvedRefError } from "./refState";
import { INTERNAL_DIR, joinPath } from "./store";

type Result = Record<string, unknown>;
const NOT_READY: Result = { ok: false, error: "client tool runtime not ready" };

/** The extension of the file a picture is sent as: a JPEG of most stills, the PNG drawn from an SVG
 *  (geminiEncode.ts encodeImageForGemini). */
const extOfFile = (path: string): string => /\.[a-z0-9]+$/i.exec(path)?.[0].toLowerCase() ?? ".jpg";

/** The vendor is too busy for this model: hybrid guidance for the model (switch model, or ask the user), in the tool's own words.
 *
 *  Still a `RateLimitError`, never a plain Error: once the server has taken the order, the job ends only on an error it can tell is
 *  the server's verdict (`isOrderVerdict`). Reworded into a plain Error, the busy verdict left the placeholder "generating" for the
 *  rest of the session and the agent was never told (art-daddy/backlog#151). */
function rateLimited(id: string, kind: "image" | "video"): RateLimitError {
  return new RateLimitError(
    `${id} ${RATE_LIMITED_TOLD}. Do NOT retry the same model — either switch to a DIFFERENT ${kind} model (call list_models for options), or if none is available, tell the user it's rate-limited and to try again shortly.`,
  );
}

/** Name the reference image as a suspect when a generation is refused while one is attached.
 *
 *  Veo refuses a photoreal HUMAN likeness used as a reference and blames the PROMPT for it
 *  ("violated usage guidelines … try rephrasing"), which sends the caller rewriting the one
 *  thing that is not at fault — measured over three shots, rewording never helped and dropping
 *  the reference passed first try. We cannot change the provider's text, only stop it being
 *  the whole story. */
function withReferenceHint(error: string, provArgs: Record<string, unknown>): string {
  const refs = provArgs.reference_images;
  const n = Array.isArray(refs) ? refs.length : 0;
  if (!n || !/filter|safety|guideline|violat|blocked|refus/i.test(error)) return error;
  return (
    `${error}\n\nNOTE: ${n} reference image(s) were attached. A refusal that blames the prompt is ` +
    `often the REFERENCE — a photoreal human likeness is refused this way. Before rewriting the ` +
    `prompt again, retry once with reference_images omitted and the character described in words; ` +
    `if that passes, the reference was the cause.`
  );
}

/** The open project's canvas shape, or null when there is none to read: from the open document when there is one, else from
 *  timeline.json, read once. A default aspect ratio is not worth a wait, so a read that fails is no project. */
export async function projectCanvas(ctx: ClientToolContext | null): Promise<CanvasShape | null> {
  if (!ctx) return null;
  try {
    const live = openDocumentByDir(ctx.store.projectDir)?.timeline?.current().canvas;
    const canvas =
      live ??
      (
        JSON.parse(
          await ctx.store.readText(joinPath(ctx.store.projectDir, INTERNAL_DIR, "timeline.json")),
        ) as Partial<Timeline>
      ).canvas;
    const width = Number(canvas?.width);
    const height = Number(canvas?.height);
    return width > 0 && height > 0 ? { width, height } : null;
  } catch {
    return null;
  }
}

export function registerGenerationTools(
  registry: ClientToolRegistry,
  getCtx: () => ClientToolContext | null,
): void {
  registry.register("list_models", async (args) =>
    listModelsReply(args, await projectCanvas(getCtx())),
  );
  registry.register("generate_image", (args) => generateImage(getCtx(), args));
  registry.register("generate_video", (args) => generateVideo(getCtx(), args));
}

/** Generate still image(s) (ports generate_image_tool). Client owns catalog +
 *  validation + param mapping + persistence; the server makes the provider call. */
async function generateImage(
  ctx: ClientToolContext | null,
  args: Record<string, unknown>,
): Promise<Result> {
  if (!ctx) return NOT_READY;
  const prompt = callPrompt(args.prompt);
  if (!prompt) return { ok: false, error: "prompt is required" };
  const m = resolveGenModel(String(args.model ?? ""), "image", DEFAULTS.image);
  if (!m)
    return {
      ok: false,
      error: `unknown image model ${JSON.stringify(args.model)}; call list_models (options: ${IMAGE_IDS.join(", ")})`,
    };
  const count = imageCount(m, args.count);
  // The approval bar's quote counts the same list (holdInputs.ts), so the price shown is about the references sent.
  const refRefs = imageReferences(args.reference_images);
  if (!refRefs)
    return { ok: false, error: "reference_images must be an array of non-empty media_ref strings" };
  if (refRefs.length && !m.supports_reference_images)
    return { ok: false, error: `${m.id} does not support reference images` };
  if (refRefs.length > (m.max_reference_images ?? 0))
    return {
      ok: false,
      error: `${m.id} supports at most ${m.max_reference_images ?? 0} reference image(s) per ArtDaddy request; got ${refRefs.length}. Choose another model from list_models or use fewer reference_images.`,
    };
  // The approval bar's quote reads the same functions (holdInputs.ts), so the price shown is about the quality and size sent.
  const quality = callQuality(m, args.quality);
  if (quality === null)
    return { ok: false, error: `${m.id} quality must be one of ${JSON.stringify(m.qualities)}` };
  // Not asked: the shape nearest the open project's (the quote reads the editor's canvas, which is this project's).
  const aspect = callAspect(
    m,
    args.aspect_ratio,
    args.aspect_ratio == null ? await projectCanvas(ctx) : null,
  );
  const negativeRefused = imageRefusal(m, args.negative_prompt);
  if (negativeRefused) return { ok: false, error: negativeRefused };
  // Defaults to the model's first resolution when it HAS a resolution lever and none was given, so the server always sets
  // Gemini's ImageConfig and the requested aspect_ratio is enforced at the API level, not merely as a prompt hint (R11-1).
  // The approval bar's quote reads the same function (holdInputs.ts), so the price shown is about the call sent.
  const resolution = callResolution(m, args.resolution, true);
  if (resolution === null)
    return {
      ok: false,
      error: `${m.id} resolution must be one of ${JSON.stringify(m.resolutions)}`,
    };
  if (aspect && !m.aspect_ratios.includes(aspect))
    return {
      ok: false,
      error: `${m.id} aspect_ratio must be one of ${JSON.stringify(m.aspect_ratios)}`,
    };

  // Every reference is found BEFORE any is encoded: an ffmpeg run is wasted on a list that cannot be
  // used, and the first one that is not there is what the caller is told about. A ref still being
  // generated, failed or offline is said as such: "reference image not found" read as a wrong ref.
  const refPaths: string[] = [];
  for (const ref of refRefs) {
    const abs = await ctx.store.resolveMediaRef(ref);
    if (!abs) return unresolvedRefError(ctx, ref, `reference image not found: ${ref}`);
    refPaths.push(abs);
  }
  const media: Record<string, { b64: string; ext?: string }> = {};
  const refKeys: string[] = [];
  for (let i = 0; i < refPaths.length; i += 1) {
    const key = `ref${i}`;
    const enc = await encodeImageForGemini(ctx, refPaths[i], {
      maxDim: 2048,
      quality: 90,
      tag: "genref",
    });
    media[key] = { b64: toB64(await ctx.store.readBytes(enc)), ext: extOfFile(enc) };
    refKeys.push(key);
  }

  const provArgs: Record<string, unknown> = {
    provider: m.provider,
    backend_id: m.backend_id,
    prompt,
    count,
    reference_images: refKeys,
  };
  if (args.seed != null) provArgs.seed = args.seed;
  // Only a model that takes one gets it: a negative prompt that says something was refused above for any other.
  if (args.negative_prompt != null && m.supports_negative_prompt)
    provArgs.negative_prompt = String(args.negative_prompt);
  // Send only the validated LEVERS the generation API accepts (aspect_ratio / resolution
  // / quality); the SERVER maps them to each vendor's native pixel size at the call
  // boundary (other NLEs' client/backend split). The client never computes raw pixels.
  provArgs.aspect_ratio = aspect;
  if (resolution) provArgs.resolution = resolution;
  if (quality) provArgs.quality = quality;

  const name = args.name != null ? String(args.name) : undefined;
  const sub = await submitGeneration({
    store: ctx.store,
    tool: "generate_image",
    label: count > 1 ? `${count} images` : "an image",
    mediaKind: "image",
    count,
    filename: (i) => name ?? `generated-${i + 1}.png`,
    source: { origin: "generated", model: m.id, prompt },
    origin: ctx.origin,
    model: m.id,
    // No ctx.signal on purpose: Stop and project-close must not cancel a call already paid for.
    run: async (order) => {
      let dto;
      try {
        dto = await callAiProxy<{ ok?: boolean; error?: string; reason?: string }>(
          "generate_image",
          {
            args: provArgs,
            media,
            order_id: order.orderId,
          },
          undefined,
          { onOrder: order.orderAccepted },
        );
      } catch (e) {
        if (e instanceof RateLimitError) throw rateLimited(m.id, "image");
        throw e;
      }
      const r = dto.result ?? {};
      // An answer that says the generation failed is a fact about what the provider returned, as a result with no file is: it
      // ends the job (as it does for voice-over and music, and for this tool after a restart) instead of leaving it running.
      if (r.ok === false) {
        if (r.reason === "rate_limited") throw rateLimited(m.id, "image");
        throw new GeneratedResultError(String(r.error ?? "image generation failed"));
      }
      return decodeImages(dto, m.id);
    },
  });
  return {
    ok: true,
    model: m.id,
    status: "generating",
    count,
    assets: sub.media_refs.map((media_ref) => ({ media_ref, kind: "image" })),
  };
}

/** Generate one short video clip (ports generate_video_tool). */
async function generateVideo(
  ctx: ClientToolContext | null,
  args: Record<string, unknown>,
): Promise<Result> {
  if (!ctx) return NOT_READY;
  const prompt = String(args.prompt ?? "").trim();
  if (!prompt) return { ok: false, error: "prompt is required" };
  const m = resolveGenModel(String(args.model ?? ""), "video", DEFAULTS.video);
  if (!m)
    return {
      ok: false,
      error: `unknown video model ${JSON.stringify(args.model)}; call list_models (options: ${VIDEO_IDS.join(", ")})`,
    };
  const startFrame = args.start_frame != null ? String(args.start_frame) : "";
  const endFrame = args.end_frame != null ? String(args.end_frame) : "";
  const refRefs = videoReferences(args.reference_images);
  if (startFrame && !m.supports_start_frame)
    return { ok: false, error: `${m.id} does not support a start frame (image-to-video)` };
  if (endFrame && !m.supports_end_frame)
    return { ok: false, error: `${m.id} does not support an end frame (interpolation)` };
  // The quote refuses the same lists (holdInputs.ts): none on a model without references, none over its cap.
  const referencesRefused = videoReferenceRefusal(m, refRefs.length);
  if (referencesRefused) return { ok: false, error: referencesRefused };
  if (endFrame && !startFrame)
    return {
      ok: false,
      error: "end_frame requires start_frame (the clip interpolates start_frame -> end_frame)",
    };
  if (refRefs.length && (startFrame || endFrame))
    return {
      ok: false,
      error: "reference_images is a separate mode; don't combine it with start_frame/end_frame",
    };
  const refusal = videoRefusal(m, args.generate_audio, args.negative_prompt);
  if (refusal) return { ok: false, error: refusal };
  // A video sends no resolution unless asked (the provider's default is the model's first, which is how the server prices it).
  const resolution = callResolution(m, args.resolution, false);
  if (resolution === null)
    return {
      ok: false,
      error: `${m.id} resolution must be one of ${JSON.stringify(m.resolutions)}`,
    };
  const aspect = callAspect(
    m,
    args.aspect_ratio,
    args.aspect_ratio == null ? await projectCanvas(ctx) : null,
  );
  if (aspect && !m.aspect_ratios.includes(aspect))
    return {
      ok: false,
      error: `${m.id} aspect_ratio must be one of ${JSON.stringify(m.aspect_ratios)}`,
    };
  const dur = videoSeconds(args.duration, refRefs.length > 0); // reference-image mode is 8s only

  // Every frame is found BEFORE any is encoded, and the first one that is not there is what the
  // caller is told about. A frame still being generated cannot be animated yet (and stays refused),
  // but "frame not found" told the model its ref was wrong when the ref was right: it is said as it
  // is, with when to come back (14 failed calls, 11 of them from one parallel batch).
  const wanted: Array<[key: string, ref: string]> = [];
  if (startFrame) wanted.push(["start_frame", startFrame]);
  if (endFrame) wanted.push(["end_frame", endFrame]);
  refRefs.forEach((ref, i) => wanted.push([`vref${i}`, ref]));
  const frames: Array<{ key: string; abs: string }> = [];
  for (const [key, ref] of wanted) {
    const abs = await ctx.store.resolveMediaRef(ref);
    if (!abs) return unresolvedRefError(ctx, ref, `frame not found: ${ref}`);
    frames.push({ key, abs });
  }
  const media: Record<string, { b64: string; ext?: string }> = {};
  const provArgs: Record<string, unknown> = {
    provider: m.provider,
    backend_id: m.backend_id,
    prompt,
    aspect_ratio: aspect,
    duration: dur,
    generate_audio: videoAudio(args.generate_audio),
  };
  if (resolution) provArgs.resolution = resolution;
  if (args.seed != null) provArgs.seed = args.seed;
  // A model that takes no negative prompt gets none: a blank one is no prompt, and any other was refused above.
  if (args.negative_prompt != null && m.supports_negative_prompt)
    provArgs.negative_prompt = String(args.negative_prompt);
  try {
    for (const { key, abs } of frames) {
      const enc = await encodeImageForGemini(ctx, abs, {
        maxDim: 2048,
        quality: 90,
        tag: "genref",
      });
      media[key] = { b64: toB64(await ctx.store.readBytes(enc)), ext: extOfFile(enc) };
    }
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
  if (startFrame) provArgs.start_frame = "start_frame";
  if (endFrame) provArgs.end_frame = "end_frame";
  const vkeys = refRefs.map((_, i) => `vref${i}`);
  if (vkeys.length) provArgs.reference_images = vkeys;

  const name = args.name != null ? String(args.name) : undefined;
  const sub = await submitGeneration({
    store: ctx.store,
    tool: "generate_video",
    label: `a ${dur}s video`,
    mediaKind: "video",
    count: 1,
    filename: () => name ?? "generated.mp4",
    durationS: dur,
    source: { origin: "generated", model: m.id, prompt },
    origin: ctx.origin,
    model: m.id,
    // No ctx.signal on purpose: Stop and project-close must not cancel a call already paid for.
    run: async (order) => {
      let dto;
      try {
        dto = await callAiProxy<{
          ok?: boolean;
          error?: string;
          reason?: string;
          controls?: unknown;
        }>("generate_video", { args: provArgs, media, order_id: order.orderId }, undefined, {
          onOrder: order.orderAccepted,
        });
      } catch (e) {
        if (e instanceof RateLimitError) throw rateLimited(m.id, "video");
        throw e;
      }
      const r = dto.result ?? {};
      if (r.ok === false) {
        if (r.reason === "rate_limited") throw rateLimited(m.id, "video");
        throw new GeneratedResultError(
          withReferenceHint(String(r.error ?? "video generation failed"), provArgs),
        );
      }
      return decodeVideo(dto, m.id);
    },
  });
  return {
    ok: true,
    model: m.id,
    kind: "video",
    status: "generating",
    media_ref: sub.media_refs[0],
  };
}
