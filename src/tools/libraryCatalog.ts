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
  const committed = await store.writeTextAtomic(
    libraryCatalogPath(store),
    JSON.stringify(catalog, null, 2),
    () => store.sessionLive(),
  );
  if (committed) notifyLibraryChanged(added ? { dir: store.projectDir, rows: added } : undefined);
  return committed;
}
