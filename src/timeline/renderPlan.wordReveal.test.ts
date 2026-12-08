// art-daddy/backlog#467: a word-by-word caption written as ONE run ("Like and subscribe" with the word-reveal preset or
// build "word-by-word") was drawn whole for the clip's whole time, in the export and the preview, because the build
// revealed one content run per step. The owner chose (7 Dec 2026): the app splits the run into its words.
//
// Read on what the export draws: its caption file, as libass reads it (each Dialogue's times, and the text it shows,
// where `\alpha&HFF&` hides what follows), and the preview's text layer at the same moments. The pixels are in
// caption.smoke.e2e.ts (the real ffmpeg) and the whole-frame parity case `word-reveal-one-run` (export and preview).
//
// Round 2 (the review of round 1): a run's words take exactly the run's time, however short it is; a caption whose runs
// carry their own look was not split, as the export drew it whole; and the reveal cases of __parityCases.ts, whose
// preview pictures the browser lane holds, are held here on the export's side.
//
// art-daddy/backlog#480: the owner chose (8 Dec 2026) "A. The export reveals them word by word, keeping each word's
// style". A caption whose runs carry their own look (a style, or a hero) is split as well, and the export draws each
// word in its run's look from its time on: read here with the look each word is drawn in (exportedWords). Its rounds 2
// and 3 (art-daddy/artdaddy#145) make a caption's runs share its time exactly (art-daddy/backlog#479), and place each
// timed word at its own time on the timeline, cut once, which both painters read.
import fc from "fast-check";
import { describe, expect, it } from "vitest";

import { toSecondsView } from "./frames";
import type { Timeline } from "./model";
import { buildRenderCommand } from "./render";
import { resolveRenderPlan } from "./renderPlan";
import { wordSpans } from "./wordJoin";
import { REVEAL_CASES } from "../preview/__parityCases";
import { buildScene } from "../preview/scene";

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- clips carry open style/animation objects
type Any = any;

const timeline = (clip: Any, fps = 30): Timeline =>
  ({
    units: "frames",
    canvas: { width: 1280, height: 720, fps },
    tracks: [
      {
        id: "t",
        kind: "text",
        z: 0,
        clips: [{ id: "cap", kind: "text", timeline_in: 0, timeline_out: 90, ...clip }],
      },
    ],
  }) as Timeline;

const seconds = (stamp: string): number => {
  const [h, m, s] = stamp.split(":");
  return Number(h) * 3600 + Number(m) * 60 + Number(s);
};

/** What one Dialogue draws, read as libass reads it: when, and the text it shows. An override block draws nothing;
 *  `\alpha&HFF&` makes what follows invisible (fill, outline and shadow) until `\r` or another `\alpha`; `\N` breaks
 *  the line; `\{` and `\}` are braces. */
function step(line: string): { from: number; to: number; text: string } {
  const fields = line.slice("Dialogue: ".length).split(",");
  const body = fields.slice(9).join(",");
  let text = "";
  let hidden = false;
  for (let i = 0; i < body.length; i++) {
    const c = body[i];
    if (c === "\\" && (body[i + 1] === "{" || body[i + 1] === "}")) {
      if (!hidden) text += body[i + 1];
      i++;
    } else if (c === "\\" && body[i + 1] === "N") {
      if (!hidden) text += "\n";
      i++;
    } else if (c === "{") {
      const end = body.indexOf("}", i);
      const tags = body.slice(i + 1, end);
      const alpha = [...tags.matchAll(/\\alpha&H([0-9A-Fa-f]{2})&/g)].pop();
      if (/\\r(?![a-z])/.test(tags)) hidden = false;
      if (alpha) hidden = alpha[1].toUpperCase() === "FF";
      i = end;
    } else if (!hidden) text += c;
  }
  return { from: seconds(fields[1]), to: seconds(fields[2]), text: text.trimEnd() };
}

/** Every step the export's caption files draw, in order. */
function exported(tl: Timeline) {
  return buildRenderCommand(toSecondsView(tl), "/o.mp4")
    .assFiles.flatMap((f) => f.content.split("\n"))
    .filter((l) => l.startsWith("Dialogue:"))
    .map(step);
}

/** The words the preview shows at `t` seconds: a reveal shows its sung part, anything else its whole text. */
function previewed(tl: Timeline, t: number): string | null {
  const layer = buildScene(tl, t, new Map()).textLayers[0];
  if (!layer) return null;
  return layer.karaoke && layer.karaoke.secondaryColor === "transparent"
    ? layer.text.slice(0, layer.karaoke.sungChars)
    : layer.text;
}

/** What the export shows at `t`: the step on screen then (a step covers from <= t < to). */
const exportedAt = (steps: ReturnType<typeof exported>, t: number): string | null =>
  steps.find((s) => s.from <= t && t < s.to)?.text ?? null;

const LIKE = [
  { from: 0, to: 1, text: "Like" },
  { from: 1, to: 2, text: "Like and" },
  { from: 2, to: 3, text: "Like and subscribe" },
];

