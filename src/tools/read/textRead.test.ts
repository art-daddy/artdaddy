import fc from "fast-check";
import { describe, expect, it } from "vitest";

import { MAX_TOKENS, estimateTokens } from "./limits";
import { readText, type TextKind } from "./textRead";
import { isRefusal, type ReaderAnswer, type ReaderResult } from "./types";

function answer(result: ReaderResult): ReaderAnswer {
  if (isRefusal(result)) throw new Error(`refused: ${result.error}`);
  return result;
}

function refusal(result: ReaderResult): string {
  if (!isRefusal(result)) throw new Error(`answered: ${result.shown}`);
  return result.error;
}

/** Every page the model reads when it follows each "Use offset=N" until there is none. */
function readThrough(text: string, kind: TextKind): ReaderAnswer[] {
  const pages: ReaderAnswer[] = [];
  let offset: number | undefined;
  for (let i = 0; i < 50; i++) {
    const page = answer(readText(text, kind, { offset }));
    pages.push(page);
    const next = /Use offset=(\d+)/.exec(page.notice ?? "");
    if (next === null) return pages;
    offset = Number(next[1]);
  }
  throw new Error("the pages never ended");
}

describe("readText: JSON", () => {
  it("lays one-line JSON out before paging it: no line is cut and every value reads back", () => {
    const shots = Array.from({ length: 400 }, (_, i) => ({
      id: i + 1,
      title: `Market at dawn, take ${i + 1}`,
      note: "Wide shot of the stalls opening, warm light from the left, a few people walking by.",
      path: `media/market/take_${i + 1}.mp4`,
    }));
    const pages = readThrough(JSON.stringify(shots), "json");
    expect(pages.length).toBeGreaterThan(1);
    for (const page of pages) expect(page.clipped_lines).toBe(0);
    const rows = pages.flatMap((page) => page.content.split("\n"));
    expect(rows.map((row) => Number(row.slice(0, row.indexOf("\t"))))).toEqual(
      rows.map((_, i) => i + 1),
    );
    const text = rows.map((row) => row.slice(row.indexOf("\t") + 1)).join("\n");
    expect(JSON.parse(text)).toEqual(shots);
  });

  it("reads a file that is not valid JSON as text, and says so first", () => {
    const a = answer(readText('{"a": 1}\n{"a": 2}\n', "json", {}));
    expect(a.content).toBe('1\t{"a": 1}\n2\t{"a": 2}');
    expect(a.notice).toMatch(/^This is not valid JSON/);
  });
});

describe("readText: paging", () => {
  it("shows a long log a page at a time and says where the next page starts", () => {
    const log = Array.from({ length: 2500 }, (_, i) => `INFO frame ${i + 1} decoded`).join("\n");
    const a = answer(readText(log, "log", {}));
    expect(a).toMatchObject({
      shown: "lines 1-2,000 of 2,500",
      totals: { lines: 2500 },
      capped: "lines",
    });
    expect(a.notice).toBe("[Showing lines 1-2,000 of 2,500. Use offset=2001 to read more.]");
  });

  it("strips a byte order mark, and answers an empty file as empty at any offset", () => {
    expect(answer(readText("\uFEFFhello", "text", {})).content).toBe("1\thello");
    for (const empty of ["", "\uFEFF"]) {
      expect(answer(readText(empty, "text", { offset: 5 }))).toMatchObject({
        shown: "the file is empty",
        totals: { lines: 0 },
        content: "",
      });
    }
  });

  it("refuses an offset past the end, saying how many lines there are", () => {
    expect(refusal(readText("a\nb\nc\n", "text", { offset: 4 }))).toBe(
      "offset 4 is past the end: the file has 3 lines. Use an offset from 1 to 3.",
    );
    expect(refusal(readText("a\nb\nc\n", "text", { offset: 9, find: "a" }))).toContain(
      "the file has 3 lines",
    );
  });

  it("property: a file with Windows line ends reads exactly as with Unix ones", () => {
    const fileLines = fc.array(fc.string({ maxLength: 20 }), { maxLength: 60, size: "max" });
    const kind = fc.constantFrom<TextKind>("text", "json", "csv", "log", "markdown");
    const request = fc.record({
      offset: fc.option(fc.integer({ min: 1, max: 70 }), { nil: undefined }),
      limit: fc.option(fc.integer({ min: 1, max: 30 }), { nil: undefined }),
      find: fc.option(fc.constantFrom("a", "/^\\s*$/", "E"), { nil: undefined }),
    });
    fc.assert(
      fc.property(fileLines, fc.boolean(), kind, request, (lines, ended, k, req) => {
        const unix = lines.join("\n") + (ended ? "\n" : "");
        const windows = lines.join("\r\n") + (ended ? "\r\n" : "");
        expect(readText(windows, k, req)).toEqual(readText(unix, k, req));
      }),
      { numRuns: 200 },
    );
  });
});

