import fc from "fast-check";
import { describe, expect, it } from "vitest";

import { intermediateSlices } from "./render";

// ffv1 refuses a slice count it cannot cut the picture into ("Unsupported number N of slices requested"), and a refusal ends
// the export. The rules below come from ffv1's own test of a count, never from the module's constants, so retuning the count or
// the window cannot walk into a refusal unnoticed. intermediateSlices.smoke.e2e.ts holds the same rule to the real ffmpeg.
//
// ffv1's test, as the pinned build has it (FFmpeg e0c94b2d1c, the commit the app's ffmpeg is built from: `ff_ffv1_encode_determine_slices`
// in libavcodec/ffv1enc.c and `ff_need_new_slices` in ffv1.c), for what a producer encodes: 8-bit 4:2:0 at version 3 (the producers leave
// the level unset). It walks grids of `rows` x `columns`, rows from 2 (1 for a picture of at most 352x288) up to 32 and columns from rows
// to twice rows, skips a grid with more columns than half the width or more rows than half the height (rounded up), a slice over
// 8<<24 / (9 bits * 3 planes) pixels, or, on an odd side, a cut that would need new slice coordinates, and takes the first grid whose
// product is the count. So the counts it can make are 4, 6 and 8 (two rows of 2, 3 or 4), 9, 12, 15 and 18 (three rows), 16 to 32
// (four rows), and so on, and a count on no grid is refused.
const FFV1_MAX_SLICE_PIXELS = Math.floor((8 << 24) / (3 * 9));
const MARGIN = 0.9;

/** Whether ffv1 must move the cut of an odd `size` cut `cuts` times (ffv1.c `ff_need_new_slices`, chroma halved). */
const needsNewSlices = (size: number, cuts: number): boolean =>
  size % 2 === 1 && (size - Math.floor((size * (cuts - 1)) / cuts)) % 2 === 0;

/** The grid ffv1 cuts a `width` x `height` picture into for `slices`, or null when it refuses the count. */
function ffv1Grid(
  width: number,
  height: number,
  slices: number,
): { columns: number; rows: number } | null {
  const maxColumns = Math.ceil(width / 2);
  const maxRows = Math.ceil(height / 2);
  for (let rows = Math.min(width > 352 || height > 288 ? 2 : 1, maxRows); rows <= 32; rows++)
    for (let columns = rows; columns <= 2 * rows; columns++) {
      if (columns > maxColumns || rows > maxRows) continue;
      if (Math.ceil(width / columns) * Math.ceil(height / rows) * 9 * 3 > 8 << 24) continue;
      if (needsNewSlices(width, columns) || needsNewSlices(height, rows)) continue;
      if (columns * rows === slices && slices <= 1024) return { columns, rows };
    }
  return null;
}

const side = fc.integer({ min: 1, max: 8192 });

describe("ffv1's test of a slice count, as ported here", () => {
  it("agrees with what the shipped ffmpeg was seen to do", () => {
    // Read from the walk against the real ffmpeg (intermediateSlices.smoke.e2e.ts and the commit that brought slicing in): 4 slices fail
    // at 2x2 and 6 at 4x4, 4 slices are taken up to 19.8 million pixels and refused from 19.9 million (8192x2432), and ffv1 names 4, 6, 9,
    // 12 and 16 as counts it can make.
    expect(ffv1Grid(2, 2, 4)).toBeNull();
    expect(ffv1Grid(4, 4, 6)).toBeNull();
    expect(ffv1Grid(8192, 2416, 4)).not.toBeNull();
    expect(ffv1Grid(8192, 2432, 4)).toBeNull();
    for (const count of [4, 6, 9, 12, 16])
      expect(ffv1Grid(1920, 1080, count), `${count}`).not.toBeNull();
    // a count on no grid, and a grid it cannot reach from two rows up
    for (const count of [5, 7, 11, 13]) expect(ffv1Grid(1920, 1080, count), `${count}`).toBeNull();
    expect(ffv1Grid(1920, 1080, 8)).toEqual({ columns: 4, rows: 2 });
  });
});

