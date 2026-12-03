// What the history of finished exports keeps as each one is learned (withLearned, learnedHistory in exportOptions.ts), and what the
// estimate reads of it, over generated histories. The estimate says an export will take what the slowest matching earlier one took
// (scaled to its size), so one measurement whose time was not this PC working would hold every later estimate of its kind: on the QA
// build of 3 Dec a project read "about 66 h 34 min (from earlier exports on this PC)" (art-daddy/backlog#366). A later export can
// disprove such a TIME; nothing else a measurement measured goes with it, because the plan decides an export's rung on the memory
// peaks of the same history (exportRung.ts). Every rule here is read through what the app reads: the estimate and the plan.
import fc from "fast-check";
import { describe, expect, it } from "vitest";

import { ENCODER_IDS } from "./exportEncoder";
import {
  EXPORT_SPEED_REVISION,
  OUTRUN_FACTOR,
  estimateExportFromHistory,
  learnedHistory,
  peakSamples,
  withLearned,
  type CalibrationTiming,
  type ExportCalibration,
} from "./exportOptions";
import { GIB, planRung } from "./exportPlan";

/** A finished export as the store keeps it, from a few kinds so that many share one: the picture, layers, quality, engine,
 *  encoder and speed revision are what the estimate matches on; the length, the clips, the time, the memory peak and its rung are
 *  what vary. A measurement may name no encoder, as every one made before encoders were recorded does (the processor's normal one),
 *  and no `timing`, as every one saved before the rule does; or it was learned under the rule (`watched`), or disproved since. */
const measurement: fc.Arbitrary<ExportCalibration> = fc
  .record({
    picture: fc.constantFrom(
      { width: 1920, height: 1080, fps: 30 },
      { width: 1280, height: 720, fps: 30 },
    ),
    layers: fc.integer({ min: 1, max: 2 }),
    quality: fc.constantFrom("medium", "high"),
    engine: fc.constantFrom("file-sequence-v1" as const, "partition-pipes-v1" as const),
    encoder: fc.constantFrom(ENCODER_IDS[0], ENCODER_IDS[1], undefined),
    revision: fc.constantFrom(EXPORT_SPEED_REVISION, EXPORT_SPEED_REVISION - 1),
    durationSeconds: fc.integer({ min: 1, max: 3600 }),
    visualClips: fc.integer({ min: 0, max: 30 }),
    captionClips: fc.integer({ min: 0, max: 4 }),
    audioClips: fc.integer({ min: 0, max: 4 }),
    elapsedSeconds: fc.oneof(
      fc.integer({ min: 1, max: 300_000 }),
      fc.double({ min: 0.5, max: 300_000, noNaN: true }),
    ),
    finalBytes: fc.integer({ min: 1, max: 4_000_000_000 }),
    memoryBytes: fc.option(fc.integer({ min: 1, max: 12 * GIB }), { nil: null }),
    temporaryBytes: fc.option(fc.integer({ min: 0, max: 40 * GIB }), { nil: null }),
    rung: fc.constantFrom(0, 1, 2),
    timing: fc.constantFrom<CalibrationTiming | undefined>(
      undefined,
      undefined,
      "watched",
      "disproved",
    ),
    // For a watched one: its run's longest standstill, as a share of its time (more than all of it: rounding).
    standstill: fc.option(fc.double({ min: 0.01, max: 1.2, noNaN: true }), { nil: undefined }),
  })
  .map((m): ExportCalibration => ({
    workload: {
      width: m.picture.width,
      height: m.picture.height,
      fps: m.picture.fps,
      durationSeconds: m.durationSeconds,
      visualClips: m.visualClips,
      captionClips: m.captionClips,
      audioClips: m.audioClips,
      peakVisualLayers: m.layers,
      peakMediaLayers: m.layers,
    },
    output: m.picture,
    quality: m.quality,
    engine: m.engine,
    ...(m.encoder === undefined ? {} : { encoder: m.encoder }),
    revision: m.revision,
    elapsedSeconds: m.elapsedSeconds,
    finalBytes: m.finalBytes,
    memoryBytes: m.memoryBytes,
    temporaryBytes: m.temporaryBytes,
    ...(m.rung === 0 ? {} : { rung: m.rung as 1 | 2 }),
    ...(m.timing === undefined ? {} : { timing: m.timing }),
    ...(m.timing === "watched" && m.standstill !== undefined
      ? { standstillSeconds: m.standstill * m.elapsedSeconds }
      : {}),
  }));

