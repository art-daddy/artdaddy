// Heavy local work, app-wide: who may run now (4i).
//
// Someone waiting on a look gets its whisper at once, one look at a time: L3's four whispers at once
// (the background's and three windows, 8 threads each) made every one of them several times slower.
// The indexer's work is nobody's wait, so it takes turns: one whisper and one loudness measurement at
// a time across every project, and none STARTS while an export is queued or running,
// while a look's whisper runs or waits, or while a person or the agent waits for words (from the
// moment they ask, not only once their engine runs: WordsWait). A job already running
// is never stopped for one: the next simply does not start.
//
// A lighter copy of a video (store/lighterLane.ts) is the least of them, and the one job that IS stopped. It runs alone:
// none starts beside any other work of this PC, and the one being made ends as soon as such work comes (an export, a
// look, words somebody waits for, a transcription, a loudness measurement, or any other process of the app:
// {@link holdCopiesBack}). That work starts when the copy's process is gone, not when it was told to go
// ({@link copiesStopped}).

export type BackgroundKind = "whisper" | "loudness" | "lighter";

let exportsBusy = false;
/** Looks whose whisper is running or waiting for the one before it. */
let looks = 0;
/** Requests that wait for words and hold their place ({@link WordsWait}). */
let wanting = 0;
let lookTail: Promise<unknown> = Promise.resolve();
/** Background jobs of each kind holding a turn (more than one only after {@link adoptTurn}). */
const running: Record<BackgroundKind, number> = { whisper: 0, loudness: 0, lighter: 0 };
/** Transcriptions and loudness measurements that wait for their turn. */
let asking = 0;
/** Work that takes this PC, running or about to start ({@link holdCopiesBack}). */
let holds = 0;
/** What ends the lighter copy being made ({@link onCopiesGiveWay}). */
const copyStoppers = new Set<() => void>();
/** How long work waits for the process of a copy that was told to end. A kill takes well under a second; a process that
 *  Windows cannot end (it hangs on a drive that does not answer) must not take somebody's export with it. */
const COPY_END_MS = 5000;
let copyEnd: ReturnType<typeof setTimeout> | null = null;
/** The copy told to end has not in that time: nobody waits for it any more. */
let copyStuck = false;
let waiters: Array<() => void> = [];
/** Bumped by the tests' reset: a turn or look taken before it gives nothing back after it. */
let generation = 0;
const watchers = new Set<() => void>();

/** Whether a look's whisper runs or waits, a request waits for words, or a background job holds a turn: the one read-only view of this heavy local work, for the PC check, which never runs beside it. */
export function backgroundWorkActive(): boolean {
  return (
    looks > 0 || wanting > 0 || running.whisper > 0 || running.loudness > 0 || running.lighter > 0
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
  if (busy) giveWay();
  else wake();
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
  giveWay();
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
  const gen = generation;
  const asks = kind !== "lighter";
  let given = false;
  if (asks) asking++;
  try {
    for (;;) {
      if (signal?.aborted) return null;
      if (mayStart(kind)) {
        given = true;
        return hold(kind);
      }
      const change = nextChange(signal);
      if (asks) giveWay();
      await change;
    }
  } finally {
    if (asks && gen === generation) {
      asking--;
      if (!given) wake(); // a copy may have waited for this one
    }
  }
}

/** Resolves at the next change of what runs or waits, or when `signal` aborts. */
function nextChange(signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    const onAbort = (): void => resolve();
    signal?.addEventListener("abort", onAbort, { once: true });
    waiters.push(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    });
  });
}

/** May a job of `kind` start now: one of each kind at a time, none beside what somebody waits for, a lighter copy beside
 *  nothing at all, and nothing beside a lighter copy. */
function mayStart(kind: BackgroundKind): boolean {
  if (running[kind] > 0) return false;
  if (kind === "lighter") return !copyMustWait();
  return !exportsBusy && looks === 0 && wanting === 0 && !copyInTheWay();
}

/** Take a turn now, whatever holds one: for a job already running that this page did not start
 *  (adopted after a crash of the page). The next job of its kind waits for it like any other. */
export function adoptTurn(kind: BackgroundKind): () => void {
  giveWay();
  return hold(kind);
}

/** Whether work of this PC runs or waits that a lighter copy may not run beside. Asked once more by whoever makes one,
 *  right before it starts: such work can come between the turn and the start, when there is nothing to stop yet. */
export function copyMustWait(): boolean {
  return (
    exportsBusy ||
    looks > 0 ||
    wanting > 0 ||
    holds > 0 ||
    asking > 0 ||
    running.whisper > 0 ||
    running.loudness > 0
  );
}

/** Hears that the lighter copy being made has to end now. Returns the unsubscribe. */
export function onCopiesGiveWay(stop: () => void): () => void {
  copyStoppers.add(stop);
  return () => void copyStoppers.delete(stop);
}

/** Work that takes this PC begins (every process the app starts but a copy's own and a probe's: tauri.ts,
 *  jobSupervisor.ts; and a look from its first frame to its last: lookPool.ts). The copy being made ends and none starts
 *  until the returned release is called, which counts once. */
export function holdCopiesBack(): () => void {
  holds++;
  giveWay();
  const gen = generation;
  let released = false;
  return () => {
    if (released || gen !== generation) return;
    released = true;
    holds--;
    if (holds === 0) wake();
  };
}

/** Whether the process of a lighter copy may still run: what comes waits for its end ({@link copiesStopped}). */
export function copyInTheWay(): boolean {
  return running.lighter > 0 && !copyStuck;
}

/** Resolves once no lighter copy is in the way, or when `signal` aborts. */
export async function copiesStopped(signal?: AbortSignal): Promise<void> {
  while (copyInTheWay() && !signal?.aborted) await nextChange(signal);
}

/** The lighter copy being made, if there is one, ends. */
function giveWay(): void {
  if (!copyInTheWay()) return;
  copyEnd ??= setTimeout(() => {
    copyEnd = null;
    copyStuck = true;
    console.warn("[workGate] a lighter copy did not end when it was told to: nothing waits for it");
    wake();
  }, COPY_END_MS);
  for (const stop of [...copyStoppers]) stop();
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
    if (running.lighter === 0) copyGone();
    stirred();
    wake();
  };
}

function copyGone(): void {
  if (copyEnd) clearTimeout(copyEnd);
  copyEnd = null;
  copyStuck = false;
}

/** A request waiting for words (captions, get_transcript, a look's transcript) from the moment it asks until it has them,
 *  fails or is stopped: while it holds its place no background job STARTS, as while a look's whisper runs, and one
 *  already running is never stopped (a lighter copy is). Through the work before its engine (the file found, its audio
 *  cut, the model checked) too: a turn the indexer took then ran beside the request's engine (backlog#760).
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
  giveWay();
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
  asking = 0;
  holds = 0;
  copyGone();
  copyStoppers.clear();
  busyListeners.clear();
  stirred();
  wake();
}
