// The review of fix 4, round 4 (art-daddy/backlog#474), on the owner's ruling "Cancel on the remaining file checks and the restart". Before the
// app process is handed an export, the export waits on checks of the filesystem: the project's title for the default name, the free name in
// Downloads or in the folder asked for, whether that folder is there and is a folder, whether a named file is a folder, the library's catalog,
// whether each linked file is still there, a source's and a LUT's ref resolved to a file, the project's job ledger. None raced the export's
// Cancel: one that never answered (a network drive that stopped answering) held the export after its Cancel until it answered. They go through
// exportReads.ts `checkForExport` now. A Cancel ends the export at once, as cancelled: never as a file that is missing, a folder that is not
// there or a name that is free. There is still no deadline: a slow drive that answers is waited for.
//
// These drive the real export tool through its doors on a filesystem whose checks (exists, stat) can be made, one at a time, to never answer
// or to answer only after a minute, and judge what the export did: the command it handed over, or that it ended cancelled at once.
//
// Round 5 (the owner's ruling of 9 Dec, "fix the broken test and the two named waits"): the three waits of the export's start the review of
// round 4 found still holding it after its Cancel, held without the filesystem's checks: the project's gate when the snapshot is taken and the
// read of the timeline under it, the gate when the request is checked against its project, and a library file resolved again in the queue's
// admission (the last describe of this file).
import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { __resetExportFlags } from "../api/exportFlags";
import type { MutationContext, MutationGate, MutationRequest } from "../project/MutationGate";
import { openDocumentByDir } from "../project/openDocuments";
import { useAuth } from "../store/auth";
import { useExportJob } from "../store/exportJob";
import { __resetJobNotes } from "../store/jobNotes";
import { FakeJobs } from "../test/fakeJobs";
import {
  findClipById,
  flushTestDocuments,
  MemFs,
  registerTestDocument,
  resetTestDocuments,
} from "../test/timelineKit";
import { agentToolContext } from "../tools/agentStore";
import type { CommandResult, CommandRunner } from "../tools/command";
import type { ClientToolContext } from "../tools/context";
import { runProjectMutation } from "../tools/coordinator";
import { __resetProjectJobs, openProjectJobs } from "../tools/genJobs";
import { __resetJobSupervisor, __setJobSupervisor, type JobSpec } from "../tools/jobSupervisor";
import { joinPath, ProjectStoreAccess } from "../tools/store";
import { __resetDecodedFrames } from "./decodedFrames";
import { ctxApplyOp, ensureTimeline } from "./engine";
import { exportToolCall } from "./exportItems";
import {
  __resetExportQueue,
  isDestinationReserved,
  localDeliveryPort,
  whenExportEnds,
  whenExportsSettle,
  whenExportTelemetrySettles,
} from "./exportQueue";
import { addClipsTool } from "./placement";
import { loadForRender } from "./render";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

vi.mock("../api/exportEvents", () => ({ reportExport: async () => undefined }));
// No graphics chip, no brand files, nothing fetched: the chip's lookup and the brand have their own suites.
vi.mock("./chipTest", async (importOriginal) => {
  const real = await importOriginal<typeof import("./chipTest")>();
  return {
    ...real,
    findChip: vi.fn(async () => ({ chip: null, events: [] })),
    markChipSuspect: vi.fn(),
  };
});
vi.mock("@tauri-apps/api/path", () => ({ resolveResource: async () => "/res/brand" }));
vi.mock("./brandRecovery", () => ({ recoverBrandAsset: vi.fn(async () => null) }));

const DIR = "C:/proj";
const DOWNLOADS = "C:/Users/test/Downloads";
const OUT = "C:/out";
const LINKED = "D:/linked/clip.mp4";
const sleep = (ms: number) =>
  new Promise<"still waiting">((r) => setTimeout(r, ms, "still waiting"));
/** A test's limit names a hang, not a speed: one takes 1 to 3 s alone, and a PC with every core taken at a pre-push run took ten times that. */
const HANG_LIMIT_MS = 180_000;
/** A wait for something the export does next is polled until it has, and the bound only ends a wait for what will never come. */
const WAIT = { timeout: HANG_LIMIT_MS };

