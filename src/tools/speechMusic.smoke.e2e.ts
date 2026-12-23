// Music through the app's own transcription path, on the SHIPPED speech engine and the real model
// (art-daddy/backlog#278, #318). The unit tests script the engine; this is the engine itself.
//
// Synthetic music with no voice, then a spoken clip, are transcribed as the background indexer does (`-l auto`) on a PC
// whose last language was English. The voice filter runs before the engine decodes anything (speechVoiceFilter.ts, which
// masks: the filter first, in a launch of its own that, as the language is left to the engine, also hears the language
// of the voice, art-daddy/backlog#325): it hears no voice in the music, so the music costs ONE launch,
// the filter's, keeps no word and no language, and leaves English as this PC's language (before the filter the engine
// heard Sinhala at p = 0.23, the greedy run was refused for it and the music was run again at beam 5: two launches,
// gibberish kept). The spoken clip after it is heard by the filter, then decoded greedily, in the language heard in its
// voice, with its words. Then the same spoken clip on a PC whose last language the gate did not clear for greedy: the
// filter, then one decode at beam 5.
//
// Each launch's time is printed; the lab's timing budgets are read from that output, not asserted here.
// Inputs: generated (ffmpeg's aevalsrc for the music, the system's own voice for the speech: SAPI on Windows, `say` on
// macOS), or files named by ARTDADDY_E2E_MUSIC and ARTDADDY_E2E_SPEECH. Needs the model (small) where the app keeps it
// and the voice filter's model where the installer puts it (src-tauri/resources/speech, staged by fetch-sidecars);
// elsewhere it skips, except that under CI a missing filter model fails it, as a missing sidecar does.
// Run: npx vitest run --config vitest.smoke.config.ts src/tools/speechMusic.smoke.e2e.ts
import { spawnSync } from "node:child_process";
import { existsSync, promises as fsp } from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/path", async () => {
  const p = await import("node:path");
  return { resolveResource: async (r: string) => p.resolve(process.cwd(), "src-tauri", r) };
});

import { shippedSidecar } from "../test/sidecars";
import type { CommandResult, CommandRunner } from "./command";
import {
  DEFAULT_BEAM,
  GREEDY_BEAM,
  lastSpeechLanguage,
  rememberSpeechLanguage,
} from "./speechDecoding";
import { VOICE_FILTER_RESOURCE } from "./speechVoiceFilter";
import { joinPath } from "./store";
import { runWhisper, whisperModelPath } from "./transcribe";
import { whisperLanguageCalls, whisperRunFacts } from "./whisperFacts";
import { mkCtx, nodeRunner } from "./__e2e";

const proj = joinPath(os.tmpdir(), `artdaddy-speech-music-${Date.now()}`);
const model = whisperModelPath(proj, "small");
const whisper = shippedSidecar("whisper-cli");
const ffmpeg = shippedSidecar("ffmpeg");
/** The voice filter's model as the installer ships it. */
const filterModel = path.resolve(process.cwd(), "src-tauri", VOICE_FILTER_RESOURCE);
if (whisper && !existsSync(filterModel) && process.env.CI)
  throw new Error(
    `the voice filter's model is not staged at ${filterModel} (run npm run fetch:sidecars)`,
  );

/** 32.8 s of music with no voice: an arpeggio, a bass line, a kick and hats. */
const MUSIC =
  "0.18*sin(2*PI*t*440*pow(2,mod(floor(t*4),4)*4/12))" +
  "+0.25*sin(2*PI*t*110*pow(2,mod(floor(t/2),4)*5/12))" +
  "+0.5*sin(2*PI*t*55)*exp(-mod(t,0.5)*18)" +
  "+0.06*(random(0)-0.5)*exp(-mod(t+0.25,0.5)*50)";
const SCRIPT =
  "Good morning and welcome back to the channel. Today we are making a simple vegetable soup. " +
  "First, wash two carrots and one potato, then cut them into small pieces.";

function makeMusic(out: string): boolean {
  if (!ffmpeg) return false;
  const r = spawnSync(ffmpeg, [
    "-y",
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    `aevalsrc='${MUSIC}':s=48000:d=32.8`,
    "-ac",
    "2",
    "-c:a",
    "aac",
    "-b:a",
    "160k",
    out,
  ]);
  return r.status === 0 && existsSync(out);
}

