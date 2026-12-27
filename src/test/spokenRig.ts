// Files whose speech a test writes out, and an engine that hears them, for tests of WHICH audio is heard and of what a
// transcript made of several runs says (speechParts.ts). ffmpeg cuts a stretch of a file, or of an extract of it; the voice
// filter says where the voice in that stretch is, and the decode writes its words, both on the clock of the audio they were
// handed, as our patched engine does. A word decoded in another language than its own comes out as another word, so a test
// that compares words sees a wrong language too.
import type { ClientToolContext } from "../tools/context";
import {
  normalizeSpans,
  SPANS_ONLY_FLAG,
  VOICE_FILTER_MODEL,
  VOICE_FILTER_RESOURCE,
  VOICE_FILTER_SETTINGS,
  type Span,
} from "../tools/speechVoiceFilter";
import { WHISPER_MODELS, type WhisperCppJson } from "../tools/transcribe";
import type { FakeJobs } from "./fakeJobs";
import { flagValues, speechRig } from "./speechRig";

/** A word and when it is said, in ms of its file. */
export interface SpokenWord {
  readonly text: string;
  readonly from: number;
  readonly to: number;
}

export interface Sentence {
  readonly language: string;
  readonly words: readonly SpokenWord[];
}

export interface SpokenFile {
  /** How long its audio is, in ms. */
  readonly lengthMs: number;
  readonly sentences: readonly Sentence[];
  /** What the engine takes its language for when it has less than 30 s to go by. */
  readonly guess?: string;
  /** ffmpeg gets no audio of it from anywhere but its start. */
  readonly onlyFromStart?: boolean;
}

/** A file that says a sentence every `everyS` seconds, `voiceS` of them spoken, a word every `wordS`, each word its own:
 *  "s3w2" is the third word of the fourth sentence. */
export function talk(
  seconds: number,
  {
    everyS = 10,
    voiceS = 9,
    wordS = 1,
    language = () => "en",
  }: {
    everyS?: number;
    voiceS?: number;
    wordS?: number;
    language?: (atS: number) => string;
  } = {},
): SpokenFile {
  const sentences: Sentence[] = [];
  for (let n = 0; n * everyS + voiceS <= seconds; n++)
    sentences.push({
      language: language(n * everyS),
      words: Array.from({ length: Math.floor(voiceS / wordS) }, (_, k) => ({
        text: `s${n}w${k}`,
        from: Math.round((n * everyS + k * wordS) * 1000),
        to: Math.round((n * everyS + (k + 1) * wordS) * 1000),
      })),
    });
  return { lengthMs: Math.round(seconds * 1000), sentences };
}

/** A stretch of a file, in ms. */
interface Cut {
  readonly src: string;
  readonly from: number;
  readonly to: number;
}

/** What the filter keeps on each side of a voice. */
const PAD_MS = VOICE_FILTER_SETTINGS.padMs;
/** What the engine listens to for its guess of a language. */
const GUESS_MS = 30_000;

/** Where the filter hears voice in a stretch, on the stretch's own clock. */
function voiceIn(file: SpokenFile, { from, to }: Cut): Span[] {
  const said = file.sentences
    .flatMap((s) => s.words.map((w): Span => [Math.max(from, w.from), Math.min(to, w.to)]))
    .filter(([a, b]) => b > a);
  return normalizeSpans(
    normalizeSpans(said).map(([a, b]): Span => [
      Math.max(from, a - PAD_MS) - from,
      Math.min(to, b + PAD_MS) - from,
    ]),
  );
}

/** What the engine makes of a stretch, on the stretch's own clock: the words whose middle is in it. */
function decode(file: SpokenFile, { from, to }: Cut, told: string): WhisperCppJson {
  const wordsIn = (s: Sentence): SpokenWord[] =>
    s.words.filter((w) => (w.from + w.to) / 2 >= from && (w.from + w.to) / 2 < to);
  const first = file.sentences.find((s) => wordsIn(s).length > 0);
  const guess = (to - from < GUESS_MS ? file.guess : undefined) ?? first?.language ?? "en";
  const language = told === "auto" ? guess : told;
  const clock = (ms: number): number => Math.min(Math.max(ms, from), to) - from;
  return {
    result: { language },
    transcription: file.sentences.flatMap((s) => {
      const words = wordsIn(s);
      if (!words.length) return [];
      const tokens = words.map((w) => ({
        text: ` ${s.language === language ? "" : "zz"}${w.text}`,
        offsets: { from: clock(w.from), to: clock(w.to) },
        p: 0.9,
        t_dtw: -1,
      }));
      return [
        {
          offsets: { from: tokens[0].offsets.from, to: tokens[tokens.length - 1].offsets.to },
          text: tokens.map((t) => t.text).join(""),
          tokens,
        },
      ];
    }),
  };
}

/** A file as one launch of the engine was handed it. */
export interface Launch {
  readonly src: string;
  /** The stretch of the file, in seconds. */
  readonly from: number;
  readonly to: number;
  /** The voice filter on its own; a decode otherwise. */
  readonly filter: boolean;
  /** The language the decode was told ("auto": to find it out). */
  readonly told: string;
}

