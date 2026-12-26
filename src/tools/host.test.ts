import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ProjectJobScope } from "../project/ProjectJobScope";
import { setOpenDocumentResolver } from "../project/openDocuments";
import { asProjectId } from "../project/types";
import { ProjectStoreAccess, type FsLike } from "./store";
import { ClientToolRegistry } from "./registry";
import {
  __resetAgentEvents,
  agentEventContext,
  createToolTrace,
  flushAgentEvents,
  setAgentContext,
} from "../api/agentEvents";
import type { LookReport } from "./lookReport";
import { agentCallOf } from "./agentCall";
import { useAuth } from "../store/auth";
import { resetLiveWait, useLiveWait } from "../store/liveWait";
import { WITHDRAWN_TOOLS } from "../contract/withdrawn";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

// The tool host builds its context by lazy-importing the Tauri fs/path seams and
// the tool registry. Mock them all so the host builds (or fails) WITHOUT loading
// any Tauri plugin, letting us drive warm-up success/failure deterministically.
const projectDirFor = vi.fn(async (id: string) => `/root/${id}`);
const makeTauriContext = vi.fn(async (_dir: string) => ({
  store: {} as never,
  runner: {} as never,
}));
// The mocked registry's run captures the ctx the host threaded (so a test can inspect the combined
// abort signal) and returns `toolGate` (a deferred lets a test hold a tool "in flight").
let toolGate: Promise<Any> = Promise.resolve({ ok: true });
let toolCtx: Any = null;

vi.mock("./dataRoot", async (orig) => ({
  ...(await orig<typeof import("./dataRoot")>()),
  projectDirFor: (id: string) => projectDirFor(id),
}));
vi.mock("./tauri", () => ({ makeTauriContext: (d: string) => makeTauriContext(d) }));
vi.mock("../timeline/engine", () => ({ ensureTimeline: vi.fn(async () => undefined) }));
vi.mock("../api/auth", () => ({
  hasSession: async () => true,
  authedFetch: (
    url: string,
    init: RequestInit = {},
    send: (url: string, init: RequestInit) => Promise<Response> = (target, request) =>
      fetch(target, request),
  ) => send(url, init),
}));
vi.mock(".", () => ({
  createToolRegistry: (getCtx: () => Any) => {
    const registry = new ClientToolRegistry();
    for (const name of [
      "download_video",
      "get_timeline",
      "add_clips",
      "library_op",
      "export",
      ...WITHDRAWN_TOOLS,
    ]) {
      registry.register(name, async () => {
        toolCtx = getCtx();
        return toolGate;
      });
    }
    return registry;
  },
}));

import { closeToolHost, openToolHost } from "./host";

beforeEach(() => {
  __resetAgentEvents();
  useAuth.setState({ status: "unlocked", profile: null, hasStoredSession: true });
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response("", { status: 200 })),
  );
  toolGate = Promise.resolve({ ok: true });
  toolCtx = null;
});
afterEach(() => {
  __resetAgentEvents();
  vi.unstubAllGlobals();
  closeToolHost();
  setOpenDocumentResolver(() => undefined);
  vi.clearAllMocks();
});

