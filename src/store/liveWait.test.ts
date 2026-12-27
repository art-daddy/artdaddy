import { beforeEach, describe, expect, it } from "vitest";

import { resetLiveWait, trackSpeechWait, useLiveWait } from "./liveWait";

const live = () => useLiveWait.getState();

beforeEach(() => {
  resetLiveWait();
});

describe("the live record of what a turn is waiting on", () => {
  it("starts empty", () => {
    expect(live().round).toBeNull();
    expect(live().calls).toEqual([]);
    expect(live().approvalSince).toBeNull();
  });

  it("follows a model round from building the request to the end", () => {
    live().roundStarted(100);
    expect(live().round).toEqual({ phase: "preparing", startedAt: 100 });
    live().roundSent();
    expect(live().round).toEqual({ phase: "waiting", startedAt: 100 });
    live().roundWriting();
    expect(live().round).toEqual({ phase: "writing", startedAt: 100 });
    live().roundEnded();
    expect(live().round).toBeNull();
  });

  it("keeps the round's start when its phase changes, so the clock does not restart", () => {
    live().roundStarted(100);
    live().roundSent();
    live().roundWriting();
    live().roundWriting();
    expect(live().round?.startedAt).toBe(100);
  });

  it("does not move a round backwards or invent one", () => {
    live().roundSent();
    live().roundWriting();
    expect(live().round).toBeNull();
    live().roundStarted(1);
    live().roundWriting();
    live().roundSent(); // already past 'preparing': stays writing
    expect(live().round?.phase).toBe("writing");
  });

  it("lists the tool calls that are running, once each, in the order they began", () => {
    live().callStarted("a", "inspect_media", 1);
    live().callStarted("b", "video_ask", 2);
    live().callStarted("a", "inspect_media", 3); // the same call announced again
    expect(live().calls.map((c) => c.id)).toEqual(["b", "a"]);
    live().callEnded("b");
    expect(live().calls.map((c) => c.id)).toEqual(["a"]);
  });

  it("ignores the end of a call it never saw, without telling anyone something changed", () => {
    live().callStarted("a", "inspect_media", 1);
    const before = live().calls;
    live().callEnded("nobody");
    expect(live().calls).toBe(before);
  });

  it("is not fooled by a call id that an object would inherit", () => {
    live().callStarted("constructor", "inspect_media", 1);
    live().callStarted("__proto__", "video_ask", 2);
    expect(live().calls.map((c) => c.id)).toEqual(["constructor", "__proto__"]);
    live().callEnded("constructor");
    expect(live().calls.map((c) => c.id)).toEqual(["__proto__"]);
  });

  it("is waiting on the person from the question until something else starts", () => {
    live().approvalAsked(50);
    expect(live().approvalSince).toBe(50);
    live().callStarted("a", "add_clips", 60);
    expect(live().approvalSince).toBeNull();
    live().approvalAsked(70);
    live().roundStarted(80);
    expect(live().approvalSince).toBeNull();
  });

  it("when the turn pauses for the person, nothing is running but the question is still open", () => {
    live().roundStarted(1);
    live().callStarted("a", "add_clips", 2);
    live().approvalAsked(3);
    live().pausedForInput();
    expect(live().round).toBeNull();
    expect(live().calls).toEqual([]);
    expect(live().approvalSince).toBe(3);
  });

  it("clear leaves nothing behind", () => {
    live().roundStarted(1);
    live().callStarted("a", "add_clips", 2);
    live().approvalAsked(3);
    live().clear();
    expect(live().round).toBeNull();
    expect(live().calls).toEqual([]);
    expect(live().approvalSince).toBeNull();
  });

  it("gives each clear its own empty list, so one turn's calls can never leak into the next", () => {
    live().clear();
    const first = live().calls;
    live().callStarted("a", "add_clips", 1);
    live().clear();
    expect(live().calls).toEqual([]);
    expect(first).toEqual([]);
  });
});