export function spokenRig(files: Readonly<Record<string, SpokenFile>>) {
  const rig = speechRig();
  const { rename, byteSize } = rig.store;
  /** What each extract on the disk holds. */
  const cuts = new Map<string, Cut>();
  const launches: Launch[] = [];
  /** Set false, the cache keeps nothing it is given. */
  const cache = { writable: true };
  /** Set false, every launch of the voice filter fails. */
  const engine = { filters: true };
  const appCache = {
    get: async (ns: string, key: string) => structuredClone(rig.kept.get(`${ns}|${key}`) ?? null),
    put: async (ns: string, key: string, value: unknown) => {
      if (cache.writable) rig.kept.set(`${ns}|${key}`, structuredClone(value));
      return cache.writable;
    },
  };
  Object.assign(rig.store, {
    appCache: async () => appCache,
    rename: async (from: string, to: string) => {
      await rename(from, to);
      const cut = cuts.get(from);
      if (cut) cuts.set(to, cut);
    },
    byteSize: async (p: string) => {
      const cut = cuts.get(p);
      // ffmpeg writes a file of 78 bytes for a stretch with no audio in it, and ends as if all were well.
      return cut ? (cut.to > cut.from ? 44 + 32 * (cut.to - cut.from) : 78) : byteSize(p);
    },
    probeMedia: async (p: string) => {
      const { sha256, bytes } = p.endsWith(VOICE_FILTER_RESOURCE)
        ? VOICE_FILTER_MODEL
        : WHISPER_MODELS.small;
      return { id12: sha256.slice(0, 12), sha256, size: bytes, head: new Uint8Array() };
    },
  });

  const extract = (args: readonly string[]): void => {
    const ms = (flag: string): number | null => {
      const [value] = flagValues(args, flag);
      return value === undefined ? null : Math.round(Number(value) * 1000);
    };
    const [input] = flagValues(args, "-i");
    const of = cuts.get(input) ?? { src: input, from: 0, to: files[input].lengthMs };
    const skip = ms("-ss") ?? 0;
    const end = ms("-to");
    const from = Math.min(of.to, of.from + skip);
    // A seek before -i looks the audio up in the file; after it, the file is read from its start and cut.
    const sought = args.indexOf("-ss") < args.indexOf("-i");
    const unread = skip > 0 && sought && files[input]?.onlyFromStart === true;
    const to = end === null ? of.to : Math.min(of.to, of.from + end);
    const out = args[args.length - 1];
    rig.files.add(out);
    cuts.set(out, { src: of.src, from, to: unread ? from : Math.max(from, to) });
  };

  const cutOf = (wav: string): Cut => {
    const cut = cuts.get(wav);
    if (!cut || !rig.files.has(wav)) throw new Error(`the engine was handed no audio at ${wav}`);
    return cut;
  };
  const isFilter = (args: readonly string[]): boolean => args.includes(SPANS_ONLY_FLAG);
  /** The engine starts: what it was handed. */
  const begin = (args: readonly string[]): Launch[] => {
    const handed = flagValues(args, "-f").map((wav): Launch => {
      const { src, from, to } = cutOf(wav);
      const told = flagValues(args, "-l")[0] ?? "";
      return { src, from: from / 1000, to: to / 1000, filter: isFilter(args), told };
    });
    launches.push(...handed);
    return handed;
  };
  /** The engine ends well: what it wrote. */
  const end = (args: readonly string[]): void => {
    const outs = flagValues(args, "-of");
    flagValues(args, "-f").forEach((wav, i) => {
      const cut = cutOf(wav);
      // As whisper-cli does with audio that is not there: it cannot read it, ends as if all were well and writes nothing.
      if (cut.to <= cut.from) return;
      const file = files[cut.src];
      const spans = voiceIn(file, cut);
      const json = isFilter(args)
        ? { speech: { filter: VOICE_FILTER_MODEL.file, found: spans.length > 0, spans } }
        : decode(file, cut, flagValues(args, "-l")[0]);
      rig.files.add(`${outs[i]}.json`);
      rig.texts.set(`${outs[i]}.json`, JSON.stringify(json));
    });
  };
  const runner = {
    run: async (program: string, args: string[]) => {
      if (program === "ffmpeg") extract(args);
      else {
        begin(args);
        if (isFilter(args) && !engine.filters)
          return { code: 3, stdout: "", stderr: "error: failed to load the VAD model" };
        end(args);
      }
      return { code: 0, stdout: "", stderr: "" };
    },
  };

  return {
    store: rig.store,
    texts: rig.texts,
    kept: rig.kept,
    leftovers: rig.leftovers,
    cache,
    engine,
    launches,
    ctx: (over: Partial<ClientToolContext> = {}): ClientToolContext =>
      ({ store: rig.store, runner, ...over }) as unknown as ClientToolContext,
    /** What was decoded, in order: from and to in seconds of its file, and the language it was told. */
    decoded: (): Array<[from: number, to: number, told: string]> =>
      launches.filter((l) => !l.filter).map(({ from, to, told }) => [from, to, told]),
    /** The engine as jobs of the app process: each ends well at once, but for the ones `hold` keeps running. Gives what
     *  ends one of those well. */
    asJobs: (jobs: FakeJobs, hold: (launch: Launch) => boolean = () => false) => {
      jobs.onStart = async (spec) => {
        if (begin(spec.args).some(hold)) return;
        await null; // it ends after the app has heard that it began
        end(spec.args);
        jobs.exit(spec.id, 0);
      };
      return (id: string): void => {
        end(jobs.submitted.find((s) => s.id === id)!.args);
        jobs.exit(id, 0);
      };
    },
  };
}
