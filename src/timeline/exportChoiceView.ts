// The pure model of the Export dialog's Quality / Fast view (design D2): what each choice starts on, which sizes and rates the lists may offer, what is shown and what is sent
// (the same values: `leversShown` is the one authority), when the speed figure may stand in the line under Fast, what that line says and when "Are you sure?" is asked. No React, no store, no switch, no clock.
//
// The rules of Fast itself (the size one rung down, the rate cap, the question) are `exportRoute.ts`'s; this file only asks them the dialog's questions. The speed figure is this PC's own (the
// ratio of the app's two estimates, fastFigure.ts); this file only rounds it and withdraws it. A person's pick is an override of the choice's own value; an override the project no longer
// holds (it shrank under the dialog) is dropped, never sent, and Fast keeps its own File size (the list is locked under Fast).
import type { ExportSettings } from "../components/ExportDialog";
import {
  choiceLineWords,
  FILE_SIZE_WORDS,
  presetMenuWords,
  RESOLUTION_WORDS,
  sameAsProjectRate,
  sameAsProjectSize,
  rateEntry,
  sizeName,
} from "./exportChoiceWords";
import type { ExportQuality, ExportResolution } from "./exportOptions";
import {
  needsSlowConfirm,
  quickSettings,
  quickSizeChoices,
  QUICK_BUNDLE,
  type ProjectFacts,
  type QuickBundle,
} from "./exportRoute";
import type { ExplicitSettings, RouteKind } from "./exportTypes3c";

export { describeFigure } from "./exportChoiceWords";

/** The two choices as a person reads them. Code maps them to the export's own route kinds (`routeOf`). */
export type Choice = "quality" | "fast";

/** Whether the dialog draws the Quality | Fast toggle and the line under it (the owner's pick for art-daddy/backlog#609, variant (ii): Resolution behind the door). The one switch for it: false is the
 *  dialog without a choice (the settings view as it was before Fast was wired: Quality alone, Resolution in the main area, no line), and nothing else in the dialog changes except the D8 sentence: the
 *  line behind the door for the lighter setting still says "light compression" (decision D8), where the view before Fast used the 0.28.0 wording. The dialog draws this view only while the switch
 *  `quick_route` is on (ExportDialog.tsx). */
export const FAST_CHOICE_OFFERED: boolean = true;

/** The three values the settings carry: the Resolution list's, the Frame rate list's (`null` is the project's own rate) and the File size list's. */
export interface Levers {
  resolution: ExportResolution;
  fps: number | null;
  quality: ExportQuality;
}

/** What the person changed since the last pick of a choice: only those levers are present (`fps: null` is "Same as project" picked on purpose). */
export interface Overrides {
  resolution?: ExportResolution;
  fps?: number | null;
  quality?: ExportQuality;
}

/** The question before a heavy export: (a) is asked of Quality, (b) of Fast with settings heavier than its own. `figure` is the speed-up the sentence of (a) may state, or null where it
 *  may not (a size or a rate was changed, so the figure would be untrue for what will run); (b) never states one. */
export interface Ask {
  kind: "a" | "b";
  figure: number | null;
}

/** The quality Quality starts on (0.28.0's own start). Fast starts on the bundle's. */
export const QUALITY_START: ExportQuality = "medium";

/** The rates the Frame rate list offers below the project's own, highest first. */
export const RATE_LADDER: readonly number[] = Object.freeze([60, 50, 30, 25, 24]);

const QUALITIES: readonly ExportQuality[] = ["high", "medium", "low"];
const isQuality = (value: unknown): value is ExportQuality =>
  QUALITIES.includes(value as ExportQuality);
const isPositive = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value > 0;

/** The route kind the export tool is told for a choice. */
export const routeOf = (choice: Choice): RouteKind => (choice === "fast" ? "quick" : "standard");