/** A measurement saved before the rule: no `timing`. */
const legacy = measurement.map(
  ({ timing: _timing, standstillSeconds: _standstill, ...rest }): ExportCalibration => rest,
);

/** What the estimate says `of`'s own project will take, from `history` alone. */
const said = (of: ExportCalibration, history: readonly ExportCalibration[]) =>
  estimateExportFromHistory(
    of.workload,
    of.output,
    of.quality,
    of.engine,
    history,
    of.encoder ?? "x264-crf",
  ).seconds;

/** Everything the estimate and the plan read of `history` for `of`'s project except the time: the sizes, the memory, the temporary
 *  space, and the rung the plan picks at a few amounts of free memory. */
const resourcesRead = (of: ExportCalibration, history: readonly ExportCalibration[]) => {
  const encoder = of.encoder ?? "x264-crf";
  const { finalBytes, memoryBytes, temporaryBytes } = estimateExportFromHistory(
    of.workload,
    of.output,
    of.quality,
    of.engine,
    history,
    encoder,
  );
  const samples = peakSamples(of.workload, of.output, of.quality, of.engine, history, encoder);
  return {
    finalBytes,
    memoryBytes,
    temporaryBytes,
    samples,
    rungs: [0.5, 2, 6, 16].map((free) => planRung({ samples, freeBytes: free * GIB }).rung),
  };
};

/** A measurement without its `timing`: what is left once the word on its time is set aside. */
const measured = ({ timing: _timing, ...rest }: ExportCalibration) => rest;

/** Whether `later` is a time the estimate reads that can disprove another: the current speed revision, not itself disproved, a time. */
const canDisprove = (later: ExportCalibration) =>
  later.revision === EXPORT_SPEED_REVISION &&
  later.timing !== "disproved" &&
  Number.isFinite(later.elapsedSeconds) &&
  later.elapsedSeconds > 0;

const LIMIT = 24;
const history = fc.array(measurement, { maxLength: LIMIT - 1 });

