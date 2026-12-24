// The decoding setting, through the REAL transcription path (runWhisper, the model check, the one-
// run-per-file join, the app cache) with a fake engine whose answer I script. What is checked is
// what the engine is asked to do and what ends up kept, not how speechDecoding.ts decides: a
// language the accuracy gate cleared is decoded greedily, every other language with the arguments
// it always had, and a transcript made narrower than its detected language needs is never kept.
import { readFileSync } from "node:fs";
import path from "node:path";

import fc from "fast-check";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { reportAppError, reportTranscription } = vi.hoisted(() => ({
  reportAppError: vi.fn(),
  reportTranscription: vi.fn(),
}));
vi.mock("../api/appEvents", async (orig) => ({
  ...(await orig<object>()),
  reportAppError,
  reportTranscription,
}));
vi.mock("@tauri-apps/api/path", () => ({ resolveResource: async (r: string) => `C:/res/${r}` }));

import { __resetExportFlags, __setExportFlag } from "../api/exportFlags";
import type { ClientToolContext } from "./context";
import { MODEL_MANIFEST } from "./modelManifest";
import {
  acceptableBeam,
  beamFor,
  DEFAULT_BEAM,
  GREEDY_BEAM,
  lastSpeechLanguage,
  rememberSpeechLanguage,
} from "./speechDecoding";
import { peekTranscript, runWhisper, WHISPER_MODELS, whisperModelPath } from "./transcribe";
import { WHISPER_LANGUAGES } from "./whisperLanguages";
import { __resetWorkGate } from "./workGate";

const DIR = "C:/data/projects/p1";
const WORK = "C:/Users/u/AppData/Local/com.artdaddy.app/work/launch-1-1";
const MODEL = whisperModelPath(DIR, "small");
const TINY = whisperModelPath(DIR, "tiny");
const CODES = Object.keys(WHISPER_LANGUAGES);
/** The voice filter's model as the installer puts it (speechVoiceFilter.ts), and what it is: written out, so this file
 *  reads the same on a commit that has no filter. */
const FILTER = "C:/res/resources/speech/ggml-silero-v6.2.0.bin";
const FILTER_PROBE = {
  id12: "2aa269b785ee",
  sha256: "2aa269b785eeb53a82983a20501ddf7c1d9c48e33ab63a41391ac6c9f7fb6987",
  size: 885_098,
  head: new Uint8Array(),
};

const spoken = (language: string, text: string): string =>
  JSON.stringify({
    result: { language },
    transcription: [
      {
        offsets: { from: 0, to: 1000 },
        text: ` ${text}`,
        tokens: [{ text: ` ${text}`, offsets: { from: 0, to: 1000 }, p: 0.9 }],
      },
    ],
  });

/** What the engine prints of a decode left to detect the language, as whisper-cli v1.9.2 does: the file it reads and the
 *  language it detected there, sure of it. Told the language, it prints no such line. */
const detectedBy = (args: readonly string[], language: string): string =>
  args[args.indexOf("-l") + 1] === "auto"
    ? `main: processing '${args[args.indexOf("-f") + 1]}' (1033600 samples, 64.6 sec), 6 threads, 1 processors, lang = auto\r\n` +
      `whisper_full_with_state: auto-detected language: ${language} (p = 0.990000)\r\n`
    : "";

/** What one launch of the engine is told to say: its transcript and, when given, what it prints on stderr. `json` replaces
 *  the transcript with exactly what the engine writes (the patched engine's output for a launch with the voice filter). */
type Say = { language: string; text: string; stderr?: string; json?: unknown };

/** The beam an engine launch was asked for: the default when its arguments name none. */
const beamOf = (args: string[]): number =>
  args.includes("-bs") ? Number(args[args.indexOf("-bs") + 1]) : DEFAULT_BEAM;

