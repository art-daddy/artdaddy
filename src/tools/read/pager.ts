// The text pager: which lines one read_file call shows, numbered as the file numbers them, and the
// words that say how to read on. The text, subtitle, PDF and Word readers all page here, so each
// stops at the same caps and says so the same way.
import { MAX_FIND_MATCHES, MAX_LINE_CHARS, MAX_LINES, MAX_TOKENS, count } from "./limits";
import { clipLine, numberLine, type LineTest } from "./lines";

/** What a reader counts in: lines of text, or subtitle cues (each shown on one line). */
export type LineUnit = "lines" | "cues";

export interface LinePage {
  /** The shown lines, each `numberLine(globalNumber, clipLine(line).text)`, joined with "\n". */
  text: string;
  /** 1-indexed global number of the first and last line shown; both 0 when nothing is shown. */
  first: number;
  last: number;
  /** How many lines the window holds: all lines, or the `range` when one is given. */
  total: number;
  /** How many of the shown lines were clipped. */
  clipped: number;
  /** Which cap ended the page before the requested end: "lines" (MAX_LINES) or "tokens"
   *  (MAX_TOKENS); null when it reached the requested end or the end of the window. Without a
   *  `limit` the requested end is the end of the window. */
  capped: "lines" | "tokens" | null;
  /** The global line number to pass as `offset` to continue, or null when nothing remains in the
   *  window. */
  next: number | null;
  /** False when a range keeps the window to a part of the lines given (absent otherwise), so that
   *  showing all of that part is not called "the whole file". */
  whole?: boolean;
}

export interface LineMatch {
  /** Its global line number. */
  line: number;
  /** The line, clipped as a page clips it. */
  text: string;
}

/** A find's list as the model reads it. */
export interface MatchList {
  /** The listed matches, each `numberLine(match.line, match.text)`, joined with "\n". */
  text: string;
  /** How many are listed: all that were given, or as many as fit in about MAX_TOKENS. */
  listed: number;
  /** How many of the listed lines were clipped. */
  clipped: number;
  /** "tokens" when the token cap ended the list early. */
  capped: "tokens" | null;
  /** In brackets, what was left out or cut and how to narrow the search; "" when nothing was. */
  notice: string;
}

/** A JSON text longer than this is not laid out: parsing it holds several times its size. */
export const PRETTY_JSON_MAX_CHARS = 50 * 1024 * 1024;

const TOKEN_STOP = ` (stopped at about ${count(MAX_TOKENS)} tokens)`;

/** A request's number as a whole number; `fallback` when it is absent or not a number. */
function int(n: number | undefined, fallback: number): number {
  return n === undefined || Number.isNaN(n) ? fallback : Math.floor(n);
}

/** The lines `range` asks for, kept to those that exist: [from, to], none when from > to. */
function windowOf(length: number, range: [number, number] | undefined): [number, number] {
  if (range === undefined) return [1, length];
  return [Math.max(1, int(range[0], 1)), Math.min(length, int(range[1], length))];
}

/** The unit's word for `n` of it: "line" or "lines", "cue" or "cues". */
function noun(n: number, unit: LineUnit): string {
  return n === 1 ? unit.slice(0, -1) : unit;
}

interface Tally {
  ascii: number;
  other: number;
}

/** `into` with `text` added, counted as estimateTokens (limits.ts) counts: four ASCII characters a
 *  token, a token for every other character, the second half of a surrogate pair not counted again.
 *  A page keeps this count as it grows rather than reading itself again for each line it adds. */
function tally(into: Tally, text: string): Tally {
  let { ascii, other } = into;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c < 0x80) ascii++;
    else if (c < 0xdc00 || c > 0xdfff) other++;
  }
  return { ascii, other };
}

/** What estimateTokens says of the text tallied. */
function tokens(t: Tally): number {
  return Math.ceil(t.ascii / 4) + t.other;
}

/** Up to `n` lines joined with "\n", stopping before the one that would take the estimate past
 *  MAX_TOKENS. The first is always taken: a page that shows nothing cannot be read on from. */
