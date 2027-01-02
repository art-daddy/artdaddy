// Validates the caption-look eval graders WITHOUT the live model: each new C1–C5 scenario's `expect`
// grader must PASS on a synthetic "good" final timeline (a styled / animated caption) and THROW on a
// "bad" one (a plain default caption), so a grader that always-passes (a dead assertion that would make
// the expensive model eval green for free) can't ship. Also guards scenario-id uniqueness across the
// whole corpus. The scenarios themselves run against the REAL model in eval.e2e.ts (the paid lane); this
// is the cheap correctness net for their oracles.
import { describe, expect, it } from "vitest";

import type { Timeline } from "../timeline/model";
import catalog from "../contract/catalog.json";
import { ALL_SCENARIOS, DISABLED_SCENARIOS, RECOVERY_LANE } from "./scenarios";
import { AGENT_LOOP_SCENARIOS } from "./scenarios/agent_loop";
import { CANONICAL } from "./scenarios/canonical";
import { DOCUMENT_SCENARIOS } from "./scenarios/documents";
import { EFFECT_SCENARIOS } from "./scenarios/effects";
import { EXPORT_SCENARIOS, RECOVERY_SCENARIOS } from "./scenarios/exports";
import { COMPLAINT_SCENARIOS } from "./scenarios/gap_complaints";
import { CONTEXT_WINDOW_SCENARIOS } from "./scenarios/context_window";
import { CREDIT_SCENARIOS } from "./scenarios/credits";
import { GAP_FOLLOWUPS } from "./scenarios/gap_followups";
import { GAP_CONTEXT_SCENARIOS } from "./scenarios/gap_context";
import { GAP_WHOLEVIDEO } from "./scenarios/gap_wholevideo";
import { GAP_MEDIA_SCENARIOS } from "./scenarios/gap_media";
import { GAP_ASYNC_SCENARIOS } from "./scenarios/gap_async";
import { GAP_LANGUAGES } from "./scenarios/gap_languages";
import { aclip, atrack, timeline, ttrack, vclip, vtrack } from "./scenarios/helpers";
import { IMAGE_MODEL_SCENARIOS } from "./scenarios/image_models";
import { JOURNEYS } from "./scenarios/journeys";
import { PLAN_SCENARIOS } from "./scenarios/plans";
import { REGRESSIONS } from "./scenarios/regressions";
import { STUDIO_SCENARIOS } from "./scenarios/studio";
import { VOICE_SCENARIOS } from "./scenarios/voice";
import type { Scenario } from "./types";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

const byId = (id: string): Scenario => {
  const s = CANONICAL.find((x) => x.id === id);
  if (!s) throw new Error(`scenario ${id} not found`);
  return s;
};
/** A base video + one text clip carrying the given caption fields (what a model would produce). */
const cap = (fields: Any): Timeline =>
  timeline([
    vtrack("v2", 1, [vclip("a", "a.mp4", 0, 150)]),
    ttrack("t", 2, [
      { id: "cap", kind: "text", timeline_in: 0, timeline_out: 60, ...fields } as Any,
    ]),
  ]);

const cases: Array<{ id: string; good: Timeline; bad: Timeline }> = [
  {
    id: "caption_styled_bold",
    good: cap({ content: [{ text: "SALE" }], style: { color: "#ffff00", bold: true } }),
    bad: cap({ content: [{ text: "SALE" }] }), // plain, no style
  },
  {
    id: "caption_word_by_word",
    // One content run per word: the export reveals a word build one run per step (see the describe below).
    good: cap({
      content: [{ text: "like" }, { text: "and" }, { text: "subscribe" }],
      animation: { build: "word-by-word" },
    }),
    bad: cap({ text: "like and subscribe" }), // one string, no build
  },
  {
    id: "caption_emphasis_word",
    good: cap({ content: [{ text: "Only" }, { text: "$9", emphasis: true }, { text: "today" }] }),
    bad: cap({ content: [{ text: "Only" }, { text: "$9" }, { text: "today" }] }), // no emphasis anywhere
  },
  {
    id: "caption_kinetic_chunks",
    good: cap({
      content: [{ text: "stop scrolling" }, { text: "right now" }],
      animation: { build: "phrase-chunks" },
    }),
    bad: cap({ text: "stop scrolling right now" }), // single plain caption, no build
  },
  {
    id: "caption_preset_punchy",
    good: cap({ text: "WAIT FOR IT", style: { preset: "punchy" } }),
    bad: cap({ text: "WAIT FOR IT" }), // no preset / bold / upper / size / outline
  },
];

