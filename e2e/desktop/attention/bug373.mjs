// What art-daddy/backlog#373 looks like in a row's recorded trace, so that a row is an expected failure (XFAIL) only
// when it failed THAT way. The issue's signature: a second question arrives while the taskbar is already flashing, and
// the app records `withdrawn` (or `in_front`) with no window activation and no input: the request is taken back early
// and the flash stops by itself. Any other failure (a duplicate request, a missing withdrawal on return with no early
// withdrawal seen, a set-up that failed, the window brought forward) is an ordinary failure.

export const BUG_373 =
  "art-daddy/backlog#373: The taskbar flash can stop by itself when a second question arrives mid-flash";

const SECOND_QUESTION_OUTCOMES = new Set(["already_asked", "in_front"]);

/** The row "a box of the system's own over the confirm": the early withdrawal while the second question arrived.
 *  `setupOk`: the confirm was asked and the shell heard the flash (the row before passed). `boxSeen`: the second
 *  question did open. `frontDuring` and `outcomesWhileOpen`: whether the window was in front, and what the app had
 *  recorded, while that box was still open and unanswered. `outcomes`: everything recorded during the row.
 *  `activations`: the shell's count of the app's window being activated while that box was open (closing the box hands
 *  the window the activation back, which is not what the issue saw). */
export function earlyWithdrawalOnSecondQuestion({
  setupOk,
  boxSeen,
  inFront,
  frontDuring,
  activations,
  outcomesWhileOpen,
  outcomes,
}) {
  if (!(setupOk === true && boxSeen === true && inFront === false)) return false;
  if (frontDuring !== false || activations !== 0) return false;
  if (!Array.isArray(outcomes) || !Array.isArray(outcomesWhileOpen)) return false;
  // Nothing else may have been recorded: a "requested" is a duplicate request, "ended" a different path.
  if (!outcomes.every((o) => o === "withdrawn" || SECOND_QUESTION_OUTCOMES.has(o))) return false;
  // The request went while the box was open, after the second question was seen: not when the box was closed.
  const withdrawnAt = outcomesWhileOpen.indexOf("withdrawn");
  if (withdrawnAt < 0) return false;
  return outcomesWhileOpen.slice(0, withdrawnAt).some((o) => SECOND_QUESTION_OUTCOMES.has(o));
}

/** The row "the person comes back": nothing is left to take back only because the early withdrawal was seen. */
export function nothingLeftAfterEarlyWithdrawal({ earlyWithdrawalSeen, outcomes }) {
  return earlyWithdrawalSeen === true && Array.isArray(outcomes) && outcomes.length === 0;
}

/** How a row is reported. `bug` marks a row that fails for an open bug; `signature` says whether the failed row's
 *  trace shows that bug. A passing marked row is "xpass" (the bug is gone: remove the mark and fail the run); a failing
 *  marked row is "xfail" only with the signature, else an ordinary "fail". */
export function classify({ ok, bug, signature }) {
  if (!bug) return ok ? "pass" : "fail";
  if (ok) return "xpass";
  return signature === true ? "xfail" : "fail";
}
