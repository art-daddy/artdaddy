// What the estimate learns from an export that ended, played through the app's own queue on a fake clock (src/test/exportRunKit.ts).
// Before an export runs, the app works out what it will take from the earlier exports on this PC: what it decides with (the pre-start
// check and its questions) from the slowest earlier export of the same kind (exportOptions.ts estimateExport, the maximum of the
// matches), and what a person reads (the card, the assistant) from the upper middle of what they say (shownEstimate, the pace of
// art-daddy/backlog#366): a rough guess until FEW_EXPORTS runs of its kind have taught it, and never further than FEW_EXPORTS_REACH
// times the guess from its size. So one export whose time was not the PC working makes every later estimate of that kind too long: on
// the QA build of 3 Dec a project read "about 66 h 34 min (from earlier exports on this PC)" (art-daddy/backlog#366). Since #98 an
// export that stands still asks the person and, when it moves again, finishes, so its minutes of standing still were learned as the
// PC's pace. A run teaches the estimate only when a watch saw it working from its start to its end: not one that stood still long
// enough for the no-progress rule (asked or not), not one past the four-hour question, not one the PC slept through (its file's check
// and saving included). And the time of a measurement an older build saved stops counting once a later one of the same kind outruns
// it many times over (what else it measured stays, for the plan), so one bad sample cannot hold every later estimate. Every test
// reads what the next export of the same project is told it will take (the card and the assistant read that figure), what the app
// decides with (`decision`, where a run learned that should not have been shows first: the slowest run of its kind) and the questions
// put before it starts.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { __setExportFlag, __setHeldOffByBuild } from "../api/exportFlags";
import { __setExportConfirmationForTests } from "../lib/confirm";
import { liveFeedOf, useExportJob } from "../store/exportJob";
import {
  WORKLOAD,
  described,
  fresh,
  metaOf,
  startRun,
  steady,
  useKit,
  type Report,
} from "../test/exportRunKit";
import { __resetFacts3c } from "./exportFacts3c";
import {
  keepGoingOnLongExport,
  listExportRecords,
  submitExport,
  whenExportTelemetrySettles,
  whenExportsSettle,
} from "./exportQueue";
import {
  EXPORT_SPEED_REVISION,
  FEW_EXPORTS_REACH,
  guessExportSeconds,
  type ExportCalibration,
} from "./exportOptions";
import { LONG_RUN_SECONDS, STALL_STOP_SECONDS, STANDSTILL_SECONDS } from "./exportTrace";
import { PACE_LOG_KEY } from "./paceLog";

vi.mock("../api/exportEvents", () => ({ reportExport: vi.fn(async () => undefined) }));
vi.mock("../lib/attention", () => ({ askForAttention: vi.fn(async () => undefined) }));

useKit(__resetFacts3c);
// The estimate this build ships: the earlier exports' (the honest one, `estimate_v2`, is held off by the build, and the unit suite
// lifts that hold). The last tests light the held-off one.
beforeEach(() => __setHeldOffByBuild(true));
afterEach(() => __setHeldOffByBuild(null));

type Kit = Awaited<ReturnType<typeof fresh>>;

/** The project renders in this many seconds on this PC when nothing gets in its way (the kit's video is 240 s long). */
const WORK = 240;
/** What the project is guessed to take from its size alone, with nothing learned: 274 s. */
const GUESS = guessExportSeconds(WORKLOAD, metaOf().calibration.output)!;
/** Half an hour standing still, as an export that hangs and then moves again does (the QA build's stalls). */
const STALL = 30 * 60;
const HOUR = 3600;
const nothing = () => null;
/** A render of `render` seconds with `paused` seconds of standing still from `from` on: it moves on from where it stopped. */
const resumed =
  (from: number, paused: number, render = WORK) =>
  (t: number): Report =>
    steady(render)(t <= from ? t : Math.max(from, t - paused));
const asking = (id: string): boolean => liveFeedOf(useExportJob.getState(), id)?.asking === true;
const askingLong = (id: string): boolean =>
  liveFeedOf(useExportJob.getState(), id)?.askingLong === true;
const stageOf = (id: string) => liveFeedOf(useExportJob.getState(), id)?.stage;
const stateOf = (id: string) => listExportRecords().find((r) => r.job_id === id)?.state;

