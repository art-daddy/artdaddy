// Which estimate of an export's time each reader gets (art-daddy/backlog#366; review of art-daddy/artdaddy#303, F1 and F2). One export has
// two estimates of its time:
//  - the shown estimate (exportOptions.ts `shownEstimate`): corrected by this PC's own exports, for what a person reads (the dialog, the
//    Mode row, the card, the assistant's answer, the help banner);
//  - the decision estimate (exportOptions.ts `estimateExport`): the rule before the correction, exactly, for everything the app does by
//    itself (the encoder and its faster setting, the questions that hold an export: long, slow, execution_limit, the queue's admission,
//    the app's own restart). The correction reaching one of those changed the preset of an export nobody asked to change (F1) and held an
//    MCP export for a person to answer (F2).
// Every call of an estimate function and every read of a field that carries an estimate's time, in the app's source, is listed here by file
// with its count and the estimate it gets. A new reader changes a count and fails until it has a row that says which estimate it reads and
// why. A reader that acts by itself reads the decision estimate.
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

type Reads = "decision" | "shown" | "both" | "not an estimate";

/** `<file> <function>` for a call, `<file> .<field>` for a read of a field. */
const READERS: Record<string, { count: number; reads: Reads; why: string }> = {
  "src/components/ExportCard.tsx .expected": {
    count: 2,
    reads: "shown",
    why: "the card's line under the status: what the export was expected to take",
  },
  "src/components/ExportDialog.tsx .fullSeconds": {
    count: 1,
    reads: "shown",
    why: "the Mode row's time for Full quality (the choice's shown time, exportChoice.ts), said by exportWords.ts",
  },
  "src/components/ExportDialog.tsx .fastSeconds": {
    count: 1,
    reads: "shown",
    why: "the Mode row's time for Fast, the same way",
  },
  "src/components/useEncoderLook.ts .fullSeconds": {
    count: 1,
    reads: "shown",
    why: "the Mode row's time for Full quality in the look the dialog keeps of the choice",
  },
  "src/components/useEncoderLook.ts .fastSeconds": {
    count: 1,
    reads: "shown",
    why: "the Mode row's time for Fast, the same way",
  },
  "src/timeline/dialogEstimate.ts estimateForDialog": {
    count: 1,
    reads: "shown",
    why: "the Export dialog's line about time before the click",
  },
  "src/timeline/estimator.ts estimateExport": {
    count: 1,
    reads: "decision",
    why: "the new estimate's (estimate_v2, off in this build) copy of the rule before; where it is on, the time it holds is both estimates (exportQueue.ts estimateRead)",
  },
  "src/timeline/estimator.ts estimateExportFromHistory": {
    count: 2,
    reads: "decision",
    why: "the new estimate's measured range, from the rule before's matches",
  },
  "src/timeline/exportChoice.ts decisionForDialog": {
    count: 3,
    reads: "decision",
    why: "the choice of the encoder and of the processor's faster setting (chooseEncoder), and whether the choice before the four threads differs (art-daddy/backlog#596)",
  },
  "src/timeline/exportChoice.ts estimateForDialog": {
    count: 3,
    reads: "shown",
    why: "the Mode row's times and the facts the choice records (the export report's mode_selected carries the shown time: F3 of the review, accepted)",
  },
  "src/timeline/exportEncoder.ts .fullSeconds": {
    count: 1,
    reads: "decision",
    why: "chooseEncoder: the faster setting and the chip by the promise line, given the decision estimate by exportChoice.ts",
  },
  "src/timeline/exportHelp.ts .expectedSeconds": {
    count: 1,
    reads: "shown",
    why: "the help banner's 'slower than said': measured against what the person was told",
  },
  "src/timeline/exportHelpWatch.ts .expected": {
    count: 1,
    reads: "shown",
    why: "the help banner's expected time, the record's `expected`",
  },
  "src/timeline/exportItems.ts .expected": {
    count: 1,
    reads: "shown",
    why: "the export answer's expected times, said to the assistant and the person",
  },
  "src/timeline/exportOptions.ts dialogEstimateBy": {
    count: 2,
    reads: "both",
    why: "the one reading of the dialog's settings, once with each estimate: estimateForDialog (shown), decisionForDialog (decision)",
  },
  "src/timeline/exportOptions.ts estimateExport": {
    count: 1,
    reads: "shown",
    why: "shownEstimate's base: its sizes and memory, the anchor of a correction read from few exports (FEW_EXPORTS), and all of it with the correction off",
  },
  "src/timeline/exportOptions.ts estimateExportFromHistory": {
    count: 4,
    reads: "decision",
    why: "the rule before (slowestEstimate, 3) and the learning rule that marks a time disproved (disproves, 1)",
  },
  "src/timeline/exportOptions.ts guessExportSeconds": {
    count: 1,
    reads: "decision",
    why: "the rule before's guess from the size where the PC has no export of the kind (slowestEstimate)",
  },
  "src/timeline/exportOptions.ts pcCorrectedSeconds": {
    count: 1,
    reads: "shown",
    why: "the correction itself, in shownEstimate",
  },
  "src/timeline/exportOptions.ts slowestEstimate": {
    count: 2,
    reads: "decision",
    why: "estimateExport, and its own reading of the streamed export for a segmented one",
  },
  "src/timeline/exportQueue.ts .decisionSeconds": {
    count: 1,
    reads: "decision",
    why: "the app's own restart: a route's length (exportRestart.ts `expectedSeconds`)",
  },
  "src/timeline/exportQueue.ts .expected": {
    count: 1,
    reads: "shown",
    why: "the assistant's export list (`expected_s`)",
  },
  "src/timeline/exportQueue.ts .fullSeconds": {
    count: 2,
    reads: "shown",
    why: "the export report's mode_selected (F3, accepted: the same person's own past exports, no new field)",
  },
  "src/timeline/exportQueue.ts .fastSeconds": {
    count: 2,
    reads: "shown",
    why: "the export report's mode_selected, the same way",
  },
  "src/timeline/exportQueue.ts estimateExport": {
    count: 1,
    reads: "decision",
    why: "estimateRead's `estimates` and `legacy`",
  },
  "src/timeline/exportQueue.ts estimateOf": {
    count: 1,
    reads: "decision",
    why: "the pre-start check: execution_limit, long and slow, the questions they raise and the queue's admission",
  },
  "src/timeline/exportQueue.ts estimateRead": {
    count: 2,
    reads: "both",
    why: "estimateOf takes its decision estimate; the admission takes `shown` for the record's `expected` and the decision for `decisionSeconds`",
  },
  "src/timeline/exportQueue.ts shownEstimate": {
    count: 1,
    reads: "shown",
    why: "estimateRead's `shown`: the record's `expected` (the card, the assistant, the help banner)",
  },
  "src/timeline/exportRestart.ts .expectedSeconds": {
    count: 2,
    reads: "decision",
    why: "the app's own restart: a route judged on its length (the record's `decisionSeconds`)",
  },
  "src/timeline/exportRoute.ts .fullSeconds": {
    count: 1,
    reads: "decision",
    why: "routeQuestionDue, whether a question holds an export: no caller yet; the window of art-daddy/artdaddy#255 gives it the decision estimate",
  },
  "src/timeline/exportWords.ts .fullSeconds": {
    count: 1,
    reads: "shown",
    why: "the Mode row's words for Full quality",
  },
  "src/timeline/exportWords.ts .fastSeconds": {
    count: 1,
    reads: "shown",
    why: "the Mode row's words for Fast",
  },
  "src/timeline/render.ts .expected": {
    count: 1,
    reads: "shown",
    why: "the export tool's note to the assistant",
  },
  "src/timeline/routeWords.ts .expectedSeconds": {
    count: 1,
    reads: "shown",
    why: "the help banner's words",
  },
  "src/agent/failureCopy.ts .expected": {
    count: 1,
    reads: "not an estimate",
    why: "an error's flag that it was expected",
  },
  "src/eval/report.ts .expected": {
    count: 1,
    reads: "not an estimate",
    why: "the tools an eval expected",
  },
  "src/lib/errors.ts .expected": {
    count: 1,
    reads: "not an estimate",
    why: "an error's flag that it was expected",
  },
  "src/tools/speechAdmission.ts .expected": {
    count: 1,
    reads: "not an estimate",
    why: "an error's flag that it was expected",
  },
  "src/tools/speechFailure.ts .expected": {
    count: 2,
    reads: "not an estimate",
    why: "an error's flag that it was expected",
  },
};

