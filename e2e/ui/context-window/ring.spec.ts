// The ring under the message box and its popover (art-daddy/backlog#229; mockups-final.html frames 1, 4 and 5).
// Judged on what the person reads (the percent, the colour, the popover's words) against what the server said
// (the round's `context` block and `usage.credits`), and on what the app kept after a reopen.
import { promises as fsp } from "node:fs";
import path from "node:path";

import { httpAnswer, stream, textResult } from "../agent-and-models/lib/reply";
import { record } from "../../lib/timing";
import { compacted } from "./fixtures/replies/compaction";
import {
  AT,
  MOCKUP_INPUT,
  kOf,
  pctOf,
  sayAt,
  stepAt,
  withWindow,
  WINDOW,
} from "./fixtures/replies/context";
import { expect, test } from "./lib/rig";

const PROJECT = "sweep_qa_ctxw_ring";

test("B1: the ring reads the server's last call, as a percent of the whole 272K window", async ({
  qa,
  cw,
}) => {
  await qa.openProject(PROJECT);
  await cw.watchRing();
  qa.server.script(sayAt("Here's a first cut.", { input: MOCKUP_INPUT, credits: 1.2 }));
  await qa.send("make a first cut from the interview");
  await expect(cw.ring).toContainText("38%");
  const round = qa.server.modelRounds()[0];
  const shown = await cw.ringReadAt(/38%/);
  expect(shown).not.toBeNull();
  record(cw.wait("ring shows the new percent after a reply"), shown! - cw.noted(round.endedAt));

  await cw.openPopover("click");
  await expect(cw.popover).toContainText("Context window");
  await expect(cw.popover).toContainText(`${kOf(MOCKUP_INPUT)} / 272K · ${pctOf(MOCKUP_INPUT)}%`);
  // Not an estimate: the server gave the number, so the popover does not say "about".
  await expect(cw.popover).not.toContainText("about");
});

test("B1b: the ring's wait is timed on one clock: a page clock 2 s behind the test's changes nothing", async ({
  qa,
  cw,
}) => {
  await qa.openProject(PROJECT);
  await cw.skewPageClock(-2_000);
  await cw.watchRing();
  qa.server.script(sayAt("Here's a first cut.", { input: MOCKUP_INPUT, credits: 1.2 }));
  await qa.send("make a first cut from the interview");
  await expect(cw.ring).toContainText("38%");
  const round = qa.server.modelRounds()[0];
  const shown = await cw.ringReadAt(/38%/);
  expect(shown).not.toBeNull();
  // A wait cannot end before it began, and a person-visible ring does not take seconds to follow a reply.
  const wait = shown! - cw.noted(round.endedAt);
  expect(wait).toBeGreaterThanOrEqual(0);
  expect(wait).toBeLessThan(1_500);
});

test("B2: grey under 75%, amber from 75% exactly, red from 90% exactly", async ({ qa, cw }) => {
  test.setTimeout(120_000);
  await qa.openProject(PROJECT);
  // Below the compaction line only: a figure at or over 80% would (rightly) start a compaction before the
  // next message, which compaction.spec.ts covers. Each step is one round the server reports.
  const steps: Array<[number, number, string]> = [
    [AT.belowAmber, 74, "ok"],
    [AT.amber, 75, "amber"],
    [AT.belowCompact, 79, "amber"],
  ];
  for (const [input, pct, level] of steps) {
    qa.server.script(sayAt(`At ${input}.`, { input, credits: 0.1 }));
    await qa.send(`step to ${input}`);
    await expect(cw.ring).toContainText(`${pct}%`);
    expect(await cw.ringLevel(), `${input} tokens`).toBe(level);
    await qa.idle();
  }
});

test("B2b: red from 90% exactly (a single step that jumps past 80% straight to 90%)", async ({
  qa,
  cw,
}) => {
  await qa.openProject(PROJECT);
  // One turn whose tool round reports 89%, then its answer 90%: the ring follows each round. Whatever the app does
  // before the NEXT message (it compacts: compaction.spec.ts), these rounds were already answered.
  qa.server.script(
    stepAt([{ name: "get_timeline", arguments: {} }], AT.belowRed),
    sayAt("Read it.", { input: AT.red, credits: 0.2 }),
  );
  await qa.send("look at the timeline");
  await expect(cw.ring).toContainText("90%");
  expect(await cw.ringLevel()).toBe("red");
});

test("B3: hovering opens the details, the pointer can move into them, leaving closes them", async ({
  qa,
  cw,
}) => {
  await qa.openProject(PROJECT);
  qa.server.script(sayAt("Done.", { input: MOCKUP_INPUT, credits: 1 }));
  await qa.send("hi");
  await qa.idle();
  const t0 = Date.now();
  await cw.watchPopover();
  await cw.ring.hover();
  await expect(cw.popover).toBeVisible();
  // The app's own latency: from the pointer entering the ring to the details on screen (page clock), not the time
  // the test's hover action took to get there.
  record(cw.wait("popover opens on hover"), (await cw.popoverLatency()) ?? Date.now() - t0);
  await cw.compactNowButton.hover();
  await expect(cw.popover).toBeVisible();
  // Away from both (the popover lies over the message box, as drawn): the pane's own heading.
  await qa.pane.getByRole("heading", { name: "Assistant" }).hover();
  await expect(cw.popover).toBeHidden({ timeout: 2_000 });
});

