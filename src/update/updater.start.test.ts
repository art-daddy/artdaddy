// The updater as the app loads it at start: each test imports the module afresh, so what the module decides when it is
// loaded (whether this is the desktop build) is checked as well as what its functions do afterwards.
import { beforeEach, expect, it, vi } from "vitest";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
vi.mock("../observability/sentry", () => ({ captureError: vi.fn() }));
const platform = vi.hoisted(() => ({ name: "tauri" as "tauri" | "web" }));
vi.mock("../platform", () => ({ platform }));

beforeEach(() => {
  invoke.mockReset();
  platform.name = "tauri";
  vi.resetModules();
});

it("a freshly started desktop app is offered the newer build the native updater found", async () => {
  invoke.mockResolvedValue({ version: "0.22.0", current_version: "0.21.9", notes: "", date: "" });
  const { checkForUpdate } = await import("./updater");
  expect((await checkForUpdate())?.version).toBe("0.22.0");
  expect(invoke).toHaveBeenCalledWith("check_for_update", undefined);
});

it("a freshly started desktop app downloads the update, then installs it", async () => {
  invoke.mockResolvedValueOnce("0.22.0").mockResolvedValueOnce(undefined);
  const { downloadUpdate, installUpdate } = await import("./updater");
  await expect(downloadUpdate()).resolves.toBe("0.22.0");
  await expect(installUpdate()).resolves.toBeUndefined();
  expect(invoke.mock.calls.map(([command]) => command)).toEqual([
    "download_update",
    "install_update",
  ]);
});

it("a freshly started web app never asks the native updater", async () => {
  platform.name = "web";
  const { checkForUpdate, downloadUpdate } = await import("./updater");
  expect(await checkForUpdate()).toBeNull();
  await expect(downloadUpdate()).rejects.toThrow(/desktop-only/);
  expect(invoke).not.toHaveBeenCalled();
});