describe("a word-by-word caption written as one run reveals a word per step (#467)", () => {
  it("one run with the word-reveal preset: three steps, a word each, a third of the caption each", () => {
    const tl = timeline({
      content: [{ text: "Like and subscribe" }],
      animation: { preset: "word-reveal" },
    });
    expect(exported(tl)).toEqual(LIKE);
  });

  it("the same with build word-by-word, whatever shape the one run is stored in", () => {
    for (const run of [
      { content: [{ text: "Like and subscribe" }] }, // what add_text_clips stores for a string
      { content: "Like and subscribe" }, // a plain string: one run, as the tool text says
      { text: "Like and subscribe" }, // a title typed in the Inspector, animated afterwards
    ])
      expect(
        exported(timeline({ ...run, animation: { build: "word-by-word" } })),
        JSON.stringify(run),
      ).toEqual(LIKE);
  });

  it("is drawn exactly as the same words written one per run", () => {
    const one = timeline({
      content: [{ text: "Like and subscribe" }],
      animation: { preset: "word-reveal" },
    });
    const three = timeline({
      content: [{ text: "Like" }, { text: "and" }, { text: "subscribe" }],
      animation: { preset: "word-reveal" },
    });
    expect(buildRenderCommand(toSecondsView(one), "/o.mp4").assFiles).toEqual(
      buildRenderCommand(toSecondsView(three), "/o.mp4").assFiles,
    );
  });

  it("the preview shows the word the export shows, at each word's time", () => {
    const tl = timeline({
      content: [{ text: "Like and subscribe" }],
      animation: { preset: "word-reveal" },
    });
    const steps = exported(tl);
    for (const [t, words] of [
      [0.5, "Like"],
      [1.5, "Like and"],
      [2.5, "Like and subscribe"],
    ] as const) {
      expect(exportedAt(steps, t), `export at ${t} s`).toBe(words);
      expect(previewed(tl, t), `preview at ${t} s`).toBe(words);
    }
  });

  it("a run's words share the run's own time, and the runs around it do not move", () => {
    // Explicit times, as add_captions writes them: the middle run holds two words.
    const tl = timeline({
      content: [
        { text: "Like", t_in: 0, t_out: 0.5 },
        { text: "and subscribe", t_in: 0.5, t_out: 1.5 },
        { text: "now", t_in: 1.5, t_out: 3 },
      ],
      animation: { build: "word-by-word", timing: "explicit" },
    });
    expect(exported(tl)).toEqual([
      { from: 0, to: 0.5, text: "Like" },
      { from: 0.5, to: 1, text: "Like and" },
      { from: 1, to: 1.5, text: "Like and subscribe" },
      { from: 1.5, to: 3, text: "Like and subscribe now" },
    ]);
  });

  it("keeps an authored line break", () => {
    const tl = timeline({
      content: [{ text: "Like and\nsubscribe" }],
      animation: { preset: "word-reveal" },
    });
    expect(exported(tl).map((s) => s.text)).toEqual(["Like", "Like and", "Like and\nsubscribe"]);
  });

  it("reveals Japanese a word at a time, where the word-breaker puts the words, adding no space", () => {
    const run = "藤村のりを2023年";
    const tl = timeline({ content: [{ text: run }], animation: { preset: "word-reveal" } });
    const shown = exported(tl).map((s) => s.text);
    const ends = new Set((wordSpans(run) ?? []).map((s) => s.end));
    expect(shown.length).toBeGreaterThan(2);
    expect(shown[shown.length - 1]).toBe(run);
    for (const text of shown) {
      expect(run.startsWith(text), text).toBe(true);
      expect(ends.has(text.length), `"${text}" ends inside a word`).toBe(true);
    }
  });

  it("keeps the space between a Latin word and a Japanese one", () => {
    const tl = timeline({
      content: [{ text: "Hello 世界" }],
      animation: { preset: "word-reveal" },
    });
    expect(exported(tl).map((s) => s.text)).toEqual(["Hello", "Hello 世界"]);
  });

  it("leaves a run with a raw ASS override to the override, as before", () => {
    const tl = timeline({
      text: "Like and subscribe",
      raw_ass: "{\\c&H2020FF&}Like and subscribe",
      animation: { build: "word-by-word" },
    });
    expect(exported(tl)).toEqual([{ from: 0, to: 3, text: "Like and subscribe" }]);
    // An override of nothing but spaces draws nothing of its own, so the export draws the words (render.ts).
    expect(exported(timeline({ ...tl.tracks[0].clips![0], raw_ass: "  " }))).toEqual(LIKE);
  });

  it("cases each word as the caption is cased", () => {
    const tl = timeline({
      content: [{ text: "LIKE And SUBSCRIBE" }],
      style: { case: "lower" },
      animation: { preset: "word-reveal" },
    });
    expect(exported(tl).map((s) => s.text)).toEqual(["like", "like and", "like and subscribe"]);
  });

  it("a run timed by its start alone runs to the next run's start, and its words share that", () => {
    const tl = timeline({
      content: [
        { text: "Like", t_in: 0 },
        { text: "and subscribe", t_in: 1 },
        { text: "now", t_in: 2 },
      ],
      animation: { build: "word-by-word", timing: "explicit" },
    });
    expect(exported(tl)).toEqual([
      { from: 0, to: 1, text: "Like" },
      { from: 1, to: 1.5, text: "Like and" },
      { from: 1.5, to: 2, text: "Like and subscribe" },
      { from: 2, to: 3, text: "Like and subscribe now" },
    ]);
  });

  it("reads a run's own times only under explicit or transcript timing", () => {
    // Even timing (none named): both runs get half the caption, whatever times they carry.
    const tl = timeline({
      content: [{ text: "Like and", t_in: 0.2, t_out: 0.4 }, { text: "subscribe" }],
      animation: { build: "word-by-word" },
    });
    expect(exported(tl)).toEqual([
      { from: 0, to: 0.75, text: "Like" },
      { from: 0.75, to: 1.5, text: "Like and" },
      { from: 1.5, to: 3, text: "Like and subscribe" },
    ]);
  });

  it("a run with no text in it neither stops the caption nor moves the other runs", () => {
    const tl = timeline({
      content: [{ text: "Like and" }, null, { emphasis: false }, { text: "subscribe" }],
      animation: { build: "word-by-word" },
    });
    const steps = exported(tl);
    expect(steps[0]).toEqual({ from: 0, to: 0.38, text: "Like" });
    expect(steps[1].from).toBe(0.38);
    expect(steps[steps.length - 1].from).toBe(2.25); // three runs of 0.75 s before it, as before the split
    expect(steps[steps.length - 1].text.split(/\s+/)).toEqual(["Like", "and", "subscribe"]);
  });

  it("the plan every reader shares holds the words, so a reader of the plan sees what the export draws", () => {
    // The eval check `caption_word_by_word` (art-daddy/artdaddy#133) grades the caption from this plan.
    const text = resolveRenderPlan(
      toSecondsView(
        timeline({
          content: [{ text: "Like and subscribe" }],
          animation: { preset: "word-reveal" },
        }),
      ),
    ).clips[0].text!;
    expect(text.karaoke?.map((k) => k.word)).toEqual(["Like", "and", "subscribe"]);
    expect(text.karaokeReveal).toBe(true);
    expect(text.text).toBe("Like and subscribe");
  });
});

/** The lines a step draws, as libass lays them out: a space that ends or starts a line is not drawn. */
const linesOf = (text: string | null): string[] | null =>
  text === null ? null : text.split("\n").map((line) => line.trim());

