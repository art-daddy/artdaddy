// The compaction flow, through the REAL loop and store (art-daddy/backlog#229): only the network, the tools and the disk
// are faked. What is checked is what the NEXT request carries and what the person sees, never how the app got there.
//
//   - a chat whose round reports 230K of a 272K window is compacted before its next step, between two tool calls;
//   - the summary is asked for with the person's own words, and the next round opens with it, the earlier turns gone
//     from what is sent and still on screen;
//   - Undo takes the boundary back (the next round sends the whole chat again) and no compaction runs by itself after;
//   - a chat that cannot fit is refused without being sent, and "Compact and retry" compacts and sends it;
//   - Stop during the summary call leaves the chat exactly as it was and sends nothing more.
import { beforeEach, describe, expect, it, vi } from "vitest";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

vi.mock("../tools/host", () => ({
  openToolHost: vi.fn((id: string) => ({
    projectId: id,
    ready: Promise.resolve(),
    has: (name: string) => name === "get_timeline" || name === "add_text_clips",
    run: vi.fn(async (name: string) =>
      name === "get_timeline"
        ? { ok: true, timeline: { tracks: [] } }
        : { ok: true, clip_ids: ["c9"] },
    ),
    store: () => null,
  })),
}));
vi.mock("../agent/api", () => ({
  inferRound: vi.fn(),
  inferRoundStreaming: vi.fn(),
  compactConversation: vi.fn(),
}));
vi.mock("../agent/attachments", () => ({ collectInferenceAttachments: vi.fn(async () => []) }));
vi.mock("./transcriptFile", () => ({
  loadClientSession: vi.fn(),
  persistSession: vi.fn(),
  persistSessionSoon: vi.fn(),
  persistSessionNow: vi.fn(async () => true),
}));

import { compactConversation, inferRoundStreaming } from "../agent/api";
import { CONTEXT_TOO_LONG, LEAD_HEAD } from "../agent/compaction";
import { RoundHttpError } from "../agent/failureCopy";
import { resetHistoryModeSupport, useChat } from "./chat";
import type { Turn } from "./chatTranscript";
import { useEditor } from "./editor";

const RULE = "Every title you add uses our brand colours: espresso #2B1B14 for the text.";
const WINDOW = 272_000;

type Body = {
  round_input: { user_text?: string; tool_results?: Array<{ call_id: string }> };
  transcript: {
    requests: Array<{ id: string; message?: { text?: string }; response?: unknown[] }>;
  };
};
const rounds: Body[] = [];
type CompactBody = {
  requests: Array<{ id: string; message?: { text?: string; typed?: string; from_app?: true } }>;
  trigger: string;
  focus?: string;
};
const summaries: CompactBody[] = [];

/** What the server answers this round: the next scripted answer, with the window it holds. */
let script: Array<Record<string, unknown>> = [];
const context = (input_tokens: number) => ({
  model: "gpt-6-luna",
  window: WINDOW,
  reply_reserve: 32_768,
  input_tokens,
  cached_tokens: 0,
  continued: 0,
});
const toolRound = (
  call_id: string,
  name: string,
  args: Record<string, unknown>,
  tokens: number,
) => ({
  kind: "tool_calls",
  pending_calls: [{ call_id, name, arguments: args }],
  final_text: "",
  error: "",
  finish_reason: "tool_calls",
  usage: {},
  provider_snapshot: {},
  history_mode: "client",
  context: context(tokens),
});
const textRound = (text: string, tokens: number) => ({
  kind: "text",
  pending_calls: [],
  final_text: text,
  error: "",
  finish_reason: "stop",
  usage: {},
  provider_snapshot: {},
  history_mode: "client",
  context: context(tokens),
});

/** The server's summary, built as the real one is: the person's typed words, oldest first, word for word. */
function summaryFor(body: CompactBody) {
  const typed = body.requests.map((r) => r.message?.typed).filter((t): t is string => !!t);
  return {
    summary: {
      goal: "A vertical promo.",
      requests_verbatim: typed,
      earlier_requests: "",
      done: ["Read the interviews."],
      decisions: [],
      todo: [],
      failed: [],
    },
    summary_text: `Your requests, word for word:\n${typed.map((t, i) => `${i + 1}. ${t}`).join("\n")}`,
    before_tokens: 230_000,
    after_tokens: 40_000,
    usage: { input_tokens: 230_000, output_tokens: 900, cost_usd: 0.02 },
    credits: 2,
  };
}

