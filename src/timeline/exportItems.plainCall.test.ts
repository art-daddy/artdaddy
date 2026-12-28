// A plain `export` call from an assistant (nothing named but where the file goes) starts where the Export window would open on this PC: the owner's rule of 23 Dec 2026 (exportStart.ts, the one
// rule for both). Through the real tool, queue and record on an in-memory project, with the app process played by FakeJobs. Most cases set the two estimates (`choiceEstimates`) so each row of the
// rule is reached on purpose; one case leaves the real estimator to read a project this PC has measured. Nothing runs ffmpeg, reaches a vendor or uses the network.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { __resetExportFlags, __setExportFlag, __setHeldOffByBuild } from "../api/exportFlags";
import { __setExportConfirmationForTests } from "../lib/confirm";
import * as host from "../platform/host";
import { useAuth } from "../store/auth";
import { useExportJob } from "../store/exportJob";
import {
  __resetExportQuestions,
  answerQuestion,
  chooseQuestionFolder,
  mountQuestionHost,
  useExportQuestions,
} from "../store/exportQuestionHost";
import { flush, longProject, setupExport, type Any, type ExportRig } from "../test/chipExportKit";
import { resetTestDocuments } from "../test/timelineKit";
import { agentToolContext } from "../tools/agentStore";
import { _resetAppCaches } from "../tools/appCache";
import type { ClientToolContext } from "../tools/context";
import { endProjectSession } from "../tools/coordinator";
import { __resetProjectJobs } from "../tools/genJobs";
import { __resetJobSupervisor } from "../tools/jobSupervisor";
import { __resetWorkGate } from "../tools/workGate";
import { findChip } from "./chipTest";
import type { ChoiceEstimates } from "./exportEstimates";
import { __resetPlainCallAsks, exportToolCall } from "./exportItems";
import { describeExportTime, type ExportCalibration } from "./exportOptions";
import {
  __resetExportQueue,
  cancelExport,
  exportsInFlight,
  listExportRecords,
  stopExportsForQuit,
  whenExportEnds,
  whenExportsSettle,
  whenExportTelemetrySettles,
} from "./exportQueue";
import { ASKED_FOR_MS, CHOOSE_NOTE } from "./exportStart";
import { setCanvasTool } from "./ops";
import { addClipsTool } from "./placement";

// What the queue sends the server for each settled export stays here; it is never sent.
vi.mock("../api/exportEvents", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../api/exportEvents")>()),
  reportExport: async () => undefined,
}));
// No graphics chip: every export here is on the processor.
vi.mock("./chipTest", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./chipTest")>()),
  findChip: vi.fn(async () => ({ chip: null, events: [] })),
  markChipSuspect: vi.fn(),
}));
vi.mock("./brandRecovery", () => ({ recoverBrandAsset: async () => null }));
// The two estimates the rule reads: the test's own where it sets them, else the real estimator's; `fail` makes the look throw, `gate` holds it open.
const forced = vi.hoisted(() => ({
  estimates: null as null | { quality: number | null; fast: number | null; guessed?: boolean },
  fail: false,
  gate: null as null | { entered: () => void; opened: Promise<void> },
}));
vi.mock("./exportEstimates", async (importOriginal) => {
  const real = await importOriginal<typeof import("./exportEstimates")>();
  return {
    ...real,
    choiceEstimates: vi.fn(
      async (...args: Parameters<typeof real.choiceEstimates>): Promise<ChoiceEstimates | null> => {
        const gate = forced.gate;
        if (gate !== null) {
          forced.gate = null;
          gate.entered();
          await gate.opened;
        }
        if (forced.fail) throw new Error("the look failed");
        const set = forced.estimates;
        if (set === null) return real.choiceEstimates(...args);
        const guessed = set.guessed ?? false;
        return {
          quality: { seconds: set.quality, guessed, finalBytes: null },
          fast: { seconds: set.fast, guessed, finalBytes: null },
        };
      },
    ),
  };
});

let current: ExportRig | null = null;

