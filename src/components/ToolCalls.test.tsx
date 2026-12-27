import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { callAiProxy } from "../api/ai";
import { creditWallFromBody } from "../api/creditWall";
import { rateLimitConfig } from "../api/http";
import { identityEpoch } from "../api/identity";
import { clearUsage, CreditLimitError, getUsage, refreshUsage } from "../api/usage";
import { __resetBillingRequests, takeBillingRequest } from "../billing/returnLink";
import { useBilling } from "../billing/store";
import { DISCORD_URL } from "../lib/community";
import { PLANS_SCREEN } from "../lib/outOfCredits";
import { mapRequests } from "../store/chatTranscript";
import { resetLiveWait, useLiveWait } from "../store/liveWait";
import { samples, STATE_SUBSCRIBED, stateOf } from "../test/billingKit";
import { SAVED_NO_GRANT_REFUSAL } from "../test/savedRefusals";
import { importingRefMessage, MediaOfflineError, offlineRefMessage } from "../tools/refState";
import { ClientToolRegistry } from "../tools/registry";
import ToolCalls from "./ToolCalls";
import { buildRows, summarizeCall, type SummaryContext, type ToolCallView } from "./toolSummary";

const ctx: SummaryContext = { trackLabel: (id) => (id === "trk_a" ? "v1" : id) };

function call(name: string, args = {}, result?: Record<string, unknown>): ToolCallView {
  const { text, running, ok, error } = summarizeCall(name, args, result, ctx);
  return { name, args, result, text, running, ok, error };
}

/** The same call on a turn that has ENDED — Stop, a supersede, or a reload of history. */
function deadCall(name: string, args = {}): ToolCallView {
  const { text, running, ok, interrupted, error } = summarizeCall(
    name,
    args,
    undefined,
    ctx,
    false,
  );
  return { name, args, text, running, ok, interrupted, error };
}

/** A call that has its answer, as the chat builds the row for it. */
function answered(name: string, result: Record<string, unknown>): ToolCallView {
  const { text, running, ok, interrupted, pending, error } = summarizeCall(name, {}, result, ctx);
  return { name, args: {}, result, text, running, ok, interrupted, pending, error };
}

describe("a call the turn never answered", () => {
  // Reported from production: spinners still turning long after the turn ended. A call was
  // rendered "in flight" purely because it had no result, so pressing Stop mid-tool left one
  // spinning forever — and since the transcript is persisted, reopening the project spun every
  // unanswered call in the whole history. Only a turn still streaming can have a live call.
  it("stops spinning once the turn is over", () => {
    const { container } = render(<ToolCalls calls={[deadCall("crop_image")]} ctx={ctx} />);
    expect(container.querySelector(".animate-spin")).toBeNull();
  });

  it("still spins while the turn IS live, so the fix did not just delete the spinner", () => {
    const { container } = render(<ToolCalls calls={[call("crop_image")]} ctx={ctx} />);
    expect(container.querySelector(".animate-spin")).not.toBeNull();
  });

  it("says it was stopped rather than claiming it succeeded", () => {
    render(<ToolCalls calls={[deadCall("crop_image")]} ctx={ctx} />);
    expect(screen.getByText(/stopped/i)).toBeInTheDocument();
    // A tick would be a lie: the crop never happened.
    expect(screen.queryByText("✓")).toBeNull();
  });

  it("is not counted as a failure — nothing reported an error", () => {
    render(<ToolCalls calls={[deadCall("export")]} ctx={ctx} />);
    expect(screen.queryByText("✗")).toBeNull();
  });
});

