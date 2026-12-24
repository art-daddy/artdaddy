// The export's time from this PC's own exports (art-daddy/backlog#366). Under the rule before, the estimate kept the SLOWEST matching export,
// so one run that was not the PC at its pace held every later estimate of its kind, and an export of any other kind was the guess from its
// size, whatever this PC had shown. Now each finished export says what this one takes (its time, scaled by the guess's measure of the work
// and by the encoders), and the estimate a person reads (`shownEstimate`) is the upper middle of what they say, read from the narrowest set
// that has any: the same kind, then the same encoder family and engine shape, then all of them; while fewer than three exports of another
// kind speak, what they say stays within three times the decision estimate either way. What the app decides with by itself (`estimateExport`,
// the decision estimate) is the rule before, number for number (review of art-daddy/artdaddy#303, F1, F2 and F5). These tests hold the shown
// estimate to what it promises, against the rule before where the promise is a comparison (estimateRule.ts keeps that rule for one release).
// And the Export dialog reads the picture the render composites, an odd canvas made even, so it and the planner choose the same engine
// (art-daddy/backlog#521).
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  EXPORT_SPEED_REVISION,
  FEW_EXPORTS,
  FEW_EXPORTS_REACH,
  deliveredPicture,
  dialogCalibrationEngine,
  estimateExport,
  estimateForDialog,
  guessExportSeconds,
  learnedHistory,
  shownEstimate,
  type CalibrationEngine,
  type ExportCalibration,
  type ExportEstimates,
} from "./exportOptions";
import type { ExportEncoder } from "./exportEncoder";
import type { Timeline } from "./model";
import { buildRenderCommand, canvasPx } from "./render";
import { summarizeRenderWorkload, type RenderWorkload } from "./renderPlan";

function project(shape: Partial<RenderWorkload> = {}): RenderWorkload {
  return {
    width: 1920,
    height: 1080,
    fps: 30,
    durationSeconds: 60,
    visualClips: 4,
    captionClips: 0,
    audioClips: 1,
    peakVisualLayers: 1,
    peakMediaLayers: 1,
    ...shape,
  };
}

const sourceOf = (workload: RenderWorkload) => ({
  width: workload.width,
  height: workload.height,
  fps: workload.fps,
});

/** A finished export this PC learned, as the export queue saves one: watched working from its start to its end. */
function finished(
  seconds: number,
  shape: Partial<RenderWorkload> = {},
  over: Partial<ExportCalibration> = {},
): ExportCalibration {
  const workload = project(shape);
  return {
    workload,
    output: sourceOf(workload),
    quality: "medium",
    engine: "file-sequence-v1",
    encoder: "x264-crf",
    revision: EXPORT_SPEED_REVISION,
    elapsedSeconds: seconds,
    finalBytes: 40_000_000,
    memoryBytes: 600_000_000,
    temporaryBytes: null,
    timing: "watched",
    ...over,
  };
}

interface Export {
  workload: RenderWorkload;
  quality?: string;
  engine?: CalibrationEngine;
  encoder?: ExportEncoder;
}

type Rule = typeof shownEstimate;

const readWith = (rule: Rule, e: Export, history: readonly ExportCalibration[]): ExportEstimates =>
  rule(
    e.workload,
    sourceOf(e.workload),
    e.quality ?? "medium",
    e.engine ?? "file-sequence-v1",
    history,
    e.encoder ?? "x264-crf",
  );
/** The shown estimate: what a person reads. */
const read = (e: Export, history: readonly ExportCalibration[]) =>
  readWith(shownEstimate, e, history);
/** The decision estimate: what the app decides with by itself. */
const decide = (e: Export, history: readonly ExportCalibration[]) =>
  readWith(estimateExport, e, history);
const guessOf = (e: Export) =>
  guessExportSeconds(e.workload, sourceOf(e.workload), e.encoder ?? "x264-crf");
const within2 = (estimate: number | null, taken: number) =>
  estimate !== null && estimate / taken >= 0.5 && estimate / taken <= 2;

/** The rule before, as the switch off builds it (estimateRule.ts): the shown estimate of a second copy of the module, the switch read as off. */
async function ruleBefore(): Promise<Rule> {
  vi.resetModules();
  vi.doMock("./estimateRule", () => ({ PC_CORRECTED_ESTIMATE: false }));
  try {
    return (await import("./exportOptions")).shownEstimate;
  } finally {
    vi.doUnmock("./estimateRule");
    vi.resetModules();
  }
}

