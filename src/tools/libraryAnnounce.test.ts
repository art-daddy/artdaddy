// The library is announced on "artdaddy:files-changed", and every announcement re-reads the whole project in the
// editor, the library panel and the chat. A folder of 255 files was announced 255 times, one re-read per file, and
// the window froze (art-daddy/backlog#740). While a batch holds the announcements, the library is announced at most
// once a second, the batch's first file is heard at once, and no change is left unheard.
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  BATCH_ANNOUNCE_EVERY_MS as EVERY,
  LIBRARY_CHANGE_QUIET_MS as QUIET,
  LIBRARY_RETRY_FIRST_MS,
  LIBRARY_RETRY_MOST_MS,
  type LibraryCommit,
  LibraryFollower,
  holdLibraryAnnouncements,
  libraryRowsChanged,
  notifyLibraryChanged,
} from "./libraryAnnounce";
import type { LibraryClip } from "./store";

/** What happened, in the order it happened: a change, an announcement heard, or the last hold let go. */
type Event = { kind: "change" | "heard" | "free"; at: number; held: boolean };

let log: Event[] = [];
/** The holds this file has taken and not yet let go. */
let held = 0;
const note = (kind: Event["kind"]): void => void log.push({ kind, at: Date.now(), held: held > 0 });
const onHeard = (): void => note("heard");
const change = (): void => {
  note("change");
  notifyLibraryChanged();
};
/** A hold whose release is counted once here, however often it is called: what the module must do too. */
function hold(): () => void {
  const release = holdLibraryAnnouncements();
  held += 1;
  let counted = false;
  return () => {
    release();
    if (counted) return;
    counted = true;
    held -= 1;
    if (held === 0) note("free");
  };
}
const heardAt = (): number[] => log.filter((e) => e.kind === "heard").map((e) => e.at);

/** How long each change waited to be heard; Infinity for one never heard. Read in the order things happened, not by
 *  time: an announcement logged at the same instant as a change, and before it, did not carry it. */
function waits(events: Event[]): number[] {
  const out: number[] = [];
  let pending: number[] = [];
  for (const e of events) {
    if (e.kind === "change") pending.push(e.at);
    if (e.kind !== "heard") continue;
    out.push(...pending.map((at) => e.at - at));
    pending = [];
  }
  return [...out, ...pending.map(() => Infinity)];
}

/** The time between each two announcements with the library held all the way between them. */
function heldGaps(events: Event[]): number[] {
  const gaps: number[] = [];
  let last: Event | null = null;
  for (const e of events) {
    if (e.kind === "free") last = null;
    if (e.kind !== "heard") continue;
    if (last && e.held) gaps.push(e.at - last.at);
    last = e.held ? e : null;
  }
  return gaps;
}

/** Announcements with no change since the one before. */
function unprompted(events: Event[]): number {
  let n = 0;
  let changed = false;
  for (const e of events) {
    if (e.kind === "change") changed = true;
    if (e.kind !== "heard") continue;
    if (!changed) n += 1;
    changed = false;
  }
  return n;
}

// The module keeps the time of its last announcement, as the app does. Each case starts a day after the last one
// ended, so it starts with the library long quiet.
let epoch = Date.UTC(2030, 0, 1);
function freshDay(): void {
  epoch += 24 * 3600 * 1000;
  vi.setSystemTime(epoch);
  log = [];
  held = 0;
}

beforeEach(() => {
  vi.useFakeTimers();
  freshDay();
  window.addEventListener("artdaddy:files-changed", onHeard);
});
afterEach(() => {
  // What is still due fires before the clock goes back to real time: a timer dropped with the fake clock would stay
  // set in the module, and the next case's changes would wait on it for ever.
  vi.runAllTimers();
  window.removeEventListener("artdaddy:files-changed", onHeard);
  vi.useRealTimers();
});

describe("with no batch running", () => {
  it("announces changes that land close together once, a beat after the last of them", () => {
    change();
    vi.advanceTimersByTime(QUIET - 10);
    change();
    vi.advanceTimersByTime(QUIET - 10);
    change();
    const last = Date.now();
    vi.advanceTimersByTime(QUIET - 1);
    expect(heardAt()).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(heardAt()).toEqual([last + QUIET]);
  });

  it("announces every change that lands further apart than that: 600 files are 600 re-reads", () => {
    for (let i = 0; i < 600; i++) {
      change();
      vi.advanceTimersByTime(100);
    }
    expect(heardAt()).toHaveLength(600);
  });
});

