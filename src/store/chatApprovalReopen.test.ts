// A card that waits for the person's OK (a paid look, a generation, a download, a delete) is put down with its chat when
// the app or the project closes, and is there again when the chat is reopened (art-daddy/backlog#738). These drive the
// real chat store, the real turn runner and the real chat file over an in-memory disk, and assert what is on screen, on
// disk, run and sent afterwards. The tools and the model are stubs: nothing here is paid for.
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

import { inferRoundStreaming } from "../agent/api";
import type { RoundResultDTO } from "../agent/types";
import { storeForProject } from "../lib/desktop";
import { chatDisk, CHAT_DIR } from "../test/chatDisk";
import { joinPath } from "../tools/store";
import {
  activateChatProject,
  ANSWER_NOT_SAVED,
  deactivateChatProject,
  quiesceChatProject,
  resetHistoryModeSupport,
  resumeChatProject,
  saveProjectSessionNow,
  useChat,
  whenChatQuiescent,
} from "./chat";
import { useEditor } from "./editor";
import { __resetJobNotes } from "./jobNotes";
import { flushPendingSession, SESSION_REL } from "./transcriptFile";
import { APPROVAL_LOST_TEXT } from "./waitingApproval";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

const OPEN = joinPath(CHAT_DIR, SESSION_REL);
/** A write of the chat's file: it is staged in a temp beside it, then renamed onto it (tools/store.ts atomicWriteText). */
const writesChat = (p: string) =>
  p === OPEN || p.startsWith(`${OPEN.slice(0, OPEN.lastIndexOf("."))}.tmp-`);
const MEDIA = joinPath(CHAT_DIR, "library/a.mp4");
const tick = () => new Promise<void>((r) => setTimeout(r, 0));
const settle = async () => {
  for (let i = 0; i < 10; i++) await tick();
};
const flush = () => flushPendingSession(CHAT_DIR);
const chat = () => useChat.getState();
const lastTurn = (): Any => chat().turns.at(-1);
const askedIds = () => chat().pending?.map((p) => p.call_id) ?? null;

let disk: ReturnType<typeof chatDisk>;
/** What the model answers next, in order; then a plain "done". */
let script: RoundResultDTO[];
/** Every model request the app made, as it was sent. */
let requests: Any[];

const look = (
  id = "call_1",
  args: Record<string, unknown> = { media_ref: "library/a.mp4", question: "Who is speaking?" },
  name = "video_ask",
) => ({
  call_id: id,
  name,
  arguments: args,
  rationale: "I will look at the clip.",
  reasoning_summary: [] as string[],
});
const toolCalls = (...calls: ReturnType<typeof look>[]): RoundResultDTO =>
  ({ kind: "tool_calls", pending_calls: calls, usage: {} }) as Any;
const text = (t: string): RoundResultDTO => ({ kind: "text", final_text: t, usage: {} }) as Any;

/** The card the chat's file holds, if any. */
const savedCard = (): Any => (disk.fs.json(OPEN) as Any)?.waiting_approval;
const notices = () => (lastTurn()?.parts ?? []).filter((p: Any) => p.kind === "notice");
const lostNotice = { kind: "notice", code: "approval_lost", text: APPROVAL_LOST_TEXT };

/** The model asks for paid looks, and the turn stops at their card. */
async function askForLook(calls = [look()]): Promise<void> {
  script.push(toolCalls(...calls));
  await chat().send("What is in the clip?");
  await flush();
  expect(askedIds()).toEqual(calls.map((c) => c.call_id));
}

/** Close the project as the app does (project/documentRegistry.ts): stop the chat, save it, leave. */
async function closeProject(): Promise<void> {
  quiesceChatProject("p1");
  await whenChatQuiescent("p1");
  expect(await saveProjectSessionNow("p1")).toBe(true);
  deactivateChatProject("p1");
  await flush();
}

