// Every delete under a project's library/ or cache that decides a file is no longer needed because
// nothing names it asks ONE function, mediaGc.ts projectReferences, which reads every reference
// source whole (the catalog, the timeline, the open chat, every chat put away) and throws while one
// is damaged or kept aside. A delete that read fewer sources could remove what another still names:
// an abandoned import once read only the catalog and deleted bytes a damaged chat still named
// (art-daddy/backlog#26). Two halves:
//  - every removal call in src is classified here, file by file, with its count (a library file a
//    delete reports goes through libraryRemove.ts removeLibraryFiles, which is counted as one). A new
//    one fails until it is classified, and a delete that judges what the project names must also join
//    SITES;
//  - each such delete runs against every reference source damaged in place, kept aside, or naming
//    its file, and must keep the file; and against a project where nothing else names it, where it
//    must remove it (so the run really reaches its delete).
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

import { ProjectDisk } from "../test/projectDisk";
import type { ClientToolContext } from "./context";
import { endProjectSession } from "./coordinator";
import { registerLibraryClip } from "./import";
import { registerLibraryTools } from "./library";
import { __resetKeptAfterDelete, removeLibraryFiles } from "./libraryRemove";
import { sweepArtifactCache, sweepOwnedMedia } from "./mediaGc";
import { ClientToolRegistry } from "./registry";
import { INTERNAL_DIR, joinPath, ProjectStoreAccess, setAsidePath } from "./store";

// ── every removal in src, classified ────────────────────────────────────────────────────────────

/** A new removal call changes its file's count. Classify it: if it deletes a file because nothing
 *  names it, it must call projectReferences and get a run in SITES below (mark the file `names`);
 *  otherwise say why it may go without asking (its own temp, scratch or output, a delete the person
 *  asked for, or something outside a project's library and cache). */
const REMOVALS: Record<string, { calls: number; names?: true; why: string }> = {
  "src/tools/mediaGc.ts": { calls: 2, names: true, why: "the close-time media and cache sweeps" },
  "src/tools/import.ts": {
    calls: 6,
    names: true,
    why: "an abandoned import's own bytes; also a download's own temp file (2), a spooled copy the import did not need, a tool execution's own run folder (its output filed, its command failed, or the person stopped it) and that execution's copy for the library when it was not filed",
  },
  "src/tools/library.ts": {
    calls: 7,
    names: true,
    why: "an unused item's bytes, a deleted folder's members, a rescan's duplicate, a file a delete could not remove that a rescan finds; also the thumbnails of items the person deleted (3), rebuilt from their media on demand",
  },
  "src/tools/libraryRemove.ts": {
    calls: 1,
    why: "the one removal of a library file a delete reports: it lets the index go of the file, tries again and checks the file is gone; its callers judge what the project names",
  },
  "src/lib/mediaLink.ts": {
    calls: 3,
    why: "a copy into the project's own temp file (2), and the copy its turn moved under the library's name when that turn's catalog write did not land",
  },
  "src/tools/projectTemps.ts": {
    calls: 1,
    why: "a temp nothing has written for ten minutes, judged by its name, never a finished file",
  },
  "src/tools/store.ts": {
    calls: 7,
    why: "an atomic write's own temp file, and remove() and removeFile() themselves (removeFile falls back to remove where the platform has no file-only removal)",
  },
  "src/tools/appCache.ts": { calls: 2, why: "the app-wide cache, outside every project" },
  "src/tools/workFolder.ts": {
    calls: 1,
    why: "earlier launches' work folders, outside every project",
  },
  "src/tools/project.ts": { calls: 1, why: "a project folder the person chose to delete" },
  "src/tools/projectLock.ts": { calls: 1, why: "the project's own lock file" },
  "src/store/transcriptFile.ts": { calls: 2, why: "a chat the person deleted, and its summary" },
  "src/store/speechWake.ts": { calls: 1, why: "an entry of an in-memory list, not a file" },
  "src/media/recordSave.ts": { calls: 4, why: "a recording's own raw and converted files" },
  "src/media/seenPicture.ts": {
    calls: 1,
    why: "its own probe output in the work folder, once read or failed",
  },
  "src/media/transcode.ts": { calls: 2, why: "its own output, when the conversion failed" },
  "src/tools/assScratch.ts": { calls: 1, why: "a caption run's own scratch folder" },
  "src/tools/geminiEncode.ts": { calls: 2, why: "its own temporary and staged encodes" },
  "src/tools/inspect.ts": { calls: 2, why: "its own frame output, failed or already in place" },
  "src/tools/mediaFrames.ts": {
    calls: 5,
    why: "its own temporary frames, and a one-pass look's own work folder (one per run, tempNames.ts)",
  },
  "src/tools/storyboard.ts": {
    calls: 1,
    why: "an overview sheet's own work folder (one per run, tempNames.ts)",
  },
  "src/tools/transcribe.ts": {
    calls: 10,
    why: "transcription's own outputs, markers and scratch (the voice filter's own output among them)",
  },
  "src/timeline/exportQueue.ts": { calls: 4, why: "an export's own scratch and stage" },
  "src/timeline/exportStaging.ts": { calls: 1, why: "stages an earlier export session left" },
  "src/timeline/render.ts": { calls: 1, why: "a render's own scratch folder" },
  "src/timeline/brandRecovery.ts": { calls: 1, why: "its own temporary file" },
  "src/timeline/chipTest.ts": { calls: 2, why: "the PC check's own probe files" },
  "src/timeline/pcCheckStart.ts": { calls: 1, why: "the PC check's own probe files" },
  "src/platform/pcCheckFiles.ts": { calls: 1, why: "the PC check's own probe files" },
  "src/platform/pcCheckProbe.ts": { calls: 3, why: "the PC check's own probe files" },
};

