// The voice filter: whisper.cpp's own voice detector (Silero), run before Whisper hears the audio, so stretches with no
// voice (music, silence, noise) are never transcribed and never guessed as a language (art-daddy/backlog#318, #278).
//
// This module is the ONE authority for:
//   * the settings and the engine arguments they make (`voiceFilterArgs`), and those of the filter's own launch before a
//     decode: the filter alone (`spansOnlyArgs`) or, when a run's language is left to the engine, the filter and each
//     file's language heard in its voice (`voiceLanguageArgs`, art-daddy/backlog#325), how long each may go, and the one
//     language a run is decoded in after the second (`decodeLanguageOf`);
//   * the model file the app bundles, pinned by name, size and SHA-256 (`VOICE_FILTER_MODEL`);
//   * the rules a launch must keep (`voiceFilterArgvProblem`, which the launch guard in speechModel.ts applies);
//   * the record the patched engine writes in its JSON, read strictly (`readSpeechRecord`);
//   * how the app uses what the filter heard (`VOICE_FILTER_MODE`): which words of a transcript are kept and at what times
//     (`wordsInVoice`, `wordTimesInVoice`), where a decode starts (`decodeFrom`) and which seconds a run counts in this
//     PC's pace (`paceSeconds`);
//   * the arithmetic on the spans it reports: the no-speech stretches (the complement, 1 s or more), the shift of a window
//     cut out on its own, the seconds of voice, and the mapping onto a clip's project frames.
// Everything else imports it and never restates a setting. Pure: no engine, no storage, no clock, no switch.
//
// The engine's JSON after our patch (scripts/smoke-whisper.mjs, `patchWhisperVadJson`) carries a `speech` block only
// when the filter ran: `{ "filter": "<model file>", "found": <bool>, "spans": [[from_ms, to_ms], ...] }`, the spans on
// the clock of the audio the engine was handed, padding included, and every token's time mapped back onto that clock.
// When the filter heard no voice: `found` is false, `spans` is empty, `result.language` is null and there is no
// sentence. A run with the filter whose JSON has no such block came from an engine without the patch: its word times
// are on the shortened clock, so it is never kept (transcribe.ts, the commit point).
import { clipSpanToFrames } from "../timeline/helpers";
import type { Clip } from "../timeline/model";

/** A stretch of time, `[start, end]` with `start <= end`, in the unit its caller names: milliseconds in the engine's JSON,
 *  SOURCE seconds in a transcript. */
export type Span = readonly [start: number, end: number];

/** How the app uses what the filter heard. The one place the choice lives; nothing outside this module assumes either.
 *  - "mask", the shipped mode (the scrum master's decision of 2 Dec 2026, on vad-lab's and vad-gate's evidence): the
 *    engine decodes the file's own audio, as before the filter; the filter only skips the decode of a file with no voice,
 *    the sentences written outside the voice it heard are dropped and the words of the others are kept within it. It runs
 *    the filter first, in a launch of its own: the filter alone ({@link SPANS_ONLY_FLAG}, which only the patched engine
 *    has), or, when the run's language is left to the engine, the filter and the language heard in each file's voice
 *    ({@link voiceLanguageArgs}, art-daddy/backlog#325), so a long intro does not decide the language: the decode is then
 *    told it. Without a language from the voice, a file whose voice starts late is decoded from there (`decodeFrom`). On
 *    vad-lab's stress files it keeps 0.995 of today's words, and 0.984 to 1.000 on every speech clip; vad-gate finds
 *    today's transcripts on the whole FLEURS gate.
 *  - "cut", whisper.cpp's own `--vad` (the design of 1 Dec 2026): the engine decodes only the voice the filter kept,
 *    packed together, and our patch maps each word's time back onto the file's clock. It kept 0.789 of the words on the
 *    stress files (quiet speech, a moved 30 s seam, packed speakers) and failed the gate on vi and zh at every setting
 *    tried, so it stays only as code behind this constant: no remote switch reaches it.
 *  What both share is decided the same way for both: the record of the filter in the engine's JSON, a file with no voice
 *  kept as no speech with no language, the no-speech stretches, the cache key and the remote switch. */
export type VoiceFilterMode = "cut" | "mask";
export const VOICE_FILTER_MODE: VoiceFilterMode = "mask";

