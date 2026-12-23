// Auto never sends more than its 3 retries of a turn, however the person's clicks and the failures fall (review of #247,
// round 2; art-daddy/backlog#899). Through the REAL store, loop and stream reader: only the network, the tools, the disk
// and the clock are faked. What is checked is when the server is sent each request, and what the person is left with:
//
//   - one round of a turn is out at a time: a late Allow for a call Auto already ran sends nothing (its card is gone, and
//     the loop runs one drive at a time: art-daddy/backlog#738), so each failure's own wait sends, 2, 5 and 10 s after
//     it, and never a 4th (the review's replay, where that Allow sent a second round, can no longer happen);
//   - any run of failures with waits, a late Allow on an approval card, Ask, Auto, Stop and Try again in between: at most
//     3 requests Auto sends by itself in the turn, each exactly its wait after the newest failure with nothing calling
//     it off between (a wait called off or replaced never sends), and the turn always ends where the person can act;
//   - the cap holds where the retry is sent, even when a wait is offered for a 4th;
//   - a round that answers starts Auto's count again, and a failure Auto does not try again ends the turn on that
//     failure alone, with no wait left.
import fc from "fast-check";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

/** How long each tool takes, and a wait Auto is offered for every retry (null: the real table). */
const fake = vi.hoisted(() => ({ toolMs: 0, everyWait: null as number | null }));

