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
// The second job is telling an edit what black it left (`newMainTrackGaps`, art-daddy/backlog#1109): the gaps it
// opened on the main video track, black in the picture unless a picture on another track is over them, and what no
// track has a picture for. A locked or hidden main track counts for the first: that is about the picture, not about
// what can be selected.
import { clipKind } from "./helpers";
import type { Clip, Timeline, Track } from "./model";
import { canvasDuration, clipPlays, visibleTracks } from "./visibility";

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

/** A gap and the nearest clips around it that the edit kept on the timeline: what tells one that moved from a new one.
 */
interface SidedGap extends Gap {
  left: string | null;
  right: string | null;
}

function sided(gap: Gap, clips: Clip[], kept: Set<string>): SidedGap {
  let left: Clip | undefined;
  let right: Clip | undefined;
  for (const c of clips) {
    if (!kept.has(String(c.id))) continue;
    if (Number(c.timeline_out) <= gap.start) {
      if (!left || Number(c.timeline_out) > Number(left.timeline_out)) left = c;
    } else if (Number(c.timeline_in) >= gap.end) {
      if (!right || Number(c.timeline_in) < Number(right.timeline_in)) right = c;
    }
  }
  return { ...gap, left: left ? String(left.id) : null, right: right ? String(right.id) : null };
}

/** The clips on the timeline both before and after, on any track: one that moved to another track still tells the
 *  black it left from the black beside it. */
function keptIds(before: Timeline, after: Timeline): Set<string> {
  const ids = (t: Timeline) =>
    tracksOf(t).flatMap((track) => (track.clips ?? []).map((c) => String(c.id)));
  const there = new Set(ids(after));
  return new Set(ids(before).filter((id) => there.has(id)));
}

/** The pictures that play on the video tracks that draw: what is on screen. */
const onScreen = (timeline: Timeline): Clip[] =>
  visibleTracks(timeline)
    .filter((t) => t.kind === "video")
    .flatMap((t) => picturesOn(t).filter(clipPlays));

/** The titles that show, on any track that draws. */
const titlesOnScreen = (timeline: Timeline): Clip[] =>
  visibleTracks(timeline)
    .filter((t) => t.kind !== "audio")
    .flatMap((t) => (t.clips ?? []).filter((c) => clipKind(c) === "text" && clipPlays(c)));

/** The stretches from the start to `until` that none of the pictures is over. */
const blackUpTo = (pictures: Clip[], until: number): Gap[] =>
  gapsOn({
    clips: [...pictures, { timeline_in: until, timeline_out: until + 1 } as Clip],
  } as Track);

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

/** A stretch from before the edit, and how many of its frames are not yet found again in the new timeline. */
type OldGap = SidedGap & { unused: number };

/** In the new frame rate, rounded outwards: an fps change must not make old black look new. */
function inRate(gap: SidedGap, rescaled: number): OldGap {
  const start = Math.floor(gap.start * rescaled + 1e-6);
  const end = Math.ceil(gap.end * rescaled - 1e-6);
  return { ...gap, start, end, unused: end - start };
}

/** What was not there before: neither an old stretch that moved nor one inside frames that were black. The moved ones
 *  are matched first: black that stayed in an old gap's frames must not use up that gap's own slid copy. */
function unmatched(found: SidedGap[], old: OldGap[]): SidedGap[] {
  return found
    .filter((g) => {
      const from = old.find((o) => o.unused >= g.end - g.start && sameSides(o, g));
      if (from) from.unused -= g.end - g.start;
      return !from;
    })
    .filter((g) => {
      const there = old.find((o) => g.start >= o.start && g.end <= o.end);
      if (there) there.unused -= g.end - g.start;
      return !there;
    });
}

/** A line for each of the first few stretches, then one counting the rest. */
function report(
  found: SidedGap[],
  old: OldGap[],
  clips: Clip[],
  what: string,
  size: (g: Gap) => string,
  rest: (n: number) => string,
): string[] {
  const lines = found.slice(0, MOST_GAPS_SAID).map((g) => {
    const length = g.end - g.start;
    const grew = old.find(
      (o) =>
        o.unused > 0 &&
        length > o.end - o.start &&
        ((g.start < o.end && o.start < g.end) || sameSides(o, g)),
    );
    if (grew) grew.unused = 0;
    const left = clips.find((c) => Number(c.timeline_out) === g.start);
    const right = clips.find((c) => Number(c.timeline_in) === g.end);
    return (
      `${grew ? "longer" : "new"} ${what}: frames ${g.start}-${g.end} ` +
      `(${size(g)}${grew ? `; it was ${frames(grew.end - grew.start)}` : ""}), ` +
      `between ${g.start === 0 ? "the start of the timeline" : `clip '${String(left?.id)}'`} ` +
      `and clip '${String(right?.id)}'`
    );
  });
  const more = found.length - MOST_GAPS_SAID;
  if (more > 0) lines.push(`and ${more} more ${rest(more)}`);
  return lines;
}

