// A plain `export` call from an assistant (nothing named but where the file goes) starts where the Export window would open on this PC: the owner's rule of 23 Dec 2026 (exportStart.ts, the one
// rule for both). Through the real tool, queue and record on an in-memory project, with the app process played by FakeJobs. Most cases set the two estimates (`choiceEstimates`) so each row of the
// rule is reached on purpose; one case leaves the real estimator to read a project this PC has measured. Nothing runs ffmpeg, reaches a vendor or uses the network.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { __resetExportFlags, __setExportFlag, __setHeldOffByBuild } from "../api/exportFlags";
import { __setExportConfirmationForTests } from "../lib/confirm";
import { useAuth } from "../store/auth";
import { useExportJob } from "../store/exportJob";
import { flush, longProject, setupExport, type Any, type ExportRig } from "../test/chipExportKit";
import { resetTestDocuments } from "../test/timelineKit";
import { agentToolContext } from "../tools/agentStore";
import { _resetAppCaches } from "../tools/appCache";
import type { ClientToolContext } from "../tools/context";
import { __resetProjectJobs } from "../tools/genJobs";
import { __resetJobSupervisor } from "../tools/jobSupervisor";
import { __resetWorkGate } from "../tools/workGate";
import { findChip } from "./chipTest";
import type { ChoiceEstimates } from "./exportEstimates";
import { __resetPlainCallAsks, exportToolCall } from "./exportItems";
import {
  __resetExportQueue,
  cancelExport,
  listExportRecords,
  whenExportEnds,
  whenExportsSettle,
  whenExportTelemetrySettles,
} from "./exportQueue";
import { ASKED_FOR_MS, CHOOSE_NOTE } from "./exportStart";
import { setCanvasTool } from "./ops";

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
// The two estimates the rule reads: the test's own where it sets them, else the real estimator's; `fail` makes the look throw.
const forced = vi.hoisted(() => ({
  estimates: null as null | { quality: number | null; fast: number | null; guessed?: boolean },
  fail: false,
}));
vi.mock("./exportEstimates", async (importOriginal) => {
  const real = await importOriginal<typeof import("./exportEstimates")>();
  return {
    ...real,
    choiceEstimates: vi.fn(
      async (...args: Parameters<typeof real.choiceEstimates>): Promise<ChoiceEstimates | null> => {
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

beforeEach(() => {
  forced.estimates = null;
  forced.fail = false;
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
  if (canvas !== null) {
    const set = await setCanvasTool({ width: canvas.w, height: canvas.h, fps: 30 }, base);
    if (set.ok === false) throw new Error(`the canvas was not set: ${JSON.stringify(set)}`);
  }
  const call = async (
    args: Record<string, unknown>,
    extra: Partial<ClientToolContext> = {},
  ): Promise<Any> =>
    (await exportToolCall(
      args,
      agentToolContext({ ...base, ...extra }, new AbortController().signal),
    )) as Any;
  /** Nothing was handed to the app process and nothing is on the list. */
  const nothingStarted = async () => {
    await flush(20);
    expect(t.jobs.submitted).toEqual([]);
    expect(listExportRecords()).toEqual([]);
  };
  return { ...t, call, nothingStarted };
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
});
