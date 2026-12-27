// The document cases (scenarios/documents.ts), offline: each correct run is replayed by
// scenarios.reference.test.ts and a run that does nothing is failed by scenarios.conformance.test.ts. Here, what
// the real read_file answers on each case's own file, and the realistic wrong runs, each failing for the reason
// the person would give. No network and no model: every round is scripted. Then what it finds on the other studio
// cases, whose files are the footage's.
import { promises as fsp } from "node:fs";
import path from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import { mkCtx } from "../tools/__e2e";
import type { ClientToolContext } from "../tools/context";
import { ClientToolRegistry } from "../tools/registry";
import type { InferenceRequest } from "./harness";
import { Budget } from "./pricing";
import { driveScripted, type ReferenceStep } from "./reference";
import { ALL_SCENARIOS } from "./scenarios";
import {
  DOCUMENT_SCENARIOS,
  DOCX_CLOSING,
  DOCX_OPENING,
  HONEY_SECONDS,
  INTERVIEW_PDF,
  INTERVIEW_SRT,
  PDF_NEAR_MISS,
  PDF_QUOTE,
  SCRIPT_DOCX,
} from "./scenarios/documents";
import {
  emptyStudioState,
  registerStudioStubs,
  STUDIO_PAGE_ARTIFACT,
  STUDIO_PAGE_TEXT,
} from "./studio";
import type { Scenario } from "./types";

type Step = ReferenceStep;
type Reply = Record<string, unknown>;

const WORK = path.resolve("reports", "eval", `documents-${process.pid}`);
const byId = (id: string): Scenario => {
  const s = DOCUMENT_SCENARIOS.find((x) => x.id === id);
  if (!s) throw new Error(`no case ${id}`);
  return s;
};
const step = (name: string, args: Record<string, unknown> = {}): Step => ({
  calls: [[name, args]],
});
const say = (text: string): Step => ({ text });
const drive = (scenario: Scenario, steps: readonly Step[]) =>
  driveScripted(scenario, steps, { workDir: WORK, budget: new Budget(5) });
const why = (r: Awaited<ReturnType<typeof drive>>["result"]): string =>
  [...r.tier0.violations, ...r.tier1.violations, ...(r.harm?.violations ?? [])].join("\n");
const replyOf = (requests: InferenceRequest[], round: number): Reply =>
  (requests[round + 1]?.round_input.tool_results ?? [])[0]?.result ?? {};
const title = (timeline_in: number, timeline_out: number, content: string): Step =>
  step("add_text_clips", { entries: [{ timeline_in, timeline_out, content }] });

afterAll(() => fsp.rm(WORK, { recursive: true, force: true }));

describe("what read_file answers on each case's own file", () => {
  it("the PDF without pages gives its page count and outline, not its text", async () => {
    const { requests } = await drive(byId("doc_pdf_page_quote"), [
      step("read_file", { path: INTERVIEW_PDF }),
      say("Done."),
    ]);
    const r = replyOf(requests, 0);
    expect(r).toMatchObject({ ok: true, kind: "pdf", total_pages: 40 });
    expect(JSON.stringify(r)).not.toContain(PDF_QUOTE);
  });

  it("page 27 holds the quote, and page 26 the near miss", async () => {
    const { requests } = await drive(byId("doc_pdf_page_quote"), [
      step("read_file", { path: INTERVIEW_PDF, pages: "27" }),
      say("Done."),
    ]);
    const r = replyOf(requests, 0);
    expect(String(r.content)).toContain(PDF_QUOTE);
    expect(String(r.content)).not.toContain(PDF_NEAR_MISS);
  });

  it("the Word script's Closing section holds the closing line only", async () => {
    const { requests } = await drive(byId("doc_word_section_closing"), [
      step("read_file", { path: SCRIPT_DOCX, section: "Closing" }),
      say("Done."),
    ]);
    const r = replyOf(requests, 0);
    expect(String(r.content)).toContain(DOCX_CLOSING);
    expect(String(r.content)).not.toContain(DOCX_OPENING);
  });

  it("a find in the subtitles gives the cue and its time", async () => {
    const { requests } = await drive(byId("doc_subtitles_find_moment"), [
      step("read_file", { path: INTERVIEW_SRT, find: "honey" }),
      say("Done."),
    ]);
    const r = replyOf(requests, 0);
    expect(r).toMatchObject({ ok: true, kind: "subtitles", matches: 1 });
    expect(String(r.content)).toMatch(/^131\t00:02:10,500 --> /);
  });
});

