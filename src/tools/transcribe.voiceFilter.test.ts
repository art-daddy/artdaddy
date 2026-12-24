// The voice filter through the REAL transcription path (runWhisper, ensureTranscripts, the launch point, the commit point,
// the app cache, the pace), with a fake engine that answers the way our patched engine does (the design of
// art-daddy/backlog#318, "The JSON after the patch"). What is checked is what the engine is asked to do and what ends up
// kept, in the cache, in the transcript and in the pace: never how transcribe.ts decides it.
import { readFileSync } from "node:fs";
import path from "node:path";

import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";

const { reportAppError, reportTranscription } = vi.hoisted(() => ({
  reportAppError: vi.fn(),
  reportTranscription: vi.fn(),
}));
vi.mock("../api/appEvents", async (orig) => ({
  ...(await orig<object>()),
  reportAppError,
  reportTranscription,
}));
vi.mock("@tauri-apps/api/path", () => ({ resolveResource: async (r: string) => `C:/app/${r}` }));
// How the app uses what the filter heard is decided in speechVoiceFilter.ts alone (its mode): a test can switch it for the
// whole path through the functions that carry it. Unset, each takes the module's own, the shipped mode.
const mode = vi.hoisted(() => ({ value: undefined as "cut" | "mask" | undefined }));
/** How long the filter's own launch may go, when a test sets it (milliseconds). */
const prepassTimeout = vi.hoisted(() => ({ ms: undefined as number | undefined }));
/** How long the filter's own launch that also hears each file's language may go, when a test sets it (milliseconds). */
const languageTimeout = vi.hoisted(() => ({ ms: undefined as number | undefined }));
vi.mock("./speechVoiceFilter", async (orig) => {
  const real = await orig<typeof import("./speechVoiceFilter")>();
  return {
    ...real,
    wordsInVoice: (...a: Parameters<typeof real.wordsInVoice>) =>
      real.wordsInVoice(a[0], a[1], mode.value),
    wordTimesInVoice: (...a: Parameters<typeof real.wordTimesInVoice>) =>
      real.wordTimesInVoice(a[0], a[1], mode.value),
    decodeFrom: (...a: Parameters<typeof real.decodeFrom>) => real.decodeFrom(a[0], mode.value),
    paceSeconds: (...a: Parameters<typeof real.paceSeconds>) => real.paceSeconds(a[0], mode.value),
    spansFirst: () => real.spansFirst(mode.value),
    prepassTimeoutMs: (...a: Parameters<typeof real.prepassTimeoutMs>) =>
      prepassTimeout.ms ?? real.prepassTimeoutMs(...a),
    voiceLanguageTimeoutMs: (...a: Parameters<typeof real.voiceLanguageTimeoutMs>) =>
      languageTimeout.ms ?? real.voiceLanguageTimeoutMs(...a),
  };
});

import { __resetExportFlags, __setExportFlag } from "../api/exportFlags";
import { FakeJobs } from "../test/fakeJobs";
import type { ClientToolContext } from "./context";
import { __resetJobSupervisor, __setJobSupervisor } from "./jobSupervisor";
import { lastSpeechLanguage, rememberSpeechLanguage } from "./speechDecoding";
import { readPace } from "./speechPace";
import {
  VOICE_FILTER_MODEL,
  VOICE_FILTER_RESOURCE,
  voiceFilterArgs,
  voiceFilterCacheKey,
  voiceLanguageArgs,
} from "./speechVoiceFilter";
import {
  __resetVoiceFilter,
  ensureTranscripts,
  getTranscriptTool,
  peekTranscript,
  runWhisper,
  transcriptCacheSlot,
  WHISPER_MODELS,
  whisperModelPath,
} from "./transcribe";
import { __resetWorkGate } from "./workGate";

const DIR = "C:/data/projects/p1";
const WORK = "C:/Users/u/AppData/Local/com.artdaddy.app/work/launch-1-1";
const MODEL = whisperModelPath(DIR, "small");
/** Where the installer's copy of the filter's model is, as the mocked resolveResource names it. */
const FILTER = `C:/app/${VOICE_FILTER_RESOURCE}`;
const FILTER_NAME = VOICE_FILTER_MODEL.file;

/** What the patched engine writes for a file in which the filter heard no voice. */
const NO_VOICE = {
  result: { language: null },
  speech: { filter: FILTER_NAME, found: false, spans: [] },
  transcription: [],
};

/** What the patched engine writes for a file with speech: the word times mapped back onto the file's clock, and the
 *  sentence's own times as the engine interpolates them across the cut (it ends at 50.1 s, its last word at 12.9 s: the
 *  2 Nov trial's "7.9 s to 50.1 s"). */
const SPOKEN = {
  result: { language: "en" },
  speech: {
    filter: FILTER_NAME,
    found: true,
    spans: [
      [3020, 9840],
      [12100, 30550],
    ],
  },
  transcription: [
    {
      offsets: { from: 3020, to: 50100 },
      text: " Welcome back to the show.",
      tokens: [
        { text: " Welcome", offsets: { from: 3040, to: 3300 }, p: 0.98, t_dtw: -1 },
        { text: " back", offsets: { from: 3300, to: 3600 }, p: 0.97, t_dtw: -1 },
        { text: " to", offsets: { from: 3600, to: 3700 }, p: 0.99, t_dtw: -1 },
        { text: " the", offsets: { from: 12200, to: 12400 }, p: 0.99, t_dtw: -1 },
        { text: " show.", offsets: { from: 12400, to: 12900 }, p: 0.95, t_dtw: -1 },
      ],
    },
  ],
};

/** The decode of the speech file's own audio, without the filter (masking): what the engine wrote before the filter. */
const DECODED = {
  result: { language: "en" },
  transcription: SPOKEN.transcription.map((s) => ({ ...s, offsets: { from: 3020, to: 12900 } })),
};

/** What an engine without our patch writes for the same file with `--vad`: no record of the filter, and word times on the
 *  shortened clock. */
const UNPATCHED = {
  result: { language: "en" },
  transcription: [
    {
      offsets: { from: 0, to: 9000 },
      text: " Welcome back.",
      tokens: [
        { text: " Welcome", offsets: { from: 20, to: 280 }, p: 0.98, t_dtw: -1 },
        { text: " back.", offsets: { from: 280, to: 580 }, p: 0.97, t_dtw: -1 },
      ],
    },
  ],
};

/** What any engine writes without `--vad`. */
const plain = (language: string, text: string) => ({
  result: { language },
  transcription: [
    {
      offsets: { from: 0, to: 1000 },
      text: ` ${text}`,
      tokens: [{ text: ` ${text}`, offsets: { from: 0, to: 1000 }, p: 0.9 }],
    },
  ],
});

/** What the engine prints about a run over one file, as whisper-cli v1.9.2 does: `voiced` is the samples its filter
 *  left (absent: it printed no such line); `file` the path it was handed with `-f`, as it names it. */
const stderrOf = (opts: {
  language?: string;
  p?: number;
  voiced?: number;
  seconds?: number;
  file?: string;
}) =>
  [
    "whisper_backend_init_gpu: no GPU found",
    `main: processing '${opts.file ?? "C:\\w\\a.wav"}' (${Math.round((opts.seconds ?? 64.6) * 16000)} samples, ${(opts.seconds ?? 64.6).toFixed(1)} sec), 6 threads, 1 processors, 1 beams + best of 1, lang = auto, task = transcribe, timestamps = 1 ...`,
    ...(opts.voiced === undefined
      ? []
      : [
          `whisper_vad: Reduced audio from ${Math.round((opts.seconds ?? 64.6) * 16000)} to ${opts.voiced} samples (50.0% reduction)`,
        ]),
    ...(opts.language
      ? [
          `whisper_full_with_state: auto-detected language: ${opts.language} (p = ${(opts.p ?? 0.99).toFixed(6)})`,
        ]
      : []),
    "whisper_print_timings:    total time = 12000.00 ms",
  ].join("\r\n");

/** One launch's answer: the JSON of each file it was handed (by the order of its `-of`; null writes none), its stderr
 *  and its exit status. */
type Answer = { outputs: Array<unknown | null>; stderr?: string; code?: number };

function rig(
  answer: (launch: number, args: string[], signal?: AbortSignal) => Answer | Promise<Answer>,
  filterFile = "pinned",
) {
  const files = new Set<string>([MODEL]);
  const texts = new Map<string, string>();
  const kept = new Map<string, unknown>();
  const launches: string[][] = [];
  /** Every 16 kHz extract asked of ffmpeg, by its arguments. */
  const extracts: string[][] = [];
  /** The file each 16 kHz extract was made from (through the extracts it was cut from): what a launch is handed. */
  const madeFrom = new Map<string, string>();
  const sourceOf = (p: string): string => (madeFrom.has(p) ? sourceOf(madeFrom.get(p)!) : p);
  const store = {
    projectDir: DIR,
    fileIdentity: async (src: string) => `file:${src}`,
    appCache: async () => ({
      get: async (ns: string, key: string) => kept.get(`${ns}|${key}`) ?? null,
      put: async (ns: string, key: string, value: unknown) => (
        kept.set(`${ns}|${key}`, structuredClone(value)),
        true
      ),
    }),
    prepareWork: async (rel: string) => `${WORK}/${rel}`,
    exists: async (p: string) => files.has(p),
    readText: async (p: string) => texts.get(p) ?? "",
    writeText: async (p: string, s: string) => (files.add(p), void texts.set(p, s)),
    canRename: true,
    rename: async (from: string, to: string) => {
      files.delete(from);
      files.add(to);
      if (madeFrom.has(from)) madeFrom.set(to, madeFrom.get(from)!);
    },
    remove: async (p: string) => void files.delete(p),
    byteSize: async (p: string) => (p === MODEL ? WHISPER_MODELS.small.bytes : 64.6 * 32_000 + 44),
    probeMedia: async (p: string) => {
      if (p === FILTER) {
        if (filterFile === "missing") throw new Error("no such file");
        return {
          id12: "x",
          sha256: filterFile === "pinned" ? VOICE_FILTER_MODEL.sha256 : "0".repeat(64),
          size: VOICE_FILTER_MODEL.bytes,
          head: new Uint8Array(),
        };
      }
      return {
        id12: WHISPER_MODELS.small.sha256.slice(0, 12),
        sha256: WHISPER_MODELS.small.sha256,
        size: WHISPER_MODELS.small.bytes,
        head: new Uint8Array(),
      };
    },
    canStreamDownload: true,
    appendBytes: async () => true,
    resolveRef: async (r: string) => r,
  };
  /** What the engine does for one launch: writes each file's answer under its `-of`, and says how it ended. */
  const answered = async (args: string[], signal?: AbortSignal) => {
    const launch = launches.length;
    launches.push(args);
    const said = await answer(launch, args, signal);
    const outs = args.flatMap((a, i) => (a === "-of" ? [args[i + 1]] : []));
    outs.forEach((base, i) => {
      const json = said.outputs[i];
      if (json === null || json === undefined) return;
      files.add(`${base}.json`);
      texts.set(`${base}.json`, JSON.stringify(json));
    });
    return { code: said.code ?? 0, stdout: "", stderr: said.stderr ?? "" };
  };
  const runner = {
    run: async (program: string, args: string[], signal?: AbortSignal) => {
      if (program === "ffmpeg") {
        extracts.push(args);
        files.add(args[args.length - 1]);
        madeFrom.set(args[args.length - 1], args[args.indexOf("-i") + 1]);
        return { code: 0, stdout: "", stderr: "" };
      }
      return answered(args, signal);
    },
  };
  const ctx = { store, runner } as unknown as ClientToolContext;
  /** The file a launch's `n`th `-f` was made from. */
  const heardFile = (args: readonly string[], n = 0): string =>
    sourceOf(args.flatMap((a, i) => (a === "-f" ? [args[i + 1]] : []))[n]);
  /** The engine as jobs of the app process (src/test/fakeJobs.ts): each started job answers as a launch does, and exits,
   *  unless `hold` keeps it running, for the test to end with `jobs.exit`. */
  const asJobs = (jobs: FakeJobs, hold: (args: readonly string[]) => boolean = () => false) => {
    jobs.onStart = async (spec) => {
      if (hold(spec.args)) {
        launches.push(spec.args);
        return;
      }
      const r = await answered(spec.args);
      jobs.exit(spec.id, r.code, r.stderr);
    };
  };
  return { ctx, launches, kept, texts, heardFile, extracts, files, asJobs, answered };
}

