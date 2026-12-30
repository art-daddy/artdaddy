// get_transcript (client tool): word-level transcription via a bundled
// whisper.cpp binary, so audio never leaves the machine (offline-capable). Ports
// mechanical.py::get_transcript_tool — ffmpeg extracts a 16 kHz mono WAV,
// whisper-cli emits token-level JSON, and we reshape it into the canonical
// transcript schema that the rest of the pipeline reads. Each media file has a
// deterministic transcript path, so get_transcript returns an existing
// transcript instead of re-transcribing, so explicit callers share one cache.
// The ggml model is downloaded into app-data only when transcription is requested.
import { stderrExcerpt, type CommandResult } from "./command";
import type { AppCache } from "./appCache";
import type { ClientToolContext } from "./context";
import { missingClipMessage } from "../contract/params";
import { jobResult, jobSupervisor, runAsJob, whenJobEnds, type JobView } from "./jobSupervisor";
import { shortHash } from "./media";
import type { ClientToolRegistry } from "./registry";
import { MediaOfflineError, mediaStatusReply, type MediaStatusReply } from "./refState";
import { cpuOnlyNow, holdCpuOnly, isGpuCrash } from "./speechBackend";
import {
  engineBlockedByWindows,
  engineCouldNotStart,
  engineRefusedNow,
  howEngineEnded,
  noteEngineLaunch,
  type EngineExit,
} from "./speechEngineStart";
import {
  decodeArgs,
  DEFAULT_BEAM,
  lastSpeechLanguage,
  rememberSpeechLanguage,
  sureOfLanguage,
  WeakDecodeError,
  type ModelVariant,
} from "./speechDecoding";
import {
  acceptableRun,
  assertLaunchArgv,
  launchPlan,
  ModelPairingError,
  planModel,
  type ModelPlan,
} from "./speechModel";
import {
  classifyTranscriptFailure,
  FAILURE_ADVICE,
  failureText,
  isSpeechCancelled,
  SpeechCancelledError,
  TranscriptionFailure,
  type TranscriptFailureReason,
} from "./speechFailure";
import {
  admitWholeFile,
  isSpeechDeferred,
  knownAudioLength,
  markRunCancelledByPerson,
  SpeechDeferredError,
  wasRunCancelledByPerson,
} from "./speechAdmission";
import {
  backendNow,
  backendOfRun,
  currentPaceModel,
  readPace,
  recordSpeechRun,
} from "./speechPace";
import { padded, playedSpan, spanWindows } from "./speechSpans";
import { clipNoSpeech, transcriptClipEntry } from "./noSpeechReply";
import { CAP_S } from "./speechPlan";
import { showAdoptedRun, watchSpeechRun, type RunInfo, type StopReason } from "./speechRun";
import {
  isLong,
  joinHeard,
  nextPart,
  partLengthMs,
  partName,
  rangesHeard,
  unheardMs,
  type HeardPiece,
  type Link,
  type Part,
} from "./speechParts";
import { keepRanges, keptRanges, partKey, windowOfKey, type KeptRange } from "./speechPartsIndex";
import { measureVoiceStart, type VoiceStart } from "./speechLeadingQuiet";
import {
  leadOf,
  speechFactsOn,
  type DtwState,
  type LeadClass,
  type SpeechRunNotes,
} from "./speechFacts";
import {
  type AlignmentOutput,
  retryWithoutWordTimes,
  segmentFollowsWords,
  settleWords,
  tokenOnSound,
  wordTimesArgs,
  wordTimesOn,
  wordTimesPossible,
} from "./speechWordTimes";
import { exportFlag, speechModelSources } from "../api/exportFlags";
import {
  decodeFrom,
  isPinnedVoiceModel,
  paceSeconds,
  prepassTimeoutMs,
  readSpeechRecord,
  shiftSpans,
  spansFirst,
  spansOnlyArgs,
  VOICE_FILTER_MODEL,
  VOICE_FILTER_RESOURCE,
  voiceFilterArgs,
  voiceFilterCacheKey,
  voiceHeardOf,
  wordsInVoice,
  wordTimesInVoice,
  type Span,
  type SpeechRecord,
  type VoiceHeard,
} from "./speechVoiceFilter";
import { joinPath } from "./store";
import { prioritizeTranscript, transcriptQueueStatus, type QueueStatus } from "./transcriptQueue";
import { runIsGoing } from "./speechJobMatch";
import { whisperCode } from "./whisperLanguages";
import {
  whisperLanguageCalls,
  whisperRunFacts,
  whisperVoicedSeconds,
  type LanguageCall,
} from "./whisperFacts";
import { adoptTurn, lookWhisper, WordsWait } from "./workGate";
import { reportAppError, reportTranscription } from "../api/appEvents";
import { scrubPrivateText } from "../api/privateText";
import { beginSessionActivity } from "../observability/crashWatch";
import { recordFact, type ModelFact } from "../lib/localFacts";
import { settledWithin } from "../lib/settledWithin";
import { stoppedAnswer } from "../lib/stopped";
import { trackSpeechWait } from "../store/liveWait";
import { refreshExportFlags } from "../api/exportFlags";
import { useSpeechJobs, type SpeechPurpose } from "../store/speechJobs";
import {
  clearModelDownload,
  megabytes,
  percent,
  reportModelDownload,
  setModelDownloadAgain,
  setModelDownloadCancel,
  setModelDownloadFailure,
} from "../store/modelDownload";
import { clearModelDecline, declineModel } from "./modelDecline";
import { kindOfHttpStatus, type ModelFailureKind } from "./modelFailure";
import {
  DEFAULT_MODEL_KEY,
  MODEL_MANIFEST,
  modelOrigins,
  remotePlacesFor,
  secondPlaces,
} from "./modelManifest";
import {
  noteWordsFetched,
  registerCachedWords,
  registerPendingWords,
  wakeTargetOf,
  type Settled,
} from "../store/speechWakeHost";
import { loadTimeline } from "../timeline/engine";
import { findClip } from "../timeline/helpers";
import type { Clip } from "../timeline/model";
import { UNSPACED_CHAR } from "../timeline/wordJoin";

type Result = Record<string, unknown>;
type Args = Record<string, unknown>;
const NOT_READY: Result = { ok: false, error: "client tool runtime not ready" };
// Fixed transcription model. `get_transcript` does NOT expose model selection —
// everything (the tool, inspect_media, and captions) uses this one
// model so the model can never downgrade to base/tiny or pick an inconsistent one.
const DEFAULT_MODEL = DEFAULT_MODEL_KEY;

export interface WhisperModelSpec {
  revision: string;
  bytes: number;
  sha256: string;
  /** The file's name, on disk and at the place it is fetched from. Absent only in a spec a test builds
   *  by hand: the manifest's entry for the model says it. */
  file?: string;
  /** Other places the same bytes can be fetched from, tried when the first fails or refuses. The
   *  checksum above is what makes a copy trustworthy, wherever it comes from. */
  mirrors?: readonly string[];
}

/** Every model the app can install, read from the one table that states its size, checksum and revision, with the
 *  places it is fetched from after the first (the table derives them: a new entry has its own). */
export const WHISPER_MODELS: Readonly<Record<string, WhisperModelSpec>> = Object.fromEntries(
  Object.entries(MODEL_MANIFEST).map(([key, e]) => [
    key,
    {
      file: e.file,
      revision: e.revision,
      bytes: e.bytes,
      sha256: e.sha256,
      mirrors: secondPlaces(e),
    },
  ]),
);

function normSep(p: string): string {
  return p.replace(/\\/g, "/");
}
function parentOf(p: string): string {
  const n = normSep(p).replace(/\/+$/, "");
  const i = n.lastIndexOf("/");
  return i > 0 ? n.slice(0, i) : n;
}
function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

/** "HH:MM:SS" (ports segmentor_tool.format_timestamp). */
export function fmtTimestamp(totalSeconds: number): string {
  const safe = Math.max(0, totalSeconds);
  const whole = Math.trunc(safe);
  return `${pad2(Math.trunc(whole / 3600))}:${pad2(Math.trunc((whole % 3600) / 60))}:${pad2(whole % 60)}`;
}
/** "HH:MM:SS.mmm" (ports segmentor_tool.format_timestamp_precise). */
export function fmtTimestampPrecise(totalSeconds: number): string {
  const safe = Math.max(0, totalSeconds);
  let whole = Math.trunc(safe);
  let ms = Math.round((safe - whole) * 1000);
  if (ms === 1000) {
    whole += 1;
    ms = 0;
  }
  return `${pad2(Math.trunc(whole / 3600))}:${pad2(Math.trunc((whole % 3600) / 60))}:${pad2(whole % 60)}.${String(ms).padStart(3, "0")}`;
}

/** app-data root inferred from the active project dir (<data_root>/projects/<id>). */
function dataRootOf(projectDir: string): string {
  return parentOf(parentOf(projectDir));
}
/** The model's file name: its entry in the manifest says it. Only a size the manifest does not know (a test
 *  builds one by hand) falls back to the name `ggml-<size>.bin`. */
export function modelFileName(size: string, file?: string): string {
  return file ?? MODEL_MANIFEST[size]?.file ?? `ggml-${size}.bin`;
}
export function whisperModelPath(projectDir: string, size: string, file?: string): string {
  return joinPath(dataRootOf(projectDir), "models", modelFileName(size, file));
}

interface WhisperToken {
  text?: string;
  offsets?: { from?: number; to?: number };
  p?: number;
  /** The engine's own time for this token's sound, in units of 10 ms, from a run with `-dtw`; -1 where none was
   *  made (a special token, or a run without it). */
  t_dtw?: number;
}
interface WhisperSeg {
  offsets?: { from?: number; to?: number };
  text?: string;
  tokens?: WhisperToken[];
}
export interface WhisperCppJson {
  result?: { language?: string | null };
  /** What the voice filter heard, written by our patch of the engine only for a launch with the filter
   *  (speechVoiceFilter.ts, `readSpeechRecord`): its spans in ms on the clock of the audio it was handed. */
  speech?: { filter?: string; found?: boolean; spans?: unknown[] };
  transcription?: WhisperSeg[];
  /** "file": a window's words are on their file's own clock, so they may be joined to other stretches of it. */
  clock?: "file";
}

interface WordPayload {
  word_id: number;
  segment_id: number;
  index_in_segment: number;
  word: string;
  start_seconds: number;
  end_seconds: number;
  start_timestamp: string;
  end_timestamp: string;
  probability: number;
}
interface SegPayload {
  segment_id: number;
  start_seconds: number;
  end_seconds: number;
  start_timestamp: string;
  end_timestamp: string;
  text: string;
  words: WordPayload[];
}
export interface ParsedTranscript {
  language: string | null;
  duration_seconds: number;
  segments: SegPayload[];
  words: WordPayload[];
  /** What the voice filter heard, for a transcript made with it (speechVoiceFilter.ts): whether it heard any voice and
   *  where, in SOURCE seconds on the file's own clock. Absent for a transcript made without the filter: then nothing is
   *  known about where there is no voice, and nothing may be said about it. */
  voice?: VoiceHeard;
}

// whisper.cpp special tokens look like [_BEG_], [_TT_123]; drop them + blanks.
function isSpecialToken(t: string): boolean {
  return /^\s*\[_/.test(t) || t.trim() === "";
}

/** whisper writes the sounds it hears, but does not transcribe, as subtitle-style annotations:
 *  "(eerie music)", "[Music]", "[BLANK_AUDIO]", "[NON-ENGLISH SPEECH]". 176 whisper outputs cached
 *  on the dev machine held over 30 kinds, parentheses the most common. They are not speech: as
 *  WORDS they reach every caption and read as talk to anything that times speech (UJ-004). Only a
 *  span that closes inside its segment counts, so a stray "(" in real speech keeps its words. */
const ANNOTATION = /\[[^[\]]*\]|\([^()]*\)/g;
/** Something was said: a letter or a digit in any script. */
const SAID = /[\p{L}\p{N}]/u;

/** Which characters of `text` lie inside an annotation. */
function annotationMask(text: string): boolean[] {
  const mask = new Array<boolean>(text.length).fill(false);
  for (const m of text.matchAll(ANNOTATION)) mask.fill(true, m.index, m.index + m[0].length);
  return mask;
}

/** Chinese and Japanese are written without spaces between words. whisper's tokens carry none there
 *  either, so the space rule makes a whole sentence one "word": a caption per sentence, and nothing a
 *  word edit could cut inside (UJ-004: a real 60 s Japanese clip came back as 5 words). Which scripts
 *  those are is decided in ONE place, with how such words are joined again for display. */
let wordSegmenter: Intl.Segmenter | null | undefined;
/** A dictionary word-breaker. It goes by the characters' script, so no locale is needed. */
function segmenter(): Intl.Segmenter | null {
  if (wordSegmenter === undefined)
    wordSegmenter =
      typeof Intl === "object" && typeof Intl.Segmenter === "function"
        ? new Intl.Segmenter(undefined, { granularity: "word" })
        : null;
  return wordSegmenter;
}

/** One token's visible text inside a word being built: where it sits in the word's text, its time. */
interface Piece {
  at: number;
  end: number;
  from: number;
  to: number;
  p: number | undefined;
}
interface Cut {
  text: string;
  from: number;
  to: number;
  ps: number[];
}

/** Cut a run of unspaced text into words where the word-breaker says they end. Punctuation joins the
 *  word before it, as "Hello," does in a spaced language (or the word after, at the start); each
 *  word's time runs from its first character's token to its last one's. Null when the runtime has
 *  no word-breaker, and the run stays one word. */
function cutWords(text: string, pieces: Piece[]): Cut[] | null {
  const seg = segmenter();
  if (!seg) return null;
  const spans: Array<{ start: number; end: number }> = [];
  let lead: number | null = null;
  for (const s of seg.segment(text)) {
    const start = s.index;
    const end = start + s.segment.length;
    if (!s.segment.trim()) continue;
    if (s.isWordLike) {
      spans.push({ start: lead ?? start, end });
      lead = null;
    } else if (spans.length) spans[spans.length - 1].end = end;
    else lead ??= start;
  }
  if (lead !== null) spans.push({ start: lead, end: text.length }); // punctuation and nothing else
  const pieceAt = (i: number): Piece => pieces.find((p) => i < p.end) ?? pieces[pieces.length - 1];
  return spans.map(({ start, end }) => ({
    text: text.slice(start, end).trim(),
    from: pieceAt(start).from,
    to: pieceAt(end - 1).to,
    ps: pieces
      .filter((p) => p.at < end && p.end > start && p.p !== undefined)
      .map((p) => p.p as number),
  }));
}

/** Reshape whisper.cpp `-ojf` JSON into the canonical transcript schema. Words
 *  are reconstructed by merging BPE tokens (a leading space starts a new word).
 *  A segment's text is kept whole; its annotations never become words.
 *  `options.wordTimes` is for tests: whether the engine's own word times are used (see
 *  {@link parseWhisperCpp}); absent, it is whether the behaviour is in use right now. */
export function parseWhisperCppJson(
  raw: string,
  options: { wordTimes?: boolean } = {},
): ParsedTranscript {
  return parseWhisperCpp(JSON.parse(raw) as WhisperCppJson, options.wordTimes ?? wordTimesOn());
}

/** {@link parseWhisperCppJson} for whisper's JSON already read: what the app cache holds, so a
 *  change to how words are cut applies to every transcript already made.
 *
 *  With `wordTimes` the words are on the engine's own times for their sounds (speechWordTimes.ts), when the
 *  JSON holds any: a token with a usable `t_dtw` is moved onto it, and the words are then put in order. Without it,
 *  or for a JSON with no usable time (a run made without `-dtw`), this is exactly what 0.27.0 made of the JSON,
 *  for any JSON: that is what makes turning the behaviour off a way back for transcripts already kept.
 *
 *  A JSON the voice filter heard (it carries the patched engine's `speech` record, speechVoiceFilter.ts) is read its own
 *  way, whatever `wordTimes` says (a launch with the filter never carries `-dtw`): its word times are the ones the patch
 *  mapped back onto the file's clock, each sentence's bounds are taken from its own words (the engine's are interpolated
 *  across the stretches the filter cut), it carries what the filter heard (`voice`), and a file in which the filter heard
 *  no voice has no language. */
function parseWhisperCpp(
  data: WhisperCppJson,
  wordTimes: boolean = wordTimesOn(),
): ParsedTranscript {
  const heard = readSpeechRecord(data);
  if (heard) return parseHeard(data, heard);
  const onSound = wordTimes ? onSoundClock(data) : null;
  return onSound ? settleTranscript(parseStoredTimes(onSound)) : parseStoredTimes(data);
}

/** The transcript of a JSON the voice filter heard (see {@link parseWhisperCpp}): the words its mode keeps
 *  (speechVoiceFilter.ts, `wordsInVoice`), each sentence bounded by its own words, and what the filter heard. */
function parseHeard(data: WhisperCppJson, heard: SpeechRecord): ParsedTranscript {
  const voice = voiceHeardOf(heard);
  const parsed = settleTranscript(keepWordsInVoice(parseStoredTimes(data), voice), "own");
  parsed.voice = voice;
  if (!heard.found) parsed.language = null;
  return parsed;
}

/** `parsed` with only the words the filter's mode keeps, at the times it gives them (speechVoiceFilter.ts, `wordsInVoice`
 *  and `wordTimesInVoice`), numbered again, and without a sentence that lost every word it had. While every word is kept
 *  (the filter cutting the audio keeps them all), `parsed` itself. Each word is judged with the sentence it is in, as the
 *  engine stored it. Changes `parsed`, which the caller has just made. */
function keepWordsInVoice(parsed: ParsedTranscript, voice: VoiceHeard): ParsedTranscript {
  const sentenceOf = new Map(parsed.segments.map((s) => [s.segment_id, s] as const));
  const heard = parsed.words.map((w) => {
    const s = sentenceOf.get(w.segment_id);
    return {
      word: [w.start_seconds, w.end_seconds] as Span,
      sentence: (s ? [s.start_seconds, s.end_seconds] : [w.start_seconds, w.end_seconds]) as Span,
    };
  });
  const keep = wordsInVoice(heard, voice);
  wordTimesInVoice(heard, voice).forEach(([start, end], i) => {
    parsed.words[i].start_seconds = start;
    parsed.words[i].end_seconds = end;
  });
  if (keep.every(Boolean)) return parsed;
  const kept = new Set(parsed.words.filter((_, i) => keep[i]));
  const words: WordPayload[] = [];
  const segments = parsed.segments.filter(
    (s) => s.words.length === 0 || s.words.some((w) => kept.has(w)),
  );
  segments.forEach((s, i) => {
    s.segment_id = i + 1;
    s.words = s.words.filter((w) => kept.has(w));
    s.words.forEach((w, j) => {
      w.word_id = words.length + 1;
      w.segment_id = i + 1;
      w.index_in_segment = j;
      words.push(w);
    });
  });
  return { ...parsed, segments, words };
}

/** `data` with every token that has a usable sound time moved onto it, or null when none has. A copy: the JSON is
 *  what the app cache holds and every later parse reads it again, so it is never changed here. The defaults for a
 *  token's stored times are those of {@link parseStoredTimes}. */
function onSoundClock(data: WhisperCppJson): WhisperCppJson | null {
  let moved = false;
  const transcription = (data.transcription ?? []).map((seg) => {
    const segFrom = seg.offsets?.from ?? 0;
    const tokens = seg.tokens?.map((tok) => {
      if (isSpecialToken(tok.text ?? "")) return tok;
      const from = tok.offsets?.from ?? segFrom;
      const at = tokenOnSound({ from, to: tok.offsets?.to ?? from }, tok.t_dtw);
      if (!at) return tok;
      moved = true;
      return { ...tok, offsets: at };
    });
    return tokens ? { ...seg, tokens } : seg;
  });
  return moved ? { ...data, transcription } : null;
}

/** The words of a transcript parsed from times that moved with the sound, put in order and given their segments'
 *  bounds (the rules are in speechWordTimes.ts). Changes `parsed`, which the caller has just made.
 *
 *  `bounds` says how a segment follows its words: "follow" (the engine's own word times, `-dtw`) only ever moves a
 *  segment's start later and its end later, onto its words (`segmentFollowsWords`); "own" (a transcript the voice filter
 *  heard) makes them exactly its first word's start and its last word's end, because the engine's own segment times are
 *  interpolated across the stretches the filter cut and can run tens of seconds past the voice. A segment with no word
 *  keeps the times it was stored with either way. */
function settleTranscript(
  parsed: ParsedTranscript,
  bounds: "follow" | "own" = "follow",
): ParsedTranscript {
  const spans = settleWords(
    parsed.words.map((w) => ({ start: w.start_seconds, end: w.end_seconds })),
  );
  parsed.words.forEach((w, i) => {
    w.start_seconds = spans[i].start;
    w.end_seconds = spans[i].end;
    w.start_timestamp = fmtTimestampPrecise(w.start_seconds);
    w.end_timestamp = fmtTimestampPrecise(w.end_seconds);
  });
  let duration = bounds === "own" ? 0 : parsed.duration_seconds;
  for (const seg of parsed.segments) {
    const stored = { start: seg.start_seconds, end: seg.end_seconds };
    const words = seg.words.map((w) => ({ start: w.start_seconds, end: w.end_seconds }));
    const at =
      bounds === "own" && words.length
        ? { start: words[0].start, end: words.reduce((end, w) => Math.max(end, w.end), 0) }
        : segmentFollowsWords(stored, words);
    seg.start_seconds = at.start;
    seg.end_seconds = at.end;
    seg.start_timestamp = fmtTimestamp(at.start);
    seg.end_timestamp = fmtTimestamp(at.end);
    duration = Math.max(duration, at.end);
  }
  parsed.duration_seconds = duration;
  return parsed;
}

/** The transcript of whisper's JSON read for the times it stores, as 0.27.0 read every JSON. */
function parseStoredTimes(data: WhisperCppJson): ParsedTranscript {
  const trans = data.transcription ?? [];
  const language = data.result?.language ?? null;
  const segments: SegPayload[] = [];
  const words: WordPayload[] = [];
  let segId = 0;
  let maxEndMs = 0;

  for (const seg of trans) {
    const segText = (seg.text ?? "").trim();
    if (!segText) continue;
    segId += 1;
    const segFrom = seg.offsets?.from ?? 0;
    const segTo = seg.offsets?.to ?? 0;
    maxEndMs = Math.max(maxEndMs, segTo);
    const segStart = segFrom / 1000;
    const segEnd = segTo / 1000;
    const segWords: WordPayload[] = [];
    const pushWord = (text: string, fromMs: number, toMs: number, ps: number[]): void => {
      const w: WordPayload = {
        word_id: words.length + 1,
        segment_id: segId,
        index_in_segment: segWords.length,
        word: text,
        start_seconds: fromMs / 1000,
        end_seconds: toMs / 1000,
        start_timestamp: fmtTimestampPrecise(fromMs / 1000),
        end_timestamp: fmtTimestampPrecise(toMs / 1000),
        probability: ps.length ? ps.reduce((a, b) => a + b, 0) / ps.length : 0,
      };
      segWords.push(w);
      words.push(w);
    };

    // An annotation is split over several BPE tokens ("(", "e", "erie", " music", ")"), so it is
    // found in the segment's joined token text and each token keeps only its characters outside.
    const toks = (seg.tokens ?? []).filter((t) => !isSpecialToken(t.text ?? ""));
    const mask = annotationMask(toks.map((t) => t.text ?? "").join(""));
    let at = 0;
    // `residue`: the word began where an annotation ended, inside one token, so it counts only if
    // it says something ("[Music]." leaves a bare ".").
    let cur: { text: string; pieces: Piece[]; residue: boolean } | null = null;
    const flush = (): void => {
      if (!cur) return;
      const wt = cur.text.trim();
      if (wt && (!cur.residue || SAID.test(wt))) {
        const cut = UNSPACED_CHAR.test(wt) ? cutWords(cur.text, cur.pieces) : null;
        if (cut) for (const w of cut) pushWord(w.text, w.from, w.to, w.ps);
        else {
          const { pieces } = cur;
          const ps = pieces.filter((p) => p.p !== undefined).map((p) => p.p as number);
          pushWord(wt, pieces[0].from, pieces[pieces.length - 1].to, ps);
        }
      }
      cur = null;
    };

    for (const tok of toks) {
      const raw = tok.text ?? "";
      let tt = "";
      for (let i = 0; i < raw.length; i++) if (!mask[at + i]) tt += raw[i];
      const opensMasked = mask[at] === true; // blank tokens were filtered: `raw` is never empty
      at += raw.length;
      // Nothing said in this piece: an annotation, or the space before one. Either ends a word,
      // and lends its time to none.
      if (tt.trim() === "") {
        flush();
        continue;
      }
      const from = tok.offsets?.from ?? segFrom;
      const to = tok.offsets?.to ?? from;
      const p = tok.p ?? undefined;
      if (opensMasked || /^\s/.test(tt) || cur === null) {
        flush();
        cur = { text: tt, pieces: [{ at: 0, end: tt.length, from, to, p }], residue: opensMasked };
      } else {
        cur.pieces.push({ at: cur.text.length, end: cur.text.length + tt.length, from, to, p });
        cur.text += tt;
      }
    }
    flush();

    // No token data at all -> the segment's speech is a single word. A segment whose tokens were
    // all annotation has none.
    if (toks.length === 0) {
      const said = segText.replace(ANNOTATION, " ").replace(/\s+/g, " ").trim();
      if (SAID.test(said)) pushWord(said, segFrom, segTo, []);
    }

    segments.push({
      segment_id: segId,
      start_seconds: segStart,
      end_seconds: segEnd,
      start_timestamp: fmtTimestamp(segStart),
      end_timestamp: fmtTimestamp(segEnd),
      text: segText,
      words: segWords,
    });
  }
  return { language, duration_seconds: maxEndMs / 1000, segments, words };
}

interface InstalledModel {
  path: string;
  downloaded: boolean;
}

/** One in-flight install of one pinned model, shared by everything waiting for it.
 *
 *  It owns its OWN cancellation. A caller's signal must never reach the download: the background
 *  indexer and a user's caption request wait on the SAME promise, so a project switch cancelling
 *  the indexer used to cancel the user's request with it — and tell them THEY cancelled. A download
 *  that has begun is the person's, not its first asker's: it goes on when its last waiter leaves (it
 *  is fetched once, and a look stopped while it was coming took it from the indexer job asking for it
 *  in the same moment), and only the person's Cancel on the progress line stops it. One still queued
 *  behind another download is never started once nobody waits for it.
 *
 *  It is the only writer of its part file: it starts only after every install made before it has ended
 *  ({@link installsUnderWay}), a stopped one that may still be writing included. */
class ModelInstall {
  readonly ac = new AbortController();
  readonly promise: Promise<InstalledModel>;
  waiters = 0;
  settled = false;
  /** The download itself has started (it was not, or is no longer, queued behind another download). */
  begun = false;
  received = 0;
  /** The bytes the part file already held when the first attempt began; null before it. */
  startedWith: number | null = null;
  /** Another model file was already whole on this PC when this one began, so the download is a second one and says
   *  so (the words about "the first time you start the app" are untrue of it). Read off the disk beside the
   *  download, so false until it is known. */
  again = false;

  constructor(
    readonly total: number,
    run: (self: ModelInstall) => Promise<InstalledModel>,
    onSettled: () => void,
  ) {
    this.promise = run(this).finally(() => {
      this.settled = true;
      onSettled();
    });
  }
}

/** The install a request for each file joins. */
const modelDownloads = new Map<string, ModelInstall>();
/** How many times the person has pressed Cancel on the model's download. Work carries the count from when it was asked
 *  for ({@link askedNow}): work asked for before a Cancel is stopped by it wherever it needs the download, whatever it
 *  joined on the way; work asked for after it is not ({@link ensureWhisperModel}). */
let modelCancels = 0;

/** `ctx`, stamped with when its work was asked for: the Cancels pressed by then. Taken once, at the ask (a request for
 *  words, a look, the launch's download); a stamp the work already carries is kept, so a retry, a join or a hand-over
 *  inside it is the same ask. */
export function askedNow(ctx: ClientToolContext): ClientToolContext {
  return ctx.asked === undefined ? { ...ctx, asked: modelCancels } : ctx;
}
/** Every install that has not ended, of any file, whether a request can still join it or not: one the person stopped
 *  may still be writing its part (a write under way is not taken back), and only its end says it is done. A new install
 *  starts after all of them, so no two downloads ever write at once, and never two to one part file. */
const installsUnderWay = new Set<ModelInstall>();

/** A waiter of a shared download left it (its own signal ended), while the download goes on for whoever else needs it.
 *  It reads exactly as the failure such a waiter was always told (what consumers of this text match on); only its class
 *  tells a request that rode this waiter's run that nothing failed: it asks again, and joins the download itself. A run
 *  a Cancel ended is told to every request that rode it the same way ({@link ridden}): its own ask decides. */
class LeftTheDownload extends TranscriptionFailure {
  constructor(message: string) {
    super("model_unavailable", message);
  }
}

/** The person's Cancel stopped the download this request waited for, or came after it was asked for, while it still
 *  needed the model ({@link ensureWhisperModel}). It reads as the download's own words; its class tells a request that
 *  rode the run it ended to ask again ({@link ridden}), and its own ask decides whether that Cancel was pressed on it. */
class DownloadCancelled extends TranscriptionFailure {
  constructor(message: string, cause?: unknown) {
    super("model_unavailable", message, { cause });
  }
}

/** Wait for a shared install under THIS caller's cancellation, without imposing it on the others. */
function joinDownload(dl: ModelInstall, signal: AbortSignal | undefined): Promise<InstalledModel> {
  dl.waiters += 1;
  let left = false;
  const depart = (): void => {
    if (left) return;
    left = true;
    dl.waiters -= 1;
    // A download under way goes on without waiters (ModelInstall); one still queued is not started for nobody.
    if (dl.waiters === 0 && !dl.settled && !dl.begun) dl.ac.abort();
  };
  return new Promise<InstalledModel>((resolve, reject) => {
    const onAbort = (): void => {
      const got = dl.received;
      depart();
      reject(new LeftTheDownload(modelCancelledMessage(got, dl.total)));
    };
    // Observed unconditionally, even by a caller that has already gone: an unwatched shared
    // rejection surfaces as an unhandled promise rejection and kills the app in dev.
    dl.promise.then(
      (v) => {
        signal?.removeEventListener("abort", onAbort);
        depart();
        resolve(v);
      },
      (e: unknown) => {
        signal?.removeEventListener("abort", onAbort);
        depart();
        const failure = e instanceof Error ? e : new Error(String(e));
        // A stopped install that this waiter had not left was stopped by the person's Cancel: one is stopped otherwise
        // only once nobody waits for it.
        reject(dl.ac.signal.aborted ? new DownloadCancelled(failure.message, failure) : failure);
      },
    );
    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener("abort", onAbort);
  });
}

/** What a stopped download says. It names the thing, its size, how far it got, and that the
 *  bytes survive — "transcription cancelled" said none of that, and no transcription had begun. */
export function modelCancelledMessage(received: number, total: number): string {
  return (
    `speech model download cancelled at ${percent(received, total)}% of ${megabytes(total)} MB — ` +
    `the part already downloaded is kept and resumes next time`
  );
}

/** Bytes between progress reports: ~116 updates across the model, cheap enough to publish from
 *  the read loop and often enough that the percentage visibly moves. */
const PROGRESS_STEP = 4 * 1024 * 1024;

/** Where a download of the model file at `path` keeps what it has fetched until it is whole. */
function partOf(path: string, spec: WhisperModelSpec): string {
  // Keyed by the CONTENT, not just the model name: `ggml-small.bin` keeps its path across
  // revisions, so a part left by the previous pinned build would otherwise be resumed into the
  // new one and fail its checksum — a guaranteed wasted download for every user on a bump.
  return `${path}.${spec.sha256.slice(0, 12)}.part`;
}

/** The bytes a stopped download of the model file at `path` kept on this PC, which the next one resumes from. */
async function keptPart(
  ctx: ClientToolContext,
  path: string,
  spec: WhisperModelSpec,
): Promise<number> {
  const size = await ctx.store.byteSize(partOf(path, spec)).catch(() => null);
  return size !== null && size > 0 && size < spec.bytes ? size : 0;
}

async function validModel(
  ctx: ClientToolContext,
  path: string,
  spec: WhisperModelSpec,
): Promise<boolean> {
  if (!(await ctx.store.exists(path))) return false;
  const size = await ctx.store.byteSize(path);
  if (size !== spec.bytes) return false;
  const marker = `${path}.verified.json`;
  if (await ctx.store.exists(marker)) {
    try {
      const verified = JSON.parse(await ctx.store.readText(marker)) as {
        bytes?: number;
        sha256?: string;
      };
      if (verified.bytes === spec.bytes && verified.sha256 === spec.sha256) {
        return true;
      }
    } catch {
      /* stale/corrupt marker: verify the real file below */
    }
  }
  const probe = await ctx.store.probeMedia(path, 0);
  if (!probe || probe.size !== spec.bytes || probe.sha256 !== spec.sha256) return false;
  await ctx.store.writeText(marker, JSON.stringify({ bytes: spec.bytes, sha256: spec.sha256 }));
  return true;
}

/** Ensure the pinned ggml model is present in app-data. The response is streamed into a
 * temporary sibling, verified natively, and atomically promoted, so the webview never holds
 * the 465 MiB model and an interrupted download is never mistaken for a complete cache hit.
 * An interrupted download RESUMES: the partial file survives, and only bytes proven wrong
 * (bad checksum, wrong length, a server that ignored our Range) are thrown away. */
export async function ensureWhisperModel(
  ctx: ClientToolContext,
  size: string = DEFAULT_MODEL,
  fetchImpl: typeof fetch = globalThis.fetch,
  injectedSpec?: WhisperModelSpec,
): Promise<{ path: string; downloaded: boolean }> {
  const spec = injectedSpec ?? WHISPER_MODELS[size];
  if (!spec) throw new Error(`unsupported whisper model '${size}'`);
  const path = whisperModelPath(ctx.store.projectDir, size, spec.file);
  const asked = ctx.asked ?? modelCancels;
  if (await validModel(ctx, path, spec)) return { path, downloaded: false };
  const key = `${path}\u0000${spec.sha256}`;
  // The one place the stamp of an ask is compared (art-daddy/backlog#987). The person pressed Cancel after this work was
  // asked for, and it needs the download: whatever it rode or joined on its way here, it ends, in the download's own
  // words, with what the download kept for next time. Not the words of a waiter that left (LeftTheDownload): runWhisper
  // asks again on those. Work asked for after the Cancel goes on, and starts or joins the download.
  if (modelCancels !== asked) {
    const kept = Math.max(modelDownloads.get(key)?.received ?? 0, await keptPart(ctx, path, spec));
    throw new DownloadCancelled(modelCancelledMessage(kept, spec.bytes));
  }
  if (!fetchImpl) throw new Error("no network available to download the whisper model");
  if (!ctx.store.canStreamDownload) {
    throw new Error("this platform cannot stream and atomically install the whisper model");
  }
  // Somebody needs the model and it is not here: a Cancel the person pressed earlier is over.
  clearModelDecline();
  const existing = modelDownloads.get(key);
  // One the person stopped that is still ending is not joined: its end is not this request's. This request gets a
  // download of its own after it, which goes on from the part it kept (or finds the model, if the stopped one was
  // already putting it in place).
  if (existing && !existing.ac.signal.aborted) return joinDownload(existing, ctx.signal);

  const policy = downloadPolicy;
  // One writer at a time: a new install starts when every install not yet ended has ended, however it ended. That is
  // another file's download (the one progress line, its Cancel and its failure card belong to the download under way;
  // one Cancel ends them all), and a stopped download of this file, which may still be writing its part.
  const ahead = [...installsUnderWay];
  const install: ModelInstall = new ModelInstall(
    spec.bytes,
    (self) => {
      const start = (): Promise<InstalledModel> => {
        // Stopped while it was queued (its last waiter left, or the person pressed Cancel): it is never started.
        if (self.ac.signal.aborted)
          return Promise.reject(new Error(modelCancelledMessage(self.received, self.total)));
        self.begun = true;
        return downloadModel(ctx, path, size, spec, fetchImpl, self, policy);
      };
      if (ahead.length === 0) return start();
      // What it waited for may have put this very file in place: a Cancel does not stop a download that is past its
      // checksum and being moved into place.
      return afterTheOthers(ahead, self).then(async (): Promise<InstalledModel> =>
        (await validModel(ctx, path, spec)) ? { path, downloaded: false } : start(),
      );
    },
    () => {
      installsUnderWay.delete(install);
      // The next request's install takes the key of a stopped one that is still ending (above).
      if (modelDownloads.get(key) === install) modelDownloads.delete(key);
    },
  );
  installsUnderWay.add(install);
  modelDownloads.set(key, install);
  return joinDownload(install, ctx.signal);
}

/** Wait until every install in `ahead` has ended, however it ended, or until `self` is cancelled first: then at once,
 *  in the download's own words for a Cancel. Nothing is shown and nobody is asked for anything meanwhile. */
function afterTheOthers(ahead: readonly ModelInstall[], self: ModelInstall): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const signal = self.ac.signal;
    const cancelled = (): void =>
      reject(new Error(modelCancelledMessage(self.received, self.total)));
    if (signal.aborted) return cancelled();
    signal.addEventListener("abort", cancelled, { once: true });
    void Promise.allSettled(ahead.map((other) => other.promise)).then(() => {
      signal.removeEventListener("abort", cancelled);
      resolve();
    });
  });
}

