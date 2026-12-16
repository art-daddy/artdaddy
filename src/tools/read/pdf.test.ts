// The PDF reader, checked the way the model reads it: real PDF files (src/test/pdfWriter.ts) read
// through the real pdf.js. pdf.js tells Node by its `process`, which the suite's DOM environment
// keeps, so here it runs its worker in-process as it would in the node environment. The file stays
// in the DOM environment because the suite's setup file (src/test/setup.ts) needs it.
import fc from "fast-check";
import { describe, expect, it } from "vitest";

import { STOPPED_ERROR } from "../../lib/stopped";
import { makePdf, type PdfSpec } from "../../test/pdfWriter";
import { MAX_TOKENS, count, estimateTokens } from "./limits";
import { parsePages, pdfFacts, pdfPageTexts, readPdf } from "./pdf";
import { isRefusal, type ReaderAnswer, type ReaderResult } from "./types";

function answer(result: ReaderResult): ReaderAnswer {
  if (isRefusal(result)) throw new Error(`refused: ${result.error}`);
  return result;
}

function refusal(result: ReaderResult): string {
  if (!isRefusal(result)) throw new Error(`answered: ${result.shown}`);
  return result.error;
}

/** A word on page `n` and nowhere else: the x keeps page 1's word from being part of page 12's. */
const only = (n: number): string => `marker${n}x`;
const pageText = (n: number): string[] => [
  `This is page ${n}.`,
  `Only here: ${only(n)} and nothing else.`,
];
/** A PDF of `pages` pages, each with its own word. */
const book = (pages: number, more: Omit<PdfSpec, "pages"> = {}): Uint8Array =>
  makePdf({ ...more, pages: Array.from({ length: pages }, (_, i) => pageText(i + 1)) });
/** The [Page n] lines of a read, in order. */
const heads = (content: string): string[] =>
  content.split("\n").filter((line) => line.startsWith("[Page "));
/** A page of 1,000 lines of about 140 characters: some 35,000 tokens, more than one call shows. */
const PROSE = "the quick brown fox jumps over the lazy dog ".repeat(3).trim();
const longPage = Array.from({ length: 1000 }, (_, i) => `Line ${i + 1}: ${PROSE}`);

