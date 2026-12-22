/**
 * Which pushes run the whole local gate. A push of main runs all of it (build + vitest, the Node exporter QA controls,
 * cargo test, the real-ffmpeg goldens and the server's tool-contract test); any other push runs a quick check (the
 * spend check, prettier and the type check on what changed, and the tests of the changed files, each under the runner
 * that owns it), because CI runs the suite on the pull request. The real hook runs in a real POSIX shell against a
 * sandbox git repository, with stand-ins for npm, npx, node, cargo, ffmpeg, ffprobe and python that write down the
 * command they were given and do nothing else, except one: `npx vitest list`, the hook's question to vitest about which
 * test files are its own, goes to the real vitest with this repository's real vitest.config.ts, rooted in the sandbox.
 * So the routing is checked against the config that decides it, not against a copy of the rule. What is asserted is
 * what the push ran, and whether it was stopped. And a push lands only when the hook passes, even when nobody reads its
 * output any more or its shell is sent a signal: those tests go through a real `git push` into a bare repository and
 * read what the remote holds afterwards.
 */
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

const HOOK = resolve(process.cwd(), ".githooks", "pre-push");
const VITEST_BIN = resolve(process.cwd(), "node_modules", "vitest", "vitest.mjs");
const VITEST_CONFIG = resolve(process.cwd(), "vitest.config.ts");
const ZEROS = "0".repeat(40);
const SLOW = 120_000;
const STAND_INS = ["npm", "npx", "node", "cargo", "ffmpeg", "ffprobe", "python", "python3"];
// What only the whole gate runs.
const WHOLE_GATE = [
  "npm run build",
  "npm test",
  "node --test scripts/qa/exporterPromiseReport.test.mjs scripts/qa/exporterSources.test.mjs scripts/qa/exporterLinuxMemory.test.mjs scripts/qa/exporterQualification.test.mjs",
  "cargo test",
  "npm run smoke",
  "python tests/pytest_without_spend_keys.py tests/unit/turn/tools/test_client_bundle.py -q",
];

const posix = (path: string): string => path.replace(/\\/g, "/");

function which(command: string): string | null {
  const found = spawnSync(process.platform === "win32" ? "where" : "which", [command], {
    encoding: "utf8",
  });
  return found.status === 0 ? (found.stdout.split(/\r?\n/)[0]?.trim() ?? null) || null : null;
}

function posixShell(): string | null {
  const sh = which("sh");
  if (sh) {
    // Git for Windows' bin\sh.exe (the sh on PATH on GitHub's Windows runners) is a launcher: it starts usr\bin\sh.exe
    // with Git's own folders ahead of the PATH it is given, and mingw64\bin's real git then beats a stand-in git.
    const beside = join(dirname(dirname(sh)), "usr", "bin", "sh.exe");
    return process.platform === "win32" && existsSync(beside) ? beside : sh;
  }
  const git = which("git");
  if (!git) return null;
  const gitRoot = dirname(dirname(git));
  return (
    [join(gitRoot, "usr", "bin", "sh.exe"), join(gitRoot, "bin", "sh.exe")].find((candidate) =>
      existsSync(candidate),
    ) ?? null
  );
}

const SHELL = posixShell();

// Writes "<name>\t<arguments>\t<ARTDADDY_SPEND_KEYS or unset>" and fails when the call matches HOOK_TEST_FAIL. A call that
// matches HOOK_TEST_WAIT first sends HOOK_TEST_SIGNAL, if set, to its parent (the hook's own shell), then waits until the
// test releases it and exits with HOOK_TEST_EXIT. The npx stand-in hands `vitest list` to the real vitest, with the real
// config and the sandbox as its root.
const standIn = (name: string): string => `#!/bin/sh
printf '%s\\t%s\\t%s\\n' "${name}" "$*" "\${ARTDADDY_SPEND_KEYS-unset}" >> "$HOOK_TEST_LOG"
if [ -n "$HOOK_TEST_FAIL" ]; then
  case "${name} $*" in
    $HOOK_TEST_FAIL) exit 1 ;;
  esac
fi
if [ -n "$HOOK_TEST_WAIT" ]; then
  case "${name} $*" in
    $HOOK_TEST_WAIT)
      if [ -n "$HOOK_TEST_SIGNAL" ]; then
        kill -s "$HOOK_TEST_SIGNAL" "$PPID"
      fi
      : > "$HOOK_TEST_BOX/started"
      waited=0
      while [ ! -f "$HOOK_TEST_BOX/release" ] && [ "$waited" -lt 1200 ]; do
        sleep 0.1
        waited=$((waited + 1))
      done
      exit "$HOOK_TEST_EXIT"
      ;;
  esac
fi
${
  name === "npx"
    ? `if [ "$1" = "vitest" ] && [ "$2" = "list" ]; then
  shift 2
  exec "$HOOK_TEST_NODE" "$HOOK_TEST_VITEST" list "$@" --root "$HOOK_TEST_ROOT" --config "$HOOK_TEST_VITEST_CONFIG"
fi
`
    : ""
}exit 0
`;

interface Call {
  command: string;
  optIn: string;
}

interface Pushed {
  status: number | null;
  output: string;
  calls: Call[];
}

function write(root: string, files: Record<string, string>): void {
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), text);
  }
}

const GIT = [
  "-c",
  "user.name=hook test",
  "-c",
  "user.email=hook-test",
  "-c",
  "commit.gpgsign=false",
  "-c",
  "core.autocrlf=false",
  "-c",
  "core.hooksPath=no-hooks",
];

