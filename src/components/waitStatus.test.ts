import fc from "fast-check";
import { describe, expect, it } from "vitest";

import { toolNames } from "../contract/views";
import type { LiveCall, LiveRound } from "../store/liveWait";
import { PHRASED_TOOLS, runningPhrase, summarizeCall } from "./toolSummary";
import {
  CLOCK_MAX_S,
  clockText,
  rowClock,
  SHOW_ELAPSED_AFTER_S,
  SLOW_AFTER_S,
  waitStatus,
} from "./waitStatus";

const T0 = 1_000_000;
const at = (s: number): number => T0 + s * 1000;
const call = (name: string, startedAtS = 0, id = `${name}-${startedAtS}`): LiveCall => ({
  id,
  name,
  startedAt: at(startedAtS),
});
const round = (phase: LiveRound["phase"], startedAtS = 0): LiveRound => ({
  phase,
  startedAt: at(startedAtS),
});
const status = (over: Partial<Parameters<typeof waitStatus>[0]>, nowS: number) =>
  waitStatus({ round: null, calls: [], approvalSince: null, now: at(nowS), ...over });

describe("what the turn is waiting on", () => {
  it("says nothing when nothing is known to be running", () => {
    expect(status({}, 5)).toBeNull();
  });

  it("names the model's own phases", () => {
    expect(status({ round: round("preparing") }, 1)?.label).toBe("Getting ready");
    expect(status({ round: round("waiting") }, 1)?.label).toBe("Thinking");
    expect(status({ round: round("writing") }, 1)?.label).toBe("Writing");
    expect(status({ round: round("waiting") }, 1)?.kind).toBe("model");
  });

  it("names a running tool in the words the chat already uses for it, not by its identifier", () => {
    const s = status({ calls: [call("add_captions")] }, 1);
    expect(s?.kind).toBe("tool");
    expect(s?.label).toBe("Captioning the audio");
    expect(status({ calls: [call("video_find_moment")] }, 1)?.label).toBe("Searching a video");
  });

  it("puts the person's own answer first, then a running tool, then the model", () => {
    const both = { round: round("waiting"), calls: [call("inspect_media")] };
    expect(status({ ...both, approvalSince: at(0) }, 1)?.kind).toBe("approval");
    expect(status(both, 1)?.kind).toBe("tool");
    expect(status({ round: round("waiting") }, 1)?.kind).toBe("model");
  });

  it("says how many more are running beside the one it names, and names the one running longest", () => {
    const s = status(
      { calls: [call("inspect_media", 5), call("video_ask", 2), call("inspect_color", 9)] },
      20,
    );
    expect(s?.label).toBe(`${runningPhrase("video_ask")} (+2 more)`);
    expect(s?.elapsedS).toBe(18);
  });

  it("shows no clock for a short wait and a clock from three seconds", () => {
    expect(status({ round: round("waiting") }, SHOW_ELAPSED_AFTER_S - 1)?.showElapsed).toBe(false);
    expect(status({ round: round("waiting") }, SHOW_ELAPSED_AFTER_S)?.showElapsed).toBe(true);
  });

  it("says it is still going, and that Stop is there, from half a minute, and says where the wait is", () => {
    const tool = { calls: [call("video_ask")] };
    expect(status(tool, SLOW_AFTER_S - 1)?.hint).toBeNull();
    const slowTool = status(tool, SLOW_AFTER_S);
    expect(slowTool?.slow).toBe(true);
    expect(slowTool?.hint).toMatch(/Still working/);
    expect(slowTool?.hint).toMatch(/Stop/);
    const slowModel = status({ round: round("waiting") }, SLOW_AFTER_S);
    expect(slowModel?.hint).toMatch(/AI is taking longer/);
    expect(slowModel?.hint).toMatch(/Stop/);
  });

  it("never tells a person who is being asked something that it is still working", () => {
    const s = status({ approvalSince: at(0) }, 3600);
    expect(s?.label).toBe("Waiting for your OK");
    expect(s?.showElapsed).toBe(true);
    expect(s?.slow).toBe(false);
    expect(s?.hint).toBeNull();
  });
});

