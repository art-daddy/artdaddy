// The bundle a person shares when they pack a project: what goes in it, what it is called, where it
// lands, and the size limit it must refuse with a number instead of running out of memory or quietly
// leaving media behind. Read back by unzipping the bytes packProject made, never by inspecting a call.
import { posix } from "node:path";
import { strFromU8, unzipSync } from "fflate";
import { afterEach, describe, expect, it } from "vitest";

import { PACKAGE_EXT } from "../brand";
import { onMachine } from "../test/machine";
import { resetTestDocuments } from "../test/timelineKit";
import type { ClientToolContext } from "../tools/context";
import type { ClientToolRegistry } from "../tools/registry";
import { joinPath, ProjectStoreAccess, type FsLike } from "../tools/store";
import { packProject, packProjectTool, packProjectToDownloads, registerPackTools } from "./pack";

const GiB2 = 2 * 1024 * 1024 * 1024;

class Disk implements FsLike {
  files = new Map<string, string>();
  bytes = new Map<string, Uint8Array>();
  /** Sizes stat reports, where they differ from the bytes held (a big file without the heap). */
  sizes = new Map<string, number>();
  unreadable = new Set<string>();
  downloads: string | null = "C:/Users/x/Downloads";
  async exists(p: string): Promise<boolean> {
    const n = joinPath(p);
    return this.files.has(n) || this.bytes.has(n);
  }
  async readTextFile(p: string): Promise<string> {
    const v = this.files.get(joinPath(p));
    if (v === undefined) throw new Error("ENOENT");
    return v;
  }
  async writeTextFile(p: string, c: string): Promise<void> {
    this.files.set(joinPath(p), c);
  }
  async readBytes(p: string): Promise<Uint8Array> {
    const n = joinPath(p);
    if (this.unreadable.has(n)) throw new Error("EACCES");
    const v = this.bytes.get(n);
    if (v === undefined) throw new Error("ENOENT");
    return v;
  }
  async writeBytes(p: string, b: Uint8Array): Promise<void> {
    this.bytes.set(joinPath(p), b);
  }
  async stat(p: string): Promise<{ isDirectory: boolean; size: number }> {
    const n = joinPath(p);
    const b = this.bytes.get(n);
    if (b === undefined) throw new Error("ENOENT");
    return { isDirectory: false, size: this.sizes.get(n) ?? b.length };
  }
  async mkdir(): Promise<void> {}
}
class DiskWithDownloads extends Disk {
  async downloadDir(): Promise<string> {
    return this.downloads ?? "";
  }
}

interface Media {
  id: string;
  path: string;
  filename?: string;
  external?: boolean;
  bytes?: number[];
}

function project(opts: {
  dir?: string;
  settings?: Record<string, unknown> | null;
  media?: Media[];
  catalog?: Record<string, unknown>;
  /** What the catalog's clips field holds, when it is not the media list. */
  rawClips?: unknown;
  downloads?: boolean;
}) {
  const dir = opts.dir ?? "C:/data/projects/p1";
  const disk = opts.downloads === false ? new Disk() : new DiskWithDownloads();
  if (opts.settings !== null)
    disk.files.set(
      joinPath(dir, "internals/project.json"),
      JSON.stringify(opts.settings ?? { name: "My Reel", settings: {} }),
    );
  disk.files.set(
    joinPath(dir, "internals/timeline.json"),
    JSON.stringify({ units: "frames", tracks: [] }),
  );
  const media = opts.media ?? [];
  disk.files.set(
    joinPath(dir, "internals/library.json"),
    JSON.stringify({
      version: 1,
      folders: [{ id: "f1", name: "Shots" }],
      ...opts.catalog,
      clips:
        "rawClips" in opts
          ? opts.rawClips
          : media.map(({ bytes: _b, ...c }) => ({ kind: "video", ...c })),
    }),
  );
  for (const m of media)
    if (m.bytes)
      disk.bytes.set(
        m.external ? joinPath(m.path) : joinPath(dir, m.path),
        new Uint8Array(m.bytes),
      );
  return { disk, dir, store: new ProjectStoreAccess(dir, disk) };
}

