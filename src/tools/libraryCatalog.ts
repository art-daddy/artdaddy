// The library catalog's one write. Every writer (import, generation, library_op, relink, copy into
// project) commits here, so every committed change is announced: the editor's offline list, its
// indexer, the preview's resolved URLs and the library panel all follow the announcement. Relink
// wrote around it and told nobody, so a relinked file stayed "offline" until the project reopened.
import { ArtDaddyError } from "../lib/errors";
import { notifyLibraryChanged } from "./libraryAnnounce";
import { INTERNAL_DIR, joinPath, type LibraryClip, type ProjectStoreAccess } from "./store";

export { holdLibraryAnnouncements, notifyLibraryChanged } from "./libraryAnnounce";

export function libraryCatalogPath(store: ProjectStoreAccess): string {
  return joinPath(store.projectDir, INTERNAL_DIR, "library.json");
}

/** Write the catalog atomically, abandoned (false) once the project's session has ended, and
 *  announce it when it lands, as a change only reading the whole library again can answer. Callers
 *  commit inside the project's mutation gate. A row appended is {@link openLibraryForAppend}'s. */
export async function writeLibraryCatalog(
  store: ProjectStoreAccess,
  catalog: unknown,
): Promise<boolean> {
  const path = libraryCatalogPath(store);
  written.delete(path);
  return (await commitText(store, path, JSON.stringify(catalog, null, 2), null)) !== null;
}

/** The revisions this window's commits of a library made, numbered as they land. */
let revisions = 0;

/** Commit `text` as the library and announce it: as `appended.row` added to the revision
 *  `appended.base` when that row is all the commit changed, else as a change only a whole re-read
 *  can answer. The revision it made, or null when the write was abandoned. */
async function commitText(
  store: ProjectStoreAccess,
  path: string,
  text: string,
  appended: { base: number; row: LibraryClip } | null,
): Promise<number | null> {
  if (!(await store.writeTextAtomic(path, text, () => store.sessionLive()))) return null;
  const wrote = ++revisions;
  notifyLibraryChanged(
    appended
      ? { dir: store.projectDir, wrote, base: appended.base, rows: [appended.row] }
      : { dir: store.projectDir, wrote },
  );
  return wrote;
}

interface Catalog {
  version?: number;
  clips?: Record<string, unknown>[];
  folders?: unknown[];
}

/** A catalog as a row was last appended to it here: the text written, the revision that write
 *  made, where its clips array ends (the characters after the array's closing bracket), how many
 *  rows it holds, and its rows by id. */
interface Written {
  text: string;
  rev: number;
  tail: number;
  count: number;
  byId: Map<unknown, Record<string, unknown>>;
}
/** By catalog path, the last two catalogs a row was appended to (a folder link appends one row per
 *  film). Trusted only while the file still holds exactly that text, so a write by anything else,
 *  in this window or not, is read whole again. */
const written = new Map<string, Written>();
const WRITTEN_KEPT = 2;
/** Where a row of the clips array starts, as `JSON.stringify(catalog, null, 2)` indents it. */
const ROW_BREAK = "\n    ";
/** Stands in for the clips array to find what is written after it. */
const CLIPS_MARK = JSON.stringify("\u0000artdaddy clips\u0000");

function keepWritten(path: string, w: Written): void {
  written.delete(path);
  written.set(path, w);
  for (const old of written.keys()) {
    if (written.size <= WRITTEN_KEPT) break;
    written.delete(old);
  }
}

/** What `JSON.stringify(cat, null, 2)` writes after the clips array's closing bracket. */
function textAfterClips(cat: Catalog): string | null {
  const marked = JSON.stringify({ ...cat, clips: JSON.parse(CLIPS_MARK) as string }, null, 2);
  const at = marked.lastIndexOf(CLIPS_MARK);
  return at < 0 ? null : marked.slice(at + CLIPS_MARK.length);
}

/** `row` as written, so a listener that changes the object it was announced with changes nothing here. */
const asWritten = (row: LibraryClip): Record<string, unknown> =>
  JSON.parse(JSON.stringify(row)) as Record<string, unknown>;

/** `w`'s text with `row` appended to its clips array, exactly as `JSON.stringify` would write the
 *  catalog with that row; null when the text is not laid out as expected. */
function withRowAppended(w: Written, row: LibraryClip): string | null {
  const close = w.text.length - w.tail - 1;
  if (close < 1 || w.text[close] !== "]") return null;
  const rowText = JSON.stringify(row, null, 2).replace(/\n/g, ROW_BREAK);
  if (w.count === 0)
    return w.text[close - 1] === "["
      ? `${w.text.slice(0, close)}${ROW_BREAK}${rowText}\n  ${w.text.slice(close)}`
      : null;
  return w.text.slice(close - 3, close) === "\n  "
    ? `${w.text.slice(0, close - 3)},${ROW_BREAK}${rowText}${w.text.slice(close - 3)}`
    : null;
}

/** The library opened to have one row appended to it, inside the project's mutation gate. */
export interface LibraryAppend {
  /** The row the library lists under `id` (the first, as a search of its rows would find). */
  find(id: unknown): Record<string, unknown> | undefined;
  /** Commit the library with `row` appended, announced as the one row it gained where the views
   *  can be told so ({@link openLibraryForAppend}): false, with nothing written, once the
   *  project's session has ended. Call once. */
  append(row: LibraryClip): Promise<boolean>;
}

