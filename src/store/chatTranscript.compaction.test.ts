// requestsForHistory, requestsForCompaction and chatHistory once a chat can hold compactions (agent/compaction.ts). A
// chat that never held one is sent byte for byte as it was before compaction existed: the freeze below runs the code of
// c9f79d60 beside today's, over a corpus of every kind of turn and over any chat fast-check makes.
import fc from "fast-check";
import { describe, expect, it } from "vitest";

import { attachmentRef } from "../agent/attachmentRef";
import { composeModelText } from "../agent/compose";
import {
  CHAT_POINTER,
  COMPACTION_PART,
  LEAD_HEAD,
  clearedNote,
  type CompactionPart,
} from "../agent/compaction";
import type { TranscriptPart, TranscriptRequest } from "../api/types";
import {
  buildGapMention,
  buildMediaMention,
  buildPlayheadMention,
  buildRangeMention,
  type Mention,
} from "../timeline/mentions";
import type { Timeline } from "../timeline/model";
import {
  buildRequests,
  chatHistory,
  mapRequests,
  requestsForCompaction,
  requestsForHistory,
  type Turn,
  type TurnStatus,
} from "./chatTranscript";
import { JOB_WAKE_LEAD } from "./jobNotes";

// ── The code as it was before compaction: src/store/chatTranscript.ts at c9f79d60, names prefixed `old`. ─────────────
// Never edit these to make a test pass: they are what a chat without a compaction must still be sent as.

const oldUnfinished = (s: TurnStatus) =>
  s === "streaming" || s === "awaiting" || s === "interrupted";

function oldBuildRequests(turns: Turn[]): TranscriptRequest[] {
  return turns.map((t) => ({
    id: t.id,
    message: {
      text: t.userText,
      attachments: t.attachments.map((a) => ({
        path: a.path,
        kind: a.kind ?? undefined,
        caption: a.caption ?? undefined,
      })),
      // Saved because the model's message is rebuilt from them on every later round, also after
      // a reload; a turn that lost them would show the model different words than it got.
      ...(t.mentions?.length ? { mentions: t.mentions } : {}),
      ...(t.timelineChanged ? { timeline_changed: true } : {}),
      ...(t.stateBlock ? { state_block: t.stateBlock } : {}),
      ...(t.importNote ? { import_note: t.importNote } : {}),
    },
    response: t.parts.filter((p) => !p.partial),
    checkpoint: {
      timeline: t.checkpoint ?? undefined,
      timeline_after: t.timelineAfter ?? undefined,
    },
    undone: t.undone ?? false,
    ...(oldUnfinished(t.status) ? { unfinished: true } : {}),
  }));
}

function oldRequestsForHistory(turns: Turn[]): TranscriptRequest[] {
  return oldBuildRequests(turns).map(
    ({ checkpoint: _checkpoint, unfinished: _unfinished, ...rest }, i) => ({
      ...rest,
      message: {
        text: composeModelText(turns[i].userText, turns[i].attachments, turns[i].mentions ?? [], {
          timelineChanged: turns[i].timelineChanged,
          stateBlock: turns[i].stateBlock,
          importNote: turns[i].importNote,
        }),
        attachments: rest.message?.attachments,
      },
    }),
  );
}

// ── Chats, built from the parts the agent loop writes (loop.ts) ──────────────────────────────────────────────────────

type Part = TranscriptPart;

const STATE = '[Project state - read for you by the app just now]\n{"clips":4,"tracks":2}';
const IMPORT_NOTE =
  "[Imports in progress - read for you by the app just now: 1 file is not in the library yet: big_1.mp4.]";
const CLIP: Mention = {
  kind: "clip",
  clipId: "v1_3",
  trackId: "v1",
  startFrame: 90,
  endFrame: 180,
  source: "media_m1",
};
const MENTIONS: Mention[] = [
  buildPlayheadMention(120, 30),
  buildRangeMention(30, 60, 30),
  CLIP,
  buildMediaMention("media_m1", "interview.mp4", "video"),
  buildGapMention("v1", { start: 300, end: 330 }, 30),
];

