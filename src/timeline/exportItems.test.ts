// 3j (UJ-023): `export` delivers separate files into a folder: library files copied as they are
// (`media_refs`), timeline clips rendered over their own spans (`clip_ids`), into `output_dir`.
// A user asked for "the 19 separate clips in a dedicated folder" and the agent could only offer a
// zip of the project. These drive the real tool door (the registry's `export`) on an in-memory
// disk and judge what lands there, what the queue reports and what wakes the agent.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";

vi.mock("@tauri-apps/api/path", () => ({ resolveResource: async (r: string) => `C:/res/${r}` }));
const exportBeacon = vi.hoisted(() => vi.fn(async (_event: Record<string, unknown>) => undefined));
vi.mock("../api/exportEvents", () => ({ reportExport: exportBeacon }));

import { MemFs, registerTestDocument, resetTestDocuments } from "../test/timelineKit";
import { ensureTimeline } from "./engine";
import {
  cancelExport,
  listExportOutcomes,
  listExportRecords,
  manageExportsTool,
  __resetExportQueue,
  whenExportsSettle,
  whenExportTelemetrySettles,
  localDeliveryPort,
  ExportMoveRequest,
  ExportRequestError,
} from "./exportQueue";
import { describeExpected } from "./exportWords";
import { FEW_EXPORTS, totalExpectation, type Expectation } from "./exportOptions";
import { ExportStory } from "./exportTrace";
import { exportTool, MAX_EXPORT_MOVES, runWithMoves } from "./exportItems";
import { addClipsTool, addTextClipsTool } from "./placement";
import { ProjectStoreAccess, joinPath } from "../tools/store";
import { __resetJobNotes, pendingJobNotes } from "../store/jobNotes";
import { setClerkTokenProvider } from "../api/auth";
import { __setHeldOffByBuild } from "../api/exportFlags";
import { __testing as gate, workNow } from "../api/sessionGate";
import { signInAs } from "../test/signInKit";
import { useAuth } from "../store/auth";
import { useBrandingSwitches } from "../store/brandingSwitches";
import { __setExportConfirmationForTests } from "../lib/confirm";
import { useExportJob } from "../store/exportJob";
import * as host from "../platform/host";
import { ClientToolRegistry } from "../tools/registry";
import {
  __bufferedAgentEvents,
  __resetAgentEvents,
  agentEventContext,
  createToolTrace,
} from "../api/agentEvents";
import { FakeJobs } from "../test/fakeJobs";
import { __resetJobSupervisor, __setJobSupervisor } from "../tools/jobSupervisor";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

const DIR = "C:/proj";
const DL = "C:/Users/test/Downloads";
const AGENT = { chatSessionId: "t1", branchId: 0, executionId: 1 };

function requestedExport(args: Record<string, unknown>, ctx: Parameters<typeof exportTool>[1]) {
  const registry = new ClientToolRegistry();
  registry.register("export", (input) => exportTool(input, ctx));
  return registry.run("export", args);
}

afterEach(async () => {
  await whenExportsSettle();
  await whenExportTelemetrySettles();
  exportBeacon.mockClear();
  __resetAgentEvents();
  __resetExportQueue();
  __resetJobNotes();
  await resetTestDocuments();
  setClerkTokenProvider(null);
  useAuth.setState({ status: "checking", profile: null });
  useBrandingSwitches.setState({ saved: {} });
  vi.unstubAllGlobals();
});

/** An in-memory disk with the operations an export uses, and a gate to hold a copy mid-way. */
class Disk extends MemFs {
  dirs = new Set<string>();
  gates = new Map<string, Promise<void>>();
  failCopy = new Set<string>();
  async readBytes(p: string): Promise<Uint8Array> {
    return new TextEncoder().encode(await this.readTextFile(p));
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
  async mkdir(p?: string): Promise<void> {
    if (p) this.dirs.add(joinPath(p));
  }
  async copyFile(src: string, dst: string): Promise<void> {
    const body = await this.readTextFile(src);
    await this.gates.get(joinPath(src));
    if (this.failCopy.has(joinPath(src))) {
      await this.writeTextFile(dst, body.slice(0, 1)); // a partial, as a full disk leaves
      throw new Error("No space left on device");
    }
    await this.writeTextFile(dst, body);
  }
  async rename(from: string, to: string): Promise<void> {
    const body = await this.readTextFile(from);
    this.files.delete(joinPath(from));
    this.files.set(joinPath(to), body);
  }
  async remove(p: string): Promise<void> {
    this.files.delete(joinPath(p));
  }
  async stat(p: string): Promise<{ isDirectory: boolean; size: number }> {
    if (this.dirs.has(joinPath(p))) return { isDirectory: true, size: 0 };
    const f = this.files.get(joinPath(p));
    if (f === undefined) throw new Error(`ENOENT ${p}`);
    return { isDirectory: false, size: f.length };
  }
  /** Files under a folder, by name. */
  under(dir: string): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [k, v] of this.files)
      if (k.startsWith(joinPath(dir) + "/") && !k.slice(joinPath(dir).length + 1).includes("/"))
        out[k.slice(joinPath(dir).length + 1)] = v;
    return out;
  }
}

interface Setup {
  disk: Disk;
  store: ProjectStoreAccess;
  ctx: Any;
  ffmpeg: string[][];
  clips: Record<string, string>;
  /** Holds every ffmpeg run until it resolves. */
  hold: { gate: Promise<void> | null };
}

/** A project with library files, two timeline clips and (unless told) the brand assets. */
async function project(
  o: { origin?: boolean; brand?: boolean; place?: boolean; extra?: Any[] } = {},
): Promise<Setup> {
  const disk = new Disk();
  if (o.brand !== false)
    for (const r of ["16x9", "1x1", "9x16"])
      for (const f of [`watermark-${r}.png`, `endcard-${r}.mp4`])
        await disk.writeTextFile(`C:/res/resources/brand/${f}`, "asset");
  const library = [
    { id: "media_aaa", path: "library/media_aaa.mp4", filename: "Tape 14.mp4", kind: "video" },
    { id: "media_bbb", path: "library/media_bbb.mov", filename: "Tape 16.MOV", kind: "video" },
    { id: "media_ccc", path: "library/media_ccc.wav", filename: "narration.wav", kind: "audio" },
    {
      id: "media_gen",
      path: "library/media_gen.mp4",
      filename: "dragon.mp4",
      kind: "video",
      status: "generating",
    },
    {
      id: "media_bad",
      path: "library/media_bad.mp4",
      filename: "bad.mp4",
      kind: "video",
      status: "failed",
    },
    ...(o.extra ?? []),
  ];
  await disk.writeTextFile(`${DIR}/internals/library.json`, JSON.stringify({ clips: library }));
  for (const c of library.filter((c) => !c.status && !c.external))
    await disk.writeTextFile(`${DIR}/${c.path}`, `bytes of ${c.filename}`);
  const store = new ProjectStoreAccess(DIR, disk);
  registerTestDocument(DIR);
  await ensureTimeline(store);
  const ffmpeg: string[][] = [];
  const hold: Setup["hold"] = { gate: null };
  const runner = {
    run: async (program: string, args: string[]) => {
      if (program === "ffprobe" && args.includes("stream=codec_type,duration:format=duration")) {
        const command = ffmpeg.find((command) => command.at(-1) === args.at(-1));
        const graph = command?.[command.indexOf("-filter_complex") + 1] ?? "";
        const main = Number(
          /color=(?:c=)?[^:;]+:s=\d+x\d+:r=[\d.]+:d=([\d.]+)/.exec(graph)?.[1] ?? 8,
        );
        const duration = main + 2.033;
        return {
          code: 0,
          stdout: JSON.stringify({
            streams: [
              { codec_type: "video", duration: String(duration) },
              ...(command?.includes("-an")
                ? []
                : [{ codec_type: "audio", duration: String(duration) }]),
            ],
            format: { duration: String(duration) },
          }),
          stderr: "",
        };
      }
      if (program === "ffprobe" && args.includes("-count_packets")) {
        const command = ffmpeg.find((command) => command.at(-1) === args.at(-1));
        const graph = command?.[command.indexOf("-filter_complex") + 1] ?? "";
        const canvas = /color=(?:c=)?[^:;]+:s=(\d+)x(\d+):r=([\d.]+):d=([\d.]+)/.exec(graph);
        const fps = Number(command?.[command.indexOf("-r") + 1] ?? canvas?.[3] ?? 30);
        const duration = command?.includes("-shortest")
          ? Number(canvas?.[4] ?? 0) + 2.033
          : command?.includes("-t")
            ? Number(command[command.lastIndexOf("-t") + 1])
            : Number(canvas?.[4] ?? 0);
        const frames = Math.ceil(duration * fps - 1e-6);
        return {
          code: 0,
          stdout: JSON.stringify({
            streams: [
              {
                codec_type: "video",
                width: Number(canvas?.[1] ?? 1920),
                height: Number(canvas?.[2] ?? 1080),
                avg_frame_rate: `${fps}/1`,
                nb_read_frames: String(frames),
                nb_read_packets: String(frames),
                duration: String(frames / fps),
              },
            ],
          }),
          stderr: "",
        };
      }
      if (program === "ffprobe" && args.includes("format=duration"))
        // The brand end card measures 2.033 s; library media is long enough for the clips placed
        // on it (a clip is never placed longer than its media).
        return {
          code: 0,
          stdout: /endcard-/.test(args[args.length - 1]) ? "2.033\n" : "60\n",
          stderr: "",
        };
      if (program === "ffmpeg") {
        ffmpeg.push(args);
        await hold.gate;
        await disk.writeTextFile(args[args.length - 1], "rendered");
      }
      return { code: 0, stdout: "", stderr: "" };
    },
  };
  const base = { store, runner };
  const ids: string[] = [];
  if (o.place !== false) {
    const placed = await addClipsTool(
      {
        entries: [
          { media_ref: "a.mp4", timeline_in: 0, timeline_out: 90 },
          { media_ref: "b.mp4", timeline_in: 90, timeline_out: 240 },
        ],
      },
      base,
    );
    ids.push(...(placed as Any).created.map((c: Any) => c.clip_id));
  }
  return {
    disk,
    store,
    ffmpeg,
    hold,
    clips: { a: ids[0], b: ids[1] },
    ctx: { ...base, ...(o.origin ? { origin: AGENT } : {}) },
  };
}