function rig(say: (launch: number, args: string[]) => Say, onLaunched?: (launch: number) => void) {
  const files = new Set<string>([MODEL, TINY]);
  const texts = new Map<string, string>();
  const kept = new Map<string, unknown>();
  const launches: string[][] = [];
  const store = {
    projectDir: DIR,
    fileIdentity: async (src: string) => `file:${src}`,
    appCache: async () => ({
      get: async (ns: string, key: string) => kept.get(`${ns}|${key}`) ?? null,
      put: async (ns: string, key: string, value: unknown) => (
        kept.set(`${ns}|${key}`, value),
        true
      ),
    }),
    prepareWork: async (rel: string) => `${WORK}/${rel}`,
    exists: async (p: string) => files.has(p),
    readText: async (p: string) => texts.get(p) ?? "",
    writeText: async (p: string, s: string) => (files.add(p), void texts.set(p, s)),
    canRename: true,
    rename: async (from: string, to: string) => (files.delete(from), void files.add(to)),
    remove: async (p: string) => void files.delete(p),
    byteSize: async (p: string) => (p === MODEL || p === TINY ? WHISPER_MODELS.small.bytes : 0),
    probeMedia: async (p: string) =>
      p === FILTER
        ? FILTER_PROBE
        : {
            id12: WHISPER_MODELS.small.sha256.slice(0, 12),
            sha256: WHISPER_MODELS.small.sha256,
            size: WHISPER_MODELS.small.bytes,
            head: new Uint8Array(),
          },
    canStreamDownload: true,
    appendBytes: async () => true,
    resolveRef: async (r: string) => r,
  };
  const runner = {
    run: async (program: string, args: string[]) => {
      if (program === "ffmpeg") {
        files.add(args[args.length - 1]);
        return { code: 0, stdout: "", stderr: "" };
      }
      const launch = launches.length;
      launches.push(args);
      const said = say(launch, args);
      const out = `${args[args.indexOf("-of") + 1]}.json`;
      files.add(out);
      texts.set(
        out,
        said.json === undefined ? spoken(said.language, said.text) : JSON.stringify(said.json),
      );
      onLaunched?.(launch);
      return { code: 0, stdout: "", stderr: said.stderr ?? detectedBy(args, said.language) };
    },
  };
  const stop = new AbortController();
  const ctx = { store, runner, signal: stop.signal } as unknown as ClientToolContext;
  return { ctx, launches, stop, kept: () => [...kept.keys()] };
}

let seq = 0;
/** A file nobody has asked about: a run still joinable from another test is never joined. */
const freshSrc = (): string => `/media/decode-${++seq}.mp4`;
const words = (t: { words: Array<{ word: string }> }): string[] => t.words.map((w) => w.word);

beforeEach(() => {
  localStorage.clear();
  __resetWorkGate();
  reportAppError.mockClear();
  reportTranscription.mockClear();
  // The decoding rules below are the ones of a launch without the voice filter: its remote switch is off for them. The
  // music of art-daddy/backlog#278 at the end runs with it, as every transcription does.
  __resetExportFlags();
  __setExportFlag("speech_voice_filter" as never, false);
});

