// The graphics chip's safety net: when the chip fails an export, the app starts it again ONCE on the processor by itself, through the one
// restart door, so the export finishes. These drive the real export tool and the real queue against FakeJobs, which plays the app
// process; the chip's own lookup is the test's to answer.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { __setExportFlag, type ExportFlagName } from "../api/exportFlags";
import { __setExportConfirmationForTests } from "../lib/confirm";
import { useAuth } from "../store/auth";
import { useExportJob } from "../store/exportJob";
import {
  DEST_LONG,
  DRIVER_ERROR,
  encoderEnd,
  GIB,
  MEMORY_SHORT,
  amdChip,
  codecOf,
  encoderOf,
  failTheCheckOf,
  failTheDeliveryOf,
  flush,
  holdTheRestart,
  longProject as measuredProject,
  progressBlock,
  rungOf,
  setupExport,
  SILENT_CRASH,
  START_REFUSED,
  stopTheCheckOf,
  story,
  type Any,
  type ExportRig,
} from "../test/chipExportKit";
import { resetTestDocuments } from "../test/timelineKit";
import { __resetProjectJobs } from "../tools/genJobs";
import { __resetJobSupervisor } from "../tools/jobSupervisor";
import { findChip, markChipSuspect } from "./chipTest";
import { attempts } from "./exportAttempts";
import { formatActivityMark } from "./exportActivity";
import {
  __resetExportQueue,
  adoptExports,
  cancelExport,
  isDestinationReserved,
  listExportRecords,
  listExports,
  manageExportsTool,
  restartDecisions,
  retryExport,
  restartWords,
  whenExportEnds,
  whenExportTelemetrySettles,
  whenExportsSettle,
} from "./exportQueue";
import { addClipsTool } from "./placement";
import { setCanvasTool } from "./ops";