/** One check of the filesystem as it starts: what it asks, and the function of the app that asked it (for a failure's message). */
interface Check {
  method: "exists" | "stat";
  path: string;
  site: string;
}
/** What a check does: answer at once, never answer whatever is asked of it, or answer after that many milliseconds. */
type Way = "answer" | "hang" | number;

/** The first function of the app in a stack, past the filesystem and the store's own methods. */
function siteOf(stack: string | undefined): string {
  for (const line of (stack ?? "").split("\n").slice(1)) {
    const name = line.trim().replace(/^at /, "").split(" (")[0];
    if (
      !name ||
      /^(Fs\.|MemFs\.|ProjectStoreAccess\.|new Promise|Promise\.|async |file:|[A-Z]:\\|<anonymous>|processTicksAndRejections)/.test(
        name,
      )
    )
      continue;
    return name.replace(/^Module\./, "");
  }
  return "?";
}

class Fs extends MemFs {
  /** Folders that are there: `exists` says so, and `stat` says they are folders. */
  dirs = new Set<string>([OUT]);
  /** What a read of a file's text does: the snapshot's read of the timeline can be held, never to answer or to answer late. `readsHeld`
   *  counts the reads held. */
  readWay: (path: string) => Way = () => "answer";
  readsHeld = 0;
  readTextFile(p: string): Promise<string> {
    const way = this.readWay(joinPath(p));
    if (way === "answer") return super.readTextFile(p);
    this.readsHeld++;
    if (way === "hang") return new Promise<string>(() => undefined);
    return new Promise<string>((resolve, reject) =>
      setTimeout(() => void super.readTextFile(p).then(resolve, reject), way),
    );
  }
  /** Told of every check as it starts, and says what it does. */
  way: (check: Check) => Way = () => "answer";
  private gate<T>(method: Check["method"], p: string, real: () => Promise<T>): Promise<T> {
    const way = this.way({ method, path: joinPath(p), site: siteOf(new Error().stack) });
    if (way === "hang") return new Promise<T>(() => undefined);
    if (typeof way === "number")
      return new Promise<T>((resolve, reject) =>
        setTimeout(() => void real().then(resolve, reject), way),
      );
    return real();
  }
  async exists(p: string): Promise<boolean> {
    return this.gate(
      "exists",
      p,
      async () => this.files.has(joinPath(p)) || this.dirs.has(joinPath(p)),
    );
  }
  async stat(p: string): Promise<{ isDirectory: boolean; size: number }> {
    return this.gate("stat", p, async () => {
      const key = joinPath(p);
      if (this.dirs.has(key)) return { isDirectory: true, size: 0 };
      const value = this.files.get(key);
      if (value === undefined) throw new Error(`ENOENT ${p}`);
      return { isDirectory: false, size: new TextEncoder().encode(String(value)).length };
    });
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

const liveJobs: FakeJobs[] = [];
/** Everything one export leaves in the app's own state, let go, so the next export starts from nothing. */
async function resetAll(): Promise<void> {
  vi.useRealTimers();
  for (const jobs of liveJobs.splice(0))
    for (const spec of jobs.submitted) jobs.exit(spec.id, -1, "the test is over");
  await resetTestDocuments();
  await Promise.race([whenExportsSettle(), sleep(60_000)]);
  __resetExportQueue();
  __resetProjectJobs();
  __resetJobSupervisor();
  __resetJobNotes();
  __resetExportFlags();
  __resetDecodedFrames();
  useExportJob.setState({ calibrations: [] });
}
beforeEach(() => {
  useAuth.setState({ profile: null });
  useExportJob.getState().setEngine("file-sequence-v1");
});
afterEach(resetAll);

const OK: CommandResult = { code: 0, stdout: "", stderr: "" };
/** What an export says when it is cancelled before the queue admits it (exportQueue.ts), wherever in its start the Cancel lands. */
const CANCELLED = "export cancelled before submission";

/** A project of two clips, a library file with a LUT on it and a file linked where it lives, and a folder to export into. Every check of the
 *  filesystem goes through `fs.way` once the project is made. */
async function world() {
  const fs = new Fs();
  const store = new ProjectStoreAccess(DIR, fs);
  registerTestDocument(DIR);
  await ensureTimeline(store);
  await fs.writeTextFile(`${DIR}/a.mp4`, "a video");
  await fs.writeTextFile(`${DIR}/grade.cube`, "LUT_3D_SIZE 2");
  await fs.writeTextFile(LINKED, "a video linked where it lives");
  await fs.writeTextFile(
    `${DIR}/internals/library.json`,
    JSON.stringify({
      version: 1,
      clips: [
        { id: "media_link", path: LINKED, filename: "clip.mp4", kind: "video", external: true },
      ],
      folders: [],
    }),
  );
  let jobs: FakeJobs | undefined;
  const runner: CommandRunner = {
    run: async (program, args) => {
      if (program !== "ffprobe") return OK;
      // A finished export's own file is answered as what its plan said it would be; a source as a 2 s H.264 picture.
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
    },
  };
  const base: ClientToolContext = { store, runner };
  for (const [ref, from] of [
    ["a.mp4", 0],
    ["media_link", 60],
  ] as const) {
    const added = (await addClipsTool(
      { entries: [{ media_ref: ref, timeline_in: from, timeline_out: from + 60 }] },
      base,
    )) as Any;
    expect(added.ok, JSON.stringify(added)).not.toBe(false);
    if (ref !== "a.mp4") continue;
    const clipId = String(added.created[0].clip_id);
    const graded = (await ctxApplyOp(base, "give the clip a LUT", (timeline) => {
      findClipById(timeline, clipId).color = { lut: "grade.cube" };
      return {};
    })) as Any;
    expect(graded.ok, JSON.stringify(graded)).toBe(true);
  }
  jobs = new FakeJobs();
  liveJobs.push(jobs);
  jobs.delivery = localDeliveryPort(store);
  jobs.onStart = (spec) => fs.writeTextFile(spec.args[spec.args.length - 1], "a whole video");
  __setJobSupervisor(jobs);
  const job = jobs;
  /** A submitted export as the app process was handed it: its graph, and its command but for the file it writes. */
  const look = async (spec: JobSpec) => {
    const inline = spec.args.indexOf("-filter_complex");
    const staged = spec.args.indexOf("-/filter_complex");
    const graph =
      inline >= 0
        ? spec.args[inline + 1]
        : await fs.readTextFile(joinPath(spec.cwd ?? "", spec.args[staged + 1]));
    return { graph, command: spec.args.slice(0, -1) };
  };
  return { fs, base, jobs: job, look };
}
type World = Awaited<ReturnType<typeof world>>;

type Door = (t: World, args: Record<string, unknown>, signal?: AbortSignal) => Promise<Any>;
/** The doors an export is asked through: the Export menu (no Cancel during its start), the in-app assistant (the turn's Stop), an outside
 *  assistant over MCP (its request's Cancel) and a start the app makes by itself (the bare runner, with the Cancel of its gap). */
const MENU: [string, Door] = [
  "the Export menu",
  (t, args) => exportToolCall(args, { ...t.base, surface: "app" }),
];
const ASSISTANT: [string, Door] = [
  "the in-app assistant",
  (t, args, signal) =>
    exportToolCall(
      args,
      agentToolContext({ ...t.base, surface: "app" }, signal ?? new AbortController().signal),
    ),
];
const CANCELLABLE: readonly [string, Door][] = [
  ASSISTANT,
  [
    "an assistant over MCP",
    (t, args, signal) =>
      exportToolCall(
        args,
        agentToolContext({ ...t.base, surface: "mcp" }, signal ?? new AbortController().signal),
      ),
  ],
  [
    "a start the app makes by itself",
    (t, args, signal) => exportToolCall(args, { ...t.base, surface: "app", signal }),
  ],
];

/** What an export came to: the graph and the command it handed the app process (its file left out), or why it was refused. */
type Outcome = { graph: string; command: string[] } | { refused: string };
/** Waits until the export `asked` is handed over (its `before`-th job) or refused, then lets it finish, so the next export of the same world
 *  is planned from nothing but the file this one left. */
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

/** The checks named by the review (render.ts at 77b84808: 4500, 4510, 4422, 4449, 4557, 3151, 3247) and the others of the same kind the export
 *  waits on, each with the request that makes the export ask it and the one check, its first, that a test holds. */
const SITES: readonly {
  name: string;
  args: Record<string, unknown>;
  holds: (check: Check) => boolean;
}[] = [
  {
    name: "the free name in Downloads (exportDestination)",
    args: { name: "every" },
    holds: (c) => c.method === "exists" && c.path === `${DOWNLOADS}/every.mp4`,
  },
  {
    name: "whether the file asked for is a folder (exportDestination)",
    args: { output_path: `${OUT}/named.mp4` },
    holds: (c) => c.method === "stat" && c.path === `${OUT}/named.mp4`,
  },
  {
    name: "whether the folder asked for is there (exportFolder)",
    args: { name: "every", output_dir: OUT },
    holds: (c) => c.method === "exists" && c.path === OUT,
  },
  {
    name: "whether the folder asked for is a folder (exportFolder)",
    args: { name: "every", output_dir: OUT },
    holds: (c) => c.method === "stat" && c.path === OUT,
  },
  {
    name: "the free name in the folder asked for (freeName)",
    args: { name: "every", output_dir: OUT },
    holds: (c) => c.method === "exists" && c.path === `${OUT}/every.mp4`,
  },
  {
    name: "whether a linked file is still there (offlineSources)",
    args: { name: "every" },
    holds: (c) => c.method === "exists" && c.path === LINKED,
  },
  {
    name: "a source's ref resolved to its file (resolveClipSources)",
    args: { name: "every" },
    holds: (c) => c.method === "exists" && c.path === `${DIR}/a.mp4`,
  },
  {
    name: "a LUT's ref resolved to its file (resolveClipSources)",
    args: { name: "every" },
    holds: (c) => c.method === "exists" && c.path === `${DIR}/grade.cube`,
  },
  {
    name: "the library's catalog (offlineSources)",
    args: { name: "every" },
    holds: (c) => c.method === "exists" && c.path === `${DIR}/internals/library.json`,
  },
  {
    name: "the project's title for the default name (exportDestination)",
    args: {},
    holds: (c) => c.method === "exists" && c.path === `${DIR}/internals/project.json`,
  },
  {
    name: "the project's job ledger (the queue's admission)",
    args: { name: "every" },
    holds: (c) => c.method === "exists" && c.path === `${DIR}/internals/jobs.json`,
  },
];

/** Holds the first check `holds` picks: it never answers (`way` "hang") or answers after that long. `seen` turns true when it starts. */
function holdFirst(t: World, holds: (check: Check) => boolean, way: Way) {
  const state = { seen: false, check: null as Check | null };
  t.fs.way = (check) => {
    if (state.seen || !holds(check)) return "answer";
    state.seen = true;
    state.check = check;
    return way;
  };
  return state;
}

describe("every check of the filesystem an export waits on before it is handed over ends at the export's Cancel, as a cancel", () => {
  it.each(
    SITES.flatMap((site) =>
      CANCELLABLE.map(([door, ask]) => [site.name, door, site, ask] as const),
    ),
  )(
    "%s, through %s: one that never answers ends the export at once when it is cancelled, with nothing handed over and nothing left",
    async (_site, _door, site, ask) => {
      const t = await world();
      const before = [...t.fs.files.keys()].sort();
      const held = holdFirst(t, site.holds, "hang");
      const stop = new AbortController();
      const asked = ask(t, site.args, stop.signal);
      await vi.waitFor(() => expect(held.seen, "the check was asked").toBe(true), WAIT);
      stop.abort();
      const ended = await Promise.race([asked, sleep(3000)]);
      expect(ended, "the export ended at the Cancel, the check still unanswered").not.toBe(
        "still waiting",
      );
      expect((ended as Any).ok, JSON.stringify(ended)).toBe(false);
      expect((ended as Any).export_refusal?.status, "refused as cancelled").toBe("cancelled");
      // The Cancel's own words: never read as a missing file, a file where a folder was asked for, or a free name.
      expect((ended as Any).error).toBe(CANCELLED);
      await whenExportsSettle();
      expect(t.jobs.submitted, "nothing was handed to the app process").toHaveLength(0);
      expect([...t.fs.files.keys()].sort(), "no file and no partial is left").toEqual(before);
    },
    HANG_LIMIT_MS,
  );

  // The export of library files as they are (exportItems.ts): their refs are resolved to their files by the same checks.
  it.each(CANCELLABLE)(
    "a library file's ref resolved to its file, for the export of library files, through %s: ended at once as cancelled, never as a file that is offline",
    async (_door, ask) => {
      const t = await world();
      const held = holdFirst(t, (c) => c.method === "exists" && c.path === LINKED, "hang");
      const stop = new AbortController();
      const asked = ask(t, { media_refs: ["media_link"] }, stop.signal);
      await vi.waitFor(() => expect(held.seen, "the check was asked").toBe(true), WAIT);
      stop.abort();
      const ended = await Promise.race([asked, sleep(3000)]);
      expect(ended, "the export ended at the Cancel").not.toBe("still waiting");
      expect((ended as Any).ok, JSON.stringify(ended)).toBe(false);
      expect((ended as Any).export_refusal?.status).toBe("cancelled");
      expect((ended as Any).error).toBe(CANCELLED);
      await whenExportsSettle();
      expect(t.jobs.submitted).toHaveLength(0);
    },
  );
});

describe("and keeps no deadline: a check that answers only after a minute is waited for, and the export is the one it would have been", () => {
  it.each(
    SITES.flatMap((site) =>
      [MENU, ASSISTANT].map(([door, ask]) => [site.name, door, site, ask] as const),
    ),
  )(
    "%s, through %s",
    async (_site, _door, site, ask) => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      const t = await world();
      const prompt = await outcomeOf(t, ask(t, site.args), t.jobs.submitted.length);
      expect(prompt, "the export, its checks answered at once").toHaveProperty("command");
      // The job ledger is opened once for a project; let go, the next export opens it again and asks its check too.
      __resetProjectJobs();
      const held = holdFirst(t, site.holds, 60_000);
      const before = t.jobs.submitted.length;
      const asked = ask(t, site.args);
      await vi.waitFor(() => expect(held.seen, "the check was asked").toBe(true), WAIT);
      // Longer than any deadline of the export's reads (10 s, 30 s): a check has none.
      await vi.advanceTimersByTimeAsync(59_000);
      expect(t.jobs.submitted, "still waiting on the check").toHaveLength(before);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(await outcomeOf(t, asked, before)).toEqual(prompt);
    },
    HANG_LIMIT_MS,
  );
});

// The conformance of the class: every check the export makes before it is handed over (not only the ones named above), found by running the
// export once and then holding each check in turn, must end at a Cancel. A check added later outside the boundary fails here by its name.
describe("conformance: every check the export makes before it is handed over, held in turn, ends at the Cancel", () => {
  it.each([
    ["the default destination", { name: "every" }],
    ["a file asked for by its path", { output_path: `${OUT}/named.mp4` }],
    ["a folder asked for", { name: "every", output_dir: OUT }],
  ] as const)(
    "%s",
    async (_what, args) => {
      const ask = ASSISTANT[1];
      // Every check of one export, in the order it makes them, up to the hand-over.
      let t = await world();
      const order: Check[] = [];
      t.fs.way = (check) => {
        if (t.jobs.submitted.length === 0) order.push(check);
        return "answer";
      };
      const first = await outcomeOf(t, ask(t, args), 0);
      expect(first, "the export, every check answered").toHaveProperty("command");
      for (const site of SITES.filter((s) => JSON.stringify(s.args) === JSON.stringify(args)))
        expect(order.some(site.holds), `${site.name} is among the checks`).toBe(true);
      const unbounded: string[] = [];
      for (let index = 0; index < order.length; index++) {
        await resetAll();
        t = await world();
        let n = 0;
        let reached = false;
        t.fs.way = () => {
          if (n++ !== index) return "answer";
          reached = true;
          return "hang";
        };
        const stop = new AbortController();
        const asked = ask(t, args, stop.signal);
        const at = `${order[index].method} ${order[index].path} (${order[index].site})`;
        try {
          await vi.waitFor(() => expect(reached).toBe(true), { timeout: 3000 });
        } catch {
          unbounded.push(`${at}: not asked again in the same order`);
          continue;
        }
        stop.abort();
        const ended = await Promise.race([asked, sleep(1500)]);
        if (ended === "still waiting") unbounded.push(`${at}: the Cancel did not end the export`);
        else if ((ended as Any).ok !== false || t.jobs.submitted.length > 0)
          unbounded.push(`${at}: the export went on after the Cancel`);
      }
      expect(unbounded, `${order.length} checks held in turn`).toEqual([]);
    },
    120_000,
  );
});

// The snapshot of the project is taken in its gate, which refuses an export already cancelled: the export said the timeline could not be read.
// A Cancel is a cancel wherever it lands.
describe("a Cancel that reaches the snapshot of the project is a cancel, not a timeline that could not be read", () => {
  it("loadForRender rejects with the Cancel's own words, and reads nothing", async () => {
    const t = await world();
    const checks: Check[] = [];
    t.fs.way = (check) => {
      checks.push(check);
      return "answer";
    };
    const stop = new AbortController();
    stop.abort();
    await expect(loadForRender({ ...t.base, signal: stop.signal }, "deliverable")).rejects.toThrow(
      CANCELLED,
    );
    expect(checks, "nothing was checked for a cancelled export").toEqual([]);
  });
});

/** Another edit of the project, holding its gate. */
const ANOTHER_EDIT = "another edit of the project";
const SNAPSHOT = "capture export snapshot";
const REQUEST_CHECK = "admit captured export request";
const ADMISSION = "admit confirmed export";

/** The project's gate as the export uses it: every wait it was asked for, the one whose operation holds the lease now and, for a probe,
 *  another edit of the project that takes the gate just as the export asks it for `holdAt`, so the export waits in the gate's queue behind it
 *  until `release()`, or `holdMs` later. Nothing of the filesystem is held. */
function watchGate(holdAt?: string, holdMs?: number) {
  const gate: MutationGate = openDocumentByDir(DIR)!.gate;
  const run = gate.run.bind(gate);
  const state = {
    asked: [] as string[],
    leased: null as string | null,
    edit: null as Promise<unknown> | null,
    release: (): void => undefined,
  };
  const released = new Promise<void>((resolve) => (state.release = resolve));
  gate.run = <T>(
    request: MutationRequest,
    operation: (lease: MutationContext) => Promise<T>,
  ): Promise<T> => {
    state.asked.push(request.operation);
    if (request.operation === holdAt && !state.edit) {
      state.edit = runProjectMutation(DIR, ANOTHER_EDIT, () => released);
      if (holdMs !== undefined) setTimeout(state.release, holdMs);
    }
    return run(request, async (lease) => {
      state.leased = request.operation;
      try {
        return await operation(lease);
      } finally {
        state.leased = null;
      }
    });
  };
  return state;
}

/** Whether the project's gate is free: an edit asked for now runs within a second. */
async function gateIsFree(): Promise<boolean> {
  const edit = runProjectMutation(DIR, "an edit after the export", async () => "ran");
  return (await Promise.race([edit, sleep(1000)])) === "ran";
}

/** Cancels the export `asked` and judges how it ended: at once, as cancelled, in the Cancel's own words, with nothing handed over. */
async function cancelEndsIt(t: World, asked: Promise<Any>, stop: AbortController): Promise<void> {
  stop.abort();
  const ended = await Promise.race([asked, sleep(3000)]);
  expect(ended, "the export ended at the Cancel, the wait still held").not.toBe("still waiting");
  expect((ended as Any).ok, JSON.stringify(ended)).toBe(false);
  expect((ended as Any).export_refusal?.status, "refused as cancelled").toBe("cancelled");
  expect((ended as Any).error).toBe(CANCELLED);
  await whenExportsSettle();
  expect(t.jobs.submitted, "nothing was handed to the app process").toHaveLength(0);
}

/** A project opened and not edited since: the app has not read its timeline into memory, so the snapshot reads the file. The read of the
 *  timeline made under the gate's lease for the snapshot does what `way` says; every other read answers. */
async function holdSnapshotRead(t: World, way: Exclude<Way, "answer">) {
  await flushTestDocuments();
  registerTestDocument(DIR);
  const gate = watchGate();
  const timeline = `${DIR}/internals/timeline.json`;
  t.fs.readWay = (path) => (path === timeline && gate.leased === SNAPSHOT ? way : "answer");
  return gate;
}

/** The library file a library export copies, resolved again in the queue's admission (in the gate, its record begun): that resolution does
 *  what `way` says; every other answers. `held` turns true when it starts. */
function holdCopyResolution(t: World, way: Exclude<Way, "answer">) {
  const gate = watchGate();
  const store = t.base.store;
  const resolve = store.resolveMediaRef.bind(store);
  const state = { held: false };
  store.resolveMediaRef = (ref: string) => {
    if (gate.leased !== ADMISSION) return resolve(ref);
    state.held = true;
    if (way === "hang") return new Promise<string | null>(() => undefined);
    return new Promise<string | null>((answer, fail) =>
      setTimeout(() => void resolve(ref).then(answer, fail), way),
    );
  };
  return state;
}

// The review of round 4 (art-daddy/backlog#474): three waits of the export's start still held it after its Cancel, until they answered. The
// snapshot waits on the project's gate and reads the timeline under the gate's lease; the request is checked against its project in the gate;
// the library file an export copies is resolved again in the queue's admission, after its record was begun. Each is a wait of the export's
// start now (exportReads.ts `checkForExport`): a Cancel ends the export at once, as cancelled, and lets go of what it held. No deadline.
describe("the waits of the export's start that are not checks of a file end at its Cancel too, and let go of what they hold", () => {
  it.each(CANCELLABLE)(
    "the project's gate, held by another edit when the export takes its snapshot, through %s",
    async (_door, ask) => {
      const t = await world();
      const gate = watchGate(SNAPSHOT);
      const stop = new AbortController();
      const asked = ask(t, { name: "every" }, stop.signal);
      await vi.waitFor(
        () => expect(gate.asked, "the snapshot was asked for").toContain(SNAPSHOT),
        WAIT,
      );
      expect(gate.leased, "the other edit holds the gate").toBe(ANOTHER_EDIT);
      await cancelEndsIt(t, asked, stop);
      // The other edit ends; the snapshot the Cancel left in the gate's queue takes nothing and holds nothing.
      gate.release();
      await gate.edit;
      expect(await gateIsFree(), "the project's gate is free").toBe(true);
    },
    HANG_LIMIT_MS,
  );

  it.each(CANCELLABLE)(
    "the snapshot's read of the timeline under the gate's lease, never answering, through %s",
    async (_door, ask) => {
      const t = await world();
      await holdSnapshotRead(t, "hang");
      const stop = new AbortController();
      const asked = ask(t, { name: "every" }, stop.signal);
      await vi.waitFor(() => expect(t.fs.readsHeld, "the snapshot's read was asked").toBe(1), WAIT);
      await cancelEndsIt(t, asked, stop);
      // The read still has not answered, and holds nothing: the project's gate is free at once.
      expect(await gateIsFree(), "the project's gate is free").toBe(true);
    },
    HANG_LIMIT_MS,
  );

  it.each(CANCELLABLE)(
    "the project's gate, held by another edit when the request is checked against its project, through %s",
    async (_door, ask) => {
      const t = await world();
      const gate = watchGate(REQUEST_CHECK);
      const stop = new AbortController();
      const asked = ask(t, { name: "every" }, stop.signal);
      await vi.waitFor(
        () => expect(gate.asked, "the request's check was asked for").toContain(REQUEST_CHECK),
        WAIT,
      );
      expect(gate.asked, "after its snapshot").toContain(SNAPSHOT);
      expect(gate.leased, "the other edit holds the gate").toBe(ANOTHER_EDIT);
      await cancelEndsIt(t, asked, stop);
      gate.release();
      await gate.edit;
      expect(await gateIsFree(), "the project's gate is free").toBe(true);
    },
    HANG_LIMIT_MS,
  );

  it.each(CANCELLABLE)(
    "a library file resolved again in the queue's admission, never answering, through %s: its destination, its record and the gate are let go",
    async (_door, ask) => {
      const t = await world();
      const held = holdCopyResolution(t, "hang");
      const stop = new AbortController();
      const asked = ask(t, { media_refs: ["media_link"] }, stop.signal);
      await vi.waitFor(() => expect(held.held, "the admission resolves the file").toBe(true), WAIT);
      // In the admission: the export holds its destination, its record is begun, and the gate is its.
      const dest = `${DOWNLOADS}/clip.mp4`;
      expect(isDestinationReserved(dest), "its destination is held").toBe(true);
      const ledger = await openProjectJobs(t.base.store);
      const record = () => ledger.list().filter((job) => job.kind === "export");
      expect(record().map((job) => job.status)).toEqual(["running"]);
      await cancelEndsIt(t, asked, stop);
      expect(isDestinationReserved(dest), "its destination is let go").toBe(false);
      expect(
        record().map((job) => job.status),
        "its record says cancelled",
      ).toEqual(["cancelled"]);
      expect(await gateIsFree(), "the project's gate is free").toBe(true);
      expect(
        [...t.fs.files.keys()].filter((path) => path.startsWith(DOWNLOADS)),
        "nothing was copied",
      ).toEqual([]);
    },
    HANG_LIMIT_MS,
  );
});

describe("and those waits keep no deadline: answered after a minute, the export is the one it would have been", () => {
  const [, ask] = ASSISTANT;
  /** The export asked twice in one world: at once, then with the wait `hold` sets up answering after a minute (60 s, longer than any
   *  deadline of the export's reads). `hold` returns whether that wait has begun. The second export is waited for, and is the first. */
  async function waitedFor(t: World, hold: () => () => boolean): Promise<void> {
    const prompt = await outcomeOf(t, ask(t, { name: "every" }), t.jobs.submitted.length);
    expect(prompt, "the export, its waits answered at once").toHaveProperty("command");
    __resetProjectJobs();
    const before = t.jobs.submitted.length;
    const begun = hold();
    const asked = ask(t, { name: "every" });
    await vi.waitFor(() => expect(begun(), "the export waits there").toBe(true), WAIT);
    await vi.advanceTimersByTimeAsync(59_000);
    expect(t.jobs.submitted, "still waiting").toHaveLength(before);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await outcomeOf(t, asked, before)).toEqual(prompt);
  }

  it(
    "the project's gate, held a minute by another edit when the export takes its snapshot",
    async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      const t = await world();
      await waitedFor(t, () => {
        const gate = watchGate(SNAPSHOT, 60_000);
        return () => gate.edit !== null;
      });
    },
    HANG_LIMIT_MS,
  );

