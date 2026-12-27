// Real speech heard in parts says what one run over it says (speechParts.ts, art-daddy/backlog#222): the shipped engine,
// the real speech model and voice filter, through the app's own transcription. Opt-in, never in the unit suite or CI,
// since it hears each recording three times:
//
//   $env:SPEECH_PARTS_WAVS = "<recording>;<recording>"; $env:ARTDADDY_SMOKE_NO_WARMUP = "1"
//   npx vitest run --config vitest.smoke.config.ts src/tools/speechParts.real.e2e.ts
//
// Give it recordings of ten minutes or more, in more than one language. A text file beside a recording (talk.txt beside
// talk.wav) is taken for what is said in it: then the words each reading gets wrong are counted too.
//
// The engine reads in windows of 30 s from where its audio starts, so two runs over the same speech that do not start at
// the same place already disagree on a few words. How many is measured here, by a run that starts seven seconds in: a
// recording heard in parts may differ from the whole run by no more than that, plus one word in a hundred.
import { spawnSync } from "node:child_process";
import { existsSync, promises as fsp, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/path", async () => {
  const p = await import("node:path");
  return { resolveResource: async (r: string) => p.resolve(process.cwd(), "src-tauri", r) };
});

import { __resetExportFlags, __setExportFlag } from "../api/exportFlags";
import { shippedSidecar } from "../test/sidecars";
import type { CommandRunner } from "./command";
import { SPEECH_PACE_KEY } from "./speechPace";
import { VOICE_FILTER_RESOURCE } from "./speechVoiceFilter";
import { ProjectStoreAccess } from "./store";
import { runWhisper, whisperModelPath, type ParsedTranscript } from "./transcribe";
import { nodeFs, nodeRunner } from "./__e2e";

const recordings = (process.env.SPEECH_PARTS_WAVS ?? "").split(";").filter(Boolean);
/** The app finds the speech model two folders above a project, so each project is a folder of its own in the temp folder. */
const projects: string[] = [];
const newProject = async (): Promise<string> => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "artdaddy-speech-parts-"));
  projects.push(dir);
  return dir;
};

type Window = { start?: number; end?: number; length?: number };
interface Reading {
  answers: ParsedTranscript[];
  /** The audio cut for the engine, in seconds of the file, and how often the engine was started. */
  cuts: Array<[number, number]>;
  starts: number;
  /** How long each answer took, in seconds. */
  took: number[];
}

const valueOf = (args: string[], flag: string): number | null =>
  args.includes(flag) ? Number(args[args.indexOf(flag) + 1]) : null;

/** What asking for `windows` of `file`, one after the other, gives on a PC that has never heard it. */
async function hear(file: string, windows: Window[], inParts: boolean): Promise<Reading> {
  const dir = await newProject();
  const reading: Reading = { answers: [], cuts: [], starts: 0, took: [] };
  const runner: CommandRunner = {
    run: (program, args, ...rest) => {
      if (program === "whisper-cli") reading.starts++;
      else if (args.includes("pcm_s16le"))
        reading.cuts.push([valueOf(args, "-ss") ?? 0, valueOf(args, "-to") ?? Infinity]);
      return nodeRunner.run(program, args, ...rest);
    },
  };
  const store = new ProjectStoreAccess(dir, {
    ...nodeFs,
    cacheDir: async () => path.join(dir, "cache"),
  });
  __setExportFlag("speech_in_parts", inParts);
  for (const window of windows) {
    const from = performance.now();
    reading.answers.push(await runWhisper({ store, runner }, file, "small", undefined, window));
    reading.took.push((performance.now() - from) / 1000);
  }
  return reading;
}

interface Word {
  text: string;
  at: number;
}
/** The words of a text without case and punctuation, in any script. */
const plain = (text: string): string[] =>
  text
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}']+/gu, " ")
    .split(" ")
    .filter(Boolean);
const wordsOf = (t: ParsedTranscript): Word[] =>
  t.words.flatMap((w) => plain(w.word).map((text) => ({ text, at: w.start_seconds })));
const between = (words: Word[], from: number, to: number): Word[] =>
  words.filter((w) => w.at >= from && w.at < to);
