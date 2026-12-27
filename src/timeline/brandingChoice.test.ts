// The branding one export carries, decided from the server's policy and the person's two switches (art-daddy/backlog#12). The rules a rewrite
// must keep: nothing less than the full branding without the server's leave for this account; the switches matter only where the server lets
// them; and a smaller mark stays inside the picture, in the corner the full mark has.
import fc from "fast-check";
import { describe, expect, it } from "vitest";

import type { ExportPolicy } from "../api/auth";
import { brandRatio, type BrandRatio } from "./branding";
import {
  brandingChoice,
  FULL_BRANDING,
  MARK_CORNER,
  markPlacement,
  markScale,
  MIN_MARK_SCALE,
  type BrandingSwitches,
} from "./brandingChoice";

const RATIOS = Object.keys(MARK_CORNER) as BrandRatio[];

/** Anything a server, an old server or a broken one could put in a scale. */
const anyScale = fc.oneof(
  fc.double(),
  fc.double({ min: 0, max: 2, noNaN: true }),
  fc.constantFrom(0.5, 0.25, 1, 0, -0.5, 0.2499, 1.0001, Infinity, -Infinity, NaN),
  fc.constantFrom<unknown>("0.5", null, true, {}, [0.5]),
);

const policyArb: fc.Arbitrary<ExportPolicy> = fc.record(
  {
    user_id: fc.string(),
    watermark: fc.boolean(),
    end_card: fc.constant(true as const),
    watermark_scale: anyScale as fc.Arbitrary<number>,
    watermark_optional: fc.boolean(),
    end_card_optional: fc.boolean(),
  },
  { requiredKeys: ["user_id", "watermark", "end_card"] },
);

const switchesArb: fc.Arbitrary<BrandingSwitches> = fc.record({
  watermark: fc.boolean(),
  endCard: fc.boolean(),
});

const PAID: ExportPolicy = {
  user_id: "u",
  watermark: true,
  end_card: true,
  watermark_scale: 0.5,
  watermark_optional: true,
  end_card_optional: true,
};
const ON: BrandingSwitches = { watermark: true, endCard: true };

describe("markScale", () => {
  it("is always a size the app draws, from the smallest mark to full size", () => {
    fc.assert(
      fc.property(anyScale, (value) => {
        const scale = markScale(value);
        expect(scale).toBeGreaterThanOrEqual(MIN_MARK_SCALE);
        expect(scale).toBeLessThanOrEqual(1);
      }),
    );
  });

  it("keeps a size the server gave inside that range, and reads anything else as full size", () => {
    fc.assert(
      fc.property(anyScale, (value) => {
        const valid =
          typeof value === "number" && Number.isFinite(value) && value >= 0.25 && value <= 1;
        expect(markScale(value)).toBe(valid ? value : 1);
      }),
    );
    expect(markScale(0.25)).toBe(0.25);
    expect(markScale(1)).toBe(1);
    expect(markScale(0.2499)).toBe(1);
    expect(markScale(undefined)).toBe(1);
  });
});

