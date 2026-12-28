// Hearing a long file in parts (art-daddy/backlog#222): the stretch somebody needs is heard before the rest of its file,
// and a stretch already heard is not heard again.
//
// This module is the ONE authority for:
//   * what is remembered of a stretch that was heard (`HeardRange`, `rangesHeard`), and where another stretch may take over
//     from it: only at a pause the voice filter found and no sentence runs across (`cleanPauses`);
//   * whether what is kept answers a request, and in which pieces; and when it does not, which part is heard next and
//     which language it is told (`nextPart`);
//   * how long a part is on this PC (`partLengthMs`);
//   * how the transcripts of the pieces become one (`joinHeard`).
// Times are milliseconds on the file's own clock. Pure: no engine, no storage, no clock, no switch.
//
// A part is an ordinary run over a window of the file. Its window ends where it ends, often inside a word, so the part
// after it starts at the last clean pause before that; the seconds between the two are heard twice and taken from the
// later one. That is why a seam is never inside a sentence, and why a file whose voice never pauses stays in one piece.
import {
  complementSpans,
  normalizeSpans,
  VOICE_FILTER_SETTINGS,
  type Span,
} from "./speechVoiceFilter";
import type { WhisperCppJson } from "./transcribe";

/** A stretch of a file that was heard with the voice filter, as the file's index keeps it (speechPartsIndex.ts). */
export interface HeardRange {
  readonly from: number;
  /** Where it ends; null when it was heard to the end of the file. */
  readonly to: number | null;
  /** The language of its words; null when the filter heard no voice in it. */
  readonly language: string | null;
  /** Whether other stretches may join it ({@link rangesHeard}). One that may not still answers what lies inside it. */
  readonly joins: boolean;
  /** Where another stretch may take over from it, or it from another, in order ({@link cleanPauses}). */
  readonly pauses: readonly Span[];
  /** Where the filter heard voice in it, in order: its language says something only about a request that takes voice
   *  from it. */
  readonly voice: readonly Span[];
  /** Its language was the planner's, not decided from its own audio. */
  readonly told?: boolean;
}

/** What a request asks of the planner. */
export interface PartsAsked<R extends HeardRange> {
  /** Every stretch of the file kept for the request's language. */
  readonly kept: readonly R[];
  readonly from: number;
  /** Null for a request to the end of the file. */
  readonly to: number | null;
  /** How long the file is; null when nobody measured it. Used to plan, never to say that a file has been heard whole. */
  readonly length: number | null;
  /** {@link partLengthMs}. */
  readonly partMs: number;
  /** The parts this request has heard already, by {@link partName}: a part that did not bring it further is not heard
   *  again, so the plan always ends. */
  readonly tried: ReadonlySet<string>;
  /** The request names no language: its words must be in the one its own speech decides. */
  readonly detect: boolean;
}

/** A piece of an answer: what `range` says from `from` to `to`, each null where no other piece takes over. */
export interface Link<R extends HeardRange> {
  readonly range: R;
  readonly from: number | null;
  readonly to: number | null;
}

/** A part to hear. */
export interface Part {
  readonly from: number;
  readonly to: number | null;
  /** The language the stretches before it are in; null when they hold too little voice of the request to tell by, so its
   *  own audio decides. */
  readonly told: string | null;
  /** The part is the request itself: it is heard as any request was before there were parts. */
  readonly asAsked: boolean;
}

export type PartsPlan<R extends HeardRange> =
  | { readonly links: readonly Link<R>[]; readonly hear: null }
  | { readonly links: null; readonly hear: Part };

/** Seams sit on eighths of a second: exact as a number of seconds, so a window and the key it is kept under never differ
 *  by a rounding. */
const GRID_MS = 125;
const gridUp = (ms: number): number => Math.ceil(ms / GRID_MS) * GRID_MS;
const gridDown = (ms: number): number => Math.floor(ms / GRID_MS) * GRID_MS;

/** What the filter keeps on each side of a voice: in it, it heard none. A pause of its record is shorter than the silence
 *  it stands for by this on each side, and by this on one side where what was heard starts or ends. */
const PAD_MS = VOICE_FILTER_SETTINGS.padMs;
/** No pause inside a sentence is longer than this. */
const SENTENCE_PAUSE_MS = 3000;

/** The lengths a part may have. Fewer seams for a PC that hears fast, sooner something to keep for one that hears
 *  slowly. */
