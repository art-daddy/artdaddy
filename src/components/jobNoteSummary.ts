// The wake prompt is written for the MODEL: it lists ids and tells the agent how to behave.
// Showing that verbatim would put instructions in the transcript that the user did not write
// and does not need. This reduces it to the one line a person wants: what finished.
import { CREDIT_LIMIT_REACHED, FREE_AI_PAUSED, isOutOfCredits } from "../lib/outOfCredits";

const READY = /^- (.+?) (?:is|are) ready/;
const FAILED = /^- (.+?) FAILED: (.+)$/;
// A failed export's wake ends with its failure code, for the model: the person's line is the sentence before it.
const CODE = / \(failure_code: [a-z_]+\)$/;
// Where the agent is given the words to say (one request that needs more credits than are left), the person reads those
// words, never the instructions around them.
const WORDS_TO_SAY = /in these words or close to them: "([^"]+)"/;

/** The words the agent is given to say for a failure, or null where it is given none. */
export function wordsToSay(why: string): string | null {
  return WORDS_TO_SAY.exec(why)?.[1] ?? null;
}

/** What a person reads of a failure: where the agent is given the words to say, those words; otherwise the failure as it
 *  is. The job note and a failed clip on the timeline say the same. */
export function wordsForThePerson(why: string): string {
  return wordsToSay(why) ?? why;
}

/** `plans`: paid plans are open for the account, so a failure for credits is said as the case the agent names: the
 *  credit limit, or free AI paused for everyone when `paused` (pausedWithPlansOpen, which only billing can make true).
 *  Where billing is off it stays "out of credits". */
export function jobNoteSummary(
  prompt: string,
  { paused = false, plans = false }: { paused?: boolean; plans?: boolean } = {},
): string {
  const ready: string[] = [];
  const failed: string[] = [];
  const noCredits = paused
    ? FREE_AI_PAUSED.replace(/\.$/, "")
    : plans
      ? CREDIT_LIMIT_REACHED.replace(/\.$/, "").toLowerCase()
      : "out of credits";
  for (const line of prompt.split("\n")) {
    const f = FAILED.exec(line.trim());
    if (f) {
      const why = f[2].replace(CODE, "");
      failed.push(`${f[1]} failed — ${isOutOfCredits(why) ? noCredits : wordsForThePerson(why)}`);
      continue;
    }
    const r = READY.exec(line.trim());
    if (r) ready.push(r[1]);
  }
  const parts: string[] = [];
  if (ready.length) parts.push(`${list(ready)} ready`);
  parts.push(...failed);
  return parts.length ? parts.join(" · ") : "Background work finished";
}

function list(items: string[]): string {
  if (items.length === 1) return items[0];
  return `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}
