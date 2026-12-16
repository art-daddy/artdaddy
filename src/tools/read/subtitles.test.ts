import fc from "fast-check";
import { describe, expect, it } from "vitest";

import { formatTime, parseSubtitles, readSubtitles } from "./subtitles";
import { isRefusal, type ReaderAnswer, type ReaderResult } from "./types";

function answer(result: ReaderResult): ReaderAnswer {
  if (isRefusal(result)) throw new Error(`refused: ${result.error}`);
  return result;
}

function refusal(result: ReaderResult): string {
  if (!isRefusal(result)) throw new Error(`answered: ${result.shown}`);
  return result.error;
}

/** A time as subtitle files write it, made here rather than by the module under test. WebVTT may
 *  leave the hours out under an hour. */
function stamp(ms: number, separator: "," | ".", hourless = false): string {
  const two = (n: number): string => String(n).padStart(2, "0");
  const hours = Math.floor(ms / 3_600_000);
  const time = `${two(Math.floor(ms / 60_000) % 60)}:${two(Math.floor(ms / 1000) % 60)}`;
  const written = `${time}${separator}${String(ms % 1000).padStart(3, "0")}`;
  return hourless && hours === 0 ? written : `${two(hours)}:${written}`;
}

/** An SRT file of `n` cues as an editor writes it: cue i from i × 2 s, for 1.5 s. */
function srtOf(n: number): string {
  const blocks: string[] = [];
  for (let i = 1; i <= n; i++) {
    blocks.push(`${i}\n${stamp(i * 2000, ",")} --> ${stamp(i * 2000 + 1500, ",")}\nLine ${i}\n`);
  }
  return blocks.join("\n");
}

/** The cue number a shown line starts with. */
const cueNumber = (row: string): number => Number(row.slice(0, row.indexOf("\t")));

// An SRT file with the faults real ones have: CRLF line ends, a doubled blank line, a cue with no
// number, one numbered wrong, a dot before the milliseconds and a block that lost its time line.
const SRT = [
  "1",
  "00:00:01,000 --> 00:00:03,500",
  "Welcome back to the kitchen.",
  "",
  "",
  "2",
  "00:00:04,000 --> 00:00:06,250",
  "Today: <i>coffee</i>",
  "and a slow pour.",
  "",
  "00:00:07,000 --> 00:00:09,000",
  "No number on this one.",
  "",
  "7",
  "00:01:30.500 --> 00:01:32,000",
  "Grind it fine.",
  "",
  "5",
  "this block lost its time line",
  "",
  "6",
  "00:01:35,000 --> 00:01:38,000",
  "More coffee?",
  "",
].join("\r\n");

// A WebVTT file with a header and its settings, NOTE, STYLE and REGION blocks, a cue id, cue
// settings and times written without the hours.
const VTT = [
  "WEBVTT - Kitchen, episode 4",
  "Kind: captions",
  "Language: en",
  "",
  "NOTE Exported from the edit",
  "and checked by hand.",
  "",
  "STYLE",
  "::cue { color: yellow; }",
  "",
  "REGION",
  "id:low width:40% regionanchor:0%,100%",
  "",
  "intro",
  "00:01.000 --> 00:03.500 align:start line:0",
  "Welcome back.",
  "",
  "00:04.000 --> 00:06.250",
  "<v Chef>Coffee first.</v>",
  "",
  "01:00:00.000 --> 01:00:02.000 position:10%",
  "One hour in.",
  "",
].join("\n");

