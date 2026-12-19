// The library's one announcement: "artdaddy:files-changed", on which the editor's offline list, its
// indexer, the preview's resolved URLs, the library panel and the chat's file list all follow the
// project's library. Its own module with no runtime imports, so the import doors
// (store/importJobs.ts) can hold it without loading the project store.
//
// An announcement says what changed when it can: the rows an import added, by project. Each
// listener then adds those rows to what it already shows instead of reading the whole library
// again; one that re-read the library on every file of a folder read 1 + 2 + ... + N rows over the
// folder (review-230 of backlog#740). Any other change (a removal, a relink, a rename, a hand-made
// event with no detail) is announced as one only a whole re-read can answer.
//
// Rows are only handed to the views when they were appended to the revision the views were last
// told of. Every commit names the revision it wrote, and an append the one it appended to; a view
// hears only its own window's announcements, in order, so the window's last announced revision is
// the one its views show. An append to anything else (a library another window or program wrote
// since, which no announcement here told) is announced as a change to read whole: added to what
// the views showed, its rows had left a film the other window linked missing, and a film it
// removed still listed (review-230 r4 of backlog#740, blocker 2).
import type { LibraryClip } from "./store";

/** TRAILING debounce: changes less than this apart are announced once. Alone it cannot coalesce a
 *  folder import: callers await between files, which land further apart than this, so a 255-file
 *  folder was announced 255 times (backlog#740). */
export const LIBRARY_CHANGE_QUIET_MS = 50;
/** While a batch holds the announcements, the most often the library is announced. The batch's first
 *  change is still heard after the quiet time above, so the first file shows at once; after that, at
 *  most one announcement per this long, however fast the files land. */
export const BATCH_ANNOUNCE_EVERY_MS = 1000;

/** What an announcement carries: the rows each project's library gained, or `full` when only reading
 *  the whole library again can say what changed. */
export interface LibraryChangeDetail {
  full: boolean;
  changes: { dir: string; rows: LibraryClip[] }[];
}

/** A commit of the library of the project in `dir`, as its writer announces it: `wrote` is the
 *  revision the commit made (numbered by the writer, rising in this window). A commit whose one
 *  change is `rows` appended names them, and `base`, the revision it appended them to. */
export interface LibraryCommit {
  dir: string;
  wrote: number;
  base?: number;
  rows?: readonly LibraryClip[];
}

let timer: ReturnType<typeof setTimeout> | null = null;
let holds = 0;
let lastAnnounced = Number.NEGATIVE_INFINITY;
/** What the next announcement says: everything, or the rows gained per project (latest row per id). */
let pendingFull = false;
const pendingRows = new Map<string, Map<string, LibraryClip>>();
/** By project, the revision of the last commit this window announced: what its views were told, or
 *  are about to be. */
const tips = new Map<string, number>();

/** A project folder as announcements compare it: one separator, no trailing one. */
const dirKey = (dir: string): string =>
  String(dir ?? "")
    .replace(/\\/g, "/")
    .replace(/\/+$/, "");

function announce(): void {
  timer = null;
  lastAnnounced = Date.now();
  const detail: LibraryChangeDetail = pendingFull
    ? { full: true, changes: [] }
    : {
        full: false,
        changes: [...pendingRows].map(([dir, rows]) => ({ dir, rows: [...rows.values()] })),
      };
  pendingFull = false;
  pendingRows.clear();
  try {
    window.dispatchEvent(new CustomEvent("artdaddy:files-changed", { detail }));
  } catch {
    /* non-DOM env (tests) */
  }
}

/** Tell the UI the library changed. `change` is a commit of a project's library: when its one change
 *  is rows appended to the revision this window last announced for that project, the views add
 *  those rows; else, and with no `change` at all, every view reads the library whole again.
 *  TRAILING debounce, because the listeners re-list the project. While a batch holds the
 *  announcements, a change rides on the announcement already coming (which fires after the change
 *  landed), else on one {@link BATCH_ANNOUNCE_EVERY_MS} after the last; none is dropped. No-op
 *  outside a DOM. */
export function notifyLibraryChanged(change?: LibraryCommit): void {
  if (typeof window === "undefined") return;
  const key = change ? dirKey(change.dir) : "";
  const rows =
    change?.rows && change.base !== undefined && change.base === tips.get(key) ? change.rows : null;
  if (change) tips.set(key, change.wrote);
  if (!rows) {
    pendingFull = true;
    pendingRows.clear();
  } else if (!pendingFull) {
    const pending = pendingRows.get(key) ?? new Map<string, LibraryClip>();
    for (const row of rows) pending.set(String(row.id), row);
    pendingRows.set(key, pending);
  }
  if (holds > 0) {
    if (timer) return;
    const sinceLast = Date.now() - lastAnnounced;
    // Clamped both ways: a clock that jumped back must not hold the library for longer than a beat.
    const wait = Math.min(
      BATCH_ANNOUNCE_EVERY_MS,
      Math.max(LIBRARY_CHANGE_QUIET_MS, BATCH_ANNOUNCE_EVERY_MS - sinceLast),
    );
    timer = setTimeout(announce, wait);
    return;
  }
  if (timer) clearTimeout(timer);
  timer = setTimeout(announce, LIBRARY_CHANGE_QUIET_MS);
}

