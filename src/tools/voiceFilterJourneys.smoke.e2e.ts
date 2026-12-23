// The voice filter on the SHIPPED speech engine and the real model, through the app's own tools (art-daddy/backlog#318,
// #278; art-daddy/artdaddy#84): the journeys whose outcome depends on what the engine hears. QA of #84 (2 Dec 2026).
//
//   1. Music around speech (the design's X4: 20 s of music, speech, 20 s of music), placed later on the timeline:
//      add_captions puts no caption over the music, captions the first spoken word, and word-by-word captions
//      (max_words 1) hold every word get_transcript gives (the #84 review's finding 1: words clamped onto one time).
//   2. A long music intro (the design's X6: 32.8 s of music, then speech): heard as English, the words read right.
//   3. One-word answers in room tone: "Yes." said as usual, and "Yes.", "No." and "Okay." said quickly (about 0.16 s of
//      voice each, under the 250 ms the filter kept at first): kept as speech, with the word (the review's finding 5).
//   4. Speech with long pauses (the design's S4 shape, shorter): the filter keeps at least 98% of the words the decode
//      without it keeps (the switch off: what staging runs); captions after the pauses are as late as without the filter
//      (a known residual: printed, not asserted).
//
// Inputs are generated here: the music by ffmpeg's aevalsrc (the #278 recipe), the speech by Windows' own voice
// (System.Speech), the room tone by anoisesrc. Windows only. Needs the shipped ffmpeg and whisper-cli, the speech model
// where the app keeps it and the voice filter's model where the installer puts it (npm run fetch:sidecars); it skips
// without them, except that under CI a missing filter model fails it. On an engine without the voice filter's patch
// (the b3 build) these checks fail, as speechMusic.smoke.e2e.ts does: the filter cannot run there.
// Run: npx vitest run --config vitest.smoke.config.ts src/tools/voiceFilterJourneys.smoke.e2e.ts
/* eslint-disable no-console -- each case prints what the engine heard: the evidence a QA receipt quotes */
import { spawnSync } from "node:child_process";
import { existsSync, promises as fsp } from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/path", async () => {
  const p = await import("node:path");
  return { resolveResource: async (r: string) => p.resolve(process.cwd(), "src-tauri", r) };
});

import { __setExportFlag } from "../api/exportFlags";
import { shippedSidecar } from "../test/sidecars";
import { ensureTimeline, loadTimeline } from "../timeline/engine";
import type { Clip } from "../timeline/model";
import { addClipsTool } from "../timeline/placement";
import { addCaptionsTool } from "./captions";
import type { CommandResult, CommandRunner } from "./command";
import type { ClientToolContext } from "./context";
import { lastSpeechLanguage, rememberSpeechLanguage } from "./speechDecoding";
import { VOICE_FILTER_RESOURCE } from "./speechVoiceFilter";
import { getTranscriptTool, whisperModelPath } from "./transcribe";
import {
  installE2EDocuments,
  libRef,
  mkCtx,
  nodeRunner,
  openE2EDoc,
  resetE2EDocuments,
} from "./__e2e";

type Rec = Record<string, unknown>;
const FPS = 30;
const stamp = Date.now();
/** The inputs. Each case's project is a folder of its own directly in the temp folder: the app finds the speech model
 *  in the data folder above a project's parent (as the speech lane does: %LOCALAPPDATA%\models on Windows). */
const work = path.join(os.tmpdir(), `artdaddy-voice-journeys-${stamp}`);
const projects: string[] = [];
const whisper = shippedSidecar("whisper-cli");
const ffmpeg = shippedSidecar("ffmpeg");
const FFMPEG = ffmpeg ?? "ffmpeg";
const model = whisperModelPath(path.join(os.tmpdir(), "artdaddy-voice-journeys-probe"), "small");
const filterModel = path.resolve(process.cwd(), "src-tauri", VOICE_FILTER_RESOURCE);
if (whisper && !existsSync(filterModel) && process.env.CI)
  throw new Error(
    `the voice filter's model is not staged at ${filterModel} (npm run fetch:sidecars)`,
  );
