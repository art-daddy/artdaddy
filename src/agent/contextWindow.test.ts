// The numbers behind the context ring under the message box (art-daddy/backlog#229): how full the chat's window is,
// the room kept for the reply, and the credits the chat has used. Each round's account from the server is folded into
// the chat's running figures and read back for the ring. These hold the rules of the server contract and the owner's
// lines, on the block the server sends (the contract's own example) and on anything a server of another version or a
// damaged chat file could hold.
import fc from "fast-check";
import { describe, expect, it } from "vitest";

import type { SessionState } from "../api/types";
import { PICKER_MODELS } from "../store/chatControls";
import {
  AMBER_PCT,
  chatCredits,
  contextUse,
  estimatedWindow,
  foldRoundWindow,
  formatChatCredits,
  formatTokens,
  levelOf,
  readRoundContext,
  RED_PCT,
  type ContextLevel,
  type RoundContext,
} from "./contextWindow";
import type { Usage } from "./types";

/** The contract's example `context` block (section 1) as the app keeps it: everything but the model that ran it (the
 *  chat file holds no model). */
const KEPT_CONTEXT = {
  window: 272_000,
  reply_reserve: 32_768,
  input_tokens: 104_213,
  cached_tokens: 98_000,
  continued: 0,
};
/** The same block as the server sends it. */
const SERVER_CONTEXT = { model: "gpt-6-luna", ...KEPT_CONTEXT };

type Figures = Pick<SessionState, "context" | "credits" | "cost_usd"> &
  Partial<Pick<SessionState, "input_tokens">>;
/** A chat's running figures before a round; loosely typed, as a saved file may hold anything. */
const chat = (over: Record<string, unknown> = {}): Figures => ({ cost_usd: 0, ...over }) as Figures;
/** A session whose window holds `used` of `window` tokens, by the server's account. */
const holding = (used: number, window: number): Pick<SessionState, "context"> => ({
  context: { window, input_tokens: used, reply_reserve: Math.min(32_768, window) },
});
const RANK: Record<ContextLevel, number> = { ok: 0, amber: 1, red: 2 };

describe("estimatedWindow: the app's own guess, used only when no server has said", () => {
  it("guesses the owner's 272K for a GPT chat model, whatever its case", () => {
    for (const model of ["gpt-6-luna", "gpt-6.1-sol", "GPT-6-Luna", "gpt-5.2-chat"])
      expect(estimatedWindow(model), model).toBe(272_000);
  });

  it("guesses 1M for a Gemini model and the meter's old 200K for anything else, no model included", () => {
    expect(estimatedWindow("gemini-3-pro")).toBe(1_000_000);
    expect(estimatedWindow("Gemini-2.5-Flash")).toBe(1_000_000);
    for (const model of ["claude-x", "o4-mini", "", undefined, null])
      expect(estimatedWindow(model as string), String(model)).toBe(200_000);
  });

  it("guesses 272K for every GPT model the picker offers", () => {
    const gpt = PICKER_MODELS.filter((model) => /^gpt/i.test(model));
    expect(gpt.length).toBeGreaterThan(0);
    for (const model of gpt) expect(estimatedWindow(model), model).toBe(272_000);
  });
});

