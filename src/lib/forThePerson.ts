// What a failed or refused tool's card shows the person (art-daddy/backlog#886): the sentences of the tool's reply that are
// meant for them, never the directions the reply gives the model ("Do NOT retry ...", "tell the user ..."). Only the
// card reads this: the reply itself is left as it is, so the model, and a program over MCP, still read both.
//
// Where a reply carries a sentence of its own for the person, that sentence is what the card shows: a refusal for credits
// (the case it was written for, or the words the agent is given to say, lib/outOfCredits.ts, as a refusal made now gives
// them: art-daddy/backlog#1001), an expired session and a rate limit (each producer writes the phrase below, which marks
// it). Any other reply keeps its sentences up to the first direction to the model, and of that sentence what comes
// before the direction when that is a statement of its own. A direction is one the app writes, word for word
// (lib/forTheModel.ts): what the person named or wrote, a file's name or a prompt a provider quotes, is theirs whatever
// its capitals ("REEL (NOT GRADED).mov").
import { wordedNow } from "../api/usage";
import { SHOUTED_FACTS, firstDirection } from "./forTheModel";
import { isCreditRefusal, isOutOfCredits, outOfCreditsHeadline, wordsToSay } from "./outOfCredits";

/** What a paid call tells the model when the session has expired (api/ai.ts): the sign-in prompt is already up. */
export const SESSION_EXPIRED_TOLD =
  "the session has expired and the user has been asked to sign in again";

/** What a call tells the model when the service it needs is rate-limited (api/ai.ts, tools/generation.ts). */
export const RATE_LIMITED_TOLD = "is rate-limited / out of quota right now (429)";

/** What the person reads for each: what the app says of an expired session or a busy service anywhere else (ApiError's
 *  userMessage, api/client.ts). */
const SAID_FOR: ReadonlyArray<readonly [string, string]> = [
  [SESSION_EXPIRED_TOLD, "Your session expired. Please sign in again."],
  [RATE_LIMITED_TOLD, "The service is busy. Please try again in a moment."],
];

/** Where a sentence ends: its stop, then the capital, quote or bracket that opens the next; or an empty line. */
const SENTENCE_END = /(?<=[.!?])\s+(?=[A-Z'"(\[\u2018\u201c])|\n\s*\n/g;
/** Where a statement ends inside a sentence, before a direction that follows it. */
const STATEMENT_END = /[:;]\s|\s[\u2014\u2013]\s/g;

/** The sentences of a failed or refused tool's reply that are meant for the person, as the card shows them; null when
 *  the reply has none. A reply with nothing in it for the model is shown as the tool wrote it. `tool` is the tool's name,
 *  which the registry puts in front of a failure's text. */
export function forThePerson(error: string, tool?: string): string | null {
  let text = error.trim();
  if (tool && text.startsWith(`${tool}: `)) text = text.slice(tool.length + 2).trim();
  // A saved refusal gives the words to say for the billing state and the subscription now; its case is read as saved.
  const words = isCreditRefusal(text) ? wordsToSay(wordedNow(text)) : null;
  if (words) return finished(words);
  if (isOutOfCredits(text)) return outOfCreditsHeadline(text);
  for (const [told, said] of SAID_FOR) if (text.includes(told)) return said;
  const cut = firstDirection(text);
  const upTo = cut < 0 ? text.length : cut;
  const kept: string[] = [];
  let changed = false;
  for (const [start, end] of sentences(text)) {
    if (end > upTo) {
      const statement = start < upTo ? statementBefore(text.slice(start, upTo)) : null;
      if (statement) kept.push(statement);
      break;
    }
    const written = text.slice(start, end).replace(/\s+/g, " ").trim();
    if (!written) continue;
    const sentence = toldPlainly(written);
    changed ||= sentence !== written;
    kept.push(sentence);
  }
  if (cut < 0 && !changed) return error;
  return kept.length ? finished(capitalized(kept.join(" "))) : null;
}

/** Where each sentence of `text` starts and ends. */
function sentences(text: string): Array<readonly [number, number]> {
  const spans: Array<readonly [number, number]> = [];
  let start = 0;
  for (const found of text.matchAll(SENTENCE_END)) {
    spans.push([start, found.index]);
    start = found.index + found[0].length;
  }
  spans.push([start, text.length]);
  return spans;
}

/** The statement a sentence makes before a direction, when it ends at a colon, a semicolon or a dash and is two words
 *  or more; null otherwise. */
function statementBefore(head: string): string | null {
  let end = -1;
  for (const found of head.matchAll(STATEMENT_END)) end = found.index;
  if (end < 0) return null;
  const statement = toldPlainly(head.slice(0, end).replace(/\s+/g, " ").trim());
  return statement.split(" ").length >= 2 ? statement : null;
}

/** A fact shouted for the model ("Captions were NOT added"), as the person is told it. */
function toldPlainly(sentence: string): string {
  let said = sentence;
  for (const fact of SHOUTED_FACTS) said = said.split(fact).join(fact.replace(/\bNOT\b/, "not"));
  return said;
}

/** A sentence's first letter as a capital, unless it opens a name written in code (a_name). */
function capitalized(text: string): string {
  return /^[a-z]/.test(text) && !/^\S*_/.test(text) ? text[0].toUpperCase() + text.slice(1) : text;
}

/** The text with its spaces as one, and a full stop when it ends in a word, a number, a bracket or a quote, but not in
 *  a web address. */
function finished(text: string): string {
  const said = text.replace(/\s+/g, " ").trim();
  return /[\p{L}\p{N})'"\u2019\u201d]$/u.test(said) && !/\bhttps?:\/\/\S+$/.test(said)
    ? `${said}.`
    : said;
}
