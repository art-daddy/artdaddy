// Who can get hold of a lighter copy of a video (lighterCopy.ts, art-daddy/backlog#335). It is a picture for the
// compositor on screen; an export, a look the assistant takes, the words, the sound and the media window read the
// original. tools/lighterCopyDoors.test.ts shows that no process can be given one; this shows that nothing else in the
// app is handed one, so a new reader fails here and has to be thought about.
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

import { beforeAll, describe, expect, it } from "vitest";

import { HANG_TIMEOUT_MS, readAhead } from "../test/busyPc";

const root = path.join(__dirname, "..");

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory())
      return name === "__fixtures__" || full === path.join(root, "test") ? [] : sources(full);
    return /\.(ts|tsx)$/.test(name) && !/\.(test|e2e)\.tsx?$/.test(name) ? [full] : [];
  });
}
const rel = (file: string): string => path.relative(root, file).replace(/\\/g, "/");
/** The file without its comments, which may name anything. */
const code = (text: string): string =>
  text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|\s)\/\/.*$/gm, "$1");

/** Each name that leads to a copy, and the files that may use it. */
const HOLDERS: Record<string, readonly string[]> = {
  // An address the web view can show: asked for by the preview's client, for its compositor.
  resolveLighterPicture: ["preview/previewClient.ts", "preview/resolve.ts"],
  // Where a copy lies on disk: known to what makes one and to what turns it into that address.
  finishedLighterCopy: ["preview/lighterCopy.ts", "preview/lighterMaker.ts", "preview/resolve.ts"],
  lighterRel: ["preview/lighterCopy.ts", "preview/lighterMaker.ts"],
  // The folder they are in.
  lighterCopies: ["preview/lighterCopy.ts", "preview/lighterMaker.ts", "tools/store.ts"],
  lighterCacheFor: ["tools/appCache.ts", "tools/store.ts"],
  lighterDir: ["tools/appCache.ts", "tools/store.ts", "tools/tauri.ts"],
  appLighterRoot: ["tools/dataRoot.ts", "tools/tauri.ts"],
};

describe("a lighter copy is handed to the compositor and to nobody else", () => {
  let files: string[] = [];
  let read = (file: string): string => readFileSync(file, "utf8");
  beforeAll(async () => {
    files = sources(root);
    read = await readAhead(files);
  }, HANG_TIMEOUT_MS);

  it.each(Object.entries(HOLDERS))("%s is used where it may be", (name, allowed) => {
    const users = files.filter((file) => new RegExp(`\\b${name}\\b`).test(code(read(file))));
    expect(users.map(rel).sort()).toEqual([...allowed].sort());
  });
});
