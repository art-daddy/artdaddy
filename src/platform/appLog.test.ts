// A line in the app's own log, written from the page: whether it reaches the native log's command in the
// form that takes it, whether the desktop shell allows the call (a refused one is swallowed, and the log
// would silently stay empty), and whether nothing is disturbed where there is no log to write to.
import { readFileSync } from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { appLog } from "./appLog";

const invoke = vi.hoisted(() => vi.fn());
const platform = vi.hoisted(() => ({ name: "tauri" }));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
vi.mock("./index", () => ({ platform }));

/** Long enough for the line to be on its way. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

beforeEach(() => {
  platform.name = "tauri";
  invoke.mockReset().mockResolvedValue(undefined);
});

describe("a line for the app's own log", () => {
  it("goes to the native log, at the level its file keeps", async () => {
    appLog('first picture {"ms":12}');
    await settle();
    expect(invoke.mock.calls).toEqual([
      ["plugin:log|log", { level: 3, message: 'first picture {"ms":12}' }],
    ]);
  });

  it("is lost without a word where the log does not take it", async () => {
    invoke.mockRejectedValue(new Error("log.log not allowed"));
    expect(() => appLog("x")).not.toThrow();
    await settle(); // a rejection nobody caught would fail this run
    expect(invoke).toHaveBeenCalledOnce();
  });

  it("is not tried outside the desktop app", async () => {
    platform.name = "web";
    appLog("x");
    await settle();
    expect(invoke).not.toHaveBeenCalled();
  });

  it("is a call the desktop shell allows its window", () => {
    const file = path.resolve(__dirname, "../../src-tauri/capabilities/default.json");
    const capability = JSON.parse(readFileSync(file, "utf8")) as {
      windows: string[];
      permissions: unknown[];
    };
    expect(capability.windows).toContain("main");
    expect(capability.permissions).toContain("log:allow-log");
  });
});
