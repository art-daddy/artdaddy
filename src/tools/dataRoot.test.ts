import { beforeEach, describe, expect, it, vi } from "vitest";

import { isSafeProjectId, safeProjectDir } from "./dataRoot";

// Which data folder the page uses is the shell's answer (`data_folder`, src-tauri/src/build_profile.rs): the shipped
// app's own only in a production build of the shipped app, the test builds' folder in every other build
// (art-daddy/backlog#465). The resolvers below run for real, with the shell answering as each kind of build answers.
const APPDATA = "C:/Users/me/AppData/Roaming";

const shell = vi.hoisted(() => ({
  answer: (): unknown => undefined,
  asked: 0,
  env: {} as Record<string, string>,
}));

vi.mock("@tauri-apps/api/path", () => ({ dataDir: async () => "C:\\Users\\me\\AppData\\Roaming" }));
vi.mock("@tauri-apps/plugin-fs", () => ({
  readTextFile: async () => {
    throw new Error("no projects.json yet");
  },
}));
vi.mock("@tauri-apps/api/core", () => ({
  invoke: async (cmd: string, args?: { name?: string }) => {
    if (cmd === "get_env") return shell.env[args?.name ?? ""] ?? null;
    if (cmd === "data_folder") {
      shell.asked++;
      return shell.answer();
    }
    throw new Error(`the shell has no command ${cmd}`);
  },
}));

/** The resolvers of a page that has just started, in a shell that answers `data_folder` with `answer`. */
async function page(answer: () => unknown) {
  shell.answer = answer;
  shell.asked = 0;
  vi.resetModules();
  return import("./dataRoot");
}

/** Every place the page derives from its data root, for one project. */
async function places(answer: () => unknown) {
  const r = await page(answer);
  return [
    await r.dataRoot(),
    await r.projectsRoot(),
    await r.registryPath(),
    await r.safeProjectDir("hero_a1b2c3"),
    await r.projectDirFor("hero_a1b2c3"),
  ];
}

/** Inside the shipped app's data folder, or a folder it held before (identity.dataFolder, legacyDataFolders). */
function insideAnOwnerFolder(p: string): boolean {
  const lower = p.replace(/\\/g, "/").toLowerCase();
  return ["ArtDaddy", "Akaru"].some((f) => {
    const root = `${APPDATA}/${f}`.toLowerCase();
    return lower === root || lower.startsWith(`${root}/`);
  });
}

beforeEach(() => {
  shell.env = {};
});

describe("the data root of a production build of the shipped app", () => {
  it("is where it always was: the projects, the project list and a project's folder", async () => {
    // Written out as client staging a3b4351e resolved them, so nothing here can move an installed app's projects.
    expect(await places(() => "ArtDaddy")).toEqual([
      "C:/Users/me/AppData/Roaming/ArtDaddy",
      "C:/Users/me/AppData/Roaming/ArtDaddy/projects",
      "C:/Users/me/AppData/Roaming/ArtDaddy/projects.json",
      "C:/Users/me/AppData/Roaming/ArtDaddy/projects/hero_a1b2c3",
      "C:/Users/me/AppData/Roaming/ArtDaddy/projects/hero_a1b2c3",
    ]);
  });
});