function speak(text: string, out: string): boolean {
  if (process.platform === "win32") {
    const script =
      "Add-Type -AssemblyName System.Speech; " +
      "$s = New-Object System.Speech.Synthesis.SpeechSynthesizer; " +
      "$s.SetOutputToWaveFile($env:ART_OUT); $s.Speak($env:ART_TEXT); $s.Dispose()";
    const r = spawnSync("powershell", ["-NoProfile", "-NonInteractive", "-Command", script], {
      env: { ...process.env, ART_TEXT: text, ART_OUT: out },
      windowsHide: true,
    });
    return r.status === 0 && existsSync(out);
  }
  if (process.platform === "darwin") {
    const r = spawnSync("say", ["-o", out, "--data-format=LEI16@22050", text]);
    return r.status === 0 && existsSync(out);
  }
  return false;
}

/** The input named by `env`, else one made by `make`, else null. */
async function input(
  env: string,
  name: string,
  make: (out: string) => boolean,
): Promise<string | null> {
  const named = process.env[env];
  if (named) return existsSync(named) ? named : null;
  const out = path.join(proj, "src", name);
  return make(out) ? out : null;
}

interface Launch {
  args: string[];
  wallS: number;
  stderr: string;
}

const beamOf = (args: string[]): number =>
  args.includes("-bs") ? Number(args[args.indexOf("-bs") + 1]) : DEFAULT_BEAM;

/** One line per engine launch: what it was asked, what it said, and how long it took. */
function describeLaunch(what: string, l: Launch): string {
  const facts = whisperRunFacts(l.stderr);
  // The filter's own launch (masking) decodes nothing: it has no beam and no fallbacks to show. For a run whose language
  // is left to the engine it also hears the language of the voice (`-dl`, art-daddy/backlog#325).
  if (l.args.includes("--vad-spans-only") || l.args.includes("-dl")) {
    const heard = whisperLanguageCalls(l.stderr)[0];
    const language = l.args.includes("-dl")
      ? ` and language (heard ${heard ? `${heard.language} p=${heard.p}` : "none"})`
      : " only";
    return (
      `[speech music] ${what}: filter${language}, audio ${facts.audioSeconds?.toFixed(1)} s, ` +
      `engine total ${facts.wallSeconds} s, wall ${l.wallS.toFixed(2)} s`
    );
  }
  const call = whisperLanguageCalls(l.stderr)[0];
  return (
    `[speech music] ${what}: beam ${beamOf(l.args)}, -l ${l.args[l.args.indexOf("-l") + 1]}, ` +
    `heard ${call ? `${call.language} p=${call.p}` : "(named)"}, fallbacks ${/fallbacks =\s+(\d+ p \/\s+\d+ h)/.exec(l.stderr)?.[1] ?? "?"}, ` +
    `audio ${facts.audioSeconds?.toFixed(1)} s, engine total ${facts.wallSeconds} s, wall ${l.wallS.toFixed(2)} s, ` +
    `backend ${facts.backend}`
  );
}

const restore: Array<() => void> = [];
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

beforeAll(async () => {
  await fsp.mkdir(path.join(proj, "src"), { recursive: true });
  const had = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", {
    value: memoryStorage(),
    configurable: true,
    writable: true,
  });
  restore.push(() => {
    if (had) Object.defineProperty(globalThis, "localStorage", had);
    else delete (globalThis as Record<string, unknown>).localStorage;
  });
});
afterAll(async () => {
  for (const undo of restore.splice(0)) undo();
  await fsp.rm(proj, { recursive: true, force: true }).catch(() => undefined);
});