const PART_LENGTHS_MS: readonly number[] = [300_000, 600_000, 900_000];
/** A part is long enough when a start of the engine costs a 25th of it. */
const STARTS_PER_PART = 25;
/** What is left of a request stays in one piece up to this many parts: no short last part, and no parts at all for a
 *  short file. */
const WHOLE_UP_TO = 1.5;
/** A stretch kept further on is worth stopping for when it saves a fifth of a part, for the engine must start again after
 *  it. */
const WORTH_STOPPING = 1 / 5;
/** A part is at least this many times as long as what it hears again, so that is never more than a third of what is
 *  new. */
const TIMES_AGAIN = 4;
/** The shortest part that is told its language. */
const SHORTEST_MS = 1000;
/** The audio a guess of the language must rest on before a stretch may join others, so also the shortest part that is told
 *  none, and the least voice of a request a part is told its language from: the engine listens to 30 s to guess one, and
 *  a guess from a look at 5 s must not decide for the file. */
const GUESS_MS = 30_000;

/** Milliseconds of `voice` between `lo` and `hi`. */
function spoken(voice: readonly Span[], lo: number, hi: number): number {
  return voice.reduce((n, [a, b]) => n + Math.max(0, Math.min(b, hi) - Math.max(a, lo)), 0);
}

/** The language a stretch gives to a request that takes it from `lo` to `hi`: none when it has no voice there. */
const languageIn = (r: HeardRange, lo: number, hi: number): string | null =>
  spoken(r.voice, lo, hi) > 0 ? r.language : null;

/** The pauses of a stretch heard from `from` to `to` that another stretch may be joined at: where the filter heard no
 *  voice, for long enough to hold a seam, and no sentence has its voice on both sides. A sentence that reaches over a
 *  pause into no more than what the filter keeps before the next voice was stamped a little late, and says nothing there.
 *  Beside an edge of the stretch nobody can tell, for the edge may have cut a sentence: a pause that runs into the edge is
 *  one of them only when it is longer than any inside a sentence, and one with no more than what the filter keeps between
 *  it and the edge never is.
 *  Nothing is said about the silence after the last voice of a stretch heard to the end of the file: nothing follows it. */
export function cleanPauses(
  voice: readonly Span[],
  sentences: readonly Span[],
  from: number,
  to: number | null,
): Span[] {
  const spans = normalizeSpans(voice);
  const last = to ?? spans.at(-1)?.[1] ?? from;
  const tooLittle = (ms: number): boolean => ms > 0 && ms <= PAD_MS;
  return complementSpans(spans, [from, last]).flatMap(([a, b]): Span[] => {
    if (a === from || b === to ? b - a <= SENTENCE_PAUSE_MS : b - a < GRID_MS) return [];
    if (tooLittle(spoken(spans, from, a)) || tooLittle(spoken(spans, b, last))) return [];
    const clean = sentences.every(
      ([s0, s1]) =>
        s0 >= a || s1 <= b || Math.min(spoken(spans, s0, a), spoken(spans, b, s1)) <= PAD_MS,
    );
    return clean ? [[a, b]] : [];
  });
}

/** Where the part after a pause starts: near the end of the pause, with the voice that follows whole. */
export function seamStart([a, b]: Span): number {
  return Math.max(gridUp(a), gridDown(b - Math.min(PAD_MS, (b - a) / 2)));
}

/** Where a part that runs into a stretch already kept stops: near the start of that stretch's pause, with the voice
 *  before it whole. */
export function seamEnd([a, b]: Span): number {
  return Math.min(gridDown(b), gridUp(a + Math.min(PAD_MS, (b - a) / 2)));
}

/** What is remembered of a finished run over a window with the voice filter.
 *
 *  Whether others may join it goes by how its language was decided: the engine was told it, there is no voice to have one,
 *  it was heard to the end of the file (nothing more could be listened to), or the guess rests on 30 s of audio or more.
 *  When the voice starts so late that the guess rests on less, the silence before it is remembered on its own as well: the
 *  next part then starts where the voice does, and guesses from all of its first 30 s, as a run over the whole file does. */
