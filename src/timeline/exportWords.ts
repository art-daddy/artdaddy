// The words an export uses about itself, once: where it is, how far, what stopped it. Pure, so the chat
// card, the assistant's export list and the tests all say the same thing, and a number that is not a
// number never reaches a sentence.
import { reasonOfError, type ExportReasonCode } from "../api/exportReason";
import { CHIP_ROW_NOTES } from "./chipRow";
import { D2_WORDS } from "./exportChoiceWords";
import { CHIP_MAKERS, type ModeReason } from "./exportEncoder";
import {
  describeExportSize,
  describeExportTime,
  type DialogEstimate,
  type ExportMode,
} from "./exportOptions";
import {
  figureWithdrawnAt,
  IMPLAUSIBLE_SECONDS,
  NO_TIME_LEFT,
  nothingMadeFor,
  roundTimeLeft,
  type PaceState,
  type TimeLeft,
} from "./exportTimeLeft";
import type { BusyPart } from "./exportActivity";
import { LONG_RUN_SECONDS } from "./exportTrace";

export type LiveStageName = "queued" | "preparing" | "rendering" | "checking" | "saving";

/** What the card knows about the export that is running: the stage, how far, and when the render last
 *  moved (an output position or a frame count that changed), which is what "no progress" counts from. */
export interface LiveFacts {
  readonly stage: LiveStageName;
  /** When this export's turn began (ms since the epoch). */
  readonly startedAt: number;
  readonly fraction: number | null;
  readonly etaSec: number | null;
  /** The part of a streamed render being made (0-based) and how many there are, the last being the encode. */
  readonly step: number | null;
  readonly steps: number | null;
  readonly lastMoveAt: number;
  /** Whether the export's processors or disk were busy over the last three minutes, as the watch reads them: true, false
   *  (idle), or null when that cannot be told (no reading yet, or the app cannot read it). Absent where nothing reads it. */
  readonly busy?: boolean | null;
  /** What may be said about the time left (exportTimeLeft.ts): the store advances it with every progress report of this
   *  export's own feed, so it carries the rule's memory of this run and no other. Absent where nothing feeds it: no time is said. */
  readonly timeLeft?: TimeLeft;
  /** The rule's memory of this run, where the store keeps it: between two reports a figure is withdrawn by the clock once
   *  nothing new has been made for the rule's window (exportTimeLeft.ts `nothingMadeFor`). */
  readonly pace?: PaceState;
  /** What was busy when `busy` is true, as the watch reads it (exportActivity.ts): the words name it. Absent or empty
   *  when that is not known. */
  readonly busyParts?: readonly BusyPart[];
  /** The no-progress question is up for this export (exportTrace.ts RunWatch): the card asks the person whether to keep
   *  waiting or stop it. Absent or false when it is not. */
  readonly asking?: boolean;
  /** The four-hour question is up for this export (exportTrace.ts RunWatch, LONG_RUN_SECONDS): the card asks the person
   *  whether to keep going or stop it. Absent or false when it is not. Never up beside `asking`. */
  readonly askingLong?: boolean;
}

/** A render that has not moved for this long is said to have made no progress (the same silence the
 *  report logs as a stall; a test pins the two together). */
export const QUIET_SECONDS = 60;

/** A render that has made no new picture for this long, while its processors are busy, is told it may be left to work:
 *  one grey line more under the bar. */
export const QUIET_BUSY_NOTE_SECONDS = 300;

/** How often a line that counts minutes is redrawn while an export runs: well inside the minute it promises. The chat
 *  card and the Export dialog share it. */
export const STATUS_REFRESH_MS = 10_000;

const whole = (value: number): number =>
  Number.isFinite(value) ? Math.max(0, Math.round(value)) : 0;

/** Seconds since the render last moved, while it is preparing or rendering; zero in any other stage
 *  (checking the file and saving are not the render standing still). */
export function quietSeconds(live: LiveFacts, now: number): number {
  if (live.stage !== "preparing" && live.stage !== "rendering") return 0;
  return whole((now - live.lastMoveAt) / 1000);
}

/** A silence the way the card counts it: "75 s" under two minutes, "3 min" after (whole minutes gone). */
function quietLength(seconds: number): string {
  return seconds < 120 ? `${seconds} s` : `${Math.floor(seconds / 60)} min`;
}

/** The two answers to the no-progress question, as its buttons say them. */
export const KEEP_WAITING_WORDS = "Keep waiting";
export const STOP_WORDS = "Stop";

/** What the no-progress question says above its two buttons (Keep waiting, Stop): how long the export has made no
 *  progress, counted as the line under the bar counts it. "No progress" is said only when nothing at all moves, as
 *  there; a quiet export whose processes are busy (a heavy part at its ceiling) or cannot be read has made "No new
 *  picture". The owner's words, 2 Dec 2026: "No progress for 3 min: Keep waiting / Stop". */
export function describeNoProgressQuestion(live: LiveFacts, now: number): string {
  const length = quietLength(quietSeconds(live, now));
  return live.busy === false ? `No progress for ${length}` : `No new picture for ${length}`;
}

