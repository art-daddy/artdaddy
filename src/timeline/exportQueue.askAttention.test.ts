// The call to the person for a question an export asks while it runs (art-daddy/backlog#359). The app asks the person when
// an export makes no progress, and after four hours of running (art-daddy/backlog#286), and each question calls them to
// the window (lib/attention.ts): on Windows the taskbar button flashes. Each wait on the person says when it ends, so the
// call is taken back once nothing waits on them any more (art-daddy/backlog#333). The rule held here: a question's call
// lasts exactly while the question is up. Played through the app's own queue on a fake clock (src/test/exportRunKit.ts),
// every way a question goes ends its call, and a question that comes back is called for anew.
import { beforeEach, describe, expect, it, vi } from "vitest";

import { __setExportFlag } from "../api/exportFlags";
import { askForAttention } from "../lib/attention";
import { liveFeedOf, useExportJob } from "../store/exportJob";
import { startRun, steady, useKit, type Run } from "../test/exportRunKit";
import { __resetFacts3c } from "./exportFacts3c";
import {
  cancelExport,
  keepGoingOnLongExport,
  keepWaitingOnExport,
  manageExportsTool,
} from "./exportQueue";
import { LONG_RUN_SECONDS, STALL_STOP_SECONDS } from "./exportTrace";

const exportBeacon = vi.hoisted(() => vi.fn(async (_event: unknown) => undefined));
vi.mock("../api/exportEvents", () => ({ reportExport: exportBeacon }));
vi.mock("../lib/attention", () => ({
  askForAttention: vi.fn(async (_until?: AbortSignal) => undefined),
}));

useKit(__resetFacts3c);
beforeEach(() => {
  exportBeacon.mockClear();
  vi.mocked(askForAttention).mockClear();
});

const feed = (id: string) => liveFeedOf(useExportJob.getState(), id);
const asking = (id: string): boolean => feed(id)?.asking === true;
const askingLong = (id: string): boolean => feed(id)?.askingLong === true;
const calls = () => vi.mocked(askForAttention).mock.calls;
/** The waits on the person the app reported that have not ended. One reported with no end never ends: the call lasts
 *  until the person is next at the window, whatever became of the question. */
const calling = (): number => calls().filter(([until]) => !until || !until.aborted).length;

const nothing = () => null;
/** A render that keeps moving and would take nine hours in all. */
const NINE_HOURS = steady(9 * 3600);
const movesAgain = (run: Run) => run.to(run.at() + 5, (t) => ({ fraction: 0.2 + t / 10_000 }));

/** A run that moved for 40 s, then stood still until the no-progress question came up. */
async function standingStill(): Promise<Run> {
  const run = await startRun();
  await run.to(40, steady(400));
  await run.to(40 + STALL_STOP_SECONDS + 20, nothing, "idle");
  expect(asking(run.id)).toBe(true);
  expect(calling()).toBe(1);
  return run;
}

/** A run that has gone on for four hours, still moving: the four-hour question is up. */
async function fourHoursIn(): Promise<Run> {
  const run = await startRun();
  await run.to(LONG_RUN_SECONDS + 5, NINE_HOURS);
  expect(askingLong(run.id)).toBe(true);
  expect(calling()).toBe(1);
  return run;
}

/** Every way the no-progress question goes (exportTrace.ts RunWatch: an answer, the export moving again, its switch
 *  turned off, the run ending). */
const NO_PROGRESS_GOES: Array<[string, (run: Run) => unknown]> = [
  ["the export moves again", movesAgain],
  ["Keep waiting on the card", (run) => keepWaitingOnExport(run.id, "card")],
  ["Keep waiting in the Export dialog", (run) => keepWaitingOnExport(run.id, "dialog")],
  ["Stop on the card", (run) => cancelExport(run.id, "person_card")],
  ["Stop in the Export dialog", (run) => cancelExport(run.id, "person_dialog")],
  [
    "a cancel from the assistant, in the app or over MCP",
    (run) => manageExportsTool({ action: "cancel", job_id: run.id }),
  ],
  [
    "its switch turned off",
    async (run) => {
      __setExportFlag("stall_stop", false);
      await run.to(run.at() + 5, nothing, "idle");
    },
  ],
  ["the end of the run", (run) => run.end("finish")],
];

/** Every way the four-hour question goes. Making way for the no-progress question is the one more, below. */
const FOUR_HOURS_GOES: Array<[string, (run: Run) => unknown]> = [
  ["Keep going on the card", (run) => keepGoingOnLongExport(run.id, "card")],
  ["Keep going in the Export dialog", (run) => keepGoingOnLongExport(run.id, "dialog")],
  ["Stop on the card", (run) => cancelExport(run.id, "person_card")],
  [
    "a cancel from the assistant, in the app or over MCP",
    (run) => manageExportsTool({ action: "cancel", job_id: run.id }),
  ],
  ["the end of the run", (run) => run.end("finish")],
];

describe("the no-progress question calls the person for as long as it is up", () => {
  it.each(NO_PROGRESS_GOES)("its call ends when it goes: %s", async (_how, goes) => {
    const run = await standingStill();
    await goes(run);
    await vi.waitFor(() => expect(asking(run.id)).toBe(false));
    expect(calling(), "the person is still called for a question that has gone").toBe(0);
    await run.end("finish");
  });

  it("is called for anew when it comes back after Keep waiting, and the first call stays ended", async () => {
    const run = await standingStill();
    const [first] = calls()[0]!;
    expect(keepWaitingOnExport(run.id, "card")).toBe(true);
    await run.to(run.at() + STALL_STOP_SECONDS + 10, nothing, "idle");
    expect(asking(run.id)).toBe(true);
    expect(calls()).toHaveLength(2);
    expect(first?.aborted).toBe(true);
    expect(calling()).toBe(1);
    await movesAgain(run);
    expect(calling()).toBe(0);
    await run.end("finish");
  });
});

describe("the four-hour question calls the person for as long as it is up", () => {
  it.each(FOUR_HOURS_GOES)("its call ends when it goes: %s", async (_how, goes) => {
    const run = await fourHoursIn();
    await goes(run);
    await vi.waitFor(() => expect(askingLong(run.id)).toBe(false));
    expect(calling(), "the person is still called for a question that has gone").toBe(0);
    await run.end("finish");
  });

  it("makes way for the no-progress question with its call, and is called for again when it comes back", async () => {
    const run = await fourHoursIn();
    const [first] = calls()[0]!;
    // The export stands still: the no-progress question takes the four-hour one's place, one question and one call.
    await run.to(run.at() + STALL_STOP_SECONDS + 20, nothing, "idle");
    expect(asking(run.id)).toBe(true);
    expect(askingLong(run.id)).toBe(false);
    expect(first?.aborted).toBe(true);
    expect(calling()).toBe(1);
    // It moves again: that question goes, and the four-hour one comes back with a call of its own.
    await run.to(run.at() + 10, NINE_HOURS);
    expect(asking(run.id)).toBe(false);
    expect(askingLong(run.id)).toBe(true);
    expect(calls()).toHaveLength(3);
    expect(calling()).toBe(1);
    await run.end("finish");
    expect(calling()).toBe(0);
  });
});
