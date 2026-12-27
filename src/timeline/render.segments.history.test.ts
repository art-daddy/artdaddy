// Long exports in segments (exportSegments.ts, art-daddy/backlog#474 phase 3): what a segmented export teaches this PC's estimate and memory plan,
// through the real export tool and queue against FakeJobs (the app process). A segmented export runs as a plain step sequence on the one-pass
// engine's backend, so the backend cannot say what it was: its measurement is kept as its own population (exportOptions.ts `CalibrationEngine`,
// `segments-v1`), which the Export dialog reads for that project and the next export of it reads at its admission, and which no one-pass or
// streamed export of the same shape reads (review of #170, S4). What the app reports to the server does not change: the report's engine is
// one pass, as it was.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { __setExportConfirmationForTests } from "../lib/confirm";
import { useAuth } from "../store/auth";
import { useExportJob } from "../store/exportJob";
import { DIR, Fs, amdChip, flush, type Any } from "../test/chipExportKit";
import { FakeJobs } from "../test/fakeJobs";
import { registerTestDocument, resetTestDocuments } from "../test/timelineKit";
import { agentToolContext } from "../tools/agentStore";
import type { CommandResult, CommandRunner } from "../tools/command";
import type { ClientToolContext } from "../tools/context";
import { __resetProjectJobs } from "../tools/genJobs";
import { __resetJobSupervisor, __setJobSupervisor, type JobSpec } from "../tools/jobSupervisor";
import { ProjectStoreAccess } from "../tools/store";
import { findChip } from "./chipTest";
import { ensureTimeline } from "./engine";
import {
  dialogCalibrationEngine,
  estimateExport,
  estimateForDialog,
  extraMemoryPeaks,
  FEW_EXPORTS,
  type ExportCalibration,
} from "./exportOptions";
import {
  __resetExportQueue,
  cancelExport,
  listExportRecords,
  listExports,
  localDeliveryPort,
  whenExportEnds,
  whenExportTelemetrySettles,
  whenExportsSettle,
} from "./exportQueue";
import { setCanvasTool } from "./ops";
import { addClipsTool } from "./placement";
import { exportTimelineTool } from "./render";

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
// The PC answers nothing about itself: no memory ceiling, no pre-start heads-up from its limits.
vi.mock("../platform/host", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../platform/host")>()),
  resolveExportResources: vi.fn(async () => ({
    total_memory_bytes: null,
    available_memory_bytes: null,
    scratch_free_bytes: null,
    destination_free_bytes: null,
    budgets: { memoryBytes: null, temporaryBytes: null, executionSeconds: null },
    adapters: [],
  })),
}));

beforeEach(() => {
  reported.length = 0;
  useAuth.setState({ profile: null });
  useExportJob.setState({ calibrations: [] });
  useExportJob.getState().setEngine("auto");
  __setExportConfirmationForTests(async () => "continue");
  vi.mocked(findChip).mockReset();
  vi.mocked(findChip).mockImplementation(async (sizeClass) => ({
    chip: { ...amdChip(), sizeClass },
    events: [],
  }));
});
afterEach(async () => {
  __setExportConfirmationForTests(null);
  for (const open of listExports()) cancelExport(open.job_id, "app");
  await Promise.race([whenExportsSettle(), new Promise((resolve) => setTimeout(resolve, 4_000))]);
  __resetExportQueue();
  __resetProjectJobs();
  __resetJobSupervisor();
  await resetTestDocuments();
  useExportJob.setState({ calibrations: [] });
  useExportJob.getState().setEngine("file-sequence-v1");
});

/** A project on a fake disk with `clips` cuts of `each` seconds (from sources ten minutes long) on a canvas, the app process played by
 *  FakeJobs, and the export tool in front of it, asked for Fast (the chip) as the Export dialog asks. */
