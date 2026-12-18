// What a promise pass of the native exporter QA (exporterNative.ts) reads of this PC's export history, and under which identity. The queue's
// door can build the export it is handed again before it runs it (render.ts `planned`: the streamed final's four x264 threads kept only where
// the old count's peak says they fit, art-daddy/backlog#596; the frugal build; a gentler rung), and the run is filed under the history identity
// of the plan the door ADMITTED (render.ts `prepareRenderSubmission`'s `telemetry.calibration`, which exportQueue.ts remembers and estimates
// from). So the pass reads its history, its estimate and its record under that identity, and its encoder and thread count from the command the
// app process was handed: read from the plan the page compiled, a run the door built again was filed under one identity and looked up under
// another, and the repeat pass looked for the wrong history (review of art-daddy/artdaddy#190, round 6). Importable from the browser page.
import { ENCODER_IDS, type ExportEncoder } from "../../src/timeline/exportEncoder";
import {
  CALIBRATION_ENGINES,
  estimateExportFromHistory,
  type CalibrationEngine,
  type ExportCalibration,
} from "../../src/timeline/exportOptions";

/** A promise line's shape, as the pass matches its history: the picture, the length and the layers (exporterPromiseCases.json). */
export interface PromiseLine {
  readonly width: number;
  readonly height: number;
  readonly durationSeconds: number;
  readonly videoLayers: number;
}

/** The history identity a run is filed under, as the queue files it (render.ts `prepareRenderSubmission`'s `telemetry.calibration`). */
export type HistoryIdentity = Pick<
  ExportCalibration,
  "workload" | "output" | "quality" | "engine"
> & {
  readonly encoder: ExportEncoder;
};

/** What the product had for a run before it started: this line's measurements under the run's identity, and its estimator's measured time. */
export interface HistoryStart {
  readonly historySamples: number;
  readonly estimateSeconds: number | null;
}

/** The job the app process was handed for an export, as it keeps it (src-tauri/src/jobs.rs `JobSpec`, the delivery's `render_job`): `args` is
 *  the first command and `steps` the rest, in the order they run (src/tools/jobSupervisor.ts `supervisedRunner`), so the last is the final
 *  encode; its meta carries the identity its run is filed under (`telemetry.calibration`). Read as untyped data from the app process. */
export interface HandedJob {
  readonly args?: unknown;
  readonly steps?: unknown;
  readonly meta?: unknown;
}

/** What ran: the identity its run is filed under, and the final encode's codec and thread count. */
export interface AdmittedRun {
  readonly identity: HistoryIdentity;
  readonly encoder: string | null;
  readonly encoderThreads: string | null;
}

const isCommand = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((part) => typeof part === "string");

/** The final encode's codec and its own thread flag in one command. The thread flag follows the codec; the decoders' flags come before the
 *  inputs, so they are not read as the encoder's. */
export function finalEncode(command: readonly string[]): {
  encoder: string | null;
  encoderThreads: string | null;
} {
  const codec = command.lastIndexOf("-c:v");
  if (codec < 0) return { encoder: null, encoderThreads: null };
  const threads = command.indexOf("-threads:v", codec);
  return {
    encoder: command[codec + 1] ?? null,
    encoderThreads: threads < 0 ? null : (command[threads + 1] ?? null),
  };
}

/** What ran, read from the job the app process was handed. Null where the job carries no command or no identity: the pass reports that it
 *  could not read what ran, never the compiled plan's in its place. */
export function admittedRun(job: HandedJob | null | undefined): AdmittedRun | null {
  if (!job || !isCommand(job.args)) return null;
  const steps = job.steps ?? [];
  if (!Array.isArray(steps) || !steps.every(isCommand)) return null;
  const identity = (
    job.meta as { telemetry?: { calibration?: Partial<HistoryIdentity> } } | null | undefined
  )?.telemetry?.calibration;
  if (
    !identity?.workload ||
    !identity.output ||
    typeof identity.quality !== "string" ||
    !CALIBRATION_ENGINES.includes(identity.engine as CalibrationEngine) ||
    !ENCODER_IDS.includes(identity.encoder as ExportEncoder)
  )
    return null;
  return { identity: identity as HistoryIdentity, ...finalEncode([job.args, ...steps].at(-1)!) };
}

/** This line's measurements filed under `encoder`, matched as the product matches an encoder (exportOptions.ts: a measurement that names
 *  none is x264-crf's). */
export function comparableUnder(
  history: readonly ExportCalibration[],
  line: PromiseLine,
  encoder: ExportEncoder,
): ExportCalibration[] {
  return history.filter(
    (sample) =>
      sample.workload.width === line.width &&
      sample.workload.height === line.height &&
      sample.workload.durationSeconds === line.durationSeconds &&
      sample.workload.peakMediaLayers === line.videoLayers &&
      (sample.encoder ?? "x264-crf") === encoder,
  );
}

/** What the product had, in `history`, for a run filed under `identity`: its estimator asked as the queue asks it at its door (exportQueue.ts
 *  `estimateRead`: the admitted identity's picture, output, quality, population and encoder). */
export function historyUnder(
  history: readonly ExportCalibration[],
  line: PromiseLine,
  identity: HistoryIdentity,
): HistoryStart {
  return {
    historySamples: comparableUnder(history, line, identity.encoder).length,
    estimateSeconds: estimateExportFromHistory(
      identity.workload,
      identity.output,
      identity.quality,
      identity.engine,
      history,
      identity.encoder,
    ).seconds,
  };
}

/** The same, under every identity the queue's door could file a run of this shape under: every encoder (exportEncoder.ts `ENCODER_IDS`) in
 *  every population (exportOptions.ts `CALIBRATION_ENGINES`). Which one it admits is known only once the run is handed over, so a pass that
 *  must start cold has to be cold under each of them. */
export function startsUnderEveryIdentity(
  history: readonly ExportCalibration[],
  line: PromiseLine,
  shape: Pick<HistoryIdentity, "workload" | "output" | "quality">,
): Array<HistoryStart & { readonly engine: CalibrationEngine; readonly encoder: ExportEncoder }> {
  return CALIBRATION_ENGINES.flatMap((engine) =>
    ENCODER_IDS.map((encoder) => ({
      engine,
      encoder,
      ...historyUnder(history, line, { ...shape, engine, encoder }),
    })),
  );
}
