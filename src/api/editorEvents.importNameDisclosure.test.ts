// The own name and type of a file that did not come in are a data practice a build may send only while both privacy documents
// say so (art-daddy/backlog#340; the owner's yes to recording them, 2 Dec 2026). The words below are the ones he approved as
// written on 2 Dec 2026: this pins that the app's PRIVACY.txt says them in the item on what you do in the editor, right after
// that item's promise of words and numbers only, which stays word for word; and that the website's privacy page says the same
// words wherever a build sends them, or wherever ARTDADDY_LANDING_DIR names a checkout to hold to them. They are his to change,
// and this test changes with them; the switch (IMPORT_NAMES_SHIPPED) is turned on in a later commit of its own.
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { IMPORT_NAMES_SHIPPED } from "./editorEvents";

const APP = path.resolve(__dirname, "..", "..", "src-tauri", "PRIVACY.txt");
// The landing repository: the checkout ARTDADDY_LANDING_DIR names, else the one beside this repository (the lab's worktrees put
// the landing's main there). Its page is held to the words while a build sends them, or whenever a checkout is named.
const NAMED_LANDING = process.env.ARTDADDY_LANDING_DIR;
const LANDING = NAMED_LANDING || path.resolve(__dirname, "..", "..", "..", "akaru-landing");
const SITE = path.join(LANDING, "landing", "privacy.html");

/** The editor item's promise, as it was before the owner's decision of 2 Dec 2026: it stays, word for word. */
const PROMISE =
  "Words and numbers only, never a file name, a folder path, what you typed or what the media shows.";
/** The one sentence that discloses the practice, every word of it (approved as written by the owner, 2 Dec 2026). */
const SENTENCE = [
  "The one exception: when a file (or a folder you drop) does not come in, its name and its type (the letters after the",
  "last dot, such as docx or braw) are recorded too, never the folder it is in, so that we can see what people try to",
  "bring in and add the kinds they need;",
].join(" ");

const EDITOR_ITEM = "what you do in the editor itself:";

/** The page's words without its markup, so a sentence split by a line or a tag still reads as one. */
const words = (html: string): string =>
  html
    .replace(/<[^>]+>/g, " ")
    .replace(/&[a-z]+;|&#\d+;/gi, " ")
    .replace(/\s+/g, " ");
/** PRIVACY.txt's list items, each without its dash. */
const appItems = (text: string): string[] =>
  text
    .split(/\r?\n/)
    .filter((line) => line.startsWith("- "))
    .map((line) => line.slice(2).trim());
/** The page's list items, each as its words. */
const siteItems = (html: string): string[] =>
  [...html.matchAll(/<li\b[^>]*>([\s\S]*?)<\/li>/gi)].map((m) => words(m[1]).trim());
const editorItemOf = (items: string[]): string | undefined =>
  items.find((item) => item.startsWith(EDITOR_ITEM));

describe("a refused file's name and type, and the privacy documents", () => {
  it("PRIVACY.txt says the sentence, every word of it, right after the editor item's promise, which stays as it was", () => {
    const item = editorItemOf(appItems(readFileSync(APP, "utf8")));
    expect(item, "PRIVACY.txt has the item on what you do in the editor").toBeDefined();
    expect(
      item,
      "the item ends with its promise and then the one exception, word for word",
    ).toMatch(new RegExp(`${literal(PROMISE)} ${literal(SENTENCE)}$`));
  });

  it("PRIVACY.txt stays plain ASCII, which the Windows installer can show", () => {
    expect(readFileSync(APP, "utf8")).toMatch(/^[\x09\x0a\x0d\x20-\x7e]*$/);
  });

  describe.skipIf(!NAMED_LANDING && !(IMPORT_NAMES_SHIPPED && existsSync(SITE)))(
    "the website's privacy page",
    () => {
      it("says the same item in the same words as PRIVACY.txt, the sentence included", () => {
        const app = editorItemOf(appItems(readFileSync(APP, "utf8")));
        const site = editorItemOf(siteItems(readFileSync(SITE, "utf8")));
        expect(site, "the page has the item on what you do in the editor").toBeDefined();
        expect(site, "the page ends the item with the promise and the one exception").toMatch(
          new RegExp(`${literal(PROMISE)} ${literal(SENTENCE)}$`),
        );
        expect(site, "the page says the item word for word as PRIVACY.txt does").toBe(app);
      });
    },
  );
});

function literal(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
