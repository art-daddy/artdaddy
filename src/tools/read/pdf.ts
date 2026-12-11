// The PDF reader: one read_file call on a PDF. A PDF is read by pages ("3", "1-5", "2, 4-6", at
// most 20 a call), searched with `find`, or, when it runs past ten pages and no pages are asked
// for, answered with its page count and its bookmarks, so the model can choose what to read.
// pdf.js does the reading (pdfjs.ts loads it the first time a PDF is read). Every call opens its
// own copy of the document and destroys it before it answers.
import type { PDFDocumentLoadingTask, PDFDocumentProxy } from "pdfjs-dist/legacy/build/pdf.mjs";

import { STOPPED_ERROR } from "../../lib/stopped";
import {
  MAX_FIND_MATCHES,
  MAX_LINE_CHARS,
  MAX_TOKENS,
  PDF_MAX_PAGES_PER_CALL,
  PDF_PAGES_REQUIRED_OVER,
  PDF_WHOLE_MAX_BYTES,
  PDF_WHOLE_MAX_PAGES,
  count,
} from "./limits";
import { clipLine, parseFind, type LineTest } from "./lines";
import { loadPdfjs, type Pdfjs } from "./pdfjs";
import type { OutlineEntry, ReadRequest, ReaderAnswer, ReaderRefusal, ReaderResult } from "./types";

export interface PdfFacts {
  pages: number;
  outline: OutlineEntry[];
  title?: string;
}

/** The most bookmarks the outline of a long PDF lists. */
const OUTLINE_MAX = 200;
/** Bookmarks deeper than this are indented no further, so a runaway outline cannot fill a line
 *  with indentation. */
const INDENT_MAX = 8;
/** Two pieces of text on one line with a gap between them wider than this share of their height
 *  are two words: pdf.js's own measure of a space (0.102 of the font size). */
const SPACE_GAP = 0.1;
const TOKEN_STOP = ` (stopped at about ${count(MAX_TOKENS)} tokens)`;
const PAGE_EXAMPLES = `"3", "1-5" or "2, 4-6"`;
const SCANNED =
  "None of these pages has any text: this PDF looks scanned (pictures of pages), and read_file " +
  "reads text only.";

/** How every PDF is opened. Nothing in it is run as code, no font is installed or looked up on the
 *  system (only text is read, and text needs no font file), damage is read around rather than
 *  refused, and pdf.js writes no warnings of its own to the console (verbosity 0: errors only). */
const OPEN = {
  isEvalSupported: false,
  useSystemFonts: false,
  disableFontFace: true,
  stopAtErrors: false,
  verbosity: 0,
} as const;

/** Page count, bookmarks (each with the page it points at, when it says) and the title, without
 *  reading any page's text. */
export async function pdfFacts(
  bytes: Uint8Array,
  opts: { signal?: AbortSignal } = {},
): Promise<PdfFacts | ReaderRefusal> {
  const { signal } = opts;
  return withPdf<PdfFacts>(bytes, signal, async (doc) => {
    const { entries } = await readOutline(doc, Infinity, signal);
    const title = await readTitle(doc, signal);
    const facts: PdfFacts = { pages: doc.numPages, outline: entries };
    if (title !== undefined) facts.title = title;
    return facts;
  });
}

/** The text of the pages asked for (1-indexed), each page's lines joined with "\n" ("" for a page
 *  with no text). */
export async function pdfPageTexts(
  bytes: Uint8Array,
  pages: number[],
  opts: { signal?: AbortSignal } = {},
): Promise<string[] | ReaderRefusal> {
  const { signal } = opts;
  return withPdf<string[]>(bytes, signal, async (doc) => {
    const total = doc.numPages;
    const missing = pages.find((n) => !Number.isInteger(n) || n < 1 || n > total);
    if (missing !== undefined) {
      return {
        error: `there is no page ${missing}: this PDF has ${pagesNoun(total)}. ${useFrom(total)}`,
      };
    }
    const texts = new Map<number, string>();
    for (const n of pages) {
      if (texts.has(n)) continue;
      const read = await readPage(doc, n, signal);
      if ("failed" in read) return damaged(n, read.failed);
      texts.set(n, read.lines.join("\n"));
    }
    return pages.map((n) => texts.get(n) ?? "");
  });
}