describe("readRoundContext: the server's account, read as outside data", () => {
  it("keeps the contract's example block whole, all but the model that ran it", () => {
    expect(readRoundContext(SERVER_CONTEXT)).toEqual(KEPT_CONTEXT);
  });

  it.each([
    ["no window", { ...SERVER_CONTEXT, window: undefined }],
    ["a window of nothing", { ...SERVER_CONTEXT, window: 0 }],
    ["a negative window", { ...SERVER_CONTEXT, window: -272_000 }],
    ["an endless window", { ...SERVER_CONTEXT, window: Number.POSITIVE_INFINITY }],
    ["a window that is not a number", { ...SERVER_CONTEXT, window: Number.NaN }],
    ["a window written as text", { ...SERVER_CONTEXT, window: "272000" }],
    ["no tokens read", { ...SERVER_CONTEXT, input_tokens: undefined }],
    ["negative tokens", { ...SERVER_CONTEXT, input_tokens: -1 }],
    ["endless tokens", { ...SERVER_CONTEXT, input_tokens: Number.POSITIVE_INFINITY }],
    ["tokens written as text", { ...SERVER_CONTEXT, input_tokens: "104213" }],
  ])("refuses an account with %s", (_what, raw) => {
    expect(readRoundContext(raw)).toBeNull();
  });

  it("refuses what is not an account at all", () => {
    // A list holding a whole account included: the account is not the list.
    for (const raw of [null, undefined, 0, 272_000, "context", true, [], [SERVER_CONTEXT]])
      expect(readRoundContext(raw), JSON.stringify(raw)).toBeNull();
  });

  it("keeps the room for the reply inside the window, and assumes the 32K when the server did not say", () => {
    const reserve = (over: Record<string, unknown>) =>
      readRoundContext({ window: 272_000, input_tokens: 5, ...over })?.reply_reserve;
    expect(reserve({ reply_reserve: 16_384 })).toBe(16_384); // a retired chat model's own reserve
    expect(reserve({})).toBe(32_768);
    expect(reserve({ reply_reserve: -1 })).toBe(32_768);
    expect(reserve({ reply_reserve: "16384" })).toBe(32_768);
    expect(reserve({ window: 10_000, reply_reserve: 32_768 })).toBe(10_000);
    expect(reserve({ window: 20_000 })).toBe(20_000);
  });

  it("keeps only the fields it knows, each only when it is the kind it should be", () => {
    const read = readRoundContext({
      ...SERVER_CONTEXT,
      model: "",
      cached_tokens: -5,
      continued: "2",
      estimated: "true",
      prompt: "make a reel of the birthday",
      vendor: { id: "resp_1" },
    });
    expect(read).toEqual({ window: 272_000, reply_reserve: 32_768, input_tokens: 104_213 });
  });

  it("never keeps the model that ran the round: a chat file holds no model", () => {
    for (const model of ["gpt-6.2-sol", "m".repeat(300), 42, ""]) {
      const read = readRoundContext({ ...SERVER_CONTEXT, model });
      expect(read, String(model)).not.toBeNull();
      expect(read, String(model)).not.toHaveProperty("model");
      expect(JSON.stringify(read)).not.toContain("gpt-");
    }
  });

  it("keeps the app's own mark that the figure is an estimate, and only a true one", () => {
    expect(readRoundContext({ ...SERVER_CONTEXT, estimated: true })?.estimated).toBe(true);
    for (const mark of [false, "true", 1, null]) {
      const read = readRoundContext({ ...SERVER_CONTEXT, estimated: mark });
      expect(read).not.toBeNull();
      expect(read, String(mark)).not.toHaveProperty("estimated");
    }
  });

  it("answers null or an account the ring can use, whatever it is given", () => {
    const loose = fc.oneof(
      fc.double(),
      fc.integer({ min: -1_000_000, max: 3_000_000 }),
      fc.string(),
      fc.constantFrom(undefined, null, true),
    );
    const shaped = fc.record(
      {
        model: fc.oneof(fc.string(), fc.integer()),
        window: loose,
        reply_reserve: loose,
        input_tokens: loose,
        cached_tokens: loose,
        continued: loose,
        estimated: fc.oneof(fc.boolean(), fc.constant("true")),
      },
      { requiredKeys: [] },
    );
    fc.assert(
      fc.property(fc.oneof(shaped, fc.anything()), (raw) => {
        const read = readRoundContext(raw);
        if (read === null) return;
        expect(Number.isFinite(read.window) && read.window > 0).toBe(true);
        expect(Number.isFinite(read.input_tokens) && read.input_tokens >= 0).toBe(true);
        expect(read.reply_reserve >= 0 && read.reply_reserve <= read.window).toBe(true);
        for (const n of [read.cached_tokens, read.continued])
          if (n !== undefined) expect(Number.isFinite(n) && n >= 0).toBe(true);
        expect(read).not.toHaveProperty("model");
        if (read.estimated !== undefined) expect(read.estimated).toBe(true);
      }),
      { numRuns: 500 },
    );
  });
});