vi.mock("../tools/host", () => ({
  openToolHost: (projectId: string) => ({
    projectId,
    ready: Promise.resolve(),
    has: (name: string) => name === "video_ask",
    run: async (_name: string, args: { media_ref: string }) => {
      if (fake.toolMs) await new Promise<void>((resolve) => setTimeout(resolve, fake.toolMs));
      return { ok: true, response: `A close-up in ${args.media_ref}.`, timing: "source_seconds" };
    },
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
vi.mock("../agent/autoRetry", async (io) => {
  const real = await io<typeof import("../agent/autoRetry")>();
  return {
    ...real,
    autoRetryWait: (...args: Parameters<typeof real.autoRetryWait>) =>
      fake.everyWait !== null && args[2] === "autopilot"
        ? fake.everyWait
        : real.autoRetryWait(...args),
  };
});

import { AUTO_RETRIES, AUTO_RETRY_WAITS_MS } from "../agent/autoRetry";
import { setApiBase } from "../api/config";
import { resetHistoryModeSupport, useChat } from "./chat";
import { useEditor } from "./editor";
import { resetLiveWait, useLiveWait } from "./liveWait";

const endpoint = "http://127.0.0.1:8000";
const chat = () => useChat.getState();
const sse = (dto: unknown) =>
  new Response(`event: result\ndata: ${JSON.stringify(dto)}\n\n`, {
    headers: { "Content-Type": "text/event-stream" },
  });
const envelope = { history_mode: "client", provider_snapshot: {}, final_text: "" };
const calls = ["a", "b"].map((id) => ({
  call_id: id,
  name: "video_ask",
  arguments: { media_ref: `media_clip_${id}`, prompt: "Describe the opening shot." },
}));
/** The model asks to look at both clips: in Ask, each waits for the person's Allow. */
const lookAtBoth = () =>
  sse({
    ...envelope,
    kind: "tool_calls",
    finish_reason: "tool_calls",
    pending_calls: calls,
    usage: { credits: 1 },
  });
/** The AI service's own failure of a round, by its code. */
const failedRound = (code: string) =>
  sse({
    ...envelope,
    kind: "error",
    error_code: code,
    error: "The AI provider had a problem and did not finish.",
    pending_calls: [],
    usage: {},
  });

function freshChat(mode: "autopilot" | "default" = "default") {
  setApiBase(endpoint);
  resetHistoryModeSupport();
  resetLiveWait();
  useEditor.setState({ projectId: "p1", store: null, timeline: null, reload: async () => {} });
  useChat.setState({
    projectId: "p1",
    transcriptId: "chat-1",
    turns: [],
    pending: null,
    streaming: false,
    closing: false,
    switching: false,
    session: null,
    providerSnapshot: null,
    error: null,
    canRetry: false,
    canContinue: false,
    mode,
  });
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  fake.toolMs = 0;
  fake.everyWait = null;
  freshChat();
});
afterEach(async () => {
  await chat().stop();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  setApiBase(null);
});

it("a late Allow for a call Auto already ran sends nothing: each failure's own wait sends, 2, 5 and 10 s after it, and never a 4th", async () => {
  fake.toolMs = 400;
  const start = Date.now();
  const postTimes: number[] = [];
  const outputIds: string[][] = [];
  const historyCalls: string[][] = [];
  const historyOutputs: string[][] = [];
  const extraPaidRounds: number[] = [];
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    if (url !== `${endpoint}/inference/stream`) throw new Error(`unexpected fake route: ${url}`);
    const body = JSON.parse(String(init?.body));
    postTimes.push(Date.now() - start);
    outputIds.push(
      body.round_input.tool_results?.map((row: { call_id: string }) => row.call_id) ?? [],
    );
    const parts: Array<{ kind: string; call_id: string }> =
      body.transcript.requests.at(-1)?.response ?? [];
    historyCalls.push(parts.filter((p) => p.kind === "tool_call").map((p) => p.call_id));
    historyOutputs.push(parts.filter((p) => p.kind === "tool_result").map((p) => p.call_id));
    const request = postTimes.length;
    if (request === 1) return lookAtBoth();
    // The first failure is slow to arrive; Auto's first retry's answer comes later still.
    if (request === 2) await new Promise<void>((finish) => setTimeout(finish, 400));
    if (request === 3) await new Promise<void>((finish) => setTimeout(finish, 1_000));
    if (request > 3) await new Promise<void>((finish) => setTimeout(finish, 100));
    if (request > 6) {
      extraPaidRounds.push(request);
      return sse({
        ...envelope,
        kind: "text",
        finish_reason: "stop",
        pending_calls: [],
        final_text: "Both open on a close-up.",
        usage: { credits: 1, input_tokens: 110, output_tokens: 20 },
      });
    }
    return failedRound("provider_unavailable");
  });

  await chat().send("Compare the opening shots of my two imported clips.");
  expect(chat().pending?.map((p) => p.call_id)).toEqual(["a", "b"]);
  chat().setControls({ mode: "autopilot" });
  const allowA = chat().approve("a");
  await vi.advanceTimersByTimeAsync(500);
  expect(postTimes).toHaveLength(2); // both tools finished; the model's reply is still on its way
  // Auto ran b with a: its card went when it started, so nothing is left to allow.
  expect(chat().pending ?? []).toEqual([]);
  const allowB = chat().approve("b");
  await vi.advanceTimersByTimeAsync(1_500);
  await Promise.all([allowA, allowB]);
  // Both of the person's Allows have ended, and the late one sent nothing: what follows went by itself.
  expect(outputIds).toEqual([[], ["a", "b"]]);

  await vi.advanceTimersByTimeAsync(30_000);
  // Every round after the tools sends the chat as it is: each call and its output exactly once.
  for (const recorded of [...historyCalls.slice(1), ...historyOutputs.slice(1)]) {
    expect(recorded).toEqual(["a", "b"]);
  }
  expect(extraPaidRounds, `paid requests beyond the retry cap; POST offsets: ${postTimes}`).toEqual(
    [],
  );
  // One round at a time: the failure at 0.8 s sends its retry 2 s later, and each failure after it 5 and 10 s later.
  expect(postTimes).toEqual([0, 400, 2_800, 8_800, 18_900]);
  expect(chat().turns.at(-1)?.status).toBe("error");
  expect(chat().streaming).toBe(false);
});

/** What the person does next: let time pass (ms), Allow the second card (late, once Auto ran it), pick Ask or Auto,
 *  Stop, or Try again. */
type Step = number | "allowB" | "ask" | "auto" | "stop" | "tryAgain";
/** How the server fails a round after the first, and how long its answer takes. */
type Outcome = { code: "provider_unavailable" | "http_500" | "content_policy"; ms: number };
type Post = { kind: "post"; n: number; at: number; auto: boolean };
type Fail = { kind: "fail"; n: number; at: number; mode: string };
type Entry = Post | Fail | { kind: "person"; what: string; at: number };

/** The server's answer comes `ms` later, unless the request is called off first. */
function answerAfter(ms: number, signal?: AbortSignal | null): Promise<void> {
  return new Promise((resolve, reject) => {
    const off = () => reject(new DOMException("The request was called off.", "AbortError"));
    if (signal?.aborted) return off();
    if (!ms) return resolve();
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        off();
      },
      { once: true },
    );
  });
}

