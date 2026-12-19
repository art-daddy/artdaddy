// The decoder budget (art-daddy/backlog#474, fix 3): the rules that must hold for every command, whatever its inputs and the PC's memory. Each is
// asserted as the rule, not as the arithmetic: the threads given fit in the share they are given from, one more would not, more memory never
// gives fewer, more or bigger inputs never give more, and no command ever gets fewer threads than today's rule gave it.
import fc from "fast-check";
import { describe, expect, it } from "vitest";

import {
  DECODER_SHARE,
  FFMPEG_AUTO_THREADS,
  FRAMES_PER_THREAD,
  UNKNOWN_FRAME_BYTES,
  budgetThreads,
  bytesPerPixel,
  decodedFrameBytes,
  frameFactsOf,
  withinBudget,
} from "./decoderBudget";
import { CEILING_CAP_BYTES, GIB, ceilingBytes } from "./exportPlan";

/** What `threads` frame threads on every input of a command hold, by the budget's own measure. */
const held = (frames: readonly number[], threads: number): number =>
  frames.reduce((total, bytes) => total + bytes * FRAMES_PER_THREAD * threads, 0);
const share = (ceiling: number): number => ceiling * DECODER_SHARE;
/** A source's decoded frame: from a 64 x 64 picture to an 8K one at 16 bits a sample. */
const frameArb = fc.integer({ min: 64 * 64, max: 8192 * 4320 * 6 });
const framesArb = fc.array(frameArb, { minLength: 1, maxLength: 200 });
const ceilingArb = fc.integer({ min: 0, max: CEILING_CAP_BYTES });
/** Today's count (exportOptions.ts `decoderThreads`): ffmpeg's own (null) or a number of threads. */
const todayArb = fc.oneof(fc.constant(null), fc.integer({ min: 1, max: 24 }));

describe("the decoder budget", () => {
  it("gives every input threads that fit together in the share of the ceiling, and no more than fit", () => {
    fc.assert(
      fc.property(framesArb, ceilingArb, (frames, ceiling) => {
        const threads = budgetThreads(frames, ceiling);
        if (threads === null) {
          // ffmpeg's own count: as many as ffmpeg ever gives an input must fit.
          expect(held(frames, FFMPEG_AUTO_THREADS)).toBeLessThanOrEqual(share(ceiling));
          return;
        }
        expect(Number.isInteger(threads)).toBe(true);
        expect(threads).toBeGreaterThanOrEqual(1);
        expect(threads).toBeLessThan(FFMPEG_AUTO_THREADS);
        // One thread each is the floor whatever the memory; above it, what is given fits and one more would not.
        if (threads > 1) expect(held(frames, threads)).toBeLessThanOrEqual(share(ceiling));
        expect(held(frames, threads + 1)).toBeGreaterThan(share(ceiling));
      }),
      { numRuns: 2000 },
    );
  });

  it("never gives fewer threads for more memory, nor more threads for more or bigger inputs", () => {
    const rank = (threads: number | null): number => threads ?? Infinity;
    fc.assert(
      fc.property(framesArb, ceilingArb, ceilingArb, frameArb, (frames, a, b, extra) => {
        const [low, high] = a <= b ? [a, b] : [b, a];
        expect(rank(budgetThreads(frames, low))).toBeLessThanOrEqual(
          rank(budgetThreads(frames, high)),
        );
        expect(rank(budgetThreads([...frames, extra], high))).toBeLessThanOrEqual(
          rank(budgetThreads(frames, high)),
        );
        const bigger = frames.map((bytes, index) => (index === 0 ? bytes + extra : bytes));
        expect(rank(budgetThreads(bigger, high))).toBeLessThanOrEqual(
          rank(budgetThreads(frames, high)),
        );
      }),
      { numRuns: 2000 },
    );
  });

  it("never gives a command fewer threads than today's rule, and gives a command with no ceiling exactly today's", () => {
    fc.assert(
      fc.property(
        todayArb,
        framesArb,
        fc.option(ceilingArb, { nil: undefined }),
        (today, frames, ceiling) => {
          const given = withinBudget(today, frames, ceiling);
          if (ceiling === undefined) {
            expect(given).toBe(today);
            return;
          }
          if (today === null) expect(given).toBeNull();
          else if (given !== null) expect(given).toBeGreaterThanOrEqual(today);
          // Above today's count, what is given is the budget's.
          if (given !== null && today !== null && given > today)
            expect(given).toBe(budgetThreads(frames, ceiling));
        },
      ),
      { numRuns: 2000 },
    );
  });

  it("gives each clip of the projects measured on the lab PC ten threads or more when 8 GiB may be used, and two or more on a PC with 2 GiB free", () => {
    const hd = decodedFrameBytes({ width: 1920, height: 1080, pixFmt: "yuv420p" });
    const vertical = decodedFrameBytes({ width: 1080, height: 1920, pixFmt: "yuv420p" });
    const uhd = decodedFrameBytes({ width: 3840, height: 2160, pixFmt: "yuv420p" });
    const projects = {
      "2-minute HD edit, 14 clips (T3)": Array(14).fill(hd),
      "16 layers of HD (D16)": Array(16).fill(hd),
      "a 10-minute vertical edit's producer, 12 clips (L10)": Array(12).fill(vertical),
      "three 4K clips (E1)": Array(3).fill(uhd),
    };
    for (const [name, frames] of Object.entries(projects)) {
      const roomy = budgetThreads(frames, ceilingBytes(40 * GIB));
      expect(roomy === null || roomy >= 10, `${name}: ${roomy}`).toBe(true);
      const small = budgetThreads(frames, ceilingBytes(2 * GIB));
      expect(small, name).not.toBeNull();
      expect(small!, name).toBeGreaterThan(1);
      expect(held(frames, small!), name).toBeLessThanOrEqual(share(ceilingBytes(2 * GIB)));
    }
  });

  it("counts a source it knows nothing about as a 4K frame at 10 bits, and no input as needing nothing", () => {
    expect(decodedFrameBytes(null)).toBe(UNKNOWN_FRAME_BYTES);
    expect(decodedFrameBytes({ width: 0, height: 1080, pixFmt: "yuv420p" })).toBe(
      UNKNOWN_FRAME_BYTES,
    );
    expect(budgetThreads([], 8 * GIB)).toBeNull();
    expect(budgetThreads([UNKNOWN_FRAME_BYTES], 0)).toBe(1);
    expect(budgetThreads([UNKNOWN_FRAME_BYTES], Number.NaN)).toBe(1);
    // A frame that is not a size counts as the unknown one, never as nothing.
    expect(budgetThreads([0], ceilingBytes(4 * GIB))).toBe(
      budgetThreads([UNKNOWN_FRAME_BYTES], ceilingBytes(4 * GIB)),
    );
  });
});

