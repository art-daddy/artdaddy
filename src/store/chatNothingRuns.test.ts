// backlog#840, through the REAL store and loop: the chat says it is working only while something runs. Two ways it did
// not: a message sent while an approval card waited left the first reply "awaiting" for good (a spinner that never
// stopped, and the call the card asked about dropped without a word), and the pause after many steps ("continue to
// iterate?") left its reply "streaming" beside the Continue button. Only the network and the disk are faked.
//
// The review of art-daddy/artdaddy#238 found three more: answers given quickly while an allowed call ran each started
// the batch again (one paid picture ran three times for one Allow, and the busy flag went off while calls still ran); a
// call that had started was then answered as not run, as if it had cost nothing; and the words the reply showed before
// its card were gone once a new message replaced the card. And with two cards up, answering one left the other's reply
// saying "working…" while nothing ran: the answer's own run wiped the record that the reply waited for the person.
//
// What is checked is what the person sees (each reply's state and words), what the next request carries and what a
// reopened chat reads, never how the app gets there: this file imports nothing the fix added, so it runs against the app
// before the fix, and fails there.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render } from "@testing-library/react";
import { createElement } from "react";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

const host = vi.hoisted(() => ({
  ran: [] as string[],
  /** The call id of each run, in order. */
  ids: [] as string[],
  hold: null as Promise<void> | null,
  /** Calls that answer only once let go, whatever Stop does: a tool that does not hear its signal. */
  held: new Set<string>(),
  waiting: new Map<string, Array<() => void>>(),
}));
vi.mock("../tools/host", () => ({
  openToolHost: vi.fn((id: string) => ({
    projectId: id,
    ready: Promise.resolve(),
    // Without get_project_state the app's own read of the project is skipped: every run here is a call the model made.
    has: (name: string) => name !== "get_project_state",
    run: vi.fn(async (name: string, _args: unknown, opts?: { trace?: { callId?: string } }) => {
      const callId = String(opts?.trace?.callId ?? "");
      host.ran.push(name);
      host.ids.push(callId);
      if (host.hold) await host.hold;
      if (host.held.has(callId))
        await new Promise<void>((r) =>
          host.waiting.set(callId, [...(host.waiting.get(callId) ?? []), r]),
        );
      return { ok: true };
    }),
    store: () => null,
  })),
}));
vi.mock("../agent/api", () => ({ inferRound: vi.fn(), inferRoundStreaming: vi.fn() }));
vi.mock("../agent/attachments", () => ({ collectInferenceAttachments: vi.fn(async () => []) }));
vi.mock("./transcriptFile", () => ({
  loadClientSession: vi.fn(),
  persistSession: vi.fn(),
  persistSessionSoon: vi.fn(),
  persistSessionNow: vi.fn(async () => true),
}));

import { inferRoundStreaming } from "../agent/api";
import { shownParts } from "../agent/compaction";
import { CONTINUE_CAPS, PAID_TOOLS } from "../agent/loop";
import { paidToolCredits } from "../agent/toolCredits";
import StatusLine from "../components/StatusLine";
import { buildRows } from "../components/toolSummary";
import { disposeChatStore, getChatStore, resetHistoryModeSupport } from "./chat";
import { useEditor } from "./editor";
import { resetLiveWait, useLiveWait } from "./liveWait";
import { loadClientSession, persistSessionSoon } from "./transcriptFile";

type Part = Record<string, unknown>;
type Body = {
  round_input: {
    user_text?: string;
    extra_texts?: string[];
    tool_results?: Array<{ call_id: string; name: string; result: Part }>;
  };
  transcript: { requests: Array<{ response?: Part[] }> };
};

const PID = "p840";
const requests: Body[] = [];
let script: Part[] = [];
let ids = 0;

