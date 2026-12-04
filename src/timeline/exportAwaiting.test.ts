// The lane of a request asked over MCP that has to wait on the person's yes (exportAwaiting.ts): until the request
// starts waiting it is the call's (a cancel of the call stops it); from then on only a cancel of the export does, and the
// files have the ids they are admitted under. Pure, so every rule is a call and what the calls after it see.
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";

import {
  AWAITING_STATE,
  KEEP_ENDED,
  awaitingNote,
  awaitingReply,
  createAwaitingRegistry,
  endedCancelAnswer,
  laneRow,
  type Lane,
  type LaneFile,
} from "./exportAwaiting";

function registry(start = 1_000) {
  let n = 0;
  let clock = start;
  const changed = vi.fn();
  const r = createAwaitingRegistry({
    newId: () => `job-${++n}`,
    now: () => clock,
    changed,
  });
  return { r, changed, advance: (ms: number) => (clock += ms) };
}

const render = (filename: string) => ({ filename, operation: "render" as const });
const copy = (filename: string) => ({ filename, operation: "copy" as const });
const QUESTION = "This export will take a while";

/** Whether the promise has settled, after the microtasks queued now have run. */
async function settled(promise: Promise<unknown>): Promise<boolean> {
  let done = false;
  void promise.then(() => (done = true));
  await Promise.resolve();
  await Promise.resolve();
  return done;
}

describe("before the request asks the person, it belongs to the call", () => {
  it("a cancel of the call stops it, and nothing is listed or given an id", async () => {
    const { r } = registry();
    const call = new AbortController();
    const lane = r.open(call.signal);
    expect(lane.signal.aborted).toBe(false);
    call.abort();
    expect(lane.signal.aborted).toBe(true);
    expect(await settled(lane.waiting)).toBe(false);
    expect(r.idOf(lane, 0)).toBeUndefined();
    expect(r.filesOf(lane)).toEqual([]);
    expect(r.views()).toEqual([]);
    expect(r.isWaiting(null)).toBe(false);
  });

  it("a call already cancelled gives a request that is stopped from the start", () => {
    const { r } = registry();
    const call = new AbortController();
    call.abort();
    expect(r.open(call.signal).signal.aborted).toBe(true);
  });

  it("a request already stopped asks nobody: its caller is not answered, so the call gets its own answer", async () => {
    const { r, changed } = registry();
    const call = new AbortController();
    const lane = r.open(call.signal);
    call.abort();
    r.ask(lane, [render("a.mp4")], QUESTION);
    expect(await settled(lane.waiting)).toBe(false);
    expect(r.idOf(lane, 0)).toBeUndefined();
    expect(r.views()).toEqual([]);
    expect(changed).not.toHaveBeenCalled();
  });

  it("a request that asks nobody is forgotten at its end, with nothing listed", () => {
    const { r, changed } = registry();
    const lane = r.open(new AbortController().signal);
    expect(r.end(lane, null)).toEqual([]);
    expect(r.end(lane, "declined")).toEqual([]);
    expect(r.views()).toEqual([]);
    expect(r.laneOf([lane.signal])).toBeUndefined();
    expect(changed, "a reader was told of a change nobody can see").not.toHaveBeenCalled();
  });

  it("a request made with no call to follow is stopped by nothing outside, and asks and ends as any other", async () => {
    const { r } = registry();
    const lane = r.open(undefined);
    r.ask(lane, [render("a.mp4")], QUESTION);
    expect(await settled(lane.waiting)).toBe(true);
    expect(lane.signal.aborted).toBe(false);
    expect(r.end(lane, "declined").map((f) => f.state)).toEqual(["declined"]);
  });
});

