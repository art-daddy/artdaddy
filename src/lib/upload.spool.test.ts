// What an import leaves on disk and in the library: a spooled copy arrives whole and in order, in few bounded writes, in
// one temp file inside the library that does not outlive the import; a file linked in place is never moved or deleted;
// the library records the right kind; and what a paste or a failed batch tells the person. The fake store keeps a
// small disk of its own, so each test reads what ended up there.
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { ProjectStoreAccess } from "../tools/store";

let currentStore: ProjectStoreAccess | null = null;
vi.mock("./desktop", () => ({ desktopStore: () => currentStore }));
const platform = vi.hoisted(() => ({ name: "tauri" as "tauri" | "web" }));
vi.mock("../platform", () => ({
  get platform() {
    return { ...platform, capabilities: { localTools: true, fileSystem: true } };
  },
}));
const openDialog = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: openDialog }));

import {
  filesFromItems,
  importFile,
  importFileByReference,
  pickMediaPaths,
  uploadFiles,
} from "./upload";
import { useProjectNotice } from "../store/projectNotice";

const MiB = 1024 * 1024;
const READ = 64 * 1024;
const LIBRARY = "C:/proj/library/";

/** A desktop store over an in-memory disk: what was written, renamed and removed is what the test reads back. */
function diskStore() {
  const files = new Map<string, Uint8Array[]>();
  const writes: Array<{ path: string; bytes: Uint8Array }> = [];
  const removed: string[] = [];
  const catalog = new Map<string, string>();
  const sizeOf = (p: string) => (files.get(p) ?? []).reduce((n, c) => n + c.length, 0);
  const store = {
    projectDir: "C:/proj",
    canStreamImport: true,
    appendBytes: async (path: string, bytes: Uint8Array) => {
      writes.push({ path, bytes: bytes.slice() });
      files.set(path, [...(files.get(path) ?? []), bytes.slice()]);
      return true;
    },
    probeMedia: async (path: string, headBytes: number) => {
      if (!files.has(path)) throw new Error(`no such file: ${path}`);
      return {
        id12: "abcdef012345",
        sha256: "abcdef012345".padEnd(64, "0"),
        size: sizeOf(path),
        head: new Uint8Array(Math.min(headBytes, 16)).fill(7),
      };
    },
    rename: async (from: string, to: string) => {
      if (!files.has(from)) throw new Error(`no such file: ${from}`);
      files.set(to, files.get(from)!);
      files.delete(from);
    },
    remove: async (path: string) => {
      removed.push(path);
      files.delete(path);
    },
    exists: async (path: string) => files.has(path) || catalog.has(path),
    existsSure: async (path: string) => files.has(path) || catalog.has(path),
    readText: async (path: string) => {
      const text = catalog.get(path);
      if (text === undefined) throw new Error(`no such file: ${path}`);
      return text;
    },
    readJson: async (path: string, fallback: unknown) =>
      catalog.has(path) ? JSON.parse(catalog.get(path)!) : fallback,
    writeTextAtomic: async (path: string, text: string) => {
      catalog.set(path, text);
      return true;
    },
    writeBytesAtomic: async () => {
      throw new Error("a streamed import must not be written whole");
    },
    readBytes: async () => {
      throw new Error("a linked import must not be read whole");
    },
  } as unknown as ProjectStoreAccess;
  return { store, files, writes, removed, catalog };
}

const byteAt = (i: number) => (i * 31 + 7) % 251;

/** A file that can only be streamed, in reads of `readSize`, with a byte pattern that shows any reordering. */
function streamedFile(name: string, size: number, readSize = READ): File {
  let served = 0;
  return {
    name,
    arrayBuffer: () => {
      throw new Error("a file this size must never be read whole");
    },
    stream: () => ({
      getReader: () => ({
        read: async () => {
          if (served >= size) return { done: true, value: undefined };
          const chunk = new Uint8Array(Math.min(readSize, size - served));
          for (let i = 0; i < chunk.length; i++) chunk[i] = byteAt(served + i);
          served += chunk.length;
          return { done: false, value: chunk };
        },
        releaseLock: () => undefined,
      }),
    }),
  } as unknown as File;
}

beforeEach(() => {
  currentStore = null;
  platform.name = "tauri";
  openDialog.mockReset();
  useProjectNotice.setState({ message: null });
});

