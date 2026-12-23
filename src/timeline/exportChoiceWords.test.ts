// The builders and the words of the Export dialog's Quality / Fast view (exportChoiceWords.ts). The expected text is the owner's copy, written out from the UI spec's strings table (section 2) and the
// owner's pick for art-daddy/backlog#609 (the line under the choice, the menus, File size): a word changed in the file, or a builder that drifts from its sentence, fails here.
import { describe, expect, it } from "vitest";

import {
  CHIP_NOTE_DROPPED_CLAUSES,
  D2_WORDS,
  FILE_SIZE_WORDS,
  RESOLUTION_WORDS,
  SIZE_NAMES,
  choiceLineWords,
  choiceTimesWords,
  describeFigure,
  fastKeepsWords,
  figureNumber,
  formatRate,
  presetMenuWords,
  questionButtons,
  questionWords,
  rateEntry,
  sameAsProjectRate,
  sameAsProjectSize,
  sizeName,
  type ChoiceLineFigures,
  type ChoiceTimesFigures,
} from "./exportChoiceWords";

describe("D2_WORDS: the owner's copy, word for word (the spec's strings table)", () => {
  it("holds exactly these words and no others", () => {
    expect({ ...D2_WORDS }).toEqual({
      title: "Export video",
      choiceQuality: "Quality",
      choiceFast: "Fast",
      choiceGroupName: "export choice",
      resolutionLabel: "Resolution",
      resolutionName: "resolution",
      door: "Advanced settings",
      lightCompressionLine: "To save time, ArtDaddy will use light compression.",
      rateLabel: "Frame rate",
      rateName: "frame rate",
      fileSizeLabel: "File size",
      fileSizeName: "file size",
      chipNotePassed: "Auto: used on this PC. The file is usually larger.",
      chipNotePassedFast: "Auto: used on this PC. The file is usually larger.",
      cancel: "Cancel",
      exportAction: "Export",
      presetMenuName: "Export choices",
      questionTitle: "Are you sure?",
      questionQuicker: "This is a big export. Fast would be quicker.",
      questionOwnSettings:
        "These settings make a big export. Fast's own settings would be quicker.",
      exportAtQuality: "Export at Quality",
      useFast: "Use Fast",
      exportWithThese: "Export with these settings",
      useFastSettings: "Use Fast's settings",
      timesGuessed: "A rough guess: nothing like this has been exported on this PC yet.",
      timesScaled: "Worked out from other exports on this PC.",
      timesMeasured: "From earlier exports on this PC.",
      pickOne: "Pick one to export.",
    });
  });

  it("keeps the processor's lighter setting in a sentence of its own: the owner's name for it, and one full stop, at the end", () => {
    const line = D2_WORDS.lightCompressionLine;
    expect(line).toContain("light compression");
    expect(line.indexOf(".")).toBe(line.length - 1);
  });

  it("names the sizes and the file sizes as the lists show them, and the sizes as the menus say them", () => {
    expect({ ...RESOLUTION_WORDS }).toEqual({
      "2160p": "2160p (4K)",
      "1440p": "1440p",
      "1080p": "1080p",
      "720p": "720p",
      "480p": "480p",
    });
    // the three settings 0.28.0 called High, Medium and Low, by what they do to the file
    expect({ ...FILE_SIZE_WORDS }).toEqual({ high: "Larger", medium: "Balanced", low: "Smaller" });
    expect({ ...SIZE_NAMES }).toEqual({
      2160: "4K",
      1440: "1440p",
      1080: "1080p",
      720: "720p",
      480: "480p",
    });
    expect({ ...CHIP_NOTE_DROPPED_CLAUSES }).toEqual({ passedTest: "It passed ArtDaddy's test" });
  });

  it("uses the word Quality once on the window: the choice; the list that was called Quality is File size", () => {
    const words = Object.values(D2_WORDS).filter((text) => /\bquality\b/i.test(text));
    // the choice, and the question's button that names the choice (no screen draws the question)
    expect(words.sort()).toEqual(["Export at Quality", "Quality"]);
    expect(D2_WORDS.fileSizeLabel).toBe("File size");
  });

  it("is plain text a person can read: ASCII only, straight apostrophes, no stray spaces", () => {
    const all = [
      ...Object.values(D2_WORDS),
      ...Object.values(RESOLUTION_WORDS),
      ...Object.values(FILE_SIZE_WORDS),
      ...Object.values(SIZE_NAMES),
      ...Object.values(CHIP_NOTE_DROPPED_CLAUSES),
    ];
    for (const text of all) {
      expect(text).toMatch(/^[\x20-\x7e]+$/);
      expect(text).toBe(text.trim());
      expect(text).not.toMatch(/ {2}/);
    }
  });
});

