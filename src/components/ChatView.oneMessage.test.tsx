// A turn that ends in a failure says so once (art-daddy/backlog#844): in its reply, with the reply's way on (the offer of
// more credits for a refusal for credits; Try again and Report this problem for a failed turn). The strip above the
// message box says only what no reply says, such as a chat that could not be opened. The same sentence twice reads as two
// failures and takes room in a narrow chat.
//
// Driven through the real chat view and the real chat store, with the failures the app really gets: a 402 read by the one
// reader every refusal for credits goes through, a 500 with its typed code, an error round, and a tool host that would
// not start. What is asserted is what the chat pane shows, counted in its rendered text.
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The assistant's side of a turn is the test's to play: what its round does, and the channel its events go out on.
const runner = vi.hoisted(() => ({
  emit: null as ((event: string, data: unknown) => void) | null,
  round: async (): Promise<void> => {},
}));
vi.mock("../agent/loop", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agent/loop")>()),
  ClientTurnRunner: class {
    pending: unknown = null;
    canRetry = true;
    constructor(deps: { emit: (event: string, data: unknown) => void }) {
      runner.emit = deps.emit;
    }
    start = () => runner.round();
    takeUnsentResults = () => [];
    approve = async () => {};
    deny = async () => {};
    continueRun = async () => {};
    retry = async () => {};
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
import ChatView from "./ChatView";

const DIR = "C:/proj";

/** How many times the chat pane's rendered text says `words`. */
const timesShown = (pane: HTMLElement, words: string): number =>
  (pane.textContent ?? "").split(words).length - 1;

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
    target: { value: "Add captions to everything" },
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
    expect(screen.getAllByRole("button", { name: "Report this problem" })).toHaveLength(1);
  });

  it("a tool host that would not start", async () => {
    const broke = new Error("fs broke");
    host.ready = Promise.reject(broke);
    host.ready.catch(() => undefined);
    const pane = await sendAndFail(async () => {});
    const said = describeTurnFailure(broke).message;
    expect(timesShown(pane, said)).toBe(1);
  });
});

describe("the strip above the message box", () => {
  it("still says what no reply says, beside a failed turn's reply that says its own once", async () => {
    const pane = await sendAndFail(async () => {
      throw creditWallFromBody(CREDITS_USED_UP, identityEpoch());
    });
    expect(await useChat.getState().openChat("chat-that-is-not-there")).toBe(false);
    await waitFor(() => expect(timesShown(pane, "That chat could not be opened.")).toBe(1));
    expect(timesShown(pane, replyFailure().error)).toBe(1);
  });
});
