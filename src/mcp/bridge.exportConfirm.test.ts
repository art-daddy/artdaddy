// An export an outside assistant asks for over MCP, when the check before it has to ask the person (art-daddy/backlog#320).
//
// An outside agent asked for an export. The app asked its question in its own window, where nobody was looking; the outside
// program stopped waiting and cancelled its call, the question went with the call, and the export ended "cancelled before
// submission". The fix the owner agreed: the call is answered at once with the export's job id and "waiting for your
// confirmation in the ArtDaddy window"; the question stays until the person answers it, whatever becomes of the call; the
// agent follows the export with manage_exports.
//
// Driven through the whole path a call takes: Rust's request and cancel events, the real bridge, the real tool host and
// registry, the real `export` tool, queue, question store and job ledger, and the app process played by FakeJobs on a
// project on a fake disk. Stand-ins: Tauri's IPC, the project list, what the PC says about itself, the graphics chip lookup,
// the taskbar call and the report's network.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { setClerkTokenProvider } from "../api/auth";
import { __testing as gate } from "../api/sessionGate";
import { signInAs } from "../test/signInKit";
import type { ProjectStoreAccess } from "../tools/store";
import type { CommandRunner } from "../tools/command";

const h = vi.hoisted(() => ({
  handlers: new Map<string, (event: { payload: unknown }) => void>(),
  replies: [] as Array<{ id: number; payload: unknown }>,
  /** The project the tool host opens: the rig's own store and runner. */
  rig: null as { store: unknown; runner: unknown } | null,
  /** The longest an export may run: the check judges an export "long" or "slow" only against it. */
  executionSeconds: 28_800 as number | null,
  /** Holds the PC's numbers back until released, so a cancel can arrive while the check runs. */
  gate: null as Promise<void> | null,
  measured: 0,
  /** The room on the drive of a destination, when a test says (null: not known). */
  freeAt: null as ((dest: string) => number | null) | null,
  /** What an export is estimated to need on disk, when a test says. */
  needs: null as { temporaryBytes: number; finalBytes: number } | null,
  reported: [] as Array<Record<string, unknown>>,
}));

vi.mock("../platform", () => ({
  platform: { name: "tauri", capabilities: { localTools: true, fileSystem: true }, apiBaseUrl: "" },
}));
vi.mock("../observability/sentry", () => ({ captureError: () => undefined }));
vi.mock("../api/appEvents", () => ({ reportMcpEvent: () => undefined }));
vi.mock("./instructions", () => ({ mcpInstructions: async () => "instructions" }));
vi.mock("../update/compatibility", async (original) => ({
  ...(await original<typeof import("../update/compatibility")>()),
  compatibilityAllowsWork: () => true,
  assertCompatibleClient: () => undefined,
}));
vi.mock("@tauri-apps/api/event", () => ({
  listen: async (name: string, handler: (event: { payload: unknown }) => void) => {
    h.handlers.set(name, handler);
    return () => undefined;
  },
}));
vi.mock("@tauri-apps/api/core", () => ({
  invoke: async (cmd: string, args?: { id?: number; payload?: unknown }) => {
    if (cmd === "mcp_reply") h.replies.push({ id: Number(args?.id), payload: args?.payload });
    return { running: true, port: 19787 };
  },
}));
vi.mock("../store/projects", () => ({
  useProjects: {
    getState: () => ({
      activeId: "proj",
      active: { id: "proj", name: "Proj" },
      projects: [{ id: "proj", name: "Proj" }],
      refresh: async () => undefined,
    }),
  },
}));
vi.mock("../tools/dataRoot", async (original) => ({
  ...(await original<typeof import("../tools/dataRoot")>()),
  projectDirFor: async () => "C:/proj",
}));
vi.mock("../tools/tauri", () => ({
  makeTauriContext: async () => ({ store: h.rig!.store, runner: h.rig!.runner }),
}));
vi.mock("../platform/host", async (original) => ({
  ...(await original<typeof import("../platform/host")>()),
  resolveExportResources: vi.fn(async (dest: string) => {
    h.measured++;
    if (h.gate) await h.gate;
    return {
      total_memory_bytes: null,
      available_memory_bytes: 8 * 1024 ** 3,
      scratch_free_bytes: null,
      destination_free_bytes: h.freeAt ? h.freeAt(dest) : null,
      budgets: { memoryBytes: null, temporaryBytes: null, executionSeconds: h.executionSeconds },
      adapters: [],
    };
  }),
}));
vi.mock("../timeline/chipTest", async (original) => ({
  ...(await original<typeof import("../timeline/chipTest")>()),
  findChip: vi.fn(async () => ({ chip: null, events: [] })),
  markChipSuspect: vi.fn(),
}));
// What an export of the project is estimated to need on disk, when a test says: this rig's history gives none.
vi.mock("../timeline/exportOptions", async (original) => {
  const real = await original<typeof import("../timeline/exportOptions")>();
  return {
    ...real,
    estimateExport: (...args: Parameters<typeof real.estimateExport>) => ({
      ...real.estimateExport(...args),
      ...(h.needs ?? {}),
    }),
  };
});
vi.mock("../api/exportEvents", async (original) => ({
  ...(await original<typeof import("../api/exportEvents")>()),
  reportExport: async (event: Record<string, unknown>) => {
    h.reported.push(event);
  },
}));
const attention = vi.hoisted(() => ({
  askForAttention: vi.fn(async (_until?: AbortSignal) => undefined),
}));
vi.mock("../lib/attention", () => attention);
/** The waits on the person reported to lib/attention that have not ended. One reported with no end never ends: it is held
 *  until the person is next at the window, whatever became of what they were called for. */