let nextDest = 0;
/** The next export of the same project, admitted now: what it is expected to take, as the app works it out before it runs (what a person
 *  reads, `seconds` and `guessed`, and what the app decides with, `decision`), and the questions put before it starts. It then fails at
 *  once, so it teaches nothing itself. */
async function nextExport(
  kit: Kit,
): Promise<{ seconds: number; guessed: boolean; decision: number; asked: string }> {
  const asked: string[] = [];
  __setExportConfirmationForTests(async (message) => {
    asked.push(message);
    return "continue";
  });
  const next = await startRun({ kit, dest: `C:/out/next-${++nextDest}.mp4` });
  const record = listExportRecords().find((r) => r.job_id === next.id);
  await next.end("fail");
  expect(stateOf(next.id)).toBe("failed");
  return {
    seconds: record?.expected?.seconds ?? Number.NaN,
    guessed: record?.expected?.guessed === true,
    decision: record?.decisionSeconds ?? Number.NaN,
    asked: asked.join("\n"),
  };
}

/** A run of the project that nothing gets in the way of: it is learned, at its own time. */
async function cleanRun(kit: Kit): Promise<void> {
  const run = await startRun({ kit, dest: `C:/out/clean-${++nextDest}.mp4` });
  await run.to(WORK, steady(WORK));
  await run.end("finish");
  expect(stateOf(run.id)).toBe("done");
}

/** A run of the project rendered in `seconds` with nothing in its way: learned, at its own time. */
async function fastRun(kit: Kit, seconds: number): Promise<void> {
  const run = await startRun({ kit, dest: `C:/out/fast-${++nextDest}.mp4` });
  await run.to(seconds, steady(seconds));
  await run.end("finish");
  expect(stateOf(run.id)).toBe("done");
}

/** A run of the project that stands still for half an hour a minute in, is asked about, then moves again by itself and
 *  finishes: the QA build's case. */
async function stalledRun(kit: Kit): Promise<void> {
  const run = await startRun({ kit, dest: `C:/out/stalled-${++nextDest}.mp4` });
  await run.to(60, steady(WORK));
  await run.to(60 + STALL, nothing, "idle");
  expect(asking(run.id)).toBe(true); // the person was asked: No progress for 30 min
  await run.to(STALL + WORK, resumed(60, STALL)); // it moves again by itself and makes the rest
  await run.end("finish");
  expect(stateOf(run.id)).toBe("done");
}

/** Two runs of the project that share the PC, as a queue of exports does: the app process starts the second one's render as soon as the
 *  first one's process is over, while the first one's file is still checked (a decode of the whole file) and saved. */
async function sharedRuns(kit: Kit): Promise<void> {
  const first = await startRun({ kit, dest: `C:/out/first-${++nextDest}.mp4` });
  await first.to(WORK, steady(WORK));
  const release = first.holdTheCheck();
  const firstSettled = first.end("finish");
  await vi.waitFor(() => expect(stageOf(first.id)).toBe("checking"));
  const second = await startRun({ kit, dest: `C:/out/second-${++nextDest}.mp4` });
  await second.to(WORK, steady(WORK));
  release();
  await Promise.all([firstSettled, second.end("finish")]);
  expect(stateOf(first.id)).toBe("done");
  expect(stateOf(second.id)).toBe("done");
}

/** Near the project's real pace: what a clean run of it takes, or the guess from the video's size where nothing taught it. */
const nearRealPace = (seconds: number) => {
  expect(seconds).toBeGreaterThanOrEqual(WORK / 2);
  expect(seconds).toBeLessThanOrEqual(WORK * 1.5);
};