const reply = (fields: Part): Part => ({
  kind: "text",
  pending_calls: [],
  final_text: "",
  error: "",
  finish_reason: "stop",
  usage: {},
  provider_snapshot: {},
  history_mode: "client",
  ...fields,
});
const calls = (...names: string[]): Part =>
  reply({
    kind: "tool_calls",
    finish_reason: "tool_calls",
    pending_calls: names.map((name) => ({ call_id: `call_${++ids}`, name, arguments: {} })),
  });
const answer = (text: string): Part => reply({ final_text: text });

const chat = () => getChatStore(PID).getState();
const statuses = () => chat().turns.map((t) => t.status);
const tick = () => new Promise((r) => setTimeout(r, 0));
async function settle(): Promise<void> {
  for (let i = 0; i < 5; i++) await tick();
}
async function until(done: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !done(); i++) await tick();
  expect(done()).toBe(true);
}
/** Let a held call answer. */
function release(callId: string): void {
  host.held.delete(callId);
  for (const answer of host.waiting.get(callId) ?? []) answer();
  host.waiting.delete(callId);
}
/** Whether an answer says its call never ran. */
const saysNotRun = (r: unknown) =>
  (r as Part | undefined)?.not_run === true ||
  /^not run/i.test(String((r as Part | undefined)?.error ?? ""));
const noticesOf = (parts: readonly Part[]) =>
  parts.filter((p) => p.kind === "notice").map((p) => p.text);
/** What a reply shows, as the person reads it: its state and the kinds of its parts, in order. */
const shown = () =>
  chat().turns.map((t) => ({ status: t.status, parts: t.parts.map((p) => p.kind) }));

/** Close the app and open it again: the chat comes back from what was last saved, and from nothing else. */
async function reopen(): Promise<void> {
  const saved = (persistSessionSoon as Any).mock.calls.at(-1)?.[1];
  expect(saved, "the chat was never saved").toBeTruthy();
  const file = JSON.parse(JSON.stringify(saved));
  disposeChatStore(PID);
  (loadClientSession as Any).mockResolvedValueOnce(file);
  await chat().load(PID);
}

beforeEach(async () => {
  vi.clearAllMocks();
  requests.length = 0;
  script = [];
  ids = 0;
  host.ran.length = 0;
  host.ids.length = 0;
  host.hold = null;
  host.held.clear();
  host.waiting.clear();
  resetHistoryModeSupport();
  // A scripted round may first stream words (`deltas`), as the model writes them, before the round itself arrives.
  (inferRoundStreaming as Any).mockImplementation(
    async (body: Body, onDelta?: (d: { kind: string; text: string }) => void) => {
      requests.push(JSON.parse(JSON.stringify(body)));
      const { deltas, ...round } = script.shift() ?? answer("ok");
      for (const text of (deltas as string[] | undefined) ?? []) onDelta?.({ kind: "text", text });
      return round;
    },
  );
  useEditor.setState({
    projectId: PID,
    store: { projectDir: "C:/p840", writeProjectText: vi.fn() } as Any,
    timeline: null,
  });
  disposeChatStore(PID);
  (loadClientSession as Any).mockResolvedValue({
    requests: [],
    transcriptId: "tx",
    session: null,
    providerSnapshot: null,
  });
  await chat().load(PID);
  getChatStore(PID).setState({ mode: "default" });
});