describe("which arguments the engine is given", () => {
  it("decodes greedily for a language the gate cleared, and keeps the transcript", async () => {
    const r = rig(() => ({ language: "en", text: "hello" }));
    const src = freshSrc();
    const t = await runWhisper(r.ctx, src, "small", "en");
    expect(r.launches).toHaveLength(1);
    expect(r.launches[0].slice(-8)).toEqual(["-l", "en", "-mc", "0", "-bs", "1", "-bo", "1"]);
    expect(words(t)).toEqual(["hello"]);
    expect(words((await peekTranscript(r.ctx, src, "small", "en"))!)).toEqual(["hello"]);
  });

  it("gives every other language exactly the arguments it always had", async () => {
    // Korean is measured and NOT cleared on this model: nothing may be added after `-mc 0`.
    expect(beamFor("f16", "ko")).toBe(DEFAULT_BEAM);
    const r = rig(() => ({ language: "ko", text: "annyeong" }));
    await runWhisper(r.ctx, freshSrc(), "small", "ko");
    expect(r.launches[0][0]).toBe("-m");
    expect(r.launches[0][4]).toBe("-ojf");
    expect(r.launches[0].slice(-4)).toEqual(["-l", "ko", "-mc", "0"]);
    expect(r.launches[0]).not.toContain("-bs");
    expect(r.launches[0]).not.toContain("-bo");
  });

  it("never narrows a model size the gate did not measure, even for a cleared language", async () => {
    // Only `small` was measured. A size added later is handed to the engine as it always was until
    // someone measures it. The test gives `tiny` a spec of its own, as a later release might: a spec that
    // says which file it is, as every manifest entry does, and an entry of the manifest, which is what says
    // which files may be launched at all.
    const models = WHISPER_MODELS as Record<string, unknown>;
    const manifest = MODEL_MANIFEST as Record<string, unknown>;
    models.tiny = { ...WHISPER_MODELS.small, file: "ggml-tiny.bin" };
    manifest.tiny = { ...MODEL_MANIFEST.small, file: "ggml-tiny.bin" };
    try {
      const r = rig(() => ({ language: "en", text: "x" }));
      await runWhisper(r.ctx, freshSrc(), "tiny", "en");
      expect(r.launches).toHaveLength(1);
      expect(r.launches[0]).toContain(TINY);
      expect(r.launches[0]).not.toContain("-bs");
      expect(r.launches[0].slice(-4)).toEqual(["-l", "en", "-mc", "0"]);
      // ...while the very same request on the measured model is greedy.
      const small = rig(() => ({ language: "en", text: "x" }));
      await runWhisper(small.ctx, freshSrc(), "small", "en");
      expect(small.launches[0]).toContain("-bs");
    } finally {
      delete models.tiny;
      delete manifest.tiny;
    }
  });
});

describe("a machine's first transcription, and the ones after it", () => {
  it("runs the first auto transcription at the engine's default and remembers what it heard", async () => {
    const r = rig(() => ({ language: "en", text: "first" }));
    await runWhisper(r.ctx, freshSrc());
    expect(r.launches).toHaveLength(1);
    expect(beamOf(r.launches[0])).toBe(DEFAULT_BEAM);
    expect(lastSpeechLanguage()).toBe("en");
    expect(reportTranscription.mock.calls[0][2]).toMatchObject({ beam: DEFAULT_BEAM });
  });

  it("decodes greedily from then on, for the language it last heard", async () => {
    const r = rig(() => ({ language: "en", text: "again" }));
    await runWhisper(r.ctx, freshSrc());
    await runWhisper(r.ctx, freshSrc());
    expect(r.launches.map(beamOf)).toEqual([DEFAULT_BEAM, GREEDY_BEAM]);
    expect(reportTranscription.mock.calls.at(-1)![2]).toMatchObject({ beam: GREEDY_BEAM });
  });

  it("does not remember a language that was only asked for by name", async () => {
    const r = rig(() => ({ language: "es", text: "hola" }));
    await runWhisper(r.ctx, freshSrc(), "small", "es");
    expect(lastSpeechLanguage()).toBeNull();
  });

  it("does not remember a language the engine printed no certainty of (the middle of what it printed was dropped)", async () => {
    const r = rig(() => ({
      language: "en",
      text: "first",
      stderr: "\n\u2026[90000 bytes elided]\u2026\n",
    }));
    await runWhisper(r.ctx, freshSrc());
    expect(lastSpeechLanguage()).toBeNull();
  });
});

