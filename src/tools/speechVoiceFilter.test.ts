// The voice filter's one authority (speechVoiceFilter.ts; art-daddy/backlog#318 and #278): the arguments that turn
// whisper.cpp's voice detector on, the rules every launch keeps, the pinned model file, the strict reading of the
// patched engine's `speech` block, and the arithmetic that turns the voice it heard into no-speech rows. Each rule is
// checked for any input (fast-check) against something outside the module: the engine's own way of reading its
// arguments, the model file the design pins, an independent measure of a union of spans, and a clip's frames mapped
// back onto its file.
import { readFileSync } from "node:fs";
import path from "node:path";

import fc from "fast-check";
import { describe, expect, it } from "vitest";

import { readPace, recordSpeechRun, type SpeechBackend } from "./speechPace";
import type { Clip } from "../timeline/model";
import {
  complementSpans,
  decodeFrom,
  decodeLanguageOf,
  DETECT_LANGUAGE_FLAG,
  isPinnedVoiceModel,
  MOVED_WORD_S,
  msToSeconds,
  namesPinnedVoiceModel,
  NO_SPEECH_MIN_S,
  noSpeechFrames,
  noSpeechStretches,
  normalizeSpans,
  paceSeconds,
  prepassTimeoutMs,
  readSpeechRecord,
  shiftSpans,
  type Span,
  SPANS_ONLY_FLAG,
  spansFirst,
  spansOnlyArgs,
  spanTotal,
  type SpeechRecord,
  VOICE_FILTER_FLAG,
  VOICE_FILTER_MODE,
  VOICE_FILTER_MODEL,
  VOICE_FILTER_RESOURCE,
  VOICE_FILTER_SETTINGS,
  voiceFilterArgs,
  voiceFilterArgvProblem,
  voiceFilterCacheKey,
  type VoiceFilterSettings,
  voiceHeardOf,
  voiceLanguageArgs,
  voiceLanguageTimeoutMs,
  voiceWithin,
  wordsInVoice,
  wordTimesInVoice,
} from "./speechVoiceFilter";

/** The file the design pins: Silero v6.2.0 converted for whisper.cpp (ggml-org/whisper-vad), as measured on the lab's
 *  copy (speech-gate-vad\models, 1 Dec 2026). */
const PINNED = {
  file: "ggml-silero-v6.2.0.bin",
  bytes: 885_098,
  sha256: "2aa269b785eeb53a82983a20501ddf7c1d9c48e33ab63a41391ac6c9f7fb6987",
} as const;
const PINNED_PATH = "C:\\Program Files\\ArtDaddy\\resources\\speech\\ggml-silero-v6.2.0.bin";
/** The filter's own arguments for the pinned file. Made inside each test, never while the tests are collected: a throw
 *  there fails the file without failing a test, which the mutation run reads as a change no test noticed. */
const pinnedFilter = (): string[] => voiceFilterArgs(PINNED_PATH);
/** The rest of a transcription's launch: none of it is the filter's. */
const ENGINE_ARGS = [
  "-m",
  "C:\\models\\ggml-small.bin",
  "-f",
  "C:\\cache\\clip.wav",
  "-l",
  "auto",
  "-mc",
  "0",
  "-oj",
  "-of",
  "C:\\cache\\clip",
];

// ---------------------------------------------------------------------------------------------------------------------
// The engine's own reading of the filter's arguments.

type EngineField =
  "model" | "threshold" | "minSpeechMs" | "minSilenceMs" | "maxSpeechS" | "padMs" | "overlapS";
type EngineRead = { vad: boolean; inputs: string[] } & Partial<
  Record<EngineField, string | number>
>;

/** std::stoi: the whole number the text starts with; text with no digits first aborts the engine. */
const stoi = (s: string): number => {
  const n = parseInt(s, 10);
  if (Number.isNaN(n)) throw new Error(`std::stoi("${s}") throws`);
  return n;
};
/** std::stof: the number the text starts with. */
const stof = (s: string): number => {
  const n = parseFloat(s);
  if (Number.isNaN(n)) throw new Error(`std::stof("${s}") throws`);
  return n;
};
const asText = (s: string): string => s;

/** How whisper.cpp v1.9.2 reads the filter's options (examples/cli/cli.cpp, `whisper_params_parse`): `--vad` is a
 *  switch, and each of these takes the NEXT argument whatever it looks like (`ARGV_NEXT`), read with std::stof or
 *  std::stoi. Checked on the shipped engine (`whisper-cli ... -h` prints what it read, 1 Dec 2026): `-vspd 160.9` reads
 *  160, `-vsd 1e3` reads 1, `-vmsd 1e1` reads 10, `--vad-model -p` takes `-p` as the file, `-l -vt -p 4` reads the
 *  language "-vt" and 4 processors, and an option with nothing after it is "error: argument -vt requires value". */
const ENGINE_OPTIONS: Record<string, { field: EngineField; read: (s: string) => string | number }> =
  {
    "-vm": { field: "model", read: asText },
    "--vad-model": { field: "model", read: asText },
    "-vt": { field: "threshold", read: stof },
    "--vad-threshold": { field: "threshold", read: stof },
    "-vspd": { field: "minSpeechMs", read: stoi },
    "--vad-min-speech-duration-ms": { field: "minSpeechMs", read: stoi },
    "-vsd": { field: "minSilenceMs", read: stoi },
    "--vad-min-silence-duration-ms": { field: "minSilenceMs", read: stoi },
    "-vmsd": { field: "maxSpeechS", read: stof },
    "--vad-max-speech-duration-s": { field: "maxSpeechS", read: stof },
    "-vp": { field: "padMs", read: stoi },
    "--vad-speech-pad-ms": { field: "padMs", read: stoi },
    "-vo": { field: "overlapS", read: stof },
    "--vad-samples-overlap": { field: "overlapS", read: stof },
  };
const VALUE_OPTIONS = Object.keys(ENGINE_OPTIONS);
const MODEL_OPTIONS = ["-vm", "--vad-model"];
/** Every option whisper-cli v1.9.2 reads a value after, the filter's and the others (examples/cli/cli.cpp,
 *  `whisper_params_parse`: each read with `ARGV_NEXT`), copied from the engine's source as this test's own oracle. */
const ENGINE_VALUE_OPTIONS_V192 = [
  ...["-t", "--threads", "-p", "--processors", "-ot", "--offset-t", "-on", "--offset-n"],
  ...["-d", "--duration", "-mc", "--max-context", "-ml", "--max-len", "-bo", "--best-of"],
  ...["-bs", "--beam-size", "-ac", "--audio-ctx", "-wt", "--word-thold", "-et", "--entropy-thold"],
  ...["-lpt", "--logprob-thold", "-nth", "--no-speech-thold", "-tp", "--temperature", "-tpi"],
  ...["--temperature-inc", "-fp", "--font-path", "-of", "--output-file", "-l", "--language"],
  ...["--prompt", "-m", "--model", "-f", "--file", "-oved", "--ov-e-device", "-dtw", "--dtw"],
  ...["-dev", "--device", "--suppress-regex", "--grammar", "--grammar-rule", "--grammar-penalty"],
  ...VALUE_OPTIONS,
];

/** The filter's arguments as the engine reads them: an argument without a dash is an input file, and an option it
 *  does not know stops it ("error: unknown argument"; these arguments are the filter's alone). */
function readLikeTheEngine(argv: readonly string[]): EngineRead {
  const read: EngineRead = { vad: false, inputs: [] };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "-" || !arg.startsWith("-")) read.inputs.push(arg);
    else if (arg === "--vad") read.vad = true;
    else {
      const option = ENGINE_OPTIONS[arg];
      if (!option) throw new Error(`error: unknown argument: ${arg}`);
      if (i + 1 >= argv.length) throw new Error(`error: argument ${arg} requires value`);
      read[option.field] = option.read(argv[++i]);
    }
  }
  return read;
}

/** A launch the guard refuses: the launch guard throws its message, so it is one a person can read, never empty. */
function expectProblem(problem: string | null, why?: string): void {
  expect(typeof problem, why).toBe("string");
  expect(String(problem).trim(), why).not.toBe("");
}

/** `option` named on its own in a message (not as a piece of another option's name). */
const named = (option: string): RegExp =>
  new RegExp(`(^|[\\s,])${option.replace(/[-]/g, "\\-")}([\\s,.]|$)`);

/** Which option takes `argv[k]` as its value, read as the engine reads its arguments (every option of
 *  {@link ENGINE_VALUE_OPTIONS_V192} takes the next argument); null when `argv[k]` is read as an option of its own. */
function valueOwner(argv: readonly string[], k: number): string | null {
  for (let i = 0; i < argv.length; i++) {
    if (!ENGINE_VALUE_OPTIONS_V192.includes(argv[i])) continue;
    if (i + 1 === k) return argv[i];
    i++;
  }
  return null;
}

/** Whether, read as the engine reads them, the arguments end with an option that takes a value and has none: the engine
 *  stops with "error: argument ... requires value". */
function lacksAValue(argv: readonly string[]): boolean {
  for (let i = 0; i < argv.length; i++) {
    if (!ENGINE_VALUE_OPTIONS_V192.includes(argv[i])) continue;
    if (i + 1 >= argv.length) return true;
    i++;
  }
  return false;
}

// ---------------------------------------------------------------------------------------------------------------------
// Spans, measured without the module.

const isSpan = (s: unknown): s is [number, number] =>
  Array.isArray(s) &&
  s.length === 2 &&
  typeof s[0] === "number" &&
  typeof s[1] === "number" &&
  Number.isFinite(s[0]) &&
  Number.isFinite(s[1]) &&
  s[1] > s[0];

const inside = (spans: ReadonlyArray<readonly number[]>, t: number): boolean =>
  spans.some(([a, b]) => a < t && t < b);

/** Points that decide whether two lists of spans cover the same: the middle of every gap between two of their ends,
 *  and a point beyond each side. Cover cannot change between two neighbouring ends, so this is exact, not a sample. */
function decidingPoints(...lists: ReadonlyArray<ReadonlyArray<readonly number[]>>): number[] {
  const ends: number[] = [];
  for (const list of lists) for (const span of list) ends.push(...span.filter(Number.isFinite));
  const sorted = [...new Set(ends)].sort((x, y) => x - y);
  if (!sorted.length) return [0];
  const out = [sorted[0] - 1, sorted[sorted.length - 1] + 1];
  for (let i = 0; i + 1 < sorted.length; i++) out.push((sorted[i] + sorted[i + 1]) / 2);
  return out;
}

/** `out` covers exactly what `spans` cover, point for point. */
function expectSameCover(
  out: ReadonlyArray<readonly number[]>,
  spans: ReadonlyArray<readonly number[]>,
): void {
  for (const t of decidingPoints(out, spans))
    expect(inside(out, t), `at ${t}: ${JSON.stringify(out)} vs ${JSON.stringify(spans)}`).toBe(
      inside(spans, t),
    );
}

/** Spans as the module promises them: finite, each lasting more than nothing, in order, with a gap between each two. */
function expectInOrderApart(spans: ReadonlyArray<readonly number[]>): void {
  for (const [a, b] of spans) {
    expect(typeof a === "number" && Number.isFinite(a), `start ${a}`).toBe(true);
    expect(typeof b === "number" && Number.isFinite(b), `end ${b}`).toBe(true);
    expect(b).toBeGreaterThan(a);
  }
  for (let i = 1; i < spans.length; i++) expect(spans[i][0]).toBeGreaterThan(spans[i - 1][1]);
}

