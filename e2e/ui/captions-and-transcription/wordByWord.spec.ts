// Word-by-word captions in the PREVIEW (art-daddy/backlog#467), as a person meets them: the assistant (a scripted reply
// that replays the call a real model made in the 0.30.1 release batch) puts the caption on, and the person steps the
// playhead through it with the keys and looks at the stage. Judged on the stage's pixels (white words on black: the ink
// each word adds, and that nothing drawn before goes) and on the saved project (internals/timeline.json). The same
// caption's EXPORT is src/tools/captionsWordByWord.e2e.ts.
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

import { type Page } from "@playwright/test";

import { decodePng } from "../../../src/test/png";
import { record } from "../../lib/timing";
import { expect, knownBug, test, type AgentRig } from "../agent-and-models/lib/qa";
import { callTools, say } from "../agent-and-models/lib/reply";
import { playheadSeconds, previewCannotDrawHere, stageCanvas } from "../media-library/lib/media";
import { captionText, clipsOf } from "./lib/rig";

const FPS = 30;
const LIKE = "Like and subscribe!";

/** The stage as the screen shows it, as luma: the project is black, the words white. */
interface Look {
  w: number;
  h: number;
  luma: Uint8Array;
  ink: number;
}

async function look(page: Page): Promise<Look> {
  const pic = decodePng(await stageCanvas(page).screenshot());
  const luma = new Uint8Array(pic.w * pic.h);
  let ink = 0;
  for (let p = 0; p < luma.length; p++) {
    luma[p] = Math.round(
      0.299 * pic.rgb[p * 3] + 0.587 * pic.rgb[p * 3 + 1] + 0.114 * pic.rgb[p * 3 + 2],
    );
    if (luma[p] > 128) ink++;
  }
  return { w: pic.w, h: pic.h, luma, ink };
}

/** Ink in `b` where `a` had none (a word arriving), and ink in `a` that `b` lost. */
function compare(a: Look, b: Look): { gained: number; lost: number } {
  if (a.w !== b.w || a.h !== b.h)
    throw new Error(`the stage changed size: ${a.w}x${a.h} -> ${b.w}x${b.h}`);
  let [gained, lost] = [0, 0];
  for (let p = 0; p < a.luma.length; p++) {
    if (a.luma[p] < 60 && b.luma[p] > 160) gained++;
    if (a.luma[p] > 160 && b.luma[p] < 60) lost++;
  }
  return { gained, lost };
}

/** Least ink of a caption on this stage. Every frame these tests look at is inside a caption, so a stage with less ink
 *  than this is the preview not done drawing, never the answer. */
const CAPTION_INK = 30;

/** The stage once it shows the frame the playhead is on. The stage is drawn by a worker, a moment after the playhead
 *  moves, and it draws a caption only once the page has rasterised the caption's text (with its fonts) and handed it
 *  over; until then the worker draws the frame without it (previewClient.ts, answerText). On CI's Linux runner
 *  (art-daddy/artdaddy#143, 7 Dec) the stage was still black more than a tenth of a second after the readout had moved,
 *  so taking any two equal pictures as the answer read a black stage as the first word. Nothing on the page says which
 *  frame the stage last drew, so the answer is the first picture that shows a caption and then holds still for two
 *  more reads. */
async function settled(page: Page, frame: number): Promise<Look> {
  const deadline = Date.now() + 20_000;
  let last = await look(page);
  let still = 0;
  while (still < 2) {
    if (Date.now() > deadline)
      throw new Error(
        `the stage never held a picture of the caption at frame ${frame} (ink ${last.ink})`,
      );
    await page.waitForTimeout(150);
    const now = await look(page);
    const d = compare(last, now);
    still = now.ink > CAPTION_INK && d.gained + d.lost <= 2 ? still + 1 : 0;
    last = now;
  }
  return last;
}

/** Put the playhead on `frame` the way a person does: a click on the ruler, Home, then the step keys (Shift+Right is
 *  five frames, Right one). Returns the settled stage and how long it took to settle after the last key. */
