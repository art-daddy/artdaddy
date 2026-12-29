// 3h part 7: in the app an export's ffmpeg runs as a job of the app process, so it outlives a crash
// of the page, and the next page commits it exactly as the first would have. These drive the real
// export tool and the real queue against FakeJobs, which keeps the supervisor's rules (its Rust
// twin is tested in src-tauri/src/jobs.rs) and lets a test play the ffmpeg process.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { liveFeedOf, useExportJob } from "../store/exportJob";
import { __setExportFlag } from "../api/exportFlags";
import { useAuth } from "../store/auth";
import { __setExportConfirmationForTests } from "../lib/confirm";

import { JobLedger } from "../project/jobLedger";
import { FakeJobs } from "../test/fakeJobs";
import { MemFs, registerTestDocument, resetTestDocuments } from "../test/timelineKit";
import { agentToolContext } from "../tools/agentStore";
import type { CommandResult, CommandRunner } from "../tools/command";
import type { ClientToolContext } from "../tools/context";
import { __resetProjectJobs, openProjectJobs } from "../tools/genJobs";
import { registerLibraryClip, stageByPath } from "../tools/import";
import { __resetJobSupervisor, __setJobSupervisor, supervisedRunner } from "../tools/jobSupervisor";
import { joinPath, markProjectDirDead, ProjectStoreAccess, reviveProjectDir } from "../tools/store";
import { subscribeJobSettled, type SettledJob } from "../store/jobNotes";
import { endProjectSession } from "../tools/coordinator";
import { ensureTimeline } from "./engine";
import { formatActivityMark } from "./exportActivity";
import {
  __resetExportQueue,
  adoptExports,
  cancelExport,
  dismissExport,
  exportsInFlight,
  finishedFilms,
  isDestinationReserved,
  listExportOutcomes,
  listExportRecords,
  listExports,
  localDeliveryPort,
  makerCode,
  manageExportsTool,
  retryExport,
  stopExportsForQuit,
  submitExport,
  whenExportEnds,
  whenExportTelemetrySettles,
  whenExportsSettle,
} from "./exportQueue";
import { besideRetryNote, describeLiveStatus, savedBesideNote, UNSURE_SAVED } from "./exportWords";
import { addClipsTool } from "./placement";
import { exportTimelineTool, RENDER_CONTRACT_VERSION } from "./render";
import { findChip, markChipSuspect, type ChipVerdict } from "./chipTest";
import oldTable from "./__fixtures__/chooseEncoder.golden.json";
import { combinations, readTable, type Table } from "./__fixtures__/chooseEncoderTable";
import { amd, harness, nvidia, type Behaviour } from "../test/chipHarness";
import { encoderEnd, SILENT_CRASH } from "../test/chipExportKit";
import { CHIP_MAKERS, SIZE_CLASSES } from "./exportEncoder";
import { EXPORT_CHIPS } from "../api/exportVocabulary";
import { setCanvasTool } from "./ops";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

// Recorded rather than discarded: what the export reports about HOW it ended is the point of the
// tests on a recovered export below.
const reported = vi.hoisted(() => [] as Record<string, unknown>[]);
vi.mock("../api/exportEvents", () => ({
  reportExport: async (event: Record<string, unknown>) => {
    reported.push(event);
  },
}));
// The graphics chip's lookup is the test's to answer (the chip's own test has its own suites); no chip by default, so
// every other journey here runs on the processor exactly as before.
vi.mock("./chipTest", async (importOriginal) => {
  const real = await importOriginal<typeof import("./chipTest")>();
  return {
    ...real,
    findChip: vi.fn(async () => ({ chip: null, events: [] })),
    markChipSuspect: vi.fn(),
  };
});
beforeEach(() => {
  reported.length = 0;
  useAuth.setState({ profile: null });
  vi.mocked(findChip).mockReset();
  vi.mocked(findChip).mockResolvedValue({ chip: null, events: [] });
  vi.mocked(markChipSuspect).mockReset();
});

class Fs extends MemFs {
  /** A folder is there while a file lies under it, as on a disk. */
  async existsSure(p: string): Promise<boolean> {
    const at = joinPath(p);
    return [...this.files.keys()].some((file) => file === at || file.startsWith(`${at}/`));
  }
  async rename(from: string, to: string): Promise<void> {
    const v = this.files.get(joinPath(from));
    if (v === undefined) throw new Error(`ENOENT ${from}`);
    this.files.delete(joinPath(from));
    this.files.set(joinPath(to), v);
  }
  async remove(p: string): Promise<void> {
    this.files.delete(joinPath(p));
  }
  async copyFile(from: string, to: string): Promise<void> {
    const value = this.files.get(joinPath(from));
    if (value === undefined) throw new Error(`ENOENT ${from}`);
    this.files.set(joinPath(to), value);
  }
  async readBytes(p: string): Promise<Uint8Array> {
    const v = this.files.get(joinPath(p));
    if (v === undefined) throw new Error(`ENOENT ${p}`);
    return new TextEncoder().encode(String(v));
  }
  async probeMedia(p: string, headBytes: number) {
    const bytes = await this.readBytes(p);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    return {
      id12: sha256.slice(0, 12),
      sha256,
      size: bytes.length,
      head: bytes.slice(0, headBytes),
    };
  }
}

const DEST = "C:/Users/test/Downloads/proj.mp4";
/** Beside the folder the exports go to: a project folder that is gone there was deleted. */
const DIR = `${DEST.split("/Downloads/")[0]}/proj`;
const DEST_B = "C:/Users/test/Downloads/b.mp4";
const settle = () => new Promise((r) => setTimeout(r, 0));
async function flush(n = 20) {
  for (let i = 0; i < n; i++) await settle();
}

class StreamingFs extends Fs {
  async appendBytes(file: string, bytes: Uint8Array): Promise<void> {
    const key = joinPath(file);
    this.files.set(key, String(this.files.get(key) ?? "") + new TextDecoder().decode(bytes));
  }
}

