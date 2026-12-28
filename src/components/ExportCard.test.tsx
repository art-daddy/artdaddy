// The export card above the chat box, driven through the real queue, the real live feed and the real
// question store. What matters is what a person who started an export from the CHAT (or whose assistant
// did) can see: that it is running and how far, that it is waiting its turn, that it needs an answer,
// and how it ended. None of that was visible before: the Export dialog's own job is begun only by the
// menu, so an export started from anywhere else moved no bar at all.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import ExportCard from "./ExportCard";
import ExportQueuePane from "./ExportQueuePane";
import {
  __resetExportQuestions,
  answerQuestion,
  askQuestion,
  chooseQuestionFolder,
  mountQuestionHost,
  setQuestionHidden,
  useExportQuestions,
} from "../store/exportQuestionHost";
import { useEditor } from "../store/editor";
import { useExportJob } from "../store/exportJob";
import { __resetExportFlags, __setExportFlag } from "../api/exportFlags";
import {
  __resetExportQueue,
  clearFinishedExports,
  adoptExports,
  listExportRecords,
  localDeliveryPort,
  offerExportRetry,
  submitExport,
  whenExportsSettle,
  type ExportRetry,
} from "../timeline/exportQueue";
import { answerButtons, planQuestions } from "../timeline/exportQuestions";
import { describeEstimateLine } from "../timeline/estimateWords";
import {
  describeExpected,
  describeExpectedForAssistant,
  KEPT_FILM_LINE,
  SAVE_KEPT_ELSEWHERE_LINE,
  plainFailure,
} from "../timeline/exportWords";
import { EXPORT_SPEED_REVISION, estimateForDialog } from "../timeline/exportOptions";
import { __setExportConfirmationForTests } from "../lib/confirm";
import * as host from "../platform/host";
import { ExportMemFs } from "../test/timelineKit";
import { FakeJobs } from "../test/fakeJobs";
import { playSteady } from "../test/steadyFeed";
import { ProjectStoreAccess } from "../tools/store";
import { __resetJobSupervisor, __setJobSupervisor } from "../tools/jobSupervisor";

// The project's record of its exports, for an export that ended while no page was there (the app process kept it, a later launch takes it up).
const recorded = vi.hoisted(() => ({ jobs: [] as Array<{ id: string; status: string }> }));
vi.mock("../tools/genJobs", () => ({
  openProjectJobs: async () => ({
    begin: async () => `job-${Math.random().toString(36).slice(2, 8)}`,
    settle: async () => undefined,
    list: () => recorded.jobs,
    readable: true,
  }),
}));
vi.mock("../store/jobNotes", () => ({ notifyJobSettled: () => undefined }));
vi.mock("../lib/attention", () => ({ askForAttention: vi.fn(async () => undefined) }));
const picker = vi.hoisted(() => ({
  pickFolder: vi.fn(async (_title: string, _from?: string): Promise<string | null> => null),
}));
vi.mock("../lib/pickFolder", () => picker);

let fs: ExportMemFs;
let store: ProjectStoreAccess;
const gates: Array<() => void> = [];

// An export as the tool plans a real one: the project's size and layers, and the settings it was planned at.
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
/** What this PC has measured of that export: 150 s and 48 MB. */
const MEASURED = {
  ...DESCRIPTOR,
  elapsedSeconds: 150,
  finalBytes: 48_000_000,
  memoryBytes: null,
  temporaryBytes: null,
};
/** Three such exports: enough of exactly its kind for its time to be sure (exportOptions.ts `FEW_EXPORTS`, art-daddy/backlog#366). One alone
 *  makes it a rough guess, which the card leaves out. */
const SURE = [MEASURED, MEASURED, MEASURED];

/** An encode that only finishes when we say so, so a running and a waiting export can be looked at. */
function gated() {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  gates.push(release);
  return { wait: () => gate, open: () => release() };
}

const AGENT = { chatSessionId: "t1", branchId: 0, executionId: 1 };

function start(
  filename: string,
  run: (signal: AbortSignal) => Promise<unknown>,
  over: {
    store?: ProjectStoreAccess;
    fs?: ExportMemFs;
    rung?: 1 | 2;
    /** How the encoder was chosen (exportChoice.ts); the normal setting when left out. */
    encoder?: "x264" | "x264_fast" | "amd" | "nvidia" | "intel";
    reason?: "over_minute" | "person" | "promise_line" | "none" | "chip_default";
    /** The export is described the way a real one is (its size and the settings it was planned at), so the queue can say
     *  what it is expected to take. Left out, nothing describes it and nothing is expected. */
    described?: boolean;
  } = {},
) {
  const useStore = over.store ?? store;
  const useFs = over.fs ?? fs;
  return submitExport({
    store: useStore,
    dependencies: [],
    destPath: `/out/${filename}`,
    stagePath: `/out/${filename}.partial`,
    filename,
    origin: AGENT, // the chat asked: the Export dialog's own job is not begun
    ...(over.described ? { workload: WORKLOAD } : {}),
    ...(over.rung || over.encoder || over.described
      ? {
          meta: {
            duration_s: 10,
            width: 1920,
            height: 1080,
            fps: 30,
            quality: "medium",
            project_id: "",
            ...(over.described ? { calibration: DESCRIPTOR } : {}),
            ...(over.rung ? { plan: { rung: over.rung } } : {}),
            ...(over.encoder
              ? {
                  choice: {
                    encoder: over.encoder,
                    reason: over.reason ?? "over_minute",
                    tests: [],
                    adapter: { maker: "amd" as const, device: "15bf", driver: "32.0.1" },
                  },
                }
              : {}),
          },
        }
      : {}),
    run: async (signal) => {
      await run(signal);
      await useFs.writeTextFile(`/out/${filename}.partial`, `encoded ${filename}`);
      return {};
    },
  }).then(async (sub) => {
    // An export that is at the head of the queue begins its run a moment after it is submitted: let it.
    if (sub.queue_position === 0)
      for (let turn = 0; turn < 50 && useExportJob.getState().live?.jobId !== sub.job_id; turn++)
        await Promise.resolve();
    return sub;
  });
}

const status = () => screen.getByTestId("export-card-status").textContent;
const report = (over: Partial<Parameters<ReturnType<typeof useExportJob.getState>["update"]>[0]>) =>
  act(() => useExportJob.getState().update({ phase: "rendering", ...over }));
const FAKE_NOW = 5_000_000;
/** A render of `total` seconds in all, reporting every second from second `from` to second `to` on the fake clock (which starts at FAKE_NOW). The raw guess the
 *  producers publish with each report is a constant 90 s: what the card says about the time left follows the rule's own reading of the feed, never that number. */
const playRender = (total: number, from: number, to: number) =>
  playSteady((r) => report({ fraction: r.fraction, etaSec: 90, speed: 1, frame: r.frame }), {
    total,
    from,
    to,
    origin: FAKE_NOW,
  });

beforeEach(() => {
  __resetExportQueue();
  __resetExportQuestions();
  fs = new ExportMemFs();
  store = new ProjectStoreAccess("/proj", fs);
  useExportJob.getState().reset();
  useExportJob.setState({ live: null, finishing: {} });
  useEditor.setState({ projectId: "p", store });
});
afterEach(async () => {
  cleanup();
  for (const release of gates.splice(0)) release();
  await whenExportsSettle();
  __resetExportQueue();
  __resetExportQuestions();
  vi.useRealTimers();
  useEditor.setState({ projectId: null, store: null });
});

