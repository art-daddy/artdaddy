// Heavy local work, app-wide: who may run now (4i).
//
// Someone waiting on a look gets its whisper at once, one look at a time: L3's four whispers at once
// (the background's and three windows, 8 threads each) made every one of them several times slower.
// The indexer's work is nobody's wait, so it takes turns: one whisper and one loudness measurement at
// a time across every project, and none STARTS while an export is queued or running,
// while a look's whisper runs or waits, or while a person or the agent waits for words (from the
// moment they ask, not only once their engine runs: WordsWait). A job already running
// is never stopped for one: the next simply does not start. A lighter copy of a video
// (store/lighterLane.ts) is the least of them: one at a time, and none starts beside a whisper or a
// loudness measurement either.

export type BackgroundKind = "whisper" | "loudness" | "lighter";

let exportsBusy = false;
/** Looks whose whisper is running or waiting for the one before it. */
let looks = 0;
/** Requests that wait for words and hold their place ({@link WordsWait}). */
let wanting = 0;
let lookTail: Promise<unknown> = Promise.resolve();
/** Background jobs of each kind holding a turn (more than one only after {@link adoptTurn}). */
const running: Record<BackgroundKind, number> = { whisper: 0, loudness: 0, lighter: 0 };
let waiters: Array<() => void> = [];
/** Bumped by the tests' reset: a turn or look taken before it gives nothing back after it. */
let generation = 0;
const watchers = new Set<() => void>();

/** Whether a look's whisper runs or waits, a request waits for words, or a background job holds a turn: the one read-only view of this heavy local work, for the PC check, which never runs beside it. */
export function backgroundWorkActive(): boolean {
  return (
    looks > 0 ||
    wanting > 0 ||
    running.whisper > 0 ||
    running.loudness > 0 ||
    running.lighter > 0
  );
}

/** Hears every change of {@link backgroundWorkActive}'s inputs. Returns the unsubscribe. A listener that throws is not heard of again by the gate and stops nothing. */
export function subscribeBackgroundWork(fn: () => void): () => void {
  watchers.add(fn);
  return () => void watchers.delete(fn);
}

function stirred(): void {
  for (const fn of [...watchers])
    try {
      fn();
    } catch {
      // A listener's failure is never the gate's.
    }
}

function wake(): void {
  const now = waiters;
  waiters = [];
  for (const w of now) w();
}

/** Who wants to hear an export begin or end (a speech run names it as a reason it is slow). */
const busyListeners = new Set<(busy: boolean) => void>();

/** The export queue's state: true while any export is queued or running. */
export function setExportsBusy(busy: boolean): void {
  if (exportsBusy === busy) return;
  exportsBusy = busy;
  if (!busy) wake();
  for (const listener of [...busyListeners]) {
    try {
      listener(busy);
    } catch {
      /* a listener is an observer: it can never change what the gate does */
    }
  }
}

/** Is an export queued or running right now? Read-only; the gate's behaviour is unchanged. */
export function exportsBusyNow(): boolean {
  return exportsBusy;
}

/** Is a look's whisper running or waiting, or a request waiting for words, right now? Read-only: while one is, no background job starts. */
export function lookActiveNow(): boolean {
  return looks > 0 || wanting > 0;
}

/** Hear when an export starts or ends. Returns the way to stop listening. */
export function onExportsBusy(listener: (busy: boolean) => void): () => void {
  busyListeners.add(listener);
  return () => busyListeners.delete(listener);
}

/** Run a look's whisper: at once, or after the look's whisper before it. Null, without running, when
 *  `signal` aborts first (Stop must answer at once, not after someone else's transcription). */