const callingThem = (): number =>
  attention.askForAttention.mock.calls.filter(([until]) => !until || !until.aborted).length;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

const REQUEST = "artdaddy://mcp-request";
const CANCEL = "artdaddy://mcp-cancel";
const AGENT = { chatSessionId: "t1", branchId: 0, executionId: 1 };

type Kit = typeof import("../test/chipExportKit");
type Rig = Awaited<ReturnType<Kit["setupExport"]>>;
let kit: Kit;
let queue: typeof import("../timeline/exportQueue");
let questions: typeof import("../store/exportQuestionHost");
let unmountHost: () => void = () => undefined;

beforeAll(async () => {
  // The first call imports every tool the registry holds: paid once, here.
  const [bridge] = await Promise.all([
    import("./bridge"),
    import("../tools/host"),
    import("../tools"),
  ]);
  kit = await import("../test/chipExportKit");
  queue = await import("../timeline/exportQueue");
  questions = await import("../store/exportQuestionHost");
  const { useAuth } = await import("../store/auth");
  useAuth.setState({ status: "unlocked", hasStoredSession: true });
  await bridge.startMcpBridge();
}, 180_000);

beforeEach(async () => {
  h.replies.length = 0;
  h.reported.length = 0;
  h.executionSeconds = 28_800;
  h.gate = null;
  h.measured = 0;
  h.freeAt = null;
  h.needs = null;
  attention.askForAttention.mockClear();
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response("{}", { status: 200 })),
  );
  const { useAuth } = await import("../store/auth");
  useAuth.setState({ status: "unlocked", hasStoredSession: true });
  window.history.replaceState({}, "", "/p/proj");
  questions.__resetExportQuestions();
  unmountHost = questions.mountQuestionHost();
});

afterEach(async () => {
  // A test that failed half way leaves a question or an export open: both are ended, and the wait is bounded.
  const left = questions.useExportQuestions.getState().open;
  if (left) questions.answerQuestion(left.id, "cancel", "dialog");
  for (const open of queue.listExports()) queue.cancelExport(open.job_id, "app");
  await Promise.race([queue.whenExportsSettle(), new Promise((r) => setTimeout(r, 4_000))]);
  unmountHost();
  questions.__resetExportQuestions();
  queue.__resetExportQueue();
  const { __resetProjectJobs } = await import("../tools/genJobs");
  const { __resetJobSupervisor } = await import("../tools/jobSupervisor");
  const { closeToolHost } = await import("../tools/host");
  const { resetTestDocuments } = await import("../test/timelineKit");
  const { useExportJob } = await import("../store/exportJob");
  const { __setExportConfirmationForTests } = await import("../lib/confirm");
  __setExportConfirmationForTests(null);
  await resetTestDocuments();
  __resetProjectJobs();
  __resetJobSupervisor();
  closeToolHost();
  useExportJob.setState({ calibrations: [] });
  vi.unstubAllGlobals();
});

