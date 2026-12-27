// The export's time from this PC's own exports (art-daddy/backlog#366). Under the rule before, the estimate kept the SLOWEST matching export,
// so one run that was not the PC at its pace held every later estimate of its kind, and an export of any other kind was the guess from its
// size, whatever this PC had shown. Now each finished export says what this one takes (its time, scaled by the guess's measure of the work
// and by the encoders), and the estimate a person reads (`shownEstimate`) is the upper middle of what they say. It is sure only from
// FEW_EXPORTS exports of exactly its kind; read from one or two of them, or from the narrowest set of other kinds that has any (the same
// encoder family and engine shape, then all of them), it is a rough guess, said so, and held within FEW_EXPORTS_REACH times the guess without
// history either way (review of art-daddy/artdaddy#303, round 2: B2 and S1). What the app decides with by itself (`estimateExport`, the
// decision estimate) is the rule before, number for number (its round 1: F1, F2 and F5). These tests hold the shown estimate to what it
// promises, against the rule before where the promise is a comparison (estimateRule.ts keeps that rule for one release). And the Export dialog
// reads the picture the render composites, an odd canvas made even, so it and the planner choose the same engine (art-daddy/backlog#521), at
// the rate the render draws it (round 1's F6).
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  EXPORT_SPEED_REVISION,
  FEW_EXPORTS,
  FEW_EXPORTS_REACH,
  compositeSize,
  dialogCalibrationEngine,
  estimateExport,
  estimateForDialog,
  guessExportSeconds,
  learnedHistory,
  recordedPicture,
  renderedFps,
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

  it("is sure from FEW_EXPORTS exports of exactly its kind; from fewer, or from other kinds (the same encoder family and engine shape, then every export), it is a rough guess; with none, the guess", () => {
    const e: Export = { workload: project({ durationSeconds: 120 }) };
    const sameKind = (seconds: number) => finished(seconds, { durationSeconds: 120 });
    const otherCanvas = finished(250, { width: 1080, height: 1920, durationSeconds: 120 });
    const onChip = finished(30, { durationSeconds: 120 }, { encoder: "chip-amd" });
    expect(FEW_EXPORTS).toBe(3);
    const sure = read(e, [sameKind(96), sameKind(84), sameKind(90), otherCanvas, onChip]);
    expect(sure).toMatchObject({ seconds: 90, basis: "same-kind" });
    expect(sure.secondsGuessed).toBeUndefined();
    // One or two of its kind say its time, and it is still a rough guess (review of art-daddy/artdaddy#303, round 2, B2).
    for (const few of [[sameKind(90)], [sameKind(84), sameKind(90)]])
      expect(read(e, [...few, otherCanvas, onChip])).toMatchObject({
        seconds: 90,
        basis: "few-of-kind",
        secondsGuessed: true,
      });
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

  it("reads a segmented export from the streamed ones of its kind until it has its own, as the rule before did, and calls that a rough guess", () => {
    const shape = { durationSeconds: 900, visualClips: 40 };
    const e: Export = { workload: project(shape), engine: "segments-v1", encoder: "chip-amd" };
    const streamed = finished(300, shape, { engine: "partition-pipes-v1", encoder: "chip-amd" });
    expect(read(e, [streamed])).toMatchObject({
      seconds: 300,
      basis: "pc-scaled",
      secondsGuessed: true,
    });
    // One segmented run of its own kind speaks before the streamed one, as a rough guess: no further below the guess without history than
    // FEW_EXPORTS_REACH times (the guess says 607 s; the run took 120 s).
    const segmented = finished(120, shape, { engine: "segments-v1", encoder: "chip-amd" });
    const guess = guessOf(e)!;
    expect(guess).toBe(607);
    expect(read(e, [streamed, segmented])).toMatchObject({
      seconds: Math.ceil(guess / FEW_EXPORTS_REACH),
      basis: "few-of-kind",
    });
    expect(read(e, [streamed, segmented, segmented, segmented])).toMatchObject({
      seconds: 120,
      basis: "same-kind",
    });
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
    // Enough of its kind made it sure in a good share of the runs, not only the levels below.
    expect(sameKind).toBeGreaterThan(45);
  });

  it("holds a rough time within FEW_EXPORTS_REACH times the guess without history either way, whatever this PC has measured (property; review of art-daddy/artdaddy#303, round 2, S1)", () => {
    let held = 0;
    let fewOfKind = 0;
    fc.assert(
      fc.property(exportAndHistory(), ([history, e]) => {
        const now = read(e, history);
        if (now.basis !== "pc-scaled" && now.basis !== "few-of-kind") return;
        held++;
        if (now.basis === "few-of-kind") fewOfKind++;
        const guess = guessOf(e)!;
        expect(now.seconds!).toBeGreaterThanOrEqual(Math.ceil(guess / FEW_EXPORTS_REACH));
        expect(now.seconds!).toBeLessThanOrEqual(guess * FEW_EXPORTS_REACH);
      }),
      { numRuns: 300 },
    );
    expect(held).toBeGreaterThan(60);
    expect(fewOfKind).toBeGreaterThan(20);
  });

  it("moves a 30-minute export on the chip at most to three times its guess for one second of the processor that took two minutes, whatever the decision estimate says (review of art-daddy/artdaddy#303, round 2, S1)", () => {
    const long: Export = { workload: project({ durationSeconds: 1800 }), encoder: "chip-amd" };
    const oneSecond = finished(120, { durationSeconds: 1 });
    // The rule before carries the processor's one second to the chip, 1,800 times over: 40 hours, and the app decides with that, as before.
    expect(decide(long, [oneSecond]).seconds).toBe(144_000);
    // What it says by its pace, 13,164 s, is past the reach: a person reads three times the guess without history (1,207 s), a rough guess.
    const guess = guessOf(long)!;
    expect(guess).toBe(1207);
    expect(read(long, [oneSecond])).toMatchObject({
      seconds: guess * FEW_EXPORTS_REACH,
      basis: "pc-scaled",
      secondsGuessed: true,
    });
  });

  it("is moved by one or two exports of another kind at most FEW_EXPORTS_REACH times the guess without history either way, and follows FEW_EXPORTS of its own kind beyond it (review of art-daddy/artdaddy#303, F5)", () => {
    // The review's case: a one-second 720p export that took two minutes said a 30-minute 1080p export takes 20,796 s, nearly six hours.
    const long: Export = { workload: project({ durationSeconds: 1800 }) };
    const stuck = finished(120, { width: 1280, height: 720, durationSeconds: 1 });
    expect(guessOf(long)).toBe(1810);
    for (const history of [[stuck], [stuck, stuck], [stuck, stuck, stuck]])
      expect(read(long, history)).toMatchObject({
        seconds: 1810 * FEW_EXPORTS_REACH,
        basis: "pc-scaled",
      });
    // And the other way: ten minutes of 720p in half a minute says it takes 197 s; it reads a third of the guess.
    const quick = finished(30, { width: 1280, height: 720, durationSeconds: 600 });
    expect(read(long, [quick])).toMatchObject({
      seconds: Math.ceil(1810 / FEW_EXPORTS_REACH),
      basis: "pc-scaled",
    });
    // Three exports of another kind that agree this PC takes four times the guess (130 s) are still held at three times it; three of
    // exactly its kind that say the same are sure, and speak.
    const e: Export = { workload: project({ durationSeconds: 120 }) };
    const otherKind = finished(4 * 130, { width: 1080, height: 1920, durationSeconds: 120 });
    expect(read(e, [otherKind, otherKind, otherKind])).toMatchObject({
      seconds: 130 * FEW_EXPORTS_REACH,
      basis: "pc-scaled",
    });
    const ownKind = finished(4 * 130, { durationSeconds: 120 });
    expect(read(e, [ownKind, ownKind, ownKind])).toMatchObject({
      seconds: 4 * 130,
      basis: "same-kind",
    });
  });

  it("gives no time, never zero, for an export with nothing to draw, whatever this PC has measured (review of art-daddy/artdaddy#303, F7)", async () => {
    const before = await ruleBefore();
    const empty: Export = {
      workload: project({ durationSeconds: 0, visualClips: 0, audioClips: 0 }),
    };
    const history = [finished(60), finished(60), finished(60)];
    // The rule before scales its exports of the same kind to no length at all: zero seconds.
    expect(readWith(before, empty, history).seconds).toBe(0);
    for (const known of [[], history]) {
      expect(read(empty, known).seconds).toBeNull();
      expect(
        estimateForDialog(
          empty.workload,
          { resolution: "source", quality: "medium", fps: null, mode: "quality" },
          known,
        ).seconds,
      ).toBeNull();
    }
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

  it("is moved by one absurd export among five of its kind at most to the neighbouring export's time (property)", () => {
    fc.assert(
      fc.property(
        fc.array(fc.double({ min: 5, max: 5000, noNaN: true }), { minLength: 4, maxLength: 4 }),
        fc.double({ min: 0.01, max: 1e6, noNaN: true }),
        fc.integer({ min: 0, max: 4 }),
        (times, absurd, at) => {
          const e: Export = { workload: project() };
          // Each export of exactly its project says its own time again.
          const alone = times.map((seconds) => Math.ceil(seconds)).sort((a, b) => a - b);
          const history = times.map((seconds) => finished(seconds));
          history.splice(at, 0, finished(absurd));
          const said = read(e, history);
          expect(said.basis).toBe("same-kind");
          expect(said.seconds!).toBeGreaterThanOrEqual(alone[1]);
          expect(said.seconds!).toBeLessThanOrEqual(alone[2]);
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

  it("load as they were saved and speak for the same project, each its own time, the segmented run as a rough guess until three are sure", async () => {
    const l10: Export = { workload: L10, engine: "segments-v1", encoder: "chip-amd" };
    // The guess without history: 409 s on the chip.
    expect(guessOf(l10)).toBe(409);
    // The streamed run of 0.31.0 is not of the segmented export's kind: what it says is a rough guess (review of art-daddy/artdaddy#303,
    // round 2, B2: the rule of round 2 called it the same kind, 343 s, for a segmented run that took 108 s).
    const old = await loaded([saved031]);
    expect(old).toHaveLength(1);
    expect(read(l10, old)).toMatchObject({
      seconds: 343,
      basis: "pc-scaled",
      secondsGuessed: true,
    });
    // One segmented run of 0.32.0, of its kind: a rough guess, no further below the guess than a third of it.
    const newer = await loaded([saved0320]);
    expect(newer).toHaveLength(1);
    expect(read(l10, newer)).toMatchObject({
      seconds: 137,
      basis: "few-of-kind",
      secondsGuessed: true,
    });
    // Both: the segmented run is of the export's own kind, so the streamed one no longer speaks for it.
    const both = await loaded([saved031, saved0320]);
    expect(both).toHaveLength(2);
    expect(read(l10, both)).toMatchObject({ seconds: 137, basis: "few-of-kind" });
    // Three segmented runs of it make its time sure: its own, 109 s.
    const sure = await loaded([saved031, saved0320, saved0320, saved0320]);
    expect(read(l10, sure)).toMatchObject({ seconds: 109, basis: "same-kind" });
    expect(read(l10, sure).secondsGuessed).toBeUndefined();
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

describe("the picture the Export dialog reads for the time a person reads (art-daddy/backlog#521)", () => {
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
      const output = recordedPicture(workload, { resolution: "source" });
      const { w, h } = canvasPx(timeline);
      expect({ width: output.width, height: output.height }, label).toEqual({
        width: w,
        height: h,
      });
      expect({ width: output.width, height: output.height }, label).toEqual({
        width: plan.output.width,
        height: plan.output.height,
      });
      expect(
        dialogCalibrationEngine(workload, output, "quality", {}, "medium", compositeSize(workload)),
        label,
      ).toBe(plan.selection?.backend);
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
          const output = recordedPicture(workload, { resolution: "source" });
          expect(output).toEqual(plan.output);
          expect(
            dialogCalibrationEngine(
              workload,
              output,
              "quality",
              {},
              "medium",
              compositeSize(workload),
            ),
          ).toBe(plan.selection?.backend);
        },
      ),
      { numRuns: 60 },
    );
  });
});

describe("the rate the Export dialog reads (review of art-daddy/artdaddy#303, F6)", () => {
  const timelineAt = (fps: number): Timeline =>
    ({
      canvas: { width: 1920, height: 1080, fps },
      tracks: [
        {
          id: "v0",
          kind: "video",
          z: 0,
          clips: [
            {
              media_ref: "/video.mp4",
              source_in: 0,
              source_out: 2,
              timeline_in: 0,
              timeline_out: 2,
            },
          ],
        },
      ],
    }) as unknown as Timeline;
  const settings = { resolution: "source", quality: "medium", fps: null, mode: "quality" } as const;

  it("is the rate the render delivers, a canvas rate that is not whole cut to a whole one, as the render cuts it", () => {
    for (const fps of [23.976, 25, 29.97, 30, 59.94, 60]) {
      const timeline = timelineAt(fps);
      const plan = buildRenderCommand(timeline, "/rate.mp4", { engine: "auto" });
      const workload = summarizeRenderWorkload(timeline);
      expect(workload.fps, String(fps)).toBe(fps);
      expect(plan.output.fps, String(fps)).toBe(renderedFps(fps));
      expect(recordedPicture(workload, { resolution: "source" }), String(fps)).toEqual(plan.output);
    }
  });

  it("finds this PC's exports of a 29.97 project again by the rate they recorded, so three of them make the next one's time sure", () => {
    const timeline = timelineAt(29.97);
    const plan = buildRenderCommand(timeline, "/rate.mp4", { engine: "auto" });
    // As the export saves its record (render.ts, the plan's calibration): the project at its own rate, the picture at the rate drawn.
    const saved = (seconds: number): ExportCalibration =>
      finished(
        seconds,
        {},
        {
          workload: plan.workload,
          output: plan.output,
          engine: plan.selection?.backend ?? "file-sequence-v1",
          encoder: plan.encoder ?? "x264-crf",
        },
      );
    expect(plan.output.fps).toBe(29);
    const history = [saved(40), saved(44), saved(42)];
    const workload = summarizeRenderWorkload(timeline);
    expect(estimateForDialog(workload, settings, history)).toMatchObject({
      seconds: 42,
      guessed: false,
      basis: "same-kind",
    });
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

/** An export and a history in which up to FEW_EXPORTS + 1 exports are of the export's own kind, any length: often enough to make its time sure,
 *  as often one or two of its kind, or none. */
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
        { maxLength: FEW_EXPORTS + 1 },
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