/** The model file the filter runs: Silero v6.2.0 converted for whisper.cpp (ggml-org/whisper-vad on Hugging Face, MIT).
 *  Bundled in the installer, never downloaded; a copy whose size or SHA-256 differs is never used. Plain literals on
 *  purpose: scripts/fetch-sidecars.mjs runs on plain Node and reads them from this file's text (its test compares what it
 *  reads with these exports). */
export const VOICE_FILTER_MODEL = {
  file: "ggml-silero-v6.2.0.bin",
  bytes: 885_098,
  sha256: "2aa269b785eeb53a82983a20501ddf7c1d9c48e33ab63a41391ac6c9f7fb6987",
} as const;

/** Where the installer puts it, as Tauri's `resolveResource` names it. Its own folder: scripts/fetch-sidecars.mjs prunes
 *  anything in `resources/whisper/` that did not come from the engine's zip. A plain literal, read the same way. */
export const VOICE_FILTER_RESOURCE = "resources/speech/ggml-silero-v6.2.0.bin";

/** What the filter is told. */
export interface VoiceFilterSettings {
  /** `-vt`: how sure the detector must be, from 0 to 1, that a frame of about 32 ms is voice. */
  readonly threshold: number;
  /** `-vspd`: the shortest stretch of voice kept, in ms (a click is dropped). */
  readonly minSpeechMs: number;
  /** `-vsd`: the shortest pause that splits voice in two, in ms. Each split is a place where times are mapped back. */
  readonly minSilenceMs: number;
  /** `-vp`: what is kept either side of a stretch of voice, in ms, so a soft first or last sound is not cut. */
  readonly padMs: number;
  /** `-vmsd`: the longest stretch of voice before the engine splits it, in seconds; null for no limit (the engine's own
   *  default). Splitting inside speech puts a silence inside a sentence (whisper.cpp #3278). */
  readonly maxSpeechS: number | null;
  /** `-vo`: the audio kept after each stretch of voice but the last, in seconds (the engine's own default, pinned). */
  readonly overlapS: number;
}

/** The settings every transcription runs with (the design, step 1; the owner's yes of 1 Dec 2026 to its defaults). The
 *  lab sweep may move `minSpeechMs`, `minSilenceMs` and `padMs` within the design's ranges, here and nowhere else.
 *  `minSpeechMs` is 144, under the design's 160 or 250 (review round 2 and QA's finding 5, 2 Dec 2026). The detector
 *  drops a burst of voice no longer than it before any padding, and a burst is a whole number of its 32 ms windows: 250
 *  keeps 8 windows or more, 160 keeps 6, anything from 128 to 159 keeps 5 (160 ms) and 100 keeps 4. 144 sits inside
 *  that band, so the engine's two checks (longer than, at the first pass; not shorter than, at the last) agree on it.
 *  At 250 a fast one-word answer ("No.", about 0.22 s of voice) was no voice at all, so its clip was kept as no speech
 *  and never decoded; at 160 a quick one (0.154 s) still was. At 144 every answer captured with 0.14 s of voice or more
 *  was heard, while the #278 music, the other music and the noise still had none. At 100 the #278 music as
 *  speechMusic.smoke.e2e.ts makes it (48 kHz stereo AAC) had a burst of 4 windows heard as voice, and was decoded twice
 *  (__fixtures__/whisper/vad/short). On vad-lab's clips the spans at 144 equal those at 160. */
export const VOICE_FILTER_SETTINGS: VoiceFilterSettings = Object.freeze({
  threshold: 0.5,
  minSpeechMs: 144,
  minSilenceMs: 500,
  padMs: 250,
  maxSpeechS: null,
  overlapS: 0.1,
});

/** Bumped when a setting changes what a transcript made with the filter holds: it is part of that transcript's cache key
 *  ({@link voiceFilterCacheKey}), so transcripts made with other settings are not served as these. Only the filter's own
 *  key carries it: a transcript made without the filter is kept and served as before.
 *  - 2 (2 Dec 2026, review round 3): the shortest speech went from the design's 250 ms, through 160, to 144, and masking
 *    replaced cutting. Review builds kept a quick one-word answer as no speech under revision 1, and 144 hears it. */
export const VOICE_FILTER_REVISION = 2;

/** The engine option that turns the filter on, and the options that name its model file. */
export const VOICE_FILTER_FLAG = "--vad";
const MODEL_OPTIONS: readonly string[] = ["-vm", "--vad-model"];

