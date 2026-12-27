// The text reader: a text, JSON, CSV, log or Markdown file read a page of numbered lines at a time,
// or searched with `find`. JSON is laid out before it is paged, so a file written on one line reads
// as short lines instead of one line cut at 2,000 characters.
import { count } from "./limits";
import { clipLine, parseFind, splitLines } from "./lines";
import {
  PRETTY_JSON_MAX_CHARS,
  findLines,
  linesNotice,
  linesShown,
  listMatches,
  pageLines,
  prettyJson,
  type LineUnit,
} from "./pager";
import { isRefusal, type ReadRequest, type ReaderRefusal, type ReaderResult } from "./types";

export type TextKind = "text" | "json" | "csv" | "log" | "markdown";

const NOT_JSON = "This is not valid JSON, so it is shown as text.";
const JSON_TOO_BIG = "This JSON is too big to lay out, so it is shown as written.";

/** A text file read by lines: a page of them, or the lines a `find` matches. CSV and TSV lines
 *  are shown as they are; a log and Markdown are text. */
export function readText(text: string, kind: TextKind, req: ReadRequest): ReaderResult {
  const elsewhere = refuseOtherParts(req);
  if (elsewhere) return elsewhere;
  let body = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  let note = "";
  if (kind === "json" && /\S/.test(body)) {
    const pretty = prettyJson(body);
    if (pretty !== null) body = pretty;
    else note = body.length > PRETTY_JSON_MAX_CHARS ? JSON_TOO_BIG : NOT_JSON;
  }
  const lines = splitLines(body);
  if (lines.length === 0) {
    return { shown: "the file is empty", totals: { lines: 0 }, content: "", notice: note };
  }
  // A CSV read from past its first line is told the columns that line names.
  const columns = kind === "csv" ? `Columns: ${clipLine(lines[0]).text}` : "";
  if (req.find !== undefined) {
    const found = findIn(lines, req, "lines", columns);
    return isRefusal(found) ? found : { ...found, notice: joinNotes(note, found.notice ?? "") };
  }
  const page = pageLines(lines, { offset: req.offset, limit: req.limit });
  if (page.first === 0) return pastEnd(req.offset ?? 0, lines.length, "lines");
  return {
    shown: linesShown(page),
    totals: { lines: lines.length },
    content: page.text,
    notice: joinNotes(note, page.first > 1 ? columns : "", linesNotice(page)),
    capped: page.capped,
    clipped_lines: page.clipped,
  };
}

/**
 * A `find` over `lines`: all of them, or offset..offset+limit-1 when those are given (the line cap
 * is for showing, not for searching). `head` is said first when the list does not start at line 1:
 * a CSV's columns.
 */
export function findIn(
  lines: readonly string[],
  req: ReadRequest,
  unit: LineUnit,
  head = "",
): ReaderResult {
  const test = parseFind(req.find ?? "");
  if ("error" in test) return { error: test.error };
  const from = Math.max(1, int(req.offset, 1));
  if (from > lines.length) return pastEnd(req.offset ?? from, lines.length, unit);
  const to = Math.min(lines.length, from + Math.max(1, int(req.limit, Infinity)) - 1);
  const found = findLines(lines, test, { range: [from, to] });
  const list = listMatches(found.matches, found.total, unit);
  const scope =
    from === 1 && to === lines.length
      ? `${count(lines.length)} ${noun(lines.length, unit)}`
      : `${unit} ${count(from)}-${count(to)} of ${count(lines.length)}`;
  const many = found.total === 1 ? "1 match" : `${count(found.total)} matches`;
  const first = found.matches[0];
  return {
    shown: `${found.total === 0 ? "no match" : many} for ${test.describe} in ${scope}`,
    totals: unit === "cues" ? { cues: lines.length } : { lines: lines.length },
    content: list.text,
    notice: joinNotes(first !== undefined && first.line !== 1 ? head : "", list.notice),
    capped: list.capped,
    clipped_lines: list.clipped,
    matches: list.listed,
    more_matches: list.listed < found.total,
  };
}

/** The refusal for an offset past the last line (for subtitles, the last cue). */
export function pastEnd(offset: number, total: number, unit: LineUnit): ReaderRefusal {
  const size = `the file has ${count(total)} ${noun(total, unit)}`;
  return { error: `offset ${offset} is past the end: ${size}. Use an offset from 1 to ${total}.` };
}

/** pages is for PDF files and section for Word files: any other file refuses them and says what to
 *  use instead. */
export function refuseOtherParts(req: ReadRequest): ReaderRefusal | null {
  const wrong: string[] = [];
  if (req.pages !== undefined) wrong.push("pages is only for PDF files");
  if (req.section !== undefined) wrong.push("section is only for Word files");
  if (wrong.length === 0) return null;
  return {
    error: `${wrong.join(" and ")}: read this file with offset and limit, or search it with find.`,
  };
}

/** Notes for `notice`, each on its own line, the empty ones left out. */
export function joinNotes(...notes: string[]): string {
  return notes.filter((note) => note !== "").join("\n");
}

/** A request's number as a whole number; `fallback` when it is absent or not a number. */
function int(n: number | undefined, fallback: number): number {
  return n === undefined || Number.isNaN(n) ? fallback : Math.floor(n);
}

function noun(n: number, unit: LineUnit): string {
  return n === 1 ? unit.slice(0, -1) : unit;
}
