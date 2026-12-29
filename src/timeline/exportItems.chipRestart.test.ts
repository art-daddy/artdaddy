// Separate files (`export` with `clip_ids`) on a graphics chip, when the chip fails one of them: that clip, and only that clip,
// is started again on the processor and delivered, as the whole timeline's export is. Review 187 (B1): a call's clips had no
// way to start again at all, so on a Mac, where the chip is now chosen for them, a clip the chip failed was simply lost. These
// drive the real export tool and the real queue against FakeJobs, which plays the app process; the chip lookup is the test's.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { setClerkTokenProvider } from "../api/auth";
import { __setExportFlag } from "../api/exportFlags";
import { __testing as gate, workNow, type Work } from "../api/sessionGate";
import { useAuth } from "../store/auth";
import { useExportJob } from "../store/exportJob";
import { __resetJobNotes, pendingJobNotes } from "../store/jobNotes";
import { encoderEnd, Fs, flush, SILENT_CRASH, type Any } from "../test/chipExportKit";
import { FakeJobs } from "../test/fakeJobs";
import { signInAs } from "../test/signInKit";
import { registerTestDocument, resetTestDocuments } from "../test/timelineKit";
import { agentToolContext } from "../tools/agentStore";
import type { CommandResult, CommandRunner } from "../tools/command";
import type { ClientToolContext } from "../tools/context";
import { __resetProjectJobs } from "../tools/genJobs";
import { __resetJobSupervisor, __setJobSupervisor } from "../tools/jobSupervisor";
import { ProjectStoreAccess } from "../tools/store";
import { findChip, markChipSuspect, type ChipVerdict } from "./chipTest";
import { ensureTimeline } from "./engine";
import { exportTool } from "./exportItems";
import {
  __resetExportQueue,
  cancelExport,
  isDestinationReserved,
  listExportRecords,
  listExports,
  localDeliveryPort,
  restartDecisions,
  retryExport,
  whenExportsSettle,
} from "./exportQueue";
import { savedBesideNote } from "./exportWords";
import { addClipsTool } from "./placement";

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

const DIR = "C:/proj";
const SCENES = "C:/Users/test/Downloads/scenes";
const AGENT = { chatSessionId: "t1", branchId: 0, executionId: 1 };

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

const codecOf = (spec: { args: string[] }): string => spec.args[spec.args.lastIndexOf("-c:v") + 1];
const clipOf = (spec: { meta: Record<string, unknown> }): string =>
  String(spec.meta.filename ?? "");

/** A project of three timeline clips on a fake disk, the app process played by FakeJobs, and the export tool in front of it,
 *  asked by the in-app chat (whose call is woken once when its files settle). */
