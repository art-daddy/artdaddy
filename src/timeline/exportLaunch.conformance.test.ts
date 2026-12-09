// Every process an export starts runs owned by the app and at full speed, whatever the app's window does (art-daddy/backlog#474, the
// owner's "Full speed always"; round 2 of #160's review). An export's renders are jobs of the app process, which the app starts through
// its own door (src-tauri jobs/budget.rs). Every other process an export starts (a read of its preparation, the check of the file it
// made, the explanation of a failure) is a run of the page, and the app starts a run owned and at full speed only when the page says it
// is the export's (command.ts `launchForExport`, tauri.ts `exportWork`); the review found the preparation's probes started outside it.
// Since round 3 the page says so for every run of a context the export owns (command.ts `exportOwned`) and for no other: a look and a
// working render share the preparation's reads, and exportReads.looks.test.ts fails on any of theirs that says it is the export's.
// These drive the real export tool and the real queue through every way an export runs (each engine, a streamed export cut into
// sections, a clip exported on its own, a failure the person tries again, the app's own restarts after a memory stop, a chip that
// fails and a finished file that is refused, a page that reloads while the render runs) and record, as each run of the page starts,
// whether an export's launch is on the stack. A run started outside it fails here, however it was reached.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { __setExportFlag, type ExportFlagName } from "../api/exportFlags";
import { __setExportConfirmationForTests } from "../lib/confirm";
import { useAuth } from "../store/auth";
import { useExportJob } from "../store/exportJob";
import {
  DRIVER_ERROR,
  GIB,
  MEMORY_SHORT,
  amdChip,
  failTheCheckOf,
  flush,
  longProject,
  progressBlock,
  setupExport,
  type Any,
  type ExportRig,
} from "../test/chipExportKit";
import { resetTestDocuments } from "../test/timelineKit";
import { agentToolContext } from "../tools/agentStore";
import { startedForExport } from "../tools/command";
import { __resetProjectJobs } from "../tools/genJobs";
import { __resetJobSupervisor } from "../tools/jobSupervisor";
import { findChip, markChipSuspect } from "./chipTest";
import { loadTimeline } from "./engine";
import { exportTool } from "./exportItems";
import {
  __resetExportQueue,
  adoptExports,
  cancelExport,
  listExportRecords,
  listExports,
  retryExport,
  whenExportEnds,
  whenExportsSettle,
} from "./exportQueue";
import { addClipsTool } from "./placement";

vi.mock("../api/exportEvents", () => ({ reportExport: async () => undefined }));
vi.mock("./chipTest", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./chipTest")>()),
  findChip: vi.fn(async () => ({ chip: null, events: [] })),
  markChipSuspect: vi.fn(),
}));
// What the PC says about itself, as the pre-start check and the decision to start again read it.
const pc = vi.hoisted(() => ({ available: null as number | null }));
vi.mock("../platform/host", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../platform/host")>()),
  resolveExportResources: vi.fn(async () => ({
    total_memory_bytes: null,
    available_memory_bytes: pc.available,
    scratch_free_bytes: null,
    destination_free_bytes: null,
    budgets: { memoryBytes: null, temporaryBytes: null, executionSeconds: null },
    adapters: [],
  })),
}));

const RESTART_FLAGS: readonly ExportFlagName[] = [
  "auto_restart",
  "memory_restart",
  "plan_rung",
  "restart_streamed",
  "chip_restart",
];
const ENGINES = ["file-sequence-v1", "partition-pipes-v1"] as const;
const DOWNLOADS = "C:/Users/test/Downloads";

beforeEach(() => {
  useAuth.setState({ profile: null });
  pc.available = 8 * GIB;
  __setExportFlag("faster_x264", false);
  vi.mocked(findChip).mockReset();
  vi.mocked(findChip).mockResolvedValue({ chip: null, events: [] });
  vi.mocked(markChipSuspect).mockReset();
});
afterEach(async () => {
  vi.useRealTimers();
  __setExportConfirmationForTests(null);
  await resetTestDocuments();
  // A test that failed half way leaves exports running: they are cancelled, and the wait is bounded.
  for (const open of listExports()) cancelExport(open.job_id, "app");
  await Promise.race([whenExportsSettle(), new Promise((resolve) => setTimeout(resolve, 4_000))]);
  __resetExportQueue();
  __resetProjectJobs();
  __resetJobSupervisor();
  useExportJob.setState({ calibrations: [] });
  useExportJob.getState().setEngine("file-sequence-v1");
  for (const flag of [...RESTART_FLAGS, "faster_x264" as const]) __setExportFlag(flag, true);
});

