// Where the Quality | Fast choice starts (the owner's rule of 23 Dec 2026, art-daddy/backlog#609): the Export window and a plain `export` call read this one rule, so its table is walked here with
// its borders (a minute: 59, 60, 61 s; five minutes: 299, 300 s), the size border (1080p against 1440p, either way up, and the wide and tall shapes) and no estimate at all, then held by properties
// over any size and any pair of times.
import fc from "fast-check";
import { describe, expect, it } from "vitest";

import type { ChoiceEstimates } from "./exportEstimates";
import type { DialogEstimate } from "./exportOptions";
import type { ProjectFacts } from "./exportRoute";
import {
  ASK_FROM_S,
  ASKED_FOR_MS,
  AskedOnce,
  CHOOSE_NOTE,
  choiceTimesLine,
  chooseReply,
  exportStart,
  isBigPicture,
  isPlainCall,
  plainCallDecision,
  QUICK_ENOUGH_S,
  startFor,
  timesBasis,
  type ExportStart,
} from "./exportStart";

const QUALITY: ExportStart = { start: "quality", showTimes: false, ask: false };
const QUALITY_TIMES: ExportStart = { start: "quality", showTimes: true, ask: false };
const FAST: ExportStart = { start: "fast", showTimes: false, ask: false };
const FAST_TIMES: ExportStart = { start: "fast", showTimes: true, ask: false };
/** Nothing picked: both times, the person picks; a plain call asks. */
const PICK: ExportStart = { start: null, showTimes: true, ask: true };
const FAST_ASK: ExportStart = { start: "fast", showTimes: true, ask: true };

/** Projects either side of the size border: "bigger than 1080p" is the shorter side over 1080, whichever way up. */
const SIZES = [
  { name: "1080p", width: 1920, height: 1080, big: false },
  { name: "1440p", width: 2560, height: 1440, big: true },
  { name: "4K", width: 3840, height: 2160, big: true },
  { name: "a vertical 1080 x 1920", width: 1080, height: 1920, big: false },
  { name: "a vertical 4K", width: 2160, height: 3840, big: true },
  { name: "a wide 2560 x 1080", width: 2560, height: 1080, big: false },
  { name: "1920 x 1200", width: 1920, height: 1200, big: true },
  { name: "720p", width: 1280, height: 720, big: false },
];

/** The owner's table, by Quality's estimate in seconds (Fast's known): what a project of 1080p or smaller and a bigger one start on. */
const TABLE: { quality: number | null; small: ExportStart; big: ExportStart }[] = [
  { quality: null, small: QUALITY, big: FAST },
  { quality: 0, small: QUALITY, big: QUALITY },
  { quality: 59, small: QUALITY, big: QUALITY },
  { quality: 60, small: QUALITY, big: QUALITY },
  { quality: 60.5, small: QUALITY_TIMES, big: FAST_TIMES },
  { quality: 61, small: QUALITY_TIMES, big: FAST_TIMES },
  { quality: 299, small: QUALITY_TIMES, big: FAST_TIMES },
  { quality: 299.9, small: QUALITY_TIMES, big: FAST_TIMES },
  { quality: 300, small: PICK, big: FAST_ASK },
  { quality: 12 * 60, small: PICK, big: FAST_ASK },
  { quality: 5 * 3600, small: PICK, big: FAST_ASK },
];

const estimate = (seconds: number | null, guessed = false): DialogEstimate => ({
  seconds,
  guessed,
  finalBytes: null,
});
const estimates = (
  quality: number | null,
  fast: number | null,
  guessed = false,
): ChoiceEstimates => ({
  quality: estimate(quality, guessed),
  fast: estimate(fast, guessed),
});
const factsOf = (width: number, height: number, fps = 30): ProjectFacts => ({
  width,
  height,
  fps,
  durationSeconds: 600,
});