describe("a prediction that was too narrow", () => {
  it("is refused and run again at the width the language needs; only the re-run is kept", async () => {
    rememberSpeechLanguage("en");
    const r = rig((launch) => ({ language: "ko", text: launch === 0 ? "first" : "second" }));
    const src = freshSrc();
    const t = await runWhisper(r.ctx, src);
    expect(r.launches.map(beamOf)).toEqual([GREEDY_BEAM, DEFAULT_BEAM]);
    expect(words(t)).toEqual(["second"]);
    expect(words((await peekTranscript(r.ctx, src))!)).toEqual(["second"]);
    expect(lastSpeechLanguage()).toBe("ko");
    // One transcript, reported as the re-run it was; the refused one reports nothing.
    expect(reportTranscription).toHaveBeenCalledTimes(1);
    expect(reportTranscription.mock.calls[0][2]).toMatchObject({ beam: DEFAULT_BEAM, rerun: true });
  });

  it("is kept as it is when the language turns out to be another one the gate cleared", async () => {
    rememberSpeechLanguage("en");
    const r = rig(() => ({ language: "es", text: "hola" }));
    await runWhisper(r.ctx, freshSrc());
    expect(r.launches).toHaveLength(1);
    expect(lastSpeechLanguage()).toBe("es");
  });

  it("is never re-run for a prediction that was WIDER than needed (the opposite ordering)", async () => {
    rememberSpeechLanguage("ko"); // predicted: needs the default beam
    const r = rig(() => ({ language: "en", text: "hello" })); // it was English after all
    const src = freshSrc();
    const t = await runWhisper(r.ctx, src);
    expect(r.launches.map(beamOf)).toEqual([DEFAULT_BEAM]);
    expect(words(t)).toEqual(["hello"]);
    expect(lastSpeechLanguage()).toBe("en");
  });

  it("keeps nothing when Stop comes between the refused run and its re-run", async () => {
    rememberSpeechLanguage("en");
    let r!: ReturnType<typeof rig>;
    r = rig(
      () => ({ language: "ko", text: "first" }),
      () => r.stop.abort(), // the first run ends, and the person presses Stop at that moment
    );
    const src = freshSrc();
    await expect(runWhisper(r.ctx, src)).rejects.toThrow(/cancelled/);
    expect(r.launches).toHaveLength(1);
    expect(r.kept()).toEqual([]);
    expect(await peekTranscript(r.ctx, src)).toBeNull();
    expect(reportTranscription).not.toHaveBeenCalled();
    // The engine did say Korean, so the machine predicts Korean next time, kept transcript or not.
    expect(lastSpeechLanguage()).toBe("ko");
  });

  it("lets two callers for the same file share ONE re-run", async () => {
    rememberSpeechLanguage("en");
    const r = rig((launch) => ({ language: "ko", text: launch === 0 ? "first" : "second" }));
    const src = freshSrc();
    const [a, b] = await Promise.all([runWhisper(r.ctx, src), runWhisper(r.ctx, src)]);
    expect(r.launches.map(beamOf)).toEqual([GREEDY_BEAM, DEFAULT_BEAM]);
    expect(words(a)).toEqual(["second"]);
    expect(words(b)).toEqual(["second"]);
  });
});

// The rule that survives any rewrite: whatever the engine reports, what is KEPT was not made
// narrower than that language needs, and getting there never takes more than two re-runs.
describe("the invariant, for ANY language the engine could report", () => {
  it("never keeps a transcript made narrower than its language needs", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom(...CODES),
        fc.constantFrom(...CODES, "en", "en"),
        async (predicted, reported) => {
          localStorage.clear();
          __resetWorkGate();
          rememberSpeechLanguage(predicted);
          const r = rig(() => ({ language: reported, text: "x" }));
          const src = freshSrc();
          await runWhisper(r.ctx, src);
          const used = beamOf(r.launches.at(-1)!);
          expect(acceptableBeam(used, "f16", reported), `${predicted} -> ${reported}`).toBe(true);
          expect(r.launches.length).toBeLessThanOrEqual(2);
          expect(await peekTranscript(r.ctx, src)).not.toBeNull();
        },
      ),
      { numRuns: 60 },
    );
  });

  it("settles on the default when the language it re-runs for keeps changing", async () => {
    rememberSpeechLanguage("en");
    // Greedy hears Korean; the wider run then hears Hindi (also needing the default): never loops.
    const r = rig((launch) => ({ language: launch === 0 ? "ko" : "hi", text: String(launch) }));
    await runWhisper(r.ctx, freshSrc());
    expect(r.launches.map(beamOf)).toEqual([GREEDY_BEAM, DEFAULT_BEAM]);
  });
});

