// The export's time estimate replayed on exports that really ran (art-daddy/backlog#366): the first six finished exports of each of seven of
// our own test computers, a committed slice (its rule in the file's `source`). Each export is estimated from its PC's earlier exports only,
// learned as the app learns them, so as the Export dialog would have said it before the export ran, and counts when the estimate is within
// a factor of 2 of the time it took. The rule before (estimateRule.ts off) and the shown estimate, the correction a person reads, are
// replayed on the same exports; the decision estimate, what the app decides with by itself, is the rule before on every one of them
// (review of art-daddy/artdaddy#303, F1 and F2). The file's hash is pinned: if it fails, do NOT regenerate the slice or move the pins to
// make it pass; find out which export moved which estimate.
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";

import type { ExportEncoder } from "./exportEncoder";
import {
  EXPORT_SPEED_REVISION,
  estimateExport,
  guessExportSeconds,
  shownEstimate,
  withLearned,
  type CalibrationEngine,
  type ExportCalibration,
  type TimeBasis,
} from "./exportOptions";
import type { RenderWorkload } from "./renderPlan";

const SLICE = "src/timeline/__fixtures__/estimateReceipts.json";
const SLICE_SHA256 = "04abd3f020fc4d0f13f35e32c2e3120382519cea6f6e6d2f3e7da6ba1ed88c12";

// What the replay measured on 24 Dec 2026, with a time from one or two exports of a kind said as a rough guess (round 3 of the review of
// art-daddy/artdaddy#303): of the 35 exports that had an earlier one on their PC to read, the guess without history was within 2x for 15, the
// rule before for BEFORE_WITHIN and the shown estimate for AFTER_WITHIN. None of the 35 had three exports of exactly its kind before it, so
// every one is shown as a rough guess; 11 of them are further from the time taken than the guess without history (3.4 times off at the most,
// where that guess is 9.3 times off at its most). The shown estimate may lose up to three points of that share (one export of 35) to a later
// change, and must stay ahead of the rule before.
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
  basis: TimeBasis | undefined;
}

/** Every export estimated from its PC's earlier ones, the newest 24 kept as the app keeps them. */
function replay(rule: Rule): Replayed[] {
  const histories = new Map<string, ExportCalibration[]>();
  return receipts.map((receipt) => {
    const history = histories.get(receipt.pc) ?? [];
    const { seconds, basis } = rule(
      workloadOf(receipt),
      outputOf(receipt),
      receipt.quality,
      engineOf(receipt),
      history,
      receipt.enc,
    );
    histories.set(receipt.pc, withLearned(history, learned(receipt), 24));
    return { receipt, earlier: history.length, seconds, basis };
  });
}

const within2 = ({ receipt, seconds }: Replayed) =>
  seconds !== null && seconds / receipt.taken >= 0.5 && seconds / receipt.taken <= 2;

/** The guess without history: what the export's size alone says (exportOptions.ts `guessExportSeconds`). */
const guessOf = (r: Receipt): number | null =>
  guessExportSeconds(workloadOf(r), outputOf(r), r.enc);

/** How far an estimate is from the time taken, as a factor either way: 1 is exact, 2 is twice or half the time. */
const factorOff = (seconds: number | null, taken: number): number =>
  seconds === null ? Number.POSITIVE_INFINITY : Math.max(seconds / taken, taken / seconds);

/** What the replay says, as the pull request shows it: the counts, then every export with the guess without history, the rule before (the
 *  decision estimate), the shown estimate and how it was made, and the time it took. With EXPORT_REPLAY_PRINT set to a file, the test
 *  writes it there. */
function proofTable(before: readonly Replayed[], after: readonly Replayed[]): string {
  const scored = after.flatMap((row, at) => (row.earlier > 0 ? [at] : []));
  const taken = (at: number) => after[at].receipt.taken;
  const near = (at: number, seconds: number | null) => factorOff(seconds, taken(at)) <= 2;
  const count = (ats: readonly number[], seconds: (at: number) => number | null) =>
    ats.filter((at) => near(at, seconds(at))).length;
  const guess = (at: number) => guessOf(after[at].receipt);
  const shown = (at: number) => after[at].seconds;
  const sure = scored.filter((at) => after[at].basis === "same-kind");
  const rough = scored.filter((at) => after[at].basis !== "same-kind");
  const worse = rough.filter(
    (at) => factorOff(shown(at), taken(at)) > factorOff(guess(at), taken(at)),
  );
  const whole = (seconds: number | null) => (seconds === null ? "none" : String(seconds));
  const off = (seconds: number | null, at: number) => {
    const factor = factorOff(seconds, taken(at));
    return Number.isFinite(factor) ? factor.toFixed(2) : "none";
  };
  return [
    `Exports a PC had run one before: ${scored.length}. Within 2x of the time taken: the guess without history ${count(scored, guess)}, ` +
      `the rule before (the decision estimate) ${count(scored, (at) => before[at].seconds)}, the shown estimate ${count(scored, shown)}.`,
    `Shown as sure: ${sure.length}, within 2x ${count(sure, shown)}. Shown as a rough guess: ${rough.length}, within 2x ${count(rough, shown)} ` +
      `(the guess without history on the same exports: ${count(rough, guess)}); further from the time taken than the guess without ` +
      `history: ${worse.length}.`,
    "",
    "| # | PC | encoder, engine | project | earlier | guess | rule before | shown | basis | taken | guess off | rule before off | shown off |",
    "| ---: | --- | --- | --- | ---: | ---: | ---: | ---: | --- | ---: | ---: | ---: | ---: |",
    ...after.map((row, at) => {
      const r = row.receipt;
      const resized = r.ow !== r.w || r.oh !== r.h || r.ofps !== r.fps;
      const project =
        `${r.w}x${r.h}@${r.fps}, ${r.dur} s, ${r.layers} layer${r.layers === 1 ? "" : "s"}` +
        (resized ? `, to ${r.ow}x${r.oh}@${r.ofps}` : "");
      const cells = [
        String(at + 1),
        r.pc,
        `${r.enc}, ${r.engine === "one" ? "one pass" : "parts"}`,
        project,
        String(row.earlier),
        whole(guess(at)),
        whole(before[at].seconds),
        whole(row.seconds),
        row.basis ?? "none",
        String(r.taken),
        off(guess(at), at),
        off(before[at].seconds, at),
        off(row.seconds, at),
      ];
      return `| ${cells.join(" | ")} |`;
    }),
  ].join("\n");
}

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
    const table = proofTable(before, after);
    const printTo = process.env.EXPORT_REPLAY_PRINT;
    if (printTo) writeFileSync(printTo, `${table}\n`);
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