const spoken = (words: Word[], from: number, to: number): string =>
  between(words, from, to)
    .map((w) => w.text)
    .join(" ");

interface SideBySide {
  /** When each word is said that only one of the two readings has, or that they read differently. */
  differ: number[];
  /** The words both have: when the first reading puts them, and how much later the second does. */
  same: Array<[at: number, by: number]>;
}
/** Two readings side by side, with as few differences as they allow. */
function compare(a: Word[], b: Word[]): SideBySide {
  const row = b.length + 1;
  const cost = new Uint16Array((a.length + 1) * row);
  for (let j = 1; j < row; j++) cost[j] = j;
  for (let i = 1; i <= a.length; i++) {
    cost[i * row] = i;
    for (let j = 1; j < row; j++)
      cost[i * row + j] = Math.min(
        cost[(i - 1) * row + j] + 1,
        cost[i * row + j - 1] + 1,
        cost[(i - 1) * row + j - 1] + (a[i - 1].text === b[j - 1].text ? 0 : 1),
      );
  }
  const differ: number[] = [];
  const same: Array<[number, number]> = [];
  let i = a.length;
  let j = b.length;
  while (i > 0 || j > 0) {
    const here = cost[i * row + j];
    const equal = i > 0 && j > 0 && a[i - 1].text === b[j - 1].text;
    if (i > 0 && j > 0 && here === cost[(i - 1) * row + j - 1] + (equal ? 0 : 1)) {
      i--;
      j--;
      if (equal) same.push([a[i].at, b[j].at - a[i].at]);
      else differ.push(a[i].at);
    } else if (i > 0 && here === cost[(i - 1) * row + j] + 1) differ.push(a[--i].at);
    else differ.push(b[--j].at);
  }
  return { differ: differ.reverse(), same: same.reverse() };
}

const median = (values: number[]): number =>
  [...values].sort((x, y) => x - y)[Math.floor(values.length / 2)] ?? 0;
const inSeconds = (values: number[]): string => values.map((v) => `${v.toFixed(1)} s`).join(", ");

function lengthOf(file: string): number {
  const said = spawnSync(shippedSidecar("ffmpeg")!, ["-hide_banner", "-i", file], {
    encoding: "utf8",
  }).stderr;
  const [, h, m, s] = /Duration: (\d+):(\d+):([\d.]+)/.exec(said) ?? [];
  if (!s) throw new Error(`${file} has no length: ${said}`);
  return Number(h) * 3600 + Number(m) * 60 + Number(s);
}

/** What somebody asks for before the whole file is heard, in seconds. */
const FIRST: Window[] = [
  { start: 100, end: 160 },
  { start: 380, end: 460 },
];
/** How far from a place the file was cut a word is no longer "right at a seam", in seconds. */
const AT_A_SEAM = 2;

