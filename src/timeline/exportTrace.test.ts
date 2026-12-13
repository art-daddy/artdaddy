import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { EXPORT_TRACE_EVENTS, EXPORT_TRACE_MAX_EVENTS, cleanTrace } from "../api/exportVocabulary";
import {
  ACTIVITY_STALE_SECONDS,
  BUSY_WINDOW_SECONDS,
  IDLE_CPU_MS_PER_SECOND,
  IDLE_READ_BYTES,
  IDLE_WINDOW_SECONDS,
  formatActivityMark,
} from "./exportActivity";
import {
  ANSWERER_CODE,
  BUSY_RUN_CEILING_SECONDS,
  BUSY_START_CEILING_SECONDS,
  ENDING_RESERVE,
  ExportTrace,
  LONG_RUN_SECONDS,
  MAX_ASKS_LOGGED,
  MAX_STALLS_LOGGED,
  RunWatch,
  SLEEP_GAP_SECONDS,
  SleepWatch,
  SLOW_START_SECONDS,
  STALL_LOG_SECONDS,
  STALL_STOP_SECONDS,
  STANDSTILL_SECONDS,
  type StallKind,
} from "./exportTrace";

function clockAt(start = 1_000_000) {
  let now = start;
  return { clock: () => now, advance: (ms: number) => void (now += ms) };
}

/** What ffmpeg prints for one progress block. */
const block = (frame: number, outMs: number, end = false) =>
  `frame=${frame}\nfps=30\nout_time_us=${outMs * 1000}\nspeed=1.0x\nprogress=${end ? "end" : "continue"}\n`;

describe("ExportTrace", () => {
  it("records states in order with the time since the request", () => {
    const t = clockAt();
    const trace = new ExportTrace(t.clock);
    trace.record("requested", "chat");
    t.advance(1500);
    trace.record("dialog_shown", "confirm");
    t.advance(2500);
    trace.record("dialog_choice", "continue");
    expect(trace.snapshot()).toEqual([
      { e: "requested", t: 0, v: "chat", n: 0, m: 0 },
      { e: "dialog_shown", t: 1500, v: "confirm", n: 0, m: 0 },
      { e: "dialog_choice", t: 4000, v: "continue", n: 0, m: 0 },
    ]);
  });

  it("hands out copies, so a caller cannot rewrite the story", () => {
    const trace = new ExportTrace();
    trace.record("requested", "menu");
    trace.snapshot()[0].v = "chat";
    expect(trace.snapshot()[0].v).toBe("menu");
  });

  it("never holds more than the report can carry, and always keeps room for how it ended", () => {
    const trace = new ExportTrace();
    for (let i = 0; i < 500; i++) trace.record("stage", "rendering", i);
    expect(trace.snapshot()).toHaveLength(EXPORT_TRACE_MAX_EVENTS - ENDING_RESERVE);
    expect(trace.droppedCount()).toBe(500 - (EXPORT_TRACE_MAX_EVENTS - ENDING_RESERVE));
    for (const ending of ["stall_detected", "guard_tripped", "cancelled", "outcome"] as const)
      expect(trace.record(ending, "failed")).toBe(true);
    const events = trace.snapshot();
    expect(events.at(-1)?.e).toBe("outcome");
    expect(events.length).toBeLessThanOrEqual(EXPORT_TRACE_MAX_EVENTS);
  });

  it("is a trace the report accepts whole, whatever was recorded", () => {
    // Every kind of event, many times: what the recorder holds survives the report's own cleaning
    // unchanged (nothing it records is ever dropped by the server's rules).
    const trace = new ExportTrace();
    for (let round = 0; round < 5; round++)
      for (const code of EXPORT_TRACE_EVENTS) trace.record(code, "", round, 2_147_483_647 + round);
    const events = trace.snapshot();
    expect(cleanTrace(events)).toEqual(events);
    expect(events.length).toBeLessThanOrEqual(EXPORT_TRACE_MAX_EVENTS);
    for (const event of events) {
      expect(Number.isInteger(event.n) && event.n >= 0).toBe(true);
      expect(event.m).toBeLessThanOrEqual(2_147_483_647);
    }
  });

  it("clamps numbers that are not numbers", () => {
    const trace = new ExportTrace();
    trace.record("stage", "", Number.NaN, Number.POSITIVE_INFINITY);
    trace.record("stage", "", -5, 1.6);
    expect(trace.snapshot().map((e) => [e.n, e.m])).toEqual([
      [0, 0],
      [0, 2],
    ]);
  });

  it("knows whether the last state is the one it is about to repeat", () => {
    const trace = new ExportTrace();
    expect(trace.lastIs("stage", "rendering")).toBe(false);
    trace.record("stage", "rendering");
    expect(trace.lastIs("stage", "rendering")).toBe(true);
    expect(trace.lastIs("stage", "saving")).toBe(false);
  });
});

describe("RunWatch asking about a stalled export, on the 0.27.0 timing", () => {
  // These pin the 0.27.0 timing (`idleRule` off): the idle limits alone, whatever the processor and the disk are doing.
  // `asked` holds each moment the person is asked (the policy's onStall): since 2 Dec 2026 the app asks instead of
  // stopping the export, and the queue asks nothing at all while `idle_rule` is off (backlog#286), so in the app this
  // timing is the watch's own lever. The rule that reads the activity is in the next block.
  function enforced(over: { enforce?: () => boolean; totalMs?: number } = {}) {
    const t = clockAt();
    const trace = new ExportTrace(t.clock);
    const asked: Array<[string, number, number]> = [];
    const w = new RunWatch(trace, over.totalMs ?? 60_000, t.clock, undefined, {
      enforce: over.enforce ?? (() => true),
      idleRule: () => false,
      onStall: (kind, seconds, percent) => asked.push([kind, seconds, percent]),
    });
    /** Time passes in the 5 s steps the queue's timer takes. */
    const pass = (seconds: number) => {
      for (let s = 0; s < seconds; s += 5) {
        t.advance(5000);
        w.tick();
      }
    };
    return { t, trace, w, asked, pass };
  }

  it("asks about a run that has made no progress for as long as the tier allows, and not before", () => {
    const { w, asked, pass } = enforced();
    w.chunk(block(100, 3300));
    pass(STALL_STOP_SECONDS - 5);
    expect(asked).toEqual([]);
    pass(5);
    expect(asked).toEqual([["frozen", STALL_STOP_SECONDS, 6]]); // 3300 ms of 60 s: where it got to
  });

  it("asks about an export that never started moving after the longer allowance for a slow start", () => {
    const { asked, pass } = enforced();
    pass(SLOW_START_SECONDS - 5);
    expect(asked).toEqual([]);
    pass(5);
    expect(asked).toEqual([["slow_start", SLOW_START_SECONDS, 0]]);
    expect(SLOW_START_SECONDS).toBeGreaterThan(STALL_STOP_SECONDS);
  });

  it("never asks about an export that keeps moving, however slowly: a block that differs is life", () => {
    const { w, asked, pass } = enforced({ totalMs: 3_600_000 });
    for (let i = 1; i <= 400; i++) {
      pass(STALL_STOP_SECONDS - 10); // nearly as long as the allowance, every time
      w.chunk(block(i, i * 33));
    }
    expect(asked).toEqual([]);
  });

  it("does not take a repeated block for life, and does ask on it", () => {
    const { w, asked, pass } = enforced();
    w.chunk(block(100, 3300));
    for (let s = 0; s < STALL_STOP_SECONDS + 10; s += 5) {
      w.chunk(block(100, 3300)); // ffmpeg prints the same block again while it is stuck
      pass(5);
    }
    expect(asked).toHaveLength(1);
  });

  it("asks once, however long nothing then moves", () => {
    const { w, asked, pass } = enforced();
    w.chunk(block(1, 100));
    pass(STALL_STOP_SECONDS * 5);
    expect(asked).toHaveLength(1);
  });

  it("does not count the time the PC was asleep as the export standing still", () => {
    const { t, w, asked, pass } = enforced();
    w.chunk(block(100, 3300));
    pass(30);
    t.advance(2 * 3600_000); // the lid was closed for two hours: no tick ran
    w.tick();
    expect(asked).toEqual([]);
    pass(STALL_STOP_SECONDS - 60); // awake again, and still not long enough
    expect(asked).toEqual([]);
    pass(70);
    expect(asked).toHaveLength(1); // it only counts the time it was watched
  });

  it("only logs, as before, when the switch is off, and asks the moment it is switched on", () => {
    let on = false;
    const { w, trace, asked, pass } = enforced({ enforce: () => on });
    w.chunk(block(100, 3300));
    pass(STALL_STOP_SECONDS + 20);
    expect(asked).toEqual([]);
    expect(trace.snapshot().filter((e) => e.e === "stall_detected")).toHaveLength(1); // the 60 s log
    on = true;
    pass(5);
    expect(asked).toHaveLength(1);
  });

  it("tells the story of the question after many logged stalls, and a Stop on it in the slots kept back for endings even when the rest is full", () => {
    let on = false;
    const { w, trace, pass } = enforced({ enforce: () => on });
    for (let i = 1; i <= MAX_STALLS_LOGGED + 4; i++) {
      w.chunk(block(i, i * 100));
      pass(STALL_LOG_SECONDS + 5);
    }
    const before = trace.snapshot().filter((e) => e.e === "stall_detected").length;
    expect(before).toBe(MAX_STALLS_LOGGED);
    on = true;
    w.chunk(block(99, 9_900));
    pass(STALL_STOP_SECONDS);
    // The question is told as a question (the kind of limit, how long nothing moved, how far it got), never as a stop.
    expect(trace.snapshot().at(-1)).toMatchObject({
      e: "dialog_shown",
      v: "frozen",
      n: STALL_STOP_SECONDS,
    });
    expect(trace.snapshot().some((e) => e.e === "stall_detected" && e.v !== "")).toBe(false);
    // A story whose ordinary slots are full cannot show the question, but the Stop that answers it is how it ends.
    const full = enforced();
    for (let i = 0; i < EXPORT_TRACE_MAX_EVENTS; i++) full.trace.record("stage", "rendering", i);
    full.w.chunk(block(1, 100));
    full.pass(STALL_STOP_SECONDS);
    expect(full.w.asking()).toMatchObject({ kind: "frozen" });
    expect(full.trace.snapshot().some((e) => e.e === "dialog_shown")).toBe(false);
    expect(full.w.answer("cancel", ANSWERER_CODE.card)).toBe(true);
    full.trace.record("cancelled", "person_card", 2, 5);
    expect(full.trace.snapshot().slice(-2)).toMatchObject([
      { e: "dialog_choice", v: "cancel", m: ANSWERER_CODE.card },
      { e: "cancelled", v: "person_card" },
    ]);
  });

  it("is told nothing by a watch with no policy (an adopted export has none): it logs and never asks", () => {
    const t = clockAt();
    const trace = new ExportTrace(t.clock);
    const w = new RunWatch(trace, 60_000, t.clock);
    w.chunk(block(1, 100));
    for (let s = 0; s < 1000; s += 5) {
      t.advance(5000);
      w.tick();
    }
    const stalls = trace.snapshot().filter((e) => e.e === "stall_detected");
    expect(stalls).toHaveLength(1); // the log line, once
    expect(stalls[0].v ?? "").toBe(""); // and no stop: that event names its kind
  });

  it("does not take the end of the run for a stall: finishing a render that was just under the limit asks nothing", () => {
    const { t, w, trace, asked, pass } = enforced();
    w.chunk(block(100, 3300));
    pass(STALL_STOP_SECONDS - 5);
    t.advance(8_000); // the process exits on its own, between two ticks, past the limit
    const longest = w.finish();
    expect(asked).toEqual([]);
    expect(trace.snapshot().some((e) => e.e === "stall_detected" && e.v)).toBe(false);
    expect(longest).toBeGreaterThanOrEqual(STALL_STOP_SECONDS); // but the silence is still reported
  });

  // Found by review: before ffmpeg starts, and at every step, the app process hashes every source, which prints no
  // progress. On a big project on a slow drive that is minutes of silence from a job that is working.
  it("takes the app process's word that it is still checking the sources as life, before the first frame and between steps", () => {
    const { w, asked, pass } = enforced();
    for (let i = 1; i <= 120; i++) {
      w.chunk(`artdaddy_verify=${i * 40}\n`); // ten minutes of checking, a beat every five seconds
      pass(5);
    }
    expect(asked).toEqual([]);
    // Then ffmpeg starts and moves: still nothing to stop, and the slow-start clock was measured from the last beat.
    w.chunk(block(10, 400));
    pass(STALL_STOP_SECONDS - 5);
    expect(asked).toEqual([]);
  });

  it("still asks about a job whose checking says nothing for as long as the tier allows, and one whose beats stop", () => {
    const first = enforced();
    first.pass(SLOW_START_SECONDS); // no beat at all
    expect(first.asked).toEqual([["slow_start", SLOW_START_SECONDS, 0]]);
    const second = enforced();
    for (let i = 1; i <= 10; i++) {
      second.w.chunk(`artdaddy_verify=${i}\n`);
      second.pass(5);
    }
    second.pass(SLOW_START_SECONDS); // the beats end, and the silence that follows counts from the last one
    expect(second.asked).toHaveLength(1);
  });

  it("takes the marker of a new step as life, and a repeat of the same beat as none", () => {
    const { w, asked, pass } = enforced();
    w.chunk(block(100, 3300));
    for (let step = 1; step <= 5; step++) {
      pass(STALL_STOP_SECONDS - 20); // the last step's work
      w.chunk(`artdaddy_step=${step}\n`); // the next step starts: the clock starts again
    }
    expect(asked).toEqual([]);
    // The same count again and again is not a heartbeat: it says nothing happened.
    const repeated = enforced();
    repeated.w.chunk(block(100, 3300));
    for (let s = 0; s < STALL_STOP_SECONDS + 10; s += 5) {
      repeated.w.chunk("artdaddy_verify=7\n");
      repeated.pass(5);
    }
    expect(repeated.asked).toHaveLength(1);
  });
});

