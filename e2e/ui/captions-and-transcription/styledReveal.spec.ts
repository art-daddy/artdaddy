// Word-by-word captions whose runs carry their own look (art-daddy/backlog#480), in the PREVIEW, as a person meets them:
// the assistant (scripted replies replaying the calls a model makes) puts the caption on, and the person steps the
// playhead through it with the keys and looks at the stage. The owner chose (8 Dec 2026) that the export reveals such a
// caption word by word, each word in its run's look; the preview reveals the same words on the same frames, drawn in
// the caption's look (the preview hub's known mismatch row 11, accepted). So each styled caption is held to the same
// words WITHOUT their looks: on every frame looked at, the two light the same pixels of the stage. The same captions'
// EXPORT is src/tools/captionsStyledReveal.e2e.ts.
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

import { type Page } from "@playwright/test";

import { decodePng } from "../../../src/test/png";
import { record } from "../../lib/timing";
import { expect, test, type AgentRig } from "../agent-and-models/lib/qa";
import { callTools, say } from "../agent-and-models/lib/reply";
import { playheadSeconds, previewCannotDrawHere, stageCanvas } from "../media-library/lib/media";
import {
  attachSpoken,
  captionText,
  captionsByAssistant,
  clipsOf,
  placeSpoken,
  type PlacedClip,
} from "./lib/rig";
import { SpeechStandIn } from "./lib/speech";

const FPS = 30;

/** The stage as the screen shows it: luma, and the ink (bright pixels: the words, white or coloured). */
interface Look {
  w: number;
  h: number;
  luma: Uint8Array;
  ink: number;
  png: Buffer;
}

async function look(page: Page): Promise<Look> {
  const png = await stageCanvas(page).screenshot();
  const pic = decodePng(png);
  const luma = new Uint8Array(pic.w * pic.h);
  let ink = 0;
  for (let p = 0; p < luma.length; p++) {
    luma[p] = Math.round(
      0.299 * pic.rgb[p * 3] + 0.587 * pic.rgb[p * 3 + 1] + 0.114 * pic.rgb[p * 3 + 2],
    );
    if (luma[p] > 128) ink++;
  }
  return { w: pic.w, h: pic.h, luma, ink, png };
}

/** Pixels bright in one picture and not in the other: two pictures of the same words in the same places differ only
 *  at the edges of the glyphs (a word drawn yellow is a little less bright than one drawn white). */
function apart(a: Look, b: Look): number {
  if (a.w !== b.w || a.h !== b.h)
    throw new Error(`the stage changed size: ${a.w}x${a.h} -> ${b.w}x${b.h}`);
  let n = 0;
  for (let p = 0; p < a.luma.length; p++) if (a.luma[p] > 128 !== b.luma[p] > 128) n++;
  return n;
}

/** Ink in `b` where `a` had none (a word arriving), and ink in `a` that `b` lost. */
function compare(a: Look, b: Look): { gained: number; lost: number } {
  let [gained, lost] = [0, 0];
  for (let p = 0; p < a.luma.length; p++) {
    if (a.luma[p] < 60 && b.luma[p] > 160) gained++;
    if (a.luma[p] > 160 && b.luma[p] < 60) lost++;
  }
  return { gained, lost };
}

/** The stage once it shows the frame the playhead is on: the stage is drawn by a worker a moment after the playhead
 *  moves, and draws a caption only once the page has rasterised its text, so the answer is the first picture that
 *  holds still for two more reads (with `minInk` of caption where one must show). */
async function settled(page: Page, frame: number, minInk: number): Promise<Look> {
  const deadline = Date.now() + 20_000;
  let last = await look(page);
  let still = 0;
  while (still < 2) {
    if (Date.now() > deadline)
      throw new Error(`the stage never held a picture at frame ${frame} (ink ${last.ink})`);
    await page.waitForTimeout(150);
    const now = await look(page);
    const d = compare(last, now);
    still = now.ink >= minInk && d.gained + d.lost <= 2 ? still + 1 : 0;
    last = now;
  }
  return last;
}

/** Put the playhead on `frame` the way a person does: from the start (a click on the ruler, Home) or on from `from`,
 *  where it already is, with the step keys (Shift+Right is five frames, Right one). Returns the settled stage and how
 *  long it took to settle after the last key. */