describe("a call that is still running says how long, and how far", () => {
  // Reported from the field (art-daddy/backlog#273): looks of 13 s to 5 minutes sat behind a spinner and a
  // sentence, with no sign of how long they had been going or whether they were moving.
  const live = () => useLiveWait.getState();
  /** The row as the chat builds it from the turn's parts while the turn is live. */
  const rowOf = (...ids: string[]) => {
    const rows = buildRows(
      ids.map((id) => ({ kind: "tool_call", call_id: id, name: "inspect_media", args: {} })),
      ctx,
      true,
    );
    return rows[0].kind === "tools" ? rows[0].calls : [];
  };
  const clock = () => screen.queryByTestId("tool-clock")?.textContent ?? null;
  afterEach(() => {
    resetLiveWait();
    vi.useRealTimers();
  });

  it("shows no clock for a quick call, then the time the call has been running, ticking", () => {
    vi.useFakeTimers();
    live().callStarted("c1", "inspect_media", Date.now());
    render(<ToolCalls calls={rowOf("c1")} ctx={ctx} />);
    expect(screen.getByText("Looking at media")).toBeInTheDocument();
    expect(clock()).toBeNull();
    act(() => vi.advanceTimersByTime(3_000));
    expect(clock()).toBe("0:03");
    act(() => vi.advanceTimersByTime(62_000));
    expect(clock()).toBe("1:05");
  });

  it("shows how many of its frames the look has made, beside the time", () => {
    vi.useFakeTimers();
    live().callStarted("c1", "inspect_media", Date.now() - 7_000);
    live().callProgress("c1", { done: 2, total: 4, unit: "frames" });
    render(<ToolCalls calls={rowOf("c1")} ctx={ctx} />);
    expect(screen.getByTestId("tool-progress").textContent).toBe("2 of 4 frames");
    expect(clock()).toBe("0:07");
    act(() => live().callProgress("c1", { done: 3, total: 4, unit: "frames" }));
    expect(screen.getByTestId("tool-progress").textContent).toBe("3 of 4 frames");
  });

  it("stops the clock the moment the call has its answer", () => {
    vi.useFakeTimers();
    live().callStarted("c1", "inspect_media", Date.now() - 9_000);
    const { rerender } = render(<ToolCalls calls={rowOf("c1")} ctx={ctx} />);
    expect(clock()).toBe("0:09");
    act(() => live().callEnded("c1"));
    rerender(<ToolCalls calls={[answered("inspect_media", { ok: true })]} ctx={ctx} />);
    expect(clock()).toBeNull();
    expect(screen.getByText("✓")).toBeInTheDocument();
  });

  it("never times a call the live turn is not running: a row from history keeps still", () => {
    vi.useFakeTimers();
    // A stale record of another call, and the row's own call never announced (a reloaded history).
    live().callStarted("other", "inspect_media", Date.now() - 90_000);
    render(<ToolCalls calls={rowOf("c1")} ctx={ctx} />);
    act(() => vi.advanceTimersByTime(10_000));
    expect(clock()).toBeNull();
    render(<ToolCalls calls={[deadCall("inspect_media")]} ctx={ctx} />);
    expect(clock()).toBeNull();
  });
});

