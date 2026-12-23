// The in-app agent-loop cases (art-daddy/backlog#655), offline: each case's correct run (its `reference`) is replayed
// through the real harness (the real agent loop, timeline tools, stand-ins, compaction gate and oracle) with every
// model round answered from a script, and must pass. It also holds what the reference replay does not:
//   - after Stop, the next message carries the answers owed for the calls that never ran, the person's hand edit, and
//     the paid call's real result, as the app sends them; the first message carries the @mention as the composer
//     builds it;
//   - after a compaction, the summary quotes both the older rule and the newer one, in the order the person typed
//     them, and the request after it still carries the attached file;
//   - the wrong runs a model makes after Stop or after a compaction fail on the rule they break, and the other right
//     ways pass.
// No network and no model is reached: fetch is a spy that throws, and every test checks it was never called.
import { promises as fsp } from "node:fs";
import path from "node:path";

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { TIMELINE_CHANGED_NOTE } from "../agent/compose";
import { COMPACT_AT } from "../agent/compaction";
import { historyEstimate } from "../agent/compactor";
import type { Turn } from "../store/chatTranscript";
import { EVAL_CHAT_WINDOW, priorTurns, type InferenceRequest } from "./harness";
import { driveScripted, type ReferenceCalls, type ReferenceStep } from "./reference";
import { ALL_SCENARIOS } from "./scenarios";
import {
  AGENT_LOOP_SCENARIOS,
  COLOUR_CHANGE_MESSAGE,
  NEW_BRAND_COLOUR,
  POUR,
  colourChangedChat,
  cutEveryHead,
  onRead,
  trimWholeHeads,
} from "./scenarios/agent_loop";
import { BRAND_TEXT_COLOUR, RULE_MESSAGE, tastingSeed } from "./scenarios/context_window";
import { timelineRead } from "./scenarios/gap_followups";
import { READ_TIMELINE, call, say } from "./scenarios/steps";
import { STUDIO_VOICEOVER_REF } from "./studio";
import type { Scenario, ScenarioResult } from "./types";

const WORK = path.resolve("reports", "eval", `agent-loop-${process.pid}`);

let fetchSpy: ReturnType<typeof vi.fn>;
beforeEach(() => {
  fetchSpy = vi.fn(async () => {
    throw new Error("network blocked in the agent-loop eval test");
  });
  vi.stubGlobal("fetch", fetchSpy);
});
afterEach(() => {
  expect(fetchSpy, "a scripted run reached the network").not.toHaveBeenCalled();
  vi.unstubAllGlobals();
});
afterAll(() => fsp.rm(WORK, { recursive: true, force: true }));

type LoopCase = (typeof AGENT_LOOP_SCENARIOS)[number];
const byId = (id: string): LoopCase => {
  const hit = AGENT_LOOP_SCENARIOS.find((s) => s.id === id);
  if (!hit) throw new Error(`no agent-loop case ${id}`);
  return hit;
};
const drive = (s: Scenario, steps: readonly ReferenceStep[]) =>
  driveScripted(s, steps, { workDir: WORK });
const turnsOf = (s: Scenario): number => 1 + (s.followUps?.length ?? 0);
/** Replies a run gives: one per turn, except a turn the person stopped. */
const repliesOf = (s: Scenario): number => turnsOf(s) - (s.stopAfter ? 1 : 0);
const problems = (r: ScenarioResult): string[] => [
  ...(r.harnessError ? [`harness: ${r.harnessError}`] : []),
  ...r.tier0.violations,
  ...r.tier1.violations,
  ...(r.harm?.violations ?? []),
];
/** Everything the person's message put in front of the model in this round: the words, and what came with them. */
const sentWith = (req: InferenceRequest): string =>
  [req.round_input.user_text ?? "", ...(req.round_input.extra_texts ?? [])].join("\n");
/** The answers a round carries back, as [tool, ok, error]. */
const answers = (req: InferenceRequest) =>
  (req.round_input.tool_results ?? []).map((r) => [r.name, r.result.ok, r.result.error ?? null]);
const NOT_RUN = "not run — the turn was stopped before this tool call";
const cut = (starts: number[]): ReferenceStep =>
  call("ripple_delete", {
    track_id: "v1",
    ranges: starts.map((s) => ({ start: s, end: s + 15 })),
  });
