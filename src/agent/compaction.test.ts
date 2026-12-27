// compaction.ts from the outside: what the model is sent once a chat holds compactions, which old outputs the free step
// clears, how big the next request is, and the facts a compaction keeps. The parts are built as the agent loop writes
// them (loop.ts): a tool call with its round, and a result spread for the chat with what the model saw whole under
// model_result and the frames it was shown.
import fc from "fast-check";
import { describe, expect, it } from "vitest";

import type { TranscriptPart } from "../api/types";
import { buildRequests, requestsForHistory, type Turn } from "../store/chatTranscript";
import {
  BULKY_CHARS,
  CARRY_MAX_CHARS,
  CHAT_POINTER,
  COMPACTION_PART,
  CONTEXT_TOO_LONG,
  DEFAULT_OVERHEAD_TOKENS,
  FRAME_TOKENS,
  LEAD_HEAD,
  PRICE_STEP_TOKENS,
  afterSummaryTokens,
  assumedWindow,
  autoCompactionAllowed,
  carriedRequests,
  clearableReads,
  clearedNote,
  compactionOf,
  contextBreakdown,
  estimateTokens,
  filesRead,
  historyUnits,
  historyView,
  isCalibration,
  isCutReply,
  isHiddenCompaction,
  isTooLongPart,
  keepStreamedText,
  lastAppliedTurn,
  leadText,
  modelLabel,
  parseCompactReply,
  refusalCost,
  refusedForFree,
  refusedWindow,
  requestUnits,
  sessionAfterCompaction,
  sessionAfterUndo,
  stableJson,
  subjectOf,
  tooLongSentence,
  undoableCompaction,
  utf8Length,
  windowReadingOf,
  type Calibration,
  type CompactionPart,
} from "./compaction";
import { PAID_TOOLS } from "./loop";
import { STATE_BLOCK_MARK } from "./stateBlock";
import { MUTATING_TOOLS, READ_ONLY_TOOLS } from "./toolEffect";

type Part = TranscriptPart;

/** The app's own list of the tools that bill the person. */
const isPaid = (tool: string) => PAID_TOOLS.has(tool);

function turn(id: string, parts: Part[], over: Partial<Turn> = {}): Turn {
  return { id, userText: `the words of ${id}`, attachments: [], parts, status: "done", ...over };
}

function call(id: string, name: string, args: Record<string, unknown> = {}): Part {
  return { kind: "tool_call", call_id: id, name, args, round: 1 };
}

/** A tool's answer as the chat keeps it: the result spread for the chat, the same result whole under model_result, and
 *  the frames the model was shown. */
function answer(
  id: string,
  name: string,
  out: Record<string, unknown>,
  frames = 0,
  refused = false,
): Part {
  const frame_refs = Array.from({ length: frames }, (_, i) => ({
    path: `frames/${id}_${i}.jpg`,
    caption: `@${i}s`,
    ...(refused ? { refused: true } : {}),
  }));
  return {
    ...out,
    kind: "tool_result",
    call_id: id,
    name,
    model_result: out,
    ...(frames ? { frame_refs } : {}),
  };
}

/** A call and its successful answer, with `size` characters of output (BULKY_CHARS: worth clearing). */
function read(
  id: string,
  name: string,
  args: Record<string, unknown> = {},
  size = BULKY_CHARS,
  frames = 0,
): Part[] {
  return [
    call(id, name, args),
    answer(id, name, { ok: true, text: `output of ${id} ${"x".repeat(size)}` }, frames),
  ];
}

/** A get_timeline read with two pictures. */
const timeline = (id: string) => read(id, "get_timeline", {}, 3 * BULKY_CHARS, 2);

function compaction(
  over: Partial<CompactionPart> & Pick<CompactionPart, "id" | "method">,
): CompactionPart {
  return {
    kind: COMPACTION_PART,
    trigger: "auto",
    cleared: [],
    before_tokens: 231_000,
    after_tokens: 47_000,
    ...(over.method === "summary" ? { summary_text: `Goal: a teaser (summary ${over.id}).` } : {}),
    ...over,
  };
}

describe("compactionOf: a compaction read back from the transcript", () => {
  const raw = (over: Record<string, unknown> = {}) => ({
    kind: "compaction",
    id: "k1",
    method: "cleared",
    cleared: [],
    ...over,
  });

  it("reads a well-formed part, giving a missing trigger or token count a safe value", () => {
    expect(compactionOf(raw({ cleared: ["c1", "c2"] }))).toMatchObject({
      id: "k1",
      method: "cleared",
      cleared: ["c1", "c2"],
      trigger: "auto",
      before_tokens: 0,
      after_tokens: 0,
    });
    const timed = raw({ trigger: "manual", before_tokens: 231_000, after_tokens: Infinity });
    expect(compactionOf(timed)).toMatchObject({
      trigger: "manual",
      before_tokens: 231_000,
      after_tokens: 0,
    });
    expect(compactionOf(raw({ trigger: "retry" }))?.trigger).toBe("retry");
    expect(compactionOf(raw({ trigger: "sometime" }))?.trigger).toBe("auto");
    const summary = raw({ method: "summary", summary_text: "Goal: a teaser." });
    expect(compactionOf(summary)).toMatchObject({
      method: "summary",
      summary_text: "Goal: a teaser.",
    });
  });

  const refused: [string, unknown][] = [
    ["a word", "compaction"],
    ["null", null],
    ["a list", [raw()]],
    ["another kind of part", raw({ kind: "text" })],
    ["a part with no id", raw({ id: undefined })],
    ["a part with an empty id", raw({ id: "" })],
    ["a part whose id is a number", raw({ id: 7 })],
    ["an unknown method", raw({ method: "squash" })],
    ["a part with no cleared list", raw({ cleared: undefined })],
    ["a cleared list holding a number", raw({ cleared: ["c1", 2] })],
    ["a summary with no text", raw({ method: "summary" })],
    ["a summary whose text is blank", raw({ method: "summary", summary_text: " \n " })],
    ["a summary whose text is not text", raw({ method: "summary", summary_text: ["Goal"] })],
  ];

  it.each(refused)("is null for %s", (_what, value) => {
    expect(compactionOf(value)).toBeNull();
  });

  it("keeps a known cost, zero included, and drops one that does not read: the line never shows a made-up cost", () => {
    expect(compactionOf(raw({ credits: 0 }))?.credits).toBe(0);
    expect(compactionOf(raw({ credits: 2.5 }))?.credits).toBe(2.5);
    for (const credits of [-1, "2", Number.NaN, Infinity, null]) {
      const c = compactionOf(raw({ credits }));
      expect(c, String(credits)).not.toBeNull();
      expect("credits" in c!, String(credits)).toBe(false);
    }
  });

  it("keeps when it was made, as written, and drops a time that is not text", () => {
    const at = "2026-12-11T13:05:00.000Z";
    expect(compactionOf(raw({ at }))?.at).toBe(at);
    expect("at" in compactionOf(raw({ at: 1_765_458_300_000 }))!).toBe(false);
  });

  it("keeps the files read that name a path in text, and only the fields of each that read", () => {
    const c = compactionOf(
      raw({
        method: "summary",
        summary_text: "Goal: a teaser.",
        files_read: [
          { path: 5, kind: "pdf" },
          { path: "", kind: "pdf" },
          "notes.txt",
          { path: "a.pdf", kind: 5, shown: { pages: 3 } },
          { path: "b.srt", kind: "srt", shown: "cues 1-40" },
        ],
      }),
    );
    expect(c?.files_read).toStrictEqual([
      { path: "a.pdf" },
      { path: "b.srt", kind: "srt", shown: "cues 1-40" },
    ]);
  });

  it("hides a compaction taken back or one that does not read, and shows one in force", () => {
    expect(isHiddenCompaction(raw())).toBe(false);
    expect(isHiddenCompaction(raw({ undone: true }))).toBe(true);
    expect(isHiddenCompaction(raw({ method: "squash" }))).toBe(true);
    expect(isHiddenCompaction({ kind: "text", text: "Done." })).toBe(false);
  });
});

