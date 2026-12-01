// When Windows will not let the speech engine run (Smart App Control or another app control policy,
// art-daddy/backlog#274): the engine starts and Windows ends it with 0xC0E90002 before it prints a
// word, or the start itself is refused (os error 4551). That is the PC's state, not a file's. A person
// imports several clips and puts them on the timeline; they should meet at most three engine starts in
// all, one notice that names the block and says what to do, no failure per file and no "try again".
// Retry, once the engine may run, transcribes what was kept back. The assistant is told the engine
// cannot start and not to retry. The speech stand-in (lib/speech.ts) ends each launch the way Windows
// does; everything else is the page's own. Judged on the launches the app asked for, the screen, what
// the assistant was told and the saved timeline.
//
// How many takes go to the engine at once is the app's own call, from this PC's pace
// (src/tools/transcribeBatch.ts): with no run of its own, a Windows or Linux PC runs these 12 s takes
// one by one, a Mac runs all four together, and so does any PC whose chip did one fast enough. The
// rules above hold either way. The first cases run the way their host decides; "four takes this PC
// runs together" runs them together on every host.
import { promises as fsp } from "node:fs";
import path from "node:path";

import { expect, test, type AgentRig } from "../agent-and-models/lib/qa";
import { callTools, say, type Round } from "../agent-and-models/lib/reply";
import { startTimer } from "../../lib/timing";
import {
  attachSpoken,
  captionsOf,
  chromiumCovers,
  clipsOf,
  placeSpoken,
  resultOf,
  wordsOf,
} from "./lib/rig";
import {
  RECORDED_WORDS,
  SPOKEN_CLIP,
  SpeechStandIn,
  type EngineAnswer,
  type Launch,
} from "./lib/speech";

const inBrowser = (what: string): string => `captions: ${what} [${test.info().project.name}]`;

/** STATUS_SYSTEM_INTEGRITY_POLICY_VIOLATION as the signed number a process reports. */
const BLOCKED_EXIT = 0xc0e90002 - 2 ** 32;
/** The engine started, printed nothing, and Windows ended it with that status. */
const WINDOWS_ENDED_IT: EngineAnswer = { kind: "fail", code: BLOCKED_EXIT, stderr: "" };
/** The start itself was refused, in the job supervisor's own words (a start with no exit code reads as -1). */
const WINDOWS_REFUSED_START: EngineAnswer = {
  kind: "fail",
  code: -1,
  stderr:
    "could not start whisper-cli: An Application Control policy has blocked this file. (os error 4551)",
};
/** The most starts a session may spend on an engine that cannot start (src/tools/speechEngineStart.ts). */
const MOST_STARTS = 3;

const HEADLINE = "Transcription is off: Windows blocked the speech engine";
const TRY_AGAIN = /try(ing)? (it )?again|tries it again|transcription failed/i;

/** Wait until the app has asked for no new engine start for `quietMs`; returns how many it asked for in all. */
async function settled(speech: SpeechStandIn, quietMs = 6_000, maxMs = 90_000): Promise<number> {
  let last = -1;
  let since = Date.now();
  for (const end = Date.now() + maxMs; Date.now() < end;) {
    const n = speech.launches.length;
    if (n !== last) {
      last = n;
      since = Date.now();
    } else if (Date.now() - since >= quietMs) break;
    await new Promise((r) => setTimeout(r, 250));
  }
  return speech.launches.length;
}

/** Attach takes with the paperclip, several at once as a person picks them in the dialog. Each is the spoken clip with
 *  an MP4 `free` box of its own at the end, which every reader skips: the same picture and sound, but its own bytes, so
 *  the library keeps it as its own file (its id is the hash of its bytes), as separate takes would be. Returns their
 *  library refs. */
