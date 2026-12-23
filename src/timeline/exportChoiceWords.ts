// Every word of the Export dialog's Quality / Fast view (design D2), and of the top bar's and the File menu's one-click Quality and Fast (art-daddy/backlog#609), once. The owner's copy: exact words,
// straight apostrophes, ASCII "x". Nothing in a component carries one of these sentences; a component imports them from here (a guard test holds that). Pure: no React, no store, no switch.
//
// The ids (S01, S05 ...) are the rows of the UI spec's strings table (section 2), so a word can be traced to its source. A word the page does not carry is marked
// [A] in the spec and flagged in the lane's report. The processor's lighter setting is "light compression" in everything the new dialog says; the 0.28.0 dialog
// keeps its own sentence for it (exportWords.ts), which this file never imports.
import type { ExportQuality } from "./exportOptions";

/** The fixed words, by what they are for. A person sees every one of these as it is written here. */
export const D2_WORDS = {
  /** S01 the title of the dialog. */
  title: "Export video",
  /** S02, S03 the two choices. */
  choiceQuality: "Quality",
  choiceFast: "Fast",
  /** S02 [A] the accessible name of the choice row (lower case, like "export mode" was). */
  choiceGroupName: "export choice",
  /** S07 the row label, and the select's accessible name (the name Q2's tests use). Behind the door while the choice is offered (variant ii, art-daddy/backlog#609). */
  resolutionLabel: "Resolution",
  resolutionName: "resolution",
  /** S10 the door. */
  door: "Advanced settings",
  /** S14 the line behind the door, Quality only, where the app will use the processor's lighter setting for the export (the owner's name for it, and the 0.28.0 sentence with that name and without its claim about the picture). */
  lightCompressionLine: "To save time, ArtDaddy will use light compression.",
  /** S15 the frame rate row. */
  rateLabel: "Frame rate",
  rateName: "frame rate",
  /** S16 the File size row: the list that was called Quality, renamed so that the word Quality is used once on the window (the owner's pick, art-daddy/backlog#609). */
  fileSizeLabel: "File size",
  fileSizeName: "file size",
  /** S18 the Graphics chip note for the state where the chip passed its test: the chip is used whenever it passed for the size, so the note says it is used and what that costs (the size of the file; the picture is not
   *  spoken of). The other four notes are 0.28.0's (`CHIP_ROW_NOTES`). */
  chipNotePassed: "Auto: used on this PC. The file is usually larger.",
  /** S18 with Fast chosen: the same sentence. Kept as its own entry (the dialog picks it with `fastChosen`) so the two can be worded apart again without touching the component; since the chip is used
   *  whenever it passed, Quality and Fast say the same. */
  chipNotePassedFast: "Auto: used on this PC. The file is usually larger.",
  /** S19, S20 the footer. */
  cancel: "Cancel",
  exportAction: "Export",
  /** The top bar's arrow beside Export, which opens the one-click Quality and Fast (art-daddy/backlog#609): its accessible name and tooltip. */
  presetMenuName: "Export choices",
  /** S21 the question's title. */
  questionTitle: "Are you sure?",
  /** S23 question (a) where the figure may not be claimed (a size or a rate was changed). */
  questionQuicker: "This is a big export. Fast would be quicker.",
  /** S24 question (b). */
  questionOwnSettings: "These settings make a big export. Fast's own settings would be quicker.",
  /** S25 question (a)'s buttons: the second and the third (the first is `cancel`). */
  exportAtQuality: "Export at Quality",
  useFast: "Use Fast",
  /** S26 question (b)'s buttons: the second and the third. */
  exportWithThese: "Export with these settings",
  useFastSettings: "Use Fast's settings",
  /** The line of both times (the owner's rule of 23 Dec 2026, timeline/exportStart.ts), after the times: where they come from. A guess from the size of the export, before this PC has exported
   *  anything like it. */
  timesGuessed: "A rough guess: nothing like this has been exported on this PC yet.",
  /** ... worked out from how this PC's other exports compared with their guesses. */
  timesScaled: "Worked out from other exports on this PC.",
  /** ... from this PC's own exports of this kind. */
  timesMeasured: "From earlier exports on this PC.",
  /** ... where the window picks nothing (a Quality export of 5 minutes or more at 1080p or smaller): the person picks. */
  pickOne: "Pick one to export.",
} as const;

