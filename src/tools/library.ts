// library_op (client tool): read/write the per-project asset library — the
// catalog of every clip/image/audio in the project (`internals/library.json`) plus
// the folders/tags/notes the agent assigns. A faithful TS port of the server
// `Library` (src/akaru/library.py): the catalog is canonical, folders are
// pure metadata path-strings, ids are content hashes (`media_<sha256[:12]>`), and
// `delete` refuses to remove a clip still referenced by the timeline unless
// forced. Runs entirely on the desktop client against the co-located project dir.
import type { ClientToolContext } from "./context";
import { isMutationRejected, runProjectMutation } from "./coordinator";
import type { ClientToolRegistry } from "./registry";
import { unresolvedRef } from "./refState";
import { importingField, importingFor, importingMatch, mergeImporting } from "./importing";
import {
  INTERNAL_DIR,
  clipAbs,
  isAbsolutePath,
  joinPath,
  type LibraryClip,
  type ProjectStoreAccess,
} from "./store";
import {
  applyTaggedInGate,
  loadTimeline,
  overwriteTimeline,
  revertTaggedInGate,
  type Mutate,
} from "../timeline/engine";
import type { Timeline } from "../timeline/model";
import { newMainTrackGaps } from "../timeline/gaps";
import { settleTransitions } from "../timeline/settleTransitions";
import type { ProjectDocument } from "../project/ProjectDocument";
import { VIDEO_EXTS } from "../media/formats";
import { isAppleDoubleHead, isAppleDoubleName } from "../media/appleDouble";
import { writeLibraryCatalog } from "./libraryCatalog";
import { fileIdentity, nameKey, presenceOf, removeLibraryFiles } from "./libraryRemove";
import { projectReferences, type ProjectReferences } from "./mediaGc";

type Result = Record<string, unknown>;
type Args = Record<string, unknown>;
const NOT_READY: Result = { ok: false, error: "client tool runtime not ready" };

const VIDEO_EXT = new Set(VIDEO_EXTS.map((e) => `.${e}`));

interface Catalog {
  version: number;
  clips: LibraryClip[];
  folders: string[];
}

// ── helpers ─────────────────────────────────────────────────────────

function extOf(name: string): string {
  const m = /\.[a-z0-9]+$/i.exec(name.replace(/\\/g, "/"));
  return m ? m[0].toLowerCase() : "";
}

/** Clean a folder path: trim, normalize backslashes, collapse repeated slashes,
 *  drop leading/trailing slash. Empty / undefined → "" (root). */
