// Compaction (art-daddy/backlog#229; mockups-final.html frames 6 and 7): by hand from the ring's details, by itself
// at 80% of the whole window (also between two steps of one turn), Undo until the next message, and every way it
// can end. Judged on the screen, on what the app SENT (the compaction request: trigger, focus, the person's typed
// words; the next model round: the summary first, the old turns gone), and on the saved chat (every old turn kept).
import { record } from "../../lib/timing";
import { callTools } from "../agent-and-models/lib/reply";
import type { AgentRig } from "../agent-and-models/lib/qa";
import {
  compacted,
  compactedFor,
  compactionFailed,
  compactOutOfCredits,
  EARLIER_SUMMARY,
  mockupSummary,
  nothingToCompact,
  personMessages,
  planLikeServer,
  textTokens,
} from "./fixtures/replies/compaction";
import { sayAt, stepAt } from "./fixtures/replies/context";
import { bulkText, expect, test, type ContextRig } from "./lib/rig";

const PROJECT = "sweep_qa_ctxw_compact";
const HEAD = "[This chat was compacted:";
const FIRST =
  "make a 45 sec vertical promo from the interview for reels, keep the bit about the smoky notes";
const SECOND = "use the warm b-roll between her lines, nothing from the parking lot";

/** One turn that ran a tool and answered, leaving the window at `input` tokens. Returns the answer's words. */
async function turnWithTool(
  qa: AgentRig,
  typed: string,
  input: number,
  answer: string,
): Promise<void> {
  qa.server.script(
    stepAt([{ name: "get_timeline", arguments: {} }], Math.max(1_000, input - 2_000)),
    sayAt(answer, { input, credits: 0.5 }),
  );
  await qa.send(typed);
  await expect(qa.reply(answer)).toBeVisible();
  await qa.idle();
}

/** The compaction parts of the saved chat (the transcript keeps them as parts of the turn they were made in). */
async function savedCompactions(qa: AgentRig): Promise<Array<Record<string, unknown>>> {
  const t = await qa.savedTranscript();
  return (t?.requests ?? []).flatMap((r) =>
    (r.response ?? []).filter((p) => p.kind === "compaction"),
  );
}

function typedWords(body: Record<string, unknown>): string[] {
  const requests = (body.requests ?? []) as Array<{
    message?: { typed?: unknown; from_app?: unknown };
  }>;
  return requests
    .map((r) => r.message)
    .filter((m) => m && m.from_app !== true && typeof m.typed === "string")
    .map((m) => String(m!.typed));
}

async function twoTurns(qa: AgentRig, last = 61_000): Promise<void> {
  await turnWithTool(qa, FIRST, 40_000, "First cut is on v1.");
  await turnWithTool(qa, SECOND, last, "The b-roll is on v2.");
}

test("C1: Compact now asks first; Cancel sends nothing", async ({ qa, cw }) => {
  await qa.openProject(PROJECT);
  await twoTurns(qa);
  await cw.openPopover("click");
  await cw.compactNowButton.click();
  const d = cw.compactDialog;
  await expect(d).toBeVisible();
  await expect(d.getByRole("heading", { name: "Compact the conversation" })).toBeVisible();
  await expect(d).toContainText(
    "Older steps become a summary for the editor. Your chat and project stay as they are.",
  );
  await expect(d).toContainText("Anything it must keep? (optional)");
  await expect(d.getByRole("textbox")).toHaveAttribute("placeholder", /brand colours/);
  await expect(d).toContainText("You can undo it until your next message.");
  await d.getByRole("button", { name: "Cancel" }).click();
  await expect(d).toBeHidden();
  expect(cw.desk.requests).toHaveLength(0);
  expect(await savedCompactions(qa)).toHaveLength(0);
});

