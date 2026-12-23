// A turn that ends in a failure says so once (art-daddy/backlog#844): in its reply, with the reply's way on (the offer of
// more credits for a refusal for credits; Try again and Report this problem for a failed turn). The strip above the
// message box says only what no reply says, such as a chat that could not be opened. The same sentence twice reads as two
// failures and takes room in a narrow chat.
//
// Driven through the real chat view and the real chat store, with the failures the app really gets: a 402 read by the one
// reader every refusal for credits goes through, a 500 with its typed code, an error round, and a tool host that would
// not start. What is asserted is what the chat pane shows, counted in its rendered text.
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The assistant's side of a turn is the test's to play: what its round does, and the channel its events go out on. Every
// way a turn goes on (Continue, an answer to its card, Try again) runs a round, as the real runner's do.
const runner = vi.hoisted(() => ({
  emit: null as ((event: string, data: unknown) => void) | null,
  round: async (): Promise<void> => {},
  unrun: [] as Record<string, unknown>[],
}));
vi.mock("../agent/loop", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agent/loop")>()),
  ClientTurnRunner: class {
    pending: unknown = null;
    canRetry = true;
    constructor(deps: { emit: (event: string, data: unknown) => void }) {
      runner.emit = deps.emit;
    }
    get unrunCalls() {
      return runner.unrun;
    }
    start = () => runner.round();
    takeUnsentResults = () => [];
    approve = () => runner.round();
    deny = () => runner.round();
    continueRun = () => runner.round();
    retry = () => runner.round();
  },
}));
const host = vi.hoisted(() => ({ ready: Promise.resolve() as Promise<void> }));
vi.mock("../tools/host", () => ({
  openToolHost: vi.fn((id: string) => ({
    projectId: id,
    get ready() {
      return host.ready;
    },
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
vi.mock("../platform", () => ({
  platform: { name: "web", capabilities: { localTools: true, fileSystem: true } },
}));
vi.mock("../lib/files", () => ({ listProjectFiles: () => Promise.resolve([]) }));
vi.mock("../api/quote", () => ({ quoteHold: vi.fn(async () => null) }));
vi.mock("../api/desktopAuth", () => ({ startDesktopSignIn: vi.fn() }));
vi.mock("../api/appEvents", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../api/appEvents")>()),
  reportTurnError: vi.fn(),
}));
// Restore Checkpoint puts the timeline back through the document; there is no open document here.
vi.mock("../timeline/engine", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../timeline/engine")>()),
  replaceTimeline: vi.fn(async () => true),
}));
// The balance the screen reads (one object, changed in place, as the app's own snapshot is stable between changes).
const usage = vi.hoisted(() => ({
  metered: true,
  over: false,
  billing: undefined as "live" | undefined,
  used: 10,
  limit: 500,
  remaining: 490,
}));
vi.mock("../api/usage", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../api/usage")>()),
  getUsage: () => usage,
  subscribeUsage: () => () => {},
  refreshUsage: vi.fn(async () => undefined),
}));

import { RoundHttpError, describeTurnFailure } from "../agent/failureCopy";
import { creditWallFromBody } from "../api/creditWall";
import { identityEpoch } from "../api/identity";
import { storeForProject } from "../lib/desktop";
import { useAuth } from "../store/auth";
import { useChat } from "../store/chat";
import { useEditor } from "../store/editor";
import { chatDisk } from "../test/chatDisk";
import { replaceTimeline } from "../timeline/engine";
import { emptyTimeline } from "../timeline/model";
import ChatView from "./ChatView";

const DIR = "C:/proj";
const ASKED = "Add captions to everything";

/** How many times the chat pane's rendered text says `words`. */
const timesShown = (pane: HTMLElement, words: string): number =>
  (pane.textContent ?? "").split(words).length - 1;

/** Whether the pane says `words` in the reply to the message `asked`: the smallest block holding both is that turn's,
 *  not the chat's whole column, which holds the strip above the message box and the message box too. */
function saidInReply(pane: HTMLElement, asked: string, words: string): boolean {
  let block: HTMLElement | null = within(pane).getByText(asked, {
    exact: true,
    ignore: "script, style, textarea",
  });
  while (block && !block.textContent?.includes(words)) block = block.parentElement;
  return Boolean(block) && !within(block!).queryByRole("group", { name: "Message box" });
}

