import { describe, expect, it, vi } from "vitest";

import { ClientTurnRunner, type LoopDeps } from "./loop";
import { agentEventContext } from "../api/agentEvents";
import { MAX_CONCURRENT_READS } from "./toolEffect";
import type { PendingCall, RoundResultDTO, ToolResultItem } from "./types";

const call = (id: string, name: string, args: Record<string, unknown> = {}) => ({
  call_id: id,
  name,
  arguments: args,
  rationale: "",
  reasoning_summary: [],
});

const textRound: RoundResultDTO = { kind: "text", final_text: "done", usage: {} } as RoundResultDTO;

/** Records overlap: which calls were in flight when each one started. */
function harness(opts: { mode?: "default" | "autopilot"; delayMs?: number } = {}) {
  const started: string[] = [];
  const finished: string[] = [];
  const maxInFlight = { value: 0 };
  let inFlight = 0;
  const events: { event: string; data: Record<string, unknown> }[] = [];
  const rounds: RoundResultDTO[] = [];

  const deps: LoopDeps = {
    eventContext: agentEventContext,
    infer: vi.fn(async () => rounds.shift() ?? textRound),
    runTool: vi.fn(async (name: string) => {
      started.push(name);
      inFlight += 1;
      maxInFlight.value = Math.max(maxInFlight.value, inFlight);
      await new Promise((r) => setTimeout(r, opts.delayMs ?? 5));
      inFlight -= 1;
      finished.push(name);
      return { ok: true };
    }),
    emit: (event, data) => events.push({ event, data }),
    mode: () => opts.mode ?? "autopilot",
    stopped: () => false,
    session: () => ({}) as never,
    onUsage: () => {},
  };
  return { deps, started, finished, maxInFlight, events, rounds };
}

const toolCalls = (...calls: ReturnType<typeof call>[]): RoundResultDTO =>
  ({ kind: "tool_calls", pending_calls: calls, usage: {} }) as unknown as RoundResultDTO;

describe("a round with several tool calls", () => {
  it("runs consecutive READS at the same time", async () => {
    const h = harness({ delayMs: 20 });
    h.rounds.push(
      toolCalls(call("1", "get_timeline"), call("2", "get_transcript"), call("3", "probe_media")),
      textRound,
    );
    const r = new ClientTurnRunner(h.deps);

    await r.start("go");

    expect(h.maxInFlight.value).toBe(3);
    expect(h.finished).toHaveLength(3);
  });

  it("never runs two WRITES at the same time", async () => {
    // The rule the whole design rests on: two mutations must not interleave.
    const h = harness({ delayMs: 20 });
    h.rounds.push(
      toolCalls(call("1", "add_clips"), call("2", "split_clips"), call("3", "remove_clips")),
      textRound,
    );
    const r = new ClientTurnRunner(h.deps);

    await r.start("go");

    expect(h.maxInFlight.value).toBe(1);
    expect(h.started).toEqual(["add_clips", "split_clips", "remove_clips"]);
  });

  it("never overlaps a read with a write", async () => {
    // A read beside a mutation could observe a half-applied edit.
    const h = harness({ delayMs: 20 });
    h.rounds.push(toolCalls(call("1", "get_timeline"), call("2", "add_clips")), textRound);
    const r = new ClientTurnRunner(h.deps);

    await r.start("go");

    expect(h.maxInFlight.value).toBe(1);
  });

  it("keeps the order the model emitted", async () => {
    // We only overlap neighbours; we never reorder. A reordered batch would silently
    // rearrange the user's edits.
    const h = harness({ delayMs: 1 });
    h.rounds.push(
      toolCalls(
        call("1", "get_timeline"),
        call("2", "add_clips"),
        call("3", "get_transcript"),
        call("4", "split_clips"),
      ),
      textRound,
    );
    const r = new ClientTurnRunner(h.deps);

    await r.start("go");

    expect(h.started).toEqual(["get_timeline", "add_clips", "get_transcript", "split_clips"]);
  });

  it("does not overlap reads that a write sits between", async () => {
    // The two reads are not consecutive, so the second waits its turn rather than being
    // hoisted past the mutation.
    const h = harness({ delayMs: 20 });
    h.rounds.push(
      toolCalls(call("1", "get_timeline"), call("2", "add_clips"), call("3", "get_transcript")),
      textRound,
    );
    const r = new ClientTurnRunner(h.deps);

    await r.start("go");

    expect(h.maxInFlight.value).toBe(1);
  });

  it("caps how many reads are in flight at once", async () => {
    // Several of these spawn ffmpeg; unbounded fan-out competes with the render.
    const h = harness({ delayMs: 20 });
    const reads = Array.from({ length: MAX_CONCURRENT_READS + 3 }, (_, i) =>
      call(String(i), "get_timeline"),
    );
    h.rounds.push(toolCalls(...reads), textRound);
    const r = new ClientTurnRunner(h.deps);

    await r.start("go");

    expect(h.maxInFlight.value).toBeLessThanOrEqual(MAX_CONCURRENT_READS);
    expect(h.finished).toHaveLength(reads.length);
  });

  it("feeds every result back in ONE round", async () => {
    // The actual win: N edits used to cost N model round trips.
    const h = harness({ delayMs: 1 });
    h.rounds.push(
      toolCalls(call("1", "add_clips"), call("2", "add_clips"), call("3", "add_clips")),
      textRound,
    );
    const r = new ClientTurnRunner(h.deps);

    await r.start("go");

    // round 1 = the user's message, round 2 = the batch's results. Not four.
    expect(h.deps.infer).toHaveBeenCalledTimes(2);
    const results = (h.deps.infer as unknown as { mock: { calls: unknown[][] } }).mock.calls[1][0];
    expect((results as { tool_results: unknown[] }).tool_results).toHaveLength(3);
  });

  it("treats an unknown tool as a write rather than overlapping it", async () => {
    const h = harness({ delayMs: 20 });
    h.rounds.push(toolCalls(call("1", "brand_new_tool"), call("2", "brand_new_tool")), textRound);
    const r = new ClientTurnRunner(h.deps);

    await r.start("go");

    expect(h.maxInFlight.value).toBe(1);
  });
});

