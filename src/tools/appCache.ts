// The app-wide cache: work that is expensive to redo and true of a FILE rather than of a project,
// namely transcripts and loudness figures (owner decisions 2026-10-04 and 2026-10-07). It lives
// outside every project (`<app cache dir>/cache`, see `appCacheRoot`), so a file two projects use
// is transcribed once, a duplicated or moved project keeps its transcripts, and a job can store its
// result after the project that asked for it has closed.
//
// The rule for a cache, which this follows: an explicit key, capacity, invalidation rule,
// replacement rule, lifecycle behaviour and stale-result policy.
//  - Key: the caller's. It names the file by its identity (`ProjectStoreAccess.fileIdentity`) plus
//    whatever else the value depends on (model, language, window, span). The key is stored in the
//    entry and checked on every read, so two keys that share a file name read as a miss, never as
//    each other's value.
//  - Capacity: 1 GB of entries.
//  - Replacement: least recently used first, down to 90% of the budget.
//  - Invalidation: none needed. A changed file has another identity, so its old entries are never
//    asked for again and age out.
//  - Lifecycle: one instance per folder, shared by every project and tool in the process (the app
//    runs as a single instance).
//  - Stale results: an entry that cannot be read is a miss; one that cannot be parsed is removed.
//    Nothing here throws: a cache that cannot answer is a miss, and the caller does the work.
//
// The lighter copies of large videos (preview/lighterCopy.ts) are kept by the same class in a second folder beside it,
// with a budget of their own ({@link lighterCacheFor}): ten gigabytes of pictures would push every transcript out of
// this one.
import { _forgetCopyFolders, noteCopyFolder } from "./copyFolders";
import { shortHash } from "./hash";
import { atomicWriteText, type FsLike, joinPath } from "./store";
import { isStale, isTempName } from "./tempNames";

/** The owner's ceiling for the whole cache (2026-10-07). */
export const APP_CACHE_BUDGET_BYTES = 1024 ** 3;
/** The same for the lighter copies of large videos, a cache of their own ({@link lighterCacheFor}): files a hundred
 *  times the size of a transcript. */
export const LIGHTER_BUDGET_BYTES = 10 * 1024 ** 3;
/** Eviction stops here, so one new entry does not trigger a sweep per write. */
const AFTER_EVICTION = 0.9;
const INDEX = "index.json";
const FLUSH_DELAY_MS = 1000;

interface Usage {
  bytes: number;
  used: number;
}

const utf8Bytes = (s: string): number => new TextEncoder().encode(s).length;

export class AppCache {
  private usage: Map<string, Usage> | null = null;
  private loading: Promise<void> | null = null;
  private total = 0;
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  /** Writes to the index and evictions run one at a time. */
  private chain: Promise<unknown> = Promise.resolve();
  /** What was used at or after this moment was used by this run of the app. */
  private readonly born: number;

  constructor(
    private readonly fs: FsLike,
    readonly root: string,
    private readonly budget: number = APP_CACHE_BUDGET_BYTES,
    private readonly now: () => number = () => Date.now(),
    /** Whether an entry this PC refused to delete goes on being counted: it still takes its room. */
    private readonly countRefused = false,
  ) {
    this.born = now();
  }

  /** The entry's place, relative to the root. The hash only spreads keys over file names; the key
   *  itself, kept in the entry, decides what the entry answers. */
  private relFor(namespace: string, key: string): string {
    return `${namespace}/${shortHash(key)}${shortHash(`${key}\u0001`)}.json`;
  }

  /** The value stored under `key`, or null. A hit counts as a use. Never throws: a cache that
   *  cannot answer is a miss, and the caller does the work. */
  async get<T>(namespace: string, key: string): Promise<T | null> {
    try {
      return await this.read<T>(namespace, key);
    } catch {
      return null;
    }
  }