describe("a message sent while an approval card waits", () => {
  /** The model reads the timeline and asks to look at a clip (paid, so the card asks first); the person writes
   *  something else instead of answering the card. */
  async function replaceTheCard(): Promise<void> {
    script.push(calls("get_timeline", "video_ask"), answer("Trimmed."));
    await chat().send("what is in the beach clip?");
    await settle();
    // The card is up, nothing of the round has run, and the reply waits for the person.
    expect(chat().pending?.map((p) => p.name)).toEqual(["video_ask"]);
    expect(statuses()).toEqual(["awaiting"]);
    await chat().send("never mind, just trim the first five seconds");
    await settle();
  }

  it("ends the first reply, which says once, in plain words, that its calls did not run", async () => {
    await replaceTheCard();
    expect(statuses()).toEqual(["done", "done"]);
    expect(chat().streaming).toBe(false);
    expect(chat().pending ?? []).toEqual([]);
    const [first, second] = chat().turns;
    expect(noticesOf(first.parts)).toEqual(["You sent a new message, so I did not run these."]);
    expect(noticesOf(second.parts)).toEqual([]);
    expect(second.parts.some((p) => p.kind === "text" && p.text === "Trimmed.")).toBe(true);
  });

  it("never runs the calls the card asked about, even when the card is answered afterwards", async () => {
    await replaceTheCard();
    await chat().approve("call_2");
    await chat().deny(undefined, "call_2");
    await settle();
    expect(host.ran).toEqual([]);
    expect(statuses()).toEqual(["done", "done"]);
    expect(requests).toHaveLength(2);
  });

  it("shows the model each call once, answered as not run, and does not carry it again with the next message", async () => {
    await replaceTheCard();
    const next = requests[1];
    const owed = next.round_input.tool_results ?? [];
    expect(owed.map((r) => r.call_id)).toEqual(["call_1", "call_2"]);
    for (const r of owed) expect(r.result).toMatchObject({ ok: false, not_run: true });
    const parts = next.transcript.requests.flatMap((r) => r.response ?? []);
    for (const id of ["call_1", "call_2"]) {
      expect(parts.filter((p) => p.kind === "tool_call" && p.call_id === id)).toHaveLength(1);
      const answers = parts.filter((p) => p.kind === "tool_result" && p.call_id === id);
      expect(answers).toHaveLength(1);
      expect(answers[0].model_result).toMatchObject({ ok: false, not_run: true });
    }

    await chat().send("thanks");
    await settle();
    expect(requests).toHaveLength(3);
    expect(requests[2].round_input.tool_results ?? []).toEqual([]);
    expect(host.ran).toEqual([]);
  });

  it("counts the paid call that never ran as costing nothing, not as a charge the app does not know", async () => {
    await replaceTheCard();
    expect(paidToolCredits(chat().turns, [], PAID_TOOLS)).toBe(0);
  });

  it("reads the same after the chat is saved and opened again: finished, never cut short", async () => {
    await replaceTheCard();
    const before = shown();
    await reopen();
    expect(shown()).toEqual(before);
    expect(statuses()).toEqual(["done", "done"]);
    expect(noticesOf(chat().turns[0].parts)).toEqual([
      "You sent a new message, so I did not run these.",
    ]);
  });
});

describe("the pause after many steps (continue to iterate?)", () => {
  /** One round asks for as many steps as the chat takes before it checks in, and they all run. */
  async function runToThePause(): Promise<void> {
    script.push(
      calls(...Array.from({ length: CONTINUE_CAPS.default }, () => "add_track")),
      answer("The tracks are in."),
    );
    await chat().send("add the tracks");
    await settle();
    expect(chat().canContinue).toBe(true);
    expect(host.ran).toHaveLength(CONTINUE_CAPS.default);
  }

  it("stops saying it is working while it waits for Continue, and keeps the button", async () => {
    await runToThePause();
    expect(statuses()).toEqual(["done"]);
    expect(chat().streaming).toBe(false);
    expect(chat().canContinue).toBe(true);
  });

  it("Continue carries on the same work: the same reply works again and its next round carries what the steps did", async () => {
    await runToThePause();
    const seen: string[] = [];
    const unsubscribe = getChatStore(PID).subscribe((s) => seen.push(s.turns.at(-1)?.status ?? ""));
    await chat().continueRun();
    await settle();
    unsubscribe();
    expect(seen).toContain("streaming");
    expect(statuses()).toEqual(["done"]);
    expect(chat().canContinue).toBe(false);
    expect(chat().streaming).toBe(false);
    expect(chat().turns[0].parts.some((p) => p.text === "The tracks are in.")).toBe(true);
    expect((requests.at(-1)!.round_input.tool_results ?? []).length).toBe(CONTINUE_CAPS.default);
  });

  it("a message sent instead of Continue leaves no reply working, and says nothing was dropped", async () => {
    await runToThePause();
    await chat().send("that is enough, thanks");
    await settle();
    expect(statuses()).toEqual(["done", "done"]);
    expect(noticesOf(chat().turns[0].parts)).toEqual([]);
    expect((requests.at(-1)!.round_input.tool_results ?? []).length).toBe(CONTINUE_CAPS.default);
  });

  it("reads the same after the chat is saved and opened again at the pause: finished, never cut short", async () => {
    await runToThePause();
    const before = shown();
    await reopen();
    expect(shown()).toEqual(before);
    expect(statuses()).toEqual(["done"]);
  });
});

