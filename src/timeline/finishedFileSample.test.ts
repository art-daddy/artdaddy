import fc from "fast-check";
import { describe, expect, it } from "vitest";

import { decodeSample, framesOf, SAMPLE } from "./finishedFileSample";

/** What ffprobe reads for `-read_intervals` from a whole file of `frames` frames at `fps` whose key frames fall every
 *  `keyEvery` frames: a window with no start reads on from where the last one stopped (the first, from the first frame);
 *  one with a start seeks to the key frame at or before it; `+#N` reads N packets, or up to the last frame if fewer remain.
 *  The real ffprobe is held to this reading in finishedFileCheck.smoke.e2e.ts. */
function modelRead(intervals: string, frames: number, fps: number, keyEvery: number) {
  let position = 0;
  const windows: { from: number; to: number }[] = [];
  for (const interval of intervals.split(",")) {
    const [start, end] = interval.split("%");
    let from = position;
    if (start !== "") {
      const frameAt = Math.min(frames - 1, Math.floor(Number(start) * fps + 1e-9));
      from = Math.floor(frameAt / keyEvery) * keyEvery;
    }
    const to = end === "" ? frames : Math.min(frames, from + Number(end.slice(2)));
    windows.push({ from, to });
    position = to;
  }
  return { windows, packets: windows.reduce((sum, w) => sum + (w.to - w.from), 0) };
}

const RATES = [23.976, 24, 25, 29.97, 30, 48, 50, 59.94, 60, 120];
const sampledFile = fc.record({
  // Longer than a whole decode, up to four hours.
  duration: fc.double({ min: SAMPLE.wholeUpToSeconds + 1e-3, max: 4 * 3600, noNaN: true }),
  fps: fc.constantFrom(...RATES),
  // From a key frame on every frame to one every 20 seconds at 30 frames a second.
  keyEvery: fc.integer({ min: 1, max: 600 }),
});

describe("the finished-file check's sample (finishedFileSample.ts)", () => {
  it("a whole file always gives the decode at least the packets the check asks for: no good export fails", () => {
    fc.assert(
      fc.property(sampledFile, ({ duration, fps, keyEvery }) => {
        const sample = decodeSample(duration, fps);
        expect(sample.intervals).not.toBeNull();
        expect(
          modelRead(sample.intervals!, sample.frames, fps, keyEvery).packets,
        ).toBeGreaterThanOrEqual(sample.leastPackets);
      }),
      { numRuns: 3000 },
    );
  });

  it("always decodes the first frames and the last frame, and the middle at a quarter, a half and three quarters", () => {
    fc.assert(
      fc.property(sampledFile, ({ duration, fps, keyEvery }) => {
        const sample = decodeSample(duration, fps);
        const { windows } = modelRead(sample.intervals!, sample.frames, fps, keyEvery);
        expect(windows).toHaveLength(SAMPLE.spots + 2);
        // The start: from the first frame, at least the head's seconds.
        expect(windows[0].from).toBe(0);
        expect(windows[0].to).toBeGreaterThanOrEqual(
          Math.min(sample.frames, Math.ceil(SAMPLE.headSeconds * fps)),
        );
        // The end: up to the last frame, from at least the tail's seconds before it.
        const tail = windows.at(-1)!;
        expect(tail.to).toBe(sample.frames);
        expect(tail.from).toBeLessThanOrEqual(sample.frames - Math.floor(SAMPLE.tailSeconds * fps));
        // The spots: at a quarter, a half and three quarters of the file, a whole second each.
        const starts = sample
          .intervals!.split(",")
          .slice(1, -1)
          .map((interval) => Number(interval.split("%")[0]));
        starts.forEach((seconds, index) =>
          expect(
            Math.abs(seconds - (duration * (index + 1)) / (SAMPLE.spots + 1)),
          ).toBeLessThanOrEqual(5e-7),
        );
        windows
          .slice(1, -1)
          .forEach((spot) =>
            expect(spot.to - spot.from).toBe(
              Math.min(Math.ceil(SAMPLE.spotSeconds * fps), sample.frames - spot.from),
            ),
          );
      }),
      { numRuns: 3000 },
    );
  });

  it("decodes about seven seconds plus one key-frame interval, however long the file: the check no longer grows with it", () => {
    fc.assert(
      fc.property(sampledFile, ({ duration, fps, keyEvery }) => {
        const sample = decodeSample(duration, fps);
        const seconds = SAMPLE.headSeconds + SAMPLE.spots * SAMPLE.spotSeconds + SAMPLE.tailSeconds;
        expect(
          modelRead(sample.intervals!, sample.frames, fps, keyEvery).packets,
        ).toBeLessThanOrEqual(Math.ceil(seconds * fps) + SAMPLE.spots + 2 + keyEvery);
      }),
      { numRuns: 3000 },
    );
  });

  it("asks for more than the head alone: a decode that skipped a spot or the end cannot pass", () => {
    fc.assert(
      fc.property(sampledFile, ({ duration, fps }) => {
        const sample = decodeSample(duration, fps);
        const head = Math.ceil(SAMPLE.headSeconds * fps);
        const spots = SAMPLE.spots * Math.ceil(SAMPLE.spotSeconds * fps);
        const tail = Math.floor(SAMPLE.tailSeconds * fps) - 2;
        expect(sample.leastPackets).toBeGreaterThanOrEqual(head + spots + tail);
        expect(sample.leastPackets).toBeLessThanOrEqual(sample.frames);
      }),
      { numRuns: 3000 },
    );
  });

  it("decodes a file of ten seconds or less whole, as every frame was before", () => {
    fc.assert(
      fc.property(
        fc.double({ min: 1 / 240, max: SAMPLE.wholeUpToSeconds, noNaN: true }),
        fc.constantFrom(...RATES),
        (duration, fps) => {
          const sample = decodeSample(duration, fps);
          expect(sample).toEqual({
            intervals: null,
            leastPackets: framesOf(duration, fps),
            frames: framesOf(duration, fps),
          });
        },
      ),
      { numRuns: 1000 },
    );
  });

  it("names an end for every window, so ffprobe never reads a window's end from memory it left unset", () => {
    // ffprobe's parser leaves the end of a window that names none uninitialised, and its reader uses it: an open last window
    // read nothing at random (Linux CI, and 1 run of 25 on Windows), so every window, the last included, ends in `%+#N`.
    fc.assert(
      fc.property(sampledFile, ({ duration, fps }) => {
        const sample = decodeSample(duration, fps);
        expect(sample.intervals).toMatch(/^%\+#\d+(,\d+\.\d{6}%\+#\d+){4}$/);
        expect(Number(sample.intervals!.split("%+#").at(-1))).toBe(sample.frames);
      }),
      { numRuns: 1000 },
    );
  });

  it("is, for a 22-second 4K export at 60 frames a second (E4), the first 2 seconds, 1 second at each quarter and the last 2 seconds", () => {
    expect(decodeSample(1322 / 60, 60)).toEqual({
      intervals: "%+#120,5.508333%+#60,11.016667%+#60,16.525000%+#60,20.033333%+#1322",
      leastPackets: 120 + 3 * 60 + 119,
      frames: 1322,
    });
  });
});
