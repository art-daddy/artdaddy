// A voice-over from the tool call to the clip on the timeline, against a stand-in server that answers the way a server with the
// 3.8 voices does (art-daddy/Akaru#38). Google shuts the old voices down on 18 Dec 2026; the 3.8 voices read the text as a verbatim
// transcript, so a delivery note written in front of it is SPOKEN, and the note has to travel on its own (`style`). Their answer
// says how long the speech lasts (`sample_seconds`) and, apart from it, what was billed (`audio_seconds`, the audio tokens at 25 a
// second), which is not a length. Everything below the network is the app's own: the tool, the order, the decoding, the library,
// and add_clips; only ffprobe is read from the file's own header, the way ffprobe reads a PCM WAV. No vendor is reached.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../observability/sentry", () => ({
  correlationBody: () => ({ project_id: "p1", transcript_id: "t1" }),
  identifyUser: async () => undefined,
}));

import { toB64 } from "../api/ai";
import { setClerkTokenProvider } from "../api/auth";
import { rateLimitConfig } from "../api/http";
import { __resetOrderPolling, orderPolling } from "../api/orders";
import { clearUsage } from "../api/usage";
import { catalogIdentity } from "../contract";
import { __resetJobNotes, pendingJobNotes } from "../store/jobNotes";
import { FakeOrderServer } from "../test/orderServer";
import { resetTestDocuments, seededCtx } from "../test/timelineKit";
import { loadTimeline } from "../timeline/engine";
import {
  addClipsTool,
  clearDurationCache,
  clearHasAudioCache,
  clearHasVideoCache,
} from "../timeline/placement";
import { registerAudioTools } from "./audio";
import type { CommandRunner } from "./command";
import type { ClientToolContext } from "./context";
import { __resetProjectJobs, whenGenerationsSettle } from "./genJobs";
import { holdInputs } from "./holdInputs";
import { ClientToolRegistry } from "./registry";
import { joinPath, type DirEntry, type FsLike } from "./store";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

const DIR = "C:/proj";
const RATE = 24_000;

class Fs implements FsLike {
  files = new Map<string, string>();
  bytes = new Map<string, Uint8Array>();
  async exists(p: string): Promise<boolean> {
    return this.files.has(joinPath(p)) || this.bytes.has(joinPath(p));
  }
  async readTextFile(p: string): Promise<string> {
    const v = this.files.get(joinPath(p));
    if (v === undefined) throw new Error(`ENOENT ${p}`);
    return v;
  }
  async writeTextFile(p: string, c: string): Promise<void> {
    this.files.set(joinPath(p), c);
  }
  async readBytes(p: string): Promise<Uint8Array> {
    const v = this.bytes.get(joinPath(p));
    if (!v) throw new Error(`ENOENT ${p}`);
    return v;
  }
  async writeBytes(p: string, b: Uint8Array): Promise<void> {
    this.bytes.set(joinPath(p), b);
  }
  async readDir(): Promise<DirEntry[]> {
    return [];
  }
  async mkdir(): Promise<void> {}
  async remove(p: string): Promise<void> {
    this.files.delete(joinPath(p));
    this.bytes.delete(joinPath(p));
  }
}

/** The seconds a PCM WAV lasts, as ffprobe reports them: the data chunk's bytes over the byte rate its `fmt ` chunk states. */
function wavSeconds(wav: Uint8Array): number {
  const dv = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
  const tag = (at: number) => String.fromCharCode(...wav.subarray(at, at + 4));
  if (tag(0) !== "RIFF" || tag(8) !== "WAVE") throw new Error("not a WAV file");
  let byteRate = 0;
  for (let at = 12; at + 8 <= wav.length;) {
    const size = dv.getUint32(at + 4, true);
    if (tag(at) === "fmt ") byteRate = dv.getUint32(at + 16, true);
    if (tag(at) === "data") return Math.min(size, wav.length - at - 8) / byteRate;
    at += 8 + size + (size % 2);
  }
  throw new Error("a WAV file with no data chunk");
}

