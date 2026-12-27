// The graphics chip's reason to start an export again by itself: a row of the one table of automatic restarts (exportRestart.ts).
// A chip that fails an export is the one place a PC with a chip still ends in a failure, so it is started again once, on the processor's
// own encoder, as the same export. The rule is a pure function of the failure's facts: nothing here reads the PC, a switch or a clock.
import { reasonOfError, type ExportReasonCode } from "../api/exportReason";
import type { AutoRestartReason, RestartFacts, RowVerdict } from "./exportRestart";
import { segmentsDidNotFit } from "./segmentsRestart";

export const CHIP_RESTART_REASON = "chip_failed";

/** The reasons (api/exportReason.ts `reasonOfError`) a graphics chip can be behind: the render failed, a reason nobody named, a file
 *  that did not pass a check, a run that overran. Never a full or unwritable drive, a source that is gone, the PC's memory or an
 *  interruption of the app. A reason is read from words, and words only ever rule the chip OUT: none rules it in (exportQueue.ts
 *  `chipFailureOf` and the row below; review 187-r3, round 7). */
export const CHIP_CAN_CAUSE: ReadonlySet<ExportReasonCode> = new Set<ExportReasonCode>([
  "render_failed",
  "unknown",
  "verification_failed",
  "time_limit",
]);

const refuse = (why: "not_memory" | "no_route"): RowVerdict => ({ eligible: false, why });

/** Which failures a chip explains and a restart on the processor can do better for: exactly those the app's one rule holds against the
 *  chip (`chipCaused`: exportQueue.ts `chipFailureOf`) but the segments' own (below), so the chip set aside and this row disagree about no
 *  other failure. That rule reads the evidence of the step the run failed on, never another step's, and the events the page saw: a
 *  finished file whose picture failed its check, a stop by the no-progress rule while the PC was IDLE (a driver that hangs uses no
 *  processor). There is no "too late": a failed check arrives at the very end, and a chip may give out at any point. The words of the
 *  whole failure never make a failure the chip's (an "artifacts" or a "stalled" in another step's log restarts nothing: review 187-r3,
 *  round 7); they only rule it out, here as in the rule, each refusal with its own word: a reason no chip causes (a full disk, a missing
 *  source, a refused folder, memory: the memory rows' own), or a time limit that is not an idle stop (a stop at the busy ceiling, where
 *  the chip was working and a restart would repeat most of that work on a slower encoder, or a stop the rule did not make). The parts of
 *  an export drawn in segments that did not fit the space set aside for them are the segments' row's own (segmentsRestart.ts: started
 *  again in one piece) whatever that rule says of them; the app's own account of that space names no encoder, so the rule does not hold
 *  them against the chip from its words. An export that did not run on a chip has none to blame, so no failure of it is this row's. */
export function chipRestartVerdict(facts: RestartFacts): RowVerdict {
  const { failure, attempt } = facts;
  if (attempt.chipMaker === null || segmentsDidNotFit(facts)) return refuse("not_memory");
  if (!CHIP_CAN_CAUSE.has(failure.code)) return refuse("not_memory");
  if (failure.code === "time_limit" && failure.stopKind !== "idle") return refuse("no_route");
  if (failure.chipCaused !== true) return refuse("not_memory");
  return { eligible: true, override: { processor: true } };
}

export const CHIP_RESTART_ROW: AutoRestartReason = {
  reason: CHIP_RESTART_REASON,
  owner: "3c",
  restarted: "processor",
  flag: "chip_restart",
  override: ["processor"],
  trigger: chipRestartVerdict,
  words: {
    gap: "The graphics chip stopped this export. Starting again on the processor…",
    after:
      "Started again on the processor because the graphics chip stopped the first try. It will take longer. Your export settings are kept.",
    // The restart runs on the processor, so what can stop it again is not the chip: the words are the plain ones.
    failedAgain: "Your PC ran short of memory. Close other programs and try again.",
    assistantNote:
      "The app restarted this export once by itself because the graphics chip stopped it. It is the same export (same job_id): do not start another.",
  },
  // Its words are the plain ones for memory, so they are said for a memory stop alone; any other failure in its own plain words.
  failedAgainOn: (error) => reasonOfError(error) === "memory_limit",
  witnesses: ["C3", "C4", "C5"],
};
