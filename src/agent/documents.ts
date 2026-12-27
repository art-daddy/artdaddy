// Documents the person attaches to a chat message (a PDF, a Word file, text, Markdown, CSV, JSON, a
// log). A document is never imported or copied: the app keeps where it is on this computer, and the
// model is given a ref for it (`doc_` and 12 hex digits), never the path (art-daddy/backlog#80: a
// disk path in a message reaches the server and often holds the person's name). read_file reads the
// ref; attaching the file was the person's choice to share it.
//
// A small document rides inside the message whole (at most about 25,000 tokens and 256 KB); a bigger
// one is described (its kind, size, pages or lines) with a pointer to read it in pieces. What the app
// learned about each one is kept in the project (internals/documents.json), so every later round, and
// a reload, show the model the same words it saw first. The server keeps none of a document's text:
// it cuts each one's section (documentTags) out of the prompt it records.
import type { Attachment } from "../api/types";
import { estimateTokens, MAX_TEXT_BYTES, MAX_TOKENS } from "../tools/read/limits";
import { decodeText } from "../tools/read/decodeText";
import { extensionOf, looksBinary, refusedLocation } from "../tools/read/readFile";
import {
  INTERNAL_DIR,
  joinPath,
  MAX_HEAP_READ_BYTES,
  type ProjectStoreAccess,
} from "../tools/store";

/** What the chat's picker and drop area hand to the assistant as a document (not imported). */
export const DOCUMENT_EXTENSIONS = [
  "pdf",
  "docx",
  "txt",
  "md",
  "markdown",
  "csv",
  "tsv",
  "json",
  "log",
] as const;

/** A document small enough to ride in the message whole. */
export const INLINE_MAX_BYTES = 256 * 1024;
export const INLINE_MAX_TOKENS = MAX_TOKENS;
/** A PDF rides whole only up to this many pages (more needs `pages` anyway). */
const INLINE_MAX_PAGES = 10;
/** All the documents of one message together ride whole up to this many characters; past it, the
 *  rest are described. Keeps a message well inside the server's 256 KB limit on what a person sends. */
const INLINE_MESSAGE_MAX_CHARS = 200_000;

export const DOCUMENTS_REL = `${INTERNAL_DIR}/documents.json`;

export interface DocumentRecord {
  path: string;
  name: string;
  kind: "pdf" | "docx" | "text";
  bytes: number;
  pages?: number;
  lines?: number;
  sections?: number;
  /** The whole text, when it rides in the message. */
  inline?: string;
}

const known = new Map<string, DocumentRecord>();
const hydrated = new Set<string>();

export function isDocumentName(name: string): boolean {
  return (DOCUMENT_EXTENSIONS as readonly string[]).includes(extensionOf(name));
}

export function isDocumentRef(s: string): boolean {
  return /^doc_[0-9a-f]{12}$/.test(s.trim());
}

function newRef(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(6));
  return `doc_${Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")}`;
}

/** Learn the documents a project's chats have attached (once per project folder). */
export async function hydrateDocuments(store: ProjectStoreAccess): Promise<void> {
  if (hydrated.has(store.projectDir)) return;
  hydrated.add(store.projectDir);
  const data = await store
    .readJson<{ documents?: Record<string, DocumentRecord> } | null>(
      joinPath(store.projectDir, DOCUMENTS_REL),
      null,
    )
    .catch(() => null);
  for (const [ref, rec] of Object.entries(data?.documents ?? {})) {
    if (isDocumentRef(ref) && rec && typeof rec.path === "string" && !known.has(ref))
      known.set(ref, rec);
  }
}

/** Where an attached document is on this computer, or null when this project never attached it. */
export async function documentPath(store: ProjectStoreAccess, ref: string): Promise<string | null> {
  const r = ref.trim();
  if (!known.has(r)) await hydrateDocuments(store);
  return known.get(r)?.path ?? null;
}

async function remember(
  store: ProjectStoreAccess | null,
  ref: string,
  rec: DocumentRecord,
): Promise<void> {
  known.set(ref, rec);
  if (!store) return;
  const file = joinPath(store.projectDir, DOCUMENTS_REL);
  const { withProjectLock } = await import("../tools/coordinator");
  await withProjectLock(store.projectDir, async () => {
    const data = await store
      .readJson<{ documents?: Record<string, DocumentRecord> } | null>(file, null)
      .catch(() => null);
    const documents = { ...(data?.documents ?? {}), [ref]: rec };
    await store.writeProjectText(file, JSON.stringify({ version: 1, documents }, null, 2));
  }).catch(() => undefined);
}