describe("intermediateSlices", () => {
  it("never asks ffv1 for a slice count it can refuse, and keeps every slice well inside ffv1's limit, for an export and for its frugal build", () => {
    fc.assert(
      fc.property(side, side, fc.boolean(), (width, height, frugal) => {
        const slices = intermediateSlices(width, height, frugal);
        expect(Number.isInteger(slices) && slices >= 0).toBe(true);
        if (slices === 0) return;
        const grid = ffv1Grid(width, height, slices);
        expect(grid, `${width}x${height}: ${slices} slices`).not.toBeNull();
        const sliceWidth = Math.ceil(width / grid!.columns);
        const sliceHeight = Math.ceil(height / grid!.rows);
        // at most 90% of the size ffv1 refuses, on every aspect ratio
        expect(sliceWidth * sliceHeight).toBeLessThanOrEqual(FFV1_MAX_SLICE_PIXELS * MARGIN);
        // and no slice thinner than 16 pixels either way
        expect(Math.min(sliceWidth, sliceHeight)).toBeGreaterThanOrEqual(16);
      }),
      { numRuns: 3000 },
    );
  });

  it("never asks ffv1 for a count it refuses at the edges of the window, odd sides included", () => {
    for (let short = 1; short <= 160; short++)
      for (const long of [short, short + 1, 1080, 1081, 4096, 4097, 8192])
        for (const [width, height] of [
          [short, long],
          [long, short],
        ])
          for (const frugal of [false, true]) {
            const slices = intermediateSlices(width, height, frugal);
            if (slices > 0)
              expect(
                ffv1Grid(width, height, slices),
                `${width}x${height}: ${slices}`,
              ).not.toBeNull();
          }
  });

  it("cuts a frugal build into today's lean count, 4, wherever the export's own build is sliced, and leaves the rest alone", () => {
    // Today's lean command (ExportOptions `frugal`) is what staging ran before #148 made the count 8: its producers cut 4 slices on as many
    // threads. Written out here, not read from render.ts: a frugal build is held to what staging ran, and the same window decides.
    fc.assert(
      fc.property(side, side, (width, height) => {
        const own = intermediateSlices(width, height);
        expect(intermediateSlices(width, height, true), `${width}x${height}`).toBe(own > 0 ? 4 : 0);
      }),
      { numRuns: 3000 },
    );
  });

  it("does not depend on orientation", () => {
    fc.assert(
      fc.property(side, side, (width, height) => {
        expect(intermediateSlices(width, height)).toBe(intermediateSlices(height, width));
      }),
      { numRuns: 1000 },
    );
  });

  it("still slices every canvas a person actually exports, into at least 8 slices", () => {
    // The point is speed on the promised lines, so a rule tightened until 4K is left alone, or cut back to the 4 slices that held the read of
    // a streamed export the graphics chip encodes to four threads (art-daddy/backlog#474), has to fail here.
    const canvases: [number, number][] = [
      [64, 64],
      [640, 360],
      [854, 480],
      [1280, 720],
      [1920, 1080],
      [1080, 1920],
      [1080, 1080],
      [1080, 1350],
      [2560, 1440],
      [3840, 2160],
      [2160, 3840],
      [4096, 2160],
      [5120, 2880],
    ];
    for (const [width, height] of canvases) {
      expect(intermediateSlices(width, height), `${width}x${height}`).toBeGreaterThanOrEqual(8);
    }
  });

  it("leaves what ffv1 cannot cut, and 6K and 8K canvases, on one thread", () => {
    for (const [width, height] of [
      [2, 2],
      [62, 62],
      [63, 4000],
      [6016, 3384],
      [7680, 4320],
      [8192, 8192],
    ]) {
      expect(intermediateSlices(width, height), `${width}x${height}`).toBe(0);
    }
  });
});