describe("the data root of a test build (a dev build, a QA lane's build)", () => {
  it("is the test builds' folder, and nothing derived from it is inside the owner's", async () => {
    const resolved = await places(() => "ArtDaddy-test");
    expect(resolved).toEqual([
      "C:/Users/me/AppData/Roaming/ArtDaddy-test",
      "C:/Users/me/AppData/Roaming/ArtDaddy-test/projects",
      "C:/Users/me/AppData/Roaming/ArtDaddy-test/projects.json",
      "C:/Users/me/AppData/Roaming/ArtDaddy-test/projects/hero_a1b2c3",
      "C:/Users/me/AppData/Roaming/ArtDaddy-test/projects/hero_a1b2c3",
    ]);
    for (const p of resolved) expect(insideAnOwnerFolder(p), p).toBe(false);
  });

  it("never falls back to the owner's folder when the shell does not say which folder", async () => {
    // An older shell without the command, a failed bridge, an answer that is not a folder name: each is an error the
    // page reports, never a guess, and the guess it must never make is the shipped app's folder.
    const silent: Array<[string, () => unknown]> = [
      ["no such command", () => Promise.reject(new Error("command data_folder not found"))],
      ["nothing", () => null],
      ["undefined", () => undefined],
      ["an empty name", () => ""],
      ["a number", () => 7],
      ["a path up", () => ".."],
      ["a path through the owner's", () => "ArtDaddy/../ArtDaddy-test"],
      ["a path up and over", () => "../ArtDaddy"],
      ["a drive path", () => "C:\\Users\\me\\AppData\\Roaming\\ArtDaddy"],
      ["a backslash path", () => "ArtDaddy\\projects"],
      ["a name ending in a dot", () => "ArtDaddy."],
    ];
    for (const [what, answer] of silent) {
      const r = await page(answer);
      for (const resolve of [r.dataRoot, r.projectsRoot, r.registryPath]) {
        const outcome = await resolve().then(
          (p) => `resolved ${p}`,
          (e: Error) => e.message,
        );
        expect(outcome, what).toMatch(/could not locate the app data folder/);
      }
      await expect(r.projectDirFor("hero_a1b2c3"), what).rejects.toThrow(
        /could not locate the app data folder/,
      );
    }
  });

  it("asks the shell once per page, and again after an answer it could not use", async () => {
    let answers = 0;
    const r = await page(() => (answers++ === 0 ? null : "ArtDaddy-test"));
    await expect(r.dataRoot()).rejects.toThrow(/no usable data folder/);
    expect(await r.dataRoot()).toBe("C:/Users/me/AppData/Roaming/ArtDaddy-test");
    expect(await r.projectsRoot()).toBe("C:/Users/me/AppData/Roaming/ArtDaddy-test/projects");
    expect(shell.asked).toBe(2);
  });
});

describe("a harness's own data root (the exporter and telemetry QA pages)", () => {
  it("still wins over the shell's folder, as the pages that inject it rely on", async () => {
    shell.env = { ARTDADDY_DATA_DIR: "D:/qa/run-1", ARTDADDY_PROJECTS_DIR: "D:/qa/run-1/projects" };
    const r = await page(() => "ArtDaddy-test");
    expect(await r.dataRoot()).toBe("D:/qa/run-1");
    expect(await r.projectsRoot()).toBe("D:/qa/run-1/projects");
    expect(await r.registryPath()).toBe("D:/qa/run-1/projects.json");
  });
});

describe("isSafeProjectId", () => {
  it("accepts a strict lowercase-ascii slug (the generated id form)", () => {
    for (const ok of ["p1", "my_video_a3f9c2", "project_000000", "a", "con_1a2b3c"])
      expect(isSafeProjectId(ok)).toBe(true);
  });
  it("rejects separators, dot segments, empties, and non-strings", () => {
    for (const bad of ["", ".", "..", "a/b", "a\\b", "../evil", "/abs", "x/"])
      expect(isSafeProjectId(bad)).toBe(false);
    for (const bad of [null, undefined, 42, {}])
      expect(isSafeProjectId(bad as unknown)).toBe(false);
  });
  it("rejects non-slug shapes: uppercase, hyphen, unicode, space, trailing dot, over-long (RF9)", () => {
    for (const bad of ["Proj-123", "my-proj", "caf\u00e9", "good.", "good ", "...", "a".repeat(65)])
      expect(isSafeProjectId(bad)).toBe(false);
  });
  it("rejects Windows reserved device names (RF9)", () => {
    for (const bad of ["nul", "con", "aux", "prn", "com1", "lpt9", "NUL", "Com3"])
      expect(isSafeProjectId(bad)).toBe(false);
  });
});

describe("safeProjectDir", () => {
  it("throws on any unsafe id before touching the filesystem", async () => {
    for (const bad of ["..", "../evil", "a/b", ""]) {
      await expect(safeProjectDir(bad)).rejects.toThrow(/unsafe project id/);
    }
  });
});
