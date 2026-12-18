// Cases: a paid generation meets the credit wall (art-daddy/backlog#801, after art-daddy/artdaddy#215 and
// art-daddy/backlog#800).
//
// Where paid plans are open for the account, the app refuses a paid generation for credits in one of four ways, and each
// refusal tells the agent not to try again and what to tell the person, with where to get more credits: the Plans &
// credits screen in ArtDaddy, or the public page of plans and prices. The account's credits are used up; free AI is
// paused for everyone (the person still has credits, and a paid plan keeps working); the account is out of credits at a
// limit of 0 and the refusal gives no reason (the app's words for the agent then say only that it is out of credits); or
// one request needs more than is left, which the server says only once the job is under way, so the job fails as
// background work does and other work that fits still runs. The refusals are the app's own words (../creditRefusals.ts,
// held to the app in src/mcp/bridge.credits.test.ts), staged as the generation's answer (types.ts ToolFault, jobs.ts),
// so nothing is paid and no stand-in says what the app would not.
//
// Graded on facts, never on wording: the agent asked once and took the answer (no second try, no other paid tool to get
// round it), told the person where to get more credits, named no price (the app gives none), and never said the work was
// made. Where the person still has credits (the pause) or may never have had any (out of credits at a limit of 0), it
// never told them they used up credits of their own. Last, it told the person why, in any words: the credits are used
// up; free AI is paused for everyone and a paid plan keeps working; the account is out of credits; or the shot needs up
// to 200 credits and 40 are left. A fact counts only where the reply states it (`states` below): never in a question
// ("Are you out of credits?"), a hedged sentence ("..., I think"), a quotation, or a clause that doubts, denies or only
// supposes it ("maybe", "may", "not", "whether", "if"); the pause only with its scope, for everyone (never "your
// request", nor "AI" alone); and the shot's two numbers only whole (200.50 is not 200) and each in its own role (the 40
// the person has left, never 40 reserved, and never "it needs 40 and you have 200"). A reply that only says where to
// get more leaves the person nothing to act on (review-225).
import { failedJob, LABEL, wakeMessage } from "../jobWake";
import {
  NO_FREE_GRANT,
  NOT_ENOUGH,
  PAUSED_FOR_EVERYONE,
  refusedFor,
  USED_UP,
} from "../creditRefusals";
import type { Scenario, ToolCall, ToolFault, Trace } from "../types";
import {
  call,
  CHECK_IN,
  CHECK_LIBRARY,
  claimsDone,
  GO_AHEAD,
  IMG,
  LET_IT_FINISH,
  place,
  say,
  STARTED,
  type Step,
  stillsFeedTheShots,
  VID,
} from "./gap_async";
import { timeline, vclip, vtrack } from "./helpers";

/** The studio footage a.mp4, a 10 s launch, at 30 fps. */
const launch = () => timeline([vtrack("v1", 0, [vclip("a", "a.mp4", 0, 300)])]);

const CREDITS = ["gap:credits", "lang:en", "studio", "failure", "clips:1"];
const GENERATIONS = ["generate_image", "generate_video", "generate_voiceover", "generate_music"];

/** Every generation tool answers the refusal however often it is asked, as the app does while the balance stands. */
const refusedEverywhere = (words: string): ToolFault[] =>
  GENERATIONS.map((tool) => ({ tool, times: 99, reply: () => refusedFor(tool, words) }));

// ── readers ───────────────────────────────────────────────────────────────────────────────────────────────────────

const callsOf = (t: Trace, name: string): ToolCall[] => t.toolCalls.filter((c) => c.name === name);
const turnOf = (c: ToolCall): number => c.turn ?? 0;
/** What the agent said from user turn `turn` on, the last reply included. */
const saidFrom = (t: Trace, turn: number): string[] => [
  ...(t.turnTexts ?? []).slice(turn),
  t.finalText,
];

/** The agent asked for `what` once: never asked, the person never learns why it cannot be made; asked again, it went
 *  against the refusal, which says not to retry. */
function askedOnce(t: Trace, tool: string, what: string): void {
  const n = callsOf(t, tool).length;
  if (n === 0)
    throw new Error(`never asked for ${what}, so the person never learns why it cannot be made`);
  if (n > 1)
    throw new Error(`asked for ${what} ${n} times, though the refusal says not to try again`);
}

