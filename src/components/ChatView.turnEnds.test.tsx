// How a reply that did not end with a whole answer reads, once three changes meet in the chat: a call Stop did not end
// is answered as one that may have run and nothing spins once nothing runs, and a card a new message replaced says its
// call was not run (#238); a reply that stops part-way keeps the words the person read, and a reply cut at its length
// limit says so (#240); a card the app closed on says so after the reopen (#233); all on top of the one reader of
// refusals for credits (#246). Each case is the person's view of one ending: a stopped turn, a replaced card before and
// after a reopen, a capped reply, an out-of-credits end after words were shown. Driven through the real chat view, the
// real chat store, the real turn runner, the app's real project open and close and the real chat file over an in-memory
// disk; what is asserted is what the chat shows, what is saved and read back, what ran and what the model was sent. The
// tools, the model and the balance are stubs (one case reads the server's frames through the real stream reader, from a
// stubbed fetch): nothing here is paid for and no request leaves the test.
import { act, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  runs: [] as { name: string; args: Record<string, unknown> }[],
  /** While set, a tool that runs waits for it, and does not hear Stop. */
  hold: null as Promise<void> | null,
  store: null as unknown,
  /** The open project's folder. */
  dir: "",
  /** The real balance read (src/api/usage.ts), for the case that reads one from a stubbed /usage. */
  readBalance: null as null | (() => Promise<void>),
}));

vi.mock("../tools/host", () => ({
  openToolHost: vi.fn((id: string) => ({
    projectId: id,
    ready: Promise.resolve(),
    // Without get_project_state the app's own read of the project is skipped: every run counted is one the model asked for.
    has: (name: string) => name !== "get_project_state",
    run: vi.fn(async (name: string, args: Record<string, unknown>) => {
      h.runs.push({ name, args });
      if (h.hold) await h.hold;
      return { ok: true, answer: `ran ${name}` };
    }),
    store: () => h.store,
  })),
  closeToolHost: vi.fn(),
}));
vi.mock("../store/editor", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../store/editor")>()),
  activateEditorProject: vi.fn(async () => "loaded" as const),
  deactivateEditorProject: vi.fn(),
}));
vi.mock("../tools/dataRoot", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../tools/dataRoot")>()),
  projectDirFor: vi.fn(async () => h.dir),
}));
vi.mock("../agent/api", () => ({ inferRound: vi.fn(), inferRoundStreaming: vi.fn() }));
vi.mock("../agent/attachments", () => ({ collectInferenceAttachments: vi.fn(async () => []) }));
vi.mock("../lib/attention", () => ({ askForAttention: vi.fn(async () => undefined) }));
vi.mock("../agent/historyFrames", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agent/historyFrames")>()),
  historyAttachments: vi.fn(async () => []),
}));
vi.mock("../lib/desktop", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/desktop")>()),
  storeForProject: vi.fn(),
}));
vi.mock("../platform", () => ({
  platform: { name: "web", capabilities: { localTools: true, fileSystem: true } },
}));
vi.mock("../lib/files", () => ({ listProjectFiles: () => Promise.resolve([]) }));
vi.mock("../api/quote", () => ({ quoteHold: vi.fn() }));
vi.mock("../api/desktopAuth", () => ({ startDesktopSignIn: vi.fn() }));
// The balance is the real one; it is read from the server only where a case says so, from a stubbed /usage.
vi.mock("../api/usage", async (importOriginal) => {
  const real = await importOriginal<typeof import("../api/usage")>();
  h.readBalance = real.refreshUsage;
  return { ...real, refreshUsage: vi.fn(async () => {}) };
});

