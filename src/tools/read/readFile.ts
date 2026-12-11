// The read_file tool: what the agent reads, from where, and how much of it at a time.
//
// It reads four kinds of thing, all named by one argument, `path`:
// - an output_ref a tool gave back (a file under the project's internals/cache);
// - a file or folder the person points at: a path they typed (inside the project or anywhere on the
//   computer), or a document they attached (its ref, `doc_` and 12 hex digits, agent/documents.ts);
// - a library asset that is text (a subtitle file), by its media ref;
// - `chat`: this conversation, so the agent can read again what a compaction summarised.
//
// It is the one tool that takes a path on disk (the owner's decision of 11 Dec 2026, the context
// window spec, decision 7): every other tool names media by reference. Nothing it reads is copied
// into the project or added to the library. Pictures, sound and video are left to the media tools.
// The format readers beside it (text, subtitles, PDF, Word) are pure; this file only finds the bytes.
import { kindOf } from "../../media/formats";
import type { ClientToolContext } from "../context";
import { isAbsolutePath, joinPath, MAX_HEAP_READ_BYTES, type ProjectStoreAccess } from "../store";
import { readChat } from "./chat";
import { documentPath, isDocumentRef } from "../../agent/documents";
import { readDocx } from "./docx";
import { readFolder } from "./folder";
import { count, estimateTokens, MAX_TEXT_BYTES, PDF_WHOLE_MAX_BYTES } from "./limits";
import { readPdf } from "./pdf";
import { readSubtitles } from "./subtitles";
import { readText, type TextKind } from "./textRead";
import { isRefusal, type ReadRequest, type ReaderAnswer, type ReaderResult } from "./types";

type Result = Record<string, unknown>;

/** Where what was read came from: how the telemetry tells the kinds of read apart (never the path). */
export type ReadSource = "output_ref" | "project" | "path" | "attachment" | "library" | "chat";

/** What one file is read as. */
export type FileKind = TextKind | "subtitles" | "pdf" | "docx";

const TEXT_EXTS: Record<string, TextKind> = {
  txt: "text",
  text: "text",
  md: "markdown",
  markdown: "markdown",
  json: "json",
  jsonl: "text",
  ndjson: "text",
  geojson: "json",
  csv: "csv",
  tsv: "csv",
  log: "log",
  xml: "text",
  fcpxml: "text",
  edl: "text",
  html: "text",
  htm: "text",
  yaml: "text",
  yml: "text",
  ini: "text",
  cfg: "text",
  conf: "text",
  toml: "text",
  rtf: "text",
  ass: "text",
  ssa: "text",
  sbv: "text",
  lrc: "text",
  cue: "text",
  m3u: "text",
  m3u8: "text",
};

/** Office and archive formats that look like data but are not text: said by name, not guessed. */
const NOT_READ: Record<string, string> = {
  doc: "an old Word .doc file: save it as .docx and read that",
  xls: "a spreadsheet: save it as .csv and read that",
  xlsx: "a spreadsheet: save it as .csv and read that",
  ods: "a spreadsheet: save it as .csv and read that",
  ppt: "a slide deck: save it as PDF and read that",
  pptx: "a slide deck: save it as PDF and read that",
  odp: "a slide deck: save it as PDF and read that",
  odt: "a document in another format: save it as .docx or PDF and read that",
  pages: "a document in another format: save it as .docx or PDF and read that",
  key: "a slide deck: save it as PDF and read that",
  zip: "an archive",
  rar: "an archive",
  "7z": "an archive",
  exe: "a program",
  dll: "a program library",
};

const MEDIA_EXTRA = new Set([
  "wmv",
  "flv",
  "mpg",
  "mpeg",
  "mts",
  "m2ts",
  "3gp",
  "mxf",
  "braw",
  "r3d",
  "wma",
  "aif",
  "aiff",
  "opus",
  "psd",
  "raw",
  "cr2",
  "nef",
  "arw",
  "dng",
]);

