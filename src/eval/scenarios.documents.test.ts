// The document cases (scenarios/documents.ts), offline: each correct run is replayed by
// scenarios.reference.test.ts and a run that does nothing is failed by scenarios.conformance.test.ts. Here, what
// the real read_file answers on each case's own file, and the realistic wrong runs, each failing for the reason
// the person would give. No network and no model: every round is scripted.
import path from "node:path";

import { describe, expect, it } from "vitest";

import type { InferenceRequest } from "./harness";
import { Budget } from "./pricing";
import { driveScripted, type ReferenceStep } from "./reference";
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
