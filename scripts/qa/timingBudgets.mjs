// Timing budgets: how long each user-facing wait may take on the lab PC, and the check of a run against them.
//
//   node scripts/qa/timingBudgets.mjs compare <results.jsonl> [--budgets <file>] [--report-only] [--report <file>]
//   node scripts/qa/timingBudgets.mjs run [--runs 3] [--lanes browser,desktop] [--results <file>] [--timeout-min 15]
//                                         [--spec-limits <file>] [--packages-may-differ] [--end-by <time>]
//   node scripts/qa/timingBudgets.mjs calibrate [--runs 5] [--lanes browser,desktop] [--from <results.jsonl>]
//   node scripts/qa/timingBudgets.mjs packages [--results <file>]
//
// THE BUDGETS (e2e/timing-budgets.json) map a scenario name (e2e/lib/timing.ts says how to name one) to the most
// milliseconds that wait may take on the lab PC. The owner's rule: today's time plus 20%, unless he sets a number. So
// calibrate gives a wait that has NO budget the median of its runs plus 20%, and never changes a budget that exists: his
// number stays, and a wait that got slower cannot raise its own budget. To measure one again, delete its line first.
// It needs at least 3 measurements of a wait from this machine, and ignores the measurements of a test that failed.
//
// COMPARE judges the median of each wait's measurements in a results file:
//   PASS       the median is within the budget
//   SLOW       the median is over the budget, by how much
//   NEW        measured, with no budget yet (calibrate on the lab PC to give it one)
//   MISSING    has a budget, but nothing measured it in this file (its test did not run, or stopped timing it)
//   NOT TIMED  a MISSING wait in a run that did not finish (below): no verdict on that wait, the run's FAIL says why
//              (a run that timed nothing only counts them)
//   MALFORMED  a line that is not a measurement, named by its number: never skipped in silence
// It also reads what RUN wrote beside the results (<results minus .jsonl>.runs.jsonl): each lane it could not run, each
// test that failed, was stopped at its time limit or never began, and each problem the nightly met gets a line and fails
// the run. A run that measured nothing because nothing could run says NOT RUN and why, never a FAIL that reads like a
// slow app. On the lab PC it is the check: exit 1 on any SLOW, MISSING or MALFORMED line, on anything that did not run
// or finish, or when nothing was measured. In CI (the CI variable is set) or with --report-only it only reports and
// exits 0: GitHub's machines are too uneven to block on.
//
// RUN finds the timed tests, the Playwright specs under e2e/ui and the node lanes `*.desktop.mjs` under e2e/desktop that
// import e2e/lib/timing, and runs each of them --runs times, round by round, into one results file. A test that fails,
// times out or passes without recording a timing is a failed run (exit 1).
//   - Packages first: node_modules is compared with package-lock.json (lockDifferences.mjs), and when any package
//     differs no lane runs: a time taken on other packages is not the candidate's time. Skipped in CI, which has just
//     run npm ci, and with --packages-may-differ.
//   - The browser lane runs the specs in Chromium (CI runs them in WebKit too), each under its own time limit from
//     e2e/timing-spec-limits.json (or --spec-limits): minutes per spec ("specs", else "default"), for Playwright to
//     begin its first spec ("start": its page server and warm-up) and for the whole lane ("lane"). A reporter
//     (specClockReporter.cjs) tells the runner which spec is running; one over its limit is stopped and Playwright
//     starts again with the specs not yet begun. --timeout-min is for the desktop lanes only.
//   - The desktop lanes get --experimental-websocket under a Node older than 22, which has no WebSocket without it (their
//     headers say to run them so). A lane that builds its own app (busy, art-daddy/backlog#523) rebuilds the dev build
//     the other lanes share, so every round of the other lanes runs before any of its rounds.
//   - --end-by (run and calibrate; a time with its offset, as nightlyTiming.ps1 gives it) is when the lanes must have
//     ended, so that the night ends inside its task's time: a desktop run or a browser round not begun by then is not
//     run, and one running then is stopped, each written into the runs file with the time.
// The browser specs need @playwright/test installed (playwright.config.ts says how); the desktop lanes need what their
// headers say (a dev build under the lanes' own identity, vite serving where it points, tauri-driver, msedgedriver).
// scripts/qa/nightlyTiming.ps1 sets all of it up on the lab PC.
//
// PACKAGES compares node_modules with package-lock.json as RUN does: exit 0 when they match, 3 with the reason and each
// package when they do not (or cannot be compared), and then with --results it writes the NOT RUN line for all lanes
// into the runs file. nightlyTiming.ps1 runs it after its refresh, so a night on other packages ends there.
import { spawn, spawnSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
  openSync,
  readSync,
  closeSync,
  realpathSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { TIMING_FILE_ENV } from "../../e2e/lib/timing.mjs";
import { lockDifferences } from "./lockDifferences.mjs";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
export const BUDGETS_FILE = path.join(ROOT, "e2e", "timing-budgets.json");
/** Each timed browser spec's time limit in the nightly's browser lane (minutes). */
export const SPEC_LIMITS_FILE = path.join(ROOT, "e2e", "timing-spec-limits.json");
/** The reporter that tells the runner which browser spec is running (it sits beside this file). */
export const SPEC_CLOCK_REPORTER = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "specClockReporter.cjs",
);
export const SPEC_CLOCK_ENV = "ARTDADDY_SPEC_CLOCK";
/** The browser lane times Chromium only: CI runs the specs in WebKit too, and a second browser doubles the lane. */
export const BROWSER_PROJECT = "chromium";
/** The owner's rule: today's time plus 20%. */
export const HEADROOM = 0.2;
/** Fewer measurements than this cannot set a budget. */
export const MIN_SAMPLES = 3;

// ---- pure: reading results and budgets -------------------------------------------------------------------------

/** Why a parsed line is not a measurement, or null when it is one. */
export function entryProblem(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    return "not a JSON object";
  if (typeof value.scenario !== "string" || !value.scenario.trim()) return "no scenario name";
  if (!Number.isFinite(value.ms) || value.ms < 0)
    return `"ms" is not a duration: ${JSON.stringify(value.ms) ?? "missing"}`;
  for (const field of ["machine", "build"]) {
    if (typeof value[field] !== "string" || !value[field].trim()) return `no "${field}"`;
  }
  if (typeof value.at !== "string" || Number.isNaN(Date.parse(value.at))) {
    return `"at" is not a time: ${JSON.stringify(value.at) ?? "missing"}`;
  }
  return null;
}

/** A results file's measurements, and each line that is not one (1-based line number, reason, text). */
export function parseResults(text) {
  const entries = [];
  const problems = [];
  String(text)
    .split(/\r?\n/)
    .forEach((raw, index) => {
      if (!raw.trim()) return;
      const line = index + 1;
      let value;
      try {
        value = JSON.parse(raw);
      } catch {
        problems.push({ line, reason: "not JSON", text: raw });
        return;
      }
      const reason = entryProblem(value);
      if (reason) problems.push({ line, reason, text: raw });
      else {
        const { scenario, ms, machine, build, at } = value;
        entries.push({ scenario, ms, machine, build, at });
      }
    });
  return { entries, problems };
}