// A tool that is waiting for the transcript is not captioning or looking at anything yet: the line
// says what is being waited on. The wording is the owner's (2026-11-02).
describe("a tool that is waiting for speech", () => {
  const SPEECH_TOOLS = ["add_captions", "inspect_media", "get_transcript"];
  const waiting = (tool = "add_captions") => ({ calls: [call(tool)], speechTools: [tool] });

  it("says it is transcribing the audio, whatever the tool is usually called", () => {
    for (const tool of SPEECH_TOOLS)
      expect(status(waiting(tool), 1)?.label, tool).toBe("Transcribing the audio");
    // The same call, not waiting for speech any more, goes back to its own words.
    expect(status({ calls: [call("add_captions")], speechTools: [] }, 1)?.label).toBe(
      "Captioning the audio",
    );
  });

  it("does not put the words on a tool that is not the one waiting", () => {
    const other = status({ calls: [call("video_ask")], speechTools: ["add_captions"] }, 1);
    expect(other?.label).toBe(runningPhrase("video_ask"));
    const plain = status({ calls: [call("video_ask")], downloadingModel: true }, 1);
    expect(plain?.label).toBe(runningPhrase("video_ask"));
  });

  it("says the speech model is downloading, and explains it from the first second", () => {
    const s = status({ ...waiting(), downloadingModel: true }, 1);
    expect(s?.label).toBe("Downloading the speech model (one time)");
    expect(s?.hint).toMatch(/This only happens when you start the app for the first time/);
    expect(s?.hint).toMatch(/Stop/);
  });

  // A second model file (another one is already on this PC) is not the first start's one-time download.
  it("calls a second model file another speech model, with no claim about the first start, and explains it from the first second", () => {
    const s = status({ ...waiting(), downloadingModel: true, downloadingAnother: true }, 1);
    expect(s?.label).toBe("Downloading another speech model");
    expect(s?.hint).toMatch(/This only happens once/);
    expect(s?.hint).toMatch(/Stop/);
    expect(`${s?.label} ${s?.hint}`).not.toMatch(/first time|one time/i);
    // Said alone, without a download under way, or by a tool that is not waiting for speech, it changes nothing.
    expect(status({ ...waiting(), downloadingAnother: true }, 1)?.label).toBe(
      "Transcribing the audio",
    );
    expect(
      status({ calls: [call("video_ask")], downloadingModel: true, downloadingAnother: true }, 1)
        ?.label,
    ).toBe(runningPhrase("video_ask"));
  });

  it("keeps the usual slow hint for a plain transcription: none before half a minute, one after", () => {
    expect(status(waiting(), SLOW_AFTER_S - 1)?.hint).toBeNull();
    expect(status(waiting(), SLOW_AFTER_S)?.hint).toMatch(/Still working/);
  });

  it("still counts the other calls running beside it", () => {
    const s = status(
      { calls: [call("add_captions", 0), call("inspect_color", 2)], speechTools: ["add_captions"] },
      5,
    );
    expect(s?.label).toBe("Transcribing the audio (+1 more)");
  });

  it("changes only the words: the kind and the clock are the same as without it", () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 7200 }), fc.boolean(), (nowS, downloading) => {
        const plain = status({ calls: [call("add_captions")] }, nowS);
        const speech = status({ ...waiting(), downloadingModel: downloading }, nowS);
        expect({ ...speech, label: "", hint: null }).toEqual({ ...plain, label: "", hint: null });
      }),
    );
  });
});