/** The answer to the four-hour question that lets the export run on, as its button says it (the owner's words). */
export const KEEP_GOING_WORDS = "Keep going";

/** What the four-hour question says above its two buttons (Keep going, Stop). The owner's words, 2 Dec 2026: "Still
 *  exporting after 4 hours: Keep going / Stop". The hours are the rule's, whenever it is read: the question is put once. */
export function describeLongRunQuestion(): string {
  return `Still exporting after ${Math.round(LONG_RUN_SECONDS / 3600)} hours`;
}

export function describeStage(live: LiveFacts): string {
  switch (live.stage) {
    case "queued":
      return "Waiting";
    case "preparing":
      return "Preparing · checking your clips";
    case "checking":
      return "Checking the file";
    case "saving":
      return "Saving";
    case "rendering": {
      const { step, steps } = live;
      if (
        step !== null &&
        steps !== null &&
        Number.isInteger(step) &&
        Number.isInteger(steps) &&
        steps > 1 &&
        step >= 0 &&
        step < steps
      )
        return step === steps - 1 ? "Encoding" : `Rendering part ${step + 1} of ${steps - 1}`;
      return "Rendering and encoding";
    }
  }
}

/** A render's own guess at the time left, or null when it cannot be one: not a number, negative, or more than two days. */
function plausibleEta(eta: number | null): number | null {
  return eta === null || !Number.isFinite(eta) || eta < 0 || eta > 48 * 3600 ? null : eta;
}

/** How long a render thinks is left, in seconds, or null when that is not worth saying: the render is not
 *  under way, it has stopped moving, or the number cannot be a time left. This is the render's own raw pace (ffmpeg's speed, start-up
 *  counted), unrounded and ungated: the slow banner and the assistant's `projected_total_s` read it. What a person is TOLD is
 *  {@link timeLeftNow}. */
export function timeLeftSeconds(live: LiveFacts, now: number): number | null {
  if (live.stage !== "rendering" || quietSeconds(live, now) >= QUIET_SECONDS) return null;
  return plausibleEta(live.etaSec);
}

/** What a person is told about the time left, in each of the rule's answers (the rule itself is exportTimeLeft.ts). Written here and nowhere else. */
export const FINISHING_WORDS = "Finishing";
export const LONGER_WORDS = "taking longer than expected";
export const ESTIMATING_WORDS = "Estimating time";

/** Said by the dialog and the menu bar while an export waits for the check of the saved sign-in (art-daddy/backlog#1143). */
export const CHECKING_SIGN_IN = "Checking your sign-in…";

/** A stored answer, read as one of the five the rule gives. Anything else (not an object, a kind the rule does not have, a figure that is not on the
 *  rounding grid or cannot be a time) reads as none: what the rule would not show is never said. */
function readTimeLeft(value: unknown): TimeLeft {
  if (typeof value !== "object" || value === null) return NO_TIME_LEFT;
  const { kind, seconds } = value as { kind?: unknown; seconds?: unknown };
  if (kind === "finishing" || kind === "longer" || kind === "estimating") return { kind };
  if (
    kind === "left" &&
    typeof seconds === "number" &&
    Number.isFinite(seconds) &&
    seconds > 0 &&
    seconds <= IMPLAUSIBLE_SECONDS &&
    roundTimeLeft(seconds) === seconds
  )
    return { kind, seconds };
  return NO_TIME_LEFT;
}

/** A render made in parts, and not at its last: only the final encode runs at the pace of what is left, so no part before it has a time left to say.
 *  Reads `step` and `steps` the way {@link describeStage} does. */
function inEarlierPart(live: Pick<LiveFacts, "step" | "steps">): boolean {
  const { step, steps } = live;
  return (
    step !== null &&
    steps !== null &&
    Number.isInteger(step) &&
    Number.isInteger(steps) &&
    steps > 1 &&
    step >= 0 &&
    step < steps - 1
  );
}

/** What may be said about the time left of an export right now: the rule's answer for this run (`live.timeLeft`, advanced by every report of the
 *  run's own feed), kept to the things only a clock and the stage can know. It is said only while the render is under way (not while the file
 *  is checked or saved), not once the render has made no new picture for a minute (a figure from before the silence is no longer news), and not
 *  while a render made in parts is at a part before the last; and a figure is "Estimating time" once nothing new has been made for the rule's
 *  window, even when no report has come since to say so. The one answer the status line, the Export dialog and the assistant's export list share. */
export function timeLeftNow(live: LiveFacts, now: number): TimeLeft {
  if (live.stage !== "rendering" || quietSeconds(live, now) >= QUIET_SECONDS) return NO_TIME_LEFT;
  if (inEarlierPart(live)) return NO_TIME_LEFT;
  const said = readTimeLeft(live.timeLeft);
  return said.kind === "left" && live.pace !== undefined && nothingMadeFor(live.pace, now)
    ? { kind: "estimating" }
    : said;
}