describe("a reply that is really working", () => {
  it("says so while its tool runs, and stops once it has answered", async () => {
    let release!: () => void;
    host.hold = new Promise<void>((r) => {
      release = r;
    });
    script.push(calls("add_track"), answer("Added."));
    const sent = chat().send("add a track");
    for (let i = 0; i < 50 && host.ran.length === 0; i++) await tick();
    expect(host.ran).toEqual(["add_track"]);
    expect(statuses()).toEqual(["streaming"]);
    expect(chat().streaming).toBe(true);
    release();
    await sent;
    await settle();
    expect(statuses()).toEqual(["done"]);
    expect(chat().streaming).toBe(false);
  });
});

describe("a paid call its tool would refuse", () => {
  // An Allow charges, so the person is not asked about a call that will not be made as it was asked: here a seed, which the
  // default picture model does not take.
  it("shows no card; the next request carries the refusal", async () => {
    const call = { call_id: "call_seed", name: "generate_image" };
    script.push(
      reply({
        kind: "tool_calls",
        finish_reason: "tool_calls",
        pending_calls: [{ ...call, arguments: { prompt: "a blue square", seed: 42 } }],
      }),
      answer("I will leave the seed out."),
    );
    await chat().send("a blue square, seed 42");
    await settle();
    expect(chat().pending ?? []).toEqual([]);
    expect(host.ran).toEqual([]);
    expect(requests[1]?.round_input.tool_results).toEqual([
      { ...call, result: { ok: false, error: expect.stringContaining("takes no seed") } },
    ]);
    expect(statuses()).toEqual(["done"]);
  });
});

describe("answers that come while a call the person allowed runs", () => {
  it("run each call once, never ask again about one that ran, and keep the reply working until the last answers", async () => {
    script.push(
      calls("generate_image", "video_ask", "video_ask"),
      calls("add_track", "video_ask", "video_ask"),
      answer("Done."),
    );
    host.held.add("call_1");
    await chat().send("make a title card and check the two clips");
    await settle();
    expect(chat().pending?.map((p) => p.call_id)).toEqual(["call_1", "call_2", "call_3"]);
    // The person turns Autopilot on with the card still up, then allows the picture and refuses both looks, quickly.
    getChatStore(PID).setState({ mode: "autopilot" });
    const answers = [
      chat().approve("call_1"),
      chat().deny("not now", "call_2"),
      chat().deny("not now", "call_3"),
    ];
    await settle();
    // One paid picture for one Allow, and the reply says it is working while it runs.
    expect(host.ids).toEqual(["call_1"]);
    expect(statuses()).toEqual(["streaming"]);
    expect(chat().streaming).toBe(true);

    host.held.add("call_5");
    host.held.add("call_6");
    release("call_1");
    await until(() => host.ids.includes("call_6"));
    // Back to asking first while the next round's two looks run: neither is asked about again, and nothing ends.
    getChatStore(PID).setState({ mode: "default" });
    await settle();
    expect(host.ids).toEqual(["call_1", "call_4", "call_5", "call_6"]);
    expect(chat().pending ?? []).toEqual([]);
    expect(statuses()).toEqual(["streaming"]);
    expect(chat().streaming).toBe(true);
    // No message replaces the reply while its calls run.
    await chat().send("are you done?");
    expect(chat().turns).toHaveLength(1);

    release("call_5");
    release("call_6");
    await Promise.all(answers);
    await settle();
    expect(statuses()).toEqual(["done"]);
    expect(chat().streaming).toBe(false);
    const parts = chat().turns[0].parts;
    for (const id of ["call_1", "call_2", "call_3", "call_4", "call_5", "call_6"]) {
      expect(
        parts.filter((p) => p.kind === "tool_call" && p.call_id === id),
        id,
      ).toHaveLength(1);
      expect(
        parts.filter((p) => p.kind === "tool_result" && p.call_id === id),
        id,
      ).toHaveLength(1);
    }
    expect(requests.map((r) => (r.round_input.tool_results ?? []).map((t) => t.call_id))).toEqual([
      [],
      ["call_1", "call_2", "call_3"],
      ["call_4", "call_5", "call_6"],
    ]);
    expect(host.ids).toEqual(["call_1", "call_4", "call_5", "call_6"]);
  });
});

