// The export's time estimate replayed on exports that really ran (art-daddy/backlog#366): the first six finished exports of each of seven of
// our own test computers, a committed slice (its rule in the file's `source`). Each export is estimated from its PC's earlier exports only,
// learned as the app learns them, so as the Export dialog would have said it before the export ran, and counts when the estimate is within
// a factor of 2 of the time it took. The rule before (estimateRule.ts off) and the shown estimate, the correction a person reads, are
// replayed on the same exports; the decision estimate, what the app decides with by itself, is the rule before on every one of them
// (review of art-daddy/artdaddy#303, F1 and F2). The file's hash is pinned: if it fails, do NOT regenerate the slice or move the pins to
// make it pass; find out which export moved which estimate.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";

import type { ExportEncoder } from "./exportEncoder";
import {
  EXPORT_SPEED_REVISION,
  estimateExport,
  shownEstimate,
  withLearned,
  type CalibrationEngine,
  type ExportCalibration,
} from "./exportOptions";
import type { RenderWorkload } from "./renderPlan";

const SLICE = "src/timeline/__fixtures__/estimateReceipts.json";
const SLICE_SHA256 = "04abd3f020fc4d0f13f35e32c2e3120382519cea6f6e6d2f3e7da6ba1ed88c12";

// What the replay measured when the correction was written: of the 35 exports that had an earlier one on their PC to read, the rule before
// was within 2x for BEFORE_WITHIN and the shown estimate for AFTER_WITHIN. The shown estimate may lose up to three points of that share (one
// export of 35) to a later change, and must stay ahead of the rule before.
const SCORED = 35;
const BEFORE_WITHIN = 21;
const AFTER_WITHIN = 26;

interface Receipt {
  pc: string;
  w: number;
  h: number;
  fps: number;
  dur: number;
  ow: number;
  oh: number;
  ofps: number;
  layers: number;
  clips: number;
  enc: ExportEncoder;
  quality: string;
  engine: "one" | "parts";
  taken: number;
}

const text = readFileSync(SLICE, "utf8").replace(/\r\n/g, "\n");
const receipts = (JSON.parse(text) as { rows: Receipt[] }).rows;

const workloadOf = (r: Receipt): RenderWorkload => ({
  width: r.w,
  height: r.h,
  fps: r.fps,
  durationSeconds: r.dur,
  visualClips: r.clips,
  captionClips: 0,
  audioClips: 0,
  peakVisualLayers: r.layers,
  peakMediaLayers: r.layers,
});
const outputOf = (r: Receipt) => ({ width: r.ow, height: r.oh, fps: r.ofps });
const engineOf = (r: Receipt): CalibrationEngine =>
  r.engine === "one" ? "file-sequence-v1" : "partition-pipes-v1";

/** The export as the queue saves it once it finished: its time, watched from start to end. The slice keeps no file size or memory. */
const learned = (r: Receipt): ExportCalibration => ({
  workload: workloadOf(r),
  output: outputOf(r),
  quality: r.quality,
  engine: engineOf(r),
  encoder: r.enc,
  revision: EXPORT_SPEED_REVISION,
  elapsedSeconds: r.taken,
  finalBytes: 1_000_000,
  memoryBytes: null,
  temporaryBytes: null,
  timing: "watched",
});

type Rule = typeof shownEstimate;

/** The rule before, as the switch off builds it (estimateRule.ts): the shown estimate of a second copy of the module, the switch read as off. */
async function ruleBefore(): Promise<Rule> {
  vi.resetModules();
  vi.doMock("./estimateRule", () => ({ PC_CORRECTED_ESTIMATE: false }));
  try {
    return (await import("./exportOptions")).shownEstimate;
  } finally {
    vi.doUnmock("./estimateRule");
    vi.resetModules();
  }
}

interface Replayed {
  receipt: Receipt;
  earlier: number;
  seconds: number | null;
}

/** Every export estimated from its PC's earlier ones, the newest 24 kept as the app keeps them. */
function replay(rule: Rule): Replayed[] {
  const histories = new Map<string, ExportCalibration[]>();
  return receipts.map((receipt) => {
    const history = histories.get(receipt.pc) ?? [];
    const { seconds } = rule(
      workloadOf(receipt),
      outputOf(receipt),
      receipt.quality,
      engineOf(receipt),
      history,
      receipt.enc,
    );
    histories.set(receipt.pc, withLearned(history, learned(receipt), 24));
    return { receipt, earlier: history.length, seconds };
  });
}

const within2 = ({ receipt, seconds }: Replayed) =>
  seconds !== null && seconds / receipt.taken >= 0.5 && seconds / receipt.taken <= 2;

describe("the export time estimate replayed on the exports our test computers finished (art-daddy/backlog#366)", () => {
  it("reads the slice it was measured on", () => {
    expect(createHash("sha256").update(text).digest("hex")).toBe(SLICE_SHA256);
    expect(receipts).toHaveLength(42);
    const perPc = new Map<string, number>();
    for (const receipt of receipts) perPc.set(receipt.pc, (perPc.get(receipt.pc) ?? 0) + 1);
    expect([...perPc.values()]).toEqual([6, 6, 6, 6, 6, 6, 6]);
  });

  it("is within 2x of the time taken for more of the exports a PC had run one before, and says the guess for its first", async () => {
    const before = replay(await ruleBefore());
    const after = replay(shownEstimate);
    const scored = (rows: Replayed[]) => rows.filter((row) => row.earlier > 0);
    const withinBefore = scored(before).filter(within2).length;
    const withinAfter = scored(after).filter(within2).length;
    const table = [
      `within 2x of ${scored(after).length}: before ${withinBefore}, after ${withinAfter}`,
      ...after.map(
        (row, at) =>
          `${row.receipt.pc} ${row.receipt.enc} ${row.receipt.engine} ${row.receipt.w}x${row.receipt.h}@${row.receipt.fps} ` +
          `${row.receipt.dur}s took ${row.receipt.taken} before ${before[at].seconds} after ${row.seconds}`,
      ),
    ].join("\n");
    // The first export of each PC has nothing to read: both rules say the guess from its size.
    const first = after.filter((row) => row.earlier === 0);
    expect(first).toHaveLength(7);
    for (const row of first) expect(row.seconds, table).toBe(before[after.indexOf(row)].seconds);

    expect(scored(after)).toHaveLength(SCORED);
    expect(withinBefore, table).toBe(BEFORE_WITHIN);
    expect(withinAfter / SCORED, table).toBeGreaterThanOrEqual(AFTER_WITHIN / SCORED - 0.03);
    expect(withinAfter, table).toBeGreaterThan(withinBefore);
  });

  it("leaves what the app decides with as the rule before said it, on every one of them (review of art-daddy/artdaddy#303, F1 and F2)", async () => {
    const before = replay(await ruleBefore());
    const decided = replay(estimateExport);
    const shown = replay(shownEstimate);
    expect(decided.map((row) => row.seconds)).toEqual(before.map((row) => row.seconds));
    // While the shown estimate moved: the two are not one by accident.
    expect(shown.some((row, at) => row.seconds !== decided[at].seconds)).toBe(true);
  });
});
