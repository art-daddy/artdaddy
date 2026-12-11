// "Credits used by this chat" adds what the chat's paid tools were charged to what its rounds were (the review of
// art-daddy/artdaddy#180, finding 3). Driven through the real chat view, the real chat store reading its chat file and the
// project's real job record over an in-memory disk: what is asserted is what the ring's details say.
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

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
vi.mock("../agent/historyFrames", () => ({ historyAttachments: vi.fn(async () => []) }));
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
  refreshUsage: vi.fn(),
}));

import { storeForProject } from "../lib/desktop";
import { APP_SESSION } from "../project/jobLedger";
import { useAuth } from "../store/auth";
import { useChat } from "../store/chat";
import { useEditor } from "../store/editor";
import { __resetJobNotes, notifyJobSettled } from "../store/jobNotes";
import { SESSION_REL } from "../store/transcriptFile";
import { chatDisk } from "../test/chatDisk";
import { __resetProjectJobs, openProjectJobs } from "../tools/genJobs";
import { joinPath } from "../tools/store";
import ChatView from "./ChatView";

const DIR = "C:/proj";
const PICTURE = "media_gen_0123456789ab";
let disk: ReturnType<typeof chatDisk>;

/** One turn of the chat: the person asked for a picture, the assistant asked for it (the paid call), the order went out. */
const askedForAPicture = {
  id: "turn-1",
  message: { text: "make an opening picture of a paper boat", attachments: [] },
  response: [
    {
      kind: "tool_call",
      call_id: "call-1",
      name: "generate_image",
      args: { prompt: "a paper boat" },
    },
    {
      kind: "tool_result",
      call_id: "call-1",
      name: "generate_image",
      ok: true,
      status: "generating",
      assets: [{ media_ref: PICTURE, kind: "image" }],
    },
    { kind: "text", text: "The picture is on its way." },
  ],
  checkpoint: {},
  undone: false,
};

/** The project as the app finds it on opening: the chat, whose one round was charged 1 credit, and the project's record
 *  of its generation, still being made. */
async function openProject(generation: Record<string, unknown>): Promise<void> {
  disk.fs.files.set(
    joinPath(DIR, SESSION_REL),
    JSON.stringify({
      version: 1,
      id: "6f1c0d2e-7a3b-4c5d-8e9f-0a1b2c3d4e5f",
      requests: [askedForAPicture],
      provider_snapshot: null,
      session: { cost_usd: 0.01, input_tokens: 1200, context_tokens: 1200, credits: 1 },
    }),
  );
  disk.fs.files.set(
    joinPath(DIR, "internals/jobs.json"),
    JSON.stringify({
      version: 1,
      jobs: [
        {
          id: "job-1",
          kind: "generation",
          tool: "generate_image",
          label: "an image",
          media_refs: [PICTURE],
          order_id: "0123456789abcdef0123456789abcdef",
          started_by: "chat",
          started_at: 1,
          session: APP_SESSION, // this launch's own: nothing is taken over
          ...generation,
        },
      ],
    }),
  );
  await useChat.getState().load("p1");
  render(<ChatView />);
}

/** What the ring's details say the chat used, as a person reads it. */
function creditsShown(): string {
  const ring = screen.getByRole("button", { name: /^Context window:/ });
  if (!screen.queryByRole("dialog", { name: "Context window" })) fireEvent.click(ring);
  const details = screen.getByRole("dialog", { name: "Context window" });
  const row = within(details).getByText("Credits used by this chat").parentElement!;
  return row.lastElementChild!.textContent ?? "";
}

beforeEach(() => {
  disk = chatDisk(DIR);
  vi.mocked(storeForProject).mockResolvedValue(disk.store);
  useAuth.setState({ status: "unlocked", profile: null, hasStoredSession: true });
  useEditor.setState({
    projectId: "p1",
    store: disk.store as never,
    timeline: null,
    reload: vi.fn(async () => {}) as never,
  });
});

afterEach(() => {
  useChat.getState().deactivate();
  useEditor.setState({ projectId: null, store: null, timeline: null });
  __resetProjectJobs();
  __resetJobNotes();
});

describe("Credits used by this chat", () => {
  it("adds what the chat's picture was charged to what its round was: 1 and 24 make 25", async () => {
    // A generation whose order the app saw delivered, charged 24. The project reads its record after the pane is up, as
    // opening a project does.
    await openProject({ status: "done", charged_credits: 24, ended_at: 2 });
    await openProjectJobs(disk.store, { reconciled: true });
    await waitFor(() => expect(creditsShown()).toBe("25"));
  });

  it("counts the picture once it is made, while it is being made counting only the round", async () => {
    await openProject({ status: "running" });
    const ledger = await openProjectJobs(disk.store, { reconciled: true });
    await waitFor(() => expect(creditsShown()).toBe("1"));
    await ledger.settle("job-1", { status: "done", charged_credits: 24 });
    notifyJobSettled(DIR, {
      id: "job-1",
      tool: "generate_image",
      label: "an image",
      status: "done",
      startedBy: "chat",
      media_refs: [PICTURE],
    });
    await waitFor(() => expect(creditsShown()).toBe("25"));
  });

  it("says it does not know, rather than 1, when the app was not told what the picture was charged", async () => {
    await openProject({ status: "done", charged_credits: null, ended_at: 2 });
    await openProjectJobs(disk.store, { reconciled: true });
    await waitFor(() => expect(creditsShown()).toBe("—"));
  });
});
