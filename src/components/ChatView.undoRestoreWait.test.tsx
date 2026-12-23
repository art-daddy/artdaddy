// Undo restore while the app's own turn waits for the person (review round 2 of art-daddy/artdaddy#288, F1). A finished
// job's turn keeps Undo restore on offer, and that turn may be waiting for an OK when the person presses it. Putting the
// timeline back can wait behind another write to the project (a file being imported, say). An Allow given meanwhile ran
// the call, and the chat as it was before the wait was then written over the call's result and the reply, which left the
// turn unfinished with no card to answer. The card is now held until the turns are back, and answered then.
//
// Driven through the real chat view, the real chat store and turn runner, a real open document and the real engine over
// an in-memory disk. What is asserted is what the chat shows, what it saves and what the model is sent.
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../agent/api", () => ({
  inferRound: vi.fn(),
  inferRoundStreaming: vi.fn(),
  compactConversation: vi.fn(),
}));
vi.mock("../tools/host", () => ({
  openToolHost: vi.fn((projectId: string) => ({
    projectId,
    ready: Promise.resolve(),
    has: (name: string) => name === "image_ask",
    run: vi.fn(async () => ({ ok: true, answer: "The image shows an orange sky." })),
    store: () => null,
  })),
}));
vi.mock("../agent/attachments", () => ({
  collectInferenceAttachments: vi.fn(async () => []),
}));
vi.mock("../agent/historyFrames", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agent/historyFrames")>()),
  historyAttachments: vi.fn(async () => []),
}));
vi.mock("../lib/desktop", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/desktop")>()),
  storeForProject: vi.fn(),
}));
vi.mock("../lib/attention", () => ({ askForAttention: vi.fn(async () => undefined) }));
vi.mock("../platform", () => ({
  platform: { name: "web", capabilities: { localTools: true, fileSystem: true } },
}));
vi.mock("../lib/files", () => ({ listProjectFiles: () => Promise.resolve([]) }));
vi.mock("../api/quote", () => ({ quoteHold: vi.fn(async () => null) }));
vi.mock("../api/desktopAuth", () => ({ startDesktopSignIn: vi.fn() }));
const usage = vi.hoisted(() => ({
  metered: true,
  over: false,
  used: 0,
  limit: 100,
  remaining: 100,
}));
vi.mock("../api/usage", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../api/usage")>()),
  getUsage: () => usage,
  subscribeUsage: () => () => {},
  refreshUsage: vi.fn(),
}));

import { inferRoundStreaming } from "../agent/api";
import type { RoundResultDTO } from "../agent/types";
import type { TranscriptRequest } from "../api/types";
import { storeForProject } from "../lib/desktop";
import { setOpenDocumentResolver } from "../project/openDocuments";
import { ProjectDocument } from "../project/ProjectDocument";
import { asProjectId } from "../project/types";
import { useAuth } from "../store/auth";
import { resetHistoryModeSupport, useChat } from "../store/chat";
import { useEditor } from "../store/editor";
import { __resetJobNotes, notifyJobSettled } from "../store/jobNotes";
import { flushPendingSession, SESSION_REL } from "../store/transcriptFile";
import { chatDisk } from "../test/chatDisk";
import { onTimelineChange } from "../timeline/bus";
import { applyOp, ensureTimeline, loadTimeline } from "../timeline/engine";
import type { Clip, Timeline } from "../timeline/model";
import { registerPendingClip } from "../tools/import";
import { INTERNAL_DIR, joinPath } from "../tools/store";
import ChatView from "./ChatView";

const DIR = "C:/proj";
const A = "move the intro to ten seconds";
const B = "and push the outro to the end";
const analysis = "The generated still has an orange sky.";
const sent = vi.mocked(inferRoundStreaming);
const chat = () => useChat.getState();
const button = (name: string) => screen.queryByRole("button", { name });
const inTranscript = { selector: "div" };
const echo = (text: string): RoundResultDTO =>
  ({
    kind: "text",
    final_text: text,
    error: "",
    finish_reason: "stop",
    pending_calls: [],
    usage: {},
    provider_snapshot: {},
    history_mode: "client",
  }) as RoundResultDTO;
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
const move = (id: string, at: number) => (t: Timeline) => {
  const c = t.tracks.flatMap((track) => track.clips ?? []).find((item) => item.id === id)!;
  c.timeline_in = at;
  c.timeline_out = at + 30;
};
/** A finished turn of the person's, as the chat file holds it: what was asked, the call it made, the timeline before
 *  and after it. */
const request = (id: string, text: string, before: Timeline, after: Timeline) => ({
  id,
  message: { text, attachments: [] },
  response: [
    { kind: "tool_call", call_id: id, name: "move_clips", args: {} },
    { kind: "tool_result", call_id: id, name: "move_clips", model_result: { ok: true } },
    { kind: "text", text: `Done: ${text}.` },
  ],
  checkpoint: { timeline: before, timeline_after: after },
  undone: false,
});

/** A project whose chat holds A (the intro moved to 300) and then B (the outro moved to 400), opened the way the app
 *  opens it. */
