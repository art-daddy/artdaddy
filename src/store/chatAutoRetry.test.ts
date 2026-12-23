// Auto tries a failed turn again by itself (art-daddy/backlog#899), through the REAL loop and store: only the network, the
// tools, the disk and the clock are faked. What is checked is what the server is sent, and when, and what the person
// sees, never how the app got there:
//
//   - a passing failure is held back and its round sent again 2, 5 and 10 s later, exactly as it was, with no tool run
//     again; a retry that answers carries the turn on with no failure shown;
//   - three genuine failures in a row: the fourth retry (a fifth request) is never sent, and the failure then shows
//     exactly as Ask shows it at once, with Try again;
//   - out of credits on a retry, and a stated refusal after a passing failure: shown at once, never sent again by itself;
//   - Stop during the wait, Stop after the retry left (and a call that ignores the Stop and then fails), the app closed
//     during the wait, leaving the project, another project opened (its own turn running) and Ask chosen during the
//     wait: nothing more is sent; a retry called off before it went is not one of the 3;
//   - the count starts again after a round that answers; a timeout, or a failure nobody could explain, gets one retry;
//   - a turn Auto cannot carry on by itself (an approval card still up beside a batch Auto ran), and a retry that finds
//     the turn so when its wait ends: the failure shows with Try again, and the chat is never left running;
//   - Ask is unchanged; each try is its own record of the turn, said to be a retry.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

/** The tools the model's rounds ran, in order. */
const journey = vi.hoisted(() => ({ log: [] as string[] }));
vi.mock("../tools/host", () => ({
  openToolHost: vi.fn((id: string) => ({
    projectId: id,
    ready: Promise.resolve(),
    has: (name: string) => name === "get_timeline" || name === "get_page_image",
    run: vi.fn(async (name: string) => {
      journey.log.push(`tool ${name}`);
      if (name === "get_page_image") return { ok: true, media_ref: "media_page" };
      return { ok: true, timeline: { tracks: [] } };
    }),
    store: () => null,
  })),
}));
vi.mock("../agent/api", async (io) => ({
  ...(await io<typeof import("../agent/api")>()),
  inferRound: vi.fn(),
  inferRoundStreaming: vi.fn(),
  compactConversation: vi.fn(),
}));
vi.mock("../agent/attachments", () => ({ collectInferenceAttachments: vi.fn(async () => []) }));
vi.mock("./transcriptFile", () => ({
  loadClientSession: vi.fn(),
  persistSession: vi.fn(),
  persistSessionSoon: vi.fn(),
  persistSessionNow: vi.fn(async () => true),
}));
// The turn's report: what it records of each try, and nothing sent anywhere.
vi.mock("../api/agentEvents", async (io) => ({
  ...(await io<typeof import("../api/agentEvents")>()),
  recordTurnStart: vi.fn(),
  recordTurnEnd: vi.fn(),
}));

import { inferRoundStreaming, RoundTimeoutError } from "../agent/api";
import { RoundHttpError } from "../agent/failureCopy";
import { recordTurnEnd, recordTurnStart } from "../api/agentEvents";
import { RateLimitError } from "../api/http";
import { CreditLimitError } from "../api/usage";
import { resetHistoryModeSupport, useChat } from "./chat";
import { useEditor } from "./editor";
import { resetLiveWait, useLiveWait } from "./liveWait";
import { loadClientSession, persistSessionSoon } from "./transcriptFile";

type Body = { round_input: Record<string, unknown>; transcript: { requests: unknown[] } };
/** One round the server answers: its result, words streamed before a failure thrown instead, or a call the test ends. */
type Step = Record<string, unknown> | ((signal?: AbortSignal) => Promise<unknown>);

const rounds: Body[] = [];
let script: Step[] = [];

