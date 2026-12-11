// read_file on documents (art-daddy/backlog#229, decision 7 and the read-file design of 11 Dec): a typed path, read
// where it is, without asking, in pieces, by a reader that knows the format. Each test lets the scripted model call
// read_file once, lets the app run it for real on a real file on the QA shell's disk, and judges the RESULT the app
// sent back to the model in the next round (the tool result is the outcome here: it is what the model reads), plus
// what the person saw (no question asked) and what the app saved. The facts come from fixtures/documents/
// manifest.json, proved true by an independent reader (fixtures/make/verify_documents.py).
import path from "node:path";

import { record } from "../../lib/timing";
import { say } from "../agent-and-models/lib/reply";
import type { AgentRig } from "../agent-and-models/lib/qa";
import {
  bigLog,
  hugeText,
  manifest,
  manyFiles,
  pdfOver20MB,
  textLines,
  unicodePath,
} from "./fixtures/generate.mjs";
import { readsFile, readsTwice, type ReadArgs } from "./fixtures/replies/readFile";
import { expect, test } from "./lib/rig";

const PROJECT = "sweep_qa_ctxw_read";
/** Each read in a test ends on its own words, so the wait for one never matches an earlier one. */
let reads = 0;
const MEDIA = path.resolve("e2e/ui/agent-and-models/fixtures/media");
const facts = manifest();
const file = (name: string) => {
  const f = facts.files.find((x) => x.name === name);
  if (!f) throw new Error(`no fixture ${name} in the manifest`);
  return f;
};

interface ReadOutcome {
  /** The tool result the app sent back to the model. */
  result: Record<string, unknown>;
  /** The same, as text, for "does it carry X" checks. */
  text: string;
  /** From the round that asked to the round that carried the result back (the app's whole work). */
  ms: number;
}

/** The person asks, the scripted model calls read_file once, the app runs it; the result it sent back. */
async function read(qa: AgentRig, target: string, args: ReadArgs = {}): Promise<ReadOutcome> {
  const before = qa.server.modelRounds().length;
  const done = `Read ${++reads}.`;
  qa.server.script(readsFile(target, args), say(done));
  await qa.send(`read ${target}`);
  await expect(qa.reply(done)).toBeVisible({ timeout: 60_000 });
  await qa.idle();
  const rounds = qa.server.modelRounds();
  expect(rounds.length).toBe(before + 2);
  const [asked, carried] = [rounds[before], rounds[before + 1]];
  const results = (
    (
      carried.body as {
        round_input?: { tool_results?: Array<{ name: string; result: Record<string, unknown> }> };
      }
    ).round_input?.tool_results ?? []
  ).filter((r) => r.name === "read_file");
  expect(results).toHaveLength(1);
  // No question was asked: a path outside the project is read without asking, in the default mode too.
  await expect(qa.pane.getByRole("button", { name: /^Allow/ })).toHaveCount(0);
  return {
    result: results[0].result,
    text: JSON.stringify(results[0].result),
    ms: carried.at - asked.endedAt!,
  };
}

