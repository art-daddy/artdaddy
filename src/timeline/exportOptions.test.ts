// Export delivery presets. The rules that matter are about what a preset must NEVER do:
// invent detail by upscaling, emit an odd dimension that ffmpeg refuses outright, or change
// anything at all when the user asked for the source size.
import fc from "fast-check";
import { describe, expect, it } from "vitest";

import {
  EXPORT_SPEED_REVISION,
  LONG_EXPORT_SECONDS,
  assessExport,
  CHIP_ONE_PASS_MAX_CLIPS,
  crfFor,
  DECODER_FRAME_THREAD_BUDGET,
  decisionForDialog,
  decoderThreads,
  describeExportSize,
  describeExportTime,
  drivesShort,
  estimateExport,
  estimateExportFromHistory,
  estimateForDialog,
  exceedsFileSequencePicture,
  exceedsOnePass,
  expectationOf,
  extraMemoryPeaks,
  FILE_SEQUENCE_MAX_PIXELS,
  finalEncoderKind,
  finalEncoderPolicy,
  FRAME_THREADED_INPUTS_MAX,
  guessExportSeconds,
  isKnownProblem,
  outputFps,
  outputSize,
  peakSamples,
  promiseLineOf,
  promiseMultipleOf,
  resolutionChoices,
  roomNeeded,
  runsExtraThreads,
  shownEstimate,
  STREAMED_PART_SECONDS,
  totalExpectation,
  usableCanvas,
  type CalibrationEngine,
  type ExportCalibration,
  type ExportEncoder,
  type ExportEstimates,
  type ExportPreflightReason,
  type ExportResolution,
} from "./exportOptions";
import { CHIP_CAUTIOUS_GAIN, ENCODER_IDS, FASTER_X264_GAIN, sizeClassOf } from "./exportEncoder";
import { UNMEASURED_RESERVE_BYTES, planRung } from "./exportPlan";
import type { ExportResources } from "../platform/host";
import type { RenderWorkload } from "./renderPlan";

describe("one-pass picture ceiling", () => {
  it("is 2560x1440 pixels and moves with a single pixel", () => {
    expect(FILE_SEQUENCE_MAX_PIXELS).toBe(2560 * 1440);
    expect(exceedsFileSequencePicture({ width: 2560, height: 1440 })).toBe(false);
    expect(exceedsFileSequencePicture({ width: 1440, height: 2560 })).toBe(false);
    expect(exceedsFileSequencePicture({ width: 3_686_400, height: 1 })).toBe(false);
    expect(exceedsFileSequencePicture({ width: 3_686_401, height: 1 })).toBe(true);
    expect(exceedsFileSequencePicture({ width: 3840, height: 2160 })).toBe(true);
  });

  it("depends on the number of pixels only: orientation never matters and a bigger picture never goes back", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 8192 }),
        fc.integer({ min: 1, max: 8192 }),
        (width, height) => {
          const over = exceedsFileSequencePicture({ width, height });
          expect(exceedsFileSequencePicture({ width: height, height: width })).toBe(over);
          if (over) {
            expect(exceedsFileSequencePicture({ width: width + 1, height })).toBe(true);
            expect(exceedsFileSequencePicture({ width, height: height + 1 })).toBe(true);
          }
        },
      ),
    );
  });
});

describe("decoder thread policy", () => {
  it("leaves a command of up to two video inputs on ffmpeg's defaults and shares a fixed budget of threads between the inputs of a larger one", () => {
    // The boundary and the budget are frozen here so that moving either is a decision, not a drift.
    expect(FRAME_THREADED_INPUTS_MAX).toBe(2);
    expect(DECODER_FRAME_THREAD_BUDGET).toBe(24);
    // Written out rather than recomputed: 3 -> 8, 4 -> 6, 5 and 6 -> 4, 7 and 8 -> 3, 9 to 12 -> 2, 13 and more -> 1.
    const perInput: [number, number][] = [
      [3, 8],
      [4, 6],
      [5, 4],
      [6, 4],
      [7, 3],
      [8, 3],
      [9, 2],
      [10, 2],
      [11, 2],
      [12, 2],
      [13, 1],
      [21, 1],
      [24, 1],
      [25, 1],
      [200, 1],
    ];
    for (const engine of ["file-sequence-v1", "auto"] as const) {
      for (let inputs = 0; inputs <= FRAME_THREADED_INPUTS_MAX; inputs++)
        expect(decoderThreads(engine, inputs), `${engine} ${inputs}`).toBeNull();
      for (const [inputs, threads] of perInput)
        expect(decoderThreads(engine, inputs), `${engine} ${inputs}`).toBe(threads);
    }
    // The streamed engine has always decoded every input on one thread, however few.
    for (let inputs = 0; inputs <= 200; inputs++)
      expect(decoderThreads("partition-pipes-v1", inputs), `streamed ${inputs}`).toBe(1);
    // A count that is not a whole number of inputs is never a reason to leave memory unbounded.
    for (const nonsense of [Number.NaN, -1, 2.5, Number.POSITIVE_INFINITY])
      expect(decoderThreads("file-sequence-v1", nonsense), String(nonsense)).toBe(1);
  });

  it("bounds the frame threads of a whole command whatever the project size or the machine", () => {
    // The rule that has to survive a rewrite: past two inputs a command never asks for more than 24 decoder frame threads in all, never gives an
    // input fewer than one, and the allowance of an input only ever shrinks as inputs are added. (At two or fewer, ffmpeg's own default of at
    // most 16 per input applies, so a command cannot hold more than 32.)
    for (const engine of ["file-sequence-v1", "auto"] as const) {
      let previous = Number.POSITIVE_INFINITY;
      for (let inputs = FRAME_THREADED_INPUTS_MAX + 1; inputs <= 400; inputs++) {
        const threads = decoderThreads(engine, inputs) as number;
        expect(Number.isInteger(threads) && threads >= 1, `${engine} ${inputs}`).toBe(true);
        expect(inputs * threads, `${engine} ${inputs}`).toBeLessThanOrEqual(Math.max(24, inputs));
        expect(threads, `${engine} ${inputs}`).toBeLessThanOrEqual(previous);
        previous = threads;
      }
    }
  });
});

describe("export preflight assessment", () => {
  const workload: RenderWorkload = {
    width: 1920,
    height: 1080,
    fps: 30,
    durationSeconds: 60,
    visualClips: 10,
    captionClips: 1,
    audioClips: 1,
    peakVisualLayers: 2,
    peakMediaLayers: 1,
  };
  const resources = {
    total_memory_bytes: 16e9,
    available_memory_bytes: 8e9,
    scratch_free_bytes: 100e9,
    destination_free_bytes: 100e9,
    local_fast_candidate: false,
    budgets: { memoryBytes: 4e9, temporaryBytes: 18e9, executionSeconds: 28800 },
  };
  const estimates: ExportEstimates = {
    memoryBytes: 2e9,
    temporaryBytes: 1e9,
    finalBytes: 100e6,
    seconds: 60,
  };
  const budgets = { memoryBytes: 4e9, temporaryBytes: 18e9, executionSeconds: 28800 };

  describe("with a plan, the memory verdict is the plan's", () => {
    const GIB = 1024 ** 3;
    const planFor = (free: number | null, peaks: Array<[0 | 1 | 2, number]> = []) =>
      planRung({
        samples: peaks.map(([rung, bytes]) => ({ rung, bytes })),
        freeBytes: free,
      });
    const reasons = (
      plan: ReturnType<typeof planFor> | undefined,
      over: Partial<ExportEstimates> = {},
    ) =>
      assessExport(workload, resources, { ...estimates, ...over }, budgets, plan).reasons.filter(
        (reason) => reason.startsWith("memory"),
      );

    it("says only whether anything was measured when there is no plan, however much the export needs", () => {
      expect(reasons(undefined)).toEqual([]);
      expect(reasons(undefined, { memoryBytes: 5e9 })).toEqual([]);
      expect(reasons(undefined, { memoryBytes: null })).toEqual(["memory_unknown"]);
    });

    it("asks nothing when a rung fits, even though the normal rung would not (the plan chose the gentle one)", () => {
      const plan = planFor(4 * GIB, [[0, 3.52 * GIB]]); // the normal rung exceeds the ceiling; gentle fits
      expect(plan).toMatchObject({ rung: 1, fits: true });
      expect(reasons(plan, { memoryBytes: 3.52 * GIB })).toEqual([]);
    });

    // The owner, 16 Dec 2026: no export is held for memory ("dont pause exports on low memory, let the pc handle it").
    it("raises nothing when even the gentlest rung does not fit, nor for a first export with less than the reserve", () => {
      expect(reasons(planFor(0.5 * GIB, [[0, 3.52 * GIB]]))).toEqual([]);
      expect(reasons(planFor(UNMEASURED_RESERVE_BYTES - 1), { memoryBytes: null })).toEqual([
        "memory_unknown",
      ]);
    });

    it("still says the memory was unknown (for the report) when nothing was measured and it fits", () => {
      expect(reasons(planFor(8 * GIB), { memoryBytes: null })).toEqual(["memory_unknown"]);
      expect(reasons(planFor(null), { memoryBytes: null })).toEqual(["memory_unknown"]);
    });
  });

  // The promise line moved into one function (the faster setting reads it too). Both readers must agree for every shape.
  it("says one thing about a project's promise line, to the assessment and to the encoder rule", () => {
    fc.assert(
      fc.property(
        fc.record({
          width: fc.constantFrom(720, 1080, 1280, 1920, 2160, 3840, 7680),
          height: fc.constantFrom(720, 1080, 1280, 1920, 2160, 3840, 7680),
          fps: fc.constantFrom(24, 30, 50, 60),
          durationSeconds: fc.constantFrom(1, 60, 1800, 1801, 7200, 7201),
          visualClips: fc.constantFrom(1, 10, 1000, 1001),
          captionClips: fc.constant(0),
          audioClips: fc.constant(0),
          peakVisualLayers: fc.integer({ min: 1, max: 10 }),
          peakMediaLayers: fc.integer({ min: 1, max: 10 }),
        }),
        (shape) => {
          expect(promiseLineOf(shape)).toBe(
            assessExport(shape, resources, estimates, budgets).promiseLine,
          );
        },
      ),
      { numRuns: 400 },
    );
  });

  it("promises two times the video's length for ordinary HD and four for everything heavier", () => {
    expect(promiseMultipleOf("hd")).toBe(2);
    for (const line of ["heavy_hd", "4k", "outside"] as const)
      expect(promiseMultipleOf(line), line).toBe(4);
  });

  it("uses the independent HD,4Kandheavy limits and counts captions as things", () => {
    expect(assessExport(workload, resources, estimates, budgets)).toMatchObject({
      promiseLine: "hd",
      severity: "none",
    });
    const fourK = {
      ...workload,
      width: 3840,
      height: 2160,
      durationSeconds: 1800,
      peakVisualLayers: 4,
    };
    expect(assessExport(fourK, resources, estimates, budgets).promiseLine).toBe("4k");
    expect(
      assessExport({ ...fourK, peakVisualLayers: 5 }, resources, estimates, budgets).severity,
    ).toBe("warning");
    expect(assessExport({ ...fourK, fps: 60 }, resources, estimates, budgets).promiseLine).toBe(
      "outside",
    );
    expect(
      assessExport({ ...workload, peakVisualLayers: 8 }, resources, estimates, budgets).promiseLine,
    ).toBe("heavy_hd");
    expect(
      assessExport({ ...workload, peakVisualLayers: 9 }, resources, estimates, budgets).promiseLine,
    ).toBe("outside");
    expect(
      assessExport({ ...workload, visualClips: 1001 }, resources, estimates, budgets).promiseLine,
    ).toBe("outside");
  });

  it("shows a light notice for a known slow in-scope export but never for unknown resources", () => {
    expect(
      assessExport(workload, resources, { ...estimates, seconds: 150 }, budgets),
    ).toMatchObject({ severity: "notice", reasons: ["slow"] });
    expect(
      assessExport(workload, resources, { ...estimates, seconds: null }, budgets),
    ).toMatchObject({ severity: "none", reasons: ["time_unknown"] });
    expect(
      assessExport(workload, { ...resources, scratch_free_bytes: null }, estimates, budgets),
    ).toMatchObject({ severity: "none", reasons: ["disk_unknown"] });
  });

  it("asks only about a problem the export is known to have, never about a missing measurement", () => {
    // One scenario per reason, each producing exactly that reason; adding a reason breaks the build here.
    const scenario: Record<ExportPreflightReason, () => ReturnType<typeof assessExport>> = {
      outside_promise: () =>
        assessExport({ ...workload, peakVisualLayers: 9 }, resources, estimates, budgets),
      disk_shortage: () =>
        assessExport(
          workload,
          { ...resources, destination_free_bytes: 1.05e9 },
          estimates,
          budgets,
        ),
      temporary_limit: () =>
        assessExport(workload, resources, { ...estimates, temporaryBytes: 19e9 }, budgets),
      execution_limit: () =>
        assessExport(workload, resources, { ...estimates, seconds: 28801 }, budgets),
      memory_unknown: () =>
        assessExport(workload, resources, { ...estimates, memoryBytes: null }, budgets),
      disk_unknown: () =>
        assessExport(workload, { ...resources, scratch_free_bytes: null }, estimates, budgets),
      time_unknown: () =>
        assessExport(workload, resources, { ...estimates, seconds: null }, budgets),
      slow: () => assessExport(workload, resources, { ...estimates, seconds: 150 }, budgets),
      long: () =>
        assessExport(workload, resources, { ...estimates, seconds: LONG_EXPORT_SECONDS }, budgets),
    };
    // Written out, not derived from isKnownProblem, so this pins which reasons ask.
    const asked: Record<ExportPreflightReason, "warning" | "notice" | "none"> = {
      outside_promise: "warning",
      disk_shortage: "warning",
      temporary_limit: "warning",
      execution_limit: "warning",
      slow: "notice",
      long: "notice",
      memory_unknown: "none",
      disk_unknown: "none",
      time_unknown: "none",
    };
    for (const reason of Object.keys(scenario) as ExportPreflightReason[]) {
      const result = scenario[reason]();
      expect(result.reasons, reason).toEqual([reason]);
      expect(result.severity, reason).toBe(asked[reason]);
      expect(isKnownProblem(reason), reason).toBe(asked[reason] === "warning");
    }
  });

  it("asks about a long export, measured or guessed, and stays quiet just under the line", () => {
    const atTheLine = { ...estimates, seconds: LONG_EXPORT_SECONDS };
    expect(assessExport(workload, resources, atTheLine, budgets)).toMatchObject({
      severity: "notice",
      reasons: ["long"],
    });
    expect(
      assessExport(workload, resources, { ...atTheLine, secondsGuessed: true }, budgets),
    ).toMatchObject({ severity: "notice", reasons: ["long"], estimates: { secondsGuessed: true } });
    // A guess is never called "unknown", and under the line it asks about nothing.
    const under = { ...estimates, seconds: LONG_EXPORT_SECONDS - 1, secondsGuessed: true };
    expect(assessExport(workload, resources, under, budgets)).toMatchObject({
      severity: "none",
      reasons: [],
    });
  });

  it("holds a guess to long and to the time limit only, never to 'twice the video'", () => {
    const quick = { ...estimates, seconds: 150, secondsGuessed: true }; // 2.5x a 60 s video
    expect(assessExport(workload, resources, quick, budgets).reasons).toEqual([]);
    expect(
      assessExport(workload, resources, { ...quick, secondsGuessed: false }, budgets).reasons,
    ).toEqual(["slow"]);
    expect(assessExport(workload, resources, { ...quick, seconds: 28801 }, budgets)).toMatchObject({
      severity: "warning",
      reasons: ["execution_limit"],
    });
  });

  it("does not let a guess hide a known problem the resources show", () => {
    const guessed = { ...estimates, seconds: 30, secondsGuessed: true };
    expect(
      assessExport(workload, { ...resources, destination_free_bytes: 1.05e9 }, guessed, budgets)
        .severity,
    ).toBe("warning");
  });

  it("does not put missing or invalid workload values inside the promise", () => {
    for (const patch of [
      { width: 0 },
      { height: NaN },
      { fps: 0 },
      { fps: Infinity },
      { durationSeconds: 0 },
    ])
      expect(assessExport({ ...workload, ...patch }, resources, estimates, budgets)).toMatchObject({
        promiseLine: "outside",
        severity: "warning",
      });
    expect(
      assessExport(
        workload,
        resources,
        { ...estimates, seconds: NaN, memoryBytes: Infinity },
        budgets,
      ).reasons,
    ).toEqual(["memory_unknown", "time_unknown"]);
  });

  it("checks final allocation and temporary space together without assuming separate volumes", () => {
    expect(
      assessExport(workload, { ...resources, destination_free_bytes: 1.05e9 }, estimates, budgets),
    ).toMatchObject({ severity: "warning", reasons: ["disk_shortage"] });
    expect(
      assessExport(workload, resources, { ...estimates, temporaryBytes: 19e9 }, budgets).reasons,
    ).toContain("temporary_limit");
  });

  // The owner, 16 Dec 2026: memory never holds an export ("dont pause exports on low memory, let the pc handle it"); a drive too
  // small for the file still warns.
  it("warns when a drive is too small, whatever the PC's free memory, and never because of memory", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 8_000_000_000 }),
        fc.integer({ min: 0, max: 100_000_000_000 }),
        (memory, disk) => {
          const result = assessExport(
            workload,
            { ...resources, available_memory_bytes: memory, destination_free_bytes: disk },
            estimates,
            budgets,
          );
          expect(result.severity === "warning").toBe(
            disk < estimates.temporaryBytes! + estimates.finalBytes!,
          );
        },
      ),
      { numRuns: 200 },
    );
  });

  it("fits scratch and pending output together rather than giving each the whole allowance", () => {
    expect(
      assessExport(
        workload,
        resources,
        { ...estimates, temporaryBytes: 10e9, finalBytes: 10e9 },
        budgets,
      ),
    ).toMatchObject({ severity: "warning", reasons: ["temporary_limit"] });
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 18_000_000_000 }),
        fc.integer({ min: 0, max: 18_000_000_000 }),
        (scratch, staging) => {
          const combined = assessExport(
            workload,
            resources,
            { ...estimates, temporaryBytes: scratch, finalBytes: staging },
            budgets,
          );
          const reversed = assessExport(
            workload,
            resources,
            { ...estimates, temporaryBytes: staging, finalBytes: scratch },
            budgets,
          );
          expect(combined.severity === "none").toBe(scratch + staging <= budgets.temporaryBytes);
          expect(reversed.reasons).toEqual(combined.reasons);
        },
      ),
      { numRuns: 200 },
    );
  });

  describe("an export whose file goes to one drive and whose temporary files stand on another", () => {
    const [C, D] = ["c".repeat(16), "d".repeat(16)];
    const GB = 1e9;
    /** The finding about room for 4 GB of video and 3 GB of temporary files, with 5 GB free on each drive unless said otherwise. */
    const found = (drives: Partial<ExportResources>) =>
      assessExport(
        workload,
        {
          ...resources,
          scratch_free_bytes: 5 * GB,
          destination_free_bytes: 5 * GB,
          ...drives,
        },
        { ...estimates, finalBytes: 4 * GB, temporaryBytes: 3 * GB },
        budgets,
      ).reasons.includes("disk_shortage");

    it("fits when each drive has room for what is put on it", () => {
      expect(found({ scratch_volume: C, destination_volume: D })).toBe(false);
      expect(found({ scratch_volume: C, destination_volume: C })).toBe(true);
    });

    it("does not fit when one of the two is short of its own share", () => {
      const apart = { scratch_volume: C, destination_volume: D };
      expect(found({ ...apart, destination_free_bytes: 3.9 * GB })).toBe(true);
      expect(found({ ...apart, scratch_free_bytes: 2.9 * GB })).toBe(true);
      expect(found({ ...apart, destination_free_bytes: 4 * GB, scratch_free_bytes: 3 * GB })).toBe(
        false,
      );
    });

    it("is judged as one drive when the PC cannot say which drive one of them is", () => {
      expect(found({})).toBe(true);
      expect(found({ scratch_volume: C })).toBe(true);
      expect(found({ destination_volume: D })).toBe(true);
    });
  });
});