describe("an export that stood still and then finished does not teach the estimate its stall (art-daddy/backlog#366)", () => {
  it("a short export with a half-hour stall: the same project is then expected near its real pace, and no long-export question is put", async () => {
    const kit = await fresh();
    await stalledRun(kit);

    const after = await nextExport(kit);
    nearRealPace(after.seconds);
    expect(after.asked).not.toMatch(/take a long time|many hours|take a while/);

    // A clean run of the same project still teaches it: the estimate is then its own time, measured on this PC. A person reads it as a
    // rough guess: one run of its kind is too few to be sure (exportOptions.ts `FEW_EXPORTS`).
    await cleanRun(kit);
    const measured = await nextExport(kit);
    expect(measured.decision).toBeGreaterThanOrEqual(WORK);
    expect(measured.decision).toBeLessThan(WORK * 1.1);
    expect(measured.guessed).toBe(true);
    expect(measured.seconds).toBeGreaterThanOrEqual(WORK);
    expect(measured.seconds).toBeLessThan(WORK * 1.1);
  });

  it("the opposite order: a clean run first, then one that stood still: the estimate stays at the clean run's time", async () => {
    const kit = await fresh();
    await cleanRun(kit);
    await stalledRun(kit);

    const after = await nextExport(kit);
    expect(after.decision).toBeLessThan(WORK * 1.1);
    expect(after.seconds).toBeLessThan(WORK * 1.1);
  });

  it("with the no-progress question switched off, a stall still teaches nothing: nothing asked, nothing learned", async () => {
    __setExportFlag("stall_stop", false);
    const kit = await fresh();
    const run = await startRun({ kit });
    await run.to(60, steady(WORK));
    await run.to(60 + STALL, nothing, "idle");
    expect(asking(run.id)).toBe(false);
    await run.to(STALL + WORK, resumed(60, STALL));
    await run.end("finish");
    expect(stateOf(run.id)).toBe("done");

    nearRealPace((await nextExport(kit)).seconds);
  });

  it("a stall shorter than the question, the processes idle, teaches nothing either: nothing was asked, but the run waited", async () => {
    const kit = await fresh();
    const run = await startRun({ kit });
    await run.to(60, steady(WORK));
    const short = STALL_STOP_SECONDS - 30;
    await run.to(60 + short, nothing, "idle");
    expect(asking(run.id)).toBe(false);
    await run.to(short + WORK, resumed(60, short));
    await run.end("finish");
    expect(stateOf(run.id)).toBe("done");

    nearRealPace((await nextExport(kit)).seconds);
  });

  it("a pause shorter than a standstill is learned as it was, the pause in its time", async () => {
    const kit = await fresh();
    const run = await startRun({ kit });
    await run.to(60, steady(WORK));
    // The kit reports each step's progress as the step begins, so the render stands still 5 s longer than this.
    const pause = STANDSTILL_SECONDS / 2;
    await run.to(60 + pause, nothing, "idle");
    await run.to(pause + WORK, resumed(60, pause));
    await run.end("finish");

    const after = await nextExport(kit);
    expect(after.decision).toBeGreaterThanOrEqual(WORK + pause);
    expect(after.seconds).toBeGreaterThanOrEqual(WORK + pause);
  });
});

// QA's row N on 9cb8f35e (art-daddy/backlog#366): an export held before its first picture, under the 5 minutes the rule waits
// there, was learned as this PC's pace (246.9 s for 3 s of video), and a later long export of its kind was asked "This export
// will take many hours". A hold of 50 s did the same, and nothing disproved either: a learned time was never disproved.
describe("an export held before its first picture, under the rule, teaches nothing (row N)", () => {
  it.each([
    ["four minutes", 240],
    ["half a minute", 30],
  ])(
    "held %s before its first picture: nothing asked, nothing learned, the app still expecting the 20 s the project renders in",
    async (_name, held) => {
      const kit = await fresh();
      await fastRun(kit, 20); // this PC renders the project in 20 s
      const run = await startRun({ kit, dest: `C:/out/held-${++nextDest}.mp4` });
      await run.to(held, nothing, "idle");
      expect(asking(run.id)).toBe(false); // the rule waits 5 minutes before the first picture
      await run.to(held + 20, resumed(0, held, 20));
      await run.end("finish");
      expect(stateOf(run.id)).toBe("done");

      // What the app decides with is the slowest run of its kind: the held run, learned, would be it. A person reads the one run's
      // 20 s as a rough guess, no less than a third of the guess from the size (exportOptions.ts `FEW_EXPORTS_REACH`).
      const after = await nextExport(kit);
      expect(after.decision).toBeLessThan(25);
      expect(after.seconds).toBe(Math.ceil(GUESS / FEW_EXPORTS_REACH));
      expect(after.asked).not.toMatch(/many hours|take a long time/);
    },
  );
});