describe("readText: find", () => {
  const notes = [
    "Tasting notes",
    "Smoky, with a long finish",
    "sweet",
    "smoky nose and SMOKY palate",
    "peat",
  ].join("\n");
  // Line n warns when n % 3 === 1: lines 1, 4, ..., 1000, which is 334 of them.
  const logLine = (n: number): string => `${n} ${n % 3 === 1 ? "WARN disk slow" : "INFO ok"}`;
  const log = Array.from({ length: 1000 }, (_, i) => logLine(i + 1)).join("\n");

  it("finds words in any case and lists the lines under their numbers", () => {
    const a = answer(readText(notes, "text", { find: "smoky" }));
    expect(a.content).toBe("2\tSmoky, with a long finish\n4\tsmoky nose and SMOKY palate");
    expect(a).toMatchObject({
      shown: '2 matches for "smoky" in 5 lines',
      matches: 2,
      more_matches: false,
      notice: "",
    });
  });

  it("finds by a regular expression written /pattern/flags", () => {
    const a = answer(readText(notes, "text", { find: "/^(sweet|peat)$/" }));
    expect(a.content).toBe("3\tsweet\n5\tpeat");
    expect(a.shown).toBe("2 matches for /^(sweet|peat)$/ in 5 lines");
  });

  it("says so when nothing matches", () => {
    expect(answer(readText(notes, "text", { find: "vanilla" }))).toMatchObject({
      shown: 'no match for "vanilla" in 5 lines',
      content: "",
      matches: 0,
      more_matches: false,
    });
  });

  it("refuses a regular expression that does not compile, saying why", () => {
    expect(refusal(readText(notes, "text", { find: "/(unclosed/" }))).toMatch(
      /^find is not a valid regular expression/,
    );
  });

  it("lists the first 100 matches and says how many there were", () => {
    const a = answer(readText(log, "log", { find: "warn" }));
    const rows = a.content.split("\n");
    expect(rows).toHaveLength(100);
    expect(rows[0]).toBe("1\t1 WARN disk slow");
    expect(rows[99]).toBe("298\t298 WARN disk slow");
    expect(a).toMatchObject({
      shown: '334 matches for "warn" in 1,000 lines',
      matches: 100,
      more_matches: true,
    });
    expect(a.notice).toBe(
      "[Listed the first 100 of 334 matches. Narrow the search or use offset/limit to search part of the file.]",
    );
  });

  it("searches only offset..offset+limit-1 when given them, and past line 2,000 when not", () => {
    const part = answer(readText(log, "log", { find: "warn", offset: 100, limit: 50 }));
    expect(part.shown).toBe('17 matches for "warn" in lines 100-149 of 1,000');
    expect(part.content.split("\n")[0]).toBe("100\t100 WARN disk slow");
    const long = Array.from({ length: 3000 }, (_, i) => (i === 2998 ? "the one" : "filler"));
    const one = answer(readText(long.join("\n"), "text", { find: "one" }));
    expect(one.content).toBe("2999\tthe one");
  });

  it("stops the list before it passes about 25,000 tokens, and says so", () => {
    const wide = Array.from({ length: 100 }, (_, i) => `${i} ${"é".repeat(1900)}`).join("\n");
    const a = answer(readText(wide, "text", { find: "é" }));
    expect(estimateTokens(a.content)).toBeLessThanOrEqual(MAX_TOKENS);
    expect(a.matches).toBeLessThan(100);
    expect(a).toMatchObject({ capped: "tokens", more_matches: true });
    expect(a.notice).toContain("(stopped at about 25,000 tokens)");
  });
});

describe("readText: CSV", () => {
  const csv = ["id,name,seconds", "1,intro,2.50", "2,market,3.20", "3,close,3.60"].join("\r\n");

  it("names the columns when a read starts past the first line", () => {
    const a = answer(readText(csv, "csv", { offset: 3 }));
    expect(a.content).toBe("3\t2,market,3.20\n4\t3,close,3.60");
    expect(a.notice).toBe("Columns: id,name,seconds");
    expect(answer(readText(csv, "csv", {})).notice).toBe("");
  });

  it("names the columns for a find whose list does not start with the first line", () => {
    const a = answer(readText(csv, "csv", { find: "close" }));
    expect(a.content).toBe("4\t3,close,3.60");
    expect(a.notice).toBe("Columns: id,name,seconds");
    expect(answer(readText(csv, "csv", { find: "name" })).notice).toBe("");
  });
});

describe("readText: parts that belong to other kinds of file", () => {
  it("refuses pages and section, and says what to use instead", () => {
    const pages = refusal(readText("a", "text", { pages: "1-3" }));
    expect(pages).toContain("pages is only for PDF files");
    expect(pages).toContain("offset and limit");
    expect(refusal(readText("a", "markdown", { section: "2" }))).toContain(
      "section is only for Word files",
    );
  });
});
