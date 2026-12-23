// The app's export scratch, as a QA lane judges it (art-daddy/backlog#860).
//
// The app process draws each render in a folder of its own, `%LOCALAPPDATA%\<identifier>\work\exports\render-<export>-<request>`, and
// removes it when the render ends. That arena outlives the app and the lane: a folder that a killed app, an earlier run or an earlier
// export of this run left is still there when the next export begins (0.32.0's QA: a folder left on 8 Dec failed a later run's check).
// So an export is judged only on what it made. The arena is looked at as the export begins, and whatever is there then is never the
// export's own: it is named in a note, never judged, never moved or removed. An entry is the same one by its identity on disk (its volume,
// the file system's id and its creation time), not by its name alone: one removed and made again under the same name after the look is new.
//
//   node --test e2e/desktop/export/arena.test.mjs
import { existsSync, readdirSync, statSync } from "node:fs";
import path from "node:path";

import { IDENTIFIER } from "./app.mjs";

/** A render's scratch folder in the arena. */
export const isRender = (name) => /^render-/.test(name);

/** The app's export arena for this identity; null when LOCALAPPDATA is not set (no app data to look at). */
export const arenaDir = () => (process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, IDENTIFIER, "work", "exports") : null);

/** The identity of an entry on disk, from its bigint stats: its volume, the file system's id and its creation time. */
export const idOf = (stats) => `${stats.dev}:${stats.ino}:${stats.birthtimeNs}`;

/** One look at `dir`: `[name, identity]` for each entry `match` keeps, by name. An entry that is there but whose identity cannot be read
 *  has the identity null; one that went between the listing and the look (or is being removed) is left out. No `dir`, no entries. */
export function arenaLook(dir, match = () => true) {
  let names;
  try {
    names = dir ? readdirSync(dir) : [];
  } catch {
    return [];
  }
  const look = [];
  for (const name of names.filter(match).sort()) {
    const full = path.join(dir, name);
    try {
      look.push([name, idOf(statSync(full, { bigint: true }))]);
    } catch {
      if (existsSync(full)) look.push([name, null]);
    }
  }
  return look;
}

/** Was the entry `name`, of identity `id`, made after the look `before` (a Map of name to identity)? A name that was not there was. A
 *  name that was there was made again only when both identities are known and differ; with either unknown it is the entry that was there. */
export function madeSince(before, name, id) {
  if (!before.has(name)) return true;
  const was = before.get(name);
  return was !== null && id !== null && was !== id;
}

/** The entries of the look `now` made after the look `before` (each a list of `[name, identity]`, as {@link arenaLook} gives, or a Map). */
export function ownSince(before, now) {
  const was = before instanceof Map ? before : new Map(before);
  return [...now].filter(([name, id]) => madeSince(was, name, id));
}

/** One export's watch of the arena `dir` (the entries `match` keeps): `before`, the look taken as it begins; each `look()` while it runs
 *  (and once when it has ended) keeps in `own` every entry it made, by name, and returns the whole look. */
export function arenaWatch(dir, match = () => true) {
  const before = arenaLook(dir, match);
  const was = new Map(before);
  const own = new Map();
  return {
    dir,
    before,
    own,
    look() {
      const now = arenaLook(dir, match);
      for (const [name, id] of ownSince(was, now)) own.set(name, id);
      return now;
    },
  };
}