/** An export that settles in the same millisecond it was admitted has no time to measure, and the app keeps no measurement of it (`calibration()` in src/store/exportJob.ts drops an
 *  `elapsedSeconds` of 0). The fake encode here finishes that fast, so an earlier export is held for this long in real time, which is many times a millisecond. */
const EARLIER_EXPORT_TAKES_MS = 30;

/** This PC has exported something like `args` before, as often as makes its time sure (exportOptions.ts `FEW_EXPORTS`; once is a rough guess,
 *  art-daddy/backlog#366). What it measured is made a time of one and a half times each export's own length: a time that asks no heads-up of
 *  any door (nothing is slow, nothing is long), and which every export of the same shape is then expected to take in proportion. */
async function exportedBefore(p: Setup, args: Record<string, unknown>): Promise<void> {
  useExportJob.setState({ calibrations: [] });
  const gate = p.hold.gate;
  p.hold.gate = new Promise<void>((resolve) => setTimeout(resolve, EARLIER_EXPORT_TAKES_MS));
  const earlier = (await exportTool({ ...args, output_dir: "earlier" }, p.ctx)) as Any;
  expect(earlier.ok, earlier.error).toBe(true);
  await whenExportsSettle();
  p.hold.gate = gate;
  expect(
    useExportJob.getState().calibrations.length,
    "the earlier export left a measurement",
  ).toBeGreaterThan(0);
  useExportJob.setState((state) => ({
    calibrations: state.calibrations.flatMap((c) =>
      Array.from({ length: FEW_EXPORTS }, () => ({
        ...c,
        elapsedSeconds: c.workload.durationSeconds * 1.5,
      })),
    ),
  }));
}

