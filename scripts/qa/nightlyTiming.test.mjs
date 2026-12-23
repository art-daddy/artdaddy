import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

// The refresh and the package check of scripts/qa/nightlyTiming.ps1, and the verdict of its report, with npm stood in
// and no lane run: a throwaway clone with its own origin, a fake npm first on PATH, the real timingBudgets.mjs judging.
// Never the real checkout, never the real registry.
const here = path.dirname(fileURLToPath(import.meta.url));
const script = path.join(here, "nightlyTiming.ps1");
const windows = process.platform === "win32";

const lock = (a) =>
  JSON.stringify(
    {
      lockfileVersion: 3,
      packages: {
        "": {},
        "node_modules/a": { version: a },
        "node_modules/@s/b": { version: "1.0.0" },
        "node_modules/only-linux": { version: "1.0.0", optional: true, os: ["linux"] },
      },
    },
    null,
    2,
  );

// npm ci as far as the refresh can tell: it deletes node_modules, then installs what package-lock.json says for this
// platform, from its cache or, unless --offline, from the registry. STANDIN_MODE says what goes wrong.
const npmStandIn = `
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2);
rmSync("node_modules", { recursive: true, force: true }); // what npm ci does first
// the old tree must be kept beside while npm works, not deleted
appendFileSync(process.env.STANDIN_LOG, "kept=" + existsSync("node_modules.nightly-keep/a/marker.txt") + " " + args.join(" ") + "\\n");
const fail = (lines) => {
  mkdirSync("node_modules/a", { recursive: true }); // what a failed install leaves behind
  writeFileSync("node_modules/a/partial.txt", "x");
  process.stderr.write(lines.map((l) => "npm error " + l).join("\\n") + "\\n");
  process.exit(1);
};
const mode = process.env.STANDIN_MODE;
// the cache lacks a's new version and the registry has it: only --offline keeps npm from fetching it
if (mode === "cache-lacks-a" && args.includes("--offline"))
  fail(["code ENOTCACHED", "request to https://registry.npmjs.org/a/-/a-2.0.0.tgz failed: cache mode is 'only-if-cached' but no cached response is available."]);
if (mode === "ok" || mode === "cache-lacks-a") {
  const { packages } = JSON.parse(readFileSync("package-lock.json", "utf8"));
  for (const [key, meta] of Object.entries(packages)) {
    if (!key.startsWith("node_modules/") || (meta.os && !meta.os.includes("win32"))) continue;
    const name = key.slice("node_modules/".length);
    mkdirSync("node_modules/" + name, { recursive: true });
    writeFileSync("node_modules/" + name + "/package.json", JSON.stringify({ name, version: meta.version }));
  }
  writeFileSync("node_modules/.package-lock.json", "{}");
  process.exit(0);
}
fail(JSON.parse(process.env.STANDIN_LINES));
`;

// A pre-push hook runs with GIT_DIR and friends set, which would point the throwaway repositories' git at the pushed one.
const cleanEnv = () =>
  Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_")));