/** Stop the speech model's download now, whoever is waiting for it: the person pressed Cancel.
 *  What has been downloaded stays, and the next request resumes from it. Whoever was waiting is
 *  told the download was cancelled, in the words {@link modelCancelledMessage} uses. */
export function cancelModelDownload(): void {
  modelCancels++;
  // Remembered, so that the launch prefetch does not start it again behind his back (modelDecline.ts).
  declineModel();
  for (const install of installsUnderWay) install.ac.abort();
}

/** Tests only: no download is under way, whatever a test left running (a waiting one is cancelled with it). */
export function __resetModelDownloads(): void {
  for (const install of installsUnderWay) install.ac.abort();
  installsUnderWay.clear();
  modelDownloads.clear();
  modelCancels = 0;
}

/** What a download left on this PC for later, in closed words: never a path, a name or an address. */
function recordModelFact(fact: Omit<ModelFact, "at">): void {
  recordFact("model_download", { ...fact, at: Date.now() });
}

/** Which of the places asked for this download a fact names: the compiled-in one, or the Nth extra one. */
function sourceWord(origins: readonly string[], origin: string): NonNullable<ModelFact["source"]> {
  const i = origins.indexOf(origin);
  return i <= 0 ? "primary" : i === 1 ? "extra_1" : i === 2 ? "extra_2" : "extra_3";
}

async function downloadModel(
  ctx: ClientToolContext,
  path: string,
  size: string,
  spec: WhisperModelSpec,
  fetchImpl: typeof fetch,
  self: ModelInstall,
  policy: DownloadPolicy,
): Promise<InstalledModel> {
  const tmp = partOf(path, spec);
  const marker = `${path}.verified.json`;
  const signal = self.ac.signal;
  const pinned = { file: modelFileName(size, spec.file), revision: spec.revision };
  const finishActivity = beginSessionActivity("whisper-model-download");
  // The pill's Cancel stops this install, whoever is waiting for it.
  setModelDownloadCancel(cancelModelDownload);
  // Whether this is a second model file is read off the disk beside the download and told to the screens when it is
  // known: the first request never waits for the words on them. The file being downloaded is not asked about.
  let over = false;
  void installedModels(ctx, size).then(
    (here) => {
      self.again = here.length > 0;
      if (!over) setModelDownloadAgain(self.again);
    },
    () => undefined,
  );
  const began = Date.now();
  const seconds = (): number => (Date.now() - began) / 1000;
  const fetched = (): number => Math.max(0, self.received - (self.startedWith ?? 0));
  recordModelFact({ event: "download_started" });
  // Why this download failed, if it does. Set where each failure is thrown, never read back from its words.
  let reason: ModelFailureKind = "unknown";
  let made = 0;
  let source: NonNullable<ModelFact["source"]> = "primary";
  let failure: ModelFailureKind | null = null;
  try {
    // Only bytes we can PROVE are wrong are thrown away (see transferModel). A cancellation or a
    // dropped connection leaves a perfectly good prefix, and discarding it is what made the user
    // restart from zero.
    const attempts = policy.backoffMs.length + 1;
    let last: AttemptFailure | null = null;
    /** Origins that sent something they should not have: asked again, they would only do it again. */
    const refused = new Set<string>();
    for (let attempt = 0; attempt < attempts; attempt++) {
      // A refusal moves on to the next origin at once; anything else waits its turn first.
      if (attempt > 0 && last?.fate !== "next-origin")
        await pause(policy.backoffMs[attempt - 1], signal, () =>
          modelCancelledMessage(self.received, spec.bytes),
        );
      // The places are worked out for EVERY attempt: an answer from the server that comes after the download
      // began (the launch prefetch starts before the first answer) is used by the next attempt.
      const origins = modelOrigins(pinned, [
        ...(spec.mirrors ?? []),
        ...remotePlacesFor(pinned, speechModelSources()),
      ]);
      const open = origins.filter((o) => !refused.has(o));
      if (open.length === 0) break; // every origin has refused
      const origin = open[attempt % open.length];
      source = sourceWord(origins, origin);
      made++;
      try {
        await transferModel(ctx, tmp, spec, origin, fetchImpl, self, policy);
        last = null;
        break;
      } catch (e) {
        reason = e instanceof AttemptFailure ? e.kind : "unknown";
        if (signal.aborted || !(e instanceof AttemptFailure) || e.fate === "fatal") throw e;
        last = e;
        if (e.fate === "next-origin") refused.add(origin);
      }
    }
    if (last) {
      reportModelDownloadFailure(last.message);
      throw made === 1 ? last : new Error(`${last.message} (after ${made} attempts)`);
    }
    if (signal.aborted) throw new Error(modelCancelledMessage(self.received, spec.bytes));
    // From here on only the disk can let it down.
    reason = "disk_write";
    if (await ctx.store.exists(path)) await ctx.store.remove(path);
    await ctx.store.remove(marker).catch(() => undefined);
    await ctx.store.rename(tmp, path);
    await ctx.store
      .writeText(marker, JSON.stringify({ bytes: spec.bytes, sha256: spec.sha256 }))
      .catch(() => undefined);
    recordModelFact({
      event: "download_finished",
      source,
      attempts: made,
      seconds: seconds(),
      bytes: fetched(),
    });
    return { path, downloaded: true };
  } catch (e) {
    if (signal.aborted) {
      recordModelFact({ event: "download_cancelled", attempts: made, seconds: seconds() });
    } else {
      recordModelFact({
        event: "download_failed",
        source,
        attempts: made,
        seconds: seconds(),
        bytes: fetched(),
        reason,
      });
      failure = reason;
    }
    throw e;
  } finally {
    over = true;
    clearModelDownload();
    finishActivity();
    // After the progress is cleared: the card replaces the pill, never sits beside it. It remembers which file it is
    // about, so that its Retry asks for that file.
    if (failure !== null) setModelDownloadFailure(failure, size);
  }
}

/** How patient a download is with an origin that fails or goes quiet. */
export interface DownloadPolicy {
  /** An attempt that receives nothing for this long (ms) is ended and counted as failed. */
  stallMs: number;
  /** The waits (ms) between attempts: there is one more attempt than there are waits. */
  backoffMs: readonly number[];
}

/** What the app does: quiet for 30 s is a stall, and a download that fails is tried again after 2,
 *  10 and 30 s, from where it stopped, on the next origin when there is one. */
export const PATIENT_DOWNLOAD: DownloadPolicy = {
  stallMs: 30_000,
  backoffMs: [2_000, 10_000, 30_000],
};

/** One attempt and no clock: a download as it was before it was patient. */
export const SINGLE_ATTEMPT: DownloadPolicy = { stallMs: Infinity, backoffMs: [] };

let downloadPolicy: DownloadPolicy = PATIENT_DOWNLOAD;

/** Tests only: how patient the next downloads are. */
export function __setDownloadPolicy(policy: DownloadPolicy): void {
  downloadPolicy = policy;
}

/** What to do about an attempt that did not finish. `retry`: the origin or the connection let us
 *  down, so wait and try again. `next-origin`: this origin sent something it should not have, so
 *  try another without waiting. `fatal`: nothing another attempt could do changes it. `kind` is
 *  what went wrong, in the closed words the card and the local record use; each throw site says it. */
class AttemptFailure extends Error {
  constructor(
    message: string,
    readonly fate: "retry" | "next-origin" | "fatal",
    readonly kind: ModelFailureKind,
  ) {
    super(message);
    this.name = "AttemptFailure";
  }
}

/** One app_error per kind of failure per session; only the reason leaves the machine. */
const reportedDownloadFailures = new Set<string>();
function reportModelDownloadFailure(reason: string): void {
  const why = scrubPrivateText(reason);
  const kind = why.replace(/\d+/g, "N").slice(0, 100);
  if (reportedDownloadFailures.has(kind)) return;
  reportedDownloadFailures.add(kind);
  reportAppError(`speech_model_download_failed: ${why.slice(0, 160)}`);
}

/** Wait `ms`, or end at once with `message()` when the install is cancelled. */
async function pause(ms: number, signal: AbortSignal, message: () => string): Promise<void> {
  if (signal.aborted) throw new Error(message());
  await new Promise<void>((resolve) => {
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
    function done(): void {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
  });
  if (signal.aborted) throw new Error(message());
}

/** One attempt to bring the part file up to the whole model from `url`, continuing from what is on
 *  disk. Returns when the part holds the pinned bytes, checksum verified. Proven-wrong bytes
 *  (a server that ignored Range, a wrong length, a bad checksum) are removed so the next attempt
 *  starts clean; everything else is a good prefix and is kept. */
async function transferModel(
  ctx: ClientToolContext,
  tmp: string,
  spec: WhisperModelSpec,
  url: string,
  fetchImpl: typeof fetch,
  self: ModelInstall,
  policy: DownloadPolicy,
): Promise<void> {
  const signal = self.ac.signal;
  // This attempt's own cancellation: the install's, and the stall clock's.
  const attemptAc = new AbortController();
  const stop = (): void => attemptAc.abort();
  signal.addEventListener("abort", stop, { once: true });
  const discard = async (): Promise<void> => {
    await ctx.store.remove(tmp).catch(() => undefined);
  };
  /** `p`, unless the install is cancelled (at once, whatever the origin does with its connection) or
   *  nothing happens for the policy's stall time: then this attempt is ended. */
  const unlessStalled = <T>(p: Promise<T>, what: string): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      const timer = Number.isFinite(policy.stallMs)
        ? setTimeout(() => {
            attemptAc.abort();
            reject(
              new AttemptFailure(
                `whisper model download stalled: ${what} for ${policy.stallMs / 1000} s`,
                "retry",
                "stalled",
              ),
            );
          }, policy.stallMs)
        : undefined;
      const onCancel = (): void => {
        clearTimeout(timer);
        reject(new Error(modelCancelledMessage(self.received, spec.bytes)));
      };
      if (signal.aborted) return onCancel();
      signal.addEventListener("abort", onCancel, { once: true });
      const settled = (): void => {
        clearTimeout(timer);
        signal.removeEventListener("abort", onCancel);
      };
      p.then(
        (v) => (settled(), resolve(v)),
        (e: unknown) => (settled(), reject(e)),
      );
    });
  try {
    let have = (await ctx.store.byteSize(tmp)) ?? 0;
    if (have < 0 || have >= spec.bytes) {
      await discard();
      have = 0;
    }
    // Shown from the moment the download is asked for, not from the first byte: an origin that
    // never answers is a download stuck at 0%, and nothing on screen said it had started.
    reportModelDownload(have, spec.bytes, self.again);
    self.received = have;
    self.startedWith ??= have;
    let resp: Response;
    try {
      resp = await unlessStalled(
        fetchImpl(url, {
          signal: attemptAc.signal,
          headers: have > 0 ? { Range: `bytes=${have}-` } : undefined,
        }),
        "no answer",
      );
    } catch (e) {
      if (signal.aborted) throw new Error(modelCancelledMessage(have, spec.bytes));
      if (e instanceof AttemptFailure) throw e;
      throw new AttemptFailure(`whisper model download failed: ${String(e)}`, "retry", "network");
    }
    if (resp.status === 416) {
      // Our part is at or past the end of the file the server holds, so it is not this model.
      await discard();
      throw new AttemptFailure(
        "whisper model download could not resume from the partial file",
        "retry",
        "cannot_resume",
      );
    }
    if (!resp.ok) {
      const kind = kindOfHttpStatus(resp.status);
      throw new AttemptFailure(
        `whisper model download failed: HTTP ${resp.status}`,
        kind === "server_busy" ? "retry" : "next-origin",
        kind,
      );
    }
    if (!resp.body) {
      throw new AttemptFailure(
        "whisper model download cannot be streamed",
        "fatal",
        "cannot_stream",
      );
    }
    // A server that ignores Range answers 200 with the WHOLE file. Appending that to what we
    // already had would concatenate two copies and leave the checksum as the only thing between
    // the user and a doubled file — start the part over rather than trust the length check.
    if (have > 0 && resp.status !== 206) {
      await discard();
      have = 0;
    }
    const declaredHeader = resp.headers.get("content-length");
    const declared = declaredHeader === null ? null : Number(declaredHeader);
    const remaining = spec.bytes - have;
    if (declared !== null && Number.isFinite(declared) && declared !== remaining) {
      await discard();
      throw new AttemptFailure(
        `whisper model size mismatch: expected ${remaining}, server sent ${declared}`,
        "next-origin",
        "size_mismatch",
      );
    }

    const reader = resp.body.getReader();
    let received = have;
    let published = -1;
    const publish = (): void => {
      if (received === published) return;
      published = received;
      self.received = received;
      reportModelDownload(received, spec.bytes, self.again);
    };
    publish();
    let completed = false;
    try {
      for (;;) {
        let chunk: ReadableStreamReadResult<Uint8Array>;
        try {
          chunk = await unlessStalled(reader.read(), "no data");
        } catch (e) {
          if (signal.aborted) throw new Error(modelCancelledMessage(received, spec.bytes));
          if (e instanceof AttemptFailure) throw e;
          throw new AttemptFailure(
            `whisper model download failed: ${String(e)}`,
            "retry",
            "network",
          );
        }
        const { done, value } = chunk;
        if (done) break;
        if (signal.aborted) throw new Error(modelCancelledMessage(received, spec.bytes));
        if (received + value.length > spec.bytes) {
          await discard();
          throw new AttemptFailure(
            `whisper model exceeded expected size ${spec.bytes}`,
            "next-origin",
            "size_mismatch",
          );
        }
        // `received` tracks what is ON DISK, so a failed append cannot inflate it: the next
        // attempt re-reads the file's real size anyway, which keeps resume self-correcting.
        let written: boolean;
        try {
          written = await ctx.store.appendBytes(tmp, value);
        } catch {
          // A disk that is full or refuses the write throws. What it says may name a folder of this PC, and
          // this text reaches the assistant: the kind says what happened.
          written = false;
        }
        if (!written) {
          if (signal.aborted) throw new Error(modelCancelledMessage(received, spec.bytes));
          throw new AttemptFailure(
            "whisper model download stopped before it could be written",
            "fatal",
            "disk_write",
          );
        }
        received += value.length;
        self.received = received;
        if (received - published >= PROGRESS_STEP || received === spec.bytes) publish();
      }
      completed = true;
    } finally {
      if (!completed) await reader.cancel().catch(() => undefined);
      reader.releaseLock();
    }
    if (signal.aborted) throw new Error(modelCancelledMessage(received, spec.bytes));
    if (received !== spec.bytes) {
      // Truncated, not wrong: keep the prefix so the next attempt picks up where this stopped.
      throw new AttemptFailure(
        `whisper model was incomplete: expected ${spec.bytes}, received ${received}`,
        "retry",
        "incomplete",
      );
    }
    const probe = await ctx.store.probeMedia(tmp, 0);
    if (!probe || probe.size !== spec.bytes || probe.sha256 !== spec.sha256) {
      await discard(); // proven wrong; resuming these bytes would never converge
      throw new AttemptFailure(
        "whisper model failed checksum validation",
        "next-origin",
        "damaged",
      );
    }
  } finally {
    signal.removeEventListener("abort", stop);
  }
}

