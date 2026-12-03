// What a reply says where the voice filter heard no voice (art-daddy/backlog#318, the design's step 4).
//
// A transcript made with the voice filter carries what the filter heard (`ParsedTranscript.voice`): whether it heard any
// voice and where, in SOURCE seconds on the file's own clock. speechVoiceFilter.ts owns the arithmetic on those spans
// (the stretches with no voice, of 1 s or more, and their frames on a clip). This module turns them into what a reply
// carries, in the reply's own unit (the coordinate rule):
//   - a clip_id gets PROJECT FRAMES, through the clip's trim, speed and position, clipped to what it plays;
//   - a media_ref gets SOURCE SECONDS, clipped to the stretch of the file looked at.
// get_transcript, inspect_media and add_captions answer through it, so the three say the same thing in the same words.
// A transcript made without the filter has no record, and then a reply says nothing about where the voice is.
//
// The label is "no speech", never "music": the filter tells voice from no voice, not music from applause or silence.
// Pure: no engine, no storage.
import {
  NO_SPEECH_MIN_S,
  noSpeechFrames,
  noSpeechStretches,
  voiceWithin,
  type Span,
  type VoiceHeard,
} from "./speechVoiceFilter";
import { clipSourceSpanSeconds } from "../timeline/helpers";
import type { Clip } from "../timeline/model";

/** The fields that place a clip on the timeline (what `clipSpanToFrames` reads). */
export type PlacedClip = Pick<Clip, "source_in" | "timeline_in" | "timeline_out" | "speed">;

/** One reply row, `[start, end]` in the reply's unit: project frames for a clip_id, source seconds for a media_ref. In
 *  order, apart from each other, never empty. */
export type NoSpeechRow = [number, number];

/** The value of `speech` on an entry where the filter heard no voice at all and no word was written. */
export const SPEECH_NONE = "none";

/** What such a stretch can hold, for whoever reads it: the filter cannot tell which. */
export const NO_SPEECH_HOLDS = "music, sound or silence";

/** What one reply entry says about voice. Nothing at all when there is no record of the filter. */
export interface NoSpeechFields {
  /** Where the filter heard no voice for {@link NO_SPEECH_MIN_S} or longer, in the entry's unit. */
  no_speech?: NoSpeechRow[];
  /** Set when the filter heard no voice anywhere the entry covers and no word of it was written. */
  speech?: typeof SPEECH_NONE;
}

/** The rows for a media_ref: where the filter heard no voice inside `within` (source seconds of the file), in SOURCE
 *  SECONDS rounded to the millisecond like a transcript's sentence rows. Undefined without a record. */
export function noSpeechSeconds(
  voice: VoiceHeard | undefined,
  within: Span,
): NoSpeechRow[] | undefined {
  return voice ? secondsRows(voice.spans, within) : undefined;
}

/** The stretches with no voice inside `within`, rounded to the millisecond. Each lasts {@link NO_SPEECH_MIN_S} or more,
 *  so none is empty once rounded. */
function secondsRows(spans: readonly Span[], within: Span): NoSpeechRow[] {
  return noSpeechStretches(spans, within, NO_SPEECH_MIN_S).map(([a, b]): NoSpeechRow => [
    round3(a),
    round3(b),
  ]);
}

/** What one clip's entry says in a reply in project frames (get_transcript, add_captions). `played` is the stretch of
 *  its source it plays that is asked about, in source seconds (speechSpans.ts, `playedSpan`), and `words` how many words
 *  of it the entry carries. Its rows are in PROJECT FRAMES; `speech` is "none" when the filter heard no voice anywhere
 *  in `played` and `words` is 0. Nothing without a record, or when it plays nothing. */
export function clipNoSpeech(
  voice: VoiceHeard | undefined,
  played: Span | null,
  clip: PlacedClip,
  fps: number,
  words: number,
): NoSpeechFields {
  if (!voice || !played || !(played[1] > played[0])) return {};
  const rows = noSpeechFrames(voice.spans, played, clip, fps);
  return words === 0 && !voiceWithin(voice.spans, played)
    ? { no_speech: rows, speech: SPEECH_NONE }
    : { no_speech: rows };
}

/** A placed clip and the frame rate of its timeline. */
export interface ClipAt {
  placed: PlacedClip;
  fps: number;
}

