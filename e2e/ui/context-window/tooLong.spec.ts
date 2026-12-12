// "Too long for this chat" (art-daddy/backlog#229; mockups-final.html frame 8; the flow of art-daddy/artdaddy#184): a
// message that cannot fit is never sent to the vendor. A refusal the server made before any model call (free) is met by
// one automatic compaction, with no question, and one more send; only when that cannot help does the person get the
// card, with "Compact and retry" while a summary can still be made, and "Start a new chat". A refusal after a model call
// ran (charged) is never sent again by itself: the text it showed stays and the card says what it cost. The card never
// shows the server's count, only the app's own ("about N"). Judged on the card's words, on what the app sent (model
// rounds, compactions and their triggers), on the saved chat and on the credits.
import { record } from "../../lib/timing";
import type { AgentRig } from "../agent-and-models/lib/qa";
import { stream, textResult, type Reply, type RoundResult } from "../agent-and-models/lib/reply";
import {
  compacted,
  compactionFailed,
  compactTooLong,
  nothingToCompact,
} from "./fixtures/replies/compaction";
import {
  AT,
  sayAt,
  stepAt,
  stoppedPartWayReply,
  tooLongRound,
  withWindow,
  wordsWorth,
} from "./fixtures/replies/context";
import { expect, test, type ContextRig } from "./lib/rig";

const PROJECT = "sweep_qa_ctxw_toolong";
const ASK = "Read the whole interview and pick the strongest opening line";
const ANSWER = "The strongest opening is the smoky-notes line.";
/** The card's words for a refusal the app did not measure itself: no figure, the server's least of all. */
const NOT_SENT = "Your message and the chat are too long for GPT-6 Luna. It wasn't sent.";
/** Any token figure as the ring writes one, or the word. */
const TOKEN_FIGURE = /\d+(\.\d+)?[KM]\b|tokens/;
/** What the stream showed of a reply that then stopped part-way (it was read and paid for). */
const SHOWN = [
  "Here is the plan for the teaser. ",
  "First the hook: her line about the launch, then",
];
const VENDOR_WORDS =
  /azure error|context_length_exceeded|maximum context length|grown too long for the AI model/i;

async function fullChat(qa: AgentRig, input: number): Promise<void> {
  qa.server.script(
    stepAt([{ name: "get_timeline", arguments: {} }], input - 1_000),
    sayAt("The captions are on t1.", { input, credits: 1 }),
  );
  await qa.send("add the captions");
  await expect(qa.reply("The captions are on t1.")).toBeVisible();
  await qa.idle();
}

/** The model rounds that carried the person's message `text`. */
function roundsWith(qa: AgentRig, text: string) {
  return qa.server.modelRounds().filter((r) => JSON.stringify(r.body).includes(text));
}

/** The credits the ring's popover says this chat used, as a number (NaN when it says it does not know). */
async function chatCredits(cw: ContextRig): Promise<number> {
  await cw.openPopover("click");
  const text = await cw.popover.innerText();
  await cw.page.keyboard.press("Escape");
  const m = /Credits used by this chat\s*([\d.,]+)/.exec(text);
  return m ? Number(m[1].replace(/,/g, "")) : NaN;
}

/** A chat the server refuses for free at the next message, the automatic compaction answered with `auto`: the card,
 *  when that compaction cannot help. */
async function refusedToCard(
  qa: AgentRig,
  cw: ContextRig,
  auto: Parameters<ContextRig["desk"]["next"]>[0],
): Promise<void> {
  await qa.openProject(PROJECT);
  await fullChat(qa, 200_000);
  qa.server.script(tooLongRound(291_000));
  cw.desk.next(auto);
  await qa.send(ASK);
  await expect(cw.tooLongCard).toBeVisible();
  await qa.idle();
}

/** Time for a round the app might still send to reach the server. */
const settle = (qa: AgentRig) => qa.page.waitForTimeout(1_500);

