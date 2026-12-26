import { settledWithin } from "../lib/settledWithin";
import { projectDocuments } from "./documentRegistry";

/** Every open project's edits written to disk, or `ms` gone by, whichever is first. Never rejects: a save that fails
 *  leaves its project marked unsaved, as it always does. */
export async function saveOpenProjects(ms: number): Promise<void> {
  const saves = projectDocuments.listOpen().map((doc) => doc.autosave.flush());
  await settledWithin(Promise.all(saves), ms);
}
