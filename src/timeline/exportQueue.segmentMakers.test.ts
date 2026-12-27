// Each chip maker's own switch and own number of segments at once (segmentMakers.ts, art-daddy/backlog#603), through the app's own door: the
// export tool builds the plan and the queue hands it to the app process (played by FakeJobs). What is held here is the job the app process is
// handed for a long export the AMD chip encodes: with that maker's switch off it is today's job byte for byte, also when the server says so and
// when it says so after the export was planned; another maker's switch, or a server that knows none of them yet, changes nothing; and it runs
// as many segments at once as the maker's row. The last test holds the switch and the number for a maker that is let in later.
import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  EXPORT_FLAG_NAMES,
  __resetExportFlags,
  __setExportFlag,
  exportFlag,
  refreshExportFlags,
} from "../api/exportFlags";
import { resolveExportResources } from "../platform/host";
import { useAuth } from "../store/auth";
import { useExportJob } from "../store/exportJob";
import { __resetExportQuestions } from "../store/exportQuestionHost";
import { amdChip, flush, setupExport, type Any, type ExportRig } from "../test/chipExportKit";
import { withoutKeptGraph } from "../test/keptGraph";
import { resetTestDocuments } from "../test/timelineKit";
import { __resetProjectJobs } from "../tools/genJobs";
import { __resetJobSupervisor } from "../tools/jobSupervisor";
import { joinPath } from "../tools/store";
import { findChip } from "./chipTest";
import { exportAskedNow } from "./exportAsk";
import { __resetExportQueue, cancelExport, listExports, whenExportsSettle } from "./exportQueue";
import { addClipsTool } from "./placement";

vi.mock("../api/exportEvents", () => ({ reportExport: async () => undefined }));
vi.mock("./chipTest", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./chipTest")>()),
  findChip: vi.fn(async () => ({ chip: null, events: [] })),
  markChipSuspect: vi.fn(),
}));
/** What the PC says it has for an export: memory to spare, and drives that say nothing of their room. */
const ROOMY = vi.hoisted(() => ({
  total_memory_bytes: null,
  available_memory_bytes: 8 * 1024 ** 3,
  scratch_free_bytes: null,
  destination_free_bytes: null as number | null,
  budgets: { memoryBytes: null, temporaryBytes: null, executionSeconds: null },
  adapters: [],
}));
vi.mock("../platform/host", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../platform/host")>()),
  resolveExportResources: vi.fn(async () => ROOMY),
}));

beforeEach(() => {
  useAuth.setState({ profile: null });
  // The processor's faster setting is another quiet route, and not what these journeys are about.
  __setExportFlag("faster_x264", false);
  vi.mocked(findChip).mockImplementation(async (sizeClass) => ({
    chip: { ...amdChip(), sizeClass },
    events: [],
  }));
});
afterEach(async () => {
  await resetTestDocuments();
  for (const open of listExports()) cancelExport(open.job_id, "app");
  await Promise.race([whenExportsSettle(), new Promise((resolve) => setTimeout(resolve, 4_000))]);
  __resetExportQueue();
  __resetExportQuestions();
  __resetProjectJobs();
  __resetJobSupervisor();
  __resetExportFlags();
  useExportJob.setState({ calibrations: [] });
  vi.mocked(findChip).mockImplementation(async () => ({ chip: null, events: [] }));
  vi.mocked(resolveExportResources).mockImplementation(async () => ROOMY);
});

/** 41 cuts of 2 s, one after another (82 s at 30 fps): the long export of exportQueue.segmentJobs.test.ts, drawn in two segments. */
async function longCuts(): Promise<ExportRig> {
  const t = await setupExport();
  await addClipsTool(
    {
      entries: Array.from({ length: 40 }, (_, index) => ({
        media_ref: "a.mp4",
        timeline_in: 60 * (index + 1),
        timeline_out: 60 * (index + 2),
      })),
    },
    t.nextPage(),
  );
  return t;
}

/** What the app process is handed for a job, the staging file's random part set aside: its commands and the files staged for them, without
 *  what art-daddy/backlog#1100 adds (keptGraph.ts), as exportQueue.segmentJobs.test.ts reads it. */
function handed(t: ExportRig, spec: (typeof t.jobs.submitted)[number]): string {
  const unstaged = (text: string) => text.replace(/\.[a-z0-9]{1,6}\.partial/g, ".X.partial");
  const at = spec.cwd ? `${joinPath(spec.cwd)}/` : null;
  const files = at
    ? [...t.fs.files.entries()]
        .filter(([key]) => key.startsWith(at))
        .map(([key, value]) => `${key.slice(at.length)}\n${unstaged(String(value))}`)
        .sort()
    : [];
  const commands = withoutKeptGraph([spec.args, spec.steps ?? []]);
  return JSON.stringify([unstaged(JSON.stringify(commands)), withoutKeptGraph(files)]);
}
const hashOf = (text: string): string => createHash("sha256").update(text).digest("hex");

/** The job of the same export before any export was drawn in segments, as exportQueue.segmentJobs.test.ts captured it (its `STAGING_JOB`). */
const TODAYS_JOB = "d7a1dda583c00b143f9939347acc4aa07e77d614785fbc9e7aa95c872191fdd1";
const SEGMENTED = ["audio", "segment", "segment", "join"];

/** The job the app process was handed for an export of the edit named `name`. */
async function jobOf(t: ExportRig, name: string) {
  const started = await t.exportNow(name);
  await flush();
  expect(started.ok, JSON.stringify(started)).toBe(true);
  return t.jobs.submitted.find((job) => job.id === started.job_id)!;
}

