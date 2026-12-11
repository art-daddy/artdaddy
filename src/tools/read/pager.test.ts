import fc from "fast-check";
import { describe, expect, it } from "vitest";

import {
  MAX_FIND_MATCHES,
  MAX_LINE_CHARS,
  MAX_LINES,
  MAX_TOKENS,
  count,
  estimateTokens,
} from "./limits";
import { clipLine, numberLine, parseFind, type LineTest } from "./lines";
import {
  PRETTY_JSON_MAX_CHARS,
  findLines,
  linesNotice,
  linesShown,
  listMatches,
  pageLines,
  prettyJson,
  type LineMatch,
  type LinePage,
} from "./pager";

/** `line 1`, `line 2`, ... */
const numbered = (n: number): string[] => Array.from({ length: n }, (_, i) => `line ${i + 1}`);

/** What the model is shown for line `n` of `lines`. */
const shownLine = (lines: readonly string[], n: number): string =>
  numberLine(n, clipLine(lines[n - 1]).text);

/** The lines a page shows. */
const rows = (page: LinePage): string[] => (page.text === "" ? [] : page.text.split("\n"));

// Lines as files have them: mostly short, some long enough to be cut, in any script, with lone
// halves of surrogate pairs among them (the token estimate counts those its own way).
const piece = fc.constantFrom("a", " ", "\t", "é", "日", "😀", "\ud83d", "\ude00");
const repeated = fc.tuple(fc.string({ unit: piece, minLength: 1, maxLength: 4 }), fc.nat(1200));
const longLine = repeated.map(([s, times]) => s.repeat(times + 1));
const anyLine = fc.oneof(
  { weight: 4, arbitrary: fc.string({ maxLength: 40 }) },
  { weight: 1, arbitrary: longLine },
);
const anyRange = fc.tuple(fc.integer({ min: -3, max: 320 }), fc.integer({ min: -3, max: 320 }));

/** Reads `lines` page after page as the model does, following `next`, and holds each page to the
 *  rules: within both caps, ended by the cap it names, and every line of the window shown once, in
 *  order, under its own number. */
function expectReadThrough(
  lines: readonly string[],
  limit: number | undefined,
  range: [number, number] | undefined,
): void {
  const from = Math.max(1, range ? range[0] : 1);
  const to = Math.min(lines.length, range ? range[1] : lines.length);
  const want: string[] = [];
  for (let n = from; n <= to; n++) want.push(shownLine(lines, n));
  const got: string[] = [];
  let offset: number | undefined;
  for (let pages = 0; pages <= lines.length; pages++) {
    const page = pageLines(lines, { offset, limit, range });
    const shown = rows(page);
    got.push(...shown);
    expect(page.total).toBe(want.length);
    if (shown.length === 0) break;
    expect(shown.length).toBe(page.last - page.first + 1);
    expect(shown.length).toBeLessThanOrEqual(Math.min(MAX_LINES, Math.max(1, limit ?? MAX_LINES)));
    if (shown.length > 1) expect(estimateTokens(page.text)).toBeLessThanOrEqual(MAX_TOKENS);
    if (page.capped === "tokens") {
      const withNext = `${page.text}\n${shownLine(lines, page.last + 1)}`;
      expect(estimateTokens(withNext)).toBeGreaterThan(MAX_TOKENS);
    }
    if (page.capped === "lines") expect(shown.length).toBe(MAX_LINES);
    if (page.capped === null && page.next !== null) {
      // Short of the window's end with no cap to blame: only an explicit limit ends a page there.
      expect(limit).not.toBeUndefined();
      expect(shown.length).toBe(Math.max(1, limit ?? 0));
    }
    const long = lines.slice(page.first - 1, page.last).filter((l) => l.length > MAX_LINE_CHARS);
    expect(page.clipped).toBe(long.length);
    if (page.next === null) break;
    expect(page.next).toBe(page.last + 1);
    offset = page.next;
  }
  expect(got).toEqual(want);
}

