// add_captions: spoken audio -> caption clips, in one call.
//
// The model's job here is to ask for captions, not to compute them. Transcription, phrase
// chunking, frame mapping, gap closing and placement are all deterministic, so they live in
// code: asking a model to emit 200 timed runs by hand is slow, expensive, and wrong in ways
// nobody notices until export.
//
// Transcription is LOCAL (bundled whisper.cpp) and cached per media ref, so a second call on
// the same footage costs nothing.
import {
  chunkWords,
  placeCues,
  applyCase,
  type CaptionSpan,
  type CaptionWord,
} from "../timeline/captionChunk";
import { parseSubtitles, subtitleFormat, type SubtitleCue } from "../timeline/subtitleParse";
import { ctxApplyOp, loadTimeline } from "../timeline/engine";
import { timelineUnreadable } from "../timeline/errors";
import { canvasFps, newId } from "../timeline/frames";
import { clipSpanToFrames, resolveTextTrack } from "../timeline/helpers";
import type { Clip, Timeline } from "../timeline/model";
import { lineWidthIn, planCanvas, textBox } from "../timeline/renderPlan";
import type { ClientToolContext } from "./context";
import type { ClientToolRegistry } from "./registry";
import { unresolvedRefError } from "./refState";
import { captionWords, pendingCaptionsResult } from "./captionTranscript";
import { clipNoSpeech, noSpeechCaptionsAnswer, type UncaptionedClip } from "./noSpeechReply";
import { playedSpan, spanWindows } from "./speechSpans";
import { FAILURE_ADVICE } from "./speechFailure";
import { forWords, TRANSCRIPT_WAIT_MS } from "./transcribe";
import type { InProgressTranscript } from "./transcriptWait";
import { stoppedAnswer } from "../lib/stopped";

type Args = Record<string, unknown>;
type Result = Record<string, unknown>;
const NOT_READY: Result = { ok: false, error: "client tool runtime not ready" };

/** Holding a caption across a breath reads better than blinking off and on; 0.5s is the
 *  gap below which the silence is a pause rather than a change of subject. */
const DEFAULT_MAX_GAP_SECONDS = 0.5;

/** Where a caption sits when nobody says otherwise: centred, low in the frame.
 *
 *  Text renders dead-centre by default, which is right for a TITLE and wrong for a caption â€”
 *  "add a title, then caption it" stacked the two on top of each other, unreadable. Matches
 *  established desktop NLEs's `AppTheme.Caption.defaultCenter`. Written onto each caption as a real
 *  transform rather than applied at render time, so it is visible in get_timeline, draggable in
 *  the editor, and captions already in someone's project keep the position they were made with. */
export const CAPTION_DEFAULT_POSITION = { x: 0.5, y: 0.9 } as const;

/** The caller's transform wins per-field, so `{position:{x:0.2}}` only moves it sideways. */
function captionTransform(raw: unknown): Record<string, unknown> {
  const t = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Args) : {};
  const pos = t.position && typeof t.position === "object" ? (t.position as Args) : {};
  return {
    ...t,
    position: { ...CAPTION_DEFAULT_POSITION, ...pos },
  };
}

interface CaptionRun {
  text: string;
  /** Seconds relative to the card's start. */
  t_in: number;
  t_out: number;
  /** The card's hero word. `assCaption` gives it the `animation.emphasis` treatment. */
  emphasis?: boolean;
}

const HERO_MODES = ["none", "longest", "first", "last"];

/** Flag ONE run per card as the hero, so `animation.emphasis` has a target.
 *  Without this the emphasis spec has nothing to mark and every word renders in the base
 *  colour â€” which is why "one key word in yellow" was unbuildable even after cards became
 *  per-word runs. `longest` picks the longest alphanumeric word, a decent stand-in for the
 *  stressed one; ties keep the earliest so the choice is stable. */
function markHero(runs: CaptionRun[], mode: string): void {
  if (mode === "none" || runs.length === 0) return;
  let idx = 0;
  if (mode === "last") {
    idx = runs.length - 1;
  } else if (mode === "longest") {
    const weight = (s: string) => s.replace(/[^\p{L}\p{N}]/gu, "").length;
    let best = -1;
    runs.forEach((r, i) => {
      const w = weight(r.text);
      if (w > best) {
        best = w;
        idx = i;
      }
    });
  }
  runs[idx].emphasis = true;
}

