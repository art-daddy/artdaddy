// The link back from the payment page. It is a nudge anything on the computer can send, so what
// matters is what it is NOT: it carries no instruction, and it must not be mistaken for anything else.
// And a request to show billing is billing work: made only while billing is open, kept only while the grant it was
// made under lasts (a sign-out or a change of server drops it), and with billing off not even claimed.
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { endBilling, grantBilling } from "../test/billingKit";
import {
  __resetBillingRequests,
  billingRequestVersion,
  handleBillingLink,
  isBillingReturnUrl,
  requestBillingScreen,
  subscribeBillingRequests,
  takeBillingRequest,
} from "./returnLink";
import type { BillingGrant } from "./session";

let grant: BillingGrant;
beforeEach(() => {
  grant = grantBilling();
});
afterEach(() => {
  __resetBillingRequests();
  endBilling();
});

describe("isBillingReturnUrl", () => {
  it("accepts exactly the return link, with or without a trailing slash", () => {
    expect(isBillingReturnUrl("artdaddy://billing/return")).toBe(true);
    expect(isBillingReturnUrl("artdaddy://billing/return/")).toBe(true);
  });

  it("ignores whatever query or fragment it arrives with (it is never read)", () => {
    expect(isBillingReturnUrl("artdaddy://billing/return?status=succeeded&amount=1")).toBe(true);
    expect(isBillingReturnUrl("artdaddy://billing/return#credits=999999")).toBe(true);
  });

  it("refuses every other destination of our own scheme, including the sign-in callback", () => {
    for (const url of [
      "artdaddy://auth/callback",
      "artdaddy://auth/callback?code=abc",
      "artdaddy://billing",
      "artdaddy://billing/",
      "artdaddy://billing/returns",
      "artdaddy://billing/return/extra",
      "artdaddy://billing//return",
      "artdaddy://billingx/return",
      "artdaddy://billing.evil.example/return",
      "artdaddy://xbilling/return",
      "artdaddy:///billing/return",
      "artdaddy://return/billing",
    ]) {
      expect(isBillingReturnUrl(url), url).toBe(false);
    }
  });

  it("refuses other schemes that merely look alike", () => {
    for (const url of [
      "https://billing/return",
      "https://artdaddy.app/billing/return",
      "artdaddy-evil://billing/return",
      "artdaddyx://billing/return",
      "file://billing/return",
      "javascript:artdaddy://billing/return",
    ]) {
      expect(isBillingReturnUrl(url), url).toBe(false);
    }
  });

  it("refuses credentials smuggled into the authority", () => {
    for (const url of [
      "artdaddy://user@billing/return",
      "artdaddy://user:pass@billing/return",
      "artdaddy://:pass@billing/return",
      "artdaddy://evil.example@billing/return",
    ]) {
      expect(isBillingReturnUrl(url), url).toBe(false);
    }
  });

  it("refuses a port in the authority", () => {
    for (const url of ["artdaddy://billing:8080/return", "artdaddy://billing:1/return"]) {
      expect(isBillingReturnUrl(url), url).toBe(false);
    }
  });

  it("refuses anything that is not a URL at all, without throwing", () => {
    for (const url of ["", " ", "billing/return", "not a url", "artdaddy:", "://", "\u0000"]) {
      expect(isBillingReturnUrl(url), JSON.stringify(url)).toBe(false);
    }
  });

  it("never throws, and a URL of any other shape never counts (property)", () => {
    fc.assert(
      fc.property(fc.string(), (s) => {
        const answer = isBillingReturnUrl(s);
        if (answer) expect(new URL(s).host).toBe("billing");
      }),
      { numRuns: 500 },
    );
    fc.assert(
      fc.property(fc.webUrl(), (url) => {
        expect(isBillingReturnUrl(url)).toBe(false);
      }),
      { numRuns: 200 },
    );
  });

  it("stays true however much query or fragment follows, and false for any extra path (property)", () => {
    fc.assert(
      fc.property(fc.string({ unit: "grapheme-ascii" }), (tail) => {
        const clean = tail.replace(/[?#]/g, "");
        expect(isBillingReturnUrl(`artdaddy://billing/return?${clean}`)).toBe(true);
        expect(isBillingReturnUrl(`artdaddy://billing/return#${clean}`)).toBe(true);
      }),
    );
    fc.assert(
      fc.property(fc.stringMatching(/^[a-z0-9]{1,12}$/), (segment) => {
        expect(isBillingReturnUrl(`artdaddy://billing/return/${segment}`)).toBe(false);
        expect(isBillingReturnUrl(`artdaddy://billing/${segment}`)).toBe(segment === "return");
      }),
    );
  });
});

describe("handling a link", () => {
  it("makes a request for the return link and says it was handled", () => {
    expect(handleBillingLink("artdaddy://billing/return")).toBe(true);
    expect(takeBillingRequest()).toEqual({ version: 1, kind: "return", grant });
  });

  it("leaves every other link alone, so the sign-in handler still gets its own", () => {
    for (const url of ["artdaddy://auth/callback?code=abc", "https://example.com", "garbage"]) {
      expect(handleBillingLink(url), url).toBe(false);
    }
    expect(billingRequestVersion()).toBe(0);
  });

  it("trusts nothing the link carries: the same request comes from any query", () => {
    handleBillingLink("artdaddy://billing/return?status=succeeded&credits=1000000");
    expect(takeBillingRequest()).toEqual({ version: 1, kind: "return", grant });
  });

  it("with billing off does not even claim the return link: it goes where it always went, and nothing is kept", () => {
    endBilling();
    expect(handleBillingLink("artdaddy://billing/return")).toBe(false);
    expect(billingRequestVersion()).toBe(0);
    grantBilling();
    expect(takeBillingRequest()).toBeNull();
  });
});

describe("the request, acted on once", () => {
  it("is taken once: a screen that mounts again cannot replay it", () => {
    requestBillingScreen("return");
    expect(takeBillingRequest()).toMatchObject({ version: 1, kind: "return" });
    expect(takeBillingRequest()).toBeNull();
    expect(takeBillingRequest()).toBeNull();
  });

  it("is nothing when nobody asked", () => {
    expect(takeBillingRequest()).toBeNull();
  });

  it("gives a second request after the first was taken, and only the latest if two arrive together", () => {
    requestBillingScreen("open");
    requestBillingScreen("return");
    expect(takeBillingRequest()).toMatchObject({ version: 2, kind: "return" });
    requestBillingScreen("open");
    expect(takeBillingRequest()).toMatchObject({ version: 3, kind: "open" });
  });

  it("tells every listener, and stops telling one that has gone", () => {
    const a = vi.fn();
    const b = vi.fn();
    const offA = subscribeBillingRequests(a);
    subscribeBillingRequests(b);
    requestBillingScreen();
    offA();
    requestBillingScreen();
    expect(a).toHaveBeenCalledTimes(1);
    expect(b).toHaveBeenCalledTimes(2);
  });

  it("a listener that unsubscribes while being told does not break the others", () => {
    const calls: string[] = [];
    const off = subscribeBillingRequests(() => {
      calls.push("first");
      off();
    });
    subscribeBillingRequests(() => calls.push("second"));
    requestBillingScreen();
    expect(calls).toEqual(["first", "second"]);
  });
});

describe("the request belongs to the grant it was made under", () => {
  it("is not made while billing is off", () => {
    endBilling();
    expect(requestBillingScreen("open")).toBe(false);
    expect(billingRequestVersion()).toBe(0);
  });

  it("is dropped, and the listeners told, the moment billing ends (a sign-out, a change of server)", () => {
    const told = vi.fn();
    subscribeBillingRequests(told);
    requestBillingScreen("return");
    endBilling();
    expect(told).toHaveBeenCalledTimes(2);
    expect(billingRequestVersion()).toBe(0);
    grantBilling();
    expect(takeBillingRequest()).toBeNull();
  });

  it("is never acted on under a newer grant (billing closed and opened again)", () => {
    requestBillingScreen("open");
    grantBilling();
    expect(takeBillingRequest()).toBeNull();
  });
});