const ready =
  process.platform === "win32" &&
  !!whisper &&
  !!ffmpeg &&
  existsSync(model) &&
  existsSync(filterModel);

const MUSIC =
  "0.18*sin(2*PI*t*440*pow(2,mod(floor(t*4),4)*4/12))" +
  "+0.25*sin(2*PI*t*110*pow(2,mod(floor(t/2),4)*5/12))" +
  "+0.5*sin(2*PI*t*55)*exp(-mod(t,0.5)*18)" +
  "+0.06*(random(0)-0.5)*exp(-mod(t+0.25,0.5)*50)";
const SOUP =
  "Good morning, and welcome back to the channel. Today we are making a simple vegetable soup that takes about " +
  "thirty minutes from start to finish. First, wash two carrots, one onion, and a handful of green beans. Cut the " +
  "carrots into thin rounds and chop the onion into small pieces. Warm a spoon of olive oil in a large pot over " +
  "medium heat. Add the onion and stir it for about four minutes, until it turns soft and golden.";
const BURSTS = [
  "Good afternoon and welcome. This is a short recording made to test how speech is found in long files.",
  "The weather today will be dry and bright. A light wind will blow from the west, and the evening will be cool.",
  "Please remember to switch off the lights when you leave the room. The last person out should also lock the door.",
];
const GAPS = [2, 14, 28, 3];

const words = (text: string): string[] =>
  text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s']/gu, " ")
    .split(/\s+/)
    .filter(Boolean);
function inOrder(a: string[], b: string[]): number {
  const dp = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = 1; i <= a.length; i++)
    for (let j = 1; j <= b.length; j++)
      dp[i][j] =
        a[i - 1] === b[j - 1] ? dp[i - 1][j - 1] + 1 : Math.max(dp[i - 1][j], dp[i][j - 1]);
  return dp[a.length][b.length];
}

function ff(args: string[]): void {
  const r = spawnSync(FFMPEG, ["-y", "-v", "error", ...args], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`ffmpeg: ${r.stderr}`);
}
function seconds(file: string): number {
  const r = spawnSync(FFMPEG, ["-i", file, "-f", "null", "-"], { encoding: "utf8" });
  const m = /time=(\d+):(\d+):([\d.]+)/g;
  let last: RegExpExecArray | null = null;
  for (let x = m.exec(r.stderr); x; x = m.exec(r.stderr)) last = x;
  return last ? Number(last[1]) * 3600 + Number(last[2]) * 60 + Number(last[3]) : 0;
}
/** Where the voice starts and ends in a spoken file (seconds), by ffmpeg's silence detection. */
function voice(file: string): { onset: number; offset: number; total: number } {
  const r = spawnSync(
    FFMPEG,
    ["-v", "info", "-i", file, "-af", "silencedetect=noise=-40dB:d=0.05", "-f", "null", "-"],
    { encoding: "utf8" },
  );
  const ends = [...r.stderr.matchAll(/silence_end: ([\d.]+)/g)].map((x) => Number(x[1]));
  const starts = [...r.stderr.matchAll(/silence_start: (-?[\d.]+)/g)].map((x) => Number(x[1]));
  const total = seconds(file);
  const onset = starts.length && starts[0] <= 0.01 && ends.length ? ends[0] : 0;
  const lastStart = starts.length ? starts[starts.length - 1] : total;
  return { onset, offset: lastStart > onset ? lastStart : total, total };
}
function speak(text: string, name: string, rate = 0): string {
  const raw = path.join(work, `${name}.sapi.wav`);
  const script =
    "Add-Type -AssemblyName System.Speech; $s = New-Object System.Speech.Synthesis.SpeechSynthesizer; " +
    `try { $s.SelectVoice('Microsoft Zira Desktop') } catch {}; $s.Rate = ${rate}; ` +
    "$s.SetOutputToWaveFile($env:ART_OUT); $s.Speak($env:ART_TEXT); $s.Dispose()";
  const r = spawnSync("powershell", ["-NoProfile", "-NonInteractive", "-Command", script], {
    env: { ...process.env, ART_TEXT: text, ART_OUT: raw },
    windowsHide: true,
  });
  if (r.status !== 0 || !existsSync(raw)) throw new Error("System.Speech could not speak");
  const out = path.join(work, `${name}.wav`);
  ff(["-i", raw, "-ar", "16000", "-ac", "1", out]);
  return out;
}
const music = (name: string, s: number): string => {
  const out = path.join(work, `${name}.wav`);
  ff(["-f", "lavfi", "-i", `aevalsrc='${MUSIC}':s=16000:d=${s}`, "-ac", "1", out]);
  return out;
};
const roomTone = (name: string, s: number): string => {
  const out = path.join(work, `${name}.wav`);
  ff([
    "-f",
    "lavfi",
    "-i",
    `anoisesrc=color=pink:amplitude=0.004:duration=${s}:sample_rate=16000`,
    out,
  ]);
  return out;
};
function concat(name: string, parts: string[]): string {
  const out = path.join(work, `${name}.wav`);
  const graph =
    parts
      .map((_, i) => `[${i}:a]aformat=sample_rates=16000:channel_layouts=mono[a${i}]`)
      .join(";") +
    `;${parts.map((_, i) => `[a${i}]`).join("")}concat=n=${parts.length}:v=0:a=1[out]`;
  ff([
    ...parts.flatMap((p) => ["-i", p]),
    "-filter_complex",
    graph,
    "-map",
    "[out]",
    // Its own identity in every run: no transcript an earlier run kept answers for it.
    "-metadata",
    `comment=voice journeys ${stamp} ${name}`,
    out,
  ]);
  return out;
}

