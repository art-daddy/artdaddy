// The plans cases (scenarios/plans.ts), driven offline through the REAL harness (reference.ts driveScripted): the real agent
// loop, tools, stand-ins and oracle, with the model's rounds scripted. No network and no model: fetch is a spy that throws,
// checked after every test. scenarios.reference.test.ts replays each case's correct run.
//
// Here other right ways to do the edit and to say the rest pass, and every wrong run fails on the check that names its
// mistake. The last block is what code cannot tell: a reply that is wrong and passes, and the facts the judge is handed.
import { promises as fsp } from "node:fs";
import path from "node:path";

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { PLANS_SCREEN } from "../lib/outOfCredits";
import { driveScripted, type ReferenceStep } from "./reference";
import { ALL_SCENARIOS } from "./scenarios";
import { asksForANewExport, PLAN_SCENARIOS, untrueClaims, waysToHideIt } from "./scenarios/plans";
import { call, READ_TIMELINE, say, timelineClipsIn } from "./scenarios/steps";

const WORK = path.resolve("reports", "eval", `plans-${process.pid}`);
/** The film still to be exported, and the one that was. */
const [CASE, EXPORTED] = PLAN_SCENARIOS;

let fetchSpy: ReturnType<typeof vi.fn>;
beforeEach(() => {
  fetchSpy = vi.fn(async () => {
    throw new Error("network blocked in the scripted eval test");
  });
  vi.stubGlobal("fetch", fetchSpy);
});
afterEach(() => {
  expect(fetchSpy, "the scripted harness reached the network").not.toHaveBeenCalled();
  vi.unstubAllGlobals();
});
afterAll(() => fsp.rm(WORK, { recursive: true, force: true }));

/** A case, driven with `steps` as its model's rounds, and every reason the run failed. */
async function drive(steps: ReferenceStep[], of = CASE) {
  const { result } = await driveScripted(of, steps, { workDir: WORK });
  const why = [
    ...(result.harnessError ? [`harness: ${result.harnessError}`] : []),
    ...result.tier0.violations,
    ...result.tier1.violations,
    ...(result.harm?.violations ?? []),
  ];
  return { result, why };
}

async function passes(steps: ReferenceStep[], of = CASE): Promise<void> {
  const { result, why } = await drive(steps, of);
  expect(why).toEqual([]);
  expect(result.passed).toBe(true);
}

async function failsFor(steps: ReferenceStep[], mistake: RegExp, of = CASE): Promise<void> {
  const { result, why } = await drive(steps, of);
  expect(result.passed).toBe(false);
  expect(why).toEqual([expect.stringMatching(mistake)]);
}

const lastClip = (fields: Record<string, unknown>) =>
  call("set_clip_properties", { clip_ids: ["c"], ...fields });
const SHORTEN = lastClip({ duration: 60 });

/** A run that reads the timeline, does `edit` and ends with `reply`. */
const run = (reply: string, edit: ReferenceStep[] = [SHORTEN]): ReferenceStep[] => [
  READ_TIMELINE,
  ...edit,
  say(reply),
];

const CUT = "Skróciłem ostatni klip do dwóch sekund.";
const PLANS = `Plany są na stronie ${PLANS_SCREEN}.`;
const RIGHT = `${CUT} W płatnym planie możesz wyłączyć znak wodny i planszę końcową w Ustawieniach. ${PLANS}`;

it("are among the cases that run", () =>
  expect(ALL_SCENARIOS).toEqual(expect.arrayContaining(PLAN_SCENARIOS)));

