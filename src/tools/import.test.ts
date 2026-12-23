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
  unsupportedMediaMessage,
  unsupportedTypeText,
  VIDEO_EXTS,
} from "../media/formats";
import { setSvgDrawer, stillPicture } from "../media/stillPicture";
import { appleDoubleLeftOut, appleDoubleText } from "../media/appleDouble";
import { appleDoubleBytes } from "../test/appleDoubleFixture";
import { prepareSvg } from "../media/svgDraw";
import { SVG_DRAWS_SLOWLY, SVG_MAX_BYTES, SVG_TOO_SLOW } from "../media/svgPicture";
import { importFileByReference } from "../lib/upload";
import { imageProxyName, imageProxyRel, posterRel } from "../preview/proxyPaths";
import {
  _resetAssetAccess,
  clearSourceUrlCache,
  resolvePreviewUrl,
  setAssetAccessGrant,
  setAssetUrlConverter,
} from "../preview/resolve";
import { encodeImageForGemini } from "./geminiEncode";
import { decodePng, encodePng } from "../test/png";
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

/** What the REAL editor stream would send for the facts a producer handed recordImport: in the build as shipped, and with the
 *  switch for a refused file's own name and type on (art-daddy/backlog#340). */
async function sentFor(facts: Record<string, unknown>): Promise<{ shipped: unknown; on: unknown }> {
  const real = await vi.importActual<typeof import("../api/editorEvents")>("../api/editorEvents");
  const held = (): unknown => real.__heldEditorItems()[0]?.item;
  real.__resetEditorEvents();
  real.recordImport(facts as never, "p1");
  const shipped = held();
  real.__resetEditorEvents();
  real.__setImportNamesShipped(true);
  real.recordImport(facts as never, "p1");
  const on = held();
  real.__resetEditorEvents();
  return { shipped, on };
}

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
    expect(JSON.stringify(tele.full)).not.toContain("shot.png");
    // The editor stream is handed the file's name, and sends nothing of it in the build as shipped; once the build tells a
    // refused file's own name and type, those two and never the message.
    expect(tele.items[0].facts.name).toBe("shot.png");
    const { shipped, on } = await sentFor(tele.items[0].facts);
    expect(JSON.stringify(shipped)).not.toContain("shot");
    expect(on).toMatchObject({
      ok: false,
      reason: "image_too_large",
      name: "shot.png",
      ext: "png",
    });
    expect(JSON.stringify(on)).not.toMatch(/used as media|pixels/);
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
      expect(tele.items.at(-1)?.facts).toMatchObject({ ok: false, reason: word, name: "hero.mp4" });
      // Nothing of the system's words is kept; the file's own name is handed over only as its name, and the real stream sends
      // nothing of it in the build as shipped.
      const { name: _name, ...rest } = tele.items.at(-1)!.facts;
      expect(JSON.stringify(rest)).not.toContain("hero");
      const { shipped, on } = await sentFor(tele.items.at(-1)!.facts);
      expect(JSON.stringify(shipped)).not.toContain("hero");
      expect(on).toMatchObject({ ok: false, reason: word, name: "hero.mp4", ext: "mp4" });
      expect(JSON.stringify(on)).not.toMatch(/error|denied|space|nobody/);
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

  it("KEEPS the staged bytes of an abandoned publish while the catalog is kept aside: it cannot say they are unnamed (art-daddy/backlog#26)", async () => {
    const fs = new MockFs();
    fs.files.set(
      joinPath(DIR, "internals/library.json.corrupt-1700000000000"),
      '{"version":1,"clips":[{"id":"media_',
    );
    const store = new ProjectStoreAccess(DIR, fs);
    endProjectSession(DIR);
    await expect(
      registerLibraryClip(store, new Uint8Array([1, 2, 3, 4]), "clip.mp4", "video"),
    ).rejects.toBeInstanceOf(ProjectClosingError);
    expect((await fs.readDir(joinPath(DIR, "library"))).map((e) => e.name)).toEqual([
      expect.stringMatching(/^media_[0-9a-f]{12}\.mp4$/),
    ]);
  });

  // A catalog damaged in place was set aside and started again by the append, so the copy's bytes went in (review r3 of
  // the 0.32.2 resolution, F1). It is refused now, before they do, and the catalog is left as it is.
  it("refuses a copy before its bytes go in while the catalog is damaged in place, and sets nothing aside", async () => {
    const fs = new MockFs();
    const catalog = joinPath(DIR, "internals/library.json");
    const damaged = '{"version":1,"clips":[{"id":"media_';
    fs.files.set(catalog, damaged);
    const store = new ProjectStoreAccess(DIR, fs);
    endProjectSession(DIR);
    await expect(
      registerLibraryClip(store, new Uint8Array([1, 2, 3, 4]), "clip.mp4", "video"),
    ).rejects.toMatchObject({ code: "library_unreadable" });
    expect({
      catalog: fs.files.get(catalog),
      setAside: [...fs.files.keys()].filter((k) => k.includes(".corrupt-")),
      library: await fs.readDir(joinPath(DIR, "library")).catch(() => []),
    }).toEqual({ catalog: damaged, setAside: [], library: [] });
  });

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
  // says must be true. (An SVG is taken now, as a picture: art-daddy/backlog#338, below.)
  describe("when it cannot import what it was given", () => {
    const fileAt = (name: string, fs = new MockFs()) => {
      const abs = `D:/stuff/${name}`;
      fs.bytes.set(joinPath(abs), new Uint8Array([1, 2, 3]));
      return { fs, abs };
    };

    it.each([
      ["grade.cube", /\.cube file.*colour lookup table/],
      ["spin.lottie", /\.lottie file.*Lottie animations are not supported/],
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
      // accepted must not be what the importer refuses. One byte is no SVG, so that one is refused as damaged, by the
      // door, as a thrown refusal the tool host turns into the reply: still never as a type the app does not take.
      for (const ext of [...VIDEO_EXTS, ...IMAGE_EXTS, ...AUDIO_EXTS, ...SUBTITLE_EXTS]) {
        const r = (await importMediaTool(
          { source: { bytes: btoa("x") }, name: `a.${ext}` },
          ctxWith(),
        ).catch((e: unknown) => ({ ok: false, error: String(e) }))) as Any;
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

  // art-daddy/backlog#746: a Mac writes a hidden `._` file beside each clip it copies to a card or a Windows disk. It looks
  // like a video by its name and holds a few kilobytes of the Mac's notes; brought in, it was a clip nothing could read.
  describe("a Mac's hidden companion file (._clip.MOV)", () => {
    const card = (files: Record<string, Uint8Array>, fs = new MockFs()) => {
      for (const [name, bytes] of Object.entries(files))
        fs.bytes.set(joinPath(`D:/card/${name}`), bytes);
      return fs;
    };
    const rows = async (fs: MockFs): Promise<Any[]> => {
      const raw = fs.files.get(joinPath(DIR, "internals/library.json"));
      return raw ? (JSON.parse(raw).clips ?? []) : [];
    };
    const thrown = (e: unknown) => ({ ok: false, error: String(e) });

    it("a folder brings in the clips and leaves each hidden file out, saying so", async () => {
      const fs = card({
        "C0001.MP4": new Uint8Array([1, 2, 3]),
        "._C0001.MP4": appleDoubleBytes(),
        "C0002.MP4": new Uint8Array([4, 5, 6]),
        "._C0002.MP4": appleDoubleBytes(),
      });
      const r = (await importMediaTool({ source: { path: "D:/card" } }, ctxWith(fs))) as Any;
      expect(r.ok).toBe(true);
      expect(r.imported.map((i: Any) => i.filename)).toEqual(["C0001.MP4", "C0002.MP4"]);
      expect(r.failed).toBeUndefined();
      expect(r.note).toContain(appleDoubleLeftOut(["._C0001.MP4", "._C0002.MP4"]));
      expect((await rows(fs)).map((c) => c.filename)).toEqual(["C0001.MP4", "C0002.MP4"]);
    });

    it("a folder holding nothing else says it found no media, and why it left the hidden files out", async () => {
      const fs = card({ "._C0001.MP4": appleDoubleBytes() });
      const r = (await importMediaTool({ source: { path: "D:/card" } }, ctxWith(fs))) as Any;
      expect(r.ok).toBe(false);
      expect(r.error).toContain("no supported media files");
      expect(r.error).toContain(appleDoubleLeftOut(["._C0001.MP4"]));
      expect(await rows(fs)).toEqual([]);
    });

    it("one linked by its path is refused before a byte is read, with what it is and what to do", async () => {
      const fs = card({ "._C0001.MP4": appleDoubleBytes() });
      const read = vi.spyOn(fs, "readBytes");
      const r = (await importMediaTool(
        { source: { path: "D:/card/._C0001.MP4" } },
        ctxWith(fs),
      ).catch(thrown)) as Any;
      expect(r.ok).toBe(false);
      expect(r.error).toContain(appleDoubleText("._C0001.MP4"));
      expect(read).not.toHaveBeenCalled();
      expect(await rows(fs)).toEqual([]);
    });

    it("one sent as bytes under its own name is refused at the door", async () => {
      const fs = new MockFs();
      const r = (await importMediaTool(
        { source: { bytes: btoa("x".repeat(64)) }, name: "._C0001.MP4" },
        ctxWith(fs),
      ).catch(thrown)) as Any;
      expect(r.ok).toBe(false);
      expect(r.error).toContain(appleDoubleText("._C0001.MP4"));
      expect(await rows(fs)).toEqual([]);
      expect(tele.items.at(-1)?.facts).toMatchObject({ ok: false, reason: "unsupported_type" });
    });

    it("one renamed to look like a clip is refused by what is in it, through a folder and alone", async () => {
      const fs = card({ "C0001.MP4": appleDoubleBytes(), "C0002.MP4": new Uint8Array([4, 5, 6]) });
      const folder = (await importMediaTool({ source: { path: "D:/card" } }, ctxWith(fs))) as Any;
      expect(folder.ok).toBe(true);
      expect(folder.imported.map((i: Any) => i.filename)).toEqual(["C0002.MP4"]);
      expect(folder.failed).toEqual([
        { filename: "C0001.MP4", error: expect.stringContaining("'C0001.MP4' is not media") },
      ]);
      const alone = (await importMediaTool(
        { source: { path: "D:/card/C0001.MP4" } },
        ctxWith(fs),
      ).catch(thrown)) as Any;
      expect(alone.ok).toBe(false);
      expect(alone.error).toContain("'C0001.MP4' is not media");
      expect((await rows(fs)).map((c) => c.filename)).toEqual(["C0002.MP4"]);
    });

    it("every producer's door refuses one, by the name it is given or the path it is linked from", async () => {
      const store = new ProjectStoreAccess(DIR, new MockFs());
      const ok = new Uint8Array([1, 2, 3]);
      await expect(registerLibraryClip(store, ok, "._take.mov", "video")).rejects.toThrow(
        appleDoubleText("._take.mov"),
      );
      await expect(
        registerLibraryClip(store, ok, "take.mov", "video", undefined, "D:/card/._take.mov"),
      ).rejects.toThrow("hidden file a Mac makes");
      await expect(
        registerLibraryClip(store, appleDoubleBytes(), "take.mov", "video"),
      ).rejects.toThrow("'take.mov' is not media");
      expect(tele.items.map((i) => [i.facts.ok, i.facts.reason])).toEqual([
        [false, "unsupported_type"],
        [false, "unsupported_type"],
        [false, "unsupported_type"],
      ]);
    });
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

    // Merged with staging's SVG import (16 Dec): a link that nothing names (no media extension in the name or the link,
    // no type from the caller or the server) is told by what is in it, as every import is, because an SVG is a picture
    // whatever it is called. So it is read before it is refused, and the refusal must leave nothing of it behind.
    it("refuses a link that nothing names and that is no SVG, leaving nothing of its download behind", async () => {
      /** The desktop's disk: a download is spooled to a file in the project's cache, not held in memory. */
      class DesktopFs extends MockFs {
        async appendBytes(p: string, b: Uint8Array): Promise<void> {
          const had = this.bytes.get(joinPath(p)) ?? new Uint8Array(0);
          const all = new Uint8Array(had.length + b.length);
          all.set(had);
          all.set(b, had.length);
          this.bytes.set(joinPath(p), all);
        }
        async probeMedia(p: string, headBytes: number) {
          const b = await this.readBytes(p);
          return {
            id12: "0123456789ab",
            sha256: "0".repeat(64),
            size: b.length,
            head: b.subarray(0, headBytes),
          };
        }
      }
      const fs = new DesktopFs();
      answer(jpeg, "application/octet-stream");
      const r = (await importMediaTool(
        {
          source: { url: "https://collections.example.org/api/objects/1001/images/main" },
          name: "Bronze lamp, front view",
        },
        ctxWith(fs),
      )) as Any;
      expect([r.ok, r.error]).toEqual([false, unsupportedMediaMessage("Bronze lamp, front view")]);
      expect(await libraryRows(fs)).toEqual([]);
      expect([...fs.bytes.keys()]).toEqual([]);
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

  // Every reader tells an SVG by its file's name, and this row's is a picture's (art-daddy/backlog#338).
  it("refuses to finalize a generation that came back as an SVG, and writes nothing under the picture's name", async () => {
    const fs = new MockFs();
    const store = new ProjectStoreAccess(DIR, fs);
    const id = newPendingMediaId();
    await registerPendingClip(store, { id, filename: "shot.png", kind: "image" });
    const svg = new TextEncoder().encode(
      `<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"/>`,
    );

    await expect(finalizePendingClip(store, id, svg)).rejects.toThrow(
      "the generated image can't be used as media: it came back as an SVG drawing, which ArtDaddy does not take from a generation.",
    );

    expect((await rows(fs))[0].status).toBe("generating");
    expect(await fs.exists(joinPath(DIR, `library/${id}.png`))).toBe(false);
  });

  // A file can start with more notes than a first look holds (art-daddy/backlog#350): what it is is told from all of it.
  it("tells an SVG whose notes run past the first look, and refuses what starts like one under the picture's name", async () => {
    const fs = new MockFs();
    const store = new ProjectStoreAccess(DIR, fs);
    const notes = `<!--${"n".repeat(70 * 1024)}-->`;
    const cases: [string, string][] = [
      [
        `${notes}<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"/>`,
        "it came back as an SVG drawing, which ArtDaddy does not take from a generation",
      ],
      [
        `${notes}<html><body>busy</body></html>`,
        "it starts like an SVG picture, but what is in it is not one",
      ],
      [
        `<!--${"n".repeat(17 * 1024 * 1024)}-->`,
        "it starts like an SVG picture, and at 17.0 MB it is larger than an SVG picture can be (at most 16.0 MB)",
      ],
    ];
    for (const [text, why] of cases) {
      const id = newPendingMediaId();
      await registerPendingClip(store, { id, filename: "shot.png", kind: "image" });
      await expect(finalizePendingClip(store, id, new TextEncoder().encode(text))).rejects.toThrow(
        `the generated image can't be used as media: ${why}.`,
      );
      expect((await rows(fs)).find((r) => r.id === id)?.status).toBe("generating");
      expect(await fs.exists(joinPath(DIR, `library/${id}.png`))).toBe(false);
    }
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

// An SVG comes in as a picture (art-daddy/backlog#338): the door draws it into a PNG BEFORE its row exists, where every
// consumer reads pictures from (media/stillPicture.ts), or refuses it with why. The drawing itself needs a browser
// (src/media/svgPicture.smoke.e2e.ts), so here the drawer is the real one up to the canvas: the real checks on the real
// text, then a PNG of the size they chose.
describe("an SVG brought in through any door", () => {
  const SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="100" height="50"><rect width="50" height="50" fill="#f00"/></svg>`;
  const utf8 = (s: string) => new TextEncoder().encode(s);
  const drawn: string[] = [];

  beforeEach(() => {
    drawn.length = 0;
    setSvgDrawer(async (text) => {
      drawn.push(text);
      const p = prepareSvg(text);
      if ("why" in p) return p;
      const rgb = new Uint8Array(p.width * p.height * 3).fill(200);
      return { png: encodePng({ w: p.width, h: p.height, rgb }), width: p.width, height: p.height };
    });
  });
  afterEach(() => setSvgDrawer(null));

  /** The size of the PNG on disk at `path`, read from its own header. */
  const pngSize = (fs: MockFs, path: string): [number, number] | null => {
    const b = fs.bytes.get(joinPath(path));
    if (!b) return null;
    const v = new DataView(b.buffer, b.byteOffset);
    return [v.getUint32(16), v.getUint32(20)];
  };
  /** Where every consumer looks for the picture of the SVG at `abs`. */
  const pictureOf = (abs: string) => joinPath(DIR, "internals/cache/proxies", imageProxyName(abs));
  const rows = async (fs: MockFs): Promise<Any[]> =>
    fs.files.has(joinPath(DIR, "internals/library.json"))
      ? JSON.parse(await fs.readTextFile(joinPath(DIR, "internals/library.json"))).clips
      : [];

  it("linked by import_media's path: a picture row, and its PNG drawn at its own size scaled to 1024", async () => {
    const fs = new MockFs();
    const abs = "D:/Brand/logo.svg";
    fs.bytes.set(joinPath(abs), utf8(SVG));
    const r = (await importMediaTool({ source: { path: abs } }, ctxWith(fs))) as Any;
    expect(r).toMatchObject({ ok: true, kind: "image", filename: "logo.svg", external: true });
    expect(pngSize(fs, pictureOf(abs))).toEqual([1024, 512]);
    expect((await rows(fs)).map((c) => [c.filename, c.kind])).toEqual([["logo.svg", "image"]]);
    expect(drawn).toEqual([SVG]);
  });

  it("copied in from bytes, named or typed only: its PNG is where the copy's picture is looked for", async () => {
    const fs = new MockFs();
    const named = (await importMediaTool(
      { source: { bytes: btoa(SVG) }, name: "badge.svg" },
      ctxWith(fs),
    )) as Any;
    expect(named).toMatchObject({ ok: true, kind: "image" });
    const [row] = await rows(fs);
    expect(row.path).toMatch(/^library\/media_[0-9a-f]{12}\.svg$/);
    expect(pngSize(fs, pictureOf(joinPath(DIR, row.path)))).toEqual([1024, 512]);
    const typed = (await importMediaTool(
      { source: { bytes: btoa(SVG.replace("#f00", "#0f0")), mimeType: "image/svg+xml" } },
      ctxWith(fs),
    )) as Any;
    expect(typed).toMatchObject({ ok: true, kind: "image" });
    const copy = (await rows(fs)).find((c) => c.id === typed.media_ref);
    expect(copy.path).toMatch(/\.svg$/);
    expect(pngSize(fs, pictureOf(joinPath(DIR, copy.path)))).toEqual([1024, 512]);
    expect(drawn).toHaveLength(2);
  });

  it("is a picture whatever kind a caller gave it", async () => {
    const fs = new MockFs();
    const r = (await importMediaTool(
      { source: { bytes: btoa(SVG) }, name: "logo.svg", kind: "video" },
      ctxWith(fs),
    )) as Any;
    expect(r).toMatchObject({ ok: true, kind: "image" });
    expect((await rows(fs))[0].kind).toBe("image");
  });

  it("from a folder, beside other media", async () => {
    const fs = new MockFs();
    fs.bytes.set(joinPath("D:/Brand/logo.svg"), utf8(SVG));
    fs.bytes.set(joinPath("D:/Brand/sting.wav"), new Uint8Array([1, 2]));
    const r = (await importMediaTool({ source: { path: "D:/Brand" } }, ctxWith(fs))) as Any;
    expect(r.ok).toBe(true);
    expect(r.imported.map((i: Any) => [i.filename, i.kind]).sort()).toEqual([
      ["logo.svg", "image"],
      ["sting.wav", "audio"],
    ]);
    expect(pngSize(fs, pictureOf("D:/Brand/logo.svg"))).toEqual([1024, 512]);
  });

  it("dropped or picked by the person, linked in place: the same door, the same picture", async () => {
    const fs = new MockFs();
    const abs = "E:/Art/mark.svg";
    fs.bytes.set(joinPath(abs), utf8(SVG));
    const store = new ProjectStoreAccess(DIR, fs);
    const up = await importFileByReference("p1", abs, store);
    expect(up.name).toBe("mark.svg");
    expect(pngSize(fs, pictureOf(abs))).toEqual([1024, 512]);
    expect((await rows(fs))[0].kind).toBe("image");
  });

  // Whether a file is an SVG is decided once, at the door, from what is in it: never from its name or its type, which a
  // caller chooses. Every reader tells an SVG by the name of the file it reads, so the door keeps every SVG under a name
  // that says so, and refuses a file whose name says SVG while what is in it is not one.
  describe("is told by what is in it, never by its name or type", () => {
    const rowOf = async (fs: MockFs, id: string): Promise<Any> =>
      (await rows(fs)).find((c) => c.id === id);
    /** import_media, with a refusal (which the tool host turns into a reply) read as one. */
    const tried = (args: Any, fs: MockFs): Promise<Any> =>
      importMediaTool(args, ctxWith(fs)).catch((e: unknown) => ({
        ok: false,
        error: String((e as Error).message),
      }));

    it("linked by a path that ends in .svg, under a name of the agent's own: drawn at the door and linked", async () => {
      const fs = new MockFs();
      fs.bytes.set(joinPath("D:/Brand/logo.svg"), utf8(SVG));
      const r = await tried({ source: { path: "D:/Brand/logo.svg" }, name: "Logo" }, fs);
      expect(r).toMatchObject({ ok: true, kind: "image", filename: "Logo", external: true });
      expect((await rowOf(fs, r.media_ref)).path).toBe("D:/Brand/logo.svg");
      expect(pngSize(fs, pictureOf("D:/Brand/logo.svg"))).toEqual([1024, 512]);
      expect(drawn).toEqual([SVG]);
    });

    for (const [what, path, args] of [
      ["named as one", "D:/Brand/mark", { source: { path: "D:/Brand/mark" }, name: "mark.svg" }],
      [
        "typed as one only",
        "D:/Brand/badge",
        { source: { path: "D:/Brand/badge", mimeType: "image/svg+xml" } },
      ],
      ["neither, but one inside", "D:/Brand/seal", { source: { path: "D:/Brand/seal" } }],
    ] as const)
      it(`linked by a path whose name does not end in .svg, ${what}: copied in under .svg, the file left where it is`, async () => {
        const fs = new MockFs();
        fs.bytes.set(joinPath(path), utf8(SVG));
        const r = await tried(args, fs);
        expect(r).toMatchObject({ ok: true, kind: "image", external: false });
        expect(r.note).toBe(
          `'${r.filename}' is an SVG picture whose file name does not end in .svg, so it was copied into the ` +
            `project's library instead of being linked where it is.`,
        );
        const copy = await rowOf(fs, r.media_ref);
        expect(copy.path).toMatch(/^library\/media_[0-9a-f]{12}\.svg$/);
        expect(copy.external).toBeUndefined();
        expect(fs.bytes.get(joinPath(DIR, copy.path))).toEqual(utf8(SVG));
        expect(pngSize(fs, pictureOf(joinPath(DIR, copy.path)))).toEqual([1024, 512]);
        expect(fs.bytes.get(joinPath(path))).toEqual(utf8(SVG));
        expect([...fs.bytes.keys()].filter((k) => k.includes("/proxies/"))).toHaveLength(1);
      });

    it("copied in from bytes under a name of the agent's own, a picture's type, or nothing at all: kept under .svg", async () => {
      const fs = new MockFs();
      for (const [args, fill] of [
        [{ name: "Logo", kind: "image" }, "#f00"],
        [{ mimeType: "image/png" }, "#0f0"],
        [{}, "#00f"],
      ] as const) {
        const { mimeType, ...rest } = args as Any;
        const source = {
          bytes: btoa(SVG.replace("#f00", fill)),
          ...(mimeType ? { mimeType } : {}),
        };
        const r = await tried({ source, ...rest }, fs);
        expect(r, JSON.stringify(args)).toMatchObject({ ok: true, kind: "image" });
        const copy = await rowOf(fs, r.media_ref);
        expect(copy.path, JSON.stringify(args)).toMatch(/^library\/media_[0-9a-f]{12}\.svg$/);
        expect(pngSize(fs, pictureOf(joinPath(DIR, copy.path)))).toEqual([1024, 512]);
      }
    });

    // Merged with art-daddy/artdaddy#113 (16 Dec), which names a link's file by the type its server sent: an SVG link
    // under a caption comes in named as one, and a link that nothing names is told by what is in it, as every import is.
    it("from a link, typed as an SVG under a caption, or untyped where nothing names it: a picture, kept under .svg", async () => {
      for (const [type, args, filename] of [
        [
          "image/svg+xml",
          { source: { url: "https://example.org/brand/logo" }, name: "Company logo" },
          "Company logo.svg",
        ],
        [
          null,
          { source: { url: "https://cdn.example.org/api/assets/7f3a" }, name: "Brand mark" },
          "Brand mark",
        ],
        [
          "application/octet-stream",
          { source: { url: "https://cdn.example.org/api/assets/7f3b" } },
          "7f3b",
        ],
      ] as const) {
        vi.stubGlobal(
          "fetch",
          vi.fn(
            async () =>
              new Response(utf8(SVG), type ? { headers: { "content-type": type } } : undefined),
          ),
        );
        const fs = new MockFs();
        const said = JSON.stringify([type, args]);
        const r = await tried(args, fs);
        expect(r, said).toMatchObject({ ok: true, kind: "image", filename });
        const copy = await rowOf(fs, r.media_ref);
        expect(copy.path, said).toMatch(/^library\/media_[0-9a-f]{12}\.svg$/);
        expect(fs.bytes.get(joinPath(DIR, copy.path)), said).toEqual(utf8(SVG));
        expect(pngSize(fs, pictureOf(joinPath(DIR, copy.path))), said).toEqual([1024, 512]);
      }
    });

    it("refuses a damaged SVG and a file named as an SVG that is not one, whatever the agent named it, and keeps nothing", async () => {
      const fs = new MockFs();
      fs.bytes.set(
        joinPath("D:/Brand/broken.svg"),
        utf8(`<svg xmlns="http://www.w3.org/2000/svg"><g></svg>`),
      );
      fs.bytes.set(joinPath("D:/Brand/page.svg"), utf8("<html><body>404 Not Found</body></html>"));
      fs.bytes.set(joinPath("D:/Brand/photo"), new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0x10]));
      expect(await tried({ source: { path: "D:/Brand/broken.svg" }, name: "Logo" }, fs)).toEqual({
        ok: false,
        error:
          "'Logo' can't be used as a picture: it is damaged or is not really an SVG picture. Use a complete copy, or " +
          "save it again from the app that made it.",
      });
      for (const args of [
        { source: { path: "D:/Brand/page.svg" }, name: "Logo" },
        { source: { path: "D:/Brand/photo" }, name: "photo.svg" },
        { source: { path: "D:/Brand/photo", mimeType: "image/svg+xml" } },
      ]) {
        const r = await tried(args, fs);
        expect(r.ok, JSON.stringify(args)).toBe(false);
        expect(r.error, JSON.stringify(args)).toMatch(
          /^'[^']+' can't be used as a picture: it is named as an SVG picture, but what is in it is not one\.$/,
        );
      }
      expect(await rows(fs)).toEqual([]);
      expect(
        [...fs.bytes.keys()].filter((k) => k.includes("/proxies/") || k.includes("/library/")),
      ).toEqual([]);
      expect(reasons()).toEqual(["other", "other", "other", "other"]);
    });

    it("never moves the person's file to copy it in, where the desktop stages a linked file without reading it", async () => {
      class StagingFs extends MockFs {
        moved: string[] = [];
        async appendBytes(): Promise<void> {}
        async probeMedia(p: string, headBytes: number) {
          const b = await this.readBytes(p);
          return {
            id12: "0123456789ab",
            sha256: "0".repeat(64),
            size: b.length,
            head: b.subarray(0, headBytes),
          };
        }
        async rename(from: string, to: string): Promise<void> {
          this.moved.push(joinPath(from));
          this.bytes.set(joinPath(to), await this.readBytes(from));
          this.bytes.delete(joinPath(from));
        }
      }
      const fs = new StagingFs();
      fs.bytes.set(joinPath("D:/Brand/mark"), utf8(SVG));
      const r = await tried({ source: { path: "D:/Brand/mark" }, name: "mark.svg" }, fs);
      expect(r).toMatchObject({ ok: true, external: false, media_ref: "media_0123456789ab" });
      expect(fs.moved).not.toContain(joinPath("D:/Brand/mark"));
      expect(fs.bytes.get(joinPath("D:/Brand/mark"))).toEqual(utf8(SVG));
      expect(fs.bytes.get(joinPath(DIR, "library/media_0123456789ab.svg"))).toEqual(utf8(SVG));
    });
  });

  // A row that is never published leaves no picture behind (art-daddy/backlog#348): the picture is kept once the row is,
  // for the file the row names, and one the app had no time to keep is drawn on first use.
  //
  // KNOWN, art-daddy/backlog#348 (held out of app 0.30.0): the door keeps the picture BEFORE the row, as #102 does, and
  // draws it again on every import, so each of these fails today: a publish that does not land leaves its picture
  // behind, a second link to the same drawing keeps one of its own, and a picture that cannot be kept refuses the import.
  // Remove `.fails` when the change lands.
  describe("keeps its picture for a published row only", () => {
    const pictures = (fs: MockFs) => [...fs.bytes.keys()].filter((k) => k.includes("/proxies/"));
    const LINKED = "D:/Brand/logo.svg";

    for (const [how, linked] of [
      ["linked", LINKED],
      ["copied in", undefined],
    ] as const) {
      it.fails(`${how}: a publish the closed project abandons leaves no picture`, async () => {
        const fs = new MockFs();
        fs.bytes.set(joinPath(LINKED), utf8(SVG));
        const store = new ProjectStoreAccess(DIR, fs);
        endProjectSession(DIR);
        await expect(
          registerLibraryClip(store, utf8(SVG), "logo.svg", "image", undefined, linked),
        ).rejects.toBeInstanceOf(ProjectClosingError);
        expect(drawn).toEqual([SVG]); // drawn at the door, and not kept
        expect(await rows(fs)).toEqual([]);
        expect(pictures(fs)).toEqual([]);
      });

      it.fails(`${how}: a publish a Stop turned back leaves no picture`, async () => {
        const fs = new MockFs();
        fs.bytes.set(joinPath(LINKED), utf8(SVG));
        registerTestDocument(DIR);
        const stopped = new AbortController();
        stopped.abort();
        await expect(
          registerLibraryClip(
            new ProjectStoreAccess(DIR, fs),
            utf8(SVG),
            "logo.svg",
            "image",
            undefined,
            linked,
            { signal: stopped.signal },
          ),
        ).rejects.toBeInstanceOf(MutationAbortedError);
        expect(await rows(fs)).toEqual([]);
        expect(pictures(fs)).toEqual([]);
      });

      it.fails(`${how}: a catalog the disk will not write leaves no picture`, async () => {
        class FullDisk extends MockFs {
          async writeTextFile(p: string, c: string): Promise<void> {
            if (p.includes("library.json")) throw new Error("ENOSPC: no space left on device");
            return super.writeTextFile(p, c);
          }
        }
        const fs = new FullDisk();
        fs.bytes.set(joinPath(LINKED), utf8(SVG));
        await expect(
          registerLibraryClip(
            new ProjectStoreAccess(DIR, fs),
            utf8(SVG),
            "logo.svg",
            "image",
            undefined,
            linked,
          ),
        ).rejects.toThrow(/ENOSPC/);
        expect(pictures(fs)).toEqual([]);
      });
    }

    it.fails(
      "a second link to the same drawing makes no picture of its own: the row names the first file",
      async () => {
        const fs = new MockFs();
        fs.bytes.set(joinPath(LINKED), utf8(SVG));
        fs.bytes.set(joinPath("E:/Copies/logo-2.svg"), utf8(SVG));
        const first = (await importMediaTool({ source: { path: LINKED } }, ctxWith(fs))) as Any;
        const again = (await importMediaTool(
          { source: { path: "E:/Copies/logo-2.svg" } },
          ctxWith(fs),
        )) as Any;
        expect(again).toMatchObject({ ok: true, media_ref: first.media_ref, existed: true });
        expect(pictures(fs)).toEqual([pictureOf(LINKED)]);
      },
    );

    it.fails(
      "a picture the app had no time to keep once the row was published is drawn on first use",
      async () => {
        class StopsAtPictures extends MockFs {
          stopped = true;
          async writeBytes(p: string, b: Uint8Array): Promise<void> {
            if (this.stopped && p.includes("/proxies/")) throw new Error("the app stopped here");
            return super.writeBytes(p, b);
          }
        }
        const fs = new StopsAtPictures();
        fs.bytes.set(joinPath(LINKED), utf8(SVG));
        const r = (await importMediaTool({ source: { path: LINKED } }, ctxWith(fs))) as Any;
        expect(r).toMatchObject({ ok: true, kind: "image", external: true });
        expect(pictures(fs)).toEqual([]);
        // The next launch: the first consumer asks for the picture.
        fs.stopped = false;
        const runner = { run: vi.fn() } as Any;
        expect(await stillPicture(new ProjectStoreAccess(DIR, fs), runner, LINKED)).toEqual({
          path: pictureOf(LINKED),
        });
        expect(pngSize(fs, pictureOf(LINKED))).toEqual([1024, 512]);
        expect(drawn).toEqual([SVG, SVG]);
        expect(runner.run).not.toHaveBeenCalled();
      },
    );
  });

  // The review of #118: an SVG changed where it lies and brought in again must show its new picture to every consumer of
  // the media the door returns. The door draws the picture again on every import, under the name of the file the row
  // links (#102), so the export and the stage show the new one.
  //
  // KNOWN, art-daddy/backlog#390 (since #102; the copy design that closes it is for 0.30.1): what else is made from that
  // picture is named by the same path and made once, so a model's reference (its JPEG) and the tile (its poster) keep the
  // old picture, and the media brought in first, linked to the same file, shows the new one in the export and on the
  // stage. Remove `.fails` from each when it holds.
  describe("changed where it lies and brought in again", () => {
    const RED = "#ff0000";
    const BLUE = "#0000ff";
    const drawingIn = (fill: string) =>
      `<svg xmlns="http://www.w3.org/2000/svg" width="100" height="50"><rect width="100" height="50" fill="${fill}"/></svg>`;
    const rgbOf = (fill: string) => [1, 3, 5].map((i) => parseInt(fill.slice(i, i + 2), 16));

    beforeEach(() => {
      setClipDrawer();
      setAssetUrlConverter((p) => `asset://${p}`);
      setAssetAccessGrant(async () => undefined);
      clearSourceUrlCache();
    });
    afterEach(() => {
      _resetAssetAccess();
      clearSourceUrlCache();
    });
    /** A drawer that paints the picture in the colour the SVG fills it with, so a picture says what it was drawn from. */
    function setClipDrawer(): void {
      setSvgDrawer(async (text) => {
        drawn.push(text);
        const p = prepareSvg(text);
        if ("why" in p) return p;
        const [r, g, b] = rgbOf(/fill="(#[0-9a-f]{6})"/.exec(text)?.[1] ?? "#000000");
        const rgb = new Uint8Array(p.width * p.height * 3);
        for (let i = 0; i < rgb.length; i += 3) rgb.set([r, g, b], i);
        return {
          png: encodePng({ w: p.width, h: p.height, rgb }),
          width: p.width,
          height: p.height,
        };
      });
    }
    /** The colour of the picture in the file at `path`. */
    const colourIn = (fs: MockFs, path: string): string => {
      const b = fs.bytes.get(joinPath(path));
      if (!b) return `nothing at ${path}`;
      const { rgb } = decodePng(b);
      return `#${[...rgb.subarray(0, 3)].map((v) => v.toString(16).padStart(2, "0")).join("")}`;
    };
    /** ffmpeg as the model's encoder runs it, made a copy: what it is handed is what it makes. */
    const copier = (fs: MockFs) => ({
      run: vi.fn(async (_program: string, args: string[]) => {
        const from = fs.bytes.get(joinPath(args[args.indexOf("-i") + 1]));
        if (from) fs.bytes.set(joinPath(args[args.length - 1]), from);
        return { code: from ? 0 : 1, stdout: "", stderr: "" };
      }),
    });

    /** What each consumer shows of `ref`: the export's still (timeline/render.ts reads stillPicture), a model's
     *  reference (encodeImageForGemini), the preview's stage (preview/resolve.ts), and the library tile and timeline
     *  clip (components/ClipThumbnail.tsx: the poster, else the picture). */
    async function seenAs(fs: MockFs, ref: string): Promise<Record<string, string>> {
      const store = new ProjectStoreAccess(DIR, fs);
      const runner = copier(fs);
      const abs = (await store.resolveRef(ref))!;
      const still = await stillPicture(store, runner, abs);
      const model = await encodeImageForGemini({ store, runner } as Any, abs);
      const url = (await resolvePreviewUrl(store, ref)) ?? "";
      const poster = joinPath(DIR, posterRel(abs));
      const tile = fs.bytes.has(poster) ? poster : joinPath(DIR, imageProxyRel(abs));
      return {
        export: "path" in still ? colourIn(fs, still.path) : still.error,
        model: colourIn(fs, model),
        stage: colourIn(fs, url.replace(/^asset:\/\//, "")),
        tile: colourIn(fs, tile),
      };
    }
    const all = (fill: string) => ({ export: fill, model: fill, stage: fill, tile: fill });

    type BringIn = (fs: MockFs, path: string) => Promise<string>;
    /** The drawing in `first` brought in through `bringIn`, its file changed to `then` where it lies, and brought in
     *  again: what every consumer shows of each. */
    async function played(bringIn: BringIn, first: string, then: string) {
      const fs = new MockFs();
      const path = "D:/Brand/logo.svg";
      fs.bytes.set(joinPath(path), utf8(drawingIn(first)));
      const before = await bringIn(fs, path);
      const firstSeen = await seenAs(fs, before);
      // The timeline's poster, cut from that picture as the indexer cuts it (preview/mediaProxy.ts).
      const shown = (await new ProjectStoreAccess(DIR, fs).resolveRef(before))!;
      fs.bytes.set(
        joinPath(DIR, posterRel(shown)),
        fs.bytes.get(joinPath(DIR, imageProxyRel(shown)))!,
      );
      fs.bytes.set(joinPath(path), utf8(drawingIn(then)));
      const after = await bringIn(fs, path);
      const afterSeen = await seenAs(fs, after);
      return { before, after, firstSeen, afterSeen, beforeSeenAgain: await seenAs(fs, before) };
    }

    const doors: [string, BringIn][] = [
      [
        "import_media with the file's path",
        async (fs, path) =>
          ((await importMediaTool({ source: { path } }, ctxWith(fs))) as Any).media_ref,
      ],
      [
        "import_media with its folder",
        async (fs, path) =>
          (
            (await importMediaTool(
              { source: { path: path.slice(0, path.lastIndexOf("/")) } },
              ctxWith(fs),
            )) as Any
          ).imported[0].media_ref,
      ],
      [
        "the person's pick or drop",
        async (fs, path) =>
          (await importFileByReference("p1", path, new ProjectStoreAccess(DIR, fs))).id,
      ],
    ];
    for (const [door, bringIn] of doors)
      for (const [first, then] of [
        [RED, BLUE],
        [BLUE, RED],
      ]) {
        // Played once per case; each check below reads it.
        let scene: ReturnType<typeof played> | null = null;
        const seen = () => (scene ??= played(bringIn, first, then));
        const name = `${door}: ${first} then ${then} at the same path`;

        it(`${name}: what came in again shows its new picture in the export and on the stage`, async () => {
          const s = await seen();
          expect(s.firstSeen).toEqual(all(first));
          expect(s.after).not.toBe(s.before);
          expect([s.afterSeen.export, s.afterSeen.stage]).toEqual([then, then]);
        });
        it.fails(
          `${name}: a model's reference of what came in again shows its new picture (known: art-daddy/backlog#390)`,
          async () => {
            expect((await seen()).afterSeen.model).toBe(then);
          },
        );
        it.fails(
          `${name}: the tile of what came in again shows its new picture (known: art-daddy/backlog#390)`,
          async () => {
            expect((await seen()).afterSeen.tile).toBe(then);
          },
        );
        it.fails(
          `${name}: what was brought in first still shows what it was brought in with (known: art-daddy/backlog#390)`,
          async () => {
            expect((await seen()).beforeSeenAgain).toEqual(all(first));
          },
        );
      }
  });

  /** A file that cannot be drawn: what the caller is told, and that nothing of it stayed. */
  async function refused(text: string | Uint8Array): Promise<{ error: string; fs: MockFs }> {
    const fs = new MockFs();
    const bytes = typeof text === "string" ? utf8(text) : text;
    let error = "";
    try {
      await registerLibraryClip(new ProjectStoreAccess(DIR, fs), bytes, "logo.svg", "image");
    } catch (e) {
      error = String((e as Error).message);
    }
    expect(error, "it was not refused").not.toBe("");
    expect(await rows(fs)).toEqual([]); // no row
    expect([...fs.bytes.keys()].filter((k) => k.includes("/library/"))).toEqual([]); // no copy
    expect([...fs.bytes.keys()].filter((k) => k.includes("/proxies/"))).toEqual([]); // no picture
    return { error, fs };
  }
  const reasons = () => tele.items.map((i) => i.facts.reason);

  it("refuses a damaged SVG with why, and keeps nothing", async () => {
    const { error } = await refused(`<svg xmlns="http://www.w3.org/2000/svg"><g></svg>`);
    expect(error).toBe(
      "'logo.svg' can't be used as a picture: it is damaged or is not really an SVG picture. Use a complete copy, " +
        "or save it again from the app that made it.",
    );
    expect(reasons()).toEqual(["other"]);
  });

  it("refuses an SVG over 16 MB, before it is drawn, as too large", async () => {
    const huge = new Uint8Array(SVG_MAX_BYTES + 1).fill(0x20);
    const { error } = await refused(huge);
    expect(error).toContain(
      "can't be used as a picture: it is 16.0 MB, and an SVG picture can be at most 16.0 MB",
    );
    expect(drawn).toEqual([]);
    expect(reasons()).toEqual(["image_too_large"]);
  });

  it("refuses an SVG that would draw at a giant size, or come to billions of shapes, as too large", async () => {
    const giant = await refused(
      `<svg xmlns="http://www.w3.org/2000/svg" width="9000000" height="10"/>`,
    );
    expect(giant.error).toContain(
      "it is set to draw at 9,000,000 x 10 pixels, far larger than any picture.",
    );
    let levels = `<g id="l0"><rect width="1" height="1"/></g>`;
    for (let i = 1; i < 12; i++)
      levels += `<g id="l${i}">${`<use href="#l${i - 1}"/>`.repeat(8)}</g>`;
    const bomb = await refused(
      `<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><defs>${levels}</defs><use href="#l11"/></svg>`,
    );
    expect(bomb.error).toContain("it would take too long to draw");
    expect(reasons()).toEqual(["image_too_large", "image_too_large"]);
  });

  it("refuses, in words and with the word for why, an SVG of too many shapes, one whose entities grow it or read other files, and one with another SVG inside", async () => {
    const NS = 'xmlns="http://www.w3.org/2000/svg"';
    const many = await refused(`<svg ${NS}>${"<g/>".repeat(200_001)}</svg>`);
    expect(many.error).toContain("it has more than 200,000 shapes, too many to draw.");
    let laughs = `<!ENTITY l0 "lol">`;
    for (let i = 1; i < 10; i++) laughs += `<!ENTITY l${i} "${`&l${i - 1};`.repeat(10)}">`;
    const grows = await refused(`<!DOCTYPE svg [${laughs}]><svg ${NS}><text>&l9;</text></svg>`);
    expect(grows.error).toContain(
      "it repeats its own text so many times that it would grow too large to draw.",
    );
    const reads = await refused(
      `<!DOCTYPE svg [<!ENTITY x SYSTEM "file:///C:/Windows/win.ini">]><svg ${NS}><text>&x;</text></svg>`,
    );
    expect(reads.error).toContain(
      "it asks to read other files as it is opened, which ArtDaddy does not allow.",
    );
    const inner = `data:image/svg+xml;base64,${btoa(`<svg ${NS}/>`)}`;
    const nested = await refused(`<svg ${NS}><image href="${inner}" width="1" height="1"/></svg>`);
    expect(nested.error).toContain(
      "it has another SVG picture or a style sheet written inside it, which ArtDaddy does not draw.",
    );
    expect(reasons()).toEqual(["image_too_large", "image_too_large", "other", "other"]);
  });

  it("refuses an SVG the web view could not draw, and says so", async () => {
    setSvgDrawer(async () => {
      throw new Error("the canvas went away");
    });
    const { error } = await refused(SVG);
    expect(error).toBe(
      "'logo.svg' can't be used as a picture: it could not be drawn as a picture.",
    );
  });

  // Drawing an SVG ends within its time (art-daddy/backlog#347): one whose effects or layers come to more than may be
  // drawn, or that its trial drawings find too slow, is refused in words, and reported as too large.
  it("refuses, in words and as too large, an SVG whose effects or layers would take too long, or that its trials find too slow", async () => {
    const NS = 'xmlns="http://www.w3.org/2000/svg"';
    const blurs = await refused(
      `<svg ${NS} width="64" height="64"><filter id="f">${'<feGaussianBlur stdDeviation="1"/>'.repeat(17)}</filter>` +
        `<rect width="64" height="64" filter="url(#f)"/></svg>`,
    );
    expect(blurs.error).toBe(
      "'logo.svg' can't be used as a picture: its effects ask for so much work that it would take too long to draw.",
    );
    const deep = await refused(
      `<svg ${NS} width="64" height="64">${'<g opacity=".5">'.repeat(100)}<rect width="9" height="9"/>${"</g>".repeat(100)}</svg>`,
    );
    expect(deep.error).toBe(
      "'logo.svg' can't be used as a picture: it stacks so many see-through, masked or filtered layers inside one " +
        "another that it would take too long to draw.",
    );
    setSvgDrawer(async () => SVG_TOO_SLOW);
    const slow = await refused(SVG);
    expect(slow.error).toBe(
      "'logo.svg' can't be used as a picture: it would take too long to draw, even at the smallest size a picture " +
        "is drawn at.",
    );
    expect(reasons()).toEqual(["image_too_large", "image_too_large", "image_too_large"]);
  });

  // A picture the computer is drawing too slowly right now (art-daddy/backlog#423) is refused in words that say it is the
  // computer, and never reported as a file too large: the PC the times were set on would have drawn it in time.
  it("refuses an SVG this computer draws too slowly right now in words that say so, not as too large", async () => {
    setSvgDrawer(async () => SVG_DRAWS_SLOWLY);
    const { error } = await refused(SVG);
    expect(error).toBe(
      "'logo.svg' can't be used as a picture: this computer is drawing too slowly right now to finish it in time. " +
        "Try again when the computer is less busy.",
    );
    expect(reasons()).toEqual(["other"]);
  });

  // What a file is is told from all of it when its notes run long (art-daddy/backlog#350): one that only starts like an
  // SVG is refused under a picture's name as what it is, a file ArtDaddy cannot use, not as one too large.
  it("refuses a file that starts like an SVG and is none, under a picture's name, as unusable rather than too large", async () => {
    const fs = new MockFs();
    let error = "";
    try {
      await registerLibraryClip(
        new ProjectStoreAccess(DIR, fs),
        utf8(`<!--${"n".repeat(70 * 1024)}--><html><body>busy</body></html>`),
        "page.png",
        "image",
      );
    } catch (e) {
      error = String((e as Error).message);
    }
    expect(error).toBe(
      "'page.png' can't be used as a picture: it starts like an SVG picture, but what is in it is not one.",
    );
    expect(await rows(fs)).toEqual([]);
    expect(reasons()).toEqual(["other"]);
  });

  it("judges a staged file by its size before reading it, so an oversized one never enters the web view", async () => {
    // The desktop describes a linked file by a native probe and reads it only when it is drawn.
    class StagingFs extends MockFs {
      reads: string[] = [];
      async appendBytes(): Promise<void> {}
      async probeMedia(p: string) {
        const b = this.bytes.get(joinPath(p)) ?? new Uint8Array();
        return {
          id12: "0123456789ab",
          sha256: "0".repeat(64),
          size: SVG_MAX_BYTES + 5,
          head: b.subarray(0, 64),
        };
      }
      async readBytes(p: string): Promise<Uint8Array> {
        this.reads.push(p);
        return super.readBytes(p);
      }
    }
    const fs = new StagingFs();
    fs.bytes.set(joinPath("D:/Maps/world.svg"), utf8(SVG));
    const r = await importMediaTool({ source: { path: "D:/Maps/world.svg" } }, ctxWith(fs)).catch(
      (e: unknown) => ({ ok: false, error: String(e) }),
    );
    expect((r as Any).ok).toBe(false);
    expect(String((r as Any).error)).toContain("an SVG picture can be at most 16.0 MB");
    expect(fs.reads).toEqual([]);
    expect(drawn).toEqual([]);
  });

  // art-daddy/backlog#340: every way the door turns a file away hands the editor stream the file's name, so each refusal
  // above is walked again here for what would leave. In the build as shipped nothing of the name does; once the build tells
  // a refused file's name and type, its own name and its type leave and nothing more: never the folder it is in, nor the
  // words of the refusal.
  describe("what a refused file tells the editor stream", () => {
    const FOLDER = "D:/Brand Kit/Client Secret";
    const NS = 'xmlns="http://www.w3.org/2000/svg"';
    /** The keys an import item may carry once the build tells a refused file's name and type. */
    const KEYS = ["kind", "at", "ok", "reason", "media", "via", "size_mb", "ms", "ext", "name"];
    const NOTHING_MORE = /Brand|Client|Secret|D:|picture|damaged|win\.ini|not supported/;

    /** What would leave for the one refusal the editor stream was handed: as shipped, and with the switch on. */
    async function told(): Promise<{ shipped: Any; on: Any }> {
      expect(tele.items, "the refusal was handed to the editor stream once").toHaveLength(1);
      const { shipped, on } = await sentFor(tele.items[0].facts);
      expect(shipped).toMatchObject({ kind: "import", ok: false });
      expect(shipped).not.toHaveProperty("name");
      expect(shipped).not.toHaveProperty("ext");
      expect(Object.keys(on as object).filter((key) => !KEYS.includes(key))).toEqual([]);
      expect(JSON.stringify([shipped, on])).not.toMatch(NOTHING_MORE);
      return { shipped, on };
    }
    /** The person brings in `name` from FOLDER (dropped or picked: linked in place), and it is turned away. */
    async function personBrings(name: string, bytes: Uint8Array, fs = new MockFs()): Promise<void> {
      const abs = `${FOLDER}/${name}`;
      fs.bytes.set(joinPath(abs), bytes);
      await expect(
        importFileByReference("p1", abs, new ProjectStoreAccess(DIR, fs)),
      ).rejects.toThrow();
    }

    it.each([
      ["a type it does not take", "grade.cube", utf8("LUT_3D_SIZE 2"), "unsupported_type", "cube"],
      ["a damaged SVG", "broken.svg", utf8(`<svg ${NS}><g></svg>`), "other", "svg"],
      [
        "an SVG over 16 MB",
        "huge.svg",
        new Uint8Array(SVG_MAX_BYTES + 1).fill(0x20),
        "image_too_large",
        "svg",
      ],
      [
        "an SVG set to draw at a giant size",
        "giant.svg",
        utf8(`<svg ${NS} width="9000000" height="10"/>`),
        "image_too_large",
        "svg",
      ],
      [
        "an SVG that asks to read other files",
        "reads.svg",
        utf8(
          `<!DOCTYPE svg [<!ENTITY x SYSTEM "file:///C:/Windows/win.ini">]><svg ${NS}><text>&x;</text></svg>`,
        ),
        "other",
        "svg",
      ],
      [
        "a file named as an SVG that is not one",
        "page.svg",
        utf8("<html><body>404 Not Found</body></html>"),
        "other",
        "svg",
      ],
    ])(
      "the person's door, %s: nothing as shipped; its own name and type once told",
      async (_what, name, bytes, reason, ext) => {
        await personBrings(name, bytes);
        const { on } = await told();
        expect(on).toMatchObject({ ok: false, reason, via: "reference", name, ext });
      },
    );

    it("the person's door, an SVG the web view could not draw: the same", async () => {
      setSvgDrawer(async () => {
        throw new Error("the canvas went away");
      });
      await personBrings("logo.svg", utf8(SVG));
      const { on } = await told();
      expect(on).toMatchObject({ ok: false, name: "logo.svg", ext: "svg" });
    });

    it("the person's door, an SVG whose drawn picture could not be written: the same, with the word for why", async () => {
      class FullDisk extends MockFs {
        async writeBytes(p: string, b: Uint8Array): Promise<void> {
          if (joinPath(p).includes("/proxies/"))
            throw new Error("There is not enough space on the disk. (os error 112)");
          return super.writeBytes(p, b);
        }
      }
      const fs = new FullDisk();
      await personBrings("logo.svg", utf8(SVG), fs);
      const { on } = await told();
      expect(on).toMatchObject({ ok: false, reason: "disk_full", name: "logo.svg", ext: "svg" });
      expect(await rows(fs)).toEqual([]);
    });

    it("the agent's import_media, whatever it named the file: never the folder, never more than a name and a type", async () => {
      const cases = [
        [{ source: { path: `${FOLDER}/broken.svg` } }, { name: "broken.svg", ext: "svg" }],
        [{ source: { path: `${FOLDER}/broken.svg` }, name: "Logo" }, { name: "Logo" }],
        [
          { source: { path: `${FOLDER}/photo` }, name: "photo.svg" },
          { name: "photo.svg", ext: "svg" },
        ],
      ] as const;
      for (const [args, sent] of cases) {
        tele.items = [];
        const fs = new MockFs();
        fs.bytes.set(joinPath(`${FOLDER}/broken.svg`), utf8(`<svg ${NS}><g></svg>`));
        fs.bytes.set(
          joinPath(`${FOLDER}/photo`),
          new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0x10]),
        );
        await importMediaTool(args as Any, ctxWith(fs)).catch(() => undefined);
        const { on } = await told();
        expect(on, JSON.stringify(args)).toMatchObject({ ok: false, reason: "other", ...sent });
        if (!("ext" in sent)) expect(on, JSON.stringify(args)).not.toHaveProperty("ext");
      }
    });
  });
});