describe("pageLines: a page of numbered lines, and where to read on", () => {
  it("shows the first 2,000 lines of a long file and says where the next page starts", () => {
    const page = pageLines(numbered(5412));
    expect(page).toMatchObject({ first: 1, last: 2000, total: 5412, next: 2001, capped: "lines" });
    expect(rows(page)[0]).toBe("1\tline 1");
    expect(rows(page)[1999]).toBe("2000\tline 2000");
    expect(linesShown(page)).toBe("lines 1-2,000 of 5,412");
    expect(linesNotice(page)).toBe(
      "[Showing lines 1-2,000 of 5,412. Use offset=2001 to read more.]",
    );
  });

  it("reads from an offset to the end, and says nothing when nothing is left", () => {
    const page = pageLines(numbered(5412), { offset: 4001 });
    expect(page).toMatchObject({ first: 4001, last: 5412, next: null, capped: null });
    expect(linesShown(page)).toBe("lines 4,001-5,412 of 5,412");
    expect(linesNotice(page)).toBe("");
  });

  it("calls a file shown in one page the whole file, and an empty one no lines", () => {
    expect(linesShown(pageLines(numbered(58)))).toBe("the whole file (58 lines)");
    expect(linesShown(pageLines(["only"]))).toBe("the whole file (1 line)");
    const empty = pageLines([]);
    expect(empty).toMatchObject({ text: "", first: 0, last: 0, total: 0, next: null });
    expect(linesShown(empty)).toBe("no lines");
    expect(linesNotice(empty)).toBe("");
  });

  it("ends where an explicit limit ends without calling that a cap", () => {
    const page = pageLines(numbered(5412), { offset: 10, limit: 3 });
    expect(rows(page)).toEqual(["10\tline 10", "11\tline 11", "12\tline 12"]);
    expect(page.capped).toBeNull();
    expect(linesNotice(page)).toBe("[Showing lines 10-12 of 5,412. Use offset=13 to read more.]");
  });

  it("holds a limit to 2,000 lines and reads one below 1 as a single line", () => {
    const lines = numbered(5412);
    expect(pageLines(lines, { limit: 5000 })).toMatchObject({ last: 2000, capped: "lines" });
    expect(pageLines(lines, { offset: 7, limit: 0 })).toMatchObject({ first: 7, last: 7, next: 8 });
    expect(pageLines(lines, { offset: 7, limit: -3 })).toMatchObject({ first: 7, last: 7 });
  });

  it("starts an offset before line 1 at line 1, and shows nothing for one past the end", () => {
    const lines = numbered(30);
    expect(pageLines(lines, { offset: -4 })).toMatchObject({ first: 1, last: 30 });
    expect(pageLines(lines, { offset: 31 })).toMatchObject({
      text: "",
      first: 0,
      last: 0,
      total: 30,
      next: null,
    });
  });

  it("keeps a range's own line numbers, and never calls a part the whole file", () => {
    const lines = numbered(5412);
    const part = pageLines(lines, { range: [120, 188] });
    expect(part).toMatchObject({ first: 120, last: 188, total: 69, next: null });
    expect(rows(part)[0]).toBe("120\tline 120");
    expect(linesShown(part)).not.toContain("whole file");
    // A part that starts at line 1 is still a part.
    expect(linesShown(pageLines(lines, { range: [1, 50] }))).not.toContain("whole file");
    // A range past the last line is kept to the lines there are.
    const all = pageLines(numbered(58), { range: [1, 1000] });
    expect(linesShown(all)).toBe("the whole file (58 lines)");
    expect(pageLines(lines, { range: [120, 188], offset: 5 })).toMatchObject({ first: 120 });
    expect(pageLines(lines, { range: [120, 188], offset: 189 })).toMatchObject({ first: 0 });
  });

  it("stops before the line that would pass about 25,000 tokens, and says so", () => {
    const lines = Array.from({ length: 1000 }, (_, i) => `${i + 1} ${"x".repeat(400)}`);
    const page = pageLines(lines);
    expect(page.capped).toBe("tokens");
    expect(estimateTokens(page.text)).toBeLessThanOrEqual(MAX_TOKENS);
    const withNext = `${page.text}\n${shownLine(lines, page.last + 1)}`;
    expect(estimateTokens(withNext)).toBeGreaterThan(MAX_TOKENS);
    expect(linesNotice(page)).toBe(
      `[Showing lines 1-${page.last} of 1,000 (stopped at about 25,000 tokens). Use offset=${page.last + 1} to read more.]`,
    );
  });

  it("counts the lines it cut at 2,000 characters", () => {
    const page = pageLines(["short", "y".repeat(5000), "z".repeat(MAX_LINE_CHARS + 1), "ok"]);
    expect(page.clipped).toBe(2);
    expect(rows(page)[3]).toBe("4\tok");
    expect(linesNotice(page)).toBe("[2 long lines were cut at 2,000 characters.]");
    const more = pageLines(["a".repeat(2500), ...numbered(10)], { limit: 3 });
    expect(linesNotice(more)).toBe(
      "[Showing lines 1-3 of 11. Use offset=4 to read more. 1 long line was cut at 2,000 characters.]",
    );
  });

  it("property: a shown line is the line itself, or its start and how long it was", () => {
    const lines = fc.array(anyLine, { minLength: 1, maxLength: 40, size: "max" });
    fc.assert(
      fc.property(lines, (all) => {
        rows(pageLines(all)).forEach((row, i) => {
          const line = all[i];
          const text = row.slice(row.indexOf("\t") + 1);
          if (line.length <= MAX_LINE_CHARS) {
            expect(text).toBe(line);
          } else {
            expect(text.startsWith(line.slice(0, MAX_LINE_CHARS - 1))).toBe(true);
            expect(text.endsWith(`of ${count(line.length)} characters]`)).toBe(true);
            expect(text.length).toBeLessThan(MAX_LINE_CHARS + 50);
          }
        });
      }),
      { numRuns: 100 },
    );
  });

  it("counts in cues when asked to", () => {
    const page = pageLines(numbered(2500));
    expect(linesShown(page, "cues")).toBe("cues 1-2,000 of 2,500");
    expect(linesNotice(page, "cues")).toBe(
      "[Showing cues 1-2,000 of 2,500. Use offset=2001 to read more.]",
    );
    expect(linesShown(pageLines(["one"]), "cues")).toBe("the whole file (1 cue)");
  });

  it("property: paging with `next` shows each line once, in order, within both caps", () => {
    fc.assert(
      fc.property(
        fc.array(anyLine, { maxLength: 300, size: "max" }),
        fc.option(fc.integer({ min: -2, max: 400 }), { nil: undefined }),
        fc.option(anyRange, { nil: undefined }),
        (lines, limit, range) => expectReadThrough(lines, limit, range),
      ),
      { numRuns: 150 },
    );
  });

  it("property: no page holds more than 2,000 lines, however long the file", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 4500 }),
        fc.option(fc.integer({ min: 500, max: 5000 }), { nil: undefined }),
        (n, limit) => expectReadThrough(numbered(n), limit, undefined),
      ),
      { numRuns: 30 },
    );
  });
});