/** The project's facts from what the dialog can read: a width, a height and a rate that are each a number above 0, else null (nothing can be checked, so no list is offered beyond the
 *  project's own size and rate). A length that is not a number of at least 0 reads as 0. */
export function projectFacts(
  canvas: { width?: unknown; height?: unknown; fps?: unknown } | null | undefined,
  durationSeconds?: unknown,
): ProjectFacts | null {
  if (!canvas || !isPositive(canvas.width) || !isPositive(canvas.height) || !isPositive(canvas.fps))
    return null;
  const length =
    typeof durationSeconds === "number" && Number.isFinite(durationSeconds) && durationSeconds >= 0
      ? durationSeconds
      : 0;
  return { width: canvas.width, height: canvas.height, fps: canvas.fps, durationSeconds: length };
}

/** What each choice starts on. Quality is the project as it is at Medium quality. Fast is what the export tool composes for a request that sets nothing (`quickSettings`, the one authority: the
 *  size one rung down, the rate at 30 at most, the bundle's quality), and the project's own size and rate where it has no smaller. */
export function ownLevers(
  choice: Choice,
  facts: ProjectFacts | null,
  bundle: QuickBundle = QUICK_BUNDLE,
): Levers {
  if (choice === "quality") return { resolution: "source", fps: null, quality: QUALITY_START };
  if (facts === null) return { resolution: "source", fps: null, quality: bundle.quality };
  const fast = quickSettings({
    canvas: facts,
    requested: {},
    explicit: { size: false, fps: false, quality: false },
    bundle,
  });
  return {
    resolution: fast.resolution,
    fps: fast.fps ?? null,
    quality: fast.quality ?? bundle.quality,
  };
}

/** The Resolution list: the project's own size, then every size preset below it, largest first (`quickSizeChoices`). Never a size at or above the project's. */
export function sizeOptions(facts: ProjectFacts | null): ExportResolution[] {
  return facts === null ? ["source"] : quickSizeChoices(facts);
}

/** Fast's own rate where a dialog that offers Fast adds it to the Frame rate list (72 gives 18, 32 gives 16): the one derivation of the list's extra entry, for what is drawn and for what is kept. */
function fastRateExtra(
  facts: ProjectFacts | null,
  fastOffered: boolean,
  bundle: QuickBundle,
): number | null {
  return fastOffered ? ownLevers("fast", facts, bundle).fps : null;
}

/** The Frame rate list as the dialog draws it: the project's own rate and the lower rates of the ladder, and Fast's own rate too where the ladder has not got it (72 gives 18, 32 gives 16),
 *  so that what Fast shows is always an entry of the list. Only a dialog that offers Fast passes `fastOffered`. */
export function rateEntriesFor(
  facts: ProjectFacts | null,
  fastOffered: boolean,
  bundle: QuickBundle = QUICK_BUNDLE,
): { value: number | null; label: string }[] {
  return rateEntries(facts, fastRateExtra(facts, fastOffered, bundle));
}

/** The Frame rate list: `null` (the project's own rate), then every rate of the ladder strictly below the project's, then `extra` where the ladder has not got it, highest first. Never a rate at or
 *  above the project's. `extra` is Fast's own rate (72 gives 18, 32 gives 16) and is passed only by a view that offers Fast; a view without it passes nothing. */
export function rateOptions(
  facts: ProjectFacts | null,
  extra: number | null = null,
): (number | null)[] {
  if (facts === null) return [null];
  const rates = RATE_LADDER.filter((rate) => rate < facts.fps);
  if (extra !== null && extra < facts.fps && extra >= 1 && !rates.includes(extra))
    rates.push(extra);
  return [null, ...rates.sort((a, b) => b - a)];
}

