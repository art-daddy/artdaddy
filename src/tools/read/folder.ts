// read_file on a folder: its names (at most MAX_FOLDER_ENTRIES), or with `find`, the files under it
// that hold the words, those files first and then the matching lines. Search is not limited to code:
// subtitles, logs, CSV, Markdown, JSON, text, Word and PDF files all count.
import { STOPPED_ERROR } from "../../lib/stopped";
import type { ProjectStoreAccess } from "../store";
import { decodeText } from "./decodeText";
import {
  count,
  MAX_FIND_MATCHES,
  MAX_FOLDER_ENTRIES,
  MAX_TEXT_BYTES,
  PDF_WHOLE_MAX_BYTES,
} from "./limits";
import { clipLine, parseFind, splitLines, type LineTest } from "./lines";
import { listMatches } from "./pager";
import type { ReadRequest, ReaderResult } from "./types";

/** How far a folder search goes: so many files at most, so deep, for so long. */
const SEARCH_MAX_FILES = 2000;
const SEARCH_MAX_DEPTH = 4;
const SEARCH_MAX_MS = 20_000;
/** The most files with matches a search names. */
const SEARCH_MAX_HITS = 50;

const SKIP_DIRS = /^(\..*|node_modules|\$recycle\.bin|system volume information|__pycache__)$/i;

const SEARCHED =
  /\.(txt|text|md|markdown|json|jsonl|ndjson|csv|tsv|log|srt|vtt|xml|fcpxml|edl|html?|ya?ml|ini|cfg|conf|toml|ass|ssa|sbv|lrc|docx|pdf)$/i;

interface Entry {
  name: string;
  isDirectory: boolean;
}

async function list(store: ProjectStoreAccess, dir: string): Promise<Entry[]> {
  const entries = await store.readDir(dir);
  return [...entries].sort((a, b) =>
    a.isDirectory === b.isDirectory ? a.name.localeCompare(b.name) : a.isDirectory ? -1 : 1,
  );
}