describe("readPdf: pages", () => {
  it("reads a PDF of up to ten pages whole: each page's own words under its [Page n]", async () => {
    const a = answer(await readPdf(book(3), {}));
    expect(a).toMatchObject({
      shown: "the whole file (3 pages)",
      totals: { pages: 3 },
      notice: "",
      capped: null,
      clipped_lines: 0,
    });
    const pages = [1, 2, 3].map((n) => [`[Page ${n}]`, ...pageText(n)].join("\n"));
    expect(a.content).toBe(pages.join("\n\n"));
  });

  it("reads only the pages asked for, in the order asked", async () => {
    const pdf = book(25);
    const a = answer(await readPdf(pdf, { pages: "12-14" }));
    expect(a).toMatchObject({ shown: "pages 12-14 of 25", totals: { pages: 25 }, notice: "" });
    expect(heads(a.content)).toEqual(["[Page 12]", "[Page 13]", "[Page 14]"]);
    for (const n of [12, 13, 14]) expect(a.content).toContain(only(n));
    for (const n of [1, 11, 15, 25]) expect(a.content).not.toContain(only(n));
    const b = answer(await readPdf(pdf, { pages: "5, 1-2" }));
    expect(b.shown).toBe("pages 5, 1-2 of 25");
    expect(heads(b.content)).toEqual(["[Page 5]", "[Page 1]", "[Page 2]"]);
    expect(answer(await readPdf(pdf, { pages: "7" })).shown).toBe("page 7 of 25");
  });

  it("refuses a pages list it cannot read, and says what to write instead", async () => {
    const pdf = book(25);
    const cases: [string, RegExp][] = [
      ["1-21", /names more than 20 pages.*pages="1-20"/],
      ["0", /^there is no page 0: pages are numbered from 1 to 25\.$/],
      ["26", /^page 26 is past the end: this PDF has 25 pages\. Use pages from 1 to 25\.$/],
      ["5-3", /runs backwards.*"3-5"/],
      ["abc", /is not a list of pages/],
      [" , ", /^pages is empty/],
    ];
    for (const [pages, says] of cases) {
      expect(refusal(await readPdf(pdf, { pages })), pages).toMatch(says);
    }
  });

  it("says so of a page with no text, and that a PDF with no text anywhere looks scanned", async () => {
    const mixed = makePdf({ pages: [["first page words"], [], ["third page words"]] });
    const a = answer(await readPdf(mixed, {}));
    expect(a.content).toBe(
      [
        "[Page 1]\nfirst page words",
        "[Page 2: no text on this page; it may be a scanned picture]",
        "[Page 3]\nthird page words",
      ].join("\n\n"),
    );
    expect(a.notice).toBe("");
    const scan = answer(await readPdf(makePdf({ pages: [[], []] }), { pages: "1-2" }));
    expect(heads(scan.content)).toEqual([
      "[Page 1: no text on this page; it may be a scanned picture]",
      "[Page 2: no text on this page; it may be a scanned picture]",
    ]);
    expect(scan.notice).toMatch(/looks scanned.*read_file reads text only/);
  });

  it("reads a compressed PDF exactly as the same PDF uncompressed", async () => {
    const packed = book(4, { compress: true });
    const raw = Array.from(packed, (byte) => String.fromCharCode(byte)).join("");
    expect(raw).toContain("/FlateDecode");
    expect(raw).not.toContain(only(4));
    const plain = answer(await readPdf(book(4), {}));
    expect(plain.content).toContain(only(4));
    expect(answer(await readPdf(packed, {}))).toEqual(plain);
  });

  it("cuts a page of more than about 25,000 tokens between lines, and says how to go on", async () => {
    const pdf = makePdf({ pages: [longPage, ["page two"], ["page three"]] });
    const a = answer(await readPdf(pdf, { pages: "1-3" }));
    const [head, ...lines] = a.content.split("\n");
    expect(head).toBe("[Page 1]");
    expect(lines.length).toBeGreaterThan(100);
    expect(lines.length).toBeLessThan(longPage.length);
    expect(lines).toEqual(longPage.slice(0, lines.length));
    expect(estimateTokens(a.content)).toBeLessThanOrEqual(MAX_TOKENS);
    // Cut at the cap, not before it: one more line would have passed it.
    expect(estimateTokens(`${a.content}\n${longPage[lines.length]}`)).toBeGreaterThan(MAX_TOKENS);
    const taken = count(lines.length);
    expect(a).toMatchObject({ shown: `page 1 of 3, its first ${taken} of 1,000 lines` });
    expect(a.capped).toBe("tokens");
    expect(a.notice).toBe(
      `[Showing the first ${taken} of 1,000 lines of page 1 (stopped at about 25,000 tokens). ` +
        `Use find with pages="1" to search the rest of that page. ` +
        `Use pages="2-3" for the rest of what you asked for.]`,
    );
  });

  it("stops before the page that would pass about 25,000 tokens, and names the pages left", async () => {
    const pdf = makePdf({ pages: [["a short first page"], longPage, ["after it"]] });
    const a = answer(await readPdf(pdf, { pages: "1-3" }));
    expect(a).toMatchObject({
      content: "[Page 1]\na short first page",
      shown: "page 1 of 3",
      capped: "tokens",
    });
    expect(a.notice).toBe(
      "[Showing page 1 of 3 (stopped at about 25,000 tokens). " +
        'Use pages="2-3" for the rest of what you asked for.]',
    );
    // The next call goes on from the long page, which is cut in its turn.
    const next = answer(await readPdf(pdf, { pages: "2-3" }));
    expect(next.content.startsWith(`[Page 2]\n${longPage[0]}\n${longPage[1]}\n`)).toBe(true);
    expect(next.notice).toContain('Use pages="3" for the rest of what you asked for.');
  });

  it("joins text a form XObject draws as it looks: one word, two words, or two lines", async () => {
    // "foot" in 12-point Helvetica is 20.016 points wide (f 278, o 556, o 556 and t 278
    // thousandths of an em), so "ball" drawn from 72 + 20.016 touches it.
    const pdf = makePdf({
      pages: [
        { lines: ["foot"], forms: [{ x: 92.016, y: 720, text: "ball" }] },
        { lines: ["left"], forms: [{ x: 300, y: 720, text: "right" }] },
        { lines: ["top line"], forms: [{ x: 72, y: 600, text: "lower line" }] },
      ],
    });
    expect(answer(await readPdf(pdf, {})).content).toBe(
      "[Page 1]\nfootball\n\n[Page 2]\nleft right\n\n[Page 3]\ntop line\nlower line",
    );
  });
});

