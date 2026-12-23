// A round's whole answer arrived, then the connection failed before it closed (art-daddy/backlog#899, review round 1,
// F1), through the REAL store, loop, request and stream parser: only the network, the tools, the disk and the clock are
// faked. The server settles a round before it sends the round's result, so the answer stands. Neither Auto nor the
// person's Try again may send that round again (a second paid round for an answer already paid for), and a credit
// refusal in it stays the refusal, never sent again by itself.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../tools/host", () => ({
  openToolHost: (projectId: string) => ({
    projectId,
    ready: Promise.resolve(),
    has: () => false,
    run: vi.fn(),
    store: () => null,
  }),
}));
vi.mock("./transcriptFile", () => ({
  loadClientSession: vi.fn(),
  persistSession: vi.fn(),
  persistSessionSoon: vi.fn(),
  persistSessionNow: vi.fn(async () => true),
}));
vi.mock("../api/agentEvents", async (io) => ({
  ...(await io<typeof import("../api/agentEvents")>()),
  recordTurnStart: vi.fn(),
  recordTurnEnd: vi.fn(),
  flushAgentEvents: vi.fn(async () => {}),
}));
vi.mock("../api/usage", async (io) => ({
  ...(await io<typeof import("../api/usage")>()),
  markOverLimit: vi.fn(),
}));

import { setApiBase } from "../api/config";
import { resetHistoryModeSupport, useChat } from "./chat";
import { useEditor } from "./editor";

const server = "http://127.0.0.1:8000";
const chat = () => useChat.getState();
const lastTurn = () => chat().turns.at(-1)!;
const errorsShown = () => lastTurn().parts.filter((p) => p.kind === "error");
/** The words the turn holds as text, its previews left out. */
const texts = () =>
  (lastTurn().parts as ReadonlyArray<{ kind: string; text?: string; partial?: boolean }>)
    .filter((p) => p.kind === "text" && !p.partial)
    .map((p) => p.text);
/** Long after any retry could have gone. */
const AGES = 3_600_000;

const frame = (event: string, data: unknown) =>
  `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
const streamed = (body: ReadableStream<Uint8Array> | string) =>
  new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } });
const answer = (final_text: string) => ({
  kind: "text",
  final_text,
  finish_reason: "stop",
  pending_calls: [],
  history_mode: "client",
  provider_snapshot: {},
  usage: { credits: 1, input_tokens: 110, output_tokens: 20 },
});
const creditRefusal = {
  kind: "error",
  credit_limit: { error: "credit_limit_reached", scope: "global", remaining: 0 },
  error: "credit limit reached",
  pending_calls: [],
  final_text: "The answer stopped here.",
  usage: {},
};

/** A round whose words and result all arrive, on a connection that stays open until `drop` fails it. */
function answeredThenDropped(result: { final_text: string }) {
  let open!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      open = c;
      c.enqueue(
        new TextEncoder().encode(
          frame("delta", { kind: "text", text: result.final_text }) + frame("result", result),
        ),
      );
    },
  });
  return {
    response: streamed(body),
    drop: () => open.error(new TypeError("network connection reset")),
  };
}

/** The server: each request to the round stream takes the next answer; anything else is refused. */
function serverAnswers(answers: Array<() => Response>): unknown[] {
  const requests: unknown[] = [];
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    if (url !== `${server}/inference/stream`) throw new Error(`no request may go to ${url}`);
    requests.push(JSON.parse(String(init?.body)));
    const next = answers.shift();
    if (!next) throw new Error("the server was asked for one round more than it answers");
    return next();
  });
  return requests;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  setApiBase(server);
  resetHistoryModeSupport();
  useEditor.setState({ projectId: "p1", store: null, timeline: null, reload: async () => {} });
  useChat.setState({
    projectId: "p1",
    transcriptId: "chat-1",
    turns: [],
    pending: null,
    pendingMentions: [],
    streaming: false,
    closing: false,
    switching: false,
    error: null,
    canRetry: false,
    session: null,
    providerSnapshot: null,
    compacting: null,
    contextEstimate: null,
    contextMarks: null,
    mode: "autopilot",
    model: "gpt-6-luna",
    effort: "medium",
  });
});
afterEach(async () => {
  await chat().stop();
  vi.useRealTimers();
  setApiBase(null);
});

describe("the connection fails after the round's whole answer arrived", () => {
  it.each([
    ["Auto", "autopilot"],
    ["Ask", "default"],
  ] as const)(
    "in %s: the answer stays, no failure or Try again shows, and the round is never sent again",
    async (_mode, mode) => {
      chat().setControls({ mode });
      const reply = "The opening shot is a slow push in.";
      const first = answeredThenDropped(answer(reply));
      const requests = serverAnswers([
        () => first.response,
        () => streamed(frame("result", answer("A second answer, paid for again."))),
      ]);

      const sent = chat().send("Explain the opening shot.");
      await vi.advanceTimersByTimeAsync(0);
      expect(requests).toHaveLength(1);
      first.drop();
      await sent;
      await vi.advanceTimersByTimeAsync(AGES);

      expect(requests).toHaveLength(1);
      expect(lastTurn().status).toBe("done");
      expect(texts()).toEqual([reply]);
      expect(errorsShown()).toEqual([]);
      expect(chat()).toMatchObject({ streaming: false, error: null, canRetry: false });
    },
  );

  it("a credit refusal stays the refusal, with the words it showed, and nothing is sent again", async () => {
    const first = answeredThenDropped(creditRefusal);
    const requests = serverAnswers([
      () => first.response,
      () => new Response(JSON.stringify({ detail: creditRefusal.credit_limit }), { status: 402 }),
    ]);

    const sent = chat().send("Explain the opening shot.");
    await vi.advanceTimersByTimeAsync(0);
    first.drop();
    await sent;
    await vi.advanceTimersByTimeAsync(AGES);

    expect(requests).toHaveLength(1);
    expect(lastTurn().status).toBe("error");
    expect(texts()).toEqual(["The answer stopped here."]);
    expect(errorsShown()).toEqual([expect.objectContaining({ code: "credit_limit" })]);
    expect(chat()).toMatchObject({ streaming: false, canRetry: false });
  });
});
