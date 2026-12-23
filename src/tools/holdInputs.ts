// What a generation will HOLD is decided on the server from a few of the arguments of the paid call (model, how many
// images, the resolution, quality and aspect ratio of an image or the resolution of a video, how long an image's prompt is
// and how many reference images it has, how many seconds and whether there is sound, how long a script is). The approval
// bar shows "Up to N credits" beforehand by asking the server to price those same arguments (POST /ai/{name}/quote,
// api/quote.ts). A Veo video's hold is exactly its price; an image's or a Gemini Omni video's is an estimate.
//
// The quote is only honest if it is about the SAME call, so every input here comes from the code the tools themselves use
// (genModels.ts) after the same two normalisations the registry applies before a handler runs. tools/holdInputs.test.ts
// drives the real tools through the real registry over every model to prove the two never disagree, and pins this file
// to quotedArgs.json, the contract the server's tests read.
//
// It quotes only what the server HOLDS (the four generation tools). Everything else that is paid settles its real cost
// afterwards and has nothing to show in advance. Nothing of the user's travels: not the prompt, not a media reference, not
// a name; an image's prompt and references only as numbers (how many bytes, how many references), and a script only as a
// placeholder of the same length (the price depends on its length alone).
import { clampArgs, dropStrictNulls } from "../contract/clamp";
import {
  callAspect,
  callPrompt,
  callQuality,
  callResolution,
  type CanvasShape,
  DEFAULTS,
  imageCount,
  imageReferences,
  imageRefusal,
  resolveGenModel,
  resolveMusicModel,
  resolveTtsBackend,
  utf8Length,
  videoAudio,
  videoReferenceRefusal,
  videoReferences,
  videoRefusal,
  videoSeconds,
  voiceoverScript,
} from "./genModels";

/** The arguments of each priced proxy that move its hold, the ones that matter only by their length, and the ones quoted as a
 *  number measured from them (`measured`: the paid call's `prompt` is quoted as its UTF-8 length, `prompt_bytes`, and its
 *  `reference_images` as how many there are, `reference_count`). Pinned to __fixtures__/quotedArgs.json. `text_cap` is how long
 *  a script placeholder may get, comfortably above the server's own cap (ARTDADDY_MAX_TTS_CHARS), past which the price no
 *  longer changes. */
export const QUOTE_CONTRACT = {
  args: {
    generate_image: [
      "backend_id",
      "count",
      "resolution",
      "aspect_ratio",
      "quality",
      "prompt",
      "reference_images",
    ],
    generate_video: ["backend_id", "duration", "resolution", "generate_audio"],
    voiceover: ["model", "text"],
    music: ["backend_id"],
  },
  length_only: { voiceover: ["text"] },
  measured: {
    generate_image: { prompt: "prompt_bytes", reference_images: "reference_count" },
  },
  text_cap: 20000,
} as const;

export const QUOTE_TEXT_CAP: number = QUOTE_CONTRACT.text_cap;

export interface HoldInputs {
  /** The proxy the tool's paid call goes to: `/ai/{proxy}`. */
  proxy: "generate_image" | "generate_video" | "voiceover" | "music";
  /** Only the arguments that move the price. */
  args: Record<string, unknown>;
}

const GENERATION_TOOLS: ReadonlySet<string> = new Set([
  "generate_image",
  "generate_video",
  "generate_voiceover",
  "generate_music",
]);

/** Characters of a script as the server counts them (code points), up to the cap. Reads only as much as it needs. */
function scriptLength(contents: string): number {
  return Math.min(Array.from(contents.slice(0, 2 * QUOTE_TEXT_CAP)).length, QUOTE_TEXT_CAP);
}

/** What the server needs to price this tool call, or null when the call has no price to show: not a generation tool, or one
 *  the tool itself would refuse for its model or its text (nothing would be sent). `canvas` is the open project's shape: an
 *  image call that names no aspect ratio is sent with the one nearest it, which moves its price. Never throws: it runs while
 *  drawing. */
export function holdInputs(
  tool: string,
  raw: Record<string, unknown>,
  canvas?: CanvasShape | null,
): HoldInputs | null {
  if (!GENERATION_TOOLS.has(tool) || !raw || typeof raw !== "object" || Array.isArray(raw))
    return null;
  try {
    // The registry hands a handler these, not what the model wrote.
    const args = clampArgs(tool, dropStrictNulls(tool, raw));
    switch (tool) {
      case "generate_image": {
        const m = resolveGenModel(String(args.model ?? ""), "image", DEFAULTS.image);
        if (!m) return null;
        const resolution = callResolution(m, args.resolution, true);
        // The tool refuses a resolution the model does not offer, so nothing would be sent and there is no price to show.
        if (resolution === null) return null;
        // Likewise a reference list it refuses: malformed, on a model without references, or over the model's cap.
        const references = imageReferences(args.reference_images);
        if (
          !references ||
          (references.length && !m.supports_reference_images) ||
          references.length > (m.max_reference_images ?? 0)
        )
          return null;
        // And a quality or an aspect ratio the model does not offer, or a negative prompt it takes none of.
        const quality = callQuality(m, args.quality);
        const aspect = callAspect(m, args.aspect_ratio, canvas);
        if (quality === null || (aspect && !m.aspect_ratios.includes(aspect))) return null;
        if (imageRefusal(m, args.negative_prompt)) return null;
        return {
          proxy: "generate_image",
          args: {
            backend_id: m.backend_id,
            count: imageCount(m, args.count),
            resolution,
            aspect_ratio: aspect,
            quality,
            prompt_bytes: utf8Length(callPrompt(args.prompt)),
            reference_count: references.length,
          },
        };
      }
      case "generate_video": {
        const m = resolveGenModel(String(args.model ?? ""), "video", DEFAULTS.video);
        if (!m) return null;
        const resolution = callResolution(m, args.resolution, false);
        if (resolution === null) return null;
        // A silent clip from a model that always makes its sound, or a negative prompt for one that takes none: refused too.
        if (videoRefusal(m, args.generate_audio, args.negative_prompt)) return null;
        // And references on a model that takes none, or more than it takes.
        const references = videoReferences(args.reference_images);
        if (videoReferenceRefusal(m, references.length)) return null;
        const seconds = videoSeconds(args.duration, references.length > 0);
        return {
          proxy: "generate_video",
          args: {
            backend_id: m.backend_id,
            duration: seconds,
            resolution,
            generate_audio: videoAudio(args.generate_audio),
          },
        };
      }
      case "generate_voiceover": {
        // The delivery note travels apart from the words (`style`), and the server holds for the words alone: only their length
        // is quoted, never the note.
        const { text } = voiceoverScript(args.text, args.style);
        const model = resolveTtsBackend(args.model);
        if (!text || !model) return null;
        return { proxy: "voiceover", args: { model, text: "x".repeat(scriptLength(text)) } };
      }
      case "generate_music": {
        const am = resolveMusicModel(args.model);
        return am ? { proxy: "music", args: { backend_id: am.backend_id } } : null;
      }
      default:
        return null;
    }
  } catch {
    return null;
  }
}