const ROOT = join(__dirname, "..", "..");

/** Every `.remove(<something>)` / `.remove?.(<something>)`, every file-only `.removeFile(<something>)`
 *  (store.ts) in the app's source, and every call of libraryRemove.ts removeLibraryFiles, counted by
 *  file (a DOM element's argument-less `.remove()` is not a delete). Tests and test helpers are not the
 *  app. */
function removalCalls(): Record<string, number> {
  const found: Record<string, number> = {};
  const call = /(?:\.remove(?:File)?(?:\?\.)?|(?<!function )\bremoveLibraryFiles)\(\s*[^)\s]/g;
  const walk = (dir: string) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, e.name);
      const rel = relative(ROOT, path).replace(/\\/g, "/");
      if (e.isDirectory()) {
        if (rel !== "src/test" && e.name !== "__fixtures__") walk(path);
        continue;
      }
      if (!/\.tsx?$/.test(e.name) || /\.(test\.tsx?|e2e\.ts|d\.ts)$/.test(e.name)) continue;
      const n = (readFileSync(path, "utf8").match(call) ?? []).length;
      if (n) found[rel] = n;
    }
  };
  walk(join(ROOT, "src"));
  return found;
}

// ── each delete that judges what the project names ──────────────────────────────────────────────

const P = "D:/ArtDaddy/projects/sites";
const CATALOG = joinPath(P, INTERNAL_DIR, "library.json");
const TIMELINE = joinPath(P, INTERNAL_DIR, "timeline.json");
const OPEN_CHAT = joinPath(P, INTERNAL_DIR, "transcript.json");
const PUT_AWAY = joinPath(P, INTERNAL_DIR, "chat", "sessions", "c0ffee01.json");
const SOURCES = {
  "library.json": CATALOG,
  "timeline.json": TIMELINE,
  "the open chat": OPEN_CHAT,
  "a chat put away": PUT_AWAY,
};

const enc = (s: string) => new TextEncoder().encode(s);
const idOf = (bytes: Uint8Array) =>
  `media_${createHash("sha256").update(bytes).digest("hex").slice(0, 12)}`;
