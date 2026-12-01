// The one place that decides what time left a running export may say. Pure: no store, no clock, no I/O. The progress
// reporter hands it each report of one run (when it arrived and the share of the whole render made) and publishes the
// answer; the card, the Export dialog and the assistant's export list (`time_left_s`) only read that answer, so they can
// never disagree. The slow banner and the assistant's `projected_total_s` do not read it: they need the render's raw,
// unrounded pace and keep reading that on purpose. It works on the share made (the frames written against the frames the
// file will have, the end card included), never on ffmpeg's own `speed=` (a whole-run average that counts start-up).
//
// The rule, in the order it is applied to every report:
//  - from 90 % done the answer is "finishing", for good: the last tenth is the end of the render and the file's write, and
//    a number there is the least reliable one;
//  - until a pace can be read the answer is "estimating". The pace is read from the pictures of the feed itself: the first
//    picture starts a span, and once 5 s of pictures with some progress in them are behind it the first figure is said, however
//    little is made by then and however long the render has been running. That first figure is rough; it is allowed to change;
//  - once it has been said there is always an answer, a figure kept on a rounding grid (under a minute, whole minutes to 10,
//    5 minutes to an hour, quarter hours after) so it moves by steps and not by seconds. The figure is the work left at a pace
//    that is mostly the whole run's (the share made since the first picture over the time since it) and a third the pace of
//    the last 20 s, which may pull it at most 3 times either way. A render that crawls or stands still for a few seconds
//    therefore moves the figure by at most about 1.4 times at once, and then only as fast as the whole run's own pace falls:
//    the last 20 s alone once turned "about 2 min" into "1 h 15 min" between two looks, and a working export was cancelled;
//  - when the average pace since the render began implies a total over 1.5 times the one it implied at the alarm's reference
//    point, the answer is "longer", for good. The reference point is the first moment the render has run 20 s and either made
//    15 % or run 60 s, with a pace that can be read. It is not the first figure: one said a few seconds in is on average a
//    little too short, and healthy renders pass 1.5 times a total taken from it. Replayed on the recorded runs, a reference taken
//    there says "longer" on a healthy run and catches a 3 times slowdown in 41 of 53 runs instead of 48. A stall before the
//    reference point is therefore met by no alarm: the figure grows while nothing is made, and the reader's own quiet rule ends
//    it after 60 s.
// A render made in parts says nothing until its final encode, which is the only part whose pace is the pace of what is left.

/** What may be said about the time left of a running export. */
export type TimeLeft =
  | { readonly kind: "none" }
  | { readonly kind: "estimating" }
  | { readonly kind: "left"; readonly seconds: number }
  | { readonly kind: "finishing" }
  | { readonly kind: "longer" };

export const NO_TIME_LEFT: TimeLeft = Object.freeze({ kind: "none" as const });
const ESTIMATING: TimeLeft = Object.freeze({ kind: "estimating" as const });
const FINISHING: TimeLeft = Object.freeze({ kind: "finishing" as const });
const LONGER: TimeLeft = Object.freeze({ kind: "longer" as const });

/** The pace is read over this much of the feed's own recent past. */
export const PACE_WINDOW_SECONDS = 20;
/** A pace is not read from less than this much of the feed's pictures, counted from the first picture: this is how long the first figure waits. Less is noise. */
export const PACE_MIN_SPAN_SECONDS = 5;
/** The share of the pace that is the last window's; the rest is the whole run's since its first picture. */
export const RECENT_PACE_WEIGHT = 1 / 3;
/** The last window's pace counts for at most this many times the whole run's pace, and at least this share of it: a
 *  window that made nothing (a short stall) or raced (a run of easy frames) moves the figure by a bounded step. */
