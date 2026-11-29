// The undo events are a data practice a build may send only while both privacy documents say so (art-daddy/backlog#131).
// This pins the state the owner approved on 29 Nov 2026: the switch on, and both documents (the app's PRIVACY.txt and the
// website's privacy page) saying every word of the undo item, and what the project ID the editor counts are filed under is
// made from (his change of that day). Pinned whole, so neither document, nor both together, can drop a qualification
// (within half an hour, never what the edit was, the project's ID) without this failing: those words are his to change.
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { UNDO_EVENTS_SHIPPED } from "./agentEvents";

const APP = path.resolve(__dirname, "..", "..", "src-tauri", "PRIVACY.txt");
// The landing repository: the checkout ARTDADDY_LANDING_DIR names, else the one beside this repository (the lab's
// worktrees put the landing's main there). CI has neither, so the website's cases are skipped there; a named checkout
// must have the page.
const NAMED_LANDING = process.env.ARTDADDY_LANDING_DIR;
const LANDING = NAMED_LANDING || path.resolve(__dirname, "..", "..", "..", "akaru-landing");
const SITE = path.join(LANDING, "landing", "privacy.html");

/** The undo item, every word of it, as the owner approved it (29 Nov 2026, with his change of that day). */
const UNDO_ITEM = [
  "when you undo an edit the agent made within half an hour of it (with Undo in the editor, with Undo or Restore in the",
  "chat, or by putting a clip it changed back the way it was by hand), and when you redo such an edit: which of the",
  "agent's tools made the edit, how long after the edit you undid or redid it, and where (the editor, the chat or by",
  "hand). It is filed with the agent's activity described above, so it is known which AI model, or which program over",
  "MCP, made the edit. Words and numbers only, never what the edit was or what it changed, or a file name; like the rest",
  "of the agent's activity, it carries the project's ID, which is made from the project's name;",
].join(" ");

/** The item that counts what the person does in the editor, and what it says their project ID is made from (the owner's
 *  change of 29 Nov 2026). */
const EDITOR_ITEM = "what you do in the editor itself:";
const EDITOR_COUNTS_ID =
  "filed under the project's ID (made from the project's name), never what was edited, typed or where it was";

/** A clause that discloses them: an undo of an edit the agent made. A clause ends at a full stop or a semicolon. */
const DISCLOSES = /\bundo\b[^.;]*\bedits?\b[^.;]*\bagent\b/i;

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

const undoItemOf = (items: string[]): string | undefined =>
  items.find((item) => DISCLOSES.test(item));
const editorItemOf = (items: string[]): string | undefined =>
  items.find((item) => item.startsWith(EDITOR_ITEM));

describe("the undo events and the privacy documents", () => {
  it("knows the undo item when it sees one, and does not take the count of hand actions for one", () => {
    // The cases below find each document's undo item by this pattern: it must read the approved item, and must not read
    // the existing count of hand actions ("such as move, trim, split, delete, undo") as one.
    expect(UNDO_ITEM).toMatch(DISCLOSES);
    expect(
      "how many of each kind of action you took by hand (such as move, trim, split, delete, undo), counted in windows of about a minute",
    ).not.toMatch(DISCLOSES);
  });

  it("are sent by this build, whose PRIVACY.txt says the approved undo item, every word of it", () => {
    expect(UNDO_EVENTS_SHIPPED, "the build as shipped sends the undo events").toBe(true);
    expect(
      undoItemOf(appItems(readFileSync(APP, "utf8"))),
      "PRIVACY.txt must say the undo item as approved, word for word",
    ).toBe(UNDO_ITEM);
  });

  it("PRIVACY.txt says what the project ID of the editor counts is made from", () => {
    expect(
      editorItemOf(appItems(readFileSync(APP, "utf8"))),
      "PRIVACY.txt's editor counts must say what their project ID is made from",
    ).toContain(EDITOR_COUNTS_ID);
  });

  describe.skipIf(!NAMED_LANDING && !existsSync(SITE))("the website's privacy page", () => {
    it("says the approved undo item, every word of it", () => {
      expect(
        undoItemOf(siteItems(readFileSync(SITE, "utf8"))),
        "the website's privacy page must say the undo item as approved, word for word",
      ).toBe(UNDO_ITEM);
    });

    it("says what the project ID of the editor counts is made from", () => {
      expect(
        editorItemOf(siteItems(readFileSync(SITE, "utf8"))),
        "the website's editor counts must say what their project ID is made from",
      ).toContain(EDITOR_COUNTS_ID);
    });

    it("says the undo item in the same words as PRIVACY.txt", () => {
      const said = undoItemOf(appItems(readFileSync(APP, "utf8")));
      expect(said, "PRIVACY.txt discloses them").toBeDefined();
      expect(
        undoItemOf(siteItems(readFileSync(SITE, "utf8"))),
        "the website's privacy page must say it too, word for word",
      ).toBe(said);
    });
  });
});
