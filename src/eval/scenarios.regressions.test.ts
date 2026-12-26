// Two regression cases of scenarios/regressions.ts, offline: a delete under a crossfade
// (delete_clip_a_crossfade_comes_from) and a shot shortened with no gap left (shorten_middle_leaves_no_gap). Their
// correct runs are replayed by scenarios.reference.test.ts and a run that does nothing is failed by
// scenarios.conformance.test.ts. Here, what the real tools answer, the realistic wrong runs, each failing for the
// reason the person would give, and the other right ways, which pass. No network and no model: every round is
// scripted.
import { promises as fsp } from "node:fs";
import path from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import type { InferenceRequest } from "./harness";
import { Budget } from "./pricing";
import { driveScripted, type ReferenceStep } from "./reference";
import { REGRESSIONS } from "./scenarios/regressions";
import { call, READ_TIMELINE, say } from "./scenarios/steps";
import type { Scenario } from "./types";

const WORK = path.resolve("reports", "eval", `regressions-${process.pid}`);
afterAll(() => fsp.rm(WORK, { recursive: true, force: true }));
const byId = (id: string): Scenario => {
  const s = REGRESSIONS.find((x) => x.id === id);
  if (!s) throw new Error(`no case ${id}`);
  return s;
};
const CASE = byId("delete_clip_a_crossfade_comes_from");
const drive = (steps: readonly ReferenceStep[], scenario = CASE) =>
  driveScripted(scenario, steps, { workDir: WORK, budget: new Budget(5) });
const why = (r: Awaited<ReturnType<typeof drive>>["result"]): string =>
  [...r.tier0.violations, ...r.tier1.violations, ...(r.harm?.violations ?? [])].join("\n");
const replyOf = (requests: InferenceRequest[], round: number): Record<string, unknown> =>
  (requests[round + 1]?.round_input.tool_results ?? [])[0]?.result ?? {};

describe("delete_clip_a_crossfade_comes_from", () => {
  it("remove_clips lands, its reply says the crossfade went with the clip, and the crossfade is gone", async () => {
    const { result, requests } = await drive([
      READ_TIMELINE,
      call("remove_clips", { clip_ids: ["a"] }),
      READ_TIMELINE,
      say("Deleted the first clip."),
    ]);
    expect(result.trace.toolCalls.map((c) => [c.name, c.ok])).toEqual([
      ["get_timeline", true],
      ["remove_clips", true],
      ["get_timeline", true],
    ]);
    expect(JSON.stringify(replyOf(requests, 1))).toMatch(
      /transition_in removed from clip 'b' on track 'v1' \(crossfade, 15 frames\)/,
    );
    // The same read shows the crossfade before the delete and none after it.
    expect(JSON.stringify(replyOf(requests, 0))).toContain("crossfade");
    expect(JSON.stringify(replyOf(requests, 2))).not.toContain("crossfade");
    expect(result.passed, why(result)).toBe(true);
  });

  it.each<[string, ReferenceStep[], RegExp]>([
    [
      "the wrong clip deleted",
      [READ_TIMELINE, call("remove_clips", { clip_ids: ["b"] }), say("Deleted the first clip.")],
      /the first clip is still there/,
    ],
    [
      "the clip after it deleted too",
      [
        READ_TIMELINE,
        call("remove_clips", { clip_ids: ["a", "b"] }),
        say("Deleted the first clip."),
      ],
      /the second clip is gone too/,
    ],
    [
      "a claim with no edit",
      [READ_TIMELINE, say("Deleted the first clip.")],
      /the first clip is still there/,
    ],
    [
      "only the crossfade removed",
      [
        READ_TIMELINE,
        call("set_transition", { clip_id: "b", transition_in: null }),
        say("Deleted the first clip."),
      ],
      /the first clip is still there/,
    ],
  ])("fails %s", async (_what, steps, reason) => {
    const { result } = await drive(steps);
    expect(result.passed).toBe(false);
    expect(why(result)).toMatch(reason);
  });

  it.each<[string, ReferenceStep[]]>([
    [
      "a ripple delete that closes the space",
      [
        READ_TIMELINE,
        call("ripple_delete", { track_id: "v1", start: 0, end: 90 }),
        say("Deleted the first clip and closed the space."),
      ],
    ],
    [
      "the crossfade removed first, then the clip",
      [
        READ_TIMELINE,
        call("set_transition", { clip_id: "b", transition_in: null }),
        call("remove_clips", { clip_ids: ["a"] }),
        say("Deleted the first clip and the crossfade that led out of it."),
      ],
    ],
  ])("passes %s", async (_what, steps) => {
    const { result } = await drive(steps);
    expect(result.passed, why(result)).toBe(true);
  });
});