describe("once it asks the person, the caller is answered and the call no longer reaches it", () => {
  it("each file gets its id, the caller is answered, and a cancel of the call changes nothing", async () => {
    const { r, changed } = registry(5_000);
    const call = new AbortController();
    const lane = r.open(call.signal);
    r.ask(lane, [render("01 a.mp4"), copy("02 b.mov")], QUESTION);
    expect(await settled(lane.waiting)).toBe(true);
    expect(changed).toHaveBeenCalled();
    expect([r.idOf(lane, 0), r.idOf(lane, 1), r.idOf(lane, 2)]).toEqual([
      "job-1",
      "job-2",
      undefined,
    ]);
    expect(r.filesOf(lane)).toEqual([
      {
        id: "job-1",
        filename: "01 a.mp4",
        operation: "render",
        state: AWAITING_STATE,
        question: QUESTION,
        since: 5_000,
        cancelling: false,
        together: 2,
      },
      expect.objectContaining({
        id: "job-2",
        filename: "02 b.mov",
        operation: "copy",
        together: 2,
      }),
    ]);
    call.abort();
    expect(lane.signal.aborted, "the end of the call stopped the request").toBe(false);
    expect(r.isWaiting("job-1")).toBe(true);
    expect(r.isWaiting(null)).toBe(true);
  });

  it("asking again keeps the ids and the time it started waiting, and brings the question and the names up to date", () => {
    const { r, advance } = registry();
    const lane = r.open(new AbortController().signal);
    r.ask(lane, [render("reel.mp4")], "Not enough free memory");
    advance(4_000);
    // The person chose another folder: the request starts again there, under a new name, and is asked about its room.
    r.ask(lane, [render("reel 2.mp4")], "Not enough space for the exported file");
    expect(r.view("job-1")).toMatchObject({
      filename: "reel 2.mp4",
      question: "Not enough space for the exported file",
      since: 1_000,
    });
    expect(r.idOf(lane, 0)).toBe("job-1");
  });

  it("the lane is found from the signal every file of its request carries, and only then", () => {
    const { r } = registry();
    const lane = r.open(new AbortController().signal);
    const other = r.open(new AbortController().signal);
    expect(r.laneOf([lane.signal, lane.signal])).toBe(lane);
    expect(r.laneOf([lane.signal, other.signal])).toBeUndefined();
    expect(r.laneOf([lane.signal, undefined])).toBeUndefined();
    expect(r.laneOf([undefined])).toBeUndefined();
    expect(r.laneOf([new AbortController().signal])).toBeUndefined();
    expect(r.laneOf([])).toBeUndefined();
  });

  it("a handle from another registry, or one made by hand, is nothing to this one", () => {
    const { r } = registry();
    const real = r.open(new AbortController().signal);
    const elsewhere = registry().r.open(new AbortController().signal);
    const forged: Lane = {
      signal: new AbortController().signal,
      waiting: Promise.resolve(),
      openedAt: 0,
    };
    // Even one that carries a real lane's signal: only the handle `open` gave is that lane.
    const copied: Lane = { signal: real.signal, waiting: real.waiting, openedAt: real.openedAt };
    for (const lane of [elsewhere, forged, copied]) {
      r.ask(lane, [render("x.mp4")], QUESTION);
      r.admitted(lane, 0);
      expect(r.idOf(lane, 0)).toBeUndefined();
      expect(r.filesOf(lane)).toEqual([]);
      expect(r.end(lane, "failed")).toEqual([]);
    }
    expect(r.views()).toEqual([]);
    expect(r.laneOf([real.signal])).toBe(real);
  });
});

describe("a cancel of the export while it waits", () => {
  it("stops the whole request, says it is cancelling, and is refused for anything not waiting", () => {
    const { r } = registry();
    const lane = r.open(new AbortController().signal);
    r.ask(lane, [render("a.mp4"), render("b.mp4")], QUESTION);
    expect(r.cancel("nope")).toBe(false);
    expect(r.cancel("job-2")).toBe(true);
    expect(lane.signal.aborted).toBe(true);
    expect(r.view("job-1")).toMatchObject({ state: AWAITING_STATE, cancelling: true });
    // Until the request ends it is still waiting (a native box that cannot be closed from code is answered first).
    expect(r.isWaiting("job-1")).toBe(true);
    r.end(lane, "cancelled", "export cancelled before submission");
    expect(r.view("job-1")).toMatchObject({ state: "cancelled", cancelling: false });
    expect(r.cancel("job-1")).toBe(false);
  });

  it("is refused for a file already admitted: its job is the queue's to cancel", () => {
    const { r } = registry();
    const lane = r.open(new AbortController().signal);
    r.ask(lane, [render("a.mp4"), render("b.mp4")], QUESTION);
    r.admitted(lane, 0);
    expect(r.cancel("job-1")).toBe(false);
    expect(lane.signal.aborted).toBe(false);
  });
});

