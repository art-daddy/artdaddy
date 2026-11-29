// What the native drop router does with each kind of event Tauri sends, and with the events it must not act on: a drag
// that only comes into the window, a drop that names nothing or has no position, a locked build, the web build and a
// shell without native drops. Each test checks what a drop zone or a hover listener receives.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type NativeEvent = { payload: unknown };
const webview = vi.hoisted(() => ({
  listeners: [] as Array<(e: NativeEvent) => void>,
  available: true,
}));
vi.mock("@tauri-apps/api/webview", () => ({
  getCurrentWebview: () => {
    if (!webview.available) throw new Error("not running in a Tauri webview");
    return {
      onDragDropEvent: (fn: (e: NativeEvent) => void) => {
        webview.listeners.push(fn);
        return Promise.resolve(() => {
          webview.listeners = webview.listeners.filter((other) => other !== fn);
        });
      },
    };
  },
}));
const platform = vi.hoisted(() => ({ name: "tauri" as "tauri" | "web" }));
vi.mock("../platform", () => ({ platform }));

import { onOsDragOver, onOsDrop, startOsDropRouter, type OsDrop } from "./osDrop";
import { useCompatibility } from "../update/compatibility";

const send = (payload: unknown) => webview.listeners.forEach((fn) => fn({ payload }));
const at = { x: 10, y: 10 };

/** A drop zone that the cursor is always over. */
function zoneUnderCursor(name: string): HTMLElement {
  const el = document.createElement("div");
  el.dataset.artdaddyDrop = name;
  document.body.appendChild(el);
  vi.spyOn(document, "elementFromPoint").mockReturnValue(el);
  return el;
}

const cleanups: Array<() => void> = [];
beforeEach(() => {
  webview.listeners = [];
  webview.available = true;
  platform.name = "tauri";
  useCompatibility.setState({ status: "allowed" });
  document.body.innerHTML = "";
});
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

async function route() {
  cleanups.push(await startOsDropRouter());
}
function dropsOn(target: string): OsDrop[] {
  const got: OsDrop[] = [];
  cleanups.push(onOsDrop(target, (d) => got.push(d)));
  return got;
}
function hovers(): Array<{ target: string } | null> {
  const got: Array<{ target: string } | null> = [];
  cleanups.push(onOsDragOver((d) => got.push(d)));
  return got;
}

describe("what counts as a drop", () => {
  it("a drag that only comes into the window imports nothing until the person lets go", async () => {
    await route();
    zoneUnderCursor("library");
    const got = dropsOn("library");
    send({ type: "enter", paths: ["D:/a.mp4"], position: at });
    expect(got).toEqual([]);
    send({ type: "drop", paths: ["D:/a.mp4"], position: at });
    expect(got.map((d) => d.paths)).toEqual([["D:/a.mp4"]]);
  });

  it("a drop that names no files is ignored without an error", async () => {
    await route();
    zoneUnderCursor("library");
    const got = dropsOn("library");
    expect(() => send({ type: "drop", position: at })).not.toThrow();
    expect(got).toEqual([]);
  });

  it("an event without a position is ignored without an error", async () => {
    await route();
    zoneUnderCursor("library");
    const got = dropsOn("library");
    const seen = hovers();
    expect(() => send({ type: "over" })).not.toThrow();
    expect(() => send({ type: "drop", paths: ["D:/a.mp4"] })).not.toThrow();
    expect(got).toEqual([]);
    expect(seen).toEqual([]);
  });
});

describe("hovering", () => {
  it("over no zone names no zone, so nothing lights up", async () => {
    await route();
    vi.spyOn(document, "elementFromPoint").mockReturnValue(document.body);
    const seen = hovers();
    send({ type: "over", position: at });
    expect(seen).toEqual([{ target: "", x: 10, y: 10 }]);
  });

  it("while the build is locked lights no zone", async () => {
    await route();
    zoneUnderCursor("library");
    const seen = hovers();
    useCompatibility.setState({ status: "required" });
    send({ type: "over", position: at });
    send({ type: "leave" });
    expect(seen).toEqual([]);
  });

  it("stops reaching a listener once it unsubscribes", async () => {
    await route();
    zoneUnderCursor("library");
    const seen: unknown[] = [];
    const stop = onOsDragOver((d) => seen.push(d));
    send({ type: "over", position: at });
    stop();
    send({ type: "over", position: at });
    send({ type: "leave" });
    expect(seen).toHaveLength(1);
  });
});

describe("where the router does not listen", () => {
  it("on the web build it claims no native drops", async () => {
    platform.name = "web";
    const stop = await startOsDropRouter();
    expect(webview.listeners).toEqual([]);
    expect(() => stop()).not.toThrow();
  });

  it("in a shell without native drops the app still starts, and says to use File > Import", async () => {
    webview.available = false;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const stop = await startOsDropRouter();
    expect(() => stop()).not.toThrow();
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/File > Import/), expect.anything());
  });
});