/** The answer of an engine with our patch, for every file a launch is handed: the filtered JSON with `--vad`, the plain
 *  one without, with `--vad-spans-only` (the filter alone) the filtered JSON's `speech` block and nothing else, and with
 *  `-dl` (the filter and each file's language, art-daddy/backlog#325) {@link heardIn} the filtered JSON. */
const patched =
  (filtered: unknown, unfiltered: unknown = plain("en", "hello"), stderr?: string) =>
  (_: number, args: string[]): Answer => {
    const outputs = args
      .filter((a) => a === "-of")
      .map(() =>
        args.includes("--vad-spans-only")
          ? { speech: (filtered as { speech?: unknown }).speech }
          : args.includes("-dl")
            ? heardIn(filtered)
            : args.includes("--vad")
              ? filtered
              : unfiltered,
      );
    if (stderr !== undefined) return { outputs, stderr };
    return args.includes("-dl") ? { outputs, stderr: detectedIn(args, outputs) } : { outputs };
  };

/** What the engine prints of a launch with `-dl`, file by file, as whisper-cli v1.9.2 does: the file it reads and, for
 *  one it heard a language in, that language and how sure it was (sure, unless a test says otherwise). */
function detectedIn(args: readonly string[], outputs: ReadonlyArray<unknown>): string {
  const files = args.flatMap((a, i) => (a === "-f" ? [args[i + 1]] : []));
  return files
    .flatMap((f, i) => {
      const language = (outputs[i] as { result?: { language?: unknown } } | null)?.result?.language;
      return [
        `main: processing '${f}' (1033600 samples, 64.6 sec), 6 threads, 1 processors, lang = auto`,
        ...(typeof language === "string"
          ? [`whisper_full_with_state: auto-detected language: ${language} (p = 0.990000)`]
          : []),
      ];
    })
    .join("\r\n");
}

/** What the patched engine writes for a file at a launch with `-dl` and the filter, as the shipped engine did on the lab's
 *  files (23 Dec 2026): the language it detected in the voice (none for a file with no voice), what the filter heard, and
 *  no words. */
function heardIn(filtered: unknown) {
  const f = filtered as { speech?: { found?: unknown }; result?: { language?: unknown } };
  return {
    result: { language: f.speech?.found === true ? (f.result?.language ?? null) : null },
    speech: f.speech,
    transcription: [],
  };
}

/** The filter's own launch before the decode (masking): the filter alone (`--vad-spans-only`), or, for a run whose
 *  language is left to the engine, the filter and each file's language (`-dl`). Either decodes nothing. */
const spansOnly = (args: readonly string[]): boolean =>
  args.includes("--vad-spans-only") || args.includes("-dl");

const filtered = (args: readonly string[]): boolean => args.includes("--vad");
/** The filter's arguments as the launch point gives them, for the installer's copy. */
const FILTER_ARGS = voiceFilterArgs(FILTER);
const endsWithFilter = (args: readonly string[]): boolean =>
  args.slice(-FILTER_ARGS.length).join(" ") === FILTER_ARGS.join(" ");

let seq = 0;
const freshSrc = (): string => `/media/vad-${++seq}.mp4`;
const words = (t: { words: Array<{ word: string }> }): string[] => t.words.map((w) => w.word);

beforeEach(() => {
  localStorage.clear();
  __resetWorkGate();
  __resetVoiceFilter();
  __resetExportFlags();
  reportAppError.mockClear();
  reportTranscription.mockClear();
  mode.value = undefined;
  prepassTimeout.ms = undefined;
  languageTimeout.ms = undefined;
});
afterEach(() => {
  __resetExportFlags();
  __resetJobSupervisor();
});

describe("the launch point: every launch carries the filter while it may run", () => {
  /** The filter-alone launch's own arguments for the installer's copy, as the launch point gives them. */
  const SPANS_ARGS = ["--vad-spans-only", ...FILTER_ARGS];

  it("masking: asks the filter alone first for a run alone, a window and a run over several files in a named language, and decodes without it", async () => {
    const r = rig(patched(SPOKEN, DECODED));
    await runWhisper(r.ctx, freshSrc(), "small", "en");
    await runWhisper(r.ctx, freshSrc(), "small", "en", { start: 30, end: 90 });
    await ensureTranscripts(r.ctx, [freshSrc(), freshSrc(), freshSrc()], "small", "en");
    expect(r.launches.map(spansOnly)).toEqual([true, false, true, false, true, false]);
    for (const args of r.launches) {
      if (spansOnly(args))
        expect(args.slice(-SPANS_ARGS.length), args.join(" ")).toEqual(SPANS_ARGS);
      else expect(filtered(args), args.join(" ")).toBe(false);
      expect(args).not.toContain("-p");
      expect(args).not.toContain("-dtw");
    }
    // The run over three files is one launch of the filter over the three and one decode of the three.
    expect(r.launches.slice(4).map((a) => a.filter((x) => x === "-f").length)).toEqual([3, 3]);
  });

  it("masking: the processor's run after a crash of the graphics chip decodes again, without asking the filter again", async () => {
    const r = rig((launch, args) =>
      spansOnly(args)
        ? { outputs: [{ speech: SPOKEN.speech }] }
        : launch === 1
          ? {
              outputs: [null],
              code: -1073740791,
              stderr: "whisper_backend_init_gpu: using Vulkan0 backend",
            }
          : { outputs: [DECODED] },
    );
    const t = await runWhisper(r.ctx, freshSrc());
    expect(r.launches.map(spansOnly)).toEqual([true, false, false]);
    expect(r.launches[1]).not.toContain("-ng");
    expect(r.launches[2]).toContain("-ng");
    expect(t.voice?.found).toBe(true);
    expect(words(t)).toEqual(["Welcome", "back", "to", "the", "show."]);
  });

  it("masking: decodes as before the filter when the filter's own launch fails, and the session goes without it, said once", async () => {
    const r = rig((_, args) =>
      spansOnly(args)
        ? { outputs: [null], code: 3, stderr: "error: failed to load the VAD model" }
        : { outputs: [plain("en", "hello")] },
    );
    const t = await runWhisper(r.ctx, freshSrc(), "small", "en");
    expect(r.launches.map(spansOnly)).toEqual([true, false]);
    expect(words(t)).toEqual(["hello"]);
    expect(t.voice).toBeUndefined();
    await runWhisper(r.ctx, freshSrc(), "small", "en");
    expect(r.launches.map(spansOnly)).toEqual([true, false, false]);
    expect(reportAppError.mock.calls.map((c) => String(c[0]))).toEqual([
      expect.stringMatching(/^speech_voice_filter_filter_failed/),
    ]);
  });

  it("cutting: gives a run alone, a window and a run over several files the filter, at the end of their arguments", async () => {
    mode.value = "cut";
    const r = rig((_, args) => ({ outputs: args.filter((a) => a === "-of").map(() => SPOKEN) }));
    await runWhisper(r.ctx, freshSrc());
    await runWhisper(r.ctx, freshSrc(), "small", undefined, { start: 30, end: 90 });
    await ensureTranscripts(r.ctx, [freshSrc(), freshSrc(), freshSrc()]);
    expect(r.launches).toHaveLength(3);
    for (const args of r.launches) {
      expect(endsWithFilter(args), args.join(" ")).toBe(true);
      expect(args).not.toContain("-p");
      expect(args).not.toContain("-dtw");
    }
    // The batch is one launch over the three files, and it carries the filter once.
    expect(r.launches[2].filter((a) => a === "-f")).toHaveLength(3);
    expect(r.launches[2].filter((a) => a === "--vad")).toHaveLength(1);
  });

  it("cutting: gives the processor's run after a crash of the graphics chip the filter too", async () => {
    mode.value = "cut";
    const r = rig((launch) =>
      launch === 0
        ? {
            outputs: [null],
            code: -1073740791,
            stderr: "whisper_backend_init_gpu: using Vulkan0 backend",
          }
        : { outputs: [SPOKEN] },
    );
    const t = await runWhisper(r.ctx, freshSrc());
    expect(r.launches).toHaveLength(2);
    expect(r.launches[0]).not.toContain("-ng");
    expect(r.launches[1]).toContain("-ng");
    expect(r.launches.every(endsWithFilter)).toBe(true);
    expect(t.voice?.found).toBe(true);
  });

  it("gives no launch the filter while the remote switch is off: the launch is the one made before it existed", async () => {
    __setExportFlag("speech_voice_filter", false);
    const r = rig(patched(SPOKEN));
    const t = await runWhisper(r.ctx, freshSrc());
    await ensureTranscripts(r.ctx, [freshSrc(), freshSrc()]);
    expect(r.launches).toHaveLength(2);
    for (const args of r.launches) expect(filtered(args), args.join(" ")).toBe(false);
    expect(words(t)).toEqual(["hello"]);
    expect(t.voice).toBeUndefined();
  });

  it("runs without the filter when its model file is missing or is not the pinned one, and says so once a session", async () => {
    for (const file of ["missing", "wrong"]) {
      __resetVoiceFilter();
      reportAppError.mockClear();
      const r = rig(patched(SPOKEN), file);
      await runWhisper(r.ctx, freshSrc());
      await runWhisper(r.ctx, freshSrc());
      expect(r.launches.map(filtered), file).toEqual([false, false]);
      const said = reportAppError.mock.calls.map((c) => String(c[0]));
      expect(said, file).toHaveLength(1);
      expect(said[0], file).toMatch(
        file === "missing"
          ? /^speech_voice_filter_model_missing/
          : /^speech_voice_filter_model_wrong/,
      );
      // Only the kind leaves the machine, never a path.
      expect(said[0]).not.toContain("C:/");
    }
  });
});

