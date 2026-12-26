import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import fc from "fast-check";

import type { ProjectStoreAccess } from "../tools/store";

// uploadFiles imports through the default desktopStore(); the tests set it.
let currentStore: ProjectStoreAccess | null = null;
vi.mock("./desktop", () => ({ desktopStore: () => currentStore }));

let platformName = "web";
vi.mock("../platform", () => ({
  get platform() {
    return { name: platformName, capabilities: { localTools: true, fileSystem: true } };
  },
}));

const openDialog = vi.fn();
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: (...a: unknown[]) => openDialog(...a) }));

import {
  acceptDroppedFiles,
  acceptDroppedPaths,
  filesFromItems,
  importFile,
  importFileByReference,
  importFootage,
  importViaDialog,
  MEDIA_RE,
  MIME_EXT,
  pickMediaPaths,
  uploadFiles,
} from "./upload";
import { AUDIO_EXTS, IMAGE_EXTS, VIDEO_EXTS, kindOf, unsupportedTypeText } from "../media/formats";
import { appleDoubleLeftOut, appleDoubleText } from "../media/appleDouble";
import { appleDoubleBytes } from "../test/appleDoubleFixture";
import { importingRows, resetImportBatches } from "../store/importJobs";
import { useProjectNotice } from "../store/projectNotice";
import { resetNotArrived, takeNotArrived } from "../store/notArrived";

const fakeFile = (name: string, bytes: number[] = [1]) =>
  ({ name, arrayBuffer: async () => new Uint8Array(bytes).buffer }) as unknown as File;
const fakeStore = (writeBytesAtomic = vi.fn(async (_path: string, _bytes: Uint8Array) => {})) => {
  const cat = new Map<string, string>();
  return {
    projectDir: "C:/proj",
    writeBytesAtomic, // registerLibraryClip content-addresses the bytes through the atomic writer
    readBytes: async (p: string) => new TextEncoder().encode(p), // importFileByReference hashes the source: each file its own bytes
    exists: async (p: string) => cat.has(p),
    existsSure: async (p: string) => cat.has(p),
    readText: async (p: string) => {
      const text = cat.get(p);
      if (text === undefined) throw new Error(`ENOENT ${p}`);
      return text;
    },
    writeText: async (p: string, c: string) => void cat.set(p, c),
    writeTextAtomic: async (p: string, c: string) => {
      cat.set(p, c);
      return true; // the real writer returns committed:true; registerLibraryClip now checks it
    },
    readJson: async (_p: string, fallback: unknown) => fallback, // empty library.json -> the fallback catalog
  } as unknown as ProjectStoreAccess & { writeBytesAtomic: typeof writeBytesAtomic };
};

beforeEach(() => {
  currentStore = null;
  platformName = "web";
  openDialog.mockReset();
  useProjectNotice.setState({ message: null });
});

