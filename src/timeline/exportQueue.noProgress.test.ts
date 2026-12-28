// An export that makes no progress, played through the app's own queue on a fake clock (src/test/exportRunKit.ts): since
// 2 Dec 2026 the app never stops it by itself (the owner's decision, art-daddy/backlog#286). Where its no-progress rule
// fires, the card asks "No progress for 3 min: Keep waiting / Stop" and the taskbar flashes; the question goes by itself
// when the export moves again, Keep waiting lets it run on (the question may come back after another whole interval), and
// Stop is the person's cancel. The assistant, in the app and over MCP, reads the same state in `manage_exports`. Every test
// looks at what a person, the assistant and the report see: the run's state, the card's words, the list's row and the
// story the report tells.
import { beforeEach, describe, expect, it, vi } from "vitest";

import { __setExportFlag } from "../api/exportFlags";
import { askForAttention } from "../lib/attention";
import { liveFeedOf, useExportJob } from "../store/exportJob";
import { fresh, startRun, steady, useKit, type Run } from "../test/exportRunKit";
import { __resetFacts3c } from "./exportFacts3c";
import {
  cancelExport,
  keepWaitingOnExport,
  listExportRecords,
  manageExportsTool,
  whenExportTelemetrySettles,
} from "./exportQueue";
import { STALL_STOP_SECONDS } from "./exportTrace";
import { describeLiveStatus, describeNoProgressQuestion } from "./exportWords";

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

/** The render moved for its first 40 s, then nothing at all: no report, its processes idle. */
const MOVED_UNTIL = 40;
const nothing = () => null;

const row = async (id: string): Promise<Any> =>
  ((await manageExportsTool({ action: "list" })) as { exports: Any[] }).exports.find(
    (r) => r.job_id === id,
  );
const feed = (id: string) => liveFeedOf(useExportJob.getState(), id);
const asking = (id: string): boolean => feed(id)?.asking === true;
const stateOf = (id: string) => listExportRecords().find((r) => r.job_id === id)?.state;
/** The report the export's end sent, and its story as `event:value` words. */
async function reported(): Promise<{ report: Any; story: string[] }> {
  await whenExportTelemetrySettles();
  const report = exportBeacon.mock.calls.at(-1)?.[0] as Any;
  return { report, story: report.trace.map((e: Any) => (e.v ? `${e.e}:${e.v}` : e.e)) };
}

/** The no-progress questions in a story, as shown and as they went: its dialog events from the first question on (an export
 *  may meet the pre-start question before it runs, which is told with the same two events). */
function questionsIn(story: string[]): string[] {
  const first = story.findIndex((s) => /^dialog_shown:(frozen|slow_start|spinning)$/.test(s));
  return first < 0 ? [] : story.slice(first).filter((s) => s.startsWith("dialog_"));
}
/** The first answer to a no-progress question in a report's trace. */
function firstAnswer(report: Any): Any {
  const trace: Any[] = report.trace;
  const first = trace.findIndex(
    (e) => e.e === "dialog_shown" && ["frozen", "slow_start", "spinning"].includes(e.v),
  );
  return trace.slice(first).find((e) => e.e === "dialog_choice");
}

/** A run that moved for 40 s and then stood still, played on until `seconds` of no progress. */
async function frozenFor(seconds: number, run?: Run): Promise<Run> {
  const r = run ?? (await startRun());
  if (!run) await r.to(MOVED_UNTIL, steady(400));
  await r.to(MOVED_UNTIL + seconds, nothing, "idle");
  return r;
}