/** Run the whisper pipeline (ensure model -> ffmpeg 16 kHz mono WAV -> whisper-cli
 *  JSON -> parse) and return the parsed transcript. Cached on disk by (src, size),
 *  so a repeat call (e.g. inspect_media after transcribe, or two inspects of the
 *  same clip) reuses the WAV + JSON. Throws a descriptive Error on any step
 *  failure. Shared by the transcribe tool and inspect_media. */
/** A window of SOURCE SECONDS to bound the work. Absent = the whole file. */
export interface TranscribeWindow {
  start?: number | null;
  end?: number | null;
  /** How long the whole file is, where the caller knows: whether it is long enough to be heard in parts goes by it. It
   *  bounds nothing, and it is not in the key. */
  length?: number | null;
}

/** whisper defaults to 4 threads whatever the machine has. Leave a couple of cores for the
 *  UI and ffmpeg, and stop at 8 — the decoder scales poorly past that. */
function whisperThreads(): string {
  const cores = Number(globalThis.navigator?.hardwareConcurrency) || 4;
  return String(Math.max(1, Math.min(8, cores - 2)));
}

/** The cache-key suffix that keeps a windowed transcript from ever being served as a full one
 *  ("" for the whole file), and the window it names: in seconds, as its audio is cut, and in the milliseconds of the
 *  key. A window is transcribed from its own extracted audio (see runWhisper),
 *  so whisper itself is never given `-ot`/`-d`. */
function windowArgs(w?: TranscribeWindow | null): {
  key: string;
  start: number;
  end: number | null;
  from: number;
  to: number | null;
} {
  const start = Math.max(0, Number(w?.start) || 0);
  const rawEnd = Number(w?.end);
  const end = Number.isFinite(rawEnd) && rawEnd > start ? rawEnd : null;
  const from = Math.floor(start * 1000);
  const to = end === null ? null : Math.ceil(end * 1000);
  const key = !start && end === null ? "" : `|w${from}-${to ?? ""}`;
  return { key, start, end, from, to };
}

/** One run per output path. Whisper is minutes long and BOTH the background indexer and
 *  inspect_media ask for the same file: without this the second caller sees "no transcript
 *  yet", starts its own, and the machine grinds two identical 20-minute jobs at once. */
const inflight = new Map<string, Promise<unknown>>();
function once<T>(key: string, run: () => Promise<T>): Promise<T> {
  const existing = inflight.get(key) as Promise<T> | undefined;
  if (existing) return existing;
  const started = run().finally(() => inflight.delete(key));
  inflight.set(key, started);
  return started;
}

/** Let a request for `key` join `running`, a run this page did not start (adopted after a crash of
 *  the page, 4i), exactly as {@link once} lets it join one it did. */
function joinable<T>(key: string, running: Promise<T>): void {
  const tracked = running.finally(() => inflight.delete(key));
  tracked.catch(() => undefined);
  inflight.set(key, tracked);
}

/** `running`, a run another request started, as a request that rode it is told its end. A run a Cancel of the model's
 *  download ended is no answer to its riders: each asks again (LeftTheDownload) with the stamp of its own ask, and
 *  {@link ensureWhisperModel} decides: one asked for before that Cancel ends there, one asked for after it gets its
 *  words. Nothing is decided here, so when a request joined does not matter. */
function ridden<T>(running: Promise<T>): Promise<T> {
  return running.catch((e: unknown) => {
    throw e instanceof DownloadCancelled ? new LeftTheDownload(e.message) : e;
  });
}

/** The key a request for a transcript joins a run by ({@link once}): the transcript's own key (or, for a file with no
 *  identity, its scratch name), and whether the voice filter may hear it when it was asked (the remote switch, the
 *  installer's model, the engine: `filterMayHear`). A request made with the switch off never joins a run that hears
 *  with the filter, nor one made with it on a run that does not. A run's meta carries the key it was asked by, so one
 *  adopted after a crash of the page is joined the same way. */
function joinKeyOf(base: string, filterOn: boolean): string {
  return filterOn ? `${base}\u0000voice-filter` : base;
}

// whisper.cpp wants 16 kHz mono PCM WAV. Bump the rev when the extract recipe changes.
const TRANSCODE_WAV_REV = 1;

/** Where the whole-file 16 kHz extract of the file `audioOf` names lives (whether or not it exists
 *  yet). `audioOf` is the file's identity where it has one, as for its transcript: a file changed
 *  in place gets new audio, never the extract of what it was. In the app's work folder, outside
 *  every project, so a run that outlives its project's close never writes into it (4i). */
function wavPathFor(ctx: ClientToolContext, audioOf: string, windowKey = ""): Promise<string> {
  return ctx.store.prepareWork(
    `transcribe/${shortHash(`${audioOf}|16k|r${TRANSCODE_WAV_REV}${windowKey}`)}.wav`,
  );
}

/** How many runs in this page hold each 16 kHz extract, and the removals still under way. */
const wavHolders = new Map<string, number>();
const wavRemovals = new Map<string, Promise<void>>();

/** Run `fn` holding the extracts `wavs`: each is deleted when the last run holding it ends, however
 *  it ends. Only a run that holds an extract reads it, so none is deleted from under a reader, and
 *  none outlives the runs that needed it (an 80-minute file's is 148 MB). */
async function holdingWavs<T>(
  io: { remove(path: string): Promise<void> },
  wavs: string[],
  fn: () => Promise<T>,
): Promise<T> {
  for (const w of wavs) wavHolders.set(w, (wavHolders.get(w) ?? 0) + 1);
  try {
    return await fn();
  } finally {
    const removals: Promise<void>[] = [];
    for (const w of wavs) {
      const left = (wavHolders.get(w) ?? 1) - 1;
      if (left > 0) {
        wavHolders.set(w, left);
        continue;
      }
      wavHolders.delete(w);
      const gone: Promise<void> = io
        .remove(w)
        .catch(() => undefined)
        .finally(() => {
          if (wavRemovals.get(w) === gone) wavRemovals.delete(w);
        });
      wavRemovals.set(w, gone);
      removals.push(gone);
    }
    await Promise.all(removals);
  }
}

/** Is the extract at `wav` on disk, once any removal of it already under way has finished? */
async function wavOnDisk(ctx: ClientToolContext, wav: string): Promise<boolean> {
  await wavRemovals.get(wav);
  return ctx.store.exists(wav);
}

/** Extract [start, end) seconds of `src`'s audio, or the whole of it, as whisper's 16 kHz WAV.
 *
 *  Written under a temporary name and renamed into place, so `exists(wav)` means COMPLETE. It was
 *  written straight to `wav`, and a window asked for while the whole file was still being extracted
 *  read the half-written file; a failed extraction also left one behind for the next call to reuse.
 *  Without rename (web) it writes in place, as before.
 *
 *  `onFileClock`: audio that begins later in the file than the window does is preceded by silence, as the export hears
 *  it. Without it every word of the window would be early by the gap, and two parts of one file would say some words
 *  twice where they meet.
 *
 *  `fromStart`: `src` is read from its start and the window is taken from what is decoded, without a seek. */
async function extractWav(
  ctx: ClientToolContext,
  src: string,
  wav: string,
  span?: { start: number; end: number | null; onFileClock?: boolean; fromStart?: boolean },
): Promise<string> {
  if (await wavOnDisk(ctx, wav)) return wav;
  return once(`wav\u0000${wav}`, async () => {
    const out = ctx.store.canRename ? wav.replace(/\.wav$/, `.${scratchToken()}.tmp.wav`) : wav;
    const seek: string[] = [];
    if (span && span.start > 0) seek.push("-ss", span.start.toFixed(3));
    if (span && span.end !== null) seek.push("-to", span.end.toFixed(3));
    const input = span?.fromStart ? ["-i", src, ...seek] : [...seek, "-i", src];
    const conv = await ctx.runner.run(
      "ffmpeg",
      [
        "-y",
        "-hide_banner",
        "-loglevel",
        "error",
        ...input,
        ...(span?.onFileClock ? ["-af", "aresample=first_pts=0"] : []),
        "-ar",
        "16000",
        "-ac",
        "1",
        "-c:a",
        "pcm_s16le",
        out,
      ],
      ctx.signal,
    );
    if (conv.code !== 0 || !(await ctx.store.exists(out))) {
      await ctx.store.remove(out).catch(() => undefined);
      if (ctx.signal?.aborted) throw new Error("transcription cancelled");
      throw new TranscriptionFailure(
        "audio_extraction_failed",
        `audio extraction failed (code=${conv.code}): ${stderrExcerpt(conv.stderr, 200)}`,
      );
    }
    if (out !== wav) await ctx.store.rename(out, wav);
    return wav;
  });
}

/** A name part unique to one extraction, so two never share a scratch file. */
let scratchSeq = 0;
function scratchToken(): string {
  scratchSeq = (scratchSeq + 1) % 1e6;
  return `${Date.now().toString(36)}${scratchSeq.toString(36)}`;
}

/** whisper's JSON for a window extracted on its own starts at 0; move every offset onto the
 *  SOURCE timeline, where `-ot` on the whole file would have put it. The engine's own word times
 *  (`t_dtw`, units of 10 ms, -1 where none was made) are on the window's clock too and move with them:
 *  left behind, every one of a window that starts 30 s in or later would be a whisper window away from its
 *  token, and an earlier one would be wrong by the window's start. So are the spans the voice filter heard voice in
 *  (speechVoiceFilter.ts), in ms: left behind, a window's stretches with no voice would be reported where its words
 *  are not. */
function shiftWhisperJson(data: WhisperCppJson, shiftMs: number): void {
  const move = (o?: { from?: number; to?: number }): void => {
    if (!o) return;
    if (typeof o.from === "number") o.from += shiftMs;
    if (typeof o.to === "number") o.to += shiftMs;
  };
  for (const seg of data.transcription ?? []) {
    move(seg.offsets);
    for (const tok of seg.tokens ?? []) {
      move(tok.offsets);
      if (typeof tok.t_dtw === "number" && tok.t_dtw >= 0) tok.t_dtw += shiftMs / 10;
    }
  }
  const spans = data.speech?.spans;
  if (Array.isArray(spans))
    for (const span of spans)
      if (Array.isArray(span))
        for (let i = 0; i < span.length; i++)
          if (typeof span[i] === "number") span[i] = (span[i] as number) + shiftMs;
}

/** The speech engine cannot run on this machine AT ALL (speechEngineStart.ts, engineCouldNotStart). Distinct from
 *  "this file failed": retrying it per asset just repeats the same refusal, so the caller must stop asking.
 *  `blocked`: Windows would not let it run (Smart App Control or another app control policy), which the person is
 *  told by name, because what they can do about it is not what they can do about a broken install. */
export class SpeechEngineUnavailableError extends TranscriptionFailure {
  readonly exitCode: number | null;
  readonly blocked: boolean;
  constructor(run: EngineExit) {
    const blocked = engineBlockedByWindows(run);
    super(
      "engine_unavailable",
      blocked
        ? `Windows blocked the speech engine (Smart App Control or another app control policy; ${howEngineEnded(run)}), so audio cannot be transcribed on this computer.`
        : `The speech engine could not start on this machine (${howEngineEnded(run)}), so audio cannot be transcribed.`,
      { expected: true },
    );
    this.name = "SpeechEngineUnavailableError";
    this.exitCode = run.code;
    this.blocked = blocked;
  }
}

/** Duck-typed on purpose: the background indexer resolves this through its dynamic module
 *  record, so an `instanceof` would drag desktop-only transcription into the main bundle. */
export function isSpeechEngineUnavailable(e: unknown): boolean {
  return e instanceof SpeechEngineUnavailableError;
}

/** A failed transcription as the model reads it: our own errors whole, since they lead with what
 *  happened, and the TAIL of anything else, where a subprocess puts its reason. */
export function transcriptionFailureText(e: unknown): string {
  return failureText(e);
}

/** The cache keys a transcription request reads: the full transcript's (which answers every
 *  window) and, for a windowed request, the window's own; both null when the file has no
 *  identity. One place, so a peek and a run can never disagree about what is cached. A request that names a language
 *  also has, in `detected`, the same two keys of the request that names none: what a run with the language detected kept
 *  answers it when the language the engine heard is the one it names ({@link firstCached}, art-daddy/backlog#150). */
async function transcriptKeys(
  ctx: ClientToolContext,
  src: string,
  size: string,
  language: string | undefined,
  window: TranscribeWindow | null | undefined,
): Promise<{
  lang: string;
  identity: string | null;
  full: string | null;
  out: string | null;
  /** The keys of this request with the language detected: null for a request that names no language (it never reads
   *  a transcript made in a named one), and for a file with no identity. */
  detected: { full: string; out: string } | null;
  win: ReturnType<typeof windowArgs>;
}> {
  const lang = whisperLanguage(language);
  const win = windowArgs(window);
  // Kept under the FILE, by identity, not under the path a project knows it by (4f): the same
  // bytes in another project, or moved and relinked, are not transcribed again, and a file
  // changed in place is. The language is part of the key, not just the arguments: keyed without
  // it, a Spanish request would be served the English transcript already made, forever. "auto"
  // is in the key too, so nothing made under whisper's English default is served as detected.
  const identity = await ctx.store.fileIdentity(src, ctx.libraryRow?.(src));
  const keyIn = (l: string): string => `whisper:${TRANSCRIPT_FORMAT}:${identity}:${size}:${l}`;
  const full = identity ? keyIn(lang) : null;
  const out = full && win.key ? `${full}${win.key}` : full;
  const auto = identity && lang !== "auto" ? keyIn("auto") : null;
  const detected = auto ? { full: auto, out: `${auto}${win.key}` } : null;
  return { lang, identity, full, out, detected, win };
}

/** Bump when what is stored under a transcript key changes meaning. v2: whisper runs with no
 *  carried context (-mc 0); a v1 transcript of a file with long silence can be blank after it. */
const TRANSCRIPT_FORMAT = "v2";
const TRANSCRIPTS = "transcripts";

/** Where the app cache keeps the whole-file transcript of `src` (namespace and key, the key null
 *  when the file has no identity), exactly as {@link runWhisper} and every peek compute it.
 *  Exported so a test can stand in for whisper by putting its output there. */
export async function transcriptCacheSlot(
  ctx: ClientToolContext,
  src: string,
  size: string = DEFAULT_MODEL,
  language?: string,
): Promise<{ namespace: string; key: string | null }> {
  return {
    namespace: TRANSCRIPTS,
    key: (await transcriptKeys(ctx, src, size, language, null)).full,
  };
}

/** whisper's JSON for `key` from the app cache, or null. */
async function cachedWhisper(
  ctx: ClientToolContext,
  key: string | null,
): Promise<WhisperCppJson | null> {
  if (!key) return null;
  const cache = await ctx.store.appCache();
  const data = cache ? await cache.get<WhisperCppJson>(TRANSCRIPTS, key) : null;
  return data && typeof data === "object" ? data : null;
}

/** A key a request reads, and, for one a run with the language detected kept, the language this request names: what is
 *  kept there answers it only when it is that language's ({@link answersIn}). */
interface ReadKey {
  key: string;
  heardAs?: string;
}

/** Where the words put together from the parts of a whole file are kept (keepWhole): apart from the file's own transcript,
 *  so that they are read only while files are heard in parts. */
const joinedKey = (full: string): string => voiceFilterCacheKey(`${full}|joined`);

/** The keys a request reads, in the order it reads them: this window's own transcript before the whole file's (which
 *  answers every window), each followed, for a request that names a language, by the same one made with the language
 *  detected. While the voice filter's switch is on, the ones made with the filter come first
 *  (speechVoiceFilter.ts, `voiceFilterCacheKey`), then the ones made without it, which are kept and still served (the
 *  owner's answer 5 of 1 Dec 2026). With the switch off only the ones made without it are read: that is what makes
 *  the switch a way back for transcripts already made.
 *
 *  A key says how its words were made: the window, how its audio was cut, and the language told. So no run replaces
 *  words made another way, and only words made as releases before parts make them are under the keys those read. The
 *  words of a window made while files are heard in parts ({@link partKey}) and the ones put together from parts
 *  ({@link joinedKey}) are read only while they are: after this window's own and before the whole file's, and last.
 *
 *  `part`: the window is a part to be joined to others (speechParts.ts). Its own transcript made as releases before parts
 *  made it will not do for that: it is not on the file's own clock. */
function readKeys(
  k: Awaited<ReturnType<typeof transcriptKeys>>,
  part?: Pick<PartOf, "told">,
): ReadKey[] {
  const own = (key: string | null): ReadKey[] => (key === null ? [] : [{ key }]);
  const heard = (key: string | undefined): ReadKey[] =>
    key === undefined ? [] : [{ key, heardAs: k.lang }];
  const windowed = k.win.key !== "";
  const released = part && windowed ? [] : [...own(k.out), ...heard(k.detected?.out)];
  const slots = part?.told && part.told !== k.lang ? [null, part.told] : [null];
  const parts =
    windowed && exportFlag("speech_in_parts")
      ? slots.flatMap((told) => [
          ...own(k.out && partKey(k.out, told)),
          ...heard(k.detected ? partKey(k.detected.out, told) : undefined),
        ])
      : [];
  const file = [...own(k.full), ...heard(k.detected?.full)];
  const filtered = exportFlag("speech_voice_filter")
    ? [...released, ...parts, ...file].map((r) => ({ ...r, key: voiceFilterCacheKey(r.key) }))
    : [];
  const joined =
    exportFlag("speech_in_parts") && exportFlag("speech_voice_filter")
      ? file.map((r) => ({ ...r, key: joinedKey(r.key) }))
      : [];
  const seen = new Set<string>();
  return [...filtered, ...released, ...file, ...joined].filter((r) => {
    if (seen.has(r.key)) return false;
    seen.add(r.key);
    return true;
  });
}

/** The first transcript kept under one of `keys` that answers the request, as whisper wrote it, or null. */
async function firstCached(
  ctx: ClientToolContext,
  keys: readonly ReadKey[],
): Promise<WhisperCppJson | null> {
  for (const { key, heardAs } of keys) {
    const data = await cachedWhisper(ctx, key);
    if (data && (heardAs === undefined || answersIn(data, heardAs))) return data;
  }
  return null;
}

/** Whether a transcript made with the language detected answers a request that names `lang` (a code,
 *  {@link whisperLanguage}). When the engine heard that very language, sure of it or not: whisper decoded the file in the
 *  language it detected, so its words are the ones a run told that language writes, and a kept transcript was already
 *  made with what that language needs (finishWhisper refuses any other). When the voice filter heard no voice in the
 *  file: there are no words in any language (the engine writes English beside it all the same; the filter's record is
 *  what says there is no speech). Never one that does not say what it heard, nor one that heard another language. */
function answersIn(data: WhisperCppJson, lang: string): boolean {
  return readSpeechRecord(data)?.found === false || whisperCode(data.result?.language) === lang;
}

/** The transcript {@link runWhisper} would return for this request, WITHOUT running anything:
 *  this window's own, or the whole file's (which answers every window), or null. For a request that names a language,
 *  one made with the language detected answers too, when the engine heard that language ({@link readKeys}). So do
 *  stretches of the file that hold all of the request together ({@link planParts}): a clip cut down after its words were
 *  made keeps them while what is left of it may still decide their language ({@link nextPart}). */
export async function peekTranscript(
  ctx: ClientToolContext,
  src: string,
  size: string = DEFAULT_MODEL,
  language?: string,
  window?: TranscribeWindow | null,
): Promise<ParsedTranscript | null> {
  const keys = await transcriptKeys(ctx, src, size, language, window);
  let data = await firstCached(ctx, readKeys(keys));
  if (!data && exportFlag("speech_in_parts") && exportFlag("speech_voice_filter"))
    data = (await planParts(ctx, keys, keys.win, lengthMs(src, window))).words;
  return data ? parseWhisperCpp(data) : null;
}

/** Is a run for exactly this request going right now, started by anything (a look, captions, the
 *  indexer)? A request for it joins that run, or waits for it ({@link heardByDetection}), instead of starting one, so it
 *  is never too long to be answered: only a run that has not started is. False for a file with no identity, where the
 *  join is keyed by a scratch path that cannot be known without making it. Exactly: a run with the language detected that
 *  a request naming a language would wait for is not counted, since it may hear another language, and then this request
 *  runs after all. */
export async function transcriptRunning(
  ctx: ClientToolContext,
  src: string,
  size: string = DEFAULT_MODEL,
  language?: string,
  window?: TranscribeWindow | null,
): Promise<boolean> {
  const { out, win } = await transcriptKeys(ctx, src, size, language, window);
  if (out === null) return false;
  const filtered = await filterMayHear(ctx);
  return (win.key === "" ? [out] : [out, partKey(out, null)]).some((base) => {
    const key = joinKeyOf(base, filtered);
    return inflight.has(key) || inParts.has(key);
  });
}

type TranscriptKeys = Awaited<ReturnType<typeof transcriptKeys>>;

/** What a run that hears one part of a longer request is told of the request (speechParts.ts). */
interface PartOf {
  /** The language the engine is told; null when the part's own audio decides it, as for any run. */
  told: string | null;
  /** The stretch asked for, in seconds; null for the whole file. */
  request: { start: number; end: number | null } | null;
  /** Seconds of the request that have words already, and the ones still to hear after this part (null: not known). */
  heardS: number;
  leftS: number | null;
  /** The background hears this file by itself ({@link hearNextPart}): what holds for its run over a whole file holds for
   *  the part. After a Cancel the file is left alone, and the live check may stop it. */
  own: boolean;
  /** The cap let the background begin this file, and a part of it is heard: only the live check stops it now. A pace
   *  that reads slower for a minute must not leave a file half heard. */
  letIn: boolean;
  /** The version of the file the part was planned for. Another one is not heard by it: what it is told, and what is
   *  kept of it, are the planned version's ({@link FileReplaced}). */
  identity: string | null;
}

/** The file changed while a part of it was asked for. The request begins again on what the file is now. */
class FileReplaced extends Error {}

/** The requests being heard in parts now, by what another request for the same would join ({@link joinKeyOf}), with how
 *  many there are of each: between two parts no run of theirs is going. */
const inParts = new Map<string, number>();
async function whileInParts<T>(key: string, fn: () => Promise<T>): Promise<T> {
  inParts.set(key, (inParts.get(key) ?? 0) + 1);
  try {
    return await fn();
  } finally {
    const others = (inParts.get(key) ?? 1) - 1;
    if (others > 0) inParts.set(key, others);
    else inParts.delete(key);
  }
}

/** Whether a file may be heard in parts now: the switch is on, there is a cache to keep them in, and the voice filter
 *  will hear each part in a launch of its own. Only where it heard no voice may a file be cut, and only a run with its
 *  record says where that is. */
async function partsAllowed(ctx: ClientToolContext): Promise<boolean> {
  return (
    exportFlag("speech_in_parts") &&
    spansFirst() &&
    (await filterMayHear(ctx)) &&
    (await ctx.store.appCache()) !== null
  );
}

/** How long the file is, in ms: as the caller knows it, else as the indexer measured it, else null. */
function lengthMs(src: string, window?: TranscribeWindow | null): number | null {
  const seconds = window?.length || knownAudioLength(src);
  return seconds ? seconds * 1000 : null;
}

/** The stretches kept that may answer a request: the ones heard for its language, and for a request that names one, the
 *  ones heard with the language detected that turned out to be in it, as for whole transcripts ({@link readKeys}). */
async function keptFor(ctx: ClientToolContext, keys: TranscriptKeys): Promise<KeptRange[]> {
  const cache = keys.full === null ? null : await ctx.store.appCache();
  if (!cache || keys.full === null) return [];
  const own = await keptRanges(cache, keys.full);
  if (!keys.detected) return own;
  const detected = await keptRanges(cache, keys.detected.full);
  return [...own, ...detected.filter((r) => r.language === null || r.language === keys.lang)];
}

/** What a request for `asked` of the file comes to from what is kept of it: its words, or the part to hear next for them
 *  and the stretches there are. A stretch whose transcript has left the cache counts as never heard. One that is kept is
 *  never the part to hear, on the list or not: the cache would answer it, and the request would be no further. */
async function planParts(
  ctx: ClientToolContext,
  keys: TranscriptKeys,
  asked: { from: number; to: number | null },
  length: number | null,
  tried: ReadonlySet<string> = new Set(),
): Promise<
  { words: WhisperCppJson; hear: null } | { words: null; hear: Part; kept: readonly KeptRange[] }
