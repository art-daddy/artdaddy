// Shared-filesystem access to the co-located project store (desktop). The
// server stays authoritative; the desktop client resolves refs and reads/writes
// the SAME local files under `<project_dir>/`. `FsLike` is injectable: the Tauri
// fs plugin in production, a mock/Node fs in tests. Ports the Python
// `_resolve_media_ref` + `Library.resolve` logic (src/akaru).

import { rememberPrivateNames } from "../api/privateText";
import { type AppCache, appCacheFor, lighterCacheFor } from "./appCache";
import { currentProjectSession } from "./coordinator";
import { workRoot } from "./workFolder";

/** What the importer can learn about a file it must never load. */
export interface MediaProbe {
  /** First 12 hex chars of the sha256 of the whole file. */
  id12: string;
  /** Full sha256 of the whole file. */
  sha256: string;
  size: number;
  head: Uint8Array;
}

export interface FsLike {
  exists(path: string): Promise<boolean>;
  /** Whether each of `paths` exists, in order, from ONE call: a library of linked files is
   *  checked at once instead of a round trip per file (backlog#740). Optional: without it each
   *  path goes through `exists`. */
  existsMany?(paths: string[]): Promise<boolean[]>;
  /** Whether `path` is there, REFUSING when the filesystem could not tell (a folder this user may
   *  not read, a drive that did not answer), where `exists` says no: for a read that takes "not
   *  there" for "empty" (review-230 r3, finding 3). Optional: without it `exists` answers. */
  existsSure?(path: string): Promise<boolean>;
  readTextFile(path: string): Promise<string>;
  writeTextFile(path: string, contents: string): Promise<void>;
  mkdir(path: string): Promise<void>;
  /** Read raw bytes (binary decode, e.g. an ffmpeg rawvideo dump). Optional:
   *  only the production (Tauri/Node) fs + binary-exercising tests implement it. */
  readBytes?(path: string): Promise<Uint8Array>;
  /** Write raw bytes (e.g. a downloaded whisper model). Optional. */
  writeBytes?(path: string, data: Uint8Array): Promise<void>;
  /** Append raw bytes, so a large file can be spooled a chunk at a time instead of
   *  existing in the webview's heap all at once. Optional. */
  appendBytes?(path: string, data: Uint8Array): Promise<void>;
  /** Content-hash id, size and leading bytes of a file on disk, computed WITHOUT
   *  reading it into the webview. Optional (desktop only). `onRead` hears how many bytes are
   *  hashed as the hash goes. */
  probeMedia?(
    path: string,
    headBytes: number,
    onRead?: (read: number, total: number) => void,
  ): Promise<MediaProbe>;
  /** The first `maxBytes` of a file, and nothing past them. Optional (desktop + e2e). */
  readHead?(path: string, maxBytes: number): Promise<Uint8Array>;
  /** `maxBytes` from `offset` on: short or empty past the end. Optional (desktop + e2e). */
  readRange?(path: string, offset: number, maxBytes: number): Promise<Uint8Array>;
  /** The file system's record of a file (its size, its write and change times and which file it is) as one
   *  string, without reading the file: a rewrite that puts the size and write time back still changes it.
   *  Rejects where the file system keeps no change time. Optional (desktop + e2e). */
  fileRecord?(path: string): Promise<string>;
  /** Size and file-vs-directory WITHOUT opening the file. Optional (desktop only).
   *  The cheap answer to both "how big is this?" and "is this a folder?" — asking either
   *  question by reading the file is what took a 16 GB machine down. `mtimeMs` is when the file
   *  was last written, where the platform says. */
  stat?(path: string): Promise<{ isDirectory: boolean; size: number; mtimeMs?: number }>;
  /** List a directory's immediate children. Optional (project-lifecycle ops). */
  readDir?(path: string): Promise<DirEntry[]>;
  /** Recursively delete a file or directory. Optional (delete_project). */
  remove?(path: string): Promise<void>;
  /** Delete a file, never a folder: a folder under the name is refused in the same call, not removed with what it
   *  holds. Optional (desktop); without it {@link ProjectStoreAccess.removeFile} uses `remove`. */
  removeFile?(path: string): Promise<void>;
  /** Move a file/dir to the OS Recycle Bin / Trash (recoverable). Optional: only the
   *  production (Tauri) fs implements it; delete falls back to the app `.trash/` without it. */
  trash?(path: string): Promise<void>;
  /** Copy a single file. Optional (manage_project's duplicate, via a recursive walk). */
  copyFile?(src: string, dst: string): Promise<void>;
  /** Rename/move a file (used for atomic temp -> final writes). Optional. */
  rename?(from: string, to: string): Promise<void>;
  /** Resolve the OS "Downloads" directory (absolute). Optional: only the
   *  production (Tauri) fs implements it. User-facing exports land here
   *  (other NLEs: deliverables go to ~/Downloads, never inside the project). */
  downloadDir?(): Promise<string>;
  /** The app-wide cache folder, outside every project (`<app cache dir>/cache`, see
   *  `appCacheRoot`), where transcripts and loudness figures are kept by file (`appCache.ts`).
   *  Optional: the desktop and the e2e lanes have one; without it nothing is kept between calls. */
  cacheDir?(): Promise<string>;
  /** The app's work folder, outside every project (`<app cache dir>/work`), where a long job keeps
   *  its scratch while it runs (`workFolder.ts`). Optional: without it scratch stays in the
   *  project. */
  workDir?(): Promise<string>;
  /** The folder of the lighter copies of large videos, outside every project (`<app cache dir>/lighter`,
   *  see `appLighterRoot`). Optional: without it there are none, and the preview plays the originals. */
  lighterDir?(): Promise<string>;
}

export interface DirEntry {
  name: string;
  isDirectory: boolean;
}

/** What one look at a path found: a file or a folder, nothing under that name (the file system said so), or nothing it
 *  can say (it refused the look, or failed it). */
export type PathLook =
  | { kind: "file" | "folder"; size: number; mtimeMs: number | null }
  | { kind: "missing" }
  | { kind: "unknown"; why: string };

/** Did the file system say there is nothing under the name: NotFound (ENOENT; on Windows "cannot find the file" or
 *  "the path", os errors 2 and 3), and nothing else. A refused look (os error 5, EACCES) says nothing about what is
 *  there. Only the system's own words count, never a path in the message, since a folder can be named anything:
 *  plugin-fs puts them after the path ("failed to get metadata of path: <path> with error: <words>"), and a path the
 *  app may not look at ("forbidden path: <path>") is a refusal. */
export function saysNotFound(e: unknown): boolean {
  const code = (e as { code?: unknown } | null)?.code;
  if (typeof code === "string") return code === "ENOENT";
  const s = e instanceof Error ? e.message : String(e);
  if (/^forbidden path:/i.test(s)) return false;
  const at = s.lastIndexOf(" with error: ");
  const words = at < 0 ? s : s.slice(at + " with error: ".length);
  return /\bENOENT\b|\(os error [23]\)|no such file or directory|cannot find the (?:file|path) specified/i.test(
    words,
  );
}