describe("readPdf: a PDF of more than ten pages, read without pages", () => {
  it("answers with its title, its page count and its bookmarks' pages, and no page's text", async () => {
    const pdf = book(25, {
      title: "Kitchen Basics",
      outline: [
        { title: "Getting started", page: 1 },
        {
          title: "Knives",
          page: 9,
          children: [
            { title: "Sharpening", page: 10 },
            { title: "Care (and cleaning)", page: 12 },
          ],
        },
        { title: "Heat", page: 17, name: "heat" },
        { title: "Notes", name: "nowhere" },
        { title: "Index", page: 25 },
      ],
    });
    const a = answer(await readPdf(pdf, {}));
    expect(a).toMatchObject({
      shown: "outline only (25 pages)",
      totals: { pages: 25 },
      capped: "pages",
    });
    expect(a.content.split("\n")).toEqual([
      "Title: Kitchen Basics",
      "25 pages. Bookmarks:",
      "Getting started (p.1)",
      "Knives (p.9)",
      "  Sharpening (p.10)",
      "  Care (and cleaning) (p.12)",
      "Heat (p.17)",
      "Notes",
      "Index (p.25)",
    ]);
    for (let n = 1; n <= 25; n++) expect(a.content).not.toContain(only(n));
    expect(a.notice).toContain('at most 20 a call (e.g. pages="1-5")');
    expect(a.notice).toContain("search the whole PDF with find");
  });

  it("says when it has no bookmarks, and how to search one too long to search whole", async () => {
    const a = answer(await readPdf(book(120), {}));
    expect(a.content).toBe("120 pages. It has no bookmarks.");
    expect(a.notice).toContain('find and pages, at most 100 pages a search (e.g. pages="1-100")');
  });
});

describe("readPdf: find", () => {
  it("finds a word that is only on page 17, and answers p.17", async () => {
    const pages = Array.from({ length: 25 }, (_, i) => pageText(i + 1));
    pages[16] = [...pages[16], "Smoke rises from the smoky kiln."];
    const a = answer(await readPdf(makePdf({ pages }), { find: "SMOKY" }));
    expect(a).toMatchObject({
      content: "p.17\tSmoke rises from the smoky kiln.",
      shown: '1 match for "SMOKY" in 25 pages',
      matches: 1,
      more_matches: false,
      notice: "",
    });
  });

  it("refuses to search more than 100 pages whole, and searches the pages it is given", async () => {
    const pages = Array.from({ length: 120 }, (_, i) => [`page ${i + 1}`]);
    pages[109] = ["the needle is here"];
    const pdf = makePdf({ pages });
    const whole = refusal(await readPdf(pdf, { find: "needle" }));
    expect(whole).toContain("too large to search whole (120 pages");
    expect(whole).toContain('pages="1-100"');
    expect(answer(await readPdf(pdf, { find: "needle", pages: "101-120" }))).toMatchObject({
      content: "p.110\tthe needle is here",
      shown: '1 match for "needle" in pages 101-120 of 120',
    });
    expect(refusal(await readPdf(pdf, { find: "needle", pages: "1-101" }))).toContain(
      "names more than 100 pages",
    );
  });

  it("lists 100 matches at most, and says where the rest begin", async () => {
    const pages = Array.from({ length: 30 }, (_, i) =>
      Array.from({ length: 5 }, (_, k) => `salt note ${i + 1}.${k + 1}`),
    );
    const a = answer(await readPdf(makePdf({ pages }), { find: "salt" }));
    const rows = a.content.split("\n");
    expect(rows).toHaveLength(100);
    expect(rows[0]).toBe("p.1\tsalt note 1.1");
    expect(rows[99]).toBe("p.20\tsalt note 20.5");
    expect(a).toMatchObject({
      shown: '150 matches for "salt" in 30 pages',
      matches: 100,
      more_matches: true,
      capped: null,
    });
    expect(a.notice).toBe(
      "[Listed the first 100 of 150 matches. " +
        'Use pages="21-30" to list the matches from page 21 on, or narrow the search.]',
    );
  });
});