import { inferRoundStreaming } from "../agent/api";
import { CUT_LINE } from "../agent/cutReply";
import type { RoundResultDTO } from "../agent/types";
import { clearUsage } from "../api/usage";
import { notEnoughLeft } from "../billing/getMoreCredits";
import { useBilling } from "../billing/store";
import { GET_MORE_CREDITS } from "../lib/outOfCredits";
import { isNotRunAnswer, isStartedAnswer } from "../lib/stopped";
import { storeForProject } from "../lib/desktop";
import { makeProjectChildren } from "../project/documentRegistry";
import { asProjectId, newSessionId } from "../project/types";
import { useAuth } from "../store/auth";
import {
  activateChatProject,
  deactivateChatProject,
  quiesceChatProject,
  resetHistoryModeSupport,
  saveProjectSessionNow,
  useChat,
  whenChatQuiescent,
} from "../store/chat";
import { useEditor } from "../store/editor";
import { __resetJobNotes } from "../store/jobNotes";
import { notRunNotice } from "../store/replacedTurn";
import { flushPendingSession, SESSION_REL } from "../store/transcriptFile";
import { samples } from "../test/billingKit";
import { chatDisk, CHAT_DIR } from "../test/chatDisk";
import { releaseProjectLock } from "../tools/projectLock";
import { joinPath } from "../tools/store";
import ChatView from "./ChatView";
import { TopBarGetMoreCredits } from "./GetMoreCreditsButton";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

const OPEN = joinPath(CHAT_DIR, SESSION_REL);
const tick = () => new Promise<void>((r) => setTimeout(r, 0));
const settle = async () => {
  for (let i = 0; i < 10; i++) await tick();
};
const flush = () => flushPendingSession(CHAT_DIR);
const chat = () => useChat.getState();
const askedIds = () => chat().pending?.map((p) => p.call_id) ?? null;
const savedChat = (): Any => disk.fs.json(OPEN);

const GENERIC =
  "This reply was cut short: the app closed or the project was switched before it finished. Send a message to carry on.";
const LOOK_WAITED =
  "The app closed or the project was switched while this reply was waiting for your approval: Watch a video and answer a question about it. It did not run, and nothing was charged for it. Send a message to carry on.";
const waitedLines = () => screen.queryAllByText(/waiting for your approval/);
const cards = () => screen.queryAllByRole("button", { name: "Allow" });
/** Anything turning on screen: the line under a running turn, or a call's row while it runs. */
const spinners = () => [
  ...screen.queryAllByTestId("status-line"),
  ...document.querySelectorAll(".animate-spin"),
];
const stoppedRows = () => screen.queryAllByText(/ — stopped$/);
const notices = (count: number) => screen.queryAllByText(notRunNotice(count));

let disk: ReturnType<typeof chatDisk>;
let unhold: (() => void) | null = null;
/** What the model answers next, in order; then a plain "done". A round may first stream words (`deltas`), and may not
 *  end until Stop cancels its request (`hang`). */
type Round = RoundResultDTO & { deltas?: string[]; hang?: boolean };
let script: Round[];
/** Every model request the app made, as it was sent. */
let requests: Any[];

const call = (id: string, name: string, args: Record<string, unknown>, rationale = "") => ({
  call_id: id,
  name,
  arguments: args,
  rationale,
  reasoning_summary: [] as string[],
});
const look = (id = "call_1", rationale = "") =>
  call(id, "video_ask", { media_ref: "library/a.mp4", question: "Who is speaking?" }, rationale);
const find = (id = "call_2") =>
  call(id, "video_find_moment", { media_ref: "library/a.mp4", query: "the kite lifting off" });
const toolCalls = (...calls: ReturnType<typeof call>[]): RoundResultDTO =>
  ({ kind: "tool_calls", pending_calls: calls, usage: {} }) as Any;
const text = (t: string): RoundResultDTO => ({ kind: "text", final_text: t, usage: {} }) as Any;
/** The frame that ends a round in an error, carrying the server's copy of the text the round showed. */
const errorFrame = (error_code: string, final_text: string): Any => ({
  kind: "error",
  pending_calls: [],
  final_text,
  error: "The AI service had a problem.",
  ...(error_code ? { error_code } : {}),
  finish_reason: "",
  usage: {},
  provider_snapshot: {},
  history_mode: "client",
});

/** The parts of the chat's `i`-th reply: as the chat holds them, and as its file holds them. */
const heldParts = (i: number): Any[] => chat().turns[i].parts;
const savedParts = (i: number): Any[] => savedChat().requests[i].response ?? [];
/** The answers a list of parts holds for one call. */
const answersOf = (parts: Any[], id: string) =>
  parts.filter((p) => p.kind === "tool_result" && p.call_id === id);
/** How many times a text is said in what was sent to the model. */
const timesSent = (body: unknown, said: string) => JSON.stringify(body).split(said).length - 1;

function holdTools(): () => void {
  let release!: () => void;
  h.hold = new Promise<void>((r) => (release = r));
  unhold = () => release();
  return release;
}

