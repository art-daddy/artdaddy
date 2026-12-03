import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ClientToolContext } from "./context";
import {
  failPendingClip,
  finalizePendingClip,
  importMediaTool,
  MIME_EXT,
  newPendingMediaId,
  pendingMediaState,
  readMediaTool,
  registerLibraryClip,
  registerPendingClip,
  transcriptionLine,
} from "./import";
import { registerBackgroundTranscriber, type QueueStatus } from "./transcriptQueue";
import { joinPath, ProjectStoreAccess, type DirEntry, type FsLike } from "./store";
import { ClientToolRegistry } from "./registry";
import { endProjectSession } from "./coordinator";
import { MutationAbortedError, ProjectClosingError } from "../project/MutationGate";
import {
  acceptedMediaSummary,
  AUDIO_EXTS,
  IMAGE_EXTS,
  kindOf as kindOfName,
  SUBTITLE_EXTS,
  unsupportedTypeText,
  VIDEO_EXTS,
} from "../media/formats";
import { registerTestDocument, resetTestDocuments } from "../test/timelineKit";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

// `via` is derived at this boundary rather than passed by callers, so it is worth asserting the
// vocabulary it actually emits -- that is the field the funnel reads.
const tele = vi.hoisted(() => ({
  calls: [] as { ok: boolean; via: string }[],
  full: [] as { ok: boolean; projectId: string; reason: string; via: string }[],
  items: [] as { facts: Record<string, unknown>; projectId: string }[],
}));
vi.mock("../api/appEvents", async (orig) => ({
  ...(await orig<typeof import("../api/appEvents")>()),
  reportMediaImport: (ok: boolean, projectId = "", reason = "", via = "") => {
    tele.calls.push({ ok, via });
    tele.full.push({ ok, projectId, reason, via });
  },
}));
vi.mock("../api/editorEvents", async (orig) => ({
  ...(await orig<typeof import("../api/editorEvents")>()),
  recordImport: (facts: Record<string, unknown>, projectId = "") => {
    tele.items.push({ facts, projectId });
  },
}));

const DIR = "C:/data/projects/p1";

class MockFs implements FsLike {
  files = new Map<string, string>();
  bytes = new Map<string, Uint8Array>();
  async exists(p: string): Promise<boolean> {
    const n = joinPath(p);
    if (this.files.has(n) || this.bytes.has(n)) return true;
    const prefix = `${n.replace(/\/+$/, "")}/`; // a directory "exists" when it has children
    for (const k of [...this.files.keys(), ...this.bytes.keys()])
      if (k.startsWith(prefix)) return true;
    return false;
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
    const v = this.bytes.get(joinPath(p));
    if (v === undefined) throw new Error("ENOENT");
    return v;
  }
  async writeBytes(p: string, b: Uint8Array): Promise<void> {
    this.bytes.set(joinPath(p), b);
  }
  async readDir(p: string): Promise<DirEntry[]> {
    const base = joinPath(p).replace(/\/+$/, "");
    const seen = new Map<string, boolean>(); // name -> isDirectory
    for (const k of [...this.files.keys(), ...this.bytes.keys()]) {
      if (!k.startsWith(`${base}/`)) continue;
      const rest = k.slice(base.length + 1);
      const slash = rest.indexOf("/");
      if (slash === -1) seen.set(rest, false);
      else seen.set(rest.slice(0, slash), true);
    }
    return [...seen].map(([name, isDirectory]) => ({ name, isDirectory }));
  }
  async mkdir(): Promise<void> {}
  async remove(p: string): Promise<void> {
    const n = joinPath(p);
    this.files.delete(n);
    this.bytes.delete(n);
  }
}

function ctxWith(fs: MockFs = new MockFs()): ClientToolContext {
  return { store: new ProjectStoreAccess(DIR, fs), runner: { run: vi.fn() } } as Any;
}

afterEach(() => vi.unstubAllGlobals());
afterEach(async () => resetTestDocuments());
beforeEach(() => vi.clearAllMocks());
beforeEach(() => {
  tele.calls = [];
  tele.full = [];
  tele.items = [];
});

describe("how the media got in (media_import.via)", () => {
  it("says 'reference' for a file that was never copied in", async () => {
    const fs = new MockFs();
    const ABS = "D:/footage/hero.mp4";
    await fs.writeBytes(joinPath(ABS), new Uint8Array([5, 6, 7]));
    const store = new ProjectStoreAccess(DIR, fs);
    await registerLibraryClip(
      store,
      new Uint8Array([5, 6, 7]),
      "hero.mp4",
      "video",
      undefined,
      ABS,
    );
    // The one import whose bytes can vanish underneath the library later, so it outranks any
    // provenance the caller supplied.
    expect(tele.calls).toEqual([{ ok: true, via: "reference" }]);
  });

  it("carries the producer's own kind, so a recording is not just 'an import'", async () => {
    const fs = new MockFs();
    const store = new ProjectStoreAccess(DIR, fs);
    await registerLibraryClip(store, new Uint8Array([1, 2, 3]), "take.mp4", "video", {
      kind: "recording",
    });
    expect(tele.calls).toEqual([{ ok: true, via: "recording" }]);
  });

  it("says 'copy' for plain bytes with no provenance", async () => {
    const fs = new MockFs();
    const store = new ProjectStoreAccess(DIR, fs);
    await registerLibraryClip(store, new Uint8Array([9, 9, 9]), "clip.mp4", "video");
    expect(tele.calls).toEqual([{ ok: true, via: "copy" }]);
    // The project by its id (the folder's name here), and no reason: nothing went wrong.
    expect(tele.full).toEqual([{ ok: true, projectId: "p1", reason: "", via: "copy" }]);
  });

  it("still says how a REFUSED import was entering, and why, in a word", async () => {
    // A PNG header the dimension guard refuses: 6864x41754, the real full-page screenshot that
    // hung a render. Built here rather than borrowed, so this block owns its fixture.
    const huge = new Uint8Array(33);
    huge.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
    huge.set([0, 0, 0, 0x0d, 0x49, 0x48, 0x44, 0x52], 8);
    new DataView(huge.buffer).setUint32(16, 6864);
    new DataView(huge.buffer).setUint32(20, 41754);
    const fs = new MockFs();
    const store = new ProjectStoreAccess(DIR, fs);
    const err = await registerLibraryClip(store, huge, "shot.png", "image").catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    // The person still reads the refusal in full, file name and all...
    expect((err as Error).message).toContain("shot.png");
    expect(tele.calls).toEqual([{ ok: false, via: "copy" }]);
    // ...and what leaves the computer is the word for why. It used to be that message, which names the file.
    expect(tele.full[0].reason).toBe("image_too_large");
    expect(JSON.stringify([tele.full, tele.items])).not.toContain("shot.png");
  });
});