describe("withLearned: the history once a finished export is learned", () => {
  it("keeps every earlier measurement in its order and the new one last, up to the limit, and changes nothing of one but the word on its time", () => {
    fc.assert(
      fc.property(fc.array(measurement, { maxLength: 40 }), measurement, (earlier, sample) => {
        const after = withLearned(earlier, sample, LIMIT);
        expect(after.at(-1)).toBe(sample);
        const kept = earlier.slice(-(LIMIT - 1));
        expect(after.length).toBe(kept.length + 1);
        after.slice(0, -1).forEach((entry, index) => {
          expect(measured(entry)).toEqual(measured(kept[index]));
          if (entry.timing !== kept[index].timing) expect(entry.timing).toBe("disproved");
        });
      }),
      { numRuns: 300 },
    );
  });

  it("never changes what the estimate's sizes and memory, or the plan's rung, read for any project", () => {
    fc.assert(
      fc.property(history, measurement, measurement, (earlier, sample, other) => {
        const before = [...earlier, sample];
        const after = withLearned(earlier, sample, LIMIT);
        // Every kind in the history, where a time can be disproved, and one that may be in it or not.
        for (const project of [sample, ...earlier, other])
          expect(resourcesRead(project, after)).toEqual(resourcesRead(project, before));
      }),
      { numRuns: 500 },
    );
  });

  it("disproves the time of a measurement saved before the rule exactly when the new one took less than an eighth of it", () => {
    fc.assert(
      fc.property(history, measurement, (earlier, sample) => {
        const after = withLearned(earlier, sample, LIMIT);
        earlier.forEach((entry, index) => {
          if (entry.timing !== undefined) return;
          const of = said(sample, [entry]);
          const shownWrong =
            canDisprove(sample) && of !== null && of > OUTRUN_FACTOR * sample.elapsedSeconds;
          expect(after[index].timing).toBe(shownWrong ? "disproved" : undefined);
        });
      }),
      { numRuns: 500 },
    );
  });

  it("right after an export, no time saved before the rule that still counts says more than eight times what it took", () => {
    fc.assert(
      fc.property(fc.array(legacy, { maxLength: LIMIT - 1 }), measurement, (earlier, sample) => {
        fc.pre(canDisprove(sample));
        const counted = said(sample, withLearned(earlier, sample, LIMIT));
        expect(counted).not.toBeNull();
        expect(counted!).toBeLessThanOrEqual(Math.ceil(OUTRUN_FACTOR * sample.elapsedSeconds));
      }),
      { numRuns: 500 },
    );
  });

  // QA's row N and the review's heavy project (art-daddy/backlog#366): a learned time its run's standstill explains is disproved by a
  // faster run of its kind; one its run's work explains (a heavy project that moved for longer than it stood still, or whose moving
  // alone says more than eight times the faster run's time) never is.
  it("never touches one already disproved, nor a learned one whose run's moving explains its time", () => {
    fc.assert(
      fc.property(history, measurement, (earlier, sample) => {
        const after = withLearned(earlier, sample, LIMIT);
        earlier.forEach((entry, index) => {
          const standstill = entry.standstillSeconds ?? 0;
          const moving = entry.elapsedSeconds - standstill;
          const work =
            moving > standstill ||
            (moving > 0 &&
              (said(sample, [{ ...entry, elapsedSeconds: moving }]) ?? 0) >
                OUTRUN_FACTOR * sample.elapsedSeconds);
          if (entry.timing === "disproved" || (entry.timing === "watched" && work))
            expect(after[index]).toBe(entry);
        });
      }),
      { numRuns: 400 },
    );
  });

  it("right after an export, a learned time that still counts and says more than eight times what it took is its run's work", () => {
    fc.assert(
      fc.property(history, measurement, (earlier, sample) => {
        fc.pre(canDisprove(sample));
        const after = withLearned(earlier, sample, LIMIT);
        const limit = OUTRUN_FACTOR * sample.elapsedSeconds;
        after.slice(0, -1).forEach((entry) => {
          if (entry.timing !== "watched") return;
          const of = said(sample, [entry]);
          if (of === null || of <= limit) return;
          const standstill = entry.standstillSeconds ?? 0;
          const moving = entry.elapsedSeconds - standstill;
          // It moved for longer than it stood still, or its moving alone says more than that.
          const work =
            moving > standstill ||
            (moving > 0 && (said(sample, [{ ...entry, elapsedSeconds: moving }]) ?? 0) > limit);
          expect(work).toBe(true);
        });
      }),
      { numRuns: 500 },
    );
  });

  it("disproves a learned time that its run's standstill explains, when a run of its kind took less than an eighth of it", () => {
    fc.assert(
      fc.property(measurement, fc.double({ min: 0.93, max: 1, noNaN: true }), (sample, share) => {
        fc.pre(canDisprove(sample));
        // Of its very kind, standing still for `share` of a time a hundred times the new one's.
        const elapsedSeconds = sample.elapsedSeconds * 100;
        const waited: ExportCalibration = {
          ...measured(sample),
          timing: "watched",
          elapsedSeconds,
          standstillSeconds: elapsedSeconds * share,
        };
        const moving = elapsedSeconds * (1 - share);
        fc.pre(
          moving <= 0 ||
            (said(sample, [{ ...waited, elapsedSeconds: moving }]) ?? 0) <=
              OUTRUN_FACTOR * sample.elapsedSeconds,
        );
        expect(withLearned([waited], sample, LIMIT)[0].timing).toBe("disproved");
      }),
      { numRuns: 300 },
    );
  });

  it("changes nothing for a new measurement whose time the estimate does not read: an older revision, a disproved one, none at all", () => {
    fc.assert(
      fc.property(
        history,
        measurement,
        fc.constantFrom<Partial<ExportCalibration>>(
          { revision: EXPORT_SPEED_REVISION - 1 },
          { timing: "disproved" },
          { elapsedSeconds: 0 },
          { elapsedSeconds: -1 },
          { elapsedSeconds: Number.NaN },
          { elapsedSeconds: Number.POSITIVE_INFINITY },
        ),
        (earlier, sample, unread) => {
          // An earlier measurement of its very kind, saved before the rule and far slower, is always there to be disproved.
          const sameKind: ExportCalibration = {
            ...measured(sample),
            revision: EXPORT_SPEED_REVISION,
            elapsedSeconds: 1e9,
          };
          const before = [...earlier, sameKind];
          const timeless = {
            ...sample,
            revision: EXPORT_SPEED_REVISION,
            timing: undefined,
            ...unread,
          };
          expect(withLearned(before, timeless, LIMIT)).toEqual([...before, timeless]);
        },
      ),
      { numRuns: 300 },
    );
  });
});