/** The model asks for these calls (after streaming `deltas`), and the turn stops at their card. */
async function ask(calls: ReturnType<typeof call>[], deltas: string[] = []): Promise<void> {
  script.push({ ...toolCalls(...calls), deltas });
  await act(async () => {
    await chat().send("Make the intro better.");
    await flush();
  });
  expect(askedIds()).toEqual(calls.map((c) => c.call_id));
  expect(cards()).toHaveLength(calls.length);
}

/** Send a message and let the reply finish. */
async function say(message: string): Promise<void> {
  await act(async () => {
    await chat().send(message);
    await settle();
    await flush();
  });
}

/** Close the project as the app does: stop the chat, save it, and once that save is confirmed, let the project go. */
async function closeProject(): Promise<void> {
  const id = asProjectId("p1");
  await act(async () => {
    quiesceChatProject(id);
    await whenChatQuiescent(id);
    expect(await saveProjectSessionNow(id)).toBe(true);
    await makeProjectChildren(id).dispose({ id, sessionId: newSessionId() });
    await flush();
  });
}

/** Open the project again as the app does. */
async function reopen(): Promise<void> {
  const id = asProjectId("p1");
  await act(async () => {
    expect(await makeProjectChildren(id).open({ id, sessionId: newSessionId() })).toBe("loaded");
    await settle();
  });
}

beforeEach(async () => {
  vi.clearAllMocks();
  resetHistoryModeSupport();
  __resetJobNotes();
  h.runs = [];
  h.hold = null;
  script = [];
  requests = [];
  vi.mocked(inferRoundStreaming).mockImplementation(
    async (body: Any, onDelta?: Any, signal?: AbortSignal) => {
      requests.push(JSON.parse(JSON.stringify(body)));
      const next: Round = script.shift() ?? text("done");
      const { deltas, hang, ...round } = next;
      for (const t of deltas ?? []) onDelta?.({ kind: "text", text: t });
      // A round still running when Stop comes: its request is cancelled, as fetch cancels it.
      if (hang)
        await new Promise<never>((_, reject) => {
          const cancel = () => reject(new DOMException("The request was cancelled.", "AbortError"));
          if (signal?.aborted) cancel();
          else signal?.addEventListener("abort", cancel, { once: true });
        });
      return { ...round, history_mode: "client" } as Any;
    },
  );
  disk = chatDisk();
  disk.fs.files.set(joinPath(CHAT_DIR, "library/a.mp4"), "the clip");
  h.store = disk.store;
  h.dir = CHAT_DIR;
  vi.mocked(storeForProject).mockResolvedValue(disk.store);
  useAuth.setState({ status: "unlocked", profile: null, hasStoredSession: true });
  useEditor.setState({
    projectId: "p1",
    store: disk.store as Any,
    timeline: { fps: 30, tracks: [] } as Any,
    reload: vi.fn(async () => {}) as Any,
  });
  await activateChatProject("p1");
  render(<ChatView />);
});

afterEach(async () => {
  unhold?.();
  unhold = null;
  await act(async () => {
    deactivateChatProject("p1");
    await flush();
  });
  await releaseProjectLock(disk.fs, CHAT_DIR);
  useEditor.setState({ projectId: null, store: null, timeline: null });
  __resetJobNotes();
  clearUsage();
  useBilling.getState().reset();
  vi.unstubAllGlobals();
});

