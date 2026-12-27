// Work the chat took back stays recoverable from the chat itself. The owner removed the composer's Undo and Redo on
// 11 Dec 2026 and kept the per-message "Undo back to before this message" and "Undo restore", as Copilot keeps its Restore
// Checkpoint and Redo. Every turn hidden at the end of a chat by a restore, or by an older build's Undo, must come back
// through "Undo restore", with the edits it made.
//
// Driven through the real chat view, the real chat store, a real open document and the real engine over an in-memory
// disk. What is asserted is the saved project (internals/timeline.json), the saved chat (internals/transcript.json) and
// what the chat shows, never which function was called.
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The assistant's side of a turn is the test's to play: the runner hands the test the channel its events go out on.
const runner = vi.hoisted(() => ({
  deps: null as { emit: (event: string, data: unknown) => void } | null,
}));
vi.mock("../agent/loop", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agent/loop")>()),
  ClientTurnRunner: class {
    pending: unknown = null;
    canRetry = false;
    constructor(deps: { emit: (event: string, data: unknown) => void }) {
      runner.deps = deps;
    }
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
  refreshUsage: vi.fn(),
}));

import type { TranscriptRequest } from "../api/types";
import { storeForProject } from "../lib/desktop";
import { setOpenDocumentResolver } from "../project/openDocuments";
import { ProjectDocument } from "../project/ProjectDocument";
import { asProjectId } from "../project/types";
import { useAuth } from "../store/auth";
import { useChat } from "../store/chat";
import { useEditor } from "../store/editor";
import { flushPendingSession, SESSION_REL } from "../store/transcriptFile";
import { chatDisk } from "../test/chatDisk";
import { onTimelineChange } from "../timeline/bus";
import { applyOp, ensureTimeline, loadTimeline, replaceTimeline } from "../timeline/engine";
import type { Clip, Timeline } from "../timeline/model";
import { INTERNAL_DIR, joinPath } from "../tools/store";
import ChatView from "./ChatView";

const DIR = "C:/proj";
let disk: ReturnType<typeof chatDisk>;
let doc: ProjectDocument;
let unfollow: () => void = () => {};

const clip = (id: string, at: number): Clip => ({
  id,
  kind: "video",
  media_ref: `library/media_${id}.mp4`,
  timeline_in: at,
  timeline_out: at + 30,
  source_in: 0,
  source_out: 30,
});
const moveTo = (id: string, at: number) => (t: Timeline) => {
  const c = t.tracks.flatMap((track) => track.clips ?? []).find((x) => x.id === id)!;
  c.timeline_in = at;
  c.timeline_out = at + 30;
};
const startOf = (t: Timeline | undefined, id: string) =>
  t?.tracks.flatMap((track) => track.clips ?? []).find((c) => c.id === id)?.timeline_in;

/** The project as it is saved: what a reopen would load. */
async function savedTimeline(): Promise<Timeline> {
  await doc.autosave.flush();
  return disk.fs.json(joinPath(DIR, INTERNAL_DIR, "timeline.json")) as Timeline;
}
/** The chat as it is saved. */
async function savedChat(): Promise<{
  requests: TranscriptRequest[];
  restore?: { turnId: string; before: Timeline | null };
}> {
  await flushPendingSession(DIR);
  return disk.fs.json(joinPath(DIR, SESSION_REL)) as {
    requests: TranscriptRequest[];
    restore?: { turnId: string; before: Timeline | null };
  };
}

const A_TEXT = "move the intro to ten seconds";
const B_TEXT = "and push the outro to the end";

/** A finished turn of the assistant's, as the chat file holds it: what was asked, the call it made, the timeline before
 *  and after it. */
function request(id: string, text: string, before: Timeline, after: Timeline, undone = false) {
  return {
    id,
    message: { text, attachments: [] },
    response: [
      { kind: "tool_call", call_id: `call-${id}`, name: "move_clips", args: {} },
      { kind: "tool_result", call_id: `call-${id}`, name: "move_clips", ok: true },
      { kind: "text", text: `Done: ${text}.` },
    ],
    checkpoint: { timeline: before, timeline_after: after },
    undone,
  };
}

