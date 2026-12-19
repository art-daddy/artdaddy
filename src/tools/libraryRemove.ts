// Removing a library file a delete reports (art-daddy/backlog#824). Windows refuses to remove a file another program
// has open, and the app's own background index (a probe, a poster, a loudness measurement, at below-normal priority
// since #208) can hold a just-imported file for seconds on a busy PC. A delete that swallowed that refusal said
// `removed_file` while the file stayed, and the next rescan added the item back.
// So the index lets go of the files first (a bounded wait), the removal is tried again a few times, and a file counts
// as removed only once the disk proves it gone: the file system says there is nothing under its name (NotFound). A
// refused look proves nothing, and neither does a folder listing that leaves the file out: the desktop's listing drops
// an entry it could not read. Where the platform has no look at one path (test stand-ins), a removal the file system
// took and a folder that no longer lists the file count instead, and never after a refusal.
// A file is removed only while it is still the file the delete found: its size and write time (its hash where the
// caller read it, or where the platform gives no write time) from before the first try, checked again right before
// every try. A file that changed, a folder under its name and a file that cannot be told are left as they are. What
// the project names is read again right before each file's try too (after every wait, and after every removal before
// it): a file something names meanwhile stays.
// One that stays is reported as kept, with why, and is remembered for this session with what it was when found: a
// rescan removes that file again instead of adding it back, and takes a different file under the same name for the
// new media it is.
// Every caller runs where this app puts no library file in place meanwhile: inside the project's mutation gate, where
// import.ts puts an import's bytes in place too (library.ts), or at close, when the gate takes nothing new
// (mediaGc.ts). Another app on the same project folder is not fenced out (the project lock is advisory): the look
// right before each try is the guard, and one call to the file system still separates it from the removal. That call
// removes a file only: on the desktop it refuses a folder put under the name meanwhile (lib.rs remove_path).
import { projectReferences } from "./mediaGc";
import { isAbsolutePath, joinPath, type ProjectStoreAccess } from "./store";
import { releaseIndexedFiles } from "./transcriptQueue";

/** How long a delete waits for the index to let go of its files. */
export const RELEASE_WAIT_MS = 5000;
/** The waits between tries at removing a file something still holds: six tries over about three seconds. */
export const RETRY_DELAYS_MS: readonly number[] = [100, 200, 400, 800, 1500];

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
  /** How long to wait for the index to let go of the files (default {@link RELEASE_WAIT_MS}). */
  releaseWaitMs?: number;
  /** The waits between tries (default {@link RETRY_DELAYS_MS}); empty: one try. */
  retryDelaysMs?: readonly number[];
  /** Remember a file that stays, with what it held, so a rescan of this project removes it instead of adding it back. */
  remember?: boolean;
  /** What the caller read in a file, by its entry in `rels` (its hash, and when it was written where the platform
   *  says): the file is removed only while it still holds that, and is remembered as it is. */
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
export const NAMED_AGAIN =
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

/** Are `a` and `b` the same file: true only when both hashes are known and equal; false when their sizes or write
 *  times differ; null when what is known of them cannot tell (a size and a write time do not say what a file holds). */
export function sameFile(a: FileIdentity, b: FileIdentity): boolean | null {
  if (a.size !== b.size) return false;
  if (a.sha256 !== null && b.sha256 !== null) return a.sha256 === b.sha256;
  if (a.mtimeMs !== null && b.mtimeMs !== null && a.mtimeMs !== b.mtimeMs) return false;
  return null;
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
  | { next: "leave"; reason: string; forget: boolean };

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
  if (p.folder) return { next: "leave", reason: FOLDER, forget: true };
  if (!was) return { next: "leave", reason: UNTOLD_NOW, forget: false };
  if (
    (p.size !== null && p.size !== was.size) ||
    (p.mtimeMs !== null && was.mtimeMs !== null && p.mtimeMs !== was.mtimeMs)
  )
    return { next: "leave", reason: CHANGED, forget: true };
  if (was.sha256 !== null) {
    const now = await fileIdentity(store, file);
    if (!now || now.sha256 === null)
      return {
        next: "wait",
        reason: "could not read the file to check that it is the one the delete meant",
      };
    return now.size === was.size && now.sha256 === was.sha256
      ? { next: "try" }
      : { next: "leave", reason: CHANGED, forget: true };
  }
  // Told by its size and write time only: both must be known now to tell it from another file.
  return p.mtimeMs !== null && was.mtimeMs !== null
    ? { next: "try" }
    : { next: "leave", reason: UNTOLD_NOW, forget: false };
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
    return { next: "leave", reason: CANNOT_SAY_NOW, forget: false };
  }
  if (named) return { next: "leave", reason: NAMED_AGAIN, forget: true };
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

/** What to remember of a file that stays: what it was when found. One found by its size and write time alone is hashed
 *  now, and that is kept only while it is still the file found (the same size and write time before and after). */
