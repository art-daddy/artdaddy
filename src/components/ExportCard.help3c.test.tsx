// The slow banner and the failure advice on the chat card, driven through the real queue, the real live feed and the clock the card is redrawn by. What matters is what a person sees: the words of the
// copy pack, the buttons that are there and the ones that are not (Quick is held back: nothing here may name it), what Keep going does, and what a failed export says to lower.
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import ExportCard from "./ExportCard";
import ExportHelpBanner from "./ExportHelpBanner";
import { __resetExportFlags, __setExportFlag } from "../api/exportFlags";
import { askForAttention } from "../lib/attention";
import { __setExportConfirmationForTests } from "../lib/confirm";
import * as host from "../platform/host";
import { useEditor } from "../store/editor";
import { useExportJob } from "../store/exportJob";
import { __resetExportQuestions } from "../store/exportQuestionHost";
import { formatActivityMark } from "../timeline/exportActivity";
import { EXPORT_SPEED_REVISION } from "../timeline/exportOptions";
import { LONG_RUN_SECONDS } from "../timeline/exportTrace";
import { KEEP_GOING_LAST_NOTE } from "../timeline/routeWords";
import {
  __resetExportQueue,
  listExportRecords,
  offerExportRetry,
  submitExport,
  whenExportsSettle,
} from "../timeline/exportQueue";
import { FakeJobs } from "../test/fakeJobs";
import { ExportMemFs } from "../test/timelineKit";
import { ProjectStoreAccess } from "../tools/store";

vi.mock("../tools/genJobs", () => ({
  openProjectJobs: async () => ({
    begin: async () => `job-${Math.random().toString(36).slice(2, 8)}`,
    settle: async () => undefined,
  }),
}));
vi.mock("../store/jobNotes", () => ({ notifyJobSettled: () => undefined }));
vi.mock("../lib/attention", () => ({ askForAttention: vi.fn(async () => undefined) }));
vi.mock("../lib/pickFolder", () => ({ pickFolder: vi.fn(async () => null) }));

const GB = 1e9;
const NOW = 5_000_000;
const AGENT = { chatSessionId: "t1", branchId: 0, executionId: 1 };
const WORKLOAD = {
  width: 1920,
  height: 1080,
  fps: 30,
  durationSeconds: 120,
  visualClips: 6,
  captionClips: 1,
  audioClips: 1,
  peakVisualLayers: 2,
  peakMediaLayers: 2,
};
const DESCRIPTOR = {
  workload: WORKLOAD,
  output: { width: 1920, height: 1080, fps: 30 },
  quality: "medium",
  engine: "file-sequence-v1" as const,
  encoder: "x264-crf" as const,
  revision: EXPORT_SPEED_REVISION,
};
/** What this PC has measured of that export: 300 s, so the card says "about 5 min" and the banner holds the render to three times that. */
const MEASURED = {
  ...DESCRIPTOR,
  elapsedSeconds: 300,
  finalBytes: 48_000_000,
  memoryBytes: null,
  temporaryBytes: null,
};

let fs: ExportMemFs;
let store: ProjectStoreAccess;
const gates: Array<() => void> = [];

function gated() {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  gates.push(release);
  return { wait: () => gate, open: () => release() };
}

const metaOf = (over: Record<string, unknown> = {}) => ({
  duration_s: 120,
  width: 1920,
  height: 1080,
  fps: 30,
  quality: "medium",
  project_id: "",
  calibration: DESCRIPTOR,
  ...over,
});

function start(
  filename: string,
  run: (signal: AbortSignal) => Promise<unknown>,
  over: { described?: boolean; encoder?: "amd" } = {},
) {
  return submitExport({
    store,
    dependencies: [],
    destPath: `/out/${filename}`,
    stagePath: `/out/${filename}.partial`,
    filename,
    origin: AGENT,
    ...(over.described === false ? {} : { workload: WORKLOAD }),
    meta: metaOf(
      over.encoder
        ? {
            choice: {
              encoder: over.encoder,
              reason: "over_minute",
              tests: [],
              adapter: { maker: "amd" as const, device: "15bf", driver: "32.0.1" },
            },
          }
        : {},
    ),
    run: async (signal) => {
      await run(signal);
      await fs.writeTextFile(`/out/${filename}.partial`, `encoded ${filename}`);
      return {};
    },
  }).then(async (sub) => {
    if (sub.queue_position === 0)
      for (let turn = 0; turn < 50 && useExportJob.getState().live?.jobId !== sub.job_id; turn++)
        await Promise.resolve();
    return sub;
  });
}