describe("what a request puts on each drive", () => {
  const drive = fc.constantFrom("a", "b", "c");
  const bytes = fc.integer({ min: 0, max: 1e10 });
  /** Up to six exports, each of a size that may not be known. `real` is where their files stand; `told` is that as the PC says it, which may
   *  leave a drive out. */
  const requests = fc
    .record({
      exports: fc.array(
        fc.record({
          finalBytes: fc.option(bytes),
          temporaryBytes: fc.option(bytes),
          saving: fc.record({ on: drive, told: fc.boolean() }),
          working: fc.record({ on: drive, told: fc.boolean() }),
        }),
        { minLength: 1, maxLength: 6 },
      ),
      free: fc.record({ a: bytes, b: bytes, c: bytes }),
    })
    .map(({ exports, free }) => {
      const as = (all: boolean) =>
        exports.map(({ finalBytes, temporaryBytes, saving, working }) => ({
          finalBytes,
          temporaryBytes,
          resources: {
            destination_volume: all || saving.told ? saving.on : undefined,
            destination_free_bytes: free[saving.on],
            scratch_volume: all || working.told ? working.on : undefined,
            scratch_free_bytes: free[working.on],
          },
        }));
      return { real: as(true), told: as(false) };
    });

  it("loses no byte and counts none twice: the drives together hold the whole request", () => {
    fc.assert(
      fc.property(requests, ({ real }) => {
        const on = new Map<string | undefined, number>();
        roomNeeded(real).forEach(({ destination, scratch }, index) => {
          on.set(real[index].resources.destination_volume, destination);
          on.set(real[index].resources.scratch_volume, scratch);
        });
        expect([...on.values()].reduce((a, b) => a + b, 0)).toBe(
          real.reduce((sum, one) => sum + (one.finalBytes ?? 0) + (one.temporaryBytes ?? 0), 0),
        );
      }),
      { numRuns: 300 },
    );
  });

  it("is never less than it turns out to be, whatever the PC could not say about its drives", () => {
    fc.assert(
      fc.property(requests, ({ real, told }) => {
        const truth = roomNeeded(real);
        roomNeeded(told).forEach((needed, index) => {
          expect(needed.destination).toBeGreaterThanOrEqual(truth[index].destination);
          expect(needed.scratch).toBeGreaterThanOrEqual(truth[index].scratch);
        });
      }),
      { numRuns: 300 },
    );
  });

  // A copy from the library, whose size the check does not know, beside a clip whose temporary files did not fit: the person was asked about
  // the drive the videos go to (second review of art-daddy/backlog#86).
  it("stays the same, and the same drives stay too small, with an export nothing is known of anywhere among them", () => {
    fc.assert(
      fc.property(requests, fc.nat(), ({ told }, place) => {
        const at = place % (told.length + 1);
        const unknown = { ...told[place % told.length], finalBytes: null, temporaryBytes: null };
        const mixed = [...told.slice(0, at), unknown, ...told.slice(at)];
        expect(roomNeeded(mixed).filter((_needed, index) => index !== at)).toEqual(
          roomNeeded(told),
        );
        const { destination, scratch } = drivesShort(told);
        const moved = (index: number) => (index >= at ? index + 1 : index);
        expect(drivesShort(mixed)).toEqual({
          destination: moved(destination),
          scratch: moved(scratch),
        });
      }),
      { numRuns: 300 },
    );
  });

  it("leaves a drive that is too small for one export alone too small for the request", () => {
    fc.assert(
      fc.property(requests, ({ told }) => {
        const together = drivesShort(told);
        told.forEach((one, index) => {
          const alone = drivesShort([one]);
          for (const which of ["destination", "scratch"] as const)
            if (alone[which] === 0) {
              expect(together[which]).toBeGreaterThanOrEqual(0);
              expect(together[which]).toBeLessThanOrEqual(index);
            }
        });
      }),
      { numRuns: 300 },
    );
  });
});

describe("local measured export estimates", () => {
  const workload: RenderWorkload = {
    width: 1920,
    height: 1080,
    fps: 30,
    durationSeconds: 10,
    visualClips: 14,
    captionClips: 2,
    audioClips: 1,
    peakVisualLayers: 8,
    peakMediaLayers: 7,
  };
  const output = { width: 1920, height: 1080, fps: 30 };
  const sample: ExportCalibration = {
    workload,
    output,
    quality: "medium",
    engine: "partition-pipes-v1",
    revision: EXPORT_SPEED_REVISION,
    elapsedSeconds: 16,
    finalBytes: 2_400_000,
    memoryBytes: 1_000_000_000,
    temporaryBytes: null,
  };
  const estimate = (target = workload, history: readonly ExportCalibration[] = [sample]) =>
    estimateExportFromHistory(target, output, "medium", "partition-pipes-v1", history);

  it("reads the peak memory of earlier exports of the same shape, with the rung each ran at", () => {
    const samples = (history: readonly ExportCalibration[]) =>
      peakSamples(workload, output, "medium", "partition-pipes-v1", history);
    expect(samples([sample])).toEqual([{ rung: 0, bytes: 1_000_000_000 }]); // no rung recorded: the normal one
    expect(
      samples([
        { ...sample, rung: 1, memoryBytes: 600_000_000 },
        { ...sample, rung: 2, memoryBytes: null },
        sample,
      ]),
    ).toEqual([
      { rung: 1, bytes: 600_000_000 },
      { rung: 2, bytes: null },
      { rung: 0, bytes: 1_000_000_000 },
    ]);
  });

  it("takes only the history that estimates already take: another shape, picture or speed revision says nothing", () => {
    const samples = (history: readonly ExportCalibration[], quality = "medium") =>
      peakSamples(workload, output, quality, "partition-pipes-v1", history);
    expect(samples([{ ...sample, revision: EXPORT_SPEED_REVISION - 1 }])).toEqual([]);
    expect(samples([{ ...sample, workload: { ...workload, peakMediaLayers: 1 } }])).toEqual([]);
    expect(samples([{ ...sample, output: { ...output, fps: 60 } }])).toEqual([]);
    expect(samples([sample], "high")).toEqual([]);
    // The same filter, so the two can never disagree about what a measurement matches.
    for (const history of [[sample], [{ ...sample, quality: "low" }], [] as ExportCalibration[]])
      expect(samples(history).length > 0).toBe(
        estimateExportFromHistory(workload, output, "medium", "partition-pipes-v1", history)
          .seconds !== null,
      );
  });

  it("estimates only from measurements made under the current speed revision", () => {
    const unknown = { seconds: null, memoryBytes: null, temporaryBytes: null, finalBytes: null };
    for (const revision of [undefined, EXPORT_SPEED_REVISION - 1, EXPORT_SPEED_REVISION + 1])
      expect(estimate(workload, [{ ...sample, revision }])).toEqual(unknown);
    expect(
      estimate(workload, [
        { ...sample, revision: EXPORT_SPEED_REVISION - 1, elapsedSeconds: 500 },
        sample,
        { ...sample, revision: EXPORT_SPEED_REVISION + 1, elapsedSeconds: 900 },
      ]).seconds,
    ).toBe(16);
  });

  it("ignores what 0.27.0 stored: its measurements carry revision 1 and describe an exporter this release replaced", () => {
    const unknown = { seconds: null, memoryBytes: null, temporaryBytes: null, finalBytes: null };
    const stored = { ...sample, revision: 1 };
    expect(estimate(workload, [stored])).toEqual(unknown);
    // The plan's memory prediction reads the same filter: a peak 0.27.0 stored no longer picks a rung either.
    expect(peakSamples(workload, output, "medium", "partition-pipes-v1", [stored])).toEqual([]);
    // And the measurement the same export makes under this release is believed again.
    expect(estimate(workload, [stored, sample]).seconds).toBe(16);
  });

  it("does not invent observations for absent or incompatible history", () => {
    const unknown = { seconds: null, memoryBytes: null, temporaryBytes: null, finalBytes: null };
    expect(estimate(workload, [])).toEqual(unknown);
    expect(estimate({ ...workload, peakMediaLayers: 1 })).toEqual(unknown);
    expect(
      estimateExportFromHistory(workload, output, "high", "partition-pipes-v1", [sample]),
    ).toEqual(unknown);
    expect(
      estimateExportFromHistory(workload, { ...output, fps: 60 }, "medium", "partition-pipes-v1", [
        sample,
      ]),
    ).toEqual(unknown);
  });

  it("uses successful measurements without replacing missing observations by zero", () => {
    expect(estimate()).toEqual({
      seconds: 16,
      finalBytes: 2_400_000,
      memoryBytes: 1_000_000_000,
      temporaryBytes: null,
    });
    expect(estimate(workload, [{ ...sample, elapsedSeconds: NaN }]).seconds).toBeNull();
    expect(estimate(workload, [sample, { ...sample, elapsedSeconds: 20 }]).seconds).toBe(20);
  });

  it("cannot use old or late encoder-policy measurements for a different policy", () => {
    const profiles = (
      ["x264-crf", "x264-crf-threads2", "x264-crf-threads4", "chip-amd"] as const
    ).map((encoder, index) => ({ ...sample, encoder, elapsedSeconds: (index + 1) * 10 }));
    for (const profile of profiles) {
      const foreign = profiles.filter((entry) => entry.encoder !== profile.encoder);
      expect(
        estimateExportFromHistory(
          workload,
          output,
          "medium",
          "partition-pipes-v1",
          foreign,
          profile.encoder,
        ).seconds,
      ).toBeNull();
      for (const history of [
        [profile, ...foreign],
        [...foreign, profile],
      ])
        expect(
          estimateExportFromHistory(
            workload,
            output,
            "medium",
            "partition-pipes-v1",
            history,
            profile.encoder,
          ).seconds,
        ).toBe(profile.elapsedSeconds);
    }
  });

  it("never estimates Fast from software history or software from Fast history", () => {
    const fast = {
      ...sample,
      encoder: "chip-amd" as const,
      elapsedSeconds: 9,
      finalBytes: 10_000_000,
    };
    expect(
      estimateExportFromHistory(
        workload,
        output,
        "medium",
        "partition-pipes-v1",
        [sample],
        "chip-amd",
      ).seconds,
    ).toBeNull();
    expect(estimate(workload, [fast]).seconds).toBeNull();
    expect(
      estimateExportFromHistory(
        workload,
        output,
        "medium",
        "partition-pipes-v1",
        [sample, fast],
        "chip-amd",
      ),
    ).toMatchObject({ seconds: 9, finalBytes: 10_000_000 });
    expect(estimate(workload, [sample, fast])).toMatchObject({
      seconds: 16,
      finalBytes: 2_400_000,
    });
  });

  it("does not shorten an estimate when duration or clip count increases", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 1000 }),
        fc.integer({ min: 1, max: 1000 }),
        (seconds, clips) => {
          const first = estimate({ ...workload, durationSeconds: seconds, visualClips: clips });
          const more = estimate({
            ...workload,
            durationSeconds: seconds + 1,
            visualClips: clips + 1,
          });
          expect(more.seconds!).toBeGreaterThanOrEqual(first.seconds!);
          expect(more.finalBytes!).toBeGreaterThanOrEqual(first.finalBytes!);
        },
      ),
      { numRuns: 100 },
    );
  });
});

