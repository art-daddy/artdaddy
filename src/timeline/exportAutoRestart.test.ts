// 3b, stage 1: when the PC itself ran short of memory early in an export, the app starts the export again by itself, once,
// one rung gentler (exportRestart.ts decides; exportQueue.ts runs it; exportAttempts.ts keeps it one export for the person
// and the assistant). These drive the real export tool and the real queue against FakeJobs, which plays the app process.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createHash } from "node:crypto";
import { createElement } from "react";
import { __resetExportFlags, __setExportFlag } from "../api/exportFlags";
import ExportCard from "../components/ExportCard";
import ExportDialog from "../components/ExportDialog";
import { useAuth } from "../store/auth";
import { useBrandingSwitches } from "../store/brandingSwitches";
import { useEditor } from "../store/editor";
import { liveFeedOf, useExportJob } from "../store/exportJob";
import {
  __resetExportQuestions,
  answerQuestion,
  mountQuestionHost,
  useExportQuestions,
} from "../store/exportQuestionHost";
import { __setExportConfirmationForTests } from "../lib/confirm";
import { JobLedger } from "../project/jobLedger";
import {
  answerRead,
  EVERY_READ_FILES,
  FAILED_READ,
  followsWay,
  placeEveryRead,
  READ_KINDS,
  READ_NAMES,
  readKindOf,
  type ReadKind,
  type Way,
} from "../test/exportReadKit";
import { FakeJobs } from "../test/fakeJobs";
import { withoutKeptGraph } from "../test/keptGraph";
import { AMF_B_FRAME_WARNING, FAILURE_TEXTS, H264_SLICES_WARNING } from "../test/failureTexts";
import { findClipById, MemFs, registerTestDocument, resetTestDocuments } from "../test/timelineKit";
import { agentToolContext } from "../tools/agentStore";
import { importMediaTool } from "../tools/import";
import type { CommandResult, CommandRunner } from "../tools/command";
import type { ClientToolContext } from "../tools/context";
import { runProjectMutation } from "../tools/coordinator";
import { __resetProjectJobs } from "../tools/genJobs";
import {
  __resetJobSupervisor,
  __setJobSupervisor,
  EXPORT_PROTOCOL_VERSION,
  jobSupervisor,
  type JobSpec,
} from "../tools/jobSupervisor";
import { joinPath, ProjectStoreAccess } from "../tools/store";
import type { BrandingSwitches } from "./brandingChoice";
import { findChip, markChipSuspect } from "./chipTest";
import { __resetDecodedFrames } from "./decodedFrames";
import { ctxApplyOp, ensureTimeline, loadTimeline } from "./engine";
import { chipVideoArgs, FAST_DEFAULT_SECONDS } from "./exportEncoder";
import { attempts, ID_ENTRY_POINTS } from "./exportAttempts";
import { exportTool } from "./exportItems";
import { promiseLineOf, promiseMultipleOf } from "./exportOptions";
import {
  __resetExportQueue,
  cancelExport,
  dismissExport,
  isDestinationReserved,
  keepGoingOnLongExport,
  keepWaitingOnExport,
  listExportRecords,
  listExports,
  localDeliveryPort,
  manageExportsTool,
  offerExportRetry,
  restartDecisions,
  restartWords,
  retryExport,
  submitExport,
  waitForExports,
  whenExportEnds,
  whenExportTelemetrySettles,
  whenExportsSettle,
} from "./exportQueue";
import { LEAN_FLAG_NAMES } from "./leanOptions";
import { setCanvasTool } from "./ops";
import { __resetPictureChanges } from "./pictureChanges";
import { addClipsTool } from "./placement";
import { buildRenderCommand, exportTimelineTool, queueRenderJob, stagingPathFor } from "./render";
import { producedFraction } from "./exportRestart";
import { failureOf } from "./exportWords";
import ownWords from "./__fixtures__/failedStepOwnWords.json";
import warned from "./__fixtures__/failedStepEvidence.json";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

const reported = vi.hoisted(() => [] as Record<string, unknown>[]);
vi.mock("../api/exportEvents", () => ({
  reportExport: async (event: Record<string, unknown>) => {
    reported.push(event);
  },
}));
// The app's resource folder holds the brand's files (exportReadKit.ts `BRAND_DIR`), and nothing is fetched from the server.
vi.mock("@tauri-apps/api/path", () => ({ resolveResource: async () => "/res/brand" }));
// The server's export policy for the signed-in account (null: no answer, the full branding).
const policy = vi.hoisted(() => ({ answer: null as Record<string, unknown> | null }));
vi.mock("../api/auth", async (importOriginal) => {
  const real = await importOriginal<typeof import("../api/auth")>();
  return { ...real, fetchExportPolicy: vi.fn(async () => policy.answer) };
});
vi.mock("./brandRecovery", () => ({ recoverBrandAsset: vi.fn(async () => null) }));
vi.mock("./chipTest", async (importOriginal) => {
  const real = await importOriginal<typeof import("./chipTest")>();
  return {
    ...real,
    findChip: vi.fn(async () => ({ chip: null, events: [] })),
    markChipSuspect: vi.fn(),
  };
});
// The desktop app's IPC, played by a test that drives the app's own supervisor (jobSupervisor.ts): `handle` answers a command it knows (and
// undefined for one it does not, which goes on as it would anywhere else), `listen` the supervisor's events, and `duringLaunch` is told each
// time the supervisor prepares a launch of a command (tauri.ts `launchSpec`). All three are cleared before every test.
const bridge = vi.hoisted(() => ({
  handle: null as null | ((cmd: string, args: Any) => Promise<unknown> | undefined),
  listen: null as null | ((event: string, fn: (e: { payload: unknown }) => void) => () => void),
  duringLaunch: null as null | (() => void),
}));
vi.mock("@tauri-apps/api/core", async (importOriginal) => {
  const real = await importOriginal<typeof import("@tauri-apps/api/core")>();
  return {
    ...real,
    invoke: (cmd: string, args?: Any, options?: Any) =>
      bridge.handle?.(cmd, args ?? {}) ?? real.invoke(cmd, args, options),
  };
});
vi.mock("@tauri-apps/api/event", async (importOriginal) => {
  const real = await importOriginal<typeof import("@tauri-apps/api/event")>();
  return {
    ...real,
    listen: async (event: string, fn: Any, options?: Any) =>
      bridge.listen ? bridge.listen(event, fn) : real.listen(event, fn, options),
  };
});
vi.mock("../tools/tauri", async (importOriginal) => {
  const real = await importOriginal<typeof import("../tools/tauri")>();
  return {
    ...real,
    launchSpec: async (...args: Parameters<typeof real.launchSpec>) => {
      bridge.duringLaunch?.();
      return real.launchSpec(...args);
    },
  };
});

// What the PC says about itself, as the pre-start check and the decision to start again read it.
const GIB = 1024 ** 3;
const pc = vi.hoisted(() => ({
  available: null as number | null,
  destinationFree: null as number | null,
  // The longest an export may run, which the pre-start check needs before it judges an export "long" or "slow" (a heads-up).
  executionSeconds: null as number | null,
  // Holds ONE call to the PC's resources: the n-th since `calls` was last reset (0: none). The decision to start again
  // reads them once and the new export's pre-start check reads them again, so holding the second one holds the restart
  // before it asks for its destination.
  calls: 0,
  holdCall: 0,
  hold: null as Promise<void> | null,
}));
// The client send of the restart facts is a constant that is false until the owner approves the privacy text (rule
// E3b-18); the tests that pin what the report will say once it is true switch it here.
const held = vi.hoisted(() => ({ send: false }));
// What the decision to start again was shown, one entry per failure of an export this page started (refused or not).
const decided = vi.hoisted(() => [] as Array<Record<string, unknown>>);
vi.mock("./exportRestart", async (importOriginal) => {
  const real = await importOriginal<typeof import("./exportRestart")>();
  return {
    ...real,
    decideRestart: (...args: Parameters<typeof real.decideRestart>) => {
      decided.push(args[0] as unknown as Record<string, unknown>);
      return real.decideRestart(...args);
    },
    get SEND_RESTART_FACTS() {
      return held.send;
    },
  };
});
vi.mock("../platform/host", async (importOriginal) => {
  const real = await importOriginal<typeof import("../platform/host")>();
  return {
    ...real,
    resolveExportResources: vi.fn(async () => {
      pc.calls++;
      if (pc.holdCall > 0 && pc.calls === pc.holdCall && pc.hold) await pc.hold;
      return {
        total_memory_bytes: null,
        available_memory_bytes: pc.available,
        scratch_free_bytes: null,
        destination_free_bytes: pc.destinationFree,
        budgets: { memoryBytes: null, temporaryBytes: null, executionSeconds: pc.executionSeconds },
        adapters: [],
      };
    }),
  };
});

beforeEach(() => {
  reported.length = 0;
  decided.length = 0;
  useAuth.setState({ profile: null });
  policy.answer = null;
  pc.available = 8 * GIB;
  pc.destinationFree = null;
  pc.executionSeconds = null;
  pc.calls = 0;
  pc.holdCall = 0;
  pc.hold = null;
  held.send = false;
  bridge.handle = null;
  bridge.listen = null;
  bridge.duringLaunch = null;
});

