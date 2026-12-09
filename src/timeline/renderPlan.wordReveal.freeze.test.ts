// Freezes what the export and the preview draw for word-by-word captions written ONE WORD PER RUN, and for
// captions that are not word by word, as they were before art-daddy/backlog#467 split a one-run word-by-word
// caption into its words.
//
// The table in __fixtures__/wordRevealFreeze.json was written ONCE by running the OLD code at client `staging`
// a3b4351e over the cases below, and this test asserts the code still draws the same: the export's caption files
// (the .ass libass burns in, byte for byte) and the preview's text layer at every quarter second. It is never
// regenerated to make it pass; a case whose drawing changes on purpose is a decision, made with its own evidence.
//
// The six cases after "three runs in their own font, size, underline and outline" (art-daddy/backlog#479, round 2 of
// art-daddy/artdaddy#145) were written once by the code at 573ef286, before the runs' shares of a caption's time were
// rounded once against its whole centiseconds: two long captions that lose their last word (plain, and with a hero),
// times in frames as add_captions writes them, seven runs of word highlight, explicit times that add up past the
// caption, and a caption whose length is not a whole number of centiseconds.
//
// What it protects: content already written one word per run (what add_captions writes) reveals exactly as it
// did, and every build that is not word by word (a whole line, word highlight, karaoke, typewriter, append,
// phrase chunks, a styled run) draws exactly as it did. Only a run that holds several words under a word-by-word
// build may change, and (art-daddy/backlog#480) a caption whose runs carry their own look under it; and (#479, the
// last paragraph) the times at which a karaoke or reveal caption's runs come on.
//
// art-daddy/backlog#480 (the owner, 8 Dec 2026: "A. The export reveals them word by word, keeping each word's
// style") added the cases after "two runs, one in its own colour": runs that carry their own look (a style, or a
// hero) under every build that is not word by word. Their entries were written once, by the code at a6445d8a
// (art-daddy/artdaddy#141's head), before styled runs were split, and are held the same way.
//
// One entry moved on purpose with #480, by its rule "styled runs now split into words", and only it: "one word per
// run, a hero word". Its export was one whole-line Dialogue from 0 to 2 s; it is now three steps at the times the same
// words without the hero take (0.67 s and 1.34 s), "and" in the emphasis colour from its own step on, and the last
// step's text is the old whole line's, byte for byte. Its plan's words are the same words at the same durations, each
// naming its run (`run`). Its preview did not move (it already revealed a run, here a word, at a time). Putting back
// only renderPlan.ts and assCaption.ts of a6445d8a gives back the old entry exactly.
//
// Eleven entries moved on purpose with rounds 2 and 3 of art-daddy/artdaddy#145 (art-daddy/backlog#479), by one rule,
// and only they: the runs of a karaoke or reveal caption share its time as the export writes it, its whole centiseconds
// (its end's less its start's, each cut as assTime cuts it). Run k starts at k/n of them, rounded, under even timing;
// under explicit or transcript timing it starts at its own time on the timeline, the caption's start plus the spans
// before it, cut once to the centisecond with a float's error forgiven (stepCentiseconds); and none starts at or past
// the caption's last centisecond. Before, each run's share was rounded on its own and the shares were summed. Only
// times moved: 127 Dialogues their times (by 1 to 29 centiseconds; no step starts later than before but one, below), 3
// word-highlight lines their \k durations, 72 of the plan's words their durations, and 69 preview samples, each now
// showing what the export's step shows at that frame. 3 Dialogues were added, steps that had run past the caption's end
// and were never drawn: the last word of both sixty-word captions, and the last of the explicit times that add up past
// the caption (on 1.99 s to 2.00 s, a centisecond no frame lands in: art-daddy/backlog#482). No word, text, look, style
// line or header moved. By kind: three even runs over 2 s (six cases: the second boundary 1.34 s -> 1.33 s, the words'
// 67 + 67 + 67 centiseconds 67 + 66 + 67); sixty even runs over 441 frames (two: boundary k at 24.5k rounded where it
// was 25k, and a sixtieth step); seven runs of word highlight (one: \k 29 x 7, 203 of 200, -> 29 + 28 + ... = 200);
// explicit spans past the caption (one: the last step added); and a caption from frame 2 to 63 (one run: its words share
// 204 centiseconds, 2.10 s less 0.06 s, where they shared the rounded 203, so its third word starts 1.42 s, not 1.41 s,
// on the same frame: the step that starts later). Times in frames as add_captions writes them, and transcript times, did
// not move. (Round 2 moved the transcript case's "subscribe" to 0.64 s: its spans add up to 0.6499999999999999 s, 0.7 -
// 0.45 being 0.24999999999999994, and round 2 cut that plainly. Round 3 forgives the float's error, and the entry is back
// as staging drew it, byte for byte.) Putting back only renderPlan.ts and assCaption.ts of 573ef286 gives back every old
// entry exactly.
import { describe, expect, it } from "vitest";