describe("a rough time for an export nobody has measured", () => {
  const hd: RenderWorkload = {
    width: 1920,
    height: 1080,
    fps: 30,
    durationSeconds: 600,
    visualClips: 50,
    captionClips: 120,
    audioClips: 1,
    peakVisualLayers: 1,
    peakMediaLayers: 1,
  };
  const hdOut = { width: 1920, height: 1080, fps: 30 };
  const fourK: RenderWorkload = { ...hd, width: 3840, height: 2160, peakVisualLayers: 3 };
  const fourKOut = { width: 3840, height: 2160, fps: 30 };

  it("puts an ordinary HD export near the video's own length, as measured", () => {
    // Measured on a fast laptop: 0.6 to 1.2 times the length; one x264 thread caps it at 2.
    const seconds = guessExportSeconds(hd, hdOut)!;
    expect(seconds).toBeGreaterThan(600 * 0.5);
    expect(seconds).toBeLessThan(600 * 2);
  });

  it("calls a half-hour 4K export hours, and a ten-minute HD one short of long", () => {
    expect(guessExportSeconds({ ...fourK, durationSeconds: 1800 }, fourKOut)!).toBeGreaterThan(
      2 * 3600,
    );
    expect(guessExportSeconds(hd, hdOut)!).toBeLessThan(LONG_EXPORT_SECONDS);
    expect(guessExportSeconds({ ...hd, durationSeconds: 7200 }, hdOut)!).toBeGreaterThan(
      LONG_EXPORT_SECONDS,
    );
  });

  it("never says an export is quicker because it got longer, bigger, faster or heavier", () => {
    const sizes = fc.constantFrom(
      { width: 640, height: 360 },
      { width: 1280, height: 720 },
      { width: 1920, height: 1080 },
      { width: 2560, height: 1440 },
      { width: 3840, height: 2160 },
    );
    fc.assert(
      fc.property(
        sizes,
        sizes,
        fc.integer({ min: 1, max: 7200 }),
        fc.integer({ min: 10, max: 120 }),
        fc.integer({ min: 1, max: 15 }),
        (canvas, delivered, seconds, fps, layers) => {
          const base = {
            ...hd,
            ...canvas,
            durationSeconds: seconds,
            fps,
            peakVisualLayers: layers,
          };
          const out = { ...delivered, fps };
          const here = guessExportSeconds(base, out)!;
          expect(here).toBeGreaterThan(0);
          expect(Number.isInteger(here)).toBe(true);
          const more = (workload: RenderWorkload, output: ExportCalibration["output"] = out) =>
            guessExportSeconds(workload, output)!;
          expect(more({ ...base, durationSeconds: seconds + 1 })).toBeGreaterThanOrEqual(here);
          expect(more({ ...base, peakVisualLayers: layers + 1 })).toBeGreaterThanOrEqual(here);
          expect(more({ ...base, fps: fps + 1 }, { ...out, fps: fps + 1 })).toBeGreaterThanOrEqual(
            here,
          );
          expect(
            more(base, { ...out, width: out.width * 2, height: out.height * 2 }),
          ).toBeGreaterThanOrEqual(here);
        },
      ),
      { numRuns: 200 },
    );
  });

  it("never says an export takes less time than starting and finishing one takes", () => {
    expect(guessExportSeconds({ ...hd, durationSeconds: 0.01 }, hdOut)!).toBeGreaterThanOrEqual(10);
  });

  it("charges for the larger of the project's size and the delivered size", () => {
    const small = guessExportSeconds(hd, hdOut)!;
    // Composited at 4K and delivered at 1080p, or composited at 1080p and delivered at 4K.
    expect(guessExportSeconds({ ...hd, width: 3840, height: 2160 }, hdOut)!).toBeGreaterThan(small);
    expect(guessExportSeconds(hd, fourKOut)!).toBeGreaterThan(small);
  });

  it("makes no guess for sizes that are not sizes", () => {
    for (const patch of [
      { width: 0 },
      { height: -1 },
      { fps: NaN },
      { durationSeconds: 0 },
      { durationSeconds: Infinity },
    ])
      expect(guessExportSeconds({ ...hd, ...patch }, hdOut), JSON.stringify(patch)).toBeNull();
    for (const encoder of ["chip-amd", "chip-nvidia", "chip-intel", "x264-fast"] as const)
      expect(guessExportSeconds({ ...hd, width: 0 }, hdOut, encoder), encoder).toBeNull();
    expect(guessExportSeconds(hd, { ...hdOut, width: 0 })).toBeNull();
    expect(guessExportSeconds({ ...hd, peakVisualLayers: NaN }, hdOut)).not.toBeNull();
  });

  // Phase 3, S4: a chip, or the faster setting, has no measurement on this PC until it has run once, so its estimate is the
  // processor's divided by a cautious gain (the lab saw 1.5 on a source that is hard to decode and 3.7 on an ordinary one).
  it("guesses the chip and the faster setting from the processor's guess, cautiously and never slower", () => {
    const normal = guessExportSeconds(hd, hdOut, "x264-crf")!;
    for (const chip of ["chip-amd", "chip-nvidia", "chip-intel"] as const) {
      const guess = guessExportSeconds(hd, hdOut, chip)!;
      expect(guess, chip).toBeLessThan(normal);
      expect(guess, chip).toBe(Math.ceil(normal / CHIP_CAUTIOUS_GAIN));
    }
    expect(guessExportSeconds(hd, hdOut, "x264-fast")).toBe(Math.ceil(normal / FASTER_X264_GAIN));
    expect(guessExportSeconds(hd, hdOut, "x264-fast-threads2")).toBe(
      Math.ceil(guessExportSeconds(hd, hdOut, "x264-crf-threads2")! / FASTER_X264_GAIN),
    );
    // The same floor as every guess: starting and finishing an export takes time whatever encodes it.
    expect(
      guessExportSeconds({ ...hd, durationSeconds: 0.01 }, hdOut, "chip-amd")!,
    ).toBeGreaterThanOrEqual(Math.ceil(10 / CHIP_CAUTIOUS_GAIN));
  });
});

