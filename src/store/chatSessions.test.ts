// Chats of a project: put one away and start another, open an old one, delete one, and go back (restore)
// over work made outside a chat. These drive the real store and the real chat files over an in-memory disk,
// and assert what is on the disk and on screen afterwards, not which calls were made.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fc from "fast-check";

const h = vi.hoisted(() => ({
  runnerStart: vi.fn(async (_t: string) => {}),
  runnerContinue: vi.fn(async () => {}),
  runnerRetry: vi.fn(async () => {}),
  runnerCarried: vi.fn((_carried: unknown) => {}),
  runnerUnsent: [] as unknown[],
  /** The calls the runner has not run: those a turn waiting for the person's OK holds. */
  runnerUnrun: [] as Record<string, unknown>[],
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  deps: { current: null as any },
}));

// The rest of the module is its own: the approval card's wording reads its gate (components/approvalCopy.ts).
vi.mock("../agent/loop", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agent/loop")>()),
  ClientTurnRunner: class {
    pending: unknown = null;
    canRetry = true;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    constructor(deps: any) {
      h.deps.current = deps;
    }
    start = (t: string, carried?: unknown) => {
      h.runnerCarried(carried);
      return h.runnerStart(t);
    };
    takeUnsentResults = () => h.runnerUnsent.splice(0);
    get unrunCalls() {
      return h.runnerUnrun;
    }
    approve = async () => {};
    deny = async () => {};
    continueRun = () => h.runnerContinue();
    retry = () => h.runnerRetry();
  },
}));
vi.mock("../tools/host", () => ({
  openToolHost: vi.fn((id: string) => ({
    projectId: id,
    ready: Promise.resolve(),
    has: () => false,
    run: vi.fn(async () => ({})),
    store: () => null,
  })),
}));
vi.mock("../agent/api", () => ({ inferRound: vi.fn(), inferRoundStreaming: vi.fn() }));
vi.mock("../lib/attention", () => ({ askForAttention: vi.fn(async () => undefined) }));
vi.mock("../agent/attachments", () => ({ collectInferenceAttachments: vi.fn() }));
// The gate before every round counts the history's pictures with the module's own pure functions; only the read is faked.
vi.mock("../agent/historyFrames", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agent/historyFrames")>()),
  historyAttachments: vi.fn(async () => []),
}));
vi.mock("../lib/desktop", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/desktop")>()),
  storeForProject: vi.fn(),
}));
// A restore swaps the document's timeline; with no open document here, the swap is what the mirror shows.
vi.mock("../timeline/engine", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../timeline/engine")>()),
  replaceTimeline: vi.fn(),
}));

import { inferRoundStreaming } from "../agent/api";
import { CONTINUE_PROMPT, turnToContinue } from "../agent/cutReply";
import { storeForProject } from "../lib/desktop";
import { replaceTimeline } from "../timeline/engine";
import { buildPlayheadMention } from "../timeline/mentions";
import { emptyTimeline, type Timeline } from "../timeline/model";
import { chatDisk, CHAT_DIR } from "../test/chatDisk";
import { joinPath } from "../tools/store";
import {
  activateChatProject,
  deactivateChatProject,
  disposeChatStore,
  getChatStore,
  isChatExecutionCurrent,
  resetHistoryModeSupport,
  useChat,
} from "./chat";
import { effortsFor, PICKER_MODELS } from "./chatControls";
import { chatFilePath, isChatId } from "./chatFiles";
import { chatDraft, editChatDraft } from "./composer";
import { useEditor } from "./editor";
import { __resetJobNotes, notifyJobSettled, pendingJobNotes } from "./jobNotes";
import { flushPendingSession, SESSION_REL } from "./transcriptFile";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;
const OPEN = joinPath(CHAT_DIR, SESSION_REL);

let disk: ReturnType<typeof chatDisk>;

const tl = (label: string): Any => ({
  fps: 30,
  tracks: [{ id: "v1", clips: [{ id: label, media_ref: `library/media_${label}.mp4` }] }],
});
const liveTimeline = (): Any => useEditor.getState().timeline;
const chatState = () => useChat.getState();
const tick = () => new Promise<void>((r) => setTimeout(r, 0));
const flush = () => flushPendingSession(CHAT_DIR);
/** What the server answers when it rebuilds the model's input from the transcript the app sends. */
const ECHO = {
  kind: "text",
  final_text: "ok",
  usage: {},
  provider_snapshot: {},
  history_mode: "client",
};
/** The body of the last model request the app made, after one round on the current runner. */
async function lastRequestBody(userText: string): Promise<Any> {
  (inferRoundStreaming as Any).mockResolvedValue(ECHO);
  await h.deps.current.infer({ user_text: userText }, []);
  return (inferRoundStreaming as Any).mock.calls.at(-1)[0];
}
const openFile = (): Any => disk.fs.json(OPEN);
const putAwayFile = (id: string): Any => disk.fs.json(chatFilePath(CHAT_DIR, id));
const emit = (event: string, data: unknown) => h.deps.current.emit(event, data);
const sessionState = (over: Record<string, unknown> = {}) => ({
  cost_usd: 0,
  input_tokens: 0,
  output_tokens: 0,
  reasoning_tokens: 0,
  approval_mode: "default",
  finished: true,
  pending: false,
  ...over,
});

/** Open a project whose editor shows `tl("t0")`, with the chat loaded from its (empty) disk. */
async function openProject(): Promise<void> {
  disk = chatDisk();
  (storeForProject as Any).mockResolvedValue(disk.store);
  useEditor.setState({
    projectId: "p1",
    store: disk.store as Any,
    timeline: tl("t0"),
    reload: vi.fn(async () => {}) as Any,
  });
  await chatState().load("p1");
}

/** One whole turn: the message is sent, the turn's tools leave the editor on `edit`, the turn ends. */
async function say(text: string, edit?: Any): Promise<void> {
  await chatState().send(text);
  if (edit) useEditor.setState({ timeline: edit });
  emit("text", { text: `answer to ${text}` });
  emit("turn_done", sessionState({ context_tokens: 1234 }));
  await flush();
}

const turnIds = () => chatState().turns.map((t) => t.id);
const snapshotFiles = () => new Map(disk.fs.files);

/** A background job the chat started finishes while nothing runs: the app's own turn about it starts, leaves the editor
 *  on `edit` when given one, and ends. Returns that turn's id. */
async function jobFinishes(job: string, edit?: Any): Promise<string> {
  const id = await jobTurn(job, () => {
    if (edit) useEditor.setState({ timeline: edit });
    emit("text", { text: `${job} is ready` });
    emit("turn_done", sessionState());
  });
  expect(chatState().turns.at(-1)).toMatchObject({ status: "done" });
  return id;
}

/** A background job the chat started finishes while nothing runs, and the app's own turn about it starts: `run` is the
 *  runner's side of it. Returns that turn's id. */
async function jobTurn(job: string, run: () => unknown): Promise<string> {
  h.runnerStart.mockImplementationOnce(async () => {
    await run();
  });
  vi.useFakeTimers();
  try {
    notifyJobSettled(CHAT_DIR, {
      id: job,
      tool: "generate_image",
      label: "a still",
      status: "done",
      startedBy: "chat",
      media_refs: [`media_${job}`],
    });
    await vi.advanceTimersByTimeAsync(2000);
  } finally {
    vi.useRealTimers();
  }
  await flush();
  const turn = chatState().turns.at(-1)!;
  expect(turn).toMatchObject({ system: true, undone: false });
  return turn.id;
}

beforeEach(async () => {
  vi.clearAllMocks();
  resetHistoryModeSupport();
  h.runnerUnsent.length = 0;
  h.runnerUnrun.length = 0;
  h.deps.current = null;
  vi.mocked(replaceTimeline).mockImplementation(async (_store, timeline) => {
    useEditor.setState({ timeline });
    return true;
  });
  __resetJobNotes();
  // Every test starts in Ask, the store's starting mode. The controls outlive a chat, and a test below switches to Auto,
  // which sends a failed round again by itself instead of showing the failure (art-daddy/backlog#899).
  useChat.setState({ mode: "default" });
  await openProject();
});

afterEach(() => {
  vi.useRealTimers();
  __resetJobNotes();
});

