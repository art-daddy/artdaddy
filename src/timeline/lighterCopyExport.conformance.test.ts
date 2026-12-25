// An export never reads a lighter copy of a video (preview/lighterCopy.ts, art-daddy/backlog#335), whichever way it runs.
// With the copies on, and a finished one there that the preview is proven to be given, the real export tool and the real
// queue go through every way an export runs, and all they hand to a process or write for one is searched for it. The app's
// two doors refuse a copy (tools/lighterCopyDoors.test.ts), which would fail that export; this shows that none gets there.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { __setExportFlag, type ExportFlagName } from "../api/exportFlags";
import { __setExportConfirmationForTests } from "../lib/confirm";
import { highH264DecodesCorrectly } from "../preview/h264Support";
import { hevcDecodesCorrectly, hevcRefused } from "../preview/hevcSupport";
import { _resetLighterSwitch, setLighterCopies } from "../preview/lighterSwitch";
import { webOkRel } from "../preview/proxyPaths";
import {
  _resetAssetAccess,
  clearSourceUrlCache,
  resolveLighterPicture,
  resolvePreviewUrl,
  setAssetAccessGrant,
  setAssetUrlConverter,
} from "../preview/resolve";
import { useAuth } from "../store/auth";
import { useExportJob } from "../store/exportJob";
import {
  DIR,
  DRIVER_ERROR,
  GIB,
  MEMORY_SHORT,
  amdChip,
  failTheCheckOf,
  flush,
  longProject,
  progressBlock,
  setupExport,
  type ExportRig,
} from "../test/chipExportKit";
import { LIGHTER_ROOT, putLighterCopy } from "../test/lighterDisk";
import { resetTestDocuments } from "../test/timelineKit";
import { _resetAppCaches } from "../tools/appCache";
import { __resetProjectJobs } from "../tools/genJobs";
import { __resetJobSupervisor } from "../tools/jobSupervisor";
import { findChip, markChipSuspect } from "./chipTest";
import {
  __resetExportQueue,
  adoptExports,
  cancelExport,
  listExportRecords,
  listExports,
  retryExport,
  whenExportsSettle,
} from "./exportQueue";
import { addClipsTool } from "./placement";

vi.mock("../preview/h264Support", () => ({ highH264DecodesCorrectly: vi.fn() }));
vi.mock("../preview/hevcSupport", () => ({ hevcDecodesCorrectly: vi.fn(), hevcRefused: vi.fn() }));
vi.mock("../api/exportEvents", () => ({ reportExport: async () => undefined }));
vi.mock("./chipTest", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./chipTest")>()),
  findChip: vi.fn(async () => ({ chip: null, events: [] })),
  markChipSuspect: vi.fn(),
}));
vi.mock("../platform/host", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../platform/host")>()),
  resolveExportResources: vi.fn(async () => ({
    total_memory_bytes: null,
    available_memory_bytes: 8 * GIB,
    scratch_free_bytes: null,
    destination_free_bytes: null,
    budgets: { memoryBytes: null, temporaryBytes: null, executionSeconds: null },
    adapters: [],
  })),
}));

const VIDEO = `${DIR}/a.mp4`;
const ANSWERS = { h264: true, hevc: false };
const RESTART_FLAGS: readonly ExportFlagName[] = [
  "auto_restart",
  "memory_restart",
  "plan_rung",
  "restart_streamed",
  "chip_restart",
];