describe("a decoded frame's size", () => {
  it("is the picture at the bytes its pixel format takes, deeper formats at two bytes a sample", () => {
    const cases: Array<[string, number]> = [
      ["yuv420p", 1.5],
      ["yuvj420p", 1.5],
      ["nv12", 1.5],
      ["yuv420p10le", 3],
      ["p010le", 3],
      ["yuv422p", 2],
      ["yuv422p10le", 4],
      ["yuv444p", 3],
      ["yuv444p12le", 6],
      ["yuva420p", 2.5],
      ["yuva444p10le", 8],
      ["rgb24", 3],
      ["rgba", 4],
      ["bgra", 4],
      ["rgba64le", 8],
      ["gbrp10le", 6],
      ["gbrapf32le", 16],
      ["gray", 1],
      ["gray16le", 2],
      ["ya8", 2],
    ];
    for (const [pixFmt, bytes] of cases) expect(bytesPerPixel(pixFmt), pixFmt).toBe(bytes);
    expect(decodedFrameBytes({ width: 3840, height: 2160, pixFmt: "yuv420p10le" })).toBe(
      3840 * 2160 * 3,
    );
    expect(decodedFrameBytes({ width: 1920, height: 1080, pixFmt: "yuv420p" })).toBe(
      1920 * 1080 * 1.5,
    );
  });

  it("takes a format it does not know at 3 bytes a pixel, never less than a byte a pixel", () => {
    expect(bytesPerPixel("someday_format")).toBeNull();
    expect(decodedFrameBytes({ width: 100, height: 100, pixFmt: "someday_format" })).toBe(30000);
    expect(decodedFrameBytes({ width: 100, height: 100, pixFmt: null })).toBe(30000);
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 16384 }),
        fc.integer({ min: 1, max: 16384 }),
        fc.option(fc.string(), { nil: null }),
        (width, height, pixFmt) => {
          expect(decodedFrameBytes({ width, height, pixFmt })).toBeGreaterThanOrEqual(
            width * height,
          );
        },
      ),
    );
  });

  it("reads only usable facts", () => {
    expect(frameFactsOf({ width: 1920, height: 1080, pixFmt: "yuv420p" })).toEqual({
      width: 1920,
      height: 1080,
      pixFmt: "yuv420p",
    });
    expect(frameFactsOf({ width: 1920, height: 1080 })).toEqual({
      width: 1920,
      height: 1080,
      pixFmt: null,
    });
    // Colour only as a name the probe gave: nothing else is kept, not even as a key.
    expect(
      frameFactsOf({
        width: 1920,
        height: 1080,
        pixFmt: "yuv420p",
        range: "pc",
        space: "",
        primaries: 1,
        transfer: null,
        chroma: "left",
      }),
    ).toStrictEqual({ width: 1920, height: 1080, pixFmt: "yuv420p", range: "pc", chroma: "left" });
    for (const junk of [
      null,
      undefined,
      5,
      "x",
      [],
      {},
      { width: -1, height: 2 },
      { width: 2, height: Infinity },
    ])
      expect(frameFactsOf(junk)).toBeNull();
  });
});
