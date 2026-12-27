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
import {
  answerRead,
  deadlineOf,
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
import { findClipById, MemFs, registerTestDocument, resetTestDocuments } from "../test/timelineKit";
import { agentToolContext } from "../tools/agentStore";
import type { CommandResult, CommandRunner } from "../tools/command";
import type { ClientToolContext } from "../tools/context";
import { __resetProjectJobs } from "../tools/genJobs";
import { __resetJobSupervisor, __setJobSupervisor, type JobSpec } from "../tools/jobSupervisor";
import { joinPath, ProjectStoreAccess } from "../tools/store";
import { __resetDecodedFrames } from "./decodedFrames";
import { ctxApplyOp, ensureTimeline } from "./engine";
import { exportToolCall } from "./exportItems";
import {
  __resetExportQueue,
  localDeliveryPort,
  whenExportEnds,
  whenExportsSettle,
  whenExportTelemetrySettles,
} from "./exportQueue";
import { __startedByAnExportRead, READ_DEADLINE_MS } from "./exportReads";
import { LEAN_FLAG_NAMES } from "./leanOptions";
import { PROBE_DEADLINE_MS } from "./leanProbe";
import type { LeanRecord } from "./leanRecord";
import { __resetPictureChanges } from "./pictureChanges";
import { addClipsTool } from "./placement";
import { opaqueSources, undecodableStill } from "./render";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

vi.mock("../api/exportEvents", () => ({ reportExport: async () => undefined }));
// The app's resource folder holds the brand's files (exportReadKit.ts `BRAND_DIR`), and nothing is fetched from the server.
vi.mock("@tauri-apps/api/path", () => ({ resolveResource: async () => "/res/brand" }));
vi.mock("./brandRecovery", () => ({ recoverBrandAsset: vi.fn(async () => null) }));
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
  /** Told of every ranged read of a file (a still's own bytes) as it starts, and says what it does. */
  range: (path: string) => Way = () => "answer";
  async readRange(p: string, offset: number, maxBytes: number): Promise<Uint8Array> {
    const way = this.range(p);
    const read = async () => (await this.readBytes(p)).subarray(offset, offset + maxBytes);
    if (way === "answer") return read();
    if (way === "fail") throw new Error(`EIO ${p}`);
    if (way === "late")
      return new Promise((resolve, reject) =>
        setTimeout(() => void read().then(resolve, reject), deadlineOf("bytes") + 1000),
      );
    return new Promise<Uint8Array>(() => undefined);
  }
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
/** A test's limit names a hang, not a speed: one takes 1 to 3 s alone, and a PC with every core taken at a pre-push run took ten times that. */
const HANG_LIMIT_MS = 180_000;
vi.setConfig({ testTimeout: HANG_LIMIT_MS, hookTimeout: HANG_LIMIT_MS });
/** A wait for something the export does next is polled until it has, and the bound only ends a wait for what will never come. */
const WAIT = { timeout: HANG_LIMIT_MS };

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
  __resetDecodedFrames();
  __resetPictureChanges();
  useExportJob.setState({ calibrations: [] });
});

/** A read of the preparation as it started: which read it is (exportReadKit.ts), and the signal its command was given. */
interface Seen {
  program: string;
  args: string[];
  signal?: AbortSignal;
  kind: ReadKind | null;
}
/** The lean paths' one-frame probe (leanProbe.ts `probeOne`). */
const isLeanProbe = (seen: Seen): boolean => seen.kind === "lean";
/** Fix 4's read of a source (probePath: the stream probe, and a still's first-frame probe). */
const isSourceProbe = (seen: Seen): boolean => seen.kind === "source";

const OK: CommandResult = { code: 0, stdout: "", stderr: "" };