function git(cwd, ...args) {
  const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], {
    cwd,
    encoding: "utf8",
    env: cleanEnv(),
  });
  assert.equal(r.status, 0, `git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}

// A standing checkout at staging's first commit, with `installed` as its package a, and a second commit on staging
// whose lock says `lockAfter`.
function setup({ lockBefore, lockAfter, installed }) {
  const root = mkdtempSync(path.join(os.tmpdir(), "nightly-npm-"));
  const origin = path.join(root, "origin.git");
  const seed = path.join(root, "seed");
  const repo = path.join(root, "repo");
  git(root, "init", "--bare", "-b", "staging", origin);
  git(root, "clone", "-q", origin, seed);
  mkdirSync(path.join(seed, "scripts", "qa"), { recursive: true });
  mkdirSync(path.join(seed, "e2e", "lib"), { recursive: true });
  for (const file of ["nightlyTiming.ps1", "lockDifferences.mjs", "timingBudgets.mjs"])
    cpSync(path.join(here, file), path.join(seed, "scripts", "qa", file));
  cpSync(
    path.join(here, "..", "..", "e2e", "lib", "timing.mjs"),
    path.join(seed, "e2e", "lib", "timing.mjs"),
  );
  writeFileSync(
    path.join(seed, ".gitignore"),
    "node_modules\nnode_modules.nightly-keep\nreports\n",
  );
  writeFileSync(path.join(seed, "README.md"), "one\n");
  writeFileSync(path.join(seed, "package-lock.json"), lock(lockBefore));
  git(seed, "add", "-A");
  git(seed, "commit", "-q", "-m", "one");
  git(seed, "push", "-q", "origin", "HEAD:staging");
  git(root, "clone", "-q", "-b", "staging", origin, repo);
  writeFileSync(path.join(seed, "package-lock.json"), lock(lockAfter));
  writeFileSync(path.join(seed, "README.md"), "two\n");
  git(seed, "commit", "-q", "-am", "two");
  git(seed, "push", "-q", "origin", "HEAD:staging");
  // the working packages of the standing checkout
  mkdirSync(path.join(repo, "node_modules", "a"), { recursive: true });
  mkdirSync(path.join(repo, "node_modules", "@s", "b"), { recursive: true });
  writeFileSync(
    path.join(repo, "node_modules", "a", "package.json"),
    JSON.stringify({ name: "a", version: installed }),
  );
  writeFileSync(
    path.join(repo, "node_modules", "@s", "b", "package.json"),
    JSON.stringify({ name: "@s/b", version: "1.0.0" }),
  );
  writeFileSync(path.join(repo, "node_modules", ".package-lock.json"), "{}");
  writeFileSync(path.join(repo, "node_modules", "a", "marker.txt"), "the old tree");
  const bin = path.join(root, "bin");
  mkdirSync(bin);
  writeFileSync(path.join(bin, "npm.mjs"), npmStandIn);
  writeFileSync(path.join(bin, "npm.cmd"), '@node "%~dp0npm.mjs" %*\r\n');
  return { root, repo, bin };
}

function nightly(
  mode,
  {
    lines = [],
    refresh = true,
    lockBefore = "1.0.0",
    lockAfter = "2.0.0",
    installed = "1.0.0",
    before,
  } = {},
) {
  const { root, repo, bin } = setup({ lockBefore, lockAfter, installed });
  try {
    before?.({ root, repo });
    const headBefore = git(repo, "rev-parse", "HEAD");
    const run = spawnSync(
      "powershell.exe",
      [
        "-NoProfile",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        path.join(repo, "scripts", "qa", "nightlyTiming.ps1"),
        ...(refresh ? ["-Refresh"] : []),
        "-SkipDesktop",
        "-SkipBrowser",
        "-ReportRoot",
        path.join(root, "reports"),
      ],
      {
        cwd: repo,
        encoding: "utf8",
        timeout: 180_000,
        env: {
          ...cleanEnv(),
          PATH: `${bin};${process.env.PATH}`,
          STANDIN_MODE: mode,
          STANDIN_LINES: JSON.stringify(lines),
          STANDIN_LOG: path.join(root, "npm.log"),
        },
      },
    );
    const latest = path.join(root, "reports", "latest.txt");
    const report = existsSync(latest) ? readFileSync(latest, "utf8").replace(/\r\n/g, "\n") : "";
    const logPath = /^Log: (.+)$/m.exec(report)?.[1];
    const files = new Map();
    const walk = (dir) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else files.set(path.relative(repo, full).replaceAll("\\", "/"), readFileSync(full, "utf8"));
      }
    };
    for (const dir of ["node_modules", "node_modules.nightly-keep"])
      if (existsSync(path.join(repo, dir))) walk(path.join(repo, dir));
    const keepPresent = existsSync(path.join(repo, "node_modules.nightly-keep"));
    return {
      status: run.status,
      output: `${run.stdout}${run.stderr}`,
      report,
      lines: report.split("\n"),
      log: logPath && existsSync(logPath) ? readFileSync(logPath, "utf8") : "",
      npmRan: existsSync(path.join(root, "npm.log")),
      npmSaw: existsSync(path.join(root, "npm.log"))
        ? readFileSync(path.join(root, "npm.log"), "utf8")
        : "",
      // the keep folder is a folder: present when it exists at all
      has: (p) => (p === "node_modules.nightly-keep" ? keepPresent : files.has(p)),
      read: (p) => files.get(p),
      moved: git(repo, "rev-parse", "HEAD") !== headBefore,
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const fetchFailures = {
  "no such version in the cache (ETARGET)": [
    "code ETARGET",
    "notarget No matching version found for a@2.0.0.",
  ],
  "not in the cache (ENOTCACHED)": [
    "code ENOTCACHED",
    "request to https://registry.npmjs.org/a/-/a-2.0.0.tgz failed: cache mode is 'only-if-cached' but no cached response is available.",
  ],
  "a TLS handshake failure": [
    "code ERR_SSL_SSLV3_ALERT_HANDSHAKE_FAILURE",
    "request to https://registry.npmjs.org/@tauri-apps/plugin-fs/-/plugin-fs-2.8.0.tgz failed, reason: ssl3_read_bytes:sslv3 alert handshake failure",
  ],
  "a request that failed with no code": [
    "request to https://registry.npmjs.org/a/-/a-2.0.0.tgz failed, reason: socket hang up",
  ],
  "a 404 on a fetch": [
    "code E404",
    "404 Not Found - GET https://registry.npmjs.org/a/-/a-2.0.0.tgz",
  ],
};

for (const [name, lines] of Object.entries(fetchFailures)) {
  test(
    `${name}: the old node_modules is back, and the run times nothing and says NOT RUN with the package`,
    { skip: !windows },
    () => {
      const r = nightly("fetch", { lines });
      assert.ok(r.npmRan, `the stand-in npm ran: ${r.output}`);
      assert.equal(r.read("node_modules/a/marker.txt"), "the old tree");
      assert.match(r.read("node_modules/a/package.json"), /1\.0\.0/);
      assert.equal(
        r.has("node_modules/a/partial.txt"),
        false,
        "nothing of the failed install is left",
      );
      assert.equal(
        r.has("node_modules.nightly-keep"),
        false,
        "the copy went back, it is not left beside",
      );
      assert.match(r.lines[0], /^ArtDaddy nightly timing .*: NOT RUN$/, `${r.report}\n${r.output}`);
      assert.equal(
        r.lines[1],
        "Verdict: NOT RUN (no result: 1 package differs from package-lock.json: a)",
      );
      // only the package whose version differs from the new lock, and none the lock leaves out on this platform
      assert.match(
        r.report,
        /^ {2}NOT RUN {3}all lanes: 1 package differs from package-lock\.json: a\n {6}a 1\.0\.0, the lock says 2\.0\.0$/m,
      );
      assert.doesNotMatch(r.report, /@s\/b|only-linux/);
      assert.doesNotMatch(r.report, /^(Note|Problem): /m);
      assert.equal(r.status, 1);
    },
  );
}

const otherFailures = {
  "a corrupt lock (EJSONPARSE)": ["code EJSONPARSE", "Failed to parse JSON data."],
  "a package's own script": ["code 1", "command failed", "command sh -c node setup.js"],
  "a script that mentions a request to fail": [
    "code ELIFECYCLE",
    "request to https://example.com failed in a postinstall",
  ],
};

for (const [name, lines] of Object.entries(otherFailures)) {
  test(
    `${name}: a problem in the report, and nothing timed on the previous packages`,
    { skip: !windows },
    () => {
      const r = nightly("other", { lines });
      assert.match(
        r.report,
        /^ {2}PROBLEM {3}refresh: npm ci did not finish \(/m,
        `${r.report}\n${r.output}`,
      );
      assert.match(r.lines[0], /: NOT RUN$/);
      assert.match(r.lines[1], /^Verdict: NOT RUN \(no result: 1 package differs/);
      assert.doesNotMatch(r.report, /^Note: /m);
      assert.equal(r.status, 1);
      assert.equal(r.has("node_modules.nightly-keep"), false);
      assert.equal(r.has("node_modules/a/partial.txt"), false);
      assert.equal(r.read("node_modules/a/marker.txt"), "the old tree");
    },
  );
}

test(
  "a good npm ci removes the copy and keeps the new packages, and the run goes on",
  { skip: !windows },
  () => {
    const r = nightly("ok");
    assert.match(r.npmSaw, /kept=true/, "the old packages were kept beside while npm installed");
    assert.equal(r.has("node_modules.nightly-keep"), false, "the copy is deleted");
    assert.match(r.read("node_modules/a/package.json"), /2\.0\.0/);
    assert.equal(
      r.has("node_modules/a/marker.txt"),
      false,
      "node_modules is the new install, not the old tree",
    );
    assert.doesNotMatch(r.report, /NOT RUN|PROBLEM|^(Note|Problem): /m, r.output);
    // both lanes were skipped here, so nothing was measured
    assert.equal(r.lines[1], "Verdict: FAIL (nothing was measured)");
    assert.equal(r.status, 1, r.output);
  },
);

test(
  "a package the cache lacks and the registry has is fetched, not left out",
  { skip: !windows },
  () => {
    const r = nightly("cache-lacks-a");
    assert.ok(r.npmRan, r.output);
    assert.match(
      r.read("node_modules/a/package.json") ?? "",
      /2\.0\.0/,
      `${r.npmSaw}\n${r.report}`,
    );
    assert.doesNotMatch(r.report, /NOT RUN|PROBLEM/);
  },
);

test(
  "an unchanged lock with other packages installed (a night whose install failed): npm ci runs",
  { skip: !windows },
  () => {
    const r = nightly("ok", { lockBefore: "2.0.0" });
    assert.ok(r.npmRan, r.output);
    assert.match(r.log, /node_modules is not what package-lock\.json says: npm ci/);
    assert.match(r.read("node_modules/a/package.json"), /2\.0\.0/);
    assert.doesNotMatch(r.report, /NOT RUN|PROBLEM/);
  },
);

test(
  "an unchanged lock with its own packages installed: npm does not run",
  { skip: !windows },
  () => {
    const r = nightly("other", { lockBefore: "2.0.0", installed: "2.0.0", lines: ["code 1"] });
    assert.equal(r.npmRan, false, r.output);
    assert.ok(r.moved, "the checkout moved to the newest staging");
    assert.doesNotMatch(r.report, /NOT RUN|PROBLEM/);
  },
);

test(
  "without -Refresh, packages that differ from the lock still end the run NOT RUN",
  { skip: !windows },
  () => {
    const r = nightly("ok", { refresh: false, installed: "0.9.0" });
    assert.equal(r.npmRan, false, r.output);
    assert.match(r.lines[0], /: NOT RUN$/, r.report);
    assert.match(r.report, /^ {6}a 0\.9\.0, the lock says 1\.0\.0$/m);
  },
);

test(
  "a checkout with a changed tracked file is not the candidate: NOT RUN, not moved, with the file",
  { skip: !windows },
  () => {
    const r = nightly("ok", {
      before: ({ repo }) => writeFileSync(path.join(repo, "README.md"), "changed\n"),
    });
    assert.equal(r.npmRan, false);
    assert.equal(r.moved, false);
    assert.match(r.lines[0], /: NOT RUN$/, r.report);
    assert.match(
      r.lines[1],
      /^Verdict: NOT RUN \(no result: tracked files are changed in this checkout/,
    );
    assert.match(r.report, /^ {6}M README\.md$/m);
    assert.equal(r.status, 1);
  },
);

test(
  "an origin that cannot be reached: NOT RUN, not the checkout timed as it is",
  { skip: !windows },
  () => {
    const r = nightly("ok", {
      before: ({ root, repo }) =>
        git(repo, "remote", "set-url", "origin", path.join(root, "nowhere.git")),
    });
    assert.equal(r.npmRan, false);
    assert.equal(r.moved, false);
    assert.match(r.lines[0], /: NOT RUN$/, r.report);
    assert.match(
      r.lines[1],
      /could not be moved to the newest origin\/staging: git fetch exited \d+ \(fatal: /,
    );
    assert.equal(r.status, 1);
  },
);