/** A project this PC has measured to take ten minutes, so an export an assistant asks for is told it will take a while
 *  first: the check asks the person. Its first, measuring export is gone from the list. */
async function slowProject(): Promise<Rig> {
  const t = await kit.longProject(null);
  // The measuring export's own report is not what these tests read.
  await queue.whenExportTelemetrySettles();
  h.reported.length = 0;
  h.rig = { store: t.store, runner: t.nextPage().runner };
  return t;
}

/** A project nothing has been measured on: the check asks nobody. */
async function freshProject(): Promise<Rig> {
  const t = await kit.setupExport();
  h.rig = { store: t.store as ProjectStoreAccess, runner: t.nextPage().runner as CommandRunner };
  return t;
}

let nextId = 1;
/** An outside agent's tools/call, as Rust hands it to the webview. Returns the bridge id Rust waits on. */
function send(name: string, args: Record<string, unknown>): number {
  const id = nextId++;
  h.handlers.get(REQUEST)!({
    payload: { id, method: "tools/call", params: { name, arguments: args }, client: {} },
  });
  return id;
}
/** The outside program gives up on a call: `notifications/cancelled`, which Rust maps to the bridge id and emits. */
const cancelCall = (id: number): void => h.handlers.get(CANCEL)!({ payload: { id } });
const replyOf = (id: number) => h.replies.find((r) => r.id === id)?.payload as Any;
const answerOf = (id: number): Any => JSON.parse(replyOf(id).content[0].text);
const question = () => questions.useExportQuestions.getState().open;

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
async function until(done: () => boolean, what: string, ticks = 1500): Promise<void> {
  for (let i = 0; i < ticks && !done(); i++) await tick();
  if (!done()) throw new Error(`never happened: ${what}`);
}
/** The reply to `id`, once one came; waits a little, never as long as the 3 minutes the outside program waited. */
async function answered(id: number): Promise<Any> {
  await until(() => replyOf(id) !== undefined, "the call was answered", 300);
  return answerOf(id);
}
/** A whole tools/call and its parsed answer. */
async function call(name: string, args: Record<string, unknown>): Promise<Any> {
  return answered(send(name, args));
}

/** The export call, up to the moment the person is asked. */
async function askedOverMcp(args: Record<string, unknown> = {}) {
  const id = send("export", args);
  await until(() => question() !== null, "the person was asked");
  return id;
}