/** Every option whisper-cli v1.9.2 reads a value after (examples/cli/cli.cpp, `whisper_params_parse`: each option read
 *  with `ARGV_NEXT`). The launch rules read the arguments as the engine does, so a value is never taken for an option
 *  and an option is never taken for a value, whatever either is spelled like. An option a later engine adds is read as a
 *  flag until it is listed here. */
export const ENGINE_VALUE_OPTIONS: ReadonlySet<string> = new Set([
  "-t",
  "--threads",
  "-p",
  "--processors",
  "-ot",
  "--offset-t",
  "-on",
  "--offset-n",
  "-d",
  "--duration",
  "-mc",
  "--max-context",
  "-ml",
  "--max-len",
  "-bo",
  "--best-of",
  "-bs",
  "--beam-size",
  "-ac",
  "--audio-ctx",
  "-wt",
  "--word-thold",
  "-et",
  "--entropy-thold",
  "-lpt",
  "--logprob-thold",
  "-nth",
  "--no-speech-thold",
  "-tp",
  "--temperature",
  "-tpi",
  "--temperature-inc",
  "-fp",
  "--font-path",
  "-of",
  "--output-file",
  "-l",
  "--language",
  "--prompt",
  "-m",
  "--model",
  "-f",
  "--file",
  "-oved",
  "--ov-e-device",
  "-dtw",
  "--dtw",
  "-dev",
  "--device",
  "--suppress-regex",
  "--grammar",
  "--grammar-rule",
  "--grammar-penalty",
  "-vm",
  "--vad-model",
  "-vt",
  "--vad-threshold",
  "-vspd",
  "--vad-min-speech-duration-ms",
  "-vsd",
  "--vad-min-silence-duration-ms",
  "-vmsd",
  "--vad-max-speech-duration-s",
  "-vp",
  "--vad-speech-pad-ms",
  "-vo",
  "--vad-samples-overlap",
]);

/** Options never sent together with the filter: the alignment's own word times (`t_dtw`) stay on the shortened clock. */
export const NEVER_WITH_VOICE_FILTER: readonly string[] = Object.freeze(["-dtw", "--dtw"]);

/** Options never sent at all: with `-p` the engine runs `whisper_full_parallel`, which keeps the previous file's results
 *  when it finds no voice (whisper.cpp v1.9.2, src/whisper.cpp:7813-7815). */
export const NEVER_SENT: readonly string[] = Object.freeze(["-p", "--processors"]);

/** A number as the engine reads it: the shortest decimal that is exactly this number. */
const arg = (n: number): string => String(n);

/** The engine arguments that run the filter with `settings`, its model file at `modelPath` (absolute; the launch guard
 *  checks that it names {@link VOICE_FILTER_MODEL}). Throws for a path that is not a non-empty string. */
export function voiceFilterArgs(
  modelPath: string,
  settings: VoiceFilterSettings = VOICE_FILTER_SETTINGS,
): string[] {
  if (typeof modelPath !== "string" || modelPath.trim() === "")
    throw new Error("the voice filter needs its model file");
  return [
    VOICE_FILTER_FLAG,
    "-vm",
    modelPath,
    "-vt",
    arg(settings.threshold),
    "-vspd",
    arg(settings.minSpeechMs),
    "-vsd",
    arg(settings.minSilenceMs),
    "-vp",
    arg(settings.padMs),
    ...(settings.maxSpeechS === null ? [] : ["-vmsd", arg(settings.maxSpeechS)]),
    "-vo",
    arg(settings.overlapS),
  ];
}

/** The engine option (our patch) that runs the filter alone: for each `-f` it writes `{"speech": {...}}` (the shape
 *  {@link readSpeechRecord} reads) at its `-of`, and decodes nothing, detects no language and never opens the `-m` model. */
export const SPANS_ONLY_FLAG = "--vad-spans-only";

/** Whether a run asks the filter first, in a launch of its own, and then decodes only the files it heard voice in, with
 *  no filter on that launch (masking); or decodes with the filter on (cutting). By {@link VOICE_FILTER_MODE}. */
export function spansFirst(mode: VoiceFilterMode = VOICE_FILTER_MODE): boolean {
  return mode === "mask";
}

/** The arguments of the launch that runs the filter alone ({@link SPANS_ONLY_FLAG}), with the same settings as
 *  {@link voiceFilterArgs}, so its spans are the ones the filter would cut by. */
