// What the usage record of a read_file call keeps: the facts of a read, and none of what was read.
//
// Every tool call is recorded with what it sent and what came back, each cut to 2,000 characters
// (api/agentEvents.ts recordToolCall), and the record is kept with the person's account. The privacy
// documents say such a record can hold file names and folder paths on the computer; they do not say it
// holds the text of a file the agent reads. So the record of a read_file call keeps the facts of the read:
// what kind of thing was read, where it came from, how big it is, which part and how much was shown, and
// whether a cap or a clip ended it. It keeps none of the document's words: not its text, outline or notes,
// not a line a find matched, not a heading, not a folder's entries, and not the words a request searched
// for or named a section by (when they match, they are the document's words). The path stays: the privacy
// documents name paths.
//
// recordToolCall asks this of every call named read_file, so a call from the in-app agent and one from a
// program over MCP are cut alike. It never throws: what it cannot make sense of, it does not keep.
import type { FileKind, ReadSource } from "./readFile";
import type { ReaderAnswer } from "./types";

/** What stands in a record where words were cut. */
export const CUT = "…";

/** The words a reply's closed fields may hold; anything else is not kept. The compiler holds each table to
 *  its type, so a new kind or source cannot be left out of it. */
const KINDS = {
  text: true,
  markdown: true,
  json: true,
  csv: true,
  log: true,
  subtitles: true,
  pdf: true,
  docx: true,
  folder: true,
  chat: true,
} satisfies Record<FileKind | "folder" | "chat", true>;
const SOURCES = {
  output_ref: true,
  project: true,
  path: true,
  attachment: true,
  library: true,
  chat: true,
} satisfies Record<ReadSource, true>;
const CAPS = { lines: true, tokens: true, pages: true } satisfies Record<
  NonNullable<ReaderAnswer["capped"]>,
  true
>;

/** Every kind and every source a record can name. */
export const RECORDED_KINDS: readonly string[] = Object.keys(KINDS);
export const RECORDED_SOURCES: readonly string[] = Object.keys(SOURCES);

/** The reply's numbers a record keeps, in the reply's order. */
const COUNTS = [
  "total_lines",
  "total_pages",
  "total_cues",
  "total_sections",
  "total_entries",
  "chars",
  "tokens",
] as const;

/** The readers' own words for what was shown ("lines 1-2,000 of 5,412", "3 matches for … in 40 pages",
 *  "section 4 … (lines 120-188 of 400)"). A recorded `shown` keeps these and numbers, and nothing else. */
const SHOWN_WORDS = new Set([
  "all",
  "chat",
  "cue",
  "cues",
  "document",
  "empty",
  "entries",
  "file",
  "files",
  "first",
  "for",
  "has",
  "in",
  "is",
  "its",
  "line",
  "lines",
  "match",
  "matches",
  "no",
  "of",
  "only",
  "outline",
  "page",
  "pages",
  "searched",
  "section",
  "sections",
  "the",
  "to",
  "whole",
  "with",
]);
/** A count ("5,412"), a range ("1-2,000"), a section's number ("4.2") or a time ("00:01:30,500"). */
const NUMBERISH = /^\d[\d,.:-]*$/;
/** A page list ("3", "1-5", "2, 4-6") and a section's number ("4", "4.2", "section 4"): numbers, not words. */
const PAGE_LIST = /^[\d\s,-]*$/;
const SECTION_NUMBER = /^\s*(?:section\s*|§\s*)?\d+(?:\.\d+)*\s*$/i;
const WHOLE_NUMBER = /^\s*\d+\s*$/;

/** The parts of a tool call a record is made of. */
export interface RecordedCall {
  args?: unknown;
  result?: unknown;
  error?: string;
}

/** The record of one read_file call: the arguments with the request's words cut (the path stays), the
 *  reply's facts only, and the error with the request's words and anything quoted cut. */
export function readFileRecord(call: RecordedCall): RecordedCall {
  try {
    const { args, words } = keptArgs(call.args);
    const forms = echoes(words);
    return {
      args,
      result: keptResult(call.result, forms, args !== undefined),
      error: keptError(call.error ?? "", forms, args !== undefined),
    };
  } catch {
    return { error: "" };
  }
}

/** The arguments as sent (an object, or the JSON text a trace keeps), with every value that can be the
 *  document's words cut, and those words, so the reply and the error can be cut of them too. */
