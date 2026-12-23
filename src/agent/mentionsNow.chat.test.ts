// An @mentioned clip, end to end (art-daddy/backlog#1044). A mention names a clip, never a frame range: the person mentions
// a clip, may move, trim or delete it before they press Send, and the REAL chat store must tell the agent where that clip is
// when the message goes, or that it is gone, never the frames it had when it was mentioned. What is asserted is what leaves
// the app: the first round's text, the chat sent again with the next message, and the chat as it is saved and reopened.
import { beforeEach, describe, expect, it, vi } from "vitest";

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

import { inferRoundStreaming } from "./api";
import { disposeChatStore, getChatStore, resetHistoryModeSupport } from "../store/chat";
import { buildRequests, mapRequests, requestsForHistory } from "../store/chatTranscript";
import { useEditor } from "../store/editor";
import { loadClientSession } from "../store/transcriptFile";
import { buildClipMention, buildGapMention } from "../timeline/mentions";
import type { Clip } from "../timeline/model";
import { ProjectDisk } from "../test/projectDisk";
import { INTERNAL_DIR, joinPath, ProjectStoreAccess } from "../tools/store";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

const PID = "p-mention";
const PROJECT = "C:/ArtDaddy/projects/p-mention";
const chat = () => getChatStore(PID).getState();
const tick = () => new Promise((r) => setTimeout(r, 0));
const promptOf = (body: unknown): string => String((body as Any)?.round_input?.user_text ?? "");

const CONTEXT_LEAD =
  "Editor context the user attached to THIS message - treat these refs as the subject of the request (FRAMES; " +
  "ranges are half-open, end exclusive):";

let disk: ProjectDisk;

/** Clips on track v1, each [id, timeline_in, timeline_out], with its own file in the library. */
const clipsOf = (clips: [string, number, number][]): Clip[] =>
  clips.map(
    ([id, tin, tout]) =>
      ({
        id,
        media_ref: `library/${id}.mp4`,
        timeline_in: tin,
        timeline_out: tout,
      }) as unknown as Clip,
  );

/** The project's timeline as the editor saved it, one video track v1. */
function saveTimeline(clips: [string, number, number][]): Clip[] {
  const made = clipsOf(clips);
  disk.put(
    joinPath(PROJECT, INTERNAL_DIR, "timeline.json"),
    JSON.stringify({
      units: "frames",
      canvas: { width: 1920, height: 1080, fps: 30 },
      tracks: [{ id: "v1", kind: "video", z: 0, clips: made }],
    }),
  );
  return made;
}

/** The person right-clicks the clip on v1 and adds it to the chat. */
const mention = (clips: Clip[], id: string): void =>
  chat().addMention(
    buildClipMention(
      clips.find((c) => c.id === id)!,
      "v1",
    ),
  );

async function send(text: string): Promise<void> {
  const before = h.bodies.length;
  await chat().send(text);
  for (let i = 0; i < 5; i++) await tick();
  // Guard the guard: a send that silently did nothing would make every check below pass.
  expect(h.bodies.length, `"${text}" never reached the server`).toBeGreaterThan(before);
}

beforeEach(async () => {
  vi.clearAllMocks();
  h.bodies.length = 0;
  resetHistoryModeSupport();
  disk = new ProjectDisk();
  h.store = new ProjectStoreAccess(PROJECT, disk);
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

describe("a clip @mentioned and then changed before the message goes", () => {
  it("moved: the agent is told where the clip is now, the same in every later round and after a reopen", async () => {
    mention(
      saveTimeline([
        ["talk", 0, 300],
        ["beach", 300, 450],
      ]),
      "talk",
    );
    // Before sending, the person puts an intro in front: talk now plays at [150, 450).
    saveTimeline([
      ["intro", 0, 150],
      ["talk", 150, 450],
      ["beach", 450, 600],
    ]);

    await send("Split this clip in the middle.");
    const prompt = promptOf(h.bodies[0]);
    expect(prompt).toContain(
      "  - clip talk on track v1: frames [150, 450), source library/talk.mp4 (where it is now: it was at frames " +
        "[0, 300) when it was mentioned and has been moved or trimmed since, so work from these frames)",
    );
    // No line gives the clip its old place as where it is.
    expect(prompt).not.toContain("clip talk on track v1: frames [0, 300)");

    await send("Now make it black and white.");
    const history = (h.bodies.at(-1) as Any).transcript.requests as Any[];
    expect(history[0].message.text).toBe(prompt);
    // Saved and reopened: the chat rebuilds the message the agent got, word for word.
    const reopened = mapRequests(JSON.parse(JSON.stringify(buildRequests(chat().turns))));
    expect(requestsForHistory(reopened)[0].message?.text).toBe(prompt);
  });

  it("deleted: the agent is told it is gone, not the clip that now fills its frames", async () => {
    const before = saveTimeline([
      ["talk", 0, 300],
      ["beach", 300, 450],
    ]);
    mention(before, "talk");
    mention(before, "beach");
    // Before sending, the person deletes beach and drops city where it was.
    saveTimeline([
      ["talk", 0, 300],
      ["city", 300, 450],
    ]);

    await send("Speed these clips up to double speed.");
    expect(promptOf(h.bodies[0])).toBe(
      `Speed these clips up to double speed.\n\n${CONTEXT_LEAD}\n` +
        "  - clip talk on track v1: frames [0, 300), source library/talk.mp4\n" +
        "  - clip beach (source library/beach.mp4) was mentioned but is no longer on the timeline: do not edit " +
        "another clip in its place; change nothing for it, say it is gone and ask what to do",
    );
  });

  it("an empty gap filled before the message goes is not sent as a gap to close", async () => {
    saveTimeline([
      ["talk", 0, 300],
      ["beach", 450, 600],
    ]);
    chat().addMention(buildGapMention("v1", { start: 300, end: 450 }, 30));
    saveTimeline([
      ["talk", 0, 300],
      ["city", 300, 450],
      ["beach", 450, 600],
    ]);

    await send("Close this gap.");
    const prompt = promptOf(h.bodies[0]);
    expect(prompt).toContain(
      "  - gap on track v1: frames [300, 450) were empty when it was mentioned but are not that gap any more",
    );
    expect(prompt).not.toContain("empty frames [300, 450)");
  });
});

describe("a clip @mentioned and left where it is", () => {
  const SENT = `Cut this clip in half.\n\n${CONTEXT_LEAD}\n  - clip talk on track v1: frames [0, 300), source library/talk.mp4`;

  it("goes in the words it always did", async () => {
    mention(
      saveTimeline([
        ["talk", 0, 300],
        ["beach", 300, 450],
      ]),
      "talk",
    );
    await send("Cut this clip in half.");
    expect(promptOf(h.bodies[0])).toBe(SENT);
  });

  it("goes as it was mentioned when the timeline cannot be read", async () => {
    mention(clipsOf([["talk", 0, 300]]), "talk");
    await send("Cut this clip in half.");
    expect(promptOf(h.bodies[0])).toBe(SENT);
  });
});