describe("the commit point", () => {
  it("keeps a file with no voice as no speech, from one launch, with no language and nothing remembered", async () => {
    const r = rig(patched(NO_VOICE));
    const src = freshSrc();
    const t = await runWhisper(r.ctx, src);
    expect(r.launches).toHaveLength(1);
    expect(t.words).toEqual([]);
    expect(t.language).toBeNull();
    expect(t.voice).toEqual({ found: false, spans: [] });
    expect(lastSpeechLanguage()).toBeNull();
    // Kept, and read back the same.
    expect((await peekTranscript(r.ctx, src))?.voice).toEqual({ found: false, spans: [] });
    // No language even where an engine writes one beside "no voice" (v1.9.2 itself writes English, its language 0, for a
    // file it decoded nothing of): the record of the filter is what says there is no speech.
    const english = rig(patched({ ...NO_VOICE, result: { language: "en" } }));
    expect((await runWhisper(english.ctx, freshSrc())).language).toBeNull();
    expect(lastSpeechLanguage()).toBeNull();
  });

  it("never asks a file with no voice for a width: a PC whose language needs the widest beam makes one launch too", async () => {
    // Korean is not cleared for greedy and English is: a file with no voice is neither, and nothing about it is refused.
    for (const last of ["en", "ko"]) {
      localStorage.clear();
      rememberSpeechLanguage(last);
      const r = rig(patched(NO_VOICE));
      await runWhisper(r.ctx, freshSrc());
      expect(r.launches, last).toHaveLength(1);
      expect(lastSpeechLanguage(), last).toBe(last);
    }
  });

  it("refuses a filtered run from an engine without the patch, runs it again without the filter, and keeps only that", async () => {
    const r = rig((_, args) => ({ outputs: [filtered(args) ? UNPATCHED : plain("en", "hello")] }));
    const src = freshSrc();
    const t = await runWhisper(r.ctx, src);
    expect(r.launches.map(filtered)).toEqual([true, false]);
    expect(words(t)).toEqual(["hello"]);
    expect(t.voice).toBeUndefined();
    // Nothing of the refused run is kept, under either key: only the run without the filter, under the plain key.
    const { key } = await transcriptCacheSlot(r.ctx, src);
    expect([...r.kept.keys()]).toEqual([`transcripts|${key}`]);
    expect(reportAppError.mock.calls.map((c) => String(c[0]))).toEqual([
      expect.stringMatching(/^speech_voice_filter_engine_unpatched/),
    ]);
    // The rest of the session goes without the filter, and says nothing more.
    await runWhisper(r.ctx, freshSrc());
    expect(r.launches.map(filtered)).toEqual([true, false, false]);
    expect(reportAppError).toHaveBeenCalledTimes(1);
    expect(reportTranscription).toHaveBeenCalledTimes(2);
  });

  it("cutting: refuses the unpatched engine's files in a run over several, and runs each again alone without the filter", async () => {
    mode.value = "cut";
    const r = rig((_, args) => ({
      outputs: args
        .filter((a) => a === "-of")
        .map(() => (filtered(args) ? UNPATCHED : plain("en", "hello"))),
    }));
    const outcomes = await ensureTranscripts(r.ctx, [freshSrc(), freshSrc()]);
    expect(outcomes.every((o) => o.ok)).toBe(true);
    expect(r.launches.map(filtered)).toEqual([true, false, false]);
    expect(r.launches.slice(1).every((a) => a.filter((x) => x === "-f").length === 1)).toBe(true);
  });

  it("cutting: keeps one record per file in a run over several, a file with no voice in the middle included", async () => {
    mode.value = "cut";
    const r = rig((_, args) => ({
      outputs: args.filter((a) => a === "-of").map((_o, i) => (i === 1 ? NO_VOICE : SPOKEN)),
      stderr: [stderrOf({ language: "en" }), stderrOf({}), stderrOf({ language: "en" })].join(
        "\r\n",
      ),
    }));
    const srcs = [freshSrc(), freshSrc(), freshSrc()];
    const outcomes = await ensureTranscripts(r.ctx, srcs);
    expect(outcomes.every((o) => o.ok)).toBe(true);
    expect(r.launches).toHaveLength(1);
    const kept = await Promise.all(srcs.map((s) => peekTranscript(r.ctx, s)));
    expect(kept.map((t) => t?.voice?.found)).toEqual([true, false, true]);
    expect(kept.map((t) => t?.language)).toEqual(["en", null, "en"]);
    expect(kept.map((t) => t?.words.length)).toEqual([5, 0, 5]);
  });
});

describe("reading what the patched engine wrote", () => {
  it("cutting: gives the words the times the patch mapped, and each sentence the bounds of its own words, not the engine's", async () => {
    mode.value = "cut";
    const r = rig(patched(SPOKEN));
    const t = await runWhisper(r.ctx, freshSrc());
    expect(words(t)).toEqual(["Welcome", "back", "to", "the", "show."]);
    expect(t.words.map((w) => [w.start_seconds, w.end_seconds])).toEqual([
      [3.04, 3.3],
      [3.3, 3.6],
      [3.6, 3.7],
      [12.2, 12.4],
      [12.4, 12.9],
    ]);
    // The engine stored the sentence as 3.02 s to 50.1 s: interpolated across the stretch the filter cut.
    expect(t.segments.map((s) => [s.start_seconds, s.end_seconds])).toEqual([[3.04, 12.9]]);
    expect(t.duration_seconds).toBe(12.9);
    expect(t.voice).toEqual({
      found: true,
      spans: [
        [3.02, 9.84],
        [12.1, 30.55],
      ],
    });
  });

  it("moves a window's spans onto the file's clock with its words", async () => {
    const r = rig(patched(SPOKEN, DECODED));
    const src = freshSrc();
    const t = await runWhisper(r.ctx, src, "small", undefined, { start: 100, end: 160 });
    expect(t.words[0].start_seconds).toBeCloseTo(103.04, 9);
    expect(t.voice?.spans).toEqual([
      [103.02, 109.84],
      [112.1, 130.55],
    ]);
    // And so does the window's transcript as it is kept and read again.
    const again = await peekTranscript(r.ctx, src, "small", undefined, { start: 100, end: 160 });
    expect(again?.voice?.spans).toEqual(t.voice?.spans);
    expect(again?.segments.map((s) => [s.start_seconds, s.end_seconds])).toEqual([[103.04, 112.9]]);
  });
});

describe("the cache", () => {
  it("keeps a transcript the filter heard under its own key, which only the switch on reads: off is a way back", async () => {
    const r = rig(patched(NO_VOICE));
    const src = freshSrc();
    await runWhisper(r.ctx, src);
    const { key } = await transcriptCacheSlot(r.ctx, src);
    expect([...r.kept.keys()]).toEqual([`transcripts|${voiceFilterCacheKey(key!)}`]);
    expect(await peekTranscript(r.ctx, src)).not.toBeNull();
    __setExportFlag("speech_voice_filter", false);
    expect(await peekTranscript(r.ctx, src)).toBeNull();
    // A request with the switch off runs again, without the filter, and keeps its words under the plain key.
    const t = await runWhisper(r.ctx, src);
    expect(words(t)).toEqual(["hello"]);
    expect(r.launches.map(filtered)).toEqual([true, false]);
  });

  it("still serves a transcript made before the filter while the switch is on, and prefers one the filter heard", async () => {
    const r = rig(patched(NO_VOICE));
    const src = freshSrc();
    const { key } = await transcriptCacheSlot(r.ctx, src);
    const cache = (await r.ctx.store.appCache())!;
    await cache.put("transcripts", key!, plain("en", "before"));
    expect(words((await peekTranscript(r.ctx, src))!)).toEqual(["before"]);
    // A run asked for now is served it: nothing is run again.
    expect(words(await runWhisper(r.ctx, src))).toEqual(["before"]);
    expect(r.launches).toHaveLength(0);
    // Once a transcript made with the filter is kept too, that one is read while the switch is on.
    await cache.put("transcripts", voiceFilterCacheKey(key!), NO_VOICE);
    expect((await peekTranscript(r.ctx, src))?.voice).toEqual({ found: false, spans: [] });
    __setExportFlag("speech_voice_filter", false);
    expect(words((await peekTranscript(r.ctx, src))!)).toEqual(["before"]);
  });

  it("never serves what an earlier revision of the filter kept: a file an earlier build heard as no speech runs again", async () => {
    // Round 3: review builds kept a quick one-word answer as no speech under the filter's revision-1 key (its shortest
    // speech was 250 ms, then 160); 144 hears it. That entry is never read again, and a run hears the file afresh.
    const r = rig(patched(SPOKEN, DECODED));
    const src = freshSrc();
    const { key } = await transcriptCacheSlot(r.ctx, src);
    const cache = (await r.ctx.store.appCache())!;
    await cache.put("transcripts", `${key!}|vad1`, NO_VOICE);
    expect(await peekTranscript(r.ctx, src)).toBeNull();
    const t = await runWhisper(r.ctx, src);
    expect(words(t)).toEqual(["Welcome", "back", "to", "the", "show."]);
    expect(t.voice?.found).toBe(true);
    expect(r.launches.map(filtered)).toEqual([true, false]);
  });
});

describe("the pace counts the audio the engine decoded", () => {
  it("cutting: measures a filtered run by the voice the filter kept, from the engine's own count", async () => {
    mode.value = "cut";
    const r = rig(patched(SPOKEN, undefined, stderrOf({ language: "en", voiced: 320_000 })));
    await runWhisper(r.ctx, freshSrc());
    expect(readPace()).toEqual([[20, 12, "cpu"]]);
  });

  it("cutting: falls back on the spans the filter reported when the engine's count is not in its output", async () => {
    mode.value = "cut";
    const r = rig(patched(SPOKEN, undefined, stderrOf({ language: "en" })));
    await runWhisper(r.ctx, freshSrc());
    const [sample] = readPace();
    expect(sample[0]).toBeCloseTo(6.82 + 18.45, 9);
  });

  it("keeps nothing of a file with no voice: it decoded nothing, and would make this PC look fast", async () => {
    const r = rig(patched(NO_VOICE, undefined, stderrOf({})));
    await runWhisper(r.ctx, freshSrc());
    expect(readPace()).toEqual([]);
    expect(r.launches).toHaveLength(1);
  });

  it("measures a run without the filter by all the audio it was handed, as before", async () => {
    __setExportFlag("speech_voice_filter", false);
    const r = rig(patched(SPOKEN, undefined, stderrOf({ language: "en", voiced: 320_000 })));
    await runWhisper(r.ctx, freshSrc());
    expect(readPace()).toEqual([[64.6, 12, "cpu"]]);
  });
});

describe("the mode is decided in speechVoiceFilter.ts alone", () => {
  /** A file decoded whole (the candidate that masks): the voice from 3.02 s to 9.84 s, and words written over the music
   *  after it. */
  const OVER_MUSIC = {
    result: { language: "en" },
    speech: { filter: FILTER_NAME, found: true, spans: [[3020, 9840]] },
    transcription: [
      {
        offsets: { from: 3020, to: 4000 },
        text: " Welcome back.",
        tokens: [
          { text: " Welcome", offsets: { from: 3040, to: 3300 }, p: 0.98 },
          { text: " back.", offsets: { from: 3300, to: 3600 }, p: 0.97 },
        ],
      },
      {
        offsets: { from: 20000, to: 21000 },
        text: " la la",
        tokens: [
          { text: " la", offsets: { from: 20000, to: 20400 }, p: 0.3 },
          { text: " la", offsets: { from: 20400, to: 21000 }, p: 0.3 },
        ],
      },
    ],
  };

  it("cutting, keeps every word the engine wrote and counts the voice it decoded", async () => {
    mode.value = "cut";
    const r = rig(patched(OVER_MUSIC, undefined, stderrOf({ language: "en", voiced: 320_000 })));
    const t = await runWhisper(r.ctx, freshSrc());
    expect(words(t)).toEqual(["Welcome", "back.", "la", "la"]);
    expect(readPace()).toEqual([[20, 12, "cpu"]]);
  });

  it("masking, keeps only the words in the voice, numbered again, drops a sentence of none, and counts all the audio", async () => {
    mode.value = "mask";
    // Masking, the engine decodes the original audio without the filter: the same sentences, with no record of it.
    const decoded = { result: OVER_MUSIC.result, transcription: OVER_MUSIC.transcription };
    const r = rig(patched(OVER_MUSIC, decoded, stderrOf({ language: "en", voiced: 320_000 })));
    const t = await runWhisper(r.ctx, freshSrc());
    expect(words(t)).toEqual(["Welcome", "back."]);
    expect(t.segments.map((s) => [s.segment_id, s.text, s.start_seconds, s.end_seconds])).toEqual([
      [1, "Welcome back.", 3.04, 3.6],
    ]);
    expect(t.words.map((w) => [w.word_id, w.segment_id, w.index_in_segment])).toEqual([
      [1, 1, 0],
      [2, 1, 1],
    ]);
    expect(readPace()).toEqual([[64.6, 12, "cpu"]]);
  });
});