> {
  const { from, to } = asked;
  const partMs = partLengthMs(currentPaceModel());
  const gone = new Set<string>();
  const met = new Set(tried);
  for (;;) {
    const kept = (await keptFor(ctx, keys)).filter((r) => !gone.has(r.key));
    const heard = new Set([...met, ...kept.map(partName)]);
    const plan = nextPart({
      kept,
      from,
      to,
      length,
      partMs,
      tried: heard,
      detect: keys.lang === "auto",
    });
    if (plan.hear) {
      if (plan.hear.asAsked || !(await listKept(ctx, keys, plan.hear)))
        return { words: null, hear: plan.hear, kept };
      met.add(partName(plan.hear));
      continue;
    }
    const words = await wordsOf(ctx, plan.links, gone, asked);
    if (words) return { words, hear: null };
  }
}

/** Put a stretch on its file's list when its transcript is kept though no list names it: the list was lost, or could not
 *  be written. False when it is not kept. */
async function listKept(
  ctx: ClientToolContext,
  keys: TranscriptKeys,
  part: Pick<Part, "from" | "to" | "told">,
): Promise<boolean> {
  const cache = await ctx.store.appCache();
  for (const full of [keys.full, keys.detected?.full]) {
    if (!cache || !full) continue;
    for (const told of part.told ? [null, part.told] : [null]) {
      const key = partKey(`${full}|w${partName(part)}`, told);
      const data = await cachedWhisper(ctx, voiceFilterCacheKey(key));
      if (!data || data.clock !== "file" || (full !== keys.full && !answersIn(data, keys.lang)))
        continue;
      const named = full === keys.full && keys.lang !== "auto";
      await noteStretch(
        cache,
        key,
        named || (part.told !== null && answersIn(data, part.told)),
        data,
      );
      return true;
    }
  }
  return false;
}

/** The transcripts of `links`, which answer a request for `asked`, as one; or null when one of them is not in the cache
 *  any more, or cannot be joined to others: its key is added to `gone`. */
async function wordsOf(
  ctx: ClientToolContext,
  links: readonly Link<KeptRange>[],
  gone: Set<string>,
  asked: { from: number; to: number | null },
): Promise<WhisperCppJson | null> {
  const pieces: HeardPiece[] = [];
  for (const { range, from, to } of links) {
    const json = await cachedWhisper(ctx, range.key);
    if (json && (links.length === 1 || json.clock === "file")) pieces.push({ json, from, to });
    else gone.add(range.key);
  }
  return pieces.length === links.length ? joinHeard(pieces, asked) : null;
}

/** Keep words put together from every part of a file, which answer for all of it ({@link joinedKey}). */
async function keepWhole(
  ctx: ClientToolContext,
  keys: TranscriptKeys,
  words: WhisperCppJson,
): Promise<void> {
  const cache = await ctx.store.appCache();
  if (keys.full !== null) await cache?.put(TRANSCRIPTS, joinedKey(keys.full), words);
}

/** Hear one part of a request: a run of its own over the part's window. An edge the part shares with the request is the
 *  request's own number of seconds, so both name the same window. "unreadable" when the part's audio cannot be read by
 *  itself: then one run hears everything, as it did before there were parts. "replaced" when the file is not the one the
 *  part was planned for any more. */
async function hearPart(
  ctx: ClientToolContext,
  file: {
    src: string;
    size: string;
    language: string | undefined;
    length: number | null;
    identity: string | null;
  },
  request: TranscriptKeys["win"],
  plan: { hear: Part; kept: readonly KeptRange[] },
  whose: Pick<PartOf, "own" | "letIn">,
): Promise<"heard" | "unreadable" | "replaced"> {
  const { from, to, told } = plan.hear;
  const wholeFile = from === 0 && to === null;
  const end = request.to ?? file.length;
  const last = to === null || to === request.to;
  const left = last ? 0 : end === null ? null : unheardMs(plan.kept, to, end);
  const before =
    end === null || left === null
      ? from - request.from
      : end - request.from - ((to ?? end) - from) - left;
  const window = {
    start: from === request.from ? request.start : from / 1000,
    end: last ? request.end : to / 1000,
  };
  const part: PartOf = {
    told,
    request: request.key === "" ? null : { start: request.start, end: request.end },
    heardS: Math.max(0, before) / 1000,
    leftS: left === null ? null : left / 1000,
    ...whose,
    identity: file.identity,
  };
  try {
    await runWhisperHeld(ctx, file.src, file.size, file.language, window, false, undefined, part);
    return "heard";
  } catch (e) {
    if (e instanceof FileReplaced) return "replaced";
    const unread = e instanceof TranscriptionFailure && e.reason === "audio_extraction_failed";
    if (unread && !wholeFile) return "unreadable";
    throw e;
  }
}

/** Whether one run over all of this request is going: its own, or the one with the language detected that it would wait
 *  for ({@link heardByDetection}). */
const goingAsOne = ({ out, detected }: TranscriptKeys): boolean =>
  [out, detected?.out].some((key) => !!key && inflight.has(joinKeyOf(key, true)));

/** The words of a request heard in parts (speechParts.ts, art-daddy/backlog#222): what is kept of the file is used, and
 *  only what is missing is heard, a long stretch one part after the other, each kept as it ends. So a Cancel or a quit
 *  loses one part at most, and the next request goes on from there.
 *
 *  Null when the request is to be heard in one run, as every request was before there were parts: it is short and nothing
 *  of it is kept, its file has no pause to be cut at, parts are not allowed ({@link partsAllowed}), or a run over all of
 *  it is going, which the caller joins. */
async function heardInParts(
  ctx: ClientToolContext,
  src: string,
  size: string,
  language: string | undefined,
  window: TranscribeWindow | null | undefined,
  /** How often the file has changed under this request. */
  replaced = 0,
): Promise<ParsedTranscript | null> {
  if (!(await partsAllowed(ctx))) return null;
  const keys = await transcriptKeys(ctx, src, size, language, window);
  const { out, win, identity } = keys;
  if (out === null) return null;
  const done = await firstCached(ctx, readKeys(keys));
  if (done) return parseWhisperCpp(done);
  await adoptTranscriptions(ctx.store);
  const file = { src, size, language, length: lengthMs(src, window), identity };
  const tried = new Set<string>();
  const heard = await whileInParts(joinKeyOf(out, true), async () => {
    while (!goingAsOne(keys) && (await partsAllowed(ctx))) {
      const plan = await planParts(ctx, keys, win, file.length, tried);
      if (plan.words) {
        if (win.key === "") await keepWhole(ctx, keys, plan.words);
        return parseWhisperCpp(plan.words);
      }
      if (plan.hear.asAsked) return null;
      const whose = { own: false, letIn: tried.size > 0 };
      tried.add(partName(plan.hear));
      const part = await hearPart(ctx, file, win, plan, whose);
      if (part === "replaced") return part;
      if (part === "unreadable") return null;
      if (ctx.signal?.aborted) throw new Error("transcription cancelled");
    }
    return null;
  });
  if (heard !== "replaced") return heard;
  // Begun again, on what the file is now; one that keeps changing is heard in one run, as it is then.
  return replaced < 2 ? heardInParts(ctx, src, size, language, window, replaced + 1) : null;
}

/** A transcription, kept for the file and language it was asked for. What it is made with follows speechModel.ts
 *  and speechDecoding.ts: a language the accuracy gate cleared is decoded with the faster setting (and on a PC
 *  that transcribes on its processor, with the smaller model file where the gate cleared that too), and a
 *  transcript made with a file or setting that its detected language does not allow is never kept (finishWhisper
 *  refuses it, and this runs once more with what that language needs). */
export async function runWhisper(
  ctx: ClientToolContext,
  src: string,
  size: string = DEFAULT_MODEL,
  language?: string,
  window?: TranscribeWindow | null,
  /** The caller already holds this transcript's place in the one-run-per-file join (a batch that falls
   *  back to running one of its files alone), so it must not wait on itself. */
  joined = false,
  /** The file and width a run over several files refused this file at, for not being what its language
   *  needs: it is run with what that language needs at once instead of being predicted again. */
  redoWith?: ModelPlan,
): Promise<ParsedTranscript> {
  return forWords(ctx, async (held) => {
    const words = joined || redoWith ? null : await heardInParts(held, src, size, language, window);
    return words ?? runWhisperHeld(held, src, size, language, window, joined, redoWith);
  });
}

async function runWhisperHeld(
  ctx: ClientToolContext,
  src: string,
  size: string,
  language: string | undefined,
  window: TranscribeWindow | null | undefined,
  joined: boolean,
  redoWith: ModelPlan | undefined,
  /** The window is one part of a longer request ({@link hearPart}). */
  part?: PartOf,
): Promise<ParsedTranscript> {
  let redo = redoWith;
  /** Whether a transcript of this request was refused for its language and this run replaces it (what the telemetry
   *  calls a re-run). An engine failure on the smaller file neither sets it nor clears it. */
  let refused = redoWith !== undefined;
  /** The engine failed on the smaller file and this request went on with the full-size one. */
  let wentOn = false;
  /** A run made with the voice filter was refused for coming from an engine without our patch, and this request was run
   *  again without it (speechVoiceFilter.ts). Once: the launches after it no longer carry the filter. */
  let filterRefused = false;
  for (let attempt = 0; ; attempt++) {
    try {
      const done = await runWhisperOnce(
        ctx,
        src,
        size,
        language,
        window,
        redo,
        joined,
        refused,
        wentOn,
        part,
      );
      // The full-size file ran what the smaller one could not: the smaller file is the likely cause on this PC.
      if (wentOn) smallerFileFailed = true;
      return done;
    } catch (e) {
      if (e instanceof LeftTheDownload && !ctx.signal?.aborted) {
        // The run this request rode was another request's, and that one left while the model was coming (the download
        // goes on, ModelInstall), or a Cancel ended it (ridden). This request has not left: it asks again with its own
        // stamp, and joins the download itself unless that Cancel came after it was asked for (ensureWhisperModel).
        attempt--;
        continue;
      }
      if (e instanceof VoiceFilterRefused && !filterRefused) {
        // The same request again, as it was asked, without the filter. It costs none of the runs its language may need.
        filterRefused = true;
        attempt--;
        continue;
      }
      if (e instanceof EngineFailedOnSmallerFile) {
        // The engine failed on the smaller file, which may be the cause: once more with the full-size file, which
        // every language accepts. If that fails too, or the runs are spent, the failure is the engine's own.
        if (attempt >= 2) throw e.failure;
        redo = universalPlan();
        wentOn = true;
        continue;
      }
      if (!(e instanceof WeakDecodeError) || attempt >= 2) throw e;
      // The language turned out to need another file or a wider beam than the prediction gave it. If a second
      // run finds yet another language, the full-size file with the engine's own default beam settles it: it is
      // acceptable for all (speechModel.ts, acceptableRun).
      redo = attempt === 0 ? await replanFor(ctx, e.detected) : universalPlan();
      refused = true;
    }
  }
}

/** Run `fn` as a request waiting for words (captions, get_transcript, a look's transcript): from now until it settles,
 *  no background job STARTS (workGate.ts, {@link WordsWait}), through the file found, its audio cut and the model
 *  checked, not only once its engine runs. A ready transcript, a failure, Stop and Cancel end it as they end `fn`. A
 *  request inside another (each clip of a call) holds its own place and rides with the call's. The background's own
 *  work holds nothing here: it took its turn. Either way this is the ask: the work carries when it was asked for
 *  ({@link askedNow}). */
export async function forWords<T>(
  ctx: ClientToolContext,
  fn: (ctx: ClientToolContext) => Promise<T>,
): Promise<T> {
  const asked = askedNow(ctx);
  if (asked.background) return fn(asked);
  const wait = new WordsWait(asked.wordsHold, asked.signal);
  try {
    return await fn({ ...asked, wordsHold: wait });
  } finally {
    wait.end();
  }
}

/** {@link once}, for a request that holds a place in the work gate (`wait`): when it joins a run already going, that run
 *  is the engine it waits for, so its place is given back while it rides, and taken again the moment that run ends,
 *  before the run's owner gives back its turn: a request that must now run its own lets nothing start in between. A
 *  request that joins is told the run's end by {@link ridden}, with or without a place. */
function riding<T>(wait: WordsWait | undefined, key: string, run: () => Promise<T>): Promise<T> {
  const going = inflight.get(key) as Promise<T> | undefined;
  if (!going) return once(key, run);
  const joined = ridden(going);
  if (!wait) return joined;
  wait.drop();
  return joined.finally(() => wait.take());
}

/** The model file the gate measured, for the one model there is: the manifest's entry says which. A model
 *  size that was not measured is never given a narrower beam. */
const MODEL_VARIANT: ModelVariant = MODEL_MANIFEST[DEFAULT_MODEL_KEY].variant;

/** What every language accepts on every path: the full-size file at the engine's own default beam. */
function universalPlan(): ModelPlan {
  return { key: DEFAULT_MODEL_KEY, variant: MODEL_VARIANT, beam: DEFAULT_BEAM };
}

/** The engine ran and failed on a run made with the smaller model file: it crashed, could not load the file, or left
 *  no output (not an engine that could not be started at all: speechEngineStart.ts, engineCouldNotStart). The file may
 *  be the cause (it was never run on a PC like this one), so the loop of {@link runWhisper} runs the request once more
 *  with the full-size file; `failure` is what the caller is told when that cannot be done. The run's shared promise
 *  carries it to whoever joined that run, which is why a joiner that is not that loop asks for what the run goes on
 *  with ({@link planAfter}). */
class EngineFailedOnSmallerFile extends Error {
  constructor(readonly failure: unknown) {
    super("the speech engine failed on the smaller model file");
    this.name = "EngineFailedOnSmallerFile";
  }
}

/** Set when the engine failed on the smaller file and the full-size file then ran the same request: the smaller file
 *  is the likely cause on this PC, so the plan does not name it for the rest of this app session (a restart tries it
 *  again: one more fast failed launch is cheap, and an update may have fixed it). When the full-size file fails too the
 *  file is not to blame and nothing is remembered. */
let smallerFileFailed = false;

/** Tests only: a session in which the engine has not failed on the smaller file. */
export function __resetSmallerFileFailure(): void {
  smallerFileFailed = false;
}

/** Whether `e`, thrown for a run made with `plan` that ended as `run`, is the ENGINE failing on a file other than the
 *  baseline. Not the person stopping it, not a run deferred for the cap, not an engine that could not start (no file
 *  can cause that, so running the request again with another file would only fetch it for nothing), not a language it
 *  does not know and not a transcript the commit point refused. */
function engineFailedOnSmallerFile(e: unknown, plan: ModelPlan, run: EngineRun): boolean {
  if (plan.key === DEFAULT_MODEL_KEY || engineCouldNotStart(run)) return false;
  // A run the commit point refused for the voice filter is the engine's build, not the model file's.
  if (e instanceof VoiceFilterRefused) return false;
  if (e instanceof TranscriptionFailure) return e.reason === "engine_failed";
  // The engine exited cleanly and left an output that is not a transcript (cut short).
  return e instanceof SyntaxError;
}

/** The plan the loop of {@link runWhisper} goes on with after `error` ended a run (a transcript the commit point
 *  refused, an engine failure on the smaller file), or undefined for any other error: that one is a result. A caller
 *  that joined such a run without being that loop must not be handed the error as its own outcome. */
async function planAfter(ctx: ClientToolContext, error: unknown): Promise<ModelPlan | undefined> {
  if (error instanceof EngineFailedOnSmallerFile) return universalPlan();
  if (error instanceof WeakDecodeError) return replanFor(ctx, error.detected);
  return undefined;
}

/** The manifest keys whose file is whole on this PC right now (its size and checksum were verified when it landed).
 *  `except`: a key that is not asked about, the file a download is making: it is not here, and reading it again could
 *  mean reading all of it for its checksum. */
async function installedModels(ctx: ClientToolContext, except?: string): Promise<string[]> {
  const here: string[] = [];
  for (const [key, spec] of Object.entries(WHISPER_MODELS)) {
    if (key === except) continue;
    try {
      if (await validModel(ctx, whisperModelPath(ctx.store.projectDir, key, spec.file), spec))
        here.push(key);
    } catch {
      /* a file that cannot be read is not here */
    }
  }
  return here;
}

/** The plan for a language that is known (named, predicted or just detected), on the path a run started now takes.
 *  `predicted`: the language is only a guess from the last run, which does not make a PC that holds the smaller file
 *  fetch the full-size one (speechModel.ts). */
async function planForLanguage(
  ctx: ClientToolContext,
  language: string | null,
  predicted = false,
): Promise<ModelPlan> {
  return planModel({
    backend: backendNow(readPace()),
    language,
    installed: await installedModels(ctx),
    ...(predicted ? { predicted } : {}),
    ...(smallerFileFailed ? { smallerFailed: true } : {}),
  });
}

/** The plan after a run was refused for its detected language: the language is known now. */
function replanFor(ctx: ClientToolContext, detected: string): Promise<ModelPlan> {
  return planForLanguage(ctx, detected || null);
}

/** What to run with, BEFORE the run. A named language is known; "auto" is predicted from the last language this
 *  machine detected and CHECKED once the engine has said (finishWhisper), and a prediction does not make a PC that
 *  holds the smaller file fetch the full-size one. A model size the gate did not measure is never narrowed, and a
 *  re-run is given what it was sent for. */
async function planFor(
  ctx: ClientToolContext,
  size: string,
  lang: string,
  redo: ModelPlan | undefined,
): Promise<ModelPlan> {
  if (redo) return redo;
  // A size the gate did not measure is handed to the engine as it always was: the default beam. Its variant is the
  // manifest's word for its file, so that what is checked at the commit point is what was really run.
  if (size !== DEFAULT_MODEL)
    return {
      key: size,
      variant: MODEL_MANIFEST[size]?.variant ?? MODEL_VARIANT,
      beam: DEFAULT_BEAM,
    };
  const named = whisperCode(lang);
  return planForLanguage(ctx, named || lastSpeechLanguage(), named === "");
}

/** The file the launch prefetch fetches: the one the plan for this PC names while no language is asked for (the
 *  last language this PC detected, if any, as a guess). A PC that already holds a file the plan accepts fetches nothing.
 *  `retry` is the manifest key of the file a failure card was about, when the person pressed Retry on it: that file is
 *  asked for, not whatever the plan names now (it may be one that is already here, which would retry nothing). */
export async function ensureLaunchModel(
  ctx: ClientToolContext,
  retry?: string,
): Promise<{ path: string; downloaded: boolean }> {
  const asked = askedNow(ctx);
  if (retry !== undefined && Object.hasOwn(WHISPER_MODELS, retry))
    return ensureWhisperModel(asked, retry);
  const plan = await planForLanguage(asked, lastSpeechLanguage(), true);
  return ensureWhisperModel(asked, plan.key);
}

/** The words of a run going now that this request can be answered by: the run with the language detected, for a request
 *  that names a language (art-daddy/backlog#150), or a run over the same window made the other way (a part and a window
 *  heard by itself keep their words apart, {@link partKey}). The request waits for it and reads what it kept, instead of
 *  making a second run of the same audio beside it. Null when no such run is going, when it heard another language, or
 *  when it failed: this request then makes its own run, as it would have. Its caller leaving while it waits ends this
 *  request as cancelled and leaves the run alone, which was never this request's; the person's Cancel of that run ends
 *  this request as stopped, as it ends every request that joined it (they saw one run, and pressed Cancel on it). */
async function heardByDetection(
  ctx: ClientToolContext,
  keys: Awaited<ReturnType<typeof transcriptKeys>>,
  /** The window is a part to be joined to others ({@link readKeys}). */
  part?: Pick<PartOf, "told">,
): Promise<ParsedTranscript | null> {
  const { out, win, detected } = keys;
  const others = (
    win.key === ""
      ? [detected?.out]
      : [
          part ? out : undefined,
          detected?.out,
          part || out === null ? undefined : partKey(out, null),
          detected ? partKey(detected.out, null) : undefined,
        ]
  ).filter((base): base is string => !!base);
  if (!others.length) return null;
  const filtered = await filterMayHear(ctx);
  const going = others.map((base) => inflight.get(joinKeyOf(base, filtered))).find(Boolean);
  if (!going) return null;
  const failure = await failureOrLeft(going, ctx.signal);
  if (failure === LEFT) throw new Error("transcription cancelled");
  if (isSpeechCancelled(failure)) throw failure;
  const data = await firstCached(ctx, readKeys(keys, part));
  return data ? parseWhisperCpp(data) : null;
}

/** What {@link failureOrLeft} comes to when its caller leaves first. */
const LEFT = Symbol("left");

/** What one who waits for `running` without having made it learns: undefined when it ended with words, what it failed
 *  with when it failed, or {@link LEFT} the moment `signal` aborts first (at once, when it has). `running` goes on. */
function failureOrLeft(
  running: Promise<unknown>,
  signal: AbortSignal | undefined,
): Promise<unknown> {
  const failure = running.then(
    () => undefined,
    (e: unknown) => e,
  );
  if (!signal) return failure;
  if (signal.aborted) return Promise.resolve(LEFT);
  return new Promise<unknown>((resolve) => {
    const left = (): void => resolve(LEFT);
    signal.addEventListener("abort", left, { once: true });
    void failure.then((f) => {
      signal.removeEventListener("abort", left);
      resolve(f);
    });
  });
}

