import { readFileSync } from "node:fs";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The test setup loads lib/confirm.ts, which loads this helper with the real platform and window. Start from a clean
// module registry, so the helper under test is the one wired to the stand-ins below.
vi.hoisted(() => vi.resetModules());

// A desktop window as the helper sees it, behaving as the real one does: whether it is in front, what the system and
// the page each say of that, the system's request (which, like the shell's own, flashes nothing for a window in
// front), and its focus event.
const win = vi.hoisted(() => {
  const handlers: Array<(event: { payload: boolean }) => void> = [];
  return {
    handlers,
    /** The window is in front. */
    focused: false,
    /** What the system answers when asked, when that differs from the truth (Windows, while the page has focus). */
    systemSays: undefined as boolean | undefined,
    /** What the page answers, when that differs from the truth (a box of the system's own is open over it). */
    pageSays: undefined as boolean | undefined,
    /** The times the taskbar was really made to flash. */
    flashes: 0,
    /** The taskbar button is flashing now. */
    flashing: false,
    isFocused: vi.fn(async (): Promise<boolean> => false),
    requestUserAttention: vi.fn(async (_kind: unknown): Promise<void> => undefined),
    onFocusChanged: vi.fn(async (handler: (event: { payload: boolean }) => void) => {
      handlers.push(handler);
      return () => {
        handlers.splice(handlers.indexOf(handler), 1);
      };
    }),
  };
});
const shell = vi.hoisted(() => ({ name: "tauri" }));

vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => win,
  UserAttentionType: { Critical: 1, Informational: 2 },
}));
vi.mock("../platform", () => ({ platform: shell }));

import * as attention from "./attention";

const { askForAttention } = attention;
const CRITICAL = 1;

/** The kinds of every request the system was asked for, in order (null takes one back). */
const requests = () => win.requestUserAttention.mock.calls.map(([kind]) => kind);
const asked = () => requests().filter((kind) => kind !== null);
const withdrawn = () => requests().filter((kind) => kind === null);

/** The person brings the window to the front: the system says so. */
function comeBack(): void {
  win.focused = true;
  win.flashing = false; // the shell stops a flash once the window is in front
  for (const handler of [...win.handlers]) handler({ payload: true });
}
/** ...and goes to another window again. */
function leave(): void {
  win.focused = false;
  win.systemSays = undefined;
  win.pageSays = undefined;
  for (const handler of [...win.handlers]) handler({ payload: false });
}

beforeEach(() => {
  vi.clearAllMocks();
  shell.name = "tauri";
  Object.assign(win, {
    focused: false,
    systemSays: undefined,
    pageSays: undefined,
    flashes: 0,
    flashing: false,
  });
  win.isFocused.mockImplementation(async () => win.systemSays ?? win.focused);
  // Like the shell: a window in front is not made to flash, and taking a request back stops the flash.
  win.requestUserAttention.mockImplementation(async (kind) => {
    if (win.focused) return;
    if (kind === null) win.flashing = false;
    else {
      win.flashes++;
      win.flashing = true;
    }
  });
  vi.spyOn(document, "hasFocus").mockImplementation(() => win.pageSays ?? win.focused);
});

afterEach(() => {
  // The helper keeps one absence for the app's whole life; each test starts a new life.
  (attention as { __resetAttentionForTests?: () => void }).__resetAttentionForTests?.();
  win.handlers.length = 0;
});

