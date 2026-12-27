// The segments' reason to start an export again by itself: a row of the one table of automatic restarts (exportRestart.ts).
// A long export drawn in segments (exportSegments.ts) writes each segment to a file of its own, then joins them into the export, and the
// app sets aside a fixed space for what an export writes. The segments are counted before the export starts, from what the chip was
// measured to write; a picture the chip writes more of than was counted can fill that space. Its export is started again once, in one
// piece: today's command, which writes the export alone and needs no room for the segments beside it, as the same export. The rule is a
// pure function of the failure's facts: nothing here reads the PC, a switch or a clock.
import type { AutoRestartReason, RestartFacts, RowVerdict } from "./exportRestart";
import { limitThatFired, outputCapReached } from "./nativeDiagnostics";

export const SEGMENTS_RESTART_REASON = "segments_scratch";

/** How the app process refuses the restart when a file it reads is not the file its first attempt read (src-tauri
 *  jobs.rs `retain_render_job`); the stand-in port (exportQueue.ts `localDeliveryPort`) refuses it the same way. */
export const RESTART_SOURCES_CHANGED = "restart sources changed";

/** Whether an export drawn in segments ended because what it wrote did not fit the space set aside for it: a segment's write was
 *  refused at that space's limit (the `scratch` limit), the joined export reached the room the segments left it while no other
 *  limit fired (the app ends a final file that reaches its room, nativeDiagnostics.ts `outputCapReached`), or a write found the disk
 *  itself full while no other limit fired (Windows' errors 112 and 39, ENOSPC, EDQUOT: nativeDiagnostics.ts `diskFullReached`), which
 *  the segments beside the joined file can cause below that room. The one claim of this row, read by the chip's row too
 *  (chipRestart.ts), so no failure is both rows'. */
export function segmentsDidNotFit(facts: RestartFacts): boolean {
  const { failure, attempt } = facts;
  if (attempt.segmented !== true) return false;
  return (
    failure.guard === "scratch" ||
    ((failure.outputCap === true || failure.diskFull === true) && failure.guard === null)
  );
}

/** At any point of the export, since the segments are made one after the other and the join comes last: there is no "too late" (the
 *  export cannot finish in segments, and in one piece it is the export the app would have made without them). Nothing is predicted:
 *  an export too big for that space in one piece fails again, as it would have without segments. */
export function segmentsRestartVerdict(facts: RestartFacts): RowVerdict {
  return segmentsDidNotFit(facts)
    ? { eligible: true, override: { unsegmented: true } }
    : { eligible: false, why: "not_memory" };
}

/** Whether the export this row started again in one piece failed the same way: in one piece too, what it wrote did not fit the space
 *  set aside for it (a write refused at that space's limit, or the export reached its room while no other limit fired), read as the
 *  restart reads it (exportQueue.ts `startRestart`), from what the failed export's record keeps. A full disk is not: in one piece no
 *  segments sit beside the export, and the plain words for a full disk say what helps (free up space, or save it somewhere else).
 *  Neither is a memory stop, or any other failure: each is said in its own plain words (review of #257 round 1, F4). */
export function segmentsFailedAgain(error: string, stderr: string): boolean {
  const all = `${error}\n${stderr}`;
  const limit = limitThatFired(all, {});
  const guard = limit && limit !== "other" ? limit : null;
  return guard === "scratch" || (guard === null && outputCapReached(all));
}

export const SEGMENTS_RESTART_ROW: AutoRestartReason = {
  reason: SEGMENTS_RESTART_REASON,
  owner: "604",
  restarted: "in_one_piece",
  // The segments' own switch: an export drawn in segments only while it is on.
  flag: "segments",
  override: ["unsegmented"],
  trigger: segmentsRestartVerdict,
  words: {
    gap: "The parts of this export did not fit the space set aside for them. Starting again in one piece…",
    after:
      "Started again in one piece because its parts did not fit the space set aside for them. It may take longer; your export settings are kept.",
    failedAgain:
      "This export did not fit the space set aside for exports, even in one piece. Export a shorter part or choose a lower quality.",
    assistantNote:
      "The app restarted this export once by itself because its parts did not fit the space set aside for them. It is the same export (same job_id): do not start another.",
  },
  failedAgainOn: segmentsFailedAgain,
  witnesses: ["S1", "S2", "S3"],
};