describe("a run's words take exactly the run's time (#467, round 2)", () => {
  it("ten words in a run of 0.06 s: every word comes on within it, and the next run still comes on at 0.06 s", () => {
    // The review's first case: each word took a centisecond, the run 0.10 s, and the next run came on at 0.10 s.
    const tl = timeline({
      content: [
        { text: "a b c d e f g h i j", t_in: 0, t_out: 0.06 },
        { text: "next", t_in: 0.06, t_out: 3 },
      ],
      animation: { build: "word-by-word", timing: "explicit" },
    });
    const steps = exported(tl);
    const next = steps.findIndex((s) => s.text.endsWith("next"));
    expect(steps[next].from, "the next run comes on at its own time").toBe(0.06);
    expect(steps[next - 1].text, "the run's last step shows all its words").toBe(
      "a b c d e f g h i j",
    );
    expect(steps[next - 1].from, "and comes on before the run ends").toBeLessThan(0.06);
    expect(steps[0].from).toBe(0);
    steps.slice(1).forEach((s, i) => expect(s.from, `step ${i + 1}`).toBe(steps[i].to));
    expect(steps[steps.length - 1]).toEqual({
      from: 0.06,
      to: 3,
      text: "a b c d e f g h i j next",
    });
  });

  it("sixty words over 441 frames: the last comes on before the caption ends, in the export and the preview", () => {
    // The review's second case: 25 centiseconds a word made 1,476 of 1,470, and the last word was never drawn.
    const words = Array.from({ length: 60 }, (_, i) => `w${i + 1}`);
    const tl = timeline({
      content: [{ text: words.join(" ") }],
      animation: { preset: "word-reveal" },
      timeline_out: 441,
    });
    const steps = exported(tl);
    expect(steps.map((s) => s.text.split(" ").length)).toEqual(words.map((_, i) => i + 1));
    expect(steps[59].from).toBeLessThan(14.7);
    expect(steps[59].to).toBe(14.7);
    expect(previewed(tl, 440 / 30), "the preview's last frame").toBe(words.join(" "));
  });
});

/** How libass draws a word: its face, fill colour, weight and marks, and its horizontal scale. */
interface Look {
  font: string;
  fill: string;
  bold: boolean;
  italic: boolean;
  underline: boolean;
  scale: number;
}

/** An ASS colour, inline (`&HBBGGRR&`) or a style row's (`&HAABBGGRR`), as CSS. */
const css = (ass: string): string => {
  const bgr = ass.replace(/^&H/i, "").replace(/&$/, "").slice(-6).toLowerCase();
  return `#${bgr.slice(4, 6)}${bgr.slice(2, 4)}${bgr.slice(0, 2)}`;
};

/** Every step the export's caption files draw, with each word it shows and the look the word is drawn in, read as
 *  libass reads the file: the Dialogue's style row, changed by the override tags in force where the word is drawn (`\r`
 *  goes back to the style row). `\alpha&HFF&` hides what follows until `\r` or another `\alpha`: a hidden word is not
 *  drawn. A word ends at a space, a line break or an override block. */
function exportedWords(tl: Timeline) {
  const lines = buildRenderCommand(toSecondsView(tl), "/o.mp4").assFiles.flatMap((f) =>
    f.content.split("\n"),
  );
  const styles = new Map<string, Look>();
  for (const row of lines.filter((l) => l.startsWith("Style: "))) {
    const f = row.slice("Style: ".length).split(",");
    styles.set(f[0], {
      font: f[1],
      fill: css(f[3]),
      bold: f[7] !== "0",
      italic: f[8] !== "0",
      underline: f[9] !== "0",
      scale: Number(f[11]),
    });
  }
  return lines
    .filter((l) => l.startsWith("Dialogue: "))
    .map((line) => {
      const fields = line.slice("Dialogue: ".length).split(",");
      const style = styles.get(fields[3])!;
      const body = fields.slice(9).join(",");
      const words: Array<{ text: string } & Look> = [];
      let look: Look = { ...style };
      let hidden = false;
      let word: ({ text: string } & Look) | null = null;
      const end = () => {
        if (word) words.push(word);
        word = null;
      };
      for (let i = 0; i < body.length; i++) {
        let c = body[i];
        if (c === "{") {
          const close = body.indexOf("}", i);
          const tags = body
            .slice(i + 1, close)
            .replace(/\\t\([^)]*\)/g, "")
            .split("\\")
            .slice(1);
          for (const tag of tags) {
            let m: RegExpExecArray | null;
            if (tag === "r") {
              look = { ...style };
              hidden = false;
            } else if ((m = /^alpha&H([0-9A-Fa-f]{2})&$/.exec(tag)))
              hidden = m[1].toUpperCase() === "FF";
            else if ((m = /^1?c(&H[0-9A-Fa-f]+&)$/.exec(tag))) look = { ...look, fill: css(m[1]) };
            else if ((m = /^fn(.+)$/.exec(tag))) look = { ...look, font: m[1] };
            else if ((m = /^b(\d+)$/.exec(tag))) look = { ...look, bold: m[1] !== "0" };
            else if ((m = /^i(\d)$/.exec(tag))) look = { ...look, italic: m[1] !== "0" };
            else if ((m = /^u(\d)$/.exec(tag))) look = { ...look, underline: m[1] !== "0" };
            else if ((m = /^fscx([\d.]+)$/.exec(tag))) look = { ...look, scale: Number(m[1]) };
          }
          end();
          i = close;
          continue;
        }
        if (c === "\\" && (body[i + 1] === "{" || body[i + 1] === "}")) c = body[++i];
        else if (c === "\\" && body[i + 1] === "N") {
          c = "\n";
          i++;
        }
        if (hidden || /\s/.test(c)) {
          end();
          continue;
        }
        word ??= { text: "", ...look };
        word.text += c;
      }
      end();
      return { from: seconds(fields[1]), to: seconds(fields[2]), words };
    });
}

/** A step's words, as a line read aloud. */
const said = (step: { words: { text: string }[] }): string =>
  step.words.map((w) => w.text).join(" ");

/** The same caption with every run's own look taken off: the same words, at the same times. */
const plain = (clip: Any): Any => ({
  ...clip,
  content: clip.content.map((run: Any) => {
    if (!run || typeof run !== "object") return run;
    const { style: _style, emphasis: _emphasis, ...rest } = run;
    return rest;
  }),
});

/** The same caption built whole: every word on screen throughout, as the export drew a styled caption before #480. */
const whole = (clip: Any): Any => ({
  ...clip,
  animation: { ...(clip.animation ?? {}), build: "whole-line" },
});

/** What a word-by-word caption whose runs carry their own look must draw, whatever its runs (art-daddy/backlog#480):
 *  1. it steps exactly as the same words without their looks (a look never moves a word in time);
 *  2. every word a step shows is drawn in the look the whole line draws it in, and no step shows a word the step
 *     before showed in another look;
 *  3. its last step draws exactly what the whole line draws (when no fade or motion makes the steps differ from it);
 *  4. the preview shows the words the export shows, on every frame. One difference is older than this and shared by
 *     every word-by-word caption, styled or not: the export cuts a step's start to the centisecond, from a sum in
 *     seconds that can land a hair under it (2.51 * 100 = 250.99999999999997), and the preview's own sum can land a
 *     hair under a word's start too, so a frame within a centisecond after the export's step starts can show the step
 *     in the export and the step before in the preview ("known difference" below). It is allowed only in exactly that
 *     shape. */