/** One turn: the person asks, the model wants to look at both clips, the person allows the first (in Auto when
 *  `autoFirst`), then does `steps`. Every round after the first fails as `outcomes` say, in turn. */
async function journey(autoFirst: boolean, steps: Step[], outcomes: Outcome[]) {
  await chat().stop();
  vi.clearAllTimers();
  freshChat();
  const start = Date.now();
  const now = () => Date.now() - start;
  const log: Entry[] = [];
  const strays: string[] = [];
  const thrown: unknown[] = [];
  const actions: Promise<void>[] = [];
  let person = false;
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    if (url !== `${endpoint}/inference/stream`) {
      strays.push(url);
      throw new Error(`unexpected fake route: ${url}`);
    }
    const n = log.filter((e) => e.kind === "post").length + 1;
    log.push({ kind: "post", n, at: now(), auto: !person });
    if (n === 1) return lookAtBoth();
    const { code, ms } = outcomes[(n - 2) % outcomes.length];
    await answerAfter(ms, init?.signal);
    log.push({ kind: "fail", n, at: now(), mode: chat().mode });
    return code === "http_500" ? new Response("", { status: 500 }) : failedRound(code);
  });
  /** The person does something now: what it sends at once is theirs; what goes later went by itself. */
  const byPerson = async (what: string, act: () => unknown) => {
    log.push({ kind: "person", what, at: now() });
    person = true;
    actions.push(
      Promise.resolve()
        .then(act)
        .then(
          () => {},
          (e) => void thrown.push(e),
        ),
    );
    await vi.advanceTimersByTimeAsync(0);
    person = false;
  };

  await byPerson("send", () => chat().send("Compare the opening shots of my two imported clips."));
  if (autoFirst) await byPerson("auto", () => chat().setControls({ mode: "autopilot" }));
  await byPerson("allowA", () => chat().approve("a"));
  for (const s of steps) {
    if (typeof s === "number") await vi.advanceTimersByTimeAsync(s);
    else if (s === "allowB") await byPerson(s, () => chat().approve("b"));
    else if (s === "ask") await byPerson(s, () => chat().setControls({ mode: "default" }));
    else if (s === "auto") await byPerson(s, () => chat().setControls({ mode: "autopilot" }));
    else if (s === "stop") await byPerson(s, () => chat().stop());
    else await byPerson(s, () => chat().retry());
  }
  // Long after anything still out or waiting could have come back.
  await vi.advanceTimersByTimeAsync(120_000);
  await Promise.all(actions);

  const said = JSON.stringify(log);
  expect(strays, said).toEqual([]);
  expect(thrown, said).toEqual([]);
  const auto = log.filter((e): e is Post => e.kind === "post" && e.auto);
  expect(
    auto.length,
    `more than ${AUTO_RETRIES} retries went by themselves: ${said}`,
  ).toBeLessThanOrEqual(AUTO_RETRIES);
  auto.forEach((post, k) => {
    // Each is the newest failure's own retry: in Auto, exactly its wait after that failure, with no Ask or Stop between.
    const before = log.slice(0, log.indexOf(post));
    const fail = before.filter((e): e is Fail => e.kind === "fail").at(-1);
    expect(fail, `request ${post.n} went by itself after no failure: ${said}`).toBeDefined();
    if (!fail) return;
    expect(fail.mode, `request ${post.n}: ${said}`).toBe("autopilot");
    const between = before.slice(before.indexOf(fail) + 1);
    expect(
      between.filter((e) => e.kind === "person" && (e.what === "ask" || e.what === "stop")),
      `request ${post.n} went after it was called off: ${said}`,
    ).toEqual([]);
    expect(post.at - fail.at, `request ${post.n}, retry ${k + 1}: ${said}`).toBe(
      AUTO_RETRY_WAITS_MS[k],
    );
  });
  // The turn ends where the person can act: nothing left running or waiting, and what it ended on shown.
  const s = chat();
  const turn = s.turns.at(-1);
  expect(s.streaming, said).toBe(false);
  expect(useLiveWait.getState().retry, said).toBeNull();
  expect(["done", "error", "awaiting"], said).toContain(turn?.status);
  if (turn?.status === "awaiting") expect(s.pending?.length, said).toBeGreaterThan(0);
  if (turn?.status === "error")
    expect(
      turn.parts.some((p) => p.kind === "error"),
      said,
    ).toBe(true);
}