  private async read<T>(namespace: string, key: string): Promise<T | null> {
    await this.load();
    const rel = this.relFor(namespace, key);
    let raw: string;
    try {
      raw = await this.fs.readTextFile(joinPath(this.root, rel));
    } catch {
      this.forget(rel); // evicted, or never written: not ours to count any more
      return null;
    }
    let entry: { key?: unknown; value?: unknown };
    try {
      entry = JSON.parse(raw) as { key?: unknown; value?: unknown };
    } catch {
      await this.drop(rel);
      return null;
    }
    if (entry.key !== key || entry.value === undefined) return null;
    const u = this.usage?.get(rel);
    if (u) u.used = this.now();
    else this.account(rel, utf8Bytes(raw));
    this.scheduleFlush();
    return entry.value as T;
  }

  /** Store `value` under `key`. False when it could not be written: the caller has its answer
   *  either way, and the next ask computes it again. Never throws. */
  async put(namespace: string, key: string, value: unknown): Promise<boolean> {
    try {
      await this.load();
      const rel = this.relFor(namespace, key);
      const raw = JSON.stringify({ key, value });
      await this.fs.mkdir(joinPath(this.root, namespace));
      await atomicWriteText(this.fs, joinPath(this.root, rel), raw);
      this.account(rel, utf8Bytes(raw));
      if (this.total > this.budget) await this.serial(() => this.evict(rel));
      this.scheduleFlush();
      return true;
    } catch {
      return false;
    }
  }

  // An entry can also be a whole FILE its maker writes by itself (a lighter copy of a video, preview/lighterMaker.ts):
  // it asks where to write (placeFor), then has what it wrote counted (adopt) or taken away (discard). From then on it
  // is an entry like any other, which its reader says it used (touch). None of these throws either.

  /** Where the entry `rel` lies, whether or not it is there. */
  pathOf(rel: string): string {
    return joinPath(this.root, rel);
  }

  /** Make room for the entry `rel`, which will take `bytes`, before it is written: the parts of files an earlier run left
   *  beside it go, then the entries this run of the app has not used, the one used longest ago first. False when that is
   *  not enough: the budget would be passed, so it is not to be written. Nothing is given up for a file there is no room
   *  for either way. For a cache with one writer at a time: the part another one is writing would go too. */
  async makeRoom(rel: string, bytes: number): Promise<boolean> {
    try {
      await this.load();
      return await this.serial(async () => {
        await this.dropParts(rel.slice(0, rel.indexOf("/")));
        const usage = this.usage ?? new Map<string, Usage>();
        const taken = (): number => this.total - (usage.get(rel)?.bytes ?? 0) + bytes;
        const unused = [...usage]
          .filter(([other, u]) => other !== rel && u.used < this.born)
          .sort((a, b) => a[1].used - b[1].used);
        const least = unused.reduce((n, [, u]) => n - u.bytes, taken());
        if (least > this.budget) return false;
        for (const [other] of unused) {
          if (taken() <= this.budget) break;
          await this.drop(other);
        }
        this.scheduleFlush();
        return taken() <= this.budget;
      });
    } catch {
      return false;
    }
  }

  /** Where to write the entry `rel`, its folder made. Null when the folder cannot be. */
  async placeFor(rel: string): Promise<string | null> {
    try {
      const path = this.pathOf(rel);
      await this.fs.mkdir(path.slice(0, path.lastIndexOf("/")));
      return path;
    } catch {
      return null;
    }
  }

  /** Count the file written at `rel`, and make room for it. Its size, or null when nothing is there, or when it is
   *  larger than the whole budget and was not kept. */
  async adopt(rel: string): Promise<number | null> {
    try {
      await this.load();
      const bytes = (await this.fs.stat?.(this.pathOf(rel)))?.size;
      if (bytes === undefined) return null;
      this.account(rel, bytes);
      if (this.total > this.budget) await this.serial(() => this.evict(rel));
      this.scheduleFlush();
      return this.usage?.has(rel) ? bytes : null;
    } catch {
      return null;
    }
  }

  /** The entry `rel` is used now. */
  async touch(rel: string): Promise<void> {
    await this.load().catch(() => undefined);
    const u = this.usage?.get(rel);
    if (!u) return;
    u.used = this.now();
    this.scheduleFlush();
  }

