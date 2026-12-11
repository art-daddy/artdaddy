// A reply longer than the 32K reply reserve (art-daddy/backlog#229, decision 3): the server continues it by itself up
// to 3 times; the person sees ONE reply, every part once and in order, on screen and in the saved chat.
import { continuedReply, cutAfterThreeReply } from "./fixtures/replies/context";
import { expect, test } from "./lib/rig";

const PARTS = [
  "Part one: the opening runs on her smoky-notes line and holds for six seconds. ",
  "Part two: the b-roll of the pour-over sits under her second and third lines. ",
  "Part three: the end card carries the logo over the last beat of the music.",
];

test("E1: a reply continued twice is one reply, every part once, in order", async ({ qa, cw }) => {
  const id = await qa.openProject("sweep_qa_ctxw_continued");
  qa.server.script(continuedReply(PARTS));
  await qa.send("write the plan in full");
  await expect(qa.reply(/Part three: the end card/)).toBeVisible();
  await qa.idle();
  const text = await qa.pane.innerText();
  for (const p of PARTS) {
    const head = p.slice(0, 20);
    expect(text.split(head).length - 1, `"${head}" on screen`).toBe(1);
  }
  expect(text.indexOf("Part one")).toBeLessThan(text.indexOf("Part two"));
  expect(text.indexOf("Part two")).toBeLessThan(text.indexOf("Part three"));
  const saved = JSON.stringify(await qa.savedTranscript(id));
  for (const p of PARTS) expect(saved.split(p.slice(0, 20)).length - 1).toBe(1);
  await expect(cw.ring).toContainText("55%"); // 150,000 of 272,000
});

test("E2: a reply still cut after the third continuation says it was cut short", async ({ qa }) => {
  await qa.openProject("sweep_qa_ctxw_continued");
  qa.server.script(cutAfterThreeReply([...PARTS, "Part four: and then the "]));
  await qa.send("write everything");
  await expect(qa.reply(/Part four/)).toBeVisible();
  await qa.idle();
  await expect(
    qa.pane.getByText(/cut short|was cut|too long to finish|stopped at the limit/i),
  ).toBeVisible();
});
