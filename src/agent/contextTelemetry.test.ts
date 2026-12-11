// The context_breakdown event stays dark until its privacy wording is approved and the server takes it: noted, never
// sent. What it would carry is numbers and the model's id only, whatever the chat held.
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../api/appEvents", async (io) => ({
  ...(await io<typeof import("../api/appEvents")>()),
  reportAppEvent: vi.fn(),
}));

import { reportAppEvent } from "../api/appEvents";
import { requestsForHistory, type Turn } from "../store/chatTranscript";
import { contextBreakdown, historyView } from "./compaction";
import {
  CONTEXT_BREAKDOWN_ENABLED,
  __resetContextBreakdowns,
  breakdownPayload,
  noteContextBreakdown,
  notedBreakdowns,
  type BreakdownEvent,
  type BreakdownMoment,
} from "./contextTelemetry";
import { STATE_BLOCK_MARK } from "./stateBlock";

const MOMENTS: BreakdownMoment[] = ["compaction", "refusal", "passed_75"];

function event(over: Partial<BreakdownEvent> = {}): BreakdownEvent {
  return {
    model: "gpt-6-luna",
    window: 272_000,
    instructions: 21_000,
    tools: 14_000,
    project: 3_000,
    conversation: 160_000,
    pictures: 2_000,
    other: 1,
    at: "compaction",
    ...over,
  };
}

beforeEach(() => __resetContextBreakdowns());
afterEach(() => __resetContextBreakdowns());

describe("context_breakdown while it is dark", () => {
  it("stays switched off until the privacy wording and the server's intake exist", () => {
    expect(
      CONTEXT_BREAKDOWN_ENABLED,
      "context_breakdown records token counts by part of the window, which the privacy policy does not disclose. " +
        "Before it is turned on: the owner approves the wording, src-tauri/PRIVACY.txt and the website's privacy " +
        "page both say it, and the server accepts the event; then it is sent through src/api/appEvents.ts and a test " +
        "pins the approved words, as agentEvents.undoDisclosure.test.ts does",
    ).toBe(false);
  });

  it("sends nothing anywhere, however often a breakdown is noted", async () => {
    const fetcher = vi.fn();
    vi.stubGlobal("fetch", fetcher);
    for (const at of MOMENTS) for (let i = 0; i < 9; i++) noteContextBreakdown(event({ at }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(fetcher).not.toHaveBeenCalled();
    expect(vi.mocked(reportAppEvent)).not.toHaveBeenCalled();
    // Noted all the same: kept, not sent.
    expect(notedBreakdowns()).toHaveLength(20);
  });
});

describe("breakdownPayload: what the event would carry", () => {
  it("is the nine fields of a real breakdown and nothing else, never a word of the chat", () => {
    const SECRET = "SECRET-WORDS-7f3a";
    const result = { ok: true, text: `${SECRET} timeline` };
    const turns: Turn[] = [
      {
        id: "t0",
        userText: `${SECRET} make a teaser`,
        attachments: [],
        status: "done",
        stateBlock: `${STATE_BLOCK_MARK} - read for you by the app just now] ${SECRET}`,
        parts: [
          { kind: "tool_call", call_id: "c1", name: "get_timeline", args: {}, round: 1 },
          {
            ...result,
            kind: "tool_result",
            call_id: "c1",
            name: "get_timeline",
            model_result: result,
          },
          { kind: "text", text: `${SECRET} done` },
        ],
      },
    ];
    const view = historyView(turns);
    const breakdown = contextBreakdown({
      model: "gpt-6-luna",
      window: 272_000,
      requests: requestsForHistory(view.turns),
      view,
      frames: 3,
      toolsChars: 56_000,
      total: 41_234,
    });
    const payload = breakdownPayload({ ...breakdown, at: "refusal" });
    expect(Object.keys(payload ?? {}).sort()).toEqual([
      "at",
      "conversation",
      "instructions",
      "model",
      "other",
      "pictures",
      "project",
      "tools",
      "window",
    ]);
    expect(JSON.stringify(payload)).not.toContain(SECRET);
    // A real breakdown's numbers pass through as they are; only a rounding below zero is lifted to zero.
    expect(payload).toEqual({ ...breakdown, other: Math.max(0, breakdown.other), at: "refusal" });
  });

  it("keeps every count a whole number from 0 to 10,000,000", () => {
    const payload = breakdownPayload(
      event({
        instructions: NaN,
        tools: -5,
        project: 1e12,
        conversation: 2.6,
        pictures: Infinity,
        other: -0.4,
        window: 272_000,
      }),
    );
    expect(payload).toMatchObject({
      instructions: 0,
      tools: 0,
      project: 10_000_000,
      conversation: 3,
      pictures: 0,
      other: 0,
      window: 272_000,
    });
  });

  it("cleans the model's id: no spaces, no folders of a path, at most 64 characters", () => {
    const model = (id: string) => breakdownPayload(event({ model: id }))?.model;
    expect(model("gpt-6.1-sol")).toBe("gpt-6.1-sol");
    expect(model(" gpt 6 luna\n")).toBe("gpt6luna");
    expect(model("C:\\Users\\someone\\models\\gpt-6-luna")).toBe("gpt-6-luna");
    expect(model("/home/someone/models/gpt-6-luna")).toBe("gpt-6-luna");
    expect(model("m".repeat(100))).toBe("m".repeat(64));
  });

  it("lets no other character through, and drops nothing of a well-formed id", () => {
    fc.assert(
      fc.property(fc.string({ unit: "binary", maxLength: 120 }), (id) => {
        expect(breakdownPayload(event({ model: id }))?.model).toMatch(/^[A-Za-z0-9._-]{0,64}$/);
      }),
      { numRuns: 300 },
    );
    fc.assert(
      fc.property(fc.stringMatching(/^[A-Za-z0-9._-]{1,64}$/), (id) => {
        expect(breakdownPayload(event({ model: id }))?.model).toBe(id);
      }),
      { numRuns: 300 },
    );
  });

  it("carries each of the three moments, and keeps nothing for a moment it does not know", () => {
    for (const at of MOMENTS) expect(breakdownPayload(event({ at }))?.at).toBe(at);
    const odd = event({ at: "sometime" as BreakdownMoment });
    expect(breakdownPayload(odd)).toBeNull();
    noteContextBreakdown(odd);
    expect(notedBreakdowns()).toEqual([]);
  });
});

describe("the breakdowns kept while it is dark", () => {
  it("keeps the last 20, the oldest dropped first", () => {
    for (let i = 1; i <= 25; i++) noteContextBreakdown(event({ window: i }));
    expect(notedBreakdowns().map((p) => p.window)).toEqual(
      Array.from({ length: 20 }, (_, i) => i + 6),
    );
  });
});
