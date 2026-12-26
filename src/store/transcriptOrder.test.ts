// Which file the background transcription queue takes next (art-daddy/backlog#1081). Pure, so: properties over any
// queue, and simulations of a queue that keeps growing while it is taken.
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  LIBRARY_EXTRA_S,
  MIN_ALLOWANCE_S,
  WAIT_CAP_S,
  allowanceSeconds,
  compareTranscripts,
  dueAt,
  orderTranscripts,
  type QueuedTranscript,
} from "./transcriptOrder";

const MIN = 60_000;

const file = (key: string, over: Partial<QueuedTranscript> = {}): QueuedTranscript => ({
  key,
  seq: 0,
  queuedAt: 0,
  asked: null,
  onTimeline: false,
  seconds: null,
  ...over,
});
const keys = (items: readonly QueuedTranscript[]) => items.map((f) => f.key);
const placeOf = (items: readonly QueuedTranscript[], key: string) =>
  orderTranscripts(items).findIndex((f) => f.key === key);
/** The file taken next, found in one pass (the long simulations take thousands of files). */
const headOf = (items: readonly QueuedTranscript[]) =>
  items.reduce((best, f) => (compareTranscripts(f, best) < 0 ? f : best));
const rarely = <T>(often: fc.Arbitrary<T>, seldom: fc.Arbitrary<T>) =>
  fc.oneof({ arbitrary: often, weight: 4 }, { arbitrary: seldom, weight: 1 });

/** A file as the queue holds it; its key is given when the list is made, so every key differs. */
const fields = fc.record({
  queuedAt: fc.oneof(fc.integer({ min: 0, max: 120 * MIN }), fc.constantFrom(0, 30 * MIN)),
  asked: rarely(fc.constant(null), fc.integer({ min: 1, max: 5 })),
  onTimeline: fc.boolean(),
  seconds: fc.oneof(
    fc.constant(null),
    fc.constant(0),
    fc.integer({ min: 1, max: 4 * 3600 }),
    fc.double({ min: 0.001, max: 20_000, noNaN: true }),
  ),
  seq: fc.integer({ min: 0, max: 8 }),
});
const queueOf = (list: Array<Omit<QueuedTranscript, "key">>): QueuedTranscript[] =>
  list.map((f, i) => ({ ...f, key: `f${i}` }));
const queue = fc.array(fields, { maxLength: 24 }).map(queueOf);
const nonEmpty = fc.array(fields, { minLength: 1, maxLength: 24 }).map(queueOf);
/** Numbers a damaged caller could hand over: none of them may break the order. */
const anyNumber = fc.oneof(
  fc.double(),
  fc.constantFrom(Number.NaN, Infinity, -Infinity, 0, -0, Number.MAX_VALUE, Number.MIN_VALUE),
);
const damaged = fc
  .array(
    fc.record({
      queuedAt: anyNumber,
      asked: fc.option(anyNumber, { nil: null }),
      onTimeline: fc.boolean(),
      seconds: fc.option(anyNumber, { nil: null }),
      seq: anyNumber,
    }),
    { minLength: 1, maxLength: 12 },
  )
  .map(queueOf);

afterEach(() => {
  vi.useRealTimers();
});

