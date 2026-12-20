// What a failed or refused tool's card shows the person (art-daddy/backlog#886): the sentences of the tool's reply that are
// meant for them, never the instructions the reply gives the model ("Do NOT retry ...", "tell the user ..."). Only the
// card reads this: the reply itself is left as it is, so the model, and a program over MCP, still read both.
//
// Where a reply carries a sentence of its own for the person, that sentence is what the card shows: a refusal for credits
// (the case it was written for, or the words the agent is given to say, lib/outOfCredits.ts), an expired session and a
// rate limit (each producer writes the phrase below, which marks it). Any other reply keeps its sentences up to the first
// one that speaks to the model, and of that one what comes before the instruction when that is a statement of its own.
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

/** The words that open an order to the model when they open a sentence. Never "Try", "Check", "Please" or "Wait", which
 *  the app and a provider say to a person ("Wait a moment, then try again"). */
const ORDER =
  "Ask|Tell|Say|Offer|Switch|Call|Calling|Retry|Generate|Re-generate|Regenerate|Pass|Omit|Give|Place|Stop|End|Do|Don't|Never|Leave|Choose|Keep|Use|Work|Either|Then|Instead|Avoid|Guess";
/** Where a clause starts inside a sentence: after a colon, a semicolon, a dash, an opening bracket or a comma, or a
 *  comma and a joining word. */
const CLAUSE = String.raw`(?<=^|[,;:\u2014\u2013(]\s*|,\s*(?:and|or|then|but|so)\s+)`;

/** What speaks to the model in a sentence: a shouted NOT (but for what was or was not done, below); a prohibition that
 *  opens a clause or names what not to do; an order to tell or ask the person something, or the words it is given to
 *  say; an order that opens a sentence or a clause; a tool call written out; and the model's own name for a piece of
 *  media, the ref. */
const TO_THE_MODEL: readonly RegExp[] = [
  /\bNOT\b/,
  new RegExp(String.raw`${CLAUSE}(?:do not|don't|never)\b`, "i"),
  /\b(?:do not|don't|never) (?:retry|repeat|re-?generate|generate|import|poll|guess|suggest|start|cancel|call|export|combine|try|wait|lump|default|invent|paraphrase|round|write|place|substitute|pass|use|ask|tell|rebuild|describe)\b/i,
  /\b(?:tell|ask)\s+(?:the user|the person|the people|them)\b/i,
  /\bin these words\b/i,
  new RegExp(String.raw`^(?:${ORDER})\b`),
  new RegExp(
    String.raw`${CLAUSE}(?:say|tell|ask|offer|switch|call|retry|generate|stop|pass|omit|give|place|keep|use|wait|leave|choose|guess|poll)\b`,
  ),
  /\b[a-z]+(?:_[a-z0-9]+)+\s*(?:\{|\(|action\s*=)/,
  /\bthe ref\b/i,
];

/** What was or was not done, shouted for the model ("Captions were NOT added"): a fact the person is told as well, in
 *  lower case. */
const SHOUTED_FACT = /\b(was|were) NOT\b/g;

/** Where a sentence ends: its stop, then the capital, quote or bracket that opens the next; or an empty line. */
const SENTENCE_END = /(?<=[.!?])\s+(?=[A-Z'"(\[\u2018\u201c])|\n\s*\n/;
/** Where a statement ends inside a sentence, before an instruction that follows it. */
const STATEMENT_END = /[:;]\s|\s[\u2014\u2013]\s/g;

/** The sentences of a failed or refused tool's reply that are meant for the person, as the card shows them; null when
 *  the reply has none. A reply with nothing in it for the model is shown as the tool wrote it. `tool` is the tool's name,
 *  which the registry puts in front of a failure's text. */
export function forThePerson(error: string, tool?: string): string | null {
  let text = error.trim();
  if (tool && text.startsWith(`${tool}: `)) text = text.slice(tool.length + 2).trim();
  const words = isCreditRefusal(text) ? wordsToSay(text) : null;
  if (words) return finished(words);
  if (isOutOfCredits(text)) return outOfCreditsHeadline(text);
  for (const [told, said] of SAID_FOR) if (text.includes(told)) return said;
  const kept: string[] = [];
  let changed = false;
  for (const part of text.split(SENTENCE_END)) {
    const written = part.replace(/\s+/g, " ").trim();
    if (!written) continue;
    const sentence = written.replace(SHOUTED_FACT, "$1 not");
    changed ||= sentence !== written;
    const at = firstInstruction(sentence);
    if (at < 0) {
      kept.push(sentence);
      continue;
    }
    const before = statementBefore(sentence, at);
    if (before) kept.push(before);
    return kept.length ? finished(capitalized(kept.join(" "))) : null;
  }
  if (!changed) return error;
  return kept.length ? finished(capitalized(kept.join(" "))) : null;
}

/** Where the first thing said to the model starts in a sentence, or -1. */
function firstInstruction(sentence: string): number {
  let first = -1;
  for (const pattern of TO_THE_MODEL) {
    const found = pattern.exec(sentence);
    if (found && (first < 0 || found.index < first)) first = found.index;
  }
  return first;
}

/** The statement a sentence makes before the instruction at `at`, when it ends at a colon, a semicolon or a dash and is
 *  a statement of its own (two words or more, and nothing said to the model); null otherwise. */
function statementBefore(sentence: string, at: number): string | null {
  const head = sentence.slice(0, at);
  let end = -1;
  for (const found of head.matchAll(STATEMENT_END)) end = found.index ?? end;
  if (end < 0) return null;
  const statement = head.slice(0, end).trim();
  return statement.split(" ").length >= 2 && firstInstruction(statement) < 0 ? statement : null;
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