/** The project's three states: as created (t0), after turn A moved the intro (t1), after turn B moved the outro (t2). */
async function threeStates(): Promise<{ t0: Timeline; t1: Timeline; t2: Timeline }> {
  await ensureTimeline(disk.store);
  await applyOp(disk.store, "seed", (t) => {
    t.tracks.push({ id: "v1", kind: "video", z: 0, clips: [clip("intro", 0), clip("outro", 100)] });
  });
  const t0 = await loadTimeline(disk.store);
  await applyOp(disk.store, "move_clips", moveTo("intro", 300));
  const t1 = await loadTimeline(disk.store);
  await applyOp(disk.store, "move_clips", moveTo("outro", 400));
  const t2 = await loadTimeline(disk.store);
  return { t0, t1, t2 };
}

/** The project on screen, `requests` in its chat file and `onScreen` in its timeline, opened the way the app opens it. */
async function openWith(requests: unknown[], onScreen: Timeline): Promise<void> {
  if (!(await replaceTimeline(disk.store, onScreen))) throw new Error("the project is not open");
  await doc.autosave.flush();
  disk.fs.files.set(
    joinPath(DIR, SESSION_REL),
    JSON.stringify({
      version: 1,
      id: "6f1c0d2e-7a3b-4c5d-8e9f-0a1b2c3d4e5f",
      requests,
      provider_snapshot: null,
      session: null,
    }),
  );
  useEditor.setState({ timeline: onScreen });
  await useChat.getState().load("p1");
  render(<ChatView />);
}

const restoreButtons = () => screen.queryAllByRole("button", { name: /Restore Checkpoint/ });
const undoRestore = () => screen.queryByRole("button", { name: "Undo restore" });
/** The line under the chat that says where a restore went back to, with its Undo restore. */
const restoreBar = () => undoRestore()?.closest<HTMLElement>('[role="status"]') ?? null;

beforeEach(async () => {
  runner.deps = null;
  disk = chatDisk(DIR);
  vi.mocked(storeForProject).mockResolvedValue(disk.store);
  doc = new ProjectDocument(asProjectId("proj"), {
    open: async () => "loaded",
    dispose: async () => {},
  });
  setOpenDocumentResolver((id) => (id === asProjectId("proj") ? doc : undefined));
  // The editor follows every timeline write, as its own subscription does in the app.
  unfollow = onTimelineChange((timeline, change) => {
    if (change.source === "engine") useEditor.setState({ timeline });
  });
  useAuth.setState({ status: "unlocked", profile: null, hasStoredSession: true });
  useEditor.setState({
    projectId: "p1",
    store: disk.store as never,
    timeline: null,
    reload: vi.fn(async () => {}) as never,
  });
});

afterEach(async () => {
  await doc.autosave.flush();
  setOpenDocumentResolver(() => undefined);
  unfollow();
  useChat.getState().deactivate();
  useEditor.setState({ projectId: null, store: null, timeline: null });
});