describe("foldRoundWindow: the window's account after a round", () => {
  const earlier: RoundContext = {
    window: 272_000,
    reply_reserve: 32_768,
    input_tokens: 90_000,
  };

  it("takes a round's account whole, replacing the last one", () => {
    const after = foldRoundWindow(
      chat({ context: earlier }),
      { input_tokens: 104_213 },
      SERVER_CONTEXT,
    );
    expect(after.context).toEqual(KEPT_CONTEXT);
  });

  it.each([
    ["refused at the door, billed nothing", { credits: 0 }],
    ["stopped before any answer", {}],
    ["a bill that is not known", { output_tokens: 0 }],
    ["a round that read nothing", { input_tokens: 0, output_tokens: 0, credits: 0 }],
  ])("keeps the last account when a round read nothing and brings none: %s", (_what, usage) => {
    for (const raw of [undefined, null])
      expect(foldRoundWindow(chat({ context: earlier }), usage as Usage, raw).context).toEqual(
        earlier,
      );
  });

  it("drops the last account when a round read input and gave none (an older server): the ring goes back to its estimate", () => {
    const after = foldRoundWindow(
      chat({ context: earlier }),
      { input_tokens: 150_000, cost_usd: 0.02 },
      undefined,
    );
    expect(after.context).toBeUndefined();
    expect(contextUse({ ...after, context_tokens: 150_000 }, "gpt-6-luna")).toMatchObject({
      used: 150_000,
      window: 272_000,
      pct: 55,
      estimated: true,
    });
  });

  it("treats a damaged account as none", () => {
    const damaged = { window: 0, input_tokens: "lots" };
    expect(foldRoundWindow(chat({ context: earlier }), {}, damaged).context).toEqual(earlier);
    expect(
      foldRoundWindow(chat({ context: earlier }), { input_tokens: 5_000 }, damaged).context,
    ).toBeUndefined();
  });

  interface Given {
    raw: unknown;
    account: { window: number; input_tokens: number } | null;
  }
  const account: fc.Arbitrary<Given> = fc
    .record({
      window: fc.integer({ min: 1, max: 2_000_000 }),
      input_tokens: fc.nat({ max: 3_000_000 }),
      reply_reserve: fc.nat({ max: 40_000 }),
    })
    .map((a) => ({ raw: a, account: a }));
  const noAccount: fc.Arbitrary<Given> = fc
    .constantFrom<unknown>(
      undefined,
      null,
      "context",
      [],
      { window: 0, input_tokens: 5 },
      { window: 1_000, input_tokens: "5" },
    )
    .map((raw) => ({ raw, account: null }));

  it("after any round shows that round's account, or none once input was read without one, or the last one", () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            given: fc.oneof(account, noAccount),
            input: fc.constantFrom(undefined, 0, 1, 150_000),
          }),
          { maxLength: 12 },
        ),
        (rounds) => {
          let s = chat();
          for (const { given, input } of rounds) {
            const before = s.context;
            const usage: Usage = input === undefined ? {} : { input_tokens: input };
            s = { ...s, ...foldRoundWindow(s, usage, given.raw) };
            if (given.account) {
              expect(s.context?.window).toBe(given.account.window);
              expect(s.context?.input_tokens).toBe(given.account.input_tokens);
            } else if (input) {
              expect(s.context).toBeUndefined();
            } else {
              expect(s.context).toEqual(before);
            }
          }
        },
      ),
      { numRuns: 400 },
    );
  });
});