/** What the app process says about the export's processors, as the page sees it. The processor time counts every thread, so
 *  a busy export can use more than a second of it every second. */
type Activity = { cpuMsPerSecond: number; readBytesPerSecond?: number } | "none";
const IDLE: Activity = { cpuMsPerSecond: 1 }; // waiting for something that never comes
const BUSY: Activity = { cpuMsPerSecond: 1500 };
const DISK: Activity = { cpuMsPerSecond: 3, readBytesPerSecond: 200_000 }; // the processor waits, the drive reads

describe("RunWatch asking about a stalled export early only when it is idle (the idle rule)", () => {
  /** Time passes in the 5 s steps of the queue's timer; at every step the app process's mark arrives, then the tick.
   *  The sampler's first mark comes with the start, as the native one does. */
  function watched(
    over: { idleRule?: () => boolean; enforce?: () => boolean; startMark?: boolean } = {},
  ) {
    const t = clockAt(0);
    const trace = new ExportTrace(t.clock);
    const asked: Array<[string, number]> = [];
    const w = new RunWatch(trace, 60_000, t.clock, undefined, {
      enforce: over.enforce ?? (() => true),
      idleRule: over.idleRule ?? (() => true),
      onStall: (kind, seconds) => asked.push([kind, seconds]),
    });
    let cpu = 0;
    let read = 0;
    const mark = () => w.chunk(formatActivityMark({ cpuMs: cpu, readBytes: read }));
    if (over.startMark !== false) mark();
    const pass = (seconds: number, activity: Activity) => {
      for (let s = 0; s < seconds; s += 5) {
        t.advance(5000);
        if (activity !== "none") {
          cpu += 5 * activity.cpuMsPerSecond;
          read += 5 * (activity.readBytesPerSecond ?? 0);
          mark();
        }
        w.tick();
      }
    };
    return { t, trace, w, asked, pass };
  }

  it("does not ask about a busy export at the old limits: seven minutes without a picture, the processors full, is a heavy project and not a hang", () => {
    const { w, asked, pass } = watched();
    pass(5, BUSY);
    w.chunk(block(0, 0)); // ffmpeg's first report, with no picture yet
    pass(420, BUSY); // the encoder holds its first picture back (0.27.0 stopped it 180 s after the first report)
    expect(asked).toEqual([]);
    w.chunk(block(1, 33)); // the first picture
    pass(STALL_STOP_SECONDS + 100, BUSY); // and a long silence after it (0.27.0 stopped it at 180 s again)
    expect(asked).toEqual([]);
  });

  it("asks about an idle export at the old limits, no sooner and no later: 5 minutes before its first report, 3 after", () => {
    const never = watched();
    never.pass(SLOW_START_SECONDS - 5, IDLE);
    expect(never.asked).toEqual([]);
    never.pass(5, IDLE);
    expect(never.asked).toEqual([["slow_start", SLOW_START_SECONDS]]);
    const frozen = watched();
    frozen.pass(60, BUSY);
    frozen.w.chunk(block(100, 3300)); // it moved, and then froze
    frozen.pass(STALL_STOP_SECONDS - 5, IDLE);
    expect(frozen.asked).toEqual([]);
    frozen.pass(5, IDLE);
    expect(frozen.asked).toEqual([["frozen", STALL_STOP_SECONDS]]); // the busy time before the freeze does not count
  });

  it("does not take a slow drive for idle: the processor waits and the disk reads", () => {
    const { w, asked, pass } = watched();
    w.chunk(block(0, 0));
    pass(SLOW_START_SECONDS + 300, DISK);
    expect(asked).toEqual([]);
  });

  it("asks about a spinning export at the ceiling: 30 minutes for its first picture, 15 between pictures (the owner's numbers)", () => {
    const never = watched();
    never.pass(30 * 60 - 5, BUSY);
    expect(never.asked).toEqual([]);
    never.pass(5, BUSY);
    expect(never.asked).toEqual([["slow_start", 30 * 60]]);
    const spinning = watched();
    spinning.w.chunk(block(10, 330));
    spinning.pass(15 * 60 - 5, BUSY);
    expect(spinning.asked).toEqual([]);
    spinning.pass(5, BUSY);
    expect(spinning.asked).toEqual([["spinning", 15 * 60]]);
    expect(BUSY_START_CEILING_SECONDS).toBe(30 * 60);
    expect(BUSY_RUN_CEILING_SECONDS).toBe(15 * 60);
  });

  it("never lets the activity count as progress: a busy silence reaches its ceiling and is reported as the long gap it was", () => {
    const { w, trace, pass } = watched();
    pass(400, BUSY);
    w.chunk(block(0, 0));
    expect(w.finish()).toBe(400);
    expect(trace.snapshot().find((e) => e.e === "heartbeat_gap")).toMatchObject({ n: 400 });
  });

  it("never asks early without a reading, or on one that is too old; only the ceilings can", () => {
    const dark = watched({ startMark: false });
    dark.w.chunk(block(100, 3300));
    dark.pass(BUSY_RUN_CEILING_SECONDS - 5, "none");
    expect(dark.asked).toEqual([]); // no mark ever: not idle, only unknown
    dark.pass(5, "none");
    expect(dark.asked).toEqual([["spinning", BUSY_RUN_CEILING_SECONDS]]);
    const died = watched();
    died.pass(60, IDLE);
    died.w.chunk(block(100, 3300));
    died.pass(40, IDLE); // marks for a while, then the reader dies
    died.pass(BUSY_RUN_CEILING_SECONDS - 40 - 5, "none");
    expect(died.asked).toEqual([]);
    died.pass(5, "none");
    expect(died.asked).toEqual([["spinning", BUSY_RUN_CEILING_SECONDS]]);
    const unseen = watched({ startMark: false });
    unseen.pass(BUSY_START_CEILING_SECONDS, "none");
    expect(unseen.asked).toEqual([["slow_start", BUSY_START_CEILING_SECONDS]]);
  });

  it("waits for the whole window: a reading that started late cannot call the export idle sooner than three minutes in", () => {
    const { w, asked, pass } = watched({ startMark: false });
    w.chunk(block(100, 3300));
    pass(SLOW_START_SECONDS - 5, "none"); // the reader started only now
    pass(STALL_STOP_SECONDS - 5, IDLE);
    expect(asked).toEqual([]);
    pass(10, IDLE);
    expect(asked).toHaveLength(1);
  });

  it("starts the wait for a first picture again at every step, and only a counted frame ends it", () => {
    const { w, asked, pass } = watched();
    w.chunk(block(5, 200)); // a picture
    w.chunk("artdaddy_step=1\n"); // the next step starts: its first picture is still to come
    pass(BUSY_RUN_CEILING_SECONDS + 100, BUSY);
    expect(asked).toEqual([]); // not the 15 minutes after a picture: the 30 of a first one
    w.chunk(block(0, 400)); // the output time moves, no picture is counted
    pass(BUSY_RUN_CEILING_SECONDS + 100, BUSY);
    expect(asked).toEqual([]);
    w.chunk(block(3, 600)); // a picture
    pass(BUSY_RUN_CEILING_SECONDS - 5, BUSY);
    expect(asked).toEqual([]);
    pass(5, BUSY);
    expect(asked).toEqual([["spinning", BUSY_RUN_CEILING_SECONDS]]);
  });

  it("asks about an idle export at the idle limit after a step starts too: a step is life, not a reason to wait longer", () => {
    const { w, asked, pass } = watched();
    w.chunk(block(5, 200));
    w.chunk("artdaddy_step=1\n");
    pass(STALL_STOP_SECONDS, IDLE);
    expect(asked).toEqual([["frozen", STALL_STOP_SECONDS]]);
  });

  it("needs a fresh window after the PC slept: what was read before it says nothing about what came after", () => {
    const { t, w, asked, pass } = watched();
    w.chunk(block(100, 3300));
    pass(100, IDLE);
    t.advance(2 * 3600_000); // the lid was closed for two hours: no tick ran
    w.chunk(formatActivityMark({ cpuMs: 0, readBytes: 0 }));
    w.tick();
    expect(asked).toEqual([]);
    pass(STALL_STOP_SECONDS - 100, IDLE); // 0.27.0 would stop here: its quiet clock only lost the sleep
    expect(asked).toEqual([]);
    pass(100, IDLE); // three minutes of readings since the wake, which the ring does not yet cover
    expect(asked).toEqual([]);
    pass(5, IDLE);
    expect(asked).toEqual([["frozen", 285]]);
  });

  it("is the 0.27.0 timing exactly when the idle rule is off, whatever the processors do, and only logs when the switch is off", () => {
    const off = watched({ idleRule: () => false });
    off.w.chunk(block(100, 3300));
    off.pass(STALL_STOP_SECONDS, BUSY);
    expect(off.asked).toEqual([["frozen", STALL_STOP_SECONDS]]);
    const never = watched({ idleRule: () => false });
    never.pass(SLOW_START_SECONDS, BUSY);
    expect(never.asked).toEqual([["slow_start", SLOW_START_SECONDS]]);
    let on = false;
    const logged = watched({ enforce: () => on });
    logged.w.chunk(block(100, 3300));
    logged.pass(STALL_STOP_SECONDS + 100, IDLE);
    expect(logged.asked).toEqual([]);
    expect(logged.trace.snapshot().filter((e) => e.e === "stall_detected")).toHaveLength(1);
    on = true;
    logged.pass(5, IDLE);
    expect(logged.asked).toHaveLength(1);
  });

  it("reads the switch at every tick: one flipped mid-run applies at once", () => {
    let rule = false;
    const { w, asked, pass } = watched({ idleRule: () => rule });
    w.chunk(block(100, 3300));
    pass(STALL_STOP_SECONDS - 5, BUSY);
    rule = true; // the server turned the idle rule on while the export ran: it is busy, so it is left alone
    pass(60, BUSY);
    expect(asked).toEqual([]);
  });

  it("says whether the export is busy, idle or unknown, for the card's line", () => {
    const dark = watched({ startMark: false });
    dark.pass(300, "none");
    expect(dark.w.busy()).toBeNull();
    const busy = watched();
    busy.pass(IDLE_WINDOW_SECONDS + 5, BUSY);
    expect(busy.w.busy()).toBe(true);
    const idle = watched({ enforce: () => false });
    idle.pass(IDLE_WINDOW_SECONDS + 5, IDLE);
    expect(idle.w.busy()).toBe(false);
    // Whether it is working NOW is read over the last half minute: a busy export is said to be working a minute in, not
    // only after three minutes of readings (0.29.1 said "no progress" and "stalled" all that time), and one that has just
    // stopped is not called busy for minutes on what it did before.
    const early = watched();
    early.pass(25, BUSY);
    expect(early.w.busy()).toBeNull(); // not yet half a minute of readings
    early.pass(35, BUSY);
    expect(early.w.busy()).toBe(true);
    early.pass(BUSY_WINDOW_SECONDS + 5, IDLE);
    expect(early.w.busy()).toBe(false);
  });

  it("logs no stall for a quiet export that is working, and logs one for a quiet export that is not", () => {
    const busy = watched({ enforce: () => false });
    busy.w.chunk(block(100, 3300));
    busy.pass(STALL_LOG_SECONDS + 60, BUSY);
    expect(busy.trace.snapshot().filter((e) => e.e === "stall_detected")).toEqual([]);
    const idle = watched({ enforce: () => false });
    idle.w.chunk(block(100, 3300));
    idle.pass(STALL_LOG_SECONDS + 60, IDLE);
    expect(idle.trace.snapshot().filter((e) => e.e === "stall_detected")).toHaveLength(1);
  });

  /** An export the way the newer app reports it: page faults and the bytes written to its output, beside the processor. */
  function counted() {
    const t = clockAt(0);
    const trace = new ExportTrace(t.clock);
    const asked: Array<[string, number]> = [];
    const w = new RunWatch(trace, 60_000, t.clock, undefined, {
      enforce: () => true,
      idleRule: () => true,
      onStall: (kind, seconds) => asked.push([kind, seconds]),
    });
    const used = { cpuMs: 0, readBytes: 0, faults: 0, outBytes: 0 };
    const mark = () => w.chunk(formatActivityMark(used));
    mark();
    const pass = (seconds: number, per: Partial<typeof used>) => {
      for (let s = 0; s < seconds; s += 5) {
        t.advance(5000);
        used.cpuMs += 5 * (per.cpuMs ?? 0);
        used.readBytes += 5 * (per.readBytes ?? 0);
        used.faults += 5 * (per.faults ?? 0);
        used.outBytes += 5 * (per.outBytes ?? 0);
        mark();
        w.tick();
      }
    };
    return { t, trace, w, asked, pass, used };
  }

  it("takes bytes reaching the output as movement: an encoder waiting on a slow writer is not asked about, and is asked about once nothing moves", () => {
    // The 25 Nov stops: the progress lines stood still for three minutes with the processor near zero. When ffmpeg waits
    // for its output to be written, the file still grows; that is the export moving, slowly.
    const { w, trace, asked, pass } = counted();
    w.chunk(block(100, 3300));
    pass(STALL_STOP_SECONDS + 120, { cpuMs: 0.5, outBytes: 2048 });
    expect(asked).toEqual([]);
    expect(trace.snapshot().filter((e) => e.e === "stall_detected")).toEqual([]);
    // and when nothing reaches the file any more, nothing moves: three minutes later it is stopped as frozen
    pass(STALL_STOP_SECONDS - 5, { cpuMs: 0.5 });
    expect(asked).toEqual([]);
    pass(5, { cpuMs: 0.5 });
    expect(asked).toEqual([["frozen", STALL_STOP_SECONDS]]);
  });

  it("calls a steady reader working, so neither the card, the assistant nor the stall log hear it has stalled", () => {
    // The review of #86: 10,000 bytes a second read, 1 ms of processor a second, nothing written yet, no new picture. The
    // 3-minute stop called it busy, but the half minute the card and the assistant read and the minute the stall log reads
    // called it idle: "No progress", stalled_for_s and a logged stall, while the reads went on.
    const { w, trace, asked, pass } = counted();
    w.chunk(block(100, 3300));
    pass(STALL_LOG_SECONDS + 30, { cpuMs: 1, readBytes: 10_000 });
    expect(w.busy()).toBe(true);
    pass(STALL_STOP_SECONDS, { cpuMs: 1, readBytes: 10_000 });
    expect(w.busy()).toBe(true);
    expect(trace.snapshot().filter((e) => e.e === "stall_detected")).toEqual([]);
    expect(asked).toEqual([]);
  });

  it("takes ffmpeg's own total_size growing as movement", () => {
    const { w, asked, pass } = counted();
    w.chunk(block(100, 3300));
    for (let i = 1; i <= 60; i += 1) {
      pass(10, { cpuMs: 0.5 });
      w.chunk(block(100, 3300).replace("progress=", `total_size=${1000 + i}\nprogress=`));
    }
    expect(asked).toEqual([]);
  });

  it("does not ask about an export the PC is starving (a little processor, paging) before its ceiling; a hung one with nothing at all is asked about at 3 minutes", () => {
    const starved = counted();
    starved.w.chunk(block(100, 3300));
    starved.pass(BUSY_RUN_CEILING_SECONDS - 10, { cpuMs: 2, faults: 60 });
    expect(starved.asked).toEqual([]);
    starved.pass(10, { cpuMs: 2, faults: 60 });
    expect(starved.asked).toEqual([["spinning", BUSY_RUN_CEILING_SECONDS]]);
    // The same quiet with a sliver of processor and nothing else is what 0.29.1 stopped: under 2 % of a core, a working
    // process the PC gives little time to. It is not idle now either.
    const sliver = counted();
    sliver.w.chunk(block(100, 3300));
    sliver.pass(STALL_STOP_SECONDS + 60, { cpuMs: 12 });
    expect(sliver.asked).toEqual([]);
    // A suspended process uses nothing at all: it is stopped at the idle limit, as before.
    const suspended = counted();
    suspended.w.chunk(block(100, 3300));
    suspended.pass(STALL_STOP_SECONDS, {});
    expect(suspended.asked).toEqual([["frozen", STALL_STOP_SECONDS]]);
  });

  // The invariant of the whole change, as a test: the new rule never stops an export EARLIER than 0.27.0 would have, on
  // any stream of events, and an early stop is always backed by readings that show the export idle for the whole window.
  // The old rule is restated here, from its arithmetic, so that this test cannot drift with the code.
  type Step =
    | { kind: "wait"; seconds: number; activity: Activity }
    | { kind: "sleep"; seconds: number }
    | { kind: "block"; frame: number; outMs: number }
    | { kind: "step"; value: number }
    | { kind: "verify"; value: number };
  interface Scenario {
    startMark: boolean;
    steps: Step[];
  }
  interface Stop {
    atMs: number;
    kind: string;
    seconds: number;
  }
  interface Logged {
    t: number;
    cpu: number;
    read: number;
  }

  function playOld(scenario: Scenario): Stop | null {
    let now = 0;
    let lastMove = 0;
    let lastTick = 0;
    let moving = false;
    let frame = -1;
    let outMs = -1;
    const seen: Record<string, number | undefined> = {};
    const tick = (): Stop | null => {
      if (now - lastTick > 30_000) lastMove += now - lastTick;
      lastTick = now;
      const gap = now - lastMove;
      const limit = moving ? 180_000 : 300_000;
      return gap >= limit
        ? { atMs: now, kind: moving ? "frozen" : "slow_start", seconds: Math.round(gap / 1000) }
        : null;
    };
    for (const step of scenario.steps) {
      if (step.kind === "wait") {
        for (let s = 0; s < step.seconds; s += 5) {
          now += 5000;
          const stop = tick();
          if (stop) return stop;
        }
      } else if (step.kind === "sleep") {
        now += step.seconds * 1000;
        const stop = tick();
        if (stop) return stop;
      } else if (step.kind === "block") {
        if (step.frame !== frame || step.outMs !== outMs) {
          frame = step.frame;
          outMs = step.outMs;
          lastMove = now;
          moving = true;
        }
      } else if (seen[step.kind] !== step.value) {
        seen[step.kind] = step.value;
        lastMove = now;
      }
    }
    return null;
  }

  function playNew(scenario: Scenario, idleRule: boolean): { stop: Stop | null; marks: Logged[] } {
    const t = clockAt(0);
    const trace = new ExportTrace(t.clock);
    const result: { stop: Stop | null } = { stop: null };
    const w = new RunWatch(trace, 0, t.clock, undefined, {
      enforce: () => true,
      idleRule: () => idleRule,
      onStall: (kind, seconds) => {
        result.stop ??= { atMs: t.clock(), kind, seconds };
      },
    });
    const marks: Logged[] = [];
    let cpu = 0;
    let read = 0;
    const mark = () => {
      w.chunk(formatActivityMark({ cpuMs: cpu, readBytes: read }));
      marks.push({ t: t.clock(), cpu, read });
    };
    if (scenario.startMark) mark();
    for (const step of scenario.steps) {
      if (result.stop) break; // after the stop the story is over
      if (step.kind === "wait") {
        for (let s = 0; s < step.seconds && !result.stop; s += 5) {
          t.advance(5000);
          if (step.activity !== "none") {
            cpu += 5 * step.activity.cpuMsPerSecond;
            read += 5 * (step.activity.readBytesPerSecond ?? 0);
            mark();
          }
          w.tick();
        }
      } else if (step.kind === "sleep") {
        t.advance(step.seconds * 1000);
        w.tick();
        marks.length = 0; // what was read before it is gone with the watch's ring
      } else if (step.kind === "block") w.chunk(block(step.frame, step.outMs));
      else w.chunk(`artdaddy_${step.kind}=${step.value}\n`);
    }
    return { stop: result.stop, marks };
  }

  /** Whether the readings show the export idle for the whole window that ends at `nowMs`, worked out from the log with
   *  no help from the ring: a reading at or before the window's start, none of the holes over the stale limit, the
   *  newest not stale, and next to no processor time and next to no reads between the two ends. */
  function idleOverWindow(marks: Logged[], nowMs: number): boolean {
    const startMs = nowMs - IDLE_WINDOW_SECONDS * 1000;
    const upToNow = marks.filter((m) => m.t <= nowMs);
    const anchor = [...upToNow].reverse().find((m) => m.t <= startMs);
    const inside = upToNow.filter((m) => m.t > startMs);
    if (!anchor || inside.length === 0) return false;
    let edge = startMs;
    for (const m of inside) {
      if (m.t - edge > ACTIVITY_STALE_SECONDS * 1000) return false;
      edge = m.t;
    }
    if (nowMs - edge > ACTIVITY_STALE_SECONDS * 1000) return false;
    const newest = inside[inside.length - 1];
    return (
      newest.cpu - anchor.cpu < IDLE_CPU_MS_PER_SECOND * IDLE_WINDOW_SECONDS &&
      newest.read - anchor.read < IDLE_READ_BYTES
    );
  }

  const activityArb = fc.constantFrom<Activity>(IDLE, BUSY, DISK, "none");
  const stepArb: fc.Arbitrary<Step> = fc.oneof(
    {
      weight: 6,
      arbitrary: fc.record({
        kind: fc.constant("wait" as const),
        seconds: fc.constantFrom(5, 10, 30, 60, 100, 185, 305, 905),
        activity: activityArb,
      }),
    },
    {
      weight: 1,
      arbitrary: fc.record({
        kind: fc.constant("sleep" as const),
        seconds: fc.constantFrom(40, 90, 3600),
      }),
    },
    {
      weight: 3,
      arbitrary: fc.record({
        kind: fc.constant("block" as const),
        frame: fc.constantFrom(0, 1, 5, 100),
        outMs: fc.constantFrom(0, 100, 3000),
      }),
    },
    {
      weight: 1,
      arbitrary: fc.record({
        kind: fc.constant("step" as const),
        value: fc.integer({ min: 0, max: 4 }),
      }),
    },
    {
      weight: 1,
      arbitrary: fc.record({
        kind: fc.constant("verify" as const),
        value: fc.integer({ min: 0, max: 4 }),
      }),
    },
  );
  const scenarioArb: fc.Arbitrary<Scenario> = fc.record({
    startMark: fc.boolean(),
    steps: fc.array(stepArb, { maxLength: 40 }),
  });

  it("never asks about an export sooner than 0.27.0 would have stopped it, on any stream of events (the monotone property)", () => {
    fc.assert(
      fc.property(scenarioArb, (scenario) => {
        const stop = playNew(scenario, true).stop;
        if (stop === null) return true;
        const old = playOld(scenario);
        return old !== null && stop.atMs >= old.atMs;
      }),
      { numRuns: 400 },
    );
  });

  it("asks early only on readings that show the export idle for the whole window, and otherwise only at a ceiling", () => {
    fc.assert(
      fc.property(scenarioArb, (scenario) => {
        const { stop, marks } = playNew(scenario, true);
        if (stop === null) return true;
        if (idleOverWindow(marks, stop.atMs)) return true;
        return (
          (stop.kind === "spinning" && stop.seconds >= BUSY_RUN_CEILING_SECONDS) ||
          (stop.kind === "slow_start" && stop.seconds >= BUSY_START_CEILING_SECONDS)
        );
      }),
      { numRuns: 400 },
    );
  });

  it("is the 0.27.0 timing exactly, on any stream of events, when the idle rule is off", () => {
    fc.assert(
      fc.property(scenarioArb, (scenario) => {
        const stop = playNew(scenario, false).stop;
        const old = playOld(scenario);
        return stop === null
          ? old === null
          : old !== null && stop.atMs === old.atMs && stop.kind === old.kind;
      }),
      { numRuns: 400 },
    );
  });
});

