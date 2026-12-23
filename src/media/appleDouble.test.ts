// art-daddy/backlog#746: the hidden file a Mac keeps beside a clip (`._clip.MOV`) is never media. Told by its name before a
// byte is read, and by what is in it whatever it is called; and no real media file may be taken for one.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import fc from "fast-check";
import { describe, expect, it } from "vitest";

import {
  appleDoubleLeftOut,
  appleDoubleText,
  isAppleDoubleHead,
  isAppleDoubleName,
} from "./appleDouble";
import { isMediaFile } from "./formats";
import { appleDoubleBytes, appleSingleBytes } from "../test/appleDoubleFixture";

// vitest runs from the package root, as the import-door conformance test assumes.
const ROOT = process.cwd();

/** Every media file the repository keeps for its tests: real recordings, renders and pictures. */
function mediaFixtures(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) return name === "node_modules" ? [] : mediaFixtures(full);
    return isMediaFile(name) ? [full] : [];
  });
}

describe("a Mac's hidden companion file, by its name", () => {
  const plain = fc.stringMatching(/^[A-Za-z0-9 _.-]{1,20}$/);
  const folder = fc.constantFrom("", "D:/card/", "D:\\DCIM\\100MEDIA\\", "/Volumes/CARD/", "C:/");

  it("is any name that starts with '._', in any folder, with or without a separator after it", () => {
    fc.assert(
      fc.property(folder, plain, fc.boolean(), (dir, rest, trailing) => {
        expect(isAppleDoubleName(`${dir}._${rest}${trailing ? "/" : ""}`)).toBe(true);
      }),
    );
  });

  it("is never a name that does not start with '._', whatever its folders are called", () => {
    fc.assert(
      fc.property(fc.constantFrom("", "D:/._card/", "/Volumes/._x/"), plain, (dir, name) => {
        fc.pre(!name.startsWith("._"));
        expect(isAppleDoubleName(`${dir}${name}`)).toBe(false);
      }),
    );
    for (const name of ["._", ".mp4", "_.mp4", "..mp4", "clip._mov", "a._b.mp4", "", "D:/card/"])
      expect(isAppleDoubleName(name), name).toBe(false);
  });
});

describe("a Mac's hidden companion file, by what is in it", () => {
  it("is what a Mac writes, in both its forms, whatever follows the first eight bytes", () => {
    expect(isAppleDoubleHead(appleDoubleBytes())).toBe(true);
    expect(isAppleDoubleHead(appleSingleBytes())).toBe(true);
    fc.assert(
      fc.property(fc.uint8Array({ maxLength: 64 }), (tail) => {
        const b = new Uint8Array(8 + tail.length);
        b.set(appleDoubleBytes().subarray(0, 8));
        b.set(tail, 8);
        expect(isAppleDoubleHead(b)).toBe(true);
      }),
    );
  });

  it("is never any of the media this repository keeps (real recordings, renders and pictures)", () => {
    const files = [...mediaFixtures(join(ROOT, "src")), ...mediaFixtures(join(ROOT, "e2e"))];
    expect(files.length).toBeGreaterThan(50); // the walk found them: one that found none would pass for anything
    for (const f of files)
      expect(isAppleDoubleHead(readFileSync(f).subarray(0, 64)), f).toBe(false);
  });

  it("is never a box of the same length as its magic number: the version after it is no box type", () => {
    const box = new Uint8Array(16);
    new DataView(box.buffer).setUint32(0, 0x00051607);
    box.set(new TextEncoder().encode("ftypisom"), 4);
    expect(isAppleDoubleHead(box)).toBe(false);
  });

  it("is never bytes that differ from it in the first eight, nor fewer than eight", () => {
    const real = appleDoubleBytes();
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 7 }), fc.integer({ min: 1, max: 255 }), (at, flip) => {
        const b = real.slice(0, 16);
        b[at] ^= flip;
        // Two magic numbers and two versions are one; any other change in the first eight is none.
        const stillOne =
          (at === 3 && (b[3] === 0x00 || b[3] === 0x07)) ||
          (at === 5 && (b[5] === 1 || b[5] === 2));
        expect(isAppleDoubleHead(b)).toBe(stillOne);
      }),
    );
    for (let n = 0; n < 8; n++) expect(isAppleDoubleHead(real.slice(0, n))).toBe(false);
    expect(isAppleDoubleHead(null)).toBe(false);
  });
});

describe("what the person is told", () => {
  it("names the file, the clip it sits beside, and what to do if it really is media", () => {
    const text = appleDoubleText("D:/card/._C0001.MP4");
    expect(text).toContain("'._C0001.MP4'");
    expect(text).toContain("beside C0001.MP4");
    expect(text).toContain("rename it without the '._'");
    expect(text).not.toContain("D:/card");
  });

  it("says what a file holds when only its content gives it away", () => {
    const text = appleDoubleText("D:/card/C0001.MP4");
    expect(text).toContain("'C0001.MP4' is not media");
    expect(text).not.toContain("D:/card");
  });

  it("a batch left out is named shortly, with how many", () => {
    expect(appleDoubleLeftOut(["D:/card/._a.MOV"])).toBe(
      "Left out ._a.MOV: it is a hidden file a Mac makes beside a.MOV, not media.",
    );
    const many = appleDoubleLeftOut(["._a.MOV", "._b.MOV", "._c.MOV", "._d.MOV"]);
    expect(many).toContain("Left out 4 files (._a.MOV, ._b.MOV, ._c.MOV and 1 more)");
    expect(many).toContain("not media");
  });
});
