// "Too long for this chat" (art-daddy/backlog#229; mockups-final.html frame 8): a message that cannot fit is not
// sent to the vendor; the person gets "Compact and retry" or "Start a new chat" instead of the vendor's raw error,
// and nothing is charged. Judged on the card's words, on what the app sent (no oversized round; one compaction with
// trigger "retry", then the same message once) and on the credits.
import { record } from "../../lib/timing";
import type { AgentRig } from "../agent-and-models/lib/qa";
import { compacted, compactTooLong } from "./fixtures/replies/compaction";
import { AT, sayAt, stepAt, tooLongRound, wordsWorth } from "./fixtures/replies/context";
import { expect, test } from "./lib/rig";

const PROJECT = "sweep_qa_ctxw_toolong";
const ASK = "Read the whole interview and pick the strongest opening line";

async function fullChat(qa: AgentRig, input: number): Promise<void> {
  qa.server.script(
    stepAt([{ name: "get_timeline", arguments: {} }], input - 1_000),
    sayAt("The captions are on t1.", { input, credits: 1 }),
  );
  await qa.send("add the captions");
  await expect(qa.reply("The captions are on t1.")).toBeVisible();
  await qa.idle();
}

test("D1: the server's typed refusal shows the card with both ways on, never the vendor's words", async ({
  qa,
  cw,
}) => {
  await qa.openProject(PROJECT);
  await fullChat(qa, 200_000);
  await cw.watchPane(/Too long for this chat/);
  qa.server.script(tooLongRound(291_000));
  await qa.send(ASK);
  await expect(cw.tooLongCard).toBeVisible();
  const round = qa.server.modelRounds().at(-1)!;
  record(
    cw.wait("too long card after the refusal"),
    (await cw.textSeenAt(/Too long for this chat/)) - cw.epoch(round.endedAt),
  );
  await expect(cw.tooLongCard).toContainText(
    "Your message and the chat come to 291K tokens; GPT-6 Luna holds 272K. It wasn't sent.",
  );
  await expect(cw.compactAndRetry).toBeVisible();
  await expect(cw.newChatOnCard).toBeVisible();
  await expect(qa.pane).not.toContainText(
    /azure error|context_length_exceeded|maximum context length/i,
  );
});

test("D2: a message that cannot fit even after a compaction is never sent", async ({ qa, cw }) => {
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
  // Only "Start a new chat" is offered when even the summary does not fit.
  await expect(cw.newChatOnCard).toBeVisible();
  await expect(cw.compactAndRetry).toHaveCount(0);
});

test("D3: Compact and retry compacts once, then sends the same message once", async ({
  qa,
  cw,
}) => {
  await qa.openProject(PROJECT);
  await fullChat(qa, 200_000);
  qa.server.script(tooLongRound(291_000));
  await qa.send(ASK);
  await expect(cw.tooLongCard).toBeVisible();
  cw.desk.next({ kind: "ok", answer: compacted(["add the captions", ASK]) });
  qa.server.script(
    sayAt("The strongest opening is the smoky-notes line.", { input: 60_000, credits: 1 }),
  );
  await cw.watchPane(/The strongest opening/);
  const pressed = Date.now();
  await cw.compactAndRetry.click();
  await expect(qa.reply("The strongest opening is the smoky-notes line.")).toBeVisible();
  record(
    cw.wait("compact and retry to the first words"),
    (await cw.textSeenAt(/The strongest opening/)) - pressed,
  );
  expect(cw.desk.triggers()).toEqual(["retry"]);
  const rounds = qa.server.modelRounds();
  const retried = rounds.filter((r) => JSON.stringify(r.body).includes(ASK));
  expect(retried).toHaveLength(2); // the refused one, and the one retry
  expect(JSON.stringify(rounds.at(-1)!.body)).toContain("[This chat was compacted:");
  await expect(cw.tooLongCard).toHaveCount(0);
});

test("D4: when the retry's summary does not fit either, only a new chat is offered and nothing more is sent", async ({
  qa,
  cw,
}) => {
  await qa.openProject(PROJECT);
  await fullChat(qa, 200_000);
  // The second refusal answers the message if the app sends it again after the summary did not fit, as the real server
  // does (realServer.spec.ts > RS2), so the row is judged on what is sent and offered, not on an unscripted round.
  qa.server.script(tooLongRound(291_000), tooLongRound(291_000));
  await qa.send(ASK);
  await expect(cw.tooLongCard).toBeVisible();
  const rounds = qa.server.modelRounds().length;
  cw.desk.next({ kind: "http", error: compactTooLong() });
  await cw.compactAndRetry.click();
  await expect(qa.pane).toContainText(/too long to compact/i);
  await qa.idle();
  // Time for a round the app might still send to reach the server.
  await qa.page.waitForTimeout(1_500);
  expect(cw.desk.triggers()).toEqual(["retry"]);
  expect(qa.server.modelRounds().length, "rounds sent after the summary did not fit").toBe(rounds);
  await expect(cw.newChatOnCard).toBeVisible();
  await expect(cw.compactAndRetry).toHaveCount(0);
});

test("D5: Start a new chat from the card opens an empty chat and keeps the typed message", async ({
  qa,
  cw,
}) => {
  await qa.openProject(PROJECT);
  await fullChat(qa, 200_000);
  qa.server.script(tooLongRound(291_000));
  await qa.send(ASK);
  await expect(cw.tooLongCard).toBeVisible();
  await cw.newChatOnCard.click();
  await expect(qa.reply("The captions are on t1.")).toHaveCount(0);
  await expect(cw.ring).toContainText("0%");
  // The person's words are not lost with the old chat.
  await expect(qa.composer).toHaveValue(ASK);
});

test("D6: a refusal costs nothing", async ({ qa, cw }) => {
  await qa.openProject(PROJECT);
  await fullChat(qa, 200_000);
  await cw.openPopover("click");
  const before = await cw.popover.innerText();
  await qa.page.keyboard.press("Escape");
  qa.server.script(tooLongRound(291_000));
  await qa.send(ASK);
  await expect(cw.tooLongCard).toBeVisible();
  await cw.openPopover("click");
  const credits = (t: string) => /Credits used by this chat\s*([\d.,—-]+)/.exec(t)?.[1];
  expect(credits(await cw.popover.innerText())).toBe(credits(before));
});
