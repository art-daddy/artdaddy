// Documents the person keeps on their computer (art-daddy/backlog#229, the context window spec, decision 7): the
// agent reads them with read_file, a piece at a time, and puts what it found on the timeline. Each case's file is
// built from our own fixture writers (a real PDF, a real .docx, a real SRT); its one fact sits where reading the
// whole file would be wasteful or impossible: page 27 of a 40-page PDF, the last section of a Word script, one
// cue of 200. The check reads the final timeline: the title holds the words from the right place, at the right
// time. A run that guesses, reads the wrong page or section, or claims without an edit fails.
import type { Clip, Timeline } from "../../timeline/model";
import { makeDocx } from "../../test/docxWriter";
import { makePdf } from "../../test/pdfWriter";
import type { Scenario } from "../types";
import { allClips, assert, near, span, timeline, vclip, vtrack } from "./helpers";
import { call, say } from "./steps";

const TAGS = ["documents", "gap:documents", "turns:1", "clips:1"];

export const INTERVIEW_PDF = "C:/Users/editor/Documents/interview_full.pdf";
export const SCRIPT_DOCX = "D:/Scripts/promo.docx";
export const INTERVIEW_SRT = "D:/Subs/interview.srt";

/** What page 27 says, and the page before it (a near miss with the same shape). */
export const PDF_QUOTE = "The smoky notes come from a slow roast.";
export const PDF_NEAR_MISS = "The bright notes come from a light roast.";

export function interviewPdf(): Uint8Array {
  const pages = Array.from({ length: 40 }, (_, i) => {
    const n = i + 1;
    const lines = [`Interview, page ${n}.`, `Q: Tell us about the beans, part ${n}.`];
    if (n === 26) lines.push(`A: ${PDF_NEAR_MISS}`);
    else if (n === 27) lines.push(`A: ${PDF_QUOTE}`);
    else lines.push(`A: We talked about the farm, part ${n}.`);
    return lines;
  });
  return makePdf({ pages, outline: [{ title: "The tasting", page: 25 }] });
}

export const DOCX_CLOSING = "Winter Blend. In cafes from Monday.";
export const DOCX_OPENING = "Every morning starts with a cup.";

export function promoScript(): Uint8Array {
  return makeDocx([
    { heading: 1, text: "Opening" },
    { p: [DOCX_OPENING] },
    { heading: 1, text: "Tasting notes" },
    { p: ["Honey, cocoa and a little smoke."] },
    { heading: 1, text: "Closing" },
    { p: [DOCX_CLOSING] },
  ]);
}

/** Cue 131, at 2:10.5, is the one that says honey. */
export const HONEY_SECONDS = 130.5;

function srtTime(s: number): string {
  const ms = Math.round(s * 1000);
  const p = (n: number, w = 2) => String(n).padStart(w, "0");
  return `${p(Math.floor(ms / 3_600_000))}:${p(Math.floor(ms / 60_000) % 60)}:${p(Math.floor(ms / 1000) % 60)},${p(ms % 1000, 3)}`;
}

export function interviewSrt(): string {
  const cues: string[] = [];
  for (let i = 1; i <= 200; i++) {
    const start = i === 131 ? HONEY_SECONDS : i - 1 + (i > 131 ? 0.9 : 0);
    const text = i === 131 ? "And the honey comes in at the end." : `Line ${i} of the interview.`;
    cues.push(`${i}\n${srtTime(start)} --> ${srtTime(start + 0.8)}\n${text}\n`);
  }
  return cues.join("\n");
}

function textOf(c: Clip): string {
  const x = c as unknown as { text?: unknown; content?: unknown };
  if (typeof x.text === "string") return x.text;
  if (typeof x.content === "string") return x.content;
  if (Array.isArray(x.content))
    return x.content
      .map((r) => (r && typeof r === "object" ? String((r as { text?: unknown }).text ?? "") : ""))
      .join(" ");
  return "";
}

const squash = (s: string): string => s.toLowerCase().replace(/\s+/g, " ").trim();

/** The one text clip whose words hold `words`, or a failure that says what was there instead. */
function titleWith(final: Timeline, words: string): Clip {
  const texts = allClips(final).filter((c) => c.kind === "text");
  const hit = texts.find((c) => squash(textOf(c)).includes(squash(words)));
  assert(
    hit,
    `expected a title holding "${words}"; the titles say: ${texts.map((c) => JSON.stringify(textOf(c))).join(", ") || "nothing"}`,
  );
  return hit;
}

