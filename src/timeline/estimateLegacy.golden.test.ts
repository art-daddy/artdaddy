// The legacy estimate, frozen. With `estimate_v2` off the app must say exactly what 0.27.0 said, so this file holds 0.27.0's numbers over a grid of
// workloads, earlier exports, routes, sizes and qualities, captured ONCE from the untouched functions (tag v0.27.0, commit 30c35253; see the header
// of the data file) and read from disk here. If it fails, do NOT regenerate the data: find out which input moved which number. The file's hash is
// pinned below for the same reason `render.corpus.test.ts` pins its snapshot: a regenerated file cannot slip through as a green test.
// Since art-daddy/backlog#366 the time a person reads is corrected by the PC's own exports; the rule before it stays for one release behind
// estimateRule.ts. This file runs with that switch off, so it is also the proof that switching it off brings back every number the rule before
// gave. Its last part reads a second copy of the module with the switch on: what the app decides with by itself (the decision estimate) still
// gives every number in it (review of art-daddy/artdaddy#303, F1 and F2).
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { describe, expect, it, vi } from "vitest";

vi.mock("./estimateRule", () => ({ PC_CORRECTED_ESTIMATE: false }));

import type { ExportEncoder } from "./exportEncoder";
import { estimate, type EstimateRequest } from "./estimator";
import {
  EXPORT_SPEED_REVISION,
  estimateExport,
  estimateForDialog,
  type ExportCalibration,
  type ExportEngine,
  type ExportMode,
  type ExportQuality,
  type ExportResolution,
} from "./exportOptions";
import type { RenderWorkload } from "./renderPlan";
import {
  ONE_PASS_ON_CHIP_CASES,
  ONE_PASS_ON_CHIP_CHANGED,
  ONE_PASS_ON_CHIP_WITHOUT_LENGTH,
  SEGMENTS_ON_CHIP_CASES,
  SEGMENTS_ON_CHIP_CHANGED,
  THREADS4_CASES,
  THREADS4_CHANGED,
  encoderNow,
  engineNow,
  onePassOnChip,
  segmentsOnChip,
} from "./__fixtures__/estimateLegacyMoves";

const GOLDEN = "src/timeline/__fixtures__/estimateLegacy.golden.json";
const GOLDEN_SHA256 = "d492c0974907395cf29233ab001d6ad4ad3854e5417ff04a1b960f22b9619441";

type Picture = [number, number, number];

interface GoldenSample {
  workload: string | RenderWorkload;
  output: Picture;
  quality: string;
  engine: ExportEngine;
  encoder?: ExportEncoder;
  revisionRel: "current" | "older" | "newer" | "absent";
  elapsedSeconds: number;
  finalBytes: number;
  memoryBytes: number | null;
  temporaryBytes: number | null;
}

interface GoldenCase {
  id: string;
  call: "dialog" | "export";
  workload: string;
  settings: { resolution: ExportResolution; quality: ExportQuality; fps: number | null };
  route: { mode: ExportMode; chip: "amd" | "nvidia" | "intel" | null; faster: boolean };
  engine: ExportEngine;
  output: Picture;
  encoder: ExportEncoder;
  history: number[];
  expected: {
    seconds: number | null;
    guessed: boolean;
    finalBytes: number | null;
    memoryBytes: number | null;
    temporaryBytes: number | null;
  };
}

interface Golden {
  header: { speedRevision: number };
  workloads: Record<string, RenderWorkload>;
  samples: GoldenSample[];
  cases: GoldenCase[];
}

const text = readFileSync(GOLDEN, "utf8").replace(/\r\n/g, "\n");
const golden = JSON.parse(text) as Golden;

/** A stored sample as an `ExportCalibration`. Revisions are stored relative to the current one, so a bump of the speed revision (a later,
 *  deliberate change) keeps the same samples matching and mismatching as they did when the numbers were captured. */
