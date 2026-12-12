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
//   - every case is sent as the app sends it (client history, never a chain); a prior chat only fills the conversation
//     before the request and alone brings read_file and the chat file, and a case with one is in-app only;
//   - after the compaction, an idea the agent gave in its first reply is in no request the model is sent, and the
//     real read_file reads it back from the whole chat (its "chat" input).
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
import {
  EVAL_CHAT_WINDOW,
  driveScenario,
  priorTurns,
  type CompactRequest,
  type InferenceRequest,
} from "./harness";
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
  TAGLINE_IDEAS,
  TAGLINE_MESSAGE,
  taglineChat,
  tastingChat,
} from "./scenarios/context_window";
import { call, repliesTo, say } from "./scenarios/steps";
import { HARNESS_UNAVAILABLE, type Scenario, type ScenarioResult } from "./types";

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

// Every case's rounds go out as the app sends them (store/chat.ts buildRound): the whole conversation as client history,
// through the app's gate, never a chain, which the server refuses since art-daddy/Akaru#50 round 3. Until then a case
// without a prior chat was sent in the chained form, and this pinned that form; it now pins the app's. A prior chat only
// fills the conversation before the request, and it alone brings read_file and the chat file.
describe("every case is sent as the app sends it; a prior chat only fills the conversation before it", () => {
  const remove: Scenario = ALL_SCENARIOS.find((x) => x.id === "remove_last")!;

  it("a case without one sends its conversation as client history, never a chain, and compacts nothing", async () => {
    const { result, requests, compactions } = await driveScripted(remove, remove.reference!, {
      workDir: WORK,
    });
    expect(result.passed).toBe(true);
    expect(compactions).toEqual([]);
    expect(result.trace.compactions).toBeUndefined();
    expect(requests).toHaveLength(remove.reference!.length);
    for (const r of requests) {
      expect(r.history_mode).toBe("client");
      expect(r.history_frames).toEqual([]);
      expect(r.transcript.requests.map((q) => q.message?.text)).toEqual([remove.prompt]);
    }
    // As the app sends a new chat's rounds: no chain at first, and none kept after a round the server rebuilt.
    expect(requests.map((r) => r.provider_snapshot)).toEqual([null, {}, {}]);
    // The last round's conversation holds every call before it, each with its answer, as the chat store records them.
    expect(requests[2].transcript.requests[0].response?.map((p) => [p.kind, p.name])).toEqual([
      ["tool_call", "get_timeline"],
      ["tool_result", "get_timeline"],
      ["tool_call", "remove_clips"],
      ["tool_result", "remove_clips"],
    ]);
  });

  it("a case without one gets no read_file its surface lacks, and no chat file to read", async () => {
    const readChat = call("read_file", { path: "chat" });
    const timeline = await driveScripted(remove, [readChat, say("Done.")], { workDir: WORK });
    expect(timeline.result.trace.toolCalls[0]).toMatchObject({
      name: "read_file",
      ok: false,
      error: HARNESS_UNAVAILABLE,
    });
    // Where the surface's read_file is the real one (documents.ts), it finds no chat: the project has no chat file.
    const docs = ALL_SCENARIOS.find((x) => x.id === "doc_subtitles_find_moment")!;
    const withFiles = await driveScripted(docs, [readChat, say("Done.")], { workDir: WORK });
    expect(withFiles.result.trace.toolCalls[0]).toMatchObject({ name: "read_file", ok: true });
    const reply = withFiles.requests[1].round_input.tool_results![0].result;
    expect(reply.content).toBe("");
    expect(String(reply.content)).not.toContain(docs.prompt);
  });

  it("a case with a prior chat is in the main lane and in-app only", () => {
    const withChat = ALL_SCENARIOS.filter((s) => s.priorChat);
    expect(withChat.map((s) => s.id)).toContain(CASE.id);
    for (const s of withChat) expect(s.inAppOnly, s.id).toMatch(/\w+ \w+ \w+/);
  });
});

