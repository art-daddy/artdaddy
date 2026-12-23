// The one pass a look makes over a file with no seek index (keyframePass.ts), judged by what ffmpeg would keep: each
// expression the module builds is run over a file's packets the way ffmpeg runs it (test/avExpr.ts,
// test/lookPassEmulator.ts), and the frames that come out are checked against the rule, not against the expression.
import fc from "fast-check";
import { describe, expect, it } from "vitest";

import { candidateTimes } from "./storyboard";
import {
  endMicrosecond,
  EXACT_MAX_FRAMES,
  framesPass,
  NEAR_S,
  overviewPass,
  passFrameTimes,
  pickFrames,
  TIE_S,
} from "./keyframePass";
import { emulatePass, packetsOf, type PacketFile } from "../test/lookPassEmulator";

/** The ffmpeg arguments a pass is run with (mediaFrames.ts / storyboard.ts): the parts the emulator reads. */
function frameArgs(p: ReturnType<typeof framesPass>): string[] {
  const keep = p.mode === "exact" ? `select=${p.select},` : "";
  return [
    "-ss",
    p.ss.toFixed(3),
    ...(p.drop ? ["-bsf:v", `noise=drop=${p.drop}`] : []),
    "-i",
    "src.mkv",
    "-filter_complex",
    `[0:v]trim=end=${p.end},${keep}showinfo,scale=512:288`,
  ];
}

const near = (a: number, b: number): boolean => Math.abs(a - b) < 1e-6;

/** The keyframes an overview pass over [start, end) decodes of `file`, in source seconds: the pass run with the
 *  arguments storyboard.ts runs it with (its input options and the head of its filter graph). Its times are the file's
 *  own (`-copyts`). */
function overviewFrames(start: number, end: number, file: PacketFile): number[] {
  const p = overviewPass(start, end);
  const args = [...p.input, "-i", "src.mkv", "-filter_complex", `[0:v]${p.cut},showinfo`];
  return emulatePass(args, file).rel.map((r) => Math.round(r * 1000) / 1000);
}

describe("framesPass over a wide span: the keyframes near the times asked, and nothing else", () => {
  it("decodes exactly the keyframes within NEAR_S of a time asked, inside the span, and one past the end", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 12 }),
        fc.constantFrom(0.5, 2, 4.17, 5, 10, 30),
        fc.double({ min: 0, max: 3000, noNaN: true }),
        fc.double({ min: 60, max: 1500, noNaN: true }),
        (n, keyEvery, start, width) => {
          const file: PacketFile = { duration: 5000, fps: 2, keyEvery };
          const span: [number, number] = [start, start + width];
          const times = Array.from({ length: n }, (_, i) => start + (width * (i + 0.5)) / n);
          const p = framesPass(times, span, null);
          expect(p.mode).toBe("keyframes");
          // The pass reads the span around the times, never outside the span.
          expect(p.ss).toBeGreaterThanOrEqual(span[0] - 1e-9);
          expect(p.ss + p.end).toBeLessThanOrEqual(span[1] + 1e-3);
          expect(p.ss).toBeLessThanOrEqual(Math.max(span[0], Math.min(...times) - NEAR_S) + 1e-9);
          // ffmpeg counts every time from the seek point as written (`-ss`, to the millisecond).
          const seek = Number(p.ss.toFixed(3));
          const got = emulatePass(frameArgs(p), file).rel.map(
            (r) => Math.round((seek + r) * 1000) / 1000,
          );
          const keys = packetsOf(file)
            .filter((k) => k.key)
            .map((k) => k.t);
          // Times as ffmpeg counts them: in the file's milliseconds, from the seek point.
          const relOf = (k: number): number => Math.round((k - seek) * 1000) / 1000;
          const want = keys.filter(
            (k) =>
              relOf(k) >= 0 &&
              relOf(k) < p.end &&
              times.some((t) => Math.abs(k - t) <= NEAR_S - 1e-3),
          );
          // Every keyframe near a time is decoded; nothing far from every time is (the pass's end sits past the last).
          for (const k of want) expect(got.some((g) => near(g, k))).toBe(true);
          for (const g of got)
            expect(times.some((t) => Math.abs(g - t) <= NEAR_S + 1e-3)).toBe(true);
          // Only keyframes, ever: a frame between keyframes would cost a decode from its keyframe.
          for (const g of got) expect(keys.some((k) => near(g, k))).toBe(true);
        },
      ),
      // A start half a millisecond off the millisecond its seek is written in (review of art-daddy/artdaddy#224).
      { numRuns: 100, examples: [[12, 0.5, 0.0005, 60]] },
    );
  });

  it("stops at its end: a pass over the middle of a long file never reads on to the end of it", () => {
    const file: PacketFile = { duration: 4870, fps: 10, keyEvery: 5 };
    const times = Array.from({ length: 12 }, (_, i) => 2350 + (150 * (i + 0.5)) / 12);
    const p = framesPass(times, [2350, 2500], null);
    const got = emulatePass(frameArgs(p), file).rel;
    expect(Math.max(...got) + p.ss).toBeLessThanOrEqual(2500 + 1e-6);
    expect(p.end).toBeLessThanOrEqual(2500 - p.ss + 1e-6);
  });

  it("keeps a time asked outside the span inside it: no frame from outside the span a clip uses", () => {
    const p = framesPass([5, 400], [100, 200], null);
    expect(p.ss).toBeGreaterThanOrEqual(100);
    expect(p.ss + p.end).toBeLessThanOrEqual(200 + 1e-6);
  });
});

