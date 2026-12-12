// Long exports in segments (exportSegments.ts, art-daddy/backlog#474 phase 3) through the app's own door: the export tool builds the plan, the
// queue hands it to the app process (played by FakeJobs: the test prints what it prints), and a person and the assistant see the card and the
// list. What is held here: the job the app process is handed (in segments, or with the server's switch off today's job byte for byte), the card's
// one bar as the app process reports the steps, and a Cancel in any step, which leaves no file and no partial and starts nothing more.
import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { __resetExportFlags, __setExportFlag, refreshExportFlags } from "../api/exportFlags";
import { useAuth } from "../store/auth";
import { liveFeedOf, useExportJob } from "../store/exportJob";
import { amdChip, flush, setupExport, type Any, type ExportRig } from "../test/chipExportKit";
import { resetTestDocuments } from "../test/timelineKit";
import { __resetProjectJobs } from "../tools/genJobs";
import { __resetJobSupervisor } from "../tools/jobSupervisor";
import { joinPath } from "../tools/store";
import { findChip } from "./chipTest";
import {
  __resetExportQueue,
  cancelExport,
  listExportRecords,
  listExports,
  restartDecisions,
  whenExportEnds,
  whenExportsSettle,
} from "./exportQueue";
import { describeLiveStatus } from "./exportWords";
import { addClipsTool } from "./placement";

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
    available_memory_bytes: 8 * 1024 ** 3,
    scratch_free_bytes: null,
    destination_free_bytes: null,
    budgets: { memoryBytes: null, temporaryBytes: null, executionSeconds: null },
    adapters: [],
  })),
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
  __resetProjectJobs();
  __resetJobSupervisor();
  __resetExportFlags();
  useExportJob.setState({ calibrations: [] });
  vi.mocked(findChip).mockImplementation(async () => ({ chip: null, events: [] }));
});

const FPS = 30;
const DEST = "C:/Users/test/Downloads/long.mp4";
const block = (frame: number, outMs: number, speed = 1, last = false): string =>
  `frame=${frame}\nfps=${FPS}\nout_time_us=${Math.round(outMs * 1000)}\nspeed=${speed}x\nprogress=${last ? "end" : "continue"}\n`;
const mark = (step: number): string => `artdaddy_step=${step}\n`;

/** 41 cuts of 2 s, one after another (82 s at 30 fps): 41 sources, so the Automatic engine streams it, in two of its parts; on a PC whose AMD
 *  chip passed its test, a long export the chip encodes: drawn in segments. */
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

/** What the app process is handed for a job, the staging file's random part set aside: its commands and the files staged for them. */
function handed(t: ExportRig, spec: (typeof t.jobs.submitted)[number]): string {
  const unstaged = (text: string) => text.replace(/\.[a-z0-9]{1,6}\.partial/g, ".X.partial");
  const at = spec.cwd ? `${joinPath(spec.cwd)}/` : null;
  const files = at
    ? [...t.fs.files.entries()]
        .filter(([key]) => key.startsWith(at))
        .map(([key, value]) => `${key.slice(at.length)}\n${unstaged(String(value))}`)
        .sort()
    : [];
  return JSON.stringify([unstaged(JSON.stringify([spec.args, spec.steps ?? []])), files]);
}
const hashOf = (text: string): string => createHash("sha256").update(text).digest("hex");

/** The job staging (c9f79d60) hands the app process for `longCuts` exported from the chat ("long"), captured by this file's own export on staging's
 *  code: its commands and staged files, hashed (`handed`). */
const STAGING_JOB = "d7a1dda583c00b143f9939347acc4aa07e77d614785fbc9e7aa95c872191fdd1";

describe("the job the app process is handed for a long export the AMD chip encodes", () => {
  it("is drawn in segments: the sound, each of today's parts encoded by the chip into a file of its own, and the join", async () => {
    const t = await longCuts();
    const started = await t.exportNow("long");
    await flush();
    expect(started.ok, JSON.stringify(started)).toBe(true);
    const job = t.jobs.submitted[0];
    expect((job.meta.plan as Any).stepRoles).toEqual(["audio", "segment", "segment", "join"]);
    expect((job.meta.plan as Any).transport).toBeUndefined();
    expect(hashOf(handed(t, job))).not.toBe(STAGING_JOB);
  });

  it("is today's job, byte for byte, when the server switches segments off", async () => {
    __setExportFlag("segments", false);
    const t = await longCuts();
    const started = await t.exportNow("long");
    await flush();
    expect(started.ok, JSON.stringify(started)).toBe(true);
    const job = t.jobs.submitted[0];
    expect((job.meta.plan as Any).transport).toBe("partition-pipes-v1");
    expect((job.meta.plan as Any).stepRoles).toBeUndefined();
    expect(hashOf(handed(t, job))).toBe(STAGING_JOB);
  });

  it("is today's job when the server's answer says so, and in segments again when it no longer does", async () => {
    const answer = (segments: boolean) => async () =>
      new Response(JSON.stringify({ v: 1, flags: { segments } }), { status: 200 });
    await refreshExportFlags({ fetcher: answer(false), signedIn: async () => true, force: true });
    const t = await longCuts();
    const off = await t.exportNow("long");
    await flush();
    expect(off.ok, JSON.stringify(off)).toBe(true);
    expect(hashOf(handed(t, t.jobs.submitted[0]))).toBe(STAGING_JOB);
    t.jobs.exit(off.job_id, 0);
    await whenExportsSettle();
    await refreshExportFlags({ fetcher: answer(true), signedIn: async () => true, force: true });
    const on = await t.exportNow("again");
    await flush();
    expect(on.ok, JSON.stringify(on)).toBe(true);
    expect((t.jobs.submitted[1].meta.plan as Any).stepRoles).toEqual([
      "audio",
      "segment",
      "segment",
      "join",
    ]);
  });
});