// art-daddy/backlog#278. MUSIC is what the shipped engine printed reading 32.8 s of synthetic music with no voice, greedy:
// Sinhala at 0.225644, after decoding every stretch again (10 times). Sinhala then stood as this PC's language, so the next
// speech file started at beam 5. How sure the engine was decides only that: what is kept of a file, and its run at the width
// its language needs, never read it, because the engine can be just as unsure of real speech.
const MUSIC = readFileSync(
  path.join(__dirname, "__fixtures__", "whisper", "music.stderr.txt"),
  "utf8",
);
/** What the engine prints about a run of one file of `seconds` in which it detected `code` at `p` and decoded again
 *  `fallbacks` times, in its own words. */
const heard = (code: string, p: number, fallbacks: number, seconds: number): string =>
  [
    `main: processing 'C:\\w\\a.wav' (${Math.round(seconds * 16000)} samples, ${seconds.toFixed(1)} sec), 8 threads, 1 processors, 1 beams + best of 1, lang = auto, task = transcribe, timestamps = 1 ...`,
    `whisper_full_with_state: auto-detected language: ${code} (p = ${p.toFixed(6)})`,
    `whisper_print_timings:     fallbacks = ${String(fallbacks).padStart(3)} p /   0 h`,
  ].join("\r\n");
const GIBBERISH = "ඇක්හනයිහන් death pestic";

describe("a language the engine was not sure of is never this PC's language", () => {
  it("after music, the next speech file starts greedily again", async () => {
    rememberSpeechLanguage("en");
    let playing: "music" | "speech" = "music";
    const r = rig(() =>
      playing === "music"
        ? { language: "si", text: GIBBERISH, stderr: MUSIC }
        : { language: "en", text: "hello", stderr: heard("en", 0.996725, 0, 64.6) },
    );
    await runWhisper(r.ctx, freshSrc());
    expect(lastSpeechLanguage()).toBe("en");
    playing = "speech";
    const next = await runWhisper(r.ctx, freshSrc());
    // The music is checked and run again as any file is (greedy refused for Sinhala, then the default beam); the speech
    // after it is greedy, as it was before the music.
    expect(r.launches.map(beamOf)).toEqual([GREEDY_BEAM, DEFAULT_BEAM, GREEDY_BEAM]);
    expect(words(next)).toEqual(["hello"]);
    expect(lastSpeechLanguage()).toBe("en");
  });

  it("on a PC that had heard nothing, music leaves it having heard nothing", async () => {
    const r = rig(() => ({ language: "si", text: GIBBERISH, stderr: MUSIC }));
    await runWhisper(r.ctx, freshSrc());
    expect(lastSpeechLanguage()).toBeNull();
  });

  it("a language the engine was sure of is remembered, and its refused run is run again at the width it needs", async () => {
    rememberSpeechLanguage("en");
    const r = rig((launch) => ({
      language: "ko",
      text: launch === 0 ? "first" : "second",
      stderr: heard("ko", 0.97, 0, 30),
    }));
    const t = await runWhisper(r.ctx, freshSrc());
    expect(r.launches.map(beamOf)).toEqual([GREEDY_BEAM, DEFAULT_BEAM]);
    expect(words(t)).toEqual(["second"]);
    expect(lastSpeechLanguage()).toBe("ko");
  });
});