describe("framesPass over a short span: every frame of it decoded, each time gets its exact frame", () => {
  it("keeps the first frame at or after each time, as a seek to that time would give", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 12 }),
        fc.constantFrom(24, 25, 29.97, 30, 50, 60),
        fc.double({ min: 0, max: 600, noNaN: true }),
        fc.double({ min: 0.2, max: 15, noNaN: true }),
        (n, fps, start, width) => {
          const file: PacketFile = { duration: 700, fps, keyEvery: 5 };
          const times = Array.from({ length: n }, (_, i) => start + (width * (i + 0.5)) / n);
          const p = framesPass(times, [start, start + width], fps);
          fc.pre(p.mode === "exact");
          const frames = packetsOf(file).map((k) => k.t);
          // Away from a tie: a time within 2 ms of a frame may round onto either side of it.
          fc.pre(times.every((t) => frames.every((f) => Math.abs(f - t) > 0.002)));
          const got = emulatePass(frameArgs(p), file).rel.map(
            (r) => Math.round((p.ss + r) * 1000) / 1000,
          );
          const want = [...new Set(times.map((t) => frames.find((f) => f >= t)))].filter(
            (f): f is number => f !== undefined,
          );
          expect(got.length).toBe(want.length);
          // Times are counted in the file's milliseconds, as ffmpeg prints them.
          want.forEach((f, i) => expect(Math.abs(got[i] - f)).toBeLessThanOrEqual(0.002));
        },
      ),
      { numRuns: 100 },
    );
  });

  it("is chosen only when the span's frames are few, and never without the frame rate", () => {
    const times = [10, 12, 14];
    expect(framesPass(times, [9, 15], 60).mode).toBe("exact");
    expect(framesPass(times, [9, 15], null).mode).toBe("keyframes");
    const wide = (EXACT_MAX_FRAMES / 60) * 2;
    expect(framesPass([10, 10 + wide], [10, 10 + wide], 60).mode).toBe("keyframes");
  });
});

