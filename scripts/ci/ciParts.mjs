// The two longest CI jobs, run as parts at the same time (art-daddy/backlog#1099).
//
// The real-browser UI job (Playwright, one worker) and the export suite (vitest.smoke.config.ts, two workers) each took
// one runner for 80 to 130 minutes per OS, so a change had its last answer two hours after its push. ci.yml runs each
// of them as N parts per OS on N runners, and this script is what makes the N parts the same check the one job was:
//
//   plan    in each part, before the tests: reads the list of the whole suite (Playwright's --list, `vitest list`),
//           splits it into N parts by the time each piece took on earlier runs (ciPartTimes.json: the longest piece
//           first, onto the part with the least so far), checks that the N parts hold every test exactly once, and
//           writes this part's share: a --test-list file for Playwright, a list of files for vitest.
//   check   in each part, after the tests: the part's report holds exactly its share. A share the runner did not
//           select (a name it read differently, a filter that matched nothing) fails the part here.
//   parts   in the closing job: every part of this OS is in this run, once, and passed. A part that is missing,
//           cancelled, skipped or failed fails the closing job, which carries the check name the one job had.
//   whole   in the closing job: the parts' records, downloaded, read the same list and together ran every test of it
//           exactly once. For the browser it also merges their reports and timings into one, for the reports that
//           read the whole run.
//   times   rebuilds ciPartTimes.json from the reports of earlier runs.
//
//   node scripts/ci/ciParts.mjs plan browser --list <list.json> --family Windows --part 1 --of 3 --out <dir>
//   node scripts/ci/ciParts.mjs check browser --plan <dir>/plan.json --report <results.json>
//   node scripts/ci/ciParts.mjs parts --job "real-browser UI + compositor pixels" --os windows-latest --of 3
//   node scripts/ci/ciParts.mjs whole browser --records <dir> --of 3 --out <dir>
//   node scripts/ci/ciParts.mjs times --out scripts/ci/ciPartTimes.json --runs "<which runs>" \
//     --browser windows=<results.json> ... --exports windows=<full-smoke.json> ...
//
// Node's own modules only: the closing job runs it without `npm ci`.
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));

export const KINDS = ["browser", "exports"];
/** The OS families the times are kept for, by the runner's RUNNER_OS. */
export const FAMILIES = { windows: "windows", linux: "linux", macos: "macos" };
/** What a piece with nothing measured for it is taken to cost, per test (browser) or per file (exports). */
export const UNMEASURED_SECONDS = { browser: 6, exports: 60 };
/** A Windows command line through cmd.exe holds 8,191 characters; the export files of one part are passed on it. */
export const MAX_FILES_CHARS = 7000;
/** Playwright's separator of the titles in a test's name; also how the keys below are written. */
const SEP = " \u203a ";

const fail = (message) => {
  throw new Error(message);
};
const byKey = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const sorted = (keys) => [...keys].sort(byKey);
export const listHash = (keys) => createHash("sha256").update(sorted(keys).join("\n")).digest("hex");

export function family(name) {
  const found = FAMILIES[String(name ?? "").toLowerCase()];
  if (!found) fail(`the OS family must be Windows, Linux or macOS (RUNNER_OS), got "${name}"`);
  return found;
}

/** Keys that occur more than once. */
export function duplicates(keys) {
  const seen = new Set();
  const twice = new Set();
  for (const key of keys) (seen.has(key) ? twice : seen).add(key);
  return sorted(twice);
}

// ---------------------------------------------------------------------------------------------------------------
// What the suites hold

/** Every test of a Playwright JSON report, a run's or a --list's: `[project] file › describe › … › title`, which is
 *  unique (Playwright refuses two tests of one title in a file). `file` is relative to the config's test folder. */
export function browserTests(report) {
  if (!Array.isArray(report?.suites)) fail("not a Playwright JSON report: it has no suites");
  const tests = [];
  const walk = (suite, file, titles) => {
    for (const spec of suite.specs ?? []) {
      // A test declared in a helper file carries the helper's name, and --test-list selects by that name: a list of
      // the files that were loaded could not select it.
      if (spec.file !== undefined && spec.file !== file)
        fail(`${spec.file}:${spec.line} holds a test of ${file}, which a list of test files cannot select`);
      for (const test of spec.tests ?? []) {
        const project = test.projectName;
        if (typeof project !== "string" || !project) fail(`a test of ${file} has no project`);
        tests.push({ project, file, key: `[${project}] ${[file, ...titles, spec.title].join(SEP)}`, status: test.status });
      }
    }
    for (const child of suite.suites ?? []) walk(child, file, [...titles, child.title]);
  };
  for (const top of report.suites) {
    if (typeof top?.file !== "string" || !top.file) fail("a suite at the top of the report names no file");
    walk(top, top.file, []);
  }
  const twice = duplicates(tests.map((t) => t.key));
  if (twice.length) fail(`the report names ${twice.length} tests twice, the first: ${twice[0]}`);
  return tests;
}

