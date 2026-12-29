// What the chat keeps of an approval card while it waits, so that after the app or the project closes the turn can say
// what was waiting (art-daddy/backlog#738). For display only: it holds the card's own words (the action, and the price
// once the card showed one), never a call, so nothing can run from it. A card is not brought back after a reopen; the
// person's next message starts a new round, and the assistant asks again there if it still needs to. The turn says it
// only where the project's own committed close sealed the note (shownNote); otherwise it says only that it was cut short.
import type { PendingApproval } from "../api/types";
import { creditsText, describeApproval } from "../components/approvalCopy";

export interface ApprovalNote {
  v: 1;
  /** The turn that was waiting. */
  turn: string;
  /** Each call the card asked about (its id), worded as the card worded it. `estimate`: its price was one it can cost more
   *  than ("About", not "Up to"). */
  calls: { id: string; label: string; credits?: number; estimate?: true }[];
  /** The project whose close put the card down, written only once that close was committed (sealedNote): from then on
   *  nothing can run the calls listed. Absent while the card waits, and on every note saved before such a close. */
  closedIn?: string;
}

/** The note for the calls a card asks about, with the card's label for each. */
export function approvalNote(turn: string, calls: readonly PendingApproval[]): ApprovalNote {
  return {
    v: 1,
    turn,
    calls: calls.map((c) => ({
      id: c.call_id,
      label: describeApproval(c.name, c.arguments)?.action ?? c.name,
    })),
  };
}

/** The note with the price the card showed for one of its calls; the same note when that changes nothing. */
export function withPrice(
  note: ApprovalNote,
  id: string,
  credits: number,
  estimate = false,
): ApprovalNote {
  if (!Number.isFinite(credits) || credits < 0) return note;
  const changed = (c: ApprovalNote["calls"][number]): boolean =>
    c.id === id && (c.credits !== credits || Boolean(c.estimate) !== estimate);
  if (!note.calls.some(changed)) return note;
  return {
    ...note,
    calls: note.calls.map((c) =>
      c.id === id ? { id, label: c.label, credits, ...(estimate ? { estimate: true } : {}) } : c,
    ),
  };
}

/** The note without the given calls (each answered, so no longer waiting); null when no call is left, and the same note
 *  when none of them was in it. */
export function withoutCalls(note: ApprovalNote, ids: readonly string[]): ApprovalNote | null {
  const calls = note.calls.filter((c) => !ids.includes(c.id));
  if (calls.length === note.calls.length) return note;
  return calls.length ? { ...note, calls } : null;
}

/** The note with one call of an earlier note back in it, as the earlier note worded it and where the card listed it: an
 *  answer whose call could not be taken off the saved chat leaves that call waiting. Every other call keeps what the
 *  note says of it now. */
export function withCallBack(
  note: ApprovalNote | null,
  earlier: ApprovalNote,
  id: string,
): ApprovalNote | null {
  const at = earlier.calls.findIndex((c) => c.id === id);
  if (at < 0) return note;
  const entry = earlier.calls[at];
  if (!note) return { ...earlier, calls: [entry] };
  if (note.turn !== earlier.turn || note.calls.some((c) => c.id === id)) return note;
  const before = new Set(earlier.calls.slice(0, at).map((c) => c.id));
  const after = note.calls.findIndex((c) => !before.has(c.id));
  const calls = [...note.calls];
  calls.splice(after < 0 ? calls.length : after, 0, entry);
  return { ...note, calls };
}

/** The note as a committed close leaves it (project/documentRegistry.ts dispose, through store/chat.ts sealNote): the
 *  close retired the turn whose card it was, so the calls it lists did not run and never can. */
export function sealedNote(note: ApprovalNote, project: string): ApprovalNote {
  return { ...note, closedIn: project };
}

/** The one place that decides whether a reopened turn says what its card was waiting for: only for a note the committed
 *  close of this same project sealed, and only while no other open copy of the project is known. Anything not proven
 *  that way (a note saved while its card could still be answered, whatever happened to it since; a note copied into
 *  another project; a project another copy may hold) gives null, and the turn says only that it was cut short. */
export function shownNote(
  note: ApprovalNote | null,
  at: { project: string | null; heldElsewhere: boolean },
): ApprovalNote | null {
  if (!note || !at.project || note.closedIn !== at.project || at.heldElsewhere) return null;
  return note;
}

/** A note read back from a chat file, or null when it is not one this build writes: the turn then says only that it was
 *  cut short. Only the fields above are kept. */
export function readApprovalNote(v: unknown): ApprovalNote | null {
  if (!v || typeof v !== "object") return null;
  const { v: version, turn, calls, closedIn } = v as Record<string, unknown>;
  if (version !== 1 || typeof turn !== "string" || !turn) return null;
  if (closedIn !== undefined && (typeof closedIn !== "string" || !closedIn)) return null;
  if (!Array.isArray(calls) || calls.length === 0) return null;
  const read: ApprovalNote["calls"] = [];
  for (const c of calls as unknown[]) {
    if (!c || typeof c !== "object") return null;
    const { id, label, credits, estimate } = c as Record<string, unknown>;
    if (typeof id !== "string" || !id || typeof label !== "string" || !label.trim()) return null;
    if (credits === undefined) read.push({ id, label });
    else if (typeof credits === "number" && Number.isFinite(credits) && credits >= 0)
      read.push({ id, label, credits, ...(estimate === true ? { estimate } : {}) });
    else return null;
  }
  return closedIn === undefined
    ? { v: 1, turn, calls: read }
    : { v: 1, turn, calls: read, closedIn };
}

/** What a turn says when the app or the project closed while its card waited: what the card asked, and that it did
 *  not run. */
export function waitedLine(note: ApprovalNote): string {
  const asked = note.calls
    .map((c) =>
      c.credits === undefined
        ? c.label
        : `${c.label} (${c.estimate ? "about" : "up to"} ${creditsText(c.credits)})`,
    )
    .join("; ");
  const ran =
    note.calls.length === 1
      ? "It did not run, and nothing was charged for it."
      : "They did not run, and nothing was charged for them.";
  return `The app closed or the project was switched while this reply was waiting for your approval: ${asked}. ${ran} Send a message to carry on.`;
}