describe("how far a running call says it is", () => {
  const frames = (done: number, total: number) => ({ done, total, unit: "frames" as const });
  const progressOf = (id: string) => live().calls.find((c) => c.id === id)?.progress;

  it("is kept on that call, and only that call, while it runs", () => {
    live().callStarted("a", "inspect_media", 1);
    live().callStarted("b", "inspect_timeline", 2);
    live().callProgress("a", frames(1, 4));
    live().callProgress("a", frames(3, 4));
    expect(progressOf("a")).toEqual(frames(3, 4));
    expect(progressOf("b")).toBeUndefined();
    expect(live().calls.map((c) => c.startedAt)).toEqual([1, 2]); // the clock does not restart
  });

  it("is never written for a call that is not running: ended, never seen, or of a turn that is over", () => {
    live().callStarted("a", "inspect_media", 1);
    live().callEnded("a");
    live().callProgress("a", frames(4, 4)); // a look that went on after its answer
    live().callProgress("outside", frames(1, 2)); // an outside agent's call has no row
    expect(live().calls).toEqual([]);
    live().callStarted("b", "inspect_media", 1);
    live().clear(); // Stop, or the turn was superseded
    live().callProgress("b", frames(1, 2));
    expect(live().calls).toEqual([]);
  });

  it("is gone with its call: the same id announced again starts with none", () => {
    live().callStarted("a", "inspect_media", 1);
    live().callProgress("a", frames(2, 4));
    live().callStarted("a", "inspect_media", 5);
    expect(progressOf("a")).toBeUndefined();
  });

  it("refuses a count that cannot be a count, and keeps the last good one", () => {
    live().callStarted("a", "inspect_media", 1);
    live().callProgress("a", frames(1, 4));
    for (const bad of [
      frames(5, 4),
      frames(-1, 4),
      frames(0, 0),
      frames(Number.NaN, 4),
      frames(1, Number.POSITIVE_INFINITY),
    ])
      live().callProgress("a", bad);
    expect(progressOf("a")).toEqual(frames(1, 4));
  });

  it("tells nobody anything changed when the count is the same", () => {
    live().callStarted("a", "inspect_media", 1);
    live().callProgress("a", frames(1, 4));
    const before = live().calls;
    live().callProgress("a", frames(1, 4));
    expect(live().calls).toBe(before);
  });
});

describe("the tools waiting for speech", () => {
  const tools = (): string[] => live().speechWaits.map((w) => w.tool);

  it("lists a wait from its start to its end, once each, and ignores an end it never saw", () => {
    live().speechWaitStarted(1, "add_captions");
    live().speechWaitStarted(1, "add_captions"); // the same wait announced again
    expect(tools()).toEqual(["add_captions"]);
    const before = live().speechWaits;
    live().speechWaitEnded(99);
    expect(live().speechWaits).toBe(before);
    live().speechWaitEnded(1);
    expect(tools()).toEqual([]);
  });

  it("holds the waits of one tool apart: two waits of one tool are two entries", () => {
    live().speechWaitStarted(1, "inspect_media");
    live().speechWaitStarted(2, "inspect_media");
    live().speechWaitEnded(1);
    expect(live().speechWaits).toEqual([{ id: 2, tool: "inspect_media" }]);
  });

  it("trackSpeechWait marks the tool until the wait is over, whatever the wait's result", async () => {
    let finish!: (v: string) => void;
    let fail!: (e: unknown) => void;
    const ok = trackSpeechWait("get_transcript", new Promise<string>((r) => (finish = r)));
    const bad = trackSpeechWait(
      "add_captions",
      new Promise<string>((_, reject) => (fail = reject)),
    );
    expect(tools().sort()).toEqual(["add_captions", "get_transcript"]);
    finish("words");
    await expect(ok).resolves.toBe("words"); // handed back as it came
    expect(tools()).toEqual(["add_captions"]);
    fail(new Error("boom"));
    await expect(bad).rejects.toThrow("boom"); // a failure still reaches the caller
    expect(tools()).toEqual([]);
  });

  it("a wait cleared with its turn cannot end a later one", async () => {
    let finishOld!: () => void;
    void trackSpeechWait("add_captions", new Promise<void>((r) => (finishOld = r)));
    live().clear();
    expect(tools()).toEqual([]);
    let finishNew!: () => void;
    void trackSpeechWait("inspect_media", new Promise<void>((r) => (finishNew = r)));
    finishOld();
    await Promise.resolve();
    expect(tools()).toEqual(["inspect_media"]);
    finishNew();
    await Promise.resolve();
    expect(tools()).toEqual([]);
  });

  it("clear forgets every wait, and the turn pausing for the person does not touch them", () => {
    live().speechWaitStarted(1, "add_captions");
    live().pausedForInput();
    expect(tools()).toEqual(["add_captions"]);
    live().clear();
    expect(tools()).toEqual([]);
  });
});