describe("get_transcript: what the filter heard where each clip plays", () => {
  /** A speech clip (0 s to 30 s of its file, frames 0 to 900) and a music clip (20 s of its file, frames 900 to 1500). */
  const TIMELINE = JSON.stringify({
    canvas: { width: 1920, height: 1080, fps: 30 },
    tracks: [
      {
        id: "a1",
        kind: "audio",
        clips: [
          {
            id: "c1",
            media_ref: "/media/speech.mp4",
            source_in: 0,
            timeline_in: 0,
            timeline_out: 900,
          },
          {
            id: "c2",
            media_ref: "/media/music.mp4",
            source_in: 0,
            timeline_in: 900,
            timeline_out: 1500,
          },
        ],
      },
    ],
  });
  /** The engine with our patch, hearing the speech or the music; decoding without the filter, `decoded` for the speech
   *  (masking decodes its own audio) and no word of the music. */
  const engineFor =
    (heard: () => (args: readonly string[]) => string, decoded: unknown) =>
    (_: number, args: string[]) => {
      const music = heard()(args).includes("music");
      return {
        outputs: [
          filtered(args)
            ? music
              ? NO_VOICE
              : SPOKEN
            : music
              ? { result: { language: "en" }, transcription: [] }
              : decoded,
        ],
      };
    };
  const timelineRig = (decoded: unknown = DECODED) => {
    let heard: (args: readonly string[]) => string = () => "";
    const r = rig(engineFor(() => heard, decoded));
    heard = r.heardFile;
    r.texts.set(`${DIR}/internals/timeline.json`, TIMELINE);
    return r;
  };

  it("gives each clip its stretches with no voice in project frames, and lists a clip with no voice as no speech", async () => {
    const r = timelineRig();
    const reply = (await getTranscriptTool({}, r.ctx)) as Record<string, unknown>;
    expect(reply).toMatchObject({ ok: true, timing: "project_frames", word_count: 5 });
    expect(reply.clips).toEqual([
      {
        clip_id: "c1",
        track_id: "a1",
        words: [
          [0, "Welcome", 91, 99],
          [1, "back", 99, 108],
          [2, "to", 108, 111],
          [3, "the", 366, 372],
          [4, "show.", 372, 387],
        ],
        // No voice from 0 s to 3.02 s and from 9.84 s to 12.1 s of the file: frames 0 to 91 and 295 to 363.
        no_speech: [
          [0, 91],
          [295, 363],
        ],
      },
      { clip_id: "c2", track_id: "a1", words: [], no_speech: [[900, 1500]], speech: "none" },
    ]);
    // The music was heard by the filter alone and never decoded.
    const decodes = r.launches.filter((a) => !spansOnly(a));
    expect(decodes.map((a) => r.heardFile(a))).toEqual(["/media/speech.mp4"]);
  });

  it("says nothing of voice for a transcript made without the filter, and leaves a clip with no words out, as before", async () => {
    __setExportFlag("speech_voice_filter", false);
    const r = timelineRig(plain("en", "hello"));
    const reply = (await getTranscriptTool({}, r.ctx)) as Record<string, unknown>;
    expect(reply.clips).toEqual([{ clip_id: "c1", track_id: "a1", words: [[0, "hello", 0, 30]] }]);
    expect(r.launches.some(filtered)).toBe(false);
  });

  it("asks for nothing again: a second call reads what the first kept, the record of the filter with it", async () => {
    const r = timelineRig();
    const first = await getTranscriptTool({}, r.ctx);
    const launched = r.launches.length;
    expect(await getTranscriptTool({}, r.ctx)).toEqual(first);
    expect(r.launches).toHaveLength(launched);
  });
});

describe("cutting, on the patched engine's own output (captured in the lab, __fixtures__/whisper/vad)", () => {
  beforeEach(() => {
    mode.value = "cut";
  });
  const VAD = (name: string): string =>
    readFileSync(path.join(__dirname, "__fixtures__", "whisper", "vad", name), "utf8");
  const json = (name: string): unknown => JSON.parse(VAD(`${name}.json`));

  it("puts the first word of speech after a 20 s music intro where the voice starts, never before it (X4)", async () => {
    const r = rig(patched(json("intro-outro"), undefined, VAD("intro-outro.stderr.txt")));
    const t = await runWhisper(r.ctx, freshSrc());
    // The recipe's voice starts at 21.72 s: the design's rule is the first word within 0.5 s after it, never before.
    expect(t.words[0].start_seconds).toBeGreaterThanOrEqual(21.72);
    expect(t.words[0].start_seconds).toBeLessThanOrEqual(21.72 + 0.5);
    expect(t.words.every((w) => w.start_seconds >= 21.64 && w.end_seconds <= 61.31)).toBe(true);
    // Every sentence is bounded by its own words.
    for (const s of t.segments) {
      expect(s.start_seconds).toBe(s.words[0].start_seconds);
      expect(s.end_seconds).toBe(Math.max(...s.words.map((w) => w.end_seconds)));
    }
    expect(t.language).toBe("en");
    expect(t.voice).toEqual({
      found: true,
      spans: [
        [21.64, 59.39],
        [59.72, 61.31],
      ],
    });
  });

  it("refuses the unpatched engine's run of the same file, whose words sit on the shortened clock (the first at 0.14 s)", async () => {
    const r = rig((_, args) => ({
      outputs: [filtered(args) ? json("unpatched-intro-outro") : plain("en", "hello")],
      stderr: filtered(args) ? VAD("unpatched-intro-outro.stderr.txt") : "",
    }));
    const t = await runWhisper(r.ctx, freshSrc());
    expect(r.launches.map(filtered)).toEqual([true, false]);
    expect(words(t)).toEqual(["hello"]);
  });

  it("keeps each file's own record from one run over three, the one with no voice in the middle", async () => {
    const outputs = [json("batch.1-S2"), json("batch.2-M1"), json("batch.3-S3a")];
    const r = rig((_, args) => ({
      outputs: filtered(args) ? outputs : outputs.map(() => plain("en", "hello")),
      stderr: VAD("batch.stderr.txt"),
    }));
    const srcs = [freshSrc(), freshSrc(), freshSrc()];
    const outcomes = await ensureTranscripts(r.ctx, srcs);
    expect(outcomes.every((o) => o.ok)).toBe(true);
    expect(r.launches).toHaveLength(1);
    const kept = await Promise.all(srcs.map((s) => peekTranscript(r.ctx, s)));
    expect(kept.map((t) => t?.voice?.found)).toEqual([true, false, true]);
    expect(kept.map((t) => t?.language)).toEqual(["en", null, "en"]);
    expect(kept[1]?.words).toEqual([]);
    // The file after the one with no voice reports its own voice, not the spans of the file before it.
    expect(kept[2]?.voice?.spans).toEqual([
      [1.77, 7.19],
      [7.37, 11.03],
    ]);
  });

  it("counts in the pace the voice the engine decoded, from its own count", async () => {
    const r = rig(patched(json("speech"), undefined, VAD("speech.stderr.txt")));
    await runWhisper(r.ctx, freshSrc());
    expect(readPace()).toEqual([[988_480 / 16_000, 17.70688, "gpu"]]);
  });
});

