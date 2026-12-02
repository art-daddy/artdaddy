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
// Once per absence. The request lasts until the person is back, so a second wait while they are away, or the same
// wait announced twice (by its store and by its dialog, or by React running an effect twice), asks nothing more.
// The absence ends when the window gains focus, which also takes the request back: Windows and macOS stop by
// themselves, but a Linux window manager may keep the urgent mark until the app clears it. With the window in
// front nothing is asked, outside the desktop app nothing is asked, and the request is a hint: no error of it ever
// reaches the question that is waiting.
import type { Window as AppWindow } from "@tauri-apps/api/window";

import { platform } from "../platform";

/** What one ask came to. Kept for the dev build's test seam (main.tsx), which is the only reader. */
export type AttentionOutcome =
  /** The window was not in front: the system was asked. */
  | "requested"
  /** The window was in front: nothing to ask. */
  | "in_front"
  /** The system was already asked in this absence. */
  | "already_asked"
  /** The person came back while the window was being checked. */
  | "came_back"
  /** The window or the system refused; nothing reaches the caller. */
  | "failed"
  /** The person came back: the request was taken back. */
  | "withdrawn";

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
/** The absence the system was asked in, until the person is back. */
let askedIn: number | null = null;
let pending: Promise<void> | null = null;
let watched: { stop: () => void } | null = null;

function cameBack(win: AppWindow): void {
  returns++;
  if (askedIn === null) return;
  askedIn = null;
  note("withdrawn");
  try {
    void win.requestUserAttention(null).catch(() => undefined);
  } catch {
    // Nothing to take back.
  }
}

/** From the first ask on, follow the window's focus: the system's own event, and the page's as a second source. */
function watch(win: AppWindow): void {
  if (watched) return;
  let stopped = false;
  let unlisten: (() => void) | null = null;
  const onFocus = (): void => cameBack(win);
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
        if (focused) cameBack(win);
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
    watch(win);
    if (await inFront(win)) {
      // They are here, so any absence has ended, even one whose focus event never arrived.
      if (askedIn !== null) cameBack(win);
      note("in_front");
      return;
    }
    if (returns !== absence) {
      note("came_back");
      return;
    }
    if (askedIn === returns) {
      note("already_asked");
      return;
    }
    // Marked before the call: a call that fails is not made again for the same wait.
    askedIn = returns;
    await win.requestUserAttention(UserAttentionType.Critical);
    note("requested");
  } catch {
    // A hint, never a failure: a platform without it, or a window already gone, is nothing to report.
    note("failed");
  }
}

/** Ask the system to call the person when the window is not in front and it has not been asked since they were
 *  last here. Resolves once that is settled and never rejects. */
export function askForAttention(): Promise<void> {
  if (platform.name !== "tauri") return Promise.resolve();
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
  askedIn = null;
  returns = 0;
  record.length = 0;
}
