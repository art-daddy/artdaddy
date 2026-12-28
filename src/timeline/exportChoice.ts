// The encoder an export gets, decided in one place from facts (exporter document 19.7, I-S4-3). The Export dialog asks
// it to know whether to show the Mode row and what the row starts on; every export asks it again at the moment it
// starts, so an export from the menu, from the app's chat and from MCP are given the encoder by the same rule. The
// rule itself is the pure `chooseEncoder`; this adds the facts it needs (the chip that has proven itself, this PC's
// estimates for each way) and never lets a failing lookup fail an export.
import type { GraphicsAdapter } from "../platform/host";
import { exportFlag } from "../api/exportFlags";
import {
  findChip,
  takeChipTestEvents,
  type ChipLookup,
  type ChipTestEvent,
  type ChipVerdict,
} from "./chipTest";
import {
  CHIP_MAKERS,
  chooseEncoder,
  sizeClassOf,
  type ChipMaker,
  type EncoderChoice,
  type EncoderKind,
  type ModeReason,
  type ModeRequest,
} from "./exportEncoder";
import {
  decisionForDialog,
  deliveredPicture,
  estimateForDialog,
  extraThreadsSwitchedOn,
  logicalProcessors,
  promiseLineOf,
  promiseMultipleOf,
  type DialogEstimate,
  type ExportCalibration,
  type ExportMode,
  type ExportQuality,
  type ExportResolution,
} from "./exportOptions";
import type { RenderWorkload } from "./renderPlan";

/** The longest an export waits for a chip's test that has not finished (the first ever, on this PC). After it the export
 *  goes on the processor and the test finishes for the next one. */
export const CHIP_WAIT_MS = 20_000;

export interface ChoiceInput {
  /** What the person picked in the Export dialog; "auto" for every other way an export starts. */
  readonly request: ModeRequest;
  readonly workload: RenderWorkload;
  readonly settings: {
    readonly resolution?: ExportResolution;
    readonly quality?: ExportQuality;
    readonly fps?: number | null;
  };
  readonly history: readonly ExportCalibration[];
  /** Whether a chip that has not been tested yet may be tested now. Default true. */
  readonly allowRun?: boolean;
  /** Ends the wait for a test (the export was stopped); the test itself goes on. */
  readonly signal?: AbortSignal;
  /** Told true as the export starts to wait for a chip's test that runs now (the Export dialog's look may have started it), and false once it has
   *  stopped waiting: the test answered, the wait ran out or the export was stopped. Never told for a remembered answer, and nothing after false. */
  readonly onWait?: (waiting: boolean) => void;
  /** How long to wait for a test. Default {@link CHIP_WAIT_MS}; the dialog waits as long as it takes. */
  readonly waitMs?: number;
  /** A look for the Export dialog, not an export: the chip's untold test results are left for the export that follows. */
  readonly preview?: boolean;
  /** This export alone is made without the graphics chip (ExportOptions `chipOff`): no chip is looked for, as for a person's Full. */
  readonly chipOff?: boolean;
}

/** What an export records about how its encoder was chosen: plain data, kept with the plan, the job and the report. */
export interface ChoiceFacts {
  /** The encoder that runs, in the report's own words (a maker the server's report does not list yet is left out of the
   *  report: exportQueue.ts). */
  readonly encoder: EncoderKind;
  /** The chip that has proven itself at this picture size, whether or not this export uses it. */
  readonly chip?: ChipMaker;
  readonly reason: ModeReason;
  /** What the Mode row started on, for an export started from the menu while the row was shown. */
  readonly shown?: "full" | "fast";
  readonly fullSeconds?: number;
  readonly fastSeconds?: number;
  /** The chip's tests since the last export (or what it remembers), for the export's story. */
  readonly tests: readonly ChipTestEvent[];
  /** The chip's device and driver, which key the local cache and never leave this PC: kept so a chip that fails an
   *  export can be set aside. */
  readonly adapter?: GraphicsAdapter;
}

