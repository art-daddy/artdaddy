// Which build of the app the desktop lanes start when they are not told (art-daddy/backlog#465, round 4 of
// art-daddy/artdaddy#142): a test build, never a release build under the shipped name, which can be the shipped app
// itself and use the installed app's folders and saved sign-in. The real wdio.conf.mjs and webdriver.mjs are copied
// into a throwaway copy of the repository's layout, beside builds made up for each case, and loaded there the way
// `wdio run` and a lane load them, in a process of their own.
//   node --test e2e/desktop/wdio.conf.test.mjs
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..", "..");
const ext = process.platform === "win32" ? ".exe" : "";
const nameIn = (file) => {
  const conf = JSON.parse(readFileSync(path.join(repo, "src-tauri", file), "utf8"));
  return `${conf.mainBinaryName || conf.productName}${ext}`;
};
const SHIPPED = nameIn("tauri.conf.json");
const DEV = nameIn("tauri.dev.conf.json");
// Inside the repository's own (git-ignored) reports folder, removed after the run.
const sandboxes = path.join(repo, "reports", "test-sandboxes");
mkdirSync(sandboxes, { recursive: true });
const made = [];
after(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

/** A copy of the repository with the two files under test, what they read, and `builds`: [profile, file, seconds old]. */
function layout(builds) {
  const dir = mkdtempSync(path.join(sandboxes, "app-binary-"));
  made.push(dir);
  for (const file of [
    "e2e/desktop/wdio.conf.mjs",
    "e2e/desktop/webdriver.mjs",
    "src-tauri/tauri.conf.json",
    "src-tauri/tauri.dev.conf.json",
    "src/brand.json",
  ]) {
    mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    cpSync(path.join(repo, file), path.join(dir, file));
  }
  const now = Date.now() / 1000;
  for (const [profile, file, age] of builds) {
    const at = path.join(dir, "src-tauri", "target", profile, file);
    mkdirSync(path.dirname(at), { recursive: true });
    writeFileSync(at, `a made-up ${profile} ${file}`);
    utimesSync(at, now - age, now - age);
  }
  return dir;
}

/** Loads `module` from the copy in a process of its own and runs `expr` on it: what it gave, or what it refused with. */
function load(dir, module, expr, env = {}) {
  const url = pathToFileURL(path.join(dir, module)).href;
  const script = `try { const m = await import(${JSON.stringify(url)}); process.stdout.write(JSON.stringify(${expr})); }
    catch (e) { process.stderr.write(String(e?.message ?? e)); process.exit(3); }`;
  const clean = { ...process.env };
  delete clean.ARTDADDY_APP_BINARY;
  delete clean.ARTDADDY_WEBVIEW2_DEBUG_PORT;
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    env: { ...clean, ...env },
    encoding: "utf8",
  });
  return {
    code: r.status,
    picked: r.status === 0 ? JSON.parse(r.stdout) : null,
    refusal: r.stderr,
  };
}
const wdioPicks = (dir, env) =>
  load(
    dir,
    "e2e/desktop/wdio.conf.mjs",
    `m.config.capabilities[0]["tauri:options"].application`,
    env,
  );
const lanePicks = (dir, env) => load(dir, "e2e/desktop/webdriver.mjs", "m.appBinary()", env);
const built = (dir, profile, file) => path.join(dir, "src-tauri", "target", profile, file);

/** It started nothing and said how to build one and how to name one; `names` is the build it left out, if any. */
const assertRefusal = (result, names) => {
  assert.notEqual(result.code, 0, `it started ${result.picked}`);
  assert.ok(
    result.refusal.includes("npx tauri build --debug --config src-tauri/tauri.dev.conf.json"),
    result.refusal,
  );
  assert.match(result.refusal, /ARTDADDY_APP_BINARY/);
  if (names)
    assert.ok(
      result.refusal.includes(names),
      `the refusal does not name ${names}: ${result.refusal}`,
    );
  else assert.doesNotMatch(result.refusal, /Not started/);
};

describe("which build `npm run e2e:desktop` (wdio.conf.mjs) starts when it is not told", () => {
  it("a newer release build under the shipped name beside an older debug build: the debug build", () => {
    // The review's case: building the release after the debug build must not make the lane start the shipped app.
    const dir = layout([
      ["debug", SHIPPED, 600],
      ["release", SHIPPED, 10],
    ]);
    assert.equal(wdioPicks(dir).picked, built(dir, "debug", SHIPPED));
  });

  it("only a release build under the shipped name: it starts nothing, says how to build or name one, and names it", () => {
    const dir = layout([["release", SHIPPED, 10]]);
    assertRefusal(wdioPicks(dir), built(dir, "release", SHIPPED));
  });

  it("nothing built: it starts nothing and says how to build or name one", () => {
    assertRefusal(wdioPicks(layout([])), null);
  });

  it("a dev bundle's build, release or debug, is a test build: the newest test build, never the newest build", () => {
    const dir = layout([
      ["debug", SHIPPED, 600],
      ["release", DEV, 60],
      ["release", SHIPPED, 10],
    ]);
    assert.equal(wdioPicks(dir).picked, built(dir, "release", DEV));
    const debugDev = layout([
      ["release", SHIPPED, 10],
      ["debug", DEV, 30],
      ["debug", SHIPPED, 600],
    ]);
    assert.equal(wdioPicks(debugDev).picked, built(debugDev, "debug", DEV));
  });

  it("ARTDADDY_APP_BINARY names the build to start, whatever is built", () => {
    const dir = layout([["release", SHIPPED, 10]]);
    const named = path.join(dir, "elsewhere", `isolated${ext}`);
    assert.equal(wdioPicks(dir, { ARTDADDY_APP_BINARY: named }).picked, named);
  });
});

describe("which build a desktop lane (webdriver.mjs appBinary) starts when it is not told", () => {
  it("only a release build under the shipped name: it starts nothing, says how to build or name one, and names it", () => {
    const dir = layout([["release", SHIPPED, 10]]);
    assertRefusal(lanePicks(dir), built(dir, "release", SHIPPED));
  });

  it("a newer release build under the shipped name beside an older debug build: the debug build", () => {
    const dir = layout([
      ["debug", SHIPPED, 600],
      ["release", SHIPPED, 10],
    ]);
    assert.equal(lanePicks(dir).picked, built(dir, "debug", SHIPPED));
  });

  it("keeps cargo's name, the process its window helpers look for: a dev bundle's build is wdio.conf.mjs's", () => {
    const dir = layout([
      ["debug", SHIPPED, 600],
      ["debug", DEV, 10],
    ]);
    assert.equal(lanePicks(dir).picked, built(dir, "debug", SHIPPED));
  });

  it("ARTDADDY_APP_BINARY names the build to start, whatever is built", () => {
    const dir = layout([["release", SHIPPED, 10]]);
    const named = path.join(dir, "elsewhere", `isolated${ext}`);
    assert.equal(lanePicks(dir, { ARTDADDY_APP_BINARY: named }).picked, named);
  });
});
