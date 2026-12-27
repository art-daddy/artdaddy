// The person's branding switches are kept per account on this computer (art-daddy/backlog#12): on until turned off, one account's choice
// never another's, kept across a restart, and anything unreadable read as on (the full branding).
import { afterEach, describe, expect, it, vi } from "vitest";

import { brandingSwitchesFor, switchesFor, useBrandingSwitches } from "./brandingSwitches";

const KEY = "artdaddy:export-branding";

afterEach(() => {
  localStorage.removeItem(KEY);
  useBrandingSwitches.setState({ saved: {} });
});

describe("the branding switches", () => {
  it("are both on for an account that never turned one off", () => {
    expect(brandingSwitchesFor("user_a")).toEqual({ watermark: true, endCard: true });
  });

  it("keep one account's choice for that account alone, and across a restart", async () => {
    useBrandingSwitches.getState().set("user_a", { watermark: false });
    useBrandingSwitches.getState().set("user_a", { endCard: false });
    useBrandingSwitches.getState().set("user_a", { watermark: true });
    expect(brandingSwitchesFor("user_a")).toEqual({ watermark: true, endCard: false });
    expect(brandingSwitchesFor("user_b")).toEqual({ watermark: true, endCard: true });

    vi.resetModules();
    const fresh = await import("./brandingSwitches");
    expect(fresh.brandingSwitchesFor("user_a")).toEqual({ watermark: true, endCard: false });
    expect(fresh.brandingSwitchesFor("user_b")).toEqual({ watermark: true, endCard: true });
  });

  it("reads anything it cannot understand as on", async () => {
    for (const raw of ["not json", "[1]", '"x"', "null", '{"user_a":"off"}', '{"user_a":null}']) {
      localStorage.setItem(KEY, raw);
      vi.resetModules();
      const fresh = await import("./brandingSwitches");
      expect(fresh.brandingSwitchesFor("user_a"), raw).toEqual({ watermark: true, endCard: true });
    }
    expect(
      switchesFor({ user_a: { watermark: 0 as never, endCard: "false" as never } }, "user_a"),
    ).toEqual({
      watermark: true,
      endCard: true,
    });
    for (const name of ["__proto__", "constructor", "toString"])
      expect(switchesFor({}, name), name).toEqual({ watermark: true, endCard: true });
  });
});
