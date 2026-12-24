import { render, screen, fireEvent, waitFor, act, within } from "@testing-library/react";
import { StrictMode } from "react";
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const state: any = {};
const authState: any = { status: "unlocked", verify: vi.fn() };
vi.mock("../store/chat", () => ({ useChat: () => state }));
vi.mock("../store/auth", () => ({ useAuth: (sel: any) => sel(authState) }));
let platformName = "web";
vi.mock("../platform", () => ({
  get platform() {
    return { name: platformName, capabilities: { localTools: true, fileSystem: true } };
  },
}));
vi.mock("../lib/upload", async (importOriginal) => {
  // The doors' own helpers are the real ones: what a drop turns away is part of what these tests are about.
  const real = await importOriginal<typeof import("../lib/upload")>();
  return {
    uploadFiles: vi.fn(),
    importPaths: vi.fn(async () => []),
    importFootage: vi.fn(async () => []),
    filesFromItems: vi.fn(() => []),
    MEDIA_RE: real.MEDIA_RE,
    acceptDroppedPaths: real.acceptDroppedPaths,
    acceptDroppedFiles: real.acceptDroppedFiles,
    leaveOutAppleDouble: real.leaveOutAppleDouble,
  };
});
vi.mock("../lib/files", () => ({ listProjectFiles: () => Promise.resolve([]) }));
// The paperclip's OS dialog: web (no dialog) unless a test picks files in it.
const attachDialog = vi.hoisted(() => ({
  pickAttachPaths: vi.fn(async (): Promise<string[] | null> => null),
}));
vi.mock("./attachDialog", () => ({ pickAttachPaths: attachDialog.pickAttachPaths }));
// What a drop turns away is reported (the editor stream and the funnel marker): captured here, not sent.
vi.mock("../api/editorEvents", async (orig) => ({
  ...(await orig<typeof import("../api/editorEvents")>()),
  recordImport: vi.fn(),
}));
vi.mock("../api/appEvents", async (orig) => ({
  ...(await orig<typeof import("../api/appEvents")>()),
  reportMediaImport: vi.fn(),
}));
// The approval bar asks the server what a generation may cost; these tests must not reach for the network.
vi.mock("../api/quote", () => ({ quoteHold: vi.fn(async () => null) }));
// Stable snapshot (same reference each call) so useSyncExternalStore doesn't loop — which is
// also why `over` is flipped in place rather than the object being replaced.
const usageMock = vi.hoisted(() => ({
  metered: true,
  over: false,
  globalPaused: undefined as true | undefined,
  billing: undefined as "live" | "test" | undefined,
  used: 10,
  limit: 100,
  remaining: 1_500_000,
  held: undefined as number | undefined,
}));
vi.mock("../api/usage", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../api/usage")>()),
  getUsage: () => usageMock,
  subscribeUsage: () => () => {},
  refreshUsage: vi.fn(),
}));

// The PDF reader's parse is pdf.js on this machine's time: 13 s and more under load (art-daddy/backlog#784), and
// it runs in this thread, so a wait set against the clock ran out while it worked. The test that drops a PDF holds
// the reader instead: `opened` says the dropped file's bytes reached it, `gate` is what it waits for, and `returned`
// says it has answered, so the test orders the drop, the read and what the person sees. What pdf.js makes of a
// real file is tools/read/pdf.test.ts's, and a real PDF read by the reference an attach gave it is
// tools/read/readFile.test.ts's ("reads an attached PDF by its reference").
const pdfReader = vi.hoisted(() => ({
  gate: Promise.resolve() as Promise<void>,
  opened: (_bytes: Uint8Array) => {},
  returned: () => {},
  reads: [] as { bytes: Uint8Array; pages: string | undefined }[],
}));
vi.mock("../tools/read/pdf", () => ({
  pdfFacts: async (bytes: Uint8Array) => {
    pdfReader.opened(bytes);
    await pdfReader.gate;
    pdfReader.returned();
    return { pages: 12, outline: [] };
  },
  pdfPageTexts: async () => ({ error: "this test's reader gives no page text" }),
  readPdf: async (bytes: Uint8Array, req: { pages?: string }) => {
    pdfReader.reads.push({ bytes, pages: req.pages });
    return {
      shown: `page ${req.pages} of 12`,
      totals: { pages: 12 },
      content: `[Page ${req.pages}] the line of page ${req.pages}.`,
    };
  },
}));
const startDesktopSignIn = vi.hoisted(() => vi.fn());
vi.mock("../api/desktopAuth", () => ({ startDesktopSignIn }));

import { uploadFiles, importPaths, importFootage, filesFromItems } from "../lib/upload";
import { recordImport } from "../api/editorEvents";
import { identityChanged, identityEpoch } from "../api/identity";
import { refusedNotice } from "../agent/refusedFrames";
import { CONTINUE_PROMPT, CONTINUED_NOTE, CUT_LINE } from "../agent/cutReply";
import { DISCORD_URL } from "../lib/community";
import { __resetBillingRequests, takeBillingRequest } from "../billing/returnLink";
import { toUserMessage } from "../lib/errors";
import {
  peekFirstFootage,
  peekFirstPrompt,
  setFirstPrompt,
  takeFirstPrompt,
} from "../store/firstPrompt";
import { useEditor } from "../store/editor";
import { __resetComposer, useComposer } from "../store/composer";
import { clearModelDownload, reportModelDownload } from "../store/modelDownload";
import {
  __resetWakeHost,
  noteWordsFetched,
  registerPendingWords,
  wakeBeginTurn,
  wakeEndTurn,
  type Settled,
} from "../store/speechWakeHost";
import ChatView from "./ChatView";
import { closeCompactDialog } from "../store/compactDialog";
import { __resetDocumentReader, provideDocumentReader } from "../store/documentReader";
import { useProjectNotice } from "../store/projectNotice";
import { resetLiveWait, useLiveWait } from "../store/liveWait";
import type { TurnStatus } from "../store/chatTranscript";
import { STARTER_PROMPTS } from "./starterPrompts";
import { useCompatibility } from "../update/compatibility";
import { composeModelText } from "../agent/compose";
import { __resetDocuments } from "../agent/documents";
import type { Attachment } from "../api/types";
import { endBilling, grantBilling } from "../test/billingKit";
import { makePdf } from "../test/pdfWriter";
import { ProjectDisk } from "../test/projectDisk";
import { SAVED_NO_GRANT_REFUSAL } from "../test/savedRefusals";
import { agentToolContext } from "../tools/agentStore";
import { readFileTool } from "../tools/read/readFile";
import { ProjectStoreAccess } from "../tools/store";

function baseState() {
  return {
    turns: [],
    projectId: "p1",
    transcriptId: "chat-p1",
    closing: false,
    switching: false,
    rewind: null,
    restored: null,
    streaming: false,
    pending: null,
    session: null,
    model: "gpt-6-luna",
    effort: "medium",
    mode: "default",
    error: null,
    pendingMentions: [],
    addMention: vi.fn(),
    removeMention: vi.fn(),
    clearMentions: vi.fn(),
    canContinue: false,
    continueRun: vi.fn(),
    continueReply: vi.fn(),
    canRetry: false,
    retry: vi.fn(),
    setControls: vi.fn(),
    send: vi.fn(),
    approve: vi.fn(),
    deny: vi.fn(),
    undo: vi.fn(),
    redo: vi.fn(),
    restoreTo: vi.fn(),
    newChat: vi.fn(async () => true),
    listChats: vi.fn(async () => []),
    openChat: vi.fn(async () => true),
    deleteChat: vi.fn(async () => true),
    undoRestore: vi.fn(async () => true),
    confirmRewind: vi.fn(async () => null),
    cancelRewind: vi.fn(),
    stop: vi.fn(),
    sendFeedback: vi.fn(async () => true),
    compactBlocked: null,
    setAside: null,
  };
}

beforeEach(() => {
  setFirstPrompt("", "");
  vi.mocked(recordImport).mockClear();
  Object.assign(state, baseState());
  authState.status = "unlocked";
  platformName = "web";
  useCompatibility.setState({ status: "allowed" });
  usageMock.over = false;
  usageMock.globalPaused = undefined;
  usageMock.billing = undefined;
  usageMock.remaining = 1_500_000;
  usageMock.used = 10;
  usageMock.limit = 100;
  usageMock.held = undefined;
  vi.mocked(importPaths).mockResolvedValue([]);
  vi.mocked(importFootage).mockResolvedValue([]);
  vi.mocked(filesFromItems).mockReturnValue([]);
  attachDialog.pickAttachPaths.mockReset().mockResolvedValue(null);
  __resetDocumentReader();
  useEditor.setState({ projectId: null, store: null });
});

describe("ChatView", () => {
  it("only retains nonempty first requests and consumes them for the owning project once", () => {
    fc.assert(
      fc.property(fc.string(), (text) => {
        setFirstPrompt("first-property", text);
        const expected = text.trim() || null;
        expect(peekFirstPrompt("first-property")).toBe(expected);
        expect(takeFirstPrompt("unrelated-project")).toBeNull();
        expect(takeFirstPrompt("first-property")).toBe(expected);
        expect(takeFirstPrompt("first-property")).toBeNull();
      }),
    );
    setFirstPrompt("", "Must not be queued without a project");
    expect(peekFirstPrompt("")).toBeNull();
    setFirstPrompt("", "");
  });

  it("shows the waiting request when its project arrives before sign-in", () => {
    setFirstPrompt("p1", "Make my reel");
    state.projectId = null;
    state.transcriptId = null;
    authState.status = "checking";
    const view = render(<ChatView />);
    expect(screen.getByPlaceholderText(/Message the editor/)).toHaveValue("");
    state.projectId = "p1";
    view.rerender(<ChatView />);
    expect(screen.getByPlaceholderText(/Message the editor/)).toHaveValue("Make my reel");
    expect(state.send).not.toHaveBeenCalled();
  });

  it("submits the start-screen prompt as the first turn without a second click", async () => {
    setFirstPrompt("p1", "Create a creative Instagram reel");
    const view = render(<ChatView />);
    await waitFor(() =>
      expect(state.send).toHaveBeenCalledWith("Create a creative Instagram reel", []),
    );
    expect(state.send).toHaveBeenCalledTimes(1);
    expect(screen.getByPlaceholderText(/Message the editor/)).toHaveValue("");
    view.unmount();
    render(<ChatView />);
    expect(state.send).toHaveBeenCalledTimes(1);
  });

  it("waits for transcript loading before starting the first turn", () => {
    setFirstPrompt("p1", "Make my reel");
    state.transcriptId = null;
    const view = render(<ChatView />);
    expect(state.send).not.toHaveBeenCalled();
    expect(screen.getByPlaceholderText(/Message the editor/)).toHaveValue("Make my reel");
    state.transcriptId = "loaded-chat";
    view.rerender(<ChatView />);
    expect(state.send).toHaveBeenCalledWith("Make my reel", []);
    expect(state.send).toHaveBeenCalledTimes(1);
  });

  it("waits for sign-in without losing the start-screen prompt", () => {
    setFirstPrompt("p1", "Make my reel");
    authState.status = "checking";
    const view = render(<ChatView />);
    expect(state.send).not.toHaveBeenCalled();
    authState.status = "unlocked";
    view.rerender(<ChatView />);
    expect(state.send).toHaveBeenCalledWith("Make my reel", []);
    expect(state.send).toHaveBeenCalledTimes(1);
  });

  // The editor can open before its saved sign-in is confirmed (art-daddy/backlog#224), so the start screen can make a
  // project while the check is out. If the sign-in is refused instead, whoever signs in next may be someone else: the
  // prompt waits in the box for them to send, and nothing goes out by itself under their account.
  it.each([
    "while its project was being made",
    "before its chat is open",
    "while its chat waits for the sign-in",
  ] as const)(
    "does not send the start-screen prompt by itself once the account changed %s; it waits in the box",
    (when) => {
      __resetComposer();
      const pressedStart = identityEpoch();
      if (when === "while its project was being made") act(() => identityChanged());
      setFirstPrompt("p1", "Make my reel", [], pressedStart);
      authState.status = "checking";
      if (when === "before its chat is open") act(() => identityChanged());
      const view = render(<ChatView />);
      if (when === "while its chat waits for the sign-in") act(() => identityChanged());
      authState.status = "locked";
      view.rerender(<ChatView />);
      authState.status = "unlocked";
      view.rerender(<ChatView />);
      expect(state.send).not.toHaveBeenCalled();
      expect(screen.getByPlaceholderText(/Message the editor/)).toHaveValue("Make my reel");
      fireEvent.click(screen.getByRole("button", { name: "Send" }));
      expect(state.send).toHaveBeenCalledWith("Make my reel", []);
      expect(state.send).toHaveBeenCalledTimes(1);
    },
  );

  it("never gives the queued first prompt to another project", () => {
    setFirstPrompt("created-project", "Make my reel");
    const view = render(<ChatView />);
    expect(state.send).not.toHaveBeenCalled();
    state.projectId = "created-project";
    state.transcriptId = "created-chat";
    view.rerender(<ChatView />);
    expect(state.send).toHaveBeenCalledWith("Make my reel", []);
    expect(state.send).toHaveBeenCalledTimes(1);
  });

  it("does not duplicate the first turn during StrictMode effect replay", () => {
    setFirstPrompt("p1", "Make my reel");
    render(
      <StrictMode>
        <ChatView />
      </StrictMode>,
    );
    expect(state.send).toHaveBeenCalledWith("Make my reel", []);
    expect(state.send).toHaveBeenCalledTimes(1);
  });

  it.each(["closing", "streaming"])("does not consume a prompt while chat is %s", (field) => {
    setFirstPrompt("p1", "Make my reel");
    state[field] = true;
    const view = render(<ChatView />);
    expect(state.send).not.toHaveBeenCalled();
    state[field] = false;
    view.rerender(<ChatView />);
    expect(state.send).toHaveBeenCalledWith("Make my reel", []);
    expect(state.send).toHaveBeenCalledTimes(1);
  });

  it("does not insert a stale first prompt into an existing conversation", () => {
    setFirstPrompt("p1", "Old start-screen text");
    state.turns = [
      { id: "existing", userText: "Already started", attachments: [], parts: [], status: "done" },
    ];
    const view = render(<ChatView />);
    expect(state.send).not.toHaveBeenCalled();
    state.turns = [];
    view.rerender(<ChatView />);
    expect(state.send).not.toHaveBeenCalled();
  });

  // The credits moved to the status bar at the bottom of the window (20 Nov 2026); StatusBar.test.tsx has their cases.
  it("leaves the credits to the status bar: this footer line carries the context meter only", () => {
    usageMock.over = true;
    render(<ChatView />);
    expect(screen.queryByText(/cr left/)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /join our discord/i })).not.toBeInTheDocument();
  });
});