describe("historyView: what the model is sent", () => {
  it("sends a chat that was never compacted exactly as it is", () => {
    const turns = [turn("t0", timeline("c1")), turn("t1", [{ kind: "text", text: "Done." }])];
    const view = historyView(turns);
    expect(view.turns).toBe(turns);
    expect(view.lead).toBeNull();
    expect(view.summary).toBeNull();
    expect(view.keptFrom).toBe(0);
  });

  it("sends the turns before a summary as one opening message, then that turn and every later one", () => {
    const s1 = compaction({
      id: "s1",
      method: "summary",
      summary_text: "Goal: a 60-second teaser.",
    });
    const reply = { kind: "text", text: "Compacted; carrying on." };
    const turns = [
      turn("t0", timeline("c1")),
      turn("t1", [...timeline("c2"), s1, reply]),
      turn("t2", [{ kind: "text", text: "Exported." }]),
    ];
    const view = historyView(turns);
    expect(view.keptFrom).toBe(1);
    expect(view.summary?.id).toBe("s1");
    expect(view.turns.map((t) => [t.id, t.userText])).toEqual([
      ["t1", turns[1].userText],
      ["t2", turns[2].userText],
    ]);
    // The summary's own turn is sent in full, without the compaction record.
    expect(view.turns[0].parts).toEqual([...timeline("c2"), reply]);
    const lead = view.lead!;
    expect(lead.id).toContain("s1");
    expect(turns.map((t) => t.id)).not.toContain(lead.id);
    expect(lead.message?.text).toBe(leadText(view.summary!));
    expect(lead.message?.text).toContain("Goal: a 60-second teaser.");
    expect(lead.message?.attachments).toEqual([]);
    expect(lead.response).toEqual([]);
    expect(JSON.stringify([lead, ...buildRequests(view.turns)])).not.toContain("output of c1");
  });

  it("sends a cleared output as whether the call worked and a note, without its pictures or words", () => {
    const failed = [
      call("c3", "inspect_media", { media_ref: "m1" }),
      answer("c3", "inspect_media", {
        ok: false,
        error: `no such media ${"x".repeat(BULKY_CHARS)}`,
      }),
    ];
    // An older chat's result: the tool's fields on the part itself, no model_result.
    const legacy: Part = {
      kind: "tool_result",
      call_id: "c4",
      name: "get_transcript",
      ok: false,
      error: "timed out",
    };
    const turns = [
      turn("t0", [...timeline("c1"), ...failed, call("c4", "get_transcript"), legacy]),
      turn("t1", [
        ...timeline("c2"),
        compaction({ id: "k1", method: "cleared", cleared: ["c1", "c3", "c4"] }),
      ]),
    ];
    const view = historyView(turns);
    expect(view.lead).toBeNull();
    expect(view.keptFrom).toBe(0);
    const [callC1, c1, callC3, c3, callC4, c4] = view.turns[0].parts;
    expect(c1).toStrictEqual({
      kind: "tool_result",
      call_id: "c1",
      name: "get_timeline",
      model_result: { ok: true, cleared: clearedNote("get_timeline") },
    });
    expect(c3).toStrictEqual({
      kind: "tool_result",
      call_id: "c3",
      name: "inspect_media",
      model_result: { ok: false, cleared: clearedNote("inspect_media") },
    });
    expect(c4).toStrictEqual({
      kind: "tool_result",
      call_id: "c4",
      name: "get_transcript",
      model_result: { ok: false, cleared: clearedNote("get_transcript") },
    });
    // The calls themselves are sent as they were.
    expect([callC1, callC3, callC4]).toEqual([
      call("c1", "get_timeline"),
      call("c3", "inspect_media", { media_ref: "m1" }),
      call("c4", "get_transcript"),
    ]);
    expect(JSON.stringify(view.turns)).not.toMatch(
      /output of c1|frames\/c1_|no such media|timed out/,
    );
    // The latest read is sent whole, pictures and all.
    expect(view.turns[1].parts).toEqual(timeline("c2"));
  });

  it("tells the model in a cleared output which tool to call again", () => {
    expect(clearedNote("get_timeline")).toMatch(/cleared.*call get_timeline again/);
    expect(clearedNote("")).toMatch(/call the tool again/);
  });

  it("sends the chat as it is for a compaction taken back, malformed or in a turn taken back", () => {
    const plain = [
      turn("t0", timeline("c1")),
      turn("t1", timeline("c2")),
      turn("t2", [{ kind: "text", text: "Done." }]),
    ];
    const inert: Part[] = [
      compaction({ id: "k1", method: "summary", cleared: ["c1"], undone: true }),
      { kind: "compaction", id: "", method: "summary", cleared: ["c1"], summary_text: "s" },
      { kind: "compaction", id: "k1", method: "squash", cleared: ["c1"], summary_text: "s" },
      { kind: "compaction", id: "k1", method: "cleared", cleared: ["c1", 2] },
      { kind: "compaction", id: "k1", method: "summary", cleared: ["c1"] },
    ];
    for (const part of inert) {
      const turns = plain.map((t, i) => (i === 1 ? { ...t, parts: [...t.parts, part] } : t));
      const view = historyView(turns);
      expect(view.lead, JSON.stringify(part)).toBeNull();
      expect(view.keptFrom).toBe(0);
      expect(buildRequests(view.turns)).toEqual(buildRequests(plain));
    }
    // A turn taken back takes its compactions with it.
    const k2 = compaction({ id: "k2", method: "summary", cleared: ["c1"] });
    const takenBack = plain.map((t, i) =>
      i === 1 ? { ...t, undone: true, parts: [...t.parts, k2] } : t,
    );
    const view = historyView(takenBack);
    expect(view.lead).toBeNull();
    expect(buildRequests(view.turns)).toEqual(
      buildRequests(plain.map((t, i) => (i === 1 ? { ...t, undone: true } : t))),
    );
  });

  it("follows the latest summary in force, and the one before it once that is taken back", () => {
    const first = compaction({ id: "s1", method: "summary", summary_text: "FIRST summary." });
    const second = compaction({ id: "s2", method: "summary", summary_text: "SECOND summary." });
    const turns = [
      turn("t0", timeline("c1")),
      turn("t1", [first]),
      turn("t2", timeline("c2")),
      turn("t3", [second]),
      turn("t4", []),
    ];
    const view = historyView(turns);
    expect(view.keptFrom).toBe(3);
    expect(view.summary?.id).toBe("s2");
    expect(view.lead?.message?.text).toContain("SECOND summary.");
    expect(view.lead?.message?.text).not.toContain("FIRST summary.");
    const back = turns.map((t, i) =>
      i === 3 ? { ...t, parts: [{ ...second, undone: true }] } : t,
    );
    expect(historyView(back).keptFrom).toBe(1);
    expect(historyView(back).lead?.message?.text).toContain("FIRST summary.");
    // Two in one turn: the later one.
    expect(historyView([turn("t0", []), turn("t1", [first, second])]).summary?.id).toBe("s2");
  });

  it("stubs what every compaction in force cleared, and nothing one taken back cleared", () => {
    const turns = [
      turn("t0", timeline("c0")),
      turn("t1", [
        ...timeline("c1"),
        compaction({ id: "s1", method: "summary", cleared: ["c0", "c1"] }),
      ]),
      turn("t2", timeline("c2")),
      turn("t3", [
        ...timeline("c3"),
        compaction({ id: "k2", method: "cleared", cleared: ["c2"] }),
        compaction({ id: "k3", method: "cleared", cleared: ["c3"], undone: true }),
      ]),
    ];
    const sent = historyView(turns)
      .turns.flatMap((t) => t.parts)
      .filter((p) => p.kind === "tool_result");
    expect(sent.map((p) => [p.call_id, "cleared" in (p.model_result as object)])).toEqual([
      ["c1", true],
      ["c2", true],
      ["c3", false],
    ]);
  });

  it("changes nothing in the chat itself: the turns on screen keep every output", () => {
    const turns = [
      turn("t0", timeline("c1")),
      turn("t1", [...timeline("c2"), compaction({ id: "s1", method: "summary", cleared: ["c2"] })]),
    ];
    const before = JSON.stringify(turns);
    historyView(turns);
    clearableReads(turns, isPaid);
    expect(JSON.stringify(turns)).toBe(before);
  });
});

describe("leadText: the opening message a summary is sent as", () => {
  const full = compaction({
    id: "s2",
    method: "summary",
    summary_text: "Goal: a 60-second teaser.\nDone: cut the intro (clip c12).",
    carried: ["make a teaser from the interview", "keep the music under her voice"],
    carried_dropped: 3,
    files_read: [
      { path: "D:/scripts/episode-3.pdf", kind: "pdf", shown: "pages 1-20 of 48" },
      { path: "notes.txt" },
    ],
    state_block: `${STATE_BLOCK_MARK} - read for you by the app just now]\n{"clips":4}`,
  });

  it("holds, in order: heading, earlier requests, summary, files read, project, the whole chat", () => {
    const text = leadText(full);
    expect(text.startsWith(LEAD_HEAD)).toBe(true);
    expect(text.endsWith(CHAT_POINTER)).toBe(true);
    // It says what it is: a record of the chat, not a request to act on.
    expect(text).toMatch(/summary/i);
    expect(text).toMatch(/not a new request/);
    expect(text).toMatch(/word for word/);
    expect(text).toContain(
      "1. make a teaser from the interview\n2. keep the music under her voice",
    );
    expect(text).toMatch(/\b3 older request\(s\) are in the whole chat/);
    expect(text).toMatch(/read them again with read_file/);
    // Each file on its own line, and a file the reader said nothing more about is its path alone.
    expect(text).toContain("\n- D:/scripts/episode-3.pdf (pdf): pages 1-20 of 48\n- notes.txt\n\n");
    expect(text).toMatch(/read_file, path "chat"/);
    const order = [
      LEAD_HEAD,
      "1. make a teaser",
      "Goal: a 60-second teaser.",
      "- D:/scripts/episode-3.pdf",
      STATE_BLOCK_MARK,
      CHAT_POINTER,
    ].map((s) => text.indexOf(s));
    expect(order.every((i) => i >= 0)).toBe(true);
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });

  it("leaves out each section it has nothing for", () => {
    const bare = compaction({ id: "s1", method: "summary", summary_text: "Goal: a teaser." });
    expect(leadText(bare)).toBe([LEAD_HEAD, "Goal: a teaser.", CHAT_POINTER].join("\n\n"));
    const counted = leadText(compaction({ id: "s1", method: "summary", carried_dropped: 2 }));
    expect(counted).toMatch(/\b2 older request/);
    expect(counted).not.toMatch(/^1\. /m);
    const carried = leadText(
      compaction({ id: "s1", method: "summary", carried: ["make a teaser"] }),
    );
    expect(carried).toContain("1. make a teaser");
    expect(carried).not.toMatch(/older request/);
  });
});