describe("learnedHistory: a saved history read the way it was learned", () => {
  it("leaves no time saved before the rule counting that a later counted time shows more than eight times too slow", () => {
    fc.assert(
      fc.property(fc.array(measurement, { maxLength: 40 }), (saved) => {
        const read = learnedHistory(saved, LIMIT);
        expect(read.length).toBe(Math.min(saved.length, LIMIT));
        read.forEach((later, j) => {
          if (!canDisprove(later)) return;
          for (const earlier of read.slice(0, j)) {
            if (earlier.timing !== undefined) continue;
            const of = said(later, [earlier]);
            if (of !== null) expect(of).toBeLessThanOrEqual(OUTRUN_FACTOR * later.elapsedSeconds);
          }
        });
      }),
      { numRuns: 400 },
    );
  });

  it("never changes what the plan and the sizes read of a saved history", () => {
    fc.assert(
      fc.property(fc.array(measurement, { maxLength: LIMIT }), measurement, (saved, other) => {
        const read = learnedHistory(saved, LIMIT);
        for (const project of [...saved, other])
          expect(resourcesRead(project, read)).toEqual(resourcesRead(project, saved));
      }),
      { numRuns: 400 },
    );
  });

  it("reads a history it read before back unchanged: what is saved is what the next session reads", () => {
    fc.assert(
      fc.property(fc.array(measurement, { maxLength: 40 }), (saved) => {
        const read = learnedHistory(saved, LIMIT);
        expect(learnedHistory(read, LIMIT)).toEqual(read);
      }),
      { numRuns: 300 },
    );
  });

  it("one export that waited hours stops counting at the next export of the same project that did not, and keeps the rest", () => {
    const project: ExportCalibration = {
      workload: {
        width: 1920,
        height: 1080,
        fps: 30,
        durationSeconds: 240,
        visualClips: 6,
        captionClips: 1,
        audioClips: 1,
        peakVisualLayers: 2,
        peakMediaLayers: 2,
      },
      output: { width: 1920, height: 1080, fps: 30 },
      quality: "medium",
      engine: "file-sequence-v1",
      encoder: "x264-crf",
      revision: EXPORT_SPEED_REVISION,
      elapsedSeconds: 240,
      finalBytes: 90_000_000,
      memoryBytes: 1.2 * GIB,
      temporaryBytes: null,
    };
    const waited = { ...project, elapsedSeconds: 66 * 3600 + 34 * 60, memoryBytes: 2.5 * GIB };
    expect(said(project, learnedHistory([waited], LIMIT))).toBe(waited.elapsedSeconds);
    const read = learnedHistory([waited, project], LIMIT);
    expect(said(project, read)).toBe(240);
    expect(read).toEqual([{ ...waited, timing: "disproved" }, project]);
    // A measurement that names no encoder (every one made before encoders were recorded) is the processor's normal one, on
    // either side.
    const unnamed = ({ encoder: _encoder, ...rest }: ExportCalibration): ExportCalibration => rest;
    expect(said(project, learnedHistory([unnamed(waited), project], LIMIT))).toBe(240);
    expect(said(project, learnedHistory([waited, unnamed(project)], LIMIT))).toBe(240);

    // Learned under the rule: a run that stood still for three quarters of its time is disproved by one 10 times faster when its
    // moving is within 8 times of it; one whose moving alone is 10 times slower keeps its time, as does one that never stood still.
    const learned = (elapsedSeconds: number, standstillSeconds?: number): ExportCalibration => ({
      ...project,
      timing: "watched",
      elapsedSeconds,
      ...(standstillSeconds === undefined ? {} : { standstillSeconds }),
    });
    const fast = learned(24);
    expect(withLearned([learned(240, 180)], fast, LIMIT)[0].timing).toBe("disproved");
    expect(withLearned([learned(240, 241)], fast, LIMIT)[0].timing).toBe("disproved"); // all of it, rounded up
    expect(withLearned([learned(960, 720)], fast, LIMIT)[0].timing).toBe("watched");
    expect(withLearned([learned(240)], fast, LIMIT)[0].timing).toBe("watched");
    expect(withLearned([learned(240, 100)], fast, LIMIT)[0].timing).toBe("watched");
  });
});

describe("estimateExportFromHistory: a disproved time", () => {
  it("never counts toward the time, and takes nothing else from the estimate", () => {
    fc.assert(
      fc.property(
        fc.array(fc.tuple(legacy, fc.boolean()), { maxLength: LIMIT }),
        measurement,
        (marked, project) => {
          const saved = marked.map(([entry]) => entry);
          const judged = marked.map(([entry, disproved]) =>
            disproved ? { ...entry, timing: "disproved" as const } : entry,
          );
          const counted = marked.filter(([, disproved]) => !disproved).map(([entry]) => entry);
          expect(said(project, judged)).toBe(said(project, counted));
          expect(resourcesRead(project, judged)).toEqual(resourcesRead(project, saved));
        },
      ),
      { numRuns: 400 },
    );
  });
});
