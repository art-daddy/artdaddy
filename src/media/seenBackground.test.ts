// What a picture with transparency is laid on before a model sees it (art-daddy/backlog#346): the rule walked over
// generated pictures, not only the few drawn by hand. What the shipped ffmpeg sends with it is judged by its pixels in
// src/media/seenPicture.smoke.e2e.ts.
import { describe, expect, it } from "vitest";
import fc from "fast-check";

import { encodePng } from "../test/png";
import { probeOf, type ProbeCell } from "../test/seenProbe";
import {
  opaqueByHeader,
  SEEN_HEAD_BYTES,
  SEEN_PROBE_BYTES,
  SEEN_PROBE_EDGE,
  seenBackground,
} from "./seenBackground";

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

// A picture whose own header says none of it can be clear needs no probe: a frame rendered for inspect_color, a
// screenshot saved without alpha. Judged from the header alone; anything it does not say is left to the probe.
describe("a picture whose own header says none of it is clear", () => {
  const chunk = (type: string, data: number[] = []) => {
    const n = data.length;
    return [
      (n >>> 24) & 255,
      (n >>> 16) & 255,
      (n >>> 8) & 255,
      n & 255,
      ...[...type].map((c) => c.charCodeAt(0)),
      ...data,
      0,
      0,
      0,
      0,
    ];
  };
  /** A PNG of `colour` type with `notes` (chunk types, before its pixels). */
  const png = (colour: number, notes: string[] = [], noteBytes = 4) =>
    new Uint8Array([
      0x89,
      0x50,
      0x4e,
      0x47,
      0x0d,
      0x0a,
      0x1a,
      0x0a,
      ...chunk("IHDR", [0, 0, 0, 8, 0, 0, 0, 8, 8, colour, 0, 0, 0]),
      ...notes.flatMap((t) => chunk(t, new Array(noteBytes).fill(0))),
      ...chunk("IDAT", [1, 2, 3]),
      ...chunk("IEND"),
    ]);
  const webp = (fourcc: string, bytes: number[]) =>
    new Uint8Array(
      [..."RIFF"]
        .map((c) => c.charCodeAt(0))
        .concat(
          [0, 0, 0, 0],
          [..."WEBP"].map((c) => c.charCodeAt(0)),
          [...fourcc].map((c) => c.charCodeAt(0)),
          [0, 0, 0, 0],
          bytes,
        ),
    );

  it("a PNG of grey, colour or a palette with no transparency chunk; never one with alpha, or a transparent colour", () => {
    expect(opaqueByHeader(encodePng({ w: 4, h: 4, rgb: new Uint8Array(48) }))).toBe(true);
    for (const colour of [0, 2, 3])
      expect(opaqueByHeader(png(colour, ["iCCP", "pHYs"])), `colour ${colour}`).toBe(true);
    for (const colour of [4, 6])
      expect(opaqueByHeader(png(colour)), `colour ${colour}`).toBe(false);
    for (const colour of [0, 2, 3])
      expect(opaqueByHeader(png(colour, ["pHYs", "tRNS"])), `tRNS ${colour}`).toBe(false);
    // Notes that run past what was read say nothing either way: the probe decides.
    const long = png(2, ["iCCP"], SEEN_HEAD_BYTES);
    expect(opaqueByHeader(long.subarray(0, SEEN_HEAD_BYTES))).toBe(false);
    expect(opaqueByHeader(long)).toBe(true);
  });

  it("agrees with reading every chunk before the pixels, on any PNG", () => {
    fc.assert(
      fc.property(
        fc.constantFrom(0, 2, 3, 4, 6),
        fc.array(fc.constantFrom("iCCP", "pHYs", "tEXt", "gAMA", "tRNS", "sRGB"), { maxLength: 6 }),
        (colour, notes) => {
          expect(opaqueByHeader(png(colour, notes))).toBe(
            [0, 2, 3].includes(colour) && !notes.includes("tRNS"),
          );
        },
      ),
      { numRuns: 300 },
    );
  });

  it("a lossy WebP, and a WebP whose header says it has no alpha", () => {
    expect(opaqueByHeader(webp("VP8 ", new Array(10).fill(0)))).toBe(true);
    expect(opaqueByHeader(webp("VP8X", [0x00, 0, 0, 0, 0, 0, 0, 0, 0, 0]))).toBe(true);
    expect(opaqueByHeader(webp("VP8X", [0x10, 0, 0, 0, 0, 0, 0, 0, 0, 0]))).toBe(false);
    expect(opaqueByHeader(webp("VP8L", [0x2f, 0, 0, 0, 0x00]))).toBe(true);
    expect(opaqueByHeader(webp("VP8L", [0x2f, 0, 0, 0, 0x10]))).toBe(false);
    expect(opaqueByHeader(webp("VP8L", [0x00, 0, 0, 0, 0x00]))).toBe(false);
  });

  it("only a PNG or a WebP by its own signature, and only what its header holds", () => {
    const opaque = png(2);
    expect(opaqueByHeader(opaque)).toBe(true);
    for (const [what, at, value] of [
      ["its first byte", 0, 0x88],
      ["the P of PNG", 1, 0x51],
      ["IHDR", 12, 0x69],
    ] as const) {
      const bent = opaque.slice();
      bent[at] = value;
      expect(opaqueByHeader(bent), what).toBe(false);
    }
    // Read up to the name of its pixels' chunk and no further: that is enough to say.
    const idat = opaque.findIndex(
      (_, i) => String.fromCharCode(...opaque.subarray(i, i + 4)) === "IDAT",
    );
    expect(opaqueByHeader(opaque.subarray(0, idat + 4))).toBe(true);
    const lossy = webp("VP8 ", new Array(10).fill(0));
    expect(opaqueByHeader(lossy.subarray(0, 21))).toBe(true);
    expect(opaqueByHeader(lossy.subarray(0, 20))).toBe(false);
    for (const [what, at] of [
      ["RIFF", 0],
      ["WEBP", 8],
    ] as const) {
      const bent = lossy.slice();
      bent[at] = 0x20;
      expect(opaqueByHeader(bent), what).toBe(false);
    }
    // A lossless header cut before its alpha bit, and a chunk no WebP starts with, say nothing.
    expect(opaqueByHeader(webp("VP8L", [0x2f, 0, 0, 0]))).toBe(false);
    expect(opaqueByHeader(webp("ABCD", [0x2f, 0, 0, 0, 0]))).toBe(false);
  });
  it("nothing of any other picture, or of what is not one", () => {
    for (const head of [
      new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16, 74, 70, 73, 70, 0]), // a JPEG
      new Uint8Array([..."GIF89a"].map((c) => c.charCodeAt(0))),
      new Uint8Array(0),
      png(2).subarray(0, 30),
    ])
      expect(opaqueByHeader(head)).toBe(false);
  });
});