export interface ExportEncoderDecision {
  /** What `buildRenderCommand` is given: `fast` runs on the chip, and only then. */
  readonly mode: ExportMode;
  readonly chip?: ChipMaker;
  /** The processor's faster setting (x264 `veryfast`). */
  readonly faster?: true;
  readonly reason: ModeReason;
  /** Whether the Export dialog shows the Mode row, and what it starts on. */
  readonly showRow: boolean;
  readonly defaultMode: ExportMode;
  readonly fullSeconds: number | null;
  readonly fastSeconds: number | null;
  /** `fullSeconds` is a rough guess: not measured by enough exports of its kind on this PC (exportOptions.ts `sureOfKind`). */
  readonly fullGuessed: boolean;
  /** `fastSeconds` is a rough guess, as `fullGuessed` says of `fullSeconds`. Absent with no Fast time. */
  readonly fastGuessed?: boolean;
  readonly tests: readonly ChipTestEvent[];
  readonly facts: ChoiceFacts;
  /** The choice the same rule makes on the threads the streamed final's x264 ran before art-daddy/backlog#596, which is what it makes while a
   *  switch of the four threads is off (exportOptions.ts `extraThreadsSwitchedOn`): made only while they are on, and only where it is another
   *  (the faster setting, the reason, or the estimate its facts record). An export the app moves to those threads after this choice takes it,
   *  so it runs what an export started with the switch off runs: because a switch turned off (render.ts `rebuildSwitchedOff`), because the
   *  planner does not keep the four threads for it (render.ts `planned`), or because it is built frugal, by the planner or for the app's own
   *  restart after a memory stop (render.ts `choiceOnItsThreads`, where the choice made on four threads is x264's normal setting). */
  readonly before?: {
    readonly faster?: true;
    readonly reason: ModeReason;
    readonly facts: ChoiceFacts;
  };
}

/** `task`, or `fallback` once `signal` fires or `ms` has passed. The task is left to finish: it is shared. */
function within<T>(
  task: Promise<T>,
  ms: number,
  signal: AbortSignal | undefined,
  fallback: T,
): Promise<T> {
  if (signal?.aborted) return Promise.resolve(fallback);
  return new Promise<T>((resolve) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const done = (value: T) => {
      if (timer !== undefined) clearTimeout(timer);
      signal?.removeEventListener("abort", stop);
      resolve(value);
    };
    const stop = () => done(fallback);
    signal?.addEventListener("abort", stop, { once: true });
    if (Number.isFinite(ms)) timer = setTimeout(stop, Math.max(0, ms));
    task.then(done, () => done(fallback));
  });
}

/** What {@link ChoiceInput.onWait} is told, at most once each way and nothing after the end: a shared test can start another one for this lookup after the
 *  export has stopped waiting for it. A listener that throws changes nothing about the export. */
function waitTold(onWait: ChoiceInput["onWait"]): { start: () => void; end: () => void } {
  let waiting = false;
  let over = false;
  const tell = (value: boolean) => {
    try {
      onWait?.(value);
    } catch {
      /* the words on screen are not the export */
    }
  };
  return {
    start: () => {
      if (over || waiting) return;
      waiting = true;
      tell(true);
    },
    end: () => {
      if (over) return;
      over = true;
      if (waiting) tell(false);
    },
  };
}

