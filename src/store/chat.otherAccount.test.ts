// What waits for its person in the chat (the card that asks before a paid call, "Continue", "Try again") is the request
// of the account it was asked for (art-daddy/backlog#224). When someone else signs in while it waits, it ends there: it
// is never run, sent or paid for in their name, whatever is pressed, and whether or not the server has confirmed them
// yet.
//
// The real store, loop, model client and send run; the network, the disk and the tool host are stand-ins. What is
// checked is what the server receives, under whose name, and what the person sees.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { setClerkTokenProvider, verifyAccess } from "../api/auth";
import { identityChanged } from "../api/identity";
import { __testing as gate, holdUntilVerified, type Work } from "../api/sessionGate";
import { nameOn, tokenFor } from "../test/signInKit";
import { useAuth } from "./auth";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

/** The words of a file the assistant asked about: still being made until a test says they are ready. */
const speech = vi.hoisted(() => ({ words: new Promise<{ ok: true }>(() => {}) }));

vi.mock("../tools/host", async () => {
  const { authedFetch } = await import("../api/auth");
  const { apiBase } = await import("../api/config");
  const { owned } = await import("../api/sessionGate");
  return {
    openToolHost: (projectId: string) => ({
      projectId,
      ready: Promise.resolve(),
      // Without get_project_state the app's own read of the project is skipped: every run here is a call the model made.
      has: (name: string) => name !== "get_project_state",
      // What the network sees of a paid tool: one request, of whoever the call is said to be.
      run: async (name: string, _args: unknown, options?: { work?: Work }) => {
        if (name === "video_ask")
          await authedFetch(`${apiBase()}/ai/video`, owned(options?.work, { method: "POST" }));
        if (name === "inspect_media") {
          // As the real tool does while a file's words are being made: the assistant is to be woken for them.
          const { registerPendingWords, wakeTargetOf } = await import("./speechWakeHost");
          const ctx = { store: { projectDir: "C:/p224" }, ...options } as never;
          registerPendingWords(wakeTargetOf(ctx, "src-talk", "m_1")!, "m_1", 30, speech.words);
        }
        return { ok: true };
      },
      store: () => null,
    }),
  };
});
vi.mock("../agent/attachments", () => ({ collectInferenceAttachments: vi.fn(async () => []) }));
vi.mock("./transcriptFile", () => ({
  loadClientSession: vi.fn(),
  persistSession: vi.fn(),
  persistSessionSoon: vi.fn(),
  persistSessionNow: vi.fn(async () => true),
}));

import { CONTINUE_CAPS } from "../agent/loop";
import { disposeChatStore, getChatStore, resetHistoryModeSupport } from "./chat";
import type { Turn } from "./chatTranscript";
import { useEditor } from "./editor";
import { __resetJobNotes, SETTLE_WINDOW_MS } from "./jobNotes";
import { __resetWakeHost } from "./speechWakeHost";
import { loadClientSession } from "./transcriptFile";

type Part = Record<string, unknown>;

const PID = "p224";
/** The session the app holds. */
let token = "";
/** Everything paid for that the server received: its path, and whom the token on it names. */
let received: string[] = [];
/** The body of every round it received. */
let rounds: Any[] = [];
/** What it answers each round with; a number is that error. */
let script: Array<Part | number> = [];

const round = (fields: Part): Part => ({
  kind: "text",
  pending_calls: [],
  final_text: "",
  error: "",
  finish_reason: "stop",
  usage: {},
  provider_snapshot: {},
  history_mode: "client",
  ...fields,
});
const calls = (...names: string[]): Part =>
  round({
    kind: "tool_calls",
    finish_reason: "tool_calls",
    pending_calls: names.map((name, i) => ({ call_id: `call_${i + 1}`, name, arguments: {} })),
  });
const sse = (result: Part): Response =>
  new Response(`event: result\ndata: ${JSON.stringify(result)}\n\n`, {
    status: 200,
    headers: { "Content-Type": "text/event-stream" },
  });

