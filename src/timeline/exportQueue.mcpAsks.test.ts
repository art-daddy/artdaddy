// An export an outside assistant asked for over MCP (art-daddy/backlog#320) meets the questions an export asks while it
// runs (art-daddy/backlog#286), played through the app's own queue on a fake clock (src/test/exportRunKit.ts). The
// question before an export starts waits for the person in ArtDaddy's window while its caller is answered at once
// (exportAwaiting.ts); the no-progress question is put on a running export's card. They are put at different moments of
// an export's life and in different places, so neither answers, replaces or repeats the other, and the export the caller
// follows is the one that is asked about, under the job id the caller holds.
import { beforeEach, describe, expect, it, vi } from "vitest";

import { askForAttention } from "../lib/attention";
import { liveFeedOf, useExportJob } from "../store/exportJob";
import { answerQuestion, mountQuestionHost, useExportQuestions } from "../store/exportQuestionHost";
import { described, earlier, feedOf, fresh, startRun, steady, useKit } from "../test/exportRunKit";
import { AWAITING_STATE } from "./exportAwaiting";
import { __resetFacts3c } from "./exportFacts3c";
import {
  cancelExport,
  endExportLane,
  exportLaneFiles,
  exportsInFlight,
  keepWaitingOnExport,
  listExportRecords,
  listExports,
  manageExportsTool,
  openExportLane,
  stopExportsForQuit,
  submitExports,
  whenExportsSettle,
  whenExportTelemetrySettles,
} from "./exportQueue";
import { STALL_STOP_SECONDS } from "./exportTrace";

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

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;
type Kit = Awaited<ReturnType<typeof fresh>>;

const nothing = () => null;
const list = async (): Promise<Any[]> =>
  ((await manageExportsTool({ action: "list" })) as { exports: Any[] }).exports;
const row = async (id: string): Promise<Any> => (await list()).find((r) => r.job_id === id);
const asking = (id: string): boolean => liveFeedOf(useExportJob.getState(), id)?.asking === true;
const stateOf = (id: string) => listExportRecords().find((r) => r.job_id === id)?.state;
const question = () => useExportQuestions.getState().open;
/** The dialog events of the story the last report told: each question as it was shown, and how it went. */
async function questionsTold(): Promise<string[]> {
  await whenExportTelemetrySettles();
  const report = exportBeacon.mock.calls.at(-1)?.[0] as Any;
  return report.trace
    .map((e: Any) => (e.v ? `${e.e}:${e.v}` : e.e))
    .filter((s: string) => s.startsWith("dialog_"));
}

/** An export asked for over MCP, made as exportItems.ts exportToolCall makes it: with its lane's signal. Its check asks
 *  the person first (an earlier export of the same video took ten minutes: "This export will take a while"), in the
 *  dialog. Resolves once the person is asked, the moment its caller is answered, with the job id the caller holds. */
async function askedOverMcp(kit: Kit, dest = "C:/out/agent.mp4") {
  useExportJob.setState({ calibrations: [earlier(600)] });
  const lane = openExportLane(new AbortController().signal);
  const stage = `${dest}.part-x`;
  let wake!: () => void;
  const gate = new Promise<void>((resolve) => (wake = resolve));
  const request = submitExports([
    described(kit.store, {
      destPath: dest,
      stagePath: stage,
      filename: "agent.mp4",
      supervisor: kit.jobs,
      via: "mcp",
      submissionSignal: lane.signal,
      run: async (signal: AbortSignal, id: string) => {
        await kit.jobs.submit({ id, lane: "measurement", program: "ffmpeg", args: [], meta: {} });
        await Promise.race([
          gate,
          new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve())),
        ]);
        if (signal.aborted) {
          kit.jobs.exit(id, 255, "");
          throw new Error("ffmpeg render failed (code=255)");
        }
        kit.jobs.exit(id, 0, "");
        await kit.fs.writeBytes(stage, new Uint8Array([1, 2, 3]));
        return {};
      },
    }),
  ]);
  const first = await Promise.race([
    lane.waiting.then(() => "asked"),
    request.then(
      () => "admitted",
      () => "refused",
    ),
  ]);
  if (first !== "asked")
    throw new Error(`the check asked the person nothing: the request was ${first}`);
  const [file] = exportLaneFiles(lane);
  return { id: file!.id, lane, request, finish: () => wake() };
}