const timeline = (label: string): Timeline =>
  ({ fps: 30, tracks: [{ id: "v1", clips: [{ id: label }] }] }) as unknown as Timeline;

function callPart(id: string, name: string, args: Record<string, unknown> = {}): Part {
  return { kind: "tool_call", call_id: id, name, args, round: 1 };
}

/** A tool's answer as the loop writes it: the result spread for the chat, whole under model_result, and the pictures the
 *  model was shown. */
function answer(id: string, name: string, out: Record<string, unknown>, frames = 0): Part {
  return {
    ...out,
    kind: "tool_result",
    call_id: id,
    name,
    model_result: out,
    ...(frames
      ? {
          frame_refs: Array.from({ length: frames }, (_, i) => ({
            path: `internals/cache/frames/${id}_${i}.jpg`,
            caption: `@${i}s`,
          })),
        }
      : {}),
  };
}

/** A call and its successful answer, whose output starts with OUT-<id>. */
function read(
  id: string,
  name: string,
  args: Record<string, unknown> = {},
  size = 3_000,
  frames = 0,
): Part[] {
  return [
    callPart(id, name, args),
    answer(id, name, { ok: true, text: `OUT-${id} ${"x".repeat(size)}` }, frames),
  ];
}

const say = (text: string): Part => ({ kind: "text", text });

function turn(id: string, userText: string, parts: Part[], over: Partial<Turn> = {}): Turn {
  return { id, userText, attachments: [], parts, status: "done", ...over };
}

function summaryPart(id: string, over: Partial<CompactionPart> = {}): CompactionPart {
  return {
    kind: COMPACTION_PART,
    id,
    method: "summary",
    trigger: "auto",
    cleared: [],
    summary_text: `Goal: a teaser (summary ${id}).`,
    before_tokens: 200_000,
    after_tokens: 40_000,
    ...over,
  };
}

function clearingPart(
  id: string,
  cleared: string[],
  over: Partial<CompactionPart> = {},
): CompactionPart {
  return {
    kind: COMPACTION_PART,
    id,
    method: "cleared",
    trigger: "auto",
    cleared,
    before_tokens: 200_000,
    after_tokens: 150_000,
    ...over,
  };
}

const withoutCompactions = (turns: Turn[]): Turn[] =>
  turns.map((t) => ({ ...t, parts: t.parts.filter((p) => p.kind !== COMPACTION_PART) }));

/** A chat with everything a turn can carry that its history is built from. */
function everything(): Turn[] {
  return [
    turn(
      "t0",
      "Cut here, and keep her voice above the music",
      [
        {
          kind: "reasoning_item",
          id: "rs_0",
          encrypted_content: `gAAAAB${"Q".repeat(40)}`,
          round: 1,
        },
        ...read("c0", "get_timeline", {}, 3_000, 2),
        { kind: "text", text: "half a sen", partial: true },
        say("Cut."),
      ],
      {
        attachments: [
          { path: "library/media_m1.mp4", kind: "video", caption: "interview" },
          { path: "library/notes.txt", kind: null, caption: null },
        ],
        mentions: MENTIONS,
        stateBlock: STATE,
        importNote: IMPORT_NOTE,
        checkpoint: timeline("before"),
        timelineAfter: timeline("after"),
      },
    ),
    turn("t1", `${JOB_WAKE_LEAD}\n- the voiceover is ready (media_v2)`, [say("Noted.")], {
      system: true,
    }),
    turn("t2", "use the second take", read("c2", "inspect_media", { media_ref: "m2" }, 500, 1), {
      undone: true,
      checkpoint: timeline("t2"),
    }),
    turn(
      "t3",
      "look again",
      [
        callPart("c3", "inspect_media", { media_ref: "m1" }),
        {
          ...answer("c3", "inspect_media", { ok: true, text: "two frames" }),
          frame_refs: [
            { path: "internals/cache/frames/c3_0.jpg", refused: true },
            { path: "internals/cache/frames/c3_1.jpg", caption: "@1s" },
          ],
        },
        callPart("c4", "get_transcript", { media_ref: "m1" }),
        // An older chat's answer: the tool's fields on the part itself, no model_result.
        {
          kind: "tool_result",
          call_id: "c4",
          name: "get_transcript",
          ok: false,
          error: "timed out",
        },
        { kind: "error", error: "The connection was interrupted.", code: "network" },
      ],
      { status: "error", timelineChanged: true },
    ),
    turn("t4", "", [say("Working on it")], { status: "streaming" }),
    turn("t5", "and now?", [], { status: "awaiting", mentions: [] }),
    turn("t6", "go on", [{ kind: "text", text: "only a fragment", partial: true }], {
      status: "interrupted",
      timelineChanged: true,
      stateBlock: STATE,
    }),
  ];
}

