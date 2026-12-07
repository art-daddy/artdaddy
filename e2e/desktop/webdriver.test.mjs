// The lanes find the app's data through one helper (webdriver.mjs), and its guard stops a lane before it touches the
// shipped app's data folder, the owner's projects (art-daddy/backlog#465). Both ways: what the owner's is refused
// however it is written, and the test builds' folder, which is where every lane's app keeps its projects, is not.
//
//   node --test e2e/desktop/webdriver.test.mjs
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, afterEach, beforeEach, describe, it } from "node:test";

import * as wd from "./webdriver.mjs";

const identity = JSON.parse(
  readFileSync(new URL("../../src/brand.json", import.meta.url), "utf8"),
).identity;
const SHIPPED = identity.dataFolder;
const LEGACY = identity.legacyDataFolders;
const caseless = process.platform !== "linux";

/** The OS data folder of a user whose home is `home`, as Tauri's dataDir() finds it. */
function dataBaseOf(home) {
  if (process.platform === "win32") return path.join(home, "AppData", "Roaming");
  if (process.platform === "darwin") return path.join(home, "Library", "Application Support");
  return path.join(home, ".local", "share");
}

const ENV = ["APPDATA", "HOME", "XDG_DATA_HOME"];
const saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));

/** Points this process's environment at `home`, as a person whose home it is would have it. */
function liveIn(home) {
  if (process.platform === "win32") process.env.APPDATA = dataBaseOf(home);
  else process.env.HOME = home;
  if (process.platform === "linux") process.env.XDG_DATA_HOME = dataBaseOf(home);
}

function restore() {
  for (const k of ENV) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
}

/** Inside `folder` or `folder` itself, as plain strings: the property under test, written without the helper. */
function inside(p, folder) {
  const fold = (s) => {
    const r = path.resolve(s);
    return caseless ? r.toLowerCase() : r;
  };
  const rel = path.relative(fold(folder), fold(p));
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

const homes = [];
function newHome() {
  const home = mkdtempSync(path.join(os.tmpdir(), "artdaddy-webdriver-home-"));
  homes.push(home);
  return home;
}

after(() => {
  restore();
  for (const home of homes) rmSync(home, { recursive: true, force: true });
});

describe("where a lane's app keeps its projects", () => {
  afterEach(restore);

  it("is the test builds' folder, beside the owner's and never in it", () => {
    const home = newHome();
    liveIn(home);
    const base = dataBaseOf(home);
    assert.equal(wd.projectsRoot(), path.join(base, identity.testDataFolder, "projects"));
    for (const owner of [SHIPPED, ...LEGACY]) {
      assert.equal(
        inside(wd.projectsRoot(), path.join(base, owner)),
        false,
        `projectsRoot() is inside ${owner}`,
      );
      assert.equal(
        inside(path.join(base, owner), wd.projectsRoot()),
        false,
        `projectsRoot() holds ${owner}`,
      );
    }
  });

  it("is not the owner's on this PC either", () => {
    // The real environment: computed only, nothing read or written there.
    restore();
    const owner = path.join(dataBaseOf(os.userInfo().homedir), SHIPPED);
    assert.equal(
      inside(wd.projectsRoot(), owner),
      false,
      `${wd.projectsRoot()} is inside ${owner}`,
    );
    assert.equal(inside(path.dirname(wd.projectsRoot()), owner), false);
  });

  it("is the folder named in brand.json, the one the app's shell names (build_profile.rs)", () => {
    const rust = readFileSync(
      new URL("../../src-tauri/src/build_profile.rs", import.meta.url),
      "utf8",
    );
    assert.ok(rust.includes(`pub const TEST_DATA_FOLDER: &str = "${identity.testDataFolder}";`));
    const home = newHome();
    liveIn(home);
    assert.equal(wd.testDataRoot(), path.join(dataBaseOf(home), identity.testDataFolder));
  });
});

describe("the guard on the owner's data folder", () => {
  let home;
  let base;
  beforeEach(() => {
    home = newHome();
    liveIn(home);
    base = dataBaseOf(home);
  });
  afterEach(restore);

  it("refuses the owner's folder, anything in it and anything holding it, however the path is written", () => {
    mkdirSync(path.join(base, SHIPPED, "projects"), { recursive: true });
    mkdirSync(path.join(base, identity.testDataFolder), { recursive: true });
    // A link inside the test builds' folder that leads into the owner's.
    const link = path.join(base, identity.testDataFolder, "linked");
    symlinkSync(path.join(base, SHIPPED), link, process.platform === "win32" ? "junction" : "dir");
    const refused = [
      path.join(base, SHIPPED),
      path.join(base, SHIPPED) + path.sep,
      path.join(base, SHIPPED, "projects.json"),
      path.join(base, SHIPPED, "projects", "hero_a1b2c3", "internals", "timeline.json"),
      path.join(base, SHIPPED, "models", "ggml-small.bin"),
      path.join(base, identity.testDataFolder, "..", SHIPPED, "projects"),
      path.join(link, "projects"),
      ...LEGACY.map((old) => path.join(base, old, "projects")),
      base,
      home,
      // The account's own folder, wherever the environment points.
      path.join(dataBaseOf(os.userInfo().homedir), SHIPPED, "projects"),
      ...(caseless
        ? [
            path.join(base, SHIPPED.toUpperCase(), "PROJECTS"),
            path.join(base, SHIPPED.toLowerCase()),
          ]
        : []),
    ];
    for (const p of refused)
      assert.throws(() => wd.refuseOwnerData(p), /refused: .*art-daddy\/backlog#465/, p);
  });

  it("lets through the test builds' folder and every other place, near names included", () => {
    const allowed = [
      wd.testDataRoot(),
      wd.projectsRoot(),
      path.join(wd.projectsRoot(), "sweep_qa_a1b2c3", "internals", "timeline.json"),
      path.join(path.dirname(wd.projectsRoot()), "projects.json"),
      path.join(base, `${SHIPPED}Other`),
      path.join(base, `${SHIPPED} QA`),
      path.join(base, "SomeOtherApp", SHIPPED),
      path.join(os.tmpdir(), "artdaddy-lane-run"),
    ];
    for (const p of allowed) assert.equal(wd.refuseOwnerData(p), p);
  });
});

describe("a lane that runs a production build (the release candidate)", () => {
  afterEach(restore);

  it("gets the shipped app's projects folder only in a throwaway home under the temp folder", () => {
    const home = newHome();
    liveIn(home);
    assert.equal(wd.productionProjectsRoot(), path.join(dataBaseOf(home), SHIPPED, "projects"));
  });

  it("is refused it anywhere else, where it is the owner's", () => {
    restore();
    assert.throws(() => wd.productionProjectsRoot(), /refused: a production build's projects/);
    liveIn(path.join(wd.root, "e2e", "desktop", "no-such-home"));
    assert.throws(() => wd.productionProjectsRoot(), /refused: a production build's projects/);
  });
});