/** A line of a Playwright --test-list file must mean the one project and file it names: no delimiter in either, no
 *  "#" that would make it a comment, no ":<number>" that Playwright would read as a line. */
function testListLine(project, file) {
  const unsafe = (text) => /[\r\n>\u203a[\]]/.test(text) || text.trim() !== text || !text;
  if (unsafe(project) || unsafe(file) || file.startsWith("#") || /:\d+$/.test(file))
    fail(`"[${project}] > ${file}" cannot be written as a line of a test list`);
  return `[${project}] > ${file}`;
}

/** The browser suite in pieces a part runs whole: one project's tests of one file. */
export function browserPieces(tests) {
  const pieces = new Map();
  for (const t of tests) {
    const key = `[${t.project}] ${t.file}`;
    const piece = pieces.get(key) ?? { key, line: testListLine(t.project, t.file), tests: [] };
    piece.tests.push(t.key);
    pieces.set(key, piece);
  }
  return [...pieces.values()];
}

/** A file of a vitest list or report, relative to the repository with "/". */
export function repoPath(file, root) {
  const rel = relative(root, resolve(root, String(file))).replace(/\\/g, "/");
  if (!rel || rel === ".." || rel.startsWith("../") || /^[A-Za-z]:/.test(rel) || rel.startsWith("/"))
    fail(`${file} is not inside ${root}`);
  return rel;
}

/** The files of `vitest list --filesOnly --json` (an array of { file }) or of a vitest JSON report (testResults). */
export function exportFiles(report, root) {
  const files = Array.isArray(report) ? report.map((entry) => entry?.file) : report?.testResults?.map((r) => r?.name);
  if (!Array.isArray(files)) fail("neither a vitest list nor a vitest JSON report");
  const paths = files.map((file) => repoPath(file, root));
  const twice = duplicates(paths);
  if (twice.length) fail(`the vitest list names ${twice[0]} twice`);
  return paths;
}

/** vitest selects the files whose path CONTAINS a filter, in any case (vitest 3, filterFiles). A part passes its
 *  files as filters, so each must be a plain path that no other file of the suite contains. */
export function exportPieces(files) {
  const lower = files.map((f) => f.toLowerCase());
  return files.map((file, i) => {
    if (!/^[\w./@+-]+$/.test(file) || file.startsWith("-"))
      fail(`${file} cannot be passed to vitest as a filter (only letters, digits and _ . / @ + -)`);
    const also = files.filter((other, j) => j !== i && lower[j].includes(lower[i]));
    if (also.length) fail(`as a vitest filter, ${file} would also select ${also.join(", ")}`);
    return { key: file, line: file, tests: [file] };
  });
}

// ---------------------------------------------------------------------------------------------------------------
// The split

/** What each piece is expected to take on `fam`, in tenths of a second (whole numbers, so every runner adds them up to
 *  the same total): what it took on this OS, scaled to the tests it has now; else what it took on the other OSes;
 *  else its tests (browser) or itself (exports) at the OS's mean. */
export function weigh(pieces, kind, times, fam) {
  const table = times?.[kind] ?? {};
  const own = table[fam] ?? {};
  const others = Object.entries(table)
    .filter(([name]) => name !== fam)
    .map(([, t]) => t);
  const scaled = (entry, count) =>
    entry && Number.isFinite(entry.seconds) && entry.seconds >= 0
      ? entry.seconds * (entry.tests > 0 && kind === "browser" ? count / entry.tests : 1)
      : null;
  const perUnit = Number.isFinite(own.mean) && own.mean > 0 ? own.mean : UNMEASURED_SECONDS[kind];
  return pieces.map((piece) => {
    const count = piece.tests.length;
    let seconds = scaled(own.pieces?.[piece.key], count);
    let from = "measured";
    if (seconds === null) {
      const elsewhere = others.map((t) => scaled(t.pieces?.[piece.key], count)).filter((s) => s !== null);
      seconds = elsewhere.length ? elsewhere.reduce((a, b) => a + b, 0) / elsewhere.length : null;
      from = "measured on another OS";
    }
    if (seconds === null) {
      seconds = perUnit * count;
      from = "not measured";
    }
    return { ...piece, tenths: Math.max(1, Math.round(seconds * 10)), from };
  });
}