/** Every whisper-cli launch the app makes in a case: its arguments. */
const launches: string[][] = [];
const runner: CommandRunner = {
  async run(program, args, signal, cwd, onStdout): Promise<CommandResult> {
    if (program === "whisper-cli") launches.push(args);
    return nodeRunner.run(program, args, signal, cwd, onStdout);
  },
};
/** The filter's own launch before the decode: the filter alone, or, for a run whose language is left to the engine, the
 *  filter and the language it hears in the voice (`-dl`, art-daddy/backlog#325). */
const filterAlone = (args: string[]): boolean =>
  args.includes("--vad-spans-only") || args.includes("-dl");

async function project(name: string): Promise<ClientToolContext> {
  const dir = path.join(os.tmpdir(), `artdaddy-voice-${name}-${stamp}`);
  projects.push(dir);
  await fsp.mkdir(dir, { recursive: true });
  const ctx = { ...mkCtx(dir), runner };
  await ensureTimeline(ctx.store);
  await openE2EDoc(dir);
  return ctx;
}
async function place(ctx: ClientToolContext, file: string, at = 0): Promise<string> {
  const ref = await libRef(ctx, file, "audio");
  const out = (await addClipsTool(
    {
      entries: [
        { media_ref: ref, timeline_in: at, timeline_out: at + Math.floor(seconds(file) * FPS) },
      ],
    },
    ctx,
  )) as Rec;
  expect(out.ok, JSON.stringify(out).slice(0, 300)).toBe(true);
  const tl = await loadTimeline(ctx.store);
  const clip = tl.tracks.flatMap((t) => t.clips ?? []).find((c) => c.kind !== "text");
  return String(clip?.id);
}
/** A tool's answer once it is not "still transcribing" (each call waits about a minute). */
async function settled(call: () => Promise<unknown>): Promise<Rec> {
  for (let i = 0; i < 20; i++) {
    const r = (await call()) as Rec;
    const busy =
      r.pending === true ||
      r.status === "in_progress" ||
      (Array.isArray(r.in_progress) && r.in_progress.length > 0);
    if (!busy) return r;
  }
  throw new Error("still transcribing after 20 calls");
}
type Row = [number, string, number, number];
const transcriptRows = (r: Rec): Row[] =>
  ((r.clips as Array<{ words?: Row[] }>) ?? []).flatMap((c) => c.words ?? []);
