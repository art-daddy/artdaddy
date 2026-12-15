// read_file on "chat" reads the WHOLE conversation, the compacted part included (art-daddy/backlog#229): a message from
// before a compaction is found and read, the summary the agent reads now is there where it was made, and a result the
// compaction cleared reads as it first came back. From the chat file on disk, and from the live chat the call came from.
import { afterEach, describe, expect, it } from "vitest";

import { COMPACTION_PART, type CompactionPart } from "../../agent/compaction";
import type { AgentEditCall } from "../../api/agentEvents";
import type { TranscriptRequest } from "../../api/types";
import { disposeChatStore, getChatStore } from "../../store/chat";
import { mapRequests } from "../../store/chatTranscript";
import { SESSION_REL } from "../../store/transcriptFile";
import { ProjectDisk } from "../../test/projectDisk";
import { agentToolContext } from "../agentStore";
import type { ClientToolContext } from "../context";
import { joinPath, ProjectStoreAccess } from "../store";
import { readFileTool } from "./readFile";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

const DIR = "D:/Projects/p1";
const runner = { run: async () => ({ code: 0, stdout: "", stderr: "" }) };

const SUMMARY = "Goal: a 30-second teaser. Done: the intro trimmed to 4 s.";
const summary: CompactionPart = {
  kind: COMPACTION_PART,
  id: "s1",
  method: "summary",
  trigger: "auto",
  // The first look's output is no longer sent: the agent gets a stub in its place.
  cleared: ["c0"],
  summary_text: SUMMARY,
  before_tokens: 210_000,
  after_tokens: 40_000,
};

/** A chat whose first two messages are summarised: the summary was made in the third, which is sent in full. */
const requests = (): TranscriptRequest[] => [
  {
    id: "t0",
    message: {
      text: "Make the intro punchy and keep the drone shot of the harbour.",
      attachments: [{ path: "doc_0123456789ab", kind: "document", caption: "brief.pdf" }],
    },
    response: [
      { kind: "tool_call", call_id: "c0", name: "get_timeline", args: { detail: "full" } },
      {
        kind: "tool_result",
        call_id: "c0",
        name: "get_timeline",
        model_result: { ok: true, clips: [{ id: "clip_drone_harbour", timeline_in: 0 }] },
      },
      { kind: "text", text: "The drone shot is clip_drone_harbour." },
    ],
    checkpoint: {},
  },
  {
    id: "t1",
    message: { text: "The voiceover is ready (media_v2).", attachments: [], from_app: true },
    response: [{ kind: "text", text: "Noted." }],
    checkpoint: {},
  },
  {
    id: "t2",
    message: { text: "Tighten it.", attachments: [] },
    response: [summary, { kind: "text", text: "Trimmed." }],
    checkpoint: {},
  },
  {
    id: "t3",
    message: { text: "Add captions.", attachments: [] },
    response: [{ kind: "text", text: "Adding." }],
    checkpoint: {},
  },
];

/** A project whose open chat file holds `reqs`, under the chat id `id`. */
function projectWithChat(reqs: TranscriptRequest[], id = "chat-1"): ProjectStoreAccess {
  const disk = new ProjectDisk();
  disk.put(
    joinPath(DIR, SESSION_REL),
    JSON.stringify({ version: 1, id, requests: reqs, provider_snapshot: null, session: null }),
  );
  return new ProjectStoreAccess(DIR, disk);
}

/** The context of an agent's call: the in-app chat `chat` of project p1 when given, else no call's labels. */
function ctxOf(store: ProjectStoreAccess, chat?: string): ClientToolContext {
  const call: AgentEditCall | undefined = chat
    ? {
        tool: "read_file",
        callId: "call-9",
        labels: {
          surface: "app",
          model: "gpt-6-luna",
          project_id: "p1",
          transcript_id: chat,
          generation: 0,
        },
      }
    : undefined;
  return { ...agentToolContext({ store, runner }, undefined, undefined, call), surface: "app" };
}