test.describe("read_file", () => {
  test.beforeEach(async ({ qa }) => {
    await qa.openProject(PROJECT);
  });

  test("F1: a typed path outside the project is read where it is, without asking", async ({
    qa,
    cw,
  }) => {
    const target = await cw.putDocument("brief-3p.pdf");
    const r = await read(qa, target);
    for (const n of ["NEEDLE-BRIEF-P1", "NEEDLE-BRIEF-P2", "NEEDLE-BRIEF-P3"])
      expect(r.text).toContain(n);
    record(cw.wait("read_file a 3-page PDF, call to the result sent"), r.ms);
    // Read in place: nothing was copied into the project or its library.
    expect(JSON.stringify(await qa.savedLibrary())).not.toContain("brief-3p");
  });

  test("F2: a long text file is read 2,000 lines at a time, saying the total and how to go on", async ({
    qa,
    cw,
  }) => {
    const gen = textLines(await cw.realFolder(), "notes.txt", 5000);
    const target = cw.pagePath(gen.path);
    const first = await read(qa, target);
    expect(first.text).toContain("NEEDLE-TXT-FIRST");
    expect(first.text).not.toContain("NEEDLE-TXT-L2001");
    expect(first.text).toMatch(/5,000/);
    expect(first.text).toMatch(/offset/i);
    const next = await read(qa, target, { offset: 2001 });
    expect(next.text).toContain("NEEDLE-TXT-L2001");
  });

  test("F3: a Word file past the token cap is cut by tokens, saying how to read the rest", async ({
    qa,
    cw,
  }) => {
    const r = await read(qa, await cw.putDocument("no-headings.docx"));
    expect(r.text).toMatch(/token/i);
    expect(r.text).toMatch(/offset/i);
    expect(r.text.length).toBeLessThan(130_000); // about 25,000 tokens at most
  });

  test("F4: a 10,000-character line is clipped at 2,000 and said; a find still finds its end", async ({
    qa,
    cw,
  }) => {
    const target = await cw.putDocument("long-line.txt");
    const r = await read(qa, target);
    expect(r.text).toMatch(/10,000|10000/);
    expect(r.text).not.toContain("NEEDLE-LINE3-TAIL");
    const f = await read(qa, target, { find: "NEEDLE-LINE3-TAIL" });
    expect(f.text).toMatch(/\b3\b/);
  });

  test("F5: a find lists at most 100 matches with their lines, and says there are more", async ({
    qa,
    cw,
  }) => {
    const log = bigLog(await cw.realFolder(), 30000);
    const target = cw.pagePath(log.path);
    const r = await read(qa, target, { find: "WARN" });
    record(cw.wait("read_file find in a 30,000-line log"), r.ms);
    expect(r.result.matches ?? (r.text.match(/WARN/g) ?? []).length).toBeLessThanOrEqual(100);
    expect(r.text).toMatch(/more/i);
    expect(r.text).toContain(String(log.warnLines[0]));
    const tail = await read(qa, target, { find: "/NEEDLE-LOG-TAIL/" });
    expect(tail.text).toContain(String(log.needle.line));
  });

  test("F6: a folder lists 200 names and says how many more", async ({ qa, cw }) => {
    const many = manyFiles(await cw.realFolder(), 250);
    const r = await read(qa, cw.pagePath(many.path));
    expect(r.text).toContain(many.entries[0]);
    expect(r.text).toContain(many.entries[199]);
    expect(r.text).not.toContain(many.entries[200]);
    expect(r.text).toMatch(/53/);
  });

  test("F7: PDFs: whole when short, outline first when long, by pages, 20 at most, the biggest refused", async ({
    qa,
    cw,
  }) => {
    test.setTimeout(180_000);
    const interview = await cw.putDocument("interview.pdf");
    const outlineOnly = await read(qa, interview);
    expect(outlineOnly.text).toMatch(/12/);
    for (const o of file("interview.pdf").outline ?? [])
      expect(outlineOnly.text).toContain(o.title);
    expect(outlineOnly.text).not.toContain("NEEDLE-PDF-P07");
    const page5 = await read(qa, interview, { pages: "5" });
    expect(page5.text).toContain("NEEDLE-PDF-P05");
    expect(page5.text).toContain("NEEDLE-PDF-TABLE");
    expect(page5.text).not.toContain("NEEDLE-PDF-P04");

    const p25 = await cw.putDocument("pages-25.pdf");
    // More than 20 pages in one call is refused with how to ask instead...
    const tooMany = await read(qa, p25, { pages: "1-25" });
    expect(tooMany.text).toMatch(/20/);
    expect(tooMany.text).not.toContain("NEEDLE-P25-P01");
    // ...and 20 pages come in one call, the 21st in the next.
    const twenty = await read(qa, p25, { pages: "1-20" });
    record(cw.wait("read_file pdf 20 pages to the result sent"), twenty.ms);
    expect(twenty.text).toContain("NEEDLE-P25-P01");
    expect(twenty.text).toContain("NEEDLE-P25-P20");
    expect(twenty.text).not.toContain("NEEDLE-P25-P21");
    const rest = await read(qa, p25, { pages: "21-25" });
    expect(rest.text).toContain("NEEDLE-P25-P21");
    expect(rest.text).toContain("NEEDLE-P25-P25");

    const p101 = await cw.putDocument("pages-101.pdf");
    const whole = await read(qa, p101, { find: "NEEDLE-LAST-PAGE" });
    expect(whole.text).toMatch(/100 pages|too (many|large|big)|refus/i);
    const last = await read(qa, p101, { pages: "101" });
    expect(last.text).toContain("NEEDLE-LAST-PAGE");

    const big = pdfOver20MB(await cw.realFolder());
    // A whole read of a PDF past 20 MB (a find with no pages) is refused; one page of it is not.
    const refused = await read(qa, cw.pagePath(big.path), { find: "BIG-PDF" });
    expect(refused.text).toMatch(/20(\.0)? ?MB|too (large|big)/i);
    const onePage = await read(qa, cw.pagePath(big.path), { pages: "1" });
    expect(onePage.text).toContain("BIG-PDF");
  });

  test("F8: PDF edges: no pages, no text layer, a password, a damaged file, other scripts", async ({
    qa,
    cw,
  }) => {
    test.setTimeout(120_000);
    expect((await read(qa, await cw.putDocument("zero-pages.pdf"))).text).toMatch(
      /no pages|0 pages/i,
    );
    expect((await read(qa, await cw.putDocument("scanned.pdf"))).text).toMatch(
      /no text|scanned|image/i,
    );
    expect((await read(qa, await cw.putDocument("encrypted.pdf"))).text).toMatch(
      /password|encrypt/i,
    );
    const damaged = await read(qa, await cw.putDocument("truncated.pdf"));
    expect(damaged.text).not.toMatch(/NEEDLE-BRIEF-P\d/);
    const other = await read(qa, await cw.putDocument("non-latin.pdf"));
    expect(other.text.normalize("NFKC")).toContain(
      "冬のブレンドは今日から販売します".normalize("NFKC"),
    );
    expect(other.text).toContain("NEEDLE-NL-P2");
  });

  test("F9: Word: an outline of its sections, one section by number, tracked changes as they now read", async ({
    qa,
    cw,
  }) => {
    const guide = await cw.putDocument("style-guide.docx");
    const outline = await read(qa, guide);
    for (const o of file("style-guide.docx").outline ?? []) expect(outline.text).toContain(o.title);
    const s42 = await read(qa, guide, { section: "4.2" });
    expect(s42.text).toContain("NEEDLE-DOCX-S4-2-0");
    expect(s42.text).toContain("sunrise piano piece");
    expect(s42.text).not.toContain("NEEDLE-DOCX-DELETED");
    expect(s42.text).not.toContain("NEEDLE-DOCX-S5");
    const localized = await read(qa, await cw.putDocument("localized-headings.docx"));
    for (const o of file("localized-headings.docx").outline ?? [])
      expect(localized.text).toContain(o.title);
    const legacy = await read(qa, await cw.putDocument("legacy.doc"));
    expect(legacy.text).toMatch(/\.docx/);
    expect(legacy.text).not.toContain("NEEDLE-DOC-LEGACY");
    expect((await read(qa, await cw.putDocument("broken.docx"))).text).toMatch(
      /not a valid|damaged|could not|can't|cannot/i,
    );
  });

  test("F10: subtitles by cue: a find gives the cue and its time; broken cues and UTF-16 still read", async ({
    qa,
    cw,
  }) => {
    const srt = await cw.putDocument("interview.srt");
    const hit = await read(qa, srt, { find: "NEEDLE-CUE-087" });
    expect(hit.text).toMatch(/\b87\b/);
    expect(hit.text).toMatch(/00:04:24[,.]272/);
    const broken = await read(qa, await cw.putDocument("broken.srt"));
    expect(broken.result.ok).not.toBe(false);
    const vtt = await read(qa, await cw.putDocument("interview.vtt"), {
      find: "NEEDLE-VTT-042",
    });
    expect(vtt.text).toMatch(/\b42\b/);
    const u16 = await read(qa, await cw.putDocument("utf16.srt"));
    expect(u16.text).toContain("crème brûlée");
  });

  test("F11: JSON pretty-printed, CSV whole, other encodings decoded, an empty file said", async ({
    qa,
    cw,
  }) => {
    test.setTimeout(120_000);
    const min = await read(qa, await cw.putDocument("min.json"), { find: "NEEDLE-JSON-DEEP" });
    expect(min.text).toMatch(/\b2950\b/);
    expect((await read(qa, await cw.putDocument("invalid.json"))).text).toMatch(
      /not valid|invalid|cut off/i,
    );
    const csv = await read(qa, await cw.putDocument("shots.csv"), { find: "NEEDLE-CSV-250" });
    expect(csv.text).not.toContain("\\ufeff");
    expect(csv.text).toMatch(/\b252\b|\b250\b/);
    expect((await read(qa, await cw.putDocument("utf16.txt"), { find: "NEEDLE" })).text).toMatch(
      /\b21\b/,
    );
    expect((await read(qa, await cw.putDocument("empty.txt"))).text).toMatch(/empty/i);
  });

  test("F11b: a text file saved by an older Windows program (Windows-1252, not UTF-8) keeps its accents and symbols", async ({
    qa,
    cw,
  }) => {
    // Subtitles, CSV exports and notes from older Windows tools are often in this code page; read as UTF-8, every é,
    // €, curly quote and dash becomes "�".
    const latin = await read(qa, await cw.putDocument("latin1.txt"));
    expect(latin.text).not.toContain("\\ufffd");
    expect(latin.text).not.toContain("�");
    expect(latin.text).toContain("€3.50");
    expect(latin.text).toContain("Café crème");
  });

  test("F12: pictures, video and other binaries are refused, media with a pointer to the media tools", async ({
    qa,
    cw,
  }) => {
    const still = await qa.shell.addMedia(path.join(MEDIA, "still.png"));
    expect((await read(qa, still)).text).toMatch(/inspect_media|import_media|media tool/i);
    const video = await qa.shell.addMedia(path.join(MEDIA, "two_seconds.mp4"));
    expect((await read(qa, video)).text).toMatch(/inspect_media|import_media|media tool/i);
    expect((await read(qa, await cw.putDocument("binary.bin"))).text).toMatch(
      /binary|not (a )?text/i,
    );
    expect((await read(qa, await cw.putDocument("sample.zip"))).text).toMatch(
      /archive|zip|not supported|binary/i,
    );
  });

  test("F13: a 101 MB text file is refused at once and the app stays usable", async ({
    qa,
    cw,
  }) => {
    const huge = hugeText(await cw.realFolder(), 101);
    const r = await read(qa, cw.pagePath(huge.path));
    record(cw.wait("read_file 101 MB refused"), r.ms);
    expect(r.text).toMatch(/\d+(\.\d+)? MB/);
    expect(r.text).not.toMatch(/line 0*1\b/);
    await qa.composer.fill("still typing");
    await expect(qa.composer).toHaveValue("still typing");
  });

  test("F14: a missing file says so; spaces, accents, Japanese and Devanagari in a path read like any other", async ({
    qa,
    cw,
  }) => {
    expect(
      (await read(qa, cw.pagePath(path.join(await cw.realFolder(), "nope.pdf")))).text,
    ).toMatch(/not found|no such|does not exist/i);
    const odd = unicodePath(
      await cw.realFolder("home"),
      path.join(path.resolve("e2e/ui/context-window/fixtures/documents"), "brief-3p.pdf"),
    );
    const r = await read(qa, cw.pagePath(odd));
    expect(r.text).toContain("NEEDLE-BRIEF-P1");
  });

  test("F17: reading a file again leaves the earlier read as it was (no '[outdated]' stub)", async ({
    qa,
    cw,
  }) => {
    const target = await cw.putDocument("brief-3p.pdf");
    qa.server.script(readsTwice(target, { pages: "1" }, { pages: "1" }), say("Read twice."));
    await qa.send("read it twice");
    await expect(qa.reply("Read twice.")).toBeVisible();
    await qa.idle();
    qa.server.script(say("Next."));
    await qa.send("next");
    await expect(qa.reply("Next.")).toBeVisible();
    const history = cw.roundText();
    expect(history.split("NEEDLE-BRIEF-P1").length - 1).toBeGreaterThanOrEqual(2);
    expect(history).not.toMatch(/\[outdated/i);
  });
});
