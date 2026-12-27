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
//   - a long chat no round has measured is compacted or refused before anything is sent (finding 3);
//   - a compacted chat that an older server answers is measured as that server is sent it, whole, on every kind of round
//     (round 2 of the review): refused with the card and nothing sent when it cannot fit, sent when it can;
//   - the server's own refusal of a chat the app measures under its line (art-daddy/Akaru#50, round 2): when it ran and
//     charged nothing, the app compacts once and sends the round once more, with no question and no card, on every kind
//     of round; the card when Stop is pressed or it is refused again; when a model call of it ran and was charged, no
//     second request, the text shown stays and the card says what it cost.
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

/** Everything that would reach a paid or outside service, in the order it was started: a tool dispatched, a model round
 *  sent, a summary asked for, and the person's Stop between them. `timelineChars`: how long a timeline read comes back. */
const journey = vi.hoisted(() => ({ log: [] as string[], timelineChars: 0 }));
vi.mock("../tools/host", () => ({
  openToolHost: vi.fn((id: string) => ({
    projectId: id,
    ready: Promise.resolve(),
    has: (name: string) =>
      name === "get_timeline" || name === "add_text_clips" || name === "generate_image",
    run: vi.fn(async (name: string) => {
      journey.log.push(`tool ${name}`);
      if (name === "get_timeline")
        return {
          ok: true,
          timeline: { tracks: [] },
          ...(journey.timelineChars ? { notes: "n".repeat(journey.timelineChars) } : {}),
        };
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
import {
  CONTEXT_TOO_LONG,
  DEFAULT_OVERHEAD_TOKENS,
  FRAME_TOKENS,
  LEAD_HEAD,
  TEXT_BYTES_PER_TOKEN,
  isTooLongPart,
  shownParts,
  utf8Length,
} from "../agent/compaction";
import { chatCredits } from "../agent/contextWindow";
import { CONTINUE_PROMPT, turnToContinue } from "../agent/cutReply";
import { RoundHttpError } from "../agent/failureCopy";
import type { TranscriptPart } from "../api/types";
import { TooLongNotice } from "../components/TooLongCard";
import { buildPlayheadMention } from "../timeline/mentions";
import { render } from "@testing-library/react";
import { createElement } from "react";
import { resetHistoryModeSupport, useChat } from "./chat";
import { restoreOffer, type Turn } from "./chatTranscript";
import { useEditor } from "./editor";
import { JOB_WAKE_LEAD } from "./jobNotes";
import {
  loadClientSession,
  persistSession,
  persistSessionNow,
  persistSessionSoon,
} from "./transcriptFile";

const RULE = "Every title you add uses our brand colours: espresso #2B1B14 for the text.";
const WINDOW = 272_000;

type Body = {
  round_input: { user_text?: string; tool_results?: Array<{ call_id: string }> };
  attachments?: unknown[];
  provider_snapshot?: Record<string, unknown> | null;
  history_mode?: string;
  history_frames?: unknown[];
  transcript: {
    requests: Array<{
      id: string;
      message?: { text?: string };
      response?: unknown[];
      undone?: boolean;
      checkpoint?: unknown;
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
  journey.timelineChars = 0;
  script = [];
  resetHistoryModeSupport();
  (inferRoundStreaming as Any).mockImplementation(
    async (body: Body, onDelta?: (d: { kind: string; text: string }) => void) => {
      rounds.push(JSON.parse(JSON.stringify(body)));
      journey.log.push("round");
      const next = script.shift();
      if (!next) throw new Error("the script ran out of rounds");
      // Text the server streamed before its result frame; then that frame, or the error the stream throws instead (an
      // HTTP refusal before anything was streamed, or a stream that broke after its words).
      const { deltas, throws, ...answer } = next as { deltas?: string[]; throws?: unknown };
      for (const text of deltas ?? []) onDelta?.({ kind: "text", text });
      if (throws) throw throws;
      return deltas ? answer : next;
    },
  );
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
    pendingMentions: [],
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
  // Such a refusal ran nothing and charged nothing, so the app first compacts once and sends the round once more
  // (art-daddy/Akaru#50, round 2); the card is what is left when that is refused too.
  it("shows the server's refusal as the card also when it comes as an HTTP answer", async () => {
    const refusal = () => ({
      throws: new RoundHttpError(
        413,
        CONTEXT_TOO_LONG,
        JSON.stringify({
          detail: { error: CONTEXT_TOO_LONG, input_tokens: 291_000, window: WINDOW },
        }),
      ),
    });
    script = [refusal(), refusal()];
    await useChat.getState().send("Read the whole interview.");
    const last = useChat.getState().turns.at(-1)!;
    expect(last.status).toBe("error");
    expect(last.parts.some(isTooLongPart)).toBe(true);
    expect(useChat.getState().error).toBeNull();
    expect(useChat.getState().canRetry).toBe(true);
    expect(rounds).toHaveLength(2);
    expect(compactions()).toHaveLength(1);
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

// Review of #182, round 2: a server that does not rebuild the model's input from the transcript (an older one) is sent
// the chat as it is, every turn in full, whatever a compaction made of it earlier. That is the request it is given and
// bills, so that is the request the size check measures. Such a server is never asked for a summary: a chat that cannot
// fit there gets the card and nothing is sent, and one that fits still goes.

/** `count` turns, each reading a different interview's transcript of about `chars` characters. */
function interviews(count: number, chars: number): Turn[] {
  return Array.from({ length: count }, (_, i): Turn => {
    const word = `interview${i} `;
    return {
      id: `iv${i}`,
      userText: `Read interview ${i}.`,
      attachments: [],
      status: "done",
      parts: [
        {
          kind: "tool_call",
          call_id: `iv${i}`,
          name: "get_transcript",
          args: { media_ref: `m${i}` },
          round: i,
        },
        {
          kind: "tool_result",
          call_id: `iv${i}`,
          name: "get_transcript",
          model_result: { ok: true, words: word.repeat(Math.ceil(chars / word.length)) },
        },
        { kind: "text", text: `Read interview ${i}.` },
      ],
    };
  });
}
const wordsOf = (i: number) => `interview${i} interview${i} `;

/** An older server's answer: no client history mode and no window, and the chain it keeps on its side. */
const older = (dto: Record<string, unknown>) => ({
  ...dto,
  history_mode: undefined,
  context: undefined,
  provider_snapshot: { previous_response_id: "resp_older" },
});

const failedRound = {
  kind: "error",
  pending_calls: [],
  final_text: "",
  error: "The AI service had a problem.",
  finish_reason: "",
  usage: {},
  provider_snapshot: {},
};

/** One round that reads the timeline `n` times. */
const timelineReads = (n: number) => ({
  ...toolRound("v0", "get_timeline", {}, 0),
  pending_calls: Array.from({ length: n }, (_, k) => ({
    call_id: `v${k}`,
    name: "get_timeline",
    arguments: { version: k },
  })),
});

/** Close the chat and open it again from what the app saved: the chain the provider kept is not carried over. */
async function reopen(): Promise<void> {
  const saved = (persistSessionSoon as Any).mock.calls.at(-1)[1];
  (loadClientSession as Any).mockResolvedValue({
    ...JSON.parse(JSON.stringify(saved)),
    providerSnapshot: null,
  });
  await useChat.getState().load("p1");
}

/** The chat compacted by hand where a summary can be made, then its next message answered by an older server. */
async function compactedThenOlder(chat: Turn[]): Promise<void> {
  useChat.setState({ turns: chat, session: null, contextEstimate: null });
  expect(await useChat.getState().compactNow()).toBe(true);
  script = [older(textRound("On it.", 1_000))];
  await useChat.getState().send("Go on.");
  expect(rounds.at(-1)?.history_mode).toBe("client");
  expect(useChat.getState().turns.at(-1)?.status).toBe("done");
}

describe("a compacted chat that an older server answers", () => {
  it("refuses the next message with the card, and sends nothing, once the reopened chat cannot fit whole", async () => {
    await compactedThenOlder(interviews(8, 190_000));
    await reopen();
    const mark = journey.log.length;
    await useChat.getState().send("Continue.");

    // Nothing paid was started: no round, and no summary (an older server is never asked for one).
    expect(journey.log.slice(mark)).toEqual([]);
    const last = useChat.getState().turns.at(-1)!;
    expect(last.status).toBe("error");
    const card = last.parts.find(isTooLongPart);
    expect(card).toMatchObject({
      error_code: CONTEXT_TOO_LONG,
      window: WINDOW,
      compactable: false,
    });
    // Its figure is the request an older server is given: every transcript in full, not the summary standing for them.
    expect(Number(card?.input_tokens)).toBeGreaterThan((8 * 190_000) / 4);
    expect(useChat.getState().error).toBeNull();
  });

  it("refuses Retry and Compact and retry the same way: no round and no summary", async () => {
    await compactedThenOlder(interviews(8, 190_000));
    await reopen();
    // What an older server would answer, were anything sent.
    script = [older(failedRound), older(failedRound), older(failedRound)];
    const mark = journey.log.length;
    await useChat.getState().send("Continue.");
    expect(useChat.getState().canRetry).toBe(true);
    await useChat.getState().retry();
    expect(useChat.getState().canRetry).toBe(true);
    await useChat.getState().compactAndRetry();

    expect(journey.log.slice(mark)).toEqual([]);
    const last = useChat.getState().turns.at(-1)!;
    expect(last.status).toBe("error");
    expect(last.parts.filter(isTooLongPart)).toEqual([
      expect.objectContaining({ error_code: CONTEXT_TOO_LONG, compactable: false }),
    ]);
  });

  it("refuses the round after Continue the same way, with the chain an older server keeps", async () => {
    useChat.setState({ mode: "default" }); // Ask: a turn checks in after 40 steps
    await compactedThenOlder(interviews(4, 200_000));
    // The whole chat fits, so the message goes out as it is; its 40 reads of the timeline come back long, and the turn
    // checks in before it sends them.
    journey.timelineChars = 6_000;
    script = [older(timelineReads(40)), older(textRound("never sent", 1))];
    await useChat.getState().send("Read every version of the timeline.");
    expect(rounds.at(-1)?.history_mode).toBeUndefined();
    expect(rounds.at(-1)?.provider_snapshot).toEqual({ previous_response_id: "resp_older" });
    expect(useChat.getState().canContinue).toBe(true);

    const mark = journey.log.length;
    await useChat.getState().continueRun();
    expect(journey.log.slice(mark)).toEqual([]);
    expect(useChat.getState().turns.at(-1)!.parts.find(isTooLongPart)).toMatchObject({
      error_code: CONTEXT_TOO_LONG,
      window: WINDOW,
      compactable: false,
    });
  });

  it("still sends a chat that fits, every turn in full, the timelines saved with it not counted", async () => {
    useChat.setState({ turns: [] });
    script = [older(textRound("Hello.", 1_000))];
    await useChat.getState().send("Hi.");
    // Three reads; each turn keeps the timeline before and after it, as every turn does (a big project's are big). The
    // model never reads those.
    const timeline = (i: number) =>
      ({ tracks: [{ id: `v${i}`, note: "x".repeat(300_000) }] }) as Any;
    const chat = interviews(3, 100_000).map((t, i) => ({
      ...t,
      checkpoint: timeline(i),
      timelineAfter: timeline(i + 1),
    }));
    useChat.setState((s) => ({ turns: [...s.turns, ...chat] }));
    script = [older(textRound("Carrying on.", 1_000))];
    await useChat.getState().send("Continue.");

    expect(rounds).toHaveLength(2);
    const body = rounds[1];
    expect(body.history_mode).toBeUndefined();
    const sent = JSON.stringify(body.transcript);
    for (let i = 0; i < 3; i++) expect(sent).toContain(wordsOf(i));
    expect(useChat.getState().turns.at(-1)?.status).toBe("done");
  });

  it("on a server that rebuilds the history, the same chat compacts and goes out within the window", async () => {
    useChat.setState({ turns: [] });
    script = [textRound("Hello.", 35_100)];
    await useChat.getState().send("Hi.");
    useChat.setState((s) => ({ turns: [...s.turns, ...interviews(8, 190_000)] }));
    script = [textRound("Carrying on from interview 7.", 60_000)];
    const mark = journey.log.length;
    await useChat.getState().send("Continue.");

    expect(journey.log.slice(mark)).toEqual(["summary", "round"]);
    const body = rounds.at(-1)!;
    expect(body.history_mode).toBe("client");
    expect(body.transcript.requests[0].message?.text?.startsWith(LEAD_HEAD)).toBe(true);
    const sent = JSON.stringify(body.transcript);
    for (let i = 0; i < 8; i++) expect(sent).not.toContain(wordsOf(i));
    expect(DEFAULT_OVERHEAD_TOKENS + Math.ceil(sent.length / 4)).toBeLessThanOrEqual(WINDOW);
    expect(useChat.getState().turns.at(-1)?.status).toBe("done");
  });
});

// The rule under the cases above, for any chat and any server: the figure the size check gives when it refuses a round is
// the size of the very request that goes out when the round fits. A size is the server's rough count, as the app counts
// it before any real count (agent/compaction.ts): the fixed part, the text's UTF-8 bytes / 4 and 500 for each picture. A
// server that rebuilds the history reads the transcript and its pictures; an older one the transcript, the round's own
// input and its pictures; before a server has said which it is, the larger counts. Turns taken back, and the timelines a
// turn keeps, are never read by the model.
describe("what the size check measures is the request that goes out", () => {
  type Server = "client" | "legacy" | "unknown";
  const HUGE = 50_000_000;
  const quarter = (v: unknown) =>
    Math.ceil(
      utf8Length(JSON.stringify(v, (k, x) => (k === "encrypted_content" ? "" : x)) ?? "") /
        TEXT_BYTES_PER_TOKEN,
    );
  function sizeOf(body: Body, server: Server): number {
    const read = body.transcript.requests
      .filter((r) => !r.undone)
      .map(({ checkpoint: _checkpoint, ...r }) => r);
    const frames = (list: unknown[] | undefined) => (list?.length ?? 0) * FRAME_TOKENS;
    const asHistory = DEFAULT_OVERHEAD_TOKENS + quarter(read) + frames(body.history_frames);
    const asOlder =
      DEFAULT_OVERHEAD_TOKENS +
      quarter(read) +
      quarter(body.round_input) +
      frames(body.attachments);
    if (server === "client") return asHistory;
    return server === "legacy" ? asOlder : Math.max(asHistory, asOlder);
  }
  const sessionWith = (window: number) =>
    ({
      cost_usd: 0,
      input_tokens: 0,
      output_tokens: 0,
      reasoning_tokens: 0,
      approval_mode: "autopilot",
      finished: true,
      pending: false,
      context: { window, reply_reserve: 32_768, input_tokens: 0 },
    }) as Any;

  const arbTurn = fc.record({
    words: fc.string({ unit: "grapheme", maxLength: 60 }),
    /** How long the turn's read came back, in characters. */
    read: fc.integer({ min: 200, max: 40_000 }),
    undone: fc.boolean(),
    /** How long the timeline the turn keeps is, in characters (none: it kept none). */
    timeline: fc.option(fc.integer({ min: 1, max: 30_000 }), { nil: null }),
  });
  const arbCase = fc.record({
    turns: fc.array(arbTurn, { minLength: 1, maxLength: 4 }),
    /** The turn a summary was made in, still in force unless that turn was taken back. */
    summaryAt: fc.option(fc.nat(3), { nil: null }),
    server: fc.constantFrom<Server>("client", "legacy", "unknown"),
    chain: fc.boolean(),
    message: fc.string({ unit: "grapheme", minLength: 1, maxLength: 8_000 }),
  });
  type Case = typeof arbCase extends fc.Arbitrary<infer T> ? T : never;

  function chatOf(c: Case): Turn[] {
    const turns = c.turns.map((t, i): Turn => ({
      id: `p${i}`,
      userText: `Step ${i}: ${t.words}`,
      attachments: [],
      status: "done",
      undone: t.undone,
      ...(t.timeline
        ? { checkpoint: { tracks: [{ id: "v", note: "t".repeat(t.timeline) }] } as Any }
        : {}),
      parts: [
        {
          kind: "tool_call",
          call_id: `p${i}`,
          name: "get_transcript",
          args: { media_ref: `m${i}` },
          round: i,
        },
        {
          kind: "tool_result",
          call_id: `p${i}`,
          name: "get_transcript",
          model_result: { ok: true, words: `w${i} `.repeat(Math.ceil(t.read / 3)) },
        },
        { kind: "text", text: `Done ${i}.` },
        ...(c.summaryAt === i
          ? [
              {
                kind: "compaction",
                id: `s${i}`,
                method: "summary",
                trigger: "auto",
                cleared: [],
                summary_text: "The person is cutting a promo from their interviews.",
                before_tokens: 1,
                after_tokens: 1,
                at: "2026-12-11T10:00:00.000Z",
              },
            ]
          : []),
      ],
    }));
    // The person took the latest compaction back: nothing compacts by itself, so both sends build the same request.
    turns.push({
      id: "pz",
      userText: "Thanks.",
      attachments: [],
      status: "done",
      parts: [
        { kind: "text", text: "Ok." },
        {
          kind: "compaction",
          id: "off",
          method: "cleared",
          trigger: "auto",
          cleared: [],
          before_tokens: 1,
          after_tokens: 1,
          undone: true,
        },
      ],
    });
    return turns;
  }

  it("for any chat and any server, the refusal's figure is the size of the request that goes out when it fits", async () => {
    await fc.assert(
      fc.asyncProperty(arbCase, async (c) => {
        rounds.length = 0;
        summaries.length = 0;
        journey.log.length = 0;
        resetHistoryModeSupport();
        const idle = {
          streaming: false,
          pending: null,
          canRetry: false,
          canContinue: false,
          error: null,
          compacting: null,
          compactionNote: null,
          restored: null,
          rewind: null,
        };
        useChat.setState({
          ...idle,
          turns: [],
          session: sessionWith(HUGE),
          contextEstimate: null,
          providerSnapshot: null,
        });
        const answer = { ...textRound("Done.", 0), context: undefined };
        // The server says what it is with its first answer; one that has not answered yet has not said.
        if (c.server !== "unknown") {
          script = [c.server === "client" ? answer : older(answer)];
          await useChat.getState().send("Hi.");
        }
        const start = {
          ...idle,
          turns: [...useChat.getState().turns, ...chatOf(c)],
          providerSnapshot: c.chain ? { previous_response_id: "resp_1" } : null,
        };
        const message = `Go on. ${c.message}`;

        // A window nothing fits in: the round is refused, nothing goes out, and the card gives what was measured.
        useChat.setState({ ...start, session: sessionWith(1) });
        const before = rounds.length;
        await useChat.getState().send(message);
        expect(rounds).toHaveLength(before);
        const card = useChat.getState().turns.at(-1)!.parts.find(isTooLongPart);
        expect(card).toMatchObject({ compactable: c.server !== "legacy" });

        // A window everything fits in: the same request goes out, and it is the size the card gave.
        useChat.setState({ ...start, session: sessionWith(HUGE) });
        script = [c.server === "legacy" ? older(answer) : answer];
        await useChat.getState().send(message);
        expect(rounds).toHaveLength(before + 1);
        const size = sizeOf(rounds.at(-1)!, c.server);
        // Within the rounding of each part of the count.
        expect(Math.abs(Number(card?.input_tokens) - size)).toBeLessThanOrEqual(2);
      }),
      { numRuns: 40 },
    );
  });
});

// ── The server's refusal of a request over the window (art-daddy/Akaru#50, round 2) ─────────────────────────────────────
//
// The server measures every request it would send with its own count, and refuses, before any model call and for free, one
// that count puts over the window: "context_too_long", usage.credits 0 and no account of the window (nothing ran). Its
// count need not match the app's (round 2's estimate ran about 1.25x the real count for a typical chat, 1.35x for prose).
// The app compacts at 80% of the window by ITS measure, calibrated to the real count, so a chat it measures at 77% can be
// refused. It then compacts as it would at its own line, asking nothing (decision 15, Ask mode included), and sends the
// same round once more; the card shows only when Stop is pressed, nothing can be compacted, or the round is refused again.
// Never more than one summary and two requests.
//
// A refusal that comes after a model call of the round ran (its reply cut at the reply reserve, the continuation over the
// window) was charged: it is never sent again by itself, the text the stream showed stays in the chat, and the card says
// what happened and what it cost, never that the message was not sent or that nothing was charged.

/** The server's refusal of a request over the window, before any model call: nothing ran, nothing was charged. Its figure
 *  is the server's own estimate (api-contract.md, Changes, 11 Dec 23:15). */
const refusedUnsent = (input_tokens = 300_000) => ({
  kind: "error",
  pending_calls: [],
  final_text: "",
  error:
    "This chat has grown too long for the AI model to read, so it could not answer. Nothing was charged. Start a new chat to go on.",
  error_code: CONTEXT_TOO_LONG,
  input_tokens,
  window: WINDOW,
  finish_reason: "",
  usage: { credits: 0 },
  provider_snapshot: {},
  history_mode: "client",
});

/** A round whose reply was cut at the reply reserve and whose continuation would not fit: the call that ran was charged
 *  `credits` (left out: the charge is not known, as after a cut stream, which also brings no account of the window). The
 *  stream showed `deltas` before the result frame. */
const stoppedPartWay = (deltas: string[], credits?: number) => ({
  kind: "error",
  pending_calls: [],
  final_text: "",
  error:
    "This chat has grown too long for the AI model to finish its answer, so it stopped part-way. Start a new chat to go on.",
  error_code: CONTEXT_TOO_LONG,
  input_tokens: 290_000,
  window: WINDOW,
  finish_reason: "",
  usage:
    credits === undefined
      ? {}
      : { input_tokens: 231_000, output_tokens: 32_768, cost_usd: 0.31, credits },
  provider_snapshot: {},
  history_mode: "client",
  ...(credits === undefined ? {} : { context: { ...context(231_000), continued: 1 } }),
  deltas,
});

/** What the stream showed of a reply that stopped part-way. */
const SHOWN = [
  "Here is the plan for the teaser. ",
  "First the hook: her line about the launch, then",
];

/** The chat's last round counted 77% of the window (and charged 1 credit): under the app's own line of 80%, so the app
 *  sends the next message as it is. */
async function lastCounted77(): Promise<void> {
  script = [
    {
      ...textRound("Noted: the second take.", Math.round(0.77 * WINDOW)),
      usage: { credits: 1 },
    },
  ];
  await useChat.getState().send("Use the second take of interview 2.");
  expect(useChat.getState().turns.at(-1)?.status).toBe("done");
}

/** What was started from `mark` on: model rounds sent, summaries asked for, tools run, Stop pressed. */
const since = (mark: number) => journey.log.slice(mark);
const lastTurn = () => useChat.getState().turns.at(-1)!;
const cardOf = () => lastTurn().parts.find(isTooLongPart);

/** The "Too long for this chat" card a refusal part shows, as the person reads it. */
function cardText(part: TranscriptPart | undefined): string {
  expect(part, "the turn shows no card").toBeDefined();
  const view = render(createElement(TooLongNotice, { part: part!, model: "gpt-6-luna" }));
  const text = view.container.textContent ?? "";
  view.unmount();
  return text;
}

/** A token figure written as the ring writes one (291K, 1.2M), or the word tokens. */
const TOKEN_FIGURE = /tokens|\d+(\.\d+)?[KM]\b/;

describe("a round the server refuses as too long before any model call (nothing charged)", () => {
  it("compacts a chat the app measures at 77% once and sends the same round once more, with no card", async () => {
    await lastCounted77();
    const mark = journey.log.length;
    script = [refusedUnsent(), textRound("The title is on: Winter Blend, in espresso.", 60_000)];
    await useChat.getState().send("Add a title that says Winter Blend.");

    // The app sent it as it measured it (under its own line), the server refused it, and the app compacted the chat once
    // and sent the same round again, opened by the summary.
    expect(since(mark)).toEqual(["round", "summary", "round"]);
    expect(summaries).toHaveLength(1);
    expect(summaries[0].trigger).toBe("auto");
    const [refused, again] = rounds.slice(-2);
    expect(refused.transcript.requests[0].message?.text?.startsWith(LEAD_HEAD)).toBe(false);
    expect(again.transcript.requests[0].message?.text?.startsWith(LEAD_HEAD)).toBe(true);
    expect(again.transcript.requests.at(-1)?.message?.text).toContain(
      "Add a title that says Winter Blend.",
    );
    expect(again.round_input).toEqual(refused.round_input);
    // No card: the turn ended with the answer, and the chat shows the one compaction.
    expect(lastTurn().status).toBe("done");
    expect(cardOf()).toBeUndefined();
    expect(compactions()).toHaveLength(1);
    expect(useChat.getState().error).toBeNull();
  });

  it("shows the card when the round is refused again after the compaction: one summary, two requests, no loop", async () => {
    await lastCounted77();
    const mark = journey.log.length;
    script = [refusedUnsent(), refusedUnsent(), textRound("never sent", 1)];
    await useChat.getState().send("Add a title that says Winter Blend.");

    expect(since(mark)).toEqual(["round", "summary", "round"]);
    expect(summaries).toHaveLength(1);
    expect(lastTurn().status).toBe("error");
    const text = cardText(cardOf());
    expect(text).toMatch(/It wasn.t sent\./);
    // The server refused what the app measured as fitting, so its figure would contradict the ring: the card gives none.
    expect(text).not.toMatch(TOKEN_FIGURE);
    // A refusal that ran nothing says nothing of what a round costs: the Compact dialog's estimate is still the last
    // answered round's (1 credit), not the refusal's 0.
    expect(useChat.getState().roundCredits).toBe(1);
    // Nothing more goes out by itself.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(since(mark)).toEqual(["round", "summary", "round"]);
    expect(script).toHaveLength(1);
  });

  it("does the same when the refusal comes as an HTTP answer", async () => {
    await lastCounted77();
    const mark = journey.log.length;
    const body = JSON.stringify({
      detail: { error: CONTEXT_TOO_LONG, input_tokens: 300_000, window: WINDOW },
    });
    script = [
      { throws: new RoundHttpError(413, CONTEXT_TOO_LONG, body) },
      textRound("The title is on.", 60_000),
    ];
    await useChat.getState().send("Add a title that says Winter Blend.");
    expect(since(mark)).toEqual(["round", "summary", "round"]);
    expect(lastTurn().status).toBe("done");
    expect(cardOf()).toBeUndefined();
    expect(useChat.getState().error).toBeNull();
  });

  it("ends everything when Stop is pressed during that compaction: nothing more is sent, and the card says why", async () => {
    await lastCounted77();
    let started!: () => void;
    const begun = new Promise<void>((resolve) => (started = resolve));
    (compactConversation as Any).mockImplementation(
      (_body: CompactBody, signal: AbortSignal) =>
        new Promise((_resolve, reject) => {
          journey.log.push("summary");
          started();
          signal.addEventListener("abort", () =>
            reject(Object.assign(new Error("aborted"), { name: "AbortError" })),
          );
        }),
    );
    script = [refusedUnsent(), textRound("never sent", 1)];
    const sending = useChat.getState().send("Add a title that says Winter Blend.");
    // The compaction begins after the refusal (a message that ends first never compacted).
    await Promise.race([begun, sending]);
    expect(useChat.getState().compacting).not.toBeNull();
    journey.log.push("stop");
    await useChat.getState().stop();
    await sending;
    await vi.waitFor(() => expect(useChat.getState().streaming).toBe(false));

    expect(journey.log.slice(journey.log.indexOf("stop") + 1)).toEqual([]);
    expect(script).toHaveLength(1);
    expect(compactions()).toHaveLength(0);
    expect(useChat.getState().compacting).toBeNull();
    // What the person is left with is the refusal, from which they may still compact and retry.
    expect(cardText(cardOf())).toMatch(/It wasn.t sent\./);
    expect(useChat.getState().canRetry).toBe(true);
  });

  it("asks no question for that compaction in Ask mode (decision 15)", async () => {
    useChat.setState({ mode: "default" });
    await lastCounted77();
    // What waits for the person at the moment the paid summary is asked for: a question would be waiting then.
    const waiting: number[] = [];
    (compactConversation as Any).mockImplementation(async (body: CompactBody) => {
      waiting.push(useChat.getState().pending?.length ?? 0);
      summaries.push(JSON.parse(JSON.stringify(body)));
      journey.log.push("summary");
      return summaryFor(body);
    });
    const mark = journey.log.length;
    script = [refusedUnsent(), textRound("The title is on.", 60_000)];
    await useChat.getState().send("Add a title that says Winter Blend.");
    expect(since(mark)).toEqual(["round", "summary", "round"]);
    expect(waiting).toEqual([0]);
    expect(useChat.getState().pending ?? []).toEqual([]);
    expect(lastTurn().status).toBe("done");
  });
});

// Every round passes the one boundary where its request is built and sent (store/chat.ts, infer): the first of a message,
// each step after tool calls, a round after Allow or Deny, after Continue and after Try again. On each, the server's
// refusal of a chat the app measures under its line is met the same way.
describe("on every kind of round", () => {
  const STEP = Math.round(0.775 * WINDOW);

  it("a step after a tool call", async () => {
    await lastCounted77();
    const mark = journey.log.length;
    script = [
      toolRound("c1", "get_timeline", {}, STEP),
      refusedUnsent(),
      textRound("The title is on.", 60_000),
    ];
    await useChat.getState().send("Look at the timeline, then add the title.");
    expect(since(mark)).toEqual(["round", "tool get_timeline", "round", "summary", "round"]);
    expect(lastTurn().status).toBe("done");
    expect(cardOf()).toBeUndefined();
  });

  it.each(["Allow", "Deny"] as const)("the round after %s", async (answer) => {
    useChat.setState({ mode: "default" });
    await lastCounted77();
    script = [toolRound("g1", "generate_image", { prompt: "a cup of espresso" }, STEP)];
    await useChat.getState().send("Make a picture of a cup of espresso.");
    expect(useChat.getState().pending?.map((p) => p.call_id)).toEqual(["g1"]);
    const mark = journey.log.length;
    script = [refusedUnsent(), textRound("Done.", 60_000)];
    if (answer === "Allow") await useChat.getState().approve("g1");
    else await useChat.getState().deny(undefined, "g1");
    expect(since(mark)).toEqual([
      ...(answer === "Allow" ? ["tool generate_image"] : []),
      "round",
      "summary",
      "round",
    ]);
    expect(lastTurn().status).toBe("done");
    expect(cardOf()).toBeUndefined();
  });

  it("the round after Continue", async () => {
    useChat.setState({ mode: "default" }); // Ask: a turn checks in after 40 steps
    await lastCounted77();
    script = [timelineReads(40)];
    await useChat.getState().send("Read every version of the timeline.");
    expect(useChat.getState().canContinue).toBe(true);
    const mark = journey.log.length;
    script = [refusedUnsent(), textRound("Read them all.", 60_000)];
    await useChat.getState().continueRun();
    expect(since(mark)).toEqual(["round", "summary", "round"]);
    expect(lastTurn().status).toBe("done");
    expect(cardOf()).toBeUndefined();
  });

  it("the round after Try again", async () => {
    // Ask: the failure shows at once, with Try again (Auto sends it again by itself, art-daddy/backlog#899).
    useChat.setState({ mode: "default" });
    await lastCounted77();
    script = [failedRound];
    await useChat.getState().send("Add a title that says Winter Blend.");
    expect(useChat.getState().canRetry).toBe(true);
    const mark = journey.log.length;
    script = [refusedUnsent(), textRound("The title is on.", 60_000)];
    await useChat.getState().retry();
    expect(since(mark)).toEqual(["round", "summary", "round"]);
    expect(lastTurn().status).toBe("done");
    expect(cardOf()).toBeUndefined();
  });
});

describe("a round refused as too long after its model call ran (charged)", () => {
  it("is not sent again by itself; the text it showed stays; the card says it stopped part-way and what it cost", async () => {
    await lastCounted77();
    const mark = journey.log.length;
    script = [stoppedPartWay(SHOWN, 2.35), textRound("never sent", 1)];
    await useChat.getState().send("Plan the teaser.");

    expect(since(mark)).toEqual(["round"]);
    expect(summaries).toHaveLength(0);
    const turn = lastTurn();
    expect(turn.status).toBe("error");
    // What the stream showed stays in the chat, whole, as the turn's own text (not a preview a turn's end wipes) ...
    expect(turn.parts.filter((p) => p.kind === "text" && !p.partial).map((p) => p.text)).toEqual([
      SHOWN.join(""),
    ]);
    // ... and in the chat's file.
    const saved = (persistSessionSoon as Any).mock.calls.at(-1)[1];
    expect(JSON.stringify(saved.requests.at(-1).response)).toContain(SHOWN[1]);
    const text = cardText(cardOf());
    expect(text).toMatch(/stopped part-way/);
    expect(text).toMatch(/2\.35 credits/);
    expect(text).not.toMatch(/wasn.t sent|was not sent|not sent|nothing was charged/i);
    expect(text).not.toMatch(TOKEN_FIGURE);
    // The chat's credits, as the ring's popover adds them up: the last round's 1 and this answer's 2.35.
    expect(chatCredits(useChat.getState().session)).toBeCloseTo(3.35, 9);
    // The person may compact and retry; nothing did it for them.
    expect(useChat.getState().canRetry).toBe(true);
  });

  it("says the cost is not known when the server could not say, and still never that it was not sent", async () => {
    await lastCounted77();
    const mark = journey.log.length;
    script = [stoppedPartWay(SHOWN), textRound("never sent", 1)];
    await useChat.getState().send("Plan the teaser.");
    expect(since(mark)).toEqual(["round"]);
    expect(
      lastTurn().parts.some((p) => p.kind === "text" && !p.partial && p.text === SHOWN.join("")),
    ).toBe(true);
    const text = cardText(cardOf());
    expect(text).toMatch(/stopped part-way/);
    expect(text).toMatch(/not known/);
    expect(text).not.toMatch(/wasn.t sent|was not sent|not sent|nothing was charged|\d credits?/i);
  });

  it("is written again by Compact and retry: one summary, one request, and the new answer replaces the cut one", async () => {
    await lastCounted77();
    script = [stoppedPartWay(SHOWN, 2.35)];
    await useChat.getState().send("Plan the teaser.");
    const mark = journey.log.length;
    script = [textRound("The whole plan: the hook, three beats, the logo.", 60_000)];
    await useChat.getState().compactAndRetry();

    expect(since(mark)).toEqual(["summary", "round"]);
    expect(summaries.at(-1)?.trigger).toBe("retry");
    const turn = lastTurn();
    expect(turn.status).toBe("done");
    expect(turn.parts.filter((p) => p.kind === "text").map((p) => p.text)).toEqual([
      "The whole plan: the hook, three beats, the logo.",
    ]);
    // The round sent again is the one refused, exactly: the cut answer is not in what the model is sent.
    expect(JSON.stringify(rounds.at(-1)!.transcript)).not.toContain(SHOWN[1]);
  });
});

// Review of #184, round 1: a retry that did not finish deleted the answer that stopped part-way, which the person had
// read and paid for. Its card went as the retry began, and its text as soon as the retry's first words arrived; Stop, a
// dropped connection or an error then saved the chat with neither, and the reopened chat had neither. Only an answer of
// a later attempt of the round (its text, or a tool call) may take their place. Until one arrives, every copy of the
// chat written holds them, and an attempt that ends without one leaves them where they were.
type Saved = { requests: Array<{ id: string; response?: TranscriptPart[] }> };

/** Every copy of the open chat written to its file, oldest first: each replaces the one before, so whichever was last
 *  when the app stopped is the chat a reopen finds. */
function writes(): Saved[] {
  return [persistSessionSoon, persistSession, persistSessionNow]
    .flatMap((fn) => {
      const mock = (fn as Any).mock;
      return mock.calls.map((call: Any[], i: number) => ({
        at: mock.invocationCallOrder[i] as number,
        saved: call[1] as Saved,
      }));
    })
    .sort((a: { at: number }, b: { at: number }) => a.at - b.at)
    .map((w: { saved: Saved }) => JSON.parse(JSON.stringify(w.saved)) as Saved);
}
const savedTurn = (saved: Saved | undefined, id: string) =>
  saved?.requests.find((r) => r.id === id)?.response ?? [];
const turnNow = (id: string) => useChat.getState().turns.find((t) => t.id === id)?.parts ?? [];
/** What the chat shows of a turn now (components/ChatView.tsx shows exactly this). */
const onScreen = (id: string) => {
  const turn = useChat.getState().turns.find((t) => t.id === id);
  return turn ? shownParts(turn, useChat.getState().setAside) : [];
};
const texts = (parts: readonly TranscriptPart[]) =>
  parts.filter((p) => p.kind === "text" && !p.partial).map((p) => p.text);

/** Close the chat and open it again from the last copy written. */
async function reopenLast(): Promise<void> {
  (loadClientSession as Any).mockResolvedValue({ ...writes().at(-1), providerSnapshot: null });
  await useChat.getState().load("p1");
}

describe("an answer that stopped part-way and was paid for, while the round is tried again", () => {
  /** The answer the stream showed before its round stopped part-way, whole, and its card saying what it cost. */
  function holdsPaidAnswer(parts: readonly TranscriptPart[], where: string): void {
    expect(texts(parts), `${where}: the text that stopped part-way`).toContain(SHOWN.join(""));
    const card = parts.find((p) => isTooLongPart(p) && p.ran === true);
    expect(card, `${where}: its card`).toBeDefined();
    const text = cardText(card);
    expect(text).toMatch(/stopped part-way/);
    expect(text).toMatch(/2\.35 credits/);
  }

  /** The paid answer is in the chat and on screen, in every copy of the chat written from `from` on, and in the chat
   *  reopened from the last. */
  async function keptEverywhere(turnId: string, from: number): Promise<void> {
    // The file first: what each copy written held, as its parts' kinds, is named in the failure.
    writes()
      .slice(from)
      .forEach((saved, i) => {
        const parts = savedTurn(saved, turnId);
        holdsPaidAnswer(parts, `copy ${i + 1} written, holding [${partKinds(parts)}]`);
      });
    holdsPaidAnswer(turnNow(turnId), "the chat");
    holdsPaidAnswer(onScreen(turnId), "on screen");
    await reopenLast();
    holdsPaidAnswer(turnNow(turnId), "the reopened chat");
    holdsPaidAnswer(onScreen(turnId), "on screen in the reopened chat");
  }
  const partKinds = (parts: readonly TranscriptPart[]) =>
    parts.map((p) => `${p.kind}${p.cut ? " (cut)" : ""}${p.ran ? " (charged)" : ""}`).join(", ");

  /** A round stopped part-way and charged 2.35 credits: its text and its card on screen, Compact and retry on offer. */
  async function paidAnswer(): Promise<{ turnId: string; from: number }> {
    await lastCounted77();
    script = [stoppedPartWay(SHOWN, 2.35)];
    await useChat.getState().send("Plan the teaser.");
    holdsPaidAnswer(lastTurn().parts, "the chat");
    expect(useChat.getState().canRetry).toBe(true);
    return { turnId: lastTurn().id, from: writes().length };
  }

  const REPLACEMENT = ["The whole plan: ", "the hook, three beats, the logo."];
  /** The stream ended before its result frame. */
  const dropped = () => new Error("the inference stream ended without a result");
  const aborted = () => Object.assign(new Error("aborted"), { name: "AbortError" });
  const afterStop = () => journey.log.slice(journey.log.indexOf("stop") + 1);

  /** The round sent again streams `words`, then ends with `end`: its result frame, or the error the stream throws. */
  function sentAgain(words: string[], end: Record<string, unknown> | Error): void {
    (inferRoundStreaming as Any).mockImplementationOnce(
      async (body: Body, onDelta?: (d: { kind: string; text: string }) => void) => {
        rounds.push(JSON.parse(JSON.stringify(body)));
        journey.log.push("round");
        for (const text of words) onDelta?.({ kind: "text", text });
        if (end instanceof Error) throw end;
        return end;
      },
    );
  }

  /** The next round sent streams `words` and stays open until Stop (or the project closing) ends it. Resolves once the
   *  words are shown. */
  function heldOpen(words: string[]): Promise<void> {
    let shown!: () => void;
    const out = new Promise<void>((resolve) => (shown = resolve));
    (inferRoundStreaming as Any).mockImplementationOnce(
      (body: Body, onDelta: (d: { kind: string; text: string }) => void, signal: AbortSignal) => {
        rounds.push(JSON.parse(JSON.stringify(body)));
        journey.log.push("round");
        for (const text of words) onDelta({ kind: "text", text });
        shown();
        return new Promise((_resolve, reject) =>
          signal.addEventListener("abort", () => reject(aborted())),
        );
      },
    );
    return out;
  }

  /** The next summary call stays open until Stop ends it (any later one is answered). Resolves once it has begun. */
  function summaryHeldOpen(): Promise<void> {
    let begun!: () => void;
    const out = new Promise<void>((resolve) => (begun = resolve));
    (compactConversation as Any).mockImplementationOnce(
      (_body: CompactBody, signal: AbortSignal) =>
        new Promise((_resolve, reject) => {
          journey.log.push("summary");
          begun();
          signal.addEventListener("abort", () => reject(aborted()));
        }),
    );
    return out;
  }

  it.each([
    ["after its first words", 1],
    ["before its first word", 0],
  ])(
    "is still in the chat, its file and the reopened chat after Stop during the answer sent again, %s",
    async (_when, words) => {
      const { turnId, from } = await paidAnswer();
      const shown = heldOpen(REPLACEMENT.slice(0, words));
      const retrying = useChat.getState().compactAndRetry();
      await shown;
      // While it runs, the chat shows what it always did: the card has made way, and the text too once new words came.
      const during = onScreen(turnId);
      expect(during.some(isTooLongPart)).toBe(false);
      expect(texts(during)).toEqual(words ? [] : [SHOWN.join("")]);
      expect(during.filter((p) => p.partial).map((p) => p.text)).toEqual(
        REPLACEMENT.slice(0, words),
      );
      journey.log.push("stop");
      await useChat.getState().stop();
      await retrying;

      expect(afterStop()).toEqual([]);
      // The new words were a preview of an answer that never came: they go, and what they were replacing stays.
      expect(texts(turnNow(turnId))).not.toContain(REPLACEMENT[0]);
      await keptEverywhere(turnId, from);
    },
  );

  it("is still there when the answer sent again ignores Stop for a moment: a late word, then the connection drops", async () => {
    const { turnId, from } = await paidAnswer();
    let shown!: () => void;
    const out = new Promise<void>((resolve) => (shown = resolve));
    (inferRoundStreaming as Any).mockImplementationOnce(
      (body: Body, onDelta: (d: { kind: string; text: string }) => void, signal: AbortSignal) => {
        rounds.push(JSON.parse(JSON.stringify(body)));
        journey.log.push("round");
        onDelta({ kind: "text", text: REPLACEMENT[0] });
        shown();
        return new Promise((_resolve, reject) =>
          signal.addEventListener("abort", () =>
            setTimeout(() => {
              onDelta({ kind: "text", text: REPLACEMENT[1] });
              reject(dropped());
            }, 0),
          ),
        );
      },
    );
    const retrying = useChat.getState().compactAndRetry();
    await out;
    journey.log.push("stop");
    await useChat.getState().stop();
    await retrying;

    expect(afterStop()).toEqual([]);
    expect(lastTurn().parts.some((p) => p.partial)).toBe(false);
    expect(texts(turnNow(turnId)).join("")).not.toContain(REPLACEMENT[1]);
    await keptEverywhere(turnId, from);
  });

  it("is still in the chat, its file and the reopened chat after the connection drops before the answer sent again ends", async () => {
    useChat.setState({ mode: "default" }); // Ask: the failure shows at once (Auto would send it again, backlog#899)
    const { turnId, from } = await paidAnswer();
    sentAgain(REPLACEMENT.slice(0, 1), dropped());
    await useChat.getState().compactAndRetry();

    expect(lastTurn().status).toBe("error");
    // The drop is said beside it, and the round can be sent again as it was.
    expect(lastTurn().parts.at(-1)).toMatchObject({ kind: "error" });
    expect(isTooLongPart(lastTurn().parts.at(-1)!)).toBe(false);
    expect(useChat.getState().canRetry).toBe(true);
    await keptEverywhere(turnId, from);
  });

  it("gives way to the answer sent again once it arrives, in the chat, in every copy written and in the reopened chat", async () => {
    const { turnId, from } = await paidAnswer();
    const answer = REPLACEMENT.join("");
    sentAgain(REPLACEMENT, textRound(answer, 60_000));
    await useChat.getState().compactAndRetry();

    expect(lastTurn().status).toBe("done");
    expect(texts(turnNow(turnId))).toEqual([answer]);
    expect(turnNow(turnId).some(isTooLongPart)).toBe(false);
    // Each copy written holds the paid answer or, from the answer on, the answer alone: never neither, never both.
    const copies = writes().slice(from);
    expect(copies.some((saved) => texts(savedTurn(saved, turnId)).includes(answer))).toBe(true);
    copies.forEach((saved, i) => {
      const parts = savedTurn(saved, turnId);
      if (texts(parts).includes(answer)) {
        expect(texts(parts), `copy ${i + 1} written`).toEqual([answer]);
        expect(parts.some(isTooLongPart), `copy ${i + 1} written`).toBe(false);
      } else holdsPaidAnswer(parts, `copy ${i + 1} written, before the answer`);
    });
    await reopenLast();
    expect(texts(turnNow(turnId))).toEqual([answer]);
    expect(turnNow(turnId).some(isTooLongPart)).toBe(false);
  });

  // art-daddy/Akaru#70, review blocker 3: a reply cut at its length limit after the server's last continuation is not a
  // whole answer, so it does not take the place of the paid one. The turn holds both: each was read and paid for.
  it("is kept beside an answer sent again that was cut at its length limit: only a whole answer takes its place", async () => {
    const { turnId, from } = await paidAnswer();
    const CAPPED = ["The whole plan: the hook, ", "then three beats, each"];
    sentAgain(CAPPED, {
      ...textRound(CAPPED.join(""), 60_000),
      finish_reason: "max_output_tokens",
    });
    await useChat.getState().compactAndRetry();

    expect(lastTurn().status).toBe("done");
    expect(texts(turnNow(turnId))).toEqual([SHOWN.join(""), CAPPED.join("")]);
    await keptEverywhere(turnId, from);
    expect(turnNow(turnId).at(-1)).toEqual({
      kind: "text",
      text: CAPPED.join(""),
      finish_reason: "max_output_tokens",
    });
  });

  it("is kept, and nothing is sent, when Stop ends the compaction of Compact and retry", async () => {
    const { turnId, from } = await paidAnswer();
    const begun = summaryHeldOpen();
    const sent = rounds.length;
    const retrying = useChat.getState().compactAndRetry();
    await begun;
    journey.log.push("stop");
    await useChat.getState().stop();
    await retrying;

    expect(afterStop()).toEqual([]);
    expect(rounds).toHaveLength(sent);
    await keptEverywhere(turnId, from);
  });

  it("is kept, and nothing is sent, when Stop comes after the compaction and before the round goes out again", async () => {
    const { turnId, from } = await paidAnswer();
    // The project's settings are read again while the round is built after the compaction, and take a while to come.
    let compacted = false;
    let release!: () => void;
    const settings = new Promise<string>((resolve) => (release = () => resolve("{}")));
    const readText = vi.fn((path: string) =>
      !path.endsWith("project.json")
        ? Promise.reject(new Error("ENOENT"))
        : compacted
          ? settings
          : Promise.resolve("{}"),
    );
    const settingsReads = () =>
      readText.mock.calls.filter(([path]) => String(path).endsWith("project.json")).length;
    useEditor.setState({
      store: { projectDir: "C:/proj", writeProjectText: vi.fn(), readText } as Any,
    });
    (compactConversation as Any).mockImplementation(async (body: CompactBody) => {
      summaries.push(JSON.parse(JSON.stringify(body)));
      journey.log.push("summary");
      compacted = true;
      return summaryFor(body);
    });
    const sent = rounds.length;
    const retrying = useChat.getState().compactAndRetry();
    await vi.waitFor(() => expect(settingsReads()).toBe(2));
    expect(compactions()).toHaveLength(1);
    journey.log.push("stop");
    await useChat.getState().stop();
    release();
    await retrying;

    expect(afterStop()).toEqual([]);
    expect(rounds).toHaveLength(sent);
    await keptEverywhere(turnId, from);
  });

  it("is kept when the answer sent again ends in an error from the AI service", async () => {
    useChat.setState({ mode: "default" }); // Ask: the failure shows at once (Auto would send it again, backlog#899)
    const { turnId, from } = await paidAnswer();
    sentAgain(REPLACEMENT.slice(0, 1), failedRound);
    await useChat.getState().compactAndRetry();

    expect(lastTurn().status).toBe("error");
    expect(lastTurn().parts.at(-1)).toMatchObject({
      kind: "error",
      error: "The AI service had a problem.",
    });
    await keptEverywhere(turnId, from);
  });

  // art-daddy/backlog#899: Auto sends the round again by itself, up to 3 times, 2, 5 and 10 s after each failure.
  it("is kept, and back in view while Auto waits to send the answer again, when every attempt fails", async () => {
    const { turnId, from } = await paidAnswer();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      sentAgain(REPLACEMENT.slice(0, 1), failedRound);
      script = [failedRound, failedRound, failedRound, textRound("never", 60_000)];
      const sent = rounds.length;
      await useChat.getState().compactAndRetry();
      expect(rounds).toHaveLength(sent + 1);

      // Waiting: no attempt runs, so the paid answer is in view again; the failure is not shown, and the turn still runs.
      expect(lastTurn().status).toBe("streaming");
      expect(lastTurn().parts.filter((p) => p.kind === "error" && !isTooLongPart(p))).toEqual([]);
      holdsPaidAnswer(onScreen(turnId), "on screen while Auto waits");
      for (const waited of [2_000, 5_000, 10_000]) await vi.advanceTimersByTimeAsync(waited);
      await vi.advanceTimersByTimeAsync(3_600_000);
      expect(rounds).toHaveLength(sent + 4);
      expect(compactions()).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
    expect(lastTurn().status).toBe("error");
    expect(lastTurn().parts.at(-1)).toMatchObject({
      kind: "error",
      error: "The AI service had a problem.",
    });
    await keptEverywhere(turnId, from);
  });

  it("is kept beside the second when the answer sent again also stops part-way: both were read and paid for", async () => {
    const { turnId, from } = await paidAnswer();
    const MORE = ["The plan, again: the hook first, ", "then"];
    const { deltas: _deltas, ...again } = stoppedPartWay([], 1.1);
    sentAgain(MORE, again);
    await useChat.getState().compactAndRetry();

    expect(lastTurn().status).toBe("error");
    expect(texts(turnNow(turnId))).toEqual([SHOWN.join(""), MORE.join("")]);
    const cards = turnNow(turnId).filter(isTooLongPart);
    expect(cards.map((card) => cardText(card).match(/\d+(\.\d+)? credits/)?.[0])).toEqual([
      "2.35 credits",
      "1.1 credits",
    ]);
    await keptEverywhere(turnId, from);
  });

  it("is kept, and back in view at once, when a new message is sent while the answer sent again waits for an approval", async () => {
    useChat.setState({ mode: "default" });
    const { turnId, from } = await paidAnswer();
    sentAgain(
      ["I will make the cup first. "],
      toolRound("g1", "generate_image", { prompt: "a cup of espresso" }, 60_000),
    );
    await useChat.getState().compactAndRetry();
    expect(useChat.getState().pending?.map((p) => p.call_id)).toEqual(["g1"]);

    // The new message takes over from the attempt that was waiting: while its own answer is still coming, the earlier
    // turn shows what it holds again.
    const shown = heldOpen(["Here is the plan, "]);
    const sending = useChat.getState().send("Skip the picture.");
    await shown;
    expect(lastTurn().id).not.toBe(turnId);
    holdsPaidAnswer(onScreen(turnId), "on screen while the new message runs");
    await useChat.getState().stop();
    await sending;
    await keptEverywhere(turnId, from);
  });

  it("is kept when the project is closed and opened again while the answer sent again runs", async () => {
    const { turnId, from } = await paidAnswer();
    const shown = heldOpen(REPLACEMENT.slice(0, 1));
    const retrying = useChat.getState().compactAndRetry();
    await shown;
    (loadClientSession as Any).mockResolvedValue({ requests: [], providerSnapshot: null });
    await useChat.getState().load("p2");
    await retrying;
    await reopenLast();
    await keptEverywhere(turnId, from);
  });

  it("is kept by Undo after the answer sent again failed: Undo of the compaction, then Undo and Redo of the message", async () => {
    useChat.setState({ mode: "default" }); // Ask: the failure shows at once (Auto would send it again, backlog#899)
    const { turnId, from } = await paidAnswer();
    sentAgain(REPLACEMENT.slice(0, 1), dropped());
    await useChat.getState().compactAndRetry();

    expect(await useChat.getState().undoCompaction()).toBe(true);
    holdsPaidAnswer(turnNow(turnId), "the chat after Undo of the compaction");
    await useChat.getState().undo();
    expect(useChat.getState().turns.find((t) => t.id === turnId)?.undone).toBe(true);
    holdsPaidAnswer(savedTurn(writes().at(-1), turnId), "the file after Undo of the message");
    await useChat.getState().redo();
    expect(useChat.getState().turns.find((t) => t.id === turnId)?.undone).toBe(false);
    await keptEverywhere(turnId, from);
  });
});

// art-daddy/Akaru#70, review blockers 1 and 2 (art-daddy/backlog#628): a round that ends WITHOUT an answer keeps the text
// its stream showed, whatever ended it, on screen, in every copy of the chat written and in the chat reopened. The
// server's copy of that text (`final_text` of the frame that ended the round) is kept instead when it is longer: some of
// what it streamed never reached the app. An older server's frame says "": the app keeps what it showed. And a reply cut
// at its length limit after the server's last continuation (finish_reason "max_output_tokens", art-daddy/backlog#627)
// stays the turn's answer, saying it was cut.
describe("the text a round showed before it ended without a whole answer", () => {
  const WORDS = ["Here is the cut: open on ", "her line about the launch"];
  const SAID = WORDS.join("");

  /** The frame that ends a round in an error, carrying the server's copy of the text shown (an older server's is ""). */
  const errorFrame = (error_code: string, final_text: string) => ({
    kind: "error",
    pending_calls: [],
    final_text,
    error: "The AI service had a problem.",
    ...(error_code ? { error_code } : {}),
    finish_reason: "",
    usage: {},
    provider_snapshot: {},
    history_mode: "client",
  });

  /** The turn ended in an error and holds `text` as what its round showed: in the chat, on screen, in the last copy
   *  written and in the chat reopened from it. */
  async function keeps(text: string): Promise<void> {
    const id = lastTurn().id;
    expect(lastTurn().status).toBe("error");
    expect(lastTurn().parts.at(-1)?.kind).toBe("error");
    expect(texts(turnNow(id)), "the chat").toEqual([text]);
    expect(texts(onScreen(id)), "on screen").toEqual([text]);
    expect(texts(savedTurn(writes().at(-1), id)), "the last copy written").toEqual([text]);
    await reopenLast();
    expect(lastTurn().status).toBe("error");
    expect(texts(turnNow(id)), "the reopened chat").toEqual([text]);
    expect(texts(onScreen(id)), "on screen in the reopened chat").toEqual([text]);
  }

  // Ask: a failure shows at once, as these check (Auto first sends the round again by itself, art-daddy/backlog#899;
  // store/chatAutoRetry.test.ts).
  beforeEach(() => {
    useChat.setState({ mode: "default" });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each([
    ["provider_unavailable", "a failed continuation"],
    ["provider_timeout", "a cut stream the server could not finish"],
    ["provider_busy", "a busy provider"],
    ["", "an unexpected server failure"],
  ])("keeps it when the round ends in an error frame %s (%s)", async (code) => {
    script = [{ ...errorFrame(code, SAID), deltas: WORDS }];
    await useChat.getState().send("Cut the teaser.");
    await keeps(SAID);
  });

  it("keeps the server's copy when it is longer than what reached the app", async () => {
    const whole = `${SAID}, then the logo.`;
    script = [{ ...errorFrame("provider_timeout", whole), deltas: WORDS.slice(0, 1) }];
    await useChat.getState().send("Cut the teaser.");
    await keeps(whole);
  });

  it.each([
    ["shorter", WORDS[0]],
    ["empty, as an older server sends it", ""],
    ["longer but in other words", `Open on the logo, then ${SAID}`],
  ])("keeps the app's own words when the server's copy is %s", async (_how, copy) => {
    script = [{ ...errorFrame("provider_unavailable", copy), deltas: WORDS }];
    await useChat.getState().send("Cut the teaser.");
    await keeps(SAID);
  });

  it.each([
    [
      "the stream ends before its result frame",
      () => new Error("the inference stream ended without a result"),
    ],
    ["the connection fails", () => new TypeError("Failed to fetch")],
  ])("keeps it when %s", async (_how, failure) => {
    script = [{ deltas: WORDS, throws: failure() }];
    await useChat.getState().send("Cut the teaser.");
    await keeps(SAID);
  });

  /** The next round is read by the REAL stream reader (agent/api.ts) from these frames, as `/inference/stream` sends
   *  them. Every other request the app makes is answered with an empty body. */
  async function streamedByServer(frames: Array<[string, unknown]>): Promise<void> {
    const real = await vi.importActual<typeof import("../agent/api")>("../agent/api");
    const body = frames.map(([e, d]) => `event: ${e}\ndata: ${JSON.stringify(d)}\n\n`).join("");
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: unknown) =>
        String(url).endsWith("/inference/stream")
          ? new Response(new TextEncoder().encode(body), {
              status: 200,
              headers: { "Content-Type": "text/event-stream" },
            })
          : new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } }),
      ),
    );
    (inferRoundStreaming as Any).mockImplementationOnce(async (sent: Body, ...rest: Any[]) => {
      rounds.push(JSON.parse(JSON.stringify(sent)));
      journey.log.push("round");
      return (real.inferRoundStreaming as Any)(sent, ...rest);
    });
  }

  it.each([
    ["the server's copy, longer than what reached the app", SAID, WORDS.slice(0, 1), SAID],
    ["the app's own words, when an older server's copy is empty", "", WORDS.slice(0, 1), WORDS[0]],
  ])(
    "keeps it when the credit wall stops the round part-way: %s",
    async (_what, copy, arrived, kept) => {
      const detail = { error: "credit_limit_reached", scope: "user", used: 101, limit: 100 };
      await streamedByServer([
        ...arrived.map((text): [string, unknown] => ["delta", { kind: "text", text }]),
        [
          "result",
          { ...errorFrame("", copy), error: "credit limit reached", credit_limit: detail },
        ],
      ]);
      await useChat.getState().send("Cut the teaser.");
      expect(lastTurn().parts.at(-1)).toMatchObject({ kind: "error", code: "credit_limit" });
      await keeps(kept);
    },
  );

  it("is left out of what Try again sends, and gives way to the answer that comes", async () => {
    script = [{ ...errorFrame("provider_unavailable", SAID), deltas: WORDS }];
    await useChat.getState().send("Cut the teaser.");
    const id = lastTurn().id;
    expect(useChat.getState().canRetry).toBe(true);
    const answer = "The cut: her line about the launch, then the logo.";
    script = [textRound(answer, 60_000)];
    await useChat.getState().retry();

    expect(JSON.stringify(rounds.at(-1)?.transcript.requests ?? [])).not.toContain(WORDS[1]);
    expect(lastTurn().status).toBe("done");
    expect(texts(turnNow(id))).toEqual([answer]);
    expect(texts(savedTurn(writes().at(-1), id))).toEqual([answer]);
  });

  it("keeps a reply cut at its length limit as the turn's answer, saying so through a reopen, and sends it as the reply", async () => {
    const capped = "The whole plan: the hook, then three beats, each";
    script = [{ ...textRound(capped, 60_000), finish_reason: "max_output_tokens" }];
    await useChat.getState().send("Plan the teaser.");
    const id = lastTurn().id;
    const cut = { kind: "text", text: capped, finish_reason: "max_output_tokens" };
    expect(lastTurn().status).toBe("done");
    expect(turnNow(id).at(-1)).toEqual(cut);
    await reopenLast();
    expect(lastTurn().status).toBe("done");
    expect(turnNow(id).at(-1)).toEqual(cut);

    script = [textRound("Here is the rest.", 60_000)];
    await useChat.getState().send("Go on.");
    const sent = rounds.at(-1)?.transcript.requests.find((r) => r.id === id);
    expect(sent?.response).toContainEqual(expect.objectContaining({ kind: "text", text: capped }));
  });

  it.each([["stop"], [""], [undefined]])(
    "takes a reply that does not say it was cut (finish_reason %j, as an older server sends) as the whole answer, as always",
    async (finish_reason) => {
      script = [{ ...textRound("Done.", 60_000), finish_reason }];
      await useChat.getState().send("Plan the teaser.");
      expect(lastTurn().status).toBe("done");
      expect(lastTurn().parts.at(-1)).toEqual({ kind: "text", text: "Done." });
    },
  );
});

// art-daddy/backlog#70: "Continue" under a reply cut at its length limit. The app asks the agent, in a message of its own,
// to carry on: one new round, which the server admits like any message, holding the cut reply; nothing already handed out
// (a tool call that ran) is sent or run again (art-daddy/artdaddy#238), and the person's own words are never invented.
describe("Continue under a reply cut at its length limit", () => {
  const CAPPED = "The whole plan: the hook, then three beats, each";
  const REST = " with its own title card, then the logo.";

  /** A message whose first step adds a title and whose answer the server cut at its length limit. Its turn. */
  async function cutAfterATool(): Promise<string> {
    script = [
      toolRound("c1", "add_text_clips", { text: "Winter Blend" }, 60_000),
      { ...textRound(CAPPED, 61_000), finish_reason: "max_output_tokens" },
    ];
    await useChat.getState().send("Add the title, then plan the teaser.");
    expect(journey.log.filter((e) => e === "tool add_text_clips")).toHaveLength(1);
    expect(turnToContinue(useChat.getState().turns)?.id).toBe(lastTurn().id);
    return lastTurn().id;
  }

  it("carries on in one new round that holds the cut reply, in the app's words, running nothing again", async () => {
    const cutId = await cutAfterATool();
    const mark = journey.log.length;
    script = [textRound(REST, 62_000)];
    await useChat.getState().continueReply();

    expect(since(mark)).toEqual(["round"]);
    const sent = rounds.at(-1)!;
    expect(sent.round_input.user_text).toContain(CONTINUE_PROMPT);
    expect(sent.round_input.tool_results ?? []).toEqual([]);
    const cut = sent.transcript.requests.find((r) => r.id === cutId);
    expect(cut?.response).toContainEqual(
      expect.objectContaining({ kind: "text", text: CAPPED, finish_reason: "max_output_tokens" }),
    );
    // The chat shows the app's note and the rest of the reply; the file says the app wrote the message.
    const turn = lastTurn();
    expect(turn).toMatchObject({ system: true, userText: CONTINUE_PROMPT, status: "done" });
    expect(texts(turn.parts)).toEqual([REST]);
    const saved = writes().at(-1) as Any;
    expect(saved.requests.at(-1).message).toMatchObject({ text: CONTINUE_PROMPT, from_app: true });
    expect(turnToContinue(useChat.getState().turns)).toBeNull();
    await reopenLast();
    expect(lastTurn()).toMatchObject({ system: true, userText: CONTINUE_PROMPT });
    expect(turnToContinue(useChat.getState().turns)).toBeNull();
  });

  it("sends one round for a second press while the first runs", async () => {
    await cutAfterATool();
    const mark = journey.log.length;
    script = [textRound(REST, 62_000)];
    await Promise.all([useChat.getState().continueReply(), useChat.getState().continueReply()]);
    expect(since(mark)).toEqual(["round"]);
    expect(useChat.getState().turns.filter((t) => t.userText === CONTINUE_PROMPT)).toHaveLength(1);
  });

  it("is offered again after a restart, and sends nothing when the newest reply is not a cut one", async () => {
    await cutAfterATool();
    await reopenLast();
    expect(turnToContinue(useChat.getState().turns)?.id).toBe(lastTurn().id);
    // The person wrote something else instead: the cut reply is no longer the newest, and Continue does nothing.
    script = [textRound("Sure, the music first.", 62_000)];
    await useChat.getState().send("Do the music first.");
    const mark = journey.log.length;
    const before = useChat.getState().turns.length;
    await useChat.getState().continueReply();
    expect(since(mark)).toEqual([]);
    expect(useChat.getState().turns).toHaveLength(before);
  });

  it("hands nothing to the composer when the turn it started is restored away, and is offered again", async () => {
    const cutId = await cutAfterATool();
    script = [textRound(REST, 62_000)];
    await useChat.getState().continueReply();
    const continued = lastTurn().id;
    expect(await useChat.getState().restoreTo(continued, { confirmed: true })).toBeNull();
    expect(useChat.getState().turns.find((t) => t.id === continued)?.undone).toBe(true);
    expect(turnToContinue(useChat.getState().turns)?.id).toBe(cutId);
  });

  // Where art-daddy/artdaddy#247 meets art-daddy/artdaddy#288: the app's own turns leave Undo restore on offer (a finished
  // job's does), and Continue is a message the app writes. But the person pressed it, and it carries on the reply a
  // restore left last: Undo restore would bring the hidden turns back between that reply and the rest of it. Continue
  // moves the chat on past the restore as the person's own message does, and the chat reopened agrees.
  it("ends Undo restore as the person's own message does, also in the chat reopened", async () => {
    const cutId = await cutAfterATool();
    script = [textRound("Sure, the music first.", 62_000)];
    await useChat.getState().send("Do the music first.");
    const music = lastTurn().id;
    expect(await useChat.getState().restoreTo(music, { confirmed: true })).toMatchObject({
      text: "Do the music first.",
    });
    const offered = () => restoreOffer(useChat.getState().restored, useChat.getState().turns);
    const shownIds = () => {
      const { turns } = useChat.getState();
      return turns.filter((t) => !t.undone).map((t) => t.id);
    };
    expect(offered()).toMatchObject({ turnId: music });
    expect(turnToContinue(useChat.getState().turns)?.id).toBe(cutId);

    script = [textRound(REST, 63_000)];
    await useChat.getState().continueReply();
    const continued = lastTurn();
    expect(continued).toMatchObject({ system: true, userText: CONTINUE_PROMPT, status: "done" });
    expect(texts(continued.parts)).toEqual([REST]);
    expect(offered()).toBeNull();
    expect((writes().at(-1) as Any).restore).toBeUndefined();
    expect(await useChat.getState().undoRestore()).toBe(false);
    expect(shownIds().slice(-2)).toEqual([cutId, continued.id]);

    await reopenLast();
    expect(offered()).toBeNull();
    expect(await useChat.getState().undoRestore()).toBe(false);
    expect(shownIds().slice(-2)).toEqual([cutId, continued.id]);
    expect(useChat.getState().turns.find((t) => t.id === music)?.undone).toBe(true);
  });

  // Review round 1 of art-daddy/artdaddy#247, F2: the person marks the playhead for the message they are writing, then
  // presses Continue, or a job they started finishes and wakes the chat. The app's own message is not theirs: it goes
  // without the mark, and the mark stays with their draft for the message they send next.
  it.each([
    ["Continue", () => useChat.getState().continueReply()],
    [
      "a finished job's wake",
      () =>
        useChat.getState().resumeForJobs([
          {
            id: "j1",
            tool: "generate_voiceover",
            label: "the voiceover",
            status: "done",
            startedBy: "chat",
            media_refs: ["media_v2"],
          },
        ]),
    ],
  ])(
    "%s leaves the marks the person picked with their draft, for the message they send next",
    async (_what, appMessage) => {
      await cutAfterATool();
      const mark = buildPlayheadMention(120, 30);
      useChat.getState().addMention(mark);
      script = [textRound(REST, 62_000), textRound("Trimmed from the mark.", 63_000)];

      await appMessage();
      expect(rounds.at(-1)!.round_input.user_text).not.toContain(mark.timecode);
      expect(lastTurn()).toMatchObject({ system: true, status: "done" });
      expect(lastTurn().mentions).toBeUndefined();
      expect(useChat.getState().pendingMentions).toEqual([mark]);

      await useChat.getState().send("Trim from the marked frame.");
      expect(rounds.at(-1)!.round_input.user_text).toContain(mark.timecode);
      expect(lastTurn().mentions).toEqual([mark]);
      expect(useChat.getState().pendingMentions).toEqual([]);
    },
  );
});

// The rule under every case above: whatever the server answers, one message costs at most one summary and two requests,
// and a second request goes out only after a refusal that ran nothing and charged nothing.
describe("one message, whatever the server answers", () => {
  const answers = {
    unsent: () => refusedUnsent(),
    unsentHttp: () => ({
      throws: new RoundHttpError(
        413,
        CONTEXT_TOO_LONG,
        JSON.stringify({ detail: { error: CONTEXT_TOO_LONG } }),
      ),
    }),
    charged: () => stoppedPartWay(SHOWN, 2.35),
    unknown: () => stoppedPartWay(SHOWN),
    failed: () => failedRound,
    answered: () => textRound("Done.", 60_000),
  };
  type Answer = keyof typeof answers;
  const arbAnswer = fc.constantFrom(...(Object.keys(answers) as Answer[]));

  it("costs at most one summary and two requests; the second only after a refusal that charged nothing", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(arbAnswer, { minLength: 3, maxLength: 3 }), async (given) => {
        rounds.length = 0;
        summaries.length = 0;
        journey.log.length = 0;
        resetHistoryModeSupport();
        useChat.setState({
          turns: longChat(),
          session: null,
          contextEstimate: null,
          providerSnapshot: null,
          streaming: false,
          pending: null,
          canRetry: false,
          canContinue: false,
          error: null,
          compacting: null,
          compactionNote: null,
          restored: null,
          rewind: null,
          mode: "autopilot",
        });
        await lastCounted77();
        const mark = journey.log.length;
        script = given.map((a) => answers[a]());
        await useChat.getState().send("Add a title that says Winter Blend.");
        const started = since(mark);
        expect(started.filter((x) => x === "summary").length).toBeLessThanOrEqual(1);
        expect(started.filter((x) => x === "round").length).toBeLessThanOrEqual(2);
        if (started.filter((x) => x === "round").length === 2)
          expect(["unsent", "unsentHttp"]).toContain(given[0]);
      }),
      { numRuns: 25 },
    );
  });
});

// QA rows D4 and RS2 (art-daddy/artdaddy#183), proven on the real local server: "Compact and retry" on the card, and the
// summary itself refused as too long (413). The app sent the message again, the server refused it again, and the same
// card came back still offering "Compact and retry", beside "This chat is too long to compact": a loop the person could
// press forever. A compaction that was refused, or could not be made, never leads to a resend: nothing is sent, and the
// card offers only what can still work.

/** The person took the latest compaction back: nothing compacts by itself until one they ask for. */
function undidACompaction(): void {
  useChat.setState((s) => ({
    turns: s.turns.map((t, i) =>
      i === s.turns.length - 1
        ? {
            ...t,
            parts: [
              ...t.parts,
              {
                kind: "compaction",
                id: "taken-back",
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
}

/** The server's answers to the summary request (POST /inference/compact), as the real one gives them. */
const compactRefusals = {
  "too large (413)": () =>
    new RoundHttpError(
      413,
      CONTEXT_TOO_LONG,
      JSON.stringify({
        detail: {
          error: CONTEXT_TOO_LONG,
          reason: "This chat is too long even to summarize. Start a new chat to go on.",
          input_tokens: 301_000,
          window: WINDOW,
        },
      }),
    ),
  "nothing to compact (409)": () =>
    new RoundHttpError(
      409,
      "nothing_to_compact",
      JSON.stringify({
        detail: {
          error: "nothing_to_compact",
          reason: "This chat has no tool round to compact yet.",
        },
      }),
    ),
};

describe("Compact and retry when the compaction is refused or cannot be made", () => {
  /** A message the server refused for free, in a chat where nothing compacts by itself: the card offers Compact and
   *  retry. The server would refuse the message again, were it sent again. */
  async function refusedCard(): Promise<void> {
    await lastCounted77();
    undidACompaction();
    script = [refusedUnsent(), refusedUnsent(), refusedUnsent()];
    await useChat.getState().send("Add a title that says Winter Blend.");
    expect(lastTurn().status).toBe("error");
    expect(cardOf()).toBeDefined();
    expect(cardOf()?.compactable).not.toBe(false);
    expect(useChat.getState().canRetry).toBe(true);
  }

  it.each(Object.entries(compactRefusals))(
    "sends nothing when the summary is refused as %s, and offers only Start a new chat",
    async (_why, refusal) => {
      await refusedCard();
      (compactConversation as Any).mockImplementation(async (body: CompactBody) => {
        summaries.push(JSON.parse(JSON.stringify(body)));
        journey.log.push("summary");
        throw refusal();
      });
      const mark = journey.log.length;
      await useChat.getState().compactAndRetry();
      // Time for a round the app might still send.
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(since(mark)).toEqual(["summary"]);
      expect(summaries.at(-1)?.trigger).toBe("retry");
      const card = cardOf();
      expect(lastTurn().status).toBe("error");
      expect(cardText(card)).toMatch(/It wasn.t sent\./);
      // The card offers only Start a new chat: a compaction cannot help (components/ChatView.tsx reads compactable).
      expect(card?.compactable).toBe(false);
      expect(useChat.getState().compactionNote).toMatch(/too long to compact|nothing to compact/i);
      // No compaction was made (the one there is the person's Undo of an earlier one).
      expect(compactions().filter((p) => !p.undone)).toHaveLength(0);
      expect(useChat.getState().streaming).toBe(false);

      // Pressed again (an old screen, a quick second click): still nothing is sent.
      const again = journey.log.length;
      await useChat.getState().compactAndRetry();
      expect(journey.log.slice(again).filter((x) => x === "round")).toEqual([]);
    },
  );

  it("sends nothing when the summary call fails, and still offers Compact and retry, which may work next time", async () => {
    await refusedCard();
    (compactConversation as Any).mockImplementation(async (body: CompactBody) => {
      summaries.push(JSON.parse(JSON.stringify(body)));
      journey.log.push("summary");
      throw new RoundHttpError(
        502,
        "compaction_failed",
        JSON.stringify({ detail: { error: "compaction_failed", credits: 0.4 } }),
      );
    });
    const mark = journey.log.length;
    await useChat.getState().compactAndRetry();
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(since(mark)).toEqual(["summary"]);
    expect(lastTurn().status).toBe("error");
    expect(cardOf()?.compactable).not.toBe(false);
    expect(useChat.getState().canRetry).toBe(true);
    expect(useChat.getState().compactionNote).toMatch(/couldn.t be compacted/i);
  });

  it("keeps the answer that stopped part-way, and its card, when the summary for it is refused as too large", async () => {
    await lastCounted77();
    script = [stoppedPartWay(SHOWN, 2.35), refusedUnsent(), refusedUnsent()];
    await useChat.getState().send("Plan the teaser.");
    (compactConversation as Any).mockImplementation(async (body: CompactBody) => {
      summaries.push(JSON.parse(JSON.stringify(body)));
      journey.log.push("summary");
      throw compactRefusals["too large (413)"]();
    });
    const mark = journey.log.length;
    await useChat.getState().compactAndRetry();
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(since(mark)).toEqual(["summary"]);
    // What was read and paid for is still in the chat, and the card still says what it cost.
    expect(
      lastTurn().parts.some((p) => p.kind === "text" && !p.partial && p.text === SHOWN.join("")),
    ).toBe(true);
    const text = cardText(cardOf());
    expect(text).toMatch(/stopped part-way/);
    expect(text).toMatch(/2\.35 credits/);
    expect(cardOf()?.compactable).toBe(false);
  });
});

// QA row G2 (art-daddy/artdaddy#183): a server already known to be older (its rounds come back without the client history
// mode; it has no /inference/compact) was still asked for a summary by "Compact now", which then said "Try again in a
// moment". Such a server is sent the chat as it is, so a summary could replace nothing: it is never asked for one, and the
// person is told plainly what can be done.
describe("a server known to be older", () => {
  async function olderServerChat(): Promise<void> {
    useChat.setState({ turns: [] });
    script = [older(textRound("Hello.", 1_000))];
    await useChat.getState().send("Hi.");
    useChat.setState((s) => ({ turns: [...longChat(), ...s.turns] }));
  }

  it("is never asked for a summary: Compact now says plainly that this chat cannot be compacted there", async () => {
    await olderServerChat();
    const mark = journey.log.length;
    expect(await useChat.getState().compactNow("keep the brand colours")).toBe(false);
    expect(since(mark)).toEqual([]);
    expect(summaries).toHaveLength(0);
    expect(useChat.getState().compactionNote).toMatch(/can.t be compacted/i);
    expect(useChat.getState().compactionNote).not.toMatch(/try again/i);
    expect(compactions()).toHaveLength(0);
    // The dialog is told the same, so it offers no Compact (components/CompactDialog.tsx).
    expect(useChat.getState().compactBlocked).toMatch(/can.t be compacted/i);
  });

  it("is not asked for one while a turn runs either", async () => {
    await olderServerChat();
    let release!: () => void;
    const answered = new Promise<void>((resolve) => (release = resolve));
    (inferRoundStreaming as Any).mockImplementationOnce(async (body: Body) => {
      rounds.push(JSON.parse(JSON.stringify(body)));
      journey.log.push("round");
      await answered;
      return older(textRound("Done.", 1_000));
    });
    const mark = journey.log.length;
    const sending = useChat.getState().send("Add a title.");
    await vi.waitFor(() => expect(journey.log.length).toBeGreaterThan(mark));
    expect(await useChat.getState().compactNow()).toBe(false);
    release();
    await sending;
    expect(since(mark)).toEqual(["round"]);
    expect(summaries).toHaveLength(0);
  });
});