describe("what a refused or finished import says about itself (the editor stream)", () => {
  const png = (): Uint8Array => {
    const bytes = new Uint8Array(33);
    bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
    bytes.set([0, 0, 0, 0x0d, 0x49, 0x48, 0x44, 0x52], 8);
    new DataView(bytes.buffer).setUint32(16, 64);
    new DataView(bytes.buffer).setUint32(20, 64);
    return bytes;
  };

  it("a file that came in is reported with its kind, size and the door, and no name", async () => {
    const store = new ProjectStoreAccess(DIR, new MockFs());
    await registerLibraryClip(store, png(), "My Private Holiday.png", "image");
    expect(tele.items).toHaveLength(1);
    const { facts, projectId } = tele.items[0];
    expect(projectId).toBe("p1");
    expect(facts).toMatchObject({ ok: true, media: "image", via: "copy", bytes: 33 });
    expect(typeof facts.ms).toBe("number");
    expect(JSON.stringify(tele.items)).not.toMatch(/Private|Holiday/);
  });

  it("a recording that is missing its index is `no_index`, a screenshot past the render limit is `image_too_large`", async () => {
    const store = new ProjectStoreAccess(DIR, new MockFs());
    // An MP4 that begins with a `mdat` box and no `moov` anywhere: a recording that stopped before it was saved.
    const noIndex = new Uint8Array(4096);
    new DataView(noIndex.buffer).setUint32(0, 4096);
    noIndex.set([0x6d, 0x64, 0x61, 0x74], 4);
    const first = await registerLibraryClip(store, noIndex, "take.mp4", "video").catch((e) => e);
    expect(first).toBeInstanceOf(Error);
    const huge = png();
    new DataView(huge.buffer).setUint32(16, 6864);
    new DataView(huge.buffer).setUint32(20, 41754);
    await registerLibraryClip(store, huge, "shot.png", "image").catch(() => undefined);
    expect(tele.items.map((i) => [i.facts.ok, i.facts.reason])).toEqual([
      [false, "no_index"],
      [false, "image_too_large"],
    ]);
  });

  it.each([
    ["Access is denied. (os error 5)", "permission"],
    ["There is not enough space on the disk. (os error 112)", "disk_full"],
    ["No space left on device (os error 28)", "disk_full"],
    ["The system cannot find the file specified. (os error 2)", "file_missing"],
    [
      "The process cannot access the file because it is being used by another process. (os error 32)",
      "file_in_use",
    ],
    ["something nobody has seen before, with the file name hero.mp4 in it", "other"],
  ])(
    "the operating system's own words (%s) become the word %s and nothing of them is kept",
    async (message, word) => {
      class Failing extends MockFs {
        async writeBytes(): Promise<void> {
          throw new Error(message);
        }
      }
      const store = new ProjectStoreAccess(DIR, new Failing());
      await registerLibraryClip(store, new Uint8Array([1, 2, 3, 4]), "hero.mp4", "video").catch(
        () => undefined,
      );
      expect(tele.items.at(-1)?.facts).toMatchObject({ ok: false, reason: word });
      expect(JSON.stringify(tele.items)).not.toContain("hero");
    },
  );

  it("the door is one word of the list: a provenance a model supplied is `other`, a recording is a recording", async () => {
    const store = new ProjectStoreAccess(DIR, new MockFs());
    await registerLibraryClip(store, new Uint8Array([1, 1, 1]), "a.mp4", "video", {
      kind: "youtube",
    });
    await registerLibraryClip(store, new Uint8Array([2, 2, 2]), "b.mp4", "video", {
      kind: "recording",
    });
    await registerLibraryClip(store, new Uint8Array([3, 3, 3]), "c.mp4", "video", {
      kind: "C:/Users/me/holiday",
    });
    await registerLibraryClip(
      store,
      new Uint8Array([4, 4, 4]),
      "d.mp4",
      "video",
      undefined,
      "D:/footage/d.mp4",
    );
    expect(tele.items.map((i) => i.facts.via)).toEqual([
      "other",
      "recording",
      "other",
      "reference",
    ]);
  });

  it("a project that closes under an import is not a failed import", async () => {
    const store = new ProjectStoreAccess(DIR, new MockFs());
    endProjectSession(DIR);
    await registerLibraryClip(store, new Uint8Array([1, 2, 3, 4]), "clip.mp4", "video").catch(
      () => undefined,
    );
    expect(tele.items).toEqual([]);
  });
});

describe("registerLibraryClip (by reference)", () => {
  it("references an external file in place (no copy) + tags it external", async () => {
    const fs = new MockFs();
    const ABS = "D:/footage/hero.mp4";
    await fs.writeBytes(joinPath(ABS), new Uint8Array([5, 6, 7]));
    const store = new ProjectStoreAccess(DIR, fs);
    const entry = await registerLibraryClip(
      store,
      new Uint8Array([5, 6, 7]),
      "hero.mp4",
      "video",
      undefined,
      ABS,
    );
    expect(entry.path).toBe(ABS);
    // nothing was copied into the project library
    expect(await fs.exists(joinPath(DIR, `library/${entry.id}.mp4`))).toBe(false);
    const cat = JSON.parse(await fs.readTextFile(joinPath(DIR, "internals/library.json")));
    const row = cat.clips.find((c: Any) => c.id === entry.id);
    expect(row.external).toBe(true);
    expect(row.path).toBe(ABS);
    expect(row.added_by).toBe("import_reference");
    // the id resolves back to the external file
    expect(await store.resolveRef(entry.id)).toBe(joinPath(ABS));
  });
});

describe("registerLibraryClip (close / session fence — reviewer blocker 1)", () => {
  it("ABANDONS the catalog publish + CLEANS its staged bytes when the session is STALE (post-close belt)", async () => {
    // The reviewer's EXACT repro: a zombie import job whose store was captured BEFORE close (sessionLive
    // now false) landed its catalog write and the clip count went 0->1. With the sessionLive guard on
    // the catalog write, the publish is now abandoned — nothing is written and the staged bytes are
    // cleaned, so the count stays 0.
    const fs = new MockFs();
    const store = new ProjectStoreAccess(DIR, fs);
    endProjectSession(DIR); // the project was CLOSED after this store was captured -> sessionLive() is false
    await expect(
      registerLibraryClip(store, new Uint8Array([1, 2, 3, 4]), "clip.mp4", "video"),
    ).rejects.toBeInstanceOf(ProjectClosingError);
    expect(fs.files.has(joinPath(DIR, "internals/library.json"))).toBe(false); // NOTHING published (count stays 0)
    expect(await fs.readDir(joinPath(DIR, "library")).catch(() => [])).toEqual([]); // staged bytes cleaned, not orphaned
    // A project closing mid-import is not the import being refused: counted, it would read as a wall.
    expect(tele.calls).toEqual([]);
  });

  it.each([
    ["kept aside", "internals/library.json.corrupt-1700000000000"],
    ["damaged in place", "internals/library.json"],
  ])(
    "KEEPS the staged bytes of an abandoned publish while the catalog is damaged (%s): it cannot say they are unnamed (art-daddy/backlog#26)",
    async (_how, damaged) => {
      const fs = new MockFs();
      fs.files.set(joinPath(DIR, damaged), '{"version":1,"clips":[{"id":"media_');
      const store = new ProjectStoreAccess(DIR, fs);
      endProjectSession(DIR);
      await expect(
        registerLibraryClip(store, new Uint8Array([1, 2, 3, 4]), "clip.mp4", "video"),
      ).rejects.toBeInstanceOf(ProjectClosingError);
      expect((await fs.readDir(joinPath(DIR, "library"))).map((e) => e.name)).toEqual([
        expect.stringMatching(/^media_[0-9a-f]{12}\.mp4$/),
      ]);
    },
  );

  it("REJECTS a catalog publish whose Stop signal aborted (open document) + cleans its staged bytes", async () => {
    // Full fence: an agent import Stopped mid-flight must not publish. With an OPEN document the gate's
    // signal fence rejects it before the write, and the staged bytes are cleaned.
    const fs = new MockFs();
    registerTestDocument(DIR); // an OPEN document -> its gate enforces the signal fence
    const store = new ProjectStoreAccess(DIR, fs);
    const ac = new AbortController();
    ac.abort();
    await expect(
      registerLibraryClip(
        store,
        new Uint8Array([7, 7, 7, 7]),
        "clip.mp4",
        "video",
        undefined,
        undefined,
        { signal: ac.signal },
      ),
    ).rejects.toBeInstanceOf(MutationAbortedError);
    expect(fs.files.has(joinPath(DIR, "internals/library.json"))).toBe(false); // nothing published
    expect(await fs.readDir(joinPath(DIR, "library")).catch(() => [])).toEqual([]); // staged bytes cleaned
    expect(tele.calls).toEqual([]); // a Stop is the user's choice, not a refusal
  });
});

