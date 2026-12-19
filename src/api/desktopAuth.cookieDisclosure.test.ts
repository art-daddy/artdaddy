// Signing in on artdaddy.app uses cookies: the page where you sign in sets Clerk's, and Cloudflare's on Clerk's sign-in service,
// as soon as it opens, before anyone signs in; and Clerk keeps the IP address, the approximate location, the browser and the
// device of each sign-in. Both privacy documents used to say that the website sets no cookies and stores no IP addresses
// (art-daddy/backlog#912). This pins the words that say it in the app's PRIVACY.txt and, wherever ARTDADDY_LANDING_DIR names a
// landing checkout, on the website's privacy page, which says "this website" for "the website". The words are the owner's to
// approve and to change, and this test changes with them.
import { readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

const APP = path.resolve(__dirname, "..", "..", "src-tauri", "PRIVACY.txt");
// Only a named checkout is held to the words: the landing beside this repository may not have them yet.
const NAMED_LANDING = process.env.ARTDADDY_LANDING_DIR;
const SITE = path.join(NAMED_LANDING ?? "", "landing", "privacy.html");

/** What signing in stores, then what Clerk keeps about each sign-in. */
const CLERK_KEEPS = [
  "Signing in stores your email address and display name, handled by Clerk.",
  "Clerk also keeps, for each sign-in, the IP address it came from, the approximate location (city and country)",
  "worked out from that address, and the browser and type of device used.",
].join(" ");
/** How the website's paragraph starts: browsing sets no cookies, and who sees an IP address. */
const browsing = (website: "the website" | "this website"): string =>
  [
    `Browsing artdaddy.app sets no cookies. Cloudflare, which serves ${website}, sees your IP address, as any`,
    "website's host does; our own count of visits stores no IP addresses.",
  ].join(" ");
/** The paragraph on signing in that follows it, every word of it. */
const SIGNING_IN = [
  "Signing in does use cookies. A page on artdaddy.app where you sign in, such as the one the app opens in your",
  "browser, sets them as soon as it opens, even if you do not go on to sign in. Some are set by Clerk, our sign-in",
  "provider: they keep that browser signed in and let Clerk check that the sign-in is still valid; the longest of",
  "them are set to last ten years, though your browser may end them sooner. The others are set by Cloudflare, which",
  "Clerk uses to protect its sign-in service from automated traffic and from too many requests; they end after 30",
  "minutes without use, or when you close the browser. These cookies are needed to sign you in and to keep signing",
  "in secure, and none of them is used for analytics or advertising.",
].join(" ");
/** The old claim, that the website sets no cookies at all. */
const NO_COOKIES_AT_ALL = /(?<!Browsing )artdaddy\.app sets no cookies/i;

/** PRIVACY.txt's paragraphs: one to a line. */
const appParagraphs = (text: string): string[] =>
  text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "");
/** The page's paragraphs as words: a tag inside a sentence (<strong>) leaves no gap, a line break is a space. */
const siteParagraphs = (html: string): string[] =>
  [...html.matchAll(/<p\b[^>]*>([\s\S]*?)<\/p>/gi)].map((m) =>
    m[1]
      .replace(/<[^>]+>/g, "")
      .replace(/&nbsp;/g, " ")
      .replace(/\s+/g, " ")
      .trim(),
  );
/** The paragraphs right after a heading. */
const after = (paragraphs: string[], heading: string, count: number): string[] => {
  const at = paragraphs.indexOf(heading);
  return at < 0 ? [] : paragraphs.slice(at + 1, at + 1 + count);
};
const startsWith = (start: string): RegExp => new RegExp(`^${literal(start)} `);

describe("the privacy documents on the cookies of signing in and what Clerk keeps", () => {
  it("PRIVACY.txt says what Clerk keeps about each sign-in, in the item on your account", () => {
    const [account] = after(appParagraphs(readFileSync(APP, "utf8")), "Your account", 1);
    expect(account).toMatch(startsWith(CLERK_KEEPS));
  });

  it("PRIVACY.txt says browsing sets no cookies, then in a paragraph of its own that signing in does", () => {
    const text = readFileSync(APP, "utf8");
    const [website, signingIn] = after(appParagraphs(text), "The website", 2);
    expect(website).toMatch(startsWith(browsing("the website")));
    expect(signingIn).toBe(SIGNING_IN);
    expect(text).not.toMatch(NO_COOKIES_AT_ALL);
  });

  describe.skipIf(!NAMED_LANDING)("the website's privacy page (ARTDADDY_LANDING_DIR)", () => {
    it("says the same, with this website for the website", () => {
      const paragraphs = siteParagraphs(readFileSync(SITE, "utf8"));
      expect(paragraphs.filter((p) => startsWith(CLERK_KEEPS).test(p))).toHaveLength(1);
      const website = paragraphs.findIndex((p) => startsWith(browsing("this website")).test(p));
      expect(website).toBeGreaterThanOrEqual(0);
      expect(paragraphs[website + 1]).toBe(SIGNING_IN);
      expect(paragraphs.join("\n")).not.toMatch(NO_COOKIES_AT_ALL);
    });
  });
});

function literal(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