export async function lookWhisper<T>(
  run: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T | null> {
  looks++;
  stirred();
  const gen = generation;
  const before = lookTail;
  let done!: () => void;
  lookTail = new Promise<void>((r) => (done = r));
  try {
    // `before` only ever resolves: each look's turn is handed on in its `finally`.
    const stopped = await Promise.race([before.then(() => false), aborted(signal)]);
    if (stopped) return null;
    return await run();
  } finally {
    // The next look starts once this one is over; a stopped one never ran, so it waits for nothing.
    before.finally(done).catch(() => undefined);
    if (gen === generation) {
      looks--;
      stirred();
      if (looks === 0) wake();
    }
  }
}

function aborted(signal?: AbortSignal): Promise<true> {
  return new Promise<true>((resolve) => {
    if (!signal) return;
    if (signal.aborted) return resolve(true);
    signal.addEventListener("abort", () => resolve(true), { once: true });
  });
}

/** Wait for a background job's turn. Resolves with the release to call when the job ends, or null
 *  when `signal` aborts first (its project closed: the job never started, so it never runs). */
export async function backgroundTurn(
  kind: BackgroundKind,
  signal?: AbortSignal,
): Promise<(() => void) | null> {
  for (;;) {
    if (signal?.aborted) return null;
    if (!exportsBusy && looks === 0 && wanting === 0 && mayStart(kind)) return hold(kind);
    await new Promise<void>((resolve) => {
      const onAbort = (): void => resolve();
      signal?.addEventListener("abort", onAbort, { once: true });
      waiters.push(() => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      });
    });
  }
}

/** May a job of `kind` start beside the background jobs that run now: one of each kind, and a lighter copy only when
 *  nothing else does. */
function mayStart(kind: BackgroundKind): boolean {
  if (running[kind] > 0) return false;
  return kind !== "lighter" || (running.whisper === 0 && running.loudness === 0);
}

/** Take a turn now, whatever holds one: for a job already running that this page did not start
 *  (adopted after a crash of the page). The next job of its kind waits for it like any other. */
export function adoptTurn(kind: BackgroundKind): () => void {
  return hold(kind);
}

function hold(kind: BackgroundKind): () => void {
  running[kind]++;
  stirred();
  const gen = generation;
  let released = false;
  return () => {
    if (released || gen !== generation) return;
    released = true;
    running[kind]--;
    stirred();
    wake();
  };
}

/** A request waiting for words (captions, get_transcript, a look's transcript) from the moment it asks until it has them,
 *  fails or is stopped: while it holds its place no background job STARTS, as while a look's whisper runs, and one
 *  already running is never stopped. Through the work before its engine (the file found, its audio cut, the model
 *  checked) too: a turn the indexer took then ran beside the request's engine (backlog#760).
 *
 *  It gives its place back while it rides a run somebody else started ({@link drop}: that run is the engine it waits
 *  for), and takes it again when that run ends ({@link take}), in case it must now run its own. `call` is the call it
 *  is part of (add_captions over several clips holds one place for the whole call, so nothing starts between two
 *  clips): it gives back and takes again with it. {@link end} gives the place back for good; Stop (`signal`) does at
 *  once, and an aborted signal holds nothing. Every release counts once, and a reset of the gate forgets the place. */
export class WordsWait {
  private release: (() => void) | null = null;
  private away = 0;
  private over = false;
  private readonly call: WordsWait | undefined;
  private readonly unlisten: () => void;

  constructor(call?: WordsWait, signal?: AbortSignal) {
    this.call = call;
    if (signal?.aborted) {
      this.over = true;
      this.unlisten = () => undefined;
      return;
    }
    const onAbort = (): void => this.end();
    signal?.addEventListener("abort", onAbort, { once: true });
    this.unlisten = () => signal?.removeEventListener("abort", onAbort);
    this.sync();
  }

  /** It rides a run somebody else started: no place is held for it until {@link take}. */
  drop(): void {
    this.away++;
    this.sync();
    this.call?.drop();
  }

  /** The run it rode has ended: it holds its place again, unless it has ended too. */
  take(): void {
    if (this.away === 0) return;
    this.away--;
    this.sync();
    this.call?.take();
  }

  /** It has its words, failed or was stopped: the place is given back for good. Again does nothing. */
  end(): void {
    if (this.over) return;
    this.over = true;
    this.unlisten();
    this.sync();
  }

  private sync(): void {
    const holds = !this.over && this.away === 0;
    if (holds && !this.release) this.release = wantWords();
    else if (!holds && this.release) {
      const release = this.release;
      this.release = null;
      release();
    }
  }
}

function wantWords(): () => void {
  wanting++;
  stirred();
  const gen = generation;
  let released = false;
  return () => {
    if (released || gen !== generation) return;
    released = true;
    wanting--;
    stirred();
    if (wanting === 0) wake();
  };
}

/** Tests only. */
export function __resetWorkGate(): void {
  generation++;
  exportsBusy = false;
  looks = 0;
  wanting = 0;
  lookTail = Promise.resolve();
  running.whisper = 0;
  running.loudness = 0;
  running.lighter = 0;
  busyListeners.clear();
  stirred();
  wake();
}
