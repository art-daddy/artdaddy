// The bridge's answer to `tools/list` — driven through `dispatch`, the real boundary Rust calls.
//
// The contract is the REAL bundled one, not a stand-in: what an external agent receives is the
// committed catalog, and a substitute catalog would agree with itself while the shipped file was
// empty or names-only — the exact regression bundling was meant to end.
import fc from "fast-check";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { WITHDRAWN_TOOLS } from "../contract/withdrawn";

async function listTools(): Promise<Record<string, unknown>> {
  const { dispatch } = await import("./bridge");
  return dispatch({ id: 1, method: "tools/list" } as never);
}

function names(res: Record<string, unknown>): string[] {
  return ((res.tools ?? []) as Array<{ name: string }>).map((t) => t.name);
}

describe("tools/list", () => {
  beforeEach(() => {
    vi.resetModules();
  });

  it("lists the real bundled catalog with descriptions and schemas, needing no network", async () => {
    // The bundle is why this door works offline. An empty or names-only list here is what made an
    // external agent's tool list useless.
    const out = await listTools();
    const listed = out.tools as Array<{ name: string; description: string; inputSchema: unknown }>;
    expect(listed.length).toBeGreaterThan(20);
    for (const t of listed) {
      expect(t.description.length, t.name).toBeGreaterThan(10);
      expect(t.inputSchema, t.name).toBeTruthy();
    }
  });

  it("lists manage_project once (the door answers it itself)", async () => {
    const listed = names(await listTools());
    expect(listed).toContain("manage_project");
    expect(listed.filter((n) => n === "manage_project")).toHaveLength(1);
  });

  it("does not advertise a withdrawn tool", async () => {
    const { WITHDRAWN_TOOLS } = await import("../contract/withdrawn");
    const listed = new Set(names(await listTools()));
    for (const n of WITHDRAWN_TOOLS) expect(listed, n).not.toContain(n);
  });
});

// The in-app agent scrubs absolute paths, strips `_attachments` and caps an oversized result
// before the model sees it; this door was returning the raw reply. Found by driving the running
// app over MCP: `inspect_media` handed back `"media_ref": "C:/Users/<name>/qa_media/take_a.mp4"`,
// and `inspect_timeline` an `_attachments` array of absolute cache paths. That is the user's
// directory structure, and it teaches an agent to address media by path in a product whose rule
// is that it cannot.
describe("results handed to an external agent", () => {
  const sanitize = async (v: unknown) => (await import("./bridge")).sanitizeForMcp(v);

  it("reduces an absolute path to its basename", async () => {
    const out = (await sanitize({
      ok: true,
      media_ref: "C:/Users/someone/private/footage/take_a.mp4",
    })) as Record<string, unknown>;
    expect(String(out.media_ref)).not.toContain("Users");
    expect(String(out.media_ref)).toContain("take_a.mp4");
  });

  it("drops the internal attachments field", async () => {
    const out = (await sanitize({ ok: true, _attachments: [{ path: "C:/x/y.png" }] })) as Record<
      string,
      unknown
    >;
    expect("_attachments" in out).toBe(false);
  });

  it("caps a result that would otherwise be unbounded", async () => {
    const big = { ok: true, blob: "x".repeat(400_000) };
    const out = JSON.stringify(await sanitize(big));
    expect(out.length).toBeLessThan(JSON.stringify(big).length);
  });

  it("leaves a normal result alone", async () => {
    const r = { ok: true, count: 2, created: [{ clip_id: "clip_a" }] };
    expect(await sanitize(r)).toEqual(r);
  });

  it("passes a non-object through untouched", async () => {
    expect(await sanitize("plain")).toBe("plain");
    expect(await sanitize(null)).toBe(null);
  });
});

