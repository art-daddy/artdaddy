// The switch of the lighter copies (lighterCopy.ts, art-daddy/backlog#335), OFF as it ships: with it off no copy is made
// and none is shown. No control on screen sets it yet.
//
// Kept in the web view's storage under `artdaddy-lighter-copies-v1`: "on" switches it on. Anything else, nothing, or a
// storage that cannot be read: off.
//
// Beside it, what every reader of a copy has to hear about: that the switch moved, that a copy is finished, or that one
// could not be read. A reader keeps what it found under `lighterRevision()`, which moves with each of these, so what it
// kept never outlives the news, whichever listener hears it first.

/** Where the switch is kept. */
export const LIGHTER_COPIES_KEY = "artdaddy-lighter-copies-v1";

let on: boolean | null = null;
let revision = 0;
const listeners = new Set<() => void>();
/** The files (by identity) whose copy could not be read: they keep their original until the app starts again. */
const givenUp = new Set<string>();

function readSwitch(): boolean {
  try {
    return localStorage.getItem(LIGHTER_COPIES_KEY) === "on";
  } catch {
    return false; // no storage here, or one that refuses
  }
}

/** Whether lighter copies are made and shown on this PC. */
export function lighterCopiesOn(): boolean {
  on ??= readSwitch();
  return on;
}

/** Move the switch. It holds for this run of the app even where the storage refuses it. */
export function setLighterCopies(next: boolean): void {
  if (lighterCopiesOn() === next) return;
  on = next;
  try {
    if (next) localStorage.setItem(LIGHTER_COPIES_KEY, "on");
    else localStorage.removeItem(LIGHTER_COPIES_KEY);
  } catch {
    /* it holds for this run */
  }
  announceLighterCopies();
}

/** Moves whenever an earlier answer about a copy may no longer be the right one. */
export function lighterRevision(): number {
  return revision;
}

/** Hear that the switch moved, a copy was finished or one was given up. Returns the way to stop listening. */
export function onLighterCopiesChanged(listener: () => void): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

/** Tell every reader to ask again. */
export function announceLighterCopies(): void {
  revision++;
  for (const listener of [...listeners])
    try {
      listener();
    } catch (error) {
      console.warn("[lighter] a listener failed", error);
    }
}

/** The copy of the file `identity` could not be read: it is not asked for again in this run of the app, so a copy that
 *  fails every time is neither shown nor made over and over. The file stays; the next run looks at it again. */
export function giveUpLighterCopy(identity: string): void {
  givenUp.add(identity);
}

export function lighterCopyGivenUp(identity: string): boolean {
  return givenUp.has(identity);
}

/** Tests only: as a new run of the app finds it. */
export function _resetLighterSwitch(): void {
  on = null;
  revision++;
  listeners.clear();
  givenUp.clear();
}