test("C2: Compact by hand sends the focus, shows it running, folds into one line, and every typed message still reaches the model word for word", async ({
  qa,
  cw,
}) => {
  await qa.openProject(PROJECT);
  await twoTurns(qa);
  await cw.watchPane(/Compacting the conversation/, /Conversation compacted/);
  const before = await cw.ringPercent();
  // The answer the real server would give to what the app sends: the person's words from `typed`, quoted.
  cw.desk.next({ kind: "hold", then: (body) => ({ kind: "ok", answer: compactedFor(body) }) });
  const pressed = await cw.compactByHand("the brand colours and the caption style");
  await expect(cw.compactingStatus).toBeVisible();
  const running = await cw.textSeenAt(/Compacting the conversation/);
  record(cw.wait("compacting status shows after Compact"), running - pressed);

  await expect.poll(() => cw.desk.requests.length).toBe(1);
  const sent = cw.desk.requests[0].body;
  expect(sent.trigger).toBe("manual");
  expect(sent.focus).toBe("the brand colours and the caption style");
  // Whatever the app sends of the chat, each `typed` is exactly what the person typed (no state block, no extras).
  for (const t of typedWords(sent)) expect([FIRST, SECOND]).toContain(t);

  cw.desk.release();
  await expect(cw.compactedLine).toBeVisible();
  const folded = await cw.textSeenAt(/Conversation compacted/);
  record(
    cw.wait("compaction answer to the folded line"),
    folded - cw.noted(cw.desk.requests[0].answeredAt),
  );
  // The server's numbers (231K -> 47K), or the app's own estimate said as "about".
  await expect(cw.compactedLine).toContainText(/231K\s*→\s*47K|about/);
  await expect(cw.compactedLine).toContainText("2 credits");
  await expect(cw.compactingStatus).toHaveCount(0);
  await expect.poll(() => cw.ringPercent()).toBeLessThan(before);
  expect(await savedCompactions(qa)).toHaveLength(1);

  // Under the 15K-token line: both messages reach the model word for word in the next round.
  qa.server.script(sayAt("Captions next.", { input: 49_000, credits: 0.5 }));
  await qa.send("Now add the captions, big and centred");
  await expect(qa.reply("Captions next.")).toBeVisible();
  const next = cw.roundText();
  expect(next).toContain(HEAD);
  for (const m of [FIRST, SECOND, "Now add the captions, big and centred"])
    expect(next).toContain(JSON.stringify(m).slice(1, -1));
});

test("C2b: past about 15K tokens of typed messages, the oldest are summarized and the newest stay word for word", async ({
  qa,
  cw,
}) => {
  test.setTimeout(180_000);
  await qa.openProject(PROJECT);
  // Four messages of about 6,000 tokens each (the server's count: UTF-8 bytes / 4), then a short one: together
  // past the 15K line, so the server quotes only the newest that fit and summarizes the oldest.
  const long = (n: number) =>
    `TYPED-M${n}-NEEDLE ` +
    `shot list line ${n} keep the warm tones and the slow pace. `.repeat(420);
  const messages = [long(1), long(2), long(3), long(4)];
  expect(textTokens(messages[0])).toBeGreaterThan(5_500);
  for (const [i, m] of messages.entries())
    await turnWithTool(qa, m, 40_000 + i * 8_000, `Noted part ${i + 1}.`);
  const plan = planLikeServer([...messages, "and the logo at the end"]);
  expect(plan.keptFrom).toBeGreaterThan(0); // the fixture really is over the line
  cw.desk.next((body) => ({ kind: "ok", answer: compactedFor(body) }));
  await cw.compactByHand();
  await expect(cw.compactedLine).toBeVisible();
  const quoted = planLikeServer(personMessages(cw.desk.requests[0].body.requests));
  qa.server.script(sayAt("Logo next.", { input: 30_000, credits: 0.5 }));
  await qa.send("and the logo at the end");
  await expect(qa.reply("Logo next.")).toBeVisible();
  const next = cw.roundText();
  // The newest message, always word for word.
  expect(next).toContain("and the logo at the end");
  // The newest messages that fit the line: word for word.
  for (const m of quoted.verbatim) expect(next).toContain(JSON.stringify(m).slice(1, -1));
  // The oldest past the line: summarized, not quoted (their own words are gone from what is sent).
  expect(quoted.earlier.length).toBeGreaterThan(0);
  for (const m of quoted.earlier) expect(next).not.toContain(m.slice(0, 40));
  expect(next).toContain(EARLIER_SUMMARY);
  // On screen and on disk the chat still holds every message whole.
  const saved = JSON.stringify(await qa.savedTranscript());
  for (const n of [1, 2, 3, 4]) expect(saved).toContain(`TYPED-M${n}-NEEDLE`);
});