async function runWhisperOnce(
  ctx: ClientToolContext,
  src: string,
  size: string,
  language: string | undefined,
  window: TranscribeWindow | null | undefined,
  redo: ModelPlan | undefined,
  joined = false,
  /** This run replaces one that was refused for its language: the telemetry's `rerun`. */
  rerun = redo !== undefined,
  /** This run is the net: the engine failed on the smaller model file and the request goes on with the full-size one (the
   *  speech sample's `net`). */
  net = false,
  part?: PartOf,
): Promise<ParsedTranscript> {
  const keys = await transcriptKeys(ctx, src, size, language, window);
  const { lang, identity, full, out, win } = keys;
  if (part && identity !== part.identity) throw new FileReplaced();
  /** This run hears a whole file, or one part of one. */
  const ofFile = win.key === "" || part?.request === null;
  /** A Cancel of this run leaves the file alone afterwards, and the live check may stop it when the background made it:
   *  a run over a file, and a stretch the background chose to hear by itself. */
  const asFile = ofFile || part?.own === true;
  /** What the engine is told, and what its file and width are chosen for. */
  const told = part?.told ?? lang;
  /** The planner's language, when this run is told it rather than the request's own: kept apart ({@link partKey}). */
  const partTold = part?.told && part.told !== lang ? part.told : null;
  // A full transcript already answers every window, so a windowed ask must never re-run
  // over one we have — the indexer builds these in the background for exactly this reason.
  // A window's OWN transcript answers first: whisper hears that stretch with less around it, and
  // on the 12-minute QA file it had words and times the whole file's lacked (4h2).
  const done = await firstCached(ctx, readKeys(keys, part));
  if (done) return parseWhisperCpp(done);
  // Not before this page has taken over what a crashed page left running: a transcription of this
  // file still at work there is joined below, never run a second time (4i).
  await adoptTranscriptions(ctx.store);
  if (!joined) {
    const heard = await heardByDetection(ctx, keys, part);
    if (heard) return heard;
  }

  // whisper's own output is scratch, written in the app's work folder like the audio it reads, so
  // a run still going when its project closes finishes without writing into the project (4i).
  const scratchBase = await scratchBaseFor(ctx, src, size, lang, win.key);
  // Whether the voice filter may hear this file, as things stand now (the switch, the model, the engine): the run goes by
  // it, and so does every request that joins it, so a request made with the switch off never gets the words of a run
  // that heard with the filter.
  const filterOn = await filterMayHear(ctx);
  // A part joins only a run that keeps its words where its own would be kept; a window heard by itself is joined as
  // releases before parts join it.
  const joinKey = joinKeyOf(
    (part && win.key !== "" && out ? partKey(out, partTold) : out) ?? scratchBase,
    filterOn,
  );
  const hear = async (fullWav: string): Promise<ParsedTranscript> => {
    // A run that ended after the look above and before this one was registered has kept its words by now.
    const meanwhile = await firstCached(ctx, readKeys(keys, part));
    if (meanwhile) return parseWhisperCpp(meanwhile);
    // The one place every whole-file start passes (S2-02): the background's own runs, and the ones a
    // batch runs alone after missing them, before any audio is read or any engine is started. A file this
    // PC would take longer than the cap for is not started by itself; a request (a look, captions,
    // get_transcript) is never planned away here: it asks for the stretch it needs, and what it asks for runs.
    // The length is what the indexer measured (`noteAudioLength`); a run never probes a file to plan it,
    // and a length nobody measured is a run here: it is read again, from the audio itself, just before the
    // engine is launched (below).
    if (ctx.background && asFile) {
      // The person stopped this file's run (a look, captions, the indexer's own): the background never
      // starts it by itself afterwards, however its queue names the file (F7). A request still runs it.
      // With the switch off nothing here decides anything: it is 0.27.0, where a whole file asked for by a
      // request on the background's queue (a long look) must run.
      if (exportFlag("speech_cpu_cap") && wasRunCancelledByPerson(full))
        throw new SpeechCancelledError();
    }
    if (ctx.background && ofFile && !part?.letIn) {
      const admission = admitWholeFile({
        file: fileLabel(src),
        where: "boundary",
        audioS: knownAudioLength(src),
      });
      if (admission?.plan === "ondemand") throw new SpeechDeferredError(admission);
    }
    // What to run with is decided before the model is fetched, because it says WHICH file: the smaller one on a PC
    // that transcribes on its processor, for a language the gate cleared it for; the full-size one everywhere else.
    const plan = await planFor(ctx, size, told, redo);
    const model = await modelFor(ctx, plan.key);
    // A window is transcribed from its OWN audio only. Extracting a 2-hour file to transcribe 30
    // seconds of it was most of the wait (UJ-012); and whisper loads the whole file it is handed, so
    // `-ot/-d` on an 80-minute extract took 11.9 s for a 60 s window where the window's own WAV took
    // 7.3 s (QA, 2026-10-03). The window is cut from the whole-file extract when that is on disk
    // (published by rename, so it is complete), else from the source. A part is cut from the source on the file's own
    // clock, which the extract does not have, so that it may be joined to others where the filter says it pauses; so is a
    // window of a file with no extract while files are heard in parts.
    const audioOf = identity ?? src;
    let onFileClock =
      win.key !== "" &&
      (part !== undefined ||
        (filterOn && exportFlag("speech_in_parts") && !(await wavOnDisk(ctx, fullWav))));
    let winWav =
      win.key === ""
        ? null
        : await wavPathFor(ctx, audioOf, onFileClock ? `${win.key}|file` : win.key);
    // The whole file's extract may have been published while the window's own path was prepared: a window that is not a
    // part is then cut from it after all.
    if (onFileClock && part === undefined && (await wavOnDisk(ctx, fullWav))) {
      onFileClock = false;
      winWav = await wavPathFor(ctx, audioOf, win.key);
    }
    const { start, end } = win;
    // A window cut from the source holds no audio where the file can only be read from its start (a broken index: ffmpeg
    // seeks past what there is and ends as if all were well), or where its audio begins after the window ends. Read from
    // its start on the file's own clock, the source gives the words of the one and silence for the other: the whole
    // file's extract lacks that clock, and would put later words there. It is cut into a file of its own, so no run that
    // shares the window's path sees it change.
    const readWav = winWav && !part && start > 0 ? winWav.replace(/\.wav$/i, ".read.wav") : null;
    // What the launch reads and removes; that second file joins it only when it is used.
    const wavs = [fullWav, winWav].filter((w): w is string => w !== null);
    return holdingWavs(ctx.store, readWav === null ? wavs : [...wavs, readWav], async () => {
      let wav =
        winWav === null
          ? await extractWav(ctx, src, fullWav)
          : await extractWav(
              ctx,
              !onFileClock && (await wavOnDisk(ctx, fullWav)) ? fullWav : src,
              winWav,
              { start, end, onFileClock },
            );
      // Cut from another file than the one the part was planned for, it must not be heard as that one.
      if (part && (await ctx.store.fileIdentity(src, ctx.libraryRow?.(src))) !== part.identity)
        throw new FileReplaced();
      if (readWav !== null && (await holdsNothing(ctx, wav))) {
        const span = { start, end, onFileClock: true, fromStart: true };
        wav = await extractWav(ctx, src, readWav, span);
        onFileClock = false; // its words are filed as those of any window that is not a part
        wavs.push(readWav);
      }
      if (part && win.key !== "" && (await holdsNothing(ctx, wav))) {
        // Past the end of the file's audio, when the length it was given is wrong; or a file that can only be read from
        // its start. The audio a run over the whole file would hear says which.
        const all = await wavSeconds(ctx, await extractWav(ctx, src, fullWav));
        if (all === null || all > start + NO_AUDIO_S)
          throw new TranscriptionFailure(
            "audio_extraction_failed",
            "the audio of this file could not be read from the middle",
          );
        return keepEndOfFile(ctx, keys);
      }
      // The audio is read now, so its length is exact: the engine's chip entry shows it, and the plan is read
      // again by it before the engine is launched (below).
      const spanS = await wavSeconds(ctx, wav);
      const purpose: SpeechPurpose = ctx.background ? "index" : (ctx.speechPurpose ?? "look");
      // whisper writes under a scratch name; the transcript reaches the cache in ONE atomic write,
      // already on the file's timeline. Shifting it in place after whisper had written it would
      // leave a window cached on its own clock if anything stopped between the two writes.
      const meta: TranscriptJobMeta = {
        kind: "transcript",
        key: onFileClock && out ? partKey(out, partTold) : out,
        once: joinKey,
        scratch: `${scratchBase}.${scratchToken()}.tmp`,
        // A window's own audio starts where the window does (only the whole file starts at 0).
        shiftMs: Math.floor(start * 1000),
        wavs,
        beam: plan.beam,
        variant: plan.variant,
        requested: lang,
        ...(part?.told ? { told: part.told } : {}),
        ...(onFileClock ? { fileClock: true } : {}),
        ...(asFile && full !== out ? { cancels: full } : {}),
        ...(rerun ? { rerun: true } : {}),
        ...(net && speechFactsOn() ? { notes: { net: true as const } } : {}),
        label: fileLabel(src),
        purpose,
        spanS,
      };
      // -mc 0: no text carried from one 30 s window into the next. With it, six minutes of
      // silence left whisper repeating "[BLANK_AUDIO]" straight through the speech after it
      // (4h2): the file's whole transcript came back empty, and it answers every stretch of it.
      // No -np: it would hide the backend and timings whisperFacts.ts reads.
      const args = [
        "-m",
        model,
        "-f",
        wav,
        "-ojf",
        "-of",
        meta.scratch,
        "-t",
        whisperThreads(),
        "-l",
        told,
        "-mc",
        "0",
        ...decodeArgs(plan.beam),
      ];
      // The audio is read: its length is exact, and what the first look did not know (a probe that
      // failed or lied) or what has changed since (a model that took an hour to install, a pace measured by
      // another run) is read again where the run can still be left undone (S2-02): no engine is launched,
      // and the audio is let go of as for any run that fails. Only the whole files the background starts.
      if (ctx.background && ofFile && !part?.letIn) {
        const admission = admitWholeFile({
          file: fileLabel(src),
          where: "boundary",
          audioS: end === null && spanS !== null ? start + spanS : knownAudioLength(src),
          recheck: true,
        });
        if (admission?.plan === "ondemand") throw new SpeechDeferredError(admission);
      }
      const { engine, release } = await engineFor(
        ctx,
        args,
        meta,
        {
          purpose,
          label: fileLabel(src),
          work: [
            {
              source: src,
              language: normLanguage(language),
              window: part ? part.request : win.key === "" ? null : { start, end },
            },
          ],
          spanS,
          ...(part ? { heardS: part.heardS, leftS: part.leftS } : {}),
          threads: Number(whisperThreads()) || null,
          // Only a file that the background started by itself can be stopped for being too slow:
          // what a request asked for (a look, captions, get_transcript) runs until it is done or Cancelled.
          liveStop: ctx.background === true && asFile,
          several: false,
        },
        plan.key,
        filterOn,
      );
      try {
        // A look's whisper runs at once, one look at a time; the indexer's took its turn already.
        const run = ctx.background ? await engine() : await lookWhisper(engine, ctx.signal);
        if (!run) throw new Error("transcription cancelled"); // stopped before its turn came
        // The engine ran and failed on the smaller file: runWhisper goes on with the full-size one. A launch the
        // manifest refused never gets here (it is thrown by engine() above), and neither does a cancel.
        return await finishWhisper(ctx.store, meta, run, ctx.signal).catch((e: unknown) => {
          throw engineFailedOnSmallerFile(e, plan, run) ? new EngineFailedOnSmallerFile(e) : e;
        });
      } catch (e) {
        // The person stopped a whole file's run: it is theirs to ask for again, and nothing starts it behind
        // their back (the check at the top of this run, for the background).
        if (isSpeechCancelled(e) && asFile) markRunCancelledByPerson(full);
        throw e;
      } finally {
        // Its words are kept, or it failed: nothing is left for another page to finish.
        await release();
      }
    });
  };
  const run = async (): Promise<ParsedTranscript> => {
    // Held before anything looks for it or waits: the run that made it lets it go only after its words are kept, so from
    // here on they are found, or the extract stays for this run to cut.
    const fullWav = await wavPathFor(ctx, identity ?? src);
    return holdingWavs(ctx.store, [fullWav], () => hear(fullWav));
  };
  if (joined) return run();
  try {
    return await riding(ctx.wordsHold, joinKey, run);
  } catch (e) {
    // The run this request joined was the background's, and it was left undone for the cap before it
    // began. A request is never planned away: it makes its own run.
    if (!ctx.background && isSpeechDeferred(e)) return riding(ctx.wordsHold, joinKey, run);
    // The run this request joined heard a part of the file that changed under it. A request that is no part asks again,
    // of the file as it is now.
    if (!part && e instanceof FileReplaced)
      return runWhisperOnce(ctx, src, size, language, window, redo, joined, rerun, net);
    throw e;
  }
}

/** What the person calls the file: its name, for the plan log and the chip. */
function fileLabel(src: string): string {
  return normSep(src).split("/").pop() || src;
}

/** How many seconds of audio the extract `wav` holds: whisper's input is 16 kHz mono 16-bit, so it is the
 *  file's size less the 44-byte header over 32,000 bytes a second. Null when the size cannot be read. The
 *  run's own length, exactly: no probe of the source is needed. */
async function wavSeconds(ctx: ClientToolContext, wav: string): Promise<number | null> {
  try {
    const bytes = await ctx.store.byteSize(wav);
    if (bytes === null) return null;
    const seconds = (bytes - 44) / 32_000;
    return Number.isFinite(seconds) && seconds > 0 ? seconds : null;
  } catch {
    return null;
  }
}

/** Less audio than this says nothing. */
const NO_AUDIO_S = 0.25;

/** Whether the extract `wav` has no audio in it to speak of; false when its size cannot be read, or when it is shorter
 *  than a WAV's header, which ffmpeg writes even over no audio. */
async function holdsNothing(ctx: ClientToolContext, wav: string): Promise<boolean> {
  const bytes = await ctx.store.byteSize(wav).catch(() => null);
  return typeof bytes === "number" && bytes >= 44 && (bytes - 44) / 32_000 < NO_AUDIO_S;
}

/** Keep that there is nothing more to hear from where this window starts: the file's audio has ended there. */
async function keepEndOfFile(
  ctx: ClientToolContext,
  { full, out, win }: TranscriptKeys,
): Promise<ParsedTranscript> {
  const nothing: WhisperCppJson = {
    result: { language: null },
    speech: { filter: VOICE_FILTER_MODEL.file, found: false, spans: [] },
    transcription: [],
    clock: "file",
  };
  const cache = await ctx.store.appCache();
  const key = out && partKey(out, null);
  if (cache && full && key && (await cache.put(TRANSCRIPTS, voiceFilterCacheKey(key), nothing)))
    await keepRanges(
      cache,
      full,
      win,
      rangesHeard({
        from: win.from,
        to: null,
        language: null,
        told: false,
        decodedFromMs: 0,
        voice: [],
        sentences: [],
      }),
    );
  return parseWhisperCpp(nothing);
}

/** Where whisper's scratch output for one request lives: the same place for a run alone and for a run
 *  over several files, so the one-run-per-file join (keyed by this when the file has no identity) is the
 *  same key whichever of them asks. */
function scratchBaseFor(
  ctx: ClientToolContext,
  src: string,
  size: string,
  lang: string,
  windowKey: string,
): Promise<string> {
  return ctx.store.prepareWork(`transcribe/${shortHash(`${src}|${size}|${lang}${windowKey}`)}`);
}

/** The model file for `size`, installing it if need be. */
async function modelFor(ctx: ClientToolContext, size: string): Promise<string> {
  try {
    return (await ensureWhisperModel(ctx, size)).path;
  } catch (e) {
    // Do NOT flatten this into "transcription cancelled". Whatever went wrong happened while
    // INSTALLING the model, before a single second of audio was read, and the download's own
    // message is the only one that says so — replacing it is how a 465 MiB download in
    // progress came out the other side looking like a failed transcription.
    if (e instanceof TranscriptionFailure) throw e;
    throw new TranscriptionFailure(
      "model_unavailable",
      e instanceof Error ? e.message : `whisper model '${size}' unavailable: ${String(e)}`,
      { cause: e },
    );
  }
}

/** An engine run as its caller reads it: what the process reported, and how the run ended when the person
 *  (Cancel) or the live check stopped it, so a stopped run is never taken for a crash of the graphics
 *  chip, and what the monitor measured, so the pace this PC keeps learns the start-up too. */
type EngineRun = CommandResult & {
  stoppedBy?: StopReason;
  startupS?: number;
  liveProjectedS?: number;
  /** This launch carried the word-times arguments (speechWordTimes.ts). Written only when true. */
  wordTimes?: boolean;
  /** The launch that runs the voice filter alone was stopped for going past its own time (speechVoiceFilter.ts,
   *  `prepassTimeoutMs`). Written only when true. */
  timedOut?: boolean;
};

/** A signal that aborts when either `a` or `b` does, and the way to let go of both. */
function eitherSignal(
  a: AbortSignal | undefined,
  b: AbortSignal,
): { signal: AbortSignal; off: () => void } {
  if (!a) return { signal: b, off: () => undefined };
  const both = new AbortController();
  const stop = (): void => both.abort();
  if (a.aborted || b.aborted) both.abort();
  a.addEventListener("abort", stop, { once: true });
  b.addEventListener("abort", stop, { once: true });
  return {
    signal: both.signal,
    off: () => {
      a.removeEventListener("abort", stop);
      b.removeEventListener("abort", stop);
    },
  };
}

/** What `engineFor` is given to make jobs of: one transcription's meta, or a run over several files' (each file's own
 *  meta, as the page that started the run wrote them). */
type JobMeta = TranscriptJobMeta | { kind: "transcripts"; items: TranscriptJobMeta[] };

/** What the job that runs the voice filter alone carries (masking): a kind of its own, so a page that takes the app's jobs
 *  over after a crash never finishes it as a transcript ({@link adoptTranscriptions}), and what that page needs to let it
 *  go: each file's scratch name, under which it wrote what it heard, and the extracts it read. */
interface VoicePrepassMeta {
  kind: "voice_prepass";
  items: Array<{ scratch: string; wavs: string[] }>;
}

function prepassMetaOf(meta: JobMeta): VoicePrepassMeta {
  return {
    kind: "voice_prepass",
    items: (meta.kind === "transcripts" ? meta.items : [meta]).map((m) => ({
      scratch: m.scratch,
      wavs: [...m.wavs],
    })),
  };
}

/** A launch the manifest does not allow is a failure of the run, said plainly, never a crash of something else. */
function refusedLaunch(e: unknown): unknown {
  return e instanceof ModelPairingError
    ? new TranscriptionFailure("engine_failed", `the speech engine was not started: ${e.message}`, {
        cause: e,
      })
    : e;
}

/** Whether a launch of the model file `args` name is a processor launch (the launch with `-ng`): when the caller asked
 *  for one, and always for a file the manifest does not allow on the graphics chip. */
function enginePath(args: readonly string[], cpuOnly: boolean): boolean {
  try {
    return launchPlan(args, cpuOnly).cpuOnly;
  } catch (e) {
    throw refusedLaunch(e);
  }
}

/** The last check on the arguments about to be spawned. */
function checkLaunch(argv: readonly string[]): void {
  try {
    assertLaunchArgv(argv);
  } catch (e) {
    throw refusedLaunch(e);
  }
}

/** Say on each transcription's meta whether this launch carries the engine's word times, before the job is made from
 *  it: the page that ran it and a page that takes it over after a crash both read it when the words are kept. It is
 *  written only when true, so a launch without them leaves the meta exactly as 0.27.0 made it. */
function noteWordTimes(meta: JobMeta, on: boolean): void {
  for (const m of meta.kind === "transcripts" ? meta.items : [meta]) {
    if (on) m.wordTimes = true;
    else delete m.wordTimes;
  }
}

/** Say on each transcription's meta whether this launch carries the voice filter, or follows its own launch that read the
 *  file (speechVoiceFilter.ts), before the job is made from it: the commit point reads it, for the page that ran it and
 *  for one that takes it over after a crash. Written at every launch of the run, so it describes the launch whose output
 *  is read, and only when true, so a launch without the filter leaves the meta as it was. */
function noteVoiceFilter(meta: JobMeta, on: (m: TranscriptJobMeta) => boolean): void {
  for (const m of meta.kind === "transcripts" ? meta.items : [meta]) {
    if (on(m)) m.voiceFilter = true;
    else delete m.voiceFilter;
  }
}

/** The seconds of audio the files a launch's arguments name hold (each `-f`, a 16 kHz extract), or null when one of them
 *  cannot be measured. */
async function secondsHeard(
  ctx: ClientToolContext,
  args: readonly string[],
): Promise<number | null> {
  let total = 0;
  for (let i = 0; i + 1 < args.length; i++) {
    if (args[i] !== "-f") continue;
    const seconds = await wavSeconds(ctx, args[i + 1]);
    if (seconds === null) return null;
    total += seconds;
  }
  return total;
}

/** A run made with the voice filter by an engine without our patch (speechVoiceFilter.ts): its JSON has no record of what
 *  the filter heard, and its word times are on the clock of the audio the filter shortened. The commit point refuses it
 *  and nothing of it is kept; the request is run again without the filter, which no launch of this session carries any
 *  more. An engine failure by its reason, should it ever reach a caller. */
class VoiceFilterRefused extends TranscriptionFailure {
  constructor() {
    super(
      "engine_failed",
      "the speech engine ran its voice filter without the patch that keeps word times on the file's clock",
    );
    this.name = "VoiceFilterRefused";
  }
}

/** This session met an engine that cannot run the voice filter (one without our patch, or whose filter's own launch
 *  failed): no launch carries the filter any more. An update brings a new engine and a new session. */
let engineUnpatched = false;

/** Where the installer's copy of the voice filter's model is, once this session has looked: its path when it is the
 *  pinned file, null when it is missing or another file. Looked at once a session (the installer's files do not change
 *  while the app runs). */
let voiceModel: Promise<string | null> | null = null;

/** What about the voice filter was already reported this session: each kind once. */
const reportedVoiceFilter = new Set<string>();

/** Tell the app's error reports, once a session for each kind, why a launch goes without the voice filter. Only the kind
 *  leaves the machine: never a path. */
function reportVoiceFilter(
  kind: "model_missing" | "model_wrong" | "engine_unpatched" | "filter_failed" | "filter_timeout",
): void {
  if (reportedVoiceFilter.has(kind)) return;
  reportedVoiceFilter.add(kind);
  const why = {
    model_missing: "its model file is not in the app, so transcription runs without it",
    model_wrong: "its model file is not the pinned one, so transcription runs without it",
    engine_unpatched:
      "the speech engine wrote no record of it (an engine without the patch), so transcription runs without it",
    filter_failed:
      "the speech engine's launch that runs it alone failed, so transcription runs without it",
    filter_timeout:
      "the speech engine's launch that runs it alone went past its time and was stopped, so transcription runs without it",
  }[kind];
  reportAppError(`speech_voice_filter_${kind}: ${why}`);
}

/** A path of the install as Tauri can name it on Windows (`\\?\C:\…`), without its verbatim prefix. */
function withoutVerbatim(path: string): string {
  return path.startsWith("\\\\?\\") ? path.slice(4) : path;
}

async function lookForVoiceModel(ctx: ClientToolContext): Promise<string | null> {
  let path: string;
  try {
    const { resolveResource } = await import("@tauri-apps/api/path");
    path = withoutVerbatim(await resolveResource(VOICE_FILTER_RESOURCE));
  } catch {
    reportVoiceFilter("model_missing");
    return null;
  }
  const probe = await ctx.store.probeMedia(path, 0).catch(() => null);
  if (!probe) {
    reportVoiceFilter("model_missing");
    return null;
  }
  if (!isPinnedVoiceModel(probe)) {
    reportVoiceFilter("model_wrong");
    return null;
  }
  return path;
}

/** The installer's copy of the voice filter's model when the filter may run for a launch now, or null: while the remote
 *  switch `speech_voice_filter` is on, the copy is the pinned file and this session has not met an engine without our
 *  patch. Never throws: anything that keeps the filter off is a launch as before it existed. */
async function voiceFilterModelNow(ctx: ClientToolContext): Promise<string | null> {
  if (!exportFlag("speech_voice_filter") || engineUnpatched) return null;
  voiceModel ??= lookForVoiceModel(ctx).catch(() => null);
  return voiceModel;
}

/** The arguments that turn the voice filter on for a decoding launch now (speechVoiceFilter.ts, `voiceFilterArgs`): when
 *  it may run and the mode decodes with it (cutting). Masking, the filter runs in a launch of its own before the decode
 *  ({@link engineFor}), and the decode carries none of it. */
async function voiceFilterLaunchArgs(ctx: ClientToolContext): Promise<string[]> {
  if (spansFirst()) return [];
  const model = await voiceFilterModelNow(ctx);
  return model ? voiceFilterArgs(model) : [];
}

/** Whether the voice filter may hear a file asked for now: the switch is on, the installer's copy of its model is the
 *  pinned file and this session has met no engine that cannot run it. What a request's join key and its run go by. */
async function filterMayHear(ctx: ClientToolContext): Promise<boolean> {
  return (await voiceFilterModelNow(ctx)) !== null;
}

/** Tests only: a session that has not looked for the filter's model, met no unpatched engine and reported nothing. */
export function __resetVoiceFilter(): void {
  engineUnpatched = false;
  voiceModel = null;
  reportedVoiceFilter.clear();
}

/** Say on each transcription's meta how this launch was made, for the speech sample (speechFacts.ts), before the job is made
 *  from it, so that a page that takes the run over after a crash reports it as the page that ran it would have. Written at
 *  every launch of the run, so it describes the one whose words are kept; a fact that does not apply is left out, and the
 *  net run's mark (`net`, put on the meta when the run was made) stays. Nothing is written while the build keeps the facts
 *  dark, so a launch of such a build leaves the meta exactly as it was. */
function noteLaunch(
  meta: JobMeta,
  how: {
    ng: boolean;
    held: boolean;
    mf: string;
    dtw: DtwState | undefined;
    lead: LeadClass | undefined;
  },
): void {
  if (!speechFactsOn()) return;
  for (const m of meta.kind === "transcripts" ? meta.items : [meta]) {
    m.notes = {
      ...(m.notes?.net ? { net: true as const } : {}),
      ...(how.ng ? { ng: true as const } : {}),
      ...(how.held ? { held: true as const } : {}),
      mf: how.mf,
      ...(how.dtw ? { dtw: how.dtw } : {}),
      ...(how.lead ? { lead: how.lead } : {}),
    };
  }
}

/** What the speech sample says about how a run was made: what its launch wrote on its meta (the page that took the run over
 *  reads the same) and the language it was asked for. Nothing while the build keeps the facts dark. */
function notesOf(meta: TranscriptJobMeta | undefined): { notes?: SpeechRunNotes } {
  if (!meta || !speechFactsOn()) return {};
  return { notes: { ...meta.notes, ...(meta.requested ? { lang: meta.requested } : {}) } };
}

/** The audio files a launch with `args` is handed: the value of each `-f`. */
function heardBy(args: readonly string[]): string[] {
  return args.flatMap((a, i) => (a === "-f" && i + 1 < args.length ? [args[i + 1]] : []));
}

/** What a launch of `files` adds for the engine's own word times (speechWordTimes.ts): the arguments when the rule allows
 *  them for this model file and engine path and the voice starts later than a second into the ONE file the launch hears,
 *  else nothing; and, for the speech sample, where that voice starts (the rule's own input, null when nothing was measured:
 *  the rule cannot apply, or the launch hears several files). Nothing is read from the audio while the rule cannot apply,
 *  so a build, a model or a PC where it is off does no more than it did. A launch over several files never carries them.
 *  Never throws. */
async function alignmentFor(
  ctx: ClientToolContext,
  files: readonly string[],
  input: { size: string; cpuOnly: boolean },
): Promise<{ args: string[]; voice: VoiceStart | null }> {
  if (!wordTimesPossible(input)) return { args: [], voice: null };
  const voice = files.length === 1 ? await measureVoiceStart(ctx.store, files[0]) : null;
  return { args: wordTimesArgs({ ...input, voice: voice ?? { kind: "unknown" } }), voice };
}

/** For each of the audio files `wavs` a run over several files was about to hear: would a launch of that file ALONE carry
 *  the alignment (speechWordTimes.ts)? `model` is the file the run would launch and `key` its manifest key; the engine
 *  path is the one the launch would take now. Nothing is read, and nothing can fail, while the rule cannot apply. */
async function alignedAlone(
  ctx: ClientToolContext,
  model: string,
  key: string,
  wavs: readonly string[],
): Promise<boolean[]> {
  if (!wordTimesOn()) return wavs.map(() => false);
  let cpuOnly: boolean;
  try {
    cpuOnly = enginePath(["-m", model], cpuOnlyNow());
  } catch {
    return wavs.map(() => false); // the launch itself says what is wrong with the file
  }
  const input = { size: key, cpuOnly };
  if (!wordTimesPossible(input)) return wavs.map(() => false);
  const answers: boolean[] = [];
  // The files are read one after the other, and a read that does not answer within the guard ends the reading: the files after
  // it stay in the shared run as they would today, so the run starts after one guard, never one per file (a launch over
  // several files carries nothing; each late file is measured again at its own launch).
  let stalled = false;
  for (const wav of wavs) {
    const voice: VoiceStart = stalled
      ? { kind: "unknown" }
      : await measureVoiceStart(ctx.store, wav);
    if (voice.kind === "unknown" && voice.stalled) stalled = true;
    answers.push(wordTimesArgs({ ...input, voice }).length > 0);
  }
  return answers;
}

/** What a launch that carried the alignment left at its output path: a JSON, nothing, or something that is not one. */
async function outputState(
  ctx: ClientToolContext,
  meta: TranscriptJobMeta,
): Promise<AlignmentOutput> {
  const json = `${meta.scratch}.json`;
  try {
    if (!(await ctx.store.exists(json))) return "missing";
    JSON.parse(await ctx.store.readText(json));
    return "readable";
  } catch {
    return "unreadable";
  }
}