  it(
    "the snapshot's read of the timeline, answering after a minute",
    async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      const t = await world();
      await holdSnapshotRead(t, 60_000);
      // The first export's snapshot reads the timeline at once; the second's is held.
      const late = t.fs.readWay;
      t.fs.readWay = () => "answer";
      await waitedFor(t, () => {
        t.fs.readWay = late;
        return () => t.fs.readsHeld === 1;
      });
    },
    HANG_LIMIT_MS,
  );

  it(
    "the project's gate, held a minute by another edit when the request is checked against its project",
    async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      const t = await world();
      await waitedFor(t, () => {
        const gate = watchGate(REQUEST_CHECK, 60_000);
        return () => gate.edit !== null;
      });
    },
    HANG_LIMIT_MS,
  );

  it(
    "a library file resolved again in the queue's admission, answering after a minute: the file is copied",
    async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      const t = await world();
      // A filesystem that copies, for the copy to land.
      Object.assign(t.fs, {
        copyFile: async (from: string, to: string) => {
          await t.fs.writeTextFile(to, await t.fs.readTextFile(from));
        },
      });
      const held = holdCopyResolution(t, 60_000);
      const asked = ask(t, { media_refs: ["media_link"] });
      await vi.waitFor(() => expect(held.held, "the admission resolves the file").toBe(true), WAIT);
      await vi.advanceTimersByTimeAsync(59_000);
      expect(isDestinationReserved(`${DOWNLOADS}/clip.mp4`), "still being admitted").toBe(true);
      await vi.advanceTimersByTimeAsync(1_000);
      const result = (await asked) as Any;
      expect(result.ok, JSON.stringify(result)).not.toBe(false);
      const ended = await whenExportEnds(String(result.exports[0].job_id));
      expect(ended?.state, JSON.stringify(ended)).toBe("done");
      expect(await t.fs.readTextFile(`${DOWNLOADS}/clip.mp4`)).toBe(
        "a video linked where it lives",
      );
    },
    HANG_LIMIT_MS,
  );
});
