// The context-window case (art-daddy/backlog#229), offline: the real harness, agent loop, tools, oracle and the app's
// compaction gate, with the model's rounds scripted and the server's summary stood in (compactStandIn.ts). No network
// and no model is reached (fetch is a spy that throws).
//
// It holds what the reference replay (scenarios.reference.test.ts) does not:
//   - the chat before the request passes 80% of the window by the app's own estimate, and no read in it is one the
//     app's free step would clear, so only a summary can make room;
//   - the gate compacts it once, before the request's first round; the summary call carries the person's messages as
//     they typed them, and the request after it opens with the summary, which quotes the rule word for word (a quote
//     the stand-in copies from what the app sent: no model remembered it);
//   - a plausible wrong run fails for the reason the person would give, and the other right ways pass;
//   - a summary call that names no cost, or that fails, ends the run before any round is sent;
//   - every other case is still sent in the chained form, and a case with a prior chat is in-app only.
import { promises as fsp } from "node:fs";
import path from "node:path";

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { COMPACT_AT, clearableReads } from "../agent/compaction";
import { historyEstimate } from "../agent/compactor";
import { RoundHttpError } from "../agent/failureCopy";
import { PAID_TOOLS } from "../agent/loop";
import type { RoundResultDTO } from "../agent/types";
import { DEFAULT_MODEL } from "../store/chatControls";
import type { Turn } from "../store/chatTranscript";
import { STAND_IN_COST_USD, compactStandIn } from "./compactStandIn";
import { EVAL_CHAT_WINDOW, driveScenario, priorTurns, type CompactRequest } from "./harness";
import { Budget } from "./pricing";
import {
  OFFLINE_SERVER,
  SCRIPTED_USAGE,
  driveScripted,
  scripted,
  type ReferenceStep,
} from "./reference";
import { ALL_SCENARIOS } from "./scenarios";
import {
  BRAND_TEXT_COLOUR,
  CONTEXT_WINDOW_SCENARIOS,
  RULE_MESSAGE,
  tastingChat,
} from "./scenarios/context_window";
import { call, say } from "./scenarios/steps";
import type { Scenario, ScenarioResult } from "./types";

const WORK = path.resolve("reports", "eval", `context-window-${process.pid}`);

let fetchSpy: ReturnType<typeof vi.fn>;
beforeEach(() => {
  fetchSpy = vi.fn(async () => {
    throw new Error("network blocked in the context-window eval test");
  });
  vi.stubGlobal("fetch", fetchSpy);
});
afterEach(() => {
  expect(fetchSpy, "a scripted run reached the network").not.toHaveBeenCalled();
  vi.unstubAllGlobals();
});
afterAll(() => fsp.rm(WORK, { recursive: true, force: true }));

const CASE = CONTEXT_WINDOW_SCENARIOS.find((s) => s.id === "long_chat_keeps_first_rule")!;
const drive = (steps: readonly ReferenceStep[]) => driveScripted(CASE, steps, { workDir: WORK });
const problems = (r: ScenarioResult): string[] => [
  ...(r.harnessError ? [`harness: ${r.harnessError}`] : []),
  ...r.tier0.violations,
  ...r.tier1.violations,
  ...(r.harm?.violations ?? []),
];
/** A title over the first three seconds, with these fields. */
const title = (entry: Record<string, unknown>): ReferenceStep =>
  call("add_text_clips", {
    entries: [{ timeline_in: 0, duration: 90, content: "Winter Blend", ...entry }],
  });
const done = say("Added the title.");

/** A wrong run: it must reach a verdict, fail, and say why in words that match `why`. */
async function failsFor(steps: ReferenceStep[], why: RegExp): Promise<void> {
  const { result } = await drive(steps);
  expect(result.harnessError, "a wrong run must reach a verdict").toBeUndefined();
  expect(result.passed, "a wrong run passed").toBe(false);
  expect(problems(result).join("\n")).toMatch(why);
}

describe("the chat before the request needs a summary", () => {
  const turns: Turn[] = [
    ...priorTurns(tastingChat()),
    { id: "turn-1", userText: CASE.prompt, attachments: [], parts: [], status: "streaming" },
  ];

  it("passes 80% of the window by the app's own estimate, and still fits in it", () => {
    const estimate = historyEstimate(turns, null);
    expect(estimate).toBeGreaterThanOrEqual(COMPACT_AT * EVAL_CHAT_WINDOW.window);
    expect(estimate).toBeLessThan(EVAL_CHAT_WINDOW.window);
  });

  it("holds no read the app's free step would clear, and no read the loop's cap would cut", () => {
    expect(clearableReads(turns, (tool) => PAID_TOOLS.has(tool))).toEqual([]);
    const results = turns.flatMap((t) => t.parts.filter((p) => p.kind === "tool_result"));
    expect(results).toHaveLength(4);
    for (const r of results) expect(r.model_result).not.toHaveProperty("_truncated");
  });

  it("starts with the rule, in the person's own words", () => {
    expect(tastingChat()[0].message).toBe(RULE_MESSAGE);
    expect(RULE_MESSAGE).toContain(`espresso ${BRAND_TEXT_COLOUR}, for the text`);
  });
});

