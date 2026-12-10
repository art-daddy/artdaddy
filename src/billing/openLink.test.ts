import { afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  platform: { name: "tauri" as "tauri" | "web" },
  invoke: vi.fn(),
}));

vi.mock("../platform", () => ({ platform: mocks.platform }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke }));

import { RULE_PAGES, openBillingLink } from "./openLink";

afterEach(() => {
  mocks.platform.name = "tauri";
  mocks.invoke.mockReset();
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
