// Documents in the message box: PDF, Word, text, data and log files a person attaches with the paperclip or drops on
// the chat (art-daddy/backlog#229). Reading them belongs to the read_file change (src/agent/documents.ts), which provides
// its reader here: the composer hands it each document by its path on this computer and attaches what it gives back,
// { path: "doc_<12 hex>", kind: "document", caption: <the file's name> }, a reference the agent reads with read_file,
// never the path itself (art-daddy/backlog#80). Until a reader is provided the message box takes no document: the
// picker offers media only, and a document dropped on the chat is turned away in the words every door uses, as before.
import type { Attachment } from "../api/types";
import { extOf } from "../media/formats";
import { noteArrived, noteNotArrived } from "./notArrived";

export type AttachedDocument = { ok: true; attachment: Attachment } | { ok: false; reason: string };

export interface DocumentReader {
  /** The extensions it reads, without the dot. */
  extensions: readonly string[];
  /** Read the document at this path on this computer: what to attach, or why it cannot be attached. */
  attach: (absolutePath: string, opts: { projectId: string | null }) => Promise<AttachedDocument>;
}

let reader: DocumentReader | null = null;

/** Make `r` the reader the message box hands documents to. Returns the way to take it back (only while it is still the
 *  one in place). */
export function provideDocumentReader(r: DocumentReader): () => void {
  reader = r;
  return () => {
    if (reader === r) reader = null;
  };
}

/** The extensions the message box takes as documents right now: none until a reader is provided. */
export function documentExtensions(): string[] {
  return reader
    ? reader.extensions.map((e) => e.toLowerCase().replace(/^\./, "")).filter(Boolean)
    : [];
}

/** Whether a picked or dropped file goes to the reader rather than into the media library. */
export function isDocumentPath(nameOrPath: string): boolean {
  const ext = extOf(nameOrPath);
  return ext !== "" && documentExtensions().includes(ext);
}

const nameOf = (p: string): string => p.split(/[\\/]/).pop() || p;

/** A reference the agent can be sent: one word, no folder, no drive, no way up. */
const isReference = (ref: unknown): ref is string =>
  typeof ref === "string" && ref.length > 0 && !/[\\/:]/.test(ref) && !ref.includes("..");

/** Hand one document to the reader. What comes back is attached only when it is a document reference: an attachment
 *  that carries a path on this computer is refused, whatever the reader said (art-daddy/backlog#80). Never throws. One
 *  that is not attached is told to the agent with the person's next message (store/notArrived.ts). */
export async function attachDocument(
  absolutePath: string,
  projectId: string | null,
): Promise<AttachedDocument> {
  const got = await readDocument(absolutePath, projectId);
  if (projectId) {
    if (got.ok) noteArrived(projectId, [absolutePath]);
    else noteNotArrived(projectId, [absolutePath]);
  }
  return got;
}

async function readDocument(
  absolutePath: string,
  projectId: string | null,
): Promise<AttachedDocument> {
  const name = nameOf(absolutePath);
  const r = reader;
  if (!r)
    return { ok: false, reason: `${name} can't be attached: this version can't read documents.` };
  try {
    const got = await r.attach(absolutePath, { projectId });
    if (!got.ok) return { ok: false, reason: got.reason || `${name} can't be attached.` };
    const a = got.attachment;
    if (a?.kind !== "document" || !isReference(a.path))
      return { ok: false, reason: `${name} can't be attached.` };
    return { ok: true, attachment: { path: a.path, kind: "document", caption: a.caption || name } };
  } catch (e) {
    return {
      ok: false,
      reason: `${name} can't be attached: ${e instanceof Error ? e.message : String(e)}`,
    };
  }
}

/** Tests only: no reader, as this build starts. */
export function __resetDocumentReader(): void {
  reader = null;
}
