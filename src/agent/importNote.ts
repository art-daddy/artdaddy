// What the agent is told, with a message, about files the person is still importing (UJ-088), and about files they tried to attach or import that did not come through
// (art-daddy/backlog#1043). Pure: the rows or names in, the words out.
//
// A message sent while a drop was still importing was told the library was empty (witness 3LuwWwH6RRVj: three 3.2 GB files, Enter 43 ms after the drop, "library: []"), and an agent
// that is told the library is empty says so, or asks for the files again. The owner chose the light behaviour: never hold the message, only say what is coming. One short block that
// rides on EVERY message sent while something imports, and on none otherwise (the message is then exactly what it always was).
import type { ImportingRow } from "../store/importJobs";
import { attachmentRef } from "./attachmentRef";

/** What every import note starts with. */
export const IMPORT_NOTE_MARK = "[Imports in progress";

/** The most names the note lists; the rest are counted. */
const MAX_NAMES = 8;
/** The longest a name is shown. */
const MAX_NAME = 60;

/** A file name as the model reads it: one line, no brackets (the note itself is bracketed), bounded. */
const clean = (name: string): string => {
  const one = name
    .replace(/[\r\n\t[\]]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return one.length > MAX_NAME ? `${one.slice(0, MAX_NAME - 1)}…` : one;
};

const named = (r: ImportingRow): string =>
  r.fraction !== null ? `${clean(r.name)} (${Math.round(r.fraction * 100)}%)` : clean(r.name);

/** The block for a message, or null when nothing is importing. */
export function importNote(rows: readonly ImportingRow[]): string | null {
  if (rows.length === 0) return null;
  const shown = rows.slice(0, MAX_NAMES).map(named);
  const more = rows.length - shown.length;
  const files = `${rows.length} file${rows.length === 1 ? " is" : "s are"}`;
  return (
    `${IMPORT_NOTE_MARK} - read for you by the app just now: the person is importing media into this project, and ${files} not in the library yet: ` +
    `${shown.join(", ")}${more > 0 ? ` and ${more} more` : ""}. ` +
    "An empty or short library right now does NOT mean there is no media. Do not wait for these and do not poll the library: each one appears by itself when it finishes " +
    "(library_op action='list' shows what is still importing). Work with what is already in the library, tell the person which files are still coming in, " +
    "and if the request needs one of them, say it can be done once it lands. Do not import these files again.]"
  );
}

/** What every note of files that did not come through starts with. */
export const NOT_ARRIVED_MARK = "[Files that did not come through";

/** The block for a message, or null when every file the person tried to attach or import since their last message came
 *  through (store/notArrived.ts). An agent told nothing of a refused or failed file took one already in the library for
 *  "the clip I just attached" (art-daddy/backlog#1043). By each file's own name, never where it is on this computer. */
export function notArrivedNote(files: readonly string[]): string | null {
  const names = [
    ...new Set(
      files
        .map((f) => attachmentRef(f))
        .filter((n): n is string => !!n)
        .map(clean),
    ),
  ].filter(Boolean);
  if (names.length === 0) return null;
  const shown = names.slice(0, MAX_NAMES);
  const more = names.length - shown.length;
  const count = `${names.length} file${names.length === 1 ? "" : "s"}`;
  return (
    `${NOT_ARRIVED_MARK} - read for you by the app just now: since their last message the person tried to attach or import ${count} that did not come through (refused or failed): ` +
    `${shown.join(", ")}${more > 0 ? ` and ${more} more` : ""}. ` +
    "They are not in the library and have no ref, and nothing already in the library stands for them. If this message is about one of them, " +
    "change nothing for it: say it did not come through and ask the person to attach it again. Never put another file or clip in its place.]"
  );
}