describe("export delivers separate files into a folder", () => {
  it.each([false, true])(
    "uses the account policy for timeline clips, including agent exports: %s",
    async (origin) => {
      setClerkTokenProvider(async () => "account-token");
      useAuth.setState({
        status: "unlocked",
        profile: {
          user_id: "user_exempt",
          email: "",
          display_name: "",
          image_url: "",
          metered: true,
        },
      });
      vi.stubGlobal(
        "fetch",
        vi.fn(
          async () =>
            new Response(
              JSON.stringify({
                user_id: "user_exempt",
                watermark: false,
                end_card: true,
              }),
              { status: 200, headers: { "Content-Type": "application/json" } },
            ),
        ),
      );
      const setup = await project({ origin });
      const reply = (await exportTool(
        { clip_ids: [setup.clips.a, setup.clips.b], output_dir: "clean clips" },
        setup.ctx,
      )) as Any;
      expect(reply.ok).toBe(true);
      await whenExportsSettle();
      expect(Object.keys(setup.disk.under(`${DL}/clean clips`))).toHaveLength(2);
      expect(setup.ffmpeg).toHaveLength(2);
      for (const args of setup.ffmpeg)
        expect(args.some((arg) => /watermark-|endcard-/.test(arg))).toBe(false);
      expect(String(reply.note)).not.toMatch(/carries the ArtDaddy watermark/i);
    },
  );

  it("draws a paid plan's smaller mark on each clip, and none once the person turns the watermark off (art-daddy/backlog#12)", async () => {
    setClerkTokenProvider(async () => "account-token");
    useAuth.setState({
      status: "unlocked",
      profile: { user_id: "user_paid", email: "", display_name: "", image_url: "", metered: true },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              user_id: "user_paid",
              watermark: true,
              end_card: true,
              watermark_scale: 0.5,
              watermark_optional: true,
              end_card_optional: true,
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
      ),
    );
    const setup = await project();
    const marked = (await exportTool(
      { clip_ids: [setup.clips.a, setup.clips.b], output_dir: "paid clips" },
      setup.ctx,
    )) as Any;
    expect(marked.ok, marked.error).toBe(true);
    await whenExportsSettle();
    expect(setup.ffmpeg).toHaveLength(2);
    for (const args of setup.ffmpeg) {
      const graph = args[args.indexOf("-filter_complex") + 1];
      const canvas = /color=(?:c=)?[^:;]+:s=(\d+)x(\d+)/.exec(graph);
      const mark = /]scale=(\d+):(\d+):out_range=tv,format=yuva420p/.exec(graph);
      expect(mark?.slice(1).map(Number), graph).toEqual(canvas?.slice(1).map((n) => Number(n) / 2));
      expect(args.some((arg) => /endcard-/.test(arg))).toBe(false);
    }
    expect(String(marked.note)).toMatch(/carries the ArtDaddy watermark/i);

    useBrandingSwitches.getState().set("user_paid", { watermark: false });
    const plain = (await exportTool(
      { clip_ids: [setup.clips.a], output_dir: "plain clips" },
      setup.ctx,
    )) as Any;
    expect(plain.ok, plain.error).toBe(true);
    await whenExportsSettle();
    expect(setup.ffmpeg).toHaveLength(3);
    expect(setup.ffmpeg[2].some((arg) => /watermark-|endcard-/.test(arg))).toBe(false);
    expect(String(plain.note)).not.toMatch(/watermark/i);
  });

  it("copies library files byte for byte into a folder made in Downloads, numbered as asked", async () => {
    const p = await project();
    const r = (await exportTool(
      { media_refs: ["media_bbb", "media_aaa"], output_dir: "VHS clips" },
      p.ctx,
    )) as Any;
    expect(r.ok, r.error).toBe(true);
    await whenExportsSettle();

    expect(p.disk.dirs.has(`${DL}/VHS clips`)).toBe(true);
    expect(p.disk.under(`${DL}/VHS clips`)).toEqual({
      "01 Tape 16.mov": "bytes of Tape 16.MOV",
      "02 Tape 14.mp4": "bytes of Tape 14.mp4",
    });
    expect(p.ffmpeg, "a copy is never re-encoded").toEqual([]);
    expect(r.exports.map((e: Any) => [e.media_ref, e.saved_to])).toEqual([
      ["media_bbb", "01 Tape 16.mov"],
      ["media_aaa", "02 Tape 14.mp4"],
    ]);
    expect(String(r.note)).toMatch(/VHS clips/);
    expect(String(r.note)).not.toMatch(/end card/i);
    // A copy renders nothing, so there is nothing to say about how long it takes.
    expect(String(r.note)).not.toMatch(/Expected/);
    expect(r.note).toBe(
      "Saving 2 files to 'VHS clips' in your Downloads folder. Library files are copied as they are.",
    );
    expect(r.status).toBe("exporting");
    // Each delivered file is listed done, with the library ref it came from.
    const rows = listExportOutcomes();
    expect(rows.map((x) => [x.filename, x.state, x.media_ref])).toEqual([
      ["01 Tape 16.mov", "done", "media_bbb"],
      ["02 Tape 14.mp4", "done", "media_aaa"],
    ]);
  });

  it("keeps a single file's own name", async () => {
    const p = await project();
    const r = (await exportTool({ media_refs: ["media_ccc"] }, p.ctx)) as Any;
    expect(r.ok, r.error).toBe(true);
    expect(r.note).toBe(
      "Saving 1 file to your Downloads folder. Library files are copied as they are.",
    );
    await whenExportsSettle();
    expect(p.disk.under(DL)).toEqual({ "narration.wav": "bytes of narration.wav" });
  });

  it("needs no renderable timeline to deliver library files", async () => {
    const p = await project({ place: false });
    const r = (await exportTool({ media_refs: ["media_aaa"] }, p.ctx)) as Any;
    expect(r.ok, r.error).toBe(true);
    await whenExportsSettle();
    expect(p.disk.under(DL)).toEqual({ "Tape 14.mp4": "bytes of Tape 14.mp4" });
  });

  it("names a caption by its words and a library clip by its library name", async () => {
    const p = await project();
    const lib = (await addClipsTool(
      { entries: [{ media_ref: "media_aaa", timeline_in: 240, timeline_out: 300 }] },
      p.ctx,
    )) as Any;
    const cap = (await addTextClipsTool(
      {
        entries: [
          { content: "Grandma at the lake in nineteen eighty", timeline_in: 0, timeline_out: 60 },
        ],
      },
      p.ctx,
    )) as Any;
    expect(lib.ok && cap.ok, JSON.stringify([lib.error, cap.error])).toBe(true);
    const r = (await exportTool(
      { clip_ids: [cap.created[0].clip_id, lib.created[0].clip_id] },
      p.ctx,
    )) as Any;
    expect(r.ok, r.error).toBe(true);
    expect(r.exports.map((e: Any) => e.saved_to)).toEqual([
      "01 Grandma at the lake in nineteen.mp4",
      "02 Tape 14.mp4",
    ]);
  });

  it("renders each clip at the frame rate asked for", async () => {
    const p = await project();
    const r = (await exportTool({ clip_ids: [p.clips.a, p.clips.b], fps: 24 }, p.ctx)) as Any;
    expect(r.ok, r.error).toBe(true);
    await whenExportsSettle();
    expect(p.ffmpeg.map((a) => a[a.indexOf("-r") + 1])).toEqual(["24", "24"]);
  });

  it("claims no watermark when the brand assets are missing, and warns once", async () => {
    const p = await project({ brand: false });
    const r = (await exportTool({ clip_ids: [p.clips.a, p.clips.b] }, p.ctx)) as Any;
    expect(r.ok, r.error).toBe(true);
    expect(String(r.note)).not.toMatch(/watermark/i);
    expect((r.warnings as string[]).filter((w) => /unbranded/.test(w))).toHaveLength(1);
    await whenExportsSettle();
    for (const args of p.ffmpeg) expect(args.some((a) => /watermark-/.test(a))).toBe(false);
  });

  it("says queued when an encode is already running", async () => {
    const p = await project();
    let release!: () => void;
    p.hold.gate = new Promise<void>((r) => (release = r));
    const first = (await exportTool({}, p.ctx)) as Any;
    expect(first.ok, first.error).toBe(true);
    const r = (await exportTool({ clip_ids: [p.clips.a] }, p.ctx)) as Any;
    expect(r.ok, r.error).toBe(true);
    expect(r.status).toBe("queued");
    expect(r.exports[0].queue_position).toBe(1);
    release();
  });

  it("numbers a second render of the same clip into the same folder past the one the first holds", async () => {
    const p = await project();
    let release!: () => void;
    p.hold.gate = new Promise<void>((r) => (release = r));
    const first = (await exportTool({ clip_ids: [p.clips.a], output_dir: "scenes" }, p.ctx)) as Any;
    expect(first.ok, first.error).toBe(true);
    const again = (await exportTool({ clip_ids: [p.clips.a], output_dir: "scenes" }, p.ctx)) as Any;
    expect(again.ok, again.error).toBe(true);
    expect(again.exports[0].saved_to).toBe("a 2.mp4");
    release();
    await whenExportsSettle();
    expect(Object.keys(p.disk.under(`${DL}/scenes`)).sort()).toEqual(["a 2.mp4", "a.mp4"]);
  });

  it("allows 50 files in one call and no more", async () => {
    const extra = Array.from({ length: 50 }, (_, i) => ({
      id: `media_n${i}`,
      path: `library/media_n${i}.mp4`,
      filename: `n${i}.mp4`,
      kind: "video",
    }));
    const p = await project({ extra });
    const fifty = (await exportTool({ media_refs: extra.map((e) => e.id) }, p.ctx)) as Any;
    expect(fifty.ok, fifty.error).toBe(true);
    expect(fifty.exports).toHaveLength(50);
    await whenExportsSettle();
    const over = (await exportTool(
      { media_refs: extra.map((e) => e.id).slice(0, 49), clip_ids: [p.clips.a, p.clips.b] },
      p.ctx,
    )) as Any;
    expect(over.ok).toBe(false);
    expect(String(over.error)).toMatch(/at most 50 files \(asked for 51\)/);
  });

  it("refuses a folder it cannot make, and queues nothing", async () => {
    const p = await project();
    p.disk.mkdir = async () => {
      throw new Error("Access is denied");
    };
    const r = (await exportTool(
      { media_refs: ["media_aaa"], output_dir: "Z:/locked" },
      p.ctx,
    )) as Any;
    expect(r.ok).toBe(false);
    expect(String(r.error)).toMatch(/could not make the folder Z:\/locked: .*Access is denied/);
    // What the assistant does next is the whole point: it retried the folder, or went looking for another way.
    expect(String(r.error)).toMatch(/Nothing was exported\. Don't retry that folder/);
    expect(String(r.error)).toMatch(/Downloads folder instead \(leave output_dir out\)/);
    expect(listExportOutcomes()).toEqual([]);
  });

  it("adds nothing about the folder when the request was refused for another reason", async () => {
    const p = await project();
    const stop = new AbortController();
    stop.abort();
    const ctx = Object.assign(p.ctx, { signal: stop.signal }) as Parameters<typeof exportTool>[1];
    const r = (await exportTool({ media_refs: ["media_aaa"], output_dir: "scenes" }, ctx)) as Any;
    expect(r.ok).toBe(false);
    expect(String(r.error), "the refusal did not come from the queue").toContain(
      "cancelled before submission",
    );
    expect(String(r.error)).not.toMatch(/Downloads|output_dir|Don't retry/);
  });

  it("refuses timeline clips while media on the timeline is offline or still generating", async () => {
    const p = await project({
      extra: [
        {
          id: "media_ext",
          path: "D:/footage/ext.mp4",
          filename: "ext.mp4",
          kind: "video",
          external: true,
        },
      ],
    });
    await p.disk.writeTextFile("D:/footage/ext.mp4", "linked footage");
    const placed = (await addClipsTool(
      { entries: [{ media_ref: "media_ext", timeline_in: 240, timeline_out: 270 }] },
      p.ctx,
    )) as Any;
    expect(placed.ok, placed.error).toBe(true);
    await p.disk.remove("D:/footage/ext.mp4"); // the user moved it
    const offline = (await exportTool({ clip_ids: [p.clips.a] }, p.ctx)) as Any;
    expect(offline.ok).toBe(false);
    expect(String(offline.error)).toMatch(/ext\.mp4.*offline|offline.*ext\.mp4/);

    const q = await project();
    const gen = (await addClipsTool(
      { entries: [{ media_ref: "media_gen", timeline_in: 240, timeline_out: 270 }] },
      q.ctx,
    )) as Any;
    expect(gen.ok, gen.error).toBe(true);
    const generating = (await exportTool({ clip_ids: [q.clips.a] }, q.ctx)) as Any;
    expect(generating.ok).toBe(false);
    expect(String(generating.error)).toMatch(/still generating/);
    expect(listExportOutcomes()).toEqual([]);
  });

  it("refuses with no tool runtime", async () => {
    const r = (await exportTool({ media_refs: ["media_aaa"] }, null)) as Any;
    expect(r.ok).toBe(false);
  });

  it("renders each timeline clip over its own span, with the watermark and no end card", async () => {
    // Every export that ends adds to what this PC has measured: start knowing nothing, so the total is a guess.
    useExportJob.setState({ calibrations: [] });
    const p = await project();
    const r = (await exportTool(
      { clip_ids: [p.clips.b, p.clips.a], output_dir: "scenes" },
      p.ctx,
    )) as Any;
    expect(r.ok, r.error).toBe(true);
    await whenExportsSettle();

    expect(Object.keys(p.disk.under(`${DL}/scenes`)).sort()).toEqual(["01 b.mp4", "02 a.mp4"]);
    expect(r.exports.map((e: Any) => [e.clip_id, e.saved_to, e.duration_s])).toEqual([
      [p.clips.b, "01 b.mp4", 5],
      [p.clips.a, "02 a.mp4", 3],
    ]);
    expect(p.ffmpeg).toHaveLength(2);
    // The end card is never an input of a clip's render; the watermark always is.
    for (const args of p.ffmpeg) {
      expect(args.some((a) => /endcard-/.test(a))).toBe(false);
      expect(args.some((a) => /watermark-/.test(a))).toBe(true);
    }
    expect(String(r.note)).toMatch(/watermark/i);
    expect(String(r.note)).toMatch(/no end card/i);
    // The files run one after another. Nothing has been exported here yet, so their total is a guess, and an assistant is not told a
    // guess (said aloud it reads as a promise): the answer says nothing of the time, and nothing else it said is lost.
    const total = totalExpectation(listExportRecords().map((record) => record.expected));
    expect(total).toMatchObject({ guessed: true });
    expect(r.note).toBe(
      "Saving 2 files to 'scenes' in your Downloads folder. Each clip from the timeline carries the ArtDaddy watermark (no end card).",
    );
    expect(listExportOutcomes().every((x) => x.state === "done")).toBe(true);
  });

  it("tells nothing of the time of the clips while it is a guess, even when library files are delivered with them, and still says they are copied as they are", async () => {
    useExportJob.setState({ calibrations: [] });
    const p = await project();
    const r = (await exportTool(
      { media_refs: ["media_aaa"], clip_ids: [p.clips.a], output_dir: "mixed" },
      p.ctx,
    )) as Any;
    expect(r.ok, r.error).toBe(true);
    const records = listExportRecords();
    expect(records).toHaveLength(2);
    // The copy has nothing to estimate; the clip's own estimate is a guess.
    expect(records[0].expected).toBeUndefined();
    expect(records[1].expected).toMatchObject({ guessed: true });
    expect(String(r.note)).toContain("Library files are copied as they are.");
    expect(String(r.note)).not.toMatch(/Expected|rough guess/);
    await whenExportsSettle();
  });

  it("says how long the clips are expected to take once this PC has exported such a clip, counting only the clips when library files are delivered with them", async () => {
    const p = await project();
    await exportedBefore(p, { clip_ids: [p.clips.a] });
    const r = (await exportTool(
      { media_refs: ["media_aaa"], clip_ids: [p.clips.a], output_dir: "mixed" },
      p.ctx,
    )) as Any;
    expect(r.ok, r.error).toBe(true);
    const records = listExportRecords().filter((record) => record.destPath.includes("/mixed/"));
    expect(records).toHaveLength(2);
    // The copy has nothing to estimate; the clip's own estimate, worked out from the earlier export, is the total.
    expect(records[0].expected).toBeUndefined();
    expect(records[1].expected).toMatchObject({ guessed: false });
    expect(String(r.note)).toContain(describeExpected(records[1].expected, "all"));
    expect(String(r.note)).toContain("Library files are copied as they are.");
    await whenExportsSettle();
  });

  it("never overwrites a file already in the folder", async () => {
    const p = await project();
    await p.disk.writeTextFile(`${DL}/VHS clips/01 Tape 16.mov`, "the user's own file");
    const r = (await exportTool(
      { media_refs: ["media_bbb", "media_aaa"], output_dir: "VHS clips" },
      p.ctx,
    )) as Any;
    expect(r.ok, r.error).toBe(true);
    await whenExportsSettle();
    expect(p.disk.under(`${DL}/VHS clips`)).toEqual({
      "01 Tape 16.mov": "the user's own file",
      "01 Tape 16 2.mov": "bytes of Tape 16.MOV",
      "02 Tape 14.mp4": "bytes of Tape 14.mp4",
    });
  });

  it("uses a full path as given, and makes it when missing", async () => {
    const p = await project();
    const r = (await exportTool(
      { media_refs: ["media_aaa"], output_dir: "D:/Deliveries/Client A" },
      p.ctx,
    )) as Any;
    expect(r.ok, r.error).toBe(true);
    await whenExportsSettle();
    expect(p.disk.dirs.has("D:/Deliveries/Client A")).toBe(true);
    expect(p.disk.under("D:/Deliveries/Client A")).toEqual({
      "Tape 14.mp4": "bytes of Tape 14.mp4",
    });
  });

  it("puts the whole timeline into a named folder too", async () => {
    const p = await project();
    const r = (await exportTool({ output_dir: "renders" }, p.ctx)) as Any;
    expect(r.ok, r.error).toBe(true);
    expect(r.saved_to).toBe("proj.mp4");
    await whenExportsSettle();
    const outcome = listExportOutcomes().find((outcome) => outcome.job_id === r.job_id);
    expect(outcome?.state, String(outcome?.error ?? "whole timeline delivery outcome")).toBe(
      "done",
    );
    expect(Object.keys(p.disk.under(`${DL}/renders`))).toEqual(["proj.mp4"]);
  });

  /** Gives the next export of these args a known problem to be asked about: a past run of the
   *  same export is on record as having overrun the time limit. */
  async function recordAnOverrun(p: Setup, args: Record<string, unknown>): Promise<void> {
    vi.spyOn(host, "resolveExportResources").mockResolvedValue({
      total_memory_bytes: 16e9,
      available_memory_bytes: 8e9,
      local_fast_candidate: false,
      scratch_free_bytes: 100e9,
      destination_free_bytes: 100e9,
      budgets: { memoryBytes: 4e9, temporaryBytes: 18e9, executionSeconds: 28800 },
    });
    const warmUp = (await requestedExport({ ...args, output_dir: "warm-up" }, p.ctx)) as Any;
    expect(warmUp.ok, warmUp.error).toBe(true);
    await whenExportsSettle();
    await whenExportTelemetrySettles();
    const measured = useExportJob.getState().calibrations;
    expect(measured.length, "the warm-up export recorded no measurement").toBeGreaterThan(0);
    // Long enough that even the processor's faster setting (what the app picks for an export this far over the promise,
    // about twice as fast) would overrun the limit: the question is asked whichever way it would run.
    useExportJob.setState({
      calibrations: measured.map((entry) => ({ ...entry, elapsedSeconds: 100_000 })),
    });
    p.ffmpeg.length = 0;
    __resetExportQueue();
    exportBeacon.mockClear();
  }

  it.each(["whole", "clip"] as const)(
    "does not create a destination folder after Cancel for %s export",
    async (kind) => {
      const p = await project();
      const args = {
        output_dir: "not-created-without-consent",
        ...(kind === "clip" ? { clip_ids: [p.clips.a] } : {}),
      };
      // Asked only because a past run of it is on record as having overrun the time limit.
      await recordAnOverrun(p, args);
      __setExportConfirmationForTests(async () => "cancel");
      const result = (await requestedExport(args, p.ctx)) as Any;
      expect(result.ok).toBe(false);
      expect(result.error).toContain("cancelled before submission");
      // The assistant can tell that the PERSON said no, and so must not ask again.
      expect(result.declined).toBe(true);
      expect(p.disk.dirs.has(`${DL}/not-created-without-consent`)).toBe(false);
      expect(p.disk.under(`${DL}/not-created-without-consent`)).toEqual({});
      expect(p.ffmpeg).toHaveLength(0);
      expect(listExportOutcomes()).toHaveLength(0);
      await whenExportTelemetrySettles();
      expect(exportBeacon).toHaveBeenCalledTimes(1);
      expect(exportBeacon.mock.calls[0][0]).toMatchObject({
        status: "declined",
        readiness: "unknown",
      });
    },
  );

  // A copy of a library file renders nothing, so it has no size, frame rate or length to be "larger than
  // usual" or "too long": it used to be asked about anyway, because it has no workload, and the question
  // (now worded) told the person their project was too big. It asks about nothing, and copies.
  it("never asks about a library-file copy, and delivers it", async () => {
    const p = await project();
    const asked: string[] = [];
    __setExportConfirmationForTests(async (message) => {
      asked.push(message);
      return "cancel";
    });
    const result = (await requestedExport(
      { output_dir: "copies", media_refs: ["media_aaa"] },
      p.ctx,
    )) as Any;
    expect(asked).toEqual([]);
    expect(result.ok, String(result.error)).toBe(true);
    await whenExportsSettle();
    expect(Object.keys(p.disk.under(`${DL}/copies`))).toHaveLength(1);
  });

  // The refusal's report says how the request went: the screen the person met and what they chose.
  it("tells the story of an export the person declined, and a blocked one's limit", async () => {
    const p = await project();
    const args = { output_dir: "not-created-without-consent" };
    await recordAnOverrun(p, args);
    __setExportConfirmationForTests(async () => "cancel");
    const result = (await requestedExport(args, p.ctx)) as Any;
    expect(result.ok).toBe(false);
    await whenExportTelemetrySettles();
    const report = exportBeacon.mock.calls.at(-1)![0] as Any;
    expect(report).toMatchObject({ status: "declined", started_by: "elsewhere" });
    expect(report.trace.map((e: Any) => (e.v ? `${e.e}:${e.v}` : e.e))).toEqual([
      "requested:menu",
      "plan_chosen:normal",
      // This far over the promise, the app chose the processor's faster setting, and says so.
      "mode_selected:full",
      "dialog_shown:confirm",
      "dialog_choice:cancel",
      "outcome:declined",
    ]);
    expect(report).not.toHaveProperty("limit");
  });

  it.each(["whole", "clip", "copy", "no-context"] as const)(
    "counts an early %s refusal once without admitting a job",
    async (kind) => {
      const p = await project({
        extra: [
          {
            id: "media_ext",
            path: "D:/footage/ext.mp4",
            filename: "ext.mp4",
            kind: "video",
            external: true,
          },
        ],
      });
      let args: Record<string, unknown> = {};
      if (kind === "whole" || kind === "clip") {
        await p.disk.writeTextFile("D:/footage/ext.mp4", "linked footage");
        const placed = (await addClipsTool(
          { entries: [{ media_ref: "media_ext", timeline_in: 240, timeline_out: 270 }] },
          p.ctx,
        )) as Any;
        expect(placed.ok).toBe(true);
        const source = await p.store.resolveMediaRef("media_ext");
        expect(source).not.toBeNull();
        await p.disk.remove(source!);
        if (kind === "clip") args = { clip_ids: [p.clips.a] };
      } else if (kind === "copy") args = { media_refs: ["not-in-the-library"] };
      const result = (await requestedExport(args, kind === "no-context" ? null : p.ctx)) as Any;
      expect(result.ok).toBe(false);
      expect(result.declined).toBeUndefined();
      expect(listExportOutcomes()).toHaveLength(0);
      await whenExportTelemetrySettles();
      expect(exportBeacon).toHaveBeenCalledTimes(1);
      expect(exportBeacon.mock.calls[0][0]).toMatchObject({
        status: "blocked",
        readiness: "unknown",
      });
    },
  );

  // Stop refuses an export before it is submitted. The refusal's own status lives on the answer, where only the
  // export report reads it: the Stop classification of the call's EVENT must not take it away, or every export
  // a person stopped would be counted as "blocked".
  it("reports an export that Stop refused as cancelled, and records the call as cancelled", async () => {
    const p = await project();
    const stop = new AbortController();
    stop.abort();
    const ctx = Object.assign(p.ctx, { signal: stop.signal }) as Parameters<typeof exportTool>[1];
    const registry = new ClientToolRegistry();
    registry.register("export", (input) => exportTool(input, ctx));
    const args = { media_refs: ["media_aaa"] };
    const trace = createToolTrace("export", args, agentEventContext(), "call_stop", () => true);
    const result = (await registry.run("export", args, trace.context, trace)) as Any;
    expect(result.ok).toBe(false);
    expect(result.error).toContain("cancelled before submission");
    // Stop is not the person saying no to a question: nothing to tell the assistant about declining.
    expect(result.declined).toBeUndefined();
    await whenExportTelemetrySettles();
    expect(exportBeacon).toHaveBeenCalledTimes(1);
    expect(exportBeacon.mock.calls[0][0]).toMatchObject({ status: "cancelled" });
    const recorded = __bufferedAgentEvents().find((e) => e.kind === "tool_call");
    expect(recorded).toMatchObject({ name: "export", ok: false, error: "cancelled" });
  });

  it.each([null, { unexpected_export_param: true }])(
    "counts protocol-refused export arguments before any handler runs: %s",
    async (args) => {
      const p = await project();
      const handler = vi.fn((input: Record<string, unknown>) => exportTool(input, p.ctx));
      const registry = new ClientToolRegistry();
      registry.register("export", handler);
      const result = (await registry.run("export", args as Any)) as Any;
      expect(result.ok).toBe(false);
      expect(handler).not.toHaveBeenCalled();
      expect(exportBeacon).toHaveBeenCalledTimes(1);
      expect(exportBeacon.mock.calls[0][0]).toMatchObject({
        status: "blocked",
        readiness: "unknown",
      });
      expect(listExportOutcomes()).toHaveLength(0);
    },
  );

  it.each(["render", "copy"] as const)(
    "counts an accepted %s once through the real dispatch and file outcome",
    async (operation) => {
      const p = await project();
      const result = (await requestedExport(
        operation === "copy" ? { media_refs: ["media_aaa"] } : { clip_ids: [p.clips.a] },
        p.ctx,
      )) as Any;
      expect(result.ok, result.error).toBe(true);
      await whenExportsSettle();
      await whenExportTelemetrySettles();
      expect(Object.keys(p.disk.under(DL))).toHaveLength(1);
      expect(exportBeacon).toHaveBeenCalledTimes(1);
      expect(exportBeacon.mock.calls[0][0]).toMatchObject({ status: "done", operation });
    },
  );

  it.each([1, 2])(
    "counts every output once when native batch admission fails at position %s",
    async (failureAt) => {
      const p = await project();
      const jobs = new FakeJobs();
      jobs.delivery = localDeliveryPort(p.store);
      const prepare = jobs.delivery.prepare.bind(jobs.delivery);
      const copy = jobs.delivery.copy.bind(jobs.delivery);
      let calls = 0;
      jobs.delivery.prepare = async (...args) => {
        if (++calls === failureAt) throw new Error("native intent write failed");
        const delivery = await prepare(...args);
        jobs.queueCopy(delivery);
        return delivery;
      };
      jobs.delivery.copy = (id) => jobs.runCopy(id, () => copy(id));
      __setJobSupervisor(jobs);
      try {
        const result = (await requestedExport(
          { media_refs: ["media_aaa", "media_bbb"] },
          p.ctx,
        )) as Any;
        expect(result.ok).toBe(false);
        expect(result.exports?.length ?? 0).toBe(failureAt - 1);
        expect(JSON.stringify(result)).not.toContain("export_refusal");
        await whenExportsSettle();
        await whenExportTelemetrySettles();
        expect(exportBeacon).toHaveBeenCalledTimes(2);
        const events = exportBeacon.mock.calls.map(([event]) => event);
        expect(events.every((event) => event.operation === "copy")).toBe(true);
        expect(events.filter((event) => event.status === "done")).toHaveLength(failureAt - 1);
        expect(events.filter((event) => event.status === "blocked")).toHaveLength(3 - failureAt);
        expect(Object.values(p.disk.under(DL))).toEqual(
          failureAt === 2 ? ["bytes of Tape 14.mp4"] : [],
        );
      } finally {
        await whenExportsSettle();
        __resetJobSupervisor();
      }
    },
  );

  // The failure direction: one bad item must leave NOTHING behind, not a half-delivered folder.
  it.each([
    [{ media_refs: ["media_aaa", "media_zzz"] }, /media_zzz.*not in the library/],
    [{ media_refs: ["C:/Windows/win.ini"] }, /library/],
    [{ media_refs: ["../secret.mp4"] }, /library/],
    [{ media_refs: ["media_gen"] }, /still being generated/],
    [{ clip_ids: ["clip_nope"] }, /clip_nope/],
    [{ media_refs: [] }, /empty/],
    [
      { media_refs: Array.from({ length: 51 }, () => "media_aaa"), clip_ids: [] },
      /empty|at most 50/,
    ],
    [{ media_refs: ["media_aaa"], output_path: "D:/x.mp4" }, /output_dir/],
    [{ output_dir: "renders", output_path: "D:/x.mp4" }, /output_dir/],
    [{ media_refs: ["media_aaa"], output_dir: "Downloads/VHS" }, /folder name/],
    [{ media_refs: ["media_aaa"], output_dir: "C:/proj/library/media_aaa.mp4" }, /is a file/],
    [{ media_refs: "media_aaa" }, /list of ids/],
    [{ media_refs: ["media_aaa", 5] }, /list of ids/],
    [{ clip_ids: ["  "] }, /list of ids/],
    [{ media_refs: ["media_bad"] }, /failed to generate/],
  ])("refuses %j and queues nothing", async (args, why) => {
    const p = await project();
    const before = new Set(p.disk.files.keys());
    const r = (await exportTool(args as Any, p.ctx)) as Any;
    expect(r.ok).toBe(false);
    expect(String(r.error)).toMatch(why);
    await whenExportsSettle();
    expect(listExportOutcomes()).toEqual([]);
    expect([...p.disk.files.keys()].filter((k) => !before.has(k))).toEqual([]);
    expect([...p.disk.dirs].filter((d) => d.startsWith(DL) || d.startsWith("D:"))).toEqual([]);
  });

  it("caps one call at 50 files", async () => {
    const p = await project();
    const refs = Array.from({ length: 51 }, (_, i) => `media_${i}`);
    const r = (await exportTool({ media_refs: refs }, p.ctx)) as Any;
    expect(r.ok).toBe(false);
    expect(String(r.error)).toMatch(/at most 50/);
  });

  it("delivers a repeated item once", async () => {
    const p = await project();
    const r = (await exportTool({ media_refs: ["media_aaa", " media_aaa "] }, p.ctx)) as Any;
    expect(r.ok, r.error).toBe(true);
    await whenExportsSettle();
    expect(p.disk.under(DL)).toEqual({ "Tape 14.mp4": "bytes of Tape 14.mp4" });
  });

  it("reads a blank output_path as no output_path", async () => {
    const p = await project();
    const r = (await exportTool({ media_refs: ["media_aaa"], output_path: "  " }, p.ctx)) as Any;
    expect(r.ok, r.error).toBe(true);
  });

  it("says a library file is offline rather than unknown when its file is gone", async () => {
    const p = await project();
    await p.disk.remove(`${DIR}/library/media_ccc.wav`);
    const r = (await exportTool({ media_refs: ["media_ccc"] }, p.ctx)) as Any;
    expect(r.ok).toBe(false);
    expect(String(r.error)).toMatch(/media_ccc is offline/);
  });

  // Media still being made, or that failed, is said the way every tool says it: for what the caller
  // wanted to do with it (deliver it), with when to come back, and with who will or will not tell it.
  it("says media being made cannot be delivered yet, and why a failed one never can", async () => {
    const p = await project();
    const app = (await exportTool({ media_refs: ["media_gen"] }, p.ctx)) as Any;
    expect(app).toEqual({
      ok: false,
      error:
        "'media_gen' is still being generated, so there is nothing to deliver yet. The ref is correct; you will be told when it lands. Don't re-generate it and don't guess a file path.",
    });
    const mcp = (await exportTool(
      { media_refs: ["media_gen"] },
      { ...p.ctx, surface: "mcp" },
    )) as Any;
    expect(mcp).toMatchObject({ ok: false, pending: true, status: "generating" });
    expect(String(mcp.error)).toMatch(
      /nothing to deliver yet.*nothing will tell you when it lands/s,
    );
    expect(mcp.retry_after_s).toBeGreaterThanOrEqual(10);
    const bad = (await exportTool({ media_refs: ["media_bad"] }, p.ctx)) as Any;
    expect(bad).toEqual({
      ok: false,
      error:
        "'media_bad' failed to generate, so there is no file to deliver. Generate it again or use different media — do not retry this ref.",
    });
  });

  it("delivers a project file the library never catalogued, under its own name", async () => {
    const p = await project();
    await p.disk.writeTextFile(`${DIR}/library/loose.mp4`, "loose bytes");
    const r = (await exportTool({ media_refs: ["library/loose.mp4"] }, p.ctx)) as Any;
    expect(r.ok, r.error).toBe(true);
    await whenExportsSettle();
    expect(p.disk.under(DL)).toEqual({ "loose.mp4": "loose bytes" });
  });

  it("numbers a second call's file past the one the first holds while it is still going", async () => {
    const p = await project();
    let release!: () => void;
    p.disk.gates.set(`${DIR}/library/media_aaa.mp4`, new Promise<void>((r) => (release = r)));
    const first = (await exportTool(
      { media_refs: ["media_aaa"], output_dir: "VHS clips" },
      p.ctx,
    )) as Any;
    expect(first.ok).toBe(true);
    const again = (await exportTool(
      { media_refs: ["media_aaa"], output_dir: "VHS clips" },
      p.ctx,
    )) as Any;
    expect(again.ok, again.error).toBe(true);
    expect(again.exports[0].saved_to).toBe("Tape 14 2.mp4");
    release();
    await whenExportsSettle();
    expect(p.disk.under(`${DL}/VHS clips`)).toEqual({
      "Tape 14.mp4": "bytes of Tape 14.mp4",
      "Tape 14 2.mp4": "bytes of Tape 14.mp4",
    });
  });
  it("reports a copy under the account that asked for it, even when another is signed in as it ends", async () => {
    const person = (id: string) => ({
      user_id: id,
      email: "",
      display_name: "",
      image_url: "",
      metered: true,
    });
    const p = await project();
    useAuth.setState({ profile: person("user_alice") });
    let release!: () => void;
    p.disk.gates.set(`${DIR}/library/media_aaa.mp4`, new Promise<void>((r) => (release = r)));
    const r = (await exportTool({ media_refs: ["media_aaa"] }, p.ctx)) as Any;
    expect(r.ok, r.error).toBe(true);
    useAuth.setState({ profile: person("user_bob") }); // the copy is still going when bob signs in
    release();
    await whenExportsSettle();
    await whenExportTelemetrySettles();
    expect(exportBeacon.mock.calls.at(-1)?.[0]).toMatchObject({
      operation: "copy",
      status: "done",
      owner: "user_alice",
    });
  });
});

// An export waits before it starts (for its project, for the person's answer, for its plan), and another account can sign in meanwhile
// (art-daddy/backlog#224). It stays the export of whoever asked for it.
describe("an export asked for before another account signed in", () => {
  const bSignsIn = async () => {
    await signInAs("user_b");
    useAuth.setState({
      status: "unlocked",
      profile: { user_id: "user_b", email: "", display_name: "", image_url: "", metered: true },
    });
  };
  /** Every report sent of an export: how it ended, and whose it is said to be. */
  const reports = () => exportBeacon.mock.calls.map(([report]) => [report.status, report.owner]);
  afterEach(() => gate.reset());

  it.each([
    ["a library file", (_: Setup) => ({ media_refs: ["media_aaa"] })],
    ["a timeline clip", (p: Setup) => ({ clip_ids: [p.clips.a] })],
  ])(
    "is reported and told to the chat as theirs, and nothing is asked about the other account's plan: %s",
    async (_, args) => {
      const server = vi.fn(async (_url: string) => new Response("{}", { status: 200 }));
      vi.stubGlobal("fetch", server);
      const p = await project({ origin: true });
      await signInAs("user_a");
      const work = workNow();
      await bSignsIn();
      const r = (await exportTool(args(p), { ...p.ctx, work })) as Any;
      expect(r.ok, r.error).toBe(true);
      await whenExportsSettle();
      await whenExportTelemetrySettles();
      expect(reports()).toEqual([["done", "user_a"]]);
      expect(pendingJobNotes(DIR).map((note) => [note.status, note.work?.account])).toEqual([
        ["done", "user_a"],
      ]);
      expect(server.mock.calls.filter(([url]) => url.includes("/exports/policy"))).toEqual([]);
    },
  );

  it("is reported as theirs when it is refused", async () => {
    const p = await project();
    await signInAs("user_a");
    const labels = agentEventContext();
    const registry = new ClientToolRegistry();
    registry.register("export", async (input) => {
      await bSignsIn();
      return exportTool(input, p.ctx);
    });
    const args = { media_refs: ["not-in-the-library"] };
    const trace = createToolTrace("export", args, labels, "call_refused");
    expect(((await registry.run("export", args, trace.context, trace)) as Any).ok).toBe(false);
    await whenExportTelemetrySettles();
    expect(reports()).toEqual([["blocked", "user_a"]]);
  });
});

describe("one export call wakes the agent once", () => {
  it("after its LAST file lands, even when that is the first one asked for", async () => {
    const p = await project({ origin: true });
    let release!: () => void;
    p.disk.gates.set(`${DIR}/library/media_bbb.mov`, new Promise<void>((r) => (release = r)));
    const r = (await exportTool(
      { media_refs: ["media_bbb"], clip_ids: [p.clips.a] },
      p.ctx,
    )) as Any;
    expect(r.ok, r.error).toBe(true);
    // A copy never waits behind a render: the clip renders while the first file is still copying.
    await vi.waitFor(() =>
      expect(listExportOutcomes().filter((x) => x.state === "done")).toHaveLength(1),
    );
    expect(pendingJobNotes(DIR), "no wake while a file is still on its way").toEqual([]);
    release();
    await whenExportsSettle();
    expect(pendingJobNotes(DIR).map((n) => [n.label, n.status])).toEqual([
      ["the export 02 a.mp4", "done"],
      ["the export 01 Tape 16.mov", "done"],
    ]);
  });

  it("reports a failed copy in that one wake and leaves no partial file", async () => {
    const p = await project({ origin: true });
    p.disk.failCopy.add(`${DIR}/library/media_aaa.mp4`);
    const r = (await exportTool(
      { media_refs: ["media_bbb", "media_aaa"], output_dir: "out" },
      p.ctx,
    )) as Any;
    expect(r.ok, r.error).toBe(true);
    await whenExportsSettle();
    expect(p.disk.under(`${DL}/out`)).toEqual({ "01 Tape 16.mov": "bytes of Tape 16.MOV" });
    const notes = pendingJobNotes(DIR);
    expect(notes.map((n) => n.status).sort()).toEqual(["done", "failed"]);
    expect(String(notes.find((n) => n.status === "failed")?.error)).toMatch(/No space left/);
  });

  it("a cancelled file neither holds the others' wake nor appears in it", async () => {
    const p = await project({ origin: true });
    let release!: () => void;
    p.disk.gates.set(`${DIR}/library/media_aaa.mp4`, new Promise<void>((r) => (release = r)));
    const r = (await exportTool(
      { media_refs: ["media_bbb", "media_aaa", "media_ccc"], output_dir: "out" },
      p.ctx,
    )) as Any;
    expect(r.ok, r.error).toBe(true);
    expect(cancelExport(r.exports[1].job_id)).toBe(true);
    release();
    await whenExportsSettle();
    expect(Object.keys(p.disk.under(`${DL}/out`)).sort()).toEqual([
      "01 Tape 16.mov",
      "03 narration.wav",
    ]);
    expect(pendingJobNotes(DIR).map((n) => n.status)).toEqual(["done", "done"]);
  });
});

// Save to (Phase 3, S3b): when the person answers the question about the room for the file by choosing
// another folder, the request ends as a move and the tool starts it again at that folder. The loop is the
// one place that does it, for the Export menu, the chat, an outside assistant and a Try again alike.
describe("starting again where the person chose (Save to)", () => {
  const move = (folder: string, story?: ExportStory) => new ExportMoveRequest(folder, story);

  it("runs the attempt once, and returns its result, when nothing moves", async () => {
    const attempt = vi.fn(async () => ({ ok: true, saved_to: "a.mp4" }));
    expect(await runWithMoves(attempt)).toEqual({ ok: true, saved_to: "a.mp4" });
    expect(attempt).toHaveBeenCalledTimes(1);
    expect(attempt).toHaveBeenCalledWith(undefined);
  });

  it("runs it again at the folder the person chose, then again at the next one they choose", async () => {
    const seen: Array<string | undefined> = [];
    const result = await runWithMoves(async (placed) => {
      seen.push(placed?.dir);
      if (seen.length === 1) throw move("E:/One");
      if (seen.length === 2) throw move("F:/Two");
      return { ok: true };
    });
    expect(result).toEqual({ ok: true });
    expect(seen).toEqual([undefined, "E:/One", "F:/Two"]);
  });

  it("starts at a folder it was given, as a Try again from the card does", async () => {
    const seen: Array<string | undefined> = [];
    await runWithMoves(
      async (placed) => {
        seen.push(placed?.dir);
        return { ok: true };
      },
      { dir: "G:/Chosen" },
    );
    expect(seen).toEqual(["G:/Chosen"]);
  });

  it("hands the story of the request that moved to the next one, so the report tells the whole of it", async () => {
    const story = new ExportStory();
    story.trace.record("requested", "chat");
    const stories: Array<ExportStory | undefined> = [];
    await runWithMoves(async (placed) => {
      stories.push(placed?.story);
      if (stories.length === 1) throw move("E:/One", story);
      return { ok: true };
    });
    expect(stories).toEqual([undefined, story]);
  });

  it("stops after too many moves with a plain refusal, and does not loop", async () => {
    const attempt = vi.fn(async (): Promise<Record<string, unknown>> => {
      throw move("E:/Again");
    });
    const refusal = await runWithMoves(attempt).catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(ExportRequestError);
    expect((refusal as ExportRequestError).status).toBe("blocked");
    expect(String((refusal as Error).message)).toMatch(/folder/i);
    expect(attempt.mock.calls.length).toBe(MAX_EXPORT_MOVES + 1);
  });

  it("lets every other error through untouched, whichever attempt it comes from", async () => {
    const boom = new Error("boom");
    await expect(
      runWithMoves(async () => {
        throw boom;
      }),
    ).rejects.toBe(boom);
    const declined = new ExportRequestError("no", [], "declined");
    let calls = 0;
    await expect(
      runWithMoves(async () => {
        if (calls++ === 0) throw move("E:/One");
        throw declined;
      }),
    ).rejects.toBe(declined);
  });

  it("hands what the person already said Start anyway to on to the attempt that starts at the folder", async () => {
    const seen: Array<readonly string[] | undefined> = [];
    await runWithMoves(async (placed) => {
      seen.push(placed?.waived);
      if (seen.length === 1)
        throw new ExportMoveRequest("E:/One", undefined, undefined, ["working_space"]);
      return { ok: true };
    });
    expect(seen).toEqual([undefined, ["working_space"]]);
  });

  it("carries the story of the request that moved into the report of the export that starts at the folder", async () => {
    const p = await project({ origin: true });
    const story = new ExportStory();
    story.trace.record("requested", "chat");
    story.trace.record("dialog_shown", "b2", 26, 9);
    story.trace.record("dialog_choice", "browse", 4, 1);
    exportBeacon.mockClear();
    const r = (await exportTool({}, p.ctx, undefined, { dir: "E:/Elsewhere", story })) as Any;
    expect(r.ok, r.error).toBe(true);
    await whenExportsSettle();
    await whenExportTelemetrySettles();
    const report = exportBeacon.mock.calls.at(-1)![0] as Any;
    const words = report.trace.map((e: Any) => (e.v ? `${e.e}:${e.v}` : e.e));
    expect(words.slice(0, 3)).toEqual([
      "requested:chat",
      "dialog_shown:b2",
      "dialog_choice:browse",
    ]);
    expect(words.at(-1)).toBe("outcome:done");
    // One request, told once: starting again at the folder is not a second request.
    expect(words.filter((word: string) => word.startsWith("requested"))).toEqual([
      "requested:chat",
    ]);
    // the person's folder is theirs: it is in no report
    expect(JSON.stringify(report)).not.toMatch(/Elsewhere|E:/);
  });

  it("tells a second try that was also moved once: one request, one retry, however many folders it was sent to", async () => {
    const p = await project({ origin: true });
    const story = new ExportStory();
    story.trace.record("requested", "chat");
    story.trace.record("retry", "browse", 0, 0);
    story.trace.record("dialog_shown", "b2", 26, 9);
    story.trace.record("dialog_choice", "browse", 4, 1);
    exportBeacon.mockClear();
    const r = (await exportTool(
      {},
      p.ctx,
      { from: 0, minRung: 0 },
      { dir: "E:/Elsewhere", story },
    )) as Any;
    expect(r.ok, r.error).toBe(true);
    await whenExportsSettle();
    await whenExportTelemetrySettles();
    const report = exportBeacon.mock.calls.at(-1)![0] as Any;
    const words = report.trace.map((e: Any) => (e.v ? `${e.e}:${e.v}` : e.e));
    expect(words.filter((word: string) => word.startsWith("requested"))).toEqual([
      "requested:chat",
    ]);
    expect(words.filter((word: string) => word.startsWith("retry"))).toEqual(["retry:browse"]);
  });
});

// An assistant is told what the chat card shows of how long an export will take: a time worked out from this PC's own earlier exports, in the card's words, and
// nothing for a guess from the size of the export (said aloud, a guess reads as a promise). Every way an assistant can start an export and ask after it is walked
// here, through the real tool and the real queue: the reply it gets, and the export list it reads while the files are still being made. The build's state is the shipped one.
describe("what an assistant is told of how long an export will take", () => {
  const DOORS = ["menu", "chat", "mcp"] as const;
  type Door = (typeof DOORS)[number];
  const asked = (p: Setup, door: Door) =>
    door === "chat"
      ? { ...p.ctx, origin: AGENT }
      : door === "mcp"
        ? { ...p.ctx, surface: "mcp" }
        : p.ctx;
  // The words of a guess, and any field that carries one.
  const GUESS_WORDS = /Expected|rough guess|nothing like this/i;

  beforeEach(() => {
    __setHeldOffByBuild(true);
    useExportJob.setState({ calibrations: [] });
  });
  afterEach(() => {
    __setHeldOffByBuild(null);
    useExportJob.setState({ calibrations: [] });
  });

  /** What the assistant is handed when it asks: the reply, and the export list read at once, while the files are still being made (the encodes and the copies are held). */
  async function ask(p: Setup, door: Door, args: Record<string, unknown>) {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    p.hold.gate = gate;
    for (const file of ["media_aaa.mp4", "media_bbb.mov"])
      p.disk.gates.set(`${DIR}/library/${file}`, gate);
    const reply = (await exportTool(args, asked(p, door) as Any)) as Any;
    expect(reply.ok, reply.error).toBe(true);
    const rows = (((await manageExportsTool({ action: "list" })) as Any).exports ?? []) as Any[];
    // The export's own record, for each file of this call.
    const ids: string[] = Array.isArray(reply.exports)
      ? reply.exports.map((e: Any) => e.job_id)
      : [reply.job_id];
    const records = ids.map((id) => listExportRecords().find((r) => r.job_id === id)!);
    release();
    await whenExportsSettle();
    return { reply, rows: rows.filter((row) => ids.includes(row.job_id)), records };
  }

  /** The expectation of the files that render (a library file is copied and has none), as the queue holds it. */
  const expectedOf = (records: Array<{ expected?: Expectation }>) =>
    totalExpectation(records.filter((r) => r.expected).map((r) => r.expected));

  const everyRowOpen = (rows: Any[]) =>
    rows.every((row) => row.state === "running" || row.state === "queued");

  describe.each(DOORS)("asked by %s", (door) => {
    const GUESSED = [
      { name: "the whole timeline", renders: true, args: () => ({ output_dir: "whole" }) },
      {
        name: "one clip",
        renders: true,
        args: (p: Setup) => ({ clip_ids: [p.clips.a], output_dir: "one" }),
      },
      {
        name: "two clips",
        renders: true,
        args: (p: Setup) => ({ clip_ids: [p.clips.a, p.clips.b], output_dir: "two" }),
      },
      {
        name: "a clip and a library file",
        renders: true,
        args: (p: Setup) => ({
          media_refs: ["media_aaa"],
          clip_ids: [p.clips.a],
          output_dir: "both",
        }),
      },
      {
        name: "library files only",
        renders: false,
        args: () => ({ media_refs: ["media_aaa", "media_bbb"], output_dir: "files" }),
      },
    ];

    describe("a guess", () => {
      it.each(GUESSED)("is told nowhere: $name", async ({ renders, args }) => {
        const p = await project();
        const { reply, rows, records } = await ask(p, door, args(p));
        expect(rows.length).toBeGreaterThan(0);
        expect(everyRowOpen(rows), "the list is read while the files are being made").toBe(true);
        // The premise: whatever renders was admitted with an expectation, and it is a guess. It is what the assistant is handed that leaves it out.
        expect(records.some((r) => r.expected !== undefined)).toBe(renders);
        for (const record of records)
          if (record.expected) expect(record.expected.guessed).toBe(true);
        expect(JSON.stringify(reply)).not.toMatch(GUESS_WORDS);
        for (const row of rows) {
          expect(Object.keys(row).filter((key) => key.startsWith("expected"))).toEqual([]);
          expect(JSON.stringify(row)).not.toMatch(GUESS_WORDS);
        }
        // What else the reply says is still said.
        expect(String(reply.note)).toMatch(/Saving|Downloads/);
      });
    });

    describe("a time from this PC's own earlier exports", () => {
      const MEASURED = [
        {
          name: "the whole timeline",
          scope: "file" as const,
          earlier: () => ({}),
          args: () => ({ output_dir: "whole" }),
        },
        {
          name: "one clip",
          scope: "all" as const,
          earlier: (p: Setup) => ({ clip_ids: [p.clips.a] }),
          args: (p: Setup) => ({ clip_ids: [p.clips.a], output_dir: "one" }),
        },
        {
          name: "two clips",
          scope: "all" as const,
          earlier: (p: Setup) => ({ clip_ids: [p.clips.a, p.clips.b] }),
          args: (p: Setup) => ({ clip_ids: [p.clips.a, p.clips.b], output_dir: "two" }),
        },
        {
          name: "a clip and a library file",
          scope: "all" as const,
          earlier: (p: Setup) => ({ clip_ids: [p.clips.a] }),
          args: (p: Setup) => ({
            media_refs: ["media_aaa"],
            clip_ids: [p.clips.a],
            output_dir: "both",
          }),
        },
      ];

      it.each(MEASURED)("is told as the card says it: $name", async ({ scope, earlier, args }) => {
        const p = await project();
        await exportedBefore(p, earlier(p));
        const { reply, rows, records } = await ask(p, door, args(p));
        expect(everyRowOpen(rows), "the list is read while the files are being made").toBe(true);
        // The premise: what renders was admitted with an expectation from the earlier export, and it is not a guess.
        const rendered = records.filter((r) => r.expected !== undefined);
        expect(rendered.length).toBeGreaterThan(0);
        for (const record of rendered) expect(record.expected).toMatchObject({ guessed: false });
        // The reply says the card's sentence, once: a file's own time and size for the whole timeline, the time of all of them for several files.
        const sentence = describeExpected(
          scope === "file" ? rendered[0].expected : expectedOf(records),
          scope,
        );
        expect(sentence).toMatch(/^Expected: .+, from earlier exports on this PC\.$/);
        expect(String(reply.note)).toContain(sentence);
        expect(String(reply.note).split("Expected:")).toHaveLength(2);
        expect(JSON.stringify(reply)).not.toMatch(/rough guess|nothing like this/i);
        // The list gives each rendered file's number, without a flag that would call it a guess, and none for a copy.
        for (const row of rows) {
          const record = records.find((r) => r.job_id === row.job_id)!;
          if (record.expected) {
            expect(row.expected_s).toBe(Math.round(record.expected.seconds));
            expect(row).not.toHaveProperty("expected_guessed");
          } else expect(Object.keys(row).filter((key) => key.startsWith("expected"))).toEqual([]);
        }
      });

      it("is told nothing of a batch with one part measured and one a guess, and the list keeps the measured part's own time", async () => {
        const p = await project();
        // A title over the second clip makes it a picture this PC has measured nothing like: two layers where the first clip has one.
        const title = (await addTextClipsTool(
          { entries: [{ content: "Title", timeline_in: 90, timeline_out: 240 }] },
          p.ctx,
        )) as Any;
        expect(title.ok, title.error).toBe(true);
        await exportedBefore(p, { clip_ids: [p.clips.a] });
        const { reply, rows, records } = await ask(p, door, {
          clip_ids: [p.clips.a, p.clips.b],
          output_dir: "pair",
        });
        // The premise: one part is measured and the other is a guess, so the total of the two is a guess.
        expect(records.map((r) => r.expected?.guessed)).toEqual([false, true]);
        expect(expectedOf(records)).toMatchObject({ guessed: true });
        expect(JSON.stringify(reply)).not.toMatch(GUESS_WORDS);
        const [first, second] = records.map((r) => rows.find((row) => row.job_id === r.job_id)!);
        expect(first.expected_s).toBe(Math.round(records[0].expected!.seconds));
        expect(first).not.toHaveProperty("expected_guessed");
        expect(Object.keys(second).filter((key) => key.startsWith("expected"))).toEqual([]);
      });
    });
  });
});