describe("figureNumber and describeFigure: the figure as the page writes it", () => {
  it.each([
    [4, "4"],
    [2.5, "2.5"],
    [10, "10"],
    [1.5, "1.5"],
    [12.3, "12.3"],
    [3.96, "4"],
    [3.94, "3.9"],
    [4.04, "4"],
    [4.06, "4.1"],
    [1.04, "1"],
    [0.5, "0.5"],
    [100, "100"],
  ])("%s is written %s", (n, text) => {
    expect(figureNumber(n)).toBe(text);
    expect(describeFigure(n)).toBe(`${text}x`);
  });

  it("writes a whole number without a decimal and anything else with one", () => {
    for (const n of [2, 3, 4, 5, 8, 16, 40]) expect(describeFigure(n)).toBe(`${n}x`);
    expect(describeFigure(2.5)).toBe("2.5x");
    expect(describeFigure(2.5)).not.toBe("3x");
    expect(describeFigure(4)).not.toContain(".");
    expect(describeFigure(7.5)).toBe("7.5x");
  });

  it("writes nothing for a figure that is not a finite number", () => {
    for (const n of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(figureNumber(n)).toBe("");
      expect(describeFigure(n)).toBe("");
    }
    expect(figureNumber("4" as unknown as number)).toBe("");
  });
});

describe("sizeName: a picture as the menus and the line say it", () => {
  it.each([
    [3840, 2160, "4K"],
    [2160, 3840, "4K"],
    [2560, 1440, "1440p"],
    [1920, 1080, "1080p"],
    [1080, 1920, "1080p"],
    [1080, 1080, "1080p"],
    [1280, 720, "720p"],
    [854, 480, "480p"],
    [1000, 1000, "1000 x 1000"],
    [1918, 1078, "1918 x 1078"],
  ])("%s x %s is %s", (width, height, name) => {
    expect(sizeName(width, height)).toBe(name);
  });
});

describe("the Resolution and Frame rate entries", () => {
  it("writes a frame rate whole as 30 and otherwise with at most two decimals", () => {
    expect(formatRate(30)).toBe("30");
    expect(formatRate(24)).toBe("24");
    expect(formatRate(29.97)).toBe("29.97");
    expect(formatRate(59.94)).toBe("59.94");
    expect(formatRate(23.976)).toBe("23.98");
    expect(formatRate(29.9700001)).toBe("29.97");
    expect(formatRate(12.5)).toBe("12.5");
  });

  it("names the project's own size and rate, and the lower rates", () => {
    expect(sameAsProjectSize(1080, 1920)).toBe("Same as project (1080 x 1920)");
    expect(sameAsProjectSize(3840, 2160)).toBe("Same as project (3840 x 2160)");
    expect(sameAsProjectRate(60)).toBe("Same as project (60 fps)");
    expect(sameAsProjectRate(29.97)).toBe("Same as project (29.97 fps)");
    expect(rateEntry(24)).toBe("24 fps");
    expect(rateEntry(29.97)).toBe("29.97 fps");
    // a rate that is not written in two decimals (23.976) is rounded the same way in both entries
    expect(rateEntry(23.976)).toBe("23.98 fps");
    expect(sameAsProjectRate(23.976)).toBe("Same as project (23.98 fps)");
  });
});

