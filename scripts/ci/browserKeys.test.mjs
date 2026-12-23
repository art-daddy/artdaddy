// Every browser test that walks the controls with the keyboard takes its key from e2e/lib/keys.ts
// (art-daddy/backlog#638). On macOS, WebKit's Tab skips buttons unless the system's Keyboard navigation setting is on,
// so a plain Tab key in a browser test passes in the Windows and Linux jobs and fails only in the macOS ones, which a
// pull request runs only with the `mac` label: the composer's A12 and the Export dialog's graphics-chip line both
// reached staging that way in December 2026. This fails on every runner instead. The desktop lanes (e2e/desktop) are
// left out: they drive the real app on Windows over WebDriver.
import { readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { nextControlKey } from "../../e2e/lib/keys.ts";
import { HANG_TIMEOUT_MS, readAhead } from "../../src/test/busyPc.ts";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const KEYS = "e2e/lib/keys.ts";

/** Every file a browser test can load, as browserHangWatch.test.mjs reads them: e2e/ui and e2e/lib, no fixtures. */
const files = (dir) =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === "fixtures" ? [] : files(full);
    return /\.(ts|mts|cts|mjs|cjs|js)$/.test(entry.name) ? [full] : [];
  });
/** Read without holding the event loop (src/test/busyPc.ts says why). */
const sources = async () => {
  const all = [...files(path.join(repo, "e2e/ui")), ...files(path.join(repo, "e2e/lib"))];
  const read = await readAhead(all);
  return all.map((file) => ({
    file: path.relative(repo, file).split(path.sep).join("/"),
    text: read(file),
  }));
};

describe("how a browser test walks the controls with the keyboard", () => {
  it(
    "takes its key from e2e/lib/keys.ts: no other file a browser test loads names a Tab key",
    async () => {
      // A string that is a Tab key and nothing else ("Tab", 'Shift+Tab', `Alt+Tab`), wherever it is: in a press, in a
      // variable, in a hand-made choice of key.
      const TAB_KEY = /(["'`])((?:(?:Shift|Alt|Control|Meta)\+)*Tab)\1/g;
      const named = (await sources())
        .filter(({ file }) => file !== KEYS)
        .flatMap(({ file, text }) =>
          [...text.matchAll(TAB_KEY)].map(
            (m) => `${file}:${text.slice(0, m.index).split("\n").length}: ${m[0]}`,
          ),
        );
      expect(named).toEqual([]);
    },
    HANG_TIMEOUT_MS,
  );

  it(
    "reads the specs that walk the controls, or the scan above proves nothing",
    async () => {
      const walkers = (await sources())
        .filter(({ text }) => /\bnextControlKey\(/.test(text))
        .map(({ file }) => file);
      expect(walkers).toEqual(
        expect.arrayContaining([
          "e2e/ui/context-window/composer.spec.ts",
          "e2e/ui/export/chipNotice.spec.ts",
        ]),
      );
    },
    HANG_TIMEOUT_MS,
  );

  it("holds Option with Tab in WebKit on macOS and nowhere else, and Shift only to go back", () => {
    for (const platform of ["darwin", "win32", "linux"])
      for (const browserName of ["chromium", "webkit", "firefox"]) {
        const where = `${browserName} on ${platform}`;
        const option = browserName === "webkit" && platform === "darwin" ? "Alt+" : "";
        expect(nextControlKey(browserName, { platform }), where).toBe(`${option}Tab`);
        expect(nextControlKey(browserName, { platform, back: true }), where).toBe(
          `${option}Shift+Tab`,
        );
      }
  });
});