/** What the Resolution list says of each entry: the project's own size is written as the picture the export makes of it (even sides, as the render composites), the others by their preset. */
export function sizeEntries(
  facts: ProjectFacts | null,
): { value: ExportResolution; label: string }[] {
  const own =
    facts === null
      ? null
      : quickSettings({
          canvas: facts,
          requested: { resolution: "source" },
          explicit: { size: true, fps: true, quality: true },
        }).delivered;
  return sizeOptions(facts).map((value) => ({
    value,
    label:
      value === "source"
        ? own
          ? sameAsProjectSize(own.width, own.height)
          : ""
        : RESOLUTION_WORDS[value],
  }));
}

/** What the Frame rate list says of each entry (`extra` as in `rateOptions`). */
export function rateEntries(
  facts: ProjectFacts | null,
  extra: number | null = null,
): { value: number | null; label: string }[] {
  return rateOptions(facts, extra).map((value) => ({
    value,
    label: value === null ? (facts ? sameAsProjectRate(facts.fps) : "") : rateEntry(value),
  }));
}

/** The File size list: names only, largest file first (the same three settings as 0.28.0's High, Medium and Low). */
export function qualityEntries(): { value: ExportQuality; label: string }[] {
  return QUALITIES.map((value) => ({ value, label: FILE_SIZE_WORDS[value] }));
}

/** Drops every override the project does not hold: a size that is not in the Resolution list, a rate that is not `null` or an entry of the Frame rate list as the dialog draws it (the ladder below the
 *  project's rate, and Fast's own rate where `fastOffered`: `rateEntriesFor` has the same list), a quality that is not one of the three. A value the select cannot show is never sent. With no
 *  readable project numbers cannot be checked, so a size other than the project's and any rate other than `null` go; `null` and a quality stay. Returns the SAME object where nothing was dropped (so a state that
 *  writes it back cannot loop). */
export function clampOverrides(
  o: Overrides,
  facts: ProjectFacts | null,
  bundle: QuickBundle = QUICK_BUNDLE,
  fastOffered = true,
): Overrides {
  const kept: Overrides = {};
  let dropped = false;
  if (o.resolution !== undefined) {
    if (sizeOptions(facts).includes(o.resolution)) kept.resolution = o.resolution;
    else dropped = true;
  }
  if (o.fps !== undefined) {
    if (rateOptions(facts, fastRateExtra(facts, fastOffered, bundle)).includes(o.fps))
      kept.fps = o.fps;
    else dropped = true;
  }
  if (o.quality !== undefined) {
    if (isQuality(o.quality)) kept.quality = o.quality;
    else dropped = true;
  }
  return dropped ? kept : o;
}

/** What a choice lets the person change: Fast keeps its own File size (the list is locked under Fast, the owner's pick for art-daddy/backlog#609), so a File size pick is dropped under Fast and never
 *  sent; Quality keeps every pick. Returns the SAME object where nothing was dropped. */
export function lockedFor(choice: Choice, o: Overrides): Overrides {
  if (choice !== "fast" || o.quality === undefined) return o;
  const kept: Overrides = { ...o };
  delete kept.quality;
  return kept;
}

/** The three values the rows show, and so the ones that are sent: the choice's own, except where the person changed one (and the project still holds it, and the choice lets it change). */
export function leversShown(
  choice: Choice,
  overrides: Overrides,
  facts: ProjectFacts | null,
  bundle: QuickBundle = QUICK_BUNDLE,
  fastOffered = true,
): Levers {
  const own = ownLevers(choice, facts, bundle);
  const kept = lockedFor(choice, clampOverrides(overrides, facts, bundle, fastOffered));
  return {
    resolution: kept.resolution ?? own.resolution,
    fps: kept.fps !== undefined ? kept.fps : own.fps,
    quality: kept.quality ?? own.quality,
  };
}

/** Which of the size, the rate and the quality the person set: exactly the levers present in the overrides (a "same as the project" that was picked is a setting too). */
export function explicitOf(o: Overrides): Required<ExplicitSettings> {
  return {
    size: o.resolution !== undefined,
    fps: o.fps !== undefined,
    quality: o.quality !== undefined,
  };
}