describe("masking: the filter runs alone first, and only the files it heard voice in are decoded, without it", () => {
  /** The lab's capture of the filter alone and of today's decode (__fixtures__/whisper/vad/mask). */
  const MASK = (name: string): string =>
    readFileSync(path.join(__dirname, "__fixtures__", "whisper", "vad", "mask", name), "utf8");

  it("costs a file with no voice the filter's own launch and nothing else, kept as no speech", async () => {
    mode.value = "mask";
    const r = rig(patched(NO_VOICE, plain("si", "gibberish")));
    const src = freshSrc();
    const t = await runWhisper(r.ctx, src);
    expect(r.launches).toHaveLength(1);
    expect(spansOnly(r.launches[0])).toBe(true);
    // The filter's launch, which hears the language of a run that leaves it to the engine: the pinned model, the filter's
    // settings, no decoding argument it does not need.
    expect(r.launches[0].slice(-voiceLanguageArgs(FILTER).length)).toEqual(
      voiceLanguageArgs(FILTER),
    );
    expect(t).toMatchObject({ words: [], language: null, voice: { found: false, spans: [] } });
    expect(lastSpeechLanguage()).toBeNull();
    expect((await peekTranscript(r.ctx, src))?.voice).toEqual({ found: false, spans: [] });
  });

  it("decodes a file with voice as before the filter and keeps it with what the filter heard", async () => {
    mode.value = "mask";
    const r = rig(patched(SPOKEN, DECODED));
    const t = await runWhisper(r.ctx, freshSrc());
    expect(r.launches.map(spansOnly)).toEqual([true, false]);
    expect(r.launches[1]).not.toContain("--vad");
    // Its voice starts at 3.02 s: decoded from the start of the same audio the filter heard, as today.
    expect(r.launches[1][r.launches[1].indexOf("-f") + 1]).toBe(
      r.launches[0][r.launches[0].indexOf("-f") + 1],
    );
    expect(r.extracts.some((a) => a.includes("-ss"))).toBe(false);
    expect(words(t)).toEqual(["Welcome", "back", "to", "the", "show."]);
    expect(t.voice?.spans).toEqual([
      [3.02, 9.84],
      [12.1, 30.55],
    ]);
    expect(t.language).toBe("en");
  });

  it("decodes, of a run over three files, only the two the filter heard voice in", async () => {
    mode.value = "mask";
    const r = rig((_, args) => {
      const ofs = args.filter((a) => a === "-of").length;
      if (spansOnly(args))
        return { outputs: [SPOKEN, NO_VOICE, SPOKEN].map((j) => ({ speech: j.speech })) };
      return { outputs: Array.from({ length: ofs }, () => DECODED) };
    });
    const srcs = [freshSrc(), freshSrc(), freshSrc()];
    const outcomes = await ensureTranscripts(r.ctx, srcs);
    expect(outcomes.every((o) => o.ok)).toBe(true);
    expect(r.launches.map(spansOnly)).toEqual([true, false]);
    expect(r.launches[0].filter((a) => a === "-f")).toHaveLength(3);
    expect(r.launches[1].filter((a) => a === "-f")).toHaveLength(2);
    const kept = await Promise.all(srcs.map((s) => peekTranscript(r.ctx, s)));
    expect(kept.map((t) => t?.voice?.found)).toEqual([true, false, true]);
    expect(kept.map((t) => t?.words.length)).toEqual([5, 0, 5]);
  });

  it("on the engine's own output (captured): of S2, the #278 music and S3a in one run, the music is never decoded", async () => {
    mode.value = "mask";
    const spans = ["spans-batch.1-S2", "spans-batch.2-M1", "spans-batch.3-S3a"].map(
      (n) => JSON.parse(MASK(`${n}.json`)) as unknown,
    );
    const decoded = ["plain-batch.1-S2", "plain-batch.2-S3a"].map(
      (n) => JSON.parse(MASK(`${n}.json`)) as unknown,
    );
    const r = rig((_, args) =>
      spansOnly(args)
        ? { outputs: spans, stderr: MASK("spans-batch.stderr.txt") }
        : { outputs: decoded, stderr: MASK("plain-batch.stderr.txt") },
    );
    const srcs = [freshSrc(), freshSrc(), freshSrc()];
    const outcomes = await ensureTranscripts(r.ctx, srcs);
    expect(outcomes.every((o) => o.ok)).toBe(true);
    expect(r.launches.map((a) => a.filter((x) => x === "-f").length)).toEqual([3, 2]);
    const kept = await Promise.all(srcs.map((s) => peekTranscript(r.ctx, s)));
    expect(kept.map((t) => t?.language)).toEqual(["en", null, "en"]);
    expect(kept.map((t) => t?.voice?.found)).toEqual([true, false, true]);
    expect(kept[0]?.words.map((w) => w.word).join(" ")).toMatch(/Captions should follow the voice/);
    expect(kept[1]?.words).toEqual([]);
    expect(kept[2]?.words.map((w) => w.word).join(" ")).toMatch(/ticket/);
  });

  it("on the engine's own output (captured): keeps each word of today's decode inside the voice, never before it (S1)", async () => {
    mode.value = "mask";
    const r = rig((_, args) =>
      spansOnly(args)
        ? {
            outputs: [JSON.parse(MASK("spans-speech.json"))],
            stderr: MASK("spans-speech.stderr.txt"),
          }
        : {
            outputs: [JSON.parse(MASK("plain-speech.json"))],
            stderr: MASK("plain-speech.stderr.txt"),
          },
    );
    const t = await runWhisper(r.ctx, freshSrc());
    expect(r.launches.map(spansOnly)).toEqual([true, false]);
    // Voice from 1.48 s (the filter's span, padding included) is decoded from the file's start, as today, and the engine
    // stamps "Good" from 0 s; the recipe's voice starts at 1.72 s.
    const fileOf = (a: readonly string[]): string => a[a.indexOf("-f") + 1];
    expect(fileOf(r.launches[1])).toBe(fileOf(r.launches[0]));
    expect(t.words[0].word).toBe("Good");
    expect(t.words[0].start_seconds).toBeGreaterThanOrEqual(1.48);
    expect(t.words.every((w) => w.start_seconds >= 1.48 && w.end_seconds <= 63.26)).toBe(true);
    for (const s of t.segments) {
      expect(s.start_seconds).toBe(s.words[0].start_seconds);
      expect(s.end_seconds).toBe(Math.max(...s.words.map((w) => w.end_seconds)));
    }
    expect(t.language).toBe("en");
  });

  /** vad-lab's X6: 32.8 s of the #278 music, then 40 s of English. The filter heard voice from 34.47 s; decoded from the
   *  start, the music was heard as Javanese and the speech written as nonsense (59% of its words wrong). */
  const X6 = { speech: { filter: FILTER_NAME, found: true, spans: [[34470, 72190]] } };
  const filesOfLaunch = (a: readonly string[]): string[] =>
    a.flatMap((x, i) => (x === "-f" ? [a[i + 1]] : []));

  it("decodes a file in a named language whose voice starts 30 s in or later from where it starts (X6)", async () => {
    mode.value = "mask";
    const r = rig((_, args) => ({
      outputs: args
        .filter((a) => a === "-of")
        .map(() => (spansOnly(args) ? X6 : plain("en", "hello"))),
      stderr: spansOnly(args) ? "" : stderrOf({ language: "en", seconds: 38.3 }),
    }));
    const t = await runWhisper(r.ctx, freshSrc(), "small", "en");
    expect(r.launches.map(spansOnly)).toEqual([true, false]);
    const [[heard], [decoded]] = r.launches.map(filesOfLaunch);
    // The decode reads an extract of the run's audio that starts where the voice does.
    expect(decoded).not.toBe(heard);
    const cut = r.extracts.find((a) => a[a.indexOf("-i") + 1] === heard);
    expect(cut?.slice(cut.indexOf("-ss"), cut.indexOf("-ss") + 2)).toEqual(["-ss", "34.470"]);
    // Its words are kept on the file's clock, inside the voice the filter heard there.
    expect(t.words.map((w) => [w.word, w.start_seconds, w.end_seconds])).toEqual([
      ["hello", 34.47, 35.47],
    ]);
    expect(t.voice).toEqual({ found: true, spans: [[34.47, 72.19]] });
    expect(t.language).toBe("en");
    // The extract is the run's own: gone once the run is.
    expect(await r.ctx.store.exists(decoded)).toBe(false);
  });

  it("decodes, of a run over two files in a named language, the one whose voice starts late from there and the other from its start, in one launch", async () => {
    mode.value = "mask";
    const r = rig((_, args) =>
      spansOnly(args)
        ? { outputs: [X6, { speech: SPOKEN.speech }] }
        : { outputs: [plain("en", "hello"), DECODED] },
    );
    const srcs = [freshSrc(), freshSrc()];
    const outcomes = await ensureTranscripts(r.ctx, srcs, "small", "en");
    expect(outcomes.every((o) => o.ok)).toBe(true);
    expect(r.launches.map(spansOnly)).toEqual([true, false]);
    const [heard, decoded] = r.launches.map(filesOfLaunch);
    expect(decoded).toHaveLength(2);
    expect(decoded[0]).not.toBe(heard[0]);
    expect(decoded[1]).toBe(heard[1]);
    const kept = await Promise.all(srcs.map((s) => peekTranscript(r.ctx, s, "small", "en")));
    expect(kept[0]?.words.map((w) => [w.word, w.start_seconds])).toEqual([["hello", 34.47]]);
    expect(kept[1]?.words.map((w) => w.word)).toEqual(["Welcome", "back", "to", "the", "show."]);
  });

  it("decodes as before the filter when the engine writes no record (one without the patch), and says so once", async () => {
    mode.value = "mask";
    const r = rig((_, args) => ({
      outputs: args
        .filter((a) => a === "-of")
        .map(() => (spansOnly(args) ? null : plain("en", "hello"))),
    }));
    const t = await runWhisper(r.ctx, freshSrc());
    expect(r.launches.map(spansOnly)).toEqual([true, false]);
    expect(words(t)).toEqual(["hello"]);
    expect(t.voice).toBeUndefined();
    await runWhisper(r.ctx, freshSrc());
    expect(r.launches.map(spansOnly)).toEqual([true, false, false]);
    expect(reportAppError.mock.calls.map((c) => String(c[0]))).toEqual([
      expect.stringMatching(/^speech_voice_filter_engine_unpatched/),
    ]);
  });
});