describe("New chat", () => {
  it("puts the chat away whole and opens an empty one in the same project", async () => {
    await say("make a reel", tl("t1"));
    await say("add captions", tl("t2"));
    const oldId = chatState().transcriptId!;
    const open = openFile();

    expect(await chatState().newChat()).toBe(true);

    const s = chatState();
    expect(s.turns).toEqual([]);
    expect(s.transcriptId).not.toBe(oldId);
    expect(s.session).toMatchObject({ context_tokens: 0, cost_usd: 0 });
    expect(s.providerSnapshot).toBeNull();
    // The old chat is on disk as it was, every checkpoint included.
    const kept = putAwayFile(oldId);
    expect(kept.requests).toEqual(open.requests);
    expect(kept.requests[0].checkpoint.timeline).toEqual(tl("t0"));
    expect(kept.requests[1].checkpoint.timeline_after).toEqual(tl("t2"));
    // The open file now holds the empty chat under its new id.
    expect(openFile()).toMatchObject({ id: s.transcriptId, requests: [] });
    expect(await chatState().listChats()).toEqual([
      { id: oldId, title: "make a reel", updatedAt: expect.any(String) },
    ]);
    // The project is not touched.
    expect(liveTimeline()).toEqual(tl("t2"));
    expect(replaceTimeline).not.toHaveBeenCalled();
  });

  it("keeps the model, effort, mode and what is staged for the next message", async () => {
    await say("first");
    useChat.setState({ model: "gpt-6.1-sol", effort: "low", mode: "autopilot" });
    useChat.setState({ pendingMentions: [{ kind: "playhead", frame: 12 }] as Any });
    await chatState().newChat();
    expect(chatState()).toMatchObject({ model: "gpt-6.1-sol", effort: "low", mode: "autopilot" });
    expect(chatState().pendingMentions).toHaveLength(1);
  });

  it("starts a chat the model knows nothing about: no old results owed, nothing from the old transcript", async () => {
    await chatState().send("generate a clip");
    emit("tool_call", { call_id: "c1", name: "generate_video", arguments: {} }); // never answered
    emit("turn_done", sessionState());
    await flush();
    h.runnerCarried.mockClear();

    await chatState().newChat();
    await chatState().send("hello again");

    // A new conversation has no call outstanding: owing the provider an answer to the old chat's call
    // would be refused ("No tool call found for function call output").
    expect(h.runnerCarried).toHaveBeenLastCalledWith([]);
    const body = await lastRequestBody("hello again");
    expect(body.transcript.requests).toHaveLength(1);
    expect(body.transcript.requests[0].message.text).toContain("hello again");
    expect(JSON.stringify(body)).not.toContain("generate a clip");
  });

  it("the new chat is a chat of its own: what it says is saved apart from the old one", async () => {
    await say("old topic", tl("t1"));
    const oldId = chatState().transcriptId!;
    await chatState().newChat();
    await say("new topic", tl("t2"));
    expect(openFile().requests.map((r: Any) => r.message.text)).toEqual(["new topic"]);
    expect(putAwayFile(oldId).requests.map((r: Any) => r.message.text)).toEqual(["old topic"]);
    expect(openFile().id).not.toBe(oldId);
  });

  it.each([
    ["while the assistant is working", { streaming: true }],
    ["with a tool call waiting for approval", { pending: [{ call_id: "c" }] }],
    ["while the project is closing", { closing: true }],
    ["while another chat is being swapped in", { switching: true }],
  ])("is refused %s, and nothing is written or cleared", async (_name, patch) => {
    await say("keep me");
    const files = snapshotFiles();
    useChat.setState(patch as Any);
    expect(await chatState().newChat()).toBe(false);
    expect(disk.fs.files).toEqual(files);
    expect(chatState().turns).toHaveLength(1);
  });

  it("does nothing in a chat that is already empty", async () => {
    const files = snapshotFiles();
    expect(await chatState().newChat()).toBe(false);
    expect(disk.fs.files).toEqual(files);
    expect(await chatState().listChats()).toEqual([]);
  });

  it("is refused when the editor is not on this project (the chat would be saved into another folder)", async () => {
    await say("hi");
    useEditor.setState({ projectId: "other" });
    expect(await chatState().newChat()).toBe(false);
    expect(chatState().turns).toHaveLength(1);
  });

  it("leaves the chat exactly as it was when the old chat cannot be saved", async () => {
    await say("keep me");
    const id = chatState().transcriptId;
    const files = snapshotFiles();
    disk.fs.failWrite = (p) => p.includes("/chat/sessions/");

    expect(await chatState().newChat()).toBe(false);

    expect(chatState().transcriptId).toBe(id);
    expect(chatState().turns).toHaveLength(1);
    expect(chatState().error).toMatch(/could not be saved/);
    expect(chatState().switching).toBe(false);
    expect(disk.fs.files).toEqual(files);
    // ...and the person can simply carry on.
    disk.fs.failWrite = null;
    await chatState().send("still here");
    expect(h.runnerStart).toHaveBeenLastCalledWith("still here");
  });

  it("loses nothing when the open file cannot be rewritten after the old chat was saved", async () => {
    await say("first", tl("t1"));
    await say("second", tl("t2"));
    const id = chatState().transcriptId!;
    // Fails only AFTER the old chat reached its put-away file: the opposite ordering.
    disk.fs.failWrite = (p) =>
      /\/internals\/transcript(\.tmp-[a-z0-9]+)?\.json$/.test(p) &&
      disk.fs.writes.some((w) => w.includes("/chat/sessions/"));

    expect(await chatState().newChat()).toBe(true); // the screen shows the new chat...

    disk.fs.failWrite = null;
    await chatState().load("p1"); // ...and a restart finds the old one, whole
    expect(chatState().transcriptId).toBe(id);
    expect(chatState().turns).toHaveLength(2);
    expect(putAwayFile(id).requests).toHaveLength(2); // nothing lost either way
    expect(await chatState().listChats()).toEqual([]); // and no duplicate row for the open chat
  });

  describe("while the old chat is being written", () => {
    let release: () => void;
    beforeEach(async () => {
      await say("keep me", tl("t1"));
      const gate = new Promise<void>((r) => (release = r));
      disk.fs.holdWrite = (p) => (p.includes("/chat/sessions/") ? gate : null);
    });

    it("a send is refused rather than landing in the chat on its way out", async () => {
      h.runnerStart.mockClear();
      const pending = chatState().newChat();
      await tick();
      expect(chatState().switching).toBe(true);
      await chatState().send("too early");
      expect(h.runnerStart).not.toHaveBeenCalled();
      expect(chatState().turns).toHaveLength(1); // not appended to the old chat
      release();
      expect(await pending).toBe(true);
      expect(chatState().switching).toBe(false);
      await chatState().send("now");
      expect(h.runnerStart).toHaveBeenLastCalledWith("now");
      expect(chatState().turns.map((t) => t.userText)).toEqual(["now"]);
    });

    it("Continue and Try again are refused too: a turn resumed now would be orphaned by the swap", async () => {
      useChat.setState({ canContinue: true, canRetry: true });
      const pending = chatState().newChat();
      await tick();
      h.runnerContinue.mockClear();
      h.runnerRetry.mockClear();
      await chatState().continueRun();
      await chatState().retry();
      expect(h.runnerContinue).not.toHaveBeenCalled();
      expect(h.runnerRetry).not.toHaveBeenCalled();
      expect(chatState().streaming).toBe(false);
      release();
      expect(await pending).toBe(true);
      expect(chatState().streaming).toBe(false); // not left stuck on
      expect(chatState().canContinue).toBe(false);
    });

    it("a rewind is refused too", async () => {
      const pending = chatState().newChat();
      await tick();
      expect(await chatState().restoreTo(turnIds()[0])).toBeNull();
      await chatState().undo();
      expect(replaceTimeline).not.toHaveBeenCalled();
      release();
      await pending;
    });

    it("a project close that lands meanwhile leaves the chat as it was", async () => {
      const id = chatState().transcriptId;
      const pending = chatState().newChat();
      await tick();
      chatState().quiesce(); // the close begins
      const settled = chatState().whenQuiescent(); // the close's save waits for in-flight ops
      release();
      expect(await pending).toBe(false);
      await settled;
      expect(chatState().transcriptId).toBe(id);
      expect(chatState().turns).toHaveLength(1);
      expect(chatState().closing).toBe(true);
    });

    it("the project being loaded again meanwhile abandons the swap", async () => {
      const id = chatState().transcriptId;
      const pending = chatState().newChat();
      await tick();
      disk.fs.holdWrite = null;
      await chatState().load("p1"); // reads the open file: the old chat
      release();
      expect(await pending).toBe(false);
      expect(chatState().transcriptId).toBe(id);
      expect(chatState().turns).toHaveLength(1);
    });

    it("a finished background job waits for the swap, then is delivered, never lost", async () => {
      vi.useFakeTimers();
      h.runnerStart.mockClear();
      const pending = chatState().newChat();
      await vi.advanceTimersByTimeAsync(0);
      notifyJobSettled(CHAT_DIR, {
        id: "j1",
        tool: "generate_image",
        label: "a still",
        status: "done",
        startedBy: "chat",
        media_refs: ["media_gen_1"],
      });
      await vi.advanceTimersByTimeAsync(2000);
      expect(h.runnerStart).not.toHaveBeenCalled(); // not into a chat mid-swap
      expect(pendingJobNotes(CHAT_DIR)).toHaveLength(1); // and not dropped
      release();
      await vi.advanceTimersByTimeAsync(0);
      await pending;
      await vi.advanceTimersByTimeAsync(2000);
      expect(h.runnerStart).toHaveBeenCalledTimes(1);
      expect(h.runnerStart.mock.calls[0][0]).toContain("media_gen_1");
    });
  });
});