// The environment with nothing that points git at another repository. Git exports GIT_DIR (and more) to the hook it runs,
// and this file runs inside the hook's quick check: without this, the sandbox's git would commit into, re-initialise and
// move the refs of the repository being pushed (it happened once, in the server's twin of this test). The ceiling stops
// git looking above the sandbox.
function isolated(ceiling: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (value !== undefined && !/^GIT_/i.test(name)) env[name] = value;
  }
  env.GIT_CEILING_DIRECTORIES = existsSync(ceiling) ? realpathSync.native(ceiling) : ceiling;
  return env;
}

function git(repo: string, ...args: string[]): string {
  return gitWith(repo, "", ...args);
}

// git with `input` on its stdin
function gitWith(repo: string, input: string, ...args: string[]): string {
  const done = spawnSync("git", [...GIT, ...args], {
    cwd: repo,
    env: isolated(dirname(repo)),
    input,
    encoding: "utf8",
  });
  if (done.status !== 0) throw new Error(`git ${args.join(" ")}: ${done.stderr}`);
  return done.stdout.trim();
}

// A repository whose base commit is on origin/main, beside a fake wiki and a fake server checkout.
function build(top: string): void {
  write(join(top, "wiki"), { "scripts/spend_guard.py": "" });
  write(join(top, "server"), {
    "src/akaru/turn/tools/catalog.py": "",
    "tests/pytest_without_spend_keys.py": "",
  });
  const repo = join(top, "repo");
  write(repo, {
    "package.json": "{}\n",
    "src/feature/thing.ts": "export const thing = 1;\n",
    "src/feature/thing.test.ts": "export {};\n",
    "src/feature/thing.property.test.ts": "export {};\n",
    "src/feature/other.ts": "export const other = 1;\n",
    "src/feature/lonely.ts": "export const lonely = 1;\n",
    "src/styles/app.css": "body {}\n",
    "scripts/qa/tool.mjs": "export {};\n",
    // the repository's two kinds of script test: a vitest one under scripts/ci, a node:test one under scripts/qa
    "scripts/qa/tool.test.mjs": 'import { test } from "node:test";\n\ntest("tool", () => {});\n',
    // the config leaves only scripts/qa's *.test.mjs out of vitest: a .test.ts there is still vitest's
    "scripts/qa/probe.test.ts": 'import { it } from "vitest";\n\nit("probe", () => {});\n',
    "scripts/ci/gate.mjs": "export {};\n",
    "scripts/ci/gate.test.mjs":
      'import { expect, it } from "vitest";\n\nit("gate", () => expect(1).toBe(1));\n',
    "e2e/ui/area/flow.spec.ts": "export {};\n",
    "docs/notes.md": "notes\n",
    "src-tauri/Cargo.toml": "\n",
  });
  const before = spawnSync("git", ["rev-parse", "--absolute-git-dir"], {
    cwd: repo,
    env: isolated(top),
    encoding: "utf8",
  });
  if (before.status === 0)
    throw new Error(`before init, the sandbox's git acts on ${before.stdout.trim()}`);
  git(repo, "init", "-q", "-b", "main");
  const found = realpathSync.native(git(repo, "rev-parse", "--absolute-git-dir"));
  if (found !== realpathSync.native(join(repo, ".git"))) {
    throw new Error(`the sandbox's git acts on ${found}, not on the sandbox`);
  }
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "base");
  git(repo, "update-ref", "refs/remotes/origin/main", "HEAD");
}

class Sandbox {
  readonly repo: string;
  readonly log: string;
  readonly wiki: string;
  readonly server: string;
  readonly base: string;

  constructor(
    readonly top: string,
    private readonly shim: string,
  ) {
    this.repo = join(top, "repo");
    this.log = join(top, "hook.log");
    this.wiki = join(top, "wiki");
    this.server = join(top, "server");
    this.base = git(this.repo, "rev-parse", "HEAD");
  }

  change(message: string, files: Record<string, string>, remove: string[] = []): string {
    write(this.repo, files);
    for (const name of remove) unlinkSync(join(this.repo, name));
    git(this.repo, "add", "-A");
    git(this.repo, "commit", "-q", "-m", message);
    return git(this.repo, "rev-parse", "HEAD");
  }

  // A commit of a file under a name a file system may refuse (Windows takes no double quote or line break in a name): the
  // name goes into git's index only, with the content of a committed file, and the working tree never holds it.
  changeInIndex(message: string, name: string): string {
    const blob = git(this.repo, "rev-parse", "HEAD:src/feature/lonely.ts");
    git(
      this.repo,
      "-c",
      "core.protectNTFS=false",
      "update-index",
      "--add",
      "--cacheinfo",
      `100644,${blob},${name}`,
    );
    git(this.repo, "-c", "core.protectNTFS=false", "commit", "-q", "-m", message);
    return git(this.repo, "rev-parse", "HEAD");
  }

  // A commit made through git's index alone, which keeps every name exactly as written (Git for Windows reads a backslash
  // in a path on its command line as a folder separator). A name without a backslash or a line break is also written to
  // the working tree, or deleted from it for null, as a checkout would do; one with either stays in the index only, on
  // every system, so that only what is committed can answer for it: Windows holds no file under such a name.
  commitIndex(message: string, entries: Record<string, string | null>): string {
    let listing = "";
    for (const [name, text] of Object.entries(entries)) {
      const object =
        text === null
          ? `0 ${ZEROS}`
          : `100644 ${gitWith(this.repo, text, "hash-object", "-w", "--stdin")}`;
      listing += `${object}\t${name}\0`;
      if (/[\\\n\r]/.test(name)) continue;
      if (text === null) rmSync(join(this.repo, name), { force: true });
      else write(this.repo, { [name]: text });
    }
    gitWith(
      this.repo,
      listing,
      "-c",
      "core.protectNTFS=false",
      "update-index",
      "-z",
      "--index-info",
    );
    // git skips a name it will not take with a warning, and still succeeds
    const held = git(this.repo, "ls-files", "-z").split("\0");
    for (const [name, text] of Object.entries(entries)) {
      if (held.includes(name) !== (text !== null))
        throw new Error(`git's index did not take ${JSON.stringify(name)}`);
    }
    git(this.repo, "-c", "core.protectNTFS=false", "commit", "-q", "--allow-empty", "-m", message);
    return git(this.repo, "rev-parse", "HEAD");
  }

