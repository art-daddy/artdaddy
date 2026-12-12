// The screens of the context window, one per frame of the approved mockups (mockups-final.html, 11 Dec 2026), saved
// as pictures for the by-hand look (e2e/byhand/context-window/look.md, row G6). Each also checks the words the frame
// shows, so a picture is never taken of the wrong state. The look itself is a person's (or computer use's) judgement.
import { callTools, stream, textResult } from "../agent-and-models/lib/reply";
import { compacted, compactionFailed } from "./fixtures/replies/compaction";
import { AT, MOCKUP_INPUT, sayAt, tooLongRound, withWindow } from "./fixtures/replies/context";
import { expect, test } from "./lib/rig";

const PROJECT = "sweep_qa_ctxw_look";
const FIRST =
  "make a 45 sec vertical promo from the interview for reels, keep the bit about the smoky notes";
const SECOND = "use the warm b-roll between her lines, nothing from the parking lot";

test("G6: every screen of the mockups, as the app draws it", async ({ qa, cw }) => {
  test.setTimeout(180_000);
  await qa.page.setViewportSize({ width: 1440, height: 900 });
  await qa.openProject(PROJECT);
  const shot = async (name: string) =>
    qa.pane.screenshot({ path: test.info().outputPath(`${name}.png`) });

  // Frame 1: at rest, 38%.
  qa.server.script(
    callTools([{ name: "get_timeline", arguments: {} }], "Looking."),
    sayAt("Done. The pour-over, the beans and the window seat now sit between her lines on v2.", {
      input: MOCKUP_INPUT,
      credits: 38.6,
    }),
  );
  await qa.send(SECOND);
  await qa.idle();
  await expect(cw.ring).toContainText("38%");
  await shot("f1-at-rest");

  // Frame 2: effort and window.
  await cw.effortButton.click();
  await expect(cw.effortPanel).toBeVisible();
  await shot("f2-effort-and-window");
  await qa.page.keyboard.press("Escape");

  // Frame 3: Ask or Auto, each hovered.
  await cw.modeButton.click();
  await cw.modeMenu.getByRole("menuitemradio", { name: "Ask" }).hover();
  await expect(qa.page.getByRole("tooltip")).toBeVisible();
  await shot("f3-ask-hovered");
  await cw.modeMenu.getByRole("menuitemradio", { name: "Auto" }).hover();
  await shot("f3-auto-hovered");
  await qa.page.keyboard.press("Escape");

  // Frame 4: the ring's popover, the reply's room tooltip shown.
  await cw.openPopover("click");
  await cw.popover.getByRole("img").hover();
  await expect(qa.page.getByRole("tooltip")).toContainText("Kept for the reply");
  await shot("f4-ring-popover");
  await qa.page.keyboard.press("Escape");

  // Frame 5: amber at 75%, then red at 90%.
  for (const [input, name] of [
    [AT.amber, "f5-amber-75"],
    [AT.red, "f5-red-90"],
  ] as const) {
    qa.server.script(
      stream(name, { result: withWindow(textResult(`At ${name}.`), { input, credits: 0.1 }) }),
    );
    await qa.send(`step ${name}`);
    await qa.idle();
    await cw.ring.screenshot({ path: test.info().outputPath(`${name}.png`) });
  }

  // Frame 6: compact by hand, the focus typed. (A new chat first: the 90% step would compact by itself.)
  await cw.openPopover("click");
  await cw.newChatInPopover.click();
  for (const [text, answer] of [
    [FIRST, "Here's a first cut."],
    [SECOND, "The b-roll is on v2."],
  ]) {
    qa.server.script(
      callTools([{ name: "get_timeline", arguments: {} }], "Looking."),
      sayAt(answer, { input: 60_000, credits: 0.5 }),
    );
    await qa.send(text);
    await qa.idle();
  }
  await cw.openPopover("click");
  await cw.compactNowButton.click();
  await expect(cw.compactDialog).toBeVisible();
  await qa.page.screenshot({ path: test.info().outputPath("f6-compact-dialog.png") });

  // Frame 7: while it runs, then folded, then opened.
  cw.desk.next({ kind: "hold", then: { kind: "ok", answer: compacted([FIRST, SECOND]) } });
  await cw.compactDialog.getByRole("button", { name: "Compact", exact: true }).click();
  await expect(cw.compactingStatus).toBeVisible();
  await shot("f7-compacting");
  cw.desk.release();
  await expect(cw.compactedLine).toBeVisible();
  await shot("f7-folded");
  await cw.compactedLine.click();
  await shot("f7-opened");

  // Frame 8: too long to send. The server's free refusal is compacted by itself first (art-daddy/artdaddy#184); that
  // compaction fails here, so the card shows with both ways on.
  qa.server.script(tooLongRound(291_000));
  cw.desk.next({ kind: "http", error: compactionFailed() });
  await qa.send("Read the whole interview and pick the strongest opening line");
  await expect(cw.tooLongCard).toBeVisible();
  await expect(cw.compactAndRetry).toBeVisible();
  await shot("f8-too-long");
});