// A clipboard/drop carries SEVERAL flavours of one file, and macOS adds a QuickLook still of a
// copied video. Picking the wrong one is invisible: the import succeeds, and the user gets a
// .jpeg of frame 1 — which then lands on a lane as a 1-frame sliver.
describe("filesFromItems", () => {
  const item = (type: string, file: File | null) =>
    ({ kind: "file", type, getAsFile: () => file }) as unknown as DataTransferItem;
  const list = (...items: DataTransferItem[]) => items as unknown as DataTransferItemList;
  const blob = (name: string, type: string) => new File(["x"], name, { type });

  it("takes the video, not macOS's preview still of it", () => {
    const out = filesFromItems(
      list(
        item("image/jpeg", blob("", "image/jpeg")),
        item("video/quicktime", blob("clip.mov", "video/quicktime")),
      ),
    );
    expect(out.map((f) => f.name)).toEqual(["clip.mov"]);
  });

  it("maps the MIME type to a REAL extension instead of its subtype", () => {
    const out = filesFromItems(list(item("video/quicktime", blob("", "video/quicktime"))));
    expect(out).toHaveLength(1);
    // `.quicktime` is what splitting the MIME type gives, and nothing downstream can read it.
    expect(out[0].name).toMatch(/\.mov$/);
    expect(MEDIA_RE.test(out[0].name)).toBe(true);
  });

  it("drops a flavour that maps to no supported extension", () => {
    const t = "image/vnd.adobe.photoshop";
    expect(filesFromItems(list(item(t, blob("", t))))).toEqual([]);
  });

  it("falls back to the preview when the richer flavour has no bytes", () => {
    const out = filesFromItems(
      list(item("video/quicktime", null), item("image/jpeg", blob("shot.jpg", "image/jpeg"))),
    );
    expect(out.map((f) => f.name)).toEqual(["shot.jpg"]);
  });

  it("keeps a real filename rather than renaming it", () => {
    const out = filesFromItems(list(item("video/mp4", blob("holiday.mp4", "video/mp4"))));
    expect(out.map((f) => f.name)).toEqual(["holiday.mp4"]);
  });

  // MIME_EXT is a TABLE that decides what a pasted file is CALLED, and a wrong or empty entry is
  // invisible in use: the import succeeds and the asset is simply unreadable afterwards. Mutation
  // testing proved the point — blanking any audio entry survived the three hand-picked cases
  // above. Walk every row instead.
  describe("every MIME_EXT row", () => {
    const SUPPORTED = new Set<string>([...VIDEO_EXTS, ...IMAGE_EXTS, ...AUDIO_EXTS]);

    it.each(Object.entries(MIME_EXT))("%s names a file the app can actually read", (mime, ext) => {
      expect(ext).toMatch(/^\.[a-z0-9]+$/);
      expect(SUPPORTED.has(ext.slice(1))).toBe(true);
      expect(MEDIA_RE.test(`x${ext}`)).toBe(true);
      // the extension must imply the SAME kind as the MIME family, or the library row lies
      expect(kindOf(`x${ext}`)).toBe(mime.split("/")[0]);
    });

    it.each(Object.entries(MIME_EXT))("%s survives the paste reader", (mime, ext) => {
      const out = filesFromItems(list(item(mime, blob("", mime))));
      expect(out).toHaveLength(1);
      expect(out[0].name.endsWith(ext)).toBe(true);
    });
  });
});