describe("brandingChoice", () => {
  it("is the full branding when there is no policy, whatever the switches say", () => {
    fc.assert(
      fc.property(fc.option(switchesArb, { nil: null }), (switches) => {
        expect(brandingChoice(null, switches)).toEqual({
          watermark: true,
          endCard: true,
          scale: 1,
        });
      }),
    );
  });

  it("is less than the full branding only where the server's policy allows it", () => {
    fc.assert(
      fc.property(policyArb, fc.option(switchesArb, { nil: null }), (policy, switches) => {
        const chosen = brandingChoice(policy, switches);
        if (!chosen.watermark)
          expect(
            policy.watermark === false ||
              (policy.watermark_optional === true && switches?.watermark === false),
          ).toBe(true);
        if (!chosen.endCard)
          expect(policy.end_card_optional === true && switches?.endCard === false).toBe(true);
        if (chosen.scale < 1) {
          expect(chosen.watermark).toBe(true);
          expect(chosen.scale).toBe(policy.watermark_scale);
        }
      }),
    );
  });

  it("lets a switch matter only where the server says it may, so a plan that ended brings both back", () => {
    fc.assert(
      fc.property(policyArb, switchesArb, (policy, switches) => {
        const chosen = brandingChoice(policy, switches);
        if (policy.watermark_optional !== true) expect(chosen.watermark).toBe(policy.watermark);
        if (policy.end_card_optional !== true) expect(chosen.endCard).toBe(true);
      }),
    );
    const ended: ExportPolicy = {
      user_id: "u",
      watermark: true,
      end_card: true,
      watermark_scale: 1,
      watermark_optional: false,
      end_card_optional: false,
    };
    expect(brandingChoice(ended, { watermark: false, endCard: false })).toEqual(FULL_BRANDING);
  });

  it("leaves out what a switch turned off where the server allows it", () => {
    fc.assert(
      fc.property(policyArb, switchesArb, (policy, switches) => {
        const chosen = brandingChoice(policy, switches);
        if (policy.watermark_optional === true && !switches.watermark)
          expect(chosen.watermark).toBe(false);
        if (policy.end_card_optional === true && !switches.endCard)
          expect(chosen.endCard).toBe(false);
      }),
    );
    expect(brandingChoice(PAID, { watermark: false, endCard: true })).toEqual({
      watermark: false,
      endCard: true,
      scale: 1,
    });
    expect(brandingChoice(PAID, { watermark: true, endCard: false })).toEqual({
      watermark: true,
      endCard: false,
      scale: 0.5,
    });
    expect(brandingChoice(PAID, { watermark: false, endCard: false })).toEqual({
      watermark: false,
      endCard: false,
      scale: 1,
    });
  });

  it("is the same with both switches on as with no switches at all", () => {
    fc.assert(
      fc.property(policyArb, (policy) => {
        expect(brandingChoice(policy, ON)).toEqual(brandingChoice(policy, null));
      }),
    );
  });

  it("draws the mark at the server's size, and full size where the server gives none the app draws", () => {
    fc.assert(
      fc.property(policyArb, fc.option(switchesArb, { nil: null }), (policy, switches) => {
        const chosen = brandingChoice(policy, switches);
        if (!chosen.watermark) expect(chosen.scale).toBe(1);
        else expect(chosen.scale).toBe(markScale(policy.watermark_scale));
      }),
    );
    expect(brandingChoice(PAID, ON)).toEqual({ watermark: true, endCard: true, scale: 0.5 });
  });

  it("never draws the mark for an account the operator exempted, and keeps its end card unless its own switch may remove it", () => {
    fc.assert(
      fc.property(policyArb, fc.option(switchesArb, { nil: null }), (policy, switches) => {
        const chosen = brandingChoice({ ...policy, watermark: false }, switches);
        expect(chosen.watermark).toBe(false);
        expect(chosen.scale).toBe(1);
      }),
    );
    const exemptOnPlan: ExportPolicy = { ...PAID, watermark: false, watermark_optional: false };
    expect(brandingChoice(exemptOnPlan, ON)).toEqual({ watermark: false, endCard: true, scale: 1 });
    expect(brandingChoice({ user_id: "u", watermark: false, end_card: true }, null)).toEqual({
      watermark: false,
      endCard: true,
      scale: 1,
    });
  });

  it("reads today's policy (the two old fields alone) as the full branding, the switches ignored", () => {
    fc.assert(
      fc.property(switchesArb, (switches) => {
        expect(brandingChoice({ user_id: "u", watermark: true, end_card: true }, switches)).toEqual(
          FULL_BRANDING,
        );
      }),
    );
  });
});