describe("overviewPass: the first keyframe at or after each candidate, at most one each", () => {
  it("decodes exactly those keyframes inside the span asked, whatever the span and the gap between keyframes", () => {
    fc.assert(
      fc.property(
        fc.double({ min: 0, max: 2000, noNaN: true }),
        fc.double({ min: 5, max: 3000, noNaN: true }),
        fc.constantFrom(0.5, 1, 2, 2.5, 4.17, 5, 12, 40),
        (start, width, keyEvery) => {
          const file: PacketFile = { duration: 5200, fps: 2, keyEvery };
          const end = start + width;
          const keys = packetsOf(file)
            .filter((k) => k.key)
            .map((k) => k.t);
          const cands = candidateTimes(start, end);
          // Away from a tie: a keyframe within 2 ms of a candidate may land on either side of it.
          fc.pre(cands.every((c) => keys.every((k) => Math.abs(k - c) > 0.002)));
          // What the overview should show, from the span asked rather than from the pass: the first keyframe at or after
          // each candidate, each one before the span's end. A keyframe a microsecond inside the end is shown, one on it
          // is not.
          const want = [
            ...new Set(
              cands
                .map((c) => keys.find((k) => k >= c))
                .filter((k): k is number => k !== undefined && k < end),
            ),
          ];
          expect(overviewFrames(start, end, file)).toEqual(want);
        },
      ),
      {
        numRuns: 60,
        // Ends CI runs hit (art-daddy/backlog#807), run first every time: a keyframe a microsecond before the end, and one
        // half a millisecond after it (3000 s against 2999.9995 s).
        examples: [
          [0.0000010000000005838672, 5, 5],
          [0.0000010000001111620804, 2999.9995, 40],
        ],
      },
    );
  });

  it("shows a keyframe a microsecond inside the span's end, and none on the end or past it", () => {
    // Keyframes every 2.5 s; the span starts a microsecond after 0, off the millisecond a seek was once counted in.
    const file: PacketFile = { duration: 60, fps: 2, keyEvery: 2.5 };
    expect(overviewFrames(0.000001, 5.000001, file)).toEqual([2.5, 5]);
    expect(overviewFrames(0.000001, 5, file)).toEqual([2.5]);
    expect(overviewFrames(0.000001, 4.999999, file)).toEqual([2.5]);
    // The span of the review's real-ffmpeg run (keyframes every 5 s): its only keyframe, at 5 s.
    expect(overviewFrames(0.000001, 5.000001, { duration: 60, fps: 2, keyEvery: 5 })).toEqual([5]);
    // A start off the second: 12.5 s sits a microsecond before the first candidate (12.500001 s), so it is not shown; 15 s
    // is the first keyframe after it, and 17.5 s is past the end.
    expect(overviewFrames(12.000001, 17.000001, file)).toEqual([15]);
  });

  it("leaves out a keyframe exactly on the span's end, in a file counted in milliseconds", () => {
    // Keyframes at 0, 2.035 and 4.07 s: 2.035 * 1e6 is 2035000.0000000002 in a double and 4.07 * 1e6 4070000.0000000005,
    // so an end rounded up to the microsecond let the keyframe on it in (review of art-daddy/artdaddy#224, 18 Dec 2026).
    const file: PacketFile = { duration: 10, fps: 1000, keyEvery: 2.035 };
    expect(overviewFrames(0, 2.035, file)).toEqual([]);
    expect(overviewFrames(0, 2.035001, file)).toEqual([2.035]);
    expect(overviewFrames(1, 4.07, file)).toEqual([2.035]);
    expect(overviewFrames(1, 4.070001, file)).toEqual([2.035, 4.07]);
  });

  it("never shows a keyframe that sits exactly on the span's end", () => {
    fc.assert(
      fc.property(
        fc.constantFrom(0.7, 1.001, 1.1, 2.035, 3.003, 4.07, 4.17),
        fc.integer({ min: 1, max: 6 }),
        fc.double({ min: 0, max: 1, noNaN: true }),
        (keyEvery, k, at) => {
          const file: PacketFile = { duration: 30, fps: 1000, keyEvery };
          const keys = packetsOf(file)
            .filter((p) => p.key)
            .map((p) => p.t);
          const end = keys[k];
          const start = at * (end - 0.001);
          const cands = candidateTimes(start, end);
          fc.pre(cands.every((c) => keys.every((t) => Math.abs(t - c) > 0.002)));
          const want = [
            ...new Set(
              cands
                .map((c) => keys.find((t) => t >= c))
                .filter((t): t is number => t !== undefined && t < end),
            ),
          ];
          expect(overviewFrames(start, end, file)).toEqual(want);
        },
      ),
      { numRuns: 200 },
    );
  });

  it("ends at the first microsecond not before the end: microsecond n is before it exactly when n / 1e6 < end", () => {
    fc.assert(
      fc.property(
        fc.oneof(
          fc.integer({ min: 0, max: 2e9 }).map((n) => n / 1e6),
          fc.integer({ min: 0, max: 1e7 }).map((n) => n / 1000),
          fc.double({ min: 0, max: 1e4, noNaN: true }),
        ),
        (end) => {
          const cut = endMicrosecond(end);
          for (let n = Math.max(0, cut - 3); n <= cut + 3; n++) expect(n < cut).toBe(n / 1e6 < end);
        },
      ),
      { numRuns: 3000, examples: [[2.035], [4.07], [11.54], [5.000001]] },
    );
  });
});

/** The near-ties CI runs hit (art-daddy/backlog#807), as fast-check printed them ([frames, times]), from seeds 229507372,
 *  310847606 (and 1314832672), -1347954409, -2043546138, 1742300801, -719972194, -1597840947 (the 0.32.1 candidate's
 *  CI) and 980070834 (its promote): in each, a later frame is nearer to a time than the earlier one by half a
 *  nanosecond or less, so the earlier one takes it. */
const CI_TIES: Array<[number[], number[]]> = [
  [
    [4.999999858590343e-10, 0],
    [0.5014750948743742, 0],
  ],
  [
    [5e-10, 0],
    [5e-10, 0],
  ],
  [
    [4.999995972809756e-10, 0],
    [4.1973662251671335, 0],
  ],
  [
    [0, 4.999999999999846e-10],
    [4.77340059105974e-7, 0],
  ],
  [[4.999999999999846e-10, 0], [8.542880122848156e-7]],
  [
    [4.999999999999995e-10, 0],
    [1.545655012456085e-8, 0],
  ],
  [[0, 4.999999999998258e-10], [0.000004323678508880598]],
  [
    [0, 5e-10],
    [5e-10, 0],
  ],
];