/** Splits weighed pieces into `of` parts: the longest first, onto the part with the least so far. The same pieces give
 *  the same parts on every runner: ties go to the smaller key and then to the lower part. */
export function split(weighed, of) {
  if (!Number.isInteger(of) || of < 1) fail(`the number of parts must be a whole number from 1, got ${of}`);
  const parts = Array.from({ length: of }, (_, i) => ({ part: i + 1, tenths: 0, pieces: [] }));
  const order = [...weighed].sort((a, b) => b.tenths - a.tenths || byKey(a.key, b.key));
  for (const piece of order) {
    let least = parts[0];
    for (const part of parts) if (part.tenths < least.tenths) least = part;
    least.pieces.push(piece);
    least.tenths += piece.tenths;
  }
  return parts;
}

/** Problems with `shares` (lists of test keys, one per part) as a split of `tests`: a test in no part, a test in two
 *  parts or twice in one, a test no list holds, an empty part. None means every test is in exactly one part. */
export function partitionProblems(tests, shares) {
  const problems = [];
  const owner = new Map();
  const all = new Set(tests);
  shares.forEach((share, i) => {
    if (!share.length) problems.push(`part ${i + 1} has no tests`);
    for (const key of share) {
      if (!all.has(key)) problems.push(`part ${i + 1} has a test the list does not: ${key}`);
      if (owner.has(key)) problems.push(`${key} is in part ${owner.get(key)} and in part ${i + 1}`);
      else owner.set(key, i + 1);
    }
  });
  for (const key of tests) if (!owner.has(key)) problems.push(`${key} is in no part`);
  return problems;
}

/** This part's share of a suite: pieces, their lines for the runner, and the record every later check reads. */
export function planPart({ kind, pieces, tests, times, family: fam, part, of, run = {} }) {
  if (!KINDS.includes(kind)) fail(`the kind must be ${KINDS.join(" or ")}, got "${kind}"`);
  if (!tests.length) fail(`the ${kind} list is empty: there is nothing to split`);
  if (!Number.isInteger(part) || part < 1 || part > of) fail(`part ${part} is not one of 1 to ${of}`);
  if (pieces.length < of) fail(`${pieces.length} pieces cannot fill ${of} parts`);
  const parts = split(weigh(pieces, kind, times, fam), of);
  const shares = parts.map((p) => p.pieces.flatMap((piece) => piece.tests));
  const problems = partitionProblems(tests, shares);
  if (problems.length) fail(`the parts do not hold every test exactly once: ${problems.slice(0, 5).join("; ")}`);
  const mine = parts[part - 1];
  return {
    record: {
      kind,
      family: fam,
      part,
      of,
      run,
      list: { count: tests.length, hash: listHash(tests) },
      tests: sorted(tests),
      mine: sorted(shares[part - 1]),
      pieces: mine.pieces.map((p) => ({ key: p.key, seconds: p.tenths / 10, from: p.from, tests: p.tests.length })),
      expected: parts.map((p) => ({
        part: p.part,
        minutes: Math.round(p.tenths / 60) / 10,
        pieces: p.pieces.length,
        tests: p.pieces.reduce((n, piece) => n + piece.tests.length, 0),
      })),
    },
    lines: sorted(mine.pieces.map((p) => p.line)),
  };
}

// ---------------------------------------------------------------------------------------------------------------
// The checks

/** Whether a part's report holds exactly its share: the tests it should have and did not, the ones it should not have
 *  and did, and the ones it holds twice. */
export function checkPart(record, reported) {
  const mine = new Set(record.mine);
  const seen = new Set(reported);
  const missing = record.mine.filter((key) => !seen.has(key));
  const extra = sorted(seen).filter((key) => !mine.has(key));
  const twice = duplicates(reported);
  return { ok: !missing.length && !extra.length && !twice.length, missing, extra, twice };
}

/** The closing job's view of the parts' records ({ plan, ran }): every part 1..of once, all of one list, each ran
 *  exactly its share, and together they ran every test of the list exactly once. */