/** A project of two clips: a cover-fit clip with a push-in (the lean paths ask its size) and a plain one after it (fix 4 asks whether its
 *  source is opaque, to join its span). With `every`, also a GIF, a HEIF photo, a music clip and the brand's files (exportReadKit.ts
 *  `placeEveryRead`): the export then asks every read of its preparation. `ways` says what each read does (answer at once, fail at once, never
 *  answer whatever its signal says, or answer a second after its deadline); `probes` gets each read that did not answer at once, and `started`
 *  every command and still read as it began, with whether the one shared function began it (exportReads.ts) and whether the export had been
 *  handed over by then. */
async function world(shape: { every?: boolean } = {}) {
  const fs = new Fs();
  const store = new ProjectStoreAccess(DIR, fs);
  registerTestDocument(DIR);
  await ensureTimeline(store);
  const ways = Object.fromEntries(READ_KINDS.map((kind) => [kind, "answer"])) as Record<
    ReadKind,
    Way
  >;
  const probes: Seen[] = [];
  const started: { kind: ReadKind | null; what: string; inRead: boolean; handedOver: boolean }[] =
    [];
  let jobs: FakeJobs | undefined;
  const handedOver = (): boolean => (jobs?.submitted.length ?? 0) > 0;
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
            nb_read_packets: String(Math.ceil(duration * output.fps)),
            duration: String(duration),
          },
          ...(plan?.audioExpected ? [{ codec_type: "audio", duration: String(duration) }] : []),
        ],
        format: { format_name: "mov,mp4,m4a,3gp,3g2,mj2", duration: String(duration) },
      }),
      stderr: "",
    };
  };
  fs.range = (path) => {
    started.push({
      kind: "bytes",
      what: `the bytes of ${path}`,
      inRead: __startedByAnExportRead(),
      handedOver: handedOver(),
    });
    // Only the animated GIF's bytes do as `ways.bytes` says: the picture made from a photo is read at once.
    if (joinPath(path) !== EVERY_READ_FILES.gif || ways.bytes === "answer") return "answer";
    probes.push({ program: "read", args: [path], kind: "bytes" });
    return ways.bytes;
  };
  const runner: CommandRunner = {
    run: (program, args, signal) => {
      // The check of a finished export (the file it wrote) is no read of a preparation.
      const finished = jobs?.submitted.some((spec) => spec.meta.stagePath === args.at(-1)) === true;
      const kind = finished ? null : readKindOf(program, args);
      const seen: Seen = { program, args, signal, kind };
      started.push({
        kind,
        what: `${program} ${args.join(" ")}`,
        inRead: __startedByAnExportRead(),
        handedOver: handedOver(),
      });
      if (kind === null) return Promise.resolve(program === "ffprobe" ? sourceAnswer(args) : OK);
      const answer = (): Promise<CommandResult> =>
        kind === "source"
          ? Promise.resolve(sourceAnswer(args))
          : answerRead(fs, kind, program, args);
      const way = followsWay(kind, args) ? ways[kind] : "answer";
      if (way === "answer") return answer();
      probes.push(seen);
      if (way === "fail") return Promise.resolve({ ...FAILED_READ });
      if (way === "late")
        return new Promise((resolve) =>
          setTimeout(() => void answer().then(resolve), deadlineOf(kind) + 1000),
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
  if (shape.every) await placeEveryRead(base, fs, 120);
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
  return { fs, base, ways, probes, started, jobs: job, look };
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
  await vi.waitFor(() => expect(t.jobs.submitted).toHaveLength(1), WAIT);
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
      await vi.waitFor(() => expect(t.probes.some(isLeanProbe)).toBe(true), WAIT);
      await vi.advanceTimersByTimeAsync(PROBE_DEADLINE_MS);
      await vi.waitFor(
        () =>
          expect(
            t.probes.some(isSourceProbe),
            "the lean paths' probe was given up at its deadline, and the source read began",
          ).toBe(true),
        WAIT,
      );
      await vi.advanceTimersByTimeAsync(PROBE_DEADLINE_MS);
      // The fake clock moved past the deadline: the export starts now, and what keeps it waiting any longer is the bug (the test then hangs
      // to its limit), however long the PC takes to get there.
      const started = await asked;
      expect((started as Any).ok, JSON.stringify(started)).toBe(true);
      await vi.waitFor(() => expect(t.jobs.submitted).toHaveLength(2), WAIT);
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
      await vi.waitFor(() => expect(t.probes.some(isSourceProbe)).toBe(true), WAIT);
      stop.abort();
      // Nothing but the Cancel ends this read before its 10 s deadline, and the deadline's end would be an export that goes on (ok, a job
      // handed over): it is judged by how it ended, not by a race against a few seconds of the PC's clock.
      const ended = await asked;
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
      await vi.waitFor(() => expect(t.probes.some(isSourceProbe)).toBe(true), WAIT);
      await vi.advanceTimersByTimeAsync(PROBE_DEADLINE_MS);
      await vi.waitFor(() => expect(t.jobs.submitted).toHaveLength(2), WAIT);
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

// The review of fix 4, round 3 (art-daddy/backlog#474): the export's preparation awaited more reads than the two above, with neither a deadline
// nor the Cancel: a still's own bytes and its loop count, a HEIF photo's decode, whether a music clip's file has sound, what each source decodes
// to (fix 3), and the brand end card's length. One that never answered held the export's start for ever, and a Cancel, the bare runner's restart
// included, did not stop it. Every one of them now goes through one function (exportReads.ts `readForExport`) that takes the deadline and the
// Cancel as required arguments. These walk every read (exportReadKit.ts) through the real export tool, every other read answering at once.
type Door = (typeof DOORS)[number][1];
/** What an export came to: the graph and the command it handed the app process (its file left out), or why it was refused. */
type Outcome = { graph: string; command: string[] } | { refused: string };

/** Waits until the export `asked` is handed over (its `before`-th job) or refused, at the door or by the queue before anything is handed over,
 *  then lets it finish and forgets it, so the next export is planned from nothing, as this one was. */
async function outcomeOf(t: World, asked: Promise<Any>, before: number): Promise<Outcome> {
  let result: Any;
  let ended: Any;
  // What the export does is waited for where it says it: the app process is handed a job (the supervisor's change), the door answers that it
  // is refused, or the export ends. No poll and no wait of a number of seconds: how long that takes is the PC's business, not the test's.
  let happened!: () => void;
  const settled = new Promise<void>((resolve) => (happened = resolve));
  const unsubscribe = t.jobs.subscribe(() => {
    if (t.jobs.submitted.length > before) happened();
  });
  if (t.jobs.submitted.length > before) happened();
  void asked.then(
    (value) => {
      result = value;
      if (value?.ok && value.job_id)
        void whenExportEnds(value.job_id).then((end) => {
          ended = end;
          happened();
        });
      else if (value?.ok === false) happened();
    },
    (error: unknown) => {
      result = { ok: false, error: String(error) };
      happened();
    },
  );
  await settled;
  unsubscribe();
  t.probes.length = 0;
  if (t.jobs.submitted.length === before) {
    await whenExportsSettle();
    return { refused: String(result?.ok === false ? result.error : ended?.error) };
  }
  const spec = t.jobs.submitted[before];
  const { graph, command } = await t.look(spec);
  t.jobs.exit(spec.id, 0);
  await whenExportsSettle();
  await whenExportTelemetrySettles();
  useExportJob.setState({ calibrations: [] });
  return { graph, command };
}
const exportOnce = (t: World, door: Door, name: string): Promise<Outcome> =>
  outcomeOf(t, door(t, name), t.jobs.submitted.length);

const byRead = <D extends readonly [string, Door]>(
  kinds: readonly ReadKind[],
  doors: readonly D[],
) =>
  kinds.flatMap((kind) =>
    doors.map(([name, door]) => [READ_NAMES[kind], name, kind, door] as const),
  );

describe("every read an export's preparation waits on ends at its deadline, or at once at the export's Cancel, through the one shared function", () => {
  it.each(byRead(READ_KINDS, DOORS))(
    "%s, through %s: one that never answers is given up at its deadline and told to stop, and the export goes on as when that read fails",
    async (_read, _door, kind, door) => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      const t = await world({ every: true });
      t.ways[kind] = "fail";
      const failed = await exportOnce(t, door, "failed");
      t.ways[kind] = "hang";
      const before = t.jobs.submitted.length;
      const asked = door(t, "stuck");
      await vi.waitFor(
        () => expect(t.probes.some((probe) => probe.kind === kind)).toBe(true),
        WAIT,
      );
      const stuck = t.probes.filter((probe) => probe.kind === kind);
      await vi.advanceTimersByTimeAsync(deadlineOf(kind));
      expect(await outcomeOf(t, asked, before)).toEqual(failed);
      // Its command was told to stop at the deadline, through every runner in the way (a still's bytes are read with no command).
      for (const probe of stuck.filter((seen) => seen.program !== "read"))
        expect(
          probe.signal?.aborted,
          `${probe.program} ${probe.args.at(-1)} was told to stop`,
        ).toBe(true);
    },
    HANG_LIMIT_MS,
  );

  it.each(byRead(READ_KINDS, CANCELLABLE))(
    "%s, through %s: a Cancel while it reads ends the export at once, tells the read to stop, and leaves nothing behind",
    async (_read, _door, kind, door) => {
      const t = await world({ every: true });
      const before = [...t.fs.files.keys()];
      t.ways[kind] = "hang";
      const stop = new AbortController();
      const asked = door(t, "cancelled", stop.signal);
      await vi.waitFor(
        () => expect(t.probes.some((probe) => probe.kind === kind)).toBe(true),
        WAIT,
      );
      stop.abort();
      // Only the Cancel ends this read before its deadline, and the deadline's end is an export that goes on (a job handed over, checked
      // below): it is judged by how it ended, not by a race against a few seconds of the PC's clock.
      const ended = await asked;
      expect((ended as Any).ok, JSON.stringify(ended)).toBe(false);
      await whenExportsSettle();
      expect(t.jobs.submitted, "nothing was handed to the app process").toHaveLength(0);
      // No export file and no partial; the one file the preparation may have made is the HEIF photo's picture, which the preview shares.
      const made = [...t.fs.files.keys()].filter((key) => !before.includes(key));
      expect(made.filter((key) => !key.includes("/proxies/"))).toEqual([]);
      for (const probe of t.probes.filter((seen) => seen.kind === kind && seen.program !== "read"))
        expect(
          probe.signal?.aborted,
          `${probe.program} ${probe.args.at(-1)} was told to stop`,
        ).toBe(true);
    },
    HANG_LIMIT_MS,
  );

  // What a source decodes to changes the command only under a memory ceiling, which these exports have not: decodedFrames.test.ts shows its
  // late answer left out.
  it.each(
    READ_KINDS.filter((kind) => kind !== "frames").map((kind) => [READ_NAMES[kind], kind] as const),
  )(
    "%s: an answer that comes after its deadline is left out, and the export goes on as when that read fails, not as when it answers",
    async (_read, kind) => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      const t = await world({ every: true });
      const menu = DOORS[0][1];
      t.ways[kind] = "fail";
      const failed = await exportOnce(t, menu, "failed");
      t.ways[kind] = "late";
      const before = t.jobs.submitted.length;
      const asked = menu(t, "late");
      await vi.waitFor(
        () => expect(t.probes.some((probe) => probe.kind === kind)).toBe(true),
        WAIT,
      );
      await vi.advanceTimersByTimeAsync(deadlineOf(kind));
      // The answer comes a second after the deadline.
      await vi.advanceTimersByTimeAsync(2000);
      expect(await outcomeOf(t, asked, before)).toEqual(failed);
      // Last, as a HEIF photo decoded once is not decoded again: the answer, had it come in time, would have changed the export.
      t.ways[kind] = "answer";
      expect(await exportOnce(t, menu, "answered")).not.toEqual(failed);
    },
    HANG_LIMIT_MS,
  );

  it("starts every command and still read of the preparation inside the one shared function, and the export asks every read there is", async () => {
    const t = await world({ every: true });
    t.started.length = 0;
    const asked = await exportToolCall({ name: "every" }, { ...t.base, surface: "app" });
    expect(asked.ok, JSON.stringify(asked)).toBe(true);
    await vi.waitFor(() => expect(t.jobs.submitted).toHaveLength(1), WAIT);
    const preparation = t.started.filter((seen) => !seen.handedOver);
    expect(
      preparation.filter((seen) => !seen.inRead).map((seen) => `${seen.kind}: ${seen.what}`),
      "started outside readForExport",
    ).toEqual([]);
    expect(
      preparation.filter((seen) => seen.kind === null).map((seen) => seen.what),
      "a command the preparation ran that is no read the kit knows",
    ).toEqual([]);
    expect(new Set(preparation.map((seen) => seen.kind))).toEqual(new Set(READ_KINDS));
  });
});

// The check of each still before ffmpeg starts (render.ts `undecodableStill`, run by runRenderPlan for an export's job and for inspect's look)
// read the whole file with no deadline and no Cancel: a still on a drive that stopped answering held the export, already started, before the
// app process was handed it. It is a read of the preparation too now (exportReads.ts): a still not read in time is one that could not be read,
// and ffmpeg reports the file, as before.
describe("the check of a still before ffmpeg starts ends at its deadline or at the export's Cancel", () => {
  const be32 = (n: number): number[] => [
    (n >>> 24) & 255,
    (n >>> 16) & 255,
    (n >>> 8) & 255,
    n & 255,
  ];
  /** A PNG's head claiming a picture ffmpeg cannot decode (tools/imageDims.ts): the one answer that refuses the export. */
  const hugePng = (): Uint8Array =>
    new Uint8Array([
      0x89,
      0x50,
      0x4e,
      0x47,
      0x0d,
      0x0a,
      0x1a,
      0x0a,
      ...be32(13),
      0x49,
      0x48,
      0x44,
      0x52,
      ...be32(6864),
      ...be32(41754),
    ]);
  const looksAt = (read: () => Promise<Uint8Array>, signal?: AbortSignal) => {
    const readBytes = vi.fn(read);
    const ctx = {
      store: { readBytes },
      runner: { run: async () => OK },
      signal,
    } as Any as ClientToolContext;
    return { ctx, readBytes };
  };

  it("lets ffmpeg read a still whose bytes have not come by the deadline, as one it cannot read, and takes nothing read after", async () => {
    vi.useFakeTimers();
    const { ctx } = looksAt(
      () => new Promise((resolve) => setTimeout(resolve, READ_DEADLINE_MS + 1000, hugePng())),
    );
    let refused: unknown = "waiting";
    void undecodableStill(ctx, ["C:/proj/library/shot.png"]).then((value) => (refused = value));
    await vi.advanceTimersByTimeAsync(READ_DEADLINE_MS);
    expect(refused, "the check ended at its deadline, refusing nothing").toBeNull();
    // The bytes come a second after the deadline.
    await vi.advanceTimersByTimeAsync(2000);
    expect(refused).toBeNull();
    // In time, the same bytes refuse the export by name: the answer the deadline left out.
    expect(
      await undecodableStill(looksAt(async () => hugePng()).ctx, ["C:/proj/library/shot.png"]),
    ).toMatchObject({ code: -1, stderr: expect.stringContaining("'shot.png'") });
  });

  it("ends at once at the export's Cancel, and reads no other still", async () => {
    const cancel = new AbortController();
    const { ctx, readBytes } = looksAt(
      () => new Promise<Uint8Array>(() => undefined),
      cancel.signal,
    );
    const checked = undecodableStill(ctx, ["C:/proj/library/a.png", "C:/proj/library/b.png"]);
    await vi.waitFor(() => expect(readBytes).toHaveBeenCalledTimes(1), WAIT);
    cancel.abort();
    expect(await checked, "ended at the Cancel").toBeNull();
    expect(readBytes, "no other still was read").toHaveBeenCalledTimes(1);
  });
});