describe("foldRoundWindow: the credits a chat has used", () => {
  it("adds each round's count to a known total", () => {
    expect(foldRoundWindow(chat({ credits: 38.5 }), { credits: 2.25 }, undefined).credits).toBe(
      40.75,
    );
  });

  it("adds a round that billed nothing as nothing, and keeps the total known", () => {
    expect(foldRoundWindow(chat({ credits: 3 }), { credits: 0 }, undefined).credits).toBe(3);
    expect(foldRoundWindow(chat(), { credits: 0 }, undefined).credits).toBe(0);
  });

  it.each<unknown>([undefined, null, -1, Number.NaN, Number.POSITIVE_INFINITY, "2"])(
    "makes the total unknown when a round's charge is not known (%s)",
    (credits) => {
      const usage = (credits === undefined ? {} : { credits }) as Usage;
      expect(foldRoundWindow(chat({ credits: 5 }), usage, SERVER_CONTEXT).credits).toBeNull();
    },
  );

  it("keeps an unknown total unknown: a later count cannot make it whole again", () => {
    expect(
      foldRoundWindow(chat({ credits: null }), { credits: 2 }, SERVER_CONTEXT).credits,
    ).toBeNull();
  });

  it("takes the first count as the chat's total only when the chat had spent nothing before that round", () => {
    expect(foldRoundWindow(chat({ cost_usd: 0 }), { credits: 1.5 }, undefined).credits).toBe(1.5);
    expect(foldRoundWindow({} as Figures, { credits: 1.5 }, undefined).credits).toBe(1.5);
    // What this round itself cost is not spending before it.
    expect(
      foldRoundWindow(chat({ cost_usd: 0 }), { cost_usd: 0.012, credits: 1.25 }, undefined).credits,
    ).toBe(1.25);
    // Spent before any count came: the chat's total is not known.
    expect(
      foldRoundWindow(chat({ cost_usd: 0.03 }), { credits: 1.5 }, undefined).credits,
    ).toBeNull();
    // Or used a model before any count came, at no cost the app was told of: not known either.
    expect(
      foldRoundWindow(chat({ cost_usd: 0, input_tokens: 40_000 }), { credits: 1.5 }, undefined)
        .credits,
    ).toBeNull();
  });

  interface Billed {
    known: boolean;
    credits: number;
    usage: Usage;
  }
  const counted: fc.Arbitrary<Billed> = fc
    .integer({ min: 0, max: 100_000 })
    .map((n) => ({ known: true, credits: n / 100, usage: { credits: n / 100 } }));
  const notCounted: fc.Arbitrary<Billed> = fc
    .constantFrom<unknown>(undefined, null, -1, Number.NaN, Number.POSITIVE_INFINITY, "2")
    .map((c) => ({
      known: false,
      credits: 0,
      usage: (c === undefined ? {} : { credits: c }) as Usage,
    }));

  it("keeps the total the sum of every count until a round's charge is not known, and unknown from then on", () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.oneof({ arbitrary: counted, weight: 3 }, { arbitrary: notCounted, weight: 1 }),
          { maxLength: 15 },
        ),
        (rounds) => {
          let s = chat();
          let sum = 0;
          let lost = false;
          for (const r of rounds) {
            s = { ...s, ...foldRoundWindow(s, r.usage, undefined) };
            lost ||= !r.known;
            sum += r.credits;
            if (lost) expect(s.credits).toBeNull();
            else expect(s.credits).toBeCloseTo(sum, 6);
          }
        },
      ),
      { numRuns: 300 },
    );
  });

  it("never gives a total to a chat that had spent before any count came", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 1_000_000 }).map((n) => n / 10_000),
        fc.array(counted, { minLength: 1, maxLength: 10 }),
        (cost, rounds) => {
          let s = chat({ cost_usd: cost });
          for (const r of rounds) {
            s = { ...s, ...foldRoundWindow(s, r.usage, undefined) };
            expect(s.credits).toBeNull();
          }
        },
      ),
      { numRuns: 200 },
    );
  });
});