function size(bytes: number | null): string {
  if (bytes === null) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${count(Math.ceil(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export async function readFolder(
  store: ProjectStoreAccess,
  dir: string,
  req: ReadRequest,
  signal?: AbortSignal,
): Promise<ReaderResult> {
  if (req.pages !== undefined || req.section !== undefined)
    return { error: "a folder is listed, or searched with find; pages and section are for files." };
  if (req.find !== undefined) return searchFolder(store, dir, req.find, signal);
  let entries: Entry[];
  try {
    entries = await list(store, dir);
  } catch (e) {
    return { error: `the folder could not be listed: ${(e as Error)?.message ?? String(e)}` };
  }
  const shown = entries.slice(0, MAX_FOLDER_ENTRIES);
  const lines: string[] = [];
  for (const e of shown) {
    if (e.isDirectory) lines.push(`${e.name}/`);
    else {
      const bytes = await store
        .byteSize(`${dir.replace(/[\\/]+$/, "")}/${e.name}`)
        .catch(() => null);
      lines.push(bytes === null ? e.name : `${e.name}\t${size(bytes)}`);
    }
  }
  const more = entries.length > shown.length;
  return {
    shown: more
      ? `${count(shown.length)} of ${count(entries.length)} entries`
      : `all ${count(entries.length)} entries`,
    totals: { entries: entries.length },
    content: lines.join("\n"),
    notice: more
      ? `[Listed the first ${count(shown.length)} of ${count(entries.length)} entries (folders first, then files, by name). Read a subfolder's path to look inside it, or use find.]`
      : "",
  };
}

interface Hit {
  rel: string;
  lines: { line: number; text: string }[];
  total: number;
}

async function linesOf(store: ProjectStoreAccess, abs: string): Promise<string[] | null> {
  const bytes = await store.byteSize(abs).catch(() => null);
  const lower = abs.toLowerCase();
  if (lower.endsWith(".pdf")) {
    if (bytes === null || bytes > PDF_WHOLE_MAX_BYTES) return null;
    const { pdfFacts, pdfPageTexts } = await import("./pdf");
    const data = await store.readBytes(abs);
    const facts = await pdfFacts(data);
    if ("error" in facts) return null;
    const pages = Array.from({ length: Math.min(facts.pages, 100) }, (_, i) => i + 1);
    const texts = await pdfPageTexts(data, pages);
    if ("error" in texts) return null;
    return texts.flatMap((t, i) => splitLines(t).map((l) => `p.${i + 1} ${l}`));
  }
  if (lower.endsWith(".docx")) {
    if (bytes === null || bytes > MAX_TEXT_BYTES) return null;
    const { parseDocx } = await import("./docx");
    const doc = parseDocx(await store.readBytes(abs));
    return "error" in doc ? null : doc.lines;
  }
  if (bytes === null || bytes > MAX_TEXT_BYTES) return null;
  const raw = await store.readBytes(abs);
  if (raw.subarray(0, 8192).includes(0)) return null;
  return splitLines(decodeText(raw));
}

async function searchFolder(
  store: ProjectStoreAccess,
  dir: string,
  find: string,
  signal?: AbortSignal,
): Promise<ReaderResult> {
  const test = parseFind(find);
  if ("error" in test) return { error: test.error };
  const started = Date.now();
  const hits: Hit[] = [];
  let files = 0;
  let stopped = "";
  const root = dir.replace(/[\\/]+$/, "");
  const walk = async (abs: string, rel: string, depth: number): Promise<void> => {
    for (const e of await list(store, abs).catch(() => [] as Entry[])) {
      if (stopped || signal?.aborted) return;
      const childAbs = `${abs}/${e.name}`;
      const childRel = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory) {
        if (depth < SEARCH_MAX_DEPTH && !SKIP_DIRS.test(e.name))
          await walk(childAbs, childRel, depth + 1);
        continue;
      }
      if (!SEARCHED.test(e.name)) continue;
      if (++files > SEARCH_MAX_FILES) {
        stopped = `stopped after ${count(SEARCH_MAX_FILES)} files`;
        return;
      }
      if (Date.now() - started > SEARCH_MAX_MS) {
        stopped = `stopped after ${SEARCH_MAX_MS / 1000} seconds`;
        return;
      }
      const lines = await linesOf(store, childAbs).catch(() => null);
      if (!lines) continue;
      const hit = matchLines(lines, test);
      if (hit.total > 0) hits.push({ rel: childRel, ...hit });
    }
  };
  await walk(root, "", 1);
  if (signal?.aborted) return { error: STOPPED_ERROR };
  const named = hits.slice(0, SEARCH_MAX_HITS);
  const head = named.map(
    (h) => `${h.rel}\t${count(h.total)} ${h.total === 1 ? "match" : "matches"}`,
  );
  // The matching lines after the list of files, each with its file, up to the usual caps.
  const all = named.flatMap((h) =>
    h.lines.map((l) => ({ line: l.line, text: `${h.rel}: ${l.text}` })),
  );
  const total = named.reduce((n, h) => n + h.total, 0);
  const listed = listMatches(all.slice(0, MAX_FIND_MATCHES), total);
  const notes: string[] = [];
  if (hits.length > named.length)
    notes.push(
      `[Named the first ${count(named.length)} of ${count(hits.length)} files with matches.]`,
    );
  if (stopped) notes.push(`[The search ${stopped}; search a smaller folder to see the rest.]`);
  if (listed.notice) notes.push(listed.notice);
  return {
    shown: hits.length
      ? `${count(hits.length)} ${hits.length === 1 ? "file" : "files"} with matches for ${test.describe} in ${count(files)} searched`
      : `no match for ${test.describe} in ${count(files)} files searched`,
    totals: { entries: files },
    content: hits.length
      ? `Files with matches:\n${head.join("\n")}\n\nMatching lines:\n${listed.text}`
      : "",
    notice: notes.join("\n"),
    matches: listed.listed,
    more_matches: listed.listed < total,
  };
}

function matchLines(lines: readonly string[], test: LineTest): Omit<Hit, "rel"> {
  const out: { line: number; text: string }[] = [];
  let total = 0;
  lines.forEach((line, i) => {
    if (!test.test(line)) return;
    total++;
    if (out.length < 5) out.push({ line: i + 1, text: clipLine(line).text });
  });
  return { lines: out, total };
}
