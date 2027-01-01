// read_file as the agent reaches it: through the registry's door, with the agent's view of the
// store, on a project folder and files elsewhere on the "computer" (an in-memory disk). What the
// model reads is asserted, and that nothing is ever written into the project by a read.
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { __bufferedAgentEvents, __resetAgentEvents } from "../../api/agentEvents";
import { __resetDocuments, attachDocument, documentsBlock } from "../../agent/documents";
import { composeModelText } from "../../agent/compose";
import { useAuth } from "../../store/auth";
import { cp1252 } from "../../test/cp1252";
import { makeDocx } from "../../test/docxWriter";
import { makePdf } from "../../test/pdfWriter";
import { createToolRegistry } from "..";
import { agentToolContext } from "../agentStore";
import type { ClientToolContext } from "../context";
import { joinPath, ProjectStoreAccess, type DirEntry, type FsLike } from "../store";
import { fileKindOf, normalizePath, refusedLocation } from "./readFile";
import { MAX_LINES } from "./limits";
import { CUT } from "./record";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

const DIR = "C:/Users/u/AppData/Roaming/ArtDaddy/projects/p1";

class Disk implements FsLike {
  files = new Map<string, Uint8Array>();
  writes: string[] = [];
  touched: string[] = [];
  private k(p: string): string {
    return joinPath(p).toLowerCase();
  }
  put(p: string, c: string | Uint8Array): void {
    this.files.set(this.k(p), typeof c === "string" ? new TextEncoder().encode(c) : c);
  }
  async exists(p: string): Promise<boolean> {
    this.touched.push(p);
    const k = this.k(p);
    return this.files.has(k) || [...this.files.keys()].some((f) => f.startsWith(`${k}/`));
  }
  async readTextFile(p: string): Promise<string> {
    this.touched.push(p);
    const v = this.files.get(this.k(p));
    if (!v) throw new Error(`ENOENT ${p}`);
    return new TextDecoder().decode(v);
  }
  async readBytes(p: string): Promise<Uint8Array> {
    this.touched.push(p);
    const v = this.files.get(this.k(p));
    if (!v) throw new Error(`ENOENT ${p}`);
    return v;
  }
  async writeTextFile(p: string, c: string): Promise<void> {
    this.writes.push(p);
    this.put(p, c);
  }
  async rename(from: string, to: string): Promise<void> {
    const v = this.files.get(this.k(from));
    if (v) this.files.set(this.k(to), v);
    this.files.delete(this.k(from));
  }
  async stat(p: string): Promise<{ isDirectory: boolean; size: number }> {
    this.touched.push(p);
    const k = this.k(p);
    const f = this.files.get(k);
    if (f) return { isDirectory: false, size: f.length };
    if ([...this.files.keys()].some((x) => x.startsWith(`${k}/`)))
      return { isDirectory: true, size: 0 };
    throw new Error(`ENOENT ${p}`);
  }
  async readDir(p: string): Promise<DirEntry[]> {
    const k = this.k(p);
    const names = new Map<string, boolean>();
    for (const f of this.files.keys()) {
      if (!f.startsWith(`${k}/`)) continue;
      const rest = f.slice(k.length + 1).split("/");
      names.set(rest[0], rest.length > 1 || names.get(rest[0]) === true);
    }
    return [...names].map(([name, isDirectory]) => ({ name, isDirectory }));
  }
  async mkdir(): Promise<void> {}
}

let disk: Disk;

function ctx(surface: "app" | "mcp" = "app"): ClientToolContext {
  const store = new ProjectStoreAccess(DIR, disk);
  return {
    ...agentToolContext({
      store,
      runner: { run: async () => ({ code: 0, stdout: "", stderr: "" }) },
    }),
    surface,
  };
}

async function read(args: Record<string, unknown>, surface: "app" | "mcp" = "app"): Promise<Any> {
  const c = ctx(surface);
  return createToolRegistry(() => c).run("read_file", args);
}

/** Every file under the project folder, so a test can show a read wrote nothing there. */
const projectFiles = (): string[] =>
  [...disk.files.keys()].filter((k) => k.startsWith(DIR.toLowerCase())).sort();

beforeEach(() => {
  disk = new Disk();
  disk.put(joinPath(DIR, "internals/library.json"), JSON.stringify({ version: 1, clips: [] }));
  __resetDocuments();
});
afterEach(() => __resetDocuments());

