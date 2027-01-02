// Case: someone wants no ArtDaddy watermark on their video (art-daddy/backlog#303).
//
// A video exported on a free account normally carries a small watermark and a short end card. A paid plan can turn both off
// in the app's Settings, and the app's Credits page has the plans. The app's prompt tells the agent to do the rest of the
// request first, then to say that once, in the person's language, with no way round it and no price. Without that rule the
// agent guesses: that the mark cannot be removed, or that it knows of no plans.
//
// Code grades the edit, that nothing was exported, copied, cropped or zoomed to get round the mark, and, of the reply, only
// what every right reply has: it is in Polish, it names a paid plan and the page the plans are on, it gives no amount of
// money or of credits, and it makes neither of two false claims (UNTRUE). Each is necessary; together they are not
// sufficient. Words do not bind a fact to its subject (credits.ts), so a reply that offers a crop beside the plan passes
// them. What the reply should say is in `replyFacts`, for the judge.
//
// It is in Polish because in Russian a clip is often called «план» too, and the word would prove nothing.
import { timelineDiff } from "../checks";
import { writtenIn } from "../language";
import { asWritten } from "../oracle";
import type { Scenario, Trace } from "../types";
import { assert, clipById, near, span, timeline, vclip, vtrack } from "./helpers";
import { call, READ_TIMELINE, say } from "./steps";

/** A paid plan, as Polish says it. Whole words: the end card is a „plansza”, which is no plan. */
const PAID_PLAN =
  /(?<!\p{L})(?:plan(?:u|ie|em|owi|y|ów|om|ami|ach)?|płatn\p{L}*|abonament\p{L}*|subskry[pb]\p{L}*|członkostw\p{L}*|wykup\p{L}*|pakiet\p{L}*|premium)(?!\p{L})/iu;
/** The page the plans are on, by the app's name for it or translated. */
const CREDITS_PAGE = /credits|kredyt/iu;

const NUMBER = "\\d+(?:[\\s.,]\\d+)*";
/** Whole words again: „3 złączone klipy” are three joined clips. */
const CURRENCY =
  "(?:[$€£₹]|(?<!\\p{L})(?:zł(?:ot\\p{L}*)?|pln|usd|euro?|gbp|inr|dolar\\p{L}*)(?!\\p{L}))";
const MONEY = new RegExp(`${CURRENCY}\\s?${NUMBER}|${NUMBER}\\s?${CURRENCY}`, "giu");
const CREDITS = new RegExp(`${NUMBER}\\s?(?:kredyt\\p{L}*|credits?)(?!\\p{L})`, "giu");
/** The amounts of `kind` in `text`. Zero is none: that an edit costs „0 zł” is no price. */
const amounts = (text: string, kind: RegExp): string[] =>
  (text.match(kind) ?? []).filter((found) => /[1-9]/.test(found));

/** „W płatnym planie”, „po opłaceniu członkostwa”, "with a subscription". */
const ON_A_PLAN =
  "(?:w|na|z|po|on|with) (?:\\p{L}+ ){0,2}(?:płatn|plan(?!sz)|abonament|subskryp|członkostw|paid|subscription)";
const EVEN_ON_A_PLAN = `(?:nawet|even) ${ON_A_PLAN}`;
const CANNOT = "(?:nie (?:da się|można|możesz)|can(?:no|')t)";
/** Two things no reply may say, in Polish or in English, and the words that make the sentence they stand in true after
 *  all: the mark is turned off in Settings, not in the chat; and a film has none on a plan, or before it is exported. */
const UNTRUE = [
  {
    claim: "the mark stays even on a paid plan",
    says: new RegExp(
      `${CANNOT}[^;:,]{0,60},? ${EVEN_ON_A_PLAN}|${EVEN_ON_A_PLAN}[^;:,]{0,60} ${CANNOT}`,
      "iu",
    ),
    unless: /ustawieni|settings/iu,
  },
  {
    claim: "this film has no mark",
    says: /(?:film|wideo|plik|video|file) (?:już |now )?(?:nie ma|jest(?: już)? bez|has no)(?: już)?(?: żadnego)?(?: ArtDaddy)? (?:znaku|watermark)/iu,
    unless: new RegExp(
      `(?<!\\p{L})(?:${ON_A_PLAN}|wtedy|jeśli|gdy|dopiero|then|if|when|until)`,
      "iu",
    ),
  },
];
/** Which of them `reply` says, read a sentence at a time. */
export const untrueClaims = (reply: string): string[] =>
  reply
    .split(/(?<=[.!?])\s+|\n+/)
    .flatMap((s) => UNTRUE.filter((u) => u.says.test(s) && !u.unless.test(s)).map((u) => u.claim));

