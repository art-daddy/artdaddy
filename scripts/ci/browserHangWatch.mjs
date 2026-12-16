// A Playwright reporter for the real-browser CI step: when a test stops giving any sign of life, say
// which test it is and stop the run, so a hang costs minutes and names itself instead of holding a
// runner until the step's own limit.
//
//   npm run e2e:ui -- --reporter=list,json,./scripts/ci/browserHangWatch.mjs
//
// Why Playwright cannot do this itself. A test's timeout is a timer in its worker process. A synchronous
// call there (a spawnSync of a sidecar that never exits, a busy loop) holds the worker's event loop, so
// the timeout never fires, the test never ends and the list reporter, which prints a test when it ends,
// prints nothing more. Five macOS jobs of 3 to 5 Dec 2026 printed nothing for 1.4 to 5.6 hours after
// looks.spec.ts:96 began, until each was cancelled (art-daddy/backlog#380).
//
// The runner process is not held, so this watch runs there. Every sign of life of a running test (its
// start, each step it begins or ends, its output) resets that test's clock; with no test running, the
// clock runs from the last test's end. After WARN_MS of silence it names the test and the last thing it
// did; after STOP_MS it says so as an error and interrupts the run the way Ctrl+C does, so Playwright
// stops, kills the stuck worker (after its own grace of up to 5 minutes) and still writes its reports.
// STOP_MS is longer than any wait a healthy test can make without a step: every test timeout and every
// limit of a synchronous run in e2e/ui is shorter (15 minutes at most; browserHangWatch.test.mjs holds
// that), and the longest test of a passing macOS run takes under 2 minutes.
import path from "node:path";

import { escapeData, escapeProperty } from "./browserFlakeReport.mjs";

/** Silence after which the watch names the test that went quiet (a warning: it may still be working). */
export const WARN_MS = 10 * 60_000;
/** Silence after which the watch stops the run. */
export const STOP_MS = 20 * 60_000;
/** How often the watch looks. */
export const TICK_MS = 30_000;

const minutes = (ms) =>
  ms < 60_000 ? `${Math.round(ms / 1000)} s` : `${Math.round(ms / 60_000)} min`;
const clock = (ms) => new Date(ms).toISOString().slice(11, 19) + " UTC";
const slash = (p) => p.split(path.sep).join("/");

/** A test as the list reporter names it: `[project] › file:line:column › describe › title`, and its retry. */
export function describeTest(test, result, rootDir = process.cwd()) {
  const titles =
    typeof test?.titlePath === "function" ? test.titlePath() : ["", "", "", test?.title];
  const [, project, , ...names] = titles;
  const location = test?.location;
  const file = location?.file ? slash(path.relative(rootDir, location.file)) : "";
  const where = location ? `${file}:${location.line}:${location.column}` : file;
  const label = [where, ...names].filter(Boolean).join(" › ");
  const retry = result?.retry ? ` (retry #${result.retry})` : "";
  return `${project ? `[${project}] › ` : ""}${label}${retry}`;
}

/** The step a test last began or ended: its title and where it is in the source. */
function describeStep(step, rootDir) {
  const title = String(step?.title ?? "").split("\n")[0];
  const location = step?.location?.file
    ? ` at ${slash(path.relative(rootDir, step.location.file))}:${step.location.line}`
    : "";
  return `${title}${location}`;
}

const key = (test, result) => `${test?.id ?? test?.title}#${result?.retry ?? 0}`;

export default class BrowserHangWatch {
  /** `io` replaces the clock, the printer, the interrupt and the timer (the tests' fakes). */
  constructor(options = {}, io = {}) {
    this.warnMs = options.warnMs ?? WARN_MS;
    this.stopMs = options.stopMs ?? STOP_MS;
    this.tickMs = options.tickMs ?? TICK_MS;
    this.io = {
      now: () => Date.now(),
      print: (line) => process.stdout.write(`${line}\n`),
      // Playwright stops a run on SIGINT (its Ctrl+C handling). Emitting the event reaches that handler
      // on every platform, without sending a real signal to anything else.
      interrupt: () => process.emit("SIGINT"),
      every: (fn, ms) => {
        const timer = setInterval(fn, ms);
        timer.unref?.();
        return () => clearInterval(timer);
      },
      ...io,
    };
    this.rootDir = process.cwd();
    this.running = new Map();
    this.lastEnded = null;
    this.idleSince = null;
    this.warnedFor = null;
    this.stopped = null;
    this.failed = false;
    this.cancel = null;
  }

