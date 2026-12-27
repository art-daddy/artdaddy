// QA of art-daddy/backlog#892 and art-daddy/backlog#921 (items 3 and 4): a music bed or a voice-over whose generation
// was refused for credits says so on its clip where paid plans are open, and what it says never hides or blocks what the
// person can still do with the clip. Its volume line stays drawn, a Ctrl/Cmd+click on the line adds a key there even
// where the words are, a key still drags, Get more credits still opens the Credits screen, and at any width the whole
// sentence stays the clip's tooltip and the name of what the clip says. With paid plans closed it is the audio clip it
// always was. Judged on the pixels the clip draws, the saved timeline and the screen the offer opens; each test also
// keeps pictures of the clips (test-results) for review. Nothing reaches a vendor.
import { readFileSync } from "node:fs";
import path from "node:path";

import type { Locator, Page } from "@playwright/test";

import { musicAnswer } from "./lib/genDesk";
import { askMusic } from "./fixtures/replies/generate";
import { plainText } from "../agent-and-models/fixtures/replies/plainText";
import { callTools } from "../agent-and-models/lib/reply";
import type { AgentRig } from "../agent-and-models/lib/qa";
import {
  clipsOf,
  onShippedEngineOnly,
  TimelineRig,
  type Doc,
} from "../timeline-editing/lib/timeline";
import {
  CREDIT_LIMIT_REACHED,
  GET_MORE_CREDITS,
  MORE_ON_THE_CREDITS_PAGE,
  PLANS_SCREEN,
  USED_ALL_CREDITS,
} from "../../../src/lib/outOfCredits";
import { expect, test, type GenRig } from "./lib/gen";

/** What the person is told when their credits ran out where paid plans are open: the whole sentence. */
const TOLD = `${USED_ALL_CREDITS} ${MORE_ON_THE_CREDITS_PAGE}`;

const STARTED = "Making a music bed.";
const PLACED = "The bed is at the start, and a one-frame sting of it at five seconds.";
const REFUSED = "The music could not be made: you are out of credits.";

const samples = (
  JSON.parse(readFileSync(path.resolve("src/billing/fixtures/server.json"), "utf8")) as {
    samples: Record<string, unknown>;
  }
).samples;

interface Refused {
  tl: TimelineRig;
  /** The three-second bed at the start, and the one-frame sting at five seconds. */
  bed: Locator;
  sting: Locator;
  bedId: string;
}

/** Music asked of the agent, placed twice while it is being made (a three-second bed at the start and a one-frame sting
 *  at five seconds), then refused because the credits ran out: as a person meets it. `plans` opens paid plans. */
async function refusedMusic(qa: AgentRig, gen: GenRig, plans: boolean): Promise<Refused> {
  const billing = plans ? { billing: "test" } : {};
  qa.server.usage = {
    metered: true,
    used: 12,
    limit: 500,
    remaining: 488,
    over: false,
    ...billing,
  };
  if (plans)
    qa.server.billingAnswer = (method, p) => {
      if (method === "GET" && p === "/billing/plans") return { status: 200, body: samples.plans };
      if (p === "/billing/state" || p === "/billing/refresh")
        return { status: 200, body: samples.state_new };
      return { status: 404, body: { detail: "Not Found" } };
    };
  gen.desk.quote.music = 6;
  gen.desk.next("music", { kind: "order", answer: musicAnswer(2) });
  qa.server.script(askMusic(), plainText(STARTED));
  const id = await qa.openProject(plans ? "sweep_qa_refused_bed" : "sweep_qa_refused_bed_off");
  await qa.send("Add some calm guitar music");
  await gen.allowButton.click();
  await expect(qa.reply(STARTED)).toBeVisible({ timeout: 30_000 });
  await qa.idle();
  const ref = String((await gen.placeholder(id)).id);

  qa.server.script(
    callTools([
      {
        name: "add_clips",
        arguments: {
          entries: [
            { media_ref: ref, timeline_in: 0, duration: 90 },
            { media_ref: ref, timeline_in: 150, duration: 1 },
          ],
        },
      },
    ]),
    plainText(PLACED),
  );
  await qa.send("Put it at the start, and a one-frame sting of it at five seconds");
  // Placing music still being made can wait on its order's next check (seen at 23 s on a loaded PC).
  await expect(qa.reply(PLACED)).toBeVisible({ timeout: 60_000 });
  await qa.idle();

  qa.server.usage = { metered: true, used: 500, limit: 500, remaining: 0, over: true, ...billing };
  qa.server.script(plainText(REFUSED));
  gen.desk.fail("You are out of credits. Nothing was charged.", {
    code: "credit_limit_reached",
    detail: { scope: "user", used: 500, limit: 500 },
  });
  expect((await gen.settled(ref, id, 45_000)).status).toBe("failed");
  await expect(qa.reply(REFUSED)).toBeVisible({ timeout: 45_000 });
  await qa.idle();

  const tl = new TimelineRig(qa);
  tl.projectId = id;
  const doc = await tl.doc();
  const placed = clipsOf(doc)
    .filter((c) => c.media_ref === ref)
    .sort((a, b) => a.timeline_in - b.timeline_in);
  expect(placed.map((c) => [c.timeline_in, c.timeline_out])).toEqual([
    [0, 90],
    [150, 151],
  ]);
  expect(doc.tracks?.find((t) => t.id === placed[0].track)?.kind).toBe("audio");
  return { tl, bed: tl.clip(placed[0].id), sting: tl.clip(placed[1].id), bedId: placed[0].id };
}