describe("Chat history", () => {
  async function twoChats() {
    await say("first topic", tl("t1"));
    const first = chatState().transcriptId!;
    await chatState().newChat();
    await say("second topic", tl("t2"));
    return { first, second: chatState().transcriptId! };
  }

  it("opens a put-away chat, and puts the one on screen away: neither is lost", async () => {
    const { first, second } = await twoChats();
    const firstRequests = putAwayFile(first).requests;
    const secondRequests = openFile().requests;

    expect(await chatState().openChat(first)).toBe(true);

    expect(chatState().transcriptId).toBe(first);
    expect(chatState().turns.map((t) => t.userText)).toEqual(["first topic"]);
    expect(chatState().turns[0].checkpoint).toEqual(tl("t0")); // its checkpoints came with it
    expect(openFile()).toMatchObject({ id: first });
    expect(openFile().requests).toEqual(firstRequests);
    expect(putAwayFile(second).requests).toEqual(secondRequests);
    // The opened chat is not also listed as put away; the other one is.
    expect((await chatState().listChats()).map((c) => c.id)).toEqual([second]);
    expect(disk.fs.files.has(chatFilePath(CHAT_DIR, first))).toBe(false);

    // And back again: byte-for-byte the same conversations.
    expect(await chatState().openChat(second)).toBe(true);
    expect(openFile().requests).toEqual(secondRequests);
    expect(putAwayFile(first).requests).toEqual(firstRequests);
  });

  it("continues an opened chat where it stopped: its model context is rebuilt, not a stale chain", async () => {
    const { first } = await twoChats();
    await chatState().openChat(first);
    expect(chatState().providerSnapshot).toBeNull();
    await say("one more thing", tl("t3"));
    const body = await lastRequestBody("one more thing");
    const texts = body.transcript.requests.map((r: Any) => r.message.text);
    expect(texts[0]).toContain("first topic");
    expect(texts.at(-1)).toContain("one more thing");
    expect(texts.join("\n")).not.toContain("second topic");
  });

  it("an empty chat on screen is dropped, not put away as an empty entry", async () => {
    // Chats are told apart by the millisecond they were put away. The order asserted below must come from
    // a clock that moves, not from how fast this machine is: two chats put away in the same millisecond
    // would tie and fall back to their random ids.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-10T10:00:00.000Z"));
    const { first } = await twoChats(); // `first` is put away at 10:00
    vi.setSystemTime(new Date("2026-11-10T11:00:00.000Z"));
    await chatState().newChat(); // `second` is put away at 11:00; an empty chat is now open
    expect((await chatState().listChats()).map((c) => c.title)).toEqual([
      "second topic",
      "first topic",
    ]);
    await chatState().openChat(first);
    expect((await chatState().listChats()).map((c) => c.title)).toEqual(["second topic"]);
  });

  it("a chat that does not read changes nothing", async () => {
    const { first, second } = await twoChats();
    disk.fs.files.set(chatFilePath(CHAT_DIR, first), "{torn");
    const open = disk.fs.files.get(OPEN);

    expect(await chatState().openChat(first)).toBe(false);

    expect(chatState().transcriptId).toBe(second);
    expect(chatState().turns).toHaveLength(1);
    expect(chatState().error).toMatch(/could not be opened/);
    expect(disk.fs.files.get(OPEN)).toBe(open);
    expect(chatState().switching).toBe(false);
  });

  it("opens nothing when the chat on screen cannot be put away first", async () => {
    const { first, second } = await twoChats();
    const files = snapshotFiles();
    disk.fs.failWrite = (p) => p.includes(`/chat/sessions/${second}`);

    expect(await chatState().openChat(first)).toBe(false);

    expect(chatState().transcriptId).toBe(second);
    expect(chatState().turns.map((t) => t.userText)).toEqual(["second topic"]);
    expect(disk.fs.files).toEqual(files); // the put-away chat is still put away
  });

  it("keeps the put-away copy when the open file could not take the chat (no chat is lost)", async () => {
    const { first, second } = await twoChats();
    disk.fs.failWrite = (p) =>
      /\/internals\/transcript(\.tmp-[a-z0-9]+)?\.json$/.test(p) &&
      disk.fs.writes.some((w) => w.includes(`/chat/sessions/${second}`));

    expect(await chatState().openChat(first)).toBe(true);

    expect(disk.fs.files.has(chatFilePath(CHAT_DIR, first))).toBe(true); // not deleted
    disk.fs.failWrite = null;
    await chatState().load("p1"); // a restart: the open file still holds `second`
    expect(chatState().transcriptId).toBe(second);
    expect((await chatState().listChats()).map((c) => c.id)).toEqual([first]);
  });

  it.each([
    ["the open chat itself", () => chatState().transcriptId!],
    ["an id that is a path", () => "../transcript"],
    ["an id nothing was saved under", () => "99999999-9999-4999-8999-999999999999"],
  ])("refuses %s", async (_name, pick) => {
    await twoChats();
    const files = snapshotFiles();
    expect(await chatState().openChat(pick())).toBe(false);
    expect(disk.fs.files.size).toBeGreaterThanOrEqual(files.size); // nothing removed
    expect(chatState().turns).toHaveLength(1);
  });

  it.each([
    ["while the assistant is working", { streaming: true }],
    ["with a tool call waiting", { pending: [{ call_id: "c" }] }],
    ["while the project is closing", { closing: true }],
    ["while another chat is being swapped in", { switching: true }],
  ])("is refused %s", async (_name, patch) => {
    const { first, second } = await twoChats();
    useChat.setState(patch as Any);
    expect(await chatState().openChat(first)).toBe(false);
    expect(chatState().transcriptId).toBe(second);
    expect(disk.fs.files.has(chatFilePath(CHAT_DIR, first))).toBe(true);
  });

  it("deletes a put-away chat, and never the open one or anything else in the project", async () => {
    const { first, second } = await twoChats();
    disk.fs.files.set(joinPath(CHAT_DIR, "internals/timeline.json"), "{}");

    expect(await chatState().deleteChat(second)).toBe(false); // the open chat
    expect(await chatState().deleteChat("../transcript")).toBe(false);
    expect(await chatState().deleteChat("..")).toBe(false);
    expect(openFile().requests).toHaveLength(1);

    expect(await chatState().deleteChat(first)).toBe(true);
    expect(await chatState().listChats()).toEqual([]);
    expect(disk.fs.files.has(joinPath(CHAT_DIR, "internals/timeline.json"))).toBe(true);
    expect(chatState().turns).toHaveLength(1); // the chat on screen is untouched
  });

  it("does not delete while the project is closing or another chat is being swapped in", async () => {
    const { first } = await twoChats();
    useChat.setState({ closing: true });
    expect(await chatState().deleteChat(first)).toBe(false);
    useChat.setState({ closing: false, switching: true });
    expect(await chatState().deleteChat(first)).toBe(false);
    expect(disk.fs.files.has(chatFilePath(CHAT_DIR, first))).toBe(true);
  });

  // The chat's turns are captured when an undo, redo or restore begins and written back when it ends.
  // A swap that began in between would hand those turns to the chat that replaced them.
  describe.each<[string, () => Promise<boolean>]>([
    ["New chat", () => chatState().newChat()],
    ["opening a chat", () => chatState().openChat(putAwayId)],
  ])("%s while a restore is mid-way", (_name, swap) => {
    it("is refused, and the restore lands in the chat it began in", async () => {
      await say("an older topic", tl("a1"));
      putAwayId = chatState().transcriptId!;
      await chatState().newChat();
      await say("one", tl("t1"));
      await say("two", tl("t2"));
      const current = chatState().transcriptId!;
      let release!: () => void;
      const held = new Promise<void>((r) => (release = r));
      vi.mocked(replaceTimeline).mockImplementationOnce(async (_store, timeline) => {
        await held; // the timeline swap has been asked for and has not answered
        useEditor.setState({ timeline });
        return true;
      });
      const restoring = chatState().restoreTo(turnIds()[0]);
      await tick();
      const files = snapshotFiles();

      expect(await swap()).toBe(false);

      expect(chatState().switching).toBe(false);
      expect(disk.fs.files).toEqual(files); // the refused swap wrote nothing
      release();
      expect(await restoring).toMatchObject({ text: "one" });
      // Its work is on the chat that was open when it began: under that id, on screen and on disk.
      expect(chatState().transcriptId).toBe(current);
      expect(chatState().turns.map((t) => Boolean(t.undone))).toEqual([true, true]);
      expect(openFile()).toMatchObject({ id: current });
      expect(openFile().requests.map((r: Any) => r.undone)).toEqual([true, true]);
      // Once it is done the swap goes ahead.
      expect(await swap()).toBe(true);
      expect(chatState().transcriptId).not.toBe(current);
    });
  });
});

let putAwayId = "";

// ── Going back over work made outside the chat ────────────────────────────────────────────────
// A restore, an undo and a redo all replace the timeline with a snapshot this chat took, so all of
// them must ask before replacing work the chat did not make. One conformance table, every member.
type Rewind = "restore" | "undo" | "redo" | "undo_restore";

/** A chat with one turn (t0 -> t1), arranged so `kind` can run, and what it does when it does. */
async function arrange(kind: Rewind) {
  await say("first edit", tl("t1")); // checkpoint t0, ends on t1
  const turnId = turnIds()[0];
  if (kind === "redo") await chatState().undo(); // the screen is back on t0
  if (kind === "undo_restore") await chatState().restoreTo(turnId); // the screen is on t0, one click from t1
  vi.mocked(replaceTimeline).mockClear();
  const act = (opts?: { confirmed?: boolean }): Promise<unknown> => {
    switch (kind) {
      case "restore":
        return chatState().restoreTo(turnId, opts);
      case "undo":
        return chatState().undo(opts);
      case "redo":
        return chatState().redo(opts);
      default:
        return chatState().undoRestore(opts);
    }
  };
  // What it replaces the timeline with.
  const target = { restore: tl("t0"), undo: tl("t0"), redo: tl("t1"), undo_restore: tl("t1") }[
    kind
  ];
  return { act, turnId, target };
}

