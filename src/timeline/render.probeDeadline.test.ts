// An export reads its sources before it starts (render.ts `buildLeanRenderCommand`): the lean render paths' one-frame probe (leanProbe.ts),
// then fix 4's read of whether each source decodes without see-through areas (`opaqueSources`: sourceFacts.ts through probePath's stream
// probe, and a still's first-frame probe). Each read has a deadline, and the export's Cancel must stop it. The review of fix 4
// (art-daddy/backlog#474) found that neither reached the processes: the reader gave ffprobe no signal and looked at its own only between
// files, and the runner of an agent's call and of an MCP request REPLACED a command's signal with theirs. A probe that never answered held the
// export's start for ever, a Cancel did not stop it, and an answer that came after the deadline was taken.
//
// These drive the real export tool, through the doors a person and an assistant use, with a runner that never stops a process by itself (the
// worst case: a wrapper that dropped the signal), and judge what the export did: the command it handed over, or that it stopped, and what was
// left on disk. "Staging's command" is the command this export gets when its sources cannot be read: nothing is joined, and the zoom keeps
// 0.27.0's recipe, as on staging, which has no fix 4 (the full-quality guard proves the drawn plans are staging's, key for key).
import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { __resetExportFlags, __setExportFlag } from "../api/exportFlags";
import { useAuth } from "../store/auth";
import { useExportJob } from "../store/exportJob";
import { __resetJobNotes } from "../store/jobNotes";
import { FakeJobs } from "../test/fakeJobs";
import { findClipById, MemFs, registerTestDocument, resetTestDocuments } from "../test/timelineKit";
import { agentToolContext } from "../tools/agentStore";
import type { CommandResult, CommandRunner } from "../tools/command";
import type { ClientToolContext } from "../tools/context";
import { __resetProjectJobs } from "../tools/genJobs";
import { __resetJobSupervisor, __setJobSupervisor, type JobSpec } from "../tools/jobSupervisor";
import { joinPath, ProjectStoreAccess } from "../tools/store";
import { ctxApplyOp, ensureTimeline } from "./engine";
import { exportToolCall } from "./exportItems";
import {
  __resetExportQueue,
  localDeliveryPort,
  whenExportsSettle,
  whenExportTelemetrySettles,
} from "./exportQueue";
import { LEAN_FLAG_NAMES } from "./leanOptions";
import { PROBE_DEADLINE_MS } from "./leanProbe";
import type { LeanRecord } from "./leanRecord";
import { addClipsTool } from "./placement";
import { opaqueSources } from "./render";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

vi.mock("../api/exportEvents", () => ({ reportExport: async () => undefined }));
// No graphics chip: the chip's own lookup has its own suites.
vi.mock("./chipTest", async (importOriginal) => {
  const real = await importOriginal<typeof import("./chipTest")>();
  return {
    ...real,
    findChip: vi.fn(async () => ({ chip: null, events: [] })),
    markChipSuspect: vi.fn(),
  };
});

class Fs extends MemFs {
  async rename(from: string, to: string): Promise<void> {
    const value = this.files.get(joinPath(from));
    if (value === undefined) throw new Error(`ENOENT ${from}`);
    this.files.delete(joinPath(from));
    this.files.set(joinPath(to), value);
  }
  async remove(p: string): Promise<void> {
    this.files.delete(joinPath(p));
  }
  async readBytes(p: string): Promise<Uint8Array> {
    const value = this.files.get(joinPath(p));
    if (value === undefined) throw new Error(`ENOENT ${p}`);
    return new TextEncoder().encode(String(value));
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
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
const sleep = (ms: number) =>
  new Promise<"still waiting">((r) => setTimeout(r, ms, "still waiting"));

beforeEach(() => {
  useAuth.setState({ profile: null });
  // Every lean switch on, so the zoomed clip asks the lean paths' probe.
  for (const name of Object.values(LEAN_FLAG_NAMES)) __setExportFlag(name as never, true);
  useExportJob.getState().setEngine("file-sequence-v1");
});

const liveJobs: FakeJobs[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const jobs of liveJobs.splice(0))
    for (const spec of jobs.submitted) jobs.exit(spec.id, -1, "the test is over");
  await resetTestDocuments();
  await whenExportsSettle();
  __resetExportQueue();
  __resetProjectJobs();
  __resetJobSupervisor();
  __resetJobNotes();
  __resetExportFlags();
  useExportJob.setState({ calibrations: [] });
});

/** What a source probe does: answers at once, fails at once (the source cannot be read), never answers whatever its signal says, or
 *  answers that the source is opaque only after `PROBE_DEADLINE_MS` and a second more. */