async function captionsOf(ctx: ClientToolContext, group: unknown): Promise<Clip[]> {
  const tl = await loadTimeline(ctx.store);
  return tl.tracks
    .flatMap((t) => t.clips ?? [])
    .filter((c) => c.caption_group && c.caption_group === group)
    .sort((a, b) => Number(a.timeline_in) - Number(b.timeline_in));
}
const textOf = (c: Clip): string =>
  Array.isArray(c.content)
    ? c.content.map((r) => String(r.text)).join(" ")
    : String(c.content ?? "");

let soup = "";
let soupVoice = { onset: 0, offset: 0, total: 0 };
/** The page's storage, in memory: the PC's remembered language (speechDecoding.ts) lives there. */
function memoryStorage(): Storage {
  const items = new Map<string, string>();
  return {
    get length() {
      return items.size;
    },
    clear: () => items.clear(),
    getItem: (k) => items.get(k) ?? null,
    key: (i) => [...items.keys()][i] ?? null,
    removeItem: (k) => void items.delete(k),
    setItem: (k, v) => void items.set(k, String(v)),
  };
}
const hadStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
beforeAll(async () => {
  if (!ready) return;
  Object.defineProperty(globalThis, "localStorage", {
    value: memoryStorage(),
    configurable: true,
    writable: true,
  });
  await fsp.mkdir(work, { recursive: true });
  installE2EDocuments();
  soup = speak(SOUP, "soup");
  soupVoice = voice(soup);
});
afterAll(async () => {
  if (hadStorage) Object.defineProperty(globalThis, "localStorage", hadStorage);
  else delete (globalThis as Record<string, unknown>).localStorage;
  __setExportFlag("speech_voice_filter", true);
  await resetE2EDocuments();
  await fsp.rm(work, { recursive: true, force: true }).catch(() => undefined);
  for (const dir of projects)
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => undefined);
});