function expectTodays(t: ExportRig, job: (typeof t.jobs.submitted)[number]): void {
  expect((job.meta.plan as Any).stepRoles, "no segments").toBeUndefined();
  expect((job.meta.plan as Any).transport).toBe("partition-pipes-v1");
  expect(job.meta.renderParallel, "nothing to run side by side").toBeUndefined();
  expect(hashOf(handed(t, job)), "today's job, byte for byte").toBe(TODAYS_JOB);
}

describe("a chip maker's own switch, on a long export the AMD chip encodes", () => {
  it("off, the app process is handed today's job, byte for byte", async () => {
    __setExportFlag("segments_amd", false);
    const t = await longCuts();
    expectTodays(t, await jobOf(t, "long"));
  });

  it("off for every other maker, the export is drawn in segments as before", async () => {
    for (const name of ["segments_nvidia", "segments_intel", "segments_apple"] as const)
      __setExportFlag(name, false);
    const t = await longCuts();
    const job = await jobOf(t, "long");
    expect((job.meta.plan as Any).stepRoles).toEqual(SEGMENTED);
    expect((job.meta.renderParallel as Any).width).toBe(2);
  });

  it("follows the server's answer: off by it, today's job; on again by a later one, segments again", async () => {
    const answer = (segments_amd: boolean) => async () =>
      new Response(JSON.stringify({ v: 1, flags: { segments_amd } }), { status: 200 });
    await refreshExportFlags({ fetcher: answer(false), signedIn: async () => true, force: true });
    const t = await longCuts();
    const off = await jobOf(t, "long");
    expectTodays(t, off);
    t.jobs.exit(off.id, 0);
    await whenExportsSettle();
    await refreshExportFlags({ fetcher: answer(true), signedIn: async () => true, force: true });
    const on = await jobOf(t, "again");
    expect((on.meta.plan as Any).stepRoles).toEqual(SEGMENTED);
  });

  it("an older server's answer, which names no maker's switch, changes nothing", async () => {
    const older = EXPORT_FLAG_NAMES.filter((name) => !name.startsWith("segments_"));
    const flags = Object.fromEntries(older.map((name) => [name, exportFlag(name)]));
    await refreshExportFlags({
      fetcher: async () => new Response(JSON.stringify({ v: 1, flags }), { status: 200 }),
      signedIn: async () => true,
      force: true,
    });
    const t = await longCuts();
    const job = await jobOf(t, "long");
    expect((job.meta.plan as Any).stepRoles).toEqual(SEGMENTED);
    expect((job.meta.renderParallel as Any).width).toBe(2);
  });

  it("switched off after the export was planned and before it is handed over, today's job", async () => {
    const t = await longCuts();
    // The app hears it while the queue measures the PC for the request.
    vi.mocked(resolveExportResources).mockImplementation(async () => {
      if (exportAskedNow()) __setExportFlag("segments_amd", false);
      return ROOMY;
    });
    expectTodays(t, await jobOf(t, "long"));
  });
});

describe("a chip maker's own number of segments at once", () => {
  it("is what the app process is told to run side by side", async () => {
    const { SEGMENT_MAKER_ROWS } = await import("./segmentMakers");
    const row = SEGMENT_MAKER_ROWS.amd as { atOnce: number };
    const { atOnce } = row;
    expect(atOnce).toBe(2);
    row.atOnce = 1;
    try {
      const t = await longCuts();
      const job = await jobOf(t, "long");
      expect((job.meta.plan as Any).stepRoles).toEqual(SEGMENTED);
      expect((job.meta.renderParallel as Any).width).toBe(1);
    } finally {
      row.atOnce = atOnce;
    }
  });

  it("and its own switch are what a maker let in later follows, not AMD's", async () => {
    const { SEGMENT_MAKER_ROWS } = await import("./segmentMakers");
    const { asIfMeasured } = await import("../test/asIfMeasured");
    const row = SEGMENT_MAKER_ROWS.nvidia as { atOnce: number };
    const { atOnce } = row;
    const undo = asIfMeasured("nvidia", 250);
    row.atOnce = 1;
    vi.mocked(findChip).mockImplementation(async (sizeClass) => ({
      chip: {
        ...amdChip(),
        maker: "nvidia",
        adapter: { maker: "nvidia", device: "2504", driver: "32.0.16.1088" },
        sizeClass,
      },
      events: [],
    }));
    __setExportFlag("segments_amd", false);
    try {
      const t = await longCuts();
      const on = await jobOf(t, "long");
      expect((on.meta.plan as Any).stepRoles).toEqual(SEGMENTED);
      expect((on.meta.renderParallel as Any).width).toBe(1);
      t.jobs.exit(on.id, 0);
      await whenExportsSettle();
      // Switched off after the export was planned and before it is handed over, as above.
      vi.mocked(resolveExportResources).mockImplementation(async () => {
        if (exportAskedNow()) __setExportFlag("segments_nvidia", false);
        return ROOMY;
      });
      const off = await jobOf(t, "again");
      expect((off.meta.plan as Any).stepRoles, "no segments").toBeUndefined();
      expect((off.meta.plan as Any).transport).toBe("partition-pipes-v1");
      expect(off.meta.renderParallel, "nothing to run side by side").toBeUndefined();
    } finally {
      row.atOnce = atOnce;
      undo();
    }
  });
});