const unzip = (zip: Uint8Array) => unzipSync(zip);
const json = (entries: Record<string, Uint8Array>, name: string) =>
  JSON.parse(strFromU8(entries[name]));

afterEach(async () => {
  await resetTestDocuments();
});

describe("what goes into the bundle", () => {
  it("each media file under library/ by its id, with its extension in lower case from the file name, the path or the file", async () => {
    const { store } = project({
      media: [
        { id: "m1", path: "library/m1.mp4", filename: "Holiday.2024.MOV", bytes: [1] },
        { id: "m2", path: "library/m2.WebM", bytes: [2] },
        { id: "m3", path: "library/m3", filename: "README", bytes: [3] },
        { id: "m4", path: "library/m4", bytes: [4] },
        // A Windows path: a dot in a folder's name is not the file's extension.
        { id: "m5", path: "D:\\shots.v2\\take", external: true, bytes: [5] },
      ],
    });
    const entries = unzip((await packProject(store)).zip);
    expect(
      Object.keys(entries)
        .filter((n) => n.startsWith("library/"))
        .sort(),
    ).toEqual(["library/m1.mov", "library/m2.webm", "library/m3", "library/m4", "library/m5"]);
    expect([...entries["library/m1.mov"]]).toEqual([1]);
    const cat = json(entries, "internals/library.json");
    expect(cat.clips.map((c: { path: string }) => c.path)).toEqual([
      "library/m1.mov",
      "library/m2.webm",
      "library/m3",
      "library/m4",
      "library/m5",
    ]);
  });

  it("packs a catalog whose clips field is not a list as one with no clips", async () => {
    const { store } = project({ rawClips: "none" });
    const { zip, report } = await packProject(store);
    expect(report).toEqual({ clips: 0, collected: 0, missing: [], bytes: 0 });
    expect(json(unzip(zip), "internals/library.json").clips).toEqual([]);
  });

  it("keeps the rest of the catalog (folders, version) as it was", async () => {
    const { store } = project({ media: [{ id: "m1", path: "library/m1.mp4", bytes: [1] }] });
    const cat = json(unzip((await packProject(store)).zip), "internals/library.json");
    expect(cat.version).toBe(1);
    expect(cat.folders).toEqual([{ id: "f1", name: "Shots" }]);
  });

  it("counts what it collected from outside the project, and the bytes it packed", async () => {
    const { store } = project({
      media: [
        { id: "in", path: "library/in.mp4", bytes: [1, 2] },
        { id: "out1", path: "D:/a/x.mp4", external: true, bytes: [1, 2, 3] },
        { id: "out2", path: "E:/b/y.png", external: true, bytes: [4] },
      ],
    });
    const { report } = await packProject(store);
    expect(report).toEqual({ clips: 3, collected: 2, missing: [], bytes: 6 });
  });

  it("reports a file it cannot read as missing and packs the rest", async () => {
    const { disk, store, dir } = project({
      media: [
        { id: "locked", path: "library/locked.mp4", bytes: [9] },
        { id: "ok", path: "library/ok.mp4", bytes: [1] },
      ],
    });
    disk.unreadable.add(joinPath(dir, "library/locked.mp4"));
    const { zip, report } = await packProject(store);
    expect(report.missing).toEqual([{ id: "locked", path: "library/locked.mp4" }]);
    expect(report.bytes).toBe(1);
    expect(Object.keys(unzip(zip))).not.toContain("library/locked.mp4");
  });

  it("carries no settings file when the project has none, and the thumbnail when it has one", async () => {
    const bare = project({ settings: null });
    const names = Object.keys(unzip((await packProject(bare.store)).zip));
    expect(names).not.toContain("internals/project.json");
    expect(names).not.toContain("internals/thumbnail.jpg");
    expect(names).toContain("internals/timeline.json");

    const shown = project({});
    shown.disk.bytes.set(joinPath(shown.dir, "internals/thumbnail.jpg"), new Uint8Array([7, 7]));
    const withThumb = unzip((await packProject(shown.store)).zip);
    expect([...withThumb["internals/thumbnail.jpg"]]).toEqual([7, 7]);
    expect(json(withThumb, "internals/project.json").name).toBe("My Reel");
  });

  it("still packs when the thumbnail cannot be read", async () => {
    const p = project({ media: [{ id: "m1", path: "library/m1.mp4", bytes: [1] }] });
    p.disk.bytes.set(joinPath(p.dir, "internals/thumbnail.jpg"), new Uint8Array([7]));
    p.disk.unreadable.add(joinPath(p.dir, "internals/thumbnail.jpg"));
    const names = Object.keys(unzip((await packProject(p.store)).zip));
    expect(names).not.toContain("internals/thumbnail.jpg");
    expect(names).toContain("library/m1.mp4");
  });
});