describe("the ring's percent and colour", () => {
  it("turns amber at 75 and red at 90 percent of the whole window, the owner's lines", () => {
    expect([AMBER_PCT, RED_PCT]).toEqual([75, 90]);
    expect([0, 74, 75, 89, 90, 100].map((pct) => levelOf(pct))).toEqual([
      "ok",
      "ok",
      "amber",
      "amber",
      "red",
      "red",
    ]);
  });

  it.each([
    [74, "ok"],
    [75, "amber"],
    [89, "amber"],
    [90, "red"],
    [100, "red"],
  ])("reads %i tokens of a 100-token window as that many percent, %s", (used, level) => {
    expect(contextUse(holding(used, 100), "gpt-6-luna")).toMatchObject({ pct: used, level });
  });

  it("reads the lines exactly in the GPT window of 272K", () => {
    const at = (used: number) => contextUse(holding(used, 272_000), "gpt-6-luna");
    expect(at(203_999)).toMatchObject({ pct: 74, level: "ok" });
    expect(at(204_000)).toMatchObject({ pct: 75, level: "amber" });
    expect(at(244_799)).toMatchObject({ pct: 89, level: "amber" });
    expect(at(244_800)).toMatchObject({ pct: 90, level: "red" });
  });

  it("reads a share that is exactly a whole percent as that percent, never one under", () => {
    // Shares whose percent comes out a hair under the whole number in floating point when divided first.
    for (const used of [29, 57, 58])
      expect(contextUse(holding(used, 100), "gpt-6-luna").pct, String(used)).toBe(used);
  });

  it("changes colour at the first token that reaches 75 or 90 percent, in any window, and not one token before", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 100_000_000 }),
        fc.constantFrom([75, "amber"] as const, [90, "red"] as const),
        (window, [line, level]) => {
          // The fewest whole tokens that are `line` percent of the window, in exact arithmetic.
          const first = Number((BigInt(line) * BigInt(window) + 99n) / 100n);
          const reached = contextUse(holding(first, window), "gpt-6-luna");
          const short = contextUse(holding(first - 1, window), "gpt-6-luna");
          expect(reached.pct).toBeGreaterThanOrEqual(line);
          expect(RANK[reached.level]).toBeGreaterThanOrEqual(RANK[level]);
          expect(short.pct).toBeLessThan(line);
          expect(RANK[short.level]).toBeLessThan(RANK[level]);
        },
      ),
      { numRuns: 1000 },
    );
  });

  it("never reads fuller for fewer tokens in the same window", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 2_000_000 }),
        fc.nat({ max: 3_000_000 }),
        fc.nat({ max: 3_000_000 }),
        (window, a, b) => {
          const x = contextUse(holding(Math.min(a, b), window), "gpt-6-luna");
          const y = contextUse(holding(Math.max(a, b), window), "gpt-6-luna");
          expect(x.pct).toBeLessThanOrEqual(y.pct);
          expect(RANK[x.level]).toBeLessThanOrEqual(RANK[y.level]);
        },
      ),
      { numRuns: 500 },
    );
  });
});

