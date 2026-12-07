// art-daddy/backlog#467: a word-by-word caption written as ONE run ("Like and subscribe" with the word-reveal preset or
// build "word-by-word") was drawn whole for the clip's whole time, in the export and the preview, because the build
// revealed one content run per step. The owner chose (7 Dec 2026): the app splits the run into its words.
//
// Read on what the export draws: its caption file, as libass reads it (each Dialogue's times, and the text it shows,
// where `\alpha&HFF&` hides what follows), and the preview's text layer at the same moments. The pixels are in
// caption.smoke.e2e.ts (the real ffmpeg) and the whole-frame parity case `word-reveal-one-run` (export and preview).
//
// Round 2 (the review of round 1): a run's words take exactly the run's time, however short it is; a caption whose runs
// carry their own look is not split, as the export draws it whole; and the reveal cases of __parityCases.ts, whose
// preview pictures the browser lane holds, are held here on the export's side.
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

describe("a caption whose runs carry their own look is not split (#467, round 2)", () => {
  it("one run in its own colour, or a hero run: the export and the preview both draw the whole line throughout", () => {
    // The review's case: the export draws a caption whose runs carry their own look from its runs, whole, so the
    // preview stepped through words the export never reveals. Before the split both drew the whole line.
    for (const run of [
      { text: "Like and subscribe", style: { color: "#ff0000" } },
      { text: "Like and subscribe", emphasis: true },
    ]) {
      const tl = timeline({
        content: [run],
        animation: { build: "word-by-word", emphasis: { kind: "color", color: "#ffd400" } },
      });
      const steps = exported(tl);
      expect(steps, JSON.stringify(run)).toEqual([{ from: 0, to: 3, text: "Like and subscribe" }]);
      for (const t of [0.5, 1.5, 2.5])
        expect(previewed(tl, t), `${JSON.stringify(run)}: preview at ${t} s`).toBe(
          exportedAt(steps, t),
        );
    }
  });

  it("several runs, one in its own colour: the export draws the whole line, and no run is cut into words", () => {
    const tl = timeline({
      content: [{ text: "Like and" }, { text: "subscribe", style: { color: "#ff0000" } }],
      animation: { build: "word-by-word" },
    });
    expect(exported(tl)).toEqual([{ from: 0, to: 3, text: "Like and subscribe" }]);
    const plan = resolveRenderPlan(toSecondsView(tl)).clips[0].text!;
    expect(plan.karaoke?.map((k) => k.word)).toEqual(["Like and", "subscribe"]);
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
});