/** The speed figure a ratio of estimates may be written as (the owner's rule, art-daddy/backlog#609): whole numbers rounded down from 2x up (3.7 gives 3), 1.5 between 1.5 and 2 (rounding
 *  down would say 1x), and none under 1.5 or for a ratio that is not a finite number. */
export function speedFigure(ratio: number | null | undefined): number | null {
  if (typeof ratio !== "number" || !Number.isFinite(ratio)) return null;
  if (ratio >= 2) return Math.floor(ratio);
  return ratio >= 1.5 ? 1.5 : null;
}

/** The figure the line under Fast may state, or null for none. It is this PC's own (`ratio`: the app's estimate of Quality on its own settings over its estimate of Fast on its own, fastFigure.ts),
 *  written by `speedFigure`, and it is claimed only while the Resolution and Frame rate lists show the SELECTED choice's own values: change either and it no longer describes what will run (the File
 *  size list alone does not count). */
export function figureFor(
  choice: Choice,
  shown: Levers,
  facts: ProjectFacts | null,
  bundle: QuickBundle = QUICK_BUNDLE,
  ratio: number | null = null,
): number | null {
  if (facts === null) return null;
  const figure = speedFigure(ratio);
  if (figure === null) return null;
  const own = ownLevers(choice, facts, bundle);
  return shown.resolution === own.resolution && shown.fps === own.fps ? figure : null;
}

/** Whether pressing Export asks "Are you sure?" first, and which of the two questions: Q3's `needsSlowConfirm` over the values that WOULD be sent. Nothing for an ordinary project, for Fast on
 *  its own settings, or while the lab's table has no row for the project. */
export function askFor(
  choice: Choice,
  shown: Levers,
  overrides: Overrides,
  facts: ProjectFacts | null,
  bundle: QuickBundle = QUICK_BUNDLE,
  ratio: number | null = null,
): Ask | null {
  if (facts === null) return null;
  const heavy = needsSlowConfirm(
    {
      route: routeOf(choice),
      resolution: shown.resolution,
      fps: shown.fps,
      explicit: explicitOf(overrides),
    },
    facts,
    bundle,
  );
  if (!heavy) return null;
  return choice === "quality"
    ? { kind: "a", figure: figureFor(choice, shown, facts, bundle, ratio) }
    : { kind: "b", figure: null };
}

/** What `onStart` is handed. The shown values are the sent values. Quality sends no route, so its object is the 0.28.0 one key for key (`qualityMode` is what is sent as `mode` where no Mode row is
 *  drawn: the view sends null, so the app decides however early Export is pressed, art-daddy/backlog#750). Fast sends the route with the explicit flags and leaves `mode` to the app. `overrides` are the clamped ones. */
export function payloadFor(
  choice: Choice,
  shown: Levers,
  overrides: Overrides,
  qualityMode: "quality" | null,
): ExportSettings {
  const base = { resolution: shown.resolution, quality: shown.quality, fps: shown.fps };
  if (choice === "quality") return { ...base, mode: qualityMode };
  return { ...base, mode: null, route: { route: "quick", explicit: explicitOf(overrides) } };
}

/** The picture the export delivers for the shown size and rate (the rate is the project's own where none is shown), or null where the project cannot be read. */
function deliveredOf(
  shown: Pick<Levers, "resolution" | "fps">,
  facts: ProjectFacts | null,
  bundle: QuickBundle,
): { width: number; height: number } | null {
  if (facts === null) return null;
  return quickSettings({
    canvas: facts,
    requested: { resolution: shown.resolution, fps: shown.fps ?? undefined },
    explicit: { size: true, fps: true, quality: true },
    bundle,
  }).delivered;
}

