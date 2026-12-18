// A reply that was waiting for the person's OK (a paid look, a generation) when the app or the project closed says so
// after the reopen: what the card asked, at the price it showed, and that it did not run (art-daddy/backlog#738). No card
// comes back and nothing can run from what was kept. It is said only where what was saved proves it: an allowed call runs
// only once it is off the saved chat, a copy that only read the note neither says it while the copy that asked may still
// be open nor saves it back, and a close that was cancelled says nothing of it. Driven through the real chat view, the
// real chat store, the real turn runner, the app's real project open (with its lock) and the real chat file over an
// in-memory disk; what is asserted is what the chat shows, what is saved, what ran and what was sent. The tools, the model
// and the price are stubs: nothing here is paid for.
import { act, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  runs: [] as { name: string; args: Record<string, unknown> }[],
  /** While set, a tool that runs waits for it, so the app can die in the middle of one. */
  hold: null as Promise<void> | null,
  store: null as unknown,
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
// A reopen goes through the app's own project open (project/documentRegistry.ts), which reads who else holds the project. The
// editor's half of it is not under test: its project is the one set up below.
vi.mock("../store/editor", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../store/editor")>()),
  activateEditorProject: vi.fn(async () => "loaded" as const),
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
// The card asks the server what a generation may cost: answered here.
vi.mock("../api/quote", () => ({ quoteHold: vi.fn() }));
vi.mock("../api/desktopAuth", () => ({ startDesktopSignIn: vi.fn() }));
const usage = vi.hoisted(() => ({
  metered: true,
  over: false,
  used: 10,
  limit: 100,
  remaining: 1_500_000,
}));
vi.mock("../api/usage", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../api/usage")>()),
  getUsage: () => usage,
  subscribeUsage: () => () => {},
  refreshUsage: vi.fn(),
}));

import { inferRoundStreaming } from "../agent/api";
import type { RoundResultDTO } from "../agent/types";
import { quoteHold } from "../api/quote";
import { storeForProject } from "../lib/desktop";
import { makeProjectChildren } from "../project/documentRegistry";
import { asProjectId, newSessionId } from "../project/types";
import { useAuth } from "../store/auth";
import {
  activateChatProject,
  deactivateChatProject,
  quiesceChatProject,
  resetHistoryModeSupport,
  resumeChatProject,
  saveProjectSessionNow,
  useChat,
  whenChatQuiescent,
} from "../store/chat";
import { useEditor } from "../store/editor";
import { __resetJobNotes } from "../store/jobNotes";
import { flushPendingSession, SESSION_REL } from "../store/transcriptFile";
import { chatDisk, CHAT_DIR } from "../test/chatDisk";
import { releaseProjectLock } from "../tools/projectLock";
import { INTERNAL_DIR, joinPath } from "../tools/store";
import ChatView from "./ChatView";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

const OPEN = joinPath(CHAT_DIR, SESSION_REL);
/** A write of the chat's file: it is staged in a temp beside it, then renamed onto it (tools/store.ts atomicWriteText). */
const writesChat = (p: string) =>
  p === OPEN || p.startsWith(`${OPEN.slice(0, OPEN.lastIndexOf("."))}.tmp-`);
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
const PICTURE_WAITED =
  "The app closed or the project was switched while this reply was waiting for your approval: Generate an image (up to 96 credits). It did not run, and nothing was charged for it. Send a message to carry on.";
const BOTH_WAITED =
  "The app closed or the project was switched while this reply was waiting for your approval: Generate an image (up to 96 credits); Watch a video and answer a question about it. They did not run, and nothing was charged for them. Send a message to carry on.";
/** A look the card shows no price for. */
const FIND_WAITED =
  "The app closed or the project was switched while this reply was waiting for your approval: Search a video for a moment. It did not run, and nothing was charged for it. Send a message to carry on.";
/** What the chat already says when it cannot save (store/chat.ts). */
const SAVE_FAILED = "This chat could not be saved, so it was left as it is.";
/** Who has the project open (tools/projectLock.ts). */
const LOCK = joinPath(CHAT_DIR, INTERNAL_DIR, ".lock");
const waitedLines = () => screen.queryAllByText(/waiting for your approval/);
const cards = () => screen.queryAllByRole("button", { name: "Allow" });

