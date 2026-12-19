// The project's file tree, kept current from the library's announcements (tools/libraryAnnounce.ts) for
// the library panel and the chat's file list: read whole when it opens and on every announcement.
import type { FileNode } from "../api/types";
import { LibraryFollower } from "../tools/libraryAnnounce";
import type { ProjectStoreAccess } from "../tools/store";
import { desktopStore } from "./desktop";
import { listProjectFiles } from "./files";

/** Follow `projectId`'s file tree: `tree` hears it as it is now and after every change, `failed` when
 *  reading it failed (what was shown stays, and it is read again: libraryAnnounce.ts). One read at a
 *  time, so an older read never replaces a newer tree. `store` is injectable for tests. Returns the
 *  stop. */
export function followProjectFiles(
  projectId: string,
  view: { tree: (tree: FileNode[]) => void; failed?: (error: unknown) => void },
  store: () => ProjectStoreAccess | null = () => desktopStore(projectId),
): () => void {
  let alive = true;
  const follower = new LibraryFollower({
    live: () => alive,
    full: async () => {
      let tree: FileNode[];
      try {
        tree = await listProjectFiles(projectId, store());
      } catch (e) {
        if (alive) view.failed?.(e);
        throw e;
      }
      if (alive) view.tree(tree);
    },
  });
  const onChanged = (): void => void follower.full();
  window.addEventListener("artdaddy:files-changed", onChanged);
  void follower.full();
  return () => {
    alive = false;
    follower.stop();
    window.removeEventListener("artdaddy:files-changed", onChanged);
  };
}
