// Removing a library file a delete reports (art-daddy/backlog#824). Windows refuses to remove a file another program
// has open, and the app's own background index (a probe, a poster, a loudness measurement, at below-normal priority
// since #208) can hold a just-imported file for seconds on a busy PC. A delete that swallowed that refusal said
// `removed_file` while the file stayed.
// A file counts as removed only once the file system says there is nothing under its name (NotFound). A refused look
// proves nothing, and neither does a folder listing that leaves the file out: the desktop's listing drops an entry it
// could not read. Where the platform has no look at one path (test stand-ins), a removal the file system took and a
// folder that no longer lists the file count instead, and never after a refusal.
// Each file is tried once, at once, as before. Only a file the file system refused, or that could not be looked at, is
// tried again, inside the same call: once the index has let go of it (a bounded wait), then a few times over about
// three seconds. A removal the file system took ends the tries at its file, whatever the look after it says. Nothing
// is removed after the call returns: a file that stays is reported kept, with why, and is left as it is.
// Every try removes only the file the delete found, under the exact name it was given. Right before each try, what the
// project names is read again (a file named meanwhile stays), and the file is looked at again: one whose size or write
// time changed (its hash, where the caller read one or the platform gives no write time), a folder under its name and
// a file that cannot be told are left as they are. The removal takes a file only: on the desktop it refuses a folder
// put under the name after the look (lib.rs remove_path). One call to the file system still separates the look from
// the removal.
// The callers run inside the project's mutation gate (library.ts), where an import (import.ts registerLibraryClip) puts
// its bytes in place too: no import puts a file under the name while a delete tries again. A generation landing
// (import.ts finalizePendingClip) and a copy-in (mediaLink.ts copyIntoProject) still write before the gate, as they did
// before: a file that appears under the name after the delete found none, or that changed, is left as it is.
import { projectReferences } from "./mediaGc";
import { isAbsolutePath, joinPath, type ProjectStoreAccess } from "./store";
import { releaseIndexedFiles } from "./transcriptQueue";

/** How long a delete waits for the index to let go of a file the file system refused to remove. */
const RELEASE_WAIT_MS = 5000;
/** The waits before the last tries at a file something still holds: seven tries in all (one at once, one once the index
 *  has let go, then these five over about three seconds). */
const RETRY_DELAYS_MS: readonly number[] = [100, 200, 400, 800, 1500];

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
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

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

type BeforeTry =
  | { next: "try" }
  | { next: "gone" }
  | { next: "wait"; reason: string }
  | { next: "leave"; reason: string };

/** Right before a try: is what is under `file`'s name still the file the delete found (`was`)? A file the disk proves
 *  gone needs no try; one that cannot be looked at now waits for the next try; a folder, a file that changed and one
 *  that cannot be told are left as they are. */
async function checkBeforeTry(
  store: ProjectStoreAccess,
  file: string,
  was: FileIdentity | null,
): Promise<BeforeTry> {
  const p = await presenceOf(store, file);
  if (p.state === "absent") return p.proven ? { next: "gone" } : { next: "try" };
  if (p.state === "unknown")
    return { next: "wait", reason: `could not check the file before removing it: ${p.why}` };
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
        next: "wait",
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

/** What to do with `file` right before a try: what the project names is read first (mediaGc.ts projectReferences),
 *  then the file is looked at. A file named meanwhile, by this session or another, is media again; nothing is removed
 *  while the project's files cannot say. */
async function beforeTry(
  store: ProjectStoreAccess,
  file: string,
  was: FileIdentity | null,
): Promise<BeforeTry> {
  let named: boolean;
  try {
    named = (await projectReferences(store)).names(baseName(file));
  } catch {
    return { next: "leave", reason: CANNOT_SAY_NOW };
  }
  if (named) return { next: "leave", reason: NAMED_AGAIN };
  return checkBeforeTry(store, file, was);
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
 *  tried once, at once. One the file system refused, or that could not be looked at, is tried again inside this call:
 *  once the project's background index has let go of it (at most {@link RELEASE_WAIT_MS}), then after each of
 *  {@link RETRY_DELAYS_MS}. Before every try, what the project names is read again and the file is looked at again: one
 *  named meanwhile, one that is not the file found and one that cannot be told are left as they are. A removal the
 *  file system took is not tried again. A file counts as removed only once the disk proves it gone. Never throws: a
 *  file that stays comes back with `removed: false` and why. */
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
  // Each file as the delete found it before the first try, kept through every retry: what the caller read in it, else
  // its size and write time, else its hash.
  const found = new Map<FileRemoval, FileIdentity | null>();
  for (const r of out) found.set(r, opts.known?.get(r.rel) ?? (await identityFound(store, r.file)));
  /** One try at each of `files`; what is left to try again: the ones the file system refused or that could not be
   *  looked at. */
  const tryEach = async (files: readonly FileRemoval[]): Promise<FileRemoval[]> => {
    const tried: FileRemoval[] = [];
    const waiting: FileRemoval[] = [];
    const refusals = new Map<FileRemoval, string | null>();
    for (const r of files) {
      // What the project names, read again right before each file: after every wait and every removal before it.
      const next = await beforeTry(store, r.file, found.get(r) ?? null);
      if (next.next === "gone") {
        r.removed = true;
        delete r.reason;
      } else if (next.next === "try") {
        refusals.set(r, await attempt(store, r.file, canRemove));
        tried.push(r);
      } else {
        r.reason = next.reason;
        if (next.next === "wait") waiting.push(r);
      }
    }
    await confirmGone(store, tried, refusals);
    // A removal the file system took is never tried again: what is under the name after it may be another file.
    return [...waiting, ...tried.filter((r) => !r.removed && refusals.get(r) !== null)];
  };
  let left = await tryEach(out);
  if (left.length === 0 || !canRemove) return out;
  // Something still holds a file: the index lets go of it first (in time or not, the tries say what is true), then it
  // is tried again a few times. All of it before this call returns.
  const hold = releaseIndexedFiles(
    store.projectDir,
    left.flatMap((r) => [r.rel, r.file]),
    RELEASE_WAIT_MS,
  );
  try {
    await hold.settled.catch(() => false);
    left = await tryEach(left);
    for (const ms of RETRY_DELAYS_MS) {
      if (left.length === 0) break;
      await sleep(ms);
      left = await tryEach(left);
    }
  } finally {
    try {
      hold.done();
    } catch {
      /* an index that cannot take the files back holds nothing of them */
    }
  }
  return out;
}
