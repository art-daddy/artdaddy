import baseConfig from "./vitest.config";
import { defineConfig, mergeConfig } from "vitest/config";

// The vitest config of the weekly mutation run (stryker.ci.mjs). Stryker stops before the first mutant if ANY test
// fails in its first pass, and that pass runs every test that imports the shard's files, in one thread, against source
// files it has rewritten to hold every mutant. So a test that cannot pass there would stop the whole report: it is left
// out here, with its reason, once it has been seen failing in that pass. The normal `vitest run` lane and the pre-push
// hook do not use this file; they still run every test.
//
// What may be left out:
//   - a test whose verdict is the TEXT of a source file the run rewrites (a guard that scans the code): there it reads
//     Stryker's rewrite, not our code. Every mutant sits in that text at once and is switched on while the tests run,
//     so the text is the same whichever mutant is on: a test that judges only the text cannot kill a mutant;
//   - a test that only times the code: instrumented, the code is several times slower whichever mutant is on, so the
//     time says nothing about the mutant;
//   - a test that keeps its worker busy for over a minute without a pause: a vitest worker must answer its runner
//     within 60 s (a fixed limit), or the run reports an error outside any test, which also stops the first pass;
//   - a qualification run at full scale, which takes minutes once the code is instrumented.
// A whole file goes in EXCLUDED_FILES. One test of a file whose other tests the run needs goes in SKIPPED_TESTS, by its
// describe names and its own name as Stryker prints them, joined by " > "; scripts/ci/mutationSkipSetup.mjs reports it
// skipped before its body runs. scripts/ci/mutationExclusions.test.mjs fails if an entry stops naming a file or a test,
// or if anything else is left out.

declare module "vitest" {
  export interface ProvidedContext {
    mutationSkips: Record<string, Record<string, string>>;
  }
}

/** Test files the mutation run leaves out: the path from the repository root, and why. */
export const EXCLUDED_FILES: Record<string, string> = {
  "src/agent/loop.integration.test.ts":
    "expects add_track to hit the approval gate, but needsApproval() gates only paid, external and destructive tools: a red test outside the mutation scope; delete this entry once that is resolved",
};

