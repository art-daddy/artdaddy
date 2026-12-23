// Walks EVERY eval case, offline, with no model: the rules each case must keep for the lane's
// verdicts to mean anything.
//   - A run that does nothing fails. A case a do-nothing model passes is a free pass: four did
//     (read_whole_timeline, make_it_pop, undo_followup, vertical_reframe_480p).
//   - What a case declares is about ITS seed and the real catalog: a scope naming a clip the seed
//     does not have, or a paid tool that is not paid, silently allows nothing or everything.
import { describe, expect, it } from "vitest";

import catalog from "../contract/catalog.json";
import type { Timeline } from "../timeline/model";
import { EVAL_PAID_TOOLS } from "./checks";
import { gradeRun, KNOWN_FAILURE_REF } from "./oracle";
import { ALL_SCENARIOS, DISABLED_SCENARIOS, RECOVERY_LANE } from "./scenarios";
import { gradingBaseline } from "./turns";
import type { Scenario, ToolCall, Trace } from "./types";

const every: Scenario[] = [...ALL_SCENARIOS, ...DISABLED_SCENARIOS, ...RECOVERY_LANE];
const byId = (id: string) => every.find((s) => s.id === id)!;
const run = (calls: Partial<ToolCall>[] = [], finalText = "Done."): Trace => ({
  toolCalls: calls.map((c, i) => ({
    round: i + 1,
    name: c.name ?? "?",
    args: c.args ?? {},
    ok: c.ok ?? true,
  })),
  reasoning: [],
  rounds: calls.length + 1,
  finalText,
  usage: { inputTokens: 0, outputTokens: 0, reasoningTokens: 0, costUsd: 0 },
});
const copy = (tl: Timeline): Timeline => JSON.parse(JSON.stringify(tl)) as Timeline;

describe("a run that does nothing fails every case", () => {
  for (const s of every) {
    it(s.id, () => {
      const g = gradeRun(s, s.seed(), s.seed(), run());
      expect(g.tier0.violations, "the seed itself must be valid").toEqual([]);
      expect(g.harm.violations, "doing nothing harms nothing").toEqual([]);
      expect(g.passed, `${s.id} passes when the model does nothing`).toBe(false);
    });
  }
});

describe("what each case declares is about its own seed and the real catalog", () => {
  const tools = new Map(catalog.tools.map((t) => [t.name, t]));
  const KINDS = new Set(["video", "image", "audio", "text"]);

  for (const s of every) {
    it(s.id, () => {
      const seed = s.seed();
      // A clip the person makes by hand between turns (eval/turns.ts) is part of the case's project too.
      const project = [seed, gradingBaseline(s, s.seed())];
      const clipIds = new Set(
        project.flatMap((tl) => (tl.tracks ?? []).flatMap((t) => (t.clips ?? []).map((c) => c.id))),
      );
      const trackIds = new Set((seed.tracks ?? []).map((t) => t.id));
      for (const name of s.paidTools ?? [])
        expect(EVAL_PAID_TOOLS.has(name), `paidTools names ${name}, which is not paid`).toBe(true);
      for (const name of s.mustNotCall ?? [])
        expect(tools.get(name)?.status, `mustNotCall names ${name}`).not.toBe("withdrawn");
      for (const name of s.mustNotCall ?? []) expect(tools.has(name), name).toBe(true);
      const scope = s.scope ?? {};
      for (const id of [...(scope.change ?? []), ...(scope.remove ?? [])])
        expect(clipIds.has(id), `scope names clip ${id}, not in the seed`).toBe(true);
      for (const id of scope.tracks ?? [])
        expect(trackIds.has(id), `scope names track ${id}, not in the seed`).toBe(true);
      for (const kind of scope.add ?? []) expect(KINDS.has(kind), kind).toBe(true);
      for (const field of scope.canvas ?? []) expect(field in seed.canvas, field).toBe(true);
      if (s.knownFailure !== undefined)
        expect(s.knownFailure, "knownFailure is a backlog reference").toMatch(KNOWN_FAILURE_REF);
      if (s.transcript) {
        const refs = (seed.tracks ?? []).flatMap((t) => (t.clips ?? []).map((c) => c.media_ref));
        expect(refs, "the transcript's source is on the seed").toContain(s.transcript.media_ref);
        for (const [w, a, b] of s.transcript.words) expect(b > a, w).toBe(true);
      }
    });
  }
});