const read = async (ctx: ClientToolContext, args: Record<string, unknown>): Promise<Any> =>
  readFileTool({ path: "chat", ...args }, ctx);

afterEach(() => disposeChatStore("p1"));

describe("read_file on the chat: the whole conversation, the compacted part included", () => {
  it("finds and reads a message from before a compaction, marked as summarised", async () => {
    const ctx = ctxOf(projectWithChat(requests()));
    const found = await read(ctx, { find: "drone shot" });
    expect(found).toMatchObject({ ok: true, kind: "chat", source: "chat" });
    expect(found.matches).toBeGreaterThanOrEqual(1);
    expect(String(found.content)).toContain("keep the drone shot of the harbour");

    const whole = String((await read(ctx, {})).content);
    const at = (text: string) => whole.indexOf(text);
    expect(whole).toMatch(
      /=== Message 1: the person \(before the summary[^)]*\) ===\n[^\n]*Make the intro punchy/,
    );
    expect(whole).toContain("[attached document: brief.pdf (doc_0123456789ab)]");
    // The app's own message is not the person's, before the summary or after.
    expect(whole).toMatch(/=== Message 2: the app \(before the summary[^)]*\) ===/);
    // The summary the agent reads now, where it was made: after the messages it stands for, before the ones sent in full.
    expect(at(SUMMARY)).toBeGreaterThan(at("Make the intro punchy"));
    expect(at(SUMMARY)).toBeLessThan(at("Add captions."));
    expect(whole).toMatch(/=== Message 3: the person ===\n[^\n]*Tighten it\./);
    expect(whole).toMatch(/=== Message 4: the person ===\n[^\n]*Add captions\./);
  });

  it("reads a result the compaction cleared as it first came back, never the stub sent in its place", async () => {
    const found = await read(ctxOf(projectWithChat(requests())), { find: "clip_drone_harbour" });
    expect(found.ok).toBe(true);
    expect(found.matches).toBeGreaterThanOrEqual(2); // the result's own line, and the reply naming it
    const whole = String((await read(ctxOf(projectWithChat(requests())), {})).content);
    expect(whole).toContain('"id": "clip_drone_harbour"');
    expect(whole).not.toContain("cleared to save room");
  });

  it("reads the live chat the call came from, with a turn not yet on disk", async () => {
    const store = projectWithChat(requests().slice(0, 1));
    getChatStore("p1").setState({ transcriptId: "chat-1", turns: mapRequests(requests()) });
    const whole = String((await read(ctxOf(store, "chat-1"), {})).content);
    expect(whole).toContain("keep the drone shot of the harbour");
    expect(whole).toContain(SUMMARY);
    expect(whole).toContain("Add captions.");
  });

  it("never reads another chat's file as this one", async () => {
    const r = await read(ctxOf(projectWithChat(requests(), "chat-other"), "chat-1"), {});
    expect(r.ok).toBe(false);
    expect(String(r.error)).toMatch(/could not be read/);
  });

  // art-daddy/backlog#80: a file is named by its ref and its own name, whether the chat is the app's or one an earlier
  // version saved with a linked file's full path.
  it("names each attached file by its ref and its own name, never by where it is", async () => {
    const [first] = requests();
    const chat: TranscriptRequest[] = [
      {
        ...first,
        message: {
          text: "Use these.",
          attachments: [
            { path: "media_5e2b8c1f9a07", kind: "video", caption: "take 2.mov" },
            {
              path: "C:/Users/user/Asha Verma/Private/beach day.mp4",
              kind: "video",
              caption: "beach day.mp4",
            },
          ],
        },
      },
    ];
    const whole = String((await read(ctxOf(projectWithChat(chat)), {})).content);
    expect(whole).toContain("[attached video: take 2.mov (media_5e2b8c1f9a07)]");
    expect(whole).toContain("[attached video: beach day.mp4]");
    for (const folder of ["Users", "Asha Verma", "Private"]) expect(whole).not.toContain(folder);
  });
});
