// Deferred media garbage collection (Phase 7.2): a cascade delete keeps a used item's OWNED bytes so
// an in-session Undo can restore it. Those bytes become collectable only once NO reference can bring
// them back. This runs at project CLOSE, when the in-memory undo/redo stacks are discarded — so the
// ONLY things that can still restore a reference are PERSISTED: the catalog, the current timeline, and
// any chat checkpoint (the open chat's, and every chat put away beside it, which opens again). A
// file is kept if its content-hash id appears in ANY of those; everything else
// under `library/` is a safe orphan. Purely disk-based + conservative (it never removes a file whose id
// is referenced anywhere, and removes nothing while one of those sources is damaged, in place or kept
// aside as `<name>.corrupt-<time>`). EXTERNAL (referenced-in-place) media lives outside `library/` and is never
// touched here — ArtDaddy never deletes a user's own file (invariant 28/31).
import {
  INTERNAL_DIR,
  joinPath,
  KeptAsideError,
  readReferenceSource,
  setAsideOriginal,
  type DirEntry,
  type LibraryClip,
  type ProjectStoreAccess,
} from "./store";
import { chatFileId, chatSessionsDir, readChatDir } from "../store/chatFiles";
import { proxyKey } from "../preview/proxyPaths";
import { captureError } from "../observability/sentry";
import { projectIdOfDir } from "./dataRoot";
import { NAMED_AGAIN, presenceOf, removeLibraryFiles } from "./libraryRemove";
import { isTempName } from "./tempNames";

/** Add every clip `media_ref` string in a timeline-shaped value to `into`. Tolerant of `unknown`
 *  (chat checkpoints are typed loosely) + malformed shapes — a bad snapshot just contributes nothing. */
function collectRefs(tl: unknown, into: Set<string>): void {
  const tracks = (tl as { tracks?: unknown } | null | undefined)?.tracks;
  if (!Array.isArray(tracks)) return;
  for (const tr of tracks) {
    const clips = (tr as { clips?: unknown })?.clips;
    if (!Array.isArray(clips)) continue;
    for (const cl of clips) {
      const ref = (cl as { media_ref?: unknown })?.media_ref;
      if (typeof ref === "string" && ref) into.add(ref);
    }
  }
}

/** Add what a saved chat (the open one or a put-away one) can still bring back: every turn's
 *  checkpoints and frames, and the timeline its Undo restore returns to. */
function collectSessionRefs(session: unknown, into: Set<string>): void {
  const chat = session as {
    requests?: Array<{
      checkpoint?: { timeline?: unknown; timeline_after?: unknown };
      response?: unknown;
    }>;
    restore?: { before?: unknown } | null;
  };
  for (const req of chat.requests ?? []) {
    collectRefs(req.checkpoint?.timeline, into);
    collectRefs(req.checkpoint?.timeline_after, into);
    collectFrameRefs(req.response, into);
  }
  collectRefs(chat.restore?.before, into);
}

/** Why the project's files cannot say what they name, in words that carry no path: the file's own
 *  name and what is wrong with it. A filesystem error can quote the full path, and the JSON parser
 *  quotes the text it choked on (a catalog holds the absolute paths of linked media), so neither is
 *  passed on to a report. */
export class UnusableSource extends Error {
  constructor(file: string, what: string) {
    super(`${file} ${what}`);
    this.name = "UnusableSource";
  }
}

const fileOf = (path: string): string => path.slice(path.lastIndexOf("/") + 1);

/** A reference source's parsed JSON, or undefined when it is genuinely absent. Throws a path-free
 *  error when it cannot say what it names: unreadable, damaged, or a damaged copy kept aside. */
async function readSource(store: ProjectStoreAccess, path: string): Promise<unknown> {
  let text: string | null;
  try {
    text = await readReferenceSource(store, path);
  } catch (e) {
    if (e instanceof KeptAsideError) throw e; // its message holds file names only
    throw new UnusableSource(fileOf(path), "could not be read");
  }
  if (text === null) return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new UnusableSource(fileOf(path), "is damaged");
  }
}

/** Add what a saved chat can bring back, or throw when its shape cannot be read. */
function collectChatRefs(chat: unknown, file: string, refs: Set<string>): void {
  try {
    collectSessionRefs(chat, refs);
  } catch {
    throw new UnusableSource(file, "is damaged");
  }
}