async function rememberedIdentity(
  store: ProjectStoreAccess,
  file: string,
  was: FileIdentity | null,
): Promise<FileIdentity | null> {
  if (!was || was.sha256 !== null || was.mtimeMs === null) return was;
  const now = await fileIdentity(store, file);
  return now && now.sha256 !== null && now.size === was.size && now.mtimeMs === was.mtimeMs
    ? now
    : was;
}

/** Remove the library files `rels` (in the project, or absolute) for a delete, and say which are really gone. The
 *  project's background index lets go of them first (at most `releaseWaitMs`), each is tried again while something
 *  still holds it, and one counts as removed only once the disk proves it gone. Before every try, what the project
 *  names is read again and each file is looked at again: one named meanwhile, one that is not the file found, and one
 *  that cannot be told are left as they are. Never throws: a file that stays comes back with `removed: false` and
 *  why. */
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
  // Left as they are on purpose (another file, a folder, named again): not tried again, and not remembered.
  const leftAlone = new Set<FileRemoval>();
  const hold = canRemove
    ? releaseIndexedFiles(
        store.projectDir,
        out.flatMap((r) => [r.rel, r.file]),
        opts.releaseWaitMs ?? RELEASE_WAIT_MS,
      )
    : { settled: Promise.resolve(true), done: () => undefined };
  try {
    // Whether the index let go in time or not, the removal is tried: the tries say what is true.
    await hold.settled.catch(() => false);
    const delays = opts.retryDelaysMs ?? RETRY_DELAYS_MS;
    let left = out;
    for (let round = 0; ; round++) {
      const tried: FileRemoval[] = [];
      const waiting: FileRemoval[] = [];
      const refusals = new Map<FileRemoval, string | null>();
      for (const r of left) {
        // What the project names, read again right before each file: after every wait and every removal before it.
        const next = await beforeTry(store, r.file, found.get(r) ?? null);
        if (next.next === "gone") {
          r.removed = true;
          delete r.reason;
        } else if (next.next === "leave") {
          r.reason = next.reason;
          if (next.forget) leftAlone.add(r);
        } else if (next.next === "wait") {
          r.reason = next.reason;
          waiting.push(r);
        } else {
          refusals.set(r, await attempt(store, r.file, canRemove));
          tried.push(r);
        }
      }
      await confirmGone(store, tried, refusals);
      left = [...waiting, ...tried.filter((r) => !r.removed)];
      if (left.length === 0 || !canRemove || round >= delays.length) break;
      await sleep(delays[round]);
    }
  } finally {
    try {
      hold.done();
    } catch {
      /* an index that cannot take the files back holds nothing of them */
    }
  }
  for (const r of out) {
    if (r.removed || leftAlone.has(r)) forgetKeptAfterDelete(store.projectDir, r.file);
    else if (opts.remember)
      rememberKept(
        store.projectDir,
        r.file,
        await rememberedIdentity(store, r.file, found.get(r) ?? null),
      );
  }
  return out;
}

// ── The files a delete could not remove, this session ──────────────────────────────────────────
// In memory only: after a restart a rescan may find such a file again and add it back, and the close sweep
// (mediaGc.ts sweepOwnedMedia) removes an owned one nothing names. Kept by project and by the file's name as Windows
// and macOS compare names (either case, either form of an accented letter: the folder may list it spelled otherwise
// than the delete named it), with what it held: another file put under that name later is not the one the delete
// meant.

const kept = new Map<string, Map<string, FileIdentity | null>>();
const dirKey = (dir: string): string => joinPath(dir).toLowerCase();

function rememberKept(projectDir: string, file: string, identity: FileIdentity | null): void {
  const k = dirKey(projectDir);
  const names = kept.get(k) ?? new Map<string, FileIdentity | null>();
  names.set(nameKey(file), identity);
  kept.set(k, names);
}

/** The file a delete in this session could not remove under the library file name `name` (a file name or path) of
 *  `projectDir`: what it held (null when it could not be told), or undefined when no delete left one there. */
export function keptAfterDelete(
  projectDir: string,
  name: string,
): { identity: FileIdentity | null } | undefined {
  const names = kept.get(dirKey(projectDir));
  const n = nameKey(name);
  return names?.has(n) ? { identity: names.get(n) ?? null } : undefined;
}

/** `name` of `projectDir` is no longer one a delete left behind: it is gone, it is another file now, or the project
 *  names it again. */
export function forgetKeptAfterDelete(projectDir: string, name: string): void {
  const k = dirKey(projectDir);
  const names = kept.get(k);
  if (!names) return;
  names.delete(nameKey(name));
  if (names.size === 0) kept.delete(k);
}

/** Tests only: forget every file a delete left behind. */
export function __resetKeptAfterDelete(): void {
  kept.clear();
}
