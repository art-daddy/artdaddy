// Music through the app's own transcription path, on the SHIPPED speech engine and the real model
// (art-daddy/backlog#278). The unit tests script the engine; this is the engine itself.
//
// Synthetic music with no voice, then a spoken clip, are transcribed as the background indexer does (`-l auto`) on a PC
// whose last language was English. The engine hears the music as a language it is not sure of. That language used to
// stand as this PC's, so the spoken clip after the music started at beam 5 too. What is checked is what the engine was
// asked to do: the music is checked and run again as any file is (refused at greedy for a language the gate did not
// clear, then the default beam: what that costs is printed), English is still this PC's language after it, and the
// spoken clip runs greedily with its words. Then the same spoken clip on a PC whose last language the gate did not
// clear for greedy: one run, at beam 5.
//
// Each launch's time is printed; the lab's timing budgets are read from that output, not asserted here.
// Inputs: generated (ffmpeg's aevalsrc for the music, the system's own voice for the speech: SAPI on Windows, `say` on
// macOS), or files named by ARTDADDY_E2E_MUSIC and ARTDADDY_E2E_SPEECH. Needs the model (small) where the app keeps it;
// elsewhere it skips.
// Run: npx vitest run --config vitest.smoke.config.ts src/tools/speechMusic.smoke.e2e.ts
import { spawnSync } from "node:child_process";
import { existsSync, promises as fsp } from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { shippedSidecar } from "../test/sidecars";
import type { CommandResult, CommandRunner } from "./command";
import {
  DEFAULT_BEAM,
  GREEDY_BEAM,
  lastSpeechLanguage,
  rememberSpeechLanguage,
} from "./speechDecoding";
import { joinPath } from "./store";
import { runWhisper, whisperModelPath } from "./transcribe";
import { whisperLanguageCalls, whisperRunFacts } from "./whisperFacts";
import { whisperCode } from "./whisperLanguages";
import { mkCtx, nodeRunner } from "./__e2e";

const proj = joinPath(os.tmpdir(), `artdaddy-speech-music-${Date.now()}`);
const model = whisperModelPath(proj, "small");
const whisper = shippedSidecar("whisper-cli");
const ffmpeg = shippedSidecar("ffmpeg");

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
  const call = whisperLanguageCalls(l.stderr)[0];
  const facts = whisperRunFacts(l.stderr);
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
  it.skipIf(!whisper || !existsSync(model))(
    "checks the music as any file and does not keep its language; the next spoken clip runs as it would have",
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
      const nextLaunches = launches.slice(musicLaunches);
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

      // The input is still what the case needs: music the engine was not sure of.
      const call = whisperLanguageCalls(launches[0].stderr)[0];
      expect(call?.p, "the engine was sure of a language in the music").toBeLessThan(0.5);
      // The music: checked as any file is. Its language needs the default beam, so the greedy run is refused and the
      // file run again at it; what is kept is that run's.
      expect(launches.slice(0, musicLaunches).map((l) => beamOf(l.args))).toEqual([
        GREEDY_BEAM,
        DEFAULT_BEAM,
      ]);
      expect(heard.language).toBe(whisperCode(call?.language));
      // ...and its language is not this PC's: English still is.
      expect(afterMusic).toBe("en");
      // The next file: planned from English, as before the music.
      expect(nextLaunches.map((l) => beamOf(l.args))).toEqual([GREEDY_BEAM]);
      const said = next.words.map((w) => w.word.toLowerCase()).join(" ");
      expect(said).toContain("vegetable");
      // Korean last: one run at beam 5, kept, and English is this PC's language again.
      expect(launches.slice(musicLaunches + 1).map((l) => beamOf(l.args))).toEqual([DEFAULT_BEAM]);
      expect(wide.words.map((w) => w.word.toLowerCase()).join(" ")).toContain("vegetable");
      expect(lastSpeechLanguage()).toBe("en");
    },
    600_000,
  );
});