let disk: ReturnType<typeof chatDisk>;
/** Lets go of a write a test held, however the test ended: a write left held stops every later one. */
let unhold: (() => void) | null = null;
/** What the model answers next, in order; then a plain "done". */
let script: RoundResultDTO[];
/** Every model request the app made, as it was sent. */
let requests: Any[];

const call = (id: string, name: string, args: Record<string, unknown>) => ({
  call_id: id,
  name,
  arguments: args,
  rationale: "I need this for your edit.",
  reasoning_summary: [] as string[],
});
const look = (id = "call_1") =>
  call(id, "video_ask", { media_ref: "library/a.mp4", question: "Who is speaking?" });
const picture = (id = "call_1") => call(id, "generate_image", { prompt: "a red fox", count: 1 });
const find = (id = "call_2") =>
  call(id, "video_find_moment", { media_ref: "library/a.mp4", query: "the kite lifting off" });
const toolCalls = (...calls: ReturnType<typeof call>[]): RoundResultDTO =>
  ({ kind: "tool_calls", pending_calls: calls, usage: {} }) as Any;
const text = (t: string): RoundResultDTO => ({ kind: "text", final_text: t, usage: {} }) as Any;

/** The model asks for these calls, and the turn stops at their card; a generation's card shows its price. */
async function ask(calls: ReturnType<typeof call>[]): Promise<void> {
  script.push(toolCalls(...calls));
  await act(async () => {
    await chat().send("Make the intro better.");
    await flush();
  });
  expect(askedIds()).toEqual(calls.map((c) => c.call_id));
  expect(cards()).toHaveLength(calls.length);
  if (calls.some((c) => c.name === "generate_image")) {
    await screen.findByText(/Up to 96 credits/);
    await act(flush);
  }
}

/** Close the project as the app does (project/documentRegistry.ts): stop the chat, save it, leave. */
async function closeProject(): Promise<void> {
  await act(async () => {
    quiesceChatProject("p1");
    await whenChatQuiescent("p1");
    expect(await saveProjectSessionNow("p1")).toBe(true);
    deactivateChatProject("p1");
    await flush();
  });
}

/** The app dies: what had reached the disk is all that is left of it. */
async function crash(): Promise<void> {
  const onDisk = new Map(disk.fs.files);
  await act(async () => {
    deactivateChatProject("p1");
    await flush();
  });
  disk.fs.files = onDisk;
}

/** Open the project again as the app does: the editor and the chat load, then the project's lock says whether another
 *  open copy holds it. */
async function reopen(): Promise<void> {
  const id = asProjectId("p1");
  await act(async () => {
    expect(await makeProjectChildren(id).open({ id, sessionId: newSessionId() })).toBe("loaded");
    await settle();
  });
}

/** Another copy of the app (another window or computer) has the project open now. */
function openElsewhere(): void {
  disk.fs.files.set(LOCK, JSON.stringify({ instance: "another-copy", at: Date.now() }));
}

beforeEach(async () => {
  vi.clearAllMocks();
  resetHistoryModeSupport();
  __resetJobNotes();
  h.runs = [];
  h.hold = null;
  script = [];
  requests = [];
  vi.mocked(inferRoundStreaming).mockImplementation(async (body: Any) => {
    requests.push(JSON.parse(JSON.stringify(body)));
    return { ...(script.shift() ?? text("done")), history_mode: "client" } as Any;
  });
  vi.mocked(quoteHold).mockResolvedValue({ credits: 96 });
  disk = chatDisk();
  disk.fs.files.set(joinPath(CHAT_DIR, "library/a.mp4"), "the clip");
  h.store = disk.store;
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
  disk.fs.holdWrite = null;
  disk.fs.failWrite = null;
  unhold?.();
  unhold = null;
  await act(async () => {
    deactivateChatProject("p1");
    await flush();
  });
  await releaseProjectLock(disk.fs, CHAT_DIR);
  useEditor.setState({ projectId: null, store: null, timeline: null });
  __resetJobNotes();
});

