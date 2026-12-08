// How the app ended when the lane stopped it. The kinds16 scenario is the permanent test of the heap corruption of
// art-daddy/backlog#285, and that crash also came at shutdown, after the scenario had finished: a lane that only
// watches the scenario passed such a run (rounds 7, 10, 13 and 16 of the base build exited 0 with exit code
// 3221226356). A stop the lane asked for ends with exit code 0, as every one of the 72 runs on a fixed build did; any
// other code, a signal, or a process that is still alive is a failure, named by its code.

/** Windows NTSTATUS exit codes of a crash, by their unsigned value. */
const CRASH_NAMES = {
  0xc0000005: "access violation",
  0xc000001d: "illegal instruction",
  0xc0000374: "heap corruption, the crash of art-daddy/backlog#285",
  0xc0000409: "stack buffer overrun",
};

export function describeExit(exit) {
  if (!exit) return "the process was still running";
  const { code, signal } = exit;
  if (code === null || code === undefined) return `killed by signal ${signal}`;
  const name = CRASH_NAMES[code >>> 0];
  return name
    ? `exit code ${code} (0x${(code >>> 0).toString(16).toUpperCase()}, ${name})`
    : `exit code ${code}`;
}

/** The verdict on how one launch ended: a clean stop is exit code 0 and no signal. */
export function judgeExit(exit) {
  return { ok: !!exit && exit.code === 0 && !exit.signal, detail: describeExit(exit) };
}

/**
 * Stops the app and, for a run that includes kinds16, waits for its process to end and reports through `check` whether
 * it ended cleanly. Other scenarios are only stopped: the logs of runs behind this rule are all kinds16 runs.
 * `app` is the lane's App (stop(), launches[] with the exit recorded when the process ends).
 */
export async function stopAndVerify(app, scenarios, check, { waitMs = 10_000 } = {}) {
  await app.stop();
  if (!scenarios.includes("kinds16")) return;
  const last = app.launches[app.launches.length - 1];
  if (!last) return;
  // The exit is recorded a moment after the process ends.
  const end = Date.now() + waitMs;
  while (!last.exit && Date.now() < end) await new Promise((r) => setTimeout(r, 100));
  const { ok, detail } = judgeExit(last.exit);
  check("the app stopped cleanly", ok, `pid ${last.pid}: ${detail}`);
}