describe("the estimate an export gets: measured when there is history, a guess when there is none", () => {
  const workload: RenderWorkload = {
    width: 1920,
    height: 1080,
    fps: 30,
    durationSeconds: 7200,
    visualClips: 14,
    captionClips: 2,
    audioClips: 1,
    peakVisualLayers: 1,
    peakMediaLayers: 1,
  };
  const output = { width: 1920, height: 1080, fps: 30 };
  const sample: ExportCalibration = {
    workload: { ...workload, durationSeconds: 100 },
    output,
    quality: "medium",
    engine: "partition-pipes-v1",
    revision: EXPORT_SPEED_REVISION,
    elapsedSeconds: 20,
    finalBytes: 1_000_000,
    memoryBytes: 1_000_000_000,
    temporaryBytes: null,
  };
  const estimate = (history: readonly ExportCalibration[], encoder?: ExportEncoder) =>
    estimateExport(workload, output, "medium", "partition-pipes-v1", history, encoder);

  it("trusts a comparable measurement over the guess, and does not call it a guess", () => {
    const measured = estimate([sample]);
    expect(measured.seconds).toBe(1440); // 20 s for 100 s of video, scaled to 7200 s
    expect(measured.secondsGuessed).toBeUndefined();
    expect(measured).toEqual(
      estimateExportFromHistory(workload, output, "medium", "partition-pipes-v1", [sample]),
    );
  });

  it("guesses the time, and only the time, when nothing comparable was measured", () => {
    const histories = [
      [],
      [{ ...sample, revision: EXPORT_SPEED_REVISION - 1 }],
      [{ ...sample, quality: "high" }],
    ];
    for (const history of histories) {
      const guessed = estimate(history);
      expect(guessed.seconds).toBe(guessExportSeconds(workload, output));
      expect(guessed.secondsGuessed).toBe(true);
      expect([guessed.memoryBytes, guessed.temporaryBytes, guessed.finalBytes]).toEqual([
        null,
        null,
        null,
      ]);
    }
  });

  // The time a person reads for the same exports (art-daddy/backlog#366): the estimate above, its time corrected by this PC's own exports. What
  // the app decides with stays the estimate above, number for number (review of art-daddy/artdaddy#303, F1 and F2).
  describe("the time a person reads", () => {
    const shown = (history: readonly ExportCalibration[], encoder?: ExportEncoder) =>
      shownEstimate(workload, output, "medium", "partition-pipes-v1", history, encoder);

    it("scales measurements of the same kind by the work the guess gives each, and keeps its sizes and memory", () => {
      // Three of its kind (FEW_EXPORTS), each ten seconds to start, then the length: 20 x 7210 / 110, where the decision scales by the
      // length alone (1440).
      const three = [sample, sample, sample];
      expect(shown(three)).toEqual({ ...estimate(three), seconds: 1311, basis: "same-kind" });
      // One is a rough guess (review of art-daddy/artdaddy#303, round 2, B2), and 20 s for 100 s is 5.5 times quicker than the guess
      // (7210), so it is held at a third of the guess (FEW_EXPORTS_REACH), where the decision says the one run is a measurement.
      expect(shown([sample])).toEqual({
        ...estimate([sample]),
        seconds: 2404,
        secondsGuessed: true,
        basis: "few-of-kind",
      });
    });

    it("is the guess at the pace of this PC's other exports, claims nothing else they measured, and the guess alone with none", () => {
      // Three exports at another quality, each 20 s for 100 s: none of them a measurement of this one, so the time is a rough guess at
      // their pace, held at a third of the guess (7210 / 3).
      const other = shown([1, 2, 3].map(() => ({ ...sample, quality: "high" })));
      expect(other).toMatchObject({ seconds: 2404, secondsGuessed: true, basis: "pc-scaled" });
      expect([other.memoryBytes, other.temporaryBytes, other.finalBytes]).toEqual([
        null,
        null,
        null,
      ]);
      for (const history of [[], [{ ...sample, revision: EXPORT_SPEED_REVISION - 1 }]])
        expect(shown(history)).toEqual({ ...estimate(history), basis: "guess" });
    });
  });

  it("stays unknown where it cannot guess", () => {
    expect(
      estimateExport(
        { ...workload, durationSeconds: 0 },
        output,
        "medium",
        "partition-pipes-v1",
        [],
        "chip-amd",
      ),
    ).toEqual({
      seconds: null,
      memoryBytes: null,
      temporaryBytes: null,
      finalBytes: null,
    });
  });

  // Phase 3, S4 (found by a journey): an encoder nothing was measured for yet used to be estimated from a fresh guess, which
  // ignored what this PC measured for the processor, so a ten-minute export read as "8 seconds" on the chip.
  describe("for an encoder nothing was measured for yet (the graphics chip, the faster setting)", () => {
    const measured = {
      ...sample,
      workload,
      elapsedSeconds: 600,
      engine: "file-sequence-v1" as const,
    };
    const one = (encoder: ExportEncoder, history: readonly ExportCalibration[]) =>
      estimateExport(workload, output, "medium", "file-sequence-v1", history, encoder);

    it("is what the processor measured, divided by the cautious gain, and says it is not a measurement of its own", () => {
      for (const chip of ["chip-amd", "chip-nvidia", "chip-intel"] as const) {
        const e = one(chip, [measured]);
        expect(e.seconds, chip).toBe(Math.ceil(600 / CHIP_CAUTIOUS_GAIN));
        expect(e.secondsGuessed, chip).toBe(true);
        // Nothing but the time is inferred: sizes and memory are not claimed for an encoder that has not run here.
        expect([e.memoryBytes, e.temporaryBytes, e.finalBytes]).toEqual([null, null, null]);
      }
      expect(one("x264-fast", [measured]).seconds).toBe(Math.ceil(600 / FASTER_X264_GAIN));
    });

    it("prefers the encoder's own measurement, and never the processor's when it has one", () => {
      const own = { ...measured, encoder: "chip-amd" as const, elapsedSeconds: 200 };
      const e = one("chip-amd", [measured, own]);
      expect(e.seconds).toBe(200);
      expect(e.secondsGuessed).toBeUndefined();
    });

    it("follows the processor's measurement of the same threading: the streamed 4K engine keeps its own", () => {
      const big = { ...workload, width: 3840, height: 2160 };
      const bigOut = { width: 3840, height: 2160, fps: 30 };
      const twoThreads = {
        ...measured,
        workload: big,
        output: bigOut,
        engine: "partition-pipes-v1" as const,
        encoder: "x264-crf-threads2" as const,
        elapsedSeconds: 900,
      };
      const e = estimateExport(
        big,
        bigOut,
        "medium",
        "partition-pipes-v1",
        [twoThreads],
        "chip-amd",
      );
      expect(e.seconds).toBe(Math.ceil(900 / CHIP_CAUTIOUS_GAIN));
      expect(
        estimateExport(
          big,
          bigOut,
          "medium",
          "partition-pipes-v1",
          [twoThreads],
          "x264-fast-threads2",
        ).seconds,
      ).toBe(Math.ceil(900 / FASTER_X264_GAIN));
    });

    it("reads the faster setting on the streamed engine from the processor's run on the threads it runs itself, never from the four-thread run (art-daddy/backlog#596)", () => {
      // The faster setting keeps one thread up to 1080p (four gained it nothing where it was measured); the normal setting runs four there.
      const { encoder } = finalEncoderPolicy(output, "partition-pipes-v1", "quality", {
        faster: true,
      });
      const run = (processor: ExportEncoder) => ({
        ...measured,
        engine: "partition-pipes-v1" as const,
        encoder: processor,
        elapsedSeconds: 500,
      });
      const faster = (history: readonly ExportCalibration[]) =>
        estimateExport(workload, output, "medium", "partition-pipes-v1", history, encoder);
      expect(faster([run("x264-crf")])).toMatchObject({
        seconds: Math.ceil(500 / FASTER_X264_GAIN),
        secondsGuessed: true,
      });
      // The normal setting on four threads is faster than on one: its time would promise the faster setting more than it gives.
      expect(faster([run("x264-crf-threads4")]).seconds).toBe(
        guessExportSeconds(workload, output, encoder),
      );
    });

    it("lets the time a person reads take a four-thread run's pace for the faster setting only carried by 1.65, the most one thread took longer in a measured pair (art-daddy/backlog#366)", () => {
      const { encoder } = finalEncoderPolicy(output, "partition-pipes-v1", "quality", {
        faster: true,
      });
      // Runs of the whole export at 5000 s, so what they say stays within the reach of a rough time from the faster setting's guess
      // (ceil(7210 / 2.1) = 3434, FEW_EXPORTS_REACH) and the carry is what moves it.
      const runs = (processor: ExportEncoder): ExportCalibration[] =>
        [1, 2, 3].map(() => ({
          ...measured,
          engine: "partition-pipes-v1" as const,
          encoder: processor,
          elapsedSeconds: 5000,
        }));
      const shown = (history: readonly ExportCalibration[]) =>
        shownEstimate(workload, output, "medium", "partition-pipes-v1", history, encoder);
      // 5000 x 1.65 / 2.1, so it never promises the faster setting what a run on its own threads would (5000 / 2.1).
      const fromFour = shown(runs("x264-crf-threads4"));
      expect(fromFour).toMatchObject({ seconds: 3929, secondsGuessed: true, basis: "pc-scaled" });
      expect(shown(runs("x264-crf"))).toMatchObject({ seconds: 2381, basis: "pc-scaled" });
      expect(fromFour.seconds!).toBeGreaterThanOrEqual(1.6 * shown(runs("x264-crf")).seconds!);
    });

    it("is the processor's guess divided by the gain, as before, when the processor has no measurement either", () => {
      expect(one("chip-amd", []).seconds).toBe(guessExportSeconds(workload, output, "chip-amd"));
      expect(one("chip-amd", []).secondsGuessed).toBe(true);
    });

    it("never reads slower than the processor it was inferred from, whatever was measured", () => {
      fc.assert(
        fc.property(
          fc.integer({ min: 1, max: 1_000_000 }),
          fc.constantFrom("chip-amd", "chip-nvidia", "chip-intel", "x264-fast" as const),
          (elapsedSeconds, encoder) => {
            const processor = one("x264-crf", [{ ...measured, elapsedSeconds }]).seconds!;
            const inferred = one(encoder, [{ ...measured, elapsedSeconds }]).seconds!;
            expect(inferred).toBeLessThanOrEqual(processor);
            expect(inferred).toBeGreaterThan(0);
          },
        ),
      );
    });
  });

  // Found by a journey (13 Dec 2026): since art-daddy/backlog#596 the normal setting's streamed final runs four threads and is remembered under
  // its own id, so the first such export on a PC that had exported the same project before read nothing and was told a guess from the size
  // ("about 25 min (a rough guess ...)") where it had been told what the PC measured.
  describe("for the normal setting on the streamed engine's four threads, before they ran on this PC (art-daddy/backlog#596)", () => {
    const fourThreads = (picture: { width: number; height: number }) =>
      finalEncoderPolicy(picture, "partition-pipes-v1").encoder;
    // The same export built frugal: the threads the final had before #596, one up to 1080p and two above.
    const before = (picture: { width: number; height: number }) =>
      finalEncoderPolicy(picture, "partition-pipes-v1", "quality", { frugal: true }).encoder;
    const run = (
      encoder: ExportEncoder,
      over: Partial<ExportCalibration> = {},
    ): ExportCalibration => ({ ...sample, encoder, temporaryBytes: 3_000_000, ...over });

    it("says what this PC measured for the same export on the threads it had before (four never took longer) and its sizes, never its memory", () => {
      expect([fourThreads(output), before(output)]).toEqual(["x264-crf-threads4", "x264-crf"]);
      const history = [run(before(output))];
      const then = estimate(history, before(output));
      expect(then.seconds).toBe(1440);
      expect(then.secondsGuessed).toBeUndefined();
      // Four threads hold more frames than one: a peak measured on fewer is not claimed for them.
      expect(estimate(history, fourThreads(output))).toEqual({ ...then, memoryBytes: null });
    });

    it("reads the two threads the final had at 4K", () => {
      const big = { ...workload, width: 3840, height: 2160 };
      const bigOut = { width: 3840, height: 2160, fps: 30 };
      const at4k = (history: readonly ExportCalibration[], encoder: ExportEncoder) =>
        estimateExport(big, bigOut, "medium", "partition-pipes-v1", history, encoder);
      expect([fourThreads(bigOut), before(bigOut)]).toEqual([
        "x264-crf-threads4",
        "x264-crf-threads2",
      ]);
      const history = [
        run("x264-crf-threads2", {
          workload: { ...big, durationSeconds: 100 },
          output: bigOut,
          elapsedSeconds: 45,
        }),
      ];
      expect(at4k(history, fourThreads(bigOut)).seconds).toBe(3240); // 45 s for 100 s, scaled to 7200 s
      expect(at4k(history, fourThreads(bigOut))).toEqual({
        ...at4k(history, before(bigOut)),
        memoryBytes: null,
      });
    });

    it("says its own measurement once it has one, and the run before only for a time a later export disproved", () => {
      const own = run(fourThreads(output), { elapsedSeconds: 12, memoryBytes: 1_400_000_000 });
      const history = [run(before(output)), own];
      expect(estimate(history, fourThreads(output))).toEqual(estimate([own], fourThreads(output)));
      expect(estimate(history, fourThreads(output))).toMatchObject({
        seconds: 864,
        memoryBytes: 1_400_000_000,
      });
      const disproved = estimate(
        [run(before(output)), { ...own, timing: "disproved" }],
        fourThreads(output),
      );
      expect(disproved).toMatchObject({ seconds: 1440, memoryBytes: 1_400_000_000 });
      expect(disproved.secondsGuessed).toBeUndefined();
    });

    it("never the other way: an export built frugal is not estimated from a four-thread run, which was faster", () => {
      const frugal = estimate([run(fourThreads(output), { elapsedSeconds: 12 })], before(output));
      expect(frugal.seconds).toBe(guessExportSeconds(workload, output));
      expect(frugal.secondsGuessed).toBe(true);
    });

    it("gives the time a person reads from the same runs, each scaled by the guess's work and never its memory (art-daddy/backlog#366)", () => {
      const shown = (history: readonly ExportCalibration[], encoder: ExportEncoder) =>
        shownEstimate(workload, output, "medium", "partition-pipes-v1", history, encoder);
      const three = (one: ExportCalibration) => [one, one, one];
      // Three runs of its kind, 20 s for 100 s, scaled by the guess's work, ten seconds to start and then the length: 20 x 7210 / 110.
      const then = shown(three(run(before(output))), before(output));
      expect(then).toMatchObject({ seconds: 1311, basis: "same-kind" });
      expect(then.secondsGuessed).toBeUndefined();
      // For the four threads they are runs of another kind: a rough guess at their pace, never their memory, and as they are 5.5 times
      // quicker than the guess, held at a third of it (7210 / 3, FEW_EXPORTS_REACH).
      expect(shown(three(run(before(output))), fourThreads(output))).toEqual({
        ...then,
        memoryBytes: null,
        seconds: 2404,
        secondsGuessed: true,
        basis: "pc-scaled",
      });
      // At 4K, the guess's work is four times 1080p30's pixels: 300 x 28810 / 410, within the reach of the guess (28810).
      const big = { ...workload, width: 3840, height: 2160 };
      const bigOut = { width: 3840, height: 2160, fps: 30 };
      const at4k = [
        run("x264-crf-threads2", {
          workload: { ...big, durationSeconds: 100 },
          output: bigOut,
          elapsedSeconds: 300,
        }),
      ];
      expect(
        shownEstimate(big, bigOut, "medium", "partition-pipes-v1", at4k, fourThreads(bigOut)),
      ).toMatchObject({ seconds: 21081, secondsGuessed: true, basis: "pc-scaled" });
      // Its own runs once it has them, sure from three (12 x 7210 / 110) and a rough guess from one, and the run before only where a
      // later export disproved its own.
      const own = run(fourThreads(output), { elapsedSeconds: 12, memoryBytes: 1_400_000_000 });
      expect(shown([run(before(output)), ...three(own)], fourThreads(output))).toMatchObject({
        seconds: 787,
        memoryBytes: 1_400_000_000,
        basis: "same-kind",
      });
      expect(shown([run(before(output)), own], fourThreads(output))).toMatchObject({
        seconds: 2404,
        secondsGuessed: true,
        basis: "few-of-kind",
      });
      expect(
        shown([run(before(output)), { ...own, timing: "disproved" }], fourThreads(output)),
      ).toMatchObject({
        seconds: 2404,
        memoryBytes: 1_400_000_000,
        secondsGuessed: true,
        basis: "pc-scaled",
      });
    });

    it("never the other way for the time a person reads: a four-thread run's pace is carried by 1.65 to an export built frugal (art-daddy/backlog#366)", () => {
      // Runs of 61 s for 100 s, so what they say stays within the reach of a rough time from the guess (7210, FEW_EXPORTS_REACH) and
      // the carry is what moves it.
      const runs = (encoder: ExportEncoder) =>
        [1, 2, 3].map(() => run(encoder, { elapsedSeconds: 61 }));
      const shown = (history: readonly ExportCalibration[]) =>
        shownEstimate(workload, output, "medium", "partition-pipes-v1", history, before(output));
      // No measurement of its own: a rough guess at the four-thread runs' pace times the most one thread took longer in a measured
      // pair, 61 x 1.65 x 7210 / 110, so never less than 1.6 times what the same runs on its own threads say (61 x 7210 / 110).
      const frugal = shown(runs(fourThreads(output)));
      expect(frugal).toMatchObject({ seconds: 6598, secondsGuessed: true, basis: "pc-scaled" });
      expect(shown(runs(before(output)))).toMatchObject({ seconds: 3999, basis: "same-kind" });
      expect(frugal.seconds!).toBeGreaterThanOrEqual(1.6 * shown(runs(before(output))).seconds!);
    });
  });
});

