// This PC's speed figure for Fast (art-daddy/backlog#609): the app's estimate of Quality on its own settings over its estimate of Fast on its own, each priced with the encoder the export would get
// and Fast at the size it draws its whole timeline at (`drawnWorkload`), which is where Fast's runs are learned (render.ts `calibrationWorkloadOf`). Only measured estimates count: a guess from
// the size of the export is no figure, so the figure appears once this PC has exported this kind of project both ways. How it is written and when it is withdrawn is exportChoiceView.ts's
// (`speedFigure`, `figureFor`). A look, never an export: no chip is tested for it and the chip's untold test results are left for the export.
import type { findChip } from "./chipTest";
import { decideExportEncoder } from "./exportChoice";
import { ownLevers, projectFacts, type Levers } from "./exportChoiceView";
import { estimateForDialog, type DialogEstimate, type ExportCalibration } from "./exportOptions";
import { drawnWorkload, QUICK_BUNDLE, type QuickBundle } from "./exportRoute";
import type { RenderWorkload } from "./renderPlan";

const measured = (estimate: DialogEstimate): estimate is DialogEstimate & { seconds: number } =>
  !estimate.guessed &&
  typeof estimate.seconds === "number" &&
  Number.isFinite(estimate.seconds) &&
  estimate.seconds > 0;

/** Quality's estimate over Fast's for this project on this PC, or null where either is not a measured time (or the project cannot be read). */
export async function fastSpeedRatio(
  workload: RenderWorkload,
  history: readonly ExportCalibration[],
  options: { lookup?: typeof findChip; bundle?: QuickBundle } = {},
): Promise<number | null> {
  const facts = projectFacts(workload, workload.durationSeconds);
  if (facts === null) return null;
  const bundle = options.bundle ?? QUICK_BUNDLE;
  const quality = ownLevers("quality", facts, bundle);
  const fast = ownLevers("fast", facts, bundle);
  // The encoder each would get, as the export asks for it (render.ts `prepareRender`): Quality the app's own rule, Fast Fast's.
  const encoder = (request: "auto" | "quick", settings: Levers) =>
    decideExportEncoder(
      { request, workload, settings, history, allowRun: false, preview: true },
      options.lookup,
    );
  const [q, f] = await Promise.all([encoder("auto", quality), encoder("quick", fast)]);
  const qualityEstimate = estimateForDialog(workload, { ...quality, mode: q.mode }, history, {
    chip: q.chip ?? null,
    faster: q.faster === true,
  });
  const fastEstimate = estimateForDialog(
    drawnWorkload(workload, fast.resolution),
    { ...fast, mode: f.mode },
    history,
    { chip: f.chip ?? null, faster: f.faster === true },
  );
  if (!measured(qualityEstimate) || !measured(fastEstimate)) return null;
  return qualityEstimate.seconds / fastEstimate.seconds;
}
