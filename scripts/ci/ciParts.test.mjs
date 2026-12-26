// The two longest CI suites run as parts (scripts/ci/ciParts.mjs, art-daddy/backlog#1099). What has to stay true:
// every test runs exactly once, on whichever runner plans it; a part that ran less, more, twice, or not at all is
// never read as a pass; and ci.yml's parts, closing jobs and runner budget agree with each other.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import fc from "fast-check";
import { afterAll, describe, expect, it } from "vitest";

import { flakyTests, reportFlakyTests } from "./browserFlakeReport.mjs";
import {
  browserPieces,
  browserTests,
  buildTimes,
  checkPart,
  checkWhole,
  exportFiles,
  exportPieces,
  formatTimes,
  main,
  MAX_FILES_CHARS,
  measure,
  partJobs,
  planPart,
  repoPath,
  runJobs,
  weigh,
} from "./ciParts.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..");
// Real Playwright JSON reports of the browser suite (see each file's _provenance), 3 pieces each.
const real = (name) => JSON.parse(readFileSync(join(here, "fixtures", name), "utf8"));
const PIXEL = () => real("browser-report-pixel-failure.json");
const HOOK = () => real("browser-report-hook-timeout.json");
const keysOf = (report) => browserTests(report).map((t) => t.key);
/** Every spec of a report with the suite that holds it, in the report's order (Playwright nests them in describes). */
function allSpecs(report) {
  const out = [];
  const walk = (suite) => {
    for (const spec of suite.specs ?? []) out.push({ spec, parent: suite });
    for (const child of suite.suites ?? []) walk(child);
  };
  for (const top of report.suites) walk(top);
  return out;
}