async function stepTo(
  page: Page,
  frame: number,
  minInk = 0,
  from: number | null = null,
): Promise<{ stage: Look; ms: number }> {
  let at = from ?? 0;
  if (from === null || from > frame) {
    const ruler = page.getByRole("slider", { name: "timeline scrubber" });
    const box = await ruler.boundingBox();
    if (!box) throw new Error("the ruler is not on screen");
    await page.mouse.click(box.x + 4, box.y + box.height / 2);
    await page.keyboard.press("Home");
    await expect.poll(() => playheadSeconds(page)).toBe(0);
    at = 0;
  }
  const n = frame - at;
  for (let i = 0; i < Math.floor(n / 5); i++) await page.keyboard.press("Shift+ArrowRight");
  for (let i = 0; i < n % 5; i++) await page.keyboard.press("ArrowRight");
  const t0 = Date.now();
  await expect.poll(() => playheadSeconds(page)).toBeCloseTo(frame / FPS, 2);
  const stage = await settled(page, frame, minInk);
  return { stage, ms: Date.now() - t0 };
}

/** The stage at each of `frames` (stepped on from one to the next), kept (ARTDADDY_QA_FRAMES=<dir>) to compare two
 *  builds. `shows(k, stage, earlier)`, where given, is what the k-th frame must show: the page rasterises a caption's
 *  new words a moment after the playhead stops, and until then the stage holds the picture it had, still enough to
 *  pass for settled (on a busy CI runner, right after update_text, "bell" was not yet drawn at frame 120 and was at
 *  140), so the stage is read again, for up to 15 s, until it shows it; the time to it is the step's time. */
async function stagesAt(
  qa: AgentRig,
  frames: number[],
  what: string,
  minInk = 30,
  shows?: (k: number, stage: Look, earlier: Look[]) => boolean,
): Promise<Look[]> {
  const out: Look[] = [];
  const keep = process.env.ARTDADDY_QA_FRAMES;
  let at: number | null = null;
  for (const [k, frame] of frames.entries()) {
    let { stage, ms } = await stepTo(qa.page, frame, minInk, at);
    at = frame;
    if (shows) {
      const since = Date.now() - ms;
      const deadline = Date.now() + 15_000;
      while (!shows(k, stage, out) && Date.now() < deadline)
        stage = await settled(qa.page, frame, minInk);
      ms = Date.now() - since;
    }
    record(
      `captions: a step onto a styled word-by-word caption to its picture on the stage [${test.info().project.name}]`,
      ms,
    );
    if (keep) {
      mkdirSync(keep, { recursive: true });
      writeFileSync(
        path.join(keep, `${test.info().project.name}-${what}@f${frame}.png`),
        stage.png,
      );
    }
    out.push(stage);
  }
  return out;
}

/** The styled caption's stage and the plain caption's at the same frames light the same pixels; the styled one's ink
 *  grows step by step and loses nothing. */
function expectSameReveal(styled: Look[], plain: Look[], frames: number[], what: string): void {
  const rows = frames.map((f, i) => ({
    f,
    ink: styled[i].ink,
    plain: plain[i].ink,
    apart: apart(styled[i], plain[i]),
  }));
  const report = `${what}: ${JSON.stringify(rows)}`;
  console.log(`[qa-b480] ${report}`); // eslint-disable-line no-console
  for (const r of rows)
    expect(
      r.apart,
      `${report}: frame ${r.f}, against the same words without their looks`,
    ).toBeLessThanOrEqual(10 + r.plain * 0.03);
  const levels = new Set<number>();
  for (let i = 1; i < styled.length; i++) {
    // Judged on the ink (bright) pixels, not on black: a caption over a coloured clip has no black behind it.
    const d = inkChange(styled[i - 1], styled[i]);
    expect(d.went, `${report}: nothing drawn goes (frame ${frames[i]})`).toBeLessThanOrEqual(6);
    if (d.came > 12) levels.add(frames[i]);
  }
  expect(levels.size, `${report}: the words arrive one by one`).toBeGreaterThan(1);
}

/** Ink pixels `b` has that `a` had not (a word coming), and that `a` had and `b` has not (a word going). */
function inkChange(a: Look, b: Look): { came: number; went: number } {
  let [came, went] = [0, 0];
  for (let p = 0; p < a.luma.length; p++) {
    const [x, y] = [a.luma[p] > 128, b.luma[p] > 128];
    if (!x && y) came++;
    if (x && !y) went++;
  }
  return { came, went };
}