function normalizeFolder(folder: unknown): string {
  if (folder === null || folder === undefined) return "";
  let s = String(folder)
    .replace(/\\/g, "/")
    .trim()
    .replace(/^\/+|\/+$/g, "");
  while (s.includes("//")) s = s.replace(/\/\//g, "/");
  return s;
}

/** "a/b/c" → ["a", "a/b", "a/b/c"]. Empty → []. */
function folderAncestors(folder: string): string[] {
  const f = normalizeFolder(folder);
  if (!f) return [];
  const parts = f.split("/");
  return parts.map((_, i) => parts.slice(0, i + 1).join("/"));
}

function catalogPath(store: ProjectStoreAccess): string {
  return joinPath(store.projectDir, INTERNAL_DIR, "library.json");
}

async function readCatalog(store: ProjectStoreAccess): Promise<Catalog> {
  const data = await store.readJson<Partial<Catalog>>(catalogPath(store), {});
  return {
    version: data.version ?? 1,
    clips: Array.isArray(data.clips) ? data.clips : [],
    folders: Array.isArray(data.folders) ? data.folders : [],
  };
}

async function writeCatalog(store: ProjectStoreAccess, cat: Catalog): Promise<void> {
  // Honor session liveness (the post-eviction belt): a catalog write for a closed/superseded session is
  // ABANDONED, never torn, so a stale store (a zombie op past the close drain window) can't publish into
  // a project the user left. Inside a gate lease sessionLive is always true, so this only bites the
  // no-document fallback + bare-store cascade paths — the SAME guard saveTimeline uses for timeline.json.
  await writeLibraryCatalog(store, cat);
}

/** The last segment of a catalog path (`library/<id><ext>` -> `<id><ext>`). */
const fileName = (p: string): string => p.slice(p.replace(/\\/g, "/").lastIndexOf("/") + 1);

/** A library row's file as an absolute path (an owned file lives in the project, a linked one where it is). */
const fileOf = (store: ProjectStoreAccess, rel: string): string =>
  isAbsolutePath(rel) ? joinPath(rel) : joinPath(store.projectDir, rel);

// Why a deleted item's file stays on the disk when no removal was tried (art-daddy/backlog#824).
const LINKED_KEPT =
  "it is the person's own file, linked where it is: only the library entry was removed";
const STILL_NAMED =
  "something the project keeps still names it (an undo step, the timeline or a chat's checkpoint); it is removed when the project closes if nothing names it then";
const CANNOT_SAY =
  "one of the project's files cannot be read, or was kept aside damaged, so nothing can show that the file is no longer needed";
const KEPT_FOR_UNDO =
  "kept so undo can bring the item back; it is removed when the project closes if nothing names it then";
/** Why a rescan leaves a duplicate: the copy under the canonical name went, or changed, after the rescan read it. */
const ONLY_COPY =
  "the copy under the canonical name is gone or changed since the rescan read it, so this file may be the only copy: it was left as it is";

/** Why the library file at `rel` must stay, by the one answer the close sweeps use (mediaGc.ts projectReferences):
 *  something the project keeps names it, or one of the project's files cannot say; null when nothing does. */
async function keptBecause(store: ProjectStoreAccess, rel: string): Promise<string | null> {
  const refs = await projectReferences(store).catch(() => null);
  if (!refs) return CANNOT_SAY;
  return refs.names(fileName(rel)) ? STILL_NAMED : null;
}

/** Cascade delete (Phase 7): removing a library item ALSO removes every clip that uses it, across the
 *  timeline, as ONE undo entry (parity with established NLEs — no force gate). When a project is OPEN the clip
 *  removal + the catalog-item removal are coupled through a composite undo slot: undo restores BOTH,
 *  redo re-removes BOTH. Owned bytes are KEPT (deferred GC) so the undo has something to restore — the
 *  close sweep collects them only once no undo/redo/checkpoint can reference them. A bare store (no
 *  open document) cascades on disk without undo. EXTERNAL (referenced-in-place) media is NEVER
 *  physically deleted — only unlinked. */
async function cascadeDelete(
  store: ProjectStoreAccess,
  doc: ProjectDocument | null,
  args: Args,
): Promise<Result> {
  const cat = await readCatalog(store);
  const id = String(args.id ?? "").trim();
  const row = cat.clips.find((c) => c.id === id);
  if (!row) return { ok: false, error: `delete: unknown clip id ${id}` };
  const external = row.external === true;

  // The current timeline (loadTimeline = the open document's in-memory authority when open+edited,
  // else disk) + every media_ref that resolves to this item (its raw path + any ref resolving to the
  // same absolute file, so both stored forms match).
  let timeline: Timeline | null = null;
  try {
    timeline = await loadTimeline(store);
  } catch {
    timeline = null;
  }
  const matchRefs = new Set<string>([row.path]);
  const targetAbs = await store.resolveRef(row.path);
  if (timeline) {
    for (const tr of timeline.tracks ?? []) {
      for (const cl of tr.clips ?? []) {
        const src = cl.media_ref;
        if (typeof src !== "string" || !src || matchRefs.has(src)) continue;
        const abs = await store.resolveRef(src);
        if (abs && targetAbs && abs === targetAbs) matchRefs.add(src);
      }
    }
  }
  const isUsing = (c: { media_ref?: unknown }): boolean =>
    typeof c.media_ref === "string" && matchRefs.has(c.media_ref);
  let usingClips = 0;
  if (timeline)
    for (const tr of timeline.tracks ?? [])
      for (const cl of tr.clips ?? []) if (isUsing(cl)) usingClips++;

  const removeUsing: Mutate = (t) => {
    for (const tr of t.tracks ?? []) if (tr.clips) tr.clips = tr.clips.filter((c) => !isUsing(c));
  };
  const thumb = joinPath(store.projectDir, INTERNAL_DIR, "cache", "thumbnails", `${id}.jpg`);
  const dropRow = (): void => {
    cat.clips = cat.clips.filter((c) => c.id !== id);
  };

  if (usingClips > 0 && doc) {
    // COMPOSITE cascade: remove using clips (a tagged undo slot) + the catalog item as ONE undo entry.
    // Owned bytes are KEPT so undo can restore; external is never touched.
    const tag = `libdel:${id}:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`;
    const applied = await applyTaggedInGate(store, doc, "library.delete", removeUsing, tag);
    if (!applied.ok)
      return { ok: false, error: `delete: could not remove using clips — ${applied.error}` };
    // The timeline half is applied (a tagged undo slot). Publish the catalog half; if it FAILS, cleanly
    // REVERT the timeline (discard the tagged slot, no phantom redo entry) so the tool's {ok:false} is
    // truthful — neither half changed (blocker 3). Crash-level two-file atomicity (a process death
    // BETWEEN the timeline persist and the catalog write) stays deferred (IDEA-CLIENT-PERSIST-001).
    try {
      dropRow();
      await writeCatalog(store, cat);
    } catch (e) {
      revertTaggedInGate(store, doc, tag);
      return {
        ok: false,
        error: `delete: could not update the library catalog (${String(e)}) — no changes were made`,
      };
    }
    await store.remove(thumb).catch(() => undefined);
    const restoreRow: LibraryClip = { ...row };
    doc.registerComposite(tag, {
      onUndo: async () => {
        const c = await readCatalog(store);
        if (!c.clips.some((x) => x.id === id)) {
          c.clips.push(restoreRow);
          await writeCatalog(store, c);
        }
      },
      onRedo: async () => {
        const c = await readCatalog(store);
        c.clips = c.clips.filter((x) => x.id !== id);
        await writeCatalog(store, c);
      },
    });
    // What the clips' removal left behind them (transitions dropped or shortened, black on the main track).
    const settled = Array.isArray(applied.receipt.notes) ? applied.receipt.notes : [];
    return {
      ok: true,
      id,
      removed_clips: usingClips,
      removed_file: null,
      kept_file: fileOf(store, row.path),
      kept_reason: external ? LINKED_KEPT : KEPT_FOR_UNDO,
      unlinked_external: external,
      undoable: true,
      ...(settled.length ? { notes: settled } : {}),
    };
  }

  // Bare store WITH references (no session/undo): cascade on disk so no dangling ref survives. It writes without the
  // edit pipeline, so it says what the removal left behind itself: transitions (art-daddy/backlog#748) and gaps (#1109).
  let notes: string[] = [];
  if (usingClips > 0 && timeline) {
    const before = structuredClone(timeline);
    removeUsing(timeline);
    notes = [...settleTransitions(timeline), ...newMainTrackGaps(before, timeline)];
    await overwriteTimeline(store, timeline);
  }

  // Unused item (or the bare-store cascade above): drop the catalog row, then remove its owned bytes
  // only when nothing else the project keeps names them (the timeline, any chat's checkpoints, and
  // none of them damaged or kept aside: the one answer the close sweeps use); otherwise the close
  // sweep collects them once nothing does. External unlinks only (its source file is the user's,
  // never deleted). The file is reported removed only once it is gone: one something still holds
  // stays, and the reply says so, with why (art-daddy/backlog#824).
  dropRow();
  await writeCatalog(store, cat);
  const why = external ? LINKED_KEPT : await keptBecause(store, row.path);
  const [removal] = why === null ? await removeLibraryFiles(store, [row.path]) : [];
  await store.remove(thumb).catch(() => undefined);
  return {
    ok: true,
    id,
    removed_clips: usingClips,
    removed_file: removal?.removed ? removal.file : null,
    ...(removal?.removed
      ? {}
      : {
          kept_file: removal?.file ?? fileOf(store, row.path),
          kept_reason: why ?? removal?.reason ?? "the file could not be removed",
        }),
    unlinked_external: external,
    ...(notes.length ? { notes } : {}),
  };
}

function sha256Hex(bytes: Uint8Array): Promise<string> {
  return crypto.subtle.digest("SHA-256", bytes as BufferSource).then((digest) =>
    Array.from(new Uint8Array(digest))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join(""),
  );
}

function listClips(cat: Catalog, folderArg: unknown, recursive: boolean): LibraryClip[] {
  if (folderArg === null || folderArg === undefined) return cat.clips;
  const folder = normalizeFolder(folderArg);
  if (!recursive) return cat.clips.filter((c) => normalizeFolder(c.folder) === folder);
  if (!folder) return cat.clips;
  const prefix = `${folder}/`;
  return cat.clips.filter((c) => {
    const f = normalizeFolder(c.folder);
    return f === folder || f.startsWith(prefix);
  });
}

// ── op dispatch ─────────────────────────────────────────────────────

async function libraryOp(args: Args, ctx: ClientToolContext | null): Promise<Result> {
  if (!ctx) return NOT_READY;
  const store = ctx.store;
  const action = String(args.action ?? "").trim();
  if (!action) return { ok: false, error: "an 'action' is required" };

  // `add` was REMOVED from the contract (CONTRACT_VERSION 1.2.0): importing media is now the sole
  // job of import_media (source.url / source.bytes / source.path — a local file or directory linked
  // in place). A stale server that still emits `add` (mixed-version skew) is REJECTED here with a
  // redirect rather than silently mutating, so the single-import-door invariant holds client-side too.
  if (action === "add") {
    return {
      ok: false,
      error:
        "library_op 'add' was removed — use import_media to bring media into the library (source.url, source.bytes, or source.path for a local file/directory linked in place).",
    };
  }

  // Read-only actions never write the catalog, so keep them lock-free (an agent
  // `list` shouldn't wait behind a background write).
  const readOnly = action === "list" || action === "get" || action === "resolve";
  if (readOnly) return runLibraryOp(store, args, action, null, ctx.surface);
  // Every catalog WRITE commits through the shared project-mutation executor (runProjectMutation) —
  // the open document's MutationGate, the SAME boundary as timeline edits, so a library change
  // serializes in ONE domain, is rejected when the project is closing / the agent origin was
  // superseded, and advances the revision only on a real change. runLibraryOp does not self-lock, so
  // it nests safely; the lock fallback covers a bare store / the pre-publish window.
  try {
    return await runProjectMutation(
      store.projectDir,
      `library.${action}`,
      async (doc, gctx) => {
        const r = await runLibraryOp(store, args, action, doc);
        if (r.ok) gctx?.markCommitted(); // a real catalog change advances the document revision
        return r;
      },
      { origin: ctx.origin, signal: ctx.signal },
    );
  } catch (e) {
    if (isMutationRejected(e))
      return { ok: false, error: `${action}: not written — the project is closing` };
    throw e;
  }
}

async function runLibraryOp(
  store: ProjectStoreAccess,
  args: Args,
  action: string,
  doc: ProjectDocument | null = null,
  surface?: ClientToolContext["surface"],
): Promise<Result> {
  // What is importing is read on both sides of the catalog read (tools/importing.ts), so a file landing or starting during it is never in neither.
  const importingBefore = action === "list" ? importingFor(store) : [];
  const cat = await readCatalog(store);
  const findRow = (id: string) => cat.clips.find((c) => c.id === id);
  const addFolders = (folder: string) => {
    if (!folder) return;
    const set = new Set(cat.folders);
    for (const anc of folderAncestors(folder)) set.add(anc);
    cat.folders = [...set].sort();
  };

  switch (action) {
    case "list": {
      const recursive = args.recursive !== false;
      const clips = listClips(cat, args.folder, recursive);
      // Flag EXTERNAL (referenced-in-place) clips whose source file has gone
      // missing, so the UI / model can surface "media offline" instead of a
      // silent failure. Copied clips live in the project and are never offline.
      const offline = new Set(await store.libraryOffline());
      const annotated = clips.map((c) => (c.external ? { ...c, offline: offline.has(c.id) } : c));
      // Files the person is still importing are not clips yet; without this an empty list reads as an empty library (UJ-088).
      return {
        ok: true,
        clips: annotated,
        ...importingField(mergeImporting(importingBefore, importingFor(store))),
      };
    }

    case "get": {
      const id = String(args.id ?? "").trim();
      const clip = findRow(id);
      return clip ? { ok: true, clip } : { ok: false, error: `unknown clip id ${id}` };
    }

    case "update":
    case "move": {
      const id = String(args.id ?? "").trim();
      const row = findRow(id);
      if (!row) return { ok: false, error: `update: unknown clip id ${id}` };
      const filename = action === "move" ? undefined : args.filename;
      const folder = args.folder;
      if (filename !== undefined && filename !== null)
        row.filename = String(filename).trim() || row.filename;
      if (folder !== undefined) {
        row.folder = normalizeFolder(folder);
        addFolders(String(row.folder));
      }
      if (action === "update") {
        if (Array.isArray(args.tags))
          row.tags = args.tags.map((t) => String(t).trim()).filter(Boolean);
        if (args.notes !== undefined && args.notes !== null) row.notes = String(args.notes);
      }
      await writeCatalog(store, cat);
      return { ok: true, clip: row };
    }

    case "delete":
      // Cascade delete (Phase 7): remove the item AND every clip using it as ONE undo entry (other NLEs
      // parity — no force gate). Self-contained (its own catalog read/write + composite undo), so it
      // returns before the shared `cat` above is used for this action.
      return cascadeDelete(store, doc, args);

    case "create_folder": {
      const folder = normalizeFolder(args.folder);
      if (!folder) return { ok: false, error: "create_folder: name is empty" };
      addFolders(folder);
      await writeCatalog(store, cat);
      return { ok: true, folders: cat.folders };
    }

    case "rename_folder": {
      const oldF = normalizeFolder(args.old);
      const newF = normalizeFolder(args.new);
      if (!oldF) return { ok: false, error: "rename_folder: old name is empty" };
      if (!newF) return { ok: false, error: "rename_folder: new name is empty" };
      let moved = 0;
      for (const row of cat.clips) {
        const f = normalizeFolder(row.folder);
        if (f === oldF) {
          row.folder = newF;
          moved++;
        } else if (f.startsWith(`${oldF}/`)) {
          row.folder = newF + f.slice(oldF.length);
          moved++;
        }
      }
      const folders = new Set(cat.folders.filter((f) => f !== oldF && !f.startsWith(`${oldF}/`)));
      for (const anc of folderAncestors(newF)) folders.add(anc);
      for (const row of cat.clips) {
        const f = normalizeFolder(row.folder);
        for (const anc of folderAncestors(f)) folders.add(anc);
      }
      cat.folders = [...folders].sort();
      await writeCatalog(store, cat);
      return { ok: true, old: oldF, new: newF, clips_moved: moved };
    }

    case "delete_folder": {
      const folder = normalizeFolder(args.folder);
      if (!folder) return { ok: false, error: "delete_folder: name is empty" };
      const prefix = `${folder}/`;
      const members = cat.clips.filter((c) => {
        const f = normalizeFolder(c.folder);
        return f === folder || f.startsWith(prefix);
      });
      const force = args.force === true;
      if (members.length && !force) {
        return {
          ok: false,
          error: `delete_folder: ${folder} contains ${members.length} clip(s); move them out first or pass force=true.`,
        };
      }
      const removedIds = members.map((m) => m.id);
      const removed = new Set(removedIds);
      cat.clips = cat.clips.filter((c) => !removed.has(c.id));
      cat.folders = cat.folders.filter((f) => f !== folder && !f.startsWith(prefix));
      await writeCatalog(store, cat);
      // The rows are gone first; an owned member's bytes then go only when nothing else the project
      // keeps names them (the close sweep collects the rest once nothing does). External members
      // unlink only; never touch the user's original file. Every member whose file stays is listed in
      // `kept_files`, with why (art-daddy/backlog#824).
      const refs = await projectReferences(store).catch(() => null);
      const why = (m: LibraryClip): string | null =>
        m.external
          ? LINKED_KEPT
          : !refs
            ? CANNOT_SAY
            : refs.names(fileName(m.path))
              ? STILL_NAMED
              : null;
      const owned = members.filter((m) => why(m) === null);
      const removals = await removeLibraryFiles(
        store,
        owned.map((m) => m.path),
      );
      const keptFiles = [
        ...members.flatMap((m) => {
          const reason = why(m);
          return reason === null ? [] : [{ id: m.id, file: fileOf(store, m.path), reason }];
        }),
        ...removals.flatMap((r, i) =>
          r.removed
            ? []
            : [
                {
                  id: owned[i].id,
                  file: r.file,
                  reason: r.reason ?? "the file could not be removed",
                },
              ],
        ),
      ];
      for (const m of members)
        await store
          .remove(joinPath(store.projectDir, INTERNAL_DIR, "cache", "thumbnails", `${m.id}.jpg`))
          .catch(() => undefined);
      return {
        ok: true,
        folder,
        removed_clip_ids: removedIds,
        ...(keptFiles.length ? { kept_files: keptFiles } : {}),
      };
    }

    case "rescan": {
      const dir = joinPath(store.projectDir, "library");
      const added: string[] = [];
      const removedDups: string[] = [];
      // The duplicates this rescan could not remove: they stay on the disk, with why (art-daddy/backlog#824).
      const keptFiles: { file: string; reason: string }[] = [];
      const existing = new Set(cat.clips.map((c) => c.id));
      // Files this rescan put under their canonical name: a later copy of the same bytes has that one to stay.
      const placed = new Set<string>();
      let refs: ProjectReferences | null | undefined;
      if (store.canRescanLibrary) {
        let entries: { name: string; isDirectory: boolean }[] = [];
        try {
          entries = await store.readDir(dir);
        } catch {
          entries = [];
        }
        for (const e of entries) {
          if (e.isDirectory) continue;
          const ext = extOf(e.name);
          if (!VIDEO_EXT.has(ext)) continue;
          // The hidden `._` file a Mac leaves beside each file in a folder it opens (media/appleDouble.ts) is never media: it
          // is left where it is, neither taken in nor renamed, by its name or, under any name, by what it holds.
          if (isAppleDoubleName(e.name)) continue;
          let abs = joinPath(dir, e.name);
          // What the file held, from one read between two looks at it: a file that changed while it was read is left
          // for the next rescan, and its hash is bound to when it was written (art-daddy/backlog#824).
          const before = await store.fileStamp(abs).catch(() => null);
          let bytes: Uint8Array;
          try {
            bytes = await store.readBytes(abs);
          } catch {
            continue;
          }
          if (isAppleDoubleHead(bytes)) continue;
          const after = await store.fileStamp(abs).catch(() => null);
          if (
            (before === null) !== (after === null) ||
            (before &&
              after &&
              (before.size !== after.size ||
                before.mtimeMs !== after.mtimeMs ||
                before.size !== bytes.length))
          )
            continue;
          const sha = await sha256Hex(bytes);
          const cid = `media_${sha.slice(0, 12)}`;
          const canonical = `${cid}${ext}`;
          if (e.name !== canonical) {
            const canonAbs = joinPath(dir, canonical);
            // A duplicate needs another copy that stays: a separate entry of the folder under the canonical name (not
            // this file spelled otherwise, which a disk that ignores case finds under either name), holding the same
            // bytes. Only then may this copy go, and only when nothing the project keeps names it (a clip or a chat
            // may point at the name it has).
            const separate =
              placed.has(canonical) || entries.some((x) => !x.isDirectory && x.name === canonical);
            if (separate) {
              const other = await fileIdentity(store, canonAbs);
              if (other?.sha256 === sha && other.size === bytes.length) {
                if (refs === undefined) refs = await projectReferences(store).catch(() => null);
                if (refs && !refs.names(e.name)) {
                  const rel = `library/${e.name}`;
                  // Tried once, as before, and only while the copy that stays is still there, as it was read, right
                  // before the removal: without it, this copy may be the only one.
                  const [dup] = await removeLibraryFiles(store, [rel], {
                    known: new Map([
                      [rel, { size: bytes.length, sha256: sha, mtimeMs: before?.mtimeMs ?? null }],
                    ]),
                    lastCheck: async () => {
                      const now = await presenceOf(store, canonAbs);
                      return now.state === "present" &&
                        !now.folder &&
                        (now.size === null || now.size === other.size) &&
                        (now.mtimeMs === null ||
                          other.mtimeMs === null ||
                          now.mtimeMs === other.mtimeMs)
                        ? null
                        : ONLY_COPY;
                    },
                  });
                  if (dup.removed) removedDups.push(e.name);
                  else
                    keptFiles.push({
                      file: e.name,
                      reason: dup.reason ?? "the file could not be removed",
                    });
                }
              }
              continue;
            }
            const there = await presenceOf(store, canonAbs);
            if (
              there.state === "present" &&
              !there.folder &&
              nameKey(e.name) === nameKey(canonical)
            ) {
              // This very file, which the disk also finds under the canonical spelling: no copy to remove.
              abs = canonAbs;
            } else if (there.state === "absent" && store.canRename) {
              try {
                await store.rename(abs, canonAbs);
                abs = canonAbs;
                placed.add(canonical);
              } catch {
                continue;
              }
            } else {
              // Nothing to rename it with, or something under the canonical name the folder did not list, or a look the
              // disk refused: left as it is for the next rescan.
              continue;
            }
          }
          if (existing.has(cid)) continue;
          cat.clips.push({
            id: cid,
            filename: canonical,
            path: `library/${canonical}`,
            kind: "video",
            size_bytes: bytes.length,
            added_by: "rescan",
          });
          existing.add(cid);
          added.push(cid);
        }
      }
      const keep: LibraryClip[] = [];
      const removedRows: string[] = [];
      const offlineExternal: string[] = [];
      for (const row of cat.clips) {
        if (row.external) {
          // A referenced-in-place clip is a link, not bytes we own: a missing source
          // means "offline" (drive unplugged), NOT gone. Keep the row + flag it.
          keep.push(row);
          if (await store.isOffline(row)) offlineExternal.push(row.id);
        } else if (
          !row.path ||
          (await presenceOf(store, clipAbs(store.projectDir, row))).state === "absent"
        ) {
          // A genuinely-orphaned copy: the disk proves nothing is under its name. One the disk refused a look at,
          // or a listing left out, keeps its row (art-daddy/backlog#824).
          removedRows.push(row.id);
        } else {
          keep.push(row);
        }
      }
      cat.clips = keep;
      await writeCatalog(store, cat);
      return {
        ok: true,
        added,
        removed_catalog_rows: removedRows,
        removed_dup_files: removedDups,
        offline_external: offlineExternal,
        ...(keptFiles.length ? { kept_files: keptFiles } : {}),
      };
    }

    case "resolve": {
      const ref = String(args.id ?? args.id_or_path ?? args.path ?? "").trim();
      if (!ref) return { ok: false, error: "resolve: an id or path is required" };
      // A library row can exist without a file to read: media still being made, a generation that
      // failed, a linked file the user moved. Handing back its path as "resolved" is a path nothing
      // can open; say what is true, the way every tool that takes a ref says it.
      if ((await store.pendingMedia(ref)) || (await store.offlineMedia(ref)))
        return {
          ok: false,
          ...(await unresolvedRef({ store, surface }, ref, `resolve: unknown library id ${ref}`)),
        };
      if (ref.startsWith("media_")) {
        const row = findRow(ref);
        return row
          ? { ok: true, path: row.path }
          : { ok: false, error: `resolve: unknown library id ${ref}` };
      }
      const abs = await store.resolveRef(ref);
      if (!abs) {
        // A name the person's import has not finished with is on its way in, not a wrong guess (UJ-088).
        if (importingMatch(store, ref))
          return {
            ok: false,
            ...(await unresolvedRef({ store, surface }, ref, `resolve: unknown library id ${ref}`)),
          };
        return {
          ok: false,
          error: `resolve: nothing in this project matches ${ref} (library ids, filenames and project-relative paths only)`,
        };
      }
      return { ok: true, path: store.toRef(abs) };
    }

    default:
      return { ok: false, error: `library_op: unknown action ${action}` };
  }
}

export function registerLibraryTools(
  registry: ClientToolRegistry,
  getCtx: () => ClientToolContext | null,
): void {
  registry.register("library_op", (a) => libraryOp(a, getCtx()));
}