describe("openToolHost", () => {
  it.each(["quality", "fast"] as const)(
    "forwards the explicit %s export mode into active and detached tool contexts",
    async (exportMode) => {
      const host = openToolHost("export-mode-project");
      await host.run(
        "export",
        {},
        {
          surface: "app",
          signal: new AbortController().signal,
          exportMode,
          work: undefined,
        },
      );
      expect(toolCtx.exportMode).toBe(exportMode);
      expect(toolCtx.detach().exportMode).toBe(exportMode);
    },
  );

  // What a tool may promise depends on who is asking (refState.ts): the in-app agent is told when
  // background work lands, an MCP agent never is. The host is shared, and runs overlap, so the
  // caller has to travel with each run and not sit on the host where the next run could read it.
  it("gives each overlapping run its own caller: an MCP call and the in-app agent never see each other's surface", async () => {
    const host = openToolHost("surface-project");
    await host.ready;
    let release!: (value: unknown) => void;
    toolGate = new Promise((resolve) => {
      release = resolve;
    });
    const mcp = host.run("library_op", {}, { surface: "mcp", work: undefined });
    await vi.waitFor(() => expect(toolCtx).not.toBeNull());
    const mcpContext = toolCtx;
    toolCtx = null;
    const app = host.run(
      "library_op",
      {},
      { surface: "app", signal: new AbortController().signal, work: undefined },
    );
    await vi.waitFor(() => expect(toolCtx).not.toBeNull());
    const appContext = toolCtx;
    release({ ok: true });
    await Promise.all([mcp, app]);
    expect(mcpContext.surface).toBe("mcp");
    expect(appContext.surface).toBe("app");
    // The work a tool hands off to outlive its turn keeps the caller too.
    expect(appContext.detach().surface).toBe("app");
  });

  // What a paid tool sends is sent for the account that asked for it, however long the call waited and whoever is signed
  // in by then (src/api/sessionGate.ts): that travels with each run too, and with the work the tool hands off.
  it("gives each overlapping run the account that asked for it", async () => {
    const host = openToolHost("owner-project");
    await host.ready;
    let release!: (value: unknown) => void;
    toolGate = new Promise((resolve) => {
      release = resolve;
    });
    const asked = ["user_a", "user_b"].map((account) => ({ server: "https://api.test", account }));
    const contexts: Any[] = [];
    const runs = [];
    for (const work of asked) {
      toolCtx = null;
      const signal = new AbortController().signal;
      runs.push(host.run("library_op", {}, { surface: "mcp", signal, work }));
      await vi.waitFor(() => expect(toolCtx).not.toBeNull());
      contexts.push(toolCtx);
    }
    release({ ok: true });
    await Promise.all(runs);
    expect(contexts.map((ctx) => ctx.work)).toEqual(asked);
    expect(contexts.map((ctx) => ctx.detach().work)).toEqual(asked);
  });

  // An edit is the agent's, and whose, by the store it is committed through (tools/agentCall.ts): every run's store names
  // its own tool call, overlapping runs never see each other's, and work handed off to outlive the turn keeps it.
  it("names each overlapping run's own tool call on the store its edits go through", async () => {
    const host = openToolHost("call-project");
    await host.ready;
    let release!: (value: unknown) => void;
    toolGate = new Promise((resolve) => {
      release = resolve;
    });
    const appTrace = createToolTrace(
      "add_clips",
      {},
      { ...agentEventContext(), model: "gpt-6-luna", transcript_id: "t1" },
      "call_7",
    );
    const app = host.run(
      "add_clips",
      {},
      { surface: "app", signal: new AbortController().signal, trace: appTrace, work: undefined },
    );
    await vi.waitFor(() => expect(toolCtx).not.toBeNull());
    const appContext = toolCtx;
    toolCtx = null;
    const mcpTrace = createToolTrace(
      "library_op",
      {},
      { ...agentEventContext(), surface: "mcp", mcp_client: "claude_code" },
      "41",
    );
    const mcp = host.run("library_op", {}, { surface: "mcp", trace: mcpTrace, work: undefined });
    await vi.waitFor(() => expect(toolCtx).not.toBeNull());
    const mcpContext = toolCtx;
    release({ ok: true });
    await Promise.all([app, mcp]);
    const appCall = { tool: "add_clips", callId: "call_7", labels: appTrace.context };
    expect(agentCallOf(appContext.store)).toEqual(appCall);
    expect(agentCallOf(appContext.detach().store)).toEqual(appCall);
    expect(agentCallOf(mcpContext.store)).toEqual({
      tool: "library_op",
      callId: "41",
      labels: mcpTrace.context,
    });
  });

  it("isolates overlapping export modes through ignored cancellation and leaves an omitted MCP mode unset", async () => {
    const host = openToolHost("export-mode-project");
    await host.ready;
    const controller = new AbortController();
    let release!: (value: unknown) => void;
    toolGate = new Promise((resolve) => {
      release = resolve;
    });
    const fast = host.run(
      "export",
      {},
      {
        surface: "app",
        signal: controller.signal,
        exportMode: "fast",
        work: undefined,
      },
    );
    await vi.waitFor(() => expect(toolCtx).not.toBeNull());
    const fastContext = toolCtx;
    toolCtx = null;
    const quality = host.run(
      "export",
      {},
      {
        surface: "app",
        signal: new AbortController().signal,
        exportMode: "quality",
        work: undefined,
      },
    );
    await vi.waitFor(() => expect(toolCtx).not.toBeNull());
    const qualityContext = toolCtx;
    controller.abort();
    release({ ok: true });
    await expect(Promise.all([fast, quality])).resolves.toEqual([{ ok: true }, { ok: true }]);
    expect(fastContext.signal.aborted).toBe(true);
    expect(qualityContext.signal.aborted).toBe(false);
    expect(fastContext.exportMode).toBe("fast");
    expect(fastContext.detach().exportMode).toBe("fast");
    expect(qualityContext.exportMode).toBe("quality");
    expect(qualityContext.detach().exportMode).toBe("quality");
    toolGate = Promise.resolve({ ok: true });
    await host.run("export", {}, { surface: "mcp", work: undefined });
    expect(toolCtx.exportMode).toBeUndefined();
  });

  it("does not retain an export mode after a failed tool or mutate the cached base context", async () => {
    const host = openToolHost("failed-export-mode-project");
    await host.ready;
    const base = await makeTauriContext.mock.results.at(-1)!.value;
    let fail!: (reason: Error) => void;
    toolGate = new Promise((_, reject) => {
      fail = reject;
    });
    const pending = host.run(
      "export",
      {},
      {
        surface: "app",
        signal: new AbortController().signal,
        exportMode: "fast",
        work: undefined,
      },
    );
    await vi.waitFor(() => expect(toolCtx?.exportMode).toBe("fast"));
    fail(new Error("controlled export failure"));
    await expect(pending).resolves.toMatchObject({ ok: false });
    expect(base).not.toHaveProperty("exportMode");
    toolGate = Promise.resolve({ ok: true });
    await host.run("export", {}, { surface: "mcp", work: undefined });
    expect(toolCtx.exportMode).toBeUndefined();
  });

  it.each(
    WITHDRAWN_TOOLS.flatMap((name) => [
      { name, surface: "app" as const },
      { name, surface: "mcp" as const },
    ]),
  )("refuses a cached $name call from $surface before any tool work", async ({ name, surface }) => {
    const scope = new ProjectJobScope();
    const admitted = vi.spyOn(scope, "run");
    setOpenDocumentResolver(() => ({ jobs: scope }) as Any);
    const host = openToolHost("p1");
    expect(host.has(name)).toBe(false);
    expect(await host.run(name, {}, { surface, work: undefined })).toEqual({
      ok: false,
      error: `unknown agent tool: ${name}`,
    });
    expect(toolCtx).toBeNull();
    expect(admitted).not.toHaveBeenCalled();
  });

  // manage_project replaced five project tools: a call by an old name (a saved chat, an outside agent's
  // habit) gets the sentence naming the action to call instead, from either surface, and nothing runs.
  const REPLACED = [
    "list_projects",
    "new_project",
    "open_project",
    "rename_project",
    "duplicate_project",
  ];
  it.each(
    REPLACED.flatMap((name) => [
      { name, surface: "app" as const },
      { name, surface: "mcp" as const },
    ]),
  )("answers a replaced $name from $surface with what replaced it", async ({ name, surface }) => {
    const host = openToolHost("p1");
    expect(host.has(name)).toBe(false);
    const out = (await host.run(
      name,
      { project_id: "p2", name: "x" },
      {
        surface,
        work: undefined,
      },
    )) as Any;
    expect(out.ok).toBe(false);
    expect(out.error).toMatch(
      new RegExp(
        `^${name} was replaced: call manage_project with action '[a-z]+'\\. .*Nothing was done\\.$`,
      ),
    );
    expect(toolCtx).toBeNull();
  });

  it("keeps an MCP tool under its bound project without inheriting the chat's labels", async () => {
    setAgentContext({
      surface: "app",
      project_id: "another_project",
      model: "chat-model",
      transcript_id: "chat_1",
    });
    const host = openToolHost("p1");
    await host.run("get_timeline", {}, { surface: "mcp", work: undefined });
    await flushAgentEvents();
    const body = JSON.parse(vi.mocked(fetch).mock.calls[0][1]!.body as string);
    expect(body).toMatchObject({
      surface: "mcp",
      project_id: "p1",
      model: "",
      transcript_id: "",
      events: [{ name: "get_timeline", ok: true }],
    });
  });

  it("reuses the cached host for the same project", async () => {
    const a = openToolHost("p1");
    expect(openToolHost("p1")).toBe(a); // same instance -> one built context per project
    await a.ready;
  });

  it("evicts a host whose warm-up REJECTS so the next open rebuilds it (RF8)", async () => {
    projectDirFor.mockRejectedValueOnce(new Error("no dir")); // the first host's warm-up fails
    const broken = openToolHost("p1");
    await expect(broken.ready).rejects.toThrow("no dir");
    // The auto-evict .catch has run: a fresh open builds a NEW host instead of
    // handing back the permanently-rejected one (which would brick this chat).
    const rebuilt = openToolHost("p1");
    expect(rebuilt).not.toBe(broken);
    await expect(rebuilt.ready).resolves.toBeUndefined(); // healthy now
  });

  it("evicts a single project's host by id, leaving others (R11 f/u #2)", () => {
    // Synchronous: openToolHost caches + returns the host immediately (ready warms async).
    // We only assert the CACHE eviction here; each host's ready is .catch-guarded by openToolHost.
    const a = openToolHost("p1");
    const b = openToolHost("p2");
    closeToolHost("p1"); // project close -> evict just p1's host
    expect(openToolHost("p1")).not.toBe(a); // p1 rebuilt lazily
    expect(openToolHost("p2")).toBe(b); // p2 untouched (still cached)
  });
});

