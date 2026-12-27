// Where the Quality | Fast choice starts (the owner's rule for art-daddy/backlog#609, his picks of 23 Dec 2026): the one rule the Export window opens on and a plain `export` call starts, so the
// window and the assistant cannot differ. It reads the app's own two estimates for the project on this PC (`choiceEstimates`, exportEstimates.ts: a rough first guess until this PC has exported,
// then from its own exports) and the project's size:
//
//   Quality's estimate        project bigger than 1080p          1080p or smaller
//   none                      Fast, no times                     Quality, no times
//   a minute or less          Quality, no times                  Quality, no times
//   over a minute, under 5    Fast, both times and sizes         Quality, both times
//   5 minutes or more         Fast, both times; a plain call     nothing picked: both times, the person picks;
//                             asks ('choose')                    a plain call asks ('choose')
//
// A project of 1080p or smaller never starts on Fast: it is made smaller only by a click. Pure: no React, no store, no clock (the caller passes the time).
import { deliveredSize, type Choice } from "./exportChoiceView";
import { choiceTimesWords, sizeName, type TimesBasis } from "./exportChoiceWords";
import type { ChoiceEstimates } from "./exportEstimates";
import { describeExportTime, type DialogEstimate } from "./exportOptions";
import { QUICK_BUNDLE, type ProjectFacts, type QuickBundle } from "./exportRoute";

/** Quality's estimate at or under this many seconds: Quality, and no times are shown. */
export const QUICK_ENOUGH_S = 60;
/** Quality's estimate at or over this many seconds: the person picks (a plain call starts nothing and replies 'choose'). */
export const ASK_FROM_S = 5 * 60;
/** A project whose shorter side is over this many pixels is bigger than 1080p (1440p, 4K, 8K): Fast still makes it at least 1080p. A 1080 x 1920 or 2560 x 1080 project is not. */
export const BIG_SHORT_SIDE = 1080;
/** How long a 'choose' reply holds for its project: a plain call within this time is not asked again. */
export const ASKED_FOR_MS = 30 * 60 * 1000;

/** What the window opens on and what a plain call does. */
export interface ExportStart {
  /** The choice it starts on; null: nothing is picked, the person picks (the window's Export waits for a click). */
  readonly start: Choice | null;
  /** Both choices' times are shown, each with its size. */
  readonly showTimes: boolean;
  /** A plain call starts nothing and replies 'choose' (`chooseReply`). */
  readonly ask: boolean;
}

/** Whether a picture is bigger than 1080p: its shorter side is over {@link BIG_SHORT_SIDE}. */
export function isBigPicture(width: number, height: number): boolean {
  return (
    Number.isFinite(width) &&
    Number.isFinite(height) &&
    width > 0 &&
    height > 0 &&
    Math.min(width, height) > BIG_SHORT_SIDE
  );
}

const secondsOf = (value: number | null | undefined): number | null =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;

/** The rule. `quality` and `fast` are the estimates' seconds (null or absent: none). Both times are shown only where both are known, and the person is asked only then: without Fast's time
 *  there is nothing to weigh, so the size alone decides. */
export function exportStart(input: {
  readonly width: number;
  readonly height: number;
  readonly quality: number | null | undefined;
  readonly fast: number | null | undefined;
}): ExportStart {
  const big = isBigPicture(input.width, input.height);
  const bySize: Choice = big ? "fast" : "quality";
  const quality = secondsOf(input.quality);
  if (quality === null) return { start: bySize, showTimes: false, ask: false };
  if (quality <= QUICK_ENOUGH_S) return { start: "quality", showTimes: false, ask: false };
  if (secondsOf(input.fast) === null) return { start: bySize, showTimes: false, ask: false };
  if (quality < ASK_FROM_S) return { start: bySize, showTimes: true, ask: false };
  return { start: big ? "fast" : null, showTimes: true, ask: true };
}

/** The rule for a project and its two estimates as the window and the tool have them (no estimates: the size alone; a project that cannot be read: Quality). */
export function startFor(
  facts: ProjectFacts | null,
  estimates: ChoiceEstimates | null | undefined,
): ExportStart {
  return exportStart({
    width: facts?.width ?? 0,
    height: facts?.height ?? 0,
    quality: estimates?.quality.seconds,
    fast: estimates?.fast.seconds,
  });
}

/** Where an estimate's time comes from: the estimate's own `basis` where it says one, else a guess or this PC's exports of this kind. One or two exports of exactly its kind are said as
 *  earlier exports on this PC (the reply still marks the time a rough guess, as the card does). */
function basisOf(estimate: DialogEstimate): TimesBasis {
  const basis = (estimate as { readonly basis?: unknown }).basis;
  if (basis === "guess" || basis === "pc-scaled" || basis === "same-kind") return basis;
  if (basis === "few-of-kind") return "same-kind";
  return estimate.guessed ? "guess" : "same-kind";
}

const WEAKNESS: Readonly<Record<TimesBasis, number>> = { guess: 2, "pc-scaled": 1, "same-kind": 0 };

/** Where the two times come from, said once for both: the weaker of the two (a guess before one worked out from other exports, before one from exports of this kind). */
export function timesBasis(estimates: ChoiceEstimates): TimesBasis {
  const quality = basisOf(estimates.quality);
  const fast = basisOf(estimates.fast);
  return WEAKNESS[quality] >= WEAKNESS[fast] ? quality : fast;
}

