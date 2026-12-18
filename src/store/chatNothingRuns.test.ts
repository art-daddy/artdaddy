// backlog#840, through the REAL store and loop: the chat says it is working only while something runs. Two ways it did
// not: a message sent while an approval card waited left the first reply "awaiting" for good (a spinner that never
// stopped, and the call the card asked about dropped without a word), and the pause after many steps ("continue to
// iterate?") left its reply "streaming" beside the Continue button. Only the network and the disk are faked.
//
// What is checked is what the person sees (each reply's state and words), what the next request carries and what a
// reopened chat reads, never how the app gets there: this file imports nothing the fix added, so it runs against the app
// before the fix, and fails there.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

const host = vi.hoisted(() => ({ ran: [] as string[], hold: null as Promise<void> | null }));
vi.mock("../tools/host", () => ({
  openToolHost: vi.fn((id: string) => ({
    projectId: id,
    ready: Promise.resolve(),
    // Without get_project_state the app's own read of the project is skipped: every run here is a call the model made.
    has: (name: string) => name !== "get_project_state",
    run: vi.fn(async (name: string) => {
      host.ran.push(name);
      if (host.hold) await host.hold;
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
import { CONTINUE_CAPS, PAID_TOOLS } from "../agent/loop";
import { paidToolCredits } from "../agent/toolCredits";
import { disposeChatStore, getChatStore, resetHistoryModeSupport } from "./chat";
import { useEditor } from "./editor";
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
  host.hold = null;
  resetHistoryModeSupport();
  (inferRoundStreaming as Any).mockImplementation(async (body: Body) => {
    requests.push(JSON.parse(JSON.stringify(body)));
    return script.shift() ?? answer("ok");
  });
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

afterEach(() => {
  host.hold = null;
});