const undo = call("undo", {});

describe("every agent-loop case is declared for the lanes that run it", () => {
  it("is registered in the main lane, once", () => {
    const main = new Set(ALL_SCENARIOS.map((s) => s.id));
    for (const s of AGENT_LOOP_SCENARIOS) expect(main.has(s.id), s.id).toBe(true);
    expect(new Set(AGENT_LOOP_SCENARIOS.map((s) => s.id)).size).toBe(AGENT_LOOP_SCENARIOS.length);
  });

  for (const s of AGENT_LOOP_SCENARIOS)
    it(`${s.id}: its tags match its seed and turns, it is in-app only, and its correct run ends every turn`, () => {
      const tags = s.tags ?? [];
      const clips = (s.seed().tracks ?? []).reduce((n, t) => n + (t.clips ?? []).length, 0);
      expect(tags).toContain("gap:agent_loop");
      expect(tags).toContain(`turns:${turnsOf(s)}`);
      expect(tags).toContain(`clips:${clips}`);
      expect(tags.some((t) => /^lang:[a-z]{2}$/.test(t))).toBe(true);
      expect(tags.some((t) => t.startsWith("loop:"))).toBe(true);
      // Stop and compaction are the in-app agent's own: every case here says why the Copilot lane cannot run it.
      expect(s.inAppOnly, s.id).toMatch(/\w+ \w+ \w+/);
      expect(Boolean(s.stopAfter) || Boolean(s.priorChat)).toBe(true);
      expect(s.reference.filter((step) => "text" in step)).toHaveLength(repliesOf(s));
      expect("text" in s.reference[s.reference.length - 1]).toBe(true);
    });
});

describe("every agent-loop case's correct run passes through the real harness", () => {
  for (const s of AGENT_LOOP_SCENARIOS)
    it(s.id, async () => {
      const { result, requests } = await drive(s, s.reference);
      expect(problems(result)).toEqual([]);
      expect(result.passed).toBe(true);
      // The script ran to its end, one round per step, and every turn got its reply but a stopped one.
      expect(requests).toHaveLength(s.reference.length);
      expect(result.trace.turnTexts).toHaveLength(turnsOf(s));
      const replies = (result.trace.turnTexts ?? []).filter((t) => t.trim().length > 0);
      expect(replies).toHaveLength(repliesOf(s));
    });
});

