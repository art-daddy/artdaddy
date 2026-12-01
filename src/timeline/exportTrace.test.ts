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
  BUSY_RUN_CEILING_SECONDS,
  BUSY_START_CEILING_SECONDS,
  ENDING_RESERVE,
  ExportTrace,
  MAX_STALLS_LOGGED,
  RunWatch,
  SLOW_START_SECONDS,
  STALL_LOG_SECONDS,
  STALL_STOP_SECONDS,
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

describe("RunWatch stopping a stalled export", () => {
  // These pin the 0.27.0 rule, which is what the switch `idle_rule` restores: the idle limits alone, whatever the
  // processor and the disk are doing. The rule that reads the activity is in the next block.
  function enforced(over: { enforce?: () => boolean; totalMs?: number } = {}) {
    const t = clockAt();
    const trace = new ExportTrace(t.clock);
    const stops: Array<[string, number, number]> = [];
    const w = new RunWatch(trace, over.totalMs ?? 60_000, t.clock, undefined, {
      enforce: over.enforce ?? (() => true),
      idleRule: () => false,
      onStall: (kind, seconds, percent) => stops.push([kind, seconds, percent]),
    });
    /** Time passes in the 5 s steps the queue's timer takes. */
    const pass = (seconds: number) => {
      for (let s = 0; s < seconds; s += 5) {
        t.advance(5000);
        w.tick();
      }
    };
    return { t, trace, w, stops, pass };
  }

  it("stops a run that has made no progress for as long as the tier allows, and not before", () => {
    const { w, stops, pass } = enforced();
    w.chunk(block(100, 3300));
    pass(STALL_STOP_SECONDS - 5);
    expect(stops).toEqual([]);
    pass(5);
    expect(stops).toEqual([["frozen", STALL_STOP_SECONDS, 6]]); // 3300 ms of 60 s: where it got to
  });

  it("stops an export that never started moving after the longer allowance for a slow start", () => {
    const { stops, pass } = enforced();
    pass(SLOW_START_SECONDS - 5);
    expect(stops).toEqual([]);
    pass(5);
    expect(stops).toEqual([["slow_start", SLOW_START_SECONDS, 0]]);
    expect(SLOW_START_SECONDS).toBeGreaterThan(STALL_STOP_SECONDS);
  });

  it("never stops an export that keeps moving, however slowly: a block that differs is life", () => {
    const { w, stops, pass } = enforced({ totalMs: 3_600_000 });
    for (let i = 1; i <= 400; i++) {
      pass(STALL_STOP_SECONDS - 10); // nearly as long as the allowance, every time
      w.chunk(block(i, i * 33));
    }
    expect(stops).toEqual([]);
  });

  it("does not take a repeated block for life, and does stop on it", () => {
    const { w, stops, pass } = enforced();
    w.chunk(block(100, 3300));
    for (let s = 0; s < STALL_STOP_SECONDS + 10; s += 5) {
      w.chunk(block(100, 3300)); // ffmpeg prints the same block again while it is stuck
      pass(5);
    }
    expect(stops).toHaveLength(1);
  });

  it("stops once, however long the process takes to die", () => {
    const { w, stops, pass } = enforced();
    w.chunk(block(1, 100));
    pass(STALL_STOP_SECONDS * 5);
    expect(stops).toHaveLength(1);
  });

  it("does not count the time the PC was asleep as the export standing still", () => {
    const { t, w, stops, pass } = enforced();
    w.chunk(block(100, 3300));
    pass(30);
    t.advance(2 * 3600_000); // the lid was closed for two hours: no tick ran
    w.tick();
    expect(stops).toEqual([]);
    pass(STALL_STOP_SECONDS - 60); // awake again, and still not long enough
    expect(stops).toEqual([]);
    pass(70);
    expect(stops).toHaveLength(1); // it only counts the time it was watched
  });

  it("only logs, as before, when the switch is off, and starts stopping the moment it is switched on", () => {
    let on = false;
    const { w, trace, stops, pass } = enforced({ enforce: () => on });
    w.chunk(block(100, 3300));
    pass(STALL_STOP_SECONDS + 20);
    expect(stops).toEqual([]);
    expect(trace.snapshot().filter((e) => e.e === "stall_detected")).toHaveLength(1); // the 60 s log
    on = true;
    pass(5);
    expect(stops).toHaveLength(1);
  });

  it("tells the story of the stop, in the slots kept back for endings, even after many logged stalls", () => {
    const { w, trace, pass } = enforced({ enforce: () => false });
    for (let i = 1; i <= MAX_STALLS_LOGGED + 4; i++) {
      w.chunk(block(i, i * 100));
      pass(STALL_LOG_SECONDS + 5);
    }
    const before = trace.snapshot().filter((e) => e.e === "stall_detected").length;
    expect(before).toBe(MAX_STALLS_LOGGED);
    const again = enforced();
    again.w.chunk(block(1, 100));
    again.pass(STALL_STOP_SECONDS);
    expect(again.trace.snapshot().at(-1)).toMatchObject({
      e: "stall_detected",
      v: "frozen",
      n: STALL_STOP_SECONDS,
    });
  });

  it("is told nothing by a watch with no policy (an adopted export has none): it logs and never stops", () => {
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

  it("does not take the end of the run for a stall: finishing a render that was just under the limit stops nothing", () => {
    const { t, w, trace, stops, pass } = enforced();
    w.chunk(block(100, 3300));
    pass(STALL_STOP_SECONDS - 5);
    t.advance(8_000); // the process exits on its own, between two ticks, past the limit
    const longest = w.finish();
    expect(stops).toEqual([]);
    expect(trace.snapshot().some((e) => e.e === "stall_detected" && e.v)).toBe(false);
    expect(longest).toBeGreaterThanOrEqual(STALL_STOP_SECONDS); // but the silence is still reported
  });

  // Found by review: before ffmpeg starts, and at every step, the app process hashes every source, which prints no
  // progress. On a big project on a slow drive that is minutes of silence from a job that is working.
  it("takes the app process's word that it is still checking the sources as life, before the first frame and between steps", () => {
    const { w, stops, pass } = enforced();
    for (let i = 1; i <= 120; i++) {
      w.chunk(`artdaddy_verify=${i * 40}\n`); // ten minutes of checking, a beat every five seconds
      pass(5);
    }
    expect(stops).toEqual([]);
    // Then ffmpeg starts and moves: still nothing to stop, and the slow-start clock was measured from the last beat.
    w.chunk(block(10, 400));
    pass(STALL_STOP_SECONDS - 5);
    expect(stops).toEqual([]);
  });

  it("still stops a job whose checking says nothing for as long as the tier allows, and one whose beats stop", () => {
    const first = enforced();
    first.pass(SLOW_START_SECONDS); // no beat at all
    expect(first.stops).toEqual([["slow_start", SLOW_START_SECONDS, 0]]);
    const second = enforced();
    for (let i = 1; i <= 10; i++) {
      second.w.chunk(`artdaddy_verify=${i}\n`);
      second.pass(5);
    }
    second.pass(SLOW_START_SECONDS); // the beats end, and the silence that follows counts from the last one
    expect(second.stops).toHaveLength(1);
  });

  it("takes the marker of a new step as life, and a repeat of the same beat as none", () => {
    const { w, stops, pass } = enforced();
    w.chunk(block(100, 3300));
    for (let step = 1; step <= 5; step++) {
      pass(STALL_STOP_SECONDS - 20); // the last step's work
      w.chunk(`artdaddy_step=${step}\n`); // the next step starts: the clock starts again
    }
    expect(stops).toEqual([]);
    // The same count again and again is not a heartbeat: it says nothing happened.
    const repeated = enforced();
    repeated.w.chunk(block(100, 3300));
    for (let s = 0; s < STALL_STOP_SECONDS + 10; s += 5) {
      repeated.w.chunk("artdaddy_verify=7\n");
      repeated.pass(5);
    }
    expect(repeated.stops).toHaveLength(1);
  });
});

/** What the app process says about the export's processors, as the page sees it. The processor time counts every thread, so
 *  a busy export can use more than a second of it every second. */
type Activity = { cpuMsPerSecond: number; readBytesPerSecond?: number } | "none";
const IDLE: Activity = { cpuMsPerSecond: 1 }; // waiting for something that never comes
const BUSY: Activity = { cpuMsPerSecond: 1500 };
const DISK: Activity = { cpuMsPerSecond: 3, readBytesPerSecond: 200_000 }; // the processor waits, the drive reads

describe("RunWatch stopping a stalled export only when it is idle (the idle rule)", () => {
  /** Time passes in the 5 s steps of the queue's timer; at every step the app process's mark arrives, then the tick.
   *  The sampler's first mark comes with the start, as the native one does. */
  function watched(
    over: { idleRule?: () => boolean; enforce?: () => boolean; startMark?: boolean } = {},
  ) {
    const t = clockAt(0);
    const trace = new ExportTrace(t.clock);
    const stops: Array<[string, number]> = [];
    const w = new RunWatch(trace, 60_000, t.clock, undefined, {
      enforce: over.enforce ?? (() => true),
      idleRule: over.idleRule ?? (() => true),
      onStall: (kind, seconds) => stops.push([kind, seconds]),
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
    return { t, trace, w, stops, pass };
  }

  it("does not stop a busy export at the old limits: seven minutes without a picture, the processors full, is a heavy project and not a hang", () => {
    const { w, stops, pass } = watched();
    pass(5, BUSY);
    w.chunk(block(0, 0)); // ffmpeg's first report, with no picture yet
    pass(420, BUSY); // the encoder holds its first picture back (0.27.0 stopped it 180 s after the first report)
    expect(stops).toEqual([]);
    w.chunk(block(1, 33)); // the first picture
    pass(STALL_STOP_SECONDS + 100, BUSY); // and a long silence after it (0.27.0 stopped it at 180 s again)
    expect(stops).toEqual([]);
  });

  it("stops an idle export at the old limits, no sooner and no later: 5 minutes before its first report, 3 after", () => {
    const never = watched();
    never.pass(SLOW_START_SECONDS - 5, IDLE);
    expect(never.stops).toEqual([]);
    never.pass(5, IDLE);
    expect(never.stops).toEqual([["slow_start", SLOW_START_SECONDS]]);
    const frozen = watched();
    frozen.pass(60, BUSY);
    frozen.w.chunk(block(100, 3300)); // it moved, and then froze
    frozen.pass(STALL_STOP_SECONDS - 5, IDLE);
    expect(frozen.stops).toEqual([]);
    frozen.pass(5, IDLE);
    expect(frozen.stops).toEqual([["frozen", STALL_STOP_SECONDS]]); // the busy time before the freeze does not count
  });

  it("does not take a slow drive for idle: the processor waits and the disk reads", () => {
    const { w, stops, pass } = watched();
    w.chunk(block(0, 0));
    pass(SLOW_START_SECONDS + 300, DISK);
    expect(stops).toEqual([]);
  });

  it("stops a spinning export at the ceiling: 30 minutes for its first picture, 15 between pictures (the owner's numbers)", () => {
    const never = watched();
    never.pass(30 * 60 - 5, BUSY);
    expect(never.stops).toEqual([]);
    never.pass(5, BUSY);
    expect(never.stops).toEqual([["slow_start", 30 * 60]]);
    const spinning = watched();
    spinning.w.chunk(block(10, 330));
    spinning.pass(15 * 60 - 5, BUSY);
    expect(spinning.stops).toEqual([]);
    spinning.pass(5, BUSY);
    expect(spinning.stops).toEqual([["spinning", 15 * 60]]);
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

  it("never stops early without a reading, or on one that is too old; only the ceilings can", () => {
    const dark = watched({ startMark: false });
    dark.w.chunk(block(100, 3300));
    dark.pass(BUSY_RUN_CEILING_SECONDS - 5, "none");
    expect(dark.stops).toEqual([]); // no mark ever: not idle, only unknown
    dark.pass(5, "none");
    expect(dark.stops).toEqual([["spinning", BUSY_RUN_CEILING_SECONDS]]);
    const died = watched();
    died.pass(60, IDLE);
    died.w.chunk(block(100, 3300));
    died.pass(40, IDLE); // marks for a while, then the reader dies
    died.pass(BUSY_RUN_CEILING_SECONDS - 40 - 5, "none");
    expect(died.stops).toEqual([]);
    died.pass(5, "none");
    expect(died.stops).toEqual([["spinning", BUSY_RUN_CEILING_SECONDS]]);
    const unseen = watched({ startMark: false });
    unseen.pass(BUSY_START_CEILING_SECONDS, "none");
    expect(unseen.stops).toEqual([["slow_start", BUSY_START_CEILING_SECONDS]]);
  });

  it("waits for the whole window: a reading that started late cannot call the export idle sooner than three minutes in", () => {
    const { w, stops, pass } = watched({ startMark: false });
    w.chunk(block(100, 3300));
    pass(SLOW_START_SECONDS - 5, "none"); // the reader started only now
    pass(STALL_STOP_SECONDS - 5, IDLE);
    expect(stops).toEqual([]);
    pass(10, IDLE);
    expect(stops).toHaveLength(1);
  });

  it("starts the wait for a first picture again at every step, and only a counted frame ends it", () => {
    const { w, stops, pass } = watched();
    w.chunk(block(5, 200)); // a picture
    w.chunk("artdaddy_step=1\n"); // the next step starts: its first picture is still to come
    pass(BUSY_RUN_CEILING_SECONDS + 100, BUSY);
    expect(stops).toEqual([]); // not the 15 minutes after a picture: the 30 of a first one
    w.chunk(block(0, 400)); // the output time moves, no picture is counted
    pass(BUSY_RUN_CEILING_SECONDS + 100, BUSY);
    expect(stops).toEqual([]);
    w.chunk(block(3, 600)); // a picture
    pass(BUSY_RUN_CEILING_SECONDS - 5, BUSY);
    expect(stops).toEqual([]);
    pass(5, BUSY);
    expect(stops).toEqual([["spinning", BUSY_RUN_CEILING_SECONDS]]);
  });

  it("stops an idle export at the idle limit after a step starts too: a step is life, not a reason to wait longer", () => {
    const { w, stops, pass } = watched();
    w.chunk(block(5, 200));
    w.chunk("artdaddy_step=1\n");
    pass(STALL_STOP_SECONDS, IDLE);
    expect(stops).toEqual([["frozen", STALL_STOP_SECONDS]]);
  });

  it("needs a fresh window after the PC slept: what was read before it says nothing about what came after", () => {
    const { t, w, stops, pass } = watched();
    w.chunk(block(100, 3300));
    pass(100, IDLE);
    t.advance(2 * 3600_000); // the lid was closed for two hours: no tick ran
    w.chunk(formatActivityMark({ cpuMs: 0, readBytes: 0 }));
    w.tick();
    expect(stops).toEqual([]);
    pass(STALL_STOP_SECONDS - 100, IDLE); // 0.27.0 would stop here: its quiet clock only lost the sleep
    expect(stops).toEqual([]);
    pass(100, IDLE); // three minutes of readings since the wake, which the ring does not yet cover
    expect(stops).toEqual([]);
    pass(5, IDLE);
    expect(stops).toEqual([["frozen", 285]]);
  });

  it("is the 0.27.0 rule exactly when the idle rule is off, whatever the processors do, and only logs when the stop is off", () => {
    const off = watched({ idleRule: () => false });
    off.w.chunk(block(100, 3300));
    off.pass(STALL_STOP_SECONDS, BUSY);
    expect(off.stops).toEqual([["frozen", STALL_STOP_SECONDS]]);
    const never = watched({ idleRule: () => false });
    never.pass(SLOW_START_SECONDS, BUSY);
    expect(never.stops).toEqual([["slow_start", SLOW_START_SECONDS]]);
    let on = false;
    const logged = watched({ enforce: () => on });
    logged.w.chunk(block(100, 3300));
    logged.pass(STALL_STOP_SECONDS + 100, IDLE);
    expect(logged.stops).toEqual([]);
    expect(logged.trace.snapshot().filter((e) => e.e === "stall_detected")).toHaveLength(1);
    on = true;
    logged.pass(5, IDLE);
    expect(logged.stops).toHaveLength(1);
  });

  it("reads the switch at every tick: one flipped mid-run applies at once", () => {
    let rule = false;
    const { w, stops, pass } = watched({ idleRule: () => rule });
    w.chunk(block(100, 3300));
    pass(STALL_STOP_SECONDS - 5, BUSY);
    rule = true; // the server turned the idle rule on while the export ran: it is busy, so it is left alone
    pass(60, BUSY);
    expect(stops).toEqual([]);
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
    const stops: Array<[string, number]> = [];
    const w = new RunWatch(trace, 60_000, t.clock, undefined, {
      enforce: () => true,
      idleRule: () => true,
      onStall: (kind, seconds) => stops.push([kind, seconds]),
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
    return { t, trace, w, stops, pass, used };
  }

  it("takes bytes reaching the output as movement: an encoder waiting on a slow writer is not stopped, and is stopped once nothing moves", () => {
    // The 25 Nov stops: the progress lines stood still for three minutes with the processor near zero. When ffmpeg waits
    // for its output to be written, the file still grows; that is the export moving, slowly.
    const { w, trace, stops, pass } = counted();
    w.chunk(block(100, 3300));
    pass(STALL_STOP_SECONDS + 120, { cpuMs: 0.5, outBytes: 2048 });
    expect(stops).toEqual([]);
    expect(trace.snapshot().filter((e) => e.e === "stall_detected")).toEqual([]);
    // and when nothing reaches the file any more, nothing moves: three minutes later it is stopped as frozen
    pass(STALL_STOP_SECONDS - 5, { cpuMs: 0.5 });
    expect(stops).toEqual([]);
    pass(5, { cpuMs: 0.5 });
    expect(stops).toEqual([["frozen", STALL_STOP_SECONDS]]);
  });

  it("calls a steady reader working, so neither the card, the assistant nor the stall log hear it has stalled", () => {
    // The review of #86: 10,000 bytes a second read, 1 ms of processor a second, nothing written yet, no new picture. The
    // 3-minute stop called it busy, but the half minute the card and the assistant read and the minute the stall log reads
    // called it idle: "No progress", stalled_for_s and a logged stall, while the reads went on.
    const { w, trace, stops, pass } = counted();
    w.chunk(block(100, 3300));
    pass(STALL_LOG_SECONDS + 30, { cpuMs: 1, readBytes: 10_000 });
    expect(w.busy()).toBe(true);
    pass(STALL_STOP_SECONDS, { cpuMs: 1, readBytes: 10_000 });
    expect(w.busy()).toBe(true);
    expect(trace.snapshot().filter((e) => e.e === "stall_detected")).toEqual([]);
    expect(stops).toEqual([]);
  });

  it("takes ffmpeg's own total_size growing as movement", () => {
    const { w, stops, pass } = counted();
    w.chunk(block(100, 3300));
    for (let i = 1; i <= 60; i += 1) {
      pass(10, { cpuMs: 0.5 });
      w.chunk(block(100, 3300).replace("progress=", `total_size=${1000 + i}\nprogress=`));
    }
    expect(stops).toEqual([]);
  });

  it("does not stop an export the PC is starving (a little processor, paging), only at the ceiling; a hung one with nothing at all is stopped at 3 minutes", () => {
    const starved = counted();
    starved.w.chunk(block(100, 3300));
    starved.pass(BUSY_RUN_CEILING_SECONDS - 10, { cpuMs: 2, faults: 60 });
    expect(starved.stops).toEqual([]);
    starved.pass(10, { cpuMs: 2, faults: 60 });
    expect(starved.stops).toEqual([["spinning", BUSY_RUN_CEILING_SECONDS]]);
    // The same quiet with a sliver of processor and nothing else is what 0.29.1 stopped: under 2 % of a core, a working
    // process the PC gives little time to. It is not idle now either.
    const sliver = counted();
    sliver.w.chunk(block(100, 3300));
    sliver.pass(STALL_STOP_SECONDS + 60, { cpuMs: 12 });
    expect(sliver.stops).toEqual([]);
    // A suspended process uses nothing at all: it is stopped at the idle limit, as before.
    const suspended = counted();
    suspended.w.chunk(block(100, 3300));
    suspended.pass(STALL_STOP_SECONDS, {});
    expect(suspended.stops).toEqual([["frozen", STALL_STOP_SECONDS]]);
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

  it("never stops an export sooner than 0.27.0 would have, on any stream of events (the monotone property)", () => {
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

  it("stops early only on readings that show the export idle for the whole window, and otherwise only at a ceiling", () => {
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

  it("is the 0.27.0 rule exactly, on any stream of events, when the idle rule is off", () => {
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
