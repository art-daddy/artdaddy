// How a UI test starts the app and knows it is up (art-daddy/backlog#906).
//
// A button's first appearance is not the signal. On 19 Dec a Windows run waited for the File menu on a white page
// until the test's own limit ended it: one of the app's modules had failed to load (net::ERR_NO_BUFFER_SPACE,
// art-daddy/backlog#734), so the app never started, and all the test could say was that it ran out of time. So the
// start is watched while it happens: a page, script or style sheet of the app that fails to load ends the wait at
// once and names it; so does a build check that has settled on a screen only a person can leave ("not verified",
// "update required"); and a wait that runs out, the page's own load included, ends before the test's limit and says
// what the page showed, what was still loading and what went wrong on it. Up is the app's own state: its code ran and
// drew its first screen (`#root` has content), and for the editor the build check let it through (the menu bar is
// drawn only then, src/components/CompatibilityGate.tsx).
import { performance } from "node:perf_hooks";

import { test, type Page, type Request, type Response, type TestInfo } from "@playwright/test";

/** What the test waits for: the app's first screen, whichever it is, or the editor with its menu bar. */
export type Up = "screen" | "editor";

/** The loads the app is made of: when one fails, the app cannot start. */
const APP_LOADS = new Set(["document", "script", "stylesheet"]);
/** A load the page called off itself (a reload, a navigation that replaced it): not a failure. */
const CALLED_OFF = /ERR_ABORTED|cancel|NS_BINDING_ABORTED/i;
/** The build check's screens that only a person can leave: waiting longer cannot bring the editor. */
const BLOCKED = /has not been verified|can no longer be used/;

/** Time kept back from the test's own limit, so the wait runs out first and can say what the page showed. */
const TO_SAY_WHY_MS = 8_000;
/** How long a look at the page may take; a WebKit page still loading may not answer one at all. */
const LOOK_MS = 2_000;

/** When each test's clock started (`testStarted`). */
const clockStarted = new WeakMap<TestInfo, number>();

/** The start's own clock ran out (`openApp`). */
class RanOut extends Error {}

/** A rig's automatic fixture calls this before its other fixtures, the page among them, whose setting up counts against
 *  the test's limit too; so a start later in the test (a restart) is given only the time the test has left. */
export function testStarted(info: TestInfo): void {
  if (!clockStarted.has(info)) clockStarted.set(info, performance.now());
}

/** How long a start may take: `wait`, and never past TO_SAY_WHY_MS before the test's own limit. */
function budget(info: TestInfo, wait: number): number {
  if (!info.timeout) return wait;
  const used = performance.now() - (clockStarted.get(info) ?? performance.now());
  return Math.min(wait, Math.max(info.timeout - used - TO_SAY_WHY_MS, 5_000));
}

/** Go to `url` and wait until the app is up (`up`). Fails at once, saying why, when a part of the app fails to load or
 *  the build check keeps the editor shut; and when the wait runs out, the page's own load included, says what the page
 *  showed and what was still loading. */