const report = (over: Partial<Parameters<ReturnType<typeof useExportJob.getState>["update"]>[0]>) =>
  act(() => useExportJob.getState().update({ phase: "rendering", ...over }));
const liveId = () => useExportJob.getState().live!.jobId;
const toRendering = () => act(() => useExportJob.getState().setLiveStage(liveId(), "rendering"));
const banner = () => screen.queryByRole("group", { name: "slow export" });
const stopped = () => screen.queryByRole("group", { name: "export stopped moving" });
const status = () => screen.getByTestId("export-card-status").textContent ?? "";
const KEPT = "Keeping going. ArtDaddy will tell you again if it gets much slower.";

/** The render at second `t`, on course for `total` seconds in all: what ffmpeg's cumulative speed gives. */
const paced = (total: number, t: number) => ({
  fraction: t / total,
  etaSec: Math.max(0, total - t),
  frame: Math.max(1, t),
  speed: 1,
});
/** Play the watch's own rhythm from `from` to `to` seconds into the run: the render reports, five seconds pass, the queue's watch looks. */
function play(from: number, to: number, total: number | null) {
  for (let t = from + 5; t <= to; t += 5) {
    if (total !== null) report(paced(total, t));
    act(() => void vi.advanceTimersByTime(5000));
  }
}

beforeEach(() => {
  __resetExportQueue();
  __resetExportQuestions();
  __resetExportFlags();
  fs = new ExportMemFs();
  store = new ProjectStoreAccess("/proj", fs);
  useExportJob.getState().reset();
  useExportJob.setState({ live: null, finishing: {}, calibrations: [MEASURED] });
  useEditor.setState({ projectId: "p", store });
  __setExportConfirmationForTests(async () => "continue");
  vi.spyOn(host, "resolveExportResources").mockResolvedValue({
    total_memory_bytes: 16 * GB,
    available_memory_bytes: 12 * GB,
    scratch_free_bytes: 500 * GB,
    destination_free_bytes: 500 * GB,
    local_fast_candidate: false,
    budgets: { memoryBytes: 8 * GB, temporaryBytes: 18 * GB, executionSeconds: 28_800 },
  });
  vi.useFakeTimers({ now: NOW, toFake: ["Date", "setInterval", "clearInterval"] });
});
afterEach(async () => {
  cleanup();
  for (const release of gates.splice(0)) release();
  await whenExportsSettle();
  __resetExportQueue();
  __resetExportQuestions();
  __resetExportFlags();
  vi.useRealTimers();
  vi.restoreAllMocks();
  __setExportConfirmationForTests(null);
  useExportJob.setState({ calibrations: [] });
  useEditor.setState({ projectId: null, store: null });
});

