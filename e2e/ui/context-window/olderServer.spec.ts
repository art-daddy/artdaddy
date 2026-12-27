// An older server, and a server whose kind the app does not know yet (art-daddy/backlog#229, the compaction round 3
// of 11 Dec). A server that does not rebuild the model's input from the app's transcript (no `history_mode` echo, no
// /inference/compact) is sent the chat as it is, every turn in full, whatever a compaction made of it; so a compacted
// chat that no longer fits whole must be refused before anything is sent, on every kind of round (a message, Try
// again, Continue). Before any answer of this app run has said which kind the server is, the larger of the two
// readings is used. Judged on what the app SENT (each model round, each compaction request) and on the screen.
import { callTools, errorResult, say, stream } from "../agent-and-models/lib/reply";
import { compactedFor } from "./fixtures/replies/compaction";
import { expect, test, bulkText, type ContextRig } from "./lib/rig";

const KB_OVER = 200; // 6 messages of 200 KB: about 307K tokens whole, past the 272K window
const KB_UNDER = 150; // 6 messages of 150 KB: about 230K tokens whole, under it

/** Six turns of real bulk on a server that rebuilds the history: the sixth crosses 80% and compacts by itself (one
 *  compaction, answered as the real server would), so the chat goes on compacted while the whole of it grows. */
async function compactedChat(cw: ContextRig, kb: number): Promise<string[]> {
  const needles = [1, 2, 3, 4, 5, 6].map((n) => `BULK-M${n}-NEEDLE`);
  cw.desk.next((body) => ({ kind: "ok", answer: compactedFor(body) }));
  for (const [i, needle] of needles.entries())
    await cw.bulkTurn(bulkText(kb, needle), `Noted part ${i + 1}.`);
  expect(cw.desk.triggers()).toEqual(["auto"]);
  return needles;
}

/** An older server answers once, which teaches this app run that it is one; then the project is closed and opened
 *  again in the same run. */
async function olderAnswersThenReopen(cw: ContextRig, project: string): Promise<void> {
  await cw.olderServer();
  cw.qa.server.script(say("On it."));
  await cw.qa.send("Go on.");
  await expect(cw.qa.reply("On it.")).toBeVisible();
  await cw.qa.idle();
  await cw.reopenInPlace(project);
}

