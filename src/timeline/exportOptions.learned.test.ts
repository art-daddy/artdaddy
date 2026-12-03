// What the history of finished exports keeps as each one is learned (withLearned, learnedHistory in exportOptions.ts), over
// generated histories. The estimate says an export will take what the slowest matching earlier one took (scaled to its size), so
// one measurement whose time was not this PC working would hold every later estimate of its kind: on the QA build of 3 Dec a
// project read "about 66 h 34 min (from earlier exports on this PC)" (art-daddy/backlog#366). Every rule here is read through
// the estimate itself, the figure a person is shown.
import fc from "fast-check";
import { describe, expect, it } from "vitest";

import { ENCODER_IDS } from "./exportEncoder";
import {
  EXPORT_SPEED_REVISION,
  OUTRUN_FACTOR,
  estimateExportFromHistory,
  learnedHistory,
  withLearned,
  type ExportCalibration,
} from "./exportOptions";

/** A finished export as the store keeps it, from a few kinds so that many share one: the picture, layers, quality, engine,
 *  encoder and speed revision are what the estimate matches on; the length, the clips and the time are what vary. A
 *  measurement may name no encoder, as every one made before encoders were recorded does: it is the processor's normal one. */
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
    memoryBytes: fc.option(fc.integer({ min: 1, max: 32_000_000_000 }), { nil: null }),
  })
  .map((m) => ({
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
    temporaryBytes: null,
  }));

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

const isSubsequence = <T>(part: readonly T[], whole: readonly T[]) => {
  let at = 0;
  for (const item of whole) if (at < part.length && part[at] === item) at++;
  return at === part.length;
};

const LIMIT = 24;
const history = fc.array(measurement, { maxLength: LIMIT - 1 });

describe("withLearned: the history once a finished export is learned", () => {
  it("keeps the new measurement last, the earlier ones in their order, nothing invented, at most the limit", () => {
    fc.assert(
      fc.property(fc.array(measurement, { maxLength: 40 }), measurement, (earlier, sample) => {
        const after = withLearned(earlier, sample, LIMIT);
        expect(after.at(-1)).toBe(sample);
        expect(after.length).toBeLessThanOrEqual(LIMIT);
        expect(isSubsequence(after.slice(0, -1), earlier)).toBe(true);
      }),
      { numRuns: 300 },
    );
  });

  it("right after an export, the estimate of its own project is at most eight times what it took", () => {
    fc.assert(
      fc.property(history, measurement, (earlier, sample) => {
        fc.pre(sample.revision === EXPORT_SPEED_REVISION);
        const seconds = said(sample, withLearned(earlier, sample, LIMIT));
        expect(seconds).not.toBeNull();
        expect(seconds!).toBeLessThanOrEqual(Math.ceil(OUTRUN_FACTOR * sample.elapsedSeconds));
      }),
      { numRuns: 500 },
    );
  });

  it("drops only measurements that say more than eight times what the new one took: another kind, or a slower one within that, stays", () => {
    fc.assert(
      fc.property(history, measurement, (earlier, sample) => {
        const after = withLearned(earlier, sample, LIMIT);
        for (const entry of earlier) {
          const of = said(sample, [entry]);
          const shownWrong =
            sample.revision === EXPORT_SPEED_REVISION &&
            of !== null &&
            of > OUTRUN_FACTOR * sample.elapsedSeconds;
          expect(after.includes(entry)).toBe(!shownWrong);
        }
      }),
      { numRuns: 500 },
    );
  });

  it("drops nothing for a measurement the estimate does not read (an older speed revision)", () => {
    fc.assert(
      fc.property(history, measurement, (earlier, sample) => {
        const old = { ...sample, revision: EXPORT_SPEED_REVISION - 1 };
        expect(withLearned(earlier, old, LIMIT)).toEqual([...earlier, old]);
      }),
      { numRuns: 200 },
    );
  });

  it("drops nothing for a measurement with no time to compare (none, negative, not a number)", () => {
    fc.assert(
      fc.property(
        history,
        measurement,
        fc.constantFrom(0, -1, Number.NaN, Number.POSITIVE_INFINITY),
        (earlier, sample, elapsedSeconds) => {
          // An earlier measurement of its very kind is always there to be dropped.
          const sameKind = { ...sample, revision: EXPORT_SPEED_REVISION, elapsedSeconds: 60 };
          const before = [...earlier, sameKind];
          const timeless = { ...sameKind, elapsedSeconds };
          expect(withLearned(before, timeless, LIMIT)).toEqual([...before, timeless]);
        },
      ),
      { numRuns: 200 },
    );
  });
});

describe("learnedHistory: a saved history read the way it was learned", () => {
  it("keeps no measurement that a later kept one shows more than eight times too slow, and always the newest", () => {
    fc.assert(
      fc.property(fc.array(measurement, { maxLength: 40 }), (saved) => {
        const kept = learnedHistory(saved, LIMIT);
        if (saved.length > 0) expect(kept.at(-1)).toBe(saved.at(-1));
        expect(isSubsequence(kept, saved)).toBe(true);
        expect(kept.length).toBeLessThanOrEqual(LIMIT);
        kept.forEach((later, j) => {
          if (later.revision !== EXPORT_SPEED_REVISION) return;
          for (const earlier of kept.slice(0, j)) {
            const of = said(later, [earlier]);
            if (of !== null) expect(of).toBeLessThanOrEqual(OUTRUN_FACTOR * later.elapsedSeconds);
          }
        });
      }),
      { numRuns: 400 },
    );
  });

  it("reads a history it kept back unchanged: what is saved is what the next session reads", () => {
    fc.assert(
      fc.property(fc.array(measurement, { maxLength: 40 }), (saved) => {
        const kept = learnedHistory(saved, LIMIT);
        expect(learnedHistory(kept, LIMIT)).toEqual(kept);
      }),
      { numRuns: 300 },
    );
  });

  it("one export that waited hours is dropped by the next export of the same project that did not", () => {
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
      memoryBytes: null,
      temporaryBytes: null,
    };
    const waited = { ...project, elapsedSeconds: 66 * 3600 + 34 * 60 };
    expect(said(project, learnedHistory([waited], LIMIT))).toBe(waited.elapsedSeconds);
    expect(said(project, learnedHistory([waited, project], LIMIT))).toBe(240);
    // A measurement that names no encoder (every one made before encoders were recorded) is the processor's normal one, on
    // either side.
    const unnamed = ({ encoder: _encoder, ...rest }: ExportCalibration): ExportCalibration => rest;
    expect(said(project, learnedHistory([unnamed(waited), project], LIMIT))).toBe(240);
    expect(said(project, learnedHistory([waited, unnamed(project)], LIMIT))).toBe(240);
  });
});