describe("a standstill the watch could not call waiting is disproved by a faster run of the same kind, a heavy run never by a lighter one", () => {
  it("ten minutes busy with no picture, then a run of the same project in 20 s: the busy run's time stops counting, its memory peak stays", async () => {
    const kit = await fresh();
    const run = await startRun({ kit });
    await run.to(5, steady(20));
    await run.to(605, nothing, "busy"); // its processes busy: not waiting the watch can prove, and under the 15-min ceiling
    expect(asking(run.id)).toBe(false);
    await run.to(620, resumed(5, 600, 20));
    await run.end("finish");
    expect(useExportJob.getState().calibrations.at(-1)).toMatchObject({
      timing: "watched",
      standstillSeconds: expect.any(Number),
    });
    const busy = await nextExport(kit);
    expect(busy.decision).toBeGreaterThan(600); // until a faster run shows it wrong
    expect(busy.seconds).toBeGreaterThan(600);

    await fastRun(kit, 20);
    const after = await nextExport(kit);
    expect(after.decision).toBeLessThan(30);
    // Nor does it count for what a person reads: the one fast run's 20 s, a rough guess held at a third of the guess from the size
    // (exportOptions.ts `FEW_EXPORTS_REACH`), where the busy run's time, still counted, would be the upper middle of the two.
    expect(after.seconds).toBe(Math.ceil(GUESS / FEW_EXPORTS_REACH));
    expect(useExportJob.getState().calibrations[0]).toMatchObject({ timing: "disproved" });
  });

  it("a heavy run that moved all along keeps its time after a run of the same kind ten times faster", async () => {
    const kit = await fresh();
    await fastRun(kit, 400);
    await fastRun(kit, 40);
    const history = useExportJob.getState().calibrations;
    expect(history.map((sample) => sample.timing)).toEqual(["watched", "watched"]);
    expect(history[0]).not.toHaveProperty("standstillSeconds");
    expect((await nextExport(kit)).seconds).toBeGreaterThanOrEqual(400); // the slower one is kept, as it always was
  });
});

describe("nor an export past the four-hour question, nor one the PC slept through", () => {
  it("an export that ran past the four-hour question and finished: the same project is expected near its real pace", async () => {
    const kit = await fresh();
    const run = await startRun({ kit });
    const slowly = steady(LONG_RUN_SECONDS + HOUR / 2);
    await run.to(LONG_RUN_SECONDS + 10, slowly);
    expect(askingLong(run.id)).toBe(true);
    expect(keepGoingOnLongExport(run.id, "card")).toBe(true);
    await run.to(LONG_RUN_SECONDS + HOUR / 2, slowly);
    await run.end("finish");
    expect(stateOf(run.id)).toBe("done");

    const after = await nextExport(kit);
    nearRealPace(after.seconds);
    expect(after.asked).not.toMatch(/many hours|take a long time/);
  });

  it("an export the PC slept through for two hours: the same project is expected near its real pace", async () => {
    const kit = await fresh();
    const run = await startRun({ kit });
    await run.to(60, steady(WORK));
    vi.setSystemTime(Date.now() + 2 * HOUR * 1000); // the PC sleeps: no tick comes, then the clock has jumped
    await run.to(WORK, steady(WORK));
    await run.end("finish");
    expect(stateOf(run.id)).toBe("done");

    nearRealPace((await nextExport(kit)).seconds);
  });

  // The time the estimate learns runs until the export has settled: the file's check and its saving after the render are in it.
  it("an export the PC slept through while its file was being checked: the same project is expected near its real pace", async () => {
    const kit = await fresh();
    const run = await startRun({ kit });
    await run.to(WORK, steady(WORK));
    const release = run.holdTheCheck();
    const finished = run.end("finish");
    await vi.waitFor(() => expect(stageOf(run.id)).toBe("checking"));
    vi.setSystemTime(Date.now() + 2 * HOUR * 1000); // the PC sleeps during the check
    release();
    await finished;
    expect(stateOf(run.id)).toBe("done");

    nearRealPace((await nextExport(kit)).seconds);
  });

  it("an export whose check took a minute, with the PC awake: learned with its check, as before", async () => {
    const kit = await fresh();
    const run = await startRun({ kit });
    await run.to(WORK, steady(WORK));
    const release = run.holdTheCheck();
    const finished = run.end("finish");
    await vi.waitFor(() => expect(stageOf(run.id)).toBe("checking"));
    await vi.advanceTimersByTimeAsync(60_000);
    release();
    await finished;

    const after = await nextExport(kit);
    expect(after.decision).toBeGreaterThanOrEqual(WORK + 60);
    expect(after.seconds).toBeGreaterThanOrEqual(WORK + 60);
  });
});