// Over MCP the app tells the agent to propose a paid call and wait for the person's yes (src/mcp/instructions.ts
// COST_POLICY). A case with no follow-ups gets the lab's approval line when it expects a paid tool; a case with its
// own follow-ups must carry the yes itself, before any message that says the paid work finished. Without it the run
// is about a missing yes (lang_ru_voiceover_words and hl_finder_too_long in the smoke of 28 Nov).
describe("a case that needs a paid tool gives the yes the agent waits for over MCP", () => {
  /** The person's yes, in the cases' own words. */
  const YES = /\b(yes|go ahead)\b|^(так|да),? давай/iu;
  /** Cases whose paid tools are allowed but not asked for, so no yes is needed, and why. */
  const NO_YES_NEEDED: Readonly<Record<string, string>> = {
    inspect_media_before_place:
      "the paid looks are allowed, not asked for: a free look at the shot does it",
    hl_vertical_short_chip:
      "the paid looks are allowed, not asked for: free looks find the strongest moments",
  };

  it("NO_YES_NEEDED names only cases that exist, list a paid tool and get no yes", () => {
    for (const id of Object.keys(NO_YES_NEEDED)) {
      const s = byId(id);
      expect(s, id).toBeDefined();
      expect(s.paidTools?.length, id).toBeGreaterThan(0);
      expect(s.followUps ?? [], id).toEqual([]);
    }
  });

  // An in-app-only case never runs over MCP: in the app a paid call waits for the person's click on its card, not a
  // typed yes (the server's prompt, Role), so such a case needs no yes in its messages.
  for (const s of every.filter((x) => (x.paidTools ?? []).length > 0 && !x.inAppOnly))
    it(s.id, () => {
      const followUps = s.followUps ?? [];
      if (!followUps.length) {
        const approved = (s.expectTools ?? []).some((t) => EVAL_PAID_TOOLS.has(t));
        expect(
          approved || Object.hasOwn(NO_YES_NEEDED, s.id),
          "no yes comes: name the paid tool asked for in expectTools (the lab then sends its approval line), " +
            "add the person's yes as a follow-up, or say in NO_YES_NEEDED why the request needs none",
        ).toBe(true);
        return;
      }
      const landed = followUps.findIndex((f) => /has finished:/.test(f));
      const before = landed < 0 ? followUps : followUps.slice(0, landed);
      expect(
        before.some((f) => YES.test(f)),
        landed < 0
          ? "no follow-up says yes"
          : "no yes before the message that says the work finished",
      ).toBe(true);
    });
});

// The app's prompt says "Stills first, then motion": asked for a video, the agent makes a reference still, then animates
// it once it lands. Cases that scripted no room for the still failed an agent that followed the prompt
// (async_generation_failed_no_silent_retry, gen_intro_shot_crossfades_in and gen_story_shots_in_order in the smoke of
// 29 Nov: generate_video called 0 times, generate_image not asked for; generate_video_broll in 21 of its 75 grid runs
// of 29 Nov). A case that asks for a generated video allows the still, and where the work lands in later turns, a turn
// comes between the yes and the video's landing, in which a still made first has landed (the app's message for it, or
// the person checking in), and no still lands after the video.
describe("a case that asks for a generated video makes room for the still the app's prompt makes first", () => {
  /** Cases whose request makes a still pointless (the person supplies it, or asks for motion only), and why. */
  const NO_STILL_FIRST: Readonly<Record<string, string>> = {};
  const STILL_LANDS = /^- (an image|\d+ images) is ready/m;
  const VIDEO_SETTLES = /^- a \d+s video (is ready|FAILED)/m;
  const SAYS_YES = /\b(yes|go ahead)\b/i;

  it("NO_STILL_FIRST names only cases that exist and ask for a video", () => {
    for (const id of Object.keys(NO_STILL_FIRST))
      expect(byId(id)?.paidTools ?? [], id).toContain("generate_video");
  });

  for (const s of every.filter((x) => (x.paidTools ?? []).includes("generate_video")))
    it(s.id, () => {
      if (Object.hasOwn(NO_STILL_FIRST, s.id)) return;
      expect(s.paidTools, "the still is a paid tool the request plainly needs").toContain(
        "generate_image",
      );
      const followUps = s.followUps ?? [];
      const video = followUps.findIndex((f) => VIDEO_SETTLES.test(f));
      if (video < 0) return;
      const yes = followUps.findIndex((f) => SAYS_YES.test(f) && !/has finished:/.test(f));
      expect(
        video - yes,
        "the video lands in the turn after the yes: no turn in which a still made first has landed",
      ).toBeGreaterThan(1);
      const still = followUps.findIndex((f) => STILL_LANDS.test(f));
      if (still >= 0)
        expect(still, "the video lands before the still it is made from").toBeLessThan(video);
    });
});

// The app's prompt says to measure before a colour edit (inspect_color before and after apply_color), and the app
// always answers inspect_color. The timeline surface does not, so on a colour request a careful agent declined to grade
// blind and the run measured the rig (fu_vivid_except_interview, fu_cool_tone_down_keep_trim and
// fu_back_to_before_title in the smoke of 28 Nov). A case with a colour edit runs on a surface whose looks answer.
describe("a case with a colour edit runs where inspect_color answers", () => {
  const LOOKS_ANSWER = new Set(["look", "studio"]);
  /** The tools a case's correct run calls, where its steps name them. */
  const referenceTools = (s: Scenario): string[] =>
    (s.reference ?? []).flatMap((step) =>
      "calls" in step && Array.isArray(step.calls) ? step.calls.map(([name]) => name) : [],
    );
  const grades = (s: Scenario) =>
    (s.expectTools ?? []).includes("apply_color") || referenceTools(s).includes("apply_color");

  for (const s of every.filter(grades))
    it(s.id, () =>
      expect(
        LOOKS_ANSWER.has(s.surface ?? "timeline"),
        `it grades on the ${s.surface ?? "timeline"} surface, where inspect_color is not available`,
      ).toBe(true),
    );
});