const chat = () => getChatStore(PID).getState();
const last = () => chat().turns.at(-1)!;
const notices = () => last().parts.flatMap((p) => (p.kind === "notice" ? [p.text] : []));
/** Long enough for anything that was going to be sent to have been. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 30));

/** `account` signs in while the app runs (a sign-in link does that over an open editor). The server has confirmed them,
 *  or has yet to be asked: the first request that needs the session has it checked then. */
async function signsIn(account: string, how: "confirmed" | "not yet confirmed", nth = 1) {
  identityChanged();
  token = tokenFor(account, nth);
  if (how === "confirmed") await verifyAccess();
}

beforeEach(async () => {
  received = [];
  rounds = [];
  script = [];
  resetHistoryModeSupport();
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const { pathname } = new URL(String(input));
      if (pathname === "/auth/verify") return new Response('{"ok":true}', { status: 200 });
      if (!/^\/(ai|inference)\//.test(pathname)) return new Response("{}", { status: 200 });
      received.push(`${pathname} ${nameOn(init)}`);
      if (pathname !== "/inference/stream") return new Response("{}", { status: 200 });
      rounds.push(JSON.parse(String(init?.body)));
      const next = script.shift() ?? round({ final_text: "Done." });
      return typeof next === "number" ? new Response("{}", { status: next }) : sse(next);
    }),
  );
  setClerkTokenProvider(async () => token);
  useAuth.setState({ status: "unlocked", hasStoredSession: true });
  token = tokenFor("user_a");
  holdUntilVerified();
  await verifyAccess();

  useEditor.setState({
    projectId: PID,
    store: { projectDir: "C:/p224", writeProjectText: vi.fn() } as Any,
    timeline: null,
  });
  disposeChatStore(PID);
  (loadClientSession as Any).mockResolvedValue({
    requests: [],
    transcriptId: "tx",
    session: null,
    providerSnapshot: null,
  });
  await chat().load(PID);
  getChatStore(PID).setState({ mode: "default" });
});
afterEach(async () => {
  await settle();
  disposeChatStore(PID);
  __resetWakeHost();
  __resetJobNotes();
  gate.reset();
  setClerkTokenProvider(null);
  useAuth.setState({ status: "checking", account: null, profile: null, hasStoredSession: false });
  vi.unstubAllGlobals();
});

describe("a card that asks before a paid call, when someone else signs in", () => {
  /** The model asked to look at a clip, which is paid for; its card is up and nothing has run. */
  async function cardUp(): Promise<void> {
    script = [calls("video_ask"), round({ final_text: "It is a beach." })];
    await chat().send("what is in the beach clip?");
    await settle();
    expect(chat().pending?.map((p) => p.name)).toEqual(["video_ask"]);
    expect(received).toEqual(["/inference/stream user_a"]);
    received = [];
  }

  it("ends as not approved once they are confirmed: the card goes, the reply says why, and Allow does nothing", async () => {
    await cardUp();
    await signsIn("user_b", "confirmed");
    await chat().approve("call_1");
    await settle();
    expect(received).toEqual([]);
    expect(chat().pending ?? []).toEqual([]);
    expect(chat().streaming).toBe(false);
    expect(last().status).toBe("done");
    expect(notices()).toEqual(["Another account signed in, so I did not run this."]);
  });

  it("tells the model that the call did not run and why, with the next message", async () => {
    await cardUp();
    await signsIn("user_b", "confirmed");
    await chat().send("cut the first five seconds");
    await settle();
    expect(received).toEqual(["/inference/stream user_b"]);
    // The model is shown the call with its answer in the chat's history, the once.
    const answers = rounds
      .at(-1)
      .transcript.requests.flatMap((r: Any) => r.response)
      .filter((p: Any) => p.kind === "tool_result");
    expect(answers).toHaveLength(1);
    expect(answers[0]).toMatchObject({
      call_id: "call_1",
      model_result: { ok: false, not_run: true },
    });
    expect(answers[0].model_result.reason).toMatch(
      /^not approved: another account signed in .*nothing was spent/,
    );
    expect(rounds.at(-1).round_input.tool_results).toBeUndefined();
  });

  it.each([
    ["Allow", () => chat().approve("call_1")],
    ["Deny", () => chat().deny(undefined, "call_1")],
  ])(
    "sends nothing in their name when %s is pressed while their sign-in is being checked",
    async (_, press) => {
      await cardUp();
      await signsIn("user_b", "not yet confirmed");
      await press();
      await settle();
      expect(received).toEqual([]);
      expect(chat().streaming).toBe(false);
    },
  );

  it("stays up when the same account signs in again, and Allow runs it with their new session", async () => {
    await cardUp();
    await signsIn("user_a", "confirmed", 2);
    expect(chat().pending?.map((p) => p.name)).toEqual(["video_ask"]);
    await chat().approve("call_1");
    await settle();
    expect(received).toEqual(["/ai/video user_a (token 2)", "/inference/stream user_a (token 2)"]);
    expect(last().status).toBe("done");
  });
});

