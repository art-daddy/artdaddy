// A turn a new message replaced while it waited for the person's OK. Nothing runs for it any more, so it ends here:
// it is no longer waiting, each call it never ran is answered as not run (the model sees the call and that it did
// not run, as it sees a refused one), and the reply says so once, in a note.
import type { TranscriptPart } from "../api/types";
import { notRunAnswer } from "../lib/stopped";
import type { Turn } from "./chatTranscript";

/** The note on a reply whose calls a new message replaced. */
export function notRunNotice(count: number): string {
  return count === 1
    ? "You sent a new message, so I did not run this."
    : "You sent a new message, so I did not run these.";
}

/** End a replaced turn: "done", with every call of `unrun` (the runner's tool_call parts of the calls that have not
 *  run) answered as not run, and one note when any was. A call the turn already answered is left as it is, and so is
 *  everything else the turn showed. Returns the call ids it answered. */
export function closeReplaced(
  turn: Turn,
  unrun: readonly Record<string, unknown>[],
): { turn: Turn; notRun: string[] } {
  const answered = new Set(
    turn.parts.filter((p) => p.kind === "tool_result").map((p) => String(p.call_id ?? "")),
  );
  const called = new Set(
    turn.parts.filter((p) => p.kind === "tool_call").map((p) => String(p.call_id ?? "")),
  );
  const added: TranscriptPart[] = [];
  const notRun: string[] = [];
  for (const call of unrun) {
    const id = String(call.call_id ?? "");
    if (!id || answered.has(id) || notRun.includes(id)) continue;
    const answer = notRunAnswer();
    if (!called.has(id)) added.push({ ...call, kind: "tool_call" });
    // `kind` is written after the answer, as the chat writes every tool_result part.
    added.push({
      ...answer,
      call_id: id,
      name: call.name,
      model_result: answer,
      kind: "tool_result",
    });
    notRun.push(id);
  }
  if (!notRun.length) return { turn: { ...turn, status: "done" }, notRun };
  // What an earlier attempt of the round showed before it stopped part-way and was paid for stays: the person read it
  // and paid for it, and a call that never ran is not an answer that takes its place (agent/compaction.ts,
  // isPaidPartial).
  const parts = [
    ...turn.parts,
    ...added,
    { kind: "notice", code: "not_run", text: notRunNotice(notRun.length) },
  ];
  return { turn: { ...turn, status: "done", parts }, notRun };
}