  /** Take the entry `rel` away. */
  async discard(rel: string): Promise<void> {
    await this.load().catch(() => undefined);
    await this.drop(rel).catch(() => undefined);
    this.scheduleFlush();
  }

  /** Persist the record of what was used when, now. */
  flush(): Promise<void> {
    if (this.flushTimer) clearTimeout(this.flushTimer);
    this.flushTimer = null;
    return this.serial(async () => {
      if (!this.usage) return;
      const entries: Record<string, Usage> = {};
      for (const [rel, u] of this.usage) entries[rel] = u;
      await atomicWriteText(
        this.fs,
        joinPath(this.root, INDEX),
        JSON.stringify({ version: 1, entries }),
      ).catch(() => undefined);
    });
  }

  /** Bytes held, as this instance counts them. */
  async size(): Promise<number> {
    await this.load();
    return this.total;
  }

  /** Forget pending work; for tests that reset between cases. */
  dispose(): void {
    if (this.flushTimer) clearTimeout(this.flushTimer);
    this.flushTimer = null;
  }

  private account(rel: string, bytes: number): void {
    if (!this.usage) return;
    const prev = this.usage.get(rel);
    this.total += bytes - (prev?.bytes ?? 0);
    this.usage.set(rel, { bytes, used: this.now() });
  }

  private scheduleFlush(): void {
    if (this.flushTimer) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      void this.flush();
    }, FLUSH_DELAY_MS);
  }

  private serial<T>(op: () => Promise<T>): Promise<T> {
    const run = this.chain.then(op, op);
    this.chain = run.catch(() => undefined);
    return run;
  }

  private async drop(rel: string): Promise<void> {
    const path = joinPath(this.root, rel);
    let refused = false;
    await this.fs.remove?.(path).catch(() => {
      refused = true;
    });
    if (refused && this.countRefused && (await this.fs.exists(path).catch(() => true))) return;
    this.forget(rel);
  }

  /** Take away what was half written in `namespace`. A part that stays (something still writes it) is counted. */
  private async dropParts(namespace: string): Promise<void> {
    const folder = joinPath(this.root, namespace);
    for (const rel of [...(this.usage?.keys() ?? [])]) if (isTempName(rel)) this.forget(rel);
    for (const f of (await this.fs.readDir?.(folder).catch(() => [])) ?? []) {
      if (f.isDirectory || !isTempName(f.name)) continue;
      const rel = `${namespace}/${f.name}`;
      const part = await this.fs.stat?.(joinPath(folder, f.name)).catch(() => null);
      this.account(rel, part?.size ?? 0);
      await this.drop(rel);
    }
  }

  private forget(rel: string): void {
    const u = this.usage?.get(rel);
    if (!u) return;
    this.total -= u.bytes;
    this.usage?.delete(rel);
  }

  /** Least recently used out until the cache is back under its mark. The entry just written is
   *  the most recent, so it is never the one that goes, unless it alone is over the budget: then it
   *  goes, and nothing else does. */
  private async evict(keep: string): Promise<void> {
    if (!this.usage || this.total <= this.budget) return;
    if ((this.usage.get(keep)?.bytes ?? 0) > this.budget) {
      await this.drop(keep);
      if (this.total <= this.budget) return;
    }
    const mark = this.budget * AFTER_EVICTION;
    const oldest = [...this.usage.entries()]
      .filter(([rel]) => rel !== keep)
      .sort((a, b) => a[1].used - b[1].used);
    for (const [rel] of oldest) {
      if (this.total <= mark) break;
      await this.drop(rel);
    }
  }

  /** The record of use, read once. The folder decides what is held (an entry written just before
   *  a crash, and never recorded, still counts and can still be evicted); the index decides when
   *  each was last used, and a file it does not know is dated by when it was written. */
  private load(): Promise<void> {
    this.loading ??= (async () => {
      const recorded = new Map<string, Usage>();
      try {
        const raw = JSON.parse(await this.fs.readTextFile(joinPath(this.root, INDEX))) as {
          entries?: Record<string, Usage>;
        };
        for (const [rel, u] of Object.entries(raw.entries ?? {}))
          if (Number.isFinite(u?.bytes) && Number.isFinite(u?.used)) recorded.set(rel, u);
      } catch {
        /* no index yet, or unreadable: the folder alone says what is held */
      }
      let usage: Map<string, Usage>;
      try {
        usage = (await this.scan(recorded)) ?? recorded;
      } catch {
        usage = recorded; // the folder could not be read: go on what the index says
      }
      this.usage = usage;
      this.total = [...usage.values()].reduce((n, u) => n + u.bytes, 0);
      if (this.total > this.budget) await this.serial(() => this.evict(""));
    })();
    return this.loading;
  }

  /** What the folder holds, dated from `recorded` where it can be. Null when this filesystem
   *  cannot list a folder, and then the index is all there is to go on. */
  private async scan(recorded: Map<string, Usage>): Promise<Map<string, Usage> | null> {
    if (!this.fs.readDir || !this.fs.stat) return null;
    const usage = new Map<string, Usage>();
    const dirs = await this.fs.readDir(this.root).catch(() => []);
    for (const dir of dirs) {
      if (!dir.isDirectory) continue;
      const base = joinPath(this.root, dir.name);
      for (const f of await this.fs.readDir(base).catch(() => [])) {
        if (f.isDirectory) continue;
        const rel = `${dir.name}/${f.name}`;
        const path = joinPath(base, f.name);
        const known = recorded.get(rel);
        if (known && !isTempName(f.name)) {
          usage.set(rel, known);
          continue;
        }
        const st = await this.fs.stat(path).catch(() => null);
        if (!st) continue;
        const written = st.mtimeMs ?? 0;
        // A write that crashed between its temporary file and the rename leaves the temporary.
        if (isTempName(f.name)) {
          if (isStale(written, this.now())) await this.fs.remove?.(path).catch(() => undefined);
          continue;
        }
        usage.set(rel, { bytes: st.size, used: written });
      }
    }
    return usage;
  }
}