const context = {
  model: "gpt-6-luna",
  window: 272_000,
  reply_reserve: 32_768,
  input_tokens: 9_000,
  cached_tokens: 0,
  continued: 0,
};
const answer = (text: string) => ({
  kind: "text",
  pending_calls: [],
  final_text: text,
  error: "",
  finish_reason: "stop",
  usage: {},
  provider_snapshot: {},
  history_mode: "client",
  context,
});
const toolCall = (call_id: string) => ({
  kind: "tool_calls",
  pending_calls: [{ call_id, name: "get_timeline", arguments: {} }],
  final_text: "",
  error: "",
  finish_reason: "tool_calls",
  usage: {},
  provider_snapshot: {},
  history_mode: "client",
  context,
});
/** A round that asks for two web pages at once: in Ask, each waits for the person's Allow. */
const twoPages = () => ({
  ...toolCall("page-0"),
  pending_calls: ["page-0", "page-1"].map((call_id, i) => ({
    call_id,
    name: "get_page_image",
    arguments: { url: `https://example.invalid/reference-${i}` },
  })),
});
/** The AI service's own failure of the round (an error round), by its code; none when it sent none. */
const failed = (code?: string) => ({
  kind: "error",
  pending_calls: [],
  final_text: "",
  error: "The AI service had a problem.",
  ...(code ? { error_code: code } : {}),
  finish_reason: "",
  usage: {},
  provider_snapshot: {},
});
const thrown = (error: unknown) => ({ throws: error });
const outOfCredits = () =>
  new CreditLimitError({ used: 100, limit: 100, remaining: 0, scope: "user" });
const abortError = () => Object.assign(new Error("aborted"), { name: "AbortError" });

const chat = () => useChat.getState();
const lastTurn = () => chat().turns.at(-1)!;
const errorsShown = () => lastTurn().parts.filter((p) => p.kind === "error");
const retryLine = () => useLiveWait.getState().retry;
const toolsRun = () => journey.log.filter((l) => l.startsWith("tool"));
/** The words a turn holds as text, its previews left out. */
const texts = (parts: ReadonlyArray<{ kind: string; text?: string; partial?: boolean }>) =>
  parts.filter((p) => p.kind === "text" && !p.partial).map((p) => p.text);

/** Lets everything the app has queued run: the faked network and disk answer at once. */
async function settle(): Promise<void> {
  for (let i = 0; i < 200; i++) await Promise.resolve();
}
/** The clock moves on by `ms`, and whatever it set off runs. */
async function wait(ms: number): Promise<void> {
  await vi.advanceTimersByTimeAsync(ms);
  await settle();
}
/** Long after any retry could have gone. */
const AGES = 3_600_000;

/** The turn's report, in order: each record's start (by what started it) and end (by how it ended). */
function turnReport(): string[] {
  const starts = (recordTurnStart as Any).mock;
  const ends = (recordTurnEnd as Any).mock;
  return [
    ...starts.calls.map((c: Any[], i: number) => [
      starts.invocationCallOrder[i],
      `start ${c[0].trigger}`,
    ]),
    ...ends.calls.map((c: Any[], i: number) => [
      ends.invocationCallOrder[i],
      `end ${c[0].outcome}${c[0].code ? ` ${c[0].code}` : ""}`,
    ]),
  ]
    .sort((a, b) => a[0] - b[0])
    .map(([, line]) => line);
}