describe("the time an export takes on this PC (art-daddy/backlog#366)", () => {
  it("is no longer held by one slow run of its kind: three runs of one project, one of them 45 times the others, and the next is within 2x", () => {
    // A run the watch saw working all along, so nothing disproves it (no standstill): the PC was slow, not waiting. The rule before kept
    // the slowest, so every later estimate of the project read about 33 minutes until 24 newer exports pushed that run out.
    const history = learnedHistory([finished(40), finished(1979), finished(44)], 24);
    expect(history.every((sample) => sample.timing === "watched")).toBe(true);
    const next = read({ workload: project() }, history).seconds;
    expect(within2(next, 42)).toBe(true);
    // What the app decides with by itself still reads the rule before's slowest run (review of art-daddy/artdaddy#303, F1): only what a
    // person reads moved.
    expect(decide({ workload: project() }, history).seconds).toBe(1979);
  });

  it("doubles the processor's guess for another project when this PC's only export, a Fast one on the chip, took twice its own guess", () => {
    const fastShape = { width: 1080, height: 1920, durationSeconds: 35 };
    const fastGuess = guessOf({ workload: project(fastShape), encoder: "chip-amd" })!;
    const history = [finished(2 * fastGuess, fastShape, { encoder: "chip-amd" })];
    const quality: Export = { workload: project({ durationSeconds: 120 }) };
    const guess = guessOf(quality)!;
    const said = read(quality, history);
    // Its guess, doubled, up to the second the rounding up adds.
    expect(said.seconds).toBeGreaterThanOrEqual(2 * guess);
    expect(said.seconds).toBeLessThanOrEqual(2 * guess + 1);
    expect(said.secondsGuessed).toBe(true);
    expect(said.basis).toBe("pc-scaled");
    // The dialog's reading of it: still a guess, and says from what.
    const dialog = estimateForDialog(
      quality.workload,
      { resolution: "source", quality: "medium", fps: null, mode: "quality" },
      history,
    );
    expect(dialog).toMatchObject({ seconds: said.seconds, guessed: true, basis: "pc-scaled" });
  });

  it("reads the same kind first, then the same encoder family and engine shape, then every export, and the guess with none", () => {
    const e: Export = { workload: project({ durationSeconds: 120 }) };
    const sameKind = finished(90, { durationSeconds: 120 });
    const otherCanvas = finished(250, { width: 1080, height: 1920, durationSeconds: 120 });
    const onChip = finished(30, { durationSeconds: 120 }, { encoder: "chip-amd" });
    expect(read(e, [sameKind, otherCanvas, onChip])).toMatchObject({
      seconds: 90,
      basis: "same-kind",
    });
    expect(read(e, [sameKind, otherCanvas, onChip]).secondsGuessed).toBeUndefined();
    expect(read(e, [otherCanvas, onChip])).toMatchObject({
      seconds: 250,
      basis: "pc-scaled",
      secondsGuessed: true,
    });
    // Only the chip has run: its time, as the processor would have taken it (the chip's cautious gain undone).
    expect(read(e, [onChip])).toMatchObject({
      seconds: 45,
      basis: "pc-scaled",
      secondsGuessed: true,
    });
    expect(read(e, [])).toMatchObject({
      seconds: guessOf(e),
      basis: "guess",
      secondsGuessed: true,
    });
  });

  it("carries a pace between one pass and parts at twice the time in parts, only when this PC has nothing on the export's own engine shape", () => {
    const shape = { durationSeconds: 120 };
    const streamed: Export = { workload: project(shape), engine: "partition-pipes-v1" };
    expect(read(streamed, [finished(100, shape)])).toMatchObject({
      seconds: 200,
      basis: "pc-scaled",
    });
    const onePass: Export = { workload: project(shape) };
    expect(read(onePass, [finished(100, shape, { engine: "partition-pipes-v1" })])).toMatchObject({
      seconds: 50,
      basis: "pc-scaled",
    });
    // With an export of its own shape on the PC, that one speaks, and nothing is carried.
    const otherCanvas = { width: 1080, height: 1920, durationSeconds: 120 };
    expect(
      read(streamed, [
        finished(100, shape),
        finished(300, otherCanvas, { engine: "partition-pipes-v1" }),
      ]),
    ).toMatchObject({ seconds: 300, basis: "pc-scaled" });
  });

  it("reads a segmented export from the streamed ones of its kind until it has its own, as the rule before did", () => {
    const shape = { durationSeconds: 900, visualClips: 40 };
    const e: Export = { workload: project(shape), engine: "segments-v1", encoder: "chip-amd" };
    const streamed = finished(300, shape, { engine: "partition-pipes-v1", encoder: "chip-amd" });
    expect(read(e, [streamed])).toMatchObject({ seconds: 300, basis: "same-kind" });
    const segmented = finished(120, shape, { engine: "segments-v1", encoder: "chip-amd" });
    expect(read(e, [streamed, segmented])).toMatchObject({ seconds: 120, basis: "same-kind" });
  });

  it("gives the guess, a whole number of seconds above 0, for an empty history and for every export whose time it does not read", async () => {
    const before = await ruleBefore();
    const e: Export = { workload: project() };
    const broken: ExportCalibration[] = [
      finished(Number.NaN),
      finished(-5),
      finished(0),
      finished(Number.POSITIVE_INFINITY),
      finished(60, {}, { finalBytes: 0 }),
      finished(60, { durationSeconds: 0 }),
      finished(60, { durationSeconds: Number.NaN }),
      finished(60, { width: 0 }),
      finished(60, { fps: -30 }),
      finished(60, {}, { revision: EXPORT_SPEED_REVISION - 1 }),
      finished(60, {}, { revision: undefined }),
      finished(60, {}, { timing: "disproved" }),
      finished(0, {}, { stopped: true, settings: "extra_memory", finalBytes: 0 }),
    ];
    const guess = guessOf(e)!;
    expect(Number.isInteger(guess) && guess > 0).toBe(true);
    for (const history of [[], ...broken.map((sample) => [sample]), broken]) {
      const label = JSON.stringify(history.map((sample) => sample.elapsedSeconds));
      const now = read(e, history);
      expect(now.seconds, label).toBe(guess);
      expect(now, label).toEqual({ ...readWith(before, e, history), basis: "guess" });
    }
  });

  it("keeps the rule before's sizes and memory, says how its time was made, and leaves what the app decides with to the rule before, number for number (property)", async () => {
    const before = await ruleBefore();
    let sameKind = 0;
    fc.assert(
      fc.property(exportAndHistory(), ([history, e]) => {
        const now = read(e, history);
        const then = readWith(before, e, history);
        if (now.basis === "same-kind") sameKind++;
        expect(now.finalBytes).toBe(then.finalBytes);
        expect(now.memoryBytes).toBe(then.memoryBytes);
        expect(now.temporaryBytes).toBe(then.temporaryBytes);
        expect(Number.isInteger(now.seconds) && now.seconds! >= 1).toBe(true);
        expect(now.secondsGuessed === true).toBe(now.basis !== "same-kind");
        // The decision estimate is the rule before whatever the shown one says: the encoder's setting, the questions that hold an export and
        // the queue's admission read it (review of art-daddy/artdaddy#303, F1 and F2).
        expect(decide(e, history)).toEqual(then);
      }),
      { numRuns: 300 },
    );
    // The same kind spoke in a good share of the runs, not only the levels below it.
    expect(sameKind).toBeGreaterThan(60);
  });

  it("is held within FEW_EXPORTS_REACH times the decision estimate either way while this PC has fewer than FEW_EXPORTS exports, none of the export's kind (property)", () => {
    let held = 0;
    fc.assert(
      fc.property(histories(undefined, FEW_EXPORTS - 1), exports(), (history, e) => {
        const now = read(e, history);
        const decision = decide(e, history).seconds;
        if (now.basis !== "pc-scaled" || decision === null || !(decision > 0)) return;
        held++;
        expect(now.seconds!).toBeGreaterThanOrEqual(Math.ceil(decision / FEW_EXPORTS_REACH));
        expect(now.seconds!).toBeLessThanOrEqual(Math.ceil(decision * FEW_EXPORTS_REACH));
      }),
      { numRuns: 300 },
    );
    expect(held).toBeGreaterThan(60);
  });

  it("is moved by one or two exports of another kind at most FEW_EXPORTS_REACH times the decision estimate either way, and follows FEW_EXPORTS that agree (review of art-daddy/artdaddy#303, F5)", () => {
    // The review's case: a one-second 720p export that took two minutes said a 30-minute 1080p export takes 20,796 s, nearly six hours.
    const long: Export = { workload: project({ durationSeconds: 1800 }) };
    const stuck = finished(120, { width: 1280, height: 720, durationSeconds: 1 });
    expect(decide(long, [stuck]).seconds).toBe(1810);
    for (const history of [[stuck], [stuck, stuck]])
      expect(read(long, history)).toMatchObject({ seconds: 1810 * FEW_EXPORTS_REACH, basis: "pc-scaled" });
    // And the other way: ten minutes of 720p in half a minute says it takes 197 s; it reads a third of the decision estimate.
    const quick = finished(30, { width: 1280, height: 720, durationSeconds: 600 });
    expect(read(long, [quick])).toMatchObject({
      seconds: Math.ceil(1810 / FEW_EXPORTS_REACH),
      basis: "pc-scaled",
    });
    // Three exports of another kind that agree this PC takes four times the guess (130 s): they speak.
    const e: Export = { workload: project({ durationSeconds: 120 }) };
    const slow = finished(4 * 130, { width: 1080, height: 1920, durationSeconds: 120 });
    expect(decide(e, [slow, slow, slow]).seconds).toBe(130);
    expect(read(e, [slow, slow])).toMatchObject({ seconds: 130 * FEW_EXPORTS_REACH });
    expect(read(e, [slow, slow, slow])).toMatchObject({ seconds: 4 * 130, basis: "pc-scaled" });
  });

  it("grows with the export's length, whatever this PC has measured (property)", () => {
    fc.assert(
      fc.property(
        exportAndHistory(),
        fc.integer({ min: 1, max: 4 * 3600 }),
        fc.integer({ min: 0, max: 4 * 3600 }),
        ([history, e], length, more) => {
          const shorter = read(
            { ...e, workload: { ...e.workload, durationSeconds: length } },
            history,
          );
          const longer = read(
            { ...e, workload: { ...e.workload, durationSeconds: length + more } },
            history,
          );
          expect(longer.seconds!).toBeGreaterThanOrEqual(shorter.seconds!);
        },
      ),
      { numRuns: 300 },
    );
  });

  it("grows with the export's picture where nothing of its kind has run here (property)", () => {
    // Every measurement is at Best quality and the export at the normal one, so none is of its kind: a kind of its own can say less for a
    // larger picture than another kind's pace says for a smaller one, which is what a measurement is for.
    fc.assert(
      fc.property(
        histories("high"),
        exports(),
        fc.double({ min: 1, max: 4, noNaN: true }),
        (history, e, scale) => {
          const small = read(e, history);
          const large = read(
            {
              ...e,
              workload: {
                ...e.workload,
                width: Math.round(e.workload.width * scale),
                height: Math.round(e.workload.height * scale),
              },
            },
            history,
          );
          expect(large.seconds!).toBeGreaterThanOrEqual(small.seconds!);
          expect(small.basis).not.toBe("same-kind");
        },
      ),
      { numRuns: 300 },
    );
  });

  it("is moved by one absurd export among five at most to the neighbouring export's time (property)", () => {
    fc.assert(
      fc.property(
        fc.array(fc.double({ min: 5, max: 5000, noNaN: true }), { minLength: 4, maxLength: 4 }),
        fc.double({ min: 0.01, max: 1e6, noNaN: true }),
        fc.integer({ min: 0, max: 4 }),
        (times, absurd, at) => {
          const e: Export = { workload: project() };
          const alone = times
            .map((seconds) => read(e, [finished(seconds)]).seconds!)
            .sort((a, b) => a - b);
          const history = times.map((seconds) => finished(seconds));
          history.splice(at, 0, finished(absurd));
          const said = read(e, history).seconds!;
          expect(said).toBeGreaterThanOrEqual(alone[1]);
          expect(said).toBeLessThanOrEqual(alone[2]);
        },
      ),
      { numRuns: 300 },
    );
  });

  it("does not depend on the order of this PC's exports (property)", () => {
    fc.assert(
      fc.property(
        exportAndHistory().chain(([history, e]) =>
          fc.tuple(
            fc.constant(history),
            fc.shuffledSubarray(history, {
              minLength: history.length,
              maxLength: history.length,
            }),
            fc.constant(e),
          ),
        ),
        ([history, shuffled, e]) => {
          expect(read(e, shuffled)).toEqual(read(e, history));
        },
      ),
      { numRuns: 300 },
    );
  });
});