export function checkWhole(records, { of, kind, run = {} }) {
  const problems = [];
  const byPart = new Map();
  for (const { plan } of records) {
    if (plan?.kind !== kind) problems.push(`a record of part ${plan?.part} is of ${plan?.kind}, not ${kind}`);
    if (plan?.of !== of) problems.push(`a record of part ${plan?.part} split the suite into ${plan?.of}, not ${of}`);
    if (byPart.has(plan?.part)) problems.push(`part ${plan?.part} has two records`);
    byPart.set(plan?.part, true);
    for (const field of ["id", "sha"])
      if (run[field] && plan?.run?.[field] !== run[field])
        problems.push(`the record of part ${plan?.part} is from ${field} ${plan?.run?.[field]}, not ${run[field]}`);
  }
  for (let part = 1; part <= of; part++) if (!byPart.has(part)) problems.push(`part ${part} of ${of} left no record`);
  const lists = new Set(records.map(({ plan }) => plan?.list?.hash));
  if (lists.size > 1) problems.push(`the parts read ${lists.size} different lists of the suite`);
  const tests = records[0]?.plan?.tests ?? [];
  for (const { plan } of records) {
    if (listHash(plan?.tests ?? []) !== plan?.list?.hash || (plan?.tests ?? []).length !== plan?.list?.count)
      problems.push(`the record of part ${plan?.part} does not hold the list it names`);
    if (plan?.family !== records[0]?.plan?.family)
      problems.push(`part ${plan?.part} planned for ${plan?.family}, part ${records[0]?.plan?.part} for ${records[0]?.plan?.family}`);
  }
  for (const { plan, ran } of records) {
    const result = checkPart(plan ?? { mine: [] }, ran?.reported ?? []);
    if (!result.ok)
      problems.push(
        `part ${plan?.part} did not run exactly its share: ${result.missing.length} missing, ${result.extra.length} extra, ${result.twice.length} twice`,
      );
  }
  const ordered = [...records].sort((a, b) => (a.plan?.part ?? 0) - (b.plan?.part ?? 0));
  problems.push(...partitionProblems(tests, ordered.map(({ ran }) => ran?.reported ?? [])).slice(0, 20));
  return { ok: problems.length === 0, problems, tests: tests.length };
}

/** The parts of a closing job's check among a run's jobs ("<job> (<os>, part <k> of <n>)", with the "<caller> / "
 *  prefix a called workflow's jobs carry), and what is wrong with them. Only "success" passes: skipped, cancelled,
 *  failed, missing or unfinished is a part that did not pass. */
export function partJobs(jobs, { job, os, of }) {
  const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const name = new RegExp(`^(?:.+ / )?${escape(job)} \\(${escape(os)}, part (\\d+) of (\\d+)\\)$`);
  const found = [];
  for (const j of jobs) {
    const m = name.exec(j.name ?? "");
    if (m) found.push({ part: Number(m[1]), of: Number(m[2]), job: j });
  }
  const problems = [];
  for (const f of found)
    if (f.of !== of || f.part < 1 || f.part > of) problems.push(`"${f.job.name}" is not a part of ${of}`);
  const parts = [];
  for (let part = 1; part <= of; part++) {
    const mine = found.filter((f) => f.part === part && f.of === of);
    if (mine.length !== 1) {
      problems.push(`${job} (${os}) part ${part} of ${of} is ${mine.length ? `in this run ${mine.length} times` : "not in this run"}`);
      continue;
    }
    const j = mine[0].job;
    parts.push({ part, name: j.name, status: j.status, conclusion: j.conclusion, url: j.html_url, started: j.started_at, completed: j.completed_at });
    if (j.status !== "completed" || j.conclusion !== "success")
      problems.push(`"${j.name}" ${j.status === "completed" ? `ended ${j.conclusion}` : `is ${j.status}`}`);
  }
  return { ok: problems.length === 0, parts, problems };
}

/** The parts' Playwright reports as one: every part's suites, their counts added, from the first start to the last
 *  end. The configuration is the first part's (every part runs the same one). */
