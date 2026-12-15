import { describe, expect, it } from "vitest";
import fc from "fast-check";

import { copyStandsFor, LOOK_LEAN_KEY, LOOK_LEAN_OFF, lookLean } from "./lookLean";

const storing = (value: string | null) => ({
  getItem: (key: string) => (key === LOOK_LEAN_KEY ? value : null),
});

describe("the look switch (art-daddy/backlog#273), off unless set", () => {
  it("is off as it ships: no storage, nothing stored, or anything but its three words", () => {
    expect(lookLean(null)).toEqual(LOOK_LEAN_OFF);
    expect(lookLean(storing(null))).toEqual({ size: false, copy: false });
    fc.assert(
      fc.property(fc.string(), (value) => {
        fc.pre(!["size", "copy", "both"].includes(value));
        expect(lookLean(storing(value))).toEqual(LOOK_LEAN_OFF);
      }),
    );
    for (const value of ["SIZE", " size", "true", "1", "on", "size,copy"])
      expect(lookLean(storing(value)), value).toEqual(LOOK_LEAN_OFF);
  });

  it("turns on what its word names, and only that", () => {
    expect(lookLean(storing("size"))).toEqual({ size: true, copy: false });
    expect(lookLean(storing("copy"))).toEqual({ size: false, copy: true });
    expect(lookLean(storing("both"))).toEqual({ size: true, copy: true });
  });

  it("is off when the storage cannot be read", () => {
    const refusing = {
      getItem: () => {
        throw new Error("SecurityError");
      },
    };
    expect(lookLean(refusing)).toEqual(LOOK_LEAN_OFF);
  });
});

describe("a preview copy stands for its source only where it can show the same picture", () => {
  const sdr = { pix_fmt: "yuv420p", color_transfer: "bt709", color_primaries: "bt709" };

  it("stands for an 8-bit SDR source in the standard gamut, also one that says nothing of its colour", () => {
    expect(copyStandsFor(sdr)).toBe(true);
    expect(copyStandsFor({ pix_fmt: "yuv420p" })).toBe(true);
    expect(
      copyStandsFor({ pix_fmt: "yuvj420p", color_transfer: null, color_primaries: "unknown" }),
    ).toBe(true);
    expect(copyStandsFor({ pix_fmt: "nv12", color_primaries: "smpte170m" })).toBe(true);
  });

  it("never stands for more than 8 bits, an HDR transfer or a wide gamut: the copy is 8-bit SDR made without tone mapping", () => {
    for (const pix_fmt of [
      "yuv420p10le",
      "yuv422p10le",
      "yuv444p12le",
      "p010le",
      "gray10le",
      "yuv420p9le",
      "rgb48le",
    ])
      expect(copyStandsFor({ ...sdr, pix_fmt }), pix_fmt).toBe(false);
    for (const color_transfer of ["smpte2084", "arib-std-b67", "smpte428"])
      expect(copyStandsFor({ ...sdr, color_transfer }), color_transfer).toBe(false);
    for (const color_primaries of ["bt2020", "smpte431", "smpte432"])
      expect(copyStandsFor({ ...sdr, color_primaries }), color_primaries).toBe(false);
  });

  it("keeps the original when it cannot tell", () => {
    expect(copyStandsFor(null)).toBe(false);
    expect(copyStandsFor(undefined)).toBe(false);
    expect(copyStandsFor({})).toBe(false);
    expect(copyStandsFor({ pix_fmt: 10 })).toBe(false);
    fc.assert(
      fc.property(
        fc.string(),
        fc.constantFrom("9le", "10le", "10be", "12le", "14le", "16le"),
        (name, bits) => {
          // a pixel format it does not know, and any of more than 8 bits, keeps the original
          expect(copyStandsFor({ ...sdr, pix_fmt: `x${name}` })).toBe(false);
          expect(copyStandsFor({ ...sdr, pix_fmt: `${name}${bits}` })).toBe(false);
        },
      ),
    );
  });
});
