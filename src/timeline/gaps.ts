// Where the empty space is on a track — the one owner of "is this frame a gap?".
//
// A gap selection is stored as a POINT (track + frame), never a span, and resolved through here
// every time it is drawn or acted on. That is deliberate: a span cached at click time goes stale
// the moment any edit shifts the frames, and a stale span is a highlight pointing at material
// that Delete would then cut. A point either resolves to the gap it is in, or to nothing.
//
// Only EDITABLE tracks have gaps here. A locked track's empty space is not selectable, because
// the ripple that Delete would run refuses a locked track — offering the selection would promise
// something the commit rejects.
//
// The second job is telling an edit what gaps it opened on the main video track (`newMainTrackGaps`, art-daddy/
// backlog#1109): black in the picture, unless a picture on another track is over them. A locked or hidden main
// track counts there: that is about the picture, not about what can be selected.
import { clipKind } from "./helpers";
import type { Clip, Timeline, Track } from "./model";
import { clipPlays, visibleTracks } from "./visibility";

export interface Gap {
  start: number;
  end: number;
}

/** Every gap on `track`, left to right. Trailing space after the last clip is NOT a gap: it is
 *  unbounded on the right, so there is nothing to close. */
export function gapsOn(track: Track): Gap[] {
  const spans = (track.clips ?? [])
    .map((c) => [Number(c.timeline_in) || 0, Number(c.timeline_out) || 0] as const)
    .filter(([a, b]) => b > a)
    .sort((a, b) => a[0] - b[0]);
  const out: Gap[] = [];
  let cursor = 0;
  for (const [tin, tout] of spans) {
    if (tin > cursor) out.push({ start: cursor, end: tin });
    cursor = Math.max(cursor, tout);
  }
  return out;
}

/** The gap containing `frame` on `trackId`, or null. */
export function gapAt(
  timeline: Timeline | null,
  trackId: string,
  frame: number,
): (Gap & { trackId: string }) | null {
  const track = (timeline?.tracks ?? []).find((t) => String(t.id) === trackId);
  if (!track || track.locked === true) return null;
  const hit = gapsOn(track).find((g) => frame >= g.start && frame < g.end);
  return hit ? { ...hit, trackId } : null;
}

const tracksOf = (timeline: Timeline): Track[] =>
  Array.isArray(timeline?.tracks) ? timeline.tracks : [];

const picturesOn = (track: Track | undefined): Clip[] =>
  (Array.isArray(track?.clips) ? track.clips : []).filter((c) => clipKind(c) !== "text");

/** The main video track, where a gap is black in the picture: the lowest video track that holds a picture. */
export function mainVideoTrack(timeline: Timeline): string | null {
  const candidates = tracksOf(timeline).filter(
    (t) => t.kind === "video" && picturesOn(t).length > 0,
  );
  if (!candidates.length) return null;
  const lowest = candidates.reduce((a, b) => (Number(b.z ?? 0) < Number(a.z ?? 0) ? b : a));
  return String(lowest.id);
}

/** The gaps between the pictures of a track. A title over a gap does not fill it. */
export function pictureGaps(track: Track | undefined): Gap[] {
  return track ? gapsOn({ ...track, clips: picturesOn(track) }) : [];
}

/** A gap and the nearest clips around it that the edit kept: what tells one that moved from a new one. */
interface SidedGap extends Gap {
  left: string | null;
  right: string | null;
}

function sided(gap: Gap, track: Track, kept: Set<string>): SidedGap {
  let left: Clip | undefined;
  let right: Clip | undefined;
  for (const c of picturesOn(track)) {
    if (!kept.has(String(c.id))) continue;
    if (Number(c.timeline_out) <= gap.start) {
      if (!left || Number(c.timeline_out) > Number(left.timeline_out)) left = c;
    } else if (Number(c.timeline_in) >= gap.end) {
      if (!right || Number(c.timeline_in) < Number(right.timeline_in)) right = c;
    }
  }
  return { ...gap, left: left ? String(left.id) : null, right: right ? String(right.id) : null };
}

/** The pictures that play on the video tracks that draw: what is on screen. */
const onScreen = (timeline: Timeline): Clip[] =>
  visibleTracks(timeline)
    .filter((t) => t.kind === "video")
    .flatMap((t) => picturesOn(t).filter(clipPlays));

/** Whether a picture that was on screen somewhere in `gap` is no longer there. */
function lostAPicture(gap: Gap, before: Timeline, after: Timeline): boolean {
  const stay = onScreen(after);
  return onScreen(before).some((was) => {
    const from = Math.max(gap.start, Number(was.timeline_in));
    const to = Math.min(gap.end, Number(was.timeline_out));
    const still = (c: Clip) =>
      c.id === was.id && Number(c.timeline_in) <= from && Number(c.timeline_out) >= to;
    return from < to && !stay.some(still);
  });
}