describe("the bundle's name", () => {
  it("is the project's name without surrounding spaces", async () => {
    expect((await packProject(project({ settings: { name: "  Reel 2  " } }).store)).name).toBe(
      "Reel 2",
    );
  });

  it("is the project folder's name when the project has no usable name", async () => {
    for (const settings of [{ name: "   " }, { name: 42 }, {}, null]) {
      const { store } = project({ dir: "C:\\data\\projects\\Summer Trip\\", settings });
      expect((await packProject(store)).name, JSON.stringify(settings)).toBe("Summer Trip");
    }
  });

  it("is 'project' when even the folder has no name", async () => {
    expect((await packProject(project({ dir: "/", settings: null }).store)).name).toBe("project");
  });
});

describe("the size limit", () => {
  it("packs media up to exactly the limit", async () => {
    const p = project({ media: [{ id: "big", path: "library/big.mp4", bytes: [1] }] });
    p.disk.sizes.set(joinPath(p.dir, "library/big.mp4"), GiB2);
    await expect(packProject(p.store)).resolves.toBeTruthy();
  });

  it("refuses, with the limit in the message, once the media packed so far plus the next file passes it", async () => {
    const p = project({
      media: [
        { id: "a", path: "library/a.mp4", bytes: [1, 2, 3] },
        { id: "b", path: "library/b.mp4", bytes: [4] },
      ],
    });
    // Each file says it is just under the limit; together (3 bytes packed + the second) they pass it.
    p.disk.sizes.set(joinPath(p.dir, "library/a.mp4"), GiB2 - 2);
    p.disk.sizes.set(joinPath(p.dir, "library/b.mp4"), GiB2 - 2);
    await expect(packProject(p.store)).rejects.toThrow(
      "this project's media is too large to bundle (over 2.1 GB). Packing builds the archive in memory, so the limit is real rather than a preference.",
    );
  });

  it("a file whose size the system cannot tell counts as empty, and the next one is still measured", async () => {
    const p = project({
      media: [
        { id: "a", path: "library/a.mp4", bytes: [1] },
        { id: "b", path: "library/b.mp4", bytes: [2] },
      ],
    });
    const stat = p.disk.stat.bind(p.disk);
    p.disk.stat = async (path: string) => {
      if (joinPath(path).endsWith("a.mp4")) throw new Error("EPERM");
      return stat(path);
    };
    p.disk.sizes.set(joinPath(p.dir, "library/b.mp4"), GiB2 + 1);
    await expect(packProject(p.store)).rejects.toThrow("too large to bundle");
  });
});