const until = (check: () => void) => vi.waitFor(check, { timeout: 5_000, interval: 20 });

interface Launch {
  program: string;
  args: readonly string[];
  forExport: boolean;
}

/** Every run of the page from now on, and whether an export's launch was on the stack as it started; and the jobs submitted from now
 *  on. The rig's one runner is the runner of every context the export gets, a reloaded page's too, so nothing runs past it. */
function record(t: ExportRig): { launches: Launch[]; jobsFrom: number } {
  const runner = t.nextPage().runner;
  const run = runner.run.bind(runner);
  const launches: Launch[] = [];
  runner.run = (program, args, ...rest) => {
    launches.push({ program, args: [...args], forExport: startedForExport() });
    return run(program, args, ...rest);
  };
  return { launches, jobsFrom: t.jobs.submitted.length };
}

/** What the journey started: every render a job of the app process, every run of the page launched by the export, the check of the file
 *  each render in `finished` made among them, and a read of the export's preparation among them. */
function expectEveryProcessStartedByTheExport(
  t: ExportRig,
  seen: { launches: Launch[]; jobsFrom: number },
  finished: readonly string[],
): void {
  const jobs = t.jobs.submitted.slice(seen.jobsFrom);
  expect(jobs.length, "the journey rendered nothing").toBeGreaterThan(0);
  expect(
    jobs.map((spec) => spec.program),
    "a render that is no job of the app process",
  ).toEqual(jobs.map(() => "ffmpeg"));
  expect(
    seen.launches
      .filter((launch) => !launch.forExport)
      .map((launch) => `${launch.program} ${launch.args.join(" ")}`),
    "started outside an export's launch: the app starts it unowned, at the window's speed",
  ).toEqual([]);
  const staged = new Set(jobs.map((spec) => String(spec.meta.stagePath)));
  for (const id of finished) {
    const stage = String(jobs.find((spec) => spec.id === id)?.meta.stagePath);
    expect(
      seen.launches.some((launch) => launch.program === "ffprobe" && launch.args.at(-1) === stage),
      `no check of the file ${id} made`,
    ).toBe(true);
  }
  expect(
    seen.launches.some((launch) => !staged.has(String(launch.args.at(-1)))),
    "no read of the export's preparation",
  ).toBe(true);
}