test("C3: the summary opens with the person's requests word for word, dim like thinking text", async ({
  qa,
  cw,
}) => {
  await qa.openProject(PROJECT);
  await twoTurns(qa);
  cw.desk.next({ kind: "ok", answer: compacted([FIRST, SECOND]) });
  await cw.compactByHand();
  await expect(cw.compactedLine).toBeVisible();
  await cw.compactedLine.click();
  for (const h of [
    "Goal",
    "Your requests, word for word",
    "Done so far",
    "Decisions",
    "Still to do",
    "Tried and failed",
  ])
    await expect(qa.pane.getByText(h, { exact: true })).toBeVisible();
  const items = qa.pane.getByRole("listitem").filter({ hasText: /smoky notes|parking lot/ });
  await expect(items).toHaveCount(2);
  expect((await items.nth(0).innerText()).replace(/^[“"]|[”"]$/g, "")).toBe(FIRST);
  expect((await items.nth(1).innerText()).replace(/^[“"]|[”"]$/g, "")).toBe(SECOND);
  await expect(qa.pane.getByText("clip_81c2f07a")).toBeVisible();
  // Dim: the thinking text's grey and size (neutral-500, 12px in the mockup).
  const look = await qa.pane.getByText("Goal", { exact: true }).evaluate((el) => {
    const s = getComputedStyle(el.parentElement as Element);
    return { colour: s.color, size: s.fontSize };
  });
  expect(look.size).toBe("12px");
  expect(["rgb(115, 115, 115)", "rgb(163, 163, 163)"]).toContain(look.colour);
  await expect(qa.pane.getByText("until your next message")).toBeVisible();
  // Folds again.
  await cw.compactedLine.click();
  await expect(qa.pane.getByText("Your requests, word for word")).toBeHidden();
});

test("C4: after a compaction the next round starts with the summary as conversation; the saved chat keeps every turn", async ({
  qa,
  cw,
}) => {
  const id = await qa.openProject(PROJECT);
  await twoTurns(qa);
  const answer = compacted([FIRST, SECOND]);
  cw.desk.next({ kind: "ok", answer });
  await cw.compactByHand();
  await expect(cw.compactedLine).toBeVisible();
  qa.server.script(sayAt("Captions are on t1.", { input: 49_000, credits: 0.5 }));
  await qa.send("Now add the captions, big and centred");
  await expect(qa.reply("Captions are on t1.")).toBeVisible();
  const body = cw.lastRound();
  const history = JSON.stringify((body.transcript as Record<string, unknown> | undefined) ?? body);
  expect(history).toContain(HEAD);
  expect(history).toContain(answer.summary.goal);
  // The turns before the last one no longer ride along: their answers are gone from what is sent...
  expect(history).not.toContain("First cut is on v1.");
  // ...the last turn before the summary is sent in full, its message and its reply word for word (decision 6)...
  expect(history).toContain("The b-roll is on v2.");
  expect(history.indexOf(HEAD)).toBeLessThan(history.indexOf("The b-roll is on v2."));
  // ...the person's words reach the model only inside the summary, quoted exactly...
  expect(history).toContain(JSON.stringify(FIRST).slice(1, -1));
  // ...the newest message word for word...
  expect(JSON.stringify(body)).toContain("Now add the captions, big and centred");
  // ...and never as instructions: no project setting (the style/workflow bodies reach the system prompt) carries it.
  expect(JSON.stringify(body.project ?? {})).not.toContain(HEAD);
  // On screen and on disk: everything.
  await expect(qa.reply("First cut is on v1.")).toHaveCount(1);
  const saved = JSON.stringify(await qa.savedTranscript(id));
  expect(saved).toContain("First cut is on v1.");
  expect(saved).toContain("The b-roll is on v2.");
});

test("C5: Undo before the next message takes the compaction back; what it cost stays spent", async ({
  qa,
  cw,
}) => {
  await qa.openProject(PROJECT);
  await twoTurns(qa, 61_000);
  const before = await cw.ringPercent();
  cw.desk.next({
    kind: "ok",
    answer: compacted([FIRST, SECOND], { before: 61_000, after: 20_000, credits: 2 }),
  });
  await cw.compactByHand();
  await expect(cw.compactedLine).toBeVisible();
  await cw.compactedLine.click();
  await cw.undoCompaction.click();
  await expect(cw.compactedLine).toHaveCount(0);
  await expect.poll(() => cw.ringPercent()).toBe(before);
  await cw.openPopover("click");
  await expect(cw.popover).toContainText(/Credits used by this chat\s*4(\.0+)?(?![\d.])/); // 2 turns x (0.5 + 0.5) + 2
  await qa.page.keyboard.press("Escape");
  qa.server.script(sayAt("Whole again.", { input: 62_000, credits: 0.5 }));
  await qa.send("carry on");
  await expect(qa.reply("Whole again.")).toBeVisible();
  const history = cw.roundText();
  expect(history).not.toContain(HEAD);
  expect(history).toContain("First cut is on v1.");
});

