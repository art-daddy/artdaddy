// How the library's rows show in the project's file tree (lib/files.ts), and how the rows an import
// adds go into a tree already shown without walking the project again. The library panel and the
// chat's file list re-read the whole project on every file a folder import added, 1 + 2 + ... + N
// rows over the folder (review-230 of backlog#740). Pure: no filesystem, no store.
import type { FileNode } from "../api/types";
import type { LibraryClip } from "../tools/store";

/** The most entries the walk of the project lists (lib/files.ts). */
export const MAX_ENTRIES = 4000;

/** Folders first, then by name whatever its case: the order the walk lists a folder in. */
export function compareNodes(
  a: Pick<FileNode, "type" | "name">,
  b: Pick<FileNode, "type" | "name">,
): number {
  if (a.type !== b.type) return a.type === "dir" ? -1 : 1;
  const an = a.name.toLowerCase();
  const bn = b.name.toLowerCase();
  return an < bn ? -1 : an > bn ? 1 : 0;
}

/** The node of a row linked where the person keeps it. No file under library/ is it, so the catalog
 *  is the only record it exists; it is keyed by its media id, which resolveRef maps back to the file,
 *  so preview, @mention and drag all keep working. `offline` when the file is gone. */
export function linkedNode(c: LibraryClip, offline: boolean): FileNode {
  return {
    name:
      c.filename ||
      String(c.path ?? "")
        .split(/[\\/]/)
        .pop() ||
      c.id,
    path: c.id,
    type: "file",
    offline,
    ...(typeof c.notes === "string" && c.notes.trim() ? { note: c.notes } : {}),
  };
}

/** A copied row's file, directly inside library/. */
const COPIED = /^library\/([^/]+)$/;

function onDiskCount(nodes: readonly FileNode[]): number {
  let n = 0;
  for (const node of nodes) {
    if (!node.path.startsWith("library/")) continue;
    n += 1 + (node.children ? onDiskCount(node.children) : 0);
  }
  return n;
}

/** Where `node` goes in `nodes`: after every node it does not come before, as a sort of the whole
 *  list that keeps equal names in the order they were listed would put it. */
function insertSorted(nodes: FileNode[], node: FileNode): void {
  let at = nodes.length;
  while (at > 0 && compareNodes(nodes[at - 1], node) > 0) at -= 1;
  nodes.splice(at, 0, node);
}

/** `tree` with the rows its library gained, as walking the project again would show it, or null
 *  when only that walk can say: a row that is neither linked nor a file directly inside library/,
 *  a file name the walk hides, or a tree at the walk's limit. `offline` holds the ids of the rows
 *  whose linked file is gone. `tree` itself is left as it was. */
export function withLibraryRows(
  tree: readonly FileNode[],
  rows: readonly LibraryClip[],
  offline: ReadonlySet<string>,
): FileNode[] | null {
  const out = [...tree];
  let onDisk: number | null = null;
  for (const c of rows) {
    if (!c || typeof c.id !== "string" || !c.id) return null;
    if (c.external) {
      const node = linkedNode(c, offline.has(c.id));
      const at = out.findIndex((n) => n.path === node.path);
      if (at >= 0) out.splice(at, 1);
      insertSorted(out, node);
      continue;
    }
    const m = COPIED.exec(String(c.path ?? "").replace(/\\/g, "/"));
    if (!m) return null;
    const name = m[1];
    if (name.startsWith(".") || name === "library.json") return null;
    const path = `library/${name}`;
    if (out.some((n) => n.path === path)) continue;
    // The walk counts the library folder itself, then everything in it.
    onDisk ??= onDiskCount(out);
    if (1 + onDisk + 1 > MAX_ENTRIES) return null;
    onDisk += 1;
    insertSorted(out, { name, path, type: "file" });
  }
  return out;
}
