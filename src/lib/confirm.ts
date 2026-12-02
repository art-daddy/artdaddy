// The one door to the operating system's own message boxes: every native question or message the app shows goes
// through a function here (attention.conformance.test.ts fails on one anywhere else), and each first asks the system
// to call the person when the window is not in front (lib/attention.ts). A file picker is not a question and is not here.
//
// Tauri v2's webview replaces `window.confirm` with an async IPC shim that invokes
// `plugin:dialog|confirm` — a command tauri-plugin-dialog 2.7 no longer implements, so it
// is denied by the ACL and the returned Promise ALWAYS rejects. A Promise is truthy, so
// `if (!window.confirm(...))` silently ran every destructive branch without asking.
// The plugin's own `confirm()` goes through `plugin:dialog|message`, which is granted.
import { BRAND } from "../brand";
import { askForAttention } from "./attention";

/** The longest a box waits for the attention request to settle before it opens anyway. */
const ATTENTION_WAIT_MS = 300;

/** Called before a native box opens. Asked after, the box would already hold the focus and the window would read as
 *  not in front while the person looks right at it. Bounded, so a slow or stuck answer never holds the question. */
async function callPerson(): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      askForAttention(),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, ATTENTION_WAIT_MS);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export type ExportConfirmation = "continue" | "cancel" | "unavailable";
let exportConfirmationForTests:
  ((message: string, warning: boolean) => Promise<ExportConfirmation>) | null = null;

export function __setExportConfirmationForTests(handler: typeof exportConfirmationForTests): void {
  exportConfirmationForTests = handler;
}

export async function confirmExport(
  message: string,
  warning: boolean,
): Promise<ExportConfirmation> {
  await callPerson();
  if (exportConfirmationForTests) {
    try {
      const choice = await exportConfirmationForTests(message, warning);
      return choice === "continue" || choice === "cancel" ? choice : "unavailable";
    } catch {
      return "unavailable";
    }
  }
  const view = typeof window === "undefined" ? undefined : window;
  if (!view) return "unavailable";
  try {
    let answer: unknown;
    if (view.__TAURI_INTERNALS__ ?? view.__TAURI__) {
      const { confirm } = await import("@tauri-apps/plugin-dialog");
      answer = await confirm(message, {
        title: "Export check",
        kind: warning ? "warning" : "info",
        okLabel: warning ? "Continue anyway" : "Continue",
        cancelLabel: "Cancel",
      });
    } else answer = view.confirm(message);
    return answer === true ? "continue" : answer === false ? "cancel" : "unavailable";
  } catch {
    return "unavailable";
  }
}

/** Ask before something destructive. Resolves false if the user said no OR we could not ask. */
export async function confirmDestructive(
  message: string,
  title = BRAND.displayName,
): Promise<boolean> {
  await callPerson();
  const w = typeof window !== "undefined" ? window : undefined;
  if (!w) return false;
  if (w.__TAURI_INTERNALS__ ?? w.__TAURI__) {
    try {
      const { confirm } = await import("@tauri-apps/plugin-dialog");
      return await confirm(message, { title, kind: "warning" });
    } catch {
      return false; // no dialog backend / ACL denial -> never proceed
    }
  }
  return w.confirm(message);
}

let canvasChangeForTests: ((message: string, title: string) => Promise<boolean>) | null = null;

export function __setCanvasChangeConfirmationForTests(handler: typeof canvasChangeForTests): void {
  canvasChangeForTests = handler;
}

/** The dialog's title: a question about a video clip, or about pictures (timeline/canvasAuto.ts). */
const CANVAS_TITLES = { clip: "Clip and project differ", pictures: "Pictures and project differ" };

/** The question a clip, or a batch of pictures, that does not fit the project's canvas puts to the person (timeline/canvasAuto.ts).
 *  True: change the project to match. False: keep it as it is, which is also the answer when no
 *  dialog could be shown: a question that cannot be asked never changes the canvas. */
export async function confirmCanvasChange(
  message: string,
  about?: { subject?: "pictures" },
): Promise<boolean> {
  const title = about?.subject === "pictures" ? CANVAS_TITLES.pictures : CANVAS_TITLES.clip;
  await callPerson();
  if (canvasChangeForTests) {
    try {
      return (await canvasChangeForTests(message, title)) === true;
    } catch {
      return false;
    }
  }
  const w = typeof window !== "undefined" ? window : undefined;
  if (!w) return false;
  try {
    if (w.__TAURI_INTERNALS__ ?? w.__TAURI__) {
      const { confirm } = await import("@tauri-apps/plugin-dialog");
      return (
        (await confirm(message, {
          title,
          kind: "info",
          okLabel: "Change to Match",
          cancelLabel: "Keep Current",
        })) === true
      );
    }
    return w.confirm(message) === true;
  } catch {
    return false;
  }
}

/** A line of text from the person, in the system's own prompt box: the text, or null when they cancelled or no box
 *  could be shown. */
export async function askForText(message: string, value = ""): Promise<string | null> {
  await callPerson();
  const w = typeof window !== "undefined" ? window : undefined;
  if (!w) return null;
  try {
    return w.prompt(message, value);
  } catch {
    return null;
  }
}

/** Something the person is told in a message box of its own, with only OK to press. */
export async function showMessage(message: string): Promise<void> {
  await callPerson();
  const w = typeof window !== "undefined" ? window : undefined;
  try {
    w?.alert(message);
  } catch {
    /* nowhere to show it */
  }
}
