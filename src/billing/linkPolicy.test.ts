// The billing link rule, as the page applies it (and the only check a browser build has). The desktop applies the same
// rule in Rust (src-tauri/src/billing_links.rs); both run the one table of cases in ./billingLinks.cases.json, so a
// case added there is judged on both sides. Beyond the table: a host poisoned anywhere is refused, a link the rule
// accepts is read the same way by the browser's own URL parser (nothing it lets through means two things), and links
// the server really hands out, with any ordinary path, are never refused.
import fc from "fast-check";
import { describe, expect, it } from "vitest";

import cases from "./billingLinks.cases.json";
import { MAX_BILLING_LINK_LENGTH, isBillingLink } from "./linkPolicy";

describe("the billing link rule", () => {
  it("judges the shared table exactly as the desktop does", () => {
    expect(cases.allowed.length).toBeGreaterThanOrEqual(10);
    expect(cases.refused.length).toBeGreaterThanOrEqual(40);
    for (const url of cases.allowed) expect(isBillingLink(url), JSON.stringify(url)).toBe(true);
    for (const url of cases.refused) expect(isBillingLink(url), JSON.stringify(url)).toBe(false);
  });

  it("refuses a character a browser could read differently, put anywhere in an allowed host", () => {
    const poison = ["\\", "@", ":", " ", "\t", "\n", "\r", "\0", "%", "[", "]", "é"];
    for (const url of cases.allowed) {
      const start = "https://".length;
      const cut = url.slice(start).search(/[/?#]/);
      const end = cut === -1 ? url.length : start + cut;
      for (let at = start; at < end; at++) {
        for (const p of poison) {
          const mutated = `${url.slice(0, at)}${p}${url.slice(at)}`;
          expect(isBillingLink(mutated), JSON.stringify(mutated)).toBe(false);
        }
      }
    }
  });

  it("refuses an overlong link, and not the longest allowed one", () => {
    const head = "https://checkout.dodopayments.com/";
    const longest = head + "a".repeat(MAX_BILLING_LINK_LENGTH - head.length);
    expect(isBillingLink(longest)).toBe(true);
    expect(isBillingLink(`${longest}a`)).toBe(false);
  });

  it("whatever it accepts, the browser reads as the same host with no credentials and no port (fuzz)", () => {
    const pieces = fc.constantFrom(
      "https://",
      "http://",
      "checkout.",
      "test.",
      "dodopayments.com",
      "artdaddy.app",
      "evil.com",
      "/",
      "?",
      "#",
      "@",
      ":",
      "\\",
      ".",
      "-",
      "%2f",
      "pricing",
      "x",
      " ",
      "\t",
    );
    fc.assert(
      fc.property(fc.array(pieces, { maxLength: 12 }), (parts) => {
        const url = parts.join("");
        if (!isBillingLink(url)) return;
        const parsed = new URL(url);
        expect(parsed.protocol).toBe("https:");
        expect(parsed.username).toBe("");
        expect(parsed.password).toBe("");
        expect(parsed.port).toBe("");
        expect(
          parsed.hostname === "artdaddy.app" ||
            parsed.hostname === "dodopayments.com" ||
            parsed.hostname.endsWith(".dodopayments.com"),
          url,
        ).toBe(true);
        expect(url.slice("https://".length).startsWith(parsed.hostname)).toBe(true);
      }),
      { numRuns: 3000 },
    );
  });

  it("never refuses a page the provider really hands out, whatever ordinary path it has", () => {
    const hosts = fc.constantFrom(
      "checkout.dodopayments.com",
      "test.checkout.dodopayments.com",
      "customer.dodopayments.com",
      "test.customer.dodopayments.com",
    );
    const path = fc.stringMatching(/^[A-Za-z0-9_\-./=&?#~%]{0,200}$/);
    fc.assert(
      fc.property(hosts, path, (host, rest) => {
        expect(isBillingLink(`https://${host}/${rest}`)).toBe(true);
      }),
      { numRuns: 500 },
    );
  });
});
