// What of a long file is heard first, and where that puts the file in the queue (art-daddy/backlog#222): the stretches the
// open timeline plays, the rules for when they go before the rest, and the order the queue takes with them.
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import type { Clip, Timeline } from "../timeline/model";
import type { PaceModel } from "../tools/speechPace";
import {
  placeInOrder,
  playedStretches,
  sameStretches,
  stretchesAlone,
  stretchesFirst,
  type Left,
  type Stretch,
} from "./transcriptParts";
import { orderTranscripts } from "./transcriptOrder";

const FPS = 30;
const HOUR = 3600;
/** 4 s to start, then half a second for a second of audio: an hour takes 1,804 s, and a gap under 8 s is cheaper to hear
 *  than to start again. A file is long from 450 s on. */
const PACE: PaceModel = { backend: "cpu", startupS: 4, rate: 0.5, runs: 3 };

interface Use {
  ref?: string;
  /** Seconds of the file. */
  from: number;
  to: number;
  at?: number;
  kind?: string;
}
const clip = ({ ref = "talk", from, to, at = 0, kind = "audio" }: Use, i: number): Clip =>
  ({
    id: `c${i}`,
    kind,
    ...(kind === "text" ? { text: "Hello" } : { media_ref: ref }),
    source_in: Math.round(from * FPS),
    timeline_in: Math.round(at * FPS),
    timeline_out: Math.round((at + to - from) * FPS),
  }) as unknown as Clip;
const timeline = (tracks: Array<{ kind: string; uses: Use[] }>): Timeline =>
  ({
    canvas: { width: 1920, height: 1080, fps: FPS },
    tracks: tracks.map(({ kind, uses }, i) => ({
      id: `t${i}`,
      kind,
      clips: uses.map((use, j) => clip(use, 100 * i + j)),
    })),
  }) as unknown as Timeline;
const audio = (...uses: Use[]) => ({ kind: "audio", uses });
const video = (...uses: Use[]) => ({
  kind: "video",
  uses: uses.map((u) => ({ ...u, kind: "video" })),
});
const played = (t: Timeline | null, fileOf = (ref: string): string => ref) =>
  playedStretches(t, fileOf, PACE);

describe("the stretches the open timeline plays of its files", () => {
  it("are what each clip on an audio track plays and a second either side, once for clips that touch", () => {
    const t = timeline([
      audio(
        { from: 100, to: 160 },
        { from: 160, to: 200, at: 60 },
        { from: 900, to: 930, at: 100 },
      ),
    ]);
    expect(played(t).get("talk")).toEqual([
      { start: 99, end: 201 },
      { start: 899, end: 931 },
    ]);
  });

  it("are none for a file only seen: nobody asks for the words of a clip with no sound on the timeline", () => {
    const files = played(
      timeline([video({ ref: "shot", from: 0, to: 60 }), audio({ from: 5, to: 9 })]),
    );
    expect(files.get("shot"), "it is used all the same, which the order goes by").toEqual([]);
    expect(files.get("talk")).toHaveLength(1);
  });

  it("are of the file, by whatever name a clip gives it", () => {
    const names: Record<string, string> = {
      a1: "C:/p/library/talk.mp4",
      "library/talk.mp4": "C:/p/library/talk.mp4",
    };
    const t = timeline([
      audio(
        { ref: "a1", from: 10, to: 20 },
        { ref: "library/talk.mp4", from: 700, to: 710, at: 10 },
      ),
    ]);
    expect([...played(t, (ref) => names[ref]).entries()]).toEqual([
      [
        "C:/p/library/talk.mp4",
        [
          { start: 9, end: 21 },
          { start: 699, end: 711 },
        ],
      ],
    ]);
  });

  it("are nobody's for text, for a clip without media, and without a timeline", () => {
    const t = timeline([audio({ from: 0, to: 5, kind: "text" }, { ref: "", from: 0, to: 5 })]);
    expect(played(t).size).toBe(0);
    expect(played(null).size).toBe(0);
  });

  it("hold everything the clips play, in the file's order, and never overlap", () => {
    const use = fc.record({
      ref: fc.constantFrom("a", "b"),
      from: fc.integer({ min: 0, max: 2000 }),
      long: fc.integer({ min: 1, max: 300 }),
      at: fc.integer({ min: 0, max: 500 }),
    });
    fc.assert(
      fc.property(fc.array(use, { minLength: 1, maxLength: 12 }), (uses) => {
        const clips = uses.map(({ ref, from, long, at }) => ({ ref, from, to: from + long, at }));
        const files = played(timeline([audio(...clips)]));
        for (const { ref, from, to } of clips)
          expect(files.get(ref)!.filter((s) => s.start <= from && to <= s.end)).toHaveLength(1);
        for (const list of files.values())
          for (const [i, s] of list.entries())
            if (i > 0) expect(s.start).toBeGreaterThan(list[i - 1].end);
      }),
    );
  });
});