/** One read_file call on a PDF. */
export async function readPdf(
  bytes: Uint8Array,
  req: ReadRequest,
  opts: { signal?: AbortSignal } = {},
): Promise<ReaderResult> {
  const wrong = refuseLineParts(req);
  if (wrong !== null) return wrong;
  const parsed = req.find === undefined ? null : parseFind(req.find);
  if (parsed !== null && "error" in parsed) return { error: parsed.error };
  const test: LineTest | null = parsed;
  const { signal } = opts;
  return withPdf<ReaderAnswer>(bytes, signal, (doc) =>
    answer(doc, req, test, bytes.byteLength, signal),
  );
}

/** "3", "1-5", "2, 4-6": the pages, in the order written, each once; refused past `total`, below
 *  1, reversed ranges, garbage, or more than `max` pages. */
export function parsePages(
  spec: string,
  total: number,
  max: number,
): { pages: number[] } | { error: string } {
  const parts = spec
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part !== "");
  if (parts.length === 0) {
    return { error: `pages is empty: give page numbers such as ${PAGE_EXAMPLES}.` };
  }
  const pages: number[] = [];
  const seen = new Set<number>();
  for (const part of parts) {
    const m = /^(\d+)(?:\s*[-\u2013]\s*(\d+))?$/.exec(part);
    if (m === null) {
      return {
        error: `pages ${quote(spec)} is not a list of pages: write it as ${PAGE_EXAMPLES}.`,
      };
    }
    const from = Number(m[1]);
    const to = m[2] === undefined ? from : Number(m[2]);
    if (from < 1 || to < 1) {
      const upTo = total > 0 ? ` to ${total}` : "";
      return { error: `there is no page 0: pages are numbered from 1${upTo}.` };
    }
    if (to < from) {
      return {
        error: `pages "${part}" runs backwards: write the first page first, as "${to}-${from}".`,
      };
    }
    if (to > total) {
      const page = (m[2] ?? m[1]).replace(/^0+/, "");
      return {
        error: `page ${page} is past the end: this PDF has ${pagesNoun(total)}. ${useFrom(total)}`,
      };
    }
    if (to - from + 1 > max) {
      // A range is measured before it is spelled out: "1-999999999" must not become an array.
      const first = [...pages];
      for (let n = from; n <= to && first.length < max; n++) if (!seen.has(n)) first.push(n);
      return tooMany(spec, max, first);
    }
    for (let n = from; n <= to; n++) {
      if (seen.has(n)) continue;
      seen.add(n);
      pages.push(n);
    }
    if (pages.length > max) return tooMany(spec, max, pages.slice(0, max));
  }
  return { pages };
}

// ---- Opening a PDF ------------------------------------------------------------------------------

/** Thrown inside a read when its signal aborts; the read answers STOPPED_ERROR. */
class Stopped extends Error {}

function stopped(): ReaderRefusal {
  return { error: STOPPED_ERROR };
}

function stopIfAsked(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new Stopped();
}

/** `promise`, or Stopped as soon as `signal` aborts. pdf.js leaves a request unanswered when its
 *  document is destroyed under it, so a read must not wait on one after a Stop. */
function until<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (signal === undefined) return promise;
  return new Promise<T>((resolve, reject) => {
    const stop = (): void => reject(new Stopped());
    if (signal.aborted) stop();
    else signal.addEventListener("abort", stop, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", stop);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", stop);
        reject(error);
      },
    );
  });
}

/** What `promise` gives, or null when it fails. A Stop still ends the read. */
async function orNull<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T | null> {
  try {
    return await until(promise, signal);
  } catch (e) {
    if (e instanceof Stopped) throw e;
    return null;
  }
}

/** The reads under way, one after another. pdf.js 5.4 keeps one page count for all the documents
 *  it has open (its PagesMapper) and checks every getPage against it, so a PDF opened while
 *  another is being read could make that one refuse pages it has. */
let turn: Promise<unknown> = Promise.resolve();

function inTurn<T>(work: () => Promise<T>): Promise<T> {
  const run = turn.then(work);
  turn = run.catch(() => undefined);
  return run;
}

/** Opens `bytes` in its turn, hands the document to `use`, and destroys it whatever happens. */
async function withPdf<T>(
  bytes: Uint8Array,
  signal: AbortSignal | undefined,
  use: (doc: PDFDocumentProxy) => Promise<T | ReaderRefusal>,
): Promise<T | ReaderRefusal> {
  try {
    return await until(
      inTurn(() => open(bytes, signal, use)),
      signal,
    );
  } catch (e) {
    // `open` answers everything itself; what is caught here is a Stop while the read waited.
    return e instanceof Stopped ? stopped() : unreadable(e);
  }
}