// Any chat without a compaction part: what the freeze runs over.
const anyMention = fc.constantFrom(...MENTIONS);
const anyArgs = fc.dictionary(fc.string({ maxLength: 4 }), fc.jsonValue({ maxDepth: 1 }), {
  maxKeys: 3,
});
const anyPart = fc.oneof(
  fc.record({ kind: fc.constant("text"), text: fc.string({ maxLength: 12 }) }),
  fc.record({
    kind: fc.constant("text"),
    text: fc.string({ maxLength: 12 }),
    partial: fc.constant(true),
  }),
  fc.record({ kind: fc.constant("reasoning"), text: fc.string({ maxLength: 12 }) }),
  fc.record({
    kind: fc.constant("reasoning_item"),
    id: fc.string({ maxLength: 6 }),
    encrypted_content: fc.base64String({ maxLength: 24 }),
    round: fc.nat(9),
  }),
  fc.record({
    kind: fc.constant("tool_call"),
    call_id: fc.constantFrom("c1", "c2", "c3"),
    name: fc.constantFrom("get_timeline", "add_clips", "read_file", "video_ask"),
    args: anyArgs,
    round: fc.nat(9),
  }),
  fc.record(
    {
      kind: fc.constant("tool_result"),
      call_id: fc.constantFrom("c1", "c2", "c3"),
      name: fc.constantFrom("get_timeline", "add_clips", "read_file"),
      ok: fc.boolean(),
      model_result: anyArgs,
      frame_refs: fc.array(
        fc.record({ path: fc.string({ maxLength: 8 }), refused: fc.boolean() }),
        { maxLength: 2 },
      ),
    },
    { requiredKeys: ["kind", "call_id", "name"] },
  ),
  fc.record({
    kind: fc.constant("error"),
    error: fc.string({ maxLength: 12 }),
    code: fc.constantFrom("network", "provider_timeout"),
  }),
) as fc.Arbitrary<Part>;
const anyTurn = fc.record({
  userText: fc.string({ maxLength: 20 }),
  attachments: fc.array(
    fc.record({
      path: fc.string({ maxLength: 10 }),
      kind: fc.option(fc.constantFrom("video", "image", "audio"), { nil: null }),
      caption: fc.option(fc.string({ maxLength: 8 }), { nil: null }),
    }),
    { maxLength: 2 },
  ),
  mentions: fc.option(fc.array(anyMention, { maxLength: 2 }), { nil: undefined }),
  parts: fc.array(anyPart, { maxLength: 5 }),
  status: fc.constantFrom<TurnStatus>("streaming", "awaiting", "done", "error", "interrupted"),
  system: fc.option(fc.boolean(), { nil: undefined }),
  undone: fc.option(fc.boolean(), { nil: undefined }),
  timelineChanged: fc.option(fc.boolean(), { nil: undefined }),
  stateBlock: fc.option(fc.string({ maxLength: 20 }), { nil: undefined }),
  importNote: fc.option(fc.string({ maxLength: 20 }), { nil: undefined }),
  checkpoint: fc.option(fc.constant(timeline("cp")), { nil: null }),
  timelineAfter: fc.option(fc.constant(timeline("after")), { nil: undefined }),
});
const anyPlainChat = fc
  .array(anyTurn, { maxLength: 6 })
  .map((specs) => specs.map((s, i): Turn => ({ id: `t${i}`, ...s })));

