// art-daddy/backlog#757: a helper Windows would not let run is told apart from a failure of the person's file where the
// helper's start ends (helperBlocked.ts), not by each tool. That holds only while every tool starts its helpers through
// the doors that read it: the page's runner (tauri.ts, the app's `sidecar_run`) and the app's jobs (jobSupervisor.ts,
// `jobs_submit`). This walks the app's sources for any other way to start a program, and for a door that stops reading
// how its starts end.
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

import { beforeAll, describe, expect, it } from "vitest";

import { HANG_TIMEOUT_MS, readAhead } from "../test/busyPc";

const root = path.join(__dirname, "..");

/** Every source file of the app: not the tests, and not the harnesses that run the tests and evals under Node
 *  (src/test, src/eval, tools/__e2e.ts), which start real programs of their own and never ship. */
function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) {
      const skip =
        ["__fixtures__", "node_modules"].includes(name) ||
        (dir === root && ["test", "eval"].includes(name));
      return skip ? [] : sources(full);
    }
    if (!/\.(ts|tsx)$/.test(name) || /\.(test|e2e)\.tsx?$/.test(name) || name === "__e2e.ts")
      return [];
    return [full];
  });
}
/** The sources and their text, read once for every test below and without holding the event loop (busyPc.ts says why). */
let files: string[] = [];
let read = (file: string): string => readFileSync(file, "utf8");
beforeAll(async () => {
  files = sources(root);
  read = await readAhead(files);
}, HANG_TIMEOUT_MS);
const text = (file: string): string => read(file);
const rel = (file: string): string => path.relative(root, file).replace(/\\/g, "/");

describe("every tool starts its helpers through the doors that read a block", () => {
  it("the app is asked to start a process by two doors only: the page's runner and the app's jobs", () => {
    const doors = files
      .filter((file) => /["'](?:sidecar_run|jobs_submit|jobs_submit_sequence)["']/.test(text(file)))
      .map(rel)
      .sort();
    expect(doors).toEqual(["tools/jobSupervisor.ts", "tools/tauri.ts"]);
  });

  it("nothing in the app starts a program another way", () => {
    // The shell plugin's own Command was the page's door before the app's runner (sidecar_run.rs), by its package or
    // by its commands; Node's is the harnesses'. Any of them in the app would start a helper whose refusal no door reads.
    const other = files
      .filter((file) =>
        /@tauri-apps\/plugin-shell|plugin:shell\||["'](?:node:)?child_process["']/.test(text(file)),
      )
      .map(rel);
    expect(other).toEqual([]);
  });

  it("each door hands how its starts ended through the one rule: both endings of a run, every job but the speech engine's", () => {
    const tauri = text(path.join(root, "tools/tauri.ts"));
    const runInApp = tauri.slice(
      tauri.indexOf("function runInApp("),
      tauri.indexOf("export class TauriFs"),
    );
    expect(runInApp.length).toBeGreaterThan(0);
    // The run the app hands back (Windows ended it before it printed a word) and the start it refused.
    expect(runInApp.match(/windowsBlocked\(program, /g) ?? []).toHaveLength(2);
    expect(runInApp).toMatch(
      /\.catch\([\s\S]*windowsBlocked\(program, [\s\S]*could not start \$\{program\}: /,
    );

    const jobs = text(path.join(root, "tools/jobSupervisor.ts"));
    const runAsJob = jobs.slice(
      jobs.indexOf("export function runAsJob("),
      jobs.indexOf("export function whenJobEnds("),
    );
    expect(runAsJob.length).toBeGreaterThan(0);
    expect(runAsJob).toMatch(/windowsBlocked\(spec\.program, /);
    // The speech engine reads its own job's ending at its one launch place (transcribe.ts, speechEngineStart.ts).
    expect(runAsJob).toMatch(/spec\.program === "whisper-cli"/);
  });

  it("the tools' runner in the app is that runner, and every page start of a job goes through runAsJob or is the chip test", () => {
    const tauri = text(path.join(root, "tools/tauri.ts"));
    expect(tauri).toMatch(
      /export function makeTauriContext\([\s\S]*runner: new TauriCommandRunner\(\)/,
    );
    // A job is handed to the app by `submit`: by runAsJob, the door every tool's job takes (an export's render, the
    // speech engine), and by the Export dialog's own test of the graphics chip, which no tool reaches.
    const submits = files
      .filter((file) => /\b(?:sup|jobs)\s*\.submit\(/.test(text(file)))
      .map(rel)
      .sort();
    expect(submits).toEqual(["platform/host.ts", "tools/jobSupervisor.ts"]);
  });
});