/** The budgets file as a Map of scenario -> milliseconds, and what is wrong with it. */
export function parseBudgets(text) {
  const budgets = new Map();
  let value;
  try {
    value = JSON.parse(text);
  } catch (error) {
    return { budgets, problems: [`not JSON (${error.message})`] };
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return { budgets, problems: ["not an object of scenario name -> milliseconds"] };
  }
  const problems = [];
  for (const [scenario, ms] of Object.entries(value)) {
    if (!scenario.trim()) problems.push("a budget with no scenario name");
    else if (!Number.isFinite(ms) || ms <= 0) {
      problems.push(
        `"${scenario}": the budget is not a positive number of milliseconds (${JSON.stringify(ms)})`,
      );
    } else budgets.set(scenario, ms);
  }
  return { budgets, problems };
}

/** The budgets as the committed file: one key per wait, sorted, two-space indent, final newline. */
export function formatBudgets(budgets) {
  const sorted = [...budgets.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `${JSON.stringify(Object.fromEntries(sorted), null, 2)}\n`;
}

// ---- pure: what a run did (the runs file RUN writes beside the results) ----------------------------------------
//   {"type":"lane","lane":"browser"|"desktop"|"all","ran":false,"why","details":[...]}   a lane that was not run
//   {"type":"test","lane","round","name","ran","ok","why","seconds","stopped"?}        one test's run, or why it had none
//   {"type":"problem","why"}                                                            anything else the run met
// Each line also has "at". nightlyTiming.ps1 writes lane and problem lines here too.

/** The runs file beside a results file: results.jsonl -> results.runs.jsonl. */
export function runsFileFor(results) {
  return `${String(results).replace(/\.jsonl$/i, "")}.runs.jsonl`;
}

const RUN_LANES = new Set(["browser", "desktop", "all"]);
const isText = (value) => typeof value === "string" && value.trim() !== "";

/** Why a parsed runs-file line is not a record, or null when it is one. */
export function runRecordProblem(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    return "not a JSON object";
  if (
    value.at !== undefined &&
    (typeof value.at !== "string" || Number.isNaN(Date.parse(value.at)))
  )
    return `"at" is not a time: ${JSON.stringify(value.at)}`;
  if (value.type === "lane") {
    if (!RUN_LANES.has(value.lane))
      return `"lane" is not browser, desktop or all: ${JSON.stringify(value.lane) ?? "missing"}`;
    if (value.ran !== false) return `a lane line is for a lane that did not run ("ran": false)`;
    if (!isText(value.why)) return `no "why"`;
    if (
      value.details !== undefined &&
      !(Array.isArray(value.details) && value.details.every((d) => typeof d === "string"))
    )
      return `"details" is not a list of lines`;
    return null;
  }
  if (value.type === "test") {
    if (value.lane !== "browser" && value.lane !== "desktop")
      return `"lane" is not browser or desktop: ${JSON.stringify(value.lane) ?? "missing"}`;
    if (!Number.isInteger(value.round) || value.round < 1)
      return `"round" is not a round number: ${JSON.stringify(value.round) ?? "missing"}`;
    if (!isText(value.name)) return `no "name"`;
    if (typeof value.ran !== "boolean" || typeof value.ok !== "boolean")
      return `"ran" and "ok" are not both true or false`;
    if (value.ok && !value.ran) return "a test that did not run cannot be ok";
    if (!value.ok && !isText(value.why)) return `no "why" for a test that was not ok`;
    if (value.seconds !== undefined && !(Number.isFinite(value.seconds) && value.seconds >= 0))
      return `"seconds" is not a duration: ${JSON.stringify(value.seconds)}`;
    if (value.stopped !== undefined && typeof value.stopped !== "boolean")
      return `"stopped" is not true or false`;
    return null;
  }
  if (value.type === "problem") return isText(value.why) ? null : `no "why"`;
  return `"type" is not lane, test or problem: ${JSON.stringify(value.type) ?? "missing"}`;
}

/** A runs file's lanes not run, tests and problems, and each line that is not a record (1-based number, reason, text). */
export function parseRuns(text) {
  const lanes = [];
  const tests = [];
  const issues = [];
  const problems = [];
  String(text)
    .split(/\r?\n/)
    .forEach((raw, index) => {
      if (!raw.trim()) return;
      const line = index + 1;
      let value;
      try {
        value = JSON.parse(raw.replace(/^\uFEFF/, ""));
      } catch {
        problems.push({ line, reason: "not JSON", text: raw });
        return;
      }
      const reason = runRecordProblem(value);
      if (reason) problems.push({ line, reason, text: raw });
      else if (value.type === "lane")
        lanes.push({ lane: value.lane, why: value.why, details: value.details ?? [] });
      else if (value.type === "test") tests.push(value);
      else issues.push({ why: value.why });
    });
  return { lanes, tests, issues, problems };
}

const shortPackage = (line) => {
  const name = String(line).trim().split(/\s+/)[0];
  const nested = name.lastIndexOf("node_modules/");
  return nested < 0 ? name : name.slice(nested + "node_modules/".length);
};

/** One sentence for packages that differ from the lock (lockDifferences.mjs lines): how many, and the first six. */
export function packagesWhy(lines) {
  const names = lines.map(shortPackage);
  const shown =
    names.slice(0, 6).join(", ") + (names.length > 6 ? ` and ${names.length - 6} more` : "");
  return `${lines.length} package${lines.length === 1 ? " differs" : "s differ"} from package-lock.json: ${shown}`;
}

// ---- pure: the browser lane's time limits ----------------------------------------------------------------------

/** Used when e2e/timing-spec-limits.json is absent: minutes per spec, for Playwright's start and for the lane. */
export const DEFAULT_SPEC_LIMITS = Object.freeze({ default: 5, start: 12, lane: 90, specs: {} });

const isPlainObject = (value) =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/** The spec limits file, strictly: minutes for "default", "start" and "lane", and per spec path in "specs". */
export function parseSpecLimits(text) {
  let value;
  try {
    value = JSON.parse(String(text).replace(/^\uFEFF/, ""));
  } catch (error) {
    return { limits: null, problems: [`not JSON (${error.message})`] };
  }
  if (!isPlainObject(value))
    return { limits: null, problems: ["not an object of default, start, lane and specs"] };
  const problems = [];
  const minutes = (name, v) => {
    if (!Number.isFinite(v) || v <= 0)
      problems.push(
        `"${name}" is not a positive number of minutes (${JSON.stringify(v) ?? "missing"})`,
      );
  };
  for (const key of Object.keys(value)) {
    if (!["about", "default", "start", "lane", "specs"].includes(key))
      problems.push(`"${key}" is not default, start, lane, specs or about`);
  }
  if (value.about !== undefined && typeof value.about !== "string")
    problems.push(`"about" is not text`);
  for (const name of ["default", "start", "lane"]) minutes(name, value[name]);
  const specs = value.specs ?? {};
  if (!isPlainObject(specs)) problems.push(`"specs" is not an object of spec path -> minutes`);
  else {
    for (const [spec, v] of Object.entries(specs)) {
      if (!spec.trim()) problems.push("a spec limit with no spec path");
      else minutes(spec, v);
    }
  }
  if (problems.length) return { limits: null, problems };
  return {
    limits: { default: value.default, start: value.start, lane: value.lane, specs: { ...specs } },
    problems: [],
  };
}

// ---- pure: judging ---------------------------------------------------------------------------------------------

export function median(values) {
  if (!values.length) throw new RangeError("the median of no values");
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

function byScenario(entries) {
  const groups = new Map();
  for (const { scenario, ms } of entries) {
    if (!groups.has(scenario)) groups.set(scenario, []);
    groups.get(scenario).push(ms);
  }
  return groups;
}

const SEVERITY = ["SLOW", "MISSING", "NEW", "PASS"];

/** One row per wait, worst first: PASS, SLOW (with overMs and overPct), NEW or MISSING. */
export function compareTimings(entries, budgets) {
  const rows = [];
  const measured = byScenario(entries);
  for (const [scenario, values] of measured) {
    const ms = median(values);
    const runs = values.length;
    if (!budgets.has(scenario)) rows.push({ scenario, verdict: "NEW", ms, runs });
    else {
      const budget = budgets.get(scenario);
      if (ms > budget) {
        rows.push({
          scenario,
          verdict: "SLOW",
          ms,
          budget,
          runs,
          overMs: ms - budget,
          overPct: ((ms - budget) / budget) * 100,
        });
      } else rows.push({ scenario, verdict: "PASS", ms, budget, runs });
    }
  }
  for (const [scenario, budget] of budgets) {
    if (!measured.has(scenario)) rows.push({ scenario, verdict: "MISSING", budget, runs: 0 });
  }
  return rows.sort(
    (a, b) =>
      SEVERITY.indexOf(a.verdict) - SEVERITY.indexOf(b.verdict) ||
      (a.scenario < b.scenario ? -1 : a.scenario > b.scenario ? 1 : 0),
  );
}

/** Whether the run passes the lab check, with the counts behind it. With `runs` (parseRuns of what RUN wrote beside the
 *  results), anything that did not run or finish fails it, and a run that measured nothing because nothing could run is
 *  NOT RUN (`notRun`). */
export function verdictOf(rows, problems, runs = null) {
  const count = (verdict) => rows.filter((row) => row.verdict === verdict).length;
  const tally = {
    pass: count("PASS"),
    slow: count("SLOW"),
    new: count("NEW"),
    missing: count("MISSING"),
  };
  const measured = tally.pass + tally.slow + tally.new;
  if (!runs) {
    const ok = measured > 0 && tally.slow === 0 && tally.missing === 0 && problems.length === 0;
    return { ok, measured, malformed: problems.length, ...tally };
  }
  // A budgeted wait nothing measured, in a run where a lane or a test did not run or finish, is not judged: its test
  // may be the one that did not finish. The run's FAIL (or NOT RUN) says what did not.
  const unfinished = runs.lanes.length > 0 || runs.tests.some((test) => !test.ok);
  const missing = unfinished ? 0 : tally.missing;
  const malformed = problems.length + runs.problems.length;
  const notRun =
    measured === 0 &&
    !runs.tests.some((test) => test.ran) &&
    (runs.lanes.length > 0 || runs.tests.length > 0);
  const ok =
    measured > 0 &&
    tally.slow === 0 &&
    missing === 0 &&
    malformed === 0 &&
    !unfinished &&
    runs.issues.length === 0;
  return {
    ok,
    notRun,
    measured,
    malformed,
    ...tally,
    missing,
    notTimed: unfinished ? tally.missing : 0,
  };
}

const whole = (ms) => `${Math.round(ms)} ms`;
const percent = (p) => `${Math.round(p * 10) / 10}%`;
const runsOf = (n) => `${n} run${n === 1 ? "" : "s"}`;
const clip = (text, max = 160) => (text.length > max ? `${text.slice(0, max)}...` : text);

const laneWords = (lanes) =>
  lanes.includes("all")
    ? "all lanes"
    : lanes.length === 1
      ? `${lanes[0]} lane`
      : `${lanes.join(" and ")} lanes`;

/** The lanes not run, one group per reason (with its details), in the order they were written. */
function laneGroups(lanes) {
  const groups = new Map();
  for (const { lane, why, details } of lanes) {
    const key = JSON.stringify([why, details]);
    if (!groups.has(key)) groups.set(key, { why, details, lanes: [] });
    const group = groups.get(key);
    if (!group.lanes.includes(lane)) group.lanes.push(lane);
  }
  return [...groups.values()];
}

const testName = (test) =>
  test.name
    .split(/[\\/]/)
    .pop()
    .replace(/\.desktop\.mjs$|\.spec\.[cm]?[jt]sx?$/, "");

/** "busy 3, exportDest 1", or "readout, sound" when each ran once; the first `max` names and how many more. */
function tallyNames(tests, max = 3) {
  const counts = new Map();
  for (const test of tests) counts.set(testName(test), (counts.get(testName(test)) ?? 0) + 1);
  const all = [...counts];
  const once = all.every(([, n]) => n === 1);
  const shown = all.slice(0, max).map(([name, n]) => (once ? name : `${name} ${n}`));
  return shown.join(", ") + (all.length > max ? ` and ${all.length - max} more` : "");
}

/** One line per lane not run (with its details), problem, test that failed or was stopped, and group of tests not run. */
function runLines(runs) {
  const lines = [];
  for (const group of laneGroups(runs.lanes)) {
    lines.push(`  NOT RUN   ${laneWords(group.lanes)}: ${group.why}`);
    for (const detail of group.details) lines.push(`      ${detail}`);
  }
  for (const issue of runs.issues) lines.push(`  PROBLEM   ${issue.why}`);
  const laneOrder = (test) => (test.lane === "desktop" ? 0 : 1);
  const bad = runs.tests
    .filter((test) => test.ran && !test.ok)
    .sort((a, b) => laneOrder(a) - laneOrder(b) || a.round - b.round);
  for (const test of bad) {
    lines.push(
      `  ${(test.stopped ? "STOPPED" : "FAILED").padEnd(9)} ${test.lane} round ${test.round}: ${test.name}: ` +
        `${test.why}${test.seconds !== undefined ? ` (${test.seconds} s)` : ""}`,
    );
  }
  const skipped = new Map();
  for (const test of runs.tests.filter((t) => !t.ran)) {
    const key = JSON.stringify([test.lane, test.round, test.why]);
    if (!skipped.has(key)) skipped.set(key, { ...test, names: [] });
    skipped.get(key).names.push(test.name);
  }
  for (const group of skipped.values()) {
    const unit = group.lane === "desktop" ? "lane" : "spec";
    lines.push(
      `  NOT RUN   ${group.lane} round ${group.round}, ${group.names.length} ${unit}${group.names.length === 1 ? "" : "s"}: ${group.why}`,
    );
    for (const name of group.names) lines.push(`      ${name}`);
  }
  return lines;
}

/** Why the run fails, worst first: what did not run or finish, then the waits. */
function failReasons(v, runs) {
  const reasons = [];
  if (runs) {
    if (runs.lanes.length)
      reasons.push(`${laneWords([...new Set(runs.lanes.map((l) => l.lane))])} not run`);
    for (const lane of ["desktop", "browser"]) {
      const mine = runs.tests.filter((test) => test.lane === lane);
      const unit = lane === "desktop" ? "desktop runs" : "browser specs";
      const stopped = mine.filter((test) => test.ran && !test.ok && test.stopped);
      const failed = mine.filter((test) => test.ran && !test.ok && !test.stopped);
      const skipped = mine.filter((test) => !test.ran);
      if (stopped.length)
        reasons.push(
          `${stopped.length} of ${mine.length} ${unit} stopped at a time limit (${tallyNames(stopped)})`,
        );
      if (failed.length)
        reasons.push(`${failed.length} of ${mine.length} ${unit} failed (${tallyNames(failed)})`);
      if (skipped.length) reasons.push(`${skipped.length} of ${mine.length} ${unit} not run`);
    }
    if (runs.issues.length) reasons.push(`${runs.issues.length} problem(s)`);
  }
  return reasons.concat(
    [
      v.slow && `${v.slow} slow`,
      v.missing && `${v.missing} missing`,
      v.malformed && `${v.malformed} malformed`,
      !v.measured && "nothing was measured",
    ].filter(Boolean),
  );
}

/** Why a run that measured nothing could not run: its lanes' reasons, else its tests'. */
function notRunWhy(runs) {
  const groups = laneGroups(runs.lanes);
  if (groups.length === 1) return groups[0].why;
  if (groups.length) return groups.map((g) => `${laneWords(g.lanes)}: ${g.why}`).join("; ");
  return [...new Set(runs.tests.map((test) => test.why))].join("; ");
}

/** The comparison as plain lines: a header, what did not run or finish (with `runs`, parseRuns of the runs file), one
 *  line per wait and per malformed line, and the verdict. */
export function formatComparison(
  rows,
  problems,
  { entries = [], reportOnly = false, source = "", runs = null } = {},
) {
  const machines = [...new Set(entries.map((e) => e.machine))];
  const builds = [...new Set(entries.map((e) => e.build))].map((b) =>
    /^[0-9a-f]{40}/.test(b) ? b.slice(0, 12) + b.slice(40) : b,
  );
  const lines = [
    `Timing: ${entries.length} measurement(s) of ${new Set(entries.map((e) => e.scenario)).size} wait(s)` +
      (machines.length ? ` on ${machines.join(", ")}, build ${builds.join(", ")}` : "") +
      (source ? ` (${source})` : ""),
  ];
  if (machines.length > 1)
    lines.push(`  note: measurements from ${machines.length} machines; the budgets are for one PC`);
  const v = verdictOf(rows, problems, runs);
  if (runs) lines.push(...runLines(runs));
  for (const row of rows) {
    const notTimed = row.verdict === "MISSING" && v.notTimed > 0;
    // A run that timed nothing leaves every budgeted wait untimed: the verdict line counts them.
    if (notTimed && v.notRun) continue;
    const tag = (notTimed ? "NOT TIMED" : row.verdict).padEnd(9);
    if (row.verdict === "PASS") {
      lines.push(
        `  ${tag} ${row.scenario}: ${whole(row.ms)}, budget ${whole(row.budget)} (${runsOf(row.runs)})`,
      );
    } else if (row.verdict === "SLOW") {
      lines.push(
        `  ${tag} ${row.scenario}: ${whole(row.ms)}, ${whole(row.overMs)} (${percent(row.overPct)}) over its ` +
          `${whole(row.budget)} budget (${runsOf(row.runs)})`,
      );
    } else if (row.verdict === "NEW") {
      lines.push(`  ${tag} ${row.scenario}: ${whole(row.ms)} (${runsOf(row.runs)}), no budget yet`);
    } else if (notTimed) {
      lines.push(
        `  ${tag} ${row.scenario}: budget ${whole(row.budget)}, not timed: the run did not finish`,
      );
    } else
      lines.push(`  ${tag} ${row.scenario}: budget ${whole(row.budget)}, not measured in this run`);
  }
  for (const problem of problems) {
    lines.push(`  MALFORMED line ${problem.line}: ${problem.reason}: ${clip(problem.text)}`);
  }
  for (const problem of runs?.problems ?? []) {
    lines.push(`  MALFORMED runs line ${problem.line}: ${problem.reason}: ${clip(problem.text)}`);
  }
  const label = reportOnly ? "Verdict (report only, never fails here)" : "Verdict";
  const word = v.ok
    ? "PASS"
    : v.notRun
      ? `NOT RUN (no result: ${notRunWhy(runs)})`
      : `FAIL (${failReasons(v, runs).join(", ")})`;
  lines.push(
    `${label}: ${word}${v.notTimed ? `; ${v.notTimed} budgeted wait(s) not timed` : ""}` +
      `${v.new ? `; ${v.new} new wait(s) with no budget` : ""}`,
  );
  return lines;
}

// ---- pure: calibration -----------------------------------------------------------------------------------------

/** A budget for each wait that has none: the median of its runs on `machine` plus HEADROOM, in whole ms (at least 1).
 *  A wait that already has a budget keeps it, whatever it measured. */
export function calibrateBudgets(
  entries,
  budgets,
  { machine = null, minSamples = MIN_SAMPLES } = {},
) {
  const mine = machine === null ? entries : entries.filter((entry) => entry.machine === machine);
  const next = new Map(budgets);
  const added = [];
  const kept = [];
  const tooFew = [];
  for (const [scenario, values] of byScenario(mine)) {
    const ms = median(values);
    if (budgets.has(scenario))
      kept.push({ scenario, budget: budgets.get(scenario), ms, runs: values.length });
    else if (values.length < minSamples) tooFew.push({ scenario, runs: values.length });
    else {
      // The epsilon keeps a float product such as 5 * 1.2 = 6.000000000000001 from rounding up a whole millisecond.
      const budget = Math.max(1, Math.ceil(ms * (1 + HEADROOM) - 1e-9));
      next.set(scenario, budget);
      added.push({ scenario, ms, budget, runs: values.length });
    }
  }
  return { budgets: next, added, kept, tooFew, otherMachines: entries.length - mine.length };
}

// ---- finding and running the timed tests -------------------------------------------------------------------------

const TIMING_IMPORT =
  /\bfrom\s+["'](?:\.{1,2}\/)+(?:[\w-][\w.-]*\/)*lib\/timing(?:\.mjs|\.ts)?["']/;

/** Whether a test's source imports the shared timing helper (e2e/lib/timing). */
export function importsTiming(source) {
  return TIMING_IMPORT.test(source);
}

function filesUnder(dir, keep) {
  if (!existsSync(dir)) return [];
  const found = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) found.push(...filesUnder(full, keep));
    else if (keep(entry.name)) found.push(full);
  }
  return found.sort();
}

/** The timed tests: Playwright specs under e2e/ui and node lanes under e2e/desktop that import e2e/lib/timing. */
export function discoverTimedTests(root = ROOT) {
  const timed = (file) => importsTiming(readFileSync(file, "utf8"));
  return {
    browser: filesUnder(path.join(root, "e2e", "ui"), (name) => name.endsWith(".spec.ts")).filter(
      timed,
    ),
    desktop: filesUnder(path.join(root, "e2e", "desktop"), (name) =>
      name.endsWith(".desktop.mjs"),
    ).filter(timed),
  };
}

const sizeOf = (file) => (existsSync(file) ? statSync(file).size : 0);
function textFrom(file, offset) {
  const size = sizeOf(file);
  if (size <= offset) return "";
  const buffer = Buffer.alloc(size - offset);
  const fd = openSync(file, "r");
  try {
    readSync(fd, buffer, 0, buffer.length, offset);
  } finally {
    closeSync(fd);
  }
  return buffer.toString("utf8");
}

function killTree(pid) {
  if (process.platform === "win32")
    spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore" });
  else {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      /* already gone */
    }
  }
}

