// The chat box with the real chat store (art-daddy/backlog#921): store/composer.ts keeps each chat's box, store/chat.ts
// swaps the boxes as chats are opened, and the Assistant is hidden and shown (the box made again) in between. A file on
// its way in belongs to the chat it was attached in; Undo restore takes back only what the restore put in the box.
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../lib/desktop", async (orig) => ({
  ...(await orig<typeof import("../lib/desktop")>()),
  storeForProject: vi.fn(),
}));
vi.mock("../lib/files", async (orig) => ({
  ...(await orig<typeof import("../lib/files")>()),
  listProjectFiles: vi.fn(async () => []),
}));
vi.mock("../lib/upload", async (orig) => ({
  ...(await orig<typeof import("../lib/upload")>()),
  importPaths: vi.fn(),
}));
vi.mock("./attachDialog", () => ({ pickAttachPaths: vi.fn() }));
vi.mock("../timeline/engine", async (orig) => ({
  ...(await orig<typeof import("../timeline/engine")>()),
  replaceTimeline: vi.fn(),
}));

import type { Attachment } from "../api/types";
import { storeForProject } from "../lib/desktop";
import { importPaths, type Uploaded } from "../lib/upload";
import { useAuth } from "../store/auth";
import { activateChatProject, disposeChatStore } from "../store/chat";
import { buildRequests } from "../store/chatTranscript";
import { __resetDocumentReader, provideDocumentReader } from "../store/documentReader";
import { useEditor } from "../store/editor";
import { archiveSession, persistSession } from "../store/transcriptFile";
import { chatDisk } from "../test/chatDisk";
import { replaceTimeline } from "../timeline/engine";
import { emptyTimeline } from "../timeline/model";
import { pickAttachPaths } from "./attachDialog";
import ChatView from "./ChatView";

const PID = "drafts-921";
// Chat A is open; chat B is put away in the project's history.
const PROMPT = "Make this shot brighter";
const OTHER = "Trim the outro";
const PATH = "C:/fixtures/cutaway.mp4";
const FILE: Uploaded = { id: "media_cutaway", name: "cutaway.mp4", path: PATH, rel: PATH };
const DOC: Attachment = { path: "doc_0123456789ab", kind: "document", caption: "notes.pdf" };

const box = () => screen.getByPlaceholderText(/Message the editor/);
const chips = () => within(screen.getByRole("group", { name: "Message box" }));
const attachButton = () => screen.getByRole("button", { name: "Attach", exact: true });
const reading = () => screen.queryByRole("status", { name: /^Reading / });

function Assistant() {
  const [shown, show] = useState(true);
  return shown ? (
    <ChatView onHide={() => show(false)} />
  ) : (
    <button onClick={() => show(true)}>Show Assistant</button>
  );
}

function hideAndShow() {
  fireEvent.click(screen.getByRole("button", { name: "hide Assistant" }));
  expect(screen.queryByPlaceholderText(/Message the editor/)).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Show Assistant" }));
}

/** Open the chat whose first message is `first` from the chat history, and wait until it shows. */
async function openChat(first: string) {
  fireEvent.click(screen.getByRole("button", { name: "Chat history" }));
  fireEvent.click(await screen.findByRole("button", { name: new RegExp(`^${first}`) }));
  await waitFor(() =>
    expect(screen.queryByRole("group", { name: "Chats in this project" })).toBeNull(),
  );
  expect(await screen.findByText(first)).toBeInTheDocument();
}

beforeEach(async () => {
  const { store } = chatDisk();
  const timeline = emptyTimeline();
  const session = (userText: string) => ({
    transcriptId: crypto.randomUUID(),
    providerSnapshot: null,
    requests: buildRequests([
      {
        id: crypto.randomUUID(),
        userText,
        attachments: [],
        parts: [{ kind: "text", text: "Done." }],
        status: "done",
        checkpoint: timeline,
        timelineAfter: timeline,
      },
    ]),
  });
  const other = session(OTHER);
  await persistSession(store, session(PROMPT));
  await archiveSession(store, other.transcriptId, other, "2026-12-22T00:00:00Z");
  vi.mocked(storeForProject).mockResolvedValue(store);
  vi.mocked(replaceTimeline).mockImplementation(async (_store, next) => {
    useEditor.setState({ timeline: next });
    return true;
  });
  vi.mocked(pickAttachPaths).mockResolvedValue([PATH]);
  useEditor.setState({ projectId: PID, store, timeline, reload: async () => {} });
  useAuth.setState({ status: "unlocked" });
  await activateChatProject(PID);
});

afterEach(() => {
  disposeChatStore(PID);
  __resetDocumentReader();
  vi.clearAllMocks();
});

