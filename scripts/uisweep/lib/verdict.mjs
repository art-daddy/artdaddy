// What a sweep run's results mean, and the exit code that says so.
//
// The runner used to print its failures and exit 0, so a run in which every scenario failed (a dead
// debugging connection, the app not drawing) looked like a pass to whatever started it. The rules here:
//
//   - a scenario that fails is a FAILURE, unless its name carries the KNOWN BAD mark: those document a defect
//     that ships today, so they are EXPECTED to fail, by a check that came out false and not by an exception
//     (a throw is the harness or the app's connection breaking, and hides nothing behind the mark);
//   - a KNOWN BAD scenario that PASSES is a failure too: the defect was fixed and the mark is stale (the
//     qa skill's rule: the mark turns red the day the bug is fixed);
//   - a run that ran no scenario proved nothing (a filter that matches none, a launch that never got going).

const KNOWN_BAD = /^KNOWN BAD\b/;

export const isKnownBad = (name) => KNOWN_BAD.test(String(name ?? ""));

/** pass | fail | expected-failure | unexpected-pass */
export function classify(result) {
  const bad = isKnownBad(result.name);
  if (result.passed) return bad ? "unexpected-pass" : "pass";
  return bad && !result.error ? "expected-failure" : "fail";
}

/** The run's counts, the scenarios that decide it, and the process exit code (0 only when nothing is wrong). */
export function verdict(results) {
  const by = { pass: [], fail: [], "expected-failure": [], "unexpected-pass": [] };
  for (const r of results) by[classify(r)].push(r);
  const wrong = [...by.fail, ...by["unexpected-pass"]];
  const exitCode = results.length === 0 || wrong.length ? 1 : 0;
  return {
    total: results.length,
    passed: by.pass.length,
    failed: by.fail,
    expectedFailures: by["expected-failure"],
    unexpectedPasses: by["unexpected-pass"],
    exitCode,
  };
}