// The engine rule moved into one function (the planner and the export dialog both read it). The planner's
// old inline rule is frozen here, word for word, so the move is proven to change nothing for the processor;
// the graphics chip lifts only its picture term, and only for a project of few clips that the streamed engine draws in one
// part (art-daddy/backlog#474, fix 2).
describe("one rule for what leaves the one-pass encoder", () => {
  const legacy = (
    w: { width: number; height: number; peakVisualLayers: number; peakMediaLayers: number },
    c: { width: number; height: number },
  ) =>
    w.peakVisualLayers > 4 ||
    (w.width * w.height > 1920 * 1080 && w.peakMediaLayers > 1) ||
    exceedsFileSequencePicture(c);

  it("answers exactly as the planner's own rule did, for every project shape, when the processor encodes", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 2, max: 8192 }),
        fc.integer({ min: 2, max: 8192 }),
        fc.integer({ min: 0, max: 12 }),
        fc.integer({ min: 0, max: 12 }),
        fc.integer({ min: 0, max: 40 }),
        fc.integer({ min: -1, max: 1 }),
        fc.integer({ min: 1, max: 40_000 }),
        fc.constantFrom(1, 23.976, 24, 25, 29.97, 30, 50, 59.94, 60),
        (width, height, visual, media, clips, nudge, frames, fps) => {
          const workload = {
            width,
            height,
            peakVisualLayers: visual,
            peakMediaLayers: media,
            visualClips: clips,
            durationSeconds: frames / fps,
            fps,
          };
          const composite = { width: width + nudge, height };
          // The length decides nothing for the processor.
          expect(exceedsOnePass(workload, composite, "processor")).toBe(
            legacy(workload, composite),
          );
        },
      ),
      { numRuns: 500 },
    );
  });

  it("lets the picture decide nothing when the graphics chip encodes a project of few clips the streamed engine draws in one part at a whole frame rate, and everything it did otherwise; never streamed where the processor is not", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 2, max: 8192 }),
        fc.integer({ min: 2, max: 8192 }),
        fc.integer({ min: 0, max: 12 }),
        fc.integer({ min: 0, max: 12 }),
        fc.integer({ min: 0, max: 40 }),
        fc.integer({ min: -1, max: 1 }),
        fc.integer({ min: 1, max: 8_000 }),
        fc.constantFrom(1, 23.976, 24, 25, 29.97, 30, 50, 59.94, 60),
        (width, height, visual, media, clips, nudge, frames, fps) => {
          const workload = {
            width,
            height,
            peakVisualLayers: visual,
            peakMediaLayers: media,
            visualClips: clips,
            durationSeconds: frames / fps,
            fps,
          };
          const composite = { width: width + nudge, height };
          const onChip = exceedsOnePass(workload, composite, "chip");
          // One part: the streamed engine cuts a span of more than a minute of its whole frames a second (render.ts `segmentedRenderPlan`).
          const onePart = frames <= Math.trunc(fps) * 60;
          // Few clips in one part at a whole rate: the layers alone (the old rule asked of a picture that fits one pass). Otherwise: the
          // old rule itself.
          expect(onChip).toBe(
            clips <= CHIP_ONE_PASS_MAX_CLIPS && onePart && Number.isInteger(fps)
              ? legacy(workload, { width: 2, height: 2 })
              : legacy(workload, composite),
          );
          if (onChip) expect(exceedsOnePass(workload, composite, "processor")).toBe(true);
          if (!exceedsFileSequencePicture(composite))
            expect(onChip).toBe(exceedsOnePass(workload, composite, "processor"));
        },
      ),
      { numRuns: 500 },
    );
  });

  it("pins the edges: five layers, more than one layer above 1080p, a picture over 2560x1440 for the processor, and for the chip past eight clips or one streamed part, or at a rate that is not whole", () => {
    const plain = {
      width: 1920,
      height: 1080,
      peakVisualLayers: 4,
      peakMediaLayers: 4,
      visualClips: 40,
      durationSeconds: 600,
      fps: 30,
    };
    for (const encoder of ["processor", "chip"] as const) {
      expect(exceedsOnePass(plain, plain, encoder)).toBe(false);
      expect(exceedsOnePass({ ...plain, peakVisualLayers: 5 }, plain, encoder)).toBe(true);
      // 1080x1920 has the pixels of 1920x1080 (not above them): a vertical canvas is no heavier.
      expect(
        exceedsOnePass({ ...plain, width: 1080, height: 1920, peakMediaLayers: 3 }, plain, encoder),
      ).toBe(false);
      expect(
        exceedsOnePass({ ...plain, width: 2560, height: 1440, peakMediaLayers: 1 }, plain, encoder),
      ).toBe(false);
      expect(
        exceedsOnePass({ ...plain, width: 2560, height: 1440, peakMediaLayers: 2 }, plain, encoder),
      ).toBe(true);
    }
    const uhd = { width: 3840, height: 2160 };
    const cut = {
      ...uhd,
      peakVisualLayers: 1,
      peakMediaLayers: 1,
      visualClips: 1,
      durationSeconds: 30,
      fps: 30,
    };
    expect(exceedsOnePass(plain, uhd, "processor")).toBe(true);
    expect(exceedsOnePass(cut, uhd, "processor")).toBe(true);
    // A 4K cut with a caption over it, on the chip: one pass; a crossfade (two media layers) or five layers: streamed.
    expect(exceedsOnePass({ ...cut, peakVisualLayers: 2 }, uhd, "chip")).toBe(false);
    expect(exceedsOnePass({ ...cut, peakMediaLayers: 2, peakVisualLayers: 2 }, uhd, "chip")).toBe(
      true,
    );
    expect(exceedsOnePass({ ...cut, peakVisualLayers: 5 }, uhd, "chip")).toBe(true);
    expect(exceedsOnePass(cut, { width: 7680, height: 4320 }, "chip")).toBe(false);
    // Eight 4K cuts on the chip: one pass; a ninth: streamed, as the processor's (one command opens every input at once).
    expect(exceedsOnePass({ ...cut, visualClips: 8 }, uhd, "chip")).toBe(false);
    expect(exceedsOnePass({ ...cut, visualClips: 9 }, uhd, "chip")).toBe(true);
    // A minute of frames on the chip: one part of the streamed engine, so one pass; a frame more: two parts, streamed.
    expect(exceedsOnePass({ ...cut, durationSeconds: 60 }, uhd, "chip")).toBe(false);
    expect(exceedsOnePass({ ...cut, durationSeconds: 1801 / 30 }, uhd, "chip")).toBe(true);
    expect(exceedsOnePass({ ...cut, durationSeconds: 62 }, uhd, "chip")).toBe(true);
    // At a rate that is not whole the streamed engine's window of the timeline is its own count of frames: streamed on the chip, however
    // short (a second of 29.97 or 59.94: the narrow check's projects); the same frames at the whole rate are one pass.
    expect(exceedsOnePass({ ...cut, fps: 29.97, durationSeconds: 30 / 29.97 }, uhd, "chip")).toBe(
      true,
    );
    expect(exceedsOnePass({ ...cut, fps: 59.94, durationSeconds: 60 / 59.94 }, uhd, "chip")).toBe(
      true,
    );
    expect(exceedsOnePass({ ...cut, fps: 30, durationSeconds: 1 }, uhd, "chip")).toBe(false);
    expect(exceedsOnePass({ ...cut, fps: 60, durationSeconds: 1 }, uhd, "chip")).toBe(false);
    // A length that is not a number is not one part.
    expect(exceedsOnePass({ ...cut, durationSeconds: Number.NaN }, uhd, "chip")).toBe(true);
    // At or below 2560x1440 the clips decide nothing for either encoder.
    expect(exceedsOnePass({ ...cut, visualClips: 40 }, { width: 2560, height: 1440 }, "chip")).toBe(
      false,
    );
  });
});

describe("the encoder the engine rule is decided for", () => {
  const uhd30 = { width: 3840, height: 2160, fps: 30 };
  it("is the graphics chip only for Fast with a chip named, on a picture one of the chip's size classes stands for", () => {
    expect(finalEncoderKind(uhd30, "fast", { chip: "amd" })).toBe("chip");
    expect(finalEncoderKind({ ...uhd30, fps: 60 }, "fast", { chip: "nvidia" })).toBe("chip");
    expect(
      finalEncoderKind({ width: 1920, height: 1080, fps: 30 }, "fast", { chip: "intel" }),
    ).toBe("chip");
    // Full quality, a Fast request with no chip, and no request at all: the processor.
    expect(finalEncoderKind(uhd30, "quality", { chip: "amd" })).toBe("processor");
    expect(finalEncoderKind(uhd30, "fast", {})).toBe("processor");
    expect(finalEncoderKind(uhd30, "fast", { chip: null })).toBe("processor");
    expect(finalEncoderKind(uhd30, undefined, { chip: "amd" })).toBe("processor");
    // A picture no size class stands for (8K, 4K at 120 frames, a broken size) is never the chip's: the processor's, and above 4096 x 4096
    // the processor's large picture, which x264 encodes on one thread looking at most 10 frames ahead on either engine.
    expect(finalEncoderKind({ width: 7680, height: 4320, fps: 30 }, "fast", { chip: "amd" })).toBe(
      "processor-large",
    );
    expect(finalEncoderKind({ ...uhd30, fps: 120 }, "fast", { chip: "amd" })).toBe("processor");
    expect(finalEncoderKind({ ...uhd30, fps: Number.NaN }, "fast", { chip: "amd" })).toBe(
      "processor",
    );
  });

  it("is the processor's large picture exactly above 4096 x 4096 wherever the chip does not encode, and the engine rule reads it as the chip's only for a composite that large (art-daddy/backlog#599)", () => {
    for (const mode of ["quality", "fast", undefined] as const) {
      expect(finalEncoderKind({ width: 4096, height: 4096, fps: 30 }, mode)).toBe("processor");
      expect(finalEncoderKind({ width: 4098, height: 4096, fps: 30 }, mode)).toBe(
        "processor-large",
      );
      expect(finalEncoderKind({ width: 4096, height: 4098, fps: 30 }, mode)).toBe(
        "processor-large",
      );
      expect(finalEncoderKind({ width: 8192, height: 4096, fps: 60 }, mode)).toBe(
        "processor-large",
      );
    }
    // One minute of one 8K clip at 30 frames a second: one part, a whole rate, one picture at a time.
    const eightK: RenderWorkload = {
      width: 7680,
      height: 4320,
      fps: 30,
      durationSeconds: 60,
      visualClips: 1,
      captionClips: 0,
      audioClips: 1,
      peakVisualLayers: 1,
      peakMediaLayers: 1,
    };
    const composite = { width: 7680, height: 4320 };
    expect(exceedsOnePass(eightK, composite, "processor-large")).toBe(false);
    expect(exceedsOnePass(eightK, composite, "processor")).toBe(true);
    // Never delivered larger than it is drawn, so a composite at or below the bound reads it as the processor's.
    expect(exceedsOnePass(eightK, { width: 4096, height: 4096 }, "processor-large")).toBe(true);
    expect(exceedsOnePass(eightK, { width: 3840, height: 2160 }, "processor-large")).toBe(true);
    // The chip's limits: more clips than one command opens at once, two parts, a rate that is not whole, two pictures at once, five layers.
    for (const [why, workload] of [
      ["nine clips", { ...eightK, visualClips: CHIP_ONE_PASS_MAX_CLIPS + 1 }],
      ["two parts", { ...eightK, durationSeconds: STREAMED_PART_SECONDS + 1 }],
      ["29.97 frames a second", { ...eightK, fps: 29.97 }],
      ["two pictures at once", { ...eightK, peakMediaLayers: 2, peakVisualLayers: 2 }],
      ["five layers", { ...eightK, peakVisualLayers: 5 }],
    ] as const)
      expect(exceedsOnePass(workload, composite, "processor-large"), why).toBe(true);
  });

  it("says the chip exactly where the encoder policy runs the chip, inside the size classes", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 2, max: 8192 }),
        fc.integer({ min: 2, max: 8192 }),
        fc.constantFrom(24, 25, 30, 50, 60, 120),
        fc.constantFrom("quality", "fast", undefined),
        fc.constantFrom("amd", "nvidia", "intel", null, undefined),
        fc.constantFrom("file-sequence-v1", "partition-pipes-v1"),
        (width, height, fps, mode, chip, engine) => {
          const output = { width, height, fps };
          const policy = finalEncoderPolicy(output, engine as never, mode as never, { chip });
          const kind = finalEncoderKind(output, mode as never, { chip });
          if (kind === "chip") expect(policy.encoder.startsWith("chip-")).toBe(true);
          if (!policy.encoder.startsWith("chip-"))
            expect(kind).toBe(width * height > 4096 * 4096 ? "processor-large" : "processor");
          if (sizeClassOf(width, height, fps) !== null)
            expect(kind === "chip").toBe(policy.encoder.startsWith("chip-"));
        },
      ),
      { numRuns: 400 },
    );
  });
});