describe("calling the person to a window that waits on them", () => {
  it("asks the system once, the kind that lasts until the window is in front, when the window is behind", async () => {
    await askForAttention();
    expect(asked()).toEqual([CRITICAL]);
    expect(win.flashes).toBe(1);
  });

  it("asks nothing while the window is in front", async () => {
    win.focused = true;
    await askForAttention();
    expect(requests()).toEqual([]);
  });

  // Found on the real app: on Windows the system answers "not focused" whenever the web view holds the keyboard
  // focus, so a window in front, in use, read as behind. A dialog the person opened themselves then used up the
  // absence, and the approval that came after they had left called nobody.
  it("knows the window is in front while the page holds the focus, whatever the system says (Windows)", async () => {
    win.focused = true;
    win.systemSays = false;
    await askForAttention(); // a dialog the person opened themselves
    expect(asked()).toEqual([]);
    leave();
    await askForAttention(); // an approval while they are away
    expect(win.flashes).toBe(1);
  });

  it("knows the window is in front while a box of the system's own is open over the page", async () => {
    win.focused = true;
    win.pageSays = false;
    await askForAttention();
    expect(asked()).toEqual([]);
  });

  it("asks nothing outside the desktop app, and does not even look at the window", async () => {
    shell.name = "web";
    await askForAttention();
    expect(win.isFocused).not.toHaveBeenCalled();
    expect(requests()).toEqual([]);
  });

  it("asks once for a wait announced twice, and once for a second wait while the person is still away", async () => {
    await askForAttention(); // the approval, from the store
    await askForAttention(); // the same approval, from its dialog
    await askForAttention(); // a confirm that came up meanwhile
    expect(asked()).toEqual([CRITICAL]);
  });

  it("asks once for asks that arrive together", async () => {
    await Promise.all([askForAttention(), askForAttention(), askForAttention()]);
    expect(asked()).toEqual([CRITICAL]);
    expect(win.isFocused).toHaveBeenCalledTimes(1);
  });

  it("takes the request back when the person comes to the window, and asks again for a wait after they leave", async () => {
    await askForAttention();
    comeBack();
    expect(withdrawn()).toHaveLength(1);
    leave();
    await askForAttention();
    expect(asked()).toEqual([CRITICAL, CRITICAL]);
    expect(win.flashes).toBe(2);
  });

  it("ends the absence on the page's own focus event too, when the system's event cannot be followed", async () => {
    win.onFocusChanged.mockRejectedValueOnce(new Error("not allowed"));
    await askForAttention();
    win.focused = true;
    window.dispatchEvent(new Event("focus"));
    expect(withdrawn()).toHaveLength(1);
    win.focused = false;
    await askForAttention();
    expect(asked()).toEqual([CRITICAL, CRITICAL]);
  });

  it("treats a window found in front as the end of the absence, even when no focus event came", async () => {
    await askForAttention();
    win.focused = true; // they came back, and no event said so
    await askForAttention(); // a dialog they opened themselves
    win.focused = false;
    await askForAttention(); // they left; a new wait
    expect(asked()).toEqual([CRITICAL, CRITICAL]);
  });

  it("asks nothing when the person came back while the window was being checked", async () => {
    win.isFocused.mockImplementationOnce(async () => {
      comeBack(); // the window came to the front after the system answered "not in front"
      return false;
    });
    await askForAttention();
    expect(asked()).toEqual([]);
  });

  it("never fails the wait: a refused request or a window already gone is nothing to report", async () => {
    win.requestUserAttention.mockRejectedValueOnce(new Error("not supported"));
    await expect(askForAttention()).resolves.toBeUndefined();
    comeBack();
    leave();
    win.isFocused.mockRejectedValueOnce(new Error("window gone"));
    await expect(askForAttention()).resolves.toBeUndefined();
  });

  it("does not try a refused request again for the same wait, and tries it again once the person has been back", async () => {
    win.requestUserAttention.mockRejectedValueOnce(new Error("not supported"));
    await askForAttention();
    await askForAttention();
    expect(asked()).toEqual([CRITICAL]);
    comeBack();
    leave();
    await askForAttention();
    expect(asked()).toEqual([CRITICAL, CRITICAL]);
  });
});

