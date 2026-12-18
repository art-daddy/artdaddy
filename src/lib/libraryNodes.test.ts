// The library panel and the chat's file list add the rows an import gained to the tree they show, instead of walking the
// whole project again on every file of a folder (review-230 of backlog#740). The rule that must hold: the tree they get
// is the one the walk would give (lib/files.ts, run here over a real store), or they are told only the walk can say.
import fc from "fast-check";
import { describe, expect, it } from "vitest";

import type { FileNode } from "../api/types";
import { listProjectFiles } from "./files";
import {
  LibraryTree,
  MAX_ENTRIES,
  TREE_BLOCK,
  type TreeBlock,
  treeNodes,
  withLibraryRows,
} from "./libraryNodes";
import { joinPath, type DirEntry, type LibraryClip, ProjectStoreAccess } from "../tools/store";

const DIR = "C:/proj";
const FOLDER = "Clips";

/** A project as the walk and the library see it. */
interface Project {
  /** Files directly in library/, each with its row. */
  copied: LibraryClip[];
  /** Files in library/Clips/. */
  inFolder: string[];
  /** Rows of files linked where they lie. */
  linked: LibraryClip[];
  /** The linked files that are on disk. */
  present: Set<string>;
}

function storeOf(p: Project): ProjectStoreAccess {
  const file = (name: string): DirEntry => ({ name, isDirectory: false });
  const tree: Record<string, DirEntry[]> = {
    [DIR]: [
      { name: "library", isDirectory: true },
      { name: "internals", isDirectory: true },
    ],
    [`${DIR}/library`]: [
      ...p.copied.map((c) => file(c.path.slice("library/".length))),
      ...(p.inFolder.length ? [{ name: FOLDER, isDirectory: true }] : []),
    ],
    [`${DIR}/library/${FOLDER}`]: p.inFolder.map(file),
  };
  const catalog = joinPath(DIR, "internals", "library.json");
  const text = JSON.stringify({ version: 1, clips: [...p.copied, ...p.linked], folders: [] });
  return new ProjectStoreAccess(DIR, {
    readDir: async (d) => tree[d] ?? [],
    exists: async (f) => joinPath(f) === catalog || p.present.has(joinPath(f)),
    readTextFile: async (f) => {
      if (joinPath(f) !== catalog) throw new Error(`ENOENT ${f}`);
      return text;
    },
    writeTextFile: async () => undefined,
    mkdir: async () => undefined,
  });
}

const copiedRow = (id: string, name: string): LibraryClip => ({
  id,
  filename: name,
  path: `library/${name}`,
  kind: "video",
});
const linkedRow = (id: string, name: string, notes?: string): LibraryClip => ({
  id,
  filename: name,
  path: `E:/footage/${name}`,
  kind: "video",
  external: true,
  ...(notes === undefined ? {} : { notes }),
});

/** What each file is to the import: there before it and not announced, added by it, or there before and announced again
 *  (an import of the same bytes), linked files on disk or gone. A file not announced keeps its state: what it does in
 *  between is for a whole read (the follower's `full`). */
const ROLES = [
  "copied",
  "inFolder",
  "linked",
  "gone",
  "newCopied",
  "newLinked",
  "newGone",
  "copiedAgain",
  "linkedAgain",
  "goneSince",
] as const;

const NAME = fc.stringMatching(/^[A-Za-z0-9][A-Za-z0-9 _-]{0,5}\.(mp4|MOV|wav|png)$/);

