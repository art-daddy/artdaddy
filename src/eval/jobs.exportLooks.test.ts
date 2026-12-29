// The export stand-in's rows (jobs.ts, JobPlan.exportLooks) held to the app's own export list, state by state.
//
// A real export is played through the app's queue on a fake clock (src/test/exportRunKit.ts): its progress reports, and
// what its processes do (busy, idle, or no reading at all). In each state the eval cases script (still estimating, a time
// left, no new picture for a minute while busy, idle or unread, the app asking the person whether to keep waiting or stop
// because nothing moved, or whether to keep going after four hours of running), the app's own `manage_exports` row is read,
// the stand-in is handed a look with the same facts, and the two rows must carry the same fields and the same words. A field
// the app renames, adds or drops in one of these states, or a note it rewords, fails here instead of leaving the cases
// measuring a row the app no longer gives.
import { describe, expect, it, vi } from "vitest";

import { __setExportFlag } from "../api/exportFlags";
import { feedOf, Fs, startRun, steady, useKit, WORKLOAD } from "../test/exportRunKit";
import { __resetFacts3c } from "../timeline/exportFacts3c";
import { manageExportsTool } from "../timeline/exportQueue";
import { LONG_RUN_SECONDS } from "../timeline/exportTrace";
import {
  QUIET_SECONDS,
  longRunNoteForAssistant,
  quietNoteForAssistant,
  waitingNoteForAssistant,
} from "../timeline/exportWords";
import type { BusyPart } from "../timeline/exportActivity";
import { ClientToolRegistry } from "../tools/registry";
import { ProjectStoreAccess } from "../tools/store";
import { registerJobStubs } from "./jobs";
import { timeline, vclip, vtrack } from "./scenarios/helpers";
import { emptyStudioState, registerStudioStubs } from "./studio";
import type { ExportLook } from "./types";

vi.mock("../api/exportEvents", () => ({ reportExport: vi.fn(async () => undefined) }));

useKit(__resetFacts3c);

type Row = Record<string, unknown>;

/** The app's row for the one export it is running. */
const appRow = async (): Promise<Row> =>
  ((await manageExportsTool({ action: "list" })) as { exports: Row[] }).exports[0];

/** The stand-in's row for an export it is running, read at `look`. */
async function standInRow(look: ExportLook, plan: { fail?: string } = {}): Promise<Row> {
  const registry = new ClientToolRegistry();
  const state = emptyStudioState();
  const store = new ProjectStoreAccess("C:/eval-project", new Fs());
  // the app's run's project size: both rows say the picture the export makes
  const tl = timeline([vtrack("v1", 0, [vclip("a", "a.mp4", 0, 150)])], {
    width: WORKLOAD.width,
    height: WORKLOAD.height,
    fps: WORKLOAD.fps,
  });
  registerStudioStubs(registry, state, 30, async () => tl);
  const board = registerJobStubs(
    registry,
    state,
    { exportLooks: [look], ...(plan.fail ? { fail: { export: plan.fail } } : {}) },
    { store, timeline: async () => tl },
  );
  await registry.run("export", {});
  if (plan.fail) await board.atTurn(1);
  return ((await registry.run("manage_exports", { action: "list" })) as { exports: Row[] })
    .exports[0];
}

/** The facts of a running row, as a look: what the app's row says, with what the app read of the processes. */
const lookOf = (
  row: Row,
  busy: boolean | null | undefined,
  busyParts?: BusyPart[],
): ExportLook => ({
  elapsed_s: Number(row.elapsed_s),
  progress_percent: Number(row.progress_percent),
  ...(typeof row.time_left_s === "number" ? { time_left: row.time_left_s } : {}),
  ...(row.time_left === "estimating" ? { time_left: "estimating" as const } : {}),
  ...(busy !== undefined
    ? {
        quiet: {
          seconds: Number(row.quiet_for_s ?? row.stalled_for_s),
          busy,
          ...(busyParts ? { busyParts } : {}),
        },
      }
    : {}),
});

/** The two rows carry the same fields, and the same value in every field that is not the export's own name. */
function sameRow(app: Row, standIn: Row): void {
  expect(Object.keys(standIn).sort()).toEqual(Object.keys(app).sort());
  for (const key of Object.keys(app))
    if (key !== "job_id" && key !== "filename") expect(standIn[key], key).toEqual(app[key]);
}