describe("a chat that never held a compaction is sent exactly as before", () => {
  // One deliberate change since c9f79d60 (art-daddy/backlog#80): an attachment is sent by its ref and its own name, never
  // by where the file is (agent/attachmentRef.ts). The old code is handed the attachments as the app holds them now, so
  // everything else is still compared byte for byte.
  const asHeldNow = (turns: Turn[]): Turn[] =>
    turns.map((t) => ({
      ...t,
      attachments: t.attachments.map((a) => ({
        ...a,
        path: attachmentRef(a.path) ?? "",
        caption: attachmentRef(a.caption) ?? null,
      })),
    }));

  it("byte for byte, for every kind of turn the history is built from", () => {
    const chat = everything();
    const cases = [chat, [], ...chat.map((t) => [t]), chat.slice(0, 3), chat.slice(3)];
    for (const turns of cases)
      expect(JSON.stringify(requestsForHistory(turns))).toBe(
        JSON.stringify(oldRequestsForHistory(asHeldNow(turns))),
      );
  });

  it("byte for byte, for any chat", () => {
    fc.assert(
      fc.property(anyPlainChat, (turns) => {
        expect(JSON.stringify(requestsForHistory(turns))).toBe(
          JSON.stringify(oldRequestsForHistory(asHeldNow(turns))),
        );
      }),
      { numRuns: 300 },
    );
  });
});