describe("what is kept of a file, and its run at the width its language needs, never read the engine's certainty", () => {
  it("five seconds of speech at p = 0.499999 with one fallback keeps its words and is run again at beam 5", async () => {
    rememberSpeechLanguage("en");
    const r = rig((launch) => ({
      language: "hi",
      text: launch === 0 ? "first" : "second",
      stderr: heard("hi", 0.499999, 1, 5),
    }));
    const src = freshSrc();
    const t = await runWhisper(r.ctx, src);
    expect(r.launches.map(beamOf)).toEqual([GREEDY_BEAM, DEFAULT_BEAM]);
    expect(words(t)).toEqual(["second"]);
    expect(t.language).toBe("hi");
    expect(words((await peekTranscript(r.ctx, src))!)).toEqual(["second"]);
    expect(lastSpeechLanguage()).toBe("en");
  });

  it("the same speech in a language cleared for greedy is kept as it is, with its words, in one run", async () => {
    rememberSpeechLanguage("en");
    const r = rig(() => ({ language: "es", text: "hola", stderr: heard("es", 0.499999, 1, 5) }));
    const t = await runWhisper(r.ctx, freshSrc());
    expect(r.launches.map(beamOf)).toEqual([GREEDY_BEAM]);
    expect(words(t)).toEqual(["hola"]);
    expect(t.language).toBe("es");
    expect(lastSpeechLanguage()).toBe("en");
  });

  it("property: whatever language, certainty and fallbacks the engine reports, what is kept is wide enough and has its words, and only a language it was sure of is remembered", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom(...CODES),
        fc.constantFrom(...CODES, "en", "en"),
        fc.integer({ min: 0, max: 1000 }).map((n) => n / 1000),
        fc.integer({ min: 0, max: 12 }),
        fc.constantFrom(5, 32.8, 600),
        async (predicted, reported, p, fallbacks, seconds) => {
          localStorage.clear();
          __resetWorkGate();
          rememberSpeechLanguage(predicted);
          const r = rig(() => ({
            language: reported,
            text: "said",
            stderr: heard(reported, p, fallbacks, seconds),
          }));
          const t = await runWhisper(r.ctx, freshSrc());
          const label = `${predicted} -> ${reported} p=${p} fallbacks=${fallbacks} ${seconds}s`;
          expect(acceptableBeam(beamOf(r.launches.at(-1)!), "f16", reported), label).toBe(true);
          expect(words(t), label).toEqual(["said"]);
          expect(r.launches.length, label).toBeLessThanOrEqual(2);
          expect(lastSpeechLanguage(), label).toBe(p >= 0.5 ? reported : predicted);
        },
      ),
      { numRuns: 80 },
    );
  });
});

// art-daddy/backlog#278's regression test (the design of #318, section 4): a music-only file must not cost a beam-5 re-run.
// The engine is scripted as the one the app ships with our patch, as the app uses it (speechVoiceFilter.ts, masking): the
// filter runs first in a launch of its own and writes where it heard voice; a file with voice is then decoded as before
// the filter. For a run whose language is left to the engine, as here, that launch also detects each file's language in
// its voice (`-dl`, art-daddy/backlog#325) and the decode is told it. Each answer is the patched engine's own, captured in
// the lab on the #278 music recipe and on 64.6 s of English speech (__fixtures__/whisper/vad/mask, README.md there says
// how). An engine asked to decode the music answers what the shipped engine printed for it (Sinhala at p = 0.23,
// gibberish). On a build without the filter the music is decoded twice on a PC whose language is English (greedy refused
// for Sinhala, then beam 5) and its gibberish is kept.
const MASK = (name: string): string =>
  readFileSync(path.join(__dirname, "__fixtures__", "whisper", "vad", "mask", name), "utf8");
const MUSIC_SPANS: unknown = JSON.parse(MASK("spans-music.json"));
const MUSIC_SPANS_STDERR = MASK("spans-music.stderr.txt");
const SPEECH_SPANS: unknown = JSON.parse(MASK("spans-speech.json"));
const SPEECH_SPANS_STDERR = MASK("spans-speech.stderr.txt");
const MUSIC_HEARD: unknown = JSON.parse(MASK("dl-music.json"));
const MUSIC_HEARD_STDERR = MASK("dl-music.stderr.txt");
const SPEECH_HEARD: unknown = JSON.parse(MASK("dl-speech.json"));
const SPEECH_HEARD_STDERR = MASK("dl-speech.stderr.txt");
const SPEECH_DECODED: unknown = JSON.parse(MASK("plain-speech.json"));
const SPEECH_DECODED_STDERR = MASK("plain-speech.stderr.txt");
/** The filter's own launch: the filter alone, or the filter and each file's language (`-dl`). */
const filterAlone = (args: readonly string[]): boolean =>
  args.includes("--vad-spans-only") || args.includes("-dl");