describe("the owner's table: what the window opens on and a plain call does", () => {
  for (const size of SIZES)
    it.each(TABLE)(
      `${size.name} (${size.big ? "bigger than 1080p" : "1080p or smaller"}), Quality's estimate $quality s`,
      ({ quality, small, big }) => {
        const fast = quality === null ? null : quality / 2;
        expect(exportStart({ width: size.width, height: size.height, quality, fast })).toEqual(
          size.big ? big : small,
        );
      },
    );

  it("decides by the size alone, with no times, where Fast has no estimate: there is nothing to weigh, so nobody is asked", () => {
    for (const quality of [61, 299, 300, 3600]) {
      expect(exportStart({ width: 1920, height: 1080, quality, fast: null })).toEqual(QUALITY);
      expect(exportStart({ width: 3840, height: 2160, quality, fast: undefined })).toEqual(FAST);
    }
    // a minute or less is Quality whatever Fast's says
    expect(exportStart({ width: 3840, height: 2160, quality: 60, fast: null })).toEqual(QUALITY);
  });

  it("reads a time that is not a time (not a number, below zero, endless) as no estimate", () => {
    for (const quality of [Number.NaN, -1, Number.POSITIVE_INFINITY]) {
      expect(exportStart({ width: 1920, height: 1080, quality, fast: 30 })).toEqual(QUALITY);
      expect(exportStart({ width: 3840, height: 2160, quality, fast: 30 })).toEqual(FAST);
    }
    expect(exportStart({ width: 1920, height: 1080, quality: 400, fast: Number.NaN })).toEqual(
      QUALITY,
    );
  });

  it("starts a project it cannot read on Quality", () => {
    expect(startFor(null, null)).toEqual(QUALITY);
    expect(exportStart({ width: 0, height: 0, quality: null, fast: null })).toEqual(QUALITY);
    expect(isBigPicture(Number.NaN, 4000)).toBe(false);
    expect(isBigPicture(-3840, -2160)).toBe(false);
  });

  it("reads the project's two estimates as the window and the tool hand them over", () => {
    expect(startFor(factsOf(3840, 2160), undefined)).toEqual(FAST);
    expect(startFor(factsOf(3840, 2160), estimates(45, 20))).toEqual(QUALITY);
    expect(startFor(factsOf(1920, 1080), estimates(400, 200))).toEqual(PICK);
    expect(startFor(factsOf(2560, 1440), estimates(400, 200))).toEqual(FAST_ASK);
    expect(startFor(factsOf(1080, 1920), estimates(120, 60))).toEqual(QUALITY_TIMES);
  });
});

const size = fc
  .tuple(fc.integer({ min: 1, max: 8192 }), fc.integer({ min: 1, max: 8192 }))
  .map(([width, height]) => ({ width, height }));
const smallSize = fc
  .tuple(fc.integer({ min: 1, max: 1080 }), fc.integer({ min: 1, max: 8192 }), fc.boolean())
  .map(([short, long, tall]) =>
    tall ? { width: short, height: long } : { width: long, height: short },
  );
const seconds = fc.option(fc.double({ min: 0, max: 100_000, noNaN: true }), { nil: null });

describe("the rule's promises, for any size and any two times", () => {
  it("never starts a project of 1080p or smaller on Fast: it is made smaller only by a click", () => {
    fc.assert(
      fc.property(smallSize, seconds, seconds, (picture, quality, fast) => {
        expect(exportStart({ ...picture, quality, fast }).start).not.toBe("fast");
      }),
    );
  });

  it("shows the times only where both are known and Quality takes over a minute, and asks only where it shows them and Quality takes 5 minutes or more", () => {
    fc.assert(
      fc.property(size, seconds, seconds, (picture, quality, fast) => {
        const rule = exportStart({ ...picture, quality, fast });
        const known = quality !== null && fast !== null;
        expect(rule.showTimes).toBe(known && quality > QUICK_ENOUGH_S);
        expect(rule.ask).toBe(known && quality >= ASK_FROM_S);
      }),
    );
  });

  it("leaves the choice to the person only where it asks, and never for a project bigger than 1080p", () => {
    fc.assert(
      fc.property(size, seconds, seconds, (picture, quality, fast) => {
        const rule = exportStart({ ...picture, quality, fast });
        if (rule.start === null) {
          expect(rule.ask).toBe(true);
          expect(isBigPicture(picture.width, picture.height)).toBe(false);
        }
      }),
    );
  });

  it("never stops asking, or stops showing the times, because Quality got slower", () => {
    fc.assert(
      fc.property(
        size,
        fc.double({ min: 0, max: 100_000, noNaN: true }),
        fc.double({ min: 0, max: 100_000, noNaN: true }),
        fc.double({ min: 0, max: 100_000, noNaN: true }),
        (picture, a, b, fast) => {
          const faster = exportStart({ ...picture, quality: Math.min(a, b), fast });
          const slower = exportStart({ ...picture, quality: Math.max(a, b), fast });
          if (faster.ask) expect(slower.ask).toBe(true);
          if (faster.showTimes) expect(slower.showTimes).toBe(true);
        },
      ),
    );
  });
});

