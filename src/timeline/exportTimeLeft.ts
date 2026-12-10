// The one place that decides what time left a running export may say. Pure: no store, no clock, no I/O. The progress
// reporter hands it each report of one run (when it arrived and the share of the whole render made) and publishes the
// answer; the card, the Export dialog and the assistant's export list (`time_left_s`) only read that answer (and, between
// two reports, `timeLeftAt` with their own clock), so they can never disagree. The slow banner and the assistant's
// `projected_total_s` do not read it: they need the render's raw, unrounded pace and keep reading that on purpose. It
// works on the share made (the frames written against the frames the file will have, the end card included; nothing before
// the first picture), never on ffmpeg's own `speed=` (a whole-run average that counts start-up).
//
// The rule, in the order it is applied to every report:
//  - from 90 % done the answer is "finishing", for good: the last tenth is the end of the render and the file's write, and
//    a number there is the least reliable one;
//  - until a pace can be read the answer is "estimating" (nothing at all before the first report, and nothing in a part
//    before the last of a render made in parts). The pace is read from the pictures of the feed itself: the first picture
//    starts a span, and once 5 s of pictures with some progress in them are behind it the first figure is said, however
//    little is made by then and however long the render has been running. That first figure is rough; it is allowed to change;
//  - once it has been said there is always an answer: a figure from the pace of the last 20 s, kept on a rounding grid
//    (under a minute, whole minutes to 10, 5 minutes to an hour, quarter hours after) so it moves by steps and not by
//    seconds, or "estimating" where no honest figure can be read. The pace is read off the reports that made something
//    new, up to the newest of them: a report that repeats the share made is time passing, not a point of the curve, so
//    the figure stands between two new pictures (a starved encoder delivers them in bursts), and pictures that arrive in
//    one burst after a quiet are counted over the quiet they took and not over the last seconds alone.
//    A render that has made nothing new for the whole 20 s has no pace to read: its figure is withdrawn to "estimating"
//    until it makes something again (`timeLeftAt` says the same between two reports, by the clock).
//    A reading faster than the whole run's pace since its first picture (the share made since then over the time since)
//    is held up to 1.5 times under it, so a render that sprints for a few seconds moves the figure by a bounded step and a
//    steady render is not touched. A reading slower than 1.5 times the whole run's pace is NOT held down to it: that would
//    say the old phase's pace for the new one (a slow PC's end card, after a fast start, was told "about 1 min" with
//    4 min left); the two disagree, so the answer is "estimating" until they agree again. A figure never rises above
//    twice any figure said over the last minute, so two looks a minute apart never see it more than double (a figure that
//    falls is a render that went faster, and is said at once); one that would is not held down to the bound either but
//    withdrawn, and a minute after the last figure said there is no bound. And when both halves of the last 20 s went at
//    a pace that leaves more than twice the figure, the answer is "estimating" too. So no figure is ever lower than the
//    pace reads: the last 20 s alone once turned "about 2 min" into "1 h 15 min" between two looks on a slow PC, and a
//    working export was cancelled; a figure held low through a slow phase is the same mistake the other way;
//  - when the average pace since the render began implies a total over 1.5 times the one it implied at the alarm's reference
//    point, the answer is "longer", for good. The reference point is the first moment the render has run 20 s and either made
//    15 % or run 60 s, with a pace that can be read. It is not the first figure: one said a few seconds in is on average a
//    little too short, and healthy renders pass 1.5 times a total taken from it. Replayed on the recorded runs, a reference taken
//    there says "longer" on a healthy run and catches a 3 times slowdown in 41 of 53 runs instead of 48. A stall before the
//    reference point is therefore met by no alarm: the figure grows while nothing is made, is withdrawn to "estimating"
//    once nothing has been made for 20 s, and the reader's own quiet rule says nothing of the time after 60 s.
// A render made in parts says nothing until its final encode, which is the only part whose pace is the pace of what is left. A long export
// made in segments (exportSegments.ts) is not such a render here: each segment is drawn and encoded in one go, so the segments' pace is the
// pace of what is left. Its reporter (render.ts `segmentedProgress`) gives the share of its pictures made across all its segments, nothing
// for the sound made before them and the last twentieth for the join, and names no part, so the rule reads it as one run whose figure comes
// from the segments' pictures, from the first of them on.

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
/** A reading faster than the whole run's pace since its first picture is held up to the time left at that pace over this factor; one
 *  slower than this factor times it is a new phase the whole run's pace cannot speak for, and the figure is withdrawn. */
