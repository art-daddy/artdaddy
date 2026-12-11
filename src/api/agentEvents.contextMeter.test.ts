// The context ring's own event (art-daddy/backlog#229): what the person did with the ring's details and how full the
// window was, never anything of the chat. Neither privacy document says this kind of data yet, so this build sends none
// (the wiki's rule 7). Switched on, as a build will be once the owner approves the words, it must carry only the action,
// how the details opened and the reading, within the bounds the server accepts, filed under the chat it belongs to.
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./config", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./config")>()),
  apiBase: () => "https://example.invalid",
}));
vi.mock("./auth", () => ({
  hasSession: async () => true,
  authedFetch: (
    url: string,
    init: RequestInit = {},
    send: (url: string, init: RequestInit) => Promise<Response> = (target, request) =>
      fetch(target, request),
  ) => send(url, init),
}));
vi.mock("../platform/host", () => ({
  hostInfo: () => ({ os: "windows", arch: "x86_64" }),
  resolveHostInfo: async () => undefined,
}));
vi.mock("../platform", () => ({ platform: { name: "tauri" } }));

import {
  __bufferedAgentEvents,
  __resetAgentEvents,
  __setContextMeterEventsShipped,
  AGENT_EVENT_KINDS,
  agentEventContext,
  CONTEXT_METER_ACTIONS,
  CONTEXT_METER_EVENTS_SHIPPED,
  CONTEXT_METER_KINDS,
  CONTEXT_METER_VIAS,
  contextMeterEventsOn,
  flushAgentEvents,
  MAX_CONTEXT_WINDOW,
  recordContextMeter,
  setAgentContext,
  UNDO_EVENT_KINDS,
  type AgentEventContext,
} from "./agentEvents";
import { useAuth } from "../store/auth";

const posted: Array<Record<string, unknown>> = [];

/** The chat the ring belongs to, labelled the way the chat view labels it. */
const chatLabels = (): AgentEventContext => ({
  ...agentEventContext(),
  surface: "app",
  model: "gpt-6-luna",
  project_id: "proj-1",
  transcript_id: "chat-1",
});
const READING = { pct: 38, window: 272_000, estimated: false };
const sentEvents = (): Array<Record<string, unknown>> =>
  posted.flatMap((body) => body.events as Array<Record<string, unknown>>);

beforeEach(() => {
  __resetAgentEvents();
  useAuth.setState({ status: "unlocked", profile: null, hasStoredSession: true });
  posted.length = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: string, init: { body: string }) => {
      posted.push(JSON.parse(init.body));
      return { ok: true } as Response;
    }),
  );
});

afterEach(() => {
  __resetAgentEvents();
  vi.unstubAllGlobals();
});

describe("the context ring's event, as this build ships", () => {
  it("is not sent: the privacy documents do not say it yet", async () => {
    expect(CONTEXT_METER_EVENTS_SHIPPED).toBe(false);
    expect(contextMeterEventsOn()).toBe(false);
    recordContextMeter("open", READING, chatLabels(), "click");
    recordContextMeter("compact_now", READING, chatLabels());
    expect(__bufferedAgentEvents()).toEqual([]);
    await flushAgentEvents();
    expect(posted).toEqual([]);
  });

  it("is dark again after a reset, whatever a test switched on", () => {
    __setContextMeterEventsShipped(true);
    __resetAgentEvents();
    expect(contextMeterEventsOn()).toBe(false);
    // Labels of the session after the reset, so only the switch can keep the event out.
    const labels = chatLabels();
    recordContextMeter("open", READING, labels, "hover");
    expect(__bufferedAgentEvents()).toEqual([]);
    __setContextMeterEventsShipped(true);
    recordContextMeter("open", READING, labels, "hover");
    expect(__bufferedAgentEvents()).toHaveLength(1);
  });
});