function freshChat(mode: "autopilot" | "default") {
  useChat.setState({
    projectId: "p1",
    transcriptId: "chat-1",
    turns: [],
    session: null,
    providerSnapshot: null,
    streaming: false,
    pending: null,
    closing: false,
    switching: false,
    error: null,
    canRetry: false,
    compacting: null,
    compactionNote: null,
    contextEstimate: null,
    contextMarks: null,
    model: "gpt-6-luna",
    effort: "medium",
    mode,
  });
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  vi.clearAllMocks();
  rounds.length = 0;
  journey.log.length = 0;
  script = [];
  resetHistoryModeSupport();
  resetLiveWait();
  (inferRoundStreaming as Any).mockImplementation(
    async (
      body: Body,
      onDelta?: (d: { kind: string; text: string }) => void,
      signal?: AbortSignal,
    ) => {
      rounds.push(JSON.parse(JSON.stringify(body)));
      const next = script.shift();
      if (!next) throw new Error("the script ran out of rounds");
      if (typeof next === "function") return next(signal);
      const { deltas, throws, ...result } = next as { deltas?: string[]; throws?: unknown };
      for (const text of deltas ?? []) onDelta?.({ kind: "text", text });
      if (throws) throw throws;
      return result;
    },
  );
  useEditor.setState({
    projectId: "p1",
    store: { projectDir: "C:/proj", writeProjectText: vi.fn() } as Any,
    timeline: null,
  });
  freshChat("autopilot");
});
afterEach(async () => {
  // No retry one test leaves waiting may go in the next.
  await chat().stop();
  vi.useRealTimers();
});

/** What the person sees once the turn is over, `AGES` after it began, and how many requests it sent. */
async function seenAfter(mode: "autopilot" | "default", steps: Step[]) {
  rounds.length = 0;
  freshChat(mode);
  script = steps;
  await chat().send("Make the title pop.");
  await wait(AGES);
  const s = chat();
  return {
    requests: rounds.length,
    shown: {
      parts: lastTurn().parts,
      status: lastTurn().status,
      error: s.error,
      canRetry: s.canRetry,
      streaming: s.streaming,
      retryLine: retryLine(),
    },
  };
}