/** A file that does not open, and anything `use` throws, is answered as a refusal. */
async function open<T>(
  bytes: Uint8Array,
  signal: AbortSignal | undefined,
  use: (doc: PDFDocumentProxy) => Promise<T | ReaderRefusal>,
): Promise<T | ReaderRefusal> {
  if (signal?.aborted) return stopped();
  let pdfjs: Pdfjs;
  try {
    pdfjs = await loadPdfjs();
  } catch (e) {
    return { error: `the PDF reader could not be loaded (${reason(e)}). Try the read again.` };
  }
  let task = null as PDFDocumentLoadingTask | null;
  try {
    stopIfAsked(signal);
    // A copy: pdf.js hands the array it is given over to its worker, which leaves that one empty.
    task = pdfjs.getDocument({ ...OPEN, data: new Uint8Array(bytes) });
    const doc = await until(task.promise, signal);
    return await use(doc);
  } catch (e) {
    return e instanceof Stopped ? stopped() : unreadable(e);
  } finally {
    await task?.destroy().catch(() => undefined);
  }
}

/** The refusal for a PDF that did not open: locked by a password, or not readable as a PDF. */
function unreadable(e: unknown): ReaderRefusal {
  // pdf.js 5.4 does not export PasswordException; the error it rejects with carries the name.
  const name = typeof e === "object" && e !== null ? (e as { name?: unknown }).name : undefined;
  if (name === "PasswordException") {
    return {
      error:
        "this PDF is protected by a password, so read_file cannot open it. Ask for a copy saved " +
        "without the password.",
    };
  }
  return {
    error:
      `could not be read as a PDF: ${reason(e)}. It may be damaged or not a PDF at all; ask for ` +
      "another copy.",
  };
}

/** The refusal when no page asked for could be read. */
function damaged(page: number, why: string): ReaderRefusal {
  return {
    error:
      `could not be read as a PDF: page ${page}: ${why}. It may be damaged; ask for another ` +
      "copy.",
  };
}

/** An error's message on one line, without its closing full stop, kept short. */
function reason(e: unknown): string {
  const message =
    typeof e === "object" && e !== null && typeof (e as { message?: unknown }).message === "string"
      ? (e as { message: string }).message
      : String(e);
  const line = squash(message).replace(/\.+$/, "");
  if (line === "") return "unknown error";
  return line.length > 200 ? `${line.slice(0, 200)}...` : line;
}

/** `text` on one line: each run of spaces, line breaks and control characters one space, none at
 *  either end. */
function squash(text: string): string {
  return text.replace(/[\s\p{Cc}]+/gu, " ").trim();
}

// ---- What a call asks for -----------------------------------------------------------------------

/** offset, limit and section belong to other kinds of file: a PDF refuses them and says how it is
 *  read instead. */
function refuseLineParts(req: ReadRequest): ReaderRefusal | null {
  const given = [
    req.offset === undefined ? "" : "offset",
    req.limit === undefined ? "" : "limit",
    req.section === undefined ? "" : "section",
  ].filter((name) => name !== "");
  if (given.length === 0) return null;
  const names =
    given.length === 1
      ? given[0]
      : `${given.slice(0, -1).join(", ")} and ${given[given.length - 1]}`;
  return {
    error:
      `${names} ${given.length === 1 ? "is" : "are"} not for PDF files: read a PDF by pages ` +
      `(e.g. pages="1-5", at most ${PDF_MAX_PAGES_PER_CALL} a call) and search it with find.`,
  };
}

/** A call on an open PDF, by what it asks for: pages, a search, or (neither) the whole file. */
async function answer(
  doc: PDFDocumentProxy,
  req: ReadRequest,
  test: LineTest | null,
  size: number,
  signal: AbortSignal | undefined,
): Promise<ReaderResult> {
  const total = doc.numPages;
  if (total < 1) {
    return { shown: "the file has no pages", totals: { pages: 0 }, content: "", notice: "" };
  }
  if (req.pages !== undefined) {
    const max = test === null ? PDF_MAX_PAGES_PER_CALL : PDF_WHOLE_MAX_PAGES;
    const asked = parsePages(req.pages, total, max);
    if ("error" in asked) return asked;
    return test === null
      ? showPages(doc, asked.pages, false, signal)
      : findInPages(doc, asked.pages, test, false, signal);
  }
  if (test !== null) {
    if (total > PDF_WHOLE_MAX_PAGES || size > PDF_WHOLE_MAX_BYTES) {
      return tooBigToSearch(total, size);
    }
    return findInPages(doc, range(1, total), test, true, signal);
  }
  if (total > PDF_PAGES_REQUIRED_OVER) return outlineOnly(doc, size, signal);
  return showPages(doc, range(1, total), true, signal);
}

