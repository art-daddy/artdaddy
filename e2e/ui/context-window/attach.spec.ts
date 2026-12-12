// Documents attached to a message (art-daddy/backlog#229, the read-file design's technique 8): the Attach button
// (the OS dialog, answered by the QA shell as if the person chose the file) puts a chip in the box; a small document
// is inlined in the message (at most about 25,000 tokens and 256 KB), a larger one arrives as its path, size and page
// count for the model to read in pieces. Nothing is imported into the project. Judged on the chip, on the round the
// app SENT, and on the saved library and project folder.
import { promises as fsp } from "node:fs";

import { say } from "../agent-and-models/lib/reply";
import { textLines } from "./fixtures/generate.mjs";
import { expect, test } from "./lib/rig";

const PROJECT = "sweep_qa_ctxw_attach";

async function projectFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const e of await fsp.readdir(dir, { withFileTypes: true, recursive: true }))
    if (e.isFile()) out.push(e.name);
  return out;
}

/** Every string inside a JSON value. */
function stringsIn(v: unknown): string[] {
  if (typeof v === "string") return [v];
  if (Array.isArray(v)) return v.flatMap(stringsIn);
  if (v && typeof v === "object") return Object.values(v).flatMap(stringsIn);
  return [];
}

test("A10/F19/F21: a small document attached is a chip in the box, inlined in the message, never imported", async ({
  qa,
  cw,
}) => {
  const id = await qa.openProject(PROJECT);
  const libraryBefore = JSON.stringify(await qa.savedLibrary(id));
  const filesBefore = await projectFiles(qa.shell.projectDir(id));
  const doc = await cw.putDocument("brief-3p.pdf");
  qa.shell.pickFiles([doc]);
  await cw.attachButton.click();
  const chip = qa.pane.getByText("brief-3p.pdf", { exact: true });
  await expect(chip).toBeVisible();
  // The chip sits inside the box, above the text.
  const c = await chip.boundingBox();
  const t = await qa.composer.boundingBox();
  expect(c!.y).toBeLessThan(t!.y);
  qa.server.script(say("I read the brief."));
  await qa.send("what does the brief say?");
  await expect(qa.reply("I read the brief.")).toBeVisible();
  const sent = cw.roundText(0);
  for (const n of ["NEEDLE-BRIEF-P1", "NEEDLE-BRIEF-P2", "NEEDLE-BRIEF-P3"])
    expect(sent).toContain(n);
  // What the model reads: the document's whole text between an opening tag that names its ref and its name and a
  // closing tag that names the same ref (#181 round 3: the server cuts each document out of what it keeps by them).
  const said = stringsIn(JSON.parse(sent)).find((s) => s.includes("<document ref=")) ?? "";
  const open = /<document ref="([^"]+)" name="brief-3p\.pdf">/.exec(said);
  expect(open, "an opening tag that names the document").not.toBeNull();
  const close = said.indexOf(`</document ref="${open![1]}">`);
  expect(close, "a closing tag that names the same ref").toBeGreaterThan(open!.index);
  for (const n of ["NEEDLE-BRIEF-P1", "NEEDLE-BRIEF-P2", "NEEDLE-BRIEF-P3"])
    expect(said.slice(open!.index, close)).toContain(n);
  expect(JSON.stringify(await qa.savedLibrary(id))).toBe(libraryBefore);
  expect((await projectFiles(qa.shell.projectDir(id))).filter((f) => f.includes("brief"))).toEqual(
    filesBefore.filter((f) => f.includes("brief")),
  );
});

test("A10: the chip's × takes the document off the message", async ({ qa, cw }) => {
  await qa.openProject(PROJECT);
  qa.shell.pickFiles([await cw.putDocument("brief-3p.pdf")]);
  await cw.attachButton.click();
  const chip = qa.pane.getByText("brief-3p.pdf", { exact: true });
  await expect(chip).toBeVisible();
  await qa.pane
    .getByRole("button", { name: /remove/i })
    .first()
    .click();
  await expect(chip).toHaveCount(0);
  qa.server.script(say("Nothing attached."));
  await qa.send("anything attached?");
  await expect(qa.reply("Nothing attached.")).toBeVisible();
  expect(cw.roundText(0)).not.toContain("NEEDLE-BRIEF-P1");
});

test("F20: a document past the inline limit arrives as its path and size, not its words", async ({
  qa,
  cw,
}) => {
  await qa.openProject(PROJECT);
  // By tokens: about 30,500 tokens of Word text in a 6 KB file.
  const byTokens = await cw.putDocument("no-headings.docx");
  // By bytes: a 300 KB text file.
  const lines = textLines(await cw.realFolder(), "long-notes.txt", 6000);
  const byBytes = cw.pagePath(lines.path);
  qa.shell.pickFiles([byTokens, byBytes]);
  await cw.attachButton.click();
  await expect(qa.pane.getByText("no-headings.docx", { exact: true })).toBeVisible();
  await expect(qa.pane.getByText("long-notes.txt", { exact: true })).toBeVisible();
  qa.server.script(say("I'll read them in pieces."));
  await qa.send("summarize both");
  await expect(qa.reply("I'll read them in pieces.")).toBeVisible();
  const sent = cw.roundText(0);
  expect(sent).toContain("no-headings.docx");
  expect(sent).toContain("long-notes.txt");
  expect(sent).not.toContain("NEEDLE-TXT-L2001");
  expect(sent).not.toContain("NEEDLE-NOHEAD");
  expect(sent).toMatch(/KB|bytes|size/i);
});