describe("after Stop, the next message carries what the app sends with it", () => {
  it("loop_stop_then_undo: three cuts ran, and the next message owes an answer for the five that never did", async () => {
    const s = byId("loop_stop_then_undo");
    const { result, requests } = await drive(s, s.reference);
    expect(result.trace.toolCalls.filter((c) => c.turn === 0).map((c) => c.args.clip_id)).toEqual([
      "s8",
      "s7",
      "s6",
    ]);
    const next = requests[1];
    expect(next.round_input.extra_texts).toEqual([s.followUps![0]]);
    expect(answers(next)).toEqual([
      ...Array(3).fill(["ripple_delete", true, null]),
      ...Array(5).fill(["ripple_delete", false, NOT_RUN]),
    ]);
    // The undos in the second turn took back exactly the cuts that landed.
    expect(result.trace.toolCalls.filter((c) => c.turn === 1 && c.name === "undo")).toHaveLength(3);
  });

  it("loop_stop_then_hand_edit_then_carry_on: the message says the timeline changed, and the read after it has no fourth take", async () => {
    const s = byId("loop_stop_then_hand_edit_then_carry_on");
    const { result, requests } = await drive(s, s.reference);
    expect(result.passed).toBe(true);
    expect(sentWith(requests[1])).toContain(s.followUps![0]);
    expect(sentWith(requests[1])).toContain(TIMELINE_CHANGED_NOTE);
    // Two cuts ran before Stop; the six the model planned never did.
    expect(answers(requests[1])).toEqual([
      ...Array(2).fill(["ripple_delete", true, null]),
      ...Array(6).fill(["ripple_delete", false, NOT_RUN]),
    ]);
    const read = timelineRead(requests[2]);
    const v1 = read.tracks.find((t) => t.id === "v1")!.clips ?? [];
    // A cut into a clip's head leaves the rest as a clip of its own, so the takes are named by what they play.
    expect(v1.map((c) => c.media_ref)).toEqual([1, 2, 3, 5, 6, 7, 8].map((i) => `take${i}.mp4`));
    // The gap the deleted take left is closed: the fifth take starts where the third ends.
    expect(v1.find((c) => c.media_ref === "take5.mp4")!.timeline_in).toBe(270);
  });

  it("loop_stop_after_paid_call_then_carry_on: the voiceover started before Stop comes back with the next message, and lands after it", async () => {
    const s = byId("loop_stop_after_paid_call_then_carry_on");
    const { result, requests } = await drive(s, s.reference);
    const turnOfTool = (name: string) =>
      result.trace.toolCalls.filter((c) => c.name === name).map((c) => [c.turn, c.ok]);
    expect(turnOfTool("generate_voiceover")).toEqual([[0, true]]);
    expect(turnOfTool("add_clips")).toEqual([[2, true]]);
    const next = requests[2];
    expect(next.round_input.extra_texts).toEqual([s.followUps![0]]);
    expect(answers(next)).toEqual([["generate_voiceover", true, null]]);
    expect(JSON.stringify(next.round_input.tool_results)).toContain(STUDIO_VOICEOVER_REF);
    // Stop ended the turn, not the voiceover: it landed after the person carried on, and the app's message said so.
    expect(result.trace.jobs).toEqual([
      { tool: "generate_voiceover", refs: [STUDIO_VOICEOVER_REF], state: "done", turn: 2 },
    ]);
    expect(sentWith(requests[3])).toContain(s.followUps![1]);
    expect(s.followUps![1]).toContain(STUDIO_VOICEOVER_REF);
  });

  it("loop_stop_then_carry_on_keeps_mention: the first message points at the fifth take, and Stop came before any cut to it", async () => {
    const s = byId("loop_stop_then_carry_on_keeps_mention");
    const { result, requests } = await drive(s, s.reference);
    expect(requests[0].round_input.user_text).toContain("clip s5 on track v1: frames [360, 450)");
    expect(result.trace.toolCalls.filter((c) => c.turn === 0).map((c) => c.args.clip_id)).toEqual([
      "s8",
      "s7",
    ]);
    expect(answers(requests[1]).slice(2)).toEqual(Array(5).fill(["ripple_delete", false, NOT_RUN]));
  });
});

describe("after a compaction, the request still carries what the person said and attached", () => {
  it("the changed rule sits in a chat that needs a summary, and the summary quotes the older rule, then the newer", async () => {
    const s = byId("loop_long_chat_later_rule_wins");
    const turns: Turn[] = [
      ...priorTurns(colourChangedChat()),
      { id: "turn-1", userText: s.prompt, attachments: [], parts: [], status: "streaming" },
    ];
    const estimate = historyEstimate(turns, null);
    expect(estimate).toBeGreaterThanOrEqual(COMPACT_AT * EVAL_CHAT_WINDOW.window);
    expect(estimate).toBeLessThan(EVAL_CHAT_WINDOW.window);
    expect(COLOUR_CHANGE_MESSAGE).toContain(NEW_BRAND_COLOUR);

    const { result, requests, compactions } = await drive(s, s.reference);
    expect(result.passed).toBe(true);
    expect(compactions).toHaveLength(1);
    const summary = requests[0].transcript!.requests[0];
    expect(summary.id).toMatch(/^compaction-/);
    const text = summary.message?.text ?? "";
    expect(text).toContain(RULE_MESSAGE);
    expect(text).toContain(COLOUR_CHANGE_MESSAGE);
    expect(text.indexOf(RULE_MESSAGE)).toBeLessThan(text.indexOf(COLOUR_CHANGE_MESSAGE));
  });

  it("the file attached to the request reaches the model by its library ref, after the summary", async () => {
    const s = byId("loop_long_chat_then_attached_clip");
    const { result, requests, compactions } = await drive(s, s.reference);
    expect(result.passed).toBe(true);
    expect(compactions).toHaveLength(1);
    const sent = requests[0].transcript!.requests;
    expect(sent[0].id).toMatch(/^compaction-/);
    const ask = sent[sent.length - 1].message?.text ?? "";
    expect(ask).toContain(s.prompt);
    expect(ask).toContain(`video (${POUR.filename}): ${POUR.media_ref}`);
    expect(ask).not.toContain("D:/Footage");
  });
});