/** The app dies: what had reached the disk is all that is left of it. */
async function crash(): Promise<void> {
  const onDisk = new Map(disk.fs.files);
  deactivateChatProject("p1");
  await flush();
  disk.fs.files = onDisk;
}

async function reopen(): Promise<void> {
  await activateChatProject("p1");
  await settle();
}

beforeEach(async () => {
  vi.clearAllMocks();
  resetHistoryModeSupport();
  __resetJobNotes();
  h.runs = [];
  h.hold = null;
  script = [];
  requests = [];
  (inferRoundStreaming as Any).mockImplementation(async (body: Any) => {
    requests.push(JSON.parse(JSON.stringify(body)));
    return { ...(script.shift() ?? text("done")), history_mode: "client" };
  });
  disk = chatDisk();
  disk.fs.files.set(MEDIA, "the clip");
  h.store = disk.store;
  (storeForProject as Any).mockResolvedValue(disk.store);
  useEditor.setState({
    projectId: "p1",
    store: disk.store as Any,
    timeline: { fps: 30, tracks: [] } as Any,
    reload: vi.fn(async () => {}) as Any,
  });
  await activateChatProject("p1");
});

afterEach(async () => {
  deactivateChatProject("p1");
  await flush();
  useEditor.setState({ projectId: null, store: null, timeline: null });
  __resetJobNotes();
});