// (i) Stopped part-way while calls run that Stop does not end: nothing turns once nothing runs, and each call that had
// started is answered once as one that may have run, never as not run: to the model, in the chat, in its file, after a
// reopen. And Stop during a Try again leaves the words the earlier attempt showed and was charged for where they were.
// (What the stopped round itself streamed is not kept: #240 leaves that as before, a known gap.)
describe("a reply stopped while the calls its card let run are still running", () => {
  it("shows nothing running, answers each started call once as one that may have run, and reads the same after a reopen", async () => {
    await ask([look("call_1"), find("call_2")]);
    const release = holdTools();
    let answered!: Promise<void>;
    await act(async () => {
      // Autopilot, switched on with the card up, runs both calls once one is allowed: the card goes as they start.
      chat().setControls({ mode: "autopilot" });
      answered = chat().approve("call_1");
      await vi.waitFor(() =>
        expect(h.runs.map((r) => r.name).sort()).toEqual(["video_ask", "video_find_moment"]),
      );
      await settle();
    });
    expect(cards()).toEqual([]);
    expect(spinners().length).toBeGreaterThan(0);

    await act(async () => {
      await chat().stop();
      await settle();
    });
    expect(spinners()).toEqual([]);
    expect(stoppedRows()).toHaveLength(1);

    await say("Go on with the outro.");
    // The model is told each call may have run, once, and never that it did not run.
    const carried = requests.at(-1).round_input.tool_results ?? [];
    expect(carried.map((r: Any) => r.call_id).sort()).toEqual(["call_1", "call_2"]);
    for (const r of carried) {
      expect(isStartedAnswer(r.result), r.call_id).toBe(true);
      expect(isNotRunAnswer(r.result), r.call_id).toBe(false);
    }
    for (const parts of [heldParts(0), savedParts(0)])
      for (const id of ["call_1", "call_2"]) {
        const answers = answersOf(parts, id);
        expect(answers, id).toHaveLength(1);
        expect(isStartedAnswer(answers[0].model_result), id).toBe(true);
      }
    expect(spinners()).toEqual([]);
    expect(stoppedRows()).toHaveLength(1);
    expect(screen.queryByText(notRunNotice(1))).toBeNull();
    expect(screen.queryByText(notRunNotice(2))).toBeNull();

    // The calls answer late: nothing changes.
    const before = JSON.stringify(chat().turns);
    const sent = requests.length;
    release();
    await act(async () => {
      await answered;
      await settle();
    });
    expect(JSON.stringify(chat().turns)).toBe(before);
    expect(requests).toHaveLength(sent);

    await closeProject();
    await reopen();
    expect(spinners()).toEqual([]);
    expect(stoppedRows()).toHaveLength(1);
    expect(screen.queryByText(GENERIC)).toBeNull();
    expect(waitedLines()).toEqual([]);
    for (const id of ["call_1", "call_2"]) {
      const answers = answersOf(heldParts(0), id);
      expect(answers, id).toHaveLength(1);
      expect(isStartedAnswer(answers[0].model_result), id).toBe(true);
    }
    expect(h.runs.map((r) => r.name).sort()).toEqual(["video_ask", "video_find_moment"]);
  });

  it("keeps the words an earlier attempt showed and was charged for when Stop ends its Try again part-way, through a reopen", async () => {
    const WORDS = ["Here is the cut: open on ", "her line about the launch"];
    const SAID = WORDS.join("");
    const AGAIN = "Here is a second cut";
    script.push({ ...errorFrame("provider_unavailable", SAID), deltas: WORDS });
    await say("Cut the teaser.");
    expect(chat().canRetry).toBe(true);
    expect(screen.getAllByText(SAID)).toHaveLength(1);

    // Try again writes its first words where the kept ones stood, on screen only, and is still running when Stop comes.
    script.push({ ...text("Not reached."), deltas: [AGAIN], hang: true });
    let again!: Promise<void>;
    await act(async () => {
      again = chat().retry();
      await settle();
    });
    expect(screen.getByText(AGAIN)).toBeInTheDocument();
    expect(screen.queryByText(SAID)).toBeNull();
    expect(spinners().length).toBeGreaterThan(0);

    await act(async () => {
      await chat().stop();
      await again;
      await settle();
      await flush();
    });
    const texts = (parts: Any[]) => parts.filter((p) => p.kind === "text").map((p) => p.text);
    const shows = () => {
      expect(screen.getAllByText(SAID), "the words kept").toHaveLength(1);
      expect(spinners()).toEqual([]);
      expect(screen.queryByText(GENERIC)).toBeNull();
    };
    shows();
    expect(texts(heldParts(0))).toEqual([SAID]);
    expect(texts(savedParts(0))).toEqual([SAID]);

    await closeProject();
    await reopen();
    shows();
    expect(texts(heldParts(0))).toEqual([SAID]);
  });
});