describe("ChatView", () => {
  it("disables the composer + shows a sign-in banner when AI is locked", () => {
    authState.status = "locked";
    render(<ChatView />);
    expect(screen.getByText(/sign in to use ai/i)).toBeInTheDocument();
    expect(screen.getByPlaceholderText("Message the editor…")).toBeDisabled();
  });

  // An editor opened before its saved sign-in was confirmed (art-daddy/backlog#224): while the check runs there is nobody
  // to sign in yet, so the box says what is happening instead of sending the person to sign in in the browser.
  it("says the sign-in is being checked, with nothing to sign in with, while a saved session is confirmed", () => {
    authState.status = "checking";
    render(<ChatView />);
    expect(screen.getByText("Checking your sign-in…")).toBeInTheDocument();
    expect(screen.queryByText(/sign in to use ai/i)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Sign in" })).not.toBeInTheDocument();
    expect(screen.getByPlaceholderText("Message the editor…")).toBeDisabled();
  });

  it("shows the empty-state prompt", () => {
    render(<ChatView />);
    expect(screen.getByText(/Ask anything, or start with/)).toBeInTheDocument();
  });

  it("sends on click", () => {
    render(<ChatView />);
    fireEvent.change(screen.getByPlaceholderText(/Message the editor/), {
      target: { value: "do it" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(state.send).toHaveBeenCalledWith("do it", []);
  });

  // The owner's message box (11 Dec 2026): attach and @ on its top row, the model and the "Effort · Window" button on
  // its bottom row, Send on the right, all inside the box; the permission mode, the MCP chip and the ring below it.
  it("holds attach, @, the text, the model, Effort · Window and Send in the box, in that order, and the mode and the ring below it", () => {
    render(<ChatView />);
    const box = screen.getByRole("group", { name: "Message box" });
    const inBox = [
      screen.getByTitle("Attach"),
      screen.getByTitle(/^Add editor context/),
      screen.getByPlaceholderText("Message the editor…"),
      screen.getByRole("button", { name: "Model: GPT-6 Luna" }),
      screen.getByRole("button", { name: "Effort and context size: Medium · 272K" }),
      screen.getByRole("button", { name: "Send" }),
    ];
    const follows = (a: Element, b: Element) =>
      Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
    for (const el of inBox) expect(box).toContainElement(el);
    for (let i = 1; i < inBox.length; i++) expect(follows(inBox[i - 1], inBox[i])).toBe(true);
    const below = [
      screen.getByRole("button", { name: "Permissions: Ask" }),
      screen.getByText("Connect your own agent/MCP"),
      screen.getByRole("button", { name: /^Context window:/ }),
    ];
    for (const el of below) {
      expect(box).not.toContainElement(el);
      expect(follows(box, el)).toBe(true);
    }
    for (let i = 1; i < below.length; i++) expect(follows(below[i - 1], below[i])).toBe(true);
  });

  it("shows a document handed back to the box with its own mark, beside attach and @", async () => {
    state.turns = [
      {
        id: "t1",
        userText: "read this",
        attachments: [],
        parts: [],
        status: "done",
        checkpoint: true,
      },
    ];
    state.restoreTo = vi.fn(async () => ({
      text: "read this",
      attachments: [{ path: "doc_0123456789ab", kind: "document", caption: "script.pdf" }],
    }));
    render(<ChatView />);
    fireEvent.click(screen.getByRole("button", { name: /Restore Checkpoint/ }));
    const box = screen.getByRole("group", { name: "Message box" });
    const name = await within(box).findByText("script.pdf");
    expect(name.parentElement?.textContent).toContain("\uD83D\uDCC4");
    fireEvent.click(within(box).getByRole("button", { name: "remove attachment" }));
    expect(within(box).queryByText("script.pdf")).toBeNull();
  });

  it("uploads a picked file and sends it as an attachment", async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (uploadFiles as any).mockResolvedValue([
      {
        path: "/proj/library/media_0a1b2c3d4e5f.png",
        name: "pic.png",
        rel: "library/media_0a1b2c3d4e5f.png",
        id: "media_0a1b2c3d4e5f",
      },
    ]);
    const { container } = render(<ChatView />);
    const input = container.querySelector('input[type="file"]') as HTMLInputElement;
    const file = new File(["x"], "pic.png", { type: "image/png" });
    fireEvent.change(input, { target: { files: [file] } });
    expect(await screen.findByText("pic.png")).toBeInTheDocument(); // chip appears after upload
    fireEvent.change(screen.getByPlaceholderText(/Message the editor/), {
      target: { value: "look" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    // By its library ref, the one the tools take (art-daddy/backlog#80).
    expect(state.send).toHaveBeenCalledWith("look", [
      { path: "media_0a1b2c3d4e5f", kind: "image", caption: "pic.png" },
    ]);
  });

  // On macOS a file input never opens its dialog while the window keeps native drag-drop, so the
  // desktop path must go through the OS dialog and must NOT fall back to clicking the input.
  it("attaches through the OS dialog on desktop, without touching the file input", async () => {
    attachDialog.pickAttachPaths.mockResolvedValue(["/Users/user/Shoot/shot.mp4"]);
    // Linked where it is: the library keeps its path on disk (lib/upload.ts importFileByReference).
    vi.mocked(importPaths).mockResolvedValue([
      {
        path: "/Users/user/Shoot/shot.mp4",
        name: "shot.mp4",
        rel: "/Users/user/Shoot/shot.mp4",
        id: "media_5a5a5a5a5a5a",
      },
    ]);
    const { container } = render(<ChatView />);
    const input = container.querySelector('input[type="file"]') as HTMLInputElement;
    const clicked = vi.spyOn(input, "click");

    fireEvent.click(screen.getByTitle("Attach"));

    expect(await screen.findByText("shot.mp4")).toBeInTheDocument();
    expect(importPaths).toHaveBeenCalledWith("p1", ["/Users/user/Shoot/shot.mp4"]);
    expect(clicked).not.toHaveBeenCalled();
    // The message carries the file's library ref and its own name, never where it is (art-daddy/backlog#80).
    fireEvent.change(screen.getByPlaceholderText(/Message the editor/), {
      target: { value: "use this" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(state.send).toHaveBeenCalledWith("use this", [
      { path: "media_5a5a5a5a5a5a", kind: "video", caption: "shot.mp4" },
    ]);
    expect(JSON.stringify(state.send.mock.calls)).not.toContain("/Users/");
  });

  it("still falls back to the file input on web", async () => {
    attachDialog.pickAttachPaths.mockResolvedValue(null); // web
    const { container } = render(<ChatView />);
    const input = container.querySelector('input[type="file"]') as HTMLInputElement;
    const clicked = vi.spyOn(input, "click");

    fireEvent.click(screen.getByTitle("Attach"));

    await waitFor(() => expect(clicked).toHaveBeenCalled());
  });

  it("sends on Enter", () => {
    render(<ChatView />);
    const box = screen.getByPlaceholderText(/Message the editor/);
    fireEvent.change(box, { target: { value: "x" } });
    fireEvent.keyDown(box, { key: "Enter", shiftKey: false });
    expect(state.send).toHaveBeenCalled();
  });

  it("starts at one row and grows with the message content", () => {
    render(<ChatView />);
    const box = screen.getByPlaceholderText(/Message the editor/) as HTMLTextAreaElement;
    Object.defineProperty(box, "scrollHeight", {
      configurable: true,
      get: () => (box.value.includes("\n") ? 60 : 40),
    });

    expect(box.style.height).toBe("40px");
    fireEvent.change(box, { target: { value: "first\nsecond" } });
    expect(box.style.height).toBe("60px");
    fireEvent.change(box, { target: { value: "" } });
    expect(box.style.height).toBe("40px");
  });

  it("renders turns with user text + parts", () => {
    state.turns = [
      {
        id: "t1",
        userText: "hi",
        attachments: [{ path: "/a" }],
        parts: [{ kind: "text", text: "reply" }],
        status: "done",
      },
    ];
    render(<ChatView />);
    expect(screen.getByText("hi")).toBeInTheDocument();
    expect(screen.getByText("reply")).toBeInTheDocument();
  });

  it("shows what was left out of the conversation before the answer, and does not treat the turn as failed", () => {
    state.turns = [
      {
        id: "t1",
        userText: "hi",
        attachments: [],
        parts: [
          { kind: "notice", code: "frames_refused", text: refusedNotice(1) },
          { kind: "text", text: "reply" },
        ],
        status: "done",
      },
    ];
    render(<ChatView />);
    const note = screen.getByText(refusedNotice(1));
    expect(
      note.compareDocumentPosition(screen.getByText("reply")) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(screen.queryByText("Report this problem")).toBeNull();
  });

  it("shows the notice and still offers the report on a turn that failed", () => {
    state.turns = [
      {
        id: "t1",
        userText: "hi",
        attachments: [],
        parts: [
          { kind: "notice", code: "frames_refused", text: refusedNotice(1) },
          { kind: "error", error: "Our own sentence." },
        ],
        status: "error",
      },
    ];
    render(<ChatView />);
    expect(screen.getByText(refusedNotice(1))).toBeInTheDocument();
    expect(screen.getByText(/Our own sentence\./)).toBeInTheDocument();
    expect(screen.getByText("Report this problem")).toBeInTheDocument();
  });

  it("asks in plain English and wires the buttons to the store", () => {
    state.pending = [
      {
        call_id: "c",
        name: "generate_image",
        arguments: { prompt: "a red car" },
        rationale: "why",
        reasoning_summary: [],
      },
    ];
    render(<ChatView />);
    // The tool identifier is ours, not the user's — it must not be what they are asked about.
    expect(screen.queryByText(/generate_image/)).not.toBeInTheDocument();
    expect(screen.getByText("Generate an image")).toBeInTheDocument();
    expect(screen.getByText(/spends your credits/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Allow" }));
    expect(state.approve).toHaveBeenCalledWith("c");
    fireEvent.click(screen.getByRole("button", { name: "Deny" }));
    expect(state.deny).toHaveBeenCalledWith(undefined, "c");
  });

  it("shows every gated call in the round, each with its own buttons", () => {
    // One interruption for the whole round instead of one per call.
    state.pending = [
      {
        call_id: "c1",
        name: "generate_image",
        arguments: { prompt: "a red car" },
        rationale: "",
        reasoning_summary: [],
      },
      {
        call_id: "c2",
        name: "generate_video",
        arguments: { prompt: "a blue van" },
        rationale: "",
        reasoning_summary: [],
      },
    ];
    render(<ChatView />);

    expect(screen.getByText("Generate an image")).toBeInTheDocument();
    expect(screen.getByText("Generate a video")).toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: "Allow" })).toHaveLength(2);

    // Each button answers ITS OWN call.
    fireEvent.click(screen.getAllByRole("button", { name: "Allow" })[1]);
    expect(state.approve).toHaveBeenCalledWith("c2");
  });

  it("shows Stop while streaming", () => {
    state.streaming = true;
    render(<ChatView />);
    fireEvent.click(screen.getByRole("button", { name: /Stop/ }));
    expect(state.stop).toHaveBeenCalled();
  });

  // art-daddy/backlog#70: "Continue" under a reply the server cut at its length limit asks the agent to carry on.
  describe("Continue under a reply cut at its length limit", () => {
    const capped = {
      kind: "text",
      text: "The plan: the hook, then",
      finish_reason: "max_output_tokens",
    };
    const doneTurn = (id: string, parts: unknown[], extra: Record<string, unknown> = {}) => ({
      id,
      userText: "plan a reel",
      attachments: [],
      parts,
      status: "done",
      ...extra,
    });
    const continueButton = () => screen.queryByRole("button", { name: "Continue" });

    it("is offered under the cut line and asks the agent to carry on, never sending words as the person's", () => {
      state.turns = [doneTurn("t1", [capped])];
      render(<ChatView />);
      expect(screen.getByText(CUT_LINE)).toBeInTheDocument();
      const button = continueButton();
      expect(button).toBeEnabled();
      fireEvent.click(button!);
      expect(state.continueReply).toHaveBeenCalledTimes(1);
      expect(state.send).not.toHaveBeenCalled();
      expect(state.retry).not.toHaveBeenCalled();
    });

    it("is offered on the chat's newest reply only, and goes once anything else is sent", () => {
      state.turns = [doneTurn("t1", [capped]), doneTurn("t2", [{ kind: "text", text: "Sure." }])];
      const view = render(<ChatView />);
      expect(screen.getByText(CUT_LINE)).toBeInTheDocument();
      expect(continueButton()).toBeNull();
      // The person's next message has just gone: no answer yet, and still no Continue on the cut reply above it.
      state.streaming = true;
      state.turns = [doneTurn("t1", [capped]), { ...doneTurn("t2", []), status: "streaming" }];
      view.rerender(<ChatView />);
      expect(continueButton()).toBeNull();
      // The carried-on reply was cut again: Continue moves under it, one button only.
      state.streaming = false;
      state.turns = [
        doneTurn("t1", [capped]),
        doneTurn("t2", [capped], { system: true, userText: CONTINUE_PROMPT }),
      ];
      view.rerender(<ChatView />);
      expect(screen.getAllByRole("button", { name: "Continue" })).toHaveLength(1);
      expect(screen.getAllByText(CUT_LINE)).toHaveLength(2);
    });

    it.each([
      ["a whole reply", doneTurn("t1", [{ kind: "text", text: "Done.", finish_reason: "stop" }])],
      [
        "the text a failed round kept",
        {
          ...doneTurn("t1", [
            { kind: "text", text: "Here is the cut", cut: true },
            { kind: "error", error: "The connection was lost before the answer came back." },
          ]),
          status: "error",
        },
      ],
      [
        "a reply still arriving",
        { ...doneTurn("t1", [{ ...capped, partial: true }]), status: "streaming" },
      ],
    ])("is not offered under %s", (_what, turn) => {
      state.turns = [turn];
      render(<ChatView />);
      expect(continueButton()).toBeNull();
    });

    it.each([
      ["a turn or a compaction runs", () => void (state.streaming = true)],
      ["the chat is closing", () => void (state.closing = true)],
      ["the assistant is signed out", () => void (authState.status = "locked")],
    ])("stays in place but cannot be pressed while %s", (_what, arrange) => {
      state.turns = [doneTurn("t1", [capped])];
      arrange();
      render(<ChatView />);
      const button = continueButton();
      expect(button).toBeDisabled();
      fireEvent.click(button!);
      expect(state.continueReply).not.toHaveBeenCalled();
    });

    it("shows the message it sent as the app's short note, never as the person's words", () => {
      state.turns = [
        doneTurn("t1", [capped]),
        doneTurn("t2", [{ kind: "text", text: "the music, then the end card." }], {
          system: true,
          userText: CONTINUE_PROMPT,
        }),
      ];
      render(<ChatView />);
      expect(screen.getByText(CONTINUED_NOTE)).toBeInTheDocument();
      expect(screen.queryByText(CONTINUE_PROMPT)).toBeNull();
      expect(screen.getByText("the music, then the end card.")).toBeInTheDocument();
      expect(continueButton()).toBeNull();
    });

    it("comes back under the cut reply when the turn it started is restored away", () => {
      state.turns = [
        doneTurn("t1", [capped]),
        doneTurn("t2", [{ kind: "text", text: "the music" }], {
          system: true,
          userText: CONTINUE_PROMPT,
          undone: true,
        }),
      ];
      render(<ChatView />);
      expect(continueButton()).toBeEnabled();
    });
  });

  describe("a turn that failed", () => {
    const failedTurn = (id: string) => ({
      id,
      userText: "make a reel",
      attachments: [],
      parts: [{ kind: "error", error: "ArtDaddy's service is restarting or overloaded." }],
      status: "error",
    });

    it("offers Try again, which sends the round again without retyping", () => {
      state.turns = [failedTurn("t1")];
      state.canRetry = true;
      render(<ChatView />);
      fireEvent.click(screen.getByRole("button", { name: /Try again/ }));
      expect(state.retry).toHaveBeenCalledTimes(1);
      expect(state.send).not.toHaveBeenCalled();
    });

    it("offers it only when sending the round again can help", () => {
      state.turns = [failedTurn("t1")];
      state.canRetry = false;
      render(<ChatView />);
      expect(screen.queryByRole("button", { name: /Try again/ })).toBeNull();
      expect(screen.getByText("Report this problem")).toBeInTheDocument();
    });

    it("offers it on the latest turn only, never on an older failure", () => {
      state.turns = [failedTurn("t1"), { ...failedTurn("t2"), status: "done", parts: [] }];
      state.canRetry = true;
      render(<ChatView />);
      expect(screen.queryByRole("button", { name: /Try again/ })).toBeNull();
    });

    it("still offers the report beside it", () => {
      state.turns = [failedTurn("t1")];
      state.canRetry = true;
      render(<ChatView />);
      expect(screen.getByText("Report this problem")).toBeInTheDocument();
    });

    // Review of #184, round 1: the answer that stopped part-way, and its card, stay in the turn while the round is tried
    // again, and stay after an attempt that did not end in an answer.
    const CUT = "Here is the plan for the teaser. First the hook";
    const paidCard = {
      kind: "error",
      error: "This chat has grown too long for the AI model to finish its answer.",
      error_code: "context_too_long",
      ran: true,
      credits: 2.35,
    };

    it("offers Try again, not Compact and retry, when the round sent again after the card failed for another reason", () => {
      state.canRetry = true;
      state.turns = [
        {
          ...failedTurn("t1"),
          parts: [
            { kind: "text", text: CUT, cut: true },
            paidCard,
            { kind: "error", error: "The connection was lost before the answer came back." },
          ],
        },
      ];
      render(<ChatView />);
      expect(screen.getByText(CUT)).toBeInTheDocument();
      expect(screen.getByText(/stopped part-way/)).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Compact and retry" })).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: /Try again/ }));
      expect(state.retry).toHaveBeenCalledTimes(1);
    });

    it("keeps the paid answer out of view while the round is tried again, as an answer would replace it, and shows it after", () => {
      const preview = { kind: "text", text: "The whole plan: ", partial: true };
      const tryingAgain = (parts: unknown[]) => [
        { ...failedTurn("t1"), status: "streaming", parts },
      ];
      // The attempt began: its card is out of view, the text it showed is still there until new words come.
      state.streaming = true;
      state.turns = tryingAgain([{ kind: "text", text: CUT, cut: true }, paidCard]);
      state.setAside = { turnId: "t1", text: false };
      const view = render(<ChatView />);
      expect(screen.getByText(CUT)).toBeInTheDocument();
      expect(screen.queryByText(/stopped part-way/)).toBeNull();
      // New words came: they take the text's place on screen.
      state.turns = tryingAgain([{ kind: "text", text: CUT, cut: true }, paidCard, preview]);
      state.setAside = { turnId: "t1", text: true };
      view.rerender(<ChatView />);
      expect(screen.queryByText(CUT)).toBeNull();
      expect(screen.getByText(/The whole plan/)).toBeInTheDocument();
      // Stopped before an answer came: the preview goes, and the paid answer and its card are back.
      state.streaming = false;
      state.turns = [
        {
          ...failedTurn("t1"),
          status: "done",
          parts: [{ kind: "text", text: CUT, cut: true }, paidCard],
        },
      ];
      state.setAside = null;
      view.rerender(<ChatView />);
      expect(screen.getByText(CUT)).toBeInTheDocument();
      expect(screen.getByText(/stopped part-way/)).toBeInTheDocument();
    });
  });

  describe("the line under a running turn says what it is waiting on", () => {
    const runningTurn = (status: string) => ({
      id: "t1",
      userText: "caption it",
      attachments: [],
      parts: [{ kind: "tool_call", call_id: "c1", name: "add_captions", args: {} }],
      status,
    });
    afterEach(() => resetLiveWait());

    it("names the tool that is running, in the chat's own words, with the time it has taken", () => {
      vi.useFakeTimers();
      try {
        state.streaming = true;
        state.turns = [runningTurn("streaming")];
        useLiveWait.getState().callStarted("c1", "add_captions", Date.now() - 42_000);
        const { container } = render(<ChatView />);
        const line = screen.getByTestId("status-line");
        expect(line.textContent).toContain("Captioning the audio…");
        expect(line.textContent).toContain("0:42");
        expect(line.textContent).toMatch(/Still working on this/);
        expect(container.textContent).not.toContain("working…");
      } finally {
        vi.useRealTimers();
      }
    });

    it("says the model is thinking when no tool is running", () => {
      state.streaming = true;
      state.turns = [runningTurn("streaming")];
      useLiveWait.getState().roundStarted(Date.now());
      useLiveWait.getState().roundSent();
      render(<ChatView />);
      expect(screen.getByTestId("status-line").textContent).toContain("Thinking…");
    });

    it("says it is waiting for the person when the turn is waiting for their OK", () => {
      state.pending = [{ call_id: "c2", name: "video_ask", arguments: {} }];
      state.turns = [runningTurn("awaiting")];
      useLiveWait.getState().approvalAsked(Date.now());
      render(<ChatView />);
      expect(screen.getByTestId("status-line").textContent).toContain("Waiting for your OK…");
    });

    it("puts the running call's own time and progress on its row, as the look reports frames", () => {
      vi.useFakeTimers();
      try {
        state.streaming = true;
        state.turns = [
          {
            id: "t1",
            userText: "look at it",
            attachments: [],
            parts: [{ kind: "tool_call", call_id: "c1", name: "inspect_media", args: {} }],
            status: "streaming",
          },
        ];
        useLiveWait.getState().callStarted("c1", "inspect_media", Date.now() - 13_000);
        render(<ChatView />);
        const row = screen.getByRole("button", { name: /Looking at media/ });
        expect(row.textContent).toContain("0:13");
        expect(screen.queryByTestId("tool-progress")).toBeNull();
        act(() => {
          useLiveWait.getState().callProgress("c1", { done: 1, total: 4, unit: "frames" });
          vi.advanceTimersByTime(2_000);
        });
        expect(screen.getByTestId("tool-progress").textContent).toBe("1 of 4 frames");
        expect(row.textContent).toContain("0:15");
      } finally {
        vi.useRealTimers();
      }
    });

    it("shows the same time on the call's row as on the line under the turn, whichever started its clock first", () => {
      // Seen in the real app: each with a timer of its own, the row read "0:04" over a line that read "0:03".
      vi.useFakeTimers();
      try {
        state.streaming = true;
        const turn = (parts: unknown[]) => ({
          id: "t1",
          userText: "look at it",
          attachments: [],
          parts,
          status: "streaming",
        });
        state.turns = [turn([{ kind: "reasoning", text: "Looking first." }])];
        useLiveWait.getState().roundStarted(Date.now());
        const { rerender } = render(<ChatView />);
        act(() => vi.advanceTimersByTime(400));
        // The call starts 0.4 s after the line's clock did, and has been running 2.6 s by its own start time.
        act(() => {
          useLiveWait.getState().roundEnded();
          useLiveWait.getState().callStarted("c1", "inspect_media", Date.now() - 2_600);
        });
        state.turns = [
          turn([
            { kind: "reasoning", text: "Looking first." },
            { kind: "tool_call", call_id: "c1", name: "inspect_media", args: {} },
          ]),
        ];
        rerender(<ChatView />);
        const rowClock = () => screen.queryByTestId("tool-clock")?.textContent ?? null;
        const lineClock = () =>
          screen.getByTestId("status-line").querySelector(".tabular-nums")?.textContent ?? null;
        const seen = new Set<string | null>();
        for (let i = 0; i < 8; i++) {
          act(() => vi.advanceTimersByTime(300));
          expect(rowClock(), `after ${(0.4 + 0.3 * (i + 1)).toFixed(1)} s`).toBe(lineClock());
          seen.add(rowClock());
        }
        // Not two blanks: both clocks were drawn, and they moved.
        expect(seen.has("0:03")).toBe(true);
        expect(seen.has("0:04")).toBe(true);
      } finally {
        vi.useRealTimers();
      }
    });

    it("is not shown for a turn that has finished, even if a stale record is left behind", () => {
      state.turns = [runningTurn("done")];
      useLiveWait.getState().callStarted("c1", "add_captions", Date.now());
      render(<ChatView />);
      expect(screen.queryByTestId("status-line")).toBeNull();
    });

    // backlog#840: the store ends a reply a new message replaced, and one paused for Continue; the line is drawn only
    // while something runs.
    it("is not shown for a reply a new message replaced, nor beside Continue, and is for a tool that runs", () => {
      const notRun = "You sent a new message, so I did not run this.";
      state.turns = [
        {
          id: "t1",
          userText: "what is in the beach clip?",
          attachments: [],
          parts: [
            { kind: "tool_call", call_id: "c1", name: "video_ask", args: {} },
            {
              kind: "tool_result",
              call_id: "c1",
              name: "video_ask",
              ok: false,
              error: "cancelled",
              not_run: true,
            },
            { kind: "notice", code: "not_run", text: notRun },
          ],
          status: "done",
        },
        { id: "t2", userText: "trim it", attachments: [], parts: [], status: "done" },
      ];
      const replaced = render(<ChatView />);
      expect(screen.getByText(notRun)).toBeInTheDocument();
      expect(screen.queryByTestId("status-line")).toBeNull();
      replaced.unmount();

      state.canContinue = true;
      state.turns = [runningTurn("done")];
      const paused = render(<ChatView />);
      expect(screen.getByRole("button", { name: /Continue/ })).toBeInTheDocument();
      expect(screen.queryByTestId("status-line")).toBeNull();
      paused.unmount();

      state.canContinue = false;
      state.streaming = true;
      state.turns = [runningTurn("streaming")];
      useLiveWait.getState().callStarted("c1", "add_captions", Date.now());
      render(<ChatView />);
      expect(screen.getByTestId("status-line").textContent).toContain("Captioning the audio…");
    });

    // backlog#840: what a reply's status says is not enough; the line under it follows what the chat does. Every status
    // the chat knows is walked through every situation it can be in, the ones where a reply said "working…" with
    // nothing running among them: a reply a new message replaced, one paused at Continue, and one whose other card was
    // answered (that answer's own run wiped the record of the wait). The table is typed by the status, so a status added
    // later fails to compile here until it is placed: tsc reads the tests in the build and before a push, vitest does not.
    describe("says working only while the chat runs the reply, for every status in every situation", () => {
      const MAY_SAY: Record<TurnStatus, "working" | "waiting" | null> = {
        streaming: "working",
        awaiting: "waiting",
        done: null,
        error: null,
        interrupted: null,
      };
      const card = { call_id: "c9", name: "video_find_moment", arguments: {} };
      const thinking = () => {
        useLiveWait.getState().roundStarted(Date.now());
        useLiveWait.getState().roundSent();
      };
      const asking = () => {
        state.pending = [card];
        useLiveWait.getState().approvalAsked(Date.now());
      };
      const situations: {
        name: string;
        /** The chat runs the last reply: the busy flag, which Stop is drawn from. */
        runs?: true;
        /** An approval card is up. */
        cardUp?: true;
        /** A new message replaced the reply, and the new reply does this. */
        newer?: "streaming" | "awaiting";
        enter: () => void;
      }[] = [
        {
          name: "the chat runs it",
          runs: true,
          enter: () => {
            state.streaming = true;
            thinking();
          },
        },
        { name: "its card is up", cardUp: true, enter: asking },
        {
          name: "its card is up and the record of the wait was lost",
          cardUp: true,
          enter: () => {
            state.pending = [card];
          },
        },
        {
          name: "it is paused at Continue",
          enter: () => {
            state.canContinue = true;
          },
        },
        { name: "nothing runs", enter: () => {} },
        {
          name: "a new message replaced it and runs",
          newer: "streaming",
          enter: () => {
            state.streaming = true;
            thinking();
          },
        },
        { name: "a new message replaced it and asks first", newer: "awaiting", enter: asking },
      ];
      const reply = (id: string, userText: string, status: TurnStatus, parts: unknown[]) => ({
        id,
        userText,
        attachments: [],
        parts,
        status,
      });
      // Found by its own words: the chat's title shows what the person wrote, never what the reply said.
      const replyOf = (words: string): HTMLElement => {
        const group = screen.getByText(words).closest<HTMLElement>(".group");
        if (!group) throw new Error(`no reply that says "${words}"`);
        return group;
      };
      const expectLine = (group: HTMLElement, says: "working" | "waiting" | null) => {
        const line = within(group).queryByTestId("status-line");
        if (says === null) {
          expect(line).toBeNull();
          // nor a call with no answer drawn as running
          expect(group.querySelector(".animate-spin")).toBeNull();
          expect(group.textContent).not.toContain("working…");
          return;
        }
        expect(line).not.toBeNull();
        if (says === "waiting") {
          expect(line!.textContent).toContain("Waiting for your OK…");
          expect(line!.querySelector(".animate-spin")).toBeNull();
        } else {
          expect(line!.querySelector(".animate-spin")).not.toBeNull();
          expect(line!.textContent).not.toContain("Waiting for your OK");
        }
      };

      for (const status of Object.keys(MAY_SAY) as TurnStatus[])
        for (const s of situations) {
          const says = s.newer
            ? null
            : MAY_SAY[status] === "working" && s.runs
              ? "working"
              : MAY_SAY[status] === "waiting" && s.cardUp
                ? "waiting"
                : null;
          it(`a reply that is ${status} when ${s.name}: ${says ?? "says nothing"}`, () => {
            state.turns = [
              reply("t1", "caption it", status, [
                { kind: "text", text: "Looking at the beach clip." },
                { kind: "tool_call", call_id: "c1", name: "add_captions", args: {} },
              ]),
              ...(s.newer
                ? [reply("t2", "trim it", s.newer, [{ kind: "text", text: "Trimming it." }])]
                : []),
            ];
            s.enter();
            const { container } = render(<ChatView />);
            expectLine(replyOf("Looking at the beach clip."), says);
            if (s.newer)
              expectLine(replyOf("Trimming it."), s.newer === "streaming" ? "working" : "waiting");
            // One line at most in the whole chat, and no spinner anywhere while nothing runs.
            expect(screen.queryAllByTestId("status-line")).toHaveLength(
              (says ? 1 : 0) + (s.newer ? 1 : 0),
            );
            if (!s.runs && s.newer !== "streaming")
              expect(container.querySelector(".animate-spin")).toBeNull();
          });
        }

      // The reply's row (its avatar) is drawn with its line, not from its status: a reply that waits at a card before it
      // has words of its own still says so, and one with no words that nothing runs shows no row saying "working…".
      it("a reply that waits at a card before it has words of its own says it waits", () => {
        state.turns = [reply("t1", "caption it", "awaiting", [])];
        asking();
        const { container } = render(<ChatView />);
        expect(screen.getAllByTestId("status-line")).toHaveLength(1);
        expect(screen.getByTestId("status-line").textContent).toContain("Waiting for your OK…");
        expect(container.querySelector(".animate-spin")).toBeNull();
      });

      it("a reply with no words that nothing runs says nothing, whatever its status says", () => {
        state.turns = [reply("t1", "caption it", "streaming", [])];
        const { container } = render(<ChatView />);
        expect(screen.queryByTestId("status-line")).toBeNull();
        expect(container.querySelector(".animate-spin")).toBeNull();
        expect(container.textContent).not.toContain("working…");
      });
    });
  });

  it("lights the composer halo only while the agent is working", () => {
    // The CSS itself can't run in jsdom; what is testable here is that the class is bound
    // to the working state, so the ring cannot end up burning permanently.
    const { container, unmount } = render(<ChatView />);
    expect(container.querySelector(".halo")).not.toBeNull();
    expect(container.querySelector(".halo-on")).toBeNull();
    unmount();

    state.streaming = true;
    const live = render(<ChatView />);
    expect(live.container.querySelector(".halo-on")).not.toBeNull();
  });

  it("choosing Auto under the message box sets the autopilot mode, by its new name", () => {
    render(<ChatView />);
    expect(screen.queryByText(/Default permissions|Autopilot/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Permissions: Ask" }));
    fireEvent.click(screen.getByRole("menuitemradio", { name: "Auto" }));
    expect(state.setControls).toHaveBeenCalledWith({ mode: "autopilot" });
  });

  it("surfaces an error banner", () => {
    state.error = "bad thing";
    render(<ChatView />);
    expect(screen.getByText("bad thing")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /join our discord/i })).not.toBeInTheDocument();
  });

  it("shows request headroom without offering the exhausted-account action", async () => {
    const { CreditLimitError } =
      await vi.importActual<typeof import("../api/usage")>("../api/usage");
    state.error = toUserMessage(
      new CreditLimitError({ used: 99, limit: 100, remaining: 1, requested: 3, scope: "user" }),
    );
    render(<ChatView />);
    expect(screen.getByText(/3 credits.*1 credit remains/i)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /join our discord/i })).not.toBeInTheDocument();
  });

  // The REAL error's person-facing sentence, for both scopes: the banner is set from
  // toUserMessage(e), so a fixture string would agree with the matcher whatever the error said.
  it.each(["user", "global"])(
    "offers the Discord on the banner when %s credits ran out",
    async (scope) => {
      const { CreditLimitError } =
        await vi.importActual<typeof import("../api/usage")>("../api/usage");
      state.error = toUserMessage(new CreditLimitError({ scope }));
      render(<ChatView />);
      expect(screen.getByRole("button", { name: /join our discord/i })).toBeInTheDocument();
    },
  );

  // A generation that ran out in the background lands as a note, not an error part, so the note
  // itself has to carry the way out.
  it("offers the Discord on a background job that ran out of credits", async () => {
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    const { CreditLimitError } =
      await vi.importActual<typeof import("../api/usage")>("../api/usage");
    const error = new CreditLimitError({ used: 500, limit: 500 }).message;
    state.turns = [
      {
        id: "t1",
        system: true,
        userText: `Background work you started earlier has finished:\n- an image FAILED: ${error}`,
        attachments: [],
        parts: [],
        status: "done",
      },
    ];
    render(<ChatView />);
    expect(screen.getByText(/an image failed — out of credits/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /join our discord/i }));
    await waitFor(() =>
      expect(open).toHaveBeenCalledWith(DISCORD_URL, "_blank", "noopener,noreferrer"),
    );
    open.mockRestore();
  });

  // A note an earlier build saved keeps the refusal it was written with (src/test/savedRefusals.ts): it still says out of
  // credits and carries the way out, the Discord or, where paid plans are open, the plans screen.
  it("reads a background job's refusal saved with the marker an earlier build wrote as out of credits, with the offer", () => {
    state.turns = [
      {
        id: "t1",
        system: true,
        userText: `Background work you started earlier has finished:\n- an image FAILED: ${SAVED_NO_GRANT_REFUSAL}`,
        attachments: [],
        parts: [],
        status: "done",
      },
    ];
    const view = render(<ChatView />);
    expect(screen.getByText(/an image failed — out of credits/)).toBeInTheDocument();
    expect(screen.queryByText(/do not retry|no free credits/i)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /join our discord/i })).toBeInTheDocument();
    usageMock.billing = "live";
    view.rerender(<ChatView />);
    expect(screen.getByText(/an image failed — out of credits/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Get more credits" })).toBeInTheDocument();
  });

  // With paid plans open (art-daddy/backlog#612): each note says the case its refusal was made for, the credit limit or
  // free AI paused for everyone, and its way out is the plans screen, which also keeps working during the pause. A note
  // keeps the words it was written with (art-daddy/backlog#798): whatever the balance says when it is shown, a pause that
  // starts or ends later changes nothing in either. The REAL errors, made under the balance a /usage reply set.
  it("with paid plans open, each background job's note says the case it was refused for, offers the plans screen, and keeps its words when a pause for everyone starts or ends", async () => {
    const usage = await vi.importActual<typeof import("../api/usage")>("../api/usage");
    const refusedWhile = async (reply: Record<string, unknown>, detail: unknown) => {
      vi.stubGlobal(
        "fetch",
        vi.fn(
          async () =>
            new Response(
              JSON.stringify({
                metered: true,
                used: 500,
                limit: 500,
                remaining: 0,
                over: true,
                pause_scope: "user",
                billing: "live",
                ...reply,
              }),
              { status: 200, headers: { "Content-Type": "application/json" } },
            ),
        ),
      );
      await usage.refreshUsage();
      return new usage.CreditLimitError(detail).message;
    };
    try {
      const whilePaused = await refusedWhile(
        { used: 120, remaining: 380, pause_scope: "global" },
        { scope: "global", used: 9000, limit: 9000 },
      );
      const atTheLimit = await refusedWhile({}, { used: 500, limit: 500 });
      state.turns = [
        {
          id: "t1",
          system: true,
          userText: `Background work you started earlier has finished:\n- an image FAILED: ${whilePaused}`,
          attachments: [],
          parts: [],
          status: "done",
        },
        {
          id: "t2",
          system: true,
          userText: `Background work you started earlier has finished:\n- a clip FAILED: ${atTheLimit}`,
          attachments: [],
          parts: [],
          status: "done",
        },
      ];
      usageMock.billing = "live";
      usageMock.over = true;
      const view = render(<ChatView />);
      const said = () => {
        expect(
          screen.getByText(/an image failed — Free AI is paused for everyone right now/),
        ).toBeInTheDocument();
        expect(screen.getByText(/a clip failed — credit limit reached/)).toBeInTheDocument();
        expect(screen.queryByText(/out of credits/i)).not.toBeInTheDocument();
        expect(screen.getAllByRole("button", { name: "Get more credits" })).toHaveLength(2);
        expect(screen.queryByRole("button", { name: /discord/i })).not.toBeInTheDocument();
      };
      said();
      usageMock.globalPaused = true; // a pause for everyone starts
      view.rerender(<ChatView />);
      said();
      usageMock.globalPaused = undefined; // and ends
      usageMock.over = false;
      view.rerender(<ChatView />);
      said();
    } finally {
      usage.clearUsage();
      vi.unstubAllGlobals();
    }
  });

  // The banner shows the REAL error's sentence as the error says it where paid plans are open: the credit limit, or
  // free AI paused for everyone, each with the way to the plans screen.
  it.each([
    ["user", "Credit limit reached."],
    ["global", "Free AI is paused for everyone right now."],
  ])(
    "with paid plans open, the banner for %s credits says the case and offers the plans screen",
    async (scope, said) => {
      const usage = await vi.importActual<typeof import("../api/usage")>("../api/usage");
      vi.stubGlobal(
        "fetch",
        vi.fn(
          async () =>
            new Response(
              JSON.stringify({
                metered: true,
                used: 500,
                limit: 500,
                remaining: 0,
                over: true,
                pause_scope: scope,
                billing: "live",
              }),
              { status: 200, headers: { "Content-Type": "application/json" } },
            ),
        ),
      );
      try {
        await usage.refreshUsage();
        usageMock.billing = "live";
        usageMock.over = true;
        if (scope === "global") usageMock.globalPaused = true;
        state.error = toUserMessage(new usage.CreditLimitError({ scope, used: 500, limit: 500 }));
        render(<ChatView />);
        expect(screen.getByText(said)).toBeInTheDocument();
        expect(screen.queryByText(/out of credits/i)).not.toBeInTheDocument();
        expect(screen.getByRole("button", { name: "Get more credits" })).toBeInTheDocument();
        expect(screen.queryByRole("button", { name: /discord/i })).not.toBeInTheDocument();
      } finally {
        usage.clearUsage();
        vi.unstubAllGlobals();
      }
    },
  );

  // A request that needed more credits than were left (art-daddy/backlog#846): the note says the words the refusal gives
  // the person, and beside them the way to more, the plans screen. A note that also says credits ran out keeps the one
  // offer it had.
  it("with paid plans open, a background job refused for not enough credits offers Get more credits beside the words", async () => {
    const usage = await vi.importActual<typeof import("../api/usage")>("../api/usage");
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              metered: true,
              used: 460,
              limit: 500,
              remaining: 40,
              over: false,
              billing: "live",
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
      ),
    );
    const note = (id: string, ...lines: string[]) => ({
      id,
      system: true,
      userText: `Background work you started earlier has finished:\n${lines.join("\n")}`,
      attachments: [],
      parts: [],
      status: "done" as const,
    });
    try {
      await usage.refreshUsage();
      usageMock.billing = "live";
      const notEnough = new usage.CreditLimitError({
        scope: "user",
        used: 460,
        limit: 500,
        remaining: 40,
        requested: 200,
      }).message;
      state.turns = [note("t1", `- a 4s video FAILED: ${notEnough}`)];
      const view = render(<ChatView />);
      const said = screen.getByText(
        /a 4s video failed — You don't have enough credits for this\. It needs up to 200 and you have 40 left\. Get more credits on the Credits page$/,
      );
      fireEvent.click(within(said).getByRole("button", { name: "Get more credits" }));
      expect(takeBillingRequest()).toMatchObject({ kind: "open" });
      expect(screen.queryByRole("button", { name: /discord/i })).not.toBeInTheDocument();
      view.unmount();

      const outOf = new usage.CreditLimitError({ used: 500, limit: 500 }).message;
      state.turns = [
        note("t2", `- an image FAILED: ${outOf}`, `- a 4s video FAILED: ${notEnough}`),
      ];
      render(<ChatView />);
      expect(screen.getAllByRole("button", { name: /get more credits/i })).toHaveLength(1);
    } finally {
      usage.clearUsage();
      __resetBillingRequests();
      vi.unstubAllGlobals();
    }
  });

  // The owner's words of 19 Dec (art-daddy/backlog#846, round 4): "put the "Get more credits" button in the agent's
  // response as well instead of pointing like: bottom right, top right etc. show the same button as on the top right
  // within the chat itself". Under the agent's reply to a refusal for credits, once the reply has finished; never where
  // paid plans are closed. Through the REAL refusals' words.
  describe("Get more credits under the agent's reply to a refusal for credits", () => {
    const OFFER = { name: "Get more credits" };
    const REPLY = "You've run out of credits, so I couldn't make the picture.";
    /** A turn in which a paid tool was refused with `error`, and the agent replied. */
    const refusedTurn = (error: string, status = "done") => ({
      id: "t1",
      userText: "make an opening picture of a paper boat",
      attachments: [],
      parts: [
        { kind: "tool_call", call_id: "c1", name: "generate_image", args: { prompt: "a boat" } },
        { kind: "tool_result", call_id: "c1", name: "generate_image", ok: false, error },
        { kind: "text", text: REPLY },
      ],
      status,
    });
    /** Every offer on the screen, and the last of them, which comes after the reply's words. */
    const offersUnderTheReply = () => {
      const offers = screen.getAllByRole("button", OFFER);
      const last = offers[offers.length - 1];
      expect(
        screen.getByText(REPLY).compareDocumentPosition(last) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
      return { offers, last };
    };

    afterEach(() => {
      endBilling();
      __resetBillingRequests();
    });

    it("credits used up: the top bar's button under the reply, as well as the tool card's, and it opens the plans screen", async () => {
      const { CreditLimitError } =
        await vi.importActual<typeof import("../api/usage")>("../api/usage");
      grantBilling("live");
      usageMock.billing = "live";
      usageMock.over = true;
      state.turns = [refusedTurn(new CreditLimitError({ used: 500, limit: 500 }).message)];
      render(<ChatView />);
      const { offers, last } = offersUnderTheReply();
      expect(offers).toHaveLength(2);
      expect(last).toHaveTextContent(/^Get more credits$/);
      fireEvent.click(last);
      expect(takeBillingRequest()).toMatchObject({ kind: "open" });
    });

    it("a request that needed more credits than were left: the same", async () => {
      const usage = await vi.importActual<typeof import("../api/usage")>("../api/usage");
      vi.stubGlobal(
        "fetch",
        vi.fn(
          async () =>
            new Response(
              JSON.stringify({
                metered: true,
                used: 460,
                limit: 500,
                remaining: 40,
                over: false,
                billing: "live",
              }),
              { status: 200, headers: { "Content-Type": "application/json" } },
            ),
        ),
      );
      try {
        await usage.refreshUsage();
        usageMock.billing = "live";
        const notEnough = new usage.CreditLimitError({
          scope: "user",
          used: 460,
          limit: 500,
          remaining: 40,
          requested: 200,
        }).message;
        state.turns = [refusedTurn(notEnough)];
        render(<ChatView />);
        const { offers, last } = offersUnderTheReply();
        expect(offers).toHaveLength(2);
        fireEvent.click(last);
        expect(takeBillingRequest()).toMatchObject({ kind: "open" });
      } finally {
        usage.clearUsage();
        vi.unstubAllGlobals();
      }
    });

    it("a background job refused for credits: under the agent's reply to its note, as well as the note's own", async () => {
      const { CreditLimitError } =
        await vi.importActual<typeof import("../api/usage")>("../api/usage");
      grantBilling("live");
      usageMock.billing = "live";
      usageMock.over = true;
      const error = new CreditLimitError({ used: 500, limit: 500 }).message;
      state.turns = [
        {
          id: "t1",
          system: true,
          userText: `Background work you started earlier has finished:\n- an image FAILED: ${error}`,
          attachments: [],
          parts: [{ kind: "text", text: REPLY }],
          status: "done",
        },
      ];
      render(<ChatView />);
      const { offers, last } = offersUnderTheReply();
      expect(offers).toHaveLength(2);
      fireEvent.click(last);
      expect(takeBillingRequest()).toMatchObject({ kind: "open" });
    });

    it("not while the reply is still being written, not for a failure that is not about credits, and never with paid plans closed", async () => {
      const { CreditLimitError } =
        await vi.importActual<typeof import("../api/usage")>("../api/usage");
      const outOf = new CreditLimitError({ used: 500, limit: 500 }).message;
      usageMock.billing = "live";
      usageMock.over = true;
      state.turns = [refusedTurn(outOf, "streaming")];
      const writing = render(<ChatView />);
      expect(screen.getAllByRole("button", OFFER)).toHaveLength(1); // the tool card's own
      writing.unmount();

      state.turns = [refusedTurn("The image model could not make this picture.")];
      const other = render(<ChatView />);
      expect(screen.queryByRole("button", OFFER)).toBeNull();
      other.unmount();

      usageMock.billing = undefined;
      state.turns = [refusedTurn(outOf)];
      render(<ChatView />);
      expect(screen.queryByRole("button", OFFER)).toBeNull();
    });
  });

  // Review of art-daddy/artdaddy#235: Get more credits opens the Credits screen in place of the project, which takes the
  // chat box with it, and Back brings a new box. What the person had typed and attached is there again (the chips are
  // the chat's: store/chatSessions.test.ts).
  it("keeps an unsent draft across Get more credits and Back: the text and a file attached", async () => {
    const usage = await vi.importActual<typeof import("../api/usage")>("../api/usage");
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              metered: true,
              used: 460,
              limit: 500,
              remaining: 40,
              over: false,
              billing: "live",
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
      ),
    );
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (uploadFiles as any).mockResolvedValue([{ id: "media_x", name: "x.png" }]);
    const draft = "Keep the lighthouse shot, but put the title behind it.";
    try {
      await usage.refreshUsage();
      usageMock.billing = "live";
      const notEnough = new usage.CreditLimitError({
        scope: "user",
        used: 460,
        limit: 500,
        remaining: 40,
        requested: 200,
      }).message;
      state.turns = [
        {
          id: "t1",
          system: true,
          userText: `Background work you started earlier has finished:\n- a 4s video FAILED: ${notEnough}`,
          attachments: [],
          parts: [],
          status: "done" as const,
        },
      ];
      const project = render(<ChatView />);
      const input = project.container.querySelector('input[type="file"]') as HTMLInputElement;
      fireEvent.change(input, {
        target: { files: [new File(["x"], "x.png", { type: "image/png" })] },
      });
      expect(await screen.findByText("x.png")).toBeInTheDocument();
      fireEvent.change(screen.getByPlaceholderText(/Message the editor/), {
        target: { value: draft },
      });
      fireEvent.click(
        within(
          screen.getByText(
            /a 4s video failed — You don't have enough credits for this\. It needs up to 200 and you have 40 left\./,
          ),
        ).getByRole("button", { name: "Get more credits" }),
      );
      expect(takeBillingRequest()).toMatchObject({ kind: "open" });
      // The plans screen replaces the project's: the box goes, and Back makes the project's screen again.
      project.unmount();

      render(<ChatView />);
      expect(screen.getByPlaceholderText(/Message the editor/)).toHaveValue(draft);
      expect(screen.getByText("x.png")).toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "Send" }));
      expect(state.send).toHaveBeenCalledWith(draft, [
        expect.objectContaining({ path: "media_x", caption: "x.png" }),
      ]);
    } finally {
      usage.clearUsage();
      __resetBillingRequests();
      vi.unstubAllGlobals();
    }
  });

  // art-daddy/backlog#921: what the person typed and has not sent stays in the box until they send it or clear it. The
  // profile and Back, or the Assistant hidden and shown, make the box again as the Credits screen does, and paid plans
  // need not be open: the box starts from what it held.
  it("keeps what was typed and attached when the box is made again any other way, with paid plans not open", async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (uploadFiles as any).mockResolvedValue([{ id: "media_x", name: "x.png" }]);
    const box = () => screen.getByPlaceholderText(/Message the editor/);
    const typed = "  Put the title behind the lighthouse,\nthen fade out ";
    const first = render(<ChatView />);
    fireEvent.change(first.container.querySelector('input[type="file"]') as HTMLInputElement, {
      target: { files: [new File(["x"], "x.png", { type: "image/png" })] },
    });
    expect(await screen.findByText("x.png")).toBeInTheDocument();
    fireEvent.change(box(), { target: { value: typed } });
    first.unmount();

    render(<ChatView />);
    expect(box()).toHaveValue(typed);
    expect(screen.getByText("x.png")).toBeInTheDocument();
    expect(useComposer.getState().hasDraft, "the wake sees the draft again").toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(state.send).toHaveBeenCalledWith(typed, [
      expect.objectContaining({ path: "media_x", caption: "x.png" }),
    ]);
  });

  it("gives each project's box back its own draft, and keeps nothing once it is sent", () => {
    const box = () => screen.getByPlaceholderText(/Message the editor/);
    const first = render(<ChatView />);
    fireEvent.change(box(), { target: { value: "Trim the intro to five seconds" } });
    first.unmount();
    state.projectId = "p2";
    state.transcriptId = "chat-p2";
    const other = render(<ChatView />);
    expect(box(), "another project's box starts empty").toHaveValue("");
    fireEvent.change(box(), { target: { value: "Make the titles bigger" } });
    other.unmount();

    state.projectId = "p1";
    state.transcriptId = "chat-p1";
    const again = render(<ChatView />);
    expect(box(), "each project's box keeps its own").toHaveValue("Trim the intro to five seconds");
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(state.send).toHaveBeenCalledWith("Trim the intro to five seconds", []);
    expect(box()).toHaveValue("");
    again.unmount();
    const last = render(<ChatView />);
    expect(box(), "a sent message does not come back as a draft").toHaveValue("");
    state.projectId = "p2";
    state.transcriptId = "chat-p2";
    last.rerender(<ChatView />);
    expect(box(), "the other project's draft is still its own").toHaveValue(
      "Make the titles bigger",
    );
  });

  it("does not put the prompt from Home back over what was typed in its place when the box is made again", () => {
    setFirstPrompt("p1", "Make my reel");
    authState.status = "checking"; // not signed in yet: the prompt waits in the box
    const box = () => screen.getByPlaceholderText(/Message the editor/);
    const first = render(<ChatView />);
    expect(box()).toHaveValue("Make my reel");
    fireEvent.change(box(), { target: { value: "Make my reel, thirty seconds long" } });
    first.unmount();
    render(<ChatView />);
    expect(box()).toHaveValue("Make my reel, thirty seconds long");
    expect(state.send).not.toHaveBeenCalled();
  });

  it("puts a file that comes in after the box went into the box made again", async () => {
    let land!: (uploaded: { id: string; name: string }[]) => void;
    vi.mocked(uploadFiles).mockReturnValueOnce(
      new Promise((resolve) => {
        land = resolve;
      }) as never,
    );
    const first = render(<ChatView />);
    fireEvent.change(first.container.querySelector('input[type="file"]') as HTMLInputElement, {
      target: { files: [new File(["x"], "x.png", { type: "image/png" })] },
    });
    first.unmount();
    await act(async () => land([{ id: "media_x", name: "x.png" }]));
    render(<ChatView />);
    expect(screen.getByText("x.png")).toBeInTheDocument();
  });

  // The owner, 11 Dec 2026: the composer's undo and redo are dropped; the per-message Restore Checkpoint and Undo
  // restore stay. A chat saved with a turn the old composer Undo hid (no restore record) shows neither button, and the
  // hidden turn is still offered back by Undo restore.
  it("offers no Undo or Redo of its own; a turn the old Undo hid comes back through Undo restore", () => {
    state.session = {
      can_undo: true,
      can_redo: true,
      cost_usd: 0,
      input_tokens: 0,
      output_tokens: 0,
      reasoning_tokens: 0,
      approval_mode: "default",
      finished: true,
      pending: false,
    };
    state.turns = [
      { id: "t1", userText: "hi", attachments: [], parts: [], status: "done", checkpoint: true },
      {
        id: "t2",
        userText: "make the intro shorter",
        attachments: [],
        parts: [],
        status: "done",
        checkpoint: true,
        undone: true,
      },
    ];
    state.restored = null;
    render(<ChatView />);
    expect(screen.queryByRole("button", { name: /^(Undo|Redo)$/ })).toBeNull();
    expect(screen.queryByText(/^[↶↷]$/)).toBeNull();
    expect(screen.queryByText("make the intro shorter")).toBeNull();
    const bar = screen.getByRole("button", { name: "Undo restore" }).closest("[role=status]");
    expect(bar).toHaveTextContent("Went back to before “make the intro shorter”");
    fireEvent.click(screen.getByRole("button", { name: "Undo restore" }));
    expect(state.undoRestore).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: /Restore Checkpoint/ }));
    expect(state.restoreTo).toHaveBeenCalledWith("t1");
    expect(state.undo).not.toHaveBeenCalled();
    expect(state.redo).not.toHaveBeenCalled();
  });

  it("does not send blank text", () => {
    render(<ChatView />);
    fireEvent.keyDown(screen.getByPlaceholderText(/Message the editor/), { key: "Enter" });
    expect(state.send).not.toHaveBeenCalled();
  });

  it("restores a checkpoint", () => {
    state.turns = [
      { id: "t1", userText: "hi", attachments: [], parts: [], status: "done", checkpoint: true },
    ];
    render(<ChatView />);
    fireEvent.click(screen.getByRole("button", { name: /Restore Checkpoint/ }));
    expect(state.restoreTo).toHaveBeenCalledWith("t1");
  });

  it("rates a done turn", () => {
    state.turns = [{ id: "t1", userText: "hi", attachments: [], parts: [], status: "done" }];
    render(<ChatView />);
    fireEvent.click(screen.getByRole("button", { name: "Good response" }));
    expect(state.sendFeedback).toHaveBeenCalledWith("up", { requestId: undefined });
  });

  it("says when a reply was cut short, instead of showing it as finished", () => {
    state.turns = [
      {
        id: "t1",
        userText: "hi",
        attachments: [],
        parts: [{ kind: "tool_call", call_id: "c1", name: "get_timeline", args: {} }],
        status: "interrupted",
      },
    ];
    render(<ChatView />);
    expect(screen.getByText(/This reply was cut short/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Good response" })).not.toBeInTheDocument();
  });

  it("reporting an errored turn asks for a note first, then sends it", async () => {
    state.turns = [{ id: "t1", userText: "hi", attachments: [], parts: [], status: "error" }];
    render(<ChatView />);
    fireEvent.click(screen.getByRole("button", { name: /Report this problem/ }));
    // Opening the dialog must NOT send anything yet.
    expect(state.sendFeedback).not.toHaveBeenCalled();

    const box = screen.getByRole("textbox", { name: /What went wrong/i });
    const sendBtn = screen.getByRole("button", { name: /Send report/ });
    // Empty (and whitespace-only) notes cannot be sent.
    expect(sendBtn).toBeDisabled();
    fireEvent.change(box, { target: { value: "   " } });
    expect(sendBtn).toBeDisabled();

    fireEvent.change(box, { target: { value: "  export made no sound  " } });
    expect(sendBtn).not.toBeDisabled();
    fireEvent.click(sendBtn);
    await waitFor(() =>
      expect(state.sendFeedback).toHaveBeenCalledWith("report", {
        note: "export made no sound",
      }),
    );
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("keeps the report dialog and the typed note open when the upload fails", async () => {
    state.sendFeedback = vi.fn(async () => false);
    state.turns = [{ id: "t1", userText: "hi", attachments: [], parts: [], status: "error" }];
    render(<ChatView />);
    fireEvent.click(screen.getByRole("button", { name: /Report this problem/ }));
    const box = screen.getByRole("textbox", { name: /What went wrong/i });
    fireEvent.change(box, { target: { value: "it broke" } });
    fireEvent.click(screen.getByRole("button", { name: /Send report/ }));
    await waitFor(() => expect(screen.getByRole("alert")).toBeInTheDocument());
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    expect((box as HTMLTextAreaElement).value).toBe("it broke"); // not lost
  });

  it("cancelling the report dialog sends nothing", () => {
    state.turns = [{ id: "t1", userText: "hi", attachments: [], parts: [], status: "error" }];
    render(<ChatView />);
    fireEvent.click(screen.getByRole("button", { name: /Report this problem/ }));
    fireEvent.change(screen.getByRole("textbox", { name: /What went wrong/i }), {
      target: { value: "never mind" },
    });
    fireEvent.click(screen.getByRole("button", { name: /Cancel/ }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(state.sendFeedback).not.toHaveBeenCalled();
  });

  it("rolls back the rating when feedback upload fails", async () => {
    state.sendFeedback = vi.fn(async () => false);
    state.turns = [{ id: "t1", userText: "hi", attachments: [], parts: [], status: "done" }];
    render(<ChatView />);
    const up = screen.getByRole("button", { name: "Good response" });
    fireEvent.click(up);
    expect(up).toBeDisabled();
    await waitFor(() => expect(up).not.toBeDisabled());
  });

  it("continues a long run", () => {
    state.canContinue = true;
    render(<ChatView />);
    fireEvent.click(screen.getByRole("button", { name: /Continue/ }));
    expect(state.continueRun).toHaveBeenCalled();
  });

  it("renders pending mentions and removes one", () => {
    state.pendingMentions = [{ kind: "playhead", frame: 10, timecode: "00:00:00:10" }];
    render(<ChatView />);
    fireEvent.click(screen.getByRole("button", { name: "remove mention" }));
    expect(state.removeMention).toHaveBeenCalled();
  });

  it("changes the model from the box's model menu and the effort from its Effort · Window panel", () => {
    render(<ChatView />);
    fireEvent.click(screen.getByRole("button", { name: "Model: GPT-6 Luna" }));
    fireEvent.click(screen.getByRole("menuitemradio", { name: "GPT-6.1 Sol" }));
    expect(state.setControls).toHaveBeenCalledWith({ model: "gpt-6.1-sol" });
    fireEvent.click(
      screen.getByRole("button", { name: /^Effort and context size: Medium · 272K$/ }),
    );
    const efforts = screen.getByRole("radiogroup", { name: "Effort" });
    fireEvent.click(within(efforts).getByRole("radio", { name: "Low" }));
    expect(state.setControls).toHaveBeenCalledWith({ effort: "low" });
  });

  it("offers the two served models by name, Luna first", () => {
    render(<ChatView />);
    fireEvent.click(screen.getByRole("button", { name: /^Model:/ }));
    const models = within(screen.getByRole("menu", { name: "Model" }))
      .getAllByRole("menuitemradio")
      .map((item) => item.textContent?.replace("✓", ""));
    expect(models).toEqual(["GPT-6 Luna", "GPT-6.1 Sol"]);
  });

  // gpt-6.1-sol 400s on effort "none"; Luna accepts it. Both directions, or a filter that hid
  // "none" everywhere would pass.
  it("never offers Sol an effort it rejects, and Luna keeps it", () => {
    const efforts = () => {
      fireEvent.click(screen.getByRole("button", { name: /^Effort and context size:/ }));
      return within(screen.getByRole("radiogroup", { name: "Effort" }))
        .getAllByRole("radio")
        .map((r) => r.textContent);
    };
    state.model = "gpt-6.1-sol";
    const { unmount } = render(<ChatView />);
    expect(efforts()).not.toContain("None");
    unmount();
    state.model = "gpt-6-luna";
    render(<ChatView />);
    expect(efforts()).toContain("None");
  });

  it("switching to Sol at effort none lands on low instead of a value Sol rejects", () => {
    state.effort = "none";
    render(<ChatView />);
    fireEvent.click(screen.getByRole("button", { name: /^Model:/ }));
    fireEvent.click(screen.getByRole("menuitemradio", { name: "GPT-6.1 Sol" }));
    expect(state.setControls).toHaveBeenCalledWith({ model: "gpt-6.1-sol", effort: "low" });
  });

  it("removes a pending attachment chip", async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (uploadFiles as any).mockResolvedValue([
      {
        path: "/p/library/x.png",
        name: "x.png",
        rel: "library/x.png",
      },
    ]);
    const { container } = render(<ChatView />);
    const input = container.querySelector('input[type="file"]') as HTMLInputElement;
    fireEvent.change(input, {
      target: { files: [new File(["x"], "x.png", { type: "image/png" })] },
    });
    expect(await screen.findByText("x.png")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "remove attachment" }));
    expect(screen.queryByText("x.png")).not.toBeInTheDocument();
  });

  // The reported bug: pick a file, nothing appears, nothing is said. The attach button reads as
  // dead. Importing through uploadFiles is what makes the failure reportable at all.
  it("does not leave the composer stuck when an import fails", async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (uploadFiles as any).mockResolvedValue([]); // every file failed; the boundary reported it
    const { container } = render(<ChatView />);
    const input = container.querySelector('input[type="file"]') as HTMLInputElement;
    fireEvent.change(input, {
      target: { files: [new File(["x"], "bad.png", { type: "image/png" })] },
    });

    // No phantom chip for media that never landed...
    await waitFor(() => expect(screen.queryByText("bad.png")).not.toBeInTheDocument());
    // ...and the button is usable again rather than stuck on its uploading spinner.
    await waitFor(() => expect(screen.getByTitle("Attach")).not.toBeDisabled());
  });

  it("survives an import that rejects outright", async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (uploadFiles as any).mockRejectedValue(new Error("disk full"));
    const { container } = render(<ChatView />);
    const input = container.querySelector('input[type="file"]') as HTMLInputElement;
    fireEvent.change(input, {
      target: { files: [new File(["x"], "bad.png", { type: "image/png" })] },
    });
    // The composer must not be left permanently disabled by a throw.
    await waitFor(() => expect(screen.getByTitle("Attach")).not.toBeDisabled());
  });

  describe("starter prompts", () => {
    const composer = (): HTMLTextAreaElement =>
      screen.getByPlaceholderText("Message the editor…") as HTMLTextAreaElement;

    it("fills the composer with the prompt's text, not its label", () => {
      render(<ChatView />);
      const p = STARTER_PROMPTS[0];
      fireEvent.click(screen.getByText(p.label));
      expect(composer().value).toBe(p.text);
    });

    it("does NOT send — several of these spend money, so the user gets to read it first", () => {
      render(<ChatView />);
      fireEvent.click(screen.getByText(STARTER_PROMPTS[0].label));
      expect(state.send).not.toHaveBeenCalled();
    });

    it("disappears once the conversation has started", () => {
      state.turns = [{ id: "t1", userText: "hi", attachments: [], parts: [], status: "done" }];
      render(<ChatView />);
      expect(screen.queryByText(STARTER_PROMPTS[0].label)).toBeNull();
    });

    it("is offered for every prompt, not just the first", () => {
      render(<ChatView />);
      for (const p of STARTER_PROMPTS) expect(screen.getByText(p.label)).toBeInTheDocument();
    });
  });
});