describe("the slow banner on the card (B1)", () => {
  it("shows, 90 s in and 2 % done, in the copy pack's words, with Keep going and Cancel and no mention of Quick, and not before", async () => {
    const g = gated();
    await start("one.mp4", g.wait);
    render(<ExportCard />);
    toRendering();
    // a render on course for 1,170 s against the 300 s this PC measured for it
    play(0, 85, 1170);
    expect(banner()).toBeNull();
    expect(status()).toMatch(/Rendering and encoding · 7%/);
    play(85, 90, 1170);
    const shown = banner();
    expect(shown).not.toBeNull();
    expect(
      within(shown!).getByText("This PC is slower than expected: about 18 min left"),
    ).toBeVisible();
    expect(within(shown!).getByText("It was expected to take about 5 min.")).toBeVisible();
    expect(
      within(shown!).getByText(
        "To go faster, cancel, use fewer layers or clips, and export again.",
      ),
    ).toBeVisible();
    expect(
      within(shown!)
        .getAllByRole("button")
        .map((b) => b.textContent),
    ).toEqual(["Keep going", "Cancel"]);
    // Quick is held back: not a word of it anywhere on the card
    expect(screen.getByRole("region", { name: "exports" }).textContent).not.toMatch(/quick/i);
    g.open();
  });

  it("says nothing on a healthy export, however long it is watched", async () => {
    const g = gated();
    await start("one.mp4", g.wait);
    render(<ExportCard />);
    toRendering();
    play(0, 280, 290); // 290 s against 300 s measured
    expect(banner()).toBeNull();
    expect(stopped()).toBeNull();
    g.open();
  });

  it("says it again, once, when the projection doubles after Keep going, and never a third time (B3)", async () => {
    const g = gated();
    await start("one.mp4", g.wait);
    render(<ExportCard />);
    toRendering();
    play(0, 90, 1170);
    fireEvent.click(within(banner()!).getByRole("button", { name: "Keep going" }));
    expect(banner()).toBeNull();
    expect(screen.getByText(KEPT)).toBeVisible();
    // the same pace for a long while: silenced
    play(90, 300, 1170);
    expect(banner()).toBeNull();
    expect(screen.getByText(KEPT)).toBeVisible();
    // the pace falls away: 2,500 s in all is more than twice 1,170 s
    play(300, 305, 2500);
    expect(banner()).not.toBeNull();
    expect(screen.queryByText(KEPT)).toBeNull();
    fireEvent.click(within(banner()!).getByRole("button", { name: "Keep going" }));
    // and once more, far over: it is a third time, which can never come, so the line that stays must not promise it
    play(305, 600, 9000);
    expect(banner()).toBeNull();
    expect(screen.queryByText(KEPT)).toBeNull();
    expect(screen.getByTestId("slow-banner-kept").textContent).toBe(KEEP_GOING_LAST_NOTE);
    g.open();
  });

  it("goes with the export: nothing of it is left on the card once the export has finished", async () => {
    const g = gated();
    await start("one.mp4", g.wait);
    render(<ExportCard />);
    toRendering();
    play(0, 90, 1170);
    expect(banner()).not.toBeNull();
    g.open();
    await whenExportsSettle();
    expect(banner()).toBeNull();
    expect(screen.queryByText(KEPT)).toBeNull();
    expect(screen.getByText(/^Exported “one.mp4”/)).toBeVisible();
  });

  it("cancels the export from the banner, as the card's own Cancel does", async () => {
    const g = gated();
    await start("one.mp4", async (signal) => {
      signal.addEventListener("abort", () => g.open());
      await g.wait();
      if (signal.aborted) throw new Error("export cancelled");
    });
    render(<ExportCard />);
    toRendering();
    play(0, 90, 1170);
    fireEvent.click(within(banner()!).getByRole("button", { name: "Cancel" }));
    await whenExportsSettle();
    expect(listExportRecords()[0].state).toBe("cancelled");
    expect(banner()).toBeNull();
    expect(screen.getByText("Export cancelled")).toBeVisible();
  });

  it("is not drawn for an export that is being cancelled", async () => {
    const g = gated();
    await start("one.mp4", g.wait);
    render(<ExportCard />);
    toRendering();
    play(0, 90, 1170);
    expect(banner()).not.toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "cancel one.mp4" }));
    // the queue says it is cancelling once the delivery owner has taken the cancel
    await act(async () => {
      for (let turn = 0; turn < 50; turn++) await Promise.resolve();
    });
    expect(listExportRecords()[0].cancelling).toBe(true);
    expect(banner()).toBeNull();
    expect(status()).toBe("Cancelling…");
    g.open();
  });
});