// While the request itself is waiting (the connection is being re-made, or the server is finishing
// the person's last request) the line says that, not "Thinking".
describe("a round whose request is waiting", () => {
  const noted = (
    note: "reconnecting" | "busy",
    phase: LiveRound["phase"] = "waiting",
  ): LiveRound => ({
    ...round(phase),
    note,
  });

  it("says it is reconnecting, or waiting for the last request, instead of thinking", () => {
    expect(status({ round: noted("reconnecting") }, 1)).toMatchObject({
      kind: "model",
      label: "Reconnecting",
    });
    expect(status({ round: noted("busy") }, 1)).toMatchObject({
      kind: "model",
      label: "Waiting for your last request",
    });
    expect(status({ round: round("waiting") }, 1)?.label).toBe("Thinking");
  });

  it("explains a wait for the last request at once, and a reconnect only when it drags on", () => {
    const busyHint = status({ round: noted("busy") }, 1)?.hint;
    expect(busyHint).toMatch(/last request is still finishing/);
    expect(busyHint).toMatch(/Stop/);
    expect(status({ round: noted("reconnecting") }, SLOW_AFTER_S - 1)?.hint).toBeNull();
    const slow = status({ round: noted("reconnecting") }, SLOW_AFTER_S)?.hint;
    expect(slow).toMatch(/trying to reach the server/);
    expect(slow).toMatch(/Stop/);
  });

  it("changes only the words: the kind and the clock are those of the same round without it", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 7200 }),
        fc.constantFrom("reconnecting", "busy"),
        fc.constantFrom("preparing", "waiting", "writing"),
        (nowS, note, phase) => {
          const plain = status({ round: round(phase) }, nowS);
          const said = status({ round: noted(note, phase) }, nowS);
          expect({ ...said, label: "", hint: null }).toEqual({ ...plain, label: "", hint: null });
        },
      ),
    );
  });

  it("is only the model's wait: the person's answer and a running tool still come first", () => {
    expect(status({ round: noted("busy"), approvalSince: at(0) }, 1)?.kind).toBe("approval");
    expect(status({ round: noted("busy"), calls: [call("video_ask")] }, 1)?.kind).toBe("tool");
  });
});

describe("a request the server has not begun to answer (UJ-082)", () => {
  const SENT_S = 2;
  const sent = { sentAt: at(SENT_S), answered: false };
  const quiet = (minutes: number): number => minutes * 60_000;
  const waitingOn = (over: Partial<Parameters<typeof waitStatus>[0]> = {}, nowS = SENT_S + 3) =>
    status({ round: round("waiting"), request: sent, serverQuietMs: quiet(6), ...over }, nowS);

  it("says the server is waking once the request is 3 s old, with the clock and the reason at once", () => {
    expect(waitingOn({}, SENT_S + 2.9)?.label).toBe("Thinking");
    const s = waitingOn({}, SENT_S + 3);
    expect(s).toMatchObject({ kind: "model", label: "Waking the server", showElapsed: true });
    expect(s?.hint).toMatch(/asleep after a pause/);
    expect(s?.hint).toMatch(/up to 30 seconds/);
    expect(s?.hint).toMatch(/Stop/);
  });

  it("is the model's wait again the moment the server's answer begins", () => {
    expect(waitingOn({ request: { ...sent, answered: true } })?.label).toBe("Thinking");
    expect(waitingOn({ round: round("writing") })?.label).toBe("Writing");
  });

  it("never says it of a server that answered recently, or of a run in which it has not answered yet", () => {
    for (const minutes of [0, 1, 4.9])
      expect(waitingOn({ serverQuietMs: quiet(minutes) })?.label).toBe("Thinking");
    expect(waitingOn({ serverQuietMs: quiet(5) })?.label).toBe("Waking the server");
    expect(waitingOn({ serverQuietMs: null })?.label).toBe("Thinking");
    expect(waitingOn({ serverQuietMs: undefined })?.label).toBe("Thinking");
  });

  it("leaves the request's own notes alone, and the person's answer and a running tool first", () => {
    expect(waitingOn({ round: { ...round("waiting"), note: "busy" } })?.label).toBe(
      "Waiting for your last request",
    );
    expect(waitingOn({ round: { ...round("waiting"), note: "reconnecting" } })?.label).toBe(
      "Reconnecting",
    );
    expect(waitingOn({ approvalSince: at(0) })?.kind).toBe("approval");
    expect(waitingOn({ calls: [call("video_ask")] })?.kind).toBe("tool");
  });

  it("changes only the words: the kind and the clock are those of the same round without it", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 7200 }),
        fc.constantFrom("preparing", "waiting", "writing"),
        fc.boolean(),
        fc.option(fc.integer({ min: 0, max: 20 * 60_000 }), { nil: null }),
        (nowS, phase, answered, quietMs) => {
          const plain = status({ round: round(phase) }, nowS);
          const said = status(
            {
              round: round(phase),
              request: { sentAt: at(SENT_S), answered },
              serverQuietMs: quietMs,
            },
            nowS,
          );
          expect({ ...said, label: "", hint: null, slow: false }).toEqual({
            ...plain,
            label: "",
            hint: null,
            slow: false,
          });
          // The rule that survives a rewrite: a server that answered, or was heard from lately, is never called asleep.
          if (answered || (quietMs ?? 0) < quiet(5) || phase !== "waiting")
            expect(said?.label).not.toBe("Waking the server");
        },
      ),
    );
  });
});

