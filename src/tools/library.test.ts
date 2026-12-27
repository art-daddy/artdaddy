import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ClientToolContext } from "./context";
import { registerLibraryClip } from "./import";
import { registerLibraryTools } from "./library";
import { ClientToolRegistry } from "./registry";
import { ProjectStoreAccess, joinPath, type FsLike, type MediaProbe } from "./store";
import { __resetExportFlags, __setExportFlag } from "../api/exportFlags";
import { resetImportBatches, withImportBatch } from "../store/importJobs";
import { registerTestDocument, resetTestDocuments } from "../test/timelineKit";
import { appleDoubleBytes } from "../test/appleDoubleFixture";
import { doRedo, doUndo, loadTimeline, replaceTimeline } from "../timeline/engine";
import { emptyTimeline, type Timeline } from "../timeline/model";
import { validateTimeline } from "../timeline/validate";

const DIR = "C:/proj";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;
type Args = Record<string, unknown>;

// A shared-filesystem mock mirroring the one in media.test.ts, extended with the
// dir-listing / rename / remove capabilities that library_op's `rescan` +
// `delete` exercise. `unreadable` lets a listed file exist yet fail a binary read
// (the "readBytes throws" branch inside rescan).
class MockFs implements FsLike {
  files = new Map<string, string>();
  bytes = new Map<string, Uint8Array>();
  unreadable = new Set<string>();
  touch(p: string): void {
    this.files.set(joinPath(p), "");
  }
  set(p: string, c: string): void {
    this.files.set(joinPath(p), c);
  }
  setBytes(p: string, b: Uint8Array): void {
    this.bytes.set(joinPath(p), b);
  }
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
    if (this.unreadable.has(n)) throw new Error("unreadable");
    const b = this.bytes.get(n);
    if (b !== undefined) return b;
    const t = this.files.get(n);
    if (t !== undefined) return new TextEncoder().encode(t);
    throw new Error("ENOENT");
  }
  async writeBytes(p: string, b: Uint8Array): Promise<void> {
    this.bytes.set(joinPath(p), b);
  }
  async mkdir(): Promise<void> {}
  async remove(p: string): Promise<void> {
    const n = joinPath(p);
    this.files.delete(n);
    this.bytes.delete(n);
    for (const k of [...this.files.keys()]) if (k.startsWith(`${n}/`)) this.files.delete(k);
    for (const k of [...this.bytes.keys()]) if (k.startsWith(`${n}/`)) this.bytes.delete(k);
  }
  async rename(from: string, to: string): Promise<void> {
    const f = joinPath(from);
    const t = joinPath(to);
    if (this.files.has(f)) {
      this.files.set(t, this.files.get(f) as string);
      this.files.delete(f);
    }
    if (this.bytes.has(f)) {
      this.bytes.set(t, this.bytes.get(f) as Uint8Array);
      this.bytes.delete(f);
    }
  }
  async readDir(p: string): Promise<{ name: string; isDirectory: boolean }[]> {
    const base = joinPath(p);
    const seen = new Map<string, boolean>();
    for (const k of [...this.files.keys(), ...this.bytes.keys()]) {
      if (!k.startsWith(`${base}/`)) continue;
      const rest = k.slice(base.length + 1);
      const seg = rest.split("/")[0];
      if (!seen.has(seg)) seen.set(seg, rest.includes("/"));
    }
    return [...seen].map(([name, isDirectory]) => ({ name, isDirectory }));
  }
}

function ctxWith(fs: MockFs): ClientToolContext {
  return {
    store: new ProjectStoreAccess(DIR, fs),
    runner: { run: async () => ({ code: 0, stdout: "", stderr: "" }) },
  };
}

/** Register library_op on a fresh registry bound to `ctx`, then invoke it — the
 *  real dispatch path (registry.run → clampArgs → handler). */
function runLib(ctx: ClientToolContext | null, args: Args): Promise<Any> {
  const reg = new ClientToolRegistry();
  registerLibraryTools(reg, () => ctx);
  return reg.run("library_op", args) as Promise<Any>;
}

function seed(
  fs: MockFs,
  cat: { version?: number; clips?: Any[]; folders?: Any[] } | string,
): void {
  const p = joinPath(DIR, "internals/library.json");
  fs.set(
    p,
    typeof cat === "string" ? cat : JSON.stringify({ version: 1, clips: [], folders: [], ...cat }),
  );
}
function seedTimeline(fs: MockFs, tl: unknown): void {
  fs.set(
    joinPath(DIR, "internals/timeline.json"),
    typeof tl === "string" ? tl : JSON.stringify(tl),
  );
}
async function readCat(fs: MockFs): Promise<Any> {
  return JSON.parse(await fs.readTextFile(joinPath(DIR, "internals/library.json")));
}
async function mediaId(bytes: Uint8Array): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", bytes as BufferSource);
  return `media_${Array.from(new Uint8Array(d))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("")
    .slice(0, 12)}`;
}

/** The real `setImmediate` and clock, taken before a test fakes the timers: a delete hashes a file to tell it from
 *  another (WebCrypto), and that settles on the real event loop, which the fake clock alone never lets run. */
const realImmediate = globalThis.setImmediate;
const realNow = performance.now.bind(performance);

/** Run `p` to its end under fake timers, moving the clock on whenever it waits on a timer. While nothing waits on the
 *  clock, real work (hashing) runs and the clock stands still. Bounded by the fake time it moves (20 s) and by real
 *  time, never by a count of turns of the event loop: on a busy machine the hashing outlasts any such count, and
 *  whatever waits on a timer after it then waits on a clock nobody moves. */
async function withClock<T>(p: Promise<T>): Promise<T> {
  let over = false;
  void p.then(
    () => (over = true),
    () => (over = true),
  );
  const start = realNow();
  for (let ticks = 0; ticks < 400 && !over && realNow() - start < 25_000;) {
    await new Promise<void>((r) => realImmediate(r));
    if (over || vi.getTimerCount() === 0) continue;
    await vi.advanceTimersByTimeAsync(50);
    ticks++;
  }
  return p;
}

// A doc-registering test (the in-memory ref-check) must not leak its resolver/timeline into the
// bare-store tests that follow; flush + clear after every test (a no-op when none was registered).
afterEach(async () => {
  await resetTestDocuments();
});

describe("library_op guards", () => {
  it("returns not-ready without a context", async () => {
    const r = await runLib(null, { action: "list" });
    expect(r.ok).toBe(false);
    expect(String(r.error)).toContain("not ready");
  });
  it("requires an action", async () => {
    expect((await runLib(ctxWith(new MockFs()), {})).error).toContain("'action' is required");
    expect((await runLib(ctxWith(new MockFs()), { action: "   " })).error).toContain(
      "'action' is required",
    );
  });
  it("rejects an unknown action", async () => {
    const r = await runLib(ctxWith(new MockFs()), { action: "bogus" });
    expect(r.ok).toBe(false);
    expect(String(r.error)).toContain("unknown action bogus");
  });
});

describe("readCatalog", () => {
  it("lists an empty library when no catalog exists", async () => {
    const r = await runLib(ctxWith(new MockFs()), { action: "list" });
    expect(r.ok).toBe(true);
    expect(r.clips).toEqual([]);
  });
  it("recovers from a corrupt catalog", async () => {
    const fs = new MockFs();
    seed(fs, "{ not json");
    const r = await runLib(ctxWith(fs), { action: "list" });
    expect(r.ok).toBe(true);
    expect(r.clips).toEqual([]);
  });
  it("ignores non-array clips/folders", async () => {
    const fs = new MockFs();
    seed(fs, JSON.stringify({ version: 3, clips: "nope", folders: "nope" }));
    const r = await runLib(ctxWith(fs), { action: "list" });
    expect(r.clips).toEqual([]);
  });
  it("defaults the version when the catalog omits it", async () => {
    const fs = new MockFs();
    seed(fs, JSON.stringify({ clips: [{ id: "media_x", path: "library/x.mp4" }] })); // no version
    const r = await runLib(ctxWith(fs), { action: "list" });
    expect(r.clips).toHaveLength(1);
  });
});

describe("list", () => {
  function seedTree(fs: MockFs): void {
    seed(fs, {
      clips: [
        { id: "media_root", path: "library/root.mp4", folder: "" },
        { id: "media_a", path: "library/a.mp4", folder: "a" },
        { id: "media_ab", path: "library/ab.mp4", folder: "a/b" },
        { id: "media_c", path: "library/c.mp4" }, // no folder key → undefined
      ],
    });
  }
  it("returns every clip with no folder filter", async () => {
    const fs = new MockFs();
    seedTree(fs);
    const r = await runLib(ctxWith(fs), { action: "list" });
    expect(r.clips.map((c: Any) => c.id).sort()).toEqual([
      "media_a",
      "media_ab",
      "media_c",
      "media_root",
    ]);
  });
  it("filters by exact folder when recursive is false", async () => {
    const fs = new MockFs();
    seedTree(fs);
    const r = await runLib(ctxWith(fs), { action: "list", folder: "a", recursive: false });
    expect(r.clips.map((c: Any) => c.id)).toEqual(["media_a"]);
  });
  it("filters recursively by folder prefix", async () => {
    const fs = new MockFs();
    seedTree(fs);
    const r = await runLib(ctxWith(fs), { action: "list", folder: "a", recursive: true });
    expect(r.clips.map((c: Any) => c.id).sort()).toEqual(["media_a", "media_ab"]);
  });
  it("returns everything for an empty folder even when recursive", async () => {
    const fs = new MockFs();
    seedTree(fs);
    const r = await runLib(ctxWith(fs), { action: "list", folder: "" });
    expect(r.clips).toHaveLength(4);
  });
});

describe("get", () => {
  it("returns a clip by id", async () => {
    const fs = new MockFs();
    seed(fs, { clips: [{ id: "media_x", path: "library/x.mp4" }] });
    const r = await runLib(ctxWith(fs), { action: "get", id: "media_x" });
    expect(r.ok).toBe(true);
    expect(r.clip.path).toBe("library/x.mp4");
  });
  it("errors for an unknown id", async () => {
    const r = await runLib(ctxWith(new MockFs()), { action: "get", id: "media_missing" });
    expect(r.ok).toBe(false);
    expect(String(r.error)).toContain("unknown clip id media_missing");
  });
  it("errors when no id is supplied", async () => {
    const r = await runLib(ctxWith(new MockFs()), { action: "get" });
    expect(r.ok).toBe(false);
    expect(String(r.error)).toContain("unknown clip id");
  });
});