describe("registerLibraryClip (renderable-media fence)", () => {
  // A PNG header is enough to state the size; the importer must not need the pixels.
  const png = (w: number, h: number): Uint8Array =>
    new Uint8Array([
      0x89,
      0x50,
      0x4e,
      0x47,
      0x0d,
      0x0a,
      0x1a,
      0x0a,
      0,
      0,
      0,
      13,
      0x49,
      0x48,
      0x44,
      0x52,
      ...[24, 16, 8, 0].map((s) => (w >>> s) & 255),
      ...[24, 16, 8, 0].map((s) => (h >>> s) & 255),
    ]);
  const OVERSIZE = png(6864, 41754); // the real full-page screenshot that hung a render

  it("leaves NOTHING behind when the image is one ffmpeg cannot decode", async () => {
    // The outcome that matters is not the throw: it is that no library file and no catalog row
    // exist afterwards, so the asset can never be placed on a timeline and hang a render.
    const fs = new MockFs();
    registerTestDocument(DIR);
    const store = new ProjectStoreAccess(DIR, fs);
    await expect(registerLibraryClip(store, OVERSIZE, "shot.png", "image")).rejects.toThrow(
      /6864x41754/,
    );
    expect(fs.files.has(joinPath(DIR, "internals/library.json"))).toBe(false);
    expect(await fs.readDir(joinPath(DIR, "library")).catch(() => [])).toEqual([]);
  });

  it("still admits a large-but-decodable image (the fence must not block real work)", async () => {
    const fs = new MockFs();
    registerTestDocument(DIR);
    const store = new ProjectStoreAccess(DIR, fs);
    const entry = await registerLibraryClip(store, png(8000, 8000), "poster.png", "image");
    const cat = JSON.parse(await fs.readTextFile(joinPath(DIR, "internals/library.json")));
    expect(cat.clips.map((c: Any) => c.id)).toEqual([entry.id]);
  });

  it("fences a LINKED file too — nothing is copied, so nothing was staged to clean", async () => {
    // Referenced-in-place media skips the byte staging entirely; the fence has to sit before it.
    const fs = new MockFs();
    registerTestDocument(DIR);
    const ABS = "D:/shots/page.png";
    await fs.writeBytes(joinPath(ABS), OVERSIZE);
    const store = new ProjectStoreAccess(DIR, fs);
    await expect(
      registerLibraryClip(store, OVERSIZE, "page.png", "image", undefined, ABS),
    ).rejects.toThrow(/renderer/i);
    expect(fs.files.has(joinPath(DIR, "internals/library.json"))).toBe(false);
  });

  it("surfaces as a readable tool error through import_media, not a thrown turn", async () => {
    // A sibling producer, at the boundary the MODEL sees: it has to learn WHY so it can pick a
    // different asset, and a throw here would kill the turn instead.
    const fs = new MockFs();
    registerTestDocument(DIR);
    const ctx = { store: new ProjectStoreAccess(DIR, fs), runner: { run: vi.fn() } } as Any;
    const registry = new ClientToolRegistry().register("import_media", (a) =>
      importMediaTool(a, ctx),
    );
    const r = (await registry.run("import_media", {
      source: { bytes: btoa(String.fromCharCode(...OVERSIZE)), mimeType: "image/png" },
    })) as Any;
    expect(r.ok).toBe(false);
    expect(String(r.error)).toMatch(/6864x41754/);
    expect(r.media_ref).toBeUndefined();
  });

  // What a recorder leaves when it is killed mid-write (measured: ffprobe says "moov atom not
  // found"): no preview, inspect, transcript or export can ever open it.
  const UNFINISHED = new Uint8Array([
    ...[0, 0, 0, 16, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0, 0, 2, 0], // ftyp isom
    ...[0, 0, 0, 8, 0x66, 0x72, 0x65, 0x65], // free
    ...[0, 0, 0, 0, 0x6d, 0x64, 0x61, 0x74], // mdat, size 0: runs to the end of the file
    ...new Array(64).fill(7),
  ]);

  it("refuses an MP4 with no index and leaves NOTHING behind", async () => {
    const fs = new MockFs();
    registerTestDocument(DIR);
    const store = new ProjectStoreAccess(DIR, fs);
    await expect(registerLibraryClip(store, UNFINISHED, "take.mp4", "video")).rejects.toThrow(
      /'take\.mp4' can't be used as media: .*no index/i,
    );
    expect(fs.files.has(joinPath(DIR, "internals/library.json"))).toBe(false);
    expect(await fs.readDir(joinPath(DIR, "library")).catch(() => [])).toEqual([]);
  });

  it("refuses a LINKED unfinished recording too", async () => {
    const fs = new MockFs();
    registerTestDocument(DIR);
    const ABS = "D:/obs/2026-10-03 21-14-07.mp4";
    await fs.writeBytes(joinPath(ABS), UNFINISHED);
    const store = new ProjectStoreAccess(DIR, fs);
    await expect(
      registerLibraryClip(store, UNFINISHED, "2026-10-03 21-14-07.mp4", "video", undefined, ABS),
    ).rejects.toThrow(/no index/i);
    expect(fs.files.has(joinPath(DIR, "internals/library.json"))).toBe(false);
  });

  it("tells the model why through import_media", async () => {
    const fs = new MockFs();
    registerTestDocument(DIR);
    const ctx = { store: new ProjectStoreAccess(DIR, fs), runner: { run: vi.fn() } } as Any;
    const registry = new ClientToolRegistry().register("import_media", (a) =>
      importMediaTool(a, ctx),
    );
    const r = (await registry.run("import_media", {
      source: { bytes: btoa(String.fromCharCode(...UNFINISHED)), mimeType: "video/mp4" },
      name: "take.mp4",
    })) as Any;
    expect(r.ok).toBe(false);
    expect(String(r.error)).toMatch(/'take\.mp4' can't be used as media: .*no index/i);
    expect(r.media_ref).toBeUndefined();
  });

  it("still admits an MP4 whose index comes first", async () => {
    const fs = new MockFs();
    registerTestDocument(DIR);
    const store = new ProjectStoreAccess(DIR, fs);
    const ok = new Uint8Array(UNFINISHED);
    ok.set([0, 0, 0, 8, 0x6d, 0x6f, 0x6f, 0x76], 16); // the "free" box is the index instead
    const entry = await registerLibraryClip(store, ok, "take.mp4", "video");
    expect(entry.id).toMatch(/^media_/);
  });
});

describe("import_media", () => {
  it("requires url, bytes, or path", async () => {
    expect(((await importMediaTool({}, ctxWith())) as Any).ok).toBe(false);
    expect(((await importMediaTool({ source: {} }, ctxWith())) as Any).ok).toBe(false);
  });

  // What an agent that asked for something the app cannot import is told (24 of 98 MCP calls in four weeks: a colour LUT,
  // an SVG, a markdown file, names with no extension, two links). It must say WHY and what IS accepted, and what it
  // says must be true.
  describe("when it cannot import what it was given", () => {
    const fileAt = (name: string, fs = new MockFs()) => {
      const abs = `D:/stuff/${name}`;
      fs.bytes.set(joinPath(abs), new Uint8Array([1, 2, 3]));
      return { fs, abs };
    };

    it.each([
      ["grade.cube", /\.cube file.*colour lookup table/],
      ["logo.svg", /\.svg file.*convert it to PNG/],
      ["README.md", /\.md file.*text document/],
    ])("refuses a linked %s and says why", async (name, why) => {
      const { fs, abs } = fileAt(name);
      const r = (await importMediaTool({ source: { path: abs } }, ctxWith(fs))) as Any;
      expect(r.ok).toBe(false);
      expect(r.error).toMatch(why);
      expect(r.error).toContain(acceptedMediaSummary());
      expect(r.error).not.toContain("couldn't infer");
    });

    it("says a name with no extension has none, for a linked file and for inline bytes alike", async () => {
      const { fs, abs } = fileAt("footage");
      const linked = (await importMediaTool({ source: { path: abs } }, ctxWith(fs))) as Any;
      expect(linked.error).toContain("has no file extension");
      const inline = (await importMediaTool(
        { source: { bytes: btoa("x") }, name: "footage" },
        ctxWith(),
      )) as Any;
      expect(inline.error).toContain("has no file extension");
    });

    it("takes a name the caller gave for inline bytes, and refuses it by its own extension", async () => {
      const r = (await importMediaTool(
        { source: { bytes: btoa("# notes") }, name: "notes.md" },
        ctxWith(),
      )) as Any;
      expect(r.ok).toBe(false);
      expect(r.error).toMatch(/notes\.md.*\.md file/);
    });

    it("names what a folder with nothing importable was looked at for, and that subfolders are not", async () => {
      const fs = new MockFs();
      fs.bytes.set(joinPath("D:/luts/look.cube"), new Uint8Array([1]));
      fs.bytes.set(joinPath("D:/luts/sub/clip.mp4"), new Uint8Array([1]));
      const r = (await importMediaTool({ source: { path: "D:/luts" } }, ctxWith(fs))) as Any;
      expect(r.ok).toBe(false);
      expect(r.error).toContain("not its subfolders");
      expect(r.error).toContain(acceptedMediaSummary());
    });

    // art-daddy/backlog#269: an agent asked to bring in a camera's .braw originals must be able to tell the person what
    // the person would be told: not supported yet, and the video ArtDaddy takes instead.
    it.each([
      [
        "a camera's raw file",
        "A001_C002.braw",
        "Blackmagic RAW (.braw) files are not supported yet.",
      ],
      ["a file of any other type", "tape.mts", ".mts files are not supported yet."],
    ])(
      "refuses %s with the words the person is given, and adds nothing",
      async (_, name, notYet) => {
        const { fs, abs } = fileAt(name);
        const r = (await importMediaTool({ source: { path: abs } }, ctxWith(fs))) as Any;
        expect(r.ok).toBe(false);
        expect(r.error).toContain(unsupportedTypeText(name));
        expect(r.error).toContain(`${notYet} Use MP4 or another type ArtDaddy takes: video as MP4`);
        expect(r.error).toContain(acceptedMediaSummary());
        expect(tele.items).toEqual([]); // refused before any import began
        expect([...fs.files.keys()].some((k) => k.endsWith("library.json"))).toBe(false);
      },
    );

    it("says the same for a raw file sent as bytes under its own name", async () => {
      const r = (await importMediaTool(
        { source: { bytes: btoa("raw") }, name: "A001_C002_0101AB.R3D" },
        ctxWith(),
      )) as Any;
      expect(r.ok).toBe(false);
      expect(r.error).toContain(unsupportedTypeText("A001_C002_0101AB.R3D"));
    });

    it("says why a folder of a camera's raw files brought nothing in", async () => {
      const fs = new MockFs();
      fs.bytes.set(joinPath("D:/card/A001_C001.braw"), new Uint8Array([1]));
      fs.bytes.set(joinPath("D:/card/A001_C002.braw"), new Uint8Array([2]));
      const r = (await importMediaTool({ source: { path: "D:/card" } }, ctxWith(fs))) as Any;
      expect(r.ok).toBe(false);
      expect(r.error).toContain(unsupportedTypeText(["A001_C001.braw", "A001_C002.braw"]));
      expect(r.error).toContain("Use MP4 or another type ArtDaddy takes");
    });

    it("imports the media of a folder and says which files it left, and why", async () => {
      const fs = new MockFs();
      fs.bytes.set(joinPath("D:/card/A001_C001.braw"), new Uint8Array([1]));
      fs.bytes.set(joinPath("D:/card/sound.wav"), new Uint8Array([2]));
      const r = (await importMediaTool({ source: { path: "D:/card" } }, ctxWith(fs))) as Any;
      expect(r.ok).toBe(true);
      expect(r.imported.map((i: Any) => i.filename)).toEqual(["sound.wav"]);
      expect(r.note).toContain("Not imported from this folder: A001_C001.braw.");
      expect(r.note).toContain(unsupportedTypeText("A001_C001.braw"));
    });

    it("still links a file of a type it takes, and a folder holding only those says nothing of skipping", async () => {
      const { fs, abs } = fileAt("wide.mov");
      const r = (await importMediaTool({ source: { path: abs } }, ctxWith(fs))) as Any;
      expect(r).toMatchObject({ ok: true, filename: "wide.mov", kind: "video", external: true });
      expect(String(r.note ?? "")).not.toContain("not supported");
      const folder = (await importMediaTool({ source: { path: "D:/stuff" } }, ctxWith(fs))) as Any;
      expect(folder.ok).toBe(true);
      expect(folder.note).toBeUndefined();
    });

    it("never refuses, as an unsupported type, a name whose extension the app accepts", async () => {
      // The rule that survives a rewrite, over the same lists the message is built from: what the message says is
      // accepted must not be what the importer refuses.
      for (const ext of [...VIDEO_EXTS, ...IMAGE_EXTS, ...AUDIO_EXTS, ...SUBTITLE_EXTS]) {
        const r = (await importMediaTool(
          { source: { bytes: btoa("x") }, name: `a.${ext}` },
          ctxWith(),
        )) as Any;
        expect(String(r.error ?? ""), ext).not.toContain("ArtDaddy imports");
      }
    });

    it("tells a link that did not answer to use download_video or download it, not 'Failed to fetch'", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => {
          throw new TypeError("Failed to fetch");
        }),
      );
      const r = (await importMediaTool(
        { source: { url: "https://example.com/clip.mp4" } },
        ctxWith(),
      )) as Any;
      expect(r.ok).toBe(false);
      expect(r.error).toContain("Failed to fetch");
      expect(r.error).toContain("download_video");
      expect(r.error).toContain("source.path");
    });

    it("keeps the plain HTTP status for a server that did answer", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => new Response("no", { status: 403 })),
      );
      const r = (await importMediaTool(
        { source: { url: "https://example.com/clip.mp4" } },
        ctxWith(),
      )) as Any;
      expect(r.error).toBe("download failed: HTTP 403");
    });
  });

  it("coerces multiple sources to the most concrete (url > bytes) + notes it", async () => {
    const bytes = new Uint8Array([9, 9, 9]);
    // A real Response, not a hand-made stub: the download path reads headers and streams the
    // body to enforce the size cap, and an invented shape would hide that.
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(bytes)),
    );
    // url + bytes: url wins over bytes; the drop is reported in `note`.
    const r = (await importMediaTool(
      { source: { url: "https://ex.com/a.mp4", bytes: btoa("inline") } },
      ctxWith(),
    )) as Any;
    expect(r.ok).toBe(true);
    expect(r.filename).toBe("a.mp4");
    expect(String(r.note)).toContain("used url");
    expect(String(r.note)).toContain("ignored bytes");
  });

  it("imports base64 bytes with a content-hash id and registers it", async () => {
    const fs = new MockFs();
    const ctx = ctxWith(fs);
    const r = (await importMediaTool(
      { source: { bytes: btoa("hello-mp4"), mimeType: "video/mp4" }, name: "clip.mp4" },
      ctx,
    )) as Any;
    expect(r.ok).toBe(true);
    expect(r.media_ref).toMatch(/^media_[0-9a-f]{12}$/);
    expect(r.path).toBeUndefined(); // the model gets a ref, never a path
    expect(r.kind).toBe("video");
    expect(r.existed).toBe(false);
    const cat = JSON.parse(await fs.readTextFile(joinPath(DIR, "internals/library.json")));
    const row = cat.clips.find((c: Any) => c.id === r.media_ref);
    expect(row?.path).toBe(`library/${r.media_ref}.mp4`); // the CATALOG still records where it lives
    expect(await fs.exists(joinPath(DIR, row.path))).toBe(true);
    // the returned id resolves back to the on-disk file
    expect(await ctx.store.resolveRef(r.media_ref)).toBe(joinPath(DIR, row.path));
  });

  it("dedups byte-identical imports to one id + one catalog entry", async () => {
    const fs = new MockFs();
    const ctx = ctxWith(fs);
    const source = { bytes: btoa("same-bytes"), mimeType: "image/png" };
    const a = (await importMediaTool({ source }, ctx)) as Any;
    const b = (await importMediaTool({ source }, ctx)) as Any;
    expect(a.media_ref).toBe(b.media_ref);
    expect(a.existed).toBe(false);
    expect(b.existed).toBe(true);
    const cat = JSON.parse(await fs.readTextFile(joinPath(DIR, "internals/library.json")));
    expect(cat.clips.filter((c: Any) => c.id === a.media_ref)).toHaveLength(1);
  });

  it("links a local FILE in place via source.path (external media_ref, nothing copied)", async () => {
    const fs = new MockFs();
    const ABS = "D:/footage/hero.mp4";
    await fs.writeBytes(joinPath(ABS), new Uint8Array([5, 6, 7]));
    const ctx = ctxWith(fs);
    const r = (await importMediaTool({ source: { path: ABS } }, ctx)) as Any;
    expect(r.ok).toBe(true);
    expect(r.external).toBe(true);
    expect(r.media_ref).toMatch(/^media_[0-9a-f]{12}$/);
    expect(r.path).toBeUndefined(); // linked in place, but the model still only gets a ref
    expect(r.kind).toBe("video");
    // nothing was copied into the project library
    expect(await fs.exists(joinPath(DIR, `library/${r.media_ref}.mp4`))).toBe(false);
    // the id resolves back to the external file
    expect(await ctx.store.resolveRef(r.media_ref)).toBe(joinPath(ABS));
  });

  it("path wins over url/bytes and notes the drop", async () => {
    const fs = new MockFs();
    const ABS = "D:/footage/hero.mp4";
    await fs.writeBytes(joinPath(ABS), new Uint8Array([5, 6, 7]));
    const r = (await importMediaTool(
      { source: { path: ABS, url: "https://ex.com/a.mp4" } },
      ctxWith(fs),
    )) as Any;
    expect(r.ok).toBe(true);
    expect(r.external).toBe(true);
    expect(String(r.note)).toContain("used path");
    expect(String(r.note)).toContain("ignored url");
  });

  it("links every media file in a DIRECTORY via source.path (batch), skipping non-media", async () => {
    const fs = new MockFs();
    const DIRPATH = "D:/footage/broll";
    await fs.writeBytes(joinPath(`${DIRPATH}/a.mp4`), new Uint8Array([1, 1]));
    await fs.writeBytes(joinPath(`${DIRPATH}/b.png`), new Uint8Array([2, 2]));
    await fs.writeBytes(joinPath(`${DIRPATH}/notes.txt`), new Uint8Array([3, 3])); // non-media: skipped
    const ctx = ctxWith(fs);
    const r = (await importMediaTool({ source: { path: DIRPATH } }, ctx)) as Any;
    expect(r.ok).toBe(true);
    expect(r.external).toBe(true);
    expect(r.count).toBe(2);
    expect((r.imported as Any[]).map((e) => e.kind).sort()).toEqual(["image", "video"]);
    for (const e of r.imported as Any[])
      expect(String(e.media_ref)).toMatch(/^media_[0-9a-f]{12}$/);
    // every linked clip is external (no copy into the project)
    const cat = JSON.parse(await fs.readTextFile(joinPath(DIR, "internals/library.json")));
    expect(cat.clips.length).toBe(2);
    expect(cat.clips.every((c: Any) => c.external === true)).toBe(true);
  });

  it("downloads a url via fetch", async () => {
    const bytes = new Uint8Array([9, 9, 9]);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(bytes)),
    );
    const r = (await importMediaTool(
      { source: { url: "https://ex.com/a.mp4" } },
      ctxWith(),
    )) as Any;
    expect(r.ok).toBe(true);
    expect(r.filename).toBe("a.mp4");
    expect(r.kind).toBe("video");
  });

  it("rejects media whose type can't be inferred", async () => {
    expect(((await importMediaTool({ source: { bytes: btoa("x") } }, ctxWith())) as Any).ok).toBe(
      false,
    );
  });

  // The calls agents made in the field (17 Oct to 2 Dec): a link to a photo or a song, with a name that describes it
  // and carries no extension. The name is a label; what the file is comes from the link and the server's answer.
  // 8 of the 32 link imports were refused this way, and the agent then sent each one again with ".jpg" added.
  describe("a link imported under a name with no extension (art-daddy/backlog#238)", () => {
    /** The start of a real JPEG: SOI, then a baseline frame header carrying the picture's size. */
    const jpeg = new Uint8Array([
      0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x02, 0x58, 0x04, 0xb0, 0x03, 0x01, 0x22, 0x00,
      0x02, 0x11, 0x01, 0x03, 0x11, 0x01, 0xff, 0xd9,
    ]);
    const answer = (body: BodyInit, type?: string) =>
      vi.stubGlobal(
        "fetch",
        vi.fn(
          async () => new Response(body, type ? { headers: { "content-type": type } } : undefined),
        ),
      );
    const libraryRows = async (fs: MockFs): Promise<Any[]> =>
      fs.files.has(joinPath(DIR, "internals/library.json"))
        ? JSON.parse(await fs.readTextFile(joinPath(DIR, "internals/library.json"))).clips
        : [];
    /** A server that answers with a sign-in page, and says whether anyone read it. */
    const answerPage = (): { read: () => boolean } => {
      let pulled = false;
      vi.stubGlobal(
        "fetch",
        vi.fn(
          async () =>
            new Response(
              new ReadableStream(
                {
                  pull(c) {
                    pulled = true;
                    c.enqueue(new TextEncoder().encode("<html>sign in</html>"));
                    c.close();
                  },
                },
                { highWaterMark: 0 },
              ),
              { headers: { "content-type": "text/html; charset=utf-8" } },
            ),
        ),
      );
      return { read: () => pulled };
    };

    it("files a photo by the link's own extension and the type the server sent", async () => {
      answer(jpeg, "image/jpeg");
      const fs = new MockFs();
      const r = (await importMediaTool(
        {
          source: { url: "https://images.example.org/archive/photos/harbour_dawn_0042.jpg" },
          name: "Harbour at dawn, archive photo",
        },
        ctxWith(fs),
      )) as Any;
      expect(r.ok, r.error).toBe(true);
      expect(r.kind).toBe("image");
      expect(r.filename).toBe("Harbour at dawn, archive photo.jpg");
      const row = (await libraryRows(fs)).find((c) => c.id === r.media_ref);
      expect(row?.path).toBe(`library/${r.media_ref}.jpg`);
      expect(fs.bytes.get(joinPath(DIR, row.path))).toEqual(jpeg);
    });

    it("files a link with no extension at all by the type the server sent", async () => {
      answer(jpeg, "image/jpeg; charset=binary");
      const r = (await importMediaTool(
        {
          source: { url: "https://collections.example.org/api/objects/1001/images/main" },
          name: "Bronze lamp, front view",
        },
        ctxWith(),
      )) as Any;
      expect(r.ok, r.error).toBe(true);
      expect(r.kind).toBe("image");
      expect(r.filename).toBe("Bronze lamp, front view.jpg");
    });

    it("files a song whose name looks like it has an extension but has none we take", async () => {
      // "(CC BY 4.0)" ends the name; a server that does not say what it sent leaves the link's own .mp3.
      answer(new Uint8Array([0x49, 0x44, 0x33, 4, 0, 0]), "application/octet-stream");
      const r = (await importMediaTool(
        {
          source: { url: "https://music.example.com/free/morning-run.mp3" },
          name: "Morning Run, A. Composer (CC BY 4.0)",
        },
        ctxWith(),
      )) as Any;
      expect(r.ok, r.error).toBe(true);
      expect(r.kind).toBe("audio");
      expect(r.filename).toBe("Morning Run, A. Composer (CC BY 4.0).mp3");
    });

    it("refuses a link that sent a web page, says so, and writes nothing", async () => {
      // The other direction: a link that LOOKS like a song but answered with a page is not filed as a song.
      const page = answerPage();
      const fs = new MockFs();
      const r = (await importMediaTool(
        { source: { url: "https://music.example.com/get/sunrise.mp3" }, name: "Sunrise" },
        ctxWith(fs),
      )) as Any;
      expect(r.ok).toBe(false);
      expect(r.error).toContain("text/html");
      expect(r.error).not.toContain("Sunrise' can't be imported");
      expect(page.read()).toBe(false);
      expect(await libraryRows(fs)).toEqual([]);
      expect([...fs.bytes.keys()]).toEqual([]);
    });

    // Review of art-daddy/artdaddy#113, round 2: the caller's mimeType named the page a song, so it was
    // downloaded and filed as sound. A declared type that is not media decides, whatever is claimed.
    it("refuses a web page whatever the caller's mimeType, the name or a kind claims, before reading it", async () => {
      for (const claim of [
        { source: { url: "https://example.test/track", mimeType: "audio/mp3" }, name: "Track" },
        {
          source: { url: "https://example.test/track", mimeType: "audio/mpeg" },
          name: "Track.mp3",
        },
        { source: { url: "https://example.test/track.mp3" }, kind: "audio" },
      ]) {
        const page = answerPage();
        const fs = new MockFs();
        const r = (await importMediaTool(claim, ctxWith(fs))) as Any;
        const said = JSON.stringify(claim);
        expect(r.ok, said).toBe(false);
        expect(r.error, said).toContain("text/html");
        expect(page.read(), said).toBe(false);
        expect(await libraryRows(fs), said).toEqual([]);
        expect([...fs.bytes.keys()], said).toEqual([]);
      }
    });

    it("still imports real media whose server sends a generic type, or none", async () => {
      for (const type of [undefined, "application/octet-stream", "binary/octet-stream"]) {
        answer(new Uint8Array([0x49, 0x44, 0x33, 4, 0, 0]), type);
        const r = (await importMediaTool(
          { source: { url: "https://example.test/track", mimeType: "audio/mpeg" }, name: "Track" },
          ctxWith(),
        )) as Any;
        expect([r.ok, r.filename, r.kind], String(type)).toEqual([true, "Track.mp3", "audio"]);
      }
    });

    it("takes a subtitle file its server calls plain text, and refuses plain text as a song", async () => {
      const srt = new TextEncoder().encode("1\n00:00:00,000 --> 00:00:01,000\nHello\n");
      answer(srt, "text/plain; charset=utf-8");
      const sub = (await importMediaTool(
        { source: { url: "https://example.test/subs/talk.srt" } },
        ctxWith(),
      )) as Any;
      expect([sub.ok, sub.kind]).toEqual([true, "subtitle"]);
      answer(srt, "text/plain; charset=utf-8");
      const song = (await importMediaTool(
        { source: { url: "https://example.test/music/song.mp3" } },
        ctxWith(),
      )) as Any;
      expect(song.ok).toBe(false);
      expect(song.error).toContain("text/plain");
    });

    it("a name with an extension we take still decides, and so does the caller's mimeType", async () => {
      answer(jpeg, "image/png");
      const named = (await importMediaTool(
        { source: { url: "https://ex.com/a" }, name: "cover.jpg" },
        ctxWith(),
      )) as Any;
      expect([named.ok, named.filename, named.kind]).toEqual([true, "cover.jpg", "image"]);
      answer(new Uint8Array([1, 2, 3]), "image/png");
      const typed = (await importMediaTool(
        { source: { url: "https://ex.com/b", mimeType: "video/mp4" }, name: "Teaser" },
        ctxWith(),
      )) as Any;
      expect([typed.ok, typed.filename, typed.kind]).toEqual([true, "Teaser.mp4", "video"]);
    });

    it("every MIME type it reads names an extension the importer takes (conformance)", () => {
      for (const [type, ext] of Object.entries(MIME_EXT))
        expect(kindOfName(`x${ext}`), `${type} -> ${ext}`).not.toBeNull();
    });
  });

  // A COPY source has to have a ceiling: the bytes land on the user's disk and in the webview.
  // A referenced local file has none, because we never read it.
  describe("size ceilings", () => {
    it("stops an oversized download MID-TRANSFER instead of after buffering it", async () => {
      // Content-Length is a claim; a lying or absent header must not get past the cap, and the
      // point of streaming is that we stop pulling rather than discover the size at the end.
      let pulled = 0;
      const chunk = new Uint8Array(1024 * 1024);
      vi.stubGlobal(
        "fetch",
        vi.fn(
          async () =>
            new Response(
              new ReadableStream({
                pull(c) {
                  pulled += chunk.length;
                  if (pulled > 8 * 1024 * 1024 * 1024)
                    c.close(); // a runaway body
                  else c.enqueue(chunk);
                },
              }),
            ),
        ),
      );
      const r = (await importMediaTool(
        { source: { url: "https://ex.com/huge.mp4" } },
        ctxWith(),
      )) as Any;
      expect(r.ok).toBe(false);
      expect(String(r.error)).toMatch(/5 GB/);
      expect(pulled).toBeLessThan(6 * 1024 * 1024 * 1024); // abandoned, not read to the end
    }, 60_000);

    it("refuses inline base64 over the limit, and says what to use instead", async () => {
      const r = (await importMediaTool(
        { source: { bytes: "A".repeat(16 * 1024 * 1024) }, name: "big.mp4" },
        ctxWith(),
      )) as Any;
      expect(r.ok).toBe(false);
      expect(String(r.error)).toMatch(/url or path/);
    });

    it("still accepts a normal-sized inline import (the cap is not blanket)", async () => {
      const r = (await importMediaTool(
        { source: { bytes: btoa("small video bytes") }, name: "ok.mp4" },
        ctxWith(),
      )) as Any;
      expect(r.ok).toBe(true);
    });
  });
});

