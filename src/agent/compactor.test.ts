// compactor.ts from the outside. One compaction of a chat: the old bulky reads are cleared first, for free, and the
// chat's own model is asked for a summary only when that is not enough or the person asked for one; the chat is written
// to once, and only while the work that made the compaction is still current. Then the gate before every model round:
// compact at COMPACT_AT of the window, and refuse, without sending it, a request that still cannot fit.
//
// The chats are built from the parts the agent loop writes (loop.ts): a call with its round, and an answer spread for
// the chat with the result whole under model_result. `commit` writes into the chat as the chat store does, and `send`
// stands for POST /inference/compact.
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";

import { SessionExpiredError } from "../api/http";
import type { TranscriptPart } from "../api/types";
import { CreditLimitError } from "../api/usage";
import { buildRequests, requestsForHistory, type Turn } from "../store/chatTranscript";
import { JOB_WAKE_LEAD } from "../store/jobNotes";
import { ClientUpdateRequiredError } from "../update/updater";
import {
  CHAT_POINTER,
  COMPACT_AT,
  COMPACTION_PART,
  CONTEXT_TOO_LONG,
  LEAD_HEAD,
  estimateTokens,
  requestUnits,
  type Calibration,
  type CompactionPart,
  type HistoryMode,
  type WindowReading,
} from "./compaction";
import {
  canSummarize,
  compactOnce,
  historyEstimate,
  historyFrameCount,
  prepareRound,
  sendRound,
  withPart,
  type CompactOptions,
  type CompactorDeps,
  type OutgoingRound,
  type RoundGate,
} from "./compactor";
import { RoundHttpError } from "./failureCopy";
import { HISTORY_FRAMES_MAX } from "./historyFrames";
import type { InferenceAttachment, RoundResultDTO } from "./types";

type Part = TranscriptPart;
type Send = CompactorDeps["send"];

/** Characters of output in one big read: about 25K tokens, and its part carries them twice (spread and model_result). */
const BIG = 100_000;
const NOW = Date.parse("2026-12-11T10:00:00.000Z");
/** The project as the app reads it for the summary's opening message. */
const STATE = '[Project state - read for you by the app just now]\n{"clips":4,"tracks":2}';
/** The project as the app read it for the person's first message. */
const FIRST_STATE = '[Project state - read for you by the app just now]\n{"clips":0,"tracks":1}';
const FRAME: InferenceAttachment = {
  kind: "image",
  b64: "AA==",
  ext: ".jpg",
  call_id: "c0",
  index: 0,
};
const IDENTITY = {
  model: "gpt-6-luna",
  effort: "medium",
  project: null,
  project_id: "p1",
  transcript_id: "t1",
};
const SUMMARY = {
  goal: "A 60-second teaser from the interview.",
  requests_verbatim: [
    "Make a 60-second teaser from the interview.",
    "What does she say about the launch?",
  ],
  earlier_requests: "",
  done: ["Found the launch quote (clip v1_3)."],
  decisions: ["Her voice stays above the music."],
  todo: ["Add captions."],
  failed: [],
};
const SUMMARY_TEXT =
  "Goal: a 60-second teaser from the interview.\nDone: found the launch quote (clip v1_3).\nTo do: add captions.";
const NOTHING_TO_COMPACT = JSON.stringify({
  detail: { error: "nothing_to_compact", reason: "no tool round to compact" },
});
const TOO_LONG = JSON.stringify({
  detail: { error: CONTEXT_TOO_LONG, input_tokens: 290_000, window: 272_000 },
});

/** The server's answer to a summary request, with any field replaced. */
function reply(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    summary: SUMMARY,
    summary_text: SUMMARY_TEXT,
    before_tokens: 231_000,
    after_tokens: 47_000,
    usage: { input_tokens: 0, output_tokens: 0, cost_usd: 0 },
    credits: 2,
    ...over,
  };
}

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