describe("a message sent after Stop, while a call Stop did not end still runs", () => {
  /** Two looks run side by side; the first answers, the person presses Stop while the second still runs (its tool does
   *  not hear Stop), and sends a new message. */
  async function stopThenSend(): Promise<void> {
    getChatStore(PID).setState({ mode: "autopilot" });
    script.push(calls("video_ask", "video_ask"), answer("Done."));
    host.held.add("call_1");
    host.held.add("call_2");
    void chat().send("look at both clips");
    await until(() => host.ids.length === 2);
    release("call_1");
    await settle();
    await chat().stop();
    await chat().send("never mind");
    await settle();
  }

  it("answers each call that had started once, never as not run, and a late answer changes nothing", async () => {
    await stopThenSend();
    expect(host.ids).toEqual(["call_1", "call_2"]);
    const carried = requests.at(-1)!.round_input.tool_results ?? [];
    expect(carried.map((r) => r.call_id)).toEqual(["call_1", "call_2"]);
    expect(carried[0].result).toMatchObject({ ok: true });
    expect(saysNotRun(carried[1].result)).toBe(false);
    const answered = () => [
      chat().turns[0].parts,
      requests.at(-1)!.transcript.requests[0].response ?? [],
    ];
    for (const parts of answered())
      for (const id of ["call_1", "call_2"]) {
        const answers = parts.filter((p) => p.kind === "tool_result" && p.call_id === id);
        expect(answers, id).toHaveLength(1);
        expect(saysNotRun(answers[0].model_result), id).toBe(false);
      }

    const before = JSON.parse(JSON.stringify(chat().turns));
    const sent = requests.length;
    release("call_2");
    await settle();
    expect(chat().turns).toEqual(before);
    expect(requests).toHaveLength(sent);
  });

  it("reads the same after the chat is opened again, and owes the model nothing more", async () => {
    await stopThenSend();
    const before = shown();
    await reopen();
    expect(shown()).toEqual(before);
    await chat().send("thanks");
    await settle();
    expect(requests.at(-1)!.round_input.tool_results ?? []).toEqual([]);
    expect(host.ids).toEqual(["call_1", "call_2"]);
  });

  it("counts a paid call that had started as a charge the app does not know, never as nothing", async () => {
    getChatStore(PID).setState({ mode: "autopilot" });
    script.push(calls("generate_image"), answer("Done."));
    host.held.add("call_1");
    void chat().send("make a title card");
    await until(() => host.ids.length === 1);
    await chat().stop();
    await chat().send("never mind");
    await settle();
    expect(paidToolCredits(chat().turns, [], PAID_TOOLS)).toBeNull();
    await reopen();
    expect(paidToolCredits(chat().turns, [], PAID_TOOLS)).toBeNull();
  });
});