type Way = "answer" | "fail" | "hang" | "late";
interface Seen {
  program: string;
  args: string[];
  signal?: AbortSignal;
}
/** The lean paths' one-frame probe (leanProbe.ts `probeOne`). */
const isLeanProbe = (seen: Seen): boolean =>
  seen.program === "ffmpeg" && seen.args.includes("-frames:v") && seen.args.at(-2) === "null";
/** Fix 4's read of a source (probePath: the stream probe, and a still's first-frame probe). */
const isSourceProbe = (seen: Seen): boolean =>
  seen.program === "ffprobe" &&
  (seen.args.includes("-show_streams") || seen.args.some((arg) => arg.includes("frame_side_data")));

const OK: CommandResult = { code: 0, stdout: "", stderr: "" };
const FAILED: CommandResult = {
  code: 1,
  stdout: "",
  stderr: "Invalid data found when processing input",
};

/** A project of two clips: a cover-fit clip with a push-in (the lean paths ask its size) and a plain one after it (fix 4 asks whether its
 *  source is opaque, to join its span). */
async function world() {
  const fs = new Fs();
  const store = new ProjectStoreAccess(DIR, fs);
  registerTestDocument(DIR);
  await ensureTimeline(store);
  const ways: { lean: Way; source: Way } = { lean: "answer", source: "answer" };
  const probes: Seen[] = [];
  let jobs: FakeJobs | undefined;
  const sourceAnswer = (args: string[]): CommandResult => {
    // A finished export's own file is answered as what its plan said it would be; a source as a 2 s opaque H.264 picture.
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
            codec_name: "h264",
            pix_fmt: "yuv420p",
            width: output.width,
            height: output.height,
            avg_frame_rate: `${output.fps}/1`,
            nb_read_frames: String(Math.ceil(duration * output.fps)),
            duration: String(duration),
          },
          ...(plan?.audioExpected ? [{ codec_type: "audio", duration: String(duration) }] : []),
        ],
        format: { format_name: "mov,mp4,m4a,3gp,3g2,mj2", duration: String(duration) },
      }),
      stderr: "",
    };
  };
  const runner: CommandRunner = {
    run: (program, args, signal) => {
      const seen: Seen = { program, args, signal };
      const way = isLeanProbe(seen) ? ways.lean : isSourceProbe(seen) ? ways.source : null;
      // The check of a finished export (the file it wrote) and every other command answer at once.
      if (way === null || jobs?.submitted.some((spec) => spec.meta.stagePath === args.at(-1)))
        return Promise.resolve(program === "ffprobe" ? sourceAnswer(args) : OK);
      if (way === "answer") return Promise.resolve(program === "ffprobe" ? sourceAnswer(args) : OK);
      probes.push(seen);
      if (way === "fail") return Promise.resolve(FAILED);
      if (way === "late")
        return new Promise((resolve) =>
          setTimeout(resolve, PROBE_DEADLINE_MS + 1000, sourceAnswer(args)),
        );
      return new Promise<CommandResult>(() => undefined);
    },
  };
  const base: ClientToolContext = { store, runner };
  for (const [ref, from] of [
    ["a.mp4", 0],
    ["b.mp4", 60],
  ] as const) {
    const added = (await addClipsTool(
      { entries: [{ media_ref: ref, timeline_in: from, timeline_out: from + 60 }] },
      base,
    )) as Any;
    expect(added.ok, JSON.stringify(added)).not.toBe(false);
    if (ref !== "a.mp4") continue;
    const clipId = String(added.created[0].clip_id);
    const zoomed = (await ctxApplyOp(base, "give the clip a zoom", (timeline) => {
      const clip = findClipById(timeline, clipId);
      clip.fit = "cover";
      clip.transform = {
        position: { x: 0.5, y: 0.5 },
        scale: [
          { t: 0, v: 1 },
          { t: 60, v: 1.2 },
        ],
      };
      return {};
    })) as Any;
    expect(zoomed.ok, JSON.stringify(zoomed)).toBe(true);
  }
  jobs = new FakeJobs();
  liveJobs.push(jobs);
  jobs.delivery = localDeliveryPort(store);
  jobs.onStart = (spec) => fs.writeTextFile(spec.args[spec.args.length - 1], "a whole video");
  __setJobSupervisor(jobs);
  const job = jobs;
  /** A submitted export as the app process was handed it: its graph, and its command but for the file it writes. */
  const look = async (spec: JobSpec) => {
    const plan = (spec.meta.telemetry as { plan: { lean?: LeanRecord } }).plan;
    const inline = spec.args.indexOf("-filter_complex");
    const staged = spec.args.indexOf("-/filter_complex");
    const graph =
      inline >= 0
        ? spec.args[inline + 1]
        : await fs.readTextFile(joinPath(spec.cwd ?? "", spec.args[staged + 1]));
    return { graph, command: spec.args.slice(0, -1), lean: plan.lean };
  };
  return { fs, base, ways, probes, jobs: job, look };
}
type World = Awaited<ReturnType<typeof world>>;

