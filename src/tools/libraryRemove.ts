// Removing a library file a delete reports (art-daddy/backlog#824). Windows refuses to remove a file another program
// has open, and the app's own background index (a probe, a poster, a loudness measurement, at below-normal priority
// since #208) can hold a just-imported file for seconds on a busy PC. A delete that swallowed that refusal said
// `removed_file` while the file stayed, and the next rescan added the item back.
// So the index lets go of the files first (a bounded wait), the removal is tried again a few times, and a file counts
// as removed only once the disk says it is gone. One that stays is reported as kept, with why, and remembered for this
// session: a rescan then tries to remove it again instead of adding it back.
// What the project still names, and so must not be removed at all, is the caller's to judge (mediaGc.ts
// projectReferences; mediaGc.deleteSites.conformance.test.ts walks every caller).
import { isAbsolutePath, joinPath, type ProjectStoreAccess } from "./store";
import { releaseIndexedFiles } from "./transcriptQueue";

/** How long a delete waits for the index to let go of its files. */
export const RELEASE_WAIT_MS = 5000;
/** The waits between tries at removing a file something still holds: six tries over about three seconds. */
export const RETRY_DELAYS_MS: readonly number[] = [100, 200, 400, 800, 1500];

/** One file a delete tried to remove. */
export interface FileRemoval {
  /** The file as the caller named it: in the project (`library/<name>`) or absolute. */
  rel: string;
  /** Its absolute path. */
  file: string;
  /** True only once the disk says the file is gone. */
  removed: boolean;
  /** Why it is still there. */
  reason?: string;
}

export interface RemoveOptions {
  /** How long to wait for the index to let go of the files (default {@link RELEASE_WAIT_MS}). */
  releaseWaitMs?: number;
  /** The waits between tries (default {@link RETRY_DELAYS_MS}); empty: one try. */
  retryDelaysMs?: readonly number[];
  /** Remember a file that stays, so a rescan of this project removes it instead of adding it back. */
  remember?: boolean;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** An error as words: Tauri rejects with a bare string, everything else with an Error. Kept short. */
function messageOf(e: unknown): string {
  const s = e instanceof Error ? e.message : String(e);
  return s.length > 300 ? `${s.slice(0, 300)}…` : s;
}

/** Try once to remove `r.file`, and ask the disk whether it is gone. */
async function tryRemove(
  store: ProjectStoreAccess,
  r: FileRemoval,
  canRemove: boolean,
): Promise<void> {
  let refused: string | null = canRemove ? null : "this file system cannot remove files";
  try {
    if (canRemove) await store.remove(r.file);
  } catch (e) {
    refused = messageOf(e);
  }
  let there: boolean;
  try {
    there = await store.exists(r.file);
  } catch (e) {
    r.reason = `could not check that the file is gone: ${messageOf(e)}`;
    return;
  }
  if (!there) {
    r.removed = true;
    delete r.reason;
    return;
  }
  r.reason =
    refused !== null
      ? `the file could not be removed: ${refused}`
      : "the file was still on the disk after it was removed";
}

/** Remove the library files `rels` (in the project, or absolute) for a delete, and say which are really gone. The
 *  project's background index lets go of them first (at most `releaseWaitMs`), each is tried again while something
 *  still holds it, and one counts as removed only once the disk says it is gone. Never throws: a file that stays
 *  comes back with `removed: false` and why. */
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
      for (const r of left) await tryRemove(store, r, canRemove);
      left = left.filter((r) => !r.removed);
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
    if (r.removed) forgetKeptAfterDelete(store.projectDir, r.file);
    else if (opts.remember) rememberKept(store.projectDir, r.file);
  }
  return out;
}

// ── The files a delete could not remove, this session ──────────────────────────────────────────
// In memory only: after a restart a rescan may find such a file again and add it back, and the close sweep
// (mediaGc.ts sweepOwnedMedia) removes an owned one nothing names. Kept by project and file name, ignoring case
// (Windows paths do).

const kept = new Map<string, Set<string>>();
const dirKey = (dir: string): string => joinPath(dir).toLowerCase();
const nameKey = (p: string): string => (p.replace(/\\/g, "/").split("/").pop() ?? p).toLowerCase();

function rememberKept(projectDir: string, file: string): void {
  const k = dirKey(projectDir);
  const names = kept.get(k) ?? new Set<string>();
  names.add(nameKey(file));
  kept.set(k, names);
}

/** Did a delete in this session leave the library file `name` (a file name or path) of `projectDir` behind? */
export function keptAfterDelete(projectDir: string, name: string): boolean {
  return kept.get(dirKey(projectDir))?.has(nameKey(name)) === true;
}

/** `name` of `projectDir` is no longer one a delete left behind: it is gone, or the project names it again. */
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