/** Single tests the mutation run skips: file, then "describe > ... > test", then why. */
export const SKIPPED_TESTS: Record<string, Record<string, string>> = {
  "src/agent/autoRetry.test.ts": {
    "every code of the app's own errors is decided (conformance) > reads the app's error classes, not nothing":
      "parses the error classes out of the text of src, which the run rewrites (a shard holds src/api and src/tools), so codes are missing",
    "every code of the app's own errors is decided (conformance) > lists only codes the app's error classes write, and none it never tries again":
      "compares its list with the codes parsed out of the rewritten text of src, where it cannot find them",
    "every code of the app's own errors is decided (conformance) > knows every error class whose code is set when it is made":
      "lists the error classes of the text of src that set their code from a value, and Stryker's rewrite turns written codes into values",
  },
  "src/api/sendBoundary.test.ts": {
    "the way out for a request of an account > is asked for as whoever is signed in now only where listed, and every later send names whose work it is":
      "parses the calls in the text of src, where Stryker's rewrite wraps their arguments, so a call that names its work reads as one that does not",
  },
  "src/components/toolCardWords.test.tsx": {
    "a failed tool's card > says nothing the reply tells the model, for every reply the app can write":
      "reads every string in the text of src, where Stryker's rewrite holds each mutant's own copy, so it finds replies the app cannot write",
    "the directions a card stops at (lib/forTheModel.ts) > are each words the app writes, and more than a word or two of them":
      "looks for each direction among the strings in the text of src, which the run rewrites, and does not find them there",
  },
  "src/eval/scenarios.gap_languages.test.ts": {
    "the app's words for a generation that landed, sent as a follow-up > are the words the app sends when it wakes the chat":
      "looks for the voiceover and music bed labels in the text of src/tools/audio.ts, which the tools shard rewrites, and does not find them there; its other check, the wake words, runs no code the run mutates (src/store/chat.ts, src/eval)",
  },
  "src/timeline/chipTest.test.ts": {
    "the words a chip test can say are words a report may carry, and words the memory can keep > reads the type it guards (a parse that found nothing would pass everything below)":
      "parses the ChipTestResult type out of the text of src/timeline/chipTest.ts, which the timeline shard rewrites, and finds nothing there",
  },
  "src/timeline/exportChoiceWords.guard.test.ts": {
    "T16 (1) every D2 text is written once, in the words file > leaves no text in the words file that this guard has not been told about":
      "lists the string literals in the text of src/timeline/exportChoiceWords.ts, where the timeline shard's rewrite adds strings of its own",
  },
  "src/timeline/exportFailure.conformance.test.tsx": {
    "every text the app itself ends an export with > has the reason its words name, and no other":
      "reads every text in src/timeline/render.ts, exportQueue.ts and exportItems.ts, where the timeline shard's rewrite adds strings of its own",
  },
  "src/timeline/leanWindows.test.ts": {
    "opacityWindow > gives null rather than a window of 400 characters or more":
      "two timelines of 50,000 frames in one go keep the worker busy for a minute once instrumented (57 s on a laptop), at the worker's fixed 60 s limit",
  },
  "src/timeline/render.test.ts": {
    "combined-workload preparation > prepares two hours of 4K60 with5000clips and16simultaneous sources inside native receipt bounds":
      "a qualification run at full scale (5,000 clips, two hours of 4K60): instrumented, it ran past its own 120 s limit, and it would cost minutes for every mutant it covers",
  },
  "src/tools/mediaGc.deleteSites.conformance.test.ts": {
    "every delete that relies on 'nothing names this file' > every removal call in src is classified, and each that judges what the project names asks projectReferences and runs below":
      "counts the `.remove(` calls in the text of every file under src, which the tools shards rewrite (Stryker's rewrite holds every mutant's own copy of a call), so the counts are not ours; its other tests run each delete against a damaged project and are kept",
  },
  "src/tools/speechModelRun.test.ts": {
    "where the engine is started > is one place, and that place checks the model file's path before it spawns anything":
      "matches the text of the files under src/tools, which the tools shard rewrites, so it finds no engine start there",
  },
  "src/tools/speechLeadingQuiet.test.ts": {
    "what the detector must always do, for any seed and any length > answers for the first 30 seconds only: nothing appended after them can change it":
      "its 30 runs over 30 s of audio keep the worker busy for over a minute once instrumented, past the worker's fixed 60 s limit",
  },
  "src/tools/whisperFacts.test.ts": {
    "the maker of the graphics chip a run used > megabytes of log > is read in a fraction of a second: one line of spaces":
      "times the reader (under 2 s for 5 MB) and checks nothing it reads: instrumented, it took 4.8 s on a laptop",
    "the maker of the graphics chip a run used > megabytes of log > is read in a fraction of a second: blank lines":
      "times the reader (under 2 s for 5 MB) and checks nothing it reads: instrumented, it took 14.8 s on a laptop",
    "the maker of the graphics chip a run used > megabytes of log > is read in a fraction of a second: spaces and tabs, then a device line":
      "times the reader (under 2 s for 5 MB) and checks nothing it reads: instrumented, it took 5.4 s on a laptop",
  },
};

export default mergeConfig(
  baseConfig,
  defineConfig({
    test: {
      exclude: Object.keys(EXCLUDED_FILES),
      setupFiles: ["./scripts/ci/mutationSkipSetup.mjs"],
      provide: { mutationSkips: SKIPPED_TESTS },
      // The code runs instrumented and the first pass runs the tests in one thread, so a test that takes seconds in
      // the unit lane can take a minute here, and more on a slower runner. A test that hangs still fails, only later;
      // a mutant that hangs is stopped by Stryker's own limit for it.
      testTimeout: 300_000,
      hookTimeout: 300_000,
    },
  }),
);