export function spansOnlyArgs(
  modelPath: string,
  settings: VoiceFilterSettings = VOICE_FILTER_SETTINGS,
): string[] {
  return [SPANS_ONLY_FLAG, ...voiceFilterArgs(modelPath, settings)];
}

/** How long the launch that runs the filter alone may go before it is stopped and its run decoded without the filter
 *  (transcribe.ts): it prints no progress, so the live check that stops a slow decode never sees it. 30 s, and half a
 *  second more for every second of audio it is handed: on one thread the filter takes about 5 ms a second of audio (0.18 s
 *  for 41 s on the CI runner), and the slowest seen, on a saturated PC with the four threads whisper.cpp gave it, was 0.46
 *  s a second (vad-lab, 1 Dec 2026). Audio of a length not known: 2 minutes. */
export function prepassTimeoutMs(audioS: number | null): number {
  const known = audioS !== null && Number.isFinite(audioS) && audioS >= 0;
  return Math.round(1000 * (known ? 30 + 0.5 * audioS : 120));
}

/** whisper.cpp's own option that makes a launch detect each file's language and decode nothing. With the filter on, the
 *  patched engine detects it in the first 30 s of the voice the filter heard, never in music or silence before it, and
 *  writes at each `-of` (with `-oj`) the language as `result.language` (null when it heard no voice) beside the `speech`
 *  block {@link readSpeechRecord} reads. The probability it gave that language is printed on its error output only. */
export const DETECT_LANGUAGE_FLAG = "-dl";

/** The arguments of the launch that, when a run's language is left to the engine, runs the filter AND detects each file's
 *  language from its voice, in one launch, instead of the filter alone (art-daddy/backlog#325): its JSON output, the
 *  language left to the engine, {@link DETECT_LANGUAGE_FLAG} and the filter with the settings of {@link spansOnlyArgs},
 *  so its spans are the ones the filter alone would write. Unlike the filter alone it opens the `-m` model, once. */
export function voiceLanguageArgs(
  modelPath: string,
  settings: VoiceFilterSettings = VOICE_FILTER_SETTINGS,
): string[] {
  return ["-oj", "-l", "auto", DETECT_LANGUAGE_FLAG, ...voiceFilterArgs(modelPath, settings)];
}

/** How long the launch of {@link voiceLanguageArgs} may go before it is stopped and its run goes on with the filter alone
 *  (transcribe.ts): like the filter alone it prints no progress. The filter's own time ({@link prepassTimeoutMs}), a minute
 *  for the engine to open the speech model, and a minute for each file it detects a language in. Measured on the lab PC
 *  (23 Dec 2026, its processor capped and fully busy, the small model): one file of 64.6 s took 16.2 s on the graphics
 *  chip; four files (247.8 s, three with voice) took 13.3 s there and 38.5 s on the processor at 2 threads, about 10 s for
 *  each file with voice. This allows more than ten times each. */
export function voiceLanguageTimeoutMs(audioS: number | null, files: number): number {
  const n = Number.isFinite(files) && files > 0 ? Math.ceil(files) : 1;
  return prepassTimeoutMs(audioS) + Math.round(1000 * (60 + 60 * n));
}

/** What the launch of {@link voiceLanguageArgs} wrote of one file: the record of what the filter heard in it (null when it
 *  wrote none that can be read) and the language it detected in its voice (null when it wrote none). */
export interface LanguageHeard {
  readonly record: SpeechRecord | null;
  readonly language: string | null;
}

/** The one language a run's files are decoded in after the launch of {@link voiceLanguageArgs}, or null to leave it to
 *  the engine, as before that launch existed: the language it detected in the voice of EVERY file it heard voice in. A file
 *  it heard no voice in is not decoded and says nothing. A file it wrote no record of, or one with voice and no language,
 *  may be in any language, and files in two languages cannot share one launch (`-l` is set per launch, not per file):
 *  either way null. Null too when no file has voice: nothing is decoded. */
export function decodeLanguageOf(files: readonly LanguageHeard[]): string | null {
  let language: string | null = null;
  for (const { record, language: heard } of files) {
    if (record !== null && !record.found) continue;
    if (record === null || !heard || (language !== null && heard !== language)) return null;
    language = heard;
  }
  return language;
}

/** The file name a path ends with, by either separator. */
function baseName(path: string): string {
  return path.slice(Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) + 1);
}