/** How long `spans` last together, overlaps once: every gap between two of their ends that some span covers. */
function unionLength(spans: ReadonlyArray<readonly number[]>): number {
  const ends = [...new Set(spans.flat())].sort((x, y) => x - y);
  let total = 0;
  for (let i = 0; i + 1 < ends.length; i++)
    if (inside(spans, (ends[i] + ends[i + 1]) / 2)) total += ends[i + 1] - ends[i];
  return total;
}

const lengthOf = (spans: ReadonlyArray<readonly number[]>): number =>
  spans.reduce((n, [a, b]) => n + (b - a), 0);

/** The next number after `x` (x >= 0): a minimum just over a stretch's length. */
function nextUp(x: number): number {
  const bits = new BigInt64Array(new Float64Array([x]).buffer);
  bits[0] += 1n;
  return new Float64Array(bits.buffer)[0];
}

// ---------------------------------------------------------------------------------------------------------------------
// Inputs.

const settingsArb: fc.Arbitrary<VoiceFilterSettings> = fc.record({
  threshold: fc.double({ min: 0, max: 1, noNaN: true }),
  minSpeechMs: fc.integer({ min: 0, max: 60_000 }),
  minSilenceMs: fc.integer({ min: 0, max: 60_000 }),
  padMs: fc.integer({ min: 0, max: 10_000 }),
  maxSpeechS: fc.option(fc.double({ min: 0.001, max: 86_400, noNaN: true }), { nil: null }),
  overlapS: fc.double({ min: 0, max: 1, noNaN: true }),
});

const pathArb = fc
  .string({ minLength: 1, maxLength: 60, unit: "binary" })
  .filter((p) => p.trim() !== "");
const sepArb = fc.constantFrom("/", "\\");
const anyCase = (s: string): fc.Arbitrary<string> =>
  fc
    .array(fc.boolean(), { minLength: s.length, maxLength: s.length })
    .map((up) => [...s].map((c, i) => (up[i] ? c.toUpperCase() : c.toLowerCase())).join(""));
/** A path whose file name is the pinned one: bare, or in any folder, by either separator, in any letter case. */
const pinnedPathArb = fc.oneof(
  anyCase(PINNED.file),
  fc
    .tuple(fc.string({ maxLength: 40, unit: "binary" }), sepArb, anyCase(PINNED.file))
    .map(([dir, sep, name]) => `${dir}${sep}${name}`),
);
/** Names close to the pinned one, and anything at all. */
const nearPathArb = fc.oneof(
  fc
    .tuple(fc.string({ minLength: 1, maxLength: 4 }), anyCase(PINNED.file))
    .map(([pre, name]) => pre + name),
  fc
    .tuple(anyCase(PINNED.file), fc.string({ minLength: 1, maxLength: 4 }))
    .map(([name, post]) => name + post),
  fc.tuple(anyCase(PINNED.file), sepArb).map(([name, sep]) => name + sep),
  fc.constantFrom("ggml-silero-v5.1.2.bin", "silero-v6.2.0.bin", "ggml-silero-v6.2.0"),
  pathArb,
);
const anyPathArb = fc.oneof(
  pinnedPathArb,
  nearPathArb,
  fc.tuple(fc.string({ maxLength: 30 }), sepArb, nearPathArb).map(([d, s, n]) => `${d}${s}${n}`),
);
/** The file name a path ends with, by either separator (the split, not the module's own search). */
const fileNameOf = (path: string): string => path.split(/[\\/]/).pop() ?? "";

describe("the model file the app bundles", () => {
  it("is the design's file, and the installer's copy of it sits in a folder of its own, which the sidecar fetch does not prune", () => {
    expect({ ...VOICE_FILTER_MODEL }).toEqual(PINNED);
    expect(namesPinnedVoiceModel(VOICE_FILTER_RESOURCE)).toBe(true);
    expect(VOICE_FILTER_RESOURCE.startsWith("resources/")).toBe(true);
    // scripts/fetch-sidecars.mjs deletes anything in resources/whisper/ that did not come from the engine's zip.
    expect(VOICE_FILTER_RESOURCE.startsWith("resources/whisper/")).toBe(false);
  });

  it("is known by its size and SHA-256 together, the hash in any letter case", () => {
    fc.assert(
      fc.property(anyCase(PINNED.sha256), (sha256) => {
        expect(isPinnedVoiceModel({ size: PINNED.bytes, sha256 })).toBe(true);
      }),
    );
    // What probe_media_file measured may carry more; only the two are read.
    const measured = { size: PINNED.bytes, sha256: PINNED.sha256, path: "C:\\x\\model.bin" };
    expect(isPinnedVoiceModel(measured)).toBe(true);
  });

  it("is never a copy of another size or another hash, even when the other of the two matches", () => {
    fc.assert(
      fc.property(
        fc.oneof(fc.integer(), fc.constantFrom(PINNED.bytes - 1, PINNED.bytes + 1, 0)),
        anyCase(PINNED.sha256),
        (size, sha256) => {
          fc.pre(size !== PINNED.bytes);
          expect(isPinnedVoiceModel({ size, sha256 })).toBe(false);
        },
      ),
    );
    fc.assert(
      fc.property(fc.stringMatching(/^[0-9a-f]{64}$/), (sha256) => {
        fc.pre(sha256 !== PINNED.sha256);
        expect(isPinnedVoiceModel({ size: PINNED.bytes, sha256 })).toBe(false);
      }),
    );
    // One character off, the hash with what sha256sum prints after it, and nothing.
    const oneOff = `${PINNED.sha256.slice(0, -1)}8`;
    for (const sha256 of [oneOff, `${PINNED.sha256}  ${PINNED.file}`, `${PINNED.sha256}\n`, ""])
      expect(isPinnedVoiceModel({ size: PINNED.bytes, sha256 }), sha256).toBe(false);
  });

  it("is never a probe that is not one: nothing, a size given as text, or a hash that is not text", () => {
    for (const probe of [null, undefined, {}, { size: PINNED.bytes }, { sha256: PINNED.sha256 }])
      expect(isPinnedVoiceModel(probe), JSON.stringify(probe)).toBe(false);
    for (const size of [String(PINNED.bytes), BigInt(PINNED.bytes), [PINNED.bytes], null])
      expect(isPinnedVoiceModel({ size, sha256: PINNED.sha256 }), String(size)).toBe(false);
    for (const sha256 of [42, null, [PINNED.sha256], { toLowerCase: () => PINNED.sha256 }])
      expect(isPinnedVoiceModel({ size: PINNED.bytes, sha256 }), String(sha256)).toBe(false);
  });

  it("is named by its whole file name, in any folder, by either separator, in any letter case", () => {
    fc.assert(
      fc.property(pinnedPathArb, (path) => {
        expect(namesPinnedVoiceModel(path)).toBe(true);
      }),
    );
    fc.assert(
      fc.property(anyPathArb, (path) => {
        expect(namesPinnedVoiceModel(path), path).toBe(
          fileNameOf(path).toLowerCase() === PINNED.file,
        );
      }),
    );
    for (const path of [
      "xggml-silero-v6.2.0.bin",
      "C:\\models\\xggml-silero-v6.2.0.bin",
      "C:\\models\\ggml-silero-v6.2.0.bin\\",
      "C:/models/ggml-silero-v6.2.0.bin/model.bin",
      "C:\\models\\ggml-silero-v6.2.0.bin.part",
      "C:\\models\\ ggml-silero-v6.2.0.bin",
      "C:\\models\\ggml-silero-v5.1.2.bin",
      "",
    ])
      expect(namesPinnedVoiceModel(path), path).toBe(false);
    expect(namesPinnedVoiceModel("C:\\models/GGML-Silero-V6.2.0.BIN")).toBe(true);
    expect(namesPinnedVoiceModel("/opt/models\\ggml-silero-v6.2.0.bin")).toBe(true);
  });

  it("is never named by something that is not text", () => {
    for (const path of [
      null,
      undefined,
      42,
      {},
      [PINNED.file],
      new String(PINNED.file),
      { toLowerCase: () => PINNED.file },
    ])
      expect(namesPinnedVoiceModel(path), String(path)).toBe(false);
  });
});

describe("the engine arguments that run the filter", () => {
  it("give the engine every setting as it reads them: the filter on, that model file, and each value exactly", () => {
    fc.assert(
      fc.property(pathArb, settingsArb, (path, settings) => {
        const read = readLikeTheEngine(voiceFilterArgs(path, settings));
        expect(read).toEqual({
          vad: true,
          inputs: [],
          model: path,
          threshold: settings.threshold,
          minSpeechMs: settings.minSpeechMs,
          minSilenceMs: settings.minSilenceMs,
          padMs: settings.padMs,
          overlapS: settings.overlapS,
          ...(settings.maxSpeechS === null ? {} : { maxSpeechS: settings.maxSpeechS }),
        });
        // No limit on a stretch of voice is the engine's own: the option is left out, never sent empty.
        expect("maxSpeechS" in read).toBe(settings.maxSpeechS !== null);
      }),
      { numRuns: 300 },
    );
  });

  it("run the design's settings: threshold 0.5, no limit on a stretch of voice, the engine's own overlap, and the shortest pause and padding at one of the values the lab sweep tries", () => {
    const read = readLikeTheEngine(voiceFilterArgs(PINNED_PATH));
    expect(read.vad).toBe(true);
    expect(read.model).toBe(PINNED_PATH);
    expect(read.threshold).toBe(0.5);
    // Splitting inside speech puts a silence inside a sentence (whisper.cpp #3278).
    expect(read).not.toHaveProperty("maxSpeechS");
    expect(read.overlapS).toBe(0.1);
    // The design, section 4: shortest pause 300, 500 or 1,000 ms; padding 100, 250 or 400 ms. The shortest speech left
    // the design's 160 or 250 in review (QA's finding 5): the captured records decide it (the case "keeps a quick
    // one-word answer ... (captured)" below).
    expect([300, 500, 1000]).toContain(read.minSilenceMs);
    expect([100, 250, 400]).toContain(read.padMs);
    expect(voiceFilterArgs(PINNED_PATH)).toEqual(
      voiceFilterArgs(PINNED_PATH, VOICE_FILTER_SETTINGS),
    );
  });

  it("are never made without a model file: a path that is not text with something in it is refused", () => {
    for (const path of [
      "",
      " ",
      "\t\n ",
      undefined,
      null,
      42,
      ["C:\\m.bin"],
      new String(PINNED_PATH),
    ])
      expect(() => voiceFilterArgs(path as string), JSON.stringify(path)).toThrow(/model file/);
  });

  it("keep the launch rules for every model path whose file name is the pinned one, and only for those", () => {
    fc.assert(
      fc.property(pinnedPathArb, settingsArb, (path, settings) => {
        expect(voiceFilterArgvProblem(voiceFilterArgs(path, settings))).toBeNull();
        expect(voiceFilterArgvProblem(voiceFilterArgs(path))).toBeNull();
        expect(
          voiceFilterArgvProblem([...ENGINE_ARGS, ...voiceFilterArgs(path, settings)]),
        ).toBeNull();
      }),
      { numRuns: 300 },
    );
    fc.assert(
      fc.property(anyPathArb, (path) => {
        fc.pre(path.trim() !== "");
        const problem = voiceFilterArgvProblem(voiceFilterArgs(path));
        if (fileNameOf(path).toLowerCase() === PINNED.file) expect(problem).toBeNull();
        else expectProblem(problem, path);
      }),
      { numRuns: 300 },
    );
  });
});

