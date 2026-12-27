import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";

import { onMachine, type Machine } from "../test/machine";
import {
  clipAbs,
  isProjectDirDead,
  joinPath,
  markProjectDirDead,
  ProjectStoreAccess,
  readJsonOrRecover,
  reviveProjectDir,
  type FsLike,
  type LibraryClip,
} from "./store";

class MockFs implements FsLike {
  files = new Map<string, string>();
  touch(path: string): void {
    this.files.set(joinPath(path), "");
  }
  set(path: string, contents: string): void {
    this.files.set(joinPath(path), contents);
  }
  async exists(path: string): Promise<boolean> {
    return this.files.has(joinPath(path));
  }
  async readTextFile(path: string): Promise<string> {
    const v = this.files.get(joinPath(path));
    if (v === undefined) throw new Error(`ENOENT ${path}`);
    return v;
  }
  async writeTextFile(path: string, contents: string): Promise<void> {
    this.files.set(joinPath(path), contents);
  }
  async mkdir(): Promise<void> {}
}

const DIR = "C:/Users/x/projects/proj1";

function withLibrary(fs: MockFs, clips: unknown[]): void {
  fs.set(
    joinPath(DIR, "internals", "library.json"),
    JSON.stringify({ version: 1, clips, folders: [] }),
  );
}

describe("readJsonOrRecover", () => {
  const P = joinPath(DIR, "internals", "library.json");

  it("returns the fallback for a missing file (no backup written)", async () => {
    const fs = new MockFs();
    expect(await readJsonOrRecover(fs, P, { v: 0 })).toEqual({ v: 0 });
    expect([...fs.files.keys()].some((k) => k.includes(".corrupt-"))).toBe(false);
  });

  it("parses valid JSON", async () => {
    const fs = new MockFs();
    fs.set(P, JSON.stringify({ version: 2, clips: [1] }));
    expect(await readJsonOrRecover(fs, P, {})).toEqual({ version: 2, clips: [1] });
  });

  it("preserves corrupt bytes to a .corrupt sibling (copy) and degrades to fallback", async () => {
    const fs = new MockFs();
    fs.set(P, "{ not json");
    const out = await readJsonOrRecover(fs, P, { version: 1, clips: [] });
    expect(out).toEqual({ version: 1, clips: [] });
    const backup = [...fs.files.entries()].find(([k]) => k.includes(".corrupt-"));
    expect(backup?.[1]).toBe("{ not json"); // exact bytes preserved for recovery
    expect(fs.files.get(joinPath(P))).toBe("{ not json"); // no rename support -> original left in place
  });

  it("moves corrupt bytes aside via rename when available (original removed)", async () => {
    const renames: [string, string][] = [];
    const fs = new (class extends MockFs {
      async rename(from: string, to: string): Promise<void> {
        renames.push([from, to]);
        const v = this.files.get(joinPath(from));
        this.files.delete(joinPath(from));
        if (v !== undefined) this.files.set(joinPath(to), v);
      }
    })();
    fs.set(P, "corrupt");
    const out = await readJsonOrRecover(fs, P, { ok: true });
    expect(out).toEqual({ ok: true });
    expect(renames.length).toBe(1);
    expect(await fs.exists(P)).toBe(false); // original moved away, not clobbered
    const backup = [...fs.files.entries()].find(([k]) => k.includes(".corrupt-"));
    expect(backup?.[1]).toBe("corrupt");
  });
});

describe("joinPath", () => {
  it("normalises separators and trims stray slashes", () => {
    expect(joinPath("C:\\a\\", "/b/", "c")).toBe("C:/a/b/c");
    expect(joinPath("", "x")).toBe("x");
  });
});

describe("clipAbs", () => {
  it("joins a copied clip onto the project dir; uses an external clip's absolute path as-is", () => {
    expect(clipAbs(DIR, { id: "a", path: "library/a.mp4" })).toBe(joinPath(DIR, "library/a.mp4"));
    expect(clipAbs(DIR, { id: "b", path: "D:/footage/hero.mp4", external: true })).toBe(
      "D:/footage/hero.mp4",
    );
  });
});

