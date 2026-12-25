// Stop pressed right after Send (art-daddy/backlog#1114). The Stop button shows as soon as a message is sent, while the app
// still gets it ready: it builds the tool host, reads the project for the model, looks up what was mentioned and compares a
// reopened chat's timeline. A Stop pressed then was lost and the message went out anyway. Each test holds one of those
// waits in the REAL chat store and asserts what leaves the app and what the chat shows.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  bodies: [] as unknown[],
  ran: [] as string[],
  store: null as unknown,
  timeline: null as unknown,
  // Waits a test holds, when set.
  ready: null as Promise<void> | null,
  projectRead: null as Promise<void> | null,
}));

vi.mock("../tools/host", () => ({
  openToolHost: vi.fn((id: string) => ({
    projectId: id,
    ready: h.ready ?? Promise.resolve(),
    has: (name: string) => name === "get_project_state" || name === "get_timeline",
    run: vi.fn(async (name: string) => {
      h.ran.push(name);
      if (name === "get_timeline") return { ok: true, timeline: h.timeline };
      await h.projectRead;
      return { ok: true, project_id: id, name: "Reel", library: [], library_count: 0 };
    }),
    store: () => h.store,
  })),
}));
vi.mock("../agent/api", () => ({ inferRound: vi.fn(), inferRoundStreaming: vi.fn() }));
vi.mock("../agent/attachments", () => ({ collectInferenceAttachments: vi.fn(async () => []) }));
vi.mock("./transcriptFile", () => ({
  loadClientSession: vi.fn(),
  persistSession: vi.fn(),
  persistSessionSoon: vi.fn(),
  persistSessionNow: vi.fn(async () => true),
}));

import { inferRoundStreaming } from "../agent/api";
import { TIMELINE_CHANGED_NOTE } from "../agent/compose";
import { STATE_BLOCK_MARK } from "../agent/stateBlock";
import { setOpenDocumentResolver } from "../project/openDocuments";
import { ProjectDisk } from "../test/projectDisk";
import { buildClipMention } from "../timeline/mentions";
import type { Timeline } from "../timeline/model";
import { INTERNAL_DIR, joinPath, ProjectStoreAccess } from "../tools/store";
import { disposeChatStore, getChatStore, resetHistoryModeSupport } from "./chat";
import { useEditor } from "./editor";
import { loadClientSession, persistSessionSoon } from "./transcriptFile";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

const PID = "p-stop";
const PROJECT = "C:/ArtDaddy/projects/p-stop";
const TIMELINE_FILE = joinPath(PROJECT, INTERNAL_DIR, "timeline.json");
const chat = () => getChatStore(PID).getState();
const lastTurn = () => chat().turns.at(-1);
const tick = () => new Promise((r) => setTimeout(r, 0));

let disk: ProjectDisk;
let outsideEdits = 0;
let timelineHeld: Promise<void> | null = null;
let timelineReads = 0;

async function settle(): Promise<void> {
  for (let i = 0; i < 5; i++) await tick();
}
async function until(done: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !done(); i++) await tick();
  expect(done(), "the message never got to the wait").toBe(true);
}
async function send(text: string): Promise<void> {
  await chat().send(text);
  await settle();
}

/** A wait the test holds until it lets it answer or fail. */
function held() {
  let open!: () => void;
  let fail!: (e: Error) => void;
  const promise = new Promise<void>((resolve, reject) => {
    open = () => resolve();
    fail = reject;
  });
  promise.catch(() => {});
  return { promise, open, fail: () => fail(new Error("it failed")) };
}

/** The person's timeline, saved and shown in the editor: `n` clips on track v1. */
function edit(n: number): void {
  const clips = Array.from({ length: n }, (_, i) => ({
    id: `c${i + 1}`,
    media_ref: `library/c${i + 1}.mp4`,
    timeline_in: i * 90,
    timeline_out: (i + 1) * 90,
  }));
  const timeline = {
    units: "frames",
    canvas: { width: 1920, height: 1080, fps: 30 },
    tracks: [{ id: "v1", kind: "video", z: 0, clips }],
  } as unknown as Timeline;
  h.timeline = timeline;
  disk.put(TIMELINE_FILE, JSON.stringify(timeline));
  useEditor.setState({ timeline });
}

/** Close the project and open it again: the chat comes back from what was last saved. */
async function reopen(): Promise<void> {
  const saved = (persistSessionSoon as Any).mock.calls.at(-1)?.[1];
  expect(saved, "the chat was never saved").toBeTruthy();
  (loadClientSession as Any).mockResolvedValueOnce(JSON.parse(JSON.stringify(saved)));
  disposeChatStore(PID);
  await chat().load(PID);
}

/** Every message the model was given in this request: the chat's history and the new one. */
const modelSaw = (body: unknown): string =>
  [
    ...((body as Any).transcript?.requests ?? []).map((r: Any) => r.message.text),
    (body as Any).round_input.user_text,
  ].join("\n");
/** Told of the person's second clip: by the changed-note, or by the project read again. */
const toldOfEdit = (body: unknown): boolean =>
  modelSaw(body).includes(TIMELINE_CHANGED_NOTE) || modelSaw(body).includes('"id":"c2"');