// BUG in compaction.ts, compactionOf (line 100): a summary part is taken on its id, method, cleared list and text alone.
// Its carried requests, files read, project state and summary pass through unchecked, and leadText (lines 235 and 242),
// carriedRequests (line 466) and filesRead (line 480) throw on them or write "undefined" into what the model reads. A
// transcript damaged on disk, or written by another version of the app, then stops every round of its chat. These cases
// fail until compactionOf keeps only what reads of those fields (or refuses the part).
describe("a summary part whose other fields do not read", () => {
  const cases: [string, Record<string, unknown>][] = [
    ["carried is a word, not a list", { carried: "keep the music" }],
    ["carried holds a null", { carried: [null, "keep the music"] }],
    ["files_read holds a null", { files_read: [null] }],
    ["files_read is a word", { files_read: "notes.pdf" }],
    ["a file read has no path", { files_read: [{ kind: "pdf" }] }],
    ["state_block is not text", { state_block: { clips: 3 } }],
    ["carried_dropped is a word", { carried_dropped: "many" }],
    ["the summary's requests are a number", { summary: { requests_verbatim: 3 } }],
  ];

  it.each(cases)(
    "is never thrown on, and adds nothing made up to what is sent: %s",
    (_what, extra) => {
      const part = { ...compaction({ id: "s1", method: "summary" }), ...extra };
      const turns = [turn("t0", timeline("c1")), turn("t1", [part])];
      expect(() => historyView(turns)).not.toThrow();
      expect(historyView(turns).lead?.message?.text ?? "").not.toMatch(
        /\bundefined\b|\bnull\b|\[object Object\]/,
      );
      const c = compactionOf(part);
      if (!c) return;
      expect(() => carriedRequests(c)).not.toThrow();
      const { carried, dropped } = carriedRequests(c);
      expect(carried.every((text) => typeof text === "string")).toBe(true);
      expect(Number.isFinite(dropped) && dropped >= 0).toBe(true);
      expect(() => filesRead([], c.files_read ?? [])).not.toThrow();
      expect(filesRead([], c.files_read ?? []).every((f) => typeof f.path === "string")).toBe(true);
    },
  );
});

describe("clearableReads: the old outputs the free step clears", () => {
  it("clears an older bulky read once the same thing was read again, and keeps the latest", () => {
    const turns = [turn("t0", read("c1", "get_timeline")), turn("t1", read("c2", "get_timeline"))];
    expect(clearableReads(turns, isPaid)).toEqual(["c1"]);
  });

  it("counts a read of the whole project as one thing whatever its window", () => {
    const turns = [
      turn("t0", [
        ...read("c1", "get_timeline", { start_frame: 0, end_frame: 300 }),
        ...read("c2", "get_project_state"),
      ]),
      turn("t1", [
        ...read("c3", "get_timeline", { start_frame: 900 }),
        ...read("c4", "inspect_timeline", { at: [1] }),
        ...read("c5", "inspect_timeline", { at: [9] }),
      ]),
    ];
    expect(clearableReads(turns, isPaid)).toEqual(["c1", "c4"]);
  });

  it("counts any other read by its tool and its exact input, in any key order", () => {
    const turns = [
      turn("t0", [
        ...read("c1", "inspect_media", { media_ref: "m1", at: [2, 4] }),
        ...read("c2", "inspect_media", { media_ref: "m2", at: [2, 4] }),
      ]),
      turn("t1", [
        ...read("c3", "inspect_media", { at: [2, 4], media_ref: "m1" }),
        ...read("c4", "get_transcript", { media_ref: "m1" }),
      ]),
    ];
    expect(clearableReads(turns, isPaid)).toEqual(["c1"]);
  });

  it("reads a call's input under its older name, arguments, too", () => {
    const older = (id: string, args: Record<string, unknown>): Part[] => [
      { kind: "tool_call", call_id: id, name: "inspect_media", arguments: args },
      answer(id, "inspect_media", { ok: true, text: "x".repeat(BULKY_CHARS) }),
    ];
    const same = [
      turn("t0", older("c1", { media_ref: "m1" })),
      turn("t1", older("c2", { media_ref: "m1" })),
    ];
    expect(clearableReads(same, isPaid)).toEqual(["c1"]);
    const other = [
      turn("t0", older("c1", { media_ref: "m1" })),
      turn("t1", read("c2", "inspect_media")),
    ];
    expect(clearableReads(other, isPaid)).toEqual([]);
  });

  it("clears only a bulky read: BULKY_CHARS of output or more, or a picture the model was shown", () => {
    const sized = (id: string, path: string, chars: number, frame_refs?: unknown[]): Part[] => {
      const out = { ok: true, text: "" };
      out.text = "x".repeat(chars - JSON.stringify(out).length);
      const result = answer(id, "read_file", out);
      return [call(id, "read_file", { path }), frame_refs ? { ...result, frame_refs } : result];
    };
    const paths = ["a.txt", "b.txt", "c.txt", "d.txt", "e.txt"];
    const turns = [
      turn("t0", [
        ...sized("at", "a.txt", BULKY_CHARS),
        ...sized("under", "b.txt", BULKY_CHARS - 1),
        ...sized("shown", "c.txt", 40, [{ path: "frames/c.jpg" }]),
        ...sized("refused", "d.txt", 40, [{ path: "frames/d.jpg", refused: true }]),
        ...sized("no-path", "e.txt", 40, [{ caption: "@1s" }, null]),
      ]),
      turn(
        "t1",
        paths.flatMap((path, i) => sized(`again${i}`, path, 40)),
      ),
    ];
    expect(clearableReads(turns, isPaid)).toEqual(["at", "shown"]);
  });

  it("never clears a write, a paid read, a read in a turn taken back, or the latest applied read", () => {
    const turns = [
      turn("t0", [
        ...read("w1", "add_clips", { media_ref: "m1" }),
        ...read("p1", "video_ask", { media_ref: "m1", question: "who speaks" }),
        ...read("u1", "get_transcript", { media_ref: "m1" }),
      ]),
      turn("t1", [
        ...read("w2", "add_clips", { media_ref: "m1" }),
        ...read("p2", "video_ask", { media_ref: "m1", question: "who speaks" }),
      ]),
      turn("t2", read("u2", "get_transcript", { media_ref: "m1" }), { undone: true }),
    ];
    expect(clearableReads(turns, isPaid)).toEqual([]);
    // The caller says what is paid: a read it calls paid is never cleared.
    const twice = [turn("t0", read("c1", "get_timeline")), turn("t1", read("c2", "get_timeline"))];
    expect(clearableReads(twice, isPaid)).toEqual(["c1"]);
    expect(clearableReads(twice, () => true)).toEqual([]);
    // A read in a turn taken back is not sent, so it is never cleared.
    const firstUndone = [
      turn("t0", read("c1", "get_timeline"), { undone: true }),
      turn("t1", read("c2", "get_timeline")),
    ];
    expect(clearableReads(firstUndone, isPaid)).toEqual([]);
  });

  it("counts only whole answers that name their call", () => {
    const bulky = { ok: true, text: "x".repeat(BULKY_CHARS) };
    const streamed = { ...answer("c1", "get_timeline", bulky), partial: true };
    const orphan = answer("c2", "get_timeline", bulky);
    const unnamed: Part[] = [
      { kind: "tool_call", name: "get_timeline", args: {} },
      { kind: "tool_result", name: "get_timeline", model_result: bulky },
    ];
    const turns = [
      turn("t0", [call("c1", "get_timeline"), streamed, orphan, ...unnamed]),
      turn("t1", read("c3", "get_timeline")),
    ];
    expect(clearableReads(turns, isPaid)).toEqual([]);
    // Only an answer is a read: an error or a notice that names the call does not make an older read stale.
    const noted = [
      turn("t0", read("c4", "get_timeline")),
      turn("t1", [
        call("c5", "get_timeline"),
        { kind: "error", call_id: "c5", error: "the timeline could not be read" },
        { kind: "notice", call_id: "c5", text: "frames were refused" },
      ]),
    ];
    expect(clearableReads(noted, isPaid)).toEqual([]);
  });

  it("does not count an output already cleared, nor the turns a summary stands for", () => {
    const turns = [
      turn("t0", read("c0", "get_timeline")),
      turn("t1", [
        ...read("c1", "get_timeline"),
        compaction({ id: "s1", method: "summary", cleared: ["c1"] }),
      ]),
      turn("t2", read("c2", "get_timeline")),
      turn("t3", read("c3", "get_timeline")),
    ];
    expect(clearableReads(turns, isPaid)).toEqual(["c2"]);
  });

  it("finds nothing more to clear right after a clearing", () => {
    const turns = [
      turn("t0", [
        ...read("c1", "get_timeline"),
        ...read("c2", "inspect_media", { media_ref: "m1" }),
      ]),
      turn("t1", [
        ...read("c3", "get_timeline"),
        ...read("c4", "inspect_media", { media_ref: "m1" }),
      ]),
    ];
    const ids = clearableReads(turns, isPaid);
    expect(ids).toEqual(["c1", "c2"]);
    const after = [
      ...turns,
      turn("t2", [compaction({ id: "k1", method: "cleared", cleared: ids })]),
    ];
    expect(clearableReads(after, isPaid)).toEqual([]);
  });
});

