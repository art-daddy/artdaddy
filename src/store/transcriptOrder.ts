// Which file the background transcription queue takes next (art-daddy/backlog#1081). Pure: no clock, no files.
//
// 1. A file somebody waits for (a request handed it to the queue) goes first, in the order the requests came.
// 2. Every other file is due a while after it was queued: an allowance that grows with its length and stays under
//    WAIT_CAP_S, plus LIBRARY_EXTRA_S when no clip on the open timeline uses it. The earliest due time goes first, equal
//    due times go shortest first, and a length nobody knows counts as the longest.
//
// The bound: every allowance is at least MIN_ALLOWANCE_S, so a file queued at or after another file's due time is after
// it. A file can be passed by files queued after it only until it is due: within 60 minutes of being queued (30 when a
// clip on the open timeline uses it). After that only requests go before it, so no stream of new files holds it back for
// ever. Nothing here reads the time, so time passing alone never moves a file back.

/** The most a file's own length adds to its due time, in seconds; a length nobody knows adds this. */
export const WAIT_CAP_S = 1800;
/** What a file no clip on the open timeline uses waits on top, in seconds. */
export const LIBRARY_EXTRA_S = 1800;
/** The least any file waits after it was queued, in seconds: what keeps a later file behind an earlier one that is due. */
export const MIN_ALLOWANCE_S = 1;

export interface QueuedTranscript {
  /** The file's own key, different for every file given at once. */
  key: string;
  /** The order the files joined the queue in (a counter): the last tie-break before the key. Not a number counts as last. */
  seq: number;
  /** When it joined the queue, in milliseconds on a clock that only moves forward. Not a number counts as 0. */
  queuedAt: number;
  /** The place of the first request that is waiting for it (1, 2, ...), or null when nobody waits for it. */
  asked: number | null;
  /** Whether a clip on the open timeline uses it. */
  onTimeline: boolean;
  /** Its length in seconds; null, zero, below zero or not a number when nobody knows it. */
  seconds: number | null;
}

/** Its length, a length nobody knows being the longest. */
function lengthOf(item: Pick<QueuedTranscript, "seconds">): number {
  const s = item.seconds ?? 0;
  return s > 0 ? s : Infinity;
}

/** How long after it was queued a file not asked for is due, in seconds. Its own part is about its length for a short
 *  file and approaches WAIT_CAP_S for a long one; a length nobody knows takes WAIT_CAP_S. */
export function allowanceSeconds(item: Pick<QueuedTranscript, "onTimeline" | "seconds">): number {
  // WAIT_CAP_S * L / (L + WAIT_CAP_S), written so that no length overflows.
  const own = Math.max(MIN_ALLOWANCE_S, WAIT_CAP_S / (1 + WAIT_CAP_S / lengthOf(item)));
  return item.onTimeline ? own : own + LIBRARY_EXTRA_S;
}

/** When a file not asked for is due, in the milliseconds of its `queuedAt`. */
export function dueAt(item: Pick<QueuedTranscript, "queuedAt" | "onTimeline" | "seconds">): number {
  const at = Number.isNaN(item.queuedAt) ? 0 : item.queuedAt;
  return at + 1000 * allowanceSeconds(item);
}

const askOf = (item: QueuedTranscript): number | null =>
  Number.isNaN(item.asked ?? Number.NaN) ? null : item.asked;
const seqOf = (item: QueuedTranscript): number => (Number.isNaN(item.seq) ? Infinity : item.seq);

/** Negative when `a` goes before `b`. A total order over files with different keys: the requests by their place, then
 *  every other file by due time and then length; ties by the order they were queued in, then by key. */
export function compareTranscripts(a: QueuedTranscript, b: QueuedTranscript): number {
  const askA = askOf(a);
  const askB = askOf(b);
  if (askA !== null || askB !== null) {
    if (askA === null) return 1;
    if (askB === null) return -1;
    if (askA < askB) return -1;
    if (askA > askB) return 1;
  } else {
    const dueA = dueAt(a);
    const dueB = dueAt(b);
    if (dueA < dueB) return -1;
    if (dueA > dueB) return 1;
    const lengthA = lengthOf(a);
    const lengthB = lengthOf(b);
    if (lengthA < lengthB) return -1;
    if (lengthA > lengthB) return 1;
  }
  const seqA = seqOf(a);
  const seqB = seqOf(b);
  if (seqA < seqB) return -1;
  if (seqA > seqB) return 1;
  if (a.key < b.key) return -1;
  return a.key > b.key ? 1 : 0;
}

/** The queue in the order it is taken: a new array, the one given is left as it was. */
export function orderTranscripts<T extends QueuedTranscript>(items: readonly T[]): T[] {
  return [...items].sort(compareTranscripts);
}