describe("an export asked for over MCP that has to ask the person first", () => {
  it("answers the call at once with its job id, while the question stays open in the window", async () => {
    const t = await slowProject();
    const handedOver = t.jobs.submitted.length;
    const id = await askedOverMcp();
    const reply = await answered(id);
    expect(replyOf(id).isError).toBe(false);
    expect(reply).toMatchObject({
      ok: true,
      status: "awaiting_confirmation",
      job_id: expect.any(String),
      saved_to: "proj.mp4",
      question: question()!.question.title,
    });
    expect(reply.note).toMatch(/^Waiting for your confirmation in the ArtDaddy window\./);
    expect(reply.note).toMatch(/manage_exports/);
    expect(reply.note).toMatch(/Do not call export again/);
    // Still asked, and nothing started: the person has not said yes.
    expect(question()).not.toBeNull();
    expect(t.jobs.submitted).toHaveLength(handedOver);
    // The taskbar is asked to flash for it (the window may be behind another).
    expect(attention.askForAttention).toHaveBeenCalled();
  });

  it("keeps the question when the outside program cancels its call", async () => {
    await slowProject();
    const id = await askedOverMcp();
    // The reported journey: the outside program stopped waiting and sent notifications/cancelled for its call.
    cancelCall(id);
    for (let i = 0; i < 20; i++) await tick();
    expect(question(), "the question was put away with the call").not.toBeNull();
    expect((await answered(id)).status).toBe("awaiting_confirmation");
  });

  it("keeps the question when the call ends after it was answered, as an outside program's timeout ends it", async () => {
    await slowProject();
    const { dispatch } = await import("./bridge");
    const callSignal = new AbortController();
    const reply = dispatch(
      { id: 9_001, method: "tools/call", params: { name: "export", arguments: {} } },
      callSignal.signal,
    );
    await until(() => question() !== null, "the person was asked");
    const first = await Promise.race([
      reply,
      (async () => {
        for (let i = 0; i < 300; i++) await tick();
        return null;
      })(),
    ]);
    expect(first, "the call was answered while the question was open").not.toBeNull();
    callSignal.abort();
    for (let i = 0; i < 20; i++) await tick();
    expect(question(), "the end of the call put the question away").not.toBeNull();
  });

  it("starts the export on Continue, under the job id the caller holds", async () => {
    const t = await slowProject();
    const id = await askedOverMcp();
    const jobId = (await answered(id)).job_id as string;
    questions.answerQuestion(question()!.id, "continue", "dialog");
    await until(
      () => t.jobs.submitted.some((spec) => spec.id === jobId),
      "the export was handed to the app process under the caller's id",
    );
    const listed = await call("manage_exports", { action: "list", job_id: jobId });
    expect(listed.exports).toEqual([expect.objectContaining({ job_id: jobId, state: "running" })]);
    t.jobs.exit(jobId, 0);
    expect((await queue.whenExportEnds(jobId))?.state).toBe("done");
    await queue.whenExportsSettle();
    expect(await t.fs.exists(kit.DEST)).toBe(true);
    const done = await call("manage_exports", { action: "list", job_id: jobId });
    expect(done.exports).toEqual([expect.objectContaining({ job_id: jobId, state: "done" })]);
  });

  it("ends declined when the person chooses Cancel (or puts it away with Escape): nothing starts, and it is reported declined", async () => {
    const t = await slowProject();
    const handedOver = t.jobs.submitted.length;
    const id = await askedOverMcp();
    const jobId = (await answered(id)).job_id as string;
    questions.answerQuestion(question()!.id, "cancel", "dialog");
    await until(() => h.reported.length > 0, "the refusal was reported");
    expect(question()).toBeNull();
    expect(t.jobs.submitted).toHaveLength(handedOver);
    const listed = await call("manage_exports", { action: "list", job_id: jobId });
    expect(listed.exports).toEqual([
      expect.objectContaining({ job_id: jobId, state: "declined", note: expect.any(String) }),
    ]);
    expect(listed).not.toHaveProperty("retry_after_s");
    expect(h.reported).toHaveLength(1);
    expect(h.reported[0]).toMatchObject({ status: "declined", operation: "render" });
    // The report as it goes over the wire: the reason code `declined` (api/exportReason.ts).
    expect(await onTheWire(h.reported[0])).toMatchObject({
      status: "declined",
      reason_code: "declined",
    });
    // Nothing to cancel any more, and nothing to start again.
    expect(await call("manage_exports", { action: "cancel", job_id: jobId })).toMatchObject({
      ok: true,
      cancelled: false,
      state: "declined",
    });
  });

  // The question can still be open when another account signs in (art-daddy/backlog#224).
  it("is reported under the account it was asked for, also when another one is signed in by the answer", async () => {
    await slowProject();
    try {
      await signInAs("user_a");
      await answered(await askedOverMcp());
      await signInAs("user_b");
      questions.answerQuestion(question()!.id, "cancel", "dialog");
      await until(() => h.reported.length > 0, "the refusal was reported");
      expect(h.reported).toEqual([
        expect.objectContaining({ status: "declined", operation: "render", owner: "user_a" }),
      ]);
    } finally {
      gate.reset();
      setClerkTokenProvider(null);
    }
  });

  it("is listed by manage_exports as waiting for the person, and cancel stops it and puts the question away", async () => {
    const t = await slowProject();
    const handedOver = t.jobs.submitted.length;
    const id = await askedOverMcp();
    const jobId = (await answered(id)).job_id as string;
    const listed = await call("manage_exports", { action: "list" });
    expect(listed.exports).toEqual([
      expect.objectContaining({
        job_id: jobId,
        filename: "proj.mp4",
        state: "awaiting_confirmation",
        question: question()!.question.title,
        elapsed_s: expect.any(Number),
      }),
    ]);
    expect(listed.note).toMatch(/1 export is unfinished/);
    expect(await call("manage_exports", { action: "cancel", job_id: jobId })).toEqual({
      ok: true,
      cancelled: true,
    });
    await until(() => question() === null, "the question was put away");
    await until(() => h.reported.length > 0, "the cancel was reported");
    expect(h.reported[0]).toMatchObject({ status: "cancelled" });
    const after = await call("manage_exports", { action: "list", job_id: jobId });
    expect(after.exports).toEqual([expect.objectContaining({ job_id: jobId, state: "cancelled" })]);
    expect(t.jobs.submitted).toHaveLength(handedOver);
  });

  it("files asked for together wait on one question: a cancel of one withdraws every file of the request", async () => {
    const t = await slowProject();
    const { addClipsTool } = await import("../timeline/placement");
    await addClipsTool(
      { entries: [{ media_ref: "a.mp4", timeline_in: 60, timeline_out: 120 }] },
      { store: t.store, runner: t.nextPage().runner },
    );
    const { loadTimeline } = await import("../timeline/engine");
    const clipIds = (await loadTimeline(t.store)).tracks![0].clips!.map((clip) => String(clip.id));
    expect(clipIds).toHaveLength(2);
    const handedOver = t.jobs.submitted.length;
    const reply = await answered(await askedOverMcp({ clip_ids: clipIds }));
    const [first, second] = (reply.exports as Array<{ job_id: string }>).map((file) => file.job_id);
    const waiting = (await call("manage_exports", { action: "list" })).exports;
    expect(waiting).toHaveLength(2);
    expect(await call("manage_exports", { action: "cancel", job_id: first })).toEqual({
      ok: true,
      cancelled: true,
    });
    await until(() => question() === null, "the question was put away");
    await until(() => h.reported.length > 0, "the cancel was reported");
    const after = (await call("manage_exports", { action: "list" })).exports;
    expect(after.map((row: Any) => [row.job_id, row.state]).sort()).toEqual(
      [
        [first, "cancelled"],
        [second, "cancelled"],
      ].sort(),
    );
    expect(t.jobs.submitted, "nothing was started for either file").toHaveLength(handedOver);
  });

  it("a wait on it answers the moment the person answers", async () => {
    await slowProject();
    const id = await askedOverMcp();
    const jobId = (await answered(id)).job_id as string;
    const waiting = send("manage_exports", { action: "list", job_id: jobId, wait_seconds: 30 });
    for (let i = 0; i < 30; i++) await tick();
    expect(replyOf(waiting), "the wait answered before anything changed").toBeUndefined();
    questions.answerQuestion(question()!.id, "cancel", "dialog");
    const listed = await answered(waiting);
    expect(listed.exports).toEqual([expect.objectContaining({ job_id: jobId, state: "declined" })]);
  });

  it("separate files are answered at once too, each with the id it starts under", async () => {
    const t = await slowProject();
    const { loadTimeline } = await import("../timeline/engine");
    const clipId = String((await loadTimeline(t.store)).tracks?.[0]?.clips?.[0]?.id);
    const id = await askedOverMcp({ clip_ids: [clipId] });
    const reply = await answered(id);
    expect(reply).toMatchObject({
      ok: true,
      status: "awaiting_confirmation",
      exports: [{ job_id: expect.any(String), saved_to: expect.stringMatching(/\.mp4$/) }],
    });
    const jobId = reply.exports[0].job_id as string;
    questions.answerQuestion(question()!.id, "continue", "dialog");
    await until(
      () => t.jobs.submitted.some((spec) => spec.id === jobId),
      "the file was handed over under its id",
    );
  });

  it("keeps the job id the caller holds when the person saves the video in another folder instead", async () => {
    const t = await slowProject();
    // The file and its temporary data need 51 MB: no room where it was going, plenty in the folder the person picks in
    // the question's Save to box.
    h.needs = { temporaryBytes: 1_000_000, finalBytes: 50_000_000 };
    h.freeAt = (dest) => (dest.startsWith("D:/Elsewhere/") ? 500 * 1024 ** 3 : 1);
    const id = await askedOverMcp();
    const jobId = (await answered(id)).job_id as string;
    const room = question()!;
    expect(room.question.kind).toBe("output_space");
    expect(questions.chooseQuestionFolder(room.id, "D:/Elsewhere")).toBe(true);
    questions.answerQuestion(room.id, "continue", "dialog");
    // Started again in that folder: whatever it asks there, it is the same request, under the same id.
    await until(
      () => question() !== null && question()!.id !== room.id,
      "the request was asked about again in the new folder",
    );
    const listed = await call("manage_exports", { action: "list", job_id: jobId });
    expect(listed.exports).toEqual([
      expect.objectContaining({ job_id: jobId, state: "awaiting_confirmation" }),
    ]);
    questions.answerQuestion(question()!.id, "continue", "dialog");
    await until(
      () => t.jobs.submitted.some((spec) => spec.id === jobId),
      "the export was handed over under the caller's id",
    );
    expect(queue.listExportRecords().find((r) => r.job_id === jobId)?.destPath).toBe(
      "D:/Elsewhere/proj.mp4",
    );
  });

  it("is answered at once when no dialog can show the question either, and the native box decides", async () => {
    const t = await slowProject();
    unmountHost();
    let decide!: (answer: "continue" | "cancel") => void;
    const { __setExportConfirmationForTests } = await import("../lib/confirm");
    let shown = 0;
    __setExportConfirmationForTests(() => {
      shown++;
      return new Promise((resolve) => (decide = resolve));
    });
    const id = send("export", {});
    await until(() => shown > 0, "the native box was shown");
    const reply = await answered(id);
    expect(reply).toMatchObject({ ok: true, status: "awaiting_confirmation" });
    decide("continue");
    await until(
      () => t.jobs.submitted.some((spec) => spec.id === reply.job_id),
      "the export was handed over under the caller's id",
    );
  });
});