  // The environment of a shell that pushes, with the stand-ins first on PATH.
  env(environment: Record<string, string> = {}): Record<string, string> {
    const env: Record<string, string> = {};
    for (const [name, value] of Object.entries(isolated(this.top))) {
      // what this test runner sets for itself (VITEST*, TEST, NODE_ENV) is not in a shell that pushes
      if (
        /^path$/i.test(name) ||
        /^(ARTDADDY_|HOOK_TEST_|VITEST)/i.test(name) ||
        /^(TEST|NODE_ENV)$/i.test(name)
      )
        continue;
      env[name] = value;
    }
    env.PATH = this.shim + delimiter + (process.env.PATH ?? process.env.Path ?? "");
    env.HOOK_TEST_LOG = posix(this.log);
    env.HOOK_TEST_NODE = posix(process.execPath);
    env.HOOK_TEST_VITEST = posix(VITEST_BIN);
    env.HOOK_TEST_VITEST_CONFIG = posix(VITEST_CONFIG);
    env.HOOK_TEST_ROOT = posix(this.repo);
    env.ARTDADDY_WIKI_DIR = posix(this.wiki);
    env.ARTDADDY_SERVER_DIR = posix(this.server);
    return Object.assign(env, environment);
  }

  push(lines: string[], environment: Record<string, string> = {}): Pushed {
    const env = this.env(environment);
    rmSync(this.log, { force: true });
    const done = spawnSync(SHELL as string, [posix(HOOK)], {
      cwd: this.repo,
      env,
      input: lines.map((line) => `${line}\n`).join(""),
      encoding: "utf8",
      timeout: SLOW,
    });
    const calls = existsSync(this.log)
      ? readFileSync(this.log, "utf8")
          .split("\n")
          .filter(Boolean)
          .map((entry) => {
            const [name, args, optIn] = entry.split("\t");
            // no trim: a carriage return that ends a name handed to a check must stay visible to the assertions
            return { command: args ? `${name} ${args}` : name, optIn: optIn ?? "" };
          })
      : [];
    return { status: done.status, output: `${done.stdout}${done.stderr}`, calls };
  }

  // A real `git push` of this sandbox into a bare repository beside it, through the real hook. The stand-in call that
  // matches `wait` holds the hook until the test releases it; meanwhile, with `cutOff`, the test closes its ends of git's
  // stdout and stderr, which is what stopping the shell that ran `git push` does to the hook: its next write goes to a
  // closed pipe. Answers what the remote's ref holds afterwards (null: the push did not land).
  async pushThroughGit(
    remoteRef: string,
    options: { wait: string; checksPass: boolean; cutOff?: boolean; signal?: string },
  ): Promise<{ landed: string | null; output: string }> {
    const remote = join(this.top, "remote.git");
    const box = join(this.top, "box");
    mkdirSync(box, { recursive: true });
    git(this.top, "init", "-q", "--bare", remote);
    const env = this.env({
      HOOK_TEST_WAIT: options.wait,
      HOOK_TEST_EXIT: options.checksPass ? "0" : "1",
      HOOK_TEST_SIGNAL: options.signal ?? "",
      HOOK_TEST_BOX: posix(box),
    });
    const child = spawn(
      "git",
      ["-c", `core.hooksPath=${posix(dirname(HOOK))}`, "push", posix(remote), `HEAD:${remoteRef}`],
      { cwd: this.repo, env, stdio: ["ignore", "pipe", "pipe"] },
    );
    let output = "";
    child.stdout.on("data", (chunk) => (output += String(chunk)));
    child.stderr.on("data", (chunk) => (output += String(chunk)));
    const ended = new Promise<void>((done) => child.once("exit", () => done()));
    try {
      const deadline = Date.now() + 60_000;
      while (!existsSync(join(box, "started")) && child.exitCode === null && Date.now() < deadline)
        await sleep(50);
      if (!existsSync(join(box, "started")))
        throw new Error(`the hook never reached the call that waits (${options.wait}):\n${output}`);
      if (options.cutOff) {
        child.stdout.destroy();
        child.stderr.destroy();
        output += "\n(output cut off here)";
      }
      // the signal is on its way from the stand-in to the hook's shell
      if (options.signal) await sleep(1000);
      writeFileSync(join(box, "release"), "");
      await within(ended, SLOW - 30_000, `git push did not end:\n${output}`);
    } finally {
      writeFileSync(join(box, "release"), "");
      if (child.exitCode === null && child.signalCode === null) child.kill();
    }
    const held = spawnSync(
      "git",
      [`--git-dir=${remote}`, "rev-parse", "--verify", "-q", remoteRef],
      {
        env: isolated(this.top),
        encoding: "utf8",
      },
    );
    return { landed: held.stdout.trim() || null, output };
  }
}

const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

async function within(promise: Promise<void>, ms: number, failure: string): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(failure)), ms);
  });
  try {
    await Promise.race([promise, late]);
  } finally {
    clearTimeout(timer);
  }
}

// One line of what git writes on the hook's stdin.
const line = (remoteRef: string, localSha: string, remoteSha = ZEROS, localRef?: string): string =>
  `${localRef ?? remoteRef} ${localSha} ${remoteRef} ${remoteSha}`;

