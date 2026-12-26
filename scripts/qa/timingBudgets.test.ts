// The shared timing helper (e2e/lib/timing) and the budget check (scripts/qa/timingBudgets.mjs): what they write and
// what they decide. The nightly run trusts both, so each test asserts an outcome a person would act on: the line in
// the results file, the verdict, the exit code, the budget written.
import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import * as typedEntry from "../../e2e/lib/timing.ts";
import {
  BUILD_ENV,
  TIMING_FILE_ENV,
  measure,
  record,
  startTimer,
  timingFile,
} from "../../e2e/lib/timing.mjs";
import {
  BUDGETS_FILE,
  ROOT,
  SPEC_LIMITS_FILE,
  buildsItsOwnApp,
  calibrateBudgets,
  compareTimings,
  discoverTimedTests,
  formatBudgets,
  formatComparison,
  importsTiming,
  median,
  parseBudgets,
  parseResults,
  parseRuns,
  parseSpecLimits,
  specName,
  runTimedTests,
  runsFileFor,
  verdictOf,
} from "./timingBudgets.mjs";

const SCRIPT = path.join(ROOT, "scripts", "qa", "timingBudgets.mjs");
const HELPER_URL = pathToFileURL(path.join(ROOT, "e2e", "lib", "timing.mjs")).href;

let dir: string;
let file: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), "artdaddy-timing-test-"));
  file = path.join(dir, "results.jsonl");
  vi.stubEnv(TIMING_FILE_ENV, file);
  vi.stubEnv(BUILD_ENV, "");
  vi.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

const written = () =>
  existsSync(file)
    ? readFileSync(file, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line))
    : [];

const at = "2026-11-26T20:00:00.000Z";
const entry = (scenario: string, ms: number, machine = "LAB") => ({
  scenario,
  ms,
  machine,
  build: "abc",
  at,
});
const jsonl = (rows: unknown[]) => rows.map((row) => JSON.stringify(row)).join("\n");
const budgetsOf = (o: Record<string, number>) => new Map(Object.entries(o));

describe("the timing helper", () => {
  it("writes one line per wait: its name, whole milliseconds, the machine, the build and when it began", async () => {
    const before = Date.now();
    const value = await measure("export: 1 s timeline", async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
      return "the file";
    });
    const after = Date.now();

    expect(value).toBe("the file");
    const lines = written();
    expect(lines).toHaveLength(1);
    const [line] = lines;
    expect(Object.keys(line).sort()).toEqual(["at", "build", "machine", "ms", "scenario"]);
    expect(line.scenario).toBe("export: 1 s timeline");
    expect(Number.isInteger(line.ms)).toBe(true);
    expect(line.ms).toBeGreaterThanOrEqual(20);
    expect(line.ms).toBeLessThan(10_000);
    expect(line.machine).toBe(os.hostname());
    expect(line.build).toMatch(/^([0-9a-f]{40}(\+dirty)?|unknown)$/);
    const began = Date.parse(line.at);
    expect(began).toBeGreaterThanOrEqual(before - 5);
    expect(began).toBeLessThanOrEqual(after);
    // What the helper writes is what the check reads: no line of its own is ever malformed.
    expect(parseResults(readFileSync(file, "utf8")).problems).toEqual([]);
  });

  it("records nothing for a wait that failed, and the failure still reaches the test", async () => {
    await expect(
      measure("export: 1 s timeline", async () => {
        throw new Error("the file never arrived");
      }),
    ).rejects.toThrow("the file never arrived");
    expect(written()).toEqual([]);
  });

  it("names the build from ARTDADDY_BUILD when it is set", () => {
    vi.stubEnv(BUILD_ENV, "0.29.1 installed");
    record("app start", 10);
    expect(written()[0].build).toBe("0.29.1 installed");
  });

  it("a timer records once when stopped, and never when it is not", () => {
    const forgotten = startTimer("never stopped");
    void forgotten;
    const wait = startTimer("import: one clip");
    expect(written()).toEqual([]);
    const line = wait.stop();
    expect(written()).toEqual([line]);
    expect(() => wait.stop()).toThrow(/already stopped/);
    expect(written()).toHaveLength(1);
    expect(written()[0].scenario).toBe("import: one clip");
  });

  it("keeps a wait timed by the app's own clock, dated from when it began", () => {
    const now = Date.now();
    record("app start: launch to usable", 1234.4);
    const [line] = written();
    expect(line.ms).toBe(1234);
    expect(Math.abs(Date.parse(line.at) - (now - 1234))).toBeLessThan(1000);
  });

  it("refuses a duration or a name that is not one, and writes nothing", async () => {
    for (const ms of [-1, Number.NaN, Number.POSITIVE_INFINITY, "12", null]) {
      expect(() => record("app start", ms as number)).toThrow(TypeError);
    }
    for (const name of ["", "   ", "two\nlines", 42, undefined]) {
      expect(() => record(name as string, 5)).toThrow(TypeError);
      expect(() => startTimer(name as string)).toThrow(TypeError);
    }
    await expect(measure("x", "not a function" as unknown as () => void)).rejects.toThrow(
      TypeError,
    );
    expect(written()).toEqual([]);
  });

  it("without ARTDADDY_TIMING_FILE writes one file per day under the system temp folder", () => {
    expect(timingFile({}, new Date(2026, 10, 26, 23, 59))).toBe(
      path.join(os.tmpdir(), "artdaddy-timing", "timing-2026-11-26.jsonl"),
    );
    expect(timingFile({ [TIMING_FILE_ENV]: "  " }, new Date(2026, 0, 5))).toBe(
      path.join(os.tmpdir(), "artdaddy-timing", "timing-2026-01-05.jsonl"),
    );
    expect(timingFile({ [TIMING_FILE_ENV]: "out/run.jsonl" })).toBe(path.resolve("out/run.jsonl"));
  });

  it("the TypeScript entry for Playwright specs is the same helper", () => {
    expect(typedEntry.measure).toBe(measure);
    expect(typedEntry.startTimer).toBe(startTimer);
    expect(typedEntry.record).toBe(record);
    expect(typedEntry.timingFile).toBe(timingFile);
  });

  it("several processes writing to one file at once leave only whole lines", async () => {
    const child = (tag: string) =>
      new Promise<number>((resolve) => {
        const p = spawn(
          process.execPath,
          [
            "--input-type=module",
            "-e",
            `const { record } = await import(${JSON.stringify(HELPER_URL)});
             for (let i = 0; i < 40; i++) record(${JSON.stringify(tag)} + " wait", i);`,
          ],
          {
            env: { ...process.env, [TIMING_FILE_ENV]: file, [BUILD_ENV]: "concurrent" },
            stdio: "ignore",
          },
        );
        p.on("exit", (code) => resolve(code ?? 1));
      });
    expect(await Promise.all(["a", "b", "c"].map(child))).toEqual([0, 0, 0]);
    const { entries, problems } = parseResults(readFileSync(file, "utf8"));
    expect(problems).toEqual([]);
    expect(entries).toHaveLength(120);
    for (const tag of ["a", "b", "c"]) {
      expect(entries.filter((e) => e.scenario === `${tag} wait`).map((e) => e.ms)).toEqual([
        ...Array(40).keys(),
      ]);
    }
  });
});