test("D1: the server's free refusal is met by one automatic compaction, with no question, and one more send: the answer, no card", async ({
  qa,
  cw,
}) => {
  await qa.openProject(PROJECT);
  await fullChat(qa, 200_000);
  await expect(cw.modeButton).toContainText("Ask");
  qa.server.script(tooLongRound(291_000), sayAt(ANSWER, { input: 60_000, credits: 1 }));
  cw.desk.next({ kind: "ok", answer: compacted(["add the captions", ASK]) });
  await cw.watchPane(/The strongest opening/);
  const sent = Date.now();
  await qa.send(ASK);
  await expect(qa.reply(ANSWER)).toBeVisible();
  record(
    cw.wait("free refusal, compaction and one more send to the first words"),
    (await cw.textSeenAt(/The strongest opening/)) - sent,
  );
  await qa.idle();
  await settle(qa);
  expect(cw.desk.triggers()).toEqual(["auto"]);
  const rounds = roundsWith(qa, ASK);
  expect(rounds, "the refused round and the one more send").toHaveLength(2);
  expect(JSON.stringify(rounds[1].body)).toContain("[This chat was compacted:");
  await expect(cw.tooLongCard).toHaveCount(0);
  await expect(cw.compactedLine).toBeVisible();
  // No question at any moment, in Ask mode: no dialog and no approval.
  await expect(cw.compactDialog).toHaveCount(0);
  await expect(qa.pane.getByRole("button", { name: /^Allow/ })).toHaveCount(0);
  await expect(qa.pane).not.toContainText(VENDOR_WORDS);
});

test("D1b: refused again after its compaction: the card, without a figure, only a new chat, and no third request", async ({
  qa,
  cw,
}) => {
  await qa.openProject(PROJECT);
  await fullChat(qa, 200_000);
  qa.server.script(tooLongRound(291_000), tooLongRound(288_000));
  cw.desk.next({ kind: "ok", answer: compacted(["add the captions", ASK]) });
  await cw.watchPane(/Too long for this chat/);
  await qa.send(ASK);
  await expect(cw.tooLongCard).toBeVisible();
  record(
    cw.wait("too long card after the refusal"),
    (await cw.textSeenAt(/Too long for this chat/)) -
      cw.epoch(qa.server.modelRounds().at(-1)!.endedAt),
  );
  await qa.idle();
  await settle(qa);
  expect(roundsWith(qa, ASK)).toHaveLength(2);
  expect(cw.desk.triggers()).toEqual(["auto"]);
  await expect(cw.tooLongCard).toContainText(NOT_SENT);
  expect(
    (await cw.tooLongCard.innerText()).replace("Too long for this chat", ""),
    "no figure on the card",
  ).not.toMatch(TOKEN_FIGURE);
  // The summary in force is all there is before this message: no other summary can be made.
  await expect(cw.newChatOnCard).toBeVisible();
  await expect(cw.compactAndRetry).toHaveCount(0);
  await expect(qa.pane).not.toContainText(VENDOR_WORDS);
});

test("D2: a message that cannot fit even after a compaction is never sent; the card gives the app's own figure, 'about'", async ({
  qa,
  cw,
}) => {
  await qa.openProject(PROJECT);
  await fullChat(qa, AT.compact);
  const roundsBefore = qa.server.modelRounds().length;
  // The automatic compaction cannot bring it under: the summary itself does not fit (413).
  cw.desk.next({ kind: "http", error: compactTooLong() });
  await cw.watchPane(/Too long for this chat/);
  const sent = Date.now();
  await qa.send(`${ASK}\n${wordsWorth(60_000)}`);
  await expect(cw.tooLongCard).toBeVisible();
  record(
    cw.wait("too long card after Send (nothing sent)"),
    (await cw.textSeenAt(/Too long for this chat/)) - sent,
  );
  expect(qa.server.modelRounds().length).toBe(roundsBefore);
  await expect(cw.tooLongCard).toContainText(
    /Your message and the chat come to about \d+K tokens; GPT-6 Luna holds 272K\. It wasn't sent\./,
  );
  // Only "Start a new chat" is offered when even the summary does not fit.
  await expect(cw.newChatOnCard).toBeVisible();
  await expect(cw.compactAndRetry).toHaveCount(0);
});