describe("music through the app's transcription, on the shipped engine", () => {
  it.skipIf(!whisper || !existsSync(model) || !existsSync(filterModel))(
    "costs the music one launch, keeps no word or language of it, and the next spoken clip runs as it would have",
    async (t) => {
      const music = await input("ARTDADDY_E2E_MUSIC", "music.m4a", makeMusic);
      const speech = await input("ARTDADDY_E2E_SPEECH", "speech.wav", (out) => speak(SCRIPT, out));
      if (!music || !speech) return t.skip();

      const launches: Launch[] = [];
      const runner: CommandRunner = {
        async run(program, args, signal, cwd, onStdout): Promise<CommandResult> {
          if (program !== "whisper-cli")
            return nodeRunner.run(program, args, signal, cwd, onStdout);
          const t0 = performance.now();
          const r = await nodeRunner.run(program, args, signal, cwd, onStdout);
          launches.push({ args, wallS: (performance.now() - t0) / 1000, stderr: r.stderr });
          return r;
        },
      };
      const ctx = { ...mkCtx(proj), runner, background: true };

      rememberSpeechLanguage("en");
      const heard = await runWhisper(ctx, music);
      const musicLaunches = launches.length;
      const afterMusic = lastSpeechLanguage();
      const next = await runWhisper(ctx, speech);
      const speechLaunches = launches.length;
      const nextLaunches = launches.slice(musicLaunches, speechLaunches);
      // The same spoken clip, as a PC whose last language was Korean runs it: Korean is not cleared for greedy. A copy
      // with a twentieth of a second more at its end, so that it is another file and not the transcript just kept.
      const again = path.join(proj, "src", "speech-again.wav");
      const copied = spawnSync(ffmpeg ?? "ffmpeg", [
        ...["-y", "-v", "error", "-i", speech, "-af", "apad=pad_dur=0.05", again],
      ]);
      expect(copied.status, "the copy of the spoken clip").toBe(0);
      rememberSpeechLanguage("ko");
      const wide = await runWhisper(ctx, again);
      const report = launches.map((l, i) =>
        describeLaunch(i < musicLaunches ? `music #${i + 1}` : `speech launch ${i + 1}`, l),
      );
      // eslint-disable-next-line no-console
      console.log(report.join("\n"));

      // The input is still what the case needs: music in which the filter hears no voice. The engine said so itself, and
      // detected no language in it. The filter runs in a launch of its own, which, for a run whose language is left to the
      // engine as here, also hears the language of the voice (art-daddy/backlog#325).
      const filterAlone = (l: Launch): boolean =>
        l.args.includes("--vad-spans-only") || l.args.includes("-dl");
      const told = (l: Launch): string => l.args[l.args.indexOf("-l") + 1];
      const decodes = (ls: Launch[]): Launch[] => ls.filter((l) => !filterAlone(l));
      expect(launches[0].args, "the filter's own launch, which hears the language too").toContain(
        "-dl",
      );
      expect(launches[0].stderr).toMatch(/Final speech segments after filtering: 0/);
      expect(whisperLanguageCalls(launches[0].stderr)).toEqual([]);
      // The music: one launch, the filter's, and no decode (#278: it was two, the second at beam 5), and kept as no
      // speech: no word, no language.
      expect(launches.slice(0, musicLaunches).map(filterAlone)).toEqual([true]);
      expect(heard.words).toEqual([]);
      expect(heard.language).toBeNull();
      expect(heard.voice).toEqual({ found: false, spans: [] });
      // ...and its language is not this PC's: English still is.
      expect(afterMusic).toBe("en");
      // The next file: heard by the filter, then decoded as planned from English, as before the music, with its voice, in
      // the language that launch heard in it.
      expect(nextLaunches.map(filterAlone)).toEqual([true, false]);
      expect(decodes(nextLaunches).map((l) => beamOf(l.args))).toEqual([GREEDY_BEAM]);
      expect(decodes(nextLaunches).map(told)).toEqual(["en"]);
      expect(next.voice?.found).toBe(true);
      const said = next.words.map((w) => w.word.toLowerCase()).join(" ");
      expect(said).toContain("vegetable");
      // Korean last: the filter, then one decode at beam 5, in the English heard, kept, and English is this PC's language
      // again.
      expect(launches.slice(speechLaunches).map(filterAlone)).toEqual([true, false]);
      expect(decodes(launches.slice(speechLaunches)).map((l) => beamOf(l.args))).toEqual([
        DEFAULT_BEAM,
      ]);
      expect(decodes(launches.slice(speechLaunches)).map(told)).toEqual(["en"]);
      expect(wide.words.map((w) => w.word.toLowerCase()).join(" ")).toContain("vegetable");
      expect(lastSpeechLanguage()).toBe("en");
    },
    // macOS CI runs on three virtual cores and a virtual graphics chip: before the filter this case timed out there at
    // 600 s (macos-release run 46659928116, 1 Dec 2026), so the Mac gets a longer wait. Nothing about speed is asserted.
    process.platform === "darwin" ? 1_800_000 : 600_000,
  );
});