export function mergeBrowserReports(reports) {
  if (!reports.length) fail("no reports to merge");
  const starts = reports.map((r) => Date.parse(r.stats?.startTime));
  const ends = reports.map((r, i) => starts[i] + Number(r.stats?.duration));
  const known = (values) => values.filter(Number.isFinite);
  const sum = (field) => reports.reduce((n, r) => n + (Number(r.stats?.[field]) || 0), 0);
  const first = known(starts).length ? Math.min(...known(starts)) : null;
  const last = known(ends).length ? Math.max(...known(ends)) : null;
  return {
    config: reports[0].config,
    suites: reports.flatMap((r) => r.suites ?? []),
    errors: reports.flatMap((r) => r.errors ?? []),
    stats: {
      ...(first !== null ? { startTime: new Date(first).toISOString() } : {}),
      ...(first !== null && last !== null ? { duration: last - first } : {}),
      expected: sum("expected"),
      skipped: sum("skipped"),
      unexpected: sum("unexpected"),
      flaky: sum("flaky"),
    },
  };
}

/** JSON-lines files as one, each ending in a newline so no two records share a line. */
export const joinLines = (texts) => texts.map((t) => (t && !t.endsWith("\n") ? `${t}\n` : t)).join("");

// ---------------------------------------------------------------------------------------------------------------
// The measured times

const median = (values) => {
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
};
const tenth = (seconds) => Math.round(seconds * 10) / 10;

/** Seconds per piece in one run's report: the browser's per project and file (every attempt of every test, retries
 *  included), the export suite's per file (its wall time). A file's path starts at its "src/" folder. */
export function measure(kind, report) {
  const pieces = {};
  if (kind === "browser") {
    for (const t of browserTestsWithResults(report)) {
      const key = `[${t.project}] ${t.file}`;
      const piece = (pieces[key] ??= { seconds: 0, tests: 0 });
      piece.seconds += t.seconds;
      piece.tests += 1;
    }
  } else {
    for (const r of report?.testResults ?? []) {
      const name = String(r.name).replace(/\\/g, "/");
      const at = name.search(/(^|\/)src\//);
      if (at < 0) fail(`${r.name} is not under a src/ folder`);
      const key = name.slice(name[at] === "/" ? at + 1 : at);
      pieces[key] = { seconds: Math.max(0, (Number(r.endTime) - Number(r.startTime)) / 1000), tests: 1 };
    }
  }
  return pieces;
}

function browserTestsWithResults(report) {
  const out = [];
  const walk = (suite, file) => {
    for (const spec of suite.specs ?? [])
      for (const test of spec.tests ?? [])
        out.push({
          project: test.projectName,
          file,
          seconds: (test.results ?? []).reduce((n, r) => n + (Number(r.duration) || 0), 0) / 1000,
        });
    for (const child of suite.suites ?? []) walk(child, file);
  };
  for (const top of report?.suites ?? []) walk(top, top.file);
  return out;
}

/** The times table from several runs' reports ({ kind, family, report }): per piece, the median of its runs. */
export function buildTimes(inputs, runs) {
  const table = {
    about:
      "Seconds each piece of the two split CI suites took on GitHub's runners, per OS family: the median of the runs below. " +
      "browser: per [project] file, every attempt of its tests, with the number of tests it had (scripts/ci/ciParts.mjs " +
      "scales by the tests it has now); mean is seconds per test. exports: per file, its wall time with two workers; mean " +
      "is seconds per file. A piece missing here is weighed by another OS's time, else by the mean. Rebuilt with " +
      "`node scripts/ci/ciParts.mjs times` from the reports the parts upload; a stale table only unbalances the parts, " +
      "it cannot drop a test.",
    runs,
  };
  for (const kind of KINDS) {
    const families = {};
    for (const { family: fam, report } of inputs.filter((i) => i.kind === kind)) {
      const measured = measure(kind, report);
      for (const [key, value] of Object.entries(measured)) {
        const slot = ((families[fam] ??= {})[key] ??= []);
        slot.push(value);
      }
    }
    if (!Object.keys(families).length) continue;
    table[kind] = {};
    for (const fam of Object.keys(families).sort(byKey)) {
      const pieces = {};
      let seconds = 0;
      let units = 0;
      for (const key of Object.keys(families[fam]).sort(byKey)) {
        const runsOf = families[fam][key];
        const entry = { seconds: tenth(median(runsOf.map((v) => v.seconds))) };
        if (kind === "browser") entry.tests = Math.round(median(runsOf.map((v) => v.tests)));
        pieces[key] = entry;
        seconds += entry.seconds;
        units += kind === "browser" ? entry.tests : 1;
      }
      table[kind][fam] = { mean: tenth(units ? seconds / units : 0), pieces };
    }
  }
  return table;
}

/** The table as the committed file: one line per piece, so a rebuilt table diffs by piece. */
export function formatTimes(table) {
  return `${JSON.stringify(table, null, 1).replace(
    /\{\n\s*"seconds": (-?[\d.e+-]+)(?:,\n\s*"tests": (\d+))?\n\s*\}/g,
    (_, seconds, tests) => (tests === undefined ? `{ "seconds": ${seconds} }` : `{ "seconds": ${seconds}, "tests": ${tests} }`),
  )}\n`;
}

// ---------------------------------------------------------------------------------------------------------------
// The command line

const readJson = (path) => {
  if (!existsSync(path)) fail(`${path} does not exist`);
  try {
    return JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/, ""));
  } catch (error) {
    fail(`${path} is not readable JSON: ${error.message}`);
  }
};