function heldToItsRules(clip: Any, frames = 90) {
  const tl = timeline({ ...clip, timeline_out: frames });
  const steps = exportedWords(tl);
  const unstyled = exported(timeline({ ...plain(clip), timeline_out: frames }));
  expect(
    steps.map((s) => ({ from: s.from, to: s.to, text: said(s) })),
    "1. it steps as the same words without their looks",
  ).toEqual(unstyled.map((s) => ({ from: s.from, to: s.to, text: s.text.split(/\s+/).join(" ") })));
  for (const s of steps)
    expect(s.to, `1. the step from ${s.from} s is on screen`).toBeGreaterThan(s.from);
  const [line] = exportedWords(timeline({ ...whole(clip), timeline_out: frames }));
  for (const s of steps)
    s.words.forEach((w, i) =>
      expect(w, `2. "${w.text}", word ${i} of the step from ${s.from} s`).toEqual(line.words[i]),
    );
  const fades = clip.animation?.entrance || clip.animation?.exit;
  if (!fades) {
    const dialogue = (t: Timeline) =>
      buildRenderCommand(toSecondsView(t), "/o.mp4")
        .assFiles.flatMap((f) => f.content.split("\n"))
        .filter((l) => l.startsWith("Dialogue: "));
    const last = dialogue(tl).pop()!.split(",").slice(9).join(",");
    const all = dialogue(timeline({ ...whole(clip), timeline_out: frames }))[0];
    expect(last, "3. the last step is the whole line").toBe(all.split(",").slice(9).join(","));
  }
  for (let f = 0; f < frames; f++) {
    const at = steps.findIndex((s) => s.from <= f / 30 && f / 30 < s.to);
    const inExport = at < 0 ? "" : said(steps[at]);
    const inPreview = (previewed(tl, f / 30) ?? "").split(/\s+/).filter(Boolean).join(" ");
    if (inPreview === inExport) continue;
    const cut = at >= 0 && f / 30 - steps[at].from <= 0.01 + 1e-9;
    expect(
      cut && inPreview === (at > 0 ? said(steps[at - 1]) : ""),
      `4. the preview at frame ${f}: "${inPreview}", the export: "${inExport}"`,
    ).toBe(true);
  }
  return steps;
}

describe("a caption whose runs carry their own look reveals word by word, each word in its run's look (#480)", () => {
  // The owner's choice of 8 Dec 2026 (art-daddy/backlog#480): "A. The export reveals them word by word, keeping each
  // word's style". Before it, the export drew such a caption whole from its runs (round 2 of #467 kept the preview whole
  // too for one run; several runs revealed run by run in the preview only).

  it("one run in its own colour: a word per step, each word in the run's colour from its time on", () => {
    const clip = {
      content: [{ text: "Like and subscribe", style: { color: "#ff2020" } }],
      animation: { preset: "word-reveal" },
    };
    const steps = heldToItsRules(clip);
    expect(steps.map((s) => [s.from, s.to, said(s)])).toEqual([
      [0, 1, "Like"],
      [1, 2, "Like and"],
      [2, 3, "Like and subscribe"],
    ]);
    for (const s of steps)
      for (const w of s.words) expect(w.fill, `"${w.text}" from ${s.from} s`).toBe("#ff2020");
  });

  it("a hero word comes on at its own time, in the emphasis colour, and not before", () => {
    // What add_captions writes with `hero`: a run per word, one of them the hero.
    const clip = {
      content: [{ text: "Like" }, { text: "and", emphasis: true }, { text: "subscribe" }],
      animation: { preset: "word-reveal", emphasis: { kind: "color", color: "#ffd400" } },
    };
    const steps = heldToItsRules(clip);
    expect(steps.map(said)).toEqual(["Like", "Like and", "Like and subscribe"]);
    expect(steps[0].words.map((w) => w.text)).not.toContain("and");
    for (const s of steps)
      for (const w of s.words)
        expect(w.fill, `"${w.text}" from ${s.from} s`).toBe(
          w.text === "and" ? "#ffd400" : "#ffffff",
        );
  });

  it("two runs in their own looks: each run's words come on one at a time, in that run's look", () => {
    const clip = {
      content: [
        { text: "Like and", style: { color: "#ff2020" } },
        { text: "subscribe now", style: { color: "#20ff20", bold: true } },
      ],
      animation: { build: "word-by-word" },
    };
    const steps = heldToItsRules(clip);
    expect(steps.map(said)).toEqual([
      "Like",
      "Like and",
      "Like and subscribe",
      "Like and subscribe now",
    ]);
    for (const s of steps)
      for (const w of s.words) {
        const second = w.text === "subscribe" || w.text === "now";
        expect([w.fill, w.bold], `"${w.text}" from ${s.from} s`).toEqual(
          second ? ["#20ff20", true] : ["#ff2020", false],
        );
      }
  });

  it("a run's look takes from the caption what it does not set itself", () => {
    const clip = {
      content: [{ text: "Like" }, { text: "and subscribe", style: { italic: true } }],
      style: { font: "Anton", color: "#ffff00" },
      animation: { preset: "word-reveal" },
    };
    const steps = heldToItsRules(clip);
    expect(steps.map(said)).toEqual(["Like", "Like and", "Like and subscribe"]);
    for (const s of steps)
      for (const w of s.words)
        expect([w.font, w.fill, w.italic], `"${w.text}" from ${s.from} s`).toEqual([
          "Anton",
          "#ffff00",
          w.text !== "Like",
        ]);
  });

  it("a run in its own colour next to a plain run: the plain words keep the caption's look", () => {
    const clip = {
      content: [{ text: "Like and" }, { text: "subscribe", style: { color: "#ff0000" } }],
      animation: { build: "word-by-word" },
    };
    const steps = heldToItsRules(clip);
    expect(steps.map((s) => [s.from, s.to, said(s)])).toEqual([
      [0, 0.75, "Like"],
      [0.75, 1.5, "Like and"],
      [1.5, 3, "Like and subscribe"],
    ]);
    for (const s of steps)
      for (const w of s.words)
        expect(w.fill, `"${w.text}" from ${s.from} s`).toBe(
          w.text === "subscribe" ? "#ff0000" : "#ffffff",
        );
    const plan = resolveRenderPlan(toSecondsView(timeline(clip))).clips[0].text!;
    expect(plan.karaoke?.map((k) => k.word)).toEqual(["Like", "and", "subscribe"]);
  });

  it("a styled run with its own times: its words share them, as a plain run's do", () => {
    // add_captions' runs carry their spoken times; a run of two words takes the run's own time.
    const clip = {
      content: [
        { text: "Like", t_in: 0, t_out: 0.5, style: { underline: true } },
        { text: "and subscribe", t_in: 0.5, t_out: 1.5, emphasis: true },
        { text: "now", t_in: 1.5, t_out: 3 },
      ],
      animation: {
        build: "word-by-word",
        timing: "explicit",
        emphasis: { kind: "color", color: "#ffd400" },
      },
    };
    const steps = heldToItsRules(clip);
    expect(steps.map((s) => [s.from, s.to, said(s)])).toEqual([
      [0, 0.5, "Like"],
      [0.5, 1, "Like and"],
      [1, 1.5, "Like and subscribe"],
      [1.5, 3, "Like and subscribe now"],
    ]);
    expect(steps[3].words.map((w) => [w.text, w.fill, w.underline])).toEqual([
      ["Like", "#ffffff", true],
      ["and", "#ffd400", false],
      ["subscribe", "#ffd400", false],
      ["now", "#ffffff", false],
    ]);
  });

  it("a hero between runs spaced as the assistant writes them ('Only ', '$9', ' today '): ends on the whole line", () => {
    // A single-word run keeps its own spaces, so the line keeps them too, and the last step still trims the line's
    // end as the whole line does.
    const clip = {
      content: [{ text: "Only " }, { text: "$9", emphasis: true }, { text: " today " }],
      animation: { preset: "word-reveal", emphasis: { kind: "color", color: "#ffd400" } },
    };
    const steps = heldToItsRules(clip);
    expect(steps.map(said)).toEqual(["Only", "Only $9", "Only $9 today"]);
    expect(steps[2].words.map((w) => w.fill)).toEqual(["#ffffff", "#ffd400", "#ffffff"]);
  });

  it("ten words of a styled run in 0.06 s: every step written is on screen, and the next run keeps its time", () => {
    // More words than centiseconds: a word left with no centisecond comes on with the next one, as in a plain run.
    const clip = {
      content: [
        { text: "a b c d e f g h i j", t_in: 0, t_out: 0.06, style: { color: "#ff2020" } },
        { text: "next", t_in: 0.06, t_out: 3 },
      ],
      animation: { build: "word-by-word", timing: "explicit" },
    };
    const steps = heldToItsRules(clip);
    expect(steps[steps.length - 1].from).toBe(0.06);
    expect(said(steps[steps.length - 1])).toBe("a b c d e f g h i j next");
  });

  it("the entrance and the fade belong to the caption, not to each step", () => {
    const clip = {
      content: [{ text: "Like" }, { text: "and subscribe", style: { color: "#ff2020" } }],
      animation: { preset: "word-reveal", entrance: "slide-up", exit: "fade" },
    };
    heldToItsRules(clip);
    const lines = buildRenderCommand(toSecondsView(timeline(clip)), "/o.mp4")
      .assFiles.flatMap((f) => f.content.split("\n"))
      .filter((l) => l.startsWith("Dialogue: "));
    expect(lines).toHaveLength(3);
    expect(
      lines.filter((l) => l.includes("\\move")),
      "slides in once",
    ).toHaveLength(1);
    expect(
      lines.filter((l) => l.includes("\\fad")),
      "fades out once",
    ).toHaveLength(1);
    expect(lines[2]).toContain("\\fad(0,300)");
  });

  it("the plan every reader shares holds the words, each naming the run whose look it keeps", () => {
    const text = resolveRenderPlan(
      toSecondsView(
        timeline({
          content: [{ text: "Like and", style: { color: "#ff2020" } }, { text: "subscribe" }],
          animation: { preset: "word-reveal" },
        }),
      ),
    ).clips[0].text!;
    expect(text.karaoke).toEqual([
      { word: "Like", durCs: 75, run: 0 },
      { word: "and", durCs: 75, run: 0 },
      { word: "subscribe", durCs: 150, run: 1 },
    ]);
    expect(text.runs?.map((r) => [r.text, r.color])).toEqual([
      ["Like and", "#ff2020"],
      ["subscribe", "white"],
    ]);
  });
});

