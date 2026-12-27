// Where the plan meets the PC: read the free memory, read this PC's history of the same shape, and say which
// rung the export runs at (exportPlan.ts). Used once, at the moment an export's command is captured, because
// nothing downstream may change the command afterwards.
import { resolveExportResources, type ExportResources } from "../platform/host";
import {
  executionEngineOf,
  peakSamples,
  type CalibrationEngine,
  type ExportCalibration,
  type ExportEncoder,
  type ExportEngine,
} from "./exportOptions";
import {
  planRung,
  cleanLadder,
  denseLadder,
  type Ladder,
  type Plan,
  type Rung,
} from "./exportPlan";
import type { RenderWorkload } from "./renderPlan";
import type { CostShape } from "./costShape";
import { hasMeasuredPeak, shapeStart, type ShapeGate } from "./shapeRung";

export interface RungDecision {
  readonly rung: Rung;
  readonly plan: Plan;
  /** The free memory the decision was made on, or null when the PC could not be measured. */
  readonly freeBytes: number | null;
  /** The rungs this export really has (exportPlan.ts `Ladder`): what the plan counted on, and what Try again may ask
   *  for. The same with the switch off (the export then runs the normal rung): the switch is read again when Try again
   *  is offered (`gentlestRungOf`), so what the command has must be kept. */
  readonly ladder: Ladder;
  /** The gentlest of them: the last on the ladder. */
  readonly maxRung: Rung;
}

type Resolve = (destPath: string, signal?: AbortSignal) => Promise<ExportResources | null>;

/** The streamed engine already runs every decoder on one thread and the final encoder on at most two, so it
 *  has no gentler rung; the one-pass engine has the two. */
const lastRungOf = (engine: ExportEngine): Rung => (engine === "partition-pipes-v1" ? 0 : 2);

/** Which rung an export runs at. With the switch off the export runs as it did before rungs existed: the normal
 *  rung, whatever a second try asked, because there are no rungs to ask for. With no way to measure the PC it is
 *  the rung asked for (the normal one unless this is a second try): the plan never makes an export fail, it only
 *  chooses. */
export async function decideRung(input: {
  workload: RenderWorkload;
  output: { width: number; height: number; fps: number };
  quality: string;
  /** The population its measurements are kept under (exportOptions.ts `CalibrationEngine`): the engine that runs it, or `segments-v1`, whose
   *  steps run on the one-pass engine's backend. Its peaks are read from that population; its rungs and the shape's prior follow the engine. */
  engine: CalibrationEngine;
  encoder: ExportEncoder;
  history: readonly ExportCalibration[];
  destPath: string;
  signal?: AbortSignal;
  /** The gentlest-so-far a second try starts from. */
  minRung?: number;
  /** The rungs this export's command really has (render.ts `ladderOf`): a rung that is the same command as the one
   *  before it is not counted on. Absent: the rungs with no gaps up to `maxRung`. */
  ladder?: Ladder;
  /** The gentlest rung, for a caller that has no ladder. Absent: what the engine has. */
  maxRung?: number;
  /** The remote switch (`plan_rung`): off is today's behaviour. */
  enabled: boolean;
  resolve?: Resolve;
  /** The project's cost shape, for the memory prior (shapeRung.ts). Absent: the open project's, when it is the project being exported; null: none. */
  shape?: CostShape | null;
  /** Logical processors of this PC, for the prior. Absent: this PC's. */
  cores?: number;
  /** What the prior must pass to start at a gentler rung (absent: the app's picture gate and the code's own arguments). */
  gate?: ShapeGate;
}): Promise<RungDecision> {
  const engine = executionEngineOf(input.engine);
  const engineLast = lastRungOf(engine);
  const bounded = input.ladder
    ? cleanLadder(input.ladder).filter((rung) => rung <= engineLast)
    : denseLadder(Math.min(engineLast, input.maxRung ?? 2));
  const ladder: Ladder = bounded.length ? bounded : [0];
  const maxRung = ladder[ladder.length - 1];
  const samples = peakSamples(
    input.workload,
    input.output,
    input.quality,
    input.engine,
    input.history,
    input.encoder,
  );
  if (!input.enabled)
    return {
      rung: 0,
      plan: planRung({ samples, freeBytes: null, minRung: 0, ladder }),
      freeBytes: null,
      ladder,
      maxRung,
    };
  let resources: ExportResources | null = null;
  try {
    resources = await (input.resolve ?? resolveExportResources)(input.destPath, input.signal);
  } catch {
    resources = null;
  }
  const raw = resources?.available_memory_bytes;
  const freeBytes = typeof raw === "number" && Number.isFinite(raw) && raw >= 0 ? raw : null;
  const baseline = planRung({ samples, freeBytes, minRung: input.minRung, ladder });
  // Where this PC measured nothing for this shape, the project's shape stands in: it can only start the export gentler, and only where the picture gate allows that rung (shapeRung.ts).
  // Held, not deleted, and still runs while the estimate is held off (see `api/exportFlags.ts`): with `plan_rung` and `memory_shape` on and no measured peak for this shape, the
  // prior is worked out, then dropped: the picture gate's answers are all `pending`, so `shapeStart` returns null and `plan` is `baseline`.
  const shaped = hasMeasuredPeak(samples)
    ? null
    : await shapeStart({
        baseline,
        workload: input.workload,
        engine,
        ladder,
        freeBytes,
        minRung: input.minRung,
        shape: input.shape,
        cores: input.cores,
        gate: input.gate,
      });
  const plan = shaped ?? baseline;
  return { rung: plan.rung, plan, freeBytes, ladder, maxRung };
}