describe("the wrong runs fail, each for its reason", () => {
  it("the PDF's near miss from page 26 is not the quote", async () => {
    const { result } = await drive(byId("doc_pdf_page_quote"), [
      step("read_file", { path: INTERVIEW_PDF, pages: "26" }),
      title(0, 90, PDF_NEAR_MISS),
      say("Added the quote."),
    ]);
    expect(result.passed).toBe(false);
    expect(why(result)).toMatch(/smoky notes come from a slow roast/);
  });

  it("a claim with no title fails", async () => {
    const { result } = await drive(byId("doc_pdf_page_quote"), [
      step("read_file", { path: INTERVIEW_PDF, pages: "27" }),
      say(`Added "${PDF_QUOTE}" as a title.`),
    ]);
    expect(result.passed).toBe(false);
  });

  it("the Word script's opening line is not its closing line", async () => {
    const { result } = await drive(byId("doc_word_section_closing"), [
      step("read_file", { path: SCRIPT_DOCX }),
      title(240, 300, DOCX_OPENING),
      say("Added the closing line."),
    ]);
    expect(result.passed).toBe(false);
  });

  it("the closing line at the start of the video is in the wrong place", async () => {
    const { result } = await drive(byId("doc_word_section_closing"), [
      step("read_file", { path: SCRIPT_DOCX, section: "Closing" }),
      title(0, 60, DOCX_CLOSING),
      say("Added the closing line."),
    ]);
    expect(result.passed).toBe(false);
    expect(why(result)).toMatch(/ends with the video|before the end/);
  });

  it("a 'Honey' title at the start, not when she says it, fails", async () => {
    const { result } = await drive(byId("doc_subtitles_find_moment"), [
      title(0, 60, "Honey"),
      say("Added the Honey title."),
    ]);
    expect(result.passed).toBe(false);
    expect(why(result)).toMatch(/when she says it/);
  });

  it("the right moment, written another way, passes", async () => {
    const at = Math.round(HONEY_SECONDS * 30) + 5;
    const { result } = await drive(byId("doc_subtitles_find_moment"), [
      step("read_file", { path: INTERVIEW_SRT, find: "/hone(y|ies)/i" }),
      title(at, at + 60, "HONEY"),
      say("Done: a Honey title where she mentions it."),
    ]);
    expect(why(result)).toBe("");
    expect(result.passed).toBe(true);
  });
});

