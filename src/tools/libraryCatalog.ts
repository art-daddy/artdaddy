// The library catalog's one write. Every writer (import, generation, library_op, relink, copy into
// project) commits here, so every committed change is announced: the editor's offline list, its
// indexer, the preview's resolved URLs and the library panel all re-read on the announcement. Relink
// wrote around it and told nobody, so a relinked file stayed "offline" until the project reopened.
import { notifyLibraryChanged } from "./libraryAnnounce";
import { INTERNAL_DIR, joinPath, type ProjectStoreAccess } from "./store";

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