/** The library could not be read, so an append to it changed nothing. A read that failed was taken
 *  for an empty library and the film written as its only row: every film linked before it was gone
 *  from the project, and another program holding the file for a moment was enough (review-230 r4
 *  of backlog#740, blocker 1). */
export class LibraryReadError extends ArtDaddyError {
  readonly code = "library_unreadable";
  constructor(cause: unknown) {
    super("Could not read the project's library, so nothing was changed. Try again.", { cause });
    this.name = "LibraryReadError";
  }
}

/** How many rows appends parsed out of the library's text: whether a run of appends reads the
 *  library whole once, or once per row. */
export const libraryAppendWork = { parsed: 0 };

/** The library's text, read ONCE for an append: whatever the append finds, compares or writes comes
 *  from these bytes, so no second read can fail and be taken for an empty library. Null only when
 *  the disk is sure the library is not there; a read that failed for any other reason (another
 *  program holds the file, the disk did not answer, or cannot tell whether the file is there)
 *  throws {@link LibraryReadError}. */
async function readForAppend(store: ProjectStoreAccess, path: string): Promise<string | null> {
  try {
    return await store.readText(path);
  } catch (e) {
    if (await store.existsSure(path).catch(() => true)) throw new LibraryReadError(e);
    return null;
  }
}

function parseCatalog(text: string): Catalog {
  const cat = JSON.parse(text) as Catalog;
  libraryAppendWork.parsed += Array.isArray(cat?.clips) ? cat.clips.length : 0;
  return cat;
}

/** The catalog `text` holds; an empty one when there is no library. Bytes that are not JSON are
 *  kept aside and the library started again, as reading it always did
 *  ({@link ProjectStoreAccess.readJson}): what they held can still be recovered from the copy. */
async function catalogIn(
  store: ProjectStoreAccess,
  path: string,
  text: string | null,
): Promise<Catalog> {
  if (text !== null) {
    try {
      return parseCatalog(text);
    } catch {
      await store.keepDamagedAside(path, text);
    }
  }
  return { version: 1, clips: [], folders: [] };
}

/** Open the library to append a row, as {@link writeLibraryCatalog} would write it. The library is
 *  read once, and the append works from those bytes; one that cannot be read throws
 *  {@link LibraryReadError} and nothing is written. Bytes that are the text this window last
 *  appended a row to are not parsed or serialized again: the row is spliced into them. Parsed and
 *  written out whole for each film, a folder link cost 1 + 2 + ... + N rows over the folder
 *  (review-230 r2 of backlog#740, R2-1). The text is still read and written whole once per row, as
 *  an atomic write of one file must.
 *
 *  Only an append spliced into this window's own last write is announced as the row it added: every
 *  view of the window was told each revision up to that one. Appended to anything else (a library
 *  another window or program wrote since, or one this window has not written), it is announced as a
 *  change to read whole, so no view adds a row to a library it does not show (review-230 r4,
 *  blocker 2). */
export async function openLibraryForAppend(store: ProjectStoreAccess): Promise<LibraryAppend> {
  const path = libraryCatalogPath(store);
  const text = await readForAppend(store, path);
  const last = written.get(path);
  if (last && text === last.text) {
    return {
      find: (id) => last.byId.get(id),
      append: async (row) => {
        const spliced = withRowAppended(last, row);
        if (spliced === null)
          return appendWhole(store, path, parseCatalog(last.text), row, last.rev);
        written.delete(path);
        const wrote = await commitText(store, path, spliced, { base: last.rev, row });
        if (wrote === null) return false;
        if (!last.byId.has(row.id)) last.byId.set(row.id, asWritten(row));
        keepWritten(path, {
          text: spliced,
          rev: wrote,
          tail: last.tail,
          count: last.count + 1,
          byId: last.byId,
        });
        return true;
      },
    };
  }
  const cat = await catalogIn(store, path, text);
  cat.clips ??= [];
  return {
    find: (id) => cat.clips!.find((c) => c && c.id === id),
    append: (row) => appendWhole(store, path, cat, row, null),
  };
}

/** `cat` with `row` appended, written out whole: announced as that row added to revision `base`,
 *  or with no `base` as a change to read whole. */
async function appendWhole(
  store: ProjectStoreAccess,
  path: string,
  cat: Catalog,
  row: LibraryClip,
  base: number | null,
): Promise<boolean> {
  cat.clips ??= [];
  cat.clips.push(row as Record<string, unknown>);
  const text = JSON.stringify(cat, null, 2);
  written.delete(path);
  const wrote = await commitText(store, path, text, base === null ? null : { base, row });
  if (wrote === null) return false;
  // A library whose top level is an array keeps no clips when written (as before): never spliced into.
  if (Array.isArray(cat)) return true;
  const after = textAfterClips(cat);
  if (after === null || !text.endsWith(`]${after}`)) return true;
  const byId = new Map<unknown, Record<string, unknown>>();
  for (const c of cat.clips)
    if (c && !byId.has(c.id)) byId.set(c.id, c === row ? asWritten(row) : c);
  keepWritten(path, { text, rev: wrote, tail: after.length, count: cat.clips.length, byId });
  return true;
}