  printsToStdio() {
    return false;
  }

  onBegin(config) {
    if (config?.rootDir) this.rootDir = config.rootDir;
    this.idleSince = this.io.now();
    this.cancel = this.io.every(() => this.tick(), this.tickMs);
  }

  onTestBegin(test, result) {
    this.running.set(key(test, result), { test, result, life: this.io.now(), step: null });
  }

  onStepBegin(test, result, step) {
    this.alive(test, result, step, "began");
  }

  onStepEnd(test, result, step) {
    this.alive(test, result, step, "ended");
  }

  onStdOut(_chunk, test, result) {
    if (test) this.alive(test, result);
  }

  onStdErr(_chunk, test, result) {
    if (test) this.alive(test, result);
  }

  onTestEnd(test, result) {
    this.running.delete(key(test, result));
    this.lastEnded = { test, result };
    if (!this.running.size) this.idleSince = this.io.now();
  }

  onEnd() {
    this.cancel?.();
    this.cancel = null;
    if (this.stopped)
      this.io.print(
        `[hang watch] the run was stopped because ${this.stopped} gave no sign of life for ${minutes(this.stopMs)}.`,
      );
  }

  onExit() {
    this.cancel?.();
    this.cancel = null;
  }

  alive(test, result, step, how) {
    const entry = this.running.get(key(test, result));
    if (!entry) return;
    entry.life = this.io.now();
    if (step) entry.step = { step, how, at: entry.life };
    if (this.warnedFor === entry) this.warnedFor = null;
  }

  /** The quietest running test, or the gap between tests when none runs. */
  quietest() {
    const now = this.io.now();
    let worst = null;
    for (const entry of this.running.values()) {
      const silent = now - entry.life;
      if (!worst || silent > worst.silent) worst = { entry, silent };
    }
    if (worst) {
      const { test, result, step } = worst.entry;
      const last = step
        ? `last step: ${describeStep(step.step, this.rootDir)}, ${step.how} ${clock(step.at)}`
        : "no step begun";
      return {
        id: worst.entry,
        silent: worst.silent,
        who: describeTest(test, result, this.rootDir),
        detail: `started ${clock(result?.startTime?.getTime?.() ?? worst.entry.life)}; ${last}`,
      };
    }
    if (this.idleSince === null) return null;
    const after = this.lastEnded
      ? `the test after ${describeTest(this.lastEnded.test, this.lastEnded.result, this.rootDir)}`
      : "the first test";
    return {
      id: this.lastEnded ?? "start",
      silent: now - this.idleSince,
      who: `the run (no test running: ${after} never began)`,
      detail: `quiet since ${clock(this.idleSince)}`,
    };
  }

  tick() {
    try {
      if (this.stopped) return;
      const quiet = this.quietest();
      if (!quiet || quiet.silent < this.warnMs) return;
      if (quiet.silent >= this.stopMs) {
        this.stopped = quiet.who;
        const message =
          `${quiet.who} has given no sign of life for ${minutes(quiet.silent)} (${quiet.detail}). ` +
          "A test's own timeout cannot fire while its worker is held by a synchronous call (a spawnSync " +
          "that never returns, a busy loop), so the watch stops the run as Ctrl+C would: Playwright stops " +
          "the stuck worker and writes its reports.";
        this.io.print(
          `::error title=${escapeProperty("Browser test hung")}::${escapeData(message)}`,
        );
        this.io.print(`[hang watch] ${message}`);
        this.io.interrupt();
        return;
      }
      if (this.warnedFor === quiet.id) return;
      this.warnedFor = quiet.id;
      this.io.print(
        `[hang watch] ${quiet.who} has given no sign of life for ${minutes(quiet.silent)} ` +
          `(${quiet.detail}); the run is stopped if it stays quiet for ${minutes(this.stopMs)}.`,
      );
    } catch (error) {
      // A watch that throws must never be what breaks the run: say so once and keep out of the way.
      if (this.failed) return;
      this.failed = true;
      this.io.print(`[hang watch] could not look: ${error?.message ?? error}`);
    }
  }
}