describe("choiceLineWords: the one white line under the choice (the owner's pick, art-daddy/backlog#609)", () => {
  const figures = (over: Partial<ChoiceLineFigures>): ChoiceLineFigures => ({
    width: 3840,
    height: 2160,
    projectSize: true,
    fps: 30,
    upTo: false,
    projectRate: true,
    figure: null,
    ...over,
  });

  // The lines a person can read, written out.
  const LINES: [Partial<ChoiceLineFigures>, string][] = [
    // Quality on its own settings: the owner's line
    [{}, "Full 4K (3840 x 2160) at the project's 30 frames a second."],
    // Fast on its own settings, with this PC's figure and without one: the owner's line
    [
      { width: 1920, height: 1080, projectSize: false, upTo: true, figure: 3 },
      "1080p, up to 30 frames a second, about 3x faster.",
    ],
    [
      { width: 1920, height: 1080, projectSize: false, upTo: true },
      "1080p, up to 30 frames a second.",
    ],
    [
      { width: 1920, height: 1080, projectSize: false, upTo: true, figure: 1.5 },
      "1080p, up to 30 frames a second, about 1.5x faster.",
    ],
    // a size or a rate picked
    [{ width: 1280, height: 720, projectSize: false }, "720p at the project's 30 frames a second."],
    [{ fps: 24, projectRate: false }, "Full 4K (3840 x 2160) at 24 frames a second."],
    [
      { width: 1080, height: 1920, projectSize: true, fps: 29.97 },
      "Full 1080p (1080 x 1920) at the project's 29.97 frames a second.",
    ],
    // a project that is no standard size is named by its own width and height
    [{ width: 1000, height: 1000 }, "Full size (1000 x 1000) at the project's 30 frames a second."],
    [
      { width: 1000, height: 562, projectSize: false, fps: 25, projectRate: false },
      "1000 x 562 at 25 frames a second.",
    ],
  ];

  it.each(LINES)("%j is read as %j", (over, expected) => {
    expect(choiceLineWords(figures(over))).toBe(expected);
  });

  it("says 'up to' only of Fast's own rate, and 'the project's' only of the project's own", () => {
    expect(choiceLineWords(figures({ upTo: true, projectRate: true }))).toBe(
      "Full 4K (3840 x 2160), up to 30 frames a second.",
    );
    expect(choiceLineWords(figures({ upTo: false, projectRate: false }))).not.toMatch(
      /up to|project's/,
    );
  });

  it("states a figure only where it is given one that can be written, and never another number than the size, the rate and the figure", () => {
    expect(choiceLineWords(figures({ figure: Number.NaN }))).not.toMatch(/faster/);
    for (const figure of [null, 1.5, 2, 3, 7]) {
      const text = choiceLineWords(
        figures({ width: 1920, height: 1080, projectSize: false, upTo: true, figure }),
      );
      expect(text.includes("faster"), String(figure)).toBe(figure !== null);
      expect(text.match(/\d+(\.\d+)?/g) ?? []).toEqual(
        figure === null ? ["1080", "30"] : ["1080", "30", String(figure)],
      );
      // one sentence, one full stop at its end
      expect(text.endsWith("."), String(figure)).toBe(true);
      expect(text.slice(0, -1), String(figure)).not.toMatch(/\.(\s|$)/);
    }
  });

  it("says nothing of the encoder, the graphics chip, the compression or the file", () => {
    for (const upTo of [false, true])
      for (const figure of [null, 3]) {
        const text = choiceLineWords(figures({ upTo, figure }));
        expect(text).not.toMatch(/compression|chip|graphics|processor|quick|quality|file/i);
      }
  });
});

describe("presetMenuWords: the top bar's Export menu and the File menu's one-click Fast (the owner's pick, art-daddy/backlog#609)", () => {
  it("writes the owner's lines: a name, the figure where there is one, the size", () => {
    expect(presetMenuWords("4K", "1080p", 3)).toEqual({
      quality: "Quality · 4K",
      fast: "Fast · 3x · 1080p",
      fileFast: "Export Fast · 3x · 1080p…",
    });
    expect(presetMenuWords("4K", "1080p", 1.5).fast).toBe("Fast · 1.5x · 1080p");
  });

  it("leaves the figure out where there is none, and a size out where it cannot be read", () => {
    expect(presetMenuWords("4K", "1080p", null)).toEqual({
      quality: "Quality · 4K",
      fast: "Fast · 1080p",
      fileFast: "Export Fast · 1080p…",
    });
    expect(presetMenuWords(null, null, null)).toEqual({
      quality: "Quality",
      fast: "Fast",
      fileFast: "Export Fast…",
    });
    expect(presetMenuWords("1080p", "720p", Number.NaN).fast).toBe("Fast · 720p");
  });

  it("names the choices with the dialog's own words, so the menu and the window cannot drift apart", () => {
    const words = presetMenuWords("4K", "1080p", 3);
    expect(words.quality.startsWith(`${D2_WORDS.choiceQuality} · `)).toBe(true);
    expect(words.fast.startsWith(`${D2_WORDS.choiceFast} · `)).toBe(true);
    expect(words.fileFast).toBe(`${D2_WORDS.exportAction} ${words.fast}…`);
  });
});