/** The figure of {@link timeLeftNow} in whole seconds (a value on the rounding grid), or null when what is said is not a figure ("Finishing", "taking
 *  longer than expected", nothing). What the assistant's export list reports as `time_left_s`: never a number the person is not shown. */
export function shownTimeLeftSeconds(live: LiveFacts, now: number): number | null {
  const said = timeLeftNow(live, now);
  return said.kind === "left" ? said.seconds : null;
}

/** The next moment after `now` at which what is said of this export changes by the clock alone, with no report: a figure
 *  withdrawn to "Estimating time" once nothing new has been made for the rule's window, the time left given up (and the
 *  quiet said) once the render has not moved for a minute, the grey line at five. Null when none is due. The card and
 *  the Export dialog redraw then as well as on their ten-second clock, so they say what the rule says at that moment, as
 *  the assistant's list, worked out at the call, does. */
export function nextWordsChangeAt(live: LiveFacts, now: number): number | null {
  if (live.stage !== "preparing" && live.stage !== "rendering") return null;
  // `quietSeconds` rounds to the nearest second: a quiet of N s begins half a second before N whole seconds have passed.
  const quietReaches = (seconds: number): number => live.lastMoveAt + seconds * 1000 - 500;
  const due = [quietReaches(QUIET_SECONDS), quietReaches(QUIET_BUSY_NOTE_SECONDS)];
  if (
    live.stage === "rendering" &&
    live.pace !== undefined &&
    readTimeLeft(live.timeLeft).kind === "left"
  ) {
    const withdrawn = figureWithdrawnAt(live.pace);
    if (withdrawn !== null) due.push(withdrawn);
  }
  const next = due.filter((at) => Number.isFinite(at) && at > now);
  return next.length > 0 ? Math.min(...next) : null;
}

/** An answer of the rule in words: "about 4 min left", "under a minute left", "Estimating time", "Finishing", "taking longer than expected", or nothing. */
export function describeTimeLeft(timeLeft: TimeLeft): string {
  switch (timeLeft.kind) {
    case "left": {
      const time = describeExportTime(timeLeft.seconds);
      return time ? `${time} left` : "";
    }
    case "estimating":
      return ESTIMATING_WORDS;
    case "finishing":
      return FINISHING_WORDS;
    case "longer":
      return LONGER_WORDS;
    case "none":
      return "";
  }
}

/** The front of the one line under the bar: how long it has been going or that it has made no progress, the stage by
 *  name, and how far a render is. Everything but the time left, which the Export dialog shows on its own side of the
 *  panel. Refreshed by a clock (at least every minute), not by the progress feed, which goes quiet exactly when the line
 *  matters most. */
export function describeStageLine(live: LiveFacts, now: number): string {
  if (live.stage === "queued") return describeStage(live);
  const quiet = quietSeconds(live, now);
  const parts: string[] = [];
  if (quiet >= QUIET_SECONDS) {
    const length = quietLength(quiet);
    // A quiet render whose processes are working is working on something heavy, and one whose activity cannot be read
    // is only said to be quiet: "No progress" is said only when nothing at all moves.
    if (live.busy === true) parts.push("Still working", `no new picture for ${length}`);
    else if (live.busy === false) parts.push(`No progress for ${length}`);
    else parts.push(`No new picture for ${length}`);
  } else {
    // Checking the file and saving go on for minutes on a long export, and a line that never changed
    // would look as stuck as one that is.
    const minutes = Math.floor(whole(now - live.startedAt) / 60_000);
    if (minutes >= 1) parts.push("Still working", `${minutes} min in`);
  }
  parts.push(describeStage(live));
  if (live.stage === "rendering" && live.fraction !== null && Number.isFinite(live.fraction))
    parts.push(`${Math.round(Math.min(1, Math.max(0, live.fraction)) * 100)}%`);
  return parts.join(" · ");
}

/** The one line under the bar: the front ({@link describeStageLine}) and what may be said about the time left ({@link timeLeftNow}):
 *  a figure, "Finishing", or "taking longer than expected"; nothing before the rule has one to say. */
export function describeLiveStatus(live: LiveFacts, now: number): string {
  const front = describeStageLine(live, now);
  if (live.stage === "queued") return front;
  const left = describeTimeLeft(timeLeftNow(live, now));
  return left ? `${front} · ${left}` : front;
}

/** The grey line that follows the status once a busy render has made no new picture for five minutes, or null. It says
 *  what is busy (the processor, its file reads, its memory, the file being written: what the watch measured, not a guess)
 *  and what the person can do; the app asks them about such an export only at its ceilings, and never stops it. */
export function describeQuietNote(live: LiveFacts, now: number): string | null {
  if (live.busy !== true || quietSeconds(live, now) < QUIET_BUSY_NOTE_SECONDS) return null;
  const busy = describeBusy(live.busyParts);
  return `${busy.charAt(0).toUpperCase()}${busy.slice(1)}. You can cancel at any time.`;
}