/** The assistant puts these captions on (add_text_clips, one call). */
async function captionsBy(
  qa: AgentRig,
  entries: Array<Record<string, unknown>>,
): Promise<PlacedClip[]> {
  qa.server.script(
    callTools([{ name: "add_text_clips", arguments: { entries } }]),
    say("The caption is on."),
  );
  await qa.send("Add a caption that pops up one word at a time");
  await expect(qa.reply("The caption is on.")).toBeVisible({ timeout: 30_000 });
  await qa.idle();
  let texts: PlacedClip[] = [];
  await expect
    .poll(
      async () =>
        (texts = clipsOf(await qa.savedTimeline()).filter((c) => c.trackKind === "text")).length,
      { timeout: 15_000 },
    )
    .toBe(entries.length);
  await expect(stageCanvas(qa.page)).toBeVisible({ timeout: 20_000 });
  return texts;
}

/** The same words with no look of their own. */
function plainOf(content: Array<Record<string, unknown>>): Array<Record<string, unknown>> {
  return content.map((run) => {
    const rest = { ...run };
    delete rest.style;
    delete rest.emphasis;
    return rest;
  });
}

const RED_AND_PLAIN = [
  { text: "Like and", style: { color: "#FF0000" } },
  { text: " subscribe now" },
];
/** Frames around each of RED_AND_PLAIN's four words' starts (0, 38, 75 and 113 over [0, 150)) and between them. */
const AROUND = [12, 36, 37, 38, 39, 60, 73, 74, 75, 76, 100, 111, 112, 113, 114, 140];