function calibrationOf(sample: GoldenSample): ExportCalibration {
  const workload =
    typeof sample.workload === "string" ? golden.workloads[sample.workload] : sample.workload;
  const revision = {
    current: EXPORT_SPEED_REVISION,
    older: EXPORT_SPEED_REVISION - 1,
    newer: EXPORT_SPEED_REVISION + 1,
    absent: undefined,
  }[sample.revisionRel];
  return {
    workload,
    output: { width: sample.output[0], height: sample.output[1], fps: sample.output[2] },
    quality: sample.quality,
    engine: sample.engine,
    ...(sample.encoder === undefined ? {} : { encoder: sample.encoder }),
    ...(revision === undefined ? {} : { revision }),
    elapsedSeconds: sample.elapsedSeconds,
    finalBytes: sample.finalBytes,
    memoryBytes: sample.memoryBytes,
    temporaryBytes: sample.temporaryBytes,
  };
}

const historyOf = (entry: GoldenCase): ExportCalibration[] =>
  entry.history.map((index) => calibrationOf(golden.samples[index]));
const outputOf = (entry: GoldenCase) => ({
  width: entry.output[0],
  height: entry.output[1],
  fps: entry.output[2],
});

/** What a case says now: the golden's own numbers, or, for a case a later change of the engine or encoder rule reaches (art-daddy/backlog#474,
 *  fix 2, a dialog case on the chip, and the segments' own population of phase 3; art-daddy/backlog#596, the processor's four threads on the
 *  streamed engine: __fixtures__/estimateLegacyMoves.ts), 0.27.0's own function read for the population and encoder the estimate assumes now. */
function wantedOf(entry: GoldenCase): GoldenCase["expected"] {
  const workload = golden.workloads[entry.workload];
  const engine = engineNow(entry, workload, outputOf(entry));
  const encoder = encoderNow(entry, outputOf(entry), engine);
  if (engine === entry.engine && encoder === entry.encoder) return entry.expected;
  const result = estimateExport(
    workload,
    outputOf(entry),
    entry.settings.quality,
    engine,
    historyOf(entry),
    encoder,
  );
  return {
    seconds: result.seconds,
    guessed: result.secondsGuessed === true,
    finalBytes: result.finalBytes,
    memoryBytes: result.memoryBytes,
    temporaryBytes: result.temporaryBytes,
  };
}

/** Whether art-daddy/backlog#596's rule reaches a case: its estimate reads another encoder than the one the golden recorded. */
const reachesThreads4 = (entry: GoldenCase): boolean =>
  encoderNow(
    entry,
    outputOf(entry),
    engineNow(entry, golden.workloads[entry.workload], outputOf(entry)),
  ) !== entry.encoder;