function args(argv) {
  const positional = [];
  const named = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith("--")) {
      positional.push(arg);
      continue;
    }
    const value = argv[i + 1];
    if (value === undefined || value.startsWith("--")) fail(`${arg} needs a value`);
    (named[arg.slice(2)] ??= []).push(value);
    i++;
  }
  const one = (name, required = true) => {
    const values = named[name] ?? [];
    if (values.length > 1) fail(`--${name} was given more than once`);
    if (required && !values.length) fail(`--${name} is required`);
    return values[0];
  };
  const number = (name) => {
    const value = Number(one(name));
    if (!Number.isInteger(value) || value < 1) fail(`--${name} must be a whole number from 1`);
    return value;
  };
  return { positional, named, one, number };
}

const thisRun = (env) => ({
  id: env.GITHUB_RUN_ID ?? null,
  attempt: env.GITHUB_RUN_ATTEMPT ?? null,
  sha: env.GITHUB_SHA ?? null,
});

const kindOf = (positional) => {
  const kind = positional[1];
  if (!KINDS.includes(kind)) fail(`say which suite: ${KINDS.join(" or ")}`);
  return kind;
};

const timesFile = (a) => a.one("times", false) ?? join(here, "ciPartTimes.json");

function listOf(kind, report, root) {
  if (kind === "browser") {
    if (Array.isArray(report?.errors) && report.errors.length)
      fail(`the browser list has ${report.errors.length} errors, the first: ${String(report.errors[0]?.message ?? "").slice(0, 300)}`);
    const tests = browserTests(report);
    return { tests: tests.map((t) => t.key), pieces: browserPieces(tests) };
  }
  const files = exportFiles(report, root);
  return { tests: files, pieces: exportPieces(files) };
}

function planCommand(a, env, io) {
  const kind = kindOf(a.positional);
  const out = a.one("out");
  const root = process.cwd();
  const { tests, pieces } = listOf(kind, readJson(a.one("list")), root);
  const { record, lines } = planPart({
    kind,
    pieces,
    tests,
    times: readJson(timesFile(a)),
    family: family(a.one("family")),
    part: a.number("part"),
    of: a.number("of"),
    run: thisRun(env),
  });
  if (kind === "exports" && lines.join(" ").length > MAX_FILES_CHARS)
    fail(`part ${record.part}'s ${lines.length} files make a command line over ${MAX_FILES_CHARS} characters: split the suite into more parts`);
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, "plan.json"), `${JSON.stringify(record, null, 1)}\n`);
  writeFileSync(join(out, kind === "browser" ? "tests.txt" : "files.txt"), `${lines.join("\n")}\n`);
  const browser = kind === "browser";
  const table = [
    `### ${browser ? "Browser" : "Export"} suite, part ${record.part} of ${record.of} (${record.family})`,
    "",
    `${record.list.count} ${browser ? "tests" : "files"} in the suite; this part runs ${record.mine.length} of them${browser ? `, in ${record.pieces.length} pieces` : ""}.`,
    "",
    browser
      ? "| part | expected minutes of tests | pieces | tests |"
      : "| part | expected minutes of files (two run at a time: the part takes about half) | files |",
    browser ? "| --- | --- | --- | --- |" : "| --- | --- | --- |",
    ...record.expected.map(
      (p) => `| ${p.part === record.part ? `**${p.part}**` : p.part} | ${p.minutes} | ${p.pieces} |${browser ? ` ${p.tests} |` : ""}`,
    ),
    "",
  ];
  const unmeasured = record.pieces.filter((p) => p.from !== "measured");
  if (unmeasured.length) table.push(`Not measured on this OS, so estimated: ${unmeasured.map((p) => `\`${p.key}\``).join(", ")}.`, "");
  io.log(table.join("\n"));
  if (env.GITHUB_STEP_SUMMARY) io.summary(env.GITHUB_STEP_SUMMARY, table.join("\n"));
  return 0;
}

function reported(kind, report, root) {
  return kind === "browser" ? browserTests(report).map((t) => t.key) : exportFiles(report, root);
}

function checkCommand(a, env, io) {
  const kind = kindOf(a.positional);
  const planPath = a.one("plan");
  const record = readJson(planPath);
  if (record.kind !== kind) fail(`${planPath} is a plan of ${record.kind}, not ${kind}`);
  const reportPath = a.one("report");
  const keys = reported(kind, readJson(reportPath), process.cwd());
  const result = checkPart(record, keys);
  const ranPath = join(dirname(planPath), "ran.json");
  writeFileSync(ranPath, `${JSON.stringify({ kind, part: record.part, of: record.of, run: thisRun(env), reported: sorted(keys) }, null, 1)}\n`);
  if (result.ok) {
    io.log(`part ${record.part} of ${record.of}: the report holds exactly this part's ${record.mine.length} ${kind === "browser" ? "tests" : "files"}`);
    return 0;
  }
  const show = (label, list) => (list.length ? [`${label} (${list.length}):`, ...list.slice(0, 30).map((k) => `  ${k}`)] : []);
  for (const line of [...show("in this part's share, not in its report", result.missing), ...show("in its report, not in its share", result.extra), ...show("in its report twice", result.twice)])
    io.log(line);
  io.log(
    `::error title=Part ${record.part} of ${record.of} did not run its share::${result.missing.length} missing, ${result.extra.length} extra, ${result.twice.length} twice (the list is in the log above)`,
  );
  return 1;
}