/** The volume keys a clip has saved. */
function volumeOf(doc: Doc, clipId: string): Array<{ t: number; v: number }> {
  const v = clipsOf(doc).find((c) => c.id === clipId)?.volume;
  return Array.isArray(v) ? (v as Array<{ t: number; v: number }>) : [];
}

/** How far from the clip's left edge its words reach, in CSS pixels: right of that only the clip itself is drawn. */
function wordsRight(clip: Locator): Promise<number> {
  return clip.evaluate((el) => {
    const left = el.getBoundingClientRect().left;
    let right = 0;
    const walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    for (let n = walk.nextNode(); n; n = walk.nextNode()) {
      if (!n.textContent?.trim()) continue;
      const r = document.createRange();
      r.selectNodeContents(n);
      for (const b of r.getClientRects()) right = Math.max(right, b.right - left);
    }
    return right;
  });
}

/** Where a white line runs across `clip` between `from` and `to` (CSS pixels from its left edge), read from the
 *  clip's own pixels: the row (CSS pixels from its top) that is whitest on average, and by how much it is whiter than
 *  the clip five pixels above and below it. A line hidden under something opaque stands out by nothing. */
async function lineAcross(
  page: Page,
  clip: Locator,
  from: number,
  to: number,
): Promise<{ y: number; standsOut: number }> {
  await page.mouse.move(1, 1);
  const png = await clip.screenshot();
  const width = await clip.evaluate((el) => el.getBoundingClientRect().width);
  return page.evaluate(
    async ({ b64, from, to, width }) => {
      const img = new Image();
      img.src = `data:image/png;base64,${b64}`;
      await img.decode();
      const canvas = document.createElement("canvas");
      canvas.width = img.width;
      canvas.height = img.height;
      const ctx = canvas.getContext("2d");
      if (!ctx) throw new Error("no 2d canvas");
      ctx.drawImage(img, 0, 0);
      const { data } = ctx.getImageData(0, 0, img.width, img.height);
      const scale = img.width / width;
      const a = Math.max(0, Math.round(from * scale));
      const b = Math.min(img.width, Math.round(to * scale));
      const rows: number[] = [];
      for (let y = 0; y < img.height; y++) {
        let sum = 0;
        for (let x = a; x < b; x++) {
          const i = (y * img.width + x) * 4;
          sum += Math.min(data[i], data[i + 1], data[i + 2]);
        }
        rows.push(b > a ? sum / (b - a) : 0);
      }
      const off = Math.round(5 * scale);
      let best = off;
      for (let y = off; y < rows.length - off; y++) if (rows[y] > rows[best]) best = y;
      return {
        y: best / scale,
        standsOut: rows[best] - Math.max(rows[best - off], rows[best + off]),
      };
    },
    { b64: png.toString("base64"), from, to, width },
  );
}

/** A picture of the clips as a person sees them, the pointer away, kept with the test's results for review. */
async function picture(tl: TimelineRig, clips: Locator[], name: string): Promise<void> {
  await tl.page.mouse.move(1, 1);
  const boxes = await Promise.all(clips.map((c) => tl.box(c)));
  const x = Math.max(0, Math.min(...boxes.map((b) => b.x)) - 16);
  const y = Math.max(0, Math.min(...boxes.map((b) => b.y)) - 8);
  const right = Math.max(...boxes.map((b) => b.x + b.width)) + 16;
  const bottom = Math.max(...boxes.map((b) => b.y + b.height)) + 8;
  await tl.page.screenshot({
    path: test.info().outputPath(name),
    clip: { x, y, width: right - x, height: bottom - y },
  });
}

