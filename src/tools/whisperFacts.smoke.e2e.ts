// The app's own whisper invocation, run for real: its stderr has to say which backend ran and how
// long it took (4i part 4), or the usage sample is empty for every user.
// Run: npx vitest run --config vitest.smoke.config.ts src/tools/whisperFacts.smoke.e2e.ts
import { existsSync, promises as fsp } from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const { reportTranscription } = vi.hoisted(() => ({ reportTranscription: vi.fn() }));
vi.mock("../api/appEvents", async (orig) => ({ ...(await orig<object>()), reportTranscription }));

import { shippedSidecar } from "../test/sidecars";
import type { CommandRunner } from "./command";
import { joinPath } from "./store";
import { runWhisper, whisperModelPath } from "./transcribe";
import { whisperRunFacts } from "./whisperFacts";
import { ff, mkCtx, nodeRunner, srcTone } from "./__e2e";

// One level under the OS temp dir, where the app's e2e runs keep the whisper model (two levels up).
const proj = joinPath(os.tmpdir(), `artdaddy-whisper-facts-${Date.now()}`);
const model = whisperModelPath(proj, "small");
const whisper = shippedSidecar("whisper-cli");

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

  it.skipIf(!whisper || !existsSync(model))(
    "hears audio that begins later than its file at its own time",
    async () => {
      const file = path.join(proj, "src", "late.mp4");
      await ff([
        ...["-y", "-f", "lavfi", "-i", "testsrc=duration=8:size=160x120:rate=25"],
        ...["-itsoffset", "2", "-f", "lavfi", "-i", "sine=frequency=440:duration=6"],
        ...["-c:a", "aac", file],
      ]);
      const soundFrom: number[] = [];
      const runner: CommandRunner = {
        async run(program, args, signal, cwd, onStdout) {
          if (program === "whisper-cli") {
            const wav = await fsp.readFile(args[args.indexOf("-f") + 1]);
            const data = wav.indexOf("data") + 8;
            let at = data;
            while (at + 1 < wav.length && Math.abs(wav.readInt16LE(at)) < 1000) at += 2;
            soundFrom.push((at - data) / 2 / 16_000);
          }
          return nodeRunner.run(program, args, signal, cwd, onStdout);
        },
      };
      await runWhisper({ ...mkCtx(proj), runner }, file, "small", undefined, { start: 0, end: 5 });
      expect(soundFrom.length).toBeGreaterThan(0);
      for (const seconds of soundFrom) expect(seconds).toBeCloseTo(2, 1);
    },
    300_000,
  );
});
