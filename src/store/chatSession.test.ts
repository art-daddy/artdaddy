import { describe, expect, it } from "vitest";

import { chatCredits, contextUse } from "../agent/contextWindow";
import { localSession, undoFlags } from "./chatSession";
import type { Turn } from "./chatTranscript";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

function turn(over: Partial<Turn> = {}): Turn {
  return { id: "t", userText: "", attachments: [], parts: [], status: "done", ...over };
}

describe("undoFlags", () => {
  it("can_undo when any turn is live; can_redo when the last is undone", () => {
    expect(undoFlags([])).toEqual({ can_undo: false, can_redo: false });
    expect(undoFlags([turn({ undone: false })])).toEqual({ can_undo: true, can_redo: false });
    expect(undoFlags([turn({ undone: true })])).toEqual({ can_undo: false, can_redo: true });
    expect(undoFlags([turn({ undone: false }), turn({ undone: true })])).toEqual({
      can_undo: true,
      can_redo: true,
    });
  });
});

describe("localSession", () => {
  it("defaults to zeros + the given mode, folding in undo flags", () => {
    const s = localSession([turn({ undone: false })], "default");
    expect(s.cost_usd).toBe(0);
    expect(s.approval_mode).toBe("default");
    expect(s.can_undo).toBe(true);
    expect(s.finished).toBe(true);
  });

  it("carries cost / tokens / approval_mode from the base", () => {
    const base = { cost_usd: 1.5, input_tokens: 10, approval_mode: "autopilot" } as Any;
    const s = localSession([], "default", base);
    expect(s.cost_usd).toBe(1.5);
    expect(s.input_tokens).toBe(10);
    expect(s.approval_mode).toBe("autopilot");
  });
});

// The context ring under the message box reads the window's account and the credits from the session
// (art-daddy/backlog#229): a reopened chat must read what it read when it was put away, and a damaged file must not
// put numbers on the ring that no server gave.
describe("localSession: the window's account and the credits a chat was saved with", () => {
  /** The contract's example `context` block, as the server sends it. */
  const SERVER_CONTEXT = {
    model: "gpt-6-luna",
    window: 272_000,
    reply_reserve: 32_768,
    input_tokens: 104_213,
    cached_tokens: 98_000,
    continued: 0,
  };
  const saved = (over: Record<string, unknown>): Any => ({
    cost_usd: 0.5,
    input_tokens: 104_213,
    context_tokens: 104_213,
    output_tokens: 900,
    reasoning_tokens: 0,
    approval_mode: "default",
    finished: true,
    pending: false,
    ...over,
  });

  it("keeps them, so a reopened chat's ring reads what it read before, and never a model", () => {
    const s = localSession([], "default", saved({ context: SERVER_CONTEXT, credits: 38.6 }));
    const { model, ...account } = SERVER_CONTEXT;
    expect(s.context).toEqual(account);
    expect(JSON.stringify(s)).not.toContain(model);
    expect(s.credits).toBe(38.6);
    expect(contextUse(s, "gpt-6-luna")).toMatchObject({ used: 104_213, pct: 38, estimated: false });
    expect(chatCredits(s)).toBe(38.6);
  });

  it("keeps a total that is not known as not known, and a total of nothing as nothing", () => {
    const unknown = localSession([], "default", saved({ cost_usd: 0, credits: null }));
    expect(unknown).toHaveProperty("credits", null);
    expect(chatCredits(unknown)).toBeNull();
    expect(chatCredits(localSession([], "default", saved({ cost_usd: 0, credits: 0 })))).toBe(0);
  });

  it("keeps the mark that the account is an estimate (a compaction's), so the ring still says about", () => {
    const context = { ...SERVER_CONTEXT, input_tokens: 47_000, estimated: true };
    const s = localSession([], "default", saved({ context }));
    expect(contextUse(s, "gpt-6-luna")).toMatchObject({ used: 47_000, estimated: true });
  });

  it.each([
    ["a window of nothing", { ...SERVER_CONTEXT, window: 0 }],
    ["tokens written as text", { ...SERVER_CONTEXT, input_tokens: "104213" }],
    ["no tokens", { window: 272_000 }],
    ["not an account", "272K"],
  ])("drops a damaged account (%s): the ring falls back to its estimate", (_what, context) => {
    const s = localSession([], "default", saved({ context, context_tokens: 9_000 }));
    expect(s).not.toHaveProperty("context");
    expect(contextUse(s, "gpt-6-luna")).toMatchObject({
      used: 9_000,
      window: 272_000,
      estimated: true,
    });
  });

  it.each([
    ["below nothing", -1],
    ["not a number", Number.NaN],
    ["endless", Number.POSITIVE_INFINITY],
    ["written as text", "5"],
    ["an object", { credits: 5 }],
  ])("drops credits that are not a count (%s)", (_what, credits) => {
    const s = localSession([], "default", saved({ credits }));
    expect(s).not.toHaveProperty("credits");
    expect(chatCredits(s)).toBeNull(); // the chat spent before: not known, never the damaged number
  });

  it("gives a chat saved before either was kept neither, so its credits read as not known once it had spent", () => {
    const old = localSession([], "default", saved({ cost_usd: 0.42 }));
    expect(old).not.toHaveProperty("context");
    expect(old).not.toHaveProperty("credits");
    expect(chatCredits(old)).toBeNull();
    expect(contextUse(old, "gpt-6-luna").estimated).toBe(true);
    const fresh = localSession([], "default");
    expect(fresh).not.toHaveProperty("context");
    expect(fresh).not.toHaveProperty("credits");
    expect(chatCredits(fresh)).toBe(0);
  });
});