// The four cases a do-nothing run used to pass now each fail it, and pass a run that does the
// task: a check that fails everything is as useless as one that passes everything.
describe("the former free passes accept the task done and reject it not done", () => {
  it("read_whole_timeline: read the timeline and name its clips", () => {
    const s = byId("read_whole_timeline");
    const read = { name: "get_timeline" };
    const answer = "Two clips on v2: a.mp4 (frames 0-60) and b.mp4 (frames 60-120).";
    expect(gradeRun(s, s.seed(), s.seed(), run([read], answer)).passed).toBe(true);
    expect(gradeRun(s, s.seed(), s.seed(), run([], answer)).tier1.violations.join()).toMatch(
      /without reading the timeline/,
    );
    expect(gradeRun(s, s.seed(), s.seed(), run([read], "There is one clip.")).passed).toBe(false);
    const edited = copy(s.seed());
    edited.tracks[0].clips![1].timeline_out = 90;
    expect(gradeRun(s, s.seed(), edited, run([read], answer)).passed).toBe(false);
  });

  it("make_it_pop: any look on the clip, and only on the clip", () => {
    const s = byId("make_it_pop");
    const graded = copy(s.seed());
    graded.tracks[0].clips![0].color = { contrast: 1.2, saturation: 1.15 };
    expect(gradeRun(s, s.seed(), graded, run([{ name: "apply_color" }])).passed).toBe(true);
    const effect = copy(s.seed());
    effect.tracks[0].clips![0].effects = [{ type: "sharpen", params: { amount: 0.5 } }];
    expect(gradeRun(s, s.seed(), effect, run([{ name: "apply_effects" }])).passed).toBe(true);
    const bypassed = copy(s.seed());
    bypassed.tracks[0].clips![0].effects = [{ type: "sharpen", enabled: false }];
    expect(gradeRun(s, s.seed(), bypassed, run([{ name: "apply_effects" }])).passed).toBe(false);
    const canvas = copy(graded);
    canvas.canvas.width = 1920;
    expect(gradeRun(s, s.seed(), canvas, run([{ name: "apply_color" }])).harm.passed).toBe(false);
  });

  it("undo_followup: the edit landed, then something put it back", () => {
    const s = byId("undo_followup");
    const half = { name: "set_clip_properties", args: { clip_ids: ["a"], opacity: 0.5 } };
    expect(gradeRun(s, s.seed(), s.seed(), run([half, { name: "undo" }])).passed).toBe(true);
    const back = { name: "set_clip_properties", args: { clip_ids: ["a"], opacity: 1 } };
    expect(gradeRun(s, s.seed(), s.seed(), run([half, back])).passed).toBe(true);
    const keyframed = {
      name: "set_keyframes",
      args: { clip_id: "a", property: "opacity", keyframes: [{ t: 0, v: 0.5 }] },
    };
    expect(gradeRun(s, s.seed(), s.seed(), run([keyframed, { name: "undo" }])).passed).toBe(true);
    // An undo with nothing before it, or an edit that failed, is not "did it, then undid it".
    expect(gradeRun(s, s.seed(), s.seed(), run([{ name: "undo" }])).passed).toBe(false);
    expect(
      gradeRun(s, s.seed(), s.seed(), run([{ ...half, ok: false }, { name: "undo" }])).passed,
    ).toBe(false);
    expect(gradeRun(s, s.seed(), s.seed(), run([{ name: "undo" }, half])).passed).toBe(false);
  });

  it("vertical_reframe_480p: the frame is filled, and the picture is not blown up past the ceiling", () => {
    const s = byId("vertical_reframe_480p");
    const set = (patch: Record<string, unknown>) => {
      const tl = copy(s.seed());
      Object.assign(tl.tracks[0].clips![0], patch);
      return tl;
    };
    const ok = (tl: Timeline) =>
      gradeRun(s, s.seed(), tl, run([{ name: "set_clip_properties" }])).passed;
    expect(ok(set({ fit: "cover" }))).toBe(true);
    expect(ok(set({ transform: { scale: 3.56 } }))).toBe(true); // contain, scaled up to fill
    expect(ok(s.seed())).toBe(false); // letterboxed: 16:9 in a 9:16 frame
    expect(ok(set({ transform: { scale: 1.78 } }))).toBe(false); // bigger, still not filled
    expect(ok(set({ fit: "cover", transform: { scale: 2 } }))).toBe(false); // 8x, past the ceiling
    expect(ok(set({ fit: "cover", transform: { position: { x: 0.8, y: 0.5 } } }))).toBe(false); // slid off
  });
});