describe("the legacy estimate golden (0.27.0's numbers)", () => {
  it("is the file that was captured from 0.27.0, not a regenerated one", () => {
    expect(createHash("sha256").update(text).digest("hex")).toBe(GOLDEN_SHA256);
  });

  it("covers what it claims to: every encoder, both engines, history and guesses, and no answer", () => {
    const encoders = new Set(golden.cases.map((entry) => entry.encoder));
    expect([...encoders].sort()).toEqual(
      [
        "chip-amd",
        "chip-intel",
        "chip-nvidia",
        "x264-crf",
        "x264-crf-threads2",
        "x264-fast",
        "x264-fast-threads2",
      ].sort(),
    );
    expect(new Set(golden.cases.map((entry) => entry.engine)).size).toBe(2);
    const kinds = golden.cases.map((entry) =>
      entry.expected.seconds === null
        ? "none"
        : entry.expected.guessed
          ? entry.history.length > 0
            ? "derived"
            : "guess"
          : "measured",
    );
    for (const kind of ["none", "guess", "derived", "measured"])
      expect(kinds.filter((value) => value === kind).length, kind).toBeGreaterThanOrEqual(8);
    expect(new Set(golden.samples.map((sample) => sample.revisionRel)).size).toBe(4);
    expect(golden.cases.filter((entry) => entry.call === "export").length).toBeGreaterThan(30);
    expect(golden.cases.length).toBeGreaterThan(200);
  });

  it("0.27.0's own functions still give every number in it (the legacy path stays frozen)", () => {
    const moved: string[] = [];
    for (const entry of golden.cases) {
      const workload = golden.workloads[entry.workload];
      const history = historyOf(entry);
      const result = estimateExport(
        workload,
        outputOf(entry),
        entry.settings.quality,
        entry.engine,
        history,
        entry.encoder,
      );
      const now = {
        seconds: result.seconds,
        guessed: result.secondsGuessed === true,
        finalBytes: result.finalBytes,
        memoryBytes: result.memoryBytes,
        temporaryBytes: result.temporaryBytes,
      };
      if (JSON.stringify(now) !== JSON.stringify(entry.expected)) moved.push(entry.id);
      if (entry.call === "dialog") {
        // The dialog reads the engine and encoder the planner chooses: a case fix 2 reaches reads the one-pass engine, one #596 reaches the
        // processor's four threads (wantedOf).
        const wanted = wantedOf(entry);
        const dialog = estimateForDialog(
          workload,
          { ...entry.settings, mode: entry.route.mode },
          history,
          { chip: entry.route.chip, faster: entry.route.faster },
        );
        if (
          dialog.seconds !== wanted.seconds ||
          dialog.guessed !== wanted.guessed ||
          dialog.finalBytes !== wanted.finalBytes
        )
          moved.push(`${entry.id} (dialog)`);
      }
    }
    expect(moved).toEqual([]);
  });

  it("is moved by fix 2's rule (art-daddy/backlog#474) in exactly the dialog cases of a 4K picture on the chip in one streamed part, which are none: the length keeps the 4K project's cases on the streamed engine", () => {
    const reached = golden.cases.filter((entry) =>
      onePassOnChip(entry, golden.workloads[entry.workload], outputOf(entry)),
    );
    expect(reached).toHaveLength(ONE_PASS_ON_CHIP_CASES);
    // Without the length the rule reaches the dialog cases of the 4K project on each maker's chip; every one is longer than one part.
    const withoutLength = golden.cases.filter((entry) =>
      onePassOnChip(entry, golden.workloads[entry.workload], outputOf(entry), { length: false }),
    );
    expect(withoutLength).toHaveLength(ONE_PASS_ON_CHIP_WITHOUT_LENGTH);
    for (const entry of withoutLength)
      expect(golden.workloads[entry.workload].durationSeconds, entry.id).toBeGreaterThan(60);
    for (const entry of reached) {
      expect(entry.engine, `${entry.id}: 0.27.0 assumed the streamed engine`).toBe(
        "partition-pipes-v1",
      );
      expect(entry.encoder.startsWith("chip-"), entry.id).toBe(true);
    }
    // Those it reaches would say another number where a measurement of the streamed engine no longer speaks for one pass.
    const changed = reached.filter(
      (entry) => JSON.stringify(wantedOf(entry)) !== JSON.stringify(entry.expected),
    );
    expect(changed).toHaveLength(ONE_PASS_ON_CHIP_CHANGED);
    // Nothing the rule does not reach moves (the cases #596's rule and the segments' population reach are the next tests').
    for (const entry of golden.cases)
      if (
        !reached.includes(entry) &&
        !reachesThreads4(entry) &&
        !segmentsOnChip(entry, golden.workloads[entry.workload], outputOf(entry))
      )
        expect(wantedOf(entry), entry.id).toBe(entry.expected);
  });

  it("is moved by art-daddy/backlog#596's rule in exactly the processor's normal-setting cases on the streamed engine up to DCI 4K, which read four threads no sample of the golden ran on, and only in their memory", () => {
    const reached = golden.cases.filter(reachesThreads4);
    expect(reached).toHaveLength(THREADS4_CASES);
    for (const entry of reached) {
      expect(entry.engine, entry.id).toBe("partition-pipes-v1");
      expect(entry.encoder.startsWith("x264-crf"), entry.id).toBe(true);
      expect(entry.output[0] * entry.output[1], entry.id).toBeLessThanOrEqual(4096 * 2160);
      // No sample ran on four threads: the case reads the same export's run on the threads the final had before (one up to 1080p, two
      // above: the encoder the golden recorded) and says its time and sizes, as the golden does, or the same guess from the size. A
      // peak measured on fewer threads is never claimed for four.
      expect(wantedOf(entry), entry.id).toEqual({ ...entry.expected, memoryBytes: null });
    }
    // The chip's cases, the faster setting's, the one-pass engine's and a picture above DCI 4K keep their encoder.
    for (const entry of golden.cases)
      if (
        entry.encoder.startsWith("chip-") ||
        entry.encoder.startsWith("x264-fast") ||
        entry.engine === "file-sequence-v1" ||
        entry.output[0] * entry.output[1] > 4096 * 2160
      )
        expect(reached, entry.id).not.toContain(entry);
    const changed = reached.filter(
      (entry) => JSON.stringify(wantedOf(entry)) !== JSON.stringify(entry.expected),
    );
    expect(changed).toHaveLength(THREADS4_CHANGED);
    // Exactly the cases that claimed a memory say none.
    for (const entry of reached)
      expect(changed.includes(entry), entry.id).toBe(entry.expected.memoryBytes !== null);
    // Nothing the rule does not reach moves.
    for (const entry of golden.cases)
      if (
        !reached.includes(entry) &&
        !onePassOnChip(entry, golden.workloads[entry.workload], outputOf(entry)) &&
        !segmentsOnChip(entry, golden.workloads[entry.workload], outputOf(entry))
      )
        expect(wantedOf(entry), entry.id).toBe(entry.expected);
  });

  it("is moved by the segments' own population (art-daddy/backlog#474 phase 3, review of #170 S4) in exactly the dialog cases of a long export the AMD chip draws in segments, read from segmented runs, and nowhere else", () => {
    const reached = golden.cases.filter((entry) =>
      segmentsOnChip(entry, golden.workloads[entry.workload], outputOf(entry)),
    );
    expect(reached).toHaveLength(SEGMENTS_ON_CHIP_CASES);
    for (const entry of reached) {
      expect(entry.call, entry.id).toBe("dialog");
      expect(entry.encoder, entry.id).toBe("chip-amd");
      expect(golden.workloads[entry.workload].durationSeconds, entry.id).toBeGreaterThan(60);
    }
    // The golden has no segmented run: such a case says what 0.27.0's own function says of the streamed export it replaces.
    for (const entry of reached) {
      const workload = golden.workloads[entry.workload];
      const streamed = estimateExport(
        workload,
        outputOf(entry),
        entry.settings.quality,
        "partition-pipes-v1",
        historyOf(entry),
        entry.encoder,
      );
      expect(wantedOf(entry), entry.id).toEqual({
        seconds: streamed.seconds,
        guessed: streamed.secondsGuessed === true,
        finalBytes: streamed.finalBytes,
        memoryBytes: null,
        temporaryBytes: null,
      });
    }
    // What the dialog says (its time, whether it is a guess, its file) moves only where the golden read another engine than the streamed one; the
    // memory a segmented export is expected to need is nobody's until it has run (exportOptions.ts `estimateExport`).
    const changed = reached.filter((entry) => {
      const wanted = wantedOf(entry);
      return (
        wanted.seconds !== entry.expected.seconds ||
        wanted.guessed !== entry.expected.guessed ||
        wanted.finalBytes !== entry.expected.finalBytes
      );
    });
    expect(changed).toHaveLength(SEGMENTS_ON_CHIP_CHANGED);
    for (const entry of changed) expect(entry.engine, entry.id).not.toBe("partition-pipes-v1");
    // Nothing the rules do not reach moves.
    for (const entry of golden.cases)
      if (
        !reached.includes(entry) &&
        !reachesThreads4(entry) &&
        !onePassOnChip(entry, golden.workloads[entry.workload], outputOf(entry))
      )
        expect(wantedOf(entry), entry.id).toBe(entry.expected);
  });
});

