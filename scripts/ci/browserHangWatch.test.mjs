// The real-browser CI step must not hang for hours on a test it cannot stop (art-daddy/backlog#380).
// Three parts, each held here: the watch that names a quiet test and stops the run (browserHangWatch.mjs,
// driven with Playwright's own reporter calls on a fake clock), the limit on the synchronous sidecar runs
// that hung it (run for real, against a stand-in that never finishes), and the CI step that wires both.
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { SIDECAR_LIMIT_MS, runSidecar } from "../../e2e/ui/video-understanding/lib/vision.ts";
import BrowserHangWatch, { STOP_MS, TICK_MS, WARN_MS, describeTest } from "./browserHangWatch.mjs";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const MIN = 60_000;

/** A Playwright TestCase as reporters receive it: titlePath() is root, project, file, describes, title. */
function playwrightTest(id, file, line, titles, project = "chromium") {
  return {
    id,
    title: titles[titles.length - 1],
    location: { file: path.join(repo, file), line, column: 3 },
    titlePath: () => ["", project, file.replace(/^e2e\/ui\//, ""), ...titles],
  };
}

const LOOKS = "e2e/ui/video-understanding/looks.spec.ts";
// The two tests of the hung runs: the last one that ended, and the one that never did.
const looksPlaced = playwrightTest("t75", LOOKS, 75, [
  "the free looks",
  "inspect_media on a placed clip: the frames are the clip's moments, the times are project frames, nothing is paid",
]);
const looksColours = playwrightTest("t96", LOOKS, 96, [
  "the free looks",
  "inspect_media: the frames the assistant is sent show the clip's colours",
]);
const COLOURS_NAME =
  "[chromium] › e2e/ui/video-understanding/looks.spec.ts:96:3 › the free looks › " +
  "inspect_media: the frames the assistant is sent show the clip's colours";

/** A watch on a fake clock: `pass(ms)` moves time on and lets the watch look every TICK_MS, as its timer would. */
function watched(options = {}) {
  let now = Date.UTC(2026, 11, 5, 15, 29, 41);
  const lines = [];
  const timer = { look: null, every: 0, cancelled: 0 };
  let interrupts = 0;
  const watch = new BrowserHangWatch(options, {
    now: () => now,
    print: (line) => lines.push(line),
    interrupt: () => {
      interrupts += 1;
    },
    every: (look, ms) => {
      timer.look = look;
      timer.every = ms;
      return () => {
        timer.cancelled += 1;
      };
    },
  });
  return {
    watch,
    lines,
    timer,
    interrupts: () => interrupts,
    result: (retry = 0) => ({ retry, startTime: new Date(now) }),
    pass(ms) {
      for (let left = ms; left > 0; left -= TICK_MS) {
        now += Math.min(TICK_MS, left);
        timer.look?.();
      }
    },
  };
}

describe("the hang watch", () => {
  it("names a test that went quiet and the last thing it did, warns once, then stops the run once", () => {
    const run = watched();
    run.watch.onBegin({ rootDir: repo });
    expect(run.timer.every).toBe(TICK_MS);
    const placed = run.result();
    run.watch.onTestBegin(looksPlaced, placed);
    run.pass(6_000);
    run.watch.onTestEnd(looksPlaced, placed);
    // What the hung runs printed last: the colour test's timing line, then its expect on line 106.
    const colours = run.result();
    run.watch.onTestBegin(looksColours, colours);
    run.pass(5_000);
    run.watch.onStdOut("[timing] vision: inspect_media ... 1523 ms\n", looksColours, colours);
    const expectStep = {
      title: 'Expect "toBeGreaterThanOrEqual"',
      location: { file: path.join(repo, LOOKS), line: 106, column: 37 },
    };
    run.watch.onStepBegin(looksColours, colours, expectStep);
    run.watch.onStepEnd(looksColours, colours, expectStep);

    run.pass(WARN_MS - TICK_MS);
    expect(run.lines).toEqual([]);
    run.pass(TICK_MS);
    expect(run.lines).toHaveLength(1);
    expect(run.lines[0]).toContain(COLOURS_NAME);
    expect(run.lines[0]).toContain(
      'last step: Expect "toBeGreaterThanOrEqual" at e2e/ui/video-understanding/looks.spec.ts:106, ended',
    );
    expect(run.lines[0]).toContain("10 min");

    run.pass(STOP_MS - WARN_MS - TICK_MS);
    expect(run.lines).toHaveLength(1);
    expect(run.interrupts()).toBe(0);
    run.pass(TICK_MS);
    expect(run.interrupts()).toBe(1);
    const error = run.lines.find((line) => line.startsWith("::error title=Browser test hung::"));
    expect(error).toContain(COLOURS_NAME);
    expect(run.lines[run.lines.length - 1]).toContain(COLOURS_NAME);

    run.pass(20 * MIN);
    expect(run.interrupts()).toBe(1);
    const printed = run.lines.length;
    run.watch.onEnd({ status: "interrupted" });
    expect(run.lines).toHaveLength(printed + 1);
    expect(run.lines[printed]).toContain(`${COLOURS_NAME} gave no sign of life`);
    expect(run.timer.cancelled).toBe(1);
  });

  it("never stops a test that keeps showing life, however long it runs", () => {
    const run = watched();
    run.watch.onBegin({ rootDir: repo });
    const result = run.result();
    run.watch.onTestBegin(looksColours, result);
    for (let i = 0; i < 12; i += 1) {
      run.pass(WARN_MS - TICK_MS);
      if (i % 2) run.watch.onStdOut("still decoding\n", looksColours, result);
      else run.watch.onStepEnd(looksColours, result, { title: "a step" });
    }
    run.watch.onTestEnd(looksColours, result);
    run.watch.onEnd({ status: "passed" });
    expect(run.lines).toEqual([]);
    expect(run.interrupts()).toBe(0);
  });

  it("lets a test wait in one step as long as the longest test timeout in e2e/ui (15 min) without stopping it", () => {
    const run = watched();
    run.watch.onBegin({ rootDir: repo });
    const result = run.result();
    run.watch.onTestBegin(looksColours, result);
    run.pass(15 * MIN);
    run.watch.onStepEnd(looksColours, result, { title: "a 15-minute wait" });
    run.pass(STOP_MS - TICK_MS);
    run.watch.onTestEnd(looksColours, result);
    expect(run.interrupts()).toBe(0);
  });

  it("is not kept quiet-but-alive by output that belongs to no test (the web server's)", () => {
    const run = watched();
    run.watch.onBegin({ rootDir: repo });
    run.watch.onTestBegin(looksColours, run.result());
    for (let i = 0; i < STOP_MS / MIN; i += 1) {
      run.pass(MIN);
      run.watch.onStdErr("[WebServer] a warning\n");
    }
    expect(run.interrupts()).toBe(1);
    expect(run.lines.join("\n")).toContain(COLOURS_NAME);
  });

  it("names the test before the gap when the next test never begins", () => {
    const run = watched();
    run.watch.onBegin({ rootDir: repo });
    const result = run.result();
    run.watch.onTestBegin(looksPlaced, result);
    run.watch.onTestEnd(looksPlaced, result);
    run.pass(STOP_MS);
    expect(run.interrupts()).toBe(1);
    expect(run.lines.join("\n")).toContain(
      "the test after [chromium] › e2e/ui/video-understanding/looks.spec.ts:75:3 › the free looks",
    );
  });

  it("says nothing and leaves no timer behind when the run ends on its own", () => {
    const run = watched();
    run.watch.onBegin({ rootDir: repo });
    const result = run.result();
    run.watch.onTestBegin(looksPlaced, result);
    run.pass(MIN);
    run.watch.onTestEnd(looksPlaced, result);
    run.watch.onEnd({ status: "passed" });
    run.watch.onExit();
    expect(run.lines).toEqual([]);
    expect(run.timer.cancelled).toBe(1);
  });

  it("never throws into the run when it cannot read a test", () => {
    const run = watched({ warnMs: MIN, stopMs: 2 * MIN });
    run.watch.onBegin({ rootDir: repo });
    const broken = {
      id: "broken",
      titlePath: () => {
        throw new Error("no titles");
      },
    };
    run.watch.onTestBegin(broken, run.result());
    expect(() => run.pass(3 * MIN)).not.toThrow();
    expect(run.lines.join("\n")).toContain("could not look");
  });

  it("names a retry as one, the way the list reporter names the test", () => {
    expect(describeTest(looksColours, { retry: 1 }, repo)).toBe(`${COLOURS_NAME} (retry #1)`);
    expect(describeTest(looksColours, { retry: 0 }, repo)).toBe(COLOURS_NAME);
  });
});

describe("a synchronous sidecar run in a browser test", () => {
  it("is killed at its limit when it never finishes, so the test fails instead of hanging the run", () => {
    // Stands in for the stuck ffmpeg: it ignores SIGTERM and would leave on its own only after 20 s.
    const stuck = ["-e", "process.on('SIGTERM', () => {}); setTimeout(() => {}, 20000);"];
    const started = Date.now();
    expect(() => runSidecar(process.execPath, stuck, Buffer.from("a picture"), 1_000)).toThrow(
      /did not finish in 1 s and was killed/,
    );
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  it("is run to its end, its output and status untouched, when it finishes", () => {
    const echo = ["-e", "process.stdin.pipe(process.stdout)"];
    const r = runSidecar(process.execPath, echo, Buffer.from("rgb"), 20_000);
    expect(r.status).toBe(0);
    expect(String(r.stdout)).toBe("rgb");
  });
});

// A synchronous child process holds the Playwright worker that runs it: the test's timeout cannot fire
// until it returns. So every one, in every file a browser test can load, has a limit and is killed with
// SIGKILL at it. The fixture makers (fixtures/make*.mjs) are left out: they are run by hand, with node.
describe("what a browser test can load", () => {
  const SYNC_CALL = /\b(spawnSync|execFileSync|execSync)\s*\(/g;
  const files = (dir) =>
    readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) return entry.name === "fixtures" ? [] : files(full);
      return /\.(ts|mts|cts|mjs|cjs|js)$/.test(entry.name) ? [full] : [];
    });
  const relative = (file) => path.relative(repo, file).split(path.sep).join("/");
  /** The text of a call from its opening parenthesis to the one that closes it. */
  const callText = (source, open) => {
    let depth = 0;
    for (let i = open; i < source.length; i += 1) {
      if (source[i] === "(") depth += 1;
      else if (source[i] === ")" && --depth === 0) return source.slice(open, i + 1);
    }
    return source.slice(open);
  };
  const syncCalls = () =>
    [...files(path.join(repo, "e2e/ui")), ...files(path.join(repo, "e2e/lib"))].flatMap((file) => {
      const source = readFileSync(file, "utf8");
      return [...source.matchAll(SYNC_CALL)].map((match) => ({
        where: `${relative(file)}:${source.slice(0, match.index).split("\n").length}`,
        text: callText(source, match.index + match[0].length - 1),
      }));
    });
  const number = (text) => Number(String(text).replace(/_/g, "").trim());

  it("runs nothing synchronously without a limit and SIGKILL", () => {
    const calls = syncCalls();
    // The runs this guards are among those found, or the scan proves nothing.
    const found = calls.map((call) => call.where).join("\n");
    expect(found).toMatch(/^e2e\/ui\/video-understanding\/lib\/vision\.ts:\d+$/m);
    expect(found).toMatch(/^e2e\/ui\/preview\/lib\/sound\.ts:\d+$/m);
    expect(found).toMatch(/^e2e\/lib\/timing\.mjs:\d+$/m);
    const unbounded = calls.filter(
      (call) =>
        !/\btimeout\s*:/.test(call.text) || !/\bkillSignal\s*:\s*["']SIGKILL["']/.test(call.text),
    );
    expect(unbounded.map((call) => call.where)).toEqual([]);
  });

  it("gives no test, and no synchronous run, longer than the silence after which the watch stops the run", () => {
    const limits = [];
    const unreadable = [];
    const config = readFileSync(path.join(repo, "playwright.config.ts"), "utf8");
    limits.push({
      where: "playwright.config.ts",
      ms: number(/^\s*timeout:\s*([\d_]+),/m.exec(config)?.[1]),
    });
    for (const file of files(path.join(repo, "e2e/ui"))) {
      const source = readFileSync(file, "utf8");
      for (const match of source.matchAll(/\b(?:test|info|testInfo)\.setTimeout\(([^)]*)\)/g))
        limits.push({ where: `${relative(file)}: setTimeout(${match[1]})`, ms: number(match[1]) });
      // test.slow() triples a test's timeout where no number shows it.
      for (const match of source.matchAll(/\btest\.slow\(/g))
        unreadable.push(
          `${relative(file)}:${source.slice(0, match.index).split("\n").length}: test.slow()`,
        );
    }
    for (const call of syncCalls()) {
      const limit = /\btimeout\s*:\s*([\w.]+)/.exec(call.text)?.[1];
      if (limit === "limitMs")
        limits.push({ where: `${call.where} (SIDECAR_LIMIT_MS)`, ms: SIDECAR_LIMIT_MS });
      else limits.push({ where: call.where, ms: number(limit) });
    }
    expect(limits.length).toBeGreaterThan(20);
    expect(unreadable).toEqual([]);
    // 0 is no timeout at all, and a name instead of a number cannot be held here.
    const tooLong = limits.filter(({ ms }) => !(ms > 0 && ms < STOP_MS));
    expect(tooLong.map(({ where, ms }) => `${where} = ${ms}`)).toEqual([]);
  });
});

describe("the CI step it guards", () => {
  const ci = readFileSync(path.join(repo, ".github/workflows/ci.yml"), "utf8").replace(
    /\r\n/g,
    "\n",
  );
  const step =
    /- name: Real browser UI and compositor pixels\n([\s\S]*?)(?=\n {6}- )/.exec(ci)?.[1] ?? "";
  // The browser job, from its key to the next job's.
  const job = /^ {2}browser:\n([\s\S]*?)(?=^ {2}[a-z][\w-]*:$)/m.exec(ci)?.[1] ?? "";
  const minutes = (text, indent) =>
    Number(new RegExp(`^ {${indent}}timeout-minutes:\\s*(\\d+)\\s*$`, "m").exec(text)?.[1]);

  it("runs the browser tests with the hang watch as one of their reporters", () => {
    expect(step, "the real-browser step is missing from ci.yml").not.toBe("");
    expect(step).toMatch(/npm run e2e:ui -- --reporter=\S*\.\/scripts\/ci\/browserHangWatch\.mjs/);
  });

  it("has a limit of its own, inside the job's, that leaves the watch time to stop a hang first", () => {
    const limit = minutes(step, 8);
    const jobLimit = minutes(job, 4);
    expect(limit).toBeGreaterThan(0);
    // The job's limit is at most GitHub's six hours and leaves room for the setup before the step and the
    // uploads after it (about 5 and 2 minutes on 13 Dec 2026), so a run stopped at the step's limit keeps its reports.
    expect(jobLimit).toBeLessThanOrEqual(360);
    expect(jobLimit - limit).toBeGreaterThanOrEqual(15);
    // After the watch stops the run, Playwright waits up to 5 minutes for the stuck worker to leave.
    expect(STOP_MS / MIN + 5).toBeLessThan(limit);
  });

  it("tells the report after it the step's own limit, so the time a run used is measured against the real one", () => {
    const told = /^ {6}ARTDADDY_BROWSER_STEP_MINUTES:\s*"?(\d+)"?\s*$/m.exec(job)?.[1];
    expect(told, "the browser job does not set ARTDADDY_BROWSER_STEP_MINUTES").toBeDefined();
    expect(Number(told)).toBe(minutes(step, 8));
  });
});
