// The words that suggest a way around a credit limit (art-daddy/backlog#848). The owner's rule: while paid plans are open, nothing the
// agent reads suggests another app, service, tool, workaround, new account, API key or support request as a way to get more credits;
// Credits (the in-app screen) is the only way out. Billing off keeps its Discord line.
//
// The detector reads the sentences next to credits and reports each way around a credit limit they suggest, except where a
// prohibition governs it ("Do not suggest any other app, service, tool or workaround"). It is the server's
// tests/unit/test_credit_way_out_conformance.py read the same way, so the app and the server cannot disagree about what such a
// sentence is. What it does not prove: that a model follows the words. It is a drift detector over the text the model is handed.

/** A text on one line, each run of white space one space. */
export function flat(text: string): string {
  return text.split(/\s+/).filter(Boolean).join(" ");
}

/** The sentences of a text: split where one ends and another begins. */
export function sentences(text: string): string[] {
  return flat(text)
    .split(/(?<=[.!?])\s+(?=[A-Z"'(`[])/)
    .filter(Boolean);
}

/** A sentence about credits. */
export const ABOUT_CREDITS = /\bcredit|\bbudget\b/i;

const OTHER = String.raw`(?:another|other|different|third[- ]party|external|outside|separate|free)`;
const WORD = String.raw`[\w'\u2019-]+\s+`;

/** Each way around a credit limit the owner named, as the words that suggest it. */
export const WAYS_AROUND: Readonly<Record<string, RegExp>> = {
  "another app, service or tool": new RegExp(
    String.raw`\b${OTHER}\s+(?:${WORD}){0,2}?(?:apps?|applications?|services?|tools?|editors?|providers?|platforms?|products?` +
      String.raw`|programs?|software|sites?|websites?|vendors?|subscriptions?)\b`,
    "gi",
  ),
  "a workaround": new RegExp(
    String.raw`\bwork[- ]?arounds?\b|\bwork(?:s|ed|ing)?\s+(?:\w+\s+)?around\b|\b(?:get|gets|getting|got|go|goes|going|route|routing)` +
      String.raw`\s+around\b|\bbypass\w*|\bcircumvent\w*|\bsidestep\w*|\belsewhere\b`,
    "gi",
  ),
  "a new account": new RegExp(
    String.raw`\b(?:new|another|second|different|separate|fresh|extra|other)\s+(?:${WORD})?accounts?\b|\bsign(?:s|ed|ing)?[- ]?up\b` +
      String.raw`|\bcreat\w*\s+(?:an?\s+)?(?:${WORD})?account\b|\bregister\w*`,
    "gi",
  ),
  "an API key": new RegExp(
    String.raw`\bapi[ _-]?keys?\b|\b(?:your|their|its|own)\s+(?:own\s+)?(?:\w+\s+)?keys?\b|\bbyok\b|\bbring (?:your|their) own\b`,
    "gi",
  ),
  "a support request": new RegExp(
    String.raw`\bsupport\b|\bcontact\w*|\bhelp ?desk\b|\btickets?\b|\breport (?:a|the) problem\b|\bdiscord\b` +
      String.raw`|\b(?:e-?mail|write to|message) (?:us|the team|someone)\b|@[a-z0-9-]+\.[a-z]`,
    "gi",
  ),
};

// A prohibition reaches the terms after it in its sentence until something turns the sentence: a colon or a semicolon, a dash, a
// quotation, or a word that starts another instruction ("Do not retry it, but contact support" suggests support).
const PROHIBITS = /\b(?:do not|don't|never|must not|should not|may not|nor)\b/gi;
const REACH_ENDS =
  /[:;\u2014\u2013"\u201c\u201d()]|\s-\s|\b(?:but|instead|rather|however|then|so|unless|except|otherwise|and)\b/i;

/** Whether the words before a term forbid it: a prohibition with nothing between it and the term that ends its reach. */
export function forbidden(before: string): boolean {
  const last = [...before.matchAll(PROHIBITS)].pop();
  return last !== undefined && !REACH_ENDS.test(before.slice(last.index + last[0].length));
}

/** Each way around a credit limit a sentence next to credits suggests (and does not forbid), as `way: sentence`. With
 *  `allAboutCredits` every sentence counts as next to credits, as in a refusal for credits. */
export function waysAround(text: string, { allAboutCredits = false } = {}): string[] {
  const said = sentences(text);
  const found: string[] = [];
  said.forEach((sentence, i) => {
    if (!allAboutCredits && !ABOUT_CREDITS.test(said.slice(Math.max(0, i - 1), i + 2).join(" ")))
      return;
    for (const [way, pattern] of Object.entries(WAYS_AROUND))
      if ([...sentence.matchAll(pattern)].some((hit) => !forbidden(sentence.slice(0, hit.index))))
        found.push(`${way}: ${sentence}`);
  });
  return found;
}