describe("ProjectStoreAccess.resolveRef", () => {
  it("resolves a clip id", async () => {
    const fs = new MockFs();
    withLibrary(fs, [{ id: "media_abc", path: "library/media_abc.mp4", filename: "vid.mp4" }]);
    fs.touch(joinPath(DIR, "library/media_abc.mp4"));
    const store = new ProjectStoreAccess(DIR, fs);
    expect(await store.resolveRef("media_abc")).toBe(joinPath(DIR, "library/media_abc.mp4"));
  });

  // The catalog stores `path: library/media_abc.mp4` while the id has no extension, so the
  // basename of the very path we persist is a shape a caller will inevitably use. It used to
  // return null: a `media_`-prefixed ref got ONE chance at an exact id and no fallback, which
  // broke inspect_media/library_op on real pasted media.
  it.each([
    ["id + extension", "media_abc.mp4"],
    ["the stored project-relative path", "library/media_abc.mp4"],
    ["the stored path's basename", "media_abc.mp4"],
    ["the catalog filename", "vid.mp4"],
  ])("resolves a clip by %s", async (_label, ref) => {
    const fs = new MockFs();
    withLibrary(fs, [{ id: "media_abc", path: "library/media_abc.mp4", filename: "vid.mp4" }]);
    fs.touch(joinPath(DIR, "library/media_abc.mp4"));
    const store = new ProjectStoreAccess(DIR, fs);
    expect(await store.resolveRef(ref)).toBe(joinPath(DIR, "library/media_abc.mp4"));
  });

  it("still returns null for a media_ ref that names nothing in the catalog", async () => {
    const fs = new MockFs();
    withLibrary(fs, [{ id: "media_abc", path: "library/media_abc.mp4", filename: "vid.mp4" }]);
    fs.touch(joinPath(DIR, "library/media_abc.mp4"));
    const store = new ProjectStoreAccess(DIR, fs);
    expect(await store.resolveRef("media_nope")).toBeNull();
    expect(await store.resolveRef("media_nope.mp4")).toBeNull();
  });

  // A DERIVED artifact is named after the media it came from, so the catalog's
  // basename/stem matching used to swallow it: asking for the thumbnail JPG returned the
  // library MP4, and since that answer was non-null the poster fallback never ran — every
  // timeline + library thumbnail became an <img> pointing at an 85 MB video.
  it("resolves an artifact PATH to the artifact, not to the media sharing its stem", async () => {
    const fs = new MockFs();
    withLibrary(fs, [{ id: "media_abc", path: "library/media_abc.mp4", filename: "vid.mp4" }]);
    fs.touch(joinPath(DIR, "library/media_abc.mp4"));
    fs.touch(joinPath(DIR, "internals/cache/thumbnails/media_abc.jpg"));
    const store = new ProjectStoreAccess(DIR, fs);
    expect(await store.resolveRef("internals/cache/thumbnails/media_abc.jpg")).toBe(
      joinPath(DIR, "internals/cache/thumbnails/media_abc.jpg"),
    );
  });

  it("returns null for an artifact path that does NOT exist, so callers fall through", async () => {
    // The bug wasn't just the wrong path — it was a TRUTHY wrong path, which suppressed
    // every fallback the caller had (poster, then the source image).
    const fs = new MockFs();
    withLibrary(fs, [{ id: "media_abc", path: "library/media_abc.mp4", filename: "vid.mp4" }]);
    fs.touch(joinPath(DIR, "library/media_abc.mp4"));
    const store = new ProjectStoreAccess(DIR, fs);
    expect(await store.resolveRef("internals/cache/thumbnails/media_abc.jpg")).toBeNull();
  });

  it("does not let a media_ prefix smuggle a path escape past the agent guard", async () => {
    const fs = new MockFs();
    withLibrary(fs, [{ id: "media_abc", path: "library/media_abc.mp4", filename: "vid.mp4" }]);
    fs.touch(joinPath(DIR, "library/media_abc.mp4"));
    fs.touch("C:/secret/passwords.txt");
    const store = new ProjectStoreAccess(DIR, fs);
    // The widened matching must not have opened a new route for an untrusted ref.
    expect(await store.resolveMediaRef("media_../../secret/passwords.txt")).toBeNull();
    expect(await store.resolveMediaRef("media_abc/../../../secret/passwords.txt")).toBeNull();
    expect(await store.resolveMediaRef("C:/secret/passwords.txt")).toBeNull();
  });

  it("resolves an external (referenced-in-place) clip by its absolute path; null when missing", async () => {
    const fs = new MockFs();
    const ABS = "D:/footage/hero.mp4";
    fs.set(
      joinPath(DIR, "internals", "library.json"),
      JSON.stringify({
        version: 1,
        clips: [{ id: "media_ext", path: ABS, external: true, filename: "hero.mp4" }],
        folders: [],
      }),
    );
    fs.touch(ABS);
    const store = new ProjectStoreAccess(DIR, fs);
    expect(await store.resolveRef("media_ext")).toBe(joinPath(ABS));
    fs.files.delete(joinPath(ABS)); // source went offline
    expect(await store.resolveRef("media_ext")).toBeNull();
  });

  it("resolves by filename and by alias", async () => {
    const fs = new MockFs();
    withLibrary(fs, [
      { id: "clip_a", path: "library/clip_a.mp4", filename: "vid.mp4", aliases: ["hero"] },
    ]);
    fs.touch(joinPath(DIR, "library/clip_a.mp4"));
    const store = new ProjectStoreAccess(DIR, fs);
    expect(await store.resolveRef("vid.mp4")).toBe(joinPath(DIR, "library/clip_a.mp4"));
    expect(await store.resolveRef("hero")).toBe(joinPath(DIR, "library/clip_a.mp4"));
  });

  it("resolves an existing absolute path", async () => {
    const fs = new MockFs();
    fs.touch("C:/tmp/x.mp4");
    expect(await new ProjectStoreAccess(DIR, fs).resolveRef("C:/tmp/x.mp4")).toBe("C:/tmp/x.mp4");
  });

  it("resolves a project-relative path", async () => {
    const fs = new MockFs();
    fs.touch(joinPath(DIR, "inputs/a.wav"));
    expect(await new ProjectStoreAccess(DIR, fs).resolveRef("inputs/a.wav")).toBe(
      joinPath(DIR, "inputs/a.wav"),
    );
  });

  it("returns null for empty / unknown / missing refs", async () => {
    const store = new ProjectStoreAccess(DIR, new MockFs());
    expect(await store.resolveRef("")).toBeNull();
    expect(await store.resolveRef("nope")).toBeNull();
    expect(await store.resolveRef("clip_missing")).toBeNull();
    expect(await store.resolveRef("C:/nope.mp4")).toBeNull();
  });

  it("tolerates a missing or corrupt catalog", async () => {
    const fs = new MockFs();
    fs.set(joinPath(DIR, "internals", "library.json"), "{bad json");
    const store = new ProjectStoreAccess(DIR, fs);
    expect(await store.listClips()).toEqual([]);
    expect(await store.resolveRef("clip_x")).toBeNull();
  });
});

// A library panel looks all its tiles up at once, and each look-up by id read the whole library file
// (art-daddy/backlog#740).
describe("ProjectStoreAccess.resolveRef, asked for many refs at once", () => {
  const LIBRARY = joinPath(DIR, "internals", "library.json");
  const row = (id: string) => ({ id, path: `library/${id}.mp4` });
  const fileOf = (id: string) => joinPath(DIR, row(id).path);

  it("finds them all with one read of the library", async () => {
    class ReadCountingFs extends MockFs {
      libraryReads = 0;
      override async readTextFile(path: string): Promise<string> {
        if (joinPath(path) === LIBRARY) this.libraryReads += 1;
        return super.readTextFile(path);
      }
    }
    const fs = new ReadCountingFs();
    const ids = Array.from({ length: 50 }, (_, i) => `media_${i}`);
    withLibrary(fs, ids.map(row));
    for (const id of ids) fs.touch(fileOf(id));
    const store = new ProjectStoreAccess(DIR, fs);
    expect(await Promise.all(ids.map((id) => store.resolveRef(id)))).toEqual(ids.map(fileOf));
    expect(fs.libraryReads).toBe(1);
  });

  // The editor and the assistant's tools each hold a store over the one folder.
  it.each(["the same store", "another store"])(
    "a look-up made after %s wrote the library is not answered from a read that began before",
    async (who) => {
      let begun!: () => void;
      let finish!: () => void;
      const reading = new Promise<void>((done) => (begun = done));
      const finished = new Promise<void>((done) => (finish = done));
      class SlowFirstRead extends MockFs {
        private first = true;
        override async readTextFile(path: string): Promise<string> {
          const text = await super.readTextFile(path);
          if (this.first && joinPath(path) === LIBRARY) {
            this.first = false;
            begun();
            await finished;
          }
          return text;
        }
      }
      const fs = new SlowFirstRead();
      withLibrary(fs, []);
      fs.touch(fileOf("media_new"));
      const store = new ProjectStoreAccess(DIR, fs);
      const writer = who === "the same store" ? store : new ProjectStoreAccess(DIR, fs);
      const early = store.resolveRef("media_new");
      await reading;
      await writer.writeTextAtomic(
        LIBRARY,
        JSON.stringify({ version: 1, clips: [row("media_new")] }),
      );
      const late = store.resolveRef("media_new");
      finish();
      expect(await late).toBe(fileOf("media_new"));
      await early;
    },
  );

  // Where the file system cannot rename, the library is written in place, and a read can meet half of it. A tile looks
  // its film up once, so an answer of "not there" would leave it without its picture.
  it("asks again when it met the library half-written", async () => {
    class HalfOnce extends MockFs {
      private half = true;
      override async readTextFile(path: string): Promise<string> {
        const text = await super.readTextFile(path);
        if (!this.half || joinPath(path) !== LIBRARY) return text;
        this.half = false;
        return text.slice(0, text.length / 2);
      }
    }
    const fs = new HalfOnce();
    withLibrary(fs, [row("media_a")]);
    fs.touch(fileOf("media_a"));
    expect(await new ProjectStoreAccess(DIR, fs).resolveRef("media_a")).toBe(fileOf("media_a"));
  });
});

