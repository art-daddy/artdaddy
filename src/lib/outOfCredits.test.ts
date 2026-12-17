import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";

import { clearUsage, CreditLimitError, refreshUsage } from "../api/usage";
import { samples } from "../test/billingKit";
import { ClientToolRegistry } from "../tools/registry";
import {
  CREDIT_LIMIT_REACHED,
  CREDITS_PAUSED,
  FREE_AI_PAUSED,
  isOutOfCredits,
  markOutOfCredits,
  OUT_OF_CREDITS,
  outOfCreditsHeadline,
  type CreditRefusalCase,
} from "./outOfCredits";

const CASES: Array<CreditRefusalCase | undefined> = [undefined, "limit", "paused", "no_grant"];
const noMarker = fc.string().filter((s) => !s.includes("[credit_limit"));

describe("isOutOfCredits", () => {
  // Every hop between the 402 and the screen wraps the message in more text: the registry
  // prefixes the tool name, the loop stringifies the throw, the wake prompt adds the job label.
  it("still recognises a marked message however much text is wrapped around it", () => {
    fc.assert(
      fc.property(
        fc.string(),
        fc.string(),
        fc.string(),
        fc.constantFrom(...CASES),
        (before, body, after, refusal) =>
          isOutOfCredits(before + markOutOfCredits(body, refusal) + after),
      ),
    );
  });

  // The failure direction: the offer must not spread to errors more credits cannot fix,
  // including ones that merely mention credit.
  it.each([
    "Your credit card was declined",
    "the credit limit is reached, so no paid call can succeed right now",
    "Couldn't reach the server. Check your connection and try again.",
    "the provider returned nothing for this one — usually a content filter",
    "credit_limit",
    "[credit_limit:other] made up",
    "",
  ])("does not call %j out of credits", (text) => {
    expect(isOutOfCredits(text)).toBe(false);
    expect(outOfCreditsHeadline(text)).toBeNull();
  });

  it("ignores anything that is not text", () => {
    for (const v of [undefined, null, 0, {}, ["[credit_limit]"]]) {
      expect(isOutOfCredits(v)).toBe(false);
    }
  });

  it("recognises both sentences a person can be shown", () => {
    expect(isOutOfCredits(OUT_OF_CREDITS)).toBe(true);
    expect(isOutOfCredits(CREDITS_PAUSED)).toBe(true);
  });
});

describe("the real error through the real boundaries", () => {
  it("survives the tool registry, which turns every throw into text", async () => {
    const reg = new ClientToolRegistry().register("generate_image", () => {
      throw new CreditLimitError({ used: 500, limit: 500 });
    });
    const out = (await reg.run("generate_image", {})) as { ok: boolean; error: string };
    expect(out.ok).toBe(false);
    expect(isOutOfCredits(out.error)).toBe(true);
  });

  it("survives String(), which is how the agent loop flattens a throw", () => {
    expect(isOutOfCredits(String(new CreditLimitError(null)))).toBe(true);
  });

  it("is recognised from what a person is told, for either scope", () => {
    expect(isOutOfCredits(new CreditLimitError({ scope: "user" }).userMessage)).toBe(true);
    expect(isOutOfCredits(new CreditLimitError({ scope: "global" }).userMessage)).toBe(true);
  });
});

// A card or note shown later says the case its refusal was written for, never the balance of the moment
// (art-daddy/backlog#798): from the REAL error, made under the balance a /usage reply set.
describe("the headline of a refusal already written", () => {
  afterEach(() => {
    clearUsage();
    vi.unstubAllGlobals();
  });

  async function refusedWhile(reply: Record<string, unknown>, detail: unknown): Promise<string> {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              metered: true,
              used: 500,
              limit: 500,
              remaining: 0,
              over: true,
              pause_scope: "user",
              ...reply,
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
      ),
    );
    await refreshUsage();
    return new CreditLimitError(detail).message;
  }

  it("is the case it was refused for: the limit, the pause for everyone, no free credits, or billing off", async () => {
    const paused = { used: 120, remaining: 380, pause_scope: "global" };
    const written: Array<[string, string]> = [
      [await refusedWhile({ billing: "live", ...paused }, { scope: "global" }), FREE_AI_PAUSED],
      [await refusedWhile({ billing: "live" }, { used: 500, limit: 500 }), CREDIT_LIMIT_REACHED],
      [
        await refusedWhile(
          samples.usage_no_free_credits_grants_paused,
          (samples.refused_402_no_free_credits_grants_paused.body as { detail: unknown }).detail,
        ),
        OUT_OF_CREDITS,
      ],
      // Billing off: what every surface said then, for either scope.
      [await refusedWhile({}, { used: 500, limit: 500 }), OUT_OF_CREDITS],
      [await refusedWhile(paused, { scope: "global" }), OUT_OF_CREDITS],
    ];
    for (const [text, headline] of written) {
      expect(outOfCreditsHeadline(text), text).toBe(headline);
      expect(outOfCreditsHeadline(`- an image FAILED: ${text}`), text).toBe(headline);
    }
  });

  it("finds the case however much text is wrapped around the marker", () => {
    const headline = {
      limit: CREDIT_LIMIT_REACHED,
      paused: FREE_AI_PAUSED,
      no_grant: OUT_OF_CREDITS,
    };
    fc.assert(
      fc.property(
        noMarker,
        fc.string(),
        noMarker,
        fc.constantFrom(...CASES),
        (before, body, after, refusal) =>
          outOfCreditsHeadline(before + markOutOfCredits(body, refusal) + after) ===
          (refusal ? headline[refusal] : OUT_OF_CREDITS),
      ),
    );
  });
});