/** Hold the announcements for a batch (a folder import, a multi-file drop). Every file's catalog
 *  write announces, and a 255-file folder announced on each one froze the window (backlog#740).
 *  While held, changes are announced at most once per {@link BATCH_ANNOUNCE_EVERY_MS} and none is
 *  dropped; the last release announces what is left after the usual quiet time. Holds nest.
 *  Returns the release, which is safe to call twice. */
export function holdLibraryAnnouncements(): () => void {
  holds += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    holds -= 1;
    if (holds === 0 && timer) {
      clearTimeout(timer);
      timer = setTimeout(announce, LIBRARY_CHANGE_QUIET_MS);
    }
  };
}

/** What an announcement says about the library of the project in `dir`: null when it must be read
 *  again whole (a change only a re-read can answer, or an event with no detail), else the rows it
 *  gained, none when the change was another project's. */
export function libraryRowsChanged(e: Event, dir: string): LibraryClip[] | null {
  const detail = (e as CustomEvent<unknown>).detail as Partial<LibraryChangeDetail> | null;
  if (!detail || typeof detail !== "object" || detail.full !== false) return null;
  if (!Array.isArray(detail.changes)) return null;
  const key = dirKey(dir);
  const rows: LibraryClip[] = [];
  for (const c of detail.changes)
    if (c && dirKey(c.dir) === key && Array.isArray(c.rows)) rows.push(...c.rows);
  return rows;
}

/** How long a view whose read failed waits before it reads the library whole again, by itself. */
export const LIBRARY_RETRY_FIRST_MS = 1_000;
/** The longest that wait grows to while the reads keep failing. */
export const LIBRARY_RETRY_MOST_MS = 30_000;

/** One view of a library kept current from its announcements: read whole when that is asked for,
 *  else given the rows the library gained. ONE step runs at a time, in the order asked, so an older
 *  read can never land after a newer one (review-230 F2): rows that arrive while a read waits to
 *  start are covered by it and dropped, rows that arrive while it runs are added after it.
 *
 *  A step that fails leaves the view showing what it showed, but no longer known to be current:
 *  the rows it failed to add are lost to it, and adding later rows would skip them (review-230 r2,
 *  R2-3). So the view is marked stale and read whole: at once on the next announcement, and else by
 *  itself after a wait that starts at a second and doubles to half a minute while the reads keep
 *  failing. Stops for good once `live` says no or `stop` is called. */
export class LibraryFollower {
  private wantFull = false;
  private rows: LibraryClip[] = [];
  private running: Promise<void> | null = null;
  private retry: ReturnType<typeof setTimeout> | null = null;
  private retryMs = LIBRARY_RETRY_FIRST_MS;
  private stopped = false;

  constructor(
    private readonly steps: {
      full: () => Promise<void>;
      rows: (rows: LibraryClip[]) => Promise<void>;
      live: () => boolean;
    },
  ) {}

  /** Read the whole library again. Settles once the view is current, or its read failed. */
  full(): Promise<void> {
    this.wantFull = true;
    this.rows = [];
    return this.drain();
  }

  /** Add the rows the library gained. Settles once the view is current, or its read failed. */
  add(rows: readonly LibraryClip[]): Promise<void> {
    if (!this.wantFull) this.rows.push(...rows);
    return this.drain();
  }

  /** Follow no more: nothing is read again, a pending retry included. */
  stop(): void {
    this.stopped = true;
    if (this.retry) clearTimeout(this.retry);
    this.retry = null;
  }

  private live(): boolean {
    return !this.stopped && this.steps.live();
  }

  private drain(): Promise<void> {
    this.running ??= this.loop();
    return this.running;
  }

  private async loop(): Promise<void> {
    // The drain is recorded before its first step, so whatever is asked meanwhile joins it.
    await null;
    try {
      while (this.live() && (this.wantFull || this.rows.length > 0)) {
        try {
          if (this.wantFull) {
            this.wantFull = false;
            this.rows = [];
            await this.steps.full();
            if (this.retry) clearTimeout(this.retry);
            this.retry = null;
          } else {
            const rows = this.rows;
            this.rows = [];
            await this.steps.rows(rows);
          }
          this.retryMs = LIBRARY_RETRY_FIRST_MS;
        } catch {
          this.wantFull = true;
          this.rows = [];
          this.retryLater();
          break;
        }
      }
    } finally {
      this.running = null;
    }
  }

  private retryLater(): void {
    if (this.retry || !this.live()) return;
    const wait = this.retryMs;
    this.retryMs = Math.min(wait * 2, LIBRARY_RETRY_MOST_MS);
    this.retry = setTimeout(() => {
      this.retry = null;
      if (this.live()) void this.drain();
    }, wait);
  }
}
