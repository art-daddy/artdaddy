// Stop pressed right after Send (art-daddy/backlog#1114). The Stop button shows as soon as a message is sent, while the app
// still gets it ready: it builds the tool host, reads the project for the model, looks up what was mentioned, compares a
// reopened chat's timeline, reads the project's settings and the sign-in. A Stop pressed then ends the turn and sends
// nothing: its words never reach the model, and what it showed of the project does not count as seen. Each test holds one
// of those waits in the REAL chat store and asserts what leaves the app and what the chat shows.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  bodies: [] as unknown[],
  ran: [] as string[],
  store: null as unknown,
  timeline: null as unknown,
  // Waits a test holds, when set.
  ready: null as Promise<void> | null,
  projectRead: null as Promise<void> | null,
  frames: null as Promise<void> | null,
  frameReads: 0,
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
vi.mock("../agent/api", () => ({
  inferRound: vi.fn(),
  inferRoundStreaming: vi.fn(),
  compactConversation: vi.fn(),
}));
vi.mock("../agent/attachments", () => ({ collectInferenceAttachments: vi.fn(async () => []) }));
vi.mock("../agent/historyFrames", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agent/historyFrames")>()),
  historyAttachments: vi.fn(async () => {
    h.frameReads++;
    await h.frames;
    return [];
  }),
}));
vi.mock("./transcriptFile", () => ({
  loadClientSession: vi.fn(),
  persistSession: vi.fn(),
  persistSessionSoon: vi.fn(),
  persistSessionNow: vi.fn(async () => true),
}));

import { compactConversation, inferRoundStreaming } from "../agent/api";
import { CONTINUE_PROMPT } from "../agent/cutReply";
import { STATE_BLOCK_MARK } from "../agent/stateBlock";
import { SessionRenewalUnavailableError } from "../api/http";
import { setOpenDocumentResolver } from "../project/openDocuments";
import { ProjectDisk } from "../test/projectDisk";
import { buildClipMention } from "../timeline/mentions";
import type { Timeline } from "../timeline/model";
import { INTERNAL_DIR, joinPath, ProjectStoreAccess } from "../tools/store";
import { disposeChatStore, getChatStore, resetHistoryModeSupport } from "./chat";
import { chatHistory, requestsForCompaction } from "./chatTranscript";
import { useEditor } from "./editor";
import { useLiveWait } from "./liveWait";
import { noteNotArrived, resetNotArrived } from "./notArrived";
import { loadClientSession, persistSessionSoon } from "./transcriptFile";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

const PID = "p-stop";
const PROJECT = "C:/ArtDaddy/projects/p-stop";
const TIMELINE_FILE = joinPath(PROJECT, INTERNAL_DIR, "timeline.json");
const chat = () => getChatStore(PID).getState();
const lastTurn = () => chat().turns.at(-1);
const tick = () => new Promise((r) => setTimeout(r, 0));

const SETTINGS_FILE = joinPath(PROJECT, INTERNAL_DIR, "project.json");

let disk: ProjectDisk;
let outsideEdits = 0;
let timelineHeld: Promise<void> | null = null;
let timelineReads = 0;
let settingsHeld: Promise<void> | null = null;
let settingsReads = 0;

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
/** The request holds the person's second clip: the project as it is now, not only a note that it changed. */
const seesEdit = (body: unknown): boolean => modelSaw(body).includes('"id":"c2"');
/** The request holds these words anywhere. */
const carries = (body: unknown, words: string): boolean => JSON.stringify(body).includes(words);

/** Nothing held any more: the next message's waits answer at once. */
function release(): void {
  h.ready = h.projectRead = h.frames = timelineHeld = settingsHeld = null;
}

function stoppedError(): Error {
  return Object.assign(new Error("the request was stopped"), { name: "AbortError" });
}