/** The engine for one run of whisper-cli with `args`, and the way to let go of it afterwards.
 *
 *  In the app, whisper is a job of the app process: a crash of the page neither stops it nor loses its
 *  words, and the next page finishes it ({@link adoptTranscriptions}) from `meta`, which the job carries.
 *  The jobs are let go of only by `release`, which the caller calls once the words are kept, or it failed.
 *
 *  `engine` runs it on the GPU, or off it where the GPU is known to crash. A GPU that crashes is retried
 *  ONCE with it off (-ng): when that works, this machine stays off it for a while, and when it crashes too
 *  the GPU was not the cause and nothing is remembered.
 *
 *  Each launch is its own job with its own abort, registered with the status-bar chip's store (S2-05): Cancel
 *  stops THAT run and no other, whoever else is running. The caller's own signal (Stop) ends it too. A run
 *  stopped either way exits non-zero, and that is not a crash of the chip: it is not retried, and it is
 *  answered as what it was. `info` says what the run is for, so the chip can title it. */
async function engineFor(
  ctx: ClientToolContext,
  args: string[],
  meta: JobMeta,
  info: RunInfo,
  /** The manifest key of the model file the run is made with: the engine's word times are measured for particular files
   *  only (speechWordTimes.ts, WORD_TIMES_MODELS). */
  size: string,
  /** Whether the voice filter may hear this run, as things stood when it was asked (see `joinKeyOf`): never when the
   *  switch was off, whatever it says by the time the engine starts. */
  filterOn: boolean,
): Promise<{ engine: () => Promise<EngineRun>; release: () => Promise<void> }> {
  const sup = await jobSupervisor();
  const jobs: string[] = [];
  /** How the run was stopped, if it was: shared by the launches of one run, so a stop never leads to a retry. */
  const stopped: { by: StopReason | null } = { by: null };
  /** Set once a launch with the alignment has failed: no later launch of this run carries it. */
  let alignmentFailed = false;
  /** Where the voice started in the one file the launch heard, as the speech sample says it, once a launch measured it (the
   *  launch after a failed alignment measures nothing and reports what the first one found). */
  let lead: LeadClass | undefined;
  /** The graphics chip was being kept off when this run began (the hold after a crash): read once, at the first launch. */
  let chipHeld = false;
  /** The arguments the decoding launches are made from: `args`, less the files the filter heard no voice in when it ran
   *  first in a launch of its own (masking). */
  let decoding: string[] = args;
  /** The files of the run the filter, run first in a launch of its own, wrote a record of (masking): their decode carries
   *  none of it, and what it heard is what the commit point reads. A file it wrote none of is decoded as before it. */
  let heardFirst: ReadonlySet<TranscriptJobMeta> = new Set();
  /** The extracts the decode reads instead of a file whose voice starts late (masking), each cut from that file's own:
   *  made, and held, for the decode's launches only. */
  const lates: Array<{ wav: string; late: string; fromS: number }> = [];
  const launch = async (
    cpuOnly: boolean,
    afterCrash: boolean,
    /** For the launch that runs the filter alone over the run's files (masking): the filter's model, and how long the
     *  launch may go before it is stopped (speechVoiceFilter.ts, `prepassTimeoutMs`). */
    filterAlone?: { model: string; timeoutMs: number },
  ): Promise<EngineRun> => {
    // THE place whisper-cli is started (the test "where the engine is started" in speechModelRun.test.ts walks the
    // sources for any other). The model file `args` name says which path it may take: a file the manifest restricts
    // to the processor is launched with `-ng` whatever was asked, so it can never run on the graphics chip, and the
    // final arguments are checked once more just before the spawn.
    // An engine this PC refused to start often enough this session is not started again until the person asks
    // (speechEngineStart.ts): every caller is answered with that refusal, and nothing is launched.
    const refused = engineRefusedNow();
    if (refused) throw new SpeechEngineUnavailableError(refused);
    const base = filterAlone === undefined ? decoding : filesOf(decoding);
    const onProcessor = enginePath(base, cpuOnly);
    // The voice filter (speechVoiceFilter.ts), decided here so that every launch of every run carries it while it may run:
    // the first, the one after a crash of the graphics chip (`-ng`) and the one made again without the alignment. When
    // the filter runs alone first (masking), that launch is the filter's and the decode carries none of it.
    const filter =
      filterAlone === undefined
        ? filterOn
          ? await voiceFilterLaunchArgs(ctx)
          : []
        : spansOnlyArgs(filterAlone.model);
    const id = `whisper-${scratchToken()}`;
    jobs.push(id);
    // Decided here, at the spawn, from the path this launch takes and the audio it will be handed (speechWordTimes.ts).
    // While the rule cannot apply nothing is awaited, so such a launch is started exactly as it was. Never with the voice
    // filter: the alignment's own times stay on the clock of the audio the filter shortened (the launch guard refuses the
    // two together), and the filter runs on every launch while the alignment is in no build.
    const alignment = { size, cpuOnly: onProcessor };
    const aligned: { args: string[]; voice: VoiceStart | null } =
      filter.length > 0 || alignmentFailed || !wordTimesPossible(alignment)
        ? { args: [], voice: null }
        : await alignmentFor(ctx, meta.kind === "transcript" ? heardBy(base) : [], alignment);
    const wordTimes = aligned.args;
    if (aligned.voice) lead = leadOf(aligned.voice);
    noteWordTimes(meta, wordTimes.length > 0);
    noteVoiceFilter(meta, (m) => filter.length > 0 || heardFirst.has(m));
    noteLaunch(meta, {
      ng: onProcessor,
      held: chipHeld,
      mf: size,
      dtw: alignmentFailed ? "r" : wordTimes.length > 0 ? "1" : undefined,
      lead,
    });
    const run = onProcessor
      ? [...base, "-ng", ...wordTimes, ...filter]
      : [...base, ...wordTimes, ...filter];
    checkLaunch(run);
    const own = new AbortController();
    const both = eitherSignal(ctx.signal, own.signal);
    // The filter alone prints no progress, so the live check never stops it: it has a time of its own instead.
    let timedOut = false;
    const timer = filterAlone
      ? setTimeout(() => {
          timedOut = true;
          own.abort();
        }, filterAlone.timeoutMs)
      : undefined;
    const watch = watchSpeechRun({
      ...info,
      id,
      cpuOnly: onProcessor,
      afterCrash,
      stop: (how) => {
        stopped.by ??= how;
        own.abort();
      },
      readLog: sup
        ? async () => (await sup.list()).find((v) => v.id === id)?.stderr_head ?? null
        : undefined,
    });
    try {
      const result = sup
        ? await runAsJob(
            sup,
            {
              id,
              lane: id,
              program: "whisper-cli",
              args: run,
              // The filter alone is a job of its own kind: a page that takes it over after a crash lets it go and never
              // finishes it as a transcript, which it is not.
              meta: {
                ...((filterAlone ? prepassMetaOf(meta) : { ...meta }) as unknown as Record<
                  string,
                  unknown
                >),
                // Nobody waits on the index's runs: the app runs them below normal priority (background.rs).
                ...(ctx.background ? { background: true } : {}),
              },
            },
            both.signal,
            watch.onStdout,
          )
        : await ctx.runner.run("whisper-cli", run, both.signal, undefined, watch.onStdout);
      // A start the engine was refused is counted, and reported once per kind (speechEngineStart.ts).
      const refusal = noteEngineLaunch(result);
      if (refusal) reportAppError(refusal);
      const end = watch.finish(result.code, stopped.by);
      return {
        ...result,
        ...(wordTimes.length > 0 ? { wordTimes: true } : {}),
        ...(end.startupS === null ? {} : { startupS: end.startupS }),
        ...(stopped.by ? { stoppedBy: stopped.by } : {}),
        ...(end.liveProjectedS === null ? {} : { liveProjectedS: end.liveProjectedS }),
        ...(timedOut ? { timedOut: true } : {}),
      };
    } catch (e) {
      watch.finish(null, stopped.by);
      throw e;
    } finally {
      clearTimeout(timer);
      both.off();
    }
  };
  /** A launch, and when it carried the alignment and failed, ONE more of the same run without it: the launch 0.27.0
   *  made, so a PC the alignment does not run on gets today's words and never a failed transcription. It is settled
   *  before the chip-crash check below sees the result, so a failed alignment is never read as a crash of the chip and
   *  never keeps it off; a stop is never retried (speechWordTimes.ts, retryWithoutWordTimes). */
  const launchWithFallback = async (cpuOnly: boolean, afterCrash: boolean): Promise<EngineRun> => {
    const run = await launch(cpuOnly, afterCrash);
    if (!run.wordTimes || meta.kind !== "transcript") return run;
    const retry = retryWithoutWordTimes({
      carried: true,
      stopped: stopped.by !== null || ctx.signal?.aborted === true,
      code: run.code,
      stdout: run.stdout,
      stderr: run.stderr,
      output: run.code === 0 ? await outputState(ctx, meta) : "missing",
    });
    if (!retry) return run;
    alignmentFailed = true;
    await ctx.store.remove(`${meta.scratch}.json`).catch(() => undefined);
    // The failed launch's job is let go of before the retry starts: a page that takes the run over after a crash finds one job
    // of it, never two that share one scratch name (the failed one's finish would remove the retry's output).
    const failed = jobs.pop();
    if (failed) await sup?.forget(failed).catch(() => undefined);
    return launch(cpuOnly, afterCrash);
  };
  /** Masking (speechVoiceFilter.ts, `spansFirst`): the filter alone, in a launch of its own over the run's files, before
   *  the decode. A file it heard no voice in gets its no-speech output at once and leaves the decode; when no file had
   *  voice nothing is decoded, and that launch is the run (`done`). A file it wrote no record of (one it could not read)
   *  is decoded as before the filter, and the other files keep what it heard in them. An engine that wrote no record of
   *  any file is one without our patch (it reads the filter's flag as an unknown argument, prints its usage and exits 0),
   *  and a launch of the filter that failed or went past its time is one whose filter cannot run here: either way the run
   *  is decoded as before the filter, the session's launches go without it, and that is reported once. A person's Cancel
   *  is the run's end, as for any launch. Null when the filter does not run first. */
  const filterFirst = async (): Promise<{ done: EngineRun | null } | null> => {
    if (!filterOn || !spansFirst()) return null;
    const model = await voiceFilterModelNow(ctx);
    if (!model) return null;
    const items = meta.kind === "transcripts" ? meta.items : [meta];
    const audioS = info.spanS ?? (await secondsHeard(ctx, decoding));
    const launched = jobs.length;
    const run = await launch(true, false, { model, timeoutMs: prepassTimeoutMs(audioS) });
    // The filter alone is over: its job is let go before the decode takes over, so a page that takes the run over after a
    // crash finds the decode's job alone, never two that share one scratch name.
    if (jobs.length > launched) await retire(jobs[jobs.length - 1]);
    if (stopped.by || ctx.signal?.aborted) return { done: run };
    if (run.timedOut || (!engineCouldNotStart(run) && run.code !== 0)) {
      engineUnpatched = true;
      reportVoiceFilter(run.timedOut ? "filter_timeout" : "filter_failed");
      return null;
    }
    if (engineCouldNotStart(run)) return { done: run };
    const heard: Array<{ speech: unknown; record: SpeechRecord } | null> = [];
    for (const m of items) heard.push(await filterOutput(ctx.store, m));
    if (heard.every((h) => h === null)) {
      // An engine writes nothing for audio that is not there (a window past the end of the file's audio), which says
      // nothing of its patch.
      const inputs = items.map((_, i) => nthFile(decoding, i) ?? "");
      if ((await Promise.all(inputs.map((w) => holdsNothing(ctx, w)))).every(Boolean)) return null;
      engineUnpatched = true;
      reportVoiceFilter("engine_unpatched");
      return null;
    }
    heardFirst = new Set(items.filter((_, i) => heard[i] !== null));
    const silent = new Set<number>();
    for (const [i, m] of items.entries()) {
      const h = heard[i];
      if (!h || h.record.found) continue;
      silent.add(i);
      await ctx.store.writeText(
        `${m.scratch}.json`,
        JSON.stringify({ result: { language: null }, speech: h.speech, transcription: [] }),
      );
    }
    if (silent.size === items.length) return { done: run };
    // A file whose voice starts late is decoded from where it starts, from an extract of its own, so a long intro does not
    // decide the language of the speech after it (speechVoiceFilter.ts, `decodeFrom`).
    for (const [i, m] of items.entries()) {
      const h = heard[i];
      const fromS = !h || silent.has(i) ? 0 : decodeFrom(voiceHeardOf(h.record));
      const wav = nthFile(decoding, i);
      if (fromS <= 0 || wav === null) continue;
      const late = `${wav.replace(/\.wav$/i, "")}.from${Math.round(fromS * 1000)}.wav`;
      lates.push({ wav, late, fromS });
      m.decodedFromMs = Math.round(fromS * 1000);
      m.wavs = [...m.wavs, late];
      decoding = withFile(decoding, i, late);
    }
    decoding = withoutFiles(decoding, silent);
    return { done: null };
  };
  /** Let a launch's job go once it has ended, so it is no longer one of this run's (`release` lets the rest go). */
  const retire = async (id: string): Promise<void> => {
    if (sup && (await sup.forget(id).catch(() => false))) jobs.splice(jobs.indexOf(id), 1);
  };
  const engine = async (): Promise<EngineRun> => {
    // A file that may only run on the processor makes this a processor run from its first launch: no chip is tried,
    // so a crash is never taken for the chip's and no hold is kept for it.
    chipHeld = cpuOnlyNow();
    const asked = await filterFirst();
    if (asked?.done) return asked.done;
    return holdingWavs(
      ctx.store,
      lates.map((l) => l.late),
      async () => {
        for (const l of lates) await extractWav(ctx, l.wav, l.late, { start: l.fromS, end: null });
        const cpuOnly = chipHeld || enginePath(decoding, false);
        const first = await launchWithFallback(cpuOnly, false);
        if (stopped.by || cpuOnly || ctx.signal?.aborted || !isGpuCrash(first)) return first;
        const second = await launchWithFallback(true, true);
        if (stopped.by) return second;
        const worked = second.code === 0;
        if (worked) holdCpuOnly(first.code);
        reportGpuCrash(first.code, worked);
        return second;
      },
    );
  };
  const release = async (): Promise<void> => {
    for (const id of jobs) await sup?.forget(id).catch(() => undefined);
  };
  return { engine, release };
}

/** Where a run of whisper is read and its transcript kept: a project's store, or for a run adopted
 *  after a crash of the page, the app's own filesystem (no project is needed). */
interface ScratchIO {
  exists(path: string): Promise<boolean>;
  readText(path: string): Promise<string>;
  remove(path: string): Promise<void>;
  appCache(): Promise<AppCache | null>;
}

/** Where the launch that runs the voice filter alone writes what it heard in one file (masking): beside the file's own
 *  output, under the run's scratch name. */
const filterOutputOf = (scratch: string): string => `${scratch}.voice`;

/** What the launch that ran the voice filter alone wrote for one file of the run: the `speech` block as the engine wrote
 *  it and as read (speechVoiceFilter.ts, `readSpeechRecord`), or null when it wrote none that can be read. */
async function filterOutput(
  io: Pick<ScratchIO, "exists" | "readText">,
  meta: TranscriptJobMeta,
): Promise<{ speech: unknown; record: SpeechRecord } | null> {
  const json = `${filterOutputOf(meta.scratch)}.json`;
  try {
    if (!(await io.exists(json))) return null;
    const data = JSON.parse(await io.readText(json)) as { speech?: unknown };
    const record = readSpeechRecord(data);
    return record ? { speech: data.speech, record } : null;
  } catch {
    return null;
  }
}

/** The arguments of the launch that runs the voice filter alone, from a decoding launch's: its model and each `-f`, and
 *  each `-of` under the filter's own name ({@link filterOutputOf}), so the nth output is still the nth file's. */
function filesOf(args: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i + 1 < args.length; i++) {
    if (args[i] === "-m" || args[i] === "-f") out.push(args[i], args[++i]);
    else if (args[i] === "-of") out.push("-of", filterOutputOf(args[++i]));
  }
  return out;
}

/** The file at place `n` of a launch's arguments (counting from 0 by `-f`), or null when it has fewer. */
function nthFile(args: readonly string[], n: number): string | null {
  let seen = 0;
  for (let i = 0; i + 1 < args.length; i++)
    if (args[i] === "-f" && seen++ === n) return args[i + 1];
  return null;
}

/** A launch's arguments with the file at place `n` (counting from 0 by `-f`) read from `wav` instead. */
function withFile(args: readonly string[], n: number, wav: string): string[] {
  let seen = 0;
  return args.map((a, i) => (i > 0 && args[i - 1] === "-f" && seen++ === n ? wav : a));
}

/** A decoding launch's arguments without the files at the places `drop` names (counting from 0 by `-f`, with the `-of`
 *  at the same place). */
function withoutFiles(args: readonly string[], drop: ReadonlySet<number>): string[] {
  const out: string[] = [];
  const seen = { "-f": 0, "-of": 0 };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if ((a === "-f" || a === "-of") && i + 1 < args.length) {
      if (!drop.has(seen[a]++)) out.push(a, args[i + 1]);
      i++;
    } else out.push(a);
  }
  return out;
}

/** One app_error per outcome per session: a GPU that crashes does so on every file, and the telling
 *  is the same each time. Only the exit status and whether the CPU run worked leave the machine. */
const reportedGpuCrashes = new Set<string>();
function reportGpuCrash(code: number | null, cpuWorked: boolean): void {
  const key = `${code}|${cpuWorked}`;
  if (reportedGpuCrashes.has(key)) return;
  reportedGpuCrashes.add(key);
  reportAppError(
    `speech_gpu_crash: exit ${code}, ` +
      (cpuWorked
        ? "the CPU run worked and the GPU is off until it is tried again"
        : "the CPU run failed too"),
  );
}

/** A run of whisper, as whoever finishes it needs it: the page that started it, or the next one. */
interface TranscriptJobMeta {
  kind: "transcript";
  /** The app-cache key its transcript is kept under; null when the file has no identity. */
  key: string | null;
  /** What another request for the same transcript joins while it runs. */
  once: string;
  /** whisper's output base (`-of`): it writes `<scratch>.json`. */
  scratch: string;
  /** Where its clock starts on the file's, for a window cut out on its own. */
  shiftMs: number;
  /** The 16 kHz extracts it reads. */
  wavs: string[];
  /** The beam the engine was run with, and the model file it ran on. Absent on a job a page of an
   *  earlier version started: that ran at the engine's default, which is acceptable for everything. */
  beam?: number;
  variant?: ModelVariant;
  /** The language the caller asked for ("auto" when it named none). */
  requested?: string;
  /** The language the engine was told all the same, for a part of a file whose language an earlier part decided
   *  (speechParts.ts). Its transcript is kept for the language that was asked for, and says nothing about what this PC
   *  hears next. Written only when there is one. */
  told?: string;
  /** True for a window cut on its file's own clock ({@link WhisperCppJson.clock}). Written only then. LOCAL. */
  fileClock?: boolean;
  /** The key of the whole file's transcript, for a part of one: a Cancel of this run is a Cancel of the file. Written
   *  only when it is not `key`. */
  cancels?: string | null;
  /** True for the run that replaced one refused for being narrower than its language needs. */
  rerun?: boolean;
  /** What the chip shows of this run if a page that did not start it takes it over after a crash (F4): the
   *  file's name, what asked for it, and how much audio it reads. LOCAL: the meta stays in the app process,
   *  and the app process outlives a page, never a version of the app, so a run adopted always carries them. */
  label?: string;
  purpose?: SpeechPurpose;
  spanS?: number | null;
  /** True when the engine was launched with the word-times arguments (speechWordTimes.ts), so its output is read
   *  the way it was made, by the page that ran it and by one that adopts it. LOCAL, like the three above: written
   *  only when true, so a launch without them leaves the meta as it was, and never sent anywhere. */
  wordTimes?: boolean;
  /** How this run was made, for the speech sample (speechFacts.ts): what its launch knew (the processor forced, the chip kept
   *  off, the model file, the first-word arguments, where the voice started) and whether it is the net run. LOCAL, like the
   *  fields above, and written only by a build that tells these facts. */
  notes?: SpeechRunNotes;
  /** True when the engine was launched with the voice filter (speechVoiceFilter.ts): the commit point then needs the
   *  patched engine's record of what the filter heard, and the transcript is kept under the filter's own key. LOCAL like
   *  the fields above, written only when true. */
  voiceFilter?: boolean;
  /** Where the decode of this file started, in ms on the clock of the audio the run was handed, when the filter ran first
   *  and heard its voice start late (masking, speechVoiceFilter.ts `decodeFrom`): the decode read an extract of its own
   *  that starts there, and the commit point moves its words back by this before it reads the filter's record. LOCAL like
   *  the fields above, written only when the decode did not start at 0. */
  decodedFromMs?: number;
}

/** A run of whisper made into its transcript and kept: the one finish, for the page that ran it
 *  and for a page that adopted it after a crash. Its JSON is read, moved onto the file's timeline
 *  and put in the app cache; the scratch output is removed, whatever happens. */
async function finishWhisper(
  io: ScratchIO,
  meta: TranscriptJobMeta,
  run: EngineRun,
  signal?: AbortSignal,
  /** One file of a run over several: its words are kept if ITS output is there and whole, whatever the
   *  run's exit status says about the files after it, and the run is reported once by whoever ran it. */
  batch = false,
): Promise<ParsedTranscript> {
  const json = `${meta.scratch}.json`;
  try {
    if (batch ? !(await io.exists(json)) : run.code !== 0 || !(await io.exists(json))) {
      // Stop kills the sidecar, so the exit code describes the KILL, not the transcription:
      // it surfaced as `whisper-cli failed (code=-1): cancelled`, which reads as a broken
      // install rather than as the thing the user just asked for.
      if (signal?.aborted) throw new Error("transcription cancelled");
      // The person pressed Cancel on this run, or the live check stopped it for being too slow: each is
      // answered as what it was, never as a failure of the engine (S2-05, S2-02).
      if (run.stoppedBy === "person") throw new SpeechCancelledError();
      if (run.stoppedBy === "too_slow")
        throw new SpeechDeferredError(
          { why: "cap", projectedS: run.liveProjectedS ?? null, capS: CAP_S },
          { stopped: true },
        );
      if (run.stderr === "cancelled") throw new Error("transcription cancelled");
      // The engine could not start at all (a refused start, or Windows ending it before it printed a word): the PC's
      // state, never this file's (speechEngineStart.ts).
      if (engineCouldNotStart(run)) throw new SpeechEngineUnavailableError(run);
      // whisper-cli prints its usage and exits 0 for a language it does not know, so the cause is
      // in the output, not in the exit status.
      const rejected = /error: unknown language '([^'\r\n]*)'/.exec(run.stderr);
      throw new TranscriptionFailure(
        rejected ? "language_rejected" : "engine_failed",
        rejected
          ? `the speech engine did not accept the language "${rejected[1].slice(0, 40)}"`
          : batch && run.code === 0
            ? `the speech engine made no transcript of this file: ${stderrExcerpt(run.stderr, 200)}`
            : `whisper-cli failed (code=${run.code}): ${stderrExcerpt(run.stderr, 200)}`,
      );
    }
    let data: WhisperCppJson;
    try {
      data = JSON.parse(await io.readText(json)) as WhisperCppJson;
    } catch (e) {
      // A run that died while writing this file's output leaves it cut short. Only a batch can have a file
      // whose turn had not come and one it was in the middle of, so only there is it said and retried alone.
      if (!batch) throw e;
      throw new TranscriptionFailure(
        "engine_failed",
        `the speech engine's output for this file was cut short (code=${run.code})`,
      );
    }
    // The commit point, before anything reaches the cache and once the language is known: a run made
    // with a file or a setting its language does not allow (speechModel.ts, speechDecoding.ts) is refused
    // here, whoever finishes it, the page that ran it or a page that adopted it. It is never kept.
    //
    // The voice filter first (speechVoiceFilter.ts). A launch with it whose JSON holds no record of what it heard came
    // from an engine without our patch: its word times are on the clock of the audio the filter shortened, so it is
    // refused here and never kept, the caller runs the request again, and no launch of this session carries the filter
    // any more. A launch without the filter has nothing of it read or kept. When the filter ran alone first (masking),
    // its record of this file is beside the decode's output, and is read from there, once the words of a decode that
    // started where a late voice does are moved back onto the clock that record is on.
    if (meta.decodedFromMs) shiftWhisperJson(data, meta.decodedFromMs);
    if (meta.voiceFilter === true && data.speech === undefined) {
      const first = await filterOutput(io, meta);
      if (first) data.speech = first.speech as WhisperCppJson["speech"];
    }
    const heard = meta.voiceFilter === true ? readSpeechRecord(data) : null;
    if (meta.voiceFilter === true && heard === null) {
      engineUnpatched = true;
      reportVoiceFilter("engine_unpatched");
      throw new VoiceFilterRefused();
    }
    if (meta.voiceFilter !== true) delete data.speech;
    // The filter heard no voice in the file: it has no language, so nothing is remembered and no width is asked of the
    // run (one that decoded nothing cannot be too narrow, and an unknown language is acceptable only at the widest beam).
    // It is kept as no speech, and the launch it took is the only one.
    const noVoice = heard !== null && !heard.found;
    const detected = noVoice ? "" : detectedLanguage(data, meta.told ?? meta.requested);
    // What this machine hears next is predicted from what it was last told it heard, so the
    // language is remembered even when this transcript is refused: it is still what was heard. Not a language the
    // engine said it was unsure of (speechDecoding.ts, sureOfLanguage): music read as speech would make the next file
    // start in a language nobody spoke. That is all its certainty decides: what is kept, and the refusal below, are as
    // for any run. Nor the language a part of a file was told: nobody heard it there.
    if (
      !noVoice &&
      meta.requested === "auto" &&
      meta.told === undefined &&
      detected &&
      sureOfLanguage(languageCallOf(run.stderr, meta, detected, batch))
    )
      rememberSpeechLanguage(detected);
    if (
      !noVoice &&
      meta.beam !== undefined &&
      !acceptableRun({ variant: meta.variant ?? MODEL_VARIANT, beam: meta.beam }, detected)
    )
      throw new WeakDecodeError(detected, meta.beam);
    shiftWhisperJson(data, meta.shiftMs);
    if (meta.fileClock) data.clock = "file";
    // Read the way the run was made, and as 0.27.0 read it when the behaviour has been switched off since.
    const parsed = parseWhisperCpp(data, meta.wordTimes === true && wordTimesOn());
    // Kept outside the project, so it is kept even when the project closed while whisper ran. A transcript the filter
    // heard is kept under its own key, which is read only while the switch is on.
    const cache = meta.key ? await io.appCache() : null;
    if (cache && meta.key) {
      const kept = await cache.put(
        TRANSCRIPTS,
        heard ? voiceFilterCacheKey(meta.key) : meta.key,
        data,
      );
      if (kept && heard && exportFlag("speech_in_parts")) {
        const told = (meta.told ?? meta.requested ?? "auto") !== "auto";
        await noteStretch(cache, meta.key, told, data);
      }
    }
    if (!batch) {
      const facts = whisperRunFacts(run.stderr);
      reportTranscription(facts, undefined, {
        beam: meta.beam,
        rerun: meta.rerun,
        ...notesOf(meta),
      });
      // The pace counts the audio the engine decoded; with the filter, as its mode decides (speechVoiceFilter.ts).
      recordSpeechRun(
        heard
          ? paceSeconds({
              audioS: facts.audioSeconds,
              reducedS: whisperVoicedSeconds(run.stderr),
              record: heard,
            })
          : facts.audioSeconds,
        facts.wallSeconds,
        backendOfRun(facts.backend),
        undefined,
        run.startupS,
      );
    }
    return parsed;
  } finally {
    await io.remove(json).catch(() => undefined);
    await io.remove(`${filterOutputOf(meta.scratch)}.json`).catch(() => undefined);
  }
}