describe("parseSubtitles", () => {
  it("reads an SRT file through its faults, numbering cues by their place", () => {
    const { cues, skipped } = parseSubtitles(SRT, "srt");
    expect(skipped).toBe(1);
    expect(cues).toEqual([
      { n: 1, start: 1000, end: 3500, text: "Welcome back to the kitchen.", id: "1" },
      { n: 2, start: 4000, end: 6250, text: "Today: <i>coffee</i>\nand a slow pour.", id: "2" },
      { n: 3, start: 7000, end: 9000, text: "No number on this one." },
      { n: 4, start: 90_500, end: 92_000, text: "Grind it fine.", id: "7" },
      { n: 5, start: 95_000, end: 98_000, text: "More coffee?", id: "6" },
    ]);
  });

  it("reads a WebVTT file past its header, notes, styles and regions", () => {
    const { cues, skipped } = parseSubtitles(VTT, "vtt");
    expect(skipped).toBe(0);
    expect(cues).toEqual([
      { n: 1, start: 1000, end: 3500, text: "Welcome back.", id: "intro" },
      { n: 2, start: 4000, end: 6250, text: "<v Chef>Coffee first.</v>" },
      { n: 3, start: 3_600_000, end: 3_602_000, text: "One hour in." },
    ]);
    // Old Mac line ends, a carriage return alone, read the same.
    expect(parseSubtitles(VTT.replace(/\n/g, "\r"), "vtt")).toEqual({ cues, skipped });
  });

  it("splits cues run together without a blank line between them", () => {
    const text = [
      "1",
      "00:00:01,000 --> 00:00:02,000",
      "Hello",
      "2",
      "00:00:03,000 --> 00:00:04,000",
      "World",
    ].join("\n");
    expect(parseSubtitles(text, "srt").cues).toEqual([
      { n: 1, start: 1000, end: 2000, text: "Hello", id: "1" },
      { n: 2, start: 3000, end: 4000, text: "World", id: "2" },
    ]);
  });

  it("property: cues written as SRT or WebVTT, however spaced and numbered, read back", () => {
    const letters = fc.constantFrom(..."abz XY<>/,.!?é0123456789".split(""));
    const anyText = fc.string({ unit: letters, minLength: 1, maxLength: 24 });
    const textLine = anyText.filter((s) => s.trim() !== "");
    const cue = fc.record({
      start: fc.integer({ min: 0, max: 359_999_999 }),
      length: fc.integer({ min: 0, max: 60_000 }),
      lines: fc.array(textLine, { minLength: 1, maxLength: 3 }),
      id: fc.option(fc.constantFrom("1", "42", "intro", "c-7"), { nil: undefined }),
      settings: fc.constantFrom("", " align:start line:0", " position:10%"),
    });
    fc.assert(
      fc.property(
        fc.array(cue, { maxLength: 12 }),
        fc.constantFrom<"srt" | "vtt">("srt", "vtt"),
        fc.constantFrom("\n", "\r\n", "\r"),
        fc.integer({ min: 1, max: 3 }),
        fc.boolean(),
        (cues, format, eol, blanks, hourless) => {
          const vtt = format === "vtt";
          const at = (ms: number): string => stamp(ms, vtt ? "." : ",", vtt && hourless);
          const blocks = cues.map((c) => {
            const times = `${at(c.start)} --> ${at(c.start + c.length)}${vtt ? c.settings : ""}`;
            return [...(c.id === undefined ? [] : [c.id]), times, ...c.lines].join(eol);
          });
          const gap = eol.repeat(blanks + 1);
          const text = (vtt ? `WEBVTT${gap}` : "") + blocks.join(gap) + eol;
          const read = parseSubtitles(text, format);
          expect(read.skipped).toBe(0);
          expect(read.cues).toEqual(
            cues.map((c, i) => ({
              n: i + 1,
              start: c.start,
              end: c.start + c.length,
              text: c.lines.join("\n"),
              ...(c.id === undefined ? {} : { id: c.id }),
            })),
          );
        },
      ),
      { numRuns: 300 },
    );
  });
});

describe("formatTime", () => {
  it("writes SRT and WebVTT times", () => {
    expect(formatTime(3_723_456, "srt")).toBe("01:02:03,456");
    expect(formatTime(3_723_456, "vtt")).toBe("01:02:03.456");
    expect(formatTime(0, "srt")).toBe("00:00:00,000");
  });

  it("property: every time it writes reads back as the same ms", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 359_999_999 }),
        fc.constantFrom<"srt" | "vtt">("srt", "vtt"),
        (ms, format) => {
          const times = `${formatTime(ms, format)} --> ${formatTime(ms + 1, format)}`;
          const text = `${format === "vtt" ? "WEBVTT\n\n" : ""}1\n${times}\nx\n`;
          const { cues } = parseSubtitles(text, format);
          expect(cues).toHaveLength(1);
          expect(cues[0]).toMatchObject({ start: ms, end: ms + 1 });
        },
      ),
      { numRuns: 500 },
    );
  });
});