beforeEach(async () => {
  vi.clearAllMocks();
  h.bodies.length = 0;
  h.ran.length = 0;
  h.ready = h.projectRead = timelineHeld = null;
  outsideEdits = timelineReads = 0;
  resetHistoryModeSupport();
  disk = new ProjectDisk();
  const read = disk.readTextFile.bind(disk);
  disk.readTextFile = async (path) => {
    if (timelineHeld && ProjectDisk.key(path) === ProjectDisk.key(TIMELINE_FILE)) {
      timelineReads++;
      await timelineHeld;
    }
    return read(path);
  };
  h.store = new ProjectStoreAccess(PROJECT, disk);
  // An open project that hands out no timeline of its own, so the app reads the saved file, which a test can hold.
  setOpenDocumentResolver((id) =>
    id === PID
      ? ({ sessionId: "s1", externalTimelineEdits: () => outsideEdits } as Any)
      : undefined,
  );
  (inferRoundStreaming as Any).mockImplementation(async (body: Any) => {
    h.bodies.push(JSON.parse(JSON.stringify(body)));
    return { kind: "text", final_text: "ok", usage: {}, history_mode: body.history_mode };
  });
  disposeChatStore(PID);
  useEditor.setState({ projectId: PID, store: h.store as Any, timeline: null });
  edit(1);
  (loadClientSession as Any).mockResolvedValue({
    requests: [],
    transcriptId: "tx",
    session: null,
    providerSnapshot: null,
  });
  await chat().load(PID);
});

afterEach(() => {
  setOpenDocumentResolver(() => undefined);
  useEditor.setState({ projectId: null, store: null, timeline: null });
});

type Wait = { reached: () => boolean; letGo: () => void };

function holdHost(): Wait {
  const wait = held();
  h.ready = wait.promise;
  return { reached: () => true, letGo: wait.open };
}
function holdTimeline(): Wait {
  const wait = held();
  timelineHeld = wait.promise;
  return { reached: () => timelineReads > 0, letGo: wait.open };
}

/** Each wait a message makes before its first request: set it up, and say when the message is in it. */
const WAITS: [string, () => Wait | Promise<Wait>][] = [
  ["the tool host is being built", holdHost],
  [
    "the tool host is being built, which then fails",
    () => {
      const wait = held();
      h.ready = wait.promise;
      return { reached: () => true, letGo: wait.fail };
    },
  ],
  [
    "the project is read for the model",
    () => {
      const wait = held();
      h.projectRead = wait.promise;
      return { reached: () => h.ran.includes("get_project_state"), letGo: wait.open };
    },
  ],
  [
    "the project is read for the model, which then fails",
    () => {
      const wait = held();
      h.projectRead = wait.promise;
      return { reached: () => h.ran.includes("get_project_state"), letGo: wait.fail };
    },
  ],
  [
    "a mentioned clip is looked up on the timeline",
    () => {
      chat().addMention(buildClipMention((h.timeline as Timeline).tracks[0]!.clips![0]!, "v1"));
      return holdTimeline();
    },
  ],
  [
    "a reopened chat's timeline is compared",
    async () => {
      await send("hi");
      await reopen();
      return holdTimeline();
    },
  ],
];

describe("Stop pressed before a message's first request", () => {
  it.each(WAITS)("while %s: ends the turn at once and sends nothing", async (_, hold) => {
    const { reached, letGo } = await hold();
    const sent = h.bodies.length;
    const sending = chat().send("cut the silences");
    await until(reached);
    expect(chat().streaming).toBe(true); // the Stop button shows
    await chat().stop();
    expect(chat().streaming).toBe(false);
    expect(lastTurn()).toMatchObject({ status: "done", parts: [] });

    let runningAgain = false;
    const unsubscribe = getChatStore(PID).subscribe((s) => {
      runningAgain ||= s.streaming;
    });
    letGo();
    await sending;
    await settle();
    unsubscribe();
    expect(runningAgain).toBe(false);
    expect(h.bodies).toHaveLength(sent);
    expect(lastTurn()).toMatchObject({ status: "done", parts: [] });
  });

  it("answers a message sent right after it, while the stopped one still waits", async () => {
    const wait = held();
    h.ready = wait.promise;
    const first = chat().send("first");
    await chat().stop();
    h.ready = null;
    await send("second");
    expect(h.bodies).toHaveLength(1);
    wait.open();
    await first;
    await settle();
    expect(h.bodies).toHaveLength(1);
    // The stopped message showed the model nothing, so this one goes with the project read.
    expect(modelSaw(h.bodies[0])).toContain(STATE_BLOCK_MARK);
    expect(chat().turns.map((t) => [t.userText, t.status, t.parts.length > 0])).toEqual([
      ["first", "done", false],
      ["second", "done", true],
    ]);
  });

  it("still tells the model about an edit made before the stopped message", async () => {
    await send("hi");
    edit(2);
    outsideEdits++;
    const wait = held();
    h.projectRead = wait.promise;
    const stopped = chat().send("how long is it now?");
    await until(() => h.ran.filter((n) => n === "get_project_state").length === 2);
    await chat().stop();
    wait.open();
    await stopped;
    h.projectRead = null;
    await send("and now?");
    expect(h.bodies).toHaveLength(2);
    expect(toldOfEdit(h.bodies[1]), "the model was never told of the edit").toBe(true);
  });

  it.each([
    ["before", holdHost],
    ["while", holdTimeline],
  ])(
    "still tells a reopened chat's model about an edit, after a Stop %s the timelines were compared",
    async (_, hold) => {
      await send("hi");
      await reopen();
      edit(2);
      const { reached, letGo } = hold();
      const stopped = chat().send("how long is it now?");
      await until(reached);
      await chat().stop();
      letGo();
      await stopped;
      h.ready = null;
      await send("and now?");
      expect(h.bodies).toHaveLength(2);
      expect(toldOfEdit(h.bodies[1]), "the model was never told of the edit").toBe(true);
    },
  );
});