describe("markPlacement", () => {
  const size = fc.integer({ min: 2, max: 8192 });
  const smaller = fc.double({ min: MIN_MARK_SCALE, max: 1, maxExcluded: true, noNaN: true });
  const corner = fc.constantFrom(...RATIOS).map((ratio) => MARK_CORNER[ratio]);
  const even = (n: number) => Number.isInteger(n) && n % 2 === 0;

  it("draws the mark as it always was when it is full size or has no size", () => {
    fc.assert(
      fc.property(size, size, anyScale, corner, (ow, oh, scale, at) => {
        expect(markPlacement(ow, oh, undefined)).toBeNull();
        if (markScale(scale) === 1)
          expect(markPlacement(ow, oh, { scale: scale as number, corner: at })).toBeNull();
      }),
    );
  });

  it("puts a smaller mark inside the picture, its size and corner even", () => {
    const anyCorner = fc.record({
      x: fc.oneof(fc.double(), fc.double({ min: 0, max: 1, noNaN: true })),
      y: fc.oneof(fc.double(), fc.double({ min: 0, max: 1, noNaN: true })),
    });
    fc.assert(
      fc.property(size, size, smaller, fc.oneof(corner, anyCorner), (ow, oh, scale, at) => {
        const placed = markPlacement(ow, oh, { scale, corner: at });
        expect(placed).not.toBeNull();
        const { w, h, x, y } = placed!;
        for (const n of [w, h, x, y]) expect(even(n), `${n} is even`).toBe(true);
        expect(w).toBeGreaterThanOrEqual(2);
        expect(h).toBeGreaterThanOrEqual(2);
        expect(x).toBeGreaterThanOrEqual(0);
        expect(y).toBeGreaterThanOrEqual(0);
        expect(x + w).toBeLessThanOrEqual(ow);
        expect(y + h).toBeLessThanOrEqual(oh);
      }),
    );
  });

  it("scales the mark by its size on each side, within the two pixels evenness costs", () => {
    fc.assert(
      fc.property(size, size, smaller, corner, (ow, oh, scale, at) => {
        const { w, h } = markPlacement(ow, oh, { scale, corner: at })!;
        expect(w).toBeLessThanOrEqual(Math.max(2, ow * scale));
        expect(w).toBeGreaterThan(ow * scale - 2);
        expect(h).toBeLessThanOrEqual(Math.max(2, oh * scale));
        expect(h).toBeGreaterThan(oh * scale - 2);
      }),
    );
  });

  it("keeps the bug's right and bottom edges where the full mark has them, within two pixels", () => {
    fc.assert(
      fc.property(size, size, smaller, corner, (ow, oh, scale, at) => {
        const { w, h, x, y } = markPlacement(ow, oh, { scale, corner: at })!;
        const right = at.x * ow - (x + at.x * w);
        const bottom = at.y * oh - (y + at.y * h);
        // Never past the full mark's edge (a millionth of a pixel of float noise aside), and less than the two pixels evenness costs short of it.
        expect(right).toBeGreaterThan(-1e-6);
        expect(right).toBeLessThan(2);
        expect(bottom).toBeGreaterThan(-1e-6);
        expect(bottom).toBeLessThan(2);
      }),
    );
  });

  it("halves a 1080p mark into the same bottom-right corner", () => {
    expect(markPlacement(1920, 1080, { scale: 0.5, corner: MARK_CORNER["16x9"] })).toEqual({
      w: 960,
      h: 540,
      x: 912,
      y: 526,
    });
    expect(markPlacement(1080, 1920, { scale: 0.5, corner: MARK_CORNER["9x16"] })).toEqual({
      w: 540,
      h: 960,
      x: 512,
      y: 912,
    });
  });

  it("leaves a picture too small to place a mark on to the full-size draw", () => {
    for (const [ow, oh] of [
      [1, 1080],
      [1920, 0],
      [NaN, 1080],
      [Infinity, 1080],
    ])
      expect(markPlacement(ow, oh, { scale: 0.5, corner: MARK_CORNER["16x9"] })).toBeNull();
  });

  it("has a corner for every ratio a canvas can be given", () => {
    for (const [w, h] of [
      [1920, 1080],
      [1080, 1080],
      [1080, 1920],
      [1024, 768],
      [4096, 1024],
    ])
      expect(MARK_CORNER[brandRatio(w, h)]).toBeDefined();
  });
});
