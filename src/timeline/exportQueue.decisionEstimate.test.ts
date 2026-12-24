// What holds an export the app's chat or an MCP client asks for (review of art-daddy/artdaddy#303, F2). The time a person reads is corrected
// by this PC's own exports (art-daddy/backlog#366); the questions put before an export starts, which an export nobody watches waits on, read
// the decision estimate, the rule before's (exportOptions.ts `estimateExport`). The review's case, on the kit's project: on a PC whose graphics
// chip made 30 s of 720p in two minutes, an export of a 1080p project on the chip. The rule before guesses it from its size, under the twenty
// minutes a `long` question needs; this PC's pace says more. Played through the app's own queue on a fake clock (src/test/exportRunKit.ts).
// Only the Export menu, whose dialog has just shown the time, is not asked about a long export (exportQuestions.ts `planQuestions`): an MCP
// export is asked what this chat one is, and its caller is told that it waits on the person.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { __setHeldOffByBuild } from "../api/exportFlags";
import { __setExportConfirmationForTests } from "../lib/confirm";
import { useExportJob } from "../store/exportJob";
import { WORKLOAD, fresh, startRun, useKit } from "../test/exportRunKit";
import { __resetFacts3c } from "./exportFacts3c";
import { EXPORT_SPEED_REVISION, LONG_EXPORT_SECONDS, type ExportCalibration } from "./exportOptions";
import { listExportRecords } from "./exportQueue";

vi.mock("../api/exportEvents", () => ({ reportExport: vi.fn(async () => undefined) }));
vi.mock("../lib/attention", () => ({ askForAttention: vi.fn(async () => undefined) }));

useKit(__resetFacts3c);
// The estimate this build ships: the earlier exports' (the honest one, `estimate_v2`, is held off by the build).
beforeEach(() => __setHeldOffByBuild(true));
afterEach(() => __setHeldOffByBuild(null));

const OUTPUT = { width: 1920, height: 1080, fps: 30 };
/** The export: the kit's project (four minutes of 1080p30, two layers at most), on the AMD chip, as the encoder's choice hands it to the queue. */
const ON_CHIP = {
  workload: WORKLOAD,
  output: OUTPUT,
  quality: "medium",
  engine: "file-sequence-v1" as const,
  encoder: "chip-amd" as const,
  revision: EXPORT_SPEED_REVISION,
};
/** The rule before's time for it: nothing of its kind ran here, so the guess from its size. Ten seconds to start and 240 s of 1080p30, a tenth
 *  more for the second layer: 274 s on the processor, over the chip's cautious gain of 1.5. */
const DECISION = 183;
/** An earlier export on the chip: 30 s of 720p30 that took `seconds`, watched from its start to its end. Its guess's measure of the work is
 *  23.3 s, so at its pace the export takes 274 / 23.3 times its time: 120 s says 1,409.1 s. */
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
  it.each<[string, number[], number, boolean]>([
    // The review's case: one earlier export, which says 1,409.1 s. One export of another kind moves the time shown to three times the
    // decision estimate at most.
    ["one earlier export", [120], 3 * DECISION, false],
    // From three, what they say is shown as it is: past the twenty minutes, so a question that read the time shown would hold this export.
    ["three earlier exports", [120, 118, 125], 1410, true],
  ])(
    "is admitted with no question put before it starts, as the rule before admitted it, and is said to take this PC's time: %s",
    async (label, taken, shown, pastLong) => {
      expect(DECISION).toBeLessThan(LONG_EXPORT_SECONDS);
      expect(shown >= LONG_EXPORT_SECONDS).toBe(pastLong);
      const kit = await fresh();
      useExportJob.setState({ calibrations: taken.map(hd720) });
      const asked: string[] = [];
      __setExportConfirmationForTests(async (message) => {
        asked.push(message);
        return "continue";
      });
      const run = await startRun({ kit, meta: { calibration: ON_CHIP } });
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