async function githubJson(url, token, { tries = 4, wait = (ms) => new Promise((done) => setTimeout(done, ms)) } = {}) {
  let last;
  for (let attempt = 1; attempt <= tries; attempt++) {
    try {
      const response = await fetch(url, {
        headers: { accept: "application/vnd.github+json", authorization: `Bearer ${token}`, "x-github-api-version": "2022-11-28" },
      });
      if (response.ok) return await response.json();
      last = new Error(`${url} answered ${response.status}`);
      if (response.status < 500 && response.status !== 429) break;
    } catch (error) {
      last = error;
    }
    if (attempt < tries) await wait(5000 * attempt);
  }
  throw last;
}

/** Every job of this run's attempt, page by page. */
export async function runJobs(env, get = githubJson) {
  const api = env.GITHUB_API_URL || "https://api.github.com";
  const { GITHUB_REPOSITORY: repo, GITHUB_RUN_ID: id, GITHUB_RUN_ATTEMPT: attempt, GITHUB_TOKEN: token } = env;
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo ?? "") || !/^\d+$/.test(id ?? "") || !/^\d+$/.test(attempt ?? ""))
    fail("GITHUB_REPOSITORY, GITHUB_RUN_ID and GITHUB_RUN_ATTEMPT must name this run");
  if (!token) fail("GITHUB_TOKEN is needed to read this run's jobs");
  const jobs = [];
  for (let page = 1; page <= 20; page++) {
    const body = await get(`${api}/repos/${repo}/actions/runs/${id}/attempts/${attempt}/jobs?per_page=100&page=${page}`, token);
    if (!Array.isArray(body?.jobs)) fail("GitHub's answer holds no jobs");
    jobs.push(...body.jobs);
    if (body.jobs.length < 100 || (Number.isFinite(body.total_count) && jobs.length >= body.total_count)) return jobs;
  }
  fail("this run has more jobs than 20 pages of them");
}

async function partsCommand(a, env, io, get) {
  const job = a.one("job");
  const os = a.one("os");
  const of = a.number("of");
  const result = partJobs(await runJobs(env, get), { job, os, of });
  const minutes = (p) => (p.started && p.completed ? Math.round((Date.parse(p.completed) - Date.parse(p.started)) / 6000) / 10 : "");
  const table = [
    `### ${job} (${os}): its ${of} parts`,
    "",
    "| part | result | minutes | job |",
    "| --- | --- | --- | --- |",
    ...result.parts.map((p) => `| ${p.part} | ${p.status === "completed" ? p.conclusion : p.status} | ${minutes(p)} | [${p.name}](${p.url}) |`),
    "",
  ];
  io.log(table.join("\n"));
  if (env.GITHUB_STEP_SUMMARY) io.summary(env.GITHUB_STEP_SUMMARY, table.join("\n"));
  if (result.ok) {
    io.log(`all ${of} parts of ${job} (${os}) passed`);
    return 0;
  }
  for (const problem of result.problems) io.log(`::error title=${job} (${os})::${problem.replace(/[\r\n]+/g, " ")}`);
  return 1;
}