describe("every process an export starts is the export's own: the app starts it owned and at full speed", () => {
  it.each(ENGINES)("an export that finishes, on the %s engine", async (engine) => {
    const t = await setupExport();
    useExportJob.getState().setEngine(engine);
    const seen = record(t);
    const started = await t.exportNow("plain");
    expect(started.ok, JSON.stringify(started)).toBe(true);
    await flush();
    t.jobs.exit(started.job_id, 0);
    expect(await whenExportEnds(started.job_id)).toMatchObject({ state: "done" });
    await whenExportsSettle();
    expect(await t.fs.exists(`${DOWNLOADS}/plain.mp4`)).toBe(true);
    expectEveryProcessStartedByTheExport(t, seen, [started.job_id]);
  });

  it("an export that fails, and that the person tries again", async () => {
    for (const flag of RESTART_FLAGS) __setExportFlag(flag, false);
    const t = await setupExport();
    const seen = record(t);
    const started = await t.exportNow("again");
    await flush();
    t.jobs.exit(started.job_id, 1, "Conversion failed!\n");
    await until(() =>
      expect(listExportRecords().find((r) => r.job_id === started.job_id)?.state).toBe("failed"),
    );
    await retryExport(started.job_id);
    await until(() => expect(t.jobs.submitted.length).toBe(seen.jobsFrom + 2));
    const second = t.jobs.submitted.at(-1)!;
    t.jobs.exit(second.id, 0);
    await whenExportsSettle();
    expect(await t.fs.exists(`${DOWNLOADS}/again.mp4`)).toBe(true);
    expectEveryProcessStartedByTheExport(t, seen, [second.id]);
  });

  it.each(ENGINES)(
    "an export the PC runs short of memory for, started again on a gentler setting by the app, on the %s engine",
    async (engine) => {
      const t = await longProject();
      useExportJob.getState().setEngine(engine);
      const seen = record(t);
      const started = await t.exportNow("long");
      await flush();
      t.jobs.exit(started.job_id, -1, MEMORY_SHORT);
      await until(() => expect(t.jobs.submitted.length).toBe(seen.jobsFrom + 2));
      const second = t.jobs.submitted.at(-1)!;
      expect(listExportRecords()[0]).toMatchObject({ attempt: 2, restarted: "gentler_setting" });
      t.jobs.exit(second.id, 0);
      expect(await whenExportEnds(started.job_id)).toMatchObject({
        job_id: second.id,
        state: "done",
      });
      await whenExportsSettle();
      expectEveryProcessStartedByTheExport(t, seen, [second.id]);
    },
  );

  it.each(["after some frames", "at the check of the finished file"] as const)(
    "an export the graphics chip fails %s, started again on the processor by the app",
    async (when) => {
      const t = await longProject(amdChip());
      const seen = record(t);
      const started = await t.exportNow("long");
      await flush();
      const finished: string[] = [];
      if (when === "after some frames") {
        t.jobs.stdout(started.job_id, progressBlock(30, 1000));
        await flush(5);
        t.jobs.exit(started.job_id, -1, DRIVER_ERROR);
      } else {
        failTheCheckOf(t, started.job_id);
        t.jobs.exit(started.job_id, 0);
        finished.push(started.job_id);
      }
      await until(() => expect(t.jobs.submitted.length).toBe(seen.jobsFrom + 2));
      const second = t.jobs.submitted.at(-1)!;
      expect(listExportRecords()[0]).toMatchObject({ attempt: 2, restarted: "processor" });
      t.jobs.exit(second.id, 0);
      expect(await whenExportEnds(started.job_id)).toMatchObject({
        job_id: second.id,
        state: "done",
      });
      await whenExportsSettle();
      expectEveryProcessStartedByTheExport(t, seen, [...finished, second.id]);
    },
  );

  it("a streamed export long enough to be cut into sections, each a step of the app's job", async () => {
    const t = await setupExport();
    const added = (await addClipsTool(
      { entries: [{ media_ref: "a.mp4", timeline_in: 60, timeline_out: 60 + 30 * 150 }] },
      t.nextPage(),
    )) as Any;
    expect(added.ok, JSON.stringify(added)).not.toBe(false);
    useExportJob.getState().setEngine("partition-pipes-v1");
    const seen = record(t);
    const started = await t.exportNow("sections");
    expect(started.ok, JSON.stringify(started)).toBe(true);
    await flush();
    const spec = t.jobs.submitted.at(-1)!;
    expect(spec.steps?.length ?? 0, "the export was not cut into sections").toBeGreaterThan(0);
    t.jobs.exit(started.job_id, 0);
    expect(await whenExportEnds(started.job_id)).toMatchObject({ state: "done" });
    await whenExportsSettle();
    expectEveryProcessStartedByTheExport(t, seen, [started.job_id]);
  });

  it("an export whose page reloads while it renders, finished by the next page", async () => {
    const t = await setupExport();
    const seen = record(t);
    const started = (await t.exportNow("reloaded")) as Any;
    expect(started.ok, JSON.stringify(started)).toBe(true);
    await flush();
    t.jobs.pageDied();
    __resetExportQueue();
    __resetProjectJobs();
    t.jobs.exit(started.job_id, 0);
    expect(await adoptExports({ contextFor: t.nextPage })).toBe(1);
    await whenExportsSettle();
    expect(await t.fs.exists(`${DOWNLOADS}/reloaded.mp4`)).toBe(true);
    expectEveryProcessStartedByTheExport(t, seen, [started.job_id]);
  });

  // The export tool prepares a clip delivered as its own file by itself (exportItems.ts `exportItemsTool`), not by the whole
  // timeline's preparation.
  it("a clip exported on its own, as its own file", async () => {
    const t = await setupExport();
    const clip = (await loadTimeline(t.store)).tracks.flatMap((track) => track.clips ?? [])[0];
    const seen = record(t);
    const asked = (await exportTool(
      { clip_ids: [String(clip.id)] },
      agentToolContext(t.nextPage(), new AbortController().signal),
    )) as Any;
    expect(asked.ok, JSON.stringify(asked)).not.toBe(false);
    await flush();
    const job = t.jobs.submitted.at(-1)!;
    expect(job, "the clip was not rendered").toBeDefined();
    t.jobs.exit(job.id, 0);
    expect(await whenExportEnds(job.id)).toMatchObject({ state: "done" });
    await whenExportsSettle();
    expectEveryProcessStartedByTheExport(t, seen, [job.id]);
  });
});
