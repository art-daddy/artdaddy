// QA of art-daddy/artdaddy#65 (art-daddy/backlog#151): a picture or video the vendor refused as busy
// AFTER the server took its order fails within seconds, the agent is told, and nothing is paid for
// twice. refused.spec.ts holds the plain busy picture and video; this file holds what is around them:
// a clip already placed on the picture, the app quit and started again, two pictures in one call, a
// finished answer that says the generation failed, and the answers that must read as they did before
// (busy before the order was taken, out of credits after it, a result the app cannot download).
// Judged on the screen, the saved project (library.json, timeline.json, jobs.json) and what the paid
// side saw. Nothing reaches a vendor.
import { readdir } from "node:fs/promises";
import path from "node:path";

import type { Locator, Route } from "@playwright/test";

import { imageAnswer, type Answer } from "./lib/genDesk";
import { askImage, askVideo } from "./fixtures/replies/generate";
import { addClips } from "../agent-and-models/fixtures/replies/addClips";
import { plainText } from "../agent-and-models/fixtures/replies/plainText";
import { callTools, type Round } from "../agent-and-models/lib/reply";
import type { AgentRig, SavedTimeline } from "../agent-and-models/lib/qa";
import { startTimer } from "../../lib/timing";
import { expect, knownBug, test, waitName, type GenRig } from "./lib/gen";

const BUSY = "The model is busy right now (rate limited).";
const OUT_OF_CREDITS = { metered: true, used: 500, limit: 500, remaining: 0, over: true };
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Expose-Headers": "X-Request-ID, Retry-After",
};

/** The tool's own advice for a busy model, as the agent must be told it. */
const switchAdvice = (kind: "image" | "video"): RegExp =>
  new RegExp(`Do NOT retry the same model .* switch to a DIFFERENT ${kind} model`);

const clipsOf = (tl: SavedTimeline | null): Array<Record<string, unknown>> =>
  (tl?.tracks ?? []).flatMap((t) => t.clips ?? []);

/** The media_ref the image tool handed the model back. */
const refFrom = (round: Round): string =>
  String(
    (round.toolResults[0]?.result?.assets as Array<{ media_ref?: string }> | undefined)?.[0]
      ?.media_ref ?? "",
  );

interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Where the words of an element are drawn on screen: the box of its text, not of the element (the clip's
 *  "Generating…" layer covers the whole clip by design, so element boxes would always meet). */
function wordsBox(locator: Locator): Promise<Box> {
  return locator.evaluate((el) => {
    const range = document.createRange();
    range.selectNodeContents(el);
    const b = range.getBoundingClientRect();
    return { x: b.x, y: b.y, w: b.width, h: b.height };
  });
}

const drawnOver = (a: Box, b: Box): boolean =>
  a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

/** The job ledger as saved (`internals/jobs.json`). */
async function savedJobs(qa: AgentRig, id: string): Promise<Array<Record<string, unknown>>> {
  return (
    (
      await qa.shell.readProjectJson<{ jobs?: Array<Record<string, unknown>> }>(
        id,
        "internals/jobs.json",
      )
    )?.jobs ?? []
  );
}

/** The job's ledger row as saved: written after the library rows it fails or fills, so a check waits for it. */
async function ledgerSays(qa: AgentRig, id: string, statuses: string[]): Promise<void> {
  await expect
    .poll(async () => (await savedJobs(qa, id)).map((j) => j.status), {
      message: `the job's ledger row (internals/jobs.json) says ${statuses.join(", ")}`,
      timeout: 10_000,
    })
    .toEqual(statuses);
}
/** Whether any model round the app sent carried `pattern` (its text, its extra texts, its tool results). */
function agentWasTold(qa: AgentRig, pattern: RegExp): boolean {
  return qa.server
    .modelRounds()
    .some((s) =>
      pattern.test(
        JSON.stringify((s.body as { round_input?: unknown } | null)?.round_input ?? null),
      ),
    );
}

/** Quit and start the app again, then open `name` from File > Open Project, as AgentRig.reopen does,
 *  with `whileClosed` run after the old page is gone and before the project is opened again. */