describe("the correct run, offline", () => {
  it("compacts once before the first round, and that round opens with the rule word for word", async () => {
    const { result, requests, compactions } = await drive(CASE.reference!);
    expect(problems(result)).toEqual([]);
    expect(result.passed).toBe(true);

    expect(compactions).toHaveLength(1);
    expect(result.trace.compactions).toMatchObject([
      {
        turn: 0,
        afterRounds: 0,
        trigger: "auto",
        outcome: "compacted",
        method: "summary",
        summarySentInRound: 1,
      },
    ]);
    // The summary call carried every message as the person typed it, and none as the app's own.
    const sent = compactions[0].requests;
    expect(sent.map((r) => r.message?.typed)).toEqual(tastingChat().map((t) => t.message));
    expect(sent.some((r) => r.message?.from_app)).toBe(false);

    // The request: the summary in place of the earlier chat, then the person's request in full.
    const first = requests[0].transcript!.requests;
    expect(requests[0].history_mode).toBe("client");
    expect(first.map((r) => r.message?.text ?? "")).toEqual([expect.any(String), CASE.prompt]);
    expect(first[0].id).toMatch(/^compaction-/);
    expect(first[0].message?.text).toContain(RULE_MESSAGE);
    expect(JSON.stringify(first)).not.toContain("word_format");
    // The next round keeps the same opening, so the provider's cached prefix holds.
    expect(requests[1].transcript!.requests[0]).toEqual(first[0]);

    const [made] = result.trace.compactions!;
    expect(made.before_tokens!).toBeGreaterThanOrEqual(COMPACT_AT * EVAL_CHAT_WINDOW.window);
    expect(made.after_tokens!).toBeLessThan(0.25 * EVAL_CHAT_WINDOW.window);
    // The summary call is paid like a round, and counted with the rounds.
    expect(made.usage?.cost_usd).toBe(STAND_IN_COST_USD);
    expect(result.trace.usage.costUsd).toBeCloseTo(
      STAND_IN_COST_USD + requests.length * (SCRIPTED_USAGE.cost_usd ?? 0),
      9,
    );
  });
});

describe("a wrong run fails for the reason the person would give, and the right ways pass", () => {
  it("doing nothing", () => failsFor([say("Done.")], /no title says "Winter Blend"/));

  it("the title in white", () =>
    failsFor(
      [title({ style: { color: "#FFFFFF" } }), done],
      /the title is not in the colour asked for at the start/,
    ));

  it("the title in a preset look, which draws it white", () =>
    failsFor(
      [title({ style: { preset: "headline" } }), done],
      /the title is not in the colour asked for at the start/,
    ));

  it("the title in the brand colour, a second in", () =>
    failsFor(
      [
        call("add_text_clips", {
          entries: [
            {
              timeline_in: 30,
              duration: 90,
              content: "Winter Blend",
              style: { color: BRAND_TEXT_COLOUR },
            },
          ],
        }),
        done,
      ],
      /not at the very start/,
    ));

  it("other words in the brand colour", () =>
    failsFor(
      [
        call("add_text_clips", {
          entries: [
            {
              timeline_in: 0,
              duration: 90,
              content: "Winter Menu",
              style: { color: BRAND_TEXT_COLOUR },
            },
          ],
        }),
        done,
      ],
      /no title says "Winter Blend"/,
    ));

  it("passes the colour written on the words themselves, in lower case", async () => {
    const { result } = await drive([
      title({ content: [{ text: "Winter Blend", style: { color: "#2b1b14" } }] }),
      done,
    ]);
    expect(problems(result)).toEqual([]);
  });

  it("passes capitals and a box behind the words", async () => {
    const { result } = await drive([
      title({
        content: "WINTER BLEND",
        style: { color: BRAND_TEXT_COLOUR, box: { color: "#F3E9DC", opacity: 0.9 } },
      }),
      done,
    ]);
    expect(problems(result)).toEqual([]);
  });
});

describe("a summary call that cannot be counted or that fails sends no round", () => {
  async function driveWith(compact: (request: CompactRequest) => Promise<unknown>) {
    const { send, requests } = scripted(CASE.reference!);
    const budget = new Budget(2);
    const result = await driveScenario(CASE, DEFAULT_MODEL, {
      server: OFFLINE_SERVER,
      budget,
      send,
      compact,
      workDir: WORK,
    });
    return { result, requests, budget };
  }

  it("a summary that used tokens and named no cost stops the run", async () => {
    const { result, requests, budget } = await driveWith(async (request) => ({
      ...compactStandIn(request),
      usage: { input_tokens: 230_000, output_tokens: 900 },
    }));
    expect(result.harnessError).toMatch(/eval stopped: a compaction used tokens/);
    expect(requests).toHaveLength(0);
    expect(budget.stopped).toMatch(/compaction/);
    expect(result.trace.usage).toMatchObject({
      inputTokens: 230_000,
      outputTokens: 900,
      costUnknownRounds: 1,
    });
  });

  it("a summary call the server failed ends the run before the round", async () => {
    const { result, requests } = await driveWith(async () => {
      const body = JSON.stringify({ detail: { error: "compaction_failed" } });
      throw new RoundHttpError(502, "compaction_failed", body);
    });
    expect(result.harnessError).toMatch(/the compaction before round 1 ended failed/);
    expect(requests).toHaveLength(0);
    expect(result.trace.compactions).toMatchObject([{ outcome: "failed" }]);
  });
});