/** Each thing that can keep a quiet export busy, in words. */
const BUSY_WORDS: Readonly<Record<BusyPart, string>> = {
  processor: "the processor is busy on a heavy part",
  reading: "it is still reading its files",
  memory: "it is paging memory",
  writing: "the file is still being written",
};
const BUSY_ORDER: readonly BusyPart[] = ["processor", "reading", "memory", "writing"];

/** What keeps a quiet export busy, in words, naming only what the watch measured: "the processor is busy on a heavy
 *  part", "the file is still being written", or several joined ("the processor is busy on a heavy part and the file is
 *  still being written"); "its processes are busy" when what is busy is not known. */
export function describeBusy(parts: readonly BusyPart[] | undefined): string {
  const words = BUSY_ORDER.filter((part) => parts?.includes(part) === true).map(
    (part) => BUSY_WORDS[part],
  );
  if (words.length === 0) return "its processes are busy";
  return words.length === 1
    ? words[0]
    : `${words.slice(0, -1).join(", ")} and ${words[words.length - 1]}`;
}

/** What the assistant is told about a running export that has made no new picture for a while but whose processes are
 *  busy: what is busy, as the watch measured it, and that a cancel for that alone is the wrong answer. Model-facing, so
 *  lane L2 reviews the words. */
export function busyNoteForAssistant(quietForSeconds: number, parts?: readonly BusyPart[]): string {
  const minutes = Math.max(1, Math.round(quietForSeconds / 60));
  return `Still working: ${describeBusy(parts)}, it just has not finished a new picture for ${minutes} min. That is normal for a heavy project or a slow PC; do not cancel it for that alone.`;
}

/** What the assistant is told about a running export that has made no new picture for `quietForSeconds`: busy (its
 *  processes are working) is {@link busyNoteForAssistant}, naming what is busy; idle (nothing at all moves) and unknown
 *  (the app cannot read its processes) say how it stands. Every one of them tells the assistant not to cancel: the app
 *  does not stop such an export, the person decides, and while the no-progress question can come (`asks`: its switches
 *  are on) the note says the app will put it to them. Model-facing. */
export function quietNoteForAssistant(
  quietForSeconds: number,
  busy: boolean | null,
  parts?: readonly BusyPart[],
  asks: boolean = true,
): string {
  if (busy === true) return busyNoteForAssistant(quietForSeconds, parts);
  const minutes = Math.max(1, Math.round(quietForSeconds / 60));
  const then = asks
    ? " If it stays stuck, the app asks them on its export card whether to keep waiting or stop."
    : "";
  if (busy === false)
    return `Nothing has moved for ${minutes} min. Do not cancel it for that: only the person decides to stop it.${then}`;
  return `No new picture for ${minutes} min; the app cannot tell from here whether the processor is busy. Do not cancel it for that: only the person decides to stop it.${then}`;
}

/** What the assistant is told about an export the app is asking the person about (it made no progress for the rule's
 *  interval, and the export card asks: Keep waiting or Stop). It opens with the status to pass on, the card's own count
 *  ("Waiting for your answer: no progress for 3 min"), and adds no instruction to cancel: the rule stays that a running
 *  export is cancelled only when the person's latest message asks. Model-facing. */
export function waitingNoteForAssistant(
  quietForSeconds: number,
  busy: boolean | null,
  parts?: readonly BusyPart[],
): string {
  const minutes = Math.max(1, Math.floor(quietForSeconds / 60));
  const what =
    busy === false
      ? `no progress for ${minutes} min`
      : `no new picture for ${minutes} min${busy === true ? ` (${describeBusy(parts)})` : ""}`;
  return `Waiting for your answer: ${what}. ArtDaddy is asking on the export card, in its window, whether to keep waiting or stop; it does not stop the export by itself. Pass this on to the person, and do not cancel the export unless their latest message asks you to stop it.`;
}

/** What the assistant is told about an export the app is asking the person about because it has been running for four hours
 *  (the export card asks: Keep going or Stop). It opens with the status to pass on, in the card's own words, says the export
 *  runs on whatever the answer, and adds no instruction to cancel. Model-facing. */
export function longRunNoteForAssistant(): string {
  return `Waiting for your answer: ${describeLongRunQuestion().toLowerCase()}. ArtDaddy is asking on the export card, in its window, whether to keep going or stop; the export keeps running meanwhile, and the app does not stop it by itself. Pass this on to the person, and do not cancel the export unless their latest message asks you to stop it.`;
}

/** What the card, the assistant and the library are told when the app process saved a film beside a file it found at its
 *  destination, which it was not to replace: that file is left as it was, and the export is saved under the next free name,
 *  as a default destination is numbered. */
export function savedBesideNote(asked: string, savedAs: string): string {
  return `A file was already at “${asked}”, so this export was saved beside it as “${savedAs}”. That file was not touched.`;
}

/** What the card says when a start again (Try again, or the app's own restart of one) finds a file at its destination: it replaces
 *  nothing, and goes beside it. */
export function besideRetryNote(asked: string, savedAs: string): string {
  return `A file was already at “${asked}”, so this export goes beside it, as “${savedAs}”. That file stays as it is.`;
}