/** A chat already long: the rule first, then three reads of different interviews (nothing the free step may clear). */
function longChat(): Turn[] {
  const read = (n: number): Turn => ({
    id: `t${n}`,
    userText: `Read interview ${n}.`,
    attachments: [],
    status: "done",
    parts: [
      {
        kind: "tool_call",
        call_id: `r${n}`,
        name: "get_transcript",
        args: { media_ref: `m${n}` },
        round: n,
      },
      {
        kind: "tool_result",
        call_id: `r${n}`,
        name: "get_transcript",
        model_result: { ok: true, words: `word${n} `.repeat(12_000) },
      },
      { kind: "text", text: `Read interview ${n}.` },
    ],
  });
  return [
    {
      id: "t0",
      userText: RULE,
      attachments: [],
      status: "done",
      parts: [{ kind: "text", text: "Noted: espresso for every title." }],
    },
    read(1),
    read(2),
    read(3),
  ];
}

const parts = () => useChat.getState().turns.flatMap((t) => t.parts);
const compactions = () => parts().filter((p) => p.kind === "compaction");
const sentIds = (b: Body) => b.transcript.requests.map((r) => r.id);

beforeEach(() => {
  vi.clearAllMocks();
  rounds.length = 0;
  summaries.length = 0;
  script = [];
  resetHistoryModeSupport();
  (inferRoundStreaming as Any).mockImplementation(async (body: Body) => {
    rounds.push(JSON.parse(JSON.stringify(body)));
    const next = script.shift();
    if (!next) throw new Error("the script ran out of rounds");
    return next;
  });
  (compactConversation as Any).mockImplementation(async (body: CompactBody) => {
    summaries.push(JSON.parse(JSON.stringify(body)));
    return summaryFor(body);
  });
  useEditor.setState({
    projectId: "p1",
    store: { projectDir: "C:/proj", writeProjectText: vi.fn() } as Any,
    timeline: null,
  });
  useChat.setState({
    projectId: "p1",
    transcriptId: "chat-1",
    turns: longChat(),
    session: null,
    providerSnapshot: null,
    streaming: false,
    pending: null,
    closing: false,
    switching: false,
    error: null,
    compacting: null,
    compactionNote: null,
    contextEstimate: null,
    contextMarks: null,
    model: "gpt-6-luna",
    effort: "medium",
    mode: "autopilot",
  });
});

describe("a chat that passes 80% of the window between two steps", () => {
  it("is compacted before the next step, and the next round opens with the summary", async () => {
    script = [
      toolRound("c1", "get_timeline", {}, 230_000), // 85% of the window after the first step
      textRound("The title is on: Winter Blend, in espresso.", 60_000),
    ];
    await useChat.getState().send("Add a title that says Winter Blend.");

    // One summary was asked for, between the two rounds, with the person's own words.
    expect(summaries).toHaveLength(1);
    expect(summaries[0].trigger).toBe("auto");
    expect(summaries[0].requests.map((r) => r.message?.typed)).toEqual([
      RULE,
      "Read interview 1.",
      "Read interview 2.",
      "Read interview 3.",
    ]);
    // The round after it opens with the summary, then the turn it was made in; the earlier turns are not sent.
    expect(rounds).toHaveLength(2);
    const after = rounds[1].transcript.requests;
    expect(after[0].message?.text?.startsWith(LEAD_HEAD)).toBe(true);
    expect(after[0].message?.text).toContain(RULE); // the rule from the first message, word for word
    expect(sentIds(rounds[1])).not.toContain("t1");
    expect(after.at(-1)?.message?.text).toContain("Add a title that says Winter Blend.");
    // The whole chat is still on screen, with one compaction line in the turn it was made in.
    const s = useChat.getState();
    expect(s.turns.map((t) => t.id).slice(0, 4)).toEqual(["t0", "t1", "t2", "t3"]);
    expect(compactions()).toHaveLength(1);
    expect(s.turns.at(-1)?.parts.some((p) => p.kind === "compaction")).toBe(true);
    expect(s.compacting).toBeNull();
    expect(s.turns.at(-1)?.status).toBe("done");
  });

  it("is not compacted below the line", async () => {
    script = [toolRound("c1", "get_timeline", {}, 120_000), textRound("Done.", 121_000)];
    await useChat.getState().send("Add a title that says Winter Blend.");
    expect(summaries).toHaveLength(0);
    expect(sentIds(rounds[1])).toContain("t1");
  });
});