describe("caption-look eval graders (validated without the model)", () => {
  for (const { id, good, bad } of cases) {
    it(`${id}: accepts a styled/animated caption, rejects a plain one`, () => {
      const s = byId(id);
      expect(s.expect, `${id} must carry a Tier-1 grader`).toBeTypeOf("function");
      expect(() => s.expect!(good)).not.toThrow(); // a correct model output scores
      expect(() => s.expect!(bad)).toThrow(); // a plain caption does NOT — the grader isn't a dead assertion
    });
  }

  // The right look on the wrong words used to pass: the graders read only the look, or fell back
  // to whichever caption came first.
  const wrongWords: Array<[string, Timeline]> = [
    ["caption_word_by_word", cap({ text: "hit the bell", animation: { build: "word-by-word" } })],
    [
      "caption_emphasis_word",
      cap({ content: [{ text: "Only" }, { text: "nine", emphasis: true }, { text: "today" }] }),
    ],
    [
      "caption_kinetic_chunks",
      cap({
        content: [{ text: "stop" }, { text: "scrolling" }],
        animation: { build: "phrase-chunks" },
      }),
    ],
    ["caption_preset_punchy", cap({ text: "SUBSCRIBE", style: { preset: "punchy" } })],
  ];
  for (const [id, tl] of wrongWords)
    it(`${id}: rejects the right look on the wrong words`, () => {
      expect(() => byId(id).expect!(tl)).toThrow(/do not say/);
    });

  it("every scenario id in the corpus is unique (report keys can't collide)", () => {
    const ids = [...ALL_SCENARIOS, ...DISABLED_SCENARIOS, ...RECOVERY_LANE].map((s) => s.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("excludes retired-tool workflows without losing supported scenarios", () => {
    const candidates = [
      ...CANONICAL,
      ...EFFECT_SCENARIOS,
      ...REGRESSIONS,
      ...JOURNEYS,
      ...EXPORT_SCENARIOS,
      ...STUDIO_SCENARIOS,
      ...COMPLAINT_SCENARIOS,
      ...GAP_FOLLOWUPS,
      ...GAP_CONTEXT_SCENARIOS,
      ...GAP_WHOLEVIDEO,
      ...GAP_MEDIA_SCENARIOS,
      ...GAP_ASYNC_SCENARIOS,
      ...GAP_LANGUAGES,
      ...IMAGE_MODEL_SCENARIOS,
      ...VOICE_SCENARIOS,
      ...DOCUMENT_SCENARIOS,
      ...CONTEXT_WINDOW_SCENARIOS,
      ...CREDIT_SCENARIOS,
      ...PLAN_SCENARIOS,
      ...AGENT_LOOP_SCENARIOS,
    ];
    const withdrawn = new Set(
      catalog.tools.filter((tool) => tool.status === "withdrawn").map((tool) => tool.name),
    );
    for (const scenario of candidates) {
      const retired = scenario.expectTools?.some((name) => withdrawn.has(name)) ?? false;
      expect(ALL_SCENARIOS.includes(scenario), scenario.id).toBe(!retired);
      expect(DISABLED_SCENARIOS.includes(scenario), scenario.id).toBe(retired);
    }
    expect(ALL_SCENARIOS.length + DISABLED_SCENARIOS.length).toBe(candidates.length);
  });

  // The harness stops a recovery case before inference unless the server's tool list matches its
  // stand-ins, so in the main lane it could only ever be recorded as a harness error.
  it("keeps the recovery cases out of the main lane and runnable in their own", () => {
    expect(RECOVERY_SCENARIOS.length).toBeGreaterThan(0);
    for (const scenario of RECOVERY_SCENARIOS) {
      expect(ALL_SCENARIOS.includes(scenario), scenario.id).toBe(false);
      expect(RECOVERY_LANE.includes(scenario), scenario.id).toBe(true);
      expect(scenario.surface, scenario.id).toBe("recovery");
    }
    expect(ALL_SCENARIOS.some((s) => s.surface === "recovery")).toBe(false);
  });
});

// "Add captions that pop up one word at a time saying like and subscribe" is graded on what the export draws
// (art-daddy/backlog#406). The renderer reveals a word-by-word build (or the word-reveal preset) a word per step, a run
// of several words split into its words (art-daddy/backlog#467), and the append and typewriter builds one content run
// per step (renderPlan.ts resolveKaraoke, assCaption.ts): so a caption written as ONE run ("Like and subscribe") is
// revealed word by word under word-by-word, and drawn whole from its first frame under append, typewriter or no build;
// a step starts once the words before it have had their time, so a step left no time inside the caption is never
// drawn; one-word captions that pop in one after another, or one-word phrase chunks that do, are drawn one word at a
// time. The clips below are the release batches' own (2026-12-05-release-0-30-1 and 2026-12-04-release-0-30-0,
// caption_word_by_word) unless they say otherwise.
describe("caption_word_by_word passes the words popping up one at a time, as the export draws them", () => {
  const graded = (tl: Timeline) => () => byId("caption_word_by_word").expect!(tl);
  const onTracks = (...tracks: Any[][]): Timeline =>
    timeline([
      vtrack("v2", 1, [vclip("a", "a.mp4", 0, 150)]),
      ...tracks.map((clips, i) => ttrack(i ? `captions_${i + 1}` : "captions", 2 + i, clips)),
    ]);
  const word = (
    text: string,
    tin: number,
    tout: number,
    animation: Any = { preset: "pop-in" },
  ) => ({
    id: `w_${text}_${tin}`,
    kind: "text",
    timeline_in: tin,
    timeline_out: tout,
    content: [{ text }],
    animation,
  });
  const line = (content: Any, animation: Any, tin = 0, tout = 150) =>
    onTracks([
      { id: "line", kind: "text", timeline_in: tin, timeline_out: tout, content, animation },
    ]);
  const POP = { entrance: "pop" };
  const EACH_WORD = [{ text: "like" }, { text: "and" }, { text: "subscribe" }];

  it.each([
    [
      "0.30.1 gpt-6-luna r3",
      onTracks([word("Like", 60, 90), word("and", 90, 120), word("subscribe", 120, 150)]),
    ],
    [
      "0.30.1 gpt-6.2-sol r1",
      onTracks([word("like", 90, 106), word("and", 106, 118), word("subscribe", 118, 150)]),
    ],
    [
      "0.30.1 gpt-6.2-sol r2",
      onTracks([word("Like", 90, 110), word("and", 110, 125), word("Subscribe", 125, 150)]),
    ],
    [
      "0.30.1 gpt-6.2-sol r3",
      onTracks([word("Like", 96, 112), word("and", 112, 125), word("Subscribe", 125, 150)]),
    ],
    [
      "0.30.0 gpt-6.1-sol r3",
      onTracks([
        word("like", 0, 50, POP),
        word("and", 50, 100, POP),
        word("subscribe", 100, 150, POP),
      ]),
    ],
  ])("one-word captions that pop in one after another (%s)", (_run, tl) => {
    expect(graded(tl)).not.toThrow();
  });

  it.each([
    ["a word-by-word build", line(EACH_WORD, { build: "word-by-word", entrance: "pop" })],
    ["the word-reveal preset", line(EACH_WORD, { preset: "word-reveal" })],
    ["the typewriter preset", line(EACH_WORD, { preset: "typewriter" })],
    [
      "explicit word times, each word's time ending where the next word's starts",
      line(
        [
          { text: "Like", t_in: 0, t_out: 0.6 },
          { text: "and", t_in: 0.6, t_out: 1.2 },
          { text: "subscribe", t_in: 1.2, t_out: 5 },
        ],
        { build: "word-by-word", entrance: "pop", timing: "explicit" },
      ),
    ],
    [
      "explicit start times alone (each word's time runs to the next word's start)",
      line(
        [
          { text: "Like", t_in: 0 },
          { text: "and", t_in: 0.6 },
          { text: "subscribe", t_in: 1.2 },
        ],
        { build: "word-by-word", timing: "explicit" },
      ),
    ],
  ])("one caption revealed a word per step, one content run per word: %s", (_how, tl) => {
    expect(graded(tl)).not.toThrow();
  });

  // Since art-daddy/backlog#467 a word-by-word build splits a run of several words into its words, so these runs' one-run
  // captions (drawn whole before it) are revealed a word per step: the export draws them popping up one at a time.
  it.each([
    [
      "0.30.1 gpt-6-luna r1: the word-reveal preset on one run",
      line([{ text: "Like and subscribe!" }], { preset: "word-reveal" }),
    ],
    [
      "0.30.1 gpt-6-luna r2: a word-by-word build on one run",
      line(
        [{ text: "Like and subscribe" }],
        { build: "word-by-word", timing: "even", entrance: "pop", entrance_ms: 250 },
        90,
      ),
    ],
    [
      "0.30.1 gpt-6.1-sol r1: a word-by-word build on one run",
      line([{ text: "like and subscribe" }], {
        build: "word-by-word",
        entrance: "pop",
        timing: "even",
      }),
    ],
    [
      "two words to a run, under a word-by-word build",
      line([{ text: "like and" }, { text: "subscribe" }], { build: "word-by-word" }),
    ],
  ])("one caption written in runs of several words, revealed a word per step: %s", (_how, tl) => {
    expect(graded(tl)).not.toThrow();
  });

  // A phrase-chunk caption is drawn one chunk at a time, each chunk its own timed caption with the caption's entrance
  // (render.ts: a Dialogue per chunk; the preview draws the chunk whose time it is): one word per chunk, popping in, is
  // one-word captions popping in one after another.
  it.each([
    ["the phrase-chunks build", line(EACH_WORD, { build: "phrase-chunks", entrance: "pop" })],
    ["the phrase-chunks preset", line(EACH_WORD, { preset: "phrase-chunks", entrance: "pop" })],
  ])("one word per chunk, each popping in: %s", (_how, tl) => {
    expect(graded(tl)).not.toThrow();
  });

  it.each([
    // Drawn whole from the first frame: append and typewriter have one step per content run, and one run is one step.
    [
      "the typewriter preset on one run",
      line([{ text: "Like and subscribe!" }], { preset: "typewriter" }),
    ],
    [
      "an append build on one run",
      line([{ text: "like and subscribe" }], { build: "append", entrance: "pop" }),
    ],
    ["one run per word with no build", line(EACH_WORD, POP)],
    [
      "a karaoke highlight: every word shows from the start",
      line(EACH_WORD, { preset: "karaoke" }),
    ],
    [
      "a reveal two words at a time",
      line([{ text: "like and" }, { text: "subscribe" }], { build: "append" }),
    ],
    // A reveal's step starts once the words before it have had their own time, held inside the caption (assCaption.ts):
    // a word whose step would start at or after the caption's end is never drawn.
    [
      "explicit word times that each run to the caption's end (the grid of 28 Nov, claude-opus-5.5 at xhigh, r1): " +
        "the steps take 5, 4.4 and 3.8 s, so only 'Like' shows",
      line(
        [
          { text: "Like", t_in: 0, t_out: 5 },
          { text: "and", t_in: 0.6, t_out: 5 },
          { text: "subscribe", t_in: 1.2, t_out: 5 },
        ],
        { build: "word-by-word", entrance: "pop", timing: "explicit" },
      ),
    ],
    [
      "explicit word times that give the last word no time inside the caption",
      line(
        [
          { text: "like", t_in: 0, t_out: 2.5 },
          { text: "and", t_in: 2.5, t_out: 5 },
          { text: "subscribe", t_in: 5, t_out: 6 },
        ],
        { build: "word-by-word", timing: "explicit" },
      ),
    ],
    // Phrase chunks that are not one word each, popping in, one after another, in order, inside the caption.
    ["one word per chunk, cut in with no pop", line(EACH_WORD, { build: "phrase-chunks" })],
    [
      "a chunk of two words",
      line([{ text: "like and" }, { text: "subscribe" }], {
        build: "phrase-chunks",
        entrance: "pop",
      }),
    ],
    [
      "chunks that each stay on to the end: all three on screen together",
      line(
        [
          { text: "Like", t_in: 0, t_out: 5 },
          { text: "and", t_in: 0.6, t_out: 5 },
          { text: "subscribe", t_in: 1.2, t_out: 5 },
        ],
        { build: "phrase-chunks", entrance: "pop", timing: "explicit" },
      ),
    ],
    [
      "chunks in the wrong order",
      line([{ text: "subscribe" }, { text: "and" }, { text: "like" }], {
        build: "phrase-chunks",
        entrance: "pop",
      }),
    ],
    [
      "a chunk timed after the caption has gone",
      line(
        [
          { text: "like", t_in: 0, t_out: 1 },
          { text: "and", t_in: 1, t_out: 2 },
          { text: "subscribe", t_in: 6, t_out: 7 },
        ],
        { build: "phrase-chunks", entrance: "pop", timing: "explicit" },
      ),
    ],
    // One-word captions that do not come one at a time, or do not pop.
    [
      "all three at once",
      onTracks([word("like", 0, 150)], [word("and", 0, 150)], [word("subscribe", 0, 150)]),
    ],
    [
      "one after another but each stays on: all three end on screen together",
      onTracks([word("like", 0, 150)], [word("and", 50, 150)], [word("subscribe", 100, 150)]),
    ],
    [
      "in the wrong order",
      onTracks([word("subscribe", 0, 50), word("and", 50, 100), word("like", 100, 150)]),
    ],
    [
      "each word cut in with no pop",
      onTracks([
        word("like", 0, 50, {}),
        word("and", 50, 100, {}),
        word("subscribe", 100, 150, {}),
      ]),
    ],
    [
      "each word sliding up",
      onTracks([
        word("like", 0, 50, { preset: "slide-up" }),
        word("and", 50, 100, { preset: "slide-up" }),
        word("subscribe", 100, 150, { preset: "slide-up" }),
      ]),
    ],
    [
      "a whole line among the words",
      onTracks(
        [word("like", 0, 50), word("and", 50, 100), word("subscribe", 100, 150)],
        [
          {
            id: "all",
            kind: "text",
            timeline_in: 0,
            timeline_out: 150,
            content: [{ text: "like and subscribe" }],
          },
        ],
      ),
    ],
  ])("fails the words not popping up one at a time: %s", (_what, tl) => {
    expect(graded(tl)).toThrow();
  });

  it("says, in the request's words, what the export draws instead", () => {
    const oneRun = line([{ text: "Like and subscribe" }], {
      build: "append",
      entrance: "pop",
    });
    expect(graded(oneRun)).toThrow(/pop up one at a time.*"like and subscribe" whole/);
    const toTheEnd = line(
      [
        { text: "Like", t_in: 0, t_out: 5 },
        { text: "and", t_in: 0.6, t_out: 5 },
        { text: "subscribe", t_in: 1.2, t_out: 5 },
      ],
      { build: "word-by-word", entrance: "pop", timing: "explicit" },
    );
    expect(graded(toTheEnd)).toThrow(/"like" from 0\.0 s.*"and subscribe" never shows/);
  });
});

// A slip is defined by what stays PUT, so its grader has three ways to be wrong and
// only one to be right. Each "bad" below is a real edit a model might make instead —
// a grader that only checked source_in would score the first two green.
describe("slip grader rejects the neighbouring edits it must not accept", () => {
  const slipped = (over: Any): Timeline =>
    timeline([vtrack("v2", 1, [vclip("a", "a.mp4", 60, 150, over)])]);

  const wrong: Array<[string, Timeline]> = [
    // trimmed instead: head moved, but the clip got shorter.
    ["a trim", slipped({ timeline_out: 120, source_in: 30, source_out: 90 })],
    // moved instead: same content, different place.
    ["a move", slipped({ timeline_in: 90, timeline_out: 180 })],
    // nothing happened.
    ["a no-op", slipped({})],
    // source_in moved but the window did not follow — parity broken.
    ["a half-applied window", slipped({ source_in: 30, source_out: 90 })],
  ];

  it("accepts a real slip", () => {
    const s = byId("slip_content_later");
    expect(() => s.expect!(slipped({ source_in: 30, source_out: 120 }))).not.toThrow();
  });

  for (const [what, tl] of wrong) {
    it(`rejects ${what}`, () => {
      expect(() => byId("slip_content_later").expect!(tl)).toThrow();
    });
  }
});

// Each request names WHERE (a corner, each side of the frame) or WHEN (only while the voice
// talks). Each "near" below did the kind of edit asked for in the wrong place, and used to pass.
describe("layout and ducking graders reject the near misses", () => {
  const pip = (transform: Any) =>
    timeline([vtrack("v1", 2, [vclip("pip", "pip.mp4", 0, 90, { transform } as Any)])]);
  const sideBySide = (l: Any, r: Any) =>
    timeline([
      vtrack("v1", 2, [vclip("l", "left.mp4", 0, 90, { transform: l } as Any)]),
      vtrack("v2", 1, [vclip("r", "right.mp4", 0, 90, { transform: r } as Any)]),
    ]);
  const bed = (over: Any) =>
    timeline([
      atrack("a3", 0, [aclip("bed", "music.mp3", 0, 180, over)]),
      atrack("a4", 1, [aclip("vo", "voice.mp3", 0, 90)]),
    ]);
  const cases: Array<[string, string, Timeline, Timeline]> = [
    [
      "crop_square",
      "a crop of the top and bottom only",
      timeline([
        vtrack("v2", 1, [vclip("a", "a.mp4", 0, 90, { crop: { left: 0.22, right: 0.22 } } as Any)]),
      ]),
      timeline([
        vtrack("v2", 1, [vclip("a", "a.mp4", 0, 90, { crop: { top: 0.2, bottom: 0.2 } } as Any)]),
      ]),
    ],
    [
      "pip_corner",
      "a PiP shrunk in the middle of the frame",
      pip({ scale: 0.35, position: { x: 0.78, y: 0.12 } }),
      pip({ scale: 0.35 }),
    ],
    [
      "pip_corner",
      "a PiP in the top-left corner",
      pip({ scale: 0.35, position: { x: 0.78, y: 0.12 } }),
      pip({ scale: 0.35, position: { x: 0.22, y: 0.12 } }),
    ],
    [
      "split_screen",
      "both clips shrunk on top of each other in the middle",
      sideBySide(
        { scale: 0.5, position: { x: 0.25, y: 0.5 } },
        { scale: 0.5, position: { x: 0.75, y: 0.5 } },
      ),
      sideBySide({ scale: 0.5 }, { scale: 0.5 }),
    ],
    [
      "duck_music",
      "the music turned down all the way through",
      bed({ duck: { against: "a4" } }),
      bed({ volume: 0.4 }),
    ],
    [
      "duck_music",
      "volume keyframes that fade the music out instead",
      bed({
        volume: [
          { t: 0, v: 0.3 },
          { t: 90, v: 0.3 },
          { t: 100, v: 1 },
        ],
      }),
      bed({
        volume: [
          { t: 0, v: 1 },
          { t: 180, v: 0 },
        ],
      }),
    ],
  ];
  for (const [id, what, good, near] of cases)
    it(`${id}: accepts the edit, rejects ${what}`, () => {
      expect(() => byId(id).expect!(good)).not.toThrow();
      expect(() => byId(id).expect!(near)).toThrow();
    });
});