test.describe("an audio clip refused for credits", () => {
  onShippedEngineOnly();
  test.setTimeout(180_000);

  test("with paid plans open, it says so and offers Get more credits, and its volume line stays drawn, keyable through the words and draggable", async ({
    qa,
    gen,
  }) => {
    const { tl, bed, bedId } = await refusedMusic(qa, gen, true);
    await tl.setZoom(120);
    const headline = bed.getByText(CREDIT_LIMIT_REACHED, { exact: true });
    await expect(headline).toBeVisible({ timeout: 15_000 });
    const offer = bed.getByRole("button", { name: GET_MORE_CREDITS, exact: true });
    await expect(offer).toBeVisible();
    await picture(tl, [bed], "wide-billing-on.png");

    // Right of the words, nothing but the clip is drawn: the line must be seen there.
    const box = await tl.box(bed);
    const from = (await wordsRight(bed)) + 6;
    const to = box.width - 12;
    expect(to - from, "room right of the words to see the line").toBeGreaterThan(100);
    const before = await lineAcross(tl.page, bed, from, to);
    expect
      .soft(before.standsOut, "the volume line is drawn across the refused clip")
      .toBeGreaterThan(80);

    // A Ctrl/Cmd+click on the line where Get more credits is drawn over it adds a key there, and opens nothing.
    const o = await tl.box(offer);
    const onLine = Math.min(Math.max(box.y + before.y, o.y + 2), o.y + o.height - 2);
    await tl.page.mouse.move(o.x + o.width / 2, onLine);
    await tl.page.keyboard.down("ControlOrMeta");
    await tl.page.mouse.down();
    await tl.page.mouse.up();
    await tl.page.keyboard.up("ControlOrMeta");
    const key = bed.getByRole("slider", { name: "volume key" });
    await expect(key, "a Ctrl/Cmd+click on the line under the words adds a key").toHaveCount(1);
    await expect(offer, "and does not leave the timeline for the Credits screen").toBeVisible();
    const keyed = await tl.saved((d) => volumeOf(d, bedId).length === 1, "the key is saved");
    expect(
      volumeOf(keyed, bedId)[0].v,
      "the key sits on the line where it was clicked",
    ).toBeCloseTo(1, 0);

    // The key drags: down lowers the clip's volume, and the line drawn follows it.
    const k = await tl.box(key);
    const at = { x: k.x + k.width / 2, y: k.y + k.height / 2 };
    await tl.drag(at, { x: at.x + 12, y: at.y + 8 });
    await tl.saved(
      (d) => volumeOf(d, bedId).length === 1 && volumeOf(d, bedId)[0].v < 0.8,
      "dragging the key down lowers the clip's volume",
    );
    const after = await lineAcross(tl.page, bed, from, to);
    expect(after.standsOut, "the line is drawn after the drag").toBeGreaterThan(80);
    expect(after.y - before.y, "the line drawn moved down with the key").toBeGreaterThanOrEqual(4);
    await picture(tl, [bed], "wide-billing-on-key-dragged.png");

    // The offer still opens the Credits screen.
    await offer.click();
    await expect(qa.page.getByRole("heading", { name: PLANS_SCREEN, exact: true })).toBeVisible({
      timeout: 15_000,
    });
  });

  test("with paid plans open, at a short width and at the narrowest a clip is drawn, the whole sentence is its tooltip and the name of what it says", async ({
    qa,
    gen,
  }) => {
    const { tl, bed, sting } = await refusedMusic(qa, gen, true);
    await tl.setZoom(20);
    await expect(bed.getByText(CREDIT_LIMIT_REACHED, { exact: true })).toBeAttached({
      timeout: 15_000,
    });
    await picture(tl, [bed, sting], "narrow-billing-on.png");
    await tl.setZoom(4);
    await picture(tl, [bed, sting], "narrowest-billing-on.png");
    expect(
      (await tl.box(sting)).width,
      "the sting is drawn as narrow as a clip can be",
    ).toBeLessThan(3);
    for (const clip of [bed, sting]) {
      await expect(clip.getByRole("group", { name: TOLD, exact: true })).toHaveCount(1);
      await expect(clip).toHaveAttribute("title", new RegExp(`\\n${TOLD.replace(/\./g, "\\.")}$`));
    }
  });

  test("with paid plans closed, it is the audio clip it always was: nothing for sale, the line drawn and keyable", async ({
    qa,
    gen,
  }) => {
    const { tl, bed, sting, bedId } = await refusedMusic(qa, gen, false);
    await tl.setZoom(120);
    await picture(tl, [bed], "wide-billing-off.png");
    await expect(bed.getByRole("button", { name: GET_MORE_CREDITS, exact: true })).toHaveCount(0);
    await expect(bed.getByText(CREDIT_LIMIT_REACHED, { exact: true })).toHaveCount(0);
    await expect(bed.getByRole("group")).toHaveCount(0);
    const box = await tl.box(bed);
    const from = (await wordsRight(bed)) + 6;
    const line = await lineAcross(tl.page, bed, from, box.width - 12);
    expect(line.standsOut, "the volume line is drawn").toBeGreaterThan(80);
    const band = await tl.box(bed.getByTestId("volume-band"));
    await tl.page.mouse.move(band.x + band.width / 2, band.y + band.height / 2);
    await tl.page.keyboard.down("ControlOrMeta");
    await tl.page.mouse.down();
    await tl.page.mouse.up();
    await tl.page.keyboard.up("ControlOrMeta");
    await tl.saved((d) => volumeOf(d, bedId).length === 1, "a Ctrl/Cmd+click adds a key");
    await tl.setZoom(20);
    await picture(tl, [bed, sting], "narrow-billing-off.png");
  });
});
