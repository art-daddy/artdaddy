// The preview when the web view takes its graphics context away, in a REAL browser (art-daddy/backlog#277).
//
// A driver that restarts, a PC that wakes up or a chip that runs out of memory does that, and from then
// on every WebGL call does nothing and says nothing. The preview went on uploading and drawing, told the
// page that its picture was there while the stage was black, and stayed black when the context was back.
// The probe page loses the context for real (WEBGL_lose_context), on the page and in a worker.
import { expect, test } from "@playwright/test";

import type { LostRun, When } from "../../src/preview/__probeLost";

const MOMENTS: Array<[When, string]> = [
  ["start", "before the preview starts"],
  ["first", "before its first picture"],
  ["shown", "while its picture is on the stage"],
];

for (const where of ["page", "worker"])
  for (const [when, moment] of MOMENTS)
    test(`a graphics context lost ${moment}, on the ${where}: nothing is said to be drawn until it is back, and then all of it is`, async ({
      page,
      browserName,
    }) => {
      await page.goto(`/preview-probe-lost.html?where=${where}&when=${when}`);
      await page.waitForFunction(() => "__lost" in window);
      const run = await page.evaluate(
        () => (window as unknown as { __lost: LostRun | string }).__lost,
      );
      // Where a worker gets no WebGL2 context, the app draws on the page instead (previewClient's startFallback),
      // which the page cases cover. Seen with Playwright's WebKit on Linux only: anywhere else it is a failure.
      test.skip(
        where === "worker" &&
          browserName === "webkit" &&
          process.platform === "linux" &&
          run === "Error: no WebGL2 context",
        "WebKit on Linux gives a worker no WebGL2 context: the app draws on the page there",
      );
      if (typeof run === "string") throw new Error(`the probe failed to run: ${run}`);

      const claims = ["rendered", "firstFrame", "film: drawn", "captured", "error"];
      expect(run.said.away.filter((word) => claims.includes(word))).toEqual([]);
      expect(run.said.away).toContain("captured nothing");

      const off = run.tiles.filter(({ name, want, within }) =>
        want.some((level, i) => !(Math.abs(level - run.colours[name][i]) <= within)),
      );
      expect(off.map(({ name, want }) => ({ name, want, drawn: run.colours[name] }))).toEqual([]);
      if (when === "shown") expect(run.apart).toBeLessThanOrEqual(2);
      else expect(run.said.after.filter((word) => word === "film: drawn")).toHaveLength(1);
      expect(run.said.after).not.toContain("error");
    });