async function reopenWith(
  qa: AgentRig,
  name: string,
  whileClosed: () => void = () => undefined,
): Promise<string> {
  await qa.open();
  whileClosed();
  await qa.page.getByRole("button", { name: "File", exact: true }).click();
  await qa.page
    .getByRole("button", { name: /Open Project/i })
    .first()
    .click();
  await qa.page.getByRole("button", { name, exact: true }).click();
  await qa.page.waitForURL(/\/p\//, { timeout: 30_000 });
  await expect(qa.composer).toBeEnabled({ timeout: 30_000 });
  return qa.projectId();
}

/** Keep what the person and the agent were told, word for word (the saved rows, the chat's failure lines and
 *  the app's "background work finished" messages), so the same test on two builds can be compared. */
async function keepWords(qa: AgentRig, gen: GenRig, id: string): Promise<void> {
  const rows = (await gen.generatedRows(id)).map((r) => ({
    status: r.status ?? "ready",
    error: r.error ?? null,
  }));
  const chat = await qa.pane.getByText(/ failed — /).allInnerTexts();
  const told = gen.wakeRounds().map((r) => r.text);
  await test.info().attach("words.json", {
    body: JSON.stringify({ rows, chat, told }, null, 2),
    contentType: "application/json",
  });
}

/** Ask for a generation as an order, allow it, and wait for the turn to end; returns the placeholder's id. */
async function orderAndWait(
  qa: AgentRig,
  gen: GenRig,
  id: string,
  prompt: string,
  onItsWay: string,
): Promise<string> {
  await qa.send(prompt);
  await gen.allowButton.click();
  await expect(qa.reply(onItsWay)).toBeVisible({ timeout: 20_000 });
  await qa.idle();
  const row = await gen.placeholder(id);
  expect(row.status).toBe("generating");
  return String(row.id);
}

test.describe("a generation the vendor refused as busy, and what is around it", () => {
  test.setTimeout(150_000);

  test("a clip placed on the picture says it failed once the vendor is busy, and an export is refused naming it, never as still generating", async ({
    qa,
    gen,
  }) => {
    gen.desk.next("generate_image", { kind: "order", answer: imageAnswer() });
    let ref = "";
    qa.server.script(
      askImage(),
      (round: Round) => {
        ref = refFrom(round);
        return addClips(ref, 90);
      },
      plainText("The picture is placed at the start; it will appear when it is ready."),
    );
    const id = await qa.openProject("sweep_qa_busy_placed");
    await qa.send("Make an opening picture and put it at the start");
    await gen.allowButton.click();
    await expect(
      qa.reply("The picture is placed at the start; it will appear when it is ready."),
    ).toBeVisible({ timeout: 20_000 });
    await qa.idle();
    await expect.poll(async () => clipsOf(await qa.savedTimeline(id)).length).toBe(1);
    const [clip] = clipsOf(await qa.savedTimeline(id));
    expect(clip).toMatchObject({ media_ref: ref, timeline_in: 0, timeline_out: 90 });
    const onTimeline = qa.timelineClip(String(clip.id));
    await expect(onTimeline.getByText("Generating…")).toBeVisible({ timeout: 10_000 });

    qa.server.script(plainText("The picture service is busy; I can try another model."));
    const shown = startTimer(
      waitName("generation", "the vendor busy to a placed clip that says it failed"),
    );
    gen.desk.fail(BUSY, { code: "rate_limited", retryable: true });
    await expect(
      onTimeline.getByText("Generation failed"),
      "the placed clip says its picture failed, not that it is still being made",
    ).toBeVisible({ timeout: 15_000 });
    shown.stop();
    await expect(onTimeline.getByText("Generating…")).toHaveCount(0);
    await expect(qa.reply("The picture service is busy; I can try another model.")).toBeVisible({
      timeout: 20_000,
    });
    await qa.idle();
    // The placement is kept, pointing at the failed picture; the library row and the job say why.
    expect(clipsOf(await qa.savedTimeline(id))).toEqual([clip]);
    const row = await gen.row(ref, id);
    expect(row?.status).toBe("failed");
    expect(String(row?.error)).toMatch(switchAdvice("image"));
    await ledgerSays(qa, id, ["failed"]);

    // The person asks for the video: the export is refused, naming the clip as failed (not as still
    // being made), and nothing is encoded or written.
    const encodes = () =>
      qa.shell.sidecarRuns.filter((r) => /ffmpeg/i.test(r.program) && !/ffprobe/i.test(r.program));
    const encodesBefore = encodes().length;
    let told: Round["toolResults"] = [];
    qa.server.script(callTools([{ name: "export", arguments: {} }]), (round: Round) => {
      told = round.toolResults;
      return plainText("The export was refused: the opening picture failed.");
    });
    await qa.send("Export the video");
    await expect(qa.reply("The export was refused: the opening picture failed.")).toBeVisible({
      timeout: 30_000,
    });
    await qa.idle();
    expect(told[0]?.name).toBe("export");
    expect(told[0]?.result?.ok).toBe(false);
    expect(String(told[0]?.result?.error)).toBe(
      `generation failed for ${String(clip.id)}; replace or remove it before exporting.`,
    );
    expect(told[0]?.result?.unresolved_media).toEqual([
      expect.objectContaining({ clip_id: clip.id, media_ref: ref, status: "failed" }),
    ]);
    expect(encodes().slice(encodesBefore)).toEqual([]);
    expect(await readdir(path.join(qa.shell.root, "downloads"))).toEqual([]);
    expect(gen.desk.calls()).toHaveLength(1);
    expect(gen.desk.order().acks).toBe(0);
  });

  test("a clip on a picture being made, and then refused as busy, shows its name and its state apart", async ({
    qa,
    gen,
  }) => {
    gen.desk.next("generate_image", { kind: "order", answer: imageAnswer() });
    let ref = "";
    qa.server.script(
      askImage(),
      (round: Round) => {
        ref = refFrom(round);
        return addClips(ref, 90);
      },
      plainText("The picture is placed at the start."),
    );
    const id = await qa.openProject("sweep_qa_busy_tile");
    await qa.send("Make an opening picture and put it at the start");
    await gen.allowButton.click();
    await expect(qa.reply("The picture is placed at the start.")).toBeVisible({ timeout: 20_000 });
    await qa.idle();
    await expect.poll(async () => clipsOf(await qa.savedTimeline(id)).length).toBe(1);
    const [clip] = clipsOf(await qa.savedTimeline(id));
    const onTimeline = qa.timelineClip(String(clip.id));
    const name = onTimeline.getByText("generated-1.png", { exact: true });
    const generating = onTimeline.getByText("Generating…");
    await expect(generating).toBeVisible({ timeout: 10_000 });
    await expect(name).toBeVisible();
    const whileMade = drawnOver(await wordsBox(name), await wordsBox(generating));

    qa.server.script(plainText("The picture service is busy; I can try another model."));
    gen.desk.fail(BUSY, { code: "rate_limited", retryable: true });
    const failed = onTimeline.getByText("Generation failed");
    await expect(failed).toBeVisible({ timeout: 15_000 });
    const afterFail = drawnOver(await wordsBox(name), await wordsBox(failed));
    await expect(qa.reply("The picture service is busy; I can try another model.")).toBeVisible({
      timeout: 20_000,
    });
    await qa.idle();
    test.info().annotations.push({
      type: "the clip's name and its state drawn over each other",
      description: `while being made: ${whileMade}; after it failed: ${afterFail}`,
    });
    knownBug(
      "A clip on a picture still being made, or whose making failed, shows its name and 'Generating…' or 'Generation failed' drawn over each other",
      /the clip's name and its state are drawn apart/,
    );
    expect(
      [whileMade, afterFail],
      "the clip's name and its state are drawn apart, while being made and after it failed",
    ).toEqual([false, false]);
  });

  test("two pictures in one call refused as busy: both fail, the chat says so once, the agent is told once, nothing is paid for twice", async ({
    qa,
    gen,
  }) => {
    gen.desk.next("generate_image", { kind: "order", answer: imageAnswer(2) });
    qa.server.script(askImage({ count: 2 }), plainText("The two pictures are on their way."));
    const id = await qa.openProject("sweep_qa_busy_two");
    await qa.send("Make two opening pictures of a paper boat");
    await gen.allowButton.click();
    await expect(qa.reply("The two pictures are on their way.")).toBeVisible({ timeout: 20_000 });
    await qa.idle();
    await expect.poll(async () => (await gen.generatedRows(id)).length).toBe(2);

    qa.server.script(plainText("Both pictures hit a busy model; I can try another one."));
    const failed = startTimer(waitName("generation", "the vendor busy to two failed pictures"));
    gen.desk.fail(BUSY, { code: "rate_limited", retryable: true });
    await expect
      .poll(async () => (await gen.generatedRows(id)).map((r) => r.status), {
        message: "both pictures of a busy call are failed, not left generating",
        timeout: 12_000,
      })
      .toEqual(["failed", "failed"]);
    failed.stop();
    for (const row of await gen.generatedRows(id))
      expect(String(row.error)).toMatch(switchAdvice("image"));
    await ledgerSays(qa, id, ["failed"]);
    await expect(qa.pane.getByText(/^2 images failed — /)).toHaveCount(1);
    await expect(qa.reply("Both pictures hit a busy model; I can try another one.")).toBeVisible({
      timeout: 20_000,
    });
    await qa.idle();
    expect(gen.wakeRounds()).toHaveLength(1);
    expect(gen.wakeRounds()[0].text).toMatch(switchAdvice("image"));
    expect(gen.desk.calls()).toHaveLength(1);
    expect(gen.desk.order().acks).toBe(0);
  });

  for (const kind of ["image", "video"] as const)
    test(`a finished ${kind} whose answer says the generation failed ends failed with its words, not left generating`, async ({
      qa,
      gen,
    }) => {
      const proxy = kind === "image" ? "generate_image" : "generate_video";
      const words = `The provider returned no ${kind} for this request.`;
      const answer: Answer = { result: { ok: false, error: words } };
      gen.desk.next(proxy, { kind: "order", answer });
      qa.server.script(
        kind === "image" ? askImage() : askVideo(),
        plainText(`The ${kind} is on its way.`),
      );
      const id = await qa.openProject(`sweep_qa_busy_said_failed_${kind}`);
      const ref = await orderAndWait(
        qa,
        gen,
        id,
        `Make an opening ${kind}`,
        `The ${kind} is on its way.`,
      );

      qa.server.script(plainText(`The ${kind} could not be made.`));
      gen.desk.finish();
      await expect
        .poll(async () => (await gen.row(ref, id))?.status, {
          message: `a finished ${kind} that says it failed is failed, not left generating`,
          timeout: 12_000,
        })
        .toBe("failed");
      expect((await gen.row(ref, id))?.error).toBe(words);
      await ledgerSays(qa, id, ["failed"]);
      const label = kind === "image" ? "an image" : "a 4s video";
      await expect(qa.pane.getByText(`${label} failed — ${words}`)).toBeVisible();
      await expect(qa.reply(`The ${kind} could not be made.`)).toBeVisible({ timeout: 20_000 });
      expect(gen.wakeRounds()[0]?.text).toContain(`- ${label} FAILED: ${words}`);
      // Fetched once, never confirmed (the server keeps it for the support to find), never sent again.
      expect(gen.desk.order().downloads).toBe(1);
      expect(gen.desk.order().acks).toBe(0);
      expect(gen.desk.calls()).toHaveLength(1);
    });

  for (const when of ["while the app is closed", "after the project is open again"] as const)
    test(`the app is quit while the picture is being made and the vendor answers busy ${when}: the job ends failed, once, with no second paid call`, async ({
      qa,
      gen,
    }) => {
      gen.desk.next("generate_image", { kind: "order", answer: imageAnswer() });
      qa.server.script(askImage(), plainText("The picture is on its way."));
      const name = `sweep_qa_busy_restart_${when === "while the app is closed" ? "closed" : "open"}`;
      const id = await qa.openProject(name);
      const ref = await orderAndWait(
        qa,
        gen,
        id,
        "Make an opening picture of a paper boat",
        "The picture is on its way.",
      );
      const orderId = gen.desk.order().id;
      // After a restart the app may or may not wake the agent by itself (art-daddy/backlog#157): a reply
      // is ready for it either way.
      qa.server.script(plainText("Noted."));

      const closedBusy = when === "while the app is closed";
      const timer: { started: { stop(): unknown } | null } = { started: null };
      expect(
        await reopenWith(qa, name, () => {
          if (!closedBusy) return;
          gen.desk.fail(BUSY, { code: "rate_limited", retryable: true });
          timer.started = startTimer(
            waitName(
              "generation",
              "opening the project again to a picture refused as busy while closed",
            ),
          );
        }),
      ).toBe(id);
      if (!closedBusy) {
        // Taken over: the app asks the server about the order it recorded, and nothing is sent again.
        const polled = gen.desk.order(orderId).polls;
        await expect
          .poll(() => gen.desk.order(orderId).polls, { timeout: 30_000 })
          .toBeGreaterThan(polled);
        expect((await gen.row(ref, id))?.status).toBe("generating");
        gen.desk.fail(BUSY, { code: "rate_limited", retryable: true });
        timer.started = startTimer(
          waitName("generation", "the vendor busy to a failed picture after a restart"),
        );
      }
      await expect
        .poll(async () => (await gen.row(ref, id))?.status, {
          message: "the busy picture is failed after the restart, not left generating",
          timeout: 30_000,
        })
        .toBe("failed");
      timer.started?.stop();
      // After a restart the job ends with the server's own words, not the tool's switch-model advice (a
      // follow-up the builder named on the card, not a failure of this change).
      expect((await gen.row(ref, id))?.error).toBe(BUSY);
      await ledgerSays(qa, id, ["failed"]);
      expect(gen.desk.calls()).toHaveLength(1);
      expect(gen.desk.orders.size).toBe(1);
      expect(gen.desk.order(orderId).acks).toBe(0);
      await keepWords(qa, gen, id);
    });

  test("a finished picture the app cannot download stays running, as before: nothing is failed, said or sent again, and the next launch collects it", async ({
    qa,
    gen,
  }) => {
    gen.desk.next("generate_image", { kind: "order", answer: imageAnswer() });
    qa.server.script(askImage(), plainText("The picture is on its way."));
    const name = "sweep_qa_busy_nolink";
    const id = await qa.openProject(name);
    const ref = await orderAndWait(
      qa,
      gen,
      id,
      "Make an opening picture of a paper boat",
      "The picture is on its way.",
    );

    // The private link to the finished file refuses every fetch (a link the bucket will not honour).
    let refused = 0;
    const refuseLink = async (route: Route) => {
      refused += 1;
      await route.fulfill({ status: 403, headers: CORS, body: "" });
    };
    const link = `${qa.server.origin}/qa-results/**`;
    await qa.page.route(link, refuseLink);
    gen.desk.finish();
    // The app tries the link, asks for a fresh one, tries again... and then stops for now.
    await expect.poll(() => refused, { timeout: 45_000 }).toBeGreaterThan(10);
    const gaveUpAt = refused;
    await qa.page.waitForTimeout(4_000);
    expect(refused, "the app stopped fetching the link for now").toBe(gaveUpAt);
    // Left running for the next launch: the row is still being made, the job still runs, nobody was
    // told it failed, and nothing was confirmed or sent again.
    expect((await gen.row(ref, id))?.status).toBe("generating");
    expect((await savedJobs(qa, id)).map((j) => j.status)).toEqual(["running"]);
    await expect(qa.pane.getByText(/^an image failed — /)).toHaveCount(0);
    expect(gen.wakeRounds()).toHaveLength(0);
    expect(gen.desk.order().acks).toBe(0);
    expect(gen.desk.calls()).toHaveLength(1);
    await keepWords(qa, gen, id);

    // The next launch, with the link working again, collects it once.
    await qa.page.unroute(link, refuseLink);
    qa.server.script(plainText("Noted."), plainText("Noted."));
    expect(await reopenWith(qa, name)).toBe(id);
    await expect
      .poll(async () => (await gen.row(ref, id))?.status ?? "ready", { timeout: 30_000 })
      .toBe("ready");
    await expect.poll(() => gen.desk.order().acks, { timeout: 10_000 }).toBe(1);
    await ledgerSays(qa, id, ["done"]);
    expect(gen.desk.calls()).toHaveLength(1);
  });

  test("the vendor is busy before the server took the order: the picture fails at once, as before, and no order is asked about", async ({
    qa,
    gen,
  }) => {
    // The paid call itself is answered "busy" (429), with no wait asked for, so the app's own retries
    // run at once; none of them is taken as an order. Held until the turn has ended, as a verdict is.
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const posts: number[] = [];
    await qa.page.route(`${qa.server.origin}/ai/generate_image`, async (route: Route) => {
      if (route.request().method() !== "POST") return route.fallback();
      posts.push(Date.now());
      await held;
      await route.fulfill({
        status: 429,
        headers: { ...CORS, "Retry-After": "0" },
        contentType: "application/json",
        body: JSON.stringify({ detail: { error: "rate_limited" } }),
      });
    });
    qa.server.script(askImage(), plainText("The picture is on its way."));
    const id = await qa.openProject("sweep_qa_busy_before_order");
    const ref = await orderAndWait(
      qa,
      gen,
      id,
      "Make an opening picture of a paper boat",
      "The picture is on its way.",
    );
    qa.server.script(plainText("The picture service is busy; I can try another model."));
    const failed = startTimer(waitName("generation", "busy before the order to a failed image"));
    release();
    await expect
      .poll(async () => (await gen.row(ref, id))?.status, { timeout: 12_000 })
      .toBe("failed");
    failed.stop();
    expect(String((await gen.row(ref, id))?.error)).toMatch(switchAdvice("image"));
    await ledgerSays(qa, id, ["failed"]);
    await expect(qa.pane.getByText(/^an image failed — /)).toBeVisible();
    await expect(qa.reply("The picture service is busy; I can try another model.")).toBeVisible({
      timeout: 20_000,
    });
    await qa.idle();
    expect(agentWasTold(qa, switchAdvice("image"))).toBe(true);
    // The first call and the app's three retries of a 429 (it did nothing, so asking again is free); no
    // order was made, and none was asked about.
    expect(posts).toHaveLength(4);
    expect(gen.desk.orders.size).toBe(0);
    // Any question about an order would reach the desk as one it never had.
    expect(gen.desk.unknownAsks).toBe(0);
    await keepWords(qa, gen, id);
  });

  test("the account runs out of credits after the server took the order: it reads as it did, the readout turns to the way out, and nothing is retried", async ({
    qa,
    gen,
  }) => {
    gen.desk.quote.generate_image = 24;
    gen.desk.next("generate_image", { kind: "order", answer: imageAnswer() });
    qa.server.script(askImage(), plainText("The picture is on its way."));
    const id = await qa.openProject("sweep_qa_busy_credits_after");
    await qa.send("Make an opening picture of a paper boat");
    await expect(gen.priceLine).toHaveText("Up to 24 credits · you have 488 left", {
      timeout: 15_000,
    });
    await gen.allowButton.click();
    await expect(qa.reply("The picture is on its way.")).toBeVisible({ timeout: 20_000 });
    await qa.idle();
    const ref = String((await gen.placeholder(id)).id);

    qa.server.usage = { ...OUT_OF_CREDITS };
    qa.server.script(plainText("The picture could not be made: you are out of credits."));
    gen.desk.fail("You are out of credits. Nothing was charged.", {
      code: "credit_limit_reached",
      detail: { scope: "user", used: 500, limit: 500 },
    });
    await expect(qa.reply("The picture could not be made: you are out of credits.")).toBeVisible({
      timeout: 30_000,
    });
    await qa.idle();
    const row = await gen.row(ref, id);
    expect(row?.status).toBe("failed");
    expect(String(row?.error)).toMatch(/credit limit is reached/);
    await ledgerSays(qa, id, ["failed"]);
    await expect(qa.pane.getByText("an image failed — out of credits")).toBeVisible();
    await expect(
      qa.page.getByRole("button", { name: "0 cr — Join our Discord to get more" }),
    ).toBeVisible();
    expect(gen.wakeRounds()[0]?.text).toMatch(/- an image FAILED: .*credit limit is reached/);
    await qa.page.waitForTimeout(2000);
    expect(gen.desk.calls()).toHaveLength(1);
    expect(gen.desk.order().acks).toBe(0);
    await keepWords(qa, gen, id);
  });
});