describe("the rules every launch keeps", () => {
  it("let through a launch without the filter, and one with it", () => {
    const filter = pinnedFilter();
    expect(voiceFilterArgvProblem([])).toBeNull();
    expect(voiceFilterArgvProblem(ENGINE_ARGS)).toBeNull();
    expect(voiceFilterArgvProblem([...filter, ...ENGINE_ARGS])).toBeNull();
    expect(voiceFilterArgvProblem([...ENGINE_ARGS, ...filter])).toBeNull();
    expect(
      voiceFilterArgvProblem(["--vad", "--vad-model", PINNED_PATH, ...ENGINE_ARGS]),
    ).toBeNull();
    // The alignment's word times alone, without the filter, may go.
    for (const dtw of ["-dtw", "--dtw"])
      expect(voiceFilterArgvProblem([...ENGINE_ARGS, dtw, "small", "-nfa"])).toBeNull();
    // Any launch with none of the filter's options and no -p, each option that takes a value given one.
    const filterOrRefused = new Set(["--vad", ...VALUE_OPTIONS, "-p", "--processors"]);
    const token = fc.oneof(
      fc.constantFrom(...ENGINE_ARGS, "-dtw", "--dtw", "small", "-t", "8", "-ng", "-nfa", "-"),
      fc.string({ maxLength: 12 }),
    );
    fc.assert(
      fc.property(fc.array(token, { maxLength: 14 }), (argv) => {
        fc.pre(argv.every((a) => !filterOrRefused.has(a)) && !lacksAValue(argv));
        expect(voiceFilterArgvProblem(argv), argv.join(" ")).toBeNull();
      }),
    );
  });

  it("never send -p or --processors, with the filter or without it, wherever it stands: with it the engine keeps the previous file's results when it hears no voice", () => {
    const filter = pinnedFilter();
    for (const option of ["-p", "--processors"])
      for (const argv of [
        [option, "4", ...ENGINE_ARGS],
        [...ENGINE_ARGS, option, "4"],
        [...filter, option, "2"],
        [option, "2", ...filter, ...ENGINE_ARGS],
        [...ENGINE_ARGS, ...filter, option],
      ]) {
        const problem = voiceFilterArgvProblem(argv);
        expectProblem(problem, argv.join(" "));
        expect(problem).toMatch(named(option));
      }
  });

  it("with --vad, need exactly one model file: none is refused, and so are two, even both the pinned one", () => {
    const filter = pinnedFilter();
    expectProblem(voiceFilterArgvProblem(["--vad", ...ENGINE_ARGS]));
    expectProblem(
      voiceFilterArgvProblem(filter.filter((a, i) => a !== "-vm" && filter[i - 1] !== "-vm")),
    );
    for (const [first, second] of [
      ["-vm", "-vm"],
      ["-vm", "--vad-model"],
      ["--vad-model", "-vm"],
      ["--vad-model", "--vad-model"],
    ])
      expectProblem(
        voiceFilterArgvProblem(["--vad", first, PINNED_PATH, second, PINNED_PATH, ...ENGINE_ARGS]),
        `${first} and ${second}`,
      );
  });

  it("with --vad, refuse a model file whose name is not the pinned one, even one that only ends with it or a folder of that name", () => {
    for (const path of [
      "C:\\models\\ggml-silero-v5.1.2.bin",
      "C:\\models\\xggml-silero-v6.2.0.bin",
      "C:\\models\\ggml-silero-v6.2.0.bin\\",
      "C:\\models\\ggml-silero-v6.2.0.bin\\ggml-silero.bin",
      "",
    ])
      expectProblem(voiceFilterArgvProblem(["--vad", "-vm", path, ...ENGINE_ARGS]), path);
  });

  it("never send the filter with the alignment's own word times (-dtw), in either order: those stay on the shortened clock", () => {
    const filter = pinnedFilter();
    for (const dtw of ["-dtw", "--dtw"])
      for (const argv of [
        [...filter, dtw, "small"],
        [dtw, "small", ...filter],
        [dtw, "small", ...ENGINE_ARGS, ...filter],
        [...ENGINE_ARGS, dtw, "small", "-nfa", "--vad", "-vm", PINNED_PATH],
      ]) {
        const problem = voiceFilterArgvProblem(argv);
        expectProblem(problem, argv.join(" "));
        expect(problem).toMatch(named(dtw));
      }
    // Both named, each one readable on its own.
    const both = voiceFilterArgvProblem([...filter, "-dtw", "small", "--dtw", "base"]);
    expect(both).toMatch(named("-dtw"));
    expect(both).toMatch(named("--dtw"));
  });

  it("never name a model file for the filter without --vad: a launch that thinks it filters and does not", () => {
    const filter = pinnedFilter();
    expectProblem(voiceFilterArgvProblem(["-vm", PINNED_PATH, ...ENGINE_ARGS]));
    expectProblem(voiceFilterArgvProblem([...ENGINE_ARGS, "--vad-model", PINNED_PATH]));
    expectProblem(voiceFilterArgvProblem(filter.filter((a) => a !== "--vad")));
    // The settings alone name no model: nothing there thinks it filters.
    expect(voiceFilterArgvProblem(["-vt", "0.5", "-vsd", "500", ...ENGINE_ARGS])).toBeNull();
  });

  it("refuse arguments that are not a list", () => {
    for (const notAList of [undefined, null, "-p", "--vad -vm x -p 4", 42, { length: 0 }])
      expectProblem(voiceFilterArgvProblem(notAList as unknown as string[]), String(notAList));
  });

  it("name no path in what they say: the message goes into error reports", () => {
    const user = "Ana Lopez";
    for (const argv of [
      ["--vad", "-vm", `C:\\Users\\${user}\\ggml-silero-v5.1.2.bin`],
      ["--vad", "-vm", PINNED_PATH, "-vm", `C:\\Users\\${user}\\ggml-silero-v6.2.0.bin`],
      ["-vm", `C:\\Users\\${user}\\ggml-silero-v6.2.0.bin`],
      ["--vad", "-vm", `/home/${user}/ggml-silero-v6.2.0.bin`, "-dtw", `/home/${user}/small`],
    ]) {
      const problem = voiceFilterArgvProblem(argv);
      expectProblem(problem);
      expect(problem).not.toContain(user);
    }
    const pool = fc.constantFrom(
      "--vad",
      ...VALUE_OPTIONS,
      "-p",
      "--processors",
      "-dtw",
      "--dtw",
      "-m",
      "-f",
      "0.5",
      `C:\\Users\\${user}\\ggml-silero-v6.2.0.bin`,
      `C:\\Users\\${user}\\voice.bin`,
      `/home/${user}/clip.wav`,
    );
    fc.assert(
      fc.property(fc.array(pool, { maxLength: 10 }), (argv) => {
        expect(String(voiceFilterArgvProblem(argv))).not.toContain(user);
      }),
    );
  });

  it("refuse -p or -dtw put anywhere into a launch that keeps them, unless it lands where an option takes it as its value", () => {
    fc.assert(
      fc.property(
        pinnedPathArb,
        settingsArb,
        fc.constantFrom("-p", "--processors", "-dtw", "--dtw"),
        fc.nat(),
        fc.boolean(),
        (path, settings, refused, at, engineFirst) => {
          const own = voiceFilterArgs(path, settings);
          const launch = engineFirst ? [...ENGINE_ARGS, ...own] : [...own, ...ENGINE_ARGS];
          expect(voiceFilterArgvProblem(launch)).toBeNull();
          const k = at % (launch.length + 1);
          const argv = [...launch.slice(0, k), refused, ...launch.slice(k)];
          const owner = valueOwner(argv, k);
          // As a setting's value it is no option (the engine would not run: std::stof("-p") throws); as the model's
          // value it is a model file that is not the pinned one.
          if (owner !== null && !MODEL_OPTIONS.includes(owner))
            expect(voiceFilterArgvProblem(argv), argv.join(" ")).toBeNull();
          else expectProblem(voiceFilterArgvProblem(argv), argv.join(" "));
        },
      ),
      { numRuns: 500 },
    );
  });

  // Found by the mutation helper on the first guard, which took a value only after the filter's own options: `-l -vt -p 4`
  // passed it, read as the threshold "-p", while the engine reads the language "-vt" and runs `-p 4` (checked on the
  // shipped v1.9.2 engine, 1 Dec 2026), the parallel run that keeps the previous file's results when it hears no voice;
  // and `-l --vad` made it think the filter was on while the engine runs without it. The guard now reads every option the
  // engine takes a value after.
  it("refuse -p after another option's value that is spelled like one of the filter's options, and never take a value for the filter", () => {
    expectProblem(voiceFilterArgvProblem(["-l", "-vt", "-p", "4", ...pinnedFilter()]));
    expectProblem(voiceFilterArgvProblem(["-l", "--vad", "-vm", PINNED_PATH]));
  });
});

describe("every option the engine reads a value after, not only the filter's (whisper.cpp v1.9.2)", () => {
  const plain = ENGINE_VALUE_OPTIONS_V192.filter(
    (o) => ![...MODEL_OPTIONS, ...VALUE_OPTIONS, "-p", "--processors", "-dtw", "--dtw"].includes(o),
  );
  it.each(plain)(
    "%s takes the next argument whatever it is spelled like, and is refused with nothing after it",
    (option) => {
      const filter = pinnedFilter();
      // Its value is no option: neither the refused -p nor a --vad that would turn the filter on.
      expect(voiceFilterArgvProblem([option, "-p", ...filter, ...ENGINE_ARGS])).toBeNull();
      expect(
        voiceFilterArgvProblem([...ENGINE_ARGS, option, "--processors", ...filter]),
      ).toBeNull();
      expectProblem(voiceFilterArgvProblem([option, "--vad", "-vm", PINNED_PATH]));
      expect(voiceFilterArgvProblem([option, "-vm"])).toBeNull();
      const problem = voiceFilterArgvProblem([...filter, option]);
      expectProblem(problem);
      expect(problem).toMatch(named(option));
    },
  );
});

describe("each option the engine reads a value after (whisper.cpp v1.9.2)", () => {
  it.each(VALUE_OPTIONS)(
    "%s is refused with nothing after it, and takes the next argument as its value whatever it looks like",
    (option) => {
      const filter = pinnedFilter();
      for (const argv of [[...filter, option], [option], [...ENGINE_ARGS, option]]) {
        const problem = voiceFilterArgvProblem(argv);
        expectProblem(problem, argv.join(" "));
        expect(problem).toMatch(named(option));
      }
      if (MODEL_OPTIONS.includes(option)) {
        // The model's value is the file: `-p` there is a file, not the pinned one.
        expectProblem(voiceFilterArgvProblem(["--vad", option, "-p"]));
        expect(voiceFilterArgvProblem(["--vad", option, PINNED_PATH])).toBeNull();
      } else {
        for (const value of ["-p", "--processors", "-dtw", "--dtw", "-vm", "--vad-model"])
          expect(voiceFilterArgvProblem([...filter, option, value]), value).toBeNull();
        // `--vad` as its value does not turn the filter on, so a model named after it is named without the filter.
        expect(voiceFilterArgvProblem([option, "--vad"])).toBeNull();
        expectProblem(voiceFilterArgvProblem([option, "--vad", "-vm", PINNED_PATH]));
      }
    },
  );
});

/** The JSON the patched engine writes (the design, "The JSON after the patch"), as text: a file with voice, and one in
 *  which the filter heard none. */