test("D3: Compact and retry compacts first, then sends the same message once, on the smaller chat", async ({
  qa,
  cw,
}) => {
  // The automatic compaction after the refusal fails (502): the card, with Compact and retry on.
  await refusedToCard(qa, cw, { kind: "http", error: compactionFailed() });
  await expect(cw.tooLongCard).toContainText(NOT_SENT);
  await expect(cw.compactAndRetry).toBeVisible();
  await expect(cw.newChatOnCard).toBeVisible();
  expect(roundsWith(qa, ASK)).toHaveLength(1);
  cw.desk.next({ kind: "ok", answer: compacted(["add the captions", ASK]) });
  qa.server.script(sayAt(ANSWER, { input: 60_000, credits: 1 }));
  await cw.watchPane(/The strongest opening/);
  const pressed = Date.now();
  await cw.compactAndRetry.click();
  await expect(qa.reply(ANSWER)).toBeVisible();
  record(
    cw.wait("compact and retry to the first words"),
    (await cw.textSeenAt(/The strongest opening/)) - pressed,
  );
  await qa.idle();
  await settle(qa);
  expect(cw.desk.triggers()).toEqual(["auto", "retry"]);
  const rounds = roundsWith(qa, ASK);
  expect(rounds, "the refused round and the one retry").toHaveLength(2);
  expect(JSON.stringify(rounds[1].body)).toContain("[This chat was compacted:");
  await expect(cw.tooLongCard).toHaveCount(0);
});

test("D4: Compact and retry whose summary does not fit either (413): nothing is sent, only a new chat is left", async ({
  qa,
  cw,
}) => {
  await refusedToCard(qa, cw, { kind: "http", error: compactionFailed() });
  await expect(cw.compactAndRetry).toBeVisible();
  const rounds = roundsWith(qa, ASK).length;
  cw.desk.next({ kind: "http", error: compactTooLong() });
  await cw.compactAndRetry.click();
  await expect(qa.pane).toContainText(/too long to compact/i);
  await qa.idle();
  await settle(qa);
  expect(cw.desk.triggers()).toEqual(["auto", "retry"]);
  expect(roundsWith(qa, ASK).length, "rounds sent after the summary did not fit").toBe(rounds);
  await expect(cw.newChatOnCard).toBeVisible();
  await expect(cw.compactAndRetry).toHaveCount(0);
  await expect(qa.pane).not.toContainText(/service ran into a problem/i);
});

test("D4b: the automatic compaction's summary does not fit (413): the card offers only a new chat, and nothing more is sent", async ({
  qa,
  cw,
}) => {
  await refusedToCard(qa, cw, { kind: "http", error: compactTooLong() });
  await settle(qa);
  expect(roundsWith(qa, ASK)).toHaveLength(1);
  expect(cw.desk.triggers()).toEqual(["auto"]);
  await expect(cw.tooLongCard).toContainText(NOT_SENT);
  await expect(cw.newChatOnCard).toBeVisible();
  await expect(cw.compactAndRetry).toHaveCount(0);
});

test("D4c: Compact and retry with nothing to compact (409): nothing is sent, only a new chat is left", async ({
  qa,
  cw,
}) => {
  await refusedToCard(qa, cw, { kind: "http", error: compactionFailed() });
  const rounds = roundsWith(qa, ASK).length;
  cw.desk.next({ kind: "http", error: nothingToCompact() });
  await cw.compactAndRetry.click();
  await expect(cw.compactAndRetry).toHaveCount(0);
  await qa.idle();
  await settle(qa);
  expect(cw.desk.triggers()).toEqual(["auto", "retry"]);
  expect(roundsWith(qa, ASK).length, "rounds sent after nothing could be compacted").toBe(rounds);
  await expect(cw.newChatOnCard).toBeVisible();
});

test("D4d: Compact and retry whose summary fails (502): nothing is sent, and Compact and retry stays", async ({
  qa,
  cw,
}) => {
  await refusedToCard(qa, cw, { kind: "http", error: compactionFailed() });
  const rounds = roundsWith(qa, ASK).length;
  cw.desk.next({ kind: "http", error: compactionFailed() });
  await cw.compactAndRetry.click();
  await expect.poll(() => cw.desk.triggers()).toEqual(["auto", "retry"]);
  await qa.idle();
  await settle(qa);
  expect(roundsWith(qa, ASK).length, "rounds sent after the summary failed").toBe(rounds);
  await expect(cw.compactAndRetry).toBeVisible();
  await expect(cw.newChatOnCard).toBeVisible();
});

test("D5: Start a new chat from the card opens an empty chat and keeps the typed message", async ({
  qa,
  cw,
}) => {
  await refusedToCard(qa, cw, { kind: "http", error: compactTooLong() });
  await cw.newChatOnCard.click();
  await expect(qa.reply("The captions are on t1.")).toHaveCount(0);
  await expect(cw.ring).toContainText("0%");
  // The person's words are not lost with the old chat.
  await expect(qa.composer).toHaveValue(ASK);
});