function keptArgs(args: unknown): { args?: Record<string, unknown>; words: string[] } {
  const words: string[] = [];
  const object = typeof args === "string" ? parsed(args) : args;
  if (object === null || typeof object !== "object" || Array.isArray(object)) return { words };
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(object as Record<string, unknown>)) {
    if (value === null) {
      out[key] = null;
      continue;
    }
    const text = typeof value === "string" ? value : null;
    const onlyNumbers =
      typeof value === "number" ||
      (text !== null &&
        (key === "pages"
          ? PAGE_LIST.test(text)
          : key === "section"
            ? SECTION_NUMBER.test(text)
            : WHOLE_NUMBER.test(text)));
    if (key === "path" && text !== null) out[key] = text;
    else if (
      (key === "offset" || key === "limit" || key === "pages" || key === "section") &&
      onlyNumbers
    )
      out[key] = value;
    else {
      if (text !== null && (key === "find" || key === "pages" || key === "section"))
        words.push(text);
      out[key] = CUT;
    }
  }
  return { args: out, words };
}

function parsed(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** Every way a request's words come back in a reply or an error: in quotes as written, as JSON, and a
 *  /pattern/'s own text between its slashes (how a find describes itself, and how a bad pattern's error
 *  names it). The longest first, so a shorter one cannot break a longer one up. */
function echoes(words: readonly string[]): string[] {
  const out = new Set<string>();
  for (const word of words) {
    if (word === "") continue;
    out.add(JSON.stringify(word));
    out.add(`"${word}"`);
    const last = word.lastIndexOf("/");
    if (word.startsWith("/") && last > 1) out.add(word.slice(0, last + 1));
  }
  return [...out].sort((a, b) => b.length - a.length);
}

function cutEchoes(text: string, forms: readonly string[]): string {
  let out = text;
  for (const form of forms) out = out.split(form).join(CUT);
  return out;
}

/** From the first `mark` to the last, or to the end when there is only one: a Word heading is quoted
 *  as written, so a quote inside it cannot end the cut early. */
function cutBetween(text: string, mark: string): string {
  const first = text.indexOf(mark);
  if (first < 0) return text;
  const last = text.lastIndexOf(mark);
  return text.slice(0, first) + CUT + (last > first ? text.slice(last + 1) : "");
}

/** `shown` with the request's words, anything quoted (a heading) and anything between slashes (a pattern)
 *  cut, then every word that is not the readers' own cut as well. */
function keptShown(shown: string, forms: readonly string[]): string {
  const cut = cutBetween(cutBetween(cutEchoes(shown, forms), '"'), "/");
  return cut
    .split(" ")
    .map((token) => {
      const [, lead, core, tail] = /^(\(*)(.*?)([),.]*)$/.exec(token) ?? ["", "", token, ""];
      const ours = core === "" || core === CUT || NUMBERISH.test(core) || SHOWN_WORDS.has(core);
      return ours ? token : `${lead}${CUT}${tail}`;
    })
    .join(" ")
    .replace(/…(?: …)+/g, CUT);
}

/** An error with the request's words and every quoted span cut: the sentence says what went wrong,
 *  never what was asked for. Arguments that could not be read back leave those words unknown: then
 *  everything from the first quote to the last goes, and everything between slashes (a pattern, and a
 *  path's folders with it). */
function keptError(error: string, forms: readonly string[], known: boolean): string {
  const echoed = cutEchoes(error, forms);
  if (!known) return cutBetween(cutBetween(echoed, '"'), "/");
  const spans = echoed.replace(/"(?:[^"\\]|\\.)*"/g, CUT);
  const lone = spans.indexOf('"');
  return lone < 0 ? spans : spans.slice(0, lone) + CUT;
}

const isCount = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const listed = (table: Record<string, boolean>, v: unknown): v is string =>
  typeof v === "string" && Object.hasOwn(table, v) && table[v] === true;

/** The reply's facts, in the reply's order; a failure keeps whether it worked and its error. */
function keptResult(
  result: unknown,
  forms: readonly string[],
  known: boolean,
): Record<string, unknown> | undefined {
  if (result === null || typeof result !== "object" || Array.isArray(result)) return undefined;
  const r = result as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  if (typeof r.ok === "boolean") out.ok = r.ok;
  if (r.ok !== true) {
    if (typeof r.error === "string") out.error = keptError(r.error, forms, known);
    return out;
  }
  if (listed(KINDS, r.kind)) out.kind = r.kind;
  if (listed(SOURCES, r.source)) out.source = r.source;
  if (typeof r.shown === "string") out.shown = keptShown(r.shown, forms);
  for (const key of COUNTS) if (isCount(r[key])) out[key] = r[key];
  if (listed(CAPS, r.capped)) out.capped = r.capped;
  if (isCount(r.clipped_lines)) out.clipped_lines = r.clipped_lines;
  if (isCount(r.matches)) out.matches = r.matches;
  if (r.more_matches === true) out.more_matches = true;
  return out;
}