describe("ProjectToolHost.run effect routing (Step 4)", () => {
  const withScope = (scope: ProjectJobScope) =>
    setOpenDocumentResolver((id) =>
      id === asProjectId("p1") ? ({ jobs: scope } as Any) : undefined,
    );

  it("routes a project-job tool through the document's job scope; close cancels its signal (finding #2)", async () => {
    const scope = new ProjectJobScope();
    withScope(scope);
    const host = openToolHost("p1");
    await host.ready;
    let release!: (v: Any) => void;
    toolGate = new Promise((r) => (release = r)); // hold the tool in flight
    const runP = host.run("download_video", {}, { surface: "mcp", work: undefined });
    await Promise.resolve();
    expect(toolCtx.signal).toBeInstanceOf(AbortSignal); // ran with a (job) cancellation signal
    expect(toolCtx.signal.aborted).toBe(false);
    const closeP = scope.beginClose(); // close drains jobs -> the in-flight tool's signal aborts
    expect(toolCtx.signal.aborted).toBe(true);
    release({ ok: true });
    await runP;
    await closeP; // close settles only once the drained job returned (deterministic teardown)
  });

  it("runs a read WITHOUT a job lease — the turn owns its cancellation", async () => {
    const scope = new ProjectJobScope();
    const runSpy = vi.spyOn(scope, "run");
    withScope(scope);
    const host = openToolHost("p1");
    await host.ready;
    await host.run("get_timeline", {}, { surface: "app", work: undefined });
    expect(runSpy).not.toHaveBeenCalled(); // a read is not wrapped in the job scope
  });

  it("combines the turn's Stop with the job signal (a job tool aborts on either)", async () => {
    const scope = new ProjectJobScope();
    withScope(scope);
    const host = openToolHost("p1");
    await host.ready;
    const ac = new AbortController();
    let release!: (v: Any) => void;
    toolGate = new Promise((r) => (release = r));
    const runP = host.run(
      "download_video",
      {},
      { surface: "app", signal: ac.signal, work: undefined },
    );
    await Promise.resolve();
    expect(toolCtx.signal.aborted).toBe(false);
    ac.abort(); // Stop the turn (not a close)
    expect(toolCtx.signal.aborted).toBe(true); // the combined signal reflects the turn Stop too
    release({ ok: true });
    await runP;
  });

  it("reports a clean failure when a job tool starts after the scope began closing", async () => {
    const scope = new ProjectJobScope();
    await scope.beginClose(); // the project is already closing
    withScope(scope);
    const host = openToolHost("p1");
    await host.ready;
    const r = (await host.run("download_video", {}, { surface: "mcp", work: undefined })) as Any;
    expect(r.ok).toBe(false);
    expect(String(r.error)).toContain("closing");
  });

  it("runs a job tool DIRECTLY when no document is open (bare store / pre-publish window)", async () => {
    // No resolver -> openDocumentById returns undefined -> no job scope -> the tool still runs.
    const host = openToolHost("p1");
    await host.ready;
    expect(await host.run("download_video", {}, { surface: "mcp", work: undefined })).toEqual({
      ok: true,
    });
  });

  // The origin is how a timeline change is told apart from an outside one (UJ-028), and it lives
  // in a field of the shared host. It stays per call only because nothing awaits between setting
  // it and the tool reading it; an MCP call landing during an agent call must not take its origin.
  it("keeps each concurrent call's origin its own (an MCP call during an agent call)", async () => {
    const host = openToolHost("p1");
    await host.ready;
    const ticks = async () => {
      for (let i = 0; i < 5; i++) await Promise.resolve();
    };
    let release!: (v: Any) => void;
    toolGate = new Promise((r) => (release = r));
    const origin = { chatSessionId: "t", branchId: 0, executionId: 7 };
    const agent = host.run(
      "add_clips",
      {},
      { surface: "app", signal: new AbortController().signal, origin, work: undefined },
    );
    await ticks();
    const agentCtx = toolCtx;
    const mcp = host.run("add_clips", {}, { surface: "mcp", work: undefined }); // no signal or chat origin
    await ticks();
    const mcpCtx = toolCtx;
    expect(agentCtx).not.toBe(mcpCtx);
    expect(agentCtx.origin).toEqual(origin);
    expect(mcpCtx.origin).toBeUndefined();
    release({ ok: true });
    await Promise.all([agent, mcp]);
  });
});