describe("requestsForHistory with a compaction", () => {
  const s1 = summaryPart("s1", {
    summary_text: "Goal: a 60-second teaser.\nDone: the intro (clip v1_3).",
    cleared: ["c2"],
  });
  // The summary is made in t2, whose first read of the timeline was stale by then (a second read followed it).
  const chat = (): Turn[] => [
    turn("t0", "Make a teaser.", [...read("c0", "get_timeline"), say("Looked.")]),
    turn("t1", "Tighten it.", [...read("c1", "inspect_media", { media_ref: "m1" }), say("Done.")]),
    turn("t2", "Now the ending.", [
      ...read("c2", "get_timeline", {}, 3_000, 2),
      ...read("c2b", "get_timeline", {}, 500),
      s1,
      say("Carrying on."),
    ]),
    turn("t3", "Export it.", [...read("c3", "get_timeline"), say("Exported.")]),
  ];

  it("sends the summary as the opening message, then the turn it was made in and every later one in full", () => {
    const sent = requestsForHistory(chat());
    expect(sent.map((r) => r.id)).toEqual(["compaction-s1", "t2", "t3"]);
    const lead = sent[0];
    expect(lead.message?.text?.startsWith(LEAD_HEAD)).toBe(true);
    expect(lead.message?.text?.endsWith(CHAT_POINTER)).toBe(true);
    expect(lead.message?.text).toContain(s1.summary_text);
    expect(lead.message?.attachments).toEqual([]);
    expect(lead.response).toEqual([]);
    expect(sent[1].message?.text).toBe("Now the ending.");
    const json = JSON.stringify(sent);
    expect(json).not.toContain("OUT-c0");
    expect(json).not.toContain("OUT-c1");
    expect(json).toContain("OUT-c2b");
    expect(json).toContain("OUT-c3");
  });

  it("never sends a compaction part", () => {
    const parts = requestsForHistory(chat()).flatMap((r) => r.response ?? []);
    expect(parts.filter((p) => p.kind === COMPACTION_PART)).toEqual([]);
  });

  it("sends a read it cleared as whether it worked and a note, with no pictures", () => {
    const kept = requestsForHistory(chat())[1];
    const results = (kept.response ?? []).filter((p) => p.kind === "tool_result");
    expect(results.find((p) => p.call_id === "c2")).toStrictEqual({
      kind: "tool_result",
      call_id: "c2",
      name: "get_timeline",
      model_result: { ok: true, cleared: clearedNote("get_timeline") },
    });
    expect(JSON.stringify(kept)).not.toContain("OUT-c2 ");
    expect(JSON.stringify(kept)).not.toContain("frames/c2_");
  });

  it("sends a clearing's chat whole but for what it cleared", () => {
    const turns = [
      turn("t0", "look", [...read("c0", "get_timeline", {}, 3_000, 2), say("Looked.")]),
      turn("t1", "look again", [...read("c1", "get_timeline"), clearingPart("k1", ["c0"])]),
    ];
    const sent = requestsForHistory(turns);
    const before = oldRequestsForHistory(withoutCompactions(turns));
    expect(sent.map((r) => r.id)).toEqual(["t0", "t1"]);
    expect(sent[1]).toEqual(before[1]);
    expect(sent[0].message).toEqual(before[0].message);
    expect(sent[0].response?.map((p) => p.kind)).toEqual(before[0].response?.map((p) => p.kind));
    expect(sent[0].response?.find((p) => p.kind === "tool_result")).toStrictEqual({
      kind: "tool_result",
      call_id: "c0",
      name: "get_timeline",
      model_result: { ok: true, cleared: clearedNote("get_timeline") },
    });
  });

  it("sends the chat as before once the compaction is taken back, or its turn is, or it does not read", () => {
    const changed = (edit: (t: Turn) => Turn) => chat().map((t) => (t.id === "t2" ? edit(t) : t));
    const compaction = (t: Turn, edit: (p: Part) => Part) => ({
      ...t,
      parts: t.parts.map((p) => (p.kind === COMPACTION_PART ? edit(p) : p)),
    });
    const chats = [
      changed((t) => compaction(t, (p) => ({ ...p, undone: true }))),
      changed((t) => ({ ...t, undone: true })),
      changed((t) => compaction(t, (p) => ({ ...p, summary_text: "  " }))),
      changed((t) => compaction(t, (p) => ({ ...p, method: "squash" }))),
    ];
    for (const turns of chats)
      expect(JSON.stringify(requestsForHistory(turns))).toBe(
        JSON.stringify(oldRequestsForHistory(withoutCompactions(turns))),
      );
  });
});

