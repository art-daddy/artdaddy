// The native exporter QA's promise pass reads its history under the identity of the job the app process was handed (exporterHistory.ts). The
// queue's door builds the export again where the four threads are not kept (render.ts `planned`: as the switches off build it, on the threads
// before art-daddy/backlog#596, or the frugal build), and the run is filed under the identity of the build that ran: the repeat pass must find
// that run's record there, which a reading of the plan the page compiled does not (review of art-daddy/artdaddy#190, round 6). And a cold pass
// must be cold under whichever identity the door admits. Walked on the product's own builds.
import { describe, expect, it } from "vitest";

import { ENCODER_IDS } from "../../src/timeline/exportEncoder";
import {
  CALIBRATION_ENGINES,
  EXPORT_SPEED_REVISION,
  type ExportCalibration,
} from "../../src/timeline/exportOptions";
import { emptyTimeline } from "../../src/timeline/model";
import {
  buildRenderCommand,
  calibrationEngineOf,
  rebuildFrugal,
  rebuildSwitchedOff,
  type RenderPlan,
} from "../../src/timeline/render";
import { coldStartFailure } from "./exporterColdStart.mjs";
import { conformanceTimeline } from "./exporterConformance";
import {
  admittedRun,
  comparableUnder,
  historyUnder,
  startsUnderEveryIdentity,
  type HandedJob,
  type PromiseLine,
} from "./exporterHistory";

/** The conformance step's streamed timeline at the picture a promise line exports. */
const atPicture = (width: number, height: number) => ({
  ...emptyTimeline(width, height, 30),
  tracks: conformanceTimeline("C:/qa/source.nut").tracks,
});

/** The plan the page compiles for a promise line (exporterNative.ts): the product's own streamed build at Medium quality. */
const compile = (width: number, height: number) =>
  buildRenderCommand(atPicture(width, height), "C:/qa/.promise.partial", {
    engine: "partition-pipes-v1",
    quality: "medium",
    mode: "quality",
  });

/** The job the app process is handed for `plan`: its commands as tools/jobSupervisor.ts `supervisedRunner` hands them over (the steps, then
 *  the final encode, as render.ts `executeRender` runs them), and the identity render.ts `prepareRenderSubmission` files its run under. */
const handed = (plan: RenderPlan): HandedJob => {
  const commands = [...(plan.steps ?? []).map((step) => step.args), plan.args];
  return {
    args: commands[0],
    steps: commands.slice(1),
    meta: {
      kind: "export",
      telemetry: {
        calibration: {
          workload: plan.workload,
          output: plan.output,
          quality: "medium",
          engine: calibrationEngineOf(plan),
          encoder: plan.encoder ?? "x264-crf",
          revision: EXPORT_SPEED_REVISION,
        },
      },
    },
  };
};

/** The record the queue keeps of a finished run of `job` (exportQueue.ts `rememberCalibration`: its identity and what it measured). */
const recordOf = (job: HandedJob, elapsedSeconds = 40): ExportCalibration => ({
  ...(
    job.meta as {
      telemetry: {
        calibration: Omit<
          ExportCalibration,
          "elapsedSeconds" | "finalBytes" | "memoryBytes" | "temporaryBytes"
        >;
      };
    }
  ).telemetry.calibration,
  elapsedSeconds,
  finalBytes: 4_000_000,
  memoryBytes: 900 * 1024 ** 2,
  temporaryBytes: null,
  timing: "watched",
});

const lineOf = (plan: RenderPlan): PromiseLine => ({
  width: plan.workload.width,
  height: plan.workload.height,
  durationSeconds: plan.workload.durationSeconds,
  videoLayers: plan.workload.peakMediaLayers,
});

const DOORS = [
  ["the build with the switches off (the threads before #596)", rebuildSwitchedOff],
  ["the frugal build", rebuildFrugal],
] as const;