describe("the line of both times", () => {
  it("is the owner's line for a 1080p project, with where the times come from", () => {
    expect(choiceTimesLine(factsOf(1920, 1080), estimates(12 * 60, 6 * 60), false)).toBe(
      "Quality about 12 min, Fast about 6 min in 720p. From earlier exports on this PC.",
    );
  });

  it("asks for a pick where nothing is picked", () => {
    expect(choiceTimesLine(factsOf(1920, 1080), estimates(12 * 60, 6 * 60), true)).toBe(
      "Quality about 12 min, Fast about 6 min in 720p. From earlier exports on this PC. Pick one to export.",
    );
  });

  it("names Quality's size too for a project bigger than 1080p, and says so when the times are a guess", () => {
    expect(choiceTimesLine(factsOf(3840, 2160), estimates(8 * 60, 3 * 60, true), false)).toBe(
      "Quality about 8 min in 4K, Fast about 3 min in 1080p. A rough guess: nothing like this has been exported on this PC yet.",
    );
    expect(choiceTimesLine(factsOf(1080, 1920), estimates(2 * 60, 70), false)).toBe(
      "Quality about 2 min, Fast about 1 min in 720p. From earlier exports on this PC.",
    );
  });

  it("is said as worked out from other exports where one time is scaled from this PC's other exports", () => {
    const scaled = {
      quality: { ...estimate(600), basis: "pc-scaled" },
      fast: estimate(300),
    } as ChoiceEstimates;
    expect(timesBasis(scaled)).toBe("pc-scaled");
    expect(choiceTimesLine(factsOf(1920, 1080), scaled, false)).toBe(
      "Quality about 10 min, Fast about 5 min in 720p. Worked out from other exports on this PC.",
    );
  });

  it("says the weaker of the two bases: a guess before scaled, scaled before this kind's own", () => {
    const of = (quality: object, fast: object) =>
      timesBasis({
        quality: { ...estimate(600), ...quality },
        fast: { ...estimate(300), ...fast },
      } as ChoiceEstimates);
    expect(of({}, {})).toBe("same-kind");
    expect(of({ guessed: true }, {})).toBe("guess");
    expect(of({}, { guessed: true })).toBe("guess");
    expect(of({ basis: "pc-scaled" }, {})).toBe("pc-scaled");
    expect(of({ basis: "pc-scaled" }, { guessed: true })).toBe("guess");
    expect(of({ basis: "same-kind", guessed: true }, {})).toBe("same-kind");
    // one or two exports of this kind (the card's rough time): said as earlier exports, never as nothing like it having run
    expect(of({ basis: "few-of-kind", guessed: true }, {})).toBe("same-kind");
  });

  it("is nothing where a time is missing or the project cannot be read", () => {
    expect(choiceTimesLine(factsOf(1920, 1080), null, true)).toBe("");
    expect(choiceTimesLine(factsOf(1920, 1080), undefined, true)).toBe("");
    expect(choiceTimesLine(factsOf(1920, 1080), estimates(600, null), true)).toBe("");
    expect(choiceTimesLine(factsOf(1920, 1080), estimates(null, 300), true)).toBe("");
    expect(choiceTimesLine(null, estimates(600, 300), true)).toBe("");
  });
});