describe("fastKeepsWords: the note under the locked File size list", () => {
  it("names the file size Fast keeps", () => {
    expect(fastKeepsWords("medium")).toBe("Fast keeps Balanced.");
    expect(fastKeepsWords("high")).toBe("Fast keeps Larger.");
    expect(fastKeepsWords("low")).toBe("Fast keeps Smaller.");
  });
});

describe("questionWords and questionButtons: the question before a heavy export (S21 to S26)", () => {
  it("says how much quicker Fast would be where a figure may be stated (a)", () => {
    expect(questionWords("a", 4)).toBe("This is a big export. Fast would be about 4x faster.");
    expect(questionWords("a", 2.5)).toBe("This is a big export. Fast would be about 2.5x faster.");
    expect(questionWords("a", 3.96)).toBe("This is a big export. Fast would be about 4x faster.");
  });

  it("says only that Fast would be quicker where no figure may be stated (a)", () => {
    expect(questionWords("a", null)).toBe("This is a big export. Fast would be quicker.");
    expect(questionWords("a", Number.NaN)).toBe("This is a big export. Fast would be quicker.");
  });

  it("never states a figure in (b), and never a time", () => {
    const own = "These settings make a big export. Fast's own settings would be quicker.";
    expect(questionWords("b", null)).toBe(own);
    expect(questionWords("b", 4)).toBe(own);
    for (const text of [questionWords("a", 4), questionWords("a", null), questionWords("b", 4)])
      expect(text).not.toMatch(/\d+ ?(min|sec|hour|MB)/i);
  });

  it("lists the three buttons in order: the plain Cancel, the one that exports as it is, the one for Fast", () => {
    expect(questionButtons("a")).toEqual(["Cancel", "Export at Quality", "Use Fast"]);
    expect(questionButtons("b")).toEqual([
      "Cancel",
      "Export with these settings",
      "Use Fast's settings",
    ]);
  });
});

describe("choiceTimesWords: the line of both times (the owner's rule of 23 Dec 2026)", () => {
  const figures = (extra: Partial<ChoiceTimesFigures> = {}): ChoiceTimesFigures => ({
    quality: { time: "about 12 min", size: "1080p" },
    fast: { time: "about 6 min", size: "720p" },
    qualitySize: false,
    basis: "same-kind",
    pick: false,
    ...extra,
  });

  it("writes the owner's line: Quality's time, Fast's time and the size Fast makes, then where the times come from", () => {
    expect(choiceTimesWords(figures())).toBe(
      "Quality about 12 min, Fast about 6 min in 720p. From earlier exports on this PC.",
    );
  });

  it("names Quality's size too where the project is bigger than 1080p", () => {
    const big = figures({
      quality: { time: "about 12 min", size: "4K" },
      fast: { time: "about 6 min", size: "1080p" },
      qualitySize: true,
    });
    expect(choiceTimesWords(big)).toBe(
      "Quality about 12 min in 4K, Fast about 6 min in 1080p. From earlier exports on this PC.",
    );
  });

  it("says a guess is a guess, and a time worked out from other exports is that", () => {
    expect(choiceTimesWords(figures({ basis: "guess" }))).toMatch(
      / A rough guess: nothing like this has been exported on this PC yet\.$/,
    );
    expect(choiceTimesWords(figures({ basis: "pc-scaled" }))).toMatch(
      / Worked out from other exports on this PC\.$/,
    );
  });

  it("asks for a pick only where nothing is picked", () => {
    expect(choiceTimesWords(figures({ pick: true }))).toMatch(/\. Pick one to export\.$/);
    expect(choiceTimesWords(figures())).not.toContain("Pick one");
  });
});
