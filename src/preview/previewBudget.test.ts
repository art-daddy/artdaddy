// The preview's budget is set from what its layers weigh. These are the promises made with it: what plays together on the smallest
// PC, that no format weighs less here than on a graphics chip, and that a picture is never held smaller than it is drawn.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  canvasBytes,
  decoderBytes,
  pixelBytes,
  previewBudget,
  smaller,
  textureBytes,
  timesSmaller,
  type Size,
} from "./previewBudget";

const HD: Size = { w: 1920, h: 1080 };
const UHD: Size = { w: 3840, h: 2160 };

describe("the preview's budget", () => {
  it.each([
    [14, "HD", HD],
    [3, "4K", UHD],
  ])("%i layers in %s play on any PC, on a canvas in HD", (count, _, size) => {
    const layers = count * (decoderBytes(size) + textureBytes(size));
    // The last sixteenth is for the next word of a caption and the next frame.
    expect(layers + canvasBytes(HD)).toBeLessThanOrEqual((previewBudget(0.25) * 15) / 16);
  });

  it("is never more than a quarter of the PC, once the PC has room for the smallest", () => {
    for (const gib of [4, 8, 16, 32, 64, 128])
      expect(previewBudget(gib)).toBeLessThanOrEqual((gib * 1024 ** 3) / 4);
    // A web view that does not say how much there is.
    expect(previewBudget()).toBe(previewBudget(8));
  });

  it.each([
    ["avc1.640028", 1.5],
    ["hvc1.1.6.L153.B0", 1.5],
    ["vp09.00.10.08", 1.5],
    ["vp09.02.51.10.01.09.16.09.00", 3], // ten bits: two bytes a value
    ["vp09.01.20.08.03", 3], // a colour for every pixel
    ["vp09.03.20.12.03", 6],
    ["av01.0.04M.08", 1.5],
    ["av01.0.13M.10.0.110", 3],
    ["av01.1.04M.08", 3],
    ["av01.2.13M.10", 4], // a colour for every two pixels
    ["av01.2.13M.12", 6], // it may have one for every pixel
    ["vp09", 3],
    ["av01", 3], // it does not say: ten bits
  ])("a pixel of %s takes %d bytes", (codec, bytes) => {
    expect(pixelBytes(codec)).toBe(bytes);
  });

  it("a picture held smaller still has a pixel for each one drawn of it, and half of it would not", () => {
    const side = fc.integer({ min: 1, max: 9000 });
    const size = fc.record({ w: side, h: side });
    fc.assert(
      fc.property(size, size, (full, drawn) => {
        const times = timesSmaller(full, drawn);
        const held = smaller(full, times);
        expect(held.w).toBeGreaterThanOrEqual(Math.min(full.w, drawn.w));
        expect(held.h).toBeGreaterThanOrEqual(Math.min(full.h, drawn.h));
        const half = { w: full.w / times / 2, h: full.h / times / 2 };
        expect(half.w < drawn.w || half.h < drawn.h).toBe(true);
      }),
    );
  });
});
