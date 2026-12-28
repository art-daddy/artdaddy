// Which estimate of an export's time each reader gets (art-daddy/backlog#366; review of art-daddy/artdaddy#303, F1 and F2). One export has
// two estimates of its time:
//  - the shown estimate (exportOptions.ts `shownEstimate`): corrected by this PC's own exports, for what a person reads (the dialog, the
//    Mode row, the card, the assistant's answer, the help banner);
//  - the decision estimate (exportOptions.ts `estimateExport`): the rule before the correction, exactly, for everything the app does by
//    itself (the encoder and its faster setting, the questions that hold an export: long, slow, execution_limit, the queue's admission,
//    the app's own restart). The correction reaching one of those changed the preset of an export nobody asked to change (F1) and held an
//    MCP export for a person to answer (F2).
// Every call of an estimate function and every read of a field that carries an estimate's time, in the app's source, is listed here by file
// with its count and the estimate it gets; so is every place that prints a time (`describeExportTime`). A new reader changes a count and
// fails until it has a row that says which estimate it reads and why. A reader that acts by itself reads the decision estimate, and its row
// names the test that checks the VALUE it decides with (its `proof`): a reader handed the other estimate under the same spelling
// (`choose(fullShown)` for `choose(full)`) changes no count, so only that test can catch it (round 2 of the review, S2). The live time left
// of a running export reads no estimate at all ({@link NO_ESTIMATE}).
// Two exceptions, both of art-daddy/artdaddy#255: where the Quality | Fast choice starts (exportEstimates.ts, exportStart.ts; art-daddy/
// backlog#609) reads the shown estimate, so what the window and a plain call decide and say is the time the export's card then expects; and a
// call's question about a long export needs the shown time to say so too, and says it, so a call is asked nothing the window, which shows that
// time, would not ask (exportQueue.ts `measurePreflight`). Their rows name their tests too.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

type Reads = "decision" | "shown" | "both" | "not an estimate";

/** The test that checks the value a reader decides with, by its file and its title as written; or why there is none. */
type Proof = { file: string; title: string } | { none: string };

/** The export's command and the encoder's settings are staging's when the shown estimate is longer (exportChoice.test.ts). */
const COMMAND_IS_STAGINGS: Proof = {
  file: "src/timeline/exportChoice.test.ts",
  title:
    "is staging's when this PC's other exports make the time a person reads longer (review of art-daddy/artdaddy#303, F1)",
};
/** An export the assistant asks for is admitted, unasked, as the rule before admitted it, and its record keeps the rule before's time. */
const ADMITTED_AS_BEFORE: Proof = {
  file: "src/timeline/exportQueue.decisionEstimate.test.ts",
  title:
    "is admitted with no question put before it starts, as the rule before admitted it, and is said to take this PC's time: %s",
};
/** The question before an export says the time a person reads where it only says the export is long, and calls it sure by sureOfKind. */
const QUESTION_SAYS_SHOWN: Proof = {
  file: "src/timeline/exportQueue.decisionEstimate.test.ts",
  title:
    "says the time a person reads elsewhere, and calls it sure only from three exports of its kind: %s",
};
/** A call is asked about a long export only where the shown time says so too, and is told that time (art-daddy/artdaddy#255). */
const HEADS_UP_NEEDS_SHOWN: Proof = {
  file: "src/timeline/exportItems.plainCall.test.ts",
  title:
    "asks a call about a long export only where the window's time is long too, and says that time, not the slowest run's (art-daddy/artdaddy#255, F1), %s",
};
/** The decision estimate is the rule before, number for number, over every shape of history (property). */
const DECISION_IS_RULE_BEFORE: Proof = {
  file: "src/timeline/estimatePace.test.ts",
  title:
    "keeps the rule before's sizes and memory, says how its time was made, and leaves what the app decides with to the rule before, number for number (property)",
};
const HELD_OFF: Proof = {
  none: "the new estimate (estimate_v2) is off in this build; where it is on, its time is both estimates",
};
/** A plain call asks, and says the time, by the card's corrected time: with the rule before's slowest run it would ask about a two-minute export and quote twenty minutes. */
const PLAIN_CALL_READS_THE_CARD: Proof = {
  file: "src/timeline/exportItems.plainCall.test.ts",
  title:
    "reads this PC's history as the export card does: the corrected time, not the slowest run, says whether it asks and what it quotes",
};