describe("with the verdict of the stall rule (B6)", () => {
  it("says nothing of a stop when nothing can be read of what the processors are doing: the card says only how long it has been quiet", async () => {
    // 25 Nov: a section quiet for 66 s in its first minute, its processes not yet readable, was shown as stopped and cancelled from the card.
    const g = gated();
    await start("one.mp4", g.wait);
    render(<ExportCard />);
    toRendering();
    play(0, 100, 400);
    // the render stands still from 100 s: ffmpeg prints the same block over and over (its last report was made at 95 s)
    play(100, 170, null);
    expect(stopped()).toBeNull();
    expect(status()).toMatch(/^No new picture for 7\d s · /);
    g.open();
  });

  describe("with the app process reporting what the processors do", () => {
    async function supervised() {
      const jobs = new FakeJobs();
      const finish = gated();
      const sub = await submitExport({
        store,
        dependencies: [],
        destPath: "/out/two.mp4",
        stagePath: "/out/two.mp4.partial",
        filename: "two.mp4",
        origin: AGENT,
        workload: WORKLOAD,
        meta: metaOf(),
        supervisor: jobs,
        run: async (_signal, id) => {
          await jobs.submit({ id, lane: "measurement", program: "ffmpeg", args: [], meta: {} });
          await finish.wait();
          jobs.exit(id, 0, "");
          await fs.writeTextFile("/out/two.mp4.partial", "encoded");
          return {};
        },
      });
      for (let turn = 0; turn < 200 && !jobs.started.includes(sub.job_id); turn++)
        await Promise.resolve();
      expect(jobs.started).toContain(sub.job_id);
      return { jobs, id: sub.job_id, finish };
    }
    const block = (frame: number, outMs: number) =>
      `frame=${frame}\nfps=30\nout_time_us=${outMs * 1000}\nspeed=1.0x\nprogress=continue\n`;
    /** A render that moves for `moving` seconds and then stands still to `until`, the processors using `cpu` ms every five seconds. */
    function playSupervised(
      run: { jobs: FakeJobs; id: string },
      moving: number,
      until: number,
      cpu: number,
    ) {
      let used = 0;
      for (let t = 5; t <= until; t += 5) {
        if (t <= moving) {
          run.jobs.stdout(run.id, block(t, t * 1000));
          report(paced(400, t));
        }
        used += cpu;
        run.jobs.stdout(run.id, formatActivityMark({ cpuMs: used, readBytes: 0 }));
        act(() => void vi.advanceTimersByTime(5000));
      }
    }

    it("keeps the app's own words for a quiet render whose processors are busy, and adds none of its own", async () => {
      const run = await supervised();
      render(<ExportCard />);
      playSupervised(run, 200, 280, 7_500);
      expect(status()).toMatch(/^Still working · no new picture for 8\d s · /);
      expect(stopped()).toBeNull();
      expect(banner()).toBeNull();
      expect(screen.getByRole("region", { name: "exports" }).textContent).not.toMatch(
        /stopped moving/,
      );
      run.finish.open();
    });

    it("offers Keep going and Cancel when nothing at all moves, and Keep going answers it for good", async () => {
      const run = await supervised();
      render(<ExportCard />);
      playSupervised(run, 100, 170, 5);
      const shown = stopped();
      expect(shown).not.toBeNull();
      expect(shown!.textContent).not.toMatch(/quick/i);
      expect(
        within(shown!)
          .getAllByRole("button")
          .map((b) => b.textContent),
      ).toEqual(["Keep going", "Cancel"]);
      fireEvent.click(within(shown!).getByRole("button", { name: "Keep going" }));
      expect(stopped()).toBeNull();
      run.finish.open();
    });

    it("goes when the render moves again", async () => {
      const run = await supervised();
      render(<ExportCard />);
      playSupervised(run, 100, 170, 5);
      expect(stopped()).not.toBeNull();
      run.jobs.stdout(run.id, block(175, 175_000));
      report(paced(400, 175));
      act(() => void vi.advanceTimersByTime(5000));
      expect(stopped()).toBeNull();
      run.finish.open();
    });

    it("says the export has stopped moving, and that the app will ask at three minutes, when the processors are idle too; and promises no question while its switch is off", async () => {
      const run = await supervised();
      render(<ExportCard />);
      playSupervised(run, 100, 200, 5);
      expect(status()).toMatch(/^No progress for 1\d\d s · /);
      const shown = stopped();
      expect(shown).not.toBeNull();
      expect(within(shown!).getByText("This export has stopped moving")).toBeVisible();
      expect(
        within(shown!).getByText(/^No progress for 1\d\d s\.$|^No progress for \d min\.$/),
      ).toBeVisible();
      expect(
        within(shown!).getByText(
          "If nothing moves for 3 minutes, ArtDaddy will ask you what to do.",
        ),
      ).toBeVisible();
      // The app never stops it by itself: nothing on the card says it will.
      expect(shown!.textContent).not.toMatch(/stops it/);
      __setExportFlag("stall_stop", false);
      act(() => void vi.advanceTimersByTime(5000));
      expect(stopped()!.textContent).not.toMatch(/ask you/);
      run.finish.open();
    });
  });
});

