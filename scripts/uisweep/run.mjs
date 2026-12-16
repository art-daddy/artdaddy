// UI sweep runner.
//
// usage: node --experimental-websocket scripts/uisweep/run.mjs [nameFilter]
//
// Exit code: 0 only when every scenario came out as expected (a `KNOWN BAD` one is expected to fail), 1 when a scenario
// failed, a known-bad one passed, none ran, or the connection to the app was lost (lib/verdict.mjs). The run's own
// summary is in reports/uisweep/sweep.json.
//
// Requires the app already running with CDP. On the lab PC start it through the launcher, which builds and runs the app
// under a QA identity and removes the fixture project afterwards (the qa skill, rule 12):
//   python <wiki>/scripts/dispatch.py slot real-app --item <item> -- node --experimental-websocket e2e/desktop/uisweep/run.mjs [nameFilter]
// By hand, on a PC where that is allowed, a dev build (its own identity and data folder, art-daddy/backlog#465):
//   $env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS='--remote-debugging-port=9222'; npx tauri dev --config src-tauri/tauri.dev.conf.json
// and CDP_PORT names another debugging port.
//
// The sweep makes one fixture project, `uisweep-<stamp>-<nonce>`, and deletes nothing: the projects folder is shared by
// every test build, so a project is removed only by the run that made it, by the id the app gave it. The launcher names
// a record file (lib/ledger.mjs, ARTDADDY_UISWEEP_LEDGER) and the sweep writes the project's name to it before Create and
// the app's id the moment the app opens it; the launcher removes exactly those ids. By hand, remove the project the last
// line names when done.
//
// The app asks "Clip and project differ" in a NATIVE message box when a 16:9 fixture clip is placed on the sweep's 9:16
// project; CDP cannot see or press it, so the placement (and the evaluate waiting on it, which times out after 30 s and
// closes the connection) stays blocked until it is answered with Keep Current. By hand, a person does; the launcher
// answers it for the run.
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { readdir } from "node:fs/promises";
import { pathToFileURL } from "node:url";

import { Ctx } from "./lib/ctx.mjs";
import { open } from "./lib/driver.mjs";
import { ensureFixtures } from "./lib/fixtures.mjs";
import { ledgerFromEnv } from "./lib/ledger.mjs";
import { importMedia, newProject } from "./lib/setup.mjs";
import { classify, verdict } from "./lib/verdict.mjs";

const ROOT = path.resolve(import.meta.dirname, "../..");
const OUT = path.join(ROOT, "reports", "uisweep");

const filter = process.argv[2] ?? "";

/** The debugging connection is gone: a call timed out (which closes it) or the app went away. */
const connectionLost = (error) =>
  /CDP (connection (closed|failed|timed out)|\S+ timed out)/.test(error ?? "");