describe("allowanceSeconds: how long after it was queued a file is due", () => {
  it("is about a short file's own length, grows toward 30 minutes for a long one, and is 30 minutes when unknown", () => {
    expect(allowanceSeconds({ onTimeline: true, seconds: 60 })).toBeCloseTo((1800 * 60) / 1860, 9);
    expect(allowanceSeconds({ onTimeline: true, seconds: 1800 })).toBe(900);
    expect(allowanceSeconds({ onTimeline: true, seconds: 7200 })).toBe(1440);
    expect(allowanceSeconds({ onTimeline: true, seconds: null })).toBe(WAIT_CAP_S);
    expect(allowanceSeconds({ onTimeline: true, seconds: Number.MAX_VALUE })).toBe(WAIT_CAP_S);
  });

  it("counts a length of zero, below zero or not a number as unknown, and is never under a second", () => {
    for (const seconds of [0, -0, -5, Number.NaN, Infinity, -Infinity])
      expect(allowanceSeconds({ onTimeline: true, seconds }), String(seconds)).toBe(WAIT_CAP_S);
    expect(allowanceSeconds({ onTimeline: true, seconds: 0.01 })).toBe(MIN_ALLOWANCE_S);
    expect(allowanceSeconds({ onTimeline: true, seconds: Number.MIN_VALUE })).toBe(MIN_ALLOWANCE_S);
  });

  it("adds 30 minutes for a file no clip on the open timeline uses", () => {
    for (const seconds of [null, 0.5, 60, 1800, 7200])
      expect(allowanceSeconds({ onTimeline: false, seconds })).toBe(
        allowanceSeconds({ onTimeline: true, seconds }) + LIBRARY_EXTRA_S,
      );
    expect(allowanceSeconds({ onTimeline: false, seconds: null })).toBe(3600);
  });

  it("property: at least a second, at most 30 minutes (60 off the timeline), and never less for a longer file", () => {
    const length = fc.option(fc.double({ min: 0, max: 1e7, noNaN: true }), { nil: null });
    fc.assert(
      fc.property(fc.boolean(), length, length, (onTimeline, a, b) => {
        const got = allowanceSeconds({ onTimeline, seconds: a });
        const extra = onTimeline ? 0 : LIBRARY_EXTRA_S;
        expect(got).toBeGreaterThanOrEqual(MIN_ALLOWANCE_S + extra);
        expect(got).toBeLessThanOrEqual(WAIT_CAP_S + extra);
        const long = (s: number | null) => (s === null || s <= 0 ? Infinity : s);
        if (long(a) <= long(b))
          expect(got).toBeLessThanOrEqual(allowanceSeconds({ onTimeline, seconds: b }));
      }),
    );
  });
});

describe("dueAt", () => {
  it("is when the file was queued plus its allowance, in milliseconds; a time that is not a number counts as 0", () => {
    expect(dueAt({ queuedAt: 5000, onTimeline: true, seconds: 1800 })).toBe(5000 + 900_000);
    expect(dueAt({ queuedAt: 5000, onTimeline: false, seconds: null })).toBe(5000 + 3_600_000);
    expect(dueAt({ queuedAt: Number.NaN, onTimeline: true, seconds: null })).toBe(1_800_000);
  });
});