async function project(
  canvas: { width: number; height: number; fps: number },
  clips: number,
  each: number,
) {
  const fs = new Fs();
  const store = new ProjectStoreAccess(DIR, fs);
  registerTestDocument(DIR);
  await ensureTimeline(store);
  let jobs: FakeJobs | undefined;
  const runner: CommandRunner = {
    run: async (program, args): Promise<CommandResult> => {
      if (program === "ffprobe") {
        // The export's own file as its plan promised it; any other file a source of ten minutes.
        const spec = jobs?.submitted.find((submitted) => submitted.meta.stagePath === args.at(-1));
        const plan = spec?.meta.plan as Any;
        const output = plan?.output ?? { width: 1920, height: 1080, fps: 30 };
        const duration = plan?.duration ?? 600;
        return {
          code: 0,
          stdout: JSON.stringify({
            streams: [
              {
                codec_type: "video",
                width: output.width,
                height: output.height,
                avg_frame_rate: `${output.fps}/1`,
                nb_read_frames: String(Math.ceil(duration * output.fps)),
                nb_read_packets: String(Math.ceil(duration * output.fps)),
                duration: String(duration),
              },
              ...(plan?.audioExpected ? [{ codec_type: "audio", duration: String(duration) }] : []),
            ],
            format: { duration: String(duration) },
          }),
          stderr: "",
        };
      }
      return { code: 0, stdout: "", stderr: "" };
    },
  };
  const base: ClientToolContext = { store, runner };
  expect(((await setCanvasTool(canvas, base)) as Any).ok).toBe(true);
  const placed = (await addClipsTool(
    {
      entries: Array.from({ length: clips }, (_, index) => ({
        media_ref: `clip${index}.mp4`,
        timeline_in: index * each * canvas.fps,
        source_span: [index % 5, (index % 5) + each],
        with_audio: false,
      })),
    },
    base,
  )) as Any;
  expect(placed.ok, JSON.stringify(placed).slice(0, 400)).toBe(true);
  jobs = new FakeJobs();
  jobs.delivery = localDeliveryPort(store);
  jobs.onStart = (spec) => fs.writeTextFile(String(spec.meta.stagePath), "a whole video");
  __setJobSupervisor(jobs);
  const exportNow = async (name: string) =>
    (await exportTimelineTool(
      { name },
      { ...agentToolContext(base, new AbortController().signal), exportMode: "fast" },
    )) as Any;
  return { jobs, exportNow };
}

type Rig = Awaited<ReturnType<typeof project>>;

/** Exports the project once, to the end, and learns its run as the queue learns a finished run it watched: what the job says it was, a time, a
 *  file and a peak. Learned as FEW_EXPORTS such runs would be, so the time a person reads is sure too (art-daddy/backlog#366): one run is
 *  a rough guess to the person, exportOptions.test.ts and estimatePace.test.ts. */
async function exportAndLearn(
  t: Rig,
  name: string,
): Promise<{ spec: JobSpec; descriptor: ExportCalibration }> {
  const started = await t.exportNow(name);
  expect(started.ok, JSON.stringify(started).slice(0, 600)).toBe(true);
  await flush();
  const spec = t.jobs.submitted.at(-1)!;
  const descriptor = (spec.meta.telemetry as Any).calibration as ExportCalibration;
  t.jobs.exit(started.job_id, 0);
  expect((await whenExportEnds(started.job_id))?.state).toBe("done");
  await whenExportsSettle();
  await whenExportTelemetrySettles();
  for (let run = 0; run < FEW_EXPORTS; run++)
    useExportJob.getState().rememberCalibration({
      ...descriptor,
      elapsedSeconds: 600,
      finalBytes: 50_000_000,
      memoryBytes: 1_500_000_000,
      temporaryBytes: 0,
      timing: "watched",
    });
  return { spec, descriptor };
}

const FAST = { resolution: "source", quality: "medium", fps: null, mode: "fast" } as const;

const PROJECTS = [
  ["streamed for its sources (40 cuts, HD)", { width: 1920, height: 1080, fps: 30 }, 40, 2],
  ["streamed for its picture (10 cuts, 4K)", { width: 3840, height: 2160, fps: 30 }, 10, 8],
  // The fewest frames a second drawn in segments (exportSegments.ts SEGMENT_MIN_FPS).
  [
    "streamed for its picture (10 cuts, 4K) at 4 frames a second",
    { width: 3840, height: 2160, fps: 4 },
    10,
    8,
  ],
] as const;

describe("a long export drawn in segments is measured as its own population", () => {
  it.each(PROJECTS)(
    "%s: the dialog and its next export read the run, no one-pass or streamed export of its shape does, and the report says one pass",
    async (_name, canvas, clips, each) => {
      const t = await project(canvas, clips, each);
      const { spec, descriptor } = await exportAndLearn(t, "first");
      expect((spec.meta.plan as Any).stepRoles, "drawn in segments").toContain("segment");
      expect(descriptor.encoder).toBe("chip-amd");
      const { workload, output } = descriptor;
      const history = useExportJob.getState().calibrations;

      // The Export dialog, for this project on the chip: the run is a measurement it reads, not a guess.
      expect(estimateForDialog(workload, FAST, history, { chip: "amd" })).toMatchObject({
        seconds: 600,
        guessed: false,
      });
      // An export of the same shape on the one-pass engine or the streamed engine does not read a segmented run: its time and memory are
      // not theirs.
      for (const engine of ["file-sequence-v1", "partition-pipes-v1"] as const) {
        const other = estimateExport(workload, output, "medium", engine, history, "chip-amd");
        expect(other.secondsGuessed, `${engine}: a guess, not the segmented run`).toBe(true);
        expect(other.memoryBytes, `${engine}: no peak`).toBeNull();
      }

      // The next export of the project is admitted with the run's time.
      const second = await t.exportNow("second");
      expect(second.ok, JSON.stringify(second).slice(0, 600)).toBe(true);
      await flush();
      const record = listExportRecords().find((r) => r.job_id === second.job_id);
      expect(record?.expected).toMatchObject({ seconds: 600, guessed: false });

      // The report of the first export names its engine as one pass, as before segmented runs were measured apart: no new value is sent.
      const done = reported.filter((event) => event.status === "done");
      expect(done).toHaveLength(1);
      expect(done[0].engine).toBe("one_pass");
    },
  );

  it("a segmented run stopped for memory is a peak of its own population, and of no one-pass or streamed export of its shape", async () => {
    const t = await project({ width: 1920, height: 1080, fps: 30 }, 40, 2);
    const { descriptor } = await exportAndLearn(t, "first");
    // What the queue keeps of a run that spent extra memory and stopped for it (exportQueue.ts: the job's descriptor, as a stop).
    useExportJob.getState().rememberCalibration({
      ...descriptor,
      settings: "extra_memory",
      stopped: true,
      elapsedSeconds: 0,
      finalBytes: 0,
      memoryBytes: 6_000_000_000,
      temporaryBytes: null,
    });
    const history = useExportJob.getState().calibrations;
    const { workload, output } = descriptor;
    expect(
      extraMemoryPeaks(workload, output, "medium", descriptor.engine, history, "chip-amd"),
      "the segmented export's own population",
    ).toContainEqual(expect.objectContaining({ bytes: 6_000_000_000, settings: "extra_memory" }));
    for (const engine of ["file-sequence-v1", "partition-pipes-v1"] as const)
      expect(
        extraMemoryPeaks(workload, output, "medium", engine, history, "chip-amd"),
        `${engine}: not a one-pass or streamed export's peak`,
      ).toEqual([]);
  });
});