describe("a passing failure in Auto", () => {
  it("is held back, and its round sent again 2 s later exactly as it was: no tool runs again, and the turn carries on", async () => {
    script = [toolCall("c1"), failed("provider_unavailable"), answer("The title is on.")];
    await chat().send("Add a title that says Winter Blend.");

    // The round after the tool failed. Nothing of the failure shows; the turn is still running, so Stop is there.
    expect(rounds).toHaveLength(2);
    expect(chat().streaming).toBe(true);
    expect(lastTurn().status).toBe("streaming");
    expect(errorsShown()).toEqual([]);
    expect(chat().error).toBeNull();
    expect(chat().canRetry).toBe(false);
    expect(retryLine()).toMatchObject({ attempt: 1, of: 3 });

    await wait(1_999);
    expect(rounds).toHaveLength(2);
    await wait(1);
    expect(rounds).toHaveLength(3);
    expect(rounds[2].round_input).toEqual(rounds[1].round_input);
    expect(rounds[2].transcript).toEqual(rounds[1].transcript);
    expect(toolsRun()).toEqual(["tool get_timeline"]);

    expect(chat().streaming).toBe(false);
    expect(lastTurn().status).toBe("done");
    expect(errorsShown()).toEqual([]);
    expect(chat().error).toBeNull();
    expect(retryLine()).toBeNull();
    expect(lastTurn().parts).toContainEqual(
      expect.objectContaining({ kind: "text", text: "The title is on." }),
    );
  });

  it("is tried again 2, 5 and 10 s after each failure, whatever passing failure it is", async () => {
    script = [
      failed("provider_unavailable"),
      failed("provider_timeout"),
      thrown(new TypeError("Failed to fetch")),
      failed(), // no code
    ];
    await chat().send("Make the title pop.");
    expect(rounds).toHaveLength(1);
    for (const [waited, retry] of [
      [2_000, 1],
      [5_000, 2],
      [10_000, 3],
    ]) {
      await wait(waited - 1);
      expect(rounds, `before retry ${retry}`).toHaveLength(retry);
      await wait(1);
      expect(rounds, `retry ${retry}`).toHaveLength(retry + 1);
    }
  });

  it("three genuine failures in a row: the fourth retry is never sent, and the failure shows exactly as Ask shows it", async () => {
    const steps = () => Array.from({ length: 6 }, () => failed("provider_unavailable"));
    const ask = await seenAfter("default", steps());
    const auto = await seenAfter("autopilot", steps());
    expect(ask.requests).toBe(1);
    expect(auto.requests).toBe(4); // the first try and 3 retries
    expect(auto.shown).toEqual(ask.shown);
    expect(auto.shown).toMatchObject({ status: "error", canRetry: true, streaming: false });
    expect(auto.shown.parts.filter((p) => p.kind === "error")).toHaveLength(1);
  });

  it("keeps the words a failed round showed while it waits, sends the round again without them, and gives them up to the answer", async () => {
    const WORDS = ["Here is the cut: open on ", "her line about the launch"];
    const reply = "The cut: her line about the launch, then the logo.";
    script = [
      { ...failed("provider_unavailable"), final_text: WORDS.join(""), deltas: WORDS },
      answer(reply),
    ];
    await chat().send("Cut the teaser.");
    // Waiting: the words stay, as the failure keeps them; only the failure's sentence is held back.
    expect(texts(lastTurn().parts)).toEqual([WORDS.join("")]);
    expect(lastTurn().parts.some((p) => p.kind === "text" && p.partial)).toBe(false);
    expect(errorsShown()).toEqual([]);

    await wait(2_000);
    expect(rounds).toHaveLength(2);
    expect(JSON.stringify(rounds[1].transcript.requests)).not.toContain(WORDS[1]);
    expect(rounds[1].transcript).toEqual(rounds[0].transcript);
    expect(lastTurn().status).toBe("done");
    expect(texts(lastTurn().parts)).toEqual([reply]);
  });

  it("starts its count again after a round that answers: a later failure gets its own 3 retries", async () => {
    script = [
      failed("provider_unavailable"),
      toolCall("c1"), // retry 1 answers
      ...Array.from({ length: 5 }, () => failed("provider_unavailable")),
    ];
    await chat().send("Make the title pop.");
    await wait(2_000); // retry 1 answers, the tool runs, the next round fails
    expect(rounds).toHaveLength(3);
    expect(retryLine()).toMatchObject({ attempt: 1, of: 3 });
    await wait(2_000);
    expect(rounds).toHaveLength(4);
    await wait(5_000);
    expect(rounds).toHaveLength(5);
    await wait(10_000);
    expect(rounds).toHaveLength(6);
    await wait(AGES);
    expect(rounds).toHaveLength(6);
    expect(lastTurn().status).toBe("error");
    expect(toolsRun()).toEqual(["tool get_timeline"]);
  });

  it.each([
    ["a round that timed out", () => thrown(new RoundTimeoutError(600_000))],
    ["a failure nobody could explain", () => thrown(new Error("boom"))],
  ])("%s is tried again once", async (_what, step) => {
    const seen = await seenAfter("autopilot", [step(), step(), answer("never")]);
    expect(seen.requests).toBe(2);
    expect(seen.shown).toMatchObject({ status: "error", canRetry: true, streaming: false });
  });
});

describe("what Auto never sends again by itself", () => {
  it("out of credits on a retry: the credit refusal shows at once, and nothing more is sent", async () => {
    script = [failed("provider_unavailable"), thrown(outOfCredits()), answer("never")];
    await chat().send("Make the title pop.");
    await wait(2_000);
    expect(rounds).toHaveLength(2);
    expect(chat().streaming).toBe(false);
    expect(lastTurn().status).toBe("error");
    expect(errorsShown()).toEqual([expect.objectContaining({ code: "credit_limit" })]);
    expect(chat().canRetry).toBe(false);
    expect(retryLine()).toBeNull();
    await wait(AGES);
    expect(rounds).toHaveLength(2);
  });

  it("out of credits part-way through a retry's reply: the words it showed stay, and nothing more is sent", async () => {
    script = [
      failed("provider_unavailable"),
      { deltas: ["Adding the ti"], throws: outOfCredits() },
      answer("never"),
    ];
    await chat().send("Make the title pop.");
    await wait(2_000);
    await wait(AGES);
    expect(rounds).toHaveLength(2);
    expect(lastTurn().parts).toContainEqual(
      expect.objectContaining({ kind: "text", text: "Adding the ti" }),
    );
    expect(errorsShown()).toEqual([expect.objectContaining({ code: "credit_limit" })]);
  });

  it.each([
    ["a refusal of the content", () => failed("content_policy")],
    ["a chat too long for the model", () => failed("context_too_long")],
    ["the AI service's own rate limit", () => failed("provider_busy")],
    ["our server still busy after the app's own waits", () => thrown(new RateLimitError())],
    [
      "a request the service refused",
      () => thrown(new RoundHttpError(400, "invalid_request", "{}")),
    ],
    ["out of credits", () => thrown(outOfCredits())],
  ])(
    "%s: shown at once, first or after a passing failure, as Ask shows it",
    async (_what, refusal) => {
      const ask = await seenAfter("default", [refusal()]);
      const first = await seenAfter("autopilot", [refusal(), answer("never")]);
      expect(first.requests).toBe(1);
      expect(first.shown).toEqual(ask.shown);

      const after = await seenAfter("autopilot", [
        failed("provider_unavailable"),
        refusal(),
        answer("never"),
      ]);
      expect(after.requests).toBe(2);
      expect(after.shown).toEqual(ask.shown);
    },
  );
});

