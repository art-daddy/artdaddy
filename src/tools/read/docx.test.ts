import fc from "fast-check";
import { strToU8, zipSync } from "fflate";
import { describe, expect, it } from "vitest";

import { makeDocx, oleBytes, type DocxBlock } from "../../test/docxWriter";
import { parseDocx, readDocx } from "./docx";
import { isRefusal, type ReaderAnswer, type ReaderResult } from "./types";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

function answer(r: ReaderResult): ReaderAnswer {
  if (isRefusal(r)) throw new Error(`refused: ${r.error}`);
  return r;
}

const RECIPE: DocxBlock[] = [
  { p: ["A short preface about the cafe."] },
  { heading: 1, text: "Beans" },
  { p: ["Arabica from the highlands, word alphaword."] },
  { heading: 2, text: "Roasting" },
  { p: ["Roast to second crack.", { tab: true }, "Rest a day.", { br: true }, "Then grind."] },
  { heading: 1, text: "Brewing", style: "Chapter" },
  { p: ["Pour slowly; word betaword."] },
  { p: ["Weigh the water", { deleted: "SECRETDELETED" }, " carefully."] },
  { p: ["Page ", { field: { instr: " PAGE \\* MERGEFORMAT ", result: "7" } }] },
  { p: ["First step"], list: true },
  {
    table: [
      ["Size", "Grams"],
      ["Cup", "18"],
    ],
  },
  { p: ["Direct outline heading"], outline: 0 },
  { p: ["Tail text with word gammaword & more <ok>."] },
];

describe("parseDocx", () => {
  /** Parsed inside each test, so each test is held to the code it runs. */
  const recipe = () => {
    const doc = parseDocx(makeDocx(RECIPE));
    if (isRefusal(doc)) throw new Error(doc.error);
    return doc;
  };

  it("cuts sections at built-in heading styles, a custom style with an outline level and a direct outline level", () => {
    const doc = recipe();
    expect(doc.sections.map((s) => [s.section, s.title, s.level])).toEqual([
      ["0", "(before the first heading)", 1],
      ["1", "Beans", 1],
      ["1.1", "Roasting", 2],
      ["2", "Brewing", 1],
      ["3", "Direct outline heading", 1],
    ]);
  });

  it("never shows deleted revision text or a field's instruction, but shows the field's result", () => {
    const all = recipe().lines.join("\n");
    expect(all).not.toContain("SECRETDELETED");
    expect(all).not.toContain("MERGEFORMAT");
    expect(all).toContain("Page 7");
  });

  it("keeps tabs and line breaks, lists, table rows and decoded entities", () => {
    const doc = recipe();
    expect(doc.lines).toContain("Roast to second crack.\tRest a day.");
    expect(doc.lines).toContain("Then grind.");
    expect(doc.lines).toContain("- First step");
    expect(doc.lines).toContain("Size | Grams");
    expect(doc.lines).toContain("Cup | 18");
    expect(doc.lines.join("\n")).toContain("gammaword & more <ok>.");
    // The tab stops in a paragraph's properties are not text.
    expect(doc.lines.join("\n")).not.toMatch(/^\t/m);
  });

  it("writes each heading as a line of #, one per level, with a blank line before it", () => {
    const doc = recipe();
    const at = doc.lines.indexOf("## Roasting");
    expect(at).toBeGreaterThan(0);
    expect(doc.lines[at - 1]).toBe("");
    expect(doc.lines).toContain("# Beans");
    expect(doc.lines[doc.lines.length - 1]).not.toBe("");
  });

  it("decodes the character references a word processor writes, and leaves an impossible one as it is", () => {
    const doc = parseDocx(
      makeDocx([
        { p: [{ raw: "It&#8217;s &#x2014; &#X41; &amp;&quot;&apos; &#99999999; &bogus;" }] },
      ]),
    );
    expect(isRefusal(doc) ? [] : doc.lines).toEqual([`It’s — A &"' &#99999999; &bogus;`]);
  });

  it("finds a heading by the style it is based on, and not at outline level 9 or in the Title style", () => {
    const doc = parseDocx(
      makeDocx([
        { p: ["Opening"], style: "Title" },
        { p: ["Lead in"], style: "ChapterLead" },
        { p: ["Just body text"], outline: 9 },
        { p: ["A note"], style: "Normal" },
      ]),
    );
    expect(isRefusal(doc) ? [] : doc.sections.map((s) => [s.title, s.level])).toEqual([
      ["(before the first heading)", 1],
      ["Lead in", 1],
    ]);
  });

  it("reads a no-break hyphen as a hyphen, and a line break in a table cell as a space", () => {
    const doc = parseDocx(
      makeDocx([
        { p: ["well", { nbh: true }, "known"] },
        { table: [[["first", { br: true }, "second"], "x"]] },
      ]),
    );
    expect(isRefusal(doc) ? [] : doc.lines).toEqual(["well-known", "first second | x"]);
  });

  it("takes its title from the document's properties", () => {
    const doc = parseDocx(makeDocx([{ p: ["x"] }], { title: "Shoot & script" }));
    expect(isRefusal(doc) ? null : doc.title).toBe("Shoot & script");
  });

  it("reads a text box once, and keeps the words of the paragraph around it", () => {
    const doc = parseDocx(
      makeDocx([
        { p: ["before ", { textbox: "BOXED words" }, "after"] },
        { p: ["next paragraph"] },
      ]),
    );
    const lines = isRefusal(doc) ? [] : doc.lines;
    expect(lines.filter((l) => l.includes("BOXED words"))).toHaveLength(1);
    expect(lines).toContain("before after");
    expect(lines.indexOf("next paragraph")).toBeGreaterThan(lines.indexOf("before after"));
  });

  it("drops empty paragraphs at the start and keeps one blank line for a run of them", () => {
    const doc = parseDocx(
      makeDocx([{ p: [""] }, { p: ["a"] }, { p: [""] }, { p: [""] }, { p: ["b"] }, { p: [""] }]),
    );
    expect(isRefusal(doc) ? [] : doc.lines).toEqual(["a", "", "b"]);
  });

  it("refuses a zip with no document part, and does not call other bytes an old .doc", () => {
    const noDocument = zipSync({ "word/styles.xml": strToU8("<w:styles/>") });
    expect((parseDocx(noDocument) as Any).error).toMatch(/no document part/);
    expect((parseDocx(new Uint8Array([0xd0, 0xcf, 1, 2, 3, 4])) as Any).error).toMatch(
      /not a valid \.docx/,
    );
  });

  it("finds Heading1 by its id when the file has no styles part", () => {
    const bare = parseDocx(
      makeDocx([{ heading: 1, text: "Only" }, { p: ["body"] }], { styles: false }),
    );
    expect(isRefusal(bare) ? [] : bare.sections.map((s) => s.title)).toEqual(["Only"]);
  });

  it("refuses an old binary .doc and bytes that are not a .docx", () => {
    expect((parseDocx(oleBytes()) as Any).error).toMatch(/old Word \.doc|password/);
    expect((parseDocx(new Uint8Array([1, 2, 3, 4])) as Any).error).toMatch(/not a valid \.docx/);
  });
});