describe("clearableReads over every tool the agent has", () => {
  const WHOLE_PROJECT = ["get_project_state", "get_timeline", "inspect_timeline"];

  it("clears an older bulky output of every free read, never of a write, a paid read or an unknown tool", () => {
    for (const tool of [...READ_ONLY_TOOLS, ...MUTATING_TOOLS, "a_tool_nobody_classified"]) {
      const turns = [
        turn("t0", read("a", tool, { media_ref: "m1" })),
        turn("t1", read("b", tool, { media_ref: "m1" })),
      ];
      const free = READ_ONLY_TOOLS.has(tool) && !PAID_TOOLS.has(tool);
      expect(clearableReads(turns, isPaid), tool).toEqual(free ? ["a"] : []);
    }
  });

  it("takes only a read of the whole project as the same thing whatever its input", () => {
    for (const tool of READ_ONLY_TOOLS) {
      if (PAID_TOOLS.has(tool)) continue;
      const turns = [
        turn("t0", read("a", tool, { start_frame: 0 })),
        turn("t1", read("b", tool, { start_frame: 300 })),
      ];
      expect(clearableReads(turns, isPaid), tool).toEqual(
        WHOLE_PROJECT.includes(tool) ? ["a"] : [],
      );
    }
  });
});

describe("stableJson and subjectOf: what a read was a read of", () => {
  it("writes an input the same way whatever its key order, at every depth", () => {
    expect(stableJson({ b: 1, a: { d: [1, { y: 2, x: 1 }], c: "s" } })).toBe(
      stableJson({ a: { c: "s", d: [1, { x: 1, y: 2 }] }, b: 1 }),
    );
  });

  it("is JSON that reads back as the same value", () => {
    const value = { z: [1, "two", null, true, { k: -3.5 }], a: '"quoted"\n' };
    expect(JSON.parse(stableJson(value))).toEqual(value);
    expect(stableJson(undefined)).toBe("null");
  });

  it("keeps apart inputs that differ in a value, an order of items or a nested key", () => {
    expect(stableJson({ at: [1, 2] })).not.toBe(stableJson({ at: [2, 1] }));
    expect(stableJson({ a: { b: 1 } })).not.toBe(stableJson({ a: { c: 1 } }));
    expect(stableJson({ a: "1" })).not.toBe(stableJson({ a: 1 }));
  });

  it("names a whole-project read by its tool alone, and any other read by its tool and input", () => {
    expect(subjectOf("get_timeline", { start_frame: 0 })).toBe(
      subjectOf("get_timeline", { start_frame: 300 }),
    );
    expect(subjectOf("get_project_state", undefined)).toBe(
      subjectOf("get_project_state", { verbose: true }),
    );
    expect(subjectOf("inspect_media", { media_ref: "m1" })).not.toBe(
      subjectOf("inspect_media", { media_ref: "m2" }),
    );
    expect(subjectOf("inspect_media", { media_ref: "m1" })).not.toBe(
      subjectOf("get_transcript", { media_ref: "m1" }),
    );
    expect(subjectOf("read_file", undefined)).toBe(subjectOf("read_file", {}));
  });
});

describe("utf8Length", () => {
  const texts: [string, string][] = [
    ["nothing", ""],
    ["ASCII", "cut the intro"],
    ["the last one-byte character", "\u007f"],
    ["the first two-byte character", "\u0080"],
    ["the last two-byte character", "\u07ff"],
    ["the first three-byte character", "\u0800"],
    ["accented letters and other scripts", "café € हिंदी 中文"],
    ["the last character of the basic plane", "\uffff"],
    ["a character outside the basic plane", "🎬 take 2"],
    ["the first and the last surrogate pair", "\ud800\udc00\udbff\udfff"],
    ["a high surrogate at the end", "take\ud83d"],
    ["a high surrogate before a letter", "\ud83dx"],
    ["a lone low surrogate", "\ude00b"],
    ["a pair the wrong way round", "\ude00\ud83d"],
  ];

  it.each(texts)("is the length of the UTF-8 encoding: %s", (_what, text) => {
    expect(utf8Length(text)).toBe(new TextEncoder().encode(text).length);
  });
});

describe("historyUnits: the size of a request before its real count", () => {
  const request = (text: string, response: Part[] = []) => [
    { id: "r1", message: { text, attachments: [] }, response },
  ];

  it("is the fixed instructions and tools, then a token per four bytes of history", () => {
    const empty = historyUnits([], 0) - DEFAULT_OVERHEAD_TOKENS;
    expect(empty).toBeGreaterThanOrEqual(0);
    expect(empty).toBeLessThanOrEqual(1);
    expect(historyUnits(request("e".repeat(4_000)), 0) - historyUnits(request(""), 0)).toBe(1_000);
  });

  it("counts text by its UTF-8 bytes, not its characters", () => {
    const ascii = historyUnits(request("e".repeat(4_000)), 0);
    expect(historyUnits(request("é".repeat(4_000)), 0) - ascii).toBe(1_000);
  });

  it("counts each picture at FRAME_TOKENS, and never fewer than none", () => {
    const r = request("hi");
    expect(historyUnits(r, 3) - historyUnits(r, 0)).toBe(3 * FRAME_TOKENS);
    expect(historyUnits(r, -2)).toBe(historyUnits(r, 0));
  });

  it("does not count the encrypted reasoning the history carries", () => {
    const blob = (n: number) =>
      request("hi", [{ kind: "reasoning_item", id: "rs_1", encrypted_content: "gAAAA".repeat(n) }]);
    expect(historyUnits(blob(100_000), 0)).toBe(historyUnits(blob(1), 0));
  });
});

// The size check before a round measures the request the round sends (compactor.ts prepareRound), as the server that
// gets it reads it: one that rebuilds the history reads the transcript and its pictures; an older one the transcript,
// the round's own input and its pictures; before a server has said which it is, the larger counts.
describe("requestUnits: what a round's request gives the model", () => {
  const PICTURE = { kind: "image", b64: "AA==" };
  const asked = (n: number) => ({ id: `r${n}`, message: { text: `request ${n}` }, response: [] });
  const body = (over: Record<string, unknown> = {}) => ({
    transcript: { requests: [asked(1), asked(2)] },
    round_input: { user_text: "next" },
    attachments: [] as unknown[],
    history_frames: [] as unknown[],
    ...over,
  });

  it("is, for a server that rebuilds the history, the transcript and its pictures, never the round's own input or pictures", () => {
    const plain = requestUnits(body(), "client");
    expect(plain).toBe(historyUnits([asked(1), asked(2)], 0));
    expect(
      requestUnits(
        body({ round_input: { user_text: "z".repeat(8_000) }, attachments: [PICTURE] }),
        "client",
      ),
    ).toBe(plain);
    expect(requestUnits(body({ history_frames: [PICTURE, PICTURE] }), "client")).toBe(
      plain + 2 * FRAME_TOKENS,
    );
  });

  it("is, for an older server, the transcript, the round's own input and its pictures, never the history's pictures", () => {
    const plain = requestUnits(body(), "legacy");
    expect(
      requestUnits(body({ round_input: { user_text: `next${"z".repeat(8_000)}` } }), "legacy"),
    ).toBe(plain + 2_000);
    expect(requestUnits(body({ attachments: [PICTURE, PICTURE, PICTURE] }), "legacy")).toBe(
      plain + 3 * FRAME_TOKENS,
    );
    expect(requestUnits(body({ history_frames: [PICTURE] }), "legacy")).toBe(plain);
  });

  it("is, before the server has said how it reads it, the larger of the two", () => {
    const pictures = body({ history_frames: Array.from({ length: 30 }, () => PICTURE) });
    const words = body({ round_input: { user_text: "z".repeat(80_000) } });
    for (const b of [pictures, words, body()])
      expect(requestUnits(b, "unknown")).toBe(
        Math.max(requestUnits(b, "client"), requestUnits(b, "legacy")),
      );
    expect(requestUnits(pictures, "unknown")).toBeGreaterThan(requestUnits(pictures, "legacy"));
    expect(requestUnits(words, "unknown")).toBeGreaterThan(requestUnits(words, "client"));
  });

  it.each(["client", "legacy", "unknown"] as const)(
    "never counts a turn taken back, or the timelines a turn keeps (read as %s)",
    (mode) => {
      const plain = requestUnits(body(), mode);
      const takenBack = {
        id: "r9",
        message: { text: "w".repeat(100_000) },
        response: [],
        undone: true,
      };
      const kept = {
        ...asked(2),
        checkpoint: { timeline: { notes: "t".repeat(100_000) }, timeline_after: { notes: "a" } },
      };
      expect(
        requestUnits(body({ transcript: { requests: [asked(1), takenBack, kept] } }), mode),
      ).toBe(plain);
    },
  );

  it("measures a chat as an older server is sent it, whole, and as a server that rebuilds it is sent it, compacted", () => {
    const turns = [
      turn("t0", read("c0", "get_transcript", { media_ref: "m1" }, 400_000)),
      turn("t1", [{ kind: "text", text: "noted" }]),
    ];
    turns[1].parts.push(compaction({ id: "s1", method: "summary" }));
    const whole = requestUnits({ transcript: { requests: buildRequests(turns) } }, "legacy");
    const compacted = requestUnits(
      { transcript: { requests: requestsForHistory(turns) } },
      "client",
    );
    expect(whole - compacted).toBeGreaterThan((2 * 400_000) / 4 - 1_000);
  });
});