it("whatever the person does while rounds fail, Auto sends at most 3 retries, each the newest failure's own, and the turn ends where the person can act", async () => {
  const wait = fc.constantFrom(100, 500, 1_000, 2_000, 3_000, 5_000, 10_000);
  const step: fc.Arbitrary<Step> = fc.oneof(
    { arbitrary: wait, weight: 5 },
    { arbitrary: fc.constant<Step>("allowB"), weight: 2 },
    { arbitrary: fc.constant<Step>("ask"), weight: 1 },
    { arbitrary: fc.constant<Step>("auto"), weight: 1 },
    { arbitrary: fc.constant<Step>("stop"), weight: 1 },
    { arbitrary: fc.constant<Step>("tryAgain"), weight: 2 },
  );
  const outcome: fc.Arbitrary<Outcome> = fc.record({
    code: fc.oneof(
      { arbitrary: fc.constant("provider_unavailable" as const), weight: 4 },
      { arbitrary: fc.constant("http_500" as const), weight: 2 },
      { arbitrary: fc.constant("content_policy" as const), weight: 1 },
    ),
    ms: fc.constantFrom(0, 100, 400, 1_000, 2_500, 6_000),
  });
  const passing = (ms: number): Outcome => ({ code: "provider_unavailable", ms });
  const examples: [boolean, Step[], Outcome[]][] = [
    // The review's replay: the second card allowed late, while the round Auto sent is out. That Allow used to send a
    // second round whose failure took the first one's place; Auto already ran the call, so now it sends nothing.
    [true, [100, "allowB", 10_000], [passing(400), passing(1_000), passing(100)]],
    // Stop while the first Allow's round is still out: it fails after the Stop, and Try again then carries on the same
    // count (it never starts a fresh 3).
    [
      true,
      ["allowB", 2_000, 500, "stop", 4_000, "tryAgain"],
      [passing(6_000), passing(0), passing(0), passing(0)],
    ],
    // Ask calls the wait off: that retry was never sent, so it is not one of the 3.
    [true, ["allowB", 1_000, "ask", "auto", "tryAgain"], [passing(0)]],
  ];
  await fc.assert(
    fc.asyncProperty(
      fc.boolean(),
      fc.array(step, { maxLength: 10 }),
      fc.array(outcome, { minLength: 1, maxLength: 8 }),
      journey,
    ),
    { numRuns: 100, seed: 20261220, endOnFailure: true, examples },
  );
}, 300_000);