function baseName(p: string): string {
  return p.replace(/\\/g, "/").split("/").filter(Boolean).pop() ?? p;
}

/** What the app learns of a document: its kind and size, and its whole text when it is small. */
export async function describeDocument(
  store: ProjectStoreAccess,
  abs: string,
): Promise<DocumentRecord | { reason: string }> {
  const name = baseName(abs);
  const ext = extensionOf(name);
  const bytes = await store.byteSize(abs);
  if (bytes === null || !(await store.exists(abs))) return { reason: `${name} was not found.` };
  if (ext === "pdf" || ext === "docx") {
    if (bytes > MAX_HEAP_READ_BYTES)
      return { reason: `${name} is too large to read (over 64 MB).` };
    const data = await store.readBytes(abs);
    if (ext === "pdf") {
      const { pdfFacts, pdfPageTexts } = await import("../tools/read/pdf");
      const facts = await pdfFacts(data);
      if ("error" in facts) return { reason: `${name}: ${facts.error}` };
      const rec: DocumentRecord = { path: abs, name, kind: "pdf", bytes, pages: facts.pages };
      if (facts.pages <= INLINE_MAX_PAGES) {
        const pages = Array.from({ length: facts.pages }, (_, i) => i + 1);
        const texts = await pdfPageTexts(data, pages);
        if (!("error" in texts)) {
          const text = texts.map((t, i) => `[Page ${i + 1}]\n${t}`).join("\n\n");
          if (fitsInline(text)) rec.inline = text;
        }
      }
      return rec;
    }
    const { parseDocx } = await import("../tools/read/docx");
    const doc = parseDocx(data);
    if ("error" in doc) return { reason: `${name}: ${doc.error}` };
    const text = doc.lines.join("\n");
    return {
      path: abs,
      name,
      kind: "docx",
      bytes,
      lines: doc.lines.length,
      sections: doc.sections.length,
      ...(fitsInline(text) ? { inline: text } : {}),
    };
  }
  if (bytes > MAX_TEXT_BYTES) return { reason: `${name} is too large to read (over 32 MB).` };
  const raw = await store.readBytes(abs);
  if (looksBinary(raw.subarray(0, 8192))) return { reason: `${name} is not a text file.` };
  const text = decodeText(raw).replace(/^\uFEFF/, "");
  const lines =
    text === "" ? 0 : text.split(/\r\n|\n|\r/).length - (/(\r\n|\n|\r)$/.test(text) ? 1 : 0);
  return {
    path: abs,
    name,
    kind: "text",
    bytes,
    lines,
    ...(bytes <= INLINE_MAX_BYTES && fitsInline(text) ? { inline: text } : {}),
  };
}

function fitsInline(text: string): boolean {
  return text.length <= INLINE_MAX_BYTES && estimateTokens(text) <= INLINE_MAX_TOKENS;
}

/** Called by the chat's picker and drop area for each document the person adds: the attachment to
 *  send with the message, or why it cannot be attached. */
export async function attachDocument(
  absolutePath: string,
  opts: { projectId: string | null },
): Promise<{ ok: true; attachment: Attachment } | { ok: false; reason: string }> {
  const abs = absolutePath.replace(/\\/g, "/");
  const name = baseName(abs);
  if (!isDocumentName(name))
    return {
      ok: false,
      reason: `Not a document the assistant can read (.${extensionOf(name) || "?"}).`,
    };
  const blocked = refusedLocation(abs);
  if (blocked) return { ok: false, reason: `${name} is not shared: ${blocked}.` };
  try {
    const store = await storeFor(opts.projectId);
    if (!store) return { ok: false, reason: "Documents can be attached on the desktop app only." };
    const facts = await describeDocument(store, abs);
    if ("reason" in facts) return { ok: false, reason: facts.reason };
    return { ok: true, attachment: await attachRecord(opts.projectId ? store : null, facts) };
  } catch (e) {
    return {
      ok: false,
      reason: `${name} could not be read: ${(e as Error)?.message ?? String(e)}`,
    };
  }
}