function fill(
  n: number,
  lineAt: (i: number) => { text: string; clipped: boolean },
): { text: string; taken: number; clipped: number; full: boolean } {
  const shown: string[] = [];
  let sum: Tally = { ascii: 0, other: 0 };
  let clipped = 0;
  for (let i = 0; i < n; i++) {
    const line = lineAt(i);
    // A line after the first brings the "\n" that joins it on.
    const grown = tally(i === 0 ? sum : { ascii: sum.ascii + 1, other: sum.other }, line.text);
    if (i > 0 && tokens(grown) > MAX_TOKENS) {
      return { text: shown.join("\n"), taken: i, clipped, full: true };
    }
    sum = grown;
    shown.push(line.text);
    if (line.clipped) clipped++;
  }
  return { text: shown.join("\n"), taken: n, clipped, full: false };
}

/**
 * A page of `lines`: from `offset` (the window's first line when absent), at most `limit` lines
 * (MAX_LINES when absent, and never more) and never past about MAX_TOKENS. A `range` keeps the
 * page to those lines, which keep their own numbers.
 */
export function pageLines(
  lines: readonly string[],
  opts: { offset?: number; limit?: number; range?: [number, number] } = {},
): LinePage {
  const [from, to] = windowOf(lines.length, opts.range);
  const total = Math.max(0, to - from + 1);
  const part: { whole?: false } = from === 1 && to === lines.length ? {} : { whole: false };
  const start = Math.max(from, int(opts.offset, from));
  if (start > to) {
    return { text: "", first: 0, last: 0, total, clipped: 0, capped: null, next: null, ...part };
  }
  // With no limit the page is asked to run to the end of the window, so the line cap is what ends
  // it short of there.
  const asked = Math.min(to, start + Math.max(1, int(opts.limit, Infinity)) - 1);
  const end = Math.min(asked, start + MAX_LINES - 1);
  const page = fill(end - start + 1, (i) => {
    const line = clipLine(lines[start + i - 1]);
    return { text: numberLine(start + i, line.text), clipped: line.clipped };
  });
  const last = start + page.taken - 1;
  return {
    text: page.text,
    first: start,
    last,
    total,
    clipped: page.clipped,
    capped: page.full ? "tokens" : last < asked ? "lines" : null,
    next: last < to ? last + 1 : null,
    ...part,
  };
}

/** In words, what part a page shows: "lines 1-2,000 of 5,412", "the whole file (58 lines)" or
 *  "no lines". */
export function linesShown(page: LinePage, unit: LineUnit = "lines"): string {
  if (page.first === 0) return `no ${unit}`;
  const all = page.last - page.first + 1 === page.total;
  if (all && page.first === 1 && page.whole !== false) {
    return `the whole file (${count(page.total)} ${noun(page.total, unit)})`;
  }
  return `${unit} ${count(page.first)}-${count(page.last)} of ${count(page.total)}`;
}

/** The sentence saying `n` shown lines were cut at MAX_LINE_CHARS. */
function cutNote(n: number, unit: LineUnit): string {
  const were = n === 1 ? "was" : "were";
  return `${count(n)} long ${noun(n, unit)} ${were} cut at ${count(MAX_LINE_CHARS)} characters.`;
}

/** How to read on from a page, and how many of its lines were cut, in brackets; "" when the page
 *  reached the end of its window and cut nothing. */
export function linesNotice(page: LinePage, unit: LineUnit = "lines"): string {
  const said: string[] = [];
  if (page.next !== null) {
    const stopped = page.capped === "tokens" ? TOKEN_STOP : "";
    const range = `${count(page.first)}-${count(page.last)} of ${count(page.total)}`;
    said.push(`Showing ${unit} ${range}${stopped}.`, `Use offset=${page.next} to read more.`);
  }
  if (page.clipped > 0) said.push(cutNote(page.clipped, unit));
  return said.length === 0 ? "" : `[${said.join(" ")}]`;
}

/** Every line of the window (all lines, or `range`) that `test` matches: how many there are, and
 *  the first `max` (MAX_FIND_MATCHES when absent) in order, each clipped as a page clips it. */
