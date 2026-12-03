// The time left on the two feeds whose figure the assistant read jump, on 24 and 25 Nov 2026 (art-daddy/backlog#284): a 136.6 s
// section it cancelled at 56 % after its figure went from 2 min to 1 h 15 min between two looks, and a 13:42 film whose figure went
// from 8 min to 22 h before the app stopped it.
//
// The rows hold what the assistant was told at each look (elapsed_s, progress_percent, time_left_s) and when the export last moved
// (its stall_detected event: how long it had stood still, and when). Between those points the feed here is a report a second along
// straight lines, with the one shape the old figure itself gives away: 4,500 s left at 56 % is 0.2 % made in the 20 s the pace was
// last read from (0.44 x 20 / 4,500), and 79,200 s left at 20 % is 0.02 %. So each run makes that much in its last second of
// movement, and then stands still. Fed to the rule as it was before this change, these feeds give at the looks exactly the figures
// the rows hold: 120 then 4,500, and 900, 480 then 79,200 (run this file on that rule to see it). A figure must not step by more than
// 2 times between two looks a minute apart.
import { describe, expect, it } from "vitest";

import { notePace, startPace, type TimeLeft } from "./exportTimeLeft";

/** A feed: [seconds since the render's first report, share made] at the points the rows give; straight lines between them. */
type Points = readonly (readonly [number, number])[];

function shareAt(points: Points, t: number): number {
  for (let i = 1; i < points.length; i++) {
    const [t0, f0] = points[i - 1];
    const [t1, f1] = points[i];
    if (t <= t1) return f0 + ((f1 - f0) * (t - t0)) / (t1 - t0);
  }
  return points[points.length - 1][1];
}

/** What the rule says after each report of a report-a-second feed, from second 1 to `until`. */
function replay(points: Points, until: number): Map<number, TimeLeft> {
  const said = new Map<number, TimeLeft>();
  let state = startPace();
  for (let t = 1; t <= until; t++) {
    state = notePace(state, { at: t * 1000, fraction: shareAt(points, t) });
    said.set(t, state.value);
  }
  return said;
}

const figure = (value: TimeLeft | undefined): number | null =>
  value?.kind === "left" ? value.seconds : null;

/** Every pair of looks a minute apart that both have a figure, and the larger over the smaller. */
function steps(
  said: Map<number, TimeLeft>,
): { at: number; from: number; to: number; ratio: number }[] {
  const out = [];
  for (const [t, value] of said) {
    const from = figure(value);
    const to = figure(said.get(t + 60));
    if (from !== null && to !== null)
      out.push({ at: t, from, to, ratio: Math.max(from, to) / Math.min(from, to) });
  }
  return out;
}

// Export 323004e6 (job b05833c5), a 136.6 s section: rendering 54.1 s after it was asked for; the assistant looked at 72 s (14 %,
// 120 s left) and 129 s (56 %, 4,500 s left) and cancelled it at 173.9 s; it had last moved at 96.3 s (stall_detected at 157.3 s
// after 61 s). Seconds here are since rendering began.
const SECTION: Points = [
  [0, 0],
  [17.9, 0.14],
  [41, 0.558],
  [42, 0.56],
  [119.8, 0.56],
];

// Export 0d296fa0, the 13:42 film's second attempt: rendering 4.5 s in; the assistant looked at 31 s (3 %, 900 s left), 103 s
// (16 %, 480 s), 174 s (20 %, 79,200 s), 248 s and 319 s (20 %, no figure); it had last moved at 139.3 s (stall_detected at
// 201.3 s after 62 s), and the app stopped it at 326.3 s.
const FILM: Points = [
  [0, 0],
  [26.5, 0.03],
  [98.5, 0.16],
  [133, 0.199798],
  [134, 0.2],
  [321.8, 0.2],
];

describe("the time left on the feeds the assistant read on 24 and 25 Nov", () => {
  it("never steps by more than 2 times between two looks a minute apart on the 13:42 film", () => {
    const all = steps(replay(FILM, 322));
    // The feed has figures to compare: a rule that said nothing would pass.
    expect(all.length).toBeGreaterThan(20);
    expect(all.filter((step) => step.ratio > 2)).toEqual([]);
  });

  it("gives the section's two looks no jump: 2 min at 14 %, and no figure at all at 56 % made in 43 s once it has stood still for 32 s, not 1 h 15 min", () => {
    const said = replay(SECTION, 120);
    // 17 s in, 14 % made: 2 min, as the assistant was told.
    expect(said.get(17)).toEqual({ kind: "left", seconds: 120 });
    // 74 s in, 56 % made in the 42 s it moved and nothing in the 32 s since: no pace can be read over the last 20 s, so the time is
    // still being worked out ("Estimating time"); the assistant was told 4,500 s here, and cancelled.
    expect(said.get(74)).toEqual({ kind: "estimating" });
    // While it moved, its figures within any minute never stepped by more than 2 times, and it said one for most of that time.
    const figures = [...said].filter(([, value]) => value.kind === "left");
    expect(figures.length).toBeGreaterThan(40);
    for (const [a, from] of figures)
      for (const [b, to] of figures)
        if (a < b && b - a <= 60) expect(figure(to)! / figure(from)!).toBeLessThanOrEqual(2);
  });

  it("gives the film's third look no figure twice its second: no 22 h at 20 % made in 135 s", () => {
    const said = replay(FILM, 322);
    expect(said.get(26)).toEqual({ kind: "left", seconds: 900 });
    expect(said.get(98)).toEqual({ kind: "left", seconds: 480 });
    // 169 s in, it had stood still for 35 s: "Estimating time", not a figure, and certainly not 22 h.
    expect(said.get(169)).toEqual({ kind: "estimating" });
    // 19 s after it last moved, the figure said is at most twice the second look's.
    const held = figure(said.get(153));
    expect(held).not.toBeNull();
    expect(held!).toBeLessThanOrEqual(960);
  });
});

// The review of #86: a render whose pace turns slow for good. 301 pictures: 240 made in 80 s (3 a second), then the end
// card's 61 at one every 4 s, so the render ends at 324 s. From 100 s to 125 s, 224 to 199 s remain; the whole run's
// pace (2.45 pictures a second at 100 s) held the figure at "under a minute" there, and before this rule 20 s of the new
// pace said 240 s. A low figure through a slow phase that lasts is the wrong answer: the time is still being worked out.
describe("a render whose pace turns slow for good", () => {
  const PICTURES = 301;
  const END = 324;
  const picturesAt = (t: number) =>
    Math.min(PICTURES, t <= 80 ? 3 * t : 240 + Math.floor((t - 80) / 4));

  it("says no figure under half of what remains once the slow phase has lasted 20 s, and 'estimating' from 100 s to 125 s", () => {
    let state = startPace();
    const said: Array<{ t: number; value: TimeLeft }> = [];
    for (let t = 1; t <= END; t++) {
      state = notePace(state, { at: t * 1000, fraction: picturesAt(t) / PICTURES });
      said.push({ t, value: state.value });
    }
    // Before the slow phase a figure is said: the rule is not one that never says anything.
    expect(said.filter(({ t, value }) => t <= 80 && value.kind === "left").length).toBeGreaterThan(
      60,
    );
    const low = said.filter(
      ({ t, value }) => t >= 100 && value.kind === "left" && value.seconds < (END - t) / 2,
    );
    expect(low).toEqual([]);
    for (const { t, value } of said)
      if (t >= 100 && t <= 125) expect(value, `${t} s`).toEqual({ kind: "estimating" });
  });
});