// Scratch under the repository's ignored reports/ folder.
mkdirSync(join(root, "reports"), { recursive: true });
const scratch = mkdtempSync(join(root, "reports", "ci-parts-test-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
const fresh = () => mkdtempSync(join(scratch, "t-"));

/** What Playwright runs for a --test-list of "[project] > file" lines: those projects' tests of those files, nothing else. */
function runList(report, lines, { startTime = "2026-12-23T10:00:00.000Z", duration = 60_000 } = {}) {
  const wanted = new Set(lines);
  const stats = { startTime, duration, expected: 0, skipped: 0, unexpected: 0, flaky: 0 };
  const prune = (suite, file) => {
    const specs = (suite.specs ?? [])
      .map((spec) => ({ ...spec, tests: (spec.tests ?? []).filter((t) => wanted.has(`[${t.projectName}] > ${file}`)) }))
      .filter((spec) => spec.tests.length);
    for (const spec of specs) for (const t of spec.tests) stats[t.status] += 1;
    const suites = (suite.suites ?? []).map((child) => prune(child, file)).filter(Boolean);
    return specs.length || suites.length ? { ...suite, specs, suites } : null;
  };
  return { ...report, suites: report.suites.map((s) => prune(s, s.file)).filter(Boolean), stats };
}

/** One record per part, as each part's plan and check leave them, for a part that ran exactly its share. */
function records(report, of, run = { id: "7", sha: "abc" }) {
  const tests = browserTests(report);
  return Array.from({ length: of }, (_, i) => {
    const { record } = planPart({ kind: "browser", pieces: browserPieces(tests), tests: tests.map((t) => t.key), times: {}, family: "windows", part: i + 1, of, run });
    return { plan: record, ran: { reported: record.mine } };
  });
}

/** The command line, with this run's ids and a recording io. */
async function cli(argv, env = {}, get) {
  const log = [];
  const summary = [];
  const io = { log: (line) => log.push(line), summary: (_file, text) => summary.push(text) };
  const code = await main(argv, { GITHUB_RUN_ID: "51333756957", GITHUB_RUN_ATTEMPT: "1", GITHUB_SHA: "c0ffee", ...env }, io, get);
  return { code, log: log.join("\n"), summary: summary.join("\n") };
}

describe("the split holds every test exactly once, whichever runner plans it", () => {
  const piece = fc.record({
    project: fc.constantFrom("chromium", "webkit"),
    file: fc.integer({ min: 0, max: 40 }).map((n) => `f${n}.spec.ts`),
    tests: fc.integer({ min: 1, max: 6 }),
    seconds: fc.option(fc.double({ min: 0, max: 900, noNaN: true }), { nil: undefined }),
    // a runner that measured it with another number of tests
    measuredTests: fc.integer({ min: 1, max: 8 }),
  });
  const suite = fc
    .record({
      pieces: fc.uniqueArray(piece, { selector: (p) => `[${p.project}] ${p.file}`, minLength: 1, maxLength: 25 }),
      of: fc.integer({ min: 1, max: 5 }),
      mean: fc.option(fc.double({ min: 0.5, max: 20, noNaN: true }), { nil: undefined }),
    })
    .filter(({ pieces, of }) => pieces.length >= of);

  it("gives each test to one part, the same parts on every runner and in any listing order, and balances them", () => {
    fc.assert(
      fc.property(suite, ({ pieces: drawn, of, mean }) => {
        const tests = drawn.flatMap((p) => Array.from({ length: p.tests }, (_, i) => ({ project: p.project, file: p.file, key: `[${p.project}] ${p.file} | ${i}` })));
        const keys = tests.map((t) => t.key);
        const measured = Object.fromEntries(drawn.filter((p) => p.seconds !== undefined).map((p) => [`[${p.project}] ${p.file}`, { seconds: p.seconds, tests: p.measuredTests }]));
        const times = { browser: { linux: { ...(mean ? { mean } : {}), pieces: measured } } };
        const plan = (part, order) =>
          planPart({ kind: "browser", pieces: order(browserPieces(tests)), tests: order(keys), times, family: "linux", part, of });
        const plans = Array.from({ length: of }, (_, i) => plan(i + 1, (x) => x));
        const owners = new Map();
        for (const { record } of plans) {
          expect(record.mine.length).toBeGreaterThan(0);
          for (const key of record.mine) {
            expect(owners.has(key), `${key} is in two parts`).toBe(false);
            owners.set(key, record.part);
          }
        }
        expect([...owners.keys()].sort()).toEqual([...keys].sort());
        // every runner computes the same split, from the same list in any order
        for (const { record } of plans) {
          expect(record.list).toEqual(plans[0].record.list);
          expect(record.expected).toEqual(plans[0].record.expected);
        }
        const reversed = plan(of, (x) => [...x].reverse());
        expect(reversed.record.mine).toEqual(plans[of - 1].record.mine);
        expect(reversed.lines).toEqual(plans[of - 1].lines);
        // longest first onto the least loaded part: no part exceeds an even share by more than one piece
        const load = plans.map(({ record }) => record.pieces.reduce((n, p) => n + p.seconds, 0));
        const biggest = Math.max(...plans.flatMap(({ record }) => record.pieces.map((p) => p.seconds)));
        const total = load.reduce((a, b) => a + b, 0);
        expect(Math.max(...load)).toBeLessThanOrEqual(total / of + biggest + 1e-6);
      }),
      { numRuns: 300 },
    );
  });

  it("refuses a list it cannot split into the parts", () => {
    const tests = browserTests(PIXEL());
    const pieces = browserPieces(tests);
    const plan = (o) => planPart({ kind: "browser", pieces, tests: tests.map((t) => t.key), times: {}, family: "linux", part: 1, of: 3, ...o });
    expect(plan({}).record.mine.length).toBeGreaterThan(0);
    expect(() => plan({ tests: [], pieces: [] })).toThrow(/empty/);
    expect(() => plan({ of: 4 })).toThrow(/3 pieces cannot fill 4 parts/);
    expect(() => plan({ part: 4 })).toThrow(/not one of 1 to 3/);
    expect(() => plan({ part: 0 })).toThrow(/not one of 1 to 3/);
    expect(() => plan({ kind: "unit" })).toThrow(/the kind must be/);
    // pieces that do not hold the list: one dropped, one twice, one with a test the list does not have
    expect(() => plan({ pieces: pieces.slice(1), of: 2 })).toThrow(/exactly once: .* is in no part/);
    expect(() => plan({ pieces: [...pieces, pieces[0]] })).toThrow(/exactly once: .* is in part \d and in part \d/);
    expect(() => plan({ pieces: [{ ...pieces[0], tests: [...pieces[0].tests, "[chromium] ghost.spec.ts"] }, ...pieces.slice(1)] })).toThrow(
      /a test the list does not: \[chromium\] ghost\.spec\.ts/,
    );
  });

  it("weighs a piece by its time on this OS for the tests it has now, else by the other OSes', else by the mean", () => {
    const pieces = [
      { key: "[chromium] a.spec.ts", tests: ["1", "2"] },
      { key: "[chromium] b.spec.ts", tests: ["3"] },
      { key: "[chromium] c.spec.ts", tests: ["4", "5", "6"] },
    ];
    const times = {
      browser: {
        linux: { mean: 4, pieces: { "[chromium] a.spec.ts": { seconds: 100, tests: 4 } } },
        windows: { mean: 9, pieces: { "[chromium] a.spec.ts": { seconds: 999, tests: 4 }, "[chromium] b.spec.ts": { seconds: 30, tests: 1 } } },
        macos: { mean: 9, pieces: { "[chromium] b.spec.ts": { seconds: 50, tests: 1 } } },
      },
    };
    const weighed = weigh(pieces, "browser", times, "linux").map((p) => [p.tenths / 10, p.from]);
    expect(weighed).toEqual([
      [50, "measured"], // half its tests now: half its time
      [40, "measured on another OS"],
      [12, "not measured"], // 3 tests at this OS's mean
    ]);
    // nothing measured at all: every piece still has a weight, so it still lands in a part
    expect(weigh(pieces, "exports", {}, "macos").every((p) => p.tenths > 0 && p.from === "not measured")).toBe(true);
  });
});

describe("what a part can be told to run", () => {
  it("lists every test of a real Playwright report once, and refuses a list it could not select by file", () => {
    expect(keysOf(PIXEL())).toHaveLength(14);
    expect(new Set(keysOf(HOOK())).size).toBe(21);
    const helper = PIXEL();
    allSpecs(helper)[0].spec.file = "lib/shared.ts";
    expect(() => browserTests(helper)).toThrow(/lib\/shared\.ts.* holds a test of boot\.spec\.ts/);
    const twice = PIXEL();
    const [first] = allSpecs(twice);
    first.parent.specs.push(first.spec);
    expect(() => browserTests(twice)).toThrow(/names 1 tests twice/);
    const noProject = PIXEL();
    delete allSpecs(noProject)[0].spec.tests[0].projectName;
    expect(() => browserTests(noProject)).toThrow(/has no project/);
  });

  it("writes a test-list line only when Playwright reads it as the one project and file it names", () => {
    const name = fc.stringMatching(/^[A-Za-z0-9_][\w./ -]{0,30}[\w.]$/).filter((f) => !/:\d+$/.test(f));
    fc.assert(
      fc.property(name, name, (project, file) => {
        expect(browserPieces([{ project, file, key: "k" }])[0].line).toBe(`[${project}] > ${file}`);
      }),
    );
    const unsafe = [
      ["chromium", "a > b.spec.ts"],
      ["chromium", "a \u203a b.spec.ts"],
      ["chro]mium", "a.spec.ts"],
      ["[chromium", "a.spec.ts"],
      ["chromium", "#a.spec.ts"],
      ["chromium", "a.spec.ts:12"],
      ["chromium", " a.spec.ts"],
      ["chromium", "a.spec.ts "],
      ["chromium", "a\nb.spec.ts"],
      ["", "a.spec.ts"],
    ];
    for (const [project, file] of unsafe)
      expect(() => browserPieces([{ project, file, key: "k" }]), JSON.stringify([project, file])).toThrow(/cannot be written as a line of a test list/);
  });

  it("passes a part's export files to vitest only when each one selects itself alone", () => {
    // vitest 3 keeps the files whose path contains a filter, in any case
    const selects = (filter, files) => files.filter((f) => f.toLowerCase().includes(filter.toLowerCase()));
    const segment = fc.constantFrom("src/", "a", "A", "b", "/", ".e2e.ts", "x.smoke");
    const file = fc.array(segment, { minLength: 1, maxLength: 5 }).map((s) => `src/${s.join("")}`);
    fc.assert(
      fc.property(fc.uniqueArray(file, { minLength: 1, maxLength: 6 }), (files) => {
        const alone = files.every((f) => selects(f, files).length === 1);
        if (alone) expect(exportPieces(files).map((p) => p.line)).toEqual(files);
        else expect(() => exportPieces(files)).toThrow(/would also select/);
      }),
      { numRuns: 400 },
    );
    expect(() => exportPieces(["src/a b.e2e.ts"])).toThrow(/cannot be passed to vitest as a filter/);
    expect(() => exportPieces(["src/$(id).e2e.ts"])).toThrow(/cannot be passed to vitest as a filter/);
    expect(() => exportPieces(["-t.e2e.ts"])).toThrow(/cannot be passed to vitest as a filter/);
  });

  it("reads the same files from vitest's list and from its report, as paths of the repository", () => {
    const files = ["src/timeline/exportFast.smoke.e2e.ts", "src/render/frames.e2e.ts"];
    const list = files.map((f) => ({ file: join(root, f) }));
    const report = { testResults: files.map((f) => ({ name: join(root, f) })) };
    expect(exportFiles(list, root)).toEqual(files);
    expect(exportFiles(report, root)).toEqual(files);
    expect(() => exportFiles([...list, list[0]], root)).toThrow(/twice/);
    expect(() => repoPath(join(root, "..", "elsewhere", "a.e2e.ts"), root)).toThrow(/is not inside/);
    expect(() => exportFiles({ suites: [] }, root)).toThrow(/neither a vitest list nor a vitest JSON report/);
  });
});

describe("a part's report against its share, and the closing job's view of all of them", () => {
  it("a part passes only with exactly its share", () => {
    const record = { mine: ["a", "b", "c"] };
    expect(checkPart(record, ["c", "a", "b"]).ok).toBe(true);
    expect(checkPart(record, ["a", "b"])).toMatchObject({ ok: false, missing: ["c"] });
    expect(checkPart(record, ["a", "b", "c", "d"])).toMatchObject({ ok: false, extra: ["d"] });
    expect(checkPart(record, ["a", "b", "c", "a"])).toMatchObject({ ok: false, twice: ["a"] });
  });

  const whole = (rs) => checkWhole(rs, { of: 3, kind: "browser", run: { id: "7", sha: "abc" } });
  const problems = (rs) => whole(rs).problems.join("\n");

  it("the parts together are the whole suite exactly once", () => {
    expect(whole(records(PIXEL(), 3))).toEqual({ ok: true, problems: [], tests: 14 });
  });

  it("a part with no record, two records, or a record of something else is not a pass", () => {
    const rs = records(PIXEL(), 3);
    expect(problems(rs.filter((r) => r.plan.part !== 2))).toMatch(/part 2 of 3 left no record/);
    expect(problems([...rs, rs[0]])).toMatch(/part 1 has two records/);
    expect(problems([...rs.slice(0, 2), { ...rs[2], plan: { ...rs[2].plan, run: { id: "6", sha: "abc" } } }])).toMatch(/is from id 6, not 7/);
    expect(problems([...rs.slice(0, 2), { ...rs[2], plan: { ...rs[2].plan, run: { id: "7", sha: "def" } } }])).toMatch(/is from sha def, not abc/);
    expect(problems([...rs.slice(0, 2), { ...rs[2], plan: { ...rs[2].plan, kind: "exports" } }])).toMatch(/is of exports, not browser/);
    expect(problems([...rs.slice(0, 2), { ...rs[2], plan: { ...rs[2].plan, of: 4 } }])).toMatch(/split the suite into 4, not 3/);
    expect(problems([...rs.slice(0, 2), { ...rs[2], plan: { ...rs[2].plan, family: "linux" } }])).toMatch(/planned for linux/);
  });

  it("parts that read different lists, or a record that does not hold its list, are not a pass", () => {
    const rs = records(PIXEL(), 3);
    const shorter = PIXEL();
    const last = allSpecs(shorter).at(-1);
    last.parent.specs.splice(last.parent.specs.indexOf(last.spec), 1);
    const other = records(shorter, 3);
    expect(problems([...rs.slice(0, 2), other[2]])).toMatch(/read 2 different lists/);
    const edited = { ...rs[0], plan: { ...rs[0].plan, tests: rs[0].plan.tests.slice(1) } };
    expect(problems([edited, ...rs.slice(1)])).toMatch(/does not hold the list it names/);
  });

  it("a part that ran less than its share, or another part's tests, is not a pass", () => {
    const rs = records(PIXEL(), 3);
    const [lost] = rs[0].plan.mine;
    const less = [{ ...rs[0], ran: { reported: rs[0].plan.mine.slice(1) } }, ...rs.slice(1)];
    expect(problems(less)).toMatch(/part 1 did not run exactly its share: 1 missing/);
    expect(problems(less)).toContain(`${lost} is in no part`);
    const more = [rs[0], { ...rs[1], ran: { reported: [...rs[1].plan.mine, lost] } }, rs[2]];
    expect(problems(more)).toMatch(/part 2 did not run exactly its share: 0 missing, 1 extra/);
    expect(problems(more)).toContain(`${lost} is in part 1 and in part 2`);
  });
});

describe("the closing job reads the parts of its OS among the run's jobs", () => {
  const job = (name, conclusion = "success", status = "completed") => ({ name, status, conclusion });
  const EXPORT = (k, of = 2, os = "windows-latest") => `export suite (${os}, part ${k} of ${of})`;

  it("passes when each part passed, in a pull request's run and in the macOS label run", () => {
    expect(partJobs([job(EXPORT(1)), job(EXPORT(2)), job("export suite (windows-latest)", null, "in_progress")], { job: "export suite", os: "windows-latest", of: 2 }).ok).toBe(true);
    const label = [1, 2, 3].map((k) => job(`macOS jobs / real-browser UI + compositor pixels (macos-15, part ${k} of 3)`));
    expect(partJobs(label, { job: "real-browser UI + compositor pixels", os: "macos-15", of: 3 }).ok).toBe(true);
    // the "+" of the name is a plus, not a pattern
    const lookalike = [1, 2, 3].map((k) => job(`real-browser UI  compositor pixels (macos-15, part ${k} of 3)`));
    expect(partJobs(lookalike, { job: "real-browser UI + compositor pixels", os: "macos-15", of: 3 }).problems).toHaveLength(3);
  });

  it("does not pass a part that failed, was cancelled or skipped, has not ended, is missing, is there twice, or is of another split", () => {
    const of2 = (jobs) => partJobs(jobs, { job: "export suite", os: "windows-latest", of: 2 });
    for (const conclusion of ["failure", "cancelled", "skipped", "timed_out", null])
      expect(of2([job(EXPORT(1)), job(EXPORT(2), conclusion)]).problems, String(conclusion)).toEqual([`"${EXPORT(2)}" ended ${conclusion}`]);
    expect(of2([job(EXPORT(1)), job(EXPORT(2), null, "in_progress")]).problems).toEqual([`"${EXPORT(2)}" is in_progress`]);
    expect(of2([job(EXPORT(1))]).problems).toEqual(["export suite (windows-latest) part 2 of 2 is not in this run"]);
    expect(of2([job(EXPORT(1)), job(EXPORT(2)), job(EXPORT(2))]).problems).toEqual(["export suite (windows-latest) part 2 of 2 is in this run 2 times"]);
    expect(of2([job(EXPORT(1)), job(EXPORT(2)), job(EXPORT(3, 3))]).ok).toBe(false);
    expect(of2([job(EXPORT(1)), job(EXPORT(2)), job(EXPORT(3))]).problems).toEqual([`"${EXPORT(3)}" is not a part of 2`]);
    // another OS's parts are not this OS's
    expect(of2([job(EXPORT(1)), job(EXPORT(2, 2, "macos-15"))]).ok).toBe(false);
  });

  it("passes exactly when each of the N parts is in the run once and succeeded", () => {
    const state = fc.constantFrom(["completed", "success"], ["completed", "failure"], ["completed", "cancelled"], ["completed", "skipped"], ["in_progress", null], ["queued", null]);
    const entries = fc.integer({ min: 1, max: 4 }).chain((of) =>
      fc.tuple(
        fc.constant(of),
        fc.oneof(
          fc.array(state, { minLength: of, maxLength: of }).map((states) => states.map((s, i) => ({ part: i + 1, of, state: s }))),
          fc.array(fc.record({ part: fc.integer({ min: 0, max: 5 }), of: fc.integer({ min: 1, max: 5 }), state }), { maxLength: 7 }),
        ),
      ),
    );
    let passed = 0;
    fc.assert(
      fc.property(entries, fc.constantFrom("", "macOS jobs / "), ([of, parts], prefix) => {
        const jobs = parts.map((p) => job(`${prefix}${EXPORT(p.part, p.of, "macos-15")}`, p.state[1], p.state[0]));
        jobs.push(job(`${prefix}export suite (macos-15)`, null, "in_progress"), job(EXPORT(1, of, "windows-latest"), "failure"));
        const once = parts.length === of && Array.from({ length: of }, (_, i) => i + 1).every((k) => parts.filter((p) => p.part === k && p.of === of).length === 1);
        const ok = once && parts.every((p) => p.state[1] === "success");
        expect(partJobs(jobs, { job: "export suite", os: "macos-15", of }).ok).toBe(ok);
        if (ok) passed++;
      }),
      { numRuns: 500 },
    );
    expect(passed).toBeGreaterThan(0);
  });

  it("reads every page of this attempt's jobs", async () => {
    const all = Array.from({ length: 136 }, (_, i) => ({ id: i, name: `job ${i}` }));
    const asked = [];
    const get = async (url, token) => {
      asked.push(url);
      expect(token).toBe("t");
      const page = Number(new URL(url).searchParams.get("page"));
      return { total_count: all.length, jobs: all.slice((page - 1) * 100, page * 100) };
    };
    const env = { GITHUB_REPOSITORY: "art-daddy/artdaddy", GITHUB_RUN_ID: "5", GITHUB_RUN_ATTEMPT: "2", GITHUB_TOKEN: "t" };
    expect(await runJobs(env, get)).toEqual(all);
    expect(asked).toEqual([1, 2].map((p) => `https://api.github.com/repos/art-daddy/artdaddy/actions/runs/5/attempts/2/jobs?per_page=100&page=${p}`));
    asked.length = 0;
    all.length = 100;
    expect(await runJobs(env, get)).toHaveLength(100);
    expect(asked).toHaveLength(1);
    await expect(runJobs({ ...env, GITHUB_TOKEN: "" }, get)).rejects.toThrow(/GITHUB_TOKEN/);
    await expect(runJobs({ ...env, GITHUB_RUN_ATTEMPT: "1; x" }, get)).rejects.toThrow(/must name this run/);
    await expect(runJobs(env, async () => ({ message: "Not Found" }))).rejects.toThrow(/holds no jobs/);
  });
});

describe("the whole chain on the command line: plan, run, check, close", () => {
  /** Each part of the browser suite as CI runs it, into the layout download-artifact gives the closing job. */
  async function browserParts(report, of = 3) {
    const dir = fresh();
    const list = join(dir, "list.json");
    writeFileSync(list, JSON.stringify({ ...report, errors: [] }));
    const records = join(dir, "parts");
    const parts = [];
    for (let part = 1; part <= of; part++) {
      const folder = join(records, `ci-part-browser-windows-latest-${part}`);
      const out = join(folder, "part");
      const planned = await cli(["plan", "browser", "--list", list, "--family", "Windows", "--part", String(part), "--of", String(of), "--out", out]);
      expect(planned.code).toBe(0);
      const lines = readFileSync(join(out, "tests.txt"), "utf8").trim().split("\n");
      parts.push({ part, folder, out, lines, ran: runList(report, lines, { startTime: `2026-12-23T10:0${part}:00.000Z`, duration: 60_000 * part }) });
    }
    return { dir, records, parts };
  }
  const check = (p, results) => {
    writeFileSync(join(p.folder, "results.json"), JSON.stringify(results));
    writeFileSync(join(p.folder, "timing.jsonl"), `{"part":${p.part}}`);
    return cli(["check", "browser", "--plan", join(p.out, "plan.json"), "--report", join(p.folder, "results.json")]);
  };

  it("browser: the parts run the whole suite once, and the closing job merges their reports into the whole run's", async () => {
    const report = PIXEL();
    // a test that passed only on a retry, in the part that holds it
    const { spec: flaky } = allSpecs(report).find(({ spec }) => spec.tests.some((t) => t.projectName === "webkit"));
    const t = flaky.tests.find((x) => x.projectName === "webkit");
    Object.assign(t, { status: "flaky", results: [{ status: "failed", duration: 900, error: { message: "boom" } }, ...t.results] });
    const { dir, records, parts } = await browserParts(report);
    for (const p of parts) expect((await check(p, p.ran)).code).toBe(0);
    const out = join(dir, "whole");
    const closed = await cli(["whole", "browser", "--records", records, "--of", "3", "--out", out], { GITHUB_STEP_SUMMARY: "summary.md" });
    expect(closed.log).toMatch(/the 3 parts ran the whole browser suite exactly once: 14 tests/);
    expect(closed.code).toBe(0);
    const merged = JSON.parse(readFileSync(join(out, "results.json"), "utf8"));
    expect(keysOf(merged).sort()).toEqual(keysOf(report).sort());
    // from the first part's start (10:01) to the last part's end (10:03 + 3 minutes)
    expect(merged.stats).toMatchObject({ startTime: "2026-12-23T10:01:00.000Z", duration: 5 * 60_000, expected: 12, unexpected: 1, flaky: 1, skipped: 0 });
    expect(flakyTests(merged)).toEqual(flakyTests(report));
    expect(readFileSync(join(out, "timing.jsonl"), "utf8").trim().split("\n")).toHaveLength(3);
    // the closing job's flake report finds it, and gives no time line: the parts ran side by side
    const lines = [];
    const io = { exists: existsSync, read: (p) => readFileSync(p, "utf8"), log: (l) => lines.push(l), summary: () => {} };
    expect(reportFlakyTests(join(out, "results.json"), { RUNNER_OS: "windows-latest, all parts" }, io)).toBe(0);
    expect(lines.join("\n")).toMatch(/1 passed only on a retry/);
    expect(lines.filter((l) => l.startsWith("::warning") && l.includes(flaky.title.slice(0, 20)))).toHaveLength(1);
    expect(lines.join("\n")).not.toMatch(/They took/);
  });

  it("browser: a part that ran less, a part that stopped before its check, and a part that never started each fail the closing job", async () => {
    const { dir, records, parts } = await browserParts(PIXEL());
    const [first, second, third] = parts;
    expect((await check(first, first.ran)).code).toBe(0);
    // Playwright selected one test fewer than the share
    const less = structuredClone(second.ran);
    allSpecs(less).at(-1).spec.tests.pop();
    const checked = await check(second, less);
    expect(checked.code).toBe(1);
    expect(checked.log).toMatch(/::error title=Part 2 of 3 did not run its share::1 missing, 0 extra, 0 twice/);
    let closed = await cli(["whole", "browser", "--records", records, "--of", "3", "--out", join(dir, "w1")]);
    expect(closed.code).toBe(1);
    expect(closed.log).toMatch(/ci-part-browser-windows-latest-3 holds no plan\.json and ran\.json/);
    expect(closed.log).toMatch(/part 2 did not run exactly its share: 1 missing/);
    expect(closed.log).toMatch(/is in no part/);
    rmSync(third.folder, { recursive: true });
    closed = await cli(["whole", "browser", "--records", records, "--of", "3", "--out", join(dir, "w2")]);
    expect(closed.code).toBe(1);
    expect(closed.log).toMatch(/part 3 of 3 left no record/);
  });

  it("browser: a list with errors is refused before anything is split", async () => {
    const dir = fresh();
    writeFileSync(join(dir, "list.json"), JSON.stringify({ ...PIXEL(), errors: [{ message: "SyntaxError: e2e/ui/broken.spec.ts" }] }));
    await expect(cli(["plan", "browser", "--list", join(dir, "list.json"), "--family", "Linux", "--part", "1", "--of", "3", "--out", join(dir, "p")])).rejects.toThrow(
      /the browser list has 1 errors, the first: SyntaxError/,
    );
  });

  it("exports: two parts pass their files to vitest, check its report, and close", async () => {
    const dir = fresh();
    const files = ["src/a/one.smoke.e2e.ts", "src/a/two.smoke.e2e.ts", "src/b/three.e2e.ts", "src/b/four.e2e.ts", "src/c/five.e2e.ts"];
    writeFileSync(join(dir, "list.json"), JSON.stringify(files.map((f) => ({ file: join(process.cwd(), f), projectName: "" }))));
    const records = join(dir, "parts");
    const shares = [];
    for (const part of [1, 2]) {
      const out = join(records, `ci-part-exports-ubuntu-22.04-${part}`);
      const planned = await cli(["plan", "exports", "--list", join(dir, "list.json"), "--family", "Linux", "--part", String(part), "--of", "2", "--out", out]);
      expect(planned.code).toBe(0);
      const mine = readFileSync(join(out, "files.txt"), "utf8").trim().split("\n");
      shares.push(mine);
      const report = { testResults: mine.map((f) => ({ name: join(process.cwd(), f), startTime: 0, endTime: 1000 })) };
      writeFileSync(join(out, "report.json"), JSON.stringify(report));
      expect((await cli(["check", "exports", "--plan", join(out, "plan.json"), "--report", join(out, "report.json")])).code).toBe(0);
    }
    expect(shares.flat().sort()).toEqual([...files].sort());
    const closed = await cli(["whole", "exports", "--records", records, "--of", "2"]);
    expect(closed.log).toMatch(/the 2 parts ran the whole export suite exactly once: 5 files, each in one part/);
    expect(closed.code).toBe(0);
    // a filter vitest dropped without a word: the file is not in the report
    const out = join(records, "ci-part-exports-ubuntu-22.04-1");
    writeFileSync(join(out, "report.json"), JSON.stringify({ testResults: shares[0].slice(1).map((f) => ({ name: join(process.cwd(), f) })) }));
    const checked = await cli(["check", "exports", "--plan", join(out, "plan.json"), "--report", join(out, "report.json")]);
    expect(checked.code).toBe(1);
    expect(checked.log).toContain(`in this part's share, not in its report (1):\n  ${shares[0][0]}`);
    expect((await cli(["whole", "exports", "--records", records, "--of", "2"])).code).toBe(1);
  });

  it("exports: a part whose files would not fit on a Windows command line is refused", async () => {
    const dir = fresh();
    const files = Array.from({ length: 80 }, (_, i) => `src/${"d".repeat(180)}/f${i}.e2e.ts`);
    writeFileSync(join(dir, "list.json"), JSON.stringify(files.map((f) => ({ file: join(process.cwd(), f) }))));
    const plan = (of) => cli(["plan", "exports", "--list", join(dir, "list.json"), "--family", "Windows", "--part", "1", "--of", String(of), "--out", join(dir, `p${of}`)]);
    await expect(plan(2)).rejects.toThrow(new RegExp(`over ${MAX_FILES_CHARS} characters: split the suite into more parts`));
    expect((await plan(4)).code).toBe(0);
  });

  it("parts: the closing job fails, naming the part, when one did not pass", async () => {
    const env = { GITHUB_REPOSITORY: "art-daddy/artdaddy", GITHUB_TOKEN: "t" };
    const at = { status: "completed", html_url: "https://github.com/x", started_at: "2026-12-23T10:00:00Z", completed_at: "2026-12-23T10:42:00Z" };
    const jobs = [
      { ...at, name: "export suite (windows-latest, part 1 of 2)", conclusion: "success" },
      { ...at, name: "export suite (windows-latest, part 2 of 2)", conclusion: "cancelled" },
    ];
    const get = async () => ({ total_count: jobs.length, jobs });
    const failed = await cli(["parts", "--job", "export suite", "--os", "windows-latest", "--of", "2"], env, get);
    expect(failed.code).toBe(1);
    expect(failed.log).toContain('::error title=export suite (windows-latest)::"export suite (windows-latest, part 2 of 2)" ended cancelled');
    expect(failed.log).toContain("| 1 | success | 42 |");
    jobs[1].conclusion = "success";
    expect((await cli(["parts", "--job", "export suite", "--os", "windows-latest", "--of", "2"], env, get)).code).toBe(0);
  });
});

describe("the measured times", () => {
  it("the committed table is exactly what the times command writes, keyed as the plans key their pieces", () => {
    const text = readFileSync(join(here, "ciPartTimes.json"), "utf8");
    const table = JSON.parse(text);
    expect(formatTimes(table)).toBe(text);
    for (const kind of ["browser", "exports"]) expect(Object.keys(table[kind]).sort(), kind).toEqual(["linux", "macos", "windows"]);
    // a key that names no file weighs nothing: most of them must name today's files
    const exists = (kind, path) => Object.values(table[kind]).flatMap((f) => Object.keys(f.pieces)).filter((key) => existsSync(path(key)));
    const count = (kind) => Object.values(table[kind]).flatMap((f) => Object.keys(f.pieces)).length;
    expect(exists("exports", (key) => join(root, key)).length).toBeGreaterThan(count("exports") / 2);
    expect(exists("browser", (key) => join(root, "e2e", "ui", key.replace(/^\[[^\]]+\] /, ""))).length).toBeGreaterThan(count("browser") / 2);
  });

  it("takes each piece's median over runs, every attempt of a browser test counted, an export file by its wall time", () => {
    const vitestRun = (seconds) => ({ testResults: [{ name: "C:\\a\\akaru-client\\src\\timeline\\x.e2e.ts", startTime: 1000, endTime: 1000 + seconds * 1000 }] });
    const browser = PIXEL();
    const retried = allSpecs(browser)[0].spec.tests[0];
    retried.results = [{ duration: 4000 }, { duration: 6000 }];
    const measured = measure("browser", browser);
    expect(measured[`[${retried.projectName}] ${browser.suites[0].file}`].seconds).toBeGreaterThanOrEqual(10);
    const table = buildTimes(
      [10, 30, 20].map((s) => ({ kind: "exports", family: "windows", report: vitestRun(s) })),
      "three runs",
    );
    expect(table.exports.windows.pieces).toEqual({ "src/timeline/x.e2e.ts": { seconds: 20 } });
    expect(() => measure("exports", { testResults: [{ name: "/opt/lib/x.e2e.ts" }] })).toThrow(/is not under a src\/ folder/);
  });
});

describe("ci.yml runs each split suite as its parts and one closing job per OS", () => {
  const workflow = (name) => readFileSync(join(root, ".github", "workflows", name), "utf8").replace(/\r\n/g, "\n");
  const CI = workflow("ci.yml");
  const JOBS = CI.slice(CI.indexOf("\njobs:\n"));
  const jobIds = [...JOBS.matchAll(/^ {2}([A-Za-z0-9_-]+):\s*$/gm)].map((m) => m[1]);
  /** A job's block: from its key to the next job's. */
  const job = (id) => {
    const lines = JOBS.split("\n");
    const start = lines.indexOf(`  ${id}:`);
    if (start < 0) throw new Error(`ci.yml has no job ${id}`);
    let end = start + 1;
    while (end < lines.length && !/^ {2}[A-Za-z0-9_-]+:/.test(lines[end])) end++;
    return lines.slice(start, end).join("\n");
  };
  const field = (block, key, indent = 4) => new RegExp(`^ {${indent}}${key}: (.+)$`, "m").exec(block)?.[1];
  const list = (block, key) => new RegExp(`^ {8}${key}: \\[([^\\]]*)\\]$`, "m").exec(block)?.[1].split(",").map((s) => s.trim()) ?? null;
  const excludes = (block) => [...block.matchAll(/^ {10}- os: (.+)$/gm)].map((m) => m[1]);
  const ofs = (block) => [...block.matchAll(/ciParts\.mjs .*--of (\S+)/g)].map((m) => m[1]);
  const MATRIX_OS = "${{ matrix.os }}";
  const MATRIX_PART = "${{ matrix.part }}";

  const SPLIT = [
    { kind: "browser", parts: "browser", whole: "browser-whole", check: "real-browser UI + compositor pixels" },
    { kind: "exports", parts: "exports", whole: "exports-whole", check: "export suite" },
  ];
  for (const s of SPLIT) {
    describe(s.check, () => {
      const parts = job(s.parts);
      const whole = job(s.whole);
      const n = (list(parts, "part") ?? []).map(Number);
      const of = n.length;

      it("its parts are 1 to N, and every command of the parts and of the closing job says N", () => {
        expect(of).toBeGreaterThan(1);
        expect(n).toEqual(Array.from({ length: of }, (_, i) => i + 1));
        expect(field(parts, "name")).toBe(`${s.check} (${MATRIX_OS}, part ${MATRIX_PART} of ${of})`);
        expect(ofs(parts)).toEqual([String(of)]); // plan
        expect(ofs(whole)).toEqual([String(of), String(of)]); // parts, whole
        expect(parts).toContain(`ciParts.mjs plan ${s.kind} --list `);
        expect(parts).toContain(`--family \${{ runner.os }} --part ${MATRIX_PART} --of ${of}`);
        expect(parts).toMatch(new RegExp(`ciParts\\.mjs check ${s.kind} --plan `));
      });

      it("its closing job carries the check's name from before the split, for each OS its parts run on, after all of them", () => {
        const before = real("ci-run-40729832767-a1.json").jobs.map((j) => j.name);
        expect(before.filter((name) => name.startsWith(`${s.check} (`)).length).toBeGreaterThan(1);
        expect(field(whole, "name")).toBe(`${s.check} (${MATRIX_OS})`);
        expect(field(whole, "needs")).toBe(s.parts);
        expect(field(whole, "if")).toBe("${{ !cancelled() }}");
        expect(list(whole, "os")).toEqual(list(parts, "os"));
        expect(excludes(whole)).toEqual(excludes(parts));
        expect(list(whole, "part")).toBe(null);
        expect(whole).toContain(`ciParts.mjs parts --job "${s.check}" --os ${MATRIX_OS} --of ${of}`);
        expect(whole).toContain(`ciParts.mjs whole ${s.kind} --records parts --of ${of}`);
        expect(parts).toContain(`name: ci-part-${s.kind}-${MATRIX_OS}-${MATRIX_PART}\n`);
        expect(whole).toContain(`pattern: ci-part-${s.kind}-${MATRIX_OS}-*\n`);
        expect(whole).toMatch(/^ {4}permissions:\n {6}actions: read\n {6}contents: read$/m);
      });

      // Two jobs of one run that upload one artifact name collide (upload-artifact v4 refuses the second), and a part is
      // one of N jobs of its OS: an upload added to the job for one runner per OS must be named for the part too.
      it("each part names every artifact it uploads for its OS and its part, so two parts never upload one name", () => {
        const uploads = (block) =>
          block
            .split(/\n(?= {6}- )/)
            .filter((step) => step.includes("uses: actions/upload-artifact@"))
            .map((step) => /^ {10}name: (.+)$/m.exec(step)?.[1]);
        const mine = uploads(parts);
        expect(mine.length).toBeGreaterThan(1);
        for (const name of mine) {
          expect(name, "an upload with no name").toBeTruthy();
          expect(name).toContain(MATRIX_OS);
          expect(name).toContain(MATRIX_PART);
        }
        expect(new Set(mine).size).toBe(mine.length);
        for (const name of uploads(whole)) expect(mine).not.toContain(name);
      });
    });
  }

  // Which matrix entries each kind of run has: the header's two conditions, which every exclude is written as.
  const NO_MAC =
    "github.event_name == 'pull_request' && !inputs.macos_only && (github.event.action == 'opened' || !contains(github.event.pull_request.labels.*.name, 'mac'))";
  const MAC_ALONE = "inputs.macos_only || (github.event_name == 'push' && github.ref == 'refs/heads/staging')";
  const RUNS = {
    "a pull request": { noMac: true, macAlone: false },
    "a push to main or qa/**, or a pull request labelled mac": { noMac: false, macAlone: false },
    "macOS alone": { noMac: false, macAlone: true },
  };
  /** The organisation's runners: 20, 5 of them macOS; a run may take 18. */
  const MAC_RUNNERS = 5;
  const MOST = 18;
  /** The jobs a run starts at once, in the order GitHub expands a matrix (its first variable slowest). A job that
   *  needs others starts on the runners they leave: each closing job has one entry per OS, its parts N. */
  function atOnce(run) {
    const started = {};
    for (const id of jobIds) {
      const block = job(id);
      if (field(block, "needs")) continue;
      const condition = field(block, "if");
      if (condition !== undefined) {
        expect(condition, id).toBe(`\${{ !(${MAC_ALONE}) }}`);
        if (run.macAlone) continue;
      }
      const os = list(block, "os");
      if (!os) {
        started[id] = [field(block, "runs-on")];
        continue;
      }
      const left = new Set();
      for (const e of excludes(block)) {
        const m = /^\$\{\{ \((.+)\) && '([^']+)' \|\| '' \}\}$/.exec(e);
        expect(m, `${id}: ${e}`).not.toBe(null);
        expect([NO_MAC, MAC_ALONE], `${id}: ${e}`).toContain(m[1]);
        if ((m[1] === NO_MAC && run.noMac) || (m[1] === MAC_ALONE && run.macAlone)) left.add(m[2]);
      }
      const per = list(block, "part")?.length ?? 1;
      const entries = os.filter((o) => !left.has(o)).flatMap((o) => Array(per).fill(o));
      const most = Number(field(block, "max-parallel", 6) ?? entries.length);
      started[id] = entries.slice(0, most);
    }
    const labels = Object.values(started).flat();
    const mac = labels.filter((l) => /^macos-/.test(l)).length;
    return { started, runners: labels.length - mac + Math.min(mac, MAC_RUNNERS) };
  }

  it("no run starts more than 18 jobs at once, and a pull request starts every part at once", () => {
    for (const [what, run] of Object.entries(RUNS)) expect(atOnce(run).runners, what).toBeLessThanOrEqual(MOST);
    const pr = atOnce(RUNS["a pull request"]).started;
    for (const s of SPLIT) {
      const block = job(s.parts);
      const entries = list(block, "os").filter((o) => !/^macos-/.test(o)).length * list(block, "part").length;
      expect(pr[s.parts], s.check).toHaveLength(entries);
    }
  });

  it("the label run may read the run's jobs and artifacts, as the closing jobs need", () => {
    expect(workflow("ci-macos-label.yml")).toMatch(/^permissions:\n {2}actions: read\n {2}contents: read$/m);
  });

  it("no workflow turns on exportFast's streamed cases (vitest.smoke.config.ts says why they are off)", () => {
    const names = readdirSync(join(root, ".github", "workflows")).filter((name) => /\.ya?ml$/.test(name));
    expect(names).toContain("ci.yml");
    for (const name of names) expect(workflow(name), name).not.toContain("ARTDADDY_SMOKE_STREAMED_FAST");
  });
});