/** The failure the last turn's reply carries: its sentence, and the code that gives it its way on. */
function replyFailure(): { error: string; code?: string } {
  const part = useChat
    .getState()
    .turns.at(-1)
    ?.parts.find((p) => p.kind === "error") as { error?: unknown; code?: string } | undefined;
  expect(typeof part?.error).toBe("string");
  return { error: String(part!.error), code: part!.code };
}

/** The person opens the chat, types a message and sends it; the turn ends the way `round` makes it end. */
async function sendAndFail(round: () => Promise<void>): Promise<HTMLElement> {
  runner.round = round;
  await useChat.getState().load("p1");
  const { container } = render(<ChatView />);
  fireEvent.change(screen.getByPlaceholderText(/Message the editor/), {
    target: { value: ASKED },
  });
  fireEvent.click(screen.getByRole("button", { name: "Send" }));
  await waitFor(() => expect(useChat.getState().turns.at(-1)?.status).toBe("error"));
  await waitFor(() => expect(useChat.getState().streaming).toBe(false));
  return container;
}

/** What the server answers when the account's credits are used up (its admission's 402, before any model work). */
const CREDITS_USED_UP = JSON.stringify({
  detail: { error: "credit_limit_reached", scope: "user", used: 500, limit: 500 },
});

/** The balance as the server says it, read the way the app reads it, so a refusal is worded for it. */
async function balanceSays(reply: Record<string, unknown>): Promise<void> {
  const actual = await vi.importActual<typeof import("../api/usage")>("../api/usage");
  vi.stubGlobal(
    "fetch",
    vi.fn(
      async () =>
        new Response(JSON.stringify(reply), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
    ),
  );
  await actual.refreshUsage();
}

beforeEach(() => {
  runner.emit = null;
  runner.unrun = [];
  vi.mocked(replaceTimeline).mockClear();
  host.ready = Promise.resolve();
  Object.assign(usage, {
    metered: true,
    over: false,
    billing: undefined,
    used: 10,
    limit: 500,
    remaining: 490,
  });
  const disk = chatDisk(DIR);
  vi.mocked(storeForProject).mockResolvedValue(disk.store);
  useAuth.setState({ status: "unlocked", profile: null, hasStoredSession: true });
  useEditor.setState({
    projectId: "p1",
    store: disk.store as never,
    timeline: null,
    reload: vi.fn(async () => {}) as never,
  });
});

afterEach(async () => {
  useChat.getState().deactivate();
  useEditor.setState({ projectId: null, store: null, timeline: null });
  const actual = await vi.importActual<typeof import("../api/usage")>("../api/usage");
  actual.clearUsage();
  vi.unstubAllGlobals();
});

describe("out of credits (a 402 on the turn's round) is said once, in the reply, with its one way to more credits", () => {
  it("where paid plans are closed: Out of credits., and the Discord, once each", async () => {
    const pane = await sendAndFail(async () => {
      Object.assign(usage, { used: 500, remaining: 0, over: true });
      throw creditWallFromBody(CREDITS_USED_UP, identityEpoch());
    });
    const said = replyFailure();
    expect(said.code).toBe("credit_limit");
    expect(said.error).toMatch(/^Out of credits\./);
    expect(timesShown(pane, said.error)).toBe(1);
    expect(saidInReply(pane, ASKED, said.error)).toBe(true);
    expect(screen.getAllByRole("button", { name: "Join our Discord" })).toHaveLength(1);
  });

  it("where paid plans are open: its sentence, and Get more credits, once each", async () => {
    await balanceSays({
      metered: true,
      used: 500,
      limit: 500,
      remaining: 0,
      over: true,
      pause_scope: "user",
      billing: "live",
    });
    usage.billing = "live";
    const pane = await sendAndFail(async () => {
      Object.assign(usage, { used: 500, remaining: 0, over: true });
      throw creditWallFromBody(CREDITS_USED_UP, identityEpoch());
    });
    const said = replyFailure();
    expect(said.code).toBe("credit_limit");
    expect(timesShown(pane, said.error)).toBe(1);
    expect(saidInReply(pane, ASKED, said.error)).toBe(true);
    expect(screen.getAllByRole("button", { name: "Get more credits" })).toHaveLength(1);
    expect(screen.queryByRole("button", { name: "Join our Discord" })).toBeNull();
  });

  it("a request that needs more than is left: its sentence once", async () => {
    const pane = await sendAndFail(async () => {
      throw creditWallFromBody(
        JSON.stringify({
          detail: { scope: "user", used: 499, limit: 500, remaining: 1, requested: 3 },
        }),
        identityEpoch(),
      );
    });
    const said = replyFailure();
    expect(said.error).toMatch(/3 credits/);
    expect(timesShown(pane, said.error)).toBe(1);
    expect(saidInReply(pane, ASKED, said.error)).toBe(true);
  });
});

describe("a failed turn is said once, in the reply, with Try again and Report this problem", () => {
  it("the service's 500", async () => {
    const pane = await sendAndFail(async () => {
      throw new RoundHttpError(
        500,
        "internal_error",
        JSON.stringify({ detail: { error: "internal_error" } }),
      );
    });
    const said = replyFailure();
    expect(said.error).toMatch(/^The service ran into a problem\./);
    expect(timesShown(pane, said.error)).toBe(1);
    expect(saidInReply(pane, ASKED, said.error)).toBe(true);
    expect(screen.getAllByRole("button", { name: "↻ Try again" })).toHaveLength(1);
    expect(screen.getAllByRole("button", { name: "Report this problem" })).toHaveLength(1);
  });

  it("an error round, in the server's own words", async () => {
    const pane = await sendAndFail(async () => {
      runner.emit!("error", {
        error: "The AI provider had a problem.",
        error_code: "provider_unavailable",
      });
    });
    expect(timesShown(pane, "The AI provider had a problem.")).toBe(1);
    expect(saidInReply(pane, ASKED, "The AI provider had a problem.")).toBe(true);
    expect(screen.getAllByRole("button", { name: "Report this problem" })).toHaveLength(1);
  });

  it("a tool host that would not start", async () => {
    const broke = new Error("fs broke");
    host.ready = Promise.reject(broke);
    host.ready.catch(() => undefined);
    const pane = await sendAndFail(async () => {});
    const said = describeTurnFailure(broke).message;
    expect(timesShown(pane, said)).toBe(1);
    expect(saidInReply(pane, ASKED, said)).toBe(true);
  });
});

describe("the strip above the message box", () => {
  it("still says what no reply says, beside a failed turn's reply that says its own once", async () => {
    const pane = await sendAndFail(async () => {
      throw creditWallFromBody(CREDITS_USED_UP, identityEpoch());
    });
    expect(await useChat.getState().openChat("chat-that-is-not-there")).toBe(false);
    await waitFor(() => expect(timesShown(pane, "That chat could not be opened.")).toBe(1));
    expect(saidInReply(pane, ASKED, "That chat could not be opened.")).toBe(false);
    expect(timesShown(pane, replyFailure().error)).toBe(1);
    expect(saidInReply(pane, ASKED, replyFailure().error)).toBe(true);
  });
});

// A turn Restore Checkpoint takes back is gone from the chat, so nothing of it may run again: what it met would land in a
// reply no one sees (a Continue clicked after the restore failed, and the chat said nothing). Every way on the turn
// offered goes with it, and a turn that waited for the person's OK ends, its call answered as not run.
describe("a turn Restore Checkpoint takes back runs nothing more, so nothing of it can fail unseen", () => {
  const CALL = { call_id: "c1", name: "generate_image", arguments: { prompt: "a cup" } };
  /** A round that fails as the service's 500 does; whether it ran is counted. */
  const failingRound = () =>
    vi.fn(async (): Promise<void> => {
      throw new RoundHttpError(500, "internal_error", "{}");
    });
  const waitingForOk = async () => runner.emit!("awaiting_approval", { calls: [CALL] });

  /** The person sends a message, with a timeline to go back to; its round ends the way `stop` ends it, and the chat offers
   *  `way` on. Returns the chat pane once Restore Checkpoint can be clicked. */
  async function sendAndStop(stop: () => Promise<void>, way: RegExp): Promise<HTMLElement> {
    useEditor.setState({ timeline: emptyTimeline() });
    runner.round = stop;
    await useChat.getState().load("p1");
    const { container } = render(<ChatView />);
    fireEvent.change(screen.getByPlaceholderText(/Message the editor/), {
      target: { value: "Prepare the edit" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await screen.findByRole("button", { name: way });
    await waitFor(() =>
      expect(screen.getByRole("button", { name: /Restore Checkpoint/ })).toBeEnabled(),
    );
    return container;
  }

  it.each([
    {
      way: "Continue",
      stop: async () => runner.emit!("turn_paused", { can_continue: true }),
      button: /Continue$/,
      again: () => useChat.getState().continueRun(),
    },
    {
      way: "Allow",
      stop: waitingForOk,
      button: /^Allow$/,
      again: () => useChat.getState().approve("c1"),
    },
    {
      way: "Deny",
      stop: waitingForOk,
      button: /^Deny$/,
      again: () => useChat.getState().deny(undefined, "c1"),
    },
    {
      way: "Try again",
      stop: async () => {
        throw new RoundHttpError(500, "internal_error", "{}");
      },
      button: /Try again/,
      again: () => useChat.getState().retry(),
    },
  ])("its $way goes with it, and runs nothing", async ({ stop, button, again }) => {
    const pane = await sendAndStop(stop, button);
    fireEvent.click(screen.getByRole("button", { name: /Restore Checkpoint/ }));
    await screen.findByText(/Went back to before/);
    expect(screen.queryByRole("button", { name: button })).toBeNull();
    // Nor does the chat run it when asked directly: the hidden reply stays as it was.
    const hidden = useChat.getState().turns.at(-1)!;
    expect(hidden.undone).toBe(true);
    runner.round = failingRound();
    await again();
    expect(runner.round).not.toHaveBeenCalled();
    expect(useChat.getState().turns.at(-1)!.parts).toEqual(hidden.parts);
    expect(timesShown(pane, "The service ran into a problem.")).toBe(0);
  });

  it("lets go of it as the restore begins, not when it ends: no Continue while the timeline is put back", async () => {
    await sendAndStop(async () => runner.emit!("turn_paused", { can_continue: true }), /Continue$/);
    let putBack: (done: boolean) => void = () => {};
    vi.mocked(replaceTimeline).mockImplementationOnce(
      () => new Promise<boolean>((resolve) => (putBack = resolve)),
    );
    fireEvent.click(screen.getByRole("button", { name: /Restore Checkpoint/ }));
    try {
      await waitFor(() => expect(replaceTimeline).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(screen.queryByRole("button", { name: /Continue$/ })).toBeNull());
      runner.round = failingRound();
      await useChat.getState().continueRun();
      expect(runner.round).not.toHaveBeenCalled();
    } finally {
      putBack(true); // even when it fails: a restore left under way would hold up the next tests' chats
    }
    await screen.findByText(/Went back to before/);
  });

  it("brought back by Undo restore, a turn that waited for an OK has no card, and says once its call did not run", async () => {
    runner.unrun = [CALL];
    const pane = await sendAndStop(waitingForOk, /^Allow$/);
    fireEvent.click(screen.getByRole("button", { name: /Restore Checkpoint/ }));
    fireEvent.click(await screen.findByRole("button", { name: "Undo restore" }));
    await waitFor(() => expect(screen.queryByText(/Went back to before/)).toBeNull());
    expect(useChat.getState().turns.at(-1)).toMatchObject({ undone: false, status: "done" });
    expect(screen.queryByRole("button", { name: /^Allow$/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /^Deny$/ })).toBeNull();
    const note = "You went back to an earlier point in the chat, so I did not run this.";
    expect(timesShown(pane, note)).toBe(1);
    expect(saidInReply(pane, "Prepare the edit", note)).toBe(true);
    runner.round = failingRound();
    await useChat.getState().approve("c1");
    expect(runner.round).not.toHaveBeenCalled();
  });
});
