import fc from "fast-check";
import { describe, expect, it } from "vitest";

import { lengthArgs, lengthSeconds } from "./pictureLength";

const reading = (format_name: string, duration: number, frames: number[]) =>
  JSON.stringify({
    format: { format_name, duration: duration.toFixed(6) },
    streams: frames.map((n) => ({ codec_type: "video", nb_frames: String(n) })),
  });

describe("lengthSeconds", () => {
  const demuxer = fc.constantFrom("gif", "mov,mp4,m4a,3gp,3g2,mj2");
  const seconds = fc.integer({ min: 1, max: 100_000 }).map((ms) => ms / 1000);

  it("is 0 for a single picture and the probed length for anything that moves", () => {
    fc.assert(
      fc.property(demuxer, seconds, fc.integer({ min: 2, max: 10_000 }), (format, s, n) => {
        expect(lengthSeconds("a.gif", reading(format, s, [1]))).toBe(0);
        expect(lengthSeconds("a.jpg", reading("image2", s, [n]))).toBe(0);
        expect(lengthSeconds("a.avif", reading(format, s, [1, n]))).toBeCloseTo(s, 3);
      }),
    );
  });

  it("is 0 for an SVG, HEIC or HEIF whatever the probe says, without asking for their streams", () => {
    for (const source of ["logo.svg", "IMG_0001.HEIC", "photo.heif"]) {
      expect(lengthSeconds(source, "0.040000")).toBe(0);
      expect(lengthArgs(source)).toContain("format=duration");
    }
  });

  it("never throws on a junk reading and always gives a number", () => {
    fc.assert(
      fc.property(fc.constantFrom("a.gif", "a.mp4"), fc.string(), (source, stdout) => {
        expect(Number.isFinite(lengthSeconds(source, stdout))).toBe(true);
      }),
    );
    for (const junk of ["", "null", "[]", '{"streams":[null]}', '{"format":null}'])
      expect(lengthSeconds("a.gif", junk)).toBe(0);
  });
});