const WITH_VOICE = `{
  "result": { "language": "en" },
  "speech": { "filter": "ggml-silero-v6.2.0.bin", "found": true, "spans": [[3020, 9840], [12100, 30550]] },
  "transcription": [
    { "offsets": { "from": 3020, "to": 9840 }, "text": " Welcome back to the show.",
      "tokens": [ { "text": " Welcome", "offsets": { "from": 3040, "to": 3300 }, "id": 3683, "p": 0.98, "t_dtw": -1 } ] }
  ]
}`;
const NO_VOICE = `{
  "result": { "language": null },
  "speech": { "filter": "ggml-silero-v6.2.0.bin", "found": false, "spans": [] },
  "transcription": []
}`;
/** The engine's JSON with its `speech` block replaced. */
const withSpeech = (speech: unknown): unknown => ({ ...JSON.parse(WITH_VOICE), speech });
const GOOD: Span = [100, 200];

describe("the speech block of the engine's JSON", () => {
  it("is read as the patch writes it: where the filter heard voice, in ms, or that it heard none", () => {
    expect(readSpeechRecord(JSON.parse(WITH_VOICE))).toEqual({
      found: true,
      spans: [
        [3020, 9840],
        [12100, 30550],
      ],
    });
    expect(readSpeechRecord(JSON.parse(NO_VOICE))).toEqual({ found: false, spans: [] });
  });

  it("is none in the JSON of a run without the filter, or of an engine without the patch", () => {
    const without = JSON.parse(WITH_VOICE) as Record<string, unknown>;
    delete without.speech;
    expect(readSpeechRecord(without)).toBeNull();
    expect(readSpeechRecord({ ...without, speech: undefined })).toBeNull();
  });

  it("is read strictly, whatever it is handed: only an object holding an object is one", () => {
    for (const [what, json] of [
      ["null", null],
      ["undefined", undefined],
      ["text", "speech"],
      ["a number", 42],
      ["true", true],
      ["a list", [{ found: false, spans: [] }]],
      [
        "a function carrying a block",
        Object.assign(() => 0, { speech: { found: false, spans: [] } }),
      ],
      ["a block that is null", withSpeech(null)],
      ["a block that is text", withSpeech("found")],
      ["a block that is a number", withSpeech(1)],
      ["a block that is true", withSpeech(true)],
      ["a block that is a list", withSpeech([true, [GOOD]])],
      [
        "a list carrying found and spans",
        withSpeech(Object.assign([], { found: true, spans: [GOOD] })),
      ],
      [
        "a function carrying found and spans",
        withSpeech(Object.assign(() => 0, { found: true, spans: [GOOD] })),
      ],
    ] as Array<[string, unknown]>)
      expect(readSpeechRecord(json), what).toBeNull();
  });

  it("is none when found is not true or false, or the spans are not a list", () => {
    for (const [what, block] of [
      ["no found", { spans: [GOOD] }],
      ["found as text", { found: "true", spans: [GOOD] }],
      ["found as a number", { found: 1, spans: [GOOD] }],
      ["found null", { found: null, spans: [] }],
      ["no spans", { found: false }],
      ["spans null", { found: false, spans: null }],
      ["spans an object", { found: false, spans: {} }],
      ["spans a number", { found: true, spans: 5 }],
      ["spans as text", { found: true, spans: "[[100,200]]" }],
    ] as Array<[string, unknown]>)
      expect(readSpeechRecord(withSpeech(block)), what).toBeNull();
  });

  it("is none when one span is not a pair of finite numbers from 0 with its end not before its start, even beside a good one", () => {
    for (const [what, bad] of [
      ["one number", [3020]],
      ["three numbers", [3020, 9840, 12100]],
      ["an empty list", []],
      ["an object shaped like a pair", JSON.parse('{"0": 3020, "1": 9840, "length": 2}')],
      ["a number", 3020],
      ["null", null],
      ["two letters", "ab"],
      ["an infinite end", JSON.parse("[3020, 1e999]")],
      ["an infinite start", [-Infinity, 9840]],
      ["not a number", [NaN, 9840]],
      ["a start as text", ["3020", 9840]],
      ["a null end", [3020, null]],
      ["a negative start", [-1, 9840]],
      ["its end before its start", [9840, 3020]],
    ] as Array<[string, unknown]>) {
      expect(readSpeechRecord(withSpeech({ found: true, spans: [GOOD, bad] })), what).toBeNull();
      expect(readSpeechRecord(withSpeech({ found: true, spans: [bad, GOOD] })), what).toBeNull();
    }
  });

  it("is none when found says the opposite of the spans: voice and no span of it, or none and a span", () => {
    expect(readSpeechRecord(withSpeech({ found: true, spans: [] }))).toBeNull();
    expect(readSpeechRecord(withSpeech({ found: true, spans: [[500, 500]] }))).toBeNull();
    expect(readSpeechRecord(withSpeech({ found: false, spans: [GOOD] }))).toBeNull();
  });

  it("takes a span from the very start of the file, and an empty one as no voice", () => {
    expect(readSpeechRecord(withSpeech({ found: true, spans: [[0, 500]] }))).toEqual({
      found: true,
      spans: [[0, 500]],
    });
    expect(readSpeechRecord(withSpeech({ found: false, spans: [[500, 500]] }))).toEqual({
      found: false,
      spans: [],
    });
  });

  it("joins spans that overlap or touch, in order", () => {
    expect(
      readSpeechRecord(
        withSpeech({
          found: true,
          spans: [
            [5000, 6000],
            [1000, 2000],
            [0, 1000],
            [1500, 1800],
          ],
        }),
      ),
    ).toEqual({
      found: true,
      spans: [
        [0, 2000],
        [5000, 6000],
      ],
    });
  });

  it("for any spans the patch can write: in order, apart, covering exactly what they cover, and found exactly when one lasts", () => {
    const pair = fc
      .tuple(fc.integer({ min: 0, max: 60 }), fc.integer({ min: 0, max: 12 }))
      .map(([from, len]): [number, number] => [from * 100, (from + len) * 100]);
    fc.assert(
      fc.property(fc.array(pair, { maxLength: 12 }), (pairs) => {
        const found = pairs.some(([from, to]) => to > from);
        const record = readSpeechRecord(
          withSpeech({ filter: PINNED.file, found, spans: pairs.map((p) => [...p]) }),
        );
        expect(record).not.toBeNull();
        expect(record!.found).toBe(found);
        expectInOrderApart(record!.spans);
        expectSameCover(record!.spans, pairs);
        // The same spans with found saying the opposite are not a block the patch writes.
        expect(readSpeechRecord(withSpeech({ found: !found, spans: pairs }))).toBeNull();
      }),
      { numRuns: 300 },
    );
  });

  it("is carried into a transcript in seconds, with whether voice was found", () => {
    expect(voiceHeardOf(readSpeechRecord(JSON.parse(WITH_VOICE))!)).toEqual({
      found: true,
      spans: [
        [3.02, 9.84],
        [12.1, 30.55],
      ],
    });
    expect(voiceHeardOf(readSpeechRecord(JSON.parse(NO_VOICE))!)).toEqual({
      found: false,
      spans: [],
    });
  });
});

const intSpanArb = fc
  .tuple(fc.integer({ min: -20, max: 120 }), fc.integer({ min: 0, max: 30 }))
  .map(([a, len]): [number, number] => [a, a + len]);
/** Spans on a small grid, where ends meet: spans touch each other and the edges of a stretch on the same grid. */
const gridSpanArb = fc
  .tuple(fc.integer({ min: -2, max: 14 }), fc.integer({ min: 0, max: 5 }))
  .map(([a, len]): [number, number] => [a, a + len]);
const NON_FINITE = [NaN, Infinity, -Infinity];
/** What is no span: not a list, too short, not finite, not numbers, reversed or empty. */
const junkArb: fc.Arbitrary<unknown> = fc.oneof(
  fc.constantFrom(null, undefined, 7, "0,5", {}, [], [3]),
  fc.record({
    0: fc.integer({ min: 0, max: 50 }),
    1: fc.integer({ min: 51, max: 99 }),
    length: fc.constant(2),
  }),
  fc.tuple(fc.constantFrom(...NON_FINITE), fc.integer({ min: -20, max: 120 })),
  fc.tuple(fc.integer({ min: -20, max: 120 }), fc.constantFrom(...NON_FINITE)),
  fc.tuple(fc.constantFrom("3", null, true, undefined), fc.integer({ min: 4, max: 120 })),
  fc.tuple(fc.integer({ min: -20, max: 50 }), fc.constantFrom("60", null, true)),
  intSpanArb.map(([a, b]) => [b, a]),
  fc.integer({ min: -20, max: 120 }).map((a) => [a, a]),
);
const spansWithJunkArb = fc.oneof(
  fc.array(fc.oneof(intSpanArb, intSpanArb, junkArb), { maxLength: 16 }),
  fc.array(fc.oneof(gridSpanArb, gridSpanArb, junkArb), { maxLength: 12 }),
);
/** Whole numbers, tenths or thirds: ends that touch, overlap and do not add up exactly. */
const scaleArb = fc.constantFrom(1, 0.1, 1 / 3);
const scaled = (spans: ReadonlyArray<readonly [number, number]>, k: number): Span[] =>
  spans.map(([a, b]) => [a * k, b * k]);
const withinArb = fc.oneof(
  fc
    .tuple(fc.integer({ min: -10, max: 100 }), fc.integer({ min: 1, max: 100 }))
    .map(([lo, len]): Span => [lo, lo + len]),
  fc
    .tuple(fc.integer({ min: 0, max: 4 }), fc.integer({ min: 1, max: 10 }))
    .map(([lo, len]): Span => [lo, lo + len]),
);
/** Voice and a stretch to look inside, spread wide or on the small grid, in whole numbers, tenths or thirds. */
const voiceCaseArb = fc
  .tuple(
    fc.oneof(
      fc.tuple(fc.array(intSpanArb, { maxLength: 10 }), withinArb),
      fc.tuple(fc.array(gridSpanArb, { maxLength: 8 }), withinArb),
    ),
    scaleArb,
  )
  .map(([[raw, within], k]) => ({ spans: scaled(raw, k), within: scaled([within], k)[0], k }));
/** Stretches that are no stretch: reversed, empty, or not finite. */
const BAD_WITHIN: Span[] = [
  [5, 2],
  [3, 3],
  [NaN, 4],
  [0, NaN],
  [-Infinity, 4],
  [0, Infinity],
  [-Infinity, Infinity],
];