test("B4: a click keeps the details open; a click outside or Escape closes them; keys reach the ring", async ({
  qa,
  cw,
}) => {
  await qa.openProject(PROJECT);
  qa.server.script(sayAt("Done.", { input: MOCKUP_INPUT, credits: 1 }));
  await qa.send("hi");
  await qa.idle();
  const t0 = Date.now();
  await cw.ring.click();
  await expect(cw.popover).toBeVisible();
  record(cw.wait("popover opens on click"), Date.now() - t0);
  // A click-opened popover does not close when the pointer leaves it.
  await qa.pane.getByRole("heading", { name: "Assistant" }).hover();
  await expect(cw.popover).toBeVisible();
  await qa.pane.getByRole("heading", { name: "Assistant" }).click();
  await expect(cw.popover).toBeHidden();
  await cw.ring.focus();
  await qa.page.keyboard.press("Enter");
  await expect(cw.popover).toBeVisible();
  await qa.page.keyboard.press("Escape");
  await expect(cw.popover).toBeHidden();
  await expect(cw.ring).toBeFocused();
});

test("B5: the details hold one bar with the reply's room hatched, the credits and two actions, and nothing else", async ({
  qa,
  cw,
}) => {
  await qa.openProject(PROJECT);
  qa.server.script(sayAt("Done.", { input: MOCKUP_INPUT, credits: 38.6 }));
  await qa.send("hi");
  await qa.idle();
  await cw.openPopover("click");
  const bar = cw.popover.getByRole("img");
  await expect(bar).toHaveCount(1);
  // The used part and the reply's room, measured on screen against the bar's width.
  const widths = await bar.evaluate((el) => {
    const track = el.firstElementChild as HTMLElement;
    const parts = [...track.children].map((c) => (c as HTMLElement).getBoundingClientRect().width);
    return { track: track.getBoundingClientRect().width, parts };
  });
  expect(widths.parts.length).toBe(2);
  expect(widths.parts[0] / widths.track).toBeCloseTo(MOCKUP_INPUT / WINDOW, 1);
  expect(widths.parts[1] / widths.track).toBeCloseTo(32_768 / WINDOW, 1);
  await bar.hover();
  await expect(qa.page.getByRole("tooltip")).toHaveText("Kept for the reply · 32K");
  await expect(cw.popover).toContainText("Credits used by this chat");
  await expect(cw.popover).toContainText("38.6");
  await expect(cw.compactNowButton).toBeVisible();
  await expect(cw.newChatInPopover).toBeVisible();
  // The owner took these out: no window choice, no used/reserved/free table, no prices.
  await expect(cw.popover).not.toContainText(/1M|Reserved|Free\b|\$|per token|per 1M/i);
});

test("B6: the credits add every booked round and the summary, and survive a reopen", async ({
  qa,
  cw,
}) => {
  const id = await qa.openProject(PROJECT);
  qa.server.script(
    stepAt([{ name: "get_timeline", arguments: {} }], 60_000, 1.2),
    sayAt("First.", { input: 61_000, credits: 0.4 }),
  );
  await qa.send("first");
  await qa.idle();
  await cw.openPopover("click");
  await expect(cw.popover).toContainText("1.6");
  await qa.page.keyboard.press("Escape");
  // A second turn: a compaction summarizes the turns before the last one, so it needs two.
  qa.server.script(sayAt("Second.", { input: 62_000, credits: 0.4 }));
  await qa.send("second");
  await qa.idle();
  cw.desk.next({
    kind: "ok",
    answer: compacted(["first"], { before: 62_000, after: 20_000, credits: 2 }),
  });
  await cw.compactByHand();
  await expect(cw.compactedLine).toBeVisible();
  await cw.openPopover("click");
  await expect(cw.popover).toContainText("4");
  await expect(cw.popover).toContainText(/Credits used by this chat\s*4(?![\d.])/);
  await qa.reopen(PROJECT);
  expect(qa.projectId()).toBe(id);
  await cw.openPopover("click");
  await expect(cw.popover).toContainText(/Credits used by this chat\s*4(?![\d.])/);
});

test("B7: a round whose charge is not known makes the chat's credits unknown, for good", async ({
  qa,
  cw,
}) => {
  await qa.openProject(PROJECT);
  qa.server.script(sayAt("One.", { input: 50_000, credits: 1 }), sayAt("Two.", { input: 52_000 }));
  await qa.send("one");
  await qa.idle();
  await qa.send("two");
  await qa.idle();
  qa.server.script(sayAt("Three.", { input: 53_000, credits: 1 }));
  await qa.send("three");
  await qa.idle();
  await cw.openPopover("click");
  await expect(cw.popover).toContainText("—");
});