describe("RunWatch's no-progress question: asked, never a stop", () => {
  /** A watch with the rule as the app runs it (the idle rule on), the app process's mark at the start and at every 5 s step,
   *  and a record of each question put and each one taken away. */
  function asking(over: { enforce?: () => boolean } = {}) {
    const t = clockAt(0);
    const trace = new ExportTrace(t.clock);
    const asked: Array<{ kind: string; seconds: number; at: number }> = [];
    let cleared = 0;
    const w = new RunWatch(trace, 60_000, t.clock, undefined, {
      enforce: over.enforce ?? (() => true),
      idleRule: () => true,
      onStall: (kind, seconds) => asked.push({ kind, seconds, at: t.clock() / 1000 }),
      onCleared: () => cleared++,
    });
    let cpu = 0;
    const mark = () => w.chunk(formatActivityMark({ cpuMs: cpu, readBytes: 0 }));
    mark();
    const pass = (seconds: number, activity: Activity) => {
      for (let s = 0; s < seconds; s += 5) {
        t.advance(5000);
        if (activity !== "none") {
          cpu += 5 * activity.cpuMsPerSecond;
          mark();
        }
        w.tick();
      }
    };
    const at = () => t.clock() / 1000;
    const choices = () => trace.snapshot().filter((e) => e.e === "dialog_choice");
    return { t, trace, w, asked, cleared: () => cleared, pass, at, choices };
  }

  it("puts one question to a frozen export and keeps it up at 3, 10 and 30 minutes: nothing ends the run", () => {
    const { w, asked, pass, trace } = asking();
    w.chunk(block(100, 3300));
    pass(STALL_STOP_SECONDS - 5, IDLE);
    expect(w.asking()).toBeNull();
    pass(5, IDLE);
    expect(w.asking()).toMatchObject({ kind: "frozen", seconds: STALL_STOP_SECONDS });
    pass(10 * 60 - STALL_STOP_SECONDS, IDLE);
    expect(w.asking()).toMatchObject({ kind: "frozen" });
    pass(20 * 60, IDLE);
    expect(w.asking()).toMatchObject({ kind: "frozen" });
    expect(asked).toEqual([
      { kind: "frozen", seconds: STALL_STOP_SECONDS, at: STALL_STOP_SECONDS },
    ]);
    // Told once as a question, with the limit, the silence and how far it got; never as the app's stop.
    expect(trace.snapshot().filter((e) => e.e === "dialog_shown")).toMatchObject([
      { v: "frozen", n: STALL_STOP_SECONDS, m: 6 },
    ]);
    expect(trace.snapshot().some((e) => e.e === "stall_detected" && e.v !== "")).toBe(false);
  });

  it("takes the question away by itself the moment the export moves again, and tells that the app dismissed it", () => {
    const { w, pass, cleared, choices } = asking();
    w.chunk(block(100, 3300));
    pass(STALL_STOP_SECONDS + 40, IDLE);
    expect(w.asking()).not.toBeNull();
    w.chunk(block(101, 3333)); // a new picture
    expect(w.asking()).toBeNull();
    expect(cleared()).toBe(1);
    expect(choices()).toMatchObject([{ v: "dismiss", n: 40, m: ANSWERER_CODE.app }]);
    // Bytes reaching the file are movement too.
    const writing = asking();
    writing.w.chunk(block(100, 3300));
    writing.w.chunk(formatActivityMark({ cpuMs: 0, readBytes: 0, faults: 0, outBytes: 10 }));
    writing.pass(STALL_STOP_SECONDS + 5, IDLE);
    expect(writing.w.asking()).not.toBeNull();
    writing.w.chunk(formatActivityMark({ cpuMs: 0, readBytes: 0, faults: 0, outBytes: 8_192 }));
    expect(writing.w.asking()).toBeNull();
  });

  // Each limit the rule has, with what makes an export reach it: Keep waiting takes the question away, and it comes back
  // only after the export has made no progress for that whole interval again, counted from the answer.
  it.each<[StallKind, number, Activity, boolean]>([
    ["frozen", STALL_STOP_SECONDS, IDLE, true],
    ["slow_start", SLOW_START_SECONDS, IDLE, false],
    ["spinning", BUSY_RUN_CEILING_SECONDS, BUSY, true],
    ["slow_start", BUSY_START_CEILING_SECONDS, BUSY, false],
  ])(
    "asks about %s at %i s, and after Keep waiting only a whole interval later",
    (kind, limit, activity, pictured) => {
      const { w, asked, pass, at, choices } = asking();
      if (pictured) w.chunk(block(10, 330));
      pass(limit, activity);
      expect(asked).toEqual([{ kind, seconds: limit, at: limit }]);
      pass(20, activity);
      expect(w.answer("continue", ANSWERER_CODE.card)).toBe(true);
      expect(w.asking()).toBeNull();
      expect(choices()).toMatchObject([{ v: "continue", n: 20, m: ANSWERER_CODE.card }]);
      const answeredAt = at();
      pass(limit - 5, activity);
      expect(asked).toHaveLength(1); // not before the whole interval
      pass(5, activity);
      // The person is told the whole silence, not only the part since Keep waiting.
      expect(asked).toEqual([
        { kind, seconds: limit, at: limit },
        { kind, seconds: answeredAt + limit, at: answeredAt + limit },
      ]);
    },
  );

  it("counts an answer to a question that has gone for nothing", () => {
    const { w, pass, choices } = asking();
    expect(w.answer("continue", ANSWERER_CODE.card)).toBe(false);
    expect(w.answer("cancel", ANSWERER_CODE.card)).toBe(false);
    w.chunk(block(100, 3300));
    pass(STALL_STOP_SECONDS, IDLE);
    w.chunk(block(101, 3333)); // it moved: the question went by itself
    expect(w.answer("continue", ANSWERER_CODE.dialog)).toBe(false);
    expect(choices().map((e) => e.v)).toEqual(["dismiss"]);
    // And a Keep waiting that came to nothing does not hold the next question back.
    pass(STALL_STOP_SECONDS, IDLE);
    expect(w.asking()).toMatchObject({ kind: "frozen", seconds: STALL_STOP_SECONDS });
  });

  it("takes the question away when its switch is turned off, asks nothing while it is off, and asks again once it is back on", () => {
    let on = true;
    const { w, asked, pass, cleared, choices } = asking({ enforce: () => on });
    w.chunk(block(100, 3300));
    pass(STALL_STOP_SECONDS, IDLE);
    expect(w.asking()).not.toBeNull();
    on = false;
    pass(5, IDLE);
    expect(w.asking()).toBeNull();
    expect(cleared()).toBe(1);
    expect(choices()).toMatchObject([{ v: "dismiss", m: ANSWERER_CODE.app }]);
    pass(20 * 60, IDLE);
    expect(asked).toHaveLength(1);
    on = true;
    pass(5, IDLE);
    expect(asked).toHaveLength(2);
  });

  it("takes the question away with the run when it ends, and tells it", () => {
    const { w, pass, cleared, trace } = asking();
    w.chunk(block(100, 3300));
    pass(STALL_STOP_SECONDS + 10, IDLE);
    w.finish();
    expect(w.asking()).toBeNull();
    expect(cleared()).toBe(1);
    const events = trace.snapshot().map((e) => `${e.e}:${e.v}`);
    expect(events.slice(-2)).toEqual(["dialog_choice:dismiss", "heartbeat_gap:"]);
  });

  it(`tells at most ${MAX_ASKS_LOGGED} questions in one story, and still puts every one to the person`, () => {
    const { w, asked, pass, trace } = asking();
    for (let i = 1; i <= MAX_ASKS_LOGGED + 3; i++) {
      w.chunk(block(i * 10, i * 330));
      pass(STALL_STOP_SECONDS, IDLE);
    }
    expect(asked).toHaveLength(MAX_ASKS_LOGGED + 3);
    const shown = trace.snapshot().filter((e) => e.e === "dialog_shown");
    const gone = trace.snapshot().filter((e) => e.e === "dialog_choice");
    expect(shown).toHaveLength(MAX_ASKS_LOGGED);
    expect(gone).toHaveLength(MAX_ASKS_LOGGED); // each told question also tells how it went
    expect(trace.snapshot().length).toBeLessThanOrEqual(EXPORT_TRACE_MAX_EVENTS);
  });
});