function wholeCommand(a, env, io) {
  const kind = kindOf(a.positional);
  const dir = a.one("records");
  const of = a.number("of");
  const out = a.one("out", kind === "browser");
  const folders = existsSync(dir) ? readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory()) : [];
  const records = [];
  const problems = [];
  for (const folder of folders) {
    // A part's record holds its report beside a part/ folder with the plan (ci.yml uploads both from the report's
    // folder); a record of the plan alone holds it at the top.
    const base = join(dir, folder.name);
    const planDir = existsSync(join(base, "part", "plan.json")) ? join(base, "part") : base;
    const plan = join(planDir, "plan.json");
    const ran = join(planDir, "ran.json");
    if (!existsSync(plan) || !existsSync(ran)) {
      problems.push(`${folder.name} holds no plan.json and ran.json: its part stopped before its report was checked`);
      continue;
    }
    records.push({ folder: base, plan: readJson(plan), ran: readJson(ran) });
  }
  const run = thisRun(env);
  const result = checkWhole(records, { of, kind, run: { id: run.id, sha: run.sha } });
  problems.push(...result.problems);
  if (problems.length) {
    for (const problem of problems) io.log(`::error title=The ${of} parts are not the whole ${kind} suite::${problem.replace(/[\r\n]+/g, " ")}`);
    return 1;
  }
  const line = `the ${of} parts ran the whole ${kind === "browser" ? "browser" : "export"} suite exactly once: ${result.tests} ${kind === "browser" ? "tests" : "files"}, each in one part`;
  io.log(line);
  if (env.GITHUB_STEP_SUMMARY) io.summary(env.GITHUB_STEP_SUMMARY, `${line}.\n`);
  if (kind === "browser") {
    mkdirSync(out, { recursive: true });
    const ordered = [...records].sort((x, y) => x.plan.part - y.plan.part);
    const reports = ordered.map((r) => join(r.folder, "results.json")).filter(existsSync).map(readJson);
    if (reports.length === ordered.length) writeFileSync(join(out, "results.json"), JSON.stringify(mergeBrowserReports(reports)));
    else io.log(`::warning title=Browser reports::${ordered.length - reports.length} of the ${of} parts uploaded no results.json; no merged report`);
    const timings = ordered.map((r) => join(r.folder, "timing.jsonl")).filter(existsSync);
    if (timings.length) writeFileSync(join(out, "timing.jsonl"), joinLines(timings.map((t) => readFileSync(t, "utf8"))));
  }
  return 0;
}

function timesCommand(a, env, io) {
  const inputs = [];
  for (const kind of KINDS)
    for (const spec of a.named[kind] ?? []) {
      const at = spec.indexOf("=");
      if (at < 1) fail(`--${kind} takes <family>=<report>, got "${spec}"`);
      inputs.push({ kind, family: family(spec.slice(0, at)), report: readJson(spec.slice(at + 1)) });
    }
  if (!inputs.length) fail("give the reports to measure: --browser <family>=<results.json>, --exports <family>=<full-smoke.json>");
  const out = a.one("out");
  writeFileSync(out, formatTimes(buildTimes(inputs, a.one("runs"))));
  io.log(`wrote ${out} from ${inputs.length} reports`);
  return 0;
}

const realIo = {
  log: (line) => console.log(line),
  summary: (file, text) => appendFileSync(file, `${text}\n`),
};

export async function main(argv, env = process.env, io = realIo, get = githubJson) {
  const a = args(argv);
  switch (a.positional[0]) {
    case "plan":
      return planCommand(a, env, io);
    case "check":
      return checkCommand(a, env, io);
    case "parts":
      return partsCommand(a, env, io, get);
    case "whole":
      return wholeCommand(a, env, io);
    case "times":
      return timesCommand(a, env, io);
    default:
      fail("say what to do: plan, check, parts, whole or times (the top of scripts/ci/ciParts.mjs says how)");
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (error) => {
      console.log(`${process.env.GITHUB_ACTIONS ? "::error title=CI parts::" : "ERROR: "}${String(error.message).replace(/[\r\n]+/g, " ")}`);
      process.exit(1);
    },
  );
}
