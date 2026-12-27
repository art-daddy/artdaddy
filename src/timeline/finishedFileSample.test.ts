import fc from "fast-check";
import { describe, expect, it } from "vitest";

import { decodePlan, framesOf, SAMPLE, sampleSpots } from "./finishedFileSample";

/** A whole H.264 file as the demuxer hands it to ffprobe: `frames` frames at `fps`; a key frame every `keyEvery` frames
 *  and at each of `cuts` (a scene cut), every group closed; and up to `bFrames` B-frames between two reference frames.
 *  A B-frame is stored after the reference frame shown after it, so the packets come in another order than the frames.
 *  The real ffprobe is held to this reading in finishedFileCheck.smoke.e2e.ts. */
interface File {
  frames: number;
  fps: number;
  keyEvery: number;
  cuts: ReadonlySet<number>;
  bFrames: number;
}

const isKey = (file: File, frame: number): boolean =>
  frame % file.keyEvery === 0 || file.cuts.has(frame);

/** The key frame shown at or before `frame`. */
function keyAtOrBefore(file: File, frame: number): number {
  let key = Math.max(0, Math.min(frame, file.frames - 1));
  while (key > 0 && !isKey(file, key)) key--;
  return key;
}

/** The frames' packets in the order they are stored, from the key frame `key` on. */
function* packetsFrom(file: File, key: number): Generator<number> {
  for (let start = key; start < file.frames;) {
    let end = start + 1;
    while (end < file.frames && !isKey(file, end)) end++;
    yield start;
    // Each reference frame comes before the B-frames shown between it and the one before; the last frame of a group is a
    // reference, so no B-frame waits on the next group.
    for (let previous = start; previous < end - 1;) {
      const next = Math.min(previous + file.bFrames + 1, end - 1);
      yield next;
      for (let frame = previous + 1; frame < next; frame++) yield frame;
      previous = next;
    }
    start = end;
  }
}

/** What ffprobe reads for `-read_intervals` from `file`: a window with a start seeks to the key frame shown at or before it
 *  (`<start>`); with none, it reads on from the first frame; `+#N` reads N packets, `+D` until the first packet shown D
 *  seconds or more after the first one it read. Returns the packets read and the frames they hold. */
function modelRead(file: File, intervals: string | null) {
  const read = new Set<number>();
  let packets = 0;
  for (const interval of (intervals ?? "%").split(",")) {
    const [start, end] = interval.split("%");
    const from =
      start === "" ? 0 : keyAtOrBefore(file, Math.floor(Number(start) * file.fps + 1e-9));
    let count = 0;
    let first: number | null = null;
    for (const frame of packetsFrom(file, from)) {
      if (end.startsWith("+#")) {
        if (count >= Number(end.slice(2))) break;
      } else if (end !== "") {
        first ??= frame;
        if (frame / file.fps >= first / file.fps + Number(end.slice(1))) break;
      }
      read.add(frame);
      count++;
    }
    packets += count;
  }
  return { packets, read };
}

/** The times of the key frames the probe's seeks land on, as the real ffprobe answers them (six decimals). */
const landingsOf = (file: File, probe: string): number[] =>
  probe
    .split(",")
    .map((window) =>
      Number(
        (
          keyAtOrBefore(file, Math.floor(Number(window.split("%")[0]) * file.fps + 1e-9)) / file.fps
        ).toFixed(6),
      ),
    );

const RATES = [23.976, 24, 25, 29.97, 30, 48, 50, 59.94, 60, 120];
const sampledFile = fc
  .record({
    // Longer than a whole decode, up to an hour.
    duration: fc.double({ min: SAMPLE.wholeUpToSeconds + 1e-3, max: 3600, noNaN: true }),
    fps: fc.constantFrom(...RATES),
    // From a key frame on every frame to one every 20 seconds at 30 frames a second (x264 and the chips: 250 and 240).
    keyEvery: fc.integer({ min: 1, max: 600 }),
    bFrames: fc.integer({ min: 0, max: SAMPLE.reorderFrames }),
    cuts: fc.array(fc.double({ min: 0, max: 1, noNaN: true }), { maxLength: 8 }),
  })
  .map(({ duration, fps, keyEvery, bFrames, cuts }) => {
    const frames = framesOf(duration, fps);
    const file: File = {
      frames,
      fps,
      keyEvery,
      bFrames,
      cuts: new Set(cuts.map((at) => Math.floor(at * (frames - 1)))),
    };
    return { duration, file };
  });

/** Every frame the sample states it decodes: the first 2 seconds, a second at each spot and the last 2 seconds. */
function stated(duration: number, fps: number): number[] {
  const { frames, starts } = sampleSpots(duration, fps);
  const out: number[] = [];
  const head = Math.min(frames, Math.ceil(SAMPLE.headSeconds * fps));
  for (let frame = 0; frame < head; frame++) out.push(frame);
  starts.forEach((start, index) => {
    const end =
      index === starts.length - 1
        ? frames
        : Math.min(frames, start + Math.ceil(SAMPLE.spotSeconds * fps));
    for (let frame = start; frame < end; frame++) out.push(frame);
  });
  return out;
}

