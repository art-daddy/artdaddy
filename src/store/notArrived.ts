// The files a person tried to attach or import that did not come through, kept until their next message (art-daddy/backlog#1043).
// A refused drop or a failed import is shown to the person, but the message they sent next said nothing of it, and an agent
// asked to place "the clip I just attached" took one already in the library for it. Every door a person brings a file in by
// notes here what it refused or could not bring in (lib/upload.ts, store/documentReader.ts), and the person's next message
// takes the list (store/chat.ts), so the agent is told by name what did not come. By the file's own name only, never its
// folders (art-daddy/backlog#80). In memory: a file brought in since is crossed off, and a note older than
// NOT_ARRIVED_TTL_MS is dropped, as no message was sent about it.
import { attachmentRef } from "../agent/attachmentRef";

/** How long a file that did not come through is still told with the person's next message. */
export const NOT_ARRIVED_TTL_MS = 30 * 60_000;

interface Missing {
  name: string;
  at: number;
}

const byProject = new Map<string, Missing[]>();

const namesOf = (files: readonly string[]): string[] =>
  files.map((f) => attachmentRef(f.replace(/[\\/]+$/, ""))).filter((n): n is string => !!n);

/** `files` (paths or names) were refused or failed for `projectId`. Nothing is kept for no project (the start screen). */
export function noteNotArrived(
  projectId: string,
  files: readonly string[],
  now = Date.now(),
): void {
  const names = namesOf(files);
  if (!projectId || !names.length) return;
  const kept = (byProject.get(projectId) ?? []).filter((m) => !names.includes(m.name));
  byProject.set(projectId, [...kept, ...names.map((name) => ({ name, at: now }))]);
}

/** `files` came through for `projectId`, or are being brought in again: none of them is told as missing. */
export function noteArrived(projectId: string, files: readonly string[]): void {
  const names = namesOf(files);
  const list = byProject.get(projectId);
  if (!list || !names.length) return;
  const kept = list.filter((m) => !names.includes(m.name));
  if (kept.length) byProject.set(projectId, kept);
  else byProject.delete(projectId);
}

/** The names to tell with the message being sent for `projectId`, oldest first, and the list emptied. */
export function takeNotArrived(projectId: string, now = Date.now()): string[] {
  const list = byProject.get(projectId) ?? [];
  byProject.delete(projectId);
  return list.filter((m) => now - m.at <= NOT_ARRIVED_TTL_MS).map((m) => m.name);
}

/** Tests only: nothing noted. */
export function resetNotArrived(): void {
  byProject.clear();
}
