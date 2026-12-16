// A check of how the attention lane reports a row that fails for art-daddy/backlog#373 (bug373.mjs). Traces are what a
// row recorded: the first two are the real ones (round 1 of art-daddy/backlog#462, runs on the real app, both runs
// alike), the rest are failures that have nothing to do with the issue and must stay ordinary failures.
//
//   node e2e/desktop/attention/bug373.check.mjs
//
// Starts nothing. Exit code 1 when a trace is reported the wrong way.
import {
  BUG_373,
  classify,
  earlyWithdrawalOnSecondQuestion,
  nothingLeftAfterEarlyWithdrawal,
} from "./bug373.mjs";

let failed = 0;
function expectRow(name, got, want) {
  const ok = got === want;
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}: ${got}${ok ? "" : ` (wanted ${want})`}`);
}

const boxRow = (trace) =>
  classify({
    ok: false,
    bug: BUG_373,
    signature: earlyWithdrawalOnSecondQuestion({ outcomesWhileOpen: trace.outcomes, ...trace }),
  });
const returnRow = (trace, ok = false) =>
  classify({ ok, bug: BUG_373, signature: nothingLeftAfterEarlyWithdrawal(trace) });

// A second question arrives while the flash is on: the window stays behind, is never activated.
const base = {
  setupOk: true,
  boxSeen: true,
  inFront: false,
  frontDuring: false,
  activations: 0,
};

// The real #373 trace (runs green-run1 and green-run2): reported as expected.
expectRow(
  "real trace, box over the confirm (already_asked, withdrawn)",
  boxRow({ ...base, outcomes: ["already_asked", "withdrawn"] }),
  "xfail",
);
expectRow(
  "real trace, return after the early withdrawal (nothing left to take back)",
  returnRow({ earlyWithdrawalSeen: true, outcomes: [] }),
  "xfail",
);

// The reviewer's traces (gpt-6.1-sol, round 1 review): no #373 signature, so ordinary failures.
expectRow(
  'reviewer: ["requested"] during the second question',
  boxRow({ ...base, outcomes: ["requested"] }),
  "fail",
);
expectRow(
  "reviewer: [] after returning, no early withdrawal seen",
  returnRow({ earlyWithdrawalSeen: false, outcomes: [] }),
  "fail",
);

// Other failures that must not hide behind the mark.
expectRow("second question: no outcome at all", boxRow({ ...base, outcomes: [] }), "fail");
expectRow(
  "second question: a duplicate request after the early withdrawal",
  boxRow({ ...base, outcomes: ["already_asked", "withdrawn", "requested"] }),
  "fail",
);
expectRow(
  "second question: asked again instead of already_asked, then withdrawn",
  boxRow({ ...base, outcomes: ["requested", "withdrawn"] }),
  "fail",
);
expectRow(
  "second question: withdrawn with no second question recorded before it",
  boxRow({ ...base, outcomes: ["withdrawn"] }),
  "fail",
);
expectRow(
  "second question: the call ended (a different path)",
  boxRow({ ...base, outcomes: ["already_asked", "ended"] }),
  "fail",
);
expectRow(
  "second question: the window was activated (the person came back, a withdrawal is right)",
  boxRow({ ...base, activations: 1, outcomes: ["already_asked", "withdrawn"] }),
  "fail",
);
expectRow(
  "second question: the window was in front while the second question was open",
  boxRow({ ...base, frontDuring: true, outcomes: ["already_asked", "withdrawn"] }),
  "fail",
);
expectRow(
  "second question: the set-up failed (the confirm was not asked)",
  boxRow({ ...base, setupOk: false, outcomes: ["already_asked", "withdrawn"] }),
  "fail",
);
expectRow(
  "second question: the box never opened",
  boxRow({ ...base, boxSeen: false, outcomes: ["already_asked", "withdrawn"] }),
  "fail",
);
expectRow(
  "second question: the request went only after the box was closed",
  boxRow({
    ...base,
    outcomesWhileOpen: ["already_asked"],
    outcomes: ["already_asked", "withdrawn"],
  }),
  "fail",
);
expectRow(
  "return: a duplicate request recorded on return after the early withdrawal",
  returnRow({ earlyWithdrawalSeen: true, outcomes: ["requested"] }),
  "fail",
);
expectRow(
  "return: no withdrawal on return and no early withdrawal either (request left standing)",
  returnRow({ earlyWithdrawalSeen: false, outcomes: ["already_asked"] }),
  "fail",
);

// A marked row that passes means the bug is gone: the run fails so that the mark is removed.
expectRow(
  "a marked row that passes (the bug is gone)",
  returnRow({ earlyWithdrawalSeen: false, outcomes: ["withdrawn"] }, true),
  "xpass",
);
expectRow("an unmarked failing row", classify({ ok: false, bug: null, signature: true }), "fail");
expectRow("an unmarked passing row", classify({ ok: true, bug: null, signature: false }), "pass");

process.exit(failed ? 1 : 0);
