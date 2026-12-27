// What holds an export the app's chat or an MCP client asks for (review of art-daddy/artdaddy#303, F2). The time a person reads is corrected
// by this PC's own exports (art-daddy/backlog#366); the questions put before an export starts, which an export nobody watches waits on, read
// the decision estimate, the rule before's (exportOptions.ts `estimateExport`). The review's case, made long enough that the time shown can
// pass the twenty minutes a `long` question needs: on a PC whose graphics chip made 30 s of 720p in two minutes, an export of a ten-minute
// 1080p project on the chip. The rule before guesses it from its size, under the twenty minutes; this PC's pace says more. Played through the
// app's own queue on a fake clock (src/test/exportRunKit.ts). Only the Export menu, whose dialog has just shown the time, is not asked about a
// long export (exportQuestions.ts `planQuestions`): an MCP export is asked what this chat one is, and its caller is told that it waits on the
// person. Where the rule before does raise a question, the time the question says is the one it was raised on, the decision estimate, and it
// is called sure by the one rule the dialog, the card and the assistant follow (exportOptions.ts `sureOfKind`; round 2 of the review, S2).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { __setHeldOffByBuild } from "../api/exportFlags";
import { __setExportConfirmationForTests } from "../lib/confirm";
import { useExportJob } from "../store/exportJob";
import { WORKLOAD, fresh, startRun, useKit } from "../test/exportRunKit";
import { __resetFacts3c } from "./exportFacts3c";
import {
  EXPORT_SPEED_REVISION,
  FEW_EXPORTS_REACH,
  LONG_EXPORT_SECONDS,
  describeExportTime,
  type ExportCalibration,
} from "./exportOptions";
import { listExportRecords } from "./exportQueue";

vi.mock("../api/exportEvents", () => ({ reportExport: vi.fn(async () => undefined) }));
vi.mock("../lib/attention", () => ({ askForAttention: vi.fn(async () => undefined) }));

useKit(__resetFacts3c);
// The estimate this build ships: the earlier exports' (the honest one, `estimate_v2`, is held off by the build).
beforeEach(() => __setHeldOffByBuild(true));
afterEach(() => __setHeldOffByBuild(null));

/** Ten minutes of the kit's project: 1080p30, two layers at most. */
const TEN_MINUTES = { ...WORKLOAD, durationSeconds: 600 };
const OUTPUT = { width: 1920, height: 1080, fps: 30 };
/** The export: ten minutes of the kit's project on the AMD chip, as the encoder's choice hands it to the queue. */
const ON_CHIP = {
  workload: TEN_MINUTES,
  output: OUTPUT,
  quality: "medium",
  engine: "file-sequence-v1" as const,
  encoder: "chip-amd" as const,
  revision: EXPORT_SPEED_REVISION,
};
/** The rule before's time for it: nothing of its kind ran here, so the guess from its size. Ten seconds to start and 600 s of 1080p30, a tenth
 *  more for the second layer: 670 s on the processor, over the chip's cautious gain of 1.5. */
const DECISION = 447;
/** An earlier export on the chip: 30 s of 720p30 that took `seconds`, watched from its start to its end. Its guess's measure of the work is
 *  23.3 s, so at its pace the export takes 670 / 23.3 times its time: 120 s says 3,445.7 s. */
const hd720 = (seconds: number): ExportCalibration => ({
  workload: {
    width: 1280,
    height: 720,
    fps: 30,
    durationSeconds: 30,
    visualClips: 1,
    captionClips: 0,
    audioClips: 1,
    peakVisualLayers: 1,
    peakMediaLayers: 1,
  },
  output: { width: 1280, height: 720, fps: 30 },
  quality: "medium",
  engine: "file-sequence-v1",
  encoder: "chip-amd",
  revision: EXPORT_SPEED_REVISION,
  elapsedSeconds: seconds,
  finalBytes: 20_000_000,
  memoryBytes: 500_000_000,
  temporaryBytes: null,
  timing: "watched",
});

