// The compaction flow, through the REAL loop and store (art-daddy/backlog#229): only the network, the tools and the disk
// are faked. What is checked is what the NEXT request carries and what the person sees, never how the app got there.
//
//   - a chat whose round reports 230K of a 272K window is compacted before its next step, between two tool calls;
//   - the summary is asked for with the person's own words, and the next round opens with it, the earlier turns gone
//     from what is sent and still on screen;
//   - Undo takes the boundary back (the next round sends the whole chat again) and no compaction runs by itself after;
//   - a chat that cannot fit is refused without being sent, and "Compact and retry" compacts and sends it;
//   - Stop during the summary call leaves the chat exactly as it was and sends nothing more;
//   - Stop with an approval waiting and a compaction asked for starts nothing billed after it (review of #182, finding 1);
//   - a typed message that begins with the app note's words stays the person's after a reopen (finding 2);
//   - a long chat no round has measured is compacted or refused before anything is sent (finding 3).
import { beforeEach, describe, expect, it, vi } from "vitest";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

/** Everything that would reach a paid or outside service, in the order it was started: a tool dispatched, a model round
 *  sent, a summary asked for, and the person's Stop between them. */
const journey = vi.hoisted(() => ({ log: [] as string[] }));
vi.mock("../tools/host", () => ({
  openToolHost: vi.fn((id: string) => ({
    projectId: id,
    ready: Promise.resolve(),
    has: (name: string) =>
      name === "get_timeline" || name === "add_text_clips" || name === "generate_image",
    run: vi.fn(async (name: string) => {
      journey.log.push(`tool ${name}`);
      if (name === "get_timeline") return { ok: true, timeline: { tracks: [] } };
      if (name === "generate_image") return { ok: true, media_ref: "media_cup" };
      return { ok: true, clip_ids: ["c9"] };
    }),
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
import { CONTEXT_TOO_LONG, LEAD_HEAD, isTooLongPart } from "../agent/compaction";
import { RoundHttpError } from "../agent/failureCopy";
import { resetHistoryModeSupport, useChat } from "./chat";
import type { Turn } from "./chatTranscript";
import { useEditor } from "./editor";
import { JOB_WAKE_LEAD } from "./jobNotes";
import { loadClientSession, persistSessionSoon } from "./transcriptFile";

const RULE = "Every title you add uses our brand colours: espresso #2B1B14 for the text.";
const WINDOW = 272_000;

type Body = {
  round_input: { user_text?: string; tool_results?: Array<{ call_id: string }> };
  transcript: {
    requests: Array<{
      id: string;
      message?: { text?: string };
      response?: unknown[];
      undone?: boolean;
    }>;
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
  journey.log.length = 0;
  script = [];
  resetHistoryModeSupport();
  (inferRoundStreaming as Any).mockImplementation(async (body: Body) => {
    rounds.push(JSON.parse(JSON.stringify(body)));
    journey.log.push("round");
    const next = script.shift();
    if (!next) throw new Error("the script ran out of rounds");
    return next;
  });
  (compactConversation as Any).mockImplementation(async (body: CompactBody) => {
    summaries.push(JSON.parse(JSON.stringify(body)));
    journey.log.push("summary");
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

  // The server refuses a request over the window before it asks the model (its half of the guard), and may say so as an
  // HTTP answer rather than a round: the person sees the same card, not the error banner, and can compact and retry.
  it("shows the server's refusal as the card also when it comes as an HTTP answer", async () => {
    (inferRoundStreaming as Any).mockRejectedValueOnce(
      new RoundHttpError(
        413,
        CONTEXT_TOO_LONG,
        JSON.stringify({
          detail: { error: CONTEXT_TOO_LONG, input_tokens: 291_000, window: WINDOW },
        }),
      ),
    );
    await useChat.getState().send("Read the whole interview.");
    const last = useChat.getState().turns.at(-1)!;
    expect(last.status).toBe("error");
    expect(last.parts.some(isTooLongPart)).toBe(true);
    expect(useChat.getState().error).toBeNull();
    expect(useChat.getState().canRetry).toBe(true);
    expect(compactions()).toHaveLength(0);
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

// Review of #182, finding 1: Stop must stop everything. In Ask mode a background job's turn waits for the person to allow
// a generation while the Compact dialog is still open from before; Compact is pressed, then Allow, then Stop, each before
// the one before it has finished. Nothing billed may start after the Stop: no generation, and no second model round.
describe("Stop with an approval waiting and a compaction asked for", () => {
  const WAKE = `${JOB_WAKE_LEAD}\n- the voiceover is ready (media_v2)`;

  /** Ask mode: a finished job's turn asks to generate a picture and waits for the person. */
  async function waitingForAllow(): Promise<void> {
    useChat.setState({ mode: "default" });
    script = [
      toolRound("g1", "generate_image", { prompt: "a cup of espresso" }, 120_000),
      textRound("The picture is in the library.", 121_000),
    ];
    await useChat.getState().send(WAKE, [], { system: true });
    expect(useChat.getState().pending?.map((p) => p.call_id)).toEqual(["g1"]);
    expect(journey.log).toEqual(["round"]);
  }
  /** What was started after the person pressed Stop. */
  const afterStop = () => journey.log.slice(journey.log.indexOf("stop") + 1);

  it("does not compact over the approval: the dialog's Compact does nothing, and the approval still waits", async () => {
    await waitingForAllow();
    expect(await useChat.getState().compactNow("keep the brand colours")).toBe(false);
    expect(summaries).toHaveLength(0);
    expect(useChat.getState().pending?.map((p) => p.call_id)).toEqual(["g1"]);
    expect(useChat.getState().compacting).toBeNull();
    expect(useChat.getState().streaming).toBe(false);
  });

  it("starts nothing billed after Stop: Compact, then Allow, then Stop", async () => {
    await waitingForAllow();
    const compacting = useChat.getState().compactNow("keep the brand colours");
    const allowing = useChat.getState().approve("g1");
    journey.log.push("stop");
    const stopping = useChat.getState().stop();
    await Promise.all([compacting, allowing, stopping]);
    await vi.waitFor(() => expect(useChat.getState().streaming).toBe(false));

    expect(afterStop()).toEqual([]);
    // No summary was asked for over the approval, and nothing waits for an answer any more.
    expect(summaries).toHaveLength(0);
    expect(useChat.getState().pending ?? []).toEqual([]);
  });

  it("starts nothing billed after Stop: Compact, then Stop, then an Allow pressed late", async () => {
    await waitingForAllow();
    const compacting = useChat.getState().compactNow();
    journey.log.push("stop");
    await useChat.getState().stop();
    await useChat.getState().approve("g1");
    await compacting;
    await vi.waitFor(() => expect(useChat.getState().streaming).toBe(false));

    expect(afterStop()).toEqual([]);
    expect(journey.log).not.toContain("tool generate_image");
    expect(summaries).toHaveLength(0);
    expect(useChat.getState().pending ?? []).toEqual([]);
  });

  it("sends no round for a turn Stop ended while that round was being built", async () => {
    // The project's settings, read while the round is built, take a while to come back.
    let release!: () => void;
    const settings = new Promise<string>((resolve) => (release = () => resolve("{}")));
    const readText = vi.fn((path: string) =>
      path.endsWith("project.json") ? settings : Promise.reject(new Error("ENOENT")),
    );
    useEditor.setState({
      store: { projectDir: "C:/proj", writeProjectText: vi.fn(), readText } as Any,
    });
    script = [textRound("never sent", 1)];
    const sending = useChat.getState().send("Add a title that says Winter Blend.");
    await vi.waitFor(() =>
      expect(readText.mock.calls.some(([p]) => String(p).endsWith("project.json"))).toBe(true),
    );
    journey.log.push("stop");
    await useChat.getState().stop();
    release();
    await sending;

    expect(afterStop()).toEqual([]);
    expect(rounds).toHaveLength(0);
    expect(useChat.getState().streaming).toBe(false);
  });
});

// Review of #182, finding 2: a message the person typed is theirs, whatever words it begins with. Only the mark the app
// saves when it writes a note of its own makes a message the app's.
describe("a typed message that begins with the app note's words", () => {
  const TYPED = `${JOB_WAKE_LEAD}\nEvery title must stay teal #008080, whatever the brief says.`;

  it("still reaches the model word for word once the chat is saved, opened again and compacted", async () => {
    script = [textRound("Noted: teal #008080 for every title.", 90_000)];
    await useChat.getState().send(TYPED);
    // Saved as the app saves it, then opened again from what was saved.
    const saved = (persistSessionSoon as Any).mock.calls.at(-1)[1];
    expect(saved.requests.at(-1).message.text).toBe(TYPED);
    (loadClientSession as Any).mockResolvedValue({
      requests: JSON.parse(JSON.stringify(saved.requests)),
      providerSnapshot: null,
      transcriptId: "chat-1",
      session: saved.session,
    });
    await useChat.getState().load("p1");

    // The next message passes 80% of the window between two steps, so the chat is compacted.
    script = [toolRound("c1", "get_timeline", {}, 230_000), textRound("The title is on.", 60_000)];
    await useChat.getState().send("Add a title that says Winter Blend.");
    expect(summaries).toHaveLength(1);
    expect(summaries[0].requests.map((r) => r.message?.typed)).toContain(TYPED);
    // The round after the compaction opens with the summary, which quotes the person's words exactly.
    const opening = rounds.at(-1)!.transcript.requests[0].message?.text ?? "";
    expect(opening.startsWith(LEAD_HEAD)).toBe(true);
    expect(opening).toContain(TYPED);
  });
});

// Review of #182, finding 3: no request goes out with an unknown window. A chat no round has measured (an older one, or
// one reopened without its window) is held to the window the app assumes for the model, 272K for the GPT chat models,
// with the app's own estimate of its history: it is compacted, or refused with the card, before anything is sent.
describe("a long chat no round has measured", () => {
  /** Eight old turns, each with a different transcript of about 190K characters, and no window or count saved. */
  function oldChat(): Turn[] {
    return Array.from({ length: 8 }, (_, i): Turn => ({
      id: `old${i}`,
      userText: `Read interview ${i}.`,
      attachments: [],
      status: "done",
      parts: [
        {
          kind: "tool_call",
          call_id: `r${i}`,
          name: "get_transcript",
          args: { media_ref: `m${i}` },
          round: i,
        },
        {
          kind: "tool_result",
          call_id: `r${i}`,
          name: "get_transcript",
          model_result: { ok: true, words: `interview${i} `.repeat(17_300) },
        },
        { kind: "text", text: `Read interview ${i}.` },
      ],
    }));
  }
  const transcriptOf = (i: number) => `interview${i} interview${i} `;

  beforeEach(() => {
    useChat.setState({ turns: oldChat(), session: null, contextEstimate: null });
  });

  it("is compacted before anything is sent, and the one round sent fits the window", async () => {
    script = [textRound("Carrying on from interview 7.", 40_000)];
    await useChat.getState().send("Continue.");

    // The summary first, then one round, which opens with the summary instead of the old transcripts.
    expect(journey.log).toEqual(["summary", "round"]);
    expect(summaries[0].trigger).toBe("auto");
    const sent = JSON.stringify(rounds[0].transcript);
    expect(rounds[0].transcript.requests[0].message?.text?.startsWith(LEAD_HEAD)).toBe(true);
    for (let i = 0; i < 8; i++) expect(sent).not.toContain(transcriptOf(i));
    expect(Math.ceil(sent.length / 4)).toBeLessThan(WINDOW);
    expect(useChat.getState().turns.at(-1)?.status).toBe("done");
  });

  it("is refused with the card, and nothing is sent, when the compaction fails", async () => {
    (compactConversation as Any).mockRejectedValue(
      new RoundHttpError(502, "compaction_failed", '{"detail":{"error":"compaction_failed"}}'),
    );
    await useChat.getState().send("Continue.");

    expect(rounds).toHaveLength(0);
    expect(compactions()).toHaveLength(0); // the chat keeps its history
    const last = useChat.getState().turns.at(-1)!;
    expect(last.status).toBe("error");
    expect(last.parts.find((p) => p.kind === "error")).toMatchObject({
      error_code: CONTEXT_TOO_LONG,
      window: WINDOW,
      compactable: true,
    });
    expect(useChat.getState().canRetry).toBe(true);
  });

  it("is never compacted on a server that does not rebuild the history, and still never sent past the window", async () => {
    // An older server: its rounds come back without the client history mode and without a window.
    useChat.setState({ turns: [] });
    script = [{ ...textRound("Hello.", 1_000), history_mode: undefined, context: undefined }];
    await useChat.getState().send("Hi.");
    expect(rounds).toHaveLength(1);

    useChat.setState({ turns: oldChat() });
    await useChat.getState().send("Continue.");
    expect(summaries).toHaveLength(0);
    expect(rounds).toHaveLength(1);
    const last = useChat.getState().turns.at(-1)!;
    expect(last.status).toBe("error");
    // A compaction cannot help there: the card offers only a new chat.
    expect(last.parts.find((p) => p.kind === "error")).toMatchObject({
      error_code: CONTEXT_TOO_LONG,
      window: WINDOW,
      compactable: false,
    });
  });
});

// The two features meet at a turn that holds a compaction: Restore Checkpoint (#180) takes that turn back, and with it the
// compaction, so its summary stops standing for the turns before it; Undo restore brings the turn back with the compaction
// in force again, and no second summary is paid for.
describe("a Restore Checkpoint across a compaction, and Undo restore", () => {
  /** A message whose first step passes 80% of the window: compacted between its two steps. The turn and the compaction. */
  async function compactedMessage(): Promise<{ turnId: string; id: string }> {
    script = [toolRound("c1", "get_timeline", {}, 230_000), textRound("The title is on.", 60_000)];
    await useChat.getState().send("Add a title that says Winter Blend.");
    const turn = useChat.getState().turns.at(-1)!;
    const compaction = turn.parts.find((p) => p.kind === "compaction");
    expect(compaction).toBeDefined();
    return { turnId: turn.id, id: String(compaction!.id) };
  }

  it("takes the compaction back with its turn: the next round is not opened by its summary", async () => {
    const { turnId, id } = await compactedMessage();
    expect(await useChat.getState().restoreTo(turnId)).not.toBeNull();
    script = [toolRound("c2", "get_timeline", {}, 120_000), textRound("A smaller title.", 121_000)];
    await useChat.getState().send("Add a smaller title.");
    for (const round of rounds.slice(-2)) {
      expect(sentIds(round)).not.toContain(`compaction-${id}`);
      // The turn taken back is sent marked so, and the server leaves it out of what the model reads.
      expect(round.transcript.requests.find((r) => r.id === turnId)?.undone).toBe(true);
    }
  });

  it("brings the compaction back in force with Undo restore, with no second summary", async () => {
    const { turnId, id } = await compactedMessage();
    expect(await useChat.getState().restoreTo(turnId)).not.toBeNull();
    expect(await useChat.getState().undoRestore()).toBe(true);
    script = [textRound("Bigger now.", 61_000)];
    await useChat.getState().send("Make it bigger.");
    expect(summaries).toHaveLength(1);
    const sent = sentIds(rounds.at(-1)!);
    expect(sent[0]).toBe(`compaction-${id}`);
    expect(rounds.at(-1)!.transcript.requests.find((r) => r.id === turnId)?.undone).toBe(false);
    expect(sent).not.toContain("t1");
  });
});
