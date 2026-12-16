// The context ring's numbers in the real chat store (art-daddy/backlog#229): each round's account of the window and its
// credits are folded into the session the ring reads, written with the chat, and read back when the chat is opened
// again. Driven through the store's own loop deps (as the runner calls them) over an in-memory disk, the harness of
// chatSessions.test.ts. What is asserted is what the ring would show and what the chat's file holds.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  runnerStart: vi.fn(async (_t: string) => {}),
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  deps: { current: null as any },
}));

vi.mock("../agent/loop", () => ({
  ClientTurnRunner: class {
    pending: unknown = null;
    canRetry = true;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    constructor(deps: any) {
      h.deps.current = deps;
    }
    start = (t: string) => h.runnerStart(t);
    takeUnsentResults = () => [];
    approve = async () => {};
    deny = async () => {};
    continueRun = async () => {};
    retry = async () => {};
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

import { chatCredits, contextUse } from "../agent/contextWindow";
import { storeForProject } from "../lib/desktop";
import { chatDisk, CHAT_DIR } from "../test/chatDisk";
import { joinPath } from "../tools/store";
import { resetHistoryModeSupport, useChat } from "./chat";
import { chatFilePath } from "./chatFiles";
import { useEditor } from "./editor";
import { __resetJobNotes } from "./jobNotes";
import { flushPendingSession, SESSION_REL } from "./transcriptFile";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

/** The contract's example `context` block, as the server sends it. */
const SERVER_CONTEXT = {
  model: "gpt-6-luna",
  window: 272_000,
  reply_reserve: 32_768,
  input_tokens: 104_213,
  cached_tokens: 98_000,
  continued: 0,
};
const holding = (input_tokens: number) => ({ ...SERVER_CONTEXT, input_tokens });
/** The same account as the chat keeps it: all but the model that ran it, as the chat file holds no model. */
const kept = (input_tokens = SERVER_CONTEXT.input_tokens) => {
  const { model, ...account } = holding(input_tokens);
  void model;
  return account;
};

const OPEN = joinPath(CHAT_DIR, SESSION_REL);
let disk: ReturnType<typeof chatDisk>;

const chatState = () => useChat.getState();
const flush = () => flushPendingSession(CHAT_DIR);
const openFile = (): Any => disk.fs.json(OPEN);
const putAwayFile = (id: string): Any => disk.fs.json(chatFilePath(CHAT_DIR, id));
/** The loop deps of the turn the store is running now: what the real runner calls. */
const live = (): Any => h.deps.current;
/** One round's result reaching the store, the way the runner hands it on. */
const round = (usage: Record<string, unknown>, context?: unknown) => live().onUsage(usage, context);
/** The turn ends the way the runner ends it, with the store's own live session; then the chat is on disk. */
async function endTurn(): Promise<void> {
  live().emit("text", { text: "done" });
  live().emit("turn_done", live().session());
  await flush();
}
/** What the ring shows for the open chat, and the credits its details show. */
const meter = () => contextUse(chatState().session, chatState().model);
const credits = () => chatCredits(chatState().session);

beforeEach(async () => {
  vi.clearAllMocks();
  resetHistoryModeSupport();
  h.deps.current = null;
  __resetJobNotes();
  disk = chatDisk();
  (storeForProject as Any).mockResolvedValue(disk.store);
  useEditor.setState({
    projectId: "p1",
    store: disk.store as Any,
    timeline: null,
    reload: vi.fn(async () => {}) as Any,
  });
  await chatState().load("p1");
  useChat.setState({ model: "gpt-6-luna" });
});

afterEach(() => {
  __resetJobNotes();
});

describe("the ring's numbers in the chat store", () => {
  it("show the last round's account and the chat's credits, and are written with the chat", async () => {
    await chatState().send("make a reel");
    round(
      { input_tokens: 104_213, output_tokens: 900, cost_usd: 0.012, credits: 1.25 },
      SERVER_CONTEXT,
    );
    round(
      { input_tokens: 204_000, output_tokens: 400, cost_usd: 0.02, credits: 0.5 },
      holding(204_000),
    );

    expect(chatState().session?.context).toEqual(kept(204_000));
    expect(meter()).toEqual({
      used: 204_000,
      window: 272_000,
      reserve: 32_768,
      pct: 75,
      level: "amber",
      estimated: false,
    });
    expect(credits()).toBe(1.75);

    await endTurn();
    expect(meter()).toMatchObject({ used: 204_000, pct: 75, estimated: false }); // the turn's end keeps them
    expect(openFile().session).toMatchObject({ context: kept(204_000), credits: 1.75 });
    // The chat file holds no model: the model that ran the round is not written with it.
    expect(JSON.stringify(openFile())).not.toContain("gpt-6-luna");
  });

  it("read the same after the project is closed and opened again", async () => {
    await chatState().send("make a reel");
    round({ input_tokens: 104_213, cost_usd: 0.012, credits: 1.25 }, SERVER_CONTEXT);
    await endTurn();
    const before = meter();
    expect(before).toMatchObject({ used: 104_213, pct: 38, estimated: false });

    await chatState().load("p1");

    expect(meter()).toEqual(before);
    expect(credits()).toBe(1.25);
  });

  it("travel with a chat that is put away and opened again, and a new chat starts empty", async () => {
    await chatState().send("first topic");
    round({ input_tokens: 104_213, credits: 1.25 }, SERVER_CONTEXT);
    await endTurn();
    const first = chatState().transcriptId!;

    expect(await chatState().newChat()).toBe(true);
    expect(chatState().session?.context).toBeUndefined();
    expect(chatState().session?.credits).toBeUndefined();
    expect(meter()).toMatchObject({ used: 0, pct: 0, level: "ok", estimated: false });
    expect(credits()).toBe(0);
    expect(putAwayFile(first).session).toMatchObject({ context: kept(), credits: 1.25 });

    await chatState().send("second topic");
    round({ input_tokens: 5_000, credits: 0.25 }, holding(5_000));
    await endTurn();

    expect(await chatState().openChat(first)).toBe(true);
    expect(chatState().session?.context).toEqual(kept());
    expect(meter()).toMatchObject({ used: 104_213, pct: 38, estimated: false });
    expect(credits()).toBe(1.25);
  });

  it("follow one chat through a refusal at the door, a bill that is not known and an older server", async () => {
    await chatState().send("make a reel");
    round({ input_tokens: 104_213, cost_usd: 0.012, credits: 1.25 }, SERVER_CONTEXT);
    const counted = meter();

    // Refused at the door, billed nothing: no account, so the last one stands.
    round({ credits: 0 });
    expect(meter()).toEqual(counted);
    expect(credits()).toBe(1.25);

    // A bill that is not known: no count and no account. The window still reads; the total does not.
    round({});
    expect(meter()).toEqual(counted);
    expect(credits()).toBeNull();

    // A later count cannot make the total whole again.
    round({ input_tokens: 110_000, credits: 0.5 }, holding(110_000));
    expect(meter()).toMatchObject({ used: 110_000, estimated: false });
    expect(credits()).toBeNull();

    // An older server reads input and gives no account: the ring goes back to the app's estimate, said "about".
    round({ input_tokens: 230_000, cost_usd: 0.02 });
    expect(chatState().session?.context).toBeUndefined();
    expect(meter()).toMatchObject({
      used: 230_000,
      window: 272_000,
      pct: 84,
      level: "amber",
      estimated: true,
    });
  });

  it("keep a total that is not known as not known on disk, even when nothing was spent in dollars", async () => {
    await chatState().send("hi");
    round({}); // a round whose bill is not known and that reported nothing
    expect(credits()).toBeNull();
    await endTurn();
    expect(openFile().session).toHaveProperty("credits", null);

    await chatState().load("p1");

    expect(chatState().session?.cost_usd).toBe(0);
    expect(credits()).toBeNull(); // a dash, never a made-up 0
    // ...and a count after the restart still cannot make it whole.
    await chatState().send("again");
    round({ input_tokens: 9_000, credits: 0.5 }, holding(9_000));
    expect(credits()).toBeNull();
  });
});

describe("a round that lands after its turn was left", () => {
  it("does not touch the session of the turn that replaced it, in either order", async () => {
    await chatState().send("a");
    const stale = live();
    round({ input_tokens: 104_213, credits: 1 }, SERVER_CONTEXT);
    await chatState().send("b"); // a new message retires turn a
    const fresh = live();
    expect(fresh).not.toBe(stale);
    fresh.onUsage({ input_tokens: 120_000, credits: 0.5 }, holding(120_000));
    const shown = { meter: meter(), credits: credits() };
    expect(shown).toMatchObject({ meter: { used: 120_000 }, credits: 1.5 });

    // Turn a's round, which ignored its retirement, answers last: with an account, then as an older server would.
    stale.onUsage({ input_tokens: 250_000, credits: 9 }, holding(250_000));
    stale.onUsage({ input_tokens: 250_000 });

    expect({ meter: meter(), credits: credits() }).toEqual(shown);
    expect(chatState().session?.context).toEqual(kept(120_000));
  });

  it("does not land in a new chat started after it", async () => {
    await chatState().send("a");
    const stale = live();
    round({ input_tokens: 104_213, credits: 1 }, SERVER_CONTEXT);
    await endTurn();
    expect(await chatState().newChat()).toBe(true);

    stale.onUsage({ input_tokens: 250_000, credits: 9 }, holding(250_000));

    expect(chatState().session?.context).toBeUndefined();
    expect(meter()).toMatchObject({ used: 0, pct: 0 });
    expect(credits()).toBe(0);
  });

  it("is still counted when its turn was only stopped: the round ran and was billed", async () => {
    await chatState().send("a");
    const stopped = live();
    round({ input_tokens: 104_213, credits: 1 }, SERVER_CONTEXT);
    await chatState().stop();

    // The round in flight when Stop was pressed answers anyway.
    stopped.onUsage({ input_tokens: 110_000, credits: 0.5 }, holding(110_000));

    expect(credits()).toBe(1.5);
    expect(meter()).toMatchObject({ used: 110_000, estimated: false });
  });
});