function tooBigToSearch(total: number, bytes: number): ReaderRefusal {
  const most = `${PDF_WHOLE_MAX_PAGES} pages and ${megabytes(PDF_WHOLE_MAX_BYTES)}`;
  return {
    error:
      `this PDF is too large to search whole (${pagesNoun(total)}, ${megabytes(bytes)}; a search ` +
      `without pages covers at most ${most}). Pass pages to search part of it, at most ` +
      `${PDF_WHOLE_MAX_PAGES} pages a search, e.g. ` +
      `pages="1-${Math.min(total, PDF_WHOLE_MAX_PAGES)}".`,
  };
}

// ---- Reading pages ------------------------------------------------------------------------------

/** A page's text as lines, or why it could not be read. */
type PageRead = { lines: string[] } | { failed: string };

async function readPage(
  doc: PDFDocumentProxy,
  n: number,
  signal: AbortSignal | undefined,
): Promise<PageRead> {
  stopIfAsked(signal);
  try {
    const page = await until(doc.getPage(n), signal);
    try {
      const content = await until(page.getTextContent(), signal);
      return { lines: textLines(content.items) };
    } finally {
      page.cleanup();
    }
  } catch (e) {
    if (e instanceof Stopped) throw e;
    return { failed: reason(e) };
  }
}

/**
 * The pages `asked`, each under its [Page n] header, as many as fit in about MAX_TOKENS: the page
 * that would pass that is left for the next call, or, when it is the first, cut between lines.
 * `whole` when `asked` is every page of the file.
 */
async function showPages(
  doc: PDFDocumentProxy,
  asked: readonly number[],
  whole: boolean,
  signal: AbortSignal | undefined,
): Promise<ReaderResult> {
  const total = doc.numPages;
  const blocks: string[] = [];
  const shown: number[] = [];
  const failed: { page: number; why: string }[] = [];
  let sum = tally("");
  let clipped = 0;
  let blank = 0;
  let cut: { page: number; taken: number; of: number } | null = null;
  for (const n of asked) {
    const read = await readPage(doc, n, signal);
    const lines: { text: string; clipped: boolean }[] =
      "lines" in read ? read.lines.map((line) => clipLine(line)) : [];
    const block =
      "failed" in read
        ? `[Page ${n}: could not be read (${read.failed})]`
        : lines.length === 0
          ? `[Page ${n}: no text on this page; it may be a scanned picture]`
          : [`[Page ${n}]`, ...lines.map((line) => line.text)].join("\n");
    const grown = tally(block, tally(blocks.length === 0 ? "" : "\n\n", sum));
    if (tokens(grown) > MAX_TOKENS) {
      if (blocks.length === 0) {
        // The first page alone passes the cap: it is shown up to the line that would pass it.
        const part = firstLines(`[Page ${n}]`, lines);
        blocks.push(part.text);
        shown.push(n);
        clipped += part.clipped;
        cut = { page: n, taken: part.taken, of: lines.length };
      }
      break;
    }
    blocks.push(block);
    shown.push(n);
    sum = grown;
    clipped += lines.filter((line) => line.clipped).length;
    if ("failed" in read) failed.push({ page: n, why: read.failed });
    else if (lines.length === 0) blank++;
  }
  if (failed.length > 0 && failed.length === asked.length) {
    return damaged(failed[0].page, failed[0].why);
  }
  const rest = asked.slice(shown.length);
  const said: string[] = [];
  if (cut !== null) {
    said.push(
      `Showing the first ${count(cut.taken)} of ${count(cut.of)} lines of page ${cut.page}` +
        `${TOKEN_STOP}.`,
      `Use find with pages="${cut.page}" to search the rest of that page.`,
    );
  } else if (rest.length > 0) {
    said.push(`Showing ${pagesWords(shown, total)}${TOKEN_STOP}.`);
  }
  if (rest.length > 0) {
    said.push(`Use pages="${pageList(rest)}" for the rest of what you asked for.`);
  }
  if (clipped > 0) said.push(cutNote(clipped));
  if (blank === asked.length) said.push(SCANNED);
  const ofLines = cut === null ? "" : `, its first ${count(cut.taken)} of ${count(cut.of)} lines`;
  const what =
    cut !== null
      ? `page ${cut.page} of ${count(total)}${ofLines}`
      : whole && rest.length === 0
        ? `the whole file (${pagesNoun(total)})`
        : pagesWords(shown, total);
  return {
    shown: what,
    totals: { pages: total },
    content: blocks.join("\n\n"),
    notice: said.length === 0 ? "" : `[${said.join(" ")}]`,
    capped: cut !== null || rest.length > 0 ? "tokens" : null,
    clipped_lines: clipped,
  };
}

