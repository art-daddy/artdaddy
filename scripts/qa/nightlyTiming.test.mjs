import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

// The refresh of scripts/qa/nightlyTiming.ps1, with npm and the lanes stood in: a throwaway clone with its own
// origin, a fake npm first on PATH, no lane run. Never the real checkout, never the real registry.
const script = path.join(path.dirname(fileURLToPath(import.meta.url)), "nightlyTiming.ps1");
const windows = process.platform === "win32";

const lock = (a) => JSON.stringify({
  lockfileVersion: 3,
  packages: {
    "": {},
    "node_modules/a": { version: a },
    "node_modules/@s/b": { version: "1.0.0" },
    "node_modules/only-linux": { version: "1.0.0", optional: true, os: ["linux"] },
  },
}, null, 2);

const npmStandIn = `
import { appendFileSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
rmSync("node_modules", { recursive: true, force: true }); // what npm ci does first
// the old tree must be kept beside while npm works, not deleted
appendFileSync(process.env.STANDIN_LOG, "kept=" + existsSync("node_modules.nightly-keep/a/marker.txt") + "\\n");
const say = (lines) => { process.stderr.write(lines.join("\\n") + "\\n"); process.exit(1); };
const mode = process.env.STANDIN_MODE;
if (mode === "ok") {
  mkdirSync("node_modules/a", { recursive: true });
  writeFileSync("node_modules/a/package.json", JSON.stringify({ name: "a", version: "2.0.0" }));
  writeFileSync("node_modules/.package-lock.json", "{}");
  process.exit(0);
}
mkdirSync("node_modules/a", { recursive: true }); // what a failed install leaves behind
writeFileSync("node_modules/a/partial.txt", "x");
const failures = JSON.parse(process.env.STANDIN_LINES);
say(failures.map((l) => "npm error " + l));
`;

// A pre-push hook runs with GIT_DIR and friends set, which would point the throwaway repositories' git at the pushed one.
const cleanEnv = () => Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_")));

function git(cwd, ...args) {
  const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd, encoding: "utf8", env: cleanEnv() });
  assert.equal(r.status, 0, `git ${args.join(" ")}: ${r.stderr}`);
}

function setup() {
  const root = mkdtempSync(path.join(os.tmpdir(), "nightly-npm-"));
  const origin = path.join(root, "origin.git");
  const seed = path.join(root, "seed");
  const repo = path.join(root, "repo");
  git(root, "init", "--bare", "-b", "staging", origin);
  git(root, "clone", "-q", origin, seed);
  mkdirSync(path.join(seed, "scripts", "qa"), { recursive: true });
  cpSync(script, path.join(seed, "scripts", "qa", "nightlyTiming.ps1"));
  cpSync(path.join(path.dirname(script), "lockDifferences.mjs"), path.join(seed, "scripts", "qa", "lockDifferences.mjs"));
  // compare is the one lane step this run reaches: a verdict that follows the problems alone
  writeFileSync(path.join(seed, "scripts", "qa", "timingBudgets.mjs"), "process.exit(0);\n");
  writeFileSync(path.join(seed, ".gitignore"), "node_modules\nnode_modules.nightly-keep\nreports\n");
  writeFileSync(path.join(seed, "package-lock.json"), lock("1.0.0"));
  git(seed, "add", "-A");
  git(seed, "commit", "-q", "-m", "one");
  git(seed, "push", "-q", "origin", "HEAD:staging");
  git(root, "clone", "-q", "-b", "staging", origin, repo);
  writeFileSync(path.join(seed, "package-lock.json"), lock("2.0.0"));
  git(seed, "commit", "-q", "-am", "two: the lock changes");
  git(seed, "push", "-q", "origin", "HEAD:staging");
  // the working packages of the standing checkout
  mkdirSync(path.join(repo, "node_modules", "a"), { recursive: true });
  mkdirSync(path.join(repo, "node_modules", "@s", "b"), { recursive: true });
  writeFileSync(path.join(repo, "node_modules", "a", "package.json"), JSON.stringify({ name: "a", version: "1.0.0" }));
  writeFileSync(path.join(repo, "node_modules", "@s", "b", "package.json"), JSON.stringify({ name: "@s/b", version: "1.0.0" }));
  writeFileSync(path.join(repo, "node_modules", ".package-lock.json"), "{}");
  writeFileSync(path.join(repo, "node_modules", "a", "marker.txt"), "the old tree");
  const bin = path.join(root, "bin");
  mkdirSync(bin);
  writeFileSync(path.join(bin, "npm.mjs"), npmStandIn);
  writeFileSync(path.join(bin, "npm.cmd"), '@node "%~dp0npm.mjs" %*\r\n');
  return { root, repo, bin };
}