/** What ffmpeg prints for one progress block. */
const ffmpegBlock = (frame: number, outMs: number) =>
  `frame=${frame}\nfps=30\nout_time_us=${outMs * 1000}\nspeed=1.0x\nprogress=continue\n`;

/** A supervised export whose render moves for `moving` seconds and then stands still, its processes idle: the app
 *  process prints its activity mark every five seconds, as its sampler does. `to(t)` plays it on to `t` seconds. */
async function frozen(moving = 40) {
  const jobs = new FakeJobs();
  const finish = gated();
  let aborted = false;
  const sub = await submitExport({
    store,
    dependencies: [],
    destPath: "/out/three.mp4",
    stagePath: "/out/three.mp4.partial",
    filename: "three.mp4",
    origin: AGENT,
    workload: WORKLOAD,
    meta: metaOf(),
    supervisor: jobs,
    run: async (signal, id) => {
      await jobs.submit({ id, lane: "measurement", program: "ffmpeg", args: [], meta: {} });
      signal.addEventListener("abort", () => {
        aborted = true;
        finish.open();
      });
      await finish.wait();
      if (aborted) {
        jobs.exit(id, 255, "");
        throw new Error("ffmpeg render failed (code=255)");
      }
      jobs.exit(id, 0, "");
      await fs.writeTextFile("/out/three.mp4.partial", "encoded");
      return {};
    },
  });
  for (let turn = 0; turn < 200 && !jobs.started.includes(sub.job_id); turn++)
    await Promise.resolve();
  expect(jobs.started).toContain(sub.job_id);
  let t = 0;
  let used = 0;
  const to = (until: number, movingUntil = moving) => {
    for (t += 5; t <= until; t += 5) {
      if (t <= movingUntil) {
        jobs.stdout(sub.job_id, ffmpegBlock(t, t * 1000));
        report(paced(Math.max(400, movingUntil + 60), t));
      }
      used += 5;
      jobs.stdout(sub.job_id, formatActivityMark({ cpuMs: used, readBytes: 0 }));
      act(() => void vi.advanceTimersByTime(5000));
    }
    t -= 5;
  };
  return { jobs, id: sub.job_id, finish, to, at: () => t };
}