// Round 2's review (art-daddy/backlog#366): the time learned was the wall clock's, so a clock set back two minutes during a three-minute
// export taught one minute, a clock set forward by less than a sleep taught the jump with it, and an export whose file was still checked
// when the next one's render began taught the time the two shared. What a person reads leaves such a run out, or takes the time the
// monotonic clock measured (exportOptions.ts `paceSeconds`). What the app decides with keeps every run as it was measured (review of
// art-daddy/artdaddy#303, round 2, F2).
describe("a run whose clocks disagree, or that shared the PC, stays in what the app decides with, and a person is not told it", () => {
  it("a clock set back two minutes during a three-minute export: the app decides with its minute, and a person reads what they read before", async () => {
    const kit = await fresh();
    const before = await nextExport(kit);
    const run = await startRun({ kit, dest: `C:/out/set-back-${++nextDest}.mp4` });
    await run.to(90, steady(180));
    vi.setSystemTime(Date.now() - 120_000); // the PC's clock is corrected two minutes back
    await run.to(180, steady(180));
    await run.end("finish");
    expect(stateOf(run.id)).toBe("done");
    await whenExportTelemetrySettles();

    const learned = useExportJob.getState().calibrations;
    expect(learned).toHaveLength(1);
    expect(learned[0].elapsedSeconds).toBeGreaterThanOrEqual(55);
    expect(learned[0].elapsedSeconds).toBeLessThan(65);
    expect(learned[0].paceSeconds).toBe(0);
    const after = await nextExport(kit);
    expect(after.decision).toBeLessThan(before.decision);
    expect(after.seconds).toBe(before.seconds);
  });

  it("a clock set forward twenty seconds during an export: the app decides with the wall clock's time, and a person reads the time it took", async () => {
    const kit = await fresh();
    const run = await startRun({ kit, dest: `C:/out/set-forward-${++nextDest}.mp4` });
    await run.to(WORK / 2, steady(WORK));
    vi.setSystemTime(Date.now() + 20_000); // less than the gap a watch reads as a sleep
    await run.to(WORK, steady(WORK));
    await run.end("finish");
    expect(stateOf(run.id)).toBe("done");
    await whenExportTelemetrySettles();

    const learned = useExportJob.getState().calibrations;
    expect(learned).toHaveLength(1);
    expect(learned[0].elapsedSeconds).toBeGreaterThanOrEqual(WORK + 20);
    expect(learned[0].paceSeconds).toBeGreaterThanOrEqual(WORK);
    expect(learned[0].paceSeconds).toBeLessThan(WORK + 5);
    const after = await nextExport(kit);
    expect(after.decision).toBeGreaterThanOrEqual(WORK + 20);
    expect(after.seconds).toBeLessThan(WORK + 20);
  });

  it("an export whose file was still checked when the next one's render began: the app decides with both, and a person is told neither", async () => {
    const kit = await fresh();
    const before = await nextExport(kit);
    await sharedRuns(kit);
    await whenExportTelemetrySettles();

    expect(useExportJob.getState().calibrations.map((row) => row.paceSeconds)).toEqual([0, 0]);
    const after = await nextExport(kit);
    // The first run's time has the second one's render in it, and the app decides with it.
    expect(after.decision).toBeGreaterThanOrEqual(2 * WORK);
    expect(after.seconds).toBe(before.seconds);
  });

  it("an MCP export after a run that shared the PC is not asked a long-export question it was not asked before (review of art-daddy/artdaddy#303, round 2, F2)", async () => {
    const kit = await fresh();
    const first = await startRun({ kit, dest: `C:/out/first-${++nextDest}.mp4` });
    await first.to(WORK, steady(WORK));
    const release = first.holdTheCheck();
    const settled = first.end("finish");
    await vi.waitFor(() => expect(stageOf(first.id)).toBe("checking"));
    const next = await startRun({ kit, dest: `C:/out/next-${++nextDest}.mp4` });
    await next.to(5, steady(WORK));
    release();
    await Promise.all([settled, next.end("fail")]);
    await whenExportTelemetrySettles();

    // 1100 s of the same project: this PC's one run says about 1123 s of it, which asks nothing. The guess from the video's size,
    // 1220 s, is over the 20 minutes that ask.
    const asked: string[] = [];
    __setExportConfirmationForTests(async (message) => {
      asked.push(message);
      return "continue";
    });
    const long = { ...WORKLOAD, durationSeconds: 1100 };
    const dest = `C:/out/long-${++nextDest}.mp4`;
    const sub = await submitExport(
      described(kit.store, {
        destPath: dest,
        stagePath: `${dest}.part-x`,
        via: "mcp",
        workload: long,
        meta: metaOf({
          duration_s: 1100,
          calibration: { ...metaOf().calibration, workload: long },
        }),
        run: async () => {
          throw new Error("nothing to encode");
        },
      }),
    );
    await whenExportsSettle();
    expect(asked).toEqual([]);
    expect(
      listExportRecords().find((r) => r.job_id === sub.job_id)?.decisionSeconds,
    ).toBeLessThanOrEqual(1200);
  });
});

