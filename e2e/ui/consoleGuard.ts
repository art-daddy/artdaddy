// The console guard for the app with no service behind it (art-daddy/backlog#991).
//
// boot.spec and menus.spec run the app with nothing behind it: the service address the lane builds it with
// (playwright.config.ts, VITE_API_BASE_URL) is closed, so each call the app makes to the service fails and the console
// says so. Those, and only those, are expected. Any other error the console logs, and every error the page throws,
// fails the test: a guard that lets "Failed to load resource" or "is not a function" through by their words lets a
// module that failed to load, a 404 from the rig and a real TypeError through just the same.
import type { ConsoleMessage, Page } from "@playwright/test";

/** The service address the lane builds the app with: nothing listens there. */
export const CLOSED_SERVICE = "http://127.0.0.1:8000";

/** A message about a call to the closed service: the call's own address, or the app naming it. */
function aboutClosedService(message: ConsoleMessage): boolean {
  return (
    message.location().url.startsWith(`${CLOSED_SERVICE}/`) ||
    message.text().includes(`${CLOSED_SERVICE}/`)
  );
}

/** Start keeping every error `page` logs or throws, other than the closed service's refusals; the list fills as the
 *  page runs. */
export function watchForErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on("console", (message) => {
    if (message.type() !== "error" || aboutClosedService(message)) return;
    const at = message.location().url;
    errors.push(`console: ${message.text().slice(0, 300)}${at ? ` (at ${at})` : ""}`);
  });
  page.on("pageerror", (error) => errors.push(`pageerror: ${String(error).slice(0, 300)}`));
  return errors;
}