describe("orderTranscripts: the order the queue is taken in", () => {
  it("takes the files somebody waits for first, in the order they were asked for, whatever their length", () => {
    const got = orderTranscripts([
      file("short", { seconds: 5, onTimeline: true }),
      file("asked second", { asked: 2, seconds: 7200 }),
      file("asked first", { asked: 1, seconds: null, queuedAt: 90 * MIN }),
      file("long", { seconds: 3600 }),
    ]);
    expect(keys(got)).toEqual(["asked first", "asked second", "short", "long"]);
  });

  it("takes six phone clips queued 20 s after a 2 h podcast and a 45 min interview before both, shortest first", () => {
    const clip = (seconds: number, seq: number) =>
      file(`clip ${seconds} s`, { seconds, seq, queuedAt: 20_000 });
    const got = orderTranscripts([
      file("podcast", { seconds: 7200, seq: 0 }),
      file("interview", { seconds: 2700, seq: 1 }),
      clip(18, 2),
      clip(25, 3),
      clip(32, 4),
      clip(12, 5),
      clip(40, 6),
      clip(22, 7),
    ]);
    expect(keys(got)).toEqual([
      "clip 12 s",
      "clip 18 s",
      "clip 22 s",
      "clip 25 s",
      "clip 32 s",
      "clip 40 s",
      "interview",
      "podcast",
    ]);
  });

  it("takes the files the open timeline uses before library files queued with them, even far shorter ones", () => {
    const got = orderTranscripts([
      file("library clip", { seconds: 3 }),
      file("timeline, length unknown", { seconds: null, onTimeline: true }),
      file("timeline file", { seconds: 3000, onTimeline: true }),
    ]);
    expect(keys(got)).toEqual(["timeline file", "timeline, length unknown", "library clip"]);
  });

  it("puts a file whose length nobody knows behind every file queued with it whose length is known", () => {
    const got = orderTranscripts([
      file("unknown"),
      file("zero", { seconds: 0, seq: 1 }),
      file("huge", { seconds: Number.MAX_VALUE, seq: 3 }),
      file("four hours", { seconds: 4 * 3600, seq: 2 }),
    ]);
    expect(keys(got)).toEqual(["four hours", "huge", "unknown", "zero"]);
  });

  it("lets a later short file pass a long one only until the long one is due", () => {
    const long = file("long"); // its length unknown: due 60 minutes after it was queued
    const short = (queuedAt: number) =>
      file("short", { seconds: 1, onTimeline: true, seq: 1, queuedAt });
    expect(dueAt(long)).toBe(60 * MIN);
    expect(keys(orderTranscripts([long, short(60 * MIN - 1000)]))).toEqual(["short", "long"]);
    expect(keys(orderTranscripts([long, short(60 * MIN)]))).toEqual(["long", "short"]);
  });

  it("breaks the last ties by the order the files were queued in, then by key", () => {
    expect(keys(orderTranscripts([file("b", { seq: 2 }), file("a", { seq: 1 })]))).toEqual([
      "a",
      "b",
    ]);
    expect(keys(orderTranscripts([file("b", { seq: 1 }), file("a", { seq: 2 })]))).toEqual([
      "b",
      "a",
    ]);
    expect(keys(orderTranscripts([file("b"), file("a")]))).toEqual(["a", "b"]);
    expect(keys(orderTranscripts([file("b", { asked: 1 }), file("a", { asked: 1 })]))).toEqual([
      "a",
      "b",
    ]);
  });

  it("counts a queue place that is not a number as the last, both ways round", () => {
    const lost = file("a", { seq: Number.NaN });
    const placed = file("b", { seq: 3 });
    expect(compareTranscripts(lost, placed)).toBeGreaterThan(0);
    expect(compareTranscripts(placed, lost)).toBeLessThan(0);
  });

  it("counts an ask that is not a number as no ask", () => {
    const got = orderTranscripts([
      file("nan", { asked: Number.NaN }),
      file("plain", { seq: 1, seconds: 1 }),
    ]);
    expect(keys(got)).toEqual(["plain", "nan"]);
  });

  it("leaves the list it was given as it was", () => {
    const list = [file("b", { seq: 2 }), file("a", { seq: 1 })];
    const got = orderTranscripts(list);
    expect(keys(list)).toEqual(["b", "a"]);
    expect(got).not.toBe(list);
    expect(keys(got)).toEqual(["a", "b"]);
  });

  it("property: the order is total: of two files one goes first, never both, and the order chains", () => {
    for (const items of [queue, damaged])
      fc.assert(
        fc.property(items, (list) => {
          for (const a of list) {
            expect(compareTranscripts(a, a)).toBe(0);
            for (const b of list) {
              if (a === b) continue;
              const ab = compareTranscripts(a, b);
              expect(ab, `${a.key} ${b.key}`).not.toBe(0);
              expect(Math.sign(compareTranscripts(b, a))).toBe(-Math.sign(ab));
              for (const c of list)
                if (ab < 0 && compareTranscripts(b, c) < 0)
                  expect(compareTranscripts(a, c)).toBeLessThan(0);
            }
          }
          const got = orderTranscripts(list);
          for (let i = 1; i < got.length; i++)
            expect(compareTranscripts(got[i - 1], got[i])).toBeLessThan(0);
        }),
        { numRuns: 150 },
      );
  });

  it("property: the same files give the same order, whatever order they come in", () => {
    fc.assert(
      fc.property(
        queue.chain((list) =>
          fc.tuple(
            fc.constant(list),
            fc.shuffledSubarray(list, { minLength: list.length, maxLength: list.length }),
          ),
        ),
        ([list, shuffled]) => {
          expect(keys(orderTranscripts(shuffled))).toEqual(keys(orderTranscripts(list)));
        },
      ),
    );
  });

  it("property: a file taken out never changes the order of the others", () => {
    fc.assert(
      fc.property(nonEmpty, fc.nat(), (list, pick) => {
        const out = list[pick % list.length];
        const rest = list.filter((f) => f !== out);
        expect(keys(orderTranscripts(rest))).toEqual(
          keys(orderTranscripts(list)).filter((k) => k !== out.key),
        );
      }),
    );
  });

  it("property: the requests go first, in the order they were asked for", () => {
    fc.assert(
      fc.property(queue, (list) => {
        const got = orderTranscripts(list);
        const asked = got.filter((f) => f.asked !== null);
        expect(got.slice(0, asked.length)).toEqual(asked);
        for (let i = 1; i < asked.length; i++)
          expect(asked[i - 1].asked as number).toBeLessThanOrEqual(asked[i].asked as number);
      }),
    );
  });

  it("property: of files queued together and not asked for, the timeline's go first, then the shorter, the unknown last", () => {
    fc.assert(
      fc.property(queue, fc.integer({ min: 0, max: 120 * MIN }), (list, at) => {
        const got = orderTranscripts(list.map((f) => ({ ...f, queuedAt: at, asked: null })));
        const length = (f: QueuedTranscript) => (f.seconds && f.seconds > 0 ? f.seconds : Infinity);
        for (let i = 1; i < got.length; i++) {
          const [a, b] = [got[i - 1], got[i]];
          expect(a.onTimeline || !b.onTimeline, `${a.key} before ${b.key}`).toBe(true);
          if (a.onTimeline === b.onTimeline) expect(length(a)).toBeLessThanOrEqual(length(b));
        }
      }),
    );
  });

  it("property: waiting longer, a length found, a clip on the timeline or a request never costs a file its place", () => {
    const better = fc.constantFrom("earlier", "measured", "on the timeline", "asked");
    fc.assert(
      fc.property(
        nonEmpty,
        fc.nat(),
        better,
        fc.integer({ min: 1, max: 90 * MIN }),
        fc.integer({ min: 1, max: 9000 }),
        (list, pick, how, sooner, seconds) => {
          const target = list[pick % list.length];
          const unknown = !(target.seconds && target.seconds > 0);
          const lastAsk = Math.max(0, ...list.map((f) => f.asked ?? 0));
          const changed: QueuedTranscript = {
            ...target,
            ...(how === "earlier" ? { queuedAt: target.queuedAt - sooner } : {}),
            ...(how === "measured" && unknown ? { seconds } : {}),
            ...(how === "on the timeline" ? { onTimeline: true } : {}),
            ...(how === "asked" && target.asked === null ? { asked: lastAsk + 1 } : {}),
          };
          const before = placeOf(list, target.key);
          const after = placeOf(
            list.map((f) => (f === target ? changed : f)),
            target.key,
          );
          expect(after, how).toBeLessThanOrEqual(before);
        },
      ),
    );
  });
});