describe("spans", () => {
  it("are put in order with the ones that overlap or touch made one, whatever junk is among them, which is no span", () => {
    fc.assert(
      fc.property(spansWithJunkArb, (list) => {
        const before = list.map((s) => (Array.isArray(s) ? [...s] : s));
        const out = normalizeSpans(list);
        expectInOrderApart(out);
        expectSameCover(out, list.filter(isSpan));
        expect(list, "the spans handed in are left as they were").toEqual(before);
      }),
      { numRuns: 400 },
    );
    expect(
      normalizeSpans([
        [0, 5],
        [5, 10],
      ]),
    ).toEqual([[0, 10]]);
    // One inside another, two from the same start, out of order: one span from the first start to the last end.
    expect(
      normalizeSpans([
        [5, 6],
        [0, 10],
        [2, 5],
        [0, 3],
      ]),
    ).toEqual([[0, 10]]);
    // Everything that is no span is dropped, beside one that is.
    expect(
      normalizeSpans([
        [-Infinity, 5],
        [5, Infinity],
        [NaN, 1],
        ["3", 9],
        [null, 9],
        [2, "9"],
        [7, 7],
        [9, 8],
        { 0: 1, 1: 2, length: 2 },
        null,
        5,
        [1, 5, 999],
        [1],
        [4, 6],
      ]),
    ).toEqual([[4, 6]]);
    expect(
      normalizeSpans(
        new Set([
          [3, 4],
          [1, 2],
        ]),
      ),
    ).toEqual([
      [1, 2],
      [3, 4],
    ]);
  });

  it("with no voice inside a stretch are exactly what the voice leaves of it, in order, never over voice, and as long as the rest", () => {
    fc.assert(
      fc.property(voiceCaseArb, ({ spans, within: [lo, hi] }) => {
        const out = complementSpans(spans, [lo, hi]);
        expectInOrderApart(out);
        for (const [a, b] of out) {
          expect(a).toBeGreaterThanOrEqual(lo);
          expect(b).toBeLessThanOrEqual(hi);
        }
        const voice = spans.filter(isSpan);
        for (const t of decidingPoints(out, voice, [[lo, hi]]))
          expect(inside(out, t), `at ${t}`).toBe(lo < t && t < hi && !inside(voice, t));
        const voiced = voice
          .map(([a, b]): Span => [Math.max(a, lo), Math.min(b, hi)])
          .filter(([a, b]) => b > a);
        expect(Math.abs(lengthOf(out) + unionLength(voiced) - (hi - lo))).toBeLessThanOrEqual(
          1e-9 * (hi - lo),
        );
      }),
      { numRuns: 500 },
    );
    expect(complementSpans([[2, 3]], [0, 10])).toEqual([
      [0, 2],
      [3, 10],
    ]);
    // Voice from the first instant or to the last leaves no empty stretch beside it.
    expect(complementSpans([[0, 2]], [0, 10])).toEqual([[2, 10]]);
    expect(complementSpans([[8, 10]], [0, 10])).toEqual([[0, 8]]);
    expect(
      complementSpans(
        [
          [6, 8],
          [1, 4],
          [3, 6],
          [9.5, 10],
        ],
        [0, 10],
      ),
    ).toEqual([
      [0, 1],
      [8, 9.5],
    ]);
    expect(
      complementSpans(
        [
          [-5, 0],
          [10, 15],
        ],
        [0, 10],
      ),
    ).toEqual([[0, 10]]);
    expect(complementSpans([[-5, 20]], [0, 10])).toEqual([]);
  });

  it("with no voice are none inside a stretch that is no stretch: reversed, empty or not finite", () => {
    for (const within of BAD_WITHIN) {
      expect(complementSpans([], within), String(within)).toEqual([]);
      expect(complementSpans([[1, 2]], within), String(within)).toEqual([]);
    }
  });

  it("with no voice are reported from the minimum length on: one of exactly the minimum is kept, one just under it is not", () => {
    fc.assert(
      fc.property(voiceCaseArb, fc.integer({ min: 0, max: 40 }), ({ spans, within, k }, rawMin) => {
        const min = rawMin * k;
        const all = complementSpans(spans, within);
        const kept = noSpeechStretches(spans, within, min);
        for (const stretch of kept) {
          expect(all).toContainEqual(stretch);
          expect(stretch[1] - stretch[0]).toBeGreaterThanOrEqual(min);
        }
        for (const stretch of all) {
          const length = stretch[1] - stretch[0];
          if (length >= min) expect(kept).toContainEqual(stretch);
          expect(noSpeechStretches(spans, within, length)).toContainEqual(stretch);
          expect(noSpeechStretches(spans, within, nextUp(length))).not.toContainEqual(stretch);
        }
        expectInOrderApart(kept);
      }),
      { numRuns: 300 },
    );
    // Voice from 2 s to 9 s of a 10 s stretch leaves 2 s before it and 1 s after it.
    const voice: Span[] = [[2, 9]];
    expect(noSpeechStretches(voice, [0, 10], 1)).toEqual([
      [0, 2],
      [9, 10],
    ]);
    expect(noSpeechStretches(voice, [0, 10], nextUp(1))).toEqual([[0, 2]]);
    expect(noSpeechStretches(voice, [0, 10], 2)).toEqual([[0, 2]]);
    expect(noSpeechStretches(voice, [0, 10], nextUp(2))).toEqual([]);
  });

  it("hold voice inside a stretch only where one overlaps it by more than nothing: touching its edge is not", () => {
    fc.assert(
      fc.property(spansWithJunkArb, withinArb, (spans, [lo, hi]) => {
        const expected = spans
          .filter(isSpan)
          .some(([a, b]) => Math.min(b, hi) - Math.max(a, lo) > 0);
        expect(voiceWithin(spans as Span[], [lo, hi])).toBe(expected);
      }),
      { numRuns: 400 },
    );
    expect(voiceWithin([[0, 2]], [2, 5])).toBe(false);
    expect(voiceWithin([[5, 7]], [2, 5])).toBe(false);
    expect(voiceWithin([[1.9, 2.1]], [2, 5])).toBe(true);
    expect(voiceWithin([[4.9, 7]], [2, 5])).toBe(true);
    expect(
      voiceWithin(
        [
          [0, 1],
          [6, 7],
        ],
        [2, 5],
      ),
    ).toBe(false);
    expect(
      voiceWithin(
        [
          [0, 1],
          [3, 4],
          [6, 7],
        ],
        [2, 5],
      ),
    ).toBe(true);
    expect(voiceWithin([], [2, 5])).toBe(false);
  });

  it("hold no voice inside a stretch that is no stretch, even where voice covers everything", () => {
    for (const within of BAD_WITHIN)
      expect(voiceWithin([[-1e9, 1e9]], within), String(within)).toBe(false);
  });

  it("move with a window onto the file's clock and back: there by d and back by -d is where they were, each as long", () => {
    fc.assert(
      fc.property(spansWithJunkArb, fc.integer({ min: -100_000, max: 100_000 }), (spans, d) => {
        const own = spans as Span[];
        const there = shiftSpans(own, d);
        expect(shiftSpans(there, -d)).toEqual(normalizeSpans(own));
        expect(spanTotal(there)).toBe(spanTotal(own));
        expect(there.map(([a, b]) => b - a)).toEqual(normalizeSpans(own).map(([a, b]) => b - a));
      }),
      { numRuns: 300 },
    );
    // A window cut 60 s into its file: voice heard 0.5 s into the window is 60.5 s into the file.
    expect(shiftSpans([[0.5, 2]], 60)).toEqual([[60.5, 62]]);
    expect(shiftSpans([[60.5, 62]], -60)).toEqual([[0.5, 2]]);
  });

  it("stay where they are for a shift that is not a finite number", () => {
    for (const by of [NaN, Infinity, -Infinity, "60", undefined, null])
      expect(
        shiftSpans(
          [
            [1, 2],
            [0, 1.5],
          ],
          by as number,
        ),
        String(by),
      ).toEqual([[0, 2]]);
  });

  it("last as long together as their union, overlaps counted once", () => {
    fc.assert(
      fc.property(spansWithJunkArb, (spans) => {
        expect(spanTotal(spans as Span[])).toBe(unionLength(spans.filter(isSpan)));
      }),
      { numRuns: 300 },
    );
    expect(
      spanTotal([
        [0, 10],
        [5, 15],
        [20, 21],
      ]),
    ).toBe(16);
    expect(spanTotal([])).toBe(0);
  });

  it("in ms are the same spans in seconds, in order", () => {
    expect(
      msToSeconds([
        [30550, 12100],
        [12100, 30550],
        [3020, 9840],
      ]),
    ).toEqual([
      [3.02, 9.84],
      [12.1, 30.55],
    ]);
    fc.assert(
      fc.property(fc.array(intSpanArb, { maxLength: 10 }), (raw) => {
        const ms = scaled(raw, 250);
        const seconds = msToSeconds(ms);
        expectInOrderApart(seconds);
        expect(seconds.map(([a, b]) => [a * 1000, b * 1000])).toEqual(normalizeSpans(ms));
      }),
    );
  });
});

type PlacedClip = Required<Pick<Clip, "source_in" | "timeline_in" | "timeline_out" | "speed">>;
/** Where a timeline frame of `clip` is in its file, in SOURCE seconds: the clip's own mapping, read backwards. */
const sourceAt = (clip: PlacedClip, fps: number, frame: number): number =>
  (clip.source_in + (frame - clip.timeline_in) * clip.speed) / fps;

const clipArb: fc.Arbitrary<PlacedClip> = fc
  .record({
    source_in: fc.integer({ min: 0, max: 20_000 }),
    timeline_in: fc.integer({ min: 0, max: 50_000 }),
    frames: fc.integer({ min: 1, max: 20_000 }),
    speed: fc.oneof(
      fc.constantFrom(0.25, 0.5, 1, 1.5, 2, 4),
      fc.double({ min: 0.25, max: 4, noNaN: true }),
    ),
  })
  .map(({ frames, ...c }) => ({ ...c, timeline_out: c.timeline_in + frames }));

/** A clip, the stretch of its file asked about, and voice laid over that stretch in turns with stretches of none, so the
 *  stretches with no voice are known without the module. Fractions are in thousandths, so no cut falls on an end. */
const sceneArb = fc
  .record({
    clip: clipArb,
    fps: fc.constantFrom(24, 25, 30, 60),
    part: fc.tuple(fc.integer({ min: 0, max: 1000 }), fc.integer({ min: 0, max: 1000 })),
    padded: fc.boolean(),
    cuts: fc.uniqueArray(fc.integer({ min: 1, max: 999 }), { maxLength: 12 }),
    voiceFirst: fc.boolean(),
    overhang: fc.double({ min: 0, max: 5, noNaN: true }),
    minS: fc.option(
      fc.integer({ min: 1, max: 30 }).map((tenths) => tenths / 10),
      { nil: undefined },
    ),
  })
  .map(({ clip, fps, part, padded, cuts, voiceFirst, overhang, minS }) => {
    const plays: Span = [
      sourceAt(clip, fps, clip.timeline_in),
      sourceAt(clip, fps, clip.timeline_out),
    ];
    const [u, w] = [Math.min(...part) / 1000, Math.max(...part) / 1000];
    const played: Span = padded
      ? [Math.max(0, plays[0] - 1), plays[1] + 1]
      : w > u
        ? [plays[0] + u * (plays[1] - plays[0]), plays[0] + w * (plays[1] - plays[0])]
        : plays;
    const points = [
      ...new Set([
        played[0],
        ...cuts.map((f) => played[0] + (f / 1000) * (played[1] - played[0])),
        played[1],
      ]),
    ].sort((x, y) => x - y);
    const speech: Span[] = [];
    const quiet: Span[] = [];
    for (let i = 0; i + 1 < points.length; i++) {
      const voice = (i % 2 === 0) === voiceFirst;
      // Voice that reaches past the stretch asked about changes nothing inside it.
      const from = voice && i === 0 ? points[i] - overhang : points[i];
      const to = voice && i + 2 === points.length ? points[i + 1] + overhang : points[i + 1];
      (voice ? speech : quiet).push([from, to]);
    }
    return { clip, fps, plays, played, speech, quiet, minS };
  });

