import "@testing-library/jest-dom/vitest";
import { cleanup, configure } from "@testing-library/react";
import fc from "fast-check";
import { afterEach, beforeEach, vi } from "vitest";

import { _resetAppCaches } from "../tools/appCache";
import { allowEngineStarts } from "../tools/speechEngineStart";
import { __resetWorkGate } from "../tools/workGate";
import { __setExportConfirmationForTests } from "../lib/confirm";
import { clearOutbox } from "../api/exportOutbox";
import { __resetComposer } from "../store/composer";
import { installNetworkGuard } from "./networkGuard";

// vitest's runner takes no turn of the event loop between tests that do not wait, so a file of them is ONE turn however long it runs, and a worker call that waits for the runner's reply (onTaskUpdate)
// gives up after 60 s of it: under the pre-push run's full parallel load that ended the real run on 16 Nov with "Timeout calling onTaskUpdate" although every test passed. One real turn of the loop
// after every test (registered first, so it runs last, after the cleanups below) makes the limit a property of one test again. Captured here, before a test can install fake timers.
// eventLoopTurn.test.ts fails when this goes.
const realSetImmediate = globalThis.setImmediate;
afterEach(() => new Promise<void>((resolve) => realSetImmediate(resolve)));

// A test that runs the real export reporter would otherwise file a row in production analytics.
installNetworkGuard();

// testing-library's `waitFor`/`findBy*` and vitest's `vi.waitFor` give up after 1 s by default, and on a full PC the first use of a lazily loaded module alone takes longer (art-daddy/backlog#260).
// A passing wait still ends at once. 15 s is half of testTimeout, so a wait that never comes true still fails with its own message. A wait that must give up sooner names its own timeout.
const WAIT_MS = 15_000;
configure({ asyncUtilTimeout: WAIT_MS });
const viWaitFor = vi.waitFor;
vi.waitFor = (callback, options) =>
  viWaitFor(callback, typeof options === "number" ? options : { timeout: WAIT_MS, ...options });

beforeEach(() => __setExportConfirmationForTests(async () => "continue"));
afterEach(() => __setExportConfirmationForTests(null));

// The app cache is one instance per folder, as in the app. Every fake disk here names the same
// folder, so without this one case's transcripts would answer the next case's questions.
afterEach(() => _resetAppCaches());
// So is the work gate, one per page: a case that ends holding a turn would stall the next case's.
afterEach(() => __resetWorkGate());
// So is the count of the speech engine's refused starts, one per page: one case's refusals would keep the next
// case's engine from starting.
afterEach(() => allowEngineStarts());
// Export reports that could not be sent wait in localStorage, which outlives a test: one case's
// unsent report would otherwise be sent by the next case's.
afterEach(() => clearOutbox());
// So does the chat box's kept draft, one per page: one case's unsent draft would come back in the next case's box.
afterEach(() => __resetComposer());

// Property failures must carry their own evidence. Without this, a seed-dependent failure
// reports only "Property failed after N tests" in the JSON reporter — the counterexample and the
// seed needed to reproduce it are printed elsewhere and lost. One such failure cost an hour of
// blind re-running; the next one should name itself.
fc.configureGlobal({ includeErrorInReport: true });

// The DOM environment doesn't fully implement these; components use them.
if (!Element.prototype.scrollTo) {
  Element.prototype.scrollTo = () => {};
}
// Node >= 22 ships its own global `localStorage`, which SHADOWS the environment's and throws
// ("localStorage.clear is not a function") unless node was given --localstorage-file. Restore a
// working Storage so the suite tests the app rather than the runtime it happens to run on.
if (typeof globalThis.localStorage?.clear !== "function") {
  const store = new Map<string, string>();
  const shim: Storage = {
    get length() {
      return store.size;
    },
    key: (i: number) => [...store.keys()][i] ?? null,
    getItem: (k: string) => store.get(String(k)) ?? null,
    setItem: (k: string, v: string) => void store.set(String(k), String(v)),
    removeItem: (k: string) => void store.delete(String(k)),
    clear: () => store.clear(),
  };
  Object.defineProperty(globalThis, "localStorage", { value: shim, configurable: true });
  Object.defineProperty(window, "localStorage", { value: shim, configurable: true });
}
if (typeof window.prompt !== "function") {
  window.prompt = () => null;
}
if (typeof window.confirm !== "function") {
  window.confirm = () => false;
}

afterEach(() => cleanup());