describe("approvals across a batch", () => {
  it("asks for every gated call in the round at once", async () => {
    const h = harness({ mode: "default" });
    h.rounds.push(
      toolCalls(call("1", "video_ask"), call("2", "image_ask"), call("3", "get_timeline")),
      textRound,
    );
    const r = new ClientTurnRunner(h.deps);

    await r.start("go");

    const asks = h.events.filter((e) => e.event === "awaiting_approval");
    expect(asks).toHaveLength(1);
    expect((asks[0].data.calls as { call_id: string }[]).map((c) => c.call_id)).toEqual(["1", "2"]);
  });

  it("waits for ALL of them before running anything", async () => {
    const h = harness({ mode: "default" });
    h.rounds.push(toolCalls(call("1", "video_ask"), call("2", "image_ask")), textRound);
    const r = new ClientTurnRunner(h.deps);
    await r.start("go");

    await r.approve("1");
    expect(h.started).toEqual([]); // still one undecided

    await r.approve("2");
    expect(h.started).toEqual(["video_ask", "image_ask"]);
  });

  it("answers a denied call truthfully instead of running it", async () => {
    const h = harness({ mode: "default" });
    h.rounds.push(toolCalls(call("1", "video_ask"), call("2", "image_ask")), textRound);
    const r = new ClientTurnRunner(h.deps);
    await r.start("go");

    await r.deny("no thanks", "1");
    await r.approve("2");

    expect(h.started).toEqual(["image_ask"]);
    const denied = h.events.find((e) => e.event === "tool_result" && e.data.call_id === "1");
    expect(denied?.data.ok).toBe(false);
    expect(denied?.data.error).toBe("no thanks");
  });

  it("does not gate anything in autopilot", async () => {
    const h = harness({ mode: "autopilot" });
    h.rounds.push(toolCalls(call("1", "video_ask"), call("2", "image_ask")), textRound);
    const r = new ClientTurnRunner(h.deps);

    await r.start("go");

    expect(h.events.some((e) => e.event === "awaiting_approval")).toBe(false);
    expect(h.finished).toHaveLength(2);
  });

  it("does not carry a decision into the next round", async () => {
    // call_ids are per-round; a stale "allowed" could wave through a later paid call.
    const h = harness({ mode: "default" });
    h.rounds.push(
      toolCalls(call("1", "video_ask")),
      toolCalls(call("1", "generate_video")),
      textRound,
    );
    const r = new ClientTurnRunner(h.deps);
    await r.start("go");
    await r.approve("1");

    const asks = h.events.filter((e) => e.event === "awaiting_approval");
    expect(asks).toHaveLength(2);
    expect((asks[1].data.calls as { name: string }[])[0].name).toBe("generate_video");
  });

  /** A round stops at its card in one app; what the card saved (JSON, as the chat's file holds it) is all that is left. */
  async function waitingRound(...calls: ReturnType<typeof call>[]) {
    const first = harness({ mode: "default" });
    first.rounds.push(toolCalls(...calls));
    await new ClientTurnRunner(first.deps).start("go");
    expect(first.started).toEqual([]);
    const ask = first.events.find((e) => e.event === "awaiting_approval");
    return JSON.parse(JSON.stringify(ask?.data)) as {
      round: number;
      batch: PendingCall[];
      results: ToolResultItem[];
    };
  }
  const toolCallPart = (h: ReturnType<typeof harness>, id: string) =>
    h.events.filter((e) => e.event === "tool_call" && e.data.call_id === id).map((e) => e.data);
  const sentIds = (h: ReturnType<typeof harness>, n: number) =>
    (vi.mocked(h.deps.infer).mock.calls[n][0].tool_results ?? []).map((r) => r.call_id);

  it("is taken up by a runner in a new app, which runs nothing until the answer and then the round once", async () => {
    const saved = await waitingRound(
      { ...call("1", "video_ask", { media_ref: "library/a.mp4" }), rationale: "I will look." },
      call("2", "get_timeline"),
    );
    // A new app counts its rounds from the start again.
    vi.resetModules();
    const { ClientTurnRunner: Reopened } = await import("./loop");
    const h = harness({ mode: "default" });
    h.rounds.push(toolCalls(call("3", "get_timeline")), textRound);
    const r = new Reopened(h.deps);

    r.restoreWaiting({ round: saved.round, calls: saved.batch, results: saved.results });
    await new Promise((res) => setTimeout(res, 20));
    expect(h.started).toEqual([]);
    expect(h.deps.infer).not.toHaveBeenCalled();

    await r.approve("1");

    expect(h.started.filter((n) => n === "video_ask")).toHaveLength(1);
    expect(sentIds(h, 0).sort()).toEqual(["1", "2"]);
    expect(toolCallPart(h, "1")).toEqual([
      expect.objectContaining({ round: saved.round, rationale: "I will look." }),
    ]);
    expect(toolCallPart(h, "2")).toEqual([expect.objectContaining({ round: saved.round })]);
    // The next round is told apart from the saved one, though this app had sent none before it.
    const next = toolCallPart(h, "3");
    expect(next).toHaveLength(1);
    expect(next[0].round as number).toBeGreaterThan(saved.round);
    expect(h.deps.infer).toHaveBeenCalledTimes(2);
  });

  it("taken up after part of its round ran sends what ran first, and does not repeat the round's prose", async () => {
    const saved = await waitingRound(call("1", "video_ask"));
    const h = harness({ mode: "default" });
    const r = new ClientTurnRunner(h.deps);
    const ran: ToolResultItem = { call_id: "0", name: "get_timeline", result: { ok: true } };

    r.restoreWaiting({
      round: saved.round,
      calls: [{ ...saved.batch[0], rationale: "I will look." }],
      results: [ran],
    });
    await r.deny("not now", "1");

    expect(h.started).toEqual([]);
    expect(sentIds(h, 0)).toEqual(["0", "1"]);
    expect(vi.mocked(h.deps.infer).mock.calls[0][0].tool_results?.[1].result).toEqual({
      ok: false,
      error: "not now",
    });
    expect(toolCallPart(h, "1")).toEqual([
      { call_id: "1", name: "video_ask", args: {}, round: saved.round },
    ]);
  });
});