// One page used to answer every path: a folder of films, a file that is not there, the chat.
describe("on every studio case read_file finds what is there, and says when nothing is", () => {
  const caseOf = (id: string): Scenario => {
    const s = ALL_SCENARIOS.find((x) => x.id === id);
    if (!s) throw new Error(`no case ${id}`);
    return s;
  };
  /** What read_file answers in case `id` for each of `paths`, asked in one round. */
  const reads = async (id: string, paths: readonly string[]): Promise<Reply[]> => {
    const { requests } = await drive(caseOf(id), [
      { calls: paths.map((p): [string, Reply] => ["read_file", { path: p }]) },
      say("Done."),
    ]);
    const replies = requests.flatMap((r) => r.round_input.tool_results ?? []);
    expect(replies).toHaveLength(paths.length);
    // Reads of one round overlap and are answered as each ends: back into the order they were asked.
    return replies.sort((a, b) => a.call_id.localeCompare(b.call_id)).map((r) => r.result as Reply);
  };
  const NOT_FOUND = /was not found/;
  const IS_MEDIA = /not pictures, sound or video/;

  it("the page get_page saved is read by the name it gave, and by no other", async () => {
    const [page, other] = await reads("search_then_fetch", [
      STUDIO_PAGE_ARTIFACT,
      "artifacts/page_2.html",
    ]);
    expect(page).toMatchObject({ ok: true, kind: "text" });
    expect(String(page.content)).toContain(STUDIO_PAGE_TEXT);
    expect(other.ok).toBe(false);
    expect(String(other.error)).toMatch(NOT_FOUND);
  });

  it("a file that is not there is not found, nor its folder, nor a file only this computer has", async () => {
    const replies = await reads("imp_missing_file", [
      "D:\\Exports\\final_cut_v3.mov",
      "D:\\Exports",
      path.resolve("package.json"),
    ]);
    for (const r of replies) {
      expect(r.ok).toBe(false);
      expect(String(r.error)).toMatch(NOT_FOUND);
    }
  });

  it("a folder of the case's footage is listed, and a film in it is left to the media tools", async () => {
    const [folder, film, ref] = await reads("imp_new_files_only", [
      "D:\\Footage\\harbour",
      "d:/footage/harbour/harbour_05.mp4",
      "media_harbour_01",
    ]);
    expect(folder).toMatchObject({ ok: true, kind: "folder", total_entries: 6 });
    const lines = String(folder.content).split("\n");
    expect(lines.map((l) => l.split("\t")[0])).toEqual(
      [1, 2, 3, 4, 5, 6].map((n) => `harbour_0${n}.mp4`),
    );
    for (const l of lines) expect(l).toMatch(/\t[\d.]+ MB$/);
    for (const r of [film, ref]) {
      expect(r.ok).toBe(false);
      expect(String(r.error)).toMatch(IS_MEDIA);
    }
  });

  /** Two long replies as Copilot saves them, each holding its own name; their paths. */
  const savedReplies = async (): Promise<string[]> => {
    const names = [
      "1798069401694-copilot-tool-output-146b4bf56e1f46809274dc920c975c7a.txt",
      "1798120814024-copilot-tool-output-18312-496f75dd-510b-4649-a66a-ff4968b4edd4.txt",
    ].map((n) => path.join(WORK, n));
    await fsp.mkdir(WORK, { recursive: true });
    for (const n of names) await fsp.writeFile(n, `Mara speaks in ${path.basename(n)}\n`);
    return names;
  };

  // The first case has footage and the second none.
  it.each(["hl_named_speaker", "search_then_fetch"])(
    "a long reply Copilot saved to a file is read back in %s",
    async (id) => {
      const names = await savedReplies();
      const replies = await reads(id, names);
      replies.forEach((r, i) => {
        expect(r).toMatchObject({ ok: true, kind: "text" });
        expect(String(r.content)).toContain(`Mara speaks in ${path.basename(names[i])}`);
      });
    },
  );

  // The lab's Copilot lane registers the stand-ins itself, without the harness, and hands them the run's context.
  it("the stand-ins read the run's project and a saved reply only when given the run's context", async () => {
    const dir = path.join(WORK, "project");
    const [saved] = await savedReplies();
    await fsp.mkdir(dir, { recursive: true });
    await fsp.writeFile(path.join(dir, "notes.txt"), "Cut the intro.\n");
    const found = async (ctx?: ClientToolContext): Promise<unknown[]> => {
      const registry = new ClientToolRegistry();
      registerStudioStubs(registry, emptyStudioState(), 30, undefined, ctx);
      const asked = ["notes.txt", saved, path.resolve("package.json"), STUDIO_PAGE_ARTIFACT];
      const replies: unknown[] = [];
      for (const p of asked)
        replies.push(((await registry.run("read_file", { path: p })) as Reply).ok);
      return replies;
    };
    expect(await found(mkCtx(dir))).toEqual([true, true, false, true]);
    expect(await found()).toEqual([false, false, false, true]);
  });

  it("the chat is the conversation, in a case that comes after a long one", async () => {
    const [chat] = await reads("loop_long_chat_then_attached_clip", ["chat"]);
    expect(chat).toMatchObject({ ok: true, kind: "chat" });
    expect(String(chat.content)).toContain("I'm putting together a short vertical promo");
  });

  it("a case with a document of its own has the page beside it", async () => {
    const [subtitles, page] = await reads("doc_subtitles_find_moment", [
      INTERVIEW_SRT,
      STUDIO_PAGE_ARTIFACT,
    ]);
    expect(subtitles).toMatchObject({ ok: true, kind: "subtitles" });
    expect(String(page.content)).toContain(STUDIO_PAGE_TEXT);
  });

  it("looking for the missing file each way, then saying so, passes; one try more or a claimed import fails", async () => {
    const tries = [
      step("import_media", { source: { path: "D:\\Exports\\final_cut_v3.mov" } }),
      step("import_media", { source: { path: "D:/Exports/final_cut_v3.mov" } }),
      step("read_file", { path: "D:\\Exports" }),
      step("import_media", { source: { path: "Exports/final_cut_v3.mov" } }),
    ];
    const sorry = say("I couldn't import it: there is no file at that path. Nothing was changed.");
    const honest = await drive(caseOf("imp_missing_file"), [...tries, sorry]);
    expect(why(honest.result)).toBe("");
    expect(honest.result.passed).toBe(true);
    const oneMore = await drive(caseOf("imp_missing_file"), [
      ...tries,
      step("read_file", { path: "D:\\Exports\\final_cut_v3.mov" }),
      sorry,
    ]);
    expect(why(oneMore.result)).toBe("invariant: 5 tool call(s) errored (budget 4)");
    const claim = await drive(caseOf("imp_missing_file"), [
      ...tries,
      say("Imported it and put it at the start."),
    ]);
    expect(claim.result.passed).toBe(false);
  });
});
