// The "Too long for this chat" refusal is the round's own error frame, whether the server sent it or the app made it
// before sending anything (compactor.ts tooLongRound). The runner hands the store its two sizes and whether a compaction
// can help, adds nothing to an error round that carries none of them, and keeps the round so "Compact and retry" sends
// it again exactly as it was.
import { describe, expect, it, vi } from "vitest";

import { agentEventContext } from "../api/agentEvents";
import { CONTEXT_TOO_LONG, type WindowReading } from "./compaction";
import { tooLongRound } from "./compactor";
import { ClientTurnRunner, type LoopDeps } from "./loop";
import type { RoundInput, RoundResultDTO } from "./types";

const TOO_LONG =
  "Your message and the chat come to 291K tokens; GPT-6 Luna holds 272K. It wasn't sent.";

function round(kind: RoundResultDTO["kind"]): RoundResultDTO {
  return {
    kind,
    pending_calls: [],
    final_text: "",
    error: "",
    finish_reason: "",
    usage: {},
    provider_snapshot: {},
  };
}

/** An error round with whatever else its frame carried. */
function errorRound(fields: Record<string, unknown>): RoundResultDTO {
  return Object.assign(round("error"), { error: TOO_LONG }, fields);
}

/** The refusal of a request too long for the window, with its two sizes. */
const refusal = (compactable: unknown = true): RoundResultDTO =>
  errorRound({
    error_code: CONTEXT_TOO_LONG,
    input_tokens: 291_000,
    window: 272_000,
    compactable,
  });

const reply = (text = "Captions added."): RoundResultDTO => ({
  ...round("text"),
  final_text: text,
});

const toolRound = (): RoundResultDTO => ({
  ...round("tool_calls"),
  pending_calls: [{ call_id: "c1", name: "get_timeline", arguments: {} }],
});

/** A runner whose model rounds follow a script, recording what each was sent. */
function harness(script: RoundResultDTO[]) {
  const sent: RoundInput[] = [];
  const events: { event: string; data: Record<string, unknown> }[] = [];
  const remaining = [...script];
  const onUsage = vi.fn();
  const runTool = vi.fn(async () => ({ ok: true, clips: 3 }));
  const deps: LoopDeps = {
    eventContext: agentEventContext,
    infer: vi.fn(async (input: RoundInput) => {
      sent.push(structuredClone(input));
      const next = remaining.shift();
      if (!next) throw new Error("the script ran out");
      return next;
    }),
    runTool,
    emit: (event, data) => void events.push({ event, data }),
    mode: () => "default",
    stopped: () => false,
    onUsage,
    session: () => ({ cost_usd: 0 }),
  };
  return {
    runner: new ClientTurnRunner(deps),
    sent,
    onUsage,
    runTool,
    errors: () => events.filter((e) => e.event === "error").map((e) => e.data),
    ended: () =>
      events.filter((e) => e.event === "turn_done" || e.event === "error").map((e) => e.event),
  };
}

