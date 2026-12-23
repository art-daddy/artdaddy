// Where a test's QA shell keeps its disk, and the checks that the paths the app makes there fit inside Windows' path
// limit (art-daddy/backlog#858).
//
// A program that does not opt in to long paths cannot open one of 260 characters or more: libass is one, so a look's
// caption file past it made ffmpeg's `ass` filter fail with "Invalid argument" and every frame of the look read as
// unreadable, while the app was fine. Under Playwright's test-results folder (each test's folder named after its title)
// a long checkout took the files there. So the disk is a short folder of the project's output (`h/<10 hex>`), a file in
// the test's own folder (`qa-home.txt`) says which one, and a test fails, with the cause, when the deepest file the app
// is known to make there would not fit, or when the app hands the desktop side a path that does not.
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

import type { TestInfo } from "@playwright/test";

import { VIRTUAL_ROOT, type QaShell } from "./qaShell";

/** The longest path a program without long-path support can open on Windows: 260 with its terminating NUL. */
export const MAX_PATH = 259;
/** How long the rig lets the deepest known file's path be: under MAX_PATH, so a file a little deeper still fits. */
export const PATH_ROOM = 250;

/** The deepest file the app is known to make under the disk (measured, art-daddy/backlog#858): the mark beside a
 *  project's proxies that says its video does not play in the page (src/preview/proxyPaths.ts), here in a project
 *  folder of 32 characters (a 25-character name, the longest a test here gives, and its tag). A look's caption scratch
 *  (src/tools/assScratch.ts) in a launch's work folder, with the longest bundled font copied in for libass, is 9
 *  characters shorter. A deeper file is caught when the app makes it (`watchPaths`). */
const DEEPEST = path.join(
  "data",
  "ArtDaddy",
  "projects",
  "x".repeat(32),
  "internals",
  "cache",
  "proxies",
  "000000000000.r4.m3.h264-1.hevc-0.webno",
);

const FIX =
  "Run from a shorter checkout or give Playwright a shorter --output folder (art-daddy/backlog#858)";

/** The folder a test's QA shell keeps its disk in: short, and one per test, project, repeat and retry. */
export function qaHome(info: TestInfo): string {
  const key = createHash("sha1").update(info.outputDir).digest("hex").slice(0, 10);
  return path.join(info.project.outputDir, "h", key);
}

/** The test's disk (`qaHome`), once it is known that the deepest file the app makes there fits. Leaves a pointer to it
 *  in the test's own folder. */
export function claimQaHome(info: TestInfo): string {
  const home = qaHome(info);
  const deepest = path.join(home, DEEPEST);
  if (deepest.length > PATH_ROOM)
    throw new Error(
      `the QA shell's disk is too deep for the files the app makes in it: ${deepest} is ${deepest.length} ` +
        `characters, over the rig's ${PATH_ROOM} (Windows cannot open one past ${MAX_PATH}). ${FIX}`,
    );
  mkdirSync(info.outputDir, { recursive: true });
  writeFileSync(path.join(info.outputDir, "qa-home.txt"), `${home}\n`);
  return home;
}

/** A JSON string that is a page path on the shell's disk. */
const PAGE_PATH = new RegExp(
  String.raw`"${VIRTUAL_ROOT.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:/(?:[^"\\]|\\.)*)?"`,
  "g",
);

/** Watch every path the page hands the desktop side (a file to write, a folder to make, a program's arguments and
 *  folder): `error()` names the ones Windows could not open, or is null. Call it after the rig's own answers are in
 *  place; a stand-in a test adds later (speech.ts, chipRig.ts) answers a few commands itself and passes the rest on. */
export function watchPaths(shell: QaShell): { error: () => Error | null } {
  const tooLong = new Set<string>();
  const handle = shell.handle.bind(shell);
  shell.handle = async (cmd: string, json: string): Promise<string> => {
    for (const [literal] of json.matchAll(PAGE_PATH)) {
      try {
        const real = shell.real(JSON.parse(literal) as string);
        if (real.length > MAX_PATH) tooLong.add(real);
      } catch {
        /* not a path on the disk: the shell refuses it itself */
      }
    }
    return handle(cmd, json);
  };
  return {
    error: () => {
      if (!tooLong.size) return null;
      const longest = [...tooLong].reduce((a, b) => (b.length > a.length ? b : a));
      return new Error(
        `the app used ${tooLong.size} path(s) on the QA shell's disk past Windows' ${MAX_PATH}-character limit, ` +
          `the longest ${longest.length} characters: ${longest}. ${FIX}`,
      );
    },
  };
}
