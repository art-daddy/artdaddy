// The project's file tree, kept current from the library's announcements (tools/libraryAnnounce.ts) for
// the library panel and the chat's file list. Read whole when it opens or when only that can say what
// changed; the rows an import adds go into the tree already shown. Each of them re-read the whole
// project on every file a folder import added (review-230 of backlog#740).
import type { FileNode } from "../api/types";
import { LibraryFollower, libraryRowsChanged } from "../tools/libraryAnnounce";
import type { ProjectStoreAccess } from "../tools/store";
import { desktopStore } from "./desktop";
import { listProjectFiles } from "./files";
import { LibraryTree, type ShownTree } from "./libraryNodes";

/** Follow `projectId`'s file tree: `tree` hears it as it is now and after every change, `failed` when
 *  reading it whole failed (what was shown stays, and it is read again: libraryAnnounce.ts). One read
 *  or change at a time, in order, so an older read never replaces a newer tree. The rows an import
 *  adds go in by their keys (lib/libraryNodes.ts LibraryTree), not by a pass over the tree each, and
 *  the tree is told by blocks: only the block a row went into is new, so a view redraws that block
 *  and not the whole list for every film of a folder (review-230 r3, finding 1). `store` is
 *  injectable for tests. Returns the stop. */
export function followProjectFiles(
  projectId: string,
  view: { tree: (tree: ShownTree) => void; failed?: (error: unknown) => void },
  store: () => ProjectStoreAccess | null = () => desktopStore(projectId),
): () => void {
  let alive = true;
  let shown: LibraryTree | null = null;
  /** The store the tree shown was read from: a store that changed since is read whole. */
  let readFrom: ProjectStoreAccess | null = null;
  const readWhole = async (): Promise<void> => {
    const from = store();
    let tree: FileNode[];
    try {
      tree = await listProjectFiles(projectId, from);
    } catch (e) {
      if (alive) view.failed?.(e);
      throw e;
    }
    if (!alive) return;
    shown = new LibraryTree(tree);
    readFrom = from;
    view.tree(shown.shown());
  };
  const follower = new LibraryFollower({
    live: () => alive,
    full: readWhole,
    rows: async (rows) => {
      const from = store();
      if (!shown || !from || from !== readFrom) return readWhole();
      const offline = await from.offlineIds(rows.filter((c) => c.external));
      if (!alive) return;
      if (!shown.add(rows, offline)) {
        shown = null;
        return readWhole();
      }
      view.tree(shown.shown());
    },
  });
  const onChanged = (e: Event): void => {
    const from = store();
    const rows = from ? libraryRowsChanged(e, from.projectDir) : null;
    if (rows === null) void follower.full();
    else if (rows.length) void follower.add(rows);
  };
  window.addEventListener("artdaddy:files-changed", onChanged);
  void follower.full();
  return () => {
    alive = false;
    follower.stop();
    window.removeEventListener("artdaddy:files-changed", onChanged);
  };
}
