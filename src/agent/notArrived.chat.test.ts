// A file the person tried to attach that did not come through, end to end (art-daddy/backlog#1043). The person drops or picks
// a file, the app turns it away or cannot bring it in, and they send "put the clip I just attached between these two". An
// agent told nothing of it placed a clip already in the library and called it the attached one. The REAL doors
// (lib/upload.ts, store/documentReader.ts) and the REAL chat store must tell the agent, with that message and by each file's
// own name, which files did not come through. What is asserted is what leaves the app: each round's text and the chat sent
// again with the next message, none of it naming a folder of where the file is on the person's computer.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ bodies: [] as unknown[], store: null as unknown }));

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
// The project the doors import into (lib/upload.ts asks for it by the project's id).
vi.mock("../lib/desktop", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/desktop")>()),
  desktopStore: () => h.store,
}));

import { inferRoundStreaming } from "./api";
import { acceptDroppedFiles, acceptDroppedPaths, importPaths, uploadFiles } from "../lib/upload";
import { disposeChatStore, getChatStore, resetHistoryModeSupport } from "../store/chat";
import {
  __resetDocumentReader,
  attachDocument,
  provideDocumentReader,
} from "../store/documentReader";
import { useEditor } from "../store/editor";
import { resetImportBatches } from "../store/importJobs";
import { loadClientSession } from "../store/transcriptFile";
import { ProjectDisk } from "../test/projectDisk";
import { ProjectStoreAccess } from "../tools/store";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

/** What the note starts with (agent/importNote.ts NOT_ARRIVED_MARK). */
const MARK = "[Files that did not come through";
const ASK = "Put the clip I just attached between these two.";

/** Where the person keeps their files: every folder holds something of theirs. (The account folder is the placeholder
 *  `user`, so that no name of one is written in this public repository.) */
const DIR = "C:\\Users\\user\\OneDrive - Contoso\\Asha Verma\\Private\\";
const FOLDERS = ["Users", "OneDrive", "Contoso", "Asha Verma", "Private"];

// A project of its own for each test: what one test turned away is never another's.
let n = 0;
let PID = "";
const chat = () => getChatStore(PID).getState();
const tick = () => new Promise((r) => setTimeout(r, 0));
const promptOf = (body: unknown): string => String((body as Any)?.round_input?.user_text ?? "");
let disk: ProjectDisk;

const fakeFile = (name: string, bytes: number[]) =>
  ({ name, arrayBuffer: async () => new Uint8Array(bytes).buffer }) as unknown as File;
/** A file the browser handed over but could not read (pasted from a drive that went away). */
const unreadable = (name: string) =>
  ({
    name,
    arrayBuffer: async () => {
      throw new Error("NotReadableError");
    },
  }) as unknown as File;

async function send(text: string, opts?: { system?: boolean }): Promise<string> {
  const before = h.bodies.length;
  await chat().send(text, [], opts);
  for (let i = 0; i < 5; i++) await tick();
  // Guard the guard: a send that silently did nothing would make every check below pass.
  expect(h.bodies.length, `"${text}" never reached the server`).toBeGreaterThan(before);
  return promptOf(h.bodies.at(-1));
}

beforeEach(async () => {
  vi.clearAllMocks();
  h.bodies.length = 0;
  resetHistoryModeSupport();
  resetImportBatches();
  PID = `p-arrive-${++n}`;
  disk = new ProjectDisk();
  h.store = new ProjectStoreAccess(`C:/ArtDaddy/projects/${PID}`, disk);
  (inferRoundStreaming as Any).mockImplementation(async (body: Any) => {
    h.bodies.push(JSON.parse(JSON.stringify(body)));
    return {
      kind: "text",
      final_text: "ok",
      usage: {},
      ...(body.history_mode === "client" ? { history_mode: "client" } : {}),
    };
  });
  useEditor.setState({ projectId: null, store: null, timeline: null });
  (loadClientSession as Any).mockResolvedValue({
    requests: [],
    transcriptId: "tx",
    session: null,
    providerSnapshot: null,
  });
  await chat().load(PID);
  getChatStore(PID).setState({ mode: "autopilot" });
});

afterEach(() => {
  __resetDocumentReader();
  disposeChatStore(PID);
});

describe("files the person tried to attach that did not come through", () => {
  it("are named to the agent with the next message, by each door, by their own names and no folder", async () => {
    // A camera's raw file dropped on the chat, a linked file no longer where it was, a raw file and an unreadable paste
    // handed over by the browser, and a document the reader refused.
    expect(acceptDroppedPaths([`${DIR}A001_C002.braw`], PID)).toEqual([]);
    expect(await importPaths(PID, [`${DIR}gone take.mp4`])).toEqual([]);
    expect(acceptDroppedFiles([fakeFile("B002_C001.braw", [1, 2, 3])], PID)).toEqual([]);
    expect(await uploadFiles(PID, [unreadable("pasted clip.mp4")])).toEqual([]);
    provideDocumentReader({
      extensions: ["pdf"],
      attach: async () => ({ ok: false, reason: "locked" }),
    });
    expect((await attachDocument(`${DIR}brief.pdf`, PID)).ok).toBe(false);

    const prompt = await send(ASK);
    expect(prompt.startsWith(`${ASK}\n\n${MARK}`)).toBe(true);
    expect(prompt).toContain(
      "5 files that did not come through (refused or failed): A001_C002.braw, gone take.mp4, B002_C001.braw, " +
        "pasted clip.mp4, brief.pdf.",
    );
    for (const f of FOLDERS) expect(JSON.stringify(h.bodies)).not.toContain(f);
  });

  it("go with the person's next message only, and the chat keeps them on that message", async () => {
    acceptDroppedPaths([`${DIR}C003_C004.braw`], PID);
    // The app's own message (a finished job) is not the person's: it does not take them.
    expect(await send("The voiceover finished.", { system: true })).not.toContain(MARK);

    const asked = await send(ASK);
    expect(asked).toContain(MARK);
    expect(asked).toContain("C003_C004.braw");

    // Told once: the message after that goes without them, and the chat sent with it still holds them where they came.
    expect(await send("And add some music under it.")).not.toContain(MARK);
    const history = (h.bodies.at(-1) as Any).transcript.requests as Any[];
    expect(history.map((r) => r.message.text)).toContain(asked);
  });

  it("a file brought in after it was turned away is not named, and one that still failed is", async () => {
    await importPaths(PID, [`${DIR}late take.mp4`, `${DIR}still gone.mp4`]);
    disk.put(`${DIR}late take.mp4`, new Uint8Array([7, 1, 2, 3]));
    expect(await importPaths(PID, [`${DIR}late take.mp4`])).toHaveLength(1);

    const prompt = await send(ASK);
    expect(prompt).toContain(
      "1 file that did not come through (refused or failed): still gone.mp4.",
    );
    expect(prompt).not.toContain("late take.mp4");
  });

  it("with nothing turned away, the message is what it always was", async () => {
    expect(await send(ASK)).toBe(ASK);
  });
});