describe("pickFrames: which frame each time gets", () => {
  it("over keyframes: the nearest within NEAR_S (the earlier on a tie), none when none is that near", () => {
    fc.assert(
      fc.property(
        fc.uniqueArray(fc.double({ min: 0, max: 1000, noNaN: true }), { maxLength: 40 }),
        fc.array(fc.double({ min: 0, max: 1000, noNaN: true }), { minLength: 1, maxLength: 12 }),
        (raw, times) => {
          const frames = [...raw].sort((a, b) => a - b);
          const picks = pickFrames(frames, times, "keyframes");
          times.forEach((t, i) => {
            const d = frames.map((f) => Math.abs(f - t));
            const best = Math.min(...d);
            if (!(best <= NEAR_S + 1e-3)) return expect(picks[i]).toBeNull();
            expect(picks[i]).not.toBeNull();
            const p = picks[i]!;
            // The nearest, the earlier on a tie: every frame before the pick is further away, and none after it is
            // nearer by more than a tie (plus a few ulps of the subtraction that measures it).
            d.forEach((dj, j) => {
              if (j < p) expect(dj).toBeGreaterThan(d[p]);
              else expect(d[p] - dj).toBeLessThanOrEqual(TIE_S + 16 * Number.EPSILON);
            });
          });
        },
      ),
      // The ties CI runs hit, run first every time.
      { examples: CI_TIES },
    );
  });

  it("gives a tie to the earlier frame: the ties CI runs hit (art-daddy/backlog#807)", () => {
    // Each time goes to the first frame: the later one is nearer by half a nanosecond or less.
    for (const [raw, times] of CI_TIES)
      expect(
        pickFrames(
          [...raw].sort((a, b) => a - b),
          times,
          "keyframes",
        ),
      ).toEqual(times.map(() => 0));
  });

  it("gives a tie to the earlier frame, and a time to a later frame nearer by more than a tie", () => {
    // A frame each side of a time, the later one nearer by `by`, among frames further away: up to half a nanosecond the
    // two tie and the earlier wins; by a microsecond or more the later one is nearer and wins.
    fc.assert(
      fc.property(
        fc.double({ min: 0, max: 1000, noNaN: true }),
        fc.double({ min: 0.001, max: NEAR_S - 0.01, noNaN: true }),
        fc.constantFrom(0, 2e-10, 5e-10, 1e-6, 1e-3),
        fc.array(fc.double({ min: 0, max: 1000, noNaN: true }), { maxLength: 10 }),
        (t, gap, by, others) => {
          const before = t - gap;
          const after = t + gap - by;
          const far = others.filter((f) => Math.abs(f - t) > gap + 0.01);
          const frames = [...far, before, after].sort((a, b) => a - b);
          const [pick] = pickFrames(frames, [t], "keyframes");
          expect(pick).not.toBeNull();
          expect(frames[pick!]).toBe(by <= 5e-10 ? before : after);
        },
      ),
    );
  });

  it("over a whole span: the first frame at or after the time, none past the last frame", () => {
    expect(pickFrames([1, 2, 3], [0.5, 2, 2.1, 3.5], "exact")).toEqual([0, 1, 2, null]);
    expect(pickFrames([], [1], "exact")).toEqual([null]);
  });
});

describe("passFrameTimes: the frames a pass wrote, from what ffmpeg printed", () => {
  it("reads each frame's time from showinfo, counted from the seek point, in the order written", () => {
    // Lines as the shipped ffmpeg prints them at level+verbose (15 Dec 2026, a VP9 pass).
    const stderr = [
      "[Parsed_showinfo_0 @ 000001d39a07ba80] [info] config in time_base: 1/1000, frame_rate: 60/1",
      "[graph 0 input from stream 0:0 @ 000001d39a07ba80] [verbose] video frame properties congruent with link at pts_time: 15.312",
      "[Parsed_showinfo_0 @ 000001d39a07ba80] [info] n:   0 pts:  15312 pts_time:15.312  duration:     17 fmt:yuv420p",
      "[Parsed_showinfo_0 @ 000001d39a07ba80] [info] color_range:tv color_space:unknown",
      "[Parsed_showinfo_0 @ 000001d39a07ba80] [info] n:   1 pts:  30312 pts_time:30.312  duration:     17 fmt:yuv420p",
      "[Parsed_showinfo_0 @ 000001d39a07ba80] [info] n:   2 pts:  40312 pts_time:40.312  duration:     17 fmt:yuv420p",
    ].join("\r\n");
    expect(passFrameTimes(stderr, 2340)).toEqual([2355.312, 2370.312, 2380.312]);
    expect(passFrameTimes("", 0)).toEqual([]);
  });
});