/** Whether `path` names the pinned model file: its whole file name, in any letter case. */
export function namesPinnedVoiceModel(path: unknown): boolean {
  return (
    typeof path === "string" &&
    baseName(path).toLowerCase() === VOICE_FILTER_MODEL.file.toLowerCase()
  );
}

/** Whether a file, as `probe_media_file` measured it, is the pinned model: its size and its SHA-256 (any letter case). */
export function isPinnedVoiceModel(
  probe: { size?: unknown; sha256?: unknown } | null | undefined,
): boolean {
  return (
    !!probe &&
    probe.size === VOICE_FILTER_MODEL.bytes &&
    typeof probe.sha256 === "string" &&
    probe.sha256.toLowerCase() === VOICE_FILTER_MODEL.sha256
  );
}

/** Why the engine arguments `argv` break the filter's rules, or null when they keep them:
 *  - `-p` is never sent ({@link NEVER_SENT});
 *  - with `--vad`, exactly one `-vm` names the pinned model file, and no option of {@link NEVER_WITH_VOICE_FILTER} is
 *    there;
 *  - a model file for the filter is never named without `--vad` (it would mean a launch that thinks it filters and does
 *    not);
 *  - an option that takes a value has one.
 *  Read as whisper-cli reads them: every option of {@link ENGINE_VALUE_OPTIONS} takes the next argument as its value,
 *  whatever it looks like, and anything else is a flag or a file. The message names no path. */
export function voiceFilterArgvProblem(argv: readonly string[]): string | null {
  if (!Array.isArray(argv)) return "the engine's arguments are not a list";
  let filter = false;
  const models: unknown[] = [];
  const never = new Set<string>();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (NEVER_SENT.includes(a)) return `the engine is never given ${a}`;
    if (a === VOICE_FILTER_FLAG) filter = true;
    else if (NEVER_WITH_VOICE_FILTER.includes(a)) never.add(a);
    if (ENGINE_VALUE_OPTIONS.has(a)) {
      if (i + 1 >= argv.length) return `${a} has no value after it`;
      if (MODEL_OPTIONS.includes(a)) models.push(argv[i + 1]);
      i++;
    }
  }
  if (!filter) return models.length ? "a voice filter model is named without --vad" : null;
  if (models.length !== 1) return "the voice filter needs exactly one model file (-vm)";
  if (!namesPinnedVoiceModel(models[0]))
    return `the voice filter's model file is not ${VOICE_FILTER_MODEL.file}`;
  if (never.size) return `the voice filter is never sent with ${[...never].join(", ")}`;
  return null;
}

/** What the filter reported for one file: whether it heard any voice, and where, in ms on the clock of the audio the
 *  engine was handed (padding included), in order and never overlapping. `spans` is empty exactly when `found` is
 *  false. */
export interface SpeechRecord {
  readonly found: boolean;
  readonly spans: readonly Span[];
}

/** What a transcript says the filter heard (transcribe.ts, `ParsedTranscript.voice`): a {@link SpeechRecord} in SOURCE
 *  seconds, on the file's own clock (a window's spans are moved with its words). A transcript made without the filter
 *  has none, and then nothing is known about where there is no voice. */
export interface VoiceHeard {
  readonly found: boolean;
  readonly spans: readonly Span[];
}

/** A record read from the engine's JSON (ms) as a transcript carries it (seconds). */
export function voiceHeardOf(record: SpeechRecord): VoiceHeard {
  return { found: record.found, spans: msToSeconds(record.spans) };
}

/** One word of a transcript as the filter's mode judges it: the word's own time, and the time of the sentence it is in as
 *  the engine stored it, in the unit of the voice's spans (SOURCE seconds). */
export interface HeardWord {
  readonly word: Span;
  readonly sentence: Span;
}

/** Whether `[a, b]` overlaps the voice by more than nothing, or, having no length, sits inside it. */
const inVoice = (spans: readonly Span[], [a, b]: Span): boolean =>
  spans.some(([lo, hi]) => (b > a ? a < hi && b > lo : a >= lo && a <= hi));

/** Which words of a transcript the filter heard are kept, one answer per word, by {@link VOICE_FILTER_MODE}:
 *  - cutting, every word: the engine heard nothing but the voice, and a word's time is where our patch put it, at the
 *    edge of the voice at worst;
 *  - masking, the words of each sentence that overlaps the voice: the engine heard the whole file, so a sentence it wrote
 *    over music, noise or silence is dropped. Judged by the sentence, not the word: the engine puts the first word of a
 *    window at the window's start, before the voice, and the lab's gate (1 Dec 2026) lost the first words of most clips
 *    when each word was judged by its own time, where keeping whole sentences changed no clip of the gate's sets.
 *  A file with no voice keeps no word in either mode. */
