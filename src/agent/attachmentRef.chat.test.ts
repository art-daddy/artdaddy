// What the app sends about a file attached to a message, end to end (art-daddy/backlog#80). The app's own imports make the
// attachments (lib/upload.ts: linked where it is, or copied into the project; agent/documents.ts: a document), the
// composer's one mapping carries them (components/chatMedia.ts), and the REAL chat store and turn runner send them to a
// stand-in for the server. What is asserted is what leaves the app: the first round's text, which the server keeps as the
// prompt record; the chat the app sends again with every later round; what the app saves; a problem report. Each file is
// named by its ref and its own name, and none of it names a folder of where the file is on the person's computer, whether
// that is Windows, macOS or Linux.
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  bodies: [] as unknown[],
  reports: [] as unknown[],
  store: null as unknown,
  /** The server rebuilds the model's input from the chat the app sends (today's), or chains it (an older one). */
  rebuildsFromChat: true,
}));

vi.mock("../tools/host", () => ({
  openToolHost: vi.fn((id: string) => ({
    projectId: id,
    ready: Promise.resolve(),
    // Without get_project_state the app's own read of the project is skipped: the message is the person's words and
    // what came with them.
    has: (name: string) => name !== "get_project_state",
    run: vi.fn(async () => ({ ok: true })),
    store: () => h.store,
  })),
}));
vi.mock("./api", () => ({ inferRound: vi.fn(), inferRoundStreaming: vi.fn() }));
vi.mock("./attachments", () => ({ collectInferenceAttachments: vi.fn(async () => []) }));
vi.mock("../store/transcriptFile", () => ({
  loadClientSession: vi.fn(),
  persistSession: vi.fn(),
  persistSessionSoon: vi.fn(),
  persistSessionNow: vi.fn(async () => true),
}));
vi.mock("../api/feedback", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../api/feedback")>()),
  submitFeedback: vi.fn(async (payload: unknown) => {
    h.reports.push(JSON.parse(JSON.stringify(payload)));
    return true;
  }),
}));
// The project the doors import into (lib/upload.ts asks for it by the project's id).
vi.mock("../lib/desktop", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/desktop")>()),
  desktopStore: () => h.store,
}));

import { inferRoundStreaming } from "./api";
import { IMPORT_NOTE_MARK } from "./importNote";
import { __rememberForTests, __resetDocuments, describeDocument } from "./documents";
import type { Attachment } from "../api/types";
import { attachmentsFromUploads } from "../components/chatMedia";
import { importFile, importFileByReference, importPaths } from "../lib/upload";
import { disposeChatStore, getChatStore, resetHistoryModeSupport } from "../store/chat";
import { buildRequests } from "../store/chatTranscript";
import { useEditor } from "../store/editor";
import { resetImportBatches } from "../store/importJobs";
import { loadClientSession } from "../store/transcriptFile";
import { ProjectDisk } from "../test/projectDisk";
import { ProjectStoreAccess } from "../tools/store";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

const PID = "p-attach";
const PROJECT = "C:/ArtDaddy/projects/p-attach";
const chat = () => getChatStore(PID).getState();
const tick = () => new Promise((r) => setTimeout(r, 0));

/** Where a person keeps their files, on each system: every folder holds something of theirs. (The account folder is the
 *  placeholder `user`, so that no name of one is written in this public repository; the folders under it stand for the
 *  person's own.) */
const PLACES = [
  {
    system: "Windows",
    dir: "C:\\Users\\user\\OneDrive - Contoso\\Asha Verma\\Private\\",
    folders: ["Users", "OneDrive", "Contoso", "Asha Verma", "Private"],
  },
  {
    system: "macOS",
    dir: "/Users/user/Library/CloudStorage/OneDrive-Contoso/Asha Verma/Private/",
    folders: ["Users", "Library", "CloudStorage", "OneDrive", "Contoso", "Asha Verma", "Private"],
  },
  {
    system: "Linux",
    dir: "/home/user/Videos/Asha Verma/Private Shoot/",
    folders: ["home", "Videos", "Asha Verma", "Private Shoot"],
  },
];

class Disk extends ProjectDisk {
  /** Holds the read of a file until the test lets it go: an import still running. */
  held = new Map<string, Promise<void>>();
  async readBytes(path: string): Promise<Uint8Array> {
    await this.held.get(ProjectDisk.key(path));
    return super.readBytes(path);
  }
}
let disk: Disk;
let store: ProjectStoreAccess;

const fakeFile = (name: string, bytes: number[]) =>
  ({ name, arrayBuffer: async () => new Uint8Array(bytes).buffer }) as unknown as File;

/** What a body carries that the server could keep or pass on: its words, its chat, as one text. */
const everything = (v: unknown): string => JSON.stringify(v);
const promptOf = (body: unknown): string => String((body as Any)?.round_input?.user_text ?? "");

async function send(text: string, attachments: Attachment[] = []): Promise<void> {
  const before = h.bodies.length;
  await chat().send(text, attachments);
  for (let i = 0; i < 5; i++) await tick();
  // Guard the guard: a send that silently did nothing would make every check below pass.
  expect(h.bodies.length, `"${text}" never reached the server`).toBeGreaterThan(before);
}

beforeEach(async () => {
  vi.clearAllMocks();
  h.bodies.length = 0;
  h.reports.length = 0;
  h.rebuildsFromChat = true;
  resetHistoryModeSupport();
  __resetDocuments();
  resetImportBatches();
  disk = new Disk();
  store = new ProjectStoreAccess(PROJECT, disk);
  h.store = store;
  (inferRoundStreaming as Any).mockImplementation(async (body: Any) => {
    h.bodies.push(JSON.parse(JSON.stringify(body)));
    return {
      kind: "text",
      final_text: "ok",
      usage: {},
      ...(h.rebuildsFromChat && body.history_mode === "client" ? { history_mode: "client" } : {}),
    };
  });
  useEditor.setState({ projectId: null, store: null, timeline: null });
  disposeChatStore(PID);
  (loadClientSession as Any).mockResolvedValue({
    requests: [],
    transcriptId: "tx",
    session: null,
    providerSnapshot: null,
  });
  await chat().load(PID);
  getChatStore(PID).setState({ mode: "autopilot" });
});