describe("what is heard before the rest of a long file", () => {
  it("is the three minutes of an hour that the timeline plays", () => {
    const first = stretchesFirst([{ start: 1800, end: 1980 }], HOUR, PACE);
    expect(first).toMatchObject([{ start: 1800, end: 1980 }]);
  });

  it("is nothing special of a file played almost whole, which its own order hears with fewer starts", () => {
    expect(stretchesFirst([{ start: 0, end: 3000 }], HOUR, PACE)).toEqual([]);
    const cuts = Array.from({ length: 10 }, (_, i) => ({ start: 300 * i, end: 300 * i + 200 }));
    expect(stretchesFirst(cuts, HOUR, PACE), "2,000 s of it, in ten places").toEqual([]);
  });

  it("is nothing when the timeline plays nothing of it", () => {
    expect(stretchesFirst([], HOUR, PACE)).toEqual([]);
  });

  it("joins stretches when hearing what lies between takes less time than another start", () => {
    const near = [
      { start: 100, end: 160 },
      { start: 167, end: 200 },
    ];
    const far = [
      { start: 100, end: 160 },
      { start: 169, end: 200 },
    ];
    expect(stretchesFirst(near, HOUR, PACE)).toMatchObject([{ start: 100, end: 200 }]);
    expect(stretchesFirst(far, HOUR, PACE)).toMatchObject(far);
  });

  it("never takes more than half the time the whole file takes", () => {
    const stretch = fc.record({
      start: fc.integer({ min: 0, max: 7000 }),
      long: fc.integer({ min: 1, max: 900 }),
    });
    fc.assert(
      fc.property(
        fc.array(stretch, { maxLength: 10 }),
        fc.integer({ min: 450, max: 8000 }),
        (list, seconds) => {
          const stretches = list
            .map(({ start, long }) => ({ start, end: start + long }))
            .sort((a, b) => a.start - b.start);
          const first = stretchesFirst(stretches, seconds, PACE);
          const time = first.reduce((sum, s) => sum + 4 + 0.5 * (s.end - s.start), 0);
          expect(2 * time).toBeLessThanOrEqual(4 + 0.5 * seconds);
        },
      ),
    );
  });
});

describe("what is heard of a file that is over the ten-minute cap as a whole", () => {
  it("is what the timeline plays, when that fits the cap by itself", () => {
    expect(stretchesAlone([{ start: 1800, end: 1980 }], [], PACE)).toMatchObject([
      { start: 1800, end: 1980 },
    ]);
  });

  it("is nothing when even that does not fit, however it is cut", () => {
    // 1,196 s of audio take 602 s.
    expect(stretchesAlone([{ start: 0, end: 1196 }], [], PACE)).toEqual([]);
    const cuts = Array.from({ length: 4 }, (_, i) => ({ start: 1000 * i, end: 1000 * i + 300 }));
    expect(stretchesAlone(cuts, [], PACE)).toEqual([]);
  });

  it("is only what is not done with: a clip made longer is heard again, one cut shorter is not", () => {
    const done = [{ start: 100, end: 200 }];
    expect(stretchesAlone([{ start: 120, end: 180 }], done, PACE)).toEqual([]);
    expect(stretchesAlone([{ start: 100, end: 240 }], done, PACE)).toMatchObject([
      { start: 100, end: 240 },
    ]);
  });
});