// A gated app has no editor mounted, so the Shell that opens a ProjectDocument never runs. The
// bridge used to wait 15s and then blame routing, which sent an agent looking in the wrong place.
describe("manage_project under the sign-in gate", () => {
  beforeEach(() => {
    vi.resetModules();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("refuses immediately and names sign-in, instead of timing out on a Shell that cannot mount", async () => {
    vi.doMock("../store/auth", () => ({
      isSignedOutGate: () => true,
      useAuth: {
        getState: () => ({ status: "locked", hasStoredSession: false }),
        subscribe: () => () => undefined,
      },
    }));
    const { dispatch } = await import("./bridge");
    // The document wait polls on setTimeout, so under fake timers it can only finish if the clock
    // is advanced. A bridge that fell into it hangs here rather than racing a wall-clock budget,
    // which is what made this assertion fail on a loaded machine while the behaviour was right.
    vi.useFakeTimers();
    const res = (await dispatch({
      id: 2,
      method: "tools/call",
      params: { name: "manage_project", arguments: { action: "open", id: "p1" } },
    } as never)) as { isError?: boolean; content: Array<{ text: string }> };
    vi.useRealTimers();

    expect(res.isError).toBe(true);
    const body = res.content[0].text;
    expect(body).toMatch(/sign-in|sign in/i);
  });
});

// Withdrawn tools keep their implementations so they can be brought back, which means the tool
// host still answers `has(name)` for one. The catalog is what decides, and an agent that
// remembers a name from an older session must not be able to reach past the list.
describe("a tool withdrawn from the catalog", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.doUnmock("../contract");
  });

  it.each(WITHDRAWN_TOOLS)(
    "refuses %s even though its implementation is still registered",
    async (name) => {
      const ran = vi.fn();
      vi.doMock("../store/projects", () => ({
        useProjects: { getState: () => ({ activeId: "p1", refresh: async () => {} }) },
      }));
      vi.doMock("../store/auth", () => ({
        isSignedOutGate: () => false,
        useAuth: {
          getState: () => ({ status: "unlocked", hasStoredSession: true }),
          subscribe: () => () => undefined,
        },
      }));
      vi.doMock("../project/openDocuments", () => ({ openDocumentById: () => ({}) }));
      vi.doMock("../tools/host", () => ({
        openToolHost: () => ({ ready: Promise.resolve(), has: () => true, run: ran }),
      }));

      const { dispatch } = await import("./bridge");
      const res = (await dispatch({
        id: 9,
        method: "tools/call",
        params: { name, arguments: {} },
      } as never)) as { isError?: boolean; content: Array<{ text: string }> };

      expect(res.isError).toBe(true);
      expect(res.content[0].text).toMatch(/unknown tool/i);
      expect(ran, "a withdrawn tool must never reach its implementation").not.toHaveBeenCalled();
    },
  );
});

// manage_project refused a gated app from the start; every OTHER tool discarded the same answer
// and ran anyway, so an external agent got whatever the tool happened to fail with -- a store
// error for a local edit, an HTTP 401 for a hosted one -- and no way to read either as "a human
// has to sign in". The refusal belongs to the door, not to one tool.
describe("any tool under the sign-in gate", () => {
  beforeEach(() => {
    vi.resetModules();
  });

  const gated = async (tool: string) => {
    const ran = vi.fn();
    vi.doMock("../store/projects", () => ({
      useProjects: { getState: () => ({ activeId: "p1", refresh: async () => {} }) },
    }));
    vi.doMock("../store/auth", () => ({
      isSignedOutGate: () => true,
      useAuth: {
        getState: () => ({ status: "locked", hasStoredSession: false }),
        subscribe: () => () => undefined,
      },
    }));
    vi.doMock("../tools/host", () => ({
      openToolHost: () => ({ ready: Promise.resolve(), has: () => true, run: ran }),
    }));
    const { dispatch } = await import("./bridge");
    const res = (await dispatch({
      id: 11,
      method: "tools/call",
      params: { name: tool, arguments: {} },
    } as never)) as { isError?: boolean; content: Array<{ text: string }> };
    return { res, ran };
  };

  // A LOCAL edit and a HOSTED call fail for different reasons underneath, so verifying one says
  // nothing about the other.
  it.each(["add_clips", "generate_video"])("refuses %s and names sign-in", async (tool) => {
    const { res, ran } = await gated(tool);
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toMatch(/sign.?in/i);
    expect(ran, "a gated app must not reach the implementation at all").not.toHaveBeenCalled();
  });

  it("tells the agent what to do about it, not just that it failed", async () => {
    const { res } = await gated("add_clips");
    expect(res.content[0].text).toMatch(/remedy/i);
    expect(res.content[0].text).toMatch(/ran/i);
  });
});

