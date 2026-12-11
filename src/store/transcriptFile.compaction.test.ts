// What the chat file keeps for the context window beside the session (transcriptFile.ts): the chat's last real count
// against the size of what it measured, so the first message after a reopen is measured as the last one was, and what
// the chat has noted once. Both are read back only in their own shape. And readChatHistory: the whole open chat on
// disk, as read_file reads it.
import { describe, expect, it, vi } from "vitest";

vi.mock("../lib/desktop", () => ({ storeForProject: vi.fn() }));

import { COMPACTION_PART, type CompactionPart } from "../agent/compaction";
import type { TranscriptPart } from "../api/types";
import { CHAT_DIR, chatDisk } from "../test/chatDisk";
import { joinPath } from "../tools/store";
import { chatFilePath } from "./chatFiles";
import { buildRequests, chatHistory, type Turn } from "./chatTranscript";
import { JOB_WAKE_LEAD } from "./jobNotes";
import {
  archiveSession,
  loadSession,
  persistSession,
  readArchivedSession,
  readChatHistory,
  SESSION_REL,
  TRANSCRIPT_REL,
  type ClientSession,
} from "./transcriptFile";

const A = "11111111-1111-4111-8111-111111111111";
const OPEN = joinPath(CHAT_DIR, SESSION_REL);
const OLDER_PLACE = joinPath(CHAT_DIR, TRANSCRIPT_REL);
const PUT_AWAY_AT = "2026-12-11T10:00:00.000Z";
const ESTIMATE = { input_tokens: 104_213, units: 98_000 };

function session(extra: Partial<ClientSession> = {}): ClientSession {
  return {
    requests: [
      {
        id: "r1",
        message: { text: "make the intro punchier", attachments: [] },
        response: [{ kind: "text", text: "Done." }],
        undone: false,
      },
    ],
    providerSnapshot: null,
    transcriptId: A,
    session: null,
    ...extra,
  };
}

/** The open chat's file and the put-away copy of it, both holding `fields` beside an empty chat. */
function bothFiles(fields: Record<string, unknown>) {
  const disk = chatDisk();
  const body = JSON.stringify({ version: 1, id: A, requests: [], ...fields });
  disk.fs.files.set(OPEN, body);
  disk.fs.files.set(chatFilePath(CHAT_DIR, A), body);
  return disk;
}

type Part = TranscriptPart;

const say = (text: string): Part => ({ kind: "text", text });

function read(id: string, name: string): Part[] {
  const out = { ok: true, text: `OUT-${id} ${"x".repeat(3_000)}` };
  return [
    { kind: "tool_call", call_id: id, name, args: {}, round: 1 },
    { ...out, kind: "tool_result", call_id: id, name, model_result: out },
  ];
}

function turn(id: string, userText: string, parts: Part[], over: Partial<Turn> = {}): Turn {
  return { id, userText, attachments: [], parts, status: "done", ...over };
}

const summary: CompactionPart = {
  kind: COMPACTION_PART,
  id: "s1",
  method: "summary",
  trigger: "auto",
  cleared: ["c1"],
  summary_text: "Goal: a teaser. Done: the intro.",
  before_tokens: 200_000,
  after_tokens: 40_000,
};

/** A compacted chat: a summary in t2 that cleared a read of t2, and a turn taken back. */
function compactedChat(): Turn[] {
  return [
    turn("t0", "Make a teaser.", [...read("c0", "get_timeline"), say("Looked.")]),
    turn("t1", "use the second take", [say("Switched.")], { undone: true }),
    turn("t2", "Cut the intro.", [
      ...read("c1", "get_timeline"),
      ...read("c2", "get_timeline"),
      summary,
      say("Cut."),
    ]),
    turn("t3", "Add captions.", [say("Adding.")]),
  ];
}