describe("the person is called to the window while the export waits on them, and no longer (art-daddy/backlog#333)", () => {
  it("goes on calling them after the call was answered and ended, as an outside program's timeout ends it", async () => {
    await slowProject();
    const { dispatch } = await import("./bridge");
    const callSignal = new AbortController();
    const reply = dispatch(
      { id: 9_002, method: "tools/call", params: { name: "export", arguments: {} } },
      callSignal.signal,
    );
    await until(() => question() !== null, "the person was asked");
    const first = await Promise.race([
      reply,
      (async () => {
        for (let i = 0; i < 300; i++) await tick();
        return null;
      })(),
    ]);
    expect(first, "the call was answered while the question was open").not.toBeNull();
    callSignal.abort();
    for (let i = 0; i < 20; i++) await tick();
    expect(question()).not.toBeNull();
    expect(callingThem(), "the call to the person ended with the outside program's call").toBe(1);
  });

  it("takes the call back on Continue, once the export has started", async () => {
    const t = await slowProject();
    const jobId = (await answered(await askedOverMcp())).job_id as string;
    expect(callingThem()).toBe(1);
    questions.answerQuestion(question()!.id, "continue", "dialog");
    await until(
      () => t.jobs.submitted.some((spec) => spec.id === jobId),
      "the export was handed over",
    );
    expect(callingThem(), "the person is still called after they said yes").toBe(0);
    t.jobs.exit(jobId, 0);
    await queue.whenExportEnds(jobId);
    await queue.whenExportsSettle();
  });

  const ends: Array<[string, (jobId: string) => unknown]> = [
    ["Cancel", () => questions.answerQuestion(question()!.id, "cancel", "dialog")],
    [
      "a cancel of the export",
      (jobId) => call("manage_exports", { action: "cancel", job_id: jobId }),
    ],
    ["the end of the export when no dialog is left to ask it", () => unmountHost()],
  ];
  it.each(ends)("takes the call back when the export ends by %s", async (_how, end) => {
    await slowProject();
    const jobId = (await answered(await askedOverMcp())).job_id as string;
    expect(callingThem()).toBe(1);
    await end(jobId);
    await until(() => question() === null, "the question ended");
    await until(() => h.reported.length > 0, "the end was reported");
    expect(callingThem(), "the person is still called after the export ended").toBe(0);
  });

  it("calls them once for two exports that wait, until the last of them is answered", async () => {
    await slowProject();
    await answered(await askedOverMcp());
    const first = question()!.id;
    expect(await answered(send("export", {}))).toMatchObject({
      status: "awaiting_confirmation",
    });
    expect(callingThem()).toBe(1);
    questions.answerQuestion(first, "cancel", "dialog");
    await until(() => (question()?.id ?? first) !== first, "the second question was shown");
    expect(callingThem(), "one call, for the question now on screen").toBe(1);
    questions.answerQuestion(question()!.id, "cancel", "dialog");
    await until(() => question() === null, "the second question ended");
    await until(() => h.reported.length >= 2, "both ends were reported");
    expect(callingThem()).toBe(0);
  });
});