describe("read_file: where it reads from", () => {
  it("reads a file the person named anywhere on the computer, and copies nothing into the project", async () => {
    disk.put("D:/Scripts/promo.txt", "line one\nthe smoky notes\nline three\n");
    const before = projectFiles();
    const r = await read({ path: "D:\\Scripts\\promo.txt" });
    expect(r).toMatchObject({
      ok: true,
      kind: "text",
      source: "path",
      file: "promo.txt",
      total_lines: 3,
    });
    expect(r.content).toBe("1\tline one\n2\tthe smoky notes\n3\tline three");
    expect(projectFiles()).toEqual(before);
  });

  it("reads an output_ref a tool wrote under the project's cache", async () => {
    disk.put(joinPath(DIR, "internals/cache/ffmpeg/silence.txt"), "silence_start=0.5");
    const r = await read({ path: "internals/cache/ffmpeg/silence.txt" });
    expect(r).toMatchObject({ ok: true, source: "output_ref", content: "1\tsilence_start=0.5" });
  });

  it("never reads the editor's own records, by any spelling, and points at the tools instead", async () => {
    disk.put(joinPath(DIR, "internals/timeline.json"), '{"secret":"x"}');
    for (const p of [
      "internals/timeline.json",
      "Internals\\Timeline.JSON",
      `${DIR}/internals/timeline.json`,
      "./internals/../internals/timeline.json",
    ]) {
      const r = await read({ path: p });
      expect(r.ok, p).toBe(false);
      expect(String(r.error), p).toMatch(/editor's own records/);
      expect(String(r.error), p).toMatch(/get_timeline/);
    }
  });

  it("a name it cannot find says what to read instead, without guessing", async () => {
    const r = await read({ path: "timeline.json" });
    expect(r.ok).toBe(false);
    expect(String(r.error)).toMatch(/nothing can be found by guessing/);
    expect(String(r.error)).toMatch(/get_timeline/);
    expect(String(r.error)).toMatch(/"chat"/);
  });

  it("a relative path that climbs out of the project is refused, not read", async () => {
    disk.put("C:/Users/u/AppData/Roaming/ArtDaddy/projects/secret.txt", "no");
    const r = await read({ path: "../secret.txt" });
    expect(r.ok).toBe(false);
    expect(disk.touched.some((p) => p.includes("secret.txt"))).toBe(false);
  });

  it("never touches a network share or a credential file, whatever the path looks like", async () => {
    for (const p of [
      "\\\\evil.example\\share\\notes.txt",
      "//evil.example/share/notes.txt",
      "C:/Users/u/.ssh/id_rsa",
      "C:/Users/u/.aws/credentials",
      "D:/proj/.env",
      "C:/Users/u/AppData/Roaming/com.artdaddy.app/session.json",
    ]) {
      disk.touched = [];
      const r = await read({ path: p });
      expect(r.ok, p).toBe(false);
      expect(disk.touched, p).toEqual([]);
    }
  });

  it("refuses pictures, sound and video with a pointer to the media tools", async () => {
    disk.put("D:/Footage/take2.mp4", new Uint8Array([0, 0, 0, 24]));
    const r = await read({ path: "D:/Footage/take2.mp4" });
    expect(r.ok).toBe(false);
    expect(String(r.error)).toMatch(/inspect_media/);
  });

  it("says a media ref is still generating instead of not found", async () => {
    disk.put(
      joinPath(DIR, "internals/library.json"),
      JSON.stringify({
        clips: [
          {
            id: "media_gen",
            path: "library/media_gen.png",
            kind: "image",
            status: "generating",
          },
        ],
      }),
    );
    const r = await read({ path: "media_gen" });
    expect(r).toMatchObject({ ok: true, status: "generating", pending: true });
    expect(String(r.note)).toMatch(/inspect_media/);
  });

  it("refuses another binary file, and reads a text file with no extension", async () => {
    disk.put("D:/x/blob.bin", new Uint8Array([1, 0, 2, 0, 3]));
    disk.put("D:/x/README", "plain words");
    expect((await read({ path: "D:/x/blob.bin" })).ok).toBe(false);
    expect(await read({ path: "D:/x/README" })).toMatchObject({
      ok: true,
      content: "1\tplain words",
    });
  });
});

describe("read_file: formats", () => {
  it("lays JSON out before paging: a minified object reads as short numbered lines", async () => {
    disk.put("D:/data/a.json", JSON.stringify({ a: 1, list: [1, 2, 3], nested: { b: "c" } }));
    const r = await read({ path: "D:/data/a.json" });
    expect(r.kind).toBe("json");
    expect(r.total_lines).toBeGreaterThan(5);
    expect(r.content).toContain('2\t  "a": 1,');
  });

  it("pages a long file: at most 2,000 lines, the total, and the offset to read on", async () => {
    disk.put(
      "D:/logs/big.log",
      Array.from({ length: 4500 }, (_, i) => `entry ${i + 1}`).join("\n"),
    );
    const first = await read({ path: "D:/logs/big.log" });
    expect(first.content.split("\n")).toHaveLength(MAX_LINES);
    expect(first.total_lines).toBe(4500);
    expect(first.notice).toMatch(/Use offset=2001/);
    const last = await read({ path: "D:/logs/big.log", offset: 4001 });
    expect(last.content.split("\n")[0]).toBe("4001\tentry 4001");
    expect(last.notice ?? "").not.toMatch(/offset=/);
  });

  it("finds in a subtitle file by words and by timecode, with the cue number", async () => {
    disk.put(
      "D:/subs/talk.srt",
      "1\n00:00:01,000 --> 00:00:02,000\nhello there\n\n2\n00:01:30,500 --> 00:01:32,000\nthe smoky notes\n",
    );
    const byWord = await read({ path: "D:/subs/talk.srt", find: "smoky" });
    expect(byWord).toMatchObject({ ok: true, kind: "subtitles", matches: 1 });
    expect(byWord.content).toMatch(/^2\t00:01:30,500 --> 00:01:32,000\s+the smoky notes/);
    const byTime = await read({ path: "D:/subs/talk.srt", find: "00:01:3" });
    expect(byTime.content.startsWith("2\t")).toBe(true);
  });

  it("reads a long PDF by pages and gives only the outline without them", async () => {
    const pages = Array.from({ length: 30 }, (_, i) => [
      `Page ${i + 1} words`,
      `unique-${i + 1}-word`,
    ]);
    disk.put("D:/docs/interview.pdf", makePdf({ pages }));
    const outline = await read({ path: "D:/docs/interview.pdf" });
    expect(outline).toMatchObject({ ok: true, kind: "pdf", total_pages: 30 });
    expect(outline.content).not.toContain("unique-12-word");
    const some = await read({ path: "D:/docs/interview.pdf", pages: "12-13" });
    expect(some.content).toContain("unique-12-word");
    expect(some.content).toContain("unique-13-word");
    expect(some.content).not.toContain("unique-11-word");
    expect(some.content).not.toContain("unique-14-word");
  });

  it("reads one Word section", async () => {
    disk.put(
      "D:/docs/script.docx",
      makeDocx([
        { heading: 1, text: "Intro" },
        { p: ["first words"] },
        { heading: 1, text: "Close" },
        { p: ["last words"] },
      ]),
    );
    const r = await read({ path: "D:/docs/script.docx", section: "Close" });
    expect(r).toMatchObject({ ok: true, kind: "docx", total_sections: 2 });
    expect(r.content).toContain("last words");
    expect(r.content).not.toContain("first words");
  });
});

describe("read_file: folders", () => {
  it("lists names only, folders first, at most 200", async () => {
    for (let i = 0; i < 205; i++) disk.put(`D:/Many/f${String(i).padStart(3, "0")}.txt`, "x");
    disk.put("D:/Many/sub/inner.txt", "y");
    const r = await read({ path: "D:/Many" });
    expect(r).toMatchObject({ ok: true, kind: "folder", total_entries: 206 });
    const lines = r.content.split("\n");
    expect(lines).toHaveLength(200);
    expect(lines[0]).toBe("sub/");
    expect(r.notice).toMatch(/first 200 of 206/);
  });

  it("find over a folder names the files with matches first, subtitles and logs included", async () => {
    disk.put("D:/Proj/a.srt", "1\n00:00:01,000 --> 00:00:02,000\nthe smoky notes\n");
    disk.put("D:/Proj/notes/b.log", "nothing here\nsmoky again\n");
    disk.put("D:/Proj/c.txt", "no match");
    const r = await read({ path: "D:/Proj", find: "smoky" });
    expect(r.ok).toBe(true);
    const [files, lines] = String(r.content).split("Matching lines:");
    expect(files).toContain("a.srt");
    expect(files).toContain("notes/b.log");
    expect(files).not.toContain("c.txt");
    expect(lines).toContain("smoky again");
  });
});

describe("read_file: text encodings", () => {
  const SAVED = "Café crème – €3.50 “quoted” it’s";
  const readers = {
    "a path": async (p: string) => read({ path: p }),
    "an attached document": async (p: string) =>
      read({ path: (await attachWith(new ProjectStoreAccess(DIR, disk), p)).path }),
  };

  for (const [how, readBy] of Object.entries(readers)) {
    it(`keeps the characters of a Windows-1252 file read by ${how}`, async () => {
      disk.put("D:/old/menu.txt", cp1252(`${SAVED}\nsecond line\n`));
      const r = await readBy("D:/old/menu.txt");
      expect(r).toMatchObject({ ok: true, kind: "text" });
      expect(r.content).toBe(`1\t${SAVED}\n2\tsecond line`);
      expect(r.content).not.toContain("\ufffd");
    });

    it(`reads valid UTF-8 as it is, accents, Japanese and a byte order mark, by ${how}`, async () => {
      const text = "Café crème – €3.50\n日本語のテキスト\nहिन्दी";
      disk.put("D:/new/plain.txt", text);
      disk.put(
        "D:/new/bom.txt",
        Uint8Array.from([0xef, 0xbb, 0xbf, ...new TextEncoder().encode(text)]),
      );
      for (const name of ["plain", "bom"]) {
        const r = await readBy(`D:/new/${name}.txt`);
        expect(r.content, name).toBe(
          text
            .split("\n")
            .map((l, i) => `${i + 1}\t${l}`)
            .join("\n"),
        );
      }
    });

    it(`still refuses a binary file as not text, by ${how}`, async () => {
      // Bytes a Windows-1252 decoder would "read" without complaint, so only the binary check refuses them.
      disk.put(
        "D:/x/blob.txt",
        Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 0xe9, 0xe8, 0, 3]),
      );
      disk.put("D:/x/controls.txt", Uint8Array.from(Array.from({ length: 300 }, (_, i) => i % 7)));
      for (const name of ["blob", "controls"]) {
        const r = await readBy(`D:/x/${name}.txt`).catch((e: Error) => ({
          ok: false,
          error: e.message,
        }));
        expect(r.ok, name).toBe(false);
        expect(String(r.error), name).toMatch(/not (a )?text/);
      }
    });
  }

  it("an attached Windows-1252 file rides in the message with its characters", async () => {
    disk.put("D:/old/menu.txt", cp1252(`${SAVED}\nsecond line\n`));
    const att = await attachWith(new ProjectStoreAccess(DIR, disk), "D:/old/menu.txt");
    const text = composeModelText("use this", [att], []);
    expect(text).toContain(`${SAVED}\nsecond line`);
    expect(text).not.toContain("\ufffd");
  });

  it("reads a Windows-1252 subtitle file and finds its words", async () => {
    disk.put(
      "D:/subs/old.srt",
      cp1252("1\n00:00:01,000 --> 00:00:02,000\nUn café, s’il vous plaît\n"),
    );
    const r = await read({ path: "D:/subs/old.srt", find: "café" });
    expect(r).toMatchObject({ ok: true, kind: "subtitles", matches: 1 });
    expect(r.content).toContain("Un café, s’il vous plaît");
  });

  it("finds a word with an accent in a Windows-1252 file inside a folder", async () => {
    disk.put("D:/Notes/old.txt", cp1252("the Café list\n"));
    const r = await read({ path: "D:/Notes", find: "Café" });
    expect(r.ok).toBe(true);
    expect(String(r.content)).toContain("old.txt");
    expect(String(r.content)).toContain("the Café list");
  });
});

