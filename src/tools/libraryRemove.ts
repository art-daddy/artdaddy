// Removing a library file a delete reports (art-daddy/backlog#824). Windows refuses to remove a file another program
// has open, and the app's own background index (a probe, a poster, a loudness measurement, at below-normal priority
// since #208) can hold a just-imported file for seconds on a busy PC. A delete that swallowed that refusal said
// `removed_file` while the file stayed, and the next rescan added the item back.
// So the index lets go of the files first (a bounded wait), the removal is tried again a few times, and a file counts
// as removed only once its folder no longer lists it. "It does not exist" proves nothing on its own: the desktop says
// that of a file it was refused a look at, so a refused removal read as a done one. A file that changes while it is
// being removed is another file by then, and is left alone. One that stays is reported as kept, with why, and is
// remembered for this session with what it held: a rescan removes that file again instead of adding it back, and
// takes a different file under the same name for the new media it is.
// What the project still names, and so must not be removed at all, is the caller's to judge (mediaGc.ts
// projectReferences; mediaGc.deleteSites.conformance.test.ts walks every caller). Every caller runs where no library
// file can be put in place meanwhile: inside the project's mutation gate, where import.ts puts an import's bytes in
// place too (library.ts), or at close, when the gate takes nothing new (mediaGc.ts).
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
  /** True only once the file's folder no longer lists it. */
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
  /** What the caller has just read in a file, by its entry in `rels`: remembered as it is, not read again. */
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
const listedAs = (name: string): string => baseName(name).normalize("NFC").toLowerCase();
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

/** Is the file under this name another one than at `was`? Not knowing counts as no: the removal is tried, and the
 *  folder's listing says what became of it. */
const changedSince = (was: Stamp, now: Stamp): boolean =>
  was !== null &&
  now !== null &&
  (was.size !== now.size ||
    (was.mtimeMs !== null && now.mtimeMs !== null && was.mtimeMs !== now.mtimeMs));

const CHANGED =
  "the file changed while it was being removed, so it is not the file the delete meant: it was left as it is";

/** What `file` holds now, or null when it cannot be looked at. Its content is hashed where it can be read (on the
 *  desktop natively, without loading it); one that cannot be read is told by its size and when it was written. */
export async function fileIdentity(
  store: ProjectStoreAccess,
  file: string,
): Promise<FileIdentity | null> {
  const stamp = await stampOf(store, file);
  const mtimeMs = stamp?.mtimeMs ?? null;
  try {
    const probe = await store.probeMedia(file, 0);
    if (probe) return { size: probe.size, sha256: probe.sha256, mtimeMs };
    const bytes = await store.readBytes(file);
    return { size: bytes.length, sha256: await sha256Hex(bytes), mtimeMs };
  } catch {
    return stamp ? { size: stamp.size, sha256: null, mtimeMs } : null;
  }
}

/** Are `a` and `b` the same file: true or false, or null when what is known of them cannot tell. */
export function sameFile(a: FileIdentity, b: FileIdentity): boolean | null {
  if (a.size !== b.size) return false;
  if (a.sha256 !== null && b.sha256 !== null) return a.sha256 === b.sha256;
  if (a.mtimeMs !== null && b.mtimeMs !== null) return a.mtimeMs === b.mtimeMs;
  return null;
}

/** Try once to remove `file`: null when the file system took the removal, else what it said. */
async function attempt(
  store: ProjectStoreAccess,
  file: string,
  canRemove: boolean,
): Promise<string | null> {
  if (!canRemove) return "this file system cannot remove files";
  try {
    await store.remove(file);
    return null;
  } catch (e) {
    return messageOf(e);
  }
}

/** Ask the disk which of `tried` are gone, and say why each of the others is not. A file is gone once its folder no
 *  longer lists it. Where folders cannot be listed, a missing file counts as gone only when its removal was taken. */