describe.each<Rewind>(["restore", "undo", "redo", "undo_restore"])(
  "%s over work made outside the chat",
  (kind) => {
    it("goes straight ahead when nothing outside the chat changed the project", async () => {
      const { act, target } = await arrange(kind);
      await act();
      expect(chatState().rewind).toBeNull();
      expect(replaceTimeline).toHaveBeenCalledTimes(1);
      expect(liveTimeline()).toEqual(target);
    });

    it("asks first when the project was changed by hand, and changes nothing until told to", async () => {
      const { act, target } = await arrange(kind);
      const turns = JSON.stringify(chatState().turns);
      useEditor.setState({ timeline: tl("hand-edit") });

      await act();

      expect(chatState().rewind).toMatchObject({ action: kind });
      expect(replaceTimeline).not.toHaveBeenCalled();
      expect(liveTimeline()).toEqual(tl("hand-edit")); // the hand edit is still there
      expect(JSON.stringify(chatState().turns)).toBe(turns);

      await chatState().confirmRewind();

      expect(chatState().rewind).toBeNull();
      expect(replaceTimeline).toHaveBeenCalledTimes(1);
      expect(liveTimeline()).toEqual(target);
    });

    it("keeps the work when the person says no", async () => {
      const { act } = await arrange(kind);
      useEditor.setState({ timeline: tl("hand-edit") });
      await act();
      chatState().cancelRewind();
      expect(chatState().rewind).toBeNull();
      expect(replaceTimeline).not.toHaveBeenCalled();
      expect(liveTimeline()).toEqual(tl("hand-edit"));
    });

    // The turns a rewind read when it began are written back when it ends, so a job's turn started in between would be
    // dropped: a finished job waits for it, as it waits for a swap of chats.
    it("holds a background job that finishes meanwhile, then delivers it into the chat it leaves", async () => {
      const { act } = await arrange(kind);
      let release!: () => void;
      const held = new Promise<void>((r) => (release = r));
      vi.mocked(replaceTimeline).mockImplementationOnce(async (_store, timeline) => {
        await held; // the timeline swap has been asked for and has not answered
        useEditor.setState({ timeline });
        return true;
      });
      vi.useFakeTimers();
      h.runnerStart.mockClear();
      const going = act();
      try {
        await vi.advanceTimersByTimeAsync(0);
        notifyJobSettled(CHAT_DIR, {
          id: "j1",
          tool: "generate_image",
          label: "a still",
          status: "done",
          startedBy: "chat",
          media_refs: ["media_gen_1"],
        });
        await vi.advanceTimersByTimeAsync(2000);
        expect(h.runnerStart).not.toHaveBeenCalled(); // not into turns about to be written over
        expect(pendingJobNotes(CHAT_DIR)).toHaveLength(1); // and not dropped
      } finally {
        release(); // even when it fails: a rewind left under way would refuse the next tests' chats
        await vi.advanceTimersByTimeAsync(0);
        await going;
      }
      await vi.advanceTimersByTimeAsync(2000);
      expect(h.runnerStart).toHaveBeenCalledTimes(1);
      expect(h.runnerStart.mock.calls[0][0]).toContain("media_gen_1");
      expect(chatState().turns.at(-1)).toMatchObject({ system: true, undone: false });
    });
  },
);

// ── A rewind lets go of the turn it takes back ────────────────────────────────────────────────
// Restore Checkpoint and undo hide the chat's last turn, so nothing of it may run or land again: not its Continue, not
// the card it waits on, not an edit its execution commits late. One table, both rewinds that hide a turn.
describe.each<[string, () => Promise<unknown>]>([
  ["Restore Checkpoint", () => chatState().restoreTo(turnIds()[1])],
  ["undo", () => chatState().undo()],
])("a turn %s takes back", (_name, rewind) => {
  /** "one" is done; "two", which edited nothing, stopped the way `stop` leaves it, the chat's to go on with. */
  async function twoTurns(stop: () => void): Promise<void> {
    await say("one", tl("t1"));
    await chatState().send("two");
    stop();
  }
  const paused = () => emit("turn_paused", { can_continue: true });

  it("paused at Continue: Continue goes, and runs nothing", async () => {
    await twoTurns(paused);
    expect(chatState().canContinue).toBe(true);
    await rewind();
    expect(chatState().turns.map((t) => Boolean(t.undone))).toEqual([false, true]);
    expect(chatState().canContinue).toBe(false);
    h.runnerContinue.mockClear();
    await chatState().continueRun();
    expect(h.runnerContinue).not.toHaveBeenCalled();
  });

  it("waiting for an OK: the card goes, the turn ends, and its execution can commit nothing more", async () => {
    try {
      await activateChatProject("p1");
      await twoTurns(() =>
        emit("awaiting_approval", {
          calls: [{ call_id: "c1", name: "generate_image", arguments: { prompt: "a cup" } }],
        }),
      );
      const origin = {
        chatSessionId: chatState().transcriptId!,
        branchId: 0,
        executionId: chatState().execToken!,
      };
      expect(isChatExecutionCurrent("p1", origin)).toBe(true);
      await rewind();
      expect(chatState().pending).toBeNull();
      expect(chatState().turns.at(-1)).toMatchObject({ undone: true, status: "done" });
      expect(isChatExecutionCurrent("p1", origin)).toBe(false); // a tool still running for it lands nothing
    } finally {
      deactivateChatProject("p1");
    }
  });

  // Review round 1 of art-daddy/artdaddy#288, F3: the model read that the person sent a new message, which never came.
  it("waiting for an OK: the model is told its call did not run because the person went back, not that a message came", async () => {
    const call = { call_id: "c1", name: "generate_image", arguments: { prompt: "a cup" } };
    h.runnerUnrun.push(call);
    await twoTurns(() => emit("awaiting_approval", { calls: [call] }));
    await rewind();
    const parts = chatState().turns[1].parts as Any[];
    const answer = parts.find((p) => p.kind === "tool_result" && p.call_id === "c1");
    expect(answer?.model_result).toMatchObject({ ok: false, not_run: true });
    expect(answer.model_result.reason).toMatch(/went back/);
    expect(answer.model_result.reason).not.toMatch(/new message/);
    // The person reads the same: one note, in the reply.
    expect(parts.filter((p) => p.kind === "notice")).toEqual([
      expect.objectContaining({ text: expect.stringMatching(/went back/) }),
    ]);
  });

  it("asked first and told no, lets go of nothing: Continue is still on offer, and runs", async () => {
    await twoTurns(paused);
    useEditor.setState({ timeline: tl("hand-edit") });
    await rewind();
    expect(chatState().rewind).not.toBeNull();
    chatState().cancelRewind();
    expect(chatState().canContinue).toBe(true);
    h.runnerContinue.mockClear();
    await chatState().continueRun();
    expect(h.runnerContinue).toHaveBeenCalledTimes(1);
  });
});

describe("Restore Checkpoint in a chat that is not the one that last edited the project", () => {
  it("asks before it throws away what another chat did, then restores this chat's own state", async () => {
    await say("trim the intro", tl("a1")); // chat A: t0 -> a1
    const a = chatState().transcriptId!;
    const aTurn = turnIds()[0];
    await chatState().newChat();
    await say("add a title", tl("b1")); // chat B: edits the project on, a1 -> b1

    await chatState().openChat(a);
    const prompt = await chatState().restoreTo(aTurn);

    expect(prompt).toBeNull(); // not yet
    expect(chatState().rewind).toEqual({ action: "restore", turnId: aTurn });
    expect(liveTimeline()).toEqual(tl("b1")); // chat B's work is still on screen

    const handed = await chatState().confirmRewind();

    expect(handed).toEqual({ text: "trim the intro", attachments: [] });
    expect(liveTimeline()).toEqual(tl("t0")); // before chat A's turn
    expect(chatState().turns[0].undone).toBe(true);
    expect(chatState().restored).toMatchObject({ turnId: aTurn, before: tl("b1") });
  });

  it("does not ask a chat that has not been left: its own state is on screen", async () => {
    await say("one", tl("t1"));
    await say("two", tl("t2"));
    expect(await chatState().restoreTo(turnIds()[1])).toEqual({ text: "two", attachments: [] });
    expect(chatState().rewind).toBeNull();
    expect(liveTimeline()).toEqual(tl("t1"));
  });

  it("does not ask when there is no snapshot to compare with (a chat from before checkpoints)", async () => {
    await chatState().send("old chat message");
    emit("turn_done", sessionState());
    useChat.setState({
      turns: chatState().turns.map((t) => ({ ...t, checkpoint: null, timelineAfter: null })),
    });
    expect(await chatState().restoreTo(turnIds()[0])).toMatchObject({ text: "old chat message" });
    expect(chatState().rewind).toBeNull();
  });
});

