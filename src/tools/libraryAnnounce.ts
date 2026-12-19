// The library's one announcement: "artdaddy:files-changed", on which the editor's offline list, its
// indexer, the preview's resolved URLs, the library panel and the chat's file list all read the
// project's library again. Its own module with no imports, so the import doors (store/importJobs.ts)
// can hold it without loading the project store.
//
// An announcement carries nothing: every view that hears one reads the library whole. Announced as the
// rows an append added, and added by each view to what it showed, a window's views missed a film another
// window linked, or still listed one it removed, until something read the library whole (review-230 r4
// of backlog#740, blocker 2, and r5).

/** TRAILING debounce: changes less than this apart are announced once. Alone it cannot coalesce a
 *  folder import: callers await between files, which land further apart than this, so a 255-file
 *  folder was announced 255 times (backlog#740). */
export const LIBRARY_CHANGE_QUIET_MS = 50;
/** While a batch holds the announcements, the most often the library is announced. The batch's first
 *  change is still heard after the quiet time above, so the first file shows at once; after that, at
 *  most one announcement per this long, however fast the files land. */
export const BATCH_ANNOUNCE_EVERY_MS = 1000;

let timer: ReturnType<typeof setTimeout> | null = null;
let holds = 0;
let lastAnnounced = Number.NEGATIVE_INFINITY;

function announce(): void {
  timer = null;
  lastAnnounced = Date.now();
  try {
    window.dispatchEvent(new CustomEvent("artdaddy:files-changed"));
  } catch {
    /* non-DOM env (tests) */
  }
}

/** Tell the UI the library changed: every view reads it whole again. TRAILING debounce, because the
 *  listeners re-list the project. While a batch holds the announcements, a change rides on the
 *  announcement already coming (which fires after the change landed), else on one
 *  {@link BATCH_ANNOUNCE_EVERY_MS} after the last; none is dropped. No-op outside a DOM. */
export function notifyLibraryChanged(): void {
  if (typeof window === "undefined") return;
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

/** How long a view whose read failed waits before it reads the library whole again, by itself. */
export const LIBRARY_RETRY_FIRST_MS = 1_000;
/** The longest that wait grows to while the reads keep failing. */
export const LIBRARY_RETRY_MOST_MS = 30_000;

/** One view of a library kept current from its announcements, by reading it whole. ONE read runs at
 *  a time, so an older read can never land after a newer one (review-230 F2): a read asked for while
 *  one runs starts once it ends, and every read asked for meanwhile is that one.
 *
 *  A read that fails leaves the view showing what it showed, but no longer known to be current
 *  (review-230 r2, R2-3). So it is read again: at once on the next announcement, and else by itself
 *  after a wait that starts at a second and doubles to half a minute while the reads keep failing.
 *  Stops for good once `live` says no or `stop` is called. */
export class LibraryFollower {
  private wanted = false;
  private running: Promise<void> | null = null;
  private retry: ReturnType<typeof setTimeout> | null = null;
  private retryMs = LIBRARY_RETRY_FIRST_MS;
  private stopped = false;

  constructor(
    private readonly steps: {
      full: () => Promise<void>;
      live: () => boolean;
    },
  ) {}

  /** Read the whole library again. Settles once the view is current, or its read failed. */
  full(): Promise<void> {
    this.wanted = true;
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
    // The drain is recorded before its first read, so whatever is asked meanwhile joins it.
    await null;
    try {
      while (this.live() && this.wanted) {
        this.wanted = false;
        try {
          await this.steps.full();
          if (this.retry) clearTimeout(this.retry);
          this.retry = null;
          this.retryMs = LIBRARY_RETRY_FIRST_MS;
        } catch {
          this.wanted = true;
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