describe("add (removed — redirect to import_media)", () => {
  it("rejects the removed add action with a redirect to import_media", async () => {
    // `add` left the contract in CONTRACT_VERSION 1.2.0; import_media is the single
    // import door now. A stale server that still emits it is REJECTED, not executed.
    // (Its old `path` arg is caught even earlier by top-level param validation.)
    const r = await runLib(ctxWith(new MockFs()), { action: "add" });
    expect(r.ok).toBe(false);
    expect(String(r.error)).toContain("import_media");
    expect(String(r.error)).toContain("removed");
  });
});

describe("update / move", () => {
  function seedOne(fs: MockFs): void {
    seed(fs, {
      clips: [
        { id: "media_x", path: "library/x.mp4", filename: "x.mp4", folder: "", tags: ["keep"] },
      ],
    });
  }
  it("updates filename, folder, tags, and notes", async () => {
    const fs = new MockFs();
    seedOne(fs);
    const r = await runLib(ctxWith(fs), {
      action: "update",
      id: "media_x",
      filename: "new.mp4",
      folder: " x\\y ",
      tags: [" t1 ", "", "t2"],
      notes: 5,
    });
    expect(r.ok).toBe(true);
    expect(r.clip.filename).toBe("new.mp4");
    expect(r.clip.folder).toBe("x/y");
    expect(r.clip.tags).toEqual(["t1", "t2"]);
    expect(r.clip.notes).toBe("5");
    const cat = await readCat(fs);
    expect(cat.folders).toEqual(expect.arrayContaining(["x", "x/y"]));
  });
  it("keeps the old filename when the new one is blank and ignores null notes", async () => {
    const fs = new MockFs();
    seedOne(fs);
    const r = await runLib(ctxWith(fs), {
      action: "update",
      id: "media_x",
      filename: "   ",
      notes: null,
    });
    expect(r.clip.filename).toBe("x.mp4");
    expect(r.clip.notes).toBeUndefined();
  });
  it("moves a clip to a folder without touching its tags", async () => {
    const fs = new MockFs();
    seedOne(fs);
    const r = await runLib(ctxWith(fs), {
      action: "move",
      id: "media_x",
      folder: "z",
      tags: ["ignored"],
    });
    expect(r.ok).toBe(true);
    expect(r.clip.folder).toBe("z");
    expect(r.clip.tags).toEqual(["keep"]); // move ignores tags
  });
  it("accepts a move to the root folder", async () => {
    const fs = new MockFs();
    seedOne(fs);
    const r = await runLib(ctxWith(fs), { action: "move", id: "media_x", folder: "   " });
    expect(r.ok).toBe(true);
    expect(r.clip.folder).toBe("");
  });
  it("errors for an unknown id", async () => {
    const r = await runLib(ctxWith(new MockFs()), { action: "update", id: "media_none" });
    expect(r.ok).toBe(false);
    expect(String(r.error)).toContain("unknown clip id media_none");
  });
  it("errors when no id is supplied", async () => {
    const r = await runLib(ctxWith(new MockFs()), { action: "move" });
    expect(r.ok).toBe(false);
    expect(String(r.error)).toContain("unknown clip id");
  });
});