describe("reading a results file", () => {
  it("names every line that is not a measurement, with its number and why, and keeps the good ones", () => {
    const text = [
      JSON.stringify(entry("a", 100)),
      '{"scenario":"cut off","ms":1',
      "",
      JSON.stringify([1, 2]),
      JSON.stringify({ ...entry("b", 1), scenario: "  " }),
      JSON.stringify({ ...entry("c", 1), ms: "12" }),
      JSON.stringify({ ...entry("d", 1), ms: -3 }),
      JSON.stringify({ scenario: "e", ms: 1, machine: "LAB", at }),
      JSON.stringify({ scenario: "f", ms: 1, build: "abc", at }),
      JSON.stringify({ ...entry("g", 1), at: "yesterday" }),
      "   ",
      "null",
      "42",
      '"a line"',
      JSON.stringify({ ...entry("i", 1), scenario: 42 }),
      JSON.stringify({ ...entry("j", 1), machine: "  " }),
      JSON.stringify({ ...entry("k", 1), at: 1764190800000 }),
      JSON.stringify({ scenario: "l", machine: "LAB", build: "abc", at }),
      JSON.stringify({ ...entry("m", 1), at: 2026 }),
      JSON.stringify({ scenario: "n", ms: 1, machine: "LAB", build: "abc" }),
      JSON.stringify(entry("h", 200)),
    ].join("\r\n");
    const { entries, problems } = parseResults(text);
    expect(entries.map((e) => e.scenario)).toEqual(["a", "h"]);
    expect(problems.map((p) => [p.line, p.reason])).toEqual([
      [2, "not JSON"],
      [4, "not a JSON object"],
      [5, "no scenario name"],
      [6, '"ms" is not a duration: "12"'],
      [7, '"ms" is not a duration: -3'],
      [8, 'no "build"'],
      [9, 'no "machine"'],
      [10, '"at" is not a time: "yesterday"'],
      [12, "not a JSON object"],
      [13, "not a JSON object"],
      [14, "not a JSON object"],
      [15, "no scenario name"],
      [16, 'no "machine"'],
      [17, '"at" is not a time: 1764190800000'],
      [18, '"ms" is not a duration: missing'],
      [19, '"at" is not a time: 2026'],
      [20, '"at" is not a time: missing'],
    ]);
    expect(problems[0].text).toBe('{"scenario":"cut off","ms":1');
  });

  it("reads back exactly what was written, whatever the names and numbers", () => {
    const valid = fc.record({
      scenario: fc.string({ minLength: 1 }).filter((s) => s.trim().length > 0),
      ms: fc.nat(10_000_000),
      machine: fc.constantFrom("LAB", "runner-1"),
      build: fc.stringMatching(/^[0-9a-f]{40}$/),
      at: fc
        .date({ min: new Date(2020, 0, 1), max: new Date(2040, 0, 1), noInvalidDate: true })
        .map((d) => d.toISOString()),
    });
    fc.assert(
      fc.property(fc.array(valid, { maxLength: 30 }), (rows) => {
        const { entries, problems } = parseResults(jsonl(rows));
        expect(problems).toEqual([]);
        expect(entries).toEqual(rows);
      }),
    );
  });
});