describe("RunWatch's four-hour question: asked once, never a stop", () => {
  /** A watch whose render keeps moving, with the four-hour question as the queue asks it. */
  function longRun(over: { ranBeforeMs?: number; keptGoing?: boolean } = {}) {
    const t = clockAt(0);
    const trace = new ExportTrace(t.clock);
    const asked: number[] = [];
    let cleared = 0;
    const w = new RunWatch(trace, 60_000, t.clock, undefined, {
      enforce: () => true,
      idleRule: () => true,
      onStall: () => undefined,
      longRun: {
        ...over,
        onAsk: (seconds) => asked.push(seconds),
        onCleared: () => cleared++,
      },
    });
    let frame = 0;
    /** `seconds` of running in the watch's own five-second ticks, a new picture at each. */
    const pass = (seconds: number) => {
      for (let s = 0; s < seconds; s += 5) {
        t.advance(5000);
        frame++;
        w.chunk(block(frame, frame * 33));
        w.tick();
      }
    };
    return { t, trace, w, asked, cleared: () => cleared, pass };
  }

  it("counts the hours earlier attempts of the same export ran", () => {
    const { w, asked, pass } = longRun({ ranBeforeMs: 3 * 3600_000 });
    pass(3600 - 5);
    expect(w.askingLong()).toBeNull();
    pass(5);
    expect(asked).toEqual([LONG_RUN_SECONDS]);
    expect(w.askingLong()).toMatchObject({ seconds: LONG_RUN_SECONDS });
    expect(w.ranMs()).toBe(3600_000); // its own running only
  });

  it("never asks an export the person already said Keep going to, in an earlier attempt", () => {
    const { w, asked, pass, trace } = longRun({ keptGoing: true, ranBeforeMs: 5 * 3600_000 });
    pass(3600);
    expect(asked).toEqual([]);
    expect(w.askingLong()).toBeNull();
    expect(trace.snapshot().some((e) => e.e === "dialog_shown")).toBe(false);
  });

  it("answers only the question it was meant for, and Keep going holds for the rest of the run", () => {
    const { w, asked, pass, cleared } = longRun({ ranBeforeMs: LONG_RUN_SECONDS * 1000 });
    pass(5);
    expect(w.askingLong()).not.toBeNull();
    expect(w.answer("continue", ANSWERER_CODE.card, "no_progress")).toBe(false);
    expect(w.askingLong()).not.toBeNull();
    expect(w.answer("continue", ANSWERER_CODE.card, "long_run")).toBe(true);
    expect(cleared()).toBe(1);
    pass(10 * 3600);
    expect(asked).toHaveLength(1);
  });

  it("takes the question away with the run when it ends, and tells that the app ended it", () => {
    const { w, pass, cleared, trace } = longRun({ ranBeforeMs: LONG_RUN_SECONDS * 1000 });
    pass(5);
    w.finish();
    expect(w.askingLong()).toBeNull();
    expect(cleared()).toBe(1);
    expect(trace.snapshot().filter((e) => e.e.startsWith("dialog_"))).toMatchObject([
      { e: "dialog_shown", v: "clock", n: LONG_RUN_SECONDS + 5 },
      { e: "dialog_choice", v: "dismiss", m: ANSWERER_CODE.app },
    ]);
  });

  it("is never asked without the queue's four-hour policy", () => {
    const t = clockAt(0);
    const trace = new ExportTrace(t.clock);
    const w = new RunWatch(trace, 60_000, t.clock, undefined, {
      enforce: () => true,
      idleRule: () => true,
      onStall: () => undefined,
    });
    for (let s = 0; s < 5 * 3600; s += 5) {
      t.advance(5000);
      w.chunk(block(s, s * 33));
      w.tick();
    }
    expect(w.askingLong()).toBeNull();
    expect(trace.snapshot().some((e) => e.e === "dialog_shown")).toBe(false);
  });
});

