// Opening a billing page: only a page the billing link rule allows (./linkPolicy.ts, the same rule as the desktop's),
// on every platform, and only while billing is open under the grant it was asked under, checked last, after the
// desktop command was loaded.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  platform: { name: "tauri" as "tauri" | "web" },
  invoke: vi.fn(),
}));

vi.mock("../platform", () => ({ platform: mocks.platform }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke }));

import { endBilling, grantBilling } from "../test/billingKit";
import { RULE_PAGES, openBillingLink } from "./openLink";

beforeEach(() => {
  grantBilling();
});
afterEach(() => {
  mocks.platform.name = "tauri";
  mocks.invoke.mockReset();
  endBilling();
});

describe("opening a payment page", () => {
  it("on the desktop goes through the command that only opens allow-listed pages", async () => {
    mocks.invoke.mockResolvedValue(undefined);
    expect(await openBillingLink("https://checkout.dodopayments.com/session/abc")).toBe(true);
    expect(mocks.invoke).toHaveBeenCalledWith("open_billing_link", {
      url: "https://checkout.dodopayments.com/session/abc",
    });
  });

  it("says it did NOT open when the desktop refuses (so the screen can tell the person)", async () => {
    mocks.invoke.mockRejectedValue("that link is not allowed");
    expect(await openBillingLink("https://checkout.dodopayments.com/x")).toBe(false);
  });

  it("does not even ask the desktop for a page the rule refuses", async () => {
    expect(await openBillingLink("https://evil.example/")).toBe(false);
    expect(mocks.invoke).not.toHaveBeenCalled();
  });

  it("says it did not open when the command itself cannot be reached", async () => {
    mocks.invoke.mockImplementation(() => {
      throw new Error("ipc unavailable");
    });
    expect(await openBillingLink("https://checkout.dodopayments.com/x")).toBe(false);
  });

  it("in a browser opens a new tab that cannot reach back into the app", async () => {
    mocks.platform.name = "web";
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    expect(await openBillingLink("https://checkout.dodopayments.com/x")).toBe(true);
    expect(open).toHaveBeenCalledWith(
      "https://checkout.dodopayments.com/x",
      "_blank",
      "noopener,noreferrer",
    );
    expect(mocks.invoke).not.toHaveBeenCalled();
  });

  it("in a browser refuses every page the desktop refuses: nothing opens", async () => {
    mocks.platform.name = "web";
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    for (const url of [
      "https://evil.example/",
      "https://checkout.dodopayments.com.evil.com/",
      "https://evil.com\\@checkout.dodopayments.com/",
      "http://checkout.dodopayments.com/",
      "javascript:alert(1)",
      "https://artdaddy.app/auth?code_challenge=x",
    ]) {
      expect(await openBillingLink(url), url).toBe(false);
    }
    expect(open).not.toHaveBeenCalled();
  });

  it("links the rule pages at exact paths on our own site, and only those", () => {
    expect(RULE_PAGES).toEqual({
      pricing: "https://artdaddy.app/pricing",
      terms: "https://artdaddy.app/terms",
      refunds: "https://artdaddy.app/refunds",
    });
  });
});

describe("only while billing is open", () => {
  it("opens nothing, anywhere, once billing has closed", async () => {
    endBilling();
    expect(await openBillingLink("https://checkout.dodopayments.com/x")).toBe(false);
    mocks.platform.name = "web";
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    expect(await openBillingLink(RULE_PAGES.pricing)).toBe(false);
    expect(open).not.toHaveBeenCalled();
    expect(mocks.invoke).not.toHaveBeenCalled();
  });

  it("asks the desktop nothing when billing closed while the command was being loaded", async () => {
    const opening = openBillingLink("https://checkout.dodopayments.com/x");
    endBilling();
    expect(await opening).toBe(false);
    expect(mocks.invoke).not.toHaveBeenCalled();
  });

  it("asks the desktop nothing for work from before billing was opened again (a new grant)", async () => {
    const before = grantBilling();
    const opening = openBillingLink("https://checkout.dodopayments.com/x", before);
    grantBilling();
    expect(await opening).toBe(false);
    expect(mocks.invoke).not.toHaveBeenCalled();
  });
});