const row = (id: string, extra: object = {}) => ({
  id,
  filename: "take.mp4",
  path: `library/${id}.mp4`,
  kind: "video",
  ...extra,
});
const catalog = (rows: object[]) => JSON.stringify({ version: 1, clips: rows, folders: [] });
const emptyTimeline = JSON.stringify({ tracks: [] });
/** A chat whose checkpoint and tool frames name `mention`, as the reference reader reads them. */
const chatNaming = (mention: string) =>
  JSON.stringify({
    requests: [
      {
        id: "t1",
        checkpoint: { timeline: { tracks: [{ clips: [{ media_ref: mention }] }] } },
        response: [{ kind: "tool_result", frame_refs: [{ path: mention }] }],
      },
    ],
  });
/** The same text cut short: it named `mention`, and no reader can say so any more. */
const damagedNaming = (mention: string) => chatNaming(mention).slice(0, -4);

function libraryOp(store: ProjectStoreAccess, args: Record<string, unknown>): Promise<unknown> {
  const reg = new ClientToolRegistry();
  const ctx = {
    store,
    runner: { run: async () => ({ code: 0, stdout: "", stderr: "" }) },
  } as ClientToolContext;
  registerLibraryTools(reg, () => ctx);
  return reg.run("library_op", args);
}

interface Site {
  name: string;
  /** The file whose delete it runs. */
  file: string;
  /** A healthy project where nothing but the site's own state names the file: what references call
   *  the file, where it is, and how to run the delete. */
  seed(d: ProjectDisk): { mention: string; target: string; run(): Promise<unknown> };
}

const SITES: Site[] = [
  {
    name: "the close-time media sweep",
    file: "src/tools/mediaGc.ts",
    seed: (d) => {
      d.put(CATALOG, catalog([]));
      d.put(TIMELINE, emptyTimeline);
      const id = "media_00000000aaaa";
      const target = joinPath(P, "library", `${id}.mp4`);
      d.put(target, "bytes");
      return { mention: id, target, run: () => sweepOwnedMedia(new ProjectStoreAccess(P, d)) };
    },
  },
  {
    name: "the close-time cache sweep",
    file: "src/tools/mediaGc.ts",
    seed: (d) => {
      d.put(CATALOG, catalog([]));
      d.put(TIMELINE, emptyTimeline);
      const target = joinPath(P, INTERNAL_DIR, "cache", "inspect", "mf_00000000aaaa.jpg");
      d.put(target, "a frame");
      return {
        mention: "mf_00000000aaaa.jpg",
        target,
        run: () => sweepArtifactCache(new ProjectStoreAccess(P, d)),
      };
    },
  },
  {
    name: "an import abandoned because the project closed",
    file: "src/tools/import.ts",
    seed: (d) => {
      d.put(TIMELINE, emptyTimeline); // and no catalog yet
      const bytes = enc("the only copy of a take");
      const store = new ProjectStoreAccess(P, d);
      return {
        mention: idOf(bytes),
        target: joinPath(P, "library", `${idOf(bytes)}.mp4`),
        run: async () => {
          endProjectSession(P); // the project closed while the import ran
          await registerLibraryClip(store, bytes, "take.mp4", "video").catch(() => undefined);
        },
      };
    },
  },
  {
    name: "deleting an item no clip uses",
    file: "src/tools/library.ts",
    seed: (d) => {
      const id = "media_00000000bbbb";
      d.put(CATALOG, catalog([row(id)]));
      d.put(TIMELINE, emptyTimeline);
      const target = joinPath(P, "library", `${id}.mp4`);
      d.put(target, "bytes");
      const store = new ProjectStoreAccess(P, d);
      return { mention: id, target, run: () => libraryOp(store, { action: "delete", id }) };
    },
  },
  {
    name: "deleting a folder with what is in it",
    file: "src/tools/library.ts",
    seed: (d) => {
      const id = "media_00000000cccc";
      d.put(CATALOG, catalog([row(id, { folder: "takes" })]));
      d.put(TIMELINE, emptyTimeline);
      const target = joinPath(P, "library", `${id}.mp4`);
      d.put(target, "bytes");
      const store = new ProjectStoreAccess(P, d);
      return {
        mention: id,
        target,
        run: () => libraryOp(store, { action: "delete_folder", folder: "takes", force: true }),
      };
    },
  },
  {
    name: "a rescan finding the same bytes under another name",
    file: "src/tools/library.ts",
    seed: (d) => {
      const bytes = enc("a take dropped into the folder twice");
      d.put(CATALOG, catalog([]));
      d.put(TIMELINE, emptyTimeline);
      d.put(joinPath(P, "library", `${idOf(bytes)}.mp4`), bytes);
      const target = joinPath(P, "library", "take-copy.mp4");
      d.put(target, bytes);
      const store = new ProjectStoreAccess(P, d);
      return { mention: "take-copy", target, run: () => libraryOp(store, { action: "rescan" }) };
    },
  },
  {
    // A delete another program kept from removing the file left it for the session; a rescan
    // removes it then, unless the project names it again (art-daddy/backlog#824).
    name: "a rescan finding a file a delete could not remove",
    file: "src/tools/library.ts",
    seed: (d) => {
      __resetKeptAfterDelete();
      const bytes = enc("a take another program held while it was deleted");
      const id = idOf(bytes);
      d.put(CATALOG, catalog([]));
      d.put(TIMELINE, emptyTimeline);
      const target = joinPath(P, "library", `${id}.mp4`);
      d.put(target, bytes);
      const store = new ProjectStoreAccess(P, d);
      return {
        mention: id,
        target,
        run: async () => {
          const remove = d.remove.bind(d);
          d.remove = async () => {
            throw new Error(
              "The process cannot access the file because it is being used by another process. (os error 32)",
            );
          };
          try {
            await removeLibraryFiles(store, [`library/${id}.mp4`], {
              remember: true,
              retryDelaysMs: [],
            });
          } finally {
            d.remove = remove;
          }
          await libraryOp(store, { action: "rescan" });
        },
      };
    },
  },
];

