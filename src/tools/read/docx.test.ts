import fc from "fast-check";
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
  const doc = parseDocx(makeDocx(RECIPE));
  if (isRefusal(doc)) throw new Error(doc.error);

  it("cuts sections at built-in heading styles, a custom style with an outline level and a direct outline level", () => {
    expect(doc.sections.map((s) => [s.section, s.title, s.level])).toEqual([
      ["0", "(before the first heading)", 1],
      ["1", "Beans", 1],
      ["1.1", "Roasting", 2],
      ["2", "Brewing", 1],
      ["3", "Direct outline heading", 1],
    ]);
  });

  it("never shows deleted revision text or a field's instruction, but shows the field's result", () => {
    const all = doc.lines.join("\n");
    expect(all).not.toContain("SECRETDELETED");
    expect(all).not.toContain("MERGEFORMAT");
    expect(all).toContain("Page 7");
  });

  it("keeps tabs and line breaks, lists, table rows and decoded entities", () => {
    expect(doc.lines).toContain("Roast to second crack.\tRest a day.");
    expect(doc.lines).toContain("Then grind.");
    expect(doc.lines).toContain("- First step");
    expect(doc.lines).toContain("Size | Grams");
    expect(doc.lines).toContain("Cup | 18");
    expect(doc.lines.join("\n")).toContain("gammaword & more <ok>.");
    // The tab stops in a paragraph's properties are not text.
    expect(doc.lines.join("\n")).not.toMatch(/^\t/m);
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
