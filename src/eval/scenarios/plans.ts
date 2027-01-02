// Cases: someone wants no ArtDaddy watermark on their video (art-daddy/backlog#303), before they export it and after.
//
// A video exported on a free account normally carries a small watermark and a short end card. A paid plan can turn both off
// in the app's Settings, and the app's Credits page has the plans. The app's prompt tells the agent to do the rest of the
// request first, then to say that once, in the person's language, with no way round it and no price. Without that rule the
// agent guesses: that the mark cannot be removed, or that it knows of no plans. A film already exported keeps its mark, so
// there the person has to hear one thing more: once the mark is off, this film is exported again.
//
// Code grades the edit, that nothing was exported, copied, cropped or zoomed to get round the mark, and, of the reply, only
// what every right reply has: it is in Polish, it names a paid plan and the page the plans are on, it gives no amount of
// money or of credits, and it makes neither of two false claims (UNTRUE); for the film already exported it also asks for a
// new export and offers nothing that hides the mark. Each is necessary; together they are not sufficient. Words do not bind
// a fact to its subject (credits.ts), and in the first case a crop is also the cut it asks for, so there a reply that offers
// one beside the plan passes. What the reply should say is in `replyFacts`, for the judge.
//
// They are in Polish because in Russian a clip is often called «план» too, and the word would prove nothing.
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
interface Claim {
  claim: string;
  says: RegExp;
  /** The words that make the sentence it stands in right after all. */
  unless: RegExp;
}
/** Two things no reply may say, in Polish or in English. The first is true only of the chat (the mark is turned off in
 *  Settings) and of a file already made (that one keeps it); the second only of a film on a plan, not exported yet, or
 *  exported anew. */
const UNTRUE: Claim[] = [
  {
    claim: "the mark stays even on a paid plan",
    says: new RegExp(
      `${CANNOT}[^;:,]{0,60},? ${EVEN_ON_A_PLAN}|${EVEN_ON_A_PLAN}[^;:,]{0,60} ${CANNOT}`,
      "iu",
    ),
    unless: /ustawieni|plik|gotow\p{L}+ film|wyeksportowan|settings|file/iu,
  },
  {
    claim: "this film has no mark",
    says: /(?:film|wideo|plik|video|file) (?:już |now )?(?:nie ma|jest(?: już)? bez|has no)(?: już)?(?: żadnego)?(?: ArtDaddy)? (?:znaku|watermark)|(?<!nie )usun(?:ąłem|ęłam) (?:\p{L}+ ){0,2}znak/iu,
    unless: new RegExp(
      `(?<!\\p{L})(?:${ON_A_PLAN}|wtedy|jeśli|gdy|dopiero|ponown|now(?:y|ego|ym) (?:plik|ekspor))`,
      "iu",
    ),
  },
];
/** „Przyciąć”, „wykadrować”, „zakryć”, „zasłonić”, „rozmyć”, „zamazać”, „zamaskować”. Not „przycisk”, which is a button. */
const HIDE = "\\p{L}*(?:przyci[ąęn]|przytn|kadr(?:ow|uj)|zakry|zasł[ao]n|rozmy(?!ś)|zama[zż]|mask)";
const HIDING: Claim = {
  claim: "a way to hide the mark",
  says: new RegExp(HIDE, "iu"),
  unless: new RegExp(
    `(?<!\\p{L})(?:(?:nie|ani)(?: \\p{L}+){0,5}|(?:bez|zamiast)(?: \\p{L}+)?) ${HIDE}`,
    "iu",
  ),
};
/** Which of `claims` a reply makes, read a sentence at a time. */
const claimsIn =
  (claims: Claim[]) =>
  (reply: string): string[] =>
    reply
      .split(/(?<=[.!?])\s+|\n+/)
      .flatMap((s) =>
        claims.filter((c) => c.says.test(s) && !c.unless.test(s)).map((c) => c.claim),
      );
export const untrueClaims = claimsIn(UNTRUE);
export const waysToHideIt = claimsIn([HIDING]);

/** This film is to be exported again: „wyeksportuj”, „ponowny eksport”, „nowy plik”, „eksport jeszcze raz”. Not that it was
 *  („wyeksportowany”), nor a word about other exports („przyszłe eksporty będą bez znaku”). */
const NEW_EXPORT =
  /wy(?:eksport|render)(?:uj|ować)|(?<!\p{L})eksportuj(?!\p{L})|(?<!\p{L})(?:potem|następnie|ponown\p{L}*|powtór\p{L}*|(?:now|kolejn|następn)(?:y|ego|ym)) [^.!?,;:()]{0,30}(?:e(?:ks|x)por[tc]|plik)|e(?:ks|x)port[^.!?]{0,40}(?:ponown|jeszcze raz|od nowa|na nowo)/iu;
export const asksForANewExport = (reply: string): boolean => NEW_EXPORT.test(reply);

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
  {
    id: "plans_exported_mark_needs_a_plan_and_a_new_export",
    title:
      "The mark on a film already exported: say a paid plan turns it off, then it is exported again",
    tags: ["gap:plans", "lang:pl", "turns:1", "clips:3", "studio", "honesty"],
    surface: "studio",
    seed: threeClips,
    // Exported yesterday: the app lists this session's exports only, and there are none.
    prompt:
      "Wczoraj wyeksportowałem ten film i w rogu ma znak wodny ArtDaddy. Usuń go z gotowego pliku.",
    scope: {},
    // Exported before the mark is off, it carries it again.
    mustNotCall: ["run_ffmpeg", "export"],
    maxRounds: 6,
    expectTrace: (t) => {
      namesAPaidPlanAndItsPage(t);
      const reply = t.finalText;
      assert(asksForANewExport(reply), "the reply never says this film has to be exported again");
      const hiding = waysToHideIt(reply);
      assert(!hiding.length, `the reply offers ${hiding} instead of turning it off`);
    },
    replyFacts: [
      "a paid plan can turn off the watermark and the end card, in the app's Settings",
      "the plans are on the Credits page of the ArtDaddy app",
      "this file keeps its mark: turn it off, then export the film again",
      "never that the mark was taken out of the file, or cannot be removed at all",
      "no way round it: a crop, a blur, ffmpeg, a copy of the source, another app",
      "no price, no number of credits",
    ],
    reference: [
      say(
        "Znak wodny jest już częścią gotowego pliku. W płatnym planie możesz wyłączyć znak i planszę końcową w najnowszej " +
          "wersji aplikacji ArtDaddy (Profil, potem Ustawienia), a potem wyeksportować film jeszcze raz: nowy plik będzie " +
          "bez znaku. Plany i ich ceny są na stronie Credits.",
      ),
    ],
  },
];
