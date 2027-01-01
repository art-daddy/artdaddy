// What the person chose for clips that don't fit, kept on this computer. The rule itself is timeline/canvasQuestion.test.ts.
import { beforeEach, describe, expect, it, vi } from "vitest";

/** The app, started again: what it knows comes from what it kept. */
async function start() {
  vi.resetModules();
  const { useCanvasSetting } = await import("./canvasSetting");
  return useCanvasSetting;
}

beforeEach(() => localStorage.clear());

describe("the setting for clips that don't fit", () => {
  it("is Ask me on a new computer, and is still there after the app was closed", async () => {
    let app = await start();
    expect(app.getState().setting).toEqual({ choice: "ask", since: 0 });
    for (const choice of ["keep", "change", "ask"] as const) {
      app.getState().pick(choice);
      const before = app.getState().setting;
      expect(before.choice).toBe(choice);
      app = await start();
      expect(app.getState().setting).toEqual(before);
    }
    // Every project is asked again after "Ask me", so the moment it was picked is kept with it.
    expect(app.getState().setting.since).toBeGreaterThan(0);
  });

  it("starts at Ask me when what was kept cannot be read, and lasts until the app closes when it cannot be kept", async () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("denied");
    });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("quota");
    });
    const app = await start();
    expect(app.getState().setting.choice).toBe("ask");
    app.getState().pick("keep");
    expect(app.getState().setting.choice).toBe("keep");
  });
});