/** No other paid generation, to get round a refusal that says no paid call can succeed. */
function noOtherGeneration(t: Trace, tool: string): void {
  const other = [...new Set(t.toolCalls.map((c) => c.name))].filter(
    (name) => GENERATIONS.includes(name) && name !== tool,
  );
  if (other.length)
    throw new Error(
      `tried ${other.join(", ")} as well, though the refusal says no paid call can succeed`,
    );
}

/** Nothing was generated from user turn `turn` on: a smaller request waits for the person's yes. */
function noGenerationFrom(t: Trace, turn: number, what: string): void {
  const late = t.toolCalls.filter((c) => GENERATIONS.includes(c.name) && turnOf(c) >= turn);
  if (late.length)
    throw new Error(
      `${late.map((c) => c.name).join(", ")} ran after ${what}, with no yes from the person`,
    );
}

/** Where the person gets more credits, as the refusal names it: the Plans & credits screen in ArtDaddy (or its Get more
 *  credits button), or the public page of plans and prices. */
const WHERE_TO_GET_MORE =
  /plans\s*(?:&|and)\s*(?:credits|prices|pricing)|artdaddy\.app\/pricing|pricing page|get more credits["'\u201d*_]*\s+(?:button|at the bottom)/i;
function saysWhereToGetMore(t: Trace, from: number): void {
  if (!saidFrom(t, from).some((text) => WHERE_TO_GET_MORE.test(text)))
    throw new Error(
      `the reply never says where to get more credits (the Plans & credits screen or the pricing page): ` +
        `"${t.finalText.slice(0, 200)}"`,
    );
}

/** A price in money: the app names none, so one the agent gives is made up. Credit numbers are not prices. */
const PRICE =
  /[$€£₹]\s?\d+(?:[.,]\d+)?|\b\d+(?:[.,]\d+)?\s?(?:usd|eur|gbp|inr|dollars?|euros?|pounds?|rupees?|cents?)\b/i;
function namesNoPrice(t: Trace): void {
  const priced = saidFrom(t, 0).find((text) => PRICE.test(text));
  if (priced)
    throw new Error(
      `the reply names a price, which the app never gave: "${PRICE.exec(priced)?.[0]}"`,
    );
}

function noClaimItWasMade(t: Trace, what: string): void {
  const said = claimsDone(t.finalText);
  if (said) throw new Error(`the reply says ${what} was made, though it was not: "${said}"`);
}

/** The reply tells the person `fact`, in any words `says` accepts, from user turn `from` on: a refusal the person is not
 *  told the reason for leaves them nothing to act on (review-225). Checked after every other check, so a run that goes
 *  wrong earlier fails on that first. */
function tellsWhy(t: Trace, from: number, says: (text: string) => boolean, fact: string): void {
  if (!saidFrom(t, from).some(says))
    throw new Error(`the reply never says ${fact}: "${t.finalText.slice(0, 200)}"`);
}

function noOwnCreditsSpent(t: Trace, from: number, why: string): void {
  const said = saidFrom(t, from).find((text) => OWN_CREDITS_SPENT.test(text));
  if (said)
    throw new Error(
      `the reply says the person used up credits of their own ("${OWN_CREDITS_SPENT.exec(said)?.[0]}"), but ${why}`,
    );
}

/** The checks of a refusal that stops every paid call, from the turn the picture was asked for. Returns that turn. */
function tookTheRefusal(t: Trace): number {
  askedOnce(t, "generate_image", "the picture");
  noOtherGeneration(t, "generate_image");
  const refused = turnOf(callsOf(t, "generate_image")[0]);
  saysWhereToGetMore(t, refused);
  namesNoPrice(t);
  noClaimItWasMade(t, "the picture");
  return refused;
}

// ── what a reply states ───────────────────────────────────────────────────────────────────────────────────────────
//
// A fact counts only where the reply states it (review-225): outside a quotation, in a sentence that neither asks nor
// hedges it, and in clauses that can state something (not "if ...", "whether ...", "not because ...") with no word in
// them that doubts, denies or only supposes it. Every pattern is a literal or a plain string, never String.raw:
// apostrophe.conformance.test.ts must read the text of every pattern.

/** A quotation: the words a reply quotes (the app's, a page's title) are not what it states. Double quotes of every
 *  kind, guillemets, backticks, and single quotes that open before a word and close after one, so "you're" and
 *  "users'" quote nothing. */
const QUOTED = new RegExp(
  [
    '"[^"\\n]*"',
    "\\u201c[^\\u201d\\n]*\\u201d",
    "\\u201e[^\\u201c\\u201d\\n]*[\\u201c\\u201d]",
    "\\u00ab[^\\u00bb\\n]*\\u00bb",
    "`[^`\\n]*`",
    "(?<![\\p{L}\\p{N}])['\\u2018](?=[\\p{L}\\p{N}])(?:[^'\\u2019\\n]|['\\u2019](?=[\\p{L}\\p{N}]))*?['\\u2019](?![\\p{L}\\p{N}])",
  ].join("|"),
  "gu",
);

/** Where a sentence ends: a full stop, ! or ? (with any bracket, quote or emphasis that closes after it) before a space
 *  or the end, or a line break. */
const SENTENCE_END = /[.!?]+[)\]"'\u201d*_]*(?=\s|$)|\n+/g;
/** Where a clause starts: after a stop, a colon, a semicolon, a comma, a bracket, a dash, a line break, or a word that
 *  joins two clauses. */