describe("the queue with a long file in it", () => {
  interface Queued {
    name: string;
    seconds: number | null;
    plays?: Stretch[];
    left?: Left;
    asked?: number;
  }
  /** The names in the order the queue takes them, all queued at the same moment. */
  const order = (...files: Queued[]): string[] =>
    orderTranscripts(
      files.map(({ name, seconds, plays, left, asked = null }, i) => ({
        key: name,
        seq: i,
        queuedAt: 0,
        ...placeInOrder({ asked, seconds, stretches: plays, left, pace: PACE }),
      })),
    ).map((item) => item.key);
  const threeMinutes = [{ start: 1800, end: 1980 }];
  const talk: Queued = { name: "talk", seconds: HOUR, plays: threeMinutes };
  const song: Queued = { name: "song", seconds: 240, plays: [{ start: 0, end: 240 }] };
  const other: Queued = { name: "other", seconds: 120 };

  it("takes the three minutes somebody plays of an hour before a four-minute file on the same timeline", () => {
    expect(order(song, other, talk)).toEqual(["talk", "song", "other"]);
  });

  it("lets the rest of the hour wait with the library, once those three minutes are heard", () => {
    const left: Left = { of: threeMinutes, ahead: true, first: false, seconds: HOUR - 180 };
    expect(order({ ...talk, left }, other, song)).toEqual(["song", "other", "talk"]);
  });

  it("keeps it in front while some of what the timeline plays is still to be heard", () => {
    const left: Left = { of: threeMinutes, ahead: true, first: true, seconds: 60 };
    expect(order(song, { ...talk, left })).toEqual(["talk", "song"]);
  });

  it("looks at it afresh when the timeline plays something else of it", () => {
    const left: Left = { of: threeMinutes, ahead: true, first: false, seconds: HOUR - 180 };
    const moved = { ...talk, plays: [{ start: 600, end: 700 }], left };
    expect(order(song, moved)).toEqual(["talk", "song"]);
    expect(order({ ...talk, plays: undefined, left }, other), "or nothing").toEqual([
      "other",
      "talk",
    ]);
  });

  it("leaves a file played almost whole where it was, and moves it up as it gets shorter", () => {
    const plays = [{ start: 0, end: 3500 }];
    const middle: Queued = { name: "middle", seconds: 1200, plays: [{ start: 0, end: 1200 }] };
    expect(order({ ...talk, plays }, middle, other)).toEqual(["middle", "talk", "other"]);
    const left: Left = { of: plays, ahead: false, first: false, seconds: 900 };
    expect(order(middle, { ...talk, plays, left }, other)).toEqual(["talk", "middle", "other"]);
  });

  it("puts the rest of a long file somebody asked for behind the requests that came after it", () => {
    const left: Left = { of: [], ahead: false, first: false, seconds: HOUR - 300 };
    const whole: Queued = { name: "whole", seconds: HOUR, asked: 1 };
    const second: Queued = { name: "second", seconds: HOUR, asked: 2 };
    const small: Queued = { name: "small", seconds: 60, asked: 3 };
    expect(order(small, second, whole), "its first part in its turn").toEqual([
      "whole",
      "second",
      "small",
    ]);
    expect(order(small, second, { ...whole, left })).toEqual(["second", "small", "whole"]);
    expect(
      order({ ...second, left }, { ...whole, left }, small, { ...song, name: "unasked" }),
      "the long ones among themselves as they came, and before what nobody asked for",
    ).toEqual(["small", "whole", "second", "unasked"]);
  });

  it("changes nothing for a short file, one of unknown length, and one that is not on the timeline", () => {
    for (const file of [song, other, { ...talk, seconds: null }, { ...talk, plays: undefined }])
      expect(
        placeInOrder({
          asked: 7,
          seconds: file.seconds,
          stretches: file.plays,
          left: undefined,
          pace: PACE,
        }),
      ).toEqual({ asked: 7, onTimeline: file.plays !== undefined, seconds: file.seconds });
  });
});

it("two lists of stretches are the same when every stretch is", () => {
  const a = [
    { start: 1, end: 2 },
    { start: 5, end: 9 },
  ];
  expect(
    sameStretches(
      a,
      a.map((s) => ({ ...s })),
    ),
  ).toBe(true);
  expect(sameStretches(a, a.slice(1))).toBe(false);
  expect(sameStretches(a, [a[0], { start: 5, end: 8 }])).toBe(false);
});