async function stepTo(page: Page, frame: number): Promise<{ stage: Look; ms: number }> {
  const ruler = page.getByRole("slider", { name: "timeline scrubber" });
  const box = await ruler.boundingBox();
  if (!box) throw new Error("the ruler is not on screen");
  await page.mouse.click(box.x + 4, box.y + box.height / 2);
  await page.keyboard.press("Home");
  await expect.poll(() => playheadSeconds(page)).toBe(0);
  for (let i = 0; i < Math.floor(frame / 5); i++) await page.keyboard.press("Shift+ArrowRight");
  for (let i = 0; i < frame % 5; i++) await page.keyboard.press("ArrowRight");
  const t0 = Date.now();
  await expect.poll(() => playheadSeconds(page)).toBeCloseTo(frame / FPS, 2);
  const stage = await settled(page, frame);
  return { stage, ms: Date.now() - t0 };
}

/** The stage at the middle of each of `words` equal shares of a 150-frame caption from frame 0. */
async function atEachWord(qa: AgentRig, words: number, what: string): Promise<Look[]> {
  const out: Look[] = [];
  for (let k = 0; k < words; k++) {
    const frame = Math.round(((k + 0.5) * 150) / words);
    const { stage, ms } = await stepTo(qa.page, frame);
    record(
      `captions: a step onto a word-by-word caption to its picture on the stage [${test.info().project.name}]`,
      ms,
    );
    const shot = await stageCanvas(qa.page).screenshot();
    await test.info().attach(`${what}@f${frame}.png`, { body: shot, contentType: "image/png" });
    // ARTDADDY_QA_FRAMES=<dir> keeps each picture there too, to compare two builds.
    const keep = process.env.ARTDADDY_QA_FRAMES;
    if (keep) {
      mkdirSync(keep, { recursive: true });
      writeFileSync(path.join(keep, `${test.info().project.name}-${what}@f${frame}.png`), shot);
    }
    out.push(stage);
  }
  return out;
}

/** Each word adds ink where there was none, and nothing drawn before goes: the words arrive one by one. `word` is the
 *  least ink a word adds on this small stage (a kana such as し is a handful of pixels). */
function expectWordByWord(looks: Look[], what: string, word = 12): void {
  const steps = looks.slice(1).map((l, k) => compare(looks[k], l));
  const report = `${what}: ink ${JSON.stringify(looks.map((l) => l.ink))}, each word against the one before ${JSON.stringify(steps)}`;
  console.log(`[qa-b467] ${report}`); // eslint-disable-line no-console
  expect(looks[0].ink, `${report}: the first word shows`).toBeGreaterThan(30);
  steps.forEach((s, k) => {
    expect(s.gained, `${report}: word ${k + 2} adds ink`).toBeGreaterThan(word);
    expect(s.lost, `${report}: nothing drawn before word ${k + 2} goes`).toBeLessThanOrEqual(6);
  });
}

/** The assistant puts one caption on, with this content and animation, from frame 0 to 150; its saved clip. */
async function captionByAssistant(
  qa: AgentRig,
  content: unknown,
  animation?: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  qa.server.script(
    callTools([
      {
        name: "add_text_clips",
        arguments: {
          entries: [
            { timeline_in: 0, timeline_out: 150, content, ...(animation ? { animation } : {}) },
          ],
        },
      },
    ]),
    say("The caption is on."),
  );
  await qa.send("Add captions that pop up one word at a time saying like and subscribe");
  await expect(qa.reply("The caption is on.")).toBeVisible({ timeout: 30_000 });
  await qa.idle();
  let texts: Array<Record<string, unknown>> = [];
  await expect
    .poll(
      async () =>
        (texts = clipsOf(await qa.savedTimeline()).filter((c) => c.trackKind === "text")).length,
      {
        timeout: 15_000,
      },
    )
    .toBe(1);
  await expect(stageCanvas(qa.page)).toBeVisible({ timeout: 20_000 });
  return texts[0];
}

/** The person selects the caption on the timeline and types `typed` into the Inspector's Text box. */
async function retype(qa: AgentRig, id: string, typed: string) {
  await qa.timelineClip(id).click();
  const box = qa.page.getByLabel("text content");
  await expect(box).toBeVisible({ timeout: 10_000 });
  console.log(
    `[qa-b467] the Inspector's Text box for the caption reads ${JSON.stringify(await box.inputValue())}`,
  ); // eslint-disable-line no-console
  await box.fill(typed);
  await expect(qa.timelineClip(id)).toContainText(typed);
  await box.blur();
  await qa.page.keyboard.press("Escape");
}

