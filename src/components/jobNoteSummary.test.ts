import { describe, expect, it, vi } from "vitest";
import { jobNoteSummary } from "./jobNoteSummary";
import { clearUsage, CreditLimitError, refreshUsage } from "../api/usage";
import { jobWakePrompt } from "../store/chat";
import type { SettledJob } from "../store/jobNotes";
import { samples } from "../test/billingKit";
import { SAVED_NO_GRANT_REFUSAL } from "../test/savedRefusals";

const job = (over: Partial<SettledJob> = {}): SettledJob => ({
  id: "j1",
  tool: "generate_image",
  label: "an image",
  status: "done",
  startedBy: "chat",
  media_refs: ["media_gen_abc"],
  ...over,
});

describe("job note summary", () => {
  // Driven by the REAL prompt builder, so a change to the wake text cannot leave this
  // reading a shape nothing produces.
  it("reduces a ready job to one human line", () => {
    expect(jobNoteSummary(jobWakePrompt([job()]))).toBe("an image ready");
  });

  it("never shows the model-facing instructions", () => {
    const out = jobNoteSummary(jobWakePrompt([job()]));
    expect(out).not.toMatch(/costs money/i);
    expect(out).not.toMatch(/Continue what you were doing/i);
    expect(out).not.toContain("media_gen_abc");
  });

  it("joins several ready jobs", () => {
    const out = jobNoteSummary(
      jobWakePrompt([job(), job({ id: "j2", label: "a bed" }), job({ id: "j3", label: "a clip" })]),
    );
    expect(out).toBe("an image, a bed and a clip ready");
  });

  it("reports a failure with its reason", () => {
    const out = jobNoteSummary(
      jobWakePrompt([job({ status: "failed", error: "content filter", media_refs: undefined })]),
    );
    expect(out).toBe("an image failed — content filter");
  });

  // The failure text was written for the MODEL ("Do NOT retry ... and stop"); a person needs
  // the reason, and the button ChatView puts beside it.
  it("reports running out of credits as that, not as the model's instructions", () => {
    const error = new CreditLimitError({ used: 500, limit: 500 }).message;
    const out = jobNoteSummary(
      jobWakePrompt([job({ status: "failed", error, media_refs: undefined })]),
    );
    expect(out).toBe("an image failed — out of credits");
  });

  // A job's refusal an earlier build saved (src/test/savedRefusals.ts) still reads as out of credits, never as the words
  // it told the agent to say.
  it("reports a refusal saved with the marker an earlier build wrote as out of credits", () => {
    const out = jobNoteSummary(
      jobWakePrompt([
        job({ status: "failed", error: SAVED_NO_GRANT_REFUSAL, media_refs: undefined }),
      ]),
    );
    expect(out).toBe("an image failed — out of credits");
  });

  // A failure for credits is the case its refusal was written for: where paid plans were open the credit limit, free AI
  // paused for everyone (art-daddy/backlog#612), or out of credits for an account the server gives no free credits, which
  // reached no limit (#800). Each from the REAL error made under the balance a /usage reply set, and none of them changes
  // with the balance of the moment (#798). Every other failure reads as it always did; billing off is the test above.
  it("says a failure for credits as the case it was refused for, and nothing else changes", async () => {
    const balance = async (reply: Record<string, unknown>) => {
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
    };
    const refusedWhile = async (reply: Record<string, unknown>, detail: unknown) => {
      await balance(reply);
      return new CreditLimitError(detail).message;
    };
    try {
      const failed = (id: string, label: string, error: string) =>
        job({ id, label, status: "failed", error, media_refs: undefined });
      const wake = jobWakePrompt([
        failed(
          "j1",
          "an image",
          await refusedWhile(
            { billing: "live", used: 120, remaining: 380, pause_scope: "global" },
            { scope: "global", used: 9000, limit: 9000 },
          ),
        ),
        failed("j2", "a clip", await refusedWhile({ billing: "live" }, { used: 500, limit: 500 })),
        failed(
          "j3",
          "a video",
          await refusedWhile(
            samples.usage_no_free_credits_device_claimed,
            (samples.refused_402_no_free_credits_device_claimed.body as { detail: unknown }).detail,
          ),
        ),
        failed("j4", "a song", "nope"),
        job({ id: "j5", label: "a bed" }),
      ]);
      const said =
        "a bed ready · an image failed — Free AI is paused for everyone right now · a clip failed — credit limit " +
        "reached · a video failed — out of credits · a song failed — nope";
      expect(jobNoteSummary(wake)).toBe(said);
      // The pause for everyone ends; the note was written before, and keeps its words.
      await balance({ billing: "live", used: 120, limit: 500, remaining: 380, over: false });
      expect(jobNoteSummary(wake)).toBe(said);
    } finally {
      clearUsage();
      vi.unstubAllGlobals();
    }
  });

  // One request that needs more credits than are left, where paid plans are open (art-daddy/backlog#612): the agent is
  // told the words to say, and the person reads those words, never the instructions around them. With billing off the
  // line is what it always was.
  it("shows a request that needs more credits than are left as the words the agent says, where plans are open", async () => {
    const refusal = { scope: "user", used: 460, limit: 500, remaining: 40, requested: 200 };
    const wakeFor = (error: string) =>
      jobWakePrompt([
        job({ label: "a video", status: "failed", error, media_refs: undefined }),
        job({ id: "j2", label: "a bed" }),
      ]);
    const offWake = wakeFor(new CreditLimitError(refusal).message);
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              metered: true,
              used: 460,
              limit: 500,
              remaining: 40,
              over: false,
              billing: "live",
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
      ),
    );
    try {
      await refreshUsage();
      const out = jobNoteSummary(wakeFor(new CreditLimitError(refusal).message));
      expect(out).toBe(
        "a bed ready · a video failed — You don't have enough credits for this: it needs up to 200 and you have 40 " +
          "left. You can get more on the Plans & credits screen in ArtDaddy, or see plans and prices at " +
          "https://artdaddy.app/pricing",
      );
      expect(out).not.toMatch(/tell the user|do not retry|credit limit/i);
    } finally {
      clearUsage();
      vi.unstubAllGlobals();
    }
    expect(jobNoteSummary(offWake)).toBe(
      `a bed ready · a video failed — ${new CreditLimitError(refusal).message}`,
    );
  });

  it("shows ready and failed together", () => {
    const out = jobNoteSummary(
      jobWakePrompt([
        job(),
        job({ id: "j2", label: "a clip", status: "failed", error: "nope", media_refs: undefined }),
      ]),
    );
    expect(out).toBe("an image ready · a clip failed — nope");
  });

  it("degrades to a plain line rather than showing nothing", () => {
    expect(jobNoteSummary("something unparseable")).toBe("Background work finished");
  });

  // The words of files the assistant was told were not ready, in the prompt the wake really sends.
  it("reduces the words of files to one human line, without the file ids", () => {
    const words = job({
      id: "w1",
      tool: "inspect_media",
      kind: "words",
      label: "the words of 3 files",
      media_refs: ["m_12", "m_13", "m_14"],
    });
    const out = jobNoteSummary(jobWakePrompt([words]));
    expect(out).toBe("the words of 3 files ready");
    expect(out).not.toContain("m_12");
    expect(out).not.toMatch(/Continue what you were doing/i);
  });

  it("shows the words of files beside an export that finished with them", () => {
    const words = job({
      id: "w1",
      tool: "inspect_media",
      kind: "words",
      label: "the words of 2 files",
      media_refs: ["m_1", "m_2"],
    });
    const out = jobNoteSummary(jobWakePrompt([job(), words]));
    expect(out).toBe("an image and the words of 2 files ready");
  });

  // A failed export's wake ends with its failure code, for the model; the line a person reads is the sentence.
  it("shows a failed export as the app's sentence, without the failure code the model is given", () => {
    const sentence = "Your PC ran short of memory. Close other programs and try again.";
    const wake = jobWakePrompt([
      job({
        tool: "export",
        label: "the export long.mp4",
        status: "failed",
        error: "native render failed: render memory floor crossed",
        failure: sentence,
        failure_code: "memory_limit",
        media_refs: undefined,
      }),
    ]);
    expect(wake).toContain("(failure_code: memory_limit)");
    expect(jobNoteSummary(wake)).toBe(`the export long.mp4 failed — ${sentence}`);
  });
});
