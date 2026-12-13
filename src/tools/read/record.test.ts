// The usage record of a read_file call, held to its rule for every kind of thing read and every place it
// is read from: the record (the tool_call event the app sends to our service, kept with the account) holds
// the facts of the read and none of the document's words. Each case reads a real document through the
// registry, the door both the in-app agent and a program over MCP reach read_file by (the two doors
// themselves: api/agentEvents.readFile.test.ts), and looks at the record buffered for sending. Every
// document carries made-up words found nowhere else, so any of them in a record is the document leaking.
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { __bufferedAgentEvents, __resetAgentEvents } from "../../api/agentEvents";
import { __rememberForTests, __resetDocuments, describeDocument } from "../../agent/documents";
import { useAuth } from "../../store/auth";
import { makeDocx } from "../../test/docxWriter";
import { makePdf } from "../../test/pdfWriter";
import { ReadDisk } from "../../test/readDisk";
import { createToolRegistry } from "..";
import { agentToolContext } from "../agentStore";
import { joinPath, ProjectStoreAccess } from "../store";
import { readDocx } from "./docx";
import { CUT, readFileRecord, RECORDED_KINDS, RECORDED_SOURCES } from "./record";
import { readSubtitles } from "./subtitles";
import { readText } from "./textRead";
import { isRefusal } from "./types";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

const DIR = "C:/Users/u/AppData/Roaming/ArtDaddy/projects/p1";

/** The documents' own words. None of them is in a path the tests read by. */
const WORDS = [
  "Quillfeather",
  "Brambleton",
  "48151623",
  "Cobblemarsh",
  "Fennimore",
  "Wrenhallow",
  "Glimmerdeep",
  "Pemberwick",
  "Sorrelgate",
  "Thistledown",
  "Marlowcrest",
  "Vantablue",
  "90210417",
  "Oxbridgeworth",
  "Hallowmere",
  "Larkspurwell",
  "31415926",
  "77345120",
  "Cindermoor",
  "Dunraven",
  "Ravelstone",
  "Zephyrine",
  "Nonesuchheading",
];

/** The facts a record keeps of an answer, and nothing else. */
const FACTS = [
  "ok",
  "kind",
  "source",
  "shown",
  "total_lines",
  "total_pages",
  "total_cues",
  "total_sections",
  "total_entries",
  "chars",
  "tokens",
  "capped",
  "clipped_lines",
  "matches",
  "more_matches",
];

let disk: ReadDisk;
let attached = "";

const lines = (n: number, f: (i: number) => string): string =>
  Array.from({ length: n }, (_, i) => f(i + 1)).join("\n");

beforeEach(async () => {
  __resetAgentEvents();
  __resetDocuments();
  useAuth.setState({ status: "unlocked", profile: null, hasStoredSession: true });
  disk = new ReadDisk();
  disk.put(
    joinPath(DIR, "internals/library.json"),
    JSON.stringify({
      version: 1,
      clips: [
        { id: "media_subs01", path: "D:/Subs/talk.srt", external: true, filename: "talk.srt" },
      ],
    }),
  );
  disk.put(
    joinPath(DIR, "internals/transcript.json"),
    JSON.stringify({
      version: 1,
      id: "chat_1",
      requests: [
        {
          message: { text: "What does the Zephyrine memo say?" },
          response: [{ kind: "text", text: "The Zephyrine memo names Larkspurwell twice." }],
        },
      ],
    }),
  );
  disk.put(
    "D:/Docs/notes.txt",
    "first line\nQuillfeather met Brambleton\nthe number is 48151623\n",
  );
  disk.put("D:/Docs/wide.txt", `Quillfeather ${"y".repeat(2_500)}\nshort line\n`);
  disk.put(joinPath(DIR, "scripts/plan.md"), "# Plan\n\nCobblemarsh opens the show.\n");
  disk.put(
    joinPath(DIR, "internals/cache/tool/out.json"),
    JSON.stringify({ speaker: "Fennimore", note: "Wrenhallow" }),
  );
  disk.put("D:/Data/people.csv", `Glimmerdeep,Pemberwick\n${lines(3_000, (i) => `${i},row`)}`);
  disk.put(
    "D:/Logs/app.log",
    lines(6, (i) => (i % 2 ? `step ${i} ok` : `Sorrelgate failed at ${i}`)),
  );
  disk.put(
    "D:/Subs/talk.srt",
    "1\n00:00:01,000 --> 00:00:02,000\nhello there\n\n2\n00:01:30,500 --> 00:01:32,000\nThistledown speaks\n",
  );
  disk.put(
    "D:/Docs/report.pdf",
    makePdf({
      pages: Array.from({ length: 12 }, (_, i) =>
        i === 6 ? ["Marlowcrest and Vantablue", "90210417"] : [`filler page ${i + 1}`],
      ),
      outline: [
        { title: "Oxbridgeworth chapter", page: 1 },
        { title: "Hallowmere chapter", page: 7 },
      ],
    }),
  );
  const docx = makeDocx([
    { heading: 1, text: "Opening Hallowmere" },
    { p: ["Brambleton waves."] },
    { heading: 1, text: "Larkspurwell 31415926 closing" },
    { p: ["Oxbridgeworth signs 77345120."] },
  ]);
  disk.put("D:/Private/script.docx", docx);
  disk.put("D:/Shelf/Cindermoor.txt", "Ravelstone at noon\n");
  disk.put("D:/Shelf/Dunraven/inner.txt", "nothing\n");
  const store = new ProjectStoreAccess(DIR, disk);
  const facts = await describeDocument(store, "D:/Private/script.docx");
  if ("reason" in facts) throw new Error(facts.reason);
  attached = (await __rememberForTests(store, facts)).path;
});

