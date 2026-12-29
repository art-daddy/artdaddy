// AI audio generation tools (client): validation + prompt composition + audio
// post-processing (PCM->WAV, ffmpeg re-mux) live here; the thin /ai/voiceover|music
// proxies make only the authed provider call. Both tools SUBMIT and return a
// placeholder media_ref -- word timings come from the library's own transcription
// pass, read back through get_transcript. Ported from the server's audio.py.
import { callAiProxy } from "../api/ai";
import type { ClientToolContext } from "./context";
import { musicCall, voiceCall, type VoiceCall } from "./genCalls";
import { submitGeneration } from "./genJobs";
import {
  decodeMusic,
  decodeVoiceover,
  musicScratchKeys,
  type VoiceoverResult,
} from "./generationResults";
import type { ClientToolRegistry } from "./registry";

type Result = Record<string, unknown>;
const NOT_READY: Result = { ok: false, error: "client tool runtime not ready" };

const askedLanguage = (args: Record<string, unknown>): string => String(args.language ?? "").trim();

/** generate_voiceover's reply once its order is placed. The eval rig's stand-ins answer with it too (src/eval). */
export function voiceoverReply(
  call: VoiceCall,
  args: Record<string, unknown>,
  mediaRef: string,
): Result {
  return {
    ok: true,
    status: "generating",
    voice: call.voice,
    model: call.model.backend_id,
    style: call.style ?? null,
    language: askedLanguage(args) || null,
    media_ref: mediaRef,
    note: "Voiceover is being generated. A voice lasts as long as the speech does, so place it once it has landed (add_clips with no length fits it exactly). Word timings are available from get_transcript then.",
  };
}

/** Generate a voiceover (ports generate_voiceover_tool). */
async function generateVoiceover(
  ctx: ClientToolContext | null,
  args: Record<string, unknown>,
): Promise<Result> {
  if (!ctx) return NOT_READY;
  const call = voiceCall(args);
  if ("error" in call) return { ok: false, error: call.error };
  const { text, style, voice } = call;
  const backend = call.model.backend_id;
  const language = askedLanguage(args);

  const sub = await submitGeneration({
    store: ctx.store,
    tool: "generate_voiceover",
    label: "a voiceover",
    mediaKind: "audio",
    count: 1,
    filename: () => "voiceover.wav",
    source: { origin: "generated", model: backend, prompt: text },
    origin: ctx.origin,
    model: backend,
    work: ctx.work,
    signal: ctx.signal,
    // No ctx.signal in the call itself, on purpose: Stop and project-close must not cancel one already paid for.
    run: async (order) => {
      const dto = await callAiProxy<VoiceoverResult>(
        "voiceover",
        {
          // The words alone in `text`, and the delivery note apart in `style` (none when it is blank).
          args: { model: backend, text, ...(style ? { style } : {}), voice, language },
          order_id: order.orderId,
        },
        undefined,
        { onOrder: order.orderAccepted, work: order.work },
      );
      return decodeVoiceover(dto);
    },
  });

  return voiceoverReply(call, args, sub.media_refs[0]);
}

export function registerAudioTools(
  registry: ClientToolRegistry,
  getCtx: () => ClientToolContext | null,
): void {
  registry.register("generate_voiceover", (args) => generateVoiceover(getCtx(), args));
  registry.register("generate_music", (args) => generateMusic(getCtx(), args));
}

/** Compose a single music prompt from the structured controls (ports _compose_music_prompt). */
function composeMusicPrompt(
  prompt: string,
  mood: string,
  genre: string,
  bpm: number | null,
  instrumental: boolean,
  styleInstructions: string,
  lyrics: string,
): string {
  const parts: string[] = [];
  if (genre) parts.push(genre);
  if (mood) parts.push(mood);
  if (bpm) parts.push(`${Math.trunc(bpm)} BPM`);
  if (styleInstructions) parts.push(styleInstructions);
  if (instrumental) parts.push("instrumental");
  if (prompt) parts.push(prompt);
  let base = parts.filter(Boolean).join(", ");
  if (lyrics) base = base ? `${base}\nLyrics:\n${lyrics}` : `Lyrics:\n${lyrics}`;
  return base;
}

/** Generate a music bed (ports generate_music_tool). */
async function generateMusic(
  ctx: ClientToolContext | null,
  args: Record<string, unknown>,
): Promise<Result> {
  if (!ctx) return NOT_READY;
  const prompt = String(args.prompt ?? "").trim();
  const mood = String(args.mood ?? "").trim();
  const genre = String(args.genre ?? "").trim();
  if (!(prompt || mood || genre))
    return { ok: false, error: "provide at least one of prompt, mood, or genre" };
  const bpmVal = args.bpm != null ? Number(args.bpm) : null;
  if (bpmVal !== null && Number.isNaN(bpmVal)) return { ok: false, error: "bpm must be a number" };
  const seedVal = args.seed != null ? Math.trunc(Number(args.seed)) : null;
  if (seedVal !== null && Number.isNaN(seedVal))
    return { ok: false, error: "seed must be an integer" };

  // What the model cannot give (lyrics, a style note, vocals, a seed) is refused here, before anything is spent
  // (genCalls.ts musicCall).
  const call = musicCall(args);
  if ("error" in call) return { ok: false, error: call.error };
  const { model: am, lyrics } = call;
  const backend = am.backend_id;
  const instrumental = !lyrics && args.instrumental !== false;

  const composed = composeMusicPrompt(
    prompt,
    mood,
    genre,
    bpmVal,
    instrumental,
    call.style,
    lyrics,
  );
  const negative = instrumental ? "vocals, singing, lyrics, spoken word" : "";

  const sub = await submitGeneration({
    store: ctx.store,
    tool: "generate_music",
    label: "a music bed",
    mediaKind: "audio",
    count: 1,
    filename: () => "music.wav",
    source: { origin: "generated", model: backend, prompt: composed },
    origin: ctx.origin,
    model: backend,
    work: ctx.work,
    signal: ctx.signal,
    // No ctx.signal in the call itself, on purpose: Stop and project-close must not cancel one already paid for.
    run: async (order) => {
      const dto = await callAiProxy<{
        ok?: boolean;
        error?: string;
        audio_b64?: string;
        format?: string;
        lyrics?: string;
      }>(
        "music",
        {
          args: {
            backend_id: backend,
            prompt: composed,
            interactions: Boolean(am.interactions),
            negative_prompt: negative,
            seed: seedVal,
          },
          order_id: order.orderId,
        },
        undefined,
        { onOrder: order.orderAccepted, work: order.work },
      );
      return decodeMusic(dto, {
        store: ctx.store,
        runner: ctx.runner,
        ...musicScratchKeys(composed, backend),
      });
    },
  });

  return {
    ok: true,
    model: backend,
    prompt: composed,
    instrumental,
    seed: am.supports_seed ? seedVal : null,
    status: "generating",
    media_ref: sub.media_refs[0],
  };
}