/** Ends every job a world started and leaves nothing behind for the next one. */
async function finish(t: ExportRig): Promise<void> {
  for (const spec of t.jobs.submitted) cancelExport(spec.id);
  await Promise.all(t.jobs.submitted.map((spec) => whenExportEnds(spec.id)));
  await whenExportsSettle();
  await whenExportTelemetrySettles();
  await resetTestDocuments();
  __resetExportQueue();
  __resetProjectJobs();
  __resetJobSupervisor();
  _resetAppCaches();
  __resetWorkGate();
  useExportJob.setState({ calibrations: [] });
  if (current === t) current = null;
}

/** Holds the next look at the estimates: `entered` once a call has reached it, `open` lets it answer. */
function holdTheLook(): { entered: Promise<void>; open: () => void } {
  let enter!: () => void;
  let open!: () => void;
  const entered = new Promise<void>((resolve) => (enter = resolve));
  forced.gate = { entered: enter, opened: new Promise<void>((resolve) => (open = resolve)) };
  return { entered, open };
}

beforeEach(() => {
  forced.estimates = null;
  forced.fail = false;
  forced.gate = null;
  __resetPlainCallAsks();
  __resetExportFlags();
  __setHeldOffByBuild(false);
  __setExportFlag("quick_route", true);
  useAuth.setState({ profile: null });
  useExportJob.setState({ calibrations: [], modeRowOnScreen: null });
  useExportJob.getState().setEngine("file-sequence-v1");
  vi.mocked(findChip).mockClear();
});
afterEach(async () => {
  if (current) await finish(current);
  __setExportConfirmationForTests(null);
  __resetExportFlags();
  __setHeldOffByBuild(null);
  useExportJob.setState({ calibrations: [], modeRowOnScreen: null });
  useExportJob.getState().setEngine("auto");
});

/** A project of this canvas (or one already made), and the tool called the way an assistant calls it. */
async function world(canvas: { w: number; h: number } | null, rig?: ExportRig) {
  if (current) await finish(current);
  const t = rig ?? (await setupExport());
  current = t;
  const base: ClientToolContext = { store: t.store, runner: t.nextPage().runner };
  const setCanvas = async (size: { w: number; h: number }) => {
    const set = await setCanvasTool({ width: size.w, height: size.h, fps: 30 }, base);
    if (set.ok === false) throw new Error(`the canvas was not set: ${JSON.stringify(set)}`);
  };
  if (canvas !== null) await setCanvas(canvas);
  const call = async (
    args: Record<string, unknown>,
    extra: Partial<ClientToolContext> = {},
    signal: AbortSignal = new AbortController().signal,
  ): Promise<Any> =>
    (await exportToolCall(args, agentToolContext({ ...base, ...extra }, signal))) as Any;
  /** Nothing was handed to the app process and nothing is on the list. */
  const nothingStarted = async () => {
    await flush(20);
    expect(t.jobs.submitted).toEqual([]);
    expect(listExportRecords()).toEqual([]);
  };
  return { ...t, base, setCanvas, call, nothingStarted };
}

/** The calibration the app records for the export it just made, which is then cancelled: earlier exports are copies of it. */
async function measuredExport(
  t: Awaited<ReturnType<typeof world>>,
  mode: "quality" | "fast" = "quality",
): Promise<ExportCalibration> {
  expect(await t.call({ mode, output_path: "D:/Videos/seed.mp4" })).toMatchObject({
    ok: true,
  });
  await flush();
  const [spec] = t.jobs.submitted;
  cancelExport(spec.id);
  await whenExportsSettle();
  return (spec.meta.telemetry as { calibration: ExportCalibration }).calibration;
}

const HD = { w: 1920, h: 1080 };
const UHD = { w: 3840, h: 2160 };