/** The same for an export the app started again by itself (segmentsRestart.ts), which replaces no file either. */
export function restartSavedBesideNote(asked: string, savedAs: string): string {
  return `A file was at “${asked}”, and an export that ArtDaddy starts again by itself replaces no file, so it was saved beside it as “${savedAs}”. That file was not touched.`;
}

/** What an export is expected to take: one sentence for the Export dialog before the click and for the chat card while it runs (the card leaves a guess out).
 *  Nothing when there is no time to say. An assistant is told it through {@link describeExpectedForAssistant}, which says nothing for a guess.
 *  `all` is for several files run one after another: it names the time in all and no size, which is one file's. A rough guess says what it was made
 *  from (its `basis`, exportOptions.ts `TimeBasis`): one or two exports like it, this PC's other exports, or nothing at all. */
export function describeExpected(
  estimate: DialogEstimate | null | undefined,
  scope: "file" | "all" = "file",
): string {
  if (!estimate) return "";
  const time = describeExportTime(estimate.seconds);
  if (!time) return "";
  const span = scope === "all" ? `${time} in all` : time;
  if (estimate.guessed) return `Expected: ${span}. ${roughGuessFrom(estimate.basis)}`;
  const size = scope === "all" ? "" : describeExportSize(estimate.finalBytes);
  return `Expected: ${span}${size ? `, a file of ${size}` : ""}, from earlier exports on this PC.`;
}

/** The words after a time that is a rough guess, by what it was made from. */
function roughGuessFrom(basis: DialogEstimate["basis"]): string {
  if (basis === "few-of-kind")
    return "A rough guess: only one or two exports like this have run on this PC.";
  if (basis === "pc-scaled") return "A rough guess from this PC's other exports.";
  return D2_WORDS.timesGuessed;
}

/** What an assistant may be told about how long an export is expected to take: what the chat card shows, which is a time worked out from this PC's own earlier
 *  exports, and nothing when it is a guess from the size of the export (said aloud by an assistant, a guess reads as a promise). The ONE rule of every place that
 *  hands an expectation to an assistant (the `export` reply, for the whole timeline and for separate files, and the `manage_exports` list), so none of them reads `guessed`
 *  on its own. Only an expectation marked as measured is told: one with no mark either way is not. Null for nothing to tell. */
export function expectationForAssistant<E extends { readonly guessed: boolean }>(
  expectation: E | null | undefined,
): E | null {
  return expectation?.guessed === false ? expectation : null;
}

/** {@link describeExpected} for an assistant: the card's own sentence for a measured time, and nothing for a guess ({@link expectationForAssistant}). */
export function describeExpectedForAssistant(
  expectation: DialogEstimate | null | undefined,
  scope: "file" | "all" = "file",
): string {
  return describeExpected(expectationForAssistant(expectation), scope);
}

/** What the Export dialog's panel says while its own export goes. */
export interface DialogProgress {
  /** Left of the panel: the stage by name, and how far a render is. */
  readonly status: string;
  /** The bar: how far, or null when that is not known. */
  readonly fraction: number | null;
  /** Right of the panel: how fast the render goes (a multiple of the video's length), or null when not worth saying. */
  readonly speed: number | null;
  /** Right of the panel, after the speed: what may be said about the time left, in words ("about 4 min left", "Finishing", "taking longer than expected"), or "" when nothing. The words of the chat card's line. */
  readonly timeLeft: string;
}

const unitOrNull = (value: number | null): number | null =>
  value !== null && Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : null;
const rateOrNull = (value: number): number | null =>
  Number.isFinite(value) && value > 0 ? value : null;

/** What the Export dialog's panel says about the export it follows. `own` is that export's own feed (it has none until
 *  its turn comes, and none once it has settled), `place` its place in line while it waits. The dialog's own job, the
 *  last four fields, is moved by WHICHEVER export is rendering, so it is trusted only before the export has an id: once it
 *  has one, a panel that read the job would say another export's percent. */
export function describeDialogProgress(
  view: {
    readonly own: (LiveFacts & { readonly speed: number }) | null;
    readonly place: number | null;
    readonly phase: "preparing" | "rendering";
    readonly fraction: number | null;
    /** What the rule says of the job's own feed (exportTimeLeft.ts), read only where `own` is not there. */
    readonly timeLeft: TimeLeft;
    readonly speed: number;
    /** The export waits for a test of this PC's graphics chip before it is queued (the job's own, store/exportJob.ts). */
    readonly checkingChip?: boolean;
    /** The export waits for the check of the saved sign-in before it is queued (the job's own, store/exportJob.ts). */
    readonly checkingSignIn?: boolean;
  },
  now: number,
): DialogProgress {
  const { own } = view;
  if (own)
    return {
      status: describeStageLine(own, now),
      fraction: unitOrNull(own.fraction),
      speed: own.stage === "rendering" ? rateOrNull(own.speed) : null,
      timeLeft: describeTimeLeft(timeLeftNow(own, now)),
    };
  if (view.place !== null)
    return { status: describeWaiting(view.place), fraction: null, speed: null, timeLeft: "" };
  const rendering = view.phase === "rendering";
  const fraction = unitOrNull(view.fraction);
  return {
    status: !rendering
      ? view.checkingSignIn
        ? CHECKING_SIGN_IN
        : view.checkingChip
          ? CHIP_ROW_NOTES.checking
          : "Preparing…"
      : fraction === null
        ? "Starting…"
        : `${Math.round(fraction * 100)}%`,
    fraction,
    speed: rendering ? rateOrNull(view.speed) : null,
    // The same rule as the feed's, said in the same words; the job has no clock of its own to tell a render that stopped moving.
    timeLeft: rendering ? describeTimeLeft(readTimeLeft(view.timeLeft)) : "",
  };
}

