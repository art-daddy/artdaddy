// The assistant pane exists before any project does. What the user types there has to survive
// the navigation into the project it creates, or their first sentence is thrown away.
//
// It carries the footage the person chose on the start screen too. It cannot be imported before the project is
// open (an import needs the open project's store), so the chat does that first and sends the prompt only once
// the footage is in, with it attached (T-30).
//
// It goes out by itself only for the account and the server it was given under (src/api/identity.ts). The editor can
// open before its saved sign-in is confirmed (art-daddy/backlog#224), so a prompt can be given while the check is out;
// if the sign-in is refused instead, whoever signs in next may be someone else. A prompt given before a sign-out, a
// sign-in, a refused session or a change of server waits in the box for the person to send it.
import { identityEpoch } from "../api/identity";

/** A file chosen on the start screen: a path on disk (desktop: it is linked in place, never copied) or the file
 *  itself (the web build). */
export type Footage = { name: string; path: string } | { name: string; file: File };

interface Pending {
  projectId: string;
  text: string;
  footage: Footage[];
  /** Who the app acted for when Start was pressed (src/api/identity.ts). */
  identity: number;
}

let pending: Pending | null = null;

/** `identity` is who the app acted for when the person pressed Start. Read it before the project is made: making one takes a
 *  while, and someone else can have signed in by the time it is there. */
export function setFirstPrompt(
  projectId: string,
  text: string,
  footage: readonly Footage[] = [],
  identity: number = identityEpoch(),
): void {
  const message = text.trim();
  pending =
    projectId && message
      ? { projectId, text: message, footage: [...footage], identity }
      : null;
}

export function peekFirstPrompt(projectId: string): string | null {
  return pending?.projectId === projectId ? pending.text : null;
}

/** The footage still waiting to be brought into the project. */
export function peekFirstFootage(projectId: string): Footage[] {
  return pending?.projectId === projectId ? [...pending.footage] : [];
}

/** The footage, once: it leaves the pending prompt (whose text stays), so it is imported once however often
 *  the chat renders. */
export function takeFirstFootage(projectId: string): Footage[] {
  if (pending?.projectId !== projectId) return [];
  const { footage } = pending;
  pending.footage = [];
  return footage;
}

export function discardFirstPrompt(projectId: string): void {
  if (pending?.projectId === projectId) pending = null;
}

/** Read once — a second mount (or a later project) must not inherit it. Null as well once the account or the server
 *  may have changed since it was given: it is not sent by itself then, and its words stay in the box, where the chat
 *  put them (peekFirstPrompt), for the person to send. */
export function takeFirstPrompt(projectId: string): string | null {
  const text = peekFirstPrompt(projectId);
  const sameIdentity = text !== null && pending?.identity === identityEpoch();
  discardFirstPrompt(projectId);
  return sameIdentity ? text : null;
}
