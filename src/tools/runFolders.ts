// The folder one execution of a tool writes its output into (import.ts prepareOwnedOutput), and which of them a call
// of this app is still using. The execution removes its folder on every way it ends; the close-time cache sweep
// (mediaGc.ts) removes one nothing holds and nothing names, because a crash ends no execution properly.
import { joinPath } from "./store";

/** `run-<id>`: the folder one execution of a tool writes its output into. */
export function isRunFolderName(name: string): boolean {
  return /^run-[0-9a-z]+$/.test(name);
}

const held = new Set<string>();

/** A call of this app is using `folder` from now until it lets go. */
export function holdRunFolder(folder: string): void {
  held.add(joinPath(folder));
}

export function releaseRunFolder(folder: string): void {
  held.delete(joinPath(folder));
}

/** Whether a call of this app is still using `folder`. */
export function runFolderHeld(folder: string): boolean {
  return held.has(joinPath(folder));
}