describe("RunWatch.timedWork: a run's time is the export working only when the watch saw it work throughout (art-daddy/backlog#366)", () => {
  /** A watch as the queue runs it (the idle rule on, the four-hour question with what earlier attempts carried), or with no
   *  policy at all (a run in the page alone). `pass` plays the run on in the watch's five-second ticks: the render makes a
   *  picture at each, or stands still with its processes doing `activity`. */
  function run(
    over: {
      policy?: false;
      enforce?: () => boolean;
      ranBeforeMs?: number;
      keptGoing?: boolean;
    } = {},
  ) {
    const t = clockAt(0);
    const trace = new ExportTrace(t.clock);
    const w = new RunWatch(
      trace,
      60_000,
      t.clock,
      undefined,
      over.policy === false
        ? undefined
        : {
            enforce: over.enforce ?? (() => true),
            idleRule: () => true,
            onStall: () => undefined,
            longRun: {
              ranBeforeMs: over.ranBeforeMs ?? 0,
              keptGoing: over.keptGoing === true,
              onAsk: () => undefined,
            },
          },
    );
    let frame = 0;
    let cpu = 0;
    const mark = () => w.chunk(formatActivityMark({ cpuMs: cpu, readBytes: 0 }));
    mark();
    const pass = (seconds: number, activity: Activity | "moving" = "moving") => {
      for (let s = 0; s < seconds; s += 5) {
        t.advance(5000);
        if (activity === "moving") {
          frame++;
          w.chunk(block(frame, frame * 33));
        }
        // The app process prints its activity marks whether or not the render moves.
        const doing = activity === "moving" ? BUSY : activity;
        if (doing !== "none") {
          cpu += 5 * doing.cpuMsPerSecond;
          mark();
        }
        w.tick();
      }
    };
    /** The PC asleep, or the page not running: no tick for `seconds`, then the clock has moved on. */
    const unseen = (seconds: number) => t.advance(seconds * 1000);
    const ends = () => {
      w.finish();
      return w.timedWork();
    };
    return { w, pass, unseen, ends };
  }

  it("is true for a run that moved all along, with the queue's policy or with none", () => {
    for (const over of [{}, { policy: false as const }]) {
      const { pass, ends } = run(over);
      pass(20 * 60);
      expect(ends()).toBe(true);
    }
  });

  it("is false once the run stood still long enough for the rule, even when it moved again and finished", () => {
    const { w, pass, ends } = run();
    pass(60);
    pass(STALL_STOP_SECONDS, IDLE);
    expect(w.asking()).not.toBeNull();
    pass(60); // it moves again: the question goes by itself
    expect(w.asking()).toBeNull();
    expect(ends()).toBe(false);
  });

  it("is false for a stall the switch kept the question from, and for a busy one at its ceiling", () => {
    const off = run({ enforce: () => false });
    off.pass(60);
    off.pass(STALL_STOP_SECONDS, IDLE);
    expect(off.w.asking()).toBeNull(); // nothing was asked
    off.pass(60);
    expect(off.ends()).toBe(false);

    const busy = run();
    busy.pass(60);
    busy.pass(BUSY_RUN_CEILING_SECONDS, BUSY);
    expect(busy.w.asking()).toMatchObject({ kind: "spinning" });
    busy.pass(60);
    expect(busy.ends()).toBe(false);
  });

  // QA's row N (art-daddy/backlog#366): a run held before its first picture, under the rule's 5 minutes there, was learned as
  // this PC's pace, and a later long export of its kind was asked "This export will take many hours".
  it("is false for a standstill shorter than the rule while the processes did nothing: before the first picture and after it, with a policy or none", () => {
    for (const over of [{}, { policy: false as const }]) {
      const held = run(over);
      held.pass(240, IDLE); // held before its first picture: nothing asked, the rule waits 5 min there
      held.pass(60);
      expect(held.w.asking()).toBeNull();
      expect(held.ends()).toBe(false);

      const paused = run(over);
      paused.pass(60);
      paused.pass(STANDSTILL_SECONDS, IDLE);
      paused.pass(60);
      expect(paused.ends()).toBe(false);
    }
  });

  it("is true for a shorter idle standstill, for a standstill with the processes busy, and for one whose activity could not be read", () => {
    const short = run();
    short.pass(60);
    short.pass(STANDSTILL_SECONDS - 5, IDLE);
    short.pass(60);
    expect(short.ends()).toBe(true);

    const busy = run();
    busy.pass(60);
    busy.pass(STALL_STOP_SECONDS, BUSY); // heavy frames: a standstill, not waiting
    busy.pass(60);
    expect(busy.w.asking()).toBeNull();
    expect(busy.ends()).toBe(true);

    const unread = run();
    unread.pass(60);
    unread.pass(STALL_STOP_SECONDS - 5, "none");
    unread.pass(60);
    expect(unread.ends()).toBe(true);
  });

  it("is false once the run reached four hours: its own, those its earlier attempts ran, or after a Keep going they carried", () => {
    const own = run();
    own.pass(LONG_RUN_SECONDS);
    expect(own.w.askingLong()).not.toBeNull();
    expect(own.ends()).toBe(false);

    const carried = run({ ranBeforeMs: (LONG_RUN_SECONDS - 600) * 1000 });
    carried.pass(600);
    expect(carried.ends()).toBe(false);

    const keptGoing = run({ ranBeforeMs: (LONG_RUN_SECONDS - 600) * 1000, keptGoing: true });
    keptGoing.pass(600);
    expect(keptGoing.w.askingLong()).toBeNull(); // never asked again, and still not a time to learn
    expect(keptGoing.ends()).toBe(false);

    const under = run({ ranBeforeMs: (LONG_RUN_SECONDS - 600) * 1000 });
    under.pass(595);
    expect(under.ends()).toBe(true);
  });

  it("is false for a run the watch did not see for a while (the PC asleep, the page not running), with or without a policy", () => {
    for (const over of [{}, { policy: false as const }]) {
      const slept = run(over);
      slept.pass(60);
      slept.unseen(SLEEP_GAP_SECONDS + 1);
      slept.pass(60);
      expect(slept.ends()).toBe(false);

      // The run ended in the gap, before another tick came: the end sees it too.
      const endedAsleep = run(over);
      endedAsleep.pass(60);
      endedAsleep.unseen(2 * 3600);
      expect(endedAsleep.ends()).toBe(false);

      // A gap within the ticks' rhythm is not one.
      const late = run(over);
      late.pass(60);
      late.unseen(SLEEP_GAP_SECONDS - 5); // and the next tick's own 5 s make it the whole limit, not more
      late.pass(60);
      expect(late.ends()).toBe(true);
    }
  });
});

