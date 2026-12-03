// Whether the app asks about an export that makes no progress. No switch brings back a stop for making no progress (the
// owner, 2 Dec 2026, art-daddy/backlog#286): where the rule fires the app asks the person on the export card (Keep waiting /
// Stop), and `stall_stop` or `idle_rule` off means no question and no stop, the stall only logged. The texts of the two
// switches in src/api/exportFlags.ts still say what they restored before; that file and the server's copies change with the
// server's half, so this reading of them lives here.
import { exportFlag } from "../api/exportFlags";

/** Whether an export that makes no progress is asked about right now: "No progress for N min: Keep waiting / Stop" on its
 *  card (timeline/exportTrace.ts RunWatch). Only while `stall_stop` and `idle_rule` are both on: with either off nothing
 *  is asked and nothing is stopped, the stall is only logged. Since 2 Dec 2026 the app never stops an export for making no
 *  progress by itself, so `stall_stop` off and `idle_rule` off now restore the same thing: no question and no stop. */
export function noProgressQuestionOn(): boolean {
  return exportFlag("stall_stop") && exportFlag("idle_rule");
}