describe("readPdf: files it cannot read", () => {
  it("refuses random bytes, an empty file and a PDF cut short, without throwing", async () => {
    let seed = 0x2545f491;
    const noise = Uint8Array.from({ length: 4096 }, () => {
      seed ^= seed << 13;
      seed ^= seed >>> 17;
      seed ^= seed << 5;
      return seed & 0xff;
    });
    const whole = book(3);
    const broken = [noise, new Uint8Array(0), whole.slice(0, 9), whole.slice(0, whole.length >> 1)];
    for (const bytes of broken) {
      expect(refusal(await readPdf(bytes, {}))).toMatch(/^could not be read as a PDF: /);
    }
    expect(await pdfFacts(noise)).toEqual({
      error: expect.stringMatching(/^could not be read as a PDF: /),
    });
  });

  it("refuses a PDF locked by a password, and says it needs a copy without one", async () => {
    expect(refusal(await readPdf(book(2, { locked: true }), {}))).toBe(
      "this PDF is protected by a password, so read_file cannot open it. " +
        "Ask for a copy saved without the password.",
    );
  });

  it("refuses offset, limit and section, and says a PDF is read by pages", async () => {
    const pdf = book(2);
    expect(refusal(await readPdf(pdf, { offset: 3 }))).toBe(
      'offset is not for PDF files: read a PDF by pages (e.g. pages="1-5", at most 20 a call) ' +
        "and search it with find.",
    );
    expect(refusal(await readPdf(pdf, { limit: 5, section: "2", pages: "1" }))).toMatch(
      /^limit and section are not for PDF files/,
    );
  });
});

describe("pdfFacts and pdfPageTexts", () => {
  it("gives the page count, the title and every bookmark with the page it points at", async () => {
    const pdf = book(12, {
      title: "Kitchen Basics",
      outline: [
        {
          title: "Start",
          page: 1,
          children: [{ title: "Deeper", page: 3, children: [{ title: "Deepest", page: 4 }] }],
        },
        { title: "End", page: 12, name: "end" },
        { title: "A web link" },
      ],
    });
    expect(await pdfFacts(pdf)).toEqual({
      pages: 12,
      title: "Kitchen Basics",
      outline: [
        { title: "Start", level: 1, page: 1 },
        { title: "Deeper", level: 2, page: 3 },
        { title: "Deepest", level: 3, page: 4 },
        { title: "End", level: 1, page: 12 },
        { title: "A web link", level: 1, page: null },
      ],
    });
    expect(await pdfFacts(book(2))).toEqual({ pages: 2, outline: [] });
  });

  it("gives the text of the pages asked for, and refuses a page that is not there", async () => {
    const pdf = makePdf({ pages: [pageText(1), [], pageText(3)] });
    expect(await pdfPageTexts(pdf, [3, 2, 1])).toEqual([
      pageText(3).join("\n"),
      "",
      pageText(1).join("\n"),
    ]);
    expect(await pdfPageTexts(pdf, [1, 4])).toEqual({
      error: "there is no page 4: this PDF has 3 pages. Use pages from 1 to 3.",
    });
  });

  it("leaves the bytes it is given whole, so the same bytes read again", async () => {
    const pdf = book(2);
    const first = answer(await readPdf(pdf, {}));
    expect(pdf.byteLength).toBeGreaterThan(0);
    expect(answer(await readPdf(pdf, {}))).toEqual(first);
  });

  it("reads two PDFs at once, each its own pages", async () => {
    const [long, short] = await Promise.all([
      readPdf(book(25), { pages: "20-21" }),
      readPdf(book(3), {}),
    ]);
    expect(heads(answer(long).content)).toEqual(["[Page 20]", "[Page 21]"]);
    expect(answer(short).shown).toBe("the whole file (3 pages)");
  });

  it("answers a Stop as cancelled, and the next read still works", async () => {
    const pdf = book(2);
    const stop = new AbortController();
    stop.abort();
    const { signal } = stop;
    expect(await readPdf(pdf, {}, { signal })).toEqual({ error: STOPPED_ERROR });
    expect(await pdfFacts(pdf, { signal })).toEqual({ error: STOPPED_ERROR });
    expect(await pdfPageTexts(pdf, [1], { signal })).toEqual({ error: STOPPED_ERROR });
    const late = new AbortController();
    const reading = readPdf(book(25), { pages: "1-20" }, { signal: late.signal });
    late.abort();
    expect(await reading).toEqual({ error: STOPPED_ERROR });
    expect(answer(await readPdf(pdf, {})).content).toContain(only(2));
  });
});