describe("the chat's last real count and what it noted once", () => {
  it("survive a save and a reopen of the open chat", async () => {
    const { fs, store } = chatDisk();
    const saved = session({ estimate: ESTIMATE, marks: { passed_75: true } });
    expect(await persistSession(store, saved)).toBe(true);
    expect((fs.json(OPEN) as Record<string, unknown>).estimate).toEqual(ESTIMATE);
    const back = await loadSession(store);
    expect(back.estimate).toEqual(ESTIMATE);
    expect(back.marks).toEqual({ passed_75: true });
    expect(back.requests).toEqual(saved.requests);
  });

  it("survive putting the chat away and opening it again", async () => {
    const { store } = chatDisk();
    const saved = session({ estimate: ESTIMATE, marks: { passed_75: true } });
    expect(await archiveSession(store, A, saved, PUT_AWAY_AT)).toBe(true);
    const back = await readArchivedSession(store, A);
    expect(back?.estimate).toEqual(ESTIMATE);
    expect(back?.marks).toEqual({ passed_75: true });
    expect(back?.requests).toEqual(saved.requests);
  });

  it("are not written for a chat that has neither, and such a file reads as before", async () => {
    const none: Partial<ClientSession>[] = [{}, { estimate: null, marks: null }];
    for (const extra of none) {
      const { fs, store } = chatDisk();
      await persistSession(store, session(extra));
      const written = fs.json(OPEN) as Record<string, unknown>;
      expect(written).not.toHaveProperty("estimate");
      expect(written).not.toHaveProperty("marks");
      expect(await loadSession(store)).toStrictEqual({
        requests: session().requests,
        providerSnapshot: null,
        transcriptId: A,
        session: null,
      });
    }
  });

  it.each<[string, unknown]>([
    ["no count", { units: 98_000 }],
    ["no units", { input_tokens: 104_213 }],
    ["a count of nothing", { input_tokens: 0, units: 98_000 }],
    ["units of nothing", { input_tokens: 104_213, units: 0 }],
    ["a count below nothing", { input_tokens: -5, units: 98_000 }],
    ["units below nothing", { input_tokens: 104_213, units: -1 }],
    ["numbers written as words", { input_tokens: "104213", units: "98000" }],
    ["a count written as a word", { input_tokens: "104213", units: 98_000 }],
    ["a list", [104_213, 98_000]],
    ["a bare number", 104_213],
    ["a word", "104213/98000"],
    ["null", null],
  ])(
    "drops a count that does not read, in the open chat and a put-away one: %s",
    async (_what, estimate) => {
      const { store } = bothFiles({ estimate });
      expect(await loadSession(store)).not.toHaveProperty("estimate");
      expect(await readArchivedSession(store, A)).not.toHaveProperty("estimate");
    },
  );

  it("keeps only the two numbers of a count that reads", async () => {
    const { store } = bothFiles({ estimate: { ...ESTIMATE, scale: 9, note: "made up" } });
    expect((await loadSession(store)).estimate).toStrictEqual(ESTIMATE);
    expect((await readArchivedSession(store, A))?.estimate).toStrictEqual(ESTIMATE);
  });

  it.each<[string, unknown]>([
    ["not yet", { passed_75: false }],
    ["yes written as a word", { passed_75: "true" }],
    ["yes written as a number", { passed_75: 1 }],
    ["nothing noted", {}],
    ["a bare yes", true],
    ["a list", ["passed_75"]],
    ["null", null],
  ])(
    "drops marks that do not read, in the open chat and a put-away one: %s",
    async (_what, marks) => {
      const { store } = bothFiles({ marks });
      expect(await loadSession(store)).not.toHaveProperty("marks");
      expect(await readArchivedSession(store, A)).not.toHaveProperty("marks");
    },
  );

  it("keeps only the mark it knows", async () => {
    const { store } = bothFiles({ marks: { passed_75: true, passed_90: true } });
    expect((await loadSession(store)).marks).toStrictEqual({ passed_75: true });
    expect((await readArchivedSession(store, A))?.marks).toStrictEqual({ passed_75: true });
  });
});

describe("readChatHistory: the whole open chat on disk, as read_file reads it", () => {
  it("is the chat in the file, oldest first, with the compacted turns and the cleared outputs", async () => {
    const turns = compactedChat();
    const { fs, store } = chatDisk();
    await persistSession(store, session({ requests: buildRequests(turns) }));
    const writes = fs.writes.length;

    const history = await readChatHistory(store);
    expect(history).toEqual(chatHistory(turns));
    expect(history.filter((e) => e.compacted).map((e) => e.turn_id)).toEqual([
      "t0",
      "t0",
      "t0",
      "t0",
    ]);
    expect(history.find((e) => e.role === "result" && e.call_id === "c1")?.text).toContain(
      "OUT-c1",
    );
    expect(history.find((e) => e.role === "summary")?.text).toBe(summary.summary_text);
    // It reads; it never writes.
    expect(fs.writes).toHaveLength(writes);
  });

  it("reads a chat still kept in the older place", async () => {
    const turns = compactedChat();
    const { fs, store } = chatDisk();
    fs.files.set(OLDER_PLACE, JSON.stringify({ requests: buildRequests(turns) }));
    expect(await readChatHistory(store)).toEqual(chatHistory(turns));
  });

  it("is empty for a project with no chat yet", async () => {
    const { store } = chatDisk();
    expect(await readChatHistory(store)).toEqual([]);
  });

  // BUG (chatTranscript.ts, buildRequests line 124 and mapRequests line 91): a turn's `system` flag is never written to
  // the chat file nor read back. read_file's chat input always reads the file, so every message the app wrote (a
  // finished job's note) is given as one the person typed. This fails until the flag is saved and read back.
  it("gives a message the app wrote as the app's", async () => {
    const turns = [
      turn("t0", "Make a teaser.", [say("Ok.")]),
      turn("t1", `${JOB_WAKE_LEAD}\n- the voiceover is ready (media_v2)`, [say("Noted.")], {
        system: true,
      }),
    ];
    const { store } = chatDisk();
    await persistSession(store, session({ requests: buildRequests(turns) }));
    const history = await readChatHistory(store);
    expect(history.filter((e) => e.role !== "reply").map((e) => [e.turn_id, e.role])).toEqual([
      ["t0", "user"],
      ["t1", "app"],
    ]);
  });
});