describe("the store every agent tool call sees", () => {
  // In-app turns pass a Stop signal; MCP calls arrive without one. Both go through host.run, and
  // both must get the agent's view, where a path the project does not know resolves to nothing.
  it("limits refs to what the project knows, with or without a turn signal", async () => {
    const secret = "C:/Users/u/Documents/secret.mp4";
    const disk: FsLike = {
      exists: async (p) => p.toLowerCase() === secret.toLowerCase(),
      readTextFile: async () => {
        throw new Error("ENOENT");
      },
      writeTextFile: async () => undefined,
      mkdir: async () => undefined,
    };
    const store = new ProjectStoreAccess("C:/root/p9", disk);
    makeTauriContext.mockResolvedValueOnce({ store: store as never, runner: {} as never });
    const host = openToolHost("p9");
    await host.ready;
    expect(await store.resolveRef(secret)).toBe(secret); // the trusted resolver would hand it over

    await host.run("library_op", {}, { surface: "mcp", work: undefined });
    expect(await toolCtx.store.resolveRef(secret)).toBeNull();

    await host.run(
      "library_op",
      {},
      { surface: "app", signal: new AbortController().signal, work: undefined },
    );
    expect(await toolCtx.store.resolveRef(secret)).toBeNull();
    expect(toolCtx.store.projectDir).toBe("C:/root/p9");
  });
});