describe("estimateTokens and isCalibration", () => {
  it("is the units themselves, whole, before any real count", () => {
    expect(estimateTokens(120_000.4, null)).toBe(120_000);
    expect(estimateTokens(120_000.6, null)).toBe(120_001);
  });

  it("gives back the real count for the request it measured, and scales from it as the chat changes", () => {
    const measured = { input_tokens: 104_213, units: 98_765 };
    expect(isCalibration(measured)).toBe(true);
    expect(estimateTokens(98_765, measured)).toBe(104_213);
    expect(Math.abs(estimateTokens(98_765 / 2, measured) - 104_213 / 2)).toBeLessThanOrEqual(1);
    expect(Math.abs(estimateTokens(98_765 * 2, measured) - 104_213 * 2)).toBeLessThanOrEqual(1);
  });

  it("moves the units by at most four times either way", () => {
    expect(estimateTokens(1_000, { input_tokens: 100_000, units: 1_000 })).toBe(4_000);
    expect(estimateTokens(100_000, { input_tokens: 10, units: 100_000 })).toBe(25_000);
    expect(estimateTokens(1_000, { input_tokens: 4_000, units: 1_000 })).toBe(4_000);
    expect(estimateTokens(1_000, { input_tokens: 250, units: 1_000 })).toBe(250);
  });

  const unreadable: [string, unknown][] = [
    ["nothing", null],
    ["a list", [1, 2]],
    ["no units", { input_tokens: 5 }],
    ["zero input tokens", { input_tokens: 0, units: 100 }],
    ["negative units", { input_tokens: 5, units: -1 }],
    ["zero units", { input_tokens: 5, units: 0 }],
    ["a count that is not a number", { input_tokens: NaN, units: 100 }],
    ["infinite units", { input_tokens: 5, units: Infinity }],
    ["numbers as text", { input_tokens: "5", units: "100" }],
  ];

  it.each(unreadable)("ignores a calibration that does not read: %s", (_what, value) => {
    expect(isCalibration(value)).toBe(false);
    expect(estimateTokens(1_234.4, value as Calibration | null)).toBe(1_234);
  });
});

describe("windowReadingOf: the window the server reports each round", () => {
  it("reads the server's context block with the ring's own reader", () => {
    const context = {
      model: "gpt-6-luna",
      window: 272_000,
      reply_reserve: 32_768,
      input_tokens: 104_213,
      cached_tokens: 98_000,
      continued: 0,
    };
    expect(windowReadingOf(context)).toStrictEqual({
      model: "gpt-6-luna",
      window: 272_000,
      reply_reserve: 32_768,
      input_tokens: 104_213,
      cached_tokens: 98_000,
      continued: 0,
    });
  });

  it("fills in a missing model (the chat's) or reserve (the owner's 32K), and takes an empty chat's zero", () => {
    expect(windowReadingOf({ window: 272_000, input_tokens: 0 })).toStrictEqual({
      model: "",
      window: 272_000,
      reply_reserve: 32_768,
      input_tokens: 0,
    });
    expect(windowReadingOf({ window: 272_000, input_tokens: 0 }, "gpt-6-luna")?.model).toBe(
      "gpt-6-luna",
    );
    for (const reply_reserve of [-1, NaN, "32768", null])
      expect(
        windowReadingOf({ window: 272_000, input_tokens: 5, reply_reserve, model: 7 }),
        String(reply_reserve),
      ).toStrictEqual({ model: "", window: 272_000, reply_reserve: 32_768, input_tokens: 5 });
  });

  const unreadable: [string, unknown][] = [
    ["nothing", undefined],
    ["null", null],
    ["a list", [272_000]],
    ["a number", 272_000],
    ["no window", { input_tokens: 5 }],
    ["a zero window", { window: 0, input_tokens: 5 }],
    ["a negative window", { window: -272_000, input_tokens: 5 }],
    ["an infinite window", { window: Infinity, input_tokens: 5 }],
    ["a window written as text", { window: "272000", input_tokens: 5 }],
    ["no count", { window: 272_000 }],
    ["a negative count", { window: 272_000, input_tokens: -1 }],
    ["a count that is not a number", { window: 272_000, input_tokens: NaN }],
  ];

  it.each(unreadable)("is null for %s", (_what, value) => {
    expect(windowReadingOf(value)).toBeNull();
  });
});

// Finding 3 of the review of art-daddy/artdaddy#182: a chat no round has measured (an older or reopened one) was sent
// whole, however long. The gate now holds it to this window, which never passes the price step whatever the app's own
// table guesses for the model (1M for a Gemini id, the meter's old guess).
describe("assumedWindow: the window before any round has reported one", () => {
  it.each([
    ["gpt-6-luna", 272_000],
    ["gpt-6.1-sol", 272_000],
    ["gemini-3-pro", PRICE_STEP_TOKENS],
    ["some-model-the-app-does-not-know", 200_000],
    ["", 200_000],
  ])("is the app's figure for %s, never above the price step", (model, window) => {
    const assumed = assumedWindow(model);
    expect(assumed).toMatchObject({ model, window, input_tokens: 0, estimated: true });
    expect(assumed.window).toBeLessThanOrEqual(PRICE_STEP_TOKENS);
    expect(assumed.reply_reserve).toBeGreaterThan(0);
    expect(assumed.reply_reserve).toBeLessThanOrEqual(assumed.window);
  });
});

describe("Undo and automatic compaction: lastAppliedTurn, autoCompactionAllowed, undoableCompaction", () => {
  const inForce = (id: string) => compaction({ id, method: "cleared", cleared: ["c1"] });
  const takenBack = (id: string) =>
    compaction({ id, method: "cleared", cleared: ["c1"], undone: true });
  const broken: Part = { kind: "compaction", id: "", method: "cleared", cleared: [] };
  const chat = (...turns: Part[][]) => turns.map((parts, i) => turn(`t${i}`, parts));

  it("finds the last turn the chat has not taken back", () => {
    const [a, b, c] = [turn("a", []), turn("b", []), turn("c", [], { undone: true })];
    expect(lastAppliedTurn([a, b, c])).toBe(b);
    expect(lastAppliedTurn([a, b])).toBe(b);
    expect(lastAppliedTurn([c])).toBeNull();
    expect(lastAppliedTurn([])).toBeNull();
  });

  it("lets compaction run by itself until the latest one is taken back, and again after a new one", () => {
    expect(autoCompactionAllowed([])).toBe(true);
    expect(autoCompactionAllowed(chat([inForce("k1")]))).toBe(true);
    expect(autoCompactionAllowed(chat([inForce("k1")], [takenBack("k2")]))).toBe(false);
    // Undo is the person's no until a new compaction: a later message does not lift it.
    expect(autoCompactionAllowed(chat([takenBack("k1")], []))).toBe(false);
    expect(autoCompactionAllowed(chat([takenBack("k1")], [inForce("k2")]))).toBe(true);
    // A compaction that does not read is not a new one.
    expect(autoCompactionAllowed(chat([takenBack("k1")], [broken]))).toBe(false);
    // A turn taken back takes its compactions, and their Undo, with it.
    const gone = turn("t1", [takenBack("k2")], { undone: true });
    expect(autoCompactionAllowed([turn("t0", [inForce("k1")]), gone])).toBe(true);
  });

  it("offers Undo for the latest compaction in force while its turn is the chat's last", () => {
    expect(undoableCompaction(chat([], [inForce("k1"), inForce("k2")]))?.id).toBe("k2");
    expect(undoableCompaction(chat([], [inForce("k1"), takenBack("k2")]))?.id).toBe("k1");
    // The next message was sent: too late.
    expect(undoableCompaction(chat([inForce("k1")], []))).toBeNull();
    expect(undoableCompaction(chat([], [takenBack("k1")]))).toBeNull();
    expect(undoableCompaction(chat([], [broken]))).toBeNull();
    // A message taken back is no next message.
    const gone = turn("t1", [inForce("k2")], { undone: true });
    expect(undoableCompaction([turn("t0", [inForce("k1")]), gone])?.id).toBe("k1");
    expect(undoableCompaction([])).toBeNull();
  });
});

describe("carriedRequests: the person's words a new summary carries forward", () => {
  const previous = (carried: string[], verbatim: string[], dropped = 0) =>
    compaction({
      id: "s1",
      method: "summary",
      carried,
      carried_dropped: dropped,
      summary: {
        goal: "",
        requests_verbatim: verbatim,
        earlier_requests: "",
        done: [],
        decisions: [],
        todo: [],
        failed: [],
      },
    });

  it("carries nothing before the first summary", () => {
    expect(carriedRequests(null)).toEqual({ carried: [], dropped: 0 });
  });

  it("carries the requests both earlier summaries kept, word for word, oldest first", () => {
    expect(
      carriedRequests(previous(["make a teaser"], ["keep the music", "export at 1080p"], 2)),
    ).toEqual({
      carried: ["make a teaser", "keep the music", "export at 1080p"],
      dropped: 2,
    });
    const noSummary = compaction({ id: "s1", method: "summary", carried: ["make a teaser"] });
    expect(carriedRequests(noSummary)).toEqual({ carried: ["make a teaser"], dropped: 0 });
    // The first summary carried nothing: the second carries exactly the requests it kept, and nothing else.
    const { carried: _none, ...first } = previous([], ["keep the music", "export at 1080p"]);
    expect(carriedRequests(first as CompactionPart)).toEqual({
      carried: ["keep the music", "export at 1080p"],
      dropped: 0,
    });
  });

  it("keeps the newest that fit in CARRY_MAX_CHARS, and counts the older ones as dropped", () => {
    const [a, b, c] = ["a", "b", "c"].map((letter) => letter.repeat(CARRY_MAX_CHARS / 3));
    expect(carriedRequests(previous([a], [b, c], 1))).toEqual({ carried: [a, b, c], dropped: 1 });
    expect(carriedRequests(previous([`${a}!`], [b, c], 1))).toEqual({
      carried: [b, c],
      dropped: 2,
    });
    const big = "z".repeat(CARRY_MAX_CHARS - 1);
    expect(carriedRequests(previous(["hi"], [big]))).toEqual({ carried: [big], dropped: 1 });
  });
});