/** The doors an export is asked through: the Export menu (no Cancel during its start), the in-app assistant (the turn's Stop) and an
 *  outside assistant over MCP (its request's Cancel, through the export lane's own runner). */
const DOORS: readonly [string, (t: World, name: string, signal?: AbortSignal) => Promise<Any>][] = [
  ["the Export menu", (t, name) => exportToolCall({ name }, { ...t.base, surface: "app" })],
  [
    "the in-app assistant",
    (t, name, signal) =>
      exportToolCall(
        { name },
        agentToolContext({ ...t.base, surface: "app" }, signal ?? new AbortController().signal),
      ),
  ],
  [
    "an assistant over MCP",
    (t, name, signal) =>
      exportToolCall(
        { name },
        agentToolContext({ ...t.base, surface: "mcp" }, signal ?? new AbortController().signal),
      ),
  ],
];
/** The doors whose start a Cancel can reach: the two assistants', and a start the app makes by itself (its restart after a failure, a
 *  Try again), which runs on the bare runner with the Cancel of its gap as its signal (render.ts `retryOf`). */
const CANCELLABLE: readonly (typeof DOORS)[number][] = [
  DOORS[1],
  DOORS[2],
  [
    "a start the app makes by itself",
    (t, name, signal) => exportToolCall({ name }, { ...t.base, surface: "app", signal }),
  ],
];

/** Staging's command for this project: the export when its sources cannot be read. Settled and forgotten afterwards. */
async function stagingsCommand(t: World, door: (typeof DOORS)[number][1]) {
  t.ways.lean = "fail";
  t.ways.source = "fail";
  const started = await door(t, "staging");
  expect(started.ok, JSON.stringify(started)).toBe(true);
  await vi.waitFor(() => expect(t.jobs.submitted).toHaveLength(1));
  const seen = await t.look(t.jobs.submitted[0]);
  expect(seen.lean?.joined, "nothing is joined when no source could be read").toBeUndefined();
  t.jobs.exit(t.jobs.submitted[0].id, 0);
  await whenExportsSettle();
  await whenExportTelemetrySettles();
  useExportJob.setState({ calibrations: [] });
  t.probes.length = 0;
  return seen;
}

describe("an export's start never waits on a source probe past its deadline, and a Cancel stops it at once", () => {
  it.each(DOORS)(
    "%s: a probe that never answers is given up at its deadline, told to stop, and the export starts on staging's command",
    async (_door, door) => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      const t = await world();
      const staging = await stagingsCommand(t, door);
      t.ways.lean = "hang";
      t.ways.source = "hang";
      const asked = door(t, "hung");
      await vi.waitFor(() => expect(t.probes.some(isLeanProbe)).toBe(true));
      await vi.advanceTimersByTimeAsync(PROBE_DEADLINE_MS);
      await vi.waitFor(
        () =>
          expect(
            t.probes.some(isSourceProbe),
            "the lean paths' probe was given up at its deadline, and the source read began",
          ).toBe(true),
        { timeout: 2000 },
      );
      await vi.advanceTimersByTimeAsync(PROBE_DEADLINE_MS);
      const started = await Promise.race([asked, sleep(2000)]);
      expect(started, "the export started after the source read's deadline").not.toBe(
        "still waiting",
      );
      expect((started as Any).ok, JSON.stringify(started)).toBe(true);
      await vi.waitFor(() => expect(t.jobs.submitted).toHaveLength(2));
      const hung = await t.look(t.jobs.submitted[1]);
      expect(hung.graph).toBe(staging.graph);
      expect(hung.command).toEqual(staging.command);
      expect(hung.lean?.joined).toBeUndefined();
      // Every probe's process was told to stop at its deadline, through every runner in the way.
      for (const probe of t.probes)
        expect(
          probe.signal?.aborted,
          `${probe.program} ${probe.args.at(-1)} was told to stop`,
        ).toBe(true);
    },
  );

  it.each(CANCELLABLE)(
    "%s: a Cancel while a source is read stops the export at once, tells the probe to stop, and leaves nothing on disk",
    async (_door, door) => {
      const t = await world();
      const before = [...t.fs.files.keys()].sort();
      t.ways.lean = "fail";
      t.ways.source = "hang";
      const stop = new AbortController();
      const asked = door(t, "cancelled", stop.signal);
      await vi.waitFor(() => expect(t.probes.some(isSourceProbe)).toBe(true));
      stop.abort();
      const ended = await Promise.race([asked, sleep(3000)]);
      expect(ended, "the export stopped at the Cancel, long before the deadline").not.toBe(
        "still waiting",
      );
      expect((ended as Any).ok, JSON.stringify(ended)).toBe(false);
      await whenExportsSettle();
      expect(t.jobs.submitted, "nothing was handed to the app process").toHaveLength(0);
      expect([...t.fs.files.keys()].sort(), "no file and no partial is left").toEqual(before);
      for (const probe of t.probes.filter(isSourceProbe))
        expect(probe.signal?.aborted, `${probe.args.at(-1)} was told to stop`).toBe(true);
    },
  );

  it.each(DOORS)(
    "%s: an answer that comes after the deadline is left out: nothing is joined, and the export starts on staging's command",
    async (_door, door) => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      const t = await world();
      const staging = await stagingsCommand(t, door);
      t.ways.lean = "fail";
      t.ways.source = "late";
      const asked = door(t, "late");
      await vi.waitFor(() => expect(t.probes.some(isSourceProbe)).toBe(true));
      await vi.advanceTimersByTimeAsync(PROBE_DEADLINE_MS);
      await vi.waitFor(() => expect(t.jobs.submitted).toHaveLength(2), { timeout: 2000 });
      // The source says it is opaque, a second after the deadline: too late for this export.
      await vi.advanceTimersByTimeAsync(2000);
      expect((await asked).ok).toBe(true);
      const late = await t.look(t.jobs.submitted[1]);
      expect(late.lean?.joined, "the late answer joined nothing").toBeUndefined();
      expect(late.graph).toBe(staging.graph);
      expect(late.command).toEqual(staging.command);
    },
  );
});

