// The voice filter through the REAL transcription path (runWhisper, ensureTranscripts, the launch point, the commit point,
// the app cache, the pace), with a fake engine that answers the way our patched engine does (the design of
// art-daddy/backlog#318, "The JSON after the patch"). What is checked is what the engine is asked to do and what ends up
// kept, in the cache, in the transcript and in the pace: never how transcribe.ts decides it.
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
// whole path through the two functions that carry it.
const mode = vi.hoisted(() => ({ value: "cut" as "cut" | "mask" }));
vi.mock("./speechVoiceFilter", async (orig) => {
  const real = await orig<typeof import("./speechVoiceFilter")>();
  return {
    ...real,
    wordsInVoice: (...a: Parameters<typeof real.wordsInVoice>) =>
      real.wordsInVoice(a[0], a[1], mode.value),
    paceSeconds: (...a: Parameters<typeof real.paceSeconds>) => real.paceSeconds(a[0], mode.value),
  };
});

import { __resetExportFlags, __setExportFlag } from "../api/exportFlags";
import type { ClientToolContext } from "./context";
import { lastSpeechLanguage, rememberSpeechLanguage } from "./speechDecoding";
import { readPace } from "./speechPace";
import {
  VOICE_FILTER_MODEL,
  VOICE_FILTER_RESOURCE,
  voiceFilterArgs,
  voiceFilterCacheKey,
} from "./speechVoiceFilter";
import {
  __resetVoiceFilter,
  ensureTranscripts,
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
 *  left (absent: it printed no such line). */
const stderrOf = (opts: { language?: string; p?: number; voiced?: number; seconds?: number }) =>
  [
    "whisper_backend_init_gpu: no GPU found",
    `main: processing 'C:\\w\\a.wav' (${Math.round((opts.seconds ?? 64.6) * 16000)} samples, ${(opts.seconds ?? 64.6).toFixed(1)} sec), 6 threads, 1 processors, 1 beams + best of 1, lang = auto, task = transcribe, timestamps = 1 ...`,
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

function rig(answer: (launch: number, args: string[]) => Answer, filterFile = "pinned") {
  const files = new Set<string>([MODEL]);
  const texts = new Map<string, string>();
  const kept = new Map<string, unknown>();
  const launches: string[][] = [];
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
    rename: async (from: string, to: string) => (files.delete(from), void files.add(to)),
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
  const runner = {
    run: async (program: string, args: string[]) => {
      if (program === "ffmpeg") {
        files.add(args[args.length - 1]);
        return { code: 0, stdout: "", stderr: "" };
      }
      const launch = launches.length;
      launches.push(args);
      const said = answer(launch, args);
      const outs = args.flatMap((a, i) => (a === "-of" ? [args[i + 1]] : []));
      outs.forEach((base, i) => {
        const json = said.outputs[i];
        if (json === null || json === undefined) return;
        files.add(`${base}.json`);
        texts.set(`${base}.json`, JSON.stringify(json));
      });
      return { code: said.code ?? 0, stdout: "", stderr: said.stderr ?? "" };
    },
  };
  const ctx = { store, runner } as unknown as ClientToolContext;
  return { ctx, launches, kept };
}

/** The answer of an engine with our patch, for every file a launch is handed: the filtered JSON with `--vad`, the plain
 *  one without. */
const patched =
  (filtered: unknown, unfiltered: unknown = plain("en", "hello"), stderr?: string) =>
  (_: number, args: string[]): Answer => ({
    outputs: args
      .filter((a) => a === "-of")
      .map(() => (args.includes("--vad") ? filtered : unfiltered)),
    ...(stderr === undefined ? {} : { stderr }),
  });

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
  mode.value = "cut";
});
afterEach(() => __resetExportFlags());

describe("the launch point: every launch carries the filter while it may run", () => {
  it("gives a run alone, a window and a run over several files the filter, at the end of their arguments", async () => {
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

  it("gives the processor's run after a crash of the graphics chip the filter too", async () => {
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

  it("refuses the unpatched engine's files in a run over several, and runs each again alone without the filter", async () => {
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

  it("keeps one record per file in a run over several, a file with no voice in the middle included", async () => {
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
  it("gives the words the times the patch mapped, and each sentence the bounds of its own words, not the engine's", async () => {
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
    const r = rig(patched(SPOKEN));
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
});

describe("the pace counts the audio the engine decoded", () => {
  it("measures a filtered run by the voice the filter kept, from the engine's own count", async () => {
    const r = rig(patched(SPOKEN, undefined, stderrOf({ language: "en", voiced: 320_000 })));
    await runWhisper(r.ctx, freshSrc());
    expect(readPace()).toEqual([[20, 12, "cpu"]]);
  });

  it("falls back on the spans the filter reported when the engine's count is not in its output", async () => {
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
    const r = rig(patched(OVER_MUSIC, undefined, stderrOf({ language: "en", voiced: 320_000 })));
    const t = await runWhisper(r.ctx, freshSrc());
    expect(words(t)).toEqual(["Welcome", "back.", "la", "la"]);
    expect(readPace()).toEqual([[20, 12, "cpu"]]);
  });

  it("masking, keeps only the words in the voice, numbered again, drops a sentence of none, and counts all the audio", async () => {
    mode.value = "mask";
    const r = rig(patched(OVER_MUSIC, undefined, stderrOf({ language: "en", voiced: 320_000 })));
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