describe("the reveal cases the browser lane holds the preview to: the export draws each still (#467)", () => {
  // Each case's still caption is what the reveal's step should draw at that frame. The browser lane holds the preview's
  // picture of the reveal to its picture of the still (e2e/ui/parity.spec.ts); this holds the export's step to the
  // export's own drawing of the still, line by line.
  for (const c of REVEAL_CASES)
    it(`${c.name}: ${c.what}`, () => {
      const steps = exported(c.timeline(c.reveal));
      const fps = c.timeline(c.reveal).canvas.fps!;
      for (const [frame, fields] of c.stills) {
        const still = exported(c.timeline(fields));
        expect(still, `${c.name}: the still caption is one line set`).toHaveLength(1);
        expect(linesOf(exportedAt(steps, frame / fps)), `${c.name}@${frame}`).toEqual(
          linesOf(still[0].text),
        );
      }
    });
});

describe("the runs share the caption's time exactly, so its last word always has a step (#479, round 2 of #480)", () => {
  // The review of round 1 (gpt-6.1-sol, 8 Dec 2026): each run's share of the caption was rounded to a centisecond on its
  // own, and the shares could add up past the caption: sixty one-word runs over 441 frames took 1,500 of its 1,470
  // centiseconds, the steps past its end were cut, and the last word was never drawn. A caption whose runs carry their
  // own look lost it from round 1 of #480 on (before, the export drew it whole); a plain one lost it before #467
  // (art-daddy/backlog#479).

  /** The words of every step the export draws, its times, and the caption's own times as the file writes them. */
  function heldInside(tl: Timeline) {
    const clip = tl.tracks[0].clips![0] as Any;
    const fps = tl.canvas.fps!;
    const cut = (sec: number) => Math.floor(sec * 100) / 100; // assTime: a time is cut to the centisecond
    const from = cut(clip.timeline_in / fps);
    const to = cut(clip.timeline_out / fps);
    const steps = exportedWords(tl);
    expect(steps.length, "it draws something").toBeGreaterThan(0);
    steps.forEach((s, i) => {
      expect(s.from, `step ${i} starts inside the caption`).toBeGreaterThanOrEqual(from);
      expect(s.to, `step ${i} ends inside the caption`).toBeLessThanOrEqual(to);
      expect(s.to, `step ${i} is on screen for some time`).toBeGreaterThan(s.from);
      if (i) expect(s.from, `step ${i} follows the one before`).toBe(steps[i - 1].to);
    });
    const last = steps[steps.length - 1];
    expect(last.to, "the last step lasts to the caption's end").toBe(to);
    return { steps, last };
  }

  const sixty = Array.from({ length: 60 }, (_, i) => `w${i + 1}`);

  it("the review's case: sixty one-word runs with a hero over 441 frames show every word, the hero in its colour", () => {
    const tl = timeline({
      content: sixty.map((w, i) => (i === 29 ? { text: w, emphasis: true } : { text: w })),
      animation: { preset: "word-reveal", emphasis: { kind: "color", color: "#ffd400" } },
      timeline_out: 441,
    });
    const { steps, last } = heldInside(tl);
    expect(steps).toHaveLength(60);
    expect(said(last), "the last step is the whole line").toBe(sixty.join(" "));
    expect(last.words[29].fill).toBe("#ffd400");
    expect(previewed(tl, 440 / 30), "the preview's last frame").toBe(sixty.join(" "));
  });

  it("art-daddy/backlog#479: sixty words written one per item over 441 frames show every word", () => {
    const tl = timeline({
      content: sixty.map((text) => ({ text })),
      animation: { preset: "word-reveal" },
      timeline_out: 441,
    });
    const { steps, last } = heldInside(tl);
    expect(steps).toHaveLength(60);
    expect(said(last)).toBe(sixty.join(" "));
    expect(previewed(tl, 440 / 30), "the preview's last frame").toBe(sixty.join(" "));
  });

  it("explicit times that add up past the caption: the last word still has a step before the caption ends", () => {
    // Read as durations that add up (art-daddy/backlog#468 holds what the times mean): 1.5 + 1.2 + 0.9 s in a 2 s
    // caption. The third word came on at 2.7 s, after the caption, and was never drawn.
    const tl = timeline({
      content: [
        { text: "Like", t_in: 0, t_out: 1.5 },
        { text: "and", t_in: 0, t_out: 1.2 },
        { text: "subscribe", t_in: 0, t_out: 0.9 },
      ],
      animation: { build: "word-by-word", timing: "explicit" },
      timeline_out: 60,
    });
    const { steps, last } = heldInside(tl);
    expect(steps[0]).toMatchObject({ from: 0, to: 1.5 });
    expect(said(last)).toBe("Like and subscribe");
  });

  it("a word-highlight sweep ends by the caption's end: seven runs over 2 s", () => {
    // The sweep's steps add up to the caption (`\k` in centiseconds): seven shares of 29 made 203 of 200.
    const tl = timeline({
      content: ["one", "two", "three", "four", "five", "six", "seven"].map((text) => ({ text })),
      animation: { preset: "word-highlight" },
      timeline_out: 60,
    });
    const [line] = buildRenderCommand(toSecondsView(tl), "/o.mp4")
      .assFiles.flatMap((f) => f.content.split("\n"))
      .filter((l) => l.startsWith("Dialogue: "));
    const k = [...line.matchAll(/\\k(\d+)/g)].map((m) => Number(m[1]));
    expect(k).toHaveLength(7);
    expect(k.reduce((a, b) => a + b, 0)).toBe(200);
  });

  it("a word due at 2.51 s is written at 2.51 s and comes on at frame 76 in both painters", () => {
    // 2.51 * 100 is 250.99999999999997. Round 1 wrote the step at 2.50 s, frame 75, while the preview waited for 2.51 s;
    // round 2 had both painters read 2.50 s, a frame early. A word's time is now cut with its float's error forgiven
    // (stepCentiseconds), so it is written as it was given, and both show it from frame 76, the first at or after it.
    const tl = timeline({
      content: [
        { text: "Like", t_in: 0, t_out: 2.51 },
        { text: "subscribe", t_in: 2.51, t_out: 3 },
      ],
      animation: { build: "word-by-word", timing: "explicit" },
    });
    const steps = exported(tl);
    expect(steps[1].from).toBe(2.51);
    for (const f of [74, 75, 76])
      expect(exportedAt(steps, f / 30), `frame ${f}`).toBe(previewed(tl, f / 30));
    expect(exportedAt(steps, 75 / 30)).toBe("Like");
    expect(exportedAt(steps, 76 / 30)).toBe("Like subscribe");
  });

  it("a word due on a frame comes on on that frame in both painters: 2.3 s, frame 69", () => {
    // The step is written at 2.30 s, the word's own time (2.3 * 100 is 229.99999999999997, its float's error forgiven),
    // and the preview compares frame 69's time, 2.3 s, with that one start. It compared 69 / 30 * 100 with 230 before
    // round 3, and showed the word a frame after the export.
    const tl = timeline({
      content: [
        { text: "Like", t_in: 0, t_out: 2.3 },
        { text: "subscribe", t_in: 2.3, t_out: 3 },
      ],
      animation: { build: "word-by-word", timing: "explicit" },
    });
    const steps = exported(tl);
    expect(steps[1].from).toBe(2.3);
    expect(exportedAt(steps, 68 / 30)).toBe("Like");
    for (const f of [68, 69, 70])
      expect(exportedAt(steps, f / 30), `frame ${f}`).toBe(previewed(tl, f / 30));
    expect(exportedAt(steps, 69 / 30)).toBe("Like subscribe");
  });

  it("property: word times on frames, as add_captions writes them, in a caption that starts on any frame: each word comes on on its own frame, in both painters", () => {
    // A word's time on the timeline (the caption's start plus the spans before it) is cut once to the centisecond, as
    // the export cuts every time, so a word due on a frame comes on on that frame: its step is at or before the frame's
    // time and after the frame before. Round 2 cut the caption's start and the offset apart, and the two cuts added up
    // (a frame early at 60 fps, round 3 of art-daddy/artdaddy#145); rounded to the nearest centisecond, a third of them
    // came on a frame late at 30 fps. The preview reads the same start.
    fc.assert(
      fc.property(
        fc.constantFrom(24, 25, 30, 60),
        fc.integer({ min: 0, max: 400 }),
        fc.array(fc.integer({ min: 1, max: 20 }), { minLength: 2, maxLength: 30 }),
        fc.constantFrom("transcript", "explicit"),
        (fps, start, spans, timing) => {
          let at = 0;
          const content = spans.map((f, i) => {
            const run = { text: `w${i + 1}`, t_in: at / fps, t_out: (at + f) / fps };
            at += f;
            return run;
          });
          const tl = timeline(
            {
              content,
              animation: { build: "word-by-word", timing },
              timeline_in: start,
              timeline_out: start + at,
            },
            fps,
          );
          const steps = exported(tl);
          const shown = (text: string | null) => (text ?? "").split(" ").filter(Boolean).length;
          let due = start;
          spans.forEach((f, k) => {
            if (k > 0) {
              const before = (due - 1) / fps;
              const on = due / fps;
              expect(
                shown(exportedAt(steps, before)),
                `export, w${k + 1} before frame ${due}`,
              ).toBe(k);
              expect(shown(exportedAt(steps, on)), `export, w${k + 1} on frame ${due}`).toBe(k + 1);
              expect(shown(previewed(tl, before)), `preview, w${k + 1} before frame ${due}`).toBe(
                k,
              );
              expect(shown(previewed(tl, on)), `preview, w${k + 1} on frame ${due}`).toBe(k + 1);
            }
            due += f;
          });
        },
      ),
      { numRuns: 300 },
    );
  });

  it("property: any number of runs over any length: inside the caption, every step on screen, the last the whole line", () => {
    // One to eighty runs of one to three words, plain or in looks of their own, under word by word, append or
    // typewriter, timed evenly or by spans that may add up past the caption, over one frame to twenty seconds from any
    // frame.
    const run = fc.record({
      words: fc.array(fc.stringMatching(/^[a-z]{1,4}$/), { minLength: 1, maxLength: 3 }),
      styled: fc.boolean(),
      len: fc.double({ min: 0, max: 1.5, noNaN: true }),
    });
    fc.assert(
      fc.property(
        fc.array(run, { minLength: 1, maxLength: 80 }),
        fc.boolean(),
        fc.boolean(),
        fc.constantFrom<Any>(
          { preset: "word-reveal" },
          { build: "append" },
          { build: "typewriter" },
        ),
        fc.integer({ min: 0, max: 120 }),
        fc.integer({ min: 1, max: 600 }),
        (runs, styled, timed, animation, start, frames) => {
          let at = 0;
          const content = runs.map((r) => {
            const span = timed ? { t_in: at, t_out: at + r.len } : {};
            at += r.len;
            return {
              text: r.words.join(" "),
              ...(styled && r.styled ? { style: { color: "#ff2020" } } : {}),
              ...span,
            };
          });
          const tl = timeline({
            content,
            animation: { ...animation, ...(timed ? { timing: "explicit" } : {}) },
            timeline_in: start,
            timeline_out: start + frames,
          });
          const { last } = heldInside(tl);
          expect(said(last), "the last step is the whole line").toBe(
            runs.flatMap((r) => r.words).join(" "),
          );
        },
      ),
      { numRuns: 300 },
    );
  });
});