export const RECENT_PACE_PULL = 3;
/** The reference point of the "taking longer" alarm is the first moment the render has run this long ... */
export const LONGER_REFERENCE_RENDERED_SECONDS = 20;
/** ... and has made this share of the video ... */
export const LONGER_REFERENCE_FRACTION = 0.15;
/** ... or, failing that, has run this long (with a pace that can be read at that moment). */
export const LONGER_REFERENCE_RENDERED_ALONE_SECONDS = 60;
/** From this share made the answer is "finishing". */
export const FINISHING_FROM = 0.9;
/** The implied total must exceed this many times the one at the reference point for the answer to become "longer". */
export const LONGER_FACTOR = 1.5;
/** A time left over this is not a time left. */
export const IMPLAUSIBLE_SECONDS = 48 * 3600;
/** A figure is kept while the raw time left is inside its rounding cell widened by this share of the cell's width on each
 *  side, so a pace that hovers at a rounding boundary does not make the words flap. */
export const HOLD_MARGIN = 0.25;

/** Below this many seconds the words are "under a minute". */
const UNDER_A_MINUTE_SECONDS = 45;
/** The grid figure of the band below it (the figure is a number only so every answer has one). */
const UNDER_A_MINUTE_FIGURE = 30;
/** Reports at a rate no real ffmpeg has would otherwise grow the window without bound. */
const MAX_SAMPLES = 400;

/** The raw time left rounded to the grid a person reads: under 45 s one band, then the nearest minute up to 10 minutes,
 *  the nearest 5 minutes up to an hour, the nearest quarter hour after. Monotone. A value that is not a number, or below
 *  zero, is read as zero. */
export function roundTimeLeft(rawSeconds: number): number {
  const raw = Number.isFinite(rawSeconds) && rawSeconds > 0 ? rawSeconds : 0;
  if (raw < UNDER_A_MINUTE_SECONDS) return UNDER_A_MINUTE_FIGURE;
  if (raw <= 600) return 60 * Math.max(1, Math.round(raw / 60));
  if (raw <= 3600) return 300 * Math.round(raw / 300);
  return 900 * Math.round(raw / 900);
}

/** The raw seconds that round to a grid figure: `lo <= raw < hi`. */
export function cellOf(figure: number): { lo: number; hi: number } {
  if (figure <= UNDER_A_MINUTE_FIGURE) return { lo: 0, hi: UNDER_A_MINUTE_SECONDS };
  if (figure === 60) return { lo: UNDER_A_MINUTE_SECONDS, hi: 90 };
  if (figure < 600) return { lo: figure - 30, hi: figure + 30 };
  if (figure === 600) return { lo: 570, hi: 750 };
  if (figure < 3600) return { lo: figure - 150, hi: figure + 150 };
  if (figure === 3600) return { lo: 3450, hi: 4050 };
  return { lo: figure - 450, hi: figure + 450 };
}

/** The shown figure, or the one the raw time left now rounds to when it has left the shown figure's cell by more than the margin. */
function held(shown: number, raw: number): number {
  const { lo, hi } = cellOf(shown);
  const margin = HOLD_MARGIN * (hi - lo);
  return raw >= lo - margin && raw < hi + margin ? shown : roundTimeLeft(raw);
}

/** One progress report of one export run. */
export interface PaceReport {
  /** When it arrived, in ms on any clock. One that goes back in time is read as the same instant as the newest report. */
  readonly at: number;
  /** The share of the whole render made, 0 to 1. Not a number is no report; out of range is clamped. */
  readonly fraction: number;
  /** A render made in parts: which part this is (0-based) and how many there are, the last being the final encode. */
  readonly step?: number | null;
  readonly steps?: number | null;
}

interface Sample {
  readonly at: number;
  readonly fraction: number;
}

interface Part {
  readonly step: number;
  readonly steps: number;
}

