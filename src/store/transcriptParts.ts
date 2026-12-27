// What the background hears of a long file first, and where that puts the file in the queue (art-daddy/backlog#222). Pure:
// no clock, no files, no engine.
//
// A long file is heard one part at a time (speechParts.ts), so somebody who needs three minutes of an hour does not wait
// for the other 57. The stretches the open timeline plays of it come first: they are what captions and get_transcript ask
// for. A file played almost whole is heard in its own order, which hears them as well and starts the engine fewer times.
// Of a file whose whole is over the cap (speechPlan.ts) only those stretches are heard, when they fit the cap themselves.
import type { Timeline } from "../timeline/model";
import { currentPaceModel, projectedS, type PaceModel } from "../tools/speechPace";
import { isLong, partLengthMs } from "../tools/speechParts";
import { CAP_S, planSpans, type SpanPlan } from "../tools/speechPlan";
import { playedSpan, spanWindows } from "../tools/speechSpans";
import type { QueuedTranscript } from "./transcriptOrder";

/** A stretch of a file, in seconds of the file. */
export interface Stretch {
  readonly start: number;
  readonly end: number;
}
export type Stretches = readonly Stretch[];

/** What a file's last part left to hear. */
export interface Left {
  /** The stretches the open timeline played of the file when that part was chosen. */
  readonly of: Stretches;
  /** They go before the rest of the file. */
  readonly ahead: boolean;
  /** Some of them is still to be heard. */
  readonly first: boolean;
  /** Seconds left: of them while some of them is, else of the file. */
  readonly seconds: number;
}

/** The files the clips of `timeline` use, by what `fileOf` makes of a clip's reference, each with the stretches the audio
 *  tracks play of it: the windows captions and get_transcript ask for (speechSpans.ts). A file with no clip on an audio
 *  track has none. */
export function playedStretches(
  timeline: Timeline | null,
  fileOf: (ref: string) => string,
  pace: PaceModel = currentPaceModel(),
): Map<string, Stretches> {
  const fps = Number(timeline?.canvas?.fps) || 30;
  const files = new Map<string, Stretch[]>();
  const uses: Array<{ file: string; span: [number, number] }> = [];
  for (const track of timeline?.tracks ?? [])
    for (const clip of track.clips ?? []) {
      const ref = clip.kind !== "text" && typeof clip.media_ref === "string" ? clip.media_ref : "";
      if (!ref) continue;
      const file = fileOf(ref);
      if (!files.has(file)) files.set(file, []);
      const span = track.kind === "audio" ? playedSpan(clip, fps, -Infinity, Infinity) : null;
      if (span) uses.push({ file, span });
    }
  const windows = spanWindows(uses, (use) => use.file, pace);
  for (const [{ file }, { start, end }] of windows) {
    const list = files.get(file) ?? [];
    if (!list.some((s) => s.start === start && s.end === end)) list.push({ start, end });
  }
  for (const list of files.values()) list.sort((a, b) => a.start - b.start);
  return files;
}

export const sameStretches = (a: Stretches, b: Stretches): boolean =>
  a.length === b.length && a.every((s, i) => s.start === b[i].start && s.end === b[i].end);

/** `stretches` as they are heard: joined across a gap that takes less time to hear than another start of the engine. */
const asHeard = (stretches: Stretches, pace: PaceModel): SpanPlan =>
  planSpans({ usedSpans: stretches.map(({ start, end }) => [start, end]), padS: 0, pace });

/** What to hear of a file of `seconds` before the rest of it: the timeline's stretches when they take at most half the
 *  time of the whole file, else nothing. */
export function stretchesFirst(stretches: Stretches, seconds: number, pace: PaceModel): Stretches {
  const plan = asHeard(stretches, pace);
  return 2 * plan.projectedS <= projectedS(pace, seconds) ? plan.windows : [];
}

/** What to hear of a file whose whole is over the cap: the timeline's stretches that are not `done`, when they fit the cap
 *  together, else nothing. */
export function stretchesAlone(stretches: Stretches, done: Stretches, pace: PaceModel): Stretches {
  const missing = stretches.filter((s) => !done.some((d) => d.start <= s.start && s.end <= d.end));
  const plan = asHeard(missing, pace);
  return plan.projectedS <= CAP_S ? plan.windows : [];
}

/** More requests than a session has: puts the rest of a long file somebody asked for behind every request that waits. */
const REST_LATER = 1e9;

/** What the order goes by for a whole file (transcriptOrder.ts). A long file whose stretches go first stands where a file
 *  as short as they are would; once they are heard, the rest of it waits with the library, by what is left of it. Without
 *  stretches to put first, it keeps its place and moves up as it gets shorter. One somebody asked for has its first part
 *  heard in its turn, and the rest behind the requests that came meanwhile: none of them waits for all of it. */
export function placeInOrder(file: {
  /** The place of the first request for it, null when nobody asked. */
  asked: number | null;
  /** Null when nobody knows it. */
  seconds: number | null;
  /** Undefined when no clip on the open timeline uses the file. */
  stretches: Stretches | undefined;
  left: Left | undefined;
  pace: PaceModel;
}): Pick<QueuedTranscript, "asked" | "onTimeline" | "seconds"> {
  const { seconds, stretches, left, pace } = file;
  const asked = left && file.asked !== null ? file.asked + REST_LATER : file.asked;
  const onTimeline = stretches !== undefined;
  if (left && sameStretches(left.of, stretches ?? []))
    return { asked, onTimeline: onTimeline && (left.first || !left.ahead), seconds: left.seconds };
  if (seconds !== null && stretches?.length && isLong(seconds * 1000, partLengthMs(pace))) {
    const first = stretchesFirst(stretches, seconds, pace);
    if (first.length)
      return {
        asked,
        onTimeline,
        seconds: first.reduce((sum, { start, end }) => sum + end - start, 0),
      };
  }
  return { asked, onTimeline, seconds };
}
