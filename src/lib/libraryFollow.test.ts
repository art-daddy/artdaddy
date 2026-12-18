// The library panel and the chat's file list follow the library from its announcements, adding the rows an
// import adds to what they already show. A step that failed was forgotten: a film whose add failed stayed out
// of the list while later films came in (A, a failed B and C showed A and C), and a read of the whole library
// that failed showed it emptied (review-230 r2 of backlog#740, R2-3). The rule: what is shown is never less
// than the library last read, and once reading works again it is the library on disk, with no announcement
// beyond the ones the imports made.
import { afterEach, describe, expect, it, vi } from "vitest";

import type { FileNode } from "../api/types";
import { MemFs } from "../test/timelineKit";
import { INTERNAL_DIR, joinPath, type LibraryClip, ProjectStoreAccess } from "../tools/store";
import { followProjectFiles } from "./libraryFollow";
import { type ShownTree, treeNodes } from "./libraryNodes";

const DIR = "C:/proj";
const CATALOG = joinPath(DIR, INTERNAL_DIR, "library.json");

/** The disk, with reads of the library that fail while another program holds the file, and a project
 *  folder the filesystem may not answer about for a moment (`denied`): the plugin's `exists` then
 *  says no, as the app's own did (review-230 r3, finding 3), `existsSure` refuses and reads fail. */
class Disk extends MemFs {
  catalogReadsFailing = 0;
  denied = false;
  deniedAsked = 0;
  private refused(p: string): boolean {
    if (!this.denied || !joinPath(p).startsWith(DIR)) return false;
    this.deniedAsked += 1;
    return true;
  }
  async exists(p: string): Promise<boolean> {
    return this.refused(p) ? false : super.exists(p);
  }
  async existsSure(p: string): Promise<boolean> {
    if (this.refused(p)) throw new Error(`EACCES: permission denied, stat '${p}'`);
    return super.exists(p);
  }
  async readTextFile(p: string): Promise<string> {
    if (this.refused(p)) throw new Error(`EACCES: permission denied, open '${p}'`);
    if (this.catalogReadsFailing > 0 && joinPath(p) === CATALOG) {
      this.catalogReadsFailing -= 1;
      throw new Error(`EBUSY: resource busy or locked, open '${p}'`);
    }
    return super.readTextFile(p);
  }
}

const film = (name: string): LibraryClip => ({
  id: `media_${name}`,
  path: `D:/footage/${name}.mp4`,
  filename: `${name}.mp4`,
  kind: "video",
  external: true,
});

/** The nodes a view was told, in order: by blocks, or as one list (how the red run on code before
 *  review-230 r3 tells them). */
const nodesOf = (tree: ShownTree | undefined): readonly FileNode[] =>
  !tree ? [] : Array.isArray(tree) ? (tree as readonly FileNode[]) : treeNodes(tree);

const ids = (tree: ShownTree | undefined): string[] =>
  nodesOf(tree)
    .map((n) => n.path)
    .sort();

let stops: Array<() => void> = [];
afterEach(() => {
  for (const stop of stops) stop();
  stops = [];
  vi.restoreAllMocks();
});

/** A project whose library holds `films`, followed as the library panel follows it. */
function followed(...films: LibraryClip[]) {
  const disk = new Disk();
  const store = new ProjectStoreAccess(DIR, disk);
  const library = [...films];
  const write = () =>
    disk.files.set(CATALOG, JSON.stringify({ version: 1, clips: library, folders: [] }, null, 2));
  for (const f of films) disk.files.set(joinPath(f.path), "bytes");
  write();
  const trees: ShownTree[] = [];
  const failures: unknown[] = [];
  stops.push(
    followProjectFiles(
      "p1",
      { tree: (t) => trees.push(t), failed: (e) => failures.push(e) },
      () => store,
    ),
  );
  return {
    disk,
    store,
    trees,
    failures,
    shown: () => ids(trees.at(-1)),
    /** An import adds `f` to the library and announces the one row, as registerLibraryClip does. */
    imported(f: LibraryClip, announce = true) {
      disk.files.set(joinPath(f.path), "bytes");
      library.push(f);
      write();
      if (announce)
        window.dispatchEvent(
          new CustomEvent("artdaddy:files-changed", {
            detail: { full: false, changes: [{ dir: DIR, rows: [f] }] },
          }),
        );
    },
  };
}

describe("the project's file list, following the library", () => {
  it("shows a film whose add failed once the next film is added, with no other announcement", async () => {
    const p = followed(film("a"));
    await vi.waitFor(() => expect(p.shown()).toEqual(["media_a"]));
    const offline = vi
      .spyOn(p.store, "offlineIds")
      .mockRejectedValueOnce(new Error("EBUSY: the disk did not answer"));
    p.imported(film("b"));
    await vi.waitFor(() => expect(offline).toHaveBeenCalled());
    p.imported(film("c"));
    await vi.waitFor(() => expect(p.shown()).toEqual(["media_a", "media_b", "media_c"]), {
      timeout: 4000,
    });
  });

  it("shows a film whose add failed by itself when no further film comes", async () => {
    const p = followed(film("a"));
    await vi.waitFor(() => expect(p.shown()).toEqual(["media_a"]));
    vi.spyOn(p.store, "offlineIds").mockRejectedValueOnce(
      new Error("EBUSY: the disk did not answer"),
    );
    p.imported(film("b"));
    await vi.waitFor(() => expect(p.shown()).toEqual(["media_a", "media_b"]), { timeout: 4000 });
  });

  it("never shows the library emptied when reading it fails, and shows it whole once reading works", async () => {
    const p = followed(film("a"));
    await vi.waitFor(() => expect(p.shown()).toEqual(["media_a"]));
    const before = p.trees.length;
    p.disk.catalogReadsFailing = 1;
    window.dispatchEvent(
      new CustomEvent("artdaddy:files-changed", { detail: { full: true, changes: [] } }),
    );
    await vi.waitFor(() => expect(p.disk.catalogReadsFailing).toBe(0));
    p.imported(film("b"), false);
    await vi.waitFor(() => expect(p.shown()).toEqual(["media_a", "media_b"]), { timeout: 4000 });
    for (const tree of p.trees.slice(before)) expect(ids(tree)).toContain("media_a");
  });

  // review-230 r3, finding 3: a project folder the filesystem could not answer about read as no
  // library: the list was shown emptied, and as that read had "worked", nothing read it again.
  it("never shows the library emptied while the filesystem cannot tell whether it is there", async () => {
    const p = followed(film("a"));
    await vi.waitFor(() => expect(p.shown()).toEqual(["media_a"]));
    const before = p.trees.length;
    p.disk.denied = true;
    window.dispatchEvent(
      new CustomEvent("artdaddy:files-changed", { detail: { full: true, changes: [] } }),
    );
    await vi.waitFor(() => expect(p.failures.length).toBeGreaterThan(0));
    p.disk.denied = false;
    p.imported(film("b"), false);
    await vi.waitFor(() => expect(p.shown()).toEqual(["media_a", "media_b"]), { timeout: 4000 });
    expect(p.disk.deniedAsked).toBeGreaterThan(0);
    for (const tree of p.trees.slice(before)) expect(ids(tree)).toContain("media_a");
  });
});