describe("readSubtitles", () => {
  it("shows each cue on one line: its number, its times and its text", () => {
    const a = answer(readSubtitles(SRT, "srt", {}));
    expect(a.content.split("\n")).toEqual([
      "1\t00:00:01,000 --> 00:00:03,500  Welcome back to the kitchen.",
      "2\t00:00:04,000 --> 00:00:06,250  Today: <i>coffee</i> / and a slow pour.",
      "3\t00:00:07,000 --> 00:00:09,000  No number on this one.",
      "4\t00:01:30,500 --> 00:01:32,000  Grind it fine.",
      "5\t00:01:35,000 --> 00:01:38,000  More coffee?",
    ]);
    expect(a.shown).toBe("the whole file (5 cues, 00:00:01,000 to 00:01:38,000)");
    expect(a.totals).toEqual({ cues: 5 });
    expect(a.notice).toBe("1 block without a valid time line was left out.");
  });

  it("writes WebVTT times the WebVTT way", () => {
    const a = answer(readSubtitles(VTT, "vtt", {}));
    expect(a.content.split("\n")[2]).toBe("3\t01:00:00.000 --> 01:00:02.000  One hour in.");
    expect(a.notice).toBe("");
  });

  it("pages by cues and says the times a page covers", () => {
    const text = srtOf(1204);
    const first = answer(readSubtitles(text, "srt", { limit: 250 }));
    expect(first.shown).toBe("cues 1-250 of 1,204 (00:00:02,000 to 00:08:21,500)");
    expect(first.notice).toBe("[Showing cues 1-250 of 1,204. Use offset=251 to read more.]");
    expect(first.totals).toEqual({ cues: 1204 });
    const last = answer(readSubtitles(text, "srt", { offset: 1201 }));
    expect(last.content.split("\n").map(cueNumber)).toEqual([1201, 1202, 1203, 1204]);
    expect(last.notice).toBe("");
  });

  it("property: following each offset shows every cue once, in order", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 400 }),
        fc.option(fc.integer({ min: 25, max: 300 }), { nil: undefined }),
        (n, limit) => {
          const text = srtOf(n);
          const seen: number[] = [];
          let offset: number | undefined;
          for (let pages = 0; pages <= n; pages++) {
            const page = answer(readSubtitles(text, "srt", { offset, limit }));
            seen.push(...page.content.split("\n").map(cueNumber));
            const next = /Use offset=(\d+)/.exec(page.notice ?? "");
            if (next === null) break;
            offset = Number(next[1]);
          }
          expect(seen).toEqual(Array.from({ length: n }, (_, i) => i + 1));
        },
      ),
      { numRuns: 60 },
    );
  });

  it("finds cues by their words and by their times", () => {
    const words = answer(readSubtitles(SRT, "srt", { find: "coffee" }));
    expect(words.content.split("\n")).toEqual([
      "2\t00:00:04,000 --> 00:00:06,250  Today: <i>coffee</i> / and a slow pour.",
      "5\t00:01:35,000 --> 00:01:38,000  More coffee?",
    ]);
    expect(words.shown).toBe('2 matches for "coffee" in 5 cues');
    const times = answer(readSubtitles(SRT, "srt", { find: "00:01:3" }));
    expect(times.content.split("\n").map(cueNumber)).toEqual([4, 5]);
  });

  it("reads a file with no cues in it as text, and says so", () => {
    const a = answer(readSubtitles("Shot list\nopening, market, close\n", "srt", {}));
    expect(a.notice).toBe("No subtitle cues found; shown as text.");
    expect(a.content).toBe("1\tShot list\n2\topening, market, close");
    expect(a.totals).toEqual({ lines: 2 });
  });

  it("refuses an offset past the last cue, and pages", () => {
    expect(refusal(readSubtitles(SRT, "srt", { offset: 6 }))).toBe(
      "offset 6 is past the end: the file has 5 cues. Use an offset from 1 to 5.",
    );
    expect(refusal(readSubtitles(SRT, "srt", { pages: "2" }))).toContain(
      "pages is only for PDF files",
    );
  });
});