describe("a word comes on at its own time on the timeline, cut once, in a caption that starts on any frame (round 3 of #145)", () => {
  // The narrow confirm of round 2 (gpt-6.1-sol, 8 Dec 2026): the export cut the caption's start to the centisecond and
  // each explicitly timed word's offset apart, and the two cuts added up. QA of #145 (qa-b480) traced the same root in a
  // float a hair under a whole centisecond (0.57 * 100 is 56.99999999999999, cut to 56). A word's step is now its own
  // time on the timeline, the caption's start plus its offset, cut once with the float's error forgiven
  // (stepCentiseconds), and the preview shows the word from the first frame at or after that one start.

  it("the review's repro: 60 fps, a caption over frames 69 to 129, three words of 20 frames: the third on frame 109 in both painters", () => {
    // Round 2 wrote "three" at 1.14 s (69 / 60 * 100 is 114.99999999999999, cut) plus 0.66 s (40 / 60 s, cut): 1.80 s,
    // frame 108. Its own time is 109 / 60 s, 1.8167 s: written 1.81 s, as staging did.
    const tl = timeline(
      {
        content: [
          { text: "one", t_in: 0, t_out: 20 / 60 },
          { text: "two", t_in: 20 / 60, t_out: 40 / 60 },
          { text: "three", t_in: 40 / 60, t_out: 1 },
        ],
        animation: { build: "word-by-word", timing: "explicit" },
        timeline_in: 69,
        timeline_out: 129,
      },
      60,
    );
    const steps = exported(tl);
    expect(steps.map((s) => s.from)).toEqual([1.14, 1.48, 1.81]);
    const want: [number, string][] = [
      [69, "one"],
      [88, "one"],
      [89, "one two"],
      [108, "one two"],
      [109, "one two three"],
    ];
    for (const [f, words] of want) {
      expect(exportedAt(steps, f / 60), `export, frame ${f}`).toBe(words);
      expect(previewed(tl, f / 60), `preview, frame ${f}`).toBe(words);
    }
  });

  it("two-decimal times: a word given one centisecond keeps its own step (QA of #145: 0.56, 0.57, 0.58 s)", () => {
    // 0.56 + (0.57 - 0.56) is 0.57, and 0.57 * 100 is 56.99999999999999: cut plainly, "two" lost its step and "three"
    // came on with it at 0.56 s (the property "a run's words take exactly its time" failed on 11 seeds in 100).
    const tl = timeline({
      content: [
        { text: "one", t_in: 0, t_out: 0.56 },
        { text: "two", t_in: 0.56, t_out: 0.57 },
        { text: "three", t_in: 0.57, t_out: 0.58 },
      ],
      animation: { build: "word-by-word", timing: "explicit" },
    });
    expect(exported(tl).map((s) => [s.from, s.text])).toEqual([
      [0, "one"],
      [0.56, "one two"],
      [0.57, "one two three"],
    ]);
  });

  it("a caption that starts between two centiseconds: every frame shows the same words in both painters", () => {
    // From frame 50 (1.6667 s, written 1.66 s), three words a run each over 60 frames: "and" is written at 1.66 s plus
    // 0.67 s, 2.33 s, so frame 70 (2.3333 s) shows it in the export. The preview counted from the caption's exact start
    // and waited for 2.3367 s, frame 71; it now counts from the start as the export writes it.
    const tl = timeline({
      content: [{ text: "Like" }, { text: "and" }, { text: "subscribe" }],
      animation: { preset: "word-reveal" },
      timeline_in: 50,
      timeline_out: 110,
    });
    const steps = exported(tl);
    for (let f = 50; f < 110; f++)
      expect(exportedAt(steps, f / 30), `frame ${f}`).toBe(previewed(tl, f / 30));
    expect(exportedAt(steps, 70 / 30)).toBe("Like and");
  });

  it("evenly timed, a word due on a whole centisecond that is a frame's time: both painters show it on that frame", () => {
    // Two runs over 138 frames: "subscribe" is due at 230 centiseconds, 2.30 s, frame 69. The preview compared
    // 69 / 30 * 100, 229.99999999999997, with 230 and showed it a frame after the export; it now compares frame 69's
    // time, 2.3 s, with 2.30 s.
    const tl = timeline({
      content: [{ text: "Like" }, { text: "subscribe" }],
      animation: { preset: "word-reveal" },
      timeline_out: 138,
    });
    const steps = exported(tl);
    for (let f = 0; f < 138; f++)
      expect(exportedAt(steps, f / 30), `frame ${f}`).toBe(previewed(tl, f / 30));
    expect(exportedAt(steps, 69 / 30)).toBe("Like subscribe");
  });
});