describe("the context ring's event, once a build sends it", () => {
  beforeEach(() => __setContextMeterEventsShipped(true));

  it("is one event: the action, how the details opened and the reading, and nothing of the chat", () => {
    recordContextMeter("open", READING, chatLabels(), "hover");
    expect(__bufferedAgentEvents()).toEqual([
      {
        kind: "context_meter",
        at: expect.any(Number),
        name: "open",
        via: "hover",
        pct: 38,
        window: 272_000,
        estimated: false,
      },
    ]);
  });

  it("is filed under the chat it belongs to, not whatever round last labelled the agent's events", async () => {
    setAgentContext({ model: "gpt-6.1-sol", project_id: "proj-2", transcript_id: "chat-2" });
    recordContextMeter("new_chat", { pct: 91, window: 272_000, estimated: true }, chatLabels());
    await flushAgentEvents();
    expect(posted).toHaveLength(1);
    expect(posted[0]).toMatchObject({
      surface: "app",
      model: "gpt-6-luna",
      project_id: "proj-1",
      transcript_id: "chat-1",
    });
    expect(sentEvents()).toEqual([
      {
        kind: "context_meter",
        at: expect.any(Number),
        name: "new_chat",
        pct: 91,
        window: 272_000,
        estimated: true,
      },
    ]);
  });

  it("holds every number to what the server accepts", () => {
    const cases: Array<[{ pct: number; window: number }, { pct: number; window: number }]> = [
      [
        { pct: 150, window: 272_000 },
        { pct: 100, window: 272_000 },
      ],
      [
        { pct: -5, window: -1 },
        { pct: 0, window: 0 },
      ],
      [
        { pct: Number.NaN, window: Number.NaN },
        { pct: 0, window: 0 },
      ],
      [
        { pct: 38, window: 1e12 },
        { pct: 38, window: MAX_CONTEXT_WINDOW },
      ],
    ];
    for (const [reading, sent] of cases) {
      recordContextMeter("open", { ...reading, estimated: true }, chatLabels(), "click");
      expect(__bufferedAgentEvents().at(-1), JSON.stringify(reading)).toMatchObject({
        ...sent,
        estimated: true,
      });
    }
  });

  it("carries whole numbers within the server's bounds and a yes or no, whatever the reading", () => {
    fc.assert(
      fc.property(fc.double(), fc.double(), fc.anything(), (pct, window, estimated) => {
        __resetAgentEvents();
        __setContextMeterEventsShipped(true);
        recordContextMeter(
          "open",
          { pct, window, estimated: estimated as boolean },
          chatLabels(),
          "click",
        );
        const [event] = __bufferedAgentEvents();
        expect(Number.isInteger(event.pct) && event.pct! >= 0 && event.pct! <= 100).toBe(true);
        expect(
          Number.isInteger(event.window) &&
            event.window! >= 0 &&
            event.window! <= MAX_CONTEXT_WINDOW,
        ).toBe(true);
        expect(event.estimated).toBe(estimated === true);
      }),
      { numRuns: 200 },
    );
  });

  it("carries every action and every way of opening, unchanged to the server", async () => {
    const vias = [...CONTEXT_METER_VIAS, undefined];
    for (const action of CONTEXT_METER_ACTIONS)
      for (const via of vias) recordContextMeter(action, READING, chatLabels(), via);
    const expected = CONTEXT_METER_ACTIONS.flatMap((action) => vias.map((via) => [action, via]));
    expect(__bufferedAgentEvents().map((e) => [e.name, e.via])).toEqual(expected);
    await flushAgentEvents();
    expect(sentEvents().map((e) => [e.name, e.via])).toEqual(expected);
  });

  it("is a kind of its own, not one of the agent's or the undo kinds the server compares", () => {
    recordContextMeter("open", READING, chatLabels(), "click");
    expect(CONTEXT_METER_KINDS as readonly string[]).toContain(__bufferedAgentEvents()[0].kind);
    for (const kind of CONTEXT_METER_KINDS) {
      expect(AGENT_EVENT_KINDS as readonly string[]).not.toContain(kind);
      expect(UNDO_EVENT_KINDS as readonly string[]).not.toContain(kind);
    }
  });

  it("tells nothing for an action outside its list, and no way of opening outside its own", () => {
    recordContextMeter("export" as never, READING, chatLabels(), "click");
    expect(__bufferedAgentEvents()).toEqual([]);
    recordContextMeter("open", READING, chatLabels(), "keyboard" as never);
    expect(__bufferedAgentEvents()).toHaveLength(1);
    expect(__bufferedAgentEvents()[0]).not.toHaveProperty("via");
  });

  it("is dropped, like every event, once the person is signed out", () => {
    const labels = chatLabels();
    useAuth.setState({ status: "locked", profile: null, hasStoredSession: false });
    recordContextMeter("open", READING, labels, "click");
    expect(__bufferedAgentEvents()).toEqual([]);
  });
});