describe("parsePages", () => {
  it("reads single pages, ranges and lists, each page once, in the order written", () => {
    expect(parsePages("3", 10, 20)).toEqual({ pages: [3] });
    expect(parsePages(" 2, 4-6 ", 10, 20)).toEqual({ pages: [2, 4, 5, 6] });
    expect(parsePages("5, 1-3", 10, 20)).toEqual({ pages: [5, 1, 2, 3] });
    expect(parsePages("3, 3, 2-4", 10, 20)).toEqual({ pages: [3, 2, 4] });
    expect(parsePages("8 \u2013 9,", 10, 20)).toEqual({ pages: [8, 9] });
  });

  it("refuses more pages than one call takes, with the first that fit as the example", () => {
    expect(parsePages("5-40", 50, 20)).toEqual({
      error:
        'pages "5-40" names more than 20 pages, the most one call takes. ' +
        'Ask for at most 20 at a time, e.g. pages="5-24".',
    });
    expect(parsePages("1-10, 20-30", 50, 20)).toMatchObject({
      error: expect.stringContaining('e.g. pages="1-10, 20-29"'),
    });
    expect(parsePages("1-999999999", 50, 20)).toEqual({
      error: "page 999999999 is past the end: this PDF has 50 pages. Use pages from 1 to 50.",
    });
    expect(parsePages("2", 1, 20)).toEqual({
      error: 'page 2 is past the end: this PDF has 1 page. Use pages="1".',
    });
  });

  it("property: what it accepts is pages from 1 to the total, each once, no more than the most", () => {
    const token = fc.oneof(
      fc.nat(60).map(String),
      fc.tuple(fc.nat(60), fc.nat(60)).map(([a, b]) => `${a}-${b}`),
      fc.constantFrom("", " ", "x", "-", "3-", "1--2", "1.5", "+2", "2 3", "\u2013"),
    );
    const spec = fc.oneof(
      fc.array(token, { maxLength: 8 }).map((tokens) => tokens.join(",")),
      fc.string({ maxLength: 20 }),
    );
    fc.assert(
      fc.property(spec, fc.nat(50), fc.integer({ min: 1, max: 30 }), (s, total, max) => {
        const read = parsePages(s, total, max);
        if ("error" in read) {
          expect(read.error).not.toBe("");
          return;
        }
        expect(read.pages.length).toBeGreaterThan(0);
        expect(read.pages.length).toBeLessThanOrEqual(max);
        expect(new Set(read.pages).size).toBe(read.pages.length);
        for (const page of read.pages) {
          expect(Number.isInteger(page)).toBe(true);
          expect(page).toBeGreaterThanOrEqual(1);
          expect(page).toBeLessThanOrEqual(total);
        }
      }),
      { numRuns: 500 },
    );
  });

  it("property: pages written in any order, as single pages and ranges, read back in order", () => {
    const anyPages = fc.uniqueArray(fc.integer({ min: 1, max: 60 }), {
      minLength: 1,
      maxLength: 30,
    });
    const comma = fc.constantFrom(",", ", ", " , ", ",  ");
    fc.assert(
      fc.property(anyPages, comma, fc.boolean(), (pages, sep, spaced) => {
        // Written as a careful writer would: each run of pages that follow on as one range.
        const tokens: string[] = [];
        for (let i = 0; i < pages.length;) {
          let j = i;
          while (j + 1 < pages.length && pages[j + 1] === pages[j] + 1) j++;
          tokens.push(j === i ? `${pages[i]}` : `${pages[i]}${spaced ? " - " : "-"}${pages[j]}`);
          i = j + 1;
        }
        const spec = tokens.join(sep);
        expect(parsePages(spec, 60, 30)).toEqual({ pages });
        if (pages.length > 1) expect("error" in parsePages(spec, 60, pages.length - 1)).toBe(true);
      }),
      { numRuns: 300 },
    );
  });
});