describe("the rows an import adds to a library tree already shown", () => {
  it("make the tree the walk of the project would show, whatever the library held and the import added", async () => {
    const files = fc.uniqueArray(
      fc.record({
        name: NAME,
        role: fc.constantFrom(...ROLES),
        notes: fc.constantFrom(undefined, "b-roll", "  "),
      }),
      // Names that differ only in case sort as one name; where such files land is not the walk's to say.
      { selector: (f) => f.name.toLowerCase(), maxLength: 24 },
    );
    await fc.assert(
      fc.asyncProperty(files, fc.integer({ min: 1, max: 4 }), async (plan, blockSize) => {
        const before: Project = { copied: [], inFolder: [], linked: [], present: new Set() };
        const after: Project = { copied: [], inFolder: [], linked: [], present: new Set() };
        const added: LibraryClip[] = [];
        const offline = new Set<string>();
        plan.forEach(({ name, role, notes }, i) => {
          const id = `media_${i}`;
          if (role === "inFolder") {
            before.inFolder.push(name);
            after.inFolder.push(name);
            return;
          }
          if (role === "copied" || role === "newCopied" || role === "copiedAgain") {
            const row = copiedRow(id, name);
            if (role !== "newCopied") before.copied.push(row);
            after.copied.push(row);
            if (role !== "copied") added.push(row);
            return;
          }
          const row = linkedRow(id, name, notes);
          const isNew = role === "newLinked" || role === "newGone";
          if (!isNew) before.linked.push(row);
          after.linked.push(row);
          if (role === "linked" || role === "linkedAgain" || role === "goneSince")
            before.present.add(row.path);
          if (role === "linked" || role === "linkedAgain" || role === "newLinked")
            after.present.add(row.path);
          if (role !== "linked" && role !== "gone") added.push(row);
          if (role === "newGone" || role === "goneSince") offline.add(id);
        });

        const shown = await listProjectFiles("proj", storeOf(before));
        const asShown = JSON.parse(JSON.stringify(shown)) as FileNode[];
        // Blocks of a few nodes, so that rows go into, split and leave blocks among many.
        const next = withLibraryRows(shown, added, offline, blockSize);

        expect(next).toEqual(await listProjectFiles("proj", storeOf(after)));
        expect(shown).toEqual(asShown);
      }),
      { numRuns: 300 },
    );
  });

  it("says only the walk can tell for a row it cannot place, whatever came with it", () => {
    const shown: FileNode[] = [{ name: "a.mp4", path: "library/a.mp4", type: "file" }];
    const fine = linkedRow("media_ok", "ok.mp4");
    for (const row of [
      { path: "library/b.mp4" }, // no id
      { id: "", path: "library/b.mp4" },
      { id: 7, path: "library/b.mp4" },
      { id: "media_b", path: "library/sub/b.mp4" }, // in a folder of the library
      { id: "media_b", path: "library/.b.mp4" }, // a name the walk hides
      { id: "media_b", path: "library/library.json" },
      { id: "media_b", path: "exports/b.mp4" }, // not in the library at all
      { id: "media_b", path: "D:/elsewhere/b.mp4" }, // a file outside the project not marked linked
    ] as unknown as LibraryClip[]) {
      expect(withLibraryRows(shown, [fine, row], new Set()), JSON.stringify(row)).toBeNull();
    }
  });

  it("adds a file while the walk would still list everything, and leaves it to the walk at its limit", async () => {
    const names = (n: number) =>
      Array.from({ length: n }, (_, i) =>
        copiedRow(`media_${i}`, `f${String(i).padStart(4, "0")}.mp4`),
      );
    const added = copiedRow("media_new", "new.mp4");
    // The walk counts the library folder, then each entry in it.
    for (const onDisk of [MAX_ENTRIES - 2, MAX_ENTRIES - 1]) {
      const before = names(onDisk);
      const project = (copied: LibraryClip[]): Project => ({
        copied,
        inFolder: [],
        linked: [],
        present: new Set(),
      });
      const shown = await listProjectFiles("proj", storeOf(project(before)));
      expect(shown).toHaveLength(onDisk);
      const walked = await listProjectFiles("proj", storeOf(project([...before, added])));
      const next = withLibraryRows(shown, [added], new Set());
      if (walked.length === onDisk + 1) expect(next).toEqual(walked);
      else expect(next).toBeNull();
      expect(walked.length === onDisk + 1).toBe(onDisk === MAX_ENTRIES - 2);
    }
  });
});

// A view of the library redrew, and each view copied, the whole tree for every film a folder linked: 1 + 2 + ... + N
// nodes over the folder, and twice the films cost four times the work (review-230 r3, finding 1). A view is told the
// tree by blocks, and only the blocks a row went into are new.
describe("telling a view the rows an import adds", () => {
  /** `films` rows added one at a time (the `order(i)`th film i-th) to a tree of `before` files, each told to a view
   *  as it went in: the node slots the view was told that it did not hold already (a block it holds is the same
   *  object; the list of blocks is new each time) and the most blocks new at once. */
  function told(before: number, films: number, order: (i: number) => number = (i) => i) {
    const name = (i: number): string => `clip-${String(i).padStart(4, "0")}.mp4`;
    const tree = new LibraryTree(
      Array.from({ length: before }, (_, i) => ({
        name: `old-${String(i).padStart(4, "0")}.mp4`,
        path: `media_old_${i}`,
        type: "file" as const,
      })),
    );
    let held = new Set<TreeBlock>(tree.shown().blocks);
    const first = tree.shown().blocks;
    let slots = 0;
    let mostNew = 0;
    for (let i = 0; i < films; i++) {
      const n = order(i);
      expect(tree.add([linkedRow(`media_${n}`, name(n))], new Set())).toBe(true);
      const shown = tree.shown();
      const fresh = shown.blocks.filter((b) => !held.has(b));
      slots += shown.blocks.length + fresh.reduce((s, b) => s + b.nodes.length, 0);
      mostNew = Math.max(mostNew, fresh.length);
      held = new Set(shown.blocks);
      expect(shown.size).toBe(before + i + 1);
    }
    const last = tree.shown().blocks;
    return { slots, mostNew, first, last, paths: treeNodes(tree.shown()).map((n) => n.path) };
  }
  const inOrder = (films: number): string[] =>
    Array.from({ length: films }, (_, i) => `media_${i}`);

  it("tells each row by the block it went into, so twice the films cost about twice, not four times", () => {
    for (const order of [undefined, (films: number) => (i: number) => (i * 7919) % films]) {
      const small = told(0, 255, order?.(255));
      const large = told(0, 510, order?.(510));
      expect(small.paths).toEqual(inOrder(255));
      expect(large.paths).toEqual(inOrder(510));
      expect(small.mostNew).toBeLessThanOrEqual(2);
      expect(large.mostNew).toBeLessThanOrEqual(2);
      expect(small.slots).toBeLessThanOrEqual(255 * (2 * TREE_BLOCK + 1 + 255 / TREE_BLOCK));
      expect(large.slots / small.slots).toBeLessThan(2.5);
    }
  });

  it("leaves the files the library had where they were, in the blocks the view already holds", () => {
    const { paths, first, last } = told(300, 255);
    expect(paths).toEqual([
      ...inOrder(255),
      ...Array.from({ length: 300 }, (_, i) => `media_old_${i}`),
    ]);
    // The films all sort before the files it had: every block but the first is the one the view held before them.
    expect(first.length).toBeGreaterThan(1);
    expect(first.slice(1).filter((b) => !last.includes(b))).toEqual([]);
  });
});
