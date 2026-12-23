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
 *  of backlog#740, blocker 1). So was a library read while another writer rewrote it in place: it
 *  was taken for a damaged one, set aside, and the library started again without its rows (review-r2
 *  of the 0.32.2 resolution, F2). And so was such a library that stayed cut short, the same at every
 *  read, for as long as its writer waited: an append no longer sets the library aside or starts it
 *  again at all (review r3 of the 0.32.2 resolution, F1). */
export class LibraryReadError extends ArtDaddyError {
  readonly code = "library_unreadable";
  constructor(cause: unknown) {
    super("Could not read the project's library, so nothing was changed. Try again.", { cause });
    this.name = "LibraryReadError";
  }
}

/** The waits before the library is read again, when a read for an append failed or found text that is not a library:
 *  about a quarter of a second in all. A write of the library is atomic (a file beside it, renamed over it), so no read
 *  sees it half written, except when the rename is refused, as Windows refuses it while another program has the file
 *  open: the write then goes to the file in place (store.ts atomicWriteText), which empties the file before it fills
 *  it, and a read in between finds it empty or cut short. */
const REREAD_WAITS_MS = [20, 60, 150] as const;

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** What a read for an append found: no library (the disk is sure it is not there), or the library. */
type LibraryRead = null | { catalog: Catalog };

/** The library, read for an append: whatever the append finds or writes comes from ONE read of it that parsed, so no
 *  second read can fail and be taken for an empty library. A read that fails, or finds text that is not a library, is
 *  read again after each of {@link REREAD_WAITS_MS}, and the first read that parses is the one used. A library that has
 *  not parsed by the last read throws {@link LibraryReadError}, so nothing is written and nothing is set aside: text that
 *  is the same at every read may be a damaged library, or a writer's file cut short and held so while the writer waits,
 *  and a read cannot tell the two apart (review r3 of the 0.32.2 resolution, F1). An append never sets the library aside
 *  or starts it again. Null only when the disk is sure the library is not there; one whose presence the disk cannot tell
 *  counts as there. */
async function readForAppend(store: ProjectStoreAccess, path: string): Promise<LibraryRead> {
  let cause: unknown;
  for (let read = 0; ; read++) {
    try {
      const text = await store.readText(path);
      try {
        return { catalog: JSON.parse(text) as Catalog };
      } catch (e) {
        cause = e;
      }
    } catch (e) {
      if (!(await store.existsSure(path).catch(() => true))) return null;
      cause = e;
    }
    if (read === REREAD_WAITS_MS.length) break;
    await wait(REREAD_WAITS_MS[read]);
  }
  throw new LibraryReadError(cause);
}

/** Open the library to append a row, as {@link writeLibraryCatalog} writes it. The library is read
 *  for the append ({@link readForAppend}), and the append works from that read; one that cannot be
 *  read throws {@link LibraryReadError} and nothing is written. The library is parsed and written
 *  whole for each row, as an atomic write of one file must (the cost of a big folder: backlog#884). */
export async function openLibraryForAppend(store: ProjectStoreAccess): Promise<LibraryAppend> {
  const read = await readForAppend(store, libraryCatalogPath(store));
  const cat: Catalog = read ? read.catalog : { version: 1, clips: [], folders: [] };
  cat.clips ??= [];
  return {
    find: (id) => cat.clips!.find((c) => c && c.id === id),
    append: async (row) => {
      cat.clips!.push(row as Record<string, unknown>);
      return writeLibraryCatalog(store, cat);
    },
  };
}

/** Whether the library can be read, asked before an append puts anything of its own on disk: one that cannot be read
 *  throws {@link LibraryReadError}, as {@link openLibraryForAppend} would, and nothing is written. Nothing is kept from
 *  this read, so the library is opened for the row only after the waits that follow it: a writer outside the gate can
 *  commit during them, and a row appended to the library as it was before them drops what that writer added. */
export async function checkLibraryReadable(store: ProjectStoreAccess): Promise<void> {
  await readForAppend(store, libraryCatalogPath(store));
}