describe("a frozen export is asked about, never stopped", () => {
  it("shows the question at three minutes and is still running, still asked, at 3, 10 and 30 minutes", async () => {
    const run = await frozenFor(STALL_STOP_SECONDS - 10);
    expect(asking(run.id)).toBe(false);
    expect(vi.mocked(askForAttention)).not.toHaveBeenCalled();

    for (const minutes of [3, 10, 30]) {
      await frozenFor(minutes * 60 + 5, run);
      expect(stateOf(run.id), `${minutes} min`).toBe("running");
      expect(asking(run.id), `${minutes} min`).toBe(true);
      expect(run.jobs.killed, `${minutes} min`).toEqual([]);
      // The card and the assistant count the same silence.
      expect(describeNoProgressQuestion(feed(run.id)!, Date.now())).toBe(
        `No progress for ${minutes} min`,
      );
      expect(describeLiveStatus(feed(run.id)!, Date.now())).toMatch(
        new RegExp(`^No progress for ${minutes} min · `),
      );
      expect((await row(run.id)).note).toMatch(
        new RegExp(`^Waiting for your answer: no progress for ${minutes} min\\.`),
      );
    }
    // One question, one flash of the taskbar: it stays up, it is not put again.
    expect(vi.mocked(askForAttention)).toHaveBeenCalledTimes(1);
    expect(cancelExport(run.id, "person_card")).toBe(true);
    await run.end("finish");
    const { story } = await reported();
    expect(questionsIn(story).filter((s) => s.startsWith("dialog_shown"))).toEqual([
      "dialog_shown:frozen",
    ]);
  });

  it("takes the question away by itself when the export moves again, and the export finishes", async () => {
    const run = await frozenFor(STALL_STOP_SECONDS + 20);
    expect(asking(run.id)).toBe(true);
    await run.to(run.at() + 5, (t) => ({ fraction: 0.2 + t / 10_000 })); // a new picture
    expect(asking(run.id)).toBe(false);
    const moving = await row(run.id);
    expect(moving.note ?? "").not.toMatch(/Waiting for your answer/);
    expect(moving).not.toHaveProperty("stalled_for_s");
    await run.end("finish");
    expect(stateOf(run.id)).toBe("done");
    const { report, story } = await reported();
    expect(report.status).toBe("done");
    expect(story).toEqual(
      expect.arrayContaining(["dialog_shown:frozen", "dialog_choice:dismiss", "outcome:done"]),
    );
    // The app took it away: the answerer is the app itself.
    expect(firstAnswer(report)).toMatchObject({ v: "dismiss", m: 4 });
  });
});

describe("the person's answer", () => {
  it.each([
    ["the card's Stop", "person_card", 2],
    ["the Export dialog's Stop", "person_dialog", 1],
  ] as const)(
    "%s ends it as the person's cancel, and the story tells the cancel followed the question",
    async (_where, by, code) => {
      const run = await frozenFor(STALL_STOP_SECONDS + 20);
      expect(cancelExport(run.id, by)).toBe(true);
      await run.end("finish");
      expect(stateOf(run.id)).toBe("cancelled");
      const after = await row(run.id);
      expect(after).toMatchObject({ state: "cancelled" });
      expect(after).not.toHaveProperty("failure_code");
      const { report, story } = await reported();
      expect(report.status).toBe("cancelled");
      expect(story).not.toContain("outcome:failed");
      expect(story.some((s) => s.startsWith("stall_detected:"))).toBe(false);
      const from = story.indexOf("dialog_shown:frozen");
      expect(from).toBeGreaterThanOrEqual(0);
      expect(story.slice(from)).toEqual(
        expect.arrayContaining(["dialog_choice:cancel", `cancelled:${by}`, "outcome:cancelled"]),
      );
      expect(story.indexOf("dialog_choice:cancel")).toBe(story.indexOf(`cancelled:${by}`) - 1);
      expect(firstAnswer(report)).toMatchObject({ v: "cancel", m: code });
    },
  );

  it("the assistant cancels only on the person's word, and that cancel too answers the question", async () => {
    const run = await frozenFor(STALL_STOP_SECONDS + 20);
    const answer = (await manageExportsTool({ action: "cancel", job_id: run.id })) as Any;
    expect(answer).toMatchObject({ ok: true, cancelled: true });
    await run.end("finish");
    const { story, report } = await reported();
    expect(story).toEqual(expect.arrayContaining(["dialog_choice:cancel", "cancelled:assistant"]));
    expect(firstAnswer(report)).toMatchObject({ v: "cancel", m: 3 });
  });

  it("Keep waiting lets it run on: the question goes, and comes back only after another three minutes with no progress", async () => {
    const run = await frozenFor(STALL_STOP_SECONDS + 20);
    expect(keepWaitingOnExport(run.id, "card")).toBe(true);
    expect(asking(run.id)).toBe(false);
    expect(keepWaitingOnExport(run.id, "card")).toBe(false); // nothing is up to answer twice
    expect(stateOf(run.id)).toBe("running");
    expect((await row(run.id)).note).not.toMatch(/Waiting for your answer/);
    const answeredAt = run.at();
    await run.to(answeredAt + STALL_STOP_SECONDS - 10, nothing, "idle");
    expect(asking(run.id)).toBe(false);
    await run.to(answeredAt + STALL_STOP_SECONDS + 5, nothing, "idle");
    expect(asking(run.id)).toBe(true);
    expect(vi.mocked(askForAttention)).toHaveBeenCalledTimes(2);
    expect((await row(run.id)).note).toMatch(/^Waiting for your answer: no progress for 6 min\./);
    // And it can still finish.
    await run.to(run.at() + 5, (t) => ({ fraction: 0.5 + t / 10_000 }));
    await run.end("finish");
    expect(stateOf(run.id)).toBe("done");
    const { story, report } = await reported();
    expect(questionsIn(story)).toEqual([
      "dialog_shown:frozen",
      "dialog_choice:continue",
      "dialog_shown:frozen",
      "dialog_choice:dismiss",
    ]);
    expect(firstAnswer(report)).toMatchObject({ v: "continue", m: 2 });
  });

  it("Keep waiting in the Export dialog is told as the dialog's answer", async () => {
    const run = await frozenFor(STALL_STOP_SECONDS + 20);
    expect(keepWaitingOnExport(run.id, "dialog")).toBe(true);
    await run.end("finish");
    const { report } = await reported();
    expect(firstAnswer(report)).toMatchObject({ v: "continue", m: 1 });
  });
});