async function main() {
  mkdirSync(OUT, { recursive: true });
  // The app first: a run with no app to drive stops here, having touched nothing.
  let d = await open();
  const media = ensureFixtures();
  console.log(`fixtures: ${Object.keys(media).join(", ")}`);

  const ledger = ledgerFromEnv();
  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const name = `uisweep-${stamp}-${randomBytes(3).toString("hex")}`;
  ledger.creating(name);
  const projectId = await newProject(d, name, "9:16", {
    onCreated: (id) => ledger.created(name, id),
  });
  console.log(`fixture project: ${projectId}`);
  await importMedia(d, projectId, Object.values(media));

  const dir = path.join(import.meta.dirname, "scenarios");
  const files = (await readdir(dir)).filter((f) => f.endsWith(".mjs")).sort();

  const results = [];
  const notRun = [];
  let lost = 0;
  let aborted = null;
  for (const f of files) {
    const mod = await import(pathToFileURL(path.join(dir, f)).href);
    for (const s of mod.scenarios ?? []) {
      if (filter && !s.name.includes(filter) && !(s.area ?? "").includes(filter)) continue;
      if (aborted) {
        notRun.push(s.name);
        continue;
      }
      const ctx = new Ctx(d, projectId, s.name);
      const t0 = Date.now();
      let error = null;
      try {
        await s.run(ctx, d, media);
      } catch (e) {
        error = String(e?.stack ?? e);
      }
      const passed = !error && ctx.passed;
      const diag = passed ? null : await ctx.diagnostics();
      const result = {
        file: f,
        name: s.name,
        area: s.area ?? f.replace(/\.mjs$/, ""),
        ms: Date.now() - t0,
        error,
        checks: ctx.checks,
        diag,
        passed,
      };
      result.outcome = classify(result);
      results.push(result);
      console.log(
        `${{ pass: "PASS", fail: "FAIL", "expected-failure": "XFAIL", "unexpected-pass": "XPASS" }[result.outcome]}  ${s.name}`,
      );
      for (const c of ctx.checks.filter((c) => !c.ok)) {
        console.log(`        ${c.message}${c.detail ? ` — ${c.detail}` : ""}`);
      }
      if (error) console.log(`        threw: ${error.split("\n")[0]}`);
      if (diag) console.log(`        ui: ${JSON.stringify(diag)}`);

      // A timed-out call closes the connection, and every later scenario then fails for that reason alone: one fresh
      // connection is tried, and a second loss in a row ends the run instead of reporting the rest as findings.
      if (connectionLost(error) || connectionLost(JSON.stringify(diag))) {
        lost += 1;
        if (lost >= 2) {
          aborted = `the connection to the app was lost in ${lost} scenarios in a row (last: ${s.name})`;
          continue;
        }
        try {
          d.close();
          d = await open();
        } catch (e) {
          aborted = `the connection to the app was lost and could not be made again: ${String(e?.message ?? e)}`;
        }
      } else lost = 0;
    }
  }

  d.close();

  const v = verdict(results);
  const report = {
    projectId,
    when: new Date().toISOString(),
    filter,
    counts: {
      total: v.total,
      passed: v.passed,
      failed: v.failed.length,
      expectedFailures: v.expectedFailures.length,
      unexpectedPasses: v.unexpectedPasses.length,
      notRun: notRun.length,
    },
    aborted,
    notRun,
    exitCode: aborted ? 1 : v.exitCode,
    results,
  };
  writeFileSync(path.join(OUT, "sweep.json"), JSON.stringify(report, null, 2));
  console.log(
    `\n${v.passed}/${v.total} scenarios passed, ${v.expectedFailures.length} expected failure(s) (KNOWN BAD), ` +
      `${v.failed.length} failed, ${v.unexpectedPasses.length} known-bad passed, ${notRun.length} not run`,
  );
  if (aborted) console.log(`\nABORTED: ${aborted}; not run: ${notRun.length}`);
  if (!v.total && !aborted)
    console.log(`\nNo scenario ran${filter ? ` for the filter "${filter}"` : ""}.`);
  if (v.failed.length) {
    console.log(`\nFAILURES:`);
    for (const r of v.failed) {
      console.log(`  ${r.area} > ${r.name}`);
      for (const c of r.checks.filter((c) => !c.ok))
        console.log(`      ${c.message}${c.detail ? ` — ${c.detail}` : ""}`);
      if (r.error) console.log(`      threw: ${r.error.split("\n")[0]}`);
    }
  }
  if (v.unexpectedPasses.length) {
    console.log(`\nKNOWN BAD scenarios that PASSED (the defect is fixed: remove the mark):`);
    for (const r of v.unexpectedPasses) console.log(`  ${r.area} > ${r.name}`);
  }
  console.log(`\nreport: ${path.join(OUT, "sweep.json")}`);
  console.log(
    `fixture project left at: ${projectId} (the launcher removes it; by hand, delete it when done)`,
  );
  return report.exitCode;
}

main().then(
  (code) => process.exit(code),
  (e) => {
    console.error(String(e?.stack ?? e));
    process.exit(1);
  },
);