describe("packing to Downloads", () => {
  it("writes the zip to Downloads, named after the project with unsafe characters replaced", async () => {
    const p = project({
      settings: { name: "My/Reel: v2?" },
      media: [{ id: "m", path: "library/m.mp4", bytes: [5] }],
    });
    const { path, report } = await packProjectToDownloads(p.store);
    expect(path).toBe(joinPath("C:/Users/x/Downloads", `My_Reel_ v2_.${PACKAGE_EXT}`));
    expect(Object.keys(unzip(p.disk.bytes.get(joinPath(path))!))).toContain("library/m.mp4");
    expect(report.bytes).toBe(1);
  });

  it("makes a removed Linux Downloads folder spelled with // again, and writes the bundle there", async () => {
    onMachine("linux");
    const p = project({ media: [{ id: "m", path: "library/m.mp4", bytes: [5] }] });
    p.disk.downloads = "//mnt/Deliverables";
    // Linux reads `//mnt/x` as `/mnt/x`, and writes a file only into a folder that is there.
    const folders = new Set(["/mnt"]);
    p.disk.mkdir = async (...[dir]: string[]) => void folders.add(posix.normalize(dir));
    const write = p.disk.writeBytes.bind(p.disk);
    p.disk.writeBytes = async (file, data) => {
      if (!folders.has(posix.dirname(posix.normalize(file)))) throw new Error(`ENOENT ${file}`);
      await write(file, data);
    };

    const { path } = await packProjectToDownloads(p.store);

    expect(path).toBe(`//mnt/Deliverables/My Reel.${PACKAGE_EXT}`);
    expect(Object.keys(unzip(p.disk.bytes.get(joinPath(path))!))).toContain("library/m.mp4");
  });

  it("falls back to the project folder when the system has no Downloads folder", async () => {
    const p = project({ downloads: false });
    const { path } = await packProjectToDownloads(p.store);
    expect(path).toBe(joinPath(p.dir, `My Reel.${PACKAGE_EXT}`));
    expect(p.disk.bytes.has(joinPath(path))).toBe(true);
  });

  it("names the file safely: one underscore for a run of unsafe characters, no spaces at the ends, never empty", async () => {
    const named = async (dir: string, settings: Record<string, unknown> | null) =>
      (await packProjectToDownloads(project({ dir, settings }).store)).path;
    expect(await named("C:/data/projects/p1", { name: "My//Reel??" })).toBe(
      joinPath("C:/Users/x/Downloads", `My_Reel_.${PACKAGE_EXT}`),
    );
    expect(await named("C:/data/projects/Trip  ", null)).toBe(
      joinPath("C:/Users/x/Downloads", `Trip.${PACKAGE_EXT}`),
    );
    expect(await named("C:/data/projects/   ", null)).toBe(
      joinPath("C:/Users/x/Downloads", `project.${PACKAGE_EXT}`),
    );
  });
});

describe("the pack_project tool", () => {
  const ctx = (store: ProjectStoreAccess) => ({ store }) as unknown as ClientToolContext;

  it("answers with where the bundle went and what it holds", async () => {
    const p = project({
      media: [
        { id: "m", path: "D:/x/m.mp4", external: true, bytes: [1, 2] },
        { id: "gone", path: "library/gone.mp4" },
      ],
    });
    expect(await packProjectTool({}, ctx(p.store))).toEqual({
      ok: true,
      path: joinPath("C:/Users/x/Downloads", `My Reel.${PACKAGE_EXT}`),
      clips: 2,
      collected: 1,
      missing: [{ id: "gone", path: "library/gone.mp4" }],
      bytes: 2,
    });
  });

  it("says so when the app is not ready, and passes a failure's words on", async () => {
    expect(await packProjectTool({}, null)).toEqual({
      ok: false,
      error: "client tool runtime not ready",
    });
    const p = project({ media: [{ id: "big", path: "library/big.mp4", bytes: [1] }] });
    p.disk.sizes.set(joinPath(p.dir, "library/big.mp4"), GiB2 + 1);
    const r = await packProjectTool({}, ctx(p.store));
    expect(r.ok).toBe(false);
    expect(String(r.error)).toContain("too large to bundle (over 2.1 GB)");
    const thrower = { store: { projectDir: "C:/p" } } as unknown as ClientToolContext;
    const odd = await packProjectTool({}, thrower);
    expect(odd.ok).toBe(false);
    expect(typeof odd.error).toBe("string");
    expect(String(odd.error).length).toBeGreaterThan(0);
  });

  it("is registered under its contract name, reading the context at call time", async () => {
    const tools = new Map<string, (args: Record<string, unknown>) => Promise<unknown>>();
    const registry = {
      register: (name: string, fn: (args: Record<string, unknown>) => Promise<unknown>) =>
        void tools.set(name, fn),
    } as unknown as ClientToolRegistry;
    let current: ClientToolContext | null = null;
    registerPackTools(registry, () => current);
    expect([...tools.keys()]).toEqual(["pack_project"]);
    expect(await tools.get("pack_project")!({})).toEqual({
      ok: false,
      error: "client tool runtime not ready",
    });
    current = ctx(project({}).store);
    expect(await tools.get("pack_project")!({})).toMatchObject({ ok: true, clips: 0 });
  });
});