describe("the exports 0.31.0 and 0.32.0 saved (art-daddy/backlog#366)", () => {
  // A test PC's L10 project: ten minutes of vertical video in 180 cuts with music, the end card after it, on the AMD chip. Each record is in
  // the shape its version saved (exportQueue.ts, the measurement and the plan's calibration), with that PC's own numbers: 0.31.0 streamed it
  // in parts, 0.32.0 drew it in segments. No 0.32.1 run of it was recorded: a record 0.32.1 saved is still missing here.
  const L10 = {
    width: 1080,
    height: 1920,
    fps: 30,
    durationSeconds: 602.033,
    visualClips: 180,
    captionClips: 0,
    audioClips: 1,
    peakVisualLayers: 1,
    peakMediaLayers: 1,
  };
  const saved031 = {
    workload: L10,
    output: { width: 1080, height: 1920, fps: 30 },
    quality: "medium",
    engine: "partition-pipes-v1",
    encoder: "chip-amd",
    revision: 2,
    elapsedSeconds: 342.058,
    finalBytes: 631649184,
    memoryBytes: 760606720,
    temporaryBytes: 87150,
    timing: "watched",
  };
  const saved0320 = {
    ...saved031,
    engine: "segments-v1",
    elapsedSeconds: 108.133,
    finalBytes: 633659852,
    memoryBytes: 55377920,
    temporaryBytes: 1085583529,
  };

  afterEach(() => {
    localStorage.clear();
    vi.resetModules();
  });

  async function loaded(saved: object[]): Promise<readonly ExportCalibration[]> {
    localStorage.setItem("artdaddy-export-calibration-v4", JSON.stringify(saved));
    vi.resetModules();
    return (await import("../store/exportJob")).useExportJob.getState().calibrations;
  }

  it("load as they were saved and speak for the same project, each its own time", async () => {
    const l10: Export = { workload: L10, engine: "segments-v1", encoder: "chip-amd" };
    const old = await loaded([saved031]);
    expect(old).toHaveLength(1);
    expect(read(l10, old)).toMatchObject({ seconds: 343, basis: "same-kind" });
    const newer = await loaded([saved0320]);
    expect(newer).toHaveLength(1);
    expect(read(l10, newer)).toMatchObject({ seconds: 109, basis: "same-kind" });
    // Both: the segmented run is of the export's own kind, so the streamed one no longer speaks for it.
    const both = await loaded([saved031, saved0320]);
    expect(both).toHaveLength(2);
    expect(read(l10, both)).toMatchObject({ seconds: 109, basis: "same-kind" });
  });

  it("set this PC's pace for another project: a minute of 1080p on the processor in one pass, which the rule before guessed from its size", async () => {
    const minute: Export = { workload: project() };
    const history = await loaded([saved031, saved0320]);
    const guess = guessOf(minute)!;
    const said = read(minute, history);
    expect(said.basis).toBe("pc-scaled");
    // The chip in parts did ten minutes in under six: this PC is quicker than the guess, which said 70 s.
    expect(said.seconds).toBeLessThan(guess);
    expect(said.seconds).toBe(30);
  });
});