import freezeData from "./__fixtures__/wordRevealFreeze.json";
import { toSecondsView } from "./frames";
import type { Timeline } from "./model";
import { buildRenderCommand } from "./render";
import { resolveRenderPlan } from "./renderPlan";
import { buildScene } from "../preview/scene";

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- the cases poke uncommon clip fields
type Any = any;

const FPS = 30;
/** Every clip runs frames 0 to 60 (two seconds), so a quarter-second sample lands inside every step, unless a case
 *  sets its own `timeline_out` (the long captions of art-daddy/backlog#479): then the preview is sampled over it. */
const OUT = 60;

const runs = (words: string[]) => words.map((text) => ({ text }));

/** The clip fields of each frozen case, keyed by what it is. */
const CASES: Record<string, Any> = {
  // One word per run: what add_captions writes. These must reveal exactly as before.
  "one word per run, word-reveal preset, even timing": {
    content: runs(["Like", "and", "subscribe"]),
    animation: { preset: "word-reveal" },
  },
  "one word per run, word-by-word build, transcript times": {
    content: [
      { text: "Like", t_in: 0, t_out: 0.4 },
      { text: "and", t_in: 0.45, t_out: 0.7 },
      { text: "subscribe", t_in: 0.8, t_out: 1.9 },
    ],
    animation: { build: "word-by-word", timing: "transcript" },
  },
  "one word per run, Japanese, word-reveal preset": {
    content: runs(["藤村", "の", "り", "を"]),
    animation: { preset: "word-reveal" },
  },
  "one word per run, Arabic, word-by-word build": {
    content: runs(["وعد", "بلفور", "هو", "الاسم"]),
    animation: { build: "word-by-word" },
  },
  "one word per run, a styled preset with pop and fade": {
    content: runs(["Like", "and", "subscribe"]),
    style: { preset: "clean-white" },
    animation: { preset: "word-reveal", entrance: "pop", exit: "fade" },
  },
  "one word per run, a hero word": {
    content: [{ text: "Like" }, { text: "and", emphasis: true }, { text: "subscribe" }],
    animation: { preset: "word-reveal", emphasis: { kind: "color", color: "#ffd400" } },
  },
  "one word per run, upper case": {
    content: runs(["Like", "and", "subscribe"]),
    style: { case: "upper" },
    animation: { build: "word-by-word" },
  },
  // Not word by word. These must draw exactly as before, one run or many.
  "one run, no animation": { content: runs(["Like and subscribe"]) },
  "text field, no animation": { text: "Like and subscribe" },
  "string content, no animation": { content: "Like and subscribe" },
  "one run, pop-in preset": {
    content: runs(["Like and subscribe"]),
    animation: { preset: "pop-in" },
  },
  "one run, word-highlight preset": {
    content: runs(["Like and subscribe"]),
    animation: { preset: "word-highlight" },
  },
  "one run, karaoke preset": {
    content: runs(["Like and subscribe"]),
    animation: { preset: "karaoke" },
  },
  "one word per run, word-highlight build": {
    content: runs(["Like", "and", "subscribe"]),
    animation: { build: "word-highlight" },
  },
  "one run, typewriter preset": {
    content: runs(["Like and subscribe"]),
    animation: { preset: "typewriter" },
  },
  "one run, append build": {
    content: runs(["Like and subscribe"]),
    animation: { build: "append" },
  },
  "two-word phrase chunks": {
    content: runs(["Like and", "subscribe now"]),
    animation: { preset: "phrase-chunks" },
  },
  "two runs, one in its own colour": {
    content: [{ text: "Like and" }, { text: "subscribe", style: { color: "#ff2020" } }],
  },
  // Runs that carry their own look, under builds that are not word by word (art-daddy/backlog#480).
  "two runs, one in its own colour, append build": {
    content: [{ text: "Like and" }, { text: "subscribe", style: { color: "#ff2020" } }],
    animation: { build: "append" },
  },
  "two runs, one in its own colour, typewriter preset": {
    content: [{ text: "Like and" }, { text: "subscribe", style: { color: "#ff2020" } }],
    animation: { preset: "typewriter" },
  },
  "one word per run, a hero word, karaoke preset": {
    content: [{ text: "Like" }, { text: "and", emphasis: true }, { text: "subscribe" }],
    animation: { preset: "karaoke" },
  },
  "two runs, a hero run, phrase-chunks preset": {
    content: [{ text: "Like and" }, { text: "subscribe now", emphasis: true }],
    animation: { preset: "phrase-chunks", emphasis: { kind: "color", color: "#ffd400" } },
  },
  "one word per run, a hero word, pop-in preset and a fade": {
    content: [{ text: "Like" }, { text: "and", emphasis: true }, { text: "subscribe" }],
    animation: {
      preset: "pop-in",
      exit: "fade",
      emphasis: { kind: "color", color: "#ffd400" },
    },
  },
  "three runs in their own font, size, underline and outline, no animation": {
    content: [
      { text: "Like", style: { font: "Anton", size: 60 } },
      { text: "and", style: { underline: true, outline: { color: "#00ff00", width: 3 } } },
      { text: "subscribe" },
    ],
  },
  // How the runs of a karaoke or reveal caption share its time (art-daddy/backlog#479, round 2 of #480): written by
  // the code at 573ef286, before the runs' shares were rounded once against the caption's whole centiseconds.
  "sixty words one per run, word-reveal preset, 441 frames": {
    content: runs(Array.from({ length: 60 }, (_, i) => `w${i + 1}`)),
    animation: { preset: "word-reveal" },
    timeline_out: 441,
  },
  "sixty words one per run with a hero, word-reveal preset, 441 frames": {
    content: Array.from({ length: 60 }, (_, i) =>
      i === 29 ? { text: `w${i + 1}`, emphasis: true } : { text: `w${i + 1}` },
    ),
    animation: { preset: "word-reveal", emphasis: { kind: "color", color: "#ffd400" } },
    timeline_out: 441,
  },
  "one word per run, times in frames as add_captions writes them": {
    content: [
      { text: "Like", t_in: 0, t_out: 4 / 30 },
      { text: "and", t_in: 5 / 30, t_out: 9 / 30 },
      { text: "subscribe", t_in: 12 / 30, t_out: 20 / 30 },
      { text: "now", t_in: 21 / 30, t_out: 27 / 30 },
    ],
    animation: { preset: "word-reveal" },
  },
  "seven runs, word-highlight preset": {
    content: runs(["one", "two", "three", "four", "five", "six", "seven"]),
    animation: { preset: "word-highlight" },
  },
  "one word per run, explicit times that add up past the caption": {
    content: [
      { text: "Like", t_in: 0, t_out: 1.5 },
      { text: "and", t_in: 0, t_out: 1.2 },
      { text: "subscribe", t_in: 0, t_out: 0.9 },
    ],
    animation: { build: "word-by-word", timing: "explicit" },
  },
  "one run, word-reveal preset, 61 frames from frame 2": {
    content: runs(["Like and subscribe"]),
    animation: { preset: "word-reveal" },
    timeline_in: 2,
    timeline_out: 63,
  },
  "text field, word-by-word build, with a raw ASS override": {
    text: "Like and subscribe",
    raw_ass: "{\\c&H2020FF&}Like and subscribe",
    animation: { build: "word-by-word" },
  },
};