export function wordsInVoice(
  words: readonly HeardWord[],
  voice: VoiceHeard,
  mode: VoiceFilterMode = VOICE_FILTER_MODE,
): boolean[] {
  if (!voice.found) return words.map(() => false);
  if (mode === "cut") return words.map(() => true);
  const spans = normalizeSpans(voice.spans);
  return words.map(({ sentence }) => inVoice(spans, sentence));
}

/** The shortest a word is made, and the least its start is moved past the word before it, when masking moves the words of
 *  a sentence into its voice ({@link wordTimesInVoice}): a tenth of a second, a frame or more at any frame rate from 10
 *  fps up at the clip's own speed, so a moved word reads as a word of its own rather than one flash among several.
 *  Keeping every word is not this spacing's job but caption placement's (captionChunk.ts `fitSpans`: words that come
 *  to start on one project frame, at any speed, share one caption). */
export const MOVED_WORD_S = 0.1;

/** Each word's time as kept, by {@link VOICE_FILTER_MODE}:
 *  - cutting, as the engine wrote it: our patch already put it on the file's clock, inside the voice;
 *  - masking, inside the voiced part of its sentence (from where the first voice that overlaps the sentence starts to
 *    where the last one ends, within the sentence): the engine stamps the first word of a window at the window's start
 *    and can stretch a last word to the end of the audio, so after a music intro "Good" ran from 0 s to 21.8 s and the
 *    full stop of the last sentence over the 20 s outro (vad-lab's capture, X4).
 *  A sentence is the run of consecutive words given the same sentence time. One whose words are all inside its voiced
 *  part keeps the engine's times. Of one that is not, every word is put inside, in the engine's order, each starting
 *  {@link MOVED_WORD_S} or more after the one before and lasting that long or more, so no two share a time and none has
 *  no length; when its voiced part is too short for that, the sentence keeps the engine's times. A word of a sentence
 *  that does not overlap the voice, or of a file with no voice, is left as it was (it is not kept). */
export function wordTimesInVoice(
  words: readonly HeardWord[],
  voice: VoiceHeard,
  mode: VoiceFilterMode = VOICE_FILTER_MODE,
): Span[] {
  const times: Span[] = words.map(({ word }) => word);
  if (mode === "cut" || !voice.found) return times;
  const spans = normalizeSpans(voice.spans);
  for (let first = 0; first < words.length;) {
    const [s0, s1] = words[first].sentence;
    let end = first + 1;
    while (end < words.length && words[end].sentence[0] === s0 && words[end].sentence[1] === s1)
      end++;
    const over = spans.filter((span) => inVoice([span], [s0, s1]));
    if (over.length) {
      const lo = Math.max(s0, over[0][0]);
      const hi = Math.min(s1, over[over.length - 1][1]);
      placeInside(times, first, end, lo, hi);
    }
    first = end;
  }
  return times;
}

/** {@link wordTimesInVoice} for the words `first` to `end` (not included) of one sentence, whose voiced part is
 *  `[lo, hi]`: in place. */
function placeInside(times: Span[], first: number, end: number, lo: number, hi: number): void {
  if (times.slice(first, end).every(([a, b]) => a >= lo && b <= hi)) return;
  if (!(hi - lo >= (end - first) * MOVED_WORD_S)) return;
  // Starts: into the voice, each a step after the one before; then back from the end of the voice, for the ones the steps
  // pushed past it (there is room for every step).
  const starts: number[] = [];
  let before = -Infinity;
  for (let i = first; i < end; i++) {
    before = Math.max(Math.min(Math.max(times[i][0], lo), hi), before + MOVED_WORD_S);
    starts.push(before);
  }
  let after = hi;
  for (let k = starts.length - 1; k >= 0; k--) {
    starts[k] = Math.min(starts[k], after - MOVED_WORD_S);
    after = starts[k];
  }
  // Ends: a step after the start at least, and inside the voice.
  starts.forEach((a, k) => {
    times[first + k] = [a, Math.min(Math.max(times[first + k][1], a + MOVED_WORD_S), hi)];
  });
}