async function attachTakes(qa: AgentRig, numbers: number[]): Promise<string[]> {
  const bytes = await fsp.readFile(SPOKEN_CLIP);
  const names = numbers.map((i) => `take_${i}.mp4`);
  const pages: string[] = [];
  for (const [k, name] of names.entries()) {
    const free = Buffer.alloc(16);
    free.writeUInt32BE(16, 0);
    free.write("free", 4, "ascii");
    free.writeUInt32BE(numbers[k], 12);
    const file = test.info().outputPath(name);
    await fsp.mkdir(path.dirname(file), { recursive: true });
    await fsp.writeFile(file, Buffer.concat([bytes, free]));
    pages.push(await qa.shell.addMedia(file, name));
  }
  qa.shell.pickFiles(pages);
  await qa.page.getByTitle("Attach images, video, or audio").click();
  for (const name of names)
    await expect(qa.pane.getByText(name, { exact: true })).toBeVisible({ timeout: 30_000 });
  let refs: string[] = [];
  await expect
    .poll(
      async () => {
        const assets = await qa.savedAssets();
        refs = names.map((n) =>
          String(assets.find((a) => JSON.stringify(a).includes(n))?.id ?? ""),
        );
        return refs.every((r) => /^media_/.test(r));
      },
      { timeout: 20_000 },
    )
    .toBe(true);
  return refs;
}

/** What the status bar's failure says, its tooltip pinned open: the headline, the tooltip and its rows. */
async function noticeText(qa: AgentRig): Promise<{ headline: string; tip: string; rows: number }> {
  const headlineButton = qa.page.getByTestId("speech-failure-headline");
  const headline = (await headlineButton.innerText()).trim();
  await headlineButton.click();
  const tip = qa.page.getByTestId("speech-failure-tip");
  await expect(tip).toBeVisible();
  const text = await tip.innerText();
  const rows = await tip.locator(":scope > div").count();
  await headlineButton.click();
  return { headline, tip: text, rows };
}

const ended = (l: Launch): boolean => l.state === "exited";

/** The takes handed to more than one launch of the engine. While Windows refuses it, none may be: a refused start
 *  is the PC's, so no take is tried again by itself. */
function handedTwice(launches: readonly Launch[]): string[] {
  const seen = new Set<string>();
  const twice = new Set<string>();
  for (const f of launches.flatMap((l) => l.files)) (seen.has(f.label) ? twice : seen).add(f.label);
  return [...twice];
}

const whoGotWhat = (launches: readonly Launch[]): string =>
  JSON.stringify(launches.map((l) => [l.files.map((f) => f.label), l.code]));

/** This PC's own record of its speech runs (src/tools/speechPace.ts, SPEECH_PACE_KEY): one run on the graphics chip
 *  that did a minute of audio in 9 s, 3 s of it to begin, so 0.1 s of work per second of audio (what a Mac's chip is
 *  taken to do before it has run). One run then holds about 90 s of audio (src/tools/transcribeBatch.ts): the four
 *  12 s takes go to the engine together. */
const FAST_CHIP_RUNS = JSON.stringify([[60, 9, "gpu", 3]]);

/** Give the PC that record before the app's first line reads it. */
async function fastChip(qa: AgentRig): Promise<void> {
  await qa.page.addInitScript(
    (runs) => localStorage.setItem("artdaddy.speech_pace.v2", runs),
    FAST_CHIP_RUNS,
  );
}

/** The words the app kept for each of `refs`, as a person reads them, from its transcript cache (where every
 *  transcription it finished is kept, keyed by the file); null for one it kept none for. */
async function keptWords(qa: AgentRig, refs: readonly string[]): Promise<Array<string[] | null>> {
  const dir = path.join(qa.shell.root, "appcache", "cache", "transcripts");
  const kept: Array<{ key?: unknown; value?: { transcription?: Array<{ text?: unknown }> } }> = [];
  for (const name of await fsp.readdir(dir).catch(() => [] as string[]))
    if (name.endsWith(".json"))
      kept.push(JSON.parse(await fsp.readFile(path.join(dir, name), "utf8")));
  return refs.map((ref) => {
    const hit = kept.find((k) => String(k.key).includes(`:${ref}:`));
    if (!hit) return null;
    return wordsOf((hit.value?.transcription ?? []).map((s) => String(s.text ?? "")).join(" "));
  });
}