/** The language a launch is told: "auto" leaves it to the engine. */
const toldOf = (args: readonly string[]): string | undefined => args[args.indexOf("-l") + 1];

describe("music with no voice, with the voice filter (art-daddy/backlog#278)", () => {
  /** The `-dl` capture over speech, naming its file as the engine names the one it is handed (its `-f`, by which that
   *  launch is read): the stand-in path the capture was saved with is replaced by the launch's own. */
  const speechHeardBy = (args: readonly string[]): string =>
    SPEECH_HEARD_STDERR.replace(
      /^main: processing '[^'\r\n]*'/m,
      () => `main: processing '${args[args.indexOf("-f") + 1]}'`,
    );
  const engine =
    (speech: boolean) =>
    (_: number, args: string[]): Say =>
      args.includes("-dl")
        ? speech
          ? { language: "", text: "", json: SPEECH_HEARD, stderr: speechHeardBy(args) }
          : { language: "", text: "", json: MUSIC_HEARD, stderr: MUSIC_HEARD_STDERR }
        : filterAlone(args)
          ? speech
            ? { language: "", text: "", json: SPEECH_SPANS, stderr: SPEECH_SPANS_STDERR }
            : { language: "", text: "", json: MUSIC_SPANS, stderr: MUSIC_SPANS_STDERR }
          : speech
            ? {
                language: "en",
                text: "",
                json: SPEECH_DECODED,
                // A decode told its language detects none, so it prints no line of how sure it is of one.
                stderr:
                  toldOf(args) === "auto"
                    ? SPEECH_DECODED_STDERR
                    : SPEECH_DECODED_STDERR.split("\n")
                        .filter((l) => !l.startsWith("whisper_full_with_state: auto-detected"))
                        .join("\n"),
              }
            : { language: "si", text: GIBBERISH, stderr: MUSIC };

  it("costs one launch, remembers no language, and is kept as no speech", async () => {
    __setExportFlag("speech_voice_filter" as never, true);
    const r = rig(engine(false));
    const src = freshSrc();
    const t = await runWhisper(r.ctx, src);
    expect(r.launches).toHaveLength(1);
    expect(lastSpeechLanguage()).toBeNull();
    expect(t.words).toEqual([]);
    expect(t.language).toBeNull();
    expect(t.voice).toEqual({ found: false, spans: [] });
    // Kept as that: read again, the same no speech, and nothing runs.
    expect((await peekTranscript(r.ctx, src))?.voice).toEqual({ found: false, spans: [] });
    expect(await runWhisper(r.ctx, src)).toMatchObject({ words: [], language: null });
    expect(r.launches).toHaveLength(1);
  });

  it("on a PC whose language is English: the music is never decoded, English stays its language, the next speech is decoded greedy", async () => {
    __setExportFlag("speech_voice_filter" as never, true);
    rememberSpeechLanguage("en");
    let speech = false;
    const r = rig((launch, args) => engine(speech)(launch, args));
    await runWhisper(r.ctx, freshSrc());
    expect(lastSpeechLanguage()).toBe("en");
    speech = true;
    const next = await runWhisper(r.ctx, freshSrc());
    // The filter heard each file once; the only decode is the speech's, at greedy.
    expect(r.launches.map(filterAlone)).toEqual([true, true, false]);
    expect(r.launches.filter((a) => !filterAlone(a)).map(beamOf)).toEqual([GREEDY_BEAM]);
    // In the language that launch heard in its voice, not left to the decode (art-daddy/backlog#325).
    expect(r.launches.filter((a) => !filterAlone(a)).map(toldOf)).toEqual(["en"]);
    expect(words(next).join(" ")).toContain("vegetable");
    expect(next.language).toBe("en");
    expect(lastSpeechLanguage()).toBe("en");
  });
});