describe("contextUse: what the ring shows", () => {
  it("shows the server's account: 104K of 272K, 38 percent, the 32K kept for the reply, not an estimate", () => {
    expect(contextUse({ context: SERVER_CONTEXT }, "gpt-6-luna")).toEqual({
      used: 104_213,
      window: 272_000,
      reserve: 32_768,
      pct: 38,
      level: "ok",
      estimated: false,
    });
  });

  it("shows the server's account whatever model it names or the picker is on", () => {
    // A retired id is served by its successor: the picker says Sol, the account says what ran.
    const sol = { ...SERVER_CONTEXT, model: "gpt-6.2-sol", input_tokens: 244_800 };
    expect(contextUse({ context: sol }, "gpt-6.1-sol")).toMatchObject({
      used: 244_800,
      window: 272_000,
      pct: 90,
      level: "red",
      estimated: false,
    });
    // A model whose window is not the app's guess: the server's window is the one shown.
    const retired = {
      model: "gpt-5.2-chat",
      window: 128_000,
      reply_reserve: 16_384,
      input_tokens: 96_000,
    };
    expect(contextUse({ context: retired }, "gpt-6-luna")).toMatchObject({
      window: 128_000,
      reserve: 16_384,
      pct: 75,
      level: "amber",
      estimated: false,
    });
    expect(contextUse({ context: SERVER_CONTEXT }, "gemini-3-pro")).toMatchObject({
      window: 272_000,
      pct: 38,
    });
  });

  it("says about when it has only the app's own estimate: the last input over the model's guessed window", () => {
    expect(contextUse({ context_tokens: 150_000 }, "gpt-6-luna")).toEqual({
      used: 150_000,
      window: 272_000,
      reserve: 32_768,
      pct: 55,
      level: "ok",
      estimated: true,
    });
    expect(contextUse({ context_tokens: 150_000 }, "gemini-3-pro")).toMatchObject({
      window: 1_000_000,
      pct: 15,
      estimated: true,
    });
  });

  it("shows an empty window, not an estimate, for a chat that has read nothing yet", () => {
    for (const session of [null, undefined, {}, { context_tokens: 0 }])
      expect(contextUse(session, "gpt-6-luna")).toEqual({
        used: 0,
        window: 272_000,
        reserve: 32_768,
        pct: 0,
        level: "ok",
        estimated: false,
      });
  });

  it("says about after a compaction, through a round that brings no account, until the next count", () => {
    const compacted = {
      context: { ...SERVER_CONTEXT, input_tokens: 47_000, estimated: true as const },
    };
    expect(contextUse(compacted, "gpt-6-luna")).toMatchObject({
      used: 47_000,
      pct: 17,
      estimated: true,
    });
    const refused = {
      ...compacted,
      ...foldRoundWindow(chat(compacted), { credits: 0 }, undefined),
    };
    expect(contextUse(refused, "gpt-6-luna").estimated).toBe(true);
    const counted = {
      ...refused,
      ...foldRoundWindow(
        chat(refused),
        { input_tokens: 52_000 },
        { ...SERVER_CONTEXT, input_tokens: 52_000 },
      ),
    };
    expect(contextUse(counted, "gpt-6-luna")).toMatchObject({ used: 52_000, estimated: false });
  });

  it("never reads over 100 percent, even when the window holds more than it can", () => {
    expect(contextUse(holding(300_000, 272_000), "gpt-6-luna")).toMatchObject({
      used: 300_000,
      pct: 100,
      level: "red",
    });
  });

  it("falls back to the estimate when the kept account is damaged", () => {
    const damaged = { window: 0, input_tokens: 5 } as unknown as RoundContext;
    expect(contextUse({ context: damaged, context_tokens: 9_000 }, "gpt-6-luna")).toMatchObject({
      used: 9_000,
      window: 272_000,
      estimated: true,
    });
  });

  it("always answers numbers the ring can draw, whatever the session holds", () => {
    fc.assert(
      fc.property(
        fc.anything(),
        fc.anything(),
        fc.anything(),
        fc.oneof(fc.string(), fc.constantFrom(...PICKER_MODELS)),
        (session, context, tokens, model) => {
          for (const s of [session, { context, context_tokens: tokens }]) {
            const use = contextUse(s as never, model);
            expect(Number.isInteger(use.pct) && use.pct >= 0 && use.pct <= 100).toBe(true);
            expect(Number.isFinite(use.used) && use.used >= 0).toBe(true);
            expect(Number.isFinite(use.window) && use.window > 0).toBe(true);
            expect(use.reserve >= 0 && use.reserve <= use.window).toBe(true);
            expect(use.level).toBe(levelOf(use.pct));
            expect(typeof use.estimated).toBe("boolean");
          }
        },
      ),
      { numRuns: 400 },
    );
  });
});