describe("filesRead: the files a summary lists", () => {
  const readFile = (id: string, args: Record<string, unknown>, out: Record<string, unknown>) => [
    call(id, "read_file", args),
    answer(id, "read_file", out),
  ];
  const shown = (kind: string, what: string) => ({
    ok: true,
    file: "x",
    kind,
    shown: what,
    text: "…",
  });

  it("lists each file read_file read, with its kind and how much was shown, from the reader's answer", () => {
    const turns = [
      turn("t0", [
        ...readFile(
          "r1",
          { path: "D:/scripts/episode-3.pdf", pages: "1-20" },
          shown("pdf", "pages 1-20 of 48"),
        ),
        ...readFile("r2", { path_or_key: "notes.txt" }, { ok: true, text: "…" }),
      ]),
    ];
    expect(filesRead(turns)).toStrictEqual([
      { path: "D:/scripts/episode-3.pdf", kind: "pdf", shown: "pages 1-20 of 48" },
      { path: "notes.txt" },
    ]);
  });

  it("leaves out the chat itself, a failed read, a cleared one, a turn taken back, a call never answered, a path that is not text and another tool's path", () => {
    const turns = [
      turn("t0", [
        ...readFile("r1", { path: "chat", find: "music" }, shown("chat", "3 matches")),
        ...readFile("r2", { path: "missing.pdf" }, { ok: false, error: "no such file" }),
        call("r3", "read_file", { path: "never-answered.txt" }),
        call("r4", "read_file", { path: "cleared.txt" }),
        {
          kind: "tool_result",
          call_id: "r4",
          name: "read_file",
          model_result: { ok: true, cleared: clearedNote("read_file") },
        },
        ...readFile("r5", { path: 42 }, shown("txt", "all")),
        ...readFile("r7", { path_or_key: 42 }, shown("txt", "all")),
        // Another tool that takes a path read no file for the summary to list.
        call("r8", "import_media", { path: "D:/footage/a.mp4" }),
        answer("r8", "import_media", shown("video", "all")),
      ]),
      turn("t1", readFile("r6", { path: "undone.docx" }, shown("docx", "section 1")), {
        undone: true,
      }),
    ];
    expect(filesRead(turns)).toEqual([]);
  });

  it("puts the latest read of a path last, and keeps a file the previous summary listed", () => {
    const earlier = [
      { path: "brief.docx", kind: "docx", shown: "all" },
      { path: "a.pdf", kind: "pdf", shown: "page 1" },
    ];
    const turns = [
      turn("t0", [
        ...readFile("r1", { path: "a.pdf" }, shown("pdf", "pages 2-3")),
        ...readFile("r2", { path: "b.srt" }, shown("srt", "cues 1-40")),
        ...readFile("r3", { path: "a.pdf" }, shown("pdf", "pages 4-9")),
      ]),
    ];
    expect(filesRead(turns, earlier)).toStrictEqual([
      { path: "brief.docx", kind: "docx", shown: "all" },
      { path: "b.srt", kind: "srt", shown: "cues 1-40" },
      { path: "a.pdf", kind: "pdf", shown: "pages 4-9" },
    ]);
  });

  it("keeps each entry short whatever the reader said", () => {
    const [f] = filesRead([
      turn("t0", readFile("r1", { path: "a.pdf" }, shown("k".repeat(50), "s".repeat(500)))),
    ]);
    expect(f).toStrictEqual({ path: "a.pdf", kind: "k".repeat(20), shown: "s".repeat(80) });
  });
});

describe("parseCompactReply: the server's summary answer", () => {
  const reply = {
    summary: {
      goal: "A 60-second teaser from the interview",
      requests_verbatim: ["make a teaser", "keep the music under her voice"],
      earlier_requests: "",
      done: ["cut the intro (clip c12)"],
      decisions: ["no captions"],
      todo: ["export at 1080p"],
      failed: ["a fade on the logo"],
    },
    summary_text: "Goal: A 60-second teaser from the interview.",
    before_tokens: 231_000,
    after_tokens: 47_000,
    usage: { input_tokens: 0, output_tokens: 0, cost_usd: 0 },
    credits: 2,
  };

  it("reads the summary, its text, what it cost and the server's count after, and nothing else", () => {
    expect(parseCompactReply(reply)).toStrictEqual({
      summary: reply.summary,
      summary_text: reply.summary_text,
      credits: 2,
      after_tokens: 47_000,
    });
  });

  it("reads no count after unless the server gave a positive number", () => {
    for (const after_tokens of [undefined, null, 0, -1, NaN, Infinity, "47000"])
      expect(
        parseCompactReply({ ...reply, after_tokens })?.after_tokens,
        String(after_tokens),
      ).toBeNull();
  });

  it("keeps only the text of each list, and fills a missing section in empty", () => {
    const got = parseCompactReply({
      summary: {
        requests_verbatim: ["make a teaser", 3, null, { t: 1 }, "keep the music"],
        done: "cut the intro",
        goal: 5,
      },
      summary_text: "Goal: a teaser.",
    });
    expect(got?.summary).toStrictEqual({
      goal: "",
      requests_verbatim: ["make a teaser", "keep the music"],
      earlier_requests: "",
      done: [],
      decisions: [],
      todo: [],
      failed: [],
    });
  });

  it("says the cost is unknown, never zero, when the server did not say it", () => {
    for (const credits of [undefined, null, -1, NaN, Infinity, "2"])
      expect(parseCompactReply({ ...reply, credits })?.credits, String(credits)).toBeNull();
    expect(parseCompactReply({ ...reply, credits: 0 })?.credits).toBe(0);
    expect(parseCompactReply({ ...reply, credits: 2.5 })?.credits).toBe(2.5);
  });

  it("afterSummaryTokens: adds to the server's count what only the app sends, never the summary a second time", () => {
    // A summary of 8 plain bytes is 2 tokens of the server's count; the app sends 100 more besides its instructions.
    const units = DEFAULT_OVERHEAD_TOKENS + 2 + 100;
    expect(afterSummaryTokens(20_000, units, "abcdefgh", null)).toBe(20_100);
    // What the app adds is scaled by the chat's last real count, like any estimate; the server's count is not.
    expect(afterSummaryTokens(20_000, units, "abcdefgh", { input_tokens: 2, units: 1 })).toBe(
      20_200,
    );
    // Never below the server's own count.
    expect(afterSummaryTokens(20_000, 10, "abcdefgh", null)).toBe(20_000);
  });

  const unusable: [string, unknown][] = [
    ["nothing", null],
    ["a list", [reply]],
    ["no summary", { summary_text: "Goal" }],
    ["a summary that is a list", { summary: [], summary_text: "Goal" }],
    ["no text", { summary: reply.summary }],
    ["a blank text", { summary: reply.summary, summary_text: " \n" }],
    ["a text that is not text", { summary: reply.summary, summary_text: 42 }],
  ];

  it.each(unusable)("is null for %s", (_what, value) => {
    expect(parseCompactReply(value)).toBeNull();
  });
});

describe("sessionAfterCompaction and sessionAfterUndo: the ring's numbers", () => {
  const context = {
    model: "gpt-6-luna",
    window: 272_000,
    reply_reserve: 32_768,
    input_tokens: 231_000,
  };

  it("puts the estimate in the window, marked as an estimate, and changes nothing else", () => {
    const session = { cost_usd: 0.42, credits: 30, context, title: "Teaser" };
    const copy = JSON.parse(JSON.stringify(session));
    expect(sessionAfterCompaction(session, 47_000.4, "free")).toStrictEqual({
      ...copy,
      context: { ...context, input_tokens: 47_000, estimated: true },
    });
    expect(session).toStrictEqual(copy);
    expect(sessionAfterCompaction(session, -3, "free").context).toMatchObject({ input_tokens: 0 });
  });

  it("makes up no window for a chat that has none yet", () => {
    expect(sessionAfterCompaction({ credits: 3 }, 47_000, "free")).toStrictEqual({ credits: 3 });
    expect(sessionAfterCompaction({ context: null }, 47_000, "free")).toStrictEqual({
      context: null,
    });
  });

  type Spent = { credits?: number | null; cost_usd?: number };
  const totals: [string, Spent, { credits: number | null } | "free", number | null | undefined][] =
    [
      ["adds a known cost to known credits", { credits: 30, cost_usd: 0.4 }, { credits: 2 }, 32],
      ["leaves the credits alone for a clearing, which is free", { credits: 30 }, "free", 30],
      ["starts no total for a clearing", { cost_usd: 0.4 }, "free", undefined],
      [
        "makes the total unknown when the cost is not known",
        { credits: 30 },
        { credits: null },
        null,
      ],
      ["keeps an unknown total unknown", { credits: null, cost_usd: 0.4 }, { credits: 2 }, null],
      [
        "keeps an unknown total unknown, even in a chat that spent nothing else",
        { credits: null, cost_usd: 0 },
        { credits: 2 },
        null,
      ],
      ["starts the total of a chat that has spent nothing", { cost_usd: 0 }, { credits: 2 }, 2],
      ["starts the total of a new chat", {}, { credits: 2 }, 2],
      [
        "makes the total unknown for a chat that spent before credits were counted",
        { cost_usd: 0.4 },
        { credits: 2 },
        null,
      ],
    ];

  it.each(totals)("%s", (_what, session, cost, credits) => {
    const out = sessionAfterCompaction({ ...session }, 47_000, cost);
    expect(out.credits).toBe(credits);
    if (credits === undefined) expect("credits" in out).toBe(false);
  });

  it("puts the window back after an Undo, as an estimate, and leaves the credits as they are", () => {
    const after = { credits: 32, context: { ...context, input_tokens: 47_000, estimated: true } };
    expect(sessionAfterUndo(after, 231_000)).toStrictEqual({
      credits: 32,
      context: { ...context, input_tokens: 231_000, estimated: true },
    });
    const none = { credits: 32 };
    expect(sessionAfterUndo(none, 231_000)).toBe(none);
  });
});

