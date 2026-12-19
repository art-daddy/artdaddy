// The library catalog's one write. Every writer (import, generation, library_op, relink, copy into
// project) commits here, so every committed change is announced: the editor's offline list, its
// indexer, the preview's resolved URLs and the library panel all re-read on the announcement. Relink
// wrote around it and told nobody, so a relinked file stayed "offline" until the project reopened.
import { ArtDaddyError } from "../lib/errors";
import { notifyLibraryChanged } from "./libraryAnnounce";
import { INTERNAL_DIR, joinPath, type LibraryClip, type ProjectStoreAccess } from "./store";

export { holdLibraryAnnouncements, notifyLibraryChanged } from "./libraryAnnounce";

export function libraryCatalogPath(store: ProjectStoreAccess): string {
  return joinPath(store.projectDir, INTERNAL_DIR, "library.json");
}

/** Write the catalog atomically, abandoned (false) once the project's session has ended, and
 *  announce it when it lands. Callers commit inside the project's mutation gate. */
export async function writeLibraryCatalog(
  store: ProjectStoreAccess,
  catalog: unknown,
): Promise<boolean> {
  const committed = await store.writeTextAtomic(
    libraryCatalogPath(store),
    JSON.stringify(catalog, null, 2),
    () => store.sessionLive(),
  );
  if (committed) notifyLibraryChanged();
  return committed;
}

interface Catalog {
  version?: number;
  clips?: Record<string, unknown>[];
  folders?: unknown[];
}

/** The library opened to have one row appended to it, inside the project's mutation gate. */
export interface LibraryAppend {
  /** The row the library lists under `id` (the first, as a search of its rows would find). */
  find(id: unknown): Record<string, unknown> | undefined;
  /** Commit the library with `row` appended ({@link writeLibraryCatalog}): false, with nothing
   *  written, once the project's session has ended. Call once. */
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

/** The library's text, read ONCE for an append: whatever the append finds or writes comes from these
 *  bytes, so no second read can fail and be taken for an empty library. Null only when the disk is
 *  sure the library is not there; a read that failed for any other reason (another program holds the
 *  file, the disk did not answer, or cannot tell whether the file is there) throws
 *  {@link LibraryReadError}. */
async function readForAppend(store: ProjectStoreAccess, path: string): Promise<string | null> {
  try {
    return await store.readText(path);
  } catch (e) {
    if (await store.existsSure(path).catch(() => true)) throw new LibraryReadError(e);
    return null;
  }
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
      return JSON.parse(text) as Catalog;
    } catch {
      await store.keepDamagedAside(path, text);
    }
  }
  return { version: 1, clips: [], folders: [] };
}

/** Open the library to append a row, as {@link writeLibraryCatalog} writes it. The library is read
 *  once, and the append works from those bytes; one that cannot be read throws
 *  {@link LibraryReadError} and nothing is written. The library is parsed and written whole for each
 *  row, as an atomic write of one file must (the cost of a big folder: backlog#884). */
export async function openLibraryForAppend(store: ProjectStoreAccess): Promise<LibraryAppend> {
  const path = libraryCatalogPath(store);
  const cat = await catalogIn(store, path, await readForAppend(store, path));
  cat.clips ??= [];
  return {
    find: (id) => cat.clips!.find((c) => c && c.id === id),
    append: async (row) => {
      cat.clips!.push(row as Record<string, unknown>);
      return writeLibraryCatalog(store, cat);
    },
  };
}