describe("findLines and listMatches: what a find lists", () => {
  it("property: find counts every match in the window and lists the first `max` in order", () => {
    const apples = ["Apple pie", "banana", "", "grape APPLE", `${"x".repeat(2100)}apple`];
    fc.assert(
      fc.property(
        fc.array(fc.constantFrom(...apples), { maxLength: 300, size: "max" }),
        fc.option(anyRange, { nil: undefined }),
        fc.option(fc.integer({ min: 0, max: 120 }), { nil: undefined }),
        (lines, range, max) => {
          const from = Math.max(1, range ? range[0] : 1);
          const to = Math.min(lines.length, range ? range[1] : lines.length);
          const want: LineMatch[] = lines
            .map((text, i) => ({ line: i + 1, text }))
            .filter((m) => m.line >= from && m.line <= to && /apple/i.test(m.text))
            .map((m) => ({ line: m.line, text: clipLine(m.text).text }));
          const found = findLines(lines, parseFind("apple") as LineTest, { range, max });
          expect(found.total).toBe(want.length);
          expect(found.matches).toEqual(want.slice(0, max ?? MAX_FIND_MATCHES));
        },
      ),
      { numRuns: 200 },
    );
  });

  it("property: a find's list stays within about 25,000 tokens and says when it stopped", () => {
    const matched = fc.array(anyLine, { minLength: 1, maxLength: 150, size: "max" });
    fc.assert(
      fc.property(matched, (texts) => {
        const matches = texts.map((text, i) => ({ line: 3 * i + 1, text: clipLine(text).text }));
        const list = listMatches(matches, matches.length + 5);
        const listed = matches.slice(0, list.listed);
        expect(list.text).toBe(listed.map((m) => numberLine(m.line, m.text)).join("\n"));
        if (list.listed > 1) expect(estimateTokens(list.text)).toBeLessThanOrEqual(MAX_TOKENS);
        if (list.capped === "tokens") {
          const next = matches[list.listed];
          const withNext = `${list.text}\n${numberLine(next.line, next.text)}`;
          expect(estimateTokens(withNext)).toBeGreaterThan(MAX_TOKENS);
        } else {
          expect(list.listed).toBe(matches.length);
        }
        const cut = texts.slice(0, list.listed).filter((t) => t.length > MAX_LINE_CHARS);
        expect(list.clipped).toBe(cut.length);
        expect(list.notice).toContain(
          `Listed the first ${list.listed} of ${matches.length + 5} matches`,
        );
      }),
      { numRuns: 100 },
    );
  });
});