describe("calling a retry off", () => {
  it("Stop during the wait ends the turn as Stop does, and nothing more is sent", async () => {
    script = [failed("provider_unavailable"), answer("never")];
    await chat().send("Make the title pop.");
    await wait(1_000);
    await chat().stop();
    expect(chat().streaming).toBe(false);
    expect(lastTurn().status).toBe("done");
    expect(errorsShown()).toEqual([]);
    expect(chat().error).toBeNull();
    expect(chat().canRetry).toBe(false);
    expect(retryLine()).toBeNull();
    await wait(AGES);
    expect(rounds).toHaveLength(1);

    // The next message is the person's own turn; nothing of the old one goes with it.
    script = [answer("Popped.")];
    await chat().send("Try a bolder font.");
    await wait(AGES);
    expect(rounds).toHaveLength(2);
    expect(lastTurn().status).toBe("done");
  });

  it("Stop after the retry left ends it, and no other retry is sent", async () => {
    script = [
      failed("provider_unavailable"),
      (signal) =>
        new Promise((_resolve, reject) =>
          signal?.addEventListener("abort", () => reject(abortError())),
        ),
      answer("never"),
    ];
    await chat().send("Make the title pop.");
    await wait(2_000);
    expect(rounds).toHaveLength(2);
    expect(chat().streaming).toBe(true);
    expect(retryLine()).toMatchObject({ attempt: 1, of: 3 });

    await chat().stop();
    await settle();
    expect(chat().streaming).toBe(false);
    expect(lastTurn().status).toBe("done");
    expect(errorsShown()).toEqual([]);
    await wait(AGES);
    expect(rounds).toHaveLength(2);
  });

  it("a retry that ignores Stop and then fails is not sent again", async () => {
    let fail!: (dto: unknown) => void;
    script = [
      failed("provider_unavailable"),
      () => new Promise((resolve) => (fail = resolve)),
      answer("never"),
    ];
    await chat().send("Make the title pop.");
    await wait(2_000);
    expect(rounds).toHaveLength(2);
    await chat().stop();
    fail(failed("provider_unavailable"));
    await settle();
    await wait(AGES);
    expect(rounds).toHaveLength(2);
  });

  it("the app closed during the wait: nothing more is sent or written, and the failure never lands, even when the close is called off", async () => {
    script = [failed("provider_unavailable"), answer("never")];
    await chat().send("Make the title pop.");
    chat().quiesce();
    expect(chat().streaming).toBe(false);
    expect(lastTurn().status).toBe("interrupted");
    // The close saves the chat as it now is: nothing may write it again behind the save.
    const writes = () => (persistSessionSoon as Any).mock.calls.length;
    const written = writes();
    await wait(AGES);
    expect(rounds).toHaveLength(1);
    expect(writes()).toBe(written);
    expect(lastTurn().status).toBe("interrupted");
    expect(errorsShown()).toEqual([]);
    expect(chat().error).toBeNull();
    chat().resume();
    await wait(AGES);
    expect(rounds).toHaveLength(1);
    expect(lastTurn().status).toBe("interrupted");
    expect(errorsShown()).toEqual([]);
    expect(chat().error).toBeNull();
  });

  it("leaving the project during the wait: nothing more is sent, and the failure never lands in the empty chat", async () => {
    script = [failed("provider_unavailable"), answer("never")];
    await chat().send("Make the title pop.");
    chat().deactivate();
    await wait(AGES);
    expect(rounds).toHaveLength(1);
    expect(chat()).toMatchObject({ projectId: null, turns: [], streaming: false, error: null });
    expect(retryLine()).toBeNull();
  });

  it("another project opened during the wait: the old round is never sent, and its failure never lands in the new chat", async () => {
    script = [failed("provider_unavailable"), answer("never")];
    await chat().send("Make the title pop.");
    (loadClientSession as Any).mockResolvedValueOnce({ requests: [], providerSnapshot: null });
    useEditor.setState({ projectId: "p2" });
    await chat().load("p2");
    await settle();
    // The new project's first message is still being answered when the old retry would have gone, and long after.
    script = [
      (signal) =>
        new Promise((_resolve, reject) =>
          signal?.addEventListener("abort", () => reject(abortError())),
        ),
    ];
    void chat().send("Hello.");
    await wait(AGES);
    expect(rounds).toHaveLength(2);
    expect(chat().projectId).toBe("p2");
    expect(chat().turns.map((t) => t.userText)).toEqual(["Hello."]);
    expect(lastTurn().status).toBe("streaming");
    expect(errorsShown()).toEqual([]);
    expect(chat().error).toBeNull();
    expect(retryLine()).toBeNull();
  });

  it("Ask chosen during the wait: the failure shows as Ask shows it, with Try again, and only the person sends it", async () => {
    const ask = await seenAfter("default", [failed("provider_unavailable")]);

    rounds.length = 0;
    freshChat("autopilot");
    script = [failed("provider_unavailable"), answer("Popped.")];
    await chat().send("Make the title pop.");
    chat().setControls({ mode: "default" });
    expect({
      parts: lastTurn().parts,
      status: lastTurn().status,
      error: chat().error,
      canRetry: chat().canRetry,
      streaming: chat().streaming,
      retryLine: retryLine(),
    }).toEqual(ask.shown);
    await wait(AGES);
    expect(rounds).toHaveLength(1);

    await chat().retry(); // the person's Try again
    expect(rounds).toHaveLength(2);
    expect(lastTurn().status).toBe("done");
    expect(errorsShown()).toEqual([]);
  });

  it("a retry called off before it went is not counted: back in Auto, a Try again that fails still gets all 3 retries", async () => {
    script = Array.from({ length: 6 }, () => failed("provider_unavailable"));
    await chat().send("Make the title pop.");
    expect(retryLine()).toMatchObject({ attempt: 1, of: 3 });
    chat().setControls({ mode: "default" }); // called off: retry 1 never left
    chat().setControls({ mode: "autopilot" });

    await chat().retry(); // the person's Try again, which fails too
    expect(rounds).toHaveLength(2);
    expect(retryLine()).toMatchObject({ attempt: 1, of: 3 });
    await wait(AGES);
    expect(rounds).toHaveLength(5); // the two tries the person sent, and Auto's 3 retries
    expect(lastTurn().status).toBe("error");
  });
});

