// The words the model reads about a linked file that is gone (UJ-014). The conformance test walks
// every tool through them; these pin what the words must and must not say.
import { afterEach, describe, expect, it, vi } from "vitest";

import { clearUsage, CreditLimitError, refreshUsage } from "../api/usage";
import { isExpected } from "../lib/errors";
import { samples } from "../test/billingKit";
import { SAVED_NO_GRANT_REFUSAL } from "../test/savedRefusals";
import { failedPlacementMessage, MediaOfflineError, offlineRefMessage } from "./refState";
import { transcriptionFailureText } from "./transcribe";

const GONE = { id: "media_gone", path: "D:/Downloads/iCloud Fotos/New Jeans.mp3" };

describe("offlineRefMessage", () => {
  it("names the file as the library knows it, says what to do, and keeps the ref", () => {
    const msg = offlineRefMessage({ ...GONE, filename: "Interview take 3.mp3" });
    expect(msg).toMatch(/^'Interview take 3\.mp3' is offline/);
    expect(msg).toContain("Relink\u2026");
    expect(msg).toContain("'media_gone' is correct");
  });

  // An import by path records no filename on older rows: the name comes from the file, and the
  // user's own folder layout never reaches the model.
  it("without a filename, names the file by its path's last part, never its folders", () => {
    for (const path of [GONE.path, "D:\\Downloads\\iCloud Fotos\\New Jeans.mp3"]) {
      const msg = offlineRefMessage({ id: "media_gone", path });
      expect(msg).toMatch(/^'New Jeans\.mp3' is offline/);
      expect(msg).not.toMatch(/iCloud Fotos|Downloads/);
    }
    expect(offlineRefMessage({ id: "media_gone", path: "" })).toMatch(/^'media_gone' is offline/);
  });
});

describe("MediaOfflineError", () => {
  // The user's to fix, so it is a handled outcome: never reported as a crash.
  it("is expected, and carries the same words", () => {
    const e = new MediaOfflineError(GONE);
    expect(isExpected(e)).toBe(true);
    expect(e.message).toBe(offlineRefMessage(GONE));
  });
});

describe("transcriptionFailureText", () => {
  it("keeps our own error whole, however long, since it leads with what happened", () => {
    const e = new MediaOfflineError({ ...GONE, filename: `${"long name ".repeat(30)}.mp3` });
    expect(e.message.length).toBeGreaterThan(300);
    expect(transcriptionFailureText(e)).toBe(e.message);
  });

  // A subprocess puts its reason last: the head of its output is noise.
  it("keeps the TAIL of anything else", () => {
    const text = `${"progress ".repeat(60)}exit code 0xC0000135`;
    const out = transcriptionFailureText(new Error(text));
    expect(out).toHaveLength(200);
    expect(out.endsWith("exit code 0xC0000135")).toBe(true);
    expect(transcriptionFailureText("short")).toBe("short");
  });
});

// A ref whose generation was refused for credits (art-daddy/backlog#797), from the REAL refusal, made under the balance a
// /usage reply set.
describe("failedPlacementMessage", () => {
  afterEach(() => {
    clearUsage();
    vi.unstubAllGlobals();
  });

  async function refusedWhile(reply: Record<string, unknown>, detail: unknown): Promise<string> {
    const usage = { metered: true, used: 500, limit: 500, remaining: 0, over: true, ...reply };
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(JSON.stringify(usage), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          }),
      ),
    );
    await refreshUsage();
    return new CreditLimitError(detail).message;
  }

  const NEEDS_MORE = { used: 460, limit: 500, remaining: 40, requested: 200, scope: "user" };
  const KEEP_AS_IT_WAS = (why?: string) =>
    `'gen_1' failed to generate${why ? `: ${why}` : ""}, so it cannot be placed. Generate it again or use different media — do not retry this ref.`;

  it("where paid plans are open, the refusal's own sentences follow the ref's, and nothing says to generate it again", async () => {
    const plans = { billing: "live", pause_scope: "user" };
    const refusals = [
      await refusedWhile(plans, { used: 500, limit: 500 }),
      await refusedWhile(
        { ...plans, used: 120, remaining: 380, pause_scope: "global" },
        { scope: "global" },
      ),
      await refusedWhile(
        samples.usage_no_free_credits_device_claimed,
        (samples.refused_402_no_free_credits_device_claimed.body as { detail: unknown }).detail,
      ),
      await refusedWhile({ ...plans, used: 460, remaining: 40, over: false }, NEEDS_MORE),
    ];
    for (const why of refusals) {
      const text = failedPlacementMessage("gen_1", why);
      expect(text, why).toMatch(/^'gen_1' failed to generate, so it cannot be placed\. \S/);
      expect(text, why).toContain(why);
      expect(text, why).toMatch(/Do NOT retry/);
      expect(text, why).not.toMatch(/[.!?]\s*,|Generate it again/);
    }
  });

  it("a refusal written while billing was off joins the same way; any other failure reads as it always did", async () => {
    const off = { pause_scope: "user" };
    const refusals = [
      await refusedWhile(off, { used: 500, limit: 500 }),
      await refusedWhile({ ...off, used: 460, remaining: 40, over: false }, NEEDS_MORE),
      await refusedWhile({ used: 120, remaining: 380, pause_scope: "global" }, { scope: "global" }),
    ];
    for (const why of refusals) {
      const text = failedPlacementMessage("gen_1", why);
      expect(text, why).toMatch(/^'gen_1' failed to generate, so it cannot be placed\. \S/);
      // The whole refusal, its first word a capital as the second sentence ("the credit limit is reached" on its own).
      expect(text, why).toContain(why.replace(/^\[[a-z_:]+\] /, "").slice(1));
      expect(text, why).toMatch(/Do NOT retry/);
      expect(text, why).not.toMatch(/[.!?]\s*,|Generate it again/);
      expect(text.replace(/\[[a-z_:]+\] /g, ""), why).not.toMatch(/[.!?]\s+[a-z]/);
    }
    for (const why of [
      "the provider returned nothing for this one — usually a content filter",
      undefined,
    ])
      expect(failedPlacementMessage("gen_1", why)).toBe(KEEP_AS_IT_WAS(why));
  });

  // A ref whose refusal an earlier build saved (src/test/savedRefusals.ts) is still a refusal: its own "Do NOT retry" is
  // never followed by an offer to generate it again.
  it("a refusal saved with the marker an earlier build wrote joins the same way", () => {
    const text = failedPlacementMessage("gen_1", SAVED_NO_GRANT_REFUSAL);
    expect(text).toBe(
      `'gen_1' failed to generate, so it cannot be placed. ${SAVED_NO_GRANT_REFUSAL}`,
    );
    expect(text).toMatch(/Do NOT retry/);
    expect(text).not.toMatch(/[.!?]\s*,|Generate it again/);
  });
});
