// What the chat keeps of an approval card while it waits, so that after the app or the project closes the turn can say
// what was waiting (art-daddy/backlog#738). For display only: it holds the card's own words (the action, and the price
// once the card showed one), never a call, so nothing can run from it. A card is not brought back after a reopen; the
// person's next message starts a new round, and the assistant asks again there if it still needs to.
import type { PendingApproval } from "../api/types";
import { creditsText, describeApproval } from "../components/approvalCopy";

export interface ApprovalNote {
  v: 1;
  /** The turn that was waiting. */
  turn: string;
  /** Each call the card asked about (its id), worded as the card worded it. */
  calls: { id: string; label: string; credits?: number }[];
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
export function withPrice(note: ApprovalNote, id: string, credits: number): ApprovalNote {
  if (!Number.isFinite(credits) || credits < 0) return note;
  if (!note.calls.some((c) => c.id === id && c.credits !== credits)) return note;
  return { ...note, calls: note.calls.map((c) => (c.id === id ? { ...c, credits } : c)) };
}

/** A note read back from a chat file, or null when it is not one this build writes: the turn then says only that it was
 *  cut short. Only the fields above are kept. */
export function readApprovalNote(v: unknown): ApprovalNote | null {
  if (!v || typeof v !== "object") return null;
  const { v: version, turn, calls } = v as Record<string, unknown>;
  if (version !== 1 || typeof turn !== "string" || !turn) return null;
  if (!Array.isArray(calls) || calls.length === 0) return null;
  const read: ApprovalNote["calls"] = [];
  for (const c of calls as unknown[]) {
    if (!c || typeof c !== "object") return null;
    const { id, label, credits } = c as Record<string, unknown>;
    if (typeof id !== "string" || !id || typeof label !== "string" || !label.trim()) return null;
    if (credits === undefined) read.push({ id, label });
    else if (typeof credits === "number" && Number.isFinite(credits) && credits >= 0)
      read.push({ id, label, credits });
    else return null;
  }
  return { v: 1, turn, calls: read };
}

/** What a turn says when the app or the project closed while its card waited: what the card asked, and that it did
 *  not run. */
export function waitedLine(note: ApprovalNote): string {
  const asked = note.calls
    .map((c) =>
      c.credits === undefined ? c.label : `${c.label} (up to ${creditsText(c.credits)})`,
    )
    .join("; ");
  const ran =
    note.calls.length === 1
      ? "It did not run, and nothing was charged for it."
      : "They did not run, and nothing was charged for them.";
  return `The app closed or the project was switched while this reply was waiting for your approval: ${asked}. ${ran} Send a message to carry on.`;
}