describe("RunWatch while the app holds the export because the PC is short of memory (art-daddy/backlog#600)", () => {
  const PAUSED = "artdaddy_paused=memory\n";
  const RESUMED = "artdaddy_resumed\n";
  /** Held processes use nothing. */
  const FROZEN: Activity = { cpuMsPerSecond: 0 };

  /** A watch as the queue runs it: the idle rule on (unless `idleRule` is false) and the four-hour question with what earlier
   *  attempts ran. `pass` plays the run on in the queue's five-second ticks, a new picture at each or standing still with its
   *  processes doing `activity`, the app process's mark at every tick. `held` plays a hold as the app process says it: once
   *  when it begins and again with every mark. Each question is kept with when it was asked, in seconds from the start. */
  function holding(over: { idleRule?: boolean; ranBeforeMs?: number } = {}) {
    const t = clockAt(0);
    const trace = new ExportTrace(t.clock);
    const at = () => t.clock() / 1000;
    const asked: Array<{ kind: StallKind; seconds: number; at: number }> = [];
    const askedLong: Array<{ seconds: number; at: number }> = [];
    let cleared = 0;
    let clearedLong = 0;
    const w = new RunWatch(trace, 60_000, t.clock, undefined, {
      enforce: () => true,
      idleRule: () => over.idleRule !== false,
      onStall: (kind, seconds) => asked.push({ kind, seconds, at: at() }),
      onCleared: () => cleared++,
      longRun: {
        ranBeforeMs: over.ranBeforeMs ?? 0,
        onAsk: (seconds) => askedLong.push({ seconds, at: at() }),
        onCleared: () => clearedLong++,
      },
    });
    let frame = 0;
    let cpu = 0;
    let read = 0;
    const mark = () => formatActivityMark({ cpuMs: cpu, readBytes: read });
    /** Five seconds of `activity` on the processes' counters, and the mark that says so ("" when it cannot be read). */
    const use = (activity: Activity) => {
      if (activity === "none") return "";
      cpu += 5 * activity.cpuMsPerSecond;
      read += 5 * (activity.readBytesPerSecond ?? 0);
      return mark();
    };
    w.chunk(mark());
    const pass = (seconds: number, activity: Activity | "moving" = "moving") => {
      for (let s = 0; s < seconds; s += 5) {
        t.advance(5000);
        if (activity === "moving") {
          frame++;
          w.chunk(block(frame, frame * 33));
        }
        const said = use(activity === "moving" ? BUSY : activity);
        if (said) w.chunk(said);
        w.tick();
      }
    };
    const held = (seconds: number, activity: Activity = FROZEN) => {
      w.chunk(PAUSED);
      for (let s = 0; s < seconds; s += 5) {
        t.advance(5000);
        w.chunk(use(activity) + PAUSED);
        w.tick();
      }
    };
    const resumed = () => w.chunk(RESUMED + mark());
    const events = (name: string) => trace.snapshot().filter((e) => e.e === name);
    return {
      t,
      w,
      at,
      asked,
      askedLong,
      pass,
      held,
      resumed,
      events,
      cleared: () => cleared,
      clearedLong: () => clearedLong,
    };
  }

  it("takes the hold out of the no-progress count and out of the run's time, and asks nothing while it lasts", () => {
    const { w, asked, pass, held, resumed, events } = holding();
    pass(60);
    held(600);
    expect(w.paused()).toBe(true);
    expect(asked).toEqual([]);
    expect(events("stall_detected")).toEqual([]);
    expect(w.ranMs()).toBe(60_000);
    resumed();
    expect(w.paused()).toBe(false);
    pass(STALL_STOP_SECONDS - 5, IDLE);
    expect(asked).toEqual([]);
    pass(5, IDLE);
    // A whole idle limit of its own after the hold: the ten minutes held count for nothing.
    expect(asked).toEqual([
      { kind: "frozen", seconds: STALL_STOP_SECONDS, at: 660 + STALL_STOP_SECONDS },
    ]);
    expect(w.ranMs()).toBe((60 + STALL_STOP_SECONDS) * 1000);
  });

  it("says neither working nor idle while held, whatever the held processes report, and reads them afresh after", () => {
    for (const activity of [FROZEN, IDLE, BUSY, DISK]) {
      const { w, pass, held, resumed } = holding();
      pass(60);
      expect(w.busy()).toBe(true);
      held(60, activity);
      expect(w.busy()).toBeNull();
      expect(w.busyParts()).toEqual([]);
      resumed();
      pass(BUSY_WINDOW_SECONDS, BUSY);
      expect(w.busy()).toBe(true);
    }
  });

  it("counts the four-hour question's running without the hold", () => {
    const { askedLong, pass, held, resumed } = holding({
      ranBeforeMs: (LONG_RUN_SECONDS - 120) * 1000,
    });
    pass(60);
    held(600);
    expect(askedLong).toEqual([]);
    resumed();
    pass(55);
    expect(askedLong).toEqual([]);
    pass(5);
    expect(askedLong).toEqual([{ seconds: LONG_RUN_SECONDS, at: 720 }]);
  });

  it("takes the no-progress question away when the hold begins: the export is not standing still, the app holds it", () => {
    const { w, pass, held, cleared, events } = holding();
    pass(60);
    pass(STALL_STOP_SECONDS, IDLE);
    expect(w.asking()).toMatchObject({ kind: "frozen" });
    held(5);
    expect(w.asking()).toBeNull();
    expect(cleared()).toBe(1);
    expect(events("dialog_choice")).toMatchObject([{ v: "dismiss", m: ANSWERER_CODE.app }]);
  });

  it("keeps the four-hour question up through a hold for the person to answer, and asks nothing more", () => {
    const { w, asked, askedLong, pass, held, resumed, clearedLong } = holding({
      ranBeforeMs: LONG_RUN_SECONDS * 1000,
    });
    pass(5);
    expect(w.askingLong()).not.toBeNull();
    held(600);
    expect(w.askingLong()).not.toBeNull();
    expect(clearedLong()).toBe(0);
    expect(asked).toEqual([]);
    resumed();
    expect(w.answer("continue", ANSWERER_CODE.card, "long_run")).toBe(true);
    expect(clearedLong()).toBe(1);
    expect(askedLong).toHaveLength(1);
  });

  it("asks neither question while held: the four-hour one that made way comes back after the hold, not in it", () => {
    const { w, askedLong, pass, held, resumed } = holding({
      ranBeforeMs: LONG_RUN_SECONDS * 1000,
    });
    pass(5);
    pass(STALL_STOP_SECONDS, IDLE);
    expect(w.asking()).not.toBeNull(); // it took the four-hour question's place
    expect(w.askingLong()).toBeNull();
    held(600);
    expect(w.asking()).toBeNull();
    expect(w.askingLong()).toBeNull();
    expect(askedLong).toHaveLength(1);
    resumed();
    pass(5);
    expect(askedLong).toEqual([
      { seconds: LONG_RUN_SECONDS + 5, at: 5 },
      {
        seconds: LONG_RUN_SECONDS + 5 + STALL_STOP_SECONDS + 5,
        at: 5 + STALL_STOP_SECONDS + 600 + 5,
      },
    ]);
  });

  it("ends a hold the app stops saying ACTIVITY_STALE_SECONDS after it last said it, and counts it only until then", () => {
    // The idle rule off: with no activity read, the idle limit alone is the rule.
    const { w, asked, pass } = holding({ idleRule: false });
    pass(60);
    w.chunk(PAUSED);
    pass(ACTIVITY_STALE_SECONDS, "none");
    expect(w.paused()).toBe(true);
    pass(5, "none");
    expect(w.paused()).toBe(false); // the app process may be gone
    pass(100, "none");
    w.chunk(PAUSED);
    expect(w.paused()).toBe(true);
    w.chunk(RESUMED);
    expect(w.paused()).toBe(false);
    pass(70, "none");
    expect(asked).toEqual([]);
    pass(5, "none");
    // The silence counts from the last picture at 60 s, without the 20 s the hold was said for.
    expect(asked).toEqual([
      {
        kind: "frozen",
        seconds: STALL_STOP_SECONDS,
        at: 60 + ACTIVITY_STALE_SECONDS + STALL_STOP_SECONDS,
      },
    ]);
  });

  it("takes out a hold that ends before the next tick: memory came back within seconds", () => {
    const { t, w, asked, pass, resumed } = holding();
    pass(60);
    w.chunk(PAUSED);
    t.advance(4000);
    resumed();
    expect(w.paused()).toBe(false);
    pass(STALL_STOP_SECONDS - 5, IDLE);
    expect(asked).toEqual([]);
    pass(5, IDLE);
    expect(asked).toEqual([
      { kind: "frozen", seconds: STALL_STOP_SECONDS, at: 64 + STALL_STOP_SECONDS },
    ]);
  });

  it("takes the time the PC slept during a hold out once, not twice", () => {
    const { t, w, asked, pass, held, resumed } = holding();
    pass(60);
    held(100);
    t.advance(600_000); // asleep: no tick and no mark
    held(100);
    resumed();
    expect(w.ranMs()).toBe(60_000);
    pass(STALL_STOP_SECONDS - 5, IDLE);
    expect(asked).toEqual([]);
    pass(5, IDLE);
    expect(asked).toEqual([
      { kind: "frozen", seconds: STALL_STOP_SECONDS, at: 860 + STALL_STOP_SECONDS },
    ]);
  });

  it("does nothing with a let-go mark when nothing is held", () => {
    const { w, pass } = holding();
    pass(600);
    expect(w.busy()).toBe(true);
    w.chunk(RESUMED);
    expect(w.paused()).toBe(false);
    expect(w.busy()).toBe(true); // what the processes did is still what they do
    pass(600);
    w.finish();
    expect(w.timedWork()).toBe(true);
  });

  it("keeps a hold out of the longest gap, and never learns a held run's time as this PC's pace", () => {
    const { w, pass, held, resumed } = holding();
    pass(60);
    held(600);
    resumed();
    pass(60);
    expect(w.finish()).toBe(5);
    expect(w.timedWork()).toBe(false);
  });

  it("asks the same questions after the same running, however long the hold (property)", () => {
    type Step = { seconds: number; activity: Activity | "moving" };
    const step = fc.record({
      seconds: fc.integer({ min: 1, max: 40 }).map((n) => n * 5),
      activity: fc.constantFrom<Activity | "moving">("moving", IDLE, BUSY, DISK, "none"),
    });
    const play = (before: Step[], after: Step[], ranBeforeMs: number, heldSeconds: number) => {
      const run = holding({ ranBeforeMs });
      for (const s of before) run.pass(s.seconds, s.activity);
      const from = run.at();
      run.held(heldSeconds);
      run.resumed();
      for (const s of after) run.pass(s.seconds, s.activity);
      const longest = run.w.finish();
      const unheld = (at: number) => (at > from ? at - heldSeconds : at);
      return {
        asked: run.asked.map((q) => ({ ...q, at: unheld(q.at) })),
        askedLong: run.askedLong.map((q) => ({ ...q, at: unheld(q.at) })),
        cleared: run.cleared(),
        clearedLong: run.clearedLong(),
        ranMs: run.w.ranMs(),
        longest,
      };
    };
    fc.assert(
      fc.property(
        fc.array(step, { minLength: 1, maxLength: 6 }),
        fc.array(step, { maxLength: 6 }),
        fc.constantFrom(0, (LONG_RUN_SECONDS - 900) * 1000),
        fc.integer({ min: 1, max: 240 }),
        fc.integer({ min: 1, max: 240 }),
        (before, after, ranBeforeMs, a, b) => {
          expect(play(before, after, ranBeforeMs, a * 5)).toEqual(
            play(before, after, ranBeforeMs, b * 5),
          );
        },
      ),
      { numRuns: 150 },
    );
  }, 60_000);
});