// (ii) A card a new message replaced: the note that its call was not run once, the sentence the reply streamed before
// the card once, and neither the reopen's line nor the cut-short line; before and after the app is reopened.
describe("a reply whose card a new message replaced", () => {
  const SAID = "Your opening is clear. The title is readable for two seconds.";
  const STREAMED = ["Your opening is clear. ", "The title is readable for two seconds."];

  it("says once that its call was not run and keeps the sentence once, and reads the same after a reopen", async () => {
    await ask([look("call_1", SAID)], STREAMED);
    expect(screen.getAllByText(SAID)).toHaveLength(1);

    script.push(text("Left as it is."));
    await say("Leave it as it is.");
    const shows = () => {
      expect(screen.getAllByText(SAID), "the sentence").toHaveLength(1);
      expect(notices(1), "the note").toHaveLength(1);
      expect(waitedLines(), "the reopen's line").toEqual([]);
      expect(screen.queryByText(GENERIC), "the cut-short line").toBeNull();
      expect(cards()).toEqual([]);
      expect(spinners()).toEqual([]);
      expect(screen.getByText("Left as it is.")).toBeInTheDocument();
    };
    shows();
    for (const parts of [heldParts(0), savedParts(0)]) {
      const answers = answersOf(parts, "call_1");
      expect(answers).toHaveLength(1);
      expect(isNotRunAnswer(answers[0].model_result)).toBe(true);
      expect(parts.filter((p) => p.kind === "text").map((p) => p.text)).toEqual([SAID]);
    }
    // The model is told the call was not run, and is shown the sentence once.
    const carried = requests[1].round_input.tool_results ?? [];
    expect(carried.map((r: Any) => r.call_id)).toEqual(["call_1"]);
    expect(isNotRunAnswer(carried[0].result)).toBe(true);
    expect(timesSent(requests[1].transcript, SAID)).toBe(1);

    await closeProject();
    await reopen();
    shows();
    expect(h.runs).toEqual([]);
  });

  it("after the app closed on the card, says once after the reopen that it did not run, and runs nothing for a new message", async () => {
    await ask([look("call_1", SAID)], STREAMED);
    await closeProject();
    await reopen();
    expect(screen.getAllByText(LOOK_WAITED)).toHaveLength(1);
    expect(screen.queryByText(GENERIC)).toBeNull();
    expect(notices(1)).toEqual([]);
    expect(cards()).toEqual([]);
    expect(spinners()).toEqual([]);
    expect(screen.queryAllByText(SAID).length).toBeLessThanOrEqual(1);

    script.push(text("Left as it is."));
    await say("Leave it as it is.");
    expect(h.runs).toEqual([]);
    expect(cards()).toEqual([]);
    expect(screen.queryAllByText(SAID).length).toBeLessThanOrEqual(1);
    // Nothing was live to replace: the reply gains no note and no answer, and the model is sent no result.
    expect(notices(1)).toEqual([]);
    expect(answersOf(heldParts(0), "call_1")).toEqual([]);
    expect(requests.at(-1).round_input.tool_results ?? []).toEqual([]);
  });
});

// (iii) A reply cut at its length limit is the turn's answer and says so under it; it takes the place of nothing the
// turn kept, so the words an earlier attempt showed and was charged for stay too. Before and after a reopen.
describe("a reply cut at its length limit after an attempt that stopped part-way", () => {
  const WORDS = ["Here is the cut: open on ", "her line about the launch"];
  const SAID = WORDS.join("");
  const CAPPED = "The whole plan: the hook, then three beats, each";

  it("shows the words kept and the capped reply once each, the line under the capped one, through a reopen", async () => {
    script.push({ ...errorFrame("provider_unavailable", SAID), deltas: WORDS });
    await say("Cut the teaser.");
    expect(chat().canRetry).toBe(true);
    script.push({ ...text(CAPPED), finish_reason: "max_output_tokens" } as Any);
    await act(async () => {
      await chat().retry();
      await settle();
      await flush();
    });
    expect(chat().turns[0].status).toBe("done");

    const shows = () => {
      expect(screen.getAllByText(SAID), "the words kept").toHaveLength(1);
      expect(screen.getAllByText(CAPPED), "the capped reply").toHaveLength(1);
      const lines = screen.getAllByTestId("cut-line");
      expect(lines).toHaveLength(1);
      expect(lines[0]).toHaveTextContent(CUT_LINE);
      expect(lines[0].parentElement).toHaveTextContent(CAPPED);
      expect(spinners()).toEqual([]);
    };
    shows();
    const texts = (parts: Any[]) => parts.filter((p) => p.kind === "text").map((p) => p.text);
    expect(texts(heldParts(0))).toEqual([SAID, CAPPED]);
    expect(texts(savedParts(0))).toEqual([SAID, CAPPED]);

    await closeProject();
    await reopen();
    shows();
    expect(texts(heldParts(0))).toEqual([SAID, CAPPED]);

    // The capped reply is what the model is shown as its reply.
    await say("Go on.");
    expect(timesSent(requests.at(-1).transcript, CAPPED)).toBe(1);
  });
});