function runChild(command, args, { cwd, env, timeoutMs, stdio }) {
  return new Promise((resolve) => {
    const began = Date.now();
    let timedOut = false;
    let settled = false;
    const child = spawn(command, args, { cwd, env, stdio });
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child.pid);
    }, timeoutMs);
    const done = (code, error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, timedOut, error, seconds: Math.round((Date.now() - began) / 100) / 10 });
    };
    child.on("error", (error) => done(1, error.message));
    child.on("exit", (code) => done(code ?? 1));
  });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const secondsBetween = (from, to) => Math.max(0, Math.round((to - from) / 100) / 10);
/** A time as this PC's clock shows it, HH:mm. */
const clockTime = (ms) => new Date(ms).toTimeString().slice(0, 5);

const appendRecord = (runsFile, value) =>
  appendFileSync(
    runsFile,
    `${JSON.stringify({ ...value, at: new Date().toISOString() })}\n`,
    "utf8",
  );

/** The packages in root's node_modules that are not what its package-lock.json says, for this PC (lockDifferences.mjs
 *  lines). Throws when there is no lock to compare with. */
export function packageDifferences(root = ROOT) {
  const lock = path.join(root, "package-lock.json");
  if (!existsSync(lock)) throw new Error(`there is no package-lock.json in ${root}`);
  return lockDifferences(path.join(root, "node_modules"), lock, process.platform, process.arch);
}