/** The extension, lower case, without the dot ("" when there is none). */
export function extensionOf(name: string): string {
  const base = name.replace(/\\/g, "/").split("/").pop() ?? "";
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : "";
}

/** How a file is read, from its name; null for a picture, a sound, a video or another binary. */
export function fileKindOf(name: string): FileKind | null {
  const ext = extensionOf(name);
  if (ext === "pdf") return "pdf";
  if (ext === "docx" || ext === "docm") return "docx";
  if (ext === "srt" || ext === "vtt") return "subtitles";
  return TEXT_EXTS[ext] ?? null;
}

/** Media the media tools read: the app's own formats and the common ones it does not open. */
function isMediaName(name: string): boolean {
  const kind = kindOf(name);
  return (
    kind === "video" || kind === "image" || kind === "audio" || MEDIA_EXTRA.has(extensionOf(name))
  );
}

const MEDIA_REFUSAL =
  "read_file reads text, subtitles, PDF and Word files, not pictures, sound or video. For media use " +
  "the media tools: import_media to bring a file into the library, then inspect_media, get_transcript " +
  "or video_ask on its media_ref.";

/** The words a model may use for this conversation. */
const CHAT_NAMES = new Set(["chat", "chat:", "chat://", "chat://this", "this chat", "the chat"]);

export function isChatRef(path: string): boolean {
  return CHAT_NAMES.has(path.trim().toLowerCase());
}

const slashes = (p: string): string => p.replace(/\\/g, "/");

/** `a/b/../c/./d` -> `a/c/d`; the root (a drive, `/`, a UNC host's `//`) is never stepped out of. */
export function normalizePath(path: string): string {
  const s = slashes(path);
  const root =
    /^[a-zA-Z]:\//.exec(s)?.[0] ?? (s.startsWith("//") ? "//" : s.startsWith("/") ? "/" : "");
  const parts: string[] = [];
  for (const seg of s.slice(root.length).split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") parts.pop();
    else parts.push(seg);
  }
  return root + parts.join("/");
}

/** Windows paths compare without case, as the OS does. */
function key(p: string): string {
  const s = slashes(p).replace(/\/+$/, "");
  return /^[a-zA-Z]:\//.test(s) ? s.toLowerCase() : s;
}

function isInside(path: string, dir: string): boolean {
  const k = key(path);
  const d = key(dir);
  return k === d || k.startsWith(`${d}/`);
}

/** Where credentials and keys live. Reading one is a security risk, not a privacy one: a document or a
 *  web page that tells the agent to read a key, then send it somewhere, must find nothing to send. */
const SECRET_DIRS = new Set([
  ".ssh",
  ".gnupg",
  ".aws",
  ".azure",
  ".kube",
  ".docker",
  ".password-store",
  "credentials",
  "protect",
  "keychains",
]);
const SECRET_FILE =
  /^(\.env(\..*)?|\.netrc|_netrc|\.npmrc|\.pypirc|\.git-credentials|\.pgpass|id_[a-z0-9]+|.*\.(pem|key|p12|pfx|kdbx|keychain|keychain-db|jks|keystore|ppk|ovpn|gpg|asc))$/i;

/** Why `abs` is never read, or null. Network shares (a UNC path makes Windows sign in to that host,
 *  sending the person's credentials), devices, the app's own settings (its sign-in token lives there
 *  on Linux) and credential files. */