// The composer had no drop target of ANY kind, so a file dragged onto chat did nothing on either
// platform. And on desktop the page must not claim the drag: WKWebView then hands it macOS's
// QuickLook preview instead of handing Tauri the file, which is how a dropped video arrived as a
// .jpeg still.
describe("ChatView drop", () => {
  const zone = (c: HTMLElement) => c.querySelector('[data-artdaddy-drop="chat"]') as HTMLElement;
  const osDrop = (detail: { paths: string[]; target: string }) =>
    window.dispatchEvent(
      new CustomEvent("artdaddy:os-drop", { detail: { ...detail, element: null, x: 0, y: 0 } }),
    );

  it("has a drop zone on the composer at all", () => {
    const { container } = render(<ChatView />);
    expect(zone(container)).toBeTruthy();
  });

  it("attaches a file dropped on the composer on web", async () => {
    platformName = "web";
    vi.mocked(uploadFiles).mockResolvedValue([
      { path: "/p/library/a.mp4", name: "a.mp4", rel: "library/a.mp4", id: "media_a" },
    ]);
    const { container } = render(<ChatView />);
    fireEvent.drop(zone(container), {
      dataTransfer: { files: [new File(["x"], "a.mp4", { type: "video/mp4" })], types: ["Files"] },
    });
    expect(await screen.findByText("a.mp4")).toBeInTheDocument();
  });

  it("ignores an HTML5 file drop on desktop, where Tauri owns it", async () => {
    platformName = "tauri";
    const { container } = render(<ChatView />);
    fireEvent.drop(zone(container), {
      dataTransfer: { files: [new File(["x"], "a.mp4", { type: "video/mp4" })], types: ["Files"] },
    });
    await waitFor(() => expect(uploadFiles).not.toHaveBeenCalled());
  });

  it("attaches the PATHS Tauri delivers, linked in place", async () => {
    platformName = "tauri";
    // Linked where it is: the library keeps its path on disk (lib/upload.ts importFileByReference).
    vi.mocked(importPaths).mockResolvedValue([
      {
        path: "/Users/user/clip.mov",
        name: "clip.mov",
        rel: "/Users/user/clip.mov",
        id: "media_c0c0c0c0c0c0",
      },
    ]);
    render(<ChatView />);
    osDrop({ paths: ["/Users/user/clip.mov"], target: "chat" });
    expect(await screen.findByText("clip.mov")).toBeInTheDocument();
    expect(importPaths).toHaveBeenCalledWith("p1", ["/Users/user/clip.mov"]);
    // The message carries the file's library ref and its own name, never where it is (art-daddy/backlog#80).
    fireEvent.change(screen.getByPlaceholderText(/Message the editor/), {
      target: { value: "add it" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(state.send).toHaveBeenCalledWith("add it", [
      { path: "media_c0c0c0c0c0c0", kind: "video", caption: "clip.mov" },
    ]);
  });

  it("leaves a drop aimed at another zone alone", async () => {
    platformName = "tauri";
    render(<ChatView />);
    osDrop({ paths: ["/Users/me/clip.mov"], target: "library" });
    await waitFor(() => expect(importPaths).not.toHaveBeenCalled());
  });

  it("ignores a dropped path that is neither media nor a document, and says it turned it away", async () => {
    platformName = "tauri";
    render(<ChatView />);
    osDrop({ paths: ["/Volumes/Shoot/notes.zip"], target: "chat" });
    await waitFor(() => expect(importPaths).not.toHaveBeenCalled());
    // Not a dead window: one word, and the path handed only to recordImport, which sends nothing of it in this build and,
    // once the build tells them, only the file's own name and type (editorEvents.importNames.test.ts).
    expect(recordImport).toHaveBeenCalledTimes(1);
    expect(vi.mocked(recordImport).mock.calls[0]).toEqual([
      {
        ok: false,
        reason: "unsupported_type",
        media: "unknown",
        via: "reference",
        name: "/Volumes/Shoot/notes.zip",
      },
      "p1",
    ]);
  });

  // Documents (the scrum master, 11 Dec 2026): a PDF dragged from Explorer attaches. Reading it is the read_file
  // change's (store/documentReader.ts); what the agent is sent is the reader's reference, never the file's path
  // (art-daddy/backlog#80). The view provides read_file's own reader when it mounts; a test that holds the message
  // box's side of the seam on its own puts its reader in place after that (the newest reader wins).
  describe("documents", () => {
    const REF = { path: "doc_0123456789ab", kind: "document", caption: "notes.pdf" };
    const reading = () => screen.queryByRole("status", { name: /^Reading / });

    beforeEach(() => {
      platformName = "tauri";
      useProjectNotice.getState().clear();
    });

    it("hands a dropped document to the reader and sends the reference it gives back, never the file's path", async () => {
      const attach = vi.fn(async () => ({ ok: true as const, attachment: { ...REF } }));
      render(<ChatView />);
      provideDocumentReader({ extensions: ["pdf", "docx"], attach });
      osDrop({ paths: ["/Volumes/Shoot/notes.pdf", "/Volumes/Shoot/clip.mov"], target: "chat" });

      await waitFor(() => expect(screen.getByText("notes.pdf")).toBeInTheDocument());
      await waitFor(() => expect(reading()).toBeNull());
      expect(attach).toHaveBeenCalledWith("/Volumes/Shoot/notes.pdf", { projectId: "p1" });
      // The media beside it goes into the library as before; the document is neither imported nor turned away.
      expect(importPaths).toHaveBeenCalledWith("p1", ["/Volumes/Shoot/clip.mov"]);
      expect(recordImport).not.toHaveBeenCalled();

      fireEvent.change(screen.getByPlaceholderText(/Message the editor/), {
        target: { value: "summarise it" },
      });
      fireEvent.click(screen.getByRole("button", { name: "Send" }));
      expect(state.send).toHaveBeenCalledWith("summarise it", [REF]);
      expect(JSON.stringify(state.send.mock.calls)).not.toContain("/Volumes/Shoot");
    });

    it("says why the reader could not attach a document, and leaves no chip for it", async () => {
      render(<ChatView />);
      provideDocumentReader({
        extensions: ["pdf"],
        attach: async () => ({
          ok: false as const,
          reason: "notes.pdf is locked with a password.",
        }),
      });
      osDrop({ paths: ["/Volumes/Shoot/notes.pdf"], target: "chat" });

      await waitFor(() =>
        expect(useProjectNotice.getState().message).toBe("notes.pdf is locked with a password."),
      );
      await waitFor(() => expect(reading()).toBeNull());
      expect(screen.queryByText("notes.pdf")).toBeNull();
      expect(recordImport).not.toHaveBeenCalled();
    });

    it("shows a document on its chip while it is read, and sends nothing before it is attached", async () => {
      let finish: (v: { ok: true; attachment: typeof REF }) => void = () => {};
      render(<ChatView />);
      provideDocumentReader({
        extensions: ["pdf"],
        attach: () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      });
      osDrop({ paths: ["/Volumes/Shoot/notes.pdf"], target: "chat" });
      expect(await screen.findByRole("status", { name: "Reading notes.pdf" })).toBeInTheDocument();
      const box = screen.getByPlaceholderText(/Message the editor/);
      fireEvent.change(box, { target: { value: "summarise it" } });
      expect(screen.getByRole("button", { name: "Send" })).toBeDisabled();
      fireEvent.keyDown(box, { key: "Enter", shiftKey: false });
      expect(state.send).not.toHaveBeenCalled();

      await act(async () => finish({ ok: true, attachment: { ...REF } }));
      await waitFor(() => expect(screen.getByRole("button", { name: "Send" })).toBeEnabled());
      fireEvent.click(screen.getByRole("button", { name: "Send" }));
      expect(state.send).toHaveBeenCalledWith("summarise it", [REF]);
    });

    it("hands what the paperclip picked to its door: a document to the reader, media to the library", async () => {
      const attach = vi.fn(async () => ({
        ok: true as const,
        attachment: { ...REF, caption: "brief.pdf" },
      }));
      attachDialog.pickAttachPaths.mockResolvedValue(["C:\\clips\\a.mp4", "C:\\docs\\brief.pdf"]);
      vi.mocked(importPaths).mockResolvedValue([
        { path: "C:\\clips\\a.mp4", name: "a.mp4", rel: "library/a.mp4", id: "media_a" },
      ]);
      render(<ChatView />);
      provideDocumentReader({ extensions: ["pdf"], attach });
      fireEvent.click(screen.getByTitle("Attach"));

      await waitFor(() => expect(screen.getByText("brief.pdf")).toBeInTheDocument());
      expect(screen.getByText("a.mp4")).toBeInTheDocument();
      expect(importPaths).toHaveBeenCalledWith("p1", ["C:\\clips\\a.mp4"]);
      expect(attach).toHaveBeenCalledWith("C:\\docs\\brief.pdf", { projectId: "p1" });
    });

    it("gives a project left while a document was read none of it", async () => {
      let finish: (v: { ok: true; attachment: typeof REF }) => void = () => {};
      const view = render(<ChatView />);
      provideDocumentReader({
        extensions: ["pdf"],
        attach: () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      });
      osDrop({ paths: ["/Volumes/Shoot/notes.pdf"], target: "chat" });
      expect(await screen.findByRole("status", { name: "Reading notes.pdf" })).toBeInTheDocument();
      state.projectId = "p2";
      view.rerender(<ChatView />);
      await act(async () => finish({ ok: true, attachment: { ...REF } }));
      await waitFor(() => expect(reading()).toBeNull());
      expect(screen.queryByText("notes.pdf")).toBeNull();
    });

    // The whole path, with no reader of the test's own: the view's reader (agent/documents.ts) attaches a PDF dropped on
    // the chat, the agent is told to read it with read_file by its reference, and read_file reads that reference.
    // The PDF reader is the one the test holds (see pdfReader above): the drop, the read and what the person sees
    // come in the order the test gives them, however long a real parse would take on a busy machine.
    it("offers a PDF dropped on the chat to read_file, by a reference read_file reads", async () => {
      __resetDocuments();
      const disk = new ProjectDisk();
      const pdfBytes = makePdf({
        pages: Array.from({ length: 12 }, (_, i) => [`Scene ${i + 1}: the line of page ${i + 1}.`]),
      });
      disk.put("/Volumes/Shoot/notes.pdf", pdfBytes);
      const store = new ProjectStoreAccess("/Volumes/Projects/p1", disk);
      useEditor.setState({ projectId: "p1", store });
      pdfReader.reads.length = 0;
      let release: () => void = () => {};
      pdfReader.gate = new Promise<void>((resolve) => (release = resolve));
      const opened = new Promise<Uint8Array>((resolve) => (pdfReader.opened = resolve));
      const answered = new Promise<void>((resolve) => (pdfReader.returned = resolve));
      render(<ChatView />);
      osDrop({ paths: ["/Volumes/Shoot/notes.pdf"], target: "chat" });

      // The reader has the dropped file and is not done: the person sees it being read, and nothing is attached.
      let bytesOpened: Uint8Array | undefined;
      await act(async () => {
        bytesOpened = await opened;
      });
      expect(bytesOpened).toEqual(pdfBytes);
      expect(reading()).not.toBeNull();

      // The read settles: only now does the status line go and the document stand attached.
      await act(async () => {
        release();
        await answered;
      });
      await waitFor(() => expect(reading()).toBeNull());
      expect(screen.getByText("notes.pdf")).toBeInTheDocument();
      expect(importPaths).not.toHaveBeenCalled();
      expect(recordImport).not.toHaveBeenCalled();
      fireEvent.change(screen.getByPlaceholderText(/Message the editor/), {
        target: { value: "what does page 11 say?" },
      });
      fireEvent.click(screen.getByRole("button", { name: "Send" }));
      expect(state.send).toHaveBeenCalledTimes(1);
      const sent = state.send.mock.calls[0][1] as Attachment[];
      expect(sent).toEqual([
        {
          path: expect.stringMatching(/^doc_[0-9a-f]{12}$/),
          kind: "document",
          caption: "notes.pdf",
        },
      ]);

      const told = composeModelText("what does page 11 say?", sent, []);
      expect(told).toContain(`read_file with path="${sent[0].path}"`);
      expect(told).toContain("PDF, 12 pages");
      expect(told).not.toContain("/Volumes/Shoot");

      const reply = (await readFileTool(
        { path: sent[0].path, pages: "11" },
        {
          ...agentToolContext({
            store,
            runner: { run: async () => ({ code: 0, stdout: "", stderr: "" }) },
          }),
          surface: "app",
        },
      )) as Record<string, unknown>;
      expect(reply).toMatchObject({ ok: true, source: "attachment", kind: "pdf" });
      // read_file turned the reference back into the dropped file, and asked its reader for page 11 of it.
      expect(pdfReader.reads).toHaveLength(1);
      expect(pdfReader.reads[0].bytes).toEqual(pdfBytes);
      expect(pdfReader.reads[0].pages).toBe("11");
      expect(String(reply.content)).toContain("the line of page 11");
      __resetDocuments();
    });
  });

  it("attaches what the clipboard actually carried, by the shared reader", async () => {
    const pasted = new File(["x"], "clip.mov", { type: "video/quicktime" });
    vi.mocked(filesFromItems).mockReturnValue([pasted]);
    vi.mocked(uploadFiles).mockResolvedValue([
      {
        path: "/p/library/media_7e7e7e7e7e7e.mov",
        name: "clip.mov",
        rel: "library/media_7e7e7e7e7e7e.mov",
        id: "media_7e7e7e7e7e7e",
      },
    ]);
    render(<ChatView />);
    fireEvent.paste(screen.getByPlaceholderText(/Message the editor/), {
      clipboardData: { items: [] },
    });
    expect(await screen.findByText("clip.mov")).toBeInTheDocument();
    expect(uploadFiles).toHaveBeenCalledWith("p1", [pasted]);
    // A pasted file is copied in, and named by its library ref like any other (art-daddy/backlog#80).
    fireEvent.change(screen.getByPlaceholderText(/Message the editor/), {
      target: { value: "add it" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(state.send).toHaveBeenCalledWith("add it", [
      { path: "media_7e7e7e7e7e7e", kind: "video", caption: "clip.mov" },
    ]);
  });
});

describe("sign-in routing", () => {
  it("opens the desktop-auth flow when AI is locked", () => {
    authState.status = "locked";
    render(<ChatView />);
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    expect(startDesktopSignIn).toHaveBeenCalledOnce();
  });
});

// T-30. Footage chosen on the start screen cannot be imported there (an import needs the open project), so the
// chat brings it in once the project is open and sends the first message only after it has landed, carrying it.
// The rule: the first message never goes to the agent without the footage the person chose.
describe("ChatView first prompt with start-screen footage", () => {
  const footage = [
    { name: "a.mp4", path: "C:/v/a.mp4" },
    { name: "b.mov", path: "C:/v/b.mov" },
  ];
  // Linked where they are (lib/upload.ts importFootage, through importFileByReference): the library keeps each one's path.
  const pool = [
    { path: "C:/v/a.mp4", name: "a.mp4", rel: "C:/v/a.mp4", id: "media_aaaaaaaaaaaa" },
    { path: "C:/v/b.mov", name: "b.mov", rel: "C:/v/b.mov", id: "media_bbbbbbbbbbbb" },
    { path: "C:/v/c.mp3", name: "c.mp3", rel: "C:/v/c.mp3", id: "media_cccccccccccc" },
  ];
  const kinds: Record<string, string> = { "a.mp4": "video", "b.mov": "video", "c.mp3": "audio" };
  // Each by its library ref and its own name, never where it is (art-daddy/backlog#80).
  const attachedFor = (landed: typeof pool) =>
    landed.map((u) => ({ path: u.id, kind: kinds[u.name], caption: u.name }));
  const openProject = (id = "p1") =>
    act(() => {
      useEditor.setState({ projectId: id, store: {} as never });
    });
  // Long enough for every promise and effect in flight to run, for the checks that something did NOT happen.
  const settle = () =>
    act(async () => {
      await new Promise((r) => setTimeout(r, 25));
    });
  const composer = () => screen.getByPlaceholderText(/Message the editor/);

  it("imports first, then sends the prompt with what landed attached, once", async () => {
    const order: string[] = [];
    vi.mocked(importFootage).mockImplementation(async () => {
      order.push("import");
      return pool.slice(0, 2);
    });
    state.send.mockImplementation(() => {
      order.push("send");
    });
    setFirstPrompt("p1", "Make my reel", footage);
    openProject();
    const view = render(<ChatView />);
    await waitFor(() =>
      expect(state.send).toHaveBeenCalledWith("Make my reel", attachedFor(pool.slice(0, 2))),
    );
    expect(order).toEqual(["import", "send"]);
    expect(importFootage).toHaveBeenCalledWith("p1", footage);
    expect(composer()).toHaveValue("");
    // a second mount inherits nothing: no second import, no second message
    view.unmount();
    render(<ChatView />);
    await settle();
    expect(importFootage).toHaveBeenCalledTimes(1);
    expect(state.send).toHaveBeenCalledTimes(1);
    expect(peekFirstFootage("p1")).toEqual([]);
    expect(peekFirstPrompt("p1")).toBeNull();
  });

  it("does not send while the footage is still coming in; the text waits in the composer", async () => {
    let finish!: (u: typeof pool) => void;
    vi.mocked(importFootage).mockReturnValue(new Promise((r) => (finish = r)));
    setFirstPrompt("p1", "Make my reel", footage);
    openProject();
    render(<ChatView />);
    await waitFor(() => expect(importFootage).toHaveBeenCalled());
    await settle();
    expect(state.send).not.toHaveBeenCalled();
    expect(composer()).toHaveValue("Make my reel");
    await act(async () => finish(pool.slice(0, 2)));
    await waitFor(() =>
      expect(state.send).toHaveBeenCalledWith("Make my reel", attachedFor(pool.slice(0, 2))),
    );
  });

  it("does not import into a project that is not open, and does not send without the footage meanwhile", async () => {
    setFirstPrompt("p1", "Make my reel", footage);
    render(<ChatView />);
    await settle();
    expect(importFootage).not.toHaveBeenCalled();
    expect(state.send).not.toHaveBeenCalled();
    openProject("p2"); // another project's editor is open: still not this one
    await settle();
    expect(importFootage).not.toHaveBeenCalled();
    vi.mocked(importFootage).mockResolvedValue(pool.slice(0, 2));
    openProject("p1");
    await waitFor(() =>
      expect(state.send).toHaveBeenCalledWith("Make my reel", attachedFor(pool.slice(0, 2))),
    );
  });

  it("imports as soon as the project is open, and sends once they are signed in", async () => {
    vi.mocked(importFootage).mockResolvedValue(pool.slice(0, 2));
    authState.status = "checking";
    setFirstPrompt("p1", "Make my reel", footage);
    openProject();
    const view = render(<ChatView />);
    expect(await screen.findByText("a.mp4")).toBeInTheDocument();
    await settle();
    expect(state.send).not.toHaveBeenCalled();
    authState.status = "unlocked";
    view.rerender(<ChatView />);
    await waitFor(() =>
      expect(state.send).toHaveBeenCalledWith("Make my reel", attachedFor(pool.slice(0, 2))),
    );
    expect(importFootage).toHaveBeenCalledTimes(1);
  });

  it.each([
    [
      "none of it came in (the importer already said why)",
      () => vi.mocked(importFootage).mockResolvedValue([]),
    ],
    [
      "the import itself failed",
      () => vi.mocked(importFootage).mockRejectedValue(new Error("boom")),
    ],
  ])("holds the message back and keeps their text when %s", async (_name, arrange) => {
    arrange();
    setFirstPrompt("p1", "Make my reel", footage);
    openProject();
    render(<ChatView />);
    await waitFor(() => expect(importFootage).toHaveBeenCalled());
    await settle();
    expect(state.send).not.toHaveBeenCalled();
    expect(composer()).toHaveValue("Make my reel");
    expect(peekFirstPrompt("p1")).toBeNull(); // not sent later, behind their back, either
    // and what they send themselves is theirs to send
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(state.send).toHaveBeenCalledWith("Make my reel", []);
  });

  it("imports once however often the effects replay", async () => {
    vi.mocked(importFootage).mockResolvedValue(pool.slice(0, 2));
    setFirstPrompt("p1", "Make my reel", footage);
    openProject();
    render(
      <StrictMode>
        <ChatView />
      </StrictMode>,
    );
    await waitFor(() => expect(state.send).toHaveBeenCalled());
    await settle();
    expect(importFootage).toHaveBeenCalledTimes(1);
    expect(state.send).toHaveBeenCalledTimes(1);
  });

  it("leaving the project mid-import attaches nothing elsewhere, and never sends on a later return", async () => {
    let finish!: (u: typeof pool) => void;
    vi.mocked(importFootage).mockReturnValue(new Promise((r) => (finish = r)));
    setFirstPrompt("p1", "Make my reel", footage);
    openProject();
    const view = render(<ChatView />);
    await waitFor(() => expect(importFootage).toHaveBeenCalled());
    state.projectId = "p2";
    state.transcriptId = "chat-p2";
    view.rerender(<ChatView />);
    await act(async () => finish(pool.slice(0, 2)));
    await settle();
    expect(screen.queryByText("a.mp4")).not.toBeInTheDocument();
    state.projectId = "p1";
    state.transcriptId = "chat-p1";
    view.rerender(<ChatView />);
    await settle();
    expect(state.send).not.toHaveBeenCalled();
  });

  it("goes with the first message only: the composer is empty after, and the next message is theirs", async () => {
    vi.mocked(importFootage).mockResolvedValue(pool.slice(0, 1));
    setFirstPrompt("p1", "Make my reel", footage);
    openProject();
    render(<ChatView />);
    await waitFor(() => expect(state.send).toHaveBeenCalledTimes(1));
    expect(screen.queryByText("a.mp4")).not.toBeInTheDocument();
    fireEvent.change(composer(), { target: { value: "and a title" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(state.send).toHaveBeenLastCalledWith("and a title", []);
  });

  // Whatever lands, the first message carries exactly that and nothing more, and a landing of nothing means no
  // message. (Subsets keep the order the importer returned them in.)
  it("property: the message carries exactly what landed; an empty landing sends nothing", async () => {
    await fc.assert(
      fc.asyncProperty(fc.subarray(pool), fc.boolean(), async (landed, throws) => {
        Object.assign(state, baseState());
        vi.mocked(importFootage).mockReset();
        if (throws) vi.mocked(importFootage).mockRejectedValue(new Error("boom"));
        else vi.mocked(importFootage).mockResolvedValue(landed);
        setFirstPrompt("p1", "Make my reel", footage);
        openProject();
        const view = render(<ChatView />);
        try {
          await waitFor(() => expect(importFootage).toHaveBeenCalled());
          await settle();
          if (throws || landed.length === 0) {
            expect(state.send).not.toHaveBeenCalled();
            expect(composer()).toHaveValue("Make my reel");
            return;
          }
          expect(state.send).toHaveBeenCalledTimes(1);
          expect(state.send).toHaveBeenCalledWith("Make my reel", attachedFor(landed));
        } finally {
          view.unmount();
          useEditor.setState({ projectId: null, store: null });
        }
      }),
      { numRuns: 25 },
    );
  });
});

// The question an export asks must reach a person who is in the chat: a long export started by their
// assistant waits for an answer, and the dialog alone can sit behind another window. The dialog is modal,
// so the chat carries the question once the person puts the dialog away ("Answer in chat").
describe("ChatView: the export card", () => {
  it("carries the question an export of this project asks once the dialog is put away, and answering it there answers it", async () => {
    const { askQuestion, mountQuestionHost, setQuestionHidden, __resetExportQuestions } =
      await import("../store/exportQuestionHost");
    const { useExportQuestions } = await import("../store/exportQuestionHost");
    const { planQuestions } = await import("../timeline/exportQuestions");
    __resetExportQuestions();
    const unmount = mountQuestionHost();
    try {
      act(() => {
        useEditor.setState({ projectId: "p1", store: { projectDir: "/proj" } as never });
      });
      render(<ChatView />);
      const [question] = planQuestions({
        via: "chat",
        count: 1,
        reasons: new Set(["disk_shortage"]),
        spaceNeededBytes: 3.4e9,
        destinationFreeBytes: 1.2e9,
        scratchFreeBytes: 90e9,
        destinationShort: true,
        scratchShort: false,
        drive: null,
        movable: false,
        seconds: null,
        secondsGuessed: false,
        executionLimitSeconds: null,
      });
      let outcome!: ReturnType<typeof askQuestion>;
      act(() => {
        outcome = askQuestion(question, { projectDir: "/proj" });
      });
      // The chat is open, so the dialog may be put away: until then the dialog is the one asking.
      await waitFor(() => expect(useExportQuestions.getState().open?.canHide).toBe(true));
      expect(screen.queryByRole("group", { name: "export question" })).toBeNull();
      act(() => void setQuestionHidden(useExportQuestions.getState().open!.id, true));
      const box = await screen.findByRole("group", { name: "export question" });
      expect(within(box).getByText("Not enough space for the exported file")).toBeVisible();
      // It sits with the message box, above it.
      expect(
        box.compareDocumentPosition(screen.getByPlaceholderText(/Message the editor/)) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
      fireEvent.click(within(box).getByRole("button", { name: "Cancel" }));
      expect(await outcome).toMatchObject({ answer: "cancel", by: "card" });
      expect(screen.queryByRole("group", { name: "export question" })).toBeNull();
    } finally {
      unmount();
      __resetExportQuestions();
    }
  });
});

// ── Chats of a project: New chat, Chat history, going back over outside changes, Undo restore ──────
describe("ChatView: chats of a project", () => {
  const turn = (id: string, text: string, extra: Record<string, unknown> = {}) => ({
    id,
    userText: text,
    attachments: [],
    parts: [{ kind: "text", text: `answer to ${text}` }],
    status: "done",
    undone: false,
    checkpoint: null,
    timelineAfter: null,
    ...extra,
  });
  const assistant = () => within(screen.getByRole("region", { name: "Assistant" }));
  const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
  const HOUR = 3_600_000;

  describe("New chat", () => {
    it("is a + button in the Assistant header, and says what it does", () => {
      state.turns = [turn("t1", "hello")];
      render(<ChatView />);
      const button = assistant().getByRole("button", { name: "New chat" });
      expect(button).toBeEnabled();
      expect(button).toHaveAttribute("title", "New chat");
      // It is in the header, with the other panel controls, not in the message area.
      expect(button.closest("header")).not.toBeNull();
    });

    it("starts a new chat when pressed, and leaves what was typed where it is", () => {
      state.turns = [turn("t1", "hello")];
      render(<ChatView />);
      const composer = screen.getByPlaceholderText(/Message the editor/);
      fireEvent.change(composer, { target: { value: "half a thought" } });
      fireEvent.click(assistant().getByRole("button", { name: "New chat" }));
      expect(state.newChat).toHaveBeenCalledTimes(1);
      expect(composer).toHaveValue("half a thought");
    });

    it("has nothing to do in a chat that is already empty", () => {
      state.turns = [];
      render(<ChatView />);
      expect(assistant().getByRole("button", { name: "New chat" })).toBeDisabled();
    });

    it("has nothing to do without a project", () => {
      state.turns = [turn("t1", "hello")];
      state.projectId = null;
      render(<ChatView />);
      expect(assistant().getByRole("button", { name: "New chat" })).toBeDisabled();
      expect(assistant().getByRole("button", { name: "Chat history" })).toBeDisabled();
    });

    it.each([
      ["while the assistant is working", { streaming: true }],
      [
        "with a tool call waiting for approval",
        { pending: [{ call_id: "c", name: "x", arguments: {} }] },
      ],
      ["while the project is closing", { closing: true }],
      ["while a chat is being swapped in", { switching: true }],
    ])("is unavailable %s", (_name, patch) => {
      state.turns = [turn("t1", "hello")];
      Object.assign(state, patch);
      render(<ChatView />);
      const button = assistant().getByRole("button", { name: "New chat" });
      expect(button).toBeDisabled();
      fireEvent.click(button);
      expect(state.newChat).not.toHaveBeenCalled();
    });

    it("a chat that looks empty but holds undone turns can still be put away", () => {
      state.turns = [turn("t1", "hello", { undone: true })];
      render(<ChatView />);
      expect(assistant().getByRole("button", { name: "New chat" })).toBeEnabled();
    });
  });

  describe("Chat history", () => {
    const earlier = [
      { id: "c-new", title: "trim the intro", updatedAt: ago(3 * HOUR) },
      { id: "c-old", title: "colour grade the beach shots", updatedAt: ago(50 * HOUR) },
    ];
    const open = async () => {
      fireEvent.click(assistant().getByRole("button", { name: "Chat history" }));
      return screen.findByRole("group", { name: "Chats in this project" });
    };

    it("lists this chat first, then the earlier ones with how long ago they were put away", async () => {
      state.turns = [turn("t1", "add captions to the interview")];
      state.listChats = vi.fn(async () => earlier);
      render(<ChatView />);
      const list = await open();
      expect(within(list).getByText("add captions to the interview")).toBeVisible();
      expect(within(list).getByText("This chat")).toBeVisible();
      await within(list).findByText("trim the intro");
      expect(within(list).getByText("3 h ago")).toBeVisible();
      expect(within(list).getByText("2 d ago")).toBeVisible();
      const titles = within(list)
        .getAllByText(/add captions|trim the intro|colour grade/)
        .map((n) => n.textContent);
      expect(titles).toEqual([
        "add captions to the interview",
        "trim the intro",
        "colour grade the beach shots",
      ]);
    });

    it("calls an empty chat New chat, and says when there is nothing earlier", async () => {
      state.turns = [];
      state.listChats = vi.fn(async () => []);
      render(<ChatView />);
      const list = await open();
      expect(within(list).getByText("New chat")).toBeVisible();
      expect(await within(list).findByText("No earlier chats yet")).toBeVisible();
    });

    it("opens an earlier chat when it is clicked, and closes the list", async () => {
      state.turns = [turn("t1", "hello")];
      state.listChats = vi.fn(async () => earlier);
      render(<ChatView />);
      const list = await open();
      fireEvent.click(await within(list).findByText("trim the intro"));
      expect(state.openChat).toHaveBeenCalledWith("c-new");
      await waitFor(() =>
        expect(screen.queryByRole("group", { name: "Chats in this project" })).toBeNull(),
      );
    });

    it("tells the person when a chat could not be opened, and keeps the list open", async () => {
      state.turns = [turn("t1", "hello")];
      state.listChats = vi.fn(async () => earlier);
      state.openChat = vi.fn(async () => false);
      render(<ChatView />);
      const list = await open();
      fireEvent.click(await within(list).findByText("trim the intro"));
      expect(await within(list).findByRole("alert")).toHaveTextContent("couldn't be opened");
      expect(screen.getByRole("group", { name: "Chats in this project" })).toBeVisible();
    });

    it("says so when the list cannot be read, instead of claiming there are no chats", async () => {
      state.turns = [turn("t1", "hello")];
      state.listChats = vi.fn(async () => {
        throw new Error("EACCES");
      });
      render(<ChatView />);
      const list = await open();
      expect(await within(list).findByRole("alert")).toHaveTextContent(
        "Couldn't read your earlier chats",
      );
      expect(within(list).queryByText("No earlier chats yet")).toBeNull();
    });

    it("cannot open or delete a chat while the assistant is working", async () => {
      state.turns = [turn("t1", "hello")];
      state.streaming = true;
      state.listChats = vi.fn(async () => earlier);
      render(<ChatView />);
      const list = await open();
      const row = (await within(list).findByText("trim the intro")).closest("button")!;
      expect(row).toBeDisabled();
      expect(
        within(list).getByRole("button", { name: /Delete chat: trim the intro/ }),
      ).toBeDisabled();
    });

    it("asks before deleting a chat, names it, and deletes only when told to", async () => {
      state.turns = [turn("t1", "hello")];
      state.listChats = vi.fn(async () => earlier);
      render(<ChatView />);
      const list = await open();
      await within(list).findByText("trim the intro");

      fireEvent.click(within(list).getByRole("button", { name: /Delete chat: trim the intro/ }));
      const dialog = screen.getByRole("dialog", { name: "Delete this chat?" });
      expect(within(dialog).getByText(/“trim the intro” will be deleted for good/)).toBeVisible();
      expect(within(dialog).getByText(/timeline and media are not changed/)).toBeVisible();
      expect(within(dialog).getByRole("button", { name: "Cancel" })).toHaveFocus(); // a stray Enter keeps it

      fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
      expect(state.deleteChat).not.toHaveBeenCalled();
      expect(screen.queryByRole("dialog")).toBeNull();

      fireEvent.click(within(list).getByRole("button", { name: /Delete chat: trim the intro/ }));
      fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Delete" }));
      await waitFor(() => expect(state.deleteChat).toHaveBeenCalledWith("c-new"));
      await waitFor(() => expect(state.listChats).toHaveBeenCalledTimes(2)); // the list is read again
    });

    it("the open chat cannot be deleted from the list", async () => {
      state.turns = [turn("t1", "hello")];
      state.listChats = vi.fn(async () => earlier);
      render(<ChatView />);
      const list = await open();
      await within(list).findByText("trim the intro");
      expect(within(list).getAllByRole("button", { name: /Delete chat/ })).toHaveLength(2); // only the earlier two
    });

    it("closes on Escape and on a click outside, not on a click inside", async () => {
      state.turns = [turn("t1", "hello")];
      state.listChats = vi.fn(async () => earlier);
      render(<ChatView />);
      const list = await open();
      fireEvent.mouseDown(list);
      expect(screen.getByRole("group", { name: "Chats in this project" })).toBeVisible();
      fireEvent.keyDown(document.body, { key: "Escape" });
      await waitFor(() =>
        expect(screen.queryByRole("group", { name: "Chats in this project" })).toBeNull(),
      );
      await open();
      fireEvent.mouseDown(document.body);
      await waitFor(() =>
        expect(screen.queryByRole("group", { name: "Chats in this project" })).toBeNull(),
      );
    });

    it("a slow list from an earlier open never overwrites the newest one", async () => {
      state.turns = [turn("t1", "hello")];
      const deferred = () => {
        let resolve!: (v: typeof earlier) => void;
        const promise = new Promise<typeof earlier>((r) => (resolve = r));
        return { promise, resolve };
      };
      const first = deferred();
      const second = deferred();
      state.listChats = vi
        .fn()
        .mockReturnValueOnce(first.promise)
        .mockReturnValueOnce(second.promise);
      render(<ChatView />);
      const toggle = assistant().getByRole("button", { name: "Chat history" });
      fireEvent.click(toggle); // first read starts
      fireEvent.click(toggle); // closed
      fireEvent.click(toggle); // second read starts
      await act(async () => {
        second.resolve([{ id: "new", title: "the newest list", updatedAt: ago(HOUR) }]);
      });
      await act(async () => {
        first.resolve([{ id: "old", title: "a stale list", updatedAt: ago(HOUR) }]);
      });
      expect(await screen.findByText("the newest list")).toBeVisible();
      expect(screen.queryByText("a stale list")).toBeNull();
    });
  });

  describe("Going back over work made outside the chat", () => {
    const ask = (action: string, extra: Record<string, unknown> = {}) => {
      state.turns = [turn("t1", "trim the intro", { checkpoint: { fps: 30, tracks: [] } })];
      state.rewind = { action, ...extra };
    };

    it("asks first, in plain words, and offers to go back anyway or to keep the work", () => {
      ask("restore", { turnId: "t1" });
      render(<ChatView />);
      const dialog = screen.getByRole("dialog", { name: "Go back?" });
      expect(dialog).toHaveTextContent(
        "changed since this chat last edited it, by hand or in another chat",
      );
      expect(dialog).toHaveTextContent(
        "Going back replaces the timeline, and those changes will be lost",
      );
      expect(within(dialog).getByRole("button", { name: "Cancel" })).toHaveFocus();
      fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
      expect(state.cancelRewind).toHaveBeenCalledTimes(1);
      expect(state.confirmRewind).not.toHaveBeenCalled();
    });

    it("hands the prompt back to the composer once the person agrees to a restore", async () => {
      ask("restore", { turnId: "t1" });
      state.confirmRewind = vi.fn(async () => ({ text: "trim the intro", attachments: [] }));
      render(<ChatView />);
      fireEvent.click(
        within(screen.getByRole("dialog")).getByRole("button", { name: "Go back anyway" }),
      );
      await waitFor(() => expect(state.confirmRewind).toHaveBeenCalledTimes(1));
      await waitFor(() =>
        expect(screen.getByPlaceholderText(/Message the editor/)).toHaveValue("trim the intro"),
      );
    });

    it("says forward for a redo, and does not touch the composer", async () => {
      ask("redo");
      render(<ChatView />);
      const dialog = screen.getByRole("dialog", { name: "Go forward?" });
      expect(dialog).toHaveTextContent("Going forward replaces the timeline");
      fireEvent.click(within(dialog).getByRole("button", { name: "Go forward anyway" }));
      await waitFor(() => expect(state.confirmRewind).toHaveBeenCalledTimes(1));
      expect(screen.getByPlaceholderText(/Message the editor/)).toHaveValue("");
    });

    it("is not shown when nothing is waiting", () => {
      state.turns = [turn("t1", "hi")];
      render(<ChatView />);
      expect(screen.queryByRole("dialog")).toBeNull();
    });

    it("Escape keeps the work", () => {
      ask("undo");
      render(<ChatView />);
      fireEvent.keyDown(
        within(screen.getByRole("dialog")).getByRole("button", { name: "Cancel" }),
        { key: "Escape" },
      );
      expect(state.cancelRewind).toHaveBeenCalledTimes(1);
    });
  });

  describe("Undo restore", () => {
    const restoredState = () => {
      state.turns = [
        turn("t1", "add a title"),
        turn("t2", "make the intro much shorter and punchier please", { undone: true }),
      ];
      state.restored = { turnId: "t2", before: null, hid: ["t2"] };
    };

    it("is one click away after a restore, and says which message it went back before", () => {
      restoredState();
      render(<ChatView />);
      const bar = screen.getByRole("status");
      expect(bar).toHaveTextContent(
        "Went back to before “make the intro much shorter and punchier…”",
      );
      fireEvent.click(within(bar).getByRole("button", { name: "Undo restore" }));
      expect(state.undoRestore).toHaveBeenCalledTimes(1);
    });

    it("is there only while turns are hidden at the chat's end: not before any, and not once a message followed them", () => {
      state.turns = [turn("t1", "hi")];
      const view = render(<ChatView />);
      expect(screen.queryByRole("button", { name: "Undo restore" })).toBeNull();
      // A record that names no turn hidden at the chat's end is not what is offered: the hidden turn itself is.
      restoredState();
      state.restored = { turnId: "no-such-turn", before: null, hid: [] };
      view.rerender(<ChatView />);
      expect(
        screen.getByRole("button", { name: "Undo restore" }).closest("[role=status]"),
      ).toHaveTextContent("Went back to before “make the intro much shorter and punchier…”");
      // A message sent after them moves the chat on: what they were is gone for good.
      state.turns = [...state.turns, turn("t3", "something else")];
      view.rerender(<ChatView />);
      expect(screen.queryByRole("button", { name: "Undo restore" })).toBeNull();
    });

    it("waits while the assistant works or a chat is being swapped", () => {
      restoredState();
      state.streaming = true;
      render(<ChatView />);
      expect(screen.getByRole("button", { name: "Undo restore" })).toBeDisabled();
    });

    /** Press Restore Checkpoint (the composer gets the prompt back), then show the chat as restored. */
    async function restoreThen(
      view: ReturnType<typeof render>,
      then?: (composer: HTMLElement) => void,
    ) {
      state.turns = [turn("t1", "make it shorter", { checkpoint: { fps: 30, tracks: [] } })];
      state.restoreTo = vi.fn(async () => ({ text: "make it shorter", attachments: [] }));
      view.rerender(<ChatView />);
      const composer = screen.getByPlaceholderText(/Message the editor/);
      fireEvent.click(screen.getByRole("button", { name: /Restore Checkpoint/ }));
      await waitFor(() => expect(composer).toHaveValue("make it shorter"));
      then?.(composer);
      state.turns = [turn("t1", "make it shorter", { undone: true })];
      state.restored = { turnId: "t1", before: null, hid: ["t1"] };
      view.rerender(<ChatView />);
      return composer;
    }

    it("takes the prompt the restore put in the composer out again: it is back in the chat, and sent twice otherwise", async () => {
      const composer = await restoreThen(render(<ChatView />));
      fireEvent.click(screen.getByRole("button", { name: "Undo restore" }));
      await waitFor(() => expect(state.undoRestore).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(composer).toHaveValue(""));
    });

    it("takes it out again when the box was made again in between (the profile and Back): it would be sent twice", async () => {
      const view = render(<ChatView />);
      await restoreThen(view);
      view.unmount();
      render(<ChatView />);
      const composer = screen.getByPlaceholderText(/Message the editor/);
      expect(composer).toHaveValue("make it shorter"); // what the restore handed back is kept like anything typed
      fireEvent.click(screen.getByRole("button", { name: "Undo restore" }));
      await waitFor(() => expect(state.undoRestore).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(composer).toHaveValue(""));
    });

    it("keeps what the person wrote in the composer instead, once they changed the prompt", async () => {
      const composer = await restoreThen(render(<ChatView />), (box) =>
        fireEvent.change(box, { target: { value: "make it shorter, and add a title" } }),
      );
      fireEvent.click(screen.getByRole("button", { name: "Undo restore" }));
      await waitFor(() => expect(state.undoRestore).toHaveBeenCalledTimes(1));
      await act(async () => {
        await new Promise((r) => setTimeout(r, 0)); // long enough for a wrong clear to have happened
      });
      expect(composer).toHaveValue("make it shorter, and add a title");
    });

    it("also takes the prompt out of the composer when the person agrees to undo the restore over outside changes", async () => {
      const view = render(<ChatView />);
      const composer = await restoreThen(view); // the composer holds the prompt the restore handed back
      state.rewind = { action: "undo_restore" }; // the project changed meanwhile: the store asked first
      view.rerender(<ChatView />);
      fireEvent.click(
        within(screen.getByRole("dialog", { name: "Go back?" })).getByRole("button", {
          name: "Go back anyway",
        }),
      );
      await waitFor(() => expect(state.undoRestore).toHaveBeenCalledWith({ confirmed: true }));
      expect(state.cancelRewind).toHaveBeenCalledTimes(1);
      // The prompt is back in the chat: a composer still holding it would send it twice.
      await waitFor(() => expect(composer).toHaveValue(""));
    });

    it("does not take words out of the composer on the strength of a restore made in another chat", async () => {
      const view = render(<ChatView />);
      const composer = await restoreThen(view); // this chat's restore put "make it shorter" there
      state.transcriptId = "another-chat"; // a different chat opens, with a restore record of its own
      state.turns = [turn("t9", "make it shorter", { undone: true })];
      state.restored = { turnId: "t9", before: null, hid: ["t9"] };
      view.rerender(<ChatView />);
      fireEvent.click(screen.getByRole("button", { name: "Undo restore" }));
      await waitFor(() => expect(state.undoRestore).toHaveBeenCalledTimes(1));
      await act(async () => {
        await new Promise((r) => setTimeout(r, 0));
      });
      expect(composer).toHaveValue("make it shorter");
    });

    it("leaves the composer alone when the undo did not happen", async () => {
      restoredState();
      state.undoRestore = vi.fn(async () => false);
      render(<ChatView />);
      const composer = screen.getByPlaceholderText(/Message the editor/);
      fireEvent.change(composer, { target: { value: "keep this" } });
      fireEvent.click(screen.getByRole("button", { name: "Undo restore" }));
      await waitFor(() => expect(state.undoRestore).toHaveBeenCalled());
      expect(composer).toHaveValue("keep this");
    });
  });

  describe("the context ring under the box", () => {
    const withContext = (tokens: number) => {
      state.turns = [turn("t1", "hello")];
      state.session = { context_tokens: tokens, cost_usd: 0 };
    };
    const ring = () => screen.getByRole("button", { name: /^Context window:/ });
    const openRing = () => {
      fireEvent.click(ring());
      return screen.getByRole("dialog", { name: "Context window" });
    };

    it("offers a new chat from its details, and explains why a long chat is worth one", () => {
      withContext(100_000);
      render(<ChatView />);
      const link = within(openRing()).getByRole("button", { name: "Start a new chat" });
      expect(link).toHaveAttribute(
        "title",
        expect.stringContaining("slower and uses more credits"),
      );
      fireEvent.click(link);
      expect(state.newChat).toHaveBeenCalledTimes(1);
    });

    // The server's own count of the window (the round's `context`), never the app's guess: 104K of 272K is 38%.
    it("reads the server's count of the window when the round gave one, and the app's estimate as about otherwise", () => {
      state.turns = [turn("t1", "hello")];
      state.session = {
        cost_usd: 0.2,
        context_tokens: 150_000,
        context: { window: 272_000, reply_reserve: 32_768, input_tokens: 104_213 },
        credits: 38.6,
      };
      const { unmount } = render(<ChatView />);
      expect(ring()).toHaveAccessibleName("Context window: 104K of 272K used (38%)");
      expect(within(openRing()).getByText("38.6")).toBeInTheDocument();
      unmount();
      withContext(150_000);
      render(<ChatView />);
      expect(ring()).toHaveAccessibleName("Context window: about 150K of 272K used (55%)");
    });

    it("hands Compact now to the compaction flow: the dialog that asks what to keep opens", () => {
      withContext(200_000);
      try {
        render(<ChatView />);
        fireEvent.click(within(openRing()).getByRole("button", { name: "Compact now" }));
        // ChatView provides the compaction flow's opener to the ring's seam (store/compactNow.ts).
        expect(
          screen.getByRole("dialog", { name: "Compact the conversation" }),
        ).toBeInTheDocument();
      } finally {
        closeCompactDialog();
      }
    });

    // QA row G2 (art-daddy/artdaddy#183): on a server known to be older the chat cannot be compacted. The dialog says
    // so and offers a new chat, never a Compact that cannot work; nor does the "Too long" card offer Compact and retry.
    it("says plainly, where the chat's server cannot compact it, what can be done instead", () => {
      const WHY = "This chat can't be compacted on this server. Start a new chat to carry on.";
      withContext(200_000);
      state.compactBlocked = WHY;
      state.compactNow = vi.fn(async () => true);
      state.canRetry = true;
      state.turns = [
        {
          ...turn("t1", "Read the whole interview."),
          status: "error",
          parts: [
            {
              kind: "error",
              error: "too long",
              error_code: "context_too_long",
              input_tokens: 291_000,
              window: 272_000,
            },
          ],
        },
      ];
      try {
        render(<ChatView />);
        expect(screen.queryByRole("button", { name: "Compact and retry" })).toBeNull();
        fireEvent.click(within(openRing()).getByRole("button", { name: "Compact now" }));
        const asked = screen.getByRole("dialog", { name: "Compact the conversation" });
        expect(asked).toHaveAccessibleDescription(WHY);
        expect(within(asked).queryByRole("button", { name: "Compact" })).toBeNull();
        fireEvent.click(within(asked).getByRole("button", { name: "Start a new chat" }));
        expect(state.newChat).toHaveBeenCalledTimes(1);
        expect(state.compactNow).not.toHaveBeenCalled();
      } finally {
        closeCompactDialog();
      }
    });

    // Review of #182, finding 1: a compaction never runs over an approval. The dialog was opened while the chat was idle,
    // then a background job's turn stopped to ask the person: its Compact can no longer be pressed, and says why.
    it("cannot compact from a dialog left open when an approval comes in", () => {
      withContext(200_000);
      state.compactNow = vi.fn(async () => true);
      try {
        const view = render(<ChatView />);
        fireEvent.click(within(openRing()).getByRole("button", { name: "Compact now" }));
        state.pending = [
          { call_id: "g1", name: "generate_image", arguments: { prompt: "a cup of espresso" } },
        ];
        view.rerender(<ChatView />);
        const compact = within(
          screen.getByRole("dialog", { name: "Compact the conversation" }),
        ).getByRole("button", { name: "Compact" });
        expect(compact).toBeDisabled();
        expect(compact).toHaveAttribute("title", "Available when the assistant is done");
        fireEvent.click(compact);
        expect(state.compactNow).not.toHaveBeenCalled();
      } finally {
        closeCompactDialog();
      }
    });

    it("offers neither action in a chat with nothing in it", () => {
      state.session = { context_tokens: 0, cost_usd: 0 };
      render(<ChatView />);
      const details = openRing();
      for (const name of ["Compact now", "Start a new chat"])
        expect(within(details).getByRole("button", { name })).toBeDisabled();
    });

    it.each([
      ["while the assistant is working", { streaming: true }],
      ["while the project is closing", { closing: true }],
      ["while a chat is being swapped in", { switching: true }],
    ])("does not interrupt %s", (_name, patch) => {
      withContext(250_000);
      Object.assign(state, patch);
      render(<ChatView />);
      const details = openRing();
      for (const name of ["Compact now", "Start a new chat"]) {
        const button = within(details).getByRole("button", { name });
        expect(button).toBeDisabled();
        expect(button).toHaveAttribute("title", "Available when the assistant is done");
      }
    });
  });

  it("does not send a message while a chat is being swapped, and keeps the words typed", () => {
    state.turns = [turn("t1", "hello")];
    state.switching = true;
    render(<ChatView />);
    const composer = screen.getByPlaceholderText(/Message the editor/);
    fireEvent.change(composer, { target: { value: "do the thing" } });
    expect(screen.getByRole("button", { name: "Send" })).toBeDisabled();
    fireEvent.keyDown(composer, { key: "Enter" });
    expect(state.send).not.toHaveBeenCalled();
    expect(composer).toHaveValue("do the thing"); // not cleared into a send that was refused
  });

  it("a Restore Checkpoint waits while a chat is being swapped", () => {
    state.turns = [turn("t1", "hello", { checkpoint: { fps: 30, tracks: [] } })];
    state.switching = true;
    render(<ChatView />);
    expect(screen.getByRole("button", { name: /Restore Checkpoint/ })).toBeDisabled();
  });
});

// While the assistant waits for the words of files it was told were not ready, the pane says how that is going, in
// a small card beside the export card, and tells the wake whether the box holds a draft.
describe("the speech card in the chat pane", () => {
  const DIR = "C:/projects/p1";
  const SESSION = "chat-p1";
  const CHAT = { dir: DIR, session: SESSION };
  const ctx = {
    store: { projectDir: DIR },
    origin: { chatSessionId: SESSION, branchId: 0, executionId: 1 },
  };

  function assistantWaitsFor(files: string[]): void {
    wakeBeginTurn(CHAT, 1, false);
    for (const [i, name] of files.entries())
      registerPendingWords(
        { ...CHAT, exec: 1, source: name, ref: name, window: null, path: null },
        `k${i}`,
        30,
        new Promise<Settled>(() => undefined),
      );
    wakeEndTurn(CHAT, 1, "done");
  }

  beforeEach(() => {
    __resetWakeHost();
    __resetComposer();
    useEditor.setState({ projectId: "p1", store: { projectDir: DIR } as never });
  });
  afterEach(() => {
    __resetWakeHost();
    __resetComposer();
    clearModelDownload();
  });

  it("is not there when the assistant is not waiting for anything", () => {
    render(<ChatView />);
    expect(screen.queryByTestId("speech-card")).toBeNull();
  });

  it("is not there for a download alone: the pill says it, and the assistant waits for nothing", () => {
    act(() => reportModelDownload(200, 500));
    render(<ChatView />);
    expect(screen.queryByTestId("speech-card")).toBeNull();
  });

  it("says the download, and what follows it, when the assistant waits for files the model is needed for", () => {
    assistantWaitsFor(["m_1", "m_2"]);
    act(() => reportModelDownload(200, 500));
    render(<ChatView />);
    expect(screen.getByTestId("speech-card").textContent).toContain(
      "Downloading the speech model (one time): 40%",
    );
    expect(screen.getByTestId("speech-card").textContent).toContain("Then 2 files to transcribe.");
  });

  it("says how many files are being transcribed for the assistant, and goes when the assistant has them", () => {
    assistantWaitsFor(["m_1", "m_2"]);
    render(<ChatView />);
    expect(screen.getByTestId("speech-card").textContent).toBe("Transcribing 0 of 2 files");

    act(() => noteWordsFetched(ctx as never, "m_1"));
    expect(screen.getByTestId("speech-card").textContent).toBe("Transcribing 1 of 2 files");

    act(() => noteWordsFetched(ctx as never, "m_2"));
    expect(screen.queryByTestId("speech-card")).toBeNull();
  });

  it("is the chat's own: another chat of the project shows nothing of it", () => {
    assistantWaitsFor(["m_1"]);
    state.transcriptId = "another-chat";
    render(<ChatView />);
    expect(screen.queryByTestId("speech-card")).toBeNull();
  });

  it("sits beside the export card, inside the pane, and never over the timeline", () => {
    assistantWaitsFor(["m_1"]);
    render(<ChatView />);
    const card = screen.getByTestId("speech-card");
    expect(card.closest("[class*='fixed']"), "it is not a floating overlay").toBeNull();
    expect(card.className).toContain("mb-2");
  });

  it("tells the wake when the box holds a draft: typing, clearing, a file attached, and leaving the pane", () => {
    const view = render(<ChatView />);
    const composer = screen.getByPlaceholderText(/Message the editor/);
    expect(useComposer.getState().hasDraft).toBe(false);
    fireEvent.change(composer, { target: { value: "wait, one more thing" } });
    expect(useComposer.getState().hasDraft).toBe(true);
    fireEvent.change(composer, { target: { value: "   " } });
    expect(useComposer.getState().hasDraft, "spaces are no draft").toBe(false);
    fireEvent.change(composer, { target: { value: "x" } });
    expect(useComposer.getState().hasDraft).toBe(true);
    view.unmount();
    expect(
      useComposer.getState().hasDraft,
      "nothing is left to protect once the pane is gone",
    ).toBe(false);
  });

  it("counts a chip waiting in the box as a draft: the person has begun a message even without a word", () => {
    state.pendingMentions = [{ kind: "playhead", frame: 10, timecode: "00:00:00:10" }];
    render(<ChatView />);
    expect(useComposer.getState().hasDraft).toBe(true);
  });

  it("never lets a wake through while the person types: changing the text does not clear the draft for a moment", () => {
    render(<ChatView />);
    const composer = screen.getByPlaceholderText(/Message the editor/);
    const seen: boolean[] = [];
    const stop = useComposer.subscribe((s) => seen.push(s.hasDraft));
    fireEvent.change(composer, { target: { value: "a" } });
    fireEvent.change(composer, { target: { value: "ab" } });
    fireEvent.change(composer, { target: { value: "abc" } });
    stop();
    expect(seen.includes(false), "a flicker to no draft would let a wake start").toBe(false);
  });
});