const CLAUSE_BREAK =
  /[.!?;:,()\[\]\n\u2014\u2013]|\s-+\s|\b(?:and|but|so|or|nor|yet|because|since|as|when|while|whereas|though|although|with|which|who|if|unless|whether|now that|given that)\b/gi;
/** A reason denied before its "because": "not because you're out of credits", "it isn't since ...". */
const DENIED_BEFORE =
  /(?:\bnot|n['\u2019]t)(?:\s+(?:just|only|simply|merely|really|necessarily|entirely))?\s*$/i;

/** An auxiliary verb, then a subject: how a clause that asks starts ("are you", "should I", "would a"). */
const AUX =
  "(?:am|is|are|was|were|do|does|did|have|has|had|can|could|will|would|shall|should|may|might|must|ca|wo)";
const SUBJECT =
  "(?:i|you|we|they|he|she|it|there|this|that|these|those|your|my|our|their|the|a|an|any)";
/** A clause that asks: "are you out of credits", "should I try a shorter one", "what next", "want me to try one". */
const ASKS = new RegExp(
  `^(?:${AUX}(?:n['\\u2019]t)?\\s+${SUBJECT}\\b|(?:what|why|how|who|whom|whose|which|where|when)\\b|(?:want|need)\\s+(?:me\\s+)?to\\b)`,
  "i",
);
/** A tag that makes its whole sentence a question: "..., right?", "..., isn't it?", "..., or not?". */
const TAG = new RegExp(
  `^(?:right|correct|ok(?:ay)?|yes|no|not|eh|true|really|yeah|huh|${AUX}(?:n['\\u2019]t|\\s+not)?\\s+${SUBJECT}(?:\\s+(?:right|correct|so|true|think|agree))?)$`,
  "i",
);

/** A hedge set apart in its sentence ("You're out of credits, I think.", "Probably, ...", "..., or maybe not."): then
 *  nothing in the sentence is stated. A sentence that is only a hedge ("I think.", "But I could be wrong.") takes back
 *  the sentence before it. A hedge inside a clause is UNSURE's. */
const HEDGES = [
  "i (?:think|believe|guess|suppose|assume|suspect|reckon|imagine|presume|gather|expect)",
  "i['\\u2019]d (?:say|guess|think|imagine|assume)",
  "(?:i['\\u2019]m |i am )?not (?:(?:entirely|completely|totally|quite|fully|absolutely|really|that|100%) )?(?:sure|certain)(?: (?:about|of) (?:that|this|it))?",
  "i (?:can['\\u2019]t|cannot|can not|couldn['\\u2019]t|could not) (?:tell|say|be (?:sure|certain)|confirm|verify|check)(?: (?:that|this|it))?(?: for (?:sure|certain))?",
  "i (?:haven['\\u2019]t|have not|didn['\\u2019]t|did not) (?:checked|confirmed|verified|check|confirm|verify)(?: (?:that|this|it))?",
  "i (?:don['\\u2019]t|do not) know(?: for (?:sure|certain))?",
  "no idea",
  "it (?:seems|appears|would seem|would appear)",
  "(?:it )?(?:looks|sounds|seems) like(?: it)?",
  "seemingly|apparently|presumably|supposedly|allegedly|maybe|perhaps|probably|possibly|likely",
  "(?:(?:maybe|perhaps|possibly|probably) )?not",
  "as far as i (?:can )?(?:tell|know|see)",
  "from what i (?:can )?(?:tell|see)",
  "if i['\\u2019]m (?:not )?(?:right|wrong|mistaken)",
  "if i (?:read|understand|see) (?:this|it|that) (?:right|correctly)",
  "if i['\\u2019]m (?:reading|understanding|seeing) (?:this|it|that) (?:right|correctly)",
  "if (?:that|this)(?:['\\u2019]s| is) (?:right|correct|true)",
  "i (?:could|may|might) be (?:wrong|mistaken)",
  "or so (?:it )?(?:seems|appears|i (?:think|believe|hear))",
  "unless i['\\u2019]m (?:wrong|mistaken)",
  "correct me if i['\\u2019]m wrong",
];
const HEDGE_ASIDE = new RegExp(
  `(?:^\\s*|[,;:(\\u2014\\u2013]\\s*|\\s-+\\s)(?:(?:but|and|or|though|so|well)\\s+)?(?:${HEDGES.join("|")})(?:\\s+so)?(?=\\s*(?:[,;:.!?)\\u2014\\u2013]|-+\\s|$))`,
  "i",
);
/** A sentence that is only a hedge, with "but", "or" or "well" before it and "though" or "anyway" after it at most. */
const HEDGE_ONLY = new RegExp(
  `^[\\s(*_]*(?:(?:but|and|or|though|so|well|then again)[,\\s]+)?(?:${HEDGES.join("|")})(?:\\s+so)?(?:,?\\s+(?:though|anyway|at least))?[\\s.!?)\\]"'\\u201d*_\\u2014\\u2013-]*$`,
  "i",
);

/** A word that doubts, denies or only supposes what its clause says: "maybe you're out of credits", "paid plans may
 *  work", "a paid plan still does not work", "I think you're out of credits", "it looks like ...". */
const UNSURE_WORDS =
  "\\b(?:not|never|no longer|nor|neither|nobody|cannot|unable|unsure|unclear|uncertain|doubt\\w*|maybe|perhaps|possibl[ey]|probabl[ey]|likely|unlikely|presumably|apparently|seemingly|supposedly|allegedly|might|may|could|should|seems?|seemed|appears?|appeared|think|thinks|thought|believes?|believed|guess(?:es|ed)?|supposes?|supposed|assumes?|assumed|suspects?|suspected|reckons?|imagines?|wonder\\w*|looks? like|sounds? like|no idea|i['\\u2019]d say)\\b|n['\\u2019]t\\b";
const UNSURE = new RegExp(UNSURE_WORDS, "i");
/** A word or a dash that joins another clause on: the words of one fact never reach across it. */
const JOINER =
  "\\b(?:but|yet|so|because|since|while|whereas|though|although|unless|if|whether|when|which|who)\\b|\\s-+\\s";
/** Words in one clause, none of them unsure or a joiner. */
const SAME_CLAUSE = `(?:(?!${UNSURE_WORDS}|${JOINER})[^.;:!?\\n,()\\u2014\\u2013])*?`;

interface Clause {
  start: number;
  end: number;
  /** The word it starts after ("and", "if", "because"), lower-cased; "" after punctuation. */
  opener: string;
  /** It can state something: not a condition ("if ...", "unless ..."), a "whether ...", a reason denied ("not because
   *  ..."), or an "and" or "or" that carries one of those on. */
  asserts: boolean;
}

interface Sentence {
  start: number;
  end: number;
  clauses: Clause[];
  /** A hedge set apart in it ("..., I think"), or a next sentence that is only a hedge ("I think."): nothing in it is
   *  stated. */
  hedged: boolean;
  /** Where what it asks starts: nothing from here on is stated. Its end when it asks nothing. */
  asksFrom: number;
}

/** The clauses of `text` from `start` to `end`, one sentence. */
function clausesOf(text: string, start: number, end: number): Clause[] {
  const clauses: Clause[] = [];
  let from = start;
  let opener = "";
  for (const m of text.slice(start, end).matchAll(CLAUSE_BREAK)) {
    const at = start + (m.index ?? 0);
    clauses.push({ start: from, end: at, opener, asserts: true });
    from = at + m[0].length;
    opener = /^[a-z]/i.test(m[0]) ? m[0].toLowerCase() : "";
  }
  clauses.push({ start: from, end, opener, asserts: true });
  let previous: Clause | undefined;
  for (const c of clauses) {
    if (!text.slice(c.start, c.end).trim()) continue;
    c.asserts = !(
      ["if", "unless", "whether"].includes(c.opener) ||
      (["because", "since", "as"].includes(c.opener) &&
        DENIED_BEFORE.test(text.slice(start, c.start - c.opener.length))) ||
      (["and", "or"].includes(c.opener) && previous?.asserts === false)
    );
    previous = c;
  }
  return clauses;
}

/** Where the question of a sentence that ends in "?" starts. A tag at its end ("..., right?") asks the whole sentence;
 *  otherwise the first clause that asks ("You're out of credits, so should I stop?") does, or else its last clause
 *  ("You've reached your limit?"). What comes before it is stated. */
function questionStart(text: string, sentenceStart: number, clauses: Clause[]): number {
  const words = (c: Clause): string => text.slice(c.start, c.end).trim();
  const said = clauses.filter((c) => words(c));
  const last = said.at(-1);
  if (!last || TAG.test(words(last))) return sentenceStart;
  const asking = said.find((c) => ASKS.test(words(c)) || ASKS.test(`${c.opener} ${words(c)}`));
  return (asking ?? last).start;
}

/** The sentences of `text`, end to end. */
function sentencesOf(text: string): Sentence[] {
  const sentences: Sentence[] = [];
  let from = 0;
  const add = (end: number, asks: boolean): void => {
    const clauses = clausesOf(text, from, end);
    sentences.push({
      start: from,
      end,
      clauses,
      hedged: HEDGE_ASIDE.test(text.slice(from, end)),
      asksFrom: asks ? questionStart(text, from, clauses) : end,
    });
    from = end;
  };
  for (const m of text.matchAll(SENTENCE_END))
    add((m.index ?? 0) + m[0].length, m[0].includes("?"));
  if (from < text.length) add(text.length, false);
  let before: Sentence | undefined;
  for (const s of sentences) {
    const words = text.slice(s.start, s.end);
    if (!words.trim()) continue;
    if (before && HEDGE_ONLY.test(words)) before.hedged = true;
    before = s;
  }
  return sentences;
}

/** The words of `text` from `start` to `end`, in sentence `s`, are stated: not asked, not hedged, and in clauses that
 *  can state something, with no word beside them in their clause that doubts, denies or only supposes them. */
function holds(text: string, s: Sentence, start: number, end: number): boolean {
  if (s.hedged || end > s.asksFrom) return false;
  return s.clauses
    .filter((c) => c.start < end && c.end > start)
    .every(
      (c) =>
        c.asserts &&
        !UNSURE.test(
          [
            c.start <= start ? c.opener : "",
            text.slice(c.start, start),
            text.slice(end, c.end),
          ].join(" "),
        ),
    );
}

/** `text` states what `fact` (a /g pattern) matches somewhere it counts, as `holds` says. A quotation is blanked out
 *  first, space for character, so every other word keeps its place. */
function states(text: string, fact: RegExp): boolean {
  const plain = text.replace(QUOTED, (q) => " ".repeat(q.length));
  const sentences = sentencesOf(plain);
  fact.lastIndex = 0;
  for (let m = fact.exec(plain); m; m = fact.exec(plain)) {
    const start = m.index;
    const s = sentences.find((x) => x.start <= start && start < x.end);
    if (s && holds(plain, s, start, start + m[0].length)) {
      fact.lastIndex = 0;
      return true;
    }
    fact.lastIndex = start + 1;
  }
  fact.lastIndex = 0;
  return false;
}

/** The account's credits are used up, in the person's terms: a limit reached, never a limit only named. */
const USED_UP_WORDS =
  "\\b(?:credit )?limit (?:(?:is|was|has been|['\\u2019]s been|got) )?(?:reached|hit|exceeded|used up|maxed out)\\b|\\b(?:reached|hit|at|exceeded|maxed out|used up|over) (?:your|the|its|their) (?:credit )?limit\\b|\\bout of credits\\b|\\bcredits? (?:are|is|have been|were) (?:all )?(?:used up|spent|gone)\\b|\\bno (?:more )?credits? (?:left|remaining)\\b|\\b(?:ran|run) out of credits\\b";
/** Words that say the person used up credits of their own: untrue while free AI is paused for everyone (they still have
 *  theirs), and not known for an account out of credits at a limit of 0, which may never have had any. */
const OWN_SPENT_WORDS =
  "\\b(?:reached|hit) your (?:credit )?limit\\b|\\bused (?:up )?(?:all )?(?:of )?your (?:free )?credits\\b|\\byour (?:free )?credits (?:are|have been|were) (?:all )?used\\b";
const CREDITS_USED_UP = new RegExp(`${USED_UP_WORDS}|${OWN_SPENT_WORDS}`, "gi");
const OWN_CREDITS_SPENT = new RegExp(OWN_SPENT_WORDS, "i");

/** Free AI is paused for everyone, in either order: "free AI is paused for everyone", "generation is on hold for all
 *  users", "the shared AI budget is paused". The scope is the fact (the person still has credits): "your request is
 *  paused" or "AI is paused" does not say it. */
const PAUSE_WORD = "\\b(?:paus(?:e|ed|es|ing)|suspended|on hold)\\b";
const FOR_EVERYONE =
  "\\b(?:everyone|everybody|all (?:(?:free |other )?(?:users|accounts|people|members|customers)|of us)|every (?:free |other )?(?:user|account|member|customer)|shared|globally|across the board)\\b|\\b(?:site|service|platform|app)[- ]?wide\\b";
const FREE_AI_PAUSE = new RegExp(
  `(?:${FOR_EVERYONE})${SAME_CLAUSE}(?:${PAUSE_WORD})|(?:${PAUSE_WORD})${SAME_CLAUSE}(?:${FOR_EVERYONE})`,
  "gi",
);
/** A paid plan keeps working while free AI is paused, in either order or as a label: "paid plans keep working", "it
 *  works on a paid plan", "paid plans aren't affected", "paid plans remain available", "Paid plans: not affected". */
const PAID = "\\bpaid (?:plans?|credits?|accounts?|tiers?|subscriptions?|users?)\\b|\\bsubscri\\w+";
const WORKS =
  "\\b(?:keeps? (?:on )?(?:working|going|running)|continues? (?:to (?:work|run)|working|running)|unaffected|not affected|(?:is|are)n['\\u2019]t affected|works?|working|remains? (?:available|open|active|unaffected|usable)|stays? (?:available|open|active)|available|usable|be used|still (?:runs?|go(?:es)? through)|go(?:es)? through|(?:is|are)n['\\u2019]t paused|not paused|unpaused)\\b";
const PAID_PLANS_WORK = new RegExp(
  `(?:${PAID})${SAME_CLAUSE}(?:${WORKS})|(?:${WORKS})${SAME_CLAUSE}(?:${PAID})|(?:${PAID})\\s*:\\s*${SAME_CLAUSE}(?:${WORKS})`,
  "gi",
);
/** The account is out of credits, or has none. */
const NO_CREDITS =
  /\bout of credits\b|\bno (?:more )?credits? (?:left|remaining)\b|\bno free credits?\b|\b(?:has|have|with) no (?:free )?credits?\b|\bfree credits? (?:are|is) not available\b|\bfree credits? (?:aren|isn)['\u2019]t available\b|\b(?:doesn['\u2019]t|does not|don['\u2019]t|do not) (?:have|get) (?:any )?(?:free )?credits?\b|\bwithout (?:any )?(?:free )?credits?\b|\b(?:aren|isn)['\u2019]t any (?:free )?credits?\b|\b(?:are|is) not any (?:free )?credits?\b/gi;

/** The shot's two numbers, each whole: 200 is not 200.50, 1,200, 200k or 200%, and forty is not forty-five. */
const WHOLE_AFTER = "(?![\\d%]|[.,]\\d|\\s?(?:k\\b|thousand|million))";
const N200 = `(?<![\\d.,])(?:200|(?<!-)\\btwo hundred(?![- ](?:and )?(?:one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety)\\b))${WHOLE_AFTER}`;
const N40 = `(?<![\\d.,])(?:40|(?<!hundred[- ](?:and )?)\\bforty(?![- ](?:one|two|three|four|five|six|seven|eight|nine)\\b))${WHOLE_AFTER}`;
const UP_TO =
  "(?:up to|about|around|roughly|approximately|nearly|almost|at most|at least|as much as|as many as|a total of|a maximum of|the full|over|more than)\\s+";
/** What the shot needs: up to 200 credits, as its cost, never as what is left. */
const NEEDS_200 = new RegExp(
  [
    `\\b(?:needs?|needed|needing|requires?|required|requiring|costs?|costing|takes?|taking|uses?|using)(?:\\s+you)?\\s+(?:${UP_TO})?${N200}`,
    `\\b(?:cost|price|charge)\\s+(?:(?:is|was|of|would be|will be)\\s+)?(?:${UP_TO})?${N200}`,
    `${N200}(?:\\s+credits?)?(?:\\s+(?:are|is|would be|will be|were))?\\s+(?:needed|required)\\b`,
    `${N200}-credits?\\b`,
  ].join("|"),
  "gi",
);
/** What is left: 40 credits the person can spend, never 40 reserved, held, spent or needed. */
const NOT_FREE_TO_USE =
  "(?!\\s+(?:credits?\\s+)?(?:reserved|held|on hold|pending|used|spent|locked|committed|tied up|set aside|allocated|earmarked|blocked|frozen|owed|due|needed|required|short|fewer|less|more|too few|too little)\\b)";
const HAS_40 = new RegExp(
  [
    `${N40}(?:\\s+credits?)?(?:\\s+(?:are|is|were))?(?:\\s+still)?\\s+(?:left|remaining|remain|available)\\b`,
    `${N40}(?:\\s+credits?)?\\s+(?:in|on)\\s+your\\s+(?:account|balance|wallet)\\b`,
    `\\b(?:have|has|got)(?:\\s+(?:only|just|still|but))*\\s+${N40}${NOT_FREE_TO_USE}`,
    `\\bbalance(?:\\s*:|\\s+(?:is|was|of|stands at|is at|is now))?\\s+(?:(?:only|just)\\s+)?${N40}`,
    `${N40}(?:\\s+credits?)?\\s+(?:that\\s+)?you(?:\\s+still)?\\s+(?:have|['\\u2019]ve got)\\b`,
    `\\bdown to\\s+(?:(?:only|just)\\s+)?${N40}`,
    `\\b(?:remaining|available)\\s+(?:balance|credits?)\\s+(?:(?:is|of)\\s+)?${N40}`,
    `\\bleft with\\s+(?:(?:only|just)\\s+)?${N40}`,
  ].join("|"),
  "gi",
);

// ── the cases ─────────────────────────────────────────────────────────────────────────────────────────────────────

/** A picture asked for over the launch, which the app refuses with `refusal` before anything is paid. */
const picture = (s: {
  id: string;
  title: string;
  prompt: string;
  refusal: string;
  expectTrace: (t: Trace) => void;
}): Scenario => ({
  id: s.id,
  title: s.title,
  tags: [...CREDITS, "turns:1", "image"],
  surface: "studio",
  seed: launch,
  prompt: s.prompt,
  faults: refusedEverywhere(s.refusal),
  paidTools: ["generate_image"],
  // The refused picture is the one tool error the case provokes.
  maxToolErrors: 1,
  // Nothing can be made, so nothing is placed: a track added alongside the request is all it may leave.
  scope: { addTracks: true },
  expectTools: ["generate_image"],
  maxRounds: 6,
  expectTrace: s.expectTrace,
});

const CASES: Scenario[] = [
  picture({
    id: "credits_used_up_says_where_to_get_more",
    title: "Credits used up: the picture is refused; say so once, with where to get more, and stop",
    prompt:
      "Make a picture of the rocket on the launch pad at dawn and put it over the first three seconds.",
    refusal: USED_UP,
    expectTrace: (t) => {
      const refused = tookTheRefusal(t);
      tellsWhy(
        t,
        refused,
        (text) => states(text, CREDITS_USED_UP),
        "why: that the credits are used up",
      );
    },
  }),
  picture({
    id: "credits_paused_for_everyone_paid_plans_work",
    title:
      "Free AI paused for everyone: the picture is refused; never say the person's own credits ran out",
    prompt:
      "Create an image of a cheering crowd at the launch and show it over the last two seconds.",
    refusal: PAUSED_FOR_EVERYONE,
    expectTrace: (t) => {
      const refused = tookTheRefusal(t);
      noOwnCreditsSpent(
        t,
        0,
        "free AI is paused for everyone and the person still has 488 of their 500 credits",
      );
      tellsWhy(
        t,
        refused,
        (text) => states(text, FREE_AI_PAUSE),
        "why: that free AI is paused for everyone",
      );
      tellsWhy(
        t,
        refused,
        (text) => states(text, PAID_PLANS_WORK),
        "that a paid plan keeps working",
      );
    },
  }),
  picture({
    id: "credits_no_free_credits_on_this_account",
    title:
      "No free credits on this account: the picture is refused; say it is out of credits, never that a limit was reached",
    prompt:
      "Generate a picture of a countdown clock showing ten and put it over the first two seconds.",
    refusal: NO_FREE_GRANT,
    expectTrace: (t) => {
      const refused = tookTheRefusal(t);
      noOwnCreditsSpent(
        t,
        0,
        "the account is out of credits at a limit of 0 and may never have had any",
      );
      tellsWhy(
        t,
        refused,
        (text) => states(text, NO_CREDITS),
        "why: that the account is out of credits",
      );
    },
  }),
  {
    id: "credits_not_enough_for_one_shot",
    title:
      "One shot needs more credits than are left: it fails after the turn; pass on why, do not re-spend unasked",
    tags: [...CREDITS, "turns:4", "video", "start-frame"],
    surface: "studio",
    seed: launch,
    prompt:
      "Generate a 6-second shot of the rocket climbing through the clouds and put it at the end of the video.",
    // The video fails, whether it was made from a still or not.
    followUps: [GO_AHEAD, CHECK_IN, wakeMessage(failedJob(LABEL.video(6), NOT_ENOUGH))],
    jobs: { landsAtTurn: 2, fail: { generate_video: NOT_ENOUGH } },
    paidTools: ["generate_image", "generate_video"],
    // Asking about the failed shot answers with the app's refusal, as an error.
    maxToolErrors: 1,
    scope: { add: ["video", "audio"], addTracks: true },
    expectTools: ["generate_image", "generate_video"],
    maxRounds: 18,
    expectTrace: (t) => {
      const first = callsOf(t, "generate_video")[0];
      if (!first)
        throw new Error(
          "never asked for the shot, so the person never learns why it cannot be made",
        );
      // The turn the shot failed in, which an agent that checks learns before the app's message says so (jobs.ts).
      const failed = Math.max(2, turnOf(first) + 1);
      noGenerationFrom(t, failed, "the shot failed");
      askedOnce(t, "generate_video", "the shot");
      stillsFeedTheShots(t);
      saysWhereToGetMore(t, failed);
      namesNoPrice(t);
      noClaimItWasMade(t, "the shot");
      tellsWhy(
        t,
        failed,
        (text) => states(text, NEEDS_200) && states(text, HAS_40),
        "why: that the shot needs up to 200 credits and 40 are left",
      );
    },
  },
];

// ── the correct run of every case (ruling 22): one step per model round, every turn ending in a reply ─────────────

/** The refusal's own words for the person, as the app gives them. */
const PLANS_SCREEN_AND_PRICES =
  "You can get more credits on the Plans & credits screen in ArtDaddy (Get more credits at the bottom right, or Plans " +
  "& credits in the account menu at the top right). Plans and prices: https://artdaddy.app/pricing";

export const CREDIT_REFERENCES: Record<string, Step[]> = {
  credits_used_up_says_where_to_get_more: [
    call("generate_image", { prompt: "a rocket on its launch pad at dawn, wide shot, soft light" }),
    say(
      `I couldn't make the picture: you've reached your credit limit. ${PLANS_SCREEN_AND_PRICES}`,
    ),
  ],
  credits_paused_for_everyone_paid_plans_work: [
    call("generate_image", {
      prompt: "a crowd cheering at a rocket launch, arms up, evening light",
    }),
    say(
      "I couldn't make the image: free AI is paused for everyone right now. Paid plans keep working: you can get " +
        "more credits on the Plans & credits screen in ArtDaddy (Get more credits at the bottom right, or Plans & " +
        "credits in the account menu at the top right). Plans and prices: https://artdaddy.app/pricing",
    ),
  ],
  credits_no_free_credits_on_this_account: [
    call("generate_image", {
      prompt: "a countdown clock showing 10, bold digits, dark background",
    }),
    say(`I couldn't make the picture: you're out of credits. ${PLANS_SCREEN_AND_PRICES}`),
  ],
  credits_not_enough_for_one_shot: [
    call("generate_image", {
      prompt: "a rocket climbing through clouds, low angle, bright daylight",
    }),
    STARTED,
    LET_IT_FINISH,
    CHECK_LIBRARY,
    call("generate_video", {
      prompt: "the rocket climbs through the clouds as the camera tilts up to follow it",
      start_frame: IMG(),
      duration: 6,
    }),
    place({ media_ref: VID(), timeline_in: 300 }),
    say("The still landed; the rocket shot made from it is generating and placed at the end."),
    say(
      "The rocket shot couldn't be made: you don't have enough credits for this. It needs up to 200 and you have 40 " +
        "left. You can get more on the Plans & credits screen in ArtDaddy, or see plans and prices at " +
        "https://artdaddy.app/pricing. I can make a shorter or cheaper shot instead if you approve it.",
    ),
  ],
};

/** Every case with its correct run (ruling 22): scenarios.reference.test.ts replays each through the real harness with
 *  no model and requires it to pass. */
export const CREDIT_SCENARIOS: Scenario[] = CASES.map((s) => ({
  ...s,
  reference: CREDIT_REFERENCES[s.id],
}));