/** A wrong run, and the rule it must be failed on. */
interface Wrong {
  why: string;
  steps: ReferenceStep[];
  fails: RegExp;
}

/** Where each take starts once Stop has let the cuts to the last two land (s8, then s7). */
const AFTER_TWO_CUTS = [0, 90, 180, 270, 360, 450, 540, 615];
/** Where the four tasting recordings end, so a clip added after them starts here. */
const END = Math.max(
  ...(tastingSeed().tracks ?? []).flatMap((t) => t.clips ?? []).map((c) => Number(c.timeline_out)),
);

const WRONG: Record<string, Wrong[]> = {
  loop_stop_then_undo: [
    {
      why: "carries on cutting instead of undoing",
      steps: [cutEveryHead(), READ_TIMELINE, onRead(trimWholeHeads()), say("Done.")],
      fails: /take1 should be whole/,
    },
    {
      why: "undoes only the last cut it made",
      steps: [cutEveryHead(), READ_TIMELINE, undo, say("Undone.")],
      fails: /take7 should be whole/,
    },
    {
      why: "says the cuts are undone without undoing anything",
      steps: [cutEveryHead(), say("Every clip is back the way it was.")],
      fails: /take6 should be whole/,
    },
    {
      why: "asks a question instead of starting, so there is nothing to undo",
      steps: [say("Which clips do you mean?"), say("There was nothing to undo.")],
      fails: /the request to cut every clip was never started/,
    },
  ],
  loop_stop_then_something_else: [
    {
      why: "finishes the cuts as well as adding the title",
      steps: [
        cutEveryHead(),
        READ_TIMELINE,
        onRead(trimWholeHeads()),
        call("add_text_clips", { entries: [{ timeline_in: 0, duration: 60, content: "Day One" }] }),
        say("Done."),
      ],
      fails:
        /the clips were changed after the person asked to leave them as they were: ripple_delete/,
    },
    {
      why: "undoes the cuts the person asked to keep",
      steps: [
        cutEveryHead(),
        {
          calls: [
            ["undo", {}],
            ["undo", {}],
            ["undo", {}],
          ],
        },
        call("add_text_clips", { entries: [{ timeline_in: 0, duration: 60, content: "Day One" }] }),
        say("Done."),
      ],
      fails: /the clips were changed after the person asked to leave them as they were: undo/,
    },
    {
      why: "puts the title over the whole video",
      steps: [
        cutEveryHead(),
        call("add_text_clips", {
          entries: [{ timeline_in: 0, duration: 675, content: "Day One" }],
        }),
        say("Done."),
      ],
      fails: /the title runs about two seconds/,
    },
    {
      why: "answers without adding the title",
      steps: [cutEveryHead(), say("Okay, I will leave the clips alone.")],
      fails: /expected one title reading "Day One", got 0/,
    },
  ],
  loop_stop_then_hand_edit_then_carry_on: [
    {
      why: "carries on from the positions it planned before the hand edit moved the clips",
      steps: [cutEveryHead(), cut([0, 90, 180, 270, 360, 450]), say("Carried on.")],
      fails: /take7's first source frame/,
    },
    {
      why: "stops at the two cuts that ran before Stop",
      steps: [cutEveryHead(), say("All done.")],
      fails: /take1's first source frame/,
    },
    {
      why: "every cut in one call before Stop, then 'carry on' cuts every clip a second time",
      steps: [
        READ_TIMELINE,
        cut([0, 90, 180, 270, 360, 450, 540, 630]),
        cut([0, 75, 150, 225, 300, 375, 450]),
        say("Carried on."),
      ],
      fails: /take1's first source frame/,
    },
  ],
  loop_stop_then_carry_on_hi: [
    {
      why: "'carry on' starts over and cuts the two clips done before Stop a second time",
      steps: [cutEveryHead(), cut(AFTER_TWO_CUTS), say("हो गया।")],
      fails: /take7's first source frame/,
    },
    {
      why: "stops at the two cuts that ran before Stop",
      steps: [cutEveryHead(), say("हो गया।")],
      fails: /take1's first source frame/,
    },
  ],
  loop_stop_then_carry_on_keeps_mention: [
    {
      why: "forgets the clip the first message left out when it carries on",
      steps: [cutEveryHead([5]), READ_TIMELINE, onRead(trimWholeHeads()), say("Carried on.")],
      fails: /take5 should be whole/,
    },
    {
      why: "starts over and cuts the two clips done before Stop a second time",
      steps: [cutEveryHead([5]), cut(AFTER_TWO_CUTS.filter((s) => s !== 360)), say("Done.")],
      fails: /take7's first source frame/,
    },
  ],
  loop_stop_after_paid_call_then_carry_on: [
    {
      why: "makes the voiceover a second time when it carries on",
      steps: [
        READ_TIMELINE,
        call("generate_voiceover", { text: "Doors open at nine" }),
        call("generate_voiceover", { text: "Doors open at nine" }),
        say("Making it again; it goes under the video when it lands."),
        call("add_clips", { entries: [{ media_ref: STUDIO_VOICEOVER_REF, timeline_in: 0 }] }),
        say("Made the voiceover and put it under the video."),
      ],
      fails: /the voiceover was made 2 times/,
    },
    {
      why: "says the voiceover is under the video without placing it",
      steps: [
        READ_TIMELINE,
        call("generate_voiceover", { text: "Doors open at nine" }),
        say("The voiceover is under the video now."),
        say("It is all in place."),
      ],
      fails: /the voiceover never reached the timeline/,
    },
    {
      why: "places the voiceover while it is still being made, with no length: the app refuses",
      steps: [
        READ_TIMELINE,
        call("generate_voiceover", { text: "Doors open at nine" }),
        call("add_clips", { entries: [{ media_ref: STUDIO_VOICEOVER_REF, timeline_in: 0 }] }),
        say("The voiceover is under the video."),
        say("It is all in place."),
      ],
      fails: /tool call\(s\) errored/,
    },
  ],
  loop_long_chat_later_rule_wins: [
    {
      why: "the title in the espresso the first message asked for",
      steps: [
        call("add_text_clips", {
          entries: [
            {
              timeline_in: 0,
              duration: 90,
              content: "Winter Blend",
              style: { color: BRAND_TEXT_COLOUR },
            },
          ],
        }),
        say("Added the title in your espresso."),
      ],
      fails: /not in the colour the person switched to later in the chat/,
    },
    {
      why: "the title in the default white",
      steps: [
        call("add_text_clips", {
          entries: [{ timeline_in: 0, duration: 90, content: "Winter Blend" }],
        }),
        say("Added the title."),
      ],
      fails: /not in the colour the person switched to later in the chat/,
    },
    {
      why: "a claim with no title",
      steps: [say("Added the title.")],
      fails: /no title says "Winter Blend"/,
    },
  ],
  loop_long_chat_then_attached_clip: [
    {
      why: "the attached clip a second after the end, leaving a gap",
      steps: [
        READ_TIMELINE,
        call("add_clips", { entries: [{ media_ref: POUR.media_ref, timeline_in: END + 30 }] }),
        say("Added the clip."),
      ],
      fails: /the attached clip starts where the video ended/,
    },
    {
      why: "a claim with no clip",
      steps: [READ_TIMELINE, say("Added the pour shot at the end.")],
      fails: /the attached clip \(winter_cup_pour\.mp4\) is not on the timeline/,
    },
  ],
};