describe("a round whose request is waiting", () => {
  it("carries the note while the request waits, and not a trace of it after", () => {
    live().roundStarted(100);
    live().roundSent();
    live().roundNoted("reconnecting");
    expect(live().round).toEqual({ phase: "waiting", startedAt: 100, note: "reconnecting" });
    live().roundNoted("busy");
    expect(live().round?.note).toBe("busy");
    live().roundNoted(null);
    expect(live().round).toEqual({ phase: "waiting", startedAt: 100 });
    expect("note" in (live().round ?? {})).toBe(false);
  });

  it("is nothing without a round, and announces no change that is none", () => {
    live().roundNoted("busy");
    expect(live().round).toBeNull();
    live().roundStarted(1);
    live().roundNoted("busy");
    const noted = live().round;
    live().roundNoted("busy");
    expect(live().round).toBe(noted);
    live().roundNoted(null);
    const cleared = live().round;
    live().roundNoted(null);
    expect(live().round).toBe(cleared);
  });

  it("is gone once words arrive, when the round ends, and when another begins", () => {
    live().roundStarted(1);
    live().roundSent();
    live().roundNoted("reconnecting");
    live().roundWriting();
    expect(live().round).toEqual({ phase: "writing", startedAt: 1 });

    live().roundNoted("busy");
    live().roundEnded();
    expect(live().round).toBeNull();

    live().roundStarted(2);
    live().roundNoted("busy");
    live().roundStarted(3);
    expect(live().round).toEqual({ phase: "preparing", startedAt: 3 });
  });
});

// UJ-082: a model that is thinking and a server that has not answered look the same from the round's phase; the request tells them apart.
describe("the request of the live round", () => {
  const out = (round = 100, sentAt = 250) => {
    live().roundStarted(round);
    live().roundSent();
    live().requestSent(sentAt);
  };

  it("goes out on the streaming route and is answered once, and a late answer to a round that ended is nothing", () => {
    live().roundStarted(100);
    live().roundSent();
    expect(live().request, "a round on the non-streaming route never has one").toBeNull();
    live().requestSent(250);
    expect(live().request).toEqual({ sentAt: 250, answered: false });
    live().roundAnswered();
    expect(live().request).toEqual({ sentAt: 250, answered: true });
    const answered = live().request;
    live().roundAnswered();
    expect(live().request).toBe(answered); // announced no change

    live().roundEnded();
    live().roundAnswered();
    expect(live().request).toBeNull();
  });

  it("is sent once per round, so a repeat cannot move its time, and needs a round to belong to", () => {
    live().requestSent(5);
    expect(live().request).toBeNull();
    out(1, 10);
    live().requestSent(20);
    expect(live().request?.sentAt).toBe(10);
  });

  it("is gone when the round ends, when the turn pauses for the person, when another round begins, and on clear", () => {
    out();
    live().roundEnded();
    expect(live().request).toBeNull();
    out();
    live().pausedForInput();
    expect(live().request).toBeNull();
    out();
    live().roundStarted(3);
    expect(live().request).toBeNull();
    out();
    live().clear();
    expect(live().request).toBeNull();
  });

  it("does not disturb the round itself: its phase, start and note are what they were without it", () => {
    out();
    live().roundNoted("busy");
    live().roundAnswered();
    expect(live().round).toEqual({ phase: "waiting", startedAt: 100, note: "busy" });
  });
});

// Auto tries a failed round again by itself (art-daddy/backlog#899).
describe("Auto's retry of a failed round", () => {
  it("is held from the wait before the retry through the retry's own round, until the round answers", () => {
    live().retrying({ attempt: 1, of: 3, since: 100 });
    expect(live().retry).toEqual({ attempt: 1, of: 3, since: 100 });
    live().roundStarted(2_100);
    live().roundSent();
    live().roundWriting();
    live().roundEnded();
    expect(live().retry).toEqual({ attempt: 1, of: 3, since: 100 });
    live().retryEnded();
    expect(live().retry).toBeNull();
  });

  it("is a copy: changing what was passed in does not move the line", () => {
    const passed = { attempt: 2, of: 3, since: 100 };
    live().retrying(passed);
    passed.attempt = 3;
    expect(live().retry?.attempt).toBe(2);
  });

  it("is gone when the turn pauses for the person and on clear, and an end of none announces no change", () => {
    live().retrying({ attempt: 1, of: 3, since: 100 });
    live().pausedForInput();
    expect(live().retry).toBeNull();
    live().retrying({ attempt: 1, of: 3, since: 100 });
    live().clear();
    expect(live().retry).toBeNull();
    let changes = 0;
    const off = useLiveWait.subscribe(() => changes++);
    live().retryEnded();
    off();
    expect(changes).toBe(0);
  });
});