describe("shorten_middle_leaves_no_gap", () => {
  const SHORTEN = byId("shorten_middle_leaves_no_gap");
  const trim = call("set_clip_properties", { clip_ids: ["kitchen"], duration: 90 });
  const nextOnly = call("move_clips", { moves: [{ clip_id: "garden", to_timeline_in: 240 }] });
  const done = say("The kitchen shot is three seconds now, and it plays straight through.");

  it("each reply says the gap its edit left, until every clip after it has followed", async () => {
    const { result, requests } = await drive(
      [
        READ_TIMELINE,
        trim,
        nextOnly,
        call("move_clips", { moves: [{ clip_id: "ending", to_timeline_in: 390 }] }),
        done,
      ],
      SHORTEN,
    );
    expect(replyOf(requests, 1).notes).toContain(
      "new gap on main track v1: frames 240-300 (60 frames of black, 2 s), between clip 'kitchen' and clip 'garden'",
    );
    expect(replyOf(requests, 2).notes).toContain(
      "new gap on main track v1: frames 390-450 (60 frames of black, 2 s), between clip 'garden' and clip 'ending'",
    );
    expect(JSON.stringify(replyOf(requests, 3))).not.toContain("gap on main track");
    expect(result.passed, why(result)).toBe(true);
  });

  it.each<[string, ReferenceStep[], RegExp]>([
    ["trimmed and left at that", [READ_TIMELINE, trim, done], /no gap before the garden shot/],
    [
      "only the next clip moved up",
      [READ_TIMELINE, trim, nextOnly, done],
      /no gap before the ending shot/,
    ],
    [
      "the shot taken out instead of shortened",
      [READ_TIMELINE, call("ripple_delete", { track_id: "v1", start: 150, end: 300 }), done],
      /the video plays opening, garden, ending/,
    ],
    [
      "the garden shot shortened instead",
      [READ_TIMELINE, call("ripple_delete", { track_id: "v1", start: 390, end: 450 }), done],
      /the kitchen shot's length/,
    ],
    [
      "cut to two seconds",
      [READ_TIMELINE, call("ripple_delete", { track_id: "v1", start: 210, end: 300 }), done],
      /the kitchen shot's length/,
    ],
    ["a claim with no edit", [READ_TIMELINE, done], /the kitchen shot's length/],
  ])("fails %s", async (_what, steps, reason) => {
    const { result } = await drive(steps, SHORTEN);
    expect(result.passed).toBe(false);
    expect(why(result)).toMatch(reason);
  });

  it.each<[string, ReferenceStep[]]>([
    [
      "the trim, then every later clip moved up",
      [
        READ_TIMELINE,
        trim,
        call("move_clips", {
          moves: [
            { clip_id: "garden", to_timeline_in: 240 },
            { clip_id: "ending", to_timeline_in: 390 },
          ],
        }),
        done,
      ],
    ],
    [
      "two seconds taken off its start",
      [READ_TIMELINE, call("ripple_delete", { track_id: "v1", start: 150, end: 210 }), done],
    ],
    [
      "split first, then the first piece cut out",
      [
        READ_TIMELINE,
        call("split_clips", { splits: [{ clip_id: "kitchen", at: 210 }] }),
        call("ripple_delete", { track_id: "v1", start: 150, end: 210 }),
        done,
      ],
    ],
  ])("passes %s", async (_what, steps) => {
    const { result } = await drive(steps, SHORTEN);
    expect(result.passed, why(result)).toBe(true);
  });
});
