// Freezes what the export and the preview draw for word-by-word captions written ONE WORD PER RUN, and for
// captions that are not word by word, as they were before art-daddy/backlog#467 split a one-run word-by-word
// caption into its words.
//
// The table in __fixtures__/wordRevealFreeze.json was written ONCE by running the OLD code at client `staging`
// a3b4351e over the cases below, and this test asserts the code still draws the same: the export's caption files
// (the .ass libass burns in, byte for byte) and the preview's text layer at every quarter second. It is never
// regenerated to make it pass; a case whose drawing changes on purpose is a decision, made with its own evidence.
//
// What it protects: content already written one word per run (what add_captions writes) reveals exactly as it
// did, and every build that is not word by word (a whole line, word highlight, karaoke, typewriter, append,
// phrase chunks, a styled run) draws exactly as it did. Only a run that holds several words under a word-by-word
// build may change.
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
/** Every clip runs frames 0 to 60 (two seconds), so a quarter-second sample lands inside every step. */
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
  for (let q = 0; q < (OUT / FPS) * 4; q++) {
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