describe("while a batch holds the announcements", () => {
  it("hears the batch's first file a beat after it lands", () => {
    const release = hold();
    change();
    vi.advanceTimersByTime(QUIET - 1);
    expect(heardAt()).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(heardAt()).toHaveLength(1);
    release();
  });

  it("announces 600 files landing 100 ms apart at most once a second, and leaves none unheard", () => {
    const release = hold();
    for (let i = 0; i < 600; i++) {
      change();
      vi.advanceTimersByTime(100);
    }
    release();
    vi.advanceTimersByTime(EVERY + QUIET);
    // A minute of files: one announcement a second, the first file's and what is left at the end.
    expect(heardAt().length).toBeLessThanOrEqual(60 + 2);
    expect(Math.min(...heldGaps(log))).toBeGreaterThanOrEqual(EVERY);
    expect(Math.max(...waits(log))).toBeLessThanOrEqual(EVERY);
    expect(unprompted(log)).toBe(0);
  });

  it("says what is left a beat after the batch ends, not at the next second", () => {
    const start = Date.now();
    const release = hold();
    change();
    vi.advanceTimersByTime(QUIET); // the first file, heard
    vi.advanceTimersByTime(100);
    change(); // due a second after the first was heard
    vi.advanceTimersByTime(100);
    const ended = Date.now();
    release();
    vi.advanceTimersByTime(EVERY * 2);
    expect(heardAt()).toEqual([start + QUIET, ended + QUIET]);
  });

  it("says nothing more when a batch ends with everything already heard", () => {
    const release = hold();
    change();
    vi.advanceTimersByTime(EVERY);
    expect(heardAt()).toHaveLength(1);
    release();
    vi.advanceTimersByTime(EVERY * 3);
    expect(heardAt()).toHaveLength(1);
  });

  it("holds until the last of two overlapping batches ends, and counts a release called twice once", () => {
    const releaseFolder = holdLibraryAnnouncements();
    const releaseDrop = holdLibraryAnnouncements();
    change();
    vi.advanceTimersByTime(QUIET); // heard
    vi.advanceTimersByTime(100);
    change(); // due a second after the first was heard
    releaseFolder();
    releaseFolder(); // a second call must not end the other batch's hold
    vi.advanceTimersByTime(200);
    expect(heardAt()).toHaveLength(1);
    const ended = Date.now();
    releaseDrop();
    vi.advanceTimersByTime(QUIET);
    expect(heardAt()).toHaveLength(2);
    expect(heardAt()[1]).toBe(ended + QUIET);
  });
});

describe("whatever a batch does", () => {
  type Step =
    | { op: "change" }
    | { op: "wait"; ms: number }
    | { op: "hold" }
    | { op: "release"; pick: number; twice: boolean };
  const step: fc.Arbitrary<Step> = fc.oneof(
    { weight: 4, arbitrary: fc.constant({ op: "change" as const }) },
    {
      weight: 4,
      arbitrary: fc.integer({ min: 0, max: 2500 }).map((ms) => ({ op: "wait" as const, ms })),
    },
    { weight: 1, arbitrary: fc.constant({ op: "hold" as const }) },
    {
      weight: 1,
      arbitrary: fc
        .record({ pick: fc.nat(), twice: fc.boolean() })
        .map((r) => ({ op: "release" as const, ...r })),
    },
  );

  it("never announces a held library twice within a second, hears every change within a second and a beat, and never announces without a change", () => {
    fc.assert(
      fc.property(fc.array(step, { maxLength: 80 }), (steps) => {
        vi.runAllTimers();
        freshDay();
        const batch = hold();
        // Other batches start and end inside this one, and some end twice.
        const others: Array<() => void> = [];
        for (const s of steps) {
          if (s.op === "change") change();
          else if (s.op === "wait") vi.advanceTimersByTime(s.ms);
          else if (s.op === "hold") others.push(hold());
          else if (others.length) {
            const [release] = others.splice(s.pick % others.length, 1);
            release();
            if (s.twice) release();
          }
        }
        for (const release of others) release();
        batch();
        vi.advanceTimersByTime(EVERY + QUIET);
        for (const gap of heldGaps(log)) expect(gap).toBeGreaterThanOrEqual(EVERY);
        for (const wait of waits(log)) expect(wait).toBeLessThanOrEqual(EVERY + QUIET);
        expect(unprompted(log)).toBe(0);
      }),
      { numRuns: 300 },
    );
  });
});