describe("an export the assistant asks for, on a PC whose other exports were slow (review of art-daddy/artdaddy#303, F2)", () => {
  it.each<[string, number[], number]>([
    // The review's case: one earlier export, which says 3,445.7 s. Exports of another kind move the time shown at most
    // FEW_EXPORTS_REACH times the guess without history, the decision estimate here: 1,341 s.
    ["one earlier export", [120], FEW_EXPORTS_REACH * DECISION],
    // Three of another kind are still a rough guess: the upper middle of what they say, 45 s's 1,292.1 s, inside that reach.
    ["three earlier exports", [44, 45, 47], 1293],
  ])(
    "is admitted with no question put before it starts, as the rule before admitted it, and is said to take this PC's time: %s",
    async (label, taken, shown) => {
      // The time shown is past the twenty minutes, so a question that read it would hold this export; the decision estimate is not.
      expect(DECISION).toBeLessThan(LONG_EXPORT_SECONDS);
      expect(shown).toBeGreaterThanOrEqual(LONG_EXPORT_SECONDS);
      const kit = await fresh();
      useExportJob.setState({ calibrations: taken.map(hd720) });
      const asked: string[] = [];
      __setExportConfirmationForTests(async (message) => {
        asked.push(message);
        return "continue";
      });
      const run = await startRun({
        kit,
        workload: TEN_MINUTES,
        meta: { duration_s: 600, calibration: ON_CHIP },
      });
      expect(asked, label).toEqual([]);
      expect(
        listExportRecords().find((record) => record.job_id === run.id),
        label,
      ).toMatchObject({
        state: "running",
        expected: { seconds: shown, guessed: true },
        decisionSeconds: DECISION,
      });
      await run.end("finish");
    },
  );
});

/** An earlier export of exactly the export's kind (ten minutes of the kit's project on the chip) that took `seconds`. */
const ofItsKind = (seconds: number): ExportCalibration => ({
  ...ON_CHIP,
  elapsedSeconds: seconds,
  finalBytes: 400_000_000,
  memoryBytes: 500_000_000,
  temporaryBytes: null,
  timing: "watched",
});

describe("the time the question before an export says (review of art-daddy/artdaddy#303, round 2, S2)", () => {
  it.each<[string, number[], number, number, string]>([
    // One export of its kind took 50 minutes: the rule before says that, past the twenty minutes, so the export is asked about. The time a
    // person reads elsewhere is a rough guess held within three times the guess from the size: 1,341 s.
    [
      "one export of its kind",
      [3000],
      3000,
      FEW_EXPORTS_REACH * DECISION,
      "a rough guess from earlier exports on this PC: too few like it to be sure",
    ],
    // Three of its kind: the rule before says the slowest of them; the time a person reads elsewhere is their upper middle, and sure.
    [
      "three exports of its kind",
      [1800, 1900, 4000],
      4000,
      1900,
      "from earlier exports on this PC",
    ],
  ])(
    "says the time it was raised on, the rule before's, and calls it sure only from three exports of its kind: %s",
    async (label, taken, decision, shown, said) => {
      // Also what makes the test above worth its silence: this export, asked for in the chat, is asked about a long time.
      expect(decision).toBeGreaterThanOrEqual(LONG_EXPORT_SECONDS);
      expect(describeExportTime(shown)).not.toBe(describeExportTime(decision));
      const kit = await fresh();
      useExportJob.setState({ calibrations: taken.map(ofItsKind) });
      const asked: string[] = [];
      __setExportConfirmationForTests(async (message) => {
        asked.push(message);
        return "continue";
      });
      const run = await startRun({
        kit,
        workload: TEN_MINUTES,
        meta: { duration_s: 600, calibration: ON_CHIP },
      });
      expect(asked, label).toHaveLength(1);
      expect(asked[0], label).toContain(
        `Estimated time: ${describeExportTime(decision)} (${said})`,
      );
      expect(asked[0], label).not.toContain(describeExportTime(shown));
      expect(
        listExportRecords().find((record) => record.job_id === run.id),
        label,
      ).toMatchObject({
        state: "running",
        expected: { seconds: shown, guessed: taken.length < 3 },
        decisionSeconds: decision,
      });
      await run.end("finish");
    },
  );
});