describe("a plain call", () => {
  it("is a call that names nothing but where the file goes, wherever that is", () => {
    expect(isPlainCall({})).toBe(true);
    expect(isPlainCall({ output_path: "C:/out/film.mp4" })).toBe(true);
    expect(isPlainCall({ output_dir: "C:/out" })).toBe(true);
    expect(isPlainCall({ mode: null, advanced: undefined })).toBe(true);
    for (const named of [
      { mode: "quality" },
      { mode: "fast" },
      { advanced: { fps: 30 } },
      { media_refs: ["m1"] },
      { clip_ids: ["c1"] },
      // the exporter's older names are refused at the door, never asked about
      { resolution: "720p" },
      { quality: "high" },
      { fps: 24 },
      { output_dir: "C:/out", engine: "x" },
    ])
      expect(isPlainCall(named), JSON.stringify(named)).toBe(false);
  });

  it("asks once where the rule asks, then starts what the window opens on: Quality where the window picks nothing", () => {
    expect(plainCallDecision(PICK, false)).toEqual({ kind: "choose" });
    expect(plainCallDecision(FAST_ASK, false)).toEqual({ kind: "choose" });
    expect(plainCallDecision(PICK, true)).toEqual({ kind: "start", choice: "quality" });
    expect(plainCallDecision(FAST_ASK, true)).toEqual({ kind: "start", choice: "fast" });
  });

  it("starts the window's choice without asking everywhere else", () => {
    for (const asked of [false, true]) {
      expect(plainCallDecision(QUALITY, asked)).toEqual({ kind: "start", choice: "quality" });
      expect(plainCallDecision(QUALITY_TIMES, asked)).toEqual({ kind: "start", choice: "quality" });
      expect(plainCallDecision(FAST, asked)).toEqual({ kind: "start", choice: "fast" });
      expect(plainCallDecision(FAST_TIMES, asked)).toEqual({ kind: "start", choice: "fast" });
    }
  });

  it("is asked about once per project for half an hour, and asked again after it or once the mark is cleared", () => {
    const asked = new AskedOnce();
    expect(asked.recent("C:/films/a", 1_000)).toBe(false);
    asked.mark("C:/films/a", 1_000);
    expect(asked.recent("C:/films/a", 1_000)).toBe(true);
    expect(asked.recent("C:/films/a", 1_000 + ASKED_FOR_MS - 1)).toBe(true);
    expect(asked.recent("C:/films/a", 1_000 + ASKED_FOR_MS)).toBe(false);
    // another project was not asked; a clock that went back is not "recently"
    expect(asked.recent("C:/films/b", 1_000)).toBe(false);
    expect(asked.recent("C:/films/a", 999)).toBe(false);
    asked.clear("C:/films/a");
    expect(asked.recent("C:/films/a", 1_001)).toBe(false);
  });
});

describe("the 'choose' reply", () => {
  it("starts nothing and gives both choices, Quality first, each with the size it makes and its time, guesses marked", () => {
    const reply = chooseReply(factsOf(1920, 1080), estimates(12 * 60, 6 * 60, true));
    expect(reply).toEqual({
      ok: true,
      status: "choose",
      choices: [
        { mode: "quality", size: "1920x1080", time: "about 12 min", guessed: true },
        { mode: "fast", size: "1280x720", time: "about 6 min", guessed: true },
      ],
      note: CHOOSE_NOTE,
    });
    expect(reply).not.toHaveProperty("job_id");
    // it travels as JSON
    expect(JSON.parse(JSON.stringify(reply))).toEqual(reply);
  });

  it("gives Fast's size for a 4K and a vertical project", () => {
    expect(
      chooseReply(factsOf(3840, 2160), estimates(900, 400))?.choices.map((c) => c.size),
    ).toEqual(["3840x2160", "1920x1080"]);
    expect(
      chooseReply(factsOf(1080, 1920), estimates(900, 400))?.choices.map((c) => c.size),
    ).toEqual(["1080x1920", "720x1280"]);
  });

  it("is none where a time is missing or the project cannot be read (the call then starts)", () => {
    expect(chooseReply(factsOf(1920, 1080), estimates(600, null))).toBeNull();
    expect(chooseReply(factsOf(1920, 1080), null)).toBeNull();
    expect(chooseReply(null, estimates(600, 300))).toBeNull();
  });

  it("tells the assistant the same border the rule asks at", () => {
    expect(CHOOSE_NOTE).toContain(`${ASK_FROM_S / 60} minutes or more`);
    expect(CHOOSE_NOTE).toMatch(/^Nothing was exported/);
  });
});
