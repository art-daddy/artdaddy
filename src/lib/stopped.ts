// What the person's Stop does to a call that is still running.
//
// Stop is the person's own action, so a call it ends is not a call that went wrong: the chat must not say
// "Couldn't ...", the tool-failure numbers must not count it, and error reporting must not hear about it.
// A call that Stop ended answers STOPPED_ERROR, and the telemetry carries the same word next to the turn's
// `stopped` outcome. Tools that notice the abort return it themselves; the loop answers it for the ones
// that throw.

/** The one word a call answers when Stop ended it. */
export const STOPPED_ERROR = "cancelled";

/** The answer of a call that Stop ended. */
export function stoppedAnswer(): { ok: false; error: typeof STOPPED_ERROR } {
  return { ok: false, error: STOPPED_ERROR };
}

/** Whether a call's answer is the one Stop makes. */
export function isStoppedAnswer(answer: unknown): boolean {
  return (
    typeof answer === "object" &&
    answer !== null &&
    (answer as { error?: unknown }).error === STOPPED_ERROR
  );
}

/** Why a call never ran: the person sent a new message while it waited for their OK, went back to an earlier point in
 *  the chat (a Restore Checkpoint or an undo took its turn back), or another account signed in while it waited: an
 *  approval is only its own account's to give (src/api/sessionGate.ts). */
export type NotRunCause = "new_message" | "rewind" | "other_account";

const NOT_RUN_REASON: Record<NotRunCause, string> = {
  new_message:
    "the user sent a new message before this call ran; call it again if the new message still needs it",
  rewind:
    "the user went back to an earlier point in the chat before this call ran; call it again if it is still needed",
  other_account:
    "not approved: another account signed in before this call ran, so it did not run and nothing was spent; call it again if it is still needed",
};

/** The answer of a call that never ran because the person sent a new message, went back or another account signed in
 *  while it waited for their OK. It reads like a stopped call (the person's own action), and tells the model it was not run, why, and that it
 *  may be asked for again. */
export function notRunAnswer(cause: NotRunCause = "new_message"): {
  ok: false;
  error: typeof STOPPED_ERROR;
  not_run: true;
  reason: string;
} {
  return {
    ok: false,
    error: STOPPED_ERROR,
    not_run: true,
    reason: NOT_RUN_REASON[cause],
  };
}

/** Whether a call's answer says it never ran (see {@link notRunAnswer}). */
export function isNotRunAnswer(answer: unknown): boolean {
  return (
    typeof answer === "object" &&
    answer !== null &&
    (answer as { not_run?: unknown }).not_run === true
  );
}

/** The answer of a call that had been handed to its tool when its turn was replaced, and never answered: the person
 *  pressed Stop, the tool did not end with it, and a new message came. It reads like a stopped call (the person's own
 *  action), and tells the model the call may have run: never that it did not. */
export function startedAnswer(): {
  ok: false;
  error: typeof STOPPED_ERROR;
  may_have_run: true;
  reason: string;
} {
  return {
    ok: false,
    error: STOPPED_ERROR,
    may_have_run: true,
    reason:
      "this call had started when the turn ended and its result never came back: it may have run, taken effect and been charged; check before calling it again",
  };
}

/** Whether a call's answer says it had started and may have run (see {@link startedAnswer}). */
export function isStartedAnswer(answer: unknown): boolean {
  return (
    typeof answer === "object" &&
    answer !== null &&
    (answer as { may_have_run?: unknown }).may_have_run === true
  );
}

/** Whether what a tool threw is what being aborted looks like: an AbortError, or words that say so
 *  ("signal is aborted without reason", "The user aborted a request", "encode failed: cancelled").
 *  Only meaningful together with the turn's Stop flag: an abort nobody asked for is a failure. */
export function looksLikeAbort(thrown: unknown): boolean {
  if (
    typeof thrown === "object" &&
    thrown !== null &&
    (thrown as { name?: unknown }).name === "AbortError"
  )
    return true;
  const text = thrown instanceof Error ? thrown.message : String(thrown ?? "");
  return /abort|cancel/i.test(text);
}

/** Whether a call's answer is a failure that says it was aborted or cancelled: the marker itself, or the
 *  words an aborted request leaves behind ("signal is aborted without reason", "video_ask: The user
 *  aborted a request.", "encode for gemini failed: cancelled"). Most tools catch the abort themselves and
 *  answer this way, and the registry answers a thrown one the same way, so this is what Stop looks like
 *  where answers are recorded. Only meaningful together with the turn's Stop flag. */
export function isAbortFailure(answer: unknown): boolean {
  if (typeof answer !== "object" || answer === null) return false;
  const { ok, error } = answer as { ok?: unknown; error?: unknown };
  return ok !== true && typeof error === "string" && looksLikeAbort(error);
}