class Fs extends MemFs {
  /** Says, for every check of whether a file is there as it starts, whether it never answers (a drive that stopped answering). */
  hangs: (path: string) => boolean = () => false;
  async exists(p: string): Promise<boolean> {
    if (this.hangs(joinPath(p))) return new Promise<boolean>(() => undefined);
    return super.exists(p);
  }
  /** Told of every ranged read of a file (a still's own bytes) as it starts, and says whether it answers or never does. */
  range: (path: string) => Way = () => "answer";
  async readRange(p: string, offset: number, maxBytes: number): Promise<Uint8Array> {
    const way = this.range(p);
    if (way === "fail") throw new Error(`EIO ${p}`);
    if (way !== "answer") return new Promise<Uint8Array>(() => undefined);
    return (await this.readBytes(p)).subarray(offset, offset + maxBytes);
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

const DIR = "C:/proj";
const DEST = "C:/Users/test/Downloads/proj.mp4";
const settleTick = () => new Promise((r) => setTimeout(r, 0));
async function flush(n = 20) {
  for (let i = 0; i < n; i++) await settleTick();
}

async function setup(
  shape: {
    opaque?: boolean;
    /** Every read of an export's preparation (exportReadKit.ts): the project gets a zoomed clip, a plain one, a GIF, a HEIF photo, a music clip
     *  and the brand's files, and each read answers (as ffmpeg would), fails, or never answers whatever its signal says, as `ways` says. `seen`
     *  gets each read that did not answer, with the signal its command was given (none for a still's bytes). */
    every?: {
      ways: Record<ReadKind, Way>;
      seen: { kind: ReadKind; signal?: AbortSignal }[];
    };
  } = {},
) {
  const fs = new Fs();
  const store = new ProjectStoreAccess(DIR, fs);
  registerTestDocument(DIR);
  await ensureTimeline(store);
  let jobs: FakeJobs | undefined;
  const every = shape.every;
  if (every)
    fs.range = (path) => {
      if (joinPath(path) !== EVERY_READ_FILES.gif || every.ways.bytes === "answer") return "answer";
      every.seen.push({ kind: "bytes" });
      return every.ways.bytes;
    };
  const runner: CommandRunner = {
    run: async (program, args, signal): Promise<CommandResult> => {
      const spec = jobs?.submitted.find((submitted) => submitted.meta.stagePath === args.at(-1));
      const kind = every && !spec ? readKindOf(program, args) : null;
      if (every && kind !== null) {
        const way = followsWay(kind, args) ? every.ways[kind] : "answer";
        if (way !== "answer") {
          every.seen.push({ kind, signal });
          return way === "fail" ? { ...FAILED_READ } : new Promise<CommandResult>(() => undefined);
        }
        if (kind !== "source") return answerRead(fs, kind, program, args);
      }
      if (program === "ffprobe") {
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
                // What fix 4's reader of a source asks (sourceFacts.ts): an opaque picture.
                ...(!spec && shape.opaque ? { pix_fmt: "yuv420p", codec_name: "h264" } : {}),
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
  if (every) {
    // A push-in on the first clip, which the lean paths' probe asks about, and a plain clip after it, which fix 4 asks about.
    const zoomed = (await ctxApplyOp({ store, runner }, "give the clip a zoom", (timeline) => {
      const clip = timeline.tracks.flatMap((track) => track.clips ?? [])[0];
      Object.assign(findClipById(timeline, String(clip.id)), {
        fit: "cover",
        transform: {
          position: { x: 0.5, y: 0.5 },
          scale: [
            { t: 0, v: 1 },
            { t: 60, v: 1.2 },
          ],
        },
      });
      return {};
    })) as Any;
    expect(zoomed.ok, JSON.stringify(zoomed)).toBe(true);
    await addClipsTool(
      { entries: [{ media_ref: "b.mp4", timeline_in: 60, timeline_out: 120 }] },
      { store, runner },
    );
    await placeEveryRead({ store, runner }, fs, 120);
  }
  jobs = new FakeJobs();
  jobs.delivery = localDeliveryPort(store);
  jobs.onStart = (spec) => fs.writeTextFile(spec.args[spec.args.length - 1], "a whole video");
  __setJobSupervisor(jobs);
  const base: ClientToolContext = { store, runner };
  const exportNow = async (name?: string) =>
    (await exportTimelineTool(
      name ? { name } : {},
      agentToolContext(base, new AbortController().signal),
    )) as Any;
  // The same request from an outside assistant (MCP). The pre-start check warns such a request before a long or slow export;
  // the menu's own request is not warned, because the dialog has just shown the estimate (exportQuestions.ts).
  const exportFromAssistant = async (name?: string) =>
    (await exportTimelineTool(
      name ? { name } : {},
      agentToolContext({ ...base, surface: "mcp" }, new AbortController().signal),
    )) as Any;
  const nextPage = () => ({ store: new ProjectStoreAccess(DIR, fs), runner });
  return { fs, store, jobs, exportNow, exportFromAssistant, nextPage };
}

afterEach(async () => {
  vi.useRealTimers();
  cleanup();
  await resetTestDocuments();
  // A test that failed half way leaves exports running: they are cancelled, and the wait is bounded, so one failure does
  // not stall every test after it.
  for (const open of listExports()) cancelExport(open.job_id, "app");
  await Promise.race([whenExportsSettle(), new Promise((resolve) => setTimeout(resolve, 4_000))]);
  __resetExportQueue();
  __resetProjectJobs();
  __resetJobSupervisor();
  // What the PC has learned from the exports of one test must not decide the next one's pre-start check.
  useExportJob.setState({ calibrations: [] });
  useEditor.setState({ projectId: null, store: null });
  for (const flag of [
    "auto_restart",
    "memory_restart",
    "plan_rung",
    "restart_streamed",
    "idle_rule",
    "segments",
  ] as const)
    __setExportFlag(flag, true);
});

/** What the app process prints of an export whose workers held `peak` bytes at most. */
const resident = (peak: number): string =>
  `native render resident: ${JSON.stringify({ sampled_peak: peak, workers_at_peak: [] })}\n`;
/** The PC really ran out: the system ended the export's worker for lack of memory (Linux's out-of-memory killer, macOS's memory
 *  kill). The app stops no export for memory itself (the owner, 16 Dec 2026). */
const KILLED = "native render failed: worker exited with signal: 9 (SIGKILL)\n";
const SHORT = resident(1.2 * GIB) + KILLED;
/** One block of ffmpeg's `-progress` output: the render has made `frame` pictures, `outMs` of the video. */
const progressBlock = (frame: number, outMs: number): string =>
  `frame=${frame}\nfps=30\nout_time_us=${outMs * 1000}\nspeed=1.0x\nprogress=continue\n`;

const rungOf = (spec: { meta: Record<string, unknown> }): number =>
  ((spec.meta.telemetry as Any).plan?.rung ?? 0) as number;
const story = (report: Any): string[] =>
  (report.trace as Any[]).map((e) => (e.v ? `${e.e}:${e.v}` : e.e));
const outcomes = async (jobId?: string): Promise<Any[]> =>
  ((await manageExportsTool({ action: "list", ...(jobId ? { job_id: jobId } : {}) })) as Any)
    .exports as Any[];

/** Holds the new export's start at the moment its delivery intent is prepared, which comes only after the app has decided to
 *  start the export again and put it through the pre-start check: the gap in which the first attempt's row says it is
 *  starting again. `arm()` just before the first attempt fails; `release()` lets the start go on. */
function holdTheRestart(t: { jobs: FakeJobs }) {
  let armed = false;
  let held = false;
  let open!: () => void;
  const gate = new Promise<void>((resolve) => (open = resolve));
  const delivery = t.jobs.delivery!;
  const prepare = delivery.prepare.bind(delivery);
  delivery.prepare = async (...args) => {
    if (armed && !held) {
      held = true;
      await gate;
    }
    return prepare(...args);
  };
  return { arm: () => (armed = true), release: () => open() };
}

/** An export that failed for lack of memory and was started again by the app, now running as its second attempt. */
async function restarted() {
  const t = await setup();
  const first = await t.exportNow();
  await flush();
  t.jobs.exit(first.job_id, -1, SHORT);
  await flush(40);
  expect(t.jobs.submitted).toHaveLength(2);
  return { t, first: first.job_id as string, second: t.jobs.submitted[1].id };
}

/** The app's supervisor over `jobs`, as the desktop app makes it (jobSupervisor.ts: it prepares each launch, `bridge.duringLaunch`, and loads
 *  its IPC before it hands a job over), its IPC answered by `jobs`, and every submission its IPC sends, in order. */
async function overIpc(jobs: FakeJobs) {
  const sent: { cmd: string; spec: JobSpec }[] = [];
  const delivery = jobs.delivery!;
  bridge.handle = (cmd, args) => {
    const id = String(args.id);
    switch (cmd) {
      case "jobs_launch_id":
        return jobs.launchId();
      case "jobs_export_protocol":
        return Promise.resolve(EXPORT_PROTOCOL_VERSION);
      case "jobs_submit":
      case "jobs_submit_sequence": {
        // As it crosses to the app process: a copy.
        const spec = JSON.parse(JSON.stringify(args.spec)) as JobSpec;
        sent.push({ cmd, spec });
        return jobs.submit(spec);
      }
      case "jobs_kill":
        return jobs.kill(id);
      case "jobs_list":
        return jobs.list();
      case "jobs_commit":
        return jobs.commit(id);
      case "jobs_forget":
        return jobs.forget(id);
      case "jobs_stage_render_scratch":
        return delivery.stageScratch(id, args.files, args.fonts);
      case "jobs_prepare_export":
        return delivery.prepare(
          id,
          args.projectDir,
          args.stagePath,
          args.destPath,
          args.source,
          args.replace,
          args.restartOf,
        );
      case "jobs_verify_export":
        return delivery.verify(id);
      case "jobs_publish_export":
        return delivery.publish(id, args.replace);
      case "jobs_cancel_export":
        return delivery.cancel(id);
      case "jobs_fail_export":
        return delivery.fail(id);
      case "jobs_claim_export_name":
        return delivery.claim(args.token, args.destPath);
      case "jobs_release_export_name":
        return delivery.release(args.token);
      case "jobs_export_told":
        return delivery.told(id);
      case "jobs_complete_export":
        return delivery.complete(id);
      case "jobs_copy_export":
        return delivery.copy(id);
      case "jobs_export_intents":
        return delivery.list();
    }
    return undefined;
  };
  bridge.listen = (event, fn) =>
    event === "jobs:changed"
      ? jobs.subscribe((view) => fn({ payload: view }))
      : event === "jobs:stdout"
        ? jobs.subscribe(
            () => undefined,
            (id, chunk) => fn({ payload: { id, chunk } }),
          )
        : () => undefined;
  // The page finds the app's supervisor only inside the desktop app.
  const previous = Object.getOwnPropertyDescriptor(window, "__TAURI_INTERNALS__");
  Object.defineProperty(window, "__TAURI_INTERNALS__", { configurable: true, value: {} });
  try {
    __resetJobSupervisor();
    const sup = await jobSupervisor();
    expect(sup, "the desktop app's own supervisor").not.toBeNull();
    expect(sup).not.toBe(jobs);
    __setJobSupervisor(sup);
  } finally {
    if (previous) Object.defineProperty(window, "__TAURI_INTERNALS__", previous);
    else delete (window as Any).__TAURI_INTERNALS__;
  }
  return sent;
}

describe("the app starts an export again by itself when the PC ran short of memory", () => {
  it("replays the journey: the PC ran short early, the same export starts one rung gentler, and it is one export to everyone", async () => {
    const t = await setup();
    const first = await t.exportNow();
    await flush();
    t.jobs.exit(first.job_id, -1, SHORT);
    await flush(40);

    // The failed attempt is gone from the card and the queue, and a new one runs a rung gentler.
    expect(t.jobs.submitted).toHaveLength(2);
    const [before, after] = t.jobs.submitted;
    expect(after.id).not.toBe(before.id);
    expect([rungOf(before), rungOf(after)]).toEqual([0, 1]);
    expect(listExportRecords().map((r) => r.job_id)).toEqual([after.id]);
    expect(listExportRecords()[0]).toMatchObject({
      state: "running",
      rung: 1,
      attempt: 2,
      restarted: "gentler_setting",
      restartReason: "memory_short",
    });
    expect(listExportRecords()[0].restarting).toBeUndefined();
    expect(restartDecisions().map((d) => d.record)).toEqual(["eligible"]);
    // What the decision was shown: the system ended it for memory, no stop for standing still, and its output not at its cap. Its words do not name the chip.
    expect(restartDecisions()[0].failure).toEqual({
      code: "memory_limit",
      guard: "os",
      stopKind: null,
      stopSeconds: null,
      chipCaused: false,
      outputCap: false,
      diskFull: false,
    });

    // The assistant holds the first id and sees one export, running, on its second attempt: not a failure and not two.
    const rows = await outcomes();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      job_id: first.job_id,
      state: "running",
      attempt: 2,
      restarted: "gentler_setting",
    });
    expect(rows[0].note).toMatch(/same job_id/);
    expect(rows[0]).not.toHaveProperty("failure_code");
    expect(await outcomes(after.id)).toHaveLength(1);
    expect(listExports().map((e) => e.job_id)).toEqual([after.id]);

    t.jobs.exit(after.id, 0);
    // Waiting on the id the assistant holds ends with the second attempt.
    expect(await whenExportEnds(first.job_id)).toMatchObject({ job_id: after.id, state: "done" });
    await whenExportsSettle();
    await whenExportTelemetrySettles();
    expect(await t.fs.exists(DEST)).toBe(true);
    expect(isDestinationReserved(DEST)).toBe(false);
    const done = await outcomes();
    expect(done).toHaveLength(1);
    expect(done[0]).toMatchObject({ job_id: first.job_id, state: "done", attempt: 2 });

    // Each attempt told the truth about itself; neither carries the restart (the client send is held).
    expect(reported.map((r) => r.status)).toEqual(["failed", "done"]);
    expect(reported[0]).toMatchObject({ limit: "os" });
    expect(story(reported[0])).toContain("guard_tripped:os_refusal");
    for (const report of reported) {
      expect(story(report)).not.toContain("retry:app");
      expect(story(report)).not.toContain("retry:try_again");
    }
    // Nothing left behind: the one file, no staging leftovers.
    const names = [...t.fs.files.keys()].filter((key) =>
      key.startsWith("C:/Users/test/Downloads/"),
    );
    expect(names).toEqual([DEST]);
  });

  it("does not start again when the person had already asked it to stop", async () => {
    const t = await setup();
    const first = await t.exportNow();
    await flush();
    expect(cancelExport(first.job_id, "person_card")).toBe(true);
    await flush(40);
    expect(await whenExportEnds(first.job_id)).toMatchObject({ state: "cancelled" });
    expect(t.jobs.submitted).toHaveLength(1);
    expect(restartDecisions()).toEqual([]);
  });

  it("gives the export it starts again no leave to replace a file saved while the first one rendered", async () => {
    const t = await setup();
    const reel = "C:/Users/test/Downloads/reel.mp4";
    const first = (await exportTimelineTool(
      { output_path: reel },
      agentToolContext(
        { store: t.store, runner: t.nextPage().runner },
        new AbortController().signal,
      ),
    )) as Any;
    expect(first.ok, first.error).toBe(true);
    await flush();
    await t.fs.writeTextFile(reel, "another app's film");
    t.jobs.exit(first.job_id, -1, SHORT);
    await flush(40);
    expect(t.jobs.submitted).toHaveLength(2);
    t.jobs.exit(t.jobs.submitted[1].id, 0);
    await whenExportsSettle();
    expect(await t.fs.readTextFile(reel)).toBe("another app's film");
    expect(await t.fs.readTextFile("C:/Users/test/Downloads/reel 2.mp4")).toBe("a whole video");
  });

  it("goes only once: a second failure of the new attempt is final, and the person's Try again is one click from there", async () => {
    const { t, first, second } = await restarted();
    t.jobs.exit(second, -1, SHORT);
    await flush(40);
    expect(t.jobs.submitted).toHaveLength(2); // no third attempt by itself
    expect(restartDecisions().map((d) => d.record)).toEqual(["eligible", "second"]);
    const [row] = listExportRecords();
    expect(row).toMatchObject({ job_id: second, state: "failed", attempt: 2, canRetry: true });
    const listed = await outcomes();
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({
      job_id: first,
      state: "failed",
      failure_code: "memory_limit",
      attempt: 2,
    });

    // Try again, from the id the assistant holds or the one the card holds: a new export one rung gentler again.
    await retryExport(first);
    await flush(40);
    expect(t.jobs.submitted).toHaveLength(3);
    expect(rungOf(t.jobs.submitted[2])).toBe(2);
    expect(listExportRecords().map((r) => r.job_id)).toEqual([t.jobs.submitted[2].id]);
    expect(listExportRecords()[0].attempt).toBeUndefined(); // a new request, a new export
    t.jobs.exit(t.jobs.submitted[2].id, 0);
    await whenExportsSettle();
  });

  it("starts again even when the record of the failed attempt's end cannot be written: nothing between the decision and the start may strand it", async () => {
    // The project's job record never rejects at the end of a job (best effort by contract), so this is a fault put in under the contract: a
    // restart that is registered and never started would leave the row "starting again" for good, with a Cancel that has nothing to reach.
    const ends = vi
      .spyOn(JobLedger.prototype, "settle")
      .mockRejectedValueOnce(new Error("the record could not be written"));
    try {
      const t = await setup();
      const first = await t.exportNow();
      await flush();
      t.jobs.exit(first.job_id, -1, SHORT);
      await flush(40);
      await expect(ends.mock.results[0].value).rejects.toThrow("could not be written");
      expect(t.jobs.submitted).toHaveLength(2);
      expect(listExportRecords().map((r) => r.job_id)).toEqual([t.jobs.submitted[1].id]);
      expect(listExportRecords()[0]).toMatchObject({
        state: "running",
        attempt: 2,
        restarted: "gentler_setting",
      });
      expect(listExportRecords()[0].restarting).toBeUndefined();
      t.jobs.exit(t.jobs.submitted[1].id, 0);
      expect(await whenExportEnds(first.job_id)).toMatchObject({ state: "done" });
      await whenExportsSettle();
    } finally {
      ends.mockRestore();
    }
  });

  describe("a Cancel", () => {
    it.each([
      ["from the card", (id: string) => cancelExport(id, "person_card")],
      [
        "from the assistant",
        async (id: string) =>
          ((await manageExportsTool({ action: "cancel", job_id: id })) as Any).cancelled,
      ],
    ] as const)("in the gap before it starts stops it for good, %s", async (_who, cancel) => {
      const t = await setup();
      const gate = holdTheRestart(t);
      const first = await t.exportNow();
      await flush();
      gate.arm();
      t.jobs.exit(first.job_id, -1, SHORT);
      await flush(40);

      // The row is working on it: still the same export, not a failure, and still listed for a quit to cancel.
      expect(listExportRecords()).toHaveLength(1);
      expect(listExportRecords()[0]).toMatchObject({
        job_id: first.job_id,
        state: "running",
        restarting: "Starting again on a gentler setting…",
      });
      expect(listExports()).toEqual([
        { job_id: first.job_id, filename: "proj.mp4", state: "running" },
      ]);
      expect((await outcomes())[0]).toMatchObject({ state: "running", restarting: true });
      expect((await outcomes())[0]).not.toHaveProperty("failure_code");

      expect(await cancel(first.job_id)).toBeTruthy();
      gate.release();
      expect(await whenExportEnds(first.job_id)).toMatchObject({ state: "cancelled" });
      await whenExportsSettle();
      expect(t.jobs.submitted).toHaveLength(1); // the restart never started
      expect(await t.fs.exists(DEST)).toBe(false);
      expect(isDestinationReserved(DEST)).toBe(false);
      expect(listExports()).toEqual([]);
      expect((await outcomes())[0]).toMatchObject({ job_id: first.job_id, state: "cancelled" });
    });

    it("in the gap, by the quit: the window's close cancels every open export, and the one that is starting again is among them", async () => {
      const t = await setup();
      const gate = holdTheRestart(t);
      const first = await t.exportNow();
      await flush();
      gate.arm();
      t.jobs.exit(first.job_id, -1, SHORT);
      await flush(40);
      expect(listExports()).toHaveLength(1);
      // What App.tsx does when the window is closed: no canceller named, so the app's own.
      for (const open of listExports()) cancelExport(open.job_id);
      gate.release();
      expect(await whenExportEnds(first.job_id)).toMatchObject({ state: "cancelled" });
      await whenExportsSettle();
      expect(t.jobs.submitted).toHaveLength(1); // nothing was started after the quit
      expect(listExports()).toEqual([]);
      expect(isDestinationReserved(DEST)).toBe(false);
      expect(
        [...t.fs.files.keys()].filter((key) => key.startsWith("C:/Users/test/Downloads/")),
      ).toEqual([]);
    });

    it("in the last moment before the new attempt exists, after every other look at the request, still stops it for good", async () => {
      const t = await setup();
      const first = await t.exportNow();
      await flush();
      // The Cancel lands where nothing but the registry can still refuse the new attempt: after its last look at the
      // person's request, in the same turn as the moment it would become the export's next attempt.
      const link = attempts.link.bind(attempts);
      const landing = vi.spyOn(attempts, "link").mockImplementation((prev, next, kind, meta) => {
        cancelExport(first.job_id, "person_card");
        return link(prev, next, kind, meta);
      });
      try {
        t.jobs.exit(first.job_id, -1, SHORT);
        await flush(40);
        expect(landing).toHaveBeenCalledTimes(1);
        expect(await whenExportEnds(first.job_id)).toMatchObject({ state: "cancelled" });
        await whenExportsSettle();
      } finally {
        landing.mockRestore();
      }
      expect(t.jobs.submitted).toHaveLength(1); // the new attempt never ran
      expect(await t.fs.exists(DEST)).toBe(false);
      expect(isDestinationReserved(DEST)).toBe(false);
      expect(listExports()).toEqual([]);
      expect(
        [...t.fs.files.keys()].filter((key) => key.startsWith("C:/Users/test/Downloads/")),
      ).toEqual([]);
      expect((await outcomes())[0]).toMatchObject({ job_id: first.job_id, state: "cancelled" });
      expect((await outcomes())[0]).not.toHaveProperty("failure_code");
    });

    it.each(["first", "second"] as const)(
      "after it started reaches the new attempt, by the id %s attempt holds",
      async (holder) => {
        const { t, first, second } = await restarted();
        expect(cancelExport(holder === "first" ? first : second, "person_card")).toBe(true);
        expect(await whenExportEnds(first)).toMatchObject({ job_id: second, state: "cancelled" });
        await whenExportsSettle();
        expect(t.jobs.killed).toEqual([second]);
        expect(t.jobs.submitted).toHaveLength(2);
        expect(await t.fs.exists(DEST)).toBe(false);
      },
    );
  });

  describe("does nothing new when it is not the case", () => {
    const failsWith = async (
      arrange: () => void,
      stderr: string,
      record: string | null,
      options: { code?: string; during?: () => void } = {},
    ) => {
      const t = await setup();
      arrange();
      const first = await t.exportNow();
      await flush();
      options.during?.();
      t.jobs.exit(first.job_id, -1, stderr);
      await flush(40);
      // Exactly what happens today: the failure shows, nothing else was started, Try again is there.
      expect(t.jobs.submitted).toHaveLength(1);
      expect(listExportRecords().map((r) => r.job_id)).toEqual([first.job_id]);
      expect(listExportRecords()[0]).toMatchObject({ state: "failed", canRetry: true });
      expect(listExportRecords()[0].restarting).toBeUndefined();
      expect((await outcomes())[0]).toMatchObject({
        job_id: first.job_id,
        state: "failed",
        failure_code: options.code ?? "memory_limit",
      });
      expect(restartDecisions().map((d) => d.record)).toEqual(record === null ? [] : [record]);
      await whenExportEnds(first.job_id);
      await whenExportsSettle();
      await whenExportTelemetrySettles();
      expect(reported.map((r) => r.status)).toEqual(["failed"]); // no refusal report for a restart nobody asked for
    };

    it("when a quarter of the project was already made: too late to be worth it", async () => {
      await failsWith(() => undefined, SHORT, "late", {
        during: () => useExportJob.getState().update({ fraction: 0.5 }),
      });
    });

    it.each(["auto_restart", "memory_restart"] as const)(
      "when the app's switch for it is off (%s)",
      async (flag) => {
        await failsWith(() => __setExportFlag(flag, false), SHORT, "flag_off");
      },
    );

    it("when the export reached its own ceiling, not the PC's (no table of measured routes yet)", async () => {
      await failsWith(
        () => undefined,
        `${resident(3.6 * GIB)}native render failed: render resident memory budget exceeded: sampled=3865470566, limit=3758096384\n`,
        "no_route",
      );
    });

    it("when the PC cannot say how much memory it has: there is nothing to bet on", async () => {
      await failsWith(() => void (pc.available = null), SHORT, "pc_short");
    });

    it("when the gentler setting would not fit what the PC has now", async () => {
      await failsWith(() => undefined, SHORT, "pc_short", {
        during: () => void (pc.available = 0.3 * GIB),
      });
    });

    it("when the export has no gentler setting to go to (the switch for settings is off)", async () => {
      await failsWith(() => __setExportFlag("plan_rung", false), SHORT, "no_route");
    });

    it("when it did not fail for lack of memory", async () => {
      await failsWith(() => undefined, "native render failed: ffmpeg exited with code 1\n", null, {
        code: "render_failed",
      });
    });
  });

  // The owner, 16 Dec 2026: "dont pause exports on low memory, let the pc handle it". The restart is asked nothing at its door about
  // memory, however short of it the PC still is by the check's own measure: it starts, and the PC handles it.
  it("does not ask the person anything, and is not refused at its door for memory: the restart starts", async () => {
    const t = await setup();
    const first = await t.exportNow();
    await flush();
    // What this PC has learned since: the export needs more memory than the PC has free for the gentler setting, which the
    // pre-start check of the new export asked the person about until 0.32.0 (and so refused the restart).
    const descriptor = (t.jobs.submitted[0].meta.telemetry as Any).calibration;
    useExportJob.getState().rememberCalibration({
      ...descriptor,
      elapsedSeconds: 60,
      finalBytes: 10_000_000,
      memoryBytes: 6 * GIB,
      temporaryBytes: 1_000_000,
    });
    pc.available = 3 * GIB;
    t.jobs.exit(first.job_id, -1, SHORT);
    await flush(40);
    expect(restartDecisions().map((d) => d.record)).toEqual(["eligible"]);
    expect(t.jobs.submitted).toHaveLength(2);
    expect(rungOf(t.jobs.submitted[1])).toBeGreaterThan(0); // gentler than the setting that failed
    t.jobs.exit(t.jobs.submitted[1].id, 0);
    expect(await whenExportEnds(first.job_id)).toMatchObject({ state: "done" });
    await whenExportsSettle();
  });

  // A heads-up (the export is expected to take a while) is not a shortage: the person was told, continued, and the export ran
  // short of memory a moment later. Asking again, with nobody there, would end the one chance to finish by itself.
  describe("a heads-up from the pre-start check", () => {
    /** Teaches the PC that an export of this project takes more than twice the video's length, so a request from an assistant
     *  is warned before it starts ("slow"). The descriptor is the one this project's own export is made under. */
    async function teachSlow(t: Awaited<ReturnType<typeof setup>>) {
      pc.executionSeconds = 28800;
      const warm = await t.exportFromAssistant("warm");
      await flush();
      const descriptor = (t.jobs.submitted[0].meta.telemetry as Any).calibration;
      cancelExport(warm.job_id, "app");
      await whenExportsSettle();
      useExportJob.getState().rememberCalibration({
        ...descriptor,
        elapsedSeconds: 60,
        finalBytes: 100,
        memoryBytes: 100,
        temporaryBytes: 10,
      });
    }

    it("is not asked again when the person already continued past it: the restart goes ahead", async () => {
      const t = await setup();
      const told: string[] = [];
      __setExportConfirmationForTests(async (message) => {
        told.push(message);
        return "continue";
      });
      await teachSlow(t);
      const first = await t.exportFromAssistant();
      await flush();
      expect(told).toHaveLength(1);
      expect(told[0]).toMatch(/more than twice as long as the video/);
      t.jobs.exit(first.job_id, -1, SHORT);
      await flush(40);
      expect(told).toHaveLength(1); // nobody was asked a second time
      expect(restartDecisions().map((d) => d.record)).toEqual(["eligible"]);
      expect(t.jobs.submitted).toHaveLength(3); // the first export of this test's own project (cancelled), the failed one, the new attempt
      expect(rungOf(t.jobs.submitted[2])).toBe(1);
      t.jobs.exit(t.jobs.submitted[2].id, 0);
      expect(await whenExportEnds(first.job_id)).toMatchObject({ state: "done" });
      await whenExportsSettle();
    });

    it("is not refused for a heads-up about time the person was never shown: the restart goes ahead, and nobody is asked", async () => {
      const t = await setup();
      const told: string[] = [];
      __setExportConfirmationForTests(async (message) => {
        told.push(message);
        return "continue";
      });
      pc.executionSeconds = 28800;
      const first = await t.exportFromAssistant(); // nothing is known yet about how long this takes: no heads-up
      await flush();
      expect(told).toEqual([]);
      const descriptor = (t.jobs.submitted[0].meta.telemetry as Any).calibration;
      // What this PC measured since: more than twice the video's length, which the pre-start check would warn a request from an assistant about ("slow").
      useExportJob.getState().rememberCalibration({
        ...descriptor,
        elapsedSeconds: 60,
        finalBytes: 100,
        memoryBytes: 100,
        temporaryBytes: 10,
      });
      t.jobs.exit(first.job_id, -1, SHORT);
      await flush(40);
      expect(told).toEqual([]); // the restart did not ask either
      expect(t.jobs.submitted).toHaveLength(2);
      expect(rungOf(t.jobs.submitted[1])).toBe(1);
      expect(restartDecisions().map((d) => d.record)).toEqual(["eligible"]);
      t.jobs.exit(t.jobs.submitted[1].id, 0);
      expect(await whenExportEnds(first.job_id)).toMatchObject({ state: "done" });
      await whenExportsSettle();
    });

    it("still refuses when the check has a heads-up that is not about time and the person was never shown it", async () => {
      const t = await setup();
      const told: string[] = [];
      __setExportConfirmationForTests(async (message) => {
        told.push(message);
        return "continue";
      });
      pc.executionSeconds = 28800;
      const first = await t.exportFromAssistant(); // nothing is known yet about how long this takes: no heads-up
      await flush();
      expect(told).toEqual([]);
      const descriptor = (t.jobs.submitted[0].meta.telemetry as Any).calibration;
      useExportJob.getState().rememberCalibration({
        ...descriptor,
        elapsedSeconds: 60,
        finalBytes: 100,
        memoryBytes: 100,
        temporaryBytes: 10,
      });
      // The longest an export is planned for is now shorter than what this PC measured: the restart's pre-start check finds a
      // known problem, and a restart never asks, so it is refused at the door (this refusal on time is left as it was).
      pc.executionSeconds = 30;
      t.jobs.exit(first.job_id, -1, SHORT);
      await flush(40);
      expect(told).toEqual([]); // the restart did not ask either
      expect(t.jobs.submitted).toHaveLength(1);
      expect(restartDecisions().map((d) => d.record)).toEqual(["eligible", "refused_at_door"]);
      expect(listExportRecords()[0]).toMatchObject({ job_id: first.job_id, state: "failed" });
      await whenExportsSettle();
    });

    it("still refuses for that heads-up after the person continued past another one in the message box: a Continue there on a heads-up is no Start anyway", async () => {
      const t = await setup();
      const told: string[] = [];
      __setExportConfirmationForTests(async (message) => {
        told.push(message);
        return "continue";
      });
      try {
        await teachSlow(t);
        const first = await t.exportFromAssistant();
        await flush();
        expect(told).toHaveLength(1);
        expect(told[0]).toMatch(/more than twice as long as the video/);
        // A known problem the person was never shown: the longest an export is planned for is now shorter than what this PC measured.
        pc.executionSeconds = 30;
        t.jobs.exit(first.job_id, -1, SHORT);
        await flush(40);
        expect(told).toHaveLength(1); // the restart did not ask
        expect(restartDecisions().map((d) => d.record)).toEqual(["eligible", "refused_at_door"]);
        expect(t.jobs.submitted).toHaveLength(2); // the first export of this test's own project (cancelled) and the failed one
        expect(listExportRecords().find((r) => r.job_id === first.job_id)).toMatchObject({
          state: "failed",
        });
        await whenExportsSettle();
      } finally {
        __setExportConfirmationForTests(null);
      }
    });
  });

  it("does not take a file another request took in the gap: the restart is refused at the door and the failure stands", async () => {
    const t = await setup();
    const first = await t.exportNow();
    await flush();
    // The destination is released with the failed attempt; the restart asks for it again a moment later, after its own
    // pre-start check. Another request reserves it in between.
    let letGo!: () => void;
    pc.hold = new Promise<void>((resolve) => (letGo = resolve));
    pc.calls = 0;
    pc.holdCall = 2; // 1: the decision reads the PC; 2: the new export's pre-start check
    t.jobs.exit(first.job_id, -1, SHORT);
    await flush(40);
    expect(listExportRecords()[0]).toMatchObject({
      job_id: first.job_id,
      restarting: expect.any(String),
    });
    expect(isDestinationReserved(DEST)).toBe(false);
    const other = await t.exportNow();
    await flush();
    expect(isDestinationReserved(DEST)).toBe(true);
    letGo();
    await flush(40);
    expect(restartDecisions().map((d) => d.record)).toEqual(["eligible", "refused_at_door"]);
    // The failure shows as it would have, the other request is the one that runs, and nothing was started for the restart.
    expect(listExportRecords().find((r) => r.job_id === first.job_id)).toMatchObject({
      state: "failed",
      canRetry: true,
    });
    expect(listExportRecords().find((r) => r.job_id === first.job_id)?.restarting).toBeUndefined();
    expect(t.jobs.submitted.map((s) => s.id)).toEqual([first.job_id, other.job_id]);
    t.jobs.exit(other.job_id, 0);
    expect((await whenExportEnds(other.job_id))?.state).toBe("done");
    await whenExportsSettle();
    expect(await t.fs.exists(DEST)).toBe(true);
    expect(isDestinationReserved(DEST)).toBe(false);
  });

  it("does not put a newer project into an export it started again: an edit during the minutes of the first attempt refuses the restart", async () => {
    const t = await setup();
    const first = await t.exportNow();
    await flush();
    // The person edits while the first attempt runs; it then runs short of memory.
    await addClipsTool(
      { entries: [{ media_ref: "a.mp4", timeline_in: 60, timeline_out: 120 }] },
      t.nextPage(),
    );
    t.jobs.exit(first.job_id, -1, SHORT);
    await flush(40);
    expect(t.jobs.submitted).toHaveLength(1);
    expect(listExportRecords()[0]).toMatchObject({ job_id: first.job_id, state: "failed" });
    expect(restartDecisions().map((d) => d.record)).toEqual(["eligible", "edited"]);
    await whenExportsSettle();
    await whenExportTelemetrySettles();
    expect(reported.map((r) => r.status)).toEqual(["failed"]);
  });

  it.each([
    ["export stopped: it made no new picture for 15 min although the PC stayed busy (stalled)", 0],
    ["export stopped: it made no progress for 3 min (stalled)", 1],
  ] as const)(
    "Try again after the app stopped an export (%s) starts at rung %i",
    async (message, expected) => {
      const t = await setup();
      const first = await t.exportNow();
      await flush();
      t.jobs.exit(first.job_id, -1, `native render failed: ${message}\n`);
      await whenExportEnds(first.job_id);
      await retryExport(first.job_id);
      await flush(30);
      expect(t.jobs.submitted).toHaveLength(2);
      expect(rungOf(t.jobs.submitted[1])).toBe(expected);
      t.jobs.exit(t.jobs.submitted[1].id, 0);
      await whenExportsSettle();
    },
  );
});

// The app's own stop for standing still used to end an export through the same controller a Cancel does, and what the decision
// to start again was shown had to tell the two apart. Since 2 Dec 2026 the app never stops an export for making no progress: it
// asks the person (art-daddy/backlog#286). Nothing it does by itself ends such a run, so no restart is decided for it, and the
// person's Stop is a Cancel, which no reason starts again.
describe("an export that stands still is asked about, never stopped: no restart is decided for it, and the person's Stop is a Cancel", () => {
  const block = (frame: number, outMs: number) =>
    `frame=${frame}\nfps=30\nout_time_us=${outMs * 1000}\nspeed=1.0x\nprogress=continue\n`;

  it("runs on past three minutes and past its ceiling with nothing decided, and ends cancelled when the person stops it", async () => {
    vi.useFakeTimers({ now: 1_000_000 });
    try {
      const t = await setup();
      const sub = await submitExport({
        store: t.store,
        supervisor: t.jobs,
        via: "chat",
        dependencies: [],
        destPath: DEST,
        stagePath: `${DEST}.partial`,
        filename: "proj.mp4",
        meta: {
          duration_s: 2,
          width: 1080,
          height: 1920,
          fps: 30,
          quality: "medium",
          project_id: "",
          plan: { rung: 0, max_rung: 2, ladder: [0, 1, 2] } as Any,
        },
        run: async (signal, id) => {
          await t.jobs.submit({ id, lane: "export", program: "ffmpeg", args: ["x"], meta: {} });
          t.jobs.stdout(id, block(6, 200)); // one picture, then nothing
          await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve()));
          t.jobs.exit(id, 255, "");
          throw new Error("ffmpeg render failed (code=255)");
        },
      });
      offerExportRetry(sub.job_id, async () => ({ ok: false, error: "not started in this test" }));
      const record = () => listExportRecords().find((r) => r.job_id === sub.job_id);
      await vi.advanceTimersByTimeAsync(185_000); // 0.29.1 stopped it here as 0.27.0 did
      expect(record()).toMatchObject({ state: "running" });
      await vi.advanceTimersByTimeAsync(720_000); // past the ceiling, where the person is asked
      expect(useExportJob.getState().live?.asking).toBe(true);
      expect(record()).toMatchObject({ state: "running" });
      expect(decided).toHaveLength(0);
      expect(cancelExport(sub.job_id, "person_card")).toBe(true);
      await whenExportsSettle();
      expect(record()).toMatchObject({ state: "cancelled" });
      expect(decided).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

// The client send of what the app did (rule E3b-18) is held until the owner approves the one privacy text. What a report
// says is what leaves the computer, so both states are pinned from the reports themselves.
describe("what the reports say of an export the app started again", () => {
  const block = (frame: number, outMs: number) =>
    `frame=${frame}\nfps=30\nout_time_us=${outMs * 1000}\nspeed=1.0x\nprogress=continue\n`;
  const eventsOf = (report: Any, name: string): Any[] =>
    (report.trace as Any[]).filter((e) => e.e === name);

  /** The export runs short of memory a tenth of the way in and is started again; the second attempt ends well. */
  async function aTenthInThenRestarted() {
    const t = await setup();
    const first = await t.exportNow();
    await flush();
    t.jobs.stdout(first.job_id, block(6, 200)); // 200 ms of the project's 2 s
    await flush();
    const percent = Math.round((useExportJob.getState().live?.fraction ?? 0) * 100);
    t.jobs.exit(first.job_id, -1, SHORT);
    await flush(40);
    expect(t.jobs.submitted).toHaveLength(2);
    t.jobs.exit(t.jobs.submitted[1].id, 0);
    await whenExportsSettle();
    await whenExportTelemetrySettles();
    expect(reported.map((r) => r.status)).toEqual(["failed", "done"]);
    return { failed: reported[0], restarted: reported[1], percent };
  }

  it("says nothing of the restart while the send is held: no retry event, no percent in the outcome", async () => {
    const { failed, restarted, percent } = await aTenthInThenRestarted();
    expect(percent).toBeGreaterThan(0); // the run really was part-way, so a percent that is not sent is a held one
    expect(eventsOf(failed, "retry")).toEqual([]);
    expect(eventsOf(restarted, "retry")).toEqual([]);
    expect(eventsOf(failed, "outcome")[0]).toMatchObject({ v: "failed" });
    expect(eventsOf(failed, "outcome")[0].m ?? 0).toBe(0);
    expect(eventsOf(restarted, "outcome")[0].m ?? 0).toBe(0);
  });

  it("says, once the send is approved, that the app started the export again, from which setting to which, and how far along it was", async () => {
    held.send = true;
    const { failed, restarted, percent } = await aTenthInThenRestarted();
    // The restarted export's report carries the restart; the failed attempt's report does not: it ended before the
    // decision, and it is not the one that was started by the app.
    expect(eventsOf(failed, "retry")).toEqual([]);
    expect(eventsOf(restarted, "retry")).toEqual([
      expect.objectContaining({ v: "app", n: 0, m: 1 }),
    ]);
    // How far along the export was, on every report that says how it ended.
    expect(eventsOf(failed, "outcome")[0]).toMatchObject({ v: "failed", m: percent });
    expect(eventsOf(restarted, "outcome")[0]).toMatchObject({ v: "done", m: 100 });
  });
});

// Lane L3's lean render paths (Phase 3a): a person's Try again after a failure of an export that ran one builds 0.27.0's recipe
// (ExportRecord.lean, ExportRetry.plain): the click says the person saw it fail. The app's own restart does not. It starts only
// for a PC that ran short of memory, and its rule (E3b-09) is that lean stays lean and plain stays plain: one change at a time keeps
// a second failure attributable. So it asks for the gentler setting and for no change of recipe; if that attempt fails too, the
// person's Try again is the one that goes to 0.27.0's recipe.
describe("an export the app starts again after one that ran a lean render path", () => {
  const KILLED_ERROR = KILLED.trim();
  async function failsShort(
    lean: { readonly ran: readonly string[]; readonly kept: readonly string[] } | undefined,
  ) {
    const t = await setup();
    const asked: Any[] = [];
    let go!: () => void;
    const held = new Promise<void>((resolve) => (go = resolve));
    const sub = await submitExport({
      store: t.store,
      supervisor: t.jobs,
      via: "chat",
      dependencies: [],
      destPath: DEST,
      stagePath: `${DEST}.partial`,
      filename: "proj.mp4",
      meta: {
        duration_s: 2,
        width: 1080,
        height: 1920,
        fps: 30,
        quality: "medium",
        project_id: "",
        plan: { rung: 0, max_rung: 2, ladder: [0, 1, 2], ...(lean ? { lean } : {}) } as Any,
      },
      run: async (_signal, id) => {
        await t.jobs.submit({ id, lane: "export", program: "ffmpeg", args: ["x"], meta: {} });
        await held;
        t.jobs.exit(id, -1, SHORT);
        throw new Error(KILLED_ERROR);
      },
    });
    offerExportRetry(sub.job_id, async (minRung, from, options) => {
      asked.push({ minRung, from, ...options });
      return { ok: false, error: "not started in this test" };
    });
    go();
    await flush(40);
    return { t, sub, asked };
  }

  it.each([
    ["a lean path ran", { ran: ["fades"], kept: [] }],
    ["every clip kept 0.27.0's recipe", { ran: [], kept: ["flag_off"] }],
    ["no lean path was in play", undefined],
  ] as const)(
    "goes one rung gentler and asks for no change of recipe when %s",
    async (_what, lean) => {
      const { sub, asked } = await failsShort(lean);
      expect(listExportRecords().find((r) => r.job_id === sub.job_id)).toBeDefined();
      expect(asked).toHaveLength(1);
      expect(asked[0]).toMatchObject({
        minRung: 1,
        from: 0,
        restart: { kind: "auto", from: sub.job_id },
      });
      expect(asked[0]).not.toHaveProperty("plain");
      await whenExportsSettle();
    },
  );
});

// What the person reads on the card while all of that happens: it is one export, never a failure and a new export side by side.
describe("what the person sees on the card of an export the app started again", () => {
  const status = () => screen.getByTestId("export-card-status").textContent;
  const settle = () =>
    act(async () => {
      await flush(40);
    });
  const open = async () => {
    const t = await setup();
    useEditor.setState({ projectId: "p", store: t.store });
    return t;
  };

  it("says it is starting again, then which attempt it is and why, and what to do when that one runs short again", async () => {
    const t = await open();
    const gate = holdTheRestart(t);
    const first = await t.exportNow();
    await flush();
    const { container } = render(createElement(ExportCard));
    expect(screen.getByText("Exporting “proj.mp4”")).toBeVisible();

    gate.arm();
    t.jobs.exit(first.job_id, -1, SHORT);
    await settle();
    // The gap: still the one export, not a failure, and it can still be cancelled.
    expect(status()).toBe("Starting again on a gentler setting…");
    expect(screen.queryByText("Export stopped")).toBeNull();
    expect(screen.getByRole("button", { name: "cancel proj.mp4" })).toBeVisible();

    gate.release();
    await settle();
    // The new attempt is the same export, said to be the second, and why.
    expect(screen.getByText("Exporting “proj.mp4” · attempt 2")).toBeVisible();
    expect(screen.getByTestId("export-card-restarted").textContent).toMatch(
      /^Started again on a gentler setting because your PC ran short of memory\./,
    );
    expect(screen.queryByText("Export stopped")).toBeNull();

    // It ran short again: said in words for that, with Try again, and nothing starts a third time by itself.
    t.jobs.exit(t.jobs.submitted[1].id, -1, SHORT);
    await settle();
    expect(screen.getByText("Export stopped")).toBeVisible();
    expect(screen.getByText(/even on a lighter setting/)).toBeVisible();
    expect(screen.getByRole("button", { name: "try again proj.mp4" })).toBeVisible();
    expect(t.jobs.submitted).toHaveLength(2);
    // Nothing on the card promises a speed or a picture.
    expect(container.textContent).not.toMatch(/faster|identical|same quality|pixel|lossless/i);
  });

  it("is stopped for good by the card's own Cancel while it is starting again", async () => {
    const t = await open();
    const gate = holdTheRestart(t);
    const first = await t.exportNow();
    await flush();
    render(createElement(ExportCard));
    gate.arm();
    t.jobs.exit(first.job_id, -1, SHORT);
    await settle();
    expect(status()).toBe("Starting again on a gentler setting…");

    fireEvent.click(screen.getByRole("button", { name: "cancel proj.mp4" }));
    gate.release();
    await settle();
    expect(screen.getByText("Export cancelled")).toBeVisible();
    expect(screen.queryByText(/attempt 2/)).toBeNull();
    expect(t.jobs.submitted).toHaveLength(1);
  });

  // The Export dialog holds the id its export was given, the first attempt's, for the whole export; the queue lists the live
  // attempt. An export the app started again that waits behind another export must still be found in line, or the dialog
  // would show the percent of whichever export is rendering.
  it("tells the Export dialog where the export waits once it was started again behind another one", async () => {
    const t = await open();
    const first = await t.exportNow();
    await flush();
    const other = await t.exportNow("other"); // waits behind the first
    await flush();
    t.jobs.exit(first.job_id, -1, SHORT); // the first runs short: the other takes the turn, the new attempt queues behind it
    await settle();
    expect(t.jobs.submitted).toHaveLength(3);
    expect(t.jobs.view(other.job_id)?.state).toBe("running");
    expect(t.jobs.view(t.jobs.submitted[2].id)?.state).toBe("queued");

    useExportJob.getState().begin(null);
    act(() => useExportJob.getState().attach(first.job_id));
    render(createElement(ExportDialog, { open: true, onCancel: () => {}, onStart: () => {} }));
    expect(screen.getByTestId("export-status").textContent).toBe("Waiting · 1st in line");

    t.jobs.exit(other.job_id, 0);
    await settle();
    t.jobs.exit(t.jobs.submitted[2].id, 0);
    await whenExportsSettle();
  });
});

// Every function that takes a job id passes it through the registry (exportAttempts.ts, ID_ENTRY_POINTS): the assistant holds
// the first attempt's id for the whole export while the card holds the live attempt's. One two-attempt case for each.
describe("every entry point that takes a job id works with either attempt's id of a restarted export", () => {
  const cases: Record<
    (typeof ID_ENTRY_POINTS)[number],
    (c: Awaited<ReturnType<typeof restarted>>) => Promise<void>
  > = {
    cancelExport: async ({ t, first, second }) => {
      expect(cancelExport(first, "assistant")).toBe(true);
      expect(await whenExportEnds(second)).toMatchObject({ state: "cancelled" });
      expect(t.jobs.killed).toEqual([second]);
    },
    whenExportEnds: async ({ t, first, second }) => {
      let ended: Any = null;
      void whenExportEnds(first).then((record) => (ended = record));
      await flush(10);
      expect(ended).toBeNull(); // the first attempt's end is not the export's
      t.jobs.exit(second, 0);
      await flush(40);
      expect(ended).toMatchObject({ job_id: second, state: "done" });
    },
    waitForExports: async ({ t, first, second }) => {
      let waited = false;
      void waitForExports(first, 5_000).then(() => (waited = true));
      await flush(10);
      expect(waited).toBe(false);
      t.jobs.exit(second, 0);
      await flush(40);
      expect(waited).toBe(true);
    },
    dismissExport: async ({ t, first, second }) => {
      t.jobs.exit(second, -1, SHORT);
      await whenExportEnds(first);
      expect(dismissExport(first)).toBe(true);
      expect(listExportRecords()).toEqual([]);
      expect(dismissExport(second)).toBe(false);
    },
    retryExport: async ({ t, first, second }) => {
      t.jobs.exit(second, -1, SHORT);
      await whenExportEnds(first);
      await retryExport(second); // the card's id; the assistant's id works the same (see the journey above)
      await flush(40);
      expect(t.jobs.submitted).toHaveLength(3);
      t.jobs.exit(t.jobs.submitted[2].id, 0);
      await whenExportsSettle();
    },
    // The Export dialog holds the first id and answers the questions the live attempt asks.
    keepWaitingOnExport: async ({ t, first, second }) => {
      // The second attempt makes one picture and then none: in time the app asks the person, and never stops it.
      t.jobs.stdout(second, progressBlock(6, 200));
      for (let s = 0; s < 1200 && !liveFeedOf(useExportJob.getState(), second)?.asking; s += 5)
        await vi.advanceTimersByTimeAsync(5_000);
      expect(liveFeedOf(useExportJob.getState(), first)?.asking).toBe(true);
      expect(keepWaitingOnExport(first, "dialog")).toBe(true);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(liveFeedOf(useExportJob.getState(), second)?.asking).toBe(false);
      expect(listExportRecords()).toMatchObject([{ job_id: second, state: "running" }]);
    },
    keepGoingOnLongExport: async ({ t, first, second }) => {
      // The second attempt keeps moving for four hours: the app asks once whether to keep going.
      for (let minute = 1; minute <= 4 * 60 + 1; minute++) {
        t.jobs.stdout(second, progressBlock(minute, minute));
        await vi.advanceTimersByTimeAsync(60_000);
      }
      expect(liveFeedOf(useExportJob.getState(), first)?.askingLong).toBe(true);
      expect(keepGoingOnLongExport(first, "dialog")).toBe(true);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(liveFeedOf(useExportJob.getState(), second)?.askingLong).toBe(false);
      expect(listExportRecords()).toMatchObject([{ job_id: second, state: "running" }]);
    },
    manageExportsTool: async ({ t, first, second }) => {
      expect(await outcomes(first)).toHaveLength(1);
      expect(await outcomes(second)).toHaveLength(1);
      expect(
        ((await manageExportsTool({ action: "cancel", job_id: first })) as Any).cancelled,
      ).toBe(true);
      expect(await whenExportEnds(first)).toMatchObject({ state: "cancelled" });
      expect(t.jobs.killed).toEqual([second]);
    },
    listExportOutcomes: async ({ first }) => {
      const rows = await outcomes();
      expect(rows.map((r) => r.job_id)).toEqual([first]); // one row, under the id the assistant holds
    },
    listExportRecords: async ({ second }) => {
      expect(listExportRecords().map((r) => r.job_id)).toEqual([second]); // the card never shows the superseded attempt
    },
    "useExportJob.attach": async ({ first, second }) => {
      // The Export dialog holds the first id: its feed is the live attempt's.
      expect(liveFeedOf(useExportJob.getState(), first)?.jobId).toBe(second);
    },
  };

  it("has a case for every entry point of the table, and none for a name that is not on it", () => {
    expect(Object.keys(cases).sort()).toEqual([...ID_ENTRY_POINTS].sort());
  });

  // The questions come after minutes and hours of running, which the watch counts on its own clock: those cases run on a fake
  // clock that also moves with real time, so the rest of the export runs as it does in every other case.
  const CLOCKED: ReadonlySet<string> = new Set(["keepWaitingOnExport", "keepGoingOnLongExport"]);

  it.each([...ID_ENTRY_POINTS])("%s", async (entry) => {
    if (CLOCKED.has(entry)) vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      await cases[entry](await restarted());
    } finally {
      vi.useRealTimers();
    }
  });
});

// art-daddy/backlog#474: an export whose command spent extra memory for speed (the streamed final's read of its intermediate on its slices,
// which since #140's round 2 is the read of a final the graphics chip encodes) and stopped at its own ceiling. The app process is played here;
// what is checked is what the queue hands it, the row, the words and what this PC keeps of the stop.
describe("an export whose command spent extra memory for speed", () => {
  const CONCAT = ["-f", "concat", "-safe", "1", "-i", "segments.ffconcat"];
  /** The streamed final's command (the last of the job's commands), where it names its read's decoder threads, and its encoder. */
  const finalOf = (spec: { args: string[]; steps?: string[][] }) => {
    const commands = [spec.args, ...(spec.steps ?? [])];
    const final = commands[commands.length - 1];
    const at = final.findIndex((_, i) => CONCAT.every((token, o) => final[i + o] === token)) - 1;
    expect(final[at - 1], "the final names its read's threads").toBe("-threads:v");
    return { commands, at, threads: final[at], codec: final[final.lastIndexOf("-c:v") + 1] };
  };
  /** The slices the producers cut the intermediate into (every command before the final), which they all agree on. */
  const producersSlices = (commands: string[][]) => {
    const counts = commands
      .slice(0, -1)
      .filter((command) => command.includes("-slices"))
      .map((command) => command[command.indexOf("-slices") + 1]);
    expect(counts.length, "the producers cut the intermediate into slices").toBeGreaterThan(0);
    expect(new Set(counts).size, "every producer cuts it alike").toBe(1);
    expect(Number(counts[0]), "into several").toBeGreaterThan(1);
    return counts[0];
  };
  /** Each producer's slices and its lossless encode's threads (the `-threads:v` after its `-c:v`), for every producer that slices. */
  const producerEncodes = (commands: string[][]) =>
    commands
      .slice(0, -1)
      .filter((command) => command.includes("-slices"))
      .map((command) => ({
        slices: command[command.indexOf("-slices") + 1],
        threads: command[command.indexOf("-threads:v", command.indexOf("-c:v")) + 1],
      }));
  /** Today's lean command (ExportOptions `frugal`): its producers cut the 4 slices staging's producers cut before #148 made the count 8,
   *  encoded on as many threads, and its final reads on one thread. Written out here, not read from render.ts: the lean attempt is held to
   *  what staging ran. */
  const LEAN = { slices: "4", threads: "4" };
  /** An export's lean attempt: its final reads on one thread and every producer cuts today's lean slices. */
  const expectLean = (spec: { args: string[]; steps?: string[][] }, what: string) => {
    const lean = finalOf(spec);
    expect(lean.threads, `${what}: the final reads on one thread`).toBe("1");
    const encodes = producerEncodes(lean.commands);
    expect(encodes.length, `${what}: its producers slice the intermediate`).toBeGreaterThan(0);
    for (const encode of encodes)
      expect(encode, `${what}: its producers keep today's lean slices`).toEqual(LEAN);
    return lean;
  };
  // This PC's graphics chip passed its test at every size: the app's own rule puts these exports on it.
  beforeEach(() => {
    vi.mocked(findChip).mockImplementation(async (sizeClass) => ({
      chip: {
        maker: "amd",
        adapter: { maker: "amd", device: "test", driver: "0" },
        sizeClass,
        ok: true,
        result: "passed",
        ssimMilli: 0,
        ms: 0,
      },
      events: [],
    }));
  });
  afterEach(() => {
    vi.mocked(findChip).mockImplementation(async () => ({ chip: null, events: [] }));
  });
  const PEAK = 3_865_470_566;
  const OWN_CEILING = `${resident(PEAK)}native render failed: render resident memory budget exceeded: sampled=${PEAK}, limit=3758096384\n`;

  afterEach(() => useExportJob.getState().setEngine("auto"));

  it("stops at its own ceiling early, starts again once on today's command with today's words, and the next export of its kind on this PC is built that way at once", async () => {
    const t = await setup();
    useExportJob.getState().setEngine("partition-pipes-v1");
    const first = await t.exportNow();
    await flush();
    const before = finalOf(t.jobs.submitted[0]);
    expect(before.codec, "the export runs on the chip").toBe(chipVideoArgs("amd", "medium").codec);
    expect(
      before.threads,
      "the export reads its intermediate on as many threads as its producers cut it into slices",
    ).toBe(producersSlices(before.commands));
    t.jobs.exit(first.job_id, -1, OWN_CEILING);
    await flush(40);

    // Started again once, by itself, as the same export on today's lean command: the read on one thread and the producers' 4 slices on as
    // many threads, every other argument the same (and the staging file's name, which carries a random part).
    expect(t.jobs.submitted).toHaveLength(2);
    const after = expectLean(t.jobs.submitted[1], "the restart");
    const staged = (commands: string[][]) =>
      commands.map((command) =>
        command.map((arg) => arg.replace(/\.[a-z0-9]{1,6}\.partial$/, ".X.partial")),
      );
    const put = staged(after.commands);
    put[put.length - 1][after.at] = before.threads;
    // the export's own slices and encode threads put back in every producer that slices
    const own = producerEncodes(before.commands)[0];
    expect(
      Number(own.slices),
      "the export's own producers cut more than the lean count",
    ).toBeGreaterThan(Number(LEAN.slices));
    for (const command of put.slice(0, -1))
      if (command.includes("-slices")) {
        command[command.indexOf("-slices") + 1] = own.slices;
        command[command.indexOf("-threads:v", command.indexOf("-c:v")) + 1] = own.threads;
      }
    expect(put).toEqual(staged(before.commands));
    expect(restartDecisions().map((d) => d.record)).toEqual(["eligible"]);
    const [row] = listExportRecords();
    expect(row).toMatchObject({
      state: "running",
      attempt: 2,
      restarted: "gentler_setting",
      restartReason: "extra_memory",
    });
    // Nothing new is said: the card's line and the assistant's note are a memory restart's own.
    const words = restartWords(row.restartReason);
    expect(words).toEqual(restartWords("memory_short"));
    const [listed] = await outcomes();
    expect(listed).toMatchObject({
      job_id: first.job_id,
      attempt: 2,
      restarted: "gentler_setting",
    });
    expect(listed.note).toMatch(/same job_id/);

    // This PC keeps the stop: a peak those settings reached, the limit it stopped at at least, with no time and no file.
    await whenExportTelemetrySettles();
    expect(useExportJob.getState().calibrations).toEqual([
      expect.objectContaining({
        engine: "partition-pipes-v1",
        settings: "extra_memory",
        stopped: true,
        elapsedSeconds: 0,
        finalBytes: 0,
        memoryBytes: PEAK,
      }),
    ]);
    t.jobs.exit(t.jobs.submitted[1].id, 0);
    await whenExportsSettle();
    await whenExportTelemetrySettles();

    // The next export of the same project on the same PC with as little room: today's command at once, no stop to pay for first.
    pc.available = 4 * GIB;
    const next = await t.exportNow("again");
    await flush();
    expect(t.jobs.submitted).toHaveLength(3);
    expectLean(t.jobs.submitted[2], "the next export of its kind, built frugal at once");
    t.jobs.exit(next.job_id, 0);
    await whenExportsSettle();
    // With room for what the stop reached, the faster read runs again.
    pc.available = 8 * GIB;
    const roomy = await t.exportNow("roomy");
    await flush();
    const fourth = finalOf(t.jobs.submitted[3]);
    expect(fourth.threads).toBe(producersSlices(fourth.commands));
    t.jobs.exit(roomy.job_id, 0);
    await whenExportsSettle();
  });

  it("is not started again a second time: a stop of today's command after it is final, in the words of a second memory stop", async () => {
    const t = await setup();
    useExportJob.getState().setEngine("partition-pipes-v1");
    const first = await t.exportNow();
    await flush();
    t.jobs.exit(first.job_id, -1, OWN_CEILING);
    await flush(40);
    const second = t.jobs.submitted[1].id;
    t.jobs.exit(second, -1, OWN_CEILING);
    await flush(40);
    expect(t.jobs.submitted).toHaveLength(2);
    expect(restartDecisions().map((d) => d.record)).toEqual(["eligible", "second"]);
    expect(listExportRecords()[0]).toMatchObject({
      job_id: second,
      state: "failed",
      attempt: 2,
      restartReason: "extra_memory",
    });
    // the stop of today's command is not kept as a stop of the faster settings
    await whenExportTelemetrySettles();
    expect(
      useExportJob.getState().calibrations.filter((sample) => sample.stopped === true),
    ).toHaveLength(1);
  });

  it("is built on today's command at once, and asked nothing about memory, where a peak the faster read reached here no longer fits", async () => {
    const t = await setup();
    const told: string[] = [];
    __setExportConfirmationForTests(async (message) => {
      told.push(message);
      return "continue";
    });
    try {
      useExportJob.getState().setEngine("partition-pipes-v1");
      const first = await t.exportNow();
      await flush();
      const built = finalOf(t.jobs.submitted[0]);
      expect(built.threads).toBe(producersSlices(built.commands));
      const descriptor = (t.jobs.submitted[0].meta.telemetry as Any).calibration;
      t.jobs.exit(first.job_id, 0);
      await whenExportsSettle();
      // What this PC measured of a run of it with more room: the faster read peaked at 3.5 GiB.
      useExportJob.getState().rememberCalibration({
        ...descriptor,
        settings: "extra_memory",
        elapsedSeconds: 60,
        finalBytes: 10_000_000,
        memoryBytes: 3.5 * GIB,
        temporaryBytes: 1_000_000,
      });
      // Three quarters of 4 GiB is 3 GiB: no room for it now. Today's command is built, and the pre-start check judges today's command.
      pc.available = 4 * GIB;
      const tight = await t.exportNow("tight");
      await flush();
      expect(t.jobs.submitted).toHaveLength(2);
      expectLean(t.jobs.submitted[1], "the export built frugal at once");
      expect(told).toEqual([]);
      t.jobs.exit(tight.job_id, 0);
      await whenExportsSettle();
    } finally {
      __setExportConfirmationForTests(null);
    }
  });
  it("is not started again when the person asked it to stop, or once a quarter of it was made; the same stop earlier is", async () => {
    const t = await setup();
    useExportJob.getState().setEngine("partition-pipes-v1");
    const cancelled = await t.exportNow();
    await flush();
    expect(cancelExport(cancelled.job_id, "person_card")).toBe(true);
    t.jobs.exit(cancelled.job_id, -1, OWN_CEILING);
    await flush(40);
    expect(await whenExportEnds(cancelled.job_id)).toMatchObject({ state: "cancelled" });
    expect(t.jobs.submitted).toHaveLength(1);

    const late = await t.exportNow("late");
    await flush();
    useExportJob.getState().update({ fraction: 0.6, step: 0, steps: 2 });
    t.jobs.exit(late.job_id, -1, OWN_CEILING);
    await flush(40);
    expect(t.jobs.submitted).toHaveLength(2);
    expect(restartDecisions().at(-1)?.record).toBe("late");

    // the same stop before a quarter of it was made, with nobody asking it to stop: started again
    const early = await t.exportNow("early");
    await flush();
    useExportJob.getState().update({ fraction: 0.1, step: 0, steps: 2 });
    t.jobs.exit(early.job_id, -1, OWN_CEILING);
    await flush(40);
    expect(t.jobs.submitted).toHaveLength(4);
    expect(restartDecisions().at(-1)?.record).toBe("eligible");
    expectLean(t.jobs.submitted[3], "the early stop's restart");
    t.jobs.exit(t.jobs.submitted[3].id, 0);
    await whenExportsSettle();
  });
});

// art-daddy/backlog#596 (review of art-daddy/artdaddy#190, B1): the streamed final's x264 on four threads holds more memory than on the threads it had
// before, and the plan cannot see that on a PC that never ran them. The review's boundary: a 2-core PC with 8 GiB and 3,200 MiB available at the
// start; at 4K two threads peaked at 2,397 MiB on the Windows runner and four at 2,555, so the PC keeps 803 MiB with the old count and 645 with four,
// under the 768 MiB it keeps for itself (budget.rs). The thread count is pinned, so the PC's two cores change nothing here; the memory does. An export
// that finishes on the old count must not fail because of the four threads: a stop they cause is started again on the old count wherever it comes,
// an export the app cannot start again runs the old count from the start, and a PC whose run of the same export at the old count says four would not
// fit runs the old count at once. The app process is played here: what is checked is the command each attempt hands it and how the export ends.
describe("an export whose final x264 runs four threads (art-daddy/backlog#596)", () => {
  const MIB = 1024 ** 2;
  /** The final's own x264: the thread count after its `-c:v libx264`, and the encoder id the export is remembered under. */
  const finalX264 = (spec: {
    args: string[];
    steps?: string[][];
    meta: Record<string, unknown>;
  }) => {
    const commands = [spec.args, ...(spec.steps ?? [])];
    const final = commands[commands.length - 1];
    const codec = final.lastIndexOf("-c:v");
    expect(final[codec + 1], "the final runs x264").toBe("libx264");
    return {
      threads: final[final.indexOf("-threads:v", codec) + 1],
      encoder: (spec.meta.telemetry as Any).calibration.encoder as string,
    };
  };
  const FOUR = { threads: "4", encoder: "x264-crf-threads4" };
  /** The count the 4K final ran before art-daddy/backlog#596. */
  const OLD = { threads: "2", encoder: "x264-crf-threads2" };
  /** The slices every producer of a command cuts its intermediate into. */
  const slicesOf = (spec: { args: string[]; steps?: string[][] }) =>
    [spec.args, ...(spec.steps ?? [])]
      .slice(0, -1)
      .filter((command) => command.includes("-slices"))
      .map((command) => command[command.indexOf("-slices") + 1]);
  /** The project at `width` x `height` on the streamed engine, on a PC with no usable chip. The app process writes the export's staged file, which
   *  is where a streamed export's final writes it. */
  async function streamedAt(width: number, height: number) {
    const t = await setup();
    t.jobs.onStart = (spec) => t.fs.writeTextFile(String(spec.meta.stagePath), "a whole video");
    const set = await setCanvasTool(
      { width, height, fps: 30 },
      { store: t.store, runner: t.nextPage().runner },
    );
    expect(set.ok, JSON.stringify(set)).not.toBe(false);
    useExportJob.getState().setEngine("partition-pipes-v1");
    return t;
  }
  /** The project at 4K on the streamed engine. */
  const uhd = () => streamedAt(3840, 2160);
  afterEach(() => useExportJob.getState().setEngine("auto"));
  /** What the app process says when the system ended the review's four-thread run for lack of memory, 2,555 MiB in use (645 MiB left of the
   *  3,200): Windows' STATUS_NO_MEMORY on the worker's exit. The app stops no export for memory itself (16 Dec 2026), so the PC's floor and the
   *  export's own ceiling these tests were first written with are never what ends an export now. */
  const NO_MEMORY =
    resident(2555 * MIB) + "native render failed: worker exited with exit code: 0xc0000017\n";

  it("ended by the system for lack of memory after a quarter, on a PC that never ran four threads (the review's boundary), starts again by itself on the old count and delivers the file", async () => {
    pc.available = 3200 * MIB;
    const t = await uhd();
    const first = await t.exportNow();
    await flush();
    expect(first.ok, JSON.stringify(first)).not.toBe(false);
    expect(finalX264(t.jobs.submitted[0]), "nothing measured: the four threads run").toEqual(FOUR);
    // 60% of the picture made (the parts' share of the bar), well past a quarter
    useExportJob.getState().update({ fraction: 0.3, step: 0, steps: 2 });
    t.jobs.exit(first.job_id, -1, NO_MEMORY);
    await flush(40);

    expect(restartDecisions().map((d) => d.record)).toEqual(["eligible"]);
    expect(t.jobs.submitted).toHaveLength(2);
    const second = t.jobs.submitted[1];
    expect(finalX264(second), "the restart runs the count the export had before").toEqual(OLD);
    expect(listExportRecords()[0]).toMatchObject({
      state: "running",
      attempt: 2,
      restarted: "gentler_setting",
      restartReason: "extra_memory",
    });
    t.jobs.exit(second.id, 0);
    expect(await whenExportEnds(first.job_id)).toMatchObject({ job_id: second.id, state: "done" });
    await whenExportsSettle();
    await whenExportTelemetrySettles();
    expect(await t.fs.exists(DEST), "the file is delivered").toBe(true);

    // The stop is kept under the four threads' own id, so the next export of its kind on this PC, with as little room, runs the old count at once.
    const next = await t.exportNow("again");
    await flush();
    expect(t.jobs.submitted).toHaveLength(3);
    expect(finalX264(t.jobs.submitted[2])).toEqual(OLD);
    t.jobs.exit(next.job_id, 0);
    await whenExportsSettle();
  });

  it("is started again the same way when the system kills its worker late, and a late memory failure of the run on the old count is still refused", async () => {
    const t = await uhd();
    const first = await t.exportNow();
    await flush();
    expect(finalX264(t.jobs.submitted[0])).toEqual(FOUR);
    useExportJob.getState().update({ fraction: 0.45, step: 0, steps: 2 });
    // Linux's out-of-memory killer, or macOS's memory kill, with 3.6 GiB in use
    t.jobs.exit(first.job_id, -1, resident(3_865_470_566) + KILLED);
    await flush(40);
    expect(restartDecisions().map((d) => d.record)).toEqual(["eligible"]);
    expect(finalX264(t.jobs.submitted[1])).toEqual(OLD);
    // the restart on the old count fails late as well: a second memory failure, final, as the old count's own always was
    useExportJob.getState().update({ fraction: 0.45, step: 0, steps: 2 });
    t.jobs.exit(t.jobs.submitted[1].id, -1, NO_MEMORY);
    await flush(40);
    expect(t.jobs.submitted).toHaveLength(2);
    expect(restartDecisions().map((d) => d.record)).toEqual(["eligible", "second"]);
    expect(listExportRecords()[0]).toMatchObject({ state: "failed", attempt: 2 });
  });

  it.each(["auto_restart", "memory_restart"] as const)(
    "runs the old count from the start while %s is off: nothing could start it again",
    async (flag) => {
      __setExportFlag(flag, false);
      const t = await uhd();
      const first = await t.exportNow();
      await flush();
      expect(finalX264(t.jobs.submitted[0])).toEqual(OLD);
      // the command before art-daddy/backlog#596 in all else: its producers still cut this build's slices
      expect(new Set(slicesOf(t.jobs.submitted[0]))).toEqual(new Set(["8"]));
      t.jobs.exit(first.job_id, 0);
      await whenExportsSettle();
    },
  );

  it("runs the old count for a clip exported on its own, which has no Try again for the app to start it again through", async () => {
    const t = await uhd();
    const clip = (await loadTimeline(t.store)).tracks.flatMap((track) => track.clips ?? [])[0];
    const reply = (await exportTool(
      { clip_ids: [String(clip.id)] },
      agentToolContext(
        { store: t.store, runner: t.nextPage().runner },
        new AbortController().signal,
      ),
    )) as Any;
    expect(reply.ok, JSON.stringify(reply)).not.toBe(false);
    await flush();
    expect(t.jobs.submitted).toHaveLength(1);
    expect(finalX264(t.jobs.submitted[0])).toEqual(OLD);
    t.jobs.exit(t.jobs.submitted[0].id, 0);
    await whenExportsSettle();
    // the whole timeline, which the app can start again, runs four
    const whole = await t.exportNow();
    await flush();
    expect(finalX264(t.jobs.submitted[1])).toEqual(FOUR);
    t.jobs.exit(whole.job_id, 0);
    await whenExportsSettle();
  });

  it("runs the old count at once where this PC's run of the same export at the old count, with what four threads may add, does not fit; four where it does; and frugal at once where that run stopped", async () => {
    const t = await uhd();
    const first = await t.exportNow();
    await flush();
    const descriptor = (t.jobs.submitted[0].meta.telemetry as Any).calibration;
    expect(descriptor.encoder).toBe(FOUR.encoder);
    t.jobs.exit(first.job_id, 0);
    await whenExportsSettle();
    await whenExportTelemetrySettles();
    // What every PC that exported this before the update has: a run of it at the old count, which peaked at 2,397 MiB (the review's figure),
    // in twice the video's length (well inside the 4K promise, so the normal setting stays the choice).
    useExportJob.setState({ calibrations: [] });
    useExportJob.getState().rememberCalibration({
      ...descriptor,
      encoder: OLD.encoder,
      settings: "extra_memory",
      elapsedSeconds: 2 * descriptor.workload.durationSeconds,
      finalBytes: 6_000_000,
      memoryBytes: 2397 * MIB,
      temporaryBytes: 1_000_000,
    });
    // 3,200 MiB free: the old count fits its three quarters (2,400 MiB), four threads would not
    pc.available = 3200 * MIB;
    const tight = await t.exportNow("tight");
    await flush();
    expect(t.jobs.submitted).toHaveLength(2);
    expect(finalX264(t.jobs.submitted[1])).toEqual(OLD);
    expect(new Set(slicesOf(t.jobs.submitted[1])), "the command before #596").toEqual(
      new Set(["8"]),
    );
    t.jobs.exit(tight.job_id, 0);
    await whenExportsSettle();
    // 8 GiB free: room for them
    pc.available = 8 * 1024 * MIB;
    const roomy = await t.exportNow("roomy");
    await flush();
    expect(finalX264(t.jobs.submitted[2])).toEqual(FOUR);
    t.jobs.exit(roomy.job_id, 0);
    await whenExportsSettle();
    // A stop this PC kept of the old count's run (#474's own memory, under the old id): frugal at once, as before the update
    useExportJob.setState({ calibrations: [] });
    useExportJob.getState().rememberCalibration({
      ...descriptor,
      encoder: OLD.encoder,
      settings: "extra_memory",
      stopped: true,
      elapsedSeconds: 0,
      finalBytes: 0,
      memoryBytes: 3.3 * 1024 * MIB,
      temporaryBytes: null,
    });
    pc.available = 3200 * MIB;
    const stopped = await t.exportNow("stopped before");
    await flush();
    expect(finalX264(t.jobs.submitted[3])).toEqual(OLD);
    expect(new Set(slicesOf(t.jobs.submitted[3])), "today's lean command").toEqual(new Set(["4"]));
    t.jobs.exit(stopped.job_id, 0);
    await whenExportsSettle();
  });

  // Review of art-daddy/artdaddy#190, round 4 (B3): a run at the old count whose build spends no extra memory for speed is kept without the
  // extra-memory tag. An 8K canvas delivered at 4K is one: its producers hand their frames over raw (no slices to cut), so its build at the old
  // count is its frugal build. Its peak speaks for the four threads all the same: 3,500 MiB with the 768 MiB they may add is over the 3,600 MiB a
  // PC with 4,800 MiB free gives an export.
  it("reads this PC's run of the same export at the old count where it was kept without the extra-memory tag (an 8K canvas delivered at 4K)", async () => {
    const t = await streamedAt(7680, 4320);
    const at4k = async (name: string) =>
      (await exportTimelineTool(
        { name, resolution: "2160p" },
        agentToolContext(
          { store: t.store, runner: t.nextPage().runner },
          new AbortController().signal,
        ),
      )) as Any;
    // The run every PC that exported this before the update has: the old count, finished at 3,500 MiB, and kept as its build is, untagged.
    __setExportFlag("memory_restart", false);
    const before = await at4k("before");
    await flush();
    expect(before.ok, JSON.stringify(before)).not.toBe(false);
    expect(finalX264(t.jobs.submitted[0])).toEqual(OLD);
    expect(slicesOf(t.jobs.submitted[0]), "raw frames: no slices").toEqual([]);
    t.jobs.exit(before.job_id, 0, resident(3500 * MIB));
    await whenExportsSettle();
    await whenExportTelemetrySettles();
    const kept = useExportJob.getState().calibrations;
    expect(kept).toHaveLength(1);
    expect(kept[0]).toMatchObject({ encoder: OLD.encoder, memoryBytes: 3500 * MIB });
    expect(kept[0].settings, "the build is its frugal build").toBeUndefined();
    __setExportFlag("memory_restart", true);
    // 4,800 MiB free: the plan gives the export three quarters, 3,600 MiB; with four threads the run would need 4,268
    pc.available = 4800 * MIB;
    const tight = await at4k("tight");
    await flush();
    expect(t.jobs.submitted).toHaveLength(2);
    expect(finalX264(t.jobs.submitted[1])).toEqual(OLD);
    t.jobs.exit(tight.job_id, 0);
    await whenExportsSettle();
    // 8 GiB free: room for them
    pc.available = 8 * 1024 * MIB;
    const roomy = await at4k("roomy");
    await flush();
    expect(finalX264(t.jobs.submitted[2])).toEqual(FOUR);
    t.jobs.exit(roomy.job_id, 0);
    await whenExportsSettle();
  });

  // Review of art-daddy/artdaddy#190 on 721d36ed: a run at four threads whose peak was not measured (a time and a file only) says nothing
  // about what they spend, so it must not stand for them over the old count's measured peak: 3,500 MiB with the 768 MiB they may add is still
  // over the 3,600 MiB a PC with 4,800 MiB free gives an export.
  it("still reads the old count's peak where this PC's only run at four threads measured none", async () => {
    const t = await streamedAt(7680, 4320);
    const at4k = async (name: string) =>
      (await exportTimelineTool(
        { name, resolution: "2160p" },
        agentToolContext(
          { store: t.store, runner: t.nextPage().runner },
          new AbortController().signal,
        ),
      )) as Any;
    __setExportFlag("memory_restart", false);
    const before = await at4k("before");
    await flush();
    expect(finalX264(t.jobs.submitted[0])).toEqual(OLD);
    t.jobs.exit(before.job_id, 0, resident(3500 * MIB));
    await whenExportsSettle();
    await whenExportTelemetrySettles();
    __setExportFlag("memory_restart", true);
    const descriptor = (t.jobs.submitted[0].meta.telemetry as Any).calibration;
    useExportJob.getState().rememberCalibration({
      ...descriptor,
      encoder: FOUR.encoder,
      settings: "extra_memory",
      elapsedSeconds: 2 * descriptor.workload.durationSeconds,
      finalBytes: 6_000_000,
      memoryBytes: null,
      temporaryBytes: null,
    });
    expect(useExportJob.getState().calibrations).toHaveLength(2);
    pc.available = 4800 * MIB;
    const tight = await at4k("tight");
    await flush();
    expect(t.jobs.submitted).toHaveLength(2);
    expect(finalX264(t.jobs.submitted[1])).toEqual(OLD);
    t.jobs.exit(tight.job_id, 0);
    await whenExportsSettle();
  });

  // Review of art-daddy/artdaddy#190, round 6 (2): where the four threads are not kept, the export runs the old count as an export started with
  // the switches off runs it, its encoder's choice included: x264's preset changes the file, not only the time. This PC made the 8K canvas at 4K
  // in 2 s over the promise on the old count (3,500 MiB) and 2 s under it on four threads (no peak measured): the choice made on four keeps x264's
  // normal setting, the one made on the old count is the faster setting.
  describe("where the choice made on four threads is another than the one made on the old count (an 8K canvas delivered at 4K)", () => {
    /** The final's preset and threads, the encoder id it is remembered under and the choice it records. */
    const finalOf = (spec: {
      args: string[];
      steps?: string[][];
      meta: Record<string, unknown>;
    }) => {
      const commands = [spec.args, ...(spec.steps ?? [])];
      const final = commands[commands.length - 1];
      const preset = final.indexOf("-preset", final.lastIndexOf("-c:v"));
      const choice = (spec.meta.telemetry as Any).choice;
      return {
        ...finalX264(spec),
        preset: preset < 0 ? "x264's own" : final[preset + 1],
        choice: { encoder: choice.encoder, reason: choice.reason },
      };
    };
    /** What an export started with the switches off runs: the old count, on the faster setting the choice made on it picks. */
    const FASTER = {
      threads: OLD.threads,
      encoder: "x264-fast-threads2",
      preset: "veryfast",
      choice: { encoder: "x264_fast", reason: "promise_line" },
    };
    /** Four threads, on x264's normal setting, the choice made on them. */
    const ON_FOUR = { ...FOUR, preset: "x264's own", choice: { encoder: "x264", reason: "none" } };
    /** The project and this PC's history of it: the old count's run, kept as its build is (untagged: raw frames, nothing a frugal build leaves
     *  out), and one on four threads, its peak `fourPeak` (none measured: a time and a file only). `exportOn` exports it at 4K with `free` bytes
     *  free and gives back what the app process was handed, the export cancelled. */
    async function promiseLine(fourPeak: number | null = null) {
      const t = await streamedAt(7680, 4320);
      const at4k = async (name: string) =>
        (await exportTimelineTool(
          { name, resolution: "2160p" },
          agentToolContext(
            { store: t.store, runner: t.nextPage().runner },
            new AbortController().signal,
          ),
        )) as Any;
      __setExportFlag("memory_restart", false);
      const warm = await at4k("warm");
      await flush();
      expect(finalX264(t.jobs.submitted[0])).toEqual(OLD);
      const descriptor = (t.jobs.submitted[0].meta.telemetry as Any).calibration;
      cancelExport(warm.job_id, "app");
      await whenExportsSettle();
      const { workload } = descriptor;
      const line = Math.max(
        FAST_DEFAULT_SECONDS,
        workload.durationSeconds * promiseMultipleOf(promiseLineOf(workload)),
      );
      useExportJob.setState({ calibrations: [] });
      useExportJob.getState().rememberCalibration({
        ...descriptor,
        encoder: OLD.encoder,
        elapsedSeconds: line + 2,
        finalBytes: 6_000_000,
        memoryBytes: 3500 * MIB,
        temporaryBytes: null,
      });
      useExportJob.getState().rememberCalibration({
        ...descriptor,
        encoder: FOUR.encoder,
        settings: "extra_memory",
        elapsedSeconds: line - 2,
        finalBytes: 6_000_000,
        memoryBytes: fourPeak,
        temporaryBytes: null,
      });
      expect(useExportJob.getState().calibrations).toHaveLength(2);
      const exportOn = async (name: string, free: number) => {
        pc.available = free;
        const reply = await at4k(name);
        await flush();
        expect(reply.ok, JSON.stringify(reply)).not.toBe(false);
        const spec = t.jobs.submitted[t.jobs.submitted.length - 1];
        cancelExport(reply.job_id, "app");
        await whenExportsSettle();
        return finalOf(spec);
      };
      return { t, at4k, exportOn };
    }

    it("runs the old count with the encoder's choice an export started with the switches off makes, where the old count's peak says four threads do not fit", async () => {
      const { t, exportOn } = await promiseLine();

      // Started with the switch off, 4,800 MiB free: the faster setting on the old count.
      expect(await exportOn("off", 4800 * MIB), "started with the switch off").toEqual(FASTER);
      __setExportFlag("memory_restart", true);
      // Started with it on, 8 GiB free: the four threads fit, with x264's normal setting, the choice made on them.
      expect(await exportOn("roomy", 8 * 1024 * MIB), "four threads where they fit").toEqual(
        ON_FOUR,
      );
      // Started with it on, 4,800 MiB free: 3,500 MiB with the 768 MiB four threads may add is over the 3,600 MiB the export is given, so the
      // old count runs, as the switch off runs it.
      expect(await exportOn("tight", 4800 * MIB), "the old count, as with the switch off").toEqual(
        FASTER,
      );
      expect(t.jobs.submitted).toHaveLength(4);
    });

    // The second door to the old count: the planner's frugal build, where a run on four threads measured a peak that does not fit.
    it("builds the four threads frugal on the old count with the encoder's choice an export started with the switches off makes, where their own peak says they do not fit", async () => {
      const { t, exportOn } = await promiseLine(4400 * MIB);
      __setExportFlag("memory_restart", true);
      expect(await exportOn("roomy", 8 * 1024 * MIB), "four threads where their peak fits").toEqual(
        ON_FOUR,
      );
      // 4,800 MiB free: the 4,400 MiB the four threads reached is over the 3,600 MiB the export is given, so the planner builds it frugal.
      expect(await exportOn("tight", 4800 * MIB), "built frugal, as with the switch off").toEqual(
        FASTER,
      );
      expect(t.jobs.submitted).toHaveLength(3);
    });

    // The third: the app's own restart of the four threads after a memory stop, built frugal, an attempt it cannot start again by itself.
    it("starts the four threads again after a memory stop on the old count with the encoder's choice an export started with the switches off makes", async () => {
      const { t, at4k } = await promiseLine();
      __setExportFlag("memory_restart", true);
      pc.available = 8 * 1024 * MIB;
      const first = await at4k("restarted");
      await flush();
      expect(first.ok, JSON.stringify(first)).not.toBe(false);
      expect(t.jobs.submitted).toHaveLength(2);
      expect(finalOf(t.jobs.submitted[1]), "four threads where they fit").toEqual(ON_FOUR);
      useExportJob.getState().update({ fraction: 0.3, step: 0, steps: 2 });
      t.jobs.exit(first.job_id, -1, NO_MEMORY);
      await flush(40);
      expect(restartDecisions().map((d) => d.record)).toEqual(["eligible"]);
      expect(t.jobs.submitted).toHaveLength(3);
      expect(
        finalOf(t.jobs.submitted[2]),
        "the restart on the old count, as with the switch off",
      ).toEqual(FASTER);
      t.jobs.exit(t.jobs.submitted[2].id, 0);
      expect(await whenExportEnds(first.job_id)).toMatchObject({ state: "done" });
      await whenExportsSettle();
    });
  });

  // Review of art-daddy/artdaddy#190 on 721d36ed (1): a switch of the restart turned off after the queue's door, while the export's delivery is
  // prepared, must not hand the four threads over, since nothing could start them again after a memory stop. Nothing is started, nothing starts
  // it again by itself, and Try again builds the export as one started with the switch off.
  it("hands nothing over when memory_restart is turned off after the queue's door, and its Try again runs the old count", async () => {
    const t = await uhd();
    const delivery = t.jobs.delivery!;
    const prepare = delivery.prepare.bind(delivery);
    let turned = false;
    delivery.prepare = async (...args) => {
      if (!turned) {
        turned = true;
        __setExportFlag("memory_restart", false);
      }
      return prepare(...args);
    };
    const first = await t.exportNow();
    expect(first.ok, JSON.stringify(first)).not.toBe(false);
    await flush();
    expect(turned, "the switch went off as the delivery was prepared").toBe(true);
    expect(t.jobs.submitted, "nothing was handed over").toHaveLength(0);
    expect(await whenExportEnds(first.job_id)).toMatchObject({ state: "failed" });
    expect(listExportRecords()[0]).toMatchObject({
      job_id: first.job_id,
      state: "failed",
      canRetry: true,
    });
    expect(restartDecisions(), "nothing starts it again by itself").toEqual([]);
    await retryExport(first.job_id);
    await flush();
    expect(t.jobs.submitted).toHaveLength(1);
    expect(
      finalX264(t.jobs.submitted[0]),
      "Try again: as an export started with the switch off",
    ).toEqual(OLD);
    t.jobs.exit(t.jobs.submitted[0].id, 0);
    await whenExportsSettle();
    expect(await t.fs.exists(DEST), "the file is delivered").toBe(true);
  });

  // Review of art-daddy/artdaddy#190, round 6 (blocking): the hand-over was asked before the app's own supervisor had prepared the launch (the
  // program's launch rules, the import of its IPC), so the switch turned off in between still sent the four threads, now without the restart that
  // makes them safe. Played through the app's own supervisor (jobSupervisor.ts), its IPC answered by FakeJobs: the switches are read after the
  // supervisor's last wait, and a switch off by then sends nothing.
  describe("through the desktop app's own supervisor, its IPC played by FakeJobs", () => {
    const finals = (sent: { cmd: string; spec: JobSpec }[]) =>
      sent.map(({ cmd, spec }) => ({ cmd, ...finalX264(spec) }));

    it("sends the four threads once while the switches stay on, and delivers the file", async () => {
      const t = await uhd();
      const sent = await overIpc(t.jobs);
      let launches = 0;
      bridge.duringLaunch = () => void launches++;
      const first = await t.exportNow();
      expect(first.ok, JSON.stringify(first)).not.toBe(false);
      await vi.waitFor(() => expect(sent).toHaveLength(1), { timeout: 10_000 });
      expect(launches, "the supervisor prepared the launch").toBeGreaterThan(0);
      expect(finals(sent)).toEqual([{ cmd: "jobs_submit_sequence", ...FOUR }]);
      t.jobs.exit(sent[0].spec.id, 0);
      expect(await whenExportEnds(first.job_id)).toMatchObject({ state: "done" });
      await whenExportsSettle();
      expect(await t.fs.exists(DEST), "the file is delivered").toBe(true);
      expect(finals(sent), "sent once").toHaveLength(1);
    });

    // Either switch of the restart: the four threads run only while both are on (render.ts `extraThreadsSwitchedOn`).
    it.each(["memory_restart", "auto_restart"] as const)(
      "sends nothing when %s is turned off while the supervisor prepares the launch, and its Try again runs the old count",
      async (flag) => {
        const t = await uhd();
        const sent = await overIpc(t.jobs);
        let turned = false;
        bridge.duringLaunch = () => {
          if (turned) return;
          turned = true;
          __setExportFlag(flag, false);
        };
        const first = await t.exportNow();
        expect(first.ok, JSON.stringify(first)).not.toBe(false);
        await vi.waitFor(
          () => expect(turned, "the switch went off as the launch was prepared").toBe(true),
          {
            timeout: 10_000,
          },
        );
        // What is left of the hand-over once the launch is prepared waits on nothing but the event loop.
        await flush(40);
        expect(finals(sent), "nothing was sent to the app process").toEqual([]);
        expect(t.jobs.submitted, "nothing was started").toHaveLength(0);
        expect(await whenExportEnds(first.job_id)).toMatchObject({ state: "failed" });
        expect(listExportRecords()[0]).toMatchObject({
          job_id: first.job_id,
          state: "failed",
          canRetry: true,
        });
        expect(restartDecisions(), "nothing starts it again by itself").toEqual([]);
        await retryExport(first.job_id);
        await vi.waitFor(() => expect(sent).toHaveLength(1), { timeout: 10_000 });
        expect(finals(sent), "Try again: as an export started with the switch off").toEqual([
          { cmd: "jobs_submit_sequence", ...OLD },
        ]);
        t.jobs.exit(sent[0].spec.id, 0);
        await whenExportsSettle();
        expect(await t.fs.exists(DEST), "the file is delivered").toBe(true);
      },
    );

    // Review of art-daddy/artdaddy#190, round 8 (blocking): the app's own restart of a failed export was asked nothing at the hand-over once its
    // plan was on the old count (render.ts `handOverGate` was null for a plan no switch shapes), so a switch of the restart turned off after the
    // restart was decided still started it. Whatever the restart's plan, it goes on only while `auto_restart` and its reason's switch are on, read
    // at the queue's door and again after the supervisor's last wait: once either is off no second job crosses the IPC, the memory stop it was
    // started for is what shows, nothing else starts by itself, and the person's Try again runs as an export started with the switch off.
    describe("the app's own restart after the four threads ran short of memory, its switch turned off before it is handed over", () => {
      /** The 4K export on four threads, handed over through the supervisor and ended by the system for lack of memory after a quarter: the
       *  restart on the old count is decided. With `turnOff`, its `flag` goes off after that decision: while the restart reads the PC, before the
       *  queue lets it through (`door`), or while the supervisor prepares the restart's launch, after the queue let it through (`launch`). */
      async function memoryStop(turnOff?: {
        flag: "memory_restart" | "auto_restart";
        when: "door" | "launch";
      }) {
        const t = await uhd();
        const sent = await overIpc(t.jobs);
        let armed = false;
        let turned = false;
        const turn = () => {
          if (!turnOff || !armed || turned) return;
          turned = true;
          __setExportFlag(turnOff.flag, false);
        };
        bridge.duringLaunch = () => {
          if (turnOff?.when === "launch") turn();
        };
        const first = await t.exportNow();
        expect(first.ok, JSON.stringify(first)).not.toBe(false);
        await vi.waitFor(() => expect(sent).toHaveLength(1), { timeout: 10_000 });
        expect(finals(sent), "four threads where they fit").toEqual([
          { cmd: "jobs_submit_sequence", ...FOUR },
        ]);
        let letGo!: () => void;
        if (turnOff?.when === "door") {
          pc.hold = new Promise<void>((resolve) => (letGo = resolve));
          pc.calls = 0;
          pc.holdCall = 2; // 1: the decision reads the PC; 2: the restart reads it, for its plan or its pre-start check, before the queue lets it through
        }
        armed = true;
        // 60% of the picture made (the parts' share of the bar), well past a quarter
        useExportJob.getState().update({ fraction: 0.3, step: 0, steps: 2 });
        t.jobs.exit(sent[0].spec.id, -1, NO_MEMORY);
        if (turnOff?.when === "door") {
          await vi.waitFor(
            () =>
              expect(pc.calls, "the restart reads the PC for its plan").toBeGreaterThanOrEqual(2),
            { timeout: 10_000 },
          );
          expect(
            restartDecisions().map((d) => d.record),
            "decided before the switch went off",
          ).toEqual(["eligible"]);
          turn();
          letGo();
        }
        return { t, sent, first: first.job_id as string, turned: () => turned };
      }

      it("hands the restart on the old count over once while the switches stay on, and delivers the file", async () => {
        const { t, sent, first } = await memoryStop();
        await vi.waitFor(() => expect(sent).toHaveLength(2), { timeout: 10_000 });
        expect(finals(sent)).toEqual([
          { cmd: "jobs_submit_sequence", ...FOUR },
          { cmd: "jobs_submit_sequence", ...OLD },
        ]);
        expect(restartDecisions().map((d) => d.record)).toEqual(["eligible"]);
        t.jobs.exit(sent[1].spec.id, 0);
        expect(await whenExportEnds(first)).toMatchObject({
          job_id: sent[1].spec.id,
          state: "done",
        });
        await whenExportsSettle();
        expect(await t.fs.exists(DEST), "the file is delivered").toBe(true);
        expect(sent, "the restart crossed once").toHaveLength(2);
      });

      it.each([
        ["memory_restart", "door"],
        ["auto_restart", "door"],
        ["memory_restart", "launch"],
        ["auto_restart", "launch"],
      ] as const)(
        "sends no second job when %s is turned off at the restart's %s: the memory stop shows, nothing starts by itself, and Try again runs the old count",
        async (flag, when) => {
          const { t, sent, first, turned } = await memoryStop({ flag, when });
          let ended: Any;
          void whenExportEnds(first).then((r) => (ended = r));
          await vi.waitFor(
            () =>
              expect(
                ended !== undefined || sent.length > 1,
                "the restart ended, or was handed over",
              ).toBe(true),
            { timeout: 10_000 },
          );
          expect(turned(), "the switch went off after the restart was decided").toBe(true);
          // What is left of a hand-over waits on nothing but the event loop.
          await flush(40);
          expect(finals(sent), "no second job crossed the IPC").toEqual([
            { cmd: "jobs_submit_sequence", ...FOUR },
          ]);
          expect(t.jobs.submitted, "nothing more was started").toHaveLength(1);
          expect(restartDecisions().map((d) => d.record)).toEqual(["eligible", "flag_off"]);
          // What shows is the memory stop the restart was started for, as with the switch off from the start: one failed export, no attempt.
          expect(ended).toMatchObject({ state: "failed" });
          expect(failureOf(ended?.error).code).toBe("memory_limit");
          const rows = listExportRecords();
          expect(rows).toHaveLength(1);
          expect(rows[0]).toMatchObject({ state: "failed", canRetry: true });
          expect(rows[0].restarting).toBeUndefined();
          expect(rows[0].attempt).toBeUndefined();
          expect(failureOf(rows[0].error).code).toBe("memory_limit");
          const listed = await outcomes();
          expect(listed).toHaveLength(1);
          expect(listed[0]).toMatchObject({
            job_id: first,
            state: "failed",
            failure_code: "memory_limit",
          });
          expect(listed[0]).not.toHaveProperty("attempt");
          await whenExportsSettle();
          expect(sent, "nothing crossed later either").toHaveLength(1);
          // The person's Try again: as an export started with the switch off.
          await retryExport(first);
          await vi.waitFor(() => expect(sent).toHaveLength(2), { timeout: 10_000 });
          expect(finals(sent)[1], "Try again: as an export started with the switch off").toEqual({
            cmd: "jobs_submit_sequence",
            ...OLD,
          });
          t.jobs.exit(sent[1].spec.id, 0);
          await whenExportsSettle();
          expect(await t.fs.exists(DEST), "the file is delivered").toBe(true);
          expect(
            restartDecisions().map((d) => d.record),
            "nothing by itself",
          ).toEqual(["eligible", "flag_off"]);
        },
      );
    });
  });

  // The native exporter QA's conformance step queues a structured clone of the product's plan (scripts/qa/exporterConformance.ts): the queue
  // cannot build it again, so it runs as it was built, its four threads included. On 721d36ed the queue's door asked for it to be built again as
  // the switches stand, got the same clone back, asked again, and refused the export as blocked after its last round (the promise lane, 17 Dec).
  it("runs a plan it cannot build again as it was built, four threads included: a structured clone is not sent back to be built again", async () => {
    const t = await uhd();
    const timeline = await loadTimeline(t.store);
    const stagePath = stagingPathFor(DEST);
    const plan = structuredClone(
      buildRenderCommand(timeline, stagePath, { engine: "partition-pipes-v1" }),
    );
    expect(plan.encoder).toBe(FOUR.encoder);
    const documentSessionId = await runProjectMutation(
      DIR,
      "read the project's session",
      async (document) => (document ? String(document.sessionId) : null),
    );
    const queued = await queueRenderJob(
      { store: t.store, runner: t.nextPage().runner },
      {
        plan,
        admission: {
          version: 1,
          projectDir: DIR,
          projectId: "cloned-plan",
          documentSessionId,
          projectRevision: null,
          snapshotSha256: createHash("sha256").update(JSON.stringify(timeline)).digest("hex"),
        },
        destPath: DEST,
        stagePath,
        filename: "proj.mp4",
        quality: "medium",
      },
    ).catch((error: unknown) => ({ refused: String(error) }));
    expect(queued, `admitted, not refused: ${JSON.stringify(queued)}`).toHaveProperty("job_id");
    await flush();
    expect(t.jobs.submitted).toHaveLength(1);
    expect(finalX264(t.jobs.submitted[0]), "as it was built").toEqual(FOUR);
    t.jobs.exit(t.jobs.submitted[0].id, 0);
    await whenExportsSettle();
    expect(await t.fs.exists(DEST), "the file is delivered").toBe(true);
  });

  // Review of art-daddy/artdaddy#190, round 2 (B1 not fixed): the app's restart after the four threads' late failure is the same export, on the
  // old count, so it must not ask again what the person chose to start the export despite (for a restart, a question is a refusal) and so undo the
  // choice. Until 16 Dec 2026 that choice was Start anyway on too little free memory; memory is never asked about now, so the choice left is Start
  // anyway on too little room for the file, and the late failure left is the system ending the worker for memory (Windows' STATUS_NO_MEMORY, at
  // the 1,252 MiB the Windows runner measured the four threads' x264 at for 1080 x 1920). What the person did not choose to go past still refuses
  // the restart at the door, as before. The rows that pinned the 2 GB the memory question asked for went with that question. The room question
  // needs the export's sizes, which a first export has not measured, so each test first teaches this PC a run of the export at the old count.
  describe("after the person chose to start it despite too little room for the file", () => {
    /** The count the 1080 x 1920 final ran before art-daddy/backlog#596. */
    const OLD_PORTRAIT = { threads: "1", encoder: "x264-crf" };
    const MADE_60_PERCENT = { fraction: 0.3, step: 0, steps: 2 } as const;
    /** The system ended the four-thread run's worker for memory with 1,252 MiB in use (Windows' STATUS_NO_MEMORY). */
    const OUT_OF_MEMORY =
      resident(1252 * MIB) + "native render failed: worker exited with exit code: 0xc0000017\n";
    /** What the drive the file is saved to has free: too little for the file, and room enough. */
    const FULL = MIB;
    const ROOMY = 500 * GIB;
    const question = () => useExportQuestions.getState().open?.question;
    const answer = (choice: "continue" | "start_anyway") =>
      answerQuestion(useExportQuestions.getState().open!.id, choice, "dialog");
    /** The row of the export under test: the last one, after the first export that taught the sizes. */
    const lastRecord = () => listExportRecords().at(-1);
    /** Teaches this PC the export's sizes as every PC that exported it before the update has them: a finished run at the old count, a 6 MB file
     *  and 1 MB of working space, which peaked at 900 MiB (a figure for the test). The pre-start check reads the sizes for the four threads too,
     *  and the restart, which runs the old count, at its door. That peak with what four threads may add fits the 8 GiB free, so the four threads
     *  run. The descriptor is that of a first export of the project, cancelled: nothing is measured before it, so it is asked nothing. */
    async function teachSizes(t: Awaited<ReturnType<typeof streamedAt>>) {
      const warm = await t.exportNow("warm");
      await flush();
      const descriptor = (t.jobs.submitted[0].meta.telemetry as Any).calibration;
      cancelExport(warm.job_id, "app");
      await whenExportsSettle();
      useExportJob.getState().rememberCalibration({
        ...descriptor,
        encoder: OLD_PORTRAIT.encoder,
        settings: "extra_memory",
        elapsedSeconds: 2 * descriptor.workload.durationSeconds,
        finalBytes: 6_000_000,
        memoryBytes: 900 * MIB,
        temporaryBytes: 1_000_000,
      });
    }
    afterEach(() => {
      __resetExportQuestions();
      __setExportConfirmationForTests(null);
    });

    it.each([
      ["too little room for the file, started anyway", FULL, true],
      ["room for the file, where nothing is asked", ROOMY, false],
    ] as const)(
      "with %s: the four threads fail late, and the app starts it again on the old count, asks nobody and delivers the file",
      async (_point, free, asks) => {
        pc.destinationFree = free;
        const t = await streamedAt(1080, 1920);
        await teachSizes(t);
        mountQuestionHost();
        const reply = t.exportNow();
        if (asks) {
          await vi.waitFor(() => expect(question()?.kind).toBe("output_space"));
          answer("start_anyway");
        }
        const first = await reply;
        expect(first.ok, JSON.stringify(first)).not.toBe(false);
        await flush();
        expect(t.jobs.submitted).toHaveLength(2);
        expect(finalX264(t.jobs.submitted[1]), "the four threads fit: they run").toEqual(FOUR);
        useExportJob.getState().update(MADE_60_PERCENT);
        t.jobs.exit(first.job_id, -1, OUT_OF_MEMORY);
        await flush(40);

        expect(question(), "the restart asks nobody").toBeUndefined();
        expect(restartDecisions().map((d) => d.record)).toEqual(["eligible"]);
        expect(t.jobs.submitted).toHaveLength(3);
        const second = t.jobs.submitted[2];
        expect(finalX264(second), "the restart runs the old count").toEqual(OLD_PORTRAIT);
        expect(lastRecord()).toMatchObject({
          state: "running",
          attempt: 2,
          restartReason: "extra_memory",
        });
        t.jobs.exit(second.id, 0);
        expect(await whenExportEnds(first.job_id)).toMatchObject({
          job_id: second.id,
          state: "done",
        });
        await whenExportsSettle();
        expect(await t.fs.exists(DEST), "the file is delivered").toBe(true);
      },
    );

    // Review of art-daddy/artdaddy#190, round 4 (B1): a switch for restarts turned off while the question is up. The four threads were built while
    // it was on, and now nothing could start a stop of them again: the export is built again on the old count before it is handed over, as the
    // switches stand then, and a late failure of it is the old count's own, which is not started again, as before art-daddy/backlog#596.
    it.each(["auto_restart", "memory_restart"] as const)(
      "runs the old count when %s is turned off while the question is up",
      async (flag) => {
        pc.destinationFree = FULL;
        const t = await streamedAt(1080, 1920);
        await teachSizes(t);
        mountQuestionHost();
        const reply = t.exportNow();
        await vi.waitFor(() => expect(question()?.kind).toBe("output_space"));
        __setExportFlag(flag, false);
        answer("start_anyway");
        const first = await reply;
        expect(first.ok, JSON.stringify(first)).not.toBe(false);
        await flush();
        expect(t.jobs.submitted).toHaveLength(2);
        expect(finalX264(t.jobs.submitted[1]), "built again on the old count").toEqual(
          OLD_PORTRAIT,
        );
        useExportJob.getState().update(MADE_60_PERCENT);
        t.jobs.exit(first.job_id, -1, OUT_OF_MEMORY);
        await flush(40);
        expect(t.jobs.submitted, "nothing starts it again").toHaveLength(2);
        expect(restartDecisions().map((d) => d.record)).not.toContain("eligible");
        expect(await whenExportEnds(first.job_id)).toMatchObject({ state: "failed" });
      },
    );

    // Review of art-daddy/artdaddy#190, round 5 (2): the switch turned off while the question is up builds the export as one started with it off,
    // its encoder's choice included, not only its thread count. At 4K (an export the choice reads the streamed engine's runs for) this PC took over
    // the minute and over the promise on the old count and half a minute on four threads: the choice made with the switch on keeps x264's normal
    // setting, the one made with it off is the faster setting.
    it("chooses the encoder again on the old count when memory_restart is turned off while the question is up: the faster setting, as an export started with it off", async () => {
      const t = await uhd();
      const warm = await t.exportNow("warm");
      await flush();
      const descriptor = (t.jobs.submitted[0].meta.telemetry as Any).calibration;
      cancelExport(warm.job_id, "app");
      await whenExportsSettle();
      const { workload } = descriptor;
      const line = Math.max(
        FAST_DEFAULT_SECONDS,
        workload.durationSeconds * promiseMultipleOf(promiseLineOf(workload)),
      );
      const ran = (encoder: string, elapsedSeconds: number) =>
        useExportJob.getState().rememberCalibration({
          ...descriptor,
          encoder,
          settings: "extra_memory",
          elapsedSeconds,
          finalBytes: 6_000_000,
          memoryBytes: 900 * MIB,
          temporaryBytes: 1_000_000,
        });
      ran(OLD.encoder, 2 * line);
      ran(FOUR.encoder, FAST_DEFAULT_SECONDS / 2);
      /** The final's preset and threads, the encoder id it is remembered under and the choice it records. */
      const finalOf = (spec: (typeof t.jobs.submitted)[number]) => {
        const commands = [spec.args, ...(spec.steps ?? [])];
        const final = commands[commands.length - 1];
        const preset = final.indexOf("-preset", final.lastIndexOf("-c:v"));
        const choice = (spec.meta.telemetry as Any).choice;
        return {
          ...finalX264(spec),
          preset: preset < 0 ? "x264's own" : final[preset + 1],
          choice: { encoder: choice.encoder, reason: choice.reason },
        };
      };
      const FASTER = {
        threads: OLD.threads,
        encoder: "x264-fast-threads2",
        preset: "veryfast",
        choice: { encoder: "x264_fast", reason: "promise_line" },
      };

      // An export started with the switch off: the faster setting on the old count.
      pc.destinationFree = ROOMY;
      __setExportFlag("memory_restart", false);
      const control = await t.exportNow("control");
      await flush();
      expect(t.jobs.submitted).toHaveLength(2);
      expect(finalOf(t.jobs.submitted[1]), "started with the switch off").toEqual(FASTER);
      cancelExport(control.job_id, "app");
      await whenExportsSettle();
      // Started with it on: four threads, x264's normal setting.
      __setExportFlag("memory_restart", true);
      const on = await t.exportNow("on");
      await flush();
      expect(t.jobs.submitted).toHaveLength(3);
      expect(finalOf(t.jobs.submitted[2]), "started with the switch on").toEqual({
        ...FOUR,
        preset: "x264's own",
        choice: { encoder: "x264", reason: "none" },
      });
      cancelExport(on.job_id, "app");
      await whenExportsSettle();

      // The same export started with it on, and the switch goes off while the question is up.
      pc.destinationFree = FULL;
      mountQuestionHost();
      const reply = t.exportNow();
      await vi.waitFor(() => expect(question()?.kind).toBe("output_space"));
      __setExportFlag("memory_restart", false);
      answer("start_anyway");
      const first = await reply;
      expect(first.ok, JSON.stringify(first)).not.toBe(false);
      await flush();
      expect(t.jobs.submitted).toHaveLength(4);
      expect(finalOf(t.jobs.submitted[3]), "built again as with the switch off").toEqual(FASTER);
      cancelExport(first.job_id, "app");
      await whenExportsSettle();
    });

    it("is the same where no dialog is there to ask: the message box's Continue on the room question is the person's choice too", async () => {
      const told: string[] = [];
      __setExportConfirmationForTests(async (message) => {
        told.push(message);
        return "continue";
      });
      pc.destinationFree = FULL;
      const t = await streamedAt(1080, 1920);
      await teachSizes(t);
      const first = await t.exportNow();
      expect(first.ok, JSON.stringify(first)).not.toBe(false);
      expect(told).toHaveLength(1);
      expect(told[0]).toMatch(/Not enough space for the exported file/);
      await flush();
      expect(finalX264(t.jobs.submitted[1])).toEqual(FOUR);
      useExportJob.getState().update(MADE_60_PERCENT);
      t.jobs.exit(first.job_id, -1, OUT_OF_MEMORY);
      await flush(40);
      expect(told, "nobody is asked again").toHaveLength(1);
      expect(restartDecisions().map((d) => d.record)).toEqual(["eligible"]);
      expect(t.jobs.submitted).toHaveLength(3);
      expect(finalX264(t.jobs.submitted[2])).toEqual(OLD_PORTRAIT);
      t.jobs.exit(t.jobs.submitted[2].id, 0);
      expect(await whenExportEnds(first.job_id)).toMatchObject({ state: "done" });
      await whenExportsSettle();
      expect(await t.fs.exists(DEST)).toBe(true);
    });

    it("honours the choice when it is made after a first retry: the person's Try again is asked about the room for the file and started anyway, and its own late failure is started again by itself and delivered", async () => {
      pc.destinationFree = ROOMY;
      const t = await streamedAt(1080, 1920);
      await teachSizes(t);
      mountQuestionHost();
      const first = await t.exportNow(); // room enough: nothing is asked
      expect(first.ok, JSON.stringify(first)).not.toBe(false);
      await flush();
      // a failure that is not memory: nothing starts it again, and nothing of its memory is kept
      t.jobs.exit(first.job_id, -1, "native render failed: ffmpeg exited with code 1\n");
      expect(await whenExportEnds(first.job_id)).toMatchObject({ state: "failed" });
      expect(restartDecisions()).toEqual([]);
      // The drive has filled up since. The person's Try again is asked about the room for the file, and they start it anyway.
      pc.destinationFree = FULL;
      const again = retryExport(first.job_id);
      await vi.waitFor(() => expect(question()?.kind).toBe("output_space"));
      answer("start_anyway");
      await again;
      await flush();
      expect(t.jobs.submitted).toHaveLength(3);
      const retried = t.jobs.submitted[2];
      expect(finalX264(retried), "the Try again runs the four threads").toEqual(FOUR);
      useExportJob.getState().update(MADE_60_PERCENT);
      t.jobs.exit(retried.id, -1, OUT_OF_MEMORY);
      await flush(40);

      expect(question(), "the restart asks nobody").toBeUndefined();
      expect(restartDecisions().map((d) => d.record)).toEqual(["eligible"]);
      expect(t.jobs.submitted).toHaveLength(4);
      expect(finalX264(t.jobs.submitted[3])).toEqual(OLD_PORTRAIT);
      t.jobs.exit(t.jobs.submitted[3].id, 0);
      expect(await whenExportEnds(retried.id)).toMatchObject({ state: "done" });
      await whenExportsSettle();
      expect(await t.fs.exists(DEST)).toBe(true);
    });

    it.each([
      ["nothing was asked: there was room for the file when it started", "room"],
      ["the person made room when asked and pressed Continue", "continue"],
    ] as const)(
      "still refuses the restart at the door, as before, when %s and the drive is full when it would start again",
      async (_how, how) => {
        pc.destinationFree = how === "room" ? ROOMY : FULL;
        const t = await streamedAt(1080, 1920);
        await teachSizes(t);
        mountQuestionHost();
        const reply = t.exportNow();
        if (how === "continue") {
          await vi.waitFor(() => expect(question()?.kind).toBe("output_space"));
          pc.destinationFree = ROOMY; // they emptied their recycle bin
          answer("continue");
        }
        const first = await reply;
        expect(first.ok, JSON.stringify(first)).not.toBe(false);
        await flush();
        expect(finalX264(t.jobs.submitted[1])).toEqual(FOUR);
        // Something else fills the drive while it runs: it is full when the four threads fail late and are cleaned up.
        pc.destinationFree = FULL;
        useExportJob.getState().update(MADE_60_PERCENT);
        t.jobs.exit(first.job_id, -1, OUT_OF_MEMORY);
        await flush(40);

        expect(question(), "nobody is asked").toBeUndefined();
        expect(restartDecisions().map((d) => d.record)).toEqual(["eligible", "refused_at_door"]);
        expect(t.jobs.submitted).toHaveLength(2);
        expect(lastRecord()).toMatchObject({
          job_id: first.job_id,
          state: "failed",
          canRetry: true,
        });
        expect((await outcomes(first.job_id))[0]).toMatchObject({ failure_code: "memory_limit" });
        await whenExportsSettle();
      },
    );

    it("never carries the export past the person's Cancel: one in the gap before the restart is admitted stops it for good", async () => {
      pc.destinationFree = FULL;
      const t = await streamedAt(1080, 1920);
      await teachSizes(t);
      mountQuestionHost();
      const gate = holdTheRestart(t);
      const reply = t.exportNow();
      await vi.waitFor(() => expect(question()?.kind).toBe("output_space"));
      answer("start_anyway");
      const first = await reply;
      await flush();
      gate.arm();
      useExportJob.getState().update(MADE_60_PERCENT);
      t.jobs.exit(first.job_id, -1, OUT_OF_MEMORY);
      await flush(40);
      // the restart went past its pre-start check and waits where its delivery is prepared
      expect(lastRecord()).toMatchObject({
        job_id: first.job_id,
        state: "running",
        restarting: expect.any(String),
      });
      expect(cancelExport(first.job_id, "person_card")).toBe(true);
      gate.release();
      expect(await whenExportEnds(first.job_id)).toMatchObject({ state: "cancelled" });
      await whenExportsSettle();
      expect(t.jobs.submitted).toHaveLength(2);
      expect(await t.fs.exists(DEST)).toBe(false);
      expect(isDestinationReserved(DEST)).toBe(false);
    });
  });
});

// Fix 4 (joinSpans.ts, art-daddy/backlog#474) joins the spans of an export that are one layer's own picture, where the same export drawn lays them
// over the black picture. Joining spends less memory than the overlays, not more, and a frugal build leaves it out so that it stays today's command:
// a memory stop of a joined export takes the row the same export drawn takes, and the lean restart starts it again on exactly the command it starts
// the drawn one again on.
describe("an export that joined spans (fix 4) and stopped for memory", () => {
  const PEAK = 3_865_470_566;
  const OWN_CEILING = `${resident(PEAK)}native render failed: render resident memory budget exceeded: sampled=${PEAK}, limit=3758096384\n`;
  afterEach(() => {
    useExportJob.getState().setEngine("auto");
    vi.mocked(findChip).mockImplementation(async () => ({ chip: null, events: [] }));
  });

  /** The project's one export, its source read as opaque (joined) or not read (drawn), stopped by `stderr` as it starts, and what the app did
   *  next: each attempt's rung, whether it joined, and its command with its staged files (the staging file's random part put back), the
   *  decisions and the row's reason. Then everything is settled and forgotten, so the next export is planned from nothing, as this one was. */
  async function stopOnce(opaque: boolean, stderr: string) {
    const t = await setup({ opaque });
    const unstaged = (text: string) => text.replace(/\.[a-z0-9]{1,6}\.partial/g, ".X.partial");
    // Read while it runs: its staged files go when it settles.
    const look = (spec: (typeof t.jobs.submitted)[number]) => {
      const at = spec.cwd ? `${joinPath(spec.cwd)}/` : null;
      return {
        rung: rungOf(spec),
        joined: (spec.meta.telemetry as Any).plan?.lean?.joined === true,
        command: [
          unstaged(JSON.stringify([spec.args, spec.steps ?? []])),
          ...(at
            ? [...t.fs.files.entries()]
                .filter(([key]) => key.startsWith(at))
                .map(([key, value]) => `${key.slice(at.length)}\n${unstaged(String(value))}`)
                .sort()
            : []),
        ],
      };
    };
    const first = await t.exportNow();
    await flush();
    const tried = [look(t.jobs.submitted[0])];
    t.jobs.exit(first.job_id, -1, stderr);
    await flush(40);
    tried.push(...t.jobs.submitted.slice(1).map(look));
    const seen = {
      attempts: tried,
      decisions: restartDecisions().map((d) => d.record),
      reason: listExportRecords()[0]?.restartReason ?? null,
    };
    for (const open of listExports()) cancelExport(open.job_id, "app");
    await whenExportsSettle();
    __resetExportQueue();
    __resetProjectJobs();
    __resetJobSupervisor();
    useExportJob.setState({ calibrations: [] });
    await resetTestDocuments();
    return seen;
  }

  it("is started again one rung gentler when the PC ran short, as the same export drawn is, and the gentler rung still joins", async () => {
    const drawn = await stopOnce(false, SHORT);
    const joined = await stopOnce(true, SHORT);
    expect(drawn).toMatchObject({ decisions: ["eligible"], reason: "memory_short" });
    expect(drawn.attempts.map((attempt) => attempt.rung)).toEqual([0, 1]);
    expect(joined.decisions).toEqual(drawn.decisions);
    expect(joined.reason).toBe(drawn.reason);
    expect(joined.attempts.map((attempt) => attempt.rung)).toEqual([0, 1]);
    expect(joined.attempts.map((attempt) => attempt.joined)).toEqual([true, true]);
  });

  it("is not started again when it stops at its own ceiling, as the same export drawn is not", async () => {
    const drawn = await stopOnce(false, OWN_CEILING);
    const joined = await stopOnce(true, OWN_CEILING);
    expect(drawn).toMatchObject({ decisions: ["no_route"], reason: null });
    expect(drawn.attempts).toHaveLength(1);
    expect(joined.decisions).toEqual(drawn.decisions);
    expect(joined.attempts.map((attempt) => attempt.joined)).toEqual([true]);
  });

  it("on the graphics chip, streamed, where the read spends extra memory: started again once on the drawn export's own frugal command, byte for byte", async () => {
    vi.mocked(findChip).mockImplementation(async (sizeClass) => ({
      chip: {
        maker: "amd",
        adapter: { maker: "amd", device: "test", driver: "0" },
        sizeClass,
        ok: true,
        result: "passed",
        ssimMilli: 0,
        ms: 0,
      },
      events: [],
    }));
    useExportJob.getState().setEngine("partition-pipes-v1");
    const drawn = await stopOnce(false, OWN_CEILING);
    const joined = await stopOnce(true, OWN_CEILING);
    expect(drawn).toMatchObject({ decisions: ["eligible"], reason: "extra_memory" });
    expect(joined.decisions).toEqual(drawn.decisions);
    expect(joined.reason).toBe(drawn.reason);
    expect(joined.attempts.map((attempt) => attempt.joined)).toEqual([true, false]);
    expect(joined.attempts[0].command, "the joined export is not the drawn one").not.toEqual(
      drawn.attempts[0].command,
    );
    expect(joined.attempts[1].command).toEqual(drawn.attempts[1].command);
  });

  // The app's restart starts on the bare runner, with the Cancel of its gap as its signal (render.ts `retryOf`): the review of fix 4 found
  // that a Cancel did not reach the restart's reads, so a read that never answered held the export for ever: fix 4's read of a source (round 2),
  // then every read of the preparation (round 3: exportReads.ts, exportReadKit.ts).
  describe("is cancelled at once while its restart waits on a read that never answers", () => {
    beforeEach(() => __resetPictureChanges());
    afterEach(() => __resetExportFlags());
    it.each(READ_KINDS.map((kind) => [READ_NAMES[kind], kind] as const))(
      "%s: the read is told to stop, nothing more starts, and nothing is left on disk",
      async (_read, kind) => {
        for (const name of Object.values(LEAN_FLAG_NAMES)) __setExportFlag(name as never, true);
        const ways = Object.fromEntries(READ_KINDS.map((one) => [one, "answer"])) as Record<
          ReadKind,
          Way
        >;
        const every = { ways, seen: [] as { kind: ReadKind; signal?: AbortSignal }[] };
        const t = await setup({ opaque: true, every });
        // The first attempt's read fails, so the restart asks it again. A HEIF photo that cannot be decoded refuses the export, so its picture
        // is made, then lost before the restart (the preview's stand-ins are a cache), which makes it again.
        if (kind !== "heif") ways[kind] = "fail";
        const first = await t.exportNow();
        await vi.waitFor(() => expect(t.jobs.submitted).toHaveLength(1));
        if (kind === "heif")
          for (const key of [...t.fs.files.keys()])
            if (key.includes("/proxies/")) t.fs.files.delete(key);
        ways[kind] = "hang";
        every.seen.length = 0;
        t.jobs.exit(first.job_id, -1, SHORT);
        await vi.waitFor(() => expect(every.seen.some((seen) => seen.kind === kind)).toBe(true));
        expect(cancelExport(first.job_id, "person_card")).toBe(true);
        const ended = await Promise.race([
          whenExportEnds(first.job_id),
          new Promise<"still waiting">((r) => setTimeout(r, 3000, "still waiting")),
        ]);
        expect(ended, "the export ended at the Cancel").not.toBe("still waiting");
        expect(ended).toMatchObject({ state: "cancelled" });
        await whenExportsSettle();
        expect(t.jobs.submitted, "the restart never started").toHaveLength(1);
        // Its command was told to stop (a still's bytes are read with no command).
        for (const seen of every.seen.filter((one) => one.kind === kind && kind !== "bytes"))
          expect(seen.signal?.aborted, "the read was told to stop").toBe(true);
        expect(
          [...t.fs.files.keys()].filter((key) => key.startsWith("C:/Users/test/Downloads/")),
        ).toEqual([]);
      },
    );
  });
});

// art-daddy/backlog#474, fix 3: a one-pass export the graphics chip encodes, planned on a PC whose free memory is read, gives its clips' decoders
// the threads a share of that memory's ceiling holds (decoderBudget.ts). Those threads spend extra memory for speed, so the retry's rule holds them:
// an export of them that stops at the memory cap starts again once on today's command, never on the same one, and the next export of its kind is
// built on today's command at once while the peak they reached does not fit. The app process is played here, as above.
describe("an export whose clips' decoders the memory budget raised", () => {
  const PEAK = 3_865_470_566;
  const OWN_CEILING = `${resident(PEAK)}native render failed: render resident memory budget exceeded: sampled=${PEAK}, limit=3758096384\n`;
  /** The decoder threads named by the inputs of the one source the clips play, in a one-pass command: one for each of its pictures (the
   *  sounds linked to them name none, and a count left to ffmpeg would name none either). */
  const clipThreads = (args: readonly string[]): number[] => {
    const out: number[] = [];
    let start = 0;
    args.forEach((arg, index) => {
      if (arg !== "-i") return;
      const own = args.slice(start, index);
      start = index + 2;
      if (!args[index + 1].endsWith("a.mp4")) return;
      const at = own.lastIndexOf("-threads:v");
      if (at >= 0) out.push(Number(own[at + 1]));
    });
    return out;
  };
  /** A command with its inputs' decoder threads and the staging file's random part set aside: what an export and its restart share. */
  const besidesThreads = (args: readonly string[]): string[] => {
    const last = args.lastIndexOf("-i");
    return args
      .filter(
        (arg, index) => index > last || (arg !== "-threads:v" && args[index - 1] !== "-threads:v"),
      )
      .map((arg) => arg.replace(/\.[a-z0-9]{1,6}\.partial$/, ".X.partial"));
  };
  // This PC's graphics chip passed its test at every size: the app's own rule puts these exports on it.
  beforeEach(() => {
    __resetDecodedFrames();
    vi.mocked(findChip).mockImplementation(async (sizeClass) => ({
      chip: {
        maker: "amd",
        adapter: { maker: "amd", device: "test", driver: "0" },
        sizeClass,
        ok: true,
        result: "passed",
        ssimMilli: 0,
        ms: 0,
      },
      events: [],
    }));
  });
  afterEach(() => {
    vi.mocked(findChip).mockImplementation(async () => ({ chip: null, events: [] }));
    __resetDecodedFrames();
  });

  it("starts again once on today's command after a stop at the memory cap, never on the same one, and builds the next export of its kind on today's command at once while the peak it reached does not fit", async () => {
    const t = await setup();
    // Fourteen cuts of the one source, one after another: a 2-minute edit's shape, one pass on the chip.
    await addClipsTool(
      {
        entries: Array.from({ length: 13 }, (_, index) => ({
          media_ref: "a.mp4",
          timeline_in: 60 * (index + 1),
          timeline_out: 60 * (index + 2),
        })),
      },
      t.nextPage(),
    );
    const told: string[] = [];
    __setExportConfirmationForTests(async (message) => {
      told.push(message);
      return "continue";
    });
    try {
      pc.available = 32 * GIB;
      const first = await t.exportNow();
      await flush();
      const before = t.jobs.submitted[0];
      expect(before.steps ?? [], "one pass").toEqual([]);
      expect(before.args[before.args.lastIndexOf("-c:v") + 1], "on the chip").toBe(
        chipVideoArgs("amd", "medium").codec,
      );
      // The probe of the source says 1920 x 1080 and names no pixel format (3 bytes a pixel): six threads a clip fit in a quarter of the
      // 8 GiB ceiling of 32 GiB free, against today's one for fourteen clips. Written out here, not read from decoderBudget.ts.
      expect(clipThreads(before.args)).toEqual(Array(14).fill(6));
      t.jobs.exit(first.job_id, -1, OWN_CEILING);
      await flush(40);

      // Started again once, by itself, on today's command: every clip on today's one thread and every other argument the same, so not the
      // command that stopped.
      expect(t.jobs.submitted).toHaveLength(2);
      const after = t.jobs.submitted[1];
      expect(clipThreads(after.args)).toEqual(Array(14).fill(1));
      expect(besidesThreads(after.args)).toEqual(besidesThreads(before.args));
      expect(after.args.join(" ")).not.toBe(before.args.join(" "));
      expect(restartDecisions().map((d) => d.record)).toEqual(["eligible"]);
      expect(listExportRecords()[0]).toMatchObject({
        state: "running",
        attempt: 2,
        restarted: "gentler_setting",
        restartReason: "extra_memory",
      });
      // This PC keeps the stop as a peak of the faster settings: what it reached, with no time and no file.
      await whenExportTelemetrySettles();
      expect(useExportJob.getState().calibrations).toEqual([
        expect.objectContaining({
          engine: "file-sequence-v1",
          settings: "extra_memory",
          stopped: true,
          elapsedSeconds: 0,
          memoryBytes: PEAK,
        }),
      ]);
      t.jobs.exit(after.id, 0);
      await whenExportsSettle();
      await whenExportTelemetrySettles();

      // The next export of the same project with less room: three quarters of 4 GiB is 3 GiB, under what the stop reached, so today's command at
      // once (the budget alone would have given two threads a clip there).
      pc.available = 4 * GIB;
      const tight = await t.exportNow("tight");
      await flush();
      expect(t.jobs.submitted).toHaveLength(3);
      expect(clipThreads(t.jobs.submitted[2].args)).toEqual(Array(14).fill(1));
      t.jobs.exit(tight.job_id, 0);
      await whenExportsSettle();
      // With room for what the stop reached (16 GiB free: the 8 GiB ceiling), the budget's threads again.
      pc.available = 16 * GIB;
      const roomy = await t.exportNow("roomy");
      await flush();
      expect(t.jobs.submitted).toHaveLength(4);
      expect(clipThreads(t.jobs.submitted[3].args)).toEqual(Array(14).fill(6));
      t.jobs.exit(roomy.job_id, 0);
      await whenExportsSettle();
      // Nothing was asked about memory on the way.
      expect(told).toEqual([]);
    } finally {
      __setExportConfirmationForTests(null);
    }
  });
});

// art-daddy/backlog#474, fix 4, round 4: the app's own restart awaited its new attempt's start before it settled a Cancel, so a check of the
// filesystem that never answered kept the export "Starting again" after the person cancelled it: the review saw Cancel answer true and the row
// stay running, cancelling, until the check was let go. The restart now waits on its new attempt through the export's boundary
// (exportReads.ts `checkForExport`), and every check of the new attempt's start ends at the Cancel too.
describe("the app's own restart is cancelled at once, whatever its new attempt is waiting on", () => {
  /** An export whose first attempt ran short of memory, its restart held by `hold`, and the person's Cancel on its card, with what it ended as
   *  within 3 s. */
  async function cancelWhileRestarting(
    hold: (t: Awaited<ReturnType<typeof setup>>) => { reached: () => boolean },
  ) {
    const t = await setup();
    const first = await t.exportNow();
    await flush();
    const held = hold(t);
    t.jobs.exit(first.job_id, -1, SHORT);
    await vi.waitFor(() => expect(held.reached(), "the restart reached its wait").toBe(true));
    expect(listExportRecords().find((r) => r.job_id === first.job_id)).toMatchObject({
      restarting: expect.any(String),
    });
    expect(cancelExport(first.job_id, "person_card")).toBe(true);
    const ended = await Promise.race([
      whenExportEnds(first.job_id),
      new Promise<"still waiting">((r) => setTimeout(r, 3000, "still waiting")),
    ]);
    return { t, first: first.job_id as string, ended };
  }

  it("a check of the filesystem that never answers (its free name in Downloads): it ends cancelled, not starting again, and nothing more starts", async () => {
    const { t, first, ended } = await cancelWhileRestarting((t) => {
      let reached = false;
      // The restart's own check of its destination's name: the first attempt's clean-up, before the restart, answers as before.
      t.fs.hangs = (path) => {
        if (path !== DEST || !listExportRecords().some((r) => r.restarting)) return false;
        reached = true;
        return true;
      };
      return { reached: () => reached };
    });
    expect(ended, "the export ended at the Cancel, the check still unanswered").not.toBe(
      "still waiting",
    );
    expect(ended).toMatchObject({ state: "cancelled" });
    expect(listExportRecords().find((r) => r.job_id === first)?.restarting).toBeUndefined();
    await whenExportsSettle();
    expect(t.jobs.submitted, "the restart never started").toHaveLength(1);
    expect(
      [...t.fs.files.keys()].filter((key) => key.startsWith("C:/Users/test/Downloads/")),
    ).toEqual([]);
  });

  it("anything else it waits on (the PC's resources, read for the new attempt's plan, never answering): it ends cancelled at once, and the attempt let go later starts nothing", async () => {
    let letGo!: () => void;
    const { t, first, ended } = await cancelWhileRestarting(() => {
      pc.hold = new Promise<void>((resolve) => (letGo = resolve));
      pc.calls = 0;
      pc.holdCall = 2; // 1: the decision reads the PC; 2: the new attempt's plan (render.ts `planned`)
      return { reached: () => pc.calls >= 2 };
    });
    expect(ended, "the export ended at the Cancel, the read still unanswered").not.toBe(
      "still waiting",
    );
    expect(ended).toMatchObject({ state: "cancelled" });
    expect(listExportRecords().find((r) => r.job_id === first)?.restarting).toBeUndefined();
    letGo();
    await flush(40);
    await whenExportsSettle();
    expect(t.jobs.submitted, "the new attempt was not started after the Cancel").toHaveLength(1);
  });
});

// art-daddy/backlog#474, phase 3: a long export the AMD chip encodes is drawn in segments (exportSegments.ts), each of today's parts encoded by the
// chip into a file of its own and joined by copying. When it stops, what the app starts again is today's: a stop at the memory cap starts it again
// once on today's streamed command (its frugal build), a failure of the chip starts it again once on the processor (x264, streamed), and the
// person's Try again after any other failure is today's command, never in segments. What the app process is handed for each is held to what
// staging (c9f79d60) hands it for the same edit and the same stop, captured on staging's code by these same journeys. The app process is played.
describe("a long export drawn in segments, when it stops", () => {
  const PEAK = 3_865_470_566;
  const OWN_CEILING = `${resident(PEAK)}native render failed: render resident memory budget exceeded: sampled=${PEAK}, limit=3758096384\n`;
  const DRIVER_ERROR =
    "native render failed: [h264_amf @ 0000028f] Error submitting video frame to the encoder\n";
  const FILTER_ERROR = "native render failed: Error while filtering: Invalid argument\n";
  const FPS = 30;
  const block = (frame: number, outMs: number, speed = 1, last = false): string =>
    `frame=${frame}\nfps=${FPS}\nout_time_us=${Math.round(outMs * 1000)}\nspeed=${speed}x\nprogress=${last ? "end" : "continue"}\n`;
  const mark = (step: number): string => `artdaddy_step=${step}\n`;

  beforeEach(() => {
    vi.mocked(findChip).mockImplementation(async (sizeClass) => ({
      chip: {
        maker: "amd",
        adapter: { maker: "amd", device: "test", driver: "0" },
        sizeClass,
        ok: true,
        result: "passed",
        ssimMilli: 0,
        ms: 0,
      },
      events: [],
    }));
  });
  afterEach(() => {
    vi.mocked(findChip).mockImplementation(async () => ({ chip: null, events: [] }));
  });

  /** 41 cuts of 2 s (82 s at 30 fps): 41 sources, so the Automatic engine streams it in two of its parts, and the chip's export of it is drawn
   *  in segments: its sound, two segments of 1,230 frames, the join. */
  async function longCuts() {
    const t = await setup();
    // A job of several commands writes the file its last command makes: the staged file the export was handed.
    t.jobs.onStart = (spec) => t.fs.writeTextFile(String(spec.meta.stagePath), "a whole video");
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
  /** {@link longCuts}, exported and handed to the app process in segments. */
  async function longEdit() {
    const t = await longCuts();
    const first = await t.exportNow();
    await flush();
    expect(first.ok, JSON.stringify(first)).toBe(true);
    expect((t.jobs.submitted[0].meta.plan as Any).stepRoles).toEqual([
      "audio",
      "segment",
      "segment",
      "join",
    ]);
    return { t, first: first.job_id as string };
  }
  /** What the app process is handed for a job: its commands and the files staged for them, the staging file's random part set aside, hashed,
   *  without what art-daddy/backlog#1100 adds (keptGraph.ts), so that staging's hashes hold the rest. */
  const handed = (
    t: Awaited<ReturnType<typeof setup>>,
    spec: (typeof t.jobs.submitted)[number],
  ) => {
    const unstaged = (text: string) => text.replace(/\.[a-z0-9]{1,6}\.partial/g, ".X.partial");
    const at = spec.cwd ? `${joinPath(spec.cwd)}/` : null;
    const files = at
      ? [...t.fs.files.entries()]
          .filter(([key]) => key.startsWith(at))
          .map(([key, value]) => `${key.slice(at.length)}\n${unstaged(String(value))}`)
          .sort()
      : [];
    const commands = withoutKeptGraph([spec.args, spec.steps ?? []]);
    const text = JSON.stringify([unstaged(JSON.stringify(commands)), withoutKeptGraph(files)]);
    return createHash("sha256").update(text).digest("hex");
  };
  /** The app process reports the sound made, and the first segment started with no picture yet. */
  const afterSound = (t: Awaited<ReturnType<typeof setup>>, id: string) =>
    t.jobs.stdout(id, mark(0) + block(0, 82_000, 40, true) + mark(1) + block(0, 0, 0));
  /** The app process reports the sound made and the first 300 pictures of the first segment (12 % of them): early in the export. */
  const early = (t: Awaited<ReturnType<typeof setup>>, id: string) =>
    t.jobs.stdout(id, mark(0) + block(0, 82_000, 40, true) + mark(1) + block(300, 10_000, 6));
  /** ... and on: the first segment made, and 600 pictures of the second (74 % of them). */
  const late = (t: Awaited<ReturnType<typeof setup>>, id: string) =>
    t.jobs.stdout(id, block(1230, 41_000, 6, true) + mark(2) + block(600, 20_000, 6));
  /** The sound and both segments made, and the join halfway: it copies the segments into the file and encodes the sound. */
  const inTheJoin = (t: Awaited<ReturnType<typeof setup>>, id: string) =>
    t.jobs.stdout(
      id,
      mark(0) +
        block(0, 82_000, 40, true) +
        mark(1) +
        block(1230, 41_000, 6, true) +
        mark(2) +
        block(1230, 41_000, 6, true) +
        mark(3) +
        block(1230, 41_000, 20),
    );

  /** What staging (c9f79d60) hands the app process for the same edit, after the same stop, captured on staging's code by these journeys (the
   *  segments left out of them, which staging does not draw): the frugal build after a memory stop, the processor's after the chip's failure,
   *  and the person's Try again after another failure. */
  const STAGING_FRUGAL = "f2de36c3ff2631d0dd90ea5388cbd35625a5d82d0c158524d2504d123991f7eb";
  const STAGING_PROCESSOR = "566c90dc990e7d6568b2b0ef4f3999588afba2eed4b187e773ad9a265dccc84c";
  const STAGING_TRY_AGAIN = "1f0c148bd68937131d3470e908e23d63d42aac82581a5378a222388a57a30089";

  it.each([
    ["at its own memory ceiling early", () => OWN_CEILING, early],
    ["with the PC short of memory early", () => SHORT, early],
    // The sound runs first and makes no picture: the stop is as early as an export's can be (art-daddy/artdaddy#170 review, B1).
    [
      "at its own memory ceiling right after its sound, before its first picture",
      () => OWN_CEILING,
      afterSound,
    ],
  ])(
    "stopped %s, it starts again once by itself on today's streamed command, byte for byte staging's, with a memory restart's words",
    async (_how, stderr, upTo) => {
      const { t, first } = await longEdit();
      upTo(t, first);
      t.jobs.exit(first, -1, stderr());
      await flush(40);
      expect(restartDecisions().map((d) => d.record)).toEqual(["eligible"]);
      expect(t.jobs.submitted).toHaveLength(2);
      const again = t.jobs.submitted[1];
      expect((again.meta.plan as Any).transport, "streamed").toBe("partition-pipes-v1");
      expect((again.meta.plan as Any).stepRoles, "not in segments").toBeUndefined();
      expect(handed(t, again)).toBe(STAGING_FRUGAL);
      expect(listExportRecords()[0]).toMatchObject({
        state: "running",
        attempt: 2,
        restarted: "gentler_setting",
        restartReason: "extra_memory",
      });
      expect(restartWords("extra_memory")).toEqual(restartWords("memory_short"));
      const [listed] = await outcomes();
      expect(listed).toMatchObject({ job_id: first, attempt: 2, restarted: "gentler_setting" });
      t.jobs.exit(again.id, 0);
      expect(await whenExportEnds(first)).toMatchObject({ state: "done" });
      await whenExportsSettle();
    },
  );

  it("is not started again once a quarter of its pictures is made, as any export: the stop then is final", async () => {
    const { t, first } = await longEdit();
    early(t, first);
    late(t, first);
    t.jobs.exit(first, -1, OWN_CEILING);
    await flush(40);
    expect(restartDecisions().map((d) => d.record)).toEqual(["late"]);
    expect(t.jobs.submitted).toHaveLength(1);
    expect(listExportRecords()[0]).toMatchObject({ job_id: first, state: "failed" });
  });

  it("stopped by the graphics chip part-way, it starts again once by itself on the processor: x264, streamed, byte for byte staging's", async () => {
    const { t, first } = await longEdit();
    early(t, first);
    t.jobs.exit(first, -1, DRIVER_ERROR);
    await flush(40);
    expect(restartDecisions().map((d) => d.record)).toEqual(["eligible"]);
    expect(t.jobs.submitted).toHaveLength(2);
    const again = t.jobs.submitted[1];
    expect((again.meta.telemetry as Any).choice?.encoder ?? "x264", "on the processor").toBe(
      "x264",
    );
    expect((again.meta.plan as Any).transport, "streamed").toBe("partition-pipes-v1");
    expect((again.meta.plan as Any).stepRoles, "not in segments").toBeUndefined();
    expect(handed(t, again)).toBe(STAGING_PROCESSOR);
    expect(listExportRecords()[0]).toMatchObject({
      attempt: 2,
      restarted: "processor",
      restartReason: "chip_failed",
    });
    t.jobs.exit(again.id, 0);
    expect(await whenExportEnds(first)).toMatchObject({ state: "done" });
    await whenExportsSettle();
  });

  // The same chip failing a segment by crashing, which prints nothing (art-daddy/artdaddy#187, review 187-b at the merge of staging): the app
  // process's own word on the segment's end (stream/group.rs) says it ran the chip's encoder and faulted, and the export starts again on the
  // processor as for the chip's loud failure. The join only copies the segments: its crash is not the chip's, and the chip is not set aside.
  const encoderWord = (ended: string, final: boolean, chip: boolean, status = "signal 11") =>
    `native render encoder: ${JSON.stringify({ chip, ended, final, status })}\n`;
  const CRASH = "native render failed: worker exited with signal: 11 (SIGSEGV)\n";

  it("stopped by a crash of the graphics chip in a segment, which prints nothing, it starts again once by itself on the processor, as for the chip's own words", async () => {
    const { t, first } = await longEdit();
    early(t, first);
    vi.mocked(markChipSuspect).mockClear();
    t.jobs.exit(first, -1, encoderWord("faulted", false, true) + CRASH);
    await flush(40);
    expect(restartDecisions().map((d) => d.record)).toEqual(["eligible"]);
    expect(t.jobs.submitted).toHaveLength(2);
    const again = t.jobs.submitted[1];
    expect((again.meta.telemetry as Any).choice?.encoder ?? "x264", "on the processor").toBe(
      "x264",
    );
    expect((again.meta.plan as Any).stepRoles, "not in segments").toBeUndefined();
    expect(handed(t, again)).toBe(STAGING_PROCESSOR);
    expect(listExportRecords()[0]).toMatchObject({
      attempt: 2,
      restarted: "processor",
      restartReason: "chip_failed",
    });
    expect(markChipSuspect).toHaveBeenCalledTimes(1);
    t.jobs.exit(again.id, 0);
    expect(await whenExportEnds(first)).toMatchObject({ state: "done" });
    await whenExportsSettle();
  });

  it("failed by a crash of its join, which copies the segments on no chip, the chip is not set aside", async () => {
    const { t, first } = await longEdit();
    inTheJoin(t, first);
    vi.mocked(markChipSuspect).mockClear();
    t.jobs.exit(first, -1, encoderWord("faulted", true, false) + CRASH);
    await flush(40);
    expect(t.jobs.submitted).toHaveLength(1);
    const ended = await whenExportEnds(first);
    expect(ended).toMatchObject({ state: "failed" });
    expect(ended?.chipFailed).toBeUndefined();
    expect(markChipSuspect).not.toHaveBeenCalled();
    await whenExportsSettle();
  });

  // Review 187-r3 (B1), its replay: the two segments run side by side, and the second said it ended well after the first said its
  // worker faulted and before the first's failure was heard. The app process ends the output with the failed segment's own words and
  // names the evidence of that segment alone as the failed step's, the output and evidence its own tests make of that order
  // (jobs/parallel_tests.rs, the same fixture), and the export starts again on the processor, once, into the one file, as for any
  // crash of the chip.
  it("stopped by a crash of the graphics chip in one segment while the segment beside it ended well, it starts again once by itself on the processor", async () => {
    const { t, first } = await longEdit();
    early(t, first);
    vi.mocked(markChipSuspect).mockClear();
    t.jobs.exit(first, -1, ownWords.stderr, ownWords.failedStep);
    await flush(40);
    expect(restartDecisions().map((d) => d.record)).toEqual(["eligible"]);
    expect(t.jobs.submitted).toHaveLength(2);
    const again = t.jobs.submitted[1];
    expect((again.meta.telemetry as Any).choice?.encoder ?? "x264", "on the processor").toBe(
      "x264",
    );
    expect((again.meta.plan as Any).stepRoles, "not in segments").toBeUndefined();
    expect(handed(t, again)).toBe(STAGING_PROCESSOR);
    expect(listExportRecords()[0]).toMatchObject({
      attempt: 2,
      restarted: "processor",
      restartReason: "chip_failed",
    });
    expect(markChipSuspect).toHaveBeenCalledTimes(1);
    t.jobs.exit(again.id, 0);
    expect(await whenExportEnds(first)).toMatchObject({ state: "done" });
    await whenExportsSettle();
    expect(t.jobs.submitted).toHaveLength(2);
    expect(await t.fs.exists(DEST)).toBe(true);
    expect(
      [...t.fs.files.keys()].filter((key) => key.startsWith("C:/Users/test/Downloads/")),
    ).toEqual([DEST]);
  });

  // Review 187-r3 (B2), its replay: each segment warned at its start that it could not read the chip's B-frame capability, encoded on
  // and ended well; then the join, which copies them on no chip, crashed. A segment's warning is not the join's failure: the evidence of
  // the step it failed on is the join's own.
  it("failed by a crash of its join after each segment warned of the chip and ended well, the chip is not set aside", async () => {
    const { t, first } = await longEdit();
    inTheJoin(t, first);
    vi.mocked(markChipSuspect).mockClear();
    const segment = AMF_B_FRAME_WARNING + encoderWord("completed", false, true, "exit 0");
    const join = encoderWord("faulted", true, false) + CRASH;
    t.jobs.exit(first, -1, segment + segment + join, join);
    await flush(40);
    expect(t.jobs.submitted).toHaveLength(1);
    const ended = await whenExportEnds(first);
    expect(ended).toMatchObject({ state: "failed" });
    expect(ended?.chipFailed).toBeUndefined();
    expect(markChipSuspect).not.toHaveBeenCalled();
    await whenExportsSettle();
  });

  // Review 187-r3, round 5 (its blocker), its replay: the two segments run side by side on the chip. The first warned at its start that
  // the encoder could not read the chip's B-frame capability, encoded on and ended well; the second failed in its filters, and the app
  // process says it ran the chip's encoder and failed. The job's whole output carries the first segment's warning, for the report; the
  // evidence of the step it failed on is the second segment's alone: the output and evidence the app process's own tests make of that
  // run (jobs/parallel_tests.rs, the same fixture). A filter that cannot be made fails the same way on any encoder: the export fails
  // once, is not started again on the processor, and the chip is not set aside.
  it("failed in a segment's filters while the segment beside it warned of the chip and ended well, it is not started again and the chip is not set aside", async () => {
    expect(warned.said[0].chunk).toBe(AMF_B_FRAME_WARNING);
    const { t, first } = await longEdit();
    early(t, first);
    vi.mocked(markChipSuspect).mockClear();
    t.jobs.exit(first, -1, warned.stderr, warned.failedStep);
    await flush(40);
    expect(t.jobs.submitted).toHaveLength(1);
    const ended = await whenExportEnds(first);
    expect(ended).toMatchObject({ state: "failed" });
    expect(ended?.chipFailed).toBeUndefined();
    expect(markChipSuspect).not.toHaveBeenCalled();
    await whenExportsSettle();
  });

  // The same run, but the failed segment's own words say the chip's encoder failed: the chip's failure, whatever the segment beside it
  // warned, and the export starts again once by itself on the processor.
  it("failed by the chip's encoder in one segment while the segment beside it warned and ended well, it starts again once by itself on the processor", async () => {
    const { t, first } = await longEdit();
    early(t, first);
    vi.mocked(markChipSuspect).mockClear();
    const filters = warned.said[1].chunk;
    const encoderFailed =
      "[h264_amf @ 0000028f3c1d5a40] SubmitInput() failed with error 6\n" +
      "[h264_amf @ 0000028f3c1d5a40] Error submitting video frame to the encoder\nConversion failed!\n";
    const failedStep = warned.failedStep.replace(filters, encoderFailed);
    expect(failedStep).not.toBe(warned.failedStep);
    t.jobs.exit(first, -1, warned.stderr.replace(filters, encoderFailed), failedStep);
    await flush(40);
    expect(restartDecisions().map((d) => d.record)).toEqual(["eligible"]);
    expect(t.jobs.submitted).toHaveLength(2);
    const again = t.jobs.submitted[1];
    expect(handed(t, again)).toBe(STAGING_PROCESSOR);
    expect(listExportRecords()[0]).toMatchObject({
      attempt: 2,
      restarted: "processor",
      restartReason: "chip_failed",
    });
    expect(markChipSuspect).toHaveBeenCalledTimes(1);
    t.jobs.exit(again.id, 0);
    expect(await whenExportEnds(first)).toMatchObject({ state: "done" });
    await whenExportsSettle();
  });

  // Review 187-r3, round 7 (its blocker), its replay: both segments decoded a source whose pictures hold more slices than FFmpeg's
  // decoder was built for, warned "recompile if there are artifacts", decoded on and ended well on the chip; then the join was refused
  // at its start. The app process says the join never ran, and its error carries no account of a failure (jobs.rs
  // `end_with_own_words`, the refused start of jobs/parallel_tests.rs). Refused for words no reason has of its own, the job's whole
  // output reads as a render that failed, never as a check of the finished file (the decoder's "artifacts"); refused because a source
  // changed while a segment ran, it reads as that. The step the export failed on ran no chip's encoder. It fails once, the chip is not
  // set aside, and the person's Try again keeps the chip.
  const SEGMENT_WARNED = H264_SLICES_WARNING + encoderWord("completed", false, true, "exit 0");
  const refusedAtStart = (step: number, words: string) =>
    encoderWord("unknown", step === 4, false, "not started") +
    `${words}\nrender step ${step} of 4 failed\n`;
  const REFUSALS = [
    [
      "because its worker could not be tied to the export's job",
      "could not start ffmpeg: could not tie the render worker to the export's job: [windows 1816] Not enough quota is available to process this command. (os error 1816)",
      "render_failed",
    ],
    ["because a source changed", "export source changed; recovery refused", "source_changed"],
  ] as const;

  it.each(REFUSALS)(
    "refused at the start of its join %s, after each segment warned of artifacts and ended well, it is not started again, the chip is not set aside and Try again keeps the chip",
    async (_why, words, reading) => {
      const { t, first } = await longEdit();
      t.jobs.stdout(
        first,
        mark(0) +
          block(0, 82_000, 40, true) +
          mark(1) +
          block(1230, 41_000, 6, true) +
          mark(2) +
          block(1230, 41_000, 6, true),
      );
      vi.mocked(markChipSuspect).mockClear();
      const join = refusedAtStart(4, words);
      t.jobs.exit(first, -1, SEGMENT_WARNED + SEGMENT_WARNED + join, join);
      await flush(40);
      expect(t.jobs.submitted).toHaveLength(1);
      const ended = await whenExportEnds(first);
      expect(ended).toMatchObject({ state: "failed" });
      expect(failureOf(ended?.error).code, "the whole output's reading").toBe(reading);
      expect(ended?.chipFailed).toBeUndefined();
      expect(markChipSuspect).not.toHaveBeenCalled();
      await retryExport(first);
      await flush(40);
      expect(t.jobs.submitted).toHaveLength(2);
      const again = t.jobs.submitted[1];
      expect((again.meta.telemetry as Any).choice?.encoder ?? "x264", "on the chip").toBe("amd");
      t.jobs.exit(again.id, 0);
      await whenExportsSettle();
    },
  );

  // The same warning beside a segment refused at its start, in both orders the app process can hear the two segments end: the segment
  // beside it ended well first, or was stopped for the refusal. The refused segment never ran the chip's encoder.
  const BESIDE = [
    ["after the segment beside it ended well", SEGMENT_WARNED],
    [
      "and the segment beside it was stopped for it",
      H264_SLICES_WARNING + encoderWord("stopped", false, true, "exit 0x53544f50"),
    ],
  ] as const;
  it.each(
    BESIDE.flatMap(([order, beside]) =>
      REFUSALS.map(([why, words, reading]) => [order, why, beside, words, reading] as const),
    ),
  )(
    "refused at the start of a segment %s, %s, after a warning of artifacts, it is not started again and the chip is not set aside",
    async (_order, _why, beside, words, reading) => {
      const { t, first } = await longEdit();
      early(t, first);
      vi.mocked(markChipSuspect).mockClear();
      const refused = refusedAtStart(3, words);
      t.jobs.exit(first, -1, beside + refused, refused);
      await flush(40);
      expect(t.jobs.submitted).toHaveLength(1);
      const ended = await whenExportEnds(first);
      expect(ended).toMatchObject({ state: "failed" });
      expect(failureOf(ended?.error).code, "the whole output's reading").toBe(reading);
      expect(ended?.chipFailed).toBeUndefined();
      expect(markChipSuspect).not.toHaveBeenCalled();
      await whenExportsSettle();
    },
  );

  it.each([
    ["early", early],
    // A plain cut project (no lean path ran, no spans joined) whose join failed (art-daddy/artdaddy#170 review, S3).
    ["in its join, after both segments ended,", inTheJoin],
  ])(
    "failed %s for a reason the chip does not explain, it is not started again, and the person's Try again is today's command, never in segments",
    async (_when, upTo) => {
      const { t, first } = await longEdit();
      const lean = (t.jobs.submitted[0].meta.telemetry as Any).plan.lean;
      expect(lean, "a plain cut project").toMatchObject({ ran: [], segmented: true });
      expect(lean.joined, "no spans joined").toBeUndefined();
      upTo(t, first);
      t.jobs.exit(first, -1, FILTER_ERROR);
      await flush(40);
      expect(t.jobs.submitted).toHaveLength(1);
      expect(listExportRecords()[0]).toMatchObject({
        job_id: first,
        state: "failed",
        canRetry: true,
      });
      await retryExport(first);
      await flush(40);
      expect(t.jobs.submitted).toHaveLength(2);
      const again = t.jobs.submitted[1];
      expect((again.meta.plan as Any).stepRoles, "not in segments").toBeUndefined();
      expect((again.meta.plan as Any).transport, "streamed").toBe("partition-pipes-v1");
      expect(handed(t, again)).toBe(STAGING_TRY_AGAIN);
      t.jobs.exit(again.id, 0);
      await whenExportsSettle();
    },
  );

  // The quarter rule counts pictures (art-daddy/artdaddy#171, review round 2, S1). A quarter of this export's 2,460 pictures is 615. Its bar keeps the
  // last tenth for the join, so it shows nine tenths of the pictures' share; what the restart reads is the share itself, whether one segment made
  // the pictures or two side by side, each chunk after its own step's mark.
  /** The sound made, then the pictures each running segment has made: the first segment's alone, or the first's and the second's side by side. */
  const pictured =
    (made: readonly number[]) => (t: Awaited<ReturnType<typeof setup>>, id: string) =>
      t.jobs.stdout(
        id,
        mark(0) +
          block(0, 82_000, 40, true) +
          made.map((frames, i) => mark(1 + i) + block(frames, (frames / FPS) * 1000, 6)).join(""),
      );

  it.each([
    ["one short of a quarter of its pictures, all made by its first segment,", [614], "eligible"],
    ["a quarter of its pictures exactly, all made by its first segment,", [615], "late"],
    ["one past a quarter of its pictures, all made by its first segment,", [616], "late"],
    [
      "one short of a quarter of its pictures, made by two segments side by side,",
      [400, 214],
      "eligible",
    ],
    ["a quarter of its pictures exactly, made by two segments side by side,", [400, 215], "late"],
    ["one past a quarter of its pictures, made by two segments side by side,", [400, 216], "late"],
  ] as const)(
    "stopped at its own memory ceiling with %s the restart reads the share of its pictures, not the bar: before a quarter it starts again once, from a quarter on the stop is final",
    async (_made, made, verdict) => {
      const { t, first } = await longEdit();
      pictured(made)(t, first);
      const pictures = made.reduce((total, frames) => total + frames, 0);
      const feed = liveFeedOf(useExportJob.getState(), first)!;
      expect(feed.fraction, "the card's bar: nine tenths of the pictures' share").toBeCloseTo(
        (0.9 * pictures) / 2460,
        12,
      );
      expect(producedFraction(feed), "what the restart will read").toBe(pictures / 2460);
      t.jobs.exit(first, -1, OWN_CEILING);
      await flush(40);
      expect((decided.at(-1) as Any).progress.producedFraction, "what the restart read").toBe(
        pictures / 2460,
      );
      expect(restartDecisions().map((d) => d.record)).toEqual([verdict]);
      if (verdict === "eligible") {
        expect(t.jobs.submitted).toHaveLength(2);
        expect(handed(t, t.jobs.submitted[1])).toBe(STAGING_FRUGAL);
        t.jobs.exit(t.jobs.submitted[1].id, 0);
        expect(await whenExportEnds(first)).toMatchObject({ state: "done" });
      } else {
        expect(t.jobs.submitted).toHaveLength(1);
        expect(listExportRecords()[0]).toMatchObject({ job_id: first, state: "failed" });
      }
      await whenExportsSettle();
    },
  );

  it("has made all of its pictures from its last picture on and through its join, as the restart reads it, wherever its bar stands in the last tenth", async () => {
    const { t, first } = await longEdit();
    const feed = () => liveFeedOf(useExportJob.getState(), first)!;
    t.jobs.stdout(
      first,
      mark(0) +
        block(0, 82_000, 40, true) +
        mark(1) +
        block(1230, 41_000, 6, true) +
        mark(2) +
        block(1230, 41_000, 6, true),
    );
    expect(feed().fraction, "every picture made, the join not started").toBeCloseTo(0.9, 12);
    expect(producedFraction(feed())).toBe(1);
    t.jobs.stdout(first, mark(3) + block(1230, 41_000, 20));
    expect(feed().fraction, "the join halfway").toBeCloseTo(0.95, 12);
    expect(producedFraction(feed())).toBe(1);
    t.jobs.exit(first, -1, OWN_CEILING);
    await flush(40);
    expect((decided.at(-1) as Any).progress.producedFraction).toBe(1);
    expect(restartDecisions().map((d) => d.record)).toEqual(["late"]);
    expect(t.jobs.submitted).toHaveLength(1);
  });

  // A failure no recipe can cause (a drive that cannot be written, a source that is gone) is not the segments' doing, but segments write
  // files of their own that today's command does not: the person's Try again is today's command all the same, never in segments, and so is the
  // Try again after the same failure again (art-daddy/artdaddy#171, review round 2, S2). A lean export keeps its recipe after such a failure, as
  // before: exportRetryPlain.test.ts. A full drive is the segments' doing when they sit on it beside the joined file: the next test.
  it.each(["storage_unavailable", "source_unavailable"] as const)(
    "failed for %s, a failure no recipe can cause, the person's Try again is today's command, never in segments, and so is the one after it",
    async (reason) => {
      const { t, first } = await longEdit();
      early(t, first);
      const error = `native render failed: ${FAILURE_TEXTS[reason]}\n`;
      t.jobs.exit(first, -1, error);
      await flush(40);
      expect(t.jobs.submitted, "not started again by itself").toHaveLength(1);
      const failed = listExportRecords()[0];
      expect(failed).toMatchObject({ job_id: first, state: "failed", canRetry: true });
      expect(failureOf(failed.error).code).toBe(reason);
      await retryExport(first);
      await flush(40);
      expect(t.jobs.submitted).toHaveLength(2);
      const again = t.jobs.submitted[1];
      expect((again.meta.plan as Any).stepRoles, "not in segments").toBeUndefined();
      expect((again.meta.plan as Any).transport, "streamed").toBe("partition-pipes-v1");
      expect(handed(t, again)).toBe(STAGING_TRY_AGAIN);
      // The same failure once more, and Try again once more: still today's command.
      t.jobs.exit(again.id, -1, error);
      await flush(40);
      expect(listExportRecords().find((r) => r.job_id === again.id)).toMatchObject({
        state: "failed",
        canRetry: true,
      });
      await retryExport(again.id);
      await flush(40);
      expect(t.jobs.submitted).toHaveLength(3);
      const third = t.jobs.submitted[2];
      expect((third.meta.plan as Any).stepRoles, "not in segments").toBeUndefined();
      expect((third.meta.plan as Any).transport, "streamed").toBe("partition-pipes-v1");
      expect(handed(t, third)).toBe(STAGING_TRY_AGAIN);
      t.jobs.exit(third.id, 0);
      await whenExportsSettle();
    },
  );

  // The segments sit on the disk beside the joined file, so a full disk can be theirs below any room the app set aside (review of #257 round 1,
  // F1): started again by itself once, in one piece. A full disk again in one piece stands, and the person's Try again is today's command.
  it("found the disk full, it starts again by itself once in one piece; full again, it stands, and its Try again is today's command", async () => {
    const { t, first } = await longEdit();
    early(t, first);
    const error = `native render failed: ${FAILURE_TEXTS.storage_full}\n`;
    t.jobs.exit(first, -1, error);
    await flush(40);
    expect(restartDecisions().map((d) => d.record)).toEqual(["eligible"]);
    expect(restartDecisions()[0].failure).toMatchObject({ guard: null, diskFull: true });
    expect(t.jobs.submitted, "started again by itself").toHaveLength(2);
    const again = t.jobs.submitted[1];
    expect((again.meta.plan as Any).stepRoles, "not in segments").toBeUndefined();
    expect((again.meta.plan as Any).transport, "streamed").toBe("partition-pipes-v1");
    t.jobs.exit(again.id, -1, error);
    await flush(40);
    expect(t.jobs.submitted, "one restart by itself, never two").toHaveLength(2);
    const failed = listExportRecords()[0];
    expect(failed).toMatchObject({ state: "failed", canRetry: true });
    expect(failureOf(failed.error).code).toBe("storage_full");
    await retryExport(first);
    await flush(40);
    expect(t.jobs.submitted).toHaveLength(3);
    const third = t.jobs.submitted[2];
    expect((third.meta.plan as Any).stepRoles, "not in segments").toBeUndefined();
    expect((third.meta.plan as Any).transport, "streamed").toBe("partition-pipes-v1");
    expect(handed(t, third)).toBe(STAGING_TRY_AGAIN);
    t.jobs.exit(third.id, 0);
    await whenExportsSettle();
  });

  // art-daddy/backlog#86 beside art-daddy/backlog#604's restart: where this PC measured the file's size (from an export in one piece) but never
  // the temporary files, the pre-start check compares the drive with the file alone, the restart's check too, and a question there refuses it.
  it.each([
    ["the file fits the drive once it is cleared", 2 * GIB, 1],
    ["not even the file fits the drive once it is cleared", GIB / 1024, 0],
  ])(
    "found the disk full where only the file's size was measured, and %s: the card says the drive ran out of space",
    async (_how, freeAfter, restarts) => {
      const t = await longCuts();
      const warm = await t.exportNow("warm");
      await flush();
      const descriptor = (t.jobs.submitted[0].meta.telemetry as Any).calibration;
      cancelExport(warm.job_id, "app");
      await whenExportsSettle();
      useExportJob.getState().rememberCalibration({
        ...descriptor,
        engine: "partition-pipes-v1",
        elapsedSeconds: 2 * descriptor.workload.durationSeconds,
        finalBytes: GIB / 10,
        memoryBytes: null,
        temporaryBytes: null,
      });
      pc.destinationFree = 2 * GIB;
      useEditor.setState({ projectId: "p", store: t.store });
      render(createElement(ExportCard));
      const first = await t.exportNow();
      await flush();
      expect((t.jobs.submitted[1].meta.plan as Any).stepRoles).toContain("join");
      early(t, first.job_id);
      pc.destinationFree = freeAfter;
      const full = `native render failed: ${FAILURE_TEXTS.storage_full}\n`;
      t.jobs.exit(first.job_id, -1, full);
      await act(async () => {
        await flush(40);
      });
      expect(t.jobs.submitted).toHaveLength(2 + restarts);
      if (restarts) {
        t.jobs.exit(t.jobs.submitted[2].id, -1, full);
        await act(async () => {
          await flush(40);
        });
        expect(t.jobs.submitted, "one restart by itself, never two").toHaveLength(3);
      } else
        expect(restartDecisions().map((d) => d.record)).toEqual(["eligible", "refused_at_door"]);
      expect(
        screen.getByText("A drive ran out of space. Free up some space and try again."),
      ).toBeVisible();
    },
  );

  it("started again by itself after a memory stop, and failed again for another reason, its person's Try again is today's command, never in segments", async () => {
    const { t, first } = await longEdit();
    early(t, first);
    t.jobs.exit(first, -1, OWN_CEILING);
    await flush(40);
    expect(restartDecisions().map((d) => d.record)).toEqual(["eligible"]);
    expect(t.jobs.submitted).toHaveLength(2);
    const again = t.jobs.submitted[1];
    expect(handed(t, again)).toBe(STAGING_FRUGAL);
    t.jobs.exit(again.id, -1, FILTER_ERROR);
    await flush(40);
    expect(t.jobs.submitted, "one restart by itself, never two").toHaveLength(2);
    expect(listExportRecords()[0]).toMatchObject({ state: "failed", canRetry: true });
    await retryExport(first);
    await flush(40);
    expect(t.jobs.submitted).toHaveLength(3);
    const third = t.jobs.submitted[2];
    expect((third.meta.plan as Any).stepRoles, "not in segments").toBeUndefined();
    expect((third.meta.plan as Any).transport, "streamed").toBe("partition-pipes-v1");
    // Staging (c9f79d60) hands the app process the same Try again after this journey: captured on its code by it, the progress before the stop
    // left out.
    expect(handed(t, third)).toBe(STAGING_TRY_AGAIN);
    t.jobs.exit(third.id, 0);
    await whenExportsSettle();
  });

  // art-daddy/backlog#604: the room a segmented export's files need is counted before it starts, from what the graphics chip was measured to write at
  // each quality, with a margin, and a count can still come short (a busier picture than any measured). The app process stops an export whose files
  // outgrow the room it was given: its segments, or the joined file in the room the segments leave it. Such an export starts again once by itself, in
  // one piece: today's streamed command, the person's own Try again byte for byte, however much of it was made, and it ends done.
  const SEGMENTS_FULL = "native render failed: export scratch budget exceeded before write\n";
  const ROOM = 1_073_741_824;
  const JOIN_FULL = `native render failed: native output capacity exceeded: offset=${ROOM - 65_536}, bytes=262144, cap=${ROOM}\n`;
  // The account the app process gives of the joined file it removed, the room's own numbers in it, then the join's end.
  const JOIN_REMOVED = `native output write boundary refused completion: ${JSON.stringify({
    limit: ROOM,
    observed: ROOM,
    producer_complete: false,
    sink_error: null,
    cleaned: true,
  })}\nnative render failed: worker exited with code 1\n`;
  /** ... the first segment made and part of the second: past a quarter of its pictures. */
  const pastAQuarter = (t: Awaited<ReturnType<typeof setup>>, id: string) => {
    early(t, id);
    late(t, id);
  };

  it.each([
    ["its segments outgrew the room counted for them, early", SEGMENTS_FULL, early],
    [
      "its segments outgrew the room counted for them, past a quarter of its pictures",
      SEGMENTS_FULL,
      pastAQuarter,
    ],
    ["its joined file outgrew the room its segments left it", JOIN_FULL, inTheJoin],
    ["its joined file was removed at the room its segments left it", JOIN_REMOVED, inTheJoin],
    ["it found the disk full", `native render failed: ${FAILURE_TEXTS.storage_full}\n`, early],
  ])(
    "stopped because %s, it starts again once by itself in one piece, the person's Try again byte for byte, and ends done with the whole video",
    async (_how, stderr, upTo) => {
      const { t, first } = await longEdit();
      upTo(t, first);
      t.jobs.exit(first, -1, stderr);
      await flush(40);
      expect(
        restartDecisions().map((d) => d.record),
        "started again by itself",
      ).toEqual(["eligible"]);
      expect(t.jobs.submitted).toHaveLength(2);
      const again = t.jobs.submitted[1];
      expect((again.meta.plan as Any).stepRoles, "not in segments").toBeUndefined();
      expect((again.meta.plan as Any).transport, "streamed").toBe("partition-pipes-v1");
      expect(handed(t, again)).toBe(STAGING_TRY_AGAIN);
      expect(listExportRecords()[0]).toMatchObject({
        state: "running",
        attempt: 2,
        restarted: "in_one_piece",
        restartReason: "segments_scratch",
      });
      const [listed] = await outcomes();
      expect(listed).toMatchObject({ job_id: first, attempt: 2, restarted: "in_one_piece" });
      t.jobs.exit(again.id, 0);
      const ended = await whenExportEnds(first);
      expect(ended).toMatchObject({ state: "done" });
      expect(new TextDecoder().decode(await t.store.readBytes(ended!.destPath))).toBe(
        "a whole video",
      );
      await whenExportsSettle();
    },
  );

  it("started again in one piece and stopped again, it is not started a second time: the failure shows, and Try again is today's command", async () => {
    const { t, first } = await longEdit();
    early(t, first);
    t.jobs.exit(first, -1, SEGMENTS_FULL);
    await flush(40);
    expect(t.jobs.submitted).toHaveLength(2);
    const again = t.jobs.submitted[1];
    t.jobs.exit(again.id, -1, JOIN_FULL);
    await flush(40);
    expect(t.jobs.submitted, "one restart by itself, never two").toHaveLength(2);
    expect(listExportRecords()[0]).toMatchObject({ state: "failed", canRetry: true });
    await retryExport(first);
    await flush(40);
    expect(t.jobs.submitted).toHaveLength(3);
    expect(handed(t, t.jobs.submitted[2])).toBe(STAGING_TRY_AGAIN);
    t.jobs.exit(t.jobs.submitted[2].id, 0);
    await whenExportsSettle();
  });

  // Review of art-daddy/artdaddy#257 round 1, F4: the card said the segments' words for an export they started again in one piece only when
  // that stopped for memory, which they are not about, and the plain words when it really did not fit again. Each failure in its own words.
  const NOT_EVEN_IN_ONE_PIECE =
    "This export did not fit the space set aside for exports, even in one piece. Export a shorter part or choose a lower quality.";
  it.each([
    [
      "outgrew the room counted for its files in one piece too",
      SEGMENTS_FULL,
      NOT_EVEN_IN_ONE_PIECE,
    ],
    ["reached the room left for its file in one piece too", JOIN_FULL, NOT_EVEN_IN_ONE_PIECE],
    ["was removed at the room left for its file", JOIN_REMOVED, NOT_EVEN_IN_ONE_PIECE],
    [
      "ran short of memory",
      SHORT,
      "Your PC ran short of memory. Close other programs and try again.",
    ],
    [
      "found the disk full",
      `native render failed: ${FAILURE_TEXTS.storage_full}\n`,
      "A drive ran out of space. Free up some space and try again.",
    ],
  ])(
    "started again in one piece by itself, then it %s: the card says so in the words for that failure",
    async (_how, stderr, sentence) => {
      const { t, first } = await longEdit();
      early(t, first);
      useEditor.setState({ projectId: "p", store: t.store });
      render(createElement(ExportCard));
      t.jobs.exit(first, -1, SEGMENTS_FULL);
      await act(async () => {
        await flush(40);
      });
      expect(t.jobs.submitted, "started again by itself").toHaveLength(2);
      t.jobs.exit(t.jobs.submitted[1].id, -1, stderr);
      await act(async () => {
        await flush(40);
      });
      expect(t.jobs.submitted, "one restart by itself, never two").toHaveLength(2);
      expect(listExportRecords()[0]).toMatchObject({
        state: "failed",
        attempt: 2,
        restartReason: "segments_scratch",
      });
      expect(screen.getByText("Export stopped")).toBeVisible();
      expect(screen.getByText(sentence)).toBeVisible();
      expect(screen.queryAllByText(/even in one piece/)).toHaveLength(
        sentence === NOT_EVEN_IN_ONE_PIECE ? 1 : 0,
      );
    },
  );

  it("with segments switched off while it ran, it is not started again by itself: the failure shows, and Try again is today's command", async () => {
    const { t, first } = await longEdit();
    try {
      __setExportFlag("segments", false);
      early(t, first);
      t.jobs.exit(first, -1, SEGMENTS_FULL);
      await flush(40);
      expect(restartDecisions().map((d) => d.record)).toEqual(["flag_off"]);
      expect(t.jobs.submitted).toHaveLength(1);
      expect(listExportRecords()[0]).toMatchObject({
        job_id: first,
        state: "failed",
        canRetry: true,
      });
      await retryExport(first);
      await flush(40);
      expect(t.jobs.submitted).toHaveLength(2);
      expect(handed(t, t.jobs.submitted[1])).toBe(STAGING_TRY_AGAIN);
      t.jobs.exit(t.jobs.submitted[1].id, 0);
      await whenExportsSettle();
    } finally {
      __setExportFlag("segments", true);
    }
  });

  it("drawn in one piece, an export that outgrew the room for its files is not started again by itself: no segments to leave out", async () => {
    const t = await setup();
    const first = await t.exportNow();
    await flush();
    expect(first.ok, JSON.stringify(first)).toBe(true);
    expect((t.jobs.submitted[0].meta.plan as Any)?.stepRoles, "in one piece").toBeUndefined();
    t.jobs.exit(first.job_id, -1, SEGMENTS_FULL);
    await flush(40);
    expect(t.jobs.submitted).toHaveLength(1);
    expect(listExportRecords()[0]).toMatchObject({ job_id: first.job_id, state: "failed" });
  });

  // Review of art-daddy/artdaddy#257, round 2 (F1 and F2): the restart after a full disk is the export the person started. It replaces only the
  // file that stood at the chosen name when they chose it, and it carries the brand parts their export was started with.
  describe("started again after a full disk, it keeps what the export was started with", () => {
    const CHOSEN = "C:/Users/test/Videos/cut.mp4";
    const DISK_FULL = `native render failed: ${FAILURE_TEXTS.storage_full}\n`;
    const PAID = "paid";

    /** The one look the app takes at a file to tell whether it changed, its size and last write, which MemFs does not keep. */
    const lookable = (fs: Fs) => {
      const written = new Map<string, number>();
      Object.assign(fs, {
        stat: async (p: string) => {
          const value = fs.files.get(joinPath(p));
          if (value === undefined) throw new Error(`ENOENT ${p}`);
          const mtimeMs = written.get(joinPath(p)) ?? 0;
          return { isDirectory: false, size: String(value).length, mtimeMs };
        },
      });
      return written;
    };

    /** {@link longCuts}, exported with `args` and handed to the app process in segments, stopped in its join by a full disk. */
    async function fullAtTheJoin(
      t: Awaited<ReturnType<typeof longCuts>>,
      args: Record<string, unknown>,
      meanwhile: () => void | Promise<void>,
    ) {
      const first = (await exportTimelineTool(
        args,
        agentToolContext(
          { store: t.store, runner: t.nextPage().runner },
          new AbortController().signal,
        ),
      )) as Any;
      await flush();
      expect(first.ok, JSON.stringify(first)).toBe(true);
      expect((t.jobs.submitted[0].meta.plan as Any).stepRoles).toContain("join");
      inTheJoin(t, first.job_id);
      await meanwhile();
      t.jobs.exit(first.job_id, -1, DISK_FULL);
      await flush(40);
      return first.job_id as string;
    }
    /** The export failed for the full disk, as it does without a restart: nothing was started again. */
    const notStartedAgain = async (t: Awaited<ReturnType<typeof longCuts>>, id: string) => {
      expect(t.jobs.submitted, "not started again").toHaveLength(1);
      expect(listExportRecords()[0]).toMatchObject({
        job_id: id,
        state: "failed",
        canRetry: true,
        error: expect.stringContaining("No space left on device"),
      });
      await whenExportsSettle();
    };

    it.each([
      ["a file arrived at the empty name the person chose", null, "a copy another app put there"],
      ["the file the person chose to replace changed", "an older cut", "a newer cut!"],
    ])(
      "%s while its parts were drawn: not started again, and that file is left as it is",
      async (_how, chosen, then) => {
        const t = await longCuts();
        const written = lookable(t.fs);
        if (chosen !== null) await t.fs.writeTextFile(CHOSEN, chosen);
        const id = await fullAtTheJoin(t, { output_path: CHOSEN }, async () => {
          await t.fs.writeTextFile(CHOSEN, then);
          written.set(CHOSEN, 1);
        });
        await notStartedAgain(t, id);
        expect(t.fs.files.get(CHOSEN)).toBe(then);
      },
    );

    // Review of art-daddy/artdaddy#356, round 1: a copy of the same size and last write cannot be told apart from the file the person chose,
    // and a file can arrive while the restart renders. So the restart replaces no file.
    const BESIDE = "C:/Users/test/Videos/cut 2.mp4";
    const ANOTHER = "a finished export another app saved";
    it.each([
      ["kept as it was", "an older cut", null, null],
      [
        "replaced by a copy of its size and last write while its parts were drawn",
        "old complete film",
        "new complete film",
        null,
      ],
      ["replaced while it was drawn in one piece", "an older cut", null, ANOTHER],
      ["empty until a file was saved there as it was drawn in one piece", null, null, ANOTHER],
    ])(
      "the file at the chosen name %s: saved beside it, and that file is left as it is",
      async (_how, chosen, meanwhile, during) => {
        const t = await longCuts();
        lookable(t.fs);
        if (chosen !== null) await t.fs.writeTextFile(CHOSEN, chosen);
        const id = await fullAtTheJoin(t, { output_path: CHOSEN }, async () => {
          if (meanwhile !== null) await t.fs.writeTextFile(CHOSEN, meanwhile);
        });
        expect(t.jobs.submitted, "started again").toHaveLength(2);
        if (during !== null) await t.fs.writeTextFile(CHOSEN, during);
        t.jobs.exit(t.jobs.submitted[1].id, 0);
        expect(await whenExportEnds(id)).toMatchObject({ state: "done" });
        await whenExportsSettle();
        expect(t.fs.files.get(CHOSEN)).toBe(during ?? meanwhile ?? chosen);
        expect(t.fs.files.get(BESIDE)).toBe("a whole video");
        expect(listExportRecords()[0]).toMatchObject({
          destPath: BESIDE,
          filename: "cut 2.mp4",
          note: expect.stringContaining("replaces no file"),
        });
      },
    );

    it("nothing at the chosen name, then or as it lands: saved at that name", async () => {
      const t = await longCuts();
      lookable(t.fs);
      const id = await fullAtTheJoin(t, { output_path: CHOSEN }, () => undefined);
      t.jobs.exit(t.jobs.submitted[1].id, 0);
      expect(await whenExportEnds(id)).toMatchObject({ state: "done" });
      await whenExportsSettle();
      expect(t.fs.files.get(CHOSEN)).toBe("a whole video");
      expect(t.fs.files.has(BESIDE)).toBe(false);
    });

    // A Try again never replaces the file at the chosen name, so it is admitted beside it. Its restart still looks for the
    // change where the person chose: at that name, not at the free one beside it.
    it("a Try again that found its chosen name taken is still started again, and saved beside it", async () => {
      const t = await longCuts();
      lookable(t.fs);
      await t.fs.writeTextFile(CHOSEN, "an older cut");
      __setExportFlag("segments", false);
      const first = (await exportTimelineTool(
        { output_path: CHOSEN },
        agentToolContext(
          { store: t.store, runner: t.nextPage().runner },
          new AbortController().signal,
        ),
      )) as Any;
      await flush();
      t.jobs.exit(first.job_id, -1, DISK_FULL);
      await flush(40);
      __setExportFlag("segments", true);
      await retryExport(first.job_id);
      await flush(40);
      const again = t.jobs.submitted[1];
      expect((again.meta.plan as Any).stepRoles).toContain("join");
      inTheJoin(t, again.id);
      t.jobs.exit(again.id, -1, DISK_FULL);
      await flush(40);
      expect(t.jobs.submitted, "started again").toHaveLength(3);
      t.jobs.exit(t.jobs.submitted[2].id, 0);
      expect(await whenExportEnds(again.id)).toMatchObject({ state: "done" });
      await whenExportsSettle();
      expect(t.fs.files.get(CHOSEN)).toBe("an older cut");
      expect(t.fs.files.get(BESIDE)).toBe("a whole video");
    });

    it.each([
      ["changed on disk", "the scene replaced by its editor"],
      ["left as it was", null],
    ])(
      "a video linked in place, %s while its parts were drawn: started again only over the same video",
      async (_how, newer) => {
        const t = await longCuts();
        const linked = "C:/media/footage.mp4";
        await t.fs.writeTextFile(linked, "the scene at first admission");
        const imported = (await importMediaTool({ source: { path: linked } }, t.nextPage())) as Any;
        expect(imported, JSON.stringify(imported)).toMatchObject({ ok: true });
        const relinked = await ctxApplyOp(t.nextPage(), "link the cuts", (timeline) => {
          for (const track of timeline.tracks)
            for (const clip of track.clips ?? []) clip.media_ref = imported.media_ref;
          return {};
        });
        expect(relinked).toMatchObject({ ok: true });
        const id = await fullAtTheJoin(t, {}, async () => {
          if (newer !== null) await t.fs.writeTextFile(linked, newer);
        });
        const [first] = t.jobs.submitted;
        expect((first.meta.plan as Any).sources).toContainEqual(
          expect.objectContaining({ path: linked }),
        );
        if (newer !== null) {
          await notStartedAgain(t, id);
          expect(restartDecisions().map((d) => d.record)).toContain("refused_at_door");
          expect(t.fs.files.has(joinPath(String(first.meta.destPath)))).toBe(false);
        } else {
          expect(t.jobs.submitted, "started again").toHaveLength(2);
          t.jobs.exit(t.jobs.submitted[1].id, 0);
          expect(await whenExportEnds(id)).toMatchObject({ state: "done" });
          await whenExportsSettle();
        }
      },
    );

    it("the app process refusing the restart for a changed file: the full disk's failure shows", async () => {
      const t = await longCuts();
      const submit = t.jobs.submit.bind(t.jobs);
      t.jobs.submit = async (spec, handOver) =>
        t.jobs.submitted.length === 1
          ? Promise.reject(
              "restart sources changed: a file this export reads is not what its first attempt read",
            )
          : submit(spec, handOver);
      const id = await fullAtTheJoin(t, {}, () => undefined);
      // Refused as it was handed over: the restart's row took the first one's place, and shows the first failure.
      expect(t.jobs.submitted, "not started again").toHaveLength(1);
      expect(listExportRecords()).toHaveLength(1);
      expect(listExportRecords()[0]).toMatchObject({
        state: "failed",
        canRetry: true,
        error: expect.stringContaining("No space left on device"),
      });
      await whenExportsSettle();
      expect(listExportRecords()[0].job_id).not.toBe(id);
      const records = restartDecisions().map((d) => d.record);
      expect(records).toContain("refused_at_door");
      expect(records).not.toContain("flag_off");
    });

    /** A paid account that may leave either brand part out, with `switches` as the person set them, and the brand's files, the
     *  end card measured at 2 s. */
    async function paidWith(t: Awaited<ReturnType<typeof longCuts>>, switches: BrandingSwitches) {
      useAuth.setState({ status: "unlocked", profile: { user_id: PAID } as Any });
      useBrandingSwitches.getState().set(PAID, switches);
      policy.answer = {
        user_id: PAID,
        watermark: true,
        end_card: true,
        watermark_optional: true,
        end_card_optional: true,
      };
      await t.fs.writeTextFile("/res/brand/endcard-9x16.mp4", "an end card");
      await t.fs.writeTextFile("/res/brand/watermark-9x16.png", "a watermark");
      const runner = t.nextPage().runner;
      const run = runner.run.bind(runner);
      runner.run = async (program, args, signal) =>
        program === "ffprobe" &&
        args.includes("format=duration") &&
        args.at(-1) === "/res/brand/endcard-9x16.mp4"
          ? { code: 0, stdout: "2\n", stderr: "" }
          : run(program, args, signal);
    }
    /** What an attempt's file carries of the brand: its length (the end card's 2 s come after the timeline's) and whether
     *  its commands draw the watermark. */
    const brandOf = (
      t: Awaited<ReturnType<typeof longCuts>>,
      spec: (typeof t.jobs.submitted)[number],
    ) => {
      const at = `${joinPath(spec.cwd ?? "?")}/`;
      const files = [...t.fs.files.entries()].filter(([key]) => key.startsWith(at));
      return {
        duration: (spec.meta.plan as Any).duration as number,
        watermark: JSON.stringify([spec.args, spec.steps, files]).includes("watermark-9x16.png"),
      };
    };

    describe("on a paid account", () => {
      let status: ReturnType<typeof useAuth.getState>["status"];
      beforeEach(() => void (status = useAuth.getState().status));
      afterEach(() => {
        useBrandingSwitches.setState({ saved: {} });
        localStorage.removeItem("artdaddy:export-branding");
        useAuth.setState({ status, profile: null });
      });

      it("the branding switches turned while it ran: started again with the parts it was started with", async () => {
        const t = await longCuts();
        await paidWith(t, { watermark: true, endCard: false });
        const id = await fullAtTheJoin(t, {}, () =>
          useBrandingSwitches.getState().set(PAID, { watermark: false, endCard: true }),
        );
        expect(t.jobs.submitted, "started again").toHaveLength(2);
        const [first, again] = t.jobs.submitted;
        expect(brandOf(t, first)).toEqual({ duration: 82, watermark: true });
        expect(brandOf(t, again)).toEqual({ duration: 82, watermark: true });
        t.jobs.exit(again.id, 0);
        expect(await whenExportEnds(id)).toMatchObject({ state: "done" });
        await whenExportsSettle();
      });

      it.each([
        ["the same policy", false],
        ["no policy, so the half-size mark would be drawn full frame", true],
      ])("a half-size mark, then %s as it would start again", async (_how, noAnswer) => {
        const t = await longCuts();
        await paidWith(t, { watermark: true, endCard: true });
        policy.answer = { ...policy.answer, watermark_scale: 0.5 };
        const id = await fullAtTheJoin(t, {}, () => {
          if (noAnswer) policy.answer = null;
        });
        const [first] = t.jobs.submitted;
        const at = `${joinPath(first.cwd ?? "?")}/`;
        const files = [...t.fs.files.entries()].filter(([key]) => key.startsWith(at));
        expect(JSON.stringify([first.args, first.steps, files])).toMatch(
          /overlay=[1-9]\d*:[1-9]\d*:format=yuv420:eof_action=pass\[branded\]/,
        );
        if (noAnswer) await notStartedAgain(t, id);
        else {
          expect(t.jobs.submitted, "started again").toHaveLength(2);
          t.jobs.exit(t.jobs.submitted[1].id, 0);
          expect(await whenExportEnds(id)).toMatchObject({ state: "done" });
          await whenExportsSettle();
        }
      });

      it("the server giving no policy as it would start again, so the end card left out would be drawn: not started again", async () => {
        const t = await longCuts();
        await paidWith(t, { watermark: true, endCard: false });
        const id = await fullAtTheJoin(t, {}, () => void (policy.answer = null));
        expect(brandOf(t, t.jobs.submitted[0])).toEqual({ duration: 82, watermark: true });
        await notStartedAgain(t, id);
      });
    });
  });

  // Review of art-daddy/artdaddy#190, round 7 (blocking): the switch of segments was read at the queue's door but not as the render was handed
  // over, so turned off after the door (while the export's delivery was prepared, or while the app's own supervisor prepared the launch) the
  // export was still handed over in segments, its segments run side by side. It is read once more at the hand-over, as the switches of the four
  // threads are (render.ts `handOverGate`): nothing is handed over, nothing starts it again by itself, and the person's Try again is today's
  // command. An export the app process already holds runs as it was handed over (exportQueue.segmentJobs.test.ts).
  describe("when the server switches segments off after the queue's door, before the render is handed over", () => {
    /** What each submission sent through the app's IPC asks of the app process: segments, and how many of them at once. */
    const shapes = (sent: { cmd: string; spec: JobSpec }[]) =>
      sent.map(({ cmd, spec }) => ({
        cmd,
        stepRoles: (spec.meta.plan as Any).stepRoles,
        renderParallel: spec.meta.renderParallel,
      }));

    it("sends it in segments once, through the desktop app's own supervisor, while the switch stays on, and delivers the file", async () => {
      const t = await longCuts();
      const sent = await overIpc(t.jobs);
      let launches = 0;
      bridge.duringLaunch = () => void launches++;
      const first = await t.exportNow();
      expect(first.ok, JSON.stringify(first)).toBe(true);
      await vi.waitFor(() => expect(sent).toHaveLength(1), { timeout: 10_000 });
      expect(launches, "the supervisor prepared the launch").toBeGreaterThan(0);
      expect(shapes(sent)).toEqual([
        {
          cmd: "jobs_submit_sequence",
          stepRoles: ["audio", "segment", "segment", "join"],
          renderParallel: { independent: [0, 2], width: 2 },
        },
      ]);
      t.jobs.exit(sent[0].spec.id, 0);
      expect(await whenExportEnds(first.job_id)).toMatchObject({ state: "done" });
      await whenExportsSettle();
      expect(await t.fs.exists(DEST), "the file is delivered").toBe(true);
      expect(sent, "sent once").toHaveLength(1);
    });

    it("sends nothing when the switch is turned off while the supervisor prepares the launch, and its Try again is today's command", async () => {
      const t = await longCuts();
      const sent = await overIpc(t.jobs);
      let turned = false;
      bridge.duringLaunch = () => {
        if (turned) return;
        turned = true;
        __setExportFlag("segments", false);
      };
      const first = await t.exportNow();
      expect(first.ok, JSON.stringify(first)).toBe(true);
      await vi.waitFor(
        () => expect(turned, "the switch went off as the launch was prepared").toBe(true),
        { timeout: 10_000 },
      );
      // What is left of the hand-over once the launch is prepared waits on nothing but the event loop.
      await flush(40);
      expect(shapes(sent), "nothing was sent to the app process").toEqual([]);
      expect(t.jobs.submitted, "nothing was started").toHaveLength(0);
      expect(await whenExportEnds(first.job_id)).toMatchObject({ state: "failed" });
      expect(listExportRecords()[0]).toMatchObject({
        job_id: first.job_id,
        state: "failed",
        canRetry: true,
      });
      expect(restartDecisions(), "nothing starts it again by itself").toEqual([]);
      await retryExport(first.job_id);
      await vi.waitFor(() => expect(sent).toHaveLength(1), { timeout: 10_000 });
      const again = sent[0].spec;
      expect((again.meta.plan as Any).stepRoles, "not in segments").toBeUndefined();
      expect(again.meta.renderParallel, "nothing to run side by side").toBeUndefined();
      expect((again.meta.plan as Any).transport, "streamed").toBe("partition-pipes-v1");
      t.jobs.exit(again.id, 0);
      await whenExportsSettle();
      expect(await t.fs.exists(DEST), "the file is delivered").toBe(true);
      expect(sent, "sent once, by the Try again").toHaveLength(1);
    });

    it("hands nothing over when the switch is turned off while the export's delivery is prepared, and its Try again is today's command, byte for byte staging's", async () => {
      const t = await longCuts();
      const delivery = t.jobs.delivery!;
      const prepare = delivery.prepare.bind(delivery);
      let turned = false;
      delivery.prepare = async (...args) => {
        if (!turned) {
          turned = true;
          __setExportFlag("segments", false);
        }
        return prepare(...args);
      };
      const first = await t.exportNow();
      expect(first.ok, JSON.stringify(first)).toBe(true);
      await vi.waitFor(
        () => expect(turned, "the switch went off as the delivery was prepared").toBe(true),
        { timeout: 10_000 },
      );
      // What is left of the hand-over once the delivery is prepared waits on nothing the test holds.
      await flush(40);
      expect(
        t.jobs.submitted.map((spec) => (spec.meta.plan as Any).stepRoles),
        "nothing was handed over",
      ).toEqual([]);
      expect(await whenExportEnds(first.job_id)).toMatchObject({ state: "failed" });
      expect(listExportRecords()[0]).toMatchObject({
        job_id: first.job_id,
        state: "failed",
        canRetry: true,
      });
      expect(restartDecisions(), "nothing starts it again by itself").toEqual([]);
      await retryExport(first.job_id);
      await flush(40);
      expect(t.jobs.submitted).toHaveLength(1);
      const again = t.jobs.submitted[0];
      expect((again.meta.plan as Any).stepRoles, "not in segments").toBeUndefined();
      expect(again.meta.renderParallel, "nothing to run side by side").toBeUndefined();
      expect((again.meta.plan as Any).transport, "streamed").toBe("partition-pipes-v1");
      expect(handed(t, again)).toBe(STAGING_TRY_AGAIN);
      t.jobs.exit(again.id, 0);
      await whenExportsSettle();
      expect(await t.fs.exists(DEST), "the file is delivered").toBe(true);
    });
  });

  // art-daddy/backlog#606: where the processor encodes it, the same edit is drawn in segments only on a PC of 16 logical processors or more
  // (exportSegments.ts SEGMENT_X264_MIN_PROCESSORS, read at the export's door), each segment's x264 on the streamed final's four threads, two
  // side by side; anywhere else, and on every way back, the app process is handed what #190's head hands it.
  describe("where the processor's x264 encodes it (art-daddy/backlog#606)", () => {
    const MIB = 1024 ** 2;
    /** The PC reports `count` logical processors to the page (navigator.hardwareConcurrency, as exportOptions.ts `logicalProcessors` reads it). */
    const reportProcessors = (count: number) =>
      Object.defineProperty(navigator, "hardwareConcurrency", {
        configurable: true,
        get: () => count,
      });
    /** The threads each command's x264 runs on, in order: null for a command that runs none (the sound, the join). */
    const x264Threads = (spec: { args: string[]; steps?: string[][] }) =>
      [spec.args, ...(spec.steps ?? [])].map((command) => {
        const codec = command.indexOf("libx264");
        return codec < 0 ? null : command[command.indexOf("-threads:v", codec) + 1];
      });
    const SEGMENTED = ["audio", "segment", "segment", "join"];
    /** What #190's head (b8b1fa2f) hands the app process for this edit on the processor, captured on its code by the same journeys on 16
     *  logical processors: the first export (streamed, its final x264 on four threads), its restart after the PC ran short of memory (frugal,
     *  on the old count), the person's Try again after a failure no memory explains (the first export's command again), and the first export
     *  with the switches of the four threads off (the old count: what staging hands over after the chip's failure). */
    const B190_FIRST = "98c68b9ce26f1ba541287123da3182f83d306c31275a61a55d73c1e595061e7f";
    const B190_FRUGAL = "6121ff2eb56eb087982302a764bc59549fcebb7fe550fc64bc7f80da08350dc2";
    const B190_TRY_AGAIN = "98c68b9ce26f1ba541287123da3182f83d306c31275a61a55d73c1e595061e7f";
    const B190_THREADS_OFF = "566c90dc990e7d6568b2b0ef4f3999588afba2eed4b187e773ad9a265dccc84c";
    /** The graphics chip the describe around this one finds. */
    let amd: Any;

    beforeEach(() => {
      amd = vi.mocked(findChip).getMockImplementation();
      vi.mocked(findChip).mockImplementation(async () => ({ chip: null, events: [] }));
      reportProcessors(16);
    });
    afterEach(() => {
      delete (navigator as Any).hardwareConcurrency;
    });

    it("on a PC of 16 logical processors, is drawn in two segments side by side, each on x264's four threads, joined by copying their pictures; the file is delivered and the run learned as segments", async () => {
      const { t, first } = await longEdit();
      const spec = t.jobs.submitted[0];
      expect(x264Threads(spec), "the sound, two segments on four threads each, the join").toEqual([
        null,
        "4",
        "4",
        null,
      ]);
      const join = spec.steps!.at(-1)!;
      expect(join[join.indexOf("-c:v") + 1], "the join copies the segments' pictures").toBe("copy");
      expect(spec.meta.renderParallel, "two at once").toEqual({ independent: [0, 2], width: 2 });
      expect((spec.meta.telemetry as Any).calibration).toMatchObject({
        engine: "segments-v1",
        encoder: "x264-crf-threads4",
      });
      t.jobs.exit(first, 0, resident(2500 * MIB));
      expect(await whenExportEnds(first)).toMatchObject({ state: "done" });
      await whenExportsSettle();
      await whenExportTelemetrySettles();
      expect(await t.fs.exists(DEST), "the file is delivered").toBe(true);
      expect(useExportJob.getState().calibrations).toEqual([
        expect.objectContaining({
          engine: "segments-v1",
          encoder: "x264-crf-threads4",
          memoryBytes: 2500 * MIB,
        }),
      ]);
    });

    it.each([
      [
        "8 logical processors (what a Mac's or a Linux PC's web view reports)",
        8,
        null,
        B190_FIRST,
        "4",
      ],
      ["15 logical processors", 15, null, B190_FIRST, "4"],
      ["16 logical processors, segments switched off", 16, "segments", B190_FIRST, "4"],
      [
        "16 logical processors, the switches of the four threads off",
        16,
        "memory_restart",
        B190_THREADS_OFF,
        "1",
      ],
    ] as const)(
      "on a PC of %s, is handed over as #190's head hands it, byte for byte, never in segments, and delivered",
      async (_pc, count, off, expected, threads) => {
        reportProcessors(count);
        if (off) __setExportFlag(off, false);
        const t = await longCuts();
        const first = await t.exportNow();
        await flush();
        expect(first.ok, JSON.stringify(first)).toBe(true);
        const spec = t.jobs.submitted[0];
        expect((spec.meta.plan as Any).stepRoles, "not in segments").toBeUndefined();
        expect(spec.meta.renderParallel, "nothing side by side").toBeUndefined();
        expect((spec.meta.plan as Any).transport, "streamed").toBe("partition-pipes-v1");
        expect(x264Threads(spec).at(-1), "its final x264's threads").toBe(threads);
        expect(handed(t, spec)).toBe(expected);
        t.jobs.exit(first.job_id, 0);
        expect(await whenExportEnds(first.job_id)).toMatchObject({ state: "done" });
        await whenExportsSettle();
        expect(await t.fs.exists(DEST), "the file is delivered").toBe(true);
      },
    );

    // A memory stop of a run on four threads is started again wherever it comes (exportRestart.ts, the row `extra_memory`), the chip's
    // segments only before a quarter of their pictures: two segments hold two x264s, and the restart is the command before #596 and #606.
    it.each([
      ["early", early],
      [
        "past a quarter of its pictures",
        (t: Awaited<ReturnType<typeof setup>>, id: string) => {
          early(t, id);
          late(t, id);
        },
      ],
    ])(
      "stopped %s because the PC ran short of memory, it starts again once by itself as #190's own restart, byte for byte: streamed, on the old count",
      async (_when, upTo) => {
        const { t, first } = await longEdit();
        upTo(t, first);
        t.jobs.exit(first, -1, SHORT);
        await flush(40);
        expect(restartDecisions().map((d) => d.record)).toEqual(["eligible"]);
        expect(t.jobs.submitted).toHaveLength(2);
        const again = t.jobs.submitted[1];
        expect((again.meta.plan as Any).stepRoles, "not in segments").toBeUndefined();
        expect((again.meta.plan as Any).transport, "streamed").toBe("partition-pipes-v1");
        expect(handed(t, again)).toBe(B190_FRUGAL);
        expect(listExportRecords()[0]).toMatchObject({
          state: "running",
          attempt: 2,
          restarted: "gentler_setting",
          restartReason: "extra_memory",
        });
        t.jobs.exit(again.id, 0);
        expect(await whenExportEnds(first)).toMatchObject({ state: "done" });
        await whenExportsSettle();
        expect(await t.fs.exists(DEST), "the file is delivered").toBe(true);
      },
    );

    // art-daddy/backlog#604 on the processor's segments, as on the chip's above: files that outgrow the room counted for them, or a disk
    // found full, start the export again by itself once, in one piece. A restart of the app's own runs on the old count; the person's
    // Try again is #190's streamed export on four threads.
    it.each([
      ["its segments outgrew the room counted for them, early", SEGMENTS_FULL, early],
      [
        "it found the disk full, past a quarter of its pictures",
        `native render failed: ${FAILURE_TEXTS.storage_full}\n`,
        pastAQuarter,
      ],
    ])(
      "stopped because %s, it starts again once by itself in one piece on the old count; stopped so again, it stands, and the person's Try again is #190's, byte for byte",
      async (_how, stderr, upTo) => {
        const { t, first } = await longEdit();
        upTo(t, first);
        t.jobs.exit(first, -1, stderr);
        await flush(40);
        expect(restartDecisions().map((d) => d.record)).toEqual(["eligible"]);
        expect(t.jobs.submitted).toHaveLength(2);
        const again = t.jobs.submitted[1];
        expect((again.meta.plan as Any).stepRoles, "not in segments").toBeUndefined();
        expect((again.meta.plan as Any).transport, "streamed").toBe("partition-pipes-v1");
        expect(handed(t, again)).toBe(B190_THREADS_OFF);
        expect(listExportRecords()[0]).toMatchObject({
          state: "running",
          attempt: 2,
          restarted: "in_one_piece",
          restartReason: "segments_scratch",
        });
        t.jobs.exit(again.id, -1, stderr);
        await flush(40);
        expect(t.jobs.submitted, "one restart by itself, never two").toHaveLength(2);
        expect(listExportRecords()[0]).toMatchObject({ state: "failed", canRetry: true });
        await retryExport(first);
        await flush(40);
        expect(t.jobs.submitted).toHaveLength(3);
        expect(handed(t, t.jobs.submitted[2])).toBe(B190_TRY_AGAIN);
        t.jobs.exit(t.jobs.submitted[2].id, 0);
        await whenExportsSettle();
        expect(await t.fs.exists(DEST), "the file is delivered").toBe(true);
      },
    );

    it("failed for a reason no memory explains, is not started again, and the person's Try again is #190's, byte for byte, never in segments", async () => {
      const { t, first } = await longEdit();
      early(t, first);
      t.jobs.exit(first, -1, FILTER_ERROR);
      await flush(40);
      expect(t.jobs.submitted).toHaveLength(1);
      expect(listExportRecords()[0]).toMatchObject({
        job_id: first,
        state: "failed",
        canRetry: true,
      });
      await retryExport(first);
      await flush(40);
      expect(t.jobs.submitted).toHaveLength(2);
      const again = t.jobs.submitted[1];
      expect((again.meta.plan as Any).stepRoles, "not in segments").toBeUndefined();
      expect(handed(t, again)).toBe(B190_TRY_AGAIN);
      t.jobs.exit(again.id, 0);
      await whenExportsSettle();
      expect(await t.fs.exists(DEST), "the file is delivered").toBe(true);
    });

    it("drawn in segments on the graphics chip and stopped by it, starts again on the processor as on any PC: streamed, byte for byte staging's", async () => {
      vi.mocked(findChip).mockImplementation(amd);
      const { t, first } = await longEdit();
      expect((t.jobs.submitted[0].meta.telemetry as Any).calibration.encoder).toBe("chip-amd");
      early(t, first);
      t.jobs.exit(first, -1, DRIVER_ERROR);
      await flush(40);
      expect(restartDecisions().map((d) => d.record)).toEqual(["eligible"]);
      expect(t.jobs.submitted).toHaveLength(2);
      const again = t.jobs.submitted[1];
      expect((again.meta.plan as Any).stepRoles, "not in segments").toBeUndefined();
      expect(handed(t, again)).toBe(STAGING_PROCESSOR);
      t.jobs.exit(again.id, 0);
      expect(await whenExportEnds(first)).toMatchObject({ state: "done" });
      await whenExportsSettle();
    });

    // Two segments hold two x264s at once: kept only while what this PC measured says they fit three quarters of what it has free now
    // (render.ts `segmentsKept`), read from its own runs in segments, else its streamed runs on four threads twice over, else its runs on the
    // old count with what four threads may add, twice over. Where they do not fit, the export is the streamed one on four threads.
    const handedAs = async (t: Awaited<ReturnType<typeof setup>>, name: string, free: number) => {
      pc.available = free;
      const job = await t.exportNow(name);
      await flush();
      expect(job.ok, JSON.stringify(job)).toBe(true);
      const spec = t.jobs.submitted.at(-1)!;
      const shape = {
        stepRoles: (spec.meta.plan as Any).stepRoles,
        threads: x264Threads(spec),
      };
      t.jobs.exit(job.job_id, 0);
      await whenExportsSettle();
      return shape;
    };
    const STREAMED_ON_FOUR = { stepRoles: undefined, threads: [null, null, "4"] };
    const IN_SEGMENTS = { stepRoles: SEGMENTED, threads: [null, "4", "4", null] };

    it("is drawn in segments again only while this PC's own run in segments fits what it has free, else as the streamed export on four threads", async () => {
      const { t, first } = await longEdit();
      t.jobs.exit(first, 0, resident(3000 * MIB));
      await whenExportsSettle();
      await whenExportTelemetrySettles();
      // three quarters of 3,900 MiB is 2,925, under the 3,000 its two segments held; of 4,100 MiB, 3,075
      expect(await handedAs(t, "tight", 3900 * MIB)).toEqual(STREAMED_ON_FOUR);
      expect(await handedAs(t, "roomy", 4100 * MIB)).toEqual(IN_SEGMENTS);
    });

    it("where it never ran in segments, reads this PC's run of the streamed export on four threads twice over", async () => {
      reportProcessors(8);
      const t = await longCuts();
      const before = await t.exportNow("before");
      await flush();
      expect(
        (t.jobs.submitted[0].meta.plan as Any).stepRoles,
        "8 processors: streamed",
      ).toBeUndefined();
      t.jobs.exit(before.job_id, 0, resident(1600 * MIB));
      await whenExportsSettle();
      await whenExportTelemetrySettles();
      reportProcessors(16);
      // two of its 1,600 MiB: 3,200, over three quarters of 4,200 MiB (3,150), under those of 4,300 MiB (3,225)
      expect(await handedAs(t, "tight", 4200 * MIB)).toEqual(STREAMED_ON_FOUR);
      expect(await handedAs(t, "roomy", 4300 * MIB)).toEqual(IN_SEGMENTS);
    });

    it("where it ran only on the old count, reads that run with what four threads may add, twice over", async () => {
      __setExportFlag("memory_restart", false);
      const t = await longCuts();
      const before = await t.exportNow("before");
      await flush();
      expect(x264Threads(t.jobs.submitted[0]), "the old count, streamed").toEqual([
        null,
        null,
        "1",
      ]);
      t.jobs.exit(before.job_id, 0, resident(1000 * MIB));
      await whenExportsSettle();
      await whenExportTelemetrySettles();
      __setExportFlag("memory_restart", true);
      // (1,000 + 768) x 2 = 3,536 MiB: over three quarters of 4,700 MiB (3,525), under those of 4,720 MiB (3,540)
      expect(await handedAs(t, "tight", 4700 * MIB)).toEqual(STREAMED_ON_FOUR);
      expect(await handedAs(t, "roomy", 4720 * MIB)).toEqual(IN_SEGMENTS);
    });
  });
});