// The socket binds at boot, outside the AuthProvider gate, so a signed-out app still answers on
// this door. Gating per method would leave tools/list -- which needs no session to answer from the
// bundled catalog -- advertising a surface the user cannot reach.
describe("the MCP door when signed out", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.doMock("../store/auth", () => ({
      isSignedOutGate: () => true,
      useAuth: {
        getState: () => ({ status: "locked", hasStoredSession: false }),
        subscribe: () => () => undefined,
      },
    }));
  });

  it.each([
    ["tools/list", undefined],
    ["tools/call", { name: "add_clips", arguments: {} }],
    ["something/new", undefined],
  ])("refuses %s and names sign-in", async (method, params) => {
    const { dispatch } = await import("./bridge");
    const res = (await dispatch({ id: 3, method, params } as never)) as {
      isError?: boolean;
      tools?: unknown[];
      content: Array<{ text: string }>;
    };
    expect(res.isError).toBe(true);
    expect(res.tools, "a signed-out app must advertise nothing").toBeUndefined();
    expect(res.content[0].text).toMatch(/signed out/i);
    expect(res.content[0].text).toMatch(/sign in/i);
  });
});

// UJ-085: the panel and the chip say what a program was ANSWERED with. The record is made where the reply is known, from the payload `dispatch`
// built, and the replies that say "nothing ran, the app is gated" are told from a tool's own failure by identity, so no byte the program receives changes.
describe("what a program was answered with, for the panel (UJ-085)", () => {
  const who = { name: "antigravity-client", version: "1.0.0" };

  beforeEach(() => {
    vi.resetModules();
    vi.doUnmock("../contract");
    vi.doUnmock("../store/auth");
    vi.doUnmock("../store/projects");
    vi.doUnmock("../tools/host");
    vi.doUnmock("../project/openDocuments");
  });

  const door = (signedOut: boolean) =>
    vi.doMock("../store/auth", () => ({
      isSignedOutGate: () => signedOut,
      useAuth: {
        getState: () => ({
          status: signedOut ? "locked" : "unlocked",
          hasStoredSession: !signedOut,
        }),
        subscribe: () => () => undefined,
      },
    }));

  /** One request through the REAL `dispatch`, recorded the way the bridge does it; the program is the one the app heard from (optionally already handed the tool list). */
  async function ask(method: string, params?: Record<string, unknown>, listedFirst = false) {
    const { dispatch, recordAnswer } = await import("./bridge");
    const { useMcpConnections, programState } = await import("./connections");
    useMcpConnections.getState().clear();
    useMcpConnections.getState().connected(who);
    useMcpConnections.getState().asked(who);
    if (listedFirst) useMcpConnections.getState().answered(who, "list");
    const req = { id: 1, method, params: params ?? {}, client: who };
    const payload = await dispatch(req as never);
    const before = JSON.stringify(payload);
    recordAnswer(req, payload);
    const [program] = useMcpConnections.getState().programs;
    return {
      payload,
      bytesUnchanged: JSON.stringify(payload) === before,
      program,
      state: programState(program),
    };
  }

  it.each(["tools/list", "tools/call"])(
    "a %s refused because the app is signed out leaves the program at 'connected', and recording it changes no byte of the reply",
    async (method) => {
      door(true);
      const r = await ask(
        method,
        method === "tools/call" ? { name: "add_clips", arguments: {} } : undefined,
      );
      expect(r.payload.isError).toBe(true);
      expect(r.state).toBe("connected");
      expect(r.program).toMatchObject({ lists: 0, calls: 0, requests: 1 });
      expect(r.bytesUnchanged).toBe(true);
      // nothing was added to what the program receives: still exactly a text error
      expect(Object.keys(r.payload).sort()).toEqual(["content", "isError"]);
    },
  );

  it("a tools/list that carried the tools moves the program to 'listed', and no further", async () => {
    door(false);
    const r = await ask("tools/list");
    expect((r.payload.tools as unknown[]).length).toBeGreaterThan(20);
    expect(r.state).toBe("listed");
    expect(r.program).toMatchObject({ lists: 1, calls: 0 });
    expect(r.program.listedAt).not.toBeNull();
  });

  it("two refused lists then a real one: only the real one counts", async () => {
    door(true);
    const { dispatch, recordAnswer } = await import("./bridge");
    const { useMcpConnections } = await import("./connections");
    useMcpConnections.getState().clear();
    const req = { id: 1, method: "tools/list", params: {}, client: who };
    for (let i = 0; i < 2; i++) {
      useMcpConnections.getState().asked(who);
      recordAnswer(req, await dispatch(req as never));
    }
    expect(useMcpConnections.getState().programs[0]).toMatchObject({ requests: 2, lists: 0 });
    vi.resetModules();
    door(false);
    const again = await import("./bridge");
    const fresh = await import("./connections");
    fresh.useMcpConnections.getState().clear();
    fresh.useMcpConnections.getState().asked(who);
    again.recordAnswer(req, await again.dispatch(req as never));
    expect(fresh.useMcpConnections.getState().programs[0]).toMatchObject({ requests: 1, lists: 1 });
  });

  // A call that reaches a tool is "used" whether or not the tool then succeeds: the program is calling tools. The host here is a stand-in for the part
  // below the door; the door (signed in, build verified, tool offered by the real catalog) is real.
  it.each([
    ["succeeds", { ok: true }],
    ["fails", { ok: false, error: "no such clip" }],
  ])(
    "a tool call that reaches a tool which %s makes the program 'used'",
    async (_name, outcome) => {
      door(false);
      vi.doMock("../store/projects", () => ({
        useProjects: {
          getState: () => ({
            activeId: "p1",
            active: { id: "p1", name: "QA" },
            refresh: async () => {},
          }),
        },
      }));
      vi.doMock("../project/openDocuments", () => ({ openDocumentById: () => ({}) }));
      vi.doMock("../tools/host", () => ({
        openToolHost: () => ({
          ready: Promise.resolve(),
          has: () => true,
          run: async () => outcome,
          store: () => null,
        }),
      }));
      const r = await ask("tools/call", { name: "get_timeline", arguments: {} });
      expect(r.state).toBe("used");
      expect(r.program).toMatchObject({ calls: 1, lists: 0 });
      expect(r.program.lastCallAt).not.toBeNull();
    },
  );

  // A reply that says nothing ran is not a tool used, whatever its shape: an agent with a wrong or prefixed tool name (or no project open) must not be told "can edit this project".
  it.each([
    ["no project is open", { name: "get_timeline", arguments: {} }, ""],
    ["the tool is not one that is offered", { name: "not_an_offered_tool", arguments: {} }, "p1"],
    [
      "manage_project is asked for an action it does not have",
      { name: "manage_project", arguments: { action: "no_such_action" } },
      "p1",
    ],
  ])(
    "a call where %s ran nothing and leaves the program at 'listed', not 'used'",
    async (_name, params, activeId) => {
      door(false);
      vi.doMock("../store/projects", () => ({
        useProjects: {
          getState: () => ({
            activeId,
            active: activeId ? { id: activeId, name: "QA" } : null,
            refresh: async () => {},
          }),
        },
      }));
      vi.doMock("../project/openDocuments", () => ({ openDocumentById: () => ({}) }));
      vi.doMock("../tools/host", () => ({
        openToolHost: () => ({
          ready: Promise.resolve(),
          has: () => true,
          run: async () => ({ ok: true }),
          store: () => null,
        }),
      }));
      const r = await ask("tools/call", params, true);
      expect(r.payload.isError).toBe(true);
      expect(r.state).toBe("listed");
      expect(r.program).toMatchObject({ lists: 1, calls: 0 });
      expect(r.bytesUnchanged).toBe(true);
    },
  );

  it("recordAnswer never throws and never records on a payload that is not a reply, an empty tool list, or an unknown method", async () => {
    const { recordAnswer } = await import("./bridge");
    const { useMcpConnections } = await import("./connections");
    useMcpConnections.getState().clear();
    useMcpConnections.getState().asked(who);
    for (const payload of [undefined, null, 7, "text", [], {}, { tools: "no" }, { tools: [] }])
      expect(() => recordAnswer({ method: "tools/list", client: who }, payload)).not.toThrow();
    expect(() =>
      recordAnswer({ method: "something/new", client: who }, { tools: [{}] }),
    ).not.toThrow();
    expect(useMcpConnections.getState().programs[0]).toMatchObject({ lists: 0, calls: 0 });
  });
});