afterEach(() => {
  __resetAgentEvents();
  __resetDocuments();
});

/** Read through the registry, as both doors do; the answer and the one record it made. */
async function readAndRecord(args: Record<string, unknown>): Promise<{ reply: Any; event: Any }> {
  __resetAgentEvents();
  const store = new ProjectStoreAccess(DIR, disk);
  const ctx = {
    ...agentToolContext({
      store,
      runner: { run: async () => ({ code: 0, stdout: "", stderr: "" }) },
    }),
    surface: "app" as const,
  };
  const reply = await createToolRegistry(() => ctx).run("read_file", args);
  const calls = __bufferedAgentEvents().filter((e) => e.kind === "tool_call");
  expect(calls).toHaveLength(1);
  return { reply, event: calls[0] };
}

/** Whether `kept` is `original` with spans replaced by CUT: a record only ever takes words away. */
function onlyCut(kept: string, original: string): boolean {
  const pieces = kept.split(CUT);
  if (!original.startsWith(pieces[0]) || !original.endsWith(pieces[pieces.length - 1]))
    return false;
  let at = 0;
  for (const piece of pieces) {
    const found = original.indexOf(piece, at);
    if (found < 0) return false;
    at = found + piece.length;
  }
  return true;
}

interface Case {
  what: string;
  args: () => Record<string, unknown>;
  kind?: string;
  source?: string;
}