describe("the no-progress question on the card (art-daddy/backlog#286: asked, never stopped)", () => {
  beforeEach(() => vi.mocked(askForAttention).mockClear());
  const question = () => screen.queryByRole("group", { name: "export made no progress" });

  it("asks at three minutes of no progress, in the owner's words, in place of the stopped-moving banner, flashes the taskbar, and leaves the export running", async () => {
    const run = await frozen();
    render(<ExportCard />);
    run.to(210); // 170 s without progress
    expect(question()).toBeNull();
    expect(stopped()).not.toBeNull();
    expect(vi.mocked(askForAttention)).not.toHaveBeenCalled();
    run.to(225);
    const asked = question();
    expect(asked).not.toBeNull();
    expect(within(asked!).getByText("No progress for 3 min")).toBeVisible();
    expect(
      within(asked!)
        .getAllByRole("button")
        .map((b) => b.textContent),
    ).toEqual(["Keep waiting", "Stop"]);
    expect(stopped()).toBeNull(); // one question at a time
    expect(vi.mocked(askForAttention)).toHaveBeenCalledTimes(1);
    expect(listExportRecords()[0].state).toBe("running");
    // Ten minutes later it is still asked, still running, and the count follows the silence.
    run.to(40 + 10 * 60);
    expect(within(question()!).getByText("No progress for 10 min")).toBeVisible();
    expect(listExportRecords()[0].state).toBe("running");
    expect(vi.mocked(askForAttention)).toHaveBeenCalledTimes(1);
    run.finish.open();
  });

  it("Keep waiting takes the question away and the export carries on; the question comes back only after another three minutes with no progress", async () => {
    const run = await frozen();
    render(<ExportCard />);
    run.to(225);
    fireEvent.click(within(question()!).getByRole("button", { name: "Keep waiting" }));
    expect(question()).toBeNull();
    expect(stopped()).toBeNull(); // the stopped-moving banner was answered with it
    expect(listExportRecords()[0].state).toBe("running");
    run.to(225 + 175);
    expect(question()).toBeNull();
    run.to(225 + 185);
    expect(question()).not.toBeNull();
    expect(within(question()!).getByText("No progress for 6 min")).toBeVisible();
    expect(vi.mocked(askForAttention)).toHaveBeenCalledTimes(2);
    run.finish.open();
  });

  it("Stop is the person's cancel: the export ends cancelled, not failed for a time limit", async () => {
    const run = await frozen();
    render(<ExportCard />);
    run.to(225);
    fireEvent.click(within(question()!).getByRole("button", { name: "Stop" }));
    expect(question()).toBeNull();
    await act(async () => {
      await whenExportsSettle();
    });
    expect(listExportRecords()[0]).toMatchObject({ state: "cancelled" });
    expect(listExportRecords()[0].error ?? "").not.toMatch(/stalled|time limit/);
    expect(screen.getByRole("region", { name: "exports" }).textContent).not.toMatch(
      /failed|longer than ArtDaddy allows/i,
    );
  });

  it("goes by itself when the render moves again", async () => {
    const run = await frozen();
    render(<ExportCard />);
    run.to(225);
    expect(question()).not.toBeNull();
    run.to(235, 235); // a new picture
    expect(question()).toBeNull();
    run.finish.open();
  });

  it("is never put while its switches are off: half an hour of no progress, nothing asked and nothing stopped", async () => {
    for (const flag of ["stall_stop", "idle_rule"] as const) {
      cleanup();
      __resetExportQueue();
      __resetExportFlags();
      vi.mocked(askForAttention).mockClear();
      __setExportFlag(flag, false);
      const run = await frozen();
      render(<ExportCard />);
      run.to(40 + 30 * 60);
      expect(question(), flag).toBeNull();
      expect(listExportRecords()[0].state, flag).toBe("running");
      expect(vi.mocked(askForAttention), flag).not.toHaveBeenCalled();
      run.finish.open();
      await act(async () => {
        await whenExportsSettle();
      });
    }
  });

  it("is asked in the Export dialog too, where Stop is the dialog's own cancel", async () => {
    const run = await frozen();
    const cancel = vi.fn();
    render(<ExportHelpBanner jobId={run.id} from="dialog" onCancel={cancel} />);
    run.to(225);
    expect(question()).not.toBeNull();
    fireEvent.click(within(question()!).getByRole("button", { name: "Stop" }));
    expect(cancel).toHaveBeenCalledTimes(1);
    run.finish.open();
  });
});