// ── Undo restore ─────────────────────────────────────────────────────────────────────────────────
describe("Undo restore", () => {
  /** Three turns on t1, t2, t3; the person restores to before the second. */
  async function restored() {
    await say("one", tl("t1"));
    await say("two", tl("t2"));
    await say("three", tl("t3"));
    const ids = turnIds();
    await chatState().restoreTo(ids[1]);
    return ids;
  }

  it("keeps what was on screen and the turns the restore hid, and saves them with the chat", async () => {
    const ids = await restored();
    expect(liveTimeline()).toEqual(tl("t1"));
    expect(chatState().restored).toEqual({
      turnId: ids[1],
      before: tl("t3"),
      hid: [ids[1], ids[2]],
    });
    expect(openFile().restore).toEqual({ turnId: ids[1], before: tl("t3"), hid: [ids[1], ids[2]] });
  });

  it("brings the timeline and the turns back in one step", async () => {
    const ids = await restored();
    expect(await chatState().undoRestore()).toBe(true);
    expect(liveTimeline()).toEqual(tl("t3"));
    expect(chatState().turns.map((t) => Boolean(t.undone))).toEqual([false, false, false]);
    expect(chatState().turns.map((t) => t.id)).toEqual(ids);
    expect(chatState().restored).toBeNull();
    expect(openFile().restore).toBeUndefined();
    expect(openFile().requests.map((r: Any) => r.undone)).toEqual([false, false, false]);
    expect(chatState().session).toMatchObject({ can_undo: true, can_redo: false });
  });

  it("is gone once the next message is sent: the hidden turns are then gone for good", async () => {
    await restored();
    await say("something else", tl("t9"));
    expect(chatState().restored).toBeNull();
    expect(openFile().restore).toBeUndefined();
    expect(await chatState().undoRestore()).toBe(false);
  });

  it.each([
    ["an undo", () => chatState().undo()],
    ["a redo", () => chatState().redo()],
  ])("is gone after %s: the hidden turns no longer line up", async (_name, act) => {
    await restored();
    await act();
    expect(chatState().restored).toBeNull();
    expect(openFile().restore).toBeUndefined();
  });

  it("a second restore keeps the first under it: undoing them in turn returns to where each began", async () => {
    const ids = await restored(); // timeline t1, turns two+three hidden
    await chatState().restoreTo(ids[0]); // further back: timeline t0
    expect(chatState().restored).toEqual({
      turnId: ids[0],
      before: tl("t1"),
      hid: [ids[0]],
      prev: { turnId: ids[1], before: tl("t3"), hid: [ids[1], ids[2]] },
    });
    expect(await chatState().undoRestore()).toBe(true);
    expect(liveTimeline()).toEqual(tl("t1"));
    expect(chatState().turns.map((t) => Boolean(t.undone))).toEqual([false, true, true]);
    // The first restore is the next to undo, on screen and in the saved chat.
    expect(chatState().restored).toEqual({
      turnId: ids[1],
      before: tl("t3"),
      hid: [ids[1], ids[2]],
    });
    await flush();
    expect(openFile().restore).toEqual({ turnId: ids[1], before: tl("t3"), hid: [ids[1], ids[2]] });
    expect(await chatState().undoRestore()).toBe(true);
    expect(liveTimeline()).toEqual(tl("t3"));
    expect(chatState().turns.map((t) => Boolean(t.undone))).toEqual([false, false, false]);
    expect(chatState().restored).toBeNull();
  });

  it("brings back, one at a time, the turns an older build's Undo hid, each with the timeline it ended on", async () => {
    await say("one", tl("t1"));
    await say("two", tl("t2"));
    // What the older build's composer Undo left, twice: the turns marked undone, the timeline where the first began,
    // and no restore record.
    useChat.setState({
      turns: chatState().turns.map((t) => ({ ...t, undone: true })),
      restored: null,
    });
    useEditor.setState({ timeline: tl("t0") });

    expect(await chatState().undoRestore()).toBe(true);
    expect(liveTimeline()).toEqual(tl("t1"));
    expect(chatState().turns.map((t) => Boolean(t.undone))).toEqual([false, true]);
    expect(await chatState().undoRestore()).toBe(true);
    expect(liveTimeline()).toEqual(tl("t2"));
    expect(chatState().turns.map((t) => Boolean(t.undone))).toEqual([false, false]);
    await flush();
    expect(openFile().requests.map((r: Any) => r.undone)).toEqual([false, false]);
    expect(await chatState().undoRestore()).toBe(false); // nothing is left hidden
  });

  // Any mix of restores, messages, hand edits, Undo restores, reopenings and (older builds') undos, then Undo restore
  // until it offers nothing. What a restore replaced, the agent's work and hand edits alike, comes back when Undo restore
  // is pressed: the newest restore first, with exactly the timeline it replaced and the turns it hid, until a message
  // moves the chat on. What a message moved the chat past stays gone, and the saved chat says what the screen says. With
  // no message and no hand edit, every turn comes back and the timeline is where the chat last left it.
  it("never loses what a restore replaced, in any mix of restores, messages, hand edits and Undo restores", async () => {
    /** A number: restore before that shown turn (modulo how many are shown). */
    type Op = number | "send" | "hand" | "undoRestore" | "reopen" | "olderUndo";
    const op = fc.oneof(
      { arbitrary: fc.nat({ max: 3 }) as fc.Arbitrary<Op>, weight: 3 },
      { arbitrary: fc.constant<Op>("send"), weight: 2 },
      { arbitrary: fc.constant<Op>("hand"), weight: 2 },
      { arbitrary: fc.constant<Op>("undoRestore"), weight: 2 },
      { arbitrary: fc.constant<Op>("reopen"), weight: 1 },
      { arbitrary: fc.constant<Op>("olderUndo"), weight: 1 },
    );
    const examples: [number, Op[]][] = [
      // The second review's journey: back before A, send B, a hand edit, back before B, Undo restore.
      [1, [0, "send", "hand", 0, "undoRestore"]],
      // A restore kept under a newer one across a turn the chat moved past, then both undone.
      [2, [1, "send", "hand", 1, 0, "undoRestore", "undoRestore"]],
    ];
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 4 }),
        fc.array(op, { minLength: 1, maxLength: 8 }),
        async (n, ops) => {
          await openProject();
          let made = 0;
          for (let k = 1; k <= n; k += 1) await say(`turn ${k}`, tl(`t${++made}`));
          /** What each restore since the chat last moved on replaced and hid, newest last: what Undo restore owes. */
          const owed: { before: Any; hid: string[] }[] = [];
          /** Turns hidden when a message was sent: the chat moved past them. */
          const gone = new Set<string>();
          const hiddenIds = () =>
            chatState()
              .turns.filter((t) => t.undone)
              .map((t) => t.id);
          const agree = async () => {
            if (chatState().rewind) await chatState().confirmRewind();
          };
          /** Press Undo restore, agreeing if asked. False when it offered nothing. */
          const undoRestore = async (): Promise<boolean> => {
            const want = owed.at(-1);
            const hiddenBefore = hiddenIds();
            if (!(await chatState().undoRestore())) {
              if (!chatState().rewind) {
                expect(want).toBeUndefined(); // it offers nothing only once nothing is owed
                return false;
              }
              await chatState().confirmRewind();
            }
            if (want) {
              // The newest restore, whole: exactly the timeline it replaced, and exactly the turns it hid.
              const name = (t: Any) => t?.tracks?.[0]?.clips?.[0]?.id;
              expect(name(liveTimeline())).toBe(name(want.before));
              expect(liveTimeline()).toEqual(want.before);
              expect(hiddenIds()).toEqual(hiddenBefore.filter((id) => !want.hid.includes(id)));
              owed.pop();
            }
            return true;
          };
          for (const o of ops) {
            if (o === "send") {
              for (const id of hiddenIds()) gone.add(id);
              owed.length = 0;
              await say(`turn ${made + 1}`, tl(`t${++made}`));
            } else if (o === "hand") {
              useEditor.setState({ timeline: tl(`h${++made}`) });
            } else if (o === "undoRestore") {
              await undoRestore();
            } else if (o === "reopen") {
              await flush();
              await chatState().load("p1");
            } else if (o === "olderUndo") {
              // What an older build's composer Undo did: hide the last shown turn and drop the restore record.
              const shownBefore = chatState().turns.filter((t) => !t.undone).length;
              await chatState().undo();
              await agree();
              if (chatState().turns.filter((t) => !t.undone).length < shownBefore) owed.length = 0;
            } else {
              const turns = chatState().turns;
              const shown = turns.filter((t) => !t.undone);
              if (!shown.length) continue;
              const at = turns.indexOf(shown[o % shown.length]);
              const before = liveTimeline();
              const hid = turns
                .slice(at)
                .filter((t) => !t.undone)
                .map((t) => t.id);
              await chatState().restoreTo(turns[at].id);
              await agree();
              owed.push({ before, hid });
            }
            await flush();
            expect(openFile().requests.map((r: Any) => Boolean(r.undone))).toEqual(
              chatState().turns.map((t) => Boolean(t.undone)),
            );
          }
          const most = chatState().turns.length;
          for (let step = 0; step <= most; step += 1) {
            if (!ops.includes("send")) {
              // With no message sent, the hidden turns are the chat's end at every step.
              const hidden = chatState().turns.map((t) => Boolean(t.undone));
              const first = hidden.indexOf(true);
              expect(first < 0 || hidden.slice(first).every(Boolean)).toBe(true);
            }
            if (!(await undoRestore())) break;
          }
          expect(owed).toEqual([]); // every restore was undone, newest first
          expect(chatState().turns.at(-1)?.undone).toBe(false); // nothing is left hidden at the chat's end
          if (!ops.includes("olderUndo")) expect(hiddenIds().sort()).toEqual([...gone].sort());
          if (!ops.includes("send") && !ops.includes("hand")) {
            expect(chatState().turns.map((t) => Boolean(t.undone))).toEqual(Array(n).fill(false));
            expect(liveTimeline()).toEqual(tl(`t${n}`));
          }
          await flush();
          expect(openFile().requests.map((r: Any) => Boolean(r.undone))).toEqual(
            chatState().turns.map((t) => Boolean(t.undone)),
          );
        },
      ),
      { numRuns: 100, examples },
    );
  });

  it("survives closing and reopening the project", async () => {
    const ids = await restored();
    await chatState().load("p1");
    expect(chatState().restored).toEqual({
      turnId: ids[1],
      before: tl("t3"),
      hid: [ids[1], ids[2]],
    });
    expect(await chatState().undoRestore()).toBe(true);
    expect(liveTimeline()).toEqual(tl("t3"));
  });

  it("travels with the chat when it is put away and opened again", async () => {
    const ids = await restored();
    const id = chatState().transcriptId!;
    await chatState().newChat();
    expect(chatState().restored).toBeNull(); // the new chat has none
    await chatState().openChat(id);
    expect(chatState().restored).toEqual({
      turnId: ids[1],
      before: tl("t3"),
      hid: [ids[1], ids[2]],
    });
    expect(await chatState().undoRestore()).toBe(true);
    expect(liveTimeline()).toEqual(tl("t3"));
  });

  it("is not trusted when the file no longer matches: its turn is not hidden", async () => {
    const ids = await restored();
    const file = openFile();
    file.requests[1].undone = false; // an edit by hand, or another build
    disk.fs.files.set(OPEN, JSON.stringify(file));
    await chatState().load("p1");
    expect(ids).toHaveLength(3);
    expect(chatState().restored).toBeNull();
  });

  it("is not offered when a timeline was replaced but what it replaced is unknown", async () => {
    await say("one", tl("t1"));
    useEditor.setState({ timeline: null });
    await chatState().restoreTo(turnIds()[0]);
    expect(chatState().turns[0].undone).toBe(true);
    expect(chatState().restored).toBeNull(); // nothing could bring the timeline back
  });

  it("never rides along to the model", async () => {
    await restored();
    // The turn the restore hid sends nothing more (its runner is retired), so the next request is the next message's.
    await chatState().send("and now this");
    const sent = await lastRequestBody("and now this");
    expect(sent.transcript.requests.at(-1).message.text).toContain("and now this");
    const body = JSON.stringify(sent);
    expect(body).not.toContain('"restore"');
    expect(body).not.toContain("media_t3"); // the snapshot it holds
  });

  it("is refused while the assistant is working or a chat is being swapped", async () => {
    await restored();
    useChat.setState({ streaming: true });
    expect(await chatState().undoRestore()).toBe(false);
    useChat.setState({ streaming: false, switching: true });
    expect(await chatState().undoRestore()).toBe(false);
    expect(chatState().restored).not.toBeNull();
  });

  // Review round 1 of art-daddy/artdaddy#288, F1. Only the person's own next message moves the chat past a restore: the
  // app's own turn (a background job that finished) never takes Undo restore away, and Undo restore brings the hidden
  // turns back before it.
  describe("after the app's own turn about a finished job", () => {
    // The review's replay, as it wrote it: the job finishes while the restore is under way.
    it("can undo Restore Checkpoint after only a background job finished", async () => {
      const before = emptyTimeline();
      useEditor.setState({ timeline: before });
      await say("Start a reel", before);
      const attachment = { path: "library/street.png", kind: "image" };
      const withTitle: Timeline = {
        ...before,
        tracks: [
          {
            id: "titles",
            kind: "text",
            z: 0,
            clips: [
              {
                id: "my-title",
                kind: "text",
                content: "Opening",
                timeline_in: 0,
                timeline_out: 90,
              },
            ],
          },
        ],
      } as Timeline;
      await chatState().send("Put a title on this", [attachment]);
      useEditor.setState({ timeline: withTitle });
      emit("text", { text: "Your title is on the timeline." });
      emit("turn_done", sessionState());
      await flush();
      const { id } = chatState().turns.at(-1)!;

      vi.useFakeTimers();
      let release!: () => void;
      const held = new Promise<void>((resolve) => (release = resolve));
      vi.mocked(replaceTimeline).mockImplementationOnce(async (_store, timeline) => {
        await held;
        useEditor.setState({ timeline });
        return true;
      });
      h.runnerStart.mockClear().mockImplementationOnce(async () => {
        emit("text", { text: "The earlier generation finished." });
        emit("turn_done", sessionState());
      });
      notifyJobSettled(CHAT_DIR, {
        id: "earlier-job",
        tool: "generate_image",
        label: "a still",
        status: "done",
        startedBy: "chat",
        media_refs: ["media_finished"],
      });
      // Let almost all of the batching window pass, then let its timer fire during the rewind.
      await vi.advanceTimersByTimeAsync(1400);
      const rewinding = chatState().restoreTo(id);
      try {
        await vi.advanceTimersByTimeAsync(100);
      } finally {
        release();
      }
      expect(await rewinding).toEqual({ text: "Put a title on this", attachments: [attachment] });
      await vi.advanceTimersByTimeAsync(0);
      expect(h.runnerStart).toHaveBeenCalledTimes(1);
      expect(h.runnerStart.mock.calls[0][0]).toContain("media_finished");
      expect(liveTimeline()).toEqual(before);

      const undone = await chatState().undoRestore();
      const turn = chatState().turns.find((t) => t.id === id);
      expect({
        undoRestored: undone,
        titleOnTimeline: liveTimeline().tracks[0]?.clips[0]?.id ?? null,
        replyVisible: turn?.undone === false ? turn.parts[0]?.text : null,
        attachmentVisible: turn?.undone === false ? turn.attachments[0]?.path : null,
      }).toEqual({
        undoRestored: true,
        titleOnTimeline: "my-title",
        replyVisible: "Your title is on the timeline.",
        attachmentVisible: attachment.path,
      });
    });

    it("stays on offer, saved with the chat, and brings the hidden turns back before the job's turn", async () => {
      const ids = await restored();
      const job = await jobFinishes("j1");
      const record = { turnId: ids[1], before: tl("t3"), hid: [ids[1], ids[2]] };
      expect(chatState().restored).toEqual(record);
      expect(openFile().restore).toEqual(record);

      expect(await chatState().undoRestore()).toBe(true);
      expect(liveTimeline()).toEqual(tl("t3"));
      expect(turnIds()).toEqual([...ids, job]);
      expect(chatState().turns.map((t) => Boolean(t.undone))).toEqual([false, false, false, false]);
      expect(chatState().restored).toBeNull();
      await flush();
      expect(openFile().restore).toBeUndefined();
      expect(openFile().requests.map((r: Any) => r.undone)).toEqual([false, false, false, false]);
    });

    // The job's turn may have placed what it made: Undo restore would replace that, so it asks first, as it does for a
    // hand edit, and changes nothing until told to.
    it("asks first when the job's turn changed the timeline, and never replaces that edit unasked", async () => {
      const ids = await restored();
      const job = await jobFinishes("j1", tl("j1-placed"));
      vi.mocked(replaceTimeline).mockClear();

      expect(await chatState().undoRestore()).toBe(false);
      expect(chatState().rewind).toMatchObject({ action: "undo_restore" });
      expect(replaceTimeline).not.toHaveBeenCalled();
      expect(liveTimeline()).toEqual(tl("j1-placed"));

      chatState().cancelRewind();
      expect(liveTimeline()).toEqual(tl("j1-placed")); // told no: the job's edit stays
      expect(chatState().restored).toMatchObject({ turnId: ids[1] }); // and the way back is still there

      expect(await chatState().undoRestore()).toBe(false);
      await chatState().confirmRewind();
      expect(liveTimeline()).toEqual(tl("t3"));
      expect(turnIds()).toEqual([...ids, job]);
      expect(chatState().turns.map((t) => Boolean(t.undone))).toEqual([false, false, false, false]);
    });

    // What the model reads after it: every turn in the order the chat shows them, each call paired with its answer, and
    // the call the restore took back answered as not run because the person went back.
    it("sends the model the turns in order, each call with its answer, and the call the restore took back as not run", async () => {
      await say("one", tl("t1"));
      await say("two", tl("t2"));
      const call = { call_id: "c1", name: "generate_image", arguments: { prompt: "a cup" } };
      h.runnerUnrun.push(call);
      await chatState().send("three");
      emit("awaiting_approval", { calls: [call] });
      await flush();
      const ids = turnIds();
      await chatState().restoreTo(ids[1]);
      h.runnerUnrun.length = 0;
      const job = await jobFinishes("j1");
      expect(await chatState().undoRestore()).toBe(true);

      await chatState().send("and now this");
      const requests = (await lastRequestBody("and now this")).transcript.requests as Any[];
      expect(requests.map((r) => r.id)).toEqual([...ids, job, turnIds().at(-1)]);
      expect(requests.map((r) => Boolean(r.undone))).toEqual([false, false, false, false, false]);
      for (const r of requests) {
        const parts = (r.response ?? []) as Any[];
        const callIds = (kind: string) =>
          parts.filter((p) => p.kind === kind).map((p) => p.call_id);
        expect(callIds("tool_result")).toEqual(callIds("tool_call"));
      }
      const answer = (requests[2].response as Any[]).find(
        (p) => p.kind === "tool_result" && p.call_id === "c1",
      );
      expect(answer.model_result).toMatchObject({ not_run: true });
      expect(answer.model_result.reason).toMatch(/went back/);
      expect(answer.model_result.reason).not.toMatch(/new message/);
    });

    it.each<[string, () => Promise<void>]>([
      [
        "the project is closed and opened again",
        async () => {
          await flush();
          await chatState().load("p1");
        },
      ],
      [
        "the chat is put away and opened again",
        async () => {
          const id = chatState().transcriptId!;
          await chatState().newChat();
          expect(chatState().restored).toBeNull(); // the new chat has none
          await chatState().openChat(id);
        },
      ],
    ])("is still on offer when %s", async (_name, reopen) => {
      const ids = await restored();
      const job = await jobFinishes("j1");
      await reopen();
      expect(chatState().turns.at(-1)).toMatchObject({ id: job, system: true });
      expect(chatState().restored).toEqual({
        turnId: ids[1],
        before: tl("t3"),
        hid: [ids[1], ids[2]],
      });
      expect(await chatState().undoRestore()).toBe(true);
      expect(liveTimeline()).toEqual(tl("t3"));
      expect(turnIds()).toEqual([...ids, job]);
      expect(chatState().turns.map((t) => Boolean(t.undone))).toEqual([false, false, false, false]);
    });

    it("a second restore made after it keeps the first under it: undoing them in turn returns to where each began", async () => {
      await say("one", tl("t1"));
      await say("two", tl("t2"));
      await say("three", tl("t3"));
      const ids = turnIds();
      await chatState().restoreTo(ids[2]); // back before three: the timeline t2
      const job = await jobFinishes("j1");
      await chatState().restoreTo(ids[1]); // further back, before two: it hides two and the job's turn
      const first = { turnId: ids[2], before: tl("t3"), hid: [ids[2]] };
      expect(chatState().restored).toEqual({
        turnId: ids[1],
        before: tl("t2"),
        hid: [ids[1], job],
        prev: first,
      });
      expect(liveTimeline()).toEqual(tl("t1"));

      expect(await chatState().undoRestore()).toBe(true);
      expect(liveTimeline()).toEqual(tl("t2"));
      expect(chatState().turns.map((t) => Boolean(t.undone))).toEqual([false, false, true, false]);
      expect(chatState().restored).toEqual(first);

      expect(await chatState().undoRestore()).toBe(true);
      expect(liveTimeline()).toEqual(tl("t3"));
      expect(turnIds()).toEqual([...ids, job]);
      expect(chatState().turns.map((t) => Boolean(t.undone))).toEqual([false, false, false, false]);
      expect(chatState().restored).toBeNull();
    });

    it("is gone once the person sends a message after it: the hidden turns are then gone for good", async () => {
      await restored();
      await jobFinishes("j1");
      await say("something else", tl("t9"));
      expect(chatState().restored).toBeNull();
      expect(openFile().restore).toBeUndefined();
      expect(await chatState().undoRestore()).toBe(false);
    });

    // Review round 2 of art-daddy/artdaddy#288, F1. The job's turn may be waiting for the person when Undo restore is
    // pressed, and putting the timeline back can wait behind another write to the project. Nothing of that turn runs
    // during the wait: an answer is not taken (its card, Continue or Try again stays up, to be answered after), and what
    // Undo restore writes after the wait is the chat as it is then.
    describe("while Undo restore waits to put the timeline back", () => {
      const call = { call_id: "c1", name: "generate_image", arguments: { prompt: "a cup" } };
      const asks = () => emit("awaiting_approval", { calls: [call] });
      const pauses = () => emit("turn_paused", { can_continue: true });
      const fails = () => emit("error", { error: "The service is busy." });
      // What a test left waiting is let go after it, pass or fail, so a failure cannot leave the next test's chat busy.
      const letGo: Array<() => unknown> = [];
      afterEach(async () => {
        for (const go of letGo.splice(0)) await go();
      });

      /** Restore before "two"; the job's turn stops the way `stop` leaves it; Undo restore starts, and waits until
       *  `putBack` says how putting the timeline back ended: written, not written, or an error. */
      async function waiting(stop: () => void) {
        const ids = await restored();
        const job = await jobTurn("j1", stop);
        let putBack!: (outcome: boolean | Error) => void;
        const outcome = new Promise<boolean | Error>((resolve) => (putBack = resolve));
        vi.mocked(replaceTimeline).mockImplementationOnce(async (_store, timeline) => {
          const written = await outcome;
          if (written instanceof Error) throw written;
          if (written) useEditor.setState({ timeline });
          return written;
        });
        const undoing = chatState().undoRestore();
        letGo.push(async () => {
          putBack(false);
          await undoing.catch(() => undefined);
        });
        expect(vi.mocked(replaceTimeline).mock.lastCall?.[1]).toEqual(tl("t3")); // it is waiting
        return { ids, job, undoing, putBack };
      }

      it.each<[string, () => void, () => Promise<void>, () => boolean]>([
        [
          "Allow",
          asks,
          () => chatState().approve("c1"),
          () => Boolean(chatState().pending?.length),
        ],
        [
          "Deny",
          asks,
          () => chatState().deny(undefined, "c1"),
          () => Boolean(chatState().pending?.length),
        ],
        ["Continue", pauses, () => chatState().continueRun(), () => chatState().canContinue],
        ["Try again", fails, () => chatState().retry(), () => chatState().canRetry],
      ])(
        "%s is not taken during the wait; it is still on offer after it, and taken then",
        async (_name, stop, answer, offered) => {
          const { ids, job, undoing, putBack } = await waiting(stop);
          const status = chatState().turns.at(-1)!.status;
          expect(offered()).toBe(true);

          await answer();
          expect(offered()).toBe(true);
          expect(chatState().turns.at(-1)!.status).toBe(status);

          putBack(true);
          expect(await undoing).toBe(true);
          expect(liveTimeline()).toEqual(tl("t3"));
          expect(turnIds()).toEqual([...ids, job]);
          expect(chatState().turns.map((t) => Boolean(t.undone))).toEqual([
            false,
            false,
            false,
            false,
          ]);
          expect(offered()).toBe(true);
          expect(chatState().turns.at(-1)!.status).toBe(status);

          await answer();
          expect(offered()).toBe(false);
        },
      );

      // Stop is never held. What Undo restore writes after the wait is the chat as it is then, so the end Stop gave the
      // turn stays: the turn is not put back to waiting with no card to answer.
      it("Stop still ends the job's turn during the wait, and that end is what is written and saved", async () => {
        const { job, undoing, putBack } = await waiting(asks);
        await chatState().stop();
        expect(chatState().pending).toBeNull();

        putBack(true);
        expect(await undoing).toBe(true);
        expect(chatState().turns.at(-1)).toMatchObject({ id: job, status: "done", undone: false });
        expect(chatState().pending).toBeNull();
        await flush();
        expect(openFile().requests.at(-1)).toMatchObject({ id: job });
        expect(openFile().requests.at(-1).unfinished).toBeUndefined();
      });

      it.each<[string, boolean | Error]>([
        ["is not written (the project began closing)", false],
        ["fails", new Error("the disk is full")],
      ])(
        "when putting the timeline back %s, the card answers again and Undo restore is still on offer",
        async (_name, outcome) => {
          const { ids, undoing, putBack } = await waiting(asks);
          putBack(outcome);
          if (outcome instanceof Error) await expect(undoing).rejects.toThrow(outcome.message);
          else expect(await undoing).toBe(false);
          expect(liveTimeline()).toEqual(tl("t1"));
          expect(chatState().turns.map((t) => Boolean(t.undone))).toEqual([
            false,
            true,
            true,
            false,
          ]);
          expect(chatState().restored).toMatchObject({ turnId: ids[1] });

          await chatState().approve("c1");
          expect(chatState().pending).toEqual([]);
        },
      );

      // A call that ignores Stop keeps running after the turn has ended, and may still edit the timeline: Undo restore
      // does not start under it, as a rewind never does (a rewind lets go of the turn first, and this one leaves it be).
      it("does not start while a call of the job's turn still runs after Stop, and starts once it is over", async () => {
        const ids = await restored();
        let over!: () => void;
        const running = new Promise<void>((resolve) => (over = resolve));
        letGo.push(() => over());
        const job = await jobTurn("j1", () => running);
        await chatState().stop();
        expect(chatState().streaming).toBe(false);
        vi.mocked(replaceTimeline).mockClear();

        expect(await chatState().undoRestore()).toBe(false);
        expect(replaceTimeline).not.toHaveBeenCalled();
        expect(chatState().restored).toMatchObject({ turnId: ids[1] });

        over();
        await tick();
        expect(await chatState().undoRestore()).toBe(true);
        expect(liveTimeline()).toEqual(tl("t3"));
        expect(turnIds()).toEqual([...ids, job]);
      });

      // "Continue" under a reply cut at its length limit (art-daddy/artdaddy#247) is held the same way. It was pressed for
      // the reply the restore left last; once Undo restore has brought the hidden turns back that reply is not the last
      // any more, and a press taken during the wait would have put the rest of it after them.
      describe("Continue under a reply cut at its length limit", () => {
        /** "one" is cut at its length limit, "two" and "three" follow, the chat goes back to before "two", and Undo
         *  restore starts and waits; Continue, pressed during the wait, is not taken. */
        async function pressedDuringTheWait() {
          await chatState().send("one");
          useEditor.setState({ timeline: tl("t1") });
          emit("text", { text: "The plan: the hook, then", finish_reason: "max_output_tokens" });
          emit("turn_done", sessionState());
          await flush();
          await say("two", tl("t2"));
          await say("three", tl("t3"));
          const ids = turnIds();
          await chatState().restoreTo(ids[1]);
          expect(turnToContinue(chatState().turns)?.id).toBe(ids[0]);
          let putBack!: (written: boolean) => void;
          const outcome = new Promise<boolean>((resolve) => (putBack = resolve));
          vi.mocked(replaceTimeline).mockImplementationOnce(async (_store, timeline) => {
            const written = await outcome;
            if (written) useEditor.setState({ timeline });
            return written;
          });
          const undoing = chatState().undoRestore();
          letGo.push(async () => {
            putBack(false);
            await undoing.catch(() => undefined);
          });
          expect(vi.mocked(replaceTimeline).mock.lastCall?.[1]).toEqual(tl("t3")); // it is waiting
          h.runnerStart.mockClear();

          await chatState().continueReply();
          expect(h.runnerStart).not.toHaveBeenCalled();
          expect(turnIds()).toEqual(ids);
          return { ids, putBack, undoing };
        }

        it("is not taken during the wait; once the hidden turns are back it is not on offer", async () => {
          const { ids, putBack, undoing } = await pressedDuringTheWait();
          putBack(true);
          expect(await undoing).toBe(true);
          expect(liveTimeline()).toEqual(tl("t3"));
          expect(turnIds()).toEqual(ids);
          expect(chatState().turns.map((t) => Boolean(t.undone))).toEqual([false, false, false]);
          // The cut reply is not the last any more: Continue is not on offer, and a press now sends nothing.
          expect(turnToContinue(chatState().turns)).toBeNull();
          await chatState().continueReply();
          expect(h.runnerStart).not.toHaveBeenCalled();
        });

        it("is taken when pressed again after a wait that did not put the timeline back, and moves the chat on", async () => {
          const { ids, putBack, undoing } = await pressedDuringTheWait();
          putBack(false);
          expect(await undoing).toBe(false);
          expect(chatState().restored).toMatchObject({ turnId: ids[1] });
          expect(turnToContinue(chatState().turns)?.id).toBe(ids[0]);

          await chatState().continueReply();
          expect(h.runnerStart).toHaveBeenCalledTimes(1);
          expect(chatState().turns.at(-1)).toMatchObject({
            system: true,
            userText: CONTINUE_PROMPT,
          });
          emit("text", { text: "the music last." });
          emit("turn_done", sessionState());
          await flush();
          // Pressed, it is the person's: the way back is gone, on screen and on disk.
          expect(chatState().restored).toBeNull();
          expect(openFile().restore).toBeUndefined();
          expect(await chatState().undoRestore()).toBe(false);
          const hidden = chatState().turns.filter((t) => t.undone);
          expect(hidden.map((t) => t.id)).toEqual(ids.slice(1));
        });
      });
    });
  });
});