export function findLines(
  lines: readonly string[],
  test: LineTest,
  opts: { range?: [number, number]; max?: number } = {},
): { matches: LineMatch[]; total: number } {
  const [from, to] = windowOf(lines.length, opts.range);
  const max = Math.max(0, int(opts.max, MAX_FIND_MATCHES));
  const matches: LineMatch[] = [];
  let total = 0;
  for (let n = from; n <= to; n++) {
    if (!test.test(lines[n - 1])) continue;
    total++;
    if (matches.length < max) matches.push({ line: n, text: clipLine(lines[n - 1]).text });
  }
  return { matches, total };
}

/** The matches findLines listed, as the model reads them: as many as fit in about MAX_TOKENS (the
 *  first always), and a notice when some were left out or cut. `total` counts every match. */
export function listMatches(
  matches: readonly LineMatch[],
  total: number,
  unit: LineUnit = "lines",
): MatchList {
  const list = fill(matches.length, (i) => ({
    text: numberLine(matches[i].line, matches[i].text),
    // clipLine leaves a line it did not cut at MAX_LINE_CHARS or fewer characters.
    clipped: matches[i].text.length > MAX_LINE_CHARS,
  }));
  const said: string[] = [];
  if (list.taken < total) {
    const stopped = list.full ? TOKEN_STOP : "";
    said.push(
      `Listed the first ${count(list.taken)} of ${count(total)} matches${stopped}.`,
      "Narrow the search or use offset/limit to search part of the file.",
    );
  }
  if (list.clipped > 0) said.push(cutNote(list.clipped, unit));
  return {
    text: list.text,
    listed: list.taken,
    clipped: list.clipped,
    capped: list.full ? "tokens" : null,
    notice: said.length === 0 ? "" : `[${said.join(" ")}]`,
  };
}

/** `text` laid out as JSON, two spaces an indent; null when it is not one valid JSON value, or is
 *  over PRETTY_JSON_MAX_CHARS (not parsed at all). A leading byte order mark is skipped. */
export function prettyJson(text: string): string | null {
  const json = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  if (json.length > PRETTY_JSON_MAX_CHARS) return null;
  try {
    JSON.parse(json);
    return layOut(json);
  } catch {
    // Not JSON, or nested so deep that its layout would not fit in a string.
    return null;
  }
}

const isSpace = (c: string): boolean => c === " " || c === "\t" || c === "\n" || c === "\r";

/**
 * Valid JSON laid out as JSON.stringify(value, null, 2) lays it out, but from the text's own
 * tokens rather than the parsed value: a number keeps every digit (parsing rounds one past 2^53),
 * keys keep their order (an object puts number-like keys first) and a repeated key stays.
 */
function layOut(json: string): string {
  const out: string[] = [];
  let depth = 0;
  const newline = (): string => `\n${"  ".repeat(depth)}`;
  let i = 0;
  while (i < json.length) {
    const c = json[i];
    if (isSpace(c)) {
      i++;
    } else if (c === '"') {
      let j = i + 1;
      while (json[j] !== '"') j += json[j] === "\\" ? 2 : 1;
      out.push(json.slice(i, j + 1));
      i = j + 1;
    } else if (c === "{" || c === "[") {
      let j = i + 1;
      while (isSpace(json[j])) j++;
      if (json[j] === (c === "{" ? "}" : "]")) {
        out.push(c + json[j]);
        i = j + 1;
      } else {
        depth++;
        out.push(c + newline());
        i++;
      }
    } else if (c === "}" || c === "]") {
      depth--;
      out.push(newline() + c);
      i++;
    } else if (c === ",") {
      out.push(`,${newline()}`);
      i++;
    } else if (c === ":") {
      out.push(": ");
      i++;
    } else {
      // A number, true, false or null: it runs to the next space or punctuation.
      let j = i + 1;
      while (j < json.length && !isSpace(json[j]) && !",]}".includes(json[j])) j++;
      out.push(json.slice(i, j));
      i = j;
    }
  }
  return out.join("");
}