// Auto tries a failed round again by itself (art-daddy/backlog#899): the small grey line says so, from the wait before the
// retry until its answer begins to arrive.
describe("Auto trying a failed round again", () => {
  const retry = (attempt: number, sinceS = 0) => ({ attempt, of: 3, since: at(sinceS) });

  it("says which retry it is while it waits, with nothing else running", () => {
    expect(status({ retry: retry(1) }, 1)).toMatchObject({
      kind: "model",
      label: "Retrying (1 of 3)",
    });
    expect(status({ retry: retry(3) }, 1)?.label).toBe("Retrying (3 of 3)");
  });

  it("keeps saying it while the retry's round gets ready and waits, and stops once its answer is being written", () => {
    expect(status({ retry: retry(2), round: round("preparing", 5) }, 6)?.label).toBe(
      "Retrying (2 of 3)",
    );
    expect(status({ retry: retry(2), round: round("waiting", 5) }, 6)?.label).toBe(
      "Retrying (2 of 3)",
    );
    expect(status({ retry: retry(2), round: round("writing", 5) }, 6)?.label).toBe("Writing");
  });

  it("times the whole retry from the start of its wait, not from the round it sent", () => {
    const s = status({ retry: retry(1, 0), round: round("waiting", 2) }, 12);
    expect(s?.elapsedS).toBe(12);
    expect(s?.showElapsed).toBe(true);
  });

  it("says it is still going, and that Stop is there, when the retry drags on", () => {
    expect(status({ retry: retry(1) }, SLOW_AFTER_S - 1)?.hint).toBeNull();
    expect(status({ retry: retry(1) }, SLOW_AFTER_S)?.hint).toMatch(/Stop/);
  });

  it("leaves the request's own notes alone, and the person's answer and a running tool first", () => {
    const noted = (note: "reconnecting" | "busy"): LiveRound => ({ ...round("waiting"), note });
    expect(status({ retry: retry(1), round: noted("reconnecting") }, 1)?.label).toBe(
      "Reconnecting",
    );
    expect(status({ retry: retry(1), round: noted("busy") }, 1)?.label).toBe(
      "Waiting for your last request",
    );
    expect(status({ retry: retry(1), approvalSince: at(0) }, 1)?.kind).toBe("approval");
    expect(status({ retry: retry(1), calls: [call("video_ask")] }, 1)?.kind).toBe("tool");
  });

  it("says nothing of a retry once there is none", () => {
    expect(status({ retry: null }, 1)).toBeNull();
    expect(status({ retry: null, round: round("waiting") }, 1)?.label).toBe("Thinking");
  });
});