const timeline = (clip: Any): Timeline =>
  ({
    units: "frames",
    canvas: { width: 1280, height: 720, fps: FPS },
    tracks: [
      {
        id: "t",
        kind: "text",
        z: 0,
        clips: [{ id: "cap", kind: "text", timeline_in: 0, timeline_out: OUT, ...clip }],
      },
    ],
  }) as Timeline;

/** What the export and the preview draw for one case, as plain data. */
function drawn(clip: Any) {
  const tl = timeline(clip);
  const seconds = toSecondsView(tl);
  const ass = buildRenderCommand(seconds, "/o.mp4").assFiles.map((f) => `${f.name}\n${f.content}`);
  const text = resolveRenderPlan(seconds).clips[0].text!;
  const preview: Record<string, unknown> = {};
  const out = typeof clip.timeline_out === "number" ? clip.timeline_out : OUT;
  for (let q = 0; q < (out / FPS) * 4; q++) {
    const at = q / 4 + 0.125;
    preview[at.toFixed(3)] = JSON.parse(
      JSON.stringify(buildScene(tl, at, new Map()).textLayers[0] ?? null),
    );
  }
  return {
    ass,
    plan: { text: text.text, karaoke: text.karaoke, karaokeReveal: text.karaokeReveal },
    preview,
  };
}

const FROZEN = freezeData as Record<string, ReturnType<typeof drawn>>;

describe("word-by-word written one word per run, and every other build, draw as they did before #467", () => {
  it("the frozen table holds exactly these cases", () => {
    expect(Object.keys(FROZEN).sort()).toEqual(Object.keys(CASES).sort());
  });

  for (const [name, clip] of Object.entries(CASES))
    it(name, () => {
      expect(drawn(clip)).toEqual(FROZEN[name]);
    });
});