describe("a turn an older build's Undo took back, saved, and reopened on this build", () => {
  it("is offered back by Undo restore, and comes back with its edits, in the saved project and on screen", async () => {
    const { t0, t1 } = await threeStates();
    // The older build's composer Undo: the turn is marked undone, the timeline is back where the turn began, and no
    // restore record is written.
    await openWith([request("turn-a", A_TEXT, t0, t1, true)], t0);
    expect(screen.queryByText(A_TEXT)).toBeNull();
    expect(startOf(await savedTimeline(), "intro")).toBe(0);

    const bar = restoreBar();
    expect(bar).toHaveTextContent(`Went back to before “${A_TEXT}”`);
    fireEvent.click(within(bar!).getByRole("button", { name: "Undo restore" }));

    await waitFor(() => expect(screen.getByText(A_TEXT)).toBeInTheDocument());
    expect(startOf(await savedTimeline(), "intro")).toBe(300);
    expect((await savedChat()).requests.map((r) => r.undone)).toEqual([false]);
    expect(undoRestore()).toBeNull(); // nothing is left to bring back
  });

  it("brings several such turns back one at a time, newest-hidden first, each with the timeline it left", async () => {
    const { t0, t1, t2 } = await threeStates();
    // Undo pressed twice in the older build: B, then A.
    await openWith(
      [request("turn-a", A_TEXT, t0, t1, true), request("turn-b", B_TEXT, t1, t2, true)],
      t0,
    );

    fireEvent.click(undoRestore()!);
    await waitFor(() => expect(screen.getByText(A_TEXT)).toBeInTheDocument());
    expect(screen.queryByText(B_TEXT)).toBeNull();
    expect(startOf(await savedTimeline(), "intro")).toBe(300);
    expect(startOf(await savedTimeline(), "outro")).toBe(100);
    expect(restoreBar()).toHaveTextContent(`Went back to before “${B_TEXT}”`);

    fireEvent.click(undoRestore()!);
    await waitFor(() => expect(screen.getByText(B_TEXT)).toBeInTheDocument());
    expect(startOf(await savedTimeline(), "outro")).toBe(400);
    expect((await savedChat()).requests.map((r) => r.undone)).toEqual([false, false]);
    expect(undoRestore()).toBeNull();
  });
});

describe("restore before B, then before A, then Undo restore", () => {
  it("brings A back, and then B, each with its edits, in the saved project and on screen", async () => {
    const { t0, t1, t2 } = await threeStates();
    await openWith([request("turn-a", A_TEXT, t0, t1), request("turn-b", B_TEXT, t1, t2)], t2);
    const composer = screen.getByPlaceholderText(/Message the editor/);

    fireEvent.click(restoreButtons()[1]); // before B
    await waitFor(() => expect(composer).toHaveValue(B_TEXT));
    fireEvent.click(restoreButtons()[0]); // before A
    await waitFor(() => expect(composer).toHaveValue(A_TEXT));
    expect(screen.queryByText(`Done: ${A_TEXT}.`)).toBeNull();
    expect(startOf(await savedTimeline(), "intro")).toBe(0);

    fireEvent.click(undoRestore()!);
    await waitFor(() => expect(screen.getByText(`Done: ${A_TEXT}.`)).toBeInTheDocument());
    expect(screen.queryByText(`Done: ${B_TEXT}.`)).toBeNull();
    expect(startOf(await savedTimeline(), "intro")).toBe(300);
    expect(startOf(await savedTimeline(), "outro")).toBe(100);

    // B is not lost: the same bar offers it next.
    expect(restoreBar()).toHaveTextContent(`Went back to before “${B_TEXT}”`);
    fireEvent.click(undoRestore()!);
    await waitFor(() => expect(screen.getByText(`Done: ${B_TEXT}.`)).toBeInTheDocument());
    expect(startOf(await savedTimeline(), "outro")).toBe(400);
    expect((await savedChat()).requests.map((r) => r.undone)).toEqual([false, false]);
    expect(undoRestore()).toBeNull();
  });

  it("keeps the way back across a reopen: B can still be brought back after the project is closed and opened again", async () => {
    const { t0, t1, t2 } = await threeStates();
    await openWith([request("turn-a", A_TEXT, t0, t1), request("turn-b", B_TEXT, t1, t2)], t2);
    const composer = screen.getByPlaceholderText(/Message the editor/);
    fireEvent.click(restoreButtons()[1]);
    await waitFor(() => expect(composer).toHaveValue(B_TEXT));
    fireEvent.click(restoreButtons()[0]);
    await waitFor(() => expect(composer).toHaveValue(A_TEXT));
    await savedChat();

    await useChat.getState().load("p1"); // what a reopen reads back
    fireEvent.click(await screen.findByRole("button", { name: "Undo restore" }));
    await waitFor(() => expect(screen.getByText(`Done: ${A_TEXT}.`)).toBeInTheDocument());
    fireEvent.click(await screen.findByRole("button", { name: "Undo restore" }));
    await waitFor(() => expect(screen.getByText(`Done: ${B_TEXT}.`)).toBeInTheDocument());
    expect(startOf(await savedTimeline(), "intro")).toBe(300);
    expect(startOf(await savedTimeline(), "outro")).toBe(400);
  });
});

