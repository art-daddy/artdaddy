// Removing a library file a delete reports (art-daddy/backlog#824). Windows refuses to remove a file another program
// has open, and the app's own background index (a probe, a poster, a loudness measurement, at below-normal priority
// since #208) can hold a just-imported file for seconds on a busy PC. A delete that swallowed that refusal said
// `removed_file` while the file stayed.
// A file counts as removed only once the file system says there is nothing under its name (NotFound). A refused look
// proves nothing, and neither does a folder listing that leaves the file out: the desktop's listing drops an entry it
// could not read. Where the platform has no look at one path (test stand-ins), a removal the file system took and a
// folder that no longer lists the file count instead, and never after a refusal.
// Each file is tried once, at once, as before. Only the file of a library item that the file system refused is tried
// once more, inside the same call: once the index has let go of it (a bounded wait), and only while its content hash
// (store.probeMedia, native and streaming) still gives the item's id. A size or a write time is never taken as proof
// there: a copy can keep both. A file whose content cannot be hashed, or gives another id, is not tried again; nor is
// a rescan's duplicate (it has no id here), nor a file whose removal the file system took, whatever the look after it
// says. Nothing is removed after the call returns: a file that stays is reported kept, with why, and is left as it is.
// Every try removes only the file the delete found, under the exact name it was given. Right before each try, what the
// project names is read again (a file named meanwhile stays), and the file is looked at again: one whose size or write
// time changed (its hash, where the caller read one or the platform gives no write time), a folder under its name and
// a file that cannot be looked at or told are left as they are. The removal takes a file only: on the desktop it
// refuses a folder put under the name after the look (lib.rs remove_path). The last look, or the hash, and the removal
// are still separate calls to the file system.
// The callers run inside the project's mutation gate (library.ts), where an import (import.ts registerLibraryClip) puts
// its bytes in place too: no import puts a file under the name while a delete tries again. A generation landing
// (import.ts finalizePendingClip) and a copy-in (mediaLink.ts copyIntoProject) still write before the gate, as they did
// before: a file that appears under the name after the delete found none, or that changed, is left as it is.
import { projectReferences } from "./mediaGc";
import { isAbsolutePath, joinPath, type ProjectStoreAccess } from "./store";
import { releaseIndexedFiles } from "./transcriptQueue";

/** How long a delete waits for the index to let go of a file the file system refused to remove. */
const RELEASE_WAIT_MS = 5000;

/** What a file held: enough to tell it from another file put under its name. */
export interface FileIdentity {
  size: number;
  /** The SHA-256 of all of it (hex), or null when it could not be read. */
  sha256: string | null;
  /** When it was last written (ms), or null where the platform does not say. */
  mtimeMs: number | null;
}

/** One file a delete tried to remove. */
export interface FileRemoval {
  /** The file as the caller named it: in the project (`library/<name>`) or absolute. */
  rel: string;
  /** Its absolute path. */
  file: string;
  /** True only once the disk proves the file gone. */
  removed: boolean;
  /** Why it is still there. */
  reason?: string;
}

export interface RemoveOptions {
  /** What the caller read in a file, by its entry in `rels` (its hash, and when it was written where the platform
   *  says): the file is removed only while it still holds that. */
  known?: ReadonlyMap<string, FileIdentity>;
  /** The library item each file belongs to, by its entry in `rels` (`media_` and the first 12 hex of the SHA-256 of what
   *  it holds). A file the file system refused is tried once more only when it has one, and only while its content
   *  hash still gives it. A file without one is tried once. */
  ids?: ReadonlyMap<string, string>;
  /** A last check of the caller's own, right before each removal, after the file's own look: a reason leaves the file
   *  as it is, with that reason. */
  lastCheck?: (file: FileRemoval) => Promise<string | null>;
}

/** The hex an item's id says its file's SHA-256 starts with; null when the id is not a content id. */
function hashOfId(id: string | undefined): string | null {
  const m = id === undefined ? null : /^media_([0-9a-f]{12})$/i.exec(id);
  return m ? m[1].toLowerCase() : null;
}

/** An error as words: Tauri rejects with a bare string, everything else with an Error. Kept short. */
function messageOf(e: unknown): string {
  const s = e instanceof Error ? e.message : String(e);
  return s.length > 300 ? `${s.slice(0, 300)}…` : s;
}

const baseName = (p: string): string => p.replace(/\\/g, "/").split("/").pop() ?? p;
/** A file name as Windows and macOS compare names: either case, either form of an accented letter. */
export const nameKey = (name: string): string => baseName(name).normalize("NFC").toLowerCase();
const parentOf = (file: string): string => file.slice(0, Math.max(0, file.lastIndexOf("/")));

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes as BufferSource);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

type Stamp = { size: number; mtimeMs: number | null } | null;