/** The plan for `file`, with the probe answered as the real ffprobe answers it, and what each decode reads. */
function sampled(duration: number, file: File) {
  const spots = sampleSpots(duration, file.fps);
  const plan = decodePlan(duration, file.fps, landingsOf(file, spots.probe!));
  const opening = modelRead(file, plan.opening.intervals);
  const seeked = plan.seeked ? modelRead(file, plan.seeked.intervals) : null;
  return { spots, plan, opening, seeked };
}

describe("the finished-file check's sample (finishedFileSample.ts)", () => {
  it("a whole file always gives each decode at least the packets the check asks for: no good export fails", () => {
    fc.assert(
      fc.property(sampledFile, ({ duration, file }) => {
        const { plan, opening, seeked } = sampled(duration, file);
        expect(opening.packets).toBeGreaterThanOrEqual(plan.opening.leastPackets);
        if (plan.seeked) expect(seeked!.packets).toBeGreaterThanOrEqual(plan.seeked.leastPackets);
      }),
      { numRuns: 3000 },
    );
  });

  it("decodes every frame it states, wherever the key frames fall: the start, a second at each spot and the end", () => {
    fc.assert(
      fc.property(sampledFile, ({ duration, file }) => {
        const { opening, seeked } = sampled(duration, file);
        const missing = stated(duration, file.fps).filter(
          (frame) => !opening.read.has(frame) && !seeked?.read.has(frame),
        );
        expect(missing).toEqual([]);
      }),
      { numRuns: 3000 },
    );
  });

  it("decodes the opening from the first frame without a seek, and every spot it does not reach after one", () => {
    fc.assert(
      fc.property(sampledFile, ({ duration, file }) => {
        const { plan } = sampled(duration, file);
        // The opening has no start: the decoder meets the file's first frame as the decode of every frame met it.
        if (plan.opening.intervals !== null)
          expect(plan.opening.intervals).toMatch(/^%\+\d+\.\d{6}$/);
        // Every other window starts with a seek, and names its end.
        if (plan.seeked)
          expect(plan.seeked.intervals).toMatch(
            /^\d+\.\d{6}%\+(\d+\.\d{6}|#\d+)(,\d+\.\d{6}%\+(\d+\.\d{6}|#\d+))*$/,
          );
      }),
      { numRuns: 3000 },
    );
  });

  it("never decodes more than the whole file would: a sample reads at least a second less, or the file is decoded whole", () => {
    fc.assert(
      fc.property(sampledFile, ({ duration, file }) => {
        const { plan, opening, seeked } = sampled(duration, file);
        if (plan.opening.intervals === null) {
          expect(plan.seeked).toBeNull();
          expect(plan.opening.leastPackets).toBe(file.frames);
          expect(opening.packets).toBe(file.frames);
        } else {
          expect(plan.seeked).not.toBeNull();
          expect(opening.packets + seeked!.packets + Math.ceil(file.fps)).toBeLessThan(file.frames);
        }
      }),
      { numRuns: 3000 },
    );
  });

  it("names an end for every window it seeks, the probe's included, so ffprobe never reads an end it left unset", () => {
    // ffprobe's parser leaves the end of a window that names none uninitialised, and its reader uses it: an open last window
    // read nothing at random (Linux CI, and 1 run of 25 on Windows), so every window ends in `%+#N` or `%+D`.
    fc.assert(
      fc.property(sampledFile, ({ duration, file }) => {
        const { spots } = sampled(duration, file);
        expect(spots.probe).toMatch(/^\d+\.\d{6}%\+#1(,\d+\.\d{6}%\+#1){3}$/);
        expect(spots.starts).toHaveLength(SAMPLE.spots + 1);
      }),
      { numRuns: 1000 },
    );
  });

  it("decodes the whole file when the probe cannot say where the windows start", () => {
    fc.assert(
      fc.property(
        sampledFile,
        fc.oneof(
          fc.constant(null),
          fc.constant([]),
          fc.constant([4, 8, 12]),
          // One packet too many: the seeks did not read what they were asked for.
          fc.constant([4, 8, 12, 16, 20]),
          fc.constant([Number.NaN, 8, 12, 16]),
          fc.constant([-1, 8, 12, 16]),
          // A later spot's key frame is never an earlier one.
          fc.constant([8, 4, 12, 16]),
          // A key frame shown far after the spot it was asked for is no key frame a seek could find.
          fc.constant([1e9, 1e9, 1e9, 1e9]),
        ),
        ({ duration, file }, landings) => {
          expect(decodePlan(duration, file.fps, landings)).toEqual({
            frames: file.frames,
            opening: { intervals: null, leastPackets: file.frames },
            seeked: null,
          });
        },
      ),
      { numRuns: 500 },
    );
    // The same when every key frame named lies inside the file, past its spot by more than a run of B-frames.
    const late = [(450 + 17) / 30, 24, 40, 56];
    expect(decodePlan(60, 30, late).seeked).toBeNull();
    expect(decodePlan(60, 30, [59, 59, 59, 59]).seeked).toBeNull();
  });

  it("takes a key frame shown up to a run of B-frames after its spot (an open group's first pictures come before it), and no later", () => {
    // A minute at 30 frames a second: the quarter's spot is frame 450.
    const keys = (quarter: number) => decodePlan(60, 30, [quarter, 24, 40, 56]);
    expect(keys((450 + SAMPLE.reorderFrames) / 30).seeked).not.toBeNull();
    expect(keys((450 + 0.5 + SAMPLE.reorderFrames) / 30).seeked).not.toBeNull();
    expect(keys((450 + 1 + SAMPLE.reorderFrames) / 30).seeked).toBeNull();
  });

  it("decodes whole a file whose length or rate it cannot sample", () => {
    for (const [duration, fps] of [
      [30, 0],
      [30, -30],
      [30, Number.NaN],
      [30, Number.POSITIVE_INFINITY],
      [Number.NaN, 30],
      [Number.POSITIVE_INFINITY, 30],
    ]) {
      expect(sampleSpots(duration, fps).probe, `${duration} s at ${fps}`).toBeNull();
      expect(
        decodePlan(duration, fps, [4, 8, 12, 16]).seeked,
        `${duration} s at ${fps}`,
      ).toBeNull();
    }
  });

  it("decodes a file of ten seconds or less whole, as every frame was before", () => {
    fc.assert(
      fc.property(
        fc.double({ min: 1 / 240, max: SAMPLE.wholeUpToSeconds, noNaN: true }),
        fc.constantFrom(...RATES),
        (duration, fps) => {
          expect(sampleSpots(duration, fps)).toEqual({
            frames: framesOf(duration, fps),
            starts: [],
            probe: null,
          });
          for (const landings of [[0, 0, 0, 0], []])
            expect(decodePlan(duration, fps, landings)).toEqual({
              frames: framesOf(duration, fps),
              opening: { intervals: null, leastPackets: framesOf(duration, fps) },
              seeked: null,
            });
        },
      ),
      { numRuns: 1000 },
    );
  });

  it("is, for a 22-second 4K export at 60 frames a second with a key frame every 4 seconds (E4), the first 2 seconds, each spot from its key frame and the end", () => {
    const spots = sampleSpots(1322 / 60, 60);
    expect(spots).toEqual({
      frames: 1322,
      starts: [330, 661, 991, 1202],
      probe: "5.508333%+#1,11.025000%+#1,16.525000%+#1,20.041667%+#1",
    });
    expect(decodePlan(1322 / 60, 60, [4, 8, 16, 20])).toEqual({
      frames: 1322,
      opening: { intervals: "%+2.258333", leastPackets: 120 },
      seeked: {
        // 4 s to 6.5 s (the spot at 5.5), 8 s to 12 s (11.0), 16 s to 17.5 s (16.5), and 20 s to the end.
        intervals: "5.508333%+2.758333,11.025000%+4.275000,16.525000%+1.775000,20.041667%+#1322",
        leastPackets: 150 + 241 + 91 + 122,
      },
    });
  });

  it("reads through a spot whose key frame lies before the start ends, and keeps that window in the opening", () => {
    // A 24-second file at 30 frames a second with x264's own key frames (0, 8.33 and 16.67 s): the quarter's key frame is
    // the first frame, so the opening reads on through the quarter's second; the end shares the three quarters' key frame.
    const plan = decodePlan(24, 30, [0, 8.333333, 16.666667, 16.666667]);
    expect(plan.opening).toEqual({ intervals: "%+7.516667", leastPackets: 210 });
    expect(plan.seeked).toEqual({
      intervals: "12.016667%+5.183334,18.016667%+#720",
      leastPackets: 390 - 250 + (720 - 500),
    });
  });

  it("reads windows that share a key frame, or meet, as one, and a window that meets the start with it", () => {
    // A minute at 30 frames a second: the spots at frames 450, 900 and 1350, the end from 1740. The quarter and the half
    // share the key frame at 8 s: one window from it through the half's second.
    expect(decodePlan(60, 30, [8, 8, 40, 56])).toEqual({
      frames: 1800,
      opening: { intervals: "%+2.516667", leastPackets: 60 },
      seeked: {
        intervals: "15.016667%+23.516667,45.016667%+6.516667,58.016667%+#1800",
        leastPackets: 930 - 240 + (1380 - 1200) + (1800 - 1680),
      },
    });
    // The quarter's key frame is where the start ends (2 s): the opening reads on through the quarter. The three quarters'
    // key frame is where the half's window ends (31 s): one window from the half's key frame through the three quarters.
    expect(decodePlan(60, 30, [2, 24, 31, 56])).toEqual({
      frames: 1800,
      opening: { intervals: "%+16.516667", leastPackets: 480 },
      seeked: {
        intervals: "30.016667%+22.516667,58.016667%+#1800",
        leastPackets: 1380 - 720 + (1800 - 1680),
      },
    });
  });
});
