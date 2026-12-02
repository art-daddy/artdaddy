// An export that runs for hours, played through the app's own queue on a fake clock (src/test/exportRunKit.ts). Since 2 Dec
// 2026 nothing stops an export for running long (the owner: "No hard stop: ask at 4 hours, the export keeps going"; the
// native runner's eight-hour stop is gone, src-tauri/src/jobs.rs). At four hours of running the card asks once "Still
// exporting after 4 hours: Keep going / Stop" and the taskbar flashes; the export runs on whatever the person does with
// the question, Keep going takes it away for good, and Stop is the person's cancel. The PC asleep is not running, as the
// no-progress rule counts it. Every test looks at what a person, the assistant and the report see.
import { beforeEach, describe, expect, it, vi } from "vitest";

import { askForAttention } from "../lib/attention";
import { liveFeedOf, useExportJob } from "../store/exportJob";
import {
  feedOf,
  fresh,
  startRun,
  startRunAgain,
  steady,
  useKit,
  type Run,
} from "../test/exportRunKit";
import { __resetFacts3c } from "./exportFacts3c";
import {
  cancelExport,
  keepGoingOnLongExport,
  keepWaitingOnExport,
  listExportRecords,
  manageExportsTool,
  whenExportTelemetrySettles,
} from "./exportQueue";
import { LONG_RUN_SECONDS, STALL_STOP_SECONDS } from "./exportTrace";
import { describeLongRunQuestion, longRunNoteForAssistant } from "./exportWords";

const exportBeacon = vi.hoisted(() => vi.fn(async (_event: unknown) => undefined));
vi.mock("../api/exportEvents", () => ({ reportExport: exportBeacon }));
vi.mock("../lib/attention", () => ({ askForAttention: vi.fn(async () => undefined) }));

useKit(__resetFacts3c);
beforeEach(() => {
  exportBeacon.mockClear();
  vi.mocked(askForAttention).mockClear();
});

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

const HOUR = 3600;
/** A render that keeps moving and would take nine hours in all. */
const NINE_HOURS = steady(9 * HOUR);
const nothing = () => null;

const row = async (id: string): Promise<Any> =>
  ((await manageExportsTool({ action: "list" })) as { exports: Any[] }).exports.find(
    (r) => r.job_id === id,
  );
const feed = (id: string) => liveFeedOf(useExportJob.getState(), id);
const askingLong = (id: string): boolean => feed(id)?.askingLong === true;
const asking = (id: string): boolean => feed(id)?.asking === true;
const stateOf = (id: string) => listExportRecords().find((r) => r.job_id === id)?.state;
/** The report the export's end sent, and its story as `event:value` words. */
async function reported(): Promise<{ report: Any; story: string[] }> {
  await whenExportTelemetrySettles();
  const report = exportBeacon.mock.calls.at(-1)?.[0] as Any;
  return { report, story: report.trace.map((e: Any) => (e.v ? `${e.e}:${e.v}` : e.e)) };
}
/** The questions put while the export ran, as shown and as they went (an export may meet the pre-start question first,
 *  which is told with the same two events). */