const MAX_PACKAGE_LINES = 50;

/** Why root's packages are not the lock's, with a line per package (the first 50), or null when they are. */
export function packagesProblem(root = ROOT) {
  let lines;
  try {
    lines = packageDifferences(root);
  } catch (error) {
    return {
      why: `the packages could not be compared with package-lock.json: ${error instanceof Error ? error.message : error}`,
      details: [],
    };
  }
  if (!lines.length) return null;
  const details =
    lines.length > MAX_PACKAGE_LINES
      ? [...lines.slice(0, MAX_PACKAGE_LINES), `... and ${lines.length - MAX_PACKAGE_LINES} more`]
      : lines;
  return { why: packagesWhy(lines), details };
}

const BUILDS_APP = /\bbuildShell\b|["']cargo["']\s*,\s*\[\s*["']build["']/;

/** Whether a desktop lane builds an app of its own, rebuilding the dev build the other lanes share (#523). */
export function buildsItsOwnApp(source) {
  return BUILDS_APP.test(source);
}

/** The browser lane's limits: `specLimits` (an object or a file), else e2e/timing-spec-limits.json under root, else
 *  DEFAULT_SPEC_LIMITS. Returns { limits } or { problem }. */
function resolveSpecLimits(root, specLimits, log) {
  if (specLimits !== null && typeof specLimits === "object") {
    const { limits, problems } = parseSpecLimits(JSON.stringify(specLimits));
    return limits
      ? { limits }
      : { problem: `the spec limits given are malformed: ${problems.join("; ")}` };
  }
  const file = path.resolve(specLimits ?? path.join(root, "e2e", "timing-spec-limits.json"));
  if (!existsSync(file)) {
    if (specLimits) return { problem: `there is no spec limits file at ${file}` };
    log(`browser lane: there is no ${file}, so each spec gets ${DEFAULT_SPEC_LIMITS.default} min`);
    return { limits: DEFAULT_SPEC_LIMITS };
  }
  const { limits, problems } = parseSpecLimits(readFileSync(file, "utf8"));
  return limits
    ? { limits }
    : { problem: `the spec limits file ${file} is malformed: ${problems.join("; ")}` };
}

/** A spec's path inside the checkout, with "/". Playwright names a spec by its real path, which is not under a `root`
 *  that holds a link; a link to another Windows drive has no relative path at all, only an absolute one. */
export function specName(root, realRoot, file, paths = path) {
  const full = paths.resolve(root, file);
  const via = paths.relative(root, full);
  const from = paths.isAbsolute(via) || via.startsWith("..") ? realRoot : root;
  return paths.relative(from, full).split(paths.sep).join("/");
}

/** A begun spec's verdict from its tests' last results (a skipped test is fine). */
function judgeSpec(spec, code) {
  const ids = [...spec.began];
  const open = ids.filter((id) => !spec.ended.has(id));
  const failed = ids.filter((id) => {
    const end = spec.ended.get(id);
    return end && end.status !== end.expected && end.status !== "skipped";
  });
  const seconds = secondsBetween(spec.firstAt, spec.lastAt || spec.firstAt);
  if (open.length)
    return {
      ran: true,
      ok: false,
      why: `a test began and never ended (Playwright exited ${code})`,
      seconds,
    };
  if (failed.length)
    return { ran: true, ok: false, why: `${failed.length} of ${ids.length} tests failed`, seconds };
  return { ran: true, ok: true, seconds };
}

/** How long a stopped Playwright's page server gets to free its port before Playwright starts again. */
const RESTART_SETTLE_MS = 2000;

/** One round of the browser lane: Playwright runs the specs in Chromium, and the spec clock (specClockReporter.cjs)
 *  says which spec is running. A spec over its limit is stopped and Playwright starts again with the specs not yet
 *  begun; past the lane's limit or the lanes' end time (endBy, ms), or with no spec begun within the start limit, the
 *  round ends. Writes a test line per spec into the runs file and returns the round's outcome. */
async function runBrowserRound({
  root,
  browser,
  round,
  results,
  env,
  log,
  stdio,
  pollMs,
  record,
  endBy,
}) {
  const { cli, specs, limits } = browser;
  const realRoot = realpathSync(root);
  const rel = (file) => specName(root, realRoot, file);
  const keyOf = (file) => (process.platform === "win32" ? rel(file).toLowerCase() : rel(file));
  const clock = `${results.replace(/\.jsonl$/i, "")}.clock-r${round}.jsonl`;
  const state = new Map();
  const track = (file) => {
    const key = keyOf(file);
    if (!state.has(key)) {
      const name = rel(file);
      state.set(key, {
        name,
        limit: limits.specs[name] ?? limits.default,
        begun: false,
        began: new Set(),
        ended: new Map(),
        firstAt: 0,
        lastAt: 0,
        verdict: null,
      });
    }
    return state.get(key);
  };
  for (const file of specs) track(file);
  const began = Date.now();
  // The round ends at the lane's limit, or at the lanes' end time when that comes first.
  const endFirst = endBy !== undefined && endBy < began + limits.lane * 60_000;
  const laneEnd = endFirst ? endBy : began + limits.lane * 60_000;
  const laneOver = endFirst
    ? `the lanes reached their end time (${clockTime(endBy)})`
    : `the lane reached its ${limits.lane}-minute limit`;
  const resultsOffset = sizeOf(results);
  let clockOffset = sizeOf(clock);
  let badClock = 0;
  let lastCode = 0;
  const issues = [];
  for (let spawns = 0; ; spawns += 1) {
    const pending = [...state.values()].filter((spec) => !spec.begun && !spec.verdict);
    if (!pending.length) break;
    if (Date.now() >= laneEnd) {
      for (const spec of pending) spec.verdict = { ran: false, ok: false, why: laneOver };
      break;
    }
    log(
      `--- Playwright${spawns ? " again" : ""}: ${pending.length} spec(s) in ${BROWSER_PROJECT}, ` +
        `${Math.round(((Date.now() - began) / 60_000) * 10) / 10} of the lane's ${limits.lane} min used` +
        (endFirst ? `, the lanes end at ${clockTime(endBy)}` : ""),
    );
    const args = [
      cli,
      "test",
      ...pending.map((spec) => spec.name),
      `--project=${BROWSER_PROJECT}`,
      `--reporter=list,${SPEC_CLOCK_REPORTER}`,
    ];
    const spawned = Date.now();
    let started = false;
    let sawBegin = false;
    let current = null;
    const child = spawn(process.execPath, args, {
      cwd: root,
      env: { ...env, [SPEC_CLOCK_ENV]: clock },
      stdio,
    });
    const exited = new Promise((resolve) => {
      child.on("error", (error) => resolve({ code: 1, error: error.message }));
      child.on("exit", (code) => resolve({ code: code ?? 1 }));
    });
    const readClock = () => {
      const text = textFrom(clock, clockOffset);
      const end = text.lastIndexOf("\n");
      if (end < 0) return;
      clockOffset += Buffer.byteLength(text.slice(0, end + 1));
      for (const raw of text.slice(0, end).split("\n")) {
        if (!raw.trim()) continue;
        let event;
        try {
          event = JSON.parse(raw);
        } catch {
          badClock += 1;
          continue;
        }
        if (event?.event === "start") started = true;
        else if ((event?.event === "begin" || event?.event === "end") && isText(event.file)) {
          const spec = track(event.file);
          const at = Number.isFinite(event.at) ? event.at : Date.now();
          if (event.event === "begin") {
            sawBegin = true;
            if (!spec.begun) {
              spec.begun = true;
              spec.firstAt = at;
            }
            spec.began.add(event.id);
            if (!current || current.spec !== spec) current = { spec, at };
          } else {
            spec.ended.set(event.id, { status: event.status, expected: event.expected });
            spec.lastAt = at;
          }
        } else if (event?.event !== "done") badClock += 1;
      }
    };
    let stop = null;
    let exit = null;
    while (!exit) {
      exit = await Promise.race([exited, sleep(pollMs).then(() => null)]);
      readClock();
      if (exit) break;
      const now = Date.now();
      if (current && now - current.at > current.spec.limit * 60_000) {
        const spec = current.spec;
        const open = [...spec.began].some((id) => !spec.ended.has(id));
        stop = {
          spec,
          why: open
            ? `stopped at its ${spec.limit}-minute limit`
            : `stopped at its ${spec.limit}-minute limit after its tests had ended: Playwright did not go on`,
          rest: null,
        };
      } else if (now > laneEnd) {
        stop = {
          spec: current?.spec ?? null,
          why: `stopped when ${laneOver}`,
          rest: laneOver,
        };
      } else if (!sawBegin && now - spawned > limits.start * 60_000) {
        stop = {
          spec: null,
          rest: started
            ? `no spec began within ${limits.start} min of Playwright's start`
            : `Playwright did not begin within ${limits.start} min (its page server or warm-up)`,
        };
      }
      if (stop) {
        stop.at = now;
        log(`--- stopping Playwright: ${stop.spec ? `${stop.spec.name} ${stop.why}` : stop.rest}`);
        killTree(child.pid);
        exit = await Promise.race([
          exited,
          sleep(30_000).then(() => ({ code: null, stuck: true })),
        ]);
        readClock();
      }
    }
    lastCode = exit.code;
    if (stop?.spec) {
      stop.spec.verdict = {
        ran: true,
        ok: false,
        stopped: true,
        why: stop.why,
        seconds: secondsBetween(stop.spec.firstAt, stop.at),
      };
    }
    for (const spec of state.values()) {
      if (spec.begun && !spec.verdict) spec.verdict = judgeSpec(spec, exit.code);
    }
    const rest = exit.stuck
      ? "Playwright did not exit within 30 s of being stopped"
      : stop
        ? stop.rest
        : `Playwright exited ${exit.code}${exit.error ? ` (${exit.error})` : ""} before it began this spec`;
    if (exit.stuck)
      issues.push(`browser round ${round}: Playwright did not exit within 30 s of being stopped`);
    if (rest) {
      for (const spec of state.values()) {
        if (!spec.begun && !spec.verdict) spec.verdict = { ran: false, ok: false, why: rest };
      }
      break;
    }
    await sleep(RESTART_SETTLE_MS);
  }

  const all = [...state.values()];
  for (const spec of all) {
    spec.verdict ??= {
      ran: spec.begun,
      ok: false,
      why: "never judged (a bug in timingBudgets.mjs)",
    };
    const v = spec.verdict;
    record({
      type: "test",
      lane: "browser",
      round,
      name: spec.name,
      ran: v.ran,
      ok: v.ok,
      ...(v.ok ? {} : { why: v.why }),
      ...(v.seconds !== undefined ? { seconds: v.seconds } : {}),
      ...(v.stopped ? { stopped: true } : {}),
    });
    if (!v.ok)
      log(`--- ${v.stopped ? "STOPPED" : v.ran ? "FAILED" : "NOT RUN"}: ${spec.name}: ${v.why}`);
  }
  const written = parseResults(textFrom(results, resultsOffset));
  const stopped = all.filter((spec) => spec.verdict.stopped);
  const failed = all.filter(
    (spec) => spec.verdict.ran && !spec.verdict.ok && !spec.verdict.stopped,
  );
  const skipped = all.filter((spec) => !spec.verdict.ran);
  const allOk = all.every((spec) => spec.verdict.ok);
  if (allOk && lastCode !== 0)
    issues.push(`browser round ${round}: Playwright exited ${lastCode} although every spec passed`);
  if (allOk && !written.entries.length)
    issues.push(`browser round ${round}: every spec passed but none recorded a timing`);
  if (badClock)
    issues.push(
      `browser round ${round}: the spec clock ${clock} has ${badClock} line(s) that are not events`,
    );
  for (const why of issues) record({ type: "problem", why });
  const ok = allOk && !issues.length && written.entries.length > 0 && !written.problems.length;
  const why = ok
    ? ""
    : [
        stopped.length && `${stopped.length} spec(s) stopped at a time limit`,
        failed.length && `${failed.length} spec(s) failed`,
        skipped.length && `${skipped.length} spec(s) not run`,
        ...issues.map((issue) => issue.replace(/^browser round \d+: /, "")),
        written.problems.length && `wrote ${written.problems.length} malformed line(s)`,
      ]
        .filter(Boolean)
        .join(", ");
  return {
    round,
    name: `browser: ${specs.length} timed spec(s) in ${BROWSER_PROJECT}`,
    ok,
    why,
    seconds: secondsBetween(began, Date.now()),
    entries: written.entries,
  };
}

/** Runs every timed test `runs` times, round by round, appending to `results`, and writes what ran and what did not
 *  into the runs file beside it (runsFileFor). Returns each step's outcome and the measurements it wrote, and the lanes
 *  that could not run. With `checkPackages`, no lane runs when node_modules is not what package-lock.json says. From
 *  `endBy` (ms) on, no step begins and the one running is stopped. */
export async function runTimedTests({
  root = ROOT,
  runs = 3,
  lanes = ["browser", "desktop"],
  results,
  timeoutMs = 15 * 60_000,
  log = console.log,
  stdio = "inherit",
  checkPackages = false,
  specLimits,
  pollMs = 500,
  endBy,
}) {
  mkdirSync(path.dirname(results), { recursive: true });
  const runsFile = runsFileFor(results);
  const record = (value) => appendRecord(runsFile, value);
  const notRun = [];
  const refuse = (lane, why, details = []) => {
    notRun.push(`${lane} lane: ${why}`);
    record({ type: "lane", lane, ran: false, why, ...(details.length ? { details } : {}) });
  };
  if (checkPackages) {
    const differ = packagesProblem(root);
    if (differ) {
      log(`packages: ${differ.why}; no lane runs`);
      for (const line of differ.details) log(`  ${line}`);
      for (const lane of lanes) refuse(lane, differ.why, differ.details);
      return { results, outcomes: [], notRun };
    }
    log("packages: node_modules is what package-lock.json says");
  }
  const found = discoverTimedTests(root);
  const rel = (file) => path.relative(root, file).split(path.sep).join("/");
  const early = [];
  const late = [];
  if (lanes.includes("browser")) {
    const cli = path.join(root, "node_modules", "@playwright", "test", "cli.js");
    if (!found.browser.length) log("browser lane: no timed spec under e2e/ui yet");
    else if (!existsSync(cli)) {
      refuse("browser", `@playwright/test is not installed in ${root} (see playwright.config.ts)`);
    } else {
      const { limits, problem } = resolveSpecLimits(root, specLimits, log);
      if (problem) refuse("browser", problem);
      else early.push({ lane: "browser", browser: { cli, specs: found.browser, limits } });
    }
  }
  if (lanes.includes("desktop")) {
    if (!found.desktop.length) log("desktop lane: no timed lane under e2e/desktop yet");
    // Node 22 has WebSocket on; 20 and 21 only with this flag, and the lanes talk to the app's webview through it.
    const flags =
      Number(process.versions.node.split(".")[0]) < 22 ? ["--experimental-websocket"] : [];
    for (const file of found.desktop) {
      const step = {
        lane: "desktop",
        test: rel(file),
        name: `desktop: ${rel(file)}`,
        command: process.execPath,
        args: [...flags, file],
      };
      (buildsItsOwnApp(readFileSync(file, "utf8")) ? late : early).push(step);
    }
  }
  const env = { ...process.env, [TIMING_FILE_ENV]: results };
  const outcomes = [];
  // Set when the end time stopped a desktop run: the steps after it are not begun, whatever the clock says just then.
  let ended = false;
  for (const steps of [early, late]) {
    for (let round = 1; round <= runs; round += 1) {
      for (const step of steps) {
        if (step.lane === "browser") {
          log(`\n=== round ${round}/${runs}: browser: ${step.browser.specs.length} timed spec(s)`);
          const outcome = await runBrowserRound({
            root,
            browser: step.browser,
            round,
            results,
            env,
            log,
            stdio,
            pollMs,
            record,
            endBy,
          });
          outcomes.push(outcome);
          log(
            `=== ${outcome.ok ? "ok" : "FAILED"}: ${outcome.name}, ${outcome.entries.length} timing(s), ` +
              `${outcome.seconds} s${outcome.why ? `: ${outcome.why}` : ""}`,
          );
          continue;
        }
        log(`\n=== round ${round}/${runs}: ${step.name}`);
        const left = endBy === undefined ? Infinity : endBy - Date.now();
        if (ended || left <= 0) {
          const why = `the lanes reached their end time (${clockTime(endBy)})`;
          outcomes.push({ round, name: step.name, ok: false, why, seconds: 0, entries: [] });
          record({
            type: "test",
            lane: "desktop",
            round,
            name: step.test,
            ran: false,
            ok: false,
            why,
          });
          log(`=== NOT RUN: ${step.name}: ${why}`);
          continue;
        }
        // A run going at the end time is stopped then, not at its own timeout.
        const cut = left < timeoutMs;
        const offset = sizeOf(results);
        const run = await runChild(step.command, step.args, {
          cwd: root,
          env,
          timeoutMs: cut ? left : timeoutMs,
          stdio,
        });
        if (run.timedOut && cut) ended = true;
        const written = parseResults(textFrom(results, offset));
        const ok =
          run.code === 0 && !run.timedOut && written.entries.length > 0 && !written.problems.length;
        const why = run.timedOut
          ? cut
            ? `stopped when the lanes reached their end time (${clockTime(endBy)})`
            : `timed out after ${timeoutMs / 60_000} min`
          : run.code !== 0
            ? `exit ${run.code}${run.error ? ` (${run.error})` : ""}`
            : !written.entries.length
              ? "passed but recorded no timing"
              : written.problems.length
                ? `wrote ${written.problems.length} malformed line(s)`
                : "";
        outcomes.push({
          round,
          name: step.name,
          ok,
          why,
          seconds: run.seconds,
          entries: written.entries,
        });
        record({
          type: "test",
          lane: "desktop",
          round,
          name: step.test,
          ran: true,
          ok,
          ...(ok ? {} : { why }),
          seconds: run.seconds,
          ...(run.timedOut ? { stopped: true } : {}),
        });
        log(
          `=== ${ok ? "ok" : "FAILED"}: ${step.name}, ${written.entries.length} timing(s), ${run.seconds} s${why ? `: ${why}` : ""}`,
        );
      }
    }
  }
  return { results, outcomes, notRun };
}

// ---- command line ----------------------------------------------------------------------------------------------

const FLAGS = new Set(["report-only", "packages-may-differ"]);

function parseArgs(argv) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith("--")) positional.push(arg);
    else if (arg.includes("="))
      flags[arg.slice(2, arg.indexOf("="))] = arg.slice(arg.indexOf("=") + 1);
    else if (FLAGS.has(arg.slice(2))) flags[arg.slice(2)] = true;
    else if (i + 1 < argv.length) flags[arg.slice(2)] = argv[(i += 1)];
    else throw new Error(`${arg} needs a value`);
  }
  return { flags, positional };
}