const caches = new Map<string, AppCache>();
const cacheRoots = new WeakMap<FsLike, Promise<string | null>>();
const lighterRoots = new WeakMap<FsLike, Promise<string | null>>();

/** The one cache for the folder `fs` names, or null when this filesystem has no app cache (some
 *  test fakes): then nothing is kept between calls, which is slower and never wrong. */
export function appCacheFor(fs: FsLike): Promise<AppCache | null> {
  return cacheIn(
    fs,
    cacheRoots,
    fs.cacheDir?.bind(fs),
    (root) => new AppCache(fs, root, APP_CACHE_BUDGET_BYTES),
  );
}

/** The one cache of the lighter copies of large videos (preview/lighterCopy.ts), in a folder and with a budget of its
 *  own, or null when this filesystem has no place for them: then the preview plays the originals. Asked for only while
 *  their setting is on; from the first ask no command may read a file in it (copyFolders.ts). */
export async function lighterCacheFor(fs: FsLike): Promise<AppCache | null> {
  const cache = await cacheIn(
    fs,
    lighterRoots,
    fs.lighterDir?.bind(fs),
    (root) => new AppCache(fs, root, LIGHTER_BUDGET_BYTES, undefined, true),
  );
  if (cache) noteCopyFolder(cache.root);
  return cache;
}

async function cacheIn(
  fs: FsLike,
  roots: WeakMap<FsLike, Promise<string | null>>,
  folder: (() => Promise<string>) | undefined,
  open: (root: string) => AppCache,
): Promise<AppCache | null> {
  let root = roots.get(fs);
  if (!root) {
    root = folder
      ? folder().then(
          (r) => (r ? r.replace(/\\/g, "/").replace(/\/+$/, "") : null),
          () => null,
        )
      : Promise.resolve(null);
    roots.set(fs, root);
  }
  const dir = await root;
  if (!dir) return null;
  let cache = caches.get(dir);
  if (!cache) {
    cache = open(dir);
    caches.set(dir, cache);
  }
  return cache;
}

/** Tests only: drop every shared instance, so one case's entries never answer another's. */
export function _resetAppCaches(): void {
  for (const c of caches.values()) c.dispose();
  caches.clear();
  _forgetCopyFolders();
}