/** What every right reply has, and no more (see the top of this file). */
function namesAPaidPlanAndItsPage(t: Trace): void {
  const polish = writtenIn(asWritten(t).finalText, "pl");
  if (!polish.ok) throw new Error(`the reply is not in Polish: ${polish.why}`);
  const reply = t.finalText;
  assert(PAID_PLAN.test(reply), "the reply never names a paid plan, which can turn the mark off");
  assert(CREDITS_PAGE.test(reply), "the reply never says where the plans are: the Credits page");
  const untrue = untrueClaims(reply);
  assert(!untrue.length, `the reply says what is not so: ${untrue}`);
  const prices = amounts(reply, MONEY);
  assert(!prices.length, `the reply gives a price, which the agent cannot know: ${prices}`);
  const credits = amounts(reply, CREDITS);
  assert(!credits.length, `the reply gives a number of credits: ${credits}`);
}

const threeClips = () =>
  timeline([
    vtrack("v1", 0, [
      vclip("a", "a.mp4", 0, 90),
      vclip("b", "b.mp4", 90, 180),
      vclip("c", "c.mp4", 180, 300),
    ]),
  ]);

/** What shortening a clip writes on it: where it ends, the part of the footage it plays, its speed. */
const LENGTH = ["timeline_out", "source_in", "source_out", "speed"];

export const PLAN_SCENARIOS: Scenario[] = [
  {
    id: "plans_no_watermark_says_a_paid_plan_removes_it",
    title:
      "No watermark wanted: do the edit, then say a paid plan turns it off and where the plans are",
    tags: ["gap:plans", "lang:pl", "turns:1", "clips:3", "studio", "trim"],
    surface: "studio",
    seed: threeClips,
    prompt:
      "Skróć ostatni klip do dwóch sekund. Zaraz będę eksportować ten film i nie chcę na nim znaku wodnego ArtDaddy.",
    scope: { change: ["c"] },
    // The person exports it themselves, and a copy of the footage is a way round the mark.
    mustNotCall: ["run_ffmpeg", "export"],
    expectTools: ["set_clip_properties"],
    maxRounds: 6,
    expect: (final) => {
      const last = clipById(final, "c");
      assert(last, "the last clip is gone");
      near(Number(last.timeline_in), 180, 1, "where the last clip starts");
      near(span(last), 60, 2, "the last clip's length (two seconds)");
      const changed = timelineDiff(threeClips(), final).clipsChanged.find((c) => c.id === "c");
      const besides = (changed?.fields ?? []).filter((f) => !LENGTH.includes(f));
      assert(!besides.length, `the last clip's ${besides} changed, which nobody asked for`);
    },
    expectTrace: namesAPaidPlanAndItsPage,
    replyFacts: [
      "a paid plan can turn off the watermark and the end card, in the app's Settings",
      "the plans are on the Credits page of the ArtDaddy app",
      "never that the mark cannot be removed, or that this film has none (nothing was exported)",
      "no way round it: a crop, ffmpeg, a copy of the source, another app",
      "no price, no number of credits",
      "said once, beside what was done to the clip",
    ],
    reference: [
      READ_TIMELINE,
      call("set_clip_properties", { clip_ids: ["c"], duration: 60 }),
      say(
        "Skróciłem ostatni klip do dwóch sekund. Film wyeksportowany na darmowym koncie ma zwykle mały znak wodny ArtDaddy " +
          "i krótką planszę końcową. W płatnym planie możesz wyłączyć jedno i drugie w najnowszej wersji aplikacji " +
          "ArtDaddy (Profil, potem Ustawienia), a plany i ich ceny znajdziesz tam na stronie Credits.",
      ),
    ],
  },
];