describe("what the export dialog says before the click", () => {
  const project: RenderWorkload = {
    width: 1920,
    height: 1080,
    fps: 30,
    durationSeconds: 120,
    visualClips: 6,
    captionClips: 1,
    audioClips: 1,
    peakVisualLayers: 2,
    peakMediaLayers: 2,
  };
  const settings = { resolution: "source", quality: "medium", fps: null, mode: "quality" } as const;
  const measuredSample = (over: Partial<ExportCalibration> = {}): ExportCalibration => ({
    workload: project,
    output: { width: 1920, height: 1080, fps: 30 },
    quality: "medium",
    engine: "file-sequence-v1",
    encoder: "x264-crf",
    revision: EXPORT_SPEED_REVISION,
    elapsedSeconds: 150,
    finalBytes: 48_000_000,
    memoryBytes: 1_000_000_000,
    temporaryBytes: null,
    ...over,
  });

  // Three of exactly its kind make its time sure (FEW_EXPORTS); with fewer the line a person reads is a rough guess, while the app decides
  // with the same runs as measurements, as before (review of art-daddy/artdaddy#303, round 2, B2).
  const three = (sample: ExportCalibration): ExportCalibration[] => [sample, sample, sample];

  it("gives the measured time and file size of earlier exports like this one, and calls the time sure only from three of them", () => {
    expect(estimateForDialog(project, settings, three(measuredSample()))).toEqual({
      seconds: 150,
      guessed: false,
      finalBytes: 48_000_000,
      basis: "same-kind",
    });
    expect(estimateForDialog(project, settings, [measuredSample()])).toEqual({
      seconds: 150,
      guessed: true,
      finalBytes: 48_000_000,
      basis: "few-of-kind",
    });
    expect(decisionForDialog(project, settings, [measuredSample()])).toEqual({
      seconds: 150,
      guessed: false,
      finalBytes: 48_000_000,
      basis: "same-kind",
    });
  });

  it("guesses the time (and only the time) when nothing like it has run here", () => {
    const shown = estimateForDialog(project, settings, []);
    expect(shown.guessed).toBe(true);
    expect(shown.seconds).toBeGreaterThan(0);
    expect(shown.finalBytes).toBeNull();
  });

  it("follows the settings: a smaller picture, quality or frame rate matches a different measurement", () => {
    const small = measuredSample({
      output: { width: 1280, height: 720, fps: 30 },
      elapsedSeconds: 70,
    });
    expect(estimateForDialog(project, { ...settings, resolution: "720p" }, [small]).seconds).toBe(
      70,
    );
    // The same history says nothing about the full-size export: that one is guessed.
    expect(estimateForDialog(project, settings, [small]).guessed).toBe(true);
    const high = measuredSample({ quality: "high", elapsedSeconds: 210 });
    expect(estimateForDialog(project, { ...settings, quality: "high" }, [high]).seconds).toBe(210);
    expect(estimateForDialog(project, settings, [high]).guessed).toBe(true);
    const slow = measuredSample({
      output: { width: 1920, height: 1080, fps: 60 },
      elapsedSeconds: 300,
    });
    expect(estimateForDialog(project, { ...settings, fps: 60 }, [slow]).seconds).toBe(300);
  });

  it("looks for the measurement of the engine and encoder the planner would choose", () => {
    // Five layers: the streamed engine, whose final encoder runs on four threads up to DCI 4K (art-daddy/backlog#596).
    const heavy: RenderWorkload = { ...project, peakVisualLayers: 5 };
    const streamed = measuredSample({
      workload: heavy,
      engine: "partition-pipes-v1",
      encoder: "x264-crf-threads4",
      elapsedSeconds: 400,
    });
    expect(estimateForDialog(heavy, settings, three(streamed))).toMatchObject({
      seconds: 400,
      guessed: false,
    });
    // A measurement from the other engine is not this export's measurement.
    expect(
      estimateForDialog(heavy, settings, [{ ...streamed, engine: "file-sequence-v1" }]).guessed,
    ).toBe(true);
    // Until four threads have run here, the one-thread encoder the streamed engine ran at 1080p before speaks for them (it was never
    // faster): the app decides with its time as a measurement, and the person reads it as a rough guess from this PC's other exports.
    const before = three({ ...streamed, encoder: "x264-crf" });
    expect(decisionForDialog(heavy, settings, before)).toEqual({
      seconds: 400,
      guessed: false,
      finalBytes: 48_000_000,
      basis: "same-kind",
    });
    expect(estimateForDialog(heavy, settings, before)).toEqual({
      seconds: 400,
      guessed: true,
      finalBytes: 48_000_000,
      basis: "pc-scaled",
    });
    // At 4K the streamed engine's encoder is the four-thread one too, and the two-thread one it ran there before speaks for it the same
    // way; a one-thread run is none the streamed engine made at 4K.
    const big: RenderWorkload = { ...heavy, width: 3840, height: 2160 };
    const bigSample = measuredSample({
      workload: big,
      output: { width: 3840, height: 2160, fps: 30 },
      engine: "partition-pipes-v1",
      encoder: "x264-crf-threads4",
      elapsedSeconds: 900,
    });
    expect(estimateForDialog(big, settings, three(bigSample))).toMatchObject({
      seconds: 900,
      guessed: false,
    });
    const twoThreads = [{ ...bigSample, encoder: "x264-crf-threads2" as const }];
    expect(decisionForDialog(big, settings, twoThreads)).toMatchObject({
      seconds: 900,
      guessed: false,
    });
    expect(estimateForDialog(big, settings, twoThreads)).toMatchObject({
      seconds: 900,
      guessed: true,
      basis: "pc-scaled",
    });
    expect(estimateForDialog(big, settings, [{ ...bigSample, encoder: "x264-crf" }]).guessed).toBe(
      true,
    );
    expect(decisionForDialog(big, settings, [{ ...bigSample, encoder: "x264-crf" }]).guessed).toBe(
      true,
    );
  });

  it("assumes one pass for a picture above 1440p that the graphics chip encodes, and the streamed engine where the processor does (art-daddy/backlog#474)", () => {
    // A minute of 4K cuts: one part of the streamed engine.
    const cut: RenderWorkload = {
      ...project,
      width: 3840,
      height: 2160,
      durationSeconds: 60,
      peakVisualLayers: 1,
      peakMediaLayers: 1,
    };
    const output = { width: 3840, height: 2160, fps: 30 };
    const fast = { ...settings, mode: "fast" } as const;
    const onePass = measuredSample({
      workload: cut,
      output,
      engine: "file-sequence-v1",
      encoder: "chip-amd",
      elapsedSeconds: 45,
    });
    const streamed = { ...onePass, engine: "partition-pipes-v1" as const, elapsedSeconds: 110 };
    expect(
      estimateForDialog(cut, fast, [streamed, ...three(onePass)], { chip: "amd" }),
    ).toMatchObject({
      seconds: 45,
      guessed: false,
    });
    expect(decisionForDialog(cut, fast, [streamed, onePass], { chip: "amd" })).toMatchObject({
      seconds: 45,
      guessed: false,
    });
    // A measurement of the streamed engine is not this export's measurement any more.
    expect(estimateForDialog(cut, fast, [streamed], { chip: "amd" }).guessed).toBe(true);
    // The processor keeps the streamed engine and its four-thread encoder at 4K (art-daddy/backlog#596).
    const x264 = measuredSample({
      workload: cut,
      output,
      engine: "partition-pipes-v1",
      encoder: "x264-crf-threads4",
      elapsedSeconds: 260,
    });
    const x264OnePass = {
      ...x264,
      engine: "file-sequence-v1" as const,
      encoder: "x264-crf" as const,
    };
    expect(estimateForDialog(cut, settings, [x264OnePass, ...three(x264)])).toMatchObject({
      seconds: 260,
      guessed: false,
    });
    // Two media layers at once (a crossfade) stream on the chip too.
    const fade: RenderWorkload = { ...cut, peakMediaLayers: 2, peakVisualLayers: 2 };
    expect(
      estimateForDialog(fade, fast, three({ ...streamed, workload: fade }), { chip: "amd" }),
    ).toMatchObject({ seconds: 110, guessed: false });
    // A chip named for a picture none of its size classes stands for is the processor's. Above 4096x4096 x264 runs on one thread looking at
    // most 10 frames ahead on either engine (art-daddy/backlog#599), so an export the streamed engine would draw in one part is drawn in one
    // command: its measurement is the one read, the chip's first estimate inferred from it.
    const big: RenderWorkload = { ...cut, width: 7680, height: 4320 };
    const bigOut = { width: 7680, height: 4320, fps: 30 };
    const bigX264 = {
      ...x264OnePass,
      workload: big,
      output: bigOut,
      elapsedSeconds: 700,
    };
    expect(estimateForDialog(big, fast, [bigX264], { chip: "amd" })).toMatchObject({
      seconds: Math.ceil(700 / CHIP_CAUTIOUS_GAIN),
      guessed: true,
    });
    // A measurement of the streamed engine is no measurement of it any more, nor one of the two-thread final it had before that: the app
    // decides as if this PC had measured nothing, as before, and what a person reads is a guess, the guess from its size at the pace this
    // PC kept (art-daddy/backlog#366), claiming no file size.
    for (const other of [
      { ...bigX264, engine: "partition-pipes-v1" as const },
      { ...bigX264, engine: "partition-pipes-v1" as const, encoder: "x264-crf-threads2" as const },
    ]) {
      expect(decisionForDialog(big, fast, [other], { chip: "amd" })).toEqual(
        decisionForDialog(big, fast, [], { chip: "amd" }),
      );
      expect(estimateForDialog(big, fast, [other], { chip: "amd" })).toMatchObject({
        guessed: true,
        basis: "pc-scaled",
        finalBytes: null,
      });
    }
    // Two minutes of it: the streamed engine draws it in two parts, so it keeps the streamed engine, and its one-thread final's measurement.
    const bigLong: RenderWorkload = { ...big, durationSeconds: 120 };
    expect(
      estimateForDialog(
        bigLong,
        fast,
        [
          { ...bigX264, workload: bigLong, elapsedSeconds: 300 },
          { ...bigX264, workload: bigLong, engine: "partition-pipes-v1", elapsedSeconds: 1500 },
        ],
        { chip: "amd" },
      ),
    ).toMatchObject({ seconds: Math.ceil(1500 / CHIP_CAUTIOUS_GAIN), guessed: true });
    // Two minutes: the streamed engine draws it in two parts, so the chip does not take it in one pass (one command drawing two parts' sources is
    // not always their pictures), and the AMD chip draws those parts in segments (exportSegments.ts): the dialog reads segmented runs, not one
    // pass's and not the streamed engine's (review of #170, S4).
    const long: RenderWorkload = { ...cut, durationSeconds: 120 };
    const segmented = {
      ...onePass,
      workload: long,
      engine: "segments-v1" as const,
      elapsedSeconds: 80,
    };
    expect(
      estimateForDialog(
        long,
        fast,
        [{ ...streamed, workload: long }, { ...onePass, workload: long }, ...three(segmented)],
        { chip: "amd" },
      ),
    ).toMatchObject({ seconds: 80, guessed: false });
    // With no segmented run on this PC it reads the streamed export it replaces (its time; never one pass's measurement): the app as a
    // measurement, and the person as a rough guess, as it is another kind of export (review of art-daddy/artdaddy#303, round 2, B2).
    const replaced = [...three({ ...streamed, workload: long }), { ...onePass, workload: long }];
    expect(decisionForDialog(long, fast, replaced, { chip: "amd" })).toMatchObject({
      seconds: 110,
      guessed: false,
    });
    expect(estimateForDialog(long, fast, replaced, { chip: "amd" })).toMatchObject({
      seconds: 110,
      guessed: true,
      basis: "pc-scaled",
    });
    expect(
      estimateForDialog(long, fast, [{ ...onePass, workload: long }], { chip: "amd" }).guessed,
    ).toBe(true);
    // On a chip whose joins were not measured (NVIDIA), it keeps the streamed engine: its measurement.
    expect(
      estimateForDialog(
        long,
        fast,
        [
          ...three({ ...streamed, workload: long, encoder: "chip-nvidia" }),
          { ...onePass, workload: long, encoder: "chip-nvidia" },
          { ...segmented, encoder: "chip-nvidia" },
        ],
        { chip: "nvidia" },
      ),
    ).toMatchObject({ seconds: 110, guessed: false });
    // Nine clips on the chip keep the streamed engine (one command would open every input at once): its measurement, not one pass's.
    const nine: RenderWorkload = { ...cut, visualClips: CHIP_ONE_PASS_MAX_CLIPS + 1 };
    expect(
      estimateForDialog(
        nine,
        fast,
        [...three({ ...streamed, workload: nine }), { ...onePass, workload: nine }],
        { chip: "amd" },
      ),
    ).toMatchObject({ seconds: 110, guessed: false });
  });

  it("tells Fast from Full only where there is a chip to run Fast on, and then guesses it cautiously", () => {
    const full = estimateForDialog(project, settings, []);
    // No chip named: Fast is the processor's, exactly as Full is.
    expect(estimateForDialog(project, { ...settings, mode: "fast" }, [])).toEqual(full);
    const fast = estimateForDialog(project, { ...settings, mode: "fast" }, [], { chip: "amd" });
    expect(fast.guessed).toBe(true);
    expect(fast.seconds!).toBeLessThan(full.seconds!);
    // Its own measurement, once there is one, is what it says; the processor's history says nothing about it.
    const measured = measuredSample({
      encoder: "chip-amd",
      elapsedSeconds: 33,
      finalBytes: 9_000_000,
    });
    expect(
      estimateForDialog(project, { ...settings, mode: "fast" }, three(measured), { chip: "amd" }),
    ).toMatchObject({ seconds: 33, guessed: false, finalBytes: 9_000_000 });
    expect(estimateForDialog(project, settings, [measured]).guessed).toBe(true);
    // The faster setting is estimated under its own history too.
    const faster = estimateForDialog(project, settings, [], { faster: true });
    expect(faster.seconds!).toBeLessThan(full.seconds!);
  });

  it("never throws and never returns a negative or non-finite figure, whatever the project is", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 20_000 }),
        fc.integer({ min: 0, max: 20_000 }),
        fc.double({ min: -1, max: 1e6, noNaN: false }),
        fc.double({ min: -1, max: 400, noNaN: false }),
        fc.constantFrom("source", "2160p", "1440p", "1080p", "720p", "480p"),
        fc.constantFrom("high", "medium", "low"),
        fc.constantFrom(null, 24, 30, 60, 500),
        fc.constantFrom("quality", "fast"),
        (width, height, seconds, fps, resolution, quality, rate, mode) => {
          const odd: RenderWorkload = { ...project, width, height, fps, durationSeconds: seconds };
          const shown = estimateForDialog(
            odd,
            { resolution, quality, fps: rate, mode } as never,
            [],
          );
          for (const figure of [shown.seconds, shown.finalBytes])
            if (figure !== null) expect(Number.isFinite(figure) && figure >= 0).toBe(true);
        },
      ),
      { numRuns: 300 },
    );
  });
});

describe("how a time and a size are put to the person", () => {
  it("rounds to what a person plans around, never claims more than it knows", () => {
    expect(describeExportTime(0)).toBe("under a minute");
    expect(describeExportTime(44)).toBe("under a minute");
    expect(describeExportTime(45)).toBe("about 1 min");
    expect(describeExportTime(150)).toBe("about 3 min");
    expect(describeExportTime(59 * 60)).toBe("about 59 min");
    expect(describeExportTime(60 * 60)).toBe("about 1 h");
    expect(describeExportTime(80 * 60)).toBe("about 1 h 20 min");
    expect(describeExportTime(null)).toBe("");
    expect(describeExportTime(Number.NaN)).toBe("");
    expect(describeExportTime(-3)).toBe("");
    expect(describeExportSize(48_000_000)).toBe("about 48 MB");
    expect(describeExportSize(1_400_000_000)).toBe("about 1.4 GB");
    expect(describeExportSize(25_000_000_000)).toBe("about 25 GB");
    expect(describeExportSize(10)).toBe("about 1 MB");
    expect(describeExportSize(0)).toBe("");
    expect(describeExportSize(null)).toBe("");
  });

  it("is monotone: a longer export is never described as shorter", () => {
    const rank = (seconds: number) => {
      const text = describeExportTime(seconds);
      if (text === "under a minute") return 0;
      const hours = /(\d+) h/.exec(text);
      const minutes = /(\d+) min/.exec(text);
      return (hours ? Number(hours[1]) * 60 : 0) + (minutes ? Number(minutes[1]) : 0);
    };
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 400_000 }),
        fc.integer({ min: 0, max: 5_000 }),
        (a, extra) => {
          expect(rank(a + extra)).toBeGreaterThanOrEqual(rank(a));
        },
      ),
      { numRuns: 400 },
    );
  });
});