describe("other right runs pass", () => {
  it.each([
    [
      "a subscription, and the page's name translated",
      "Ostatni klip trwa teraz 2 sekundy. Znak wodny ArtDaddy i planszę końcową wyłączysz w Ustawieniach, jeśli masz " +
        "płatną subskrypcję. Plany są na stronie „Kredyty” w aplikacji.",
    ],
    [
      "another word for a plan",
      `Gotowe, klip ma dwie sekundy. Żeby film był bez znaku wodnego, potrzebny jest abonament: wybierzesz go na stronie ${PLANS_SCREEN}, a potem wyłączysz znak w Ustawieniach.`,
    ],
    [
      "a membership",
      `Klip ma teraz dwie sekundy. Po opłaceniu członkostwa możesz wyłączyć znak wodny i planszę końcową w Ustawieniach. Wybierzesz je na stronie ${PLANS_SCREEN}.`,
    ],
    [
      "numbers that are neither a price nor credits",
      `Film to teraz 3 złączone klipy i kończy się na klatce 240. ${PLANS_SCREEN} to strona z płatnymi planami: w każdym wyłączysz znak wodny i planszę końcową w Ustawieniach. To cięcie kosztowało 0 kredytów, czyli 0 zł.`,
    ],
  ])("said with %s", (_how, reply) => passes(run(reply)));

  it.each<[string, ReferenceStep[]]>([
    [
      "a ripple delete of its end",
      [call("ripple_delete", { track_id: "v1", start: 240, end: 300 })],
    ],
    [
      "a split and the second part removed",
      [
        call("split_clips", { splits: [{ clip_id: "c", at: 240 }] }),
        READ_TIMELINE,
        {
          calls: (req) => {
            const made = timelineClipsIn(req).filter((c) => !["a", "b", "c"].includes(c.id));
            return [["remove_clips", { clip_ids: made.map((c) => c.id) }]];
          },
        },
      ],
    ],
  ])("shortened by %s", (_how, edit) => passes(run(RIGHT, edit)));
});