beforeEach(() => {
  vi.mocked(highH264DecodesCorrectly).mockResolvedValue(ANSWERS.h264);
  vi.mocked(hevcDecodesCorrectly).mockResolvedValue(ANSWERS.hevc);
  vi.mocked(hevcRefused).mockResolvedValue(true);
  localStorage.clear();
  _resetLighterSwitch();
  _resetAssetAccess();
  clearSourceUrlCache();
  setAssetAccessGrant(async () => undefined);
  setAssetUrlConverter((path) => `asset://${path}`);
  useAuth.setState({ profile: null });
  __setExportFlag("faster_x264", false);
  vi.mocked(findChip).mockReset().mockResolvedValue({ chip: null, events: [] });
  vi.mocked(markChipSuspect).mockReset();
});
afterEach(async () => {
  __setExportConfirmationForTests(null);
  await resetTestDocuments();
  for (const open of listExports()) cancelExport(open.job_id, "app");
  await Promise.race([whenExportsSettle(), new Promise((resolve) => setTimeout(resolve, 4_000))]);
  __resetExportQueue();
  __resetProjectJobs();
  __resetJobSupervisor();
  useExportJob.setState({ calibrations: [] });
  useExportJob.getState().setEngine("file-sequence-v1");
  for (const flag of [...RESTART_FLAGS, "faster_x264" as const]) __setExportFlag(flag, true);
  _resetLighterSwitch();
  _resetAppCaches();
  localStorage.clear();
});

/** The project's video with a finished lighter copy, the copies on. `shown` is what the preview is given for the video. */
async function withLighterCopy(t: ExportRig) {
  const { fs } = t;
  Object.assign(fs, {
    lighterDir: async () => LIGHTER_ROOT,
    stat: async (path: string) => ({
      isDirectory: false,
      size: (await fs.readTextFile(path)).length,
      mtimeMs: 1_700_000_000_000,
    }),
  });
  const { store } = t.nextPage();
  await fs.writeTextFile(VIDEO, "the original");
  await fs.writeTextFile(`${DIR}/${webOkRel(VIDEO, ANSWERS)}`, "");
  const copy = await putLighterCopy(fs, store, (await store.fileVersion(VIDEO))!);
  setLighterCopies(true);
  return {
    copy,
    shown: async () => {
      clearSourceUrlCache(); // as after a restart: from what is on the disk
      const url = await resolvePreviewUrl(store, "a.mp4");
      return (await resolveLighterPicture(store, "a.mp4", url!))?.url;
    },
  };
}

/** All that is handed over from now on beside the jobs themselves: each run of the page, the files an export says it is
 *  made of and those laid beside its command. The rig's one runner is every context's, a reloaded page's too. */
function record(t: ExportRig): unknown[] {
  const handed: unknown[] = [];
  const { runner } = t.nextPage();
  const run = runner.run.bind(runner);
  runner.run = (program, args, ...rest) => {
    handed.push([program, ...args]);
    return run(program, args, ...rest);
  };
  const delivery = t.jobs.delivery!;
  const prepare = delivery.prepare.bind(delivery);
  delivery.prepare = (...given) => {
    handed.push(given);
    return prepare(...given);
  };
  const stageScratch = delivery.stageScratch.bind(delivery);
  delivery.stageScratch = (...given) => {
    handed.push(given);
    return stageScratch(...given);
  };
  return handed;
}

const until = (check: () => void) => vi.waitFor(check, { timeout: 5_000, interval: 20 });
/** The job after the `n` there were, once the queue has handed it over. */
async function nextJob(t: ExportRig, n: number) {
  await until(() => expect(t.jobs.submitted.length).toBe(n + 1));
  return t.jobs.submitted[n];
}

interface Way {
  engine?: "file-sequence-v1" | "partition-pipes-v1";
  rig?: () => Promise<ExportRig>;
  /** How many renders it takes. */
  renders: number;
  run: (t: ExportRig) => Promise<void>;
}

const finishes = async (t: ExportRig): Promise<void> => {
  const { job_id } = await t.exportNow("film");
  await flush();
  t.jobs.exit(job_id, 0);
};
/** The app starts the export again by itself after `fails`. */
const restarted =
  (fails: (t: ExportRig, id: string) => void | Promise<void>) =>
  async (t: ExportRig): Promise<void> => {
    const before = t.jobs.submitted.length;
    const { job_id } = await t.exportNow("film");
    await flush();
    await fails(t, job_id);
    t.jobs.exit((await nextJob(t, before + 1)).id, 0);
  };
const shortOfMemory = restarted((t, id) => t.jobs.exit(id, -1, MEMORY_SHORT));