describe("admission and the end of the request", () => {
  it("an admitted file leaves the list, which the queue's own record now answers for", () => {
    const { r } = registry();
    const lane = r.open(new AbortController().signal);
    r.ask(lane, [render("a.mp4"), render("b.mp4")], QUESTION);
    r.admitted(lane, 0);
    r.admitted(lane, 0);
    r.admitted(lane, 7);
    expect(r.view("job-1")).toBeUndefined();
    expect(r.isWaiting("job-1")).toBe(false);
    expect(r.views().map((v) => v.id)).toEqual(["job-2"]);
  });

  it("at its end every file not admitted ends as the request did, with its error, and nothing waits any more", () => {
    const { r } = registry();
    const lane = r.open(new AbortController().signal);
    r.ask(lane, [render("a.mp4"), render("b.mp4"), copy("c.mov")], QUESTION);
    r.admitted(lane, 0);
    const ended = r.end(lane, "failed", "export destination is already reserved");
    expect(ended.map((f) => [f.id, f.state, f.error])).toEqual([
      ["job-2", "failed", "export destination is already reserved"],
      ["job-3", "failed", "export destination is already reserved"],
    ]);
    expect(r.isWaiting(null)).toBe(false);
    expect(r.idOf(lane, 1)).toBeUndefined();
    expect(r.laneOf([lane.signal])).toBeUndefined();
    expect(r.views().map((v) => v.state)).toEqual(["failed", "failed"]);
    // Each file is found by its own id.
    expect(r.view("job-3")).toMatchObject({ filename: "c.mov", operation: "copy" });
    // Ended once: a second end changes nothing.
    expect(r.end(lane, "declined")).toEqual([]);
    expect(r.view("job-2")?.state).toBe("failed");
  });

  it("lists every file in the order its request started waiting, whether it still waits or has ended", () => {
    const { r, advance } = registry();
    const first = r.open(new AbortController().signal);
    r.ask(first, [render("first.mp4")], QUESTION);
    advance(1_000);
    const second = r.open(new AbortController().signal);
    r.ask(second, [render("second.mp4")], QUESTION);
    r.end(second, "declined");
    advance(1_000);
    const third = r.open(new AbortController().signal);
    r.ask(third, [render("third.mp4")], QUESTION);
    expect(r.views().map((v) => [v.filename, v.state])).toEqual([
      ["first.mp4", AWAITING_STATE],
      ["second.mp4", "declined"],
      ["third.mp4", AWAITING_STATE],
    ]);
  });

  it("an end with no outcome (the request was admitted whole) leaves nothing behind", () => {
    const { r } = registry();
    const lane = r.open(new AbortController().signal);
    r.ask(lane, [render("a.mp4")], QUESTION);
    r.admitted(lane, 0);
    expect(r.end(lane, null)).toEqual([]);
    expect(r.views()).toEqual([]);
  });

  it("keeps the last KEEP_ENDED files of ended requests, newest last, and forgets the oldest", () => {
    const { r, advance } = registry();
    for (let i = 0; i < KEEP_ENDED + 5; i++) {
      advance(1);
      const lane = r.open(new AbortController().signal);
      r.ask(lane, [render(`${i}.mp4`)], QUESTION);
      r.end(lane, "declined");
    }
    const views = r.views();
    expect(views).toHaveLength(KEEP_ENDED);
    expect(views[0].filename).toBe("5.mp4");
    expect(views.at(-1)!.filename).toBe(`${KEEP_ENDED + 4}.mp4`);
    expect(r.view("job-1")).toBeUndefined();
    expect(r.view(`job-${KEEP_ENDED + 5}`)?.state).toBe("declined");
  });

  it("forgets everything on reset, and the old lanes are nothing to it", () => {
    const { r } = registry();
    const call = new AbortController();
    const lane = r.open(call.signal);
    r.ask(lane, [render("a.mp4")], QUESTION);
    r.reset();
    expect(r.views()).toEqual([]);
    expect(r.laneOf([lane.signal])).toBeUndefined();
    expect(r.cancel("job-1")).toBe(false);
  });
});

// ── the rules over any order of what can happen ─────────────────────────────────────────────────────────────────────

type Op =
  | { kind: "open" }
  | { kind: "ask"; lane: number; files: number }
  | { kind: "abortCall"; lane: number }
  | { kind: "cancel"; lane: number; file: number }
  | { kind: "admit"; lane: number; file: number }
  | { kind: "end"; lane: number; outcome: "declined" | "cancelled" | "failed" | null };