/** `head`, then as many of `lines` as fit with it in about MAX_TOKENS (the first always). */
function firstLines(
  head: string,
  lines: readonly { text: string; clipped: boolean }[],
): { text: string; taken: number; clipped: number } {
  const kept = [head];
  let sum = tally(head);
  let clipped = 0;
  for (const line of lines) {
    const grown = tally(line.text, tally("\n", sum));
    if (kept.length > 1 && tokens(grown) > MAX_TOKENS) break;
    kept.push(line.text);
    sum = grown;
    if (line.clipped) clipped++;
  }
  return { text: kept.join("\n"), taken: kept.length - 1, clipped };
}

/**
 * The lines of the pages `asked` that `test` matches, in page order, each `p.<page>\t<line>`: the
 * first MAX_FIND_MATCHES, as many as fit in about MAX_TOKENS. `whole` when `asked` is every page
 * of the file.
 */
async function findInPages(
  doc: PDFDocumentProxy,
  asked: readonly number[],
  test: LineTest,
  whole: boolean,
  signal: AbortSignal | undefined,
): Promise<ReaderResult> {
  const total = doc.numPages;
  const kept: { page: number; text: string; clipped: boolean }[] = [];
  const failed: { page: number; why: string }[] = [];
  let matches = 0;
  let next: number | null = null; // the page of the first match past MAX_FIND_MATCHES
  let blank = 0;
  for (const n of asked) {
    const read = await readPage(doc, n, signal);
    if ("failed" in read) {
      failed.push({ page: n, why: read.failed });
      continue;
    }
    if (read.lines.length === 0) blank++;
    for (const line of read.lines) {
      if (!test.test(line)) continue;
      matches++;
      if (kept.length < MAX_FIND_MATCHES) kept.push({ page: n, ...clipLine(line) });
      else next ??= n;
    }
  }
  if (failed.length > 0 && failed.length === asked.length) {
    return damaged(failed[0].page, failed[0].why);
  }
  const rows: string[] = [];
  let sum = tally("");
  let clipped = 0;
  for (const match of kept) {
    const row = `p.${match.page}\t${match.text}`;
    const grown = tally(row, tally(rows.length === 0 ? "" : "\n", sum));
    if (rows.length > 0 && tokens(grown) > MAX_TOKENS) break;
    rows.push(row);
    sum = grown;
    if (match.clipped) clipped++;
  }
  const listed = rows.length;
  const full = listed < kept.length;
  const said: string[] = [];
  if (listed < matches) {
    said.push(
      `Listed the first ${count(listed)} of ${count(matches)} matches${full ? TOKEN_STOP : ""}.`,
    );
    const from = full ? kept[listed].page : next;
    said.push(
      from !== null && from !== kept[listed - 1].page
        ? `Use pages="${pageList(asked.slice(asked.indexOf(from)))}" to list the matches from ` +
            `page ${from} on, or narrow the search.`
        : "Narrow the search to list the rest.",
    );
  }
  if (clipped > 0) said.push(cutNote(clipped));
  if (failed.length > 0) {
    const one = failed.length === 1;
    const which = `${one ? "Page" : "Pages"} ${pageList(failed.map((f) => f.page))}`;
    said.push(`${which} could not be read and ${one ? "was" : "were"} not searched.`);
  }
  if (blank === asked.length - failed.length) said.push(SCANNED);
  const scope = whole ? pagesNoun(total) : pagesWords(asked, total);
  const found =
    matches === 0 ? "no match" : matches === 1 ? "1 match" : `${count(matches)} matches`;
  return {
    shown: `${found} for ${test.describe} in ${scope}`,
    totals: { pages: total },
    content: rows.join("\n"),
    notice: said.length === 0 ? "" : `[${said.join(" ")}]`,
    capped: full ? "tokens" : null,
    clipped_lines: clipped,
    matches: listed,
    more_matches: listed < matches,
  };
}