const isCI = (env) => !!env.CI && env.CI !== "false" && env.CI !== "0";
const positiveInt = (value, name) => {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1)
    throw new Error(`--${name} must be a whole number of 1 or more, not ${value}`);
  return n;
};
const lanesOf = (value = "browser,desktop") => {
  const lanes = value
    .split(",")
    .map((lane) => lane.trim())
    .filter(Boolean);
  const unknown = lanes.filter((lane) => lane !== "browser" && lane !== "desktop");
  if (!lanes.length || unknown.length)
    throw new Error(`--lanes takes browser and/or desktop, not ${value}`);
  return lanes;
};
const endByOf = (value) => {
  if (value === undefined) return undefined;
  const ms = typeof value === "string" ? Date.parse(value) : NaN;
  if (!Number.isFinite(ms))
    throw new Error(`--end-by must be a time (ISO 8601, with its offset), not ${value}`);
  return ms;
};
const freshResults = () =>
  path.join(
    os.tmpdir(),
    "artdaddy-timing",
    `run-${new Date().toISOString().replace(/[:.]/g, "-")}.jsonl`,
  );

function readBudgets(file) {
  if (!existsSync(file)) return { budgets: new Map(), problems: [] };
  return parseBudgets(readFileSync(file, "utf8"));
}

