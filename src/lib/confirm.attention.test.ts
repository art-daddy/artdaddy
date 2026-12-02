// The native boxes are the one place a question can open while the window is in the background with nothing of the
// app's own on screen (a quit from the taskbar while an export runs, a clip dropped from Explorer that does not fit
// the canvas). Each box the door can show must ask the system to call the person first, before the box opens: asked
// after, the box would hold the focus and the window would read as not in front.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The test setup loads this door with the real platform and window. Start from a clean module registry, so the door
// under test is the one wired to the stand-ins below.
vi.hoisted(() => vi.resetModules());

const seen = vi.hoisted(() => ({ order: [] as string[] }));
const win = vi.hoisted(() => ({
  focused: false,
  isFocused: vi.fn(async (): Promise<boolean> => false),
  requestUserAttention: vi.fn(async (_kind: unknown): Promise<void> => undefined),
  onFocusChanged: vi.fn(async () => () => undefined),
}));
const dialog = vi.hoisted(() => ({
  confirm: vi.fn(async (_message: string, _options?: unknown): Promise<boolean> => true),
}));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => win,
  UserAttentionType: { Critical: 1, Informational: 2 },
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({ confirm: dialog.confirm }));
vi.mock("../platform", () => ({ platform: { name: "tauri" } }));

import { __resetAttentionForTests } from "./attention";
import * as door from "./confirm";

/** How to put each question the door can ask. A function added to the door fails "knows every question" until it
 *  is named here, and then every test below runs it. */
const QUESTIONS: Record<string, unknown[]> = {
  confirmExport: ["Your PC has 1.9 GB of free memory and this export needs 3.2 GB.", true],
  confirmDestructive: ['Move "sweep_attention" to the trash?'],
  confirmCanvasChange: ["This clip is 3840x2160 at 24 fps. Change the project to match?"],
  askForText: ["Rename project", "sweep_attention"],
  showMessage: ["That project is open: switch to another one first."],
};

const asking = Object.entries(door).filter(
  ([name, value]) => typeof value === "function" && !name.startsWith("__"),
) as Array<[string, (...args: unknown[]) => Promise<unknown>]>;

beforeEach(() => {
  seen.order.length = 0;
  win.focused = false;
  win.isFocused.mockImplementation(async () => win.focused);
  win.requestUserAttention.mockImplementation(async (kind) => {
    if (kind !== null) seen.order.push("attention");
  });
  dialog.confirm.mockImplementation(async () => {
    seen.order.push("box");
    return true;
  });
  vi.spyOn(window, "prompt").mockImplementation(() => {
    seen.order.push("box");
    return "sweep_renamed";
  });
  vi.spyOn(window, "alert").mockImplementation(() => {
    seen.order.push("box");
  });
  vi.spyOn(document, "hasFocus").mockImplementation(() => win.focused);
  window.__TAURI_INTERNALS__ = {};
});

afterEach(() => {
  delete window.__TAURI_INTERNALS__;
  __resetAttentionForTests();
  vi.useRealTimers();
});

describe("the door to the system's own message boxes", () => {
  it("knows every question it can ask", () => {
    expect(asking.map(([name]) => name).sort()).toEqual(Object.keys(QUESTIONS).sort());
  });

  it.each(asking)(
    "%s calls the person, then opens its box, when the window is behind",
    async (name, ask) => {
      await ask(...QUESTIONS[name]);
      expect(seen.order).toEqual(["attention", "box"]);
      expect(win.requestUserAttention).toHaveBeenCalledWith(1); // the kind that lasts until the window is in front
    },
  );

  it.each(asking)("%s only opens its box when the window is in front", async (name, ask) => {
    win.focused = true;
    await ask(...QUESTIONS[name]);
    expect(seen.order).toEqual(["box"]);
  });

  it.each(asking)(
    "%s still asks its question when the system refuses the request",
    async (name, ask) => {
      win.requestUserAttention.mockRejectedValue(new Error("not supported"));
      await ask(...QUESTIONS[name]);
      expect(seen.order).toEqual(["box"]);
    },
  );

  it.each(asking)("%s opens its box anyway when the window does not answer", async (name, ask) => {
    vi.useFakeTimers();
    win.isFocused.mockImplementation(() => new Promise<boolean>(() => undefined));
    const answered = ask(...QUESTIONS[name]);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(seen.order).toEqual(["box"]);
    await answered;
  });

  it("brings the person's answer back unchanged", async () => {
    expect(await door.confirmDestructive("Delete it?")).toBe(true);
    expect(await door.confirmExport("Heads-up", false)).toBe("continue");
    expect(await door.askForText("Rename project", "a")).toBe("sweep_renamed");
    dialog.confirm.mockResolvedValue(false);
    expect(await door.confirmCanvasChange("Match?")).toBe(false);
  });
});
