// A reply the server cut at the length limit for one reply, and the text a round showed before something other than an
// answer ended it (art-daddy/Akaru#70; art-daddy/backlog#627, art-daddy/backlog#628).

/** The `finish_reason` of a text round whose reply the server cut at the length limit for one reply, once its own
 *  continuations were spent. An older server never sends it: every text round of its is taken as a whole answer. */
export const CUT_AT_CAP = "max_output_tokens";

/** The line under a reply cut at its length limit. Its words are the owner's choice (art-daddy/backlog#627): they live
 *  here and nowhere else. */
export const CUT_LINE =
  "This reply was cut short: it reached the length limit for one reply. Send a message to carry on.";

/** A reply the server cut at its length limit: the turn's answer, but not all of it. It takes the place of nothing the
 *  turn kept from an earlier attempt of its round (store/chat.ts): only a whole answer does. */
export function isCappedReply(part: { kind?: unknown; finish_reason?: unknown }): boolean {
  return part.kind === "text" && part.finish_reason === CUT_AT_CAP;
}

// Held beside the error, never on it: the words are the person's reply, and an error may be reported.
const shown = new WeakMap<object, string>();

/** `error`, with the text the server says its round showed before the error ended it (a credit refusal part-way). */
export function withShownText<E extends object>(error: E, text: unknown): E {
  if (typeof text === "string" && text.trim()) shown.set(error, text);
  return error;
}

/** The text the server said a failed round showed: "" when it said none (an older server), or nothing. */
export function shownTextOf(error: unknown): string {
  return (typeof error === "object" && error !== null && shown.get(error)) || "";
}