describe("round 2 of the review (art-daddy/artdaddy#84): the filter's own launch, a run over several files, its time", () => {
  async function until(pred: () => boolean): Promise<void> {
    for (let i = 0; i < 500 && !pred(); i++) await new Promise((r) => setTimeout(r, 1));
    expect(pred()).toBe(true);
  }
  /** The page after a crash: every module fresh, the app process (its jobs) and the disk the same. */
  async function nextPage(r: ReturnType<typeof rig>, jobs: FakeJobs) {
    jobs.pageDied();
    vi.resetModules();
    const [transcribe, supervisor] = await Promise.all([
      import("./transcribe"),
      import("./jobSupervisor"),
    ]);
    supervisor.__setJobSupervisor(jobs);
    const s = r.ctx.store as unknown as {
      exists(p: string): Promise<boolean>;
      readText(p: string): Promise<string>;
      remove(p: string): Promise<void>;
      appCache(): Promise<never>;
    };
    const io = {
      exists: (p: string) => s.exists(p),
      readText: (p: string) => s.readText(p),
      remove: (p: string) => s.remove(p),
      appCache: () => s.appCache(),
    };
    return { transcribe, io };
  }
  const voiceOutputOf = (jobs: FakeJobs, id: string): string => {
    const args = jobs.submitted.find((s) => s.id === id)!.args;
    return `${args[args.indexOf("-of") + 1]}.json`;
  };

  it("lets the filter's own launch go, never finished as a transcript, when the page died while it ran", async () => {
    const r = rig(patched(SPOKEN, DECODED));
    const jobs = new FakeJobs();
    __setJobSupervisor(jobs);
    r.asJobs(jobs, spansOnly);
    const src = freshSrc();
    void runWhisper(r.ctx, src).catch(() => undefined);
    await until(() => jobs.started.length === 1);
    const [prepass] = jobs.started;
    // It wrote what it heard, and its page died before it ended.
    await r.ctx.store.writeText(
      voiceOutputOf(jobs, prepass),
      JSON.stringify({ speech: SPOKEN.speech }),
    );
    const next = await nextPage(r, jobs);
    r.asJobs(jobs);
    expect(await next.transcribe.adoptTranscriptions(next.io)).toBe(0);
    expect(jobs.killed).toEqual([prepass]);
    jobs.exit(prepass, 255);
    await until(() => jobs.forgotten.includes(prepass));
    expect(await r.ctx.store.exists(voiceOutputOf(jobs, prepass))).toBe(false);
    // Asked for again, the file runs from the start: the filter alone, then the decode, and its words are kept with what
    // the filter heard.
    const t = await next.transcribe.runWhisper(r.ctx, src);
    expect(words(t)).toEqual(["Welcome", "back", "to", "the", "show."]);
    expect(t.voice?.found).toBe(true);
    expect(jobs.submitted.map((s) => spansOnly(s.args))).toEqual([true, true, false]);
    expect(reportAppError.mock.calls.map((c) => String(c[0]))).toEqual([]);
  });

  it("lets the filter's own launch go when the page died after it ended, before the decode began", async () => {
    const r = rig(patched(SPOKEN, DECODED));
    const jobs = new FakeJobs();
    __setJobSupervisor(jobs);
    // The filter ends, and its page dies before it hears so: the decode is never asked for.
    jobs.onStart = async (spec) => {
      await r.answered(spec.args);
      jobs.pageDied();
      jobs.exit(spec.id, 0);
    };
    const src = freshSrc();
    void runWhisper(r.ctx, src).catch(() => undefined);
    await until(() => jobs.started.length === 1);
    const [prepass] = jobs.started;
    await until(() => jobs.view(prepass)?.state === "exited");
    const next = await nextPage(r, jobs);
    r.asJobs(jobs);
    expect(await next.transcribe.adoptTranscriptions(next.io)).toBe(0);
    await until(() => jobs.forgotten.includes(prepass));
    expect(await r.ctx.store.exists(voiceOutputOf(jobs, prepass))).toBe(false);
    const t = await next.transcribe.runWhisper(r.ctx, src);
    expect(words(t)).toEqual(["Welcome", "back", "to", "the", "show."]);
    expect(t.voice?.found).toBe(true);
    expect(reportAppError.mock.calls.map((c) => String(c[0]))).toEqual([]);
  });

  it("finishes the decode the page died during, with what the filter heard, its own launch already let go", async () => {
    const r = rig(patched(SPOKEN, DECODED));
    const jobs = new FakeJobs();
    __setJobSupervisor(jobs);
    r.asJobs(jobs, (args) => !spansOnly(args));
    const src = freshSrc();
    void runWhisper(r.ctx, src).catch(() => undefined);
    await until(() => jobs.started.length === 2);
    const [prepass, decode] = jobs.started;
    // The filter's launch was let go before the decode began: the decode is the run's one job.
    expect(jobs.forgotten).toEqual([prepass]);
    const next = await nextPage(r, jobs);
    expect(await next.transcribe.adoptTranscriptions(next.io)).toBe(1);
    const joined = next.transcribe.runWhisper(r.ctx, src);
    await r.answered(jobs.submitted.find((s) => s.id === decode)!.args);
    jobs.exit(decode, 0);
    const t = await joined;
    expect(words(t)).toEqual(["Welcome", "back", "to", "the", "show."]);
    expect(t.voice).toEqual({
      found: true,
      spans: [
        [3.02, 9.84],
        [12.1, 30.55],
      ],
    });
    expect(jobs.submitted).toHaveLength(2);
    expect(reportAppError.mock.calls.map((c) => String(c[0]))).toEqual([]);
  });

  it("reads, for a decode the page died during, the engine's certainty of the language the filter's own launch heard (art-daddy/backlog#325)", async () => {
    // That launch heard English in the voice and was sure of it, so the decode was told English and prints no certainty of
    // its own: only that launch's, carried with the job, lets the page that takes it over remember English.
    const r = rig((launch, args) => ({
      ...patched(SPOKEN, DECODED)(launch, args),
      stderr: args.includes("-dl")
        ? stderrOf({ language: "en", p: 0.97, file: args[args.indexOf("-f") + 1] })
        : stderrOf({ language: args[args.indexOf("-l") + 1] === "auto" ? "en" : undefined }),
    }));
    const jobs = new FakeJobs();
    __setJobSupervisor(jobs);
    r.asJobs(jobs, (args) => !spansOnly(args));
    const src = freshSrc();
    void runWhisper(r.ctx, src).catch(() => undefined);
    await until(() => jobs.started.length === 2);
    const [, decode] = jobs.started;
    const next = await nextPage(r, jobs);
    expect(await next.transcribe.adoptTranscriptions(next.io)).toBe(1);
    const joined = next.transcribe.runWhisper(r.ctx, src);
    const decodeArgs = jobs.submitted.find((s) => s.id === decode)!.args;
    expect(decodeArgs[decodeArgs.indexOf("-l") + 1]).toBe("en");
    const said = await r.answered(decodeArgs);
    jobs.exit(decode, 0, said.stderr);
    const t = await joined;
    expect(words(t)).toEqual(["Welcome", "back", "to", "the", "show."]);
    expect(t.language).toBe("en");
    expect(lastSpeechLanguage()).toBe("en");
    expect(jobs.submitted).toHaveLength(2);
  });

  it("finishes the decode the page died during with what the filter heard, when its own launch could not be let go", async () => {
    // Round 3: the app process refused to let the filter's launch go (a rejected jobs_forget), so the decode began with it
    // still listed. The page that takes over after a crash lets that launch go without taking the record the decode reads.
    const r = rig(patched(SPOKEN, DECODED));
    const jobs = new FakeJobs();
    __setJobSupervisor(jobs);
    const forget = jobs.forget.bind(jobs);
    let refuse = true;
    const isPrepass = (id: string): boolean =>
      jobs.submitted.some((s) => s.id === id && spansOnly(s.args));
    jobs.forget = async (id: string) => {
      if (refuse && isPrepass(id)) throw new Error("jobs_forget: refused");
      return forget(id);
    };
    r.asJobs(jobs, (args) => !spansOnly(args));
    const src = freshSrc();
    void runWhisper(r.ctx, src).catch(() => undefined);
    await until(() => jobs.started.length === 2);
    const [prepass, decode] = jobs.started;
    expect(jobs.forgotten).toEqual([]);
    expect(jobs.view(prepass)?.state).toBe("exited");
    refuse = false;
    const next = await nextPage(r, jobs);
    expect(await next.transcribe.adoptTranscriptions(next.io)).toBe(1);
    await until(() => jobs.forgotten.includes(prepass));
    expect(await r.ctx.store.exists(voiceOutputOf(jobs, prepass))).toBe(true);
    const joined = next.transcribe.runWhisper(r.ctx, src);
    await r.answered(jobs.submitted.find((s) => s.id === decode)!.args);
    jobs.exit(decode, 0);
    const t = await joined;
    expect(words(t)).toEqual(["Welcome", "back", "to", "the", "show."]);
    expect(t.voice).toEqual({
      found: true,
      spans: [
        [3.02, 9.84],
        [12.1, 30.55],
      ],
    });
    expect(jobs.submitted).toHaveLength(2);
    expect(reportAppError.mock.calls.map((c) => String(c[0]))).toEqual([]);
    // The decode's finish removes the record it read, as any finish does.
    await until(() => jobs.forgotten.includes(decode));
    expect(await r.ctx.store.exists(voiceOutputOf(jobs, prepass))).toBe(false);
  });

  it("keeps the filter's decision for every file of a run over several when it wrote no record of one", async () => {
    // Speech, the #278 music, and a file the filter wrote nothing for (one it could not read).
    const r = rig((_, args) =>
      spansOnly(args)
        ? { outputs: [{ speech: SPOKEN.speech }, { speech: NO_VOICE.speech }, null] }
        : {
            outputs: args
              .filter((a) => a === "-of")
              .map((_o, i, all) => (i === all.length - 1 ? plain("en", "hello") : DECODED)),
          },
    );
    const srcs = [freshSrc(), freshSrc(), freshSrc()];
    const outcomes = await ensureTranscripts(r.ctx, srcs);
    expect(outcomes.every((o) => o.ok)).toBe(true);
    // The music is never decoded: one decode, of the speech and of the file with no record.
    expect(r.launches.map((a) => [spansOnly(a), a.filter((x) => x === "-f").length])).toEqual([
      [true, 3],
      [false, 2],
    ]);
    expect(r.heardFile(r.launches[1], 0)).toBe(srcs[0]);
    expect(r.heardFile(r.launches[1], 1)).toBe(srcs[2]);
    const kept = await Promise.all(srcs.map((s) => peekTranscript(r.ctx, s)));
    expect(kept.map((t) => t?.voice?.found)).toEqual([true, false, undefined]);
    expect(kept.map((t) => t?.words.length)).toEqual([5, 0, 1]);
    expect(kept[1]?.language).toBeNull();
  });

  it("stops the filter's own launch at its time, decodes without it, and says so once", async () => {
    prepassTimeout.ms = 30;
    const hang = (signal?: AbortSignal): Promise<Answer> =>
      new Promise((resolve) =>
        signal?.addEventListener("abort", () =>
          resolve({ outputs: [null], code: -1, stderr: "cancelled" }),
        ),
      );
    const r = rig((_, args, signal) =>
      spansOnly(args) ? hang(signal) : { outputs: [plain("en", "hello")] },
    );
    const t = await runWhisper(r.ctx, freshSrc(), "small", "en");
    expect(r.launches.map(spansOnly)).toEqual([true, false]);
    expect(r.launches[1]).not.toContain("--vad");
    expect(words(t)).toEqual(["hello"]);
    expect(t.voice).toBeUndefined();
    await runWhisper(r.ctx, freshSrc(), "small", "en");
    expect(r.launches.map(spansOnly)).toEqual([true, false, false]);
    expect(reportAppError.mock.calls.map((c) => String(c[0]))).toEqual([
      expect.stringMatching(/^speech_voice_filter_filter_timeout/),
    ]);
  });

  it("ends the run when the person cancels during the filter's own launch: no decode, nothing said of the filter", async () => {
    prepassTimeout.ms = 60_000;
    const r = rig((_, args, signal) =>
      spansOnly(args)
        ? new Promise<Answer>((resolve) =>
            signal?.addEventListener("abort", () =>
              resolve({ outputs: [null], code: -1, stderr: "cancelled" }),
            ),
          )
        : { outputs: [plain("en", "hello")] },
    );
    const stop = new AbortController();
    const run = runWhisper({ ...r.ctx, signal: stop.signal }, freshSrc());
    await until(() => r.launches.length === 1);
    stop.abort();
    await expect(run).rejects.toThrow(/cancelled/);
    expect(r.launches).toHaveLength(1);
    expect(reportAppError.mock.calls.map((c) => String(c[0]))).toEqual([]);
  });
});

describe("a request made with the switch off never joins a run that hears with the filter (round 2, item 4)", () => {
  async function until(pred: () => boolean): Promise<void> {
    for (let i = 0; i < 500 && !pred(); i++) await new Promise((r) => setTimeout(r, 1));
    expect(pred()).toBe(true);
  }
  /** An engine whose filter-alone launch waits until `heard()` is called; the decode answers at once. */
  const heldFilter = () => {
    let heard!: () => void;
    const held = new Promise<void>((resolve) => (heard = resolve));
    const answer = async (_: number, args: string[]): Promise<Answer> => {
      if (!spansOnly(args))
        return { outputs: args.filter((a) => a === "-of").map(() => plain("en", "hello")) };
      await held;
      return { outputs: args.filter((a) => a === "-of").map(() => ({ speech: NO_VOICE.speech })) };
    };
    return { answer, heard: () => heard() };
  };

  it("runs a file again without the filter for a request made after the switch went off while a filtered run was going", async () => {
    const engine = heldFilter();
    const r = rig(engine.answer);
    const src = freshSrc();
    const filtered = runWhisper(r.ctx, src);
    await until(() => r.launches.length === 1);
    __setExportFlag("speech_voice_filter", false);
    // Asked while the filtered run is still going (one look runs at a time, so it waits its turn, never joining it).
    const plainRun = runWhisper(r.ctx, src);
    engine.heard();
    expect(await filtered).toMatchObject({ words: [], voice: { found: false, spans: [] } });
    const t = await plainRun;
    expect(words(t)).toEqual(["hello"]);
    expect(t.voice).toBeUndefined();
    expect(r.launches.map(spansOnly)).toEqual([true, false]);
  });

  it("and so does a run over several files", async () => {
    const engine = heldFilter();
    const r = rig(engine.answer);
    const srcs = [freshSrc(), freshSrc()];
    const filtered = ensureTranscripts(r.ctx, srcs);
    await until(() => r.launches.length === 1);
    __setExportFlag("speech_voice_filter", false);
    const plainRuns = ensureTranscripts(r.ctx, srcs);
    engine.heard();
    await filtered;
    const outcomes = await plainRuns;
    expect(outcomes.every((o) => o.ok)).toBe(true);
    const kept = await Promise.all(srcs.map((s) => peekTranscript(r.ctx, s)));
    expect(kept.map((t) => t && words(t))).toEqual([["hello"], ["hello"]]);
    expect(kept.map((t) => t?.voice)).toEqual([undefined, undefined]);
    expect(r.launches.map(spansOnly)).toEqual([true, false]);
  });

  it("and so does a run a page took over after a crash", async () => {
    const r = rig(patched(SPOKEN, DECODED));
    const jobs = new FakeJobs();
    __setJobSupervisor(jobs);
    r.asJobs(jobs, (args) => !spansOnly(args));
    const src = freshSrc();
    void runWhisper(r.ctx, src).catch(() => undefined);
    await until(() => jobs.started.length === 2);
    const decode = jobs.started[1];
    jobs.pageDied();
    vi.resetModules();
    const [transcribe, supervisor, flags] = await Promise.all([
      import("./transcribe"),
      import("./jobSupervisor"),
      import("../api/exportFlags"),
    ]);
    supervisor.__setJobSupervisor(jobs);
    r.asJobs(jobs);
    const s = r.ctx.store as unknown as {
      exists(p: string): Promise<boolean>;
      readText(p: string): Promise<string>;
      remove(p: string): Promise<void>;
      appCache(): Promise<never>;
    };
    const io = {
      exists: (p: string) => s.exists(p),
      readText: (p: string) => s.readText(p),
      remove: (p: string) => s.remove(p),
      appCache: () => s.appCache(),
    };
    flags.__setExportFlag("speech_voice_filter", false);
    expect(await transcribe.adoptTranscriptions(io)).toBe(1);
    const t = await transcribe.runWhisper(r.ctx, src);
    expect(t.voice).toBeUndefined();
    expect(jobs.submitted.map((x) => spansOnly(x.args))).toEqual([true, false, false]);
    await r.answered(jobs.submitted.find((x) => x.id === decode)!.args);
    jobs.exit(decode, 0);
    await until(() => jobs.forgotten.includes(decode));
  });
});