test.describe("styled word-by-word captions in the preview (art-daddy/backlog#480)", () => {
  test.setTimeout(240_000);
  test.beforeEach(({ browserName }) => {
    test.skip(previewCannotDrawHere(browserName), "this browser cannot draw the preview here");
  });

  test("the assistant's add_captions with a hero word and the word-reveal preset: the words arrive on the frames the same captions without the hero show them", async ({
    qa,
  }) => {
    // Two projects, the speech placed and captioned in each, and every other frame of a caption stepped in both.
    test.setTimeout(600_000);
    await SpeechStandIn.install(qa);
    const run = async (name: string, args: Record<string, unknown>) => {
      await qa.openProject(name);
      const ref = await attachSpoken(qa);
      await placeSpoken(qa, ref);
      const { captions } = await captionsByAssistant(qa, args);
      await expect(stageCanvas(qa.page)).toBeVisible({ timeout: 20_000 });
      return captions;
    };
    const hero = await run("sweep_qa_b480_hero", {
      hero: "longest",
      animation: { preset: "word-reveal", emphasis: { kind: "color", color: "#FFD400" } },
    });
    const first = hero[0];
    const runs = first.content as Array<{ text: string; emphasis?: boolean }>;
    console.log(`[qa-b480] the first caption: ${JSON.stringify(first)}`); // eslint-disable-line no-console
    expect(
      runs.some((r) => r.emphasis === true),
      "add_captions marked a hero",
    ).toBe(true);
    // Every other frame of the first caption (it plays over the clip's red stretch, which is not bright).
    const frames = Array.from(
      { length: Math.ceil((first.timeline_out - first.timeline_in) / 2) },
      (_, i) => first.timeline_in + 2 * i,
    );
    const styled = await stagesAt(qa, frames, "hero");
    // The same call with no hero: the preview draws a caption's words in its emphasis colour (row 11), so both carry it.
    const plain = await run("sweep_qa_b480_hero_plain", {
      animation: { preset: "word-reveal", emphasis: { kind: "color", color: "#FFD400" } },
    });
    expect(captionText(plain[0]), "the same first caption").toBe(captionText(first));
    expect([plain[0].timeline_in, plain[0].timeline_out]).toEqual([
      first.timeline_in,
      first.timeline_out,
    ]);
    expectSameReveal(
      styled,
      await stagesAt(qa, frames, "hero-plain"),
      frames,
      "add_captions, hero",
    );
  });

  test("a coloured run next to a plain run: the words arrive on the same frames as the same words without their looks", async ({
    qa,
  }) => {
    await qa.openProject("sweep_qa_b480_styled");
    const content = RED_AND_PLAIN;
    await captionsBy(qa, [
      { timeline_in: 0, timeline_out: 150, content, animation: { preset: "word-reveal" } },
      {
        timeline_in: 150,
        timeline_out: 300,
        content: plainOf(content),
        animation: { preset: "word-reveal" },
      },
    ]);
    // The second caption is the first without its looks, 150 frames later.
    const styled = await stagesAt(qa, AROUND, "red-and-plain");
    const plain = await stagesAt(
      qa,
      AROUND.map((f) => f + 150),
      "red-and-plain-plain",
    );
    expectSameReveal(styled, plain, AROUND, "a coloured run next to a plain run");
  });

  test("a hero word in the middle: the same frames as the plain words", async ({ qa }) => {
    await qa.openProject("sweep_qa_b480_hero_middle");
    const content = [{ text: "Only " }, { text: "$9", emphasis: true }, { text: " today" }];
    const animation = {
      preset: "word-reveal",
      emphasis: { kind: "color", color: "#FFD400" },
    };
    await captionsBy(qa, [
      { timeline_in: 0, timeline_out: 150, content, animation },
      { timeline_in: 150, timeline_out: 300, content: plainOf(content), animation },
    ]);
    // Three runs of 50 frames.
    const frames = [10, 48, 49, 50, 51, 52, 98, 99, 100, 101, 102, 140];
    const styled = await stagesAt(qa, frames, "hero-middle");
    const plain = await stagesAt(
      qa,
      frames.map((f) => f + 150),
      "hero-middle-plain",
    );
    expectSameReveal(styled, plain, frames, "a hero word in the middle");
  });

  test("the assistant rewords a styled word-by-word caption (update_text), and the person undoes and redoes it: the stage follows", async ({
    qa,
  }) => {
    await qa.openProject("sweep_qa_b480_edit");
    const [caption] = await captionsBy(qa, [
      {
        timeline_in: 0,
        timeline_out: 150,
        content: RED_AND_PLAIN,
        animation: { preset: "word-reveal" },
      },
    ]);
    // "Like" is on the stage from frame 0; "and", "subscribe" and "now" come on at 38, 75 and 113, in the caption's look
    // (row 11). Every later frame read must show its new word: a picture held still can still be the frame before's.
    const before = await stagesAt(
      qa,
      [12, 50, 90, 130],
      "edit-before",
      30,
      (k, l, earlier) => k === 0 || compare(earlier[k - 1], l).gained > 12,
    );
    for (const i of [1, 2, 3])
      expect(
        compare(before[i - 1], before[i]).gained,
        `before the edit, a word has arrived by frame ${[12, 50, 90, 130][i]}`,
      ).toBeGreaterThan(12);
    // Parked past the caption, so that until the stage draws the reworded caption it can only be blank: the first
    // reading after the edit cannot be the old words held still.
    await stepTo(qa.page, 150);
    await expect.poll(async () => (await look(qa.page)).ink).toBe(0);
    qa.server.script(
      callTools([
        {
          name: "update_text",
          arguments: {
            clip_ids: [caption.id],
            content: [
              { text: "Hit", style: { color: "#3399FF" } },
              { text: " the bell", emphasis: true },
            ],
          },
        },
      ]),
      say("Reworded."),
    );
    await qa.send("Make it say hit the bell instead");
    await expect(qa.reply("Reworded.")).toBeVisible({ timeout: 30_000 });
    await qa.idle();
    const saved = async () => clipsOf(await qa.savedTimeline()).find((c) => c.id === caption.id);
    await expect.poll(async () => captionText((await saved()) ?? {})).toBe("Hit the bell");
    // Two runs of 75 frames: "Hit", then "the" and "bell" sharing the second.
    const frames = [20, 60, 80, 100, 120, 140];
    const after = await stagesAt(
      qa,
      frames,
      "edit-after",
      30,
      (k, l, earlier) => (k !== 2 && k !== 4) || compare(earlier[k - 1], l).gained > 12,
    );
    const steps = after.slice(1).map((l, k) => compare(after[k], l));
    const report = `after update_text: ink ${JSON.stringify(after.map((l) => l.ink))}, steps ${JSON.stringify(steps)}`;
    console.log(`[qa-b480] ${report}`); // eslint-disable-line no-console
    expect(steps[1].gained, `${report}: "the" arrives at frame 75`).toBeGreaterThan(12);
    expect(steps[3].gained, `${report}: "bell" arrives at frame 113`).toBeGreaterThan(12);
    for (const s of steps) expect(s.lost, `${report}: nothing drawn goes`).toBeLessThanOrEqual(6);

    await qa.page.keyboard.press("ControlOrMeta+z");
    await expect
      .poll(async () => captionText((await saved()) ?? {}))
      .toBe("Like and subscribe now");
    const undone = await stagesAt(
      qa,
      [12, 50, 90, 130],
      "edit-undone",
      30,
      (k, l) => apart(l, before[k]) <= 10 + before[k].ink * 0.03,
    );
    undone.forEach((l, i) =>
      expect(
        apart(l, before[i]),
        `after undo, frame ${[12, 50, 90, 130][i]} is as before`,
      ).toBeLessThanOrEqual(10 + before[i].ink * 0.03),
    );
    await qa.page.keyboard.press("ControlOrMeta+Shift+z");
    await expect.poll(async () => captionText((await saved()) ?? {})).toBe("Hit the bell");
    const redone = await stagesAt(
      qa,
      frames,
      "edit-redone",
      30,
      (k, l) => apart(l, after[k]) <= 10 + after[k].ink * 0.03,
    );
    redone.forEach((l, i) =>
      expect(
        apart(l, after[i]),
        `after redo, frame ${frames[i]} is as after the edit`,
      ).toBeLessThanOrEqual(10 + after[i].ink * 0.03),
    );
  });

  // Captions this change leaves as they were: their pictures are kept (ARTDADDY_QA_FRAMES) and compared with client
  // staging's; each also holds the rule it draws by.
  const STYLED_RUNS = [
    { text: "Like", style: { color: "#FF0000" } },
    { text: " and" },
    { text: " subscribe", emphasis: true },
  ];
  const HERO_YELLOW = { kind: "color", color: "#FFD400" };
  for (const [label, content, animation, wordByWord] of [
    [
      "a plain caption on one run, word by word",
      [{ text: "Like and subscribe!" }],
      { preset: "word-reveal" },
      true,
    ],
    [
      "one word per item, word by word",
      [{ text: "Like" }, { text: "and" }, { text: "subscribe!" }],
      { preset: "word-reveal" },
      true,
    ],
    ["styled runs under append", STYLED_RUNS, { build: "append", emphasis: HERO_YELLOW }, false],
    [
      "styled runs under typewriter",
      STYLED_RUNS,
      { preset: "typewriter", emphasis: HERO_YELLOW },
      false,
    ],
    ["styled runs under karaoke", STYLED_RUNS, { preset: "karaoke" }, false],
    [
      "styled runs under phrase-chunks",
      STYLED_RUNS,
      { preset: "phrase-chunks", emphasis: HERO_YELLOW },
      false,
    ],
    ["styled runs under pop-in", STYLED_RUNS, { preset: "pop-in", emphasis: HERO_YELLOW }, false],
    ["styled runs with no animation", STYLED_RUNS, { emphasis: HERO_YELLOW }, false],
  ] as const) {
    test(`unchanged: ${label}`, async ({ qa }) => {
      const name = `unchanged-${label.replace(/[^a-z]+/gi, "-").toLowerCase()}`;
      await qa.openProject(`sweep_qa_b480_${name.replace(/-/g, "_")}`.slice(0, 60));
      await captionsBy(qa, [{ timeline_in: 0, timeline_out: 150, content, animation }]);
      const looks = await stagesAt(qa, [25, 75, 125], name);
      const steps = looks.slice(1).map((l, k) => compare(looks[k], l));
      const report = `${name}: ink ${JSON.stringify(looks.map((l) => l.ink))}, steps ${JSON.stringify(steps)}`;
      console.log(`[qa-b480] ${report}`); // eslint-disable-line no-console
      expect(looks[0].ink, report).toBeGreaterThan(30);
      if (wordByWord)
        for (const s of steps) {
          expect(s.gained, `${report}: a word arrives`).toBeGreaterThan(12);
          expect(s.lost, `${report}: nothing drawn goes`).toBeLessThanOrEqual(6);
        }
    });
  }
});