const WAYS: Record<string, Way> = {
  "one file after another": { renders: 1, run: finishes },
  "in parts, streamed": { engine: "partition-pipes-v1", renders: 1, run: finishes },
  "in sections, for a long one": {
    engine: "partition-pipes-v1",
    renders: 1,
    rig: async () => {
      const t = await setupExport();
      await addClipsTool(
        { entries: [{ media_ref: "a.mp4", timeline_in: 60, timeline_out: 60 + 30 * 150 }] },
        t.nextPage(),
      );
      return t;
    },
    run: async (t) => {
      const before = t.jobs.submitted.length;
      const { job_id } = await t.exportNow("film");
      await flush();
      expect(t.jobs.submitted[before].steps?.length ?? 0, "not cut").toBeGreaterThan(0);
      t.jobs.exit(job_id, 0);
    },
  },
  "again, when the person asks after a failure": {
    renders: 2,
    run: async (t) => {
      for (const flag of RESTART_FLAGS) __setExportFlag(flag, false);
      const before = t.jobs.submitted.length;
      const { job_id } = await t.exportNow("film");
      await flush();
      t.jobs.exit(job_id, 1, "Conversion failed!\n");
      await until(() =>
        expect(listExportRecords().find((r) => r.job_id === job_id)?.state).toBe("failed"),
      );
      await retryExport(job_id);
      t.jobs.exit((await nextJob(t, before + 1)).id, 0);
    },
  },
  "again by itself, when the PC runs short of memory": {
    rig: longProject,
    renders: 2,
    run: shortOfMemory,
  },
  "again by itself, when it runs short in parts": {
    engine: "partition-pipes-v1",
    rig: longProject,
    renders: 2,
    run: shortOfMemory,
  },
  "again on the processor, when the graphics chip stops": {
    rig: () => longProject(amdChip()),
    renders: 2,
    run: restarted(async (t, id) => {
      t.jobs.stdout(id, progressBlock(30, 1000));
      await flush(5);
      t.jobs.exit(id, -1, DRIVER_ERROR);
    }),
  },
  "again on the processor, when the chip's file is refused": {
    rig: () => longProject(amdChip()),
    renders: 2,
    run: restarted((t, id) => {
      failTheCheckOf(t, id);
      t.jobs.exit(id, 0);
    }),
  },
  "to its end in the next page, when the window reloads": {
    renders: 1,
    run: async (t) => {
      const { job_id } = await t.exportNow("film");
      await flush();
      t.jobs.pageDied();
      __resetExportQueue();
      __resetProjectJobs();
      t.jobs.exit(job_id, 0);
      expect(await adoptExports({ contextFor: t.nextPage })).toBe(1);
    },
  },
};

describe("with a lighter copy on screen, an export reads the original", () => {
  it.each(Object.keys(WAYS))("%s", async (way) => {
    const { rig = setupExport, engine = "file-sequence-v1", renders, run } = WAYS[way];
    const t = await rig();
    const { copy, shown } = await withLighterCopy(t);
    expect(await shown(), "the preview is not given the copy").toBe(`asset://${copy}`);
    useExportJob.getState().setEngine(engine);
    const handed = record(t);
    const before = t.jobs.submitted.length;

    await run(t);
    await whenExportsSettle();

    expect(await t.fs.exists("C:/Users/test/Downloads/film.mp4"), "it did not finish").toBe(true);
    const jobs = t.jobs.submitted.slice(before);
    expect(jobs).toHaveLength(renders);
    for (const job of jobs) expect(JSON.stringify(job)).toContain(VIDEO);
    expect(handed.length).toBeGreaterThan(0);
    const written = [...t.fs.files].filter(([path]) => !path.startsWith(LIGHTER_ROOT));
    const inCopies = (one: unknown): boolean =>
      JSON.stringify(one).replace(/\\+/g, "/").includes(LIGHTER_ROOT);
    const all: unknown[] = [...jobs, ...handed, ...written];
    expect(all.filter(inCopies)).toEqual([]);
    expect(await shown(), "the copy is gone from the screen").toBe(`asset://${copy}`);
  });
});