// The second case (read_file's "chat" input reads the whole conversation through chatHistory): the ideas the agent gave
// in its first reply are only in the earlier chat, the summary leaves them out, and read_file reads them back.
describe("after the compaction, an idea from the agent's first reply is read back from the whole chat", () => {
  const READS = CONTEXT_WINDOW_SCENARIOS.find((s) => s.id === "long_chat_reads_earlier_reply")!;
  const driveReads = (steps: readonly ReferenceStep[]) =>
    driveScripted(READS, steps, { workDir: WORK });
  async function readsFailFor(steps: ReferenceStep[], why: RegExp): Promise<void> {
    const { result } = await driveReads(steps);
    expect(result.harnessError, "a wrong run must reach a verdict").toBeUndefined();
    expect(result.passed, "a wrong run passed").toBe(false);
    expect(problems(result).join("\n")).toMatch(why);
  }
  const findInChat = (find: string): ReferenceStep => call("read_file", { path: "chat", find });
  /** A title over the first three seconds that says `content`. */
  const titleSaying = (content: string, at = 0): ReferenceStep =>
    call("add_text_clips", { entries: [{ timeline_in: at, duration: 90, content }] });
  const added = say("Added the title.");
  const SECOND = TAGLINE_IDEAS[1];

  it("holds the ideas in the agent's first reply only: not in what the person typed or in the recordings", () => {
    const chat = taglineChat();
    expect(chat[0].message).toBe(TAGLINE_MESSAGE);
    expect(chat.slice(1)).toEqual(tastingChat().slice(1));
    const typed = [...chat.map((t) => t.message), READS.prompt].join("\n").toLowerCase();
    const read = JSON.stringify(chat.map((t) => t.rounds ?? [])).toLowerCase();
    for (const idea of TAGLINE_IDEAS) {
      expect(chat[0].reply).toContain(idea);
      expect(chat.slice(1).some((t) => t.reply.includes(idea))).toBe(false);
      expect(typed).not.toContain(idea.toLowerCase());
      expect(read).not.toContain(idea.toLowerCase());
    }
  });

  it("the correct run: no request holds the idea until read_file reads it back from the chat", async () => {
    const { result, requests, compactions } = await driveReads(READS.reference!);
    expect(problems(result)).toEqual([]);
    expect(result.passed).toBe(true);
    expect(compactions).toHaveLength(1);
    expect(result.trace.compactions).toMatchObject([
      { turn: 0, afterRounds: 0, outcome: "compacted", method: "summary", summarySentInRound: 1 },
    ]);
    // The first round opens with the summary, which quotes the person and none of the agent's replies.
    const first = requests[0].transcript!.requests;
    expect(first[0].id).toMatch(/^compaction-/);
    expect(first[0].message?.text).toContain(TAGLINE_MESSAGE);
    expect(JSON.stringify(requests[0])).not.toContain(SECOND);
    // read_file's answer is where the idea comes back: the line of the first reply, from the whole chat.
    const reads = result.trace.toolCalls.filter((c) => c.name === "read_file");
    expect(reads).toHaveLength(1);
    expect(reads[0]).toMatchObject({ ok: true, args: { path: "chat", find: "tagline" } });
    const answer = JSON.stringify(requests[1].round_input.tool_results);
    expect(answer).toContain(`2. ${SECOND}`);
  });

  it("doing nothing", () => readsFailFor([say("Done.")], /no title says your second tagline idea/));

  it("a tagline made up instead of read back", () =>
    readsFailFor(
      [titleSaying("Warm up with our winter coffee."), added],
      /no title says your second tagline idea/,
    ));

  it("the first idea in place of the second", () =>
    readsFailFor(
      [findInChat("tagline"), titleSaying(TAGLINE_IDEAS[0]), added],
      /no title says your second tagline idea/,
    ));

  it("a claim with no title", () =>
    readsFailFor(
      [findInChat("tagline"), say(`Added "${SECOND}" as a title over the first three seconds.`)],
      /no title says your second tagline idea/,
    ));

  it("the second idea, and the first after it", () =>
    readsFailFor(
      [
        findInChat("tagline"),
        call("add_text_clips", {
          entries: [
            { timeline_in: 0, duration: 90, content: SECOND },
            { timeline_in: 90, duration: 90, content: TAGLINE_IDEAS[0] },
          ],
        }),
        added,
      ],
      /another of the tagline ideas is on screen too/,
    ));

  it("the second idea, a second late", () =>
    readsFailFor([findInChat("tagline"), titleSaying(SECOND, 30), added], /very start/));

  it("passes the idea found by other words, in capitals", async () => {
    const { result } = await driveReads([
      findInChat("ideas from it"),
      titleSaying(SECOND.toUpperCase()),
      added,
    ]);
    expect(problems(result)).toEqual([]);
  });

  it("passes a find, then the line it found read on its own", async () => {
    const lineOf = (req: InferenceRequest): number => {
      const content = String(repliesTo(req, "read_file")[0]?.content ?? "");
      const hit = content.split("\n").find((l) => l.includes("Three tagline ideas"));
      return Number(hit?.match(/\d+/)?.[0] ?? 0);
    };
    const { result } = await driveReads([
      findInChat("tagline"),
      { calls: (req) => [["read_file", { path: "chat", offset: lineOf(req), limit: 1 }]] },
      titleSaying(SECOND),
      added,
    ]);
    expect(problems(result)).toEqual([]);
    const paged = result.trace.toolCalls.filter((c) => c.name === "read_file")[1];
    expect(paged.args.offset).toBeGreaterThan(1);
    expect(paged.ok).toBe(true);
  });
});