// A look reports through the context its call ran with, so the report belongs to THAT call (its id) and to whoever made it
// (the app's agent or an outside program), however many calls overlap on the one host.
describe("a look's report is tied to the call that made it", () => {
  const report = (): LookReport => ({
    tool: "inspect_media",
    outcome: "done",
    ms: 5,
    frames_ms: 4,
    slowest_ms: 3,
    frames: 1,
    cached: 0,
    gpu: 0,
    retried: 0,
    failed: 0,
    layers: 1,
  });
  const posted = async (): Promise<Array<Record<string, Any>>> => {
    await flushAgentEvents();
    return vi.mocked(fetch).mock.calls.map((c) => JSON.parse((c[1] as { body: string }).body));
  };
  const looks = (bodies: Array<Record<string, Any>>) =>
    bodies.flatMap((b) =>
      (b.events as Array<Record<string, Any>>)
        .filter((e) => e.kind === "look")
        .map((e): Record<string, Any> => ({ ...e, surface: b.surface, mcp_client: b.mcp_client })),
    );

  it("carries the call's id and the labels of whoever made it, for an outside agent", async () => {
    const host = openToolHost("p1");
    await host.ready;
    const trace = createToolTrace(
      "get_timeline",
      {},
      {
        ...agentEventContext(),
        surface: "mcp",
        project_id: "p1",
        mcp_client: "codex",
        mcp_client_name: "codex",
        mcp_client_version: "1",
      },
      "rpc-7",
    );
    await host.run("get_timeline", {}, { surface: "mcp", trace, work: undefined });
    toolCtx.look(report());
    expect(looks(await posted())).toMatchObject([
      {
        call_id: "rpc-7",
        surface: "mcp",
        mcp_client: "codex",
        name: "inspect_media",
        outcome: "done",
      },
    ]);
  });

  it("is the in-app turn's own, under its own call id", async () => {
    const host = openToolHost("p1");
    await host.ready;
    const trace = createToolTrace(
      "get_timeline",
      {},
      { ...agentEventContext(), surface: "app", project_id: "p1" },
      "call_abc",
    );
    await host.run(
      "get_timeline",
      {},
      { surface: "app", signal: new AbortController().signal, trace, work: undefined },
    );
    toolCtx.look(report());
    expect(looks(await posted())).toMatchObject([{ call_id: "call_abc", surface: "app" }]);
  });

  it("keeps overlapping calls apart: each look lands on its own call, and a finished call's sink is gone", async () => {
    const host = openToolHost("p1");
    await host.ready;
    let release!: (value: unknown) => void;
    toolGate = new Promise((resolve) => {
      release = resolve;
    });
    const traceOf = (id: string) =>
      createToolTrace(
        "get_timeline",
        {},
        { ...agentEventContext(), surface: "app", project_id: "p1" },
        id,
      );
    const first = host.run(
      "get_timeline",
      {},
      { surface: "app", trace: traceOf("first"), work: undefined },
    );
    await vi.waitFor(() => expect(toolCtx).not.toBeNull());
    const firstCtx = toolCtx;
    toolCtx = null;
    const second = host.run(
      "get_timeline",
      {},
      { surface: "app", trace: traceOf("second"), work: undefined },
    );
    await vi.waitFor(() => expect(toolCtx).not.toBeNull());
    const secondCtx = toolCtx;
    release({ ok: true });
    await Promise.all([first, second]);
    firstCtx.look(report());
    secondCtx.look(report());
    expect(looks(await posted()).map((e) => e.call_id)).toEqual(["first", "second"]);
    // A call that starts after both finished gets its own sink, not a leftover of either.
    toolGate = Promise.resolve({ ok: true });
    toolCtx = null;
    await host.run(
      "get_timeline",
      {},
      { surface: "app", trace: traceOf("third"), work: undefined },
    );
    toolCtx.look(report());
    expect(looks(await posted()).map((e) => e.call_id)).toEqual(["first", "second", "third"]);
  });
});