// ---- A page's text ------------------------------------------------------------------------------

/** A piece of text pdf.js found on a page: a TextItem (a marked-content item has no `str`). */
interface Piece {
  str: string;
  dir: string;
  transform: number[];
  width: number;
  height: number;
  hasEOL: boolean;
}

function isPiece(item: unknown): item is Piece {
  if (typeof item !== "object" || item === null) return false;
  const piece = item as Partial<Piece>;
  return (
    typeof piece.str === "string" && Array.isArray(piece.transform) && piece.transform.length >= 6
  );
}

/** Where `next` starts, from the start of `last`: along `last`'s baseline and across it. Null for
 *  vertical text, or a matrix that runs no way. */
function offset(last: Piece, next: Piece): { along: number; across: number } | null {
  if (last.dir === "ttb" || next.dir === "ttb") return null;
  const [a, b, , , x, y] = last.transform.map(Number);
  const scale = Math.hypot(a, b);
  if (!(scale > 0)) return null;
  const [ux, uy] = [a / scale, b / scale];
  const dx = Number(next.transform[4]) - x;
  const dy = Number(next.transform[5]) - y;
  return { along: dx * ux + dy * uy, across: dy * ux - dx * uy };
}

/**
 * A page's text as lines, from pdf.js's pieces in the order it gives them: a line ends where a
 * piece says so (hasEOL) or where the next one's baseline moves by more than half the text's
 * height; on one line, a space goes between two pieces with a visible gap between them, unless
 * one of them has it already. Runs of spaces are one space, lines are trimmed, and empty lines at
 * the page's start and end are dropped.
 */
function textLines(items: readonly unknown[]): string[] {
  const lines: string[] = [];
  let line = "";
  let last: Piece | null = null; // the last piece with text on this line
  let ended = false; // the last piece ended its line
  for (const item of items) {
    if (!isPiece(item)) continue;
    if (/\S/.test(item.str)) {
      if (last !== null) {
        const at = offset(last, item);
        const height = Math.max(last.height, item.height);
        if (ended || (at !== null && Math.abs(at.across) > height / 2)) {
          lines.push(line);
          line = "";
        } else if (at !== null && !/\s$/.test(line) && !/^\s/.test(item.str)) {
          // The gap after `last`, or before it for text that runs right to left.
          const gap = Math.max(at.along - Math.abs(last.width), -(at.along + Math.abs(item.width)));
          if (gap > SPACE_GAP * height) line += " ";
        }
      }
      line += item.str;
      last = item;
      ended = false;
    } else if (!ended) {
      line += item.str;
    }
    if (item.hasEOL) ended = true;
  }
  lines.push(line);
  const tidy = lines.flatMap((text) => text.split(/\r\n|\n|\r/)).map((text) => squash(text));
  let start = 0;
  let end = tidy.length;
  while (start < end && tidy[start] === "") start++;
  while (end > start && tidy[end - 1] === "") end--;
  return tidy.slice(start, end);
}

// ---- Bookmarks and the title --------------------------------------------------------------------

/**
 * A long PDF read with neither pages nor find: no page's text, but its title, its page count and
 * its bookmarks with their pages, to choose what to read from.
 */