export function rangesHeard(run: {
  readonly from: number;
  readonly to: number | null;
  readonly language: string | null;
  /** The engine was told the language. */
  readonly told: boolean;
  /** Where the decode began, from the start of the window. */
  readonly decodedFromMs: number;
  readonly voice: readonly Span[];
  readonly sentences: readonly Span[];
}): HeardRange[] {
  const { from, to, told, decodedFromMs } = run;
  const voice = normalizeSpans(run.voice).map(([a, b]): Span => [Math.floor(a), Math.ceil(b)]);
  const language = voice.length ? run.language : null;
  const pauses = cleanPauses(run.voice, run.sentences, from, to).map(([a, b]): Span => [
    Math.ceil(a),
    Math.floor(b),
  ]);
  const joins = language === null || told || to === null || to - from - decodedFromMs >= GUESS_MS;
  const heard: HeardRange = { from, to, language, joins, pauses, voice };
  const quiet = pauses[0];
  if (joins || decodedFromMs <= 0 || !quiet || quiet[0] > from) return [heard];
  return [{ from, to: quiet[1], language: null, joins: true, pauses: [quiet], voice: [] }, heard];
}

/** How long a part is, from what this PC takes to start the engine and to hear a second of audio. */
export function partLengthMs(pace: { readonly startupS: number; readonly rate: number }): number {
  const wanted = (1000 * STARTS_PER_PART * pace.startupS) / pace.rate;
  return PART_LENGTHS_MS.find((ms) => ms >= wanted) ?? PART_LENGTHS_MS[PART_LENGTHS_MS.length - 1];
}

/** Whether audio this long is heard in more than one part. */
export function isLong(lengthMs: number, partMs: number): boolean {
  return lengthMs > WHOLE_UP_TO * partMs;
}

/** A part by its window. */
export function partName(part: { readonly from: number; readonly to: number | null }): string {
  return `${part.from}-${part.to ?? ""}`;
}

/** How many ms between `from` and `to` no stretch of `kept` holds. */
export function unheardMs(kept: readonly HeardRange[], from: number, to: number): number {
  const held = kept.map((r): Span => [r.from, r.to ?? to]);
  return complementSpans(held, [from, to]).reduce((ms, [a, b]) => ms + b - a, 0);
}

/** Whether two stretches may stand in one transcript: silence is in every language. */
const sameLanguage = (a: string | null, b: string | null): boolean =>
  a === null || b === null || a === b;

/** The earliest point, at `after` or later, where `b` can take over from `a`: in a pause of one, and in a pause or at the
 *  edge of the other. Null when there is none. Two stretches that only touch do not join: nothing says that the point
 *  where they touch is silent. */
function jointOf(a: HeardRange, b: HeardRange, after: number): number | null {
  const left: Span[] = a.to === null ? [...a.pauses] : [...a.pauses, [a.to, a.to]];
  const right: Span[] = [[b.from, b.from], ...b.pauses];
  for (const [a0, a1] of left) {
    if (a1 < after) continue;
    for (const [b0, b1] of right) {
      if (b0 > a1) break;
      const at = Math.max(a0, b0, after);
      if (at <= Math.min(a1, b1) && (a1 > a0 || b1 > b0)) return at;
    }
  }
  return null;
}

/** A stretch that what is kept leads to: entered at `at`, in the language decided on the way. */
interface Step<R extends HeardRange> {
  readonly range: R;
  readonly at: number;
  readonly language: string | null;
  readonly before: Step<R> | null;
}

/** Every stretch that can be reached from `from` through clean joints in one language of the request, each entered as
 *  early as it can be: one entered earlier can be left at more places. The first stretch with voice of the request must
 *  be able to choose its language alone (`decides`), and until 30 s of that voice have been heard on the way, only a
 *  stretch that found its language for the request adds to it (`own`). */
function reached<R extends HeardRange>(
  kept: readonly R[],
  from: number,
  to: number | null,
  decides: (range: R) => boolean,
  own: (range: R) => boolean,
): Step<R>[] {
  const until = to ?? Infinity;
  const joining = kept.filter((r) => r.joins);
  const open: Step<R>[] = joining
    .filter((r) => r.from <= from && (r.to === null || r.to > from) && decides(r))
    .map((range) => ({
      range,
      at: from,
      language: languageIn(range, from, until),
      before: null,
    }));
  const done: Step<R>[] = [];
  const known = (range: R, language: string | null): boolean =>
    done.some((s) => s.range === range && s.language === language);
  while (open.length) {
    const first = open.reduce((k, s, i) => (s.at < open[k].at ? i : k), 0);
    const [step] = open.splice(first, 1);
    if (known(step.range, step.language)) continue;
    done.push(step);
    for (const range of joining) {
      if (range === step.range) continue;
      const at = jointOf(step.range, range, step.at);
      if (at === null) continue;
      const here = languageIn(range, at, until);
      if (!sameLanguage(here, step.language)) continue;
      if (here !== null && toldBy(step, until) === null) {
        const may = step.language === null ? decides : own;
        if (!may(range)) continue;
      }
      const language = step.language ?? here;
      if (!known(range, language)) open.push({ range, at, language, before: step });
    }
  }
  return done;
}

