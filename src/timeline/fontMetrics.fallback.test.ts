// How a line of text measures when its font lacks some of its characters, and which face the export
// sizes a line by. Captions in Chinese, Korean, Arabic, Hebrew, Thai and the rest are laid out with
// these numbers in both renderers, so a script measured as the wrong one wraps at the wrong place and
// is burnt in at the wrong size.
import { describe, expect, it } from "vitest";

import { exportCell, lineWidthPx } from "./fontMetrics";
import { BUNDLED_FACES } from "./fontMetrics.data";

const NONE = "No Such Family";
const cellOf = (family: string) => {
  const d = BUNDLED_FACES[family];
  return (d.winAscent + d.winDescent) / d.upm;
};

describe("a character no bundled font draws", () => {
  // One sample per script, each in the face libass falls back to: the em it measures at.
  it.each([
    ["日", 1],
    ["あ", 1],
    ["ア", 1],
    ["、", 1],
    ["！", 1],
    ["한", 0.9],
    ["م", 0.34],
    ["ש", 0.42],
    ["a", 0.51],
    ["α", 0.51],
    ["ж", 0.51],
    ["ก", 0.58],
    ["क", 0.63],
    ["ა", 0.63],
  ])("%s measures %s em", (ch, em) => {
    expect(lineWidthPx(ch, NONE, 100)).toBeCloseTo(em * 100, 9);
    expect(lineWidthPx(ch + ch + ch, NONE, 10)).toBeCloseTo(em * 30, 9);
  });

  it("a script the bundled font lacks is measured by its fallback even in that font", () => {
    expect(lineWidthPx("한", "Poppins", 100)).toBeCloseTo(90, 9);
    expect(lineWidthPx("日本", "Poppins", 50)).toBeCloseTo(100, 9);
  });

  it("a mark drawn on another character takes no room", () => {
    expect(lineWidthPx("\u05b4", NONE, 100)).toBe(0); // a Hebrew vowel point
    expect(lineWidthPx("\u20dd", NONE, 100)).toBe(0); // an enclosing mark
    expect(lineWidthPx("e\u0301", NONE, 100)).toBeCloseTo(51, 9);
  });
});

describe("a line's width", () => {
  it("does not count line breaks, for width or for letter spacing", () => {
    expect(lineWidthPx("ab\ncd\r", NONE, 100, 5)).toBeCloseTo(4 * 51 + 4 * 5, 9);
    expect(lineWidthPx("\n\r", NONE, 100, 5)).toBe(0);
  });

  it("adds the letter spacing once per character drawn", () => {
    const plain = lineWidthPx("abc日", NONE, 100);
    expect(lineWidthPx("abc日", NONE, 100, 7) - plain).toBeCloseTo(28, 9);
    expect(lineWidthPx("", NONE, 100, 7)).toBe(0);
  });

  it("in a bundled font is that font's own advances, at the em", () => {
    const d = BUNDLED_FACES.Poppins;
    let adv: number | undefined;
    for (const [start, advs] of d.ranges) {
      const i = 0x48 - start;
      if (i >= 0 && i < advs.length) adv = advs[i];
    }
    expect(adv).toBeDefined();
    expect(lineWidthPx("HH", "Poppins", 40)).toBeCloseTo((2 * adv! * 40) / d.upm, 9);
  });
});

describe("exportCell: the face the export sizes a line by", () => {
  it("is the fallback face's cell for a line written in a script the font lacks", () => {
    expect(exportCell("日本語テキスト", "Poppins")).toBeCloseTo(1.3, 9);
    expect(exportCell("안녕하세요", "Poppins")).toBeCloseTo(1.33, 9);
    expect(exportCell("مرحبا", "Poppins")).toBeCloseTo(1.117, 9);
    expect(exportCell("שלום", "Poppins")).toBeCloseTo(1.117, 9);
    expect(exportCell("สวัสดี", "Poppins")).toBeCloseTo(1.33, 9);
    expect(exportCell("გამარჯობა", "Poppins")).toBeCloseTo(1.33, 9);
  });

  it("is the font's own cell for a line with no letters at all, and 1 when there is no font", () => {
    expect(exportCell("!!! ...", "Poppins")).toBeCloseTo(cellOf("Poppins"), 9);
    expect(exportCell("", "Oswald")).toBeCloseTo(cellOf("Oswald"), 9);
    expect(exportCell("!!! ...", NONE)).toBe(1);
  });

  it("with no bundled font, is the fallback of the line's script", () => {
    expect(exportCell("Hello", NONE)).toBeCloseTo(1.117, 9);
    expect(exportCell("日本", NONE)).toBeCloseTo(1.3, 9);
    // Two scripts in equal measure and no font to prefer: one of their two faces, not a failure.
    expect([1.117, 1.3]).toContain(exportCell("ab日本", NONE));
  });

  it("follows most of the letters, digits included, and a tie goes to the font itself", () => {
    const own = cellOf("Poppins");
    expect(exportCell("a日本", "Poppins")).toBeCloseTo(1.3, 9);
    expect(exportCell("日ab", "Poppins")).toBeCloseTo(own, 9);
    expect(exportCell("ab日本", "Poppins")).toBeCloseTo(own, 9);
    expect(exportCell("日本ab", "Poppins")).toBeCloseTo(own, 9);
    expect(exportCell("12日", "Poppins")).toBeCloseTo(own, 9);
  });

  it("is each bundled font's own cell for text it draws", () => {
    for (const family of Object.keys(BUNDLED_FACES))
      expect(exportCell("Hello", family), family).toBeCloseTo(cellOf(family), 9);
  });
});
