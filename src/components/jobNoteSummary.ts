// The wake prompt is written for the MODEL: it lists ids and tells the agent how to behave.
// Showing that verbatim would put instructions in the transcript that the user did not write
// and does not need. This reduces it to the one line a person wants: what finished.
import { wordedNow } from "../api/usage";
import { FREE_AI_PAUSED, outOfCreditsHeadline, wordsToSay } from "../lib/outOfCredits";

const READY = /^- (.+?) (?:is|are) ready/;
const FAILED = /^- (.+?) FAILED: (.+)$/;
// A failed export's wake ends with its failure code, for the model: the person's line is the sentence before it.
const CODE = / \(failure_code: [a-z_]+\)$/;

/** What a person reads of a failure: where the agent is given the words to say, those words; otherwise the failure as it
 *  is. A saved refusal for credits is read as a refusal made now would be (wordedNow), so its words name the way to get
 *  more for the billing state now (art-daddy/backlog#1001). The job note and a failed clip on the timeline say the same. */
export function wordsForThePerson(why: string): string {
  const now = wordedNow(why);
  return wordsToSay(now) ?? now;
}

/** A failure for credits is said as the case its refusal was written for (outOfCreditsHeadline): where paid plans were
 *  open, the credit limit, or free AI paused for everyone, and otherwise "out of credits", as it was when billing was off.
 *  Never the case of the moment, so an earlier note keeps its words when a pause for everyone starts or ends; a failed
 *  clip on the timeline says the same case (CreditRefusedClip). */
export function jobNoteSummary(prompt: string): string {
  const ready: string[] = [];
  const failed: string[] = [];
  for (const line of prompt.split("\n")) {
    const f = FAILED.exec(line.trim());
    if (f) {
      const why = f[2].replace(CODE, "");
      failed.push(`${f[1]} failed — ${noCreditsWords(why) ?? wordsForThePerson(why)}`);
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

/** The headline of a refusal for credits as the middle of a note's line: "credit limit reached", "out of credits", and
 *  the pause for everyone as it is written. Null for any other failure. */
function noCreditsWords(why: string): string | null {
  const headline = outOfCreditsHeadline(why);
  if (headline === null) return null;
  const words = headline.replace(/\.$/, "");
  return headline === FREE_AI_PAUSED ? words : words.toLowerCase();
}

function list(items: string[]): string {
  if (items.length === 1) return items[0];
  return `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}