describe("a clip's stretches with no voice, in project frames", () => {
  it("are the stretches of what it plays mapped through its trim, speed and position (worked out by hand)", () => {
    // The clip starts 1 s into its file (source_in 30 frames at 30 fps) and plays it at speed 2, so one second of the
    // file is 15 frames of the timeline: source second t is frame 300 + (t - 1) x 15. Inside [1, 11] the voice at
    // [0, 2] and [6, 7] leaves [2, 6] and [7, 11]: frames 300 + 15 = 315 to 300 + 75 = 375, and 300 + 90 = 390 to
    // 300 + 150 = 450.
    const clip = { source_in: 30, timeline_in: 300, timeline_out: 600, speed: 2 };
    const speech: Span[] = [
      [0, 2],
      [6, 7],
    ];
    expect(noSpeechFrames(speech, [1, 11], clip, 30)).toEqual([
      [315, 375],
      [390, 450],
    ]);
    // The whole of what it plays is voice: nothing; and nothing at a frame rate that is no frame rate.
    expect(noSpeechFrames([[0, 21]], [1, 21], clip, 30)).toEqual([]);
    expect(noSpeechFrames([[1, 11]], [1, 11], clip, 30)).toEqual([]);
    for (const fps of [0, -30, NaN]) expect(noSpeechFrames(speech, [1, 11], clip, fps)).toEqual([]);
  });

  it("count from a second of no voice by default: 0.9 s is not reported, exactly 1 s is", () => {
    // Speed 1 at 25 fps from the file's start, placed at frame 100: source second t is frame 100 + 25t.
    const clip = { source_in: 0, timeline_in: 100, timeline_out: 300, speed: 1 };
    const speech: Span[] = [
      [0, 3],
      [3.9, 5],
      [6, 8],
    ];
    expect(noSpeechFrames(speech, [0, 8], clip, 25)).toEqual([[225, 250]]);
  });

  it("are clipped to what the clip plays when the stretch asked about reaches past it, and a stretch outside it is none", () => {
    // The clip plays [1, 11] s of its file (150 frames at speed 2 from source frame 30, 30 fps); asked about the padded
    // [0, 12]: the voice at [0.5, 1.5] and [4, 10] leaves [0, 0.5] (under a second), [1.5, 4] -> frames 307.5 (308) to
    // 345, and [10, 12], of which the clip plays [10, 11] -> frames 435 to 450.
    const clip = { source_in: 30, timeline_in: 300, timeline_out: 450, speed: 2 };
    const speech: Span[] = [
      [0.5, 1.5],
      [4, 10],
    ];
    expect(noSpeechFrames(speech, [0, 12], clip, 30)).toEqual([
      [308, 345],
      [435, 450],
    ]);
    // No voice only after the clip's last frame (touching it, or wholly after it), or only before its first: no row.
    expect(noSpeechFrames([[0, 11]], [0, 12], clip, 30)).toEqual([]);
    expect(noSpeechFrames([[0, 11.5]], [0, 13], clip, 30)).toEqual([]);
    expect(noSpeechFrames([[1, 12]], [0, 12], clip, 30)).toEqual([]);
  });

  it("for any clip: inside it, in order, never over voice but for a frame's rounding, each from a stretch of the minimum, and every long stretch it plays has its row", () => {
    fc.assert(
      fc.property(sceneArb, ({ clip, fps, plays, played, speech, quiet, minS }) => {
        const rows = noSpeechFrames(speech, played, clip, fps, minS);
        const min = minS ?? NO_SPEECH_MIN_S;
        // Half a frame of the timeline, in seconds of the file: what rounding to a frame can move an end.
        const half = (0.5 * clip.speed) / fps;
        const eps = 1e-9 * Math.max(1, played[1]);
        let end = -Infinity;
        for (const [f0, f1] of rows) {
          expect(Number.isInteger(f0) && Number.isInteger(f1), `${f0}, ${f1}`).toBe(true);
          expect(f0).toBeGreaterThanOrEqual(clip.timeline_in);
          expect(f1).toBeLessThanOrEqual(clip.timeline_out);
          expect(f1).toBeGreaterThan(f0);
          expect(f0).toBeGreaterThanOrEqual(end);
          end = f1;
          const [s0, s1] = [sourceAt(clip, fps, f0), sourceAt(clip, fps, f1)];
          for (const [a, b] of speech)
            expect(Math.min(s1, b) - Math.max(s0, a), "over voice").toBeLessThanOrEqual(half + eps);
          expect(
            quiet.some(
              ([q0, q1]) => q1 - q0 >= min && s0 >= q0 - half - eps && s1 <= q1 + half + eps,
            ),
            "from a stretch of the minimum",
          ).toBe(true);
        }
        for (const [q0, q1] of quiet) {
          const [d0, d1] = [Math.max(q0, plays[0]), Math.min(q1, plays[1])];
          if (q1 - q0 < min || d1 - d0 < (2 * clip.speed) / fps) continue;
          expect(
            rows.some(
              ([f0, f1]) =>
                sourceAt(clip, fps, f0) <= d0 + half + eps &&
                sourceAt(clip, fps, f1) >= d1 - half - eps,
            ),
            `no row for [${q0}, ${q1}]`,
          ).toBe(true);
        }
      }),
      { numRuns: 400 },
    );
  });
});

const plainKeyArb = fc
  .record({
    identity: fc.oneof(
      fc.tuple(fc.string({ maxLength: 12 }), fc.nat()).map(([id, size]) => `media:${id}:${size}`),
      fc
        .tuple(fc.string({ maxLength: 12 }), fc.nat(), fc.nat())
        .map(([id, size, at]) => `media:${id}:${size}:${at}`),
      fc
        .tuple(fc.string({ maxLength: 40, unit: "binary" }), fc.nat(), fc.nat())
        .map(([path, size, at]) => `file:${path}:${size}:${at}`),
      // A file whose name holds what a filtered key adds: a macOS or Linux name may hold "|".
      fc
        .tuple(
          fc.array(
            fc.constantFrom(
              "|vad1",
              voiceFilterCacheKey(""),
              "|vad",
              "|w0-",
              ":en",
              ":small",
              "1",
              "/",
            ),
            {
              maxLength: 6,
            },
          ),
          fc.nat(),
        )
        .map(([bits, at]) => `file:/home/a${bits.join("")}:${at}:${at}`),
    ),
    size: fc.constantFrom("small", "small_q8_0", "base", "large"),
    lang: fc.constantFrom("auto", "en", "es", "ja", "zh", "haw", "yue"),
    window: fc.option(fc.tuple(fc.nat(), fc.option(fc.nat(), { nil: null })), { nil: null }),
  })
  .map(
    ({ identity, size, lang, window }) =>
      `whisper:v2:${identity}:${size}:${lang}${window ? `|w${window[0]}-${window[1] ?? ""}` : ""}`,
  );
/** The shape of every key transcribe.ts keeps a transcript under today (`transcriptKeys`). */
const PLAIN_KEY =
  /^whisper:v2:.+:(?:small|small_q8_0|base|large):(?:auto|[a-z]{2,3})(?:\|w\d+-\d*)?$/s;

describe("the cache key of a transcript made with the filter", () => {
  it("is never a key a transcript made without it is kept under, so the switch turned off reads none of them", () => {
    fc.assert(
      fc.property(plainKeyArb, plainKeyArb, (key, other) => {
        expect(key).toMatch(PLAIN_KEY);
        const filtered = voiceFilterCacheKey(key);
        expect(filtered).not.toBe(key);
        expect(filtered).not.toBe(other);
        expect(filtered).not.toMatch(PLAIN_KEY);
      }),
      { numRuns: 300 },
    );
  });

  it("is a key of its own for each key", () => {
    fc.assert(
      fc.property(
        fc.oneof(plainKeyArb, fc.string()),
        fc.oneof(plainKeyArb, fc.string()),
        (a, b) => {
          fc.pre(a !== b);
          expect(voiceFilterCacheKey(a)).not.toBe(voiceFilterCacheKey(b));
          expect(voiceFilterCacheKey(a)).not.toBe(a);
        },
      ),
    );
  });
});