describe("the too-long refusal: modelLabel, tooLongSentence, isTooLongPart", () => {
  const labels: [string, string][] = [
    ["gpt-6-luna", "GPT-6 Luna"],
    ["gpt-6.1-sol", "GPT-6.1 Sol"],
    ["GPT-6.2-SOL", "GPT-6.2 Sol"],
    [" gpt-5.2-chat ", "GPT-5.2 Chat"],
    ["gemini-3-pro", "gemini-3-pro"],
    ["gpt-6-luna-preview", "gpt-6-luna-preview"],
    ["gpt-6", "gpt-6"],
    ["", ""],
  ];

  it.each(labels)("calls %j %j", (id, label) => {
    expect(modelLabel(id)).toBe(label);
  });

  it("says the app's own counts and the model in the card's words, or the sentence without them", () => {
    // Frame 8 of the approved mockups, with the app's straight apostrophe. The counts are the app's own measure, an
    // estimate on the ring's scale, so they are said as one ("about"); the server's figure never reaches this sentence.
    expect(tooLongSentence(291_000, 272_000, "gpt-6-luna")).toBe(
      "Your message and the chat come to about 291K tokens; GPT-6 Luna holds 272K. It wasn't sent.",
    );
    const plain = "Your message and the chat are too long for GPT-6 Luna. It wasn't sent.";
    expect(tooLongSentence(null, 272_000, "gpt-6-luna")).toBe(plain);
    expect(tooLongSentence(291_000, null, "gpt-6-luna")).toBe(plain);
    expect(tooLongSentence(null, null, "")).toBe(
      "Your message and the chat are too long for this model. It wasn't sent.",
    );
  });

  it("knows the refusal by the server's code and by the app's own, and nothing else", () => {
    const server: Part = {
      kind: "error",
      error: "Your message and the chat are too long for this model.",
      error_code: "context_too_long",
      input_tokens: 291_000,
      window: 272_000,
    };
    expect(isTooLongPart(server)).toBe(true);
    expect(isTooLongPart({ kind: "error", error: "Too long", code: "context_too_long" })).toBe(
      true,
    );
    expect(isTooLongPart({ kind: "error", error: "Busy", error_code: "rate_limited" })).toBe(false);
    expect(isTooLongPart({ kind: "text", text: "Too long", error_code: "context_too_long" })).toBe(
      false,
    );
  });
});

// After the server's round 2 (art-daddy/Akaru#50): a refusal can come before any model call (free) or after one ran
// (charged, or of a cost not known). What a refusal cost decides whether the app may send the round again by itself, what
// the card says, and what happens to the text the stream showed.
describe("what a too-long refusal cost: refusalCost, refusedForFree", () => {
  const ran = { window: 272_000, reply_reserve: 32_768, input_tokens: 231_000, continued: 1 };
  type Fields = { usage?: unknown; context?: unknown };
  const refusal = (fields: Fields) => ({
    kind: "error",
    error_code: CONTEXT_TOO_LONG,
    ...fields,
  });

  it.each<[string, Fields, { ran: boolean; credits: number | null }, boolean]>([
    [
      "before any call: nothing booked, no account of the window",
      { usage: { credits: 0 } },
      { ran: false, credits: 0 },
      true,
    ],
    [
      "after a call that was charged",
      { usage: { credits: 2.35 }, context: ran },
      { ran: true, credits: 2.35 },
      false,
    ],
    [
      "after a call, the charge alone",
      { usage: { credits: 0.4 } },
      { ran: true, credits: 0.4 },
      false,
    ],
    [
      "after a call of an unmetered account",
      { usage: { credits: 0 }, context: ran },
      { ran: true, credits: 0 },
      false,
    ],
    [
      "after a cut stream: the charge not known",
      { usage: {} },
      { ran: false, credits: null },
      false,
    ],
    [
      "with a charge that does not read",
      { usage: { credits: "0" } },
      { ran: false, credits: null },
      false,
    ],
    [
      "with a charge below nothing",
      { usage: { credits: -1 } },
      { ran: false, credits: null },
      false,
    ],
    ["with no usage at all", {}, { ran: false, credits: null }, false],
    [
      "with an account of the window that does not read",
      { usage: { credits: 0 }, context: { window: "big" } },
      { ran: false, credits: 0 },
      true,
    ],
  ])("reads a refusal %s", (_what, fields, cost, free) => {
    expect(refusalCost(refusal(fields))).toEqual(cost);
    expect(refusedForFree(refusal(fields))).toBe(free);
  });

  it("is free only for the too-long refusal: no other answer is ever sent again on its account", () => {
    const nothing = { usage: { credits: 0 } };
    expect(refusedForFree({ kind: "error", error_code: "provider_timeout", ...nothing })).toBe(
      false,
    );
    expect(refusedForFree({ kind: "text", error_code: CONTEXT_TOO_LONG, ...nothing })).toBe(false);
    expect(refusedForFree({ kind: "error", ...nothing })).toBe(false);
  });
});

describe("refusedWindow: what a compaction after the server's refusal aims under", () => {
  it("scales the window by how much higher the server counted the refused request", () => {
    expect(refusedWindow(272_000, 209_000, 300_000)).toBe(
      Math.floor((272_000 * 209_000) / 300_000),
    );
    // The server refused it, so it counted it over the window at least, whatever figure it gave (or none).
    expect(refusedWindow(272_000, 209_000, null)).toBe(209_000);
    expect(refusedWindow(272_000, 209_000, 100_000)).toBe(209_000);
  });

  it("is never looser than the window, and never nothing", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 2_000_000 }),
        fc.integer({ min: 1, max: 4_000_000 }),
        fc.option(fc.integer({ min: 0, max: 8_000_000 }), { nil: null }),
        (window, ours, theirs) => {
          const aim = refusedWindow(window, ours, theirs);
          expect(aim).toBeLessThanOrEqual(window);
          expect(aim).toBeGreaterThanOrEqual(1);
          // Counted as the server counted the refused request, the aim is the window at most (to the one token the
          // rounding may add): a request under the aim is under the window as the server counts.
          const counted = Math.max(theirs ?? 0, window);
          expect(aim * counted).toBeLessThanOrEqual(window * ours + counted);
        },
      ),
    );
    expect(refusedWindow(272_000, 0, 300_000)).toBe(272_000);
    expect(refusedWindow(272_000, Number.NaN, 300_000)).toBe(272_000);
  });

  it("aims lower the higher the server counted", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1_000, max: 1_000_000 }),
        fc.integer({ min: 1_000, max: 1_000_000 }),
        fc.integer({ min: 0, max: 2_000_000 }),
        fc.integer({ min: 0, max: 2_000_000 }),
        (window, ours, a, b) => {
          const [low, high] = a <= b ? [a, b] : [b, a];
          expect(refusedWindow(window, ours, high)).toBeLessThanOrEqual(
            refusedWindow(window, ours, low),
          );
        },
      ),
    );
  });
});

