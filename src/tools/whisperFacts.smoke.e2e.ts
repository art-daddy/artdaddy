// The app's own whisper invocation, run for real: its stderr has to say which backend ran and how
// long it took (4i part 4), or the usage sample is empty for every user.
// Run: npx vitest run --config vitest.smoke.config.ts src/tools/whisperFacts.smoke.e2e.ts
import { existsSync, promises as fsp } from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const { reportTranscription, app } = vi.hoisted(() => ({
  reportTranscription: vi.fn(),
  // Where the app's installed resources are; null: a run with none, as Node has none.
  app: { dir: null as string | null },
}));
vi.mock("../api/appEvents", async (orig) => ({ ...(await orig<object>()), reportTranscription }));
vi.mock("@tauri-apps/api/path", async (orig) => {
  const p = await import("node:path");
  return {
    ...(await orig<object>()),
    resolveResource: async (resource: string) => {
      if (!app.dir) throw new Error("no app resources");
      return p.resolve(app.dir, resource);
    },
  };
});

import { __resetExportFlags, __setExportFlag, __setHeldOffByBuild } from "../api/exportFlags";
import { shippedSidecar } from "../test/sidecars";
import type { CommandRunner } from "./command";
import { VOICE_FILTER_FLAG, VOICE_FILTER_RESOURCE } from "./speechVoiceFilter";
import { joinPath } from "./store";
import { __resetVoiceFilter, runWhisper, whisperModelPath } from "./transcribe";
import { whisperRunFacts } from "./whisperFacts";
import { ff, mkCtx, nodeRunner, srcTone } from "./__e2e";

// One level under the OS temp dir, where the app's e2e runs keep the whisper model (two levels up).
const proj = joinPath(os.tmpdir(), `artdaddy-whisper-facts-${Date.now()}`);
const model = whisperModelPath(proj, "small");
const whisper = shippedSidecar("whisper-cli");
const filterModel = path.resolve(process.cwd(), "src-tauri", VOICE_FILTER_RESOURCE);

beforeAll(async () => {
  await fsp.mkdir(path.join(proj, "src"), { recursive: true });
});
afterAll(async () => {
  await fsp.rm(proj, { recursive: true, force: true }).catch(() => undefined);
});

describe("whisper as the app runs it", () => {
  it.skipIf(!whisper || !existsSync(model))(
    "says which backend it ran on, how much it heard and how long it took",
    async () => {
      const file = await srcTone(path.join(proj, "src", "tone.wav"), { freq: 440, dur: 35 });
      const stderrs: string[] = [];
      const runner: CommandRunner = {
        async run(program, args, signal, cwd, onStdout) {
          const r = await nodeRunner.run(program, args, signal, cwd, onStdout);
          if (program === "whisper-cli") stderrs.push(r.stderr);
          return r;
        },
      };
      await runWhisper({ ...mkCtx(proj), runner }, file);
      expect(stderrs).toHaveLength(1);
      const facts = whisperRunFacts(stderrs[0]);
      console.log("[whisper] run:", facts); // eslint-disable-line no-console
      expect(facts.backend).toMatch(/^(cpu|vulkan|metal|cuda)$/);
      expect(facts.audioSeconds).toBeCloseTo(35, 1);
      expect(facts.wallSeconds).toBeGreaterThan(0);
      expect([facts.model, facts.threads! > 0]).toEqual(["small", true]);
      // The run is reported once with what it said about itself, and how it was decoded: a machine with
      // no history decodes at the engine's default beam of 5.
      expect(reportTranscription.mock.calls).toEqual([[facts, undefined, { beam: 5 }]]);
    },
    300_000,
  );

  // Only the cut made while files are heard in parts, for a launch the voice filter may hear, keeps the gap before the
  // sound: it needs the filter on, and so the installed model of the filter too.
  it("hears audio that begins later than its file at its own time, when heard in parts", async ({
    skip,
  }) => {
    skip(
      !whisper || !existsSync(model) || !existsSync(filterModel),
      "needs whisper-cli, its model and the voice filter's model",
    );
    const file = path.join(proj, "src", "late.mp4");
    await ff([
      ...["-y", "-f", "lavfi", "-i", "testsrc=duration=8:size=160x120:rate=25"],
      ...["-itsoffset", "2", "-f", "lavfi", "-i", "sine=frequency=440:duration=6"],
      ...["-c:a", "aac", file],
    ]);
    const launches: Array<{ args: string[]; soundFrom: number }> = [];
    const runner: CommandRunner = {
      async run(program, args, signal, cwd, onStdout) {
        if (program === "whisper-cli") {
          const wav = await fsp.readFile(args[args.indexOf("-f") + 1]);
          const data = wav.indexOf("data") + 8;
          let at = data;
          while (at + 1 < wav.length && Math.abs(wav.readInt16LE(at)) < 1000) at += 2;
          launches.push({ args, soundFrom: (at - data) / 2 / 16_000 });
        }
        return nodeRunner.run(program, args, signal, cwd, onStdout);
      },
    };
    app.dir = path.resolve(process.cwd(), "src-tauri");
    __resetVoiceFilter();
    __setExportFlag("speech_in_parts", true);
    __setHeldOffByBuild(false);
    try {
      await runWhisper({ ...mkCtx(proj), runner }, file, "small", undefined, {
        start: 0,
        end: 5,
      });
    } finally {
      app.dir = null;
      __resetVoiceFilter();
      __resetExportFlags();
      __setHeldOffByBuild(null);
    }
    // The first launch reads the window as it was cut, and it is the voice filter's: without the filter the window is
    // cut as before parts, which this test does not check.
    expect(launches[0]?.args).toContain(VOICE_FILTER_FLAG);
    expect(launches[0].soundFrom).toBeCloseTo(2, 1);
  }, 300_000);

  // ffmpeg gets no audio of such a window, as of one it cannot seek to. The whole file's extract has no gap before the
  // sound, so a window cut from that would be heard with the later sound in it.
  it.skipIf(!whisper || !existsSync(model))(
    "hears silence for a window that ends before the file's audio begins",
    async () => {
      const file = path.join(proj, "src", "later.mp4");
      await ff([
        ...["-y", "-f", "lavfi", "-i", "testsrc=duration=16:size=160x120:rate=25"],
        ...["-itsoffset", "10", "-f", "lavfi", "-i", "sine=frequency=440:duration=6"],
        ...["-c:a", "aac", file],
      ]);
      const peaks: number[] = [];
      const runner: CommandRunner = {
        async run(program, args, signal, cwd, onStdout) {
          if (program === "whisper-cli") {
            const wav = await fsp.readFile(args[args.indexOf("-f") + 1]);
            let peak = 0;
            for (let at = wav.indexOf("data") + 8; at + 1 < wav.length; at += 2)
              peak = Math.max(peak, Math.abs(wav.readInt16LE(at)));
            peaks.push(peak);
          }
          return nodeRunner.run(program, args, signal, cwd, onStdout);
        },
      };
      await runWhisper({ ...mkCtx(proj), runner }, file, "small", undefined, { start: 2, end: 9 });
      expect(peaks.length).toBeGreaterThan(0);
      expect(Math.max(...peaks)).toBeLessThan(1000);
    },
    300_000,
  );
});