export async function openApp(page: Page, url: string, up: Up, wait = 90_000): Promise<void> {
  const info = test.info();
  const timeout = budget(info, wait);
  const deadline = performance.now() + timeout;
  const left = (): number => Math.max(deadline - performance.now(), 1);
  const origin = new URL(url, info.project.use.baseURL).origin;
  const own = (request: Request): boolean =>
    APP_LOADS.has(request.resourceType()) && new URL(request.url()).origin === origin;
  const loading = new Map<Request, number>();
  const calledOff: string[] = [];
  const thrown: string[] = [];
  let fail!: (error: Error) => void;
  const failed = new Promise<never>((_, reject) => (fail = reject));
  failed.catch(() => undefined);
  const onRequest = (request: Request): void => {
    if (own(request)) loading.set(request, performance.now());
  };
  const onFinished = (request: Request): void => {
    loading.delete(request);
  };
  const onFailed = (request: Request): void => {
    loading.delete(request);
    if (!own(request)) return;
    const why = request.failure()?.errorText ?? "no reason given";
    if (CALLED_OFF.test(why)) calledOff.push(`${address(request.url())} (${why})`);
    else
      fail(new Error(`the app did not start: ${address(request.url())} failed to load (${why})`));
  };
  const onResponse = (response: Response): void => {
    // 504 is the dev server's "this dependency is out of date": it reloads the page itself.
    if (!own(response.request()) || response.status() < 400 || response.status() === 504) return;
    fail(
      new Error(
        `the app did not start: ${address(response.url())} answered ${response.status()} ${response.statusText()}`,
      ),
    );
  };
  const onError = (error: Error): void => {
    thrown.push(error.message);
  };
  page.on("request", onRequest);
  page.on("requestfinished", onFinished);
  page.on("requestfailed", onFailed);
  page.on("response", onResponse);
  page.on("pageerror", onError);
  let timer: ReturnType<typeof setTimeout> | undefined;
  // The start's own clock, a second after Playwright's, whose timeout ends a call only where the call can be cut short:
  // on 22 Dec a WebKit start, its page still loading, ran on past Playwright's to the test's limit.
  const ranOut = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new RanOut()), timeout + 1_000);
  });
  ranOut.catch(() => undefined);
  try {
    const started = (async () => {
      await page.goto(url, { timeout: left() });
      await waitUntilUp(page, up, left());
    })();
    started.catch(() => undefined);
    await Promise.race([started, failed, ranOut]);
  } catch (error) {
    // The start ran out of time: its own clock, or Playwright's at the same deadline. Anything else, the page closed at
    // the test's limit among them, is passed on as it came.
    const ranOutHere =
      error instanceof RanOut ||
      (error instanceof Error &&
        error.name === "TimeoutError" &&
        performance.now() >= deadline - 1_000);
    if (!ranOutHere) throw error;
    const pending = stillLoading(loading);
    throw new Error(
      `the app was not up after ${Math.round(timeout / 1000)} s (${up === "editor" ? "the editor's menu bar" : "its first screen"}): ` +
        (await shows(page)) +
        pending +
        (calledOff.length ? `; loads called off: ${calledOff.slice(0, 3).join(", ")}` : "") +
        (thrown.length ? `; errors thrown: ${thrown.slice(0, 3).join(" | ")}` : ""),
      { cause: error },
    );
  } finally {
    clearTimeout(timer);
    page.off("request", onRequest);
    page.off("requestfinished", onFinished);
    page.off("requestfailed", onFailed);
    page.off("response", onResponse);
    page.off("pageerror", onError);
  }
}

/** The app's own loads that had not finished, the one waited on longest named: a dev server too busy to serve the app
 *  in time, or a load that never ends. */
function stillLoading(loading: Map<Request, number>): string {
  if (!loading.size) return "";
  const [oldest, since] = [...loading].reduce((a, b) => (b[1] < a[1] ? b : a));
  const named = `${address(oldest.url())} (${Math.round((performance.now() - since) / 1000)} s)`;
  return loading.size === 1
    ? `; still loading: ${named}`
    : `; ${loading.size} of the app's files still loading, the longest-waiting ${named}`;
}

async function waitUntilUp(page: Page, up: Up, timeout: number): Promise<void> {
  if (up === "screen") {
    await page.locator("#root > *").first().waitFor({ state: "attached", timeout });
    return;
  }
  const menu = page.getByRole("button", { name: "File", exact: true });
  const blocked = page.locator("[data-compatibility-actions]").filter({ hasText: BLOCKED });
  await menu.or(blocked).first().waitFor({ state: "visible", timeout });
  if (await menu.isVisible()) return;
  const said = (await blocked.innerText().catch(() => "")).replace(/\s+/g, " ").trim();
  // A check that runs again by itself (the session settling after the first one) can still let the editor in.
  const shut = await menu
    .waitFor({ state: "visible", timeout: 5_000 })
    .then(() => false)
    .catch(() => true);
  if (shut)
    throw new Error(`the app started, but the build check keeps the editor shut: "${said}"`);
}

/** What the page shows, in a line, or that it did not answer within LOOK_MS. */
async function shows(page: Page): Promise<string> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const text = await Promise.race([
    page
      .locator("#root")
      .innerText({ timeout: LOOK_MS })
      .catch(() => null),
    // Playwright's own timeout may not end a look at a WebKit page still loading (openApp): this clock does.
    new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), LOOK_MS + 500);
    }),
  ]).finally(() => clearTimeout(timer));
  if (text === undefined) return `the page did not answer within ${LOOK_MS / 1000} s`;
  if (text === null) return "the page has no #root";
  const line = text.replace(/\s+/g, " ").trim();
  return line ? `it shows "${line.slice(0, 200)}"` : "the page is blank (#root is empty)";
}

/** A load's address on the dev server, without its origin and cache key. */
function address(url: string): string {
  return new URL(url).pathname;
}