/** What inspect_media's transcript says over the stretch `[start, end]` of the file it looked at (source seconds),
 *  given how many `sentences` it carries there: for a `clip`, its rows in PROJECT FRAMES over what the clip plays inside
 *  that stretch; otherwise in SOURCE SECONDS. `speech` is "none" when the filter heard no voice anywhere in it and no
 *  sentence falls there. An end that is not known gives no rows: how far the file goes is not known. Nothing without a
 *  record. */
export function lookNoSpeech(
  voice: VoiceHeard | undefined,
  look: { start: number; end: number | null; clip?: ClipAt | null },
  sentences: number,
): NoSpeechFields {
  if (!voice) return {};
  const start = Math.max(0, look.start);
  const end = Number.isFinite(look.end) ? Number(look.end) : null;
  if (end === null) return !voice.found && sentences === 0 ? { speech: SPEECH_NONE } : {};
  if (look.clip) {
    const { placed, fps } = look.clip;
    const [shownFrom, shownTo] = clipSourceSpanSeconds(placed, fps);
    const played: Span = [Math.max(start, shownFrom), Math.min(end, shownTo)];
    return clipNoSpeech(voice, played, placed, fps, sentences);
  }
  if (!(end > start)) return {};
  const rows = secondsRows(voice.spans, [start, end]);
  return sentences === 0 && !voiceWithin(voice.spans, [start, end])
    ? { no_speech: rows, speech: SPEECH_NONE }
    : { no_speech: rows };
}

/** get_transcript's entry for one clip: its word rows and what the filter heard where it plays. A clip with words is
 *  listed with them; a clip with none is listed only when the filter heard no voice anywhere it plays (`speech:
 *  "none"`, `words: []`), so the assistant learns it holds no speech instead of not hearing of it. Null for a clip with
 *  no words and nothing known about its voice: it was never listed. */
export function transcriptClipEntry<W>(
  clipId: string,
  trackId: string,
  words: readonly W[],
  fields: NoSpeechFields,
): Record<string, unknown> | null {
  if (!words.length && fields.speech !== SPEECH_NONE) return null;
  return { clip_id: clipId, track_id: trackId, words: [...words], ...fields };
}

/** One clip in add_captions' answer when nothing could be captioned: what {@link clipNoSpeech} said of it. */
export interface UncaptionedClip extends NoSpeechFields {
  clip_id: string;
  track_id: string;
}

/** Rows the sentence names for one clip before it points at the full list in the answer's `no_speech`. */
const ROWS_IN_TEXT = 12;

/** add_captions' answer when the clips it read have no speech to caption: which clips, with their stretches in project
 *  frames, in words and as data. Nothing was added. A clip with no record is left out; null when that leaves none, and
 *  the caller keeps its own answer. */
export function noSpeechCaptionsAnswer(
  clips: readonly UncaptionedClip[],
): Record<string, unknown> | null {
  const listed = clips.filter((c) => (c.no_speech?.length ?? 0) > 0 || c.speech === SPEECH_NONE);
  if (!listed.length) return null;
  const named = listed.map((c) => {
    const rows = c.no_speech ?? [];
    if (!rows.length) return `${c.clip_id} (all it plays)`;
    const shown = rows
      .slice(0, ROWS_IN_TEXT)
      .map(([a, b]) => `${a}-${b}`)
      .join(", ");
    const more = rows.length - ROWS_IN_TEXT;
    return `${c.clip_id} (frames ${shown}${more > 0 ? ` and ${more} more` : ""})`;
  });
  return {
    ok: false,
    reason: "no_speech",
    error:
      `No speech in these clips (${NO_SPEECH_HOLDS}): ${named.join("; ")}. ` +
      `No captions were added: there are no words to caption.`,
    timing: "project_frames",
    no_speech: listed.map((c) => ({
      clip_id: c.clip_id,
      track_id: c.track_id,
      no_speech: (c.no_speech ?? []).map(([a, b]): NoSpeechRow => [a, b]),
      ...(c.speech === SPEECH_NONE ? { speech: SPEECH_NONE } : {}),
    })),
  };
}

const round3 = (n: number): number => Math.round(n * 1000) / 1000;