describe("the switches turn it all off", () => {
  it.each(["stall_stop", "idle_rule"] as const)(
    "with %s off, half an hour without progress asks nothing and stops nothing; the stall is only logged",
    async (flag) => {
      __setExportFlag(flag, false);
      const run = await frozenFor(30 * 60);
      expect(stateOf(run.id)).toBe("running");
      expect(asking(run.id)).toBe(false);
      expect(run.jobs.killed).toEqual([]);
      expect(vi.mocked(askForAttention)).not.toHaveBeenCalled();
      expect((await row(run.id)).note).not.toMatch(/Waiting for your answer|asks them/);
      expect(cancelExport(run.id, "person_card")).toBe(true);
      await run.end("finish");
      const { story } = await reported();
      expect(story).toContain("stall_detected");
      expect(questionsIn(story)).toEqual([]);
    },
  );

  it("a switch turned off takes a question that is up away, and one turned back on asks again", async () => {
    const run = await frozenFor(STALL_STOP_SECONDS + 20);
    expect(asking(run.id)).toBe(true);
    __setExportFlag("stall_stop", false);
    await run.to(run.at() + 5, nothing, "idle");
    expect(asking(run.id)).toBe(false);
    expect(stateOf(run.id)).toBe("running");
    __setExportFlag("stall_stop", true);
    await run.to(run.at() + 5, nothing, "idle");
    expect(asking(run.id)).toBe(true);
    await run.end("finish");
  });
});