// The macOS bug: the window runs with dragDropEnabled, which stops `<input type=file>` from ever
// opening a dialog there — the button does nothing at all, silently, while Windows is fine. So
// desktop must NOT reach for that input, and web must still be able to.
describe("importViaDialog", () => {
  it("returns null on web so the caller falls back to the file input", async () => {
    platformName = "web";
    const out = await importViaDialog("proj", "Attach media");
    expect(out).toBeNull();
    expect(openDialog).not.toHaveBeenCalled();
  });

  it("uses the OS dialog on desktop, never the file input", async () => {
    platformName = "tauri";
    currentStore = fakeStore();
    openDialog.mockResolvedValue(["/Users/me/a.mp4"]);
    const out = await importViaDialog("proj", "Attach media");
    expect(openDialog).toHaveBeenCalledOnce();
    expect(out).not.toBeNull();
    expect(out).toHaveLength(1);
    expect(out![0].name).toBe("a.mp4");
  });

  it("offers media extensions and allows several files", async () => {
    platformName = "tauri";
    currentStore = fakeStore();
    openDialog.mockResolvedValue([]);
    await importViaDialog("proj", "Attach media");
    const opts = openDialog.mock.calls[0][0] as {
      multiple: boolean;
      filters: { extensions: string[] }[];
    };
    expect(opts.multiple).toBe(true);
    for (const ext of ["mp4", "png", "mp3"]) expect(opts.filters[0].extensions).toContain(ext);
  });

  // Cancelling is not a failure, and telling the user it is would be worse than saying nothing.
  it("reports nothing when the dialog is cancelled", async () => {
    platformName = "tauri";
    openDialog.mockResolvedValue(null);
    const out = await importViaDialog("proj", "Attach media");
    expect(out).toEqual([]);
    expect(useProjectNotice.getState().message).toBeNull();
  });

  it("names a file it could not import", async () => {
    platformName = "tauri";
    currentStore = null; // no store -> importFileByReference throws
    openDialog.mockResolvedValue(["/Users/me/a.mp4"]);
    const out = await importViaDialog("proj", "Attach media");
    expect(out).toEqual([]);
    expect(useProjectNotice.getState().message).toMatch(/couldn't import a\.mp4/i);
  });

  // The dialog offers only the accepted list, but a name typed into its box still comes back. Such a file used to be
  // filed as a "video" nothing could play; it is refused in the words every door uses (art-daddy/backlog#269).
  it("refuses a camera's raw file picked anyway, in the words every door uses, and still brings in the rest", async () => {
    platformName = "tauri";
    const store = fakeStore();
    const catalogs: string[] = [];
    const write = store.writeTextAtomic.bind(store);
    store.writeTextAtomic = async (p: string, c: string) => {
      catalogs.push(c);
      return write(p, c);
    };
    currentStore = store;
    openDialog.mockResolvedValue(["D:/card/A001_C001.braw", "D:/card/wide.mp4"]);
    const out = await importViaDialog("proj", "Import media");
    expect(out?.map((u) => u.name)).toEqual(["wide.mp4"]);
    expect(useProjectNotice.getState().message).toBe(
      `Couldn't import A001_C001.braw: ${unsupportedTypeText("A001_C001.braw")}`,
    );
    // Only the video got a row: nothing was ever filed under the raw file's name.
    expect(catalogs.join("\n")).toContain("wide.mp4");
    expect(catalogs.join("\n")).not.toContain("braw");
  });
});

// The start screen picks footage before any project exists, so it must get PATHS and import nothing: an import
// needs the open project's store (T-30).
describe("pickMediaPaths", () => {
  it("returns null on web so the caller falls back to the file input, and opens no dialog", async () => {
    platformName = "web";
    expect(await pickMediaPaths("Add footage")).toBeNull();
    expect(openDialog).not.toHaveBeenCalled();
  });

  it("returns exactly what was picked, in order, and imports nothing", async () => {
    platformName = "tauri";
    currentStore = null; // an import attempt would throw and notify
    openDialog.mockResolvedValue(["D:/shoot/b.mov", "D:/shoot/a.mp4"]);
    expect(await pickMediaPaths("Add footage")).toEqual(["D:/shoot/b.mov", "D:/shoot/a.mp4"]);
    expect(useProjectNotice.getState().message).toBeNull();
  });

  it("wraps a single pick, and treats a cancel as an empty pick rather than a failure", async () => {
    platformName = "tauri";
    openDialog.mockResolvedValueOnce("D:/shoot/a.mp4");
    expect(await pickMediaPaths("Add footage")).toEqual(["D:/shoot/a.mp4"]);
    openDialog.mockResolvedValueOnce(null);
    expect(await pickMediaPaths("Add footage")).toEqual([]);
    expect(useProjectNotice.getState().message).toBeNull();
  });

  it("titles the dialog, allows several files, and offers every media kind", async () => {
    platformName = "tauri";
    openDialog.mockResolvedValue([]);
    await pickMediaPaths("Add footage");
    const opts = openDialog.mock.calls[0][0] as {
      title: string;
      multiple: boolean;
      filters: { extensions: string[] }[];
    };
    expect(opts.title).toBe("Add footage");
    expect(opts.multiple).toBe(true);
    for (const ext of [...VIDEO_EXTS, ...IMAGE_EXTS, ...AUDIO_EXTS])
      expect(opts.filters[0].extensions).toContain(ext);
  });

  // art-daddy/backlog#746: the dialog filters by extension, and a Mac's hidden `._C0001.MP4` beside each clip on a card
  // has one; a select-all on such a card picked every one of them with the clips.
  it("leaves out a Mac's hidden companion files the person picked with the clips, and says so once", async () => {
    platformName = "tauri";
    openDialog.mockResolvedValue([
      "D:/card/._C0001.MP4",
      "D:/card/C0001.MP4",
      "D:/card/._C0002.MP4",
      "D:/card/C0002.MP4",
    ]);
    expect(await pickMediaPaths("Add footage")).toEqual(["D:/card/C0001.MP4", "D:/card/C0002.MP4"]);
    expect(useProjectNotice.getState().message).toBe(
      appleDoubleLeftOut(["._C0001.MP4", "._C0002.MP4"]),
    );
  });
});

// art-daddy/backlog#746: a drop leaves a Mac's hidden `._` file out, as the pick above does, and tells the person it is a
// hidden file and not media. The agent is not told of it as a file that did not come through: it would ask the person to
// attach again a file that must not come.
describe("a drop tells the agent of no hidden companion file as one that did not come through", () => {
  beforeEach(() => resetNotArrived());

  it("a clip dropped with its hidden companion: the agent's note names neither", () => {
    expect(acceptDroppedPaths(["D:/card/C1.MP4", "D:/card/._C1.MP4"], "card")).toEqual([
      "D:/card/C1.MP4",
    ]);
    const files = acceptDroppedFiles([fakeFile("C1.MP4"), fakeFile("._C1.MP4")], "card");
    expect(files.map((f) => f.name)).toEqual(["C1.MP4"]);
    expect(takeNotArrived("card")).toEqual([]);
  });

  it("a file it cannot use dropped with a hidden companion: the agent's note names only the first", () => {
    acceptDroppedPaths(["D:/card/A001_C001.braw", "D:/card/._A001_C001.braw"], "card");
    acceptDroppedFiles([fakeFile("B002_C001.braw"), fakeFile("._B002_C001.braw")], "card");
    expect(takeNotArrived("card")).toEqual(["A001_C001.braw", "B002_C001.braw"]);
  });
});

// What the person chose on the start screen comes in once the project is open: desktop paths are linked where
// they are, the web build's files are uploaded, and a failure is named without costing the rest.
describe("importFootage", () => {
  it("links desktop paths in place, in the order chosen", async () => {
    currentStore = fakeStore();
    const out = await importFootage("proj", [
      { name: "b.mov", path: "D:/shoot/b.mov" },
      { name: "a.mp4", path: "D:/shoot/a.mp4" },
    ]);
    expect(out.map((u) => u.name)).toEqual(["b.mov", "a.mp4"]);
    // the media stays where it is: its ref is its own path, nothing was copied into the project
    expect(out.map((u) => u.rel)).toEqual(["D:/shoot/b.mov", "D:/shoot/a.mp4"]);
    expect(useProjectNotice.getState().message).toBeNull();
  });

  it("uploads the web build's files into the library", async () => {
    currentStore = fakeStore();
    const out = await importFootage("proj", [
      { name: "a.mp4", file: fakeFile("a.mp4", [1]) },
      { name: "b.mp4", file: fakeFile("b.mp4", [2]) },
    ]);
    expect(out.map((u) => u.name)).toEqual(["a.mp4", "b.mp4"]);
    for (const u of out) expect(u.rel).toMatch(/^library\/media_[0-9a-f]{12}\.mp4$/);
  });

  it("is empty for no footage, and says nothing", async () => {
    currentStore = null;
    expect(await importFootage("proj", [])).toEqual([]);
    expect(useProjectNotice.getState().message).toBeNull();
  });

  it("names the file that could not be imported and still brings in the rest", async () => {
    currentStore = fakeStore();
    const bad = {
      name: "bad.mp4",
      arrayBuffer: async () => {
        throw new Error("disk read error");
      },
    } as unknown as File;
    const out = await importFootage("proj", [
      { name: "bad.mp4", file: bad },
      { name: "ok.mp4", file: fakeFile("ok.mp4", [3]) },
    ]);
    expect(out.map((u) => u.name)).toEqual(["ok.mp4"]);
    expect(useProjectNotice.getState().message).toMatch(/couldn't import bad\.mp4/i);
  });

  it("says why when the project has no store, and brings in nothing (so the chat holds the message)", async () => {
    currentStore = null;
    const out = await importFootage("proj", [{ name: "a.mp4", path: "D:/shoot/a.mp4" }]);
    expect(out).toEqual([]);
    expect(useProjectNotice.getState().message).toMatch(/couldn't import a\.mp4/i);
  });

  it("property: what lands is exactly the files that can be read, in the order chosen", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(fc.boolean(), { minLength: 1, maxLength: 6 }), async (readable) => {
        currentStore = fakeStore();
        useProjectNotice.setState({ message: null });
        const footage = readable.map((ok, i) => ({
          name: `clip${i}.mp4`,
          file: ok
            ? fakeFile(`clip${i}.mp4`, [i + 1])
            : ({
                name: `clip${i}.mp4`,
                arrayBuffer: async () => {
                  throw new Error("unreadable");
                },
              } as unknown as File),
        }));
        const out = await importFootage("proj", footage);
        expect(out.map((u) => u.name)).toEqual(
          footage.filter((_, i) => readable[i]).map((f) => f.name),
        );
        if (readable.every(Boolean)) expect(useProjectNotice.getState().message).toBeNull();
        else
          for (const [i, ok] of readable.entries())
            if (!ok) expect(String(useProjectNotice.getState().message)).toContain(`clip${i}.mp4`);
      }),
      { numRuns: 30 },
    );
  });
});