/** List the stretch whose transcript is kept under `key`, so that others may be answered by it and joined to it
 *  (speechParts.ts). `data`: that transcript; `told`: the engine was told its language. A whole file's needs no list, one
 *  with voice that does not say its language is only ever read by its own key, and one that is not on its file's own clock
 *  is never joined to another. */
async function noteStretch(
  cache: AppCache,
  key: string,
  told: boolean,
  data: WhisperCppJson,
): Promise<void> {
  const window = windowOfKey(key);
  const record = readSpeechRecord(data);
  const language = whisperCode(data.result?.language) || null;
  if (!window?.slot || data.clock !== "file" || !record || (record.found && !language)) return;
  const onItsClock = { ...record, spans: shiftSpans(record.spans, -window.from) };
  await keepRanges(
    cache,
    window.full,
    window,
    rangesHeard({
      from: window.from,
      to: window.to,
      language,
      told,
      decodedFromMs: Math.round(1000 * decodeFrom(voiceHeardOf(onItsClock))),
      voice: record.spans,
      sentences: (data.transcription ?? []).map(({ offsets }): readonly [number, number] => [
        offsets?.from ?? 0,
        offsets?.to ?? 0,
      ]),
    }),
    window.slot,
  );
}

/** The language whisper says it transcribed: the one it detected, or the one it was told. */
function detectedLanguage(data: WhisperCppJson, requested: string | undefined): string {
  const said = whisperCode(data.result?.language);
  return said || (requested && requested !== "auto" ? whisperCode(requested) : "");
}

/** What the engine said, on stderr, about the language it detected for this run's file: the file's own detection, found by
 *  the `-f` it was given (one run reads one file; a run over several names each), or null when it said nothing that can be
 *  told to be this file's. One for another language than the output's is not this file's either. */
function languageCallOf(
  stderr: string,
  meta: TranscriptJobMeta,
  detected: string,
  batch: boolean,
): LanguageCall | null {
  const calls = whisperLanguageCalls(stderr);
  const same = (a: string, b: string): boolean => a.replace(/\\/g, "/") === b.replace(/\\/g, "/");
  const mine =
    !batch && calls.length === 1
      ? calls[0]
      : calls.find((c) => meta.wavs.some((w) => same(w, c.file)));
  return mine && whisperCode(mine.language) === detected ? mine : null;
}

/** The transcription a job of the app process is running, or null for any other job. Its meta is
 *  what this app's page wrote when it started the job: the app process outlives a page, never a
 *  version of the app. */
function transcriptMeta(v: JobView): TranscriptJobMeta | null {
  return v.meta.kind === "transcript" ? (v.meta as unknown as TranscriptJobMeta) : null;
}

/** The transcriptions of a run over several files ({@link ensureTranscripts}): each file's own
 *  meta, as the page that started the run wrote them. */
function transcriptsMeta(v: JobView): TranscriptJobMeta[] | null {
  const items = v.meta.items;
  if (v.meta.kind !== "transcripts" || !Array.isArray(items)) return null;
  return items.filter(
    (i): i is TranscriptJobMeta => !!i && (i as { kind?: unknown }).kind === "transcript",
  );
}

/** The launch that ran the voice filter alone before a decode (masking), as its page described it, or null for any other
 *  job. */
function prepassMetaOfJob(v: JobView): VoicePrepassMeta | null {
  const items = v.meta.items;
  if (v.meta.kind !== "voice_prepass" || !Array.isArray(items)) return null;
  return {
    kind: "voice_prepass",
    items: items.flatMap((i) => {
      const m = i as { scratch?: unknown; wavs?: unknown };
      return typeof m?.scratch === "string"
        ? [
            {
              scratch: m.scratch,
              wavs: Array.isArray(m.wavs) ? m.wavs.filter((w) => typeof w === "string") : [],
            },
          ]
        : [];
    }),
  };
}

async function desktopScratchIO(): Promise<ScratchIO | null> {
  try {
    const [{ TauriFs }, { appCacheFor }] = await Promise.all([
      import("./tauri"),
      import("./appCache"),
    ]);
    const fs = new TauriFs();
    return {
      exists: (p) => fs.exists(p),
      readText: (p) => fs.readTextFile(p),
      remove: (p) => fs.remove(p),
      appCache: () => appCacheFor(fs),
    };
  } catch {
    return null;
  }
}

/** This page's taking over of what a crashed page left running, once begun. */
let adoption: Promise<number> | null = null;

/** After a crash of the page (4i): the transcriptions the app process still runs, or ran while no
 *  page was there, are finished exactly as the page that started them would have: their words kept
 *  in the app cache, their scratch and audio removed, the job let go. One still running is whisper
 *  at work, so it holds the indexer's whisper turn, and a request for the same transcript waits for
 *  it instead of starting another.
 *
 *  Once per page, and before this page runs any whisper itself: every later call answers how many
 *  the first took over. Never fails; a page that cannot list the app's jobs transcribes as before. */
export function adoptTranscriptions(io?: ScratchIO): Promise<number> {
  adoption ??= adoptOrphans(io).catch(() => 0);
  return adoption;
}

async function adoptOrphans(io?: ScratchIO): Promise<number> {
  const sup = await jobSupervisor();
  if (!sup) return 0;
  const scratchIo = io ?? (await desktopScratchIO());
  if (!scratchIo) return 0;
  /** An adopted run is on the chip's list, going, with a Cancel that kills its process (F4): what its meta
   *  carries is what the page that started it knew. Nothing is listed for one that has already ended. */
  const showing = (v: JobView, m: TranscriptJobMeta | undefined) =>
    v.state === "exited"
      ? null
      : showAdoptedRun({
          id: v.id,
          purpose: m?.purpose ?? "index",
          label: m?.label ?? "a file",
          spanS: typeof m?.spanS === "number" ? m.spanS : null,
          enqueuedAt: v.queued_at,
          startedAt: v.started_at,
          stop: () => void sup.kill(v.id).catch(() => undefined),
        });
  let adopted = 0;
  const listed = await sup.list();
  /** The scratch names of the decodes still listed. Each reads the filter's record of its files and removes it as it
   *  finishes, so a launch of the filter alone that is still listed beside it (its page's jobs_forget was refused, or
   *  its page died before it could let it go) lets the record be. */
  const decodes = new Set(
    listed.flatMap((v) =>
      (transcriptsMeta(v) ?? [transcriptMeta(v)]).flatMap((m) => (m ? [m.scratch] : [])),
    ),
  );
  for (const v of listed) {
    const prepass = prepassMetaOfJob(v);
    if (prepass) {
      // The filter alone, whose page died before its decode (masking): nothing of it is a transcript. It is stopped, what
      // it wrote and the extracts it read are let go (held as any run holds them, so a run still reading one keeps it),
      // and so is its job; whoever needs the transcript asks for it again, and it runs from the start. A record a
      // listed decode reads is that decode's.
      void holdingWavs(
        scratchIo,
        prepass.items.flatMap((m) => m.wavs),
        async () => {
          await sup.kill(v.id).catch(() => false);
          await whenJobEnds(sup, v.id);
          for (const m of prepass.items)
            if (!decodes.has(m.scratch))
              await scratchIo.remove(`${filterOutputOf(m.scratch)}.json`).catch(() => undefined);
        },
      )
        .catch(() => undefined)
        .finally(() => void sup.forget(v.id).catch(() => undefined));
      continue;
    }
    const together = transcriptsMeta(v);
    if (together) {
      adopted++;
      // One run over several files: held until every file's words are kept, finished one by one from the
      // output each was given, and let go of once.
      const turn = adoptTurn("whisper");
      const ended = whenJobEnds(sup, v.id);
      const shown = showing(v, together[0]);
      const finishing = together.map((m) => {
        const finished = holdingWavs(scratchIo, m.wavs, async () => {
          const job = await ended;
          if (!job) throw new Error("the app process no longer has this transcription");
          const result = jobResult(job);
          return finishWhisper(
            scratchIo,
            m,
            shown?.stoppedByPerson() ? { ...result, stoppedBy: "person" } : result,
            undefined,
            true,
          );
        });
        // A failure reaches whoever joins it; nobody else is waiting on it. A file the person stopped is
        // theirs to ask for again, and nothing starts it behind their back (F7).
        finished.catch((e: unknown) => {
          if (isSpeechCancelled(e)) markRunCancelledByPerson(m.cancels ?? m.key);
        });
        joinable(m.once, finished);
        return finished;
      });
      void Promise.allSettled(finishing)
        .then(async (outcomes) => {
          // The run is reported once, by the page that finished it, for the files it kept.
          const kept = outcomes.filter((o) => o.status === "fulfilled").length;
          const job = await ended;
          if (shown)
            shown.end(kept > 0 ? "done" : shown.stoppedByPerson() ? "cancelled" : "failed");
          if (kept > 0 && job)
            reportTranscription(
              whisperRunFacts(jobResult(job).stderr, { batch: true }),
              undefined,
              { beam: together[0]?.beam, files: kept, ...notesOf(together[0]) },
            );
        })
        .catch(() => undefined)
        .finally(async () => {
          shown?.end("failed");
          turn();
          await sup.forget(v.id).catch(() => undefined);
        });
      continue;
    }
    const m = transcriptMeta(v);
    if (!m) continue;
    adopted++;
    // Held until its words are kept: while it runs, it is the whisper at work.
    const turn = adoptTurn("whisper");
    const shown = showing(v, m);
    const finished = holdingWavs(scratchIo, m.wavs, async () => {
      try {
        const ended = await whenJobEnds(sup, v.id);
        if (!ended) throw new Error("the app process no longer has this transcription");
        // A run the person stopped on the chip is answered as that, never as a failure of the engine.
        const result = jobResult(ended);
        const parsed = await finishWhisper(
          scratchIo,
          m,
          shown?.stoppedByPerson() ? { ...result, stoppedBy: "person" } : result,
        );
        shown?.end("done");
        return parsed;
      } catch (e) {
        if (isSpeechCancelled(e)) markRunCancelledByPerson(m.cancels ?? m.key);
        shown?.end(isSpeechCancelled(e) ? "cancelled" : "failed");
        throw e;
      }
    }).finally(async () => {
      turn();
      await sup.forget(v.id).catch(() => undefined);
    });
    // A failure reaches whoever joins it; nobody else is waiting on it.
    finished.catch(() => undefined);
    joinable(m.once, finished);
  }
  return adopted;
}

export interface EnsuredTranscript {
  parsed: ParsedTranscript;
  /** True when it was already made, and nothing ran. */
  existed: boolean;
}

/** The language as the caller means it, as the engine takes it: its own short code ("es"), or ""
 *  to detect it. A regional tag names the same language to whisper ("en-US", "pt_BR" -> "en",
 *  "pt"), and so do the other names a caller uses ("jpn", "fil", "mandarin": whisperLanguages.ts).
 *  A language the engine does not know is detected too: whisper-cli answers an unknown code with
 *  its usage text and no transcript, so it is never handed one. 'auto' is the no-language path. */
export function normLanguage(language: unknown): string {
  return whisperCode(language);
}

/** What whisper is told AND what keys its cache: a language code, or "auto". whisper-cli's own
 *  default is ENGLISH, not detection, so leaving `-l` out transcribed every language as English
 *  (UJ-004). One value for the argument and the key, so the two can never disagree. */
function whisperLanguage(language: unknown): string {
  return normLanguage(language) || "auto";
}

/** The file `ref` names, or why there is none: offline (a linked file that moved, UJ-014), or
 *  missing. */
async function sourcePath(ctx: ClientToolContext, ref: string): Promise<string> {
  const src = await ctx.store.resolveRef(ref);
  if (src) return src;
  const offline = await ctx.store.offlineMedia(ref).catch(() => null);
  if (offline) throw new MediaOfflineError(offline);
  throw new Error(`file not found: ${ref}`);
}

/** The whole-file transcript of `ref`: the one already made for this file, model and language
 *  (in any project), else a new one. A WHOLE file is the background indexer's to make, one at a time
 *  and only where this PC can do it in the cap (S2-02), so a foreground caller never gets here: it
 *  asks for the stretch it needs ({@link transcribeSpan}), and that cannot be bypassed by forgetting
 *  to. With the switch `speech_cpu_cap` off it is 0.27.0 again: any caller may ask for a whole file. */
export async function ensureTranscript(
  ctx: ClientToolContext,
  ref: string,
  size: string = DEFAULT_MODEL,
  language?: string,
): Promise<EnsuredTranscript> {
  return forWords(ctx, (held) => ensureTranscriptHeld(held, ref, size, language));
}

async function ensureTranscriptHeld(
  ctx: ClientToolContext,
  ref: string,
  size: string,
  language: string | undefined,
): Promise<EnsuredTranscript> {
  if (!ctx.background && exportFlag("speech_cpu_cap"))
    throw new Error(
      "ensureTranscript makes a WHOLE file's transcript and belongs to the background indexer: ask for the stretch you need (transcribeSpan)",
    );
  const src = await sourcePath(ctx, ref);
  const made = await peekTranscript(ctx, src, size, language);
  if (made) return { parsed: made, existed: true };
  return { parsed: await runWhisper(ctx, src, size, language), existed: false };
}

/** What is left to hear of a file that is heard one part at a time ({@link hearNextPart}). */
export interface PartsLeft {
  /** Some of it is of the stretches that come first. */
  first: boolean;
  /** Seconds: of those stretches while some of them is left, else of the file. */
  leftS: number;
}

/** How the background hears a file one part at a time ({@link hearNextPart}). */
export interface PartsWanted {
  /** The stretches (source seconds) to hear before the rest of the file. */
  first: readonly TranscribeWindow[];
  /** Whether the rest of the file is heard too. */
  rest: boolean;
  /** An earlier part of the file is heard, so the cap has let it in ({@link PartOf}). */
  letIn: boolean;
  /** Whether the project that wants it has closed: no run over the whole file is started for it then. */
  closed?: () => boolean;
}

/** Hear the next part of `ref` for the background, and only that: what waits behind a long file has its turn before the
 *  part after it. A file that is not to be heard in parts is heard whole at once, as {@link ensureTranscript} does; when
 *  only stretches of it are wanted, nothing is heard then, and each is heard when it is asked for. Null when nothing is
 *  left to hear. */
export async function hearNextPart(
  ctx: ClientToolContext,
  ref: string,
  language: string | undefined,
  wanted: PartsWanted,
): Promise<PartsLeft | null> {
  return forWords(ctx, (held) => hearNextPartHeld(held, ref, language, wanted));
}

async function hearNextPartHeld(
  ctx: ClientToolContext,
  ref: string,
  language: string | undefined,
  wanted: PartsWanted,
  /** The file has changed under this turn once already. */
  again = false,
): Promise<PartsLeft | null> {
  const { first, rest, letIn, closed } = wanted;
  const src = await sourcePath(ctx, ref);
  const size = DEFAULT_MODEL;
  const keys = await transcriptKeys(ctx, src, size, language, null);
  if (await firstCached(ctx, readKeys(keys))) return null;
  await adoptTranscriptions(ctx.store);
  const length = lengthMs(src);
  if (
    keys.out === null ||
    length === null ||
    goingAsOne(keys) ||
    !(await partsAllowed(ctx)) ||
    (rest && !isLong(length, partLengthMs(currentPaceModel())))
  ) {
    if (rest && !closed?.()) await runWhisper(ctx, src, size, language);
    return null;
  }
  const stretches = first.map(windowArgs);
  const targets = rest ? [...stretches, keys.win] : stretches;
  const next = async () => {
    for (const target of targets) {
      const plan = await planParts(ctx, keys, target, length);
      if (plan.words) {
        if (target.key === "") await keepWhole(ctx, keys, plan.words);
        continue;
      }
      // One with a transcript of its own that is not on the list (a version that kept no list made it, or it was made
      // without the voice filter) has its words.
      const own = await transcriptKeys(ctx, src, size, language, target);
      if (!(await firstCached(ctx, readKeys(own)))) return { target, plan };
      await listKept(ctx, keys, { ...target, told: null });
    }
    return null;
  };
  const done = await whileInParts(joinKeyOf(keys.out, true), async () => {
    const now = await next();
    if (!now) return null;
    const file = { src, size, language, length, identity: keys.identity };
    const heard = await hearPart(ctx, file, now.target, now.plan, { own: true, letIn });
    if (heard === "replaced") return heard;
    const then = heard === "heard" ? await next() : now;
    if (!then) return null;
    if (partName(then.plan.hear) === partName(now.plan.hear)) {
      // The same part again: its audio cannot be read by itself, or it was heard and could not be kept as a part, and once
      // more would not help. When that is because the voice filter stopped working here, no file is heard in parts now.
      if (rest && (heard !== "heard" || !(await partsAllowed(ctx))) && !closed?.())
        await runWhisperHeld(ctx, src, size, language, null, false, undefined);
      return null;
    }
    const { kept } = then.plan;
    const ofFirst = then.target.key !== "";
    const leftMs = (ofFirst ? stretches : [keys.win]).reduce(
      (ms, { from, to }) => ms + unheardMs(kept, from, to ?? length),
      0,
    );
    return { first: ofFirst, leftS: leftMs / 1000 };
  });
  if (done !== "replaced") return done;
  // The turn begins again, on what the file is now; one that keeps changing is heard in one run.
  if (closed?.()) return null;
  if (!again) return hearNextPartHeld(ctx, ref, language, wanted, true);
  if (rest) await runWhisperHeld(ctx, src, size, language, null, false, undefined);
  return null;
}

/** The transcript of one stretch of `ref` (source seconds): this stretch's own, or the file's whole one
 *  where it is kept, else a run over the stretch alone. What a foreground caller that needs a file's
 *  words asks for. */
export async function transcribeSpan(
  ctx: ClientToolContext,
  ref: string,
  window: { start: number; end: number },
  language?: string,
  size: string = DEFAULT_MODEL,
): Promise<EnsuredTranscript> {
  return forWords(ctx, (held) => transcribeSpanHeld(held, ref, window, language, size));
}

async function transcribeSpanHeld(
  ctx: ClientToolContext,
  ref: string,
  window: { start: number; end: number },
  language: string | undefined,
  size: string,
): Promise<EnsuredTranscript> {
  const src = await sourcePath(ctx, ref);
  const made = await peekTranscript(ctx, src, size, language, window);
  if (made) return { parsed: made, existed: true };
  return { parsed: await runWhisper(ctx, src, size, language, window), existed: false };
}

/** What one file of {@link ensureTranscripts} came to. */
export type BatchOutcome = { ok: true; existed: boolean } | { ok: false; error: unknown };

/** A file waiting for the engine: its place in the caller's list and where it is. */
interface Wanted {
  at: number;
  src: string;
}