// review-230 r2, R2-3: a view that failed to add a film and was then given the next one showed the first and the
// third, and never the second, with nothing left to read the library again.
describe("a view kept current from the announcements", () => {
  const row = (id: string): LibraryClip => ({ id, path: `D:/films/${id}.mp4`, external: true });

  /** A view of `library` whose next `failing` reads fail, and when each read was made. */
  function view() {
    const library: LibraryClip[] = [];
    const shown = new Map<string, LibraryClip>();
    const reads: Array<{ whole: boolean; at: number }> = [];
    let failing = 0;
    const read = (whole: boolean): void => {
      reads.push({ whole, at: Date.now() });
      if (failing <= 0) return;
      failing -= 1;
      throw new Error("EBUSY: the disk did not answer");
    };
    const follower = new LibraryFollower({
      live: () => true,
      full: async () => {
        read(true);
        shown.clear();
        for (const c of library) shown.set(c.id, c);
      },
      rows: async (rows) => {
        read(false);
        for (const c of rows) shown.set(c.id, c);
      },
    });
    const gained = (id: string): Promise<void> => {
      library.push(row(id));
      return follower.add([row(id)]);
    };
    const fail = (n: number): void => void (failing = n);
    return { library, shown, reads, follower, gained, fail };
  }

  it("reads the library whole when the film after a failed one is announced, and shows them both", async () => {
    const v = view();
    await v.gained("a");
    v.fail(1);
    await v.gained("b");
    await v.gained("c");
    expect([...v.shown.keys()]).toEqual(["a", "b", "c"]);
    expect(v.reads.map((r) => r.whole)).toEqual([false, false, true]);
    await vi.advanceTimersByTimeAsync(10 * LIBRARY_RETRY_MOST_MS);
    expect(v.reads).toHaveLength(3);
    v.follower.stop();
  });

  it("reads it whole by itself after a failure, waiting twice as long after each one that fails, up to the most", async () => {
    const v = view();
    v.fail(Infinity);
    const start = Date.now();
    await v.gained("a");
    await vi.advanceTimersByTimeAsync(4 * LIBRARY_RETRY_MOST_MS);
    const at = v.reads.map((r) => r.at - start);
    const gaps = at.slice(1).map((t, i) => t - at[i]);
    expect(gaps.slice(0, 4)).toEqual([1, 2, 4, 8].map((n) => n * LIBRARY_RETRY_FIRST_MS));
    for (let i = 1; i < gaps.length; i++) expect(gaps[i]).toBeGreaterThanOrEqual(gaps[i - 1]);
    expect(Math.max(...gaps)).toBe(LIBRARY_RETRY_MOST_MS);
    expect(v.reads.slice(1).every((r) => r.whole)).toBe(true);

    v.fail(0);
    await vi.advanceTimersByTimeAsync(LIBRARY_RETRY_MOST_MS);
    expect([...v.shown.keys()]).toEqual(["a"]);
    const made = v.reads.length;
    v.fail(Infinity);
    await v.gained("b");
    await vi.advanceTimersByTimeAsync(LIBRARY_RETRY_FIRST_MS);
    // After a read that worked, the wait starts again from the first.
    expect(v.reads.length).toBe(made + 2);
    v.follower.stop();
  });

  it("reads nothing more once stopped, a retry it was waiting for included", async () => {
    const v = view();
    v.fail(1);
    await v.gained("a");
    v.follower.stop();
    await vi.advanceTimersByTimeAsync(10 * LIBRARY_RETRY_MOST_MS);
    await v.follower.full();
    expect(v.reads).toHaveLength(1);
  });
});

// review-230 r4, blocker 2: rows appended to a library the views were not shown (one another window wrote since) were
// added to what they showed, so a film the other window linked stayed missing and one it removed stayed listed.
describe("what an announced commit tells the views", () => {
  const DIR = "D:/projects/revisions";
  const row = (id: string): LibraryClip => ({ id, path: `D:/films/${id}.mp4`, external: true });

  it("hands them the rows only when they were appended to the revision last announced, else has them read it whole", () => {
    const heard: Array<string[] | null> = [];
    const listen: EventListener = (e) => {
      const rows = libraryRowsChanged(e, DIR);
      heard.push(rows && rows.map((c) => String(c.id)));
    };
    window.addEventListener("artdaddy:files-changed", listen);
    try {
      const commit = (c: LibraryCommit): void => {
        notifyLibraryChanged(c);
        vi.advanceTimersByTime(QUIET);
      };
      commit({ dir: DIR, wrote: 1, base: 0, rows: [row("a")] }); // nothing of this library announced before
      commit({ dir: DIR, wrote: 2, base: 1, rows: [row("b")] });
      commit({ dir: DIR, wrote: 4, base: 3, rows: [row("c")] }); // revision 3 was never announced
      commit({ dir: DIR, wrote: 5, base: 4, rows: [row("d")] });
      commit({ dir: DIR, wrote: 6 }); // a commit that is not an append
      commit({ dir: DIR, wrote: 7, base: 6, rows: [row("e")] });
      commit({ dir: DIR, wrote: 8, rows: [row("f")] }); // rows that name no revision
      expect(heard).toEqual([null, ["b"], null, ["d"], null, ["e"], null]);
    } finally {
      window.removeEventListener("artdaddy:files-changed", listen);
    }
  });
});