/** The language a part that follows `step` is told: the one heard on the way there, when it was heard in
 *  {@link GUESS_MS} of the request's own voice; null otherwise, and the part's own audio decides. */
function toldBy<R extends HeardRange>(step: Step<R>, until: number): string | null {
  let to = Math.min(step.range.to ?? until, until);
  let language: string | null = null;
  let voiceMs = 0;
  for (let s: Step<R> | null = step; s; s = s.before) {
    const ms = spoken(s.range.voice, s.at, to);
    if (ms > 0) language ??= s.range.language;
    voiceMs += ms;
    to = s.at;
  }
  return voiceMs >= GUESS_MS ? language : null;
}

/** The pieces of an answer whose last stretch is `last`. */
function linksOf<R extends HeardRange>(last: Step<R>): Link<R>[] {
  const links: Link<R>[] = [];
  let to: number | null = null;
  for (let step: Step<R> | null = last; step; step = step.before) {
    links.unshift({ range: step.range, from: step.before ? step.at : null, to });
    to = step.at;
  }
  return links;
}

/** What answers a request, or the part to hear next for it.
 *
 *  An answer is one stretch that holds all of the request, or a chain of them, each taking over from the one before in a
 *  clean pause, all in one language of the voice they give it. A request that names no language takes words only in the
 *  language its own speech decides: from a stretch that was told none and heard speech of the request before anything
 *  else, with 30 s of it or all of it, and, once 30 s have been heard so, from any in that language. Otherwise the next
 *  part starts at the last clean pause of what the request can be led to, told the language heard on the way when that is
 *  enough to tell by ({@link toldBy}), and goes on to the first clean pause of a stretch kept further on that is worth
 *  stopping for, to the end of the request when that is near, or one part. A request that no language is told and that has
 *  too little left to guess one from is heard as it was asked: what is heard again of it costs no more than the guess. */
export function nextPart<R extends HeardRange>(asked: PartsAsked<R>): PartsPlan<R> {
  const { kept, from, to, length, partMs, tried, detect } = asked;
  const until = to ?? Infinity;
  /** Whether a stretch found its language for this request: from its own audio, with no voice before the request. A span
   *  of its record holds the padding around a voice too, but where an edge of the audio cut the padding it may be voice
   *  throughout, so no length of one is taken for silence. */
  const own = (r: R): boolean => !detect || (!r.told && spoken(r.voice, r.from, from) === 0);
  /** Whether it may also choose the request's language alone: what decided it is what the request says. */
  const decides = (r: R): boolean =>
    !detect ||
    languageIn(r, from, until) === null ||
    (own(r) &&
      (spoken(r.voice, from, until) >= GUESS_MS || spoken(r.voice, until, Infinity) === 0));

  let alone: R | null = null;
  const width = (r: R): number => (r.to ?? Infinity) - r.from;
  for (const r of kept) {
    if (r.from > from || (r.to !== null && (to === null || r.to < to)) || !decides(r)) continue;
    if (!alone || (r.joins === alone.joins ? width(r) > width(alone) : r.joins)) alone = r;
  }
  if (alone) return { links: [{ range: alone, from: null, to: null }], hear: null };

  const last = to ?? length;
  /** Nothing of the request is left to hear after this stretch: a pause before its end says nothing about what follows. */
  const ends = (r: R): boolean => r.to === null || (to !== null && r.to >= to);
  const steps = reached(kept, from, to, decides, own);
  const whole = steps.find((s) => ends(s.range));
  if (whole) return { links: linksOf(whole), hear: null };

  let start = from;
  let lead: Step<R> | null = null;
  let again = 0;
  for (const step of steps)
    for (const pause of step.range.pauses) {
      const seam = seamStart(pause);
      if (seam <= step.at || seam <= start) continue;
      start = seam;
      lead = step;
      again = (step.range.to ?? seam) - seam;
    }
  const told = lead && toldBy(lead, until);

  const hear = (a: number, b: number | null): PartsPlan<R> => ({
    links: null,
    hear: { from: a, to: b, told: a === from ? null : told, asAsked: a === from && b === to },
  });
  const shortest = told === null ? GUESS_MS : SHORTEST_MS;
  if (told === null && to !== null && to - start < shortest) return hear(from, to);

  const part = Math.max(partMs, TIMES_AGAIN * again);
  const near = start + WHOLE_UP_TO * part;
  const ledInto = new Set(steps.map((s) => s.range));
  let meets: number | null = null;
  for (const r of kept) {
    // One the request is led into already is no stretch further on: a part that only meets it again brings nothing. Nor
    // is one that holds the request's start and may not answer it.
    if (!r.joins || ledInto.has(r) || (r.from <= from && !decides(r))) continue;
    if (!sameLanguage(languageIn(r, start, until), told)) continue;
    const pause = r.pauses.find((p) => seamEnd(p) >= start + shortest);
    if (!pause) continue;
    const seam = seamEnd(pause);
    if (seam > near || seam >= (meets ?? Infinity) || seam >= (to ?? Infinity)) continue;
    const saved = Math.min(r.to ?? Infinity, last ?? Infinity) - seam;
    if (ends(r) || saved >= WORTH_STOPPING * partMs) meets = seam;
  }
  const end = meets ?? (last === null || last <= near ? to : gridUp(start + part));

  for (const b of [end, to])
    if (!tried.has(partName({ from: start, to: b }))) return hear(start, b);
  return hear(from, to);
}