describe("requestsForCompaction: what a summary is asked for", () => {
  const chat = (): Turn[] => [
    turn("t0", "Cut here", [...read("c0", "get_timeline"), say("Cut.")], {
      mentions: [buildPlayheadMention(120, 30)],
      stateBlock: STATE,
    }),
    turn("t1", `${JOB_WAKE_LEAD}\n- the voiceover is ready (media_v2)`, [say("Noted.")], {
      system: true,
    }),
    turn("t2", "use the second take", [say("Switched.")], { undone: true }),
    // Only an attachment: the person typed nothing.
    turn("t3", "", read("c3", "inspect_media", { media_ref: "m3" }), {
      attachments: [{ path: "library/media_m3.png", kind: "image", caption: "logo" }],
    }),
    turn("t4", "Add captions.", [say("Adding.")]),
    turn("t5", "Then export.", [say("Exporting.")]),
  ];

  it("is every turn before the given one not taken back, with the person's own words beside the model's", () => {
    const sent = requestsForCompaction(chat(), "t4");
    expect(sent.map((r) => r.id)).toEqual(["t0", "t1", "t3"]);
    const [cut, wake, logo] = sent;
    expect(cut.message?.typed).toBe("Cut here");
    // The model's text carries what the app added to the message; the person's words do not.
    expect(cut.message?.text).toContain("playhead: frame 120");
    expect(cut.message?.text).toContain(STATE);
    expect(wake.message?.from_app).toBe(true);
    expect(wake.message).not.toHaveProperty("typed");
    expect(logo.message?.typed).toBe("");
    expect(logo.message?.text).toContain("library/media_m3.png");
    for (const r of [cut, logo]) expect(r.message).not.toHaveProperty("from_app");
  });

  it("is otherwise the history the chat's rounds send, so the provider's cache serves it", () => {
    const turns = chat();
    const rounds = new Map(requestsForHistory(turns).map((r) => [r.id, r]));
    for (const r of requestsForCompaction(turns, "t4")) {
      const { typed: _typed, from_app: _fromApp, ...message } = r.message!;
      expect({ ...r, message }).toEqual(rounds.get(r.id));
    }
  });

  it("starts with the summary in force, marked as the app's, and leaves out the turns it stands for", () => {
    const turns = [
      turn("t0", "Make a teaser.", [...read("c0", "get_timeline"), say("Ok.")]),
      turn("t1", "Tighten it.", [summaryPart("s1"), say("Done.")]),
      turn("t2", "Add captions.", [say("Adding.")]),
      turn("t3", "Export.", [say("Exporting.")]),
    ];
    const sent = requestsForCompaction(turns, "t3");
    expect(sent.map((r) => r.id)).toEqual(["compaction-s1", "t1", "t2"]);
    expect(sent[0].message?.from_app).toBe(true);
    expect(sent[0].message).not.toHaveProperty("typed");
    expect(sent[0].message?.text).toBe(requestsForHistory(turns)[0].message?.text);
    expect(sent[1].message?.typed).toBe("Tighten it.");
    expect(sent[2].message?.typed).toBe("Add captions.");
  });

  it("is empty when the given turn is the first one sent", () => {
    expect(requestsForCompaction(chat(), "t0")).toEqual([]);
  });
});

describe("chatHistory: the whole chat, as read_file reads it", () => {
  const s1 = summaryPart("s1", { summary_text: "Goal: a teaser.", cleared: ["c3a"] });
  const chat = (): Turn[] => [
    turn("t0", "Make a teaser.", [
      { kind: "reasoning_item", id: "rs_0", encrypted_content: "gAAAAB", round: 1 },
      ...read("c0", "get_timeline", { detail: "full" }),
      { kind: "text", text: "half a sen", partial: true },
      say("Looked."),
    ]),
    turn("t1", `${JOB_WAKE_LEAD}\n- the voiceover is ready (media_v2)`, [say("Noted.")], {
      system: true,
    }),
    turn("t2", "use the second take", [say("Switched.")], { undone: true }),
    turn("t3", "Cut the intro.", [
      ...read("c3a", "get_timeline"),
      ...read("c3", "get_timeline", {}, 500),
      s1,
      say("Cut."),
    ]),
    turn("t4", "Add captions.", [clearingPart("k2", ["c3"], { undone: true }), say("Adding.")]),
  ];

  it("lists every message, call, result, reply and summary in order", () => {
    const history = chatHistory(chat());
    expect(history.map((e) => e.n)).toEqual(history.map((_, i) => i + 1));
    expect(history.map((e) => [e.turn_id, e.role])).toEqual([
      ["t0", "user"],
      ["t0", "call"],
      ["t0", "result"],
      ["t0", "reply"],
      ["t1", "app"],
      ["t1", "reply"],
      ["t2", "user"],
      ["t2", "reply"],
      ["t3", "user"],
      ["t3", "call"],
      ["t3", "result"],
      ["t3", "call"],
      ["t3", "result"],
      ["t3", "summary"],
      ["t3", "reply"],
      ["t4", "user"],
      ["t4", "reply"],
    ]);
    expect(history[0]).toMatchObject({ role: "user", text: "Make a teaser." });
    expect(history[1]).toMatchObject({
      tool: "get_timeline",
      call_id: "c0",
      text: JSON.stringify({ detail: "full" }),
    });
    expect(history.find((e) => e.role === "summary")?.text).toBe("Goal: a teaser.");
    expect(JSON.stringify(history)).not.toContain("half a sen");
    expect(JSON.stringify(history)).not.toContain("rs_0");
  });

  it("gives every result as the model first saw it, also one a compaction cleared", () => {
    const turns = chat();
    const original = turns[3].parts.find((p) => p.kind === "tool_result" && p.call_id === "c3a");
    const entry = chatHistory(turns).find((e) => e.role === "result" && e.call_id === "c3a");
    expect(entry?.tool).toBe("get_timeline");
    expect(JSON.parse(entry?.text ?? "null")).toEqual(original?.model_result);
    expect(entry?.text).toContain("OUT-c3a");
  });

  it("marks the turns before the summary compacted, and the turns taken back undone, never both", () => {
    const flags = chatHistory(chat()).map((e) => [
      e.turn_id,
      e.compacted ?? false,
      e.undone ?? false,
    ]);
    for (const [turnId, compacted, undone] of flags) {
      expect(compacted).toBe(turnId === "t0" || turnId === "t1");
      expect(undone).toBe(turnId === "t2");
    }
  });

  it("adds no entry for a compaction taken back, and marks nothing compacted for a clearing", () => {
    expect(chatHistory(chat()).filter((e) => e.role === "summary")).toHaveLength(1);
    const cleared = chatHistory([
      turn("t0", "look", read("c0", "get_timeline")),
      turn("t1", "look again", [...read("c1", "get_timeline"), clearingPart("k1", ["c0"])]),
    ]);
    expect(cleared.filter((e) => e.role === "summary").map((e) => e.turn_id)).toEqual(["t1"]);
    expect(cleared.some((e) => e.compacted)).toBe(false);
    const takenBack = chatHistory([
      turn("t0", "look", read("c0", "get_timeline")),
      turn("t1", "look again", [summaryPart("s1", { undone: true }), say("Ok.")]),
    ]);
    expect(takenBack.some((e) => e.role === "summary" || e.compacted)).toBe(false);
  });
});