describe("SleepWatch: whether the PC slept after the render, while the file was checked and saved (art-daddy/backlog#366)", () => {
  /** A watch on a fake clock, ticked every 5 s as the queue ticks it after a render. */
  function watching() {
    const t = clockAt(0);
    const watch = new SleepWatch(t.clock);
    const pass = (seconds: number) => {
      for (let s = 0; s < seconds; s += 5) {
        t.advance(5000);
        watch.tick();
      }
    };
    return { t, watch, pass };
  }

  it("has not slept while its ticks come in their rhythm, however long that goes on", () => {
    const { watch, pass } = watching();
    pass(3600);
    expect(watch.slept()).toBe(false);
  });

  it("has slept after a gap between two ticks longer than the rhythm, and says so from then on", () => {
    const { t, watch, pass } = watching();
    pass(20);
    t.advance((SLEEP_GAP_SECONDS + 1) * 1000);
    pass(5);
    pass(600);
    expect(watch.slept()).toBe(true);
  });

  it("has slept when the reading comes after a gap with no tick since: the PC woke and the export settled at once", () => {
    const { t, watch, pass } = watching();
    pass(20);
    t.advance((SLEEP_GAP_SECONDS + 1) * 1000);
    expect(watch.slept()).toBe(true);
  });

  it("has not slept over a gap just within the limit", () => {
    const { t, watch, pass } = watching();
    pass(20);
    t.advance(SLEEP_GAP_SECONDS * 1000);
    expect(watch.slept()).toBe(false);
    pass(5);
    expect(watch.slept()).toBe(false);
  });
});