describe("MCP trace delivery", () => {
  // The first get_timeline call imports every tool the registry holds. On a busy machine compiling
  // them took longer than the 15 s each test here allows (29 Nov, at 100% CPU, with and without
  // the change of art-daddy/backlog#209), so they are compiled here, once. Each test still imports
  // them afresh after its reset, which then takes well under a second.
  beforeAll(async () => {
    await import("../tools");
  }, 180_000);

  beforeEach(() => {
    vi.resetModules();
    vi.doUnmock("../contract");
    vi.doUnmock("../store/auth");
    vi.doUnmock("../tools/host");
    vi.doUnmock("../project/openDocuments");
  });

  afterEach(async () => {
    (await import("../api/agentEvents")).__resetAgentEvents();
    (await import("../api/auth")).setClerkTokenProvider(null);
    (await import("../tools/host")).closeToolHost();
    await (await import("../test/timelineKit")).resetTestDocuments();
    vi.useRealTimers();
  });

  it.each([
    ["get_timeline", {}, true],
    ["manage_project", { action: "current" }, true],
    ["not_an_offered_tool", {}, false],
  ])(
    "batches three %s calls without duplicate traces or an app turn",
    async (name, args, ok) => {
      const { seededCtx, videoRunner } = await import("../test/timelineKit");
      const { ctx } = await seededCtx(videoRunner, "/p");
      vi.doMock("../tools/tauri", () => ({ makeTauriContext: async () => ctx }));
      vi.doMock("../tools/dataRoot", async (original) => ({
        ...(await original<typeof import("../tools/dataRoot")>()),
        projectDirFor: async () => ctx.store.projectDir,
      }));
      vi.doMock("../store/projects", () => ({
        useProjects: { getState: () => ({ activeId: "p", active: { id: "p", name: "QA" } }) },
      }));
      const { useAuth } = await import("../store/auth");
      useAuth.setState({ status: "unlocked", hasStoredSession: true });
      (await import("../api/auth")).setClerkTokenProvider(async () => "mcp-trace-test-token");
      const traces: Array<Record<string, unknown>> = [];
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url, init) => {
          if (String(url).endsWith("/telemetry/agent")) {
            traces.push(JSON.parse(init!.body as string));
            return new Response("", { status: 200 });
          }
          return new Response("offline", { status: 503 });
        }),
      );
      (await import("../api/agentEvents")).setAgentContext({
        surface: "app",
        model: "other-model",
        project_id: "other-project",
        transcript_id: "other-chat",
      });
      vi.useFakeTimers();
      const { dispatch } = await import("./bridge");
      for (const id of [23, 24, 25]) {
        const result = await dispatch({
          id,
          method: "tools/call",
          params: { name, arguments: args },
        });
        expect(result.isError).toBe(!ok);
      }
      await vi.advanceTimersByTimeAsync(5_000);
      expect(traces).toHaveLength(1);
      expect(traces[0]).toMatchObject({
        surface: "mcp",
        project_id: "p",
        model: "",
        transcript_id: "",
        events: [
          { name, call_id: "23", ok },
          { name, call_id: "24", ok },
          { name, call_id: "25", ok },
        ],
      });
      expect(traces[0].events).toHaveLength(3);
    },
    15_000,
  );

  it("labels each call with the program that made it, and keeps two programs' calls apart", async () => {
    const { seededCtx, videoRunner } = await import("../test/timelineKit");
    const { ctx } = await seededCtx(videoRunner, "/p");
    vi.doMock("../tools/tauri", () => ({ makeTauriContext: async () => ctx }));
    vi.doMock("../tools/dataRoot", async (original) => ({
      ...(await original<typeof import("../tools/dataRoot")>()),
      projectDirFor: async () => ctx.store.projectDir,
    }));
    vi.doMock("../store/projects", () => ({
      useProjects: { getState: () => ({ activeId: "p", active: { id: "p", name: "QA" } }) },
    }));
    const { useAuth } = await import("../store/auth");
    useAuth.setState({ status: "unlocked", hasStoredSession: true });
    (await import("../api/auth")).setClerkTokenProvider(async () => "mcp-trace-test-token");
    const traces: Array<Record<string, unknown>> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url, init) => {
        if (String(url).endsWith("/telemetry/agent")) {
          traces.push(JSON.parse(init!.body as string));
          return new Response("", { status: 200 });
        }
        return new Response("offline", { status: 503 });
      }),
    );
    vi.useFakeTimers();
    const { dispatch } = await import("./bridge");
    const call = (id: number, client?: unknown) =>
      dispatch({
        id,
        method: "tools/call",
        params: { name: "get_timeline", arguments: {} },
        ...(client === undefined ? {} : { client }),
      });
    await call(1, { name: "claude-code", version: "2.1.0" });
    await call(2, { name: "Visual Studio Code", version: "1.102.3" });
    await call(3, { name: "Some New Agent", version: "9" });
    await call(4); // a build of the app that did not carry who is asking
    await vi.advanceTimersByTimeAsync(5_000);

    expect(
      traces.map((t) => [t.mcp_client, t.mcp_client_name, t.mcp_client_version, t.surface]),
    ).toEqual([
      ["claude_code", "claude-code", "2.1.0", "mcp"],
      ["vscode", "Visual_Studio_Code", "1.102.3", "mcp"],
      ["other", "Some_New_Agent", "9", "mcp"],
      ["unknown", "", "", "mcp"],
    ]);
  }, 15_000);
});