/** What the project's persisted files name. */
export interface ProjectReferences {
  /** The catalog's rows, as read: the assets that are live. */
  readonly clips: LibraryClip[];
  /** True when any reference mentions `text` (a cache file's name). */
  mentions(text: string): boolean;
  /** True when the library file `name` is named: a content id (`media_<hash>`) appears anywhere in a
   *  reference; any other name is the last segment of a reference, with or without its extension. */
  names(name: string): boolean;
}

/** Every reference the project's persisted files hold — the catalog, the current on-disk timeline,
 *  and every chat's checkpoints (before/after): the open chat and each chat put away beside it.
 *  THE one answer for every delete that relies on "nothing names this file" (the close-time sweeps,
 *  an abandoned import's own bytes, a library delete, a rescan's duplicate): a delete that read
 *  fewer of them could remove what another still names (mediaGc.deleteSites.conformance.test.ts).
 *  A genuinely-ABSENT source (a fresh project has no timeline/transcript) names nothing. A source
 *  that EXISTS but is unreadable or damaged, or whose damaged copy is kept aside
 *  (`<name>.corrupt-<time>`, even once a new file was written in its place), THROWS: it may name
 *  anything, so the caller keeps everything. The earlier `readJson`-with-fallback parsed corrupt to
 *  empty, so a torn catalog looked like "no references" and its media got deleted
 *  (art-daddy/backlog#26). */
export async function projectReferences(store: ProjectStoreAccess): Promise<ProjectReferences> {
  const refs = new Set<string>();
  const internals = joinPath(store.projectDir, INTERNAL_DIR);
  const cat = await readSource(store, joinPath(internals, "library.json"));
  let clips: LibraryClip[] = [];
  if (cat !== undefined) {
    try {
      clips = (cat as { clips?: LibraryClip[] }).clips ?? [];
      for (const c of clips) if (typeof c.path === "string") refs.add(c.path);
    } catch {
      throw new UnusableSource("library.json", "is damaged");
    }
  }
  const tl = await readSource(store, joinPath(internals, "timeline.json"));
  if (tl !== undefined) collectRefs(tl, refs);
  const tr = await readSource(store, joinPath(internals, "transcript.json"));
  if (tr !== undefined) collectChatRefs(tr, "transcript.json", refs);
  // A chat put away is still restorable once it is opened again, so what it can bring back stays
  // referenced. A folder that is there but cannot be listed throws: nothing is then unnamed.
  const chatDir = chatSessionsDir(store.projectDir);
  let entries: DirEntry[] | null;
  try {
    entries = await readChatDir(store);
  } catch {
    throw new UnusableSource("the chats folder", "could not be listed");
  }
  for (const entry of entries ?? []) {
    if (entry.isDirectory) continue;
    const keptAsideFrom = setAsideOriginal(entry.name);
    if (keptAsideFrom !== null && chatFileId(keptAsideFrom))
      throw new KeptAsideError(joinPath(chatDir, keptAsideFrom), [entry.name]);
    if (!chatFileId(entry.name)) continue;
    const chat = await readSource(store, joinPath(chatDir, entry.name));
    if (chat !== undefined) collectChatRefs(chat, entry.name, refs);
  }
  // One blob, so a content-hash id substring-match keeps its file. Over-keeping (a coincidental id
  // match) is harmless; under-keeping would delete live media. A name that is not a content id
  // (`take.mp4`) is too short for a substring match: a reference names it only by that name, as
  // the last segment of its path or without its extension. Names compare the way Windows and macOS
  // compare them (either case, either form of an accented letter): a folder can list a file spelled
  // otherwise than a reference names it, and it is the same file (art-daddy/backlog#824).
  const fold = (s: string): string => s.normalize("NFC").toLowerCase();
  const blob = fold([...refs].join("\n"));
  const lastSegments = new Set(
    [...refs].map((r) => fold(r.slice(r.replace(/\\/g, "/").lastIndexOf("/") + 1))),
  );
  return {
    clips,
    mentions: (text) => blob.includes(fold(text)),
    names: (name) => {
      const n = fold(name);
      const id = n.replace(/\.[a-z0-9]+$/i, "");
      return n.startsWith("media_")
        ? blob.includes(id)
        : lastSegments.has(n) || lastSegments.has(id);
    },
  };
}

/** Report why a sweep kept everything: path-free (an UnusableSource or a KeptAsideError names
 *  files only) and keyed by the project's id, never its folder, which holds the person's name. */
function reportKeptEverything(e: unknown, scope: string, store: ProjectStoreAccess): void {
  const why =
    e instanceof UnusableSource || e instanceof KeptAsideError
      ? e
      : new UnusableSource("a project file", "could not be read");
  captureError(why, { scope, projectId: projectIdOfDir(store.projectDir) });
}

