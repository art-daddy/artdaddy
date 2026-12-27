// Derived media (poster / proxy) is produced in the BACKGROUND, seconds to minutes after the
// asset itself appears. A thumbnail that mounted before that finished resolved once, found
// nothing, and had no way to learn otherwise — so a generated clip kept its placeholder for
// the rest of the session while a perfectly good poster sat on disk beside it. Refreshing the
// library did not help either: the tiles are keyed by path, so they stay mounted and never
// re-run the lookup.
//
// The news names its file, so a listener looks again only for its own. When it did not, every tile without a picture
// looked again at every finished picture, and a big import read the whole library file files x tiles times
// (art-daddy/backlog#740).
import { sourceFile } from "./proxyPaths";

// One name, exported, because a producer and a consumer that spell an event differently fail
// silently and look exactly like this bug.
const MEDIA_DERIVED = "artdaddy:media-derived";

/** One file to look at again, by each name a listener may hold it under. */
export interface MediaDerived {
  /** The file as its library row holds it: `library/<id>.<ext>`, or the absolute path of a linked file. */
  source: string;
  /** The same in the one spelling to compare by ({@link sourceFile}). */
  file: string;
  /** The library ids that name it, where the announcer knows them. */
  refs: readonly string[];
}

/** Announce that a source now has derived artifacts on disk, or that a library row names it only now (a relink, a row
 *  or a file that came back), with its artifacts perhaps there already. */
export function announceMediaDerived(source: string, refs: readonly string[] = []): void {
  if (typeof window === "undefined") return; // non-DOM callers (tests, node tooling)
  const detail: MediaDerived = { source, file: sourceFile(source), refs };
  window.dispatchEvent(new CustomEvent(MEDIA_DERIVED, { detail }));
}

/** Subscribe to the above. Returns an unsubscribe. */
export function onMediaDerived(fn: (news: MediaDerived) => void): () => void {
  if (typeof window === "undefined") return () => {};
  const listener = (e: Event): void => fn((e as CustomEvent<MediaDerived>).detail);
  window.addEventListener(MEDIA_DERIVED, listener);
  return () => window.removeEventListener(MEDIA_DERIVED, listener);
}