describe("the open chat's file after every operation", () => {
  it("always holds the whole chat: its id, its totals and its turns (an undo used to drop the id)", async () => {
    await say("one", tl("t1"));
    await say("two", tl("t2"));
    const id = chatState().transcriptId!;
    for (const op of [
      () => chatState().undo(),
      () => chatState().redo(),
      () => chatState().restoreTo(turnIds()[1]),
      () => chatState().undoRestore(),
    ]) {
      await op();
      expect(openFile().id).toBe(id);
      expect(openFile().session).toMatchObject({ context_tokens: 1234 });
      expect(openFile().requests).toHaveLength(2);
    }
  });
});

describe("the assistant's controls", () => {
  it("a new chat store starts on gpt-6-luna at medium effort, which the picker offers for both of its models", () => {
    const start = getChatStore("controls-start").getState();
    disposeChatStore("controls-start");
    expect({ model: start.model, effort: start.effort }).toEqual({
      model: "gpt-6-luna",
      effort: "medium",
    });
    for (const model of PICKER_MODELS) expect(effortsFor(model)).toContain(start.effort);
  });

  it("the person's model and effort are not saved with the chat, so a changed default reaches everyone who updates", async () => {
    useChat.setState({ model: "gpt-6.1-sol", effort: "xhigh" });
    await say("make a reel", tl("t1"));
    await chatState().newChat();
    const saved = [...disk.fs.files.values()].join("\n");
    expect(saved).toContain("make a reel"); // the chat really was written, so the two lines below mean something
    expect(saved).not.toContain("gpt-6.1-sol");
    expect(saved).not.toContain("xhigh");
  });
});