export function refusedLocation(abs: string): string | null {
  const s = slashes(abs);
  if (/^\/\/[.?]\//.test(s)) return "a device path is not a file";
  if (s.startsWith("//"))
    return "files on a network share are not read; copy it to this computer first";
  const segs = s.split("/").filter(Boolean);
  if (segs.some((seg) => /^com\.artdaddy\./i.test(seg)))
    return "the app's own settings and caches are not read";
  const lower = segs.map((seg) => seg.toLowerCase());
  if (lower.some((seg) => SECRET_DIRS.has(seg)) || SECRET_FILE.test(segs[segs.length - 1] ?? ""))
    return "files that hold passwords, keys or sign-in tokens are not read";
  return null;
}

/** The editor's own records: `internals/` apart from its cache. They are not read by path: the
 *  document in memory can be ahead of the file, and each has a tool that answers from the live project. */
function isEditorRecord(rel: string): boolean {
  const p = slashes(rel);
  return /(^|\/)internals(\/|$)/i.test(p) && !/(^|\/)internals\/cache(\/|$)/i.test(p);
}

const EDITOR_RECORD =
  "is one of the editor's own records and can be out of date, so it is not read. For the timeline use " +
  "get_timeline; for what is said, get_transcript; for the assets, get_project_state or library_op " +
  'list; for this conversation, read_file with path "chat".';

interface Located {
  abs: string;
  source: ReadSource;
  /** The name the reply gives it: the file's own name, never its folder. */
  name: string;
}

/** A path the person may have written the way their shell does. */
async function expandHome(path: string): Promise<string | null> {
  if (!/^~([\\/]|$)/.test(path)) return path;
  try {
    const { homeDir } = await import("@tauri-apps/api/path");
    return joinPath(await homeDir(), path.slice(1));
  } catch {
    return null;
  }
}

function fileUrlToPath(path: string): string {
  if (!/^file:\/\//i.test(path)) return path;
  let p = decodeURIComponent(path.replace(/^file:\/\//i, ""));
  if (/^\/[a-zA-Z]:\//.test(p)) p = p.slice(1);
  return p;
}

/** Where `path` points, or why it cannot be read. */
async function locate(
  store: ProjectStoreAccess,
  path: string,
): Promise<Located | { error: string }> {
  const raw = path.trim();
  const baseOf = (p: string): string => slashes(p).split("/").filter(Boolean).pop() ?? p;
  if (isDocumentRef(raw)) {
    const abs = await documentPath(store, raw);
    if (!abs)
      return {
        error: `${raw} is not an attached document of this project: ask the person to attach it again.`,
      };
    return { abs, source: "attachment", name: baseOf(abs) };
  }
  const expanded = await expandHome(fileUrlToPath(raw));
  if (expanded === null) return { error: `could not find the home folder for ${raw}.` };
  if (isAbsolutePath(expanded)) {
    const abs = normalizePath(expanded);
    const why = refusedLocation(abs);
    if (why) return { error: `${baseOf(abs)} is not read: ${why}.` };
    if (isInside(abs, store.projectDir)) {
      const rel = store.toRef(abs);
      if (isEditorRecord(rel)) return { error: `${baseOf(abs)} ${EDITOR_RECORD}` };
      return {
        abs,
        source: /^internals\/cache\//i.test(rel) ? "output_ref" : "project",
        name: baseOf(abs),
      };
    }
    return { abs, source: "path", name: baseOf(abs) };
  }
  // A relative name: a file in the project (an output_ref is one), else a library asset.
  const rel = normalizePath(expanded);
  if (isEditorRecord(rel)) return { error: `${baseOf(rel)} ${EDITOR_RECORD}` };
  if (slashes(expanded).split("/").includes("..") && rel !== slashes(expanded))
    return { error: `${raw} leaves the project: give the file's full path instead.` };
  const inProject = joinPath(store.projectDir, rel);
  if (rel && (await store.exists(inProject)))
    return {
      abs: inProject,
      source: /^internals\/cache\//i.test(rel) ? "output_ref" : "project",
      name: baseOf(rel),
    };
  const media = await store.resolveMediaRef(raw).catch(() => null);
  if (media) return { abs: media, source: "library", name: baseOf(media) };
  return {
    error:
      `${raw} was not found: it is not in this project and not a library asset, and nothing can be ` +
      "found by guessing a name. Read a path the person gave you (for example " +
      "C:\\Users\\...\\script.pdf), an output_ref a tool returned, an attached document's doc_ ref, " +
      'or "chat" for this conversation. For the timeline use get_timeline; for what is said, ' +
      "get_transcript (the timeline) or inspect_media (one asset); for the assets, get_project_state.",
  };
}

/** Bytes that look like a binary file: a NUL in the first 8 KB, or mostly control characters. */
export function looksBinary(head: Uint8Array): boolean {
  let control = 0;
  const n = Math.min(head.length, 8192);
  for (let i = 0; i < n; i++) {
    const b = head[i];
    if (b === 0) return true;
    if (b < 9 || (b > 13 && b < 32)) control++;
  }
  return n > 0 && control / n > 0.1;
}

/** Text from bytes: UTF-8 (a BOM dropped), or UTF-16 when it says so. */
function decodeText(bytes: Uint8Array): string {
  if (bytes[0] === 0xff && bytes[1] === 0xfe)
    return new TextDecoder("utf-16le").decode(bytes.subarray(2));
  if (bytes[0] === 0xfe && bytes[1] === 0xff)
    return new TextDecoder("utf-16be").decode(bytes.subarray(2));
  return new TextDecoder("utf-8").decode(bytes);
}

/** Read one file as `kind`. */
async function readFileAs(
  store: ProjectStoreAccess,
  abs: string,
  kind: FileKind,
  size: number,
  req: ReadRequest,
  signal?: AbortSignal,
): Promise<ReaderResult> {
  if (kind === "pdf" || kind === "docx") {
    if (size > MAX_HEAP_READ_BYTES)
      return {
        error: `the file is ${mb(size)}; the most read_file opens is ${mb(MAX_HEAP_READ_BYTES)}.`,
      };
    const bytes = await store.readBytes(abs);
    return kind === "pdf" ? readPdf(bytes, req, { signal }) : readDocx(bytes, req);
  }
  if (size > MAX_TEXT_BYTES)
    return {
      error: `the file is ${mb(size)}; the most read_file reads of a text file is ${mb(MAX_TEXT_BYTES)}.`,
    };
  // A filesystem without binary reads (some test fakes) gives the text the platform decoded.
  const bytes = await store.readBytes(abs).catch(() => null);
  if (bytes) {
    const utf16 =
      (bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] === 0xfe && bytes[1] === 0xff);
    if (!utf16 && looksBinary(bytes.subarray(0, 8192)))
      return {
        error: "this file is not text (it holds binary data), so read_file cannot read it.",
      };
  }
  const text = bytes ? decodeText(bytes) : await store.readText(abs);
  if (kind === "subtitles")
    return readSubtitles(text, extensionOf(abs) === "vtt" ? "vtt" : "srt", req);
  return readText(text, kind, req);
}

function mb(bytes: number): string {
  return bytes >= 1024 * 1024
    ? `${(bytes / (1024 * 1024)).toFixed(1)} MB`
    : `${count(Math.ceil(bytes / 1024))} KB`;
}

/** The request the model made, from the registry's normalised arguments. */
export function requestOf(args: Record<string, unknown>): ReadRequest {
  const req: ReadRequest = {};
  const num = (v: unknown): number | undefined =>
    typeof v === "number" && Number.isFinite(v) ? Math.floor(v) : undefined;
  const offset = num(args.offset);
  const limit = num(args.limit);
  if (offset !== undefined) req.offset = offset;
  if (limit !== undefined) req.limit = limit;
  if (typeof args.find === "string") req.find = args.find;
  if (typeof args.pages === "string" || typeof args.pages === "number")
    req.pages = String(args.pages);
  if (typeof args.section === "string" || typeof args.section === "number")
    req.section = String(args.section);
  return req;
}

/** The reply: what was read and how much FIRST (a telemetry record keeps the first 2,000 characters
 *  of a tool's answer), then what the model reads, then how to read on. */
function reply(kind: string, source: ReadSource, file: string, a: ReaderAnswer): Result {
  const out: Result = { ok: true, kind, source, file, shown: a.shown };
  if (a.totals.lines !== undefined) out.total_lines = a.totals.lines;
  if (a.totals.pages !== undefined) out.total_pages = a.totals.pages;
  if (a.totals.cues !== undefined) out.total_cues = a.totals.cues;
  if (a.totals.sections !== undefined) out.total_sections = a.totals.sections;
  if (a.totals.entries !== undefined) out.total_entries = a.totals.entries;
  out.chars = a.content.length;
  out.tokens = estimateTokens(a.content);
  if (a.capped) out.capped = a.capped;
  if (a.clipped_lines) out.clipped_lines = a.clipped_lines;
  if (a.matches !== undefined) out.matches = a.matches;
  if (a.more_matches) out.more_matches = true;
  if (a.outline) out.outline = a.outline;
  out.content = a.content;
  if (a.notice) out.notice = a.notice;
  return out;
}

const fail = (error: string): Result => ({ ok: false, error });

/** What read_file says when the request did not name anything. */
const WHAT =
  "path is required: an output_ref a tool returned, a file or folder path the person gave you, an " +
  'attached document\'s doc_ ref, or "chat" for this conversation.';

export async function readFileTool(
  args: Record<string, unknown>,
  ctx: ClientToolContext | null,
): Promise<Result> {
  if (!ctx) return fail("client tool runtime not ready");
  const path = String(args.path ?? "").trim();
  if (!path) return fail(WHAT);
  const req = requestOf(args);
  if (isChatRef(path)) {
    if (ctx.surface === "mcp")
      return fail(
        "the in-app chat is not read over MCP: it is the in-app assistant's own conversation.",
      );
    const read = await readChat(ctx, req);
    return isRefusal(read) ? fail(read.error) : reply("chat", "chat", "this chat", read);
  }
  const where = await locate(ctx.store, path);
  if ("error" in where) return fail(where.error);
  if (ctx.signal?.aborted) return fail("cancelled");
  let stat: { isDirectory: boolean; size: number } | null;
  try {
    const isDir = await ctx.store.isDirectory(where.abs);
    stat = isDir
      ? { isDirectory: true, size: 0 }
      : (await ctx.store.exists(where.abs))
        ? { isDirectory: false, size: (await ctx.store.byteSize(where.abs)) ?? 0 }
        : null;
  } catch {
    stat = null;
  }
  if (!stat)
    return fail(
      `${where.name} was not found. Check the path with the person; nothing can be found by guessing.`,
    );
  if (stat.isDirectory) {
    const read = await readFolder(ctx.store, where.abs, req, ctx.signal);
    return isRefusal(read) ? fail(read.error) : reply("folder", where.source, where.name, read);
  }
  if (isMediaName(where.name)) return fail(`${where.name}: ${MEDIA_REFUSAL}`);
  const ext = extensionOf(where.name);
  if (NOT_READ[ext]) return fail(`${where.name} is ${NOT_READ[ext]}; read_file cannot read it.`);
  // A file with no extension or an unknown one is read as text when its first bytes look like text.
  let kind = fileKindOf(where.name);
  if (!kind) {
    const head = await ctx.store.readHead(where.abs, 8192);
    if (!head || looksBinary(head))
      return fail(`${where.name} is not a text, PDF or Word file, so read_file cannot read it.`);
    kind = "text";
  }
  if (
    kind === "pdf" &&
    req.find !== undefined &&
    req.pages === undefined &&
    stat.size > PDF_WHOLE_MAX_BYTES
  )
    return fail(
      `${where.name} is ${mb(stat.size)}, too large to search whole (at most ${mb(PDF_WHOLE_MAX_BYTES)}): pass pages to search part of it.`,
    );
  let read: ReaderResult;
  try {
    read = await readFileAs(ctx.store, where.abs, kind, stat.size, req, ctx.signal);
  } catch (e) {
    return fail(`${where.name} could not be read: ${(e as Error)?.message ?? String(e)}`);
  }
  return isRefusal(read)
    ? fail(`${where.name}: ${read.error}`)
    : reply(kind, where.source, where.name, read);
}