describe("a one-word answer, through the filter as the app runs it (round 2, item 5; QA's finding 5)", () => {
  /** The patched engine's capture (__fixtures__/whisper/vad/short): the quick "No." (0.154 s of voice, which -vspd 160
   *  lost) and the #278 music as speechMusic.smoke.e2e.ts makes it (48 kHz stereo AAC, read as the app reads it). */
  const SHORT = (name: string): unknown =>
    JSON.parse(
      readFileSync(
        path.join(__dirname, "__fixtures__", "whisper", "vad", "short", `${name}.json`),
        "utf8",
      ),
    );
  /** The engine as captured, at the shortest speech the launch asks the filter for; today's decode of the answer. */
  const engine =
    (clip: "no-quick" | "music-aac") =>
    (_: number, args: string[]): Answer =>
      spansOnly(args)
        ? { outputs: [SHORT(`spans-${clip}.vspd${args[args.indexOf("-vspd") + 1]}`)] }
        : {
            outputs: [SHORT("plain-no-quick")],
            stderr: stderrOf({ language: "en", p: 0.784205, seconds: 2.9 }),
          };

  it("is decoded and kept with its word, never as no speech", async () => {
    const r = rig(engine("no-quick"));
    const t = await runWhisper(r.ctx, freshSrc());
    expect(r.launches.map(spansOnly)).toEqual([true, false]);
    expect(words(t).join(" ")).toMatch(/^No\.?$/);
    expect(t.voice?.found).toBe(true);
    expect(t.language).toBe("en");
  });

  it("while the #278 music still costs the filter's launch alone, and is kept as no speech", async () => {
    const r = rig(engine("music-aac"));
    const t = await runWhisper(r.ctx, freshSrc());
    expect(r.launches.map(spansOnly)).toEqual([true]);
    expect(t).toMatchObject({ words: [], language: null, voice: { found: false, spans: [] } });
  });
});

describe("a transcript the filter heard answers a request in the language it was heard in (art-daddy/backlog#150)", () => {
  const languageOf = (args: readonly string[]): string => args[args.indexOf("-l") + 1];

  it("a file in which the filter heard no voice answers a request in any language: nothing runs again", async () => {
    const r = rig(patched(NO_VOICE));
    const src = freshSrc();
    await runWhisper(r.ctx, src);
    expect(r.launches).toHaveLength(1);
    const t = await runWhisper(r.ctx, src, "small", "hi");
    expect(t).toMatchObject({ words: [], language: null, voice: { found: false, spans: [] } });
    expect(r.launches).toHaveLength(1);
  });

  it("the words it heard as English answer a request in English, never one in Spanish; with the switch off, not even English", async () => {
    const r = rig(patched(SPOKEN, DECODED));
    const src = freshSrc();
    const heard = await runWhisper(r.ctx, src);
    expect(words(heard), "premise: it heard words").not.toEqual([]);
    const ran = r.launches.length;
    expect(words(await runWhisper(r.ctx, src, "small", "en"))).toEqual(words(heard));
    expect(r.launches).toHaveLength(ran);
    await runWhisper(r.ctx, src, "small", "es");
    expect(r.launches.slice(ran).map(languageOf)).toContain("es");
    // The switch is the way back to the transcripts made before the filter: what the filter heard answers nothing then.
    __setExportFlag("speech_voice_filter", false);
    const before = r.launches.length;
    await runWhisper(r.ctx, src, "small", "en");
    expect(r.launches.slice(before).map(languageOf)).toContain("en");
  });
});

describe("a run whose language is left to the engine: the filter's own launch hears it in the voice (art-daddy/backlog#325)", () => {
  /** What a launch is: the filter's own that also hears each file's language, the filter alone, or a decode. */
  const kindOf = (args: readonly string[]): "language" | "filter" | "decode" =>
    args.includes("-dl") ? "language" : args.includes("--vad-spans-only") ? "filter" : "decode";
  const languageOf = (args: readonly string[]): string | undefined =>
    args.includes("-l") ? args[args.indexOf("-l") + 1] : undefined;
  const filesOfLaunch = (a: readonly string[]): string[] =>
    a.flatMap((x, i) => (x === "-f" ? [a[i + 1]] : []));
  /** What the engine prints of a launch, file by file, as whisper-cli v1.9.2 does: the file it reads and, when it detects
   *  the language (`-dl`, or a decode left to detect it), what it detected there and how sure it was. Told the language,
   *  it prints none. */
  const printed = (
    args: readonly string[],
    heard: (n: number) => { language: string; p: number } | null,
  ): string => {
    const detects = args.includes("-dl") || languageOf(args) === "auto";
    return filesOfLaunch(args)
      .flatMap((f, n) => {
        const h = detects ? heard(n) : null;
        return [
          `main: processing '${f}' (1033600 samples, 64.6 sec), 6 threads, 1 processors, 1 beams + best of 1, lang = auto, task = transcribe, timestamps = 1 ...`,
          ...(h
            ? [
                `whisper_full_with_state: auto-detected language: ${h.language} (p = ${h.p.toFixed(6)})`,
              ]
            : []),
        ];
      })
      .join("\r\n");
  };
  const SHOW = ["Welcome", "back", "to", "the", "show."];
  /** vad-lab's X6: 32.8 s of the #278 music, then 40 s of English, as the filter heard it. */
  const X6_SPEECH = { filter: FILTER_NAME, found: true, spans: [[34470, 72190]] };
  /** What the patched engine writes for X6 at a launch with `-dl`: the language it heard in the voice, the filter's record,
   *  no words. */
  const x6Heard = (language: string) => ({
    result: { language },
    speech: X6_SPEECH,
    transcription: [],
  });
  /** The decode of X6's own audio from its start: a word in its voice, on the file's clock. */
  const X6_DECODED = {
    result: { language: "en" },
    transcription: [
      {
        offsets: { from: 35000, to: 36000 },
        text: " hello",
        tokens: [{ text: " hello", offsets: { from: 35000, to: 36000 }, p: 0.9 }],
      },
    ],
  };

  it("hears the language in the filter's own launch and decodes in it: a run alone, a window and a run over several files", async () => {
    const r = rig((launch, args) => ({
      ...patched(SPOKEN, DECODED)(launch, args),
      stderr: printed(args, () => ({ language: "en", p: 0.97 })),
    }));
    const one = await runWhisper(r.ctx, freshSrc());
    await runWhisper(r.ctx, freshSrc(), "small", undefined, { start: 30, end: 90 });
    const srcs = [freshSrc(), freshSrc(), freshSrc()];
    await ensureTranscripts(r.ctx, srcs);
    expect(r.launches.map(kindOf)).toEqual([
      "language",
      "decode",
      "language",
      "decode",
      "language",
      "decode",
    ]);
    for (const [i, args] of r.launches.entries()) {
      if (kindOf(args) === "language") {
        expect(args.slice(-voiceLanguageArgs(FILTER).length), args.join(" ")).toEqual(
          voiceLanguageArgs(FILTER),
        );
        continue;
      }
      // Told the language heard in the voice, without the filter, of the very audio the filter heard.
      expect(languageOf(args), args.join(" ")).toBe("en");
      expect(filtered(args), args.join(" ")).toBe(false);
      expect(filesOfLaunch(args)).toEqual(filesOfLaunch(r.launches[i - 1]));
    }
    expect(r.launches[4].filter((x) => x === "-f")).toHaveLength(3);
    expect(words(one)).toEqual(SHOW);
    expect(one.language).toBe("en");
    expect(one.voice?.found).toBe(true);
    const kept = await Promise.all(srcs.map((s) => peekTranscript(r.ctx, s)));
    expect(kept.map((t) => [t?.language, t?.words.length])).toEqual([
      ["en", 5],
      ["en", 5],
      ["en", 5],
    ]);
    expect(lastSpeechLanguage()).toBe("en");
  });

  it("decodes a file whose voice starts 30 s in or later from its start, in the language heard in that voice (X6)", async () => {
    mode.value = "mask";
    const r = rig((_, args) => ({
      outputs: args
        .filter((a) => a === "-of")
        .map(() =>
          kindOf(args) === "language"
            ? x6Heard("en")
            : kindOf(args) === "filter"
              ? { speech: X6_SPEECH }
              : X6_DECODED,
        ),
      stderr: printed(args, () => ({ language: "en", p: 0.997 })),
    }));
    const t = await runWhisper(r.ctx, freshSrc());
    expect(r.launches.map(kindOf)).toEqual(["language", "decode"]);
    const [[heard], [decoded]] = r.launches.map(filesOfLaunch);
    // The decode reads the run's own audio from its start, in English: no extract is cut where the voice starts.
    expect(decoded).toBe(heard);
    expect(r.extracts.some((a) => a[a.indexOf("-i") + 1] === heard)).toBe(false);
    expect(languageOf(r.launches[1])).toBe("en");
    expect(t.words.map((w) => [w.word, w.start_seconds, w.end_seconds])).toEqual([
      ["hello", 35, 36],
    ]);
    expect(t.voice).toEqual({ found: true, spans: [[34.47, 72.19]] });
    expect(t.language).toBe("en");
    expect(lastSpeechLanguage()).toBe("en");
  });

  it("decodes in the language heard in the voice only when the engine was sure of it there; unsure, the decode detects it", async () => {
    for (const [p, told] of [
      [0.3, "auto"],
      [0.997, "en"],
    ] as const) {
      localStorage.clear();
      // A decode left to detect the language is sure of it: when that launch was not, the decode's own certainty decides.
      const r = rig((launch, args) => ({
        ...patched(SPOKEN, DECODED)(launch, args),
        stderr: printed(args, () => ({ language: "en", p: args.includes("-dl") ? p : 0.99 })),
      }));
      const t = await runWhisper(r.ctx, freshSrc());
      expect(r.launches.map(kindOf), String(p)).toEqual(["language", "decode"]);
      expect(languageOf(r.launches[1]), String(p)).toBe(told);
      expect(lastSpeechLanguage(), String(p)).toBe("en");
      expect(t.language, String(p)).toBe("en");
    }
  });

  it("leaves the language of a run over files heard in two languages to the engine, as before: one launch has one -l", async () => {
    mode.value = "mask";
    const HEARD_HI = { result: { language: "hi" }, speech: SPOKEN.speech, transcription: [] };
    const r = rig((_, args) => ({
      outputs:
        kindOf(args) === "language"
          ? [x6Heard("en"), HEARD_HI]
          : kindOf(args) === "filter"
            ? [{ speech: X6_SPEECH }, { speech: SPOKEN.speech }]
            : [plain("en", "hello"), { ...DECODED, result: { language: "hi" } }],
      stderr: printed(args, (n) =>
        n === 0 ? { language: "en", p: 0.997 } : { language: "hi", p: 0.82 },
      ),
    }));
    const srcs = [freshSrc(), freshSrc()];
    const outcomes = await ensureTranscripts(r.ctx, srcs);
    expect(outcomes.every((o) => o.ok)).toBe(true);
    expect(r.launches.map(kindOf)).toEqual(["language", "decode"]);
    expect(languageOf(r.launches[1])).toBe("auto");
    // As before that launch existed: the file whose voice starts late is decoded from there, from an extract of its own.
    const [heard, decoded] = r.launches.map(filesOfLaunch);
    expect(decoded[0]).not.toBe(heard[0]);
    expect(decoded[1]).toBe(heard[1]);
    const cut = r.extracts.find((a) => a[a.indexOf("-i") + 1] === heard[0]);
    expect(cut?.slice(cut.indexOf("-ss"), cut.indexOf("-ss") + 2)).toEqual(["-ss", "34.470"]);
    const kept = await Promise.all(srcs.map((s) => peekTranscript(r.ctx, s)));
    expect(kept.map((t) => t?.language)).toEqual(["en", "hi"]);
    expect(kept[0]?.words.map((w) => [w.word, w.start_seconds])).toEqual([["hello", 34.47]]);
  });

  it("goes on with the filter alone when that launch fails, and so do the session's runs after it, said once", async () => {
    const r = rig((launch, args) =>
      kindOf(args) === "language"
        ? { outputs: [null], code: 3, stderr: "error: failed to initialize whisper context" }
        : patched(SPOKEN, DECODED)(launch, args),
    );
    const t = await runWhisper(r.ctx, freshSrc());
    expect(r.launches.map(kindOf)).toEqual(["language", "filter", "decode"]);
    expect(languageOf(r.launches[2])).toBe("auto");
    expect(words(t)).toEqual(SHOW);
    expect(t.voice?.found).toBe(true);
    await runWhisper(r.ctx, freshSrc());
    expect(r.launches.slice(3).map(kindOf)).toEqual(["filter", "decode"]);
    expect(reportAppError.mock.calls.map((c) => String(c[0]))).toEqual([
      expect.stringMatching(/^speech_voice_filter_language_failed/),
    ]);
  });

  it("goes on with the filter alone when that launch goes past its time, and says so once", async () => {
    languageTimeout.ms = 30;
    const r = rig((launch, args, signal) =>
      kindOf(args) === "language"
        ? new Promise<Answer>((resolve) =>
            signal?.addEventListener("abort", () =>
              resolve({ outputs: [null], code: -1, stderr: "cancelled" }),
            ),
          )
        : patched(SPOKEN, DECODED)(launch, args),
    );
    const t = await runWhisper(r.ctx, freshSrc());
    expect(r.launches.map(kindOf)).toEqual(["language", "filter", "decode"]);
    expect(words(t)).toEqual(SHOW);
    expect(t.voice?.found).toBe(true);
    expect(reportAppError.mock.calls.map((c) => String(c[0]))).toEqual([
      expect.stringMatching(/^speech_voice_filter_language_timeout/),
    ]);
  });

  it("meets a crash of the graphics chip in that launch as the decode does: once more on the processor, which the decode keeps", async () => {
    const r = rig((launch, args) =>
      launch === 0
        ? {
            outputs: [null],
            code: -1073740791,
            stderr: "whisper_backend_init_gpu: using Vulkan0 backend",
          }
        : patched(SPOKEN, DECODED)(launch, args),
    );
    const t = await runWhisper(r.ctx, freshSrc());
    expect(r.launches.map(kindOf)).toEqual(["language", "language", "decode"]);
    expect(r.launches.map((a) => a.includes("-ng"))).toEqual([false, true, true]);
    expect(languageOf(r.launches[2])).toBe("en");
    expect(words(t)).toEqual(SHOW);
    expect(
      reportAppError.mock.calls
        .map((c) => String(c[0]))
        .filter((s) => s.startsWith("speech_voice_filter")),
    ).toEqual([]);
  });
});

