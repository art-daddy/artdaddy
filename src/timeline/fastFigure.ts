// This PC's speed figure for Fast (art-daddy/backlog#609): the app's estimate of Quality on its own settings over its estimate of Fast on its own (`choiceEstimates`, exportEstimates.ts: each priced
// with the encoder the export would get and Fast at the size it draws its whole timeline at, where Fast's runs are learned). Only measured times count: both come from this PC's exports of exactly that
// kind (one or more), so a guess from the size of the export or from other exports is no figure, and it appears once this PC has exported this kind of project both ways. How it is written and when it
// is withdrawn is exportChoiceView.ts's (`speedFigure`, `figureFor`). A look, never an export: no chip is tested for it and the chip's untold test results are left for the export.
import type { findChip } from "./chipTest";
import { choiceEstimates } from "./exportEstimates";
import type { DialogEstimate, ExportCalibration } from "./exportOptions";
import type { QuickBundle } from "./exportRoute";
import type { RenderWorkload } from "./renderPlan";

const measured = (estimate: DialogEstimate): estimate is DialogEstimate & { seconds: number } =>
  (estimate.basis === "same-kind" || estimate.basis === "few-of-kind") &&
  typeof estimate.seconds === "number" &&
  Number.isFinite(estimate.seconds) &&
  estimate.seconds > 0;

/** Quality's estimate over Fast's for this project on this PC, or null where either is not a measured time (or the project cannot be read). */
export async function fastSpeedRatio(
  workload: RenderWorkload,
  history: readonly ExportCalibration[],
  options: { lookup?: typeof findChip; bundle?: QuickBundle } = {},
): Promise<number | null> {
  const both = await choiceEstimates(workload, history, options);
  if (both === null || !measured(both.quality) || !measured(both.fast)) return null;
  return both.quality.seconds / both.fast.seconds;
}