interface Cue {
  span: CaptionSpan;
  text: string; /** The card's words, when the source had per-word timing. Empty for a subtitle file, which
   *  gives a cue's text but no word boundaries. */
  words?: CaptionRun[];
}

/** Every audio clip that could carry speech, grouped by the track it sits on. A video clip's
 *  audio is split to a linked audio clip at placement, so audio tracks are the whole story. */
function audioClipsByTrack(timeline: Timeline): Map<string, Clip[]> {
  const byTrack = new Map<string, Clip[]>();
  for (const t of timeline.tracks ?? []) {
    if (t.kind !== "audio") continue;
    const clips = (t.clips ?? []).filter((c) => typeof c.media_ref === "string" && c.media_ref);
    if (clips.length)
      byTrack.set(
        t.id,
        clips.slice().sort((a, b) => num(a.timeline_in) - num(b.timeline_in)),
      );
  }
  return byTrack;
}

const num = (v: unknown): number => (Number.isFinite(Number(v)) ? Number(v) : 0);

export async function addCaptionsTool(args: Args, ctx: ClientToolContext | null): Promise<Result> {
  // A call that transcribes holds its place in the work gate for every clip it waits for, so nothing starts between two
  // of them; a subtitle file is read, not transcribed.
  if (!ctx || args.subtitle_media_ref !== undefined) return addCaptions(args, ctx);
  return forWords(ctx, (held) => addCaptions(args, held));
}

