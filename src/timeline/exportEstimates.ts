// The app's two estimates for one project on this PC (art-daddy/backlog#609): Quality on its own settings and Fast on its own, each priced with the encoder the export would get and Fast at the size it
// draws its whole timeline at (`drawnWorkload`), which is where Fast's runs are learned (render.ts `calibrationWorkloadOf`). The Export window's speed figure (fastFigure.ts) and the rule of where the
// choice starts (exportStart.ts, through the window and a plain `export` call) read the same pair, so they cannot disagree. A look, never an export: no chip is tested for it and the chip's untold
// test results are left for the export. The pair is the shown estimate (`estimateForDialog`), the time corrected by this PC's exports that the export's card then expects, so the choice and the times
// said before an export are the card's (estimateReaders.conformance.test.ts; the new estimate, `estimate_v2`, is held off in this build). It can differ from the card's where only the built plan
// knows the encoder or the engine (a chip not yet tested on this PC, more than 32 sources).
import type { findChip } from "./chipTest";
import { decideExportEncoder } from "./exportChoice";
import { ownLevers, projectFacts, type Levers } from "./exportChoiceView";
import {
  estimateForDialog,
  logicalProcessors,
  type DialogEstimate,
  type ExportCalibration,
} from "./exportOptions";
import { drawnWorkload, QUICK_BUNDLE, type QuickBundle } from "./exportRoute";
import type { RenderWorkload } from "./renderPlan";

/** Quality's estimate and Fast's, each on its own settings. */
export interface ChoiceEstimates {
  readonly quality: DialogEstimate;
  readonly fast: DialogEstimate;
}

/** The two estimates for this project on this PC, or null where the project cannot be read. A time may be a guess (`guessed`) or missing (`seconds` null): the caller decides what it may say. */
export async function choiceEstimates(
  workload: RenderWorkload,
  history: readonly ExportCalibration[],
  options: { lookup?: typeof findChip; bundle?: QuickBundle } = {},
): Promise<ChoiceEstimates | null> {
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
  // The PC's logical processors decide whether its own long export is drawn in segments, whose exports are learned apart.
  const processors = logicalProcessors();
  return {
    quality: estimateForDialog(workload, { ...quality, mode: q.mode }, history, {
      chip: q.chip ?? null,
      faster: q.faster === true,
      processors,
    }),
    fast: estimateForDialog(
      drawnWorkload(workload, fast.resolution),
      { ...fast, mode: f.mode },
      history,
      {
        chip: f.chip ?? null,
        faster: f.faster === true,
        processors,
      },
    ),
  };
}
