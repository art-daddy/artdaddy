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

/** What placing rows in a {@link LibraryTree} cost: the nodes looked at to find where each goes
 *  (`visited`), and the node slots it copied into new lists, the lists it published included
 *  (`copied`). Read by the folder-link test (tools/import.folderLink.test.ts), which bounds both per film. */
export const libraryTreeWork = { visited: 0, copied: 0 };

/** How many nodes a block of a {@link LibraryTree} holds before it is split in two. */
export const TREE_BLOCK = 32;

/** A run of the tree's nodes, in order. A block is never changed: a row that goes into it makes a
 *  new one under the same key, and every other block stays the same object, so a view that keeps
 *  what it drew by block redraws only the block that changed. */
export interface TreeBlock {
  readonly key: number;
  readonly nodes: readonly FileNode[];
}

/** The project's tree as a view gets it: every node in order, in {@link TreeBlock}s. */
export interface ShownTree {
  readonly blocks: readonly TreeBlock[];
  /** How many nodes the blocks hold. */
  readonly size: number;
}

export const NO_TREE: ShownTree = { blocks: [], size: 0 };

/** Every node of `tree`, in order: a new list, for a reader that wants one list (the chat's @
 *  list builds it when it opens, not each time the tree changes). */
export function treeNodes(tree: ShownTree): FileNode[] {
  return tree.blocks.flatMap((b) => b.nodes);
}

/** The project's tree, kept so that the rows the library gains go into it by their keys: a node is
 *  found by its path in a map and placed by a binary search of the sorted blocks, so a row costs a
 *  few looks whatever the size of the library. Found by a pass over the whole list, and placed by
 *  another, each of a folder's films looked at every node linked before it: 1 + 2 + ... + N over
 *  the folder (review-230 r2, R2-1). And the tree is published by blocks, a row copying the block it
 *  goes into and the list of blocks, never every node: a copy of the whole list for each film, in
 *  each view that follows it, was the same 1 + 2 + ... + N (review-230 r3, finding 1). */
export class LibraryTree {
  private blocks: TreeBlock[] = [];
  private size = 0;
  private nextKey = 0;
  /** Each path's node, while the path names one node only. */
  private readonly byPath = new Map<string, FileNode>();
  /** Paths more than one node has (a library listing a row twice): found the slow way. */
  private readonly shared = new Set<string>();
  private onDisk: number;

  constructor(
    tree: readonly FileNode[],
    private readonly blockSize = TREE_BLOCK,
  ) {
    for (let at = 0; at < tree.length; at += blockSize)
      this.blocks.push({ key: this.nextKey++, nodes: tree.slice(at, at + blockSize) });
    libraryTreeWork.copied += tree.length;
    this.size = tree.length;
    for (const n of tree) {
      if (this.byPath.has(n.path)) this.shared.add(n.path);
      else this.byPath.set(n.path, n);
    }
    for (const p of this.shared) this.byPath.delete(p);
    this.onDisk = onDiskCount(tree);
  }

  /** The tree as it is now, every node in one new list. */
  list(): FileNode[] {
    return treeNodes(this.shown());
  }

  /** The tree as it is now, for a view: a new list of blocks each time (a view compares by identity),
   *  each block the same object as before unless a row went into it. */
  shown(): ShownTree {
    libraryTreeWork.copied += this.blocks.length;
    return { blocks: this.blocks.slice(), size: this.size };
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
      libraryTreeWork.visited += this.size;
      for (let block = 0; block < this.blocks.length; block++) {
        const at = this.blocks[block].nodes.findIndex((n) => n.path === path);
        if (at < 0) continue;
        this.dropAt(block, at);
        break;
      }
      const left: FileNode[] = [];
      for (const b of this.blocks) for (const n of b.nodes) if (n.path === path) left.push(n);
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
    let { block, at } = this.find(node, false);
    while (block >= 0 && block < this.blocks.length) {
      const nodes = this.blocks[block].nodes;
      if (at >= nodes.length) {
        block += 1;
        at = 0;
      } else if (nodes[at] === node) {
        this.dropAt(block, at);
        return;
      } else {
        libraryTreeWork.visited += 1;
        at += 1;
      }
    }
  }

  /** `node` after every node it does not come before, as a sort of the whole list that keeps equal
   *  names in the order they were listed would put it. */
  private insert(node: FileNode): void {
    const { block, at } = this.find(node, true);
    if (block < 0) this.blocks.push({ key: this.nextKey++, nodes: [node] });
    else {
      const b = this.blocks[block];
      const nodes = [...b.nodes.slice(0, at), node, ...b.nodes.slice(at)];
      libraryTreeWork.copied += nodes.length;
      if (nodes.length > 2 * this.blockSize) {
        const half = nodes.length >>> 1;
        libraryTreeWork.copied += nodes.length;
        this.blocks.splice(
          block,
          1,
          { key: b.key, nodes: nodes.slice(0, half) },
          { key: this.nextKey++, nodes: nodes.slice(half) },
        );
      } else this.blocks[block] = { key: b.key, nodes };
    }
    this.size += 1;
    if (this.byPath.has(node.path) || this.shared.has(node.path)) {
      this.byPath.delete(node.path);
      this.shared.add(node.path);
    } else this.byPath.set(node.path, node);
  }

  /** The node at `at` of block `block` out of the tree, in a new block. */
  private dropAt(block: number, at: number): void {
    const b = this.blocks[block];
    const nodes = [...b.nodes.slice(0, at), ...b.nodes.slice(at + 1)];
    libraryTreeWork.copied += nodes.length;
    if (nodes.length === 0) this.blocks.splice(block, 1);
    else this.blocks[block] = { key: b.key, nodes };
    this.size -= 1;
  }

  /** Where the first node that comes after `node` is (`after`), or the first that does not come
   *  before it: its block and its place in that block, or the end of the last block when no node
   *  is (block -1 while the tree is empty). A binary search of the blocks by their last nodes, then
   *  of the one block. */
  private find(node: FileNode, after: boolean): { block: number; at: number } {
    const past = (n: FileNode): boolean => {
      libraryTreeWork.visited += 1;
      const c = compareNodes(n, node);
      return after ? c > 0 : c >= 0;
    };
    let lo = 0;
    let hi = this.blocks.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      const nodes = this.blocks[mid].nodes;
      if (past(nodes[nodes.length - 1])) hi = mid;
      else lo = mid + 1;
    }
    if (lo === this.blocks.length) {
      const last = lo - 1;
      return { block: last, at: last < 0 ? 0 : this.blocks[last].nodes.length };
    }
    const nodes = this.blocks[lo].nodes;
    let l = 0;
    let h = nodes.length - 1;
    while (l < h) {
      const m = (l + h) >>> 1;
      if (past(nodes[m])) h = m;
      else l = m + 1;
    }
    return { block: lo, at: l };
  }
}

/** `tree` with the rows its library gained, as walking the project again would show it, or null
 *  when only that walk can say (see {@link LibraryTree.add}). `offline` holds the ids of the rows
 *  whose linked file is gone. `tree` itself is left as it was. `blockSize` is for tests. */
export function withLibraryRows(
  tree: readonly FileNode[],
  rows: readonly LibraryClip[],
  offline: ReadonlySet<string>,
  blockSize = TREE_BLOCK,
): FileNode[] | null {
  const keyed = new LibraryTree(tree, blockSize);
  return keyed.add(rows, offline) ? keyed.list() : null;
}
