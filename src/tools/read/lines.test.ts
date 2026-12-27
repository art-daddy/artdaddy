import fc from "fast-check";
import { describe, expect, it } from "vitest";

import { MAX_LINE_CHARS } from "./limits";
import { clipLine, parseFind, splitLines, type LineTest } from "./lines";

/** Half of a character written as two UTF-16 units, with its other half missing. */
const LONE_HALF = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

describe("clipLine", () => {
  it("never cuts a character in two: what is kept is a whole prefix of the line", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: MAX_LINE_CHARS - 3, max: MAX_LINE_CHARS + 1 }),
        fc.constantFrom("😀", "𝄞", "é", "a"),
        (lead, char) => {
          const line = "a".repeat(lead) + char + "tail";
          const { text, clipped } = clipLine(line);
          expect(clipped).toBe(line.length > MAX_LINE_CHARS);
          const kept = clipped ? text.slice(0, text.indexOf(" [line cut")) : text;
          expect(line.startsWith(kept)).toBe(true);
          expect(LONE_HALF.test(kept)).toBe(false);
          // At most one unit short of the limit: only the half of a pair is left out.
          if (clipped) expect(kept.length).toBeGreaterThanOrEqual(MAX_LINE_CHARS - 1);
        },
      ),
    );
  });

  it("says how long the line was", () => {
    const { text } = clipLine("x".repeat(MAX_LINE_CHARS + 500));
    expect(text).toMatch(/\[line cut at 2,000 of 2,500 characters\]$/);
  });
});

describe("splitLines", () => {
  it("splits at every kind of line end, and a last line end makes no empty line", () => {
    expect(splitLines("")).toEqual([]);
    expect(splitLines("a\r\nb\rc\nd\n")).toEqual(["a", "b", "c", "d"]);
    expect(splitLines("\n\n")).toEqual(["", ""]);
  });
});

describe("parseFind", () => {
  const test = (find: string) => parseFind(find) as LineTest;

  it("matches plain words in any case, and a /pattern/ as a regular expression", () => {
    expect(test("Smoky Notes").test("the smoky notes")).toBe(true);
    expect(test("a.c").test("abc")).toBe(false);
    expect(test("/a.c/").test("abc")).toBe(true);
    expect(test("/SMOKY/i").test("smoky")).toBe(true);
    expect(test("/SMOKY/").test("smoky")).toBe(false);
  });

  it("drops the flags that would carry state from one line to the next", () => {
    const t = test("/smoky/gy");
    expect(t.describe).toBe("/smoky/");
    expect([t.test("smoky"), t.test("smoky"), t.test("smoky")]).toEqual([true, true, true]);
  });

  it("refuses an empty find and a pattern that does not compile", () => {
    expect(parseFind("  ")).toMatchObject({ error: expect.stringMatching(/empty/) });
    expect(parseFind("/(unclosed/")).toMatchObject({
      error: expect.stringMatching(/not a valid regular expression/),
    });
  });
});