// A slideshow, a long project below 4 frames a second, keeps today's path (the owner's choice of 11 Dec 2026; exportSegments.ts
// SEGMENT_MIN_FPS): through the door it is today's streamed job, its run is the streamed engine's, and its next export reads it so. The Export
// dialog reads a slideshow as it reads any export outside the rule: one the planner streams for its picture as the streamed export the door
// submitted (below); one streamed only for its many sources as one pass, as before phase 3 (exportOptions.ts `dialogCalibrationEngine`).
const SLIDESHOWS = [
  ["4K at one frame a second (10 cuts of 8 s)", { width: 3840, height: 2160, fps: 1 }, 10, 8],
  ["HD at three frames a second (40 cuts of 2 s)", { width: 1920, height: 1080, fps: 3 }, 40, 2],
] as const;

describe("a long slideshow below 4 frames a second is today's streamed export", () => {
  it.each(SLIDESHOWS)(
    "%s: the door submits the streamed job, its run is the streamed engine's, and its next export reads it so",
    async (_name, canvas, clips, each) => {
      const t = await project(canvas, clips, each);
      const { spec, descriptor } = await exportAndLearn(t, "first");
      expect(spec.meta.renderTransport, "today's streamed job").toBe("partition-pipes-v1");
      expect((spec.meta.plan as Any).stepRoles ?? [], "no segment").not.toContain("segment");
      expect(descriptor.encoder).toBe("chip-amd");
      expect(descriptor.engine, "measured as the streamed engine").toBe("partition-pipes-v1");
      const { workload, output } = descriptor;
      const history = useExportJob.getState().calibrations;
      // The run is the streamed engine's measurement (its peak is there), and no segmented export's.
      const peak = (engine: "partition-pipes-v1" | "segments-v1") =>
        estimateExport(workload, output, "medium", engine, history, "chip-amd").memoryBytes;
      expect(peak("partition-pipes-v1"), "the streamed engine's peak").toBe(1_500_000_000);
      expect(peak("segments-v1"), "no segmented run's peak").toBeNull();

      // The next export of the project is admitted with the run's time, and the report names the streamed engine.
      const second = await t.exportNow("second");
      expect(second.ok, JSON.stringify(second).slice(0, 600)).toBe(true);
      await flush();
      const record = listExportRecords().find((r) => r.job_id === second.job_id);
      expect(record?.expected).toMatchObject({ seconds: 600, guessed: false });
      const done = reported.filter((event) => event.status === "done");
      expect(done).toHaveLength(1);
      expect(done[0].engine).toBe("streamed");
    },
  );

  it("4K at one frame a second: the Export dialog reads the project as the streamed export the door submitted, and reads its run", async () => {
    const [, canvas, clips, each] = SLIDESHOWS[0];
    const t = await project(canvas, clips, each);
    const { descriptor } = await exportAndLearn(t, "first");
    const { workload, output } = descriptor;
    const history = useExportJob.getState().calibrations;
    expect(descriptor.engine, "the door's export: the streamed engine").toBe("partition-pipes-v1");
    expect(dialogCalibrationEngine(workload, output, "fast", { chip: "amd" }, FAST.quality)).toBe(
      descriptor.engine,
    );
    expect(estimateForDialog(workload, FAST, history, { chip: "amd" })).toMatchObject({
      seconds: 600,
      guessed: false,
    });
  });
});
