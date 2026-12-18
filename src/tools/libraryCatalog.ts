// The library catalog's one write. Every writer (import, generation, library_op, relink, copy into
// project) commits here, so every committed change is announced: the editor's offline list, its
// indexer, the preview's resolved URLs and the library panel all follow the announcement. Relink
// wrote around it and told nobody, so a relinked file stayed "offline" until the project reopened.
import { notifyLibraryChanged } from "./libraryAnnounce";
import { INTERNAL_DIR, joinPath, type LibraryClip, type ProjectStoreAccess } from "./store";

export { holdLibraryAnnouncements, notifyLibraryChanged } from "./libraryAnnounce";

export function libraryCatalogPath(store: ProjectStoreAccess): string {
  return joinPath(store.projectDir, INTERNAL_DIR, "library.json");
}

/** Write the catalog atomically, abandoned (false) once the project's session has ended, and
 *  announce it when it lands. Callers commit inside the project's mutation gate. `added` is for a
 *  write whose ONLY change is appending those rows: the announcement then carries them, and the
 *  listeners add them instead of reading the whole library again. Any other write omits it. */
export async function writeLibraryCatalog(
  store: ProjectStoreAccess,
  catalog: unknown,
  added?: readonly LibraryClip[],
): Promise<boolean> {
  const path = libraryCatalogPath(store);
  written.delete(path);
  return commitText(store, path, JSON.stringify(catalog, null, 2), added);
}

async function commitText(
  store: ProjectStoreAccess,
  path: string,
  text: string,
  added?: readonly LibraryClip[],
): Promise<boolean> {
  const committed = await store.writeTextAtomic(path, text, () => store.sessionLive());
  if (committed) notifyLibraryChanged(added ? { dir: store.projectDir, rows: added } : undefined);
  return committed;
}

interface Catalog {
  version?: number;
  clips?: Record<string, unknown>[];
  folders?: unknown[];
}

/** A catalog as a row was last appended to it here: the text written, where its clips array ends
 *  (the characters after the array's closing bracket), how many rows it holds, and its rows by id. */
interface Written {
  text: string;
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
  /** Commit the library with `row` appended, announced as the one row it gained: false, with
   *  nothing written, once the project's session has ended. Call once. */
  append(row: LibraryClip): Promise<boolean>;
}

/** Open the library to append a row, as {@link writeLibraryCatalog} would write it. A library this
 *  window appended the last row to, and that nothing changed since, is not parsed or serialized
 *  again: its text is read, compared with what was written, and the row spliced into it. Parsed and
 *  written out whole for each film, a folder link cost 1 + 2 + ... + N rows over the folder
 *  (review-230 r2 of backlog#740, R2-1). The text is still read and written whole once per row, as
 *  an atomic write of one file must. */
export async function openLibraryForAppend(store: ProjectStoreAccess): Promise<LibraryAppend> {
  const path = libraryCatalogPath(store);
  const last = written.get(path);
  if (last && (await store.readText(path).catch(() => null)) === last.text) {
    return {
      find: (id) => last.byId.get(id),
      append: async (row) => {
        const text = withRowAppended(last, row);
        if (text === null) return appendWhole(store, path, JSON.parse(last.text) as Catalog, row);
        written.delete(path);
        const committed = await commitText(store, path, text, [row]);
        if (committed) {
          if (!last.byId.has(row.id)) last.byId.set(row.id, asWritten(row));
          keepWritten(path, { text, tail: last.tail, count: last.count + 1, byId: last.byId });
        }
        return committed;
      },
    };
  }
  const cat = await store.readJson<Catalog>(path, { version: 1, clips: [], folders: [] });
  cat.clips ??= [];
  return {
    find: (id) => cat.clips!.find((c) => c && c.id === id),
    append: (row) => appendWhole(store, path, cat, row),
  };
}

async function appendWhole(
  store: ProjectStoreAccess,
  path: string,
  cat: Catalog,
  row: LibraryClip,
): Promise<boolean> {
  cat.clips ??= [];
  cat.clips.push(row as Record<string, unknown>);
  const text = JSON.stringify(cat, null, 2);
  written.delete(path);
  const committed = await commitText(store, path, text, [row]);
  // A library whose top level is an array keeps no clips when written (as before): never spliced into.
  if (!committed || Array.isArray(cat)) return committed;
  const after = textAfterClips(cat);
  if (after === null || !text.endsWith(`]${after}`)) return committed;
  const byId = new Map<unknown, Record<string, unknown>>();
  for (const c of cat.clips)
    if (c && !byId.has(c.id)) byId.set(c.id, c === row ? asWritten(row) : c);
  keepWritten(path, { text, tail: after.length, count: cat.clips.length, byId });
  return committed;
}