describe("the four-hour question on the card (the owner, 2 Dec 2026: no hard stop, ask at 4 hours)", () => {
  beforeEach(() => vi.mocked(askForAttention).mockClear());
  const question = () => screen.queryByRole("group", { name: "export running for hours" });
  /** A render that keeps moving and would take nine hours, played on to `t` seconds of running. */
  const NINE_HOURS = 9 * 3600;
  async function longRunning() {
    const run = await frozen(NINE_HOURS);
    return { ...run, to: (until: number) => run.to(until, NINE_HOURS) };
  }

  it("asks at four hours of running, in the owner's words, flashes the taskbar, and the export runs on", async () => {
    const run = await longRunning();
    run.to(LONG_RUN_SECONDS - 10);
    render(<ExportCard />);
    expect(question()).toBeNull();
    expect(vi.mocked(askForAttention)).not.toHaveBeenCalled();
    run.to(LONG_RUN_SECONDS + 5);
    const asked = question();
    expect(asked).not.toBeNull();
    expect(within(asked!).getByText("Still exporting after 4 hours")).toBeVisible();
    expect(
      within(asked!)
        .getAllByRole("button")
        .map((b) => b.textContent),
    ).toEqual(["Keep going", "Stop"]);
    expect(vi.mocked(askForAttention)).toHaveBeenCalledTimes(1);
    expect(listExportRecords()[0].state).toBe("running");
    // Unanswered, it stays, and the export runs on past the eight hours the app used to allow.
    run.to(8 * 3600 + 60);
    expect(question()).not.toBeNull();
    expect(listExportRecords()[0].state).toBe("running");
    expect(run.jobs.killed).toEqual([]);
    run.finish.open();
  });

  it("Keep going takes it away for good, and the export carries on", async () => {
    const run = await longRunning();
    run.to(LONG_RUN_SECONDS - 10);
    render(<ExportCard />);
    run.to(LONG_RUN_SECONDS + 5);
    fireEvent.click(within(question()!).getByRole("button", { name: "Keep going" }));
    expect(question()).toBeNull();
    run.to(LONG_RUN_SECONDS + 3600);
    expect(question()).toBeNull();
    expect(listExportRecords()[0].state).toBe("running");
    expect(vi.mocked(askForAttention)).toHaveBeenCalledTimes(1);
    run.finish.open();
  });

  it("Stop is the person's cancel: the export ends cancelled", async () => {
    const run = await longRunning();
    run.to(LONG_RUN_SECONDS + 5);
    render(<ExportCard />);
    fireEvent.click(within(question()!).getByRole("button", { name: "Stop" }));
    expect(question()).toBeNull();
    await act(async () => {
      await whenExportsSettle();
    });
    expect(listExportRecords()[0]).toMatchObject({ state: "cancelled" });
  });

  it("is asked in the Export dialog too, where Stop is the dialog's own cancel", async () => {
    const run = await longRunning();
    run.to(LONG_RUN_SECONDS + 5);
    const cancel = vi.fn();
    render(<ExportHelpBanner jobId={run.id} from="dialog" onCancel={cancel} />);
    expect(question()).not.toBeNull();
    fireEvent.click(within(question()!).getByRole("button", { name: "Stop" }));
    expect(cancel).toHaveBeenCalledTimes(1);
    run.finish.open();
  });
});

describe("the switch for the help (S2)", () => {
  it("draws nothing of its own with the switch off: 0.27.0's card, line for line apart from the time left, while the render is slow and while it stands still", async () => {
    __setExportFlag("export_help", false);
    const g = gated();
    await start("one.mp4", g.wait);
    render(<ExportCard />);
    toRendering();
    play(0, 120, 1170);
    expect(banner()).toBeNull();
    expect(screen.queryByText(KEPT)).toBeNull();
    // 0.27.0 said "about 18 min left" here from the raw pace (1,170 s in all, 120 s in). The rule's own reading: the render made 5 s of its 1,170 s every 5 s, so the
    // first figure, 5 s of pictures after the first picture (10 s in), is 1,160 s left, which is 20 min on the 5-minute grid; 1,050 s left at the last report is
    // still inside that figure's cell widened by a quarter, so the figure holds.
    expect(status()).toBe(
      "Still working · 2 min in · Rendering and encoding · 10% · about 20 min left",
    );
    play(120, 200, null);
    expect(stopped()).toBeNull();
    expect(status()).toMatch(/^No new picture for 8\d s · Rendering and encoding · 10%$/);
    g.open();
  });

  it("takes a flip in the middle of a run at once: the banner goes with the switch, and is back with it", async () => {
    const g = gated();
    await start("one.mp4", g.wait);
    render(<ExportCard />);
    toRendering();
    play(0, 100, 1170);
    expect(banner()).not.toBeNull();
    act(() => __setExportFlag("export_help", false));
    play(100, 105, 1170);
    expect(banner()).toBeNull();
    act(() => __setExportFlag("export_help", true));
    play(105, 110, 1170);
    expect(banner()).not.toBeNull();
    g.open();
  });
});

