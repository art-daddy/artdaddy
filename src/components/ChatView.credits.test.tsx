// "Credits used by this chat" adds what the chat's paid tools were charged to what its rounds were (the review of
// art-daddy/artdaddy#180, finding 3). Driven through the real chat view, the real chat store reading its chat file, the project's
// real job record and, for a generation made while the chat is open, the real generation code against a scripted order desk
// (src/test/orderServer.ts): what is asserted is what the ring's details say.
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../observability/sentry", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../observability/sentry")>()),
  correlationBody: () => ({ project_id: "p1", transcript_id: "t1" }),
  identifyUser: async () => undefined,
}));
vi.mock("../agent/loop", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agent/loop")>()),
  ClientTurnRunner: class {
    pending: unknown = null;
    canRetry = false;
    start = async () => {};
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
vi.mock("../platform", () => ({
  platform: { name: "web", capabilities: { localTools: true, fileSystem: true } },
}));
vi.mock("../lib/files", () => ({ listProjectFiles: () => Promise.resolve([]) }));
vi.mock("../api/quote", () => ({ quoteHold: vi.fn(async () => null) }));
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
  refreshUsage: vi.fn(async () => undefined),
}));

import { callAiProxy, toB64 } from "../api/ai";
import { setClerkTokenProvider } from "../api/auth";
import { __resetOrderPolling, orderPolling } from "../api/orders";
import type { TranscriptRequest } from "../api/types";
import { storeForProject } from "../lib/desktop";
import { APP_SESSION } from "../project/jobLedger";
import { useAuth } from "../store/auth";
import { useChat } from "../store/chat";
import { useEditor } from "../store/editor";
import { __resetJobNotes } from "../store/jobNotes";
import { SESSION_REL } from "../store/transcriptFile";
import { ChatDiskFs } from "../test/chatDisk";
import { FakeOrderServer } from "../test/orderServer";
import {
  __resetProjectJobs,
  openProjectJobs,
  submitGeneration,
  whenGenerationsSettle,
} from "../tools/genJobs";
import { decodeImages } from "../tools/generationResults";
import { joinPath, ProjectStoreAccess } from "../tools/store";
import ChatView from "./ChatView";

const DIR = "C:/proj";
const PICTURE = "media_gen_0123456789ab";
/** A real (1x1) PNG: what a finished picture's bytes are checked against before they land. */
const PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 1,
  0, 0, 0, 1, 8, 6, 0, 0, 0,
]);

/** The chat's disk, with the bytes a picture lands as. */
class Disk extends ChatDiskFs {
  bytes = new Map<string, Uint8Array>();
  async readBytes(p: string): Promise<Uint8Array> {
    const b = this.bytes.get(joinPath(p));
    if (!b) throw new Error(`ENOENT: ${p}`);
    return b;
  }
  async writeBytes(p: string, b: Uint8Array): Promise<void> {
    this.bytes.set(joinPath(p), b);
  }
}
let fs: Disk;
let store: ProjectStoreAccess;

/** One turn of the chat: the person asked for a picture, the assistant asked for it (the paid call), the order went out. */
function askedForAPicture(ref: string): TranscriptRequest {
  return {
    id: "turn-1",
    message: { text: "make an opening picture of a paper boat", attachments: [] },
    response: [
      { kind: "tool_call", call_id: "call-1", name: "generate_image", args: { prompt: "a boat" } },
      {
        kind: "tool_result",
        call_id: "call-1",
        name: "generate_image",
        ok: true,
        status: "generating",
        assets: [{ media_ref: ref, kind: "image" }],
      },
      { kind: "text", text: "The picture is on its way." },
    ],
    checkpoint: {},
    undone: false,
  };
}

/** The chat as its file holds it, whose rounds were charged 1 credit, and the project's record of its jobs. */
function onDisk(requests: TranscriptRequest[], jobs: Record<string, unknown>[]): void {
  fs.files.set(
    joinPath(DIR, SESSION_REL),
    JSON.stringify({
      version: 1,
      id: "6f1c0d2e-7a3b-4c5d-8e9f-0a1b2c3d4e5f",
      requests,
      provider_snapshot: null,
      session: { cost_usd: 0.01, input_tokens: 1200, context_tokens: 1200, credits: 1 },
    }),
  );
  fs.files.set(joinPath(DIR, "internals/jobs.json"), JSON.stringify({ version: 1, jobs }));
}