describe("estimate() with estimate_v2 off says exactly what the golden says", () => {
  /** The request a caller would make for a golden case: the dialog's route and picture, or (for the admission door) the plan's engine. */
  const requestFor = (entry: GoldenCase, over: Partial<EstimateRequest> = {}): EstimateRequest => ({
    workload: golden.workloads[entry.workload],
    shape: null,
    output: { ...outputOf(entry), quality: entry.settings.quality },
    route: {
      family: entry.route.mode === "fast" && entry.route.chip !== null ? "chip" : "processor",
      faster: entry.route.faster,
      chipMaker: entry.route.chip,
      quick: false,
    },
    pace: null,
    correction: null,
    history: historyOf(entry),
    ...(entry.call === "export" ? { engine: entry.engine } : {}),
    flags: { estimate_v2: false, pc_check: false },
    ...over,
  });

  /** What the record must be, written from the golden's own numbers (or, where fix 2 or #596 reaches a case, 0.27.0's own function for the
   *  engine and encoder it reads now: wantedOf) and nothing the estimator computes. */
  const recordOf = (entry: GoldenCase) => {
    const wanted = wantedOf(entry);
    return wanted.seconds === null
      ? null
      : {
          seconds: Math.max(1, wanted.seconds),
          low: Math.max(1, wanted.seconds),
          high: Math.max(1, wanted.seconds),
          basis: wanted.guessed ? "guess" : "history",
          bytes: wanted.finalBytes,
          muchLonger: false,
          family: entry.encoder.startsWith("chip-") ? "chip" : "processor",
        };
  };

  it("gives 0.27.0's seconds, size and basis for every case, as a point", () => {
    const wrong: string[] = [];
    for (const entry of golden.cases)
      if (!isDeepStrictEqual(estimate(requestFor(entry)), recordOf(entry))) wrong.push(entry.id);
    expect(wrong).toEqual([]);
  });

  it("is moved by none of the inputs the new model adds, and by Quick's label no more", () => {
    const moved: string[] = [];
    for (const entry of golden.cases) {
      const plain = estimate(requestFor(entry));
      const crowded = estimate(
        requestFor(entry, {
          shape: null,
          pace: { rHat: 6, aFps: 20, bFps: 10, cFps: 18, cores: 2, cls: "weak" },
          correction: 7,
          recipeOf: () => "lean",
          rung: 2,
          nowMs: 1,
          route: { ...requestFor(entry).route, quick: true },
          flags: { estimate_v2: false, pc_check: true },
        }),
      );
      if (!isDeepStrictEqual(crowded, plain)) moved.push(entry.id);
    }
    expect(moved).toEqual([]);
  });

  it("turning the flag on is the only thing that changes a number (the model has its own tests)", () => {
    const entry = golden.cases.find(
      (candidate) => candidate.expected.seconds !== null && candidate.history.length === 0,
    )!;
    const off = estimate(requestFor(entry))!;
    const on = estimate(requestFor(entry, { flags: { estimate_v2: true, pc_check: true } }))!;
    expect(on.seconds).not.toBe(off.seconds);
    expect(on.high).toBeGreaterThan(on.low);
  });
});