describe("a streamed import", () => {
  it("is spooled into one temp file inside the library, whole and in order, a few bounded writes at a time", async () => {
    const { store, files, writes } = diskStore();
    const size = 17 * MiB + 123;
    const out = await importFile("proj", streamedFile("big.mp4", size), store);

    const spools = new Set(writes.map((w) => w.path));
    expect(spools.size, "one temp file").toBe(1);
    const [spool] = spools;
    expect(spool.startsWith(LIBRARY) && spool.length > LIBRARY.length).toBe(true);

    let offset = 0;
    for (const { bytes } of writes)
      for (let i = 0; i < bytes.length; i++, offset++)
        if (bytes[i] !== byteAt(offset)) throw new Error(`byte ${offset} arrived wrong`);
    expect(offset, "every byte arrived").toBe(size);

    // About 128 writes for a gigabyte, never the whole file in one go.
    expect(writes).toHaveLength(Math.ceil(size / (8 * MiB)));
    for (const { bytes } of writes) expect(bytes.length).toBeLessThanOrEqual(8 * MiB + READ);
    for (const { bytes } of writes.slice(0, -1))
      expect(bytes.length).toBeGreaterThanOrEqual(8 * MiB);

    expect([...files.keys()], "the spool became the library's copy").toEqual([
      `C:/proj/${out.rel}`,
    ]);
  });

  it("of content the library already holds leaves no spooled file behind", async () => {
    const { store, files } = diskStore();
    await importFile("proj", streamedFile("a.mp4", 1000), store);
    await importFile("proj", streamedFile("a copy.mp4", 1000), store);
    expect([...files.keys()]).toEqual([`${LIBRARY}media_abcdef012345.mp4`]);
  });

  it.each([
    ["song.mp3", "audio"],
    ["clip.mp4", "video"],
  ])("of %s is catalogued as %s", async (name, kind) => {
    const { store, catalog } = diskStore();
    await importFile("proj", streamedFile(name, 1000), store);
    const written = JSON.parse([...catalog.values()][0]) as { clips: Array<{ kind: string }> };
    expect(written.clips.map((clip) => clip.kind)).toEqual([kind]);
  });
});

describe("a file linked in place", () => {
  it.each([
    ["new to the library", false],
    ["whose content the library already holds", true],
  ])("is never moved or deleted (%s)", async (_case, copiedBefore) => {
    const { store, files, removed } = diskStore();
    if (copiedBefore) await importFile("proj", streamedFile("hero.mp4", 1000), store);
    const original = "D:/media/hero.mp4";
    files.set(original, [new Uint8Array(1000).fill(7)]);
    await importFileByReference("proj", original, store);
    expect(files.has(original)).toBe(true);
    expect(removed).not.toContain(original);
  });

  it("is named after the file, not its Windows folders", async () => {
    const { store, files } = diskStore();
    const original = "D:\\shoot\\day 1\\hero.mp4";
    files.set(original, [new Uint8Array(1000).fill(7)]);
    const out = await importFileByReference("proj", original, store);
    expect(out.name).toBe("hero.mp4");
  });
});

describe("pasted media", () => {
  const items = (...files: File[]) =>
    files.map((file) => ({
      kind: "file",
      type: file.type,
      getAsFile: () => file,
    })) as unknown as DataTransferItemList;

  it("an unnamed pasted image keeps every byte under its new name", async () => {
    const bytes = [137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3];
    const [out] = filesFromItems(
      items(new File([new Uint8Array(bytes)], "", { type: "image/png" })),
    );
    expect(out.name).toMatch(/\.png$/);
    expect(Array.from(new Uint8Array(await out.arrayBuffer()))).toEqual(bytes);
  });

  it("a pasted file whose name has no media extension is named after its type", () => {
    const [out] = filesFromItems(items(new File(["x"], "screenshot", { type: "image/png" })));
    expect(out.name).toMatch(/\.png$/);
  });
});

describe("what the person is told", () => {
  it("a batch that fails names each file that failed, as a list", async () => {
    currentStore = null;
    const file = (name: string) => new File(["x"], name, { type: "video/mp4" });
    await uploadFiles("proj", [file("a.mp4"), file("b.mp4")]);
    expect(useProjectNotice.getState().message).toMatch(
      /Couldn't import 2 files \(a\.mp4, b\.mp4\)/,
    );
  });

  it("the picker's filter has a name the dialog can show", async () => {
    openDialog.mockResolvedValue(null);
    await pickMediaPaths("Add footage");
    const [{ filters }] = openDialog.mock.calls[0] as [{ filters: Array<{ name: string }> }];
    expect(filters[0].name.trim()).not.toBe("");
  });
});