async function threeClips() {
  const fs = new Fs();
  const store = new ProjectStoreAccess(DIR, fs);
  registerTestDocument(DIR);
  await ensureTimeline(store);
  let jobs: FakeJobs | undefined;
  const runner: CommandRunner = {
    run: async (program, args): Promise<CommandResult> => {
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
  const placed = (await addClipsTool(
    {
      entries: [
        { media_ref: "a.mp4", timeline_in: 0, timeline_out: 4 },
        { media_ref: "b.mp4", timeline_in: 4, timeline_out: 8 },
        { media_ref: "c.mp4", timeline_in: 8, timeline_out: 12 },
      ],
    },
    { store, runner },
  )) as Any;
  // Each video clip comes with its linked sound clip: the call names the three video clips.
  const [a, b, c] = (placed.created as Any[])
    .filter((clip) => clip.kind === "video")
    .map((clip) => String(clip.clip_id));
  jobs = new FakeJobs();
  jobs.delivery = localDeliveryPort(store);
  // The process writes its file where it was told, and says which job it was: which attempt delivered a file is read off it.
  jobs.onStart = (spec) =>
    fs.writeTextFile(String(spec.meta.stagePath), `a video from ${spec.id} (${codecOf(spec)})`);
  __setJobSupervisor(jobs);
  const base: ClientToolContext = { store, runner, origin: AGENT };
  const exportClips = async (clipIds: string[], work?: Work) =>
    (await exportTool(
      { clip_ids: clipIds, output_dir: "scenes" },
      agentToolContext({ ...base, work }, new AbortController().signal, AGENT),
    )) as Any;
  /** What is in the folder now, by name. */
  const folder = (): Record<string, string> =>
    Object.fromEntries(
      [...fs.files.entries()]
        .filter(([key]) => key.startsWith(`${SCENES}/`))
        .map(([key, value]) => [key.slice(SCENES.length + 1), String(value)]),
    );
  /** The project as another page opens it: its own store over the same disk. */
  const nextPage = () => ({ store: new ProjectStoreAccess(DIR, fs), runner });
  return { fs, store, jobs, clips: { a, b, c }, exportClips, folder, nextPage };
}

/** The job of the file named `filename` that is running now (FakeJobs runs one at a time, in order). */
const running = (jobs: FakeJobs, filename: string) => {
  const id = jobs.started.at(-1)!;
  const spec = jobs.submitted.find((submitted) => submitted.id === id)!;
  expect(
    clipOf(spec),
    `the job running now, of ${JSON.stringify(jobs.submitted.map((s) => [s.id, clipOf(s)]))} started ${JSON.stringify(jobs.started)}`,
  ).toBe(filename);
  return spec;
};

beforeEach(() => {
  reported.length = 0;
  useAuth.setState({ profile: null });
  useExportJob.setState({ calibrations: [] });
  vi.mocked(findChip).mockReset();
  vi.mocked(findChip).mockResolvedValue({ chip: appleChip(), events: [] });
  vi.mocked(markChipSuspect).mockReset();
});
afterEach(async () => {
  for (const open of listExports()) cancelExport(open.job_id, "app");
  await Promise.race([whenExportsSettle(), new Promise((resolve) => setTimeout(resolve, 4_000))]);
  await resetTestDocuments();
  __resetExportQueue();
  __resetProjectJobs();
  __resetJobSupervisor();
  __resetJobNotes();
  useExportJob.setState({ calibrations: [] });
  __setExportFlag("chip_restart", true);
});

const until = (check: () => void) => vi.waitFor(check, { timeout: 5_000, interval: 20 });

describe("separate clips on a Mac's chip, when the chip fails some of them", () => {
  it("starts each failed clip again by itself on the processor, and the call ends with every file once, nothing partial, one wake", async () => {
    const t = await threeClips();
    const call = await t.exportClips([t.clips.a, t.clips.b, t.clips.c]);
    expect(call.ok, call.error).toBe(true);
    await flush();
    // Every clip was planned on the chip before any of them ran: the chip is the choice for all three.
    expect(t.jobs.submitted.map(codecOf)).toEqual([
      "h264_videotoolbox",
      "h264_videotoolbox",
      "h264_videotoolbox",
    ]);
    const asked = (call.exports as Any[]).map((file) => file.job_id as string);
    expect((call.exports as Any[]).map((file) => file.saved_to)).toEqual([
      "01 a.mp4",
      "02 b.mp4",
      "03 c.mp4",
    ]);

    // The first clip: VideoToolbox cannot start (the Mac's encoder is busy, or there is none) after the clip was admitted.
    running(t.jobs, "01 a.mp4");
    t.jobs.exit(asked[0], -1, NO_SESSION);
    // The second clip, planned on the chip before the first failed: its encoder dies printing nothing.
    await until(() => running(t.jobs, "02 b.mp4"));
    t.jobs.stdout(asked[1], "frame=30\nprogress=continue\n");
    await flush(5);
    t.jobs.exit(asked[1], -1, SILENT_CRASH["file-sequence-v1"]);
    // The third clip finishes on the chip.
    await until(() => running(t.jobs, "03 c.mp4"));
    t.jobs.exit(asked[2], 0);

    // Each failed clip was started again by itself, once, on the processor: the clip and nothing else.
    await until(() => expect(t.jobs.submitted).toHaveLength(5));
    await flush(40);
    expect(t.jobs.submitted, "one successor for each failed clip, no other job").toHaveLength(5);
    const again = t.jobs.submitted.slice(3);
    expect(again.map(clipOf).sort()).toEqual(["01 a.mp4", "02 b.mp4"]);
    for (const spec of again) expect(codecOf(spec), clipOf(spec)).toBe("libx264");
    expect(restartDecisions().map((d) => d.record)).toEqual(["eligible", "eligible"]);
    expect(markChipSuspect).toHaveBeenCalled();
    expect(vi.mocked(markChipSuspect).mock.calls[0][0]).toEqual(appleChip().adapter);
    expect(pendingJobNotes(DIR), "no wake while a file is still on its way").toEqual([]);
    for (const spec of again) {
      await until(() => expect(t.jobs.started).toContain(spec.id));
      t.jobs.exit(spec.id, 0);
    }
    await whenExportsSettle();

    // Every file once, under the name the call gave it, made by the attempt that delivered it; no partial file and no second name.
    const files = t.folder();
    expect(Object.keys(files).sort()).toEqual(["01 a.mp4", "02 b.mp4", "03 c.mp4"]);
    const byName = Object.fromEntries(again.map((spec) => [clipOf(spec), spec.id]));
    expect(files["01 a.mp4"]).toBe(`a video from ${byName["01 a.mp4"]} (libx264)`);
    expect(files["02 b.mp4"]).toBe(`a video from ${byName["02 b.mp4"]} (libx264)`);
    expect(files["03 c.mp4"]).toBe(`a video from ${asked[2]} (h264_videotoolbox)`);
    for (const name of Object.keys(files))
      expect(isDestinationReserved(`${SCENES}/${name}`)).toBe(false);
    expect(listExportRecords().map((r) => r.state)).toEqual(["done", "done", "done"]);
    // The call is woken once, for its three files, each by the id the call was given.
    const notes = pendingJobNotes(DIR);
    expect(notes.map((n) => [n.id, n.status])).toEqual(
      expect.arrayContaining([
        [asked[0], "done"],
        [asked[1], "done"],
        [asked[2], "done"],
      ]),
    );
    expect(notes).toHaveLength(3);
    expect(
      notes.filter((n) => /restarted once on the processor/.test(String(n.detail))),
    ).toHaveLength(2);
  });

  it("with the app's own restart switched off, offers Try again on the failed clip, which starts that clip alone on the processor", async () => {
    __setExportFlag("chip_restart", false);
    const t = await threeClips();
    const call = await t.exportClips([t.clips.a, t.clips.b, t.clips.c]);
    expect(call.ok, call.error).toBe(true);
    await flush();
    const asked = (call.exports as Any[]).map((file) => file.job_id as string);
    t.jobs.exit(asked[0], 0);
    await until(() => running(t.jobs, "02 b.mp4"));
    t.jobs.exit(asked[1], -1, NO_SESSION);
    await until(() => running(t.jobs, "03 c.mp4"));
    t.jobs.exit(asked[2], 0);
    await whenExportsSettle();
    expect(t.jobs.submitted, "nothing started by itself").toHaveLength(3);
    const failed = listExportRecords().find((r) => r.job_id === asked[1])!;
    expect(failed).toMatchObject({ state: "failed", canRetry: true, chipFailed: true });
    expect(markChipSuspect).toHaveBeenCalledTimes(1);

    // The person's click: the second clip alone, on the processor, to the name the call gave it.
    await retryExport(asked[1], t.store);
    await until(() => expect(t.jobs.submitted).toHaveLength(4));
    const again = t.jobs.submitted[3];
    expect(clipOf(again)).toBe("02 b.mp4");
    expect(codecOf(again)).toBe("libx264");
    await until(() => expect(t.jobs.started).toContain(again.id));
    t.jobs.exit(again.id, 0);
    await whenExportsSettle();
    expect(Object.keys(t.folder()).sort()).toEqual(["01 a.mp4", "02 b.mp4", "03 c.mp4"]);
    expect(t.folder()["02 b.mp4"]).toBe(`a video from ${again.id} (libx264)`);
    expect(t.jobs.submitted, "no other clip was exported again").toHaveLength(4);
  });

  // Another account can sign in while the export of the one before it still runs (art-daddy/backlog#224).
  describe("after another account signed in", () => {
    const signsIn = async (account: string) => {
      await signInAs(account);
      useAuth.setState({
        status: "unlocked",
        profile: { user_id: account, email: "", display_name: "", image_url: "", metered: true },
      });
    };
    beforeEach(() => {
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => new Response("{}", { status: 200 })),
      );
    });
    afterEach(() => {
      gate.reset();
      setClerkTokenProvider(null);
      vi.unstubAllGlobals();
    });
    /** user_a exports one clip, user_b signs in while it renders, and the chip fails it. */
    async function failsUnderB() {
      await signsIn("user_a");
      const t = await threeClips();
      const call = await t.exportClips([t.clips.a], workNow());
      expect(call.ok, call.error).toBe(true);
      await until(() => expect(t.jobs.started).toHaveLength(1));
      await signsIn("user_b");
      t.jobs.exit(t.jobs.started[0], -1, NO_SESSION);
      return t;
    }
    /** The second attempt delivers; whose each attempt was reported to be, and whose ending the chat is told. */
    async function secondDelivers(t: Awaited<ReturnType<typeof threeClips>>) {
      await until(() => expect(t.jobs.started).toHaveLength(2));
      t.jobs.exit(t.jobs.started[1], 0);
      await whenExportsSettle();
      return {
        reports: reported.map((report) => [report.status, report.owner]),
        told: pendingJobNotes(DIR).map((note) => [note.status, note.work?.account]),
      };
    }

    it("the app's own restart goes on for the account whose export failed", async () => {
      expect(await secondDelivers(await failsUnderB())).toEqual({
        reports: [
          ["failed", "user_a"],
          ["done", "user_a"],
        ],
        told: [["done", "user_a"]],
      });
    });

    it("Try again is an export of the one who presses it", async () => {
      __setExportFlag("chip_restart", false);
      const t = await failsUnderB();
      await whenExportsSettle();
      await retryExport(t.jobs.started[0], t.store);
      expect(await secondDelivers(t)).toEqual({
        reports: [
          ["failed", "user_a"],
          ["done", "user_b"],
        ],
        told: [
          ["failed", "user_a"],
          ["done", "user_b"],
        ],
      });
    });
  });

  it("keeps a failure the chip does not explain as it is: a full disk is not started again, and the call's one wake says so", async () => {
    const t = await threeClips();
    const call = await t.exportClips([t.clips.a, t.clips.b]);
    expect(call.ok, call.error).toBe(true);
    await flush();
    const asked = (call.exports as Any[]).map((file) => file.job_id as string);
    t.jobs.exit(
      asked[0],
      -1,
      encoderEnd("failed") + "native render failed: No space left on device\n",
    );
    await until(() => running(t.jobs, "02 b.mp4"));
    t.jobs.exit(asked[1], 0);
    await whenExportsSettle();
    expect(t.jobs.submitted).toHaveLength(2);
    expect(restartDecisions()).toEqual([]);
    expect(markChipSuspect).not.toHaveBeenCalled();
    const failed = listExportRecords().find((r) => r.job_id === asked[0])!;
    expect(failed).toMatchObject({ state: "failed", canRetry: true });
    expect(failed.chipFailed).toBeUndefined();
    expect(Object.keys(t.folder())).toEqual(["02 b.mp4"]);
    expect(pendingJobNotes(DIR).map((n) => [n.id, n.status])).toEqual(
      expect.arrayContaining([
        [asked[0], "failed"],
        [asked[1], "done"],
      ]),
    );
  });

  // art-daddy/backlog#1192: a clip saved somewhere else that had to take another name says why, as the whole timeline's does.
  it("says why a clip saved somewhere else has another name, when its own is taken there", async () => {
    const t = await threeClips();
    const call = await t.exportClips([t.clips.a]);
    expect(call.ok, call.error).toBe(true);
    await flush();
    const [first] = (call.exports as Any[]).map((file) => file.job_id as string);
    t.jobs.exit(
      first,
      -1,
      encoderEnd("failed") + "native render failed: No space left on device\n",
    );
    await whenExportsSettle();
    await t.fs.writeTextFile("E:/Elsewhere/a.mp4", "another film");
    await retryExport(first, t.store, { saveTo: "E:/Elsewhere" });
    await until(() => expect(t.jobs.started).toHaveLength(2));
    t.jobs.exit(t.jobs.started[1], 0);
    await whenExportsSettle();
    expect(listExportRecords()).toMatchObject([
      { state: "done", filename: "a 2.mp4", note: savedBesideNote("a.mp4", "a 2.mp4") },
    ]);
    expect(await t.fs.readTextFile("E:/Elsewhere/a.mp4")).toBe("another film");
  });

  it("tells the call once, with the failure, when the restart is refused because the project was edited in the meantime", async () => {
    const t = await threeClips();
    const call = await t.exportClips([t.clips.a, t.clips.b]);
    expect(call.ok, call.error).toBe(true);
    await flush();
    const asked = (call.exports as Any[]).map((file) => file.job_id as string);
    // The person edits while the first clip renders; the chip then fails it.
    await addClipsTool(
      { entries: [{ media_ref: "d.mp4", timeline_in: 12, timeline_out: 16 }] },
      t.nextPage(),
    );
    t.jobs.exit(asked[0], -1, NO_SESSION);
    await until(() => running(t.jobs, "02 b.mp4"));
    t.jobs.exit(asked[1], 0);
    await whenExportsSettle();
    await flush(40);
    expect(t.jobs.submitted, "the edited project is not exported by itself").toHaveLength(2);
    expect(restartDecisions().map((d) => d.record)).toEqual(["eligible", "edited"]);
    expect(listExportRecords().find((r) => r.job_id === asked[0])).toMatchObject({
      state: "failed",
      canRetry: true,
      chipFailed: true,
    });
    const notes = pendingJobNotes(DIR);
    expect(notes).toHaveLength(2);
    expect(notes.map((n) => [n.id, n.status])).toEqual(
      expect.arrayContaining([
        [asked[0], "failed"],
        [asked[1], "done"],
      ]),
    );
  });
});
