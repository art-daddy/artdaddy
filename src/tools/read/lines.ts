// The few line rules every reader shares: what a line is, how a long one is clipped, how a shown line
// is numbered, and how a `find` is read. Kept apart from the pager so the PDF, Word, subtitle and
// chat readers number and search exactly as the text reader does.
import { MAX_LINE_CHARS, count } from "./limits";

/** Split text into lines at \r\n, \n or \r. A final line ending does not make an empty last line,
 *  so a file that ends with a newline has as many lines as an editor shows. Empty text has none. */
export function splitLines(text: string): string[] {
  if (text === "") return [];
  const lines = text.split(/\r\n|\n|\r/);
  if (lines[lines.length - 1] === "") lines.pop();
  return lines;
}

/** A line no longer than MAX_LINE_CHARS is kept whole; a longer one is cut there and says how long
 *  it was, so the model knows it did not see the rest. Never cut inside a surrogate pair. */
export function clipLine(line: string): { text: string; clipped: boolean } {
  if (line.length <= MAX_LINE_CHARS) return { text: line, clipped: false };
  let end = MAX_LINE_CHARS;
  const c = line.charCodeAt(end - 1);
  if (c >= 0xd800 && c <= 0xdbff) end -= 1;
  return {
    text: `${line.slice(0, end)} [line cut at ${count(MAX_LINE_CHARS)} of ${count(line.length)} characters]`,
    clipped: true,
  };
}

/** A shown line: its number, a tab, its text. Numbers are not padded (compact, one token or two). */
export function numberLine(n: number, text: string): string {
  return `${n}\t${text}`;
}

/** How a `find` matches a line: plain text, case-insensitive, unless it is written `/pattern/flags`,
 *  which is a regular expression (the `g` and `y` flags are dropped: each line is tested on its own). */
export interface LineTest {
  test: (line: string) => boolean;
  /** How the search is described back to the model: `"smoky notes"` or `/smoky\s+notes/i`. */
  describe: string;
}

/** A regular expression is tried on at most this much of each line. The model writes the pattern and
 *  JavaScript cannot stop a runaway one, so a pattern that backtracks badly gets a bounded line. */
const REGEX_SCAN_CHARS = 4 * MAX_LINE_CHARS;

export function parseFind(find: string): LineTest | { error: string } {
  const raw = find ?? "";
  if (raw.trim() === "")
    return { error: "find is empty: give the words or the /pattern/ to look for." };
  const rx = /^\/(.+)\/([a-z]*)$/s.exec(raw);
  if (rx) {
    const flags = [...new Set(rx[2].replace(/[gy]/g, ""))].join("");
    try {
      const re = new RegExp(rx[1], flags);
      return {
        test: (line) =>
          re.test(line.length > REGEX_SCAN_CHARS ? line.slice(0, REGEX_SCAN_CHARS) : line),
        describe: `/${rx[1]}/${flags}`,
      };
    } catch (e) {
      return { error: `find is not a valid regular expression (${(e as Error).message}).` };
    }
  }
  const needle = raw.toLowerCase();
  return { test: (line) => line.toLowerCase().includes(needle), describe: JSON.stringify(raw) };
}
