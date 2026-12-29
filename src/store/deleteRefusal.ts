// What the person is told when a Delete of theirs is refused (art-daddy/backlog#748). The hand delete dropped the edit's
// reply, so a refused one did nothing on screen at all. The edit's error is written for the agent; this says the same
// thing about what the person can see, naming a track as its header does (v1, a1).
import { trackLabelById } from "../components/timeline/labels";
import { forThePerson } from "../lib/forThePerson";
import type { Track } from "../timeline/model";

/** The sentence for a Delete aimed at a clip that is no longer on the timeline. */
export const CLIP_GONE = "Couldn't delete: that clip is no longer on the timeline.";

/** The sentence for a refused hand delete. `error` is the edit's error and `label` the edit's name, which can lead it. */
export function deleteRefusal(error: string, label: string, tracks: readonly Track[]): string {
  const names = trackLabelById([...tracks]);
  const track = (id: string): string => names[id] ?? id;
  const locked = /track '([^']+)' is locked/.exec(error);
  if (locked)
    return `Couldn't delete: track ${track(locked[1])} is locked. Unlock it to delete its clips.`;
  // A clip the timeline does not hold, in the words every clip-id tool uses (timeline/errors.ts, clipGone).
  if (/no matching clip ids|isn't on the current timeline/.test(error)) return CLIP_GONE;
  const syncLocked = /sync-locked track '([^']+)' can't absorb/.exec(error);
  if (syncLocked)
    return `Couldn't delete: closing the gap would make clips overlap on track ${track(syncLocked[1])}, which follows ripple edits (sync lock). Release its sync lock or make room on it first.`;
  const invalid = /rejected by validation; timeline left unchanged — ([^;]+)/.exec(error);
  if (invalid)
    return `Couldn't delete: the timeline would not be valid afterwards (${invalid[1].trim()}).`;
  const own = error.startsWith(`${label}: `) ? error.slice(label.length + 2) : error;
  return `Couldn't delete: ${forThePerson(own) ?? own}`;
}