describe("read_media (gateway<->client bytes bridge)", () => {
  it("resolves a clip ref to its base64 bytes (round-trips import_media)", async () => {
    const fs = new MockFs();
    const ctx = ctxWith(fs);
    const imp = (await importMediaTool(
      { source: { bytes: btoa("PNGDATA"), mimeType: "image/png" }, name: "ref.png" },
      ctx,
    )) as Any;
    expect(imp.ok).toBe(true);
    const r = (await readMediaTool({ ref: imp.media_ref }, ctx)) as Any;
    expect(r.ok).toBe(true);
    expect(r.ext).toBe(".png");
    expect(atob(r.bytes as string)).toBe("PNGDATA");
    expect(r.size_bytes).toBe(7);
  });

  it("errors on an empty or unresolvable ref", async () => {
    expect(((await readMediaTool({}, ctxWith())) as Any).ok).toBe(false);
    expect(((await readMediaTool({ ref: "clip_nope" }, ctxWith())) as Any).ok).toBe(false);
  });
});

describe("pending (still-generating) media", () => {
  const rows = async (fs: MockFs): Promise<Any[]> =>
    JSON.parse(await fs.readTextFile(joinPath(DIR, "internals/library.json"))).clips;
  // A real 1x1 PNG header, so the renderability check sees a decodable image.
  const PNG = new Uint8Array([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d, 0x49, 0x48, 0x44, 0x52, 0, 0, 0,
    1, 0, 0, 0, 1, 8, 6, 0, 0, 0,
  ]);

  it("publishes a placeable row carrying its FUTURE path", async () => {
    const fs = new MockFs();
    const store = new ProjectStoreAccess(DIR, fs);
    const id = newPendingMediaId();

    await registerPendingClip(store, { id, filename: "hero.mp4", kind: "video", duration_s: 5 });

    const [row] = await rows(fs);
    expect(row).toMatchObject({
      id,
      kind: "video",
      status: "generating",
      path: `library/${id}.mp4`,
      duration_s: 5,
    });
  });

  // The load-bearing property: anything the agent placed while it generated points at this id.
  it("finalizes under the SAME id, so clips placed meanwhile still resolve", async () => {
    const fs = new MockFs();
    const store = new ProjectStoreAccess(DIR, fs);
    const id = newPendingMediaId();
    await registerPendingClip(store, { id, filename: "shot.png", kind: "image" });

    const out = await finalizePendingClip(store, id, PNG);

    expect(out.id).toBe(id);
    const [row] = await rows(fs);
    expect(row.id).toBe(id);
    expect(row.status).toBeUndefined();
    expect(row.size_bytes).toBe(PNG.length);
    expect(await fs.exists(joinPath(DIR, `library/${id}.png`))).toBe(true);
    expect(await store.resolveRef(id)).toBe(joinPath(DIR, `library/${id}.png`));
  });

  // The whole reason this belongs in import.ts: an undecodable generated image spins ffmpeg
  // under -loop 1 with no frames and no error, exactly like an imported one.
  it("refuses to finalize an image ffmpeg could not decode", async () => {
    const fs = new MockFs();
    const store = new ProjectStoreAccess(DIR, fs);
    const id = newPendingMediaId();
    await registerPendingClip(store, { id, filename: "huge.png", kind: "image" });
    // A PNG header declaring 60000x60000 — past av_image_check_size2.
    const huge = new Uint8Array(PNG);
    huge.set([0, 0, 0xea, 0x60], 16);
    huge.set([0, 0, 0xea, 0x60], 20);

    await expect(finalizePendingClip(store, id, huge)).rejects.toThrow(/can't be used as media/i);

    expect((await rows(fs))[0].status).toBe("generating");
  });

  it("refuses to finalize a generated video that has no index", async () => {
    const fs = new MockFs();
    const store = new ProjectStoreAccess(DIR, fs);
    const id = newPendingMediaId();
    await registerPendingClip(store, { id, filename: "shot.mp4", kind: "video" });
    const cutOff = new Uint8Array([
      ...[0, 0, 0, 16, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0, 0, 2, 0],
      ...[0, 0x0f, 0x42, 0x40, 0x6d, 0x64, 0x61, 0x74], // mdat declares 1,000,000 bytes
      ...new Array(100).fill(1), // and the response ended here
    ]);

    await expect(finalizePendingClip(store, id, cutOff)).rejects.toThrow(/no index/i);

    expect((await rows(fs))[0].status).toBe("generating");
    expect(await fs.exists(joinPath(DIR, `library/${id}.mp4`))).toBe(false);
  });

  it("keeps a failed row so a clip already placed does not vanish", async () => {
    const fs = new MockFs();
    const store = new ProjectStoreAccess(DIR, fs);
    const id = newPendingMediaId();
    await registerPendingClip(store, { id, filename: "a.mp4", kind: "video" });

    await failPendingClip(store, id, "content filter");

    const [row] = await rows(fs);
    expect(row).toMatchObject({ id, status: "failed", error: "content filter" });
  });

  it("refuses to finalize media it never issued", async () => {
    const store = new ProjectStoreAccess(DIR, new MockFs());
    await expect(finalizePendingClip(store, "media_gen_nope", PNG)).rejects.toThrow(/no pending/i);
  });

  it("is idempotent: registering the same placeholder twice leaves one row", async () => {
    const fs = new MockFs();
    const store = new ProjectStoreAccess(DIR, fs);
    const id = newPendingMediaId();

    await registerPendingClip(store, { id, filename: "a.mp4", kind: "video" });
    await registerPendingClip(store, { id, filename: "a.mp4", kind: "video" });

    expect(await rows(fs)).toHaveLength(1);
  });

  it("issues distinct ids — a placeholder cannot be content-addressed", () => {
    expect(newPendingMediaId()).not.toBe(newPendingMediaId());
  });

  it("says where a placeholder stands: being made, failed, finished, or not here at all", async () => {
    const fs = new MockFs();
    const store = new ProjectStoreAccess(DIR, fs);
    const [making, failed, done] = [newPendingMediaId(), newPendingMediaId(), newPendingMediaId()];
    await registerPendingClip(store, { id: making, filename: "a.png", kind: "image" });
    await registerPendingClip(store, { id: failed, filename: "b.png", kind: "image" });
    await registerPendingClip(store, { id: done, filename: "c.png", kind: "image" });
    await failPendingClip(store, failed, "content filter");
    await finalizePendingClip(store, done, PNG);

    expect(await pendingMediaState(store, making)).toBe("generating");
    expect(await pendingMediaState(store, failed)).toBe("failed");
    expect(await pendingMediaState(store, done)).toBe("ready");
    expect(await pendingMediaState(store, "media_gen_nobody")).toBe("missing");
  });

  it("says a project with no library yet has no such placeholder", async () => {
    const store = new ProjectStoreAccess(DIR, new MockFs());
    expect(await pendingMediaState(store, "media_gen_x")).toBe("missing");
  });
});

// The library panel refetches on this event and on nothing else. It used to be fired by the two UI
// import paths BY HAND, so an asset added by any agent tool -- import_media, download_video,
// get_page_image, run_ffmpeg, clip_video, every generation -- was written to library.json and then
// stayed invisible in the panel until the project was reopened. Reported as "the MCP import did not
// appear in the library". Asserts the EVENT, not the call site, so it holds for every producer.
describe("registerLibraryClip announces the change", () => {
  const heard = (): { count: () => number; stop: () => void } => {
    let n = 0;
    const on = (): void => {
      n += 1;
    };
    window.addEventListener("artdaddy:files-changed", on);
    return { count: () => n, stop: () => window.removeEventListener("artdaddy:files-changed", on) };
  };
  const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 120));

  // The event is trailing-debounced on a module-level timer, so a registration from an earlier
  // test in this file can still have one in flight. Let it land before counting, or it is
  // attributed to this test and the count reads 2.
  beforeEach(settle);

  it("fires once the catalog row is committed", async () => {
    const store = new ProjectStoreAccess(DIR, new MockFs());
    const h = heard();
    try {
      await registerLibraryClip(store, new Uint8Array([1, 2, 3]), "a.mp4", "video");
      await settle();
      expect(h.count()).toBe(1);
    } finally {
      h.stop();
    }
  });

  it("does NOT fire when the write was refused", async () => {
    const store = new ProjectStoreAccess(DIR, new MockFs());
    const h = heard();
    try {
      // An image ffmpeg cannot decode: rejected before any bytes are staged, so there is no
      // catalog change to announce. Header only — the fence must not need the pixels.
      const oversize = new Uint8Array([
        0x89,
        0x50,
        0x4e,
        0x47,
        0x0d,
        0x0a,
        0x1a,
        0x0a,
        0,
        0,
        0,
        13,
        0x49,
        0x48,
        0x44,
        0x52,
        ...[24, 16, 8, 0].map((s) => (6864 >>> s) & 255),
        ...[24, 16, 8, 0].map((s) => (41754 >>> s) & 255),
      ]);
      await expect(registerLibraryClip(store, oversize, "huge.png", "image")).rejects.toThrow();
      await settle();
      expect(h.count()).toBe(0);
    } finally {
      h.stop();
    }
  });

  it("coalesces a batch into a single refetch", async () => {
    const store = new ProjectStoreAccess(DIR, new MockFs());
    const h = heard();
    try {
      // A folder import registers one asset per file, and the listener re-lists the directory.
      for (let i = 0; i < 5; i++)
        await registerLibraryClip(store, new Uint8Array([i, i, i]), `f${i}.mp4`, "video");
      await settle();
      expect(h.count()).toBe(1);
    } finally {
      h.stop();
    }
  });
});