test("D6: a free refusal costs nothing, its summary refused as too large included", async ({
  qa,
  cw,
}) => {
  await qa.openProject(PROJECT);
  await fullChat(qa, 200_000);
  const before = await chatCredits(cw);
  expect(before).toBeGreaterThan(0);
  qa.server.script(tooLongRound(291_000));
  cw.desk.next({ kind: "http", error: compactTooLong() });
  await qa.send(ASK);
  await expect(cw.tooLongCard).toBeVisible();
  await qa.idle();
  expect(await chatCredits(cw)).toBeCloseTo(before, 2);
});

test("D7: a refusal after a model call ran: its text stays, the card says it stopped part-way and what it cost, nothing is sent again", async ({
  qa,
  cw,
}) => {
  const id = await qa.openProject(PROJECT);
  await fullChat(qa, 200_000);
  const before = await chatCredits(cw);
  qa.server.script(stoppedPartWayReply(SHOWN, 2.35));
  await qa.send(ASK);
  await expect(cw.tooLongCard).toBeVisible();
  await qa.idle();
  await settle(qa);
  await expect(cw.tooLongCard).toContainText(
    "This chat has grown too long for GPT-6 Luna to finish its answer, so it stopped part-way. This answer used 2.35 credits.",
  );
  await expect(cw.tooLongCard).not.toContainText(/wasn't sent|nothing was charged/i);
  // The text it showed was read and paid for: it stays, on screen and in the saved chat.
  await expect(qa.pane).toContainText("Here is the plan for the teaser.");
  expect(await qa.savedTranscriptText(id)).toContain("Here is the plan for the teaser.");
  // Never sent again by itself, and no summary asked for.
  expect(roundsWith(qa, ASK)).toHaveLength(1);
  expect(cw.desk.requests).toHaveLength(0);
  expect(await chatCredits(cw)).toBeCloseTo(before + 2.35, 2);
});

test("D7b: a charged answer that stopped part-way, then Compact and retry, then Stop once the new answer starts: the paid text survives, saved and after a reopen", async ({
  qa,
  cw,
}) => {
  // Known broken on 8519bc9e (#184 review blocker; the fix is round ctxw-toolong-r2): asserted as it must be.
  const id = await qa.openProject(PROJECT);
  await fullChat(qa, 200_000);
  qa.server.script(stoppedPartWayReply(SHOWN, 2.35));
  await qa.send(ASK);
  await expect(cw.tooLongCard).toBeVisible();
  await qa.idle();
  cw.desk.next({ kind: "ok", answer: compacted(["add the captions", ASK]) });
  const held: Reply = stream(
    "the new answer, held after its first words",
    { delta: "NEW-ANSWER begins " },
    { delta: "with her line. " },
    { hold: true },
    {
      result: withWindow(textResult("NEW-ANSWER begins with her line. Then the b-roll."), {
        input: 60_000,
        credits: 1,
      }) as RoundResult,
    },
  );
  qa.server.script(held);
  await cw.compactAndRetry.click();
  await expect(qa.pane).toContainText("NEW-ANSWER begins", { timeout: 30_000 });
  await qa.stopButton.click();
  await qa.idle();
  qa.server.release();
  const PAID = "Here is the plan for the teaser.";
  await expect
    .soft(qa.pane, "the paid text, on screen after Stop")
    .toContainText(PAID, { timeout: 5_000 });
  const newOnScreen = (await qa.pane.innerText()).includes("NEW-ANSWER begins");
  // The chat's file is written once the turn has ended.
  await qa.page.waitForTimeout(1_000);
  const saved = await qa.savedTranscriptText(id);
  expect.soft(saved, "the paid text, saved").toContain(PAID);
  await cw.reopenInPlace(PROJECT);
  await expect(qa.reply("The captions are on t1.")).toBeVisible();
  await expect
    .soft(qa.pane, "the paid text, after the project is opened again")
    .toContainText(PAID, { timeout: 5_000 });
  test.info().annotations.push({
    type: "observation",
    description: `after Stop the stopped new answer's words were on screen: ${newOnScreen}; saved: ${saved.includes("NEW-ANSWER begins")}`,
  });
});