describe("when the person's answer and something else meet", () => {
  it("a cancel while the native box is up, which code cannot close, ends it cancelled once the box is answered", async () => {
    const t = await slowProject();
    const handedOver = t.jobs.submitted.length;
    unmountHost();
    let decide!: (answer: "continue" | "cancel") => void;
    const { __setExportConfirmationForTests } = await import("../lib/confirm");
    __setExportConfirmationForTests(() => new Promise((resolve) => (decide = resolve)));
    const jobId = (await call("export", {})).job_id as string;
    expect(await call("manage_exports", { action: "cancel", job_id: jobId })).toEqual({
      ok: true,
      cancelled: true,
    });
    // Asked to stop, and still waiting on the box: the list says both.
    expect((await call("manage_exports", { action: "list", job_id: jobId })).exports).toEqual([
      expect.objectContaining({ state: "awaiting_confirmation", cancelling: true }),
    ]);
    // The person presses Continue anyway: the cancel stands.
    decide("continue");
    await until(() => h.reported.length > 0, "the end was reported");
    expect(h.reported[0]).toMatchObject({ status: "cancelled" });
    expect((await call("manage_exports", { action: "list", job_id: jobId })).exports).toEqual([
      expect.objectContaining({ state: "cancelled" }),
    ]);
    expect(t.jobs.submitted).toHaveLength(handedOver);
  });

  it("Continue and a cancel at the same moment: whichever wins, no file is delivered and it ends cancelled", async () => {
    const t = await slowProject();
    const jobId = (await answered(await askedOverMcp())).job_id as string;
    questions.answerQuestion(question()!.id, "continue", "dialog");
    const cancel = send("manage_exports", { action: "cancel", job_id: jobId });
    expect(await answered(cancel)).toMatchObject({ ok: true, cancelled: true });
    // If it was admitted before the cancel arrived, the app process is told to stop it; let it end either way.
    for (const spec of t.jobs.submitted.filter((s) => s.id === jobId)) t.jobs.exit(spec.id, -1);
    await until(
      () =>
        queue
          .listExportOutcomes()
          .some((row) => row.job_id === jobId && row.state !== "running" && row.state !== "queued"),
      "the export ended",
    );
    await queue.whenExportsSettle();
    const [row] = (await call("manage_exports", { action: "list", job_id: jobId })).exports;
    expect(row).toMatchObject({ job_id: jobId, state: "cancelled" });
    expect(await t.fs.exists(kit.DEST)).toBe(false);
  });

  it("a job id that cannot be kept at admission ends it failed, says why, and starts nothing", async () => {
    const t = await slowProject();
    const handedOver = t.jobs.submitted.length;
    const jobId = (await answered(await askedOverMcp())).job_id as string;
    // The project's record of running work already holds that id (it never does: ids are new): the deepest step refuses.
    const { openProjectJobs } = await import("../tools/genJobs");
    await (
      await openProjectJobs(t.store)
    ).begin({
      kind: "export",
      tool: "export",
      label: "another",
      id: jobId,
    });
    questions.answerQuestion(question()!.id, "continue", "dialog");
    await until(() => h.reported.length > 0, "the refusal was reported");
    const [row] = (await call("manage_exports", { action: "list", job_id: jobId })).exports;
    expect(row).toMatchObject({
      job_id: jobId,
      state: "failed",
      error: expect.stringMatching(/already on record/),
      failure_code: expect.any(String),
    });
    expect(t.jobs.submitted).toHaveLength(handedOver);
    expect(queue.isDestinationReserved(kit.DEST)).toBe(false);
  });
});