/** When masking, a file whose voice starts this many seconds in or later is decoded from where its voice starts: whisper.cpp
 *  guesses a run's language from the first 30 s of the audio it is handed (from its start, whatever `-ot` says), and here
 *  those 30 s hold no voice at all. vad-lab's X6 (32.8 s of the #278 music, then 40 s of English) was heard as Javanese
 *  at p 0.21 and its speech written as nonsense (69% of the words wrong after the beam-5 re-run); decoded from its voice,
 *  English, 6.2% wrong. Voice that starts earlier is decoded from the start, as today: moving the start moves Whisper's
 *  30 s windows, and on vad-lab's X4 (voice from 21.64 s, heard right as it is) that lost a sentence at a seam (0.90 of
 *  the words kept). Only for a run that is not told its language from the voice: one that is (transcribe.ts, after the
 *  launch of {@link voiceLanguageArgs}) is decoded from the start of each file in that language, whatever the intro. */
export const LATE_VOICE_S = 30;

/** Where the decode of a file starts, in SOURCE seconds of the audio the run was handed, by {@link VOICE_FILTER_MODE}: at
 *  the start, as before the filter, unless masking a file whose voice starts {@link LATE_VOICE_S} or later, which is
 *  decoded from the start of its first span of voice (padding included). Cutting decodes only the voice already. */
export function decodeFrom(voice: VoiceHeard, mode: VoiceFilterMode = VOICE_FILTER_MODE): number {
  if (mode === "cut" || !voice.found) return 0;
  const first = normalizeSpans(voice.spans)[0];
  return first !== undefined && first[0] >= LATE_VOICE_S ? first[0] : 0;
}

/** The seconds of audio a finished run with the filter counts in this PC's pace (speechPace.ts, `recordSpeechRun`): the
 *  audio the engine decoded, by {@link VOICE_FILTER_MODE}. A file in which the filter heard no voice decoded none,
 *  whatever its length, so a skipped music file (done in seconds) never makes this PC look faster than it is, and the
 *  cap never lets a weak PC start a file that takes hours. With voice:
 *  - cutting, only the voice the filter kept: the engine's own count of what it left (`reducedS`, whisperFacts.ts
 *    `whisperVoicedSeconds`), else the length of the spans it reported;
 *  - masking, all the audio the run was handed (`audioS`), decoded as before the filter.
 *  Planning still costs every second of a file as if it were voice, so estimates stay cautious. */
export function paceSeconds(
  run: { audioS: number | null; reducedS: number | null; record: SpeechRecord },
  mode: VoiceFilterMode = VOICE_FILTER_MODE,
): number | null {
  if (!run.record.found) return 0;
  if (mode === "mask") return run.audioS;
  return run.reducedS ?? spanTotal(run.record.spans) / 1000;
}

const isFiniteNumber = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

/** The `speech` block of the engine's JSON, read strictly, or null when there is none or it is not one the patch writes:
 *  not an object, `found` not a boolean, `spans` not a list of `[from, to]` pairs of finite numbers with
 *  `0 <= from <= to`, or `found` saying the opposite of the spans (voice found and no span of it, or none found and a
 *  span). Spans that overlap or touch are joined. A null is read as an engine without the patch. */
export function readSpeechRecord(json: unknown): SpeechRecord | null {
  if (!json || typeof json !== "object") return null;
  const block = (json as { speech?: unknown }).speech;
  if (!block || typeof block !== "object" || Array.isArray(block)) return null;
  const { found, spans } = block as { found?: unknown; spans?: unknown };
  if (typeof found !== "boolean" || !Array.isArray(spans)) return null;
  const read: Span[] = [];
  for (const s of spans) {
    if (!Array.isArray(s) || s.length !== 2) return null;
    const [from, to] = s as unknown[];
    if (!isFiniteNumber(from) || !isFiniteNumber(to) || from < 0 || to < from) return null;
    read.push([from, to]);
  }
  const merged = normalizeSpans(read);
  if (found !== merged.length > 0) return null;
  return { found, spans: merged };
}

/** `spans` in order, with the ones that overlap or touch made one. An entry that is not two finite numbers with its end
 *  after its start is no span (an empty one says nothing about voice). */