describe("a table of contents is not a section", () => {
  const sections = (body: DocxBlock[]): string[][] => {
    const doc = parseDocx(makeDocx(body));
    if (isRefusal(doc)) throw new Error(doc.error);
    return doc.sections.map((s) => [s.section ?? "", s.title]);
  };
  /** The chapters a guide has, 4.1 and 4.2 under the fourth. */
  const CHAPTERS: DocxBlock[] = [
    { heading: 1, text: "Purpose" },
    { p: ["why"] },
    { heading: 1, text: "Colour" },
    { p: ["warm"] },
    { heading: 1, text: "Type" },
    { p: ["serif"] },
    { heading: 1, text: "Sound" },
    { heading: 2, text: "Voice" },
    { p: ["one take"] },
    { heading: 2, text: "Music bed" },
    { p: ["MUSICWORDS"] },
  ];
  const NUMBERED = [
    ["1", "Purpose"],
    ["2", "Colour"],
    ["3", "Type"],
    ["4", "Sound"],
    ["4.1", "Voice"],
    ["4.2", "Music bed"],
  ];
  const entries: DocxBlock[] = [
    {
      p: [
        { field: { instr: ' TOC \\o "1-3" \\h \\z \\u ', result: "Purpose" } },
        { tab: true },
        "1",
      ],
      style: "TOC1",
    },
    { p: ["Colour", { tab: true }, "1"], style: "TOC1" },
    { p: ["Voice", { tab: true }, "2"], style: "TOC2" },
  ];

  it("numbers the headings as the document does when Word's own contents block and a title come first", () => {
    const body: DocxBlock[] = [
      { p: ["Ember guide"], style: "Title" },
      { p: ["A short preface."] },
      { sdt: "Table of Contents", blocks: [{ p: ["Contents"], style: "TOCHeading" }, ...entries] },
      ...CHAPTERS,
    ];
    expect(sections(body)).toEqual([["0", "(before the first heading)"], ...NUMBERED]);
    const a = answer(readDocx(makeDocx(body), { section: "4.2" }));
    expect(a.content).toContain("MUSICWORDS");
    expect(a.shown).toContain('section 4.2 "Music bed"');
  });

  it("does not count the title of a contents block written in a heading style, whatever the block is made of", () => {
    const plain: DocxBlock[] = [
      { p: ["Purpose\t1"], style: "TOC1" },
      { p: ["Voice\t2"], style: "TOC2" },
    ];
    const field: DocxBlock[] = [
      { p: [{ field: { instr: ' TOC \\o "1-3" ', result: "Purpose" } }], style: "Normal" },
    ];
    const gallery: DocxBlock[] = [{ sdt: "Table of Contents", blocks: [{ p: ["Purpose"] }] }];
    const cases: [string, DocxBlock[]][] = [
      ["Heading 1 over TOC-styled entries", [{ heading: 1, text: "Contents" }, ...plain]],
      ["Heading 1 over a TOC field", [{ heading: 1, text: "Table of Contents" }, ...field]],
      ["Heading 1 over Word's contents block", [{ heading: 1, text: "Contents" }, ...gallery]],
      [
        "the Contents Heading style over entries",
        [{ p: ["Inhalt"], style: "ContentsHeading" }, ...plain],
      ],
      ["the TOC Heading style on its own", [{ p: ["Sommaire"], style: "TOCHeading" }, ...plain]],
      [
        "a heading and a blank line before the entries",
        [{ heading: 1, text: "Contents" }, { p: [""] }, ...plain],
      ],
    ];
    for (const [what, front] of cases)
      expect(sections([...front, ...CHAPTERS]), what).toEqual([
        ["0", "(before the first heading)"],
        ...NUMBERED,
      ]);
  });

  it("keeps the numbering of a document that has no contents block", () => {
    expect(sections(CHAPTERS)).toEqual(NUMBERED);
  });

  it("keeps a chapter that is named Contents when real text follows it", () => {
    expect(
      sections([
        { heading: 1, text: "Contents" },
        { p: ["What the box holds: a camera and a cable."] },
        { heading: 1, text: "Care" },
      ]),
    ).toEqual([
      ["1", "Contents"],
      ["2", "Care"],
    ]);
  });

  it("does not take a real heading that merely follows the entries for the contents' own", () => {
    expect(
      sections([
        { heading: 1, text: "Contents" },
        ...entries,
        { heading: 1, text: "Purpose" },
        { p: ["why"] },
      ]),
    ).toEqual([
      ["0", "(before the first heading)"],
      ["1", "Purpose"],
    ]);
  });

  it("the entries' own words stay readable as text before the first heading", () => {
    const doc = parseDocx(
      makeDocx([
        {
          sdt: "Table of Contents",
          blocks: [{ p: ["Contents"], style: "TOCHeading" }, ...entries],
        },
        ...CHAPTERS,
      ]),
    );
    const lines = isRefusal(doc) ? [] : doc.lines;
    expect(lines.indexOf("Contents")).toBeGreaterThanOrEqual(0);
    expect(lines.indexOf("Contents")).toBeLessThan(lines.indexOf("# Purpose"));
  });
});