describe("prettyJson: JSON laid out before it is paged", () => {
  it("property: lays out any JSON as JSON.stringify(value, null, 2) would", () => {
    fc.assert(
      fc.property(fc.jsonValue(), (value) => {
        const laidOut = JSON.stringify(value, null, 2);
        expect(prettyJson(JSON.stringify(value))).toBe(laidOut);
        expect(prettyJson(JSON.stringify(value, null, "\t"))).toBe(laidOut);
      }),
      { numRuns: 300 },
    );
  });

  it("keeps the file's own digits, key order, repeated keys and escapes", () => {
    const text = '{"id":12345678901234567890,"b":1,"2":0,"b":2,"name":"caf\\u00e9"}';
    expect(prettyJson(text)).toBe(
      [
        "{",
        '  "id": 12345678901234567890,',
        '  "b": 1,',
        '  "2": 0,',
        '  "b": 2,',
        '  "name": "caf\\u00e9"',
        "}",
      ].join("\n"),
    );
  });

  it("turns a 50,000-character line of JSON into many short lines", () => {
    const takes = Array.from({ length: 900 }, (_, i) => ({
      id: i,
      name: `take ${i}`,
      tags: ["wide", "dusk"],
      ok: i % 2 === 0,
    }));
    const minified = JSON.stringify(takes);
    expect(minified.length).toBeGreaterThan(50_000);
    const lines = (prettyJson(minified) ?? "").split("\n");
    expect(lines.length).toBeGreaterThan(8000);
    expect(Math.max(...lines.map((line) => line.length))).toBeLessThan(30);
  });

  it("gives null for anything that is not one JSON value", () => {
    expect(prettyJson('{"a": 1,}')).toBeNull();
    expect(prettyJson("{'a': 1}")).toBeNull();
    expect(prettyJson('{"a": 1}\n{"a": 2}')).toBeNull();
    expect(prettyJson("")).toBeNull();
  });

  it("reads past a byte order mark", () => {
    expect(prettyJson('\uFEFF{"a":[1,2]}')).toBe('{\n  "a": [\n    1,\n    2\n  ]\n}');
  });

  it("does not parse a JSON text over 50 MB", () => {
    expect(prettyJson(`1${" ".repeat(PRETTY_JSON_MAX_CHARS)}`)).toBeNull();
  });
});