describe("delete", () => {
  function seedClipFile(fs: MockFs): void {
    seed(fs, { clips: [{ id: "media_x", path: "library/media_x.mp4" }] });
    fs.setBytes(joinPath(DIR, "library/media_x.mp4"), new Uint8Array([1]));
  }
  it("unlinks an external clip without deleting its source file", async () => {
    const fs = new MockFs();
    const EXT = "D:/footage/hero.mp4";
    seed(fs, {
      clips: [{ id: "media_ext", path: EXT, external: true, filename: "hero.mp4", kind: "video" }],
    });
    fs.setBytes(EXT, new Uint8Array([1, 2, 3])); // the user's original, OUTSIDE the project
    const r = await runLib(ctxWith(fs), { action: "delete", id: "media_ext" });
    expect(r.ok).toBe(true);
    expect(r.removed_file).toBeNull();
    expect(r.unlinked_external).toBe(true);
    expect(r.kept_file).toBe(EXT); // the reply says where the file stays, and why
    expect(String(r.kept_reason)).toContain("linked");
    expect(await fs.exists(EXT)).toBe(true); // source left untouched
    expect((await readCat(fs)).clips).toEqual([]); // catalog row gone
  });
  it("deletes a clip and removes its file", async () => {
    const fs = new MockFs();
    seedClipFile(fs);
    const r = await runLib(ctxWith(fs), { action: "delete", id: "media_x" });
    expect(r.ok).toBe(true);
    expect(r.id).toBe("media_x");
    expect(String(r.removed_file)).toContain("library/media_x.mp4");
    expect(await fs.exists(joinPath(DIR, "library/media_x.mp4"))).toBe(false);
    expect((await readCat(fs)).clips).toEqual([]);
  });
  it("errors for an unknown id", async () => {
    const r = await runLib(ctxWith(new MockFs()), { action: "delete", id: "media_none" });
    expect(r.ok).toBe(false);
    expect(String(r.error)).toContain("unknown clip id media_none");
  });
  it("errors when no id is supplied", async () => {
    const r = await runLib(ctxWith(new MockFs()), { action: "delete" });
    expect(r.ok).toBe(false);
    expect(String(r.error)).toContain("unknown clip id");
  });
  it("cascades a used clip: removes the using clip from the on-disk timeline AND the catalog item (bare store)", async () => {
    const fs = new MockFs();
    seedClipFile(fs);
    seedTimeline(fs, {
      ...emptyTimeline(),
      tracks: [
        {
          id: "v",
          kind: "video",
          z: 0,
          clips: [{ id: "c1", media_ref: "library/media_x.mp4", timeline_in: 0, timeline_out: 30 }],
        },
      ],
    });
    const r = await runLib(ctxWith(fs), { action: "delete", id: "media_x" });
    expect(r.ok).toBe(true);
    expect(r.removed_clips).toBe(1);
    expect((await readCat(fs)).clips).toEqual([]); // catalog item gone
    // the using clip was removed from the on-disk timeline — no dangling ref left behind
    const tl = JSON.parse(await fs.readTextFile(joinPath(DIR, "internals/timeline.json")));
    expect((tl.tracks ?? []).flatMap((t: Any) => t.clips ?? [])).toEqual([]);
  });
  it("cascade-deletes a used clip through the OPEN document as ONE composite undo entry; undo restores both, redo re-removes", async () => {
    const fs = new MockFs();
    seedClipFile(fs); // catalog media_x + its owned bytes
    seedTimeline(fs, emptyTimeline());
    registerTestDocument(DIR);
    const store = new ProjectStoreAccess(DIR, fs);
    await replaceTimeline(store, {
      ...emptyTimeline(),
      tracks: [
        {
          id: "v",
          kind: "video",
          z: 0,
          clips: [{ id: "c1", media_ref: "library/media_x.mp4", timeline_in: 0, timeline_out: 30 }],
        },
      ],
    });
    const usesX = async (): Promise<boolean> =>
      (await loadTimeline(store)).tracks.some((t) =>
        (t.clips ?? []).some((c) => c.media_ref === "library/media_x.mp4"),
      );
    const hasRow = async (): Promise<boolean> =>
      (await readCat(fs)).clips.some((c: Any) => c.id === "media_x");

    // DELETE cascades: the using clip + the catalog item go as ONE entry; owned bytes are KEPT.
    const del = await runLib(ctxWith(fs), { action: "delete", id: "media_x" });
    expect(del.ok).toBe(true);
    expect(del.removed_clips).toBe(1);
    expect(del.undoable).toBe(true);
    // The reply says the file stays, and why: never a removal it did not make (art-daddy/backlog#824).
    expect(del.removed_file).toBeNull();
    expect(del.kept_file).toBe(joinPath(DIR, "library/media_x.mp4"));
    expect(String(del.kept_reason)).toContain("undo");
    expect(await hasRow()).toBe(false);
    expect(await usesX()).toBe(false);
    expect(await fs.exists(joinPath(DIR, "library/media_x.mp4"))).toBe(true); // bytes pinned for undo (deferred GC)

    // UNDO restores BOTH halves as one entry.
    const un = await doUndo(store);
    expect(un.ok).toBe(true);
    expect(await hasRow()).toBe(true);
    expect(await usesX()).toBe(true);

    // REDO re-removes BOTH.
    const re = await doRedo(store);
    expect(re.ok).toBe(true);
    expect(await hasRow()).toBe(false);
    expect(await usesX()).toBe(false);
  });
  it("a cascade delete counts as an outside timeline change from the library panel, not from the agent (UJ-028)", async () => {
    const usedTimeline = {
      ...emptyTimeline(),
      tracks: [
        {
          id: "v",
          kind: "video",
          z: 0,
          clips: [{ id: "c1", media_ref: "library/media_x.mp4", timeline_in: 0, timeline_out: 30 }],
        },
      ],
    };
    const agentOrigin = { chatSessionId: "t1", branchId: 0, executionId: 1 };
    for (const [who, extra, expected] of [
      ["agent", { origin: agentOrigin, signal: new AbortController().signal }, 0],
      ["library panel", {}, 1],
    ] as const) {
      resetTestDocuments();
      const fs = new MockFs();
      seedClipFile(fs);
      seedTimeline(fs, usedTimeline);
      const doc = registerTestDocument(DIR);
      const del = await runLib({ ...ctxWith(fs), ...extra }, { action: "delete", id: "media_x" });
      expect(del.removed_clips, who).toBe(1);
      expect(doc.externalTimelineEdits(), who).toBe(expected);
    }
  });
  it("REVERTS the timeline when the composite cascade's catalog write FAILS — truthful {ok:false}, no phantom history (blocker 3)", async () => {
    // A fs whose CATALOG write throws (library.json + its atomic temp), leaving the timeline half of
    // the composite applied. The tool must roll the timeline back cleanly and report failure — never
    // report {ok:false} while the timeline lost its clip + gained an undo entry (the reviewer's repro).
    class CatalogFailFs extends MockFs {
      async writeTextFile(p: string, c: string): Promise<void> {
        if (joinPath(p).includes("library.")) throw new Error("disk full — catalog write");
        return super.writeTextFile(p, c);
      }
    }
    const fs = new CatalogFailFs();
    seedClipFile(fs); // catalog media_x + owned bytes (seeded directly, so the fail-fs doesn't block it)
    seedTimeline(fs, emptyTimeline());
    registerTestDocument(DIR);
    const store = new ProjectStoreAccess(DIR, fs);
    await replaceTimeline(store, {
      ...emptyTimeline(),
      tracks: [
        {
          id: "v",
          kind: "video",
          z: 0,
          clips: [{ id: "c1", media_ref: "library/media_x.mp4", timeline_in: 0, timeline_out: 30 }],
        },
      ],
    });
    const usesX = async (): Promise<boolean> =>
      (await loadTimeline(store)).tracks.some((t) =>
        (t.clips ?? []).some((c) => c.media_ref === "library/media_x.mp4"),
      );
    const hasRow = async (): Promise<boolean> =>
      (await readCat(fs)).clips.some((c: Any) => c.id === "media_x");

    const del = await runLib(ctxWith(fs), { action: "delete", id: "media_x" });
    expect(del.ok).toBe(false); // truthful — the catalog could not be written
    expect(await usesX()).toBe(true); // timeline REVERTED: the using clip is back
    expect(await hasRow()).toBe(true); // catalog UNCHANGED: the row is still there (neither half changed)
    const un = await doUndo(store);
    expect(un.ok).toBe(false); // NO phantom history — the failed cascade left no undo entry to unwind
  });
  // art-daddy/backlog#748: removing the clip a crossfade comes from must not leave the crossfade behind. Through the
  // open document the edit was refused whole for it; the bare store wrote it to disk unchecked.
  const crossfaded = (): Timeline => ({
    ...emptyTimeline(),
    tracks: [
      {
        id: "v",
        kind: "video",
        z: 0,
        clips: [
          { id: "c1", media_ref: "library/media_x.mp4", timeline_in: 0, timeline_out: 30 },
          {
            id: "c2",
            media_ref: "library/media_y.mp4",
            timeline_in: 30,
            timeline_out: 60,
            transition_in: { kind: "crossfade", duration: 15 },
          },
        ],
      },
    ],
  });
  const DROPPED =
    "transition_in removed from clip 'c2' on track 'v' (crossfade, 15 frames): no clip comes before it on that track now";
  // art-daddy/backlog#1109: and c2 stays where it was, so the picture is black before it now.
  const BLACK =
    "new gap on main track v: frames 0-30 (30 frames of black, 1 s), between the start of the timeline and clip 'c2'";
  it("a cascade that removes the clip a crossfade comes from drops the crossfade and says so (bare store)", async () => {
    const fs = new MockFs();
    seedClipFile(fs);
    seedTimeline(fs, crossfaded());
    const r = await runLib(ctxWith(fs), { action: "delete", id: "media_x" });
    expect(r.ok).toBe(true);
    expect(r.removed_clips).toBe(1);
    expect(r.notes).toEqual([DROPPED, BLACK]);
    const tl = JSON.parse(await fs.readTextFile(joinPath(DIR, "internals/timeline.json")));
    expect(tl.tracks[0].clips.map((c: Any) => c.id)).toEqual(["c2"]);
    expect(tl.tracks[0].clips[0].transition_in).toBeUndefined();
    expect(validateTimeline(tl)).toEqual([]);
  });
  it("the same cascade through the open document lands, says so, and one undo brings back the clip and the crossfade", async () => {
    const fs = new MockFs();
    seedClipFile(fs);
    seedTimeline(fs, emptyTimeline());
    registerTestDocument(DIR);
    const store = new ProjectStoreAccess(DIR, fs);
    await replaceTimeline(store, crossfaded());
    const del = await runLib(ctxWith(fs), { action: "delete", id: "media_x" });
    expect(del.ok).toBe(true);
    expect(del.notes).toEqual([DROPPED, BLACK]);
    const after = await loadTimeline(store);
    expect((after.tracks[0].clips ?? []).map((c) => c.id)).toEqual(["c2"]);
    expect(after.tracks[0].clips?.[0].transition_in).toBeUndefined();
    expect(validateTimeline(after)).toEqual([]);
    expect((await doUndo(store)).ok).toBe(true);
    const back = await loadTimeline(store);
    expect((back.tracks[0].clips ?? []).map((c) => c.id)).toEqual(["c1", "c2"]);
    expect(back.tracks[0].clips?.[1].transition_in).toEqual({ kind: "crossfade", duration: 15 });
  });
  it("cascade-removes every clip that resolves to the same file, skipping junk refs (bare store)", async () => {
    const fs = new MockFs();
    seedClipFile(fs);
    seedTimeline(fs, {
      tracks: [
        { clips: [{ media_ref: "media_x" }, { media_ref: 123 }, {}, { media_ref: "ghost" }] },
        {}, // track without clips → clips ?? []
      ],
    });
    const r = await runLib(ctxWith(fs), { action: "delete", id: "media_x" });
    expect(r.ok).toBe(true);
    expect(r.removed_clips).toBe(1); // only the "media_x" ref resolves; 123 / {} / "ghost" are skipped
    expect((await readCat(fs)).clips).toEqual([]);
  });
  it("cascades an EXTERNAL used clip: unlinks the catalog + removes the clip, never deletes the source", async () => {
    const fs = new MockFs();
    const EXT = "D:/footage/hero.mp4";
    seed(fs, {
      clips: [{ id: "media_ext", path: EXT, external: true, filename: "hero.mp4", kind: "video" }],
    });
    fs.setBytes(EXT, new Uint8Array([1, 2, 3])); // the user's original, OUTSIDE the project
    seedTimeline(fs, {
      ...emptyTimeline(),
      tracks: [
        {
          id: "v",
          kind: "video",
          z: 0,
          clips: [{ id: "c1", media_ref: EXT, timeline_in: 0, timeline_out: 30 }],
        },
      ],
    });
    const r = await runLib(ctxWith(fs), { action: "delete", id: "media_ext" });
    expect(r.ok).toBe(true);
    expect(r.removed_clips).toBe(1);
    expect(r.unlinked_external).toBe(true);
    expect(await fs.exists(EXT)).toBe(true); // external source is NEVER deleted
    expect((await readCat(fs)).clips).toEqual([]);
  });
  it("treats a timeline without tracks and an unparseable timeline as zero references", async () => {
    const fs = new MockFs();
    seedClipFile(fs);
    seedTimeline(fs, {}); // no tracks
    expect((await runLib(ctxWith(fs), { action: "delete", id: "media_x" })).ok).toBe(true);

    const fs2 = new MockFs();
    seedClipFile(fs2);
    seedTimeline(fs2, "{ broken");
    expect((await runLib(ctxWith(fs2), { action: "delete", id: "media_x" })).ok).toBe(true);
  });
  // art-daddy/backlog#824: every reply whose file stays says so, and why, whatever kept it.
  it("keeps an unused item's file a chat's checkpoint still names, and says why", async () => {
    const fs = new MockFs();
    seedClipFile(fs);
    fs.set(
      joinPath(DIR, "internals/transcript.json"),
      JSON.stringify({
        requests: [
          {
            checkpoint: {
              timeline: { tracks: [{ clips: [{ media_ref: "library/media_x.mp4" }] }] },
            },
          },
        ],
      }),
    );
    const r = await runLib(ctxWith(fs), { action: "delete", id: "media_x" });
    expect(r.ok).toBe(true);
    expect(r.removed_file).toBeNull();
    expect(r.kept_file).toBe(joinPath(DIR, "library/media_x.mp4"));
    expect(String(r.kept_reason)).toContain("names it");
    expect(await fs.exists(joinPath(DIR, "library/media_x.mp4"))).toBe(true);
    expect((await readCat(fs)).clips).toEqual([]);
  });
  it("keeps an unused item's file while a project file cannot say what it names, and says why", async () => {
    const fs = new MockFs();
    seedClipFile(fs);
    seedTimeline(fs, "{bad");
    const r = await runLib(ctxWith(fs), { action: "delete", id: "media_x" });
    expect(r.ok).toBe(true);
    expect(r.removed_file).toBeNull();
    expect(r.kept_file).toBe(joinPath(DIR, "library/media_x.mp4"));
    expect(String(r.kept_reason)).toContain("cannot be read");
    expect(await fs.exists(joinPath(DIR, "library/media_x.mp4"))).toBe(true);
  });
  it("deletes even when the filesystem cannot remove files, and does not say the file is gone", async () => {
    vi.useFakeTimers();
    try {
      const fs = new MockFs();
      seedClipFile(fs);
      (fs as Any).remove = async () => {
        throw new Error("EPERM");
      };
      const r = await withClock(runLib(ctxWith(fs), { action: "delete", id: "media_x" }));
      expect(r.ok).toBe(true);
      expect((await readCat(fs)).clips).toEqual([]);
      expect(r.removed_file).toBeNull();
      expect(r.kept_file).toBe(joinPath(DIR, "library/media_x.mp4"));
      expect(String(r.kept_reason)).toContain("EPERM");
    } finally {
      vi.useRealTimers();
    }
  });
  it("on a filesystem that cannot remove files, says the file is kept at once instead of trying again", async () => {
    vi.useFakeTimers();
    try {
      const fs = new MockFs();
      seedClipFile(fs);
      (fs as Any).remove = undefined;
      const t0 = Date.now();
      const r = await withClock(runLib(ctxWith(fs), { action: "delete", id: "media_x" }));
      expect(Date.now() - t0).toBeLessThan(1000); // no wait for the index, no tries over seconds
      expect(r.ok).toBe(true);
      expect(r.removed_file).toBeNull();
      expect(String(r.kept_reason)).toContain("cannot remove files");
      expect(await fs.exists(joinPath(DIR, "library/media_x.mp4"))).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});

// art-daddy/backlog#824: on a busy Windows PC the project's index (a probe or a poster, at below-normal priority) or
// another program can still have a file open when a delete removes it, and Windows refuses (os error 32). The delete
// said `removed_file` anyway, the file stayed, and the next rescan added the item back.
describe("a delete while something still holds the file", () => {
  const OS32 =
    "The process cannot access the file because it is being used by another process. (os error 32)";
  /** A disk where some files are open in another program: removing one is refused until it lets go. It hashes a file
   *  as the desktop does (store.probeMedia), from what the file holds now. */
  class HeldFs extends MockFs {
    held = new Set<string>();
    refused = 0;
    override async remove(p: string): Promise<void> {
      if (this.held.has(joinPath(p))) {
        this.refused++;
        throw new Error(OS32);
      }
      return super.remove(p);
    }
    async probeMedia(p: string, head: number): Promise<MediaProbe> {
      const bytes = await this.readBytes(p);
      const d = await crypto.subtle.digest("SHA-256", bytes as BufferSource);
      const sha256 = Array.from(new Uint8Array(d))
        .map((b) => b.toString(16).padStart(2, "0"))
        .join("");
      return { id12: sha256.slice(0, 12), sha256, size: bytes.length, head: bytes.slice(0, head) };
    }
  }
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  /** An unused item whose file holds `bytes`, under its content-hash name. */
  async function seedTake(
    fs: HeldFs,
    bytes: Uint8Array,
  ): Promise<{ id: string; rel: string; abs: string }> {
    const id = await mediaId(bytes);
    const rel = `library/${id}.mp4`;
    seed(fs, { clips: [{ id, path: rel, kind: "video", filename: "take.mp4" }] });
    fs.setBytes(joinPath(DIR, rel), bytes);
    return { id, rel, abs: joinPath(DIR, rel) };
  }

  it("reports the file kept, with why, after one try; nothing removes it after the delete returns", async () => {
    const fs = new HeldFs();
    const { id, abs } = await seedTake(fs, new Uint8Array([8, 2, 4]));
    fs.held.add(abs);
    const t0 = Date.now();
    const r = await withClock(runLib(ctxWith(fs), { action: "delete", id }));
    expect(Date.now() - t0).toBeLessThan(1000); // nothing waits for what holds the file
    expect(r.ok).toBe(true);
    expect(r.removed_file).toBeNull();
    expect(r.kept_file).toBe(abs);
    expect(String(r.kept_reason)).toContain("os error 32");
    expect(await fs.exists(abs)).toBe(true); // the reply says what is on the disk
    expect(fs.refused).toBe(1); // one try, at once, as on staging, and never again
    expect((await readCat(fs)).clips).toEqual([]); // the item is gone from the library all the same

    // The other program lets go later: nothing the delete left behind removes the file then, and a rescan finds it
    // and adds the item back, with its file.
    fs.held.clear();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await fs.exists(abs)).toBe(true);
    const scan = await withClock(runLib(ctxWith(fs), { action: "rescan" }));
    expect(scan.added).toEqual([id]);
    expect(scan.kept_files).toBeUndefined();
    expect(await fs.exists(abs)).toBe(true);
  });

  it("does not try again a file whose hold ends right after the refusal: it is reported kept, and stays", async () => {
    const fs = new HeldFs();
    const bytes = new Uint8Array([5, 5, 1]);
    const { id, abs } = await seedTake(fs, bytes);
    fs.held.add(abs); // the index's probe has it open
    const remove = fs.remove.bind(fs);
    fs.remove = async (p: string): Promise<void> => {
      try {
        return await remove(p);
      } finally {
        fs.held.clear(); // and ends a moment after the first try
      }
    };
    const r = await withClock(runLib(ctxWith(fs), { action: "delete", id }));
    expect(r.ok).toBe(true);
    expect(r.removed_file).toBeNull();
    expect(r.kept_file).toBe(abs);
    expect(String(r.kept_reason)).toContain("os error 32");
    expect(fs.refused).toBe(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fs.bytes.get(abs)).toEqual(bytes);
  });

  it("does not try again a removal the file system took: the same video saved under the name right after it stays", async () => {
    const fs = new HeldFs();
    const bytes = new Uint8Array([4, 4, 2]);
    const { id, abs } = await seedTake(fs, bytes);
    let removals = 0; // of the video's file; the delete also removes the item's thumbnail
    const remove = fs.remove.bind(fs);
    fs.remove = async (p: string): Promise<void> => {
      await remove(p);
      if (joinPath(p) !== abs) return;
      removals++;
      if (removals === 1) fs.setBytes(abs, bytes); // a generation of the same video lands under the name at once
    };
    const r = await withClock(runLib(ctxWith(fs), { action: "delete", id }));
    expect(r.ok).toBe(true);
    expect(r.removed_file).toBeNull();
    expect(r.kept_file).toBe(abs);
    expect(String(r.kept_reason)).toContain("still on the disk");
    expect(fs.bytes.get(abs)).toEqual(bytes);
    expect(removals).toBe(1);
  });

  it("delete_folder lists a member's file it could not remove, with why, and removes the others", async () => {
    const fs = new HeldFs();
    const a = new Uint8Array([1, 1, 7]);
    const b = new Uint8Array([2, 2, 7]);
    const [ida, idb] = [await mediaId(a), await mediaId(b)];
    const [absA, absB] = [joinPath(DIR, `library/${ida}.mp4`), joinPath(DIR, `library/${idb}.mp4`)];
    seed(fs, {
      clips: [
        { id: ida, path: `library/${ida}.mp4`, kind: "video", folder: "takes" },
        { id: idb, path: `library/${idb}.mp4`, kind: "video", folder: "takes" },
      ],
      folders: ["takes"],
    });
    fs.setBytes(absA, a);
    fs.setBytes(absB, b);
    fs.held.add(absB);
    const r = await withClock(
      runLib(ctxWith(fs), { action: "delete_folder", folder: "takes", force: true }),
    );
    expect(r.ok).toBe(true);
    expect([...r.removed_clip_ids].sort()).toEqual([ida, idb].sort());
    expect(r.kept_files).toEqual([
      { id: idb, file: absB, reason: expect.stringContaining("os error 32") },
    ]);
    expect(await fs.exists(absA)).toBe(false);
    expect(await fs.exists(absB)).toBe(true);
  });

  it("rescan lists a duplicate it could not remove instead of reporting it removed", async () => {
    const fs = new HeldFs();
    const bytes = new Uint8Array([7, 7, 7, 1]);
    const id = await mediaId(bytes);
    seed(fs, { clips: [{ id, path: `library/${id}.mp4`, kind: "video" }] });
    fs.setBytes(joinPath(DIR, `library/${id}.mp4`), bytes);
    const dup = joinPath(DIR, "library/detail copy.mp4");
    fs.setBytes(dup, bytes);
    fs.held.add(dup);
    const r = await withClock(runLib(ctxWith(fs), { action: "rescan" }));
    expect(r.ok).toBe(true);
    expect(r.removed_dup_files).toEqual([]);
    expect(r.kept_files).toEqual([
      { file: "detail copy.mp4", reason: expect.stringContaining("os error 32") },
    ]);
    expect(await fs.exists(dup)).toBe(true);
    expect((await readCat(fs)).clips.map((c: Any) => c.id)).toEqual([id]);
  });

  // Review round 4 of art-daddy/artdaddy#232, blocker 2: a rescan tried a refused duplicate again after the copy under
  // the canonical name had gone, and removed the last copy of the video.
  it("a rescan tries a duplicate once: a refused one stays, with why, even once the other copy is gone", async () => {
    const fs = new HeldFs();
    const bytes = new Uint8Array([7, 7, 7, 2]);
    const id = await mediaId(bytes);
    const canon = joinPath(DIR, `library/${id}.mp4`);
    seed(fs, { clips: [{ id, path: `library/${id}.mp4`, kind: "video" }] });
    fs.setBytes(canon, bytes);
    const dup = joinPath(DIR, "library/detail copy.mp4");
    fs.setBytes(dup, bytes);
    fs.held.add(dup);
    const remove = fs.remove.bind(fs);
    fs.remove = async (p: string): Promise<void> => {
      try {
        return await remove(p);
      } catch (e) {
        fs.bytes.delete(canon); // the copy under the canonical name goes meanwhile, and the hold lets go
        fs.held.clear();
        throw e;
      }
    };
    const r = await withClock(runLib(ctxWith(fs), { action: "rescan" }));
    expect(r.ok).toBe(true);
    expect(r.removed_dup_files).toEqual([]);
    expect(r.kept_files).toEqual([
      { file: "detail copy.mp4", reason: expect.stringContaining("os error 32") },
    ]);
    expect(fs.bytes.get(dup)).toEqual(bytes); // the last copy of the video
    expect(fs.refused).toBe(1);
  });

  it("a rescan leaves a duplicate whose other copy went after the rescan read it: it may be the only copy", async () => {
    const fs = new HeldFs();
    const bytes = new Uint8Array([7, 7, 7, 5]);
    const id = await mediaId(bytes);
    const canon = joinPath(DIR, `library/${id}.mp4`);
    seed(fs, { clips: [{ id, path: `library/${id}.mp4`, kind: "video" }] });
    fs.setBytes(canon, bytes);
    const dup = joinPath(DIR, "library/detail copy.mp4");
    fs.setBytes(dup, bytes);
    const probe = fs.probeMedia.bind(fs);
    fs.probeMedia = async (p: string, head: number): Promise<MediaProbe> => {
      const got = await probe(p, head);
      if (joinPath(p) === dup) fs.bytes.delete(canon); // the other copy goes while the rescan checks this one
      return got;
    };
    const r = await withClock(runLib(ctxWith(fs), { action: "rescan" }));
    expect(r.ok).toBe(true);
    expect(r.removed_dup_files).toEqual([]);
    expect(r.kept_files).toEqual([
      { file: "detail copy.mp4", reason: expect.stringContaining("only copy") },
    ]);
    expect(fs.bytes.get(dup)).toEqual(bytes);
  });

  /** A disk that refuses a file it may not touch, and then says the file is not there, as the desktop says of a path
   *  it was refused a look at. With `listDenied`, the library folder cannot be listed either. */
  class DeniedFs extends HeldFs {
    listDenied = false;
    override async exists(p: string): Promise<boolean> {
      return this.held.has(joinPath(p)) ? false : super.exists(p);
    }
    override async remove(p: string): Promise<void> {
      if (this.held.has(joinPath(p))) throw new Error("EACCES: permission denied, unlink");
      return super.remove(p);
    }
    override async readDir(p: string): Promise<{ name: string; isDirectory: boolean }[]> {
      if (this.listDenied && joinPath(p) === joinPath(DIR, "library"))
        throw new Error("EACCES: permission denied, scandir");
      return super.readDir(p);
    }
  }

  it("a removal refused for permission is reported kept although the disk says the file is not there", async () => {
    const fs = new DeniedFs();
    const { id, abs } = await seedTake(fs, new Uint8Array([7, 3, 1]));
    fs.held.add(abs);
    const r = await withClock(runLib(ctxWith(fs), { action: "delete", id }));
    expect(r.ok).toBe(true);
    expect(r.removed_file).toBeNull();
    expect(r.kept_file).toBe(abs);
    expect(String(r.kept_reason)).toContain("EACCES");
    expect((await fs.readDir(joinPath(DIR, "library"))).map((e) => e.name)).toContain(`${id}.mp4`);
  });

  it("a removal it cannot check is reported kept: the library folder cannot be listed", async () => {
    const fs = new DeniedFs();
    const { id, abs } = await seedTake(fs, new Uint8Array([7, 3, 2]));
    fs.held.add(abs);
    fs.listDenied = true;
    const r = await withClock(runLib(ctxWith(fs), { action: "delete", id }));
    expect(r.ok).toBe(true);
    expect(r.removed_file).toBeNull();
    expect(r.kept_file).toBe(abs);
    expect(String(r.kept_reason)).toContain("could not check");
  });

  /** A disk that says a file's size without opening it, as the desktop's stat does. */
  class StampFs extends HeldFs {
    /** Called after each refused removal, with how many there have been. */
    onRefused: ((n: number) => void) | null = null;
    override async remove(p: string): Promise<void> {
      try {
        return await super.remove(p);
      } catch (e) {
        this.onRefused?.(this.refused);
        throw e;
      }
    }
    async stat(p: string): Promise<{ isDirectory: boolean; size: number }> {
      const n = joinPath(p);
      const b = this.bytes.get(n);
      if (b) return { isDirectory: false, size: b.length };
      const t = this.files.get(n);
      if (t !== undefined) return { isDirectory: false, size: new TextEncoder().encode(t).length };
      if ([...this.files.keys(), ...this.bytes.keys()].some((k) => k.startsWith(`${n}/`)))
        return { isDirectory: true, size: 0 };
      throw new Error("ENOENT");
    }
  }

  it("leaves alone a file that changed after its try was refused: it is another file by then", async () => {
    const fs = new StampFs();
    const { id, abs } = await seedTake(fs, new Uint8Array([9, 1, 9]));
    fs.held.add(abs);
    const other = new Uint8Array([2, 6, 2, 6]);
    fs.onRefused = (n) => {
      if (n !== 1) return;
      fs.setBytes(abs, other); // another video saved under the name once the first try was refused, and the hold let go
      fs.held.clear();
    };
    const r = await withClock(runLib(ctxWith(fs), { action: "delete", id }));
    expect(r.ok).toBe(true);
    expect(r.removed_file).toBeNull();
    expect(r.kept_file).toBe(abs);
    expect(String(r.kept_reason)).toContain("os error 32");
    expect(fs.bytes.get(abs)).toEqual(other);
    expect(fs.refused).toBe(1);
  });

  it("a rescan removes as a duplicate only the file it read: another video saved under the name after its read stays, and is media", async () => {
    const fs = new StampFs();
    const bytes = new Uint8Array([7, 7, 7, 3]);
    const id = await mediaId(bytes);
    seed(fs, { clips: [{ id, path: `library/${id}.mp4`, kind: "video" }] });
    fs.setBytes(joinPath(DIR, `library/${id}.mp4`), bytes);
    const dup = joinPath(DIR, "library/detail copy.mp4");
    fs.setBytes(dup, bytes);
    const other = new Uint8Array([4, 4, 4, 4, 4]);
    const otherId = await mediaId(other);
    const read = fs.readBytes.bind(fs);
    let swapped = false;
    fs.readBytes = async (p: string): Promise<Uint8Array> => {
      const got = await read(p);
      if (!swapped && joinPath(p) === dup) {
        swapped = true;
        fs.setBytes(dup, other); // another video saved under the name once the rescan has read the copy
      }
      return got;
    };
    const r = await withClock(runLib(ctxWith(fs), { action: "rescan" }));
    expect(r.ok).toBe(true);
    expect(r.removed_dup_files).toEqual([]);
    // The copy changed while it was read (its size moved): what it holds is not told, so it is left for the next rescan.
    expect(r.kept_files).toBeUndefined();
    expect(r.added).toEqual([]);
    expect(fs.bytes.get(dup)).toEqual(other);
    const second = await withClock(runLib(ctxWith(fs), { action: "rescan" }));
    expect(second.added).toEqual([otherId]);
    expect(fs.bytes.get(joinPath(DIR, `library/${otherId}.mp4`))).toEqual(other);
  });

  // The deletion boundary (art-daddy/backlog#824, review round 2): a file counts as removed only when the disk proves it
  // gone, only the file the delete found is removed, and what the project names is read again after every wait.

  /** A disk that refuses every touch of some files, as Windows does with one it may not open: a look is refused (os
   *  error 5), `exists` says no, the folder's listing leaves the file out, and a removal is refused. */
  class RefusedFs extends StampFs {
    override async stat(p: string): Promise<{ isDirectory: boolean; size: number }> {
      if (this.held.has(joinPath(p))) throw new Error("Access is denied. (os error 5)");
      return super.stat(p);
    }
    override async exists(p: string): Promise<boolean> {
      return this.held.has(joinPath(p)) ? false : super.exists(p);
    }
    override async remove(p: string): Promise<void> {
      if (this.held.has(joinPath(p))) {
        this.refused++;
        throw new Error("Access is denied. (os error 5)");
      }
      return super.remove(p);
    }
    override async readDir(p: string): Promise<{ name: string; isDirectory: boolean }[]> {
      return (await super.readDir(p)).filter((e) => !this.held.has(joinPath(p, e.name)));
    }
  }

  it.each([
    ["refuses a look at it", true],
    ["has no look at one path", false],
  ])(
    "a removal refused for permission is never reported removed when the disk %s and its listing leaves the file out",
    async (_how, look) => {
      const fs = new RefusedFs();
      if (!look) (fs as Any).stat = undefined;
      const bytes = new Uint8Array([5, 0, look ? 5 : 6]);
      const { id, abs } = await seedTake(fs, bytes);
      fs.held.add(abs);
      const r = await withClock(runLib(ctxWith(fs), { action: "delete", id }));
      expect(r.ok).toBe(true);
      expect(r.removed_file).toBeNull();
      expect(r.kept_file).toBe(abs);
      expect(String(r.kept_reason)).toContain("os error 5");
      expect(fs.bytes.get(abs)).toEqual(bytes); // the reply says what is on the disk
    },
  );

  it("a rescan keeps the row of a file the disk refuses a look at, and its bytes", async () => {
    const fs = new RefusedFs();
    const bytes = new Uint8Array([5, 1, 5]);
    const id = await mediaId(bytes);
    const abs = joinPath(DIR, `library/${id}.mp4`);
    seed(fs, { clips: [{ id, path: `library/${id}.mp4`, kind: "video" }] });
    fs.setBytes(abs, bytes);
    fs.held.add(abs);
    const r = await withClock(runLib(ctxWith(fs), { action: "rescan" }));
    expect(r.ok).toBe(true);
    expect(r.removed_catalog_rows).toEqual([]);
    expect((await readCat(fs)).clips.map((c: Any) => c.id)).toEqual([id]);
    expect(fs.bytes.get(abs)).toEqual(bytes);
  });

  /** A disk whose look at a file also says when it was written, as the desktop's does. The time stays put unless a
   *  test moves it: a copy can keep the write time of the file it copies. */
  class TimedFs extends StampFs {
    mtimeMs = 1_766_000_000_000;
    override async stat(
      p: string,
    ): Promise<{ isDirectory: boolean; size: number; mtimeMs: number }> {
      return { ...(await super.stat(p)), mtimeMs: this.mtimeMs };
    }
  }

  it("a rescan does not remove as a duplicate another video of the same size and write time saved under the name after its read", async () => {
    const fs = new TimedFs();
    const bytes = new Uint8Array([7, 7, 7, 4]);
    const id = await mediaId(bytes);
    seed(fs, { clips: [{ id, path: `library/${id}.mp4`, kind: "video" }] });
    fs.setBytes(joinPath(DIR, `library/${id}.mp4`), bytes);
    const dup = joinPath(DIR, "library/detail copy.mp4");
    fs.setBytes(dup, bytes);
    const other = new Uint8Array([9, 9, 9, 9]);
    const read = fs.readBytes.bind(fs);
    let swapped = false;
    fs.readBytes = async (p: string): Promise<Uint8Array> => {
      const got = await read(p);
      if (!swapped && joinPath(p) === dup) {
        swapped = true;
        fs.setBytes(dup, other); // saved under the name once the rescan has read the copy
      }
      return got;
    };
    const r = await withClock(runLib(ctxWith(fs), { action: "rescan" }));
    expect(r.ok).toBe(true);
    expect(r.removed_dup_files).toEqual([]);
    expect(r.kept_files).toEqual([
      { file: "detail copy.mp4", reason: expect.stringContaining("changed") },
    ]);
    expect(fs.bytes.get(dup)).toEqual(other);
  });

  // Review round 4 of art-daddy/artdaddy#232, blocker 1: the one more try took a same size and write time for the file
  // the delete meant, and removed another video saved under the name with both.
  it("a delete does not try again a refused file whose content is another video of the same size and write time", async () => {
    const fs = new TimedFs();
    const { id, abs } = await seedTake(fs, new Uint8Array([8, 2, 4, 1]));
    fs.held.add(abs);
    const other = new Uint8Array([3, 5, 0, 7]);
    fs.onRefused = (n) => {
      if (n !== 1) return;
      fs.setBytes(abs, other); // saved under the name with the same size and write time, and the hold let go
      fs.held.clear();
    };
    const r = await withClock(runLib(ctxWith(fs), { action: "delete", id }));
    expect(r.ok).toBe(true);
    expect(r.removed_file).toBeNull();
    expect(r.kept_file).toBe(abs);
    expect(String(r.kept_reason)).toContain("os error 32");
    expect(fs.bytes.get(abs)).toEqual(other);
    expect(fs.refused).toBe(1);
  });

  // Review round 5 of art-daddy/artdaddy#232: after a refused first try, the delete hashed the file, found the item's own
  // bytes, and then removed the name by a separate call; another video saved under the name between the two went.
  it("a delete tries a refused file once: another video saved under the name after the refusal stays, whenever it lands", async () => {
    const fs = new TimedFs();
    const { id, abs } = await seedTake(fs, new Uint8Array([8, 2, 4, 1]));
    fs.held.add(abs); // the index has it open
    const other = new Uint8Array([3, 5, 0, 7]); // the same size, and the disk gives it the same write time
    let saved = false;
    const save = (): void => {
      if (saved) return;
      saved = true;
      fs.setBytes(abs, other);
    };
    let unlinks = 0;
    const remove = fs.remove.bind(fs);
    fs.remove = async (p: string): Promise<void> => {
      if (joinPath(p) !== abs) return remove(p); // the item's thumbnail
      unlinks++;
      if (unlinks === 1) {
        try {
          return await remove(p);
        } finally {
          fs.held.clear(); // refused, and the index lets go right after
        }
      }
      save(); // any later try: the other video lands after the delete's look at the file, before its removal
      return remove(p);
    };
    const r = await withClock(runLib(ctxWith(fs), { action: "delete", id }));
    save(); // or after the delete, when nothing tries again
    expect(fs.bytes.get(abs)).toEqual(other);
    expect(unlinks).toBe(1);
    expect(r.ok).toBe(true);
    expect(r.removed_file).toBeNull();
    expect(r.kept_file).toBe(abs);
    expect(String(r.kept_reason)).toContain("os error 32");
  });

  it("a delete never removes a folder under the file's name: it is reported kept, and what the folder holds stays", async () => {
    const fs = new StampFs();
    const id = "media_0123456789ab";
    const rel = `library/${id}.mp4`;
    seed(fs, { clips: [{ id, path: rel, kind: "video", filename: "take.mp4" }] });
    const inner = joinPath(DIR, `${rel}/keep.mov`);
    fs.setBytes(inner, new Uint8Array([1, 2, 3]));
    const r = await withClock(runLib(ctxWith(fs), { action: "delete", id }));
    expect(r.ok).toBe(true);
    expect(r.removed_file).toBeNull();
    expect(r.kept_file).toBe(joinPath(DIR, rel));
    expect(String(r.kept_reason)).toContain("folder");
    expect(fs.bytes.get(inner)).toEqual(new Uint8Array([1, 2, 3]));
  });

  it("a delete leaves a file it cannot tell from another (no write time, and it cannot be read)", async () => {
    const fs = new HeldFs();
    const bytes = new Uint8Array([2, 4, 6]);
    const { id, abs } = await seedTake(fs, bytes);
    fs.unreadable.add(abs);
    const r = await withClock(runLib(ctxWith(fs), { action: "delete", id }));
    expect(r.ok).toBe(true);
    expect(r.removed_file).toBeNull();
    expect(r.kept_file).toBe(abs);
    expect(fs.bytes.get(abs)).toEqual(bytes);
  });

  /** A disk that ignores case, as Windows does: a file is found under any spelling of its name, and listed under the
   *  one it was saved with. */
  class CaseFs extends StampFs {
    private real(p: string): string {
      const n = joinPath(p).toLowerCase();
      return (
        [...this.files.keys(), ...this.bytes.keys()].find((k) => k.toLowerCase() === n) ??
        joinPath(p)
      );
    }
    override async exists(p: string): Promise<boolean> {
      return super.exists(this.real(p));
    }
    override async readBytes(p: string): Promise<Uint8Array> {
      return super.readBytes(this.real(p));
    }
    override async stat(p: string): Promise<{ isDirectory: boolean; size: number }> {
      return super.stat(this.real(p));
    }
    override async remove(p: string): Promise<void> {
      return super.remove(this.real(p));
    }
  }

  it("a rescan never removes the only copy of a video as its own duplicate: a disk that ignores case finds it under the canonical name too", async () => {
    const fs = new CaseFs();
    const bytes = new Uint8Array([3, 1, 4, 1]);
    const id = await mediaId(bytes);
    seed(fs, { clips: [{ id, path: `library/${id}.mp4`, kind: "video" }] });
    const only = joinPath(DIR, `library/${id.toUpperCase()}.mp4`); // the one copy, spelled otherwise
    fs.setBytes(only, bytes);
    const r = await withClock(runLib(ctxWith(fs), { action: "rescan" }));
    expect(r.ok).toBe(true);
    expect(r.removed_dup_files).toEqual([]);
    expect(r.removed_catalog_rows).toEqual([]);
    expect(fs.bytes.get(only)).toEqual(bytes);
    expect((await readCat(fs)).clips.map((c: Any) => c.id)).toEqual([id]);
  });

  // A delete, an import and a rescan each run whole inside the project's gate, and an import puts its bytes in place
  // inside it too, so none of them sees another half done, in either order.
  describe("a delete, an import and a rescan, in either order", () => {
    beforeEach(() => {
      vi.useRealTimers();
    });
    const pause = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
    async function until(cond: () => boolean, ms = 3000): Promise<void> {
      const t0 = Date.now();
      while (!cond()) {
        if (Date.now() - t0 > ms) throw new Error("timed out waiting");
        await pause(10);
      }
    }
    /** Makes the removal of `abs` slow, as on a busy disk: it waits until `finish`. */
    function slowRemoval(fs: HeldFs, abs: string): { started: () => boolean; finish: () => void } {
      let started = false;
      let finish: () => void = () => undefined;
      const gate = new Promise<void>((r) => (finish = r));
      const remove = fs.remove.bind(fs);
      fs.remove = async (p: string): Promise<void> => {
        if (joinPath(p) === abs) {
          started = true;
          await gate;
        }
        return remove(p);
      };
      return { started: () => started, finish: () => finish() };
    }
    /** A disk whose writes into the library wait while `gate` is set: an import caught putting its bytes in place. */
    class GatedFs extends HeldFs {
      gate: Promise<void> | null = null;
      writing = false;
      override async writeBytes(p: string, b: Uint8Array): Promise<void> {
        if (this.gate && joinPath(p).includes("/library/")) {
          this.writing = true;
          await this.gate;
        }
        return super.writeBytes(p, b);
      }
    }

    it("an import of the same bytes during a delete puts the file back with its row", async () => {
      const fs = new HeldFs();
      const bytes = new Uint8Array([1, 3, 5, 7]);
      const { id, abs } = await seedTake(fs, bytes);
      registerTestDocument(DIR);
      const removal = slowRemoval(fs, abs);
      const deleting = runLib(ctxWith(fs), { action: "delete", id });
      await until(removal.started);
      const importing = registerLibraryClip(
        new ProjectStoreAccess(DIR, fs),
        bytes,
        "take again.mp4",
        "video",
      );
      await pause(100);
      removal.finish();
      const [del, entry] = await Promise.all([deleting, importing]);
      expect(del.removed_file).toBe(abs);
      expect(entry).toMatchObject({ id, existed: false });
      expect((await readCat(fs)).clips.map((c: Any) => c.id)).toEqual([id]);
      expect(fs.bytes.get(abs)).toEqual(bytes); // the row the import published has its file
    });

    it("a delete during an import waits for its row, and removes the file the import put in place", async () => {
      const fs = new GatedFs();
      seed(fs, { clips: [] });
      registerTestDocument(DIR);
      const bytes = new Uint8Array([2, 4, 6, 8]);
      const id = await mediaId(bytes);
      const abs = joinPath(DIR, `library/${id}.mp4`);
      let open: () => void = () => undefined;
      fs.gate = new Promise<void>((r) => (open = r));
      const importing = registerLibraryClip(
        new ProjectStoreAccess(DIR, fs),
        bytes,
        "take.mp4",
        "video",
      );
      await until(() => fs.writing); // its bytes are on their way into the library
      const deleting = runLib(ctxWith(fs), { action: "delete", id });
      await pause(100);
      open();
      const [entry, del] = await Promise.all([importing, deleting]);
      expect(entry).toMatchObject({ id, existed: false });
      expect(del.ok).toBe(true);
      expect(del.removed_file).toBe(abs);
      expect((await readCat(fs)).clips).toEqual([]);
      expect(await fs.exists(abs)).toBe(false);
    });

    it("a rescan during a delete adds neither the deleted file nor the file of an import waiting behind it", async () => {
      const fs = new HeldFs();
      const { id, abs } = await seedTake(fs, new Uint8Array([9, 9, 1]));
      registerTestDocument(DIR);
      const removal = slowRemoval(fs, abs);
      const deleting = runLib(ctxWith(fs), { action: "delete", id });
      await until(removal.started);
      const scanning = runLib(ctxWith(fs), { action: "rescan" });
      await pause(50);
      const fresh = new Uint8Array([3, 1, 4, 1]);
      const freshId = await mediaId(fresh);
      const importing = registerLibraryClip(
        new ProjectStoreAccess(DIR, fs),
        fresh,
        "new take.mp4",
        "video",
      );
      await pause(100);
      removal.finish();
      const [del, scan, entry] = await Promise.all([deleting, scanning, importing]);
      expect(del.removed_file).toBe(abs);
      expect(scan.added).toEqual([]);
      expect(entry).toMatchObject({ id: freshId, existed: false });
      expect((await readCat(fs)).clips).toEqual([
        expect.objectContaining({
          id: freshId,
          filename: "new take.mp4",
          added_by: "import_media",
        }),
      ]);
      expect(fs.bytes.get(joinPath(DIR, `library/${freshId}.mp4`))).toEqual(fresh);
    });
  });
});

describe("create_folder", () => {
  it("creates nested folders (collapsing repeated slashes)", async () => {
    const fs = new MockFs();
    const r = await runLib(ctxWith(fs), { action: "create_folder", folder: "a///b" });
    expect(r.ok).toBe(true);
    expect(r.folders).toEqual(["a", "a/b"]);
  });
  it("errors on a null name", async () => {
    const r = await runLib(ctxWith(new MockFs()), { action: "create_folder", folder: null });
    expect(r.ok).toBe(false);
    expect(String(r.error)).toContain("name is empty");
  });
  it("errors on a slash-only name", async () => {
    const r = await runLib(ctxWith(new MockFs()), { action: "create_folder", folder: "  /  " });
    expect(r.ok).toBe(false);
  });
});

describe("rename_folder", () => {
  it("renames a folder and its subfolders", async () => {
    const fs = new MockFs();
    seed(fs, {
      clips: [
        { id: "media_a", path: "library/a.mp4", folder: "a" },
        { id: "media_ab", path: "library/ab.mp4", folder: "a/b" },
        { id: "media_root", path: "library/root.mp4", folder: "" },
        { id: "media_c", path: "library/c.mp4", folder: "c" },
      ],
      folders: ["a", "a/b", "c"],
    });
    const r = await runLib(ctxWith(fs), { action: "rename_folder", old: "a", new: "x" });
    expect(r.ok).toBe(true);
    expect(r.clips_moved).toBe(2);
    const cat = await readCat(fs);
    expect(cat.folders).toEqual(["c", "x", "x/b"]);
    const byId = Object.fromEntries(cat.clips.map((c: Any) => [c.id, c.folder]));
    expect(byId.media_a).toBe("x");
    expect(byId.media_ab).toBe("x/b");
    expect(byId.media_c).toBe("c");
  });
  it("errors when old is empty", async () => {
    const r = await runLib(ctxWith(new MockFs()), { action: "rename_folder", old: "", new: "x" });
    expect(r.ok).toBe(false);
    expect(String(r.error)).toContain("old name is empty");
  });
  it("errors when new is empty", async () => {
    const r = await runLib(ctxWith(new MockFs()), { action: "rename_folder", old: "a", new: "" });
    expect(r.ok).toBe(false);
    expect(String(r.error)).toContain("new name is empty");
  });
});

describe("delete_folder", () => {
  function seedFolder(fs: MockFs): void {
    seed(fs, {
      clips: [
        { id: "media_a", path: "library/a.mp4", folder: "a" },
        { id: "media_ab", path: "library/ab.mp4", folder: "a/b" },
        { id: "media_c", path: "library/c.mp4", folder: "c" },
      ],
      folders: ["a", "a/b", "c"],
    });
    fs.setBytes(joinPath(DIR, "library/a.mp4"), new Uint8Array([1]));
    fs.setBytes(joinPath(DIR, "library/ab.mp4"), new Uint8Array([2]));
  }
  it("refuses to delete a non-empty folder without force", async () => {
    const fs = new MockFs();
    seedFolder(fs);
    const r = await runLib(ctxWith(fs), { action: "delete_folder", folder: "a" });
    expect(r.ok).toBe(false);
    expect(String(r.error)).toContain("contains 2 clip(s)");
    expect((await readCat(fs)).clips).toHaveLength(3); // untouched
  });
  it("force-deletes a folder and its clips", async () => {
    const fs = new MockFs();
    seedFolder(fs);
    const r = await runLib(ctxWith(fs), { action: "delete_folder", folder: "a", force: true });
    expect(r.ok).toBe(true);
    expect(r.removed_clip_ids.sort()).toEqual(["media_a", "media_ab"]);
    const cat = await readCat(fs);
    expect(cat.clips.map((c: Any) => c.id)).toEqual(["media_c"]);
    expect(cat.folders).toEqual(["c"]);
    expect(await fs.exists(joinPath(DIR, "library/a.mp4"))).toBe(false);
    expect(await fs.exists(joinPath(DIR, "library/ab.mp4"))).toBe(false);
  });
  it("force-deletes a folder but NEVER deletes a linked-external source (only unlinks it)", async () => {
    // Invariant 28 / §16.1: deletion never follows the external path. A folder holding a linked
    // clip is force-deleted -> the linked SOURCE (outside the project) survives; only the copy's
    // bytes are removed. Closes the one deletion path (delete_folder) the other tests didn't cover.
    const fs = new MockFs();
    const EXT = "D:/footage/hero.mp4";
    seed(fs, {
      clips: [
        { id: "media_copy", path: "library/copy.mp4", folder: "a" },
        {
          id: "media_ext",
          path: EXT,
          external: true,
          filename: "hero.mp4",
          kind: "video",
          folder: "a",
        },
      ],
      folders: ["a"],
    });
    fs.setBytes(joinPath(DIR, "library/copy.mp4"), new Uint8Array([1])); // a project-owned copy
    fs.setBytes(EXT, new Uint8Array([2, 3])); // the user's original, OUTSIDE the project
    const r = await runLib(ctxWith(fs), { action: "delete_folder", folder: "a", force: true });
    expect(r.ok).toBe(true);
    expect(r.removed_clip_ids.sort()).toEqual(["media_copy", "media_ext"]); // both unlinked from the catalog
    expect(await fs.exists(joinPath(DIR, "library/copy.mp4"))).toBe(false); // the COPY's bytes are removed
    expect(await fs.exists(EXT)).toBe(true); // the LINKED source is NEVER deleted
    expect((await readCat(fs)).clips).toEqual([]); // catalog rows gone
  });
  it("deletes an empty folder without force", async () => {
    const fs = new MockFs();
    seed(fs, { clips: [], folders: ["empty"] });
    const r = await runLib(ctxWith(fs), { action: "delete_folder", folder: "empty" });
    expect(r.ok).toBe(true);
    expect(r.removed_clip_ids).toEqual([]);
    expect((await readCat(fs)).folders).toEqual([]);
  });
  it("errors on an empty name", async () => {
    const r = await runLib(ctxWith(new MockFs()), { action: "delete_folder", folder: "" });
    expect(r.ok).toBe(false);
    expect(String(r.error)).toContain("name is empty");
  });
});

describe("list", () => {
  // UJ-014: `list` is how the agent sees the library, so it carries the store's offline answer.
  it("flags a linked file that is gone, and only that one", async () => {
    const fs = new MockFs();
    seed(fs, {
      clips: [
        { id: "media_gone", path: "D:/footage/gone.mp4", external: true, kind: "video" },
        { id: "media_here", path: "D:/footage/here.mp4", external: true, kind: "video" },
        { id: "media_copy", path: "library/media_copy.mp4", kind: "video" },
      ],
    });
    fs.setBytes("D:/footage/here.mp4", new Uint8Array([7]));
    const r = await runLib(ctxWith(fs), { action: "list" });
    expect(r.ok).toBe(true);
    const byId = Object.fromEntries((r.clips as Any[]).map((c) => [c.id, c]));
    expect(byId.media_gone.offline).toBe(true);
    expect(byId.media_here.offline).toBe(false);
    expect(byId.media_copy).not.toHaveProperty("offline");
  });
});

describe("rescan", () => {
  it("keeps an external clip whose source is missing and flags it offline (never prunes a link)", async () => {
    const fs = new MockFs();
    const EXT = "D:/footage/hero.mp4";
    seed(fs, {
      clips: [
        { id: "media_ext", path: EXT, external: true, filename: "hero.mp4", kind: "video" },
        { id: "media_gone", path: "library/gone.mp4" }, // a COPY whose bytes vanished
      ],
    });
    // EXT is never created -> the external source is offline; the copy is absent too.
    (fs as Any).readDir = undefined; // isolate the prune loop from the folder scan
    const r = await runLib(ctxWith(fs), { action: "rescan" });
    expect(r.ok).toBe(true);
    expect(r.removed_catalog_rows).toEqual(["media_gone"]); // only the orphaned copy is pruned
    expect(r.offline_external).toEqual(["media_ext"]);
    expect((await readCat(fs)).clips.map((c: Any) => c.id)).toEqual(["media_ext"]); // link kept
  });

  it("keeps an external clip whose source exists and does not flag it offline", async () => {
    const fs = new MockFs();
    const EXT = "D:/footage/hero.mp4";
    seed(fs, { clips: [{ id: "media_ext", path: EXT, external: true, kind: "video" }] });
    fs.setBytes(EXT, new Uint8Array([7])); // source present, outside the project
    (fs as Any).readDir = undefined;
    const r = await runLib(ctxWith(fs), { action: "rescan" });
    expect(r.ok).toBe(true);
    expect(r.offline_external).toEqual([]);
    expect((await readCat(fs)).clips.map((c: Any) => c.id)).toEqual(["media_ext"]);
  });

  it("skips scanning without readDir and prunes rows whose files vanished", async () => {
    const fs = new MockFs();
    seed(fs, {
      clips: [
        { id: "media_has", path: "library/has.mp4" },
        { id: "media_gone", path: "library/gone.mp4" },
        { id: "media_nopath" }, // no path → pruned
      ],
    });
    fs.setBytes(joinPath(DIR, "library/has.mp4"), new Uint8Array([1]));
    (fs as Any).readDir = undefined; // force the "no scan" branch
    const r = await runLib(ctxWith(fs), { action: "rescan" });
    expect(r.ok).toBe(true);
    expect(r.added).toEqual([]);
    expect(r.removed_dup_files).toEqual([]);
    expect(r.removed_catalog_rows.sort()).toEqual(["media_gone", "media_nopath"]);
    expect((await readCat(fs)).clips.map((c: Any) => c.id)).toEqual(["media_has"]);
  });
  it("imports a new non-canonical file by renaming it to its content hash", async () => {
    const fs = new MockFs();
    seed(fs, { clips: [] });
    const bytes = new Uint8Array([10, 20, 30]);
    fs.setBytes(joinPath(DIR, "library/raw.mp4"), bytes);
    const id = await mediaId(bytes);
    const r = await runLib(ctxWith(fs), { action: "rescan" });
    expect(r.ok).toBe(true);
    expect(r.added).toEqual([id]);
    expect(await fs.exists(joinPath(DIR, `library/${id}.mp4`))).toBe(true);
    expect(await fs.exists(joinPath(DIR, "library/raw.mp4"))).toBe(false);
    const cat = await readCat(fs);
    expect(cat.clips.map((c: Any) => c.id)).toEqual([id]);
  });
  // art-daddy/backlog#746: a project kept on a card or a shared drive and opened on a Mac gets a hidden `._` file
  // beside each of its videos; the rescan took each for a new clip and renamed it to its hash, so its name no longer told.
  it("leaves a Mac's hidden companion file in the library folder alone: no row, and not renamed", async () => {
    const fs = new MockFs();
    seed(fs, { clips: [] });
    const bytes = new Uint8Array([10, 20, 30]);
    fs.setBytes(joinPath(DIR, "library/raw.mp4"), bytes);
    fs.setBytes(joinPath(DIR, "library/._raw.mp4"), appleDoubleBytes());
    fs.setBytes(joinPath(DIR, "library/copied.mov"), appleDoubleBytes());
    const id = await mediaId(bytes);
    const r = await runLib(ctxWith(fs), { action: "rescan" });
    expect(r.ok).toBe(true);
    expect(r.added).toEqual([id]);
    expect((await readCat(fs)).clips.map((c: Any) => c.id)).toEqual([id]);
    expect(await fs.exists(joinPath(DIR, "library/._raw.mp4"))).toBe(true);
    expect(await fs.exists(joinPath(DIR, "library/copied.mov"))).toBe(true);
  });
  it("removes a duplicate when the canonical file already exists", async () => {
    const fs = new MockFs();
    const bytes = new Uint8Array([9, 9, 9]);
    const id = await mediaId(bytes);
    seed(fs, { clips: [{ id, path: `library/${id}.mp4`, kind: "video" }] });
    fs.setBytes(joinPath(DIR, `library/${id}.mp4`), bytes); // canonical, already catalogued
    fs.setBytes(joinPath(DIR, "library/dup.mp4"), bytes); // byte-identical dup
    const r = await runLib(ctxWith(fs), { action: "rescan" });
    expect(r.ok).toBe(true);
    expect(r.added).toEqual([]); // canonical already known → existing.has
    expect(r.removed_dup_files).toEqual(["dup.mp4"]);
    expect(await fs.exists(joinPath(DIR, "library/dup.mp4"))).toBe(false);
    expect((await readCat(fs)).clips.map((c: Any) => c.id)).toEqual([id]);
  });
  it("skips a non-canonical file when rename is unavailable", async () => {
    const fs = new MockFs();
    seed(fs, { clips: [] });
    fs.setBytes(joinPath(DIR, "library/raw.mp4"), new Uint8Array([4, 4]));
    (fs as Any).rename = undefined; // no way to canonicalise → skip
    const r = await runLib(ctxWith(fs), { action: "rescan" });
    expect(r.ok).toBe(true);
    expect(r.added).toEqual([]);
    expect(await fs.exists(joinPath(DIR, "library/raw.mp4"))).toBe(true);
  });
  it("skips a non-canonical file when the rename fails", async () => {
    const fs = new MockFs();
    seed(fs, { clips: [] });
    fs.setBytes(joinPath(DIR, "library/raw.mp4"), new Uint8Array([6, 6]));
    (fs as Any).rename = async () => {
      throw new Error("EXDEV");
    };
    const r = await runLib(ctxWith(fs), { action: "rescan" });
    expect(r.ok).toBe(true);
    expect(r.added).toEqual([]);
  });
  it("ignores directories, non-video files, and unreadable files", async () => {
    const fs = new MockFs();
    seed(fs, { clips: [] });
    fs.setBytes(joinPath(DIR, "library/sub/inner.mp4"), new Uint8Array([1])); // → "sub" dir entry
    fs.set(joinPath(DIR, "library/note.txt"), "hi"); // non-video
    fs.set(joinPath(DIR, "library/broken.mp4"), ""); // listed but…
    fs.unreadable.add(joinPath(DIR, "library/broken.mp4")); // …readBytes throws
    const r = await runLib(ctxWith(fs), { action: "rescan" });
    expect(r.ok).toBe(true);
    expect(r.added).toEqual([]);
  });
  it("recovers when readDir throws, and keeps a row it cannot show is gone", async () => {
    const fs = new MockFs();
    seed(fs, { clips: [{ id: "media_gone", path: "library/gone.mp4" }] });
    (fs as Any).readDir = async () => {
      throw new Error("EIO");
    };
    const r = await runLib(ctxWith(fs), { action: "rescan" });
    expect(r.ok).toBe(true);
    expect(r.added).toEqual([]);
    // With no look at one path and no listing, nothing proves the file gone: the row stays (art-daddy/backlog#824).
    expect(r.removed_catalog_rows).toEqual([]);
    expect((await readCat(fs)).clips.map((c: Any) => c.id)).toEqual(["media_gone"]);
  });
});

describe("resolve", () => {
  it("errors without an id or path", async () => {
    const r = await runLib(ctxWith(new MockFs()), { action: "resolve" });
    expect(r.ok).toBe(false);
    expect(String(r.error)).toContain("id or path is required");
  });
  it("resolves a library id to its stored path", async () => {
    const fs = new MockFs();
    seed(fs, { clips: [{ id: "media_x", path: "library/x.mp4" }] });
    const r = await runLib(ctxWith(fs), { action: "resolve", id: "media_x" });
    expect(r.ok).toBe(true);
    expect(r.path).toBe("library/x.mp4");
  });
  it("errors for an unknown library id", async () => {
    const r = await runLib(ctxWith(new MockFs()), { action: "resolve", id: "media_zzz" });
    expect(r.ok).toBe(false);
    expect(String(r.error)).toContain("unknown library id media_zzz");
  });
  it("resolves a project-relative path via id_or_path", async () => {
    const fs = new MockFs();
    fs.setBytes(joinPath(DIR, "library/x.mp4"), new Uint8Array([1]));
    const r = await runLib(ctxWith(fs), { action: "resolve", id_or_path: "library/x.mp4" });
    expect(r.ok).toBe(true);
    expect(r.path).toBe("library/x.mp4");
  });
  it("errors when nothing matches the given id_or_path", async () => {
    const r = await runLib(ctxWith(new MockFs()), { action: "resolve", id_or_path: "nope.mp4" });
    expect(r.ok).toBe(false);
    expect(String(r.error)).toContain("nothing in this project matches");
  });
});

// UJ-088: the person dropped files and the agent asked what the library holds before they were in. `{"clips":[]}` read as "the library is empty".
describe("list and resolve while the person's files are still importing", () => {
  class HookFs extends MockFs {
    hook: (() => Promise<void>) | null = null;
    // Hands back the catalog as it is NOW, then lets the test change the world before the caller sees it.
    async readTextFile(p: string): Promise<string> {
      const text = await super.readTextFile(p);
      const run = this.hook;
      if (run && p.endsWith("library.json")) {
        this.hook = null;
        await run();
      }
      return text;
    }
  }
  const gate = () => {
    let open!: () => void;
    const promise = new Promise<void>((res) => (open = res));
    return { promise, open };
  };
  const tick = async () => {
    for (let i = 0; i < 10; i++) await Promise.resolve();
  };
  afterEach(() => {
    resetImportBatches();
    __resetExportFlags();
  });

  it("an empty list says what is coming in, and the same call with nothing importing is exactly what it always was", async () => {
    const fs = new MockFs();
    seed(fs, { clips: [] });
    const hold = gate();
    const batch = withImportBatch(
      DIR,
      ["D:/shoot/big_1.mp4", "D:/shoot/big_2.mp4"],
      () => hold.promise,
    );
    const during = await runLib(ctxWith(fs), { action: "list" });
    expect(during.clips).toEqual([]);
    expect(during.importing).toEqual([{ name: "big_1.mp4" }, { name: "big_2.mp4" }]);
    hold.open();
    await batch;
    const after = await runLib(ctxWith(fs), { action: "list" });
    expect(after).toEqual({ ok: true, clips: [] });
    expect(JSON.stringify(after)).toBe('{"ok":true,"clips":[]}');
  });

  it("a file that lands during the read is still named, and one that starts during it is named too", async () => {
    const fs = new HookFs();
    seed(fs, { clips: [] });
    const job = gate();
    const end = gate();
    let landed: Promise<unknown> = Promise.resolve();
    const first = withImportBatch(DIR, ["D:/shoot/lands.mp4"], async (file) => {
      landed = file("D:/shoot/lands.mp4", () => job.promise);
      await end.promise;
    });
    let second: Promise<unknown> = Promise.resolve();
    const later = gate();
    fs.hook = async () => {
      job.open(); // lands right after the catalog was read, so the clips below do not hold it
      await landed;
      second = withImportBatch(DIR, ["D:/shoot/starts.mp4"], () => later.promise);
      await tick();
    };
    const r = await runLib(ctxWith(fs), { action: "list" });
    expect(r.clips).toEqual([]);
    expect(r.importing.map((x: Any) => x.name).sort()).toEqual(["lands.mp4", "starts.mp4"]);
    end.open();
    later.open();
    await Promise.all([first, second]);
  });

  it("does not report another project's files, and reports nothing when the server has switched the note off", async () => {
    const fs = new MockFs();
    seed(fs, { clips: [] });
    const hold = gate();
    const elsewhere = withImportBatch("C:/other-project", ["D:/x.mp4"], () => hold.promise);
    expect((await runLib(ctxWith(fs), { action: "list" })).importing).toBeUndefined();
    const here = withImportBatch(DIR, ["D:/y.mp4"], () => hold.promise);
    __setExportFlag("import_note", false);
    expect((await runLib(ctxWith(fs), { action: "list" })).importing).toBeUndefined();
    __setExportFlag("import_note", true);
    expect((await runLib(ctxWith(fs), { action: "list" })).importing).toEqual([{ name: "y.mp4" }]);
    hold.open();
    await Promise.all([elsewhere, here]);
  });

  it("resolve says a file that is on its way in is on its way in, and an unknown name is still unknown", async () => {
    const fs = new MockFs();
    seed(fs, { clips: [] });
    const hold = gate();
    const batch = withImportBatch(DIR, ["D:/shoot/big_1.mp4"], () => hold.promise);
    const coming = await runLib(ctxWith(fs), { action: "resolve", id_or_path: "big_1.mp4" });
    expect(coming.ok).toBe(false);
    expect(String(coming.error)).toMatch(/still being imported/);
    expect(String(coming.error)).not.toMatch(/nothing in this project matches|not found/i);
    const typo = await runLib(ctxWith(fs), { action: "resolve", id_or_path: "big_9.mp4" });
    expect(String(typo.error)).toContain("nothing in this project matches");
    hold.open();
    await batch;
    const gone = await runLib(ctxWith(fs), { action: "resolve", id_or_path: "big_1.mp4" });
    expect(String(gone.error)).toContain("nothing in this project matches");
  });
});