describe("what does not change", () => {
  it("an export that asks nobody is answered as it always was", async () => {
    const t = await freshProject();
    const reply = await call("export", {});
    expect(reply).toMatchObject({ ok: true, status: "exporting", saved_to: "proj.mp4" });
    expect(question()).toBeNull();
    expect(t.jobs.submitted.at(-1)?.id).toBe(reply.job_id);
    t.jobs.exit(reply.job_id, 0);
    await queue.whenExportEnds(reply.job_id);
    await queue.whenExportsSettle();
    await resetBetween();
    // The same request through the tool as it was called before this change: the same answer, word for word.
    const again = await freshProject();
    const { exportTool } = await import("../timeline/exportItems");
    const { agentToolContext } = await import("../tools/agentStore");
    const before = (await exportTool(
      {},
      agentToolContext(
        { store: again.store, runner: again.nextPage().runner, surface: "mcp" },
        new AbortController().signal,
      ),
    )) as Any;
    const scrub = (value: Any, id: string) =>
      JSON.parse(JSON.stringify(value).split(id).join("JOB"));
    expect(scrub(reply, reply.job_id)).toEqual(scrub(before, before.job_id));
  });

  it("a cancel of the call while the check still runs cancels the export, as it always did", async () => {
    const t = await slowProject();
    const handedOver = t.jobs.submitted.length;
    let release!: () => void;
    h.gate = new Promise<void>((resolve) => (release = resolve));
    const measured = h.measured;
    const id = send("export", {});
    await until(() => h.measured > measured, "the check began");
    cancelCall(id);
    release();
    for (let i = 0; i < 100; i++) await tick();
    expect(question(), "nobody is asked about a cancelled export").toBeNull();
    expect(
      attention.askForAttention,
      "the person was called for a cancelled export",
    ).not.toHaveBeenCalled();
    expect(t.jobs.submitted).toHaveLength(handedOver);
    expect(replyOf(id)).toMatchObject({ isError: true });
  });

  it("the in-app assistant's export still waits on the person's answer, and its Stop puts the question away", async () => {
    await slowProject();
    const { openToolHost } = await import("../tools/host");
    const stop = new AbortController();
    let result: Any = null;
    const run = openToolHost("proj")
      .run("export", {}, { surface: "app", signal: stop.signal, origin: AGENT, work: undefined })
      .then((value) => (result = value));
    await until(() => question() !== null, "the person was asked");
    for (let i = 0; i < 50; i++) await tick();
    expect(result, "the in-app turn was answered before the person was").toBeNull();
    stop.abort();
    await run;
    expect(question()).toBeNull();
    expect(result).toMatchObject({ ok: false, error: "export cancelled before submission" });
  });
});

