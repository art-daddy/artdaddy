// The preview's budget is set from what its layers weigh. These are the promises made with it: what plays together on the smallest
// PC, and that a dragged playhead, which closes one decoder after another, stays inside it.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  CLOSING_TURNS,
  decoderBytes,
  previewBudget,
  textureBytes,
  turnsBetweenStarts,
  type Size,
} from "./previewBudget";

const HD: Size = { w: 1920, h: 1080 };
const UHD: Size = { w: 3840, h: 2160 };
const layers = (count: number, size: Size): number =>
  count * (decoderBytes(size) + textureBytes(size));

describe("the preview's budget", () => {
  it.each([
    [16, "HD", HD],
    [4, "4K", UHD],
  ])("%i layers in %s play on any PC", (count, _, size) => {
    expect(layers(count, size)).toBeLessThanOrEqual((previewBudget(0.25) * 15) / 16);
  });

  it.each([
    [16, "HD", HD],
    [4, "4K", UHD],
  ])(
    "a jump of the playhead over %i layers in %s restarts all of them at once with 8 GB",
    (count, _, size) => {
      const closing = count * decoderBytes(size);
      expect(layers(count, size) + closing).toBeLessThanOrEqual(previewBudget(8));
    },
  );

  it("is never more than a quarter of the PC, once the PC has room for the smallest", () => {
    for (const gib of [4, 8, 16, 32, 64, 128])
      expect(previewBudget(gib)).toBeLessThanOrEqual((gib * 1024 ** 3) / 4);
    // A web view that does not say how much there is.
    expect(previewBudget()).toBe(previewBudget(8));
  });

  it("decoders closed at the pace it sets fit beside the running ones, whenever even one does", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 4e9 }),
        fc.integer({ min: 1, max: 4e9 }),
        (running, spare) => {
          const pace = turnsBetweenStarts(running, running + spare);
          expect(pace).toBeGreaterThanOrEqual(1);
          const closedAtOnce = Math.ceil(CLOSING_TURNS / pace);
          if (spare >= running) expect(closedAtOnce * running).toBeLessThanOrEqual(spare);
          else expect(pace).toBe(CLOSING_TURNS);
        },
      ),
    );
  });
});