async function addCaptions(args: Args, ctx: ClientToolContext | null): Promise<Result> {
  if (!ctx) return NOT_READY;

  let timeline: Timeline;
  try {
    timeline = await loadTimeline(ctx.store);
  } catch (e) {
    return { ok: false, error: timelineUnreadable(String(e)) };
  }
  const fps = canvasFps(timeline);

  if (args.subtitle_media_ref !== undefined) {
    // Mutually exclusive with everything: the file's own text and timing ARE the answer, so a
    // chunking cap or a language would silently do nothing.
    const extra = Object.keys(args).filter(
      (k) => k !== "subtitle_media_ref" && k !== "text_track_id",
    );
    if (extra.length) {
      return {
        ok: false,
        error: `subtitle_media_ref uses the file's text and timing as-is; drop ${extra.sort().join(", ")}`,
      };
    }
    return placeSubtitleCues(String(args.subtitle_media_ref), args, ctx, fps);
  }

  const byTrack = audioClipsByTrack(timeline);
  if (!byTrack.size) return { ok: false, error: "no audio on the timeline to caption" };

  const wantTrack = String(args.track_id ?? "").trim();
  if (wantTrack && !byTrack.has(wantTrack)) {
    return {
      ok: false,
      error: `track '${wantTrack}' has no audio clips; omit track_id to caption the track with the most speech`,
    };
  }

  const language = args.language === undefined ? undefined : String(args.language);
  const maxWords = numOrUndef(args.max_words);
  const maxCharacters = numOrUndef(args.max_characters);
  const maxGapSeconds =
    args.max_gap_seconds === undefined ? DEFAULT_MAX_GAP_SECONDS : Number(args.max_gap_seconds);
  if (!Number.isFinite(maxGapSeconds) || maxGapSeconds < 0 || maxGapSeconds > 2) {
    return { ok: false, error: "max_gap_seconds must be a number from 0 through 2" };
  }
  const textCase = args.case === undefined ? undefined : String(args.case);
  const hero = args.hero === undefined ? "none" : String(args.hero);
  if (!HERO_MODES.includes(hero)) {
    return { ok: false, error: `hero must be one of ${HERO_MODES.join(" | ")}` };
  }
  // A caption is as long as fits on one line of its box: measured in the font, size and case it will
  // be drawn in, on this canvas, by the same resolution both renderers lay it out with.
  const style = args.style;
  const transform = captionTransform(args.transform);
  const canvas = planCanvas(timeline);
  const box = textBox(
    {
      style: style && typeof style === "object" ? (style as Clip["style"]) : undefined,
      transform: transform as Clip["transform"],
    },
    canvas.w,
    canvas.h,
  );
  const fits = (text: string): boolean => lineWidthIn(applyCase(text, textCase), box) <= box.wPx;

  // Transcribe each candidate track. Auto-pick reads every track because "the track with the
  // most speech" cannot be known before transcribing â€” but each result is cached, so the cost
  // is paid once per source, not once per call.
  const candidates = wantTrack ? [wantTrack] : [...byTrack.keys()];
  const cuesByTrack = new Map<string, Cue[]>();
  const failures: Array<{ clip_id: string; error: string }> = [];
  /** How many of those were stopped by the person (Cancel on the chip), not failed. */
  let stoppedByPerson = 0;
  // Only what a clip plays is transcribed, plus a second either side (S2-10): the words of a clip come
  // from the window of its file that holds that stretch, the same rule get_transcript uses, so no
  // caption request can start a whole file.
  const uses = candidates.flatMap((trackId) =>
    (byTrack.get(trackId) ?? []).flatMap((clip) => {
      const span = playedSpan(clip, fps, -Infinity, Infinity);
      return span ? [{ clip, file: String(clip.media_ref), span }] : [];
    }),
  );
  const windowOf = spanWindows(uses, (use) => use.file);
  const useOf = new Map(uses.map((use) => [use.clip, use]));
  // Words not made yet are waited for at most as long as get_transcript waits, in all.
  const until = Date.now() + TRANSCRIPT_WAIT_MS;
  const waiting: Array<{ clip_id: string; track_id: string }> = [];
  let waitingStatus: InProgressTranscript | null = null;
  /** What the person's Cancel left as the answer, once a run was stopped: no other window is started after it
   *  (F6a), and the clips not reached are answered the same way. */
  let cancelledText: string | null = null;
  /** What a run left that found the speech engine cannot start on this PC: no other window is started after it (it
   *  is the PC's state, not a file's), and the clips not reached are answered the same way. */
  let cannotStartText: string | null = null;
  let engineCannotStart = 0;
  /** The clips whose words gave no caption, with what the voice filter heard where they play. */
  const uncaptioned: UncaptionedClip[] = [];
  for (const trackId of candidates) {
    const cues: Cue[] = [];
    for (const clip of byTrack.get(trackId) ?? []) {
      const use = useOf.get(clip);
      if (!use) continue; // it plays nothing: nothing to caption
      if (cancelledText !== null) {
        failures.push({ clip_id: String(clip.id), error: cancelledText });
        stoppedByPerson++;
        continue;
      }
      if (cannotStartText !== null) {
        failures.push({ clip_id: String(clip.id), error: cannotStartText });
        engineCannotStart++;
        continue;
      }
      const window = windowOf.get(use)!;
      // A clip longer than this PC can do in the cap still runs (S2-13): the call answers at once with
      // the time it is expected to take, and the next call finds the words when they are done.
      const got = await captionWords(
        ctx,
        String(clip.media_ref),
        language,
        window.overCap ? Date.now() : until,
        { start: window.start, end: window.end },
      );
      if (got.kind === "cancelled") return stoppedAnswer();
      if (got.kind === "pending") {
        waiting.push({ clip_id: String(clip.id), track_id: trackId });
        waitingStatus ??= got.status;
        continue;
      }
      if (got.kind === "failed") {
        // One unreadable source must not sink the rest, but it must not read as silence either.
        failures.push({ clip_id: String(clip.id), error: got.error });
        if (got.reason === "cancelled") {
          stoppedByPerson++;
          cancelledText = got.error;
        }
        if (got.reason === "engine_unavailable") {
          engineCannotStart++;
          cannotStartText = got.error;
        }
        continue;
      }
      const words = got.transcript.words;
      const timed: CaptionWord[] = words
        .filter((w) => Number.isFinite(w.start_seconds) && Number.isFinite(w.end_seconds))
        .map((w) => ({
          text: w.word.trim(),
          start: w.start_seconds,
          end: w.end_seconds,
          segment: w.segment_id,
        }))
        .filter((w) => w.text.length > 0);
      const cuesBefore = cues.length;
      for (const phrase of chunkWords(timed, { fits, maxWords, maxCharacters })) {
        // clipSpanToFrames owns source-seconds -> project-frames (trim + speed + position)
        // and drops anything outside the clip's visible span.
        const span = clipSpanToFrames(clip, phrase.start, phrase.end, fps);
        if (!span) continue;
        // Carry the WORDS, not just the joined string. Collapsing a card to one run is why
        // `word-by-word`, `word-highlight` and `karaoke` rendered statically: those builds animate
        // per chunk, and a card with one chunk has nothing to animate. It is also why there was
        // nothing for `animation.emphasis` to mark â€” a hero is a RUN, and there was only ever one.
        // Times are seconds RELATIVE to the card, which is what the render plan reads.
        const cardSec = (span[0] - 0) / fps;
        const words = phrase.words.map((w) => {
          const ws = clipSpanToFrames(clip, w.start, w.end, fps);
          return {
            text: applyCase(w.text, textCase),
            t_in: ws ? ws[0] / fps - cardSec : 0,
            t_out: ws ? ws[1] / fps - cardSec : 0,
          };
        });
        markHero(words, hero);
        cues.push({
          span: { in: span[0], out: span[1] },
          text: applyCase(phrase.text, textCase),
          words,
        });
      }
      if (cues.length === cuesBefore)
        uncaptioned.push({
          clip_id: String(clip.id),
          track_id: trackId,
          ...clipNoSpeech(got.transcript.voice, use.span, clip, fps, 0),
        });
    }
    if (cues.length) cuesByTrack.set(trackId, cues);
  }

  // Captions from the words that ARE ready could name the wrong track or leave a gap, so nothing is
  // placed until every clip has its words.
  if (waiting.length && waitingStatus) return pendingCaptionsResult(waiting, waitingStatus);

  if (!cuesByTrack.size) {
    if (failures.length) {
      // The person stopped the transcription in the app: nothing failed, and the assistant is told not to
      // start it again by itself (its text is the advice).
      if (stoppedByPerson === failures.length)
        return {
          ok: false,
          reason: "cancelled",
          error: `Captions were NOT added. ${failures[0].error}`,
          failed: failures,
        };
      // The speech engine cannot start on this PC: no clip and no second call can change that.
      if (engineCannotStart === failures.length)
        return {
          ok: false,
          reason: "engine_unavailable",
          error: `Captions were NOT added. ${failures[0].error}`,
          note: FAILURE_ADVICE.engine_unavailable,
          failed: failures,
        };
      return {
        ok: false,
        error: `transcription failed for all ${failures.length} audio clip(s) — a tool failure, NOT an absence of speech: ${failures[0].error}`,
        failed: failures,
      };
    }
    // The voice filter's record says where these clips have no voice: the answer names them and their stretches,
    // so "nothing to caption" is not mistaken for a fault. A transcript made without the filter says nothing.
    return (
      noSpeechCaptionsAnswer(uncaptioned) ?? { ok: false, error: "no speech detected to caption" }
    );
  }

  // Most speech wins: a music bed shouldn't beat the dialogue track just by being longer.
  const chosen = [...cuesByTrack.entries()].sort((a, b) => b[1].length - a[1].length)[0];
  const [sourceTrack, rawCues] = chosen;
  rawCues.sort((a, b) => a.span.in - b.span.in);

  const limit = Math.max(...(byTrack.get(sourceTrack) ?? []).map((c) => num(c.timeline_out)));
  // Every cue is placed: cues whose words came to start on one frame share one caption (placeCues).
  const placed: Cue[] = placeCues(
    rawCues.map((c) => ({ in: c.span.in, out: c.span.out, text: c.text, words: c.words ?? [] })),
    { maxGapFrames: Math.round(maxGapSeconds * fps), limit },
    fps,
  ).map((c) => ({ span: { in: c.in, out: c.out }, text: c.text, words: [...c.words] }));
  if (!placed.length) return { ok: false, error: "no speech detected to caption" };

  const group = newId("cap");
  const animation = args.animation;

  const result = await ctxApplyOp(ctx, "add_captions", (tl) => {
    const track = resolveTextTrack(
      tl,
      args.text_track_id as string | undefined,
      placed.map((c) => c.span),
    );
    const created: Array<Record<string, unknown>> = [];
    for (const cue of placed) {
      const clip: Clip = {
        id: newId("txt"),
        kind: "text",
        timeline_in: cue.span.in,
        timeline_out: cue.span.out,
        content:
          cue.words && cue.words.length > 1
            ? cue.words.map((w) => ({
                text: w.text,
                t_in: w.t_in,
                t_out: w.t_out,
                ...(w.emphasis ? { emphasis: true } : {}),
              }))
            : [{ text: cue.text }],
        caption_group: group,
      };
      if (style && typeof style === "object") clip.style = style as Clip["style"];
      clip.transform = transform as Clip["transform"];
      if (animation && typeof animation === "object")
        clip.animation = animation as Clip["animation"];
      (track.clips ??= []).push(clip);
      created.push({ clip_id: clip.id, track_id: track.id });
    }
    return { created, count: created.length, caption_group: group, source_track: sourceTrack };
  });
  return failures.length ? { ...result, failed: failures } : result;
}