describe("a call that Stop ended", () => {
  const stoppedByThePerson = { ok: false, error: "cancelled" };

  it("shows the neutral stopped mark: not the cross that means failed, not the tick that means done", () => {
    render(<ToolCalls calls={[answered("inspect_media", stoppedByThePerson)]} ctx={ctx} />);
    expect(screen.getByTitle("stopped before it finished")).toBeInTheDocument();
    expect(screen.queryByText("✗")).toBeNull();
    expect(screen.queryByText("✓")).toBeNull();
    expect(screen.getByText("Looking at media — stopped")).toBeInTheDocument();
  });

  it("does not print an error line under it, or the word the tools answer with", () => {
    const { container } = render(
      <ToolCalls calls={[answered("inspect_media", stoppedByThePerson)]} ctx={ctx} />,
    );
    expect(container.querySelector(".text-red-300\\/80")).toBeNull();
    expect(screen.queryByText("cancelled")).toBeNull();
    expect(screen.queryByText(/Couldn't/)).toBeNull();
  });

  it("does not change how a real failure looks", () => {
    render(
      <ToolCalls
        calls={[answered("inspect_media", { ok: false, error: "disk full" })]}
        ctx={ctx}
      />,
    );
    expect(screen.getByText("✗")).toBeInTheDocument();
    expect(screen.getByText("Couldn't look at media")).toBeInTheDocument();
    expect(screen.getByText("disk full")).toBeInTheDocument();
  });
});

describe("a call that is still going in the background", () => {
  const waiting = {
    ok: false,
    pending: true,
    status: "in_progress",
    error: "Captions were NOT added: the speech is still being transcribed.",
  };

  it("shows a neutral mark: not the tick that means done, and not the cross that means failed", () => {
    render(<ToolCalls calls={[answered("add_captions", waiting)]} ctx={ctx} />);
    expect(screen.queryByText("✓")).toBeNull();
    expect(screen.queryByText("✗")).toBeNull();
    expect(screen.getByText("…")).toBeInTheDocument();
    expect(screen.getByText(/not finished yet/)).toBeInTheDocument();
  });

  it("does not print the sentence written for the model", () => {
    render(<ToolCalls calls={[answered("add_captions", waiting)]} ctx={ctx} />);
    expect(screen.queryByText(/Captions were NOT added/)).toBeNull();
  });

  it("is not hidden behind a failure elsewhere in the same run", () => {
    render(
      <ToolCalls
        calls={[
          answered("add_captions", waiting),
          answered("export", { ok: false, error: "disk full" }),
        ]}
        ctx={ctx}
      />,
    );
    expect(screen.getByText("✗")).toBeInTheDocument();
    expect(screen.queryByText("…")).toBeNull();
  });
});

describe("a call stopped at its time limit", () => {
  const modelSentence =
    "video_find_moment did not finish within 5 minutes and was stopped. Nothing was changed. Do not repeat the same call: tell the user it took too long.";
  const timedOut = { ok: false, timed_out: true, bound_s: 300, error: modelSentence };

  it("tells the person what happened in plain words, without the tool's identifier or our instructions to the model", () => {
    render(<ToolCalls calls={[answered("video_find_moment", timedOut)]} ctx={ctx} />);
    expect(screen.getByText("✗")).toBeInTheDocument();
    expect(
      screen.getByText("It took longer than 5 minutes, so it was stopped. Nothing was changed."),
    ).toBeInTheDocument();
    expect(screen.queryByText(/video_find_moment/)).toBeNull();
    expect(screen.queryByText(/Do not repeat/)).toBeNull();
  });

  it("leaves the model's own sentence untouched: the row is for the person, the result for the model", () => {
    answered("video_find_moment", timedOut);
    expect(timedOut.error).toBe(modelSentence);
  });
});

describe("a call that ran out of credits", () => {
  it("preserves an unaffordable request explanation after registry serialization", async () => {
    const registry = new ClientToolRegistry().register("generate_image", () => {
      throw new CreditLimitError({
        used: 99,
        limit: 100,
        remaining: 1,
        requested: 3,
        scope: "user",
      });
    });
    const result = (await registry.run("generate_image", {})) as Record<string, unknown>;
    render(<ToolCalls calls={[call("generate_image", {}, result)]} ctx={ctx} />);
    expect(screen.getByText(/3 credits.*1 credit remains/i)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /discord/i })).not.toBeInTheDocument();
  });
  // Through the REAL registry from the REAL error: a hand-written string would agree with the
  // matcher whether or not the text that reaches this row still carries the mark.
  async function outOfCredits(): Promise<ToolCallView> {
    const reg = new ClientToolRegistry().register("generate_image", () => {
      throw new CreditLimitError({ used: 500, limit: 500 });
    });
    return call(
      "generate_image",
      {},
      (await reg.run("generate_image", {})) as Record<string, unknown>,
    );
  }

  it("offers the Discord, and the offer actually opens it", async () => {
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    render(<ToolCalls calls={[await outOfCredits()]} ctx={ctx} />);
    fireEvent.click(screen.getByRole("button", { name: /join our discord/i }));
    await waitFor(() =>
      expect(open).toHaveBeenCalledWith(DISCORD_URL, "_blank", "noopener,noreferrer"),
    );
    open.mockRestore();
  });

  it("shows a person a sentence, not the instructions written for the model", async () => {
    render(<ToolCalls calls={[await outOfCredits()]} ctx={ctx} />);
    expect(screen.getByText(/out of credits/i)).toBeInTheDocument();
    expect(screen.queryByText(/do not retry/i)).not.toBeInTheDocument();
  });

  it("keeps the offer once the row is expanded", async () => {
    render(<ToolCalls calls={[await outOfCredits()]} ctx={ctx} />);
    fireEvent.click(screen.getByRole("button", { expanded: false }));
    expect(screen.getByRole("button", { name: /join our discord/i })).toBeInTheDocument();
  });

  // A chat an earlier build saved keeps the refusal it was given then (src/test/savedRefusals.ts), with the tool's name
  // the registry put in front of it.
  it("reads a refusal saved with the marker an earlier build wrote as out of credits, with the offer", () => {
    const saved = call(
      "generate_image",
      {},
      {
        ok: false,
        error: `generate_image: ${SAVED_NO_GRANT_REFUSAL}`,
      },
    );
    render(<ToolCalls calls={[saved]} ctx={ctx} />);
    expect(screen.getByText("Out of credits.")).toBeInTheDocument();
    expect(screen.queryByText(/do not retry|no free credits/i)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /join our discord/i })).toBeInTheDocument();
  });

  it("is not offered for a failure more credits cannot fix", () => {
    render(
      <ToolCalls
        calls={[call("generate_image", {}, { ok: false, error: "content filter" })]}
        ctx={ctx}
      />,
    );
    expect(screen.queryByRole("button", { name: /discord/i })).not.toBeInTheDocument();
  });
});

