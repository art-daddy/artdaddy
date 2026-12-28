// The line under the Quality | Fast toggle against an oracle written only from the owner's two lines (art-daddy/backlog#609: "Full 4K (3840 x 2160) at the project's 30 frames a second." and
// "1080p, up to 30 frames a second, about 3x faster."), each clause only where it is true of the SHOWN values, over a table of projects, every pick the lists offer and three of this PC's ratios,
// for both choices. Nothing here calls `quickSettings`, `choiceLineWords`, `sizeName` or `speedFigure`: the names of the sizes, the presets' short sides and the figure's rounding are written out.
// Fast's own values are read as the window shows them with nothing picked.
import { describe, expect, it } from "vitest";

import {
  projectFacts,
  rateEntriesFor,
  resolveChoice,
  sizeOptions,
  type Choice,
  type Overrides,
} from "./exportChoiceView";

const NAMED: Record<number, string> = {
  2160: "4K",
  1440: "1440p",
  1080: "1080p",
  720: "720p",
  480: "480p",
};
const PRESET_SHORT: Record<string, number> = {
  "2160p": 2160,
  "1440p": 1440,
  "1080p": 1080,
  "720p": 720,
  "480p": 480,
};
const rateText = (fps: number) =>
  Number.isInteger(fps) ? String(fps) : String(Math.round(fps * 100) / 100);
/** The owner's rounding: whole numbers rounded down from 2x up, 1.5 between 1.5 and 2, nothing under 1.5. */
const figureText = (ratio: number | null) =>
  ratio === null || ratio < 1.5 ? null : ratio >= 2 ? String(Math.floor(ratio)) : "1.5";

/** The owner's lines, as code: every clause only where it is true of the values that will be sent. */
function oracle(
  project: { w: number; h: number; fps: number },
  choice: Choice,
  shown: { resolution: string; fps: number | null },
  fastOwn: { resolution: string; fps: number | null },
  ratio: number | null,
): string {
  const short = Math.min(project.w, project.h);
  const size =
    shown.resolution === "source"
      ? `Full ${NAMED[short] ?? "size"} (${project.w} x ${project.h})`
      : NAMED[PRESET_SHORT[shown.resolution]];
  const ownRate = choice === "fast" && shown.fps === fastOwn.fps;
  const rate = ownRate
    ? ", up to 30 frames a second"
    : shown.fps === null
      ? ` at the project's ${rateText(project.fps)} frames a second`
      : ` at ${rateText(shown.fps)} frames a second`;
  const figure =
    choice === "fast" && ownRate && shown.resolution === fastOwn.resolution
      ? figureText(ratio)
      : null;
  return `${size}${rate}${figure !== null ? `, about ${figure}x faster` : ""}.`;
}

const SIZES: [number, number][] = [
  [1920, 1080],
  [1080, 1920],
  [3840, 2160],
  [4096, 2160],
  [2560, 1440],
  [1280, 720],
  [854, 480],
  [640, 360],
  [7680, 4320],
  [1366, 768],
  [800, 450],
  [1920, 1088],
];
const RATES = [
  12, 18, 23.976, 24, 25, 29.97, 30, 30.5, 31, 32, 48, 50, 59.94, 60, 64, 72, 90, 100, 120, 144,
];
const QUALITIES = ["high", "medium", "low"] as const;
const RATIOS = [null, 1.7, 3.7];

describe("the line under the toggle against an oracle from the owner's two lines", () => {
  it("agrees for every project, every pick the lists offer and every ratio, for both choices", () => {
    let compared = 0;
    const misses: string[] = [];
    for (const [w, h] of SIZES)
      for (const fps of RATES) {
        const facts = projectFacts({ width: w, height: h, fps }, 120);
        expect(facts).not.toBeNull();
        const sizes = sizeOptions(facts);
        const rates = rateEntriesFor(facts, true).map((entry) => entry.value);
        const fastOwn = resolveChoice("fast", {}, facts).shown;
        for (const choice of ["quality", "fast"] as Choice[]) {
          const picks: Overrides[] = [{}];
          for (const resolution of sizes)
            for (const rate of rates)
              for (const quality of QUALITIES) picks.push({ resolution, fps: rate, quality });
          for (const resolution of sizes) picks.push({ resolution });
          for (const rate of rates) picks.push({ fps: rate });
          for (const quality of QUALITIES) picks.push({ quality });
          for (const overrides of picks)
            for (const ratio of RATIOS) {
              const { shown, line } = resolveChoice(
                choice,
                overrides,
                facts,
                undefined,
                true,
                ratio,
              );
              const expected = oracle({ w, h, fps }, choice, shown, fastOwn, ratio);
              compared += 1;
              if (line !== expected && misses.length < 15)
                misses.push(
                  `${w}x${h}@${fps} ${choice} ${JSON.stringify(overrides)} ratio=${ratio} shown=${JSON.stringify(shown)} got="${line}" want="${expected}"`,
                );
              // Fast keeps its own File size whatever was picked
              if (choice === "fast" && shown.quality !== fastOwn.quality && misses.length < 15)
                misses.push(
                  `${w}x${h}@${fps} fast ${JSON.stringify(overrides)} sent ${shown.quality}`,
                );
            }
        }
      }
    // the table is big enough that "compared" cannot be zero by accident
    expect(compared).toBeGreaterThan(60000);
    expect(misses).toEqual([]);
  });

  it("is empty where the project cannot be read", () => {
    for (const choice of ["quality", "fast"] as Choice[])
      expect(resolveChoice(choice, {}, null, undefined, true, 3.7).line).toBe("");
  });
});