describe("a plain call starts where the Export window opens", () => {
  it("asks once, in the app and over MCP, where Quality would take 5 minutes or more at 1080p: nothing starts, both times and sizes come back; the next plain call starts Quality", async () => {
    forced.estimates = { quality: 12 * 60, fast: 6 * 60, guessed: true };
    const t = await world(HD);
    const asked = {
      ok: true,
      status: "choose",
      choices: [
        { mode: "quality", size: "1920x1080", time: "about 12 min", guessed: true },
        { mode: "fast", size: "1280x720", time: "about 6 min", guessed: true },
      ],
      note: CHOOSE_NOTE,
    };
    expect(await t.call({ output_dir: "C:/Users/test/Downloads" })).toEqual(asked);
    await t.nothingStarted();
    __resetPlainCallAsks();
    expect(await t.call({}, { surface: "mcp" })).toEqual(asked);
    await t.nothingStarted();

    const started = await t.call({});
    expect(started).toMatchObject({ ok: true, mode: "quality", size: "1920x1080" });
    expect(listExportRecords().map((row) => row.job_id)).toEqual([started.job_id]);
  });

  it("starts Fast for a 4K project whose Quality export takes over a minute, with the size it makes, and Quality where it takes a minute or less", async () => {
    forced.estimates = { quality: 2 * 60, fast: 50 };
    const fast = await world(UHD);
    expect(await fast.call({})).toMatchObject({ ok: true, mode: "fast", size: "1920x1080" });

    forced.estimates = { quality: 60, fast: 25 };
    const quality = await world(UHD);
    expect(await quality.call({})).toMatchObject({ ok: true, mode: "quality", size: "3840x2160" });
  });

  it("asks once about a 4K project of 5 minutes or more in Quality, then starts Fast", async () => {
    forced.estimates = { quality: 15 * 60, fast: 7 * 60 };
    const t = await world(UHD);
    const asked = await t.call({});
    expect(asked).toMatchObject({ ok: true, status: "choose" });
    expect(asked.choices.map((c: Any) => [c.mode, c.size, c.time, c.guessed])).toEqual([
      ["quality", "3840x2160", "about 15 min", false],
      ["fast", "1920x1080", "about 7 min", false],
    ]);
    await t.nothingStarted();
    expect(await t.call({})).toMatchObject({ ok: true, mode: "fast", size: "1920x1080" });
  });

  it("never asks a call that names its mode, and such a call ends the mark: the next plain call is asked again", async () => {
    forced.estimates = { quality: 12 * 60, fast: 6 * 60 };
    const t = await world(HD);
    expect(await t.call({})).toMatchObject({ status: "choose" });
    // Each to its own file: a second export to a file still being made is refused as busy, whatever its mode.
    expect(await t.call({ mode: "quality", output_path: "D:/Videos/q.mp4" })).toMatchObject({
      ok: true,
      mode: "quality",
    });
    expect(await t.call({})).toMatchObject({ status: "choose" });
    expect(await t.call({ mode: "fast", output_path: "D:/Videos/f.mp4" })).toMatchObject({
      ok: true,
      mode: "fast",
      size: "1280x720",
    });
    expect(listExportRecords()).toHaveLength(2);
  });

  it("asks again once half an hour has passed, and not before", async () => {
    forced.estimates = { quality: 12 * 60, fast: 6 * 60 };
    const t = await world(HD);
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    try {
      expect(await t.call({})).toMatchObject({ status: "choose" });
      clock.mockReturnValue(now + ASKED_FOR_MS);
      expect(await t.call({})).toMatchObject({ status: "choose" });
      await t.nothingStarted();
      clock.mockReturnValue(now + 2 * ASKED_FOR_MS - 1);
      expect(await t.call({})).toMatchObject({ ok: true, mode: "quality", size: "1920x1080" });
    } finally {
      clock.mockRestore();
    }
  });

  it("leaves the window's own call and a call with the choice switched off as they came: Quality, never asked", async () => {
    forced.estimates = { quality: 12 * 60, fast: 6 * 60 };
    const window = await world(UHD);
    expect(await window.call({}, { exportRoute: { route: "standard" } })).toMatchObject({
      ok: true,
      mode: "quality",
      size: "3840x2160",
    });

    __setExportFlag("quick_route", false);
    const off = await world(UHD);
    expect(await off.call({})).toMatchObject({ ok: true, size: "3840x2160" });
  });

  it("starts a call whose look at the estimates fails by the size alone, as the window opens: Fast for 4K, Quality for 1080p, never asked", async () => {
    forced.fail = true;
    const big = await world(UHD);
    expect(await big.call({})).toMatchObject({ ok: true, mode: "fast", size: "1920x1080" });
    const hd = await world(HD);
    expect(await hd.call({})).toMatchObject({ ok: true, mode: "quality", size: "1920x1080" });
  });

  it("refuses the exporter's older names at the door, never asks about them", async () => {
    forced.estimates = { quality: 12 * 60, fast: 6 * 60 };
    const t = await world(HD);
    for (const args of [{ resolution: "720p" }, { quality: "high" }, { fps: 24 }])
      expect(await t.call(args), JSON.stringify(args)).toMatchObject({
        ok: false,
        error: expect.stringMatching(/Nothing was exported\.$/),
      });
    await t.nothingStarted();
  });

  it("reads this PC's history as the export card does: the corrected time, not the slowest run, says whether it asks and what it quotes", async () => {
    // The kit's project (2 s, vertical 1080x1920) measured on the normal setting (`faster_x264` off, so a long export keeps it; `estimate_v2` off, as this build ships it). The card's time is the
    // middle of the three runs; the older decision estimate is the slowest one, twenty minutes. The export is long on that estimate, so the queue asks the person before it starts: they continue.
    __setExportFlag("faster_x264", false);
    __setExportFlag("estimate_v2", false);
    __setExportConfirmationForTests(async () => "continue");
    const measuredAt = async (...seconds: number[]) => {
      if (current) await finish(current);
      const rig = await longProject(null);
      const [, measured] = useExportJob.getState().calibrations;
      const t = await world(null, rig);
      useExportJob.setState({
        calibrations: seconds.map((s) => ({ ...measured, elapsedSeconds: s, paceSeconds: s })),
      });
      return t;
    };

    const slow = await measuredAt(360, 420, 1200);
    const asked = await slow.call({});
    expect(asked).toMatchObject({ ok: true, status: "choose" });
    expect(asked.choices[0]).toEqual({
      mode: "quality",
      size: "1080x1920",
      time: "about 7 min",
      guessed: false,
    });
    expect(await slow.call({})).toMatchObject({ ok: true, mode: "quality" });
    expect(listExportRecords()[0].expected?.seconds).toBe(420);

    // Two minutes on the card, though the slowest run took twenty: no question, Quality starts.
    const quick = await measuredAt(100, 120, 1200);
    expect(await quick.call({})).toMatchObject({ ok: true, mode: "quality" });
    expect(listExportRecords()[0].expected?.seconds).toBe(120);
  });

  it.each(["app", "mcp"] as const)(
    "asks a call about a long export only where the window's time is long too, and says that time, not the slowest run's (art-daddy/artdaddy#255, F1), %s",
    async (surface) => {
      __setExportFlag("estimate_v2", false);
      const asked: string[] = [];
      __setExportConfirmationForTests(async (message) => {
        asked.push(message);
        return "continue";
      });
      forced.estimates = { quality: 120, fast: 30 };
      const t = await world(UHD);
      const seed = await measuredExport(t, "fast");
      const took = (...seconds: number[]) =>
        useExportJob.setState({
          calibrations: seconds.map((elapsedSeconds) => ({
            ...seed,
            elapsedSeconds,
            finalBytes: 20_000_000,
            timing: "watched" as const,
          })),
        });
      // A PC whose limits are known, so that the check may raise a long or slow export (without them it says only that the time is unknown).
      const GiB = 1024 ** 3;
      const pc = vi.spyOn(host, "resolveExportResources").mockImplementation(async () => ({
        total_memory_bytes: 16 * GiB,
        available_memory_bytes: 12 * GiB,
        scratch_free_bytes: 500 * GiB,
        destination_free_bytes: 500 * GiB,
        local_fast_candidate: false,
        budgets: { memoryBytes: 8 * GiB, temporaryBytes: 18 * GiB, executionSeconds: 28_800 },
      }));
      // The app's chat gives its call an origin; an MCP call says only its surface.
      const call = async (args: Record<string, unknown>): Promise<Any> =>
        (await exportToolCall(
          args,
          agentToolContext(
            { ...t.base, surface },
            new AbortController().signal,
            surface === "app" ? { chatSessionId: "t1", branchId: 0, executionId: 1 } : undefined,
          ),
        )) as Any;
      try {
        // The 2 s project's Fast exports: the window says 2 s, though the slowest run took 5 minutes. Neither a plain call nor
        // `mode: 'fast'` is asked.
        took(1, 2, 300);
        for (const [i, args] of [{}, { mode: "fast" }].entries()) {
          const reply = await call({ ...args, output_path: `D:/Videos/short${i}.mp4` });
          expect(reply).toMatchObject({ ok: true, mode: "fast" });
          const row = listExportRecords().find((one) => one.job_id === reply.job_id);
          expect(row?.expected?.seconds).toBe(2);
        }
        expect(asked).toEqual([]);

        // Where the window's time is long too, the call is still asked, and told the window's time. An MCP call is answered as soon
        // as it must wait on the person: the export is let in once they continue.
        took(150, 200, 1200);
        await call({ mode: "fast", output_path: "D:/Videos/long.mp4" });
        await vi.waitFor(() =>
          expect(listExportRecords().map((one) => one.filename)).toContain("long.mp4"),
        );
        expect(asked).toHaveLength(1);
        expect(asked[0]).toContain("This export will take a while");
        expect(asked[0]).toContain(
          `Estimated time: ${describeExportTime(200)} (from earlier exports on this PC)`,
        );
      } finally {
        pc.mockRestore();
      }
    },
  );
});