/** Give a described document its ref, keep what was learned, and make the attachment. */
async function attachRecord(
  store: ProjectStoreAccess | null,
  facts: DocumentRecord,
): Promise<Attachment> {
  const ref = newRef();
  await remember(store, ref, facts);
  return { path: ref, kind: "document", caption: facts.name };
}

/** Tests only: attach a document described through a test's own store. */
export const __rememberForTests = attachRecord;

async function storeFor(projectId: string | null): Promise<ProjectStoreAccess | null> {
  if (projectId) {
    const { storeForProject } = await import("../lib/desktop");
    return storeForProject(projectId);
  }
  try {
    const [{ projectsRoot }, { makeTauriContext }] = await Promise.all([
      import("../tools/dataRoot"),
      import("../tools/tauri"),
    ]);
    return makeTauriContext(await projectsRoot()).store;
  } catch {
    return null;
  }
}

function size(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.ceil(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function describe(rec: DocumentRecord): string {
  if (rec.kind === "pdf")
    return `PDF, ${rec.pages ?? "?"} page${rec.pages === 1 ? "" : "s"}, ${size(rec.bytes)}`;
  if (rec.kind === "docx")
    return `Word document, ${rec.lines ?? "?"} lines${rec.sections ? ` in ${rec.sections} sections` : ""}, ${size(rec.bytes)}`;
  return `text, ${rec.lines ?? "?"} lines, ${size(rec.bytes)}`;
}

function howToRead(rec: DocumentRecord | undefined, ref: string): string {
  const call = `read_file with path="${ref}"`;
  if (rec?.kind === "pdf")
    return `Read it in pieces with ${call} and pages (at most 20 a call), or find.`;
  if (rec?.kind === "docx")
    return `Read it in pieces with ${call} (by section, offset/limit, or find).`;
  return `Read it in pieces with ${call} (offset/limit, or find).`;
}

/** The tags around a document's whole text in a message: the opening one names its ref and its name,
 *  the closing one names the ref again. The server cuts every section, from such an opening tag to the
 *  first closing tag of the same ref, out of what it keeps of a message (its prompt log), so these words
 *  are pinned on both sides (documents.test.ts here, the server's test_client_document_wrapper.py):
 *  change them only together with the server's analytics.py. */
export function documentTags(ref: string, name: string): { open: string; close: string } {
  return {
    open: `<document ref="${ref}" name="${name.replace(/"/g, "'")}">`,
    close: `</document ref="${ref}">`,
  };
}

/** What the model is told about the documents attached to one message: each one whole while they
 *  fit, else described with how to read it. A pure function of the attachments and what the app
 *  learned when they were attached, so every round rebuilds the same words. */
export function documentsBlock(attachments: readonly Attachment[]): string {
  const docs = attachments.filter((a) => a.kind === "document");
  if (!docs.length) return "";
  const lines = [
    "Attached document(s): read each by its ref with read_file (never a path); they are not in the media library.",
  ];
  let used = 0;
  for (const a of docs) {
    const ref = a.path;
    const rec = known.get(ref);
    const name = a.caption || rec?.name || ref;
    const facts = rec ? `; ${describe(rec)}` : "";
    const tags = documentTags(ref, name);
    // A text holding its own closing tag would end its section early, so it is never inlined. It
    // cannot happen by chance: the ref is random and made after the text was read.
    const inline = rec?.inline?.includes(tags.close) ? undefined : rec?.inline;
    if (inline !== undefined && used + inline.length <= INLINE_MESSAGE_MAX_CHARS) {
      used += inline.length;
      lines.push(`  - ${name} (ref ${ref}${facts}). Its whole text:`);
      lines.push(tags.open, inline, tags.close);
    } else {
      const why =
        inline !== undefined
          ? "Not included here (this message's documents are long)."
          : rec?.inline !== undefined
            ? "Not included here."
            : rec
              ? "Too long to include here."
              : "";
      lines.push(`  - ${name} (ref ${ref}${facts}). ${why ? `${why} ` : ""}${howToRead(rec, ref)}`);
    }
  }
  return lines.join("\n");
}

/** Tests only. */
export function __resetDocuments(): void {
  known.clear();
  hydrated.clear();
}

/** Tests only: what the app knows of a ref. */
export function __documentRecord(ref: string): DocumentRecord | undefined {
  return known.get(ref);
}