const commands = (pushed: Pushed): string[] => pushed.calls.map((call) => call.command);
const ranWholeGate = (pushed: Pushed): string[] =>
  WHOLE_GATE.filter((step) => commands(pushed).includes(step));
const ran = (pushed: Pushed, prefix: string): string[] =>
  commands(pushed).filter((call) => call.startsWith(prefix));

describe.skipIf(SHELL === null)(
  "the pre-push hook: the whole gate for a push of main, a quick check otherwise",
  () => {
    let root = "";
    let template = "";
    let shim = "";
    let count = 0;

    beforeAll(() => {
      root = mkdtempSync(join(tmpdir(), "pre-push-"));
      shim = join(root, "shim");
      mkdirSync(shim);
      for (const name of STAND_INS) {
        writeFileSync(join(shim, name), standIn(name));
        chmodSync(join(shim, name), 0o755);
      }
      template = join(root, "template");
      build(template);
    }, SLOW);

    // The removal of every sandbox took over 30 s on a busy Windows PC (18 Dec), and a push whose tests had all passed
    // was refused for it: it gets the slow budget, and it is async so that vitest's worker keeps answering meanwhile.
    afterAll(async () => {
      if (root) await rm(root, { recursive: true, force: true, maxRetries: 3 });
    }, SLOW);

    const sandbox = (): Sandbox => {
      const top = join(root, `box-${++count}`);
      cpSync(template, top, { recursive: true });
      return new Sandbox(top, shim);
    };

    it(
      "a work-branch push runs the quick check on what changed, and none of the whole gate",
      () => {
        const box = sandbox();
        const tip = box.change("work", {
          "src/feature/thing.ts": "export const thing = 2;\n",
          "src/styles/app.css": "body { margin: 0; }\n",
          "scripts/qa/tool.mjs": "export const tool = 1;\n",
        });

        const pushed = box.push([line("refs/heads/work/x", tip)]);

        expect(pushed.status, pushed.output).toBe(0);
        expect(ranWholeGate(pushed), "a work-branch push ran part of the whole gate").toEqual([]);
        expect(pushed.output).toContain("whole gate is skipped");
        expect(commands(pushed)).toContain(
          `python3 ${posix(box.wiki)}/scripts/spend_guard.py check --name client --repo . --rev ${tip}`,
        );
        expect(ran(pushed, "npx prettier")).toEqual([
          "npx prettier --check src/feature/thing.ts src/styles/app.css",
        ]);
        expect(ran(pushed, "npx tsc")).toHaveLength(1);
        const vitest = ran(pushed, "npx vitest run");
        expect(vitest).toHaveLength(1);
        expect(
          vitest[0]?.split(" ").slice(4).sort(),
          "not the tests beside the changed file",
        ).toEqual(["src/feature/thing.property.test.ts", "src/feature/thing.test.ts"]);
        expect(ran(pushed, "node")).toEqual(["node --test scripts/qa/tool.test.mjs"]);
      },
      SLOW,
    );

    it(
      "a changed script test runs under the runner the config gives it, not the one its folder suggests",
      () => {
        // scripts/ci's tests import vitest and vitest.config.ts includes them; scripts/qa's import node:test and the
        // config leaves them out of vitest. Sending the first kind to node --test failed every such push (26 Nov).
        const box = sandbox();
        const tip = box.change("both kinds", {
          "scripts/ci/gate.test.mjs":
            readFileSync(join(box.repo, "scripts/ci/gate.test.mjs"), "utf8") + "\n",
          "scripts/qa/tool.test.mjs":
            readFileSync(join(box.repo, "scripts/qa/tool.test.mjs"), "utf8") + "\n",
          "scripts/qa/probe.test.ts":
            readFileSync(join(box.repo, "scripts/qa/probe.test.ts"), "utf8") + "\n",
        });

        const pushed = box.push([line("refs/heads/work/x", tip)]);

        expect(pushed.status, pushed.output).toBe(0);
        const vitest = ran(pushed, "npx vitest run");
        expect(vitest).toHaveLength(1);
        expect(
          vitest[0]?.split(" ").slice(4).sort(),
          "the config's own files, not a folder's",
        ).toEqual(["scripts/ci/gate.test.mjs", "scripts/qa/probe.test.ts"]);
        expect(ran(pushed, "node")).toEqual(["node --test scripts/qa/tool.test.mjs"]);
      },
      SLOW,
    );

    it(
      "the test beside a changed script runs under the runner that owns that test, whatever the script's folder",
      () => {
        const box = sandbox();
        const tip = box.change("both scripts", {
          "scripts/ci/gate.mjs": "export const gate = 1;\n",
          "scripts/qa/tool.mjs": "export const tool = 1;\n",
        });

        const pushed = box.push([line("refs/heads/work/x", tip)]);

        expect(pushed.status, pushed.output).toBe(0);
        expect(ran(pushed, "npx vitest run")).toEqual([
          "npx vitest run --passWithNoTests scripts/ci/gate.test.mjs",
        ]);
        expect(ran(pushed, "node")).toEqual(["node --test scripts/qa/tool.test.mjs"]);
      },
      SLOW,
    );

    it(
      "the git settings a hook inherits never reach another repository",
      () => {
        // Git exports GIT_DIR, GIT_WORK_TREE and GIT_INDEX_FILE to the hook whose quick check runs this file. They point at
        // a decoy while a sandbox is built and pushed: the decoy's config, index, refs and HEAD must not change at all.
        const decoy = join(root, "decoy");
        write(decoy, { "keep.txt": "keep\n" });
        git(decoy, "init", "-q", "-b", "main");
        git(decoy, "add", "-A");
        git(decoy, "commit", "-q", "-m", "decoy");
        const snapshot = (): string[] => [
          readFileSync(join(decoy, ".git", "config"), "utf8"),
          readFileSync(join(decoy, ".git", "index")).toString("base64"),
          git(decoy, "for-each-ref"),
          git(decoy, "rev-parse", "HEAD"),
        ];
        const before = snapshot();
        const poison: Record<string, string> = {
          GIT_DIR: join(decoy, ".git"),
          GIT_WORK_TREE: decoy,
          GIT_INDEX_FILE: join(decoy, ".git", "index"),
        };
        const saved = Object.keys(poison).map((name) => [name, process.env[name]] as const);
        const pushed = ((): Pushed => {
          Object.assign(process.env, poison);
          try {
            const top = join(root, "poisoned");
            build(top);
            const box = new Sandbox(top, shim);
            const tip = box.change("work", { "src/feature/thing.ts": "export const thing = 2;\n" });
            return box.push([line("refs/heads/work/x", tip)]);
          } finally {
            for (const [name, value] of saved) {
              if (value === undefined) delete process.env[name];
              else process.env[name] = value;
            }
          }
        })();

        expect(pushed.status, pushed.output).toBe(0);
        expect(
          ran(pushed, "npx vitest run"),
          "the sandbox's hook read another repository",
        ).toHaveLength(1);
        expect(snapshot(), "a sandbox's git reached the decoy repository").toEqual(before);
      },
      SLOW,
    );

    it(
      "a push of main runs the whole gate, and the server test without the spend opt-in",
      () => {
        const box = sandbox();
        const tip = box.change("work", { "src/feature/thing.ts": "export const thing = 2;\n" });

        const pushed = box.push([line("refs/heads/main", tip, box.base)], {
          ARTDADDY_SPEND_KEYS: "1",
        });

        expect(pushed.status, pushed.output).toBe(0);
        expect(ranWholeGate(pushed), "a push of main skipped part of the whole gate").toEqual(
          WHOLE_GATE,
        );
        expect(ran(pushed, "npx"), "a push of main ran the quick check instead").toEqual([]);
        const contract = pushed.calls.find((call) =>
          call.command.includes("test_client_bundle.py"),
        );
        expect(contract?.optIn).toBe("unset");
      },
      SLOW,
    );

    it(
      "a server checkout without the key-blanking helper still runs the contract test without the opt-in",
      () => {
        const box = sandbox();
        rmSync(join(box.server, "tests", "pytest_without_spend_keys.py"));

        const pushed = box.push([line("refs/heads/main", box.base, box.base)], {
          ARTDADDY_SPEND_KEYS: "1",
        });

        expect(pushed.status, pushed.output).toBe(0);
        const contract = pushed.calls.find((call) =>
          call.command.includes("test_client_bundle.py"),
        );
        expect(contract).toEqual({
          command: "python -m pytest tests/unit/turn/tools/test_client_bundle.py -q",
          optIn: "unset",
        });
      },
      SLOW,
    );

    it(
      "main on any line of the push makes it a push of main",
      () => {
        const box = sandbox();
        const tip = box.change("work", { "src/feature/thing.ts": "export const thing = 2;\n" });

        const pushed = box.push([
          line("refs/heads/work/x", tip),
          line("refs/heads/main", tip, box.base),
          line("refs/tags/v1", tip),
        ]);

        expect(pushed.status, pushed.output).toBe(0);
        expect(ranWholeGate(pushed)).toEqual(WHOLE_GATE);
      },
      SLOW,
    );

    it(
      "no other ref counts as main: a longer name, a tag, another case, or local main pushed to a work branch",
      () => {
        const box = sandbox();
        const tip = box.change("work", { "src/feature/thing.ts": "export const thing = 2;\n" });

        const pushed = box.push([
          line("refs/heads/mainline", tip),
          line("refs/heads/work/main", tip),
          line("refs/heads/Main", tip),
          line("refs/tags/main", tip),
          line("refs/heads/work/x", tip, ZEROS, "refs/heads/main"),
        ]);

        expect(pushed.status, pushed.output).toBe(0);
        expect(ranWholeGate(pushed)).toEqual([]);
        expect(ran(pushed, "npx vitest run")).toHaveLength(1);
      },
      SLOW,
    );

    it(
      "run by hand with nothing on stdin, the hook runs the whole gate",
      () => {
        const pushed = sandbox().push([]);

        expect(pushed.status, pushed.output).toBe(0);
        expect(ranWholeGate(pushed)).toEqual(WHOLE_GATE);
      },
      SLOW,
    );

    it(
      "a push of browser tests only (a QA worker's) runs neither the type check nor a unit test",
      () => {
        const box = sandbox();
        const tip = box.change("qa", {
          "e2e/ui/area/flow.spec.ts": "export const flow = 1;\n",
          "docs/notes.md": "more\n",
        });

        const pushed = box.push([line("refs/heads/work/qa", tip)]);

        expect(pushed.status, pushed.output).toBe(0);
        expect(ran(pushed, "npx vitest run")).toEqual([]);
        expect(ran(pushed, "npx tsc")).toEqual([]);
        expect(ran(pushed, "npx prettier")).toEqual([]);
        expect(ran(pushed, "node")).toEqual([]);
        expect(ranWholeGate(pushed)).toEqual([]);
        expect(pushed.output).toContain("type check skipped");
        expect(pushed.output, "the spec Playwright owns is not said to be left to CI").toContain(
          "no runner in this check for: e2e/ui/area/flow.spec.ts",
        );
      },
      SLOW,
    );

    it(
      "a push that only deletes a source file still gets the type check: an import of it may now be broken",
      () => {
        const box = sandbox();
        const tip = box.change("drop one", {}, ["src/feature/other.ts"]);

        const pushed = box.push([line("refs/heads/work/x", tip)]);

        expect(pushed.status, pushed.output).toBe(0);
        expect(ran(pushed, "npx tsc")).toHaveLength(1);
        expect(ran(pushed, "npx prettier")).toEqual([]);
        expect(ran(pushed, "npx vitest")).toEqual([]);
      },
      SLOW,
    );

    it(
      "a changed source file with no test beside it is formatted and type-checked, and runs no unit test",
      () => {
        const box = sandbox();
        const tip = box.change("lonely", { "src/feature/lonely.ts": "export const lonely = 2;\n" });

        const pushed = box.push([line("refs/heads/work/x", tip)]);

        expect(pushed.status, pushed.output).toBe(0);
        expect(ran(pushed, "npx tsc")).toHaveLength(1);
        expect(ran(pushed, "npx prettier")).toEqual(["npx prettier --check src/feature/lonely.ts"]);
        expect(ran(pushed, "npx vitest")).toEqual([]);
        expect(pushed.output).toContain("no unit test file belongs to the changed files");
      },
      SLOW,
    );

    it.each([
      ["the spend check", "python3 */spend_guard.py*", ["npx", "node"]],
      ["the format check", "npx prettier*", ["npx tsc", "npx vitest", "node"]],
      ["the type check", "npx tsc*", ["npx vitest", "node"]],
      ["vitest's list of its own test files", "npx vitest list*", ["npx vitest run", "node"]],
      ["a unit test", "npx vitest run*", ["node"]],
      ["a Node test", "node --test*", []],
    ])(
      "a failure of %s stops the push before the steps after it",
      (_step, failing, notAfter) => {
        const box = sandbox();
        const tip = box.change("work", {
          "src/feature/thing.ts": "export const thing = 2;\n",
          "scripts/qa/tool.mjs": "export const tool = 1;\n",
        });

        const pushed = box.push([line("refs/heads/work/x", tip)], { HOOK_TEST_FAIL: failing });

        expect(pushed.status, pushed.output).not.toBe(0);
        expect(pushed.output).toMatch(/FAILED/);
        for (const step of notAfter)
          expect(ran(pushed, step), `${step} ran after the failure`).toEqual([]);
        expect(ranWholeGate(pushed)).toEqual([]);
      },
      SLOW,
    );

    it(
      "without the companion checkout the spend check says it is skipped and the rest goes on",
      () => {
        const box = sandbox();
        const tip = box.change("work", { "src/feature/thing.ts": "export const thing = 2;\n" });

        const pushed = box.push([line("refs/heads/work/x", tip)], {
          ARTDADDY_WIKI_DIR: posix(join(box.top, "nowhere")),
        });

        expect(pushed.status, pushed.output).toBe(0);
        expect(pushed.output).toContain("spend check skipped");
        expect(ran(pushed, "python")).toEqual([]);
        expect(ran(pushed, "npx vitest run")).toHaveLength(1);
      },
      SLOW,
    );

    // Without -z, git quotes and escapes a name that holds a byte outside ASCII, a double quote, a backslash or a control
    // character: src/feature/café.ts came out as "src/feature/caf\303\251.ts". No rule of the quick check matched such a
    // name, so a push that changed only such files passed having checked none of them.
    describe("a changed file whose name git quotes", () => {
      const CAFE = "src/feature/caf\u00e9.ts";
      const CAFE_TEST = "src/feature/caf\u00e9.test.ts";
      const accented = (box: Sandbox): string =>
        box.change("accented", {
          [CAFE]: "export const cafe = 1;\n",
          [CAFE_TEST]: "export {};\n",
        });

      it(
        "outside ASCII, it is formatted, type-checked and tested like any other",
        () => {
          const box = sandbox();
          const tip = accented(box);

          const pushed = box.push([line("refs/heads/work/x", tip)]);

          expect(pushed.status, pushed.output).toBe(0);
          expect(ran(pushed, "npx prettier")).toEqual([
            `npx prettier --check ${CAFE_TEST} ${CAFE}`,
          ]);
          expect(ran(pushed, "npx tsc")).toHaveLength(1);
          expect(ran(pushed, "npx vitest run")).toEqual([
            `npx vitest run --passWithNoTests ${CAFE_TEST}`,
          ]);
        },
        SLOW,
      );

      it.each([
        ["the format check", "npx prettier*"],
        ["the type check", "npx tsc*"],
        ["its test", "npx vitest run*"],
      ])(
        "outside ASCII, a failure of %s refuses the push",
        (_step, failing) => {
          const box = sandbox();
          const tip = accented(box);

          const pushed = box.push([line("refs/heads/work/x", tip)], { HOOK_TEST_FAIL: failing });

          expect(pushed.status, pushed.output).not.toBe(0);
          expect(pushed.output).toMatch(/FAILED/);
          expect(pushed.output).not.toContain("quick check passed");
        },
        SLOW,
      );

      it(
        "with a double quote, it is read whole: the type check runs, and its failure refuses the push",
        () => {
          const box = sandbox();
          const tip = box.changeInIndex("quoted", 'src/feature/say "hi".ts');

          const passed = box.push([line("refs/heads/work/x", tip)]);
          const failed = box.push([line("refs/heads/work/x", tip)], { HOOK_TEST_FAIL: "npx tsc*" });

          expect(passed.status, passed.output).toBe(0);
          expect(ran(passed, "npx tsc")).toHaveLength(1);
          expect(failed.status, failed.output).not.toBe(0);
          expect(failed.output).toContain("type check FAILED");
        },
        SLOW,
      );

      // A carriage return too: git's lookup of a name in the pushed tip reads one name a line and drops a carriage return at
      // a line's end, so scripts/ci/gate.test.mjs<CR> would be judged by what the tip holds as scripts/ci/gate.test.mjs.
      it.each([
        ["a line feed", "src/feature/two\nlines.ts"],
        ["a carriage return", "scripts/ci/gate.test.mjs\r"],
      ])(
        "with %s, which the check cannot read a name a line, it refuses the push",
        (_break, name) => {
          const box = sandbox();
          const tip = box.changeInIndex("two lines", name);

          const pushed = box.push([line("refs/heads/work/x", tip)]);

          expect(pushed.status, pushed.output).not.toBe(0);
          expect(pushed.output).toContain("line break in its name");
          expect(ran(pushed, "npx")).toEqual([]);
        },
        SLOW,
      );

      // vitest reads a backslash in a name as a folder separator on every system, in the names it is asked about and in
      // the ones it finds: asked about scripts/ci/a\b.test.ts, it answered scripts/ci/a/b.test.ts, and the test was
      // neither run nor reported. Windows holds no such name: there it is in git's index only, and the working tree holds
      // scripts/ci/a/b.test.ts, the file a shell on Windows finds for it. A POSIX working tree holds the name itself.
      it(
        "with a backslash, which vitest reads as a folder separator, it refuses the push before any check",
        () => {
          const box = sandbox();
          const name = "scripts/ci/a\\b.test.ts";
          write(box.repo, { [name]: 'import { it } from "vitest";\n\nit("a", () => {});\n' });
          const tip = box.changeInIndex("backslash", name);

          const pushed = box.push([line("refs/heads/work/x", tip)]);

          expect(pushed.status, pushed.output).not.toBe(0);
          expect(pushed.output).toContain(`${name} has a backslash in its name`);
          expect(ran(pushed, "npx")).toEqual([]);
        },
        SLOW,
      );

      // Only a POSIX file system holds such a name, so only there can such a test sit beside a changed file.
      it.skipIf(process.platform === "win32")(
        "with a backslash in the name of a test beside a changed file, it refuses the push before any check",
        () => {
          const box = sandbox();
          const beside = "src/feature/thing.a\\b.test.ts";
          box.change("on origin", { [beside]: "export {};\n" });
          git(box.repo, "update-ref", "refs/remotes/origin/main", "HEAD");
          const tip = box.change("work", { "src/feature/thing.ts": "export const thing = 2;\n" });

          const pushed = box.push([line("refs/heads/work/x", tip)]);

          expect(pushed.status, pushed.output).not.toBe(0);
          expect(pushed.output).toContain(`${beside} has a backslash in its name`);
          expect(ran(pushed, "npx")).toEqual([]);
        },
        SLOW,
      );
    });

    // git lists the old name of a renamed file beside the new one. On Windows a shell asked whether scripts/ci/a\b.test.ts
    // exists finds scripts/ci/a/b.test.ts, so a rename away from that backslash name was refused for the name it had left,
    // and a name committed with a backslash passed unchecked wherever Windows found nothing under it; a name with a line
    // break refused the push whatever had become of it. Each name is judged by what the pushed tip holds under it exactly,
    // on every system: a file there is checked, or refuses the push when no check can be handed its name; a name the tip no
    // longer holds is handed to no check.
    describe("each changed name is judged by what the pushed tip holds under it", () => {
      const S = "scripts/ci/a/b.test.ts";
      const P = "scripts/ci/ab.test.ts";
      const TEST = 'import { it } from "vitest";\n\nit("a", () => {});\n';
      const TESTED_S = [`npx vitest run --passWithNoTests ${S}`];
      type Commit = Record<string, string | null>;

      // A git that answers the hook's command matching `command` (a case pattern for its arguments) by running `answer`
      // instead, and runs every other.
      const gitAnswering = (
        box: Sandbox,
        command: string,
        answer: string,
      ): Record<string, string> => {
        const wrapper = join(box.top, "answering");
        write(wrapper, {
          git: `#!/bin/sh
case "$*" in
  ${command})
    ${answer}
    exit
    ;;
esac
exec "$HOOK_TEST_GIT" "$@"
`,
        });
        chmodSync(join(wrapper, "git"), 0o755);
        return {
          PATH: wrapper + delimiter + box.env().PATH,
          HOOK_TEST_GIT: posix(which("git") as string),
        };
      };

      // [what the name holds, the name, what a push whose tip holds it is refused with]
      describe.each<[string, string, string]>([
        [
          "a backslash",
          "scripts/ci/a\\b.test.ts",
          "scripts/ci/a\\b.test.ts has a backslash in its name",
        ],
        ["a line feed", "scripts/ci/a\nb.test.ts", "line break in its name"],
        // git's lookup of a name drops a carriage return at a line's end, and a shell on Windows does too: both find S
        ["a carriage return", `${S}\r`, "line break in its name"],
      ])("a name with %s", (_kind, odd, refusal) => {
        // [case, on origin, the pushed commits, the vitest runs of a push that passes (null: it is refused)]
        it.each<[string, Commit, Commit[], string[] | null]>([
          [
            "renamed away: it passes, and the new name is tested",
            { [odd]: TEST },
            [{ [odd]: null, [S]: TEST }],
            TESTED_S,
          ],
          [
            `deleted while ${S} stays: it passes`,
            { [odd]: TEST, [S]: TEST },
            [{ [odd]: null }],
            [],
          ],
          [
            "added and renamed away in one push: it passes, and the new name is tested",
            {},
            [{ [odd]: TEST }, { [odd]: null, [S]: TEST }],
            TESTED_S,
          ],
          ["renamed to: it refuses the push", { [P]: TEST }, [{ [P]: null, [odd]: TEST }], null],
          ["changed: it refuses the push", { [odd]: TEST }, [{ [odd]: `${TEST}\n` }], null],
          [
            "deleted and added back in one push: it refuses the push",
            { [odd]: TEST },
            [{ [odd]: null }, { [odd]: TEST }],
            null,
          ],
        ])(
          "%s",
          (_case, origin, commits, tested) => {
            const box = sandbox();
            box.commitIndex("on origin", origin);
            git(box.repo, "update-ref", "refs/remotes/origin/main", "HEAD");
            let tip = "";
            for (const commit of commits) tip = box.commitIndex("pushed", commit);

            const pushed = box.push([line("refs/heads/work/x", tip)]);

            // a line feed in a name the hook hands on splits the stand-in's record of the call in two
            expect(
              commands(pushed).filter(
                (call) =>
                  !STAND_INS.includes(call.split(" ")[0]) ||
                  [..."\\\r\u0002"].some((byte) => call.includes(byte)),
              ),
              "a check was handed a name with a backslash or a line break",
            ).toEqual([]);
            if (tested === null) {
              expect(pushed.status, pushed.output).not.toBe(0);
              expect(pushed.output).toContain(refusal);
              expect(ran(pushed, "npx")).toEqual([]);
            } else {
              expect(pushed.status, pushed.output).toBe(0);
              expect(pushed.output).not.toContain("in its name");
              expect(ran(pushed, "npx vitest run")).toEqual(tested);
            }
          },
          SLOW,
        );
      });

      // The lookup answers "blob", "tree", "<oid> submodule" or "<name> missing" for each name, in order. One that fails,
      // falls short or answers anything else refuses the push: an empty answer would pass it with nothing checked.
      it.each([
        ["fails", "exit 1", "(git cat-file failed)"],
        ["answers for no name", "cat >/dev/null", "did not answer for every file"],
        [
          "answers something else",
          "while IFS= read -r name; do echo unknown; done",
          "(git cat-file answered 'unknown')",
        ],
      ])(
        "when git's lookup of the names in the pushed tip %s, it refuses the push before any check",
        (_case, answer, refusal) => {
          const box = sandbox();
          const tip = box.change("work", { "src/feature/thing.ts": "export const thing = 2;\n" });

          const pushed = box.push(
            [line("refs/heads/work/x", tip)],
            gitAnswering(box, '"cat-file --batch-check="*', answer),
          );

          expect(pushed.status, pushed.output).not.toBe(0);
          expect(pushed.output).toContain(refusal);
          expect(ran(pushed, "npx")).toEqual([]);
        },
        SLOW,
      );

      // Whether the tip still holds a changed name with a line break is read from the list of every name it holds.
      it(
        "when git's list of the names the pushed tip holds fails, a changed name with a line break refuses the push",
        () => {
          const box = sandbox();
          const odd = "scripts/ci/a\nb.test.ts";
          box.commitIndex("on origin", { [odd]: TEST });
          git(box.repo, "update-ref", "refs/remotes/origin/main", "HEAD");
          const tip = box.commitIndex("deleted", { [odd]: null });

          const pushed = box.push(
            [line("refs/heads/work/x", tip)],
            gitAnswering(box, '"ls-tree "*', "exit 1"),
          );

          expect(pushed.status, pushed.output).not.toBe(0);
          expect(pushed.output).toContain("(git ls-tree failed)");
          expect(ran(pushed, "npx")).toEqual([]);
        },
        SLOW,
      );
    });

    // Two pushes once reached origin with no passing hook, each at the moment the shell running `git push` was stopped:
    // the hook's next write went to a closed pipe, its shell died of SIGPIPE, and Git for Windows took that death for a
    // pass, because it reads a death by signal N (exit code N*256) as 0. The hook's own verdict must decide.
    describe("a push lands only when the hook passes", () => {
      // the first step of each path: the spend check of the quick check, the build of the whole gate
      const QUICK = "python3 */spend_guard.py*";
      const WHOLE = "npm run build";

      it.each([
        ["a failing check refuses it", "refs/heads/work/x", QUICK, false, false],
        ["passing checks push it", "refs/heads/work/x", QUICK, true, false],
        [
          "a failing check refuses it with the output cut off",
          "refs/heads/work/x",
          QUICK,
          false,
          true,
        ],
        [
          "a failing check of the whole gate refuses it with the output cut off",
          "refs/heads/main",
          WHOLE,
          false,
          true,
        ],
        ["passing checks push it with the output cut off", "refs/heads/work/x", QUICK, true, true],
      ])(
        "%s",
        async (_case, remoteRef, wait, checksPass, cutOff) => {
          const box = sandbox();
          const tip = box.change("notes", { "docs/notes.md": "more notes\n" });

          const pushed = await box.pushThroughGit(remoteRef, { wait, checksPass, cutOff });

          if (checksPass)
            expect(pushed.landed, `a passing hook did not push:\n${pushed.output}`).toBe(tip);
          else
            expect(
              pushed.landed,
              `the push landed although a check failed:\n${pushed.output}`,
            ).toBeNull();
        },
        SLOW,
      );

      // A hang-up (a closed terminal), Ctrl+C, Ctrl+\ or a termination. Untrapped, a hang-up or a termination killed the
      // hook's shell and the push landed; Ctrl+C and Ctrl+\ reached a shell that let its check finish and passed.
      it.each(["HUP", "INT", "QUIT", "TERM"])(
        "SIG%s to the hook's shell stops it, even when every check passes",
        async (signal) => {
          const box = sandbox();
          box.change("notes", { "docs/notes.md": "more notes\n" });

          const pushed = await box.pushThroughGit("refs/heads/work/x", {
            wait: QUICK,
            checksPass: true,
            signal,
          });

          expect(
            pushed.landed,
            `SIG${signal} reached the hook's shell and the push still landed:\n${pushed.output}`,
          ).toBeNull();
        },
        SLOW,
      );
    });
  },
);