export interface LibraryClip {
  id: string;
  /** Where the media lives. For a COPIED clip this is project-relative (POSIX);
   *  for an EXTERNAL (referenced-in-place) clip it is the absolute source path. */
  path: string;
  filename?: string;
  kind?: string;
  aliases?: string[];
  /** True when `path` is an ABSOLUTE reference to a file OUTSIDE the project
   *  (imported by reference, not copied in). */
  external?: boolean;
  [k: string]: unknown;
}

/** The library's file names, so a report can take one out of an error's words (api/privateText.ts). */
function rememberNames(clips: LibraryClip[]): LibraryClip[] {
  rememberPrivateNames(clips.flatMap((c) => [c?.filename, c?.path]));
  return clips;
}

function normSep(p: string): string {
  return p.replace(/\\/g, "/");
}

/** Windows drive (`C:\` or `C:/`), POSIX (`/`), or UNC (`\\server`). The one absolute-path
 *  rule: the export destination validator and the project-location resolver both ask HERE. */
export function isAbsolutePath(p: string): boolean {
  return /^([a-zA-Z]:[\\/]|\/|\\\\)/.test(p);
}
const isAbsolute = isAbsolutePath;

/** Last path segment, separator-agnostic. */
function baseName(p: string): string {
  const parts = normSep(p).split("/");
  return parts[parts.length - 1] ?? "";
}

/** Windows by the webview's agent, as tools/tauri.ts asks it. Not `platform/host`: the test setup loads this module
 *  before a test file's mocks apply, and `host` would be loaded, unmocked, along with it. */
function onWindows(): boolean {
  return typeof navigator !== "undefined" && /Windows/i.test(navigator.userAgent);
}

/** The folder a write at `path` must make first, or "" where there is none to make (a bare name, or a file right at a
 *  drive's, a share's or the filesystem's root). Windows' rules hold on Windows and for a path spelled its way; Mac and
 *  Linux read `//x/y` as `/x/y`, an ordinary folder, and `\` as part of a name. */
function parentDir(path: string): string {
  const windows = onWindows() || /^([a-z]:|\\\\)/i.test(path);
  const cut = windows
    ? Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"))
    : path.lastIndexOf("/");
  if (cut <= 0) return "";
  const parent = path.slice(0, cut).replace(windows ? /[\\/]+$/ : /\/+$/, "");
  return windows && WINDOWS_ROOT.test(parent) ? "" : parent;
}

/** A drive, a share (`\\server\share`) or the extended spelling of one (`\\?\UNC\server\share`): nothing to make. */
const WINDOWS_ROOT =
  /^(?:[a-z]:|[\\/]{2}\?[\\/]UNC(?:[\\/]+[^\\/]+){0,2}|[\\/]{2}[^\\/]*(?:[\\/]+[^\\/]+)?)$/i;

/** True when `ref` is a raw system path an AGENT must never supply — a bare absolute path or a
 *  `..` escape. Absolute paths are INTERNAL only; the agent deals in library refs (media id /
 *  filename) and contained project-relative paths. Single source of the agent-ref rule, shared by
 *  {@link ProjectStoreAccess.resolveMediaRef} (returns null on an unsafe ref) and add_clips /
 *  insert_clips placement (which rejects an unsafe ref but still lets a non-absolute UNRESOLVED ref
 *  fall through to ffprobe). */
export function isUnsafeAgentRef(ref: string): boolean {
  const s = (ref ?? "").trim();
  return isAbsolute(s) || s.split(/[\\/]+/).some((seg) => seg === "..");
}

/** `path` as a native file dialog takes it. The Windows one refuses forward slashes, and the dialog plugin leaves a
 *  share's leading `//`, so the chooser would start elsewhere. Mac and Linux get the path as it is. */