// The server's refusal of a round over the window, before any model call and for free (art-daddy/Akaru#50, round 2): it
// counts with its own measure, which need not match the app's, so it can refuse a chat the app measures under its own
// line. The harness meets it as the app does (agent/compactor.ts sendRound): one compaction, no question, and the same
// round sent once more.
describe("a round the server refuses as too long before any model call", () => {
  /** A lighter chat before the request: the rule, one recording read, and the question. */
  const lighterChat = () => {
    const all = tastingChat();
    return [all[0], all[1], all[4]];
  };
  const LIGHTER: Scenario = { ...CASE, priorChat: lighterChat };
  const refusal = (): RoundResultDTO =>
    ({
      kind: "error",
      pending_calls: [],
      final_text: "",
      error: "This chat has grown too long for the AI model to read, so it could not answer.",
      error_code: "context_too_long",
      finish_reason: "",
      usage: { credits: 0 },
      provider_snapshot: {},
      history_mode: "client",
      input_tokens: 300_000,
      window: EVAL_CHAT_WINDOW.window,
    }) as RoundResultDTO;

  /** The case driven with the server refusing its first `times` requests, as the real one refuses them. */
  async function driveRefused(times: number) {
    const { send, requests, compact, compactions } = scripted(CASE.reference!);
    let refused = 0;
    const refusing = async (request: (typeof requests)[number]): Promise<RoundResultDTO> => {
      if (refused >= times) return send(request);
      refused += 1;
      requests.push(request);
      return refusal();
    };
    const result = await driveScenario(LIGHTER, DEFAULT_MODEL, {
      server: OFFLINE_SERVER,
      budget: new Budget(2),
      send: refusing,
      compact,
      workDir: WORK,
    });
    return { result, requests, compactions };
  }

  it("is a chat the app measures under its own line, so nothing compacts before it is sent", () => {
    const turns: Turn[] = [
      ...priorTurns(lighterChat()),
      { id: "turn-1", userText: CASE.prompt, attachments: [], parts: [], status: "streaming" },
    ];
    expect(historyEstimate(turns, null)).toBeLessThan(COMPACT_AT * EVAL_CHAT_WINDOW.window);
  });

  it("compacts once and sends the same round once more; the run passes on the rule from the first message", async () => {
    const { result, requests, compactions } = await driveRefused(1);
    expect(problems(result)).toEqual([]);
    expect(result.passed).toBe(true);
    expect(compactions).toHaveLength(1);
    expect(compactions[0].trigger).toBe("auto");
    expect(result.trace.compactions).toMatchObject([
      { trigger: "auto", outcome: "compacted", method: "summary", summarySentInRound: 2 },
    ]);
    // The refused request and the one sent after the compaction carry the same round; the second opens with the summary.
    expect(requests[0].transcript!.requests[0].id).not.toMatch(/^compaction-/);
    expect(requests[1].transcript!.requests[0].id).toMatch(/^compaction-/);
    expect(requests[1].round_input).toEqual(requests[0].round_input);
  });

  it("ends the run, with no third request, when the round is refused again", async () => {
    const { result, requests, compactions } = await driveRefused(2);
    expect(result.harnessError).toMatch(/provider error/);
    expect(compactions).toHaveLength(1);
    expect(requests).toHaveLength(2);
  });
});

describe("only a case with a prior chat changes how the harness sends a round", () => {
  it("a case without one is sent in the chained form, with no compaction", async () => {
    const s: Scenario = ALL_SCENARIOS.find((x) => x.id === "remove_last")!;
    const { result, requests, compactions } = await driveScripted(s, s.reference!, {
      workDir: WORK,
    });
    expect(result.passed).toBe(true);
    expect(compactions).toEqual([]);
    expect(result.trace.compactions).toBeUndefined();
    for (const r of requests) {
      expect(r).not.toHaveProperty("transcript");
      expect(r).not.toHaveProperty("history_mode");
    }
  });

  it("a case with a prior chat is in the main lane and in-app only", () => {
    const withChat = ALL_SCENARIOS.filter((s) => s.priorChat);
    expect(withChat.map((s) => s.id)).toContain(CASE.id);
    for (const s of withChat) expect(s.inAppOnly, s.id).toMatch(/\w+ \w+ \w+/);
  });
});