async function confirmGone(
  store: ProjectStoreAccess,
  tried: readonly FileRemoval[],
  refusals: ReadonlyMap<FileRemoval, string | null>,
): Promise<void> {
  const stillThere = (r: FileRemoval): string => {
    const refused = refusals.get(r) ?? null;
    return refused !== null
      ? `the file could not be removed: ${refused}`
      : "the file was still on the disk after it was removed";
  };
  if (store.canListDir) {
    const byFolder = new Map<string, FileRemoval[]>();
    for (const r of tried)
      byFolder.set(parentOf(r.file), [...(byFolder.get(parentOf(r.file)) ?? []), r]);
    for (const [folder, files] of byFolder) {
      let listed: Set<string>;
      try {
        listed = new Set((await store.readDir(folder)).map((e) => listedAs(e.name)));
      } catch (e) {
        for (const r of files) r.reason = `could not check that the file is gone: ${messageOf(e)}`;
        continue;
      }
      for (const r of files) {
        if (listed.has(listedAs(r.file))) {
          r.reason = stillThere(r);
        } else {
          r.removed = true;
          delete r.reason;
        }
      }
    }
    return;
  }
  for (const r of tried) {
    let there: boolean;
    try {
      there = await store.exists(r.file);
    } catch (e) {
      r.reason = `could not check that the file is gone: ${messageOf(e)}`;
      continue;
    }
    const refused = refusals.get(r) ?? null;
    if (!there && refused === null) {
      r.removed = true;
      delete r.reason;
    } else {
      r.reason = there
        ? stillThere(r)
        : `the file could not be removed (${refused}), and the disk could not say whether it is still there`;
    }
  }
}

/** Remove the library files `rels` (in the project, or absolute) for a delete, and say which are really gone. The
 *  project's background index lets go of them first (at most `releaseWaitMs`), each is tried again while something
 *  still holds it, and one counts as removed only once its folder no longer lists it. A file that changes meanwhile
 *  is left alone. Never throws: a file that stays comes back with `removed: false` and why. */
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
  const changed = new Set<FileRemoval>();
  // Each file as the caller read it, and as the delete found it where the caller's read does not say when it was
  // written: one that differs by the time it is removed is another file.
  const found = new Map<FileRemoval, Stamp>();
  for (const r of out) {
    const read = opts.known?.get(r.rel);
    const now = await stampOf(store, r.file);
    found.set(r, read ? { size: read.size, mtimeMs: read.mtimeMs ?? now?.mtimeMs ?? null } : now);
  }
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
      const refusals = new Map<FileRemoval, string | null>();
      for (const r of left) {
        if (changedSince(found.get(r) ?? null, await stampOf(store, r.file))) {
          changed.add(r);
          r.reason = CHANGED;
          continue;
        }
        refusals.set(r, await attempt(store, r.file, canRemove));
        tried.push(r);
      }
      await confirmGone(store, tried, refusals);
      left = tried.filter((r) => !r.removed);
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
    if (r.removed || changed.has(r)) forgetKeptAfterDelete(store.projectDir, r.file);
    else if (opts.remember)
      rememberKept(
        store.projectDir,
        r.file,
        opts.known?.get(r.rel) ?? (await fileIdentity(store, r.file)),
      );
  }
  return out;
}

// ── The files a delete could not remove, this session ──────────────────────────────────────────
// In memory only: after a restart a rescan may find such a file again and add it back, and the close sweep
// (mediaGc.ts sweepOwnedMedia) removes an owned one nothing names. Kept by project and by the exact name the library
// folder lists the file under, with what it held: another file put under that name later is not the one the delete
// meant.

const kept = new Map<string, Map<string, FileIdentity | null>>();
const dirKey = (dir: string): string => joinPath(dir).toLowerCase();

function rememberKept(projectDir: string, file: string, identity: FileIdentity | null): void {
  const k = dirKey(projectDir);
  const names = kept.get(k) ?? new Map<string, FileIdentity | null>();
  names.set(baseName(file), identity);
  kept.set(k, names);
}

/** The file a delete in this session could not remove under the library file name `name` (a file name or path) of
 *  `projectDir`: what it held (null when it could not be looked at), or undefined when no delete left one there. */
export function keptAfterDelete(
  projectDir: string,
  name: string,
): { identity: FileIdentity | null } | undefined {
  const names = kept.get(dirKey(projectDir));
  const n = baseName(name);
  return names?.has(n) ? { identity: names.get(n) ?? null } : undefined;
}

/** `name` of `projectDir` is no longer one a delete left behind: it is gone, it is another file now, or the project
 *  names it again. */
export function forgetKeptAfterDelete(projectDir: string, name: string): void {
  const k = dirKey(projectDir);
  const names = kept.get(k);
  if (!names) return;
  names.delete(baseName(name));
  if (names.size === 0) kept.delete(k);
}

/** Tests only: forget every file a delete left behind. */
export function __resetKeptAfterDelete(): void {
  kept.clear();
}