describe("Undo of a compaction", () => {
  it("sends the whole chat again, and nothing compacts by itself afterwards", async () => {
    script = [toolRound("c1", "get_timeline", {}, 230_000), textRound("Done.", 60_000)];
    await useChat.getState().send("Add a title that says Winter Blend.");
    expect(compactions()).toHaveLength(1);

    expect(await useChat.getState().undoCompaction()).toBe(true);
    expect(compactions()[0].undone).toBe(true);

    // The next message: the whole chat is sent, and the line of 80% is passed again with no summary asked for.
    script = [toolRound("c2", "get_timeline", {}, 235_000), textRound("Done again.", 236_000)];
    await useChat.getState().send("Make it bigger.");
    expect(summaries).toHaveLength(1);
    expect(sentIds(rounds.at(-1)!)).toContain("t1");
    expect(rounds.at(-1)!.transcript.requests[0].message?.text?.startsWith(LEAD_HEAD)).toBe(false);
  });

  it("is not offered once the next message is sent", async () => {
    script = [toolRound("c1", "get_timeline", {}, 230_000), textRound("Done.", 60_000)];
    await useChat.getState().send("Add a title that says Winter Blend.");
    script = [textRound("Ok.", 61_000)];
    await useChat.getState().send("Thanks.");
    expect(await useChat.getState().undoCompaction()).toBe(false);
    expect(compactions().every((p) => !p.undone)).toBe(true);
  });
});

describe("a chat too long to send", () => {
  it("is refused without being sent, and Compact and retry compacts it and sends it", async () => {
    // The window was last measured nearly full, and the person took the last compaction back: nothing compacts by itself.
    useChat.setState({
      session: {
        cost_usd: 0,
        input_tokens: 0,
        output_tokens: 0,
        reasoning_tokens: 0,
        approval_mode: "autopilot",
        finished: true,
        pending: false,
        context: { window: WINDOW, reply_reserve: 32_768, input_tokens: 270_000 },
      },
      contextEstimate: { input_tokens: 270_000, units: 70_000 },
    });
    useChat.setState((s) => ({
      turns: s.turns.map((t, i) =>
        i === 3
          ? {
              ...t,
              parts: [
                ...t.parts,
                {
                  kind: "compaction",
                  id: "old",
                  method: "cleared",
                  trigger: "auto",
                  cleared: [],
                  before_tokens: 1,
                  after_tokens: 1,
                  undone: true,
                },
              ],
            }
          : t,
      ),
    }));
    await useChat.getState().send("Add a title that says Winter Blend.");

    // Nothing reached the server, and the turn ends in the card's refusal, not the banner.
    expect(rounds).toHaveLength(0);
    const last = useChat.getState().turns.at(-1)!;
    expect(last.status).toBe("error");
    const refusal = last.parts.find((p) => p.kind === "error")!;
    expect(refusal.error_code).toBe(CONTEXT_TOO_LONG);
    expect(refusal.window).toBe(WINDOW);
    expect(Number(refusal.input_tokens)).toBeGreaterThan(WINDOW);
    expect(useChat.getState().error).toBeNull();
    expect(useChat.getState().canRetry).toBe(true);

    script = [textRound("The title is on.", 80_000)];
    await useChat.getState().compactAndRetry();
    expect(summaries).toHaveLength(1);
    expect(summaries[0].trigger).toBe("retry");
    expect(rounds).toHaveLength(1);
    expect(rounds[0].transcript.requests[0].message?.text?.startsWith(LEAD_HEAD)).toBe(true);
    expect(useChat.getState().turns.at(-1)?.status).toBe("done");
  });

  it("shows the server's own refusal as the card, with its numbers", async () => {
    script = [
      {
        kind: "error",
        pending_calls: [],
        final_text: "",
        error: "too long",
        error_code: CONTEXT_TOO_LONG,
        input_tokens: 291_000,
        window: WINDOW,
        finish_reason: "",
        usage: {},
        provider_snapshot: {},
      },
    ];
    await useChat.getState().send("Read the whole interview.");
    const refusal = useChat
      .getState()
      .turns.at(-1)!
      .parts.find((p) => p.kind === "error")!;
    expect(refusal).toMatchObject({
      error_code: CONTEXT_TOO_LONG,
      input_tokens: 291_000,
      window: WINDOW,
    });
    expect(useChat.getState().error).toBeNull();
  });
});

