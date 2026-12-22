// The console guard of boot.spec and menus.spec is strict (art-daddy/backlog#991): the closed service's refusals pass,
// and an error from anywhere else counts, though its words are the ones the old guards let through ("Failed to load
// resource", "is not a function").
import { expect, test } from "@playwright/test";

import { CLOSED_SERVICE, watchForErrors } from "./consoleGuard";

test("the console guard lets the closed service's refusals through and counts a 404 and a thrown error", async ({
  page,
}) => {
  const errors = watchForErrors(page);
  await page.route("**/qa-missing.js", (route) => route.fulfill({ status: 404, body: "" }));
  await page.goto("/");
  await page.locator("#root > *").first().waitFor({ state: "attached" });
  await page.evaluate(async (closed) => {
    await fetch(`${closed}/usage`).catch(() => undefined);
    await new Promise((settled) => {
      const script = document.createElement("script");
      script.src = "/qa-missing.js";
      script.onload = script.onerror = settled;
      document.head.append(script);
    });
    setTimeout(() => {
      throw new TypeError("qa.run is not a function");
    });
  }, CLOSED_SERVICE);
  await expect.poll(() => errors.length).toBeGreaterThanOrEqual(2);
  expect([...errors].sort()).toEqual([
    expect.stringMatching(/^console: .*404.* \(at http:\/\/127\.0\.0\.1:\d+\/qa-missing\.js\)$/),
    expect.stringMatching(/^pageerror: TypeError: qa\.run is not a function/),
  ]);
});