// The second review's journey (11 Dec 2026). Going back before A and then sending B moves the chat past A. Going back
// before B keeps what was on screen, B's work and a hand edit, and Undo restore must bring exactly that back: the
// newest restore first, with its own record. Undoing A's instead brought the intro back at 300 and lost the 777 for good.
describe("go back before A, send B, edit by hand, go back before B, then Undo restore", () => {
  it("brings back B and the hand edit, in the saved project and the saved chat, and A stays gone", async () => {
    const { t0, t1 } = await threeStates();
    await openWith([request("turn-a", A_TEXT, t0, t1)], t1);
    const composer = screen.getByPlaceholderText(/Message the editor/);

    // Go back before A: its move of the intro to 300 is taken back.
    fireEvent.click(restoreButtons()[0]);
    await waitFor(() => expect(composer).toHaveValue(A_TEXT));
    expect(startOf(await savedTimeline(), "intro")).toBe(0);

    // Send B. The assistant moves the outro to 400 and finishes.
    fireEvent.change(composer, { target: { value: B_TEXT } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(runner.deps).not.toBeNull());
    await act(async () => {
      await applyOp(disk.store, "move_clips", moveTo("outro", 400));
      runner.deps!.emit("text", { text: `Done: ${B_TEXT}.` });
      runner.deps!.emit("turn_done", { approval_mode: "default", finished: true, pending: false });
    });
    await waitFor(() => expect(screen.getByText(`Done: ${B_TEXT}.`)).toBeInTheDocument());

    // The intro is dragged to 777 by hand.
    await act(async () => {
      await useEditor.getState().moveClip("intro", { toTimelineIn: 777 });
    });
    expect(startOf(await savedTimeline(), "intro")).toBe(777);

    // Go back before B. The hand edit was made outside the chat, so it asks first, and the person agrees.
    fireEvent.click(restoreButtons()[0]); // A is hidden: this is B's
    const ask = await screen.findByRole("dialog", { name: "Go back?" });
    fireEvent.click(within(ask).getByRole("button", { name: "Go back anyway" }));
    await waitFor(() => expect(screen.queryByText(`Done: ${B_TEXT}.`)).toBeNull());
    expect(startOf(await savedTimeline(), "intro")).toBe(0);
    // What the restore replaced is kept with the chat: B's work and the hand edit.
    const kept = (await savedChat()).restore;
    expect(startOf(kept?.before ?? undefined, "intro")).toBe(777);
    expect(startOf(kept?.before ?? undefined, "outro")).toBe(400);

    const offered = restoreBar()?.textContent ?? "";
    fireEvent.click(undoRestore()!);
    await waitFor(() => expect(screen.queryAllByText(/^Done: /)).toHaveLength(1));

    // The newest restore was undone: B's work and the hand edit are back.
    const saved = await savedTimeline();
    expect(startOf(saved, "intro")).toBe(777);
    expect(startOf(saved, "outro")).toBe(400);
    expect(screen.getByText(`Done: ${B_TEXT}.`)).toBeInTheDocument();
    expect(offered).toContain(`Went back to before “${B_TEXT}”`);
    // A stays where sending B left it: gone for good. Nothing is left to undo.
    const chat = await savedChat();
    expect(chat.requests.map((r) => [r.message?.text, r.undone])).toEqual([
      [A_TEXT, true],
      [B_TEXT, false],
    ]);
    expect(chat.restore).toBeUndefined();
    expect(undoRestore()).toBeNull();
  });
});