async function outlineOnly(
  doc: PDFDocumentProxy,
  size: number,
  signal: AbortSignal | undefined,
): Promise<ReaderAnswer> {
  const total = doc.numPages;
  const outline = await readOutline(doc, OUTLINE_MAX, signal);
  const title = await readTitle(doc, signal);
  const rows: string[] = [];
  if (title !== undefined) rows.push(clipLine(`Title: ${title}`).text);
  const marks = outline.entries.length === 0 ? "It has no bookmarks." : "Bookmarks:";
  rows.push(`${pagesNoun(total)}. ${marks}`);
  let sum = tally(rows.join("\n"));
  let listed = 0;
  for (const entry of outline.entries) {
    const indent = "  ".repeat(Math.min(entry.level - 1, INDENT_MAX));
    const page = typeof entry.page === "number" ? ` (p.${entry.page})` : "";
    const row = clipLine(`${indent}${entry.title}${page}`).text;
    const grown = tally(row, tally("\n", sum));
    if (tokens(grown) > MAX_TOKENS) break;
    rows.push(row);
    sum = grown;
    listed++;
  }
  const search =
    total <= PDF_WHOLE_MAX_PAGES && size <= PDF_WHOLE_MAX_BYTES
      ? "or search the whole PDF with find"
      : `or search it with find and pages, at most ${PDF_WHOLE_MAX_PAGES} pages a search ` +
        `(e.g. pages="1-${Math.min(total, PDF_WHOLE_MAX_PAGES)}")`;
  const said = [
    `A PDF of more than ${PDF_PAGES_REQUIRED_OVER} pages is read by pages: pass pages, at most ` +
      `${PDF_MAX_PAGES_PER_CALL} a call (e.g. pages="1-5"), ${search}.`,
  ];
  if (listed < outline.total) {
    said.push(`Listed the first ${count(listed)} of ${count(outline.total)} bookmarks.`);
  }
  return {
    shown: `outline only (${pagesNoun(total)})`,
    totals: { pages: total },
    content: rows.join("\n"),
    notice: `[${said.join(" ")}]`,
    capped: "pages",
  };
}

/** A bookmark as pdf.js gives it, before its destination is resolved. */
interface Mark {
  title: string;
  level: number;
  dest: unknown;
}

/** The first `limit` bookmarks of pdf.js's outline tree, depth first (level 1 at the top), and how
 *  many there are in all. A stack rather than recursion: an outline nests as deep as it likes. */
function flatten(tree: unknown, limit: number): { marks: Mark[]; total: number } {
  const marks: Mark[] = [];
  let total = 0;
  const stack: { nodes: readonly unknown[]; at: number; level: number }[] = [];
  if (Array.isArray(tree)) stack.push({ nodes: tree, at: 0, level: 1 });
  while (stack.length > 0) {
    const top = stack[stack.length - 1];
    if (top.at >= top.nodes.length) {
      stack.pop();
      continue;
    }
    const node: unknown = top.nodes[top.at++];
    if (typeof node !== "object" || node === null) continue;
    const { title, dest, items } = node as { title?: unknown; dest?: unknown; items?: unknown };
    total++;
    if (marks.length < limit) {
      const name = squash(typeof title === "string" ? title : "");
      marks.push({ title: name === "" ? "(untitled)" : name, level: top.level, dest });
    }
    if (Array.isArray(items) && items.length > 0) {
      stack.push({ nodes: items, at: 0, level: top.level + 1 });
    }
  }
  return { marks, total };
}

/** Where the destinations a read has resolved lead, so pdf.js is asked about each one once. */
interface Destinations {
  named: Map<string, unknown>;
  refs: Map<string, number | null>;
}

/** The first `limit` bookmarks, each with the page it points at, and how many there are in all. */
async function readOutline(
  doc: PDFDocumentProxy,
  limit: number,
  signal: AbortSignal | undefined,
): Promise<{ entries: OutlineEntry[]; total: number }> {
  const { marks, total } = flatten(await orNull(doc.getOutline(), signal), limit);
  const known: Destinations = { named: new Map(), refs: new Map() };
  const entries: OutlineEntry[] = [];
  for (const mark of marks) {
    const page = await pageOf(doc, mark.dest, known, signal);
    entries.push({ title: mark.title, level: mark.level, page });
  }
  return { entries, total };
}

/** The page (1-indexed) a destination points at. A named destination is looked up first; an
 *  explicit one starts with a page reference (or, from some writers, a page index). Null when it
 *  leads to no page of this file. */
async function pageOf(
  doc: PDFDocumentProxy,
  dest: unknown,
  known: Destinations,
  signal: AbortSignal | undefined,
): Promise<number | null> {
  let explicit = dest;
  if (typeof dest === "string") {
    if (!known.named.has(dest)) {
      known.named.set(dest, await orNull(doc.getDestination(dest), signal));
    }
    explicit = known.named.get(dest);
  }
  if (!Array.isArray(explicit) || explicit.length === 0) return null;
  const target: unknown = explicit[0];
  let index: number | null = null;
  if (typeof target === "number" && Number.isInteger(target)) {
    index = target;
  } else if (isRef(target)) {
    const key = `${target.num}R${target.gen}`;
    if (!known.refs.has(key)) known.refs.set(key, await orNull(doc.getPageIndex(target), signal));
    index = known.refs.get(key) ?? null;
  }
  if (index === null) return null;
  const page = index + 1;
  return page >= 1 && page <= doc.numPages ? page : null;
}

