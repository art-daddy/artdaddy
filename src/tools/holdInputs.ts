// What a generation will HOLD is decided on the server from a few of the arguments of the paid call (model, how many
// images, the resolution, quality and aspect ratio of an image or the resolution of a video, how long an image's prompt is
// and how many reference images it has, how many seconds and whether there is sound, how long a script is). The approval
// bar shows the credits beforehand by asking the server to price those same arguments (POST /ai/{name}/quote,
// api/quote.ts). A Veo video and music cost exactly their hold, so the bar says "Up to N credits"; anything else is an
// estimate, charged for what was really used, so it says "About N credits" (priceIsCeiling).
//
// The quote is only honest if it is about the SAME call, so the call is worked out by the code the tools themselves use
// (genCalls.ts). tools/holdInputs.test.ts drives the real tools through the real registry over every model to prove the two
// never disagree, and pins this file to quotedArgs.json, the contract the server's tests read.
//
// It quotes only what the server HOLDS (the four generation tools). Everything else that is paid settles its real cost
// afterwards and has nothing to show in advance. Nothing of the user's travels: not the prompt, not a media reference, not
// a name; an image's prompt and references only as numbers (how many bytes, how many references), and a script only as a
// placeholder of the same length (the price depends on its length alone).
import { callArguments, imageCall, musicCall, videoCall, voiceCall } from "./genCalls";
import { type CanvasShape, utf8Length, VIDEO_MODELS } from "./genModels";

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

/** Whether a call's price is the most it can cost: a video priced by the second, and music, are charged exactly what is held for
 *  them. A picture, a video priced by what it used and a voice-over are charged that, which can come to more. */
export function priceIsCeiling(inputs: HoldInputs): boolean {
  if (inputs.proxy === "music") return true;
  if (inputs.proxy !== "generate_video") return false;
  const model = VIDEO_MODELS.find((m) => m.backend_id === inputs.args.backend_id);
  return Boolean(model?.fixed_price);
}

/** Characters of a script as the server counts them (code points), up to the cap. Reads only as much as it needs. */
function scriptLength(contents: string): number {
  return Math.min(Array.from(contents.slice(0, 2 * QUOTE_TEXT_CAP)).length, QUOTE_TEXT_CAP);
}

/** What the server needs to price this tool call, or null when the call has no price to show: not a generation tool, or one
 *  the tool itself would refuse (nothing would be sent). `canvas` is the open project's shape: an image call that names no
 *  aspect ratio is sent with the one nearest it, which moves its price. Never throws: it runs while drawing. */
export function holdInputs(
  tool: string,
  raw: Record<string, unknown>,
  canvas?: CanvasShape | null,
): HoldInputs | null {
  try {
    const args = callArguments(tool, raw);
    if (!args) return null;
    switch (tool) {
      case "generate_image": {
        const call = imageCall(args, canvas);
        if ("error" in call) return null;
        return {
          proxy: "generate_image",
          args: {
            backend_id: call.model.backend_id,
            count: call.count,
            resolution: call.resolution,
            aspect_ratio: call.aspect,
            quality: call.quality,
            // The prompt as it is sent: what to leave out is part of it on a model without a field of its own for that.
            prompt_bytes: utf8Length(call.words.prompt),
            reference_count: call.references.length,
          },
        };
      }
      case "generate_video": {
        const call = videoCall(args, canvas);
        if ("error" in call) return null;
        return {
          proxy: "generate_video",
          args: {
            backend_id: call.model.backend_id,
            duration: call.seconds,
            resolution: call.resolution,
            generate_audio: call.audio,
          },
        };
      }
      case "generate_voiceover": {
        // The delivery note travels apart from the words (`style`), and the server holds for the words alone: only their length
        // is quoted, never the note.
        const call = voiceCall(args);
        if ("error" in call) return null;
        return {
          proxy: "voiceover",
          args: { model: call.model.backend_id, text: "x".repeat(scriptLength(call.text)) },
        };
      }
      case "generate_music": {
        const call = musicCall(args);
        return "error" in call
          ? null
          : { proxy: "music", args: { backend_id: call.model.backend_id } };
      }
      default:
        return null;
    }
  } catch {
    return null;
  }
}