async function open(): Promise<void> {
  await ensureTimeline(disk.store);
  await applyOp(disk.store, "seed", (t) => {
    t.tracks.push({
      id: "v1",
      kind: "video",
      z: 0,
      clips: [clip("intro", 0), clip("outro", 100)],
    });
  });
  const t0 = await loadTimeline(disk.store);
  await applyOp(disk.store, "move_clips", move("intro", 300));
  const t1 = await loadTimeline(disk.store);
  await applyOp(disk.store, "move_clips", move("outro", 400));
  const t2 = await loadTimeline(disk.store);
  await doc.autosave.flush();
  disk.fs.files.set(
    joinPath(DIR, SESSION_REL),
    JSON.stringify({
      version: 1,
      id: "6f1c0d2e-7a3b-4c5d-8e9f-0a1b2c3d4e5f",
      requests: [request("a", A, t0, t1), request("b", B, t1, t2)],
      provider_snapshot: null,
      session: null,
    }),
  );
  await chat().load("p1");
  render(<ChatView />);
}

/** The chat as it is saved. */
async function readSaved() {
  await flushPendingSession(DIR);
  return disk.fs.json(joinPath(DIR, SESSION_REL)) as {
    requests: TranscriptRequest[];
    restore?: { turnId: string };
  };
}
/** Where the outro is in the saved project. */
async function outroAt() {
  await doc.autosave.flush();
  const t = disk.fs.json(joinPath(DIR, INTERNAL_DIR, "timeline.json")) as Timeline;
  return t.tracks.flatMap((track) => track.clips ?? []).find((c) => c.id === "outro")?.timeline_in;
}
async function restoreBeforeB() {
  fireEvent.click(screen.getAllByRole("button", { name: /Restore Checkpoint/ })[1]);
  await waitFor(() => expect(screen.queryByText(B, inTranscript)).toBeNull());
}
/** A picture the chat asked for is made: the app's own turn about it starts, and asks to look at it. */
async function jobAsksToLookAtIt() {
  sent
    .mockResolvedValueOnce({
      ...echo(""),
      kind: "tool_calls",
      pending_calls: [
        {
          call_id: "inspect-still",
          name: "image_ask",
          arguments: { media_ref: "media_job", question: "What colour is the sky?" },
        },
      ],
    } as RoundResultDTO)
    .mockResolvedValueOnce(echo(analysis));
  vi.useFakeTimers();
  try {
    await act(async () => {
      notifyJobSettled(DIR, {
        id: "job",
        tool: "generate_image",
        label: "a still",
        status: "done",
        startedBy: "chat",
        media_refs: ["media_job"],
      });
      await vi.advanceTimersByTimeAsync(1500);
    });
  } finally {
    vi.useRealTimers();
  }
}
function deferred() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => (release = resolve));
  return { promise, release };
}

beforeEach(() => {
  vi.clearAllMocks();
  resetHistoryModeSupport();
  __resetJobNotes();
  sent.mockReset().mockResolvedValue(echo("The background still is ready."));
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
  chat().deactivate();
  useEditor.setState({ projectId: null, store: null, timeline: null });
  __resetJobNotes();
});

describe("Undo restore while a finished job's turn waits for an OK", () => {
  it("holds Allow until the turns are back, then runs the call, shows its answer and saves it", async () => {
    await open();
    await restoreBeforeB();
    expect(await outroAt()).toBe(100);
    await jobAsksToLookAtIt();
    const allow = await screen.findByRole("button", { name: "Allow" });
    const undo = await screen.findByRole("button", { name: "Undo restore" });

    // A file being imported writes the library and holds the project while it does: putting the timeline back waits.
    const writing = deferred();
    const finishWrite = deferred();
    disk.fs.holdWrite = (path) => {
      if (!/\/library\.tmp-[^/]+\.json$/.test(path)) return null;
      writing.release();
      return finishWrite.promise;
    };
    const importing = registerPendingClip(disk.store, {
      id: "media_another",
      filename: "another.png",
      kind: "image",
    });
    try {
      await writing.promise;
      fireEvent.click(undo);
      expect(button("Go back anyway")).toBeNull(); // the job's turn changed nothing: nothing to ask
      fireEvent.click(allow);
      // Not taken: the call still waits for its OK, and nothing more was sent.
      expect(chat().pending?.map((p) => p.call_id)).toEqual(["inspect-still"]);
      expect(sent).toHaveBeenCalledTimes(1);
    } finally {
      await act(async () => {
        finishWrite.release();
        await importing;
      });
    }

    await screen.findByText(B, inTranscript);
    expect(await outroAt()).toBe(400);
    await waitFor(async () => expect((await readSaved()).restore).toBeUndefined());
    expect(screen.queryByText(analysis)).toBeNull();
    expect(sent).toHaveBeenCalledTimes(1);

    // The card is still up, and answered now.
    fireEvent.click(await screen.findByRole("button", { name: "Allow" }));
    expect(await screen.findByText(analysis)).toBeInTheDocument();
    const saved = (await readSaved()).requests;
    const app = saved.at(-1)!;
    expect({
      order: saved.map((r) => r.id),
      result: app.response?.some((p) => p.kind === "tool_result" && p.call_id === "inspect-still"),
      unfinished: Boolean(app.unfinished),
    }).toEqual({ order: ["a", "b", app.id], result: true, unfinished: false });
    // What the model read for the round after the answer: the turns in order, the call paired with its result.
    const history = sent.mock.calls.at(-1)![0].transcript!.requests as TranscriptRequest[];
    expect(history.map((r) => r.id)).toEqual(["a", "b", app.id]);
    expect(history.at(-1)?.response?.map((p) => p.kind)).toEqual(["tool_call", "tool_result"]);
  });
});