/** Add the frame files a transcript's tool results showed the model: the client-owned history
 *  re-sends them every round, so they are live for as long as the transcript names them. */
function collectFrameRefs(response: unknown, into: Set<string>): void {
  if (!Array.isArray(response)) return;
  for (const part of response) {
    const frames = (part as { frame_refs?: unknown } | null)?.frame_refs;
    if (!Array.isArray(frames)) continue;
    for (const f of frames) {
      const path = (f as { path?: unknown } | null)?.path;
      if (typeof path === "string" && path) into.add(path);
    }
  }
}

/** Close-time GC of ORPHANED owned media. Removes `library/<id><ext>` files that no PERSISTED
 *  reference — the catalog, the current on-disk timeline, or any chat checkpoint (before/after) —
 *  can restore. Best-effort: a missing library dir / fs without directory listing is a no-op. Returns
 *  the file names removed, each proven gone, and the orphans that stay, with why (for the log/tests). */
export async function sweepOwnedMedia(
  store: ProjectStoreAccess,
): Promise<{ removed: string[]; kept: { file: string; reason: string }[] }> {
  if (!store.canRescanLibrary) return { removed: [], kept: [] }; // needs readDir + readBytes
  const libDir = joinPath(store.projectDir, "library");
  let entries: { name: string; isDirectory: boolean }[];
  try {
    entries = await store.readDir(libDir);
  } catch {
    return { removed: [], kept: [] }; // no library dir yet
  }
  if (!entries.length) return { removed: [], kept: [] };

  // Every PERSISTED reference. FAIL-CLOSED (blocker 2 / owner Q4): when a reference source EXISTS but
  // is corrupt or unreadable, or a damaged copy of one is kept aside, no owned file can be proven an
  // orphan — remove NOTHING and surface it. A silent "parsed to empty" fallback is exactly what let
  // the earlier GC delete recoverable media, and a catalog set aside at open read as "no catalog" did
  // the same (art-daddy/backlog#26). Genuinely-absent sources simply contribute no refs.
  let refs: ProjectReferences;
  try {
    refs = await projectReferences(store);
  } catch (e) {
    reportKeptEverything(e, "project.gc.sweep", store);
    return { removed: [], kept: [] };
  }

  const owned: string[] = [];
  for (const e of entries) {
    if (e.isDirectory) continue;
    // A file still being written, or left by a writer that died: the temp sweep's (projectTemps.ts),
    // which waits until nothing can still finish it.
    if (isTempName(e.name)) continue;
    // A library file is `<id><ext>`; an owned one's id is `media_<hash>`.
    if (!e.name.startsWith("media_") || refs.names(e.name)) continue; // non-owned, or still named -> keep
    owned.push(e.name);
  }
  // Reported removed only once gone: a file something still holds stays for the next close, and is reported kept with
  // why (art-daddy/backlog#824). The waits are short, because the project is closing. What the project names is read
  // again after every wait, right before each try (libraryRemove.ts): another session that opens the project as this
  // one closes can name a file meanwhile, and it stays.
  const removals = await removeLibraryFiles(
    store,
    owned.map((name) => `library/${name}`),
    { releaseWaitMs: 1000, retryDelaysMs: [100, 300] },
  );
  // A file the project names again meanwhile is media again, not an orphan the sweep could not remove.
  const kept = removals.flatMap((r, i) =>
    r.removed || r.reason === NAMED_AGAIN
      ? []
      : [{ file: owned[i], reason: r.reason ?? "the file could not be removed" }],
  );
  reportKeptOrphans(kept, store);
  return { removed: owned.filter((_, i) => removals[i].removed), kept };
}

/** Report the orphans a close sweep could not remove: path-free (how many, and the system's error codes; a reason can
 *  quote a path) and keyed by the project's id. They stay for the next close (art-daddy/backlog#824). */
function reportKeptOrphans(kept: readonly { reason: string }[], store: ProjectStoreAccess): void {
  if (!kept.length) return;
  const codes = [
    ...new Set(kept.map((k) => /os error \d+/i.exec(k.reason)?.[0] ?? "no system error code")),
  ];
  captureError(new Error("the close sweep kept unused library files it could not remove"), {
    scope: "project.gc.kept",
    projectId: projectIdOfDir(store.projectDir),
    kept: kept.length,
    codes: codes.join(", "),
  });
}

