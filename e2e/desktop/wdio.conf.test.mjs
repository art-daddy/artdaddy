// Which build of the app the desktop lanes start when they are not told (art-daddy/backlog#465, rounds 4 and 5 of
// art-daddy/artdaddy#142): a verified test build, never the shipped app. A candidate is followed through every
// junction and symbolic link and judged by where it really is and by the identity compiled into it, never by its
// name: renaming or linking the shipped app does not make it a test build.
//
// The real wdio.conf.mjs and webdriver.mjs are copied into a throwaway copy of the repository's layout, beside builds
// made up for each case, and loaded there the way `wdio run` and a lane load them, in a process of their own. A made-up
// build is a real Windows executable (a copy of hostname.exe) whose version resource names the product, as
// tauri-build names it from the config's `productName`: the shipped app's (`artdaddy`), the dev overlay's
// (`artdaddy-dev`) or a QA lane's (`artdaddy-qa-timing`). The identity is read from version resources, so this runs on
// Windows, where the lanes run.
//   node --test e2e/desktop/wdio.conf.test.mjs
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  cpSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

// The timed lanes' build (CI's desktop job, the nightly run) must be one the pickers start unasked.
import { PRODUCT_NAME as QA_PRODUCT } from "./timing/identity.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..", "..");
const windows = process.platform === "win32";
const skip = windows
  ? false
  : "compiled identities are read from Windows version resources; the lanes run on Windows";
const ext = windows ? ".exe" : "";
const nameIn = (file) => {
  const conf = JSON.parse(readFileSync(path.join(repo, "src-tauri", file), "utf8"));
  return `${conf.mainBinaryName || conf.productName}${ext}`;
};
const SHIPPED = nameIn("tauri.conf.json");
const DEV = nameIn("tauri.dev.conf.json");
const SHIPPED_PRODUCT = "artdaddy";
const DEV_PRODUCT = "artdaddy-dev";