describe("the decision estimate with the correction switched on (review of art-daddy/artdaddy#303, F1 and F2)", () => {
  it("still gives every number in the golden, the dialog's included, while the time a person reads moves", async () => {
    vi.resetModules();
    vi.doMock("./estimateRule", () => ({ PC_CORRECTED_ESTIMATE: true }));
    try {
      const on = await import("./exportOptions");
      const moved: string[] = [];
      let shownMoved = 0;
      for (const entry of golden.cases) {
        const workload = golden.workloads[entry.workload];
        const history = historyOf(entry);
        const result = on.estimateExport(
          workload,
          outputOf(entry),
          entry.settings.quality,
          entry.engine,
          history,
          entry.encoder,
        );
        const now = {
          seconds: result.seconds,
          guessed: result.secondsGuessed === true,
          finalBytes: result.finalBytes,
          memoryBytes: result.memoryBytes,
          temporaryBytes: result.temporaryBytes,
        };
        if (JSON.stringify(now) !== JSON.stringify(entry.expected)) moved.push(entry.id);
        if (entry.call === "dialog") {
          const wanted = wantedOf(entry);
          const settings = { ...entry.settings, mode: entry.route.mode };
          const route = { chip: entry.route.chip, faster: entry.route.faster };
          const decision = on.decisionForDialog(workload, settings, history, route);
          if (
            decision.seconds !== wanted.seconds ||
            decision.guessed !== wanted.guessed ||
            decision.finalBytes !== wanted.finalBytes
          )
            moved.push(`${entry.id} (dialog)`);
          if (on.estimateForDialog(workload, settings, history, route).seconds !== wanted.seconds)
            shownMoved++;
        }
      }
      expect(moved).toEqual([]);
      // The copy read is the switched-on one: the time a person reads is corrected in some of the cases.
      expect(shownMoved).toBeGreaterThan(0);
    } finally {
      vi.doMock("./estimateRule", () => ({ PC_CORRECTED_ESTIMATE: false }));
      vi.resetModules();
    }
  });
});
