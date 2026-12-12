// The context ring reads the server's account of each round (art-daddy/backlog#229), and the loop is the one place a
// round's result reaches the store. It must hand on each round's `context` with that round's own usage, before the
// round's end is told (the store saves the chat then), and nothing at all for a round refused before it ran.
import { describe, expect, it, vi } from "vitest";

import { agentEventContext } from "../api/agentEvents";
import { ClientTurnRunner, type LoopDeps } from "./loop";
import type { RoundResultDTO, Usage } from "./types";

/** The contract's example `context` block, as the server sends it. */
const SERVER_CONTEXT = {
  model: "gpt-6-luna",
  window: 272_000,
  reply_reserve: 32_768,
  input_tokens: 104_213,
  cached_tokens: 98_000,
  continued: 0,
};

const round = (over: Partial<RoundResultDTO>): RoundResultDTO => ({
  kind: "text",
  pending_calls: [],
  final_text: "done",
  error: "",
  finish_reason: "stop",
  usage: {},
  provider_snapshot: {},
  ...over,
});
const toolRound = (over: Partial<RoundResultDTO> = {}): RoundResultDTO =>
  round({
    kind: "tool_calls",
    final_text: "",
    pending_calls: [{ call_id: "c1", name: "get_timeline", arguments: {} }],
    ...over,
  });

/** A runner whose rounds follow a script. `told` is what reached the store's usage hook, and `log` every word the
 *  store heard, in order ("usage" for the hook, the event's name for the rest). */
function harness(script: Array<RoundResultDTO | Error>) {
  const told: Array<{ usage: Usage; context: unknown }> = [];
  const log: string[] = [];
  const remaining = [...script];
  const deps: LoopDeps = {
    eventContext: agentEventContext,
    infer: vi.fn(async () => {
      const next = remaining.shift();
      if (!next) throw new Error("the script ran out");
      if (next instanceof Error) throw next;
      return next;
    }),
    runTool: vi.fn(async () => ({ ok: true })),
    emit: (event) => {
      log.push(event);
    },
    mode: () => "autopilot",
    stopped: () => false,
    onUsage: (usage, context) => {
      told.push({ usage, context });
      log.push("usage");
    },
    session: () => ({}),
  };
  return { runner: new ClientTurnRunner(deps), told, log };
}

describe("a round's account of the window reaches the store", () => {
  it("with that round's own usage, round after round", async () => {
    const first = { ...SERVER_CONTEXT, input_tokens: 104_213 };
    const second = { ...SERVER_CONTEXT, input_tokens: 110_500, continued: 1 };
    const h = harness([
      toolRound({ usage: { input_tokens: 104_213, credits: 1.5 }, context: first }),
      round({ usage: { input_tokens: 110_500, credits: 0.75 }, context: second }),
    ]);
    await h.runner.start("make a reel");
    expect(h.told).toEqual([
      { usage: { input_tokens: 104_213, credits: 1.5 }, context: first },
      { usage: { input_tokens: 110_500, credits: 0.75 }, context: second },
    ]);
  });

  it("before the round's end is told, so the chat is saved with it", async () => {
    const h = harness([round({ usage: { credits: 1 }, context: SERVER_CONTEXT })]);
    await h.runner.start("hi");
    expect(h.log).toContain("turn_done");
    expect(h.log.indexOf("usage")).toBeGreaterThanOrEqual(0);
    expect(h.log.indexOf("usage")).toBeLessThan(h.log.indexOf("turn_done"));
  });

  it("from a round that failed too, before its error is shown", async () => {
    const h = harness([
      round({
        kind: "error",
        final_text: "",
        error: "This message is too long for this chat.",
        error_code: "context_too_long",
        usage: { credits: 0 },
        context: SERVER_CONTEXT,
      }),
    ]);
    await h.runner.start("hi");
    expect(h.told).toEqual([{ usage: { credits: 0 }, context: SERVER_CONTEXT }]);
    expect(h.log).toContain("error");
    expect(h.log.indexOf("usage")).toBeLessThan(h.log.indexOf("error"));
  });

  it("with an empty usage when the round carried none", async () => {
    const h = harness([round({ usage: undefined as unknown as Usage, context: SERVER_CONTEXT })]);
    await h.runner.start("hi");
    expect(h.told).toEqual([{ usage: {}, context: SERVER_CONTEXT }]);
  });
});

describe("a round with no account of the window", () => {
  it("hands on none, even right after a round that had one: what the last account was is the store's to keep", async () => {
    const h = harness([
      toolRound({ usage: { input_tokens: 5 }, context: SERVER_CONTEXT }),
      round({ usage: { input_tokens: 9 } }),
    ]);
    await h.runner.start("hi");
    expect(h.told).toHaveLength(2);
    expect(h.told[1].usage).toEqual({ input_tokens: 9 });
    expect(h.told[1].context).toBeUndefined();
  });

  it("refused before it ran (an HTTP error) tells the store nothing: nothing was read and nothing spent", async () => {
    const refused = Object.assign(new Error("credit limit reached"), { status: 402 });
    const h = harness([
      refused,
      round({ usage: { input_tokens: 9, credits: 0.5 }, context: SERVER_CONTEXT }),
    ]);
    await expect(h.runner.start("hi")).rejects.toThrow("credit limit reached");
    expect(h.told).toEqual([]);
    // The same round sent again, and answered: now it is told, once.
    await h.runner.retry();
    expect(h.told).toEqual([{ usage: { input_tokens: 9, credits: 0.5 }, context: SERVER_CONTEXT }]);
  });
});