/** A call and its successful answer: `size` characters of output that start with OUT-<id>. */
function read(
  id: string,
  name: string,
  args: Record<string, unknown>,
  size: number,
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

/** A clearing of `ids`, to measure what the chat would hold after one. */
function clearing(ids: string[]): CompactionPart {
  return {
    kind: COMPACTION_PART,
    id: "probe",
    method: "cleared",
    trigger: "auto",
    cleared: ids,
    before_tokens: 0,
    after_tokens: 0,
  };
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

/** Three turns that each read the whole timeline: the two older reads are big, and the latest makes them stale. */
function staleReads(): Turn[] {
  return [
    turn("t0", "Cut the intro to five seconds.", [
      ...read("c0", "get_timeline", {}, BIG),
      say("Cut."),
    ]),
    turn("t1", "Tighten the middle.", [
      ...read("c1", "get_timeline", {}, BIG),
      callPart("w1", "move_clips", { clip_ids: ["v1_2"], timeline_in: 120 }),
      answer("w1", "move_clips", { ok: true }),
      say("Tightened."),
    ]),
    turn("t2", "Now the ending.", [
      ...read("c2", "get_timeline", {}, 3_000),
      say("Looking at it."),
    ]),
  ];
}

/** A long chat with nothing the free step may clear: each big read is the only read of what it read, or a paid one. The
 *  person's first message carries the app's additions, a finished job wrote one message, and two turns were taken back,
 *  the last one among them. */
function longChat(): Turn[] {
  return [
    turn(
      "t0",
      "Make a 60-second teaser from the interview.",
      [
        ...read("c0", "inspect_media", { media_ref: "m1" }, BIG),
        callPart("f0", "read_file", { path: "D:/scripts/episode-3.pdf", pages: "1-20" }),
        answer("f0", "read_file", {
          ok: true,
          file: "episode-3.pdf",
          kind: "pdf",
          shown: "pages 1-20 of 48",
          text: "INT. STUDIO - DAY",
        }),
        say("I watched the interview and read the script."),
      ],
      {
        attachments: [{ path: "library/media_m1.mp4", kind: "video", caption: "interview" }],
        stateBlock: FIRST_STATE,
      },
    ),
    turn("t1", `${JOB_WAKE_LEAD}\n- the voiceover is ready (media_v2)`, [say("Noted.")], {
      system: true,
    }),
    turn("t2", "use the second take instead", [say("Switched.")], { undone: true }),
    turn("t3", "What does she say about the launch?", [
      ...read("c3", "video_ask", { media_ref: "m1", question: "the launch" }, BIG),
      ...read("c4", "video_ask", { media_ref: "m1", question: "the launch" }, BIG),
      say("She calls it a relief."),
    ]),
    turn("t4", "Now add captions in the style of the brief.", [
      callPart("f4", "read_file", { path: "D:/briefs/captions.docx" }),
      answer("f4", "read_file", { ok: true, kind: "docx", shown: "section 1 of 3", text: "Bold" }),
      say("Adding captions."),
    ]),
    turn("t5", "no, stop", [], { undone: true }),
  ];
}

interface HarnessOptions {
  send?: Send;
  /** The work that made the compaction is no longer current when it is written (a new message, another project). */
  superseded?: boolean;
  calibration?: Calibration | null;
  stateBlock?: CompactorDeps["stateBlock"];
}

/** Deps over an in-memory chat, as the chat store provides them. */
function harness(start: Turn[], opts: HarnessOptions = {}) {
  let turns = start;
  const send = vi.fn<Send>(opts.send ?? (async () => reply()));
  const commit = vi.fn<CompactorDeps["commit"]>((turnId, part) => {
    if (opts.superseded) return false;
    turns = turns.map((t) => (t.id === turnId ? { ...t, parts: [...t.parts, part] } : t));
    return true;
  });
  const stateBlock = vi.fn<CompactorDeps["stateBlock"]>(opts.stateBlock ?? (async () => STATE));
  const frames = vi.fn<CompactorDeps["frames"]>(async () => [FRAME]);
  const deps: CompactorDeps = {
    turns: () => turns,
    commit,
    send,
    stateBlock,
    frames,
    calibration: () => opts.calibration ?? null,
    isPaid: (tool) => tool === "video_ask",
    identity: () => ({ ...IDENTITY }),
    newId: () => "k1",
    now: () => NOW,
  };
  return { deps, send, commit, stateBlock, frames, chat: () => turns };
}

function options(over: Partial<CompactOptions> = {}): CompactOptions {
  return {
    trigger: "auto",
    force: false,
    window: 1_000_000,
    signal: new AbortController().signal,
    ...over,
  };
}

const signal = (): AbortSignal => new AbortController().signal;

/** What a promise rejected with; the test fails if it resolved. */
function failure(p: Promise<unknown>): Promise<Error> {
  return p.then(
    () => {
      throw new Error("expected it to fail");
    },
    (e: unknown) => e as Error,
  );
}

const stopped = (): Error =>
  Object.assign(new Error("The operation was aborted."), { name: "AbortError" });

/** A summary call that waits until it is stopped, as fetch does; `sending` resolves once it was made. */
function waitingSend(): { send: Send; sending: Promise<void> } {
  let made!: () => void;
  const sending = new Promise<void>((resolve) => (made = resolve));
  const send: Send = (_body, callSignal) => {
    made();
    return new Promise((_resolve, reject) => {
      if (callSignal.aborted) reject(stopped());
      callSignal.addEventListener("abort", () => reject(stopped()), { once: true });
    });
  };
  return { send, sending };
}

/** The chat's estimate once the reads `ids` are cleared in turn `turnId`. */
const clearedEstimate = (turns: Turn[], turnId: string, ids: string[]): number =>
  historyEstimate(withPart(turns, turnId, clearing(ids)), null);
/** A window whose COMPACT_AT share a chat of `estimate` tokens has reached (with a token to spare for rounding). */
const reachedBy = (estimate: number): number => Math.floor(estimate / COMPACT_AT) - 1;
/** A window whose COMPACT_AT share a chat of `estimate` tokens is still below. */
const roomFor = (estimate: number): number => Math.ceil(estimate / COMPACT_AT) + 1;

function reading(window: number): WindowReading {
  return { model: "gpt-6-luna", window, reply_reserve: 32_768, input_tokens: 0 };
}

interface GateOptions {
  reading: WindowReading;
  request?: { trigger: "manual" | "retry"; focus?: string } | null;
  auto?: boolean;
  /** How the server reads the round's request: "legacy" for one that does not rebuild the model's input from the
   *  transcript (an older server), where no summary can be asked for. Default "client". */
  history?: HistoryMode;
}

/** The chat store's side of the gate, over the harness's chat: the round's request is the history as the chat sends it
 *  now, with its pictures. `log` records when a compaction began and how it ended; `built` every request it built. */
function gate(h: { chat: () => Turn[] }, opts: GateOptions) {
  let request = opts.request ?? null;
  const log: string[] = [];
  const built: OutgoingRound[] = [];
  const takeRequest = vi.fn<RoundGate["takeRequest"]>(() => {
    const taken = request;
    request = null;
    return taken;
  });
  const build = vi.fn<RoundGate["build"]>(async () => {
    const turns = h.chat();
    const round: OutgoingRound = {
      history: opts.history ?? "client",
      body: {
        transcript: { requests: requestsForHistory(turns) },
        history_frames: Array.from({ length: historyFrameCount(turns) }, () => FRAME),
      },
    };
    built.push(round);
    return round;
  });
  const g: RoundGate = {
    window: () => opts.reading,
    build,
    takeRequest,
    autoAllowed: () => opts.auto ?? true,
    started: (trigger) => void log.push(`started ${trigger}`),
    ended: (outcome) => void log.push(`ended ${outcome?.kind ?? "null"}`),
  };
  return { gate: g, log, takeRequest, build, built };
}

/** What the gate hands the round: the refusal, or null when the request it built goes out. */
async function roundAnswer(
  deps: CompactorDeps,
  g: RoundGate,
  s: AbortSignal,
): Promise<RoundResultDTO | null> {
  const prepared = await prepareRound(deps, g, s);
  return "refusal" in prepared ? prepared.refusal : null;
}

describe("compactOnce: the free step comes first", () => {
  it("clears the old bulky reads, in the last turn, and asks for no summary when that is enough", async () => {
    const start = staleReads();
    const h = harness(start);
    const out = await compactOnce(h.deps, options());

    expect(h.send).not.toHaveBeenCalled();
    expect(h.commit).toHaveBeenCalledTimes(1);
    const [turnId, part] = h.commit.mock.calls[0];
    expect(out).toEqual({ kind: "compacted", part });
    expect(turnId).toBe("t2");
    expect(part).toMatchObject({
      kind: COMPACTION_PART,
      id: "k1",
      method: "cleared",
      trigger: "auto",
      at: new Date(NOW).toISOString(),
    });
    expect([...part.cleared].sort()).toEqual(["c0", "c1"]);
    // A clearing is free: it has no summary and no cost, not even a cost of nothing.
    expect(part).not.toHaveProperty("summary_text");
    expect(part).not.toHaveProperty("credits");
    expect(part.before_tokens).toBe(historyEstimate(start, null));
    expect(part.after_tokens).toBeLessThan(part.before_tokens);
    // What it records is what the chat now measures.
    expect(part.after_tokens).toBe(historyEstimate(h.chat(), null));
    // From now on the model gets no word of the old reads and the latest read whole; the chat keeps every output.
    const next = JSON.stringify(requestsForHistory(h.chat()));
    expect(next).not.toContain("OUT-c0");
    expect(next).not.toContain("OUT-c1");
    expect(next).toContain("OUT-c2");
    const kept = JSON.stringify(h.chat());
    for (const id of ["c0", "c1", "c2"]) expect(kept).toContain(`OUT-${id}`);
  });

  it("makes it in the last turn the chat has not taken back", async () => {
    const h = harness([
      ...staleReads(),
      turn("t3", "undo that", [say("Undone.")], { undone: true }),
    ]);
    await compactOnce(h.deps, options());
    expect(h.commit.mock.calls.map(([turnId]) => turnId)).toEqual(["t2"]);
  });

  it("asks for a summary when clearing alone would leave the chat at COMPACT_AT of the window or more", async () => {
    const cleared = clearedEstimate(staleReads(), "t2", ["c0", "c1"]);

    const enough = harness(staleReads());
    await compactOnce(enough.deps, options({ window: roomFor(cleared) }));
    expect(enough.send).not.toHaveBeenCalled();
    expect(enough.commit.mock.calls.map(([, part]) => part.method)).toEqual(["cleared"]);

    const start = staleReads();
    const rounds = new Map(requestsForHistory(start).map((r) => [r.id, r]));
    const short = harness(start);
    await compactOnce(short.deps, options({ window: reachedBy(cleared) }));
    expect(short.send).toHaveBeenCalledTimes(1);
    expect(short.commit.mock.calls.map(([, part]) => part.method)).toEqual(["summary"]);
    // The summary is asked over what the rounds sent, old reads included, so the provider's cache serves it.
    const [body] = short.send.mock.calls[0];
    expect(body.requests.map((r) => r.id)).toEqual(["t0", "t1"]);
    for (const r of body.requests) {
      const { typed: _typed, from_app: _fromApp, ...message } = r.message!;
      expect({ ...r, message }).toEqual(rounds.get(r.id));
    }
  });

  it("asks for the summary the person asked for even when clearing alone would do", async () => {
    const h = harness(staleReads());
    await compactOnce(h.deps, options({ trigger: "manual", force: true }));
    expect(h.send).toHaveBeenCalledTimes(1);
    expect(h.commit.mock.calls[0][1]).toMatchObject({ method: "summary", trigger: "manual" });
  });
});

describe("compactOnce: the summary", () => {
  it("is asked for the turns before the last one, each with the person's own words or marked as the app's", async () => {
    const start = longChat();
    const rounds = new Map(requestsForHistory(start).map((r) => [r.id, r]));
    const h = harness(start);
    await compactOnce(
      h.deps,
      options({ trigger: "manual", focus: "keep the captions style", force: true }),
    );

    expect(h.send).toHaveBeenCalledTimes(1);
    const [body] = h.send.mock.calls[0];
    expect(body).toMatchObject({
      ...IDENTITY,
      trigger: "manual",
      focus: "keep the captions style",
      history_frames: [FRAME],
    });
    // Up to the last turn the chat has not taken back (t4), which stays in full; the turns taken back are left out.
    expect(body.requests.map((r) => r.id)).toEqual(["t0", "t1", "t3"]);
    const [first, wake, third] = body.requests;
    expect(first.message?.typed).toBe("Make a 60-second teaser from the interview.");
    // The model's text carries what the app added to the message; the words the server may quote do not.
    expect(first.message?.text).toContain(FIRST_STATE);
    expect(first.message?.text).toContain("library/media_m1.mp4");
    expect(first.message?.typed).not.toContain("[Project state");
    expect(first.message).not.toHaveProperty("from_app");
    expect(wake.message?.from_app).toBe(true);
    expect(wake.message).not.toHaveProperty("typed");
    expect(third.message?.typed).toBe("What does she say about the launch?");
    // Otherwise each is the message the chat's rounds send, so the provider's cache serves it.
    for (const r of body.requests) {
      const { typed: _typed, from_app: _fromApp, ...message } = r.message!;
      expect({ ...r, message }).toEqual(rounds.get(r.id));
    }
    // The pictures re-sent are those of the turns it summarizes, never the turn kept in full.
    const looked = h.frames.mock.calls[0][0].map((t) => t.id);
    expect(looked).toEqual(expect.arrayContaining(["t0", "t1", "t3"]));
    expect(looked).not.toContain("t4");
  });

  it("is written into the last turn with what the chat needs from it later", async () => {
    const start = longChat();
    const h = harness(start);
    const out = await compactOnce(h.deps, options({ force: true }));

    expect(h.commit).toHaveBeenCalledTimes(1);
    const [turnId, part] = h.commit.mock.calls[0];
    expect(out).toEqual({ kind: "compacted", part });
    expect(turnId).toBe("t4");
    expect(part).toMatchObject({
      kind: COMPACTION_PART,
      id: "k1",
      method: "summary",
      trigger: "auto",
      summary: SUMMARY,
      summary_text: SUMMARY_TEXT,
      credits: 2,
      state_block: STATE,
      at: new Date(NOW).toISOString(),
    });
    // The files read before the turn it is made in; the one read in that turn is still sent whole.
    expect(part.files_read).toEqual([
      { path: "D:/scripts/episode-3.pdf", kind: "pdf", shown: "pages 1-20 of 48" },
    ]);
    // A paid read is never cleared, however stale: reading it again would bill the person again.
    expect(part.cleared).toEqual([]);
    expect(part).not.toHaveProperty("carried");
    expect(part.before_tokens).toBe(historyEstimate(start, null));
    expect(part.after_tokens).toBeLessThan(part.before_tokens);
    // From now on the model gets the summary as one opening message, then the turn it was made in.
    const next = requestsForHistory(h.chat());
    expect(next.slice(0, 2).map((r) => r.id)).toEqual(["compaction-k1", "t4"]);
    const lead = next[0].message?.text ?? "";
    expect(lead.startsWith(LEAD_HEAD)).toBe(true);
    expect(lead.endsWith(CHAT_POINTER)).toBe(true);
    expect(lead).toContain(SUMMARY_TEXT);
    expect(lead).toContain(STATE);
    expect(lead).toContain("D:/scripts/episode-3.pdf");
    const json = JSON.stringify(next);
    for (const id of ["c0", "c3", "c4"]) expect(json).not.toContain(`OUT-${id}`);
  });

  it("carries the person's requests and the files of the summary before it", async () => {
    const s1 = summaryPart("s1", {
      summary: {
        goal: "A teaser.",
        requests_verbatim: ["Make a teaser from the interview.", "Keep her voice above the music."],
        earlier_requests: "",
        done: [],
        decisions: [],
        todo: [],
        failed: [],
      },
      summary_text: "Goal: a teaser. Done: the intro.",
      carried: ["Use the blue grade everywhere."],
      files_read: [{ path: "D:/briefs/brief.txt", kind: "text" }],
    });
    const h = harness([
      turn(
        "t0",
        "Use the blue grade everywhere.",
        read("c0", "inspect_media", { media_ref: "m1" }, BIG),
      ),
      turn("t1", "Keep her voice above the music.", [
        ...read("c1", "inspect_media", { media_ref: "m2" }, BIG),
        s1,
        say("Carrying on."),
      ]),
      turn("t2", "Add a title card from the script.", [
        callPart("f2", "read_file", { path: "D:/scripts/titles.pdf" }),
        answer("f2", "read_file", { ok: true, kind: "pdf", shown: "page 1 of 1", text: "TITLE" }),
        ...read("c2", "inspect_media", { media_ref: "m3" }, BIG),
      ]),
      turn("t3", "Now export it.", [say("Exporting.")]),
    ]);
    await compactOnce(h.deps, options({ force: true }));

    // The summary in force stands for the turns before it, marked as the app's.
    const [body] = h.send.mock.calls[0];
    expect(body.requests.map((r) => r.id)).toEqual(["compaction-s1", "t1", "t2"]);
    expect(body.requests[0].message?.from_app).toBe(true);
    expect(body.requests[0].message).not.toHaveProperty("typed");
    expect(body.requests[0].message?.text?.startsWith(LEAD_HEAD)).toBe(true);
    const part = h.commit.mock.calls[0][1];
    expect(part.carried).toEqual([
      "Use the blue grade everywhere.",
      "Make a teaser from the interview.",
      "Keep her voice above the music.",
    ]);
    expect(part).not.toHaveProperty("carried_dropped");
    expect(part.files_read).toEqual([
      { path: "D:/briefs/brief.txt", kind: "text" },
      { path: "D:/scripts/titles.pdf", kind: "pdf", shown: "page 1 of 1" },
    ]);
  });

  it.each<[string, Record<string, unknown>, number | undefined]>([
    ["a cost", { credits: 2 }, 2],
    ["a cost of nothing", { credits: 0 }, 0],
    ["no cost", {}, undefined],
    ["a cost that is not a number", { credits: "2" }, undefined],
    ["a cost below nothing", { credits: -1 }, undefined],
    ["a cost of null", { credits: null }, undefined],
  ])(
    "records what it cost only when the server said so, never a made-up zero: %s",
    async (_what, cost, expected) => {
      const { credits: _credits, ...rest } = reply();
      const h = harness(longChat(), { send: async () => ({ ...rest, ...cost }) });
      await compactOnce(h.deps, options({ force: true }));
      const part = h.commit.mock.calls[0][1];
      if (expected === undefined) expect(part).not.toHaveProperty("credits");
      else expect(part.credits).toBe(expected);
    },
  );

  it("is made without the project state when that cannot be read", async () => {
    const unreadable: CompactorDeps["stateBlock"][] = [
      async () => null,
      async () => {
        throw new Error("no project is open");
      },
    ];
    for (const stateBlock of unreadable) {
      const h = harness(longChat(), { stateBlock });
      expect((await compactOnce(h.deps, options({ force: true }))).kind).toBe("compacted");
      expect(h.commit.mock.calls[0][1]).not.toHaveProperty("state_block");
    }
  });

  describe("its size after, as the folded line shows it", () => {
    /** The part a summary writes when the server counts `after` and the turn kept in full ends with `said`. */
    async function made(
      after: unknown,
      said = "Adding captions.",
      summaryText = SUMMARY_TEXT,
    ): Promise<CompactionPart> {
      const chat = longChat().map((t) =>
        t.id === "t4" ? { ...t, parts: [...t.parts.slice(0, -1), say(said)] } : t,
      );
      const h = harness(chat, {
        send: async () => reply({ after_tokens: after, summary_text: summaryText }),
      });
      await compactOnce(h.deps, options({ force: true }));
      return h.commit.mock.calls[0][1];
    }

    it("takes the server's own count as it is, and adds what only the app sends", async () => {
      const base = await made(47_000);
      // The server's count moves the line by exactly as much as it moves.
      expect((await made(57_000)).after_tokens).toBe(base.after_tokens + 10_000);
      // The turn kept in full is sent by the app alone: it is counted on top, never left out.
      expect(base.after_tokens).toBeGreaterThan(47_000);
      const longer = await made(47_000, `Adding captions. ${"y".repeat(40_000)}`);
      expect(longer.after_tokens - base.after_tokens).toBeGreaterThanOrEqual(10_000);
      expect(longer.after_tokens - base.after_tokens).toBeLessThanOrEqual(10_010);
      // The summary is in the server's count already: a longer one is not counted a second time.
      const wordier = await made(47_000, undefined, `${SUMMARY_TEXT}\n${"z".repeat(40_000)}`);
      expect(Math.abs(wordier.after_tokens - base.after_tokens)).toBeLessThanOrEqual(2);
    });

    it.each([undefined, 0, -5, "47K", Number.NaN])(
      "is the app's own estimate of the next request when the server gives no count (%s)",
      async (after) => {
        const h = harness(longChat(), { send: async () => reply({ after_tokens: after }) });
        await compactOnce(h.deps, options({ force: true }));
        expect(h.commit.mock.calls[0][1].after_tokens).toBe(historyEstimate(h.chat(), null));
      },
    );
  });
});

describe("compactOnce: nothing to compact", () => {
  it("does nothing to a chat with no turn before its last, whoever asked", async () => {
    const chats: Turn[][] = [
      [turn("t0", "hi", [say("Hello.")])],
      [turn("t0", "hi", [say("Hello.")], { undone: true }), turn("t1", "again", [say("Hi.")])],
      [turn("t0", "hi", [say("Hello.")], { undone: true })],
      [],
    ];
    for (const start of chats)
      for (const force of [false, true]) {
        const h = harness(start);
        expect(await compactOnce(h.deps, options({ force, window: 40_000 }))).toEqual({
          kind: "nothing",
        });
        expect(h.send).not.toHaveBeenCalled();
        expect(h.commit).not.toHaveBeenCalled();
      }
  });

  it("only clears when the one turn read the same thing twice", async () => {
    const h = harness([
      turn("t0", "Look at it twice.", [
        ...read("c0", "get_timeline", {}, BIG),
        ...read("c1", "get_timeline", {}, 3_000),
      ]),
    ]);
    const out = await compactOnce(h.deps, options({ trigger: "manual", force: true }));
    expect(h.send).not.toHaveBeenCalled();
    expect(out.kind).toBe("compacted");
    expect(h.commit.mock.calls[0][1]).toMatchObject({ method: "cleared", cleared: ["c0"] });
  });

  it("asks for no second summary when nothing came before the turn that holds the first", async () => {
    const h = harness([
      turn("t0", "Make a teaser.", read("c0", "inspect_media", { media_ref: "m1" }, BIG)),
      turn("t1", "Add captions.", [summaryPart("s1"), say("Adding captions.")]),
    ]);
    expect(await compactOnce(h.deps, options({ trigger: "manual", force: true }))).toEqual({
      kind: "nothing",
    });
    expect(h.send).not.toHaveBeenCalled();
    expect(h.commit).not.toHaveBeenCalled();
  });
});

describe("compactOnce: what the server answers", () => {
  const nothingToCompact = async (): Promise<unknown> => {
    throw new RoundHttpError(409, "nothing_to_compact", NOTHING_TO_COMPACT);
  };

  it("keeps the free clearing when the server finds nothing to summarize (409)", async () => {
    const start = staleReads();
    const h = harness(start, { send: nothingToCompact });
    const out = await compactOnce(
      h.deps,
      options({ window: reachedBy(clearedEstimate(start, "t2", ["c0", "c1"])) }),
    );
    expect(h.send).toHaveBeenCalledTimes(1);
    expect(out.kind).toBe("compacted");
    expect(h.commit).toHaveBeenCalledTimes(1);
    const [turnId, part] = h.commit.mock.calls[0];
    expect(turnId).toBe("t2");
    expect(part.method).toBe("cleared");
    expect([...part.cleared].sort()).toEqual(["c0", "c1"]);
    expect(part).not.toHaveProperty("credits");
  });

  it("is nothing when the server finds nothing to summarize and nothing could be cleared (409)", async () => {
    const h = harness(longChat(), { send: nothingToCompact });
    expect(await compactOnce(h.deps, options({ force: true }))).toEqual({ kind: "nothing" });
    expect(h.commit).not.toHaveBeenCalled();
  });

  it("writes nothing, not even the clearing, when even the summary request does not fit (413)", async () => {
    const start = staleReads();
    const h = harness(start, {
      send: async () => {
        throw new RoundHttpError(413, CONTEXT_TOO_LONG, TOO_LONG);
      },
    });
    const out = await compactOnce(
      h.deps,
      options({ window: reachedBy(clearedEstimate(start, "t2", ["c0", "c1"])) }),
    );
    expect(out).toEqual({ kind: "too_large" });
    expect(h.commit).not.toHaveBeenCalled();
  });

  it.each<[string, Send]>([
    [
      "the server failed (500)",
      async () => {
        throw new RoundHttpError(500, null, "Internal Server Error");
      },
    ],
    [
      // The summary was not written (the model failed, or its answer was cut): the chat keeps its whole history.
      "the server could not write the summary (502 compaction_failed)",
      async () => {
        throw new RoundHttpError(
          502,
          "compaction_failed",
          JSON.stringify({ detail: { error: "compaction_failed", error_code: "" } }),
        );
      },
    ],
    [
      "the connection dropped",
      async () => {
        throw new TypeError("Failed to fetch");
      },
    ],
    ["the answer's summary text is blank", async () => reply({ summary_text: "  " })],
    ["the answer has no summary", async () => reply({ summary: "Goal: a teaser." })],
    ["the answer is not an object", async () => "Goal: a teaser."],
    ["the answer is empty", async () => null],
  ])("leaves the chat as it was when %s", async (_what, send) => {
    const start = staleReads();
    const before = JSON.stringify(start);
    const h = harness(start, { send });
    const out = await compactOnce(
      h.deps,
      options({ window: reachedBy(clearedEstimate(start, "t2", ["c0", "c1"])) }),
    );
    expect(out.kind).toBe("failed");
    expect(h.commit).not.toHaveBeenCalled();
    expect(JSON.stringify(h.chat())).toBe(before);
  });

  it("hands back the failure it was given", async () => {
    const error = new RoundHttpError(500, null, "Internal Server Error");
    const h = harness(longChat(), {
      send: async () => {
        throw error;
      },
    });
    const out = await compactOnce(h.deps, options({ force: true }));
    expect(out.kind === "failed" && out.error).toBe(error);
  });
});

describe("compactOnce: Stop, a newer message, and failures that end the turn", () => {
  // Finding 1 of the review of #182: nothing billed starts after Stop. The summary call is the paid one; a Stop that came
  // while its pictures were read must keep it from being sent at all, not only from being written.
  it("sends no summary when Stop comes while the pictures for it are read", async () => {
    const controller = new AbortController();
    const h = harness(longChat());
    h.frames.mockImplementation(async () => {
      controller.abort();
      return [FRAME];
    });
    const pending = compactOnce(h.deps, options({ force: true, signal: controller.signal }));
    expect((await failure(pending)).name).toBe("AbortError");
    expect(h.send).not.toHaveBeenCalled();
    expect(h.commit).not.toHaveBeenCalled();
  });

  it("writes nothing when Stop ends the summary call", async () => {
    const controller = new AbortController();
    const { send, sending } = waitingSend();
    const start = longChat();
    const before = JSON.stringify(start);
    const h = harness(start, { send });
    const pending = compactOnce(h.deps, options({ force: true, signal: controller.signal }));
    await sending;
    controller.abort();
    expect((await failure(pending)).name).toBe("AbortError");
    expect(h.commit).not.toHaveBeenCalled();
    expect(JSON.stringify(h.chat())).toBe(before);
  });

  it("writes nothing when the summary arrives after Stop (the call ignored it)", async () => {
    const controller = new AbortController();
    const h = harness(longChat(), {
      send: async () => {
        controller.abort();
        return reply();
      },
    });
    const pending = compactOnce(h.deps, options({ force: true, signal: controller.signal }));
    expect((await failure(pending)).name).toBe("AbortError");
    expect(h.commit).not.toHaveBeenCalled();
  });

  it("writes nothing, not even the clearing, when Stop comes with the server's refusal", async () => {
    const controller = new AbortController();
    const start = staleReads();
    const h = harness(start, {
      send: async () => {
        controller.abort();
        throw new RoundHttpError(409, "nothing_to_compact", NOTHING_TO_COMPACT);
      },
    });
    const window = reachedBy(clearedEstimate(start, "t2", ["c0", "c1"]));
    await failure(compactOnce(h.deps, options({ window, signal: controller.signal })));
    expect(h.commit).not.toHaveBeenCalled();
  });

  it("writes no clearing after Stop", async () => {
    const controller = new AbortController();
    controller.abort();
    const h = harness(staleReads());
    const pending = compactOnce(h.deps, options({ signal: controller.signal }));
    expect((await failure(pending)).name).toBe("AbortError");
    expect(h.commit).not.toHaveBeenCalled();
  });

  it("ends as stopped when the work was superseded before it could be written", async () => {
    for (const [start, force] of [
      [staleReads(), false],
      [longChat(), true],
    ] as const) {
      const h = harness(start, { superseded: true });
      expect((await failure(compactOnce(h.deps, options({ force })))).name).toBe("AbortError");
      expect(h.chat()).toBe(start);
    }
  });

  it.each<[string, () => Error]>([
    ["the credits ran out", () => new CreditLimitError({ used: 500, limit: 500 })],
    ["the session is gone", () => new SessionExpiredError()],
    ["an update is needed", () => new ClientUpdateRequiredError()],
  ])("ends the turn, as a round would, when %s", async (_what, make) => {
    const error = make();
    const start = staleReads();
    const h = harness(start, {
      send: async () => {
        throw error;
      },
    });
    const window = reachedBy(clearedEstimate(start, "t2", ["c0", "c1"]));
    expect(await failure(compactOnce(h.deps, options({ window })))).toBe(error);
    expect(h.commit).not.toHaveBeenCalled();
  });
});

describe("historyEstimate, historyFrameCount and withPart", () => {
  it("counts each picture the history re-sends: none refused, taken back or cleared, and no more than the rounds send", () => {
    const looked: Part = {
      ...answer("c1", "inspect_media", { ok: true, text: "three frames" }),
      frame_refs: [
        { path: "internals/cache/frames/c1_0.jpg", refused: true },
        { path: "internals/cache/frames/c1_1.jpg" },
        { path: "internals/cache/frames/c1_2.jpg", caption: "@2s" },
      ],
    };
    const turns = [
      turn("t0", "look", read("c0", "get_timeline", {}, 3_000, 2)),
      turn("t1", "look closer", [callPart("c1", "inspect_media", { media_ref: "m1" }), looked]),
      turn("t2", "and that", read("c2", "inspect_media", { media_ref: "m2" }, 100, 4), {
        undone: true,
      }),
      turn("t3", "again", read("c3", "get_timeline", {}, 3_000)),
    ];
    expect(historyFrameCount(turns)).toBe(4);
    expect(historyFrameCount(withPart(turns, "t3", clearing(["c0"])))).toBe(2);

    const many = [
      turn("t0", "every frame", read("c0", "inspect_media", {}, 100, HISTORY_FRAMES_MAX + 1)),
    ];
    expect(historyFrameCount(many)).toBeGreaterThan(0);
    expect(historyFrameCount(many)).toBeLessThanOrEqual(HISTORY_FRAMES_MAX);
  });

  it("counts a picture the model is shown, and not one the provider refused", () => {
    const shown = [turn("t0", "look", read("c0", "inspect_media", { media_ref: "m1" }, 100, 2))];
    const refused = shown.map((t) => ({
      ...t,
      parts: t.parts.map((p) => {
        const refs = p.frame_refs;
        if (!Array.isArray(refs)) return p;
        return { ...p, frame_refs: refs.map((r: object) => ({ ...r, refused: true })) };
      }),
    }));
    expect(historyEstimate(shown, null)).toBeGreaterThan(historyEstimate(refused, null));
  });

  it("adds a part at the end of the named turn only, and changes nothing it was given", () => {
    const start = staleReads();
    const before = JSON.stringify(start);
    const part = clearing(["c0"]);
    const out = withPart(start, "t1", part);
    expect(out.map((t) => t.id)).toEqual(["t0", "t1", "t2"]);
    expect(out[1].parts).toEqual([...start[1].parts, part]);
    expect(out[0]).toEqual(start[0]);
    expect(out[2]).toEqual(start[2]);
    expect(JSON.stringify(start)).toBe(before);
    expect(withPart(start, "t9", part)).toEqual(start);
  });
});

describe("prepareRound: the gate before every model round", () => {
  // Finding 3 of the review of #182: these two cases used to say that a chat no round had measured was sent as it was,
  // and that only a compaction asked for ran then. The window is now never unknown (the store holds such a chat to the
  // window it assumes, compaction.ts assumedWindow); what stays out of compaction is a server that cannot take one.
  it("where no summary can be asked for (an older server), compacts nothing, even when asked, and refuses what does not fit", async () => {
    const start = staleReads();
    const estimate = historyEstimate(start, null);
    const window = Math.floor(estimate / 2);
    const h = harness(start);
    const g = gate(h, {
      reading: reading(window),
      history: "legacy",
      request: { trigger: "manual" },
    });
    expect(await roundAnswer(h.deps, g.gate, signal())).toMatchObject({
      kind: "error",
      error_code: CONTEXT_TOO_LONG,
      input_tokens: estimate,
      window,
      // "Compact and retry" cannot help there: the card offers only a new chat.
      compactable: false,
    });
    expect(h.send).not.toHaveBeenCalled();
    expect(h.commit).not.toHaveBeenCalled();
    expect(g.takeRequest).not.toHaveBeenCalled();
    expect(g.log).toEqual([]);
  });

  it("where no summary can be asked for, sends a round that fits, past COMPACT_AT of the window or not", async () => {
    const start = staleReads();
    const h = harness(start);
    const g = gate(h, {
      reading: reading(reachedBy(historyEstimate(start, null))),
      history: "legacy",
    });
    expect(await roundAnswer(h.deps, g.gate, signal())).toBeNull();
    expect(h.send).not.toHaveBeenCalled();
    expect(h.commit).not.toHaveBeenCalled();
  });

  // Review of #182, round 2: the size check measured the chat's history as a server that rebuilds it is sent it, while
  // an older server was sent another request, the chat as it is. What it measures is now the request it built, and that
  // request is what it hands back to be sent.
  it("hands back the very request it built, measured as it is", async () => {
    const counted: Calibration = { input_tokens: 130, units: 100 };
    const h = harness(staleReads(), { calibration: counted });
    const g = gate(h, { reading: reading(1_000_000) });
    const prepared = await prepareRound(h.deps, g.gate, signal());
    expect(g.build).toHaveBeenCalledTimes(1);
    if (!("send" in prepared)) throw new Error("the round was refused");
    expect(prepared.send).toBe(g.built[0]);
    expect(prepared.estimate).toBe(
      estimateTokens(requestUnits(g.built[0].body, g.built[0].history), counted),
    );
  });

  it("builds the request again after a compaction, and hands back the compacted chat's, measured", async () => {
    const start = staleReads();
    const window = reachedBy(historyEstimate(start, null));
    const h = harness(start);
    const g = gate(h, { reading: reading(window) });
    const prepared = await prepareRound(h.deps, g.gate, signal());
    expect(h.commit).toHaveBeenCalledTimes(1);
    expect(g.build).toHaveBeenCalledTimes(2);
    if (!("send" in prepared)) throw new Error("the round was refused");
    expect(prepared.send).toBe(g.built[1]);
    // The old reads go out cleared, not whole, and what was measured is that request.
    const sent = JSON.stringify(prepared.send.body);
    expect(sent).not.toContain("OUT-c0");
    expect(sent).not.toContain("OUT-c1");
    expect(prepared.estimate).toBe(estimateTokens(requestUnits(g.built[1].body, "client"), null));
    expect(prepared.estimate).toBeLessThan(COMPACT_AT * window);
  });

  it("measures an older server's request as that server reads it: the chat as it is, the round's own input and pictures", async () => {
    const start = staleReads();
    const h = harness(start);
    // An older server is sent every turn in full (no compaction applied), and the round's own input and pictures.
    const sent: OutgoingRound = {
      history: "legacy",
      body: {
        transcript: { requests: buildRequests(start) },
        round_input: { user_text: "y".repeat(40_000) },
        attachments: [FRAME, FRAME],
      },
    };
    const size = requestUnits(sent.body, "legacy");
    // Read as a server that rebuilds the history reads it, the same request would have fitted.
    expect(requestUnits(sent.body, "client")).toBeLessThan(size - 10_000);
    const g = gate(h, { reading: reading(size - 1), request: { trigger: "manual" } });
    const refused = await roundAnswer(h.deps, { ...g.gate, build: async () => sent }, signal());
    expect(refused).toMatchObject({
      error_code: CONTEXT_TOO_LONG,
      input_tokens: size,
      compactable: false,
    });
    expect(h.send).not.toHaveBeenCalled();
    expect(h.commit).not.toHaveBeenCalled();
    expect(g.takeRequest).not.toHaveBeenCalled();
    const fits = gate(h, { reading: reading(size) });
    expect(
      await roundAnswer(h.deps, { ...fits.gate, build: async () => sent }, signal()),
    ).toBeNull();
  });

  it("compacts a chat that reached COMPACT_AT of the window, then sends the round that now fits", async () => {
    const start = staleReads();
    const window = reachedBy(historyEstimate(start, null));
    const h = harness(start);
    const g = gate(h, { reading: reading(window) });
    expect(await roundAnswer(h.deps, g.gate, signal())).toBeNull();
    expect(h.send).not.toHaveBeenCalled();
    expect(
      h.commit.mock.calls.map(([turnId, part]) => [turnId, part.method, part.trigger]),
    ).toEqual([["t2", "cleared", "auto"]]);
    expect(historyEstimate(h.chat(), null)).toBeLessThan(COMPACT_AT * window);
    expect(g.log).toEqual(["started auto", "ended compacted"]);
  });

  it("leaves a chat below COMPACT_AT of the window alone", async () => {
    const start = staleReads();
    const h = harness(start);
    const g = gate(h, { reading: reading(roomFor(historyEstimate(start, null))) });
    expect(await roundAnswer(h.deps, g.gate, signal())).toBeNull();
    expect(h.send).not.toHaveBeenCalled();
    expect(h.commit).not.toHaveBeenCalled();
    expect(g.log).toEqual([]);
  });

  it("measures the chat by its last real count", async () => {
    // The same chat is below the share by its size alone, and past it once its real count says it is twice that.
    const start = staleReads();
    const size = historyEstimate(start, null);
    const twice: Calibration = { input_tokens: 2 * size, units: size };
    const h = harness(start, { calibration: twice });
    expect(
      await roundAnswer(h.deps, gate(h, { reading: reading(roomFor(size)) }).gate, signal()),
    ).toBeNull();
    expect(h.commit).toHaveBeenCalledTimes(1);
  });

  it("never compacts by itself once the person took a compaction back, and refuses what does not fit", async () => {
    const start = staleReads();
    const estimate = historyEstimate(start, null);
    const window = Math.floor(estimate / 2);
    const h = harness(start);
    const g = gate(h, { reading: reading(window), auto: false });
    expect(await roundAnswer(h.deps, g.gate, signal())).toMatchObject({
      kind: "error",
      error_code: CONTEXT_TOO_LONG,
      input_tokens: estimate,
      window,
      compactable: true,
    });
    expect(h.send).not.toHaveBeenCalled();
    expect(h.commit).not.toHaveBeenCalled();
    expect(g.log).toEqual([]);
  });

  it("still makes the compaction the person asks for then (Compact and retry), and sends the round", async () => {
    const start = staleReads();
    const h = harness(start);
    const g = gate(h, {
      reading: reading(Math.floor(historyEstimate(start, null) / 2)),
      auto: false,
      request: { trigger: "retry" },
    });
    expect(await roundAnswer(h.deps, g.gate, signal())).toBeNull();
    expect(h.send).toHaveBeenCalledTimes(1);
    expect(h.send.mock.calls[0][0].trigger).toBe("retry");
    expect(g.log).toEqual(["started retry", "ended compacted"]);
  });

  it("takes a request once: the round after it compacts nothing more", async () => {
    const h = harness(staleReads());
    const g = gate(h, {
      reading: reading(1_000_000),
      request: { trigger: "manual", focus: "keep the music cues" },
    });
    expect(await roundAnswer(h.deps, g.gate, signal())).toBeNull();
    expect(await roundAnswer(h.deps, g.gate, signal())).toBeNull();
    expect(g.takeRequest).toHaveBeenCalledTimes(2);
    expect(h.send).toHaveBeenCalledTimes(1);
    expect(h.send.mock.calls[0][0].focus).toBe("keep the music cues");
    expect(h.commit).toHaveBeenCalledTimes(1);
    expect(g.log).toEqual(["started manual", "ended compacted"]);
  });

  it("asks an automatic summary for no focus", async () => {
    const start = longChat();
    const h = harness(start);
    const g = gate(h, { reading: reading(reachedBy(historyEstimate(start, null))) });
    expect(await roundAnswer(h.deps, g.gate, signal())).toBeNull();
    expect(h.send).toHaveBeenCalledTimes(1);
    expect(h.send.mock.calls[0][0].trigger).toBe("auto");
    expect(h.send.mock.calls[0][0]).not.toHaveProperty("focus");
  });

  it("says when a compaction began and how it ended, also when Stop ended it", async () => {
    const controller = new AbortController();
    const { send, sending } = waitingSend();
    const h = harness(staleReads(), { send });
    const g = gate(h, { reading: reading(1_000_000), request: { trigger: "manual" } });
    const pending = roundAnswer(h.deps, g.gate, controller.signal);
    await sending;
    expect(g.log).toEqual(["started manual"]);
    controller.abort();
    expect((await failure(pending)).name).toBe("AbortError");
    expect(g.log).toEqual(["started manual", "ended null"]);
    expect(h.commit).not.toHaveBeenCalled();
  });

  it("refuses, without sending it, a round that still cannot fit after the compaction failed", async () => {
    const start = staleReads();
    const window = reachedBy(clearedEstimate(start, "t2", ["c0", "c1"]));
    const counted: Calibration = { input_tokens: 110, units: 100 };
    const h = harness(start, {
      calibration: counted,
      send: async () => {
        throw new RoundHttpError(500, null, "Internal Server Error");
      },
    });
    const g = gate(h, { reading: reading(window) });
    const refused = await roundAnswer(h.deps, g.gate, signal());
    // The one call made was the summary's; the round itself is refused here, before anything is sent for it.
    expect(h.send).toHaveBeenCalledTimes(1);
    expect(h.commit).not.toHaveBeenCalled();
    expect(g.log).toEqual(["started auto", "ended failed"]);
    expect(refused).toMatchObject({
      kind: "error",
      pending_calls: [],
      final_text: "",
      usage: {},
      error_code: CONTEXT_TOO_LONG,
      input_tokens: historyEstimate(start, counted),
      window,
      compactable: true,
    });
    expect(refused?.error).toMatch(/GPT-6 Luna/);
    expect(refused?.error).toMatch(/wasn't sent/);
  });

  it("says a compaction cannot help once even the summary request did not fit (413)", async () => {
    const start = staleReads();
    const h = harness(start, {
      send: async () => {
        throw new RoundHttpError(413, CONTEXT_TOO_LONG, TOO_LONG);
      },
    });
    const g = gate(h, { reading: reading(reachedBy(clearedEstimate(start, "t2", ["c0", "c1"]))) });
    expect(await roundAnswer(h.deps, g.gate, signal())).toMatchObject({
      error_code: CONTEXT_TOO_LONG,
      compactable: false,
    });
    expect(g.log).toEqual(["started auto", "ended too_large"]);
    expect(h.commit).not.toHaveBeenCalled();
  });
});

// BUG in compactor.ts, beforeRound (now prepareRound): the refusal says a compaction can help unless the server answered 413.
// When the compaction it has just tried found no turn before the last to summarize and nothing to clear, "Compact and
// retry" runs the same compaction, finds the same nothing and shows the same card again: a button that can never help.
// This fails until `compactable` is false for that outcome too.
describe("a chat whose last turn alone does not fit", () => {
  it("is refused with only Start a new chat: no compaction can make it smaller", async () => {
    const start = [
      turn("t0", "Read me the whole script.", [
        ...read("c0", "read_file", { path: "D:/scripts/all.txt" }, 4 * BIG),
        say("Here it is."),
      ]),
    ];
    const window = Math.floor(historyEstimate(start, null) / 1.1);
    const h = harness(start);
    const g = gate(h, { reading: reading(window) });
    const refused = await roundAnswer(h.deps, g.gate, signal());
    expect(g.log).toEqual(["started auto", "ended nothing"]);
    expect(h.send).not.toHaveBeenCalled();
    expect(refused).toMatchObject({ error_code: CONTEXT_TOO_LONG, compactable: false });
  });
});

// BUG in compactor.ts, historyEstimate (line 104): the estimate is taken over requestsForHistory(turns), which holds every
// turn the person took back (Undo, Restore Checkpoint), while the server builds the model's input from the turns not
// taken back only. A big turn taken back keeps counting: the chat is compacted (a paid summary) or refused as too long
// for words the model is never sent. These fail until the estimate counts only the turns not taken back (and the
// chat's recorded count is measured the same way).
describe("a turn the person took back", () => {
  const start = (): Turn[] => [
    turn("t0", "Make a teaser.", [
      ...read("c0", "inspect_media", { media_ref: "m1" }, 2_000),
      say("Done."),
    ]),
    turn(
      "t1",
      "Read the whole script.",
      [...read("c1", "read_file", { path: "D:/scripts/all.txt" }, 4 * BIG), say("Read it.")],
      { undone: true },
    ),
    turn("t2", "Add a title.", [say("Adding.")]),
  ];

  it("adds nothing to the estimate: the model is never sent it", () => {
    const turns = start();
    expect(historyEstimate(turns, null)).toBe(
      historyEstimate(
        turns.filter((t) => !t.undone),
        null,
      ),
    );
  });

  it("makes no compaction (a paid summary) and no refusal", async () => {
    const h = harness(start());
    const g = gate(h, { reading: reading(272_000) });
    expect(await roundAnswer(h.deps, g.gate, signal())).toBeNull();
    expect(h.send).not.toHaveBeenCalled();
    expect(h.commit).not.toHaveBeenCalled();
  });
});

// ── sendRound: the server's refusal of a round as too long (art-daddy/Akaru#50, round 2) ─────────────────────────────────
//
// The server refuses, before any model call and for free, a request its own count puts over the window, and that count
// need not match the app's measure (round 2's estimate ran about 1.25x the real count). Such a refusal is met as the app's
// own line would have been: one compaction, no question, and the same round once more. A refusal after which something
// ran or may have been charged is never sent again unasked.
// The card is what is left when the compaction cannot run or help, Stop comes first, or the round is refused again; it
// offers "Compact and retry" only while a compaction can still help. One call: at most two sends and one summary.
describe("sendRound: a round the server refuses as too long", () => {
  /** The server's refusal before any model call: nothing ran, nothing was charged. */
  const unsent = (inputTokens = 300_000): RoundResultDTO =>
    ({
      kind: "error",
      pending_calls: [],
      final_text: "",
      error: "too long",
      error_code: CONTEXT_TOO_LONG,
      finish_reason: "",
      usage: { credits: 0 },
      provider_snapshot: {},
      input_tokens: inputTokens,
      window: 272_000,
    }) as RoundResultDTO;
  /** A refusal after a model call of the round ran: charged `credits`, or not known (absent). */
  const ranFirst = (credits?: number): RoundResultDTO =>
    ({
      ...unsent(290_000),
      usage: credits === undefined ? {} : { input_tokens: 231_000, credits },
      ...(credits === undefined
        ? {}
        : { context: { window: 272_000, reply_reserve: 32_768, input_tokens: 231_000 } }),
    }) as RoundResultDTO;
  const answered: RoundResultDTO = {
    kind: "text",
    pending_calls: [],
    final_text: "Done.",
    error: "",
    finish_reason: "stop",
    usage: { credits: 1 },
    provider_snapshot: {},
  };
  const httpRefusal = () =>
    new RoundHttpError(
      413,
      CONTEXT_TOO_LONG,
      JSON.stringify({
        detail: { error: CONTEXT_TOO_LONG, input_tokens: 300_000, window: 272_000 },
      }),
    );

  /** The server's answers to the round's sends, in order; what each send carried. */
  function server(answers: Array<RoundResultDTO | Error>) {
    const sent: OutgoingRound[] = [];
    const send = vi.fn(async (round: OutgoingRound): Promise<RoundResultDTO> => {
      sent.push(round);
      const next = answers.shift();
      if (!next) throw new Error("the server was sent more than it was scripted for");
      if (next instanceof Error) throw next;
      return next;
    });
    return { send, sent };
  }

  /** A window the chat's estimate is far under: no compaction is due by the app's own line. */
  const roomy = (turns: Turn[]) => reading(roomFor(historyEstimate(turns, null)) * 2);

  it("compacts once after a refusal that ran and charged nothing, sends the same round once more, and hands back its answer", async () => {
    const h = harness(longChat());
    const g = gate(h, { reading: roomy(longChat()) });
    const s = server([unsent(), answered]);
    expect(await sendRound(h.deps, g.gate, s.send, signal())).toBe(answered);
    expect(s.send).toHaveBeenCalledTimes(2);
    expect(h.send).toHaveBeenCalledTimes(1);
    expect(h.send.mock.calls[0][0].trigger).toBe("auto");
    expect(g.log).toEqual(["started auto", "ended compacted"]);
    // The second request is built from the compacted chat: it opens with the summary.
    const opening = (r: OutgoingRound) =>
      (r.body.transcript?.requests?.[0] as { message?: { text?: string } }).message?.text ?? "";
    expect(opening(s.sent[0]).startsWith(LEAD_HEAD)).toBe(false);
    expect(opening(s.sent[1]).startsWith(LEAD_HEAD)).toBe(true);
  });

  it("reads the server's HTTP refusal (a refusal before the round runs: nothing spent) the same way", async () => {
    const h = harness(longChat());
    const g = gate(h, { reading: roomy(longChat()) });
    const s = server([httpRefusal(), answered]);
    expect(await sendRound(h.deps, g.gate, s.send, signal())).toBe(answered);
    expect(s.send).toHaveBeenCalledTimes(2);
    expect(h.send).toHaveBeenCalledTimes(1);
  });

  it.each<[string, RoundResultDTO]>([
    ["charged", ranFirst(2.35)],
    ["of a cost not known", ranFirst()],
  ])(
    "never sends again, nor compacts, after a refusal that ran a model call and was %s",
    async (_what, refusal) => {
      const h = harness(longChat());
      const g = gate(h, { reading: roomy(longChat()) });
      const s = server([refusal, answered]);
      expect(await sendRound(h.deps, g.gate, s.send, signal())).toEqual(refusal);
      expect(s.send).toHaveBeenCalledTimes(1);
      expect(h.send).not.toHaveBeenCalled();
      expect(g.log).toEqual([]);
    },
  );

  it("does not compact by itself where the person's Undo said no: the card, with Compact and retry", async () => {
    const h = harness(longChat());
    const g = gate(h, { reading: roomy(longChat()), auto: false });
    const s = server([unsent(), answered]);
    expect(await sendRound(h.deps, g.gate, s.send, signal())).toMatchObject({
      error_code: CONTEXT_TOO_LONG,
      compactable: true,
    });
    expect(s.send).toHaveBeenCalledTimes(1);
    expect(h.send).not.toHaveBeenCalled();
  });

  it("never compacts for an older server, which is sent the chat as it is: the card offers only a new chat", async () => {
    const h = harness(longChat());
    const g = gate(h, { reading: roomy(longChat()), history: "legacy" });
    const s = server([unsent(), answered]);
    expect(await sendRound(h.deps, g.gate, s.send, signal())).toMatchObject({ compactable: false });
    expect(s.send).toHaveBeenCalledTimes(1);
    expect(h.send).not.toHaveBeenCalled();
  });

  it.each<[string, Send | undefined, Turn[], boolean]>([
    // Even the summary request does not fit: the server's 413. Asking again would be refused the same way.
    [
      "refused as too large",
      async () => {
        throw httpRefusal();
      },
      longChat(),
      false,
    ],
    // Nothing before the last turn to summarize, and nothing to clear.
    ["found nothing to compact", undefined, [turn("t0", "Hello.", [say("Hi.")])], false],
    // The summary call failed: the chat is unchanged, and a later try may work.
    [
      "failed",
      async () => {
        throw new RoundHttpError(
          502,
          "compaction_failed",
          '{"detail":{"error":"compaction_failed"}}',
        );
      },
      longChat(),
      true,
    ],
  ])(
    "sends nothing more when the compaction %s, and says whether Compact and retry can still help",
    async (_why, summary, chat, helps) => {
      const h = harness(chat, summary ? { send: summary } : {});
      const g = gate(h, { reading: roomy(chat) });
      const s = server([unsent(), answered]);
      expect(await sendRound(h.deps, g.gate, s.send, signal())).toMatchObject({
        error_code: CONTEXT_TOO_LONG,
        compactable: helps,
      });
      expect(s.send).toHaveBeenCalledTimes(1);
      expect(h.commit).not.toHaveBeenCalled();
    },
  );

  it("hands back the card when the round is refused again, and never sends a third time", async () => {
    const h = harness(longChat());
    const g = gate(h, { reading: roomy(longChat()) });
    const s = server([unsent(), unsent(), answered]);
    // After a summary no other can be made this turn: Compact and retry could not help.
    expect(await sendRound(h.deps, g.gate, s.send, signal())).toMatchObject({
      error_code: CONTEXT_TOO_LONG,
      compactable: false,
    });
    expect(s.send).toHaveBeenCalledTimes(2);
    expect(h.send).toHaveBeenCalledTimes(1);
  });

  it("asks no summary after the round's own compaction was refused as too large: the card offers only a new chat", async () => {
    // The chat passed the app's own line, so its compaction ran before the first send, and the server refused it (413).
    const start = longChat();
    const h = harness(start, {
      send: async () => {
        throw httpRefusal();
      },
    });
    const g = gate(h, { reading: reading(reachedBy(historyEstimate(start, null))) });
    const s = server([unsent(), answered]);
    expect(await sendRound(h.deps, g.gate, s.send, signal())).toMatchObject({ compactable: false });
    expect(h.send).toHaveBeenCalledTimes(1);
    expect(s.send).toHaveBeenCalledTimes(1);
  });

  it("measures that compaction as the server counted: a clearing it would still refuse is not taken as enough", async () => {
    // A long chat with one old read of the timeline the free step can clear (`size` characters), a later read of it, and
    // the message. The app measures it at 77% of the window, under its own line; the server counted it just over.
    const chatWith = (size: number): Turn[] => [
      ...longChat(),
      turn("t6", "Look at the timeline.", [...read("g0", "get_timeline", {}, size), say("Seen.")]),
      turn("t7", "Look again.", [...read("g1", "get_timeline", {}, 3_000), say("Seen again.")]),
      turn("t8", "Now add the title.", [say("On it.")]),
    ];
    const run = async (size: number) => {
      const chat = chatWith(size);
      const ours = historyEstimate(chat, null);
      const window = Math.ceil(ours / 0.77);
      const cut = 1 - clearedEstimate(chat, "t8", ["g0"]) / ours;
      const h = harness(chat);
      const g = gate(h, { reading: reading(window) });
      const s = server([unsent(window + 1), answered]);
      expect(await sendRound(h.deps, g.gate, s.send, signal())).toBe(answered);
      return { cut, h, ours, window, chat };
    };

    // The clearing cuts about a tenth. By the app's own line that would be enough (it lands well under 80%), but counted
    // as the server counts, the request would still be over its line: a summary is asked for.
    const small = await run(40_000);
    expect(small.cut).toBeGreaterThan(0.05);
    expect(small.cut).toBeLessThan(0.2);
    expect(clearedEstimate(small.chat, "t8", ["g0"])).toBeLessThan(COMPACT_AT * small.window);
    expect(small.h.send).toHaveBeenCalledTimes(1);
    expect(small.h.commit.mock.calls.map(([, part]) => part.method)).toEqual(["summary"]);

    // The clearing cuts well over a fifth: enough as the server counts too, and no summary is paid for.
    const big = await run(250_000);
    expect(big.cut).toBeGreaterThan(0.3);
    expect(big.h.send).not.toHaveBeenCalled();
    expect(big.h.commit.mock.calls.map(([, part]) => part.method)).toEqual(["cleared"]);
  });

  it("sends nothing more when Stop comes during that compaction, and leaves the refusal, from which the person may retry", async () => {
    const controller = new AbortController();
    const { send: summary, sending } = waitingSend();
    const h = harness(longChat(), { send: summary });
    const g = gate(h, { reading: roomy(longChat()) });
    const s = server([unsent(), answered]);
    const pending = sendRound(h.deps, g.gate, s.send, controller.signal);
    await sending;
    controller.abort();
    expect(await pending).toMatchObject({ error_code: CONTEXT_TOO_LONG, compactable: true });
    expect(s.send).toHaveBeenCalledTimes(1);
    expect(h.commit).not.toHaveBeenCalled();
  });

  // The rule under every case: whatever the server and the summary call answer, one round is sent at most twice, at most
  // one summary is asked for, and the second send follows only a refusal that ran nothing and charged nothing.
  it("sends a round at most twice and asks at most one summary, the second send only after a refusal that charged nothing", async () => {
    const answers = {
      unsent: () => unsent(),
      unsentHttp: httpRefusal,
      charged: () => ranFirst(2.35),
      unknown: () => ranFirst(),
      answered: () => answered,
    };
    type Kind = keyof typeof answers;
    const summaries = {
      made: async () => reply(),
      tooLarge: async () => {
        throw httpRefusal();
      },
      failed: async () => {
        throw new RoundHttpError(502, "compaction_failed", "{}");
      },
    };
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.constantFrom(...(Object.keys(answers) as Kind[])), {
          minLength: 3,
          maxLength: 3,
        }),
        fc.constantFrom(...(Object.keys(summaries) as (keyof typeof summaries)[])),
        fc.boolean(),
        fc.constantFrom<HistoryMode>("client", "unknown", "legacy"),
        async (given, summary, auto, history) => {
          const h = harness(longChat(), { send: summaries[summary] });
          const g = gate(h, { reading: roomy(longChat()), auto, history });
          const s = server(given.map((k) => answers[k]()));
          await sendRound(h.deps, g.gate, s.send, signal());
          expect(s.send.mock.calls.length).toBeLessThanOrEqual(2);
          expect(h.send.mock.calls.length).toBeLessThanOrEqual(1);
          if (s.send.mock.calls.length === 2) {
            expect(["unsent", "unsentHttp"]).toContain(given[0]);
            expect(h.commit).toHaveBeenCalledTimes(1);
          }
        },
      ),
      { numRuns: 80 },
    );
  });
});

describe("canSummarize: whether a summary could still be made", () => {
  it("is so for turns before the last that no summary stands for, and not after one made in the last turn", () => {
    const chat = longChat();
    expect(canSummarize(chat)).toBe(true);
    const keep = chat.filter((t) => !t.undone).at(-1)!;
    expect(canSummarize(withPart(chat, keep.id, summaryPart("s1")))).toBe(false);
    expect(canSummarize([turn("t0", "Hello.", [say("Hi.")])])).toBe(false);
    expect(canSummarize([])).toBe(false);
  });
});