describe("a phrase for every tool the model can call (the registry walk)", () => {
  const tools = toolNames();

  it("gives every tool in the contract a status in its own words", () => {
    const wrong = tools.filter((t) => {
      const label = status({ calls: [call(t)] }, 1)?.label ?? "";
      return !PHRASED_TOOLS.has(t) || label !== runningPhrase(t) || /[_…]|\.\.\.$/.test(label);
    });
    expect(wrong).toEqual([]);
    expect(tools.length).toBeGreaterThan(40);
  });

  it("agrees with the chat's own row for the same tool while it runs", () => {
    for (const t of tools) {
      const row = summarizeCall(t, {}, undefined, { trackLabel: (id) => id }).text;
      expect(row.replace(/…$/, ""), t).toBe(runningPhrase(t));
    }
  });

  it("never lets a name an object inherits, or any odd name, break the line", () => {
    for (const name of [
      "constructor",
      "toString",
      "__proto__",
      "hasOwnProperty",
      "",
      " ",
      "a_b_c",
    ]) {
      const label = status({ calls: [call(name)] }, 1)?.label ?? "";
      expect(label.length, JSON.stringify(name)).toBeGreaterThan(0);
      expect(label).not.toMatch(/undefined|\[object|function/);
    }
  });
});

describe("whatever the live record holds, the line stays sane", () => {
  const time = fc.oneof(
    fc.integer({ min: 0, max: 4e9 }),
    fc.double({ noNaN: false }),
    fc.constantFrom(NaN, Infinity, -Infinity, 0, -1),
  );
  const names = fc.oneof(fc.constantFrom(...toolNames()), fc.string({ maxLength: 12 }));
  const liveCall = fc.record({ id: fc.string(), name: names, startedAt: time });
  const liveRound = fc.oneof(
    fc.constant(null),
    fc.record({ phase: fc.constantFrom("preparing", "waiting", "writing"), startedAt: time }),
  );

  it("always answers with a whole, non-negative elapsed time, a usable label and a finite start", () => {
    fc.assert(
      fc.property(
        liveRound,
        fc.array(liveCall, { maxLength: 5 }),
        fc.oneof(fc.constant(null), time),
        time,
        (r, calls, approvalSince, now) => {
          const s = waitStatus({ round: r as LiveRound | null, calls, approvalSince, now });
          const waiting = approvalSince !== null || calls.length > 0 || r !== null;
          expect(s === null).toBe(!waiting);
          if (!s) return;
          expect(Number.isInteger(s.elapsedS)).toBe(true);
          expect(s.elapsedS).toBeGreaterThanOrEqual(0);
          expect(s.elapsedS).toBeLessThanOrEqual(CLOCK_MAX_S);
          expect(Number.isFinite(s.since)).toBe(true);
          expect(s.label.trim().length).toBeGreaterThan(0);
          expect(s.showElapsed).toBe(s.elapsedS >= SHOW_ELAPSED_AFTER_S);
          expect(s.slow).toBe(s.kind !== "approval" && s.elapsedS >= SLOW_AFTER_S);
          expect(s.hint !== null).toBe(s.slow);
        },
      ),
    );
  });

  // Found by the property above on one run in many (the pre-push run, 2026-11-03): two finite times
  // at opposite extremes subtract to Infinity, which is not a whole number of seconds.
  it("stops the elapsed time where the clock stops, even when the two times overflow when subtracted", () => {
    const wait = (startedAt: number, now: number) =>
      waitStatus({
        round: null,
        calls: [{ id: "", name: "", startedAt }],
        approvalSince: null,
        now,
      });
    for (const [startedAt, now] of [
      [-3.293136510732288e293, Number.MAX_VALUE], // the found counterexample: the difference is Infinity
      [-Number.MAX_VALUE, Number.MAX_VALUE],
      [0, 1e300], // finite, but far past any clock
    ]) {
      const s = wait(startedAt, now);
      expect(s?.elapsedS, `${startedAt} -> ${now}`).toBe(CLOCK_MAX_S);
      expect(s?.slow).toBe(true);
    }
    // The other way round, a start in the future is no wait at all.
    expect(wait(Number.MAX_VALUE, -Number.MAX_VALUE)?.elapsedS).toBe(0);
  });

  it("measures from the call that has run longest, whatever order they arrive in", () => {
    fc.assert(
      fc.property(
        fc.array(fc.integer({ min: 0, max: 500 }), { minLength: 1, maxLength: 6 }),
        fc.integer({ min: 500, max: 1000 }),
        (starts, nowS) => {
          const calls = starts.map((s, i) => call("inspect_media", s, `c${i}`));
          const s = status({ calls }, nowS);
          expect(s?.elapsedS).toBe(nowS - Math.min(...starts));
        },
      ),
    );
  });
});

describe("clockText", () => {
  it("reads as a clock", () => {
    expect(clockText(0)).toBe("0:00");
    expect(clockText(7)).toBe("0:07");
    expect(clockText(63)).toBe("1:03");
    expect(clockText(725)).toBe("12:05");
    expect(clockText(3723)).toBe("1:02:03");
  });

  it("is always a clock and never goes backwards, for any number", () => {
    fc.assert(
      fc.property(fc.double({ noNaN: false }), (n) => {
        expect(clockText(n)).toMatch(/^\d+:\d{2}(:\d{2})?$/);
      }),
    );
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 359_999 }),
        fc.integer({ min: 0, max: 359_999 }),
        (a, b) => {
          const parse = (t: string): number =>
            t.split(":").reduce((acc, part) => acc * 60 + Number(part), 0);
          expect(Math.sign(parse(clockText(a)) - parse(clockText(b)))).toBe(Math.sign(a - b));
        },
      ),
    );
  });
});

