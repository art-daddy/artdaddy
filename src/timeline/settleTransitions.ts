// After any edit, a clip keeps a transition_in only when a clip comes before it on its track and the transition fits
// both clips (art-daddy/backlog#748). Removing, moving, rippling, splitting or reordering clips can leave a transition
// with nothing before it, or longer than what is left of one of its two clips, and the validator then refused the whole
// edit: deleting the first of two crossfaded clips did nothing at all. Every edit settles the timeline here, between
// normalizing and validating it (engine.ts applyTimelineTransition), so no operation has to remember to: a transition
// with no clip before it is dropped, one that no longer fits is shortened to fit, and each change is a note in the
// edit's reply.
//
// It reads the timeline exactly as validateTimeline does (the same seconds view, the same walk, the same tolerance) and
// changes a transition only where the validator would refuse it, so a timeline the validator accepts is left as it is.
import { parseTimestamp, toSecondsView } from "./frames";
import type { Clip, Timeline } from "./model";
import { parseTransitionIn } from "./transition";
import { VALIDATION_TOLERANCE_S } from "./validate";

type Fields = Record<string, unknown>;

const isObject = (v: unknown): v is Fields => v !== null && typeof v === "object";

/** A time as validateTimeline reads it, or null where its reading throws (the validator then passes over the clip). */
function readTime(v: unknown): number | null {
  if (typeof v === "number") return v;
  try {
    return parseTimestamp(v as string);
  } catch {
    return null;
  }
}

/** Drop or shorten, in place, every transition_in the validator would refuse: one with no clip before it on its track,
 *  and one longer than its own clip or the clip before it. Returns a note for each change, for the edit's reply; none
 *  when nothing changed. Never throws: a timeline it cannot read is left for the validator to refuse. */
export function settleTransitions(timeline: Timeline): string[] {
  const notes: string[] = [];
  if (!isObject(timeline) || Array.isArray(timeline)) return notes;
  const rawTracks = timeline.tracks as unknown;
  if (!Array.isArray(rawTracks)) return notes;
  let view: Timeline;
  try {
    view = toSecondsView(timeline);
  } catch {
    return notes;
  }
  // toSecondsView hands a timeline that is already in seconds back as it is.
  const inFrames = view !== timeline;
  const viewTracks = view.tracks as unknown;
  if (!Array.isArray(viewTracks)) return notes;
  const amount = (n: number): string =>
    inFrames ? `${n} frame${n === 1 ? "" : "s"}` : `${Number(n.toFixed(3))} s`;
  const bare = (n: number): string => (inFrames ? `${n}` : `${Number(n.toFixed(3))}`);

  for (let ti = 0; ti < rawTracks.length; ti++) {
    const rawTrack: unknown = rawTracks[ti];
    const viewTrack: unknown = viewTracks[ti];
    if (!isObject(rawTrack) || !isObject(viewTrack)) continue;
    const rawClips = rawTrack.clips;
    const viewClips = viewTrack.clips;
    if (!Array.isArray(rawClips) || !Array.isArray(viewClips)) continue;
    const trackId = typeof rawTrack.id === "string" && rawTrack.id ? rawTrack.id : `<track[${ti}]>`;
    let lastOut: number | null = null;
    let prevTin: number | null = null;
    for (let ci = 0; ci < viewClips.length; ci++) {
      const clip: unknown = viewClips[ci];
      const rawClip: unknown = rawClips[ci];
      if (!isObject(clip) || !isObject(rawClip)) continue;
      if (clip.kind === "audio" || clip.kind === "text") {
        const cIn = readTime(clip.timeline_in);
        const cOut = cIn === null ? null : readTime(clip.timeline_out);
        if (cIn === null || cOut === null) continue;
        prevTin = cIn;
        lastOut = cOut;
        continue;
      }
      if (!("media_ref" in clip && "timeline_in" in clip && "timeline_out" in clip)) continue;
      const tIn = readTime(clip.timeline_in);
      const tOut = tIn === null ? null : readTime(clip.timeline_out);
      if (tIn === null || tOut === null) continue;
      if (
        ("source_in" in clip || "source_out" in clip) &&
        (readTime(clip.source_in) === null || readTime(clip.source_out) === null)
      ) {
        lastOut = tOut;
        continue;
      }
      const trans = parseTransitionIn(clip as Clip);
      const rawTrans = rawClip.transition_in;
      if (trans && isObject(rawTrans) && typeof rawTrans.duration === "number") {
        const name =
          typeof rawClip.id === "string" && rawClip.id ? `clip '${rawClip.id}'` : `clips[${ci}]`;
        const who = `${name} on track '${trackId}'`;
        const was = rawTrans.duration;
        if (lastOut === null) {
          delete rawClip.transition_in;
          notes.push(
            `transition_in removed from ${who} (${trans.kind}, ${amount(was)}): no clip comes before it on that track now`,
          );
        } else {
          const own = tOut - tIn;
          const prevLen = prevTin !== null ? lastOut - prevTin : Infinity;
          if (
            trans.duration > own + VALIDATION_TOLERANCE_S ||
            trans.duration > prevLen + VALIDATION_TOLERANCE_S
          ) {
            // The longest the validator takes, in the timeline's own unit: whole frames, never rounded up.
            const fit = Math.min(own, prevLen) * (was / trans.duration);
            const fitted = inFrames ? Math.floor(fit + 1e-6) : fit;
            if (fitted > 0) {
              rawClip.transition_in = { ...rawTrans, duration: fitted };
              notes.push(
                `transition_in on ${who} shortened from ${bare(was)} to ${amount(fitted)} (${trans.kind}): a transition can't be longer than its own clip or the clip before it`,
              );
            } else {
              delete rawClip.transition_in;
              notes.push(
                `transition_in removed from ${who} (${trans.kind}, ${amount(was)}): ${inFrames ? "less than one frame" : "nothing"} is left to blend over`,
              );
            }
          }
        }
      }
      prevTin = tIn;
      lastOut = tOut;
    }
  }
  return notes;
}