/** The output of the segmented job as the app process prints it, one step after another: the sound at 40 times real time, each segment's
 *  1,230 pictures, the join. Each item says which step it is from and how many pictures the segments have made after it. */
function output(): Array<{ text: string; step: number; pictures: number }> {
  const out: Array<{ text: string; step: number; pictures: number }> = [
    { text: mark(0), step: 0, pictures: 0 },
  ];
  for (const s of [41, 82])
    out.push({ text: block(0, s * 1000, 40, s === 82), step: 0, pictures: 0 });
  let made = 0;
  for (const step of [1, 2]) {
    out.push({ text: mark(step), step, pictures: made });
    for (const frame of [300, 600, 900, 1230])
      out.push({
        text: block(frame, (frame / FPS) * 1000, 6, frame === 1230),
        step,
        pictures: made + frame,
      });
    made += 1230;
  }
  out.push({ text: mark(3), step: 3, pictures: made });
  for (const s of [41, 82])
    out.push({ text: block(s * FPS, s * 1000, 30, s === 82), step: 3, pictures: made });
  return out;
}

describe("a long export drawn in segments, as the card shows it", () => {
  it("has one bar that rises once over the sound, the segments and the join as the app process reports them, and its file is delivered", async () => {
    const t = await longCuts();
    const started = await t.exportNow("long");
    await flush();
    const seen: Array<{ step: number; pictures: number; bar: number; words: string }> = [];
    for (const report of output()) {
      t.jobs.stdout(started.job_id, report.text);
      const feed = liveFeedOf(useExportJob.getState(), started.job_id)!;
      seen.push({
        ...report,
        bar: feed.fraction ?? 0,
        words: describeLiveStatus(feed, Date.now()),
      });
    }
    seen.forEach((now, i) => {
      if (i > 0) expect(now.bar, `report ${i}`).toBeGreaterThanOrEqual(seen[i - 1].bar);
    });
    expect(seen.filter((s) => s.step === 0).every((s) => s.bar === 0)).toBe(true);
    const drawn = seen.filter((s) => (s.step === 1 || s.step === 2) && s.pictures > 0);
    const perPicture = drawn.at(-1)!.bar / drawn.at(-1)!.pictures;
    for (const s of drawn)
      expect(s.bar, `${s.pictures} pictures`).toBeCloseTo(s.pictures * perPicture, 9);
    expect(drawn.at(-1)!.pictures).toBe(2460);
    expect(seen.at(-1)!.bar).toBe(1);
    for (const s of seen) expect(s.words).not.toMatch(/part \d|Encoding/);
    t.jobs.exit(started.job_id, 0);
    expect(await whenExportEnds(started.job_id)).toMatchObject({ state: "done" });
    await whenExportsSettle();
    expect(await t.fs.exists(DEST)).toBe(true);
  });
});

describe("a Cancel in any step of a long export drawn in segments", () => {
  it.each([
    ["the sound", 1],
    ["the first segment", 5],
    ["the second segment", 9],
    ["the join", 14],
  ] as const)(
    "in %s: it ends cancelled, no file and no partial is left, nothing more starts, and the card lets it go",
    async (_step, upTo) => {
      const t = await longCuts();
      const started = await t.exportNow("long");
      await flush();
      const stage = String(t.jobs.submitted[0].meta.stagePath);
      expect(await t.fs.exists(stage), "the app process writes the file as it goes").toBe(true);
      for (const report of output().slice(0, upTo + 1)) t.jobs.stdout(started.job_id, report.text);
      expect(cancelExport(started.job_id, "person_card")).toBe(true);
      expect(await whenExportEnds(started.job_id)).toMatchObject({ state: "cancelled" });
      await whenExportsSettle();
      expect(t.jobs.killed).toEqual([started.job_id]);
      expect(liveFeedOf(useExportJob.getState(), started.job_id), "the card's feed").toBeNull();
      expect(await t.fs.exists(DEST), "no file").toBe(false);
      expect(await t.fs.exists(stage), "no partial").toBe(false);
      expect(
        [...t.fs.files.keys()].filter((key) => key.startsWith("C:/Users/test/Downloads/")),
      ).toEqual([]);
      expect(t.jobs.submitted, "nothing more starts").toHaveLength(1);
      expect(restartDecisions()).toEqual([]);
      expect(listExportRecords().find((r) => r.job_id === started.job_id)?.state).toBe("cancelled");
    },
  );
});