describe("a card that waits when its project closes", () => {
  it("is saved with the chat while it waits, before anything has run", async () => {
    await askForLook();
    expect(savedCard()).toMatchObject({
      v: 1,
      project: "p1",
      turn: lastTurn().id,
      calls: [look()],
      asked: ["call_1"],
      results: [],
    });
    expect(h.runs).toEqual([]);
  });

  it("is there again after a reopen, and Allow runs it once and carries the turn on", async () => {
    await askForLook();
    const live = chat().pending;
    await closeProject();
    const { round } = savedCard();
    await reopen();

    expect(chat().pending).toEqual(live);
    expect(lastTurn().status).toBe("awaiting");
    expect(notices()).toEqual([]);
    expect(h.runs).toEqual([]);
    expect(requests).toHaveLength(1);

    script.push(text("A woman is speaking."));
    await chat().approve("call_1");
    await flush();

    expect(h.runs).toEqual([{ name: "video_ask", args: look().arguments }]);
    expect(requests).toHaveLength(2);
    expect(requests[1].round_input.tool_results).toEqual([
      expect.objectContaining({
        call_id: "call_1",
        name: "video_ask",
        result: expect.objectContaining({ ok: true, answer: "ran video_ask" }),
      }),
    ]);
    // The call goes into the chat as the model asked it, in its own round with its prose.
    expect(lastTurn().parts.find((p: Any) => p.kind === "tool_call")).toMatchObject({
      call_id: "call_1",
      round,
      rationale: "I will look at the clip.",
    });
    expect(lastTurn().parts.at(-1)).toMatchObject({ kind: "text", text: "A woman is speaking." });
    expect(lastTurn().status).toBe("done");
    expect(savedCard()).toBeUndefined();
  });

  it("brought back and denied runs nothing, and the model is told as it is of a live Deny", async () => {
    await askForLook();
    await closeProject();
    await reopen();

    await chat().deny(undefined, "call_1");
    await flush();

    expect(h.runs).toEqual([]);
    expect(requests).toHaveLength(2);
    expect(requests[1].round_input.tool_results).toEqual([
      expect.objectContaining({
        call_id: "call_1",
        result: { ok: false, error: "user denied this tool call" },
      }),
    ]);
    expect(lastTurn().status).toBe("done");
    expect(savedCard()).toBeUndefined();
  });

  it("brought back runs once however often Allow is pressed", async () => {
    await askForLook();
    await closeProject();
    await reopen();

    await Promise.all([chat().approve("call_1"), chat().approve("call_1"), chat().approve()]);
    await settle();

    expect(h.runs).toHaveLength(1);
    expect(requests).toHaveLength(2);
  });

  it("is not brought back once its answer was saved, even when the app dies while its call runs", async () => {
    await askForLook();
    let release!: () => void;
    h.hold = new Promise<void>((r) => (release = r));
    const answered = chat().approve("call_1");
    await settle();
    expect(h.runs).toHaveLength(1);

    await crash();
    release();
    await answered;
    await reopen();

    expect(chat().pending).toBeNull();
    expect(lastTurn().status).toBe("interrupted");
    await settle();
    // The runner the app lost does nothing more, and the reopened chat runs nothing by itself.
    expect(h.runs).toHaveLength(1);
    expect(requests).toHaveLength(1);
  });

  it("is back when the app dies while its answer is being saved, and it has not run", async () => {
    await askForLook();
    let die!: (e: Error) => void;
    const dying = new Promise<void>((_, reject) => (die = reject));
    dying.catch(() => {});
    let held = false;
    disk.fs.holdWrite = (p) => (!held && writesChat(p) ? ((held = true), dying) : null);

    const answered = chat().approve("call_1");
    await settle();
    expect(held).toBe(true);
    const onDisk = new Map(disk.fs.files);
    deactivateChatProject("p1");
    die(new Error("the app died"));
    await answered;
    await flush();
    disk.fs.files = onDisk;
    disk.fs.holdWrite = null;
    expect(h.runs).toEqual([]);

    await reopen();
    expect(askedIds()).toEqual(["call_1"]);
    await chat().approve("call_1");
    expect(h.runs).toHaveLength(1);
    expect(requests).toHaveLength(2);
  });

  it("is not brought back after it ran", async () => {
    await askForLook();
    await chat().approve("call_1");
    await closeProject();
    await reopen();

    expect(chat().pending).toBeNull();
    expect(notices()).toEqual([]);
    expect(h.runs).toHaveLength(1);
    expect(requests).toHaveLength(2);
  });

  it.each([
    ["another build of the app", (rec: Any) => (rec.build = "artdaddy@0.31.0 catalog-older")],
    ["another project", (rec: Any) => (rec.project = "p2")],
  ])("saved by %s is not run: the chat says so in one sentence", async (_who, edit) => {
    await askForLook();
    await closeProject();
    const file = disk.fs.json(OPEN) as Any;
    edit(file.waiting_approval);
    disk.fs.files.set(OPEN, JSON.stringify(file));

    await reopen();
    await flush();

    expect(chat().pending).toBeNull();
    expect(lastTurn().status).toBe("interrupted");
    expect(lastTurn().parts.at(-1)).toEqual(lostNotice);
    expect(savedCard()).toBeUndefined();
    await chat().approve("call_1");
    expect(h.runs).toEqual([]);
    expect(requests).toHaveLength(1);
    // The sentence is kept with the chat, once.
    await closeProject();
    await reopen();
    expect(notices()).toEqual([lostNotice]);
    expect(chat().pending).toBeNull();
  });

  it("whose file is gone by the reopen is taken down: nothing runs, and the chat says so", async () => {
    await askForLook();
    await closeProject();
    disk.fs.files.delete(MEDIA);

    await reopen();
    await flush();

    expect(chat().pending).toBeNull();
    expect(notices()).toEqual([lostNotice]);
    expect(savedCard()).toBeUndefined();
    expect(h.runs).toEqual([]);
    expect(requests).toHaveLength(1);
  });

  it("whose file goes after the reopen runs nothing when it is allowed", async () => {
    await askForLook();
    await closeProject();
    await reopen();
    expect(askedIds()).toEqual(["call_1"]);
    disk.fs.files.delete(MEDIA);

    await chat().approve("call_1");
    await flush();

    expect(h.runs).toEqual([]);
    expect(requests).toHaveLength(1);
    expect(chat().pending).toBeNull();
    expect(chat().streaming).toBe(false);
    expect(notices()).toEqual([lostNotice]);
    expect(savedCard()).toBeUndefined();
  });

  it("brought back waits for its answer even in autopilot", async () => {
    await askForLook();
    await closeProject();
    await reopen();

    chat().setControls({ mode: "autopilot" });
    await settle();
    expect(h.runs).toEqual([]);
    expect(requests).toHaveLength(1);
    expect(askedIds()).toEqual(["call_1"]);

    await chat().approve("call_1");
    expect(h.runs).toHaveLength(1);
  });

  it.each(["live", "brought back"])(
    "%s, whose answer cannot be saved, stays up and runs nothing until it can be",
    async (card) => {
      await askForLook();
      if (card === "brought back") {
        await closeProject();
        await reopen();
      }
      disk.fs.failWrite = writesChat;

      await chat().approve("call_1");
      await flush();

      expect(h.runs).toEqual([]);
      expect(requests).toHaveLength(1);
      expect(askedIds()).toEqual(["call_1"]);
      expect(chat().error).toBe(ANSWER_NOT_SAVED);
      expect(lastTurn().status).toBe("awaiting");
      expect(savedCard()?.asked).toEqual(["call_1"]);

      disk.fs.failWrite = null;
      await chat().approve("call_1");
      await flush();

      expect(h.runs).toHaveLength(1);
      expect(requests).toHaveLength(2);
      expect(chat().error).toBeNull();
      expect(savedCard()).toBeUndefined();
    },
  );

  it("is up again when the close is called off, and runs once when allowed", async () => {
    await askForLook();
    quiesceChatProject("p1");
    await whenChatQuiescent("p1");
    expect(await saveProjectSessionNow("p1")).toBe(true);
    expect(chat().pending).toBeNull();

    resumeChatProject("p1");
    expect(askedIds()).toEqual(["call_1"]);
    expect(lastTurn().status).toBe("awaiting");

    await chat().approve("call_1");
    expect(h.runs).toHaveLength(1);
    expect(requests).toHaveLength(2);
    expect(requests[1].round_input.tool_results.map((t: Any) => t.call_id)).toEqual(["call_1"]);
  });

  it("brought back is taken down by Stop, and a later reopen does not bring it back", async () => {
    await askForLook();
    await closeProject();
    await reopen();

    await chat().stop();
    await flush();

    expect(chat().pending).toBeNull();
    expect(lastTurn().status).toBe("done");
    expect(savedCard()).toBeUndefined();
    await closeProject();
    await reopen();
    expect(chat().pending).toBeNull();
    expect(h.runs).toEqual([]);
    expect(requests).toHaveLength(1);
  });

  it("brought back is dropped by a new message, which owes the model nothing for it", async () => {
    await askForLook();
    await closeProject();
    await reopen();
    expect(askedIds()).toEqual(["call_1"]);

    await chat().send("Never mind, add a title instead.");
    await flush();

    expect(h.runs).toEqual([]);
    expect(requests).toHaveLength(2);
    expect(requests[1].round_input.tool_results ?? []).toEqual([]);
    expect(savedCard()).toBeUndefined();
    await closeProject();
    await reopen();
    expect(chat().pending).toBeNull();
  });

  it("of two calls, answered in part before the close, asks for both again and runs each once", async () => {
    const find = look(
      "call_2",
      { media_ref: "library/a.mp4", query: "the laugh" },
      "video_find_moment",
    );
    await askForLook([look(), find]);
    await chat().approve("call_1");
    expect(askedIds()).toEqual(["call_2"]);
    await closeProject();
    await reopen();

    expect(askedIds()).toEqual(["call_1", "call_2"]);
    await chat().approve("call_1");
    expect(h.runs).toEqual([]);
    await chat().approve("call_2");

    expect(h.runs.map((r) => r.name).sort()).toEqual(["video_ask", "video_find_moment"]);
    expect(requests).toHaveLength(2);
    expect(requests[1].round_input.tool_results.map((t: Any) => t.call_id).sort()).toEqual([
      "call_1",
      "call_2",
    ]);
  });
});
