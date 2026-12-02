// When the app starts waiting on the person (an approval, Continue, a question about an export, a confirm box, the
// sign-in screen) and its window is not in front, the operating system is asked to call them: on Windows the
// taskbar button flashes until the window is brought to the front, on macOS the Dock icon bounces until the app is
// active, on Linux the window is marked urgent (art-daddy/backlog#333). Someone who started a long job and went to
// another window used to come back to find it had stopped at a question long before, with nothing to tell them.
//
// This is the one door to that request. The places that wait reach it three ways: the stores where a wait begins
// (an approval, Continue, an export's question) call it; the app's own dialogs and gate screens call it through
// useAskForAttention (components/useAttention.ts) as they open; the native boxes call it in lib/confirm.ts before
// they open. attention.conformance.test.ts fails on a dialog or a native box that does not.
//
// A request covers every wait while it lasts. While waits overlap in the person's absence there is one request: a
// second wait, or the same wait announced twice (by its store and by its dialog, or by React running an effect
// twice), asks nothing more. The request is taken back when the person comes to the window, and when the last wait
// it covers has ended without them (answered elsewhere, or gone by itself): a call for a question that is no longer
// there is noise. A wait reports its end through the signal it is asked with; a wait asked without one (the
// no-argument call) cannot, so it is held to last until the person is next at the window. Taking a request back is
// the system's own: Windows stops the flash and Linux drops the urgent mark, but macOS keeps bouncing the Dock icon
// until the app is active (Tauri passes no way to cancel it there). With the window in front nothing is asked,
// outside the desktop app nothing is asked, and the request is a hint: no error of it ever reaches the question.
import type { Window as AppWindow } from "@tauri-apps/api/window";

import { platform } from "../platform";

/** What one ask came to. Kept for the dev build's test seam (main.tsx), which is the only reader. */
export type AttentionOutcome =
  /** The window was not in front: the system was asked. */
  | "requested"
  /** The window was in front: nothing to ask. */
  | "in_front"
  /** The system was already asked, for waits that are still going. */
  | "already_asked"
  /** The person came back while the window was being checked. */
  | "came_back"
  /** Every wait of the ask had ended before the window was looked at: nothing to ask for. */
  | "nothing_waits"
  /** The window or the system refused; nothing reaches the caller. */
  | "failed"
  /** The person came back: the request was taken back. */
  | "withdrawn"
  /** The last wait ended while the person was away: the request was taken back. */
  | "ended";

const RECORD_MAX = 50;
const record: Array<{ at: number; outcome: AttentionOutcome }> = [];

function note(outcome: AttentionOutcome): void {
  record.push({ at: Date.now(), outcome });
  if (record.length > RECORD_MAX) record.shift();
}

/** The latest asks and what each came to, oldest first. */
export function attentionRecord(): Array<{ at: number; outcome: AttentionOutcome }> {
  return record.slice();
}

/** How many times the window came to the front: an absence is the time between two of them. */
let returns = 0;
/** The system has been asked, and the request not taken back yet. */
let requested = false;
/** The waits going on now, each until it ends. */
const waits = new Set<object>();
/** Those of them that cannot say when they end: each is held to last until the person is next at the window. */
const unended = new Set<object>();
let pending: Promise<void> | null = null;
let watched: { stop: () => void } | null = null;
/** The window the request was made of, to take it back. */
let asked: AppWindow | null = null;
/** The request on its way to the system, until it has landed. */
let landing: Promise<void> | null = null;

function takeBack(outcome: "withdrawn" | "ended"): void {
  // A request on its way lands first: taken back before it lands, the flash would start after the take-back. Once it
  // has, it is decided again, as a wait that began in the meantime is covered by it.
  if (landing) {
    void landing.then(() => {
      if (outcome === "withdrawn" || waits.size === 0) takeBack(outcome);
    });
    return;
  }
  if (!requested) return;
  requested = false;
  note(outcome);
  try {
    void asked?.requestUserAttention(null).catch(() => undefined);
  } catch {
    // Nothing to take back.
  }
}

/** The person is at the window: the absence is over, and what they can see is no longer waiting on a call. */
function personIsHere(): void {
  returns++;
  for (const wait of unended) waits.delete(wait);
  unended.clear();
  takeBack("withdrawn");
}

function end(wait: object): void {
  waits.delete(wait);
  unended.delete(wait);
  if (waits.size === 0) takeBack("ended");
}

/** From the first ask on, follow the window's focus: the system's own event, and the page's as a second source. */
function watch(win: AppWindow): void {
  if (watched) return;
  let stopped = false;
  let unlisten: (() => void) | null = null;
  const onFocus = (): void => personIsHere();
  watched = {
    stop: () => {
      stopped = true;
      window.removeEventListener("focus", onFocus);
      unlisten?.();
    },
  };
  window.addEventListener("focus", onFocus);
  try {
    void win
      .onFocusChanged(({ payload: focused }) => {
        if (focused) personIsHere();
      })
      .then((off) => {
        if (stopped) off();
        else unlisten = off;
      })
      .catch(() => undefined);
  } catch {
    // The page's own focus event still ends an absence.
  }
}

/** Whether the window is in front. Two answers are asked because each misses a case: on Windows the system says
 *  "not focused" whenever the page holds the keyboard focus (the web view takes it from the window), which is nearly
 *  always while the person uses the app; the page says "not focused" while a box of the system's own is open over it. */
async function inFront(win: AppWindow): Promise<boolean> {
  if (typeof document !== "undefined" && document.hasFocus()) return true;
  return win.isFocused();
}

async function ask(): Promise<void> {
  const absence = returns;
  try {
    const { getCurrentWindow, UserAttentionType } = await import("@tauri-apps/api/window");
    const win = getCurrentWindow();
    asked = win;
    watch(win);
    if (await inFront(win)) {
      // They are here, so any absence has ended, even one whose focus event never arrived.
      personIsHere();
      note("in_front");
      return;
    }
    if (returns !== absence) {
      note("came_back");
      return;
    }
    if (waits.size === 0) {
      note("nothing_waits");
      return;
    }
    if (requested) {
      note("already_asked");
      return;
    }
    // Marked before the call: a call that fails is not made again while its waits go on.
    requested = true;
    const request = win.requestUserAttention(UserAttentionType.Critical);
    landing = request.then(
      () => undefined,
      () => undefined,
    );
    try {
      await request;
    } finally {
      landing = null;
    }
    note("requested");
  } catch {
    // A hint, never a failure: a platform without it, or a window already gone, is nothing to report.
    note("failed");
  }
}

/** Ask the system to call the person to a wait that has just begun, when the window is not in front and no request is
 *  out already. `until` is the wait's own end: once it aborts, and no other wait goes on, the request is taken back.
 *  Without it the wait is held to last until the person is next at the window. Resolves once the window has been
 *  looked at (and asked of) and never rejects. */
export function askForAttention(until?: AbortSignal): Promise<void> {
  if (platform.name !== "tauri" || until?.aborted) return Promise.resolve();
  const wait = {};
  waits.add(wait);
  if (until) until.addEventListener("abort", () => end(wait), { once: true });
  else unended.add(wait);
  // Asks that arrive together are one ask: the window's answer is the same for each of them.
  pending ??= ask().finally(() => {
    pending = null;
  });
  return pending;
}

/** Tests only. */
export function __resetAttentionForTests(): void {
  watched?.stop();
  watched = null;
  pending = null;
  asked = null;
  landing = null;
  requested = false;
  waits.clear();
  unended.clear();
  returns = 0;
  record.length = 0;
}