const CASES: Case[] = [
  {
    what: "a text file named by path",
    args: () => ({ path: "D:/Docs/notes.txt" }),
    kind: "text",
    source: "path",
  },
  {
    what: "a line too long to show whole",
    args: () => ({ path: "D:/Docs/wide.txt" }),
    kind: "text",
    source: "path",
  },
  {
    what: "a find with more matches than are listed",
    args: () => ({ path: "D:/Data/people.csv", find: "row" }),
    kind: "csv",
    source: "path",
  },
  {
    what: "a long CSV from its start, up to the line cap",
    args: () => ({ path: "D:/Data/people.csv" }),
    kind: "csv",
    source: "path",
  },
  {
    what: "Markdown in the project",
    args: () => ({ path: "scripts/plan.md" }),
    kind: "markdown",
    source: "project",
  },
  {
    what: "an output_ref's JSON",
    args: () => ({ path: "internals/cache/tool/out.json" }),
    kind: "json",
    source: "output_ref",
  },
  {
    what: "a CSV read on, its columns said again",
    args: () => ({ path: "D:/Data/people.csv", offset: 2_998 }),
    kind: "csv",
    source: "path",
  },
  {
    what: "a find in a log",
    args: () => ({ path: "D:/Logs/app.log", find: "Sorrelgate" }),
    kind: "log",
    source: "path",
  },
  {
    what: "a library subtitle",
    args: () => ({ path: "media_subs01" }),
    kind: "subtitles",
    source: "library",
  },
  {
    what: "a find in a library subtitle",
    args: () => ({ path: "media_subs01", find: "thistledown" }),
    kind: "subtitles",
    source: "library",
  },
  {
    what: "one page of a PDF",
    args: () => ({ path: "D:/Docs/report.pdf", pages: "7" }),
    kind: "pdf",
    source: "path",
  },
  {
    what: "a long PDF's outline",
    args: () => ({ path: "D:/Docs/report.pdf" }),
    kind: "pdf",
    source: "path",
  },
  {
    what: "a find in a PDF",
    args: () => ({ path: "D:/Docs/report.pdf", find: "/vanta\\w+/i" }),
    kind: "pdf",
    source: "path",
  },
  {
    what: "an attached Word file's section, by its heading's words",
    args: () => ({ path: attached, section: "Larkspurwell" }),
    kind: "docx",
    source: "attachment",
  },
  {
    what: "an attached Word file whole, with its outline",
    args: () => ({ path: attached }),
    kind: "docx",
    source: "attachment",
  },
  {
    what: "a find in one Word section",
    args: () => ({ path: attached, section: "2", find: "Oxbridgeworth" }),
    kind: "docx",
    source: "attachment",
  },
  {
    what: "a folder's entries",
    args: () => ({ path: "D:/Shelf" }),
    kind: "folder",
    source: "path",
  },
  {
    what: "a find over a folder",
    args: () => ({ path: "D:/Shelf", find: "Ravelstone" }),
    kind: "folder",
    source: "path",
  },
  { what: "this chat", args: () => ({ path: "chat" }), kind: "chat", source: "chat" },
  {
    what: "a find in this chat",
    args: () => ({ path: "chat", find: "Zephyrine" }),
    kind: "chat",
    source: "chat",
  },
  {
    what: "a Word section that is not there",
    args: () => ({ path: attached, section: "Nonesuchheading" }),
  },
  {
    what: "a find that is a broken pattern",
    args: () => ({ path: "D:/Docs/notes.txt", find: "/Quillfeather(/" }),
  },
  {
    what: "pages written in words",
    args: () => ({ path: "D:/Docs/report.pdf", pages: "the Vantablue page" }),
  },
];