describe("a promise pass reads its history under the identity of the job the app process was handed", () => {
  for (const [width, height] of [
    [1080, 1920],
    [3840, 2160],
  ] as const) {
    for (const [door, rebuild] of DOORS) {
      it(`${width}x${height}, the door runs ${door}: the run's record is found under the identity that ran, not the compiled one`, () => {
        const compiled = compile(width, height);
        // What the Export dialog compiles while the switches of the app's own restart are on (their default): four threads.
        expect(compiled.encoder).toBe("x264-crf-threads4");
        const ran = rebuild(compiled)!;
        expect(ran.encoder, "the door's build runs other threads than the compiled plan").not.toBe(
          compiled.encoder,
        );
        const run = admittedRun(handed(ran))!;
        const asCompiled = admittedRun(handed(compiled))!;
        expect(run.identity.encoder).toBe(ran.encoder);
        expect(run.encoder).toBe("libx264");
        // The harness's own check (exporterNative.mjs): the final encode's threads and the identity its run is filed under agree.
        expect(run.encoderThreads).toBe(/-threads(\d+)$/.exec(run.identity.encoder)?.[1] ?? "1");
        expect(run.encoderThreads).not.toBe(asCompiled.encoderThreads);
        const line = lineOf(compiled);
        const history = [recordOf(handed(ran))];
        // The repeat pass, which the door admits the same way: the cold pass's run is its history, and the product can estimate from it.
        expect(historyUnder(history, line, run.identity)).toEqual({
          historySamples: 1,
          estimateSeconds: 40,
        });
        expect(comparableUnder(history, line, run.identity)).toEqual(history);
        // Read under the plan the page compiled, as the page read it before, the same history is not there.
        expect(historyUnder(history, line, asCompiled.identity)).toEqual({
          historySamples: 0,
          estimateSeconds: null,
        });
        expect(comparableUnder(history, line, asCompiled.identity)).toEqual([]);
      });
    }
  }

  it("a cold pass is cold only where no identity the door could admit has a record, the compiled one or any other", () => {
    const compiled = compile(3840, 2160);
    const line = lineOf(compiled);
    const shape = { workload: compiled.workload, output: compiled.output, quality: "medium" };
    const refusals = (history: ExportCalibration[]) =>
      startsUnderEveryIdentity(history, line, shape)
        .map((start) =>
          coldStartFailure({
            historySamples: start.historySamples,
            estimateSeconds: start.estimateSeconds,
          }),
        )
        .filter((failure) => failure !== null);
    expect(refusals([])).toEqual([]);
    for (const engine of CALIBRATION_ENGINES)
      for (const encoder of ENCODER_IDS)
        expect(
          refusals([{ ...recordOf(handed(compiled)), engine, encoder }]).length,
          `a record filed under ${engine} ${encoder}`,
        ).toBeGreaterThan(0);
    // Asked only under the compiled identity, as the page asked before, a record filed under the build the door runs went unseen.
    const leftover = recordOf(handed(rebuildSwitchedOff(compiled)!));
    expect(
      coldStartFailure(historyUnder([leftover], line, admittedRun(handed(compiled))!.identity)),
    ).toBeNull();
    expect(refusals([leftover]).length).toBeGreaterThan(0);
  });

  it("a run of this line with the same encoder that the product estimates nothing from is not its history", () => {
    // Review of art-daddy/artdaddy#190, round 7: a Standard export filed under the same encoder counted as one sample of a streamed export's
    // history, though the product estimated no time from it. The count is the product's own filter under the identity the door admitted.
    const compiled = compile(3840, 2160);
    const run = admittedRun(handed(compiled))!;
    const line = lineOf(compiled);
    const own = recordOf(handed(compiled));
    expect(historyUnder([own], line, run.identity)).toEqual({
      historySamples: 1,
      estimateSeconds: 40,
    });
    const others: Array<[string, ExportCalibration]> = [
      ["a Standard export", { ...own, engine: "file-sequence-v1" }],
      ["an export drawn in segments", { ...own, engine: "segments-v1" }],
      ["another quality", { ...own, quality: "high" }],
      [
        "another output",
        { ...own, output: { ...own.output, width: own.output.width / 2, height: own.output.height / 2 } },
      ],
      [
        "another rate",
        {
          ...own,
          workload: { ...own.workload, fps: own.workload.fps * 2 },
          output: { ...own.output, fps: own.output.fps * 2 },
        },
      ],
      [
        "more visual layers",
        { ...own, workload: { ...own.workload, peakVisualLayers: own.workload.peakVisualLayers + 1 } },
      ],
      ["an older speed revision", { ...own, revision: EXPORT_SPEED_REVISION - 1 }],
      [
        "a stop for memory",
        { ...own, stopped: true, elapsedSeconds: 0, finalBytes: 0, settings: "extra_memory" },
      ],
    ];
    for (const [what, other] of others) {
      expect(historyUnder([other], line, run.identity), what).toEqual({
        historySamples: 0,
        estimateSeconds: null,
      });
      expect(comparableUnder([own, other], line, run.identity), what).toEqual([own]);
    }
  });

  it("a job with no command or no identity is read as nothing, never as the plan the page compiled", () => {
    const job = handed(compile(1080, 1920));
    const calibration = (job.meta as { telemetry: { calibration: object } }).telemetry.calibration;
    expect(admittedRun(job)).not.toBeNull();
    for (const unread of [
      undefined,
      { ...job, args: undefined },
      { ...job, steps: [["-i", 3]] },
      { ...job, meta: { kind: "export" } },
      {
        ...job,
        meta: { telemetry: { calibration: { ...calibration, encoder: "x264-crf-threads8" } } },
      },
      { ...job, meta: { telemetry: { calibration: { ...calibration, revision: undefined } } } },
    ])
      expect(admittedRun(unread)).toBeNull();
  });
});