function stampOf(store: ProjectStoreAccess, file: string): Promise<Stamp> {
  return store.fileStamp(file).catch(() => null);
}

const CHANGED =
  "the file changed while it was being removed, so it is not the file the delete meant: it was left as it is";
const FOLDER =
  "a folder is under the file's name now, not the file the delete meant: it was left as it is";
const UNTOLD_NOW =
  "what is under the file's name could not be told from another file, so it was left as it is";
/** Why a file stays that something the project keeps names again (another session, or the same bytes imported again):
 *  it is media again, not a file a delete could not remove. */
const NAMED_AGAIN =
  "something the project keeps names this file again, so it is not unused: it was left as it is";
const CANNOT_SAY_NOW =
  "one of the project's files cannot be read now, so nothing can show that the file is no longer needed: it was left as it is";

/** What is under a file's name, by the disk's own answer. `absent` is `proven` when the file system said there is
 *  nothing under the name. Where the platform has no look at one path, absent is only that `exists` says no and the
 *  folder does not list the name: that counts after a removal the file system took, never after a refusal. */
export type Presence =
  | { state: "present"; folder: boolean; size: number | null; mtimeMs: number | null }
  | { state: "absent"; proven: boolean }
  | { state: "unknown"; why: string };

export async function presenceOf(store: ProjectStoreAccess, file: string): Promise<Presence> {
  const look = await store.lookAt(file);
  if (look) {
    if (look.kind === "missing") return { state: "absent", proven: true };
    if (look.kind === "unknown") return { state: "unknown", why: look.why };
    return {
      state: "present",
      folder: look.kind === "folder",
      size: look.size,
      mtimeMs: look.mtimeMs,
    };
  }
  let there: boolean;
  try {
    there = await store.exists(file);
  } catch (e) {
    return { state: "unknown", why: messageOf(e) };
  }
  if (store.canListDir) {
    let entries: { name: string; isDirectory: boolean }[];
    try {
      entries = await store.readDir(parentOf(file));
    } catch (e) {
      return there
        ? { state: "present", folder: false, size: null, mtimeMs: null }
        : { state: "unknown", why: `its folder could not be listed: ${messageOf(e)}` };
    }
    const entry = entries.find((x) => nameKey(x.name) === nameKey(file));
    if (entry) return { state: "present", folder: entry.isDirectory, size: null, mtimeMs: null };
  }
  return there
    ? { state: "present", folder: false, size: null, mtimeMs: null }
    : { state: "absent", proven: false };
}

/** What `file` holds now, or null when it cannot be told. Its content is hashed where it can be read (on the desktop
 *  natively, without loading it), between two looks at its size and write time: a file that changed while it was read
 *  is not told. One that cannot be read is told by its size and when it was written only. */
export async function fileIdentity(
  store: ProjectStoreAccess,
  file: string,
): Promise<FileIdentity | null> {
  const before = await stampOf(store, file);
  let size: number;
  let sha256: string;
  try {
    const probe = await store.probeMedia(file, 0);
    if (probe) {
      size = probe.size;
      sha256 = probe.sha256;
    } else {
      const bytes = await store.readBytes(file);
      size = bytes.length;
      sha256 = await sha256Hex(bytes);
    }
  } catch {
    return before ? { size: before.size, sha256: null, mtimeMs: before.mtimeMs } : null;
  }
  if (before) {
    const after = await stampOf(store, file);
    if (!after || after.size !== before.size || after.mtimeMs !== before.mtimeMs) return null;
    if (size !== before.size) return null;
  }
  return { size, sha256, mtimeMs: before?.mtimeMs ?? null };
}

/** What a file is when a delete finds it: its size and write time from one look where the platform says both, else
 *  what it holds; null when neither can be told (or nothing is there). */
async function identityFound(
  store: ProjectStoreAccess,
  file: string,
): Promise<FileIdentity | null> {
  const stamp = await stampOf(store, file);
  if (stamp && stamp.mtimeMs !== null)
    return { size: stamp.size, sha256: null, mtimeMs: stamp.mtimeMs };
  return fileIdentity(store, file);
}

type BeforeTry = { next: "try" } | { next: "gone" } | { next: "leave"; reason: string };

/** Right before a try: is what is under `file`'s name still the file the delete found (`was`)? A file the disk proves
 *  gone needs no try; a folder, a file that changed, and one that cannot be looked at or told are left as they are. */