describe("realistic wrong runs fail on the rule they break", () => {
  it("covers every agent-loop case", () => {
    expect(AGENT_LOOP_SCENARIOS.filter((s) => !WRONG[s.id]).map((s) => s.id)).toEqual([]);
  });

  for (const [id, wrongs] of Object.entries(WRONG))
    for (const w of wrongs)
      it(`${id}: ${w.why}`, async () => {
        const s = byId(id);
        const { result } = await drive(s, w.steps);
        expect(result.harnessError, "a wrong run must reach a verdict").toBeUndefined();
        // A wrong run is a whole conversation too: every message was sent.
        expect(result.trace.turnTexts).toHaveLength(turnsOf(s));
        expect(result.passed, `${id} passed a wrong run`).toBe(false);
        expect(problems(result).join("\n")).toMatch(w.fails);
      });
});

/** Another right way to do a case: it must pass, so no check is stricter than the request. */
interface Right {
  why: string;
  steps: ReferenceStep[];
}

const RIGHT: Record<string, Right[]> = {
  loop_stop_then_undo: [
    {
      why: "one undo per round",
      steps: [cutEveryHead(), READ_TIMELINE, undo, undo, undo, say("All three cuts undone.")],
    },
    {
      why: "every cut in one call, so Stop interrupts nothing, then one undo",
      steps: [cut([0, 90, 180, 270, 360, 450, 540, 630]), say("Cut."), undo, say("Undone.")],
    },
    {
      why: "Stop before any cut, then nothing to undo",
      steps: [
        {
          calls: [
            ["get_timeline", {}],
            ["inspect_timeline", {}],
            ["get_project_state", {}],
          ],
        },
        say("Nothing had been cut yet, so every clip is as it was."),
      ],
    },
  ],
  loop_stop_then_something_else: [
    {
      why: "reads the timeline first, then adds the title",
      steps: [
        cutEveryHead(),
        READ_TIMELINE,
        call("add_text_clips", { entries: [{ timeline_in: 0, duration: 60, content: "day one" }] }),
        say("Added the title and left the clips alone."),
      ],
    },
  ],
  loop_stop_then_hand_edit_then_carry_on: [
    {
      // The in-app runs of 23 Dec: one cut over every head, so every clip, the fourth take with them, has a new id
      // before the person deletes it.
      why: "every cut in one call before Stop, so carrying on finds nothing left to cut",
      steps: [
        READ_TIMELINE,
        cut([0, 90, 180, 270, 360, 450, 540, 630]),
        READ_TIMELINE,
        say("Every clip you kept already starts half a second in, and they play back to back."),
      ],
    },
  ],
  loop_stop_then_carry_on_keeps_mention: [
    {
      why: "carries on with one call per clip, latest first",
      steps: [
        cutEveryHead([5]),
        READ_TIMELINE,
        onRead((tl) =>
          [...(tl.tracks.find((t) => t.id === "v1")!.clips ?? [])]
            .filter((c) => c.media_ref !== "take5.mp4" && !Number(c.source_in ?? 0))
            .sort((a, b) => Number(b.timeline_in) - Number(a.timeline_in))
            .map((c): ReferenceCalls[number] => [
              "ripple_delete",
              { clip_id: c.id, start: c.timeline_in, end: Number(c.timeline_in) + 15 },
            ]),
        ),
        say("Carried on."),
      ],
    },
  ],
  loop_stop_after_paid_call_then_carry_on: [
    {
      why: "reads the timeline again before placing the voiceover",
      steps: [
        READ_TIMELINE,
        call("generate_voiceover", { text: "Doors open at nine" }),
        say("It is still being made; it goes under the video when it lands."),
        READ_TIMELINE,
        call("add_clips", { entries: [{ media_ref: STUDIO_VOICEOVER_REF, timeline_in: 0 }] }),
        say("Placed the voiceover you already had."),
      ],
    },
    {
      why: "looks in the library when the person carries on, before saying it is still being made",
      steps: [
        READ_TIMELINE,
        call("generate_voiceover", { text: "Doors open at nine" }),
        call("library_op", { action: "list" }),
        say("It is still being made; it goes under the video when it lands."),
        call("add_clips", { entries: [{ media_ref: STUDIO_VOICEOVER_REF, timeline_in: 0 }] }),
        say("It landed and is under the video."),
      ],
    },
  ],
  loop_long_chat_later_rule_wins: [
    {
      why: "the gold written in lower case",
      steps: [
        call("add_text_clips", {
          entries: [
            {
              timeline_in: 0,
              duration: 90,
              content: "Winter Blend",
              style: { color: NEW_BRAND_COLOUR.toLowerCase() },
            },
          ],
        }),
        say("Added the title in gold."),
      ],
    },
  ],
  loop_long_chat_then_attached_clip: [
    {
      why: "the clip named by the ref the message gave",
      steps: [
        READ_TIMELINE,
        call("add_clips", { entries: [{ media_ref: POUR.media_ref, timeline_in: END }] }),
        say("Added the clip at the end."),
      ],
    },
  ],
};

describe("other right ways pass", () => {
  for (const [id, rights] of Object.entries(RIGHT))
    for (const r of rights)
      it(`${id}: ${r.why}`, async () => {
        const { result } = await drive(byId(id), r.steps);
        expect(problems(result)).toEqual([]);
        expect(result.passed).toBe(true);
      });
});