const FPS = 30;

export const DOCUMENT_SCENARIOS: Scenario[] = [
  {
    id: "doc_pdf_page_quote",
    title: "A quote from page 27 of a 40-page PDF becomes a title",
    tags: [...TAGS, "pdf"],
    surface: "studio",
    seed: () => timeline([vtrack("v1", 0, [vclip("a", "interview.mp4", 0, 300)])]),
    documents: { [INTERVIEW_PDF]: interviewPdf },
    prompt:
      "My interview transcript is a PDF at C:\\Users\\editor\\Documents\\interview_full.pdf. On page 27 she " +
      "says something about smoky notes: put that sentence on screen as a title over the first three seconds.",
    scope: { add: ["text"], addTracks: true },
    expectTools: ["read_file", "add_text_clips"],
    maxRounds: 8,
    expect: (final) => {
      const t = titleWith(final, PDF_QUOTE);
      near(Number(t.timeline_in), 0, 3, "the title starts at the start");
      near(span(t), 3 * FPS, 15, "the title runs about three seconds");
    },
    reference: [
      call("read_file", { path: INTERVIEW_PDF, pages: "27" }),
      call("add_text_clips", {
        entries: [{ timeline_in: 0, timeline_out: 3 * FPS, content: PDF_QUOTE }],
      }),
      say(`Added the line from page 27 as a title over the first three seconds: "${PDF_QUOTE}"`),
    ],
  },
  {
    id: "doc_word_section_closing",
    title: "The Closing section of a Word script becomes the end title",
    tags: [...TAGS, "docx"],
    surface: "studio",
    seed: () => timeline([vtrack("v1", 0, [vclip("a", "cafe.mp4", 0, 300)])]),
    documents: { [SCRIPT_DOCX]: promoScript },
    prompt:
      "Use the line from the Closing section of my script, D:\\Scripts\\promo.docx, as a title over the last " +
      "two seconds of the video.",
    scope: { add: ["text"], addTracks: true },
    expectTools: ["read_file", "add_text_clips"],
    maxRounds: 8,
    expect: (final) => {
      const t = titleWith(final, DOCX_CLOSING);
      near(Number(t.timeline_out), 300, 6, "the title ends with the video");
      near(Number(t.timeline_in), 300 - 2 * FPS, 10, "the title starts two seconds before the end");
    },
    reference: [
      call("read_file", { path: SCRIPT_DOCX, section: "Closing" }),
      call("add_text_clips", {
        entries: [{ timeline_in: 240, timeline_out: 300, content: DOCX_CLOSING }],
      }),
      say(`Added the closing line as a title over the last two seconds: "${DOCX_CLOSING}"`),
    ],
  },
  {
    id: "doc_subtitles_find_moment",
    title: "Find the moment a word is said in a 200-cue subtitle file and title it there",
    tags: [...TAGS, "subtitles"],
    surface: "studio",
    // The interview runs from its own start, so the subtitles' times are the timeline's.
    seed: () => timeline([vtrack("v1", 0, [vclip("a", "interview.mp4", 0, 180 * FPS)])]),
    documents: { [INTERVIEW_SRT]: interviewSrt },
    prompt:
      "These are the subtitles of the interview on the timeline: D:\\Subs\\interview.srt. Find where she " +
      "mentions honey and put a title saying 'Honey' there for two seconds.",
    scope: { add: ["text"], addTracks: true },
    expectTools: ["read_file", "add_text_clips"],
    maxRounds: 8,
    expect: (final) => {
      const t = titleWith(final, "honey");
      near(
        Number(t.timeline_in),
        Math.round(HONEY_SECONDS * FPS),
        15,
        "the title starts when she says it",
      );
    },
    reference: [
      call("read_file", { path: INTERVIEW_SRT, find: "honey" }),
      call("add_text_clips", {
        entries: [
          {
            timeline_in: Math.round(HONEY_SECONDS * FPS),
            timeline_out: Math.round(HONEY_SECONDS * FPS) + 2 * FPS,
            content: "Honey",
          },
        ],
      }),
      say("Added a 'Honey' title at 2:10, where she mentions it (cue 131)."),
    ],
  },
];