test.describe("word-by-word captions in the preview (art-daddy/backlog#467)", () => {
  test.setTimeout(180_000);
  test.beforeEach(({ browserName }) => {
    test.skip(previewCannotDrawHere(browserName), "this browser cannot draw the preview here");
  });

  test("the assistant's one-line caption with the word-reveal preset shows a word at a time", async ({
    qa,
  }) => {
    await qa.openProject("sweep_qa_b467_one_run");
    await captionByAssistant(qa, [{ text: LIKE }], { preset: "word-reveal" });
    expectWordByWord(await atEachWord(qa, 3, "one-run"), "one run, the word-reveal preset");
  });

  test("written as a plain string with a word-by-word build, it shows a word at a time", async ({
    qa,
  }) => {
    await qa.openProject("sweep_qa_b467_string");
    await captionByAssistant(qa, "like and subscribe", { build: "word-by-word", timing: "even" });
    expectWordByWord(await atEachWord(qa, 3, "string"), "a plain string, word-by-word build");
  });

  test("the same caption written one word per item shows a word at a time, as before", async ({
    qa,
  }) => {
    await qa.openProject("sweep_qa_b467_per_word");
    await captionByAssistant(qa, [{ text: "Like" }, { text: "and" }, { text: "subscribe!" }], {
      preset: "word-reveal",
    });
    expectWordByWord(await atEachWord(qa, 3, "per-word"), "one word per item");
  });

  test("a line that wraps, with punctuation, shows a word at a time on both lines", async ({
    qa,
  }) => {
    await qa.openProject("sweep_qa_b467_wrap");
    await captionByAssistant(qa, [{ text: "Wait... what?! Like and subscribe, really." }], {
      preset: "word-reveal",
    });
    expectWordByWord(await atEachWord(qa, 6, "wrap"), "a wrapping line with punctuation");
  });

  test("a Japanese line, which has no spaces, shows its words one at a time", async ({ qa }) => {
    await qa.openProject("sweep_qa_b467_japanese");
    // The word-breaker cuts it in six (チャンネル|登録|を|お願い|し|ます), as the export does.
    await captionByAssistant(qa, [{ text: "チャンネル登録をお願いします" }], {
      preset: "word-reveal",
    });
    expectWordByWord(await atEachWord(qa, 6, "japanese"), "a Japanese line", 5);
  });

  test("a caption that is not word by word shows the whole line at every word's time", async ({
    qa,
  }) => {
    await qa.openProject("sweep_qa_b467_typewriter");
    await captionByAssistant(qa, [{ text: LIKE }], { preset: "typewriter" });
    const looks = await atEachWord(qa, 3, "typewriter");
    const steps = looks.slice(1).map((l, k) => compare(looks[k], l));
    const report = `typewriter on one run: ink ${JSON.stringify(looks.map((l) => l.ink))}, ${JSON.stringify(steps)}`;
    console.log(`[qa-b467] ${report}`); // eslint-disable-line no-console
    expect(looks[0].ink, report).toBeGreaterThan(100);
    for (const s of steps) expect(s.gained + s.lost, report).toBeLessThanOrEqual(6);
  });

  test("a one-run caption whose run carries its own colour shows the whole line at every word's time, as the export does", async ({
    qa,
  }) => {
    await qa.openProject("sweep_qa_b467_styled");
    await captionByAssistant(qa, [{ text: LIKE, style: { color: "#FFD400" } }], {
      preset: "word-reveal",
    });
    const looks = await atEachWord(qa, 3, "styled");
    const steps = looks.slice(1).map((l, k) => compare(looks[k], l));
    const report = `a run in its own colour: ink ${JSON.stringify(looks.map((l) => l.ink))}, ${JSON.stringify(steps)}`;
    console.log(`[qa-b467] ${report}`); // eslint-disable-line no-console
    expect(looks[0].ink, report).toBeGreaterThan(100);
    for (const s of steps) expect(s.gained + s.lost, report).toBeLessThanOrEqual(6);
  });

  test("a word-by-word caption shorter than its words still ends on the whole line (four frames, six words)", async ({
    qa,
  }) => {
    knownBug(
      "art-daddy/backlog#482: A word-by-word caption with more words than its frames can show never shows its last word (four frames, six words: 'six' comes on at 0.11 s, after the last frame at 0.10 s)",
      /the last frame lacks/,
    );
    await qa.openProject("sweep_qa_b467_tiny");
    const text = "one two three four five six";
    // The same words twice: word by word over frames [0,4), and plain over [30,34), which is the whole line.
    qa.server.script(
      callTools([
        {
          name: "add_text_clips",
          arguments: {
            entries: [
              {
                timeline_in: 0,
                timeline_out: 4,
                content: text,
                animation: { build: "word-by-word" },
              },
              { timeline_in: 30, timeline_out: 34, content: text },
            ],
          },
        },
      ]),
      say("The captions are on."),
    );
    await qa.send("Add a quick word-by-word caption, and the same words plain after it");
    await expect(qa.reply("The captions are on.")).toBeVisible({ timeout: 30_000 });
    await qa.idle();
    await expect(stageCanvas(qa.page)).toBeVisible({ timeout: 20_000 });
    const last = (await stepTo(qa.page, 3)).stage;
    const whole = (await stepTo(qa.page, 33)).stage;
    const lacks = compare(last, whole).gained;
    const report = `four frames, six words: ink ${last.ink} on the caption's last frame, ${whole.ink} for the whole line; the last frame lacks ${lacks} px of it`;
    console.log(`[qa-b467] ${report}`); // eslint-disable-line no-console
    expect(whole.ink, `the plain caption shows (ink ${whole.ink})`).toBeGreaterThan(100);
    expect(lacks, report).toBeLessThan(12);
  });

  test("a person retypes the word-by-word caption in the Inspector, then undoes and redoes it: the project follows", async ({
    qa,
  }) => {
    await qa.openProject("sweep_qa_b467_inspector");
    const id = String(
      (await captionByAssistant(qa, [{ text: LIKE }], { preset: "word-reveal" })).id,
    );
    const saved = async () => clipsOf(await qa.savedTimeline()).find((c) => c.id === id) ?? null;
    const typed = "Hit the bell now";
    await retype(qa, id, typed);
    await expect.poll(async () => (await saved())?.text).toBe(typed);
    const edited = await saved();
    console.log(
      `[qa-b467] saved after typing: ${JSON.stringify({ text: edited?.text, content: edited?.content })}`,
    ); // eslint-disable-line no-console

    await qa.page.keyboard.press("ControlOrMeta+z");
    await expect
      .poll(async () => (await saved())?.text ?? null, "undo takes the typed words away")
      .not.toBe(typed);
    await expect(qa.timelineClip(id)).toContainText(LIKE);
    expect(captionText((await saved()) ?? {}), "the caption's words after undo").toBe(LIKE);
    // Back to the caption as the assistant wrote it: its words arrive one by one again.
    expectWordByWord(await atEachWord(qa, 3, "inspector-undone"), "after undo");

    await qa.page.keyboard.press("ControlOrMeta+Shift+z");
    await expect
      .poll(async () => (await saved())?.text, "redo puts the typed words back")
      .toBe(typed);
    await expect(qa.timelineClip(id)).toContainText(typed);
  });

  test("a person retypes the word-by-word caption in the Inspector: the preview reveals the words typed", async ({
    qa,
  }) => {
    knownBug(
      "Text typed in the Inspector over a word-by-word caption is not drawn: the preview and the export keep revealing the old words",
      /typed .*: word \d adds ink/,
    );
    await qa.openProject("sweep_qa_b467_inspector_drawn");
    const id = String(
      (await captionByAssistant(qa, [{ text: LIKE }], { preset: "word-reveal" })).id,
    );
    const typed = "Hit the bell now";
    await retype(qa, id, typed);
    await expect
      .poll(async () => clipsOf(await qa.savedTimeline()).find((c) => c.id === id)?.text)
      .toBe(typed);
    // Four words now, a quarter of the caption each.
    expectWordByWord(await atEachWord(qa, 4, "inspector-typed"), `typed "${typed}"`);
  });
});