describe("the export stand-in's row is the app's own, state by state", () => {
  it("while the app is still measuring the pace, and once it has a figure", async () => {
    const run = await startRun();
    const feed = feedOf(run);
    await feed.to(3, steady(400));
    const estimating = await appRow();
    expect(estimating).toMatchObject({ state: "running", time_left: "estimating" });
    sameRow(estimating, await standInRow(lookOf(estimating, undefined)));

    await feed.to(30, steady(400));
    const figure = await appRow();
    expect(figure.time_left_s).toEqual(expect.any(Number));
    sameRow(figure, await standInRow(lookOf(figure, undefined)));
    await run.end("finish");
  });

  it.each([
    // The kit's busy marks are processor time; its writing marks are bytes reaching the file with the processor all but idle.
    ["busy", true, ["processor"]],
    ["writing", true, ["writing"]],
    ["idle", false, undefined],
    ["none", null, undefined],
  ] as const)(
    "with no new picture for over a minute, its processes %s",
    async (activity, busy, parts) => {
      const run = await startRun();
      const feed = feedOf(run, activity);
      await feed.to(40, steady(1000));
      await feed.wait(QUIET_SECONDS + 15);
      const quiet = await appRow();
      expect(quiet.state).toBe("running");
      const look = lookOf(quiet, busy, parts ? [...parts] : undefined);
      expect(look.quiet?.seconds).toBeGreaterThanOrEqual(QUIET_SECONDS);
      const standIn = await standInRow(look);
      sameRow(quiet, standIn);
      expect(standIn.note).toBe(
        quietNoteForAssistant(look.quiet!.seconds, busy, look.quiet!.busyParts),
      );
      // The app's own note names what its watch measured as busy (QA, 2 Dec: a disk taking bytes was called a busy processor).
      if (activity === "writing") {
        expect(quiet.note).toMatch(/the file is still being written/);
        expect(quiet.note).not.toMatch(/processor/);
      }
      if (activity === "busy") expect(quiet.note).toMatch(/the processor is busy/);
      await run.end("finish");
    },
  );

  it.each([
    ["nothing at all moves, for three minutes", "idle", false, 4 * 60, undefined],
    ["the processes are busy, for fifteen minutes", "busy", true, 16 * 60, ["processor"]],
  ] as const)(
    "waiting for the person's answer, %s: the same fields and the same note, which never says the app stops it",
    async (_what, activity, busy, quietFor, parts) => {
      const run = await startRun();
      const feed = feedOf(run, activity);
      await feed.to(40, steady(1000));
      await feed.wait(quietFor);
      const asked = await appRow();
      // The app asks the person instead of stopping the export (art-daddy/backlog#286): it is still running.
      expect(asked.state).toBe("running");
      expect(asked.note).toMatch(/^Waiting for your answer: /);
      const look: ExportLook = {
        ...lookOf(asked, busy, parts ? [...parts] : undefined),
        asking: true,
      };
      const standIn = await standInRow(look);
      sameRow(asked, standIn);
      expect(standIn.note).toBe(
        waitingNoteForAssistant(look.quiet!.seconds, busy, look.quiet!.busyParts),
      );
      expect(asked.note).not.toMatch(/stops (it|the export|an export) by itself|`failure`/);
      await run.end("finish");
    },
  );

  it("waiting for the person's answer after four hours of running: the same fields and the same note", async () => {
    // Without the help for a slow export, so that no note on its pace (it is slower than the guess) joins the one under test.
    __setExportFlag("export_help", false);
    const run = await startRun();
    // The watch's own five-second steps: a one-second feed makes five times as many trips through the clock for the same four hours.
    await run.to(LONG_RUN_SECONDS + 10, steady(9 * 3600));
    const asked = await appRow();
    expect(asked.state).toBe("running");
    expect(asked.note).toMatch(/^Waiting for your answer: still exporting after 4 hours\./);
    const standIn = await standInRow({ ...lookOf(asked, undefined), askingLong: true });
    sameRow(asked, standIn);
    expect(standIn.note).toBe(longRunNoteForAssistant());
    await run.end("finish");
  });
});