// The call is for waits that are going on: once the last of them has ended without the person (answered elsewhere, or
// gone by itself, as a question that is no longer needed), the call is taken back. A wait says when it ends through the
// signal it is asked with.
describe("taking the call back when nothing waits any more", () => {
  it("takes the call back when the wait ends while the person is still away", async () => {
    const question = new AbortController();
    await askForAttention(question.signal);
    expect(win.flashing).toBe(true);
    question.abort(); // answered elsewhere, or gone by itself
    expect(win.flashing).toBe(false);
    expect(withdrawn()).toHaveLength(1);
  });

  it("asks once for waits that overlap, and takes the call back only when the last of them ends", async () => {
    const approval = new AbortController();
    const confirm = new AbortController();
    await askForAttention(approval.signal);
    await askForAttention(confirm.signal);
    expect(asked()).toEqual([CRITICAL]);
    approval.abort();
    expect(win.flashing).toBe(true);
    confirm.abort();
    expect(win.flashing).toBe(false);
    expect(asked()).toEqual([CRITICAL]);
  });

  it("asks again for a wait that begins after the call was taken back, the person still away", async () => {
    const first = new AbortController();
    await askForAttention(first.signal);
    first.abort();
    await askForAttention(new AbortController().signal);
    expect(asked()).toEqual([CRITICAL, CRITICAL]);
    expect(win.flashing).toBe(true);
  });

  it("still takes the call back when the person comes to the window, and asks nothing when the wait ends after", async () => {
    const question = new AbortController();
    await askForAttention(question.signal);
    comeBack();
    expect(withdrawn()).toHaveLength(1);
    question.abort();
    expect(requests()).toEqual([CRITICAL, null]);
  });

  it("asks nothing for a wait that ended before the window was looked at", async () => {
    const question = new AbortController();
    const asking = askForAttention(question.signal);
    question.abort(); // a dialog that opened and closed at once
    await asking;
    expect(requests()).toEqual([]);
  });

  it("asks nothing for a wait that is already over", async () => {
    const question = new AbortController();
    question.abort();
    await askForAttention(question.signal);
    expect(requests()).toEqual([]);
    expect(win.isFocused).not.toHaveBeenCalled();
  });

  // The shell gets to a request a moment after it is sent, as it does to the take-back: these model that moment.
  /** The next request lands (the taskbar starts flashing) only when `land` is called. */
  function landsLater(): { land: () => void } {
    const later: { land: () => void } = { land: () => undefined };
    win.requestUserAttention.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          later.land = () => {
            win.flashes++;
            win.flashing = true;
            resolve();
          };
        }),
    );
    return later;
  }

  it("takes the call back only once the request has landed, when the wait ended while it was on its way", async () => {
    const request = landsLater();
    const question = new AbortController();
    const asking = askForAttention(question.signal);
    await vi.waitFor(() => expect(asked()).toEqual([CRITICAL]));
    question.abort(); // the wait ends while the system is being asked
    expect(withdrawn()).toEqual([]); // taken back now, the flash would start after the take-back and stay
    request.land();
    await asking;
    await vi.waitFor(() => expect(withdrawn()).toHaveLength(1));
    expect(win.flashing).toBe(false);
  });

  it("keeps the call for a wait that began while it was on its way, though the wait it was made for has ended", async () => {
    const request = landsLater();
    const first = new AbortController();
    const second = new AbortController();
    const asking = askForAttention(first.signal);
    await vi.waitFor(() => expect(asked()).toEqual([CRITICAL]));
    first.abort();
    void askForAttention(second.signal); // the next question appears before the call lands
    request.land();
    await asking;
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(win.flashing).toBe(true);
    expect(withdrawn()).toEqual([]);
    second.abort();
    expect(win.flashing).toBe(false);
    expect(asked()).toEqual([CRITICAL]);
  });

  it("holds the call for a wait that cannot say when it ends (the call without a signal) until the person comes back", async () => {
    const approval = new AbortController();
    await askForAttention(approval.signal);
    await askForAttention(); // a wait with no end to report
    approval.abort();
    expect(win.flashing).toBe(true);
    comeBack();
    expect(win.flashing).toBe(false);
    leave();
    const next = new AbortController();
    await askForAttention(next.signal); // the wait with no end was seen; it holds nothing in this new absence
    next.abort();
    expect(win.flashing).toBe(false);
  });
});

// A permission the window was never granted rejects the call, and the catch above would hide it: the hint
// would silently never appear. So the grant is checked against the real capability file.
describe("the desktop shell grants what the hint needs", () => {
  it("allows the window to request attention", () => {
    const file = path.resolve(__dirname, "../../src-tauri/capabilities/default.json");
    const capability = JSON.parse(readFileSync(file, "utf8")) as { permissions: unknown[] };
    expect(capability.permissions).toContain("core:window:allow-request-user-attention");
  });
});