/** Pick after pick, with new files coming between them: what the queue does over a long session. */
describe("orderTranscripts over time", () => {
  const seldomAsked = rarely(fc.constant(false), fc.constant(true));

  it("property: time passing never moves a file back: only a request or a file queued before it is due goes ahead of it", () => {
    vi.useFakeTimers({ toFake: ["Date", "performance"] });
    const step = fc.record({
      gapMs: fc.integer({ min: 0, max: 40 * MIN }),
      arrivals: fc.array(
        fc.record({
          seconds: fc.option(fc.integer({ min: 1, max: 7200 }), { nil: null }),
          onTimeline: fc.boolean(),
          asked: seldomAsked,
        }),
        { maxLength: 3 },
      ),
      take: fc.boolean(),
    });
    fc.assert(
      fc.property(queue, fc.array(step, { minLength: 1, maxLength: 30 }), (start, steps) => {
        let list = start.map((f, i) => ({ ...f, seq: i, queuedAt: 0 }));
        let now = 0;
        let seq = list.length;
        let ask = Math.max(0, ...list.map((f) => f.asked ?? 0));
        for (const s of steps) {
          const before = orderTranscripts(list);
          // Time alone, with nothing new and nothing taken, leaves the order as it was.
          now += s.gapMs;
          vi.advanceTimersByTime(s.gapMs);
          expect(keys(orderTranscripts(list))).toEqual(keys(before));
          const added = s.arrivals.map((a) => ({
            key: `n${seq}`,
            seq: seq++,
            queuedAt: now,
            asked: a.asked ? ++ask : null,
            onTimeline: a.onTimeline,
            seconds: a.seconds,
          }));
          list = [...list, ...added];
          const after = orderTranscripts(list);
          const place = new Map(after.map((f, i) => [f, i]));
          for (const [i, f] of before.entries()) {
            const ahead = added.filter((g) => (place.get(g) as number) < (place.get(f) as number));
            for (const g of ahead)
              expect(g.asked !== null || g.queuedAt < dueAt(f), `${g.key} passed ${f.key}`).toBe(
                true,
              );
            expect(place.get(f)).toBe(i + ahead.length);
          }
          if (s.take && after.length > 0) list = list.filter((f) => f !== after[0]);
        }
      }),
      { numRuns: 120 },
    );
  });

  it("property: with short files arriving for ever, a file starts once the files queued before it was due (within 60 minutes, 30 on the timeline) and the requests have gone", () => {
    const target = fc.record({
      onTimeline: fc.boolean(),
      seconds: fc.option(fc.integer({ min: 1, max: 4 * 3600 }), { nil: null }),
    });
    // One engine run each: the time it takes, then the files that came meanwhile. The rounds repeat for ever.
    const round = fc.record({
      gapMs: fc.integer({ min: 2 * MIN, max: 10 * MIN }),
      arrivals: fc.array(
        fc.record({
          seconds: rarely(fc.integer({ min: 1, max: 60 }), fc.constant(null)),
          onTimeline: fc.boolean(),
          asked: seldomAsked,
        }),
        { maxLength: 3 },
      ),
    });
    fc.assert(
      fc.property(
        target,
        queue,
        fc.array(round, { minLength: 1, maxLength: 12 }),
        (t, others, rounds) => {
          const late: QueuedTranscript = { key: "late", seq: 0, queuedAt: 0, asked: null, ...t };
          const due = dueAt(late);
          expect(due).toBeLessThanOrEqual((t.onTimeline ? 30 : 60) * MIN);
          let list: QueuedTranscript[] = [
            late,
            ...others.map((f, i) => ({ ...f, seq: i + 1, queuedAt: 0 })),
          ];
          let now = 0;
          let seq = list.length;
          let ask = Math.max(0, ...list.map((f) => f.asked ?? 0));
          let passed = 0;
          // What can go first: the files there at the start, and at most 3 a run while the runs before it was due
          // lasted (each at least 2 minutes), requests only in the first pass of the rounds.
          const most = others.length + 3 * (Math.floor(due / (2 * MIN)) + 1 + rounds.length);
          for (let run = 0; ; run++) {
            const r = rounds[run % rounds.length];
            for (const a of r.arrivals)
              list.push({
                key: `n${seq}`,
                seq: seq++,
                queuedAt: now,
                asked: run < rounds.length && a.asked ? ++ask : null,
                onTimeline: a.onTimeline,
                seconds: a.seconds,
              });
            const head = headOf(list);
            if (head === late) break;
            expect(
              head.asked !== null || head.queuedAt < due,
              `${head.key} queued at ${head.queuedAt}`,
            ).toBe(true);
            passed++;
            expect(passed, "the file never started").toBeLessThanOrEqual(most);
            list = list.filter((f) => f !== head);
            now += r.gapMs;
          }
        },
      ),
      { numRuns: 120 },
    );
  });
});
