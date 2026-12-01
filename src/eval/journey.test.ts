// The import stand-in every eval surface shares (journey.ts) must answer a file of a type the app does not take the way the
// app does. It used to take any file, so a case about a camera's raw file measured the rig: the agent "imported" what the
// app refuses (art-daddy/backlog#269). Its reply is held to the real tool's, word for word.
import { describe, expect, it } from "vitest";

import { unsupportedMediaMessage } from "../media/formats";
import type { ClientToolContext } from "../tools/context";
import { importMediaTool } from "../tools/import";
import { ClientToolRegistry } from "../tools/registry";
import { ProjectStoreAccess, type FsLike } from "../tools/store";
import { registerJourneyStubs } from "./journey";

/** The real import_media, over a disk that holds only the file at `file`. */
function realImport(args: Record<string, unknown>, file: string) {
  const slash = (p: string) => p.replace(/\\/g, "/");
  const fs = {
    exists: async (p: string) => slash(p) === slash(file),
    readTextFile: async () => {
      throw new Error("ENOENT");
    },
    writeTextFile: async () => {},
    mkdir: async () => {},
  } satisfies FsLike;
  const ctx = { store: new ProjectStoreAccess("C:/projects/eval", fs) } as ClientToolContext;
  return importMediaTool(args, ctx);
}

/** The journey stand-in, as a run calls it. */
function standIn(args: Record<string, unknown>) {
  const registry = new ClientToolRegistry();
  registerJourneyStubs(registry, { imported: [], exports: [] });
  return registry.run("import_media", args);
}

describe("the import stand-in refuses what the app refuses, in its words", () => {
  it.each([
    ["E:\\Card\\A001_C002.braw", "A001_C002.braw"],
    ["E:/Card/A001_C002_0101AB.R3D", "A001_C002_0101AB.R3D"],
    ["D:/Tapes/tape.mts", "tape.mts"],
    ["D:/Docs/shot list.pdf", "shot list.pdf"],
  ])("a linked %s", async (path, filename) => {
    const args = { source: { path } };
    const real = await realImport(args, path);
    expect(real).toEqual({ ok: false, error: unsupportedMediaMessage(filename) });
    expect(await standIn(args)).toEqual(real);
  });

  it("a link to a file of such a type, named by the link's own path", async () => {
    expect(await standIn({ source: { url: "https://example.com/rushes/A001.braw?dl=1" } })).toEqual(
      { ok: false, error: unsupportedMediaMessage("A001.braw") },
    );
  });

  it("still takes a file the app takes, and a raw file filed under a name the app takes, as the app does", async () => {
    for (const args of [
      { source: { path: "E:/Card/wide.mov" } },
      { source: { path: "E:/Card/A001_C002.braw" }, name: "A001_C002.mp4" },
    ])
      expect(await standIn(args), JSON.stringify(args)).toMatchObject({ ok: true, kind: "video" });
  });
});