describe("RunWatch", () => {
  function watch(totalMs = 60_000) {
    const t = clockAt();
    const trace = new ExportTrace(t.clock);
    return { t, trace, watch: new RunWatch(trace, totalMs, t.clock) };
  }

  it("notes the first movement as the rendering stage, once", () => {
    const { watch: w, trace } = watch();
    w.chunk(block(10, 400));
    w.chunk(block(20, 800));
    expect(trace.snapshot().filter((e) => e.e === "stage")).toEqual([
      { e: "stage", t: 0, v: "rendering", n: 0, m: 0 },
    ]);
  });

  it("reads progress split across chunks anywhere", () => {
    const { watch: w, t } = watch();
    const text = block(10, 400) + block(20, 800);
    for (let i = 0; i < text.length; i += 7) w.chunk(text.slice(i, i + 7));
    t.advance(3000);
    expect(w.percentReached()).toBe(1); // 800 ms of 60 s
  });

  it("does not take a repeated block for life: ffmpeg prints one every half second even when stuck", () => {
    const { watch: w, trace, t } = watch();
    w.chunk(block(100, 3300));
    for (let second = 0; second < 90; second++) {
      t.advance(1000);
      w.chunk(block(100, 3300)); // the same numbers again
      w.tick();
    }
    const stalls = trace.snapshot().filter((e) => e.e === "stall_detected");
    expect(stalls).toHaveLength(1);
    expect(stalls[0].n).toBeGreaterThanOrEqual(STALL_LOG_SECONDS);
    expect(stalls[0].m).toBe(6); // 3300 ms of 60 s
  });

  it("logs a stall once per gap, and again for the next gap", () => {
    const { watch: w, trace, t } = watch();
    w.chunk(block(1, 100));
    t.advance(70_000);
    w.tick();
    w.tick();
    expect(trace.snapshot().filter((e) => e.e === "stall_detected")).toHaveLength(1);
    w.chunk(block(2, 200)); // it moved again
    t.advance(65_000);
    w.tick();
    expect(trace.snapshot().filter((e) => e.e === "stall_detected")).toHaveLength(2);
  });

  it("logs nothing for an export that keeps moving, however long it takes", () => {
    const { watch: w, trace, t } = watch(3_600_000);
    for (let i = 1; i <= 2000; i++) {
      t.advance(5000);
      w.chunk(block(i * 10, i * 330));
      w.tick();
    }
    expect(trace.snapshot().filter((e) => e.e === "stall_detected")).toHaveLength(0);
    expect(w.finish()).toBe(5);
    expect(trace.snapshot().filter((e) => e.e === "heartbeat_gap")).toHaveLength(0);
  });

  it("counts a reset of the counters (the next step of a segmented render) as movement", () => {
    const { watch: w, trace, t } = watch();
    w.chunk(block(500, 16_000));
    t.advance(50_000);
    w.chunk(block(3, 100)); // a new step starts counting from the top
    t.advance(50_000);
    w.tick();
    expect(trace.snapshot().filter((e) => e.e === "stall_detected")).toHaveLength(0);
  });

  it("reports the longest gap at the end, and records it when it is worth a line", () => {
    const { watch: w, trace, t } = watch();
    w.chunk(block(1, 100));
    t.advance(12_000);
    w.chunk(block(2, 200));
    t.advance(3_000);
    w.chunk(block(3, 300));
    expect(w.finish()).toBe(12);
    expect(trace.snapshot().find((e) => e.e === "heartbeat_gap")).toMatchObject({ n: 12 });
  });

  it("counts a stall that was never followed by movement when the run ends", () => {
    const { watch: w, trace, t } = watch();
    w.chunk(block(1, 100));
    t.advance(130_000);
    expect(w.finish()).toBe(130);
    const events = trace.snapshot().map((e) => e.e);
    expect(events).toContain("stall_detected");
    expect(events).toContain("heartbeat_gap");
  });

  it("measures a slow start (no movement at all) from when the watch began", () => {
    const { watch: w, trace, t } = watch();
    t.advance(61_000);
    w.tick();
    expect(trace.snapshot()).toEqual([{ e: "stall_detected", t: 61_000, v: "", n: 61, m: 0 }]);
  });

  it("copes with a total length of zero and garbage in the stream", () => {
    const { watch: w, trace } = watch(0);
    w.chunk("garbage\n\u0000\nprogress=continue\n");
    w.chunk(block(5, 100));
    expect(w.percentReached()).toBe(0);
    expect(trace.snapshot().length).toBeGreaterThan(0);
  });

  it("keeps room for how an export ended when it stalls again and again", () => {
    // A thrashing export that trickles a frame a minute is the case the trace exists for: its stalls
    // must not use up the slots kept back for the guard, the cancel and the outcome.
    const { watch: w, trace, t } = watch();
    w.chunk(block(1, 100));
    for (let gap = 0; gap < 40; gap++) {
      t.advance((STALL_LOG_SECONDS + 5) * 1000);
      w.tick();
      w.chunk(block(gap + 2, (gap + 2) * 100));
    }
    expect(trace.snapshot().filter((e) => e.e === "stall_detected")).toHaveLength(
      MAX_STALLS_LOGGED,
    );
    expect(trace.record("stage", "checking")).toBe(true);
    expect(trace.record("stage", "saving")).toBe(true);
    expect(trace.record("guard_tripped", "resident")).toBe(true);
    expect(trace.record("cancelled", "person_card")).toBe(true);
    expect(trace.record("outcome", "failed")).toBe(true);
    expect(trace.snapshot().at(-1)?.e).toBe("outcome");
  });

  it("still says how long the longest silence was when more stalls happened than it records", () => {
    const { watch: w, trace, t } = watch();
    w.chunk(block(1, 100));
    for (let gap = 0; gap < 10; gap++) {
      t.advance(70_000);
      w.tick();
      w.chunk(block(gap + 2, (gap + 2) * 100));
    }
    t.advance(300_000); // the longest silence comes last, after the stall cap was reached
    expect(w.finish()).toBe(300);
    expect(trace.snapshot().find((e) => e.e === "heartbeat_gap")).toMatchObject({ n: 300 });
  });
});