/** The one white line under the choice (the owner's pick for art-daddy/backlog#609), from the values the dialog will send (`shown`), never from the choice alone: the picture the export delivers, its
 *  frame rate ("up to" Fast's cap where Fast shows its own rate) and, for Fast only, the figure (`figure`, already withdrawn by `figureFor` where it would be untrue). Says nothing of the encoder (the
 *  chip or the light compression is decided when the export starts). Empty where the project cannot be read. */
export function choiceLineFor(
  choice: Choice,
  shown: Levers,
  facts: ProjectFacts | null,
  figure: number | null = null,
  bundle: QuickBundle = QUICK_BUNDLE,
): string {
  const delivered = deliveredOf(shown, facts, bundle);
  if (facts === null || delivered === null) return "";
  const upTo = choice === "fast" && shown.fps === ownLevers("fast", facts, bundle).fps;
  return choiceLineWords({
    width: delivered.width,
    height: delivered.height,
    projectSize: shown.resolution === "source",
    fps: upTo ? bundle.maxFps : (shown.fps ?? facts.fps),
    upTo,
    projectRate: shown.fps === null,
    figure: choice === "fast" ? figure : null,
  });
}

/** The size a choice delivers on its own settings, as the menus name it ("4K", "1080p"), or null where the project cannot be read. */
export function presetSizeName(
  choice: Choice,
  facts: ProjectFacts | null,
  bundle: QuickBundle = QUICK_BUNDLE,
): string | null {
  const delivered = deliveredSize(choice, facts, bundle);
  return delivered ? sizeName(delivered.width, delivered.height) : null;
}

/** The picture a choice delivers on its own settings (the started export's `size`), or null where the project cannot be read. */
export function deliveredSize(
  choice: Choice,
  facts: ProjectFacts | null,
  bundle: QuickBundle = QUICK_BUNDLE,
): { width: number; height: number } | null {
  return deliveredOf(ownLevers(choice, facts, bundle), facts, bundle);
}

/** The words of the one-click presets (the top bar's Export menu and the File menu's item, art-daddy/backlog#609): each choice's size on its own settings, and Fast's figure from this PC's
 *  `ratio` (`speedFigure`; both presets run on their own settings, so nothing withdraws it). */
export function presetMenuFor(
  facts: ProjectFacts | null,
  ratio: number | null,
  bundle: QuickBundle = QUICK_BUNDLE,
): { quality: string; fast: string; fileFast: string } {
  return presetMenuWords(
    presetSizeName("quality", facts, bundle),
    presetSizeName("fast", facts, bundle),
    speedFigure(ratio),
  );
}

/** What a one-click preset sends: the choice's own values with nothing set by the person, and the encoder left to the app (`mode` null), as for every export started outside the window. */
export function presetPayload(
  choice: Choice,
  facts: ProjectFacts | null,
  bundle: QuickBundle = QUICK_BUNDLE,
): ExportSettings {
  return payloadFor(choice, ownLevers(choice, facts, bundle), {}, null);
}

/** Everything the view reads of one choice and its overrides on one set of facts: what is kept, shown, claimed, said and asked, computed in one place so that a draw and a click cannot differ. */
export interface Resolved {
  kept: Overrides;
  shown: Levers;
  figure: number | null;
  line: string;
  ask: Ask | null;
}

/** `ratio` is this PC's Quality-over-Fast estimate for the project (fastFigure.ts), or null while there is none. */
export function resolveChoice(
  choice: Choice,
  overrides: Overrides,
  facts: ProjectFacts | null,
  bundle: QuickBundle = QUICK_BUNDLE,
  fastOffered = true,
  ratio: number | null = null,
): Resolved {
  const kept = lockedFor(choice, clampOverrides(overrides, facts, bundle, fastOffered));
  const shown = leversShown(choice, kept, facts, bundle, fastOffered);
  const figure = figureFor(choice, shown, facts, bundle, ratio);
  return {
    kept,
    shown,
    figure,
    line: choiceLineFor(choice, shown, facts, figure, bundle),
    ask: askFor(choice, shown, kept, facts, bundle, ratio),
  };
}