it("the cap holds where Auto sends: a wait offered for a 4th retry sends nothing, and the failure shows with Try again", async () => {
  fake.everyWait = 1_000;
  freshChat("autopilot");
  const start = Date.now();
  const postTimes: number[] = [];
  vi.stubGlobal("fetch", async (url: string) => {
    if (url !== `${endpoint}/inference/stream`) throw new Error(`unexpected fake route: ${url}`);
    postTimes.push(Date.now() - start);
    return failedRound("provider_unavailable");
  });

  await chat().send("Make the title pop.");
  await vi.advanceTimersByTimeAsync(60_000);
  expect(postTimes).toEqual([0, 1_000, 2_000, 3_000]);
  const turn = chat().turns.at(-1)!;
  expect(turn.status).toBe("error");
  expect(turn.parts.filter((p) => p.kind === "error")).toHaveLength(1);
  expect(chat().streaming).toBe(false);
  expect(chat().canRetry).toBe(true);
  expect(useLiveWait.getState().retry).toBeNull();
});

/** The round Auto sent is out when the person allows the second card late. Auto already ran that call, so the Allow sends
 *  nothing and one round of the turn is out at a time. Each round after the first answers as `round` says. */
async function lateAllow(round: (request: number) => Promise<Response>): Promise<number[]> {
  const start = Date.now();
  const postTimes: number[] = [];
  vi.stubGlobal("fetch", async (url: string) => {
    if (url !== `${endpoint}/inference/stream`) throw new Error(`unexpected fake route: ${url}`);
    postTimes.push(Date.now() - start);
    return postTimes.length === 1 ? lookAtBoth() : round(postTimes.length);
  });
  await chat().send("Compare the opening shots of my two imported clips.");
  chat().setControls({ mode: "autopilot" });
  const allowA = chat().approve("a");
  await vi.advanceTimersByTimeAsync(0);
  const allowB = chat().approve("b");
  await vi.advanceTimersByTimeAsync(1_500);
  await Promise.all([allowA, allowB]);
  return postTimes;
}

it("a round that answers starts Auto's count again: each failure's own wait sends, and never a 4th in a row", async () => {
  const postTimes = await lateAllow(async (request) => {
    await answerAfter(request === 2 ? 400 : request === 3 ? 1_000 : 100);
    if (request !== 3) return failedRound("provider_unavailable");
    // Auto's first retry answers: the model takes one more look.
    return sse({
      ...envelope,
      kind: "tool_calls",
      finish_reason: "tool_calls",
      pending_calls: [
        {
          ...calls[0],
          call_id: "c",
          arguments: { media_ref: "media_clip_c", prompt: "Describe the closing shot." },
        },
      ],
      usage: { credits: 1 },
    });
  });
  await vi.advanceTimersByTimeAsync(60_000);
  // The late Allow sent nothing. The failure at 0.4 s is tried again 2 s later; that retry answers at 3.4 s and Auto runs
  // the new look at once; its failure (3.5 s) starts the count again: 2, 5 and 10 s after each failure, and no 4th.
  expect(postTimes).toEqual([0, 0, 2_400, 3_400, 5_500, 10_600, 20_700]);
  expect(chat().turns.at(-1)?.status).toBe("error");
  expect(chat().streaming).toBe(false);
});

it("a failure Auto does not try again ends the turn on it alone: no wait is left, and Try again is offered", async () => {
  const postTimes = await lateAllow(async (request) => {
    await answerAfter(request === 2 ? 400 : 1_000);
    return failedRound(request === 2 ? "provider_unavailable" : "content_policy");
  });
  // The failure at 0.4 s is tried again 2 s later; that retry fails at 3.4 s on what Auto does not try again.
  await vi.advanceTimersByTimeAsync(2_000);
  const ended = chat().turns.at(-1);
  expect(chat().streaming).toBe(false);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(postTimes).toEqual([0, 0, 2_400]);
  expect(chat().turns.at(-1)).toEqual(ended);
  expect(ended?.status).toBe("error");
  expect(ended?.parts.filter((p) => p.kind === "error")).toEqual([
    expect.objectContaining({ error_code: "content_policy" }),
  ]);
  expect(chat().canRetry).toBe(true);
  expect(useLiveWait.getState().retry).toBeNull();
});