function questionsIn(story: string[]): string[] {
  const first = story.findIndex((s) => /^dialog_shown:(clock|frozen|slow_start|spinning)$/.test(s));
  return first < 0 ? [] : story.slice(first).filter((s) => s.startsWith("dialog_"));
}
/** The four-hour question's events in a report's trace. */
const longQuestionIn = (report: Any): Any[] => {
  const trace: Any[] = report.trace;
  const first = trace.findIndex((e) => e.e === "dialog_shown" && e.v === "clock");
  return first < 0 ? [] : trace.slice(first, first + 2);
};
/** Every "cancel" in a note is a "do not": the note never tells the assistant to cancel. */
const noInstructionToCancel = (note: string): void => {
  for (const m of note.matchAll(/\bcancel\w*/gi))
    expect(note.slice(Math.max(0, m.index - 12), m.index), m[0]).toMatch(
      /\b(?:not|never)\s+$|n[’']t\s+$/,
    );
};

/** A run of the nine-hour render, played on to `until` seconds of running. */
async function runningFor(until: number, run?: Run): Promise<Run> {
  const r = run ?? (await startRun());
  await r.to(until, NINE_HOURS);
  return r;
}

describe("a long export is asked about at four hours, and never stopped for running long", () => {
  it("runs past eight hours and a minute: asked once at four hours, still running, nothing stopped", async () => {
    const run = await runningFor(LONG_RUN_SECONDS - 10);
    expect(askingLong(run.id)).toBe(false);
    expect(vi.mocked(askForAttention)).not.toHaveBeenCalled();

    await runningFor(LONG_RUN_SECONDS + 5, run);
    expect(askingLong(run.id)).toBe(true);
    expect(asking(run.id)).toBe(false);
    expect(vi.mocked(askForAttention)).toHaveBeenCalledTimes(1);
    expect(describeLongRunQuestion()).toBe("Still exporting after 4 hours");
    const asked = await row(run.id);
    expect(asked).toMatchObject({ state: "running" });
    // The status to pass on comes first (a note on its pace may follow it).
    expect(asked.note.startsWith(longRunNoteForAssistant())).toBe(true);
    expect(asked.note).toMatch(/^Waiting for your answer: still exporting after 4 hours\./);
    noInstructionToCancel(asked.note);

    await runningFor(8 * HOUR + 60, run);
    expect(stateOf(run.id)).toBe("running");
    expect(run.jobs.killed).toEqual([]);
    // Still up, unanswered: it is not put again, and it stops nothing.
    expect(askingLong(run.id)).toBe(true);
    expect(vi.mocked(askForAttention)).toHaveBeenCalledTimes(1);

    await run.end("finish");
    expect(stateOf(run.id)).toBe("done");
    const { report, story } = await reported();
    expect(report.status).toBe("done");
    expect(story).not.toContain("guard_tripped:clock");
    // Shown at four hours of running, at the share made by then; it went with the run, the app ending it (4).
    const [shown, went] = longQuestionIn(report);
    expect(shown).toMatchObject({
      e: "dialog_shown",
      v: "clock",
      m: Math.round((LONG_RUN_SECONDS / (9 * HOUR)) * 100),
    });
    expect(shown.n).toBeGreaterThanOrEqual(LONG_RUN_SECONDS);
    expect(shown.n).toBeLessThan(LONG_RUN_SECONDS + 10);
    expect(went).toMatchObject({ e: "dialog_choice", v: "dismiss", m: 4 });
  });

  it("is not asked before four hours of running, however long the export has been on the clock: the PC asleep is not running", async () => {
    const run = await runningFor(2 * HOUR);
    // The PC sleeps for an hour: no tick comes, then the clock has jumped.
    vi.setSystemTime(Date.now() + HOUR * 1000);
    await runningFor(LONG_RUN_SECONDS - 10, run);
    // Five hours on the clock, under four of running.
    expect(askingLong(run.id)).toBe(false);
    expect(vi.mocked(askForAttention)).not.toHaveBeenCalled();
    await runningFor(LONG_RUN_SECONDS + 10, run);
    expect(askingLong(run.id)).toBe(true);
    expect(stateOf(run.id)).toBe("running");
    await run.end("finish");
    const { report } = await reported();
    // It tells the running, not the clock.
    expect(longQuestionIn(report)[0].n).toBeLessThan(LONG_RUN_SECONDS + 20);
  });
});

describe("the person's answer to the four-hour question", () => {
  it("Keep going takes it away for good: never asked again for this export, which runs on and finishes", async () => {
    const run = await runningFor(LONG_RUN_SECONDS + 5);
    expect(keepGoingOnLongExport(run.id, "card")).toBe(true);
    expect(askingLong(run.id)).toBe(false);
    expect(keepGoingOnLongExport(run.id, "card")).toBe(false); // nothing is up to answer twice
    expect((await row(run.id)).note ?? "").not.toMatch(/Waiting for your answer/);

    await runningFor(8 * HOUR + 60, run);
    expect(askingLong(run.id)).toBe(false);
    expect(stateOf(run.id)).toBe("running");
    expect(vi.mocked(askForAttention)).toHaveBeenCalledTimes(1);

    await run.end("finish");
    expect(stateOf(run.id)).toBe("done");
    const { report, story } = await reported();
    expect(questionsIn(story)).toEqual(["dialog_shown:clock", "dialog_choice:continue"]);
    expect(longQuestionIn(report)[1]).toMatchObject({ v: "continue", m: 2 });
  });

  it("Keep going in the Export dialog is told as the dialog's answer", async () => {
    const run = await runningFor(LONG_RUN_SECONDS + 5);
    expect(keepGoingOnLongExport(run.id, "dialog")).toBe(true);
    await run.end("finish");
    const { report } = await reported();
    expect(longQuestionIn(report)[1]).toMatchObject({ v: "continue", m: 1 });
  });

  it.each([
    ["the card's Stop", "person_card", 2],
    ["the Export dialog's Stop", "person_dialog", 1],
  ] as const)(
    "%s ends it as the person's cancel, and the story tells the cancel followed the question",
    async (_where, by, code) => {
      const run = await runningFor(LONG_RUN_SECONDS + 5);
      expect(cancelExport(run.id, by)).toBe(true);
      await run.end("finish");
      expect(stateOf(run.id)).toBe("cancelled");
      const after = await row(run.id);
      expect(after).toMatchObject({ state: "cancelled" });
      expect(after).not.toHaveProperty("failure_code");
      const { report, story } = await reported();
      expect(report.status).toBe("cancelled");
      expect(story.indexOf("dialog_choice:cancel")).toBe(story.indexOf(`cancelled:${by}`) - 1);
      expect(longQuestionIn(report)[1]).toMatchObject({ v: "cancel", m: code });
    },
  );

  it("the assistant cancels only on the person's word, and that cancel answers the question too", async () => {
    const run = await runningFor(LONG_RUN_SECONDS + 5);
    const answer = (await manageExportsTool({ action: "cancel", job_id: run.id })) as Any;
    expect(answer).toMatchObject({ ok: true, cancelled: true });
    await run.end("finish");
    const { report, story } = await reported();
    expect(story).toEqual(expect.arrayContaining(["dialog_choice:cancel", "cancelled:assistant"]));
    expect(longQuestionIn(report)[1]).toMatchObject({ v: "cancel", m: 3 });
  });
});

describe("an export the app starts again is the same export to the person", () => {
  it("carries the hours its earlier attempt ran: asked once the two together reach four hours", async () => {
    const kit = await fresh();
    const first = await startRun({ kit });
    await first.to(3 * HOUR, NINE_HOURS);
    await first.end("fail");
    const second = await startRunAgain(first, kit);
    const two = feedOf(second);
    await two.to(HOUR - 15, NINE_HOURS);
    expect(askingLong(second.id)).toBe(false);
    await two.to(HOUR + 10, NINE_HOURS);
    expect(askingLong(second.id)).toBe(true);
    // The assistant holds the first attempt's id: the row it reads waits for the person's answer (after the note that
    // says the app started it again).
    expect((await row(first.id)).note).toContain(longRunNoteForAssistant());
    await second.end("finish");
  });

  it("carries the person's Keep going: the attempt the app started again is never asked", async () => {
    const kit = await fresh();
    const first = await startRun({ kit });
    await first.to(LONG_RUN_SECONDS + 5, NINE_HOURS);
    expect(keepGoingOnLongExport(first.id, "card")).toBe(true);
    await first.end("fail");
    const second = await startRunAgain(first, kit);
    await feedOf(second).to(HOUR, NINE_HOURS);
    expect(askingLong(second.id)).toBe(false);
    expect(vi.mocked(askForAttention)).toHaveBeenCalledTimes(1);
    await second.end("finish");
  });
});

describe("one question at a time", () => {
  it("a no-progress question takes its place; it comes back once that one has gone, until Keep going", async () => {
    const run = await runningFor(LONG_RUN_SECONDS + 5);
    expect(askingLong(run.id)).toBe(true);
    // The export then stands still: the no-progress question is the one put.
    const stillFrom = run.at();
    await run.to(stillFrom + STALL_STOP_SECONDS + 20, nothing, "idle");
    expect(asking(run.id)).toBe(true);
    expect(askingLong(run.id)).toBe(false);
    expect((await row(run.id)).note).toMatch(/^Waiting for your answer: no progress for 3 min\./);
    // An answer meant for the four-hour question that has made way answers nothing.
    expect(keepGoingOnLongExport(run.id, "card")).toBe(false);
    expect(asking(run.id)).toBe(true);

    expect(keepWaitingOnExport(run.id, "card")).toBe(true);
    await run.to(run.at() + 5, nothing, "idle");
    expect(asking(run.id)).toBe(false);
    expect(askingLong(run.id)).toBe(true);
    expect((await row(run.id)).note.startsWith(longRunNoteForAssistant())).toBe(true);

    expect(keepGoingOnLongExport(run.id, "card")).toBe(true);
    await run.to(run.at() + 60, NINE_HOURS);
    expect(askingLong(run.id)).toBe(false);
    await run.end("finish");
    expect(stateOf(run.id)).toBe("done");
    const { story } = await reported();
    expect(questionsIn(story)).toEqual([
      "dialog_shown:clock",
      "dialog_choice:dismiss",
      "dialog_shown:frozen",
      "dialog_choice:continue",
      "dialog_shown:clock",
      "dialog_choice:continue",
    ]);
  });
});