// Rust's wait for an outside agent's call runs from the call's last word of how far it is (src-tauri/src/mcp.rs), so a
// folder import that keeps moving is waited on (backlog#747). What crosses is at most one report a second, none more than a
// second behind the count, and the end of a count at once.
describe("a call's progress on its way to Rust", () => {
  afterEach(() => {
    vi.useRealTimers();
  });
  const files = (done: number, total = 255) => ({ done, total, unit: "files" as const });

  /** A sink over a fake clock, and what it sent, with when (ms from its start). `send` stands for the crossing itself. */
  async function sink(send?: () => unknown) {
    const { progressToRust, PROGRESS_EVERY_MS } = await import("./bridge");
    vi.useFakeTimers();
    const start = Date.now();
    const sent: Array<{ at: number; done: number; total: number; unit: string; work?: number }> =
      [];
    const tell = progressToRust((p) => {
      sent.push({ at: Date.now() - start, ...p });
      return (send ? send() : Promise.resolve()) as Promise<unknown>;
    });
    return { tell, sent, every: PROGRESS_EVERY_MS };
  }

  it("sends a folder's first file at once, then the latest count each second, and its last file at once", async () => {
    const { tell, sent, every } = await sink();
    tell(files(0));
    for (let done = 1; done <= 25; done++) {
      await vi.advanceTimersByTimeAsync(100);
      tell(files(done));
    }
    await vi.advanceTimersByTimeAsync(300);
    tell(files(255));
    await vi.advanceTimersByTimeAsync(5 * every);
    expect(sent.map((s) => [s.at, s.done])).toEqual([
      [0, 0],
      [every, 9],
      [2 * every, 19],
      [2_800, 255],
    ]);
  });

  it("sends nothing that is not a count, and whole numbers of what is", async () => {
    const { tell, sent } = await sink();
    for (const [done, total] of [
      [0, 0],
      [-1, 5],
      [6, 5],
      [Number.NaN, 5],
      [1, Number.NaN],
      [1, Number.POSITIVE_INFINITY],
      [0.5, 0.9],
    ])
      tell(files(done, total));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(sent).toEqual([]);
    tell({ done: 2.7, total: 9.9, unit: "frames" });
    expect(sent).toEqual([{ at: 5_000, done: 2, total: 9, unit: "frames" }]);
  });

  // review-230 F4: one film can hash for longer than Rust waits while the count of files stands still, so what the call
  // has done inside a file (the bytes an import has hashed) crosses with the count.
  it("sends the work done with the count, as a whole number, and no work that is not one", async () => {
    const { tell, sent } = await sink();
    tell({ ...files(1, 2), work: 1_048_576.7 });
    for (const work of [-1, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 60]) {
      await vi.advanceTimersByTimeAsync(5_000);
      tell({ ...files(1, 2), work });
    }
    expect(sent).toEqual([
      { at: 0, done: 1, total: 2, unit: "files", work: 1_048_576 },
      { at: 5_000, done: 1, total: 2, unit: "files" },
      { at: 10_000, done: 1, total: 2, unit: "files" },
      { at: 15_000, done: 1, total: 2, unit: "files" },
      { at: 20_000, done: 1, total: 2, unit: "files" },
    ]);
    expect(sent.slice(1).some((s) => "work" in s)).toBe(false);
  });

  it("never throws into the call, whether sending throws or fails later", async () => {
    for (const send of [
      () => {
        throw new Error("the window is gone");
      },
      () => Promise.reject(new Error("the call has ended")),
    ]) {
      const { tell, sent } = await sink(send);
      expect(() => {
        tell(files(0));
        tell(files(1)); // held, and sent from the timer below
        tell(files(2));
      }).not.toThrow();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(() => tell(files(255))).not.toThrow();
      expect(sent.map((s) => s.done)).toEqual([0, 2, 255]);
      vi.useRealTimers();
    }
  });

  it("whatever the timing: one report a second at most but for the end, none more than a second behind, in order", async () => {
    const { progressToRust, PROGRESS_EVERY_MS: every } = await import("./bridge");
    const steps = fc.array(
      fc.record({ gap: fc.integer({ min: 0, max: 2_500 }), more: fc.integer({ min: 0, max: 3 }) }),
      { minLength: 1, maxLength: 40 },
    );
    await fc.assert(
      fc.asyncProperty(steps, async (plan) => {
        vi.useFakeTimers();
        try {
          const start = Date.now();
          const total = 1 + plan.reduce((n, s) => n + s.more, 0);
          const sent: Array<{ at: number; done: number }> = [];
          const told: Array<{ at: number; done: number }> = [];
          const tell = progressToRust(async (p) => {
            sent.push({ at: Date.now() - start, done: p.done });
          });
          const say = (done: number) => {
            told.push({ at: Date.now() - start, done });
            tell({ done, total, unit: "files" });
          };
          let done = 0;
          for (const { gap, more } of plan) {
            await vi.advanceTimersByTimeAsync(gap);
            done = Math.min(total - 1, done + more);
            say(done);
          }
          await vi.advanceTimersByTimeAsync(every / 2);
          say(total);
          await vi.advanceTimersByTimeAsync(3 * every);

          for (let i = 1; i < sent.length; i++) {
            expect(sent[i].done).toBeGreaterThanOrEqual(sent[i - 1].done);
            if (sent[i].done !== total)
              expect(sent[i].at - sent[i - 1].at).toBeGreaterThanOrEqual(every);
          }
          for (const t of told)
            expect(
              sent.some((s) => s.at >= t.at && s.at <= t.at + every && s.done >= t.done),
              JSON.stringify({ t, sent }),
            ).toBe(true);
          expect(sent.at(-1)).toEqual(told.at(-1));
        } finally {
          vi.useRealTimers();
        }
      }),
      { numRuns: 150 },
    );
  });
});