/** `<file> <function>` for a call, `<file> .<field>` for a read of a field. */
const READERS: Record<string, { count: number; reads: Reads; why: string; proof?: Proof }> = {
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
    proof: HELD_OFF,
  },
  "src/timeline/estimator.ts estimateExportFromHistory": {
    count: 2,
    reads: "decision",
    why: "the new estimate's measured range, from the rule before's matches",
    proof: HELD_OFF,
  },
  "src/timeline/estimateWords.ts describeExportTime": {
    count: 5,
    reads: "shown",
    why: "the new estimate's own lines (estimate_v2 and the PC check, off in this build), and the amber line before a heavy export, which nothing shows yet",
  },
  "src/timeline/exportChoice.ts decisionForDialog": {
    count: 3,
    reads: "decision",
    why: "the choice of the encoder and of the processor's faster setting (chooseEncoder), and whether the choice before the four threads differs (art-daddy/backlog#596)",
    proof: COMMAND_IS_STAGINGS,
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
    proof: COMMAND_IS_STAGINGS,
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
    proof: COMMAND_IS_STAGINGS,
  },
  "src/timeline/exportOptions.ts estimateExport": {
    count: 2,
    reads: "shown",
    why: "shownEstimate's base: its sizes and memory, and all of it with the correction off; and sureOfKind with the correction off, where the rule before's own flag says which times are sure, as it said",
  },
  "src/timeline/exportOptions.ts estimateExportFromHistory": {
    count: 4,
    reads: "decision",
    why: "the rule before (slowestEstimate, 3) and the learning rule that marks a time disproved (disproves, 1)",
    proof: DECISION_IS_RULE_BEFORE,
  },
  "src/timeline/exportOptions.ts guessExportSeconds": {
    count: 3,
    reads: "both",
    why: "the rule before's guess from the size where the PC has no export of the kind (slowestEstimate: decision); the time a person reads with no history, and the anchor that holds a rough time within FEW_EXPORTS_REACH times it (shownEstimate, pcCorrectedSeconds: shown)",
    proof: DECISION_IS_RULE_BEFORE,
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
    proof: DECISION_IS_RULE_BEFORE,
  },
  "src/timeline/exportQuestions.ts describeExportTime": {
    count: 2,
    reads: "both",
    why: "the time the question before an export says (exportQueue.ts measurePreflight's `seconds`): the shown one where it only says the export is long, else the check's (decision), called sure by sureOfKind; and the execution limit, a fixed figure",
    proof: QUESTION_SAYS_SHOWN,
  },
  "src/timeline/exportQueue.ts .decisionSeconds": {
    count: 1,
    reads: "decision",
    why: "the app's own restart: a route's length (exportRestart.ts `expectedSeconds`)",
    proof: ADMITTED_AS_BEFORE,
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
    proof: ADMITTED_AS_BEFORE,
  },
  "src/timeline/exportQueue.ts estimateOf": {
    count: 1,
    reads: "both",
    why: "the pre-start check: execution_limit, long and slow, the questions they raise and the queue's admission read the decision estimate; a call's long and slow need the shown one too (art-daddy/artdaddy#255)",
    proof: HEADS_UP_NEEDS_SHOWN,
  },
  "src/timeline/exportQueue.ts estimateRead": {
    count: 2,
    reads: "both",
    why: "estimateOf takes both estimates and, from the same reading, whether the question may say its time as sure (sureOfKind; the new estimate's own flag where it is on); the admission takes `shown` for the record's `expected` and the decision for `decisionSeconds`",
    proof: QUESTION_SAYS_SHOWN,
  },
  "src/timeline/exportQueue.ts shownEstimate": {
    count: 1,
    reads: "shown",
    why: "estimateRead's `shown`: the record's `expected` (the card, the assistant, the help banner) and a call's question about a long export",
  },
  "src/timeline/exportRestart.ts .expectedSeconds": {
    count: 2,
    reads: "decision",
    why: "the app's own restart: a route judged on its length (the record's `decisionSeconds`, whose one read this census holds)",
    proof: ADMITTED_AS_BEFORE,
  },
  "src/timeline/exportRoute.ts .fullSeconds": {
    count: 1,
    reads: "decision",
    why: "routeQuestionDue, whether a question holds an export: no caller yet. The window of art-daddy/artdaddy#255 decides by exportStart.ts, which reads the shown estimate",
    proof: {
      none: "no caller: the value the window and a plain call decide with is checked at exportEstimates.ts",
    },
  },
  "src/timeline/exportEstimates.ts estimateForDialog": {
    count: 2,
    reads: "shown",
    why: "Quality's and Fast's estimate for the rule of where the choice starts (exportStart.ts): the window's start, whether a plain call asks, and the times and figure they say, as the card will",
    proof: PLAIN_CALL_READS_THE_CARD,
  },
  "src/timeline/exportStart.ts describeExportTime": {
    count: 2,
    reads: "shown",
    why: "the window's line of both times and a 'choose' reply: the card's corrected time, the one the start was decided on",
    proof: PLAIN_CALL_READS_THE_CARD,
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
  "src/timeline/exportWords.ts describeExportTime": {
    count: 4,
    reads: "shown",
    why: "the card's and the assistant's expected time (describeExpected, the record's `expected`), the Mode row's two times, and the live time left, which reads no estimate (exportTimeLeft.ts)",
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
  "src/timeline/routeWords.ts describeExportTime": {
    count: 1,
    reads: "shown",
    why: "timeOf: the help banner's words for the expected time",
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

/** A call of one of the functions that make an estimate of an export's time, or print one (not its definition). */
const CALLS =
  /(?<!function )\b(estimateExport|shownEstimate|estimateForDialog|decisionForDialog|dialogEstimateBy|pcCorrectedSeconds|slowestEstimate|estimateExportFromHistory|guessExportSeconds|estimateRead|estimateOf|describeExportTime)\(/g;
/** A read of a field that carries an estimate's time on its way to a reader. */
const FIELDS = /\.(expected|decisionSeconds|expectedSeconds|fullSeconds|fastSeconds)\b/g;

/** What says a time about an export and reads no estimate: the live time left, from the pace of the export's own frames. */
const NO_ESTIMATE = ["src/timeline/exportTimeLeft.ts"];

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

  it("every reader that acts by itself names the test of the value it decides with, and that test is there (round 2 of the review, S2)", () => {
    const unproven = Object.entries(READERS).flatMap(([key, r]) => {
      if (r.reads !== "decision" && r.reads !== "both" && !r.proof) return [];
      if (!r.proof) return [`${key}: no proof`];
      if ("none" in r.proof) return r.proof.none.trim() ? [] : [`${key}: an empty reason`];
      const path = join(ROOT, r.proof.file);
      if (!existsSync(path)) return [`${key}: ${r.proof.file} is not there`];
      return readFileSync(path, "utf8").includes(r.proof.title)
        ? []
        : [`${key}: no test "${r.proof.title}" in ${r.proof.file}`];
    });
    expect(unproven).toEqual([]);
  });

  it("the live time left of a running export reads no estimate", () => {
    const readers = Object.keys(readersInSource());
    for (const file of NO_ESTIMATE) {
      expect(existsSync(join(ROOT, file)), file).toBe(true);
      expect(readers.filter((key) => key.startsWith(`${file} `))).toEqual([]);
    }
  });
});