// How far a running call is reaches the chat row of THAT call (its id in the live record), and only a row the chat shows.
describe("a call's progress is tied to the call that made it", () => {
  const live = () => useLiveWait.getState();
  const progressOf = (id: string) => live().calls.find((c) => c.id === id)?.progress;
  const frames = (done: number, total: number) => ({ done, total, unit: "frames" as const });
  const traceOf = (id: string, surface: "app" | "mcp" = "app") =>
    createToolTrace("get_timeline", {}, { ...agentEventContext(), surface, project_id: "p1" }, id);
  afterEach(() => resetLiveWait());

  it("lands on the in-app call's own row while it runs, and on no other", async () => {
    const host = openToolHost("p1");
    await host.ready;
    let release!: (value: unknown) => void;
    toolGate = new Promise((resolve) => {
      release = resolve;
    });
    live().callStarted("first", "inspect_media", 1);
    live().callStarted("second", "inspect_media", 2);
    const first = host.run(
      "get_timeline",
      {},
      { surface: "app", trace: traceOf("first"), work: undefined },
    );
    await vi.waitFor(() => expect(toolCtx).not.toBeNull());
    const firstCtx = toolCtx;
    toolCtx = null;
    const second = host.run(
      "get_timeline",
      {},
      { surface: "app", trace: traceOf("second"), work: undefined },
    );
    await vi.waitFor(() => expect(toolCtx).not.toBeNull());
    const secondCtx = toolCtx;
    firstCtx.progress(frames(1, 4));
    secondCtx.progress(frames(3, 6));
    expect(progressOf("first")).toEqual(frames(1, 4));
    expect(progressOf("second")).toEqual(frames(3, 6));
    release({ ok: true });
    await Promise.all([first, second]);
  });

  it("gives an outside agent's call no row to write to", async () => {
    const host = openToolHost("p1");
    await host.ready;
    live().callStarted("rpc-7", "inspect_media", 1); // even were an id to collide with a row
    await host.run(
      "get_timeline",
      {},
      { surface: "mcp", trace: traceOf("rpc-7", "mcp"), work: undefined },
    );
    expect(toolCtx.progress).toBeUndefined();
    expect(progressOf("rpc-7")).toBeUndefined();
  });

  // The bridge keeps an outside agent's wait alive while its call moves (backlog#747).
  it("tells an outside agent's call's progress to where its bridge asked, and to no row", async () => {
    const host = openToolHost("p1");
    await host.ready;
    live().callStarted("rpc-8", "import_media", 1); // even were an id to collide with a row
    const told: unknown[] = [];
    await host.run(
      "get_timeline",
      {},
      {
        surface: "mcp",
        trace: traceOf("rpc-8", "mcp"),
        progress: (p) => told.push(p),
        work: undefined,
      },
    );
    toolCtx.progress({ done: 3, total: 255, unit: "files" });
    expect(told).toEqual([{ done: 3, total: 255, unit: "files" }]);
    expect(progressOf("rpc-8")).toBeUndefined();
    // An in-app call's progress stays on its own row whatever it was handed.
    live().callStarted("app-1", "import_media", 2);
    await host.run(
      "get_timeline",
      {},
      { surface: "app", trace: traceOf("app-1"), progress: (p) => told.push(p), work: undefined },
    );
    toolCtx.progress(frames(2, 5));
    expect(progressOf("app-1")).toEqual(frames(2, 5));
    expect(told).toHaveLength(1);
  });

  it("writes nothing once the call has ended in the chat, whatever the tool still says", async () => {
    const host = openToolHost("p1");
    await host.ready;
    live().callStarted("done", "inspect_media", 1);
    await host.run("get_timeline", {}, { surface: "app", trace: traceOf("done"), work: undefined });
    live().callEnded("done");
    toolCtx.progress(frames(4, 4)); // a lane that went on after the answer
    expect(live().calls).toEqual([]);
  });
});