describe("the wake for words that were not ready, when someone else signed in meanwhile", () => {
  it("is not sent in their name, and comes once the account that asked has signed in again", async () => {
    let land!: () => void;
    speech.words = new Promise((resolve) => (land = () => resolve({ ok: true })));
    script = [calls("inspect_media"), round({ final_text: "The words are not ready yet." })];
    await chat().send("what is said in the interview?");
    await settle();
    await signsIn("user_b", "confirmed");
    await chat().send("add a title");
    await settle();
    received = [];

    land();
    await new Promise((resolve) => setTimeout(resolve, SETTLE_WINDOW_MS + 100));
    expect(received).toEqual([]);

    await signsIn("user_a", "confirmed", 2);
    await settle();
    expect(received).toEqual(["/inference/stream user_a (token 2)"]);
  });
});

describe("a reply that waits for its person to go on, when someone else signs in", () => {
  /** A chat with enough in it for a compaction to have something to summarise. */
  const before = (): Turn[] =>
    [1, 2, 3].map((n) => ({
      id: `t${n}`,
      userText: `Read interview ${n}.`,
      attachments: [],
      status: "done",
      parts: [{ kind: "text", text: `word${n} `.repeat(12_000) }],
    }));

  const WAITS = {
    /** It stopped after as many steps as it takes before it checks in ("continue to iterate?"). */
    Continue: async () => {
      script = [calls(...Array.from({ length: CONTINUE_CAPS.default }, () => "add_track"))];
      await chat().send("add the tracks");
      await settle();
      expect(chat().canContinue).toBe(true);
    },
    /** The server failed its round, and it offers to send it again. */
    "Try again": async () => {
      getChatStore(PID).setState({ turns: before() });
      script = [500];
      await chat().send("add a title");
      await settle();
      expect(chat().canRetry).toBe(true);
    },
  };
  const PRESSES = [
    ["Continue", "Continue", () => chat().continueRun()],
    ["Try again", "Try again", () => chat().retry()],
    ["Try again", "Compact and retry", () => chat().compactAndRetry()],
  ] as const;

  it.each(PRESSES)(
    "%s goes once they are confirmed, the chat says why, and %s sends nothing",
    async (waits, _, press) => {
      await WAITS[waits]();
      received = [];
      await signsIn("user_b", "confirmed");
      await press();
      await settle();
      expect(received).toEqual([]);
      expect(chat()).toMatchObject({ canContinue: false, canRetry: false, streaming: false });
      expect(chat().error).toBe(
        "Another account signed in, so this reply was ended. Nothing more was sent for it.",
      );
    },
  );

  it.each(PRESSES)(
    "(%s) %s sends nothing in their name while their sign-in is being checked",
    async (waits, _, press) => {
      await WAITS[waits]();
      received = [];
      await signsIn("user_b", "not yet confirmed");
      await press();
      await settle();
      expect(received).toEqual([]);
      expect(chat().streaming).toBe(false);
    },
  );

  it.each(PRESSES)(
    "(%s) %s goes on for the same account when it signs in again",
    async (waits, _, press) => {
      await WAITS[waits]();
      received = [];
      await signsIn("user_a", "confirmed", 2);
      await press();
      await settle();
      expect(received.length).toBeGreaterThan(0);
      expect(received.every((sent) => sent.endsWith(" user_a (token 2)"))).toBe(true);
    },
  );
});
