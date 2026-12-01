// What the voice filter hears in a case's media, for the speech stand-ins (footage.ts, jobs.ts, journey.ts).
//
// In the app the speech engine runs its voice filter before it transcribes (tools/speechVoiceFilter.ts) and the
// transcript keeps the filter's record: where it heard a voice, in source seconds. A reply then says where it heard none,
// in stretches of a second or more, in the reply's own unit (tools/noSpeechReply.ts). The stand-ins are the engine
// here: a case says what is spoken and when, so they make the record the filter would make from those words, with the
// app's own settings, and answer through the app's own reply rows. A source with no words has no voice: music, sound
// or silence, which the filter cannot tell apart.
import {
  NO_SPEECH_MIN_S,
  noSpeechStretches,
  normalizeSpans,
  VOICE_FILTER_SETTINGS,
  type Span,
} from "../tools/speechVoiceFilter";

/** What is spoken in a source: rows of [text, start, end) in SOURCE seconds, each a word or a sentence. */
export type SpokenRows = readonly (readonly [string, number, number])[];

/** Where the filter hears a voice in a source, in SOURCE seconds: each spoken row, rows closer together than the
 *  filter's shortest pause made one, then padded either side by its padding, never before 0 nor past `duration` when
 *  that is known. */
export function heardVoice(rows: SpokenRows, duration?: number | null): Span[] {
  const pause = VOICE_FILTER_SETTINGS.minSilenceMs / 1000;
  const pad = VOICE_FILTER_SETTINGS.padMs / 1000;
  // A length that is not known (none, zero, not a number) cuts nothing off.
  const end = (duration ?? 0) > 0 ? Number(duration) : Infinity;
  const joined: [number, number][] = [];
  for (const [a, b] of normalizeSpans(rows.map(([, s, e]) => [s, e]))) {
    const last = joined[joined.length - 1];
    if (last && a - last[1] < pause) last[1] = Math.max(last[1], b);
    else joined.push([a, b]);
  }
  return normalizeSpans(joined.map(([a, b]) => [Math.max(0, a - pad), Math.min(end, b + pad)]));
}

/** The filter's record for `[from, to]` of a source with `voice`, as a reply reads it: where no voice was heard there,
 *  in stretches of {@link NO_SPEECH_MIN_S} or longer, in SOURCE seconds. */
export function noSpeechRecordOf(voice: readonly Span[], from: number, to: number): Span[] {
  return noSpeechStretches(voice, [from, to], NO_SPEECH_MIN_S);
}