async function setup(streaming = false, dir = DIR) {
  const fs = streaming ? new StreamingFs() : new Fs();
  const store = new ProjectStoreAccess(dir, fs);
  registerTestDocument(dir);
  await ensureTimeline(store);
  // Everything but ffmpeg runs under the page as before (the probes, the checks); an ffmpeg that
  // lands here ran under the page, which is what these tests forbid.
  const ran: string[] = [];
  let jobs: FakeJobs | undefined;
  const runner: CommandRunner = {
    run: async (program, args): Promise<CommandResult> => {
      ran.push(program);
      // The read of a source's picture changes (pictureChanges.ts): no video stream here, so none is followed.
      if (args.includes("%+#16")) return { code: 0, stdout: '{"streams":[]}', stderr: "" };
      if (program === "ffprobe") {
        const spec = jobs?.submitted.find((submitted) => submitted.meta.stagePath === args.at(-1));
        const plan = spec?.meta.plan as
          | {
              duration: number;
              audioExpected: boolean;
              output: { width: number; height: number; fps: number };
            }
          | undefined;
        const output = plan?.output ?? { width: 1920, height: 1080, fps: 30 };
        const duration = plan?.duration ?? 2;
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
  await addClipsTool(
    { entries: [{ media_ref: "a.mp4", timeline_in: 0, timeline_out: 60 }] },
    { store, runner },
  );
  jobs = new FakeJobs();
  jobs.delivery = localDeliveryPort(store);
  const prepare = jobs.delivery.prepare.bind(jobs.delivery);
  jobs.delivery.prepare = async (...args) => {
    const delivery = await prepare(...args);
    if (delivery.source?.kind === "copy") jobs!.queueCopy(delivery);
    return delivery;
  };
  const copy = jobs.delivery.copy.bind(jobs.delivery);
  jobs.delivery.copy = (id) => jobs!.runCopy(id, () => copy(id));
  // The process writes its output where it was told: the last argument.
  jobs.onStart = (spec) => fs.writeTextFile(spec.args[spec.args.length - 1], "a whole video");
  __setJobSupervisor(jobs);
  const base: ClientToolContext = { store, runner };
  const exportNow = async (name?: string, extra: Partial<ClientToolContext> = {}) =>
    (await exportTimelineTool(name ? { name } : {}, {
      ...agentToolContext(base, new AbortController().signal),
      ...extra,
    })) as Any;
  // A new page: its own store over the same disk, and no memory of the last page.
  const nextPage = () => ({ store: new ProjectStoreAccess(dir, fs), runner });
  return { fs, store, ran, jobs, exportNow, nextPage };
}

/** What a crash of the page does: its queue, its caches and its event listeners are gone; the app
 *  process, its jobs and the disk are not. */
function pageCrashes(jobs: FakeJobs) {
  jobs.pageDied();
  __resetExportQueue();
  __resetProjectJobs();
}

afterEach(async () => {
  await resetTestDocuments();
  await whenExportsSettle();
  __resetExportQueue();
  __resetProjectJobs();
  __resetJobSupervisor();
  useExportJob.getState().setEngine("file-sequence-v1");
});

async function ledgerStatus(fs: Fs, id: string): Promise<string | undefined> {
  const file = JSON.parse(await fs.readTextFile(`${DIR}/internals/jobs.json`)) as {
    jobs: { id: string; status: string }[];
  };
  return file.jobs.find((j) => j.id === id)?.status;
}

describe("local delivery state after asynchronous identity checks", () => {
  it.each([
    { operation: "verify", action: "cancel", terminal: "cancelled" },
    { operation: "verify", action: "fail", terminal: "failed" },
    { operation: "publish", action: "cancel", terminal: "cancelled" },
    { operation: "publish", action: "fail", terminal: "failed" },
  ] as const)(
    "$action during $operation preserves the destination and terminal state",
    async ({ operation, action, terminal }) => {
      const fs = new Fs();
      const store = new ProjectStoreAccess(DIR, fs);
      const port = localDeliveryPort(store);
      const stage = `${DEST}.partial`;
      const intent = `identity-race-${operation}-${action}`;
      await fs.writeTextFile(stage, "complete staged bytes");
      await fs.writeTextFile(DEST, "previous destination bytes");
      await port.prepare(intent, DIR, stage, DEST, { kind: "render", paths: [] });
      if (operation === "publish") await port.verify(intent);

      let entered!: () => void;
      let release!: () => void;
      const checking = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const probe = store.probeMedia.bind(store);
      vi.spyOn(store, "probeMedia").mockImplementationOnce(async (...args) => {
        const result = await probe(...args);
        entered();
        await gate;
        return result;
      });
      const pending = port[operation](intent);
      try {
        await checking;
        expect(await port[action](intent)).toBe(true);
      } finally {
        release();
      }
      await expect(pending).rejects.toThrow("export intent was cancelled or failed");
      expect((await port.list())[0].state).toBe(terminal);
      expect(await fs.readTextFile(DEST)).toBe("previous destination bytes");
      expect(await fs.readTextFile(stage)).toBe("complete staged bytes");
    },
  );
});

describe("in the app, an export runs as a job of the app process", () => {
  it("retains an opted-in engine across page loss and delivers through the existing owner", async () => {
    const t = await setup();
    useExportJob.getState().setEngine("partition-pipes-v1");
    t.jobs.onStart = (spec) =>
      t.fs.writeTextFile(String(spec.meta.stagePath), "complete streamed video");
    const submitted = await t.exportNow();
    expect(submitted.ok).toBe(true);
    await flush();
    expect(t.jobs.submitted[0].meta).toMatchObject({
      renderTransport: "partition-pipes-v1",
      plan: { transport: "partition-pipes-v1" },
    });
    useExportJob.getState().setEngine("file-sequence-v1");
    pageCrashes(t.jobs);
    t.jobs.exit(submitted.job_id, 0);
    await adoptExports({ contextFor: t.nextPage });
    await whenExportsSettle();
    expect(await t.fs.readTextFile(DEST)).toBe("complete streamed video");
    expect(await ledgerStatus(t.fs, submitted.job_id)).toBe("done");
    expect(t.jobs.submitted).toHaveLength(1);
    expect(t.ran).not.toContain("ffmpeg");
  });

  it("switches later exports back without changing an already admitted engine", async () => {
    const t = await setup();
    t.jobs.onStart = (spec) =>
      t.fs.writeTextFile(String(spec.meta.stagePath), `complete ${spec.id}`);
    useExportJob.getState().setEngine("partition-pipes-v1");
    const first = await t.exportNow();
    await flush();
    useExportJob.getState().setEngine("file-sequence-v1");
    const second = await t.exportNow("b");
    await flush();
    expect(t.jobs.submitted[0].meta.renderTransport).toBe("partition-pipes-v1");
    expect(t.jobs.submitted[1].meta.renderTransport).toBeUndefined();
    t.jobs.exit(first.job_id, 0);
    await flush();
    t.jobs.exit(second.job_id, 0);
    await whenExportsSettle();
    expect(await t.fs.readTextFile(DEST)).toBe(`complete ${first.job_id}`);
    expect(await t.fs.readTextFile(DEST_B)).toBe(`complete ${second.job_id}`);
    expect(await ledgerStatus(t.fs, first.job_id)).toBe("done");
    expect(await ledgerStatus(t.fs, second.job_id)).toBe("done");
  });

  it("refuses streaming without the native owner before replacing any destination", async () => {
    const t = await setup();
    await t.fs.writeTextFile(DEST, "existing destination");
    __setJobSupervisor(null);
    useExportJob.getState().setEngine("partition-pipes-v1");
    const result = await t.exportNow();
    expect(result.ok).toBe(false);
    expect(result.error).toContain("matching native job supervisor");
    expect(await t.fs.readTextFile(DEST)).toBe("existing destination");
    expect(t.jobs.submitted).toEqual([]);
    expect(t.ran).not.toContain("ffmpeg");
  });

  it("runs ffmpeg there, one export at a time, and delivers each in turn", async () => {
    const t = await setup();
    const a = await t.exportNow();
    const b = await t.exportNow("b");
    await flush();
    expect(t.jobs.submitted.map((s) => s.id)).toEqual([a.job_id, b.job_id]);
    expect(t.ran).not.toContain("ffmpeg");
    expect(t.jobs.view(a.job_id)?.state).toBe("running");
    expect(t.jobs.view(b.job_id)?.state).toBe("queued");
    expect(listExportRecords().map((r) => r.state)).toEqual(["running", "queued"]);
    expect(t.jobs.submitted[0].meta).toMatchObject({
      kind: "export",
      projectDir: DIR,
      destPath: DEST,
      filename: "proj.mp4",
    });

    t.jobs.exit(a.job_id, 0);
    const completed = await whenExportEnds(a.job_id);
    expect(completed?.state, completed?.error).toBe("done");
    expect(await t.fs.readTextFile(DEST)).toBe("a whole video");
    await flush();
    expect(t.jobs.view(b.job_id)?.state).toBe("running");
    t.jobs.exit(b.job_id, 0);
    expect((await whenExportEnds(b.job_id))?.state).toBe("done");
    expect(await t.fs.exists(DEST_B)).toBe(true);
    await whenExportsSettle();
    expect(t.jobs.forgotten).toEqual([a.job_id, b.job_id]);
  });

  it("tells the app process whether to print the activity marks, as the server's idle_rule switch says at that moment", async () => {
    const t = await setup();
    const marked = await t.exportNow();
    __setExportFlag("idle_rule", false);
    try {
      const plain = await t.exportNow("b");
      await flush();
      expect(t.jobs.submitted.map((s) => s.id)).toEqual([marked.job_id, plain.job_id]);
      expect(t.jobs.submitted[0].meta.activityMarks).toBe(true);
      expect(t.jobs.submitted[1].meta.activityMarks).toBe(false);
      t.jobs.exit(marked.job_id, 0);
      await whenExportEnds(marked.job_id);
      await flush();
      t.jobs.exit(plain.job_id, 0);
      await whenExportsSettle();
    } finally {
      __setExportFlag("idle_rule", true);
    }
  });

  it("is stopped by Cancel through the app process, leaving nothing behind", async () => {
    const t = await setup();
    const a = await t.exportNow();
    const b = await t.exportNow("b");
    await flush();
    expect(cancelExport(b.job_id)).toBe(true); // queued: it must never start
    expect(cancelExport(a.job_id)).toBe(true); // running: its process is killed
    expect((await whenExportEnds(a.job_id))?.state).toBe("cancelled");
    expect((await whenExportEnds(b.job_id))?.state).toBe("cancelled");
    expect(t.jobs.killed.sort()).toEqual([a.job_id, b.job_id].sort());
    expect(t.jobs.started).toEqual([a.job_id]); // the queued one never started
    expect([...t.fs.files.keys()].some((k) => k.endsWith(".partial"))).toBe(false);
    expect(await t.fs.exists(DEST)).toBe(false);
  });
});

describe("Try again, from the card, after an export the PC could not fit", () => {
  const FLOOR =
    "native render failed: render memory floor crossed: the PC has 410 MiB left and keeps 768 MiB for itself\n";
  const story = (report: Any): string[] =>
    (report.trace as Any[]).map((e) => (e.v ? `${e.e}:${e.v}` : e.e));
  const threads = (spec: { args: string[] }) => spec.args.filter((a) => a === "-threads:v").length;

  it("replays the journey: the PC ran short of memory, one click starts the same export one rung gentler, and it finishes", async () => {
    const t = await setup();
    const first = await t.exportNow();
    await flush();
    t.jobs.exit(first.job_id, -1, FLOOR);
    expect(await whenExportEnds(first.job_id)).toMatchObject({ state: "failed", canRetry: true });
    await whenExportsSettle();
    await whenExportTelemetrySettles();
    expect(reported.at(-1)).toMatchObject({ status: "failed", limit: "pc_floor" });

    await retryExport(first.job_id);
    await flush();

    // The failed row went, and a new export (new job, same project and file name) is running one rung gentler.
    expect(listExportRecords().some((r) => r.job_id === first.job_id)).toBe(false);
    expect(t.jobs.submitted).toHaveLength(2);
    const [before, after] = t.jobs.submitted;
    expect(after.id).not.toBe(before.id);
    expect(after.meta.filename).toBe(before.meta.filename);
    expect((before.meta.telemetry as Any).plan.rung).toBe(0);
    expect((after.meta.telemetry as Any).plan.rung).toBe(1);
    expect(threads(after)).toBeGreaterThan(threads(before)); // what a gentler rung is: fewer threads
    const second = listExportRecords().at(-1)!;
    expect(second).toMatchObject({ state: "running", rung: 1, canRetry: true });

    t.jobs.exit(second.job_id, 0);
    expect((await whenExportEnds(second.job_id))?.state).toBe("done");
    await whenExportsSettle();
    await whenExportTelemetrySettles();
    const report = reported.at(-1)!;
    expect(report).toMatchObject({ status: "done" });
    expect(story(report)).toEqual(expect.arrayContaining(["requested:menu", "retry:try_again"]));
    expect((report.trace as Any[]).find((e) => e.e === "retry")).toMatchObject({ n: 0, m: 1 });
    expect(await t.fs.exists(DEST)).toBe(true);
  });

  it("goes on to the gentlest rung when the gentler one fails the same way, and no further", async () => {
    const t = await setup();
    let current = await t.exportNow();
    const rungs: number[] = [];
    for (let attempt = 0; attempt < 3; attempt++) {
      await flush();
      const spec = t.jobs.submitted.at(-1)!;
      rungs.push((spec.meta.telemetry as Any).plan.rung);
      t.jobs.exit(current.job_id, -1, FLOOR);
      await whenExportEnds(current.job_id);
      await retryExport(current.job_id);
      await flush();
      current = { job_id: listExportRecords().at(-1)!.job_id };
    }
    expect(rungs).toEqual([0, 1, 2]);
    const last = t.jobs.submitted.at(-1)!;
    expect((last.meta.telemetry as Any).plan.rung).toBe(2); // the gentlest stays the gentlest
    expect((last.meta.telemetry as Any).plan.max_rung).toBe(2);
    t.jobs.exit(current.job_id, 0);
    await whenExportsSettle();
  });

  // Found by review: with thirteen or more video clips every decoder is already on one thread, so the two gentler
  // rungs are the same command. Try again must not go through a rung that changes nothing, and must say so.
  it("does not go past the rungs an export really has: with thirteen clips the gentlest is the first", async () => {
    const t = await setup();
    await addClipsTool(
      {
        entries: Array.from({ length: 12 }, (_, i) => ({
          media_ref: "a.mp4",
          timeline_in: 60 + i * 60,
          timeline_out: 120 + i * 60,
        })),
      },
      t.nextPage(),
    );
    let current = await t.exportNow();
    const rungs: number[] = [];
    for (let attempt = 0; attempt < 3; attempt++) {
      await flush();
      const spec = t.jobs.submitted.at(-1)!;
      rungs.push((spec.meta.telemetry as Any).plan.rung);
      expect((spec.meta.telemetry as Any).plan.max_rung).toBe(1);
      t.jobs.exit(current.job_id, -1, FLOOR);
      await whenExportEnds(current.job_id);
      expect(listExportRecords().find((r) => r.job_id === current.job_id)?.maxRung).toBe(1);
      await retryExport(current.job_id);
      await flush();
      current = { job_id: listExportRecords().at(-1)!.job_id };
    }
    expect(rungs).toEqual([0, 1, 1]); // the second try is gentler; the third has nothing gentler to go to
    t.jobs.exit(current.job_id, 0);
    await whenExportsSettle();
  });

  it("keeps the failed row and says why when another export already holds the file name", async () => {
    const t = await setup();
    // A name the person chose: the app picks another than a default or folder name it holds itself.
    const saveAs = async () =>
      (await exportTimelineTool(
        { output_path: DEST },
        { store: t.store, runner: t.nextPage().runner },
      )) as Any;
    const first = await saveAs();
    await flush();
    t.jobs.exit(first.job_id, -1, FLOOR);
    await whenExportEnds(first.job_id);
    const holder = await saveAs(); // the same file name, running now
    await flush();
    await retryExport(first.job_id);
    const row = listExportRecords().find((r) => r.job_id === first.job_id)!;
    expect(row).toMatchObject({ state: "failed", canRetry: true });
    expect(row.note).toMatch(/Could not start again/);
    expect(row.note).toMatch(/already queued or running/);
    expect(t.jobs.submitted).toHaveLength(2); // only the holder was ever submitted after the first
    t.jobs.exit(holder.job_id, 0);
    await whenExportsSettle();
  });

  it("starts in the project that is open now when it was closed and opened again since the export failed", async () => {
    const t = await setup();
    const first = await t.exportNow();
    await flush();
    t.jobs.exit(first.job_id, -1, FLOOR);
    await whenExportEnds(first.job_id);
    endProjectSession(DIR); // the person closed the project...
    const reopened = t.nextPage().store; // ...and opened it again: a new session, a new store
    expect(t.store.sessionLive()).toBe(false);
    expect(reopened.sessionLive()).toBe(true);

    await retryExport(first.job_id, reopened);
    await flush();

    expect(listExportRecords().some((r) => r.job_id === first.job_id)).toBe(false);
    expect(t.jobs.submitted).toHaveLength(2);
    t.jobs.exit(listExportRecords().at(-1)!.job_id, 0);
    await whenExportsSettle();
  });

  it("never replaces what is at the destination when a reopened app is asked to try an export again", async () => {
    const t = await setup();
    const dest = "C:/Users/test/Downloads/reel.mp4";
    const { runner } = t.nextPage();
    const first = (await exportTimelineTool(
      { output_path: dest },
      { store: t.store, runner },
    )) as Any;
    expect(first.ok, first.error).toBe(true);
    await flush();
    pageCrashes(t.jobs);
    t.jobs.exit(first.job_id, 1, "ffmpeg failed");
    await t.fs.writeTextFile(dest, "another app's film");
    await adoptExports({ contextFor: t.nextPage });
    expect((await whenExportEnds(first.job_id))?.state).toBe("failed");
    await whenExportsSettle();

    await retryExport(first.job_id, t.nextPage().store);
    await flush();
    const again = t.jobs.submitted.at(-1)!;
    expect(again.id).not.toBe(first.job_id);
    t.jobs.exit(again.id, 0);
    const ended = await whenExportEnds(again.id);
    expect(ended?.state, ended?.error).toBe("done");
    await whenExportsSettle();

    const beside = "C:/Users/test/Downloads/reel 2.mp4";
    expect(await t.fs.readTextFile(dest)).toBe("another app's film");
    expect(await t.fs.readTextFile(beside)).toBe("a whole video");
    // Told once it is saved, not that it "goes" beside (art-daddy/backlog#1192).
    const why = savedBesideNote("reel.mp4", "reel 2.mp4");
    expect(listExportRecords().find((row) => row.job_id === again.id)).toMatchObject({
      destPath: beside,
      note: why,
      warnings: expect.arrayContaining([why]),
    });
  });

  /** Ends an export's render and waits for what the page does with it: the row it leaves. */
  async function endsSaved(jobs: FakeJobs, id: string) {
    jobs.exit(id, 0);
    const ended = await whenExportEnds(id);
    expect(ended?.state, ended?.error).toBe("done");
    await whenExportsSettle();
    return listExportRecords().find((row) => row.job_id === id)!;
  }
  const REEL = "C:/Users/test/Downloads/reel.mp4";
  const REEL_2 = "C:/Users/test/Downloads/reel 2.mp4";

  it.each([
    { saved: "while it was queued", queued: true, taken: false },
    { saved: "while it was rendering", queued: false, taken: false },
    { saved: "under the numbered name it took", queued: false, taken: true },
  ])("a Try again replaces nothing saved at its destination $saved", async ({ queued, taken }) => {
    const t = await setup();
    const first = (await exportTimelineTool(
      { output_path: REEL },
      { store: t.store, runner: t.nextPage().runner },
    )) as Any;
    await flush();
    t.jobs.exit(first.job_id, 1, "ffmpeg failed");
    await whenExportEnds(first.job_id);
    await whenExportsSettle();
    // A file that is there already makes the Try again go beside it, as "reel 2.mp4".
    if (taken) await t.fs.writeTextFile(REEL, "there before Try again");
    const holder = queued ? await t.exportNow("holder") : null;
    await retryExport(first.job_id);
    await flush();
    const again = t.jobs.submitted.at(-1)!;
    expect(t.jobs.view(again.id)?.state).toBe(queued ? "queued" : "running");
    const asked = taken ? REEL_2 : REEL;
    await t.fs.writeTextFile(asked, "another app's film");
    if (holder) {
      t.jobs.exit(holder.job_id, 0);
      expect((await whenExportEnds(holder.job_id))?.state).toBe("done");
      await flush();
    }
    const row = await endsSaved(t.jobs, again.id);

    const beside = taken ? "C:/Users/test/Downloads/reel 2 2.mp4" : REEL_2;
    expect(await t.fs.readTextFile(asked)).toBe("another app's film");
    expect(await t.fs.readTextFile(beside)).toBe("a whole video");
    if (taken) expect(await t.fs.readTextFile(REEL)).toBe("there before Try again");
    expect(row).toMatchObject({
      destPath: beside,
      note: savedBesideNote(asked.split("/").at(-1)!, beside.split("/").at(-1)!),
    });
  });

  it("a Try again that saves nothing no longer says it goes beside the file at the name", async () => {
    const t = await setup();
    const first = (await exportTimelineTool(
      { output_path: REEL },
      { store: t.store, runner: t.nextPage().runner },
    )) as Any;
    await flush();
    t.jobs.exit(first.job_id, 1, "ffmpeg failed");
    await whenExportEnds(first.job_id);
    await whenExportsSettle();
    await t.fs.writeTextFile(REEL, "there before Try again");
    await retryExport(first.job_id);
    await flush();
    const again = t.jobs.submitted.at(-1)!;
    const rowNote = () => listExportRecords().find((row) => row.job_id === again.id)?.note;
    expect(rowNote()).toBe(besideRetryNote("reel.mp4", "reel 2.mp4"));
    t.jobs.exit(again.id, 1, "ffmpeg failed");
    expect((await whenExportEnds(again.id))?.state).toBe("failed");
    await whenExportsSettle();
    expect(rowNote()).toBeUndefined();
  });

  it("an export given a default name replaces nothing saved under it while it renders", async () => {
    const t = await setup();
    const started = await t.exportNow();
    await flush();
    await t.fs.writeTextFile(DEST, "another app's film");
    const row = await endsSaved(t.jobs, started.job_id);
    const beside = "C:/Users/test/Downloads/proj 2.mp4";
    expect(row.destPath).toBe(beside);
    expect(await t.fs.readTextFile(DEST)).toBe("another app's film");
    expect(await t.fs.readTextFile(beside)).toBe("a whole video");
  });

  it("an export taken over after a reload replaces nothing, even the file its Save As chose", async () => {
    const t = await setup();
    await t.fs.writeTextFile(REEL, "the file the person chose to replace");
    const first = (await exportTimelineTool(
      { output_path: REEL },
      { store: t.store, runner: t.nextPage().runner },
    )) as Any;
    await flush();
    pageCrashes(t.jobs);
    t.jobs.exit(first.job_id, 0);
    await t.fs.writeTextFile(REEL, "saved while no page was there");
    await adoptExports({ contextFor: t.nextPage });
    const ended = await whenExportEnds(first.job_id);
    expect(ended?.state, ended?.error).toBe("done");
    await whenExportsSettle();
    expect(await t.fs.readTextFile(REEL)).toBe("saved while no page was there");
    expect(await t.fs.readTextFile(REEL_2)).toBe("a whole video");
  });

  it("a library copy replaces nothing saved at its destination while it copies", async () => {
    const t = await setup();
    const source = "C:/source/copied.mp4";
    await t.fs.writeTextFile(source, "complete copied video");
    const original = await registerLibraryClip(
      t.store,
      await t.store.readBytes(source),
      "copied.mp4",
      "video",
      { kind: "import" },
      source,
    );
    const copy = t.fs.copyFile.bind(t.fs);
    vi.spyOn(t.fs, "copyFile").mockImplementationOnce(async (...args) => {
      await t.fs.writeTextFile(DEST, "another app's film");
      return copy(...args);
    });
    const submitted = await submitExport({
      store: t.store,
      dependencies: [source],
      destPath: DEST,
      stagePath: `${DEST}.copy.partial`,
      filename: "proj.mp4",
      copyOf: original.id,
      run: async () => {
        throw new Error("library copy must not invoke the renderer");
      },
    });
    await whenExportsSettle();
    const beside = "C:/Users/test/Downloads/proj 2.mp4";
    const row = listExportRecords().find((record) => record.job_id === submitted.job_id)!;
    expect(row, row.error).toMatchObject({ state: "done", destPath: beside });
    expect(await t.fs.readTextFile(DEST)).toBe("another app's film");
    expect(await t.fs.readTextFile(beside)).toBe("complete copied video");
  });

  it("a Save As of a free name replaces nothing saved there while it renders", async () => {
    const t = await setup();
    const first = (await exportTimelineTool(
      { output_path: REEL },
      { store: t.store, runner: t.nextPage().runner },
    )) as Any;
    await flush();
    await t.fs.writeTextFile(REEL, "another app's film");
    const row = await endsSaved(t.jobs, first.job_id);
    expect(await t.fs.readTextFile(REEL)).toBe("another app's film");
    expect(await t.fs.readTextFile(REEL_2)).toBe("a whole video");
    expect(row).toMatchObject({
      destPath: REEL_2,
      note: savedBesideNote("reel.mp4", "reel 2.mp4"),
    });
  });

  it("a fresh Save As still replaces the file that was at its destination, rewritten while it renders too", async () => {
    const t = await setup();
    await t.fs.writeTextFile(REEL, "the file the person chose to replace");
    const first = (await exportTimelineTool(
      { output_path: REEL },
      { store: t.store, runner: t.nextPage().runner },
    )) as Any;
    await flush();
    await t.fs.writeTextFile(REEL, "saved while it rendered");
    const row = await endsSaved(t.jobs, first.job_id);
    expect(row.destPath).toBe(REEL);
    expect(await t.fs.readTextFile(REEL)).toBe("a whole video");
    expect(await t.fs.exists(REEL_2)).toBe(false);
  });

  it("reports an attempt that was turned down before it began, as any refused export is", async () => {
    const t = await setup();
    const saveAs = async () =>
      (await exportTimelineTool(
        { output_path: DEST },
        { store: t.store, runner: t.nextPage().runner },
      )) as Any;
    const first = await saveAs();
    await flush();
    t.jobs.exit(first.job_id, -1, FLOOR);
    await whenExportEnds(first.job_id);
    await whenExportsSettle();
    await whenExportTelemetrySettles();
    const holder = await saveAs();
    await flush();
    reported.length = 0;
    try {
      await retryExport(first.job_id);
      await vi.waitFor(() => expect(reported).toHaveLength(1));
      expect(reported[0]).toMatchObject({ status: "blocked", operation: "render" });
      expect(String(reported[0].error)).toMatch(/already queued or running/);
    } finally {
      t.jobs.exit(holder.job_id, 0);
      await whenExportsSettle();
    }
  });
});

describe("the graphics chip, from the export tool to the card", () => {
  // What this PC has measured is global state: each journey starts from none, and leaves none behind. These journeys are the end a
  // chip failure comes to when the app does not start the export again by itself (the switch for that is off): the person's click.
  beforeEach(() => {
    __setExportConfirmationForTests(async () => "continue");
    useExportJob.setState({ calibrations: [] });
    __setExportFlag("chip_restart", false);
  });
  afterEach(() => {
    __setExportConfirmationForTests(null);
    useExportJob.setState({ calibrations: [] });
    __setExportFlag("chip_restart", true);
  });
  const amdChip = (): ChipVerdict => ({
    maker: "amd",
    adapter: { maker: "amd", device: "15bf", driver: "32.0.1" },
    sizeClass: "hd",
    ok: true,
    result: "passed",
    ssimMilli: 870,
    ms: 1800,
  });
  const story = (report: Any): string[] =>
    (report.trace as Any[]).map((e) => (e.v ? `${e.e}:${e.v}` : e.e));
  const codec = (spec: { args: string[] }) => spec.args[spec.args.lastIndexOf("-c:v") + 1];
  // Clocks differ between two runs of anything; the rest of two report bodies is compared leaf by leaf. A clock here is the time since the request and the time the run took (`t`, `elapsed_ms`,
  // `active_ms`), the longest gap between two marks (`longest_gap_s`) and the whole seconds that a step carries as its first number (`outcome`'s elapsed time, the stall and gap steps): two runs that
  // fall either side of a rounding edge of a second, or that wait a second longer on a busy PC, differ there and in nothing the export did. The other numbers of a step stay compared.
  const SECONDS_STEPS = new Set(["outcome", "stall_detected", "heartbeat_gap"]);
  const withoutClocks = (report: Any): Any => ({
    ...report,
    elapsed_ms: 0,
    active_ms: 0,
    longest_gap_s: 0,
    trace: (report.trace as Any[]).map((event) => ({
      ...event,
      t: 0,
      ...(SECONDS_STEPS.has(event.e) ? { n: 0 } : {}),
    })),
  });
  const differences = (a: Any, b: Any, path = "report"): string[] =>
    typeof a === "object" && a !== null && typeof b === "object" && b !== null
      ? [...new Set([...Object.keys(a), ...Object.keys(b)])].flatMap((key) =>
          differences(a[key], b[key], Array.isArray(a) ? `${path}[${key}]` : `${path}.${key}`),
        )
      : Object.is(a, b)
        ? []
        : [path];
  const DRIVER_ERROR =
    "native render failed: [h264_amf @ 0000028f] Error submitting video frame to the encoder\n";
  const FLOOR =
    "native render failed: render memory floor crossed: the PC has 410 MiB left and keeps 768 MiB for itself\n";

  /** A project this PC has measured to take ten minutes on the processor (a long export; the app uses a chip that passed whatever the length). */
  async function longProject() {
    const t = await setup();
    const first = await t.exportNow("first");
    await flush();
    const calibration = (t.jobs.submitted[0].meta.telemetry as Any).calibration;
    t.jobs.exit(first.job_id, 0);
    await whenExportEnds(first.job_id);
    await whenExportsSettle();
    useExportJob.getState().rememberCalibration({
      ...calibration,
      elapsedSeconds: 600,
      finalBytes: 50_000_000,
      memoryBytes: 1_000_000_000,
      temporaryBytes: 0,
    });
    reported.length = 0;
    vi.mocked(findChip).mockClear();
    return t;
  }

  it("runs a long export on the chip when the PC has one that proved itself, and tells how it was chosen", async () => {
    const t = await longProject();
    vi.mocked(findChip).mockResolvedValue({
      chip: amdChip(),
      events: [{ maker: "amd", sizeClass: "hd", result: "passed", ms: 1800, ssimMilli: 870 }],
    });
    const started = await t.exportNow("long");
    await flush();
    const spec = t.jobs.submitted.at(-1)!;
    expect(started.ok, JSON.stringify(started)).toBe(true);
    expect(codec(spec)).toBe("h264_amf");
    expect(spec.args).not.toContain("libx264");
    expect((spec.meta.telemetry as Any).calibration.encoder).toBe("chip-amd");
    expect((spec.meta.telemetry as Any).choice).toMatchObject({
      encoder: "amd",
      chip: "amd",
      reason: "chip_default",
      shown: "fast",
    });
    t.jobs.exit(started.job_id, 0);
    expect((await whenExportEnds(started.job_id))?.state).toBe("done");
    await whenExportsSettle();
    await whenExportTelemetrySettles();
    const report = reported.at(-1)!;
    expect(report).toMatchObject({
      status: "done",
      encoder: "amd",
      chip: "amd",
      mode_reason: "chip_default",
    });
    expect(story(report)).toEqual(
      expect.arrayContaining(["chip_test:passed", "mode_shown:fast", "mode_selected:fast"]),
    );
    // The chip's test is told with the maker (1: AMD, +10 for the 4K class) and how long it took.
    expect((report.trace as Any[]).find((e) => e.e === "chip_test")).toMatchObject({
      v: "passed",
      n: 1,
      m: 1800,
    });
  });

  it("keeps what the person picked: Full quality from the menu stays on the processor for a long export, and no chip is even looked up", async () => {
    const t = await longProject();
    vi.mocked(findChip).mockResolvedValue({ chip: amdChip(), events: [] });
    const started = await t.exportNow("long", { exportMode: "quality" });
    await flush();
    const spec = t.jobs.submitted.at(-1)!;
    expect(codec(spec)).toBe("libx264");
    expect(findChip).not.toHaveBeenCalled();
    t.jobs.exit(started.job_id, 0);
    await whenExportEnds(started.job_id);
    await whenExportsSettle();
    await whenExportTelemetrySettles();
    expect(reported.at(-1)).toMatchObject({ encoder: "x264", mode_reason: "person" });
    expect(story(reported.at(-1)!)).not.toContain("chip_test:passed");
  });

  it("runs on the chip for a person who picked Fast, even for an export short enough that the app would not have", async () => {
    const t = await setup(); // two seconds: well under a minute
    vi.mocked(findChip).mockResolvedValue({ chip: amdChip(), events: [] });
    const started = await t.exportNow("short", { exportMode: "fast" });
    await flush();
    expect(codec(t.jobs.submitted.at(-1)!)).toBe("h264_amf");
    t.jobs.exit(started.job_id, 0);
    await whenExportsSettle();
    await whenExportTelemetrySettles();
    expect(reported.at(-1)).toMatchObject({ encoder: "amd", mode_reason: "person" });
  });

  it("runs a short export on the chip too when the person did not choose a mode: no estimate and no minute to pass first", async () => {
    const t = await setup(); // two seconds: well under a minute, and this PC has measured nothing
    vi.mocked(findChip).mockResolvedValue({ chip: amdChip(), events: [] });
    const started = await t.exportNow("short");
    await flush();
    const spec = t.jobs.submitted.at(-1)!;
    expect(codec(spec)).toBe("h264_amf");
    expect(spec.args).not.toContain("libx264");
    expect((spec.meta.telemetry as Any).calibration.encoder).toBe("chip-amd");
    t.jobs.exit(started.job_id, 0);
    await whenExportsSettle();
    await whenExportTelemetrySettles();
    expect(reported.at(-1)).toMatchObject({
      status: "done",
      encoder: "amd",
      chip: "amd",
      mode_reason: "chip_default",
    });
    expect(story(reported.at(-1)!)).toEqual(
      expect.arrayContaining(["mode_shown:fast", "mode_selected:fast"]),
    );
  });

  it("stays on the processor for a short export when the switch for choosing the chip is off, offers the row, and keeps the person's own pick", async () => {
    __setExportFlag("chip_default", false);
    try {
      const t = await setup();
      vi.mocked(findChip).mockResolvedValue({ chip: amdChip(), events: [] });
      const started = await t.exportNow("short");
      await flush();
      expect(codec(t.jobs.submitted.at(-1)!)).toBe("libx264");
      t.jobs.exit(started.job_id, 0);
      await whenExportsSettle();
      await whenExportTelemetrySettles();
      // The chip was offered (the row was shown) but not chosen: said so.
      expect(reported.at(-1)).toMatchObject({ encoder: "x264", chip: "amd", mode_reason: "none" });
      expect(story(reported.at(-1)!)).toEqual(
        expect.arrayContaining(["mode_shown:full", "mode_selected:full"]),
      );
      const picked = await t.exportNow("picked", { exportMode: "fast" });
      await flush();
      expect(codec(t.jobs.submitted.at(-1)!)).toBe("h264_amf");
      t.jobs.exit(picked.job_id, 0);
      await whenExportsSettle();
      await whenExportTelemetrySettles();
      expect(reported.at(-1)).toMatchObject({ encoder: "amd", mode_reason: "person" });
    } finally {
      __setExportFlag("chip_default", true);
    }
  });

  // The two artifacts compared: the stored report of ONE short export (the project of setup(): two seconds, nothing measured) as the old rule made it,
  // and the real report of the same export now. "Before" is the export the old rule ran for these facts: the 0.27.0 table's row for request auto, chip amd,
  // the switch on, a short export (30 s on the processor, the chip estimated at half) is the processor with nothing to say, the Mode row on offer and
  // started on Full. The same export with the chip's switch off is that answer today, so its report is "before", and the table's row is what it is held to.
  it("changes what a short export reports in the encoder, the reason and the Mode row's steps, and in nothing else", async () => {
    const old = oldTable as Table;
    const pick = {
      request: "auto",
      chip: "amd",
      chipDefaultOn: true,
      fasterX264On: true,
      fullSeconds: 30,
      fullMeasured: false,
      fastSeconds: 15,
      durationSeconds: 7.625,
      promiseMultiple: 2,
    };
    let row = 0;
    let tableRow = -1;
    for (const input of combinations(old)) {
      if (Object.entries(pick).every(([key, value]) => (input as Any)[key] === value)) {
        tableRow = row;
        break;
      }
      row += 1;
    }
    expect(tableRow).toBeGreaterThanOrEqual(0);
    const frozen = readTable(old).answerAt(tableRow);
    expect(frozen).toEqual({
      encoder: "x264",
      reason: "none",
      showRow: true,
      defaultMode: "quality",
    });

    const reportFor = async (name: string, switchOn: boolean): Promise<Any> => {
      __setExportFlag("chip_default", switchOn);
      try {
        useExportJob.setState({ calibrations: [] });
        vi.mocked(findChip).mockResolvedValue({ chip: amdChip(), events: [] });
        const t = await setup();
        const started = await t.exportNow(name);
        await flush();
        t.jobs.exit(started.job_id, 0);
        await whenExportsSettle();
        await whenExportTelemetrySettles();
        return structuredClone(reported.at(-1)!);
      } finally {
        __setExportFlag("chip_default", true);
      }
    };
    const before = await reportFor("short", false);
    const after = await reportFor("short", true);
    expect(before).toMatchObject({ encoder: frozen.encoder, mode_reason: frozen.reason });
    expect(after).toMatchObject({ encoder: "amd", mode_reason: "chip_default" });
    expect(before.chip).toBe("amd");
    expect(after.chip).toBe("amd");
    const at = (report: Any, name: string) =>
      (report.trace as Any[]).findIndex((event) => event.e === name);
    expect(story(before)).toEqual(
      expect.arrayContaining(["mode_shown:full", "mode_selected:full"]),
    );
    expect(story(after)).toEqual(expect.arrayContaining(["mode_shown:fast", "mode_selected:fast"]));
    expect(at(before, "mode_shown")).toBeGreaterThanOrEqual(0);
    // `mode_selected` carries the estimate of the encoder that was selected: the processor's before, the chip's (the smaller) now.
    const selected = at(before, "mode_selected");
    expect(at(after, "mode_selected")).toBe(selected);
    expect(after.trace[selected].n).toBeLessThan(before.trace[selected].n);
    expect(differences(withoutClocks(before), withoutClocks(after)).sort()).toEqual(
      [
        "report.encoder",
        "report.mode_reason",
        `report.trace[${at(before, "mode_shown")}].v`,
        `report.trace[${selected}].v`,
        `report.trace[${selected}].n`,
      ].sort(),
    );
  });

  // The two artifacts compared: the report of an export whose chip test failed in the plain way, and the report of the same export whose
  // chip test failed with the maker's own refusal of the driver. Everything the new word adds to what the server receives is that one word.
  it("tells why the chip test failed: a refused driver and a plain failure make two reports that differ in the word of one step, and nowhere else", async () => {
    const actual = await vi.importActual<typeof import("./chipTest")>("./chipTest");
    __setExportFlag("chip_nvidia", true);
    const reportFor = async (name: string, chipStderr: string): Promise<Any> => {
      actual.__resetChipTests();
      useExportJob.setState({ calibrations: [] });
      const pc = harness([nvidia], { chipStderr });
      vi.mocked(findChip).mockImplementation((size, options) =>
        actual.findChip(size, options, pc.deps),
      );
      const t = await setup();
      const started = await t.exportNow(name);
      await flush();
      expect(codec(t.jobs.submitted.at(-1)!), "no chip passed: the processor encodes").toBe(
        "libx264",
      );
      t.jobs.exit(started.job_id, 0);
      await whenExportsSettle();
      await whenExportTelemetrySettles();
      return structuredClone(reported.at(-1)!);
    };
    const plain = await reportFor("plain", "Error while opening encoder");
    const refused = await reportFor(
      "refused",
      [
        "[h264_nvenc @ 000001e3b9d6c0c0] Driver does not support the required nvenc API version. Required: 13.1 Found: 12.1",
        "[h264_nvenc @ 000001e3b9d6c0c0] The minimum required Nvidia driver for nvenc is 610.00 or newer",
        "[vost#0:0/h264_nvenc @ 000001e3b9d5f100] Error while opening encoder - maybe incorrect parameters such as bit_rate, rate, width or height.",
      ].join("\n"),
    );
    const step = (report: Any) => (report.trace as Any[]).findIndex((e) => e.e === "chip_test");
    expect(step(plain)).toBeGreaterThanOrEqual(0);
    expect(plain.trace[step(plain)]).toMatchObject({ v: "encode_failed", n: 2 });
    expect(refused.trace[step(refused)]).toMatchObject({ v: "driver_too_old", n: 2 });
    expect(differences(withoutClocks(plain), withoutClocks(refused))).toEqual([
      `report.trace[${step(plain)}].v`,
    ]);
    // The number of the step is the maker, plus ten for the 4K class at 30 frames a second and twenty for the one at 60.
    expect([
      makerCode("nvidia", "hd"),
      makerCode("nvidia", "uhd"),
      makerCode("nvidia", "uhd60"),
    ]).toEqual([2, 12, 22]);
  });

  // The number is what the server is told of a chip test: the maker and the class in one whole number. Written out, so that a class
  // added later without a number of its own, or a number two classes share, is a failure here and not a report nobody can read.
  // A maker the server's list does not name yet (a Mac's chip) is told by its class alone: the server learns a fact before an app sends it.
  it("numbers every test by maker and class: 1 to 3 at 1080p, 11 to 13 at 4K, 21 to 23 at 4K 60, no two the same, and a maker the server does not list yet by its class alone", () => {
    const numbers = Object.fromEntries(
      CHIP_MAKERS.flatMap((maker) =>
        SIZE_CLASSES.map((sizeClass) => [`${maker}/${sizeClass}`, makerCode(maker, sizeClass)]),
      ),
    );
    expect(numbers).toEqual({
      "amd/hd": 1,
      "amd/uhd": 11,
      "amd/uhd60": 21,
      "nvidia/hd": 2,
      "nvidia/uhd": 12,
      "nvidia/uhd60": 22,
      "intel/hd": 3,
      "intel/uhd": 13,
      "intel/uhd60": 23,
      "apple/hd": 0,
      "apple/uhd": 10,
      "apple/uhd60": 20,
    });
    expect(new Set(Object.values(numbers)).size).toBe(Object.values(numbers).length);
  });

  // The same rule walked over every maker and class against the server's own list (api/exportVocabulary.ts), so it holds the day the
  // table above is rewritten: the ones digit names a maker exactly when the server lists that maker.
  it("names a chip's maker in the trace only when the server's list names it", () => {
    for (const maker of CHIP_MAKERS)
      for (const sizeClass of SIZE_CLASSES)
        expect(
          makerCode(maker, sizeClass) % 10 !== 0,
          `${maker}/${sizeClass} names its maker only when the server lists it`,
        ).toBe((EXPORT_CHIPS as readonly string[]).includes(maker));
  });

  // A 3840 by 2160 project at 60 frames a second, through the real lookup, the real choice and the real command: the chip is used
  // where it passed the test of that class, and the processor where it did not. The PC's only chip is scripted by `behaviour`.
  async function exportUhd60(behaviour: Behaviour) {
    const actual = await vi.importActual<typeof import("./chipTest")>("./chipTest");
    actual.__resetChipTests();
    useExportJob.setState({ calibrations: [] });
    const pc = harness([amd], behaviour);
    vi.mocked(findChip).mockImplementation((size, options) =>
      actual.findChip(size, options, pc.deps),
    );
    const t = await setup();
    const set = await setCanvasTool(
      { width: 3840, height: 2160, fps: 60 },
      { store: t.store, runner: t.nextPage().runner },
    );
    if (set.ok === false) throw new Error(`the canvas was not set: ${JSON.stringify(set)}`);
    const started = await t.exportNow("uhd60");
    await flush();
    const spec = t.jobs.submitted.at(-1)!;
    t.jobs.exit(started.job_id, 0);
    await whenExportsSettle();
    await whenExportTelemetrySettles();
    const tested = (report: Any) =>
      (report.trace as Any[]).filter((e) => e.e === "chip_test").map((e) => [e.v, e.n]);
    return { spec, pc, report: structuredClone(reported.at(-1)!) as Any, tested };
  }

  it("exports a 3840 by 2160 project at 60 frames a second on the chip that passed the test of that class, and the report says which tests were made", async () => {
    const { spec, pc, report, tested } = await exportUhd60({});
    // The project really was 4K at 60: the plan the app process was handed says so.
    expect((spec.meta.plan as Any).output).toMatchObject({ width: 3840, height: 2160, fps: 60 });
    expect(codec(spec)).toBe("h264_amf");
    expect(report).toMatchObject({ status: "done", encoder: "amd", chip: "amd" });
    // The 1080p test and the 4K 60 test, in that order, each with its own number; the 4K 30 test was not made.
    expect(tested(report)).toEqual([
      ["passed", 1],
      ["passed", 21],
    ]);
    const sources = pc.calls.map((call) => call.args.join(" "));
    expect(sources.some((line) => line.includes("size=3840x2160:rate=60"))).toBe(true);
    expect(sources.some((line) => line.includes("size=3840x2160:rate=30"))).toBe(false);
  });

  it("exports the same project on the processor when the chip passed 1080p and 4K at 30 but not 4K at 60, and says the 4K 60 test failed", async () => {
    // 4K at 30 is 249 million pixels a second and 4K at 60 is 498 million: this chip stops between them.
    const { spec, report, tested } = await exportUhd60({ failsAbovePixelRate: 300_000_000 });
    expect((spec.meta.plan as Any).output).toMatchObject({ width: 3840, height: 2160, fps: 60 });
    expect(codec(spec)).toBe("libx264");
    expect(report).toMatchObject({ status: "done", encoder: "x264" });
    expect(report.chip).toBeUndefined();
    expect(tested(report)).toEqual([
      ["passed", 1],
      ["encode_failed", 21],
    ]);
  });

  it("replays the journey: the chip fails in the middle, the card says so, one click runs the same export on the processor, and the chip is set aside", async () => {
    const t = await longProject();
    const chip = amdChip();
    vi.mocked(findChip).mockResolvedValue({ chip, events: [] });
    const started = await t.exportNow("long");
    await flush();
    expect(codec(t.jobs.submitted.at(-1)!)).toBe("h264_amf");
    t.jobs.exit(started.job_id, -1, DRIVER_ERROR);
    expect(await whenExportEnds(started.job_id)).toMatchObject({
      state: "failed",
      canRetry: true,
      chipFailed: true,
    });
    await whenExportsSettle();
    await whenExportTelemetrySettles();
    expect(markChipSuspect).toHaveBeenCalledTimes(1);
    expect(vi.mocked(markChipSuspect).mock.calls[0][0]).toEqual(chip.adapter);
    expect(reported.at(-1)).toMatchObject({ status: "failed", encoder: "amd", chip: "amd" });
    expect(story(reported.at(-1)!)).toEqual(expect.arrayContaining(["chip_failed:chip"]));
    expect((reported.at(-1)!.trace as Any[]).find((e) => e.e === "chip_failed")).toMatchObject({
      n: 1,
    });

    // The lookup still says the chip is fine: Try again must not depend on it.
    await retryExport(started.job_id);
    await flush();
    const retried = t.jobs.submitted.at(-1)!;
    expect(codec(retried)).toBe("libx264");
    expect((retried.meta.telemetry as Any).choice).toMatchObject({ encoder: "x264" });
    expect((retried.meta.telemetry as Any).plan.rung).toBe(0);
    const second = listExportRecords().at(-1)!;
    expect(second).toMatchObject({ state: "running", canRetry: true });
    t.jobs.exit(second.job_id, 0);
    expect((await whenExportEnds(second.job_id))?.state).toBe("done");
    await whenExportsSettle();
    await whenExportTelemetrySettles();
    expect(reported.at(-1)).toMatchObject({ status: "done", encoder: "x264" });
    expect(story(reported.at(-1)!)).toEqual(expect.arrayContaining(["retry:try_again"]));
    expect(await t.fs.exists("C:/Users/test/Downloads/long.mp4")).toBe(true);
  });

  describe("a Mac's own chip (art-daddy/backlog#597)", () => {
    const appleChip = (): ChipVerdict => ({
      maker: "apple",
      adapter: { maker: "apple", device: "1b588bb3", driver: "15.7.3" },
      sizeClass: "hd",
      ok: true,
      result: "passed",
      ssimMilli: 905,
      ms: 1400,
    });
    // VideoToolbox's own words when the Mac cannot give it the encoder (read from a GitHub Intel Mac runner, which has none).
    const NO_SESSION =
      "native render failed: [h264_videotoolbox @ 0x7fee3df0b640] Cannot create compression session: -12908\n";

    it("runs a long export on the Mac's encoder, and its report leaves out the encoder, chip and maker the server does not list yet", async () => {
      const t = await longProject();
      vi.mocked(findChip).mockResolvedValue({
        chip: appleChip(),
        events: [{ maker: "apple", sizeClass: "hd", result: "passed", ms: 1400, ssimMilli: 905 }],
      });
      const started = await t.exportNow("long");
      await flush();
      const spec = t.jobs.submitted.at(-1)!;
      expect(started.ok, JSON.stringify(started)).toBe(true);
      expect(codec(spec)).toBe("h264_videotoolbox");
      expect(spec.args).not.toContain("libx264");
      // The media engine or nothing: a Mac without it fails, and Try again uses the processor (the next journey).
      expect(spec.args).not.toContain("-allow_sw");
      expect((spec.meta.telemetry as Any).calibration.encoder).toBe("chip-apple");
      expect((spec.meta.telemetry as Any).choice).toMatchObject({
        encoder: "apple",
        chip: "apple",
        reason: "chip_default",
        shown: "fast",
      });
      t.jobs.exit(started.job_id, 0);
      expect((await whenExportEnds(started.job_id))?.state).toBe("done");
      await whenExportsSettle();
      await whenExportTelemetrySettles();
      const report = reported.at(-1)!;
      expect(report).toMatchObject({ status: "done", mode_reason: "chip_default" });
      // The server's list of encoders and chips has no Mac yet, and a value outside it is dropped on the way; the report
      // leaves the two out itself, so what it sends is what is kept. The chip test's step says its result, class and time
      // but no maker (0), the same rule: the server and both privacy texts name a maker before an app sends it.
      expect(report).not.toHaveProperty("encoder");
      expect(report).not.toHaveProperty("chip");
      expect((report.trace as Any[]).find((e) => e.e === "chip_test")).toMatchObject({
        v: "passed",
        n: 0,
        m: 1400,
      });
    });

    it("replays the journey: the encoder cannot start, the chip is set aside, and one click runs the same export on the processor", async () => {
      const t = await longProject();
      const chip = appleChip();
      vi.mocked(findChip).mockResolvedValue({ chip, events: [] });
      const started = await t.exportNow("long");
      await flush();
      expect(codec(t.jobs.submitted.at(-1)!)).toBe("h264_videotoolbox");
      t.jobs.exit(started.job_id, -1, NO_SESSION);
      expect(await whenExportEnds(started.job_id)).toMatchObject({
        state: "failed",
        canRetry: true,
        chipFailed: true,
      });
      await whenExportsSettle();
      await whenExportTelemetrySettles();
      expect(markChipSuspect).toHaveBeenCalledTimes(1);
      expect(vi.mocked(markChipSuspect).mock.calls[0][0]).toEqual(chip.adapter);
      expect(reported.at(-1)).toMatchObject({ status: "failed" });
      expect(reported.at(-1)).not.toHaveProperty("encoder");
      expect(story(reported.at(-1)!)).toEqual(expect.arrayContaining(["chip_failed:chip"]));
      expect((reported.at(-1)!.trace as Any[]).find((e) => e.e === "chip_failed")).toMatchObject({
        n: 0,
      });

      await retryExport(started.job_id);
      await flush();
      expect(codec(t.jobs.submitted.at(-1)!)).toBe("libx264");
      const second = listExportRecords().at(-1)!;
      t.jobs.exit(second.job_id, 0);
      expect((await whenExportEnds(second.job_id))?.state).toBe("done");
      await whenExportsSettle();
      await whenExportTelemetrySettles();
      expect(reported.at(-1)).toMatchObject({ status: "done", encoder: "x264" });
      expect(await t.fs.exists("C:/Users/test/Downloads/long.mp4")).toBe(true);
    });

    // Review 187 (B2): the Mac's encoder can die printing nothing. What the run then reports names no encoder (the one worker's
    // exit, or on the streamed engine a part whose pipe found the encoder gone): the app process's own word on how the encoder
    // ended is what tells the chip's failure from any other. These are the journeys the person sees when the app does not start
    // the export again by itself (this block's switch is off): the card's one click, on the processor.
    it.each([
      ["in one pass", "file-sequence-v1", SILENT_CRASH["file-sequence-v1"]],
      ["on the streamed engine", "partition-pipes-v1", SILENT_CRASH["partition-pipes-v1"]],
      [
        "on the streamed engine, where it ended with an error before anything else was stopped",
        "partition-pipes-v1",
        encoderEnd("failed", true, "exit 187") +
          "native streaming render failed: producer 3 failed: The pipe is being closed. (os error 232)\n",
      ],
    ] as const)(
      "sets the chip aside when its encoder dies printing nothing %s, and one click runs the same export on the processor",
      async (_where, engine, stderr) => {
        const t = await longProject();
        // The process writes its file where the export's stage is, on either engine.
        t.jobs.onStart = (spec) => t.fs.writeTextFile(String(spec.meta.stagePath), "a whole video");
        useExportJob.getState().setEngine(engine);
        const chip = appleChip();
        vi.mocked(findChip).mockResolvedValue({ chip, events: [] });
        const started = await t.exportNow("long");
        await flush();
        expect((t.jobs.submitted.at(-1)!.meta.telemetry as Any).choice.encoder).toBe("apple");
        t.jobs.exit(started.job_id, -1, stderr);
        expect(await whenExportEnds(started.job_id)).toMatchObject({
          state: "failed",
          canRetry: true,
          chipFailed: true,
        });
        await whenExportsSettle();
        await whenExportTelemetrySettles();
        expect(markChipSuspect).toHaveBeenCalledTimes(1);
        expect(vi.mocked(markChipSuspect).mock.calls[0][0]).toEqual(chip.adapter);
        expect(story(reported.at(-1)!)).toEqual(expect.arrayContaining(["chip_failed:chip"]));

        // The lookup still says the chip is fine (a cached pass): Try again must not choose it again.
        await retryExport(started.job_id);
        await flush();
        const again = t.jobs.submitted.at(-1)!;
        expect((again.meta.telemetry as Any).choice).toMatchObject({ encoder: "x264" });
        expect(JSON.stringify([again.args, again.steps ?? []])).not.toContain("h264_videotoolbox");
        const second = listExportRecords().at(-1)!;
        t.jobs.exit(second.job_id, 0);
        expect((await whenExportEnds(second.job_id))?.state).toBe("done");
        await whenExportsSettle();
        expect(await t.fs.exists("C:/Users/test/Downloads/long.mp4")).toBe(true);
      },
    );

    it("reads the encoder's own words wherever they are in what the app process kept, not only in the excerpt a failure carries", async () => {
      const t = await longProject();
      const chip = appleChip();
      vi.mocked(findChip).mockResolvedValue({ chip, events: [] });
      const started = await t.exportNow("long");
      await flush();
      // A run whose sources warned a lot before and after the encoder's own error: the failure's words keep the start and the end.
      const warnings = (n: number) =>
        Array.from(
          { length: n },
          (_, i) => `[mov,mp4,m4a @ 0x61] stream 0, packet ${i}: non-monotonic DTS\n`,
        ).join("");
      const stderr =
        warnings(40) +
        "[h264_videotoolbox @ 0x7fee3df0b640] Error encoding frame: -12902\n" +
        warnings(40) +
        encoderEnd("failed", true, "exit 1") +
        "native render failed: worker exited with exit status: 1\n";
      t.jobs.exit(started.job_id, -1, stderr);
      const failed = await whenExportEnds(started.job_id);
      expect(failed?.error, "the excerpt leaves the encoder's line out").not.toMatch(
        /videotoolbox/i,
      );
      expect(failed).toMatchObject({ state: "failed", chipFailed: true });
      await whenExportsSettle();
      expect(markChipSuspect).toHaveBeenCalledTimes(1);
    });

    it.each([
      [
        "a part that failed first, the encoder stopped for it",
        encoderEnd("stopped", true, "signal 9") +
          "native streaming render failed: producer 2 failed: worker exited with exit status: 1\n",
      ],
      [
        "an earlier line a worker printed that looks like the app process's own (the app process's last word is what counts)",
        "[mov,mp4,m4a @ 0x61] could not find codec parameters: " +
          encoderEnd("faulted") +
          encoderEnd("stopped", true, "signal 9") +
          "native streaming render failed: producer 2 failed: worker exited with exit status: 1\n",
      ],
    ])("does not blame the chip for %s", async (_name, stderr) => {
      const t = await longProject();
      useExportJob.getState().setEngine("partition-pipes-v1");
      vi.mocked(findChip).mockResolvedValue({ chip: appleChip(), events: [] });
      const started = await t.exportNow("long");
      await flush();
      t.jobs.exit(started.job_id, -1, stderr);
      const failed = await whenExportEnds(started.job_id);
      expect(failed?.state).toBe("failed");
      expect(failed?.chipFailed).toBeUndefined();
      await whenExportsSettle();
      await whenExportTelemetrySettles();
      expect(markChipSuspect).not.toHaveBeenCalled();
      expect(story(reported.at(-1)!)).not.toContain("chip_failed:chip");
    });
  });

  // Found by review: any "the render failed" used to be the chip's fault. A broken source file fails an export the same way on
  // any encoder, and the person is better served by the real reason than by a chip set aside for a day for nothing.
  it.each([
    [
      "a broken source file",
      "native render failed: ffmpeg: Invalid data found when processing input\n",
    ],
    [
      "a filter graph that cannot be made",
      "native render failed: ffmpeg: Error initializing filters\n",
    ],
  ])(
    "does not blame the chip for %s: an error that never names the chip's encoder",
    async (_name, error) => {
      const t = await longProject();
      vi.mocked(findChip).mockResolvedValue({ chip: amdChip(), events: [] });
      const started = await t.exportNow("long");
      await flush();
      t.jobs.exit(started.job_id, -1, error);
      const failed = await whenExportEnds(started.job_id);
      expect(failed?.state).toBe("failed");
      expect(failed?.chipFailed).toBeUndefined();
      await whenExportsSettle();
      await whenExportTelemetrySettles();
      expect(markChipSuspect).not.toHaveBeenCalled();
      expect(story(reported.at(-1)!)).not.toContain("chip_failed:chip");
    },
  );

  it.each([
    [
      "the encoder's own words",
      "native render failed: [h264_nvenc @ 000001] OpenEncodeSessionEx failed: unsupported device (2)\n",
    ],
    ["a chip's driver", "native render failed: Error creating a MFX session: -9 (qsv)\n"],
  ])("blames the chip when the failure names it: %s", async (_name, error) => {
    const t = await longProject();
    vi.mocked(findChip).mockResolvedValue({ chip: amdChip(), events: [] });
    const started = await t.exportNow("long");
    await flush();
    t.jobs.exit(started.job_id, -1, error);
    expect((await whenExportEnds(started.job_id))?.chipFailed).toBe(true);
    await whenExportsSettle();
    expect(markChipSuspect).toHaveBeenCalledTimes(1);
  });

  it("does not blame the chip for a failure that is not its own: a full disk or a PC short of memory", async () => {
    const t = await longProject();
    vi.mocked(findChip).mockResolvedValue({ chip: amdChip(), events: [] });
    const started = await t.exportNow("long");
    await flush();
    t.jobs.exit(started.job_id, -1, FLOOR);
    const failed = await whenExportEnds(started.job_id);
    expect(failed?.state).toBe("failed");
    expect(failed?.chipFailed).toBeUndefined();
    await whenExportsSettle();
    await whenExportTelemetrySettles();
    expect(markChipSuspect).not.toHaveBeenCalled();
    expect(story(reported.at(-1)!)).not.toContain("chip_failed:chip");
    // Try again is the memory kind: the same chip, one rung gentler.
    await retryExport(started.job_id);
    await flush();
    expect(codec(t.jobs.submitted.at(-1)!)).toBe("h264_amf");
    expect((t.jobs.submitted.at(-1)!.meta.telemetry as Any).plan.rung).toBeGreaterThan(0);
    t.jobs.exit(listExportRecords().at(-1)!.job_id, 0);
    await whenExportsSettle();
  });

  it("never lets the chip run an export it is not proven for any more when the command is captured", async () => {
    const t = await longProject();
    // Proven when the choice is made; set aside by the time the command is handed over.
    vi.mocked(findChip).mockImplementation(async (_sizeClass, options) =>
      options.allowRun ? { chip: amdChip(), events: [] } : { chip: null, events: [] },
    );
    const started = await t.exportNow("long");
    await flush();
    const spec = t.jobs.submitted.at(-1)!;
    expect(codec(spec)).toBe("libx264");
    expect(spec.args).not.toContain("h264_amf");
    expect((spec.meta.telemetry as Any).choice).toMatchObject({ encoder: "x264", chip: "amd" });
    expect((spec.meta.telemetry as Any).calibration.encoder).toBe("x264-crf");
    t.jobs.exit(started.job_id, 0);
    await whenExportsSettle();
  });
});

describe("an export outlives a crash of the page", () => {
  it("keeps the recovered export while the reopened project copies a file", async () => {
    const t = await setup(true);
    const submitted = await t.exportNow();
    await flush();
    pageCrashes(t.jobs);
    await resetTestDocuments();
    const recovered = t.nextPage();
    let letExportFinish!: () => void;
    let letCopyFinish!: () => void;
    const exportWait = new Promise<void>((r) => (letExportFinish = r));
    const copyWait = new Promise<void>((r) => (letCopyFinish = r));
    let exportHashing = false;
    let checkingCopyDestination = false;
    const probe = recovered.store.probeMedia.bind(recovered.store);
    const hashSpy = vi.spyOn(recovered.store, "probeMedia").mockImplementation(async (...args) => {
      if (args[0] === DEST && args[1] === 0) {
        exportHashing = true;
        await exportWait;
      }
      return probe(...args);
    });
    const incoming = `${DIR}/library/.incoming-take`;
    let copying: ReturnType<typeof registerLibraryClip> | undefined;
    let recoveredRef: string | undefined;
    try {
      // The recovered export links its file under the lock a project without an open document takes...
      t.jobs.exit(submitted.job_id, 0);
      expect(await adoptExports({ contextFor: () => recovered })).toBe(1);
      await vi.waitFor(() => expect(exportHashing).toBe(true));
      // ...while the project opens again and a copy into it waits on its destination in the document's gate.
      registerTestDocument(DIR);
      const editor = t.nextPage().store;
      await t.fs.writeTextFile(incoming, "new take");
      const stage = await stageByPath(editor, incoming, true);
      const copyDest = `${DIR}/library/media_${stage.id12}.mp4`;
      const exists = editor.exists.bind(editor);
      vi.spyOn(editor, "exists").mockImplementation(async (path) => {
        if (path === copyDest) {
          checkingCopyDestination = true;
          await copyWait;
        }
        return exists(path);
      });
      copying = registerLibraryClip(editor, stage, "take.mp4", "video");
      await vi.waitFor(() => expect(checkingCopyDestination).toBe(true));
      letExportFinish();
      await vi.waitFor(async () =>
        expect((await editor.listClips()).some((row) => row.path === DEST)).toBe(true),
      );
      await whenExportsSettle();
      recoveredRef = listExportRecords().find((row) => row.job_id === submitted.job_id)?.mediaRef;
      expect(recoveredRef).toMatch(/^media_/);
      expect(await editor.resolveMediaRef(recoveredRef!)).toBe(DEST);
      expect(await t.fs.readTextFile(DEST)).toBe("a whole video");
    } finally {
      letExportFinish();
      letCopyFinish();
      await copying;
      hashSpy.mockRestore();
    }
    // The copy's row joins the export's: the export is still in the library, and its reference still finds the file.
    const imported = (await copying)!;
    const rows = await t.store.listClips();
    expect(await t.fs.readTextFile(joinPath(DIR, imported.path))).toBe("new take");
    expect({
      catalog: rows.map((row) => row.path).sort(),
      recoveredMedia: await t.store.resolveMediaRef(recoveredRef!),
    }).toEqual({ catalog: [DEST, imported.path].sort(), recoveredMedia: DEST });
  });

  /** A recovered export's catalog write that could not replace library.json (another handle denied it) goes to the
   *  file in place, which empties it before it fills it, while a copy into the reopened project reads the catalog for
   *  its row. With `writerGoesOn`, the in-place write finishes once a read has found the file empty; without it, it
   *  stays cut short until `finishDirectWrite`, past every wait of the copy's read. The schedule is review-r2's of the
   *  0.32.2 resolution (F2), where the in-place write went on only once the copy set the catalog aside or wrote its
   *  own, so a copy that waits for the write to finish never saw it finish. */
  async function copyDuringInPlaceCatalogWrite(writerGoesOn: boolean, stablePrefix = false) {
    const t = await setup(true);
    const catalog = `${DIR}/internals/library.json`;
    const priorSpool = `${DIR}/library/.incoming-kept`;
    await t.fs.writeTextFile(priorSpool, "earlier take");
    const keptStage = await stageByPath(t.store, priorSpool, true);
    const kept = await registerLibraryClip(t.store, keptStage, "kept.mp4", "video");
    const keptAbs = joinPath(DIR, kept.path);
    const submitted = await t.exportNow();
    await flush();
    pageCrashes(t.jobs);
    await resetTestDocuments();
    const recovered = t.nextPage();
    let letExportFinish!: () => void;
    let letCopyFinish!: () => void;
    let finishDirectWrite!: () => void;
    let directWriteFinished!: () => void;
    const holdExport = new Promise<void>((r) => (letExportFinish = r));
    const holdCopy = new Promise<void>((r) => (letCopyFinish = r));
    const holdDirectWrite = new Promise<void>((r) => (finishDirectWrite = r));
    const directWriteDone = new Promise<void>((r) => (directWriteFinished = r));
    let exportHashing = false;
    let copyWaiting = false;
    let replaceFailed = false;
    let truncated = false;
    const probe = recovered.store.probeMedia.bind(recovered.store);
    const hashSpy = vi.spyOn(recovered.store, "probeMedia").mockImplementation(async (...args) => {
      if (args[0] === DEST && args[1] === 0) {
        exportHashing = true;
        await holdExport;
      }
      return probe(...args);
    });
    const rename = t.fs.rename.bind(t.fs);
    const renameSpy = vi.spyOn(t.fs, "rename").mockImplementation(async (from, to) => {
      if (to === catalog && !replaceFailed && t.fs.files.get(from)?.includes(DEST)) {
        replaceFailed = true;
        throw new Error("EBUSY: another handle denied replacement of library.json");
      }
      if (from === catalog && truncated) {
        finishDirectWrite();
        await directWriteDone;
      }
      if (stablePrefix && (from === catalog || to === catalog)) {
        throw new Error("EBUSY: a handle permits read and write, but not deletion or replacement");
      }
      await rename(from, to);
    });
    const write = t.fs.writeTextFile.bind(t.fs);
    const writeSpy = vi.spyOn(t.fs, "writeTextFile").mockImplementation(async (path, contents) => {
      if (path === catalog && replaceFailed && !truncated && contents.includes(DEST)) {
        await write(path, stablePrefix ? contents.slice(0, 16) : "");
        truncated = true;
        await holdDirectWrite;
        await write(path, contents);
        directWriteFinished();
        return;
      }
      if (path.startsWith(`${DIR}/internals/library.tmp-`) && contents.includes('"take.mp4"')) {
        finishDirectWrite();
        await directWriteDone;
      }
      await write(path, contents);
    });
    const read = t.fs.readTextFile.bind(t.fs);
    const readSpy = vi.spyOn(t.fs, "readTextFile").mockImplementation(async (path) => {
      const text = await read(path);
      if (writerGoesOn && path === catalog && truncated) finishDirectWrite();
      return text;
    });
    let copying: ReturnType<typeof registerLibraryClip> | undefined;
    const done = async () => {
      letExportFinish();
      letCopyFinish();
      finishDirectWrite();
      await copying?.catch(() => undefined);
      await whenExportsSettle();
      for (const spy of [hashSpy, renameSpy, writeSpy, readSpy]) spy.mockRestore();
    };
    try {
      t.jobs.exit(submitted.job_id, 0);
      expect(await adoptExports({ contextFor: () => recovered })).toBe(1);
      await vi.waitFor(() => expect(exportHashing).toBe(true));
      registerTestDocument(DIR);
      const editor = t.nextPage().store;
      if (stablePrefix) {
        const editorRead = editor.readText.bind(editor);
        let busy = true;
        vi.spyOn(editor, "readText").mockImplementation(async (path) => {
          if (path === catalog && busy) {
            busy = false;
            throw new Error("EBUSY: a sharing violation on the first catalog read");
          }
          return editorRead(path);
        });
      }
      const incoming = `${DIR}/library/.incoming-take`;
      await t.fs.writeTextFile(incoming, "new take");
      const stage = await stageByPath(editor, incoming, true);
      const copyDest = `${DIR}/library/media_${stage.id12}.mp4`;
      const exists = editor.exists.bind(editor);
      vi.spyOn(editor, "exists").mockImplementation(async (path) => {
        if (path === copyDest) {
          copyWaiting = true;
          await holdCopy;
        }
        return exists(path);
      });
      copying = registerLibraryClip(editor, stage, "take.mp4", "video");
      let copyRefused = false;
      copying.catch(() => {
        copyRefused = true;
      });
      await vi.waitFor(() => expect(copyWaiting || copyRefused).toBe(true));
      letExportFinish();
      await vi.waitFor(() => expect(truncated).toBe(true));
      if (copyRefused) finishDirectWrite();
      letCopyFinish();
      return {
        t,
        editor,
        kept,
        keptAbs,
        copyDest,
        copying,
        finishDirectWrite,
        /** Every copy of the catalog set aside as damaged. */
        setAside: () => [...t.fs.files.keys()].filter((k) => k.startsWith(`${catalog}.corrupt-`)),
        done,
      };
    } catch (e) {
      await done();
      throw e;
    }
  }

  it("keeps earlier media when a copy reads the catalog while a recovered export writes it in place", async () => {
    const race = await copyDuringInPlaceCatalogWrite(true);
    try {
      const imported = await race.copying;
      await whenExportsSettle();
      expect({
        catalog: (await race.t.store.listClips()).map((row) => row.path).sort(),
        earlierRef: await race.editor.resolveMediaRef(race.kept.id),
        earlierBytes: await race.t.fs.readTextFile(race.keptAbs),
        copiedRef: await race.editor.resolveMediaRef(imported.id),
        setAside: race.setAside(),
      }).toEqual({
        catalog: [race.kept.path, DEST, imported.path].sort(),
        earlierRef: race.keptAbs,
        earlierBytes: "earlier take",
        copiedRef: race.copyDest,
        setAside: [],
      });
    } finally {
      await race.done();
    }
  });

  it("refuses a copy while a recovered export's in-place catalog write stays cut short, and keeps every row", async () => {
    const race = await copyDuringInPlaceCatalogWrite(false);
    try {
      await expect(race.copying).rejects.toMatchObject({ code: "library_unreadable" });
      race.finishDirectWrite();
      await whenExportsSettle();
      expect({
        catalog: (await race.t.store.listClips()).map((row) => row.path).sort(),
        earlierRef: await race.editor.resolveMediaRef(race.kept.id),
        earlierBytes: await race.t.fs.readTextFile(race.keptAbs),
        setAside: race.setAside(),
      }).toEqual({
        catalog: [race.kept.path, DEST].sort(),
        earlierRef: race.keptAbs,
        earlierBytes: "earlier take",
        setAside: [],
      });
      // Made again once the write is done, the copy keeps every row.
      const again = `${DIR}/library/.incoming-again`;
      await race.t.fs.writeTextFile(again, "new take");
      const stage = await stageByPath(race.editor, again, true);
      const imported = await registerLibraryClip(race.editor, stage, "take.mp4", "video");
      expect({
        catalog: (await race.t.store.listClips()).map((row) => row.path).sort(),
        copiedBytes: await race.t.fs.readTextFile(joinPath(DIR, imported.path)),
      }).toEqual({
        catalog: [race.kept.path, DEST, imported.path].sort(),
        copiedBytes: "new take",
      });
    } finally {
      await race.done();
    }
  });

  it("does not erase a recovered library when a stable prefix lasts through the retries", async () => {
    const race = await copyDuringInPlaceCatalogWrite(false, true);
    try {
      const imported = await race.copying.catch(() => null);
      race.finishDirectWrite();
      await whenExportsSettle();
      expect({
        catalog: (await race.t.store.listClips()).map((row) => row.path).sort(),
        earlierRef: await race.editor.resolveMediaRef(race.kept.id),
        earlierBytes: await race.t.fs.readTextFile(race.keptAbs),
        setAside: race.setAside(),
      }).toEqual({
        catalog: [race.kept.path, DEST, ...(imported ? [imported.path] : [])].sort(),
        earlierRef: race.keptAbs,
        earlierBytes: "earlier take",
        setAside: [],
      });
    } finally {
      await race.done();
    }
  });
  it.each([
    { adopted: false, receiptState: "published" },
    { adopted: true, receiptState: "published" },
    { adopted: false, receiptState: "publishing" },
    { adopted: true, receiptState: "publishing" },
  ])(
    "reconciles lost publication acknowledgement during $adopted/$receiptState delivery",
    async ({ adopted, receiptState }) => {
      const t = await setup();
      const submitted = await t.exportNow();
      await flush();
      if (adopted) pageCrashes(t.jobs);
      const port = t.jobs.delivery!;
      const publish = port.publish.bind(port),
        list = port.list.bind(port);
      let acknowledgementLost = false;
      let calls = 0;
      vi.spyOn(port, "publish").mockImplementation(async (...args) => {
        const receipt = await publish(...args);
        calls++;
        if (calls === 1) {
          acknowledgementLost = true;
          throw new Error("native publication acknowledgement unavailable");
        }
        acknowledgementLost = false;
        return receipt;
      });
      vi.spyOn(port, "list").mockImplementation(async () =>
        (await list()).map((receipt) =>
          receipt.id === submitted.job_id && acknowledgementLost && receiptState === "publishing"
            ? { ...receipt, state: "publishing" as const }
            : receipt,
        ),
      );
      t.jobs.exit(submitted.job_id, 0);
      if (adopted) await adoptExports({ contextFor: t.nextPage });
      await whenExportsSettle();
      expect(await t.fs.readTextFile(DEST)).toBe("a whole video");
      const record = listExportRecords().find((entry) => entry.job_id === submitted.job_id);
      expect(record?.state, record?.error).toBe("done");
      expect(record?.mediaRef).toMatch(/^media_/);
      expect((await t.store.listClips()).filter((clip) => clip.path === DEST)).toHaveLength(1);
      expect(t.jobs.submitted).toHaveLength(1);
      expect(await ledgerStatus(t.fs, submitted.job_id)).toBe("done");
      expect(
        (await port.list()).find((receipt) => receipt.id === submitted.job_id)?.followups_done,
      ).toBe(true);
    },
  );

  it.each([
    { failure: "publication-unavailable", adopted: false },
    { failure: "publication-unavailable", adopted: true },
    { failure: "destination-replaced", adopted: false },
    { failure: "destination-replaced", adopted: true },
    { failure: "receipt-unavailable", adopted: false },
    { failure: "receipt-unavailable", adopted: true },
  ])(
    "retains native recovery after $failure during $adopted reconciliation",
    async ({ failure, adopted }) => {
      const t = await setup();
      const submitted = await t.exportNow();
      await flush();
      if (adopted) pageCrashes(t.jobs);
      const port = t.jobs.delivery!;
      const publish = port.publish.bind(port);
      const list = port.list.bind(port);
      let attempts = 0;
      let replyLost = false;
      const receipts = vi.spyOn(port, "list").mockImplementation(async () => {
        if (replyLost && failure === "receipt-unavailable")
          throw new Error("delivery receipts are unavailable");
        return list();
      });
      const publication = vi.spyOn(port, "publish").mockImplementation(async (...args) => {
        await publish(...args);
        attempts++;
        replyLost = true;
        if (attempts === 1 && failure === "destination-replaced")
          await t.fs.writeTextFile(DEST, "unrelated destination bytes");
        throw new Error("publication acknowledgement remains unavailable");
      });
      t.jobs.exit(submitted.job_id, 0);
      if (adopted) await adoptExports({ contextFor: t.nextPage });
      await whenExportsSettle();
      receipts.mockRestore();
      expect(listExportRecords().find((record) => record.job_id === submitted.job_id)?.state).toBe(
        "failed",
      );
      // A card whose save nobody can answer for does not say that it failed.
      if (failure === "receipt-unavailable")
        expect(
          listExportRecords().find((record) => record.job_id === submitted.job_id)?.error,
        ).toBe(UNSURE_SAVED);
      expect(
        listExportRecords().find((record) => record.job_id === submitted.job_id)?.mediaRef,
      ).toBeUndefined();
      expect((await t.store.listClips()).filter((clip) => clip.path === DEST)).toHaveLength(0);
      expect(t.jobs.view(submitted.job_id)).toBeDefined();
      expect(t.jobs.view(submitted.job_id)?.committed).toBe(false);
      expect(
        (await port.list()).find((receipt) => receipt.id === submitted.job_id)?.followups_done,
      ).toBe(false);
      expect(isDestinationReserved(DEST)).toBe(true);
      expect(await t.fs.readTextFile(DEST)).toBe(
        failure === "destination-replaced" ? "unrelated destination bytes" : "a whole video",
      );
      publication.mockRestore();
      if (failure === "destination-replaced") await t.fs.writeTextFile(DEST, "a whole video");
      let retryEntered!: () => void, retryRelease!: () => void;
      const retrying = new Promise<void>((resolve) => {
        retryEntered = resolve;
      });
      const gate = new Promise<void>((resolve) => {
        retryRelease = resolve;
      });
      vi.spyOn(port, "publish").mockImplementationOnce(async (...args) => {
        retryEntered();
        await gate;
        return publish(...args);
      });
      await adoptExports({ contextFor: t.nextPage });
      await retrying;
      try {
        expect(
          listExportRecords().find((record) => record.job_id === submitted.job_id),
        ).toMatchObject({ state: "running", error: undefined });
      } finally {
        retryRelease();
      }
      await whenExportsSettle();
      expect(listExportRecords().find((record) => record.job_id === submitted.job_id)?.state).toBe(
        "done",
      );
      expect(
        listExportRecords().find((record) => record.job_id === submitted.job_id)?.error,
      ).toBeUndefined();
      expect((await t.store.listClips()).filter((clip) => clip.path === DEST)).toHaveLength(1);
      expect(t.jobs.submitted).toHaveLength(1);
      expect(isDestinationReserved(DEST)).toBe(false);
    },
  );

  it.each(["refused", "reply-lost", "persisted-reply-lost"])(
    "retains follow-up recovery when acknowledgement is %s",
    async (failure) => {
      const t = await setup();
      const submitted = await t.exportNow();
      await flush();
      const port = t.jobs.delivery!,
        complete = port.complete.bind(port);
      const acknowledgement = vi.spyOn(port, "complete").mockImplementation(async (...args) => {
        if (failure === "refused") return false;
        if (failure === "persisted-reply-lost") await complete(...args);
        throw new Error("follow-up acknowledgement unavailable");
      });
      t.jobs.exit(submitted.job_id, 0);
      await whenExportsSettle();
      const catalog = await t.fs.readTextFile(`${DIR}/internals/library.json`);
      expect(listExportRecords().find((record) => record.job_id === submitted.job_id)?.state).toBe(
        "done",
      );
      expect(t.jobs.view(submitted.job_id)).toBeDefined();
      expect(
        (await port.list()).find((receipt) => receipt.id === submitted.job_id)?.followups_done,
      ).toBe(failure === "persisted-reply-lost");
      acknowledgement.mockRestore();
      await adoptExports({ contextFor: t.nextPage });
      await whenExportsSettle();
      expect(t.jobs.view(submitted.job_id)).toBeUndefined();
      expect(await t.fs.readTextFile(`${DIR}/internals/library.json`)).toBe(catalog);
      expect(await t.fs.readTextFile(DEST)).toBe("a whole video");
      expect(t.jobs.submitted).toHaveLength(1);
    },
  );

  it("preserves the old destination when publication fails before rename", async () => {
    const t = await setup();
    await t.fs.writeTextFile(DEST, "previous successful export");
    const submitted = await submitExport({
      store: t.store,
      supervisor: t.jobs,
      dependencies: [],
      destPath: DEST,
      stagePath: `${DEST}.partial`,
      filename: "proj.mp4",
      run: async () => {
        await t.fs.writeTextFile(`${DEST}.partial`, "new complete video");
        return {};
      },
    });
    vi.spyOn(t.fs, "rename").mockRejectedValue(new Error("destination permission refused"));
    await whenExportsSettle();
    expect(listExportRecords().find((record) => record.job_id === submitted.job_id)?.state).toBe(
      "failed",
    );
    expect(await t.fs.readTextFile(DEST)).toBe("previous successful export");
    expect(await t.fs.exists(`${DEST}.partial`)).toBe(false);
    expect(isDestinationReserved(DEST)).toBe(false);
    expect(
      (await t.jobs.delivery!.list()).find((receipt) => receipt.id === submitted.job_id),
    ).toMatchObject({ state: "failed", followups_done: true });
  });

  it("does not cancel a publication that won before its reply was lost", async () => {
    const t = await setup();
    const submitted = await t.exportNow();
    await flush();
    const port = t.jobs.delivery!,
      publish = port.publish.bind(port);
    let entered!: () => void, release!: () => void;
    const published = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.spyOn(port, "publish").mockImplementationOnce(async (...args) => {
      await publish(...args);
      entered();
      await gate;
      throw new Error("published reply lost after cancellation attempt");
    });
    t.jobs.exit(submitted.job_id, 0);
    await published;
    try {
      expect(await manageExportsTool({ action: "cancel", job_id: submitted.job_id })).toMatchObject(
        { ok: true, cancelled: false },
      );
    } finally {
      release();
    }
    await whenExportsSettle();
    expect(listExportRecords().find((record) => record.job_id === submitted.job_id)?.state).toBe(
      "done",
    );
    expect(await t.fs.readTextFile(DEST)).toBe("a whole video");
    expect(t.jobs.killed).toHaveLength(0);
  });

  it.each([false, true])(
    "reconciles a library-copy publication without rendering or duplicating its media ref, persistent=%s",
    async (persistent) => {
      const t = await setup();
      const source = "C:/source/copied.mp4";
      await t.fs.writeTextFile(source, "complete copied video");
      const original = await registerLibraryClip(
        t.store,
        await t.store.readBytes(source),
        "copied.mp4",
        "video",
        { kind: "import" },
        source,
      );
      const port = t.jobs.delivery!,
        publish = port.publish.bind(port);
      let lost = false;
      vi.spyOn(port, "publish").mockImplementation(async (...args) => {
        const receipt = await publish(...args);
        if (!lost || persistent) {
          lost = true;
          throw new Error("copy publication reply lost");
        }
        return receipt;
      });
      const copy = await submitExport({
        store: t.store,
        dependencies: [source],
        destPath: DEST,
        stagePath: `${DEST}.copy.partial`,
        filename: "proj.mp4",
        copyOf: original.id,
        run: async () => {
          throw new Error("library copy must not invoke the renderer");
        },
      });
      await whenExportsSettle();
      if (persistent) {
        expect(t.jobs.view(copy.job_id)?.committed).toBe(false);
        vi.mocked(port.publish).mockRestore();
        await adoptExports({ contextFor: t.nextPage });
        await whenExportsSettle();
      }
      const outcome = listExportRecords().find((record) => record.job_id === copy.job_id);
      expect(outcome, outcome?.error).toMatchObject({ state: "done", mediaRef: original.id });
      expect(await t.fs.readTextFile(DEST)).toBe("complete copied video");
      expect(await t.fs.readTextFile(source)).toBe("complete copied video");
      expect((await t.store.listClips()).filter((clip) => clip.id === original.id)).toHaveLength(1);
      expect(t.jobs.view(copy.job_id)).toBeUndefined();
      expect(t.jobs.submitted).toHaveLength(0);
    },
  );

  it("adopts a running native library copy after page loss without copying it twice", async () => {
    const t = await setup();
    const source = "C:/source/running-copy.wav";
    await t.fs.writeTextFile(source, "source samples must survive");
    const original = await registerLibraryClip(
      t.store,
      await t.store.readBytes(source),
      "running-copy.wav",
      "audio",
      { kind: "import" },
      source,
    );
    const catalog = await t.fs.readTextFile(`${DIR}/internals/library.json`);
    let entered!: () => void, release!: () => void;
    const copying = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const write = t.fs.copyFile.bind(t.fs);
    const writes = vi.spyOn(t.fs, "copyFile").mockImplementationOnce(async (...args) => {
      entered();
      await gate;
      return write(...args);
    });
    const port = t.jobs.delivery!,
      copy = port.copy.bind(port);
    vi.spyOn(port, "copy").mockImplementationOnce(async (...args) => {
      await copy(...args);
      await new Promise<void>(() => undefined);
    });
    const submitted = await submitExport({
      store: t.store,
      dependencies: [source],
      destPath: DEST,
      stagePath: `${DEST}.copy.partial`,
      filename: "running-copy.wav",
      copyOf: original.id,
      run: async () => {
        throw new Error("copy must not render");
      },
    });
    await copying;
    pageCrashes(t.jobs);
    expect(await adoptExports({ contextFor: t.nextPage })).toBe(1);
    release();
    await whenExportsSettle();
    expect(listExportRecords().find((record) => record.job_id === submitted.job_id)).toMatchObject({
      state: "done",
      mediaRef: original.id,
    });
    expect(await t.fs.readTextFile(DEST)).toBe("source samples must survive");
    expect(await t.fs.readTextFile(source)).toBe("source samples must survive");
    expect(await t.fs.readTextFile(`${DIR}/internals/library.json`)).toBe(catalog);
    expect(writes).toHaveBeenCalledTimes(1);
    expect(t.jobs.submitted).toHaveLength(0);
  });

  it.each([false, true])(
    "starts an admitted copy whose page vanished while it was queued, writeFailure=%s",
    async (writeFailure) => {
      const t = await setup();
      const source = "C:/source/queued-copy.wav";
      await t.fs.writeTextFile(source, "queued copy samples");
      const original = await registerLibraryClip(
        t.store,
        await t.store.readBytes(source),
        "queued-copy.wav",
        "audio",
        { kind: "import" },
        source,
      );
      const catalog = await t.fs.readTextFile(`${DIR}/internals/library.json`);
      const id = await (
        await openProjectJobs(t.store)
      ).begin({ kind: "export", tool: "export", label: "queued copy", session: t.jobs.launch });
      await t.jobs.delivery!.prepare(id, DIR, `${DEST}.queued.partial`, DEST, {
        kind: "copy",
        path: source,
        media_ref: original.id,
      });
      const copy = vi.spyOn(t.jobs.delivery!, "copy");
      if (writeFailure) {
        await t.fs.writeTextFile(DEST, "previous copied output");
        vi.spyOn(t.fs, "copyFile").mockRejectedValueOnce(new Error("copy destination is full"));
      }
      pageCrashes(t.jobs);
      expect(await adoptExports({ contextFor: t.nextPage })).toBe(1);
      try {
        await flush();
        expect(copy).toHaveBeenCalledOnce();
      } finally {
        if (t.jobs.view(id)?.state === "queued") t.jobs.exit(id, -1);
      }
      const outcome = await whenExportEnds(id);
      await whenExportsSettle();
      if (writeFailure) {
        expect(outcome).toMatchObject({ state: "failed", error: "copy destination is full" });
        expect(outcome?.mediaRef).toBeUndefined();
        expect(await t.fs.readTextFile(DEST)).toBe("previous copied output");
      } else {
        expect(outcome, outcome?.error).toMatchObject({ state: "done", mediaRef: original.id });
        expect(await t.fs.readTextFile(DEST)).toBe("queued copy samples");
      }
      expect(await t.fs.readTextFile(source)).toBe("queued copy samples");
      expect(await t.fs.readTextFile(`${DIR}/internals/library.json`)).toBe(catalog);
      expect(t.jobs.submitted).toHaveLength(0);
      expect(t.jobs.view(id)).toBeUndefined();
    },
  );

  it("reports the original native copy failure after the asking page has gone", async () => {
    const t = await setup();
    const source = "C:/source/failed-copy.wav";
    await t.fs.writeTextFile(source, "unchanged source samples");
    await t.fs.writeTextFile(DEST, "previous successful copy");
    const original = await registerLibraryClip(
      t.store,
      await t.store.readBytes(source),
      "failed-copy.wav",
      "audio",
      { kind: "import" },
      source,
    );
    const catalog = await t.fs.readTextFile(`${DIR}/internals/library.json`);
    const id = await (
      await openProjectJobs(t.store)
    ).begin({ kind: "export", tool: "export", label: "failed copy", session: t.jobs.launch });
    await t.jobs.delivery!.prepare(id, DIR, `${DEST}.failed.partial`, DEST, {
      kind: "copy",
      path: source,
      media_ref: original.id,
    });
    vi.spyOn(t.fs, "copyFile").mockRejectedValueOnce(
      new Error("destination volume is full; choose another drive"),
    );
    await expect(t.jobs.delivery!.copy(id)).rejects.toThrow("destination volume is full");
    pageCrashes(t.jobs);
    await adoptExports({ contextFor: t.nextPage });
    const outcome = await whenExportEnds(id);
    await whenExportsSettle();
    expect(outcome).toMatchObject({ state: "failed" });
    expect(outcome?.error).toContain("destination volume is full; choose another drive");
    expect(outcome?.stderrTail).toContain("destination volume is full; choose another drive");
    expect(await t.fs.readTextFile(DEST)).toBe("previous successful copy");
    expect(await t.fs.readTextFile(source)).toBe("unchanged source samples");
    expect(await t.fs.readTextFile(`${DIR}/internals/library.json`)).toBe(catalog);
    expect(await ledgerStatus(t.fs, id)).toBe("failed");
  });

  it.each([
    { code: -1, killed: false, adopted: 1 },
    { code: 0, killed: false, adopted: 0 },
    { code: null, killed: true, adopted: 1 },
  ])(
    "handles native unbound outcomes without inventing a plan, code=$code/killed=$killed",
    async ({ code, killed, adopted }) => {
      const t = await setup();
      await t.fs.writeTextFile(DEST, "previous complete output");
      const id = await (
        await openProjectJobs(t.store)
      ).begin({ kind: "export", tool: "export", label: "unbound export", session: t.jobs.launch });
      const receipt = await t.jobs.delivery!.prepare(id, DIR, `${DEST}.unbound.partial`, DEST, {
        kind: "render",
        paths: [],
      });
      if (killed) await t.jobs.delivery!.cancel(id);
      t.jobs.restoreJob({
        id,
        lane: "export",
        state: "exited",
        code,
        killed,
        committed: false,
        meta: {
          kind: "export",
          projectDir: receipt.project_dir,
          destPath: receipt.dest_path,
          stagePath: receipt.stage_path,
          filename: "proj.mp4",
          startedBy: "elsewhere",
          submittedAt: receipt.created_at,
        },
        stdout_tail: "",
        stderr_head: "export was interrupted before its render plan was retained; export again",
        stderr_elided: 0,
        stderr_tail: "",
        queued_at: receipt.created_at,
        started_at: null,
        ended_at: Date.now(),
      });
      pageCrashes(t.jobs);
      const probes = t.ran.length;
      expect(await adoptExports({ contextFor: t.nextPage })).toBe(adopted);
      await whenExportsSettle();
      if (adopted) {
        const outcome = await whenExportEnds(id);
        expect(outcome?.state).toBe(killed ? "cancelled" : "failed");
        if (!killed)
          expect(outcome?.error).toContain(
            "export was interrupted before its render plan was retained",
          );
        expect(outcome?.mediaRef).toBeUndefined();
      } else {
        expect(t.jobs.view(id)).toBeDefined();
        expect(
          (await t.jobs.delivery!.list()).find((delivery) => delivery.id === id)?.followups_done,
        ).toBe(false);
      }
      expect(await t.fs.readTextFile(DEST)).toBe("previous complete output");
      expect(t.jobs.submitted).toHaveLength(0);
      expect(t.ran.slice(probes)).toHaveLength(0);
    },
  );

  it("refuses export registration without its published receipt identity", async () => {
    const t = await setup();
    await t.fs.writeTextFile(DEST, "a whole video");
    const catalogPath = joinPath(`${DIR}/internals/library.json`);
    const before = t.fs.files.get(catalogPath);
    await expect(
      registerLibraryClip(
        t.store,
        await t.store.readBytes(DEST),
        "proj.mp4",
        "video",
        { kind: "export", job_id: "missing-receipt" },
        DEST,
      ),
    ).rejects.toThrow("published artifact identity");
    expect(t.fs.files.get(catalogPath)).toBe(before);
    expect(await t.fs.readTextFile(DEST)).toBe("a whole video");
  });

  it("does not reuse an existing library identity whose linked bytes changed", async () => {
    const t = await setup();
    const older = "C:/Users/test/Downloads/older.mp4";
    await t.fs.writeTextFile(older, "a whole video");
    const existing = await registerLibraryClip(
      t.store,
      await t.store.readBytes(older),
      "older.mp4",
      "video",
      { kind: "import" },
      older,
    );
    const before = await t.fs.readTextFile(`${DIR}/internals/library.json`);
    await t.fs.writeTextFile(older, "different linked media");
    const submitted = await t.exportNow();
    await flush();
    t.jobs.exit(submitted.job_id, 0);
    await whenExportsSettle();
    expect(await t.fs.readTextFile(DEST)).toBe("a whole video");
    expect(await t.fs.readTextFile(`${DIR}/internals/library.json`)).toBe(before);
    expect(
      listExportRecords().find((record) => record.job_id === submitted.job_id)?.mediaRef,
    ).toBeUndefined();
    expect(
      (await t.jobs.delivery!.list()).find((intent) => intent.id === submitted.job_id)
        ?.followups_done,
    ).toBe(false);
    await t.fs.writeTextFile(older, "a whole video");
    await adoptExports({ contextFor: t.nextPage });
    await whenExportsSettle();
    expect(listExportRecords().find((record) => record.job_id === submitted.job_id)?.mediaRef).toBe(
      existing.id,
    );
    expect(await t.fs.readTextFile(`${DIR}/internals/library.json`)).toBe(before);
  });

  it.each([
    { adopted: false, phase: "media-read", streaming: false },
    { adopted: true, phase: "media-read", streaming: false },
    { adopted: false, phase: "catalog-read", streaming: false },
    { adopted: true, phase: "catalog-read", streaming: false },
    { adopted: false, phase: "media-read", streaming: true },
    { adopted: true, phase: "media-read", streaming: true },
    { adopted: false, phase: "catalog-read", streaming: true },
    { adopted: true, phase: "catalog-read", streaming: true },
  ])(
    "never catalogs replacement bytes during $adopted/$phase/$streaming follow-ups",
    async ({ adopted, phase, streaming }) => {
      const t = await setup(streaming);
      const submitted = await t.exportNow();
      await flush();
      if (adopted) pageCrashes(t.jobs);
      const registerStore = adopted ? t.nextPage().store : t.store;
      expect(registerStore.canStreamImport).toBe(streaming);
      const read = registerStore.readBytes.bind(registerStore);
      let replaced = false;
      let registrationRead = false;
      const mediaRead = vi.spyOn(registerStore, "readBytes").mockImplementation(async (file) => {
        if (joinPath(file) === joinPath(DEST)) registrationRead = true;
        if (phase === "media-read" && joinPath(file) === joinPath(DEST) && !replaced) {
          replaced = true;
          await t.fs.writeTextFile(DEST, "unrelated replacement bytes");
        }
        return read(file);
      });
      const probe = registerStore.probeMedia.bind(registerStore);
      let mediaProbe: { mockRestore(): void } | undefined;
      const publish = t.jobs.delivery!.publish.bind(t.jobs.delivery!);
      if (streaming)
        vi.spyOn(t.jobs.delivery!, "publish").mockImplementation(async (...args) => {
          const receipt = await publish(...args);
          mediaProbe = vi
            .spyOn(registerStore, "probeMedia")
            .mockImplementationOnce(async (...probeArgs) => {
              const result = await probe(...probeArgs);
              registrationRead = true;
              if (phase === "media-read") {
                replaced = true;
                await t.fs.writeTextFile(DEST, "unrelated replacement bytes");
              }
              return result;
            });
          return receipt;
        });
      const replaceAtCatalogRead = async (file: string) => {
        if (
          phase === "catalog-read" &&
          registrationRead &&
          joinPath(file) === joinPath(`${DIR}/internals/library.json`) &&
          !replaced
        ) {
          replaced = true;
          await t.fs.writeTextFile(DEST, "unrelated replacement bytes");
        }
      };
      const readJson = registerStore.readJson.bind(registerStore);
      const catalogRead = vi
        .spyOn(registerStore, "readJson")
        .mockImplementation(async <Value>(file: string, fallback: Value) => {
          const result = await readJson<Value>(file, fallback);
          await replaceAtCatalogRead(file);
          return result;
        });
      // An append reads the library once, as text (libraryCatalog.ts); a library not there yet is a
      // read that fails, and the bytes are replaced at it all the same.
      const readText = registerStore.readText.bind(registerStore);
      const catalogText = vi
        .spyOn(registerStore, "readText")
        .mockImplementation(async (file: string) => {
          try {
            return await readText(file);
          } finally {
            await replaceAtCatalogRead(file);
          }
        });
      t.jobs.exit(submitted.job_id, 0);
      if (adopted)
        await adoptExports({
          contextFor: () => ({ store: registerStore, runner: t.nextPage().runner }),
        });
      await whenExportsSettle();
      expect(replaced).toBe(true);
      expect(await t.fs.readTextFile(DEST)).toBe("unrelated replacement bytes");
      expect((await t.store.listClips()).filter((clip) => clip.path === DEST)).toHaveLength(0);
      expect(
        listExportRecords().find((record) => record.job_id === submitted.job_id)?.mediaRef,
      ).toBeUndefined();
      expect(
        (await t.jobs.delivery!.list()).find((intent) => intent.id === submitted.job_id)
          ?.followups_done,
      ).toBe(false);
      mediaRead.mockRestore();
      mediaProbe?.mockRestore();
      catalogRead.mockRestore();
      catalogText.mockRestore();
      await t.fs.writeTextFile(DEST, "a whole video");
      await adoptExports({ contextFor: t.nextPage });
      await whenExportsSettle();
      const clips = (await t.store.listClips()).filter((clip) => clip.path === DEST);
      expect(clips).toHaveLength(1);
      const catalog = await t.store.readJson<{
        clips: Array<{ id: string; source?: { job_id?: string; identity?: unknown } }>;
      }>(`${DIR}/internals/library.json`, { clips: [] });
      const intent = (await t.jobs.delivery!.list()).find(
        (entry) => entry.id === submitted.job_id,
      )!;
      expect(catalog.clips.find((clip) => clip.id === clips[0].id)?.source).toMatchObject({
        job_id: submitted.job_id,
        identity: intent.identity,
      });
      expect(intent.followups_done).toBe(true);
      expect(await t.fs.readTextFile(DEST)).toBe("a whole video");
    },
  );

  it("retains the destination reservation until library registration settles", async () => {
    const t = await setup();
    const submitted = await t.exportNow();
    await flush();
    let release!: () => void;
    let entered!: () => void;
    const waiting = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const read = t.store.readBytes.bind(t.store);
    vi.spyOn(t.store, "readBytes").mockImplementationOnce(async (file) => {
      entered();
      await gate;
      return read(file);
    });
    t.jobs.exit(submitted.job_id, 0);
    try {
      await waiting;
      await expect(
        submitExport({
          store: t.store,
          destPath: DEST,
          stagePath: `${DEST}.replacement.partial`,
          filename: "proj.mp4",
          dependencies: [],
          run: async () => {
            throw new Error("replacement must not start");
          },
        }),
      ).rejects.toThrow(/already|reserved|exporting/);
      expect(t.jobs.submitted).toHaveLength(1);
      expect(await t.fs.readTextFile(DEST)).toBe("a whole video");
    } finally {
      release();
    }
    await whenExportsSettle();
    expect((await t.store.listClips()).filter((clip) => clip.path === DEST)).toHaveLength(1);
  });

  it("retains a retry requested while earlier registration is still active", async () => {
    const t = await setup();
    const submitted = await t.exportNow();
    await flush();
    let rejectRead!: (reason: Error) => void;
    const pendingRead = new Promise<Uint8Array>((_, reject) => {
      rejectRead = reject;
    });
    const read = vi.spyOn(t.store, "readBytes").mockReturnValue(pendingRead);
    t.jobs.exit(submitted.job_id, 0);
    try {
      await flush();
      expect(read).toHaveBeenCalled();
      expect(await adoptExports({ contextFor: t.nextPage })).toBe(0);
    } finally {
      read.mockRestore();
      rejectRead(new Error("old registration attempt failed after reopen"));
    }
    await whenExportsSettle();
    expect(await t.fs.readTextFile(DEST)).toBe("a whole video");
    expect(
      listExportRecords().find((record) => record.job_id === submitted.job_id)?.mediaRef,
    ).toMatch(/^media_/);
    expect((await t.store.listClips()).filter((clip) => clip.path === DEST)).toHaveLength(1);
  });

  it("adopts pending follow-ups once for the matching project under concurrent requests", async () => {
    const t = await setup();
    const submitted = await t.exportNow();
    await flush();
    pageCrashes(t.jobs);
    t.jobs.exit(submitted.job_id, 0);
    await t.jobs.delivery!.verify(submitted.job_id);
    await t.jobs.delivery!.publish(submitted.job_id);
    await t.jobs.commit(submitted.job_id);
    expect(await adoptExports({ projectId: "different-project", contextFor: t.nextPage })).toBe(0);
    const results = await Promise.all([
      adoptExports({ projectId: "proj", contextFor: t.nextPage }),
      adoptExports({ projectId: "proj", contextFor: t.nextPage }),
    ]);
    expect(results.reduce((total, count) => total + count, 0)).toBe(1);
    await whenExportsSettle();
    expect(await t.fs.readTextFile(DEST)).toBe("a whole video");
    expect((await t.store.listClips()).filter((clip) => clip.path === DEST)).toHaveLength(1);
    expect(listExportRecords().filter((record) => record.job_id === submitted.job_id)).toHaveLength(
      1,
    );
  });

  it("retries unacknowledged registration while retaining the current page row", async () => {
    const t = await setup();
    const submitted = await t.exportNow();
    await flush();
    const read = vi
      .spyOn(t.store, "readBytes")
      .mockRejectedValue(new Error("registration is unavailable"));
    t.jobs.exit(submitted.job_id, 0);
    await whenExportsSettle();
    read.mockRestore();
    const delivered = await t.fs.readTextFile(DEST);
    expect(
      listExportRecords().find((record) => record.job_id === submitted.job_id)?.mediaRef,
    ).toBeUndefined();
    expect(t.jobs.view(submitted.job_id)?.committed).toBe(true);
    expect(await adoptExports({ contextFor: t.nextPage })).toBe(1);
    await whenExportsSettle();
    expect(await t.fs.readTextFile(DEST)).toBe(delivered);
    expect(listExportRecords().filter((record) => record.job_id === submitted.job_id)).toHaveLength(
      1,
    );
    expect(
      listExportRecords().find((record) => record.job_id === submitted.job_id)?.mediaRef,
    ).toMatch(/^media_/);
    expect(t.jobs.view(submitted.job_id)).toBeUndefined();
  });

  it("finishes library and ledger follow-ups after native file commit", async () => {
    const t = await setup();
    const submitted = await t.exportNow();
    await flush();
    pageCrashes(t.jobs);
    t.jobs.exit(submitted.job_id, 0);
    await t.jobs.delivery!.verify(submitted.job_id);
    await t.jobs.delivery!.publish(submitted.job_id);
    await t.jobs.commit(submitted.job_id);
    const delivered = await t.fs.readTextFile(DEST);
    expect(await adoptExports({ contextFor: t.nextPage })).toBe(1);
    await whenExportsSettle();
    expect(await t.fs.readTextFile(DEST)).toBe(delivered);
    expect(await ledgerStatus(t.fs, submitted.job_id)).toBe("done");
    expect(
      listExportRecords().find((record) => record.job_id === submitted.job_id)?.mediaRef,
    ).toMatch(/^media_/);
  });

  it.each([-1, RENDER_CONTRACT_VERSION - 1])(
    "refuses unsupported contract %s even when verified bytes were already moved",
    async (version) => {
      const t = await setup();
      const submitted = await t.exportNow();
      await flush();
      pageCrashes(t.jobs);
      t.jobs.exit(submitted.job_id, 0);
      await t.jobs.delivery!.verify(submitted.job_id);
      await t.fs.rename(t.jobs.submitted[0].args.at(-1)!, DEST);
      const plan = t.jobs.submitted[0].meta.plan as Record<string, unknown>;
      plan.contractVersion = version;
      await adoptExports({ contextFor: t.nextPage });
      const outcome = await whenExportEnds(submitted.job_id);
      expect(outcome?.state).toBe("failed");
      expect(outcome?.error).toContain("unsupported render contract");
      expect(await t.fs.readTextFile(DEST)).toBe("a whole video");
    },
  );
  it("refuses malformed output metadata even after native publication", async () => {
    const t = await setup();
    const submitted = await t.exportNow();
    await flush();
    pageCrashes(t.jobs);
    t.jobs.exit(submitted.job_id, 0);
    await t.jobs.delivery!.verify(submitted.job_id);
    await t.jobs.delivery!.publish(submitted.job_id);
    const plan = t.jobs.submitted[0].meta.plan as { output: { width: number } };
    plan.output.width = 0;
    await adoptExports({ contextFor: t.nextPage });
    await whenExportsSettle();
    const outcome = await whenExportEnds(submitted.job_id);
    expect(outcome?.state).toBe("failed");
    expect(outcome?.error).toContain("supported output contract");
    expect(await t.fs.readTextFile(DEST)).toBe("a whole video");
    expect((await t.store.listClips()).filter((clip) => clip.path === DEST)).toHaveLength(0);
  });

  it("one that finished while no page was there is committed by the next page", async () => {
    const t = await setup();
    const a = await t.exportNow();
    await flush();
    pageCrashes(t.jobs);
    t.jobs.exit(a.job_id, 0); // ffmpeg finishes with nobody watching

    expect(await adoptExports({ contextFor: t.nextPage })).toBe(1);
    expect((await whenExportEnds(a.job_id))?.state).toBe("done");
    await whenExportsSettle();
    expect(await t.fs.readTextFile(DEST)).toBe("a whole video");
    expect([...t.fs.files.keys()].some((k) => k.endsWith(".partial"))).toBe(false);
    expect(await ledgerStatus(t.fs, a.job_id)).toBe("done");
    expect(listExportRecords().find((r) => r.job_id === a.job_id)?.mediaRef).toMatch(/^media_/);
    expect(t.jobs.committed).toEqual([a.job_id]);
    expect(t.jobs.forgotten).toEqual([a.job_id]);
  });

  it("one still running is followed, and committed when it ends", async () => {
    const t = await setup();
    const a = await t.exportNow();
    await flush();
    pageCrashes(t.jobs);
    await adoptExports({ contextFor: t.nextPage });
    expect(listExportRecords().map((r) => [r.job_id, r.state])).toEqual([[a.job_id, "running"]]);
    // The new page's card follows it too: its feed is begun for the export it took over.
    expect(useExportJob.getState().live).toMatchObject({ jobId: a.job_id, stage: "rendering" });
    // While the file is checked and then saved the card says so, not that the render made no progress.
    const stages: Array<string | undefined> = [];
    const port = t.jobs.delivery!;
    const verify = port.verify.bind(port);
    vi.spyOn(port, "verify").mockImplementation(async (id) => {
      stages.push(useExportJob.getState().live?.stage);
      return verify(id);
    });
    const publish = port.publish.bind(port);
    vi.spyOn(port, "publish").mockImplementation(async (id) => {
      stages.push(useExportJob.getState().live?.stage);
      return publish(id);
    });
    t.jobs.exit(a.job_id, 0);
    expect((await whenExportEnds(a.job_id))?.state).toBe("done");
    expect(await t.fs.exists(DEST)).toBe(true);
    await whenExportsSettle();
    expect(stages).toEqual(["checking", "saving"]);
    expect(useExportJob.getState().live).toBeNull();
  });

  it("one taken over mid-render, handed the 64 KiB the app process kept, joins where the render is: no false taking longer, a figure 5 s after the join, and time_left_s for the assistant", async () => {
    // Only the clock is the test's: the queue's own waits stay real.
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const t = await setup();
      const a = await t.exportNow();
      await flush();
      // A 5-minute render as far as the progress reader, the rule and the words are concerned (the plan the app process holds is the same object).
      (t.jobs.submitted.at(-1)!.meta.plan as { duration: number }).duration = 300;
      pageCrashes(t.jobs);
      // The render went on with no page there: a block every half second, 150 s of it at normal speed, the app process's activity mark every five seconds,
      // and the app process keeps the last 64 KiB of the output (about 200 bytes a block here, a few hundred blocks).
      const pad = (n: number, width = 2) => String(n).padStart(width, "0");
      const block = (seconds: number) => {
        const us = Math.round(seconds * 1_000_000);
        const stamp = `${pad(Math.floor(us / 3_600_000_000))}:${pad(Math.floor(us / 60_000_000) % 60)}:${pad(Math.floor(us / 1_000_000) % 60)}.${pad(us % 1_000_000, 6)}`;
        return `frame=${Math.round(seconds * 30)}\nfps=30.00\nstream_0_0_q=28.0\nbitrate=N/A\ntotal_size=N/A\nout_time_us=${us}\nout_time_ms=${us}\nout_time=${stamp}\ndup_frames=0\ndrop_frames=0\nspeed=1.00x\nprogress=continue\n`;
      };
      let printed = "";
      for (let i = 1; i <= 300; i++)
        printed +=
          block(i / 2) +
          (i % 10 === 0 ? formatActivityMark({ cpuMs: i * 400, readBytes: i * 90_000 }) : "");
      t.jobs.stdout(a.job_id, printed.slice(-64 * 1024));
      const kept = (await t.jobs.list()).find((job) => job.id === a.job_id)!.stdout_tail;
      expect(kept.length).toBeLessThanOrEqual(64 * 1024);
      expect(
        kept.match(/progress=continue/g)!.length,
        "a burst of minutes of blocks",
      ).toBeGreaterThan(250);

      const joinedAt = Date.now();
      await adoptExports({ contextFor: t.nextPage });
      await flush();
      expect(useExportJob.getState().live).toMatchObject({ jobId: a.job_id, stage: "rendering" });
      // Live from here: the next block every half second, 60 s of it.
      const seen: Array<{ after: number; words: string; left: unknown }> = [];
      for (let k = 1; k <= 120; k++) {
        vi.setSystemTime(joinedAt + k * 500);
        t.jobs.stdout(a.job_id, block(150 + k / 2));
        seen.push({
          after: k / 2,
          words: describeLiveStatus(useExportJob.getState().live!, Date.now()),
          left: listExportOutcomes().find((row) => row.job_id === a.job_id)?.time_left_s,
        });
      }
      expect(seen.filter((s) => s.words.includes("taking longer")).map((s) => s.after)).toEqual([]);
      // Nothing is said until the rule has 5 s of the live render to read a pace from, counted from the join; then the truth (145 s left is about 2 min), on the grid.
      expect(
        seen.filter((s) => s.after < 5 && (s.left !== undefined || s.words.includes(" left"))),
      ).toEqual([]);
      expect(seen.find((s) => s.left !== undefined)?.after).toBe(5);
      expect(seen.find((s) => s.after === 5)).toMatchObject({ left: 120 });
      expect(seen.find((s) => s.after === 5)!.words).toContain("about 2 min left");
      for (const s of seen.filter((r) => r.after >= 5)) {
        expect(typeof s.left, `${s.after} s after the join`).toBe("number");
        expect(
          Math.abs((s.left as number) - (150 - s.after)),
          `${s.after} s after the join`,
        ).toBeLessThanOrEqual(60);
      }
      expect(listExportOutcomes().find((row) => row.job_id === a.job_id)).toMatchObject({
        state: "running",
        stage: "rendering",
        progress_percent: 70,
      });

      t.jobs.exit(a.job_id, 0);
      expect((await whenExportEnds(a.job_id))?.state).toBe("done");
      await whenExportsSettle();
    } finally {
      vi.useRealTimers();
    }
  });

  it("one that failed while no page was there reads failed, and its partial goes", async () => {
    const t = await setup();
    const a = await t.exportNow();
    await flush();
    pageCrashes(t.jobs);
    t.jobs.exit(a.job_id, 1, "Invalid data found when processing input");
    await adoptExports({ contextFor: t.nextPage });
    const ended = await whenExportEnds(a.job_id);
    expect(ended?.state).toBe("failed");
    expect(ended?.error).toMatch(/ffmpeg render failed \(code=1\).*Invalid data/);
    await whenExportsSettle();
    expect(await t.fs.exists(DEST)).toBe(false);
    expect([...t.fs.files.keys()].some((k) => k.endsWith(".partial"))).toBe(false);
    expect(await ledgerStatus(t.fs, a.job_id)).toBe("failed");
  });

  it("one that failed while no page was there still offers Try again, which starts the same export anew", async () => {
    const t = await setup();
    const a = await t.exportNow("cut");
    await flush();
    pageCrashes(t.jobs);
    t.jobs.exit(a.job_id, 1, "Cannot allocate memory");
    await adoptExports({ contextFor: t.nextPage });
    expect(await whenExportEnds(a.job_id)).toMatchObject({ state: "failed", canRetry: true });
    await whenExportsSettle();

    await retryExport(a.job_id);
    await flush();
    expect(t.jobs.submitted).toHaveLength(2);
    expect(t.jobs.submitted[1].meta.filename).toBe(t.jobs.submitted[0].meta.filename);
    const again = listExportRecords().at(-1)!.job_id;
    t.jobs.exit(again, 0);
    expect((await whenExportEnds(again))?.state).toBe("done");
    await whenExportsSettle();
  });

  it("one cancelled before the page died reads cancelled, not delivered", async () => {
    const t = await setup();
    const a = await t.exportNow();
    await flush();
    pageCrashes(t.jobs);
    await t.jobs.kill(a.job_id);
    await flush();
    await adoptExports({ contextFor: t.nextPage });
    expect((await whenExportEnds(a.job_id))?.state).toBe("cancelled");
    await whenExportsSettle();
    expect(await t.fs.exists(DEST)).toBe(false);
    expect(await ledgerStatus(t.fs, a.job_id)).toBe("cancelled");
  });

  it("can be cancelled from the page that adopted it", async () => {
    const t = await setup();
    const a = await t.exportNow();
    await flush();
    pageCrashes(t.jobs);
    await adoptExports({ contextFor: t.nextPage });
    expect(cancelExport(a.job_id)).toBe(true);
    expect((await whenExportEnds(a.job_id))?.state).toBe("cancelled");
    expect(t.jobs.killed).toEqual([a.job_id]);
  });

  it("does not repeat acknowledged follow-ups when forgetting the job was interrupted", async () => {
    const t = await setup();
    const a = await t.exportNow();
    await flush();
    vi.spyOn(t.jobs, "forget").mockResolvedValueOnce(false);
    t.jobs.exit(a.job_id, 0);
    await whenExportsSettle();
    expect(listExportRecords().find((record) => record.job_id === a.job_id)?.mediaRef).toMatch(
      /^media_/,
    );
    expect(t.jobs.view(a.job_id)?.committed).toBe(true);
    pageCrashes(t.jobs);
    expect(await adoptExports({ contextFor: t.nextPage })).toBe(0);
    expect(listExportRecords()).toEqual([]);
    expect(t.jobs.forgotten).toEqual([a.job_id]);
    expect(await t.fs.readTextFile(DEST)).toBe("a whole video");
  });

  it("a verified file the dead page renamed is reconciled by its identity", async () => {
    const t = await setup();
    const a = await t.exportNow();
    await flush();
    pageCrashes(t.jobs);
    // Renamed into place, and the page died before telling the app process.
    t.jobs.exit(a.job_id, 0);
    await t.jobs.delivery!.verify(a.job_id);
    await t.fs.rename(t.jobs.submitted[0].args.at(-1)!, DEST);
    await adoptExports({ contextFor: t.nextPage });
    expect((await whenExportEnds(a.job_id))?.state).toBe("done");
    await whenExportsSettle();
    expect(await t.fs.readTextFile(DEST)).toBe("a whole video");
    expect(await ledgerStatus(t.fs, a.job_id)).toBe("done");
  });

  it("keeps its job record alive across the reload, so the ledger does not call it interrupted", async () => {
    const t = await setup();
    const a = await t.exportNow();
    await flush();
    pageCrashes(t.jobs);
    // The next page reopens the project's ledger while the export still runs.
    const ledger = await JobLedger.open(new ProjectStoreAccess(DIR, t.fs));
    expect(ledger.list().find((r) => r.id === a.job_id)?.status).toBe("running");
    // A different run of the app (a restart) could not have kept it running.
    __setJobSupervisor(new FakeJobs("launch-after-restart"));
    const after = await JobLedger.open(new ProjectStoreAccess(DIR, t.fs));
    expect(after.list().find((r) => r.id === a.job_id)?.status).toBe("interrupted");
  });
});

describe("what an export reports about how it ended when the app was not running for part of it", () => {
  /** What a restart looks like to the export queue: a NEW run of the app process whose journal still
   *  holds the job the old run was working on. The old run's file is on disk, as it was left. */
  async function appRestarts(t: Awaited<ReturnType<typeof setup>>, jobId: string, exit: number) {
    const before = t.jobs.view(jobId)!;
    pageCrashes(t.jobs);
    const restarted = new FakeJobs("launch-after-restart");
    restarted.delivery = t.jobs.delivery;
    restarted.restoreJob({
      ...before,
      state: "exited",
      code: exit,
      stderr_head: exit === 0 ? "" : "ffmpeg died",
      started_at: null,
      ended_at: Date.now(),
    });
    __setJobSupervisor(restarted);
    return restarted;
  }

  it("reports the app process's own run time, apart from the time since the export was submitted", async () => {
    const t = await setup();
    const a = await t.exportNow();
    await flush();
    t.jobs.exit(a.job_id, 0);
    t.jobs.restoreJob({ ...t.jobs.view(a.job_id)!, started_at: 10_000, ended_at: 70_000 });
    expect((await whenExportEnds(a.job_id))?.state).toBe("done");
    await whenExportsSettle();
    await whenExportTelemetrySettles();
    expect(reported.at(-1)).toMatchObject({ status: "done", recovered: false, active_ms: 60_000 });
  });

  it("an export the page saw to its end teaches the estimator its time: the control for the two below", async () => {
    const t = await setup();
    useExportJob.setState({ calibrations: [] });
    const a = await t.exportNow();
    await flush();
    t.jobs.exit(a.job_id, 0);
    expect((await whenExportEnds(a.job_id))?.state).toBe("done");
    await whenExportsSettle();
    // This export DOES leave a timing sample, so a missing one below means the run was recognised as one no page
    // watched, not that exports never record one.
    expect(useExportJob.getState().calibrations).toHaveLength(1);
  });

  it("an export the app finished after only the PAGE died is not recovered, and teaches the estimator nothing: no watch saw its run", async () => {
    const t = await setup();
    useExportJob.setState({ calibrations: [] });
    const a = await t.exportNow();
    await flush();
    pageCrashes(t.jobs);
    t.jobs.exit(a.job_id, 0);
    await adoptExports({ contextFor: t.nextPage });
    expect((await whenExportEnds(a.job_id))?.state).toBe("done");
    await whenExportsSettle();
    await whenExportTelemetrySettles();
    expect(reported.at(-1)).toMatchObject({ status: "done", recovered: false });
    // The page that watched it died with it, and the page that took it over saw only its end: whether its time was the
    // export working (not standing still, not the PC asleep) is not known, and the estimate keeps the slowest time it
    // learned, so it learns none (art-daddy/backlog#366).
    expect(useExportJob.getState().calibrations).toHaveLength(0);
  });

  it("an export a LATER LAUNCH of the app finishes is reported as recovered, and its elapsed time teaches the estimator nothing", async () => {
    const t = await setup();
    useExportJob.setState({ calibrations: [] });
    const a = await t.exportNow();
    await flush();
    await appRestarts(t, a.job_id, 0);
    await adoptExports({ contextFor: t.nextPage });
    expect((await whenExportEnds(a.job_id))?.state).toBe("done");
    await whenExportsSettle();
    await whenExportTelemetrySettles();
    expect(reported.at(-1)).toMatchObject({ status: "done", recovered: true });
    // elapsed spans the downtime, so a sample from it would make every later estimate read as days.
    expect(useExportJob.getState().calibrations).toHaveLength(0);
  });

  it("a recovered export that then FAILS is reported as failed AND recovered", async () => {
    const t = await setup();
    const a = await t.exportNow();
    await flush();
    await appRestarts(t, a.job_id, 1);
    await adoptExports({ contextFor: t.nextPage });
    expect((await whenExportEnds(a.job_id))?.state).toBe("failed");
    await whenExportsSettle();
    await whenExportTelemetrySettles();
    expect(reported.at(-1)).toMatchObject({ status: "failed", recovered: true });
  });

  it("an export a later launch finishes is reported under the account that asked for it, not the one signed in then", async () => {
    const person = (id: string) => ({
      user_id: id,
      email: "",
      display_name: "",
      image_url: "",
      metered: true,
    });
    const t = await setup();
    useAuth.setState({ profile: person("user_alice") });
    const a = await t.exportNow();
    await flush();
    useAuth.setState({ profile: person("user_bob") }); // the next launch belongs to somebody else
    await appRestarts(t, a.job_id, 0);
    await adoptExports({ contextFor: t.nextPage });
    expect((await whenExportEnds(a.job_id))?.state).toBe("done");
    await whenExportsSettle();
    await whenExportTelemetrySettles();
    expect(reported.at(-1)).toMatchObject({ status: "done", recovered: true, owner: "user_alice" });
  });

  describe("a finished film whose check takes a while", () => {
    const partials = (t: Awaited<ReturnType<typeof setup>>) =>
      [...t.fs.files.keys()].filter((path) => path.endsWith(".partial"));

    /** The app process's records say the encoder finished (jobs.rs `producer_complete`). */
    function madeByTheProcess(t: Awaited<ReturnType<typeof setup>>) {
      const port = t.jobs.delivery!;
      const list = port.list.bind(port);
      vi.spyOn(port, "list").mockImplementation(async () =>
        (await list()).map((record) => ({ ...record, producer_complete: true })),
      );
    }

    /** The app process's check of a film lasts until `open` is called. */
    function slowCheck(t: Awaited<ReturnType<typeof setup>>) {
      const port = t.jobs.delivery!;
      const verify = port.verify.bind(port);
      let entered!: () => void, open!: () => void;
      const checking = new Promise<void>((resolve) => (entered = resolve));
      const gate = new Promise<void>((resolve) => (open = resolve));
      const done = new Set<string>();
      vi.spyOn(port, "verify").mockImplementation(async (id) => {
        entered();
        await gate;
        const receipt = await verify(id);
        done.add(id);
        return receipt;
      });
      return { checking, open, done };
    }

    /** The last launch of the app checked the film and ended before it was saved: it lies where it was rendered. As in the app
     *  process (jobs.rs `must_play`), this launch saves it only once it has checked it itself. */
    async function filmLeft(state: "verified" | "publishing" = "verified") {
      const t = await setup();
      const id: string = (await t.exportNow()).job_id;
      await flush();
      pageCrashes(t.jobs);
      t.jobs.exit(id, 0);
      const port = t.jobs.delivery!;
      await port.verify(id);
      const restarted = await appRestarts(t, id, 0);
      // The new page's store starts with no feed of the old one's.
      useExportJob.getState().reset();
      useExportJob.setState({ live: null, finishing: {} });
      const check = slowCheck(t);
      const publish = port.publish.bind(port);
      vi.spyOn(port, "publish").mockImplementation(async (job) => {
        if (!check.done.has(job)) throw new Error("export artifact was not played through");
        return publish(job);
      });
      const list = port.list.bind(port);
      vi.spyOn(port, "list").mockImplementation(async () =>
        (await list()).map((kept) => (kept.state === "verified" ? { ...kept, state } : kept)),
      );
      return { ...t, id, ...check, restarted };
    }

    it("a quit neither stops nor waits for an export whose video is made and being checked", async () => {
      const t = await setup();
      const check = slowCheck(t);
      madeByTheProcess(t);
      const id: string = (await t.exportNow()).job_id;
      await flush();
      t.jobs.exit(id, 0);
      await check.checking;
      expect(exportsInFlight(await finishedFilms())).toBe(false);
      await stopExportsForQuit(); // returns while the check still runs
      expect(listExports().map((row) => row.job_id)).toEqual([id]);
      expect(t.jobs.killed).toEqual([]);
      check.open();
      expect((await whenExportEnds(id))?.state).toBe("done");
      await whenExportsSettle();
      expect(await t.fs.readTextFile(DEST)).toBe("a whole video");
    });

    it("is kept when the app could not check it, and Try again looks at it again instead of rendering it again", async () => {
      const t = await setup();
      madeByTheProcess(t);
      const port = t.jobs.delivery!;
      vi.spyOn(port, "verify").mockRejectedValueOnce(new Error("the drive did not answer"));
      // As the app process answers then (jobs.rs end_delivery): a made film on a drive that does not answer is not given up.
      vi.spyOn(port, "fail").mockResolvedValueOnce(false);
      const id: string = (await t.exportNow()).job_id;
      await flush();
      t.jobs.exit(id, 0);
      expect((await whenExportEnds(id))?.state).toBe("failed");
      await whenExportsSettle();
      expect(listExportRecords().find((row) => row.job_id === id)).toMatchObject({
        kept: true,
        canRetry: true,
      });
      expect(partials(t)).toHaveLength(1);
      expect(t.jobs.committed).toEqual([]);

      vi.doMock("../tools/tauri", () => ({ makeTauriContext: () => t.nextPage() }));
      try {
        await retryExport(id);
        const ended = await whenExportEnds(id);
        expect(ended?.state, ended?.error).toBe("done");
        await whenExportsSettle();
      } finally {
        vi.doUnmock("../tools/tauri");
      }
      expect(await t.fs.readTextFile(DEST)).toBe("a whole video");
      expect(t.jobs.submitted).toHaveLength(1);
      expect(listExportRecords()).toHaveLength(1);
    });

    it.each([
      { why: "another program holds the file", said: "Permission denied", kept: true },
      {
        why: "ffprobe read it and could make nothing of it",
        said: "moov atom not found",
        kept: false,
      },
    ])(
      "when the page's check fails because $why, the film is kept: $kept",
      async ({ said, kept }) => {
        const t = await setup();
        madeByTheProcess(t);
        const port = t.jobs.delivery!;
        // As the app process answers (jobs.rs end_delivery): a made film whose check could not be made is not given up.
        const fail = port.fail.bind(port);
        vi.spyOn(port, "fail").mockImplementation(async (job, options) =>
          options?.unchecked ? false : fail(job),
        );
        const { runner } = t.nextPage();
        const run = runner.run.bind(runner);
        let refused = false;
        vi.spyOn(runner, "run").mockImplementation(async (program, args, signal) => {
          const file = args.at(-1) ?? "";
          if (refused || program !== "ffprobe" || !file.endsWith(".partial"))
            return run(program, args, signal);
          refused = true;
          return { code: 1, stdout: "", stderr: `${file}: ${said}` };
        });
        const id: string = (await t.exportNow()).job_id;
        await flush();
        t.jobs.exit(id, 0);
        expect((await whenExportEnds(id))?.state).toBe("failed");
        await whenExportsSettle();
        expect(partials(t)).toHaveLength(kept ? 1 : 0);
        expect(!!listExportRecords().find((row) => row.job_id === id)?.kept).toBe(kept);
        if (!kept) return;

        vi.doMock("../tools/tauri", () => ({ makeTauriContext: () => t.nextPage() }));
        try {
          await retryExport(id);
          const ended = await whenExportEnds(id);
          expect(ended?.state, ended?.error).toBe("done");
          await whenExportsSettle();
        } finally {
          vi.doUnmock("../tools/tauri");
        }
        expect(await t.fs.readTextFile(DEST)).toBe("a whole video");
        expect(t.jobs.submitted).toHaveLength(1);
      },
    );

    it("keeps a copied library file whose destination cannot be read, and Try again saves it without copying it again", async () => {
      const t = await setup();
      madeByTheProcess(t);
      const source = "C:/source/copied.mp4";
      await t.fs.writeTextFile(source, "complete copied video");
      const original = await registerLibraryClip(
        t.store,
        await t.store.readBytes(source),
        "copied.mp4",
        "video",
        { kind: "import" },
        source,
      );
      const port = t.jobs.delivery!;
      const publish = vi
        .spyOn(port, "publish")
        .mockRejectedValue(new Error("the destination could not be read"));
      // As the app process answers then (jobs.rs end_delivery): a finished file that cannot be read is not given up.
      vi.spyOn(port, "fail").mockResolvedValue(false);
      const copies = vi.spyOn(t.fs, "copyFile");
      const copy = await submitExport({
        store: t.store,
        dependencies: [source],
        destPath: DEST,
        stagePath: `${DEST}.copy.partial`,
        filename: "proj.mp4",
        copyOf: original.id,
        run: async () => {
          throw new Error("library copy must not invoke the renderer");
        },
      });
      await whenExportsSettle();
      expect(listExportRecords().find((row) => row.job_id === copy.job_id)).toMatchObject({
        state: "failed",
        kept: true,
        canRetry: true,
      });
      expect(partials(t)).toHaveLength(1);
      expect(t.jobs.committed).toEqual([]);

      publish.mockRestore();
      vi.doMock("../tools/tauri", () => ({ makeTauriContext: () => t.nextPage() }));
      try {
        await retryExport(copy.job_id);
        const ended = await whenExportEnds(copy.job_id);
        expect(ended?.state, ended?.error).toBe("done");
        await whenExportsSettle();
      } finally {
        vi.doUnmock("../tools/tauri");
      }
      expect(await t.fs.readTextFile(DEST)).toBe("complete copied video");
      expect(copies).toHaveBeenCalledTimes(1);
      expect(listExportRecords().find((row) => row.job_id === copy.job_id)).toMatchObject({
        mediaRef: original.id,
      });
    });

    /** An export whose film was made and could not be checked, which the app process keeps (jobs.rs `end_delivery`). Each film holds
     *  the number of the encode that made it. */
    async function keptFilm(t: Awaited<ReturnType<typeof setup>>) {
      let encodes = 0;
      t.jobs.onStart = (spec) => t.fs.writeTextFile(spec.args.at(-1)!, `video ${++encodes}`);
      madeByTheProcess(t);
      const port = t.jobs.delivery!;
      vi.spyOn(port, "verify").mockRejectedValueOnce(new Error("the drive did not answer"));
      vi.spyOn(port, "fail").mockResolvedValueOnce(false);
      const id: string = (await t.exportNow()).job_id;
      await flush();
      t.jobs.exit(id, 0);
      expect((await whenExportEnds(id))?.state).toBe("failed");
      await whenExportsSettle();
      expect(listExportRecords().find((row) => row.job_id === id)).toMatchObject({ kept: true });
      return id;
    }

    async function exportAgain(t: Awaited<ReturnType<typeof setup>>, args: Record<string, string>) {
      const { runner } = t.nextPage();
      const started = (await exportTimelineTool(args, { store: t.store, runner })) as Any;
      expect(started.ok, started.error).toBe(true);
      await flush();
      return started;
    }

    async function done(t: Awaited<ReturnType<typeof setup>>, id: string) {
      t.jobs.exit(id, 0);
      const ended = await whenExportEnds(id);
      expect(ended?.state, ended?.error).toBe("done");
      await whenExportsSettle();
    }

    async function tryAgain(t: Awaited<ReturnType<typeof setup>>, id: string) {
      vi.doMock("../tools/tauri", () => ({ makeTauriContext: () => t.nextPage() }));
      try {
        await retryExport(id);
        const ended = await whenExportEnds(id);
        expect(ended?.state, ended?.error).toBe("done");
        await flush();
      } finally {
        vi.doUnmock("../tools/tauri");
      }
    }

    const BESIDE = "C:/Users/test/Downloads/proj 2.mp4";

    it.each([
      { where: "the default folder", args: {} as Record<string, string> },
      { where: "a named folder", args: { output_dir: "C:/Users/test/Downloads" } },
    ])("does not block an export to $where, which takes the next free name", async ({ args }) => {
      const t = await setup();
      await keptFilm(t);
      const started = await exportAgain(t, args);
      expect(started.saved_to).toBe("proj 2.mp4");
      await done(t, started.job_id);
      expect(await t.fs.readTextFile(BESIDE)).toBe("video 2");
      expect(await t.fs.exists(DEST)).toBe(false);
      expect(partials(t)).toHaveLength(1);
    });

    it("leaves its name to a Save As, and is then saved beside what that export saved", async () => {
      const t = await setup();
      const id = await keptFilm(t);
      const started = await exportAgain(t, { output_path: DEST });
      await done(t, started.job_id);
      expect(await t.fs.readTextFile(DEST)).toBe("video 2");

      await tryAgain(t, id);
      await whenExportsSettle();
      expect(await t.fs.readTextFile(DEST)).toBe("video 2");
      expect(await t.fs.readTextFile(BESIDE)).toBe("video 1");
      expect(listExportRecords().find((row) => row.job_id === id)).toMatchObject({
        state: "done",
        destPath: BESIDE,
        note: savedBesideNote("proj.mp4", "proj 2.mp4"),
      });
    });

    it("takes nothing from the Save As that holds its name, tried again while that export renders", async () => {
      const t = await setup();
      const id = await keptFilm(t);
      const started = await exportAgain(t, { output_path: DEST });
      await tryAgain(t, id);
      expect(isDestinationReserved(DEST)).toBe(true);
      await done(t, started.job_id);
      expect(new Set([await t.fs.readTextFile(DEST), await t.fs.readTextFile(BESIDE)])).toEqual(
        new Set(["video 1", "video 2"]),
      );
    });

    it("holds its name again when tried again and its move is under way", async () => {
      const t = await setup();
      const id = await keptFilm(t);
      const port = t.jobs.delivery!;
      const list = vi.mocked(port.list).getMockImplementation()!;
      vi.mocked(port.list).mockImplementation(async () =>
        (await list()).map((record) => ({ ...record, state: "publishing" as const })),
      );
      vi.spyOn(port, "publish").mockRejectedValue(new Error("the destination could not be read"));
      vi.spyOn(port, "fail").mockResolvedValue(false);
      expect(isDestinationReserved(DEST)).toBe(false);

      vi.doMock("../tools/tauri", () => ({ makeTauriContext: () => t.nextPage() }));
      try {
        await retryExport(id);
        expect((await whenExportEnds(id))?.state).toBe("failed");
        await whenExportsSettle();
      } finally {
        vi.doUnmock("../tools/tauri");
      }
      expect(isDestinationReserved(DEST)).toBe(true);
    });

    it("leaves its name to a Save As once its drive is back, when the drive was away as it was kept", async () => {
      const t = await setup();
      let encodes = 0;
      t.jobs.onStart = (spec) => t.fs.writeTextFile(spec.args.at(-1)!, `video ${++encodes}`);
      madeByTheProcess(t);
      const port = t.jobs.delivery!;
      let partial = "";
      vi.spyOn(port, "verify").mockRejectedValueOnce(new Error("the drive did not answer"));
      vi.spyOn(port, "fail").mockImplementationOnce(async () => {
        partial = partials(t)[0];
        await t.fs.rename(partial, "E:/away");
        return false;
      });
      const id: string = (await t.exportNow()).job_id;
      await flush();
      t.jobs.exit(id, 0);
      await whenExportEnds(id);
      await whenExportsSettle();
      await t.fs.rename("E:/away", partial);

      const started = await exportAgain(t, { output_path: DEST });
      await done(t, started.job_id);
      expect(await t.fs.readTextFile(DEST)).toBe("video 2");
      expect(await t.fs.readTextFile(partial)).toBe("video 1");
    });

    it("goes beside the name a Save As chose though its export is not admitted yet, tried again meanwhile", async () => {
      const t = await setup();
      const id = await keptFilm(t);
      const port = t.jobs.delivery!;
      const prepare = port.prepare.bind(port);
      let entered!: () => void, admit!: () => void;
      const admitting = new Promise<void>((resolve) => (entered = resolve));
      const gate = new Promise<void>((resolve) => (admit = resolve));
      vi.spyOn(port, "prepare").mockImplementationOnce(async (...args) => {
        entered();
        await gate;
        return prepare(...args);
      });
      const exporting = exportAgain(t, { output_path: DEST });
      try {
        await admitting;
        await tryAgain(t, id);
        expect(await t.fs.exists(DEST)).toBe(false);
        expect(await t.fs.readTextFile(BESIDE)).toBe("video 1");
      } finally {
        admit();
      }
      await done(t, (await exporting).job_id);
      expect(await t.fs.readTextFile(DEST)).toBe("video 2");
    });

    it("admits a Save As to its name while it is checked again, and goes beside what that export saves", async () => {
      const t = await setup();
      const id = await keptFilm(t);
      vi.mocked(t.jobs.delivery!.verify).mockRestore();
      const check = slowCheck(t);
      vi.doMock("../tools/tauri", () => ({ makeTauriContext: () => t.nextPage() }));
      try {
        await retryExport(id);
        await check.checking;
        const started = await exportAgain(t, { output_path: DEST });
        check.open();
        await done(t, started.job_id);
        expect((await whenExportEnds(id))?.state).toBe("done");
      } finally {
        check.open();
        vi.doUnmock("../tools/tauri");
      }
      await whenExportsSettle();
      expect(await t.fs.readTextFile(DEST)).toBe("video 2");
      expect(await t.fs.readTextFile(BESIDE)).toBe("video 1");
    });

    it("left by an earlier launch leaves its name to a Save As made while it is checked", async () => {
      const t = await filmLeft();
      const list = vi.mocked(t.jobs.delivery!.list);
      const asLeft = list.getMockImplementation()!;
      // As the app process (jobs.rs `set_aside`) says of a finished film an earlier launch left.
      list.mockImplementation(async () =>
        (await asLeft()).map((record) =>
          record.id === t.id ? { ...record, set_aside: true } : record,
        ),
      );
      // The harness's ffprobe reads a film's plan from the first supervisor's submissions.
      t.restarted.onStart = (spec) => {
        t.jobs.submitted.push(spec);
        return t.fs.writeTextFile(spec.args.at(-1)!, "video 2");
      };
      await adoptExports({ contextFor: t.nextPage });
      await t.checking;
      try {
        const started = await exportAgain(t, { output_path: DEST });
        t.open();
        t.restarted.exit(started.job_id, 0);
        const ended = await whenExportEnds(started.job_id);
        expect(ended?.state, ended?.error).toBe("done");
      } finally {
        t.open();
      }
      await whenExportsSettle();
      expect(await t.fs.readTextFile(DEST)).toBe("video 2");
      expect(await t.fs.readTextFile(BESIDE)).toBe("a whole video");
    });

    it("is saved, not failed, when the app process can confirm only later that its move happened", async () => {
      const t = await setup();
      const port = t.jobs.delivery!;
      const publish = port.publish.bind(port);
      let unread = 2; // the move, and the one retry of it
      vi.spyOn(port, "publish").mockImplementation(async (job) => {
        const receipt = await publish(job);
        if (unread-- > 0) throw new Error("the destination could not be read");
        return receipt;
      });
      const id: string = (await t.exportNow()).job_id;
      await flush();
      t.jobs.exit(id, 0);
      const ended = await whenExportEnds(id);
      expect(ended?.state, ended?.error).toBe("done");
      await whenExportsSettle();
      expect((await t.store.listClips()).filter((clip) => clip.path === DEST)).toHaveLength(1);
      expect(t.jobs.committed).toEqual([id]);
    });

    it("is checked by the app and saved when an older version made it and no page had checked it", async () => {
      const t = await setup();
      const id: string = (await t.exportNow()).job_id;
      await flush();
      await appRestarts(t, id, 0);
      const plan = t.jobs.submitted[0].meta.plan as { contractVersion: number };
      plan.contractVersion = RENDER_CONTRACT_VERSION - 1;
      await adoptExports({ contextFor: t.nextPage });
      const ended = await whenExportEnds(id);
      expect(ended?.state, ended?.error).toBe("done");
      await whenExportsSettle();
      expect(await t.fs.readTextFile(DEST)).toBe("a whole video");
    });

    it("left by an earlier launch is checked again before it is saved, and the card says so meanwhile", async () => {
      const t = await filmLeft();
      await adoptExports({ contextFor: t.nextPage });
      await t.checking;
      const feed = () => liveFeedOf(useExportJob.getState(), t.id);
      expect(feed() && describeLiveStatus(feed()!, Date.now())).toBe("Checking the file");
      expect(await t.fs.exists(DEST)).toBe(false);
      t.open();
      expect((await whenExportEnds(t.id))?.state).toBe("done");
      await whenExportsSettle();
      expect(await t.fs.readTextFile(DEST)).toBe("a whole video");
      expect(feed()).toBeNull();
    });

    it.each(["verified", "publishing"] as const)(
      "is saved though an older version of the app made it and checked it first (its record says %s)",
      async (state) => {
        const t = await filmLeft(state);
        const plan = t.jobs.submitted[0].meta.plan as { contractVersion: number };
        plan.contractVersion = RENDER_CONTRACT_VERSION - 1;
        t.open();
        await adoptExports({ contextFor: t.nextPage });
        const ended = await whenExportEnds(t.id);
        expect(ended?.state, ended?.error).toBe("done");
        await whenExportsSettle();
        expect(await t.fs.readTextFile(DEST)).toBe("a whole video");
        // The earlier launch's record in the project's job list stays as that launch left it.
        expect(await ledgerStatus(t.fs, t.id)).toBe("interrupted");
      },
    );

    it("is saved when its drive could not say whether it is still there", async () => {
      const t = await filmLeft();
      t.open();
      await adoptExports({
        contextFor: () => {
          const page = t.nextPage();
          // As the app's own filesystem answers then: `exists` says no, `existsSure` refuses.
          const { exists, existsSure } = page.store;
          vi.spyOn(page.store, "exists").mockImplementation(async (path) =>
            path.endsWith(".partial") ? false : exists.call(page.store, path),
          );
          vi.spyOn(page.store, "existsSure").mockImplementation(async (path) => {
            if (path.endsWith(".partial")) throw new Error("the drive did not answer");
            return existsSure.call(page.store, path);
          });
          return page;
        },
      });
      const ended = await whenExportEnds(t.id);
      expect(ended?.state, ended?.error).toBe("done");
      await whenExportsSettle();
      expect(await t.fs.readTextFile(DEST)).toBe("a whole video");
    });

    it.each([
      { film: "this page's", first: "the check" },
      { film: "this page's", first: "the Stop" },
      { film: "an earlier launch's", first: "the check" },
      { film: "an earlier launch's", first: "the Stop" },
    ])("a Stop during the check of $film film stops it when $first answers first", async (now) => {
      let t: Omit<Awaited<ReturnType<typeof filmLeft>>, "restarted">;
      if (now.film === "this page's") {
        const page = await setup();
        const check = slowCheck(page);
        t = { ...page, ...check, id: (await page.exportNow()).job_id };
        await flush();
        t.jobs.exit(t.id, 0);
      } else {
        t = await filmLeft();
        await adoptExports({ contextFor: t.nextPage });
      }
      await t.checking;
      const port = t.jobs.delivery!;
      const cancel = port.cancel.bind(port);
      vi.spyOn(port, "cancel").mockImplementation(async (id) => {
        const accepted = await cancel(id);
        if (now.first === "the check") {
          t.open();
          await flush();
        } else void flush().then(t.open);
        return accepted;
      });
      expect(cancelExport(t.id)).toBe(true);
      const ended = await whenExportEnds(t.id);
      expect(ended?.state, ended?.error).toBe("cancelled");
      await whenExportsSettle();
      expect([await t.fs.exists(DEST), partials(t)]).toEqual([false, []]);
      expect(await ledgerStatus(t.fs, t.id)).toBe(
        now.film === "this page's" ? "cancelled" : "interrupted",
      );
    });

    it("leaves alone, when it ends, the dialog of an export started while it was checked", async () => {
      const t = await filmLeft();
      await adoptExports({ contextFor: t.nextPage });
      await t.checking;
      const stop = () => undefined;
      useExportJob.getState().begin(stop);
      useExportJob.getState().attach("the export started since");
      t.open();
      expect((await whenExportEnds(t.id))?.state).toBe("done");
      await whenExportsSettle();
      const { phase, jobId, abort } = useExportJob.getState();
      useExportJob.getState().reset();
      expect({ phase, jobId, abort }).toEqual({
        phase: "preparing",
        jobId: "the export started since",
        abort: stop,
      });
    });
  });
});

// The app process keeps a record of every export until the page has finished with it, and hands each one still open to the page at every start and at every
// project opened. Whatever kept a record open (the library refused the file, the project was deleted, the file was moved, a write failed), its end is told
// once, it stops nobody from exporting there again, and only a run the app watched teaches the estimate (art-daddy/backlog#87, #365, #101).
describe("the record of an export is finished once, whatever happened in between", () => {
  type Setup = Awaited<ReturnType<typeof setup>>;
  const OLDER = DEST.replace("proj.mp4", "first.mp4");
  const LIBRARY = `${DIR}/internals/library.json`;
  const QUIET = { reported: [], told: [], learned: 0 };
  const told: SettledJob[] = [];
  let stopListening = () => {};
  beforeEach(() => {
    told.length = 0;
    stopListening = subscribeJobSettled((_dir, job) => void told.push(job));
    useExportJob.setState({ calibrations: [] });
  });
  /** What a test holds up. Let go after it as well: an export left waiting by a test that failed would hold up every test after it. */
  const held: Array<() => void> = [];
  afterEach(() => {
    for (const letGo of held.splice(0)) letGo();
    stopListening();
    reviveProjectDir(DIR);
  });

  /** The app is closed and opened again: a new page and a new run of the app process, which reads back the exports whose record is still open. The port is
   *  that record, so it is the same one. */
  async function nextLaunch(from: FakeJobs, launch: string): Promise<FakeJobs> {
    const port = from.delivery!;
    const open = (await port.list())
      .filter((d) => !d.followups_done)
      .flatMap((d) => from.view(d.id) ?? []);
    pageCrashes(from);
    const next = new FakeJobs(launch);
    next.delivery = port;
    next.onStart = from.onStart;
    for (const view of open)
      next.restoreJob({
        ...view,
        state: "exited",
        code: view.code ?? 0,
        committed: false,
        started_at: null,
        ended_at: Date.now(),
      });
    __setJobSupervisor(next);
    return next;
  }

  /** What the app does at its start and at every project opened: it takes up the records still open. Answers with everything it said or learned meanwhile. */
  async function look(t: Setup) {
    const learned = useExportJob.getState().calibrations.length;
    const said = told.length;
    const sent = reported.length;
    const adopted = await adoptExports({ contextFor: t.nextPage });
    await whenExportsSettle();
    await whenExportTelemetrySettles();
    return {
      adopted,
      rows: listExportRecords().map((r) => r.state),
      reported: reported.slice(sent),
      told: told.slice(said).map((job) => job.status),
      learned: useExportJob.getState().calibrations.length - learned,
    };
  }

  const openRecords = async (jobs: FakeJobs) =>
    (await jobs.delivery!.list()).filter((d) => !d.followups_done).map((d) => d.id);
  const projectFiles = (t: Setup, dir = DIR) =>
    [...t.fs.files.keys()].filter((file) => file.startsWith(`${dir}/`));

  async function exportToItsEnd(t: Setup, code = 0): Promise<string> {
    const a = await t.exportNow();
    await flush();
    t.jobs.exit(a.job_id, code, code ? "ffmpeg died" : "");
    await whenExportsSettle();
    await whenExportTelemetrySettles();
    return a.job_id;
  }

  /** The library already holds this very video, and its file is not there any more or is another video now: it refuses the same video again at every try. */
  async function videoAlreadyInLibrary(t: Setup, since: "moved away" | "written over") {
    await t.fs.writeTextFile(OLDER, "a whole video");
    await registerLibraryClip(
      t.store,
      await t.store.readBytes(OLDER),
      "first.mp4",
      "video",
      { kind: "import" },
      OLDER,
    );
    if (since === "moved away") await t.fs.remove(OLDER);
    else await t.fs.writeTextFile(OLDER, "another video");
  }

  /** An export the app process saved while no page was there to finish its record. */
  async function savedWithNoPage(t: Setup): Promise<string> {
    const a = await t.exportNow();
    await flush();
    pageCrashes(t.jobs);
    t.jobs.exit(a.job_id, 0);
    await t.jobs.delivery!.verify(a.job_id);
    await t.jobs.delivery!.publish(a.job_id);
    return a.job_id;
  }

  /** A new export to the same place, whose render ends when it is let. */
  async function exportThereAgain(t: Setup, supervisor: FakeJobs) {
    let finish!: () => void;
    const rendered = new Promise<void>((resolve) => (finish = resolve));
    held.push(finish);
    const stagePath = `${DEST}.again.partial`;
    const { job_id } = await submitExport({
      store: t.store,
      supervisor,
      dependencies: [],
      destPath: DEST,
      stagePath,
      filename: "proj.mp4",
      run: async () => {
        await rendered;
        await t.fs.writeTextFile(stagePath, "a newer video");
        return {};
      },
    });
    return { job_id, finish };
  }

  it.each(["moved away", "written over"] as const)(
    "an export told of once does not come back when the library cannot take its file (the same video, whose first file was %s)",
    async (since) => {
      const t = await setup();
      await videoAlreadyInLibrary(t, since);
      const id = await exportToItsEnd(t);
      expect(listExportRecords()[0]).toMatchObject({ job_id: id, state: "done" });
      expect(told).toHaveLength(1);
      expect(await openRecords(t.jobs)).toEqual([id]);
      const row = { ...listExportRecords()[0] };
      const library = await t.fs.readTextFile(LIBRARY);

      // The same run of the app opens a project: the row stays as it ended, and one the person dismissed stays away.
      expect(await look(t)).toMatchObject({ ...QUIET, rows: ["done"] });
      expect(listExportRecords()[0]).toEqual(row);
      expect(isDestinationReserved(DEST)).toBe(false);
      dismissExport(id);
      expect(await look(t)).toMatchObject({ ...QUIET, rows: [] });

      const second = await nextLaunch(t.jobs, "second launch");
      expect(await look(t)).toEqual({ ...QUIET, adopted: 1, rows: [] });
      expect(await openRecords(second)).toEqual([]);
      expect(second.forgotten).toEqual([id]);
      expect(isDestinationReserved(DEST)).toBe(false);
      expect(await ledgerStatus(t.fs, id)).toBe("done");
      expect(await t.fs.readTextFile(LIBRARY)).toBe(library);
      expect(await t.fs.readTextFile(DEST)).toBe("a whole video");

      await nextLaunch(second, "third launch");
      expect(await look(t)).toEqual({ ...QUIET, adopted: 0, rows: [] });
    },
  );

  it("the library takes, at the next launch and without a word, the file it could not read when the export ended", async () => {
    const t = await setup();
    const read = t.store.readBytes.bind(t.store);
    vi.spyOn(t.store, "readBytes").mockImplementation(async (file) => {
      if (file === DEST) throw new Error("the file is in use");
      return read(file);
    });
    const id = await exportToItsEnd(t);
    expect(await openRecords(t.jobs)).toEqual([id]);

    const second = await nextLaunch(t.jobs, "second launch");
    expect(await look(t)).toEqual({ ...QUIET, adopted: 1, rows: [] });
    expect(await openRecords(second)).toEqual([]);
    const clips = await t.nextPage().store.listClips();
    expect(clips.filter((clip) => clip.path === DEST)).toHaveLength(1);
  });

  it("an export whose project was deleted while it ran is told of once, and the project's folder is not made again", async () => {
    const t = await setup();
    const a = await t.exportNow();
    await flush();
    markProjectDirDead(DIR);
    for (const file of projectFiles(t)) t.fs.files.delete(file);
    t.jobs.exit(a.job_id, 0);
    await whenExportsSettle();
    expect(listExportRecords()[0]).toMatchObject({ state: "done" });
    expect(told).toHaveLength(1);
    expect(await openRecords(t.jobs)).toEqual([a.job_id]);

    reviveProjectDir(DIR); // a new run of the app remembers no deletion
    const second = await nextLaunch(t.jobs, "second launch");
    expect(await look(t)).toEqual({ ...QUIET, adopted: 1, rows: [] });
    expect(await openRecords(second)).toEqual([]);
    expect(isDestinationReserved(DEST)).toBe(false);
    expect(projectFiles(t)).toEqual([]);
    expect(await t.fs.readTextFile(DEST)).toBe("a whole video");
  });

  it.each([
    { render: "ended well", code: 0, end: ["done"] },
    { render: "failed", code: 1, end: [] },
  ])(
    "an export the last launch left unfinished, whose project was deleted since, is finished once and teaches nothing (its render $render)",
    async ({ code, end }) => {
      const t = await setup();
      const a = await t.exportNow();
      await flush();
      pageCrashes(t.jobs);
      t.jobs.exit(a.job_id, code);
      for (const file of projectFiles(t)) t.fs.files.delete(file);

      const second = await nextLaunch(t.jobs, "second launch");
      const first = await look(t);
      expect(first).toMatchObject({ adopted: 1, rows: end, told: end, learned: 0 });
      expect(first.reported).toEqual(
        end.map((status) => expect.objectContaining({ status, recovered: true })),
      );
      expect(listExportOutcomes().filter((outcome) => "duration_s" in outcome)).toEqual([]);
      expect(t.fs.files.has(DEST)).toBe(code === 0);
      expect(await openRecords(second)).toEqual([]);
      expect(isDestinationReserved(DEST)).toBe(false);

      await nextLaunch(second, "third launch");
      expect(await look(t)).toEqual({ ...QUIET, adopted: 0, rows: [] });
    },
  );

  it("an export is told of when its project is there and the project's record cannot be read right now", async () => {
    const t = await setup();
    await savedWithNoPage(t);
    const read = t.fs.readTextFile.bind(t.fs);
    vi.spyOn(t.fs, "readTextFile").mockImplementation(async (file) => {
      if (file.endsWith("jobs.json")) throw new Error("the file is in use");
      return read(file);
    });

    const second = await nextLaunch(t.jobs, "second launch");
    const first = await look(t);
    expect(first).toMatchObject({ adopted: 1, rows: ["done"], told: ["done"], learned: 0 });
    expect(first.reported).toEqual([expect.objectContaining({ status: "done", recovered: true })]);
    expect(await openRecords(second)).toEqual([]);
  });

  it.each([
    { then: "is still there", inLibrary: 1 },
    { then: "was moved away", inLibrary: 0 },
    { then: "was written over", inLibrary: 0 },
    { then: "was made by an older version of the app", inLibrary: 1 },
  ])(
    "an export saved as the app closed is told of once by the next launch, and its place is free for the next one (its file $then)",
    async ({ then, inLibrary }) => {
      const t = await setup();
      const id = await savedWithNoPage(t);
      if (then === "was moved away") await t.fs.remove(DEST);
      if (then === "was written over") await t.fs.writeTextFile(DEST, "the person's own video");
      if (then === "was made by an older version of the app")
        (t.jobs.submitted[0].meta.plan as Any).contractVersion = RENDER_CONTRACT_VERSION - 1;
      const there = t.fs.files.get(DEST);

      const second = await nextLaunch(t.jobs, "second launch");
      const first = await look(t);
      expect(first).toMatchObject({ adopted: 1, rows: ["done"], told: ["done"], learned: 0 });
      expect(first.reported).toEqual([
        expect.objectContaining({ status: "done", recovered: true }),
      ]);
      // It ended while the app was closed, so nobody knows how long it took, and nobody is told a number.
      expect(listExportOutcomes()[0]).toMatchObject({ job_id: id, state: "done" });
      expect(listExportOutcomes()[0]).not.toHaveProperty("duration_s");
      expect(listExportOutcomes()[0]).not.toHaveProperty("error");
      // The project's record stays as that launch left it (as for a film a later launch checks and saves).
      expect(await ledgerStatus(t.fs, id)).toBe("interrupted");
      expect(await openRecords(second)).toEqual([]);
      expect(t.fs.files.get(DEST)).toBe(there);
      const clips = await t.nextPage().store.listClips();
      expect(clips.filter((clip) => clip.path === DEST)).toHaveLength(inLibrary);
      expect(await look(t)).toEqual({ ...QUIET, adopted: 0, rows: ["done"] });

      expect(isDestinationReserved(DEST)).toBe(false);
      const again = await exportThereAgain(t, second);
      again.finish();
      const ended = await whenExportEnds(again.job_id);
      expect(ended?.state, ended?.error).toBe("done");
      // Beside the file the person has there, when there is one (nothing is replaced unasked).
      expect(await t.fs.readTextFile(ended!.destPath)).toBe("a newer video");
      expect(ended!.destPath === DEST).toBe(there === undefined);
      expect(t.fs.files.get(DEST)).toBe(there ?? "a newer video");
    },
  );

  it.each(["project opened", "launch"] as const)(
    "a failure told of once is not told again by the next %s",
    async (next) => {
      const t = await setup();
      vi.spyOn(t.jobs.delivery!, "complete").mockResolvedValueOnce(false);
      const id = await exportToItsEnd(t, 1);
      expect(listExportRecords()[0]).toMatchObject({ job_id: id, state: "failed" });
      expect(told).toHaveLength(1);
      expect(await openRecords(t.jobs)).toEqual([id]);
      const row = { ...listExportRecords()[0] };

      const same = next === "project opened";
      const jobs = same ? t.jobs : await nextLaunch(t.jobs, "second launch");
      expect(await look(t)).toEqual({ ...QUIET, adopted: 1, rows: same ? ["failed"] : [] });
      if (same) expect(listExportRecords()[0]).toEqual(row);
      expect(await openRecords(jobs)).toEqual([]);
      expect(isDestinationReserved(DEST)).toBe(false);
      expect(await ledgerStatus(t.fs, id)).toBe("failed");
    },
  );

  it("finishing an old record does not free the place an export running now is to be saved in", async () => {
    const t = await setup();
    await videoAlreadyInLibrary(t, "moved away");
    const id = await exportToItsEnd(t);
    expect(await openRecords(t.jobs)).toEqual([id]);
    const again = await exportThereAgain(t, t.jobs);
    expect(isDestinationReserved(DEST)).toBe(true);

    await adoptExports({ contextFor: t.nextPage });
    await flush();
    expect(isDestinationReserved(DEST)).toBe(true);
    again.finish();
    const ended = await whenExportEnds(again.job_id);
    await whenExportsSettle();
    expect(await t.fs.readTextFile(ended!.destPath)).toBe("a newer video");
    expect(isDestinationReserved(DEST)).toBe(false);
  });

  it("an export the last launch saved leaves its place free while its record is being finished, and does not free it for the next one", async () => {
    const t = await setup();
    const id = await savedWithNoPage(t);
    const second = await nextLaunch(t.jobs, "second launch");
    const page = t.nextPage();
    const read = page.store.readBytes.bind(page.store);
    let entered!: () => void;
    let release!: () => void;
    const reading = new Promise<void>((resolve) => (entered = resolve));
    const gate = new Promise<void>((resolve) => (release = resolve));
    held.push(release);
    vi.spyOn(page.store, "readBytes").mockImplementation(async (file) => {
      entered();
      await gate;
      return read(file);
    });
    await adoptExports({ contextFor: () => page });
    await reading;
    // That it was told is on record before the library reads the whole file: a close now tells nobody again.
    expect((await second.delivery!.list()).find((d) => d.id === id)?.told).toBe(true);
    const again = await exportThereAgain(t, second);
    release();
    await vi.waitFor(async () => expect(await openRecords(second)).toEqual([again.job_id]));
    expect(listExportRecords().find((r) => r.job_id === id)?.state).toBe("done");
    expect(isDestinationReserved(DEST)).toBe(true);
    again.finish();
    const ended = await whenExportEnds(again.job_id);
    await whenExportsSettle();
    expect(await t.fs.readTextFile(ended!.destPath)).toBe("a newer video");
    expect(isDestinationReserved(DEST)).toBe(false);
  });

  // A "Save somewhere else" copy of a kept film carries `copyOf: "kept:<the film's job>"`, which is no library file.
  it("a kept film's copy the library refused at first is registered by the next look, never given its own kept: id", async () => {
    const t = await setup();
    const source = `${DIR}/.kept-film.partial`;
    await t.fs.writeTextFile(source, "a whole video");
    const id = await (
      await openProjectJobs(t.store)
    ).begin({ kind: "export", tool: "export", label: "kept copy", session: t.jobs.launch });
    await t.jobs.delivery!.prepare(id, DIR, `${DEST}.copy.partial`, DEST, {
      kind: "copy",
      path: source,
      media_ref: "kept:film-1",
    });
    const library = await import("../tools/import");
    vi.spyOn(library, "registerLibraryClip").mockRejectedValueOnce(new Error("project closed"));
    pageCrashes(t.jobs);
    expect(await adoptExports({ contextFor: t.nextPage })).toBe(1);
    await whenExportEnds(id);
    await whenExportsSettle();
    expect(await openRecords(t.jobs)).toEqual([id]);

    await look(t);
    const row = listExportRecords().find((record) => record.job_id === id)!;
    expect(row).toMatchObject({ state: "done" });
    expect((await t.store.listClips()).map((clip) => clip.id)).toContain(row.mediaRef);
    expect(await openRecords(t.jobs)).toEqual([]);
  });

  /** An earlier launch of the app ended with a finished film that nobody saved and a record that does not say anybody was told of it. */
  async function filmUnsaved(t: Setup, state: "verified" | "publishing" | "prepared") {
    const id: string = (await t.exportNow()).job_id;
    await flush();
    pageCrashes(t.jobs);
    t.jobs.exit(id, 0);
    const port = t.jobs.delivery!;
    if (state !== "prepared") await port.verify(id);
    const list = port.list.bind(port);
    vi.spyOn(port, "list").mockImplementation(async () =>
      (await list()).map((record) => ({
        ...record,
        producer_complete: true,
        ...(state === "publishing" && record.state === "verified" ? { state } : {}),
      })),
    );
    return { id, port };
  }

  // A version before "told" was on record kept a film it could not save and wrote `failed` in its project's record. Nothing was saved and nothing was said of
  // its end, so a later version saves it. Only an export the person cancelled is let go of (art-daddy/backlog#87).
  it.each([
    ["verified", "failed"],
    ["publishing", "failed"],
    ["prepared", "failed"],
    ["verified", "cancelled"],
  ] as const)(
    "a film an older version kept (%s; its project says %s) is closed unsaved only when the person cancelled it",
    async (state, written) => {
      const t = await setup();
      const { id, port } = await filmUnsaved(t, state);
      const list = vi.mocked(port.list).getMockImplementation()!;
      vi.mocked(port.list).mockImplementation(async () =>
        (await list()).map(({ told: _told, ...record }) => record),
      );
      await (await JobLedger.open(t.store)).settle(id, { status: written });
      const next = await nextLaunch(t.jobs, "second launch");
      const saved = written === "failed";
      expect(await look(t)).toMatchObject({ rows: saved ? ["done"] : [] });
      expect(t.fs.files.get(DEST)).toBe(saved ? "a whole video" : undefined);
      expect(await openRecords(next)).toEqual([]);
    },
  );

  // A project on a drive that is out, its video saved somewhere that is not: the video is saved all the same, and the project hears of it when its drive is
  // back (art-daddy/backlog#87).
  it.each(["verified", "prepared"] as const)(
    "a %s film reaches its destination while the drive of its project is out, and its project takes it in later",
    async (state) => {
      const dir = "E:/projects/proj";
      const t = await setup(false, dir);
      const { id } = await filmUnsaved(t, state);
      let out = true;
      const reach = (file: string) => {
        if (out && file.startsWith("E:")) throw new Error("the drive is not there");
      };
      const exists = t.fs.existsSure.bind(t.fs);
      vi.spyOn(t.fs, "existsSure").mockImplementation(async (file) => (reach(file), exists(file)));
      const read = t.fs.readTextFile.bind(t.fs);
      vi.spyOn(t.fs, "readTextFile").mockImplementation(async (file) => (reach(file), read(file)));
      const next = await nextLaunch(t.jobs, "second launch");

      expect(await look(t)).toMatchObject({ rows: ["done"], told: ["done"] });
      expect(t.fs.files.get(DEST)).toBe("a whole video");
      expect(await openRecords(next)).toEqual([id]);

      out = false;
      expect(await look(t)).toMatchObject({ told: [] });
      const clips = await t.nextPage().store.listClips();
      expect(clips.filter((clip) => clip.path === DEST)).toHaveLength(1);
      expect(await openRecords(next)).toEqual([]);
    },
  );

  // One whose end was told does wait for its project: there is nothing left to save, and nothing is said of it twice.
  it("a film already saved waits for the drive of its project", async () => {
    const t = await setup(false, "E:/projects/proj");
    const { id, port } = await filmUnsaved(t, "verified");
    await port.publish(id);
    const exists = t.fs.existsSure.bind(t.fs);
    vi.spyOn(t.fs, "existsSure").mockImplementation(async (file) => {
      if (file.startsWith("E:")) throw new Error("the drive is not there");
      return exists(file);
    });
    const next = await nextLaunch(t.jobs, "second launch");
    expect(await look(t)).toMatchObject({ rows: [], told: [] });
    expect(await openRecords(next)).toEqual([id]);
  });
});

describe("the runner that hands ffmpeg to the app process", () => {
  const base = (): CommandRunner & { ran: string[] } => {
    const ran: string[] = [];
    return {
      ran,
      run: async (program) => {
        ran.push(program);
        return { code: 0, stdout: "probe", stderr: "" };
      },
    };
  };
  let jobs: FakeJobs;
  beforeEach(() => {
    jobs = new FakeJobs();
  });

  // The app's ffmpeg rules are applied where the job is started (tauri.ts launchSpec; its test walks
  // every program a job may run), so the export hands over its command as it built it.
  it("hands its first ffmpeg to the app as a job, and runs everything else itself", async () => {
    const b = base();
    const r = supervisedRunner(b, jobs, { id: "j1", lane: "export", meta: {} });
    const args = ["-i", "a.wav", "-c:a", "aac", "-ar", "16000", "out.partial"];
    const done = r.run("ffmpeg", args);
    await flush();
    expect(jobs.submitted.map((s) => [s.program, s.args])).toEqual([["ffmpeg", args]]);
    jobs.exit("j1", 0);
    expect((await done).code).toBe(0);
    await r.run("ffprobe", []);
    await r.run("ffmpeg", []);
    expect([jobs.submitted.length, b.ran]).toEqual([1, ["ffprobe", "ffmpeg"]]);
  });

  it("hands every render step to one native job without executing intermediate ffmpegs on the page", async () => {
    const b = base();
    const r = supervisedRunner(b, jobs, { id: "j1", lane: "export", meta: { kind: "export" } });
    const done = r.runSequence!(
      [
        { args: ["first.nut"], duration: 2 },
        { args: ["second.nut"], duration: 3 },
        { args: ["final.partial"], duration: 5 },
      ],
      undefined,
      "C:/scratch/parts",
    );
    await flush();
    expect(jobs.submitted).toHaveLength(1);
    expect(jobs.submitted[0]).toMatchObject({
      id: "j1",
      args: ["first.nut"],
      steps: [["second.nut"], ["final.partial"]],
      cwd: "C:/scratch/parts",
      meta: { scratch: "C:/scratch/parts" },
    });
    expect(b.ran).toEqual([]);
    jobs.exit("j1", 0);
    expect(await done).toMatchObject({ code: 0 });
  });

  it("forwards progress, carries its scratch dir with the job, and reports how it ended", async () => {
    const r = supervisedRunner(base(), jobs, {
      id: "j1",
      lane: "export",
      meta: { kind: "export" },
    });
    const seen: string[] = [];
    const done = r.run("ffmpeg", ["-i", "x", "o"], undefined, "C:/scratch/caps-1", (c) =>
      seen.push(c),
    );
    await flush();
    expect(jobs.submitted[0].cwd).toBe("C:/scratch/caps-1");
    expect(jobs.submitted[0].meta).toEqual({ kind: "export", scratch: "C:/scratch/caps-1" });
    jobs.stdout("j1", "out_time_ms=1000\n");
    jobs.exit("j1", 3, "No such filter");
    const res = await done;
    expect(seen).toEqual(["out_time_ms=1000\n"]);
    expect(res).toEqual({ code: 3, stdout: "out_time_ms=1000\n", stderr: "No such filter" });
  });

  it("is cancelled by its signal: the job is killed and the run reads cancelled", async () => {
    const r = supervisedRunner(base(), jobs, { id: "j1", lane: "export", meta: {} });
    const stop = new AbortController();
    const done = r.run("ffmpeg", ["-i", "x", "o"], stop.signal);
    await flush();
    stop.abort();
    expect(await done).toMatchObject({ code: -1, stderr: "cancelled" });
    expect(jobs.killed).toEqual(["j1"]);
  });

  it("still kills a job cancelled while it was being handed over", async () => {
    jobs.slowSubmit = true;
    const r = supervisedRunner(base(), jobs, { id: "j1", lane: "export", meta: {} });
    const stop = new AbortController();
    const done = r.run("ffmpeg", ["-i", "x", "o"], stop.signal);
    stop.abort(); // before the supervisor has the job
    expect(await done).toMatchObject({ code: -1, stderr: "cancelled" });
    expect(jobs.killed).toEqual(["j1"]);
  });

  it("leaves everything but the encode on the page's runner", async () => {
    const b = base();
    const r = supervisedRunner(b, jobs, { id: "j1", lane: "export", meta: {} });
    expect((await r.run("ffprobe", ["-i", "o"])).stdout).toBe("probe");
    const enc = r.run("ffmpeg", ["-i", "x", "o"]);
    await flush();
    jobs.exit("j1", 0);
    await enc;
    expect((await r.run("ffmpeg", ["-i", "o", "-f", "null", "-"])).stdout).toBe("probe");
    expect(b.ran).toEqual(["ffprobe", "ffmpeg"]);
    expect(jobs.submitted).toHaveLength(1);
  });
});