/** One line for an export that runs below the normal setting: it says why and what it costs. Nothing for the
 *  normal setting, which needs no explaining. */
export function describeRung(rung: unknown): string {
  if (rung === 1)
    return "Using a gentler setting to fit this PC's memory · it may take a little longer";
  if (rung === 2) return "Using the gentlest setting to fit this PC's memory · it will take longer";
  return "";
}

/** What the Export dialog knows about the mode: what the app decided (exportChoice.ts) and what each way is estimated to
 *  take. */
export interface ModeView {
  /** The Mode row is on offer (a graphics chip has proven itself for this size, so the person may choose Full quality or Fast). */
  readonly showRow: boolean;
  /** What the row starts on. */
  readonly defaultMode: ExportMode;
  readonly reason: ModeReason;
  /** The processor's faster setting will be used (no row, no chip). */
  readonly faster: boolean;
  readonly fullSeconds: number | null;
  readonly fastSeconds: number | null;
  /** `fullSeconds` is a rough guess (exportChoice.ts `fullGuessed`): the row says so after it. Absent reads as sure, as before the flag. */
  readonly fullGuessed?: boolean;
  /** `fastSeconds` is a rough guess, as `fullGuessed` says of `fullSeconds`. */
  readonly fastGuessed?: boolean;
}

export interface ModeLines {
  /** The mode the dialog shows as chosen: Fast only where the row is shown. */
  readonly selected: ExportMode;
  /** Under the Mode row. */
  readonly hint: string | null;
  /** The amber note: why Fast is selected, or what it costs. */
  readonly note: string | null;
  /** What the other mode would take. */
  readonly alternative: string | null;
  /** The note for the faster processor setting, where there is no row. */
  readonly faster: string | null;
}

export const FAST_HINT =
  "Fast uses your graphics chip: usually quicker, and the file is usually larger.";
export const FASTER_SETTING_LINE = "To save time, ArtDaddy will use a faster setting.";

/** The words of the Export dialog's Mode row (exporter document, Appendix A): the row, what it starts on and why, what
 *  each way takes, and the faster setting where there is no row. `picked` is what the person chose in the row, or null
 *  while they have not touched it. */
export function describeModeLines(view: ModeView | null, picked: ExportMode | null): ModeLines {
  const none = {
    selected: "quality" as const,
    hint: null,
    note: null,
    alternative: null,
    faster: null,
  };
  if (!view) return none;
  const selected: ExportMode = view.showRow ? (picked ?? view.defaultMode) : "quality";
  const full = describeExportTime(view.fullSeconds);
  const fast = describeExportTime(view.fastSeconds);
  if (!view.showRow) return { ...none, faster: view.faster ? FASTER_SETTING_LINE : null };
  // A time that is a rough guess says so where it is said, as the dialog's line does (describeExpected).
  const fullSaid = full && view.fullGuessed ? `${full}, a rough guess` : full;
  const alternative =
    selected === "fast"
      ? full
        ? `Full quality would take ${full}${view.fullGuessed ? " (a rough guess)" : ""}.`
        : null
      : fast
        ? `Fast would take ${fast}${view.fastGuessed ? " (a rough guess)" : ""}.`
        : null;
  const note =
    selected !== "fast"
      ? null
      : picked === null && view.reason === "over_minute"
        ? `Fast is selected because this export would take over a minute on this PC${fullSaid ? ` (${fullSaid})` : ""}. The file will be larger. Choose Full quality for the smallest file.`
        : "The file will be larger.";
  return { selected, hint: FAST_HINT, note, alternative, faster: null };
}

/** One line for an export that runs on something other than the processor's normal setting: what it is and what it costs.
 *  Nothing for the normal setting, which needs no explaining. */
export function describeEncoder(encoder: unknown, reason: unknown): string {
  if ((CHIP_MAKERS as readonly unknown[]).includes(encoder))
    return `Using your graphics chip${reason === "over_minute" ? " to save time" : ""} · the file is larger`;
  if (encoder === "x264_fast") return "Using light compression to save time";
  return "";
}

/** What to say when the graphics chip stopped an export: to the person (the card's Try again, or where there is none), and
 *  to the assistant (which has no Try again: it exports again, and the app then keeps off the chip). */