describe("what to lower after a failure, on the card (A1)", () => {
  const MEMORY = "Error while filtering: Cannot allocate memory";
  const DRIVER =
    "native render failed: [h264_amf @ 0000028f] Error submitting video frame to the encoder";
  const ADVICE = /lower the picture size|a lower picture size|shorter section/;
  const failing = (error: string, over: { encoder?: "amd" } = {}) =>
    start(
      "one.mp4",
      async () => {
        throw new Error(error);
      },
      over,
    );

  it("adds, after the plain sentence and Try again's line, what to lower for a memory failure", async () => {
    const sub = await failing(MEMORY);
    offerExportRetry(sub.job_id, async () => ({ ok: true }));
    await whenExportsSettle();
    render(<ExportCard />);
    const advice =
      "To use less memory, lower the picture size or frame rate, or export a shorter section.";
    const lines = screen
      .getByText("Export stopped")
      .parentElement!.textContent!.replace(/Try again$/, "");
    expect(lines).toBe(
      [
        "Export stopped",
        "one.mp4",
        "Your PC ran short of memory. Close other programs and try again.",
        "Try again uses a gentler setting: it needs less memory and may take longer.",
        advice,
      ].join(""),
    );
  });

  it("adds, for an export that ran too long or stopped moving, the sentence without Quick", async () => {
    await failing("export deadline exceeded");
    await whenExportsSettle();
    render(<ExportCard />);
    expect(
      screen.getByText(
        "On this PC a lower picture size or frame rate, or a shorter section, is faster.",
      ),
    ).toBeVisible();
    expect(
      screen.getByText("The export took longer than ArtDaddy allows, or stopped making progress."),
    ).toBeVisible();
  });

  it("adds, when the graphics chip stopped it and nothing started it again, what makes that shorter", async () => {
    __setExportFlag("chip_restart", false);
    await failing(DRIVER, { encoder: "amd" });
    await whenExportsSettle();
    render(<ExportCard />);
    expect(
      screen.getByText(
        "The graphics chip stopped this export. Export it again and the processor will be used, which takes longer.",
      ),
    ).toBeVisible();
    expect(
      screen.getByText("To make that shorter, lower the picture size or frame rate."),
    ).toBeVisible();
  });

  it.each([
    ["a drive that ran out of room", "ENOSPC: no space left on device"],
    ["a clip that could not be read", "ENOENT: no such file or directory"],
    ["a folder that would not take the file", "Permission denied: destination unavailable"],
    ["a file that did not pass its check", "verification failed: frame count mismatch"],
    ["a render that failed", "ffmpeg render failed (code=1)"],
    ["an interruption", "interrupted by a restart"],
    ["a cause nobody knows", "something odd"],
  ])(
    "says nothing to lower for %s: when the cause is not known no advice is given",
    async (_name, error) => {
      await failing(error);
      await whenExportsSettle();
      render(<ExportCard />);
      expect(screen.getByText("Export stopped")).toBeVisible();
      expect(screen.getByRole("region", { name: "exports" }).textContent).not.toMatch(ADVICE);
      expect(screen.getByRole("region", { name: "exports" }).textContent).not.toMatch(/quick/i);
    },
  );

  it("says 0.27.0's words, and only those, with the switch off", async () => {
    __setExportFlag("export_help", false);
    await failing(MEMORY);
    await whenExportsSettle();
    render(<ExportCard />);
    expect(
      screen.getByText("Your PC ran short of memory. Close other programs and try again."),
    ).toBeVisible();
    expect(screen.getByRole("region", { name: "exports" }).textContent).not.toMatch(ADVICE);
  });

  it("never names Quick, for any failure, while Quick is not on offer", async () => {
    for (const error of [MEMORY, "export deadline exceeded", "ENOSPC: no space left on device"]) {
      __resetExportQueue();
      cleanup();
      await failing(error);
      await whenExportsSettle();
      render(<ExportCard />);
      expect(screen.getByRole("region", { name: "exports" }).textContent).not.toMatch(/quick/i);
    }
  });
});