describe("one bad sample cannot hold every later estimate", () => {
  /** What an older build learned from a run like the QA build's: the same project, four hours of waiting in its time. */
  const learnedByAnOlderBuild: ExportCalibration = {
    ...metaOf().calibration,
    revision: EXPORT_SPEED_REVISION,
    elapsedSeconds: 4 * HOUR + WORK,
    finalBytes: 90_000_000,
    memoryBytes: 3_000_000_000,
    temporaryBytes: null,
  };

  it("the next clean run of the same project disproves its time: the estimate is then the clean run's, and its memory peak stays", async () => {
    const kit = await fresh();
    useExportJob.getState().rememberCalibration(learnedByAnOlderBuild);
    const before = await nextExport(kit);
    expect(before.decision).toBeGreaterThan(4 * HOUR); // what the old sample says, until a run shows it wrong
    // A person reads one strange export as a rough guess, never further than FEW_EXPORTS_REACH times the guess from the size.
    expect(before.guessed).toBe(true);
    expect(before.seconds).toBeLessThanOrEqual(GUESS * FEW_EXPORTS_REACH);

    await cleanRun(kit);
    const after = await nextExport(kit);
    expect(after.decision).toBeLessThan(WORK * 1.1);
    expect(after.seconds).toBeLessThan(WORK * 1.1);
    // Only its time stopped counting: what the plan reads of it (its memory peak) is still there.
    expect(useExportJob.getState().calibrations[0]).toMatchObject({
      elapsedSeconds: 4 * HOUR + WORK,
      memoryBytes: 3_000_000_000,
      timing: "disproved",
    });
    expect(useExportJob.getState().calibrations.at(-1)).toMatchObject({ timing: "watched" });
  });
});

describe("the honest estimate, held off in this build, learns no stall either once it is lit", () => {
  beforeEach(() => {
    __setHeldOffByBuild(false);
    localStorage.removeItem(PACE_LOG_KEY);
  });
  afterEach(() => localStorage.removeItem(PACE_LOG_KEY));

  it("a run that stood still leaves the estimate where it was, and a clean run still moves it", async () => {
    const kit = await fresh();
    const before = await nextExport(kit);
    await stalledRun(kit);
    expect((await nextExport(kit)).seconds).toBe(before.seconds);

    await cleanRun(kit);
    expect((await nextExport(kit)).seconds).toBeLessThan(before.seconds);
  });

  it("a clock set back two minutes while the project rendered teaches the pace log nothing: the wall clock alone says two minutes for four", async () => {
    const kit = await fresh();
    const run = await startRun({ kit });
    await run.to(WORK / 2, steady(WORK));
    vi.setSystemTime(Date.now() - 120_000);
    await run.to(WORK, steady(WORK));
    await run.end("finish");
    expect(stateOf(run.id)).toBe("done");

    expect(localStorage.getItem(PACE_LOG_KEY)).toBeNull();
  });

  it("of two exports that shared the PC, the pace log learns the render that had it to itself and not the one that ran beside a check", async () => {
    const kit = await fresh();
    await sharedRuns(kit);

    // The first one's render ran alone (the second began after it ended); the second one's ran while the first one's file was checked.
    const log: unknown[] = JSON.parse(localStorage.getItem(PACE_LOG_KEY) ?? "[]");
    expect(log).toHaveLength(1);
  });
});