export interface PaceState {
  /** What may be said now. */
  readonly value: TimeLeft;
  readonly part: Part | null;
  /** When the segment's clock began (its first report), or null before any. */
  readonly origin: number | null;
  /** The share made at that first report: 0 for a run seen from its start, more for one joined late. */
  readonly floor: number;
  /** When the segment's first picture arrived (its first report with a share made), and the share it carried; null before it. */
  readonly pictureAt: number | null;
  readonly pictureFraction: number;
  /** The highest share seen: a feed that goes backwards stands still. */
  readonly best: number;
  /** The newest report's time. */
  readonly last: number | null;
  /** The reports that made a picture, over the last window, with one at or before its start. */
  readonly samples: readonly Sample[];
  /** The grid figure being said, or null until the first figure has been said. */
  readonly shown: number | null;
  /** The total the average pace implied at the alarm's reference point, or null until that point has been reached. */
  readonly base: number | null;
  readonly finishing: boolean;
  readonly longer: boolean;
}

const START: PaceState = Object.freeze({
  value: NO_TIME_LEFT,
  part: null,
  origin: null,
  floor: 0,
  pictureAt: null,
  pictureFraction: 0,
  best: 0,
  last: null,
  samples: Object.freeze([]) as readonly Sample[],
  shown: null,
  base: null,
  finishing: false,
  longer: false,
});

/** A run with no report yet. */
export function startPace(): PaceState {
  return START;
}

function partOf(step: unknown, steps: unknown): Part | null {
  return typeof step === "number" &&
    typeof steps === "number" &&
    Number.isInteger(step) &&
    Number.isInteger(steps) &&
    steps > 1 &&
    step >= 0 &&
    step < steps
    ? { step, steps }
    : null;
}

const sameParts = (a: Part | null, b: Part | null): boolean =>
  a === b || (a !== null && b !== null && a.step === b.step && a.steps === b.steps);

/** A part that is not the last: its pace says nothing about what is left. */
const inParts = (part: Part | null): boolean => part !== null && part.step < part.steps - 1;

/** The reports that fall in the window ending at `at`, plus the one before it that gives the window its start. */
function withSample(samples: readonly Sample[], at: number, fraction: number): readonly Sample[] {
  const added =
    samples.length > 0 && samples[samples.length - 1].at === at
      ? [...samples.slice(0, -1), { at, fraction }]
      : [...samples, { at, fraction }];
  const start = at - PACE_WINDOW_SECONDS * 1000;
  let from = 0;
  while (from + 1 < added.length && added[from + 1].at <= start) from++;
  const kept = from > 0 ? added.slice(from) : added;
  return kept.length > MAX_SAMPLES ? kept.slice(kept.length - MAX_SAMPLES) : kept;
}

/** The share made per second over the last window: what was gained between the window's start (taken from the report
 *  on either side of it, or the first picture when the feed began inside it) and now, over that span. Zero when nothing
 *  was made in it; null when that cannot be read (too little feed). */
function recentPace(samples: readonly Sample[], at: number, fraction: number): number | null {
  const oldest = samples[0];
  if (!oldest) return null;
  const start = at - PACE_WINDOW_SECONDS * 1000;
  let from = oldest.at;
  let made = oldest.fraction;
  const next = samples[1];
  if (oldest.at < start && next) {
    from = start;
    made =
      oldest.fraction +
      ((next.fraction - oldest.fraction) * (start - oldest.at)) / (next.at - oldest.at);
  }
  const span = (at - from) / 1000;
  if (!(span >= PACE_MIN_SPAN_SECONDS)) return null;
  const pace = (fraction - made) / span;
  return Number.isFinite(pace) ? Math.max(0, pace) : null;
}

/** The time left at the run's pace: what is left of the share, over the share made per second since the first picture
 *  (the whole run), drawn a third of the way (in proportion) towards the pace of the last window, which counts for at
 *  most RECENT_PACE_PULL times that and at least its share of it. Null when that cannot be read: under 5 s of pictures,
 *  nothing made since the first picture, or a time that cannot be real. */