// A turn's `system` flag (a message the app wrote, such as a finished job's note) is saved with the chat as `from_app` and
// read back from it; nothing else makes a message the app's. Review of #182, finding 2: the words never decide it, so a
// message the person typed that begins like the app's note, or a file saved before the mark existed, is the person's.
describe("a message the app wrote, once the chat is saved and opened again", () => {
  const reopened = (): Turn[] =>
    mapRequests(
      JSON.parse(
        JSON.stringify(
          buildRequests([
            turn("t0", "Make a teaser.", [...read("c0", "get_timeline"), say("Ok.")]),
            turn("t1", `${JOB_WAKE_LEAD}\n- the voiceover is ready (media_v2)`, [say("Noted.")], {
              system: true,
            }),
            turn("t2", "Add captions.", [say("Adding.")]),
          ]),
        ),
      ),
    );

  it("is never sent to the summary as the person's words", () => {
    const wake = requestsForCompaction(reopened(), "t2").find((r) => r.id === "t1");
    expect(wake?.message?.from_app).toBe(true);
    expect(wake?.message).not.toHaveProperty("typed");
  });

  it("is never guessed from the words: a message saved without the mark is the person's, however it begins", () => {
    const typed = `${JOB_WAKE_LEAD}\nEvery title must stay teal #008080.`;
    const turns = mapRequests(
      JSON.parse(
        JSON.stringify(
          buildRequests([
            turn("t0", typed, [...read("c0", "get_timeline"), say("Noted.")]),
            turn("t1", "Add captions.", [say("Adding.")]),
          ]),
        ),
      ),
    );
    const sent = requestsForCompaction(turns, "t1").find((r) => r.id === "t0");
    expect(sent?.message?.typed).toBe(typed);
    expect(sent?.message).not.toHaveProperty("from_app");
    expect(chatHistory(turns)[0]).toMatchObject({ turn_id: "t0", role: "user", text: typed });
  });

  it("is still the app's in the whole chat", () => {
    const wake = chatHistory(reopened()).find((e) => e.turn_id === "t1" && e.role !== "reply");
    expect(wake?.role).toBe("app");
  });
});