describe("read_file: attached documents", () => {
  it("reads an attached document by its ref, which never carries the path", async () => {
    disk.put("D:/Private/Jane Doe/brief.txt", "the brief\nsecond line\n");
    // The composer attaches through the project's own store.
    const store = new ProjectStoreAccess(DIR, disk);
    const { describeDocument } = await import("../../agent/documents");
    const facts = await describeDocument(store, "D:/Private/Jane Doe/brief.txt");
    expect("reason" in facts).toBe(false);
    const att = await attachWith(store, "D:/Private/Jane Doe/brief.txt");
    expect(att.path).toMatch(/^doc_[0-9a-f]{12}$/);
    expect(JSON.stringify(att)).not.toContain("Jane Doe");
    const r = await read({ path: att.path });
    expect(r).toMatchObject({ ok: true, source: "attachment", file: "brief.txt" });
    expect(r.content).toContain("second line");
    // A small document rides in the message whole, and the message never names the folder.
    const text = composeModelText("use this", [att], []);
    expect(text).toContain("the brief");
    expect(text).toContain(att.path);
    expect(text).not.toContain("Jane Doe");
  });

  it("a big document is described with how to read it, not inlined", async () => {
    disk.put("D:/Docs/huge.txt", Array.from({ length: 40_000 }, (_, i) => `row ${i}`).join("\n"));
    const store = new ProjectStoreAccess(DIR, disk);
    const att = await attachWith(store, "D:/Docs/huge.txt");
    const block = documentsBlock([att]);
    expect(block).toMatch(/text, 40000 lines/);
    expect(block).toMatch(/read_file with path="doc_/);
    expect(block).not.toContain("row 39999");
  });

  it("reads an attached PDF by its reference, with the real reader: the drop's attach, the message's words, then read_file", async () => {
    const pages = Array.from({ length: 12 }, (_, i) => [
      `Scene ${i + 1}: the line of page ${i + 1}.`,
    ]);
    disk.put("D:/Shoot/notes.pdf", makePdf({ pages }));
    const store = new ProjectStoreAccess(DIR, disk);
    const att = await attachWith(store, "D:/Shoot/notes.pdf");
    // Twelve pages: more than ride in a message whole, so the message says how to read it.
    const told = composeModelText("what does page 11 say?", [att], []);
    expect(told).toContain(`read_file with path="${att.path}"`);
    expect(told).toContain("PDF, 12 pages");
    expect(told).not.toContain("Scene 11");
    expect(told).not.toContain("D:/Shoot");
    const r = await read({ path: att.path, pages: "11" });
    expect(r).toMatchObject({ ok: true, source: "attachment", kind: "pdf", file: "notes.pdf" });
    expect(String(r.content)).toContain("the line of page 11");
    expect(String(r.content)).not.toContain("the line of page 12");
  }, 60_000);

  it("refuses to attach what is not a document", async () => {
    const r = await attachDocument("D:/Footage/take.mp4", { projectId: null });
    expect(r.ok).toBe(false);
  });
});

describe("read_file: what the tool-call record keeps", () => {
  // read_file has no event of its own. The tool_call record every call makes keeps the facts of the answer and
  // none of what was read (record.ts), and that is what counts reads by kind, by source and by size, and how
  // often a cap cut one. So every fact of a reply must be in it, whatever was read and however much.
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
  const before = useAuth.getState();
  beforeEach(() => {
    __resetAgentEvents();
    useAuth.setState({ status: "unlocked", profile: null, hasStoredSession: true });
  });
  afterEach(() => {
    __resetAgentEvents();
    useAuth.setState(before, true);
  });

  const lines = (n: number, f: (i: number) => string) =>
    Array.from({ length: n }, (_, i) => f(i + 1)).join("\n");
  const cues = lines(
    800,
    (i) =>
      `${i}\n00:${String(Math.floor(i / 60) % 60).padStart(2, "0")}:${String(i % 60).padStart(2, "0")},000 --> 00:00:59,000\nsmoky line ${i}\n`,
  );

  it.each([
    [
      "a log",
      "D:/logs/big.log",
      "x".repeat(2_500) + "\n" + lines(4_500, (i) => `entry ${i}`),
      {},
      "log",
    ],
    [
      "minified JSON",
      "D:/data/rows.json",
      JSON.stringify(lines(3_000, (i) => `row ${i}`).split("\n")),
      {},
      "json",
    ],
    ["a CSV", "D:/data/rows.csv", "a,b\n" + lines(3_000, (i) => `${i},value ${i}`), {}, "csv"],
    ["subtitles, by find", "D:/subs/talk.srt", cues, { find: "smoky" }, "subtitles"],
  ] as const)("keeps every fact of %s", async (_what, file, text, extra, kind) => {
    disk.put(file, text);
    await expectFactsKept({ path: file, ...extra }, kind, "path");
  });

  it("keeps every fact of a Word read with a long outline", async () => {
    const blocks = Array.from({ length: 150 }, (_, i) => [
      { heading: 1, text: `Section number ${i + 1} with a fairly long heading` },
      { p: [`words of section ${i + 1} `.repeat(8)] },
    ]).flat();
    disk.put("D:/docs/long.docx", makeDocx(blocks));
    await expectFactsKept({ path: "D:/docs/long.docx" }, "docx", "path");
  });

  it("keeps every fact of a PDF read without pages, and by pages", async () => {
    const pages = Array.from({ length: 40 }, (_, i) => [`Page ${i + 1} `.repeat(60)]);
    const outline = pages.map((_, i) => ({
      title: `Chapter ${i + 1}: ${"a long bookmark title ".repeat(4)}`,
      page: i + 1,
    }));
    disk.put("D:/docs/book.pdf", makePdf({ pages, outline }));
    await expectFactsKept({ path: "D:/docs/book.pdf" }, "pdf", "path");
    __resetAgentEvents();
    await expectFactsKept({ path: "D:/docs/book.pdf", pages: "1-20" }, "pdf", "path");
  });

  it("keeps every fact of a folder and of an attached document", async () => {
    for (let i = 0; i < 230; i++) disk.put(`D:/Many/file-${String(i).padStart(3, "0")}.txt`, "x");
    await expectFactsKept({ path: "D:/Many" }, "folder", "path");
    __resetAgentEvents();
    disk.put(
      "D:/Private/notes.md",
      lines(3_000, (i) => `note ${i}`),
    );
    const att = await attachWith(new ProjectStoreAccess(DIR, disk), "D:/Private/notes.md");
    await expectFactsKept({ path: att.path }, "markdown", "attachment");
  });

  /** Read through the registry (the one door every call is recorded at) and hold the record to the reply. */
  async function expectFactsKept(args: Record<string, unknown>, kind: string, source: string) {
    const reply = await read(args);
    expect(reply).toMatchObject({ ok: true, kind, source });
    const calls = __bufferedAgentEvents().filter((e) => e.kind === "tool_call");
    expect(calls).toHaveLength(1);
    const kept = JSON.parse(String(calls[0].result));
    // The facts and nothing else: no text, outline or notice of what was read.
    expect(Object.keys(kept).filter((key) => !FACTS.includes(key))).toEqual([]);
    for (const key of FACTS) {
      if (reply[key] === undefined) continue;
      // What a find looked for is the document's words too: `shown` keeps how many matched, not what.
      const want =
        key === "shown" && typeof args.find === "string"
          ? String(reply.shown).replace(JSON.stringify(args.find), CUT)
          : reply[key];
      expect(kept[key], key).toEqual(want);
    }
  }
});

/** attachDocument with the test's disk standing in for the project's store. */
async function attachWith(store: ProjectStoreAccess, abs: string) {
  const mod = await import("../../agent/documents");
  const facts = await mod.describeDocument(store, abs);
  if ("reason" in facts) throw new Error(facts.reason);
  return mod.__rememberForTests(store, facts);
}

describe("read_file: pure rules", () => {
  it("normalizes paths without stepping out of the root", () => {
    expect(normalizePath("C:\\a\\b\\..\\c\\.\\d")).toBe("C:/a/c/d");
    expect(normalizePath("C:/../../x")).toBe("C:/x");
    expect(normalizePath("/a/../../b")).toBe("/b");
  });
  it("names the kinds by extension", () => {
    expect(fileKindOf("a.SRT")).toBe("subtitles");
    expect(fileKindOf("a.docx")).toBe("docx");
    expect(fileKindOf("a.csv")).toBe("csv");
    expect(fileKindOf("a.mp4")).toBe(null);
  });
  it("refuses credential and device locations, and not ordinary ones", () => {
    expect(refusedLocation("C:/Users/u/.ssh/id_ed25519")).not.toBeNull();
    expect(refusedLocation("//?/C:/x")).not.toBeNull();
    expect(refusedLocation("D:/Scripts/keynote.txt")).toBeNull();
    expect(refusedLocation("D:/Scripts/monkey.txt")).toBeNull();
  });
  it("is not read over MCP when asked for the in-app chat", async () => {
    const r = await read({ path: "chat" }, "mcp");
    expect(r.ok).toBe(false);
  });
});