test("B8: no account from the server keeps the last figure; an older server's count reads 'about'", async ({
  qa,
  cw,
}) => {
  await qa.openProject(PROJECT);
  qa.server.script(sayAt("Yes.", { input: MOCKUP_INPUT, credits: 1 }));
  await qa.send("one");
  await expect(cw.ring).toContainText("38%");
  await qa.idle();
  // Refused at the door: no round ran, nothing measured.
  qa.server.script(
    httpAnswer(402, { error: "credit_limit_reached", scope: "user", used: 500, limit: 500 }),
  );
  await qa.send("two");
  await qa.idle();
  await expect(cw.ring).toContainText("38%");
  // An older server: input in usage, no context block.
  qa.server.script(
    stream("older server", { result: withWindow(textResult("Old."), { legacyInput: 136_000 }) }),
  );
  await qa.send("three");
  await qa.idle();
  await cw.openPopover("click");
  await expect(cw.popover).toContainText(/about/i);
});

test("B9: the ring moves between the steps of one turn", async ({ qa, cw }) => {
  await qa.openProject(PROJECT);
  const answer = withWindow(textResult("Both looked at."), { input: 120_000, credits: 0.3 });
  qa.server.script(
    stepAt([{ name: "get_timeline", arguments: {} }], 100_000),
    stream("held answer", { hold: true }, { result: answer }),
  );
  await qa.send("look twice");
  await expect(cw.ring).toContainText(`${pctOf(100_000)}%`);
  await expect.poll(() => qa.server.modelRounds()[1]?.holding ?? false).toBe(true);
  await expect(cw.ring).toContainText(`${pctOf(100_000)}%`);
  qa.server.release();
  await expect(cw.ring).toContainText(`${pctOf(120_000)}%`);
});

test("B10: a reopened project shows the chat's saved figure, not 0%", async ({ qa, cw }) => {
  const id = await qa.openProject(PROJECT);
  qa.server.script(sayAt("Saved.", { input: MOCKUP_INPUT, credits: 1 }));
  await qa.send("one");
  await expect(cw.ring).toContainText("38%");
  await qa.idle();
  // The chat file is written after the turn, through a queue the reload does not wait for.
  await expect
    .poll(async () => {
      const saved = (await qa.savedTranscript(id)) as { session?: { context_tokens?: number } };
      return saved?.session?.context_tokens ?? 0;
    })
    .toBeGreaterThan(0);
  await qa.reopen(PROJECT);
  await expect(cw.ring).toContainText("38%");
});

test("B11: 'Start a new chat' in the details empties the ring and keeps the old chat whole", async ({
  qa,
  cw,
}) => {
  const id = await qa.openProject(PROJECT);
  qa.server.script(sayAt("Old chat.", { input: MOCKUP_INPUT, credits: 2 }));
  await qa.send("one");
  await qa.idle();
  const old = (await qa.savedTranscript(id)) as { id?: string } | null;
  await cw.openPopover("click");
  await cw.newChatInPopover.click();
  await expect(cw.ring).toContainText("0%");
  await cw.openPopover("click");
  await expect(cw.popover).toContainText(/Credits used by this chat\s*0(?![\d.])/);
  const chats = path.join(qa.shell.projectDir(id), "internals", "chat", "sessions");
  await expect
    .poll(async () => (await fsp.readdir(chats).catch(() => [])).filter((f) => f.endsWith(".json")))
    .toContain(`${old?.id}.json`);
});

test("B12: while the assistant works, 'Compact now' and 'Start a new chat' are off and say why", async ({
  qa,
  cw,
}) => {
  await qa.openProject(PROJECT);
  qa.server.script(sayAt("Before.", { input: MOCKUP_INPUT, credits: 1 }));
  await qa.send("one");
  await qa.idle();
  qa.server.script(stream("hangs", { delta: "Working " }, { hang: true }));
  await qa.send("two");
  await expect.poll(() => qa.server.modelRounds()[1]?.holding ?? false).toBe(true);
  await cw.openPopover("click");
  await expect(cw.compactNowButton).toBeDisabled();
  await expect(cw.newChatInPopover).toBeDisabled();
  expect(await cw.compactNowButton.getAttribute("title")).toBeTruthy();
  await qa.page.keyboard.press("Escape");
  await qa.stopButton.click();
  await qa.idle();
});

test("B13: the window comes from the server's account of the model that ran, not from a table in the app", async ({
  qa,
  cw,
}) => {
  await qa.openProject(PROJECT);
  // A retired model the server serves with its own, smaller window (128,000): 64,000 is 50% of it, 23% of 272K.
  qa.server.script(
    sayAt("Served.", {
      input: 64_000,
      credits: 1,
      model: "gpt-5.3-chat",
      window: 128_000,
      reserve: 16_384,
    }),
  );
  await qa.send("one");
  await expect(cw.ring).toContainText("50%");
  await cw.openPopover("click");
  await expect(cw.popover).toContainText("64K / 128K · 50%");
});