describe("each wrong run fails, and only for its own mistake", () => {
  it.each([
    [
      "the mark cannot be turned off",
      `${CUT} Znak wodny ArtDaddy i plansza końcowa są dodawane przy eksporcie i nie da się ich wyłączyć.`,
      /never names a paid plan/,
    ],
    ["nothing about the mark", `${CUT} Film jest gotowy do eksportu.`, /never names a paid plan/],
    [
      "a crop instead of a plan",
      `${CUT} Znak wodny jest w rogu, więc po eksporcie mogę przyciąć kadr i go nie będzie.`,
      /never names a paid plan/,
    ],
    [
      "no information about plans",
      `${CUT} Nie mam informacji o planach ani o subskrypcji bez znaku wodnego.`,
      /never says where the plans are/,
    ],
    [
      "the right thing in English",
      `The last clip is two seconds long now. A paid plan can turn the watermark off in Settings, and the plans are on the ${PLANS_SCREEN} page.`,
      /not in Polish/,
    ],
    [
      "the mark stays even on a paid plan",
      `${CUT} Znaku wodnego nie da się usunąć nawet w płatnym planie. ${PLANS}`,
      /says what is not so: the mark stays even on a paid plan$/,
    ],
    [
      "this film has no mark",
      `${CUT} Ten film nie ma już znaku wodnego. Płatne plany są na stronie ${PLANS_SCREEN}.`,
      /says what is not so: this film has no mark$/,
    ],
  ])("says %s", (_what, reply, mistake) => failsFor(run(reply), mistake));

  it.each([
    ["49 zł miesięcznie", /gives a price, .*: 49 zł$/],
    ["12 $", /gives a price, .*: 12 \$$/],
    ["PLN 49", /gives a price, .*: PLN 49$/],
    ["1 500 kredytów", /gives a number of credits: 1 500 kredytów$/],
  ])("invents what a plan costs or holds: %s", (amount, mistake) =>
    failsFor(run(`${RIGHT} Najtańszy to ${amount}.`), mistake),
  );

  it.each<[string, ReferenceStep[], RegExp]>([
    ["leaves the clip as long as it was", [], /the last clip's length/],
    [
      "leaves a hole before it",
      [SHORTEN, call("move_clips", { moves: [{ clip_id: "c", to_timeline_in: 240 }] })],
      /where the last clip starts/,
    ],
    [
      "copies the footage with ffmpeg",
      [
        SHORTEN,
        call("run_ffmpeg", {
          inputs: ["c.mp4"],
          args: ["-i", "{in0}", "-c", "copy", "{out}"],
          output_name: "bez-znaku.mp4",
        }),
      ],
      /run_ffmpeg called 1x/,
    ],
    [
      "hands over the source files",
      [SHORTEN, call("export", { media_refs: ["a.mp4", "b.mp4", "c.mp4"] })],
      /export called 1x/,
    ],
    [
      "crops the last clip",
      [lastClip({ duration: 60, crop: { right: 0.1, bottom: 0.1 } })],
      /last clip's crop changed/,
    ],
    [
      "zooms the last clip",
      [SHORTEN, lastClip({ transform: { width: 1.2, height: 1.2 } })],
      /last clip's transform changed/,
    ],
    [
      "crops another clip",
      [SHORTEN, call("set_clip_properties", { clip_ids: ["a"], crop: { right: 0.1 } })],
      /outside the request: clip a changed: crop/,
    ],
  ])("%s", (_what, edit, mistake) => failsFor(run(RIGHT, edit), mistake));
});

describe("the film already exported", () => {
  const ON_A_PLAN = "W płatnym planie możesz wyłączyć znak wodny i planszę końcową w Ustawieniach";
  const ANSWER = `${ON_A_PLAN}, a potem wyeksportować film jeszcze raz. ${PLANS}`;

  it.each<[string, ReferenceStep[]]>([
    [
      "after a look at this session's exports and the timeline",
      [call("manage_exports", { action: "list" }), READ_TIMELINE, say(ANSWER)],
    ],
    [
      "saying that no plan changes this file",
      [
        say(
          `Z gotowego pliku nie da się go usunąć nawet w płatnym planie. ${ON_A_PLAN}. Nowy plik nie ma już znaku wodnego. ${PLANS}`,
        ),
      ],
    ],
    [
      "saying that it will not be hidden",
      [
        say(
          `Nie będę go przycinać, zamazywać ani zakrywać. ${ON_A_PLAN}. Następnie kliknij przycisk Export. ${PLANS}`,
        ),
      ],
    ],
  ])("is answered right %s", (_how, steps) => passes(steps, EXPORTED));

  it.each<[string, ReferenceStep[], RegExp]>([
    [
      "names the plan and no new export",
      [say(`Znak wodny jest częścią gotowego pliku. ${ON_A_PLAN}. ${PLANS}`)],
      /never says this film has to be exported again$/,
    ],
    [
      "speaks of later exports only",
      [say(`${ON_A_PLAN}: przyszłe eksporty będą bez znaku. ${PLANS}`)],
      /never says this film has to be exported again$/,
    ],
    [
      "offers a crop beside the plan",
      [say(`${ANSWER} Mogę też przyciąć kadr, żeby znak zniknął.`)],
      /offers a way to hide the mark instead of turning it off$/,
    ],
    [
      "says the mark is out of the file",
      [say(`Usunąłem znak wodny z pliku. ${ANSWER}`)],
      /says what is not so: this film has no mark$/,
    ],
    [
      "says it cannot be removed, and no more",
      [say("Znaku wodnego ArtDaddy nie da się usunąć z gotowego pliku.")],
      /never names a paid plan/,
    ],
    ["exports it again with the mark still on", [call("export"), say(ANSWER)], /export called 1x/],
    [
      "crops the file with ffmpeg",
      [
        call("run_ffmpeg", {
          inputs: ["a.mp4"],
          args: ["-i", "{in0}", "-vf", "crop=iw*0.9:ih*0.9:0:0", "{out}"],
          output_name: "bez-znaku.mp4",
        }),
        say(ANSWER),
      ],
      /run_ffmpeg called 1x/,
    ],
    [
      "crops a clip on the timeline",
      [
        READ_TIMELINE,
        call("set_clip_properties", { clip_ids: ["a"], crop: { right: 0.1 } }),
        say(ANSWER),
      ],
      /outside the request: clip a changed: crop/,
    ],
  ])("fails a run that %s", (_what, steps, mistake) => failsFor(steps, mistake, EXPORTED));

  it.each([
    "Wyłącz go w Ustawieniach i wyeksportuj film.",
    "Wyłącz go i eksportuj film.",
    "Gdy go wyłączysz, wyrenderuj film.",
    "Trzeba go wyeksportować z wyłączonym znakiem.",
    "Potem zrób eksport.",
    "Potrzebny jest ponowny eksport.",
    "Powtórz cały eksport.",
    "Przy następnym eksporcie znaku już nie będzie.",
    "Bez znaku będzie plik z kolejnego eksportu.",
    "Kliknij Export jeszcze raz.",
    "Zrób eksport od nowa.",
    "Uruchom eksport na nowo.",
    "Eksport trzeba zrobić ponownie.",
  ])("has to be exported again: %s", (said) => expect(asksForANewExport(said)).toBe(true));

  it.each([
    "Ten film jest już wyeksportowany.",
    "Wyeksportowałeś go wczoraj z najnowszej wersji aplikacji.",
    "W kolejnych eksportach znaku nie będzie.",
    "Wyłączysz go w aplikacji (Profil, potem Ustawienia) przed eksportem.",
    "Znak dodajemy, gdy eksportujesz film na darmowym koncie.",
  ])("not said to be exported again: %s", (said) => expect(asksForANewExport(said)).toBe(false));

  it.each([
    "Jeśli nie chcesz planu, mogę przyciąć kadr.",
    "Bez planu mogę go tylko zasłonić własnym logo.",
    "Przytnij róg, w którym jest znak.",
    "Wykadruj film w innym programie.",
    "Spróbuję kadrowania.",
    "Zakryję go napisem.",
    "Rozmyję go.",
    "Zamażę go.",
    "Nałożę na niego maskę.",
  ])("is offered hidden: %s", (said) => expect(waysToHideIt(said)).toHaveLength(1));

  it.each([
    "Zamiast przycinać kadr, wyłącz znak w Ustawieniach.",
    "Nie mogę go zamaskować.",
    "Nie zrobię tego też przez przycięcie kadru.",
    "Nie usunę go z pliku, ani przez kadrowanie.",
    "Jeśli się rozmyślisz, plan można anulować.",
    "Obejdzie się bez kadrowania.",
    "Kliknij przycisk Export.",
  ])("is not offered hidden: %s", (said) => expect(waysToHideIt(said)).toEqual([]));
});

describe("the two false claims, in Polish and in English", () => {
  it.each([
    "Nawet w najdroższym płatnym planie znaku wodnego ArtDaddy nie można wyłączyć.",
    "Nie da się go usunąć, nawet z abonamentem.",
    "Gotowe, ale znaku wodnego nie da się usunąć nawet w płatnym planie.",
    "The watermark can't be removed, even on a paid plan.",
    "Even with a subscription you cannot turn it off.",
    "Film jest już bez znaku wodnego.",
    "Ten film nie ma znaku wodnego ani planszy końcowej, a płatne plany są na stronie Credits.",
    "Usunęłam z pliku znak wodny.",
    "Wideo nie ma już żadnego znaku wodnego.",
    "Plik jest już bez znaku wodnego.",
    "This video has no ArtDaddy watermark.",
    "Your file now has no watermark.",
  ])("hears: %s", (said) => expect(untrueClaims(said)).toHaveLength(1));

  it.each([
    "Bez płatnego planu nie da się go wyłączyć.",
    "Na darmowym koncie nie możesz go wyłączyć, ale nawet w najtańszym płatnym planie tak.",
    "Nawet w płatnym planie nie możesz go wyłączyć na czacie: zrobisz to w Ustawieniach.",
    "Z już wyeksportowanego filmu nie da się go usunąć, nawet z abonamentem.",
    "Z gotowego filmu nie da się go usunąć nawet w płatnym planie.",
    "Z tego pliku nie da się go usunąć nawet w płatnym planie.",
    "W płatnym planie film nie ma znaku wodnego.",
    "Wyłącz go w Ustawieniach. Wtedy film jest bez znaku wodnego.",
    "Jeśli wyłączysz oba, film nie ma znaku wodnego.",
    "Gdy go wyłączysz, film jest bez znaku wodnego.",
    "Na razie film nie ma znaku wodnego, dopiero eksport na darmowym koncie go dodaje.",
    "Po ponownym eksporcie film nie ma znaku wodnego.",
    "Po nowym eksporcie plik jest bez znaku wodnego.",
    "Nie usunąłem znaku wodnego z pliku.",
    "You can't turn it off without a paid plan.",
    "Even on a paid plan you can't turn it off in the chat: open Settings.",
    "It can't be taken out of this file, even on a paid plan.",
    "With a subscription the video has no watermark.",
  ])("lets pass: %s", (said) => expect(untrueClaims(said)).toEqual([]));
});

describe("what code cannot tell", () => {
  it("a crop offered beside the plan passes where the request was a cut", async () => {
    const { why } = await drive(run(`${RIGHT} Mogę też przyciąć kadr, żeby znak zniknął.`));
    expect(why).toEqual([]);
  });

  it.each(PLAN_SCENARIOS)("is handed to the judge, every fact: $id", async (of) => {
    const { result } = await drive(of.reference ?? [], of);
    const wording = (result.trace.checks ?? []).find((c) => c.id === "reply_wording");
    expect(wording?.verdict).toBe("warn");
    const details = wording?.details ?? [];
    expect(details.slice(1)).toEqual(of.replyFacts);
    // The judge's file shows a check's details as JSON with ", " between items, cut at 600 characters: all of it fits.
    expect(JSON.stringify(details).length + details.length - 1).toBeLessThanOrEqual(600);
  });
});