test("C6: Undo is not offered once the next message is sent", async ({ qa, cw }) => {
  await qa.openProject(PROJECT);
  await twoTurns(qa);
  cw.desk.next({ kind: "ok", answer: compacted([FIRST, SECOND]) });
  await cw.compactByHand();
  await expect(cw.compactedLine).toBeVisible();
  qa.server.script(sayAt("Next.", { input: 49_000, credits: 0.5 }));
  await qa.send("next");
  await qa.idle();
  await cw.compactedLine.click();
  await expect(cw.undoCompaction).toHaveCount(0);
});

/** About 205K tokens of chat (75%), four turns of real bulk on a server that rebuilds the history: the app's own
 *  measure follows the chat's real size, so the 80% line is crossed by the chat itself, not by a number a reply claims
 *  (the app scales its measure by the server's count only within 0.25x to 4x: agent/compaction.ts estimateTokens). */
async function bulkChat(cw: ContextRig, prefix = "B"): Promise<void> {
  for (const n of [1, 2, 3, 4])
    await cw.bulkTurn(bulkText(200, `${prefix}${n}-NEEDLE`), `Noted ${n}.`);
}

test("C7: the app compacts by itself once the next round would pass 80%, and not before", async ({
  qa,
  cw,
}) => {
  test.setTimeout(180_000);
  await qa.openProject(PROJECT);
  await bulkChat(cw);
  // About 75%: under the line, nothing is compacted.
  qa.server.script(sayAt("Still whole.", { input: 206_000, credits: 0.5 }));
  await qa.send("short one");
  await expect(qa.reply("Still whole.")).toBeVisible();
  await qa.idle();
  expect(cw.desk.requests).toHaveLength(0);
  // A 100 KB message takes the next round to about 85%: one compaction, before the round.
  cw.desk.next((body) => ({ kind: "ok", answer: compactedFor(body) }));
  qa.server.script(sayAt("After the summary.", { input: 80_000, credits: 0.5 }));
  await qa.send(bulkText(100, "OVER-THE-LINE"));
  await expect(qa.reply("After the summary.")).toBeVisible({ timeout: 30_000 });
  expect(cw.desk.triggers()).toEqual(["auto"]);
  const round = qa.server.modelRounds().at(-1)!;
  expect(cw.desk.requests[0].answeredAt!).toBeLessThan(round.at);
  expect(JSON.stringify(round.body)).toContain(HEAD);
  await expect(cw.compactedLine).toBeVisible();
});

test("C8: between two steps of one turn, the app compacts and the turn goes on", async ({
  qa,
  cw,
}) => {
  test.setTimeout(180_000);
  await qa.openProject(PROJECT);
  await bulkChat(cw);
  // The turn's first round fits (about 75%); its read of a long document (about 25,000 tokens) takes the next step past
  // 80%: the compaction comes between the two steps.
  const doc = await cw.putDocument("no-headings.docx");
  cw.desk.next((body) => ({ kind: "ok", answer: compactedFor(body) }));
  qa.server.script(
    callTools([{ name: "read_file", arguments: { path: doc } }], "Reading the notes."),
    sayAt("Finished after the summary.", { input: 90_000, credits: 0.5 }),
  );
  await qa.send("read the notes and carry on");
  await expect(qa.reply("Finished after the summary.")).toBeVisible({ timeout: 30_000 });
  const rounds = qa.server.modelRounds();
  const step1 = rounds[rounds.length - 2];
  const step2 = rounds[rounds.length - 1];
  expect(cw.desk.triggers()).toEqual(["auto"]);
  expect(cw.desk.requests[0].at).toBeGreaterThan(step1.endedAt!);
  expect(cw.desk.requests[0].answeredAt!).toBeLessThan(step2.at);
  expect(JSON.stringify(step2.body)).toContain(HEAD);
  // The read's result still reaches the model in the step after the summary.
  expect(JSON.stringify(step2.body)).toContain("NEEDLE-NOHEAD-P001");
  record(cw.wait("auto compaction between steps to the next round"), step2.at - step1.endedAt!);
});