const reported = vi.hoisted(() => [] as Record<string, unknown>[]);
vi.mock("../api/exportEvents", () => ({
  reportExport: async (event: Record<string, unknown>) => {
    reported.push(event);
  },
}));
vi.mock("./chipTest", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./chipTest")>()),
  findChip: vi.fn(async () => ({ chip: null, events: [] })),
  markChipSuspect: vi.fn(),
}));
// What the PC says about itself, as the pre-start check and the decision to start again read it. The longest an export may run is what the pre-start
// check needs before it judges an export "long" or "slow" (a heads-up): nothing says it unless a test does.
const pc = vi.hoisted(() => ({
  available: null as number | null,
  executionSeconds: null as number | null,
}));
// What the restarted export's report says of the restart is held until the owner approves the privacy text.
const held = vi.hoisted(() => ({ send: false }));
vi.mock("./exportRestart", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./exportRestart")>()),
  get SEND_RESTART_FACTS() {
    return held.send;
  },
}));
vi.mock("../platform/host", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../platform/host")>()),
  resolveExportResources: vi.fn(async () => ({
    total_memory_bytes: null,
    available_memory_bytes: pc.available,
    scratch_free_bytes: null,
    destination_free_bytes: null,
    budgets: { memoryBytes: null, temporaryBytes: null, executionSeconds: pc.executionSeconds },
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
// The processor's faster setting is another quiet route and is not what these journeys are about.
const longProject = async (...args: Parameters<typeof measuredProject>): Promise<ExportRig> => {
  const t = await measuredProject(...args);
  reported.length = 0;
  vi.mocked(markChipSuspect).mockClear();
  return t;
};
// Each test plays a whole export through the real queue. Alone one takes 1 to 4 s; on a PC with every core taken at a pre-push run one took 30 s.
// The limits name a hang, not a speed.
vi.setConfig({ testTimeout: 180_000, hookTimeout: 180_000 });

beforeEach(() => {
  reported.length = 0;
  useAuth.setState({ profile: null });
  pc.available = 8 * GIB;
  pc.executionSeconds = null;
  held.send = false;
  __setExportFlag("faster_x264", false);
  vi.mocked(findChip).mockReset();
  vi.mocked(findChip).mockResolvedValue({ chip: null, events: [] });
  vi.mocked(markChipSuspect).mockReset();
});
afterEach(async () => {
  vi.useRealTimers();
  __setExportConfirmationForTests(null);
  await resetTestDocuments();
  // A test that failed half way leaves exports running: they are cancelled, and the wait is bounded, long enough for a PC with every core
  // taken (a wait cut short leaves a running export for the next test to meet).
  for (const open of listExports()) cancelExport(open.job_id, "app");
  await Promise.race([whenExportsSettle(), new Promise((resolve) => setTimeout(resolve, 60_000))]);
  __resetExportQueue();
  __resetProjectJobs();
  __resetJobSupervisor();
  useExportJob.setState({ calibrations: [] });
  useExportJob.getState().setEngine("file-sequence-v1");
  for (const flag of [...RESTART_FLAGS, "faster_x264" as const]) __setExportFlag(flag, true);
});

const outcomes = async (jobId?: string): Promise<Any[]> =>
  ((await manageExportsTool({ action: "list", ...(jobId ? { job_id: jobId } : {}) })) as Any)
    .exports as Any[];
// The condition is polled until it holds; the bound only ends a wait for something that will never come, so it is the test's limit's order.
const until = (check: () => void) => vi.waitFor(check, { timeout: 120_000, interval: 20 });

const ENGINES = ["file-sequence-v1", "partition-pipes-v1"] as const;
const FAULTS = [
  "after some frames",
  "at the check of the finished file",
  "when its encoder dies printing nothing",
] as const;

/** Fails a started chip export the way the chip fails it: some frames in, with the encoder's own words; at the check of the file it
 *  made; or some frames in, its encoder dying with nothing printed, so that only the app process's own word says it did (review 187,
 *  B2). `engine` is the one the attempt ran on: it decides how the app process reports the run. */
async function failOnChip(
  t: ExportRig,
  jobId: string,
  when: (typeof FAULTS)[number],
  engine: (typeof ENGINES)[number],
  error = DRIVER_ERROR,
  progress = progressBlock(30, 1000),
): Promise<void> {
  if (when === "at the check of the finished file") {
    failTheCheckOf(t, jobId);
    t.jobs.exit(jobId, 0);
    return;
  }
  t.jobs.stdout(jobId, progress);
  await flush(5);
  t.jobs.exit(jobId, -1, when === "after some frames" ? error : SILENT_CRASH[engine]);
}

/** A long project on the chip, started, and failed the way the chip fails: some frames in, or at the check of the file it made. */
async function chipFails(
  when: (typeof FAULTS)[number],
  engine: (typeof ENGINES)[number] = "file-sequence-v1",
  error = DRIVER_ERROR,
) {
  const t = await longProject(amdChip());
  useExportJob.getState().setEngine(engine);
  const started = await t.exportNow("long");
  await flush();
  const first = t.jobs.submitted.at(-1)!;
  expect(started.ok, JSON.stringify(started)).toBe(true);
  expect(encoderOf(first), "the first attempt runs on the chip").toBe("amd");
  const jobsBefore = t.jobs.submitted.length;
  await failOnChip(t, started.job_id, when, engine, error);
  return { t, firstId: started.job_id as string, jobsBefore };
}

describe("a chip that fails an export ends in a finished export on the processor, and says so", () => {
  describe.each(ENGINES)("on the %s engine", (engine) => {
    it.each(FAULTS)(
      "fails %s: the same export starts again by itself on the processor and finishes",
      async (when) => {
        const { t, firstId, jobsBefore } = await chipFails(when, engine);
        await until(() => expect(t.jobs.submitted.length).toBe(jobsBefore + 1));
        await flush(40);
        expect(t.jobs.submitted.length, "one successor, not two").toBe(jobsBefore + 1);
        const second = t.jobs.submitted.at(-1)!;
        expect(second.id).not.toBe(firstId);
        expect(encoderOf(second), "on the processor").toBe("x264");
        if (engine === "file-sequence-v1") expect(codecOf(second)).toBe("libx264");
        expect(rungOf(second), "from the normal setting").toBe(0);

        // One export to the person: the failed attempt is gone from the card and the queue, the new one is its second attempt.
        expect(listExportRecords().map((r) => r.job_id)).toEqual([second.id]);
        expect(listExportRecords()[0]).toMatchObject({
          state: "running",
          attempt: 2,
          restarted: "processor",
          restartReason: "chip_failed",
        });
        expect(listExportRecords()[0].restarting).toBeUndefined();
        expect(listExportRecords()[0].chipFailed).toBeUndefined();
        expect(restartDecisions().map((d) => d.record)).toEqual(["eligible"]);
        // The chip is set aside for a day, as it is when nobody restarts anything.
        expect(markChipSuspect).toHaveBeenCalledTimes(1);
        expect(vi.mocked(markChipSuspect).mock.calls[0][0]).toEqual(amdChip().adapter);

        // The assistant holds the first id and sees one export, running, on its second attempt: not a failure and not two.
        const rows = await outcomes();
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({
          job_id: firstId,
          state: "running",
          attempt: 2,
          restarted: "processor",
        });
        expect(rows[0].note).toMatch(
          /restarted this export once by itself because the graphics chip stopped it/,
        );
        expect(rows[0].note).toMatch(/same export \(same job_id\): do not start another/);
        expect(rows[0]).not.toHaveProperty("failure_code");
        expect(rows[0]).not.toHaveProperty("chip_failed");

        // It finishes: waiting on the id the assistant holds ends with the second attempt, and the file is there, once.
        t.jobs.exit(second.id, 0);
        expect(await whenExportEnds(firstId)).toMatchObject({ job_id: second.id, state: "done" });
        await whenExportsSettle();
        await whenExportTelemetrySettles();
        expect(await t.fs.exists(DEST_LONG)).toBe(true);
        expect(isDestinationReserved(DEST_LONG)).toBe(false);
        expect(
          [...t.fs.files.keys()].filter((key) => key.startsWith("C:/Users/test/Downloads/long")),
        ).toEqual([DEST_LONG]);
        const done = await outcomes();
        expect(done).toHaveLength(1);
        expect(done[0]).toMatchObject({
          job_id: firstId,
          state: "done",
          attempt: 2,
          restarted: "processor",
        });
        expect(attempts.chainOf(firstId)).toHaveLength(2);

        // Each attempt told the truth about itself: the first says the chip failed, the second ran on the processor.
        expect(reported.map((r) => r.status)).toEqual(["failed", "done"]);
        expect(reported[0]).toMatchObject({ encoder: "amd", chip: "amd" });
        expect(story(reported[0])).toContain("chip_failed:chip");
        expect(reported[1]).toMatchObject({ encoder: "x264" });
        expect(story(reported[1])).not.toContain("chip_failed:chip");
        // The first attempt's report claims nothing of a restart, and neither does the second while the send is held.
        for (const report of reported) expect(story(report)).not.toContain("retry:app");
      },
    );
  });

  it("says in the restarted export's report, once the send is approved, that the app started it again: retry `app`, from rung 0 to the processor's normal setting, on x264", async () => {
    held.send = true;
    const { t, jobsBefore } = await chipFails("at the check of the finished file");
    await until(() => expect(t.jobs.submitted.length).toBe(jobsBefore + 1));
    t.jobs.exit(t.jobs.submitted.at(-1)!.id, 0);
    await whenExportsSettle();
    await whenExportTelemetrySettles();
    expect(reported.map((r) => r.status)).toEqual(["failed", "done"]);
    const retry = (report: Any) => (report.trace as Any[]).filter((e) => e.e === "retry");
    expect(retry(reported[0]), "the first attempt's report claims no restart").toEqual([]);
    expect(retry(reported[1])).toEqual([expect.objectContaining({ v: "app", n: 0, m: 0 })]);
    expect(reported[1]).toMatchObject({ encoder: "x264" });
  });

  it("shows the person the gap and the second try in the words of the copy pack, never a failure", async () => {
    const { t } = await chipFails("after some frames");
    await until(() => expect(t.jobs.submitted.length).toBeGreaterThan(1));
    await flush(20);
    expect(listExportRecords()[0].restartReason).toBe("chip_failed");
    expect(restartWords("chip_failed")).toEqual({
      after:
        "Started again on the processor because the graphics chip stopped the first try. It will take longer. Your export settings are kept.",
      failedAgain: expect.any(String),
    });
  });
});

// The chip is chosen for a short export too (it passed its test and nothing asks for the processor), so the net under it has to hold there: no
// measured time, no minute, no saving stands between the person and a chip that then stops.
describe("a chip the app chose for a short export, with nothing measured, ends in a finished export on the processor when it stops", () => {
  const DEST_SHORT = DEST_LONG.replace("long.mp4", "short.mp4");

  describe.each(ENGINES)("on the %s engine", (engine) => {
    it.each(FAULTS)(
      "fails %s: the same short export starts again by itself on the processor and finishes",
      async (when) => {
        const t = await setupExport(); // two seconds, and this PC has measured nothing
        vi.mocked(findChip).mockResolvedValue({ chip: amdChip(), events: [] });
        useExportJob.getState().setEngine(engine);
        const started = await t.exportNow("short");
        await flush();
        const first = t.jobs.submitted.at(-1)!;
        expect(started.ok, JSON.stringify(started)).toBe(true);
        expect(useExportJob.getState().calibrations, "nothing measured to decide on").toEqual([]);
        expect(encoderOf(first), "the first attempt runs on the chip, chosen by the app").toBe(
          "amd",
        );
        expect((first.meta.telemetry as Any).choice).toMatchObject({
          encoder: "amd",
          chip: "amd",
          reason: "chip_default",
        });
        const jobsBefore = t.jobs.submitted.length;
        await failOnChip(t, started.job_id, when, engine);

        await until(() => expect(t.jobs.submitted.length).toBe(jobsBefore + 1));
        await flush(40);
        expect(t.jobs.submitted.length, "one successor, not two").toBe(jobsBefore + 1);
        const second = t.jobs.submitted.at(-1)!;
        expect(second.id).not.toBe(started.job_id);
        expect(encoderOf(second), "on the processor").toBe("x264");
        if (engine === "file-sequence-v1") expect(codecOf(second)).toBe("libx264");
        expect(listExportRecords().map((r) => r.job_id)).toEqual([second.id]);
        expect(listExportRecords()[0]).toMatchObject({
          state: "running",
          attempt: 2,
          restarted: "processor",
          restartReason: "chip_failed",
        });
        expect(markChipSuspect).toHaveBeenCalledTimes(1);
        expect(vi.mocked(markChipSuspect).mock.calls[0][0]).toEqual(amdChip().adapter);

        t.jobs.exit(second.id, 0);
        expect(await whenExportEnds(started.job_id)).toMatchObject({
          job_id: second.id,
          state: "done",
        });
        await whenExportsSettle();
        await whenExportTelemetrySettles();
        expect(await t.fs.exists(DEST_SHORT)).toBe(true);
        expect(isDestinationReserved(DEST_SHORT)).toBe(false);
        expect((await outcomes())[0]).toMatchObject({
          job_id: started.job_id,
          state: "done",
          attempt: 2,
          restarted: "processor",
        });
        // Each attempt told the truth about itself: the first was the chip the app chose, and it failed; the second ran on the processor.
        expect(reported.map((r) => r.status)).toEqual(["failed", "done"]);
        expect(reported[0]).toMatchObject({
          encoder: "amd",
          chip: "amd",
          mode_reason: "chip_default",
        });
        expect(story(reported[0])).toContain("chip_failed:chip");
        expect(reported[1]).toMatchObject({ encoder: "x264" });
        expect(story(reported[1])).not.toContain("chip_failed:chip");
      },
    );
  });
});

// art-daddy/backlog#474, fix 2: a 4K picture the chip encodes runs in ONE pass under the Automatic engine, because the chip keeps no x264
// buffers. When the chip then fails, the export starts again on the processor, and x264 at 4K needs the streamed engine again (the reason it
// exists): the one rule builds the restart on the processor exactly as it builds an export the processor was chosen for.
describe("a 4K export the chip runs in one pass, when the chip stops it", () => {
  const DEST_UHD = DEST_LONG.replace("long.mp4", "uhd.mp4");

  it.each(FAULTS)(
    "fails %s: the same export starts again by itself on the processor, on the streamed engine, and finishes",
    async (when) => {
      const t = await setupExport();
      const set = await setCanvasTool(
        { width: 3840, height: 2160, fps: 30 },
        { store: t.store, runner: t.nextPage().runner },
      );
      expect(set.ok, JSON.stringify(set)).not.toBe(false);
      vi.mocked(findChip).mockResolvedValue({ chip: amdChip(), events: [] });
      useExportJob.getState().setEngine("auto");
      const started = await t.exportNow("uhd");
      await flush();
      expect(started.ok, JSON.stringify(started)).toBe(true);
      const first = t.jobs.submitted.at(-1)!;
      expect(encoderOf(first), "the first attempt runs on the chip").toBe("amd");
      expect(first.meta.renderTransport, "in one pass").toBeUndefined();
      expect(first.steps ?? [], "one command").toEqual([]);
      expect(codecOf(first)).toBe("h264_amf");
      expect(first.args, "with the streamed engine's thread limits").toContain(
        "-filter_complex_threads",
      );
      const jobsBefore = t.jobs.submitted.length;
      // The first attempt ran in one pass: the app process reports it as the one worker's.
      await failOnChip(
        t,
        started.job_id,
        when,
        "file-sequence-v1",
        DRIVER_ERROR,
        progressBlock(15, 500),
      );

      await until(() => expect(t.jobs.submitted.length).toBe(jobsBefore + 1));
      await flush(40);
      expect(t.jobs.submitted.length, "one successor, not two").toBe(jobsBefore + 1);
      const second = t.jobs.submitted.at(-1)!;
      expect(encoderOf(second), "on the processor").toBe("x264");
      expect(second.meta.renderTransport, "on the streamed engine").toBe("partition-pipes-v1");
      const final = second.steps![second.steps!.length - 1];
      expect(final[final.lastIndexOf("-c:v") + 1]).toBe("libx264");
      // x264 above 1080p on the streamed engine: the two threads it had before art-daddy/backlog#596. The four threads the normal setting runs
      // since are safe only where a memory stop of them can be started again on the old count, and this attempt is the app's own restart: the one
      // an export has is used (review of art-daddy/artdaddy#190, B1).
      expect(final[final.lastIndexOf("-threads:v") + 1]).toBe("2");
      expect(listExportRecords()[0]).toMatchObject({
        state: "running",
        attempt: 2,
        restarted: "processor",
        restartReason: "chip_failed",
      });

      t.jobs.exit(second.id, 0);
      expect(await whenExportEnds(started.job_id)).toMatchObject({
        job_id: second.id,
        state: "done",
      });
      await whenExportsSettle();
      await whenExportTelemetrySettles();
      expect(await t.fs.exists(DEST_UHD)).toBe(true);
      expect(reported.map((r) => r.status)).toEqual(["failed", "done"]);
      expect(reported[1]).toMatchObject({ encoder: "x264" });
    },
  );

  it("is started again by a person's Try again on the processor on the streamed engine too, when the automatic restart is off", async () => {
    __setExportFlag("chip_restart", false);
    const t = await setupExport();
    await setCanvasTool(
      { width: 3840, height: 2160, fps: 30 },
      { store: t.store, runner: t.nextPage().runner },
    );
    vi.mocked(findChip).mockResolvedValue({ chip: amdChip(), events: [] });
    useExportJob.getState().setEngine("auto");
    const started = await t.exportNow("uhd");
    await flush();
    expect(t.jobs.submitted.at(-1)!.meta.renderTransport).toBeUndefined();
    t.jobs.exit(started.job_id, -1, DRIVER_ERROR);
    await whenExportEnds(started.job_id);
    await flush(20);
    expect(listExportRecords()[0]).toMatchObject({ state: "failed", chipFailed: true });
    const jobsBefore = t.jobs.submitted.length;
    await retryExport(started.job_id, t.store);
    await until(() => expect(t.jobs.submitted.length).toBe(jobsBefore + 1));
    const again = t.jobs.submitted.at(-1)!;
    expect(encoderOf(again)).toBe("x264");
    expect(again.meta.renderTransport).toBe("partition-pipes-v1");
    // A person's Try again is an export of its own, which the app can still start again by itself after a memory stop: its x264 runs the four
    // threads the normal setting runs up to DCI 4K (art-daddy/backlog#596), where the app's own restart above runs the two it had before.
    const final = again.steps![again.steps!.length - 1];
    expect(final[final.lastIndexOf("-threads:v") + 1]).toBe("4");
    t.jobs.exit(again.id, 0);
    await whenExportsSettle();
  });
});

describe("one automatic restart, shared with the memory restart", () => {
  it("does not restart a chip that fails again after a memory restart that kept it: the plain failure and Try again stand", async () => {
    const t = await longProject();
    const started = await t.exportNow("long");
    await flush();
    expect(encoderOf(t.jobs.submitted.at(-1)!)).toBe("amd");
    const jobsBefore = t.jobs.submitted.length;
    // The PC runs short of memory early: the memory restart goes one rung gentler and keeps the chip.
    t.jobs.exit(started.job_id, -1, MEMORY_SHORT);
    await until(() => expect(t.jobs.submitted).toHaveLength(jobsBefore + 1));
    const second = t.jobs.submitted.at(-1)!;
    expect(encoderOf(second), "a memory restart keeps the chip").toBe("amd");
    expect(listExportRecords()[0]).toMatchObject({ attempt: 2, restarted: "gentler_setting" });
    // The chip then fails on that attempt: the one automatic restart is spent.
    t.jobs.exit(second.id, -1, DRIVER_ERROR);
    await flush(60);
    expect(t.jobs.submitted, "no third attempt by itself").toHaveLength(jobsBefore + 1);
    expect(restartDecisions().map((d) => d.record)).toEqual(["eligible", "second"]);
    expect(listExportRecords()).toHaveLength(1);
    expect(listExportRecords()[0]).toMatchObject({
      job_id: second.id,
      state: "failed",
      attempt: 2,
      canRetry: true,
      chipFailed: true,
    });
    expect(attempts.chainOf(started.job_id)).toHaveLength(2);
    const [row] = await outcomes();
    expect(row).toMatchObject({
      job_id: started.job_id,
      state: "failed",
      attempt: 2,
      chip_failed: true,
    });
    expect(row.failure).toMatch(/graphics chip stopped this export/);

    // Try again is the person's own click, and runs on the processor (a click is not an automatic restart).
    await retryExport(started.job_id);
    await flush(60);
    expect(t.jobs.submitted).toHaveLength(jobsBefore + 2);
    expect(encoderOf(t.jobs.submitted.at(-1)!)).toBe("x264");
    t.jobs.exit(t.jobs.submitted.at(-1)!.id, 0);
    await whenExportsSettle();
    expect(await t.fs.exists(DEST_LONG)).toBe(true);
  });

  // The system's own kill of the encoder is not a fault of the encoder's (review 187, B2). The app stops no export for memory, and when
  // it ends a worker itself it says so, so a SIGKILL it did not send is Linux's out-of-memory killer or macOS's memory kill: the PC ran
  // short of memory (exportReason.ts MEMORY_REFUSED). The memory restart starts it again; the chip is neither blamed nor set aside.
  it("starts the system's kill of the chip's encoder again as the PC short of memory: on the same chip, which is not blamed", async () => {
    const t = await longProject();
    const started = await t.exportNow("long");
    await flush();
    expect(encoderOf(t.jobs.submitted.at(-1)!)).toBe("amd");
    const jobsBefore = t.jobs.submitted.length;
    t.jobs.exit(
      started.job_id,
      -1,
      encoderEnd("killed", true, "signal 9") +
        "native render failed: worker exited with signal: 9 (SIGKILL)\n",
    );
    await until(() => expect(t.jobs.submitted).toHaveLength(jobsBefore + 1));
    await flush(40);
    expect(t.jobs.submitted, "one successor, not two").toHaveLength(jobsBefore + 1);
    expect(encoderOf(t.jobs.submitted.at(-1)!), "a memory restart keeps the chip").toBe("amd");
    expect(restartDecisions()).toMatchObject([
      { record: "eligible", failure: { code: "memory_limit", guard: "os" } },
    ]);
    expect(restartDecisions()[0].failure?.chipCaused).not.toBe(true);
    expect(listExportRecords()).toHaveLength(1);
    expect(listExportRecords()[0]).toMatchObject({ attempt: 2, restarted: "gentler_setting" });
    expect(listExportRecords()[0].chipFailed).toBeUndefined();
    expect(markChipSuspect).not.toHaveBeenCalled();
    t.jobs.exit(t.jobs.submitted.at(-1)!.id, 0);
    await whenExportsSettle();
    expect(await t.fs.exists(DEST_LONG)).toBe(true);
  });

  it("does not restart a memory stop of the processor successor after a chip restart: the same count, the other order", async () => {
    const { t, firstId, jobsBefore } = await chipFails("after some frames");
    await until(() => expect(t.jobs.submitted.length).toBe(jobsBefore + 1));
    const second = t.jobs.submitted.at(-1)!;
    expect(encoderOf(second)).toBe("x264");
    t.jobs.exit(second.id, -1, MEMORY_SHORT);
    await flush(60);
    expect(t.jobs.submitted, "no third attempt by itself").toHaveLength(jobsBefore + 1);
    expect(restartDecisions().map((d) => d.record)).toEqual(["eligible", "second"]);
    expect(listExportRecords()[0]).toMatchObject({
      job_id: second.id,
      state: "failed",
      attempt: 2,
      canRetry: true,
    });
    const [row] = await outcomes();
    expect(row).toMatchObject({
      job_id: firstId,
      state: "failed",
      failure_code: "memory_limit",
      attempt: 2,
    });
    expect(attempts.chainOf(firstId)).toHaveLength(2);
    // Try again goes one rung gentler on the processor, in one click: the chip is set aside for the day, as the real lookup knows.
    vi.mocked(findChip).mockImplementation(async () => ({ chip: null, events: [] }));
    await retryExport(firstId);
    await flush(60);
    expect(t.jobs.submitted).toHaveLength(jobsBefore + 2);
    expect(encoderOf(t.jobs.submitted.at(-1)!)).toBe("x264");
    expect(rungOf(t.jobs.submitted.at(-1)!)).toBeGreaterThan(0);
    t.jobs.exit(t.jobs.submitted.at(-1)!.id, 0);
    await whenExportsSettle();
  });

  it.each([
    ["the chip fails again", DRIVER_ERROR],
    ["the PC runs short of memory", MEMORY_SHORT],
    ["the render fails for another reason", "native render failed: ffmpeg exited with code 1\n"],
  ])(
    "never lets a chain get longer than two attempts by itself: after the first restart %s",
    async (_what, second) => {
      const { t, jobsBefore } = await chipFails("after some frames");
      await until(() => expect(t.jobs.submitted.length).toBe(jobsBefore + 1));
      t.jobs.exit(t.jobs.submitted.at(-1)!.id, -1, second);
      await flush(60);
      expect(t.jobs.submitted).toHaveLength(jobsBefore + 1);
      expect(listExportRecords()).toHaveLength(1);
      expect(listExportRecords()[0]).toMatchObject({ state: "failed", attempt: 2, canRetry: true });
      expect(attempts.chainOf(listExportRecords()[0].job_id)).toHaveLength(2);
    },
  );
});

describe("Cancel, and an edited project, while the app starts the export again", () => {
  it.each([
    ["from the card", (id: string) => cancelExport(id, "person_card")],
    [
      "from the assistant",
      async (id: string) =>
        ((await manageExportsTool({ action: "cancel", job_id: id })) as Any).cancelled,
    ],
  ] as const)(
    "in the gap before it starts stops it for good, %s: nothing is started, nothing is left",
    async (_who, cancel) => {
      const t = await longProject();
      const gate = holdTheRestart(t);
      const started = await t.exportNow("long");
      await flush();
      gate.arm();
      const jobsBefore = t.jobs.submitted.length;
      t.jobs.exit(started.job_id, -1, DRIVER_ERROR);
      await flush(60);

      // The row is working on it: still the same export, not a failure, and still listed for a quit to cancel.
      expect(listExportRecords()).toHaveLength(1);
      expect(listExportRecords()[0]).toMatchObject({
        job_id: started.job_id,
        state: "running",
        restarting: "The graphics chip stopped this export. Starting again on the processor…",
      });
      expect(listExports()).toEqual([
        { job_id: started.job_id, filename: "long.mp4", state: "running" },
      ]);
      expect((await outcomes())[0]).toMatchObject({ state: "running", restarting: true });
      expect((await outcomes())[0]).not.toHaveProperty("failure_code");

      expect(await cancel(started.job_id)).toBeTruthy();
      gate.release();
      expect(await whenExportEnds(started.job_id)).toMatchObject({ state: "cancelled" });
      await whenExportsSettle();
      expect(t.jobs.submitted, "the restart never started").toHaveLength(jobsBefore);
      expect(await t.fs.exists(DEST_LONG)).toBe(false);
      expect(isDestinationReserved(DEST_LONG)).toBe(false);
      expect(listExports()).toEqual([]);
      expect(
        [...t.fs.files.keys()].filter((key) => key.startsWith("C:/Users/test/Downloads/long")),
      ).toEqual([]);
      const [row] = await outcomes();
      expect(row).toMatchObject({ job_id: started.job_id, state: "cancelled" });
      expect(row).not.toHaveProperty("failure_code");
    },
  );

  it.each(["first", "second"] as const)(
    "after the new attempt exists, a Cancel by the id the %s attempt holds reaches it, and the export ends cancelled",
    async (holder) => {
      const { t, firstId, jobsBefore } = await chipFails("after some frames");
      await until(() => expect(t.jobs.submitted.length).toBe(jobsBefore + 1));
      const second = t.jobs.submitted.at(-1)!;
      expect(cancelExport(holder === "first" ? firstId : second.id, "person_card")).toBe(true);
      expect(await whenExportEnds(firstId)).toMatchObject({
        job_id: second.id,
        state: "cancelled",
      });
      await whenExportsSettle();
      expect(t.jobs.killed).toEqual([second.id]);
      expect(t.jobs.submitted).toHaveLength(jobsBefore + 1);
      expect(await t.fs.exists(DEST_LONG)).toBe(false);
      expect(isDestinationReserved(DEST_LONG)).toBe(false);
    },
  );

  it("does not put a newer project into an export it started again: an edit during the minutes of the first attempt refuses the restart", async () => {
    const t = await longProject();
    const started = await t.exportNow("long");
    await flush();
    const jobsBefore = t.jobs.submitted.length;
    // The person edits while the first attempt runs; the chip then fails it.
    await addClipsTool(
      { entries: [{ media_ref: "a.mp4", timeline_in: 60, timeline_out: 120 }] },
      t.nextPage(),
    );
    t.jobs.exit(started.job_id, -1, DRIVER_ERROR);
    await flush(60);
    expect(t.jobs.submitted).toHaveLength(jobsBefore);
    expect(listExportRecords()[0]).toMatchObject({
      job_id: started.job_id,
      state: "failed",
      canRetry: true,
      chipFailed: true,
    });
    expect(restartDecisions().map((d) => d.record)).toEqual(["eligible", "edited"]);
    await whenExportsSettle();
    await whenExportTelemetrySettles();
    expect(reported.map((r) => r.status)).toEqual(["failed"]);
    // The failure the person always saw is what stands, with the chip set aside, and Try again uses the processor.
    expect((await outcomes())[0]).toMatchObject({ state: "failed", chip_failed: true });
    expect(markChipSuspect).toHaveBeenCalledTimes(1);
  });
});

describe("with the safety net switched off, a chip failure ends as it did in 0.27.0: failed, a click away, nothing started", () => {
  it.each(["chip_restart", "auto_restart"] as const)("%s off", async (flag) => {
    __setExportFlag(flag, false);
    const t = await longProject();
    const started = await t.exportNow("long");
    await flush();
    const jobsBefore = t.jobs.submitted.length;
    t.jobs.exit(started.job_id, -1, DRIVER_ERROR);
    expect(await whenExportEnds(started.job_id)).toMatchObject({
      state: "failed",
      canRetry: true,
      chipFailed: true,
    });
    await flush(60);
    expect(t.jobs.submitted, "nothing started by itself").toHaveLength(jobsBefore);
    expect(listExportRecords().map((r) => r.job_id)).toEqual([started.job_id]);
    expect(listExportRecords()[0].attempt).toBeUndefined();
    expect(restartDecisions().map((d) => d.record)).toEqual(["flag_off"]);
    expect(markChipSuspect).toHaveBeenCalledTimes(1);
    const [row] = await outcomes();
    expect(row).toMatchObject({ job_id: started.job_id, state: "failed", chip_failed: true });
    expect(row).not.toHaveProperty("attempt");
    await whenExportsSettle();
    await whenExportTelemetrySettles();
    expect(reported.map((r) => r.status)).toEqual(["failed"]);
    expect(story(reported[0])).toContain("chip_failed:chip");

    // The person's own click still runs it on the processor.
    await retryExport(started.job_id);
    await flush(60);
    expect(encoderOf(t.jobs.submitted.at(-1)!)).toBe("x264");
    t.jobs.exit(t.jobs.submitted.at(-1)!.id, 0);
    await whenExportsSettle();
    expect(await t.fs.exists(DEST_LONG)).toBe(true);
  });
});

describe("a failure the chip does not explain is not restarted", () => {
  it.each([
    ["a full disk", "native render failed: No space left on device\n", "storage_full"],
    [
      "a missing source",
      "native render failed: C:/media/a.mp4: No such file or directory\n",
      "source_unavailable",
    ],
    [
      "a folder that refuses the file",
      "native render failed: Permission denied\n",
      "storage_unavailable",
    ],
    [
      "a broken source file",
      "native render failed: ffmpeg: Invalid data found when processing input\n",
      "render_failed",
    ],
    // What the app process says of the encoder keeps every failure that is not the encoder's apart from one that is (review 187, B2):
    // a part that failed first, the encoder stopped for it; and a part of a sequence (no chip in it) that crashed. The system's own
    // kill is not a fault of the encoder's either, and it is the PC short of memory, which is started again ("one automatic restart,
    // shared with the memory restart").
    [
      "a part that failed first, the encoder stopped for it",
      encoderEnd("stopped", true, "signal 9") +
        "native streaming render failed: producer 2 failed: worker exited with exit status: 1\n",
      "render_failed",
    ],
    [
      "a part of a sequence that crashed",
      encoderEnd("faulted", false) +
        "native render failed: worker exited with signal: 11 (SIGSEGV)\nrender step 1 of 3 failed\n",
      "render_failed",
    ],
    // art-daddy/backlog#591: a streamed render's text holds every worker's lines before the app's own account of the failure
    // that came first. AMD's encoder prints this warning at the start of every export the app sends it (artdaddy-ffmpeg 7.1,
    // h264_amf with the app's cqp settings at -loglevel warning, captured 13 Dec 2026), so the encoder's name in a worker's
    // line is not the chip failing: here a source file broke.
    [
      "a source file that broke while the chip's encoder ran",
      "[h264_amf @ 0000028ecfad03c0] VBAQ is not supported by cqp Rate Control Method, automatically disabled\n" +
        "native streaming render failed: producer 2 failed: worker exited with exit code: 0xbebbb1b7; stderr: " +
        "[in#0 @ 0000026a1c2be880] Error opening input: Invalid data found when processing input | Error opening input " +
        "file C:/media/b.mp4. | Error opening input files: Invalid data found when processing input\n",
      "render_failed",
    ],
    // The same on the merged app process, which says how the encoder ended (stopped for the part), and on the one-pass engine,
    // where the one worker that reads the sources also runs the chip's encoder and ends with its own error: the warning AMD's
    // encoder prints at its start says nothing of a failure (review 187-b, step-11 merge with art-daddy/backlog#591).
    [
      "a source file that broke while the chip's encoder ran, the encoder stopped for it",
      "[h264_amf @ 0000028ecfad03c0] VBAQ is not supported by cqp Rate Control Method, automatically disabled\n" +
        encoderEnd("stopped", true, "exit 0x53544f50") +
        "native streaming render failed: producer 2 failed: worker exited with exit code: 0xbebbb1b7; stderr: " +
        "[in#0 @ 0000026a1c2be880] Error opening input: Invalid data found when processing input\n",
      "render_failed",
    ],
    [
      "a source file that broke in the one worker that also ran the chip's encoder",
      "[h264_amf @ 0000028ecfad03c0] VBAQ is not supported by cqp Rate Control Method, automatically disabled\n" +
        "[mov,mp4,m4a @ 000001] stream 0, offset 0x30: partial file\n".repeat(12) +
        encoderEnd("failed", true, "exit 0xbebbb1b7") +
        "native render failed: worker exited with exit code: 0xbebbb1b7; stderr: " +
        "[in#0 @ 0000026a1c2be880] Error during demuxing: Invalid data found when processing input | Conversion failed!\n",
      "render_failed",
    ],
  ])("%s", async (_name, error, code) => {
    const t = await longProject();
    const started = await t.exportNow("long");
    await flush();
    const jobsBefore = t.jobs.submitted.length;
    t.jobs.exit(started.job_id, -1, error);
    await flush(60);
    expect(t.jobs.submitted).toHaveLength(jobsBefore);
    expect(listExportRecords()[0]).toMatchObject({
      job_id: started.job_id,
      state: "failed",
      canRetry: true,
    });
    expect(listExportRecords()[0].chipFailed).toBeUndefined();
    expect(restartDecisions()).toEqual([]);
    expect(markChipSuspect).not.toHaveBeenCalled();
    expect((await outcomes())[0]).toMatchObject({ state: "failed", failure_code: code });
  });

  it("is not restarted either when the failure belongs to an export that never ran on a chip: a failed check of a processor export is not a chip failure", async () => {
    const t = await longProject(null);
    const started = await t.exportNow("long");
    await flush();
    expect(encoderOf(t.jobs.submitted.at(-1)!)).toBe("x264");
    const jobsBefore = t.jobs.submitted.length;
    t.jobs.exit(started.job_id, -1, "native render failed: artifact verification failed\n");
    await flush(60);
    expect(t.jobs.submitted).toHaveLength(jobsBefore);
    expect(restartDecisions()).toEqual([]);
    expect(listExportRecords()[0]).toMatchObject({ state: "failed", canRetry: true });
  });

  // Review 187-r3, round 7: the words of a failure never make it the chip's. The delivery refusing the file the chip made ("export
  // artifact failed verification") reads as a failed check, but the page's own check of the file's picture passed: nothing the chip
  // did is in it.
  it("is not restarted, and the chip not set aside, when the delivery refuses the file the chip made while its picture passed the page's check", async () => {
    const t = await longProject();
    const started = await t.exportNow("long");
    await flush();
    expect(encoderOf(t.jobs.submitted.at(-1)!)).toBe("amd");
    const jobsBefore = t.jobs.submitted.length;
    failTheDeliveryOf(t, started.job_id);
    t.jobs.exit(started.job_id, 0);
    await flush(60);
    expect(t.jobs.submitted).toHaveLength(jobsBefore);
    expect(listExportRecords()[0]).toMatchObject({
      job_id: started.job_id,
      state: "failed",
      canRetry: true,
    });
    expect(listExportRecords()[0].chipFailed).toBeUndefined();
    expect(restartDecisions()).toEqual([]);
    expect(markChipSuspect).not.toHaveBeenCalled();
    expect((await outcomes())[0]).toMatchObject({
      state: "failed",
      failure_code: "verification_failed",
    });
  });

  // Review 187-r3, round 7, its second witness: an export on the chip that a reloaded page takes over, and that failed outside every
  // step: the app process refused to recover it (jobs.rs `restore_recovery_failure`, which names no step), or the delivery refused its
  // file. Its words ("export artifact is empty or not a file") read as a failed check; they are the report's, never the chip's.
  it.each([
    ["the app process refused to recover it", "refused"],
    ["the delivery refused its file", "delivery"],
  ] as const)(
    "is not the chip's when a reloaded page took the export over and %s",
    async (_how, how) => {
      const t = await longProject();
      const started = await t.exportNow("long");
      await flush();
      expect(encoderOf(t.jobs.submitted.at(-1)!)).toBe("amd");
      const jobsBefore = t.jobs.submitted.length;
      t.jobs.pageDied();
      __resetExportQueue();
      __resetProjectJobs();
      if (how === "refused")
        t.jobs.exit(started.job_id, -1, "export artifact is empty or not a file\n", null);
      else {
        failTheDeliveryOf(t, started.job_id, "export artifact is empty or not a file");
        t.jobs.exit(started.job_id, 0);
      }
      expect(t.jobs.view(started.job_id)?.failed_step_stderr).toBeUndefined();
      expect(await adoptExports({ contextFor: t.nextPage })).toBe(1);
      await whenExportsSettle();
      expect(t.jobs.submitted).toHaveLength(jobsBefore);
      expect(listExportRecords()[0]).toMatchObject({ job_id: started.job_id, state: "failed" });
      expect(listExportRecords()[0].chipFailed).toBeUndefined();
      expect(markChipSuspect).not.toHaveBeenCalled();
      expect((await outcomes())[0]).toMatchObject({
        state: "failed",
        failure_code: "verification_failed",
      });
    },
  );

  // Review 187-r3, round 8: a check of the finished file that could not be made says nothing of its picture, so nothing of the chip.
  // The system refused to start the check's ffprobe (the desktop runner answers a refused start with an exit of -1 and nothing printed,
  // tauri.ts `sidecar_run`; the reviewer's witness is the first row), its run crashed printing nothing, or it ran and printed nothing:
  // the file is refused all the same and waits for Try again, and the chip that made it is neither set aside nor replaced. The check
  // reading the picture and finding it broken stays the chip's ("a chip that fails an export ... at the check of the finished file").
  it.each([
    ["the system refused to start its count of the frames", "count", START_REFUSED],
    ["the system refused to start its decode", "decode", START_REFUSED],
    [
      "its count of the frames crashed printing nothing",
      "count",
      { code: -1073741502, stdout: "", stderr: "" },
    ],
    ["its decode printed nothing", "decode", { code: 0, stdout: "", stderr: "" }],
  ] as const)(
    "is not restarted, and the chip not set aside, when the page's check of the file the chip made could not be made: %s",
    async (_how, at, result) => {
      const t = await longProject();
      const started = await t.exportNow("long");
      await flush();
      expect(encoderOf(t.jobs.submitted.at(-1)!)).toBe("amd");
      const jobsBefore = t.jobs.submitted.length;
      const check = stopTheCheckOf(t, started.job_id, at, result);
      t.jobs.exit(started.job_id, 0);
      // The run ends one way or the other: failed, or handed on to a second attempt.
      await until(() =>
        expect(
          listExportRecords()[0]?.state === "failed" || t.jobs.submitted.length > jobsBefore,
        ).toBe(true),
      );
      await flush(40);
      expect({
        refusedStarts: check.answered,
        setAside: vi.mocked(markChipSuspect).mock.calls.length,
        retriedWith: t.jobs.submitted.slice(jobsBefore).map(encoderOf),
      }).toEqual({ refusedStarts: 1, setAside: 0, retriedWith: [] });
      expect(listExportRecords().map((r) => r.job_id)).toEqual([started.job_id]);
      expect(listExportRecords()[0]).toMatchObject({ state: "failed", canRetry: true });
      expect(listExportRecords()[0].chipFailed).toBeUndefined();
      expect(restartDecisions()).toEqual([]);
      const [row] = await outcomes();
      expect(row).toMatchObject({ state: "failed", failure_code: "verification_failed" });
      expect(row).not.toHaveProperty("chip_failed");
      await whenExportsSettle();
      await whenExportTelemetrySettles();
      expect(await t.fs.exists(DEST_LONG), "nothing delivered").toBe(false);
      expect(reported.map((r) => r.status)).toEqual(["failed"]);
      expect(story(reported[0])).not.toContain("chip_failed:chip");
    },
  );

  // The same on an export a reloaded page took over, whose check the page makes too (render.ts `finishRenderJob`): a check that could
  // not be made sets no chip aside there either, while one that read the picture and found it broken still does (the control). An
  // export a page took over is never started again by itself.
  it.each([
    [
      "could not be made: the system refused to start its count of the frames",
      "count",
      START_REFUSED,
    ],
    [
      "could not be made: its decode printed nothing",
      "decode",
      { code: 0, stdout: "", stderr: "" },
    ],
    ["read the picture and found it broken", null, null],
  ] as const)(
    "is the chip's, on an export a reloaded page took over, only when the page's check %s",
    async (_how, at, result) => {
      const t = await longProject();
      const started = await t.exportNow("long");
      await flush();
      expect(encoderOf(t.jobs.submitted.at(-1)!)).toBe("amd");
      const jobsBefore = t.jobs.submitted.length;
      t.jobs.pageDied();
      __resetExportQueue();
      __resetProjectJobs();
      const check = at && result ? stopTheCheckOf(t, started.job_id, at, result) : null;
      if (!check) failTheCheckOf(t, started.job_id);
      t.jobs.exit(started.job_id, 0);
      expect(await adoptExports({ contextFor: t.nextPage })).toBe(1);
      await whenExportsSettle();
      expect({
        refusedStarts: check?.answered ?? null,
        setAside: vi.mocked(markChipSuspect).mock.calls.length,
        retriedWith: t.jobs.submitted.slice(jobsBefore).map(encoderOf),
      }).toEqual({ refusedStarts: check ? 1 : null, setAside: check ? 0 : 1, retriedWith: [] });
      expect(listExportRecords()[0]).toMatchObject({ job_id: started.job_id, state: "failed" });
      expect(listExportRecords()[0].chipFailed).toBe(check ? undefined : true);
      expect(await t.fs.exists(DEST_LONG), "nothing delivered").toBe(false);
      const [row] = await outcomes();
      expect(row).toMatchObject({ state: "failed" });
      if (check) {
        expect(row).toMatchObject({ failure_code: "verification_failed" });
        expect(row).not.toHaveProperty("chip_failed");
      } else expect(row).toMatchObject({ chip_failed: true });
    },
  );
});

// A chip that hangs used to be stopped by the no-progress rule, and an IDLE stop (a driver that hangs uses no processor) was the chip's to
// answer for: started again on the processor, the chip set aside for a day. Since 2 Dec 2026 the app never stops an export for making no
// progress (the owner's decision, art-daddy/backlog#286): it asks the person, Keep waiting or Stop. So a hung chip export is asked about and
// runs on; nothing starts it again by itself and the chip is not set aside, and the person's Stop is a Cancel, which no reason starts again.
// Only the clock and the interval are faked: everything else runs as in the other journeys.
describe("an export on the chip that stops moving", () => {
  const FAKE = {
    toFake: ["setInterval", "clearInterval", "Date"] as (
      "setInterval" | "clearInterval" | "Date"
    )[],
  };

  /** The chip's export prints some progress and then goes quiet, while the app process reports `activity` every five seconds. */
  async function hangs(activity: "idle" | "busy", seconds: number) {
    const t = await longProject();
    vi.useFakeTimers({ now: 1_000_000, ...FAKE });
    const started = await t.exportNow("long");
    await flush();
    expect(encoderOf(t.jobs.submitted.at(-1)!)).toBe("amd");
    const jobsBefore = t.jobs.submitted.length;
    let cpuMs = 0;
    t.jobs.stdout(started.job_id, progressBlock(30, 1000));
    for (let elapsed = 0; elapsed <= seconds; elapsed += 5) {
      t.jobs.stdout(started.job_id, formatActivityMark({ cpuMs, readBytes: 0 }));
      cpuMs += activity === "busy" ? 7_500 : 5;
      await vi.advanceTimersByTimeAsync(5_000);
    }
    vi.useRealTimers();
    await flush(60);
    return { t, started, jobsBefore };
  }

  it.each([
    ["idle, a hung driver", "idle", 200],
    ["busy, at the ceiling", "busy", 910],
  ] as const)(
    "is asked about and runs on when %s: nothing starts it again and the chip is not set aside, and the person's Stop is a Cancel",
    async (_what, activity, seconds) => {
      const { t, started, jobsBefore } = await hangs(activity, seconds);
      expect(useExportJob.getState().live?.asking).toBe(true);
      expect(t.jobs.submitted).toHaveLength(jobsBefore);
      expect(listExportRecords()[0]).toMatchObject({ job_id: started.job_id, state: "running" });
      expect(restartDecisions()).toEqual([]);
      expect(markChipSuspect).not.toHaveBeenCalled();
      expect(cancelExport(started.job_id, "person_card")).toBe(true);
      expect(await whenExportEnds(started.job_id)).toMatchObject({ state: "cancelled" });
      await whenExportsSettle();
      expect(t.jobs.submitted).toHaveLength(jobsBefore);
      expect(restartDecisions()).toEqual([]);
      expect(markChipSuspect).not.toHaveBeenCalled();
      const [row] = await outcomes();
      expect(row).toMatchObject({ state: "cancelled" });
      expect(row).not.toHaveProperty("chip_failed");
    },
  );
});

// A request from an outside assistant is warned before a long or slow export, and a warning is a question, which refuses a restart nobody is there to answer. The first attempt is judged on the honest figure
// (a chip is priced quicker than the processor) and the restart on 0.27.0's, so a restart could be refused for a "long" its first attempt, told only that it would take a while, never heard. The time of a
// restart raises no heads-up of its own.
describe("a chip that fails an export an outside assistant started", () => {
  it("is started again on the processor, and finishes, though 0.27.0's time for the processor is a long one the first attempt was not told", async () => {
    pc.executionSeconds = 28_800;
    const told: string[] = [];
    __setExportConfirmationForTests(async (message) => {
      told.push(message);
      return "continue";
    });
    const t = await longProject(amdChip());
    // This PC measured the project at a little over twenty minutes on the processor; on the chip it is priced under that.
    useExportJob.setState({
      calibrations: useExportJob
        .getState()
        .calibrations.map((sample) => ({ ...sample, elapsedSeconds: 1250 })),
    });
    const started = await t.exportFromAssistant("long");
    await flush();
    expect(started.ok, JSON.stringify(started)).toBe(true);
    expect(encoderOf(t.jobs.submitted.at(-1)!), "the first attempt runs on the chip").toBe("amd");
    expect(told, "the first attempt was told it would take a while, and went on").toHaveLength(1);
    expect(told[0]).toMatch(/take a while/);
    expect(told[0]).not.toMatch(/long time/);
    const jobsBefore = t.jobs.submitted.length;
    t.jobs.stdout(started.job_id, progressBlock(30, 1000));
    await flush(5);
    t.jobs.exit(started.job_id, -1, DRIVER_ERROR);
    await until(() => expect(t.jobs.submitted.length).toBe(jobsBefore + 1));
    await flush(40);
    expect(t.jobs.submitted, "one successor, not two").toHaveLength(jobsBefore + 1);
    const second = t.jobs.submitted.at(-1)!;
    expect(encoderOf(second), "on the processor").toBe("x264");
    expect(told, "nobody was asked about the restart").toHaveLength(1);
    expect(restartDecisions().map((d) => d.record)).toEqual(["eligible"]);
    expect(listExportRecords()).toHaveLength(1);
    expect(listExportRecords()[0]).toMatchObject({
      job_id: second.id,
      state: "running",
      attempt: 2,
      restarted: "processor",
    });
    t.jobs.exit(second.id, 0);
    expect(await whenExportEnds(started.job_id)).toMatchObject({
      job_id: second.id,
      state: "done",
    });
    await whenExportsSettle();
    expect(await t.fs.exists(DEST_LONG)).toBe(true);
  });
});