describe("a reply that was waiting for approval when its project closed", () => {
  it("says after the reopen what was waiting, at the price the card showed, and brings no card back", async () => {
    await ask([picture()]);
    await closeProject();
    await reopen();

    expect(screen.getByText(PICTURE_WAITED)).toBeInTheDocument();
    expect(screen.queryByText(GENERIC)).toBeNull();
    expect(cards()).toEqual([]);
    expect(chat().pending).toBeNull();
    expect(h.runs).toEqual([]);
    expect(requests).toHaveLength(1);
  });

  it("says so when the app dies instead: what was waiting is saved as soon as the card shows", async () => {
    await ask([look()]);
    await crash();
    await reopen();

    expect(screen.getByText(LOOK_WAITED)).toBeInTheDocument();
    expect(cards()).toEqual([]);
    expect(h.runs).toEqual([]);
  });

  it("lists both calls of a card that asked about two, and runs neither, even in Autopilot", async () => {
    await ask([picture("call_1"), look("call_2")]);
    await closeProject();
    await reopen();

    expect(screen.getByText(BOTH_WAITED)).toBeInTheDocument();
    await act(async () => {
      chat().setControls({ mode: "autopilot" });
      await chat().approve("call_1");
      await chat().approve();
      await chat().deny(undefined, "call_2");
      await settle();
    });

    expect(h.runs).toEqual([]);
    expect(requests).toHaveLength(1);
    expect(cards()).toEqual([]);
  });

  it("carries on with a message: a normal round, where the assistant asks again on a fresh card", async () => {
    await ask([look()]);
    await closeProject();
    await reopen();
    expect(screen.getByText(LOOK_WAITED)).toBeInTheDocument();

    script.push(toolCalls(look("call_9")));
    await act(async () => {
      await chat().send("Go on.");
      await flush();
    });

    expect(askedIds()).toEqual(["call_9"]);
    expect(cards()).toHaveLength(1);
    expect(h.runs).toEqual([]);
    expect(requests).toHaveLength(2);
    // What was kept is the chat's own: the model is never sent it.
    expect(JSON.stringify(requests[1])).not.toMatch(/approval_note|Watch a video and answer/);

    script.push(text("A woman is speaking."));
    await act(async () => {
      await chat().approve("call_9");
      await flush();
    });
    expect(h.runs).toEqual([{ name: "video_ask", args: look().arguments }]);
    expect(cards()).toEqual([]);
  });

  it.each(["allowed", "denied"])(
    "is not said of a card %s before the close: nothing is kept, and the reply reads as usual",
    async (answer) => {
      await ask([look()]);
      script.push(text("A woman is speaking."));
      await act(async () => {
        if (answer === "allowed") await chat().approve("call_1");
        else await chat().deny(undefined, "call_1");
        await flush();
      });
      await closeProject();
      expect(savedChat().approval_note).toBeUndefined();
      await reopen();

      expect(screen.getByText(/A woman is speaking/)).toBeInTheDocument();
      expect(waitedLines()).toEqual([]);
      expect(screen.queryByText(GENERIC)).toBeNull();
      expect(h.runs).toHaveLength(answer === "allowed" ? 1 : 0);
    },
  );

  it("is not said of a call that ran, even when the app dies while it runs", async () => {
    await ask([look()]);
    let release!: () => void;
    h.hold = new Promise<void>((r) => (release = r));
    let answered!: Promise<void>;
    await act(async () => {
      answered = chat().approve("call_1");
      await settle();
    });
    expect(h.runs).toHaveLength(1);

    await crash();
    release();
    await act(() => answered);
    await reopen();

    expect(waitedLines()).toEqual([]);
    expect(screen.getByText(GENERIC)).toBeInTheDocument();
  });

  it("runs nothing an answer allowed until what was kept is off the disk", async () => {
    await ask([look()]);
    let die!: (e: Error) => void;
    const dying = new Promise<void>((_, reject) => (die = reject));
    dying.catch(() => {});
    unhold = () => die(new Error("the test ended"));
    disk.fs.holdWrite = (p) => (writesChat(p) ? dying : null);

    let answered!: Promise<void>;
    await act(async () => {
      answered = chat().approve("call_1");
      await settle();
    });
    expect(h.runs).toEqual([]);

    // The app dies before the answer is saved: the call never ran, and the reopened chat says so.
    const onDisk = new Map(disk.fs.files);
    await act(async () => {
      deactivateChatProject("p1");
      die(new Error("the app died"));
      await answered;
      await flush();
    });
    disk.fs.files = onDisk;
    disk.fs.holdWrite = null;
    expect(h.runs).toEqual([]);

    await reopen();
    expect(screen.getByText(LOOK_WAITED)).toBeInTheDocument();
    expect(h.runs).toEqual([]);
  });

  it.each([
    ["another version", { v: 2, calls: [{ id: "call_1", label: "Watch a video" }] }],
    [
      "a runnable call instead of a label",
      { v: 1, calls: [{ id: "call_1", name: "video_ask", arguments: { media_ref: "a.mp4" } }] },
    ],
    [
      "a price that is not a number",
      { v: 1, calls: [{ id: "call_1", label: "Watch", credits: "9" }] },
    ],
    ["no calls", { v: 1, calls: [] }],
  ])("kept in a shape this build does not write (%s) reads as cut short", async (_what, note) => {
    await ask([look()]);
    const turn = chat().turns.at(-1)!.id;
    await closeProject();
    const file = savedChat();
    file.approval_note = { ...note, turn };
    disk.fs.files.set(OPEN, JSON.stringify(file));
    await reopen();

    expect(screen.getByText(GENERIC)).toBeInTheDocument();
    expect(waitedLines()).toEqual([]);
    expect(cards()).toEqual([]);
    expect(h.runs).toEqual([]);
    expect(requests).toHaveLength(1);
  });
});