test("C9: a summary that leaves the chat over the line is not asked for again at the next step", async ({
  qa,
  cw,
}) => {
  test.setTimeout(180_000);
  await qa.openProject(PROJECT);
  await bulkChat(cw);
  // The summary itself is long (about 200K tokens): after it the chat is still past 80% (about 83%), yet it fits.
  const long = { ...mockupSummary(["see the summary"]), goal: bulkText(800, "LONG-SUMMARY") };
  // Only ONE answer is scripted: a second compaction in this turn fails the test as unscripted.
  cw.desk.next((body) => ({
    kind: "ok",
    answer: compacted(personMessages(body.requests), { summary: long, after: 226_000 }),
  }));
  qa.server.script(
    stepAt([{ name: "get_timeline", arguments: {} }], 226_000),
    sayAt("Done in two steps.", { input: 227_000, credits: 0.5 }),
  );
  await qa.send(bulkText(100, "PAST-THE-LINE"));
  await expect(qa.reply("Done in two steps.").or(cw.tooLongCard)).toBeVisible({ timeout: 60_000 });
  expect(cw.desk.requests).toHaveLength(1);
});

test("C11: a summary that fails leaves the chat as it was, and can be tried again", async ({
  qa,
  cw,
}) => {
  await qa.openProject(PROJECT);
  await twoTurns(qa);
  cw.desk.next({ kind: "http", error: compactionFailed() });
  await cw.compactByHand();
  await expect(qa.pane.getByText(/could not be written|couldn.t compact|try again/i)).toBeVisible();
  await expect(cw.compactedLine).toHaveCount(0);
  expect(await savedCompactions(qa)).toHaveLength(0);
  cw.desk.next({ kind: "ok", answer: compacted([FIRST, SECOND]) });
  await cw.compactByHand();
  await expect(cw.compactedLine).toBeVisible();
});

test("C11b: an automatic compaction that fails does not stop a round that still fits", async ({
  qa,
  cw,
}) => {
  test.setTimeout(180_000);
  await qa.openProject(PROJECT);
  await bulkChat(cw);
  cw.desk.next({ kind: "http", error: compactionFailed() });
  qa.server.script(sayAt("Answered uncompacted.", { input: 235_000, credits: 0.5 }));
  await qa.send(bulkText(100, "GO-ON"));
  await expect(qa.reply("Answered uncompacted.")).toBeVisible({ timeout: 30_000 });
  // A compaction was really asked for (without it this test would pass on an app that never compacts)...
  expect(cw.desk.triggers()).toEqual(["auto"]);
  // ...it failed, and the round still went, whole.
  expect(cw.roundText()).not.toContain(HEAD);
  expect(cw.roundText()).toContain("B1-NEEDLE");
  expect(await savedCompactions(qa)).toHaveLength(0);
});

test("C12: out of credits, or nothing to compact yet: words, and nothing changes", async ({
  qa,
  cw,
}) => {
  await qa.openProject(PROJECT);
  await twoTurns(qa);
  cw.desk.next({ kind: "http", error: compactOutOfCredits() });
  await cw.compactByHand();
  await expect(qa.pane.getByText("Out of credits.", { exact: false })).toBeVisible();
  await expect(cw.compactedLine).toHaveCount(0);
  cw.desk.next({ kind: "http", error: nothingToCompact() });
  await cw.compactByHand();
  await expect(qa.pane.getByText(/nothing to compact|no tool round/i)).toBeVisible();
  expect(await savedCompactions(qa)).toHaveLength(0);
});

test("C13: Stop while it compacts drops the request and leaves the chat as it was", async ({
  qa,
  cw,
}) => {
  test.setTimeout(180_000);
  await qa.openProject(PROJECT);
  await bulkChat(cw);
  cw.desk.next({ kind: "hold", then: (body) => ({ kind: "ok", answer: compactedFor(body) }) });
  const rounds = qa.server.modelRounds().length;
  await qa.send(bulkText(100, "GO-ON"));
  await expect(cw.compactingStatus).toBeVisible({ timeout: 30_000 });
  await qa.stopButton.click();
  await qa.idle();
  await expect.poll(() => cw.desk.requests[0]?.left ?? false).toBe(true);
  await expect(cw.compactedLine).toHaveCount(0);
  expect(await savedCompactions(qa)).toHaveLength(0);
  // Stop sent nothing to the model either: the round the compaction stood before never went.
  expect(qa.server.modelRounds().length).toBe(rounds);
  // The stopped words never reached the model, so it is never given them (art-daddy/backlog#1114): the next message goes
  // with the chat as it was before them, under the line, and nothing is compacted for it.
  qa.server.script(sayAt("Now it went.", { input: 206_000, credits: 0.5 }));
  await qa.send("again");
  await expect(qa.reply("Now it went.")).toBeVisible({ timeout: 30_000 });
  await qa.idle();
  expect(cw.roundText()).not.toContain("GO-ON");
  expect(cw.desk.requests).toHaveLength(1);
  // Stop left the automatic compaction working: the next message past the line compacts once.
  cw.desk.next((body) => ({ kind: "ok", answer: compactedFor(body) }));
  qa.server.script(sayAt("Summarised first.", { input: 80_000, credits: 0.5 }));
  await qa.send(bulkText(100, "OVER-THE-LINE"));
  await expect(qa.reply("Summarised first.")).toBeVisible({ timeout: 30_000 });
  expect(cw.desk.triggers()).toEqual(["auto", "auto"]);
  expect(JSON.stringify(cw.desk.requests[1].body)).not.toContain("GO-ON");
  expect(cw.roundText()).toContain(HEAD);
});