describe("a file on its way into a chat's box", () => {
  it("comes in to the chat it was attached in, not to the chat open when it arrives", async () => {
    let land!: (files: Uploaded[]) => void;
    vi.mocked(importPaths).mockReturnValueOnce(new Promise((resolve) => (land = resolve)));

    render(<Assistant />);
    expect(screen.getByText(PROMPT)).toBeInTheDocument();
    fireEvent.click(attachButton());
    await waitFor(() => expect(importPaths).toHaveBeenCalledWith(PID, [PATH]));

    hideAndShow();
    await openChat(OTHER);
    expect(box()).toHaveValue("");
    expect(chips().queryByText(FILE.name)).toBeNull();

    await act(async () => land([FILE]));

    expect(chips().queryByText(FILE.name), "chat A's file came in to chat B").toBeNull();
    await openChat(PROMPT);
    expect(chips().getByText(FILE.name)).toBeInTheDocument();
  });

  it("is still awaited by the box made again: the paperclip stays busy and nothing is sent before it is attached", async () => {
    let land!: (files: Uploaded[]) => void;
    vi.mocked(importPaths).mockReturnValueOnce(new Promise((resolve) => (land = resolve)));

    render(<Assistant />);
    fireEvent.click(attachButton());
    await waitFor(() => expect(importPaths).toHaveBeenCalledWith(PID, [PATH]));

    hideAndShow();
    fireEvent.change(box(), { target: { value: "use this cutaway" } });
    expect(attachButton()).toBeDisabled();
    expect(screen.getByRole("button", { name: "Send" })).toBeDisabled();

    await act(async () => land([FILE]));

    expect(chips().getByText(FILE.name)).toBeInTheDocument();
    expect(attachButton()).toBeEnabled();
    expect(screen.getByRole("button", { name: "Send" })).toBeEnabled();
  });

  it("keeps a document being read with its chat: its chip goes with the chat, and it is attached there", async () => {
    let finish!: (got: { ok: true; attachment: Attachment }) => void;
    vi.mocked(pickAttachPaths).mockResolvedValueOnce(["C:/fixtures/notes.pdf"]);

    render(<Assistant />);
    provideDocumentReader({
      extensions: ["pdf"],
      attach: () => new Promise((resolve) => (finish = resolve)),
    });
    fireEvent.click(attachButton());
    expect(await screen.findByRole("status", { name: "Reading notes.pdf" })).toBeInTheDocument();

    hideAndShow();
    expect(screen.getByRole("status", { name: "Reading notes.pdf" })).toBeInTheDocument();
    fireEvent.change(box(), { target: { value: "summarise it" } });
    expect(screen.getByRole("button", { name: "Send" })).toBeDisabled();

    await openChat(OTHER);
    expect(reading()).toBeNull();
    expect(box()).toHaveValue("");

    await act(async () => finish({ ok: true, attachment: DOC }));

    expect(chips().queryByText("notes.pdf"), "chat A's document came in to chat B").toBeNull();
    await openChat(PROMPT);
    expect(chips().getByText("notes.pdf")).toBeInTheDocument();
    expect(box()).toHaveValue("summarise it");
    expect(reading()).toBeNull();
  });
});

describe("Undo restore, after the Assistant was hidden and shown", () => {
  it("keeps what was typed and attached after the restore, even the same words typed again", async () => {
    vi.mocked(importPaths).mockResolvedValueOnce([FILE]);
    render(<Assistant />);
    fireEvent.click(screen.getByRole("button", { name: /Restore Checkpoint/i }));
    await waitFor(() => expect(box()).toHaveValue(PROMPT));
    expect(screen.queryByRole("button", { name: /Restore Checkpoint/i })).not.toBeInTheDocument();

    hideAndShow();
    fireEvent.change(box(), { target: { value: "" } });
    fireEvent.change(box(), { target: { value: PROMPT } });
    fireEvent.click(attachButton());
    expect(await chips().findByText(FILE.name)).toBeInTheDocument();

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Undo restore", exact: true }));
    });
    expect(screen.getByRole("button", { name: /Restore Checkpoint/i })).toBeInTheDocument();
    expect(chips().queryByText(FILE.name), "Undo restore took the new file").toBeInTheDocument();
    expect(box()).toHaveValue(PROMPT);
  });

  it("still takes the prompt it put back out of a box nobody touched since: it is back in the chat", async () => {
    render(<Assistant />);
    fireEvent.click(screen.getByRole("button", { name: /Restore Checkpoint/i }));
    await waitFor(() => expect(box()).toHaveValue(PROMPT));

    hideAndShow();
    expect(box()).toHaveValue(PROMPT);

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Undo restore", exact: true }));
    });
    expect(screen.getByRole("button", { name: /Restore Checkpoint/i })).toBeInTheDocument();
    await waitFor(() => expect(box()).toHaveValue(""));
  });
});