function numOrUndef(v: unknown): number | undefined {
  if (v === undefined || v === null) return undefined;
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

/** Place an SRT/WebVTT file's cues at their AUTHORED timecodes â€” no transcription, no chunking:
 *  someone already decided where the words break, and second-guessing that is how an imported
 *  subtitle stops matching the video it was made for. */
async function placeSubtitleCues(
  ref: string,
  args: Args,
  ctx: ClientToolContext,
  fps: number,
): Promise<Result> {
  const abs = await ctx.store.resolveMediaRef(ref);
  // A linked subtitle file the user moved is offline, not missing: the ref is right (UJ-014).
  if (!abs) return unresolvedRefError(ctx, ref, `subtitle asset not found: ${ref}`);
  const format = subtitleFormat(abs);
  if (!format) {
    return {
      ok: false,
      error: `'${ref}' is not a subtitle file (.srt/.vtt). Omit subtitle_media_ref to caption spoken audio.`,
    };
  }

  let cues: SubtitleCue[];
  try {
    cues = parseSubtitles(await ctx.store.readText(abs), format);
  } catch (e) {
    return {
      ok: false,
      error: `could not read '${ref}': ${e instanceof Error ? e.message : String(e)}`,
    };
  }

  const raw = cues.map((c) => ({
    span: { in: Math.round(c.start * fps), out: Math.round(c.end * fps) },
    text: c.text,
  }));
  // Authored cues overlap more often than you would think; the timeline refuses that.
  const limit = Math.max(...raw.map((c) => c.span.out));
  // Every cue is placed: cues an author put on one frame are lines of their own, so one caption shows them one under
  // the other (placeCues).
  const placed: Cue[] = placeCues(
    raw.map((c) => ({ in: c.span.in, out: c.span.out, text: c.text, words: [] as CaptionRun[] })),
    { maxGapFrames: 0, limit },
    fps,
    (texts) => texts.join("\n"),
  ).map((c) => ({ span: { in: c.in, out: c.out }, text: c.text }));

  const group = newId("cap");
  return ctxApplyOp(ctx, "add_captions", (tl) => {
    const track = resolveTextTrack(
      tl,
      args.text_track_id as string | undefined,
      placed.map((c) => c.span),
    );
    const created: Array<Record<string, unknown>> = [];
    for (const cue of placed) {
      const clip: Clip = {
        id: newId("txt"),
        kind: "text",
        timeline_in: cue.span.in,
        timeline_out: cue.span.out,
        content: [{ text: cue.text }],
        caption_group: group,
        transform: captionTransform(undefined) as Clip["transform"],
      };
      (track.clips ??= []).push(clip);
      created.push({ clip_id: clip.id, track_id: track.id });
    }
    return { created, count: created.length, caption_group: group, source: ref };
  });
}

export function registerCaptionTools(
  registry: ClientToolRegistry,
  getCtx: () => ClientToolContext | null,
): void {
  registry.register("add_captions", (args) => addCaptionsTool(args, getCtx()));
}