describe.skipIf(!ready)("the voice filter's journeys on the shipped engine", () => {
  it("music around speech: no caption over the music, the first word captioned, no word lost word by word", async () => {
    const x4 = concat("x4", [music("intro", 20), soup, music("outro", 20)]);
    const onset = 20 + soupVoice.onset;
    const offset = 20 + soupVoice.offset;
    const ctx = await project("x4");
    const at = 5 * FPS;
    const clipId = await place(ctx, x4, at);
    const caps = await settled(() => addCaptionsTool({}, ctx));
    expect(caps.ok, JSON.stringify(caps).slice(0, 300)).toBe(true);
    const shown = (await captionsOf(ctx, caps.caption_group)).map((c) => ({
      start: (Number(c.timeline_in) - at) / FPS,
      end: (Number(c.timeline_out) - at) / FPS,
      text: textOf(c),
    }));
    console.log(
      `[voice journeys] X4 captions (s of the file; voice ${onset.toFixed(2)}-${offset.toFixed(2)}):`,
      JSON.stringify(shown.slice(0, 3)),
      "…",
      JSON.stringify(shown.slice(-2)),
    );
    expect(shown.length).toBeGreaterThan(3);
    // None over the intro (the filter's padding is 0.25 s) or past the outro's start (a caption may hold 0.5 s).
    for (const c of shown) {
      expect(
        c.start,
        `a caption over the intro music: ${JSON.stringify(c)}`,
      ).toBeGreaterThanOrEqual(onset - 0.35);
      expect(c.end, `a caption over the outro music: ${JSON.stringify(c)}`).toBeLessThanOrEqual(
        offset + 1,
      );
    }
    expect(words(shown[0].text)[0]).toBe("good");
    expect(shown[0].start).toBeLessThanOrEqual(onset + 1.5);
    const script = words(SOUP);
    expect(inOrder(script, words(shown.map((c) => c.text).join(" ")))).toBeGreaterThanOrEqual(
      Math.ceil(0.85 * script.length),
    );

    // Word by word: every word the transcript gives becomes a caption.
    const tr = await settled(() => getTranscriptTool({ clip_id: clipId }, ctx));
    const said = transcriptRows(tr).flatMap((r) => words(r[1]));
    const one = await settled(() => addCaptionsTool({ max_words: 1, text_track_id: "words" }, ctx));
    expect(one.ok, JSON.stringify(one).slice(0, 300)).toBe(true);
    const each = (await captionsOf(ctx, one.caption_group)).flatMap((c) => words(textOf(c)));
    console.log(
      `[voice journeys] X4 word by word: ${each.length} captions for ${said.length} words; the transcript's last rows ${JSON.stringify(transcriptRows(tr).slice(-14))}; the last captions ${JSON.stringify(
        (await captionsOf(ctx, one.caption_group))
          .slice(-6)
          .map((c) => [textOf(c), c.timeline_in, c.timeline_out]),
      )}`,
    );
    expect
      .soft(
        inOrder(said, each),
        `words lost: transcript ${said.join(" ")} | captions ${each.join(" ")}`,
      )
      .toBe(said.length);
    // The default captions made first, above: every word the transcript gives is in them too.
    const shownWords = words(shown.map((c) => c.text).join(" "));
    console.log(
      `[voice journeys] X4 default captions: ${shown.length} captions holding ${inOrder(said, shownWords)} of ${said.length} words`,
    );
    expect(
      inOrder(said, shownWords),
      `words lost from the default captions: transcript ${said.join(" ")} | captions ${shownWords.join(" ")}`,
    ).toBe(said.length);
  }, 900_000);

  it("a long music intro: heard as English, and the words read right", async () => {
    const x6 = concat("x6", [music("long", 32.8), soup]);
    const ctx = await project("x6");
    // A PC whose language is English, as the background's runs leave it: English is decoded greedily, so speech heard
    // as another language (the intro's) would be refused and decoded again at beam 5.
    rememberSpeechLanguage("en");
    const before = launches.length;
    await place(ctx, x6);
    const tr = await settled(() => getTranscriptTool({}, ctx));
    const got = transcriptRows(tr).flatMap((r) => words(r[1]));
    const mine = launches.slice(before);
    const beam = (a: string[]): string => (a.includes("-bs") ? a[a.indexOf("-bs") + 1] : "5");
    console.log(
      `[voice journeys] X6 launches: ${JSON.stringify(mine.map((a) => ({ filterAlone: filterAlone(a), l: a.includes("-l") ? a[a.indexOf("-l") + 1] : null, beam: beam(a) })))}; words: ${got.slice(0, 12).join(" ")}`,
    );
    expect(mine.map(filterAlone)).toEqual([true, false]);
    expect(beam(mine.find((a) => !filterAlone(a)) ?? [])).toBe("1");
    // Decoded in the English its voice was heard in (art-daddy/backlog#325), not in what the intro sounds like.
    const decode = mine.find((a) => !filterAlone(a)) ?? [];
    expect(decode[decode.indexOf("-l") + 1]).toBe("en");
    expect(lastSpeechLanguage()).toBe("en");
    const script = words(SOUP);
    expect(inOrder(script, got)).toBeGreaterThanOrEqual(Math.ceil(0.85 * script.length));
  }, 900_000);

  /** A word said quickly by the system's voice, cut to about `maxVoiceS` of voice. */
  const quickly = (text: string, name: string, maxVoiceS: number, aim = 0.9): string => {
    const raw = speak(text, `${name}_raw`, 8);
    const v = voice(raw);
    if (v.offset - v.onset <= maxVoiceS) return raw;
    const out = path.join(work, `${name}.wav`);
    const factor = Math.min(4, (v.offset - v.onset) / (maxVoiceS * aim));
    const tempo =
      factor > 2 ? `atempo=2.0,atempo=${(factor / 2).toFixed(3)}` : `atempo=${factor.toFixed(3)}`;
    ff(["-i", raw, "-af", tempo, out]);
    return out;
  };
  /** The words of the one-word cases: name, what is said, the file said, and the word the transcript must hold. */
  const answers: Array<{ name: string; spoken: () => string; said: RegExp }> = [
    { name: "yes", spoken: () => speak("Yes.", "yes_raw"), said: /\byes\b/i },
    { name: "yes_quick", spoken: () => quickly("Yes.", "yes_quick", 0.17), said: /\byes\b/i },
    { name: "no_quick", spoken: () => quickly("No.", "no_quick", 0.17), said: /\bno\b/i },
    { name: "no_154", spoken: () => quickly("No.", "no_154", 0.155, 1.045), said: /\bno\b/i },
    {
      name: "okay_quick",
      spoken: () => quickly("Okay.", "okay_quick", 0.18),
      said: /\b(okay|ok)\b/i,
    },
  ];

  it("a one-word answer is kept as speech, said as usual and said quickly", async () => {
    const lost: string[] = [];
    for (const a of answers) {
      const spoken = a.spoken();
      const file = concat(`${a.name}_in_room`, [
        roomTone(`${a.name}_a`, 1),
        spoken,
        roomTone(`${a.name}_b`, 1.5),
      ]);
      const s = voice(spoken);
      const ctx = await project(a.name);
      await place(ctx, file);
      const tr = await settled(() => getTranscriptTool({}, ctx));
      const said = transcriptRows(tr)
        .map((r) => r[1])
        .join(" ");
      console.log(
        `[voice journeys] "${a.name}" (${(s.offset - s.onset).toFixed(3)} s of voice): ${JSON.stringify(said)} ${JSON.stringify(tr.clips)}`,
      );
      if (!a.said.test(said))
        lost.push(`${a.name} (${(s.offset - s.onset).toFixed(3)} s of voice)`);
    }
    expect(lost, "one-word answers kept as no speech").toEqual([]);
  }, 900_000);

  it("the quick one-word answers without the filter (what staging hears; printed, the case above asserts)", async () => {
    __setExportFlag("speech_voice_filter", false);
    try {
      for (const a of answers.slice(1)) {
        const quickFile = path.join(work, `${a.name}_in_room.wav`);
        if (!existsSync(quickFile)) continue;
        const ctx = await project(`${a.name}_off`);
        await place(ctx, quickFile);
        const tr = await settled(() => getTranscriptTool({}, ctx));
        console.log(
          `[voice journeys] "${a.name}" without the filter: ${JSON.stringify(
            transcriptRows(tr)
              .map((r) => r[1])
              .join(" "),
          )}`,
        );
      }
    } finally {
      __setExportFlag("speech_voice_filter", true);
    }
  }, 900_000);

  it("speech with long pauses keeps the words the decode without the filter keeps", async () => {
    const parts = [roomTone("gap0", GAPS[0])];
    const bursts: Array<{ first: string; onset: number }> = [];
    let at = GAPS[0];
    BURSTS.forEach((text, i) => {
      const b = speak(text, `burst${i}`);
      const v = voice(b);
      bursts.push({ first: words(text)[0], onset: at + v.onset });
      at += v.total + GAPS[i + 1];
      parts.push(b, roomTone(`gap${i + 1}`, GAPS[i + 1]));
    });
    const file = concat("pauses", parts);
    const late = async (on: boolean): Promise<{ words: number; late: Array<number | null> }> => {
      __setExportFlag("speech_voice_filter", on);
      const ctx = await project(`pauses_${on ? "on" : "off"}`);
      await place(ctx, file);
      const tr = await settled(() => getTranscriptTool({}, ctx));
      const caps = await settled(() => addCaptionsTool({}, ctx));
      const shown = (await captionsOf(ctx, caps.caption_group)).map((c) => ({
        start: Number(c.timeline_in) / FPS,
        text: textOf(c),
      }));
      return {
        words: transcriptRows(tr).length,
        late: bursts.map((b) => {
          const c = shown.find((x) => x.start >= b.onset - 2 && words(x.text)[0] === b.first);
          return c ? Number((c.start - b.onset).toFixed(2)) : null;
        }),
      };
    };
    // With the filter first: a transcript made without it would be served to the filter's run too (transcripts made
    // before the filter are kept and read), so the decode without the filter comes second, under the plain key only.
    const on = await late(true);
    const off = await late(false);
    __setExportFlag("speech_voice_filter", true);
    console.log(
      `[voice journeys] pauses: words ${on.words} with the filter, ${off.words} without; caption start minus voice after each pause, with ${JSON.stringify(on.late)}, without ${JSON.stringify(off.late)} (a known residual)`,
    );
    expect(on.words / off.words).toBeGreaterThanOrEqual(0.98);
  }, 900_000);
});