// Inside the repository's own (git-ignored) reports folder, removed after the run.
const sandboxes = path.join(repo, "reports", "test-sandboxes");
mkdirSync(sandboxes, { recursive: true });
const made = [];
after(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

/** A real Windows executable whose version resource names `product` (null: a file that is no executable at all). The
 *  ProductName string of a copy of hostname.exe is overwritten in place, padded with NULs, which Windows reads as is. */
function executable(product) {
  if (product === null) return Buffer.from("not an executable");
  const buf = readFileSync(
    path.join(process.env.windir ?? "C:\\Windows", "System32", "hostname.exe"),
  );
  const key = Buffer.from("ProductName\0", "utf16le");
  const at = buf.indexOf(key);
  assert.ok(at > 6, "hostname.exe carries no ProductName");
  const start = at - 6; // wLength, wValueLength, wType, then the key
  const chars = buf.readUInt16LE(start + 2);
  const value = ((start + 6 + key.length + 3) & ~3) >>> 0; // the value starts on a 32-bit boundary
  const name = Buffer.from(`${product}\0`, "utf16le");
  assert.ok(name.length <= chars * 2, `"${product}" is longer than the room for it`);
  buf.fill(0, value, value + chars * 2);
  name.copy(buf, value);
  return buf;
}

/** What Windows reads as the product name of `file` (to check a made-up build is what the case says it is). */
const productNameOf = (file) =>
  spawnSync(
    "powershell",
    [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      `[Diagnostics.FileVersionInfo]::GetVersionInfo('${file.replace(/'/g, "''")}').ProductName`,
    ],
    { encoding: "utf8" },
  ).stdout.trim();

/** A copy of the repository with the two files under test and what they read, and a folder for builds. */
function layout() {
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
  return dir;
}

/** Writes a made-up build at `dir/<rel>`, `age` seconds old, whose compiled product name is `product`. */
function build(dir, rel, product, age = 60) {
  const at = path.join(dir, rel);
  mkdirSync(path.dirname(at), { recursive: true });
  writeFileSync(at, executable(product));
  const t = Date.now() / 1000 - age;
  utimesSync(at, t, t);
  return at;
}
const target = (dir, ...rest) => path.join(dir, "src-tauri", "target", ...rest);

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
const same = (a, b) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();

/** It started nothing, said how to build one and how to name one, and named each build it left out. */
function assertRefused(result, ...leftOut) {
  assert.notEqual(result.code, 0, `it started ${result.picked}`);
  assert.ok(
    result.refusal.includes("npx tauri build --debug --config src-tauri/tauri.dev.conf.json"),
    result.refusal,
  );
  assert.match(result.refusal, /ARTDADDY_APP_BINARY/);
  for (const name of leftOut)
    assert.ok(
      result.refusal.includes(name),
      `the refusal does not name ${name}: ${result.refusal}`,
    );
}
const assertStarted = (result, file) => {
  assert.equal(result.code, 0, result.refusal);
  assert.ok(same(result.picked, file), `started ${result.picked}, not ${file}`);
};

describe("the made-up builds are what each case says", { skip }, () => {
  it("Windows reads the product name each one was given, and none from a file that is no executable", () => {
    const dir = layout();
    for (const product of [SHIPPED_PRODUCT, DEV_PRODUCT, QA_PRODUCT])
      assert.equal(productNameOf(build(dir, `p/${product}${ext}`, product)), product);
    assert.equal(productNameOf(build(dir, `p/none${ext}`, null)), "");
  });
});

describe(
  "which build `npm run e2e:desktop` (wdio.conf.mjs) starts when it is not told",
  { skip },
  () => {
    it("a dev build (`tauri dev --config` the dev overlay): that build", () => {
      const dir = layout();
      const dev = build(dir, `src-tauri/target/debug/${SHIPPED}`, DEV_PRODUCT);
      assertStarted(wdioPicks(dir), dev);
    });

    it("a QA lane's build: that build", () => {
      const dir = layout();
      const qa = build(dir, `src-tauri/target/debug/${SHIPPED}`, QA_PRODUCT);
      assertStarted(wdioPicks(dir), qa);
    });

    it("the newest verified test build, a dev bundle's included, never a newer shipped one", () => {
      const dir = layout();
      build(dir, `src-tauri/target/debug/${SHIPPED}`, QA_PRODUCT, 600);
      const bundle = build(dir, `src-tauri/target/release/${DEV}`, DEV_PRODUCT, 60);
      build(dir, `src-tauri/target/release/${SHIPPED}`, SHIPPED_PRODUCT, 10);
      assertStarted(wdioPicks(dir), bundle);
    });

    it("a newer release build under the shipped name beside an older debug test build: the debug build", () => {
      const dir = layout();
      const dev = build(dir, `src-tauri/target/debug/${SHIPPED}`, DEV_PRODUCT, 600);
      build(dir, `src-tauri/target/release/${SHIPPED}`, SHIPPED_PRODUCT, 10);
      assertStarted(wdioPicks(dir), dev);
    });

    it("the debug folder is a junction to the release folder: the shipped build behind it is not started", () => {
      const dir = layout();
      const shipped = build(dir, `src-tauri/target/release/${SHIPPED}`, SHIPPED_PRODUCT);
      symlinkSync(target(dir, "release"), target(dir, "debug"), "junction");
      assertRefused(wdioPicks(dir), target(dir, "debug", SHIPPED), shipped);
    });

    it("the debug folder is a junction into an installed app's folder: its exe is not started", () => {
      const dir = layout();
      const installed = build(dir, `installed/artdaddy/${SHIPPED}`, SHIPPED_PRODUCT);
      mkdirSync(target(dir), { recursive: true });
      symlinkSync(path.dirname(installed), target(dir, "debug"), "junction");
      assertRefused(wdioPicks(dir), target(dir, "debug", SHIPPED), `"${SHIPPED_PRODUCT}"`);
    });

    it("the debug-named exe is a symbolic link to the shipped exe: not started", (t) => {
      const dir = layout();
      const installed = build(dir, `installed/artdaddy/${SHIPPED}`, SHIPPED_PRODUCT);
      mkdirSync(target(dir, "debug"), { recursive: true });
      try {
        symlinkSync(installed, target(dir, "debug", SHIPPED), "file");
      } catch (e) {
        if (e.code === "EPERM")
          return t.skip(
            "this Windows makes file symbolic links only with Developer Mode or as admin",
          );
        throw e;
      }
      assertRefused(wdioPicks(dir), target(dir, "debug", SHIPPED), `"${SHIPPED_PRODUCT}"`);
    });

    it("the debug-named exe is a hard link to the shipped exe (no link to follow): not started", () => {
      const dir = layout();
      const installed = build(dir, `installed/artdaddy/${SHIPPED}`, SHIPPED_PRODUCT);
      mkdirSync(target(dir, "debug"), { recursive: true });
      linkSync(installed, target(dir, "debug", SHIPPED));
      assertRefused(wdioPicks(dir), target(dir, "debug", SHIPPED), `"${SHIPPED_PRODUCT}"`);
    });

    it("a shipped exe renamed to the dev overlay's name: not started", () => {
      const dir = layout();
      build(dir, `src-tauri/target/release/${DEV}`, SHIPPED_PRODUCT);
      build(dir, `src-tauri/target/debug/${DEV}`, SHIPPED_PRODUCT);
      assertRefused(
        wdioPicks(dir),
        target(dir, "release", DEV),
        target(dir, "debug", DEV),
        `"${SHIPPED_PRODUCT}"`,
      );
    });

    it("a debug build of the shipped config (`tauri dev` without the overlay): not started, it cannot be told from the shipped app", () => {
      const dir = layout();
      build(dir, `src-tauri/target/debug/${SHIPPED}`, SHIPPED_PRODUCT);
      assertRefused(wdioPicks(dir), target(dir, "debug", SHIPPED), `"${SHIPPED_PRODUCT}"`);
    });

    it("a file that carries no compiled identity: not started", () => {
      const dir = layout();
      build(dir, `src-tauri/target/debug/${SHIPPED}`, null);
      assertRefused(wdioPicks(dir), target(dir, "debug", SHIPPED), "no compiled identity");
    });

    it("only a release build under the shipped name, or nothing built: nothing is started", () => {
      const dir = layout();
      build(dir, `src-tauri/target/release/${SHIPPED}`, SHIPPED_PRODUCT);
      assertRefused(wdioPicks(dir), target(dir, "release", SHIPPED));
      assertRefused(wdioPicks(layout()));
    });

    it("ARTDADDY_APP_BINARY names the build to start, whatever is built", () => {
      const dir = layout();
      build(dir, `src-tauri/target/release/${SHIPPED}`, SHIPPED_PRODUCT);
      const named = path.join(dir, "elsewhere", `isolated${ext}`);
      assert.equal(wdioPicks(dir, { ARTDADDY_APP_BINARY: named }).picked, named);
    });
  },
);

describe(
  "which build a desktop lane (webdriver.mjs appBinary) starts when it is not told",
  { skip },
  () => {
    it("a QA lane's or a dev build under cargo's name: that build", () => {
      const dir = layout();
      const qa = build(dir, `src-tauri/target/debug/${SHIPPED}`, QA_PRODUCT);
      assertStarted(lanePicks(dir), qa);
    });

    it("keeps cargo's name, the process its window helpers look for: a dev bundle's build is wdio.conf.mjs's", () => {
      const dir = layout();
      const dev = build(dir, `src-tauri/target/debug/${SHIPPED}`, DEV_PRODUCT, 600);
      build(dir, `src-tauri/target/debug/${DEV}`, DEV_PRODUCT, 10);
      assertStarted(lanePicks(dir), dev);
    });

    it("the debug folder is a junction to the release folder, or the exe a hard link to the shipped one: not started", () => {
      const junction = layout();
      build(junction, `src-tauri/target/release/${SHIPPED}`, SHIPPED_PRODUCT);
      symlinkSync(target(junction, "release"), target(junction, "debug"), "junction");
      assertRefused(lanePicks(junction), target(junction, "debug", SHIPPED));
      const hard = layout();
      const installed = build(hard, `installed/artdaddy/${SHIPPED}`, SHIPPED_PRODUCT);
      mkdirSync(target(hard, "debug"), { recursive: true });
      linkSync(installed, target(hard, "debug", SHIPPED));
      assertRefused(lanePicks(hard), target(hard, "debug", SHIPPED), `"${SHIPPED_PRODUCT}"`);
    });

    it("a debug build of the shipped config, or only a release build under the shipped name: nothing is started", () => {
      const debug = layout();
      build(debug, `src-tauri/target/debug/${SHIPPED}`, SHIPPED_PRODUCT);
      assertRefused(lanePicks(debug), `"${SHIPPED_PRODUCT}"`);
      const release = layout();
      build(release, `src-tauri/target/release/${SHIPPED}`, SHIPPED_PRODUCT);
      assertRefused(lanePicks(release), target(release, "release", SHIPPED));
    });

    it("ARTDADDY_APP_BINARY names the build to start, whatever is built", () => {
      const dir = layout();
      build(dir, `src-tauri/target/release/${SHIPPED}`, SHIPPED_PRODUCT);
      const named = path.join(dir, "elsewhere", `isolated${ext}`);
      assert.equal(lanePicks(dir, { ARTDADDY_APP_BINARY: named }).picked, named);
    });
  },
);