export const WHOLE_RUN_BAND = 1.5;
/** A figure over this factor times any figure said over the last STEP_WINDOW_SECONDS is withdrawn, not said. */
export const STEP_FACTOR = 2;
export const STEP_WINDOW_SECONDS = 60;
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

/** The largest figure on the grid at or under `seconds`. */
function gridFloor(seconds: number): number {
  if (seconds < 60) return UNDER_A_MINUTE_FIGURE;
  if (seconds < 600) return 60 * Math.floor(seconds / 60);
  if (seconds < 3600) return 300 * Math.floor(seconds / 300);
  return 900 * Math.floor(seconds / 900);
}

/** A figure said, and when it began to be said; `seconds` null from when a figure was withdrawn and none was said. */
interface Said {
  readonly at: number;
  readonly seconds: number | null;
}

/** The figures said over the window ending at `at`, with the one that was being said when it began. */
function inStepWindow(said: readonly Said[], at: number): readonly Said[] {
  const start = at - STEP_WINDOW_SECONDS * 1000;
  let from = 0;
  while (from + 1 < said.length && said[from + 1].at <= start) from++;
  return from > 0 ? said.slice(from) : said;
}

/** The highest figure that may be said at `at`: the grid figure at or under STEP_FACTOR times every figure said over the
 *  last window (none when nothing was said in it). A figure that falls is a render that went faster, and is said as soon
 *  as it is read; one above this is not said at all (it is withdrawn, never held down to the bound). */
function stepBound(said: readonly Said[], at: number): number {
  let hi = Number.POSITIVE_INFINITY;
  for (const { seconds } of inStepWindow(said, at))
    if (seconds !== null) hi = Math.min(hi, gridFloor(seconds * STEP_FACTOR));
  return hi;
}

/** The record of what was said, after `figure` is said at `at` (null: nothing is said, the figure is withdrawn). */
function noteSaid(said: readonly Said[], at: number, figure: number | null): readonly Said[] {
  const last = said[said.length - 1];
  if (last === undefined ? figure === null : last.seconds === figure) return inStepWindow(said, at);
  return inStepWindow([...said, { at, seconds: figure }], at);
}

/** The share made at `t`, read off the reports on either side of it (the window's reports and the one before it). */
function shareAt(samples: readonly Sample[], t: number): number {
  let before = samples[0];
  for (const sample of samples) {
    if (sample.at > t)
      return (
        before.fraction +
        ((sample.fraction - before.fraction) * (t - before.at)) / (sample.at - before.at)
      );
    before = sample;
  }
  return before.fraction;
}

/** Whether the render went, over each half of the last window, at a pace that leaves more than STEP_FACTOR times
 *  `figure`: a slow phase, not a blip, that the whole run's pace and the bound would otherwise hide behind a figure that
 *  is too low. Measured by reports, never guessed across a gap: not before the feed covers the whole window, not when
 *  the first half holds no report that made something of its own, and not when either half made nothing (a render that
 *  stands still is told by the withdrawal after a whole window of nothing, and by the quiet). */
