// The undo events are a data practice a build may send only while both privacy documents say so, in the same words
// (art-daddy/backlog#131). The owner approved the wording on 29 Nov 2026 and this build sends them, so this pins that
// state: the switch on, and the disclosure in the app's PRIVACY.txt and on the website's privacy page.
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { UNDO_EVENTS_SHIPPED } from "./agentEvents";

const APP = path.resolve(__dirname, "..", "..", "src-tauri", "PRIVACY.txt");
// The landing repository: the checkout ARTDADDY_LANDING_DIR names, else the one beside this repository (the lab's
// worktrees put the landing's main there). CI has neither, so the site case is skipped there; a named checkout must
// have the page.
const NAMED_LANDING = process.env.ARTDADDY_LANDING_DIR;
const LANDING = NAMED_LANDING || path.resolve(__dirname, "..", "..", "..", "akaru-landing");
const SITE = path.join(LANDING, "landing", "privacy.html");

/** A clause that discloses it: an undo of an edit the agent made. A clause ends at a full stop or a semicolon. */
const DISCLOSES = /\bundo\b[^.;]*\bedits?\b[^.;]*\bagent\b/i;

/** The page's words without its markup, so a sentence split by a tag still reads as one. */
const words = (html: string): string =>
  html
    .replace(/<[^>]+>/g, " ")
    .replace(/&[a-z]+;|&#\d+;/gi, " ")
    .replace(/\s+/g, " ");

/** The item of PRIVACY.txt that discloses them, without its dash. */
const disclosureOf = (text: string): string | undefined =>
  text
    .split(/\r?\n/)
    .find((line) => DISCLOSES.test(line))
    ?.replace(/^-\s*/, "")
    .trim();

describe("the undo events and the privacy documents", () => {
  it("knows the disclosure when it sees one, and does not take the count of hand actions for one", () => {
    // The guard below is only as good as this pattern: it must read the drafted sentence, and must not read the existing
    // count of hand actions ("such as move, trim, split, delete, undo") as one.
    expect(
      "when you undo an edit the agent made, or put a clip it changed back the way it was by hand",
    ).toMatch(DISCLOSES);
    expect(
      "how many of each kind of action you took by hand (such as move, trim, split, delete, undo), counted in windows of about a minute",
    ).not.toMatch(DISCLOSES);
  });

  it("are sent by this build, whose PRIVACY.txt discloses them", () => {
    expect(UNDO_EVENTS_SHIPPED, "the build as shipped sends the undo events").toBe(true);
    expect(readFileSync(APP, "utf8"), "send the undo events only with the privacy text").toMatch(
      DISCLOSES,
    );
  });

  it.skipIf(!NAMED_LANDING && !existsSync(SITE))(
    "are disclosed by the website's privacy page in the same words as in PRIVACY.txt",
    () => {
      const said = disclosureOf(readFileSync(APP, "utf8"));
      expect(said, "PRIVACY.txt discloses them").toBeDefined();
      expect(
        words(readFileSync(SITE, "utf8")),
        "the website's privacy page must say it too, word for word",
      ).toContain(said);
    },
  );
});