describe("judging against the budgets", () => {
  it("a wait over its budget is SLOW, and says by how much", () => {
    const rows = compareTimings([entry("export", 1200)], budgetsOf({ export: 1000 }));
    expect(rows).toEqual([
      {
        scenario: "export",
        verdict: "SLOW",
        ms: 1200,
        budget: 1000,
        runs: 1,
        overMs: 200,
        overPct: 20,
      },
    ]);
    const text = formatComparison(rows, [], { entries: [entry("export", 1200)] }).join("\n");
    expect(text).toContain(
      "SLOW      export: 1200 ms, 200 ms (20%) over its 1000 ms budget (1 run)",
    );
    expect(text).toMatch(/Verdict: FAIL \(1 slow\)$/);
    expect(verdictOf(rows, []).ok).toBe(false);
  });

  it("a wait at or under its budget passes; one ms over does not", () => {
    const budgets = budgetsOf({ start: 1000 });
    expect(compareTimings([entry("start", 1000)], budgets)[0].verdict).toBe("PASS");
    expect(compareTimings([entry("start", 999)], budgets)[0].verdict).toBe("PASS");
    expect(compareTimings([entry("start", 1001)], budgets)[0].verdict).toBe("SLOW");
  });

  it("a wait with no budget is NEW, and does not fail the check on its own", () => {
    const rows = compareTimings([entry("import", 300)], new Map());
    expect(rows).toEqual([{ scenario: "import", verdict: "NEW", ms: 300, runs: 1 }]);
    expect(verdictOf(rows, [])).toMatchObject({ ok: true, new: 1 });
    expect(formatComparison(rows, []).join("\n")).toContain(
      "NEW       import: 300 ms (1 run), no budget yet",
    );
  });

  it("a budget nothing measured is MISSING and fails the check: its test did not run or stopped timing", () => {
    const rows = compareTimings([entry("start", 900)], budgetsOf({ start: 1000, export: 5000 }));
    expect(rows.map((r) => [r.scenario, r.verdict])).toEqual([
      ["export", "MISSING"],
      ["start", "PASS"],
    ]);
    expect(verdictOf(rows, [])).toMatchObject({ ok: false, missing: 1 });
  });

  it("a malformed line fails the check even when every wait passes", () => {
    const { entries, problems } = parseResults(
      `${JSON.stringify(entry("start", 900))}\nnot a line`,
    );
    const rows = compareTimings(entries, budgetsOf({ start: 1000 }));
    expect(verdictOf(rows, problems)).toMatchObject({ ok: false, malformed: 1, pass: 1 });
    expect(formatComparison(rows, problems, { entries }).join("\n")).toContain(
      "MALFORMED line 2: not JSON: not a line",
    );
  });

  it("nothing measured fails the check", () => {
    expect(verdictOf([], [])).toMatchObject({ ok: false, measured: 0 });
    expect(formatComparison([], []).at(-1)).toBe("Verdict: FAIL (nothing was measured)");
  });

  it("judges the median of the runs: one slow run of three is noise, two are not", () => {
    const budgets = budgetsOf({ export: 1000 });
    const runs = (...ms: number[]) => ms.map((m) => entry("export", m));
    expect(compareTimings(runs(900, 950, 4000), budgets)[0]).toMatchObject({
      verdict: "PASS",
      ms: 950,
      runs: 3,
    });
    expect(compareTimings(runs(900, 1500, 4000), budgets)[0]).toMatchObject({
      verdict: "SLOW",
      ms: 1500,
    });
  });

  it("SLOW exactly when the median is over the budget", () => {
    fc.assert(
      fc.property(
        fc.array(fc.nat(100_000), { minLength: 1, maxLength: 9 }),
        fc.integer({ min: 1, max: 100_000 }),
        (ms, budget) => {
          const [row] = compareTimings(
            ms.map((m) => entry("w", m)),
            budgetsOf({ w: budget }),
          );
          expect(row.verdict).toBe(median(ms) > budget ? "SLOW" : "PASS");
        },
      ),
    );
  });

  it("the median lies between the fastest and the slowest run, in any order", () => {
    fc.assert(
      fc.property(fc.array(fc.nat(1_000_000), { minLength: 1, maxLength: 15 }), (values) => {
        const m = median(values);
        expect(m).toBeGreaterThanOrEqual(Math.min(...values));
        expect(m).toBeLessThanOrEqual(Math.max(...values));
        expect(median([...values].reverse())).toBe(m);
      }),
    );
    expect(median([4, 1, 3, 2])).toBe(2.5);
    expect(() => median([])).toThrow(new RangeError("the median of no values"));
  });

  it("lists the worst first: SLOW, MISSING, NEW, PASS, then by name", () => {
    const rows = compareTimings(
      [
        entry("z pass", 10),
        entry("a pass", 10),
        entry("e slow", 30),
        entry("y new", 5),
        entry("b slow", 20),
        entry("c new", 5),
        entry("m slow", 40),
      ],
      budgetsOf({
        "z pass": 100,
        "a pass": 100,
        "e slow": 10,
        "x missing": 50,
        "b slow": 10,
        "d missing": 50,
        "m slow": 1,
      }),
    );
    expect(rows.map((r) => `${r.verdict} ${r.scenario}`)).toEqual([
      "SLOW b slow",
      "SLOW e slow",
      "SLOW m slow",
      "MISSING d missing",
      "MISSING x missing",
      "NEW c new",
      "NEW y new",
      "PASS a pass",
      "PASS z pass",
    ]);
    expect(verdictOf(rows, [])).toEqual({
      ok: false,
      measured: 7,
      malformed: 0,
      pass: 2,
      slow: 3,
      new: 2,
      missing: 2,
    });
  });

  it("writes the report a person reads: who measured, each wait, each bad line, and why it fails", () => {
    const entries = [
      { ...entry("start", 900), build: "ce2f1195fa89de0a2a4d47c77313b756ed0d5b94+dirty" },
      entry("start", 1000, "LAPTOP"),
      entry("start", 1100),
      entry("export", 1300),
      entry("import", 70),
    ];
    const long = `{"scenario":"${"x".repeat(200)}"`;
    const problems = [{ line: 9, reason: "not JSON", text: long }];
    const rows = compareTimings(
      entries,
      budgetsOf({ start: 1000, export: 1000, transcribe: 9000 }),
    );
    expect(formatComparison(rows, problems, { entries, source: "nightly.jsonl" })).toEqual([
      "Timing: 5 measurement(s) of 3 wait(s) on LAB, LAPTOP, build ce2f1195fa89+dirty, abc (nightly.jsonl)",
      "  note: measurements from 2 machines; the budgets are for one PC",
      "  SLOW      export: 1300 ms, 300 ms (30%) over its 1000 ms budget (1 run)",
      "  MISSING   transcribe: budget 9000 ms, not measured in this run",
      "  NEW       import: 70 ms (1 run), no budget yet",
      "  PASS      start: 1000 ms, budget 1000 ms (3 runs)",
      `  MALFORMED line 9: not JSON: ${long.slice(0, 160)}...`,
      "Verdict: FAIL (1 slow, 1 missing, 1 malformed); 1 new wait(s) with no budget",
    ]);
    expect(
      formatComparison(compareTimings([entry("start", 999)], budgetsOf({ start: 1000 })), [], {
        entries: [{ ...entry("start", 999), build: "debug build 0.29.1" }],
        reportOnly: true,
      }),
    ).toEqual([
      "Timing: 1 measurement(s) of 1 wait(s) on LAB, build debug build 0.29.1",
      "  PASS      start: 999 ms, budget 1000 ms (1 run)",
      "Verdict (report only, never fails here): PASS",
    ]);
    const tagged = `release-${"a".repeat(40)}`;
    expect(
      formatComparison([], [], { entries: [{ ...entry("start", 1), build: tagged }] })[0],
    ).toBe(`Timing: 1 measurement(s) of 1 wait(s) on LAB, build ${tagged}`);
  });

  it("shows a bad line whole up to 160 characters, and cuts a longer one", () => {
    const at160 = "y".repeat(160);
    const lines = formatComparison(
      [],
      [
        { line: 3, reason: "not JSON", text: "not a line" },
        { line: 4, reason: "not JSON", text: at160 },
        { line: 5, reason: "not JSON", text: `${at160}z` },
      ],
    );
    expect(lines.slice(1, 4)).toEqual([
      "  MALFORMED line 3: not JSON: not a line",
      `  MALFORMED line 4: not JSON: ${at160}`,
      `  MALFORMED line 5: not JSON: ${at160}...`,
    ]);
  });
});