// The reviewer's own case, at the boundary itself: a runner that stops its process when told, a 10 ms deadline, a Cancel at 5 ms, and an answer
// the process would give at 226 ms. The probe was given no signal, was still running at 59 ms, and its answer was taken at 226 ms.
describe("opaqueSources: one signal, the deadline or the export's Cancel, reaches every probe and ends the read", () => {
  const LATE = 226;
  const answer: CommandResult = {
    code: 0,
    stdout: JSON.stringify({
      streams: [
        { codec_type: "video", codec_name: "h264", pix_fmt: "yuv420p", width: 2, height: 2 },
      ],
      format: { format_name: "mov,mp4,m4a,3gp,3g2,mj2", duration: "1" },
    }),
    stderr: "",
  };
  /** ffprobe answering at `LATE` ms; `obeys`: it stops when its signal aborts, as the app's runner does. */
  const ffprobe = (obeys: boolean) => {
    const given: (AbortSignal | undefined)[] = [];
    const runner: CommandRunner = {
      run: (_program, _args, signal) =>
        new Promise((resolve) => {
          given.push(signal);
          const timer = setTimeout(resolve, LATE, answer);
          if (obeys)
            signal?.addEventListener("abort", () => {
              clearTimeout(timer);
              resolve({ code: null, stdout: "", stderr: "cancelled" });
            });
        }),
    };
    return { runner, given };
  };

  it.each([
    ["a runner that stops the process when told", true],
    ["a runner that never stops it", false],
  ] as const)(
    "ends at the Cancel at 5 ms with %s, and takes no answer after it",
    async (_what, obeys) => {
      vi.useFakeTimers();
      const { runner, given } = ffprobe(obeys);
      const stop = new AbortController();
      setTimeout(() => stop.abort(), 5);
      let read: Map<string, boolean> | undefined;
      void opaqueSources(runner, ["/a.mp4"], stop.signal, 10).then((map) => (read = map));
      await vi.advanceTimersByTimeAsync(6);
      expect(given[0], "the probe was given the read's signal").toBeDefined();
      expect(given[0]?.aborted, "and told to stop at the Cancel").toBe(true);
      expect(read, "the read ended at the Cancel").toEqual(new Map());
      await vi.advanceTimersByTimeAsync(LATE);
      expect(read, "the answer at 226 ms was not taken").toEqual(new Map());
    },
  );

  it("ends at its deadline with no Cancel, and takes no answer after it", async () => {
    vi.useFakeTimers();
    const { runner, given } = ffprobe(false);
    let read: Map<string, boolean> | undefined;
    void opaqueSources(runner, ["/a.mp4"], undefined, 10).then((map) => (read = map));
    await vi.advanceTimersByTimeAsync(11);
    expect(given[0]?.aborted, "the probe was told to stop at the deadline").toBe(true);
    expect(read, "the read ended at the deadline").toEqual(new Map());
    await vi.advanceTimersByTimeAsync(LATE);
    expect(read).toEqual(new Map());
  });
});