/** The two choices as the line of both times and a 'choose' reply give them: each one's time and the picture it delivers on its own settings. Null where the project cannot be read or a time
 *  is missing. */
function bothChoices(
  facts: ProjectFacts | null,
  estimates: ChoiceEstimates | null | undefined,
  bundle: QuickBundle,
): Record<Choice, { width: number; height: number; estimate: DialogEstimate }> | null {
  if (!estimates) return null;
  const quality = deliveredSize("quality", facts, bundle);
  const fast = deliveredSize("fast", facts, bundle);
  if (quality === null || fast === null) return null;
  if (secondsOf(estimates.quality.seconds) === null || secondsOf(estimates.fast.seconds) === null)
    return null;
  return {
    quality: { ...quality, estimate: estimates.quality },
    fast: { ...fast, estimate: estimates.fast },
  };
}

/** The window's line of both times ("Quality about 12 min, Fast about 6 min in 720p." and where the times come from; "Pick one to export." where `pick`), or "" where it cannot be said. */
export function choiceTimesLine(
  facts: ProjectFacts | null,
  estimates: ChoiceEstimates | null | undefined,
  pick: boolean,
  bundle: QuickBundle = QUICK_BUNDLE,
): string {
  const both = bothChoices(facts, estimates, bundle);
  if (both === null || !estimates || facts === null) return "";
  const said = (choice: Choice) => ({
    time: describeExportTime(both[choice].estimate.seconds),
    size: sizeName(both[choice].width, both[choice].height),
  });
  return choiceTimesWords({
    quality: said("quality"),
    fast: said("fast"),
    qualitySize: isBigPicture(facts.width, facts.height),
    basis: timesBasis(estimates),
    pick,
  });
}

/** What a plain call may name: where the file goes. */
const WHERE_KEYS: ReadonlySet<string> = new Set(["output_path", "output_dir"]);

/** A call to `export` that names no setting: nothing but where it goes (`output_path`, `output_dir`), so no `mode`, no `advanced`, the whole timeline (no `media_refs`, no `clip_ids`), and no
 *  name the tool does not have (an older name is refused at the door, never asked about). */
export function isPlainCall(call: Readonly<Record<string, unknown>>): boolean {
  return Object.entries(call).every(
    ([key, value]) => value === undefined || value === null || WHERE_KEYS.has(key),
  );
}

/** What a plain call does: asks once ('choose'), then starts what the window opens on (Quality where the window picks nothing). */
export type PlainCallDecision =
  { readonly kind: "choose" } | { readonly kind: "start"; readonly choice: Choice };

export function plainCallDecision(rule: ExportStart, askedRecently: boolean): PlainCallDecision {
  if (rule.ask && !askedRecently) return { kind: "choose" };
  return { kind: "start", choice: rule.start ?? "quality" };
}

/** The projects a 'choose' reply asked about, and when. A plain call for one of them within {@link ASKED_FOR_MS} is not asked again; any call for the project that is not plain ends the mark
 *  (it says what the person wants), and so does a plain call that starts. */
export class AskedOnce {
  private readonly at = new Map<string, number>();

  recent(project: string, now: number): boolean {
    const asked = this.at.get(project);
    return asked !== undefined && now - asked >= 0 && now - asked < ASKED_FOR_MS;
  }

  mark(project: string, now: number): void {
    this.at.set(project, now);
  }

  clear(project: string): void {
    this.at.delete(project);
  }
}

/** What a 'choose' reply tells the assistant. Model-facing: lib/forTheModel.ts carries it. */
export const CHOOSE_NOTE =
  "Nothing was exported: a Quality export of this project would take 5 minutes or more on this PC, so the user picks. Ask them once which they want, giving both sizes and times (say so when a time is a rough guess), then call export again with the mode they pick.";

/** One choice of a 'choose' reply: its `mode`, the size it makes (the started reply's form, '1920x1080') and its time in the window's words. */
export interface ChooseOption {
  readonly mode: Choice;
  readonly size: string;
  readonly time: string;
  /** The time is a rough guess: nothing like it has been exported on this PC yet. */
  readonly guessed: boolean;
}

export interface ChooseReply {
  readonly ok: true;
  readonly status: "choose";
  readonly choices: readonly ChooseOption[];
  readonly note: string;
}

/** The reply to a plain call that asks: nothing was started (no `job_id`), `ok` because it is a question and not a failure, Quality listed first. The one place a guessed time is handed to an
 *  assistant (elsewhere `expectationForAssistant` withholds it): marked `guessed`, to be said as a guess. Null where the project cannot be read or a time is missing (then the call starts). */
export function chooseReply(
  facts: ProjectFacts | null,
  estimates: ChoiceEstimates | null | undefined,
  bundle: QuickBundle = QUICK_BUNDLE,
): ChooseReply | null {
  const both = bothChoices(facts, estimates, bundle);
  if (both === null) return null;
  const option = (mode: Choice): ChooseOption => ({
    mode,
    size: `${both[mode].width}x${both[mode].height}`,
    time: describeExportTime(both[mode].estimate.seconds),
    guessed: both[mode].estimate.guessed,
  });
  return {
    ok: true,
    status: "choose",
    choices: [option("quality"), option("fast")],
    note: CHOOSE_NOTE,
  };
}