describe("the compare command", () => {
  const run = (args: string[], env: Record<string, string | undefined> = {}) => {
    const base: Record<string, string | undefined> = { ...process.env };
    delete base.CI;
    return spawnSync(process.execPath, [SCRIPT, "compare", ...args], {
      env: { ...base, ...env },
      encoding: "utf8",
    });
  };
  const write = (name: string, text: string) => {
    const p = path.join(dir, name);
    writeFileSync(p, text);
    return p;
  };

  it("fails on the lab PC when a wait is SLOW, and only reports it in CI or with --report-only", () => {
    const results = write("r.jsonl", jsonl([entry("export", 1300)]));
    const budgets = write("b.json", JSON.stringify({ export: 1000 }));

    const lab = run([results, "--budgets", budgets]);
    expect(lab.status).toBe(1);
    expect(lab.stdout).toContain("SLOW      export: 1300 ms, 300 ms (30%) over its 1000 ms budget");

    for (const quiet of [
      run([results, "--budgets", budgets, "--report-only"]),
      run([results, "--budgets", budgets], { CI: "true" }),
    ]) {
      expect(quiet.status).toBe(0);
      expect(quiet.stdout).toContain("SLOW      export: 1300 ms");
      expect(quiet.stdout).toContain("Verdict (report only, never fails here): FAIL (1 slow)");
    }
  });

  it("passes when every budgeted wait is within budget, and writes the report it printed", () => {
    const results = write(
      "r.jsonl",
      jsonl([entry("export", 900), entry("start", 2000), entry("import", 5)]),
    );
    const budgets = write("b.json", JSON.stringify({ export: 1000, start: 2000 }));
    const report = path.join(dir, "report.txt");
    const out = run([results, "--budgets", budgets, "--report", report]);
    expect(out.status).toBe(0);
    expect(out.stdout).toContain("Verdict: PASS; 1 new wait(s) with no budget");
    expect(readFileSync(report, "utf8").trim()).toBe(out.stdout.trim());
  });

  it("fails on a malformed line and names it", () => {
    const results = write(
      "r.jsonl",
      `${JSON.stringify(entry("export", 900))}\n{"scenario":"export","ms":"fast"}\n`,
    );
    const budgets = write("b.json", JSON.stringify({ export: 1000 }));
    const out = run([results, "--budgets", budgets]);
    expect(out.status).toBe(1);
    expect(out.stdout).toContain(`MALFORMED line 2: "ms" is not a duration: "fast"`);
  });

  it("fails when there is no results file at all, and refuses a malformed budgets file", () => {
    const budgets = write("b.json", JSON.stringify({ export: 1000 }));
    const none = run([path.join(dir, "missing.jsonl"), "--budgets", budgets]);
    expect(none.status).toBe(1);
    expect(none.stdout).toContain("nothing was measured");

    const results = write("r.jsonl", jsonl([entry("export", 900)]));
    const bad = run([
      results,
      "--budgets",
      write("bad.json", JSON.stringify({ export: "1s", start: 0 })),
    ]);
    expect(bad.status).toBe(2);
    expect(bad.stderr).toContain(
      '"export": the budget is not a positive number of milliseconds ("1s")',
    );
    expect(bad.stderr).toContain(
      '"start": the budget is not a positive number of milliseconds (0)',
    );
  });

  // What the run wrote beside the results (the runs file): each test's run, the lanes not run, the problems.
  const runsBeside = (results: string, rows: unknown[]) =>
    writeFileSync(runsFileFor(results), `${jsonl(rows)}\n`);

  it("names what was stopped, failed or not run beside the times, and fails on it", () => {
    const results = write("night.jsonl", jsonl([entry("good wait", 900)]));
    const budgets = write("b.json", JSON.stringify({ "good wait": 1000, "slow spec wait": 1000 }));
    runsBeside(results, [
      {
        type: "test",
        lane: "browser",
        round: 1,
        name: "e2e/ui/a/good.spec.ts",
        ran: true,
        ok: true,
        seconds: 30,
      },
      {
        type: "test",
        lane: "browser",
        round: 1,
        name: "e2e/ui/a/slow.spec.ts",
        ran: true,
        ok: false,
        stopped: true,
        why: "stopped at its 4-minute limit",
        seconds: 240,
      },
      {
        type: "test",
        lane: "browser",
        round: 1,
        name: "e2e/ui/a/later.spec.ts",
        ran: false,
        ok: false,
        why: "the lane reached its 90-minute limit",
      },
      {
        type: "test",
        lane: "desktop",
        round: 1,
        name: "e2e/desktop/busy.desktop.mjs",
        ran: true,
        ok: false,
        why: "exit 1",
        seconds: 12.5,
      },
    ]);
    const out = run([results, "--budgets", budgets]);
    expect(out.status).toBe(1);
    const lines = out.stdout.trim().split(/\r?\n/);
    expect(lines).toContain(
      "  FAILED    desktop round 1: e2e/desktop/busy.desktop.mjs: exit 1 (12.5 s)",
    );
    expect(lines).toContain(
      "  STOPPED   browser round 1: e2e/ui/a/slow.spec.ts: stopped at its 4-minute limit (240 s)",
    );
    expect(lines).toContain(
      "  NOT RUN   browser round 1, 1 spec: the lane reached its 90-minute limit",
    );
    expect(lines).toContain("      e2e/ui/a/later.spec.ts");
    // The wait a stopped spec would have timed is not judged missing: its test did not finish.
    expect(lines).toContain(
      "  NOT TIMED slow spec wait: budget 1000 ms, not timed: the run did not finish",
    );
    expect(lines.at(-1)).toBe(
      "Verdict: FAIL (1 of 1 desktop runs failed (busy), 1 of 3 browser specs stopped at a time limit (slow), " +
        "1 of 3 browser specs not run); 1 budgeted wait(s) not timed",
    );

    const ci = run([results, "--budgets", budgets], { CI: "true" });
    expect(ci.status).toBe(0);
    expect(ci.stdout).toContain(
      "Verdict (report only, never fails here): FAIL (1 of 1 desktop runs failed (busy)",
    );
  });

  it("says NOT RUN, and why, when a run could time nothing; a missing results file alone still says FAIL", () => {
    const results = path.join(dir, "night.jsonl");
    const budgets = write("b.json", JSON.stringify({ export: 1000, start: 2000 }));
    const before = run([results, "--budgets", budgets]);
    expect(before.stdout).toContain("Verdict: FAIL (nothing was measured)");

    runsBeside(results, [
      {
        type: "lane",
        lane: "all",
        ran: false,
        why: "2 packages differ from package-lock.json: @napi-rs/canvas, @rollup/rollup-win32-x64-msvc",
        details: [
          "@napi-rs/canvas is missing, the lock says 0.1.100",
          "rollup/node_modules/@rollup/rollup-win32-x64-msvc is missing, the lock says 4.63.1",
        ],
      },
    ]);
    const out = run([results, "--budgets", budgets]);
    expect(out.status).toBe(1);
    expect(out.stdout).toContain(
      "  NOT RUN   all lanes: 2 packages differ from package-lock.json: @napi-rs/canvas, @rollup/rollup-win32-x64-msvc\n" +
        "      @napi-rs/canvas is missing, the lock says 0.1.100\n" +
        "      rollup/node_modules/@rollup/rollup-win32-x64-msvc is missing, the lock says 4.63.1\n",
    );
    expect(out.stdout).not.toMatch(/NOT TIMED|MISSING/);
    expect(out.stdout.trim().split(/\r?\n/).at(-1)).toBe(
      "Verdict: NOT RUN (no result: 2 packages differ from package-lock.json: @napi-rs/canvas, " +
        "@rollup/rollup-win32-x64-msvc); 2 budgeted wait(s) not timed",
    );
  });

  it("passes a run whose tests all ran, and fails one with a problem or a runs line that is not a record", () => {
    const results = write("night.jsonl", jsonl([entry("export", 900)]));
    const budgets = write("b.json", JSON.stringify({ export: 1000 }));
    const ran = {
      type: "test",
      lane: "desktop",
      round: 1,
      name: "e2e/desktop/exportDest.desktop.mjs",
      ran: true,
      ok: true,
      seconds: 50,
    };
    runsBeside(results, [ran]);
    const good = run([results, "--budgets", budgets]);
    expect(good.status).toBe(0);
    expect(good.stdout).toContain("Verdict: PASS");

    runsBeside(results, [
      ran,
      { type: "problem", why: "the artdaddy:// sign-in link changed during the run" },
    ]);
    const problem = run([results, "--budgets", budgets]);
    expect(problem.status).toBe(1);
    expect(problem.stdout).toContain(
      "  PROBLEM   the artdaddy:// sign-in link changed during the run",
    );
    expect(problem.stdout).toContain("Verdict: FAIL (1 problem(s))");

    runsBeside(results, [ran, { type: "lane", lane: "browser", ran: false }]);
    const bad = run([results, "--budgets", budgets]);
    expect(bad.status).toBe(1);
    expect(bad.stdout).toContain(`MALFORMED runs line 2: no "why"`);
    expect(bad.stdout).toContain("Verdict: FAIL (1 malformed)");
  });
});