/** ffprobe over the project's files: the length of a WAV from its own header, "no such file" for one that is not there. */
function probeFromHeaders(fs: Fs): CommandRunner {
  return {
    run: async (program, args) => {
      if (program !== "ffprobe") return { code: 0, stdout: "", stderr: "" };
      const file = fs.bytes.get(joinPath(args[args.length - 1]));
      if (!file) return { code: 1, stdout: "", stderr: "No such file or directory" };
      if (args.includes("format=duration"))
        return { code: 0, stdout: `${wavSeconds(file).toFixed(6)}\n`, stderr: "" };
      return { code: 0, stdout: "", stderr: "" };
    },
  };
}

/** `seconds` of a 440 Hz tone, 16-bit mono PCM: real speech-length audio, not silence. */
function tone(seconds: number): Uint8Array {
  const frames = Math.round(seconds * RATE);
  const out = new Uint8Array(frames * 2);
  const dv = new DataView(out.buffer);
  for (let i = 0; i < frames; i += 1)
    dv.setInt16(i * 2, Math.round(3000 * Math.sin((2 * Math.PI * 440 * i) / RATE)), true);
  return out;
}

/** A finished voice-over as a server with the 3.8 voices answers it (art-daddy/Akaru#38): the samples and their mime, how long
 *  they last, and, apart from that, what was billed: `audio_seconds` is Google's own audio-token count at 25 a second, which need
 *  not match the samples. */
function voiceAnswer(seconds: number, audioTokens: number) {
  const pcm = tone(seconds);
  return {
    result: {
      ok: true,
      pcm_b64: toB64(pcm),
      mime: `audio/L16;rate=${RATE};channels=1`,
      audio_seconds: audioTokens / 25,
      sample_seconds: pcm.length / (RATE * 2),
      input_tokens: 14,
      output_tokens: audioTokens,
      audio_tokens: audioTokens,
    },
  };
}

let fs: Fs;
let server: FakeOrderServer;
let ctx: ClientToolContext;
const realTransientBackoff = rateLimitConfig.transientBackoffS;

const run = (args: Record<string, unknown>): Promise<Any> => {
  const registry = new ClientToolRegistry();
  registerAudioTools(registry, () => ctx);
  return registry.run("generate_voiceover", args) as Promise<Any>;
};
const clips = async (): Promise<Any[]> =>
  JSON.parse(await fs.readTextFile(joinPath(DIR, "internals/library.json"))).clips;

beforeEach(async () => {
  clearUsage();
  clearDurationCache();
  clearHasAudioCache();
  clearHasVideoCache();
  fs = new Fs();
  server = new FakeOrderServer();
  orderPolling.sleep = async () => undefined;
  rateLimitConfig.transientBackoffS = 0.001;
  setClerkTokenProvider(async () => "tok");
  vi.stubGlobal("fetch", server.fetch);
  const seeded = await seededCtx(probeFromHeaders(fs), DIR, fs);
  // Asked for in the chat, as the in-app agent does: the chat is the one told when the voice-over lands or fails.
  ctx = { ...seeded.ctx, origin: { chatSessionId: "t1", branchId: 0, executionId: 1 } as Any };
});

afterEach(async () => {
  __resetProjectJobs();
  __resetJobNotes();
  __resetOrderPolling();
  rateLimitConfig.transientBackoffS = realTransientBackoff;
  setClerkTokenProvider(null);
  clearUsage();
  vi.unstubAllGlobals();
  await resetTestDocuments();
});