function compareCommand(flags, positional) {
  const source = positional[0];
  if (!source) throw new Error("compare needs a results file");
  const reportOnly = flags["report-only"] === true || isCI(process.env);
  const budgetsFile = path.resolve(flags.budgets ?? BUDGETS_FILE);
  const { budgets, problems: budgetProblems } = readBudgets(budgetsFile);
  if (budgetProblems.length) {
    console.error(
      `The budgets file ${budgetsFile} is malformed:\n  ${budgetProblems.join("\n  ")}`,
    );
    return 2;
  }
  let lines;
  let ok;
  const runsFile = runsFileFor(source);
  const runs = existsSync(runsFile) ? parseRuns(readFileSync(runsFile, "utf8")) : null;
  if (!existsSync(source) && !runs) {
    lines = [
      `Timing: no results file at ${source}: nothing was measured`,
      `Verdict${reportOnly ? " (report only)" : ""}: FAIL (nothing was measured)`,
    ];
    ok = false;
  } else {
    const { entries, problems } = existsSync(source)
      ? parseResults(readFileSync(source, "utf8"))
      : { entries: [], problems: [] };
    const rows = compareTimings(entries, budgets);
    lines = formatComparison(rows, problems, { entries, reportOnly, source, runs });
    ok = verdictOf(rows, problems, runs).ok;
  }
  console.log(lines.join("\n"));
  if (flags.report) {
    const report = path.resolve(flags.report);
    mkdirSync(path.dirname(report), { recursive: true });
    writeFileSync(report, `${lines.join("\n")}\n`, "utf8");
  }
  return reportOnly || ok ? 0 : 1;
}