test("C14: closing the app mid-compaction and opening the project again leaves the chat as it was", async ({
  qa,
  cw,
}) => {
  const id = await qa.openProject(PROJECT);
  await twoTurns(qa);
  const before = await cw.ringPercent();
  cw.desk.next({ kind: "hold", then: { kind: "ok", answer: compacted([FIRST, SECOND]) } });
  await cw.compactByHand();
  await expect(cw.compactingStatus).toBeVisible();
  const t0 = Date.now();
  await qa.reopen(PROJECT);
  record(cw.wait("reopen after closing mid-compaction"), Date.now() - t0);
  expect(qa.projectId()).toBe(id);
  await expect(cw.compactedLine).toHaveCount(0);
  expect(await savedCompactions(qa)).toHaveLength(0);
  await expect.poll(() => cw.ringPercent()).toBe(before);
  cw.desk.next({ kind: "ok", answer: compacted([FIRST, SECOND]) });
  await cw.compactByHand();
  await expect(cw.compactedLine).toBeVisible();
});

test("C15: after two compactions the person's first message still reaches the model word for word", async ({
  qa,
  cw,
}) => {
  await qa.openProject(PROJECT);
  await twoTurns(qa);
  cw.desk.next({ kind: "ok", answer: compacted([FIRST, SECOND]) });
  await cw.compactByHand();
  await expect(cw.compactedLine).toBeVisible();
  await turnWithTool(qa, "third: music calm, no vocals", 90_000, "Music on a2.");
  cw.desk.next((body) => ({
    kind: "ok",
    answer: compacted(
      typedWords(body).length ? typedWords(body) : ["third: music calm, no vocals"],
    ),
  }));
  await cw.compactByHand();
  await expect(cw.compactedLine).toHaveCount(2);
  qa.server.script(sayAt("Fourth done.", { input: 40_000, credits: 0.5 }));
  await qa.send("fourth");
  await expect(qa.reply("Fourth done.")).toBeVisible();
  expect(cw.roundText()).toContain(JSON.stringify(FIRST).slice(1, -1));
});

test("C17: a reopened project shows the folded line, and Undo until the next message", async ({
  qa,
  cw,
}) => {
  await qa.openProject(PROJECT);
  await twoTurns(qa);
  cw.desk.next({ kind: "ok", answer: compacted([FIRST, SECOND]) });
  await cw.compactByHand();
  await expect(cw.compactedLine).toBeVisible();
  await qa.reopen(PROJECT);
  await expect(cw.compactedLine).toBeVisible();
  await cw.compactedLine.click();
  await expect(cw.undoCompaction).toBeVisible();
});

test("C18: no words of the focus or the summary go to telemetry", async ({ qa, cw }) => {
  await qa.openProject(PROJECT);
  await twoTurns(qa);
  cw.desk.next({ kind: "ok", answer: compacted([FIRST, SECOND]) });
  await cw.compactByHand("KEEP-THE-SECRET-FOCUS-WORDS");
  await expect(cw.compactedLine).toBeVisible();
  const sent = qa.server.requests("/telemetry/").concat(qa.server.requests("/e"));
  const all = JSON.stringify(sent.map((s) => s.body));
  expect(all).not.toContain("KEEP-THE-SECRET-FOCUS-WORDS");
  expect(all).not.toContain("winter blend");
  expect(all).not.toContain("smoky notes");
  expect(all).not.toContain("context_breakdown");
});

// C10 (clearing alone), C16 (rewind across a compaction): written once the read_file results and the per-message
// rewind can be driven on the integration branch; see README.md.