export async function decideExportEncoder(
  input: ChoiceInput,
  lookup: typeof findChip = findChip,
): Promise<ExportEncoderDecision> {
  const told = waitTold(input.onWait);
  const settings = {
    resolution: input.settings.resolution ?? ("source" as const),
    quality: input.settings.quality ?? ("medium" as const),
    fps: input.settings.fps ?? null,
  };
  const picture = deliveredPicture(input.workload, settings);
  const sizeClass = sizeClassOf(picture.width, picture.height, picture.fps);

  // A person's Full never needs a chip, so none is tested for it; nor does an export asked for without one.
  let found: ChipLookup = { chip: null, events: [] };
  if (input.request !== "full" && input.chipOff !== true && sizeClass !== null) {
    // The wait is said over however it ends, a lookup that throws included.
    try {
      const asked = lookup(
        sizeClass,
        { allowRun: input.allowRun ?? true, signal: input.signal, onWait: told.start },
        undefined,
      ).catch((): ChipLookup => ({ chip: null, events: [] }));
      found = await within(asked, input.waitMs ?? CHIP_WAIT_MS, input.signal, {
        chip: null,
        events: [],
      } as ChipLookup);
    } finally {
      told.end();
    }
  }
  const chip: ChipVerdict | null = found.chip;
  const real = input.preview ? [] : takeChipTestEvents();
  const tests = real.length > 0 ? real : found.events;

  // The choice reads the decision estimate, staging's rule exactly (exportOptions.ts estimateExport); what a person reads in the Mode row
  // and what the facts record is the shown one of the same exports (shownEstimate), so the correction never changes the export by itself.
  // The processor's estimates read the population the planner builds on this PC, whose logical processors decide whether its long export is
  // drawn in segments (art-daddy/backlog#606).
  const processors = logicalProcessors();
  const fullAsked = { ...settings, mode: "quality" as const };
  const fastAsked = { ...settings, mode: "fast" as const };
  const full = decisionForDialog(input.workload, fullAsked, input.history, { processors });
  const fast = chip
    ? decisionForDialog(input.workload, fastAsked, input.history, { chip: chip.maker })
    : null;
  const fullShown = estimateForDialog(input.workload, fullAsked, input.history, { processors });
  const fastShown = chip
    ? estimateForDialog(input.workload, fastAsked, input.history, { chip: chip.maker })
    : null;
  const choose = (estimate: DialogEstimate) =>
    chooseEncoder({
      request: input.request,
      chip: chip?.maker ?? null,
      chipDefaultOn: exportFlag("chip_default"),
      fasterX264On: exportFlag("faster_x264"),
      fullSeconds: estimate.seconds,
      fullMeasured: !estimate.guessed,
      fastSeconds: fast?.seconds ?? null,
      durationSeconds: input.workload.durationSeconds,
      promiseMultiple: promiseMultipleOf(promiseLineOf(input.workload)),
    });
  const choice = choose(full);
  const onChip = (CHIP_MAKERS as readonly string[]).includes(choice.encoder);
  const used = onChip && chip ? chip : null;
  const factsOf = (picked: EncoderChoice, shown: DialogEstimate): ChoiceFacts => ({
    encoder: picked.encoder,
    ...(chip ? { chip: chip.maker } : {}),
    reason: picked.reason,
    ...(shown.seconds !== null ? { fullSeconds: shown.seconds } : {}),
    ...(fastShown?.seconds != null ? { fastSeconds: fastShown.seconds } : {}),
    tests,
    ...(used ? { adapter: used.adapter } : {}),
  });
  const facts = factsOf(choice, fullShown);
  // The same rule on the threads before art-daddy/backlog#596, for an export the switches turn back to them after this choice. Whether the chip
  // is used never reads the processor's estimate (`chooseEncoder`), so the two choices differ only on the processor: its preset and its facts.
  const beforeRoute = { threadsBefore: true, processors };
  const fullBefore =
    !onChip && extraThreadsSwitchedOn()
      ? decisionForDialog(input.workload, fullAsked, input.history, beforeRoute)
      : null;
  const choiceBefore = fullBefore ? choose(fullBefore) : null;
  const before =
    fullBefore &&
    choiceBefore &&
    !(CHIP_MAKERS as readonly string[]).includes(choiceBefore.encoder) &&
    (choiceBefore.encoder !== choice.encoder ||
      choiceBefore.reason !== choice.reason ||
      choiceBefore.preset !== choice.preset ||
      fullBefore.seconds !== full.seconds)
      ? {
          ...(choiceBefore.preset === "veryfast" ? { faster: true as const } : {}),
          reason: choiceBefore.reason,
          facts: factsOf(
            choiceBefore,
            estimateForDialog(input.workload, fullAsked, input.history, beforeRoute),
          ),
        }
      : null;
  return {
    mode: used ? "fast" : "quality",
    ...(used ? { chip: used.maker } : {}),
    ...(choice.preset === "veryfast" ? { faster: true as const } : {}),
    reason: choice.reason,
    showRow: choice.showRow,
    defaultMode: choice.defaultMode,
    fullSeconds: fullShown.seconds,
    fastSeconds: fastShown?.seconds ?? null,
    fullGuessed: fullShown.guessed,
    ...(fastShown && fastShown.seconds !== null ? { fastGuessed: fastShown.guessed } : {}),
    tests,
    facts,
    ...(before ? { before } : {}),
  };
}