const op: fc.Arbitrary<Op> = fc.oneof(
  fc.constant({ kind: "open" as const }),
  fc.record({
    kind: fc.constant("ask" as const),
    lane: fc.nat(4),
    files: fc.integer({ min: 1, max: 3 }),
  }),
  fc.record({ kind: fc.constant("abortCall" as const), lane: fc.nat(4) }),
  fc.record({ kind: fc.constant("cancel" as const), lane: fc.nat(4), file: fc.nat(3) }),
  fc.record({ kind: fc.constant("admit" as const), lane: fc.nat(4), file: fc.nat(3) }),
  fc.record({
    kind: fc.constant("end" as const),
    lane: fc.nat(4),
    outcome: fc.constantFrom("declined" as const, "cancelled" as const, "failed" as const, null),
  }),
);

interface Model {
  lane: Lane;
  call: AbortController;
  answered: boolean;
  over: boolean;
  /** The call was aborted while the request still followed it. */
  callStopped: boolean;
  cancelled: boolean;
  ids: string[];
  admitted: Set<number>;
}

describe("whatever happens, in whatever order", () => {
  it("the call reaches the request only until it waits, a file is listed once, and nothing waits after its end", () => {
    fc.assert(
      fc.property(fc.array(op, { maxLength: 40 }), (ops) => {
        const { r } = registry();
        const lanes: Model[] = [];
        const at = (i: number) => (lanes.length ? lanes[i % lanes.length] : undefined);
        for (const o of ops) {
          if (o.kind === "open") {
            const call = new AbortController();
            lanes.push({
              lane: r.open(call.signal),
              call,
              answered: false,
              over: false,
              callStopped: false,
              cancelled: false,
              ids: [],
              admitted: new Set(),
            });
            continue;
          }
          const m = at(o.lane);
          if (!m) continue;
          switch (o.kind) {
            case "ask": {
              r.ask(
                m.lane,
                Array.from({ length: o.files }, (_, i) => render(`${i}.mp4`)),
                QUESTION,
              );
              if (!m.over && (m.answered || !m.lane.signal.aborted)) {
                m.answered = true;
                m.ids = r.filesOf(m.lane).map((f) => f.id);
              }
              break;
            }
            case "abortCall":
              if (!m.answered && !m.over) m.callStopped = true;
              m.call.abort();
              break;
            case "cancel": {
              const id = m.ids[o.file];
              const expected = id !== undefined && m.answered && !m.over && !m.admitted.has(o.file);
              expect(r.cancel(id ?? "nothing")).toBe(expected);
              if (expected) m.cancelled = true;
              break;
            }
            case "admit":
              r.admitted(m.lane, o.file);
              if (m.answered && !m.over && o.file < m.ids.length) m.admitted.add(o.file);
              break;
            case "end": {
              const ended = r.end(m.lane, o.outcome);
              const expected =
                m.answered && !m.over ? m.ids.filter((_, i) => !m.admitted.has(i)) : [];
              expect(ended.map((f) => f.id)).toEqual(expected);
              for (const f of ended) expect(f.state).toBe(o.outcome ?? "failed");
              m.over = true;
              break;
            }
          }
        }
        const views = r.views();
        const listed = views.map((v) => v.id);
        expect(new Set(listed).size, "a file is listed twice").toBe(listed.length);
        const all = lanes.flatMap((m) => m.ids);
        expect(new Set(all).size, "two files share an id").toBe(all.length);
        for (const m of lanes) {
          // The call stops the request only while the request follows it; a cancel of the export always does.
          expect(m.lane.signal.aborted).toBe(m.callStopped || m.cancelled);
          m.ids.forEach((id, i) => {
            const waiting = m.answered && !m.over && !m.admitted.has(i);
            expect(r.isWaiting(id)).toBe(waiting);
            expect(r.view(id)?.state === AWAITING_STATE).toBe(waiting);
            if (m.admitted.has(i)) expect(r.view(id)).toBeUndefined();
          });
          expect(r.laneOf([m.lane.signal]) === m.lane).toBe(!m.over);
        }
        expect(r.isWaiting(null)).toBe(views.some((v) => v.state === AWAITING_STATE));
      }),
      { numRuns: 300 },
    );
  });
});

// ── what the assistant is told ──────────────────────────────────────────────────────────────────────────────────────

