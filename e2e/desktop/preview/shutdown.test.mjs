// The preview lane's verdict on how the app ended after the stop (art-daddy/backlog#285): a crash code at shutdown must
// fail a kinds16 run, a clean exit must not. No app is started: a fake app ends the way the logs of the real runs
// recorded (exit 0 on every fixed build; 3221226356, 3221225477 and 3221225501 on the base build).
//
//   node --test e2e/desktop/preview/shutdown.test.mjs
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { describeExit, stopAndVerify } from "./shutdown.mjs";

/** A fake app whose stop() ends its one launch with `exit` (null: the process never ends). */
function fakeApp(exit) {
  const launch = { pid: 4242 };
  const app = {
    launches: [launch],
    async stop() {
      // The real App records the exit from the child's "exit" event, a moment after stop() returns.
      if (exit) setTimeout(() => (launch.exit = { ...exit, at: "now" }), 30);
    },
  };
  return app;
}

/** What the lane's check() would have recorded, and its failure count. */
async function verdict(exit, scenarios, opts) {
  const checks = [];
  await stopAndVerify(
    fakeApp(exit),
    scenarios,
    (label, ok, detail) => checks.push({ label, ok: !!ok, detail }),
    opts,
  );
  return { checks, failed: checks.filter((c) => !c.ok).length };
}

test("a clean stop of a kinds16 run is not a failure", async () => {
  const v = await verdict({ code: 0, signal: null }, ["kinds16"]);
  assert.equal(v.failed, 0);
  assert.equal(v.checks.length, 1, "the verdict is recorded, so the report shows it was judged");
});

for (const [code, name] of [
  [3221226356, "0xC0000374"],
  [3221225477, "0xC0000005"],
  [3221225501, "0xC000001D"],
]) {
  test(`${name} after the stop fails a kinds16 run and names the code`, async () => {
    const v = await verdict({ code, signal: null }, ["kinds16"]);
    assert.equal(v.failed, 1);
    assert.match(v.checks[0].detail, new RegExp(`exit code ${code} \\(${name}`));
  });
}

test("any other exit code, a signal, or a process that never ends fails kinds16", async () => {
  assert.equal((await verdict({ code: 1, signal: null }, ["kinds16"])).failed, 1);
  assert.equal((await verdict({ code: null, signal: "SIGKILL" }, ["kinds16"])).failed, 1);
  const hung = await verdict(null, ["kinds16"], { waitMs: 150 });
  assert.equal(hung.failed, 1);
  assert.match(hung.checks[0].detail, /still running/);
});

test("kinds16 among other scenarios is judged; a run without it is only stopped", async () => {
  const crash = { code: 3221226356, signal: null };
  assert.equal((await verdict(crash, ["proof", "kinds16"])).failed, 1);
  const other = await verdict(crash, ["proof", "export"]);
  assert.equal(other.checks.length, 0);
});

test("describeExit names a code it does not know by its number only", () => {
  assert.equal(describeExit({ code: 7, signal: null }), "exit code 7");
});

// run.mjs starts the app on import, so it cannot be run here: this only keeps the judged stop wired in.
test("the lane stops the app only through stopAndVerify", () => {
  const src = readFileSync(new URL("./run.mjs", import.meta.url), "utf8");
  assert.match(src, /await stopAndVerify\(app, SCEN, check\)/);
  assert.doesNotMatch(src, /\bapp\.stop\(/);
});