export function normalizeSpans(spans: Iterable<unknown>): Span[] {
  const valid: Array<[number, number]> = [];
  for (const s of spans) {
    if (!Array.isArray(s) || s.length !== 2) continue;
    const [a, b] = s as unknown[];
    if (isFiniteNumber(a) && isFiniteNumber(b) && b > a) valid.push([a, b]);
  }
  valid.sort((x, y) => x[0] - y[0] || x[1] - y[1]);
  const out: Array<[number, number]> = [];
  for (const [a, b] of valid) {
    const last = out[out.length - 1];
    if (last && a <= last[1]) last[1] = Math.max(last[1], b);
    else out.push([a, b]);
  }
  return out;
}

/** The parts of `within` that none of `spans` covers, in order. Empty when `within` is not a finite stretch with its end
 *  after its start. */
export function complementSpans(spans: readonly Span[], within: Span): Span[] {
  const [lo, hi] = within;
  if (!isFiniteNumber(lo) || !isFiniteNumber(hi) || !(hi > lo)) return [];
  const out: Span[] = [];
  let at = lo;
  for (const [a, b] of normalizeSpans(spans)) {
    if (b <= at) continue;
    if (a >= hi) break;
    if (a > at) out.push([at, a]);
    at = Math.max(at, b);
    if (at >= hi) break;
  }
  if (at < hi) out.push([at, hi]);
  return out;
}

/** The shortest stretch with no voice that is reported, in seconds: the owner's "the quiet that counts is 1 second"
 *  (16 Nov 2026). */
export const NO_SPEECH_MIN_S = 1;

/** Where the filter heard no voice inside `within`, in stretches of `minLength` or longer: the complement of the voice it
 *  heard, in the unit of the spans. */
export function noSpeechStretches(
  speech: readonly Span[],
  within: Span,
  minLength: number,
): Span[] {
  return complementSpans(speech, within).filter(([a, b]) => b - a >= minLength);
}

/** Whether the filter heard any voice inside `within`: a span of it overlaps `within` by more than nothing. */
export function voiceWithin(speech: readonly Span[], within: Span): boolean {
  const [lo, hi] = within;
  if (!isFiniteNumber(lo) || !isFiniteNumber(hi) || !(hi > lo)) return false;
  return normalizeSpans(speech).some(([a, b]) => a < hi && b > lo);
}

/** `spans` moved by `by`, in their unit: a window cut out of a file on its own starts at its own 0, and its spans move
 *  onto the file's clock with its words. A shift that is not a finite number moves nothing. */
export function shiftSpans(spans: readonly Span[], by: number): Span[] {
  const d = isFiniteNumber(by) ? by : 0;
  return normalizeSpans(spans).map(([a, b]) => [a + d, b + d] as const);
}

/** How long `spans` last together, overlaps counted once. */
export function spanTotal(spans: readonly Span[]): number {
  return normalizeSpans(spans).reduce((n, [a, b]) => n + (b - a), 0);
}

/** Spans in ms as spans in seconds. */
export function msToSeconds(spans: readonly Span[]): Span[] {
  return normalizeSpans(spans).map(([a, b]) => [a / 1000, b / 1000] as const);
}

/** A clip's no-speech stretches in PROJECT FRAMES, as its words are given (transcribe.ts, `clipWordFrames`):
 *  - `speech` is the voice the filter heard, in SOURCE seconds;
 *  - `played` is the stretch of the source the clip plays that is asked about, in SOURCE seconds (speechSpans.ts,
 *    `playedSpan`);
 *  - each stretch with no voice inside `played` that lasts {@link NO_SPEECH_MIN_S} or more on the source's clock is
 *    mapped through the clip's trim, speed and position (timeline/helpers.ts, `clipSpanToFrames`), clipped to what the
 *    clip plays, and kept when it still spans a frame or more.
 *  In order, `[start_frame, end_frame]`. */
export function noSpeechFrames(
  speech: readonly Span[],
  played: Span,
  clip: Pick<Clip, "source_in" | "timeline_in" | "timeline_out" | "speed">,
  fps: number,
  minS: number = NO_SPEECH_MIN_S,
): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  if (!(fps > 0)) return out;
  for (const [a, b] of noSpeechStretches(speech, played, minS)) {
    const frames = clipSpanToFrames(clip, a, b, fps);
    if (frames && frames[1] > frames[0]) out.push(frames);
  }
  return out;
}

/** The cache key under which a transcript made with the filter is kept, from the key a transcript made without it is kept
 *  under (transcribe.ts): its own, so turning the remote switch off stops every one of them being read. */
export function voiceFilterCacheKey(key: string): string {
  return `${key}|vad${VOICE_FILTER_REVISION}`;
}