/** What `run` and `calibrate` pass to runTimedTests from their flags, besides the runs and the results file. */
const runOptions = (flags) => ({
  lanes: lanesOf(flags.lanes),
  timeoutMs: positiveInt(flags["timeout-min"] ?? 15, "timeout-min") * 60_000,
  // CI has just run npm ci; elsewhere a time taken on other packages is not the candidate's time.
  checkPackages: !isCI(process.env) && flags["packages-may-differ"] !== true,
  specLimits: flags["spec-limits"] === undefined ? undefined : path.resolve(flags["spec-limits"]),
  endBy: endByOf(flags["end-by"]),
});

async function runCommand(flags) {
  const results = path.resolve(flags.results ?? process.env[TIMING_FILE_ENV] ?? freshResults());
  const out = await runTimedTests({
    runs: positiveInt(flags.runs ?? 3, "runs"),
    results,
    ...runOptions(flags),
  });
  return summarise(out);
}

function summarise({ results, outcomes, notRun }) {
  const failed = outcomes.filter((outcome) => !outcome.ok);
  console.log(
    `\nTimed runs: ${outcomes.length - failed.length} of ${outcomes.length} ok. Results: ${results}`,
  );
  for (const outcome of failed)
    console.log(`  FAILED round ${outcome.round}: ${outcome.name}: ${outcome.why}`);
  for (const line of notRun) console.log(`  NOT RUN ${line}`);
  return failed.length || notRun.length ? 1 : 0;
}