describe("ProjectStoreAccess.linksFile (the library's files outside the project, UJ-027)", () => {
  const CARD = "E:/PRIVATE/M4ROOT/CLIP/C0001.MP4";

  function linked(): { fs: MockFs; store: ProjectStoreAccess } {
    const fs = new MockFs();
    withLibrary(fs, [
      { id: "media_card", path: CARD, external: true, filename: "C0001.MP4" },
      { id: "media_copy", path: "library/media_copy.mp4" },
    ]);
    return { fs, store: new ProjectStoreAccess(DIR, fs) };
  }

  it("is true for a file the library links from elsewhere, whichever separators name it", async () => {
    const { store } = linked();
    expect(await store.linksFile(CARD)).toBe(true);
    expect(await store.linksFile(CARD.replace(/\//g, "\\"))).toBe(true);
  });

  it("is false for anything the library does not link: a sibling, a copied entry, a stranger", async () => {
    const { store } = linked();
    expect(await store.linksFile("E:/PRIVATE/M4ROOT/CLIP/C0002.MP4")).toBe(false);
    // A copied entry lives in the project's own folder; it is not a link out of it.
    expect(await store.linksFile(joinPath(DIR, "library/media_copy.mp4"))).toBe(false);
    expect(await store.linksFile("C:/secret/passwords.txt")).toBe(false);
    expect(await store.linksFile("")).toBe(false);
  });

  it("is false once the entry is gone from the catalog, and when the catalog is unreadable", async () => {
    const { fs, store } = linked();
    withLibrary(fs, [{ id: "media_copy", path: "library/media_copy.mp4" }]);
    expect(await store.linksFile(CARD)).toBe(false);
    fs.set(joinPath(DIR, "internals", "library.json"), "{bad json");
    expect(await store.linksFile(CARD)).toBe(false);
  });
});

// UJ-014: a linked file the user moved or deleted. Every reader asks the store, so the rule has one
// owner: a LINKED row whose path is not on disk. Copied media lives in the project and cannot go
// offline; media still being generated has no file yet by design.
describe("ProjectStoreAccess offline media (UJ-014)", () => {
  const GONE = "D:/Downloads/iCloud Fotos/New Jeans.mp3";
  const HERE = "D:/Downloads/kept.mp4";

  function library(): { fs: MockFs; store: ProjectStoreAccess } {
    const fs = new MockFs();
    fs.touch(HERE);
    withLibrary(fs, [
      { id: "media_gone", path: GONE, external: true, filename: "New Jeans.mp3", aliases: ["nj"] },
      { id: "media_here", path: HERE, external: true, filename: "kept.mp4" },
      { id: "media_copy", path: "library/media_copy.mp4", filename: "copy.mp4" },
      { id: "media_gen", path: "D:/gen/pending.mp4", external: true, status: "generating" },
      { id: "media_bad", path: "D:/gen/refused.mp4", external: true, status: "failed" },
    ]);
    return { fs, store: new ProjectStoreAccess(DIR, fs) };
  }

  it("names a linked file that is gone, by every handle a caller has for it", async () => {
    const { store } = library();
    for (const ref of [
      "media_gone",
      " media_gone\n",
      "New Jeans.mp3",
      "nj",
      GONE,
      GONE.replace(/\//g, "\\"),
    ]) {
      expect(await store.offlineMedia(ref), ref).toMatchObject({
        id: "media_gone",
        filename: "New Jeans.mp3",
      });
    }
  });

  it("is null for a linked file that is there, for copied media, for generating media, for a stranger", async () => {
    const { fs, store } = library();
    expect(await store.offlineMedia("media_here")).toBeNull();
    expect(await store.offlineMedia(HERE)).toBeNull(); // by its path: that row, not another link
    expect(await store.offlineMedia("D:/Downloads/stranger.mp4")).toBeNull();
    expect(await store.offlineMedia("media_copy")).toBeNull(); // missing, but not a link
    expect(fs.files.has(joinPath(DIR, "library/media_copy.mp4"))).toBe(false);
    expect(await store.offlineMedia("media_gen")).toBeNull(); // no file YET, by design
    expect(await store.offlineMedia("media_bad")).toBeNull(); // a failed generation says so itself
    expect(await store.offlineMedia("media_typo")).toBeNull();
    expect(await store.offlineMedia("")).toBeNull();
  });

  it("lists exactly the offline links, and follows the file back", async () => {
    const { fs, store } = library();
    expect(await store.libraryOffline()).toEqual(["media_gone"]);
    fs.touch(GONE);
    expect(await store.libraryOffline()).toEqual([]);
    expect(await store.offlineMedia("media_gone")).toBeNull();
  });

  it("answers nothing offline when the catalog is unreadable", async () => {
    const { fs, store } = library();
    fs.set(joinPath(DIR, "internals", "library.json"), "{bad json");
    expect(await store.libraryOffline()).toEqual([]);
    expect(await store.offlineMedia("media_gone")).toBeNull();
  });

  // The indexer holds the row of each film the library announced, and asks this before each of its jobs: reading the
  // whole library to answer cost every film of a folder a read of everything linked before it (review-230 of
  // backlog#740).
  it("answers from the rows a caller holds without reading the library", async () => {
    class ReadCountingFs extends MockFs {
      libraryReads = 0;
      override async readTextFile(path: string): Promise<string> {
        if (path.endsWith("library.json")) this.libraryReads += 1;
        return super.readTextFile(path);
      }
    }
    const fs = new ReadCountingFs();
    const { fs: seeded } = library();
    for (const [k, v] of seeded.files) fs.set(k, v);
    const store = new ProjectStoreAccess(DIR, fs);
    const rows = await store.listClips();
    const here = rows.find((c) => c.id === "media_here")!;
    const gone = rows.find((c) => c.id === "media_gone")!;
    fs.libraryReads = 0;

    expect(await store.offlineMedia(HERE, [here])).toBeNull();
    expect(await store.offlineMedia(HERE.replace(/\//g, "\\"), [here])).toBeNull();
    // A file that is gone is named by its row, whichever separators ask for it.
    expect(await store.offlineMedia(GONE.replace(/\//g, "\\"), [gone])).toMatchObject({
      id: "media_gone",
    });
    expect(await store.offlineMedia("media_gone", [gone])).toMatchObject({ id: "media_gone" });
    fs.touch(GONE);
    expect(await store.offlineMedia(GONE, [gone])).toBeNull();
    expect(fs.libraryReads).toBe(0);
  });

  // Every tool that could not resolve a ref asks this with whatever the assistant typed, so a path no linked row names
  // is never looked for on disk: media by reference (agentRefs.conformance.test.ts). Round 1 of review-230 asked the
  // disk about any absolute path before its row, and every tool's refusal of a stranger's path touched that path.
  it("never looks on disk for a path no linked row names, and asks only about a row's own file", async () => {
    class SeeingFs extends MockFs {
      seen: string[] = [];
      override async exists(path: string): Promise<boolean> {
        this.seen.push(joinPath(path));
        return super.exists(path);
      }
      override async readTextFile(path: string): Promise<string> {
        this.seen.push(joinPath(path));
        return super.readTextFile(path);
      }
    }
    const fs = new SeeingFs();
    const { fs: seeded } = library();
    for (const [k, v] of seeded.files) fs.set(k, v);
    fs.touch("D:/Downloads/stranger.mp4"); // there, and no row names it
    const store = new ProjectStoreAccess(DIR, fs);
    const catalog = joinPath(DIR, "internals", "library.json");
    const touched = (): string[] => fs.seen.filter((p) => p !== catalog);

    for (const stranger of [
      "D:/Downloads/stranger.mp4",
      "D:\\Downloads\\stranger.mp4",
      "D:/Downloads/nowhere.mp4",
      joinPath(DIR, "library/media_copy.mp4"), // copied media by its path on disk: not a link
      "D:/gen/pending.mp4", // a generating row's: no file YET, by design
    ]) {
      fs.seen = [];
      expect(await store.offlineMedia(stranger), stranger).toBeNull();
      expect(touched(), stranger).toEqual([]);
    }
    // The control: a linked row's own file is asked about, and nothing else.
    fs.seen = [];
    expect(await store.offlineMedia(GONE)).toMatchObject({ id: "media_gone" });
    expect(touched()).toEqual([joinPath(GONE)]);
  });

  // Every library change asks this of every linked file. Asked one file at a time, each question was a command the
  // desktop window's own thread waits for, and a folder link froze the window (backlog#740).
  it("asks about every linked file in one call where the filesystem can, and says what the one-row rule says", async () => {
    class OneCallFs extends MockFs {
      batches: string[][] = [];
      byOne: string[] = [];
      override async exists(path: string): Promise<boolean> {
        if (!path.endsWith("library.json")) this.byOne.push(path);
        return super.exists(path);
      }
      async existsMany(paths: string[]): Promise<boolean[]> {
        this.batches.push(paths);
        return paths.map((p) => this.files.has(joinPath(p)));
      }
    }
    const ON_DISK = ["D:/a.mp4", "D:/b.mp4", "E:/c.mov"];
    const spec = fc.record({
      path: fc.constantFrom(...ON_DISK, "D:\\a.mp4", "F:/never.mp4", "library/media_x.mp4"),
      external: fc.constantFrom(true, false, undefined),
      status: fc.constantFrom(undefined, "ready", "generating", "failed"),
    });
    await fc.assert(
      fc.asyncProperty(
        fc.array(spec, { maxLength: 12 }),
        fc.subarray(ON_DISK),
        async (specs, present) => {
          const rows: LibraryClip[] = specs.map((s, i) => ({ id: `media_${i}`, ...s }));
          const fs = new OneCallFs();
          const plain = new MockFs();
          for (const p of present) [fs, plain].forEach((f) => f.touch(p));
          [fs, plain].forEach((f) => withLibrary(f, rows));
          const store = new ProjectStoreAccess(DIR, fs);
          const rule = new Set<string>();
          for (const r of rows) if (await store.isOffline(r)) rule.add(r.id);
          fs.byOne = [];

          expect(await store.offlineIds(rows)).toEqual(rule);
          expect(await store.libraryOffline()).toEqual(
            rows.filter((r) => rule.has(r.id)).map((r) => r.id),
          );
          // One call each time, each file in it once, and never one by one.
          expect(fs.byOne).toEqual([]);
          expect(fs.batches.length).toBeLessThanOrEqual(2);
          for (const b of fs.batches) expect(new Set(b).size).toBe(b.length);
          // A filesystem that can only answer one at a time says the same.
          expect(await new ProjectStoreAccess(DIR, plain).offlineIds(rows)).toEqual(rule);
        },
      ),
      { numRuns: 200 },
    );
  });
});

// One door. A ref the resolver accepts for READY media must also be recognised as a generation in
// flight when the same row is still being made. `pendingMedia` matched only the id, the filename and
// an alias while `resolveRef` also takes the stored path, its basename and its stem, so a
// `library/<id>.<ext>` ref to a generating asset (the form a model invents after being told "not
// found") was not pending: it fell through to ffprobe and came back as "No such file or directory".
describe("ProjectStoreAccess.pendingMedia answers for every form resolveRef accepts", () => {
  const ROW = {
    id: "media_gen_a1b2c3",
    path: "library/media_gen_a1b2c3.wav",
    filename: "voiceover.wav",
    aliases: ["vo"],
    kind: "audio",
  };
  const FORMS = [
    "media_gen_a1b2c3",
    "voiceover.wav",
    "vo",
    "library/media_gen_a1b2c3.wav",
    "library\\media_gen_a1b2c3.wav",
    "media_gen_a1b2c3.wav",
    " media_gen_a1b2c3\n",
  ];

  it.each(FORMS)(
    "%j names the same row whether its file exists (resolveRef) or is still being made",
    async (form) => {
      const ready = new MockFs();
      withLibrary(ready, [ROW]);
      ready.touch(joinPath(DIR, ROW.path));
      // The precondition: the resolver itself accepts this form.
      expect(await new ProjectStoreAccess(DIR, ready).resolveRef(form)).toBe(
        joinPath(DIR, ROW.path),
      );

      const making = new MockFs();
      withLibrary(making, [{ ...ROW, status: "generating", added_at: 1_790_000_000 }]);
      const row = await new ProjectStoreAccess(DIR, making).pendingMedia(form);
      expect(row?.id).toBe(ROW.id);
    },
  );

  it("is null for ready media, a stranger, an empty ref and a raw system path", async () => {
    const fs = new MockFs();
    withLibrary(fs, [
      { ...ROW, status: "generating" },
      { id: "media_ready", path: "library/media_ready.mp4", filename: "ready.mp4", kind: "video" },
    ]);
    const store = new ProjectStoreAccess(DIR, fs);
    for (const ref of [
      "media_ready",
      "library/media_ready.mp4",
      "media_gen_zzzzzz",
      "library/media_gen_zzzzzz.wav",
      "",
      "  ",
      "C:/elsewhere/media_gen_a1b2c3.wav",
    ])
      expect(await store.pendingMedia(ref), JSON.stringify(ref)).toBeNull();
  });

  it("still answers for a FAILED generation, with the reason, so a tool can say it failed", async () => {
    const fs = new MockFs();
    withLibrary(fs, [{ ...ROW, status: "failed", error: "content filter" }]);
    expect(
      await new ProjectStoreAccess(DIR, fs).pendingMedia("library/media_gen_a1b2c3.wav"),
    ).toMatchObject({
      id: ROW.id,
      status: "failed",
      error: "content filter",
    });
  });

  // What was asked for is the only length a still-generating asset has: a video says how many
  // seconds it was requested at. A value that cannot be a length is never passed on.
  it("carries the length the generation was asked for, when the row records a usable one", async () => {
    const fs = new MockFs();
    withLibrary(fs, [
      {
        ...ROW,
        id: "media_gen_v8",
        path: "library/media_gen_v8.mp4",
        kind: "video",
        status: "generating",
        duration_s: 8,
      },
      {
        ...ROW,
        id: "media_gen_v0",
        path: "library/media_gen_v0.mp4",
        kind: "video",
        status: "generating",
        duration_s: 0,
      },
      {
        ...ROW,
        id: "media_gen_vx",
        path: "library/media_gen_vx.mp4",
        kind: "video",
        status: "generating",
        duration_s: "soon",
      },
      {
        ...ROW,
        id: "media_gen_vn",
        path: "library/media_gen_vn.mp4",
        kind: "video",
        status: "generating",
      },
    ]);
    const store = new ProjectStoreAccess(DIR, fs);
    expect((await store.pendingMedia("media_gen_v8"))?.duration_s).toBe(8);
    for (const id of ["media_gen_v0", "media_gen_vx", "media_gen_vn"])
      expect((await store.pendingMedia(id))?.duration_s, id).toBeUndefined();
  });
});

// 4f: what a transcript or loudness figure in the app cache is kept under. The rule is WHICH
// bytes: the same for a copy in another project and for a linked file moved and relinked, and
// different the moment a linked file is written again.
describe("ProjectStoreAccess.fileIdentity (the app cache's key for a file)", () => {
  class StatFs extends MockFs {
    written = new Map<string, number>();
    put(path: string, contents: string, at: number): void {
      this.set(path, contents);
      this.written.set(joinPath(path), at);
    }
    async stat(path: string): Promise<{ isDirectory: boolean; size: number; mtimeMs?: number }> {
      const v = this.files.get(joinPath(path));
      if (v === undefined) throw new Error(`ENOENT ${path}`);
      return { isDirectory: false, size: v.length, mtimeMs: this.written.get(joinPath(path)) };
    }
  }
  const OTHER = "C:/Users/x/projects/proj2";
  const id = (fs: FsLike, dir: string, abs: string) =>
    new ProjectStoreAccess(dir, fs).fileIdentity(abs);
  const lib = (fs: StatFs, dir: string, clips: unknown[]) =>
    fs.set(joinPath(dir, "internals", "library.json"), JSON.stringify({ clips }));

  it("names a copy in another project as the same file, whenever each was written", async () => {
    const fs = new StatFs();
    for (const [dir, at] of [
      [DIR, 1_000],
      [OTHER, 90_000_000],
    ] as const) {
      lib(fs, dir, [{ id: "media_abc", path: "library/media_abc.mp4" }]);
      fs.put(joinPath(dir, "library/media_abc.mp4"), "bytes", at);
    }
    const here = await id(fs, DIR, joinPath(DIR, "library/media_abc.mp4"));
    expect(here).toBeTruthy();
    expect(await id(fs, OTHER, joinPath(OTHER, "library/media_abc.mp4"))).toBe(here);
  });

  it("follows a linked file that moved, and not one written again where it lies", async () => {
    const fs = new StatFs();
    const link = (path: string) =>
      lib(fs, DIR, [{ id: "media_lnk", path, filename: "talk.mp4", external: true }]);
    fs.put("D:/shoot/talk.mp4", "bytes", 5_000);
    link("D:/shoot/talk.mp4");
    const before = await id(fs, DIR, "D:/shoot/talk.mp4");

    fs.put("E:/moved/talk.mp4", "bytes", 5_000); // moved: same bytes, same time
    link("E:/moved/talk.mp4");
    expect(await id(fs, DIR, "E:\\moved\\talk.mp4")).toBe(before);

    fs.put("E:/moved/talk.mp4", "bytez", 9_000); // edited in place: same size, later
    expect(await id(fs, DIR, "E:/moved/talk.mp4")).not.toBe(before);
    fs.put("E:/moved/talk.mp4", "bytes!", 5_000); // another size, even at the old time
    expect(await id(fs, DIR, "E:/moved/talk.mp4")).not.toBe(before);
  });

  it("tells two files apart that the library does not know", async () => {
    const fs = new StatFs();
    fs.put("D:/a/take.mp4", "bytes", 5_000);
    fs.put("D:/b/take.mp4", "bytes", 5_000);
    const a = await id(fs, DIR, "D:/a/take.mp4");
    expect(a).toBeTruthy();
    expect(await id(fs, DIR, "D:/b/take.mp4")).not.toBe(a);
    expect(await id(fs, DIR, " D:\\a\\take.mp4 ")).toBe(a); // however the path is written
    // ...and a file the library does not know never borrows the name of one it does.
    lib(fs, DIR, [{ id: "media_abc", path: "library/media_abc.mp4" }]);
    fs.put(joinPath(DIR, "library/media_abc.mp4"), "bytes", 5_000);
    const known = await id(fs, DIR, joinPath(DIR, "library/media_abc.mp4"));
    expect(await id(fs, DIR, "D:/a/take.mp4")).not.toBe(known);
  });

  // Filesystems keep write times at different precision (exFAT 10 ms, FAT 2 s): a copy that lost
  // the milliseconds is the same file.
  it("reads a write time to the second", async () => {
    const fs = new StatFs();
    fs.put("D:/a/take.mp4", "bytes", 5_000);
    const a = await id(fs, DIR, "D:/a/take.mp4");
    fs.put("D:/a/take.mp4", "bytes", 5_990);
    expect(await id(fs, DIR, "D:/a/take.mp4")).toBe(a);
    fs.put("D:/a/take.mp4", "bytes", 6_000);
    expect(await id(fs, DIR, "D:/a/take.mp4")).not.toBe(a);
  });

  it("names nothing it cannot vouch for: no file, no stat, no time for a linked file", async () => {
    const fs = new StatFs();
    expect(await id(fs, DIR, "D:/gone.mp4")).toBeNull();
    expect(await id(new MockFs(), DIR, "D:/gone.mp4")).toBeNull();
    fs.set("D:/untimed.mp4", "bytes"); // a platform that does not say when it was written
    expect(await id(fs, DIR, "D:/untimed.mp4")).toBeNull();
    fs.put("D:/nan.mp4", "bytes", Number.NaN); // or says it in a way that is not a time
    expect(await id(fs, DIR, "D:/nan.mp4")).toBeNull();
    const folder = Object.assign(new StatFs(), {
      stat: async () => ({ isDirectory: true, size: 0, mtimeMs: 5_000 }),
    });
    expect(await id(folder, DIR, "D:/shoot")).toBeNull();
  });
});

describe("ProjectStoreAccess.resolveMediaRef (narrow agent-facing resolver)", () => {
  it("REJECTS a bare absolute path even when the file exists (resolveRef would accept it)", async () => {
    const fs = new MockFs();
    fs.touch("C:/secret/passwords.txt");
    const store = new ProjectStoreAccess(DIR, fs);
    // The trusted internal resolver accepts an absolute path...
    expect(await store.resolveRef("C:/secret/passwords.txt")).toBe("C:/secret/passwords.txt");
    // ...but the narrow agent-facing resolver refuses it: a crafted media_ref must not become an
    // arbitrary-file read (+ exfil-to-model via video_ask/inspect_media).
    expect(await store.resolveMediaRef("C:/secret/passwords.txt")).toBeNull();
    expect(await store.resolveMediaRef("/etc/passwd")).toBeNull();
    expect(await store.resolveMediaRef("\\\\server\\share\\x")).toBeNull();
  });

  it("REJECTS a project-relative path that escapes the project with `..` (even if the target exists)", async () => {
    const fs = new MockFs();
    fs.touch(joinPath(DIR, "../../etc/passwd"));
    const store = new ProjectStoreAccess(DIR, fs);
    expect(await store.resolveMediaRef("../../etc/passwd")).toBeNull();
    expect(await store.resolveMediaRef("sub/../../escape.txt")).toBeNull();
  });

  it("still resolves a registered library id / filename / alias", async () => {
    const fs = new MockFs();
    withLibrary(fs, [
      { id: "media_abc", path: "library/media_abc.mp4", filename: "vid.mp4", aliases: ["hero"] },
    ]);
    fs.touch(joinPath(DIR, "library/media_abc.mp4"));
    const store = new ProjectStoreAccess(DIR, fs);
    expect(await store.resolveMediaRef("media_abc")).toBe(joinPath(DIR, "library/media_abc.mp4"));
    expect(await store.resolveMediaRef("vid.mp4")).toBe(joinPath(DIR, "library/media_abc.mp4"));
    expect(await store.resolveMediaRef("hero")).toBe(joinPath(DIR, "library/media_abc.mp4"));
  });

  it("reaches an EXTERNAL clip via its media_id (its registered absolute path), NOT via a raw absolute string", async () => {
    const fs = new MockFs();
    const ABS = "D:/footage/hero.mp4";
    fs.set(
      joinPath(DIR, "internals", "library.json"),
      JSON.stringify({
        version: 1,
        clips: [{ id: "media_ext", path: ABS, external: true, filename: "hero.mp4" }],
        folders: [],
      }),
    );
    fs.touch(ABS);
    const store = new ProjectStoreAccess(DIR, fs);
    // Named by its id -> resolves to the registered external path (legitimate).
    expect(await store.resolveMediaRef("media_ext")).toBe(joinPath(ABS));
    // The very same absolute path typed directly by the agent is refused.
    expect(await store.resolveMediaRef(ABS)).toBeNull();
  });

  it("resolves a contained project-relative path; null for empty / unknown", async () => {
    const fs = new MockFs();
    fs.touch(joinPath(DIR, "inputs/a.wav"));
    const store = new ProjectStoreAccess(DIR, fs);
    expect(await store.resolveMediaRef("inputs/a.wav")).toBe(joinPath(DIR, "inputs/a.wav"));
    expect(await store.resolveMediaRef("")).toBeNull();
    expect(await store.resolveMediaRef("nope")).toBeNull();
  });
});

describe("ProjectStoreAccess.writeBytesAtomic (staged library commit)", () => {
  class BytesFs implements FsLike {
    files = new Map<string, string>();
    bytes = new Map<string, Uint8Array>();
    renames: Array<[string, string]> = [];
    failRename = false;
    async exists(p: string): Promise<boolean> {
      const n = joinPath(p);
      return this.files.has(n) || this.bytes.has(n);
    }
    async readTextFile(p: string): Promise<string> {
      const v = this.files.get(joinPath(p));
      if (v === undefined) throw new Error(`ENOENT ${p}`);
      return v;
    }
    async writeTextFile(p: string, c: string): Promise<void> {
      this.files.set(joinPath(p), c);
    }
    async mkdir(): Promise<void> {}
    async writeBytes(p: string, d: Uint8Array): Promise<void> {
      this.bytes.set(joinPath(p), d);
    }
    async readBytes(p: string): Promise<Uint8Array> {
      const v = this.bytes.get(joinPath(p));
      if (v === undefined) throw new Error(`ENOENT ${p}`);
      return v;
    }
    async rename(from: string, to: string): Promise<void> {
      this.renames.push([joinPath(from), joinPath(to)]);
      if (this.failRename) throw new Error("EXDEV cross-device");
      const b = this.bytes.get(joinPath(from));
      if (b === undefined) throw new Error(`ENOENT rename ${from}`);
      this.bytes.set(joinPath(to), b);
      this.bytes.delete(joinPath(from));
    }
    async remove(p: string): Promise<void> {
      this.bytes.delete(joinPath(p));
      this.files.delete(joinPath(p));
    }
  }
  const strays = (fs: BytesFs, dest: string): string[] =>
    [...fs.bytes.keys()].filter((k) => k !== joinPath(dest));

  it("stages to a temp then renames onto the destination — no partial + no temp left", async () => {
    const fs = new BytesFs();
    const store = new ProjectStoreAccess(DIR, fs);
    const dest = joinPath(DIR, "library/media_abc.mp4");
    await store.writeBytesAtomic(dest, new Uint8Array([1, 2, 3]));
    expect(await store.readBytes(dest)).toEqual(new Uint8Array([1, 2, 3])); // committed
    expect(fs.renames.length).toBe(1); // went via temp -> rename, never a direct write to dest
    expect(fs.renames[0][1]).toBe(joinPath(dest)); // renamed ONTO the content-addressed dest
    expect(fs.renames[0][0].endsWith(".mp4")).toBe(false); // temp is NOT a media file (rescan can't pick it up)
    expect(strays(fs, dest)).toEqual([]); // no temp lingers
  });

  it("falls back to a direct write when the fs cannot rename", async () => {
    const fs = new BytesFs();
    (fs as { rename?: (from: string, to: string) => Promise<void> }).rename = undefined; // no atomic rename (tests / web)
    const store = new ProjectStoreAccess(DIR, fs);
    const dest = joinPath(DIR, "library/media_x.mp4");
    await store.writeBytesAtomic(dest, new Uint8Array([9]));
    expect(await store.readBytes(dest)).toEqual(new Uint8Array([9]));
  });

  it("on a rename failure, falls back to a direct write and cleans the temp", async () => {
    const fs = new BytesFs();
    fs.failRename = true;
    const store = new ProjectStoreAccess(DIR, fs);
    const dest = joinPath(DIR, "library/media_y.mp4");
    await store.writeBytesAtomic(dest, new Uint8Array([5, 6]));
    expect(await store.readBytes(dest)).toEqual(new Uint8Array([5, 6])); // fallback committed
    expect(strays(fs, dest)).toEqual([]); // temp cleaned up
  });
});

describe("ProjectStoreAccess io", () => {
  it("artifactPath maps to internals/cache/", () => {
    const store = new ProjectStoreAccess(DIR, new MockFs());
    expect(store.artifactPath("ffmpeg/out.mp4")).toBe(
      joinPath(DIR, "internals/cache/ffmpeg/out.mp4"),
    );
  });

  it("read/write/exists pass through the fs", async () => {
    const store = new ProjectStoreAccess(DIR, new MockFs());
    const p = joinPath(DIR, "cache/x.txt");
    await store.writeText(p, "hi");
    expect(await store.exists(p)).toBe(true);
    expect(await store.readText(p)).toBe("hi");
  });
});

describe("the folder a write makes first is the file's own, however its path is written (art-daddy/backlog#435)", () => {
  // The folders are kept as they arrive: MockFs turns every `\` of a path into `/`.
  class FolderFs extends MockFs {
    made: string[] = [];
    async mkdir(...args: string[]): Promise<void> {
      this.made.push(args[0] ?? "");
    }
    async writeBytes(): Promise<void> {}
    async appendBytes(): Promise<void> {}
    async copyFile(): Promise<void> {}
  }
  const data = new Uint8Array([1]);
  const writers: Record<string, (s: ProjectStoreAccess, path: string) => Promise<unknown>> = {
    writeBytes: (s, path) => s.writeBytes(path, data),
    writeBytesAtomic: (s, path) => s.writeBytesAtomic(path, data),
    appendBytes: (s, path) => s.appendBytes(path, data),
    copyFile: (s, path) => s.copyFile("C:/src/a.mp4", path),
    writeProjectText: (s, path) => s.writeProjectText(path, "x"),
  };

  // `//x/y` is a share's root only under Windows' rules: Mac and Linux read it as `/x/y`, an ordinary folder.
  it.each<[string, string, string[], Machine?]>([
    ["Windows", "C:\\Users\\me\\Desktop\\bundle.zip", ["C:\\Users\\me\\Desktop"]],
    ["both slashes", "C:/Users\\me/out\\bundle.zip", ["C:/Users\\me/out"]],
    ["a network share", "\\\\nas\\media\\out\\bundle.zip", ["\\\\nas\\media\\out"]],
    ["Mac", "/Users/me/Desktop/bundle.zip", ["/Users/me/Desktop"]],
    ["Linux", "/home/me/bundle.zip", ["/home/me"]],
    ["a Linux name with a backslash in it", "/home/me/a\\b.zip", ["/home/me"]],
    ["a drive root", "C:\\bundle.zip", []],
    ["a drive root, forward slash", "E:/bundle.zip", []],
    ["a share's root", "\\\\nas\\media\\bundle.zip", []],
    ["a share's root, forward slashes", "//nas/media/bundle.zip", [], "windows"],
    [
      "a share's folder, forward slashes",
      "//nas/media/out/bundle.zip",
      ["//nas/media/out"],
      "windows",
    ],
    ["a Linux folder spelled with //", "//mnt/Out/bundle.zip", ["//mnt/Out"], "linux"],
    ["a Linux name with a backslash, under //", "//mnt/Out/a\\b.zip", ["//mnt/Out"], "linux"],
    ["a Mac folder spelled with //", "//Volumes/Out/bundle.zip", ["//Volumes/Out"], "macos"],
    ["the filesystem's root", "/bundle.zip", []],
    ["a bare name", "bundle.zip", []],
    ["a drive root, doubled slash", "D:\\\\bundle.zip", []],
    ["a doubled slash before the name", "D:\\Out\\\\bundle.zip", ["D:\\Out"]],
    ["an extended-length share's root", "\\\\?\\UNC\\nas\\media\\bundle.zip", []],
    [
      "an extended-length share's folder",
      "\\\\?\\UNC\\nas\\media\\out\\bundle.zip",
      ["\\\\?\\UNC\\nas\\media\\out"],
    ],
  ])("%s", async (_where, path, folders, machine) => {
    if (machine) onMachine(machine);
    for (const [name, write] of Object.entries(writers)) {
      const fs = new FolderFs();
      await write(new ProjectStoreAccess(DIR, fs), path);
      expect(fs.made, name).toEqual(folders);
    }
  });
});

describe("ProjectStoreAccess.lookAt: only the file system's own NotFound says nothing is there (art-daddy/backlog#824)", () => {
  class LookFs extends MockFs {
    refusal: unknown;
    constructor(refusal: unknown) {
      super();
      this.refusal = refusal;
    }
    async stat(): Promise<{ isDirectory: boolean; size: number; mtimeMs?: number }> {
      throw this.refusal;
    }
  }
  const look = (refusal: unknown) =>
    new ProjectStoreAccess(DIR, new LookFs(refusal)).lookAt(
      joinPath(DIR, "library/media_0123456789ab.mp4"),
    );
  // A folder can be named anything, and plugin-fs (2.8.0) puts the path in its message before the system's own words.
  const named = "C:\\Users\\x\\no such file or directory\\cannot find the file specified\\proj";
  const file = `${named}\\library\\media_0123456789ab.mp4`;

  it.each([
    [
      "a refused look",
      `failed to get metadata of path: ${file} with error: Access is denied. (os error 5)`,
    ],
    [
      "a path outside the app's scope",
      `forbidden path: ${file}, maybe it is not allowed on the scope for \`allow-stat\` permission in your capability file`,
    ],
    [
      "a refusal with a code",
      Object.assign(new Error(`EACCES: permission denied, stat '${file}'`), { code: "EACCES" }),
    ],
  ])(
    "%s in a folder whose name reads like NotFound is unknown, never missing",
    async (_what, refusal) => {
      expect(await look(refusal)).toMatchObject({ kind: "unknown" });
    },
  );

  it.each([
    [
      "Windows",
      `failed to get metadata of path: ${file} with error: The system cannot find the file specified. (os error 2)`,
    ],
    [
      "Windows, no folder",
      `failed to get metadata of path: ${file} with error: The system cannot find the path specified. (os error 3)`,
    ],
    [
      "macOS and Linux",
      "failed to get metadata of path: /Users/x/proj/library/media_0123456789ab.mp4 with error: No such file or directory (os error 2)",
    ],
    [
      "a code",
      Object.assign(new Error("ENOENT: no such file or directory, stat 'C:\\proj\\x.mp4'"), {
        code: "ENOENT",
      }),
    ],
  ])("the system's own NotFound (%s) is missing", async (_what, refusal) => {
    expect(await look(refusal)).toEqual({ kind: "missing" });
  });
});

describe("ProjectStoreAccess.writeTextAtomic", () => {
  class RenameFs extends MockFs {
    renames = 0;
    failRename = false;
    async remove(path: string): Promise<void> {
      this.files.delete(joinPath(path));
    }
    async rename(from: string, to: string): Promise<void> {
      this.renames++;
      if (this.failRename) throw new Error("rename unsupported");
      const v = this.files.get(joinPath(from));
      this.files.delete(joinPath(from));
      if (v !== undefined) this.files.set(joinPath(to), v);
    }
  }

  it("writes a temp file then renames it onto the target (no leftover temp)", async () => {
    const fs = new RenameFs();
    const store = new ProjectStoreAccess(DIR, fs);
    const p = joinPath(DIR, "internals/timeline.json");
    await store.writeTextAtomic(p, "hello");
    expect(await store.readText(p)).toBe("hello");
    expect(fs.renames).toBe(1);
    expect([...fs.files.keys()].filter((k) => k.includes(".tmp-"))).toHaveLength(0);
  });

  it("falls back to a direct write when the fs has no rename", async () => {
    const store = new ProjectStoreAccess(DIR, new MockFs());
    const p = joinPath(DIR, "a/b.json");
    await store.writeTextAtomic(p, "x");
    expect(await store.readText(p)).toBe("x");
  });

  it("falls back to a direct write when rename throws (extensionless path)", async () => {
    const fs = new RenameFs();
    fs.failRename = true;
    const store = new ProjectStoreAccess(DIR, fs);
    const p = joinPath(DIR, "history");
    await store.writeTextAtomic(p, "y");
    expect(await store.readText(p)).toBe("y");
    expect(fs.renames).toBe(1);
  });

  it("commits (renames) when the liveness guard stays true", async () => {
    const fs = new RenameFs();
    const store = new ProjectStoreAccess(DIR, fs);
    const p = joinPath(DIR, "internals/timeline.json");
    const committed = await store.writeTextAtomic(p, "NEW", () => true);
    expect(committed).toBe(true);
    expect(fs.renames).toBe(1);
    expect(await store.readText(p)).toBe("NEW");
  });

  it("abandons the commit (no rename) when the guard goes false between the temp write and the rename (finding #2)", async () => {
    const fs = new RenameFs();
    const store = new ProjectStoreAccess(DIR, fs);
    const p = joinPath(DIR, "internals/timeline.json");
    fs.set(p, "OLD");
    let live = true;
    const realWrite = fs.writeTextFile.bind(fs);
    fs.writeTextFile = async (path: string, contents: string) => {
      await realWrite(path, contents);
      live = false; // the project closes AFTER the temp file is written but BEFORE the rename
    };
    const committed = await store.writeTextAtomic(p, "NEW", () => live);
    expect(committed).toBe(false); // abandoned at the rename boundary
    expect(fs.renames).toBe(0); // never renamed the temp into place
    expect(await store.readText(p)).toBe("OLD"); // the original is untouched
    expect([...fs.files.keys()].filter((k) => k.includes(".tmp-"))).toHaveLength(0); // temp cleaned up
  });

  it("re-checks the guard in the rename-failure fallback (finding #3)", async () => {
    const fs = new RenameFs();
    fs.failRename = true;
    const store = new ProjectStoreAccess(DIR, fs);
    const p = joinPath(DIR, "internals/timeline.json");
    fs.set(p, "OLD");
    let live = true;
    const origRename = fs.rename.bind(fs);
    fs.rename = async (from: string, to: string) => {
      live = false; // the session closes DURING the (failing) rename attempt
      return origRename(from, to); // throws (failRename) -> falls back to a direct write
    };
    const committed = await store.writeTextAtomic(p, "NEW", () => live);
    expect(committed).toBe(false); // the fallback re-checked the guard and abandoned
    expect(await store.readText(p)).toBe("OLD"); // OLD not clobbered by the unguarded fallback
  });
});

describe("ProjectStoreAccess.resolveWritable (write containment)", () => {
  const store = new ProjectStoreAccess(DIR, new MockFs());
  it("rejects a `..` traversal ref", () => {
    expect(store.resolveWritable("../secret.json")).toBeNull();
    expect(store.resolveWritable("a/../../b")).toBeNull();
    expect(store.resolveWritable("./../../etc/passwd")).toBeNull();
    expect(store.resolveWritable("..\\..\\evil")).toBeNull(); // backslashes normalise to /
  });
  it("rejects an absolute path outside the project root", () => {
    expect(store.resolveWritable("C:/Windows/System32/evil.dll")).toBeNull();
    expect(store.resolveWritable("/etc/cron.d/evil")).toBeNull();
  });
  it("accepts a project-relative path (joined under the root)", () => {
    expect(store.resolveWritable("renderer/out.mp4")).toBe(joinPath(DIR, "renderer/out.mp4"));
  });
  it("accepts an in-project absolute path unchanged", () => {
    const inside = joinPath(DIR, "cache/x.bin");
    expect(store.resolveWritable(inside)).toBe(inside);
  });
  it("rejects empty / whitespace", () => {
    expect(store.resolveWritable("")).toBeNull();
    expect(store.resolveWritable("   ")).toBeNull();
  });
});

describe("deleted-project tombstones (RF4)", () => {
  const GHOST = "C:/Users/x/projects/ghost";
  afterEach(() => reviveProjectDir(GHOST));

  class RecFs extends MockFs {
    mkdirs: string[] = [];
    bytes = new Map<string, Uint8Array>();
    async mkdir(...args: string[]): Promise<void> {
      this.mkdirs.push(joinPath(args[0] ?? ""));
    }
    async writeBytes(path: string, data: Uint8Array): Promise<void> {
      this.bytes.set(joinPath(path), data);
    }
  }

  it("drops every write once the dir is dead, and resumes on revive", async () => {
    const fs = new RecFs();
    const store = new ProjectStoreAccess(GHOST, fs);

    markProjectDirDead(GHOST);
    expect(isProjectDirDead(GHOST)).toBe(true);

    await store.writeText(joinPath(GHOST, "internals/a.txt"), "x");
    await store.writeTextAtomic(joinPath(GHOST, "internals/b.json"), "{}");
    await store.writeProjectText(joinPath(GHOST, "internals/transcript.json"), "{}");
    await store.writeBytes(joinPath(GHOST, "internals/thumbnail.jpg"), new Uint8Array([1, 2, 3]));
    // Hands back the artifact path but must NOT recreate the dir tree (the vector
    // an ffmpeg/whisper job would otherwise use to resurrect the folder).
    const art = await store.prepareArtifact("proxies/x.mp4");
    expect(art).toBe(joinPath(GHOST, "internals/cache/proxies/x.mp4"));

    expect(fs.files.size).toBe(0); // no text / atomic / project write landed
    expect(fs.bytes.size).toBe(0); // no bytes landed
    expect(fs.mkdirs).toEqual([]); // no dir recreated

    reviveProjectDir(GHOST);
    expect(isProjectDirDead(GHOST)).toBe(false);
    await store.writeText(joinPath(GHOST, "internals/a.txt"), "y");
    expect(fs.files.size).toBe(1); // writes resume after revive
  });
});