describe("it is said only where what was saved proves it", () => {
  /** Hold every tool that runs from now on, until the returned release. */
  function holdTools(): () => void {
    let release!: () => void;
    h.hold = new Promise<void>((r) => (release = r));
    unhold = () => release();
    return release;
  }
  const ran = () => h.runs.map((r) => r.name).sort();

  it("runs nothing an Allow could not take off the saved chat: the card stays, and the chat says it could not be saved", async () => {
    await ask([look()]);
    await act(flush);
    disk.fs.failWrite = writesChat;
    await act(async () => {
      await chat().approve("call_1");
      await settle();
    });

    expect(h.runs).toEqual([]);
    expect(cards()).toHaveLength(1);
    expect(askedIds()).toEqual(["call_1"]);
    expect(screen.getByText(SAVE_FAILED)).toBeInTheDocument();
    expect(requests).toHaveLength(1);

    // Once the chat can be saved again, the same card's Allow runs the call.
    disk.fs.failWrite = null;
    script.push(text("A woman is speaking."));
    await act(async () => {
      await chat().approve("call_1");
      await flush();
    });
    expect(h.runs).toEqual([{ name: "video_ask", args: look().arguments }]);
    expect(cards()).toEqual([]);
    expect(screen.queryByText(SAVE_FAILED)).toBeNull();
    expect(screen.getByText(/A woman is speaking/)).toBeInTheDocument();
  });

  it("says after the app dies that a call whose Allow could not be saved did not run", async () => {
    await ask([look()]);
    await act(flush);
    disk.fs.failWrite = writesChat;
    await act(async () => {
      await chat().approve("call_1");
      await settle();
    });
    expect(h.runs).toEqual([]);

    await crash();
    disk.fs.failWrite = null;
    await reopen();
    expect(screen.getByText(LOOK_WAITED)).toBeInTheDocument();
    expect(cards()).toEqual([]);
    expect(h.runs).toEqual([]);
  });

  it("runs nothing Autopilot answers that cannot be taken off the saved chat, and the reopen says it did not run", async () => {
    await ask([picture("call_1"), find("call_2")]);
    const release = holdTools();
    let answered!: Promise<void>;
    await act(async () => {
      chat().setControls({ mode: "autopilot" });
      answered = chat().approve("call_1");
      await vi.waitFor(() => expect(ran()).toEqual(["generate_image"]));
      await settle();
    });
    expect(ran()).toEqual(["generate_image"]);

    // The disk stops taking writes while the picture is made, before Autopilot gets to the search.
    disk.fs.failWrite = writesChat;
    await act(async () => {
      release();
      await answered;
      await settle();
    });
    expect(ran()).toEqual(["generate_image"]);
    expect(screen.getByText(/not run — the chat could not be saved/)).toBeInTheDocument();

    await crash();
    disk.fs.failWrite = null;
    await reopen();
    expect(screen.getByText(FIND_WAITED)).toBeInTheDocument();
    expect(ran()).toEqual(["generate_image"]);
  });

  it("is not said of calls Autopilot ran once one of them was allowed, even when the app dies while they run", async () => {
    await ask([look("call_1"), find("call_2")]);
    const release = holdTools();
    let answered!: Promise<void>;
    await act(async () => {
      chat().setControls({ mode: "autopilot" });
      answered = chat().approve("call_1");
      await vi.waitFor(() => expect(ran()).toEqual(["video_ask", "video_find_moment"]));
    });

    await crash();
    release();
    await act(() => answered);
    await reopen();
    expect(waitedLines()).toEqual([]);
    expect(screen.getByText(GENERIC)).toBeInTheDocument();
  });

  it("is neither said nor saved back by a copy that opens the project while another copy has it open", async () => {
    await ask([look()]);
    // This copy starts from what the copy that asked saved, while that copy still has the project open: its card can be
    // answered there at any time.
    await crash();
    openElsewhere();
    await reopen();

    expect(screen.getByText(GENERIC)).toBeInTheDocument();
    expect(waitedLines()).toEqual([]);
    expect(cards()).toEqual([]);
    expect(h.runs).toEqual([]);

    // The copy that asked takes the note off when its card is answered; this copy's close must not put it back.
    const file = savedChat();
    delete file.approval_note;
    const answered = JSON.stringify(file);
    disk.fs.files.set(OPEN, answered);
    await closeProject();
    expect(disk.fs.files.get(OPEN), "the close saved the chat").not.toBe(answered);
    expect(savedChat().approval_note).toBeUndefined();
  });

  it("is said by one reopen: the chat that reads it does not save it again, so the next says only that it was cut short", async () => {
    await ask([look()]);
    await closeProject();
    await reopen();
    expect(screen.getByText(LOOK_WAITED)).toBeInTheDocument();

    await closeProject();
    expect(savedChat().approval_note).toBeUndefined();
    await reopen();
    expect(screen.getByText(GENERIC)).toBeInTheDocument();
    expect(waitedLines()).toEqual([]);
    expect(cards()).toEqual([]);
    expect(h.runs).toEqual([]);
  });

  it("is not said when a close that could not save is cancelled, and is said after the app dies later", async () => {
    await ask([look()]);
    await act(flush);
    disk.fs.failWrite = writesChat;
    await act(async () => {
      quiesceChatProject("p1");
      await whenChatQuiescent("p1");
      expect(await saveProjectSessionNow("p1")).toBe(false);
    });
    // Keep editing (project/documentRegistry.ts onReopen), with the disk taking writes again.
    disk.fs.failWrite = null;
    await act(async () => {
      resumeChatProject("p1");
      await flush();
    });

    expect(screen.getByText(GENERIC)).toBeInTheDocument();
    expect(waitedLines()).toEqual([]);
    expect(cards()).toEqual([]);
    expect(h.runs).toEqual([]);

    // The card was put down and its call never ran: a reopen after the app dies says so.
    await crash();
    await reopen();
    expect(screen.getByText(LOOK_WAITED)).toBeInTheDocument();
    expect(h.runs).toEqual([]);
  });

  it.each(["allowed", "denied"])(
    "still says what waits when one call of two was %s before the app died",
    async (answer) => {
      await ask([look("call_1"), find("call_2")]);
      await act(async () => {
        if (answer === "allowed") await chat().approve("call_1");
        else await chat().deny(undefined, "call_1");
        await flush();
      });
      expect(h.runs).toEqual([]);
      expect(askedIds()).toEqual(["call_2"]);
      expect(cards()).toHaveLength(1);

      await crash();
      await reopen();
      expect(screen.getByText(FIND_WAITED)).toBeInTheDocument();
      expect(cards()).toEqual([]);
      expect(h.runs).toEqual([]);
    },
  );

  it("names a call the card showed no price for, with no price", async () => {
    await ask([find("call_1")]);
    await closeProject();
    await reopen();

    expect(screen.getByText(FIND_WAITED)).toBeInTheDocument();
    expect(cards()).toEqual([]);
    expect(h.runs).toEqual([]);
    expect(requests).toHaveLength(1);
  });
});
