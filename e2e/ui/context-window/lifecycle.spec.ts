// Around the context window (art-daddy/backlog#229): chats saved before the feature, an older server, no server,
// two projects, and a long chat that must stay quick. Judged on the screen and on what the app sent and kept.
import { promises as fsp } from "node:fs";
import path from "node:path";

import { record } from "../../lib/timing";
import { say } from "../agent-and-models/lib/reply";
import { MOCKUP_INPUT, pctOf, sayAt } from "./fixtures/replies/context";
import { expect, test } from "./lib/rig";

test("G1: a chat saved before this feature opens, reads 'about', and goes on", async ({
  qa,
  cw,
}) => {
  const id = await qa.openProject("sweep_qa_ctxw_old");
  // An older app's turn: usage with input tokens and no context block, saved as the app saved it then.
  qa.server.script(say("Saved by an older app."));
  await qa.send("one");
  await qa.idle();
  const file = path.join(qa.shell.projectDir(id), "internals", "transcript.json");
  const saved = JSON.parse(await fsp.readFile(file, "utf8")) as Record<string, unknown>;
  // Strip anything the new app added for the window, as a 0.31.0 chat would lack it.
  const stripped = JSON.parse(
    JSON.stringify(saved, (k, v) => (k === "context" || k === "credits" ? undefined : v)),
  );
  await fsp.writeFile(file, JSON.stringify(stripped));
  await qa.reopen("sweep_qa_ctxw_old");
  await expect(cw.ring).toBeVisible();
  qa.server.script(sayAt("Still works.", { input: MOCKUP_INPUT, credits: 1 }));
  await qa.send("two");
  await expect(qa.reply("Still works.")).toBeVisible();
  await expect(cw.ring).toContainText(`${pctOf(MOCKUP_INPUT)}%`);
});

test("G2: an older server (no account, no compaction route) leaves the ring on 'about'; Compact now asks it for nothing and offers a new chat", async ({
  qa,
  cw,
}) => {
  await qa.openProject("sweep_qa_ctxw_skew");
  await cw.olderServer();
  for (const n of ["one", "two"]) {
    qa.server.script(sayAt(`Old server ${n}.`, { legacyInput: 120_000 }));
    await qa.send(n);
    await expect(qa.reply(`Old server ${n}.`)).toBeVisible();
    await qa.idle();
  }
  await cw.openPopover("click");
  await expect(cw.popover).toContainText(/about/i);
  await cw.compactNowButton.click();
  // A server that is sent the chat as it is has nothing a summary could replace: it is never asked for one, and the
  // dialog says so plainly and offers what helps instead (art-daddy/artdaddy#184).
  await expect(cw.compactDialog).toBeVisible();
  await expect(cw.compactDialog).toContainText(
    "This chat can't be compacted on this server. Start a new chat to carry on.",
  );
  await expect(cw.compactDialog.getByRole("button", { name: "Compact", exact: true })).toHaveCount(
    0,
  );
  await expect(cw.compactDialog.getByRole("textbox")).toHaveCount(0);
  const newChat = cw.compactDialog.getByRole("button", { name: "Start a new chat" });
  await expect(newChat).toBeVisible();
  expect(cw.desk.requests).toHaveLength(0);
  await newChat.click();
  await expect(cw.compactDialog).toHaveCount(0);
  await expect(qa.reply("Old server one.")).toHaveCount(0);
  expect(cw.desk.requests).toHaveLength(0);
  await expect(cw.compactedLine).toHaveCount(0);
});

test("G3: with no server, the ring keeps its figure and Compact now fails in words, the chat unchanged", async ({
  qa,
  cw,
}) => {
  await qa.openProject("sweep_qa_ctxw_offline");
  qa.server.script(sayAt("Before going offline.", { input: MOCKUP_INPUT, credits: 1 }));
  await qa.send("one");
  await qa.idle();
  cw.desk.next({ kind: "abort" });
  await cw.compactByHand();
  await expect(qa.pane.getByText(/reach the server|offline|connection|try again/i)).toBeVisible();
  await expect(cw.ring).toContainText(`${pctOf(MOCKUP_INPUT)}%`);
  await expect(cw.compactedLine).toHaveCount(0);
});

test("G4: two projects keep their own ring and credits", async ({ qa, cw }) => {
  await qa.openProject("sweep_qa_ctxw_a");
  qa.server.script(sayAt("A.", { input: 100_000, credits: 1 }));
  await qa.send("a");
  await expect(cw.ring).toContainText(`${pctOf(100_000)}%`);
  await qa.idle();
  await qa.newProject("sweep_qa_ctxw_b");
  await expect(cw.ring).toContainText("0%");
  qa.server.script(sayAt("B.", { input: 30_000, credits: 0.2 }));
  await qa.send("b");
  await expect(cw.ring).toContainText(`${pctOf(30_000)}%`);
  await qa.idle();
  await qa.reopen("sweep_qa_ctxw_a");
  await expect(cw.ring).toContainText(`${pctOf(100_000)}%`);
});

test("G5: at turn 60 typing stays quick and the ring still updates within its budget", async ({
  qa,
  cw,
}) => {
  test.setTimeout(600_000);
  await qa.openProject("sweep_qa_ctxw_long");
  await cw.watchRing();
  for (let n = 1; n <= 60; n++) {
    const input = 2_000 + n * 3_000; // stays under 75%: 182,000 at turn 60
    qa.server.script(sayAt(`Answer ${n}.`, { input, credits: 0.1 }));
    await qa.send(`Question ${n}`);
    await expect(qa.reply(`Answer ${n}.`)).toBeVisible({ timeout: 20_000 });
    await qa.idle();
  }
  const last = qa.server.modelRounds().at(-1)!;
  const shown = await cw.ringReadAt(new RegExp(`${pctOf(182_000)}%`));
  expect(shown).not.toBeNull();
  record(
    cw.wait("ring shows the new percent after a reply, turn 60"),
    shown! - cw.epoch(last.endedAt),
  );
  const t0 = Date.now();
  await qa.composer.type("quick?");
  record(cw.wait("typing six letters at turn 60"), Date.now() - t0);
  await expect(qa.composer).toHaveValue("quick?");
});