/** OD-5: the clause of the 0.28.0 chip note that is still left out of the new dialog's note ("It passed ArtDaddy's test on this PC."): it stays out until the owner asks. Restoring it is one edit in
 *  `D2_WORDS.chipNotePassed`; nothing reads this entry. */
export const CHIP_NOTE_DROPPED_CLAUSES = Object.freeze({
  passedTest: "It passed ArtDaddy's test",
});

/** S09 the size presets as the list names them (the page's and 0.28.0's words). */
export const RESOLUTION_WORDS = Object.freeze({
  "2160p": "2160p (4K)",
  "1440p": "1440p",
  "1080p": "1080p",
  "720p": "720p",
  "480p": "480p",
} as const);

/** S16 the File size list, names only: the same three compression settings as 0.28.0's High, Medium and Low (CRF 18, 23 and 28), named by what they do to the file. */
export const FILE_SIZE_WORDS: Readonly<Record<ExportQuality, string>> = Object.freeze({
  high: "Larger",
  medium: "Balanced",
  low: "Smaller",
});

/** The short names of the standard picture sizes, by their short side, as the top bar's menu and the line under the choice say them ("4K", "1080p"). */
export const SIZE_NAMES: Readonly<Record<number, string>> = Object.freeze({
  2160: "4K",
  1440: "1440p",
  1080: "1080p",
  720: "720p",
  480: "480p",
});

/** The figure as the page writes it: whole as `4`, otherwise one decimal as `2.5`. A figure that is not a finite number gives nothing. */
export function figureNumber(n: number): string {
  if (typeof n !== "number" || !Number.isFinite(n)) return "";
  const tenth = Math.round(n * 10) / 10;
  return Number.isInteger(tenth) ? String(tenth) : tenth.toFixed(1);
}

/** S04 the figure as the line under the choice and the menus write it: `3x`, `1.5x`. */
export function describeFigure(n: number): string {
  const text = figureNumber(n);
  return text === "" ? "" : `${text}x`;
}

/** A picture's name: the standard size by its short side ("4K", "1080p"), else its width and height ("1234 x 566"). */
export function sizeName(width: number, height: number): string {
  return SIZE_NAMES[Math.min(width, height)] ?? `${width} x ${height}`;
}

/** The note under the locked File size list while Fast is chosen: Fast keeps its own file size. */
export function fastKeepsWords(quality: ExportQuality): string {
  return `Fast keeps ${FILE_SIZE_WORDS[quality]}.`;
}

/** What the one white line under the choice says of the values that will be sent (never of the choice): the picture, the frame rate and, for Fast on its own size
 *  and rate where this PC has measured both presets, how much faster it is. */
export interface ChoiceLineFigures {
  /** The picture the export delivers. */
  width: number;
  height: number;
  /** The picture is the project's own size. */
  projectSize: boolean;
  /** The frame rate the line names. */
  fps: number;
  /** The rate is Fast's own: at most `fps` ("up to"). Wins over `projectRate`. */
  upTo: boolean;
  /** The rate is the project's own ("at the project's"). */
  projectRate: boolean;
  /** The speed figure (`speedFigure`), or null for none. */
  figure: number | null;
}

/** The line under the choice: "Full 4K (3840 x 2160) at the project's 30 frames a second." for Quality, "1080p, up to 30 frames a second, about 3x faster." for Fast (the owner's
 *  two lines, art-daddy/backlog#609), each clause only where it is true of the values that will be sent. */
export function choiceLineWords(figures: ChoiceLineFigures): string {
  const name = sizeName(figures.width, figures.height);
  const size = !figures.projectSize
    ? name
    : name.includes(" x ")
      ? `Full size (${name})`
      : `Full ${name} (${figures.width} x ${figures.height})`;
  const fps = formatRate(figures.fps);
  const rate = figures.upTo
    ? `, up to ${fps} frames a second`
    : figures.projectRate
      ? ` at the project's ${fps} frames a second`
      : ` at ${fps} frames a second`;
  const figure =
    figures.figure !== null && describeFigure(figures.figure) !== ""
      ? `, about ${describeFigure(figures.figure)} faster`
      : "";
  return `${size}${rate}${figure}.`;
}

/** The top bar's Export menu, line by line, and the File menu's one-click Fast: "Quality · 4K", "Fast · 3x · 1080p", "Export Fast · 3x · 1080p…" (without a figure
 *  "Fast · 1080p"). A size that cannot be read leaves its part out. */