describe("how the app uses what the filter heard (the mode)", () => {
  /** A stretch [start, end] in seconds, on a hundredth-of-a-second grid, with end >= start. */
  const stretchArb = (maxLength: number) =>
    fc
      .tuple(fc.integer({ min: 0, max: 6000 }), fc.integer({ min: 0, max: maxLength }))
      .map(([a, d]): Span => [a / 100, (a + d) / 100]);
  /** Words, each with the sentence it is in (any stretch: the rule must not assume the word lies inside it). */
  const wordsArb = fc.array(fc.record({ word: stretchArb(300), sentence: stretchArb(1500) }), {
    maxLength: 30,
  });
  const voiceArb = fc
    .array(
      stretchArb(900).filter(([a, b]) => b > a),
      { maxLength: 6 },
    )
    .map((spans) => ({ found: spans.length > 0, spans: normalizeSpans(spans) }));

  it("is masking, in this build (the scrum master's decision of 2 Dec 2026): the cutter is reached by no switch", () => {
    expect(VOICE_FILTER_MODE).toBe("mask");
  });

  it("keeps every word when cutting, and none of a file with no voice in either mode", () => {
    fc.assert(
      fc.property(wordsArb, voiceArb, (words, voice) => {
        const cut = wordsInVoice(words, voice, "cut");
        expect(cut).toHaveLength(words.length);
        expect(cut.every((k) => k === voice.found)).toBe(true);
        if (!voice.found) expect(wordsInVoice(words, voice, "mask").some(Boolean)).toBe(false);
      }),
    );
  });

  it("keeps, when masking, exactly the words whose sentence overlaps the voice, whatever the word's own time", () => {
    fc.assert(
      fc.property(wordsArb, voiceArb, (words, voice) => {
        const mask = wordsInVoice(words, voice, "mask");
        words.forEach(({ sentence: [a, b] }, i) => {
          // Measured without the module: a point a hundredth of a second inside the sentence, or the sentence itself if it
          // has no length, inside some span of voice.
          const steps = Math.round((b - a) * 100);
          const overlaps =
            steps === 0
              ? voice.spans.some(([lo, hi]) => a >= lo && a <= hi)
              : Array.from({ length: steps }, (_, k) => a + (k + 0.5) / 100).some((t) =>
                  voice.spans.some(([lo, hi]) => t > lo && t < hi),
                );
          expect(mask[i], `[${a}, ${b}] in ${JSON.stringify(voice.spans)}`).toBe(overlaps);
        });
      }),
    );
    // The first word of a window, put at the window's start before the voice, is kept with its sentence; a sentence that
    // only touches the voice's edge is not in it.
    const voice = { found: true, spans: [[2, 2.6]] as Span[] };
    expect(
      wordsInVoice(
        [
          { word: [0, 0.4], sentence: [0, 2.5] },
          { word: [2.1, 2.4], sentence: [0, 2.5] },
          { word: [1, 2], sentence: [1, 2] },
          { word: [2.5, 2.5], sentence: [2.5, 2.5] },
          { word: [9, 9.5], sentence: [9, 9.5] },
          // At the voice's edges: a sentence with no length is in it at either edge; one that starts where it ends is not.
          { word: [2, 2], sentence: [2, 2] },
          { word: [2.6, 2.6], sentence: [2.6, 2.6] },
          { word: [2.6, 3], sentence: [2.6, 3] },
          // Past them, a sentence with no length is not in it.
          { word: [3, 3], sentence: [3, 3] },
        ],
        voice,
        "mask",
      ),
    ).toEqual([true, true, false, true, false, true, true, false, false]);
  });

  /** The stretch of `sentence` that has voice in it, measured without the module: from the first hundredth of a second
   *  inside it that is voice to the end of the last one (a sentence with no length: itself, when it is in the voice). */
  const voicedPart = ([a, b]: Span, spans: readonly Span[]): Span | null => {
    const steps = Math.round((b - a) * 100);
    if (steps === 0) return spans.some(([lo, hi]) => a >= lo && a <= hi) ? [a, a] : null;
    const inside = Array.from({ length: steps }, (_, k) => k).filter((k) =>
      spans.some(([lo, hi]) => a + (k + 0.5) / 100 > lo && a + (k + 0.5) / 100 < hi),
    );
    if (!inside.length) return null;
    // The voice that overlaps the sentence runs on to the end of its span, whose start or end may fall inside it.
    const first = spans.find(
      ([lo, hi]) => a + (inside[0] + 0.5) / 100 > lo && a + (inside[0] + 0.5) / 100 < hi,
    )!;
    const last = spans.find(
      ([lo, hi]) =>
        a + (inside[inside.length - 1] + 0.5) / 100 > lo &&
        a + (inside[inside.length - 1] + 0.5) / 100 < hi,
    )!;
    return [Math.max(a, first[0]), Math.min(b, last[1])];
  };

  it("leaves every word's time as the engine wrote it when cutting, and in a file with no voice", () => {
    fc.assert(
      fc.property(wordsArb, voiceArb, (words, voice) => {
        const engine = words.map(({ word }) => word);
        expect(wordTimesInVoice(words, voice, "cut")).toEqual(engine);
        if (!voice.found) expect(wordTimesInVoice(words, voice, "mask")).toEqual(engine);
      }),
    );
  });

  /** Sentences of several words each, in order: every word given its sentence's time, as a transcript gives them. */
  const sentencesArb = fc
    .array(fc.tuple(stretchArb(1500), fc.array(stretchArb(300), { minLength: 1, maxLength: 8 })), {
      maxLength: 6,
    })
    .map((sentences) =>
      sentences.flatMap(([sentence, spoken]) =>
        [...spoken].sort((x, y) => x[0] - y[0]).map((word) => ({ word, sentence })),
      ),
    );
  /** The runs of consecutive words given the same sentence time, as [first, end) places. */
  const runsOf = (words: readonly { sentence: Span }[]): Array<[number, number]> => {
    const runs: Array<[number, number]> = [];
    words.forEach(({ sentence }, i) => {
      const last = runs[runs.length - 1];
      const same =
        last &&
        words[i - 1].sentence[0] === sentence[0] &&
        words[i - 1].sentence[1] === sentence[1];
      if (same) last[1] = i + 1;
      else runs.push([i, i + 1]);
    });
    return runs;
  };

  it("puts, when masking, every word of a sentence that strays out of its voice inside it, in order, none sharing a time or without length", () => {
    fc.assert(
      fc.property(sentencesArb, voiceArb, (words, voice) => {
        const times = wordTimesInVoice(words, voice, "mask");
        expect(times).toHaveLength(words.length);
        for (const [first, end] of runsOf(words)) {
          const engine = words.slice(first, end).map(({ word }) => word);
          const got = times.slice(first, end);
          const part = voicedPart(words[first].sentence, voice.spans);
          const at = `${JSON.stringify(engine)} in ${JSON.stringify(words[first].sentence)}, voice ${JSON.stringify(voice.spans)}`;
          const inside = part && engine.every(([a, b]) => a >= part[0] && b <= part[1]);
          // Kept as the engine wrote it: no voice in the sentence, all of it already in the voice, or too little voice
          // to give every word its own time.
          if (!part || inside || part[1] - part[0] < engine.length * MOVED_WORD_S) {
            expect(got, at).toEqual(engine);
            continue;
          }
          got.forEach(([start, stop], k) => {
            expect(start, at).toBeGreaterThanOrEqual(part[0] - 1e-9);
            expect(stop, at).toBeLessThanOrEqual(part[1] + 1e-9);
            expect(stop - start, at).toBeGreaterThanOrEqual(MOVED_WORD_S - 1e-9);
            if (k > 0)
              expect(start - got[k - 1][0], at).toBeGreaterThanOrEqual(MOVED_WORD_S - 1e-9);
          });
        }
      }),
    );
  });

  it("gives, when masking, the words today's decode stamps before the voice their own times after it starts (vad-lab's S1)", () => {
    // "Good morning and" stamped from 0 s while the voice starts at 1.48 s: put on one time, two of them were lost from a
    // track of one-word captions.
    const sentence: Span = [0, 10];
    const voice = { found: true, spans: [[1.48, 63.26]] as Span[] };
    const words = (
      [
        [0, 0.44],
        [0.44, 1.22],
        [1.22, 1.55],
        [1.55, 2.1],
        [2.1, 2.3],
      ] as Span[]
    ).map((word) => ({ word, sentence }));
    const times = wordTimesInVoice(words, voice, "mask");
    expect(times[0][0]).toBe(1.48);
    for (let k = 1; k < times.length; k++)
      expect(times[k][0] - times[k - 1][0]).toBeGreaterThanOrEqual(MOVED_WORD_S - 1e-9);
    // The word after them keeps its own end, the one after that its time.
    expect(times[3][1]).toBe(2.1);
    expect(times[4]).toEqual([2.1, 2.3]);
  });

  it("moves, when masking, only the sentences that stray out of their voice, and only when each word can have its step", () => {
    const voice = { found: true, spans: [[1, 2] as Span, [5, 6.5] as Span] };
    const words: { word: Span; sentence: Span }[] = [
      // Inside its voice, words shorter than a step and on the voice's very edges: kept as the engine wrote them.
      { word: [1, 1.05], sentence: [1, 2] },
      { word: [1.5, 1.52], sentence: [1, 2] },
      { word: [1.97, 2], sentence: [1, 2] },
      // Five words stamped before the voice, with exactly five steps of voice (5 s to 5.5 s): one step each.
      ...[0, 0.1, 0.2, 0.3, 0.4].map((s) => ({
        word: [4 + s, 4.05 + s] as Span,
        sentence: [4, 5.5] as Span,
      })),
      // Another sentence ending where that one ends, starting elsewhere, already inside: not moved with it.
      { word: [5.3, 5.32], sentence: [5.25, 5.5] },
    ];
    const expected: Span[] = [
      [1, 1.05],
      [1.5, 1.52],
      [1.97, 2],
      [5, 5.1],
      [5.1, 5.2],
      [5.2, 5.3],
      [5.3, 5.4],
      [5.4, 5.5],
      [5.3, 5.32],
    ];
    const times = wordTimesInVoice(words, voice, "mask");
    expect(times).toHaveLength(expected.length);
    times.forEach(([a, b], k) => {
      expect(a, `word ${k}`).toBeCloseTo(expected[k][0], 9);
      expect(b, `word ${k}`).toBeCloseTo(expected[k][1], 9);
    });
  });

  it("moves, when masking, a sentence apart from the one before it that starts at the same time", () => {
    // whisper.cpp can stamp a sentence's first word at the time the sentence before it starts.
    const voice = { found: true, spans: [[4.8, 6] as Span] };
    const words: { word: Span; sentence: Span }[] = [
      { word: [5, 5.3], sentence: [5, 5.3] }, // "Yes." inside its voice: kept as written
      { word: [5, 5.6], sentence: [5, 6.4] }, // "We"
      { word: [5.6, 6.4], sentence: [5, 6.4] }, // "go." over the voice's end: put inside
    ];
    const expected: Span[] = [
      [5, 5.3],
      [5, 5.6],
      [5.6, 6],
    ];
    const times = wordTimesInVoice(words, voice, "mask");
    expect(times).toHaveLength(expected.length);
    times.forEach(([a, b], k) => {
      expect(a, `word ${k}`).toBeCloseTo(expected[k][0], 9);
      expect(b, `word ${k}`).toBeCloseTo(expected[k][1], 9);
    });
  });

  it("never puts, when masking, a word of a sentence before one that started earlier", () => {
    fc.assert(
      fc.property(
        stretchArb(1500),
        fc.array(stretchArb(300), { maxLength: 12 }),
        voiceArb,
        (sentence, spoken, voice) => {
          const words = [...spoken].sort((x, y) => x[0] - y[0]).map((word) => ({ word, sentence }));
          const starts = wordTimesInVoice(words, voice, "mask").map(([start]) => start);
          starts.slice(1).forEach((s, i) => expect(s).toBeGreaterThanOrEqual(starts[i]));
        },
      ),
    );
  });

  it("moves, when masking, the first word off a music intro and the last off the outro (vad-lab's X4 decode)", () => {
    // The engine's own decode of 20 s of music, 40 s of speech and 20 s of music, and the filter's spans for it.
    const voice = {
      found: true,
      spans: [
        [21.64, 59.39],
        [59.72, 61.31],
      ] as Span[],
    };
    const words: { word: Span; sentence: Span }[] = [
      { word: [0, 21.84], sentence: [0, 24.36] }, // "Good"
      { word: [21.84, 22.44], sentence: [0, 24.36] }, // "morning"
      { word: [58.53, 59.08], sentence: [55.32, 80] }, // "minutes"
      { word: [59.08, 80], sentence: [55.32, 80] }, // "."
    ];
    expect(wordTimesInVoice(words, voice, "mask")).toEqual([
      [21.64, 21.84],
      [21.84, 22.44],
      [58.53, 59.08],
      [59.08, 61.31],
    ]);
  });

  it("decodes from the start, except, when masking, a file whose voice starts late, from where its voice starts", () => {
    /** whisper.cpp guesses a run's language from the first 30 s of the audio it is handed. */
    const LANGUAGE_WINDOW_S = 30;
    fc.assert(
      fc.property(voiceArb, (voice) => {
        expect(decodeFrom(voice, "cut")).toBe(0);
        const from = decodeFrom(voice, "mask");
        if (!voice.found) {
          expect(from).toBe(0);
          return;
        }
        const first = Math.min(...voice.spans.map(([a]) => a));
        // Never after the voice starts, so no voice is left out of the decode.
        expect(from).toBeLessThanOrEqual(first);
        // While the 30 s the engine guesses the language from hold some voice, decoded from the start as today (moving the
        // start moves the engine's windows); when they hold none, from the voice.
        expect(from).toBe(first < LANGUAGE_WINDOW_S ? 0 : first);
      }),
    );
    // vad-lab's clips: X6 (32.8 s of music first) from its voice; X4 (voice from 21.64 s) and S1 (1.48 s) from the start.
    expect(decodeFrom({ found: true, spans: [[34.47, 72.19]] }, "mask")).toBe(34.47);
    // Voice from exactly 30 s: the first 30 s hold none of it. A record that says voice with no span decodes from the start.
    expect(decodeFrom({ found: true, spans: [[30, 40]] }, "mask")).toBe(30);
    expect(decodeFrom({ found: true, spans: [] }, "mask")).toBe(0);
    expect(
      decodeFrom(
        {
          found: true,
          spans: [
            [21.64, 59.39],
            [59.72, 61.31],
          ],
        },
        "mask",
      ),
    ).toBe(0);
    expect(decodeFrom({ found: true, spans: [[1.48, 63.26]] }, "mask")).toBe(0);
  });

  it("runs the filter alone first only when masking, in a launch the patched engine reads as the filter and nothing else", () => {
    expect(spansFirst("mask")).toBe(true);
    expect(spansFirst("cut")).toBe(false);
    const args = spansOnlyArgs(PINNED_PATH);
    // The flag our engine patch adds to whisper-cli's own argument reader (scripts/smoke-whisper.mjs): with it the
    // engine writes where it heard voice, loads no model and decodes nothing.
    const patch = readFileSync(
      path.join(__dirname, "..", "..", "scripts", "smoke-whisper.mjs"),
      "utf8",
    );
    expect(patch).toContain(`arg == "${args[0]}"`);
    // The very settings the filter cuts by, so its spans are the ones a cut would use; and a launch made of them keeps
    // the rules the launch guard applies.
    expect(args.slice(1)).toEqual(pinnedFilter());
    expect(voiceFilterArgvProblem([...ENGINE_ARGS, ...args])).toBeNull();
  });

  it("asks the language and the filter in one launch that whisper-cli reads as a detection of the language only, with the filter's own spans", () => {
    const args = voiceLanguageArgs(PINNED_PATH);
    // whisper.cpp v1.9.2's own reader (examples/cli/cli.cpp): the flag turns `detect_language` on, which makes the language
    // the engine's to detect and ends each file once it is detected, before any decoding.
    const cli = readFileSync(
      path.join(__dirname, "..", "..", "scripts", "fixtures", "whisper-v1.9.2", "cli.cpp.upstream"),
      "utf8",
    );
    expect(cli).toContain(`arg == "${DETECT_LANGUAGE_FLAG}"`);
    expect(cli).toMatch(/if \(params\.detect_language\) \{\s*params\.language = "auto";/);
    expect(args).toContain(DETECT_LANGUAGE_FLAG);
    // The JSON the language and the record are read from, and no language named.
    expect(args).toContain("-oj");
    expect(args[args.indexOf("-l") + 1]).toBe("auto");
    // The very filter the launch of the filter alone runs, so the spans read are the ones it would write.
    expect(args.slice(args.indexOf(VOICE_FILTER_FLAG))).toEqual(
      spansOnlyArgs(PINNED_PATH).slice(1),
    );
    expect(args).not.toContain(SPANS_ONLY_FLAG);
    expect(
      voiceFilterArgvProblem(["-m", "C:\\models\\ggml-small.bin", "-f", "C:\\a.wav", ...args]),
    ).toBeNull();
  });

  it("decodes a run in one language only when the voice of every file it heard voice in was heard in that language", () => {
    const silent: SpeechRecord = { found: false, spans: [] };
    const voiced: SpeechRecord = { found: true, spans: [[34_470, 72_190]] };
    const heardArb = fc.record({
      record: fc.constantFrom<SpeechRecord | null>(null, silent, voiced),
      language: fc.constantFrom<string | null>(null, "", "en", "hi", "es"),
    });
    fc.assert(
      fc.property(fc.array(heardArb, { maxLength: 8 }), (files) => {
        const decided = decodeLanguageOf(files);
        // A file with no record may hold voice in any language.
        const mayHaveVoice = files.filter((f) => f.record === null || f.record.found);
        if (decided !== null) {
          // Never a language some file with voice was not heard in, nor one guessed for a file with none.
          expect(mayHaveVoice.length).toBeGreaterThan(0);
          for (const f of mayHaveVoice) {
            expect(f.record).not.toBeNull();
            expect(f.language).toBe(decided);
          }
        } else if (
          mayHaveVoice.length > 0 &&
          mayHaveVoice.every((f) => f.record !== null && !!f.language)
        ) {
          // Left to the engine only when two of them were heard in different languages.
          expect(new Set(mayHaveVoice.map((f) => f.language)).size).toBeGreaterThan(1);
        }
        // A file the filter heard no voice in says nothing, whatever language it carries and wherever it is in the run.
        for (const language of [null, "ja"]) {
          expect(decodeLanguageOf([...files, { record: silent, language }])).toBe(decided);
          expect(decodeLanguageOf([{ record: silent, language }, ...files])).toBe(decided);
        }
      }),
    );
    // vad-lab's clips (speech-vad-set, the engine's own records of one launch, 23 Dec 2026): X6 (music, then English), M1
    // (music only) and X4 (an intro, then English) are decoded in English; with S6 (Hindi) beside them, left to the engine.
    const x6 = { record: voiced, language: "en" };
    const m1 = { record: silent, language: null };
    const x4 = { record: { found: true, spans: [[21_640, 61_310]] as Span[] }, language: "en" };
    const s6 = { record: { found: true, spans: [[1_480, 63_260]] as Span[] }, language: "hi" };
    expect(decodeLanguageOf([x6, m1, x4])).toBe("en");
    expect(decodeLanguageOf([x6, m1, x4, s6])).toBeNull();
    expect(decodeLanguageOf([m1])).toBeNull();
    expect(decodeLanguageOf([])).toBeNull();
    expect(decodeLanguageOf([x6, { record: null, language: "en" }])).toBeNull();
  });

  it("keeps a quick one-word answer and hears no voice in the #278 music, at the shortest speech the launch asks for (captured)", () => {
    // The patched engine's own records (__fixtures__/whisper/vad/short), each captured at the shortest speech its name
    // says: the #278 music as vad-lab made it (M1) and as speechMusic.smoke.e2e.ts makes it (48 kHz stereo AAC, read as
    // the app reads it), SAPI's fast "No." and "Hi." (about 0.22 s of voice each), the quick "No." and "Okay." (0.154 s
    // and 0.164 s) and QA's quick "Yes." (0.158 s, the clip of QA's finding 5).
    const record = (name: string) =>
      readSpeechRecord(
        JSON.parse(
          readFileSync(
            path.join(__dirname, "__fixtures__", "whisper", "vad", "short", `${name}.json`),
            "utf8",
          ),
        ),
      );
    const at = VOICE_FILTER_SETTINGS.minSpeechMs;
    expect(voiceFilterArgs(PINNED_PATH)).toEqual(expect.arrayContaining(["-vspd", String(at)]));
    expect(record(`spans-music-aac.vspd${at}`)?.found, "the smoke's #278 music").toBe(false);
    expect(record(`spans-music.vspd${at}`)?.found, "vad-lab's M1").toBe(false);
    for (const answer of ["no", "hi", "no-quick", "okay-quick", "yes-qa"]) {
      expect(record(`spans-${answer}.vspd${at}`)?.found, `"${answer}" at -vspd ${at}`).toBe(true);
    }
    // The design's 250 lost the answers and round 2's 160 lost the quick ones; 100, a 32 ms window lower, heard the
    // smoke's music as voice (a burst of four windows), and decoded it twice (#278).
    expect(record("spans-no.vspd250")?.found).toBe(false);
    expect(record("spans-hi.vspd250")?.found).toBe(false);
    expect(record("spans-yes-qa.vspd250")?.found).toBe(false);
    expect(record("spans-no-quick.vspd160")?.found).toBe(false);
    expect(record("spans-okay-quick.vspd160")?.found).toBe(false);
    expect(record("spans-music-aac.vspd100")?.found).toBe(true);
  });

  it("gives the filter's own launch a time far past what it takes, growing with the audio, and never a short one", () => {
    // Measured: on one thread the filter takes about 5 ms a second of audio, and 0.46 s a second at the worst seen (a
    // saturated PC, with the four threads whisper.cpp gave it).
    fc.assert(
      fc.property(
        fc.double({ min: 0, max: 36_000, noNaN: true }),
        fc.double({ min: 0, max: 36_000, noNaN: true }),
        (a, b) => {
          const [short, long] = a <= b ? [a, b] : [b, a];
          expect(prepassTimeoutMs(short)).toBeLessThanOrEqual(prepassTimeoutMs(long));
          expect(prepassTimeoutMs(long)).toBeGreaterThanOrEqual(1000 * Math.max(30, 0.46 * long));
        },
      ),
    );
    for (const unknown of [null, Number.NaN, -1, Number.POSITIVE_INFINITY]) {
      expect(prepassTimeoutMs(unknown)).toBeGreaterThanOrEqual(30_000);
      expect(Number.isFinite(prepassTimeoutMs(unknown))).toBe(true);
    }
  });
  it("gives the launch that also hears the language more time than the filter alone, for the model and every file, and more than ten times what it took", () => {
    fc.assert(
      fc.property(
        fc.double({ min: 0, max: 36_000, noNaN: true }),
        fc.double({ min: 0, max: 36_000, noNaN: true }),
        fc.integer({ min: 1, max: 64 }),
        fc.integer({ min: 1, max: 64 }),
        (a, b, f, g) => {
          const [short, long] = a <= b ? [a, b] : [b, a];
          const [few, many] = f <= g ? [f, g] : [g, f];
          // The filter's own time, a minute to open the model and a minute for each file.
          expect(voiceLanguageTimeoutMs(long, many)).toBeGreaterThanOrEqual(
            prepassTimeoutMs(long) + 60_000 + 60_000 * many,
          );
          expect(voiceLanguageTimeoutMs(short, few)).toBeLessThanOrEqual(
            voiceLanguageTimeoutMs(long, few),
          );
          expect(voiceLanguageTimeoutMs(short, few)).toBeLessThanOrEqual(
            voiceLanguageTimeoutMs(short, many),
          );
        },
      ),
    );
    for (const unknown of [null, Number.NaN, -1, Number.POSITIVE_INFINITY])
      for (const files of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, 1]) {
        const ms = voiceLanguageTimeoutMs(unknown, files);
        expect(Number.isFinite(ms), `${unknown} s, ${files} files`).toBe(true);
        expect(ms, `${unknown} s, ${files} files`).toBeGreaterThanOrEqual(
          prepassTimeoutMs(unknown) + 120_000,
        );
      }
    // Measured on the lab PC (23 Dec 2026, its processor capped and fully busy, the small model): one file of 64.6 s,
    // 16.2 s on the graphics chip; four files (247.8 s, three with voice), 38.5 s on the processor at 2 threads.
    expect(voiceLanguageTimeoutMs(64.6, 1)).toBeGreaterThan(10 * 16_200);
    expect(voiceLanguageTimeoutMs(247.8, 4)).toBeGreaterThan(10 * 38_500);
  });
  it("counts in the pace no second of a file with no voice, the voice it kept when cutting, all the audio when masking", () => {
    const none = { found: false, spans: [] };
    const some = { found: true, spans: [[3020, 9840] as const, [12100, 30550] as const] };
    for (const mode of ["cut", "mask"] as const)
      expect(paceSeconds({ audioS: 64.6, reducedS: null, record: none }, mode), mode).toBe(0);
    // Cutting: the engine's own count of what it decoded first, the spans it reported when that is not known.
    expect(paceSeconds({ audioS: 64.6, reducedS: 20, record: some }, "cut")).toBe(20);
    expect(paceSeconds({ audioS: 64.6, reducedS: null, record: some }, "cut")).toBeCloseTo(
      25.27,
      9,
    );
    // Masking: the whole audio, decoded as before the filter.
    expect(paceSeconds({ audioS: 64.6, reducedS: 20, record: some }, "mask")).toBe(64.6);
  });

  it("never lets a file with no voice teach this PC a speed, however long it was and however fast it ran", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 10, max: 7200 }),
        fc.integer({ min: 1, max: 600 }),
        fc.constantFrom<SpeechBackend>("gpu", "cpu"),
        fc.constantFrom("cut" as const, "mask" as const),
        (audio, wall, where, mode) => {
          const kept = new Map<string, string>();
          const store = {
            getItem: (k: string) => kept.get(k) ?? null,
            setItem: (k: string, v: string) => void kept.set(k, v),
          };
          const silent = { audioS: audio, reducedS: null, record: { found: false, spans: [] } };
          recordSpeechRun(paceSeconds(silent, mode), wall, where, store);
          expect(readPace(store)).toEqual([]);
        },
      ),
    );
  });
});