/** The project's record of the chat's picture. */
const pictureJob = (over: Record<string, unknown>) => ({
  id: "job-1",
  kind: "generation",
  tool: "generate_image",
  label: "an image",
  media_refs: [PICTURE],
  order_id: "0123456789abcdef0123456789abcdef",
  started_by: "chat",
  started_at: 1,
  session: APP_SESSION, // this launch's own: nothing is taken over
  ...over,
});

/** The project opens: its chat is read and shown, and then (as opening a project does) its record of jobs. */
async function openProject(): Promise<void> {
  await useChat.getState().load("p1");
  render(<ChatView />);
  await openProjectJobs(store, { reconciled: true });
}

/** What the ring's details say the chat used, as a person reads it. */
function creditsShown(): string {
  if (!screen.queryByRole("dialog", { name: "Context window" }))
    fireEvent.click(screen.getByRole("button", { name: /^Context window:/ }));
  const details = screen.getByRole("dialog", { name: "Context window" });
  const row = within(details).getByText("Credits used by this chat").parentElement!;
  return row.lastElementChild!.textContent ?? "";
}

beforeEach(() => {
  fs = new Disk();
  store = new ProjectStoreAccess(DIR, fs);
  vi.mocked(storeForProject).mockResolvedValue(store);
  useAuth.setState({ status: "unlocked", profile: null, hasStoredSession: true });
  useEditor.setState({
    projectId: "p1",
    store: store as never,
    timeline: null,
    reload: vi.fn(async () => {}) as never,
  });
});

afterEach(async () => {
  await whenGenerationsSettle();
  useChat.getState().deactivate();
  useEditor.setState({ projectId: null, store: null, timeline: null });
  __resetProjectJobs();
  __resetJobNotes();
  __resetOrderPolling();
  setClerkTokenProvider(null);
  vi.unstubAllGlobals();
});

describe("Credits used by this chat", () => {
  it("adds what the chat's picture was charged to what its rounds were: 1 and 24 make 25", async () => {
    onDisk([askedForAPicture(PICTURE)], [pictureJob({ status: "done", charged_credits: 24 })]);
    await openProject();
    await waitFor(() => expect(creditsShown()).toBe("25"));
  });

  it("says it does not know, rather than 1, when the app was not told what the picture was charged", async () => {
    onDisk([askedForAPicture(PICTURE)], [pictureJob({ status: "done", charged_credits: null })]);
    await openProject();
    await waitFor(() => expect(creditsShown()).toBe("—"));
  });

  // The order of things the whole-path browser test found: the chat reads the project's record when it opens, and only then is
  // the picture asked for. While it is made the chat has used its rounds' credit; once its order is delivered, that order's too.
  it("counts a picture asked for while the chat is open: its rounds' 1 while it is made, then its order's 96 as well", async () => {
    onDisk([], []);
    const server = new FakeOrderServer();
    server.behaviour.pollsUntilDone = 2; // asked about once while it is being made
    server.behaviour.response = () => ({
      result: { ok: true, count: 1 },
      media: [{ b64: toB64(PNG), ext: ".png", kind: "image" }],
    });
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => (release = resolve));
    orderPolling.sleep = () => held; // the server is still making it until the test says otherwise
    setClerkTokenProvider(async () => "tok");
    vi.stubGlobal("fetch", server.fetch);
    await openProject();
    await waitFor(() => expect(creditsShown()).toBe("1"));

    const { media_refs } = await submitGeneration({
      store,
      work: undefined,
      tool: "generate_image",
      label: "an image",
      mediaKind: "image",
      count: 1,
      filename: () => "boat.png",
      origin: {
        chatSessionId: "6f1c0d2e-7a3b-4c5d-8e9f-0a1b2c3d4e5f",
        branchId: 0,
        executionId: 1,
      },
      run: (ctx) =>
        callAiProxy(
          "generate_image",
          { args: { prompt: "a boat" }, media: {}, order_id: ctx.orderId },
          undefined,
          { onOrder: ctx.orderAccepted },
        ).then((dto) => decodeImages(dto)),
    });
    // The call's result lands in the chat, naming the picture's placeholder.
    act(() => useChat.setState({ turns: [chatTurn(media_refs[0])] }));
    await waitFor(() => expect(creditsShown()).toBe("1"));

    release();
    await whenGenerationsSettle();
    // The fixture's order (the same one the server's own tests are held to) was charged 96.
    await waitFor(() => expect(creditsShown()).toBe("97"));
  });
});

/** The chat turn the assistant's call made, as the chat store holds it. */
function chatTurn(ref: string) {
  const r = askedForAPicture(ref);
  return {
    id: r.id,
    userText: r.message!.text!,
    attachments: [],
    parts: r.response!,
    status: "done" as const,
    undone: false,
  };
}
