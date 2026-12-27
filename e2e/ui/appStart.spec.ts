// How the rigs start the app (art-daddy/backlog#906, e2e/ui/agent-and-models/lib/appReady.ts).
//
// On 19 Dec a Windows run waited for the File menu on a white page until the test's own limit ended it: one of the
// app's modules had failed to load, so the app never started, and the test could only say it ran out of time. A rig's
// open() now waits for the app's own state and, when the app cannot get there, ends the wait at once and says why.
// These tests make the ways it cannot (a module of the app that does not load, a build check that keeps the editor
// shut) and check that the wait ends long before a wait for a page that never comes up would, and names the cause; and
// a module that never comes, which only the wait's own end can report, before the test's limit.
import { test as agentTest } from "./agent-and-models/lib/qa";
import { expect, test } from "./auth-and-accounts/lib/rig";

/** A module src/main.tsx imports before it draws anything: the one that failed to load on 19 Dec. */
const MODULE = /\/node_modules\/\.vite\/deps\/react-router-dom\.js(\?|$)/;
const MODULE_FAILED =
  /^the app did not start: \/node_modules\/\.vite\/deps\/react-router-dom\.js failed to load \(.+\)$/;
/** A wait for a page that never comes up runs until the test's own limit, 52 s of its 60. */
const FAST_MS = 30_000;

/** How `start` failed, and how long it took to. */
async function failure(start: () => Promise<void>): Promise<{ message: string; ms: number }> {
  const began = performance.now();
  const outcome = await start().then(
    () => null,
    (error: unknown) => error,
  );
  const ms = performance.now() - began;
  expect(outcome, "the app counted as up").toBeInstanceOf(Error);
  return { message: (outcome as Error).message, ms };
}

test.describe("starting the app", () => {
  test("a module of the app that does not load ends the wait for the editor at once, and is named", async ({
    qa,
  }) => {
    await qa.page.route(MODULE, (route) => route.abort());
    const { message, ms } = await failure(() => qa.openToMenu());
    expect(message).toMatch(MODULE_FAILED);
    expect(ms).toBeLessThan(FAST_MS);
  });

  test("a module of the app that does not load ends the wait for its first screen at once, and is named", async ({
    qa,
  }) => {
    await qa.page.route(MODULE, (route) => route.abort());
    const { message, ms } = await failure(() => qa.open());
    expect(message).toMatch(MODULE_FAILED);
    expect(ms).toBeLessThan(FAST_MS);
  });

  test("a build check that keeps the editor shut ends the wait for the editor, and says what it shows", async ({
    qa,
  }) => {
    qa.server.supported = false;
    const { message, ms } = await failure(() => qa.openToMenu());
    expect(message).toMatch(
      /^the app started, but the build check keeps the editor shut: "ArtDaddy update required This build can no longer be used\. Update ArtDaddy to continue\./,
    );
    expect(ms).toBeLessThan(FAST_MS);
  });

  test("a start that cannot finish ends before the test's own limit, also late in a test, and says what is still loading", async ({
    qa,
  }) => {
    // The module never comes (a dev server too busy to serve it), so the page never finishes loading: only the wait's
    // own end can say why. Started 12 s into a 30-second test, the start has the test's 10 s left, not a whole 22.
    test.setTimeout(30_000);
    const LATE_MS = 12_000;
    let answer!: () => void;
    const held = new Promise<void>((resolve) => (answer = resolve));
    await qa.page.route(MODULE, async (route) => {
      await held;
      await route.abort().catch(() => undefined);
    });
    await qa.page.waitForTimeout(LATE_MS);
    const { message, ms } = await failure(() => qa.open()).finally(answer);
    // Alone, the module that never comes is the one named; a slow dev server can leave others still loading with it.
    // A WebKit page still loading may not answer a look at it.
    expect(message).toMatch(
      /^the app was not up after \d+ s \(its first screen\): (the page is blank \(#root is empty\)|the page did not answer within 2 s); (still loading: \/node_modules\/\.vite\/deps\/react-router-dom\.js|\d+ of the app's files still loading, the longest-waiting \/\S+) \(\d+ s\)/,
    );
    expect(ms).toBeLessThan(30_000 - LATE_MS);
  });
});

agentTest(
  "the agent rig: a module of the app that does not load ends the wait for the editor at once, and is named",
  async ({ qa }) => {
    await qa.page.route(MODULE, (route) => route.abort());
    const { message, ms } = await failure(() => qa.open());
    expect(message).toMatch(MODULE_FAILED);
    expect(ms).toBeLessThan(FAST_MS);
  },
);