describe("the choice is made for the picture the export renders, and a call that stops leaves no trace", () => {
  const SURFACES = ["app", "mcp"] as const;

  it.each(SURFACES)(
    "takes one picture for the choice and the render: a 4K canvas made 1080p while the estimates are read never ends in a 720p file (%s)",
    async (surface) => {
      forced.estimates = { quality: 2 * 60, fast: 40 };
      const t = await world(UHD);
      const look = holdTheLook();
      const request = t.call({}, { surface });
      await look.entered;
      await t.setCanvas(HD);
      look.open();
      expect(await request).toMatchObject({ ok: true, mode: "fast", size: "1920x1080" });
      await flush();
      expect(t.jobs.submitted[0]?.meta.plan).toMatchObject({
        output: { width: 1920, height: 1080 },
      });
    },
  );

  it.each(SURFACES)(
    "asks nothing on behalf of a call stopped while the estimates are read: the next plain call asks (%s)",
    async (surface) => {
      forced.estimates = { quality: 12 * 60, fast: 6 * 60 };
      const t = await world(UHD);
      const stop = new AbortController();
      const look = holdTheLook();
      const stopped = t.call({}, { surface }, stop.signal);
      await look.entered;
      stop.abort();
      look.open();
      expect(await stopped).toMatchObject({ ok: false });
      await t.nothingStarted();
      expect(await t.call({}, { surface })).toMatchObject({ status: "choose" });
    },
  );

  it.each(SURFACES)(
    "counts as preparing while the estimates are read, so a quit sees it and stops it (%s)",
    async (surface) => {
      forced.estimates = { quality: 12 * 60, fast: 6 * 60 };
      const t = await world(UHD);
      const look = holdTheLook();
      const request = t.call({}, { surface });
      await look.entered;
      expect(exportsInFlight()).toBe(true);
      const quitting = stopExportsForQuit();
      await flush();
      look.open();
      await quitting;
      expect(await request).toMatchObject({ ok: false });
      await t.nothingStarted();
      expect(await t.call({}, { surface })).toMatchObject({ status: "choose" });
    },
  );

  it.each(SURFACES)(
    "asks nothing about a project closed while the estimates are read: the next plain call asks (%s)",
    async (surface) => {
      forced.estimates = { quality: 12 * 60, fast: 6 * 60 };
      const t = await world(UHD);
      const look = holdTheLook();
      const request = t.call({}, { surface });
      await look.entered;
      endProjectSession(t.store.projectDir);
      look.open();
      expect(await request).toMatchObject({ ok: false });
      await t.nothingStarted();
      const reopened = t.nextPage().store;
      expect(await t.call({}, { surface, store: reopened })).toMatchObject({ status: "choose" });
    },
  );

  it("keeps the question it asked when a later plain call is stopped: the one after starts, not asked again", async () => {
    forced.estimates = { quality: 12 * 60, fast: 6 * 60 };
    const t = await world(HD);
    expect(await t.call({})).toMatchObject({ status: "choose" });
    const stop = new AbortController();
    const look = holdTheLook();
    const stopped = t.call({}, {}, stop.signal);
    await look.entered;
    stop.abort();
    look.open();
    expect(await stopped).toMatchObject({ ok: false });
    await t.nothingStarted();
    expect(await t.call({})).toMatchObject({ ok: true, mode: "quality" });
  });

  it("never asks an export the person moved to another folder, and chooses for the picture it renders there", async () => {
    forced.estimates = { quality: 30, fast: 20 };
    const t = await world(HD);
    const seed = await measuredExport(t);
    // This PC's exports say the file is large, and there is no room for it where it goes; there is in D:/Elsewhere.
    useExportJob.setState({
      calibrations: [{ ...seed, elapsedSeconds: 30, finalBytes: 500_000_000, temporaryBytes: 0 }],
    });
    const GiB = 1024 ** 3;
    const room = vi.spyOn(host, "resolveExportResources").mockImplementation(async (folder) => ({
      total_memory_bytes: 16 * GiB,
      available_memory_bytes: 12 * GiB,
      scratch_free_bytes: 500 * GiB,
      destination_free_bytes: folder.startsWith("D:/Elsewhere") ? 500 * GiB : 1,
      local_fast_candidate: false,
      budgets: { memoryBytes: 8 * GiB, temporaryBytes: 18 * GiB, executionSeconds: 28_800 },
    }));
    const unmount = mountQuestionHost();
    try {
      const request = t.call({ output_dir: "D:/Videos" });
      await vi.waitFor(() =>
        expect(useExportQuestions.getState().open?.question.kind).toBe("output_space"),
      );
      // While the question waits the project is made 4K, where a plain call would ask; a moved export never does.
      await t.setCanvas(UHD);
      forced.estimates = { quality: 12 * 60, fast: 6 * 60 };
      const { id } = useExportQuestions.getState().open!;
      expect(chooseQuestionFolder(id, "D:/Elsewhere")).toBe(true);
      answerQuestion(id, "continue", "dialog");
      expect(await request).toMatchObject({
        ok: true,
        mode: "fast",
        size: "1920x1080",
        job_id: expect.any(String),
      });
    } finally {
      unmount();
      room.mockRestore();
      __resetExportQuestions();
    }
  });

  it("asks on the time the Quality card uses where this processor makes the export in pieces", async () => {
    Object.defineProperty(navigator, "hardwareConcurrency", { configurable: true, value: 16 });
    try {
      __setHeldOffByBuild(true);
      useExportJob.getState().setEngine("auto");
      __setExportConfirmationForTests(async () => "continue");
      const t = await world(null);
      const clips = Array.from({ length: 40 }, (_, i) => ({
        media_ref: "a.mp4",
        timeline_in: 60 + 300 * i,
        timeline_out: 120 + 300 * i,
      }));
      expect(await addClipsTool({ entries: clips }, t.base)).toMatchObject({ ok: true });
      const seed = await measuredExport(t);
      expect(seed).toMatchObject({ engine: "segments-v1" });
      // In pieces this PC takes about 7 minutes; its one-command exports took 2.
      const measured = (seconds: number[], kind: Partial<ExportCalibration> = {}) =>
        seconds.map((elapsedSeconds) => ({
          ...seed,
          ...kind,
          elapsedSeconds,
          finalBytes: 20_000_000,
          timing: "watched" as const,
        }));
      useExportJob.setState({
        calibrations: [
          ...measured([360, 420, 445]),
          ...measured([120, 140, 160], { engine: "file-sequence-v1", encoder: "x264-crf" }),
        ],
      });
      expect(await t.call({ output_path: "D:/Videos/plain.mp4" })).toMatchObject({
        status: "choose",
      });
    } finally {
      delete (navigator as { hardwareConcurrency?: number }).hardwareConcurrency;
    }
  });
});