describe("the picture the Export dialog reads (art-daddy/backlog#521)", () => {
  const oneClip = [
    { media_ref: "/video.mp4", source_in: 0, source_out: 2, timeline_in: 0, timeline_out: 2 },
  ];
  const timelineOf = (width: number, height: number): Timeline =>
    ({
      canvas: { width, height, fps: 30 },
      tracks: [{ id: "v0", kind: "video", z: 0, clips: oneClip }],
    }) as unknown as Timeline;

  it("is the picture the render composites, and the dialog chooses the engine the planner chooses, at 2561 x 1439 and every size beside it", () => {
    const sizes: [number, number][] = [[1, 1]];
    for (let width = 2559; width <= 2563; width++)
      for (let height = 1437; height <= 1441; height++) sizes.push([width, height]);
    let streamed = 0;
    for (const [width, height] of sizes) {
      const label = `${width}x${height}`;
      const timeline = timelineOf(width, height);
      const plan = buildRenderCommand(timeline, "/auto.mp4", { engine: "auto" });
      const workload = summarizeRenderWorkload(timeline);
      const output = deliveredPicture(workload, { resolution: "source" });
      const { w, h } = canvasPx(timeline);
      expect({ width: output.width, height: output.height }, label).toEqual({
        width: w,
        height: h,
      });
      expect({ width: output.width, height: output.height }, label).toEqual({
        width: plan.output.width,
        height: plan.output.height,
      });
      expect(dialogCalibrationEngine(workload, output, "quality"), label).toBe(
        plan.selection?.backend,
      );
      if (plan.selection?.backend === "partition-pipes-v1") streamed++;
    }
    // 2561 x 1439 composites at 2562 x 1440, over the one-pass size: the planner streams it, and so does the dialog's reading.
    expect(streamed).toBeGreaterThan(0);
    const odd = buildRenderCommand(timelineOf(2561, 1439), "/odd.mp4", { engine: "auto" });
    expect(odd.selection?.backend).toBe("partition-pipes-v1");
  });

  it("is the picture the render delivers, on the engine the planner chooses, for any canvas (property)", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 8192 }),
        fc.integer({ min: 1, max: 8192 }),
        (width, height) => {
          const timeline = timelineOf(width, height);
          const plan = buildRenderCommand(timeline, "/any.mp4", { engine: "auto" });
          const workload = summarizeRenderWorkload(timeline);
          const output = deliveredPicture(workload, { resolution: "source" });
          expect(output).toEqual(plan.output);
          expect(dialogCalibrationEngine(workload, output, "quality")).toBe(
            plan.selection?.backend,
          );
        },
      ),
      { numRuns: 60 },
    );
  });
});