describe("what an export is expected to take, as a fact", () => {
  const project: RenderWorkload = {
    width: 1920,
    height: 1080,
    fps: 30,
    durationSeconds: 120,
    visualClips: 6,
    captionClips: 1,
    audioClips: 1,
    peakVisualLayers: 2,
    peakMediaLayers: 2,
  };
  const output = { width: 1920, height: 1080, fps: 30 };

  it("is the time, whether it is a guess, and the size; and nothing when there is no time to say", () => {
    expect(expectationOf({ seconds: 252, secondsGuessed: false, finalBytes: 48_000_000 })).toEqual({
      seconds: 252,
      guessed: false,
      finalBytes: 48_000_000,
    });
    expect(expectationOf({ seconds: 40, secondsGuessed: true, finalBytes: null })).toEqual({
      seconds: 40,
      guessed: true,
      finalBytes: null,
    });
    expect(expectationOf({ seconds: 40, finalBytes: null })?.guessed).toBe(false);
    for (const seconds of [null, Number.NaN, Number.POSITIVE_INFINITY, -1])
      expect(expectationOf({ seconds, finalBytes: 10 })).toBeNull();
  });

  it("never carries a size that cannot be one", () => {
    for (const finalBytes of [Number.NaN, -5, Number.POSITIVE_INFINITY])
      expect(expectationOf({ seconds: 10, finalBytes })?.finalBytes).toBeNull();
  });

  // The one number: what the dialog says before the click and what the export is later said to expect
  // must be the same estimate of the same export, or the card contradicts the dialog it was started from.
  it("is the same estimate the dialog gave for the same export, measured or guessed", () => {
    const settings = {
      resolution: "source",
      quality: "medium",
      fps: null,
      mode: "quality",
    } as const;
    const measured: ExportCalibration = {
      workload: project,
      output,
      quality: "medium",
      engine: "file-sequence-v1",
      encoder: "x264-crf",
      revision: EXPORT_SPEED_REVISION,
      elapsedSeconds: 150,
      finalBytes: 48_000_000,
      memoryBytes: null,
      temporaryBytes: null,
    };
    // What the card and the assistant expect is the shown estimate, the dialog's line; what the app decides with is the decision estimate,
    // the encoder choice's (art-daddy/backlog#366; review of art-daddy/artdaddy#303, F1 and F2).
    for (const history of [
      [measured, measured, measured],
      [measured],
      [],
      [{ ...measured, quality: "high" }],
    ]) {
      const read = (by: typeof estimateExport) =>
        by(project, output, "medium", "file-sequence-v1", history, "x264-crf");
      const { basis, ...dialog } = estimateForDialog(project, settings, history);
      expect(expectationOf(read(shownEstimate))).toEqual(dialog);
      // And what the dialog says its time was made from is what the export's estimate was made from.
      expect(basis).toBe(read(shownEstimate).basis);
      expect(basis === "same-kind").toBe(!dialog.guessed);
      expect(expectationOf(read(estimateExport))).toEqual({
        ...decisionForDialog(project, settings, history),
        basis: undefined,
      });
    }
  });

  describe("of several exports that run one after another", () => {
    const one = (seconds: number, guessed = false, finalBytes: number | null = null) => ({
      seconds,
      guessed,
      finalBytes,
    });

    it("adds up, is a guess if any part is, and has a size only when every part has one", () => {
      expect(totalExpectation([one(60, false, 10), one(90, false, 20)])).toEqual(
        one(150, false, 30),
      );
      expect(totalExpectation([one(60, false, 10), one(90, true, 20)])?.guessed).toBe(true);
      expect(totalExpectation([one(60, false, 10), one(90, false, null)])?.finalBytes).toBeNull();
    });

    it("says nothing when any part has nothing to say, or there are no parts: no total it cannot stand behind", () => {
      expect(totalExpectation([])).toBeNull();
      expect(totalExpectation([one(60), null])).toBeNull();
      expect(totalExpectation([undefined, one(60)])).toBeNull();
    });

    it("is never less than its longest part, whatever the parts are", () => {
      fc.assert(
        fc.property(
          fc.array(fc.integer({ min: 0, max: 100_000 }), { minLength: 1, maxLength: 8 }),
          fc.array(fc.boolean(), { minLength: 8, maxLength: 8 }),
          (seconds, guesses) => {
            const parts = seconds.map((s, i) => one(s, guesses[i]));
            const total = totalExpectation(parts)!;
            expect(total.seconds).toBe(seconds.reduce((a, b) => a + b, 0));
            expect(total.seconds).toBeGreaterThanOrEqual(Math.max(...seconds));
            expect(total.guessed).toBe(parts.some((p) => p.guessed));
          },
        ),
        { numRuns: 200 },
      );
    });
  });
});

describe("outputSize", () => {
  it("reads the preset off the SHORTER side, so it means the same thing in both orientations", () => {
    expect(outputSize(1920, 1080, "720p")).toEqual({ w: 1280, h: 720 });
    expect(outputSize(1080, 1920, "720p")).toEqual({ w: 720, h: 1280 });
  });

  it("emits nothing when the canvas already matches", () => {
    expect(outputSize(1920, 1080, "1080p")).toBeNull();
    expect(outputSize(1080, 1920, "1080p")).toBeNull();
  });

  it("emits nothing for 'source' or no preset at all", () => {
    expect(outputSize(1920, 1080, "source")).toBeNull();
    expect(outputSize(1920, 1080, undefined)).toBeNull();
  });

  it("never UPSCALES — asking 2160p of a 720p project invents detail and costs a fortune", () => {
    expect(outputSize(1280, 720, "2160p")).toBeNull();
    expect(outputSize(1280, 720, "1080p")).toBeNull();
  });

  it("keeps the aspect ratio it was given", () => {
    const r = outputSize(2560, 1080, "480p"); // an ultrawide
    expect(r).not.toBeNull();
    expect(r!.w / r!.h).toBeCloseTo(2560 / 1080, 1);
  });

  it("refuses to produce an odd dimension, which ffmpeg cannot encode to yuv420p", () => {
    // The failure this guards is not cosmetic: libx264 + yuv420p aborts with "width not
    // divisible by 2", so an odd result means the export simply fails.
    fc.assert(
      fc.property(
        fc.integer({ min: 2, max: 8000 }),
        fc.integer({ min: 2, max: 8000 }),
        fc.constantFrom("2160p", "1440p", "1080p", "720p", "480p" as const),
        (w, h, preset) => {
          const r = outputSize(w, h, preset);
          if (!r) return;
          expect(r.w % 2).toBe(0);
          expect(r.h % 2).toBe(0);
          expect(r.w).toBeGreaterThanOrEqual(2);
          expect(r.h).toBeGreaterThanOrEqual(2);
        },
      ),
      { numRuns: 400 },
    );
  });

  it("never returns a size LARGER than the canvas, for any input (property)", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 2, max: 8000 }),
        fc.integer({ min: 2, max: 8000 }),
        fc.constantFrom("2160p", "1440p", "1080p", "720p", "480p" as const),
        (w, h, preset) => {
          const r = outputSize(w, h, preset);
          if (!r) return;
          expect(r.w).toBeLessThanOrEqual(w + 1); // +1 for the even-rounding step
          expect(r.h).toBeLessThanOrEqual(h + 1);
        },
      ),
      { numRuns: 400 },
    );
  });

  it("shrugs off a degenerate canvas instead of emitting a broken filter", () => {
    expect(outputSize(0, 1080, "720p")).toBeNull();
    expect(outputSize(1920, 0, "720p")).toBeNull();
  });
});

// What the Export dialog's Resolution list holds for a project: Same as project, and then only the presets smaller than it. The rule is outputSize's (a preset is on offer exactly
// when outputSize would shrink the picture to it). The expected lists come from an oracle written out here, and one test holds the two together: a preset is named by its short side
// and is smaller than the project exactly when that number is below the project's short side; the five numbers are the five presets.
describe("resolutionChoices", () => {
  const PRESET_SIDES = [2160, 1440, 1080, 720, 480];
  const ALL_PRESETS = PRESET_SIDES.map((side) => `${side}p` as ExportResolution);
  const oracle = (width: number, height: number): ExportResolution[] => [
    "source",
    ...PRESET_SIDES.filter((side) => side < Math.min(width, height)).map(
      (side) => `${side}p` as ExportResolution,
    ),
  ];

  it("lists Same as project first and then only the presets smaller than the project, largest first", () => {
    const rows: [string, { width: number; height: number }, ExportResolution[]][] = [
      ["a vertical 1080x1920", { width: 1080, height: 1920 }, ["source", "720p", "480p"]],
      ["4K", { width: 3840, height: 2160 }, ["source", "1440p", "1080p", "720p", "480p"]],
      ["8K", { width: 7680, height: 4320 }, ["source", ...ALL_PRESETS]],
      ["1280x720", { width: 1280, height: 720 }, ["source", "480p"]],
      ["854x480", { width: 854, height: 480 }, ["source"]],
      ["smaller than that", { width: 640, height: 360 }, ["source"]],
      ["1366x768", { width: 1366, height: 768 }, ["source", "720p", "480p"]],
      ["a canvas equal to a preset", { width: 1920, height: 1080 }, ["source", "720p", "480p"]],
      [
        "an ultrawide: its short side counts",
        { width: 2560, height: 1080 },
        ["source", "720p", "480p"],
      ],
      [
        "an odd canvas whose short side is 1081",
        { width: 1081, height: 1921 },
        ["source", "1080p", "720p", "480p"],
      ],
      [
        "an odd canvas whose short side is 1079",
        { width: 1079, height: 1919 },
        ["source", "720p", "480p"],
      ],
    ];
    for (const [name, canvas, expected] of rows)
      expect(resolutionChoices(canvas), name).toEqual(expected);
  });

  it("offers Same as project alone where the project's size cannot be read: it never claims a size is smaller than one it does not know", () => {
    const unreadable: ({ width: number; height: number } | null | undefined)[] = [
      null,
      undefined,
      { width: 0, height: 0 },
      { width: 1920, height: 0 },
      { width: 0, height: 1080 },
      { width: -1920, height: -1080 },
      { width: Number.NaN, height: Number.NaN },
      { width: Number.NaN, height: 1080 },
      { width: 1920, height: Number.NaN },
      { width: Number.POSITIVE_INFINITY, height: Number.POSITIVE_INFINITY },
      { width: Number.POSITIVE_INFINITY, height: 1080 },
    ];
    for (const canvas of unreadable)
      expect(resolutionChoices(canvas), JSON.stringify(canvas)).toEqual(["source"]);
  });

  // Edges at every preset (one under, at, one over), in both orientations and for squares, besides sizes anywhere.
  const canvases = fc.oneof(
    fc.record({
      width: fc.integer({ min: 1, max: 9000 }),
      height: fc.integer({ min: 1, max: 9000 }),
    }),
    fc
      .tuple(
        fc.constantFrom(...PRESET_SIDES),
        fc.integer({ min: -2, max: 2 }),
        fc.nat(4000),
        fc.boolean(),
      )
      .map(([side, step, extra, tall]) => {
        const short = side + step;
        return tall
          ? { width: short, height: short + extra }
          : { width: short + extra, height: short };
      }),
  );

  it("is exactly the presets whose own number is below the project's short side, in descending order (property)", () => {
    fc.assert(
      fc.property(canvases, (canvas) => {
        expect(resolutionChoices(canvas)).toEqual(oracle(canvas.width, canvas.height));
      }),
      { numRuns: 500 },
    );
  });

  it("never lists a size as large as the project or larger, whichever way round the project is (property)", () => {
    fc.assert(
      fc.property(canvases, (canvas) => {
        const [first, ...sizes] = resolutionChoices(canvas);
        expect(first).toBe("source");
        for (const size of sizes)
          expect(Number.parseInt(size, 10)).toBeLessThan(Math.min(canvas.width, canvas.height));
        expect(resolutionChoices({ width: canvas.height, height: canvas.width })).toEqual(
          resolutionChoices(canvas),
        );
      }),
      { numRuns: 300 },
    );
  });

  it("agrees with outputSize: a preset is on offer exactly when outputSize would resize to it, for whole and fractional sizes (property)", () => {
    fc.assert(
      fc.property(
        fc.double({ min: 0.5, max: 9000, noNaN: true }),
        fc.double({ min: 0.5, max: 9000, noNaN: true }),
        (width, height) => {
          const offered = resolutionChoices({ width, height });
          for (const preset of ALL_PRESETS)
            expect(offered.includes(preset), `${preset} for ${width}x${height}`).toBe(
              outputSize(width, height, preset) !== null,
            );
        },
      ),
      { numRuns: 500 },
    );
  });
});

// Which size of the project the dialog goes by: the live canvas where it can be read, else the snapshot it was opened with, else none (usableCanvas is the one reading of "can be read").
describe("usableCanvas", () => {
  it("is the size when both sides are finite numbers above 0, and nothing otherwise", () => {
    expect(usableCanvas(1920, 1080)).toEqual({ width: 1920, height: 1080 });
    expect(usableCanvas(1081, 1921)).toEqual({ width: 1081, height: 1921 });
    expect(usableCanvas(1, 1)).toEqual({ width: 1, height: 1 });
    const unusable: [unknown, unknown][] = [
      [0, 1080],
      [1920, 0],
      [-1, 1080],
      [1920, -1],
      [Number.NaN, 1080],
      [1920, Number.NaN],
      [Number.POSITIVE_INFINITY, 1080],
      [1920, Number.NEGATIVE_INFINITY],
      [undefined, 1080],
      [1920, undefined],
      [null, null],
      ["1920", "1080"],
      [{}, []],
    ];
    for (const [width, height] of unusable)
      expect(usableCanvas(width, height), `${String(width)}x${String(height)}`).toBeNull();
  });
});

describe("crfFor", () => {
  it("leaves libx264 on its own default when no quality was chosen", () => {
    // Load-bearing: this is what keeps a default export byte-identical to what it was before
    // presets existed.
    expect(crfFor(undefined)).toBeNull();
  });

  it("gets better as the label gets better", () => {
    expect(crfFor("high")).toBeLessThan(crfFor("medium")!);
    expect(crfFor("medium")).toBeLessThan(crfFor("low")!);
  });
});

describe("outputFps", () => {
  it("uses the canvas rate when nothing was asked for", () => {
    expect(outputFps(30, undefined)).toBe(30);
  });

  it("uses the requested rate when it is usable", () => {
    expect(outputFps(30, 60)).toBe(60);
    expect(outputFps(30, 24)).toBe(24);
  });

  it("falls back to the canvas rate rather than emitting nonsense", () => {
    for (const bad of [0, -1, 121, NaN, Infinity]) expect(outputFps(30, bad)).toBe(30);
  });

  it("always returns a rate ffmpeg will accept (property)", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 120 }),
        fc.double({ min: -1000, max: 1000, noNaN: false }),
        (canvas, requested) => {
          const r = outputFps(canvas, requested);
          expect(Number.isInteger(r)).toBe(true);
          expect(r).toBeGreaterThanOrEqual(1);
          expect(r).toBeLessThanOrEqual(120);
        },
      ),
      { numRuns: 300 },
    );
  });
});