/** A {@link Wanted} with what a run needs to know about it. */
interface Keyed extends Wanted {
  keys: Awaited<ReturnType<typeof transcriptKeys>>;
  scratchBase: string;
  /** What anybody else who wants this transcript joins while it runs. */
  onceKey: string;
  /** What a run of this file with the language detected is joined by, while the batch names a language: that run is
   *  waited for, and its words answer this file when it hears that language (art-daddy/backlog#150). Null when the batch
   *  names none, or the file has no identity. */
  twinKey: string | null;
}

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (v: T) => void;
  reject: (e: unknown) => void;
} {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** The whole-file transcripts of `refs`, each as {@link ensureTranscript} would make it, but with ONE run
 *  of the engine for everything that needs one (T-34 step 3): a run costs a start-up no clip shortens, and
 *  six short clips took 13.6 s as six runs and 4.1 s as one, with the same words.
 *
 *  Every file comes to its own outcome. One that already has its transcript costs nothing, one that someone
 *  else is transcribing is joined, and what remains runs together when there are two or more of them. A
 *  file the run made no transcript of is then run alone, exactly as it always was, so a bad clip costs its
 *  neighbours nothing and an engine that died half way loses only the files it had not reached. Only a
 *  failure of the whole run (no model, an engine that cannot start) is thrown, and for every file at once. */
export async function ensureTranscripts(
  ctx: ClientToolContext,
  refs: readonly string[],
  size: string = DEFAULT_MODEL,
  language?: string,
): Promise<BatchOutcome[]> {
  return forWords(ctx, (held) => ensureTranscriptsHeld(held, refs, size, language));
}

async function ensureTranscriptsHeld(
  ctx: ClientToolContext,
  refs: readonly string[],
  size: string,
  language: string | undefined,
): Promise<BatchOutcome[]> {
  const outcomes: Array<BatchOutcome | undefined> = refs.map(() => undefined);
  const wanted: Wanted[] = [];
  for (const [at, ref] of refs.entries()) {
    try {
      const src = await sourcePath(ctx, ref);
      if (await peekTranscript(ctx, src, size, language))
        outcomes[at] = { ok: true, existed: true };
      else wanted.push({ at, src });
    } catch (error) {
      outcomes[at] = { ok: false, error };
    }
  }
  await transcribeTogether(ctx, wanted, size, language, outcomes);
  return outcomes.map((o) => o ?? { ok: false, error: new Error("transcription did not run") });
}

async function transcribeTogether(
  ctx: ClientToolContext,
  wanted: Wanted[],
  size: string,
  language: string | undefined,
  outcomes: Array<BatchOutcome | undefined>,
): Promise<void> {
  // Whether the voice filter may hear these files, as things stand now: the run and every join go by it.
  const filterOn = await filterMayHear(ctx);
  const keyed: Keyed[] = await Promise.all(
    wanted.map(async (w) => {
      const keys = await transcriptKeys(ctx, w.src, size, language, null);
      const scratchBase = await scratchBaseFor(ctx, w.src, size, keys.lang, keys.win.key);
      return {
        ...w,
        keys,
        scratchBase,
        onceKey: joinKeyOf(keys.out ?? scratchBase, filterOn),
        twinKey: keys.detected ? joinKeyOf(keys.detected.out, filterOn) : null,
      };
    }),
  );
  /** Whether a run is going under `key`, which this batch would join or wait for. */
  const going = (key: string | null): boolean => key !== null && inflight.has(key);
  // A whole file this PC would take longer than the cap for is not started by itself (S2-02): it is left
  // out, answered as a deferral, and the others run. One already being transcribed is joined below,
  // never planned away. Done before the synchronous pass below, so that pass stays one pass.
  const left = new Set<Keyed>();
  if (ctx.background) {
    for (const k of keyed) {
      // A run with the language detected is waited for too: should it hear another language, the file's own run is
      // asked for alone, and that is where the cap is read for it.
      if (going(k.onceKey) || going(k.twinKey)) continue;
      const admission = admitWholeFile({
        file: fileLabel(k.src),
        where: "boundary",
        audioS: knownAudioLength(k.src),
      });
      if (admission?.plan !== "ondemand") continue;
      left.add(k);
      outcomes[k.at] = { ok: false, error: new SpeechDeferredError(admission) };
    }
  }
  const admitted = keyed.filter((k) => !left.has(k));
  // One synchronous pass: who is already being transcribed (joined, not started again), who waits for a run with the
  // language detected that may answer it, and who is ours.
  const joining = admitted.filter((k) => going(k.onceKey));
  const hearing = admitted.filter((k) => !going(k.onceKey) && going(k.twinKey));
  const ours = admitted.filter((k) => !going(k.onceKey) && !going(k.twinKey));
  const waiting = joining.map(async (k) => {
    // Ridden, as one request alone rides a run (ridden).
    const running = ridden(inflight.get(k.onceKey) ?? Promise.resolve());
    try {
      await running;
      outcomes[k.at] = { ok: true, existed: false };
    } catch (error) {
      try {
        // The run this one joined ended for a reason that is the loop of runWhisper's to settle, not a result: it
        // goes on by itself, and asking again joins what it goes on with (or finds its words). A run the commit point
        // refused for the voice filter goes on as it was asked, without the filter; so does one whose request left
        // while the model was coming (the download goes on for this one), and one a Cancel ended (ridden): this
        // request's own ask decides whether it goes on (ensureWhisperModel).
        if (
          error instanceof VoiceFilterRefused ||
          error instanceof FileReplaced ||
          (error instanceof LeftTheDownload && !ctx.signal?.aborted)
        )
          await runWhisper(ctx, k.src, size, language);
        else {
          const again = await planAfter(ctx, error);
          if (again === undefined) throw error;
          await runWhisper(ctx, k.src, size, language, null, false, again);
        }
        outcomes[k.at] = { ok: true, existed: false };
      } catch (e) {
        outcomes[k.at] = { ok: false, error: e };
      }
    }
  });
  // A file whose run with the language detected is going waits for it alone (runWhisperOnce reads its words when it
  // heard this language, and makes the file's own run when it heard another), so the files that are ours run at once.
  const heard = hearing.map(async (k) => {
    try {
      await runWhisper(ctx, k.src, size, language);
      outcomes[k.at] = { ok: true, existed: false };
    } catch (error) {
      outcomes[k.at] = { ok: false, error };
    }
  });
  if (ours.length < 2) {
    for (const k of ours) {
      try {
        await runWhisper(ctx, k.src, size, language);
        outcomes[k.at] = { ok: true, existed: false };
      } catch (error) {
        outcomes[k.at] = { ok: false, error };
      }
    }
  } else {
    await runTogether(ctx, ours, size, language, outcomes, filterOn);
  }
  await Promise.all([...waiting, ...heard]);
}

/** One run of the engine over `ours` (two or more files that nobody else is transcribing). */
async function runTogether(
  ctx: ClientToolContext,
  ours: Keyed[],
  size: string,
  language: string | undefined,
  outcomes: Array<BatchOutcome | undefined>,
  /** Whether the voice filter may hear these files, as the switch stood when they were asked (`joinKeyOf`). */
  filterOn: boolean,
): Promise<void> {
  const lang = ours[0].keys.lang;
  const held = ours.map(() => deferred<ParsedTranscript>());
  // Whoever asks for one of these from now on waits for this run instead of starting another.
  ours.forEach((k, n) => joinable(k.onceKey, held[n].promise));
  const settled = ours.map(() => false);
  const settle = (n: number, result: { parsed: ParsedTranscript } | { error: unknown }): void => {
    if (settled[n]) return;
    settled[n] = true;
    if ("error" in result) {
      outcomes[ours[n].at] = { ok: false, error: result.error };
      held[n].reject(result.error);
    } else {
      outcomes[ours[n].at] = { ok: true, existed: false };
      held[n].resolve(result.parsed);
    }
  };
  /** What each file the run refused (for not being what its language needs) is run with alone, by place in `ours`. */
  const widenTo = new Map<number, ModelPlan>();
  /** How the person's Cancel ended a run of this request, once it did: what had not been read is not started behind their
   *  back. That is every file of the request that has not had its own launch yet: one the run missed (a language it
   *  refused, an output cut short) as much as one that left it for the alignment (speechWordTimes.ts). */
  let cancelledByPerson: unknown = null;
  /** A file the run did not make a transcript of, run alone as it always was. `afterCancel`: it has had no launch of its
   *  own yet, so a Cancel the person pressed before its turn answers it instead of starting it. */
  const alone = async (n: number, afterCancel = false): Promise<void> => {
    if (afterCancel && cancelledByPerson !== null) return settle(n, { error: cancelledByPerson });
    try {
      settle(n, {
        parsed: await runWhisper(ctx, ours[n].src, size, language, null, true, widenTo.get(n)),
      });
    } catch (error) {
      if (isSpeechCancelled(error)) cancelledByPerson ??= error;
      settle(n, { error });
    }
  };
  try {
    await adoptTranscriptions(ctx.store);
    // One file and one beam for the whole run, decided before the model is fetched because it says WHICH file.
    const plan = await planFor(ctx, size, lang, undefined);
    const model = await modelFor(ctx, plan.key);
    const wavs = await Promise.all(ours.map((k) => wavPathFor(ctx, k.keys.identity ?? k.src)));
    await holdingWavs(ctx.store, wavs, async () => {
      // The audio of each file, held until its words are kept. One that cannot be read fails alone.
      const ready: number[] = [];
      for (const [n, k] of ours.entries()) {
        try {
          await extractWav(ctx, k.src, wavs[n]);
          ready.push(n);
        } catch (error) {
          settle(n, { error });
        }
      }
      // The alignment is for a launch over ONE file (speechWordTimes.ts): a file whose voice starts late leaves this run
      // and is run alone after it, as a file the run missed is. Nothing is read while the rule cannot apply.
      const lateOnes = await alignedAlone(
        ctx,
        model,
        plan.key,
        ready.map((n) => wavs[n]),
      );
      const late = ready.filter((_, i) => lateOnes[i]);
      for (const n of late) ready.splice(ready.indexOf(n), 1);
      if (ready.length < 2) {
        for (const n of ready) await alone(n);
        for (const n of late) await alone(n, true);
        return;
      }
      const metas: TranscriptJobMeta[] = ready.map((n) => ({
        kind: "transcript",
        key: ours[n].keys.out,
        once: ours[n].onceKey,
        scratch: `${ours[n].scratchBase}.${scratchToken()}.tmp`,
        shiftMs: 0,
        wavs: [wavs[n]],
        beam: plan.beam,
        variant: plan.variant,
        requested: lang,
        label: fileLabel(ours[n].src),
        purpose: ctx.background ? "index" : (ctx.speechPurpose ?? "look"),
      }));
      // One process, every file in it, each output under its own name: the nth `-of` is the nth `-f`'s.
      const args = [
        "-m",
        model,
        ...ready.flatMap((n) => ["-f", wavs[n]]),
        "-ojf",
        ...metas.flatMap((m) => ["-of", m.scratch]),
        "-t",
        whisperThreads(),
        "-l",
        lang,
        "-mc",
        "0",
        ...decodeArgs(plan.beam),
      ];
      const { engine, release } = await engineFor(
        ctx,
        args,
        { kind: "transcripts", items: metas },
        {
          purpose: ctx.background ? "index" : (ctx.speechPurpose ?? "look"),
          label: fileLabel(ours[ready[0]].src),
          work: ready.map((n) => ({
            source: ours[n].src,
            language: normLanguage(language),
            window: null,
          })),
          spanS: null,
          threads: Number(whisperThreads()) || null,
          liveStop: false,
          // Each file's segments restart at 0: the run has no one position to read a speed from.
          several: true,
        },
        plan.key,
        filterOn,
      );
      const missed: number[] = [];
      try {
        const run = ctx.background ? await engine() : await lookWhisper(engine, ctx.signal);
        if (!run) throw new Error("transcription cancelled"); // stopped before its turn came
        let kept = 0;
        let unavailable: unknown;
        for (const [i, n] of ready.entries()) {
          try {
            settle(n, { parsed: await finishWhisper(ctx.store, metas[i], run, ctx.signal, true) });
            kept++;
          } catch (error) {
            if (error instanceof SpeechEngineUnavailableError) unavailable = error;
            if (error instanceof WeakDecodeError)
              widenTo.set(n, await replanFor(ctx, error.detected));
            // The person stopped the run: what it did not reach is not started again behind their back.
            if (isSpeechCancelled(error)) {
              cancelledByPerson ??= error;
              settle(n, { error });
            } else missed.push(n);
          }
        }
        // The run is reported once, for all the files it read.
        if (kept > 0)
          reportTranscription(whisperRunFacts(run.stderr, { batch: true }), undefined, {
            beam: plan.beam,
            files: kept,
            ...notesOf(metas[0]),
          });
        if (unavailable) throw unavailable;
      } finally {
        // Their words are kept, or they failed: nothing is left for another page to finish.
        await release();
      }
      for (const n of missed) await alone(n, true);
      for (const n of late) await alone(n, true);
    });
  } catch (error) {
    ours.forEach((_, n) => settle(n, { error }));
  } finally {
    // Whoever joined one of these must never be left waiting on a run that is over.
    ours.forEach((_, n) => settle(n, { error: new Error("transcription did not finish") }));
  }
}

const TRANSCRIPT_WORD_CAP = 10_000;

/** Map one audio clip's source-word times (seconds) to PROJECT FRAMES through its
 *  source trim + speed, keeping only words within the clip's visible source span:
 *  timeline_frame = timeline_in + (word_src_frame - source_in) / speed. Pure.
 *
 *  Both edges, because the gap BETWEEN words is silence, and a start-only reading cannot see
 *  it — the caller would have to guess where each word ended. */
export function clipWordFrames(
  words: Array<{ word: string; start_seconds: number; end_seconds?: number }>,
  clip: Pick<Clip, "source_in" | "source_out" | "timeline_in" | "speed">,
  fps: number,
): Array<[string, number, number]> {
  const sIn = Number(clip.source_in) || 0;
  const sOut = Number.isFinite(Number(clip.source_out)) ? Number(clip.source_out) : Infinity;
  const speed = Number(clip.speed) > 0 ? Number(clip.speed) : 1;
  const tIn = Number(clip.timeline_in) || 0;
  const toTimeline = (srcF: number) => Math.round(tIn + (srcF - sIn) / speed);
  const out: Array<[string, number, number]> = [];
  for (const w of words) {
    const srcF = w.start_seconds * fps;
    if (srcF < sIn || srcF >= sOut) continue;
    // A word can run past the cut that ends this clip. Report what is AUDIBLE, not what the
    // source file holds, or the gap after it reads longer than the viewer actually hears.
    const rawEnd = Number(w.end_seconds);
    const endSrc = Number.isFinite(rawEnd) ? rawEnd * fps : srcF;
    out.push([w.word, toTimeline(srcF), toTimeline(Math.min(Math.max(endSrc, srcF), sOut))]);
  }
  return out;
}

/** How long get_transcript waits for transcription before answering with what is ready (owner
 *  decision 2026-10-04): about a minute. What is not ready goes on in the background. */
export const TRANSCRIPT_WAIT_MS = 60_000;

/** One clip as get_transcript reads it: its file, and the source seconds it plays. */
interface ClipUse {
  track: string;
  clip: Clip;
  src: string;
  span: [number, number];
}

/** A stretch of one file to transcribe, covering the clips that play it. */
interface SpanJob {
  src: string;
  window: { start: number; end: number };
  words?: WordPayload[];
  /** What the voice filter heard in it, when its transcript was made with the filter (speechVoiceFilter.ts). */
  voice?: VoiceHeard;
  error?: string;
  /** Why it failed, when it did: a stop by the person is answered as that, not as a failure. */
  reason?: TranscriptFailureReason;
}

/** The windows to transcribe: each clip's padded span, merged where two of one file overlap, so
 *  a split clip is one window and not two (speechSpans.ts, the rule add_captions shares). */
function spanJobs(uses: ClipUse[]): Map<ClipUse, SpanJob> {
  const windows = spanWindows(uses, (u) => u.src);
  const jobOfWindow = new Map<object, SpanJob>();
  const jobOf = new Map<ClipUse, SpanJob>();
  for (const u of uses) {
    const w = windows.get(u);
    if (!w) continue;
    let job = jobOfWindow.get(w);
    if (!job) {
      job = { src: u.src, window: { start: w.start, end: w.end } };
      jobOfWindow.set(w, job);
    }
    jobOf.set(u, job);
  }
  return jobOf;
}

/** get_transcript: the CURRENT TIMELINE's spoken transcript in PROJECT FRAMES
 *  (other NLEs model). Walks the audio-track clips (a video clip's audio is split to a
 *  linked audio clip at placement), maps each clip's source words through its
 *  trim/speed/position, and concatenates in timeline order — so it always reflects
 *  what's audible after cuts. For a RAW source file's transcript, use inspect_media.
 *  Optional start_frame/end_frame window it to a time range; optional clip_id scopes
 *  it to one clip (its audio, or the audio split from that video clip).
 *
 *  Only what the clips play is transcribed, plus a second either side (owner decision
 *  2026-10-04): an 80-minute file a clip uses 2 minutes of is not transcribed whole. A file's
 *  whole transcript, when the indexer has made it, answers every clip of it. The call waits at
 *  most {@link TRANSCRIPT_WAIT_MS}; clips not ready by then are listed in `in_progress` and the
 *  rest of the work goes to the project's background transcriber. */
export async function getTranscriptTool(
  args: Args,
  ctx: ClientToolContext | null,
): Promise<Result> {
  if (!ctx) return NOT_READY;
  // The call holds its place in the work gate for every clip it waits for, so nothing starts between two of them.
  return forWords(ctx, (held) => getTranscript(args, held));
}

async function getTranscript(args: Args, ctx: ClientToolContext): Promise<Result> {
  // The server's switches are asked for beside the work, never waited for.
  void refreshExportFlags();
  const timeline = await loadTimeline(ctx.store).catch(() => null);
  if (!timeline) return { ok: false, error: "no timeline to transcribe" };
  const fps = Number(timeline.canvas?.fps) || 30;
  const startFrame = typeof args.start_frame === "number" ? args.start_frame : -Infinity;
  const endFrame = typeof args.end_frame === "number" ? args.end_frame : Infinity;

  // Optional: scope to a single clip. Accepts the audio clip itself or the video
  // clip whose audio was split off (matched via its link_group), so either id works.
  const wantId = String(args.clip_id ?? "").trim();
  let wantLinkGroup: string | null = null;
  if (wantId) {
    const found = findClip(timeline, wantId);
    if (!found) return { ok: false, error: missingClipMessage("get_transcript", wantId) };
    const lg = found[1].link_group;
    wantLinkGroup = typeof lg === "string" && lg ? lg : null;
  }
  const inScope = (c: Clip): boolean =>
    !wantId || c.id === wantId || (wantLinkGroup !== null && c.link_group === wantLinkGroup);

  const audio: Array<[string, Clip]> = [];
  for (const t of timeline.tracks ?? []) {
    if (t.kind !== "audio") continue;
    for (const c of t.clips ?? []) {
      if (typeof c.media_ref === "string" && c.media_ref && inScope(c)) audio.push([t.id, c]);
    }
  }
  audio.sort((a, b) => (Number(a[1].timeline_in) || 0) - (Number(b[1].timeline_in) || 0));

  const failures: Array<{ clip_id: string; error: string }> = [];
  /** Clips whose media is still being generated, and those whose generation failed: neither is a
   *  transcription failure (art-daddy/backlog#449). */
  const generating: Array<MediaStatusReply & { clip_id: string; track_id: string }> = [];
  const unmade: Array<{ clip_id: string; error: string }> = [];
  /** How many of those the person stopped in the app (Cancel on the chip), not failed. */
  let stoppedByPerson = 0;
  /** How many of those failed because the speech engine cannot start on this PC. */
  let engineCannotStart = 0;
  const uses: ClipUse[] = [];
  for (const [track, clip] of audio) {
    const span = playedSpan(clip, fps, startFrame, endFrame);
    if (!span) continue; // plays nothing inside the asked-for frames
    try {
      uses.push({ track, clip, src: await sourcePath(ctx, String(clip.media_ref)), span });
    } catch (e) {
      const state = await mediaStatusReply(ctx, String(clip.media_ref));
      if (state?.status === "generating") {
        generating.push({ ...state, clip_id: String(clip.id), track_id: track });
        continue;
      }
      if (state) {
        unmade.push({ clip_id: String(clip.id), error: state.error! });
        continue;
      }
      // Swallowing this made a BROKEN transcriber indistinguishable from silence:
      // the tool reported success with no words and the model concluded the footage
      // had no speech. Keep going (one bad source shouldn't sink the rest) but
      // report what failed, and fail outright when nothing could be transcribed.
      failures.push({ clip_id: String(clip.id), error: transcriptionFailureText(e) });
    }
  }
  // Kept already, the file's whole transcript (the indexer's) or a clip's own stretch from an
  // earlier call: answered at once. Only the clips still without words are merged and transcribed,
  // so a clip keeps its words when a new clip overlapping it joins the timeline.
  const jobOf = new Map<ClipUse, SpanJob>();
  const rest: ClipUse[] = [];
  for (const use of uses) {
    const window = padded(use.span);
    const kept = await peekTranscript(ctx, use.src, DEFAULT_MODEL, undefined, window).catch(
      () => null,
    );
    if (kept) jobOf.set(use, { src: use.src, window, words: kept.words, voice: kept.voice });
    else rest.push(use);
  }
  for (const [use, job] of spanJobs(rest)) jobOf.set(use, job);
  const jobs = [...new Set(uses.map((u) => jobOf.get(u)!))]; // in the order the timeline plays them
  // The rest, one at a time, for at most TRANSCRIPT_WAIT_MS in all (a merge an earlier call kept
  // comes straight back from runWhisper). A run still going when the time is up keeps going and
  // keeps its result; one not started yet goes to the background queue.
  const until = Date.now() + TRANSCRIPT_WAIT_MS;
  let overdue: SpanJob | null = null;
  /** The answer the person's Cancel left, once a run was stopped: the windows after it are not started (F6a)
   *  and are answered the same way. */
  let stopped: { error: string } | null = null;
  /** The answer a run left that found the speech engine cannot start on this PC: the windows after it are not
   *  started either (it is the PC's state, not a file's) and are answered the same way. */
  let cannotStart: { error: string } | null = null;
  /** How the run of the job still going when the time ran out ends: what the wake for its words waits on. */
  let overdueEnds: Promise<Settled> | null = null;
  const queued: SpanJob[] = [];
  for (const job of jobs) {
    if (job.words) continue;
    if (stopped) {
      job.error = stopped.error;
      job.reason = "cancelled";
      continue;
    }
    if (cannotStart) {
      job.error = cannotStart.error;
      job.reason = "engine_unavailable";
      continue;
    }
    if (overdue) {
      queued.push(job);
      continue;
    }
    const made = runWhisper(
      { ...ctx, speechPurpose: "transcript" },
      job.src,
      DEFAULT_MODEL,
      undefined,
      job.window,
    );
    const run = made.then(
      (t) => ({ words: t.words, voice: t.voice }),
      (e: unknown) => ({
        error: transcriptionFailureText(e),
        reason: classifyTranscriptFailure(e).reason,
      }),
    );
    const got = await trackSpeechWait(
      "get_transcript",
      settledWithin(run, Math.max(0, until - Date.now()), ctx.signal),
    );
    if (got) {
      Object.assign(job, got);
      if (job.reason === "cancelled" && job.error !== undefined) stopped = { error: job.error };
      if (job.reason === "engine_unavailable" && job.error !== undefined)
        cannotStart = { error: job.error };
    } else {
      overdue = job;
      overdueEnds = made.then(
        (): Settled => ({ ok: true }),
        (error: unknown): Settled => ({ ok: false, error }),
      );
    }
  }
  if (ctx.signal?.aborted) return stoppedAnswer();
  const handedJobs = new Set(
    queued.filter((job) => prioritizeTranscript(ctx.store.projectDir, job.src, "", job.window)),
  );
  const handed = handedJobs.size === queued.length;
  // Words still to come are waited for on the chat's behalf: the assistant is brought back when they are there.
  // The run that was going when the time ran out says so when it ends. A file the project's own transcriber was
  // handed has no run to wait for here (its words appear in the cache), so the cache is looked at. A file nobody
  // is transcribing is not waited for: no words will come.
  for (const job of jobs) {
    if (job.words || job.error !== undefined) continue;
    const first = uses.find((u) => jobOf.get(u) === job);
    if (!first) continue;
    const target = wakeTargetOf(
      ctx,
      String(first.clip.media_ref),
      String(first.clip.id),
      job.window,
      job.src,
    );
    if (!target) continue;
    const key = `${job.src}\u0000transcript\u0000${job.window.start}-${job.window.end}`;
    const seconds = job.window.end - job.window.start;
    if (job === overdue && overdueEnds) registerPendingWords(target, key, seconds, overdueEnds);
    else if (handedJobs.has(job))
      registerCachedWords(
        target,
        key,
        seconds,
        async () =>
          (await peekTranscript(ctx, job.src, DEFAULT_MODEL, undefined, job.window).catch(
            () => null,
          )) !== null,
      );
  }

  const clipsOut: Array<Record<string, unknown>> = [];
  const pending: Array<{ clip_id: string; track_id: string; queue?: QueueStatus }> = [];
  /** Where the words of a clip not ready stand, for the assistant: the run that was going when the time ran out is
   *  running once the engine has begun it; a file handed to the project's transcriber is where that queue says. A
   *  clip nobody has started says nothing: the next call starts it. */
  const queueOf = (job: SpanJob): QueueStatus | undefined => {
    try {
      if (job === overdue)
        return runIsGoing(useSpeechJobs.getState().jobs, job.src, job.window)
          ? { state: "running" }
          : undefined;
      if (handedJobs.has(job))
        return transcriptQueueStatus(ctx.store.projectDir, job.src, "", job.window) ?? undefined;
    } catch {
      // The place in the queue is extra: an answer is never lost for want of it.
    }
    return undefined;
  };
  let idx = 0;
  let truncated = false;
  for (const use of uses) {
    const { clip, track } = use;
    const job = jobOf.get(use)!;
    if (job.error !== undefined) {
      failures.push({ clip_id: String(clip.id), error: job.error });
      if (job.reason === "cancelled") stoppedByPerson++;
      if (job.reason === "engine_unavailable") engineCannotStart++;
      continue;
    }
    if (!job.words) {
      const queue = queueOf(job);
      pending.push({
        clip_id: String(clip.id),
        track_id: track,
        ...(queue ? { queue } : {}),
      });
      continue;
    }
    if (truncated) continue;
    const rows: Array<[number, string, number, number]> = [];
    for (const [text, tf, te] of clipWordFrames(job.words, clip, fps)) {
      if (tf < startFrame || tf >= endFrame) continue;
      if (idx >= TRANSCRIPT_WORD_CAP) {
        truncated = true;
        break;
      }
      rows.push([idx++, text, tf, te]);
    }
    // What the voice filter heard where the clip plays, in project frames (noSpeechReply.ts): its stretches with no
    // voice, and a clip with no voice at all listed as that (`speech: "none"`) instead of left out. A transcript made
    // without the filter says nothing of it, and a clip with no words is then left out, as before.
    const entry = transcriptClipEntry(
      String(clip.id),
      track,
      rows,
      clipNoSpeech(job.voice, use.span, clip, fps, rows.length),
    );
    if (entry) clipsOut.push(entry);
    // The assistant has this clip's words now (all of them, unless the cap cut them): a wake has nothing to add.
    if (!truncated) noteWordsFetched(ctx, String(clip.media_ref), job.window);
  }
  const preview = clipsOut
    .flatMap((c) => (c.words as Array<[number, string, number, number]>).map((r) => r[1]))
    .join(" ");
  // Every audio source failed -> an empty transcript would be a lie, not a result.
  if (failures.length && !clipsOut.length && !pending.length && !generating.length) {
    // The person stopped it in the app: nothing failed, and the assistant is told not to start it again.
    if (stoppedByPerson === failures.length)
      return { ok: false, reason: "cancelled", error: failures[0].error, failed: failures };
    const error =
      `transcription failed for all ${failures.length} audio clip(s) — this is a tool ` +
      `failure, NOT an absence of speech: ${failures[0].error}`;
    // The engine cannot start on this PC: no clip and no second call can change that, and the assistant is told so.
    if (engineCannotStart === failures.length)
      return {
        ok: false,
        reason: "engine_unavailable",
        error,
        note: FAILURE_ADVICE.engine_unavailable,
        failed: failures,
      };
    return { ok: false, error, failed: failures };
  }
  const waiting = handed
    ? "they are being transcribed in the background, only the parts the clips play"
    : "transcribing them takes longer than one call waits";
  const notes: string[] = [];
  if (pending.length)
    notes.push(
      `No words yet for ${pending.length} clip(s) in in_progress: ${waiting}. Call get_transcript again for them; their absence here is not silence.`,
    );
  if (generating.length) {
    const next =
      ctx.surface === "mcp"
        ? "Nothing will tell you when that media lands: call get_transcript again no sooner than its retry_after_s."
        : "You will be told when that media lands; call get_transcript again then.";
    notes.push(
      `No words yet for ${generating.length} clip(s) whose media is still being generated (status "generating"): there is nothing to transcribe yet. ${next} Their absence here is not silence.`,
    );
  }
  const stillToCome = [
    ...pending,
    ...generating.map(({ clip_id, track_id, status, eta_s, retry_after_s }) => ({
      clip_id,
      track_id,
      status,
      eta_s,
      ...(retry_after_s ? { retry_after_s } : {}),
    })),
  ];
  const failed = [...failures, ...unmade];
  return {
    ok: true,
    fps,
    timing: "project_frames",
    word_format: ["index", "text", "start_frame", "end_frame"],
    clips: clipsOut,
    word_count: idx,
    truncated,
    script_preview: preview.slice(0, 600),
    script_chars: preview.length,
    ...(failed.length ? { failed } : {}),
    ...(stillToCome.length ? { in_progress: stillToCome, note: notes.join(" ") } : {}),
  };
}

export function registerTranscriptTools(
  registry: ClientToolRegistry,
  getCtx: () => ClientToolContext | null,
): void {
  registry.register("get_transcript", (a) => getTranscriptTool(a, getCtx()));
}