export function describeChipFailure(audience: "card" | "again" | "assistant"): string {
  if (audience === "card")
    return "The graphics chip stopped this export. Try again uses the processor instead, which takes longer.";
  if (audience === "again")
    return "The graphics chip stopped this export. Export it again and the processor will be used, which takes longer.";
  return "The graphics chip stopped this export before it finished. It is set aside for a day: export again and the processor is used, which takes longer.";
}

/** What Try again will do after a failure, when it does anything beyond starting again: after running short of
 *  memory or time it uses a gentler setting, and when the setting that failed was already the lightest this export
 *  has it says so rather than promise a lighter run. Nothing for a failure a gentler setting does not touch. A stop at
 *  the ceiling of the no-progress rule (`ceilingStop`) is started again as it was, and says that. `lastRung` is the
 *  gentlest this export has (`gentlestRungOf`): the streamed engine has none, and with the switch for rungs off
 *  nothing gentler is offered. */
export function describeTryAgain(
  reason: ExportReasonCode,
  failedRung: unknown,
  lastRung: number = 2,
  ceilingStop: boolean = false,
): string {
  if (reason !== "memory_limit" && reason !== "time_limit") return "";
  if (ceilingStop) return "Try again starts it again with the same settings.";
  const ran = failedRung === 1 || failedRung === 2 ? failedRung : 0;
  if (ran >= lastRung)
    return "It was already running at its lightest setting, so trying again will not make it lighter.";
  return "Try again uses a gentler setting: it needs less memory and may take longer.";
}

export function ordinal(n: number): string {
  const k = Math.floor(Math.abs(n));
  const teen = k % 100 >= 11 && k % 100 <= 13;
  const suffix = teen ? "th" : (["th", "st", "nd", "rd"][k % 10] ?? "th");
  return `${k}${k % 10 > 3 ? "th" : suffix}`;
}

/** What a queued export says: its place in line. */
export function describeWaiting(position: number): string {
  return Number.isFinite(position) && position >= 1
    ? `Waiting · ${ordinal(position)} in line`
    : "Waiting";
}

/** Which of the card's two ways on a failure offers, for every reason. Try again: the same export, as it is now, can end another
 *  way. Save somewhere else (choose another folder and the export starts again there): only after a failure about the place the
 *  file was going (a drive that filled up, a folder that would not take it or can't be read, a file that is not where it was put),
 *  because no other failure is helped by a different folder. */
const OFFERS: Readonly<
  Record<ExportReasonCode, { readonly again: boolean; readonly elsewhere: boolean }>
> = {
  none: { again: false, elsewhere: false },
  source_unavailable: { again: true, elsewhere: false },
  storage_unavailable: { again: true, elsewhere: true },
  storage_full: { again: true, elsewhere: true },
  memory_limit: { again: true, elsewhere: false },
  time_limit: { again: true, elsewhere: false },
  verification_failed: { again: true, elsewhere: false },
  render_failed: { again: true, elsewhere: false },
  interrupted: { again: true, elsewhere: false },
  cancelled: { again: false, elsewhere: false },
  declined: { again: false, elsewhere: false },
  unknown: { again: true, elsewhere: false },
  helper_blocked: { again: false, elsewhere: false },
  too_many_clips: { again: false, elsewhere: false },
  picture_unreadable: { again: true, elsewhere: false },
  source_changed: { again: true, elsewhere: false },
  size_limit: { again: true, elsewhere: false },
  not_at_destination: { again: true, elsewhere: true },
  destination_unread: { again: true, elsewhere: true },
};

/** Whether the card offers Try again after this failure. */
export function canTryAgain(reason: ExportReasonCode): boolean {
  return OFFERS[reason].again;
}

/** Whether the card offers Save somewhere else after this failure. */
export function canSaveElsewhere(reason: ExportReasonCode): boolean {
  return OFFERS[reason].elsewhere;
}

/** What the card says about Save somewhere else, beside Try again. */
export const SAVE_ELSEWHERE_LINE =
  "Or save it somewhere else: choose a folder and the export starts again there.";

/** The same on a kept film (below): the film itself is saved there. */
export const SAVE_KEPT_ELSEWHERE_LINE =
  "Or save it somewhere else: choose a folder and the kept video is saved there.";

/** What the card says of a film that was made and is kept, but could not be checked or saved (exportQueue.ts `kept`): said on
 *  its card, on its row of the queue and in the Export dialog, whatever stopped the check or the save. */
export const KEPT_FILM_LINE =
  "The video is made and kept, but couldn't be checked and saved yet. If another program has the file open, close it. If a drive was disconnected, connect it. Then try again: the video is not made again.";

/** The same of a kept copy of a library file. */
export const KEPT_COPY_LINE =
  "The file is copied and kept, but couldn't be checked and saved yet. If another program has the file open, close it. If a drive was disconnected, connect it. Then try again: the file is not copied again.";

/** What a Try again or Save somewhere else says when the folder it was to save in does not take the export's file either. */
export const FOLDER_REFUSED_AGAIN_LINE =
  "Couldn't start again: that folder doesn't accept new files. Choose another one.";