/** How many frames of `gap` no picture on another visible track is over, and the tracks whose pictures are. */
function coverOf(gap: Gap, timeline: Timeline, main: string): { bare: number; over: string[] } {
  const over: string[] = [];
  const spans: Array<[number, number]> = [];
  for (const t of visibleTracks(timeline)) {
    if (t.kind !== "video" || String(t.id) === main) continue;
    const here = picturesOn(t)
      .filter(clipPlays)
      .map((c): [number, number] => [
        Math.max(gap.start, Number(c.timeline_in)),
        Math.min(gap.end, Number(c.timeline_out)),
      ])
      .filter(([a, b]) => b > a);
    if (here.length) over.push(String(t.id));
    spans.push(...here);
  }
  let bare = gap.end - gap.start;
  let cursor = gap.start;
  for (const [a, b] of spans.sort((x, y) => x[0] - y[0])) {
    bare -= Math.max(0, b - Math.max(a, cursor));
    cursor = Math.max(cursor, b);
  }
  return { bare, over };
}

/** One gap, wherever it is now: the same kept clip after it, and before it the same one, or none in both. One side
 *  is not enough: a reorder keeps one side and opens black where the other clip was. */
const sameSides = (a: SidedGap, b: SidedGap): boolean =>
  a.left === b.left && a.right !== null && a.right === b.right;

const frames = (n: number): string => `${n} frame${n === 1 ? "" : "s"}`;
const MOST_GAPS_SAID = 5;

/** One line for each stretch of the main track that an edit made black. A gap is left out only when its frames were
 *  black before, or when it is an old gap moved: the same sides, and no longer. A gap on any other track is not said,
 *  nor the empty time after the last clip. */
export function newMainTrackGaps(before: Timeline, after: Timeline): string[] {
  if ([before, after].some((t) => (t?.units ?? "frames") !== "frames")) return [];
  const wasMain = mainVideoTrack(before);
  const id = mainVideoTrack(after);
  const now = tracksOf(after).find((t) => String(t.id) === id);
  if (!now) return [];
  // An edit can make another track the main one. The old track's gaps say nothing about it: an overlay may have been
  // over them, and a background put under the video has holes of its own. Black there is where a picture left.
  const switched = wasMain !== null && wasMain !== id;
  const was = switched ? undefined : tracksOf(before).find((t) => String(t.id) === id);

  const fps = Number(after.canvas?.fps) || 30;
  const rescaled = fps / (Number(before.canvas?.fps) || 30);
  const idsNow = new Set(picturesOn(now).map((c) => String(c.id)));
  const kept = new Set(
    picturesOn(was)
      .map((c) => String(c.id))
      .filter((c) => idsNow.has(c)),
  );
  // `unused`: how many of an old gap's frames have not yet been found again in the new timeline.
  const old = (was ? pictureGaps(was).map((g) => sided(g, was, kept)) : []).map((g) => {
    // In the new frame rate, rounded outwards: an fps change must not make an old gap look new.
    const start = Math.floor(g.start * rescaled + 1e-6);
    const end = Math.ceil(g.end * rescaled - 1e-6);
    return { ...g, start, end, unused: end - start };
  });

  // First the gaps still in frames that were a gap, then the old ones that moved.
  let fresh = pictureGaps(now)
    .map((g) => sided(g, now, kept))
    .filter((g) => {
      const there = old.find((o) => g.start >= o.start && g.end <= o.end);
      if (there) there.unused -= g.end - g.start;
      return !there;
    })
    .filter((g) => {
      const from = old.find((o) => o.unused >= g.end - g.start && sameSides(o, g));
      if (from) from.unused -= g.end - g.start;
      return !from;
    });
  if (switched) fresh = fresh.filter((g) => lostAPicture(g, before, after));

  const lines = fresh.slice(0, MOST_GAPS_SAID).map((g) => {
    const length = g.end - g.start;
    const grew = old.find(
      (o) =>
        o.unused > 0 &&
        length > o.end - o.start &&
        ((g.start < o.end && o.start < g.end) || sameSides(o, g)),
    );
    if (grew) grew.unused = 0;
    const left = picturesOn(now).find((c) => Number(c.timeline_out) === g.start);
    const right = picturesOn(now).find((c) => Number(c.timeline_in) === g.end);
    const seconds = Number((length / fps).toFixed(2));
    const { bare, over } = coverOf(g, after, String(now.id));
    // A picture on another track may not fill the frame (a logo, an inset), so it is never said to cover the gap.
    const only = `showing only the picture on ${over.join(", ")}`;
    const size = !over.length
      ? `${frames(length)} of black, ${seconds} s`
      : `${frames(length)}, ${seconds} s; ` +
        (bare ? `${frames(bare)} of black, the rest ${only}` : only);
    return (
      `${grew ? "longer" : "new"} gap on main track ${id}: frames ${g.start}-${g.end} ` +
      `(${size}${grew ? `; it was ${frames(grew.end - grew.start)}` : ""}), ` +
      `between ${g.start === 0 ? "the start of the timeline" : `clip '${String(left?.id)}'`} ` +
      `and clip '${String(right?.id)}'`
    );
  });
  const more = fresh.length - MOST_GAPS_SAID;
  if (more > 0) lines.push(`and ${more} more gap${more === 1 ? "" : "s"} on main track ${id}`);
  return lines;
}