describe("ExportCard", () => {
  it("shows nothing until something about an export is worth saying", () => {
    const { container } = render(<ExportCard />);
    expect(container).toBeEmptyDOMElement();
  });

  it("shows an export the CHAT started: its name, a bar and a line saying where it is, with no menu involved", async () => {
    vi.useFakeTimers({ now: FAKE_NOW, toFake: ["Date", "setInterval", "clearInterval"] });
    const g = gated();
    await start("one.mp4", g.wait);
    render(<ExportCard />);
    expect(useExportJob.getState().phase).toBe("idle"); // the dialog's job was never begun
    expect(screen.getByText("Exporting “one.mp4”")).toBeVisible();
    expect(status()).toBe("Preparing · checking your clips");
    // ffmpeg starts reporting, the way render.ts publishes it: the queue names the stage, then a report comes every second.
    act(() =>
      useExportJob.getState().setLiveStage(useExportJob.getState().live!.jobId, "rendering"),
    );
    playRender(100, 1, 40);
    // A render of 100 s in all that is 40 s in has 60 s left: the nearest minute. (The raw guess the producer publishes, 90 s, would read "about 2 min".)
    expect(status()).toBe("Rendering and encoding · 40% · about 1 min left");
    const bar = screen.getByRole("progressbar");
    expect(bar).toHaveAttribute("aria-valuenow", "40");
    g.open();
  });

  it("says, under the status line, when an export runs below the normal setting, and why", async () => {
    const g = gated();
    await start("one.mp4", g.wait, { rung: 1 });
    await start("two.mp4", g.wait, { rung: 2 });
    render(<ExportCard />);
    expect(
      screen.getByText(
        "Using a gentler setting to fit this PC's memory · it may take a little longer",
      ),
    ).toBeVisible();
    g.open();
    await whenExportsSettle();
  });

  it("says nothing of the sort for an export at the normal setting", async () => {
    const g = gated();
    await start("one.mp4", g.wait);
    render(<ExportCard />);
    expect(screen.queryByText(/gentler setting|gentlest setting/)).toBeNull();
    expect(screen.queryByText(/graphics chip|faster setting|light compression/)).toBeNull();
    g.open();
  });

  it.each([
    [
      "the graphics chip, chosen by an app that chose it for long exports (a job that carries the old reason)",
      "amd",
      "over_minute",
      "Using your graphics chip to save time · the file is larger",
    ],
    [
      "the graphics chip, chosen by the app because it passed its test",
      "amd",
      "chip_default",
      "Using your graphics chip · the file is larger",
    ],
    [
      "the graphics chip, picked by the person",
      "nvidia",
      "person",
      "Using your graphics chip · the file is larger",
    ],
    ["the faster setting", "x264_fast", "promise_line", "Using light compression to save time"],
  ] as const)(
    "says, under the status line, what an export runs on, and why: %s",
    async (_name, encoder, reason, line) => {
      const g = gated();
      await start("one.mp4", g.wait, { encoder, reason });
      render(<ExportCard />);
      expect(screen.getByText(line)).toBeVisible();
      // the line is all the card says: no link to switch the chip (or light compression) off
      expect(screen.queryByRole("button", { name: /turn (it )?(off|on)/i })).toBeNull();
      expect(screen.queryByText(/^turn (it )?(off|on)$/i)).toBeNull();
      // the cost the card names is the file's size; it never says the picture differs or is softer
      expect(document.body.textContent).not.toMatch(/differ|softer|slightly/i);
      g.open();
    },
  );

  it.each(["amd", "nvidia", "intel"] as const)(
    "does not say the graphics chip saves time when the app chose %s because it passed its test: the card says what it costs, and nothing else",
    async (encoder) => {
      const g = gated();
      await start("one.mp4", g.wait, { encoder, reason: "chip_default" });
      render(<ExportCard />);
      expect(screen.getByText("Using your graphics chip · the file is larger")).toBeVisible();
      expect(screen.queryByText(/save time|saves time|long exports|over a minute/)).toBeNull();
      g.open();
    },
  );

  it("says nothing about the encoder for an export on the processor's normal setting, even when the app recorded that", async () => {
    const g = gated();
    await start("one.mp4", g.wait, { encoder: "x264", reason: "none" });
    render(<ExportCard />);
    expect(screen.queryByText(/graphics chip|faster setting|light compression/)).toBeNull();
    g.open();
  });

  it("draws a bar that is not a number yet, rather than claiming nothing has happened", async () => {
    const g = gated();
    await start("one.mp4", g.wait);
    render(<ExportCard />);
    expect(screen.getByRole("progressbar")).not.toHaveAttribute("aria-valuenow");
    g.open();
  });

  // A person who asked their assistant to export saw no estimate at all: the Export dialog says it only for an export
  // started from the menu. The card says it for every export, whoever asked, in the same words. These are 0.27.0's own
  // words, held with the new estimate switched off; the next block holds the new ones.
  describe("what the export is expected to take", () => {
    const GB = 1e9;
    const expectedLine = () => screen.queryByTestId("export-card-expected")?.textContent ?? null;
    beforeEach(() => {
      __setExportFlag("estimate_v2", false);
      // Every export that ends adds to what this PC has measured: start each of these knowing nothing.
      useExportJob.setState({ calibrations: [] });
      __setExportConfirmationForTests(async () => "continue");
      vi.spyOn(host, "resolveExportResources").mockResolvedValue({
        total_memory_bytes: 16 * GB,
        available_memory_bytes: 12 * GB,
        scratch_free_bytes: 500 * GB,
        destination_free_bytes: 500 * GB,
        local_fast_candidate: false,
        budgets: { memoryBytes: 8 * GB, temporaryBytes: 18 * GB, executionSeconds: 28_800 },
      });
    });
    afterEach(() => {
      __setExportConfirmationForTests(null);
      vi.restoreAllMocks();
      __resetExportFlags();
      useExportJob.setState({ calibrations: [] });
    });

    it("says, under the status line, what it is expected to take, in the words the Export dialog used, and keeps saying it the whole run", async () => {
      vi.useFakeTimers({ now: FAKE_NOW, toFake: ["Date", "setInterval", "clearInterval"] });
      useExportJob.setState({ calibrations: SURE });
      const g = gated();
      await start("one.mp4", g.wait, { described: true });
      render(<ExportCard />);
      const dialogSaid = describeExpected(
        estimateForDialog(
          WORKLOAD,
          { resolution: "source", quality: "medium", fps: null, mode: "quality" },
          SURE,
        ),
      );
      expect(dialogSaid).toBe(
        "Expected: about 3 min, a file of about 48 MB, from earlier exports on this PC.",
      );
      expect(expectedLine()).toBe(dialogSaid);
      // The render then reports a time left of its own (a render of 100 s in all, 40 s in: 60 s left). The line stays: it is what was expected at the start.
      act(() =>
        useExportJob.getState().setLiveStage(useExportJob.getState().live!.jobId, "rendering"),
      );
      playRender(100, 1, 40);
      expect(status()).toBe("Rendering and encoding · 40% · about 1 min left");
      expect(expectedLine()).toBe(dialogSaid);
      g.open();
    });

    // 0.27.0 also said, under the line, "A rough guess: nothing like this has been exported on this PC yet." A guess is not something to hang a line on once the
    // render has a time of its own to say, so the card leaves it out; what this PC measured of its own earlier exports (the test above) stays.
    it("does not show a guess of what it is expected to take (nothing like this has been exported on this PC), at the start or later in the run", async () => {
      vi.useFakeTimers({ now: FAKE_NOW, toFake: ["Date", "setInterval", "clearInterval"] });
      const g = gated();
      await start("one.mp4", g.wait, { described: true });
      render(<ExportCard />);
      // The premise: the export was admitted with an expectation, and it is a guess. It is the card that leaves it out.
      const record = listExportRecords().find((r) => r.filename === "one.mp4")!;
      expect(record.expected).toMatchObject({ guessed: true });
      expect(expectedLine()).toBeNull();
      expect(screen.queryByText(/rough guess/i)).toBeNull();
      act(() =>
        useExportJob.getState().setLiveStage(useExportJob.getState().live!.jobId, "rendering"),
      );
      // Before the rule has a time to say, when it says one, and when it says "Finishing" (95 s in is a minute in): the card is alive each time and the guess is never back.
      playRender(100, 1, 5);
      expect(status()).toBe("Rendering and encoding · 5% · Estimating time");
      expect(expectedLine()).toBeNull();
      playRender(100, 6, 40);
      expect(status()).toBe("Rendering and encoding · 40% · about 1 min left");
      expect(expectedLine()).toBeNull();
      playRender(100, 41, 95);
      expect(status()).toBe("Still working · 1 min in · Rendering and encoding · 95% · Finishing");
      expect(expectedLine()).toBeNull();
      expect(screen.queryByText(/rough guess|Expected:/i)).toBeNull();
      g.open();
    });

    // An assistant is told what this card shows (decision of 19 Nov 2026): the card's sentence for a time worked out from this PC's own earlier exports, and
    // nothing where the card shows nothing, which is a guess. The card is the person's own view of the very record the assistant's reply and list are made from.
    // One export like it is too few for a sure time (art-daddy/backlog#366): a rough guess, which neither of them says.
    it.each([
      { basis: "earlier exports of this shape", calibrations: SURE, guessed: false },
      { basis: "one earlier export of this shape", calibrations: [MEASURED], guessed: true },
      { basis: "nothing like it on this PC yet", calibrations: [], guessed: true },
    ])(
      "shows what an assistant is told of how long it is expected to take: $basis",
      async ({ calibrations, guessed }) => {
        useExportJob.setState({ calibrations });
        const g = gated();
        await start("one.mp4", g.wait, { described: true });
        render(<ExportCard />);
        const record = listExportRecords().find((r) => r.filename === "one.mp4")!;
        expect(record.expected?.guessed).toBe(guessed);
        const told = describeExpectedForAssistant(record.expected);
        expect(told === "").toBe(guessed);
        expect(expectedLine() ?? "").toBe(told);
        g.open();
      },
    );

    it("says nothing for an export nothing describes, rather than an estimate of zero", async () => {
      const g = gated();
      await start("one.mp4", g.wait);
      render(<ExportCard />);
      expect(expectedLine()).toBeNull();
      g.open();
    });

    it("is said for the export that is running, not repeated on those waiting behind it or on how one ended", async () => {
      useExportJob.setState({ calibrations: SURE });
      const g = gated();
      await start("one.mp4", g.wait, { described: true });
      await start("two.mp4", g.wait, { described: true });
      render(<ExportCard />);
      expect(screen.getAllByTestId("export-card-expected")).toHaveLength(1);
      expect(screen.getByText("Waiting · 1st in line · two.mp4")).toBeVisible();
      g.open();
      await whenExportsSettle();
      expect(screen.queryAllByTestId("export-card-expected")).toHaveLength(0);
      expect(screen.getByText("Exported “two.mp4”")).toBeVisible();
    });
  });

  // With the new estimate on, the card says what the export was admitted with: the range, and where the number came from.
  describe("what the export is expected to take, with the new estimate", () => {
    const GB = 1e9;
    const expectedLine = () => screen.queryByTestId("export-card-expected")?.textContent ?? null;
    beforeEach(() => {
      __resetExportFlags();
      useExportJob.setState({ calibrations: [] });
      __setExportConfirmationForTests(async () => "continue");
      vi.spyOn(host, "resolveExportResources").mockResolvedValue({
        total_memory_bytes: 16 * GB,
        available_memory_bytes: 12 * GB,
        scratch_free_bytes: 500 * GB,
        destination_free_bytes: 500 * GB,
        local_fast_candidate: false,
        budgets: { memoryBytes: 8 * GB, temporaryBytes: 18 * GB, executionSeconds: 28_800 },
      });
    });
    afterEach(() => {
      __setExportConfirmationForTests(null);
      vi.restoreAllMocks();
      __resetExportFlags();
      useExportJob.setState({ calibrations: [] });
    });

    it("says a rough guess is one, in the new words, and keeps saying it the whole run", async () => {
      const g = gated();
      await start("one.mp4", g.wait, { described: true });
      render(<ExportCard />);
      const record = listExportRecords().find((r) => r.filename === "one.mp4")!;
      expect(record.estimate?.basis).toBe("guess");
      expect(expectedLine()).toBe(describeEstimateLine(record.estimate, record.estimateClass));
      expect(expectedLine()).toMatch(
        /^Expected: .+\. A rough guess: this PC's speed has not been checked yet\.$/,
      );
      expect(expectedLine()).not.toContain("nothing like this has been exported");
      report({ fraction: 0.4, etaSec: 90, speed: 1, frame: 120 });
      expect(expectedLine()).toMatch(/A rough guess/);
      g.open();
    });

    it("says what earlier exports of this shape measured as measured, with the file's size", async () => {
      useExportJob.setState({ calibrations: [MEASURED] });
      const g = gated();
      await start("one.mp4", g.wait, { described: true });
      render(<ExportCard />);
      const record = listExportRecords().find((r) => r.filename === "one.mp4")!;
      expect(record.estimate?.basis).toBe("history");
      expect(expectedLine()).toBe(
        "Expected: about 3 min, a file of about 48 MB, from earlier exports on this PC.",
      );
      g.open();
    });

    it("says nothing for an export nothing describes, as before", async () => {
      const g = gated();
      await start("one.mp4", g.wait);
      render(<ExportCard />);
      expect(expectedLine()).toBeNull();
      g.open();
    });
  });

  describe("a line that is refreshed by a clock", () => {
    it("says how long it has been at it, at least once a minute, even when nothing new was reported", async () => {
      vi.useFakeTimers({ now: 5_000_000, toFake: ["Date", "setInterval", "clearInterval"] });
      const g = gated();
      await start("one.mp4", g.wait);
      render(<ExportCard />);
      report({ fraction: 0.2, etaSec: 300, frame: 10 });
      act(() =>
        useExportJob.getState().setLiveStage(useExportJob.getState().live!.jobId, "rendering"),
      );
      // One report is not a pace: the rule only says it is estimating the time left, and how far it is.
      expect(status()).toBe("Rendering and encoding · 20% · Estimating time");
      // It keeps moving, a block every 20 s, for three minutes.
      for (let second = 20; second <= 190; second += 20) {
        vi.setSystemTime(5_000_000 + second * 1000);
        report({ fraction: 0.2 + second / 1000, etaSec: 300 - second, frame: 10 + second });
        act(() => void vi.advanceTimersByTime(10_000));
      }
      // The clock is at 190 s and the last report (38 %) was at 180 s. The render made 0.001 a second throughout, so (1 - 0.38) / 0.001 = 620 s were left at the
      // last report; the figure said since the gate opened (780 s at 20 s in: the nearest 5 minutes is 15 min) came down to 10 min when the raw time left, now 620 s,
      // had left that cell by more than a quarter of its width (at 660 s, 140 s in). The line counts the minutes in front of it.
      expect(status()).toBe(
        "Still working · 3 min in · Rendering and encoding · 38% · about 10 min left",
      );
      g.open();
    });

    it("says there is no progress, for how long, and goes back to normal when it moves again", async () => {
      vi.useFakeTimers({ now: 5_000_000, toFake: ["Date", "setInterval", "clearInterval"] });
      const g = gated();
      await start("one.mp4", g.wait);
      render(<ExportCard />);
      report({ fraction: 0.38, etaSec: 100, frame: 100 });
      act(() =>
        useExportJob.getState().setLiveStage(useExportJob.getState().live!.jobId, "rendering"),
      );
      // The same block over and over for 75 s: ffmpeg is printing, but nothing is happening.
      for (let second = 10; second <= 75; second += 5) {
        vi.setSystemTime(5_000_000 + second * 1000);
        report({ fraction: 0.38, etaSec: 100, frame: 100 });
      }
      act(() => void vi.advanceTimersByTime(10_000));
      // Nothing here reads the processes: the card says only how long it has been quiet, never that it stalled.
      expect(status()).toMatch(/^No new picture for 8\d s · Rendering and encoding · 38%$/);
      expect(status()).not.toMatch(/retry|gentler/i);
      vi.setSystemTime(5_000_000 + 90_000);
      report({ fraction: 0.39, etaSec: 99, frame: 101 }); // it moved
      expect(status()).toMatch(/^Still working · 1 min in · Rendering and encoding · 39%/);
      g.open();
    });
    it("says a quiet render is still working, and that the person can cancel, when its processors are busy; and says nothing of the kind when they are not", async () => {
      vi.useFakeTimers({ now: 5_000_000, toFake: ["Date", "setInterval", "clearInterval"] });
      const g = gated();
      await start("one.mp4", g.wait);
      render(<ExportCard />);
      report({ fraction: 0.38, etaSec: 100, frame: 100 });
      const jobId = useExportJob.getState().live!.jobId;
      act(() => useExportJob.getState().setLiveStage(jobId, "rendering"));
      act(() => {
        vi.setSystemTime(5_000_000 + 310_000); // no new picture for five minutes
        vi.advanceTimersByTime(10_000);
      });
      // The queue's own clock writes what its watch reads into the feed; this export has no watch, so it is set by hand.
      act(() => useExportJob.getState().setLiveBusy(jobId, true, ["processor"]));
      expect(status()).toMatch(/^Still working · no new picture for 5 min/);
      expect(status()).not.toMatch(/No progress/);
      expect(screen.getByTestId("export-card-quiet-note").textContent).toBe(
        "The processor is busy on a heavy part. You can cancel at any time.",
      );
      // Only the file taking bytes: the line names the file, not the processor.
      act(() => useExportJob.getState().setLiveBusy(jobId, true, ["writing"]));
      expect(screen.getByTestId("export-card-quiet-note").textContent).toBe(
        "The file is still being written. You can cancel at any time.",
      );
      act(() => useExportJob.getState().setLiveBusy(jobId, false));
      expect(status()).toMatch(/^No progress for 5 min/);
      expect(screen.queryByTestId("export-card-quiet-note")).toBeNull();
      act(() => useExportJob.getState().setLiveBusy(jobId, null)); // not readable: only how long it has been quiet
      expect(status()).toMatch(/^No new picture for 5 min/);
      expect(screen.queryByTestId("export-card-quiet-note")).toBeNull();
      g.open();
    });
  });

  describe("exports waiting their turn", () => {
    it("lists each under the running one with its place in line, and each can be cancelled", async () => {
      const g = gated();
      await start("one.mp4", g.wait);
      await start("two.mp4", async () => undefined);
      await start("three.mp4", async () => undefined);
      render(<ExportCard />);
      expect(screen.getByText("Waiting · 1st in line · two.mp4")).toBeVisible();
      expect(screen.getByText("Waiting · 2nd in line · three.mp4")).toBeVisible();
      fireEvent.click(screen.getByRole("button", { name: "cancel two.mp4" }));
      // As soon as the cancel is accepted: it says it is cancelling, the button is gone, and the one
      // behind it moves up.
      expect(await screen.findByText("Cancelling · two.mp4")).toBeVisible();
      expect(screen.queryByRole("button", { name: "cancel two.mp4" })).toBeNull();
      expect(screen.getByText("Waiting · 1st in line · three.mp4")).toBeVisible();
      g.open();
      await whenExportsSettle();
      expect(await fs.exists("/out/two.mp4")).toBe(false);
    });

    it("cancels the running export from its own card, and says it is cancelling until it has stopped", async () => {
      const g = gated();
      let aborted = false;
      await start("one.mp4", async (signal) => {
        signal.addEventListener("abort", () => {
          aborted = true;
        });
        await g.wait();
        if (signal.aborted) throw new Error("export cancelled");
      });
      render(<ExportCard />);
      fireEvent.click(screen.getByRole("button", { name: "cancel one.mp4" }));
      await waitFor(() => expect(status()).toBe("Cancelling…"));
      expect(screen.queryByRole("button", { name: "cancel one.mp4" })).toBeNull();
      g.open();
      await whenExportsSettle();
      expect(aborted).toBe(true);
      expect(await fs.exists("/out/one.mp4")).toBe(false);
    });
  });

  describe("how an export ended", () => {
    it("says what was exported and how long it took, and goes away by itself after a minute", async () => {
      vi.useFakeTimers({ now: 5_000_000, toFake: ["Date", "setInterval", "clearInterval"] });
      await start("one.mp4", async () => {
        vi.setSystemTime(5_000_000 + 252_000);
      });
      await whenExportsSettle();
      render(<ExportCard />);
      expect(screen.getByText("Exported “one.mp4”")).toBeVisible();
      expect(screen.getByText("Took 4 min 12 s")).toBeVisible();
      act(() => {
        vi.setSystemTime(5_000_000 + 252_000 + 61_000);
        vi.advanceTimersByTime(10_000);
      });
      expect(screen.queryByText("Exported “one.mp4”")).toBeNull();
    });

    it("says no time for an export the app saved as it was closed, because nobody knows how long it took", async () => {
      const last = new FakeJobs("the last launch");
      const jobs = new FakeJobs("this launch");
      last.delivery = jobs.delivery = localDeliveryPort(store);
      const paths = { stagePath: "/out/one.mp4.partial", destPath: "/out/one.mp4" };
      // The project's folder is there: this filesystem keeps files only.
      vi.spyOn(store, "existsSure").mockImplementation(
        async (path) => path === "/proj" || (await store.exists(path)),
      );
      try {
        __setJobSupervisor(last);
        await fs.writeTextFile(paths.stagePath, "encoded one.mp4");
        await jobs.delivery.prepare("left", "/proj", paths.stagePath, paths.destPath, {
          kind: "copy",
          path: "/media/one.mp4",
          media_ref: "media_one",
        });
        await jobs.delivery.verify("left");
        await jobs.delivery.publish("left");
        recorded.jobs = [{ id: "left", status: "interrupted" }];
        __setJobSupervisor(jobs);
        jobs.restoreJob({
          id: "left",
          lane: "export",
          state: "exited",
          code: 0,
          killed: false,
          committed: false,
          meta: {
            kind: "export_copy",
            projectDir: "/proj",
            ...paths,
            filename: "one.mp4",
            copyOf: "media_one",
            startedBy: "elsewhere",
            submittedAt: Date.now() - 5 * 3_600_000,
          },
          stdout_tail: "",
          stderr_head: "",
          stderr_elided: 0,
          stderr_tail: "",
          queued_at: Date.now() - 5 * 3_600_000,
          started_at: null,
          ended_at: Date.now(),
        });
        await adoptExports({ contextFor: () => ({ store, runner: { run: vi.fn() } }) });
        await whenExportsSettle();
        render(<ExportCard />);
        expect(screen.getByText("Exported “one.mp4”")).toBeVisible();
        expect(screen.queryByText(/^Took/)).toBeNull();
      } finally {
        recorded.jobs = [];
        __resetJobSupervisor();
      }
    });

    it("keeps a failed export on the card, with the reason in plain words, until it is dismissed", async () => {
      vi.useFakeTimers({ now: 5_000_000, toFake: ["Date", "setInterval", "clearInterval"] });
      await start("one.mp4", async () => {
        throw new Error("Error while filtering: Cannot allocate memory");
      });
      await whenExportsSettle();
      render(<ExportCard />);
      expect(screen.getByText("Export stopped")).toBeVisible();
      expect(
        screen.getByText("Your PC ran short of memory. Close other programs and try again."),
      ).toBeVisible();
      expect(screen.queryByText(/Cannot allocate/)).toBeNull(); // no ffmpeg words
      act(() => {
        vi.setSystemTime(5_000_000 + 10 * 60_000);
        vi.advanceTimersByTime(10_000);
      });
      expect(screen.getByText("Export stopped")).toBeVisible(); // still there after ten minutes
      fireEvent.click(screen.getByRole("button", { name: "dismiss one.mp4" }));
      expect(screen.queryByText("Export stopped")).toBeNull();
    });

    it("says a cancelled export was cancelled", async () => {
      const g = gated();
      const first = await start("one.mp4", async (signal) => {
        signal.addEventListener("abort", () => g.open());
        await g.wait();
        if (signal.aborted) throw new Error("export cancelled");
      });
      render(<ExportCard />);
      fireEvent.click(screen.getByRole("button", { name: "cancel one.mp4" }));
      await whenExportsSettle();
      expect(first.job_id).toBeTruthy();
      expect(screen.getByText("Export cancelled")).toBeVisible();
    });
  });

  describe("Try again on a failed export", () => {
    const failing = (error: string, rung?: 1 | 2) =>
      start(
        "one.mp4",
        async () => {
          throw new Error(error);
        },
        rung ? { rung } : {},
      );
    const MEMORY = "Error while filtering: Cannot allocate memory";

    it("says a video that is made but could not be checked is kept, and promises no new render", async () => {
      const jobs = new FakeJobs();
      const port = (jobs.delivery = localDeliveryPort(store));
      const list = port.list.bind(port);
      vi.spyOn(port, "list").mockImplementation(async () =>
        (await list()).map((record) => ({ ...record, producer_complete: true })),
      );
      vi.spyOn(port, "verify").mockRejectedValue(new Error("the drive did not answer"));
      vi.spyOn(port, "fail").mockResolvedValue(false);
      const sub = await submitExport({
        store,
        supervisor: jobs,
        dependencies: [],
        origin: AGENT,
        destPath: "/out/one.mp4",
        stagePath: "/out/one.mp4.partial",
        filename: "one.mp4",
        run: async () => {
          await fs.writeTextFile("/out/one.mp4.partial", "encoded one.mp4");
          return {};
        },
      });
      offerExportRetry(sub.job_id, async () => ({ ok: true }));
      await whenExportsSettle();
      render(<ExportCard />);
      expect(screen.getByText(KEPT_FILM_LINE)).toBeVisible();
      expect(screen.getByRole("button", { name: "try again one.mp4" })).toBeVisible();
      expect(screen.queryByText(/Try again uses/)).toBeNull();
    });

    it("offers one click, says what it will do, and the failed row goes once the new export is started", async () => {
      const sub = await failing(MEMORY);
      const asked: number[] = [];
      offerExportRetry(sub.job_id, async (rung) => {
        asked.push(rung);
        return { ok: true };
      });
      await whenExportsSettle();
      render(<ExportCard />);
      expect(
        screen.getByText(
          "Try again uses a gentler setting: it needs less memory and may take longer.",
        ),
      ).toBeVisible();
      fireEvent.click(screen.getByRole("button", { name: "try again one.mp4" }));
      await waitFor(() => expect(screen.queryByText("Export stopped")).toBeNull());
      expect(asked).toEqual([1]);
    });

    it("says the lightest setting was already the one that failed, instead of promising a lighter run", async () => {
      const sub = await failing(MEMORY, 2);
      offerExportRetry(sub.job_id, async () => ({ ok: true }));
      await whenExportsSettle();
      render(<ExportCard />);
      expect(screen.getByText(/already running at its lightest setting/)).toBeVisible();
      expect(screen.queryByText(/needs less memory/)).toBeNull();
    });

    it("promises nothing gentler for an export that has no gentler rung, nor while the switch for rungs is off", async () => {
      const sub = await failing(MEMORY);
      offerExportRetry(sub.job_id, async () => ({ ok: true }));
      await whenExportsSettle();
      // The plan said this export has only its normal rung (the streamed engine, say): it is already the lightest.
      const row = listExportRecords().find((r) => r.job_id === sub.job_id)!;
      expect(row.maxRung).toBeUndefined();
      cleanup();
      __setExportFlag("plan_rung", false);
      try {
        render(<ExportCard />);
        expect(screen.getByText(/already running at its lightest setting/)).toBeVisible();
        expect(screen.queryByText(/gentler setting/)).toBeNull();
      } finally {
        __setExportFlag("plan_rung", true);
      }
    });

    it("says nothing about a gentler setting after a failure that one would not touch", async () => {
      const sub = await failing("ENOSPC: no space left on device");
      offerExportRetry(sub.job_id, async () => ({ ok: true }));
      await whenExportsSettle();
      render(<ExportCard />);
      expect(screen.getByRole("button", { name: "try again one.mp4" })).toBeVisible();
      expect(screen.queryByText(/gentler setting|gentlest setting/)).toBeNull();
    });

    // A busy export the app stopped at the ceiling of its no-progress rule is started again as it was (a gentler setting does
    // not help a run that was busy and made no picture), so the card must say that and Try again must ask for the same rung.
    it("says Try again starts it as it was after a stop at the ceiling, and asks for the setting it ran at", async () => {
      const sub = await failing(
        "export stopped: it made no new picture for 15 min although the PC stayed busy (stalled)",
        1,
      );
      const asked: number[] = [];
      offerExportRetry(sub.job_id, async (rung) => {
        asked.push(rung);
        return { ok: true };
      });
      await whenExportsSettle();
      render(<ExportCard />);
      expect(screen.getByText("Try again starts it again with the same settings.")).toBeVisible();
      expect(screen.queryByText(/gentler setting|gentlest setting/)).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "try again one.mp4" }));
      await waitFor(() => expect(screen.queryByText("Export stopped")).toBeNull());
      expect(asked).toEqual([1]);
    });

    it("still says a gentler setting is coming after a stop for standing still at the idle limit", async () => {
      const sub = await failing("export stopped: it made no progress for 3 min (stalled)", 1);
      const asked: number[] = [];
      offerExportRetry(sub.job_id, async (rung) => {
        asked.push(rung);
        return { ok: true };
      });
      await whenExportsSettle();
      render(<ExportCard />);
      expect(screen.getByText(/Try again uses a gentler setting/)).toBeVisible();
      fireEvent.click(screen.getByRole("button", { name: "try again one.mp4" }));
      await waitFor(() => expect(screen.queryByText("Export stopped")).toBeNull());
      expect(asked).toEqual([2]);
    });

    // Save somewhere else (S3b): after a failure that is about the place the file was going (a drive that
    // filled up, a folder that would not take it), the person can choose another folder and the export
    // starts again there.
    describe("Save somewhere else", () => {
      const SAVE = { name: "save one.mp4 somewhere else" };
      beforeEach(() => picker.pickFolder.mockReset());

      it("is offered after a failure about the place the file was going, with a line that says what it does", async () => {
        for (const error of [
          "ENOSPC: no space left on device",
          "Permission denied",
          // the old one is open in a player on a German PC (art-daddy/backlog#85): what the app process says of it
          "the finished file could not be saved [windows 32]: Der Prozess kann nicht auf die Datei zugreifen, da sie von einem anderen Prozess verwendet wird. (os error 32)",
        ]) {
          __resetExportQueue();
          const sub = await failing(error);
          offerExportRetry(sub.job_id, async () => ({ ok: true }));
          await whenExportsSettle();
          const view = render(<ExportCard />);
          expect(screen.getByRole("button", SAVE), error).toBeVisible();
          expect(screen.getByText(/save it somewhere else/i), error).toBeVisible();
          expect(screen.getByRole("button", { name: "try again one.mp4" }), error).toBeVisible();
          view.unmount();
        }
      });

      it("is not offered after any other failure, or when nothing can start the export again", async () => {
        for (const error of [
          MEMORY,
          "Error: render failed",
          "execution deadline expired",
          "the finished video failed verification",
        ]) {
          __resetExportQueue();
          const sub = await failing(error);
          offerExportRetry(sub.job_id, async () => ({ ok: true }));
          await whenExportsSettle();
          const view = render(<ExportCard />);
          expect(screen.queryByRole("button", SAVE), error).toBeNull();
          view.unmount();
        }
        __resetExportQueue();
        await failing("ENOSPC: no space left on device"); // no way to start it again was offered
        await whenExportsSettle();
        render(<ExportCard />);
        expect(screen.queryByRole("button", SAVE)).toBeNull();
      });

      it("asks for a folder, and starts the export again with it; the failed row goes once the new one is started", async () => {
        picker.pickFolder.mockResolvedValueOnce("E:\\Elsewhere");
        const sub = await failing("ENOSPC: no space left on device");
        const seen: Array<{ saveTo?: string; rung: number }> = [];
        offerExportRetry(sub.job_id, async (rung, _failed, options) => {
          seen.push({ saveTo: options.saveTo, rung });
          return { ok: true };
        });
        await whenExportsSettle();
        render(<ExportCard />);
        fireEvent.click(screen.getByRole("button", SAVE));
        await waitFor(() => expect(screen.queryByText("Export stopped")).toBeNull());
        expect(picker.pickFolder).toHaveBeenCalledTimes(1);
        expect(seen).toEqual([{ saveTo: "E:\\Elsewhere", rung: 0 }]);
      });

      it("does nothing when the picker is closed without a choice, or cannot open", async () => {
        const sub = await failing("Permission denied");
        const restarted = vi.fn(async () => ({ ok: true }));
        offerExportRetry(sub.job_id, restarted);
        await whenExportsSettle();
        render(<ExportCard />);
        picker.pickFolder.mockResolvedValueOnce(null);
        fireEvent.click(screen.getByRole("button", SAVE));
        await act(async () => undefined);
        picker.pickFolder.mockRejectedValueOnce(new Error("no dialog"));
        fireEvent.click(screen.getByRole("button", SAVE));
        await act(async () => undefined);
        expect(restarted).not.toHaveBeenCalled();
        expect(screen.getByText("Export stopped")).toBeVisible();
        expect(screen.getByRole("button", SAVE)).toBeEnabled();
      });

      it.each([
        [
          "could not make the folder E:/Elsewhere: Access is denied. (os error 5)",
          "Couldn't start again: that folder doesn't accept new files. Choose another one.",
        ],
        [
          "initial export entry creation failed without adopting the occupied path: the folder for the finished file could not be used [windows 5]: Access is denied. (os error 5)",
          "Couldn't start again: that folder doesn't accept new files. Choose another one.",
        ],
        [
          "the folder for the finished file could not be used [windows 112]: There is not enough space on the disk. (os error 112)",
          `Couldn't start again: ${plainFailure("storage_full")}`,
        ],
      ])(
        "says in plain words why the new export was refused (%s), and can be pressed again",
        async (error, said) => {
          picker.pickFolder.mockResolvedValue("E:\\Elsewhere");
          const sub = await failing("Permission denied");
          offerExportRetry(sub.job_id, async () => ({ ok: false, error }));
          await whenExportsSettle();
          render(<ExportCard />);
          fireEvent.click(screen.getByRole("button", SAVE));
          expect(await screen.findByText(said)).toBeVisible();
          expect(screen.queryByText(/os error|adopting/)).toBeNull();
          expect(screen.getByRole("button", SAVE)).toBeEnabled();
        },
      );
    });

    describe("after the graphics chip stopped the export", () => {
      // The end a chip failure comes to when the app does not start it again by itself (that switch is off): this card's own.
      beforeEach(() => __setExportFlag("chip_restart", false));
      afterEach(() => __setExportFlag("chip_restart", true));
      const onChip = (error: string) =>
        start(
          "one.mp4",
          async () => {
            throw new Error(error);
          },
          { encoder: "amd", reason: "over_minute" },
        );
      const DRIVER =
        "native render failed: [h264_amf @ 0000028f] Error submitting video frame to the encoder";

      it("says so, promises the processor, and Try again asks for it from its normal setting", async () => {
        const sub = await onChip(DRIVER);
        const asked: Array<[number, boolean | undefined]> = [];
        offerExportRetry(sub.job_id, async (rung, _failed, options) => {
          asked.push([rung, options.processor]);
          return { ok: true };
        });
        await whenExportsSettle();
        render(<ExportCard />);
        expect(
          screen.getByText(
            "The graphics chip stopped this export. Try again uses the processor instead, which takes longer.",
          ),
        ).toBeVisible();
        expect(screen.queryByText(/gentler setting/)).toBeNull();
        fireEvent.click(screen.getByRole("button", { name: "try again one.mp4" }));
        await waitFor(() => expect(screen.queryByText("Export stopped")).toBeNull());
        expect(asked).toEqual([[0, true]]);
      });

      it("tells an export that has no Try again (a clip on its own, or one a restarted app finished) what to do instead", async () => {
        await onChip(DRIVER); // no way to start it again was offered
        await whenExportsSettle();
        render(<ExportCard />);
        expect(
          screen.getByText(
            "The graphics chip stopped this export. Export it again and the processor will be used, which takes longer.",
          ),
        ).toBeVisible();
        expect(screen.queryByRole("button", { name: "try again one.mp4" })).toBeNull();
      });

      it("does not blame the chip for a failure that is the PC's memory: that one still asks for a gentler setting on the same chip", async () => {
        const sub = await onChip(MEMORY);
        const asked: Array<[number, boolean | undefined]> = [];
        offerExportRetry(sub.job_id, async (rung, _failed, options) => {
          asked.push([rung, options.processor]);
          return { ok: true };
        });
        await whenExportsSettle();
        render(<ExportCard />);
        expect(screen.queryByText(/graphics chip stopped/)).toBeNull();
        fireEvent.click(screen.getByRole("button", { name: "try again one.mp4" }));
        await waitFor(() => expect(screen.queryByText("Export stopped")).toBeNull());
        expect(asked).toEqual([[1, undefined]]);
      });
    });

    it("is not offered when there is no way to start that export again", async () => {
      await failing(MEMORY);
      await whenExportsSettle();
      render(<ExportCard />);
      expect(screen.getByText("Export stopped")).toBeVisible();
      expect(screen.queryByRole("button", { name: "try again one.mp4" })).toBeNull();
      expect(screen.queryByText(/Try again uses/)).toBeNull();
    });

    // art-daddy/backlog#792: while Windows will not let the app's own ffmpeg run, every export on that PC ends the same way.
    it("is not offered after Windows blocked the app's own video helper, though that export could be started again: the card says why instead", async () => {
      const sub = await failing(
        "ffmpeg render failed (code=-1): could not start ffmpeg: Eine Anwendungssteuerungsrichtlinie hat diese Datei blockiert. (os error 4551)",
      );
      offerExportRetry(sub.job_id, async () => ({ ok: true }));
      await whenExportsSettle();
      expect(listExportRecords()[0].canRetry, "something could start it again").toBe(true);
      render(<ExportCard />);
      const said = screen.getByTestId("export-card-failure");
      expect(said).toBeVisible();
      expect(said).toHaveTextContent(/^Windows blocked ArtDaddy's video helper on this PC/);
      expect(said).toHaveTextContent(/trying again will not help/);
      expect(screen.queryByRole("button", { name: "try again one.mp4" })).toBeNull();
      expect(screen.queryByText(/^Try again/)).toBeNull();
      expect(screen.queryByRole("button", { name: "save one.mp4 somewhere else" })).toBeNull();
      // it stays until the person has read it
      fireEvent.click(screen.getByRole("button", { name: "dismiss one.mp4" }));
      expect(screen.queryByText("Export stopped")).toBeNull();
    });

    it("says it is starting and cannot be pressed twice while the new export is being started", async () => {
      const sub = await failing(MEMORY);
      let release!: () => void;
      const held = new Promise<void>((resolve) => (release = resolve));
      const asked: number[] = [];
      offerExportRetry(sub.job_id, async (rung) => {
        asked.push(rung);
        await held;
        return { ok: true };
      });
      await whenExportsSettle();
      render(<ExportCard />);
      const button = screen.getByRole("button", { name: "try again one.mp4" });
      fireEvent.click(button);
      await waitFor(() => expect(button).toBeDisabled());
      expect(button).toHaveTextContent("Starting…");
      fireEvent.click(button);
      release();
      await waitFor(() => expect(screen.queryByText("Export stopped")).toBeNull());
      expect(asked).toEqual([1]);
    });

    it("keeps the failed row and says why when the new export was refused, and the button works again", async () => {
      const sub = await failing(MEMORY);
      offerExportRetry(sub.job_id, async () => ({
        ok: false,
        error: "an export to one.mp4 is already queued or running",
      }));
      await whenExportsSettle();
      render(<ExportCard />);
      fireEvent.click(screen.getByRole("button", { name: "try again one.mp4" }));
      expect(
        await screen.findByText(/Could not start again: an export to one.mp4 is already queued/),
      ).toBeVisible();
      expect(screen.getByRole("button", { name: "try again one.mp4" })).toBeEnabled();
      expect(screen.getByText("Export stopped")).toBeVisible();
    });
  });

  // #312: a video another program holds with no sharing cannot even be opened, and the app process says so where it happens.
  describe("a video another program holds open", () => {
    const HELD =
      "the destination file could not be opened [windows 32]: The process cannot access the file because it is being used by another process. (os error 32)";
    const TRY = { name: "try again one.mp4" };
    const SAVE = { name: "save one.mp4 somewhere else" };
    beforeEach(() => picker.pickFolder.mockReset());

    const delivery = () => {
      const jobs = new FakeJobs();
      return { jobs, port: (jobs.delivery = localDeliveryPort(store)) };
    };
    const exportOne = (
      jobs: FakeJobs,
      over: { startAgain?: ExportRetry; retry?: { from: number; to: number } } = {},
    ) =>
      submitExport({
        store,
        supervisor: jobs,
        dependencies: [],
        origin: AGENT,
        destPath: "/out/one.mp4",
        stagePath: "/out/one.mp4.partial",
        filename: "one.mp4",
        run: async () => {
          await fs.writeTextFile("/out/one.mp4.partial", "encoded one.mp4");
          return {};
        },
        ...over,
      });
    /** A film that is made, checked and kept: saving it is refused and the app process does not give it up. */
    async function keptFilm(refusal: string) {
      const { jobs, port } = delivery();
      const list = port.list.bind(port);
      vi.spyOn(port, "list").mockImplementation(async () =>
        (await list()).map((record) => ({ ...record, producer_complete: true })),
      );
      vi.spyOn(port, "publish").mockRejectedValueOnce(refusal);
      vi.spyOn(port, "fail").mockResolvedValueOnce(false);
      const sub = await exportOne(jobs);
      await whenExportsSettle();
      return { port, id: sub.job_id };
    }

    it("says why, with Try again and Save somewhere else, when it is refused before anything renders", async () => {
      const { jobs, port } = delivery();
      vi.spyOn(port, "prepare").mockRejectedValue(HELD);
      const savedTo: Array<string | undefined> = [];
      const startAgain: ExportRetry = async (_rung, _failed, options) => {
        savedTo.push(options.saveTo);
        return { ok: true };
      };
      await expect(exportOne(jobs, { startAgain })).rejects.toThrow("os error 32");
      render(<ExportCard />);
      expect(screen.getByTestId("export-card-failure")).toHaveTextContent(
        plainFailure("storage_unavailable"),
      );
      expect(screen.getByRole("button", TRY)).toBeVisible();
      picker.pickFolder.mockResolvedValueOnce("E:\\Elsewhere");
      fireEvent.click(screen.getByRole("button", SAVE));
      await waitFor(() => expect(screen.queryByText("Export stopped")).toBeNull());
      expect(savedTo).toEqual(["E:\\Elsewhere"]);
    });

    it("adds no row for a refusal another folder would not help, nor for one a Try again met", async () => {
      const { jobs, port } = delivery();
      const startAgain: ExportRetry = async () => ({ ok: true });
      vi.spyOn(port, "prepare")
        .mockRejectedValueOnce("Cannot allocate memory")
        .mockRejectedValueOnce(HELD);
      await expect(exportOne(jobs, { startAgain })).rejects.toThrow("memory");
      await expect(exportOne(jobs, { startAgain, retry: { from: 0, to: 0 } })).rejects.toThrow(
        "os error 32",
      );
      expect(listExportRecords()).toEqual([]);
    });

    it("says on a kept film's card and queue row that it is kept and may be open, and offers another folder", async () => {
      const { id } = await keptFilm(HELD);
      offerExportRetry(id, async () => ({ ok: true }));
      const card = render(<ExportCard />);
      expect(screen.getByTestId("export-card-failure")).toHaveTextContent(
        /kept.*another program has the file open, close it/,
      );
      expect(screen.getByRole("button", TRY)).toBeVisible();
      expect(screen.getByRole("button", SAVE)).toBeVisible();
      expect(screen.getByText(SAVE_KEPT_ELSEWHERE_LINE)).toBeVisible();
      card.unmount();
      render(<ExportQueuePane />);
      expect(screen.getByText(KEPT_FILM_LINE)).toBeVisible();
    });

    // art-daddy/backlog#1192: nothing starts again for a kept film, it is only saved there.
    it.each([
      [
        "the folder for the finished file could not be used [windows 5]: Access is denied. (os error 5)",
        "Couldn't save there: that folder doesn't accept new files. Choose another one.",
      ],
      [
        "the folder for the finished file could not be used [windows 112]: There is not enough space on the disk. (os error 112)",
        `Couldn't save there: ${plainFailure("storage_full")}`,
      ],
      [
        "an export to one.mp4 is already queued or running",
        "Could not save there: an export to one.mp4 is already queued or running",
      ],
    ])("says a kept film's copy couldn't be saved there (%s)", async (error, said) => {
      const { port, id } = await keptFilm(HELD);
      offerExportRetry(id, async () => ({ ok: true }));
      vi.spyOn(port, "prepare").mockRejectedValue(error);
      picker.pickFolder.mockResolvedValueOnce("E:\\Elsewhere");
      render(<ExportCard />);
      fireEvent.click(screen.getByRole("button", SAVE));
      expect(await screen.findByText(said)).toBeVisible();
    });

    it("puts a kept film away while it is copied to another folder, and gives it up only once that copy is saved", async () => {
      const { port, id } = await keptFilm(HELD);
      offerExportRetry(id, async () => ({ ok: true }));
      const runs: Array<{ fails: boolean; finish: () => void }> = [];
      vi.spyOn(port, "copy").mockImplementation(async (next) => {
        const gate = gated();
        const run = { fails: false, finish: gate.open };
        runs.push(run);
        await gate.wait();
        if (run.fails) throw new Error("Cannot allocate memory");
        // This test filesystem has no copy of its own.
        const { stage_path, source } = (await port.list()).find((i) => i.id === next)!;
        await fs.writeTextFile(
          stage_path,
          await fs.readTextFile((source as { path: string }).path),
        );
      });
      picker.pickFolder.mockResolvedValue("/elsewhere");
      render(<ExportCard />);
      fireEvent.click(screen.getByRole("button", SAVE));
      await waitFor(() => expect(screen.queryByText(KEPT_FILM_LINE)).toBeNull());
      await waitFor(() => expect(runs).toHaveLength(1));
      // "Clear finished" does not drop the row out of sight: it comes back when the copy fails.
      act(() => clearFinishedExports());
      runs[0].fails = true;
      runs[0].finish();
      expect(await screen.findByText(KEPT_FILM_LINE)).toBeVisible();

      fireEvent.click(screen.getByRole("button", SAVE));
      await waitFor(() => expect(screen.queryByText(KEPT_FILM_LINE)).toBeNull());
      await waitFor(() => expect(runs).toHaveLength(2));
      expect((await port.list()).find((intent) => intent.id === id)?.state).toBe("verified");
      runs[1].finish();
      await waitFor(() => expect(listExportRecords().map((r) => r.job_id)).not.toContain(id));
      expect((await port.list()).find((intent) => intent.id === id)?.state).toBe("cancelled");
      expect(await fs.readTextFile("/elsewhere/one.mp4")).toBe("encoded one.mp4");
      expect(await fs.exists("/out/one.mp4.partial")).toBe(false);
      await expect(start("one.mp4", async () => {})).resolves.toBeTruthy();
    });
  });

  describe("only the open project's exports", () => {
    it("does not show another project's export, and shows it when that project is open", async () => {
      const otherFs = new ExportMemFs();
      const other = new ProjectStoreAccess("/other", otherFs);
      const g = gated();
      await start("theirs.mp4", g.wait, { store: other, fs: otherFs });
      const { container } = render(<ExportCard />);
      expect(container).toBeEmptyDOMElement();
      act(() => useEditor.setState({ projectId: "q", store: other }));
      expect(screen.getByText("Exporting “theirs.mp4”")).toBeVisible();
      g.open();
    });
  });

  describe("a question that needs the person", () => {
    const questionOf = (reasons: string[], over: { movable?: boolean } = {}) =>
      planQuestions({
        via: "chat",
        count: 1,
        reasons: new Set(reasons) as never,
        spaceNeededBytes: 3.4e9,
        destinationFreeBytes: 1.2e9,
        scratchFreeBytes: 2e9,
        destinationShort: true,
        scratchShort: false,
        drive: "D:",
        movable: over.movable ?? false,
        seconds: 1500,
        secondsGuessed: false,
        executionLimitSeconds: 28_800,
      })[0];
    const question = () => questionOf(["disk_shortage"]);
    const putAway = () =>
      act(() => void setQuestionHidden(useExportQuestions.getState().open!.id, true));
    // The app mounts the dialog, which is what asks. The card carries the question only once the person
    // puts the dialog away: the dialog is modal, so a card under it could never be clicked.
    beforeEach(async () => {
      mountQuestionHost();
    });

    it("is not shown while the dialog is showing it", async () => {
      const { container } = render(<ExportCard />);
      void askQuestion(question(), { projectDir: "/proj" });
      await act(async () => undefined);
      expect(screen.queryByRole("group", { name: "export question" })).toBeNull();
      expect(container).toBeEmptyDOMElement();
    });

    it("is shown in short form with the same buttons once the dialog is put away, and answering there answers it for everyone", async () => {
      render(<ExportCard />);
      const outcome = askQuestion(question(), { projectDir: "/proj" });
      await act(async () => undefined);
      putAway();
      const box = await screen.findByRole("group", { name: "export question" });
      expect(within(box).getByText("Not enough space for the exported file")).toBeVisible();
      expect(within(box).getByText(/Needed about 3\.4 GB/)).toBeVisible();
      expect(within(box).getByText(/Free on D: about 1\.2 GB/)).toBeVisible();
      fireEvent.click(within(box).getByRole("button", { name: "Continue" }));
      expect(await outcome).toMatchObject({ answer: "continue", by: "card" });
      expect(screen.queryByRole("group", { name: "export question" })).toBeNull();
    });

    it("offers Start anyway where the dialog does, and Cancel as a quiet way out", async () => {
      render(<ExportCard />);
      const outcome = askQuestion(question(), { projectDir: "/proj" });
      await act(async () => undefined);
      putAway();
      const box = await screen.findByRole("group", { name: "export question" });
      fireEvent.click(within(box).getByRole("button", { name: "Start anyway" }));
      expect(await outcome).toMatchObject({ answer: "start_anyway", by: "card" });
    });

    it("has a way back to the dialog, which shows the same question again", async () => {
      render(<ExportCard />);
      void askQuestion(question(), { projectDir: "/proj" });
      await act(async () => undefined);
      putAway();
      const box = await screen.findByRole("group", { name: "export question" });
      fireEvent.click(within(box).getByRole("button", { name: "Show dialog" }));
      expect(useExportQuestions.getState().open).toMatchObject({ hidden: false });
      expect(screen.queryByRole("group", { name: "export question" })).toBeNull();
    });

    it("has its buttons in the order the question lists them, whatever the question", async () => {
      render(<ExportCard />);
      for (const reasons of [["disk_shortage"], ["long"], ["outside_promise"]]) {
        const q = questionOf(reasons);
        act(() => void askQuestion(q, { projectDir: "/proj" }));
        putAway();
        const box = await screen.findByRole("group", { name: "export question" });
        const shown = within(box)
          .getAllByRole("button")
          .map((button) => button.textContent)
          .filter((text) => text !== "Show dialog");
        expect(shown).toEqual(answerButtons(q).map((button) => button.label));
        act(() => void answerQuestion(useExportQuestions.getState().open!.id, "cancel", "card"));
      }
    });

    it("brings the dialog back when the chat is closed with the question put away (nothing is left to carry it)", async () => {
      const view = render(<ExportCard />);
      void askQuestion(question(), { projectDir: "/proj" });
      await act(async () => undefined);
      putAway();
      expect(useExportQuestions.getState().open).toMatchObject({ hidden: true });
      view.unmount();
      expect(useExportQuestions.getState().open).toMatchObject({ hidden: false, canHide: false });
    });

    it("does not show another project's question, and cannot be asked to put it away", async () => {
      const { container } = render(<ExportCard />);
      void askQuestion(question(), { projectDir: "/somewhere/else" });
      await act(async () => undefined);
      expect(container).toBeEmptyDOMElement();
      expect(useExportQuestions.getState().open?.canHide).toBe(false);
    });

    // The Save to box (S3b): the same row as the dialog's, from the same record, so a pick made in either
    // is the one either Continue carries.
    describe("with the Save to box", () => {
      const boxed = () => questionOf(["disk_shortage"], { movable: true });
      const askBoxed = (folderNow: string | undefined = "D:/Videos") =>
        askQuestion(boxed(), { projectDir: "/proj", folderNow });
      beforeEach(() => picker.pickFolder.mockReset());

      it("shows where the video goes now with a Browse button, and no such row on a question without the box", async () => {
        render(<ExportCard />);
        const outcome = askBoxed();
        await act(async () => undefined);
        putAway();
        let box = await screen.findByRole("group", { name: "export question" });
        const row = within(box).getByRole("group", { name: "Save to" });
        expect(within(row).getByText("D:\\Videos")).toBeVisible();
        expect(within(row).getByRole("button", { name: /Browse/ })).toBeVisible();
        act(() => void answerQuestion(useExportQuestions.getState().open!.id, "cancel", "card"));
        await outcome;
        void askQuestion(questionOf(["disk_shortage"]), {
          projectDir: "/proj",
          folderNow: "D:/Videos",
        });
        await act(async () => undefined);
        putAway();
        box = await screen.findByRole("group", { name: "export question" });
        expect(within(box).queryByRole("group", { name: "Save to" })).toBeNull();
      });

      it("shows the pick the dialog already had, and Continue here carries it", async () => {
        render(<ExportCard />);
        const outcome = askBoxed();
        await act(async () => undefined);
        act(() => void chooseQuestionFolder(useExportQuestions.getState().open!.id, "E:\\Else"));
        putAway();
        const box = await screen.findByRole("group", { name: "export question" });
        expect(within(box).getByText("E:\\Else")).toBeVisible();
        expect(within(box).queryByText("D:\\Videos")).toBeNull();
        fireEvent.click(within(box).getByRole("button", { name: "Continue" }));
        expect(await outcome).toMatchObject({ answer: "continue", by: "card", folder: "E:\\Else" });
      });

      it("has a Browse that works here too, and a pick made here is the one the dialog would show", async () => {
        picker.pickFolder.mockResolvedValueOnce("E:\\Picked");
        render(<ExportCard />);
        void askBoxed();
        await act(async () => undefined);
        putAway();
        const box = await screen.findByRole("group", { name: "export question" });
        fireEvent.click(within(box).getByRole("button", { name: /Browse/ }));
        expect(await within(box).findByText("E:\\Picked")).toBeVisible();
        expect(picker.pickFolder).toHaveBeenCalledWith(expect.any(String), "D:/Videos");
        expect(useExportQuestions.getState().open?.folder).toEqual({
          now: "D:/Videos",
          picked: "E:\\Picked",
        });
      });

      it("does not offer Start anyway once another folder is picked", async () => {
        render(<ExportCard />);
        void askBoxed();
        await act(async () => undefined);
        putAway();
        let box = await screen.findByRole("group", { name: "export question" });
        expect(within(box).getByRole("button", { name: "Start anyway" })).toBeVisible();
        act(() => void chooseQuestionFolder(useExportQuestions.getState().open!.id, "E:\\Else"));
        box = await screen.findByRole("group", { name: "export question" });
        expect(within(box).queryByRole("button", { name: "Start anyway" })).toBeNull();
      });

      it("lets the person take a pick back on the card too: Undo, and Start anyway returns", async () => {
        render(<ExportCard />);
        const outcome = askBoxed();
        await act(async () => undefined);
        act(() => void chooseQuestionFolder(useExportQuestions.getState().open!.id, "E:\\Else"));
        putAway();
        const box = await screen.findByRole("group", { name: "export question" });
        fireEvent.click(within(box).getByRole("button", { name: "Undo" }));
        expect(await within(box).findByText("D:\\Videos")).toBeVisible();
        expect(within(box).queryByRole("button", { name: "Undo" })).toBeNull();
        expect(within(box).getByRole("button", { name: "Start anyway" })).toBeVisible();
        fireEvent.click(within(box).getByRole("button", { name: "Continue" }));
        expect((await outcome) as object).not.toHaveProperty("folder");
      });
    });
  });

  describe("exports that overlap: one is still being checked while the next one renders", () => {
    it("shows each with its own line and bar, so neither is hidden and neither is left on 'Working…'", async () => {
      vi.useFakeTimers({ now: FAKE_NOW, toFake: ["Date"] });
      const jobs = new FakeJobs();
      let finishCheck!: () => void;
      const checking = new Promise<void>((resolve) => (finishCheck = resolve));
      gates.push(() => finishCheck());
      let finishSecond!: () => void;
      const secondRuns = new Promise<void>((resolve) => (finishSecond = resolve));
      gates.push(() => finishSecond());
      let secondQueued!: () => void;
      const queued = new Promise<void>((resolve) => (secondQueued = resolve));
      const block = (frame: number, outMs: number) =>
        `frame=${frame}\nfps=30\nout_time_us=${outMs * 1000}\nspeed=1.0x\nprogress=continue\n`;
      const spec = (name: string, run: (id: string) => Promise<void>) => ({
        store,
        supervisor: jobs,
        dependencies: [],
        origin: AGENT,
        destPath: `/out/${name}`,
        stagePath: `/out/${name}.partial`,
        filename: name,
        run: async (_signal: AbortSignal, id: string) => {
          await jobs.submit({ id, lane: "measurement", program: "ffmpeg", args: [], meta: {} });
          await run(id);
          await fs.writeTextFile(`/out/${name}.partial`, `encoded ${name}`);
          return {};
        },
      });
      const first = await submitExport(
        spec("first.mp4", async (id) => {
          jobs.stdout(id, block(1800, 60_000));
          act(() =>
            useExportJob.getState().update({ fraction: 1, etaSec: 0, frame: 1800, speed: 1 }),
          );
          await queued; // the second is waiting behind it in the supervisor's line
          jobs.exit(id, 0, ""); // the render is over: the second starts while this file is checked
          await checking;
        }),
      );
      const second = await submitExport(
        spec("second.mp4", async (id) => {
          secondQueued();
          await vi.waitFor(() => expect(jobs.started).toContain(id));
          jobs.stdout(id, block(180, 6_000));
          // A render of 200 s in all, reporting every second for 40 s: 20 % made, 160 s left, said as the nearest minute.
          playSteady(
            (r) =>
              act(() =>
                useExportJob
                  .getState()
                  .update({ fraction: r.fraction, etaSec: 90, frame: r.frame, speed: 1 }),
              ),
            { total: 200, from: 1, to: 40, origin: Date.now() },
          );
          await secondRuns;
          jobs.exit(id, 0, "");
        }),
      );
      await vi.waitFor(() => expect(useExportJob.getState().live?.jobId).toBe(second.job_id));
      await vi.waitFor(() => expect(useExportJob.getState().live?.fraction).toBe(0.2));
      expect(first.job_id).not.toBe(second.job_id);

      render(<ExportCard />);
      expect(screen.getByText("Exporting “first.mp4”")).toBeVisible();
      expect(screen.getByText("Exporting “second.mp4”")).toBeVisible();
      expect(screen.getAllByTestId("export-card-status").map((line) => line.textContent)).toEqual([
        "Checking the file",
        "Rendering and encoding · 20% · about 3 min left",
      ]);
      const bars = screen.getAllByRole("progressbar");
      expect(bars.map((bar) => bar.getAttribute("aria-valuenow"))).toEqual(["100", "20"]);
      finishCheck();
      finishSecond();
    });
  });

  it("says how long the export itself took, not how long it waited in line behind another", async () => {
    vi.useFakeTimers({ now: 5_000_000, toFake: ["Date", "setInterval", "clearInterval"] });
    const g = gated();
    await start("one.mp4", g.wait);
    await start("two.mp4", async () => {
      vi.setSystemTime(5_000_000 + 100_000 + 5_000); // five seconds of its own
    });
    vi.setSystemTime(5_000_000 + 100_000); // it waited behind the first for 100 s
    g.open();
    await whenExportsSettle();
    render(<ExportCard />);
    expect(screen.getByText("Exported “two.mp4”")).toBeVisible();
    expect(screen.getByText("Took 5 s")).toBeVisible();
  });

  it("says it is working, without made-up numbers, when the live feed is not there (an export that just began)", async () => {
    const g = gated();
    await start("one.mp4", g.wait);
    render(<ExportCard />);
    act(() => useExportJob.setState({ live: null }));
    expect(screen.getByText("Exporting “one.mp4”")).toBeVisible();
    expect(status()).toBe("Working…");
    expect(screen.getByRole("progressbar")).not.toHaveAttribute("aria-valuenow");
    g.open();
  });
});
