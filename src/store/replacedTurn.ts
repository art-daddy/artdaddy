// A turn a new message replaced. Nothing runs for it any more, so it ends here: it is no longer waiting, each call it
// never ran is answered as not run (the model sees the call and that it did not run, as it sees a refused one), and the
// reply says so once, in a note. A call that had been handed to its tool and never answered (Stop does not end a tool
// that ignores it) is answered as one that may have run, never as not run. The words the reply said before its calls
// stay with it. A turn a Restore Checkpoint or an undo takes back ends the same way, and so does one whose person is not
// the one signed in any more, its note and its answers to the model saying why.
import type { TranscriptPart } from "../api/types";
import { notRunAnswer, startedAnswer, type NotRunCause } from "../lib/stopped";
import type { Turn } from "./chatTranscript";

/** The code of the note on a reply whose calls a new message replaced: the reply draws it in its own words' type. */
export const NOT_RUN_NOTICE = "not_run";

/** The note on a reply whose calls a new message replaced. */
export function notRunNotice(count: number): string {
  return count === 1
    ? "You sent a new message, so I did not run this."
    : "You sent a new message, so I did not run these.";
}

/** The note on a reply whose calls a Restore Checkpoint (or an undo) took back before they ran. */
export function rewoundNotice(count: number): string {
  return count === 1
    ? "You went back to an earlier point in the chat, so I did not run this."
    : "You went back to an earlier point in the chat, so I did not run these.";
}

/** The note on a reply whose calls waited for one account's OK when another account signed in. */
export function otherAccountNotice(count: number): string {
  return count === 1
    ? "Another account signed in, so I did not run this."
    : "Another account signed in, so I did not run these.";
}

const NOTICE: Record<NotRunCause, (count: number) => string> = {
  new_message: notRunNotice,
  rewind: rewoundNotice,
  other_account: otherAccountNotice,
};

/** End a replaced turn: "done", with every call of `unrun` (the runner's tool_call parts of the calls that have not
 *  run) answered as not run and one note when any was, and every call of `started` (those handed to their tool that
 *  never answered) answered as one that may have run, without a note. A call the turn already answered is left as it
 *  is, and so is everything else the turn showed. A call the turn does not show yet comes after the words its round
 *  said before it (its `rationale`), as a text part: the person read them while the card waited, and the model is
 *  shown them once, never again on the call. `cause` is what ended the turn (a new message, a rewind, another account): the
 *  note and the model's answers both say it. Returns the call ids it answered as not run. */
export function closeReplaced(
  turn: Turn,
  unrun: readonly Record<string, unknown>[],
  started: readonly Record<string, unknown>[] = [],
  cause: NotRunCause = "new_message",
): { turn: Turn; notRun: string[] } {
  const notice = NOTICE[cause];
  const answered = new Set(
    turn.parts.filter((p) => p.kind === "tool_result").map((p) => String(p.call_id ?? "")),
  );
  const called = new Set(
    turn.parts.filter((p) => p.kind === "tool_call").map((p) => String(p.call_id ?? "")),
  );
  const added: TranscriptPart[] = [];
  /** Answer one call, unless it has no id or is answered already. */
  const answer = (call: Record<string, unknown>, result: Record<string, unknown>): boolean => {
    const id = String(call.call_id ?? "");
    if (!id || answered.has(id)) return false;
    answered.add(id);
    if (!called.has(id)) {
      called.add(id);
      const { rationale, ...asked } = call;
      if (typeof rationale === "string" && rationale.trim())
        added.push({ kind: "text", text: rationale });
      added.push({ ...asked, kind: "tool_call" });
    }
    // `kind` is written after the answer, as the chat writes every tool_result part.
    added.push({
      ...result,
      call_id: id,
      name: call.name,
      model_result: result,
      kind: "tool_result",
    });
    return true;
  };
  for (const call of started) answer(call, startedAnswer());
  const notRun: string[] = [];
  for (const call of unrun)
    if (answer(call, notRunAnswer(cause))) notRun.push(String(call.call_id));
  if (!added.length) return { turn: { ...turn, status: "done" }, notRun };
  // What an earlier attempt of the round showed before it stopped part-way and was paid for stays: the person read it
  // and paid for it, and a call that never ran is not an answer that takes its place (agent/compaction.ts,
  // isPaidPartial).
  const parts = [
    ...turn.parts,
    ...added,
    ...(notRun.length
      ? [{ kind: "notice", code: NOT_RUN_NOTICE, text: notice(notRun.length) }]
      : []),
  ];
  return { turn: { ...turn, status: "done", parts }, notRun };
}