describe("a voice-over on the 3.8 voices", () => {
  it("is sent with the words alone as text and the note on its own as style, and quoted as that same call", async () => {
    server.behaviour.response = () => voiceAnswer(1.5, 38);
    const args = {
      text: "  Welcome back to the workshop.  ",
      style: " calm and reassuring ",
      voice: "Kore",
    };
    const reply = await run(args);
    expect(reply).toMatchObject({
      ok: true,
      status: "generating",
      model: "gemini-3.8-flash-tts",
      style: "calm and reassuring",
    });
    await whenGenerationsSettle();

    // What reached the server, as it went over the wire.
    const sent = [...server.orders.values()];
    expect(sent.map((o) => o.proxy)).toEqual(["voiceover"]);
    expect(sent[0].body.args).toEqual({
      model: "gemini-3.8-flash-tts",
      text: "Welcome back to the workshop.",
      style: "calm and reassuring",
      voice: "Kore",
      language: "",
    });
    // The catalog this app was built with, unchanged: the tools already carried the note as `style`.
    expect(sent[0].body.catalog_id).toBe(catalogIdentity());

    // The approval bar's price is asked about the same call: the same voice, and the words' length with nothing of the note.
    expect(holdInputs("generate_voiceover", args)).toEqual({
      proxy: "voiceover",
      args: {
        model: "gemini-3.8-flash-tts",
        text: "x".repeat("Welcome back to the workshop.".length),
      },
    });
  });

  it("lasts as long as its speech, whatever was billed, and is placed at that length", async () => {
    // 1.5 s of speech that Google counted as 60 audio tokens: billed as 2.4 s, which is not how long it lasts.
    server.behaviour.response = () => voiceAnswer(1.5, 60);
    const reply = await run({ text: "Welcome back.", style: "warm" });
    await whenGenerationsSettle();

    const [row] = await clips();
    expect(row).toMatchObject({ id: reply.media_ref, kind: "audio" });
    expect(row.status).toBeUndefined();
    expect(row.source).toMatchObject({ duration_s: 1.5, sample_rate: RATE, channels: 1 });
    const wav = fs.bytes.get(joinPath(DIR, row.path))!;
    expect(wavSeconds(wav)).toBe(1.5);

    // Placed with no length, as the tool tells the agent to: the clip is exactly as long as the speech.
    const placed = (await addClipsTool(
      { entries: [{ media_ref: reply.media_ref, timeline_in: 0 }] },
      ctx,
    )) as Any;
    expect(placed.ok, placed.error).toBe(true);
    const tl = await loadTimeline(ctx.store);
    const clip = tl.tracks
      .flatMap((t) => t.clips ?? [])
      .find((c) => c.id === placed.created[0].clip_id) as Any;
    const fps = tl.canvas.fps;
    expect(clip.timeline_out - clip.timeline_in).toBe(Math.round(1.5 * fps));
    expect(clip.timeline_out - clip.timeline_in).not.toBe(Math.round(2.4 * fps));
  });

  it("that failed is shown as before: the placeholder and the job fail with the server's words, and nothing lands", async () => {
    const error =
      "voiceover returned no audio (possibly content-filtered); try different text/voice/style";
    // A server that answers at once (no order) hands the failure on as it is: `ok: false` and its `error`.
    server.behaviour.orders = false;
    server.behaviour.response = () => ({ result: { ok: false, error } });
    const reply = await run({ text: "Welcome back.", style: "calm" });
    expect(reply).toMatchObject({ ok: true, status: "generating" });
    await whenGenerationsSettle();

    const [row] = await clips();
    expect(row).toMatchObject({ id: reply.media_ref, status: "failed", error });
    expect(fs.bytes.has(joinPath(DIR, row.path))).toBe(false);
    expect(JSON.parse(fs.files.get(joinPath(DIR, "internals/jobs.json"))!).jobs).toMatchObject([
      { tool: "generate_voiceover", status: "failed", error },
    ]);
    expect(pendingJobNotes(DIR).map((n) => [n.tool, n.status, n.error])).toEqual([
      ["generate_voiceover", "failed", error],
    ]);
    // And placing it says why, rather than probing a file that never came.
    const placed = (await addClipsTool(
      { entries: [{ media_ref: reply.media_ref, timeline_in: 0 }] },
      ctx,
    )) as Any;
    expect(placed.ok).toBe(false);
    expect(String(placed.error)).toContain(error);
  });
});