describe.each(PLACES)("files attached from a $system folder", ({ dir, folders }) => {
  it("are named by their refs and their own names in all the app sends, and no folder of theirs is", async () => {
    // A clip linked where it is (the paperclip, a drop, the start screen), a picture copied in (a paste), a document.
    disk.put(`${dir}beach day.mp4`, new Uint8Array([7, 1, 2, 3, 4]));
    disk.put(`${dir}brief.txt`, "Open on the beach.\nEnd on the logo.\n");
    const linked = await importFileByReference(PID, `${dir}beach day.mp4`, store);
    const copied = await importFile(PID, fakeFile("logo.png", [9, 8, 7]), store);
    const facts = await describeDocument(store, `${dir}brief.txt`);
    if ("reason" in facts) throw new Error(facts.reason);
    const doc = await __rememberForTests(store, facts);
    // The library keeps where the linked file is: that is why its library path cannot be what the message names.
    expect(linked.rel).toContain("beach day.mp4");
    expect(folders.some((f) => linked.rel.includes(f))).toBe(true);

    await send("Open on this clip, then the logo. The brief says how.", [
      ...attachmentsFromUploads([linked, copied]),
      doc,
    ]);
    await send("Make it shorter.");

    const prompt = promptOf(h.bodies[0]);
    expect(prompt.startsWith("Open on this clip, then the logo. The brief says how.")).toBe(true);
    expect(prompt).toContain(`video (beach day.mp4): ${linked.id}`);
    expect(prompt).toContain(`image (logo.png): ${copied.id}`);
    expect(prompt).toContain(`brief.txt (ref ${doc.path}`);
    expect(prompt).toContain("Open on the beach.");
    // Sent: each round's words and the chat with them; kept: the chat as the app saves it; reported: a problem report.
    await chat().sendFeedback("report", { note: "the clip is too long" });
    const sent = [
      everything(h.bodies),
      everything(buildRequests(chat().turns)),
      everything(h.reports),
    ];
    expect(everything(h.reports)).toContain(linked.id);
    for (const what of sent) for (const f of folders) expect(what).not.toContain(f);
  });
});

describe("a chat an earlier version saved, with a linked file's full path", () => {
  const OLD = "C:/Users/user/OneDrive - Contoso/Asha Verma/Private/beach day.mp4";
  beforeEach(async () => {
    disposeChatStore(PID);
    (loadClientSession as Any).mockResolvedValue({
      requests: [
        {
          id: "old",
          message: {
            text: "make a reel",
            attachments: [{ path: OLD, kind: "video", caption: "beach day.mp4" }],
          },
          response: [{ kind: "text", text: "Done." }],
        },
      ],
      transcriptId: "tx-old",
      session: null,
      providerSnapshot: null,
    });
    await chat().load(PID);
    getChatStore(PID).setState({ mode: "autopilot" });
  });

  it("never sends the path again: not with the history, not in what it saves, not in a report", async () => {
    await send("now add music");
    await chat().sendFeedback("report", { note: "slow" });
    const history = (h.bodies[0] as Any).transcript.requests as Any[];
    // The earlier message still says which file came with it, by the name the library knows it by.
    expect(history[0].message.text).toContain("video (beach day.mp4): beach day.mp4");
    for (const what of [
      everything(h.bodies),
      everything(buildRequests(chat().turns)),
      everything(h.reports),
    ])
      for (const f of ["Users", "Asha Verma", "OneDrive", "Private"]) expect(what).not.toContain(f);
    // A Restore Checkpoint hands this turn's attachments back to the message box as they are held here.
    expect(everything(chat().turns[0].attachments)).not.toContain("Asha Verma");
  });

  it("never sends the path to an older server either, which is sent the chat as it was saved", async () => {
    h.rebuildsFromChat = false;
    await send("now add music");
    await send("and a title");
    // The second message went to a server that chains its input: the chat rides as saved, with its attachments.
    expect((h.bodies.at(-1) as Any).history_mode).toBeUndefined();
    const saved = (h.bodies.at(-1) as Any).transcript.requests as Any[];
    expect(saved[0].message.attachments).toEqual([
      { path: "beach day.mp4", kind: "video", caption: "beach day.mp4" },
    ]);
    for (const f of ["Users", "Asha Verma", "OneDrive", "Private"])
      expect(everything(h.bodies)).not.toContain(f);
  });
});

describe("a file still importing when the message goes", () => {
  it("is said to be still importing, by its own name, with no folder of its place", async () => {
    const abs = "C:/Users/user/Asha Verma/Private/big take.mp4";
    disk.put(abs, new Uint8Array([5, 4, 3]));
    let land!: () => void;
    disk.held.set(
      ProjectDisk.key(abs),
      new Promise<void>((r) => {
        land = r;
      }),
    );
    const importing = importPaths(PID, [abs]);
    await send("use the clip I'm bringing in");
    land();
    const landed = await importing;
    expect(landed).toHaveLength(1);

    const prompt = promptOf(h.bodies[0]);
    expect(prompt).toContain(IMPORT_NOTE_MARK);
    expect(prompt).toContain("big take.mp4");
    expect(prompt).toContain("still importing");
    for (const f of ["Users", "Asha Verma", "Private"]) expect(prompt).not.toContain(f);
  });
});
