// What a picture with transparency is laid on before a model sees it (art-daddy/backlog#346): the rule walked over
// generated pictures, not only the few drawn by hand. What the shipped ffmpeg sends with it is judged by its pixels in
// src/media/seenPicture.smoke.e2e.ts.
import { describe, expect, it } from "vitest";
import fc from "fast-check";

import { probeOf, type ProbeCell } from "../test/seenProbe";
import { SEEN_PROBE_BYTES, SEEN_PROBE_EDGE, seenBackground } from "./seenBackground";

const CELLS = SEEN_PROBE_EDGE * SEEN_PROBE_EDGE;
const rgb = fc.tuple(fc.nat(255), fc.nat(255), fc.nat(255));
/** Lightness as the rule weighs it (sRGB, Rec. 709), 0..255. */
const lightness = (c: readonly [number, number, number]) =>
  0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
/** A picture: a few regions, each a colour shown at an alpha, laid over the cells in turn. */
const regions = fc.array(fc.record({ rgb, alpha: fc.nat(255) }), { minLength: 1, maxLength: 6 });
const picture = (rs: ProbeCell[]) => probeOf((i) => rs[i % rs.length]);

describe("what a picture is laid on before a model sees it", () => {
  it("nothing, when every part of it shows: it is sent as it always was", () => {
    fc.assert(
      fc.property(fc.array(rgb, { minLength: 1, maxLength: 6 }), (colours) => {
        expect(seenBackground(picture(colours.map((c) => ({ rgb: c, alpha: 255 }))))).toBeNull();
      }),
      { numRuns: 200 },
    );
  });

  it("a background, when any part of it is clear at all, down to one cell that shows a little less", () => {
    fc.assert(
      fc.property(regions, fc.nat(CELLS - 1), fc.nat(254), (rs, at, alpha) => {
        const probe = picture(rs);
        probe.fill(alpha, (CELLS + at) * 3, (CELLS + at) * 3 + 3);
        expect(seenBackground(probe)).not.toBeNull();
      }),
      { numRuns: 200 },
    );
    const almost = probeOf(() => ({ rgb: [0, 0, 0], alpha: 255 }));
    almost.fill(254, CELLS * 3, CELLS * 3 + 3);
    expect(seenBackground(almost)).toBe("white");
  });

  // The rule: whatever shows of a picture stands out from what it is laid on. For a picture of one colour, the
  // background is the one farther from it in lightness, however much or little of each part shows, wherever the probe
  // can tell: it reads a colour times its alpha in 8 bits a cell, so a colour within 127.5 / alpha of mid-grey (one that
  // barely shows, and would stand out about as little on either) may go either way.
  it("the one a picture of one colour stands out from most, however much of it shows", () => {
    fc.assert(
      fc.property(
        rgb,
        fc.array(fc.integer({ min: 1, max: 255 }), { minLength: 1, maxLength: 6 }),
        (colour, alphas) => {
          fc.pre(Math.abs(lightness(colour) - 127.5) > 127.5 / Math.min(...alphas) + 0.01);
          const probe = probeOf((i) => ({
            rgb: colour,
            alpha: i === 0 ? 0 : alphas[i % alphas.length],
          }));
          const bg = seenBackground(probe);
          const against = bg === "white" ? 255 : 0;
          expect(Math.abs(lightness(colour) - against)).toBeGreaterThan(127.5);
        },
      ),
      { numRuns: 400 },
    );
  });

  it("whatever colour a picture keeps under its clear parts: they weigh nothing", () => {
    fc.assert(
      fc.property(rgb, rgb, (logo, under) => {
        const a = probeOf((i) =>
          i % 4 === 0 ? { rgb: logo, alpha: 255 } : { rgb: under, alpha: 0 },
        );
        const b = probeOf((i) =>
          i % 4 === 0 ? { rgb: logo, alpha: 255 } : { rgb: [0, 0, 0], alpha: 0 },
        );
        expect(seenBackground(a)).toBe(seenBackground(b));
      }),
      { numRuns: 200 },
    );
  });

  it("white for a black logo, black for a white one, white when nothing shows at all", () => {
    const logo = (c: number, alpha = 255) =>
      probeOf((i) => (i < CELLS / 8 ? { rgb: [c, c, c], alpha } : { rgb: [c, c, c], alpha: 0 }));
    expect(seenBackground(logo(0))).toBe("white");
    expect(seenBackground(logo(255))).toBe("black");
    // A light logo that barely shows is still light.
    expect(seenBackground(logo(255, 8))).toBe("black");
    expect(seenBackground(logo(0, 0))).toBe("white");
  });

  it("nothing, for what is not the probe's answer: the picture is sent as before", () => {
    for (const n of [0, 3, SEEN_PROBE_BYTES - 1, SEEN_PROBE_BYTES + 1, SEEN_PROBE_BYTES / 2])
      expect(seenBackground(new Uint8Array(n)), String(n)).toBeNull();
  });
});