// The repository's root: the tests run from it, as the fixtures' paths read elsewhere ("src/timeline/__fixtures__/...") assume.
const ROOT = process.cwd();

/** A call of one of the functions that make an estimate of an export's time (not its definition). */
const CALLS =
  /(?<!function )\b(estimateExport|shownEstimate|estimateForDialog|decisionForDialog|dialogEstimateBy|pcCorrectedSeconds|slowestEstimate|estimateExportFromHistory|guessExportSeconds|estimateRead|estimateOf)\(/g;
/** A read of a field that carries an estimate's time on its way to a reader. */
const FIELDS = /\.(expected|decisionSeconds|expectedSeconds|fullSeconds|fastSeconds)\b/g;

/** Every call and every read in the app's source, counted by file. Tests and test helpers are not the app. */
function readersInSource(): Record<string, number> {
  const found: Record<string, number> = {};
  const count = (key: string) => {
    found[key] = (found[key] ?? 0) + 1;
  };
  const walk = (dir: string) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, e.name);
      const rel = relative(ROOT, path).replace(/\\/g, "/");
      if (e.isDirectory()) {
        if (rel !== "src/test" && e.name !== "__fixtures__") walk(path);
        continue;
      }
      if (!/\.tsx?$/.test(e.name) || /\.(test\.tsx?|e2e\.ts|d\.ts)$/.test(e.name)) continue;
      const text = readFileSync(path, "utf8");
      for (const m of text.matchAll(CALLS)) count(`${rel} ${m[1]}`);
      for (const m of text.matchAll(FIELDS)) count(`${rel} .${m[1]}`);
    }
  };
  walk(join(ROOT, "src"));
  return found;
}

describe("which estimate of an export's time each reader gets", () => {
  it("every reader in the app's source is listed with its count and the estimate it reads", () => {
    expect(readersInSource()).toEqual(
      Object.fromEntries(Object.entries(READERS).map(([key, r]) => [key, r.count])),
    );
  });
});