/** Histories of up to `most` exports (12 when none is given) of a few kinds, every one valid, at the given quality (any, when none is given). */
function histories(quality?: string, most = 12): fc.Arbitrary<ExportCalibration[]> {
  const record = fc
    .record({
      shape: shapes(),
      seconds: fc.double({ min: 0.5, max: 20_000, noNaN: true }),
      encoder: fc.constantFrom<ExportEncoder>("x264-crf", "x264-fast", "chip-amd", "chip-intel"),
      engine: fc.constantFrom<CalibrationEngine>(
        "file-sequence-v1",
        "partition-pipes-v1",
        "segments-v1",
      ),
      quality: quality ? fc.constant(quality) : fc.constantFrom<string>("medium", "high"),
    })
    .map(({ shape, seconds, encoder, engine, quality }) =>
      finished(seconds, shape, { encoder, engine, quality }),
    );
  return fc.array(record, { maxLength: most });
}

/** An export of one of the same few kinds, at the normal quality. */
function exports(): fc.Arbitrary<Export> {
  return fc.record({
    workload: shapes().map((shape) => project(shape)),
    encoder: fc.constantFrom<ExportEncoder>("x264-crf", "x264-fast", "chip-amd", "chip-intel"),
    engine: fc.constantFrom<CalibrationEngine>(
      "file-sequence-v1",
      "partition-pipes-v1",
      "segments-v1",
    ),
  });
}