async function checkBeforeTry(
  store: ProjectStoreAccess,
  file: string,
  was: FileIdentity | null,
): Promise<BeforeTry> {
  const p = await presenceOf(store, file);
  if (p.state === "absent") return p.proven ? { next: "gone" } : { next: "try" };
  if (p.state === "unknown")
    return { next: "leave", reason: `could not check the file before removing it: ${p.why}` };
  if (p.folder) return { next: "leave", reason: FOLDER };
  if (!was) return { next: "leave", reason: UNTOLD_NOW };
  if (
    (p.size !== null && p.size !== was.size) ||
    (p.mtimeMs !== null && was.mtimeMs !== null && p.mtimeMs !== was.mtimeMs)
  )
    return { next: "leave", reason: CHANGED };
  if (was.sha256 !== null) {
    const now = await fileIdentity(store, file);
    if (!now || now.sha256 === null)
      return {
        next: "leave",
        reason: "could not read the file to check that it is the one the delete meant",
      };
    return now.size === was.size && now.sha256 === was.sha256
      ? { next: "try" }
      : { next: "leave", reason: CHANGED };
  }
  // Told by its size and write time only: both must be known now to tell it from another file.
  return p.mtimeMs !== null && was.mtimeMs !== null
    ? { next: "try" }
    : { next: "leave", reason: UNTOLD_NOW };
}

/** What the project names, read right before a try (mediaGc.ts projectReferences): a file named meanwhile, by this
 *  session or another, is media again, and nothing is removed while the project's files cannot say. Null when the file
 *  may go as far as they say. */
async function namedNow(store: ProjectStoreAccess, file: string): Promise<BeforeTry | null> {
  let named: boolean;
  try {
    named = (await projectReferences(store)).names(baseName(file));
  } catch {
    return { next: "leave", reason: CANNOT_SAY_NOW };
  }
  return named ? { next: "leave", reason: NAMED_AGAIN } : null;
}

/** What to do with `file` right before its first try: what the project names is read first, then the file is looked
 *  at. */
async function beforeTry(
  store: ProjectStoreAccess,
  file: string,
  was: FileIdentity | null,
): Promise<BeforeTry> {
  return (await namedNow(store, file)) ?? checkBeforeTry(store, file, was);
}

/** What to do right before the one more try at `r`, a file the file system refused (`refused`, what it said): what the
 *  project names is read again, the file is looked at again, and what it holds is hashed (store.probeMedia, natively
 *  and without loading it). It is tried only while that hash starts with `want`, the hex of the item's id: a size or a
 *  write time is never taken as proof, as a copy can keep both. A file that cannot be hashed, or whose hash is
 *  another, is not tried again. */
async function beforeRetry(
  store: ProjectStoreAccess,
  r: FileRemoval,
  was: FileIdentity | null,
  want: string,
  refused: string,
): Promise<BeforeTry> {
  const named = await namedNow(store, r.file);
  if (named) return named;
  const p = await presenceOf(store, r.file);
  if (p.state === "absent" && p.proven) return { next: "gone" };
  if (p.state !== "present")
    return { next: "leave", reason: r.reason ?? `the file could not be removed: ${refused}` };
  if (p.folder) return { next: "leave", reason: FOLDER };
  if (
    was &&
    ((p.size !== null && p.size !== was.size) ||
      (p.mtimeMs !== null && was.mtimeMs !== null && p.mtimeMs !== was.mtimeMs))
  )
    return { next: "leave", reason: CHANGED };
  const notAgain = (why: string): BeforeTry => ({
    next: "leave",
    reason: `the file could not be removed (${refused}), and it was not tried again: ${why}`,
  });
  try {
    const probe = await store.probeMedia(r.file, 0);
    if (!probe)
      return notAgain(
        "what it holds cannot be hashed here to show it is the file the delete meant",
      );
    if (p.size !== null && probe.size !== p.size) return { next: "leave", reason: CHANGED };
    if (probe.sha256.slice(0, 12).toLowerCase() !== want)
      return notAgain(
        "what it holds does not hash to the item's id, so it may not be the file the delete meant",
      );
  } catch (e) {
    return notAgain(
      `what it holds could not be read to show it is the file the delete meant: ${messageOf(e)}`,
    );
  }
  return { next: "try" };
}

/** Try once to remove `file`: null when the file system took the removal, else what it said. */
async function attempt(
  store: ProjectStoreAccess,
  file: string,
  canRemove: boolean,
): Promise<string | null> {
  if (!canRemove) return "this file system cannot remove files";
  try {
    // A file only: on the desktop the same call refuses a folder put under the name after the look.
    await store.removeFile(file);
    return null;
  } catch (e) {
    return messageOf(e);
  }
}

/** Ask the disk which of `tried` are gone, and say why each of the others is not: gone only when the file system says
 *  there is nothing under the name, or (where it cannot say that) when its removal was taken and nothing shows it. */