describe("what production can count of a stuck export on the graphics chip (the owner, 2 Dec 2026: measure, then decide)", () => {
  // The user-journey run reads the export reports: an export on the chip (`encoder` a chip maker), asked the no-progress
  // question (`dialog_shown` with the stall kind), what became of each question (the `dialog_choice` after it: continue is Keep
  // waiting, cancel is a Stop and `m` says who, dismiss with `m` 4 is the app taking it away), and the encoder of the next
  // export of the same project (`project_id` and `owner`). No new field is needed: these tests hold the ones there are.
  const ON_CHIP = {
    project_id: "project-launch",
    choice: { encoder: "nvidia", chip: "nvidia", reason: "chip_default", tests: [] },
  };
  /** Each no-progress question of a report, as [stall kind, what became of it, who]. */
  const questionsOf = (report: Any): Array<[string, string | undefined, number | undefined]> => {
    const trace: Any[] = report.trace;
    return trace.flatMap((event, i) => {
      if (event.e !== "dialog_shown" || !["frozen", "slow_start", "spinning"].includes(event.v))
        return [];
      const answer = trace.slice(i + 1).find((later) => later.e === "dialog_choice");
      return [[event.v, answer?.v, answer?.m]];
    });
  };
  const stuckOnChip = async (kit?: Awaited<ReturnType<typeof fresh>>): Promise<Run> => {
    const run = await startRun({ meta: ON_CHIP, ...(kit ? { kit } : {}) });
    await run.to(MOVED_UNTIL, steady(400));
    await run.to(MOVED_UNTIL + STALL_STOP_SECONDS + 20, nothing, "idle");
    expect(asking(run.id)).toBe(true);
    return run;
  };

  it("tells each answer apart on the chip's report: Keep waiting, Stop, and the question going by itself", async () => {
    const waited = await stuckOnChip();
    expect(keepWaitingOnExport(waited.id, "card")).toBe(true);
    await waited.to(waited.at() + 5, (t) => ({ fraction: 0.2 + t / 10_000 }));
    await waited.end("finish");
    const kept = (await reported()).report;
    expect(kept).toMatchObject({ status: "done", encoder: "nvidia", project_id: "project-launch" });
    expect(questionsOf(kept)).toEqual([["frozen", "continue", 2]]);

    const moved = await stuckOnChip();
    await moved.to(moved.at() + 5, (t) => ({ fraction: 0.2 + t / 10_000 }));
    await moved.end("finish");
    expect(questionsOf((await reported()).report)).toEqual([["frozen", "dismiss", 4]]);

    const stopped = await stuckOnChip();
    expect(cancelExport(stopped.id, "person_dialog")).toBe(true);
    await stopped.end("finish");
    const stop = (await reported()).report;
    expect(stop).toMatchObject({ status: "cancelled", encoder: "nvidia" });
    expect(questionsOf(stop)).toEqual([["frozen", "cancel", 1]]);
  });

  it("names the encoder of the next export of the same project, after a Stop", async () => {
    const kit = await fresh();
    const stuck = await stuckOnChip(kit);
    expect(cancelExport(stuck.id, "person_card")).toBe(true);
    await stuck.end("finish");
    // The person exports the project again with the chip switched off in the Export dialog.
    const again = await startRun({
      kit,
      meta: {
        project_id: "project-launch",
        choice: { encoder: "x264", reason: "person", tests: [] },
      },
    });
    await again.to(30, steady(30));
    await again.end("finish");
    await whenExportTelemetrySettles();
    const [first, next] = exportBeacon.mock.calls.map(([report]) => report as Any);
    expect(first).toMatchObject({
      status: "cancelled",
      encoder: "nvidia",
      project_id: "project-launch",
    });
    expect(questionsOf(first)).toEqual([["frozen", "cancel", 2]]);
    expect(next).toMatchObject({
      status: "done",
      encoder: "x264",
      mode_reason: "person",
      project_id: "project-launch",
    });
  });
});

describe("an export that never stalls", () => {
  it("is never asked about: the same rows and the same story as before the question existed", async () => {
    const run = await startRun({ history: 400 });
    const looks: Any[] = [];
    for (const t of [30, 120, 300, 395]) {
      await run.to(t, steady(400));
      // `mode` and `size` are no part of the question: a render's choice and size, the `export` reply's own two words (art-daddy/backlog#609), the same at every look.
      const { job_id: _id, mode, size, ...rest } = await row(run.id);
      expect({ mode, size }).toEqual({ mode: "quality", size: "1920x1080" });
      looks.push(rest);
    }
    await run.end("finish");
    expect(stateOf(run.id)).toBe("done");
    expect(vi.mocked(askForAttention)).not.toHaveBeenCalled();
    const { report } = await reported();
    const trace = report.trace.map(({ e, v, n, m }: Any) => ({ e, v, n, m }));
    // Frozen on the tree before the question (7de6e335): an export that keeps moving reads, and is reported, exactly as it was.
    expect({ looks, trace, status: report.status }).toEqual(STEADY_BEFORE);
  });
});

/** Captured on the tree before the question (7de6e335, #86's head as QA passed it) by this same run: what the assistant's
 *  list says at 30, 120, 300 and 395 s, and the story the report tells. */
const STEADY_BEFORE = {
  looks: [
    { elapsed_s: 30, progress_percent: 8, time_left_s: 360 },
    { elapsed_s: 120, progress_percent: 30, time_left_s: 300 },
    { elapsed_s: 300, progress_percent: 75, time_left_s: 120 },
    { elapsed_s: 395, progress_percent: 99 },
  ].map((look) => ({
    filename: "film.mp4",
    state: "running",
    expected_s: 400,
    stage: "rendering",
    ...look,
  })),
  trace: [
    { e: "requested", v: "chat", n: 0, m: 0 },
    { e: "stage", v: "preparing", n: 0, m: 0 },
    { e: "stage", v: "rendering", n: 0, m: 0 },
    { e: "stage", v: "checking", n: 0, m: 0 },
    { e: "stage", v: "saving", n: 0, m: 0 },
    { e: "outcome", v: "done", n: 395, m: 0 },
  ],
  status: "done",
};