function refresh(mode, lines = []) {
  const { root, repo, bin } = setup();
  try {
    const run = spawnSync("powershell.exe", [
      "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", path.join(repo, "scripts", "qa", "nightlyTiming.ps1"),
      "-Refresh", "-SkipDesktop", "-SkipBrowser", "-ReportRoot", path.join(root, "reports"),
    ], {
      cwd: repo, encoding: "utf8", timeout: 180_000,
      env: { ...cleanEnv(), PATH: `${bin};${process.env.PATH}`, STANDIN_MODE: mode, STANDIN_LINES: JSON.stringify(lines), STANDIN_LOG: path.join(root, "npm.log") },
    });
    const latest = path.join(root, "reports", "latest.txt");
    const report = existsSync(latest) ? readFileSync(latest, "utf8") : "";
    const logPath = /^Log: (.+)$/m.exec(report)?.[1];
    const files = new Map();
    const walk = (dir) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else files.set(path.relative(repo, full).replaceAll("\\", "/"), readFileSync(full, "utf8"));
      }
    };
    for (const dir of ["node_modules", "node_modules.nightly-keep"]) if (existsSync(path.join(repo, dir))) walk(path.join(repo, dir));
    const keepPresent = existsSync(path.join(repo, "node_modules.nightly-keep"));
    return {
      status: run.status,
      output: `${run.stdout}${run.stderr}`,
      report,
      log: logPath && existsSync(logPath) ? readFileSync(logPath, "utf8") : "",
      npmRan: existsSync(path.join(root, "npm.log")),
      npmSaw: existsSync(path.join(root, "npm.log")) ? readFileSync(path.join(root, "npm.log"), "utf8") : "",
      // the keep folder is a folder: present when it exists at all
      has: (p) => (p === "node_modules.nightly-keep" ? keepPresent : files.has(p)),
      read: (p) => files.get(p),
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const fetchFailures = {
  "no such version in the cache (ETARGET)": ["code ETARGET", "notarget No matching version found for a@2.0.0."],
  "not in the cache (ENOTCACHED)": ["code ENOTCACHED", "request to https://registry.npmjs.org/a/-/a-2.0.0.tgz failed: cache mode is 'only-if-cached' but no cached response is available."],
  "a TLS handshake failure": ["code ERR_SSL_SSLV3_ALERT_HANDSHAKE_FAILURE", "request to https://registry.npmjs.org/@tauri-apps/plugin-fs/-/plugin-fs-2.8.0.tgz failed, reason: ssl3_read_bytes:sslv3 alert handshake failure"],
  "a request that failed with no code": ["request to https://registry.npmjs.org/a/-/a-2.0.0.tgz failed, reason: socket hang up"],
  "a 404 on a fetch": ["code E404", "404 Not Found - GET https://registry.npmjs.org/a/-/a-2.0.0.tgz"],
};

for (const [name, lines] of Object.entries(fetchFailures)) {
  test(`${name}: the old node_modules is back and the run goes on`, { skip: !windows }, () => {
    const r = refresh("fetch", lines);
    assert.ok(r.npmRan, `the stand-in npm ran: ${r.output}`);
    assert.equal(r.read("node_modules/a/marker.txt"), "the old tree");
    assert.equal(r.read("node_modules/a/package.json").includes("1.0.0"), true);
    assert.equal(r.has("node_modules/a/partial.txt"), false, "nothing of the failed install is left");
    assert.equal(r.has("node_modules.nightly-keep"), false, "the copy went back, it is not left beside");
    assert.match(r.report, /^Build: /m, `the run went on to its report: ${r.output}`);
    assert.match(r.report, /^Note: refresh: npm could not get a package .*used the previous packages/m);
    assert.doesNotMatch(r.report, /^Problem: /m);
    assert.equal(r.status, 0);
    // only the package whose version differs from the new lock, and none the lock leaves out on this platform
    assert.match(r.log, /differs from package-lock\.json: a 1\.0\.0, the lock says 2\.0\.0/);
    assert.doesNotMatch(r.log, /differs from package-lock\.json: (@s\/b|only-linux)/);
  });
}

const otherFailures = {
  "a corrupt lock (EJSONPARSE)": ["code EJSONPARSE", "Failed to parse JSON data."],
  "a package's own script": ["code 1", "command failed", "command sh -c node setup.js"],
  "a script that mentions a request to fail": ["code ELIFECYCLE", "request to https://example.com failed in a postinstall"],
};

for (const [name, lines] of Object.entries(otherFailures)) {
  test(`${name}: the refresh still fails`, { skip: !windows }, () => {
    const r = refresh("other", lines);
    assert.match(r.report, /^Problem: refresh: npm ci did not finish/m, r.output);
    assert.doesNotMatch(r.report, /^Note: /m);
    assert.equal(r.status, 1);
    assert.equal(r.has("node_modules.nightly-keep"), false);
    assert.equal(r.has("node_modules/a/partial.txt"), false);
    assert.equal(r.read("node_modules/a/marker.txt"), "the old tree");
  });
}

test("a good npm ci removes the copy and keeps the new packages", { skip: !windows }, () => {
  const r = refresh("ok");
  assert.match(r.npmSaw, /kept=true/, "the old packages were kept beside while npm installed");
  assert.equal(r.has("node_modules.nightly-keep"), false, "the copy is deleted");
  assert.match(r.read("node_modules/a/package.json"), /2\.0\.0/);
  assert.equal(r.has("node_modules/a/marker.txt"), false, "node_modules is the new install, not the old tree");
  assert.doesNotMatch(r.report, /^(Note|Problem): /m);
  assert.equal(r.status, 0, r.output);
});
