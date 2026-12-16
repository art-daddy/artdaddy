// The picture of an SVG, as every consumer asks for it (media/stillPicture.ts, art-daddy/backlog#338): drawn at the
// library's door normally, and here on first use when its PNG is gone (a swept cache, a project from another computer).
import { afterEach, describe, expect, it, vi } from "vitest";

import { imageProxyName } from "../preview/proxyPaths";
import { joinPath, ProjectStoreAccess, type FsLike } from "../tools/store";
import { isMadeStill, setSvgDrawer, stillPicture } from "./stillPicture";
import { SVG_MAX_BYTES } from "./svgPicture";

const DIR = "C:/proj";
const SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="100" height="50"/>';
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);

/** A disk of byte files that counts what is read. */
function disk(files: Record<string, string | Uint8Array>, size?: number) {
  const bytes = new Map<string, Uint8Array>();
  for (const [p, v] of Object.entries(files))
    bytes.set(joinPath(p), typeof v === "string" ? new TextEncoder().encode(v) : v);
  const reads: string[] = [];
  const fs: FsLike = {
    exists: async (p) => bytes.has(joinPath(p)),
    readTextFile: async () => "",
    writeTextFile: async () => undefined,
    mkdir: async () => undefined,
    readBytes: async (p) => {
      reads.push(joinPath(p));
      const b = bytes.get(joinPath(p));
      if (!b) throw new Error(`ENOENT ${p}`);
      return b;
    },
    writeBytes: async (p, b) => void bytes.set(joinPath(p), b),
    stat: async (p) => ({ isDirectory: false, size: size ?? bytes.get(joinPath(p))?.length ?? 0 }),
  };
  return { store: new ProjectStoreAccess(DIR, fs), bytes, reads };
}

const runner = { run: vi.fn(async () => ({ code: 1, stdout: "", stderr: "ffmpeg must not run" })) };
const pictureOf = (abs: string) => joinPath(DIR, "internals/cache/proxies", imageProxyName(abs));

afterEach(() => setSvgDrawer(null));

describe("the picture of an SVG", () => {
  it("is made by drawing it, never by ffmpeg, and is put where every consumer looks", async () => {
    const drawn: string[] = [];
    setSvgDrawer(async (text) => {
      drawn.push(text);
      return { png: PNG, width: 1024, height: 512 };
    });
    const { store, bytes } = disk({ "D:/Art/logo.svg": SVG });
    expect(await stillPicture(store, runner, "D:/Art/logo.svg")).toEqual({
      path: pictureOf("D:/Art/logo.svg"),
    });
    expect(bytes.get(pictureOf("D:/Art/logo.svg"))).toEqual(PNG);
    expect(drawn).toEqual([SVG]);
    expect(runner.run).not.toHaveBeenCalled();
    expect(isMadeStill("D:/Art/logo.svg")).toBe(true);
  });

  it("is drawn once for two consumers asking at once, and not again once it is there", async () => {
    let draws = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    setSvgDrawer(async () => {
      draws++;
      await gate;
      return { png: PNG, width: 1024, height: 512 };
    });
    const { store } = disk({ "D:/Art/logo.svg": SVG });
    const both = Promise.all([
      stillPicture(store, runner, "D:/Art/logo.svg"),
      stillPicture(store, runner, "D:/Art/logo.svg"),
    ]);
    release();
    const [a, b] = await both;
    expect(a).toEqual(b);
    await stillPicture(store, runner, "D:/Art/logo.svg");
    expect(draws).toBe(1);
  });

  it("says why it cannot be made, naming the file and nothing else", async () => {
    // The drawer's own refusal, in its words: a file that changed on disk after it was imported.
    const { store, bytes } = disk({ "D:/Art/logo.svg": "<svg" });
    const r = await stillPicture(store, runner, "D:/Art/logo.svg");
    expect(r).toEqual({
      error:
        "'logo.svg' can't be drawn: it is damaged or is not really an SVG picture. Use a complete copy, or save " +
        "it again from the app that made it",
    });
    expect([...bytes.keys()].filter((k) => k.includes("/proxies/"))).toEqual([]);
  });

  it("judges a file over the size limit by its size alone, so it is never read into the web view", async () => {
    const drawer = vi.fn();
    setSvgDrawer(drawer);
    const { store, reads } = disk({ "D:/Maps/world.svg": SVG }, SVG_MAX_BYTES + 1);
    const r = await stillPicture(store, runner, "D:/Maps/world.svg");
    expect(r).toEqual({
      error: "'world.svg' can't be drawn: it is 16.0 MB, and an SVG picture can be at most 16.0 MB",
    });
    expect(reads).toEqual([]);
    expect(drawer).not.toHaveBeenCalled();
  });

  it("says it could not draw it when the drawer itself fails, and leaves no picture behind", async () => {
    setSvgDrawer(async () => {
      throw new Error("the web view went away");
    });
    const { store, bytes } = disk({ "D:/Art/logo.svg": SVG });
    expect(await stillPicture(store, runner, "D:/Art/logo.svg")).toEqual({
      error: "'logo.svg' can't be drawn: it could not be drawn as a picture",
    });
    expect([...bytes.keys()].filter((k) => k.includes("/proxies/"))).toEqual([]);
  });

  it("leaves a still that is its own picture alone", async () => {
    const { store } = disk({ "D:/Art/photo.png": PNG });
    expect(await stillPicture(store, runner, "D:/Art/photo.png")).toEqual({
      path: "D:/Art/photo.png",
    });
  });
});