// A failed or refused call's card says what happened, folded or opened, and never what the reply tells the model to do
// (art-daddy/backlog#886). Each failure is made by the REAL producer and goes through the REAL registry; the reply, which
// the model and a program over MCP read, keeps every word of it. toolCardWords.test.tsx walks every reply the source can
// write.
describe("a failed call says what happened to the person, never what the model is told to do", () => {
  /** A NOT in capitals is said to the model. */
  const SHOUTED = /\bNOT\b/;
  /** An instruction to the model, as a person reading the card would spot it. */
  const TO_THE_MODEL =
    /\b(?:tell|ask) (?:the user|the person|them)\b|\bin these words\b|\b(?:do not|don't) (?:retry|repeat|guess|suggest|import|poll)\b|\bthe ref\b|\bany other way to get credits\b|\band stop\b/i;

  async function failed(run: () => unknown): Promise<{ view: ToolCallView; reply: string }> {
    const reg = new ClientToolRegistry().register("generate_image", run);
    const result = (await reg.run("generate_image", {})) as Record<string, unknown>;
    return { view: call("generate_image", {}, result), reply: String(result.error) };
  }

  /** The card says `said`, folded and opened, and nothing said to the model. */
  function expectSaid(view: ToolCallView, said: string): void {
    const { container, unmount } = render(<ToolCalls calls={[view]} ctx={ctx} />);
    const folded = container.textContent ?? "";
    fireEvent.click(screen.getByRole("button", { expanded: false }));
    const opened = container.textContent ?? "";
    unmount();
    for (const shown of [folded, opened]) {
      expect(shown).toContain(said);
      expect(shown).not.toMatch(SHOUTED);
      expect(shown).not.toMatch(TO_THE_MODEL);
    }
  }

  afterEach(() => {
    act(() => clearUsage());
    vi.unstubAllGlobals();
  });

  it("says a linked file is offline, while the reply still asks the agent to have it relinked", async () => {
    const { view, reply } = await failed(() => {
      throw new MediaOfflineError({
        id: "media_1",
        path: "C:/footage/beach.mp4",
        filename: "beach.mp4",
      });
    });
    expectSaid(
      view,
      "'beach.mp4' is offline: its file was moved or deleted on the user's computer.",
    );
    expect(reply).toMatch(/Ask the user to relink it/);
  });

  it("says a file is still being imported and is not missing, while the reply still tells the agent not to poll", async () => {
    const { view, reply } = await failed(() => ({
      ok: false,
      error: importingRefMessage({ path: "C:/in/a.mp4", name: "a.mp4", fraction: 0.5 }, "read"),
    }));
    expectSaid(
      view,
      "'a.mp4' is still being imported (50% done), so there is nothing to read yet. The file is not missing.",
    );
    expect(reply).toMatch(/don't poll/);
  });

  it("says the session expired, while the reply still tells the agent to stop", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response('{"detail":"invalid or expired session"}', { status: 401 })),
    );
    const { view, reply } = await failed(() => callAiProxy("generate_image", { args: {} }));
    expectSaid(view, "Your session expired. Please sign in again.");
    expect(reply).toMatch(/Do NOT retry this or any other paid call/);
  });

  it("says the service is busy, while the reply still tells the agent not to retry the same call", async () => {
    const retries = rateLimitConfig.retries;
    rateLimitConfig.retries = 0;
    try {
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => new Response("", { status: 429 })),
      );
      const { view, reply } = await failed(() => callAiProxy("generate_image", { args: {} }));
      expectSaid(view, "The service is busy. Please try again in a moment.");
      expect(reply).toMatch(/Do NOT immediately retry the same call/);
    } finally {
      rateLimitConfig.retries = retries;
    }
  });

  it("says one request needs more credits than are left with billing off, while the reply still asks for a smaller one", async () => {
    const { view, reply } = await failed(() => {
      throw new CreditLimitError({
        used: 99,
        limit: 100,
        remaining: 1,
        requested: 3,
        scope: "user",
      });
    });
    expectSaid(
      view,
      "This request needs up to 3 credits; 1 credit remains. The request was not submitted and you were not charged.",
    );
    expect(reply).toMatch(/Ask the user to approve a smaller or cheaper request/);
  });

  it("says out of credits with billing off, while the reply still tells the agent what to tell the person", async () => {
    const { view, reply } = await failed(() => {
      throw new CreditLimitError({ used: 500, limit: 500 });
    });
    expectSaid(view, "Out of credits.");
    expect(reply).toMatch(/tell the user they are out of credits/);
  });

  it("shows a failure that tells the model nothing as the tool wrote it, folded or opened", async () => {
    const { view } = await failed(() => {
      throw new Error("disk full: 0 bytes left on D:");
    });
    expectSaid(view, "generate_image: disk full: 0 bytes left on D:");
  });

  /** Both views of a card reopened from a saved chat (0.32.0 saved its replies as these parts): folded, then opened. */
  function reopened(name: string, args: Record<string, unknown>, error: string): string[] {
    const parts = [
      { kind: "tool_call", call_id: "c1", name, args },
      { kind: "tool_result", call_id: "c1", name, model_result: { ok: false, error } },
    ];
    const saved = [
      { id: "saved-turn", message: { text: "Look at the take again." }, response: parts },
    ];
    const [turn] = mapRequests(JSON.parse(JSON.stringify(saved)));
    const [row] = buildRows(turn.parts, ctx, false);
    if (row.kind !== "tools") throw new Error("expected the saved tool card");
    expect(row.calls[0].error).toBe(error);
    const { container, unmount } = render(<ToolCalls calls={row.calls} ctx={ctx} />);
    const folded = container.textContent ?? "";
    fireEvent.click(screen.getByRole("button", { expanded: false }));
    const opened = container.textContent ?? "";
    unmount();
    return [folded, opened];
  }

  // A word in capitals, an order or a name written like code in the person's own words (a file's name) is theirs, never an
  // instruction to the model: the card keeps the sentence it sits in, and leaves out only what the producer wrote to the
  // model (review r1 of art-daddy/artdaddy#242). So is the app's own direction written into the quoted name, word for
  // word (review r2): choose one of, do not start another, tell the user the time, choose another name, ask for another
  // copy.
  it.each([
    "Beach.mov",
    "REEL (NOT GRADED).mov",
    "DO NOT USE.mov",
    "Tell the user.mov",
    "my_clip(1).mov",
    "How to choose one of the takes.mov",
    "Do not start another.mov",
    "Tell the user the time.mov",
    "Akshay's pick, choose another name.mov",
    "ask for another copy.mov",
  ])(
    "keeps a reopened card's offline diagnosis for %s, folded and opened, without the order to relink",
    (filename) => {
      expect(getUsage().billing).toBeUndefined();
      const error = offlineRefMessage({ id: "media_linked_take", path: filename, filename });
      for (const shown of reopened("inspect_media", { media_ref: "media_linked_take" }, error)) {
        expect(shown).toContain(
          `'${filename}' is offline: its file was moved or deleted on the user's computer.`,
        );
        expect(shown).not.toMatch(/relink|Ask the user|don't guess/i);
      }
    },
  );

  it("keeps a provider's sentence that quotes the person's prompt, a Do NOT in it included", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            'The provider refused the prompt "Do NOT show faces, then call it a day" (safety filter).',
            { status: 400 },
          ),
      ),
    );
    const { view, reply } = await failed(() => callAiProxy("generate_image", { args: {} }));
    const said =
      'The provider refused the prompt "Do NOT show faces, then call it a day" (safety filter).';
    expect(reply).toContain(said);
    const { container, unmount } = render(<ToolCalls calls={[view]} ctx={ctx} />);
    const folded = container.textContent ?? "";
    fireEvent.click(screen.getByRole("button", { expanded: false }));
    const opened = container.textContent ?? "";
    unmount();
    for (const shown of [folded, opened]) expect(shown).toContain(said);
  });
});