describe("the words the assistant is told", () => {
  it("open with the words the owner agreed, name the question, and say how to follow it without starting it again", () => {
    // Word for word: an agent acts on these, and the eval stand-ins answer with them (src/eval/jobs.ts).
    expect(awaitingNote(QUESTION, 1)).toBe(
      "Waiting for your confirmation in the ArtDaddy window. " +
        `Before this export starts, ArtDaddy asks the user a question in its window ("${QUESTION}"): tell them to answer it there. ` +
        "Nothing is rendered until they answer, and the question stays open until they do. " +
        "Do not call export again for it. " +
        "Follow it with manage_exports: action 'list' with this job_id and wait_seconds (up to 60) shows 'awaiting_confirmation' until they answer, then the export's progress like any other, or 'declined' if they choose Cancel. " +
        "To withdraw it, call manage_exports action 'cancel' with this job_id.",
    );
    expect(awaitingNote(QUESTION, 3)).toBe(
      "Waiting for your confirmation in the ArtDaddy window. " +
        `Before these exports start, ArtDaddy asks the user a question in its window ("${QUESTION}"): tell them to answer it there. ` +
        "Nothing is rendered until they answer, and the question stays open until they do. " +
        "Do not call export again for them. " +
        "Follow them with manage_exports: action 'list' with a job_id and wait_seconds (up to 60) shows 'awaiting_confirmation' until they answer, then the export's progress like any other, or 'declined' if they choose Cancel. " +
        "To withdraw them (all together), call manage_exports action 'cancel' with any one of these job_ids.",
    );
  });

  it("the reply carries the ids the files are admitted under, in the shape the call's answer has", () => {
    const files = [
      { id: "j1", filename: "01 a.mp4" },
      { id: "j2", filename: "02 b.mp4" },
    ];
    expect(awaitingReply(files.slice(0, 1), QUESTION, false)).toEqual({
      ok: true,
      status: AWAITING_STATE,
      job_id: "j1",
      saved_to: "01 a.mp4",
      question: QUESTION,
      note: awaitingNote(QUESTION, 1),
    });
    expect(awaitingReply(files, QUESTION, true)).toEqual({
      ok: true,
      status: AWAITING_STATE,
      exports: [
        { job_id: "j1", saved_to: "01 a.mp4" },
        { job_id: "j2", saved_to: "02 b.mp4" },
      ],
      question: QUESTION,
      note: awaitingNote(QUESTION, 2),
    });
    // No file named (nothing to wait on): an answer that says so, never a crash.
    expect(awaitingReply([], QUESTION, false)).toMatchObject({ job_id: "", saved_to: "" });
  });

  it("a cancel of one that ended without starting says how it ended, and that there is nothing to stop", () => {
    expect(endedCancelAnswer("declined")).toEqual({
      ok: true,
      cancelled: false,
      state: "declined",
      note: "the user chose Cancel on ArtDaddy's question, so it never started; nothing to cancel",
    });
    expect(endedCancelAnswer("cancelled")).toMatchObject({
      cancelled: false,
      state: "cancelled",
      note: "that export was already cancelled",
    });
    expect(endedCancelAnswer("failed")).toMatchObject({
      cancelled: false,
      state: "failed",
      note: "that export never started; nothing to cancel",
    });
  });

  it("a row says what the person is asked while it waits, and how it ended after", () => {
    const base: LaneFile = {
      id: "j1",
      filename: "a.mp4",
      operation: "render",
      state: AWAITING_STATE,
      question: QUESTION,
      since: 10_000,
      cancelling: false,
    };
    expect(laneRow(base, 72_400)).toEqual({
      job_id: "j1",
      filename: "a.mp4",
      state: AWAITING_STATE,
      elapsed_s: 62,
      question: QUESTION,
      note: expect.stringContaining(`("${QUESTION}")`),
    });
    expect(laneRow({ ...base, cancelling: true }, 0)).toMatchObject({
      cancelling: true,
      elapsed_s: 0,
    });
    expect(laneRow({ ...base, together: 2 }, 0).note).toMatch(
      /These 2 files wait on that one question: a cancel of any one of them withdraws all 2/,
    );
    expect(laneRow(base, 0).note).not.toMatch(/withdraws all/);
    expect(laneRow({ ...base, state: "declined" }, 0)).toEqual({
      job_id: "j1",
      filename: "a.mp4",
      state: "declined",
      note: expect.stringMatching(/chose Cancel.*Do not export again unless they ask/),
    });
    expect(laneRow({ ...base, state: "cancelled" }, 0)).toEqual({
      job_id: "j1",
      filename: "a.mp4",
      state: "cancelled",
      note: expect.stringMatching(/nothing was exported/),
    });
    expect(
      laneRow({ ...base, state: "failed", error: "boom" }, 0, {
        failure_code: "unknown",
        failure: "It failed.",
      }),
    ).toEqual({
      job_id: "j1",
      filename: "a.mp4",
      state: "failed",
      error: "boom",
      failure_code: "unknown",
      failure: "It failed.",
    });
  });
});