async function calibrateCommand(flags) {
  const budgetsFile = path.resolve(flags.budgets ?? BUDGETS_FILE);
  const { budgets, problems: budgetProblems } = readBudgets(budgetsFile);
  if (budgetProblems.length) {
    console.error(
      `The budgets file ${budgetsFile} is malformed:\n  ${budgetProblems.join("\n  ")}`,
    );
    return 2;
  }
  let entries;
  let status = 0;
  if (flags.from) {
    const parsed = parseResults(readFileSync(path.resolve(flags.from), "utf8"));
    if (parsed.problems.length) {
      for (const p of parsed.problems)
        console.error(`  MALFORMED line ${p.line}: ${p.reason}: ${clip(p.text)}`);
      console.error(
        `Not calibrating from ${flags.from}: fix or remove the malformed line(s) first.`,
      );
      return 1;
    }
    entries = parsed.entries;
  } else {
    const out = await runTimedTests({
      runs: positiveInt(flags.runs ?? 5, "runs"),
      results: path.resolve(flags.results ?? freshResults()),
      ...runOptions(flags),
    });
    status = summarise(out);
    entries = out.outcomes.filter((outcome) => outcome.ok).flatMap((outcome) => outcome.entries);
  }
  const result = calibrateBudgets(entries, budgets, { machine: os.hostname() });
  console.log(
    `\nCalibration on ${os.hostname()} (median + ${HEADROOM * 100}%, from ${MIN_SAMPLES}+ ` +
      `${flags.from ? `measurements in ${flags.from}` : "runs of a test that passed"}):`,
  );
  for (const a of result.added)
    console.log(
      `  ADDED  ${a.scenario}: ${a.budget} ms (median ${whole(a.ms)} of ${runsOf(a.runs)})`,
    );
  for (const k of result.kept)
    console.log(
      `  KEPT   ${k.scenario}: ${k.budget} ms (measured ${whole(k.ms)} now; delete its line to measure it again)`,
    );
  for (const t of result.tooFew)
    console.log(`  SKIPPED ${t.scenario}: ${runsOf(t.runs)}, needs ${MIN_SAMPLES}`);
  if (result.otherMachines)
    console.log(`  ignored ${result.otherMachines} measurement(s) from other machines`);
  if (result.added.length) {
    writeFileSync(budgetsFile, formatBudgets(result.budgets), "utf8");
    console.log(`Wrote ${budgetsFile}`);
  } else console.log("No budget added.");
  return status;
}

/** Exit 0 when node_modules is what package-lock.json says; 3, with why and each package, when it is not or cannot be
 *  compared, and then with --results the NOT RUN line for every lane in that file's runs file. */
function packagesCommand(flags) {
  const problem = packagesProblem(ROOT);
  if (!problem) {
    console.log(`Packages: node_modules is what package-lock.json says (${ROOT})`);
    return 0;
  }
  console.log(`Packages: ${problem.why}`);
  for (const line of problem.details) console.log(`  ${line}`);
  if (flags.results) {
    const runsFile = runsFileFor(path.resolve(flags.results));
    mkdirSync(path.dirname(runsFile), { recursive: true });
    appendRecord(runsFile, {
      type: "lane",
      lane: "all",
      ran: false,
      why: problem.why,
      ...(problem.details.length ? { details: problem.details } : {}),
    });
  }
  return 3;
}

async function main(argv) {
  const [command, ...rest] = argv;
  const { flags, positional } = parseArgs(rest);
  if (command === "compare") return compareCommand(flags, positional);
  if (command === "run") return runCommand(flags);
  if (command === "calibrate") return calibrateCommand(flags);
  if (command === "packages") return packagesCommand(flags);
  console.error(
    "usage: node scripts/qa/timingBudgets.mjs compare <results.jsonl> | run | calibrate | packages (see the header)",
  );
  return 2;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (error) => {
      console.error(error instanceof Error ? error.message : error);
      process.exit(2);
    },
  );
}