describe("a turn Auto cannot carry on by itself", () => {
  it("Auto chosen with two approval cards up and one allowed: both pages run and both cards go, so a failure after them is tried again by itself", async () => {
    rounds.length = 0;
    freshChat("default");
    script = [twoPages(), failed("provider_unavailable"), answer("Both pages are in.")];
    await chat().send("Capture both reference pages.");
    expect(chat().pending?.map((p) => p.call_id)).toEqual(["page-0", "page-1"]);

    chat().setControls({ mode: "autopilot" });
    await chat().approve("page-0");
    // Auto ran the other page too, and its card went as it started (a call that runs is asked about no more): no card is
    // up, so the turn runs by itself and the failure of the round after them is held back to be tried again.
    expect(toolsRun()).toEqual(["tool get_page_image", "tool get_page_image"]);
    expect(chat().pending ?? []).toEqual([]);
    expect(rounds).toHaveLength(2);
    expect(chat()).toMatchObject({ streaming: true, canRetry: false });
    expect(lastTurn().status).toBe("streaming");
    expect(errorsShown()).toEqual([]);
    expect(retryLine()).toMatchObject({ attempt: 1, of: 3 });

    await wait(2_000);
    expect(rounds).toHaveLength(3);
    expect(rounds[2].round_input).toEqual(rounds[1].round_input);
    expect(toolsRun()).toHaveLength(2); // no page runs again
    expect(chat().streaming).toBe(false);
    expect(lastTurn().status).toBe("done");
    expect(errorsShown()).toEqual([]);
    expect(retryLine()).toBeNull();
    expect(texts(lastTurn().parts)).toContain("Both pages are in.");
  });

  // What made the turn unable to go on by itself came after the retry was held back, by a way that did not call it off:
  // the retry finds it when its wait ends, and shows the failure it held back instead of leaving the chat running.
  it.each([
    [
      "an approval card is up",
      () => useChat.setState({ pending: [toolCall("late").pending_calls[0]] as Any }),
    ],
    [
      "the turn waits for an approval",
      () =>
        useChat.setState((s) => ({
          turns: s.turns.map((t, i) =>
            i === s.turns.length - 1 ? { ...t, status: "awaiting" as const } : t,
          ),
        })),
    ],
    ["Ask is on", () => useChat.setState({ mode: "default" })],
  ])(
    "%s when the wait ends: the retry never goes, and the failure shows with Try again",
    async (_what, change) => {
      script = [failed("provider_unavailable"), answer("never")];
      await chat().send("Make the title pop.");
      expect(retryLine()).toMatchObject({ attempt: 1, of: 3 });
      change();

      await wait(2_000);
      expect(rounds).toHaveLength(1);
      expect(chat()).toMatchObject({ streaming: false, canRetry: true });
      // Said once, in the turn's reply (art-daddy/backlog#844): the strip above the message box stays empty.
      expect(chat().error).toBeNull();
      expect(lastTurn().status).toBe("error");
      expect(errorsShown()).toHaveLength(1);
      expect(retryLine()).toBeNull();
      await wait(AGES);
      expect(rounds).toHaveLength(1);
    },
  );
});

describe("Ask", () => {
  it("is unchanged: a failure shows at once with Try again, and nothing is sent by itself", async () => {
    rounds.length = 0;
    freshChat("default");
    script = [failed("provider_unavailable"), answer("never")];
    await chat().send("Make the title pop.");
    // At once: no wait, no line, the turn over.
    expect(lastTurn().status).toBe("error");
    expect(chat()).toMatchObject({ canRetry: true, streaming: false });
    expect(retryLine()).toBeNull();
    await wait(AGES);
    expect(rounds).toHaveLength(1);
    expect(lastTurn().status).toBe("error");
  });
});

describe("the turn's report", () => {
  it("records each try of the turn on its own, the retries as retries", async () => {
    script = [failed("provider_unavailable"), failed("provider_timeout"), answer("Popped.")];
    await chat().send("Make the title pop.");
    await wait(2_000);
    await wait(5_000);
    expect(turnReport()).toEqual([
      "start user",
      "end error provider_unavailable",
      "start retry",
      "end error provider_timeout",
      "start retry",
      "end done",
    ]);
    const ids = (recordTurnStart as Any).mock.calls.map((c: Any[]) => c[0].turn_id);
    expect(new Set(ids).size).toBe(1);
  });
});