/** An export and a history in which up to three exports are of the export's own kind, any length: as often as not, the same kind speaks. */
function exportAndHistory(): fc.Arbitrary<[ExportCalibration[], Export]> {
  return fc
    .tuple(
      histories(),
      exports(),
      fc.array(
        fc.record({
          seconds: fc.double({ min: 0.5, max: 20_000, noNaN: true }),
          durationSeconds: fc.integer({ min: 1, max: 3600 }),
        }),
        { maxLength: 3 },
      ),
    )
    .map(([history, e, own]): [ExportCalibration[], Export] => [
      [
        ...history,
        ...own.map(({ seconds, durationSeconds }) =>
          finished(
            seconds,
            { ...e.workload, durationSeconds },
            { encoder: e.encoder, engine: e.engine },
          ),
        ),
      ],
      e,
    ]);
}

function shapes(): fc.Arbitrary<Partial<RenderWorkload>> {
  return fc
    .record({
      picture: fc.constantFrom<[number, number]>(
        [1920, 1080],
        [1080, 1920],
        [1280, 720],
        [3840, 2160],
      ),
      fps: fc.constantFrom(24, 30, 60),
      durationSeconds: fc.integer({ min: 1, max: 3600 }),
      layers: fc.integer({ min: 1, max: 3 }),
    })
    .map(({ picture: [width, height], fps, durationSeconds, layers }) => ({
      width,
      height,
      fps,
      durationSeconds,
      peakVisualLayers: layers,
      peakMediaLayers: layers,
    }));
}