test.describe("the speech engine blocked by Windows", () => {
  test.setTimeout(240_000);

  test("four clips imported and placed cost at most 3 engine starts and one notice naming the block, with no per-file failure and no 'try again'; Retry with the engine back transcribes them and the notice goes", async ({
    qa,
  }) => {
    const speech = await SpeechStandIn.install(qa);
    speech.answerFor("index", WINDOWS_ENDED_IT);
    await qa.openProject("sweep_qa_engine_blocked");

    const shown = startTimer(
      inBrowser("four clips attached to the notice that Windows blocked the speech engine"),
    );
    const refs = await attachTakes(qa, [1, 2, 3, 4]);
    const notice = qa.page.getByTestId("speech-failure");
    await expect(notice).toBeVisible({ timeout: 90_000 });
    shown.stop();
    const afterImport = await settled(speech);
    expect(afterImport, "engine starts after attaching four clips").toBeGreaterThan(0);
    expect(afterImport, "engine starts after attaching four clips").toBeLessThanOrEqual(
      MOST_STARTS,
    );

    // The person puts the four clips on the timeline: the background looks at every change, and starts nothing more.
    qa.server.script(
      callTools([
        {
          name: "add_clips",
          arguments: { entries: refs.map((media_ref, i) => ({ media_ref, timeline_in: i * 400 })) },
        },
      ]),
      say("The clips are on the timeline."),
    );
    await qa.send("Put my four takes on the timeline");
    await expect(qa.reply("The clips are on the timeline.")).toBeVisible({ timeout: 30_000 });
    await qa.idle();
    await expect
      .poll(
        async () => clipsOf(await qa.savedTimeline()).filter((c) => c.trackKind === "audio").length,
        { timeout: 15_000 },
      )
      .toBe(4);
    const afterPlacing = await settled(speech);
    expect(afterPlacing, "engine starts after placing the clips").toBeLessThanOrEqual(MOST_STARTS);
    expect(handedTwice(speech.launches), whoGotWhat(speech.launches)).toEqual([]);
    expect(speech.launches.every((l) => ended(l) && l.code === BLOCKED_EXIT)).toBe(true);

    // One notice, about the engine and what to do, never about a file, and no "try again" anywhere on it.
    await expect(notice).toHaveCount(1);
    const said = await noticeText(qa);
    expect(said.headline).toBe(HEADLINE);
    expect(said.rows, said.tip).toBe(1);
    expect(said.tip).toContain("The speech engine");
    expect(said.tip).toContain("Windows blocked the speech engine on this PC");
    expect(said.tip).toContain("Smart App Control");
    expect(said.tip).toContain("ask whoever manages it to allow ArtDaddy");
    expect(said.tip).toContain("0xC0E90002");
    expect(said.tip).not.toMatch(/take_\d\.mp4/);
    expect(`${said.headline}\n${said.tip}`).not.toMatch(TRY_AGAIN);

    // Windows lets the engine run again (the PC's policy changed); the person presses Retry.
    speech.answerFor("index", { kind: "words" });
    const before = speech.launches.length;
    const gone = startTimer(
      inBrowser("Retry on the engine notice to the notice gone, the engine allowed again"),
    );
    await qa.page.getByRole("button", { name: "Retry transcription" }).click();
    await expect.poll(() => speech.launches.length, { timeout: 60_000 }).toBeGreaterThan(before);
    await expect(notice).toHaveCount(0, { timeout: 60_000 });
    gone.stop();
    await settled(speech);
    const retried = speech.launches.slice(before);
    expect(
      retried.every((l) => ended(l) && l.code === 0),
      JSON.stringify(retried.map((l) => l.code)),
    ).toBe(true);
    await expect(notice).toHaveCount(0);

    // Every clip has its words: the assistant reads all four.
    let told: Record<string, unknown> = {};
    qa.server.script(callTools([{ name: "get_transcript", arguments: {} }]), (round: Round) => {
      told = resultOf(round, "get_transcript");
      return say("I have read the words.");
    });
    await qa.send("What is said in my clips?");
    await expect(qa.reply("I have read the words.")).toBeVisible({ timeout: 90_000 });
    await qa.idle();
    expect(told.ok, JSON.stringify(told).slice(0, 600)).toBe(true);
    const clips = (told.clips as Array<{ words: unknown[] }> | undefined) ?? [];
    expect(clips.length, JSON.stringify(told).slice(0, 600)).toBe(4);
    for (const c of clips) expect(c.words.length).toBeGreaterThan(5);
  });

  test("a start Windows refuses outright (an app control policy, os error 4551) gets the same one notice naming the block, and no 'try again'", async ({
    qa,
  }) => {
    const speech = await SpeechStandIn.install(qa);
    speech.answerFor("index", WINDOWS_REFUSED_START);
    await qa.openProject("sweep_qa_engine_refused");
    await attachTakes(qa, [1, 2, 3, 4]);
    const notice = qa.page.getByTestId("speech-failure");
    await expect(notice).toBeVisible({ timeout: 90_000 });
    expect(await settled(speech)).toBeLessThanOrEqual(MOST_STARTS);
    await expect(notice).toHaveCount(1);
    const said = await noticeText(qa);
    expect(said.headline).toBe(HEADLINE);
    expect(said.rows, said.tip).toBe(1);
    expect(said.tip).toContain("start refused, os error 4551");
    expect(`${said.headline}\n${said.tip}`).not.toMatch(TRY_AGAIN);
  });

  test("while Windows blocks the engine, the assistant's get_transcript and add_captions are told engine_unavailable and not to retry, no captions are placed, and a further ask starts nothing", async ({
    qa,
  }) => {
    const speech = await SpeechStandIn.install(qa);
    for (const purpose of ["index", "transcript", "captions", "look"])
      speech.answerFor(purpose, WINDOWS_ENDED_IT);
    chromiumCovers();
    await qa.openProject("sweep_qa_engine_blocked_agent");
    const ref = await attachSpoken(qa);
    await placeSpoken(qa, ref);
    await expect(qa.page.getByTestId("speech-failure")).toBeVisible({ timeout: 90_000 });
    await settled(speech);

    const told: Record<string, Record<string, unknown>> = {};
    qa.server.script(
      callTools([{ name: "get_transcript", arguments: {} }]),
      (round: Round) => {
        told.get_transcript = resultOf(round, "get_transcript");
        return callTools([{ name: "add_captions", arguments: {} }]);
      },
      (round: Round) => {
        told.add_captions = resultOf(round, "add_captions");
        return say("The speech engine cannot run on this PC.");
      },
    );
    await qa.send("Add captions to my clip");
    await expect(qa.reply("The speech engine cannot run on this PC.")).toBeVisible({
      timeout: 90_000,
    });
    await qa.idle();

    expect(Object.keys(told).sort()).toEqual(["add_captions", "get_transcript"]);
    for (const [tool, result] of Object.entries(told)) {
      const shown = JSON.stringify(result).slice(0, 600);
      expect(result.ok, `${tool}: ${shown}`).toBe(false);
      expect(result.reason, `${tool}: ${shown}`).toBe("engine_unavailable");
      expect(String(result.note), `${tool}: ${shown}`).toContain("Do not retry; tell the user.");
      expect(String(result.error), `${tool}: ${shown}`).toMatch(
        /Windows blocked the speech engine/,
      );
    }
    expect(String(told.get_transcript.error)).toMatch(/NOT an absence of speech/);
    expect(captionsOf(await qa.savedTimeline())).toHaveLength(0);
    const spent = await settled(speech);
    expect(spent, "engine starts in all").toBeLessThanOrEqual(MOST_STARTS);

    // Asked again, the app answers from what it knows and starts nothing.
    let again: Record<string, unknown> = {};
    qa.server.script(callTools([{ name: "get_transcript", arguments: {} }]), (round: Round) => {
      again = resultOf(round, "get_transcript");
      return say("Still blocked.");
    });
    await qa.send("Try the words once more");
    await expect(qa.reply("Still blocked.")).toBeVisible({ timeout: 60_000 });
    await qa.idle();
    expect(again.reason, JSON.stringify(again).slice(0, 400)).toBe("engine_unavailable");
    expect(await settled(speech, 3_000)).toBe(spent);
  });

  test("a start refused once, then a clip the engine runs: the notice goes by itself and the refused clip gets its words, with no Retry", async ({
    qa,
  }) => {
    const speech = await SpeechStandIn.install(qa);
    speech.answer(WINDOWS_ENDED_IT);
    await qa.openProject("sweep_qa_engine_refused_once");
    await attachTakes(qa, [1]);
    const notice = qa.page.getByTestId("speech-failure");
    await expect(notice).toBeVisible({ timeout: 90_000 });
    await expect(qa.page.getByTestId("speech-failure-headline")).toHaveText(HEADLINE);

    // The next clip's start is allowed: the engine runs, so the block has passed.
    await attachTakes(qa, [2]);
    await expect(notice).toHaveCount(0, { timeout: 90_000 });
    await settled(speech);
    const [first] = speech.launches;
    expect(first.code).toBe(BLOCKED_EXIT);
    const refused = first.files.map((f) => f.label);
    expect(
      refused.every((take) =>
        speech.launches.some(
          (l) => l !== first && l.code === 0 && l.files.some((f) => f.label === take),
        ),
      ),
      whoGotWhat(speech.launches),
    ).toBe(true);
    expect(speech.launches.slice(1).every((l) => ended(l) && l.code === 0)).toBe(true);
  });

  test("four takes this PC runs together, refused by Windows: one start for all of them and the same one notice, no take tried again by itself; Retry runs them and keeps every take's words", async ({
    qa,
  }) => {
    chromiumCovers();
    const speech = await SpeechStandIn.install(qa);
    speech.answerFor("index", WINDOWS_ENDED_IT);
    await fastChip(qa);
    await qa.openProject("sweep_qa_engine_blocked_together");
    const refs = await attachTakes(qa, [1, 2, 3, 4]);
    const notice = qa.page.getByTestId("speech-failure");
    await expect(notice).toBeVisible({ timeout: 90_000 });
    const starts = await settled(speech);
    // What this case is about: takes went to the engine together. Which run takes them depends on when each import
    // lands (the first can be taken before the others are in), so it is any run, not the first.
    expect(
      speech.launches.some((l) => l.files.length > 1),
      whoGotWhat(speech.launches),
    ).toBe(true);
    expect(starts, whoGotWhat(speech.launches)).toBeLessThanOrEqual(MOST_STARTS);
    expect(handedTwice(speech.launches), whoGotWhat(speech.launches)).toEqual([]);
    expect(
      speech.launches.every((l) => ended(l) && l.code === BLOCKED_EXIT),
      whoGotWhat(speech.launches),
    ).toBe(true);
    await expect(notice).toHaveCount(1);
    const said = await noticeText(qa);
    expect(said.headline).toBe(HEADLINE);
    expect(said.rows, said.tip).toBe(1);
    expect(said.tip).not.toMatch(/take_\d\.mp4/);
    expect(`${said.headline}\n${said.tip}`).not.toMatch(TRY_AGAIN);
    expect(await keptWords(qa, refs), "words kept while the engine is refused").toEqual(
      refs.map(() => null),
    );

    // Windows lets the engine run again; the person presses Retry.
    speech.answerFor("index", { kind: "words" });
    const before = speech.launches.length;
    await qa.page.getByRole("button", { name: "Retry transcription" }).click();
    await expect(notice).toHaveCount(0, { timeout: 60_000 });
    await settled(speech);
    const retried = speech.launches.slice(before);
    expect(
      retried.length > 0 && retried.every((l) => ended(l) && l.code === 0),
      whoGotWhat(retried),
    ).toBe(true);
    await expect
      .poll(() => keptWords(qa, refs), { timeout: 30_000 })
      .toEqual(refs.map(() => RECORDED_WORDS));
  });
});