export function dialogPath(path: string): string {
  return onWindows() ? path.replace(/\//g, "\\") : path;
}

/** Join path segments with POSIX separators (accepted by Tauri fs on Windows). */
export function joinPath(...parts: string[]): string {
  return parts
    .map((p, i) =>
      i === 0 ? normSep(p).replace(/\/+$/, "") : normSep(p).replace(/^\/+|\/+$/g, ""),
    )
    .filter((p) => p.length > 0)
    .join("/");
}

/** The internal metadata folder inside each project dir (formerly ".akaru").
 *  Non-dot so it reads cleanly inside an exported bundle; the in-app file tree
 *  still shows only `library/`. Single source of truth for the folder name. */
export const INTERNAL_DIR = "internals";

/** The most this app will ever pull into the webview heap in one go. Sidecars (timeline JSON,
 *  subtitles, a poster) sit far below it; media never comes close. */
export const MAX_HEAP_READ_BYTES = 64 * 1024 * 1024;

const mb = (n: number): string => `${(n / (1024 * 1024)).toFixed(1)} MB`;

const SET_ASIDE = ".corrupt-";

/** Where a damaged file is kept ({@link keepDamagedAside}, for {@link readJsonOrRecover}):
 *  `<path>.corrupt-<time>`. Only it makes this name, and
 *  {@link setAsideOriginal} is the one reader of it. */
export function setAsidePath(path: string, now: number = Date.now()): string {
  return `${path}${SET_ASIDE}${now}`;
}

/** The name of the file whose damaged copy `name` is (`library.json` for
 *  `library.json.corrupt-1764500000000`), or null when `name` is not a copy kept aside. */
export function setAsideOriginal(name: string): string | null {
  const at = name.lastIndexOf(SET_ASIDE);
  return at > 0 ? name.slice(0, at) : null;
}

/** The damaged copies of `path` kept aside beside it, oldest first. A damaged file that was set
 *  aside still says what the project held, so a decision to delete must see it. A folder that is
 *  not there holds none; one that is there but cannot be listed throws, so such a decision fails
 *  closed rather than reading it as "no copies". */
export async function setAsideCopies(store: ProjectStoreAccess, path: string): Promise<string[]> {
  const p = joinPath(path);
  const dir = p.slice(0, p.lastIndexOf("/"));
  const file = p.slice(p.lastIndexOf("/") + 1);
  let entries: DirEntry[];
  try {
    entries = await store.readDir(dir);
  } catch (e) {
    if (await store.exists(dir)) throw e;
    return [];
  }
  const made = (name: string) => Number(name.slice(name.lastIndexOf(SET_ASIDE) + SET_ASIDE.length));
  return entries
    .filter((e) => !e.isDirectory && setAsideOriginal(e.name) === file)
    .map((e) => e.name)
    .sort((a, b) => made(a) - made(b) || a.localeCompare(b));
}

/** A damaged file kept aside: what it named cannot be known, so nothing may be judged unnamed by
 *  the project while its copy is there. */
export class KeptAsideError extends Error {
  constructor(path: string, copies: string[]) {
    super(
      `${path.slice(path.lastIndexOf("/") + 1)} was damaged and is kept aside as ${copies.join(", ")}`,
    );
    this.name = "KeptAsideError";
  }
}

/** The one read behind a decision to DELETE something because a project file does not name it
 *  (the close-time cleanup, an abandoned import's own bytes). {@link readJsonOrRecover} is for
 *  showing a project: it reads a damaged file as empty. This returns the file's text, or null only
 *  when it is genuinely ABSENT, and throws when it EXISTS but cannot be read, or when a damaged copy
 *  of it is kept aside ({@link KeptAsideError}): either way it cannot say what the project names,
 *  so the caller keeps everything. The kept-aside check comes AFTER the read, so a copy made while
 *  this runs is still seen: the rename happened either before the read (the copy is found) or
 *  after it (the damaged text was read and fails to parse). */
export async function readReferenceSource(
  store: ProjectStoreAccess,
  path: string,
): Promise<string | null> {
  let text: string | null;
  try {
    text = await store.readText(path);
  } catch (e) {
    if (await store.exists(path)) throw e; // there but unreadable: fail closed
    text = null; // truly absent: a legitimate empty source
  }
  const copies = await setAsideCopies(store, path);
  if (copies.length) throw new KeptAsideError(path, copies);
  return text;
}

/** Read + JSON-parse a file, PRESERVING the bytes on corruption instead of
 *  silently clobbering them on the next write. Missing (or unreadable) -> the
 *  `fallback` (missing != corrupt). Corrupt JSON -> the raw bytes are moved
 *  aside to a `<path>.corrupt-<ts>` sibling (best-effort) so a newer build or
 *  the user can recover them, then `fallback` is returned so the app still
 *  opens (graceful degrade). Never the read behind a decision to delete: that is
 *  {@link readReferenceSource}, which sees the damage this hides. */
export async function readJsonOrRecover<T>(fs: FsLike, path: string, fallback: T): Promise<T> {
  let raw: string;
  try {
    if (!(await fs.exists(path))) return fallback;
    raw = await fs.readTextFile(path);
  } catch {
    return fallback; // unreadable I/O — treat like missing (nothing to preserve)
  }
  try {
    return JSON.parse(raw) as T;
  } catch {
    await keepDamagedAside(fs, path, raw);
    return fallback;
  }
}

/** Keep the bytes `raw` of a damaged file aside at {@link setAsidePath}, so a newer build or the
 *  person can recover them: moved there when the filesystem can rename, else copied. Best-effort:
 *  it never throws, and never blocks the caller. */
export async function keepDamagedAside(fs: FsLike, path: string, raw: string): Promise<void> {
  const backup = setAsidePath(path);
  try {
    if (fs.rename) await fs.rename(path, backup);
    else await fs.writeTextFile(backup, raw);
  } catch {
    /* best-effort preservation; never block the caller */
  }
}

/** Write text ATOMICALLY on any {@link FsLike}: write a temp sibling then rename
 *  it onto `path` (rename is atomic on one volume), so a concurrent reader never
 *  observes a half-written file. Falls back to a direct write when the fs has no
 *  rename (tests / older platforms) or rename-over-existing is unsupported.
 *  Shared by {@link ProjectStoreAccess.writeTextAtomic} and the project registry. */
export async function atomicWriteText(
  fs: FsLike,
  path: string,
  contents: string,
  guard?: () => boolean,
): Promise<boolean> {
  if (!fs.rename) {
    // No atomic rename (tests / older platforms): the direct write IS the commit, so
    // check the liveness guard right before it.
    if (guard && !guard()) return false;
    await fs.writeTextFile(path, contents);
    return true;
  }
  const rand = Math.random().toString(36).slice(2, 8);
  const dot = path.lastIndexOf(".");
  const tmp =
    dot < 0 ? `${path}.tmp-${rand}` : `${path.slice(0, dot)}.tmp-${rand}${path.slice(dot)}`;
  await fs.writeTextFile(tmp, contents);
  // Re-check the guard at the DEEPEST boundary — right before the rename that atomically commits
  // the file — so a close/supersede that landed DURING the temp write abandons the commit
  // (nothing renamed into place) rather than persisting stale work (finding #2).
  if (guard && !guard()) {
    await fs.remove?.(tmp).catch(() => undefined);
    return false;
  }
  try {
    await fs.rename(tmp, path);
  } catch {
    // rename-over-existing isn't supported here: fall back to a direct write. Re-check the guard
    // first — a close that landed during the failed rename must abandon the fallback write too,
    // which is ALSO async (finding #3). Best-effort clean up the temp either way.
    if (guard && !guard()) {
      await fs.remove?.(tmp).catch(() => undefined);
      return false;
    }
    await fs.writeTextFile(path, contents);
    await fs.remove?.(tmp).catch(() => undefined);
  }
  return true;
}

/** Binary twin of {@link atomicWriteText}: stage a temp sibling then atomically rename it onto
 *  `path` (rename is atomic on one volume), so a crash mid-write never leaves a PARTIAL file at the
 *  destination — the "staged library commit" for content-addressed owned media. Falls back to a
 *  direct write when the fs can't rename; cleans up the temp on a rename failure. */
export async function atomicWriteBytes(fs: FsLike, path: string, data: Uint8Array): Promise<void> {
  if (!fs.writeBytes) throw new Error("this filesystem does not support binary writes");
  if (!fs.rename) {
    await fs.writeBytes(path, data); // no atomic rename -> the direct write IS the commit
    return;
  }
  const rand = Math.random().toString(36).slice(2, 8);
  const tmp = `${path}.tmp-${rand}`; // NOT a media ext -> a leftover temp is never picked up by rescan
  await fs.writeBytes(tmp, data);
  try {
    await fs.rename(tmp, path);
  } catch {
    // rename-over-existing unsupported here -> direct write; clean the temp either way.
    await fs.writeBytes(path, data);
    await fs.remove?.(tmp).catch(() => undefined);
  }
}

// ── Deleted-project tombstones (RF4) ───────────────────────────────────────────
// After a project folder is trashed/deleted, a background writer still bound to
// its (now-gone) dir can be mid-flight — an IndexCoordinator proxy/transcript job,
// the debounced preview-thumbnail write, or a coalesced session persist. If one
// lands AFTER the delete it recreates the folder as orphan litter (no zombie
// project — the registry entry is already gone — just disk clutter). Marking the
// dir dead here makes every ProjectStoreAccess write (and its dir-creating mkdir)
// a silent no-op, so a late writer can't resurrect the folder. Revived when a
// fresh project is (re)created at the same path (defensive; generated ids are
// unique in practice). A hard-kill DURING a write, or a subprocess (ffmpeg) that
// already opened its output before the delete, is out of scope — that's the
// deferred cancellable-jobs / closeProject barrier.
const deadProjectDirs = new Set<string>();

function dirKey(dir: string): string {
  return normSep(dir).replace(/\/+$/, "");
}

/** Drop writes to a project dir that has been trashed/deleted, so an in-flight
 *  background writer can't recreate the folder (RF4). */
export function markProjectDirDead(dir: string): void {
  deadProjectDirs.add(dirKey(dir));
}

/** Clear the dead mark — a fresh project (re)created at the same path is live. */
export function reviveProjectDir(dir: string): void {
  deadProjectDirs.delete(dirKey(dir));
}

/** True when the dir was deleted and its writes should be dropped. */
export function isProjectDirDead(dir: string): boolean {
  return deadProjectDirs.has(dirKey(dir));
}

/** Absolute on-disk path for a catalog clip. An EXTERNAL (referenced-in-place)
 *  clip carries an ABSOLUTE source `path`, so it is used as-is; a COPIED clip
 *  carries a project-relative one joined onto the project dir. Single source of
 *  truth for clip -> path, shared by {@link ProjectStoreAccess.resolveRef} and the
 *  library rescan/delete ops (naively joining an absolute external path onto the
 *  project dir yields nonsense that never exists -- see F12). */
export function clipAbs(projectDir: string, m: LibraryClip): string {
  return m.external ? normSep(m.path) : joinPath(projectDir, m.path);
}

/** The catalog row a (non-absolute) ref names: its id, its filename or an alias, its stored path's
 *  basename, or for a bare ref that basename's stem. */
function rowFor(clips: readonly LibraryClip[], s: string): LibraryClip | null {
  const bare = !/[\\/]/.test(s);
  const base = baseName(s);
  const stem = base.replace(/\.[^./\\]+$/, "");
  return (
    clips.find((c) => c.id === s) ??
    clips.find((c) => c.filename === s || (c.aliases ?? []).includes(s)) ??
    // The stored path's basename, and (for a bare ref) that basename minus its
    // extension: the two shapes a caller derives from what the UI and catalog display.
    clips.find((c) => baseName(c.path) === base || (bare && c.id === stem)) ??
    null
  );
}

/** A LINKED row the user can move or delete; media still being generated has no file yet by design. */
const linkedOnDisk = (c: LibraryClip): boolean =>
  c.external === true && c.status !== "generating" && c.status !== "failed";

/** Whether each of `paths` exists, in order: one call where the filesystem answers many at once. */
async function existsEach(fs: FsLike, paths: string[]): Promise<boolean[]> {
  if (!paths.length) return [];
  return fs.existsMany ? fs.existsMany(paths) : Promise.all(paths.map((p) => fs.exists(p)));
}

/** How many times each project's library was written, whichever store object wrote it: the editor and the assistant's
 *  tools each hold their own over one folder. */
const libraryWrites = new Map<string, number>();

export class ProjectStoreAccess {
  /** The project's session generation captured when THIS store was built. The editor
   *  (makeProjectStore) and the agent tool-host (makeTauriContext) each build their own store
   *  over the same dir; both capture the live generation, so a commit is abandoned once its
   *  store's session is superseded by a close. */
  private readonly sessionGen: number;

  /** The read of the library under way for {@link clipsForLookUp}, and the library's writes when it began. */
  private lookUpRead: { clips: Promise<LibraryClip[]>; writes: number } | null = null;

  constructor(
    readonly projectDir: string,
    private readonly fs: FsLike,
  ) {
    this.sessionGen = currentProjectSession(projectDir);
  }

  /** True while this store's editing session is still the CURRENT one for the project (not
   *  closed/superseded). saveTimeline passes this as the commit guard, so every timeline
   *  mutation, undo, and redo abandons its write once the user has left the project. */
  sessionLive(): boolean {
    return currentProjectSession(this.projectDir) === this.sessionGen;
  }

  /** True once this project's dir has been trashed/deleted (RF4): writes drop to
   *  no-ops so a late background writer can't resurrect the folder. */
  private get dead(): boolean {
    return isProjectDirDead(this.projectDir);
  }

  private catalogPath(): string {
    return joinPath(this.projectDir, INTERNAL_DIR, "library.json");
  }

  async listClips(): Promise<LibraryClip[]> {
    const p = this.catalogPath();
    try {
      if (!(await this.fs.exists(p))) return [];
      const data = JSON.parse(await this.fs.readTextFile(p)) as { clips?: LibraryClip[] };
      return Array.isArray(data.clips) ? rememberNames(data.clips) : [];
    } catch {
      return [];
    }
  }

  /** The library's rows for a view that follows them: {@link listClips} answers a library it cannot
   *  read with no rows, which a view would show as the library emptied (review-230 r2, R2-3). Here
   *  only a library that is not there is empty; one there that cannot be read, that is not a
   *  library, or whose folder the filesystem could not answer about (review-230 r3, finding 3),
   *  throws. Sets nothing aside: the editor's open does that, and tells the person. */
  async readClips(): Promise<LibraryClip[]> {
    const p = this.catalogPath();
    if (!(await this.existsSure(p))) return [];
    let text: string;
    try {
      text = await this.fs.readTextFile(p);
    } catch (e) {
      if (!(await this.existsSure(p).catch(() => true))) return [];
      throw e;
    }
    const data = JSON.parse(text) as { clips?: unknown } | null;
    if (!data || typeof data !== "object" || Array.isArray(data))
      throw new Error(`${p} is not a library`);
    if (data.clips == null) return [];
    if (!Array.isArray(data.clips)) throw new Error(`${p} lists no clips`);
    return rememberNames(data.clips as LibraryClip[]);
  }

  /** The library's rows for looking one ref up. Look-ups asked while the library is being read share that read: a library
   *  panel looks all its tiles up at once, and read the whole library once per tile (art-daddy/backlog#740). Nothing is
   *  kept after the read, and a read that began before the library was written is not shared after it.
   *
   *  A read that fails is made once more, then answers no rows as {@link listClips} does: where the file system cannot
   *  rename, the library is written in place and a read can meet half of it, and a view looks its file up only once. */
  private clipsForLookUp(): Promise<LibraryClip[]> {
    const writes = libraryWrites.get(dirKey(this.projectDir)) ?? 0;
    if (this.lookUpRead?.writes === writes) return this.lookUpRead.clips;
    const read = { clips: this.readClips().catch(() => this.listClips()), writes };
    this.lookUpRead = read;
    const done = (): void => {
      if (this.lookUpRead === read) this.lookUpRead = null;
    };
    void read.clips.then(done, done);
    return read.clips;
  }

  /**
   * Resolve a library id (`media_…`) / filename / alias / project-relative /
   * absolute reference to an absolute path on the shared filesystem, or null
   * when nothing resolves to an existing file.
   *
   * Every strategy is tried in turn. An earlier version returned null as soon as a
   * `media_`-prefixed ref missed an EXACT id, so `media_abc.mp4` — the basename of
   * the `path` the catalog itself stores, and the form shown in the library panel —
   * was unresolvable even though the file was right there.
   */
  async resolveRef(ref: string): Promise<string | null> {
    const s = (ref ?? "").trim();
    if (!s) return null;

    if (isAbsolute(s)) {
      const p = normSep(s);
      return (await this.fs.exists(p)) ? p : null;
    }

    // A ref WITH a directory component is a PATH, and resolves as one. The stem match
    // below is for BARE names only: otherwise any artifact named after its media is
    // swallowed — `internals/cache/thumbnails/<id>.jpg` returned the library VIDEO, and
    // because that answer was non-null it also suppressed the caller's poster fallback.
    const bare = !/[\\/]/.test(s);
    if (!bare) {
      const direct = joinPath(this.projectDir, s);
      if (await this.fs.exists(direct)) return direct;
    }

    const clips = await this.clipsForLookUp();
    const match = rowFor(clips, s);
    if (match) {
      const p = clipAbs(this.projectDir, match);
      if (await this.fs.exists(p)) return p;
    }

    const rel = joinPath(this.projectDir, s);
    return (await this.fs.exists(rel)) ? rel : null;
  }

  /** The LINKED row `ref` names whose file is not on disk: the user moved or deleted it (UJ-014).
   *  The row {@link resolveRef} would pick, or the one an absolute path names exactly. Copied media
   *  lives in the project, so it is never offline. `rows` are the rows to pick from when the caller
   *  already holds the one `ref` names, so the whole library is not read to ask about one file.
   *
   *  The row is found first and only its own file is asked about: a path no linked row names is
   *  never looked for on disk. Every tool's refusal of a ref it could not resolve asks this, with
   *  whatever the assistant typed (media by reference: agentRefs.conformance.test.ts). */
  async offlineMedia(ref: string, rows?: readonly LibraryClip[]): Promise<LibraryClip | null> {
    const s = (ref ?? "").trim();
    if (!s) return null;
    const from = rows ?? (await this.listClips());
    const row = isAbsolute(s)
      ? from.find((c) => c.external === true && normSep(c.path) === normSep(s))
      : rowFor(from, s);
    return row && (await this.isOffline(row)) ? row : null;
  }

  /** The offline rule, for a row a caller already holds: LINKED, and its file is not on disk. */
  async isOffline(row: LibraryClip): Promise<boolean> {
    return linkedOnDisk(row) && !(await this.fs.exists(normSep(String(row.path ?? ""))));
  }

  /** The ids of `rows` (the whole library when omitted) that are offline by {@link isOffline}'s
   *  rule, with every linked file asked about in ONE call where the filesystem can. A check per
   *  row, on every library change, is what froze the window through a folder link (backlog#740). */
  async offlineIds(rows?: readonly LibraryClip[]): Promise<Set<string>> {
    const linked = (rows ?? (await this.listClips())).filter(linkedOnDisk);
    const pathOf = (c: LibraryClip): string => normSep(String(c.path ?? ""));
    const paths = [...new Set(linked.map(pathOf))];
    const there = await existsEach(this.fs, paths);
    const gone = new Set(paths.filter((_, i) => there[i] !== true));
    return new Set(linked.filter((c) => gone.has(pathOf(c))).map((c) => c.id));
  }

  /** The ids of every linked row whose file is gone, in library order. */
  async libraryOffline(): Promise<string[]> {
    const clips = await this.listClips();
    const offline = await this.offlineIds(clips);
    return clips.filter((c) => offline.has(c.id)).map((c) => c.id);
  }

  /** WHICH bytes `abs` holds, the same in every project that uses them: what a transcript or a
   *  loudness figure in the app cache is kept under (4f). Null when that cannot be said (nothing
   *  there, or no stat on this filesystem), and then nothing is cached.
   *  - Media the project owns is its library id, the hash of its bytes at import, and its size.
   *    The app never rewrites it, so the copy in another project is the same file.
   *  - A linked file can be edited or replaced where it lies, so when it was last written (to the
   *    second; filesystems keep different precision) is part of it too. Moved and relinked, it
   *    is still the same file.
   *  - Anything else is its path, size and time. */
  async fileIdentity(abs: string, known?: LibraryClip): Promise<string | null> {
    const s = normSep((abs ?? "").trim());
    if (!s || !this.fs.stat) return null;
    const st = await this.fs.stat(s).catch(() => null);
    if (!st || st.isDirectory) return null;
    // `known` is the row the caller already holds for `abs`, so the whole library is not read for it.
    const row =
      known && normSep(clipAbs(this.projectDir, known)) === s
        ? known
        : (await this.listClips()).find((c) => normSep(clipAbs(this.projectDir, c)) === s);
    if (row && !row.external) return `media:${row.id}:${st.size}`;
    if (typeof st.mtimeMs !== "number" || !Number.isFinite(st.mtimeMs)) return null;
    const written = Math.floor(st.mtimeMs / 1000);
    return row ? `media:${row.id}:${st.size}:${written}` : `file:${s}:${st.size}:${written}`;
  }

  /** WHICH version of the file `abs` is there now: {@link fileIdentity} and the exact time it was last written, for the
   *  app's own media too. For what must never outlive the bytes it was made from (a lighter copy, preview/lighterCopy.ts):
   *  a second is time enough to replace a file by one as large. Null when that cannot be said. */
  async fileVersion(abs: string, known?: LibraryClip): Promise<string | null> {
    const written = (await this.fileStamp(normSep((abs ?? "").trim())))?.mtimeMs ?? null;
    const identity = written === null ? null : await this.fileIdentity(abs, known);
    return identity && `${identity}:${written}`;
  }

  /** The app-wide cache this store's filesystem names, or null where there is none. */
  appCache(): Promise<AppCache | null> {
    return appCacheFor(this.fs);
  }

  /** The lighter copies of large videos and their records, or null where there is no place for them. Only the
   *  screen's compositor may show one (preview/lighterCopy.ts). */
  lighterCopies(): Promise<AppCache | null> {
    return lighterCacheFor(this.fs);
  }

  /** A catalog row whose FILE is not on disk: generation is asynchronous, so a `media_ref` is real
   *  and unresolvable AT THE SAME TIME for as long as the job runs. Every resolver answers null for
   *  one, which reads as "your ref is wrong" — so this exists to let a caller tell the two apart.
   *  Lives here because {@link resolveRef} is the one door refs come through; a copy in one tool is
   *  how 21 `inspect_media` calls in a single session were told "media not found".
   *
   *  It finds the row with the SAME lookup `resolveRef` uses ({@link rowFor}), so every form of a ref
   *  the resolver accepts for ready media (id, filename, alias, stored path, its basename or stem)
   *  names a generation in flight too. It used to match only id, filename and alias, and a model
   *  that wrote `library/<id>.<ext>` had its ref probed as a file that "does not exist". */
  async pendingMedia(ref: string): Promise<{
    id: string;
    path: string;
    kind: string;
    status: string;
    error?: string;
    /** When the job was registered, in epoch seconds, if the row says. */
    added_at?: number;
    /** The length the generation was asked for, in seconds, when the row records a usable one. It is
     *  the only length a video that is still being made has. */
    duration_s?: number;
  } | null> {
    const s = (ref ?? "").trim();
    if (!s || isAbsolute(s)) return null;
    let clips: LibraryClip[];
    try {
      clips = await this.listClips();
    } catch {
      return null;
    }
    const row = rowFor(clips, s);
    const status = row ? String(row.status ?? "") : "";
    if (!row || (status !== "generating" && status !== "failed")) return null;
    const addedAt = Number(row.added_at);
    const asked = Number(row.duration_s);
    return {
      id: String(row.id),
      path: String(row.path ?? ""),
      kind: String(row.kind ?? "video"),
      status,
      ...(row.error != null ? { error: String(row.error) } : {}),
      ...(Number.isFinite(addedAt) && addedAt > 0 ? { added_at: addedAt } : {}),
      ...(Number.isFinite(asked) && asked > 0 ? { duration_s: asked } : {}),
    };
  }

  /**
   * Resolve an AGENT-SUPPLIED media reference (a `media_ref` tool argument the model typed) to an
   * absolute path, but ONLY when it names REGISTERED library media (id `media_…` / filename /
   * alias) or a CONTAINED project-relative path. A bare ABSOLUTE path, or a project-relative path
   * that escapes the project with `..`, is REJECTED (returns null).
   *
   * The read-side guard on an UNTRUSTED agent ref: without it a crafted `media_ref` (e.g. an OS
   * path like `/etc/passwd`) would let a read tool (`video_ask` / `inspect_media`) read an arbitrary
   * file and exfiltrate it to the model. `import_media` `source.path` is the ONE sanctioned way the
   * model links a local file (a WRITE that content-addresses + records it in the catalog); a linked
   * EXTERNAL clip then stays reachable ONLY by its `media_id`, which resolves through the catalog to
   * its registered absolute source — never by a raw absolute string this method would accept. So a
   * media file the model EXPLICITLY imported is inspectable (the accepted linked-media capability),
   * but a one-step "inspect `/etc/passwd`" via a raw absolute ref is still rejected here. Trusted
   * CLIP-DERIVED sources (which may themselves BE an external absolute ref) must keep using
   * {@link resolveRef}; this method is for the untrusted agent argument only.
   */
  async resolveMediaRef(ref: string): Promise<string | null> {
    const s = (ref ?? "").trim();
    if (!s || isUnsafeAgentRef(s)) return null; // reject empty + raw system paths (absolute / `..` escape)
    return this.resolveRef(s);
  }

  /** The LIBRARY ID for an absolute path, when the catalog knows it — the ref the
   *  timeline should store and the model should see. Falls back to the portable
   *  project-relative form for media that was never catalogued. */
  async toMediaRef(absOrRef: string): Promise<string> {
    const s = normSep((absOrRef ?? "").trim());
    if (!s) return s;
    for (const c of await this.listClips()) {
      if (normSep(clipAbs(this.projectDir, c)) === s) return c.id;
    }
    return this.toRef(s);
  }

  /** True when the library links `abs` from outside the project (an EXTERNAL entry): the files
   *  besides the project's own folder that the preview may read, wherever they live (UJ-027). */
  async linksFile(abs: string): Promise<boolean> {
    const s = normSep(abs);
    return (await this.clipsForLookUp()).some(
      (c) => c.external === true && clipAbs(this.projectDir, c) === s,
    );
  }

  /** Where a tool writes a regeneratable output (mirrors ProjectStore.artifact_path -> <internal>/cache/). */
  artifactPath(rel: string): string {
    return joinPath(this.projectDir, INTERNAL_DIR, "cache", rel);
  }

  /**
   * Like {@link artifactPath}, but first creates the output's parent directory
   * (mirrors ProjectStore.artifact_path, which mkdirs the parent). Real
   * ffmpeg/yt-dlp will not create missing output directories themselves.
   */
  async prepareArtifact(rel: string): Promise<string> {
    const full = this.artifactPath(rel);
    // Deleted project: hand back the path but DON'T recreate its dir tree (RF4) —
    // a following ffmpeg/whisper write into the missing dir simply fails.
    if (this.dead) return full;
    await this.fs.mkdir(full.slice(0, full.lastIndexOf("/")));
    return full;
  }

  /**
   * Where a long job writes its SCRATCH (whisper's 16 kHz audio and raw output): this launch's app
   * work folder, outside every project, so a job that outlives its project's close never writes
   * into the project (4i). The parent folder is made. Without a work folder (web, some test fakes),
   * the project's artifact cache, as before.
   */
  async prepareWork(rel: string): Promise<string> {
    const root = await workRoot(this.fs);
    if (!root) return this.prepareArtifact(rel);
    const full = joinPath(root, rel);
    await this.fs.mkdir(full.slice(0, full.lastIndexOf("/")));
    return full;
  }

  /**
   * Absolute destination for a user-facing EXPORT deliverable. Mirrors other NLEs:
   * finished exports land in the OS Downloads dir, never inside the project
   * package (nothing tracks them). Falls back to a cache artifact when the fs
   * can't resolve Downloads (web/tests).
   */
  async exportPath(filename: string): Promise<string> {
    if (this.fs.downloadDir) {
      const dir = await this.fs.downloadDir();
      return joinPath(dir, filename);
    }
    return this.prepareArtifact(`exports/${filename}`);
  }

  exists(path: string): Promise<boolean> {
    return this.fs.exists(path);
  }
  /** {@link FsLike.existsSure}: whether `path` is there, refusing when the filesystem could not
   *  tell. For a read that would take "not there" for "empty". */
  existsSure(path: string): Promise<boolean> {
    return this.fs.existsSure ? this.fs.existsSure(path) : this.fs.exists(path);
  }
  readText(path: string): Promise<string> {
    return this.fs.readTextFile(path);
  }
  writeText(path: string, contents: string): Promise<void> {
    if (this.dead) return Promise.resolve(); // deleted project: drop the write (RF4)
    return this.fs.writeTextFile(path, contents);
  }
  /** Write text ATOMICALLY: write a temp sibling then rename it onto `path`
   *  (rename is atomic on one volume), so a concurrent reader never observes a
   *  half-written file — the race that made timeline.json reads intermittently
   *  fail with "could not read timeline.json". Falls back to a direct write when
   *  the fs has no rename (tests / older platforms). */
  writeTextAtomic(path: string, contents: string, guard?: () => boolean): Promise<boolean> {
    if (this.dead) return Promise.resolve(false); // deleted project: drop the write (RF4)
    const wrote = atomicWriteText(this.fs, path, contents, guard);
    if (joinPath(path) !== this.catalogPath()) return wrote;
    // Counted before the writer hears of it, and after a failed write too: what the file holds then is not known.
    return wrote.finally(() => {
      const dir = dirKey(this.projectDir);
      libraryWrites.set(dir, (libraryWrites.get(dir) ?? 0) + 1);
    });
  }
  /** Read raw bytes from an absolute path. Rejects if the fs has no binary read.
   *
   *  CEILING: whole-file reads are for small sidecars (JSON, subtitles, a poster), never media.
   *  Bytes cross the webview IPC boundary on the way in, which measured 8.3x the file's size in
   *  peak RSS — a 428 MB clip cost 3.5 GB, and a 1 GB one takes a 16 GB machine down. Anything
   *  media-sized must go through `probeMedia` (native, streaming) or be copied by path.
   *
   *  This is a REFUSAL, not a warning, and it lives here rather than in the callers: the last
   *  fix taught each caller to avoid the hazard, and the hazard simply moved to a caller that
   *  had not learned. A loud error names the file and the limit; an OOM names nothing. */
  async readBytes(path: string): Promise<Uint8Array> {
    if (!this.fs.readBytes)
      return Promise.reject(new Error("this filesystem does not support binary reads"));
    const size = await this.byteSize(path);
    if (size !== null && size > MAX_HEAP_READ_BYTES) {
      throw new Error(
        `refusing to read ${mb(size)} into memory (${path}). The ceiling is ${mb(MAX_HEAP_READ_BYTES)}: ` +
          `reading a file this size through the webview costs several times its own size in RAM. ` +
          `Reference it by path, or stream it with probeMedia.`,
      );
    }
    return this.fs.readBytes(path);
  }

  /** The ONE deliberate exception to the ceiling: building a `.artdaddy.zip`, which needs whole
   *  files because the zip writer takes buffers. Callers MUST enforce a total budget — without
   *  streaming zip, a big project cannot be packed at all, and failing with a number beats
   *  taking the machine down. */
  readBytesForArchive(path: string): Promise<Uint8Array> {
    if (!this.fs.readBytes)
      return Promise.reject(new Error("this filesystem does not support binary reads"));
    return this.fs.readBytes(path);
  }

  /** Size in bytes without reading the file, or null when the platform can't say cheaply. */
  async byteSize(path: string): Promise<number | null> {
    if (!this.fs.stat) return null;
    const st = await this.fs.stat(path).catch(() => null);
    return st && !st.isDirectory ? st.size : null;
  }

  /** When a file or folder was last written (ms), or null when the platform can't say. A folder's
   *  time moves when something is added to it or taken out. */
  async writtenAt(path: string): Promise<number | null> {
    if (!this.fs.stat) return null;
    const t = (await this.fs.stat(path).catch(() => null))?.mtimeMs;
    return typeof t === "number" && Number.isFinite(t) ? t : null;
  }

  /** A file's size and last-write time (ms, null where the platform does not say) from one look, without opening
   *  it; null when it is not a file or the platform cannot say. */
  async fileStamp(path: string): Promise<{ size: number; mtimeMs: number | null } | null> {
    if (!this.fs.stat) return null;
    const st = await this.fs.stat(path).catch(() => null);
    if (!st || st.isDirectory) return null;
    const t = st.mtimeMs;
    return { size: st.size, mtimeMs: typeof t === "number" && Number.isFinite(t) ? t : null };
  }

  /** The file system's record of a file (FsLike.fileRecord), or null where there is none to be had. */
  async fileRecord(path: string): Promise<string | null> {
    if (!this.fs.fileRecord) return null;
    return this.fs.fileRecord(path).catch(() => null);
  }

  /** One look at `path` that tells "nothing is there" (the file system said NotFound) from a look it refused; null
   *  where the platform has no look at a single path. */
  async lookAt(path: string): Promise<PathLook | null> {
    if (!this.fs.stat) return null;
    try {
      const st = await this.fs.stat(path);
      const t = st.mtimeMs;
      return {
        kind: st.isDirectory ? "folder" : "file",
        size: st.size,
        mtimeMs: typeof t === "number" && Number.isFinite(t) ? t : null,
      };
    } catch (e) {
      if (saysNotFound(e)) return { kind: "missing" };
      const s = e instanceof Error ? e.message : String(e);
      return { kind: "unknown", why: s.length > 300 ? `${s.slice(0, 300)}…` : s };
    }
  }

  /** Is this path a directory? A stat where the platform has one; otherwise the weaker
   *  "listing it yields children", which cannot tell an empty folder from a file. */
  async isDirectory(path: string): Promise<boolean> {
    if (this.fs.stat) {
      const st = await this.fs.stat(path).catch(() => null);
      if (st) return st.isDirectory;
    }
    if (!this.fs.readDir) return false;
    const entries = await this.fs.readDir(path).catch(() => null);
    return !!entries && entries.length > 0;
  }
  /** Write raw bytes to an absolute path (creating parents). Rejects if unsupported. */
  async writeBytes(path: string, data: Uint8Array): Promise<void> {
    if (this.dead) return; // deleted project: drop the write (RF4)
    if (!this.fs.writeBytes) throw new Error("this filesystem does not support binary writes");
    const parent = parentDir(path);
    if (parent) await this.fs.mkdir(parent);
    await this.fs.writeBytes(path, data);
  }
  /** Write raw bytes ATOMICALLY (stage a temp sibling, then rename onto `path`), so a crash
   *  mid-write never leaves a PARTIAL file at the final content-addressed library path (which
   *  exists() would then treat as a complete copy, so a re-import would skip the corrupt file).
   *  The staged commit for owned media bytes. Falls back to a direct write without rename (tests/web). */
  async writeBytesAtomic(path: string, data: Uint8Array): Promise<void> {
    if (this.dead) return; // deleted project: drop the write (RF4)
    if (!this.fs.writeBytes) throw new Error("this filesystem does not support binary writes");
    const parent = parentDir(path);
    if (parent) await this.fs.mkdir(parent);
    await atomicWriteBytes(this.fs, path, data);
  }

  /** Spool a large file to disk a chunk at a time. Returns false when the fs cannot
   *  append, so the caller keeps its whole-buffer path for tests/web. */
  async appendBytes(path: string, data: Uint8Array): Promise<boolean> {
    if (this.dead) return false;
    if (!this.fs.appendBytes) return false;
    const parent = parentDir(path);
    if (parent) await this.fs.mkdir(parent);
    await this.fs.appendBytes(path, data);
    return true;
  }

  /** Hash + measure a file on disk without loading it. Null when unsupported. `onRead` hears how
   *  many bytes are hashed as the hash goes, where the filesystem says. */
  async probeMedia(
    path: string,
    headBytes = 64 * 1024,
    onRead?: (read: number, total: number) => void,
  ): Promise<MediaProbe | null> {
    if (!this.fs.probeMedia) return null;
    return onRead
      ? this.fs.probeMedia(path, headBytes, onRead)
      : this.fs.probeMedia(path, headBytes);
  }

  /** The first `maxBytes` of a file, or null when it cannot be read. A filesystem without a head
   *  read (tests) reads the whole file under the usual ceiling. */
  async readHead(path: string, maxBytes: number): Promise<Uint8Array | null> {
    try {
      if (this.fs.readHead) return await this.fs.readHead(path, maxBytes);
      return (await this.readBytes(path)).subarray(0, maxBytes);
    } catch {
      return null;
    }
  }

  /** `maxBytes` from `offset` on (short or empty past the end), or null when it cannot be read. A
   *  filesystem without a ranged read (tests) reads the whole file under the usual ceiling. */
  async readRange(path: string, offset: number, maxBytes: number): Promise<Uint8Array | null> {
    try {
      if (this.fs.readRange) return await this.fs.readRange(path, offset, maxBytes);
      return (await this.readBytes(path)).subarray(offset, offset + maxBytes);
    } catch {
      return null;
    }
  }

  /** True when a file can be imported without its bytes passing through the webview. */
  get canStreamImport(): boolean {
    return typeof this.fs.appendBytes === "function" && typeof this.fs.probeMedia === "function";
  }
  /** True when a remote artifact can be streamed, verified natively, and atomically promoted. */
  get canStreamDownload(): boolean {
    return this.canStreamImport && typeof this.fs.rename === "function";
  }

  // ── narrow typed fs capabilities (features go through these, never `fs` directly) ──
  /** True when the fs can rename (atomic same-volume move); features fall back to a
   *  direct write when it can't (web / older platforms). */
  get canRename(): boolean {
    return typeof this.fs.rename === "function";
  }
  /** True when the fs can copy a file natively (the bytes never pass through the webview). */
  get canCopyFile(): boolean {
    return typeof this.fs.copyFile === "function";
  }
  /** True when the fs supports the directory listing + binary read a library rescan needs. */
  get canRescanLibrary(): boolean {
    return !!(this.fs.readDir && this.fs.readBytes);
  }
  /** True when the fs can write raw bytes (a tool skips an optional cache write without it). */
  get canWriteBytes(): boolean {
    return typeof this.fs.writeBytes === "function";
  }
  /** True when the fs can delete files (without it {@link remove} does nothing). */
  get canRemove(): boolean {
    return typeof this.fs.remove === "function";
  }
  /** True when the fs can list a folder (without it {@link readDir} answers with nothing). */
  get canListDir(): boolean {
    return typeof this.fs.readDir === "function";
  }
  /** Delete a file, best-effort (no-op when the fs has no remove). NOT dead-guarded:
   *  the project/library DELETE paths must still be able to clean up. */
  async remove(path: string): Promise<void> {
    await this.fs.remove?.(path);
  }
  /** Delete a file, never a folder, where the platform refuses a folder in the same call (the desktop); elsewhere as
   *  {@link remove}, so a caller looks first that it is a file (libraryRemove.ts). */
  async removeFile(path: string): Promise<void> {
    if (this.fs.removeFile) await this.fs.removeFile(path);
    else await this.fs.remove?.(path);
  }
  /** Atomically rename within one volume. Rejects if unsupported — guard with {@link canRename}. */
  async rename(from: string, to: string): Promise<void> {
    if (!this.fs.rename) throw new Error("this filesystem does not support rename");
    await this.fs.rename(from, to);
  }

  /** Copy a file, creating the destination's parent. Used to pull a referenced-in-place
   *  asset into the project so it stops depending on where the original lives. */
  async copyFile(src: string, dst: string): Promise<void> {
    if (this.dead) return;
    if (!this.fs.copyFile) throw new Error("this filesystem does not support copy");
    const parent = parentDir(dst);
    if (parent) await this.fs.mkdir(parent);
    await this.fs.copyFile(src, dst);
  }
  /** Make a folder and its parents: where the user asked for deliverables, outside the project. */
  async ensureDir(path: string): Promise<void> {
    await this.fs.mkdir(path);
  }
  /** List a directory's immediate entries (empty when the fs can't list). */
  readDir(dir: string): Promise<DirEntry[]> {
    return this.fs.readDir ? this.fs.readDir(dir) : Promise.resolve([]);
  }
  /** OS Downloads dir, or null when the fs can't resolve it (web / tests). */
  downloadDir(): Promise<string | null> {
    return this.fs.downloadDir ? this.fs.downloadDir() : Promise.resolve(null);
  }
  /** Read + parse a JSON file under the project, recovering `fallback` on a missing/corrupt
   *  file (wraps {@link readJsonOrRecover} so callers never touch the raw fs). */
  readJson<T>(path: string, fallback: T): Promise<T> {
    return readJsonOrRecover<T>(this.fs, path, fallback);
  }
  /** The raw filesystem, exposed SOLELY for the ProjectRegistry bootstrap — a persistence class that
   *  needs a full FsLike for global-registry + project-dir ops and lives in a module this store can't
   *  import back without a cycle. Feature / tool code MUST use the typed methods above, never this.
   *  TODO: extract ProjectRegistry to its own module so the store can own it and this can go away. */
  fsForProjectRegistry(): FsLike {
    return this.fs;
  }

  /** Resolve a project-relative (or in-project absolute) path, constrained to
   *  the project dir. Returns null if it escapes (`..`, or outside the root). */
  resolveWritable(ref: string): string | null {
    const s = normSep((ref ?? "").trim());
    if (!s || s.split("/").includes("..")) return null;
    const full = isAbsolute(s) ? s : joinPath(this.projectDir, s);
    const root = normSep(this.projectDir).replace(/\/+$/, "");
    return full === root || full.startsWith(`${root}/`) ? full : null;
  }

  /** Portable reference for a clip/media source: strips the project dir from an
   *  in-project ABSOLUTE path so the stored source (and everything the model sees
   *  via get_timeline) is a project-relative ref (e.g. "library/<id>.<ext>") —
   *  never a full system path. Leaves refs/relative paths + out-of-project
   *  absolutes unchanged. Resolve back to absolute with resolveRef(). */
  toRef(absOrRef: string): string {
    const s = normSep((absOrRef ?? "").trim());
    if (!s || !isAbsolute(s)) return s;
    const root = normSep(this.projectDir).replace(/\/+$/, "");
    return s === root || s.startsWith(`${root}/`) ? s.slice(root.length + 1) : s;
  }

  /** Write a text file at an absolute in-project path, creating its parent.
   *  ATOMIC (temp + rename) so a crash mid-write can't corrupt/truncate the file
   *  — covers the session transcript, style.md, and text artifacts. An optional
   *  `guard` (re-checked right before the atomic rename) abandons the write if the
   *  owning session closed mid-write; returns whether the write committed. */
  async writeProjectText(full: string, contents: string, guard?: () => boolean): Promise<boolean> {
    if (this.dead) return false; // deleted project: drop the write (RF4)
    const parent = parentDir(full);
    if (parent) await this.fs.mkdir(parent);
    return atomicWriteText(this.fs, full, contents, guard);
  }
}