describe("property: splitting a run into its words", () => {
  const word = fc.stringMatching(/^[A-Za-z]{1,8}$/);
  const fps = fc.constantFrom(24, 25, 30, 60);
  const build = fc.constantFrom<Any>({ preset: "word-reveal" }, { build: "word-by-word" });
  const gcd = (a: number, b: number): number => (b ? gcd(b, a % b) : a);

  it("where the centiseconds divide evenly among its words, one run draws exactly as the words written one per run", () => {
    // Runs written one word per run each take their share of the caption rounded to a centisecond, while a run's words
    // share the run's centiseconds exactly (the property below): where every share is a whole number of centiseconds
    // the two are the same picture. `rate / gcd(rate, 100)` frames make a whole number of centiseconds.
    fc.assert(
      fc.property(
        fc.array(word, { minLength: 2, maxLength: 7 }),
        fc.integer({ min: 1, max: 8 }),
        fps,
        build,
        fc.array(fc.double({ min: 0, max: 1, noNaN: true }), { minLength: 3, maxLength: 3 }),
        (words, per, rate, animation, at) => {
          const frames = (rate / gcd(rate, 100)) * words.length * per;
          const clip = (content: Any) => ({ content, animation, timeline_out: frames });
          const one = timeline(clip([{ text: words.join(" ") }]), rate);
          const many = timeline(clip(words.map((text) => ({ text }))), rate);
          expect(exported(one)).toEqual(exported(many));
          for (const f of at) {
            const t = (f * frames) / rate;
            expect(previewed(one, t)).toBe(previewed(many, t));
          }
        },
      ),
      { numRuns: 200 },
    );
  });

  it("each step shows one more word, ends with the whole caption, and a run's words never move another run", () => {
    // Runs of one to four words, timed evenly or by their own times. Writing each run as its first word alone is the
    // one-word-per-run caption the freeze test pins: every later run must start exactly where it starts there.
    const run = fc.array(word, { minLength: 1, maxLength: 4 });
    fc.assert(
      fc.property(
        fc.array(run, { minLength: 1, maxLength: 5 }),
        fc.boolean(),
        fc.integer({ min: 60, max: 240 }),
        (runs, timed, frames) => {
          const span = frames / 30 / runs.length;
          const content = (text: (r: string[]) => string) =>
            runs.map((r, i) => ({
              text: text(r),
              ...(timed ? { t_in: i * span, t_out: (i + 1) * span } : {}),
            }));
          const clip = (c: Any) =>
            timeline({
              content: c,
              animation: { build: "word-by-word", ...(timed ? { timing: "explicit" } : {}) },
              timeline_out: frames,
            });
          const steps = exported(clip(content((r) => r.join(" "))));
          const counts = steps.map((s) => s.text.split(/\s+/).filter(Boolean).length);
          counts.forEach((n, i) => expect(n).toBe(i + 1));
          expect(steps[steps.length - 1].text).toBe(runs.flat().join(" "));
          // Where each run's first word comes on, against the caption with every run cut to its first word.
          const firsts = exported(clip(content((r) => r[0])));
          let seen = 0;
          runs.forEach((r, i) => {
            expect(steps[seen].from, `run ${i}`).toBe(firsts[i].from);
            seen += r.length;
          });
        },
      ),
      { numRuns: 200 },
    );
  });

  it("a run's words take exactly its time, however short: each is drawn before its run ends, and no other run moves", () => {
    // Round 1 gave each word of a run its rounded share, at least a centisecond, and the last the rest, at least one:
    // ten words in 0.06 s took 0.10 s and pushed the next run later, and the last of sixty words over 14.7 s was
    // never drawn. Here runs last from one centisecond and hold up to forty words, so a word may get no centisecond of
    // its own: it then comes on with the next word, and a step can show several words more than the one before.
    const run = fc.record({
      words: fc.array(fc.stringMatching(/^[a-z]{1,3}$/), { minLength: 1, maxLength: 40 }),
      cs: fc.integer({ min: 1, max: 150 }),
    });
    fc.assert(
      fc.property(fc.array(run, { minLength: 1, maxLength: 4 }), (runs) => {
        const starts = runs.map((_, i) => runs.slice(0, i).reduce((s, r) => s + r.cs, 0));
        const total = starts[runs.length - 1] + runs[runs.length - 1].cs;
        const content = (text: (r: { words: string[] }) => string) =>
          runs.map((r, i) => ({
            text: text(r),
            t_in: starts[i] / 100,
            t_out: (starts[i] + r.cs) / 100,
          }));
        const clip = (c: Any) =>
          timeline({
            content: c,
            animation: { build: "word-by-word", timing: "explicit" },
            timeline_out: Math.ceil((total / 100) * 30) + 3,
          });
        const steps = exported(clip(content((r) => r.words.join(" "))));
        const counts = steps.map((s) => s.text.split(/\s+/).filter(Boolean).length);
        counts.slice(1).forEach((n, i) => expect(n, `step ${i + 1}`).toBeGreaterThan(counts[i]));
        expect(steps[steps.length - 1].text).toBe(runs.flatMap((r) => r.words).join(" "));
        // The caption with each run cut to its first word comes on run by run where the runs start.
        const firsts = exported(clip(content((r) => r.words[0])));
        const showing = (n: number) => steps[counts.findIndex((c) => c >= n)];
        let before = 0;
        runs.forEach((r, i) => {
          expect(showing(before + 1).from, `run ${i} comes on where it starts`).toBe(
            firsts[i].from,
          );
          expect(
            showing(before + r.words.length).from,
            `run ${i}'s last word comes on before the run ends`,
          ).toBeLessThan((starts[i] + r.cs) / 100);
          before += r.words.length;
        });
      }),
      { numRuns: 300 },
    );
  });

  it("runs in looks of their own: every caption keeps the rules of a styled reveal (#480)", () => {
    // Runs of one to four words, each in a look of its own or none (a colour, bold, italic and a colour, an underline,
    // a hero), timed evenly or by their own times, with a plain run beside a styled one as often as not: each caption
    // steps as its words without their looks, draws every word it shows in its whole-line look, ends on the whole line
    // and shows the preview's words on every frame (heldToItsRules).
    const look = fc.constantFrom<Any>(
      {},
      { style: { color: "#ff2020" } },
      { style: { bold: true } },
      { style: { italic: true, color: "#20ff20" } },
      { style: { underline: true } },
      { emphasis: true },
    );
    const run = fc.record({ words: fc.array(word, { minLength: 1, maxLength: 4 }), look });
    fc.assert(
      fc.property(
        fc.array(run, { minLength: 1, maxLength: 4 }),
        fc.boolean(),
        fc.integer({ min: 60, max: 150 }),
        (runs, timed, frames) => {
          fc.pre(runs.some((r) => Object.keys(r.look).length > 0));
          const span = frames / 30 / runs.length;
          heldToItsRules(
            {
              content: runs.map((r, i) => ({
                text: r.words.join(" "),
                ...r.look,
                ...(timed ? { t_in: i * span, t_out: (i + 1) * span } : {}),
              })),
              animation: {
                build: "word-by-word",
                emphasis: { kind: "color", color: "#ffd400" },
                ...(timed ? { timing: "explicit" } : {}),
              },
            },
            frames,
          );
        },
      ),
      { numRuns: 100 },
    );
  });
});
