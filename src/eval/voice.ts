// What the voice filter hears in a case's media, for the speech stand-ins (footage.ts, jobs.ts, journey.ts).
//
// In the app the speech engine runs its voice filter before it transcribes (tools/speechVoiceFilter.ts) and the
// transcript keeps what the filter heard: whether it heard a voice and where, in source seconds. A reply then says
// where it heard none, in stretches of a second or more, in the reply's own unit (tools/noSpeechReply.ts). The
// stand-ins are the engine here: a case says what is spoken and when, so they make the record the filter would make
// from those words, with the app's own settings, and answer through the app's own replies. A source with no words has
// no voice: music, sound or silence, which the filter cannot tell apart.
import {
  normalizeSpans,
  VOICE_FILTER_SETTINGS,
  type Span,
  type VoiceFilterSettings,
  type VoiceHeard,
} from "../tools/speechVoiceFilter";

/** What is spoken in a source: rows of [text, start, end) in SOURCE seconds, each a word or a sentence. */
export type SpokenRows = readonly (readonly [string, number, number])[];

/** Where the filter hears a voice in a source, in SOURCE seconds: each spoken row, rows closer together than the
 *  filter's shortest pause made one, then padded either side by its padding, never before 0 nor past `duration` when
 *  that is known. `settings` are the app's own unless a test says otherwise. */
export function heardVoice(
  rows: SpokenRows,
  duration?: number | null,
  settings: Pick<VoiceFilterSettings, "minSilenceMs" | "padMs"> = VOICE_FILTER_SETTINGS,
): Span[] {
  const pause = settings.minSilenceMs / 1000;
  const pad = settings.padMs / 1000;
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

/** The filter's record of a source whose voice is `spans` (SOURCE seconds), as a transcript made with it carries it
 *  (transcribe.ts `ParsedTranscript.voice`): it found a voice exactly when it heard one somewhere. */
export function voiceHeardOf(spans: readonly Span[]): VoiceHeard {
  const heard = normalizeSpans(spans);
  return { found: heard.length > 0, spans: heard };
}