async function confirmGone(
  store: ProjectStoreAccess,
  tried: readonly FileRemoval[],
  refusals: ReadonlyMap<FileRemoval, string | null>,
): Promise<void> {
  for (const r of tried) {
    const refused = refusals.get(r) ?? null;
    const p = await presenceOf(store, r.file);
    if (p.state === "absent" && (p.proven || refused === null)) {
      r.removed = true;
      delete r.reason;
      continue;
    }
    r.reason =
      p.state === "present"
        ? refused !== null
          ? `the file could not be removed: ${refused}`
          : "the file was still on the disk after it was removed"
        : p.state === "unknown"
          ? refused !== null
            ? `the file could not be removed (${refused}), and the disk could not say whether it is still there: ${p.why}`
            : `could not check that the file is gone: ${p.why}`
          : `the file could not be removed (${refused}), and the disk could not say whether it is still there`;
  }
}

/** Remove the library files `rels` (in the project, or absolute) for a delete, and say which are really gone. Each is
 *  tried once, at once, right after what the project names is read again and the file is looked at again (then the
 *  caller's `lastCheck`): one named meanwhile, one that is not the file found and one that cannot be looked at or told
 *  are left as they are. A file of a library item (`ids`) that the file system refused is tried once more inside this
 *  call: once the project's background index has let go of it (at most {@link RELEASE_WAIT_MS}), and only while its
 *  content hash still gives the item's id. A removal the file system took is not tried again. A file counts as removed
 *  only once the disk proves it gone. Never throws: a file that stays comes back with `removed: false` and why. */
export async function removeLibraryFiles(
  store: ProjectStoreAccess,
  rels: readonly string[],
  opts: RemoveOptions = {},
): Promise<FileRemoval[]> {
  const out: FileRemoval[] = rels.map((rel) => ({
    rel,
    file: isAbsolutePath(rel) ? joinPath(rel) : joinPath(store.projectDir, rel),
    removed: false,
  }));
  if (out.length === 0) return out;
  // A file system with no way to remove a file (the web build, some test stand-ins) has nothing to wait for or retry.
  const canRemove = store.canRemove !== false;
  // Each file as the delete found it before the first try, kept for the one more try: what the caller read in it, else
  // its size and write time, else its hash.
  const found = new Map<FileRemoval, FileIdentity | null>();
  for (const r of out) found.set(r, opts.known?.get(r.rel) ?? (await identityFound(store, r.file)));
  /** The caller's own last check, once the file's look says it may go. */
  const lastCheck = async (r: FileRemoval, next: BeforeTry): Promise<BeforeTry> => {
    if (next.next !== "try" || !opts.lastCheck) return next;
    try {
      const why = await opts.lastCheck(r);
      return why === null ? next : { next: "leave", reason: why };
    } catch (e) {
      return {
        next: "leave",
        reason: `could not check the file before removing it: ${messageOf(e)}`,
      };
    }
  };
  /** One try at each of `files`, each right after `check` says it may go; the ones the file system refused, with what
   *  it said. */
  const tryEach = async (
    files: readonly FileRemoval[],
    check: (r: FileRemoval) => Promise<BeforeTry>,
  ): Promise<Map<FileRemoval, string>> => {
    const tried: FileRemoval[] = [];
    const refusals = new Map<FileRemoval, string | null>();
    for (const r of files) {
      // What the project names, read again right before each file: after the wait and every removal before it.
      const next = await lastCheck(r, await check(r));
      if (next.next === "gone") {
        r.removed = true;
        delete r.reason;
      } else if (next.next === "try") {
        refusals.set(r, await attempt(store, r.file, canRemove));
        tried.push(r);
      } else r.reason = next.reason;
    }
    await confirmGone(store, tried, refusals);
    const refused = new Map<FileRemoval, string>();
    for (const r of tried) {
      const said = refusals.get(r) ?? null;
      // A removal the file system took is never tried again: what is under the name after it may be another file.
      if (!r.removed && said !== null) refused.set(r, said);
    }
    return refused;
  };
  const refused = await tryEach(out, (r) => beforeTry(store, r.file, found.get(r) ?? null));
  // One more try, only at the file of a library item, and only once what it holds proves it that item's file.
  const again = new Map<FileRemoval, { want: string; said: string }>();
  for (const [r, said] of refused) {
    const want = hashOfId(opts.ids?.get(r.rel));
    if (want !== null) again.set(r, { want, said });
  }
  if (again.size === 0 || !canRemove) return out;
  // Something still holds a file: the index lets go of it first (in time or not, the try says what is true). All of it
  // before this call returns.
  const hold = releaseIndexedFiles(
    store.projectDir,
    [...again.keys()].flatMap((r) => [r.rel, r.file]),
    RELEASE_WAIT_MS,
  );
  try {
    await hold.settled.catch(() => false);
    await tryEach([...again.keys()], (r) => {
      const { want, said } = again.get(r) as { want: string; said: string };
      return beforeRetry(store, r, found.get(r) ?? null, want, said);
    });
  } finally {
    try {
      hold.done();
    } catch {
      /* an index that cannot take the files back holds nothing of them */
    }
  }
  return out;
}