describe.skipIf(!recordings.length)("a real recording, heard in parts", () => {
  beforeAll(() => {
    for (const needed of [
      shippedSidecar("whisper-cli"),
      shippedSidecar("ffmpeg"),
      whisperModelPath(path.join(os.tmpdir(), "a-project"), "small"),
      path.resolve(process.cwd(), "src-tauri", VOICE_FILTER_RESOURCE),
      ...recordings,
    ])
      if (!needed || !existsSync(needed)) throw new Error(`not on this PC: ${needed}`);
    // A PC that heard 300 s in 154 s, 4 s of them to start, which hears long files in parts of 300 s. Nothing else is
    // remembered, so that no reading learns the language or the pace from the one before it.
    const kept: Record<string, string> = { [SPEECH_PACE_KEY]: '[[300,154,"gpu",4]]' };
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => kept[key] ?? null,
      setItem: () => {},
      removeItem: () => {},
    });
  });
  afterAll(async () => {
    vi.unstubAllGlobals();
    __resetExportFlags();
    for (const dir of projects) await fsp.rm(dir, { recursive: true, force: true });
  });

  it.each(recordings.map((file) => ({ name: path.basename(file), file })))(
    "$name says what one run over it says",
    async ({ file }) => {
      const length = lengthOf(file);
      expect(length, "a recording this short is heard in one run").toBeGreaterThan(460);

      const whole = await hear(file, [{ length }], false);
      const later = await hear(file, [{ start: 7, end: length }], false);
      const parts = await hear(file, [...FIRST, { length }], true);

      const inOneRun = wordsOf(whole.answers[0]);
      const fromLater = wordsOf(later.answers[0]);
      const inParts = wordsOf(parts.answers[FIRST.length]);
      // The first words of the run that starts later are cut off, so the two are compared from its tenth second on.
      const floor = compare(between(inOneRun, 10, length), between(fromLater, 10, length)).differ;
      const { differ, same } = compare(inOneRun, inParts);

      const seams = [...new Set(parts.cuts.flat())]
        .filter((at) => at > 0 && at < length - 1)
        .sort((a, b) => a - b);
      const around = (seam: number): number[] =>
        differ.filter((at) => Math.abs(at - seam) <= AT_A_SEAM);
      const away = differ.filter((at) => !seams.some((seam) => Math.abs(at - seam) <= AT_A_SEAM));
      const heard = parts.cuts.reduce((sum, [from, to]) => sum + Math.min(to, length) - from, 0);
      const text = file.replace(/\.\w+$/, ".txt");
      const truth = existsSync(text)
        ? plain(readFileSync(text, "utf8")).map((word) => ({ text: word, at: 0 }))
        : null;
      const wrong = truth && {
        of: truth.length,
        whole: compare(truth, inOneRun).differ.length,
        later: compare(truth, fromLater).differ.length,
        parts: compare(truth, inParts).differ.length,
      };
      const pieces = [0, ...seams].map((from, i) => {
        const moved = same.filter(([at]) => at >= from && at < (seams[i] ?? length));
        return { from, words: moved.length, by: median(moved.map(([, by]) => by)) };
      });

      console.log(
        [
          `${path.basename(file)}: ${length} s, ${whole.answers[0].language}`,
          `  words: ${inOneRun.length} in one run, ${fromLater.length} in one from 7 s on, ${inParts.length} in parts`,
          `  not as in the one run: ${floor.length} in the one from 7 s on, ${differ.length} in parts (${away.length} of them more than ${AT_A_SEAM} s from a seam)`,
          wrong
            ? `  not as in the text (${wrong.of} words): ${wrong.whole} in one run, ${wrong.later} from 7 s on, ${wrong.parts} in parts`
            : "  no text beside it",
          `  engine starts: ${whole.starts} for the one run, ${parts.starts} for the parts, which decoded ${heard.toFixed(1)} s`,
          `  took: ${inSeconds(whole.took)} for the one run; ${inSeconds(parts.took)} for each request in parts`,
          `  cut: ${parts.cuts.map(([a, b]) => `${a}-${Math.min(b, length)}`).join(", ")}`,
          ...pieces.map(
            (p) =>
              `  from ${p.from.toFixed(2)} s: ${p.words} words in both, in parts ${p.by.toFixed(2)} s later`,
          ),
          ...seams.flatMap((at) => [
            `  around ${at.toFixed(2)} s, in one run: ${spoken(inOneRun, at - 3, at + 3)}`,
            `  around ${at.toFixed(2)} s, in parts  : ${spoken(inParts, at - 3, at + 3)}`,
          ]),
        ].join("\n"),
      );

      const { language } = whole.answers[0];
      expect(parts.answers.map((t) => t.language)).toEqual(parts.answers.map(() => language));
      expect(parts.cuts.length, "it was heard in parts").toBeGreaterThan(FIRST.length + 1);
      expect(inOneRun.length, "there are words to compare").toBeGreaterThan(500);
      const allowed = floor.length + inOneRun.length / 100;
      expect(away.length, "words that differ away from the seams").toBeLessThanOrEqual(allowed);
      for (const at of seams)
        expect(around(at).length, `words that differ around ${at} s`).toBeLessThanOrEqual(2);
      for (const { from, by } of pieces.filter((p) => p.words >= 10))
        expect(Math.abs(by), `how far the words from ${from} s on have moved`).toBeLessThan(0.15);
      if (wrong)
        expect(wrong.parts, "wrong words").toBeLessThanOrEqual(wrong.whole + wrong.of / 100);
      expect(heard, "little is heard twice").toBeLessThan(1.25 * length);
    },
    3_600_000,
  );
});