describe("a card still up after the person answered the other", () => {
  afterEach(() => resetLiveWait());

  it("says it waits for their OK, never that it is working, and runs both calls once both are answered", async () => {
    // Two paid looks in one round: each asks first, so two cards come up.
    script.push(calls("video_ask", "video_find_moment"), answer("Found it."));
    await chat().send("look at the beach clip and find the wave");
    await settle();
    expect(chat().pending?.map((p) => p.call_id)).toEqual(["call_1", "call_2"]);
    expect(statuses()).toEqual(["awaiting"]);
    const asked = useLiveWait.getState().approvalSince;
    expect(asked).not.toBeNull();

    await chat().approve("call_1");
    await settle();
    // Nothing runs until the other card is answered too: the reply still waits for the person, and the line under it
    // says so, since the cards came up (it said "working…", with a spinner, while nothing ran).
    expect(host.ran).toEqual([]);
    expect(chat().streaming).toBe(false);
    expect(chat().pending?.map((p) => p.call_id)).toEqual(["call_2"]);
    expect(statuses()).toEqual(["awaiting"]);
    const line = render(createElement(StatusLine));
    expect(line.getByTestId("status-line").textContent).toContain("Waiting for your OK…");
    expect(line.container.querySelector(".animate-spin")).toBeNull();
    expect(useLiveWait.getState().approvalSince).toBe(asked);
    line.unmount();

    await chat().approve("call_2");
    await settle();
    expect([...host.ids].sort()).toEqual(["call_1", "call_2"]);
    expect(statuses()).toEqual(["done"]);
    expect(chat().streaming).toBe(false);
  });
});

describe("what the reply said before the card a new message replaced", () => {
  const SAID = "Your opening is clear. The title is readable for two seconds.";
  /** The words of a reply as the chat shows them. */
  const words = (i: number) => {
    const turn = chat().turns[i];
    const live = turn.status === "streaming" || turn.status === "awaiting";
    return buildRows(shownParts(turn, chat().setAside ?? null), { trackLabel: (id) => id }, live)
      .flatMap((row) => (row.kind === "part" && row.part.kind === "text" ? [row.part] : []))
      .map((part) => part.text);
  };

  it.each<[string, string[]]>([
    ["the whole sentence", ["Your opening is clear. ", "The title is readable for two seconds."]],
    ["only its first words", ["Your opening is clear. ", "The title is"]],
  ])("keeps the sentence, once, when the stream had shown %s", async (_shown, deltas) => {
    const look = calls("video_ask");
    (look.pending_calls as Part[])[0].rationale = SAID;
    script.push({ ...look, deltas }, answer("Left as it is."));
    await chat().send("how is the opening?");
    await settle();
    expect(chat().pending?.map((p) => p.name)).toEqual(["video_ask"]);
    expect(words(0)).toEqual([deltas.join("")]);

    await chat().send("Leave it as it is.");
    await settle();
    expect(words(0)).toEqual([SAID]);
    // The model is shown the sentence once, before the call it led to.
    const parts = requests[1].transcript.requests[0].response ?? [];
    const prose = parts.flatMap((p) =>
      p.kind === "text" ? [p.text] : p.kind === "tool_call" && p.rationale ? [p.rationale] : [],
    );
    expect(prose).toEqual([SAID]);
    const said = parts.findIndex((p) => p.kind === "text" && p.text === SAID);
    expect(said).toBeGreaterThanOrEqual(0);
    expect(said).toBeLessThan(parts.findIndex((p) => p.kind === "tool_call"));

    await reopen();
    expect(words(0)).toEqual([SAID]);
  });
});

afterEach(() => {
  // The chat goes first, so a call let go here answers a turn nobody reads any more.
  disposeChatStore(PID);
  for (const callId of [...host.held, ...host.waiting.keys()]) release(callId);
  host.hold = null;
});