/** The same of Save somewhere else on a kept film or copy: nothing starts again, it is only saved there. */
export const FOLDER_REFUSED_KEPT_LINE =
  "Couldn't save there: that folder doesn't accept new files. Choose another one.";

/** What Save somewhere else says of a kept film that could not be read to be copied. */
export const KEPT_UNREADABLE_LINE =
  "Couldn't save it there: the kept video couldn't be read. If another program has the file open, close it. If a drive was disconnected, connect it.";

const PLAIN: Record<ExportReasonCode, string> = {
  none: "The export finished.",
  source_unavailable:
    "Some clips couldn't be read. They may have been moved or renamed, or are on a drive that is disconnected.",
  storage_unavailable:
    "ArtDaddy couldn't save to that folder. It may be read-only, the file may be open in another program, or the drive may be disconnected.",
  storage_full: "A drive ran out of space. Free up some space and try again.",
  memory_limit: "Your PC ran short of memory. Close other programs and try again.",
  time_limit: "The export took longer than ArtDaddy allows, or stopped making progress.",
  verification_failed:
    "The finished video didn't pass ArtDaddy's check, so it wasn't saved. Your project was not changed.",
  render_failed: "Something went wrong while exporting. Your project was not changed.",
  interrupted: "ArtDaddy closed while exporting. The unfinished file was removed.",
  cancelled: "The export was cancelled.",
  declined: "You chose not to continue.",
  unknown: "Something went wrong while exporting. Your project was not changed.",
  helper_blocked:
    "Windows blocked ArtDaddy's video helper on this PC, not your file. Nothing can be exported while Windows blocks it, so trying again will not help. On a work or school PC, ask whoever manages it to allow ArtDaddy.",
  too_many_clips:
    "This timeline has too many clips to export in one pass on this PC, so trying again will not help. Export a shorter section, or combine some clips first.",
  picture_unreadable:
    "A picture in this video couldn't be read. It may be damaged, too large or not fully downloaded. Replace it, then try again.",
  source_changed:
    "A file in this video changed while it was being exported, so the video wasn't saved. Try again when nothing is changing it.",
  size_limit:
    "This export needs more working space than ArtDaddy allows for one video. Lower the picture size, or export a shorter section.",
  not_at_destination:
    "The finished file is not at the place you chose. It may have been moved, renamed or replaced there. Try again to export it once more.",
  destination_unread:
    "The folder or drive you chose can't be read right now, so ArtDaddy can't tell whether the video is there. Connect the drive and look in the folder before you try again.",
};

export function plainFailure(code: ExportReasonCode): string {
  return PLAIN[code];
}

/** Said of an export whose save was refused and of which the app process cannot say either whether its file is in its place: neither
 *  "saved" nor "not saved" would be true. Its error and its sentence are the same words. */
export const UNSURE_SAVED =
  "ArtDaddy couldn't tell whether the video was saved. Look in the folder you chose before you export again.";

/** Why a failed export stopped: the reason its text points at, and the sentence for the person. */
export function failureOf(error: string | undefined): { code: ExportReasonCode; plain: string } {
  const code = reasonOfError(error ?? "");
  return { code, plain: error === UNSURE_SAVED ? UNSURE_SAVED : plainFailure(code) };
}

/** The one sentence a place with no Try again button says about a failed export (the Export dialog and its queue list): the card's
 *  sentence for why it stopped, or, where the graphics chip stopped it and nothing started it again (`chipFailed`), the card's
 *  sentence for that in the form that tells the person what to do instead of pointing at a button. The failure's own text (the
 *  encoder's log, the app's diagnostics) is never part of it: a place that keeps it keeps it apart, for a report. */
export function describeFailureHere(error: string | undefined, chipFailed: boolean): string {
  return chipFailed ? describeChipFailure("again") : failureOf(error).plain;
}

/** "4 min 12 s", "45 s", "1 h 3 min": how long something took, the way a person says it. */
export function describeTook(ms: number): string {
  const seconds = Math.floor(whole(ms) / 1000);
  if (seconds < 1) return "under a second";
  if (seconds >= 99 * 3600) return "over 99 h";
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const rest = seconds % 60;
  if (hours > 0) return minutes ? `${hours} h ${minutes} min` : `${hours} h`;
  if (minutes > 0) return rest ? `${minutes} min ${rest} s` : `${minutes} min`;
  return `${rest} s`;
}

/** The line a finished export leaves on the card. No time is said of one that ended while the app was closed (`elapsedMs` null). */
export function describeResult(r: {
  state: "done" | "failed" | "cancelled";
  filename: string;
  elapsedMs: number | null;
  error?: string;
}): { title: string; detail: string } {
  if (r.state === "done")
    return {
      title: `Exported “${r.filename}”`,
      detail: r.elapsedMs === null ? "" : `Took ${describeTook(r.elapsedMs)}`,
    };
  if (r.state === "cancelled") return { title: "Export cancelled", detail: "" };
  return { title: "Export stopped", detail: failureOf(r.error).plain };
}