describe("uploadFiles", () => {
  it("content-addresses each file into the library and returns their refs", async () => {
    currentStore = fakeStore();
    const out = await uploadFiles("proj", [fakeFile("a.mp4", [1]), fakeFile("b.mp4", [2])]);
    expect(out).toHaveLength(2);
    for (const u of out) {
      expect(u.rel).toMatch(/^library\/media_[0-9a-f]{12}\.mp4$/);
      expect(u.path).toBe(`C:/proj/${u.rel}`);
      expect(u.name).toMatch(/^[ab]\.mp4$/);
    }
  });

  it("imports the rest when one file fails, and still reports the one that did", async () => {
    currentStore = fakeStore();
    const bad = {
      name: "a.mp4",
      arrayBuffer: async () => {
        throw new Error("boom");
      },
    } as unknown as File;
    const out = await uploadFiles("proj", [bad, fakeFile("b.mp4", [2])]);
    expect(out).toHaveLength(1);
    expect(useProjectNotice.getState().message).toMatch(/a\.mp4/); // partial success is still reported
    expect(out[0].rel).toMatch(/^library\/media_[0-9a-f]{12}\.mp4$/);
  });

  // This used to assert ONLY that nothing was imported, which is exactly what the bug did:
  // every picker, paste and drop returned an empty list and told the user nothing, so a broken
  // import was indistinguishable from a dead button. Reported as "attach does nothing".
  it("tells the user when there is no store (no desktop client)", async () => {
    currentStore = null;
    const out = await uploadFiles("proj", [fakeFile("a.mp4")]);
    expect(out).toEqual([]);
    expect(useProjectNotice.getState().message).toMatch(/couldn't import a\.mp4/i);
    expect(useProjectNotice.getState().message).toMatch(/desktop client/);
  });

  it("stays silent when every file imports", async () => {
    currentStore = fakeStore();
    await uploadFiles("proj", [fakeFile("a.mp4")]);
    expect(useProjectNotice.getState().message).toBeNull(); // no crying wolf on success
  });

  it("names every file that failed, not just the first", async () => {
    currentStore = fakeStore();
    const bad = (name: string) =>
      ({
        name,
        arrayBuffer: async () => {
          throw new Error("boom");
        },
      }) as unknown as File;
    await uploadFiles("proj", [bad("a.mp4"), bad("b.mp4")]);
    const msg = String(useProjectNotice.getState().message);
    expect(msg).toContain("a.mp4");
    expect(msg).toContain("b.mp4");
  });

  it("MEDIA_RE matches common media, rejects others", () => {
    expect(MEDIA_RE.test("clip.MP4")).toBe(true);
    expect(MEDIA_RE.test("a.png")).toBe(true);
    expect(MEDIA_RE.test("song.wav")).toBe(true);
    expect(MEDIA_RE.test("notes.txt")).toBe(false);
  });
});

describe("importFile", () => {
  it("content-addresses the bytes into the library (desktop)", async () => {
    const writeBytesAtomic = vi.fn(async (_path: string, _bytes: Uint8Array) => {});
    const out = await importFile(
      "proj",
      fakeFile("clip.mp4", [1, 2, 3]),
      fakeStore(writeBytesAtomic),
    );
    expect(out.name).toBe("clip.mp4");
    expect(out.rel).toMatch(/^library\/media_[0-9a-f]{12}\.mp4$/);
    expect(out.path).toBe(`C:/proj/${out.rel}`);
    expect(writeBytesAtomic).toHaveBeenCalledOnce();
    const [dest, bytes] = writeBytesAtomic.mock.calls[0];
    expect(dest).toBe(`C:/proj/${out.rel}`);
    expect(Array.from(bytes)).toEqual([1, 2, 3]);
  });

  it("keys the path on the content hash, so a dropped name can't escape", async () => {
    const out = await importFile("proj", fakeFile("../../etc/passwd.mp4"), fakeStore());
    expect(out.name).toBe("passwd.mp4");
    expect(out.rel).toMatch(/^library\/media_[0-9a-f]{12}\.mp4$/);
    expect(out.path).toBe(`C:/proj/${out.rel}`);
  });

  it("throws when there is no store (no desktop client)", async () => {
    await expect(importFile("proj", fakeFile("x.mp4"), null)).rejects.toThrow(/desktop client/);
  });
});

describe("importFileByReference", () => {
  const refStore = () => {
    const cat = new Map<string, string>();
    return {
      projectDir: "C:/proj",
      readBytes: async (_p: string) => new Uint8Array([1, 2, 3]),
      // The library reads as not there: as text, as JSON and when asked whether it is there.
      readText: async (p: string) => Promise.reject(new Error(`ENOENT ${p}`)),
      existsSure: async () => false,
      readJson: async (_p: string, fallback: unknown) => fallback,
      writeTextAtomic: async (p: string, c: string) => {
        cat.set(p, c);
        return true; // committed:true — registerLibraryClip now checks the write outcome
      },
    } as unknown as ProjectStoreAccess;
  };

  it("records the ABSOLUTE source path in the library without copying the bytes (external)", async () => {
    const out = await importFileByReference("proj", "D:/media/hero.mp4", refStore());
    expect(out.name).toBe("hero.mp4");
    expect(out.path).toBe("D:/media/hero.mp4"); // the absolute source, unchanged
    // An external entry's library path is where the file is; the ref a message or a tool names it by is its id
    // (components/chatMedia.ts attachmentsFromUploads, art-daddy/backlog#80).
    expect(out.rel).toBe("D:/media/hero.mp4");
    expect(out.id).toMatch(/^media_[0-9a-f]{12}$/);
  });

  it("throws without a store (no desktop client)", async () => {
    await expect(importFileByReference("proj", "D:/x.mp4", null)).rejects.toThrow(/desktop client/);
  });

  // art-daddy/backlog#746: every door a path can come through reaches this one, so a hidden `._` file a Mac made is
  // refused here by its name before a byte of it is read, whichever door forgot to leave it out.
  it("refuses a Mac's hidden companion file before reading a byte of it", async () => {
    const store = refStore();
    const read = vi.spyOn(store, "readBytes");
    await expect(importFileByReference("proj", "D:/card/._C0001.MP4", store)).rejects.toThrow(
      appleDoubleText("._C0001.MP4"),
    );
    expect(read).not.toHaveBeenCalled();
  });

  it("refuses a file that holds what a Mac keeps beside a clip, whatever it is called", async () => {
    const store = refStore();
    store.readBytes = async () => appleDoubleBytes();
    await expect(importFileByReference("proj", "D:/card/C0001.MP4", store)).rejects.toThrow(
      "'C0001.MP4' is not media",
    );
  });
});

// Reported in alpha: the app died on a ~1 GB import. `await file.arrayBuffer()` puts the WHOLE
// file in the webview's heap, so the renderer was killed before any of our code could report it
// -- which is why nothing reached Sentry. These assert the file NEVER passes through JS whole,
// not that some particular API was called.
describe("a large file is never materialised in the webview", () => {
  /** A file that refuses to be read whole, the way a real one refuses by crashing. */
  const hugeFile = (name: string, size: number, chunk = 8) => {
    let served = 0;
    return {
      name,
      arrayBuffer: () => {
        throw new Error("arrayBuffer() on a file this size is what killed the renderer");
      },
      stream: () => ({
        getReader: () => ({
          read: async () => {
            if (served >= size) return { done: true, value: undefined };
            const n = Math.min(chunk, size - served);
            served += n;
            return { done: false, value: new Uint8Array(n).fill(7) };
          },
          releaseLock: () => {},
        }),
      }),
    } as unknown as File;
  };

  const streamingStore = () => {
    const appended: number[] = [];
    const cat = new Map<string, string>();
    const renamed: Array<[string, string]> = [];
    const store = {
      projectDir: "C:/proj",
      canStreamImport: true,
      appendBytes: async (_p: string, d: Uint8Array) => {
        appended.push(d.length);
        return true;
      },
      probeMedia: async (_p: string, headBytes: number) => ({
        id12: "abcdef012345",
        sha256: "abcdef012345".padEnd(64, "0"),
        size: 1_000_000_000,
        head: new Uint8Array(Math.min(headBytes, 16)).fill(7),
      }),
      rename: async (from: string, to: string) => void renamed.push([from, to]),
      remove: async () => {},
      exists: async (p: string) => cat.has(p),
      // The library reads as not there: as text, as JSON and when asked whether it is there.
      readText: async (p: string) => Promise.reject(new Error(`ENOENT ${p}`)),
      existsSure: async () => false,
      readJson: async (_p: string, fallback: unknown) => fallback,
      writeTextAtomic: async (p: string, c: string) => {
        cat.set(p, c);
        return true;
      },
      writeBytesAtomic: async () => {
        throw new Error("the whole-buffer write path must not be reached for a streamed import");
      },
      readBytes: async () => {
        throw new Error("a referenced import must not read the file");
      },
    } as unknown as ProjectStoreAccess;
    return { store, appended, renamed, cat };
  };

  it("spools a drag-dropped file in chunks and never calls arrayBuffer()", async () => {
    const { store, appended, renamed } = streamingStore();
    const out = await importFile("proj", hugeFile("big.mp4", 40), store);
    expect(out.rel).toBe("library/media_abcdef012345.mp4");
    expect(appended.reduce((a, b) => a + b, 0)).toBe(40); // every byte written, none held
    expect(renamed[0]?.[1]).toBe("C:/proj/library/media_abcdef012345.mp4");
  });

  it("records the size the file really is, not the size of what JS held", async () => {
    const { store, cat } = streamingStore();
    await importFile("proj", hugeFile("big.mp4", 40), store);
    const written = JSON.parse([...cat.values()][0]) as { clips: { size_bytes: number }[] };
    expect(written.clips[0].size_bytes).toBe(1_000_000_000);
  });

  it("a referenced import does not read the file at all", async () => {
    const { store, appended } = streamingStore();
    const out = await importFileByReference("proj", "D:/media/huge.mp4", store);
    expect(out.rel).toBe("D:/media/huge.mp4"); // still recorded in place
    expect(appended).toEqual([]); // nothing copied
  });

  it("still works whole-buffer where streaming is unavailable (web/tests)", async () => {
    const write = vi.fn(async (_p: string, _b: Uint8Array) => {});
    const out = await importFile("proj", fakeFile("small.mp4", [1, 2, 3]), fakeStore(write));
    expect(write).toHaveBeenCalled();
    expect(out.rel).toMatch(/^library\/media_[0-9a-f]{12}\.mp4$/);
  });
});

// UJ-088 (witness 3LuwWwH6RRVj): the agent was told "library: []" while the person's files were being imported, because the app knew a batch one file at a time. Every door
// that imports a batch (the start screen's footage, the library and chat drops, the picker, an upload of File objects) goes through these two boundaries, so this walks them.
describe("a batch is known to the agent the instant it starts, and each file leaves when it lands", () => {
  const DIR = "C:/proj";
  const names = () => importingRows(DIR).map((r) => r.name);
  const gate = () => {
    let open!: () => void;
    let fail!: () => void;
    const promise = new Promise<void>((res, rej) => {
      open = res;
      fail = () => rej(new Error("disk read error"));
    });
    promise.catch(() => undefined);
    return { promise, open, fail };
  };
  const tick = async () => {
    for (let i = 0; i < 20; i++) await Promise.resolve();
  };
  afterEach(() => resetImportBatches());

  it("importFootage by path: all three are listed before anything is awaited; a landed file leaves while the others still come in; a failed one leaves too", async () => {
    const paths = ["a.mp4", "b.mp4", "c.mp4"].map((n) => `D:/shoot/${n}`);
    const gates = new Map(paths.map((p) => [p, gate()]));
    currentStore = {
      ...fakeStore(),
      readBytes: async (p: string) => {
        await gates.get(p)!.promise;
        return new Uint8Array([paths.indexOf(p) + 1]);
      },
    } as unknown as ProjectStoreAccess;
    const done = importFootage(
      "proj",
      paths.map((p) => ({ name: p.split("/").pop()!, path: p })),
    );
    expect(names()).toEqual(["a.mp4", "b.mp4", "c.mp4"]); // not one file at a time as the loop reaches each
    gates.get(paths[0])!.open();
    await vi.waitFor(() => expect(names()).toEqual(["b.mp4", "c.mp4"])); // hashing is real work, so this waits on it, not on a count of ticks
    gates.get(paths[1])!.fail(); // a file that cannot be read is not coming in either
    await vi.waitFor(() => expect(names()).toEqual(["c.mp4"]));
    gates.get(paths[2])!.open();
    const out = await done;
    expect(out.map((u) => u.name)).toEqual(["a.mp4", "c.mp4"]);
    expect(names()).toEqual([]);
    expect(useProjectNotice.getState().message).toMatch(/couldn't import b\.mp4/i);
  });

  it("uploadFiles (File objects) lists them by name at once and clears them when it ends, even when every file fails", async () => {
    currentStore = fakeStore();
    const open = gate();
    const slow = (name: string) =>
      ({
        name,
        arrayBuffer: async () => {
          await open.promise;
          return new Uint8Array([name.length]).buffer;
        },
      }) as unknown as File;
    const done = uploadFiles("proj", [slow("one.mp4"), slow("two.mp4")]);
    expect(names()).toEqual(["one.mp4", "two.mp4"]);
    open.fail(); // both reads fail
    await done;
    expect(names()).toEqual([]);
    expect(useProjectNotice.getState().message).toMatch(/couldn't import 2 files/i);
  });

  it("the picker's path (importViaDialog) registers its whole pick once the dialog answers", async () => {
    platformName = "tauri";
    openDialog.mockResolvedValue(["D:/shoot/x.mp4", "D:/shoot/y.mp4"]);
    const open = gate();
    currentStore = {
      ...fakeStore(),
      readBytes: async () => {
        await open.promise;
        return new Uint8Array([9]);
      },
    } as unknown as ProjectStoreAccess;
    const done = importViaDialog("proj", "Import media");
    await tick();
    expect(names()).toEqual(["x.mp4", "y.mp4"]);
    open.open();
    await done;
    expect(names()).toEqual([]);
  });

  it("a project with no store (the web build) registers nothing and still reports the failure", async () => {
    currentStore = null;
    await importFootage("proj", [{ name: "a.mp4", path: "D:/shoot/a.mp4" }]);
    expect(names()).toEqual([]);
    expect(useProjectNotice.getState().message).toMatch(/couldn't import a\.mp4/i);
  });
});