/** The body the real report sends for `event`, read off the request it makes (signed in, the network a stand-in). */
async function onTheWire(event: Record<string, unknown>): Promise<Record<string, unknown>> {
  const real = await vi.importActual<typeof import("../api/exportEvents")>("../api/exportEvents");
  const { setClerkTokenProvider } = await import("../api/auth");
  const wire = vi.fn(async (_url: string, _init: RequestInit) => new Response("{}"));
  vi.stubGlobal("fetch", wire);
  setClerkTokenProvider(async () => "tok_test");
  try {
    await real.reportExport(event as never);
  } finally {
    setClerkTokenProvider(null);
  }
  const posted = wire.mock.calls.find(([url]) => String(url).endsWith("/telemetry/export"));
  if (!posted) throw new Error("the report was not sent");
  return JSON.parse(String(posted[1].body)) as Record<string, unknown>;
}

/** Between two projects in one test: what afterEach would end. */
async function resetBetween(): Promise<void> {
  queue.__resetExportQueue();
  const { __resetProjectJobs } = await import("../tools/genJobs");
  const { __resetJobSupervisor } = await import("../tools/jobSupervisor");
  const { closeToolHost } = await import("../tools/host");
  const { resetTestDocuments } = await import("../test/timelineKit");
  const { useExportJob } = await import("../store/exportJob");
  await resetTestDocuments();
  __resetProjectJobs();
  __resetJobSupervisor();
  closeToolHost();
  // What the first export measured is not this PC's history for the second.
  useExportJob.setState({ calibrations: [] });
}