export function presetMenuWords(
  qualitySize: string | null,
  fastSize: string | null,
  figure: number | null,
): { quality: string; fast: string; fileFast: string } {
  const shownFigure = figure !== null ? describeFigure(figure) : "";
  const quality = [D2_WORDS.choiceQuality, qualitySize].filter(Boolean).join(" · ");
  const fast = [D2_WORDS.choiceFast, shownFigure, fastSize].filter(Boolean).join(" · ");
  return { quality, fast, fileFast: `${D2_WORDS.exportAction} ${fast}…` };
}

/** A frame rate as a person reads it: whole as `30`, otherwise at most two decimals (29.97 stays 29.97, 23.976 gives 23.98). */
export function formatRate(fps: number): string {
  return Number.isInteger(fps) ? String(fps) : String(Math.round(fps * 100) / 100);
}

/** S08 the Resolution list's first entry: the picture the export makes of the project. */
export function sameAsProjectSize(width: number, height: number): string {
  return `Same as project (${width} x ${height})`;
}

/** S15 a Frame rate entry below the project's own. */
export function rateEntry(fps: number): string {
  return `${formatRate(fps)} fps`;
}

/** S15 the Frame rate list's first entry: the project's own rate. */
export function sameAsProjectRate(fps: number): string {
  return `Same as project (${rateEntry(fps)})`;
}

/** S22, S23, S24 the sentence of the question. (a) is asked of Quality: with a figure it says how much quicker Fast would be, without one (a size or a rate was changed, so the figure
 *  would be untrue) it says only that Fast would be quicker. (b) is asked of Fast with heavier settings. Never a time. */
export function questionWords(kind: "a" | "b", figure: number | null): string {
  if (kind === "b") return D2_WORDS.questionOwnSettings;
  return figure === null || describeFigure(figure) === ""
    ? D2_WORDS.questionQuicker
    : `This is a big export. Fast would be about ${describeFigure(figure)} faster.`;
}

/** S25, S26 the three buttons of the question, in order: the plain Cancel, the outlined one that exports as it is, the primary one that uses Fast's settings. */
export function questionButtons(kind: "a" | "b"): readonly [string, string, string] {
  return kind === "a"
    ? [D2_WORDS.cancel, D2_WORDS.exportAtQuality, D2_WORDS.useFast]
    : [D2_WORDS.cancel, D2_WORDS.exportWithThese, D2_WORDS.useFastSettings];
}

/** Where the times of the line of both times come from: a guess from the size of the export, worked out from this PC's other exports, or from its exports of this kind. */
export type TimesBasis = "guess" | "pc-scaled" | "same-kind";

const TIMES_BASIS_WORDS: Readonly<Record<TimesBasis, string>> = {
  guess: D2_WORDS.timesGuessed,
  "pc-scaled": D2_WORDS.timesScaled,
  "same-kind": D2_WORDS.timesMeasured,
};

/** What the line of both times says: each choice's time (`describeExportTime`) and the name of its picture (`sizeName`). */
export interface ChoiceTimesFigures {
  quality: { time: string; size: string };
  fast: { time: string; size: string };
  /** Quality's picture is named too: the project is bigger than 1080p, so Quality's is not the 1080p a person may take for granted. */
  qualitySize: boolean;
  basis: TimesBasis;
  /** Nothing is picked: the person picks. */
  pick: boolean;
}

/** The line of both times under the choice (the owner's rule of 23 Dec 2026): "Quality about 12 min, Fast about 6 min in 720p." (the owner's words), "Quality about 12 min in 4K, Fast about
 *  6 min in 1080p." for a project bigger than 1080p, then where the times come from and, where nothing is picked, "Pick one to export." */
export function choiceTimesWords(figures: ChoiceTimesFigures): string {
  const quality = figures.qualitySize
    ? `${D2_WORDS.choiceQuality} ${figures.quality.time} in ${figures.quality.size}`
    : `${D2_WORDS.choiceQuality} ${figures.quality.time}`;
  const fast = `${D2_WORDS.choiceFast} ${figures.fast.time} in ${figures.fast.size}`;
  const sentences = [`${quality}, ${fast}.`, TIMES_BASIS_WORDS[figures.basis]];
  if (figures.pick) sentences.push(D2_WORDS.pickOne);
  return sentences.join(" ");
}