/** A page reference as pdf.js hands one over: its object number and generation. */
function isRef(value: unknown): value is { num: number; gen: number } {
  if (typeof value !== "object" || value === null) return false;
  const { num, gen } = value as { num?: unknown; gen?: unknown };
  const counted = (n: unknown): boolean => typeof n === "number" && Number.isInteger(n) && n >= 0;
  return counted(num) && counted(gen);
}

/** The document's title: its information dictionary's, else its XMP metadata's; undefined when it
 *  has neither. (pdf.js types `metadata` as always there; a file without XMP gives null.) */
async function readTitle(
  doc: PDFDocumentProxy,
  signal: AbortSignal | undefined,
): Promise<string | undefined> {
  const meta: unknown = await orNull(doc.getMetadata(), signal);
  const fromInfo = field(field(meta, "info"), "Title");
  if (typeof fromInfo === "string" && squash(fromInfo) !== "") return squash(fromInfo);
  const xmp = field(meta, "metadata");
  const get = field(xmp, "get");
  const fromXmp: unknown = typeof get === "function" ? get.call(xmp, "dc:title") : undefined;
  if (typeof fromXmp === "string" && squash(fromXmp) !== "") return squash(fromXmp);
  return undefined;
}

/** `value[key]` when `value` is an object, else undefined. */
function field(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)[key]
    : undefined;
}

// ---- Words and counting -------------------------------------------------------------------------

/** Pages as a list a call can pass back: runs as ranges, in the order given ("2, 4-6"). Never a
 *  thousands separator, which would read as a list. */
function pageList(pages: readonly number[]): string {
  const parts: string[] = [];
  for (let i = 0; i < pages.length;) {
    let j = i;
    while (j + 1 < pages.length && pages[j + 1] === pages[j] + 1) j++;
    parts.push(j === i ? `${pages[i]}` : `${pages[i]}-${pages[j]}`);
    i = j + 1;
  }
  return parts.join(", ");
}

/** "page 3 of 212", "pages 3-7 of 212", "pages 2, 4-6 of 212". */
function pagesWords(pages: readonly number[], total: number): string {
  return `${pages.length === 1 ? "page" : "pages"} ${pageList(pages)} of ${count(total)}`;
}

/** "1 page", "212 pages". */
function pagesNoun(n: number): string {
  return `${count(n)} ${n === 1 ? "page" : "pages"}`;
}

function useFrom(total: number): string {
  if (total < 1) return "It has no pages to read.";
  return total === 1 ? `Use pages="1".` : `Use pages from 1 to ${total}.`;
}

function quote(spec: string): string {
  return JSON.stringify(spec.length > 40 ? `${spec.slice(0, 40)}...` : spec);
}

function tooMany(spec: string, max: number, first: readonly number[]): { error: string } {
  return {
    error:
      `pages ${quote(spec)} names more than ${max} pages, the most one call takes. Ask for at ` +
      `most ${max} at a time, e.g. pages="${pageList(first)}".`,
  };
}

/** The sentence saying `n` shown lines were cut at MAX_LINE_CHARS, as the pager says it. */
function cutNote(n: number): string {
  const were = n === 1 ? "line was" : "lines were";
  return `${count(n)} long ${were} cut at ${count(MAX_LINE_CHARS)} characters.`;
}

function megabytes(bytes: number): string {
  if (bytes < 1024 * 1024) return `${count(Math.max(1, Math.round(bytes / 1024)))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1).replace(/\.0$/, "")} MB`;
}

function range(from: number, to: number): number[] {
  return Array.from({ length: Math.max(0, to - from + 1) }, (_, i) => from + i);
}

/** Characters counted as estimateTokens (limits.ts) counts them, so a page or a list can grow a
 *  line at a time without reading itself again: four ASCII characters a token, a token for every
 *  other character, the second half of a surrogate pair not counted again. */
interface Tally {
  ascii: number;
  other: number;
}

function tally(text: string, into: Tally = { ascii: 0, other: 0 }): Tally {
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