describe("the row of a running call", () => {
  const frames = (done: number, total: number) => ({ done, total, unit: "frames" as const });
  const withProgress = (c: LiveCall, done: number, total: number): LiveCall => ({
    ...c,
    progress: frames(done, total),
  });

  it("says nothing for calls the live turn is not running: a row from history, a call that ended", () => {
    expect(rowClock(["a"], [], at(60))).toBeNull();
    expect(rowClock(["a"], [call("inspect_media", 0, "b")], at(60))).toBeNull();
    expect(rowClock([], [call("inspect_media", 0, "a")], at(60))).toBeNull();
  });

  it("shows no time for the first seconds, so a quick call does not flicker, then the time it has run", () => {
    const live = [call("inspect_media", 0, "a")];
    expect(rowClock(["a"], live, at(SHOW_ELAPSED_AFTER_S - 1))).toMatchObject({
      showElapsed: false,
    });
    expect(rowClock(["a"], live, at(SHOW_ELAPSED_AFTER_S))).toMatchObject({
      showElapsed: true,
      elapsedS: SHOW_ELAPSED_AFTER_S,
    });
    expect(rowClock(["a"], live, at(754))?.elapsedS).toBe(754);
  });

  it("times the row's own call that has run longest, never a call of another row", () => {
    const live = [
      call("inspect_timeline", 0, "other-row"),
      call("inspect_media", 40, "b"),
      call("inspect_media", 25, "a"),
    ];
    expect(rowClock(["a", "b"], live, at(100))?.elapsedS).toBe(75);
  });

  it("says how far the call is in its own words, but only with the time", () => {
    const live = [withProgress(call("inspect_media", 0, "a"), 2, 4)];
    expect(rowClock(["a"], live, at(1))?.progress).toBeNull();
    expect(rowClock(["a"], live, at(5))?.progress).toBe("2 of 4 frames");
  });

  it("says no count for a single frame, and none the call never gave", () => {
    expect(
      rowClock(["a"], [withProgress(call("inspect_media", 0, "a"), 0, 1)], at(9))?.progress,
    ).toBeNull();
    expect(rowClock(["a"], [call("inspect_media", 0, "a")], at(9))?.progress).toBeNull();
  });

  it("the count is the timed call's, not another running call's of the same row", () => {
    const live = [
      withProgress(call("inspect_media", 10, "late"), 3, 4),
      withProgress(call("inspect_media", 0, "early"), 1, 6),
    ];
    expect(rowClock(["late", "early"], live, at(20))).toMatchObject({
      elapsedS: 20,
      progress: "1 of 6 frames",
    });
  });

  it("is always a time between none and the clock's end, and a count only beside a shown time", () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            id: fc.constantFrom("a", "b", "c", "d"),
            startedAt: fc.double({ noNaN: false }),
            done: fc.integer({ min: -2, max: 20 }),
            total: fc.integer({ min: -2, max: 20 }),
          }),
          { maxLength: 6 },
        ),
        fc.subarray(["a", "b", "c", "d"]),
        fc.double({ noNaN: false }),
        (rows, ids, now) => {
          const live: LiveCall[] = rows.map((r) => ({
            id: r.id,
            name: "inspect_media",
            startedAt: r.startedAt,
            progress: frames(r.done, r.total),
          }));
          const clock = rowClock(ids, live, now);
          if (!live.some((c) => ids.includes(c.id))) {
            expect(clock).toBeNull();
            return;
          }
          expect(clock).not.toBeNull();
          expect(clock!.elapsedS).toBeGreaterThanOrEqual(0);
          expect(clock!.elapsedS).toBeLessThanOrEqual(CLOCK_MAX_S);
          expect(Number.isInteger(clock!.elapsedS)).toBe(true);
          if (clock!.progress !== null) {
            expect(clock!.showElapsed).toBe(true);
            const [done, total] = clock!.progress.match(/\d+/g)!.map(Number);
            expect(total).toBeGreaterThan(1);
            expect(done).toBeLessThanOrEqual(total);
            expect(done).toBeGreaterThanOrEqual(0);
          }
        },
      ),
    );
  });
});