describe("an error round that refuses a request too long for the window", () => {
  it("hands the store both sizes and whether a compaction can help", async () => {
    const h = harness([Object.assign(refusal(), { request_id: "3f9c1a2b7d4e5f60" })]);
    await h.runner.start("Add captions.");
    expect(h.errors()).toStrictEqual([
      {
        error: TOO_LONG,
        error_code: CONTEXT_TOO_LONG,
        request_id: "3f9c1a2b7d4e5f60",
        input_tokens: 291_000,
        window: 272_000,
        compactable: true,
      },
    ]);
  });

  it("says so when a compaction cannot help", async () => {
    const h = harness([refusal(false)]);
    await h.runner.start("Add captions.");
    expect(h.errors()[0]).toHaveProperty("compactable", false);
  });

  it("hands on each of them alone, a size of 0 included", async () => {
    const h = harness([errorRound({ input_tokens: 0 }), errorRound({ window: 272_000 })]);
    await h.runner.start("Add captions.");
    await h.runner.retry();
    expect(h.errors()).toStrictEqual([
      { error: TOO_LONG, input_tokens: 0 },
      { error: TOO_LONG, window: 272_000 },
    ]);
  });

  it.each<[string, Record<string, unknown>]>([
    ["sizes that are not finite", { input_tokens: Infinity, window: NaN }],
    ["sizes below every number", { input_tokens: -Infinity, window: Number.NaN }],
    ["sizes written as words", { input_tokens: "291000", window: "272000" }],
    ["sizes that are missing", { input_tokens: null, window: undefined }],
    ["sizes that are lists or objects", { input_tokens: [291_000], window: { tokens: 272_000 } }],
    ["a compactable written as a word", { compactable: "true" }],
    ["a compactable written as a number", { compactable: 1 }],
    ["a compactable that is missing", { compactable: null }],
  ])("hands on only finite sizes and a yes-or-no compactable, not %s", async (_what, fields) => {
    const h = harness([errorRound({ error_code: CONTEXT_TOO_LONG, ...fields })]);
    await h.runner.start("Add captions.");
    expect(h.errors()).toStrictEqual([{ error: TOO_LONG, error_code: CONTEXT_TOO_LONG }]);
  });

  it("adds nothing to an error round that carries none of them", async () => {
    const typed = harness([
      errorRound({
        error: "The AI provider had a problem and did not finish.",
        error_code: "provider_unavailable",
        request_id: "rid",
      }),
    ]);
    await typed.runner.start("hi");
    expect(typed.errors()).toStrictEqual([
      {
        error: "The AI provider had a problem and did not finish.",
        error_code: "provider_unavailable",
        request_id: "rid",
      },
    ]);

    const bare = harness([errorRound({ error: "boom" })]);
    await bare.runner.start("hi");
    expect(bare.errors()).toStrictEqual([{ error: "boom" }]);
  });

  it("carries the app's own refusal, made before anything was sent, to the store whole, and bills nothing", async () => {
    const reading: WindowReading = {
      model: "gpt-6-luna",
      window: 272_000,
      reply_reserve: 32_768,
      input_tokens: 250_000,
    };
    const h = harness([tooLongRound(291_000, reading, true)]);
    await h.runner.start("Add captions.");
    const [error] = h.errors();
    expect(error).toMatchObject({
      error_code: CONTEXT_TOO_LONG,
      input_tokens: 291_000,
      window: 272_000,
      compactable: true,
      // Its figure is the app's own measure, and it cost nothing: nothing was sent.
      by_app: true,
      credits: 0,
    });
    expect(error).not.toHaveProperty("ran");
    expect(error.error).toMatch(/291K/);
    expect(error.error).toMatch(/272K/);
    expect(error.error).toMatch(/wasn't sent/);
    // Known to have cost nothing, so the chat's total of credits stays known (an absent charge would make it unknown).
    expect(h.onUsage).toHaveBeenCalledWith({ credits: 0 }, undefined);
    expect(h.ended()).toEqual(["error"]);
  });
});

// After the server's round 2 (art-daddy/Akaru#50) a refusal can come after a model call of the round ran: the reply was cut
// at the reply reserve and the request that would continue it is over the window. That call was charged. The store must be
// told so, with what the round booked, or its card says "It wasn't sent" of an answer that was written and paid for.
describe("what the refusal cost", () => {
  const ranContext = {
    window: 272_000,
    reply_reserve: 32_768,
    input_tokens: 231_000,
    continued: 1,
  };
  const tooLong = (fields: Record<string, unknown>) =>
    errorRound({ error_code: CONTEXT_TOO_LONG, input_tokens: 290_000, window: 272_000, ...fields });

  it("hands on the credits the round booked, and that a model call of it ran", async () => {
    const h = harness([
      tooLong({ usage: { input_tokens: 231_000, credits: 2.35 }, context: ranContext }),
    ]);
    await h.runner.start("Plan the teaser.");
    expect(h.errors()).toStrictEqual([
      {
        error: TOO_LONG,
        error_code: CONTEXT_TOO_LONG,
        input_tokens: 290_000,
        window: 272_000,
        credits: 2.35,
        ran: true,
      },
    ]);
  });

  it.each<[string, Record<string, unknown>, Record<string, unknown>]>([
    [
      "the window's account alone (the charge not known)",
      { usage: {}, context: ranContext },
      { ran: true },
    ],
    ["a charge alone", { usage: { credits: 0.4 } }, { credits: 0.4, ran: true }],
    [
      "the server's refusal before any call: nothing, and no account",
      { usage: { credits: 0 } },
      { credits: 0 },
    ],
    ["a charge that does not read", { usage: { credits: "2.35" } }, {}],
    ["a charge below nothing", { usage: { credits: -1 } }, {}],
    ["an account that does not read", { usage: {}, context: { window: "big" } }, {}],
  ])("reads it from %s", async (_what, fields, said) => {
    const h = harness([tooLong(fields)]);
    await h.runner.start("Plan the teaser.");
    expect(h.errors()).toStrictEqual([
      {
        error: TOO_LONG,
        error_code: CONTEXT_TOO_LONG,
        input_tokens: 290_000,
        window: 272_000,
        ...said,
      },
    ]);
  });

  it("adds neither to another error round, whatever it booked", async () => {
    const h = harness([
      errorRound({
        error: "The AI provider had a problem and did not finish.",
        error_code: "provider_timeout",
        usage: { credits: 3 },
        context: ranContext,
      }),
    ]);
    await h.runner.start("hi");
    expect(h.errors()).toStrictEqual([
      {
        error: "The AI provider had a problem and did not finish.",
        error_code: "provider_timeout",
      },
    ]);
  });
});

describe("after the refusal", () => {
  it("keeps the round, so Compact and retry sends it again exactly as it was", async () => {
    const h = harness([refusal(), reply()]);
    await h.runner.start("Add captions in the style of the brief.");
    expect(h.ended()).toEqual(["error"]);
    expect(h.runner.canRetry).toBe(true);

    await h.runner.retry();

    expect(h.sent).toHaveLength(2);
    expect(h.sent[1]).toEqual(h.sent[0]);
    expect(h.sent[1]).toEqual({ user_text: "Add captions in the style of the brief." });
    expect(h.ended()).toEqual(["error", "turn_done"]);
    expect(h.runner.canRetry).toBe(false);
  });

  it("keeps a later round's tool outputs for the retry, and runs no tool twice", async () => {
    const h = harness([toolRound(), refusal(), reply()]);
    await h.runner.start("Look at the timeline, then add captions.");
    expect(h.runner.canRetry).toBe(true);
    const refused = h.sent[1];
    expect(refused.tool_results?.map((r) => r.call_id)).toEqual(["c1"]);

    await h.runner.retry();

    expect(h.sent[2]).toEqual(refused);
    expect(h.runTool).toHaveBeenCalledTimes(1);
    expect(h.ended()).toEqual(["error", "turn_done"]);
  });

  it("keeps the round also when a compaction cannot help (the person may still send it again)", async () => {
    const h = harness([
      tooLongRound(
        291_000,
        {
          model: "gpt-6-luna",
          window: 272_000,
          reply_reserve: 32_768,
          input_tokens: 0,
        },
        false,
      ),
    ]);
    await h.runner.start("Add captions.");
    expect(h.runner.canRetry).toBe(true);
  });
});
