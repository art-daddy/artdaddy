// The key a person presses to move to the next control with the keyboard, in the browser a test runs in.
//
// On macOS, WebKit's Tab moves only between text fields and lists unless the system's Keyboard navigation setting is
// on, which it is not by default; Option+Tab reaches every control there, buttons included, as in Safari. Chromium's
// Tab reaches every control on every system. So a walk that takes its key from here stops at the same controls, in
// the same order, on every runner (art-daddy/backlog#638). A plain "Tab" in a browser test passes on Windows and
// Linux and fails only in the macOS jobs; scripts/ci/browserKeys.test.mjs fails on it on every runner instead.
//
//   import { nextControlKey } from "../../lib/keys";
//   await page.keyboard.press(nextControlKey(browserName)); // forward
//   await page.keyboard.press(nextControlKey(browserName, { back: true })); // backward

/** The key that moves focus to the next control (with `back`, the one before) in `browserName` on `platform`. */
export function nextControlKey(
  browserName: string,
  { back = false, platform = process.platform }: { back?: boolean; platform?: string } = {},
): string {
  const tab = back ? "Shift+Tab" : "Tab";
  return browserName === "webkit" && platform === "darwin" ? `Alt+${tab}` : tab;
}