// ── Artifact cache GC ────────────────────────────────────────────────────────
// `internals/cache/` had no sweep at all, so every derived byte a session ever wrote —
// gemini encodes, downloads, inspect frames, research screenshots, whisper scratch wavs —
// lived until the project was deleted. Only `library/` was ever collected.

/** Cache subdirectories that are NOT throwaway, keyed by the class of thing they hold. Transcripts
 *  were kept here too; they live in the app-wide cache now (4f), and what older versions left in
 *  `transcripts/` and `transcribe/` is never read again, so it goes like any other scratch. */
const CACHE_KEEP_ALWAYS = new Set([
  "exports", // a user DELIVERABLE (the Downloads fallback), not a cache — never ours to delete
]);

/** Derived from ONE library asset and expensive to rebuild: kept while that asset is
 *  live, collected once it isn't. Their filenames embed the asset's id or source hash. */
const CACHE_ASSET_DERIVED = new Set(["proxies", "posters", "thumbnails"]);

/** Every key that identifies a LIVE asset in a derived artifact's filename: the media id
 *  (thumbnails) and the proxy/poster hash of its source (proxies, posters). */
function liveArtifactKeys(clips: LibraryClip[]): string[] {
  const keys: string[] = [];
  for (const c of clips) {
    if (typeof c.id === "string" && c.id) keys.push(c.id);
    if (typeof c.path === "string" && c.path) keys.push(proxyKey(c.path));
  }
  return keys;
}

/** Close-time GC of the derived-artifact cache. Removes regeneratable files under
 *  `internals/cache/` that nothing persisted points at, keeping user deliverables
 *  and the per-asset proxies/posters/thumbnails of media that is still live.
 *  Same fail-closed contract as {@link sweepOwnedMedia}: if an authoritative reference
 *  source exists but can't be read, remove NOTHING. Returns the relative paths removed. */
export async function sweepArtifactCache(
  store: ProjectStoreAccess,
): Promise<{ removed: string[] }> {
  if (!store.canRescanLibrary) return { removed: [] }; // needs readDir
  const cacheDir = joinPath(store.projectDir, INTERNAL_DIR, "cache");
  let subs: { name: string; isDirectory: boolean }[];
  try {
    subs = await store.readDir(cacheDir);
  } catch {
    return { removed: [] }; // no cache dir yet
  }
  if (!subs.length) return { removed: [] };

  // The live assets come from the same read of the catalog as the references: a second read could
  // find it set aside meanwhile and call every asset dead. A reference source that EXISTS but is
  // corrupt/unreadable, or was kept aside damaged, proves nothing an orphan: remove nothing.
  let refs: ProjectReferences;
  try {
    refs = await projectReferences(store);
  } catch (e) {
    reportKeptEverything(e, "project.gc.cache", store);
    return { removed: [] };
  }
  const liveKeys = liveArtifactKeys(refs.clips);

  const removed: string[] = [];
  for (const sub of subs) {
    if (!sub.isDirectory) continue; // stray top-level file: leave it, we didn't put it there
    if (CACHE_KEEP_ALWAYS.has(sub.name)) continue;
    const assetDerived = CACHE_ASSET_DERIVED.has(sub.name);
    const subDir = joinPath(cacheDir, sub.name);
    let entries: { name: string; isDirectory: boolean }[];
    try {
      entries = await store.readDir(subDir);
    } catch {
      continue;
    }
    const tried: string[] = [];
    for (const e of entries) {
      if (e.isDirectory) continue; // one level deep; scratch folders are the temp sweep's
      // A temp is not its asset's artifact: a half-built proxy carries the asset's key, and was kept
      // for as long as the asset lived. The temp sweep (projectTemps.ts) removes it once stale.
      if (isTempName(e.name)) continue;
      if (refs.mentions(e.name)) continue; // a checkpoint/timeline/catalog can still reach it
      if (assetDerived && liveKeys.some((k) => e.name.includes(k))) continue; // still-live asset
      try {
        await store.removeFile(joinPath(subDir, e.name));
        tried.push(e.name);
      } catch {
        continue;
      }
    }
    if (!tried.length) continue;
    // Reported removed only once the disk proves it gone: a file system without a way to remove a file takes the
    // removal and does nothing, and the desktop's listing leaves out an entry it could not read (art-daddy/backlog#824).
    for (const name of tried) {
      const p = await presenceOf(store, joinPath(subDir, name));
      if (p.state === "absent") removed.push(`${sub.name}/${name}`);
    }
  }
  return { removed };
}
