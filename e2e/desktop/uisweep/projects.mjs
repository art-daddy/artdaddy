// What a sweep run made, what it must leave alone, and whether its clean-up worked, judged from the projects folder and
// the project list (projects.json). The QA app keeps both in the test builds' data folder (art-daddy/backlog#465), which
// every other test build shares, so nothing here writes either: they are only read.
//
// The rules (art-daddy/artdaddy#136, review findings 1 to 3):
//   - a run removes exactly the ids it recorded creating (scripts/uisweep/lib/ledger.mjs), never one picked by a name
//     prefix or by which folders are new, and never one that was there before the run began;
//   - a removal worked only when the id is gone from BOTH the folder and the list: a list entry left behind is a
//     leftover too, whatever the removal call answered;
//   - a project that was there before the run and is gone after it is a loss; one that is there after it, was not
//     before and is not in the run's record is reported (never removed);
//   - the list's active project is read before and after, never put back: when it differs that is a warning, not a
//     failure (the list is the test builds', shared with whatever other test build ran meanwhile).
import { existsSync, readFileSync, readdirSync } from "node:fs";

export const ACTIVE_PROJECT_CARD = "art-daddy/backlog#465";

/** The app's own rule for a project id that names a folder (src/tools/dataRoot.ts, isSafeProjectId, less the reserved
 *  device names, which a run's id never is). */
const PLAIN_ID = /^[a-z0-9_]{1,64}$/;

/** The project list, read only. One that cannot be read is reported as such, never taken as empty and fine. */
export function readList(file) {
  try {
    const reg = JSON.parse(readFileSync(file, "utf8"));
    const entries = (Array.isArray(reg.projects) ? reg.projects : []).filter(
      (e) => e && typeof e.id === "string",
    );
    return {
      activeProjectId: reg.activeProjectId ?? null,
      entries: entries.map((e) => ({ id: e.id, name: e.name ?? null })),
      error: null,
    };
  } catch (e) {
    return { activeProjectId: null, entries: [], error: String(e?.message ?? e) };
  }
}

/** The projects folder's sub-folders, read only. */
export function readFolders(dir) {
  return existsSync(dir)
    ? readdirSync(dir, { withFileTypes: true })
        .filter((e) => e.isDirectory())
        .map((e) => e.name)
        .sort()
    : [];
}

/** The projects as they stand at one moment. */
export function snapshot({ listFile, projectsDir }) {
  const list = readList(listFile);
  return {
    at: new Date().toISOString(),
    activeProjectId: list.activeProjectId,
    ids: list.entries.map((e) => e.id),
    names: Object.fromEntries(list.entries.map((e) => [e.id, e.name])),
    folders: readFolders(projectsDir),
    listError: list.error,
  };
}

/** Which recorded ids the clean-up removes, and which it refuses (with why). Only ids this run recorded are ever
 *  considered, so a project of the owner's or another run's that shares the fixture's prefix is never even a candidate;
 *  and a recorded id that was already in the list or the folder before the run began cannot be this run's. */
export function removalPlan(recordedIds, before) {
  const had = new Set([...(before?.ids ?? []), ...(before?.folders ?? [])]);
  const remove = [];
  const refused = [];
  for (const id of new Set(recordedIds)) {
    if (typeof id !== "string" || !PLAIN_ID.test(id))
      refused.push({ id, why: "it is not a plain project id" });
    else if (had.has(id)) refused.push({ id, why: "it was there before this run began" });
    else remove.push(id);
  }
  return { remove, refused };
}

/** Each id still present: as a folder, as a list entry, or both. */
export function leftovers(ids, now) {
  const listed = new Set(now.ids);
  const folders = new Set(now.folders);
  return ids
    .map((id) => ({ id, folder: folders.has(id), entry: listed.has(id) }))
    .filter((l) => l.folder || l.entry);
}

/** What was there before and is not now, other than what the clean-up set out to remove. */
export function lostSince(before, now, removed = []) {
  const meant = new Set(removed);
  const listed = new Set(now.ids);
  const folders = new Set(now.folders);
  return {
    entries: before.ids.filter((id) => !listed.has(id) && !meant.has(id)),
    folders: before.folders.filter((n) => !folders.has(n) && !meant.has(n)),
  };
}

/** What is there now and was not before, other than what the run recorded making: reported, never removed (a project the
 *  run made without recording it, or one someone else made meanwhile, cannot be told apart from here). */
export function appearedSince(before, now, recorded = []) {
  const had = new Set([...before.ids, ...before.folders, ...recorded]);
  return {
    entries: now.ids.filter((id) => !had.has(id)),
    folders: now.folders.filter((n) => !had.has(n)),
  };
}

/** For each name the run began creating without recording an id: the list's ids that carry exactly that name now. */
export function unrecorded(names, now) {
  return names.map((name) => ({
    name,
    ids: Object.entries(now.names)
      .filter(([, n]) => n === name)
      .map(([id]) => id),
  }));
}

/** The warning for a changed active project, or null when it is what it was. */
export function activeProjectWarning(before, after) {
  if ((before ?? null) === (after ?? null)) return null;
  return (
    `the test builds' project list's active project changed during this run (before: ${before ?? "none"}, after: ${after ?? "none"}). ` +
    `The launcher does not write the list or open a project to put it back; the list is the test builds' own, never the ` +
    `installed app's (${ACTIVE_PROJECT_CARD}).`
  );
}

/** One line for a leftover, naming what is left of it. */
export function describeLeftover(l) {
  const what = [l.folder && "its folder", l.entry && "its entry in the project list"].filter(
    Boolean,
  );
  return `${l.id} (${what.join(" and ")})`;
}