describe("keepStreamedText: the text a refused round's stream showed", () => {
  it("keeps it whole, as one finished text marked cut, where it began; the rest of the preview stays a preview", () => {
    const parts: Part[] = [
      call("c1", "get_timeline"),
      { kind: "reasoning", text: "Thinking", partial: true },
      { kind: "text", text: "Here is the plan. ", partial: true },
      { kind: "reasoning", text: " more", partial: true },
      { kind: "text", text: "First the hook", partial: true },
    ];
    expect(keepStreamedText(parts)).toEqual([
      call("c1", "get_timeline"),
      { kind: "reasoning", text: "Thinking", partial: true },
      { kind: "text", text: "Here is the plan. First the hook", cut: true },
      { kind: "reasoning", text: " more", partial: true },
    ]);
  });

  it("keeps nothing when the stream showed no words", () => {
    expect(keepStreamedText([])).toBeNull();
    expect(keepStreamedText([{ kind: "reasoning", text: "Thinking", partial: true }])).toBeNull();
    expect(keepStreamedText([{ kind: "text", text: "  ", partial: true }])).toBeNull();
    expect(keepStreamedText([{ kind: "text", text: "Done.", partial: false }])).toBeNull();
  });

  it("loses no word the stream showed and keeps every finished part in its order", () => {
    const arbPart = fc.oneof(
      fc.record({ kind: fc.constant("text"), text: fc.string(), partial: fc.constant(true) }),
      fc.record({ kind: fc.constant("reasoning"), text: fc.string(), partial: fc.constant(true) }),
      fc.record({
        kind: fc.constant("tool_call"),
        call_id: fc.string(),
        name: fc.constant("get_timeline"),
      }),
      fc.record({ kind: fc.constant("text"), text: fc.string() }),
    );
    fc.assert(
      fc.property(fc.array(arbPart, { maxLength: 12 }), (parts) => {
        const kept = keepStreamedText(parts as Part[]);
        const shown = parts
          .filter((p) => p.kind === "text" && "partial" in p)
          .map((p) => (p as { text: string }).text)
          .join("");
        if (!shown.trim()) {
          expect(kept).toBeNull();
          return;
        }
        const cut = kept!.filter((p) => isCutReply(p));
        expect(cut).toEqual([{ kind: "text", text: shown, cut: true }]);
        expect(kept!.filter((p) => p.kind === "text" && p.partial)).toEqual([]);
        const others = (list: Part[]) =>
          list.filter((p) => !(p.kind === "text" && (p.partial || p.cut)));
        expect(others(kept!)).toEqual(others(parts as Part[]));
      }),
    );
  });

  // art-daddy/Akaru#70: the server's copy of that text (the `final_text` of the frame that ended the round). It starts
  // with what the server streamed, of which the app may have missed the end; an older server's is "".
  it("keeps the server's copy only when it goes on from what the app showed, and never a word less than the app showed", () => {
    const arbText = fc.string({ maxLength: 12 });
    fc.assert(
      fc.property(
        fc.array(arbText, { maxLength: 4 }),
        arbText,
        fc.boolean(),
        (deltas, more, goesOn) => {
          const own = deltas.join("");
          const copy = goesOn ? `${own.trim()}${more}` : more;
          const kept = keepStreamedText(
            deltas.map((text) => ({ kind: "text", text, partial: true })),
            copy,
          );
          const text = String(kept?.find((p) => isCutReply(p))?.text ?? "");
          // Never a word less than the person read, nor in another order.
          expect(text.trim().startsWith(own.trim())).toBe(true);
          const theirs = copy.trim();
          // All of a copy that goes on from it (the app missed the end of the stream); never one in other words, nor
          // one that says less.
          if (theirs.length > own.trim().length && theirs.startsWith(own.trim()))
            expect(text).toBe(theirs);
          else expect(text.trim()).toBe(own.trim());
        },
      ),
    );
  });

  it("never sends what it kept to the model, and keeps it in the chat's file", () => {
    const kept = keepStreamedText([{ kind: "text", text: "Here is the plan.", partial: true }])!;
    const turns = [
      turn("t0", [{ kind: "text", text: "Ready." }]),
      turn("t1", kept, { status: "error" }),
    ];
    expect(JSON.stringify(buildRequests(turns))).toContain("Here is the plan.");
    expect(JSON.stringify(requestsForHistory(turns))).not.toContain("Here is the plan.");
    expect(JSON.stringify(requestsForHistory(turns))).toContain("Ready.");
  });
});

describe("contextBreakdown: where the window's tokens go", () => {
  const SECRET = "SECRET-WORDS-7f3a";
  const block = `${STATE_BLOCK_MARK} - read for you by the app just now] ${"clip ".repeat(800)}`;
  const chat = (stateBlock?: string, blob = 2_000): Turn[] => [
    turn(
      "t0",
      [
        ...read("c1", "inspect_media", { media_ref: "m1" }, 4_000, 2),
        { kind: "reasoning_item", id: "rs_1", encrypted_content: "gAAAA".repeat(blob) },
        { kind: "text", text: `${SECRET} reply` },
      ],
      { userText: `${SECRET} cut the intro`, ...(stateBlock ? { stateBlock } : {}) },
    ),
  ];
  type Input = Parameters<typeof contextBreakdown>[0];
  const breakdown = (turns: Turn[], over: Partial<Input> = {}) => {
    const view = historyView(turns);
    const requests = [...(view.lead ? [view.lead] : []), ...requestsForHistory(view.turns)];
    return contextBreakdown({
      model: "gpt-6-luna",
      window: 272_000,
      requests,
      view,
      frames: 2,
      toolsChars: 60_000,
      total: 0,
      ...over,
    });
  };

  it("adds up to the real count exactly, in whole numbers", () => {
    for (const total of [104_213, 104_213.6, 47, 1]) {
      const b = breakdown(chat(block), { total, window: 272_000.4 });
      const parts = [b.instructions, b.tools, b.project, b.conversation, b.pictures, b.other];
      expect([...parts, b.window].every(Number.isInteger), String(total)).toBe(true);
      expect(parts.reduce((sum, n) => sum + n, 0)).toBe(Math.round(total));
    }
    expect(breakdown(chat()).other).toBe(0);
  });

  it("carries the model's name and numbers only, never a word of the chat", () => {
    const summary = compaction({
      id: "s1",
      method: "summary",
      summary_text: `${SECRET} summary`,
      state_block: `${STATE_BLOCK_MARK}] ${SECRET}`,
    });
    const turns = [...chat(`${STATE_BLOCK_MARK}] ${SECRET}`), turn("t1", [summary])];
    const b = breakdown(turns, { total: 120_000 });
    expect(Object.keys(b).sort()).toEqual([
      "conversation",
      "instructions",
      "model",
      "other",
      "pictures",
      "project",
      "tools",
      "window",
    ]);
    expect(JSON.stringify(b)).not.toContain(SECRET);
    for (const [key, value] of Object.entries(b))
      expect(typeof value, key).toBe(key === "model" ? "string" : "number");
    expect(b.model).toBe("gpt-6-luna");
  });

  it("counts the pictures re-sent, and never fewer tokens for more pictures", () => {
    for (const total of [0, 150_000]) {
      const counts = [0, 1, 2, 10, 40].map(
        (frames) => breakdown(chat(), { frames, total }).pictures,
      );
      expect(counts[0], String(total)).toBe(0);
      expect(counts[1]).toBeGreaterThan(0);
      expect(counts).toEqual([...counts].sort((a, b) => a - b));
    }
    expect(breakdown(chat(), { frames: -3 }).pictures).toBe(0);
  });

  it("counts the project state the app read as project, not again as conversation", () => {
    const without = breakdown(chat());
    const withBlock = breakdown(chat(block));
    expect(without.project).toBe(0);
    expect(withBlock.project).toBeGreaterThan(0);
    expect(Math.abs(withBlock.conversation - without.conversation)).toBeLessThanOrEqual(2);
    // A summary's fresh look at the project counts the same.
    const summary = compaction({ id: "s1", method: "summary", state_block: block });
    expect(breakdown([...chat(), turn("t1", [summary])]).project).toBe(withBlock.project);
    // A block that is not the app's, or one in a turn taken back, does not.
    expect(breakdown(chat("a note, not a state block")).project).toBe(0);
    const undone = turn("t1", [], { undone: true, stateBlock: block });
    expect(breakdown([...chat(), undone]).project).toBe(0);
  });

  it("does not count the encrypted reasoning as conversation", () => {
    expect(breakdown(chat(undefined, 100_000)).conversation).toBe(
      breakdown(chat(undefined, 1)).conversation,
    );
  });

  it("splits the fixed part between the tool list and the instructions, neither below none", () => {
    const small = breakdown(chat(), { toolsChars: 40_000 });
    const big = breakdown(chat(), { toolsChars: 80_000 });
    expect(big.tools).toBeGreaterThan(small.tools);
    expect(small.instructions + small.tools).toBe(DEFAULT_OVERHEAD_TOKENS);
    expect(big.instructions + big.tools).toBe(DEFAULT_OVERHEAD_TOKENS);
    expect(breakdown(chat(), { toolsChars: 400_000 }).instructions).toBe(0);
    expect(breakdown(chat(), { toolsChars: -5 }).tools).toBe(0);
  });

  it("never counts a negative conversation", () => {
    const summary = compaction({ id: "s1", method: "summary", state_block: block });
    const turns = [...chat(), turn("t1", [summary])];
    expect(breakdown(turns, { requests: [] }).conversation).toBe(0);
  });

  it("counts the chat's words as conversation and the project state as project, a token per four bytes", () => {
    const longer = chat().map((t) => ({ ...t, userText: `${t.userText} ${"w".repeat(40_000)}` }));
    const grown = breakdown(longer).conversation - breakdown(chat()).conversation;
    expect(grown).toBeGreaterThanOrEqual(10_000);
    expect(grown).toBeLessThanOrEqual(10_002);
    const project = breakdown(chat(block)).project;
    expect(project).toBeGreaterThanOrEqual(utf8Length(block) / 4);
    expect(project).toBeLessThanOrEqual(utf8Length(block) / 4 + 1);
  });

  it("scales nothing and puts nothing in other when the real count is missing or not a count", () => {
    const unscaled = breakdown(chat(block), { total: 0 });
    expect(unscaled.other).toBe(0);
    for (const total of [-5, Number.NaN, Infinity, -Infinity])
      expect(breakdown(chat(block), { total }), String(total)).toStrictEqual(unscaled);
  });
});