// art-daddy/backlog#921: what the person typed and has not sent stays in the box until they send it or clear it, and each
// chat of a project keeps its own. The box is the chat view's (components/ChatView.test.tsx); here is what the chats do
// with it, and with the chips staged beside it.
describe("what is typed and not sent, chat by chat", () => {
  const chipA = buildPlayheadMention(10, 30);
  const chipB = buildPlayheadMention(40, 30);
  const box = () => chatDraft("p1");
  const type = (text: string) => editChatDraft("p1", (d) => ({ ...d, text }));

  async function twoChats() {
    await say("first topic", tl("t1"));
    const first = chatState().transcriptId!;
    await chatState().newChat();
    await say("second topic", tl("t2"));
    return { first, second: chatState().transcriptId! };
  }

  it("gives each chat its own chips: the chat opened shows its own, and the one left has its own again on return", async () => {
    const { first, second } = await twoChats();
    chatState().addMention(chipB);

    expect(await chatState().openChat(first)).toBe(true);
    expect(chatState().pendingMentions).toEqual([]);
    chatState().addMention(chipA);

    expect(await chatState().openChat(second)).toBe(true);
    expect(chatState().pendingMentions).toEqual([chipB]);
    expect(await chatState().openChat(first)).toBe(true);
    expect(chatState().pendingMentions).toEqual([chipA]);
  });

  it("gives each chat its own words: the chat opened shows its own, and the one left has its own again on return", async () => {
    const { first, second } = await twoChats();
    type("  a note for the second chat\n");

    expect(await chatState().openChat(first)).toBe(true);
    expect(box().text).toBe("");
    type("a note for the first chat");

    expect(await chatState().openChat(second)).toBe(true);
    expect(box().text).toBe("  a note for the second chat\n");
    expect(await chatState().openChat(first)).toBe(true);
    expect(box().text).toBe("a note for the first chat");
  });

  it("keeps the words and chips when the project is closed and opened again (the profile, then Back)", async () => {
    try {
      await activateChatProject("p1");
      chatState().addMention(chipA);
      deactivateChatProject("p1");
      await activateChatProject("p1");
      expect(chatState().pendingMentions).toEqual([chipA]);

      type("before the profile");
      deactivateChatProject("p1");
      await activateChatProject("p1");
      expect(box()).toEqual({ text: "before the profile", attachments: [], mentions: [chipA] });
      expect(chatState().pendingMentions).toEqual([chipA]);
    } finally {
      deactivateChatProject("p1");
    }
  });

  it("New chat takes the box as typed, chips and all, and leaves no copy with the chat put away", async () => {
    await say("first topic", tl("t1"));
    const old = chatState().transcriptId!;
    type("carry me");
    chatState().addMention(chipA);

    expect(await chatState().newChat()).toBe(true);
    expect(box()).toEqual({ text: "carry me", attachments: [], mentions: [chipA] });
    expect(chatState().pendingMentions).toEqual([chipA]);

    // The new chat has no messages: opening the old one drops it, and the box goes with the person, once.
    expect(await chatState().openChat(old)).toBe(true);
    expect(box()).toEqual({ text: "carry me", attachments: [], mentions: [chipA] });
  });

  it("hands an empty chat's box to the chat opened in its place, after that chat's own", async () => {
    const { first, second } = await twoChats();
    type("the second chat's note");
    chatState().addMention(chipB);
    await chatState().openChat(first);
    await chatState().newChat(); // the first chat is put away; an empty chat is open
    type("typed in the empty chat");
    chatState().addMention(chipA);

    expect(await chatState().openChat(second)).toBe(true);
    expect(box()).toEqual({
      text: "the second chat's note\n\ntyped in the empty chat",
      attachments: [],
      mentions: [chipB, chipA],
    });
    expect(chatState().pendingMentions).toEqual([chipB, chipA]);
  });

  it("leaves the box and its chips as they were when a chat cannot be opened, or the one on screen cannot be put away", async () => {
    const { first, second } = await twoChats();
    type("keep me");
    chatState().addMention(chipB);
    const held = { text: "keep me", attachments: [], mentions: [chipB] };

    const saved = disk.fs.files.get(chatFilePath(CHAT_DIR, first))!;
    disk.fs.files.set(chatFilePath(CHAT_DIR, first), "{torn");
    expect(await chatState().openChat(first)).toBe(false);
    expect(box()).toEqual(held);
    expect(chatState().pendingMentions).toEqual([chipB]);

    disk.fs.files.set(chatFilePath(CHAT_DIR, first), saved);
    disk.fs.failWrite = (p) => p.includes(`/chat/sessions/${second}`);
    expect(await chatState().openChat(first)).toBe(false);
    expect(box()).toEqual(held);
    expect(chatState().pendingMentions).toEqual([chipB]);

    // Once it can, the box stays with the chat it belongs to.
    disk.fs.failWrite = null;
    expect(await chatState().openChat(first)).toBe(true);
    expect(box().text).toBe("");
    expect(await chatState().openChat(second)).toBe(true);
    expect(box()).toEqual(held);
  });

  it("keeps the words of a chat from an older build under the id it is put away with", async () => {
    const { first } = await twoChats();
    // The chat on screen came from an older build: its id cannot name a file, so it is put away under a new one.
    useChat.setState({ transcriptId: "an older build's chat" });
    type("a note in the older chat");

    expect(await chatState().openChat(first)).toBe(true);
    const [older] = await chatState().listChats();
    expect(isChatId(older.id)).toBe(true);
    expect(await chatState().openChat(older.id)).toBe(true);
    expect(box().text).toBe("a note in the older chat");
  });

  it("does not bring back the chips that went with a message", async () => {
    chatState().addMention(chipA);
    await say("with a chip");
    expect(chatState().turns.at(-1)?.mentions).toEqual([chipA]);
    expect(chatState().pendingMentions).toEqual([]);
    chatState().deactivate();
    await chatState().load("p1");
    expect(chatState().pendingMentions).toEqual([]);
    expect(box().mentions).toEqual([]);
  });
});
