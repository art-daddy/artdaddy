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

/** What placing rows in a {@link LibraryTree} cost: the nodes looked at to find where each goes.
 *  Read by the folder-link test (tools/import.folderLink.test.ts), which bounds it per film. */
export const libraryTreeWork = { visited: 0 };

/** The project's tree, kept so that the rows the library gains go into it by their keys: a node is
 *  found by its path in a map and placed by a binary search of the sorted list, so a row costs a
 *  few looks whatever the size of the library. Found by a pass over the whole list, and placed by
 *  another, each of a folder's films looked at every node linked before it: 1 + 2 + ... + N over
 *  the folder (review-230 r2, R2-1). */
export class LibraryTree {
  private readonly nodes: FileNode[];
  /** Each path's node, while the path names one node only. */
  private readonly byPath = new Map<string, FileNode>();
  /** Paths more than one node has (a library listing a row twice): found the slow way. */
  private readonly shared = new Set<string>();
  private onDisk: number;

  constructor(tree: readonly FileNode[]) {
    this.nodes = [...tree];
    for (const n of this.nodes) {
      if (this.byPath.has(n.path)) this.shared.add(n.path);
      else this.byPath.set(n.path, n);
    }
    for (const p of this.shared) this.byPath.delete(p);
    this.onDisk = onDiskCount(this.nodes);
  }

  /** The tree as it is now: a new list each time, for a view that compares lists by identity. */
  list(): FileNode[] {
    return this.nodes.slice();
  }

  /** Add the rows the library gained, as walking the project again would show them. False when only
   *  that walk can say: a row that is neither linked nor a file directly inside library/, a file name
   *  the walk hides, or a tree at the walk's limit. The tree is then not to be used again. */
  add(rows: readonly LibraryClip[], offline: ReadonlySet<string>): boolean {
    for (const c of rows) {
      if (!c || typeof c.id !== "string" || !c.id) return false;
      if (c.external) {
        const node = linkedNode(c, offline.has(c.id));
        this.remove(node.path);
        this.insert(node);
        continue;
      }
      const m = COPIED.exec(String(c.path ?? "").replace(/\\/g, "/"));
      if (!m) return false;
      const name = m[1];
      if (name.startsWith(".") || name === "library.json") return false;
      const path = `library/${name}`;
      libraryTreeWork.visited += 1;
      if (this.byPath.has(path) || this.shared.has(path)) continue;
      // The walk counts the library folder itself, then everything in it.
      if (1 + this.onDisk + 1 > MAX_ENTRIES) return false;
      this.onDisk += 1;
      this.insert({ name, path, type: "file" });
    }
    return true;
  }

  /** The first node with `path` out of the list, as a walk listing the row again would leave it. */
  private remove(path: string): void {
    libraryTreeWork.visited += 1;
    if (this.shared.has(path)) {
      const at = this.nodes.findIndex((n) => n.path === path);
      libraryTreeWork.visited += this.nodes.length;
      if (at >= 0) this.nodes.splice(at, 1);
      const left = this.nodes.filter((n) => n.path === path);
      if (left.length <= 1) {
        this.shared.delete(path);
        if (left.length === 1) this.byPath.set(path, left[0]);
      }
      return;
    }
    const node = this.byPath.get(path);
    if (!node) return;
    this.byPath.delete(path);
    // Nodes that sort equal sit together: search to the first of them, then step to this one.
    let at = this.firstNotBefore(node);
    while (at < this.nodes.length && this.nodes[at] !== node) {
      libraryTreeWork.visited += 1;
      at += 1;
    }
    if (at < this.nodes.length) this.nodes.splice(at, 1);
  }

  /** `node` after every node it does not come before, as a sort of the whole list that keeps equal
   *  names in the order they were listed would put it. */
  private insert(node: FileNode): void {
    let lo = 0;
    let hi = this.nodes.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      libraryTreeWork.visited += 1;
      if (compareNodes(this.nodes[mid], node) > 0) hi = mid;
      else lo = mid + 1;
    }
    this.nodes.splice(lo, 0, node);
    if (this.byPath.has(node.path) || this.shared.has(node.path)) {
      this.byPath.delete(node.path);
      this.shared.add(node.path);
    } else this.byPath.set(node.path, node);
  }

  /** The index of the first node that does not come before `node`. */
  private firstNotBefore(node: FileNode): number {
    let lo = 0;
    let hi = this.nodes.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      libraryTreeWork.visited += 1;
      if (compareNodes(this.nodes[mid], node) < 0) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }
}

/** `tree` with the rows its library gained, as walking the project again would show it, or null
 *  when only that walk can say (see {@link LibraryTree.add}). `offline` holds the ids of the rows
 *  whose linked file is gone. `tree` itself is left as it was. */
export function withLibraryRows(
  tree: readonly FileNode[],
  rows: readonly LibraryClip[],
  offline: ReadonlySet<string>,
): FileNode[] | null {
  const keyed = new LibraryTree(tree);
  return keyed.add(rows, offline) ? keyed.list() : null;
}