function slowerThanSaid(
  samples: readonly Sample[],
  at: number,
  fraction: number,
  figure: number,
): boolean {
  const start = at - PACE_WINDOW_SECONDS * 1000;
  if (samples.length === 0 || samples[0].at > start) return false;
  const middle = at - (PACE_WINDOW_SECONDS * 1000) / 2;
  if (!samples.some((sample) => sample.at > start && sample.at <= middle)) return false;
  const first = shareAt(samples, middle) - shareAt(samples, start);
  const second = fraction - shareAt(samples, middle);
  if (!(first > 0) || !(second > 0)) return false;
  const half = PACE_WINDOW_SECONDS / 2;
  const limit = STEP_FACTOR * figure;
  return ((1 - fraction) * half) / first > limit && ((1 - fraction) * half) / second > limit;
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
  /** The reports that made something new (the first of each higher share), over the last window, with one at or
   *  before its start. The newest is when the render last made something. */
  readonly samples: readonly Sample[];
  /** The grid figure the pace reads (said, or withdrawn while the rule says "estimating"), or null until the first one. */
  readonly shown: number | null;
  /** The figures said over the last STEP_WINDOW_SECONDS, with the one being said when it began (null from a withdrawal: none was). */
  readonly said: readonly Said[];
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
  said: Object.freeze([]) as readonly Said[],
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

/** The reports that made something new, over the window ending at the newest of them, plus the one before it that gives
 *  the window its start. A report at the instant of the newest replaces it; one that made nothing new adds nothing and
 *  leaves the window where it is: the pace is read up to the newest new picture (see `advance`). */
function withSample(samples: readonly Sample[], at: number, fraction: number): readonly Sample[] {
  const newest = samples[samples.length - 1];
  if (newest !== undefined && newest.at !== at && !(fraction > newest.fraction)) return samples;
  const added =
    newest === undefined
      ? [{ at, fraction }]
      : newest.at === at
        ? [...samples.slice(0, -1), { at, fraction }]
        : [...samples, { at, fraction }];
  const start = at - PACE_WINDOW_SECONDS * 1000;
  let from = 0;
  while (from + 1 < added.length && added[from + 1].at <= start) from++;
  const kept = from > 0 ? added.slice(from) : added;
  return kept.length > MAX_SAMPLES ? kept.slice(kept.length - MAX_SAMPLES) : kept;
}

/** What the pace of the last window says is left: what is left of the share, over the share made per second between the
 *  window's start (read between the reports that made something on either side of it, or the first picture when the
 *  feed began inside it) and now. A reading faster than the whole run's pace since its first picture allows is held up
 *  to WHOLE_RUN_BAND of it (a render that sprints for a few seconds moves the figure by a bounded step); a slower one is
 *  never held down to it, since that would say the old phase's pace for the new one: it is `slower`, and the figure is
 *  withdrawn until the two agree. `left` is null when no pace can be read: too little feed, nothing made in the window,
 *  or a time that cannot be real. */
function readPace(
  state: Pick<PaceState, "pictureAt" | "pictureFraction">,
  samples: readonly Sample[],
  at: number,
  fraction: number,
): { readonly left: number | null; readonly slower: boolean } {
  const oldest = samples[0];
  if (!oldest) return NO_READING;
  const start = at - PACE_WINDOW_SECONDS * 1000;
  let from = oldest.at;
  let made = oldest.fraction;
  if (oldest.at < start) {
    const next = samples[1];
    from = start;
    made =
      next === undefined
        ? oldest.fraction
        : oldest.fraction +
          ((next.fraction - oldest.fraction) * (start - oldest.at)) / (next.at - oldest.at);
  }
  const span = (at - from) / 1000;
  const gained = fraction - made;
  if (!(span >= PACE_MIN_SPAN_SECONDS) || !(gained > 0)) return NO_READING;
  const recent = ((1 - fraction) * span) / gained;
  const whole = leftAtWholeRunPace(state, at, fraction);
  const slower = whole !== null && recent > whole * WHOLE_RUN_BAND;
  const left = whole === null ? recent : Math.max(whole / WHOLE_RUN_BAND, recent);
  return {
    left: Number.isFinite(left) && left >= 0 && left <= IMPLAUSIBLE_SECONDS ? left : null,
    slower,
  };
}

const NO_READING = Object.freeze({ left: null, slower: false });

/** The time left at the pace of the whole run since its first picture: the work done over the time it took. Null before
 *  5 s of pictures, or when nothing has been made since the first. */
function leftAtWholeRunPace(
  state: Pick<PaceState, "pictureAt" | "pictureFraction">,
  at: number,
  fraction: number,
): number | null {
  if (state.pictureAt === null) return null;
  const span = (at - state.pictureAt) / 1000;
  const made = fraction - state.pictureFraction;
  if (!(span >= PACE_MIN_SPAN_SECONDS) || !(made > 0)) return null;
  const left = ((1 - fraction) * span) / made;
  return Number.isFinite(left) && left >= 0 ? left : null;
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
  // The first picture: the first report with a share made (a run joined late takes its first report). A report at the
  // same instant as the first picture replaces it, as it replaces any report at one instant.
  const pictured = run.pictureAt === null && fraction > 0;
  const pictureAt = pictured ? at : run.pictureAt;
  const pictureFraction =
    pictured || (run.pictureAt !== null && at === run.pictureAt) ? fraction : run.pictureFraction;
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
  // The pace is read up to the newest report that made something: between two new pictures it stands as it was read at
  // the last (a starved encoder delivers its pictures in bursts, and the seconds between two bursts are not a slower
  // phase); the clock speaks for the gap only once it lasts the whole window (madeNothingFor).
  const end = samples.length > 0 ? samples[samples.length - 1].at : at;
  const reading = readPace(seen, samples, end, fraction);
  const raw = reading.left;

  const figure =
    raw === null ? seen.shown : seen.shown === null ? roundTimeLeft(raw) : held(seen.shown, raw);
  // No figure is said lower than the pace reads, nor one from before a whole window in which nothing new was made:
  // "estimating" while the last window is slower than the whole run's pace allows (a new, slower phase), while the
  // figure would rise more than twice over one said within the minute, through a slow phase both halves of the window
  // show, and once nothing has been made for the window; until they agree again, or the render makes something.
  const withdrawn =
    figure !== null &&
    (reading.slower ||
      figure > stepBound(seen.said, at) ||
      madeNothingFor(samples, at) ||
      slowerThanSaid(samples, end, fraction, figure));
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
    shown: figure,
    said: figure === null ? seen.said : noteSaid(seen.said, at, withdrawn ? null : figure),
    base: reference ? total : seen.base,
    longer,
    value: longer
      ? LONGER
      : figure === null || withdrawn
        ? ESTIMATING
        : figureOf(seen.value, figure),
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

/** Whether nothing new has been made for a whole window up to `at`: the newest report that made something is that old. */
function madeNothingFor(samples: readonly Sample[], at: number): boolean {
  const newest = samples[samples.length - 1];
  return newest !== undefined && at - newest.at >= PACE_WINDOW_SECONDS * 1000;
}

/** Whether, at `now` (a reader's clock, at or after the run's newest report), the run has made nothing new for a whole
 *  window: a figure is then withdrawn to "estimating", as the next report would withdraw it. The card, the dialog and the
 *  assistant's list read between reports, and a starved encoder may print nothing for minutes. */
export function nothingMadeFor(state: PaceState, now: number): boolean {
  return Number.isFinite(now) && madeNothingFor(state.samples, Math.max(now, state.last ?? now));
}

/** What may be said at `now`, a moment at or after the run's newest report: the answer after that report, with a figure
 *  withdrawn to "estimating" once nothing new has been made for a whole window ({@link nothingMadeFor}). */
export function timeLeftAt(state: PaceState, now: number): TimeLeft {
  return state.value.kind === "left" && nothingMadeFor(state, now) ? ESTIMATING : state.value;
}

/** When the figure said now is withdrawn by the clock alone if the render makes nothing new before then: the newest report
 *  that made something, plus the window. Null when no figure is said. A screen that redraws on a clock redraws then too, so
 *  it says what the rule says at that moment, as the assistant's list (worked out at the call) does. */
export function figureWithdrawnAt(state: PaceState): number | null {
  const newest = state.samples[state.samples.length - 1];
  return state.value.kind === "left" && newest !== undefined
    ? newest.at + PACE_WINDOW_SECONDS * 1000
    : null;
}