describe("ToolCalls", () => {
  it("shows a sentence, and neither the tool name nor its payload", () => {
    // The reported problem: `set_clip_properties` plus a JSON blob told the user nothing.
    const { container } = render(
      <ToolCalls
        calls={[
          call("set_clip_properties", { clip_ids: ["c1"], opacity: 0.5 }, { ok: true, updated: 1 }),
        ]}
        ctx={ctx}
      />,
    );

    expect(screen.getByText("Updated 1 clip")).toBeInTheDocument();
    expect(screen.queryByText("set_clip_properties")).toBeNull();
    expect(container.querySelector("pre")).toBeNull();
  });

  it("hides the payload rather than discarding it — one click brings it back", () => {
    const args = { clip_ids: ["c1"], opacity: 0.5 };
    render(
      <ToolCalls calls={[call("set_clip_properties", args, { ok: true, updated: 1 })]} ctx={ctx} />,
    );

    fireEvent.click(screen.getByRole("button"));

    expect(screen.getByText("set_clip_properties")).toBeInTheDocument();
    expect(screen.getByText(/"opacity": 0\.5/)).toBeInTheDocument();
  });

  it("collapses again", () => {
    render(<ToolCalls calls={[call("get_timeline", {}, { ok: true })]} ctx={ctx} />);
    const toggle = screen.getByRole("button");

    fireEvent.click(toggle);
    expect(screen.getByText("get_timeline")).toBeInTheDocument();
    fireEvent.click(toggle);
    expect(screen.queryByText("get_timeline")).toBeNull();
  });

  it("puts a failure's real message on screen without making the user expand", () => {
    // "Couldn't export the video" alone leaves them nowhere to go.
    render(
      <ToolCalls calls={[call("export", {}, { ok: false, error: "no such encoder" })]} ctx={ctx} />,
    );

    expect(screen.getByText("Couldn't export the video")).toBeInTheDocument();
    expect(screen.getByText("no such encoder")).toBeInTheDocument();
  });

  it("reads as in-progress while a call is still running", () => {
    render(<ToolCalls calls={[call("export", {})]} ctx={ctx} />);
    expect(screen.getByText("Exporting")).toBeInTheDocument();
  });

  it("shows one line for a folded run, and every call once expanded", () => {
    const calls = [
      call("add_clips", {}, { ok: true, count: 2, track_id: "trk_a" }),
      call("add_clips", {}, { ok: true, count: 3, track_id: "trk_a" }),
    ];
    render(<ToolCalls calls={calls} ctx={ctx} />);

    expect(screen.getByText("Added 5 clips to v1")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button"));
    expect(screen.getAllByText("add_clips")).toHaveLength(2);
  });

  it("renders nothing when there is nothing to say", () => {
    const { container } = render(<ToolCalls calls={[]} ctx={ctx} />);
    expect(container.firstChild).toBeNull();
  });
});

// With paid plans open for the account (art-daddy/backlog#612), through the REAL balance as /usage set it, the REAL
// error and the REAL registry: the card says the case (the credit limit, or free AI paused for everyone), its one way out
// is the plans screen, which also keeps working while free AI is paused, and its own text says the same.
describe("a call refused for credits while paid plans are open", () => {
  async function balance(reply: Record<string, unknown>): Promise<void> {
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
              billing: "live",
              ...reply,
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
      ),
    );
    await act(async () => {
      await refreshUsage();
    });
  }

  async function refused(detail: Record<string, unknown>): Promise<ToolCallView> {
    const reg = new ClientToolRegistry().register("generate_image", () => {
      throw new CreditLimitError(detail);
    });
    return call(
      "generate_image",
      {},
      (await reg.run("generate_image", {})) as Record<string, unknown>,
    );
  }

  afterEach(() => {
    act(() => clearUsage());
    useBilling.getState().reset();
    __resetBillingRequests();
    vi.unstubAllGlobals();
  });

  it("says the credit limit and offers the plans screen and nothing else, folded or opened, and the opened text names it too", async () => {
    await balance({});
    render(<ToolCalls calls={[await refused({ used: 500, limit: 500 })]} ctx={ctx} />);
    expect(screen.getByText(/^Credit limit reached\./)).toBeInTheDocument();
    expect(screen.queryByText(/out of credits/i)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Get more credits" }));
    expect(takeBillingRequest()).toMatchObject({ kind: "open" });

    fireEvent.click(screen.getByRole("button", { expanded: false }));
    expect(
      screen.getByText(
        `You've used all your credits. Get more credits on the ${PLANS_SCREEN} page.`,
      ),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Get more credits" })).toBeInTheDocument();
    expect(screen.queryByText(/discord/i)).toBeNull();
    expect(screen.queryByRole("button", { name: /discord/i })).toBeNull();
  });

  it("says free AI is paused for everyone while it is, never that the person's own credits ran out, and offers the plans, which keep working", async () => {
    await balance({ used: 120, remaining: 380, pause_scope: "global" });
    render(
      <ToolCalls calls={[await refused({ scope: "global", used: 9000, limit: 9000 })]} ctx={ctx} />,
    );
    expect(screen.getByText(/^Free AI is paused for everyone right now\./)).toBeInTheDocument();
    expect(screen.queryByText(/out of credits|credit limit/i)).toBeNull();
    expect(screen.queryByRole("button", { name: /discord/i })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Get more credits" }));
    expect(takeBillingRequest()).toMatchObject({ kind: "open" });

    fireEvent.click(screen.getByRole("button", { expanded: false }));
    expect(
      screen.getByText(
        `Free AI is paused for everyone right now. Paid plans still work. Get more credits on the ${PLANS_SCREEN} page.`,
      ),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Get more credits" })).toBeInTheDocument();
    expect(screen.queryByText(/discord|their own credits/i)).toBeNull();
  });

  it("goes back to exactly what it was once billing ends for the account", async () => {
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    await balance({});
    act(() => clearUsage()); // a sign-out
    render(<ToolCalls calls={[await refused({ used: 500, limit: 500 })]} ctx={ctx} />);
    fireEvent.click(screen.getByRole("button", { name: /join our discord/i }));
    await waitFor(() =>
      expect(open).toHaveBeenCalledWith(DISCORD_URL, "_blank", "noopener,noreferrer"),
    );
    expect(screen.queryByRole("button", { name: /get more credits/i })).toBeNull();
    open.mockRestore();
  });

  // A card keeps the words it was refused with (art-daddy/backlog#798): a pause for everyone that ends, or starts, after
  // the refusal changes nothing in what it says.
  it("keeps the case each call was refused for when a pause for everyone ends, or starts", async () => {
    await balance({ used: 120, remaining: 380, pause_scope: "global" });
    const whilePaused = await refused({ scope: "global", used: 9000, limit: 9000 });
    await balance({});
    const atTheLimit = await refused({ used: 500, limit: 500 });
    const cards = () => (
      <>
        <ToolCalls calls={[whilePaused]} ctx={ctx} />
        <ToolCalls calls={[atTheLimit]} ctx={ctx} />
      </>
    );
    const view = render(cards());
    const said = () => [
      screen.getByText(/^Free AI is paused for everyone right now\./),
      screen.getByText(/^Credit limit reached\./),
    ];
    expect(said()).toHaveLength(2);
    await balance({ used: 120, remaining: 380, pause_scope: "global" }); // a pause for everyone starts
    view.rerender(cards());
    expect(said()).toHaveLength(2);
    await balance({ used: 120, remaining: 380, over: false }); // and ends
    view.rerender(cards());
    expect(said()).toHaveLength(2);
    expect(screen.getAllByRole("button", { name: "Get more credits" })).toHaveLength(2);
  });

  // An account the server gives no free credits, with no paid credits on record, is out of credits, never at a limit it
  // reached (art-daddy/backlog#800): the card says it is out of credits and offers the plans, and its own text says what
  // the refusal says, that the account has no free credits. From the payloads the billing server produced.
  it("says out of credits for an account with no free credits, and why, never a limit it reached", async () => {
    await balance(samples.usage_no_free_credits_device_claimed);
    const reg = new ClientToolRegistry().register("generate_image", () => {
      throw creditWallFromBody(
        JSON.stringify(samples.refused_402_no_free_credits_device_claimed.body),
        identityEpoch(),
      );
    });
    const card = call(
      "generate_image",
      {},
      (await reg.run("generate_image", {})) as Record<string, unknown>,
    );
    render(<ToolCalls calls={[card]} ctx={ctx} />);
    expect(screen.getByText(/^Out of credits\./)).toBeInTheDocument();
    expect(screen.queryByText(/credit limit|reached/i)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Get more credits" }));
    expect(takeBillingRequest()).toMatchObject({ kind: "open" });

    // The card's own text is the agent's: it says the account has no free credits, as the refusal does, and where to get
    // more, and leaves why to the account's settings.
    fireEvent.click(screen.getByRole("button", { expanded: false }));
    expect(
      screen.getByText(
        "No free credits are available on this account. Get more credits on the Credits page.",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(/credit limit|discord/i)).toBeNull();
    expect(screen.queryByText(/this computer|another account/i)).toBeNull();
  });

  // The words the agent is given for one request that needs more than is left are what the card says, folded or opened,
  // and never the instructions around them; the reply keeps those (art-daddy/backlog#886).
  it("says one request needs more credits than are left, with both numbers, and nothing the agent is told to do", async () => {
    await balance({ used: 99, limit: 100, remaining: 1, over: false });
    const reg = new ClientToolRegistry().register("generate_image", () => {
      throw new CreditLimitError({
        used: 99,
        limit: 100,
        remaining: 1,
        requested: 3,
        scope: "user",
      });
    });
    const result = (await reg.run("generate_image", {})) as Record<string, unknown>;
    const { container } = render(
      <ToolCalls calls={[call("generate_image", {}, result)]} ctx={ctx} />,
    );
    const said =
      "You don't have enough credits for this. It needs up to 3 and you have 1 left. Get more credits on the Credits page.";
    const instructions = /Then offer|Do not suggest|Tell the user|Do NOT|in these words/;
    expect(screen.getByText(said)).toBeInTheDocument();
    expect(container.textContent).not.toMatch(instructions);
    fireEvent.click(screen.getByRole("button", { expanded: false }));
    expect(screen.getByText(said)).toBeInTheDocument();
    expect(container.textContent).not.toMatch(instructions);
    expect(String(result.error)).toMatch(/Then offer a smaller or cheaper request/);
  });

  // An active subscription is told to upgrade the plan or add credits, on the same page (the owner, 19 Dec).
  it("tells an account with an active subscription to upgrade or add credits on the Credits page", async () => {
    await balance({});
    useBilling.setState({ state: STATE_SUBSCRIBED });
    render(<ToolCalls calls={[await refused({ used: 500, limit: 500 })]} ctx={ctx} />);
    expect(screen.getByText(/^Credit limit reached\./)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { expanded: false }));
    expect(
      screen.getByText(
        "You've used all your credits. Upgrade your plan or add credits on the Credits page.",
      ),
    ).toBeInTheDocument();
  });

  // A plan whose payment is overdue cannot be changed until the payment method is updated (art-daddy/backlog#1007): the
  // card says the payment is overdue, and to update the payment method or add credits on the same page, never to upgrade,
  // whether the credits are used up or one request needs more than is left.
  it("tells an account whose plan's payment is overdue that it is, to update the payment method or add credits, never to upgrade", async () => {
    await balance({});
    useBilling.setState({ state: stateOf("state_past_due") });
    const card = await refused({ used: 500, limit: 500 });
    const { container } = render(<ToolCalls calls={[card]} ctx={ctx} />);
    expect(screen.getByText(/^Credit limit reached\./)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Get more credits" }));
    expect(takeBillingRequest()).toMatchObject({ kind: "open" });
    fireEvent.click(screen.getByRole("button", { expanded: false }));
    expect(
      screen.getByText(
        "You've used all your credits. Your plan's payment is overdue. Update your payment method or add credits on the Credits page.",
      ),
    ).toBeInTheDocument();
    expect(container.textContent).not.toMatch(/upgrade/i);
  });

  it("tells an account whose plan's payment is overdue the same when one request needs more than is left, folded or opened", async () => {
    await balance({ used: 99, limit: 100, remaining: 1, over: false });
    useBilling.setState({ state: stateOf("state_past_due") });
    const card = await refused({ used: 99, limit: 100, remaining: 1, requested: 3, scope: "user" });
    const { container } = render(<ToolCalls calls={[card]} ctx={ctx} />);
    const said =
      "You don't have enough credits for this. It needs up to 3 and you have 1 left. Your plan's payment is overdue. " +
      "Update your payment method or add credits on the Credits page.";
    expect(screen.getByText(said)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { expanded: false }));
    expect(screen.getByText(said)).toBeInTheDocument();
    expect(container.textContent).not.toMatch(/upgrade/i);
  });

  // A plan on hold is offered no top-up and no change of plan by the billing server (its rule: a plan active or past due
  // gets a top-up), so its card keeps the words for anyone, as before.
  it("keeps the words for anyone for an account whose plan is on hold", async () => {
    await balance({});
    const pastDue = stateOf("state_past_due");
    useBilling.setState({
      state: {
        ...pastDue,
        can_topup: false,
        subscription: { ...pastDue.subscription!, status: "on_hold" },
      },
    });
    const card = await refused({ used: 500, limit: 500 });
    const { container } = render(<ToolCalls calls={[card]} ctx={ctx} />);
    fireEvent.click(screen.getByRole("button", { expanded: false }));
    expect(
      screen.getByText(
        `You've used all your credits. Get more credits on the ${PLANS_SCREEN} page.`,
      ),
    ).toBeInTheDocument();
    expect(container.textContent).not.toMatch(/upgrade|overdue/i);
  });
});