function leftFromPace(
  state: Pick<PaceState, "pictureAt" | "pictureFraction">,
  samples: readonly Sample[],
  at: number,
  fraction: number,
): number | null {
  if (state.pictureAt === null) return null;
  const span = (at - state.pictureAt) / 1000;
  const made = fraction - state.pictureFraction;
  if (!(span >= PACE_MIN_SPAN_SECONDS) || !(made > 0)) return null;
  const whole = made / span;
  const recent = recentPace(samples, at, fraction);
  const pace =
    recent === null
      ? whole
      : whole ** (1 - RECENT_PACE_WEIGHT) *
        Math.min(whole * RECENT_PACE_PULL, Math.max(whole / RECENT_PACE_PULL, recent)) **
          RECENT_PACE_WEIGHT;
  const left = (1 - fraction) / pace;
  return Number.isFinite(left) && left >= 0 && left <= IMPLAUSIBLE_SECONDS ? left : null;
}

const figureOf = (previous: TimeLeft, seconds: number): TimeLeft =>
  previous.kind === "left" && previous.seconds === seconds ? previous : { kind: "left", seconds };

function advance(state: PaceState, report: PaceReport): PaceState {
  if (!Number.isFinite(report.at) || !Number.isFinite(report.fraction)) return state;
  const part = partOf(report.step, report.steps);
  // A new part starts a new clock and a new span of pictures; what was made stays made.
  const run: PaceState = sameParts(state.part, part)
    ? state
    : { ...START, part, best: state.best, last: state.last };
  const at = run.last === null ? report.at : Math.max(report.at, run.last);
  const fraction = Math.max(Math.min(1, Math.max(0, report.fraction)), run.best);
  const origin = run.origin ?? at;
  const floor = run.origin === null ? fraction : run.floor;
  const samples = fraction > 0 ? withSample(run.samples, at, fraction) : run.samples;
  // The first picture: the first report with a share made. A run joined late takes its first report as its first picture.
  const pictured = run.pictureAt === null && fraction > 0;
  const pictureAt = pictured ? at : run.pictureAt;
  const pictureFraction = pictured ? fraction : run.pictureFraction;
  const parts = inParts(part);
  const finishing = run.finishing || (!parts && fraction >= FINISHING_FROM);
  const seen: PaceState = {
    ...run,
    part,
    origin,
    floor,
    pictureAt,
    pictureFraction,
    best: fraction,
    last: at,
    samples,
    finishing,
  };

  if (parts) return { ...seen, value: NO_TIME_LEFT };
  if (finishing) return { ...seen, value: FINISHING };

  const rendered = (at - origin) / 1000;
  const made = fraction - floor;
  const total = made > 0 && rendered > 0 ? rendered / made : null;
  const raw = leftFromPace(seen, samples, at, fraction);

  const shown =
    raw === null ? seen.shown : seen.shown === null ? roundTimeLeft(raw) : held(seen.shown, raw);
  // The alarm's reference is taken once, and later than the first figure: a figure said a few seconds in is on average a little too short, and healthy renders pass 1.5 times a total taken from it.
  const reference =
    seen.base === null &&
    total !== null &&
    raw !== null &&
    rendered >= LONGER_REFERENCE_RENDERED_SECONDS &&
    (fraction >= LONGER_REFERENCE_FRACTION || rendered >= LONGER_REFERENCE_RENDERED_ALONE_SECONDS);
  const longer =
    seen.longer || (total !== null && seen.base !== null && total > LONGER_FACTOR * seen.base);
  return {
    ...seen,
    shown,
    base: reference ? total : seen.base,
    longer,
    value: longer ? LONGER : shown === null ? ESTIMATING : figureOf(seen.value, shown),
  };
}

/** The state after one more report of the run. Never throws and never changes the state it is given: a report it cannot
 *  read leaves the answer as it was. */
export function notePace(state: PaceState, report: PaceReport): PaceState {
  try {
    return advance(state, report);
  } catch {
    return state;
  }
}