interface Case {
  name: string;
  apply(d: ProjectDisk, mention: string): void;
  kept: boolean;
}
const CASES: Case[] = [
  { name: "nothing else names it: it goes", apply: () => undefined, kept: false },
  { name: "the open chat names it", apply: (d, m) => d.put(OPEN_CHAT, chatNaming(m)), kept: true },
  { name: "a chat put away names it", apply: (d, m) => d.put(PUT_AWAY, chatNaming(m)), kept: true },
  ...Object.entries(SOURCES).flatMap(([source, path]): Case[] => [
    {
      name: `${source} is damaged in place`,
      apply: (d, m) => d.put(path, damagedNaming(m)),
      kept: true,
    },
    {
      name: `a damaged copy of ${source} is kept aside`,
      apply: (d, m) => d.put(setAsidePath(path, 1700000000000), damagedNaming(m)),
      kept: true,
    },
  ]),
];

describe("every delete that relies on 'nothing names this file'", () => {
  it("every removal call in src is classified, and each that judges what the project names asks projectReferences and runs below", () => {
    expect(removalCalls()).toEqual(
      Object.fromEntries(Object.entries(REMOVALS).map(([file, r]) => [file, r.calls])),
    );
    for (const [file, r] of Object.entries(REMOVALS)) {
      if (!r.names) continue;
      expect(readFileSync(join(ROOT, file), "utf8"), file).toContain("projectReferences(");
      expect(
        SITES.map((s) => s.file),
        file,
      ).toContain(file);
    }
  });

  describe.each(SITES)("$name", (site) => {
    it.each(CASES)("$name", async (c) => {
      const d = new ProjectDisk();
      const { mention, target, run } = site.seed(d);
      c.apply(d, mention);
      await run();
      expect(d.bytes(target) !== undefined, c.kept ? "kept" : "removed").toBe(c.kept);
    });
  });
});