// Phase 3, S4: which encoder an export is estimated and recorded under. Today's exports keep today's ids, except the streamed engine's
// final x264, whose thread count art-daddy/backlog#596 raised: its id names the count, so its own runs are told apart from the slower ones
// before it (which speak for it only until it has run: the estimate's tests above).
describe("the encoder an export runs and is remembered under", () => {
  const phone = { width: 1080, height: 1920 };
  const fourK = { width: 3840, height: 2160 };

  it("is today's, id for id, for every one-pass export that uses neither the chip nor the faster setting, and names the streamed engine's four x264 threads", () => {
    expect(finalEncoderPolicy(phone, "file-sequence-v1")).toEqual({
      encoder: "x264-crf",
      threads: null,
    });
    expect(finalEncoderPolicy(phone, "partition-pipes-v1")).toEqual({
      encoder: "x264-crf-threads4",
      threads: 4,
    });
    expect(finalEncoderPolicy(fourK, "partition-pipes-v1")).toEqual({
      encoder: "x264-crf-threads4",
      threads: 4,
    });
    expect(finalEncoderPolicy(fourK, "file-sequence-v1", "quality")).toEqual({
      encoder: "x264-crf",
      threads: null,
    });
  });

  it("is the maker's chip when Fast runs on that chip, and the processor when there is no chip to run on", () => {
    expect(finalEncoderPolicy(phone, "file-sequence-v1", "fast", { chip: "amd" })).toEqual({
      encoder: "chip-amd",
      threads: null,
    });
    expect(finalEncoderPolicy(fourK, "partition-pipes-v1", "fast", { chip: "nvidia" })).toEqual({
      encoder: "chip-nvidia",
      threads: 1,
    });
    expect(finalEncoderPolicy(phone, "file-sequence-v1", "fast", { chip: "intel" }).encoder).toBe(
      "chip-intel",
    );
    // Fast with no chip cannot be a chip: it is the processor's, exactly as Full would be.
    expect(finalEncoderPolicy(phone, "file-sequence-v1", "fast")).toEqual(
      finalEncoderPolicy(phone, "file-sequence-v1", "quality"),
    );
    // And a chip that is named while Full is asked for is not used.
    expect(finalEncoderPolicy(phone, "file-sequence-v1", "quality", { chip: "amd" }).encoder).toBe(
      "x264-crf",
    );
  });

  it("is the faster setting's own id, with the two-thread variant where the streamed engine has one", () => {
    expect(finalEncoderPolicy(phone, "file-sequence-v1", "quality", { faster: true }).encoder).toBe(
      "x264-fast",
    );
    expect(finalEncoderPolicy(fourK, "partition-pipes-v1", "quality", { faster: true })).toEqual({
      encoder: "x264-fast-threads2",
      threads: 2,
    });
    // The faster setting keeps the threads it had on the streamed engine where the normal setting runs four (art-daddy/backlog#596).
    expect(finalEncoderPolicy(phone, "partition-pipes-v1", "quality", { faster: true })).toEqual({
      encoder: "x264-fast",
      threads: 1,
    });
    // The chip wins over the faster setting: they are never combined.
    expect(
      finalEncoderPolicy(phone, "file-sequence-v1", "fast", { chip: "amd", faster: true }).encoder,
    ).toBe("chip-amd");
  });

  it("is one thread above 4096x4096 on the streamed engine, at either setting, so an 8K export fits a 16 GB PC's memory (art-daddy/backlog#599)", () => {
    for (const output of [
      { width: 4098, height: 4096 },
      { width: 6144, height: 3456 },
      { width: 7680, height: 4320 },
      { width: 8192, height: 4096 },
    ]) {
      const what = `${output.width}x${output.height}`;
      expect(finalEncoderPolicy(output, "partition-pipes-v1"), what).toEqual({
        encoder: "x264-crf",
        threads: 1,
      });
      expect(
        finalEncoderPolicy(output, "partition-pipes-v1", "quality", { faster: true }),
        what,
      ).toEqual({ encoder: "x264-fast", threads: 1 });
      // The standard engine never set the thread count, and does not now.
      expect(finalEncoderPolicy(output, "file-sequence-v1"), what).toEqual({
        encoder: "x264-crf",
        threads: null,
      });
    }
    // Up to 4096x4096 (every canvas up to 5K) the streamed engine keeps its two threads in a frugal build, and at the normal setting above
    // DCI 4K (up to DCI 4K the normal setting runs four, art-daddy/backlog#596).
    for (const output of [fourK, { width: 5120, height: 2880 }, { width: 4096, height: 4096 }]) {
      const what = `${output.width}x${output.height}`;
      expect(
        finalEncoderPolicy(output, "partition-pipes-v1", "quality", { frugal: true }),
        what,
      ).toEqual({ encoder: "x264-crf-threads2", threads: 2 });
      expect(finalEncoderPolicy(output, "partition-pipes-v1"), what).toEqual(
        output.width * output.height <= 4096 * 2160
          ? { encoder: "x264-crf-threads4", threads: 4 }
          : { encoder: "x264-crf-threads2", threads: 2 },
      );
    }
  });
});

// art-daddy/backlog#596. The streamed engine's final x264 ran on one thread up to 1080p and on two above it, while the PCs it runs on (no chip
// that encodes) had more to give. The normal setting runs four up to DCI 4K. Its frugal build (exportRestart.ts, the row `extra_memory`) keeps
// the counts it had, so a stop for memory starts again on today's command, and so does the faster setting, which four threads made no faster
// where it was measured (x264 veryfast spends little of an export's time). Above DCI 4K nothing was measured, and the count stays: two, and one
// above 4096x4096 since art-daddy/backlog#599.
describe("the streamed engine's final x264 thread count (art-daddy/backlog#596)", () => {
  const streamed = "partition-pipes-v1" as const;
  /** [width, height, threads, threads before]: written from the rule, not read from exportOptions.ts. "Before" is the count it ran before
   *  art-daddy/backlog#596 (one above 4096x4096 since art-daddy/backlog#599): what a frugal build and the faster setting run. */
  const SIZES: [number, number, 1 | 2 | 4, 1 | 2][] = [
    [62, 62, 4, 1],
    [1280, 720, 4, 1],
    [720, 1280, 4, 1],
    [1080, 1920, 4, 1],
    [1920, 1080, 4, 1],
    [1920, 1082, 4, 2],
    [2560, 1440, 4, 2],
    [3840, 2160, 4, 2],
    [2160, 3840, 4, 2],
    [4096, 2160, 4, 2],
    [4098, 2160, 2, 2],
    [5120, 2880, 2, 2],
    [4096, 4096, 2, 2],
    [4098, 4096, 1, 1],
    [7680, 4320, 1, 1],
  ];
  const idOf = (faster: boolean, threads: number) =>
    `${faster ? "x264-fast" : "x264-crf"}${threads === 1 ? "" : `-threads${threads}`}`;

  it("is four up to DCI 4K and the count it had before above it; the frugal build and the faster setting keep that count: one up to 1080p, two above and one above 4096x4096", () => {
    for (const [width, height, threads, before] of SIZES)
      for (const faster of [false, true]) {
        const what = `${width}x${height}${faster ? ", faster" : ""}`;
        const picture = { width, height };
        const normal = faster ? before : threads;
        expect(finalEncoderPolicy(picture, streamed, "quality", { faster }), what).toEqual({
          encoder: idOf(faster, normal),
          threads: normal,
        });
        expect(
          finalEncoderPolicy(picture, streamed, "quality", { faster, frugal: true }),
          `${what}, frugal`,
        ).toEqual({ encoder: idOf(faster, before), threads: before });
        // Fast with no chip to run on is the processor's, exactly as Full is.
        expect(finalEncoderPolicy(picture, streamed, "fast", { faster }), what).toEqual(
          finalEncoderPolicy(picture, streamed, "quality", { faster }),
        );
      }
  });

  it("leaves the one-pass engine's count to ffmpeg and the chip's what it was, frugal or not", () => {
    for (const [width, height] of SIZES)
      for (const frugal of [false, true]) {
        const what = `${width}x${height}${frugal ? ", frugal" : ""}`;
        const picture = { width, height };
        expect(
          finalEncoderPolicy(picture, "file-sequence-v1", "quality", { frugal }),
          what,
        ).toEqual({ encoder: "x264-crf", threads: null });
        expect(
          finalEncoderPolicy(picture, streamed, "fast", { chip: "nvidia", frugal }),
          what,
        ).toEqual({ encoder: "chip-nvidia", threads: 1 });
        expect(
          finalEncoderPolicy(picture, "file-sequence-v1", "fast", { chip: "amd", frugal }),
          what,
        ).toEqual({ encoder: "chip-amd", threads: null });
      }
  });

  it("never runs more threads frugal than not nor more than four, gives the faster setting the count it had before, and names the count it runs in its id (property)", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 8192 }),
        fc.integer({ min: 1, max: 8192 }),
        fc.constantFrom("quality" as const, "fast" as const),
        fc.constantFrom(null, "amd" as const, "nvidia" as const, "intel" as const),
        fc.boolean(),
        fc.constantFrom("file-sequence-v1" as const, streamed),
        (width, height, mode, chip, faster, engine) => {
          const picture = { width, height };
          const normal = finalEncoderPolicy(picture, engine, mode, { chip, faster });
          const frugal = finalEncoderPolicy(picture, engine, mode, { chip, faster, frugal: true });
          if (engine !== streamed) {
            expect(normal.threads).toBeNull();
            expect(frugal).toEqual(normal);
            return;
          }
          if (mode === "fast" && chip !== null) {
            expect(normal).toEqual({ encoder: `chip-${chip}`, threads: 1 });
            expect(frugal).toEqual(normal);
            return;
          }
          const pixels = width * height;
          const before = pixels <= 1920 * 1080 || pixels > 4096 * 4096 ? 1 : 2;
          expect(normal.threads).toBe(faster ? before : pixels <= 4096 * 2160 ? 4 : before);
          expect(frugal.threads).toBe(before);
          expect(frugal.threads!).toBeLessThanOrEqual(normal.threads!);
          for (const { encoder, threads } of [normal, frugal])
            expect(encoder).toBe(idOf(faster, threads!));
        },
      ),
      { numRuns: 500 },
    );
  });

  it("says a run's id is the four threads exactly where its final x264 runs more threads than its frugal build, which a memory stop starts again on (property)", () => {
    let more = 0;
    const idSaysSo = (
      width: number,
      height: number,
      mode: "quality" | "fast",
      chip: "amd" | "nvidia" | "intel" | null,
      faster: boolean,
      engine: "file-sequence-v1" | typeof streamed,
    ) => {
      const picture = { width, height };
      const normal = finalEncoderPolicy(picture, engine, mode, { chip, faster });
      const frugal = finalEncoderPolicy(picture, engine, mode, { chip, faster, frugal: true });
      const extra = (normal.threads ?? 0) > (frugal.threads ?? 0);
      if (extra) more++;
      expect(runsExtraThreads(normal.encoder), `${width}x${height}`).toBe(extra);
      // a frugal build is never the four threads: its stop has nothing leaner to start again on
      expect(runsExtraThreads(frugal.encoder)).toBe(false);
    };
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 8192 }),
        fc.integer({ min: 1, max: 8192 }),
        fc.constantFrom("quality" as const, "fast" as const),
        fc.constantFrom(null, "amd" as const, "nvidia" as const, "intel" as const),
        fc.boolean(),
        fc.constantFrom("file-sequence-v1" as const, streamed),
        idSaysSo,
      ),
      { numRuns: 800 },
    );
    // Only some of the runs above are on more threads, now and then 50 or fewer: every run below is.
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 4096 }),
        fc.integer({ min: 1, max: 2160 }),
        fc.constantFrom("quality" as const, "fast" as const),
        fc.constant(null),
        fc.constant(false),
        fc.constant(streamed),
        idSaysSo,
      ),
      { numRuns: 100 },
    );
    expect(more, "runs on more threads than their frugal build were drawn").toBeGreaterThan(50);
    for (const encoder of ENCODER_IDS)
      expect(runsExtraThreads(encoder), encoder).toBe(encoder === "x264-crf-threads4");
    expect(runsExtraThreads(undefined)).toBe(false);
    expect(runsExtraThreads(null)).toBe(false);
  });
});

describe("a long export drawn in segments reads its own runs (review of #170, S4)", () => {
  const workload: RenderWorkload = {
    width: 3840,
    height: 2160,
    fps: 30,
    durationSeconds: 120,
    visualClips: 6,
    captionClips: 0,
    audioClips: 1,
    peakVisualLayers: 1,
    peakMediaLayers: 1,
  };
  const output = { width: 3840, height: 2160, fps: 30 };
  const run = (
    engine: CalibrationEngine,
    over: Partial<ExportCalibration> = {},
  ): ExportCalibration => ({
    workload,
    output,
    quality: "medium",
    engine,
    encoder: "chip-amd",
    revision: EXPORT_SPEED_REVISION,
    elapsedSeconds: 100,
    finalBytes: 100_000_000,
    memoryBytes: 2_000_000_000,
    temporaryBytes: 500_000_000,
    ...over,
  });

  it("reads its own run's time, file and memory once it has one, and no other population's", () => {
    const own = run("segments-v1", {
      elapsedSeconds: 60,
      finalBytes: 90_000_000,
      memoryBytes: 3e9,
    });
    const history = [
      run("partition-pipes-v1"),
      run("file-sequence-v1", { elapsedSeconds: 40 }),
      own,
    ];
    expect(
      estimateExport(workload, output, "medium", "segments-v1", history, "chip-amd"),
    ).toMatchObject({
      seconds: 60,
      finalBytes: 90_000_000,
      memoryBytes: 3e9,
    });
    expect(
      peakSamples(workload, output, "medium", "segments-v1", history, "chip-amd").map(
        (peak) => peak.bytes,
      ),
    ).toEqual([3e9]);
  });

  it("until it has one, the streamed export's time and file, and no memory: another population's peak never speaks for its segments", () => {
    const history = [
      run("partition-pipes-v1"),
      run("file-sequence-v1", { elapsedSeconds: 40, memoryBytes: 1e9 }),
      run("partition-pipes-v1", {
        settings: "extra_memory",
        stopped: true,
        elapsedSeconds: 0,
        finalBytes: 0,
      }),
    ];
    const estimate = estimateExport(workload, output, "medium", "segments-v1", history, "chip-amd");
    expect(estimate).toMatchObject({
      seconds: 100,
      finalBytes: 100_000_000,
      memoryBytes: null,
      temporaryBytes: null,
    });
    expect(estimate.secondsGuessed).toBeUndefined();
    expect(peakSamples(workload, output, "medium", "segments-v1", history, "chip-amd")).toEqual([]);
    expect(
      extraMemoryPeaks(workload, output, "medium", "segments-v1", history, "chip-amd"),
    ).toEqual([]);
    // With nothing of the streamed export either, the guess every unmeasured chip export gets.
    expect(
      estimateExport(workload, output, "medium", "segments-v1", [], "chip-amd").secondsGuessed,
    ).toBe(true);
  });

  it("until it has one, with only the processor's streamed run of it, the chip's first time is inferred as the streamed export's is: from the two-thread final's run (art-daddy/backlog#599)", () => {
    // The processor (x264) has run this 4K export streamed, its final on two threads; nothing has run on the chip.
    const processor = run("partition-pipes-v1", {
      encoder: "x264-crf-threads2",
      elapsedSeconds: 300,
    });
    const segmented = estimateExport(
      workload,
      output,
      "medium",
      "segments-v1",
      [processor],
      "chip-amd",
    );
    expect(segmented).toEqual(
      estimateExport(workload, output, "medium", "partition-pipes-v1", [processor], "chip-amd"),
    );
    expect(segmented).toMatchObject({
      seconds: Math.ceil(300 / CHIP_CAUTIOUS_GAIN),
      secondsGuessed: true,
    });
  });
});