/** A kept transcript as a piece of an answer ({@link Link}). */
export interface HeardPiece {
  readonly json: WhisperCppJson;
  readonly from: number | null;
  readonly to: number | null;
}

/** The transcripts of `pieces` as the one transcript of the stretch they cover, on the file's clock: of each its voice and
 *  its sentences between its own ends, in the language of the first one with voice in what was asked for, else with any.
 *  A sentence is where its voice is: one stamped over a seam stops at it, and its words are put back inside its voice when
 *  the transcript is read. */
export function joinHeard(
  pieces: readonly HeardPiece[],
  asked?: { readonly from: number; readonly to: number | null },
): WhisperCppJson {
  if (pieces.length === 1) return pieces[0].json;
  const spans: Span[] = [];
  const transcription: NonNullable<WhisperCppJson["transcription"]> = [];
  let anywhere: string | null = null;
  let inAsked: string | null = null;
  for (const { json, from, to } of pieces) {
    const lo = from ?? -Infinity;
    const hi = to ?? Infinity;
    const within = (t: number | undefined): number | undefined =>
      t === undefined ? t : Math.min(Math.max(t, lo), hi);
    const cut = <T extends { offsets?: { from?: number; to?: number } }>(timed: T): T =>
      timed.offsets
        ? { ...timed, offsets: { from: within(timed.offsets.from), to: within(timed.offsets.to) } }
        : timed;
    const voice = normalizeSpans(json.speech?.spans ?? []);
    const here = voice.flatMap(([a, b]): Span[] =>
      Math.min(b, hi) > Math.max(a, lo) ? [[Math.max(a, lo), Math.min(b, hi)]] : [],
    );
    if (here.length) anywhere ??= json.result?.language ?? null;
    if (asked && spoken(here, asked.from, asked.to ?? Infinity) > 0)
      inAsked ??= json.result?.language ?? null;
    spans.push(...here);
    for (const sentence of json.transcription ?? []) {
      const a = sentence.offsets?.from ?? 0;
      const b = sentence.offsets?.to ?? 0;
      const isBefore = (seam: number): boolean => {
        const early = spoken(voice, a, Math.min(b, seam));
        const late = spoken(voice, Math.max(a, seam), b);
        return early === late ? (a + b) / 2 < seam : early > late;
      };
      if ((from !== null && isBefore(from)) || (to !== null && !isBefore(to))) continue;
      transcription.push(
        a >= lo && b <= hi ? sentence : { ...cut(sentence), tokens: sentence.tokens?.map(cut) },
      );
    }
  }
  const filter = pieces[0].json.speech?.filter;
  return {
    result: { language: inAsked ?? anywhere },
    speech: { filter, found: spans.length > 0, spans },
    transcription,
  };
}