/** One line for each stretch of the main track that an edit made black, then one for each stretch no track has a
 *  picture for that those lines do not cover. A stretch is left out when its frames were black before, or when it is an
 *  old one moved: the same sides, and no longer. A gap on any other track is not said, nor the empty time after the
 *  last picture or title. */
export function newMainTrackGaps(before: Timeline, after: Timeline): string[] {
  if ([before, after].some((t) => (t?.units ?? "frames") !== "frames")) return [];
  const wasMain = mainVideoTrack(before);
  const id = mainVideoTrack(after);
  const now = tracksOf(after).find((t) => String(t.id) === id);
  // An edit can make another track the main one. The old track's gaps say nothing about it: an overlay may have been
  // over them, and a background put under the video has holes of its own.
  const switched = wasMain !== null && wasMain !== id;
  const was = switched ? undefined : tracksOf(before).find((t) => String(t.id) === id);
  const fps = Number(after.canvas?.fps) || 30;
  const rescaled = fps / (Number(before.canvas?.fps) || 30);

  // Black on screen, with no picture on any track. Before the edit it runs to the end of the export: black that only
  // sound played over was black already. After it, to where the last picture or title starts: past that is the end.
  const seenNow = [...onScreen(after), ...titlesOnScreen(after)];
  const seenBefore = [...onScreen(before), ...titlesOnScreen(before)];
  const kept = keptIds(before, after);
  const lastStart = Math.max(0, ...seenNow.map((c) => Number(c.timeline_in) || 0));
  const wasBlack = blackUpTo(onScreen(before), canvasDuration(before)).map((g) =>
    inRate(sided(g, seenBefore, kept), rescaled),
  );
  const black = blackUpTo(onScreen(after), lastStart).map((g) => sided(g, seenNow, kept));
  const isNew = (g: Gap) => !wasBlack.some((o) => g.start >= o.start && g.end <= o.end);

  const old = was
    ? pictureGaps(was).map((g) => inRate(sided(g, picturesOn(was), kept), rescaled))
    : [];
  let fresh = unmatched(
    pictureGaps(now).map((g) => sided(g, picturesOn(now), kept)),
    old,
  );
  // On a new main track, a gap with black in it is said when some of that black is new, and one wholly under other
  // pictures when a picture left it.
  if (switched)
    fresh = fresh.filter((g) => {
      const inside = black.filter((b) => b.start >= g.start && b.end <= g.end);
      return inside.length ? inside.some(isNew) : lostAPicture(g, before, after);
    });

  const seconds = (n: number) => `${Number((n / fps).toFixed(2))} s`;
  const allBlack = (g: Gap) => `${frames(g.end - g.start)} of black, ${seconds(g.end - g.start)}`;
  const mainSize = (g: Gap): string => {
    const length = g.end - g.start;
    const { bare, over } = coverOf(g, after, String(id));
    if (!over.length) return allBlack(g);
    // A picture on another track may not fill the frame (a logo, an inset), so it is never said to cover the gap.
    const only = `showing only the picture on ${over.join(", ")}`;
    return (
      `${frames(length)}, ${seconds(length)}; ` +
      (bare ? `${frames(bare)} of black, the rest ${only}` : only)
    );
  };
  const unsaid = unmatched(black, wasBlack).filter(
    (b) => !fresh.some((g) => b.start >= g.start && b.end <= g.end),
  );
  return [
    ...report(fresh, old, picturesOn(now), `gap on main track ${id}`, mainSize, (n) => {
      return `gap${n === 1 ? "" : "s"} on main track ${id}`;
    }),
    ...report(unsaid, wasBlack, seenNow, "black on screen", allBlack, (n) => {
      return `stretch${n === 1 ? "" : "es"} of black on screen`;
    }),
  ];
}