describe("an export asked for over MCP and the questions an export asks while it runs", () => {
  it("once it runs and stands still, it is asked about under the job id its caller holds, and the caller's cancel answers that question", async () => {
    const kit = await fresh();
    mountQuestionHost();
    const mcp = await askedOverMcp(kit);
    expect(await row(mcp.id)).toMatchObject({ state: AWAITING_STATE });
    answerQuestion(question()!.id, "continue", "dialog");
    expect((await mcp.request).map((s) => s.job_id)).toEqual([mcp.id]);
    endExportLane(mcp.lane, null);
    await vi.waitFor(() => expect(kit.jobs.started).toContain(mcp.id));

    // It moves for 40 s, then nothing at all moves.
    const render = feedOf({ id: mcp.id, jobs: kit.jobs }, "idle");
    await render.to(40, steady(400));
    await render.wait(STALL_STOP_SECONDS + 20);
    expect(asking(mcp.id)).toBe(true);
    expect(stateOf(mcp.id)).toBe("running");
    expect(kit.jobs.killed).toEqual([]);
    // The caller finds one row under the id it holds: the running export's own, which says it waits for the person.
    const rows = (await list()).filter((r) => r.job_id === mcp.id);
    expect(rows).toEqual([expect.objectContaining({ state: "running" })]);
    expect(rows[0].note).toMatch(/^Waiting for your answer: no progress for 3 min\./);

    // The caller's cancel, with that id, stops the running export, and is the answer to its question.
    expect(await manageExportsTool({ action: "cancel", job_id: mcp.id })).toMatchObject({
      ok: true,
      cancelled: true,
    });
    await whenExportsSettle();
    expect(stateOf(mcp.id)).toBe("cancelled");
    // Each question was put once and answered once: the one before it started by the person, the one while it ran by the
    // assistant.
    expect(await questionsTold()).toEqual([
      "dialog_shown:confirm",
      "dialog_choice:continue",
      "dialog_shown:frozen",
      "dialog_choice:cancel",
    ]);
  });

  it("a running export asked about while an MCP export's question waits: both stay up, and an answer to one leaves the other", async () => {
    const kit = await fresh();
    // An export of the person's own is running when the assistant's comes in.
    const theirs = await startRun({ kit });
    await theirs.to(40, steady(400));
    mountQuestionHost();
    const mcp = await askedOverMcp(kit);
    const confirm = question()!;
    const confirmWait = vi.mocked(askForAttention).mock.calls.at(-1)?.[0];
    expect(confirmWait?.aborted).toBe(false);

    // The running export stands still while the question waits: it is asked about too, on its card.
    await theirs.to(40 + STALL_STOP_SECONDS + 20, nothing, "idle");
    expect(asking(theirs.id)).toBe(true);
    expect(question()?.id).toBe(confirm.id);
    expect((await row(theirs.id)).note).toMatch(
      /^Waiting for your answer: no progress for 3 min\./,
    );
    expect(await row(mcp.id)).toMatchObject({ state: AWAITING_STATE });

    // Keep waiting answers the running export's question only: the MCP export's question still waits, and still calls the
    // person.
    expect(keepWaitingOnExport(theirs.id, "card")).toBe(true);
    expect(asking(theirs.id)).toBe(false);
    expect(question()?.id).toBe(confirm.id);
    expect(confirmWait?.aborted).toBe(false);

    // It stands still for another whole interval: asked about again, while the same question still waits.
    await theirs.to(theirs.at() + STALL_STOP_SECONDS + 10, nothing, "idle");
    expect(asking(theirs.id)).toBe(true);
    expect(question()?.id).toBe(confirm.id);

    // Continue answers the MCP export's question only: the running export is still asked about, and the MCP export waits
    // in line behind it under the id its caller holds. Its question is not put again.
    answerQuestion(confirm.id, "continue", "dialog");
    expect((await mcp.request).map((s) => s.job_id)).toEqual([mcp.id]);
    endExportLane(mcp.lane, null);
    expect(question()).toBeNull();
    expect(asking(theirs.id)).toBe(true);
    expect(await row(mcp.id)).toMatchObject({ state: "queued", queue_position: 1 });
    // The call for the answered question ended; the running export's question still calls the person.
    expect(confirmWait?.aborted).toBe(true);
    expect(
      vi
        .mocked(askForAttention)
        .mock.calls.some(([until]) => until !== confirmWait && (!until || !until.aborted)),
    ).toBe(true);

    // The person stops the running export: the MCP export starts, and nothing asks about it before it runs.
    expect(cancelExport(theirs.id, "person_card")).toBe(true);
    await vi.waitFor(() => expect(kit.jobs.started).toContain(mcp.id));
    expect(stateOf(theirs.id)).toBe("cancelled");
    expect(question()).toBeNull();
    expect(asking(mcp.id)).toBe(false);
    mcp.finish();
    await whenExportsSettle();
    expect(stateOf(mcp.id)).toBe("done");
    expect(await questionsTold()).toEqual(["dialog_shown:confirm", "dialog_choice:continue"]);
  });

  // Review round 1 of art-daddy/artdaddy#295: the queue does not list an export whose question waits on the person, yet the person asked for it. Quitting
  // asks first (App.tsx), and its Quit cancels it, as it does a queued one.
  it("one whose question waits on the person counts for a quit, and the quit's stop cancels it before it starts", async () => {
    const kit = await fresh();
    mountQuestionHost();
    const mcp = await askedOverMcp(kit);
    expect(listExports()).toEqual([]);
    expect(exportsInFlight()).toBe(true);
    await stopExportsForQuit();
    expect(mcp.lane.signal.aborted).toBe(true);
    const admitted = await mcp.request.then(
      (specs) => specs.map((s) => s.job_id),
      () => [],
    );
    expect(admitted).toEqual([]);
    // Its call ends the lane once the request has ended (exportItems.ts `exportToolCall`).
    endExportLane(mcp.lane, null);
    expect(exportsInFlight()).toBe(false);
    expect(kit.jobs.started).not.toContain(mcp.id);
  });
});