describe("calibrating budgets", () => {
  it("reads a budgets file strictly, naming each wrong budget", () => {
    expect(parseBudgets('{"start": 1000, "export": 2500.5}')).toEqual({
      budgets: budgetsOf({ start: 1000, export: 2500.5 }),
      problems: [],
    });
    expect(parseBudgets("{start: 1000}").problems).toEqual([expect.stringMatching(/^not JSON \(/)]);
    for (const text of ["[]", "null", "42", '"text"']) {
      expect(parseBudgets(text)).toEqual({
        budgets: new Map(),
        problems: ["not an object of scenario name -> milliseconds"],
      });
    }
    const { budgets, problems } = parseBudgets(
      JSON.stringify({ "  ": 5, zero: 0, minus: -5, text: "5", none: null, ok: 7 }),
    );
    expect([...budgets]).toEqual([["ok", 7]]);
    expect(problems).toEqual([
      "a budget with no scenario name",
      '"zero": the budget is not a positive number of milliseconds (0)',
      '"minus": the budget is not a positive number of milliseconds (-5)',
      '"text": the budget is not a positive number of milliseconds ("5")',
      '"none": the budget is not a positive number of milliseconds (null)',
    ]);
  });

  it("writes the budgets file sorted by name, whatever order the waits came in", () => {
    expect(
      formatBudgets(
        new Map([
          ["a wait", 1],
          ["C wait", 3],
          ["b wait", 2],
        ]),
      ),
    ).toBe('{\n  "C wait": 3,\n  "a wait": 1,\n  "b wait": 2\n}\n');
  });

  it("gives a new wait the median of its runs plus 20%, in whole milliseconds", () => {
    const { budgets, added } = calibrateBudgets(
      [entry("export", 100), entry("export", 110), entry("export", 1000)],
      new Map(),
    );
    expect(budgets.get("export")).toBe(132);
    expect(added).toEqual([{ scenario: "export", ms: 110, budget: 132, runs: 3 }]);
    // 5 x 1.2 is 6.000000000000001 in floating point: still 6.
    expect(
      calibrateBudgets(
        [5, 5, 5].map((ms) => entry("tiny", ms)),
        new Map(),
      ).budgets.get("tiny"),
    ).toBe(6);
    expect(
      calibrateBudgets(
        [0, 0, 0].map((ms) => entry("instant", ms)),
        new Map(),
      ).budgets.get("instant"),
    ).toBe(1);
  });

  it("never changes a budget that exists, however the wait measures now", () => {
    const owners = budgetsOf({ export: 500 });
    const { budgets, kept, added } = calibrateBudgets(
      [900, 950, 1000].map((ms) => entry("export", ms)),
      owners,
    );
    expect(budgets.get("export")).toBe(500);
    expect(added).toEqual([]);
    expect(kept).toEqual([{ scenario: "export", budget: 500, ms: 950, runs: 3 }]);
  });

  it("needs three runs of a wait, and only this machine's", () => {
    const result = calibrateBudgets(
      [
        entry("a", 100),
        entry("a", 100),
        entry("b", 100, "OTHER"),
        entry("b", 100, "OTHER"),
        entry("b", 100, "OTHER"),
      ],
      new Map(),
      { machine: "LAB" },
    );
    expect([...result.budgets.keys()]).toEqual([]);
    expect(result.tooFew).toEqual([{ scenario: "a", runs: 2 }]);
    expect(result.otherMachines).toBe(3);
  });

  it("a fresh budget is 20% over the median, never less, and passes the runs it came from", () => {
    fc.assert(
      fc.property(fc.array(fc.nat(600_000), { minLength: 3, maxLength: 9 }), (ms) => {
        const entries = ms.map((m) => entry("w", m));
        const { budgets } = calibrateBudgets(entries, new Map());
        const budget = budgets.get("w")!;
        const m = median(ms);
        expect(Number.isInteger(budget)).toBe(true);
        expect(budget).toBeGreaterThanOrEqual(Math.max(1, m * 1.2 - 1e-6));
        expect(budget).toBeLessThan(Math.max(1, m * 1.2) + 1);
        expect(compareTimings(entries, budgets)[0].verdict).toBe("PASS");
        expect(parseBudgets(formatBudgets(budgets))).toEqual({ budgets, problems: [] });
      }),
    );
  });

  it("the committed budgets file is valid: a positive whole number of milliseconds per wait", () => {
    const text = readFileSync(BUDGETS_FILE, "utf8");
    const { budgets, problems } = parseBudgets(text);
    expect(problems).toEqual([]);
    for (const [scenario, ms] of budgets) expect(Number.isInteger(ms), scenario).toBe(true);
    expect(formatBudgets(budgets)).toBe(text.replace(/\r\n/g, "\n"));
  });
});

describe("finding and running the timed tests", () => {
  it("knows a test is timed by its import of the shared helper", () => {
    expect(importsTiming(`import { measure } from "../lib/timing";`)).toBe(true);
    expect(importsTiming(`import { record } from "../../lib/timing.mjs";`)).toBe(true);
    expect(importsTiming(`import { startTimer } from '../lib/timing.ts';`)).toBe(true);
    expect(importsTiming(`import {\n  measure,\n} from  "./lib/timing.mjs";`)).toBe(true);
    expect(importsTiming(`import { measure } from "../../../e2e/lib/timing";`)).toBe(true);
    expect(importsTiming(`import { measure } from "../lib/timingHelpers";`)).toBe(false);
    expect(importsTiming(`import { measure } from "../lib/timing.js";`)).toBe(false);
    expect(importsTiming(`import { measure } from "lib/timing";`)).toBe(false);
    expect(importsTiming(`import { measure } from "../lib/timing/index";`)).toBe(false);
    expect(importsTiming(`import { performance } from "node:perf_hooks";`)).toBe(false);
  });

  it("finds the two worked examples, so the nightly run cannot silently stop running them", () => {
    const { desktop } = discoverTimedTests(ROOT);
    const names = desktop.map((f) => path.basename(f));
    expect(names).toContain("previewColdStart.desktop.mjs");
    expect(names).toContain("exportDest.desktop.mjs");
  });

  it("a test that fails, records nothing or hangs is a failed run, and only good runs' times count", async () => {
    const root = path.join(dir, "repo");
    const lanes = path.join(root, "e2e", "desktop");
    mkdirSync(lanes, { recursive: true });
    mkdirSync(path.join(root, "e2e", "lib"), { recursive: true });
    writeFileSync(
      path.join(root, "e2e", "lib", "timing.mjs"),
      `export * from ${JSON.stringify(HELPER_URL)};\n`,
    );
    const lane = (name: string, body: string) =>
      writeFileSync(
        path.join(lanes, name),
        `import { record } from "../lib/timing.mjs";\n${body}\n`,
      );
    lane("a-good.desktop.mjs", `record("good wait", 100);`);
    lane("b-fails.desktop.mjs", `record("failing wait", 100); process.exit(1);`);
    lane("c-silent.desktop.mjs", `void record;`);
    lane("d-hangs.desktop.mjs", `setInterval(() => {}, 1000);`);
    writeFileSync(path.join(lanes, "e-untimed.desktop.mjs"), `process.exit(1);\n`);

    const results = path.join(dir, "run.jsonl");
    // A named build spares each lane two git calls, so a busy machine cannot push a good lane past the timeout.
    vi.stubEnv(BUILD_ENV, "test");
    const out = await runTimedTests({
      root,
      runs: 2,
      lanes: ["desktop"],
      results,
      timeoutMs: 8000,
      log: () => {},
      stdio: "ignore",
    });

    const byName = (n: string) => out.outcomes.filter((o) => o.name.endsWith(n));
    expect(out.outcomes).toHaveLength(8);
    expect(byName("a-good.desktop.mjs").map((o) => o.ok)).toEqual([true, true]);
    expect(byName("b-fails.desktop.mjs").map((o) => o.why)).toEqual(["exit 1", "exit 1"]);
    expect(byName("c-silent.desktop.mjs").map((o) => o.why)).toEqual([
      "passed but recorded no timing",
      "passed but recorded no timing",
    ]);
    expect(byName("d-hangs.desktop.mjs").every((o) => !o.ok && o.why.startsWith("timed out"))).toBe(
      true,
    );
    expect(out.outcomes.some((o) => o.name.includes("e-untimed"))).toBe(false);
    // Rounds go across the tests, not one test N times in a row.
    expect(out.outcomes.map((o) => o.round)).toEqual([1, 1, 1, 1, 2, 2, 2, 2]);
    const counted = out.outcomes
      .filter((o) => o.ok)
      .flatMap((o) => o.entries.map((e) => e.scenario));
    expect(counted).toEqual(["good wait", "good wait"]);
    expect(
      parseResults(readFileSync(results, "utf8"))
        .entries.map((e) => e.scenario)
        .sort(),
    ).toEqual(["failing wait", "failing wait", "good wait", "good wait"]);
  }, 60_000);

  it("says when the browser lane cannot run instead of passing it by", async () => {
    const root = path.join(dir, "repo");
    mkdirSync(path.join(root, "e2e", "ui"), { recursive: true });
    writeFileSync(
      path.join(root, "e2e", "ui", "a.spec.ts"),
      `import { measure } from "../lib/timing";\n`,
    );
    const out = await runTimedTests({
      root,
      runs: 1,
      lanes: ["browser"],
      results: path.join(dir, "r.jsonl"),
      log: () => {},
    });
    expect(out.outcomes).toEqual([]);
    expect(out.notRun).toEqual([expect.stringContaining("@playwright/test is not installed")]);
  });

  // A repository with the shared timing helper and the timed desktop lanes given (name -> body after the import).
  const desktopRepo = (lanes: Record<string, string>) => {
    const root = path.join(dir, "repo");
    mkdirSync(path.join(root, "e2e", "lib"), { recursive: true });
    mkdirSync(path.join(root, "e2e", "desktop"), { recursive: true });
    writeFileSync(
      path.join(root, "e2e", "lib", "timing.mjs"),
      `export * from ${JSON.stringify(HELPER_URL)};\n`,
    );
    for (const [name, body] of Object.entries(lanes)) {
      writeFileSync(
        path.join(root, "e2e", "desktop", name),
        `import { record } from "../lib/timing.mjs";\n${body}\nrecord(${JSON.stringify(name)}, 10);\n`,
      );
    }
    return root;
  };

  it("times nothing on packages that are not the lock's, names each, and times once they are", async () => {
    const root = desktopRepo({ "a.desktop.mjs": "" });
    writeFileSync(
      path.join(root, "package-lock.json"),
      JSON.stringify({
        lockfileVersion: 3,
        packages: {
          "": {},
          "node_modules/a": { version: "2.0.0" },
          "node_modules/b": { version: "1.0.0" },
          // npm ci leaves out an optional package for another system, so its absence is no difference
          "node_modules/elsewhere": { version: "1.0.0", optional: true, os: ["aix"] },
        },
      }),
    );
    const install = (name: string, version: string) => {
      mkdirSync(path.join(root, "node_modules", name), { recursive: true });
      writeFileSync(
        path.join(root, "node_modules", name, "package.json"),
        JSON.stringify({ name, version }),
      );
    };
    install("a", "1.0.0");
    install("b", "1.0.0");
    vi.stubEnv(BUILD_ENV, "test");
    const results = path.join(dir, "night.jsonl");
    const night = () =>
      runTimedTests({
        root,
        runs: 1,
        lanes: ["browser", "desktop"],
        results,
        checkPackages: true,
        log: () => {},
        stdio: "ignore",
      });

    const refused = await night();
    expect(refused.outcomes).toEqual([]);
    expect(existsSync(results)).toBe(false);
    const verdict = spawnSync(
      process.execPath,
      [SCRIPT, "compare", results, "--budgets", path.join(dir, "none.json")],
      { encoding: "utf8", env: { ...process.env, CI: "" } },
    );
    expect(verdict.status).toBe(1);
    expect(verdict.stdout).toContain(
      "  NOT RUN   browser and desktop lanes: 1 package differs from package-lock.json: a\n" +
        "      a 1.0.0, the lock says 2.0.0\n",
    );
    expect(verdict.stdout).toContain(
      "Verdict: NOT RUN (no result: 1 package differs from package-lock.json: a)",
    );

    install("a", "2.0.0");
    const timed = await night();
    expect(timed.outcomes.map((o) => o.ok)).toEqual([true]);
    expect(parseResults(readFileSync(results, "utf8")).entries.map((e) => e.scenario)).toEqual([
      "a.desktop.mjs",
    ]);
  }, 60_000);

  it("gives the desktop lanes WebSocket on Node 20, and runs a lane that rebuilds the app after every round of the others", async () => {
    const root = desktopRepo({
      // the lanes talk to the app's webview over a WebSocket
      "a-socket.desktop.mjs": `if (typeof WebSocket !== "function") { console.error("WebSocket is not defined"); process.exit(1); }`,
      // as busy.desktop.mjs does: it builds an app of its own over the dev build the other lanes start (#523)
      "b-builds.desktop.mjs": `const buildShell = () => {};\nbuildShell();`,
      "c-plain.desktop.mjs": "",
    });
    vi.stubEnv(BUILD_ENV, "test");
    const out = await runTimedTests({
      root,
      runs: 2,
      lanes: ["desktop"],
      results: path.join(dir, "r.jsonl"),
      log: () => {},
      stdio: "ignore",
    });
    expect(
      out.outcomes.map((o) => `${o.round} ${path.basename(o.name)} ${o.ok ? "ok" : o.why}`),
    ).toEqual([
      "1 a-socket.desktop.mjs ok",
      "1 c-plain.desktop.mjs ok",
      "2 a-socket.desktop.mjs ok",
      "2 c-plain.desktop.mjs ok",
      "1 b-builds.desktop.mjs ok",
      "2 b-builds.desktop.mjs ok",
    ]);
  }, 60_000);

  it("stops a desktop lane at the lanes' end time, and begins none after it", async () => {
    const root = desktopRepo({
      "a-hangs.desktop.mjs": "setInterval(() => {}, 1000);",
      "b-plain.desktop.mjs": "",
    });
    vi.stubEnv(BUILD_ENV, "test");
    const results = path.join(dir, "r.jsonl");
    await runTimedTests({
      root,
      runs: 2,
      lanes: ["desktop"],
      results,
      timeoutMs: 15_000,
      endBy: Date.now() + 4000,
      log: () => {},
      stdio: "ignore",
    });
    const { tests } = parseRuns(readFileSync(runsFileFor(results), "utf8"));
    expect(tests.map((test) => [test.round, test.name, test.ran])).toEqual([
      [1, "e2e/desktop/a-hangs.desktop.mjs", true],
      [1, "e2e/desktop/b-plain.desktop.mjs", false],
      [2, "e2e/desktop/a-hangs.desktop.mjs", false],
      [2, "e2e/desktop/b-plain.desktop.mjs", false],
    ]);
    expect(tests[0]).toMatchObject({
      ok: false,
      stopped: true,
      why: expect.stringMatching(/^stopped when the lanes reached their end time \(\d\d:\d\d\)$/),
    });
    expect(tests[0].seconds).toBeLessThan(15);
    for (const test of tests.slice(1))
      expect(test.why).toMatch(/^the lanes reached their end time \(\d\d:\d\d\)$/);
    // the lane after the stopped one never began, so it measured nothing
    expect(readFileSync(results, "utf8")).not.toContain("b-plain.desktop.mjs");
  }, 60_000);

  it("knows the real busy lane rebuilds the app the worked examples start, so it runs after them", () => {
    const late = discoverTimedTests(ROOT)
      .desktop.filter((f) => buildsItsOwnApp(readFileSync(f, "utf8")))
      .map((f) => path.basename(f));
    expect(late).toContain("busy.desktop.mjs");
    expect(late).not.toContain("previewColdStart.desktop.mjs");
    expect(late).not.toContain("exportDest.desktop.mjs");
  });
});

describe("the browser lane's time limits", () => {
  // Playwright's cli.js as the lane sees it: it runs the specs named on its command line, in that order, and tells the
  // reporter given with --reporter=list,<file> what a real run would. A spec's "STANDIN: <what>" line says what it
  // does: pass (records a wait), fail, hang (begins and never ends), exit (Playwright dies in it) or starthang
  // (Playwright never reaches its first test, as when its page server does not come up). Like Playwright, it names each
  // spec by its real path.
  const STANDIN = [
    `"use strict";`,
    `const fs = require("node:fs");`,
    `const path = require("node:path");`,
    `const args = process.argv.slice(2);`,
    `const specs = args.slice(1).filter((a) => !a.startsWith("--"));`,
    `fs.appendFileSync(process.env.STANDIN_STARTS, JSON.stringify({ pid: process.pid, args, specs }) + "\\n");`,
    `const reporters = (args.find((a) => a.startsWith("--reporter=")) || "--reporter=").slice(11).split(",");`,
    `const Reporter = require(reporters.find((r) => r !== "list"));`,
    `const reporter = new Reporter();`,
    `const files = specs.map((s) => fs.realpathSync(path.resolve(s)));`,
    `const what = files.map((f) => (/STANDIN: (\\w+)/.exec(fs.readFileSync(f, "utf8")) || [])[1]);`,
    `const forever = () => new Promise(() => setInterval(() => {}, 1000));`,
    `const sleep = (ms) => new Promise((r) => setTimeout(r, ms));`,
    `(async () => {`,
    `  if (what.includes("starthang")) await forever();`,
    `  reporter.onBegin();`,
    `  let failed = false;`,
    `  for (let i = 0; i < files.length; i += 1) {`,
    `    const test = { id: path.basename(files[i]) + "#1", location: { file: files[i] }, expectedStatus: "passed" };`,
    `    reporter.onTestBegin(test, { retry: 0 });`,
    `    if (what[i] === "hang") await forever();`,
    `    if (what[i] === "exit") process.exit(1);`,
    `    await sleep(50);`,
    `    if (what[i] === "pass") fs.appendFileSync(process.env.ARTDADDY_TIMING_FILE, JSON.stringify({ scenario: path.basename(files[i]), ms: 5, machine: "LAB", build: "test", at: new Date().toISOString() }) + "\\n");`,
    `    failed = failed || what[i] === "fail";`,
    `    reporter.onTestEnd(test, { retry: 0, status: what[i] === "fail" ? "failed" : "passed" });`,
    `  }`,
    `  reporter.onEnd({ status: failed ? "failed" : "passed" });`,
    `  process.exit(failed ? 1 : 0);`,
    `})();`,
  ].join("\n");

  const repo = (specs: Record<string, string>) => {
    const root = path.join(dir, "repo");
    mkdirSync(path.join(root, "e2e", "lib"), { recursive: true });
    mkdirSync(path.join(root, "e2e", "ui"), { recursive: true });
    writeFileSync(
      path.join(root, "e2e", "lib", "timing.mjs"),
      `export * from ${JSON.stringify(HELPER_URL)};\n`,
    );
    for (const [name, what] of Object.entries(specs)) {
      writeFileSync(
        path.join(root, "e2e", "ui", name),
        `import { measure } from "../lib/timing";\n// STANDIN: ${what}\n`,
      );
    }
    const cli = path.join(root, "node_modules", "@playwright", "test");
    mkdirSync(cli, { recursive: true });
    writeFileSync(path.join(cli, "package.json"), JSON.stringify({ name: "@playwright/test" }));
    writeFileSync(path.join(cli, "cli.js"), STANDIN);
    return root;
  };

  const lane = async (root: string, specLimits: object | string, endBy?: number) => {
    const results = path.join(dir, "night.jsonl");
    const startsFile = path.join(dir, "playwright-starts.jsonl");
    vi.stubEnv("STANDIN_STARTS", startsFile);
    const said: string[] = [];
    const out = await runTimedTests({
      root,
      runs: 1,
      lanes: ["browser"],
      results,
      specLimits,
      pollMs: 50,
      endBy,
      log: (line: string) => said.push(line),
      stdio: "ignore",
    });
    const runs = parseRuns(readFileSync(runsFileFor(results), "utf8"));
    const starts: { pid: number; args: string[]; specs: string[] }[] = existsSync(startsFile)
      ? readFileSync(startsFile, "utf8")
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line))
      : [];
    const spec = (name: string) => runs.tests.find((test) => test.name === `e2e/ui/${name}`);
    return { out, runs, starts, spec, said, results };
  };

  it("stops a spec at its own limit and runs the specs after it in a new Playwright, not the ones before", async () => {
    const root = repo({
      "a.spec.ts": "pass",
      "b.spec.ts": "hang",
      "c.spec.ts": "pass",
      "d.spec.ts": "fail",
    });
    const { out, starts, spec, said, results } = await lane(root, {
      default: 1,
      start: 0.5,
      lane: 2,
      specs: { "e2e/ui/b.spec.ts": 0.02 },
    });
    expect(
      starts.map((start) => start.specs),
      said.join("\n"),
    ).toEqual([
      ["e2e/ui/a.spec.ts", "e2e/ui/b.spec.ts", "e2e/ui/c.spec.ts", "e2e/ui/d.spec.ts"],
      ["e2e/ui/c.spec.ts", "e2e/ui/d.spec.ts"],
    ]);
    expect(starts[0].args).toContain("--project=chromium");
    expect(spec("a.spec.ts")).toMatchObject({ ran: true, ok: true });
    expect(spec("b.spec.ts")).toMatchObject({
      ran: true,
      ok: false,
      stopped: true,
      why: "stopped at its 0.02-minute limit",
    });
    expect(spec("b.spec.ts")?.seconds).toBeGreaterThanOrEqual(1.2);
    expect(spec("c.spec.ts")).toMatchObject({ ran: true, ok: true });
    expect(spec("d.spec.ts")).toMatchObject({ ran: true, ok: false, why: "1 of 1 tests failed" });
    // The stopped Playwright is not left running.
    expect(() => process.kill(starts[0].pid, 0)).toThrow();
    expect(parseResults(readFileSync(results, "utf8")).entries.map((e) => e.scenario)).toEqual([
      "a.spec.ts",
      "c.spec.ts",
    ]);
    expect(out.outcomes).toEqual([
      expect.objectContaining({
        ok: false,
        why: "1 spec(s) stopped at a time limit, 1 spec(s) failed",
      }),
    ]);
  }, 60_000);

  it("ends the round at the lane's limit: the spec running then is stopped, the ones after it not run", async () => {
    const root = repo({ "a.spec.ts": "pass", "b.spec.ts": "hang", "c.spec.ts": "pass" });
    const { starts, spec, said } = await lane(root, {
      default: 5,
      start: 0.5,
      lane: 0.1,
      specs: {},
    });
    expect(starts, said.join("\n")).toHaveLength(1);
    expect(spec("a.spec.ts")).toMatchObject({ ran: true, ok: true });
    expect(spec("b.spec.ts")).toMatchObject({
      ran: true,
      ok: false,
      stopped: true,
      why: "stopped when the lane reached its 0.1-minute limit",
    });
    expect(spec("c.spec.ts")).toMatchObject({
      ran: false,
      ok: false,
      why: "the lane reached its 0.1-minute limit",
    });
  }, 60_000);

  it("ends the round at the lanes' end time when it comes before the lane's limit", async () => {
    const root = repo({ "a.spec.ts": "pass", "b.spec.ts": "hang", "c.spec.ts": "pass" });
    const { starts, spec, said } = await lane(
      root,
      { default: 5, start: 0.5, lane: 0.5, specs: {} },
      Date.now() + 5000,
    );
    expect(starts, said.join("\n")).toHaveLength(1);
    expect(spec("a.spec.ts")).toMatchObject({ ran: true, ok: true });
    expect(spec("b.spec.ts")).toMatchObject({
      ran: true,
      ok: false,
      stopped: true,
      why: expect.stringMatching(/^stopped when the lanes reached their end time \(\d\d:\d\d\)$/),
    });
    expect(spec("b.spec.ts")?.seconds).toBeLessThan(15);
    expect(spec("c.spec.ts")).toMatchObject({
      ran: false,
      ok: false,
      why: expect.stringMatching(/^the lanes reached their end time \(\d\d:\d\d\)$/),
    });
  }, 60_000);

  it("ends the round when Playwright does not reach its first spec in time, and the verdict is NOT RUN", async () => {
    const root = repo({ "a.spec.ts": "starthang", "b.spec.ts": "pass" });
    const { starts, runs, results, said } = await lane(root, {
      default: 5,
      start: 0.05,
      lane: 2,
      specs: {},
    });
    expect(starts, said.join("\n")).toHaveLength(1);
    const why = "Playwright did not begin within 0.05 min (its page server or warm-up)";
    expect(runs.tests.map((test) => [test.name, test.ran, test.why])).toEqual([
      ["e2e/ui/a.spec.ts", false, why],
      ["e2e/ui/b.spec.ts", false, why],
    ]);
    const verdict = spawnSync(
      process.execPath,
      [SCRIPT, "compare", results, "--budgets", path.join(dir, "none.json")],
      { encoding: "utf8", env: { ...process.env, CI: "" } },
    );
    expect(verdict.status).toBe(1);
    expect(verdict.stdout).toContain(`Verdict: NOT RUN (no result: ${why})`);
  }, 60_000);

  it("a Playwright that dies in a spec fails that spec, and the specs after it are not run, not passed", async () => {
    const root = repo({ "a.spec.ts": "exit", "b.spec.ts": "pass" });
    const { starts, spec, said } = await lane(root, { default: 5, start: 0.5, lane: 2, specs: {} });
    expect(starts, said.join("\n")).toHaveLength(1);
    expect(spec("a.spec.ts")).toMatchObject({
      ran: true,
      ok: false,
      why: "a test began and never ended (Playwright exited 1)",
    });
    expect(spec("b.spec.ts")).toMatchObject({
      ran: false,
      ok: false,
      why: "Playwright exited 1 before it began this spec",
    });
  }, 60_000);

  it("knows its specs, and their limits, when the checkout is reached through a link", async () => {
    const link = path.join(dir, "link");
    symlinkSync(repo({ "a.spec.ts": "pass", "b.spec.ts": "hang" }), link, "junction");
    const { runs, said } = await lane(link, {
      default: 0.2,
      start: 0.5,
      lane: 0.2,
      specs: { "e2e/ui/b.spec.ts": 0.02 },
    });
    expect(
      runs.tests.map((test) => [test.name, test.ran, test.ok, test.why]),
      said.join("\n"),
    ).toEqual([
      ["e2e/ui/a.spec.ts", true, true, undefined],
      ["e2e/ui/b.spec.ts", true, false, "stopped at its 0.02-minute limit"],
    ]);
  }, 60_000);

  it("names a spec by its place in the checkout when the link to it is on another drive", () => {
    const spec = "D:\\real\\e2e\\ui\\a.spec.ts";
    expect(specName("C:\\link", "D:\\real", spec, path.win32)).toBe("e2e/ui/a.spec.ts");
    expect(specName("C:\\link", "D:\\real", "e2e\\ui\\a.spec.ts", path.win32)).toBe(
      "e2e/ui/a.spec.ts",
    );
  });

  it("does not run the lane on a malformed limits file, and says which limit is wrong", async () => {
    const root = repo({ "a.spec.ts": "pass" });
    const file = path.join(dir, "limits.json");
    writeFileSync(
      file,
      JSON.stringify({ default: 5, start: 0, lane: 90, specs: { "e2e/ui/a.spec.ts": "2" } }),
    );
    const { starts, runs } = await lane(root, file);
    expect(starts).toEqual([]);
    expect(runs.lanes).toEqual([
      {
        lane: "browser",
        why:
          `the spec limits file ${file} is malformed: "start" is not a positive number of minutes (0); ` +
          `"e2e/ui/a.spec.ts" is not a positive number of minutes ("2")`,
        details: [],
      },
    ]);
  });

  it("the committed limits are valid, and each names a timed browser spec there is", () => {
    const { limits, problems } = parseSpecLimits(readFileSync(SPEC_LIMITS_FILE, "utf8"));
    expect(problems).toEqual([]);
    const timed = discoverTimedTests(ROOT).browser.map((f) =>
      path.relative(ROOT, f).split(path.sep).join("/"),
    );
    expect(Object.keys(limits?.specs ?? {}).filter((spec) => !timed.includes(spec))).toEqual([]);
  });
});