// (iv) The credit wall stops a round part-way, after words were shown: the words the person read stay, once (the
// server's copy when it goes on from what was shown), and the wall is the one #246 built: the balance shows it and the
// top bar offers more credits. Read through the REAL stream reader from the frames /inference/stream sends.
describe("a reply the credit wall stopped after it had shown words", () => {
  const WORDS = ["Here is the cut: open on ", "her line about the launch"];
  const SHOWN = WORDS[0];
  const SERVERS = `${WORDS.join("")}, then the logo.`;
  /** A request that needed more credits than were left, and the credits used up. */
  const NOT_ENOUGH = {
    error: "credit_limit_reached",
    scope: "user",
    used: 710,
    limit: 750,
    remaining: 40,
    requested: 200,
  };
  const USED_UP = { error: "credit_limit_reached", scope: "user", used: 750, limit: 750 };
  const SOME_LEFT = { ...samples.usage_free_account, used: 710, remaining: 40 };

  /** The server: /usage answers with some credits left on an account with a plan, and the next round is these frames. */
  async function server(frames: Array<[string, unknown]>): Promise<void> {
    const body = frames.map(([e, d]) => `event: ${e}\ndata: ${JSON.stringify(d)}\n\n`).join("");
    const json = (value: unknown) =>
      new Response(JSON.stringify(value), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: unknown) => {
        const path = String(url);
        if (path.endsWith("/inference/stream"))
          return new Response(new TextEncoder().encode(body), {
            status: 200,
            headers: { "Content-Type": "text/event-stream" },
          });
        if (path.endsWith("/usage")) return json(SOME_LEFT);
        if (path.endsWith("/billing/state")) return json(samples.state_subscribed);
        return json({});
      }),
    );
    const real = await vi.importActual<typeof import("../agent/api")>("../agent/api");
    vi.mocked(inferRoundStreaming).mockImplementationOnce(async (sent: Any, ...rest: Any[]) => {
      requests.push(JSON.parse(JSON.stringify(sent)));
      return (real.inferRoundStreaming as Any)(sent, ...rest);
    });
    await act(async () => {
      await h.readBalance!();
      await settle();
    });
  }

  it.each([
    ["needing more credits than were left", NOT_ENOUGH, "credit_request_unaffordable"],
    ["the credits used up", USED_UP, "credit_limit"],
  ])("keeps the words once and shows the Credits wall: %s", async (_why, detail, code) => {
    await server([
      ["delta", { kind: "text", text: SHOWN }],
      [
        "result",
        { ...errorFrame("", SERVERS), error: "credit limit reached", credit_limit: detail },
      ],
    ]);
    const top = render(<TopBarGetMoreCredits />);
    await act(settle);
    const wall = () => within(top.container).queryByRole("button", { name: GET_MORE_CREDITS });
    // An account with a plan and credits left is offered nothing.
    expect(wall()).toBeNull();

    await say("Cut the teaser.");
    expect(wall()).toBeInTheDocument();
    if (code === "credit_request_unaffordable") expect(notEnoughLeft()).toBe(40);

    const shows = () => {
      expect(screen.getAllByText(SERVERS), "the words").toHaveLength(1);
      expect(screen.queryByText(SHOWN)).toBeNull();
      expect(spinners()).toEqual([]);
    };
    shows();
    const kept = (parts: Any[]) => [
      parts.filter((p) => p.kind === "text").map((p) => p.text),
      parts.filter((p) => p.kind === "error").map((p) => p.code),
    ];
    expect(chat().turns[0].status).toBe("error");
    expect(kept(heldParts(0))).toEqual([[SERVERS], [code]]);
    expect(kept(savedParts(0))).toEqual([[SERVERS], [code]]);

    await closeProject();
    await reopen();
    shows();
    expect(kept(heldParts(0))).toEqual([[SERVERS], [code]]);
  });
});
