// The sentence the Export dialog says about time before the click: which way's estimate it reads (the
// chip's for Fast with a chip, the processor's faster setting for Full quality when it is on, else the
// normal setting), the "could take much longer" line, and nothing at all when there is nothing to say.
// Each case is told apart by what the person reads: only the normal setting has an earlier export on
// this PC, so its sentence says so and the others' do not.
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { __resetExportFlags, __setExportFlag } from "../api/exportFlags";
import { useExportJob } from "../store/exportJob";
import { dialogEstimate, type DialogEstimateInput } from "./dialogEstimate";
import { setOpenTimelineReader } from "./estimateDeps";
import { MUCH_LONGER_LINE } from "./estimateWords";
import { EXPORT_SPEED_REVISION, type ExportCalibration } from "./exportOptions";
import { emptyTimeline, type Timeline } from "./model";
import { setPcCheckService } from "./pcCheckHandle";
import { summarizeRenderWorkload } from "./renderPlan";
import { __resetRouteEstimatesMemo } from "./routeEstimates";

const talk: Timeline = (() => {
  const raw = emptyTimeline(1920, 1080, 30);
  raw.tracks = [
    {
      id: "v1",
      kind: "video",
      z: 0,
      clips: [
        {
          id: "a",
          kind: "video",
          media_ref: "a.mp4",
          source_in: 0,
          source_out: 3600,
          timeline_in: 0,
          timeline_out: 3600,
        },
      ],
    },
  ];
  return raw;
})();
const workload = summarizeRenderWorkload(talk);
/** An earlier export of this very project on this PC, with the processor's normal setting. */
const earlier: ExportCalibration = {
  workload,
  output: { width: 1920, height: 1080, fps: 30 },
  quality: "medium",
  engine: "file-sequence-v1",
  encoder: "x264-crf",
  revision: EXPORT_SPEED_REVISION,
  elapsedSeconds: 333,
  finalBytes: 40_000_000,
  memoryBytes: 800_000_000,
  temporaryBytes: 50_000_000,
};
const FROM_HISTORY = "from earlier exports on this PC";
const GUESS = "A rough guess";

const input = (over: Partial<DialogEstimateInput> = {}): DialogEstimateInput => ({
  workload,
  settings: { resolution: "source", quality: "medium", fps: null },
  mode: "quality",
  chip: null,
  faster: false,
  history: [earlier],
  openTimeline: () => talk,
  ...over,
});

beforeEach(() => {
  setPcCheckService(null);
  useExportJob.setState({ calibrations: [] });
  __resetRouteEstimatesMemo();
});
afterEach(() => {
  setOpenTimelineReader(null);
  __resetExportFlags();
  __resetRouteEstimatesMemo();
});

describe("which way the sentence is about", () => {
  // The earlier export prices every way, each by its own speed: three different sentences.
  it("Full quality reads the normal setting, or the faster one when it is on", () => {
    const normal = dialogEstimate(input({ mode: "quality", faster: false }));
    expect(normal.line).toContain(FROM_HISTORY);
    expect(normal.line).toMatch(/^Expected: /);
    const faster = dialogEstimate(input({ mode: "quality", faster: true }));
    expect(faster.line).toContain(FROM_HISTORY);
    expect(faster.line).not.toBe(normal.line);
  });

  it("Fast reads the chip that passed its test, and the normal setting when no chip did", () => {
    const normal = dialogEstimate(input({ mode: "quality", faster: false })).line;
    const faster = dialogEstimate(input({ mode: "quality", faster: true })).line;
    const noChip = dialogEstimate(input({ mode: "fast", chip: null }));
    expect(noChip.line).toBe(normal);
    expect(dialogEstimate(input({ mode: "fast", chip: undefined })).line).toBe(normal);
    const chip = dialogEstimate(input({ mode: "fast", chip: "nvidia" })).line;
    expect(chip).toContain(FROM_HISTORY);
    expect(chip).not.toBe(normal);
    expect(chip).not.toBe(faster);
    // The faster setting is Full quality's choice, not Fast's.
    expect(dialogEstimate(input({ mode: "fast", chip: null, faster: true })).line).toBe(normal);
  });

  it("reads the history it is handed, not the export store's", () => {
    useExportJob.setState({ calibrations: [earlier] });
    expect(dialogEstimate(input({ history: [] })).line).not.toContain(FROM_HISTORY);
  });
});

describe("the other lines", () => {
  it("says the PC's class it priced on, and no much-longer line for a project it could read", () => {
    const got = dialogEstimate(input());
    expect(got.pcClass).toBe("unknown");
    expect(got.muchLonger).toBeNull();
  });

  it("says it could take much longer when it cannot read the open project", () => {
    const got = dialogEstimate(input({ openTimeline: undefined, history: [] }));
    expect(got.muchLonger).toBe(MUCH_LONGER_LINE);
    expect(got.line).toContain(GUESS);
    // The dialog's reader wins over the one the app registered.
    setOpenTimelineReader(() => null);
    __resetRouteEstimatesMemo();
    expect(dialogEstimate(input({ history: [] })).muchLonger).toBeNull();
  });

  it("says nothing without a project to price, or when asked with nothing", () => {
    const none = { line: "", muchLonger: null, pcClass: "unknown" };
    expect(dialogEstimate(input({ workload: null }))).toEqual(none);
    expect(dialogEstimate(null as unknown as DialogEstimateInput)).toEqual(none);
  });

  it("with the new estimate off, says 0.27.0's line and nothing else", () => {
    __setExportFlag("estimate_v2", false);
    // Three earlier exports of this very project: enough of its kind for a sure time (exportOptions.ts `FEW_EXPORTS`); one alone is a rough guess.
    const got = dialogEstimate(
      input({ openTimeline: undefined, history: [earlier, earlier, earlier] }),
    );
    expect(got.line.length).toBeGreaterThan(0);
    expect(got.line).toContain(FROM_HISTORY);
    expect(got.line).not.toContain(GUESS);
    expect(got.muchLonger).toBeNull();
    expect(got.pcClass).toBe("unknown");
    expect(dialogEstimate(input({ workload: null })).line).toBe("");
    // Where the new estimate would warn and blame the unchecked speed (no history, no project to read),
    // 0.27.0 says its own guess and gives no warning.
    const bare = dialogEstimate(input({ openTimeline: undefined, history: [] }));
    expect(bare.line.length).toBeGreaterThan(0);
    expect(bare.line).not.toContain("speed has not been checked");
    expect(bare.muchLonger).toBeNull();
  });

  it("with the new estimate off, Fast with a chip and Full quality's faster setting are each their own line", () => {
    __setExportFlag("estimate_v2", false);
    const full = dialogEstimate(input({ mode: "quality", faster: false, history: [] })).line;
    const faster = dialogEstimate(input({ mode: "quality", faster: true, history: [] })).line;
    const chip = dialogEstimate(input({ mode: "fast", chip: "nvidia", history: [] })).line;
    expect(faster).not.toBe(full);
    expect(chip).not.toBe(full);
  });
});