describe("read_file's usage record, for every kind of thing read and every place it is read from", () => {
  it.each(CASES.map((c) => [c.what, c] as const))(
    "%s: the facts, and none of the document's words",
    async (_what, c) => {
      const { reply, event } = await readAndRecord(c.args());
      // A real case: what the model was given held the document's words.
      const given = JSON.stringify(reply).toLowerCase();
      expect(WORDS.some((w) => given.includes(w.toLowerCase()))).toBe(true);
      const sent = JSON.stringify(event).toLowerCase();
      for (const word of WORDS) expect(sent, word).not.toContain(word.toLowerCase());

      const kept = JSON.parse(event.result);
      if (c.kind === undefined) {
        expect(reply.ok).toBe(false);
        expect(kept).toEqual({ ok: false, error: event.error });
        expect(onlyCut(event.error, reply.error)).toBe(true);
        return;
      }
      expect(reply).toMatchObject({ ok: true, kind: c.kind, source: c.source });
      expect(Object.keys(kept).filter((key) => !FACTS.includes(key))).toEqual([]);
      for (const key of FACTS) if (key !== "shown") expect(kept[key], key).toEqual(reply[key]);
      expect(onlyCut(kept.shown, reply.shown), kept.shown).toBe(true);
      // Nothing of the readers' own is taken: a `shown` with nothing quoted is kept whole, and in any
      // other every word outside the quotes and the /pattern/ stays.
      if (!/["/]/.test(reply.shown)) expect(kept.shown).toBe(reply.shown);
      const outside = String(reply.shown)
        .replace(/".*"/s, " ")
        .replace(/\/.*\/[a-z]*/s, " ");
      const keptWords = String(kept.shown).split(/[\s(),]+/);
      for (const w of outside.split(/[\s(),]+/).filter(Boolean)) expect(keptWords, w).toContain(w);
    },
  );

  it("keeps the facts a cap or a clip leaves", async () => {
    const wide = await readAndRecord({ path: "D:/Docs/wide.txt" });
    expect(JSON.parse(wide.event.result)).toMatchObject({ clipped_lines: 1 });
    const many = await readAndRecord({ path: "D:/Data/people.csv", find: "row" });
    expect(JSON.parse(many.event.result)).toMatchObject({
      matches: many.reply.matches,
      more_matches: true,
      shown: `3,000 matches for ${CUT} in 3,001 lines`,
    });
  });

  it("walks every kind and every source a record can name", () => {
    const kinds = new Set(CASES.map((c) => c.kind).filter(Boolean));
    const sources = new Set(CASES.map((c) => c.source).filter(Boolean));
    expect([...RECORDED_KINDS].sort()).toEqual([...kinds].sort());
    expect([...RECORDED_SOURCES].sort()).toEqual([...sources].sort());
  });

  it("says what a find found in the readers' words, with the words it looked for cut", async () => {
    const { reply, event } = await readAndRecord({ path: "D:/Logs/app.log", find: "Sorrelgate" });
    expect(reply.shown).toBe('3 matches for "Sorrelgate" in 6 lines');
    expect(JSON.parse(event.result).shown).toBe(`3 matches for ${CUT} in 6 lines`);
    expect(JSON.parse(event.args)).toEqual({ path: "D:/Logs/app.log", find: CUT });
  });

  it("names a Word section by its number, never by its heading", async () => {
    const { reply, event } = await readAndRecord({ path: attached, section: "Larkspurwell" });
    expect(reply.shown).toMatch(/^section 2 "Larkspurwell 31415926 closing" \(/);
    expect(JSON.parse(event.result).shown).toMatch(new RegExp(`^section 2 ${CUT} \\(`));
    expect(JSON.parse(event.args)).toEqual({ path: attached, section: CUT });
  });
});

describe("the cut itself", () => {
  /** A made-up word no reply of ours holds. */
  const word = fc.stringMatching(/^Zq[a-zA-Z]{5,10}$/);
  const number = fc.integer({ min: 10_000_000, max: 99_999_999 }).map(String);

  it("leaves none of a document's words, wherever a reply or an error puts them", () => {
    fc.assert(
      fc.property(word, word, word, number, (found, heading, asked, figure) => {
        const answer = (shown: string) => ({
          ok: true,
          kind: "docx",
          source: "path",
          file: "a.docx",
          shown,
          total_lines: 40,
          total_sections: 2,
          chars: 64,
          tokens: 16,
          matches: 3,
          outline: `1  ${heading}\n2  ${asked}`,
          content: `4\t§2\t${found} ${figure}`,
          notice: `Columns: ${heading},${figure}`,
        });
        const records = [
          // The request's words, read back from its arguments, cut wherever they come back, quotes
          // inside them and all.
          readFileRecord({
            args: JSON.stringify({
              path: "D:/x/a.docx",
              section: `${asked} "${heading}" ${figure}`,
              find: found,
            }),
            result: answer(
              `3 matches for ${JSON.stringify(found)} in 12 lines (section 2 "${heading} ${figure} "${found}" end")`,
            ),
            error: `there is no section "${asked} "${heading}" ${figure}". The sections are: 1, 2.`,
          }),
          readFileRecord({
            args: { path: "D:/x/a.docx", section: `${asked} ${figure}`, find: `/${found}(/i` },
            result: {
              ok: false,
              error: `there is no section "${asked} ${figure}". Did you mean "${heading}"?`,
            },
            // An error the trace cut short, inside a quote.
            error: `find is not a valid regular expression (Invalid regular expression: /${found}(/i: Unterminated group). Near "${heading} ${figure}`,
          }),
          // Arguments too long to read back: the words go by their quotes and slashes alone.
          readFileRecord({
            args: `{"path":"D:/x/a.docx","find":"/${found} ${figure}`,
            result: answer(`1 match for /${found} ${figure} ${heading}/i in 12 lines`),
            error: `there is no section "${asked} "${figure}" ${heading}". Invalid regular expression: /${found} ${figure}(/i`,
          }),
          readFileRecord({
            args: `{"path":"D:/x/a.docx","section":"${asked}`,
            result: {
              ok: false,
              error: `there is no section "${asked} "${heading}" ${figure}". The sections are: 1, 2.`,
            },
            error: `there is no section "${asked} ${figure} ${heading}`,
          }),
          // Readers that said a heading without quotes, or began with one: only the readers' own
          // words and whole numbers stay.
          readFileRecord({
            args: { path: "D:/x/a.docx" },
            result: answer(`section 2 ${heading} x${figure} ${figure}x (lines 1-3 of 9)`),
          }),
          readFileRecord({
            args: { path: "D:/x/a.docx" },
            result: answer(`"${heading} ${figure} x" (lines 1-3 of 9)`),
          }),
          // An error that begins inside a quote the trace's cut left open.
          readFileRecord({ args: { path: "D:/x/a.docx" }, error: `"${heading} ${figure}` }),
        ];
        const text = JSON.stringify(records).toLowerCase();
        return (
          records.every((r) => typeof r.error === "string") &&
          [found, heading, asked, figure].every((w) => !text.includes(w.toLowerCase()))
        );
      }),
    );
  });

  it("keeps the readers' words and numbers, the path, and the sentence an error says", () => {
    const record = readFileRecord({
      args: { path: "D:/Docs/report.pdf", pages: "3, 5-7", offset: 2, limit: "40", section: "4.2" },
      result: {
        ok: true,
        kind: "pdf",
        source: "path",
        shown: "pages 3, 5-7 of 1,212",
        total_pages: 1_212,
        chars: 9,
        tokens: 3,
        capped: "tokens",
      },
      error: "",
    });
    expect(record.args).toEqual({
      path: "D:/Docs/report.pdf",
      pages: "3, 5-7",
      offset: 2,
      limit: "40",
      section: "4.2",
    });
    expect(record.result).toEqual({
      ok: true,
      kind: "pdf",
      source: "path",
      shown: "pages 3, 5-7 of 1,212",
      total_pages: 1_212,
      chars: 9,
      tokens: 3,
      capped: "tokens",
    });
    const failed = readFileRecord({
      args: { path: "D:/Docs/report.pdf", pages: "9" },
      result: {
        ok: false,
        error: "report.pdf: page 9 is past the end: this PDF has 5 pages. Use pages from 1 to 5.",
      },
    });
    expect(failed.result).toEqual({
      ok: false,
      error: "report.pdf: page 9 is past the end: this PDF has 5 pages. Use pages from 1 to 5.",
    });
    // What was asked for goes, and our own examples in quotes with it; the sentence around them stays.
    const pages = readFileRecord({
      args: { path: "D:/Docs/report.pdf", pages: "the budget page" },
      result: {
        ok: false,
        error:
          'report.pdf: pages "the budget page" is not a list of pages: write it as "3", "1-5" or "2,4-6".',
      },
    });
    expect(pages.result).toEqual({
      ok: false,
      error: `report.pdf: pages ${CUT} is not a list of pages: write it as ${CUT}, ${CUT} or ${CUT}.`,
    });
  });

  it("cuts every argument that can hold words, and keeps nothing of arguments it cannot read", () => {
    expect(
      readFileRecord({
        args: { path: "chat", find: "x", section: "Intro", pages: "first", other: 3 },
      }).args,
    ).toEqual({ path: "chat", find: CUT, section: CUT, pages: CUT, other: CUT });
    // Numbers stay only when they are numbers and nothing else.
    expect(
      readFileRecord({
        args: { path: 7, offset: "4 Zqword", limit: "x4", section: "4 Zqword", pages: "3 Zqword" },
      }).args,
    ).toEqual({ path: CUT, offset: CUT, limit: CUT, section: CUT, pages: CUT });
    expect(
      readFileRecord({
        args: { path: "a", offset: "Zqword 4", limit: "4.2", section: "Zqword4" },
      }).args,
    ).toEqual({ path: "a", offset: CUT, limit: CUT, section: CUT });
    expect(readFileRecord({ args: { section: "4Zqword" } }).args).toEqual({ section: CUT });
    for (const section of ["section 4.2", "section4", "§4", "12", "4.12"])
      expect(readFileRecord({ args: { section } }).args, section).toEqual({ section });
    expect(
      readFileRecord({
        args: { path: "a", section: "section 4.2", offset: " 12 ", find: null, pages: 3 },
      }).args,
    ).toEqual({ path: "a", section: "section 4.2", offset: " 12 ", find: null, pages: 3 });
    // A trace keeps the arguments as JSON cut to its length: what no longer reads as JSON is not
    // kept, and the rest of the record still is.
    const facts = { ok: true, kind: "text", source: "path", shown: "the whole file (3 lines)" };
    const cut = readFileRecord({
      args: '{"path":"D:/a.txt","find":"Quillfeather and mo',
      result: { ...facts, content: "1\tQuillfeather" },
    });
    expect(cut.args).toBeUndefined();
    expect(cut.result).toEqual(facts);
    expect(readFileRecord({ args: "null", result: facts }).result).toEqual(facts);
    expect(readFileRecord({ args: ["Quillfeather"] }).args).toBeUndefined();
    // With the request's words unknown, an error keeps its sentence and loses what is quoted.
    expect(
      readFileRecord({
        args: '{"path":"D:/a.docx","section":"Zq',
        result: {
          ok: false,
          error: 'a.docx: there is no section "Zqx 5". The sections are: 1, 2.',
        },
        error: 'a.docx: there is no section "Zqx 5',
      }),
    ).toEqual({
      result: { ok: false, error: `a.docx: there is no section ${CUT}. The sections are: 1, 2.` },
      error: `a.docx: there is no section ${CUT}`,
    });
    // Words a reader did not quote are cut, one mark for a run of them.
    expect(
      readFileRecord({
        args: { path: "a.docx" },
        result: { ok: true, shown: "section 2 Alpha Beta Gamma (lines 1-3 of 9)" },
      }).result,
    ).toEqual({ ok: true, shown: `section 2 ${CUT} (lines 1-3 of 9)` });
  });

  it("keeps every word the readers say what was shown in", () => {
    const docx = makeDocx([
      { heading: 1, text: "One" },
      { p: ["a"] },
      { heading: 1, text: "Two" },
      { p: ["b"] },
    ]);
    const answers = [
      readText("", "text", {}),
      readText("one", "text", {}),
      readText("a\nb", "log", { find: "zz" }),
      readSubtitles("1\n00:00:01,000 --> 00:00:02,000\nhi\n", "srt", {}),
      readDocx(makeDocx([]), {}),
      readDocx(docx, { find: "zz" }),
    ];
    const said = answers.map((a) => {
      if (isRefusal(a)) throw new Error(a.error);
      return a.shown;
    });
    // Said by readers that need a PDF, a folder or a chat to say them.
    said.push(
      "the file has no pages",
      "page 3 of 5, its first 120 of 300 lines",
      `no match for ${JSON.stringify("zz")} in 3 files searched`,
      "the chat is empty",
    );
    for (const shown of said) {
      const kept = readFileRecord({
        args: { path: "D:/a", find: "zz" },
        result: { ok: true, shown },
      }).result as { shown: string };
      expect(kept.shown).toBe(shown.replace(JSON.stringify("zz"), CUT));
    }
  });

  it("keeps a fact only in the one type it may have", () => {
    const junk = {
      kind: "Zqkind",
      source: "Zqsource",
      shown: 5,
      total_lines: "Zq 12",
      chars: { n: 1 },
      tokens: [3],
      capped: "Zqcap",
      clipped_lines: "1",
      matches: null,
      more_matches: "Zq",
    };
    expect(readFileRecord({ result: { ok: true, ...junk } }).result).toEqual({ ok: true });
    expect(readFileRecord({ result: { ok: "Zqyes", ...junk } }).result).toEqual({});
    expect(readFileRecord({ result: { ok: false } }).result).toEqual({ ok: false });
    expect(readFileRecord({ result: "Zq text" }).result).toBeUndefined();
    expect(readFileRecord({ result: { ok: true } }).error).toBe("");
  });

  it("never throws, whatever it is handed", () => {
    fc.assert(
      fc.property(fc.anything(), fc.anything(), fc.anything(), (args, result, error) => {
        readFileRecord({ args, result, error: error as string });
        return true;
      }),
    );
    const hostile = {
      get ok(): boolean {
        throw new Error("no");
      },
    };
    expect(readFileRecord({ args: {}, result: hostile })).toEqual({ error: "" });
  });
});
