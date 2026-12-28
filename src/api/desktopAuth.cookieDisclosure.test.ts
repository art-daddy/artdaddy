// Signing in on artdaddy.app uses cookies: the page where you sign in sets Clerk's, and Cloudflare's on Clerk's sign-in service,
// as soon as it opens, before anyone signs in; and Clerk keeps the IP address, the approximate location, the browser and the
// device of each sign-in. Both privacy documents used to say that the website sets no cookies and stores no IP addresses, and
// neither named Cloudflare Web Analytics, which counts the website's visits (art-daddy/backlog#912). This pins the words that
// say it in the app's PRIVACY.txt and, wherever ARTDADDY_LANDING_DIR names a landing checkout, on the website's privacy page,
// which says "this website" for "the website" and carries the same "Last reviewed" date. The words are the owner's to approve
// and to change, and this test changes with them.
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
/** The paragraph on Cloudflare Web Analytics that follows it, every word of it, from Cloudflare's own account of it. */
const analytics = (website: "the website" | "this website"): string =>
  [
    `We also use Cloudflare Web Analytics, which counts visits to ${website} and measures how quickly its pages load.`,
    `A script on ${website}'s pages reports the address of the page you are on and of the page that linked you to it,`,
    "when the page loaded and how it performed (such as how quickly it appeared, how much its content moved about and",
    "how quickly it responded to you), and an ID made in your browser for that one page view. Cloudflare also records",
    "the country you visited from and your browser, operating system and type of device. The script sets no cookies",
    "and stores nothing in your browser. Web Analytics does not record the part of an address after a question mark,",
    "and it does not keep your IP address: it receives it with each report, as with any request, and discards it at",
    "the Cloudflare data centre nearest to you. Cloudflare does not follow you from one website to another. It keeps",
    "every report for 7 days and about a tenth of them after that, and we can look at them for six months.",
  ].join(" ");
/** The paragraph on signing in that follows that one, every word of it. */
const SIGNING_IN = [
  "Signing in does use cookies. The sign-in page the app opens in your browser, and your account page, set them as",
  "soon as they open, even if you do not go on to sign in; the pricing page sets them only once it loads Clerk, as",
  "described below. Some are set by Clerk, our sign-in provider: they keep that browser signed in and let Clerk",
  "check that the sign-in is still valid; the longest of them are set to last ten years, though your browser may end",
  "them sooner. The others are set by Cloudflare, which Clerk uses to protect its sign-in service from automated",
  "traffic and from too many requests; they end after 30 minutes without use, or when you close the browser. These",
  "cookies are needed to sign you in and to keep signing in secure, and none of them is used for analytics or",
  "advertising.",
].join(" ");
/** What the table of who processes your data says Clerk handles, and what it adds for Cloudflare. */
const CLERK_HANDLES = [
  "sign-in, email address and display name, and for each sign-in its IP address, approximate location, browser and",
  "type of device",
].join(" ");
const CLOUDFLARE_MEASURES = "measuring visits to it (Cloudflare Web Analytics)";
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
/** What a service handles, from PRIVACY.txt's list of who processes your data: without the dash, the name or the full stop. */
const appRow = (text: string, service: string): string | undefined =>
  appParagraphs(text)
    .find((line) => line.startsWith(`- ${service}: `))
    ?.slice(`- ${service}: `.length)
    .replace(/\.$/, "");
/** The same from the page's table, whose cells start with a capital letter. */
const siteRow = (html: string, service: string): string | undefined => {
  const cell = new RegExp(`<tr><td>${literal(service)}</td><td>([^<]*)</td></tr>`).exec(html)?.[1];
  return cell === undefined ? undefined : cell.charAt(0).toLowerCase() + cell.slice(1);
};
/** The "Last reviewed" date at the top of each. */
const appDate = (text: string): string | undefined =>
  /^Last reviewed (\d{1,2} [A-Z][a-z]+ \d{4})\./m.exec(text)?.[1];
const siteDate = (html: string): string | undefined =>
  /<p class="eyebrow">Last reviewed (\d{1,2} [A-Z][a-z]+ \d{4})<\/p>/.exec(html)?.[1];

describe("the privacy documents on the cookies of signing in, what Clerk keeps and Cloudflare Web Analytics", () => {
  it("PRIVACY.txt says what Clerk keeps about each sign-in, in the item on your account", () => {
    const [account] = after(appParagraphs(readFileSync(APP, "utf8")), "Your account", 1);
    expect(account).toMatch(startsWith(CLERK_KEEPS));
  });

  it("PRIVACY.txt says browsing sets no cookies, then what Cloudflare Web Analytics records, then that signing in does", () => {
    const text = readFileSync(APP, "utf8");
    const [website, webAnalytics, signingIn] = after(appParagraphs(text), "The website", 3);
    expect(website).toMatch(startsWith(browsing("the website")));
    expect(webAnalytics).toBe(analytics("the website"));
    expect(signingIn).toBe(SIGNING_IN);
    expect(text).not.toMatch(NO_COOKIES_AT_ALL);
  });

  it("PRIVACY.txt's list of who processes your data says what Clerk keeps and that Cloudflare measures visits", () => {
    const text = readFileSync(APP, "utf8");
    expect(appRow(text, "Clerk")).toBe(CLERK_HANDLES);
    expect(appRow(text, "Cloudflare")).toContain(CLOUDFLARE_MEASURES);
  });

  describe.skipIf(!NAMED_LANDING)("the website's privacy page (ARTDADDY_LANDING_DIR)", () => {
    it("says the same, with this website for the website", () => {
      const html = readFileSync(SITE, "utf8");
      const paragraphs = siteParagraphs(html);
      expect(paragraphs.filter((p) => startsWith(CLERK_KEEPS).test(p))).toHaveLength(1);
      const website = paragraphs.findIndex((p) => startsWith(browsing("this website")).test(p));
      expect(website).toBeGreaterThanOrEqual(0);
      expect(paragraphs[website + 1]).toBe(analytics("this website"));
      expect(paragraphs[website + 2]).toBe(SIGNING_IN);
      expect(paragraphs.join("\n")).not.toMatch(NO_COOKIES_AT_ALL);
      expect(siteRow(html, "Clerk")).toBe(CLERK_HANDLES);
      expect(siteRow(html, "Cloudflare")).toContain(CLOUDFLARE_MEASURES);
    });

    it("carries the date PRIVACY.txt does", () => {
      const date = appDate(readFileSync(APP, "utf8"));
      expect(date, "PRIVACY.txt says when it was last reviewed").toBeDefined();
      expect(siteDate(readFileSync(SITE, "utf8"))).toBe(date);
    });
  });
});

function literal(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