describe("readDocx", () => {
  const bytes = makeDocx(RECIPE);

  it("shows one section by number: its own words, not the next section's", () => {
    const a = answer(readDocx(bytes, { section: "1" }));
    expect(a.content).toContain("alphaword");
    expect(a.content).toContain("second crack"); // its subsection
    expect(a.content).not.toContain("betaword");
    expect(a.shown).toContain('section 1 "Beans"');
  });

  it("shows a section by words of its heading", () => {
    const a = answer(readDocx(bytes, { section: "brewing" }));
    expect(a.content).toContain("betaword");
    expect(a.content).not.toContain("alphaword");
  });

  it("refuses a section that does not exist and lists the ones that do", () => {
    const r = readDocx(bytes, { section: "9" });
    expect(isRefusal(r) && r.error).toMatch(/no section "9".*0, 1, 1\.1, 2, 3/);
  });

  it("find gives each match's line and section", () => {
    const a = answer(readDocx(bytes, { find: "betaword" }));
    expect(a.matches).toBe(1);
    expect(a.content).toMatch(/^\d+\t§2\t.*betaword/);
    expect(readDocx(bytes, { find: "SECRETDELETED" })).toMatchObject({ matches: 0 });
  });

  it("refuses pages: a Word document has none", () => {
    expect(isRefusal(readDocx(bytes, { pages: "1" }))).toBe(true);
  });

  it("says an empty document is empty, and that a document without headings has no sections", () => {
    expect(readDocx(makeDocx([]), {})).toMatchObject({
      shown: "the document is empty",
      totals: { lines: 0, sections: 0 },
      content: "",
    });
    const flat = makeDocx([{ p: ["only words"] }]);
    expect((readDocx(flat, { section: "1" }) as Any).error).toMatch(/no headings/);
    expect(answer(readDocx(flat, {})).content).toBe("1\tonly words");
  });

  it("a section asked for by words names the other sections that hold them", () => {
    const two = makeDocx([
      { heading: 1, text: "Coffee beans" },
      { p: ["first"] },
      { heading: 1, text: "Coffee brewing" },
      { p: ["second"] },
    ]);
    const a = answer(readDocx(two, { section: "coffee" }));
    expect(a.content).toContain("first");
    expect(a.content).not.toContain("second");
    expect(a.notice).toContain("Other sections with those words: 2.");
  });

  it("find inside one section looks only there", () => {
    const two = makeDocx([
      { heading: 1, text: "One" },
      { p: ["smoky one"] },
      { heading: 1, text: "Two" },
      { p: ["smoky two"] },
    ]);
    const a = answer(readDocx(two, { section: "2", find: "smoky" }));
    expect(a.matches).toBe(1);
    expect(a.content).toMatch(/^\d+\t§2\tsmoky two$/);
    expect(a.shown).toContain('section 2 "Two"');
  });

  it("each outline entry gives the lines where its section is, indented by level", () => {
    const a = answer(readDocx(bytes, {}));
    const entries = (a.outline ?? "").split("\n");
    expect(entries.length).toBe(5);
    for (const entry of entries) {
      const m = /^( *)([\d.]+) {2}(.+) \(lines (\d+)-(\d+)\)$/.exec(entry);
      expect(m, entry).not.toBeNull();
      const [, indent, number, title, from, to] = m!;
      expect(indent.length).toBe(2 * (number.split(".").length - 1));
      const part = answer(
        readDocx(bytes, { offset: Number(from), limit: Number(to) - Number(from) + 1 }),
      );
      const first = part.content.split("\n")[0];
      expect(first.startsWith(`${from}\t`)).toBe(true);
      if (number !== "0") expect(first).toContain(`# ${title}`);
      expect(part.content.split("\n").length).toBe(Number(to) - Number(from) + 1);
    }
  });

  it("lists at most 200 sections in the outline and counts the rest", () => {
    const many = makeDocx(
      Array.from({ length: 205 }, (_, i): DocxBlock[] => [
        { heading: 1, text: `Part ${i + 1}` },
        { p: [`text ${i + 1}`] },
      ]).flat(),
    );
    const outline = (answer(readDocx(many, {})).outline ?? "").split("\n");
    expect(outline).toHaveLength(201);
    expect(outline[200]).toBe("... and 5 more sections");
  });

  it("reads the whole document with numbered lines and an outline", () => {
    const a = answer(readDocx(bytes, {}));
    expect(a.content.split("\n")[0]).toMatch(/^1\t/);
    expect(a.outline).toContain("1.1  Roasting");
    expect(a.totals.sections).toBe(5);
  });

  it("pages a long section with offset/limit and says how to read on", () => {
    const long = makeDocx([
      { heading: 1, text: "Long" },
      ...Array.from({ length: 50 }, (_, i): DocxBlock => ({ p: [`line ${i + 1}`] })),
      { heading: 1, text: "After" },
    ]);
    const first = answer(readDocx(long, { section: "1", limit: 10 }));
    expect(first.content.split("\n")).toHaveLength(10);
    expect(first.notice).toMatch(/Use offset=\d+/);
    const next = Number(/offset=(\d+)/.exec(first.notice ?? "")?.[1]);
    const second = answer(readDocx(long, { section: "1", offset: next, limit: 10 }));
    expect(second.content.split("\n")[0].startsWith(`${next}\t`)).toBe(true);
    expect(second.content).not.toContain("After");
  });
});

describe("properties", () => {
  const word = fc.stringMatching(/^[a-z]{3,8}$/);
  const blocks = fc.array(
    fc.oneof(
      fc.record({ heading: fc.integer({ min: 1, max: 3 }), text: word }),
      fc.record({ p: fc.array(word, { minLength: 1, maxLength: 4 }).map((ws) => [ws.join(" ")]) }),
    ),
    { minLength: 1, maxLength: 30 },
  ) as fc.Arbitrary<DocxBlock[]>;

  it("every paragraph's words appear in order, and sibling sections never overlap", () => {
    fc.assert(
      fc.property(blocks, (body) => {
        const doc = parseDocx(makeDocx(body));
        if (isRefusal(doc)) return false;
        const text = doc.lines.join("\n");
        let at = 0;
        for (const b of body) {
          const w = "heading" in b ? b.text : "p" in b ? String(b.p[0]) : "";
          const found = text.indexOf(w, at);
          if (found < 0) return false;
          at = found;
        }
        const top = doc.sections.filter((s) => s.level === 1 && s.section !== "0");
        for (let i = 1; i < top.length; i++)
          if (top[i].lines![0] <= top[i - 1].lines![1]) return false;
        return true;
      }),
      { numRuns: 80 },
    );
  });
});