describe("a compaction that does not finish", () => {
  it("leaves the chat exactly as it was when Stop is pressed during the summary call", async () => {
    let started!: () => void;
    const begun = new Promise<void>((r) => (started = r));
    (compactConversation as Any).mockImplementation(
      (_body: CompactBody, signal: AbortSignal) =>
        new Promise((_resolve, reject) => {
          started();
          signal.addEventListener("abort", () => {
            const e = new Error("aborted");
            e.name = "AbortError";
            reject(e);
          });
        }),
    );
    script = [toolRound("c1", "get_timeline", {}, 230_000), textRound("never sent", 1)];
    const sending = useChat.getState().send("Add a title that says Winter Blend.");
    await begun;
    expect(useChat.getState().compacting).not.toBeNull();
    await useChat.getState().stop();
    await sending;

    expect(compactions()).toHaveLength(0);
    expect(rounds).toHaveLength(1); // nothing more was sent after Stop
    expect(useChat.getState().compacting).toBeNull();
    expect(useChat.getState().streaming).toBe(false);
  });

  it("leaves the chat unchanged when the summary call fails, and the round still goes when it fits", async () => {
    (compactConversation as Any).mockRejectedValue(new RoundHttpError(500, "internal_error", "{}"));
    script = [toolRound("c1", "get_timeline", {}, 230_000), textRound("Done.", 231_000)];
    await useChat.getState().send("Add a title that says Winter Blend.");
    expect(compactions()).toHaveLength(0);
    expect(rounds).toHaveLength(2);
    expect(sentIds(rounds[1])).toContain("t1");
    expect(useChat.getState().turns.at(-1)?.status).toBe("done");
  });
});

describe("Compact now", () => {
  it("compacts at once when nothing runs, with what the person asked it to keep", async () => {
    expect(await useChat.getState().compactNow("  the brand colours  ")).toBe(true);
    expect(summaries).toHaveLength(1);
    expect(summaries[0]).toMatchObject({ trigger: "manual", focus: "the brand colours" });
    // Made in the last turn, which stays in full: the three earlier turns are summarized.
    expect(summaries[0].requests.map((r) => r.id)).toEqual(["t0", "t1", "t2"]);
    expect(useChat.getState().turns.at(-1)?.parts.at(-1)?.kind).toBe("compaction");
    expect(useChat.getState().streaming).toBe(false);
  });

  it("is cancelled by Stop, and nothing is written", async () => {
    (compactConversation as Any).mockImplementation(
      (_body: CompactBody, signal: AbortSignal) =>
        new Promise((_resolve, reject) =>
          signal.addEventListener("abort", () => {
            const e = new Error("aborted");
            e.name = "AbortError";
            reject(e);
          }),
        ),
    );
    const asked = useChat.getState().compactNow();
    await vi.waitFor(() =>
      expect(summaries.length + (compactConversation as Any).mock.calls.length).toBeGreaterThan(0),
    );
    await useChat.getState().stop();
    expect(await asked).toBe(false);
    expect(compactions()).toHaveLength(0);
    expect(useChat.getState().streaming).toBe(false);
    expect(useChat.getState().error).toBeNull();
  });
});