describe("an unsure or unattributable language heard in the voice never decides the decode (review round 1 of art-daddy/artdaddy#301)", () => {
  const fixture = (name: string) =>
    JSON.parse(
      readFileSync(
        path.join(process.cwd(), "src", "tools", "__fixtures__", "whisper", "vad", "mask", name),
        "utf8",
      ),
    );
  const argOf = (a: readonly string[], flag: string) => a[a.indexOf(flag) + 1];
  const filesOf = (a: readonly string[]) => a.flatMap((arg, i) => (arg === "-f" ? [a[i + 1]] : []));
  const kindOf = (a: readonly string[]) =>
    a.includes("-dl") ? "language" : a.includes("--vad-spans-only") ? "filter" : "decode";
  /** What whisper-cli v1.9.2 prints of a file it detected `lang` in at `p`, naming the file as `file`. */
  const printedOf = (file: string, lang: string, p: number) =>
    `main: processing '${file}' (1034240 samples, 64.6 sec), 4 threads, 1 processors, lang = auto\r\n` +
    `whisper_full_with_state: auto-detected language: ${lang} (p = ${p.toFixed(6)})\r\n`;
  const atTwoSeconds = (language: string, word: string) => ({
    result: { language },
    transcription: [
      {
        offsets: { from: 2000, to: 2700 },
        text: ` ${word}`,
        tokens: [{ text: ` ${word}`, offsets: { from: 2000, to: 2700 }, p: 0.9 }],
      },
    ],
  });
  /** Two files of one name, voice.wav, in two folders of a work folder whose path has non-Latin letters, an apostrophe and
   *  a space, as the reviewer's replay made them. */
  const twoVoiceWavs = (r: ReturnType<typeof rig>) => {
    const folders = new Map<string, number>();
    r.ctx.store.prepareWork = async (relative) => {
      const prefix =
        "C:/Users/\u092e\u093e\u092f\u093e D'Costa/AppData/Local/com.artdaddy.app/work";
      if (!relative.endsWith(".wav")) return `${prefix}/${relative}`;
      if (!folders.has(relative)) folders.set(relative, folders.size);
      return `${prefix}/folder${folders.get(relative)}/voice.wav`;
    };
  };

  it("a weak guess (jw at p = 0.21) leaves the language to the decode, whose words are kept", async () => {
    const { speech } = fixture("spans-speech.json");
    const ordinary = fixture("plain-speech.json");
    const src = freshSrc();
    const r = rig((_, a) => {
      const wav = argOf(a, "-f");
      if (a.includes("-dl"))
        return {
          outputs: [{ speech, result: { language: "jw" }, transcription: [] }],
          stderr: printedOf(wav, "jw", 0.21),
        };
      if (a.includes("--vad-spans-only")) return { outputs: [{ speech }] };
      return argOf(a, "-l") === "auto"
        ? { outputs: [ordinary], stderr: printedOf(wav, "en", 0.996725) }
        : { outputs: [atTwoSeconds("jw", "warna")] };
    });
    const result = await runWhisper(r.ctx, src);
    const cachedWrong = await peekTranscript(r.ctx, src, undefined, "jw");
    expect({
      language: result.language,
      vegetable: words(result).includes("vegetable"),
      namedWrong: cachedWrong ? words(cachedWrong) : null,
    }).toEqual({ language: "en", vegetable: true, namedWrong: null });
    expect(r.launches.map(kindOf)).toEqual(["language", "decode"]);
    expect(argOf(r.launches[1], "-l")).toBe("auto");
    expect(lastSpeechLanguage()).toBe("en");
  });

  const wholeOfWindow = "the whole file the window was cut from";
  it.each(["another file", "a file of the same name in another folder", wholeOfWindow] as const)(
    "a sure guess printed for %s, by a launch over one file, leaves the language to the decode (review rounds 2 and 3)",
    async (printedFor) => {
      const { speech } = fixture("spans-speech.json");
      const ordinary = fixture("plain-speech.json");
      /** The extracts the run holds, as it names them: for a window, the whole file's and then the window's own. */
      const held: string[] = [];
      const r = rig((_, a) => {
        const wav = argOf(a, "-f");
        if (a.includes("-dl")) {
          const other =
            printedFor === "another file"
              ? String.raw`C:\w\a.wav`
              : printedFor === wholeOfWindow
                ? held[0]
                : wav.replace(/[^/\\]+(?=[/\\][^/\\]+$)/, "elsewhere");
          expect(other).not.toBe(wav);
          expect(held).toEqual(printedFor === wholeOfWindow ? [other, wav] : [wav]);
          return {
            outputs: [{ speech, result: { language: "hi" }, transcription: [] }],
            stderr: printedOf(other, "hi", 0.95),
          };
        }
        if (a.includes("--vad-spans-only")) return { outputs: [{ speech }] };
        return argOf(a, "-l") === "auto"
          ? { outputs: [ordinary], stderr: printedOf(wav, "en", 0.996725) }
          : { outputs: [atTwoSeconds("hi", "namaste")] };
      });
      const prepare = r.ctx.store.prepareWork;
      r.ctx.store.prepareWork = async (relative) => {
        const prepared = await prepare(relative);
        if (relative.endsWith(".wav")) held.push(prepared);
        return prepared;
      };
      const span = printedFor === wholeOfWindow ? { start: 5, end: 65 } : null;
      const result = await runWhisper(r.ctx, freshSrc(), undefined, undefined, span);
      expect(r.launches.map(kindOf)).toEqual(["language", "decode"]);
      expect(argOf(r.launches[1], "-l")).toBe("auto");
      expect({ language: result.language, vegetable: words(result).includes("vegetable") }).toEqual(
        { language: "en", vegetable: true },
      );
      expect(lastSpeechLanguage()).toBe("en");
    },
  );

  it.each([
    ["slash-only", 0.31, 0.29],
    ["drive case", 0.31, 0.29],
    ["elided log", 0.31, 0.29],
    ["JSON/log disagreement", 0.31, 0.29],
    ["elided log", 0.95, 0.93],
    ["JSON/log disagreement", 0.95, 0.93],
    ["same name, other folder", 0.95, 0.93],
  ] as const)(
    "%s (p = %s, %s): the decode detects the language, and no language is remembered on that guess",
    async (variant, p0, p1) => {
      const { speech } = fixture("spans-speech.json");
      const srcs = [freshSrc(), freshSrc()];
      const r = rig((_, a) => {
        const wavs = filesOf(a);
        if (a.includes("--vad-spans-only")) return { outputs: wavs.map(() => ({ speech })) };
        if (!a.includes("-dl"))
          return {
            outputs: wavs.map(() => atTwoSeconds("hi", "namaste")),
            stderr:
              argOf(a, "-l") === "auto" ? wavs.map((w) => printedOf(w, "hi", 0.31)).join("") : "",
          };
        const paths = wavs.map((w) => w.replace(/\//g, "\\"));
        expect(paths.map((w) => w.split("\\").at(-1))).toEqual(["voice.wav", "voice.wav"]);
        expect(paths[0]).not.toBe(paths[1]);
        const first = variant === "drive case" ? paths[0].replace(/^C:/, "c:") : paths[0];
        return {
          outputs: wavs.map(() => ({ speech, result: { language: "hi" }, transcription: [] })),
          stderr:
            (variant === "elided log"
              ? "\n\u2026[90000 bytes elided]\u2026\n"
              : printedOf(first, variant === "JSON/log disagreement" ? "en" : "hi", p0)) +
            printedOf(variant === "same name, other folder" ? paths[0] : paths[1], "hi", p1),
        };
      });
      twoVoiceWavs(r);
      const outcomes = await ensureTranscripts({ ...r.ctx, background: true }, srcs);
      expect(outcomes.every((o) => o.ok)).toBe(true);
      expect(
        await Promise.all(srcs.map(async (src) => words((await peekTranscript(r.ctx, src))!))),
      ).toEqual([["namaste"], ["namaste"]]);
      expect(r.launches.map(kindOf)).toEqual(["language", "decode"]);
      expect(argOf(r.launches[1], "-l")).toBe("auto");
      expect(lastSpeechLanguage()).toBeNull();
    },
  );

  it("a sure guess heard in every file's voice still decides the decode, whatever case its drive letter is printed in", async () => {
    const { speech } = fixture("spans-speech.json");
    const srcs = [freshSrc(), freshSrc()];
    const r = rig((_, a) => {
      const wavs = filesOf(a);
      if (!a.includes("-dl"))
        return {
          outputs: wavs.map(() => atTwoSeconds("hi", "namaste")),
          stderr:
            argOf(a, "-l") === "auto" ? wavs.map((w) => printedOf(w, "hi", 0.31)).join("") : "",
        };
      const printedAs = wavs.map((w) => w.replace(/\//g, "\\").replace(/^C:/, "c:"));
      return {
        outputs: wavs.map(() => ({ speech, result: { language: "hi" }, transcription: [] })),
        stderr: printedOf(printedAs[0], "hi", 0.95) + printedOf(printedAs[1], "hi", 0.93),
      };
    });
    twoVoiceWavs(r);
    const outcomes = await ensureTranscripts({ ...r.ctx, background: true }, srcs);
    expect(outcomes.every((o) => o.ok)).toBe(true);
    expect(r.launches.map(kindOf)).toEqual(["language", "decode"]);
    expect(argOf(r.launches[1], "-l")).toBe("hi");
    // Each file decoded from its own start: no extract is cut where its voice starts.
    expect(filesOf(r.launches[1])).toEqual(filesOf(r.launches[0]));
    expect(
      await Promise.all(srcs.map(async (src) => words((await peekTranscript(r.ctx, src))!))),
    ).toEqual([["namaste"], ["namaste"]]);
    expect(lastSpeechLanguage()).toBe("hi");
  });
});