describe("formatTokens: tokens as the ring writes them", () => {
  it.each([
    [32_768, "32K"],
    [104_213, "104K"],
    [128_000, "128K"],
    [272_000, "272K"],
    [999, "999"],
    [1_000, "1K"],
    [999_999, "999K"],
    [1_000_000, "1M"],
    [1_099_999, "1M"],
    [1_100_000, "1.1M"],
    [1_500_000, "1.5M"],
    [100_000_000, "100M"],
  ])("writes %i as %s", (n, text) => {
    expect(formatTokens(n)).toBe(text);
  });

  it.each([0, -5, 0.9, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])(
    "writes %s as 0",
    (n) => {
      expect(formatTokens(n)).toBe("0");
    },
  );

  it("never writes more tokens than there are, and is under by less than one step of what it writes", () => {
    const back = (text: string): number =>
      text.endsWith("M")
        ? Math.round(Number(text.slice(0, -1)) * 10) * 100_000
        : text.endsWith("K")
          ? Number(text.slice(0, -1)) * 1_000
          : Number(text);
    fc.assert(
      fc.property(fc.oneof(fc.nat(), fc.double({ min: 0, max: 1e10, noNaN: true })), (n) => {
        const text = formatTokens(n);
        expect(text).toMatch(/^\d+(\.\d)?[KM]?$/);
        const shown = back(text);
        expect(shown).toBeLessThanOrEqual(n);
        expect(n - shown).toBeLessThan(n >= 1_000_000 ? 100_000 : n >= 1_000 ? 1_000 : 1);
      }),
      { numRuns: 1000 },
    );
  });
});

describe("chatCredits: the credits a chat has used", () => {
  it("is the chat's total when it is known, 0 included", () => {
    expect(chatCredits({ credits: 38.6, cost_usd: 0.4 })).toBe(38.6);
    expect(chatCredits({ credits: 0, cost_usd: 0 })).toBe(0);
  });

  it("is not known once the total is not known, even for a chat that cost nothing in dollars", () => {
    expect(chatCredits({ credits: null, cost_usd: 0 })).toBeNull();
  });

  it("is 0 for a chat that has spent nothing, and not known for one that spent before credits were counted", () => {
    expect(chatCredits(null)).toBe(0);
    expect(chatCredits(undefined)).toBe(0);
    expect(chatCredits({ cost_usd: 0 })).toBe(0);
    expect(chatCredits({ cost_usd: 0.42 })).toBeNull();
  });

  it("never shows a total that is not a count", () => {
    for (const credits of [-1, Number.NaN, Number.POSITIVE_INFINITY, "5"])
      for (const cost_usd of [0, 0.42]) {
        const shown = chatCredits({ credits, cost_usd } as never);
        expect(shown === null || shown === 0, `${String(credits)} at ${cost_usd}`).toBe(true);
      }
  });
});

describe("formatChatCredits: credits as the details write them", () => {
  it.each([
    [38.6, "38.6"],
    [12.34, "12.3"],
    [2.35, "2.35"],
    [9.999, "10"],
    [0.01, "0.01"],
    [0.004, "<0.01"],
    [0, "0"],
  ])("writes %s as %s", (credits, text) => {
    expect(formatChatCredits(credits)).toBe(text);
  });

  it.each([Number.NaN, -1, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])(
    "writes %s as 0",
    (credits) => {
      expect(formatChatCredits(credits)).toBe("0");
    },
  );

  it("never writes a chat that spent something as 0, nor anything but a short number", () => {
    fc.assert(
      fc.property(fc.double({ min: -1e9, max: 1e9 }), (credits) => {
        const text = formatChatCredits(credits);
        expect(text).toMatch(/^(0|<0\.01|\d+(\.\d{1,2})?)$/);
        if (credits > 0) expect(text).not.toBe("0");
      }),
      { numRuns: 500 },
    );
  });
});