// The agent's import says, in one line, what is happening to the words of what it imported (the owner's decision of
// 20 Nov 2026). Only this door says it: it is the agent's tool, and a file imported by hand is the editor's own.
describe("what an agent's import says about the words", () => {
  const indexed: string[] = [];
  let standing: (source: string) => QueueStatus | null = () => null;
  let off: (() => void) | null = null;
  const register = (): void => {
    off = registerBackgroundTranscriber(DIR, {
      prioritize: () => true,
      loudness: () => null,
      index: (source) => void indexed.push(source),
      status: (source) => standing(source),
    });
  };
  beforeEach(() => {
    indexed.length = 0;
    standing = () => null;
  });
  afterEach(() => {
    off?.();
    off = null;
  });

  it("says a file that waits is queued and behind how many, and hands it to the index to be queued at all", async () => {
    register();
    standing = () => ({ state: "queued", ahead: 2 });
    const r = (await importMediaTool(
      { source: { bytes: btoa("sound") }, name: "talk.mp3" },
      ctxWith(),
    )) as Any;
    expect(r.ok).toBe(true);
    expect(r.transcription).toBe(
      "Transcription of this file is queued in the background, 2 ahead of it.",
    );
    expect(indexed).toEqual([`library/${r.media_ref}.mp3`]);
  });

  it("says it has started when nothing is ahead of it and nothing holds it back", async () => {
    register();
    standing = () => ({ state: "queued", ahead: 0 });
    const r = (await importMediaTool(
      { source: { bytes: btoa("sound") }, name: "talk.mp3" },
      ctxWith(),
    )) as Any;
    expect(r.transcription).toBe("Transcription of this file has started in the background.");
  });

  it("says nothing for a picture, and does not hand it to the index as speech", async () => {
    register();
    standing = () => ({ state: "running" });
    const r = (await importMediaTool(
      { source: { bytes: btoa("pixels") }, name: "photo.png" },
      ctxWith(),
    )) as Any;
    expect(r.ok).toBe(true);
    expect(r).not.toHaveProperty("transcription");
    expect(indexed).toEqual([]);
  });

  it("says nothing where there is no index to ask, and the import is the same without the line", async () => {
    const r = (await importMediaTool(
      { source: { bytes: btoa("sound") }, name: "talk.mp3" },
      ctxWith(),
    )) as Any;
    expect(r.ok).toBe(true);
    expect(r).not.toHaveProperty("transcription");
    expect(r.media_ref).toMatch(/^media_/);
  });

  it("says nothing for a file the index knows nothing of (it was done before)", async () => {
    register();
    standing = () => null;
    const r = (await importMediaTool(
      { source: { bytes: btoa("sound") }, name: "talk.mp3" },
      ctxWith(),
    )) as Any;
    expect(r).not.toHaveProperty("transcription");
  });

  it("gives one line for a folder: how many of its audio and video files started and how many wait", async () => {
    register();
    let n = 0;
    standing = () => (n++ === 0 ? { state: "running" } : { state: "queued", ahead: n });
    const fs = new MockFs();
    fs.bytes.set(joinPath("D:/clips/a.mp3"), new Uint8Array([1]));
    fs.bytes.set(joinPath("D:/clips/b.mp3"), new Uint8Array([2]));
    fs.bytes.set(joinPath("D:/clips/c.png"), new Uint8Array([3]));
    const r = (await importMediaTool({ source: { path: "D:/clips" } }, ctxWith(fs))) as Any;
    expect(r.count).toBe(3);
    expect(indexed).toHaveLength(2);
    expect(r.transcription).toBe(
      "Transcription in the background, for 2 audio and video files: 1 started, 1 queued.",
    );
  });

  it("never fails the import for want of the line", async () => {
    off = registerBackgroundTranscriber(DIR, {
      prioritize: () => true,
      loudness: () => null,
      index: () => {
        throw new Error("the index is closing");
      },
    });
    const r = (await importMediaTool(
      { source: { bytes: btoa("sound") }, name: "talk.mp3" },
      ctxWith(),
    )) as Any;
    expect(r.ok).toBe(true);
    expect(r).not.toHaveProperty("transcription");
  });

  // The rule that survives any rewrite of the words: "started" is only ever said of a file that is running, or is
  // queued with nothing ahead and nothing holding it back, and a file that waits is never said to have started.
  it("never says started of a file that waits", () => {
    const waiting: QueueStatus[] = [
      { state: "queued", ahead: 1 },
      { state: "queued", ahead: 7 },
      { state: "queued", ahead: 0, held_by: "export" },
      { state: "queued", ahead: 0, held_by: "look" },
      { state: "left_for_later" },
      { state: "unavailable" },
    ];
    for (const s of waiting)
      expect(transcriptionLine([s]), JSON.stringify(s)).not.toMatch(/has started/);
    for (const s of [{ state: "running" }, { state: "queued", ahead: 0 }] as QueueStatus[])
      expect(transcriptionLine([s]), JSON.stringify(s)).toMatch(/has started/);
    expect(transcriptionLine([])).toBeUndefined();
  });
});