beforeEach(async () => {
  vi.clearAllMocks();
  h.bodies.length = 0;
  h.ran.length = 0;
  release();
  outsideEdits = timelineReads = settingsReads = 0;
  resetHistoryModeSupport();
  resetNotArrived();
  disk = new ProjectDisk();
  const read = disk.readTextFile.bind(disk);
  disk.readTextFile = async (path) => {
    if (timelineHeld && ProjectDisk.key(path) === ProjectDisk.key(TIMELINE_FILE)) {
      timelineReads++;
      await timelineHeld;
    }
    if (settingsHeld && ProjectDisk.key(path) === ProjectDisk.key(SETTINGS_FILE)) {
      settingsReads++;
      await settingsHeld;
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
  const from = timelineReads;
  return { reached: () => timelineReads > from, letGo: wait.open };
}
function holdProjectRead(fail = false): Wait {
  const wait = held();
  h.projectRead = wait.promise;
  const from = h.ran.length;
  return {
    reached: () => h.ran.slice(from).includes("get_project_state"),
    letGo: fail ? wait.fail : wait.open,
  };
}
function holdSettings(): Wait {
  const wait = held();
  settingsHeld = wait.promise;
  const from = settingsReads;
  return { reached: () => settingsReads > from, letGo: wait.open };
}
function holdFrames(): Wait {
  const wait = held();
  h.frames = wait.promise;
  const from = h.frameReads;
  return { reached: () => h.frameReads > from, letGo: wait.open };
}
/** The next request, held by the app before it reaches the server (the sign-in read, a busy server), as
 *  agent/api.ts reports it; a Stop ends it unsent. */
function holdSend(): Wait {
  const wait = held();
  let waiting = false;
  (inferRoundStreaming as Any).mockImplementationOnce(
    async (_body: Any, _delta: Any, _signal: Any, observer: Any) => {
      observer?.reached?.(false);
      waiting = true;
      await wait.promise;
      throw stoppedError();
    },
  );
  return { reached: () => waiting, letGo: wait.open };
}

/** Each wait a message makes before its first request: set it up, and say when the message is in it. `before`, run once
 *  a message has been sent, sets up what the wait needs. */
const WAITS: { name: string; hold: () => Wait; before?: () => Promise<void> }[] = [
  { name: "the tool host is being built", hold: holdHost },
  {
    name: "the tool host is being built, which then fails",
    hold: () => {
      const wait = held();
      h.ready = wait.promise;
      return { reached: () => true, letGo: wait.fail };
    },
  },
  { name: "the project is read for the model", hold: () => holdProjectRead() },
  {
    name: "the project is read for the model, which then fails",
    hold: () => holdProjectRead(true),
  },
  {
    name: "a mentioned clip is looked up on the timeline",
    hold: () => {
      chat().addMention(buildClipMention((h.timeline as Timeline).tracks[0]!.clips![0]!, "v1"));
      return holdTimeline();
    },
  },
  { name: "a reopened chat's timeline is compared", hold: holdTimeline, before: reopen },
  { name: "the project's settings are read", hold: holdSettings },
  { name: "the pictures the chat showed the model are read", hold: holdFrames },
  { name: "the request is held before it reaches the server", hold: holdSend },
];

describe("Stop pressed before a message's first request", () => {
  it.each(WAITS)(
    "while $name: ends the turn at once and sends nothing",
    async ({ hold, before }) => {
      if (before) {
        await send("hi");
        await before();
      }
      const { reached, letGo } = hold();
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
    },
  );

  it.each(WAITS)(
    "leaves nothing of its words for the model, and the edit still to tell, after a Stop while $name",
    async ({ hold, before }) => {
      await send("hi");
      await before?.();
      edit(2);
      outsideEdits++;
      const { reached, letGo } = hold();
      const stopped = chat().send("cut the silences");
      await until(reached);
      await chat().stop();
      await chat().stop(); // pressed twice
      letGo();
      await stopped;
      release();
      await send("and now?");
      const body = h.bodies.at(-1);
      expect(seesEdit(body), "the model was never given the edit").toBe(true);
      expect(carries(body, "cut the silences"), "the model was given the stopped words").toBe(
        false,
      );
      expect(chat().turns.map((t) => t.userText)).toContain("cut the silences");
    },
  );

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

  it("sends the edit with a message sent while the stopped one still reads the project, which reads no more", async () => {
    await send("hi");
    edit(2);
    outsideEdits++;
    const { reached, letGo } = holdProjectRead();
    const stopped = chat().send("cut the silences");
    await until(reached);
    await chat().stop();
    h.projectRead = null;
    await send("and now?");
    letGo();
    await stopped;
    await settle();
    expect(h.bodies).toHaveLength(2);
    expect(seesEdit(h.bodies[1])).toBe(true);
    expect(carries(h.bodies[1], "cut the silences")).toBe(false);
    // One whole read for "hi" and one for "and now?": the stopped one never went on to the timeline.
    expect(h.ran.filter((n) => n === "get_timeline")).toHaveLength(2);
  });

  it("reads nothing more of the project once stopped", async () => {
    const { reached, letGo } = holdProjectRead();
    const stopped = chat().send("cut the silences");
    await until(reached);
    await chat().stop();
    letGo();
    await stopped;
    expect(h.ran).toEqual(["get_project_state"]);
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
    expect(seesEdit(h.bodies[1]), "the model was never given the edit").toBe(true);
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
      expect(seesEdit(h.bodies[1]), "the model was never given the edit").toBe(true);
    },
  );
});

describe("a message Stop ended before it was sent", () => {
  async function stopOne(): Promise<void> {
    const { reached, letGo } = holdProjectRead();
    const stopped = chat().send("cut the silences");
    await until(reached);
    await chat().stop();
    letGo();
    await stopped;
    release();
  }

  it("is read by the model nowhere: not in a later step, an older server's history, a summary, read_file or after a reload", async () => {
    await stopOne();
    // An older server (it never says it rebuilds the input from the chat) and a model that calls a tool, so the next
    // step's history is built the older way.
    (inferRoundStreaming as Any).mockImplementation(async (body: Any) => {
      h.bodies.push(JSON.parse(JSON.stringify(body)));
      return h.bodies.length === 1
        ? {
            kind: "tool_calls",
            pending_calls: [{ call_id: "c-1", name: "get_timeline", arguments: {} }],
            usage: {},
          }
        : { kind: "text", final_text: "ok", usage: {} };
    });
    await send("and now?");
    await send("once more");
    expect(h.bodies).toHaveLength(3);
    for (const body of h.bodies) expect(carries(body, "cut the silences")).toBe(false);
    const turns = chat().turns;
    expect(carries(requestsForCompaction(turns, lastTurn()!.id), "cut the silences")).toBe(false);
    expect(carries(chatHistory(turns), "cut the silences")).toBe(false);
    await reopen();
    resetHistoryModeSupport();
    await send("after a reload");
    expect(carries(h.bodies.at(-1), "cut the silences")).toBe(false);
    expect(chat().turns[0]!.userText).toBe("cut the silences");
  });

  it("keeps the files it attached, and the next message tells of the files that never arrived", async () => {
    await send("hi");
    noteNotArrived(PID, ["C:/Users/sam/Downloads/beach.mov"]);
    const { reached, letGo } = holdSettings();
    const stopped = chat().send("put this at the start", [
      { path: "library/intro.mp4", kind: "video", caption: "intro.mp4" },
    ]);
    await until(reached);
    await chat().stop();
    letGo();
    await stopped;
    release();
    await send("and now?");
    const body = h.bodies.at(-1) as Any;
    expect(carries(body, "library/intro.mp4")).toBe(true);
    expect(body.round_input.user_text).toContain("beach.mov");
    expect(carries(body, "put this at the start")).toBe(false);
    // read_file's chat still lists it as the person's message, for its file.
    const stoppedId = chat().turns[1]!.id;
    expect(chatHistory(chat().turns).find((e) => e.turn_id === stoppedId)).toMatchObject({
      role: "user",
      text: "",
    });
  });

  it("keeps the news of a finished job whose wake it stopped, not the order to carry on", async () => {
    await send("hi");
    const wait = held();
    h.ready = wait.promise;
    const waking = chat().resumeForJobs([
      {
        id: "j1",
        tool: "generate_image",
        label: "Cat picture",
        status: "done",
        startedBy: "chat",
        media_refs: ["library/cat.png"],
      },
    ]);
    await chat().stop();
    h.ready = null;
    wait.open();
    await waking;
    await send("and now?");
    const body = h.bodies.at(-1);
    expect(carries(body, "Cat picture is ready (library/cat.png)")).toBe(true);
    expect(carries(body, "Continue what you were doing")).toBe(false);
  });

  it("drops a stopped Continue altogether", async () => {
    await send("hi");
    const wait = held();
    h.ready = wait.promise;
    const going = chat().send(CONTINUE_PROMPT, [], { system: true });
    await chat().stop();
    h.ready = null;
    wait.open();
    await going;
    await send("and now?");
    expect(carries(h.bodies.at(-1), "Carry on from exactly where it stopped")).toBe(false);
  });

  it("is not the case once its request went out: the model keeps it", async () => {
    await send("hi");
    edit(2);
    outsideEdits++;
    const wait = held();
    let out = false;
    (inferRoundStreaming as Any).mockImplementationOnce(async (body: Any) => {
      h.bodies.push(JSON.parse(JSON.stringify(body)));
      out = true;
      await wait.promise;
      throw stoppedError();
    });
    const stopped = chat().send("cut the silences");
    await until(() => out);
    await chat().stop();
    wait.open();
    await stopped;
    await send("and now?");
    const body = h.bodies.at(-1);
    expect(carries(body, "cut the silences")).toBe(true);
    expect(seesEdit(body)).toBe(true);
  });

  it("is the case when the server refused its request for free and it was stopped before going out again", async () => {
    await send("hi");
    (inferRoundStreaming as Any).mockImplementationOnce(async (body: Any) => ({
      kind: "error",
      error_code: "context_too_long",
      error: "too long",
      final_text: "",
      pending_calls: [],
      finish_reason: "",
      usage: { credits: 0 },
      provider_snapshot: {},
      history_mode: body.history_mode,
    }));
    let asked = false;
    const wait = held();
    (compactConversation as Any).mockImplementationOnce(async () => {
      asked = true;
      await wait.promise;
      throw stoppedError();
    });
    const stopped = chat().send("cut the silences");
    await until(() => asked);
    await chat().stop();
    wait.open();
    await stopped;
    await settle();
    await send("and now?");
    expect(carries(h.bodies.at(-1), "cut the silences")).toBe(false);
  });

  // Auto tries a failed round again after a wait that Stop ends: when the try never reached the model, neither did the
  // message.
  it("is the case when Auto was waiting to send it again after a try that never left the app", async () => {
    await send("hi");
    getChatStore(PID).setState({ mode: "autopilot" });
    (inferRoundStreaming as Any).mockImplementationOnce(
      async (_body: Any, _delta: Any, _signal: Any, observer: Any) => {
        observer?.reached?.(false);
        throw new SessionRenewalUnavailableError();
      },
    );
    await send("cut the silences");
    expect(chat().streaming).toBe(true); // the failure is held back and the turn still runs
    await chat().stop();
    await send("and now?");
    expect(carries(h.bodies.at(-1), "cut the silences")).toBe(false);
  });

  it("is not the case when its reply had begun before a failure that cost nothing", async () => {
    await send("hi");
    getChatStore(PID).setState({ mode: "autopilot" });
    (inferRoundStreaming as Any).mockImplementationOnce(async (body: Any, onDelta: Any) => {
      onDelta({ kind: "text", text: "Cutting them now." });
      return {
        kind: "error",
        error_code: "provider_unavailable",
        error: "down",
        final_text: "",
        pending_calls: [],
        finish_reason: "",
        usage: { credits: 0 },
        provider_snapshot: {},
        history_mode: body.history_mode,
      };
    });
    await send("cut the silences");
    expect(chat().streaming).toBe(true);
    await chat().stop();
    await send("and now?");
    expect(carries(h.bodies.at(-1), "cut the silences")).toBe(true);
  });
});

// The real transport against a stubbed server: only the transport knows whether the server may have the request.
describe("a Stop while the transport tries a request again", () => {
  const answer = (result: object) =>
    new Response(`event: result\ndata: ${JSON.stringify(result)}\n\n`, {
      headers: { "Content-Type": "text/event-stream" },
    });
  const ok = () => answer({ kind: "text", final_text: "ok", usage: {}, history_mode: "client" });
  const lostReply = (): Response => {
    throw new TypeError("Failed to fetch");
  };
  const gatewayTimeout = () => new Response("gateway timeout", { status: 504 });
  const busy = () =>
    new Response(JSON.stringify({ detail: { error: "account_busy", retry_after_s: 30 } }), {
      status: 429,
    });
  const tooLongForFree = () =>
    answer({
      kind: "error",
      error_code: "context_too_long",
      error: "too long",
      final_text: "",
      pending_calls: [],
      finish_reason: "",
      usage: { credits: 0 },
      provider_snapshot: {},
      history_mode: "client",
    });

  afterEach(() => vi.unstubAllGlobals());

  it.each([
    { when: "its reply was lost and the retry met a busy server", replies: [lostReply, busy] },
    {
      when: "a gateway timed out and the retry met a busy server",
      replies: [gatewayTimeout, busy],
    },
    {
      when: "its reply was lost and the retry was refused for free",
      replies: [lostReply, tooLongForFree],
    },
    { when: "its reply was lost and the retry had not gone yet", replies: [lostReply] },
    { when: "only a busy server answered", replies: [busy], unsent: true },
  ])("after $when, the model keeps the message unless the server cannot have it", async (row) => {
    await send("hi");
    const real = await vi.importActual<typeof import("../agent/api")>("../agent/api");
    (inferRoundStreaming as Any).mockImplementation(real.inferRoundStreaming);
    const sent: unknown[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init: RequestInit) => {
        sent.push(JSON.parse(String(init.body)));
        return (row.replies[sent.length - 1] ?? ok)();
      }),
    );
    let compacting = false;
    const compaction = held();
    if (row.replies.includes(tooLongForFree))
      (compactConversation as Any).mockImplementationOnce(async () => {
        compacting = true;
        await compaction.promise;
        throw stoppedError();
      });
    const stopped = chat().send("cut the silences");
    await vi.waitFor(
      () => {
        const waiting = compacting || useLiveWait.getState().round?.note;
        expect(sent.length === row.replies.length && waiting).toBeTruthy();
      },
      { timeout: 4_000, interval: 10 },
    );
    await chat().stop();
    compaction.open();
    await stopped;
    await settle();
    await send("and now?");
    expect(sent).toHaveLength(row.replies.length + 1);
    expect(carries(sent.at(-1), "cut the silences")).toBe(!row.unsent);
  });
});