test.describe("an older server", () => {
  test.setTimeout(240_000);

  test("R1: a compacted chat that no longer fits whole is refused after a reopen: the card, and no request at all", async ({
    qa,
    cw,
  }) => {
    const project = "sweep_qa_ctxw_older_over";
    await qa.openProject(project);
    await compactedChat(cw, KB_OVER);
    await olderAnswersThenReopen(cw, project);
    const rounds = qa.server.modelRounds().length;
    const compactions = cw.desk.requests.length;
    await qa.send("Continue.");
    await expect(cw.tooLongCard).toBeVisible({ timeout: 30_000 });
    expect(qa.server.modelRounds().length, "model rounds sent").toBe(rounds);
    expect(cw.desk.requests.length, "compactions asked for").toBe(compactions);
    // Its figure is the app's own measure ("about") of the request an older server would be given: the whole chat, not
    // the summary standing for it.
    const k = /come to about (\d+)K tokens/.exec((await cw.tooLongCard.innerText()) ?? "");
    expect(Number(k?.[1])).toBeGreaterThan(272);
    // Only a new chat helps: nothing can be compacted for this server, and Try again would send the same.
    await expect(cw.compactAndRetry).toHaveCount(0);
    await expect(qa.pane.getByRole("button", { name: /Try again/ })).toHaveCount(0);
    await expect(cw.newChatOnCard).toBeVisible();
  });

  test("R2: the same kind of chat that still fits whole is sent, every turn in full, once", async ({
    qa,
    cw,
  }) => {
    const project = "sweep_qa_ctxw_older_under";
    await qa.openProject(project);
    const needles = await compactedChat(cw, KB_UNDER);
    await olderAnswersThenReopen(cw, project);
    const rounds = qa.server.modelRounds().length;
    qa.server.script(say("Carrying on with everything."));
    await qa.send("Continue.");
    await expect(qa.reply("Carrying on with everything.")).toBeVisible({ timeout: 30_000 });
    const sent = qa.server.modelRounds();
    expect(sent.length).toBe(rounds + 1);
    const body = sent.at(-1)!.body as Record<string, unknown>;
    expect(body.history_mode).toBeUndefined();
    const whole = JSON.stringify(body.transcript ?? {});
    for (const n of needles) expect(whole, `${n} in what was sent`).toContain(n);
    await expect(cw.tooLongCard).toHaveCount(0);
  });

  test("R3: Continue on an older server is measured too: the round it would send does not fit, so nothing is sent", async ({
    qa,
    cw,
  }) => {
    const project = "sweep_qa_ctxw_older_continue";
    await qa.openProject(project);
    await cw.olderServer();
    qa.server.script(say("Hello."));
    await qa.send("Hi.");
    await expect(qa.reply("Hello.")).toBeVisible();
    await qa.idle();
    // Whole-chat turns an older server is sent as they are (the message counted again as the round's own input): about
    // 205K tokens after four, each round still fitting.
    for (const n of [1, 2, 3, 4])
      await cw.bulkTurn(bulkText(KB_OVER, `OLD-M${n}`), `Read part ${n}.`);
    // Forty reads in one round (Ask checks in after 40 steps), each up to about 25,000 tokens: the round after them
    // cannot fit.
    const target = await cw.putDocument("no-headings.docx");
    qa.server.script(
      callTools(
        Array.from({ length: 40 }, () => ({ name: "read_file", arguments: { path: target } })),
        "Reading every copy.",
      ),
    );
    await qa.send("Read every copy of the notes.");
    await expect(qa.pane.getByRole("button", { name: /Continue/ })).toBeVisible({
      timeout: 60_000,
    });
    const rounds = qa.server.modelRounds().length;
    await qa.pane.getByRole("button", { name: /Continue/ }).click();
    await expect(cw.tooLongCard).toBeVisible({ timeout: 30_000 });
    expect(qa.server.modelRounds().length, "model rounds sent after Continue").toBe(rounds);
    expect(cw.desk.requests).toHaveLength(0);
  });

  test("R3b: Try again on an older server is measured as that server reads it, and a round that fits is sent once, whole", async ({
    qa,
    cw,
  }) => {
    await qa.openProject("sweep_qa_ctxw_older_retry");
    await cw.olderServer();
    qa.server.script(say("Hello."));
    await qa.send("Hi.");
    await expect(qa.reply("Hello.")).toBeVisible();
    await qa.idle();
    qa.server.script(stream("fails", { result: errorResult("The AI service had a problem.") }));
    await qa.send("Make the cut.");
    const retry = qa.pane.getByRole("button", { name: /Try again/ });
    await expect(retry).toBeVisible();
    const rounds = qa.server.modelRounds().length;
    qa.server.script(say("Cut made."));
    await retry.click();
    await expect(qa.reply("Cut made.")).toBeVisible();
    const sent = qa.server.modelRounds();
    expect(sent.length).toBe(rounds + 1);
    const body = sent.at(-1)!.body as Record<string, unknown>;
    expect(body.history_mode).toBeUndefined();
    expect(JSON.stringify(body)).toContain("Make the cut.");
  });
});

test.describe("a server whose kind this app run does not know yet", () => {
  test.setTimeout(240_000);
  const needles = ["UNK-M1", "UNK-M2", "UNK-M3"];
  const PROJECT = "sweep_qa_ctxw_unknown";

  test("R4: the first round of an app run is measured by the larger reading (the round's own input counted again)", async ({
    qa,
    cw,
  }) => {
    await qa.openProject(PROJECT);
    // About 154K tokens of chat on a server that rebuilds the history.
    for (const [i, n] of needles.entries()) await cw.bulkTurn(bulkText(200, n), `Part ${i + 1}.`);
    expect(cw.desk.requests).toHaveLength(0);
    // A new app run (the page loads again): which kind the server is, is not known.
    await qa.reopen(PROJECT);
    // A 160 KB message: as a server that rebuilds the history reads it, about 195K (72%, no compaction); counted as an
    // older server reads it (the round's own input again), about 236K (87%): the larger reading starts a compaction.
    cw.desk.next((body) => ({ kind: "ok", answer: compactedFor(body) }));
    qa.server.script(say("Sent after the summary."));
    await qa.send(bulkText(160, "UNK-BIG"));
    await expect(qa.reply("Sent after the summary.")).toBeVisible({ timeout: 30_000 });
    expect(cw.desk.triggers()).toEqual(["auto"]);
  });

  test("R4 (control): the same message in the same app run, once the server has said it rebuilds the history, is sent without a compaction", async ({
    qa,
    cw,
  }) => {
    await qa.openProject(PROJECT);
    for (const [i, n] of needles.entries()) await cw.bulkTurn(bulkText(200, n), `Part ${i + 1}.`);
    qa.server.script(say("Sent whole."));
    await qa.send(bulkText(160, "UNK-BIG"));
    await expect(qa.reply("Sent whole.")).toBeVisible({ timeout: 30_000 });
    expect(cw.desk.requests).toHaveLength(0);
  });
});
