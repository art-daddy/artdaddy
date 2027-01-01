// The approval bar shows what a generation may cost, beside the buttons that allow it (UJ-047).
// The price is advice: it must never delay, block or break the buttons, and it is only ever asked about a call that holds
// credits, using only what the price depends on.
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { PendingApproval } from "../api/types";

const quoteHold = vi.hoisted(() => vi.fn());
vi.mock("../api/quote", () => ({ quoteHold }));

// Stable snapshot (same reference each call) so useSyncExternalStore does not loop.
const usage = vi.hoisted(() => ({
  metered: true,
  used: 30,
  limit: 150,
  remaining: 120,
  over: false,
}));
vi.mock("../api/usage", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../api/usage")>()),
  getUsage: () => usage,
  subscribeUsage: () => () => {},
}));

import { useEditor } from "../store/editor";
import { settledCall } from "../tools/genCalls";
import ApprovalBar from "./ApprovalBar";

const VIDEO = { prompt: "a van", model: "veo-3.1", duration: 8 };

function pending(name: string, args: Record<string, unknown> = {}): PendingApproval {
  return { call_id: "c1", name, arguments: args, rationale: "", reasoning_summary: [] };
}

function bar(p: PendingApproval, onApprove = vi.fn(), onDeny = vi.fn()) {
  return <ApprovalBar pending={p} work={undefined} onApprove={onApprove} onDeny={onDeny} />;
}

const settle = () => act(async () => {});

beforeEach(() => {
  useEditor.setState({ mediaNames: {} });
  quoteHold.mockReset().mockResolvedValue({ credits: 96 });
  Object.assign(usage, { metered: true, used: 30, limit: 150, remaining: 120, over: false });
});

describe("the price beside the buttons", () => {
  it("says up to how many credits the generation may spend, and how many the person has left", async () => {
    render(bar(pending("generate_video", VIDEO)));
    expect(await screen.findByText("Up to 96 credits · you have 120 left")).toBeInTheDocument();
    expect(screen.getByText("Generate a video")).toBeInTheDocument();
    expect(screen.getByText(/spends your credits/)).toBeInTheDocument();
  });

  it("asks about what the tool will send, and carries nothing of the person's", async () => {
    render(
      bar(
        pending("generate_video", { ...VIDEO, prompt: "my private prompt", name: "secret-name" }),
      ),
    );
    await screen.findByText(/Up to 96/);
    expect(quoteHold).toHaveBeenCalledTimes(1);
    const [inputs, , signal] = quoteHold.mock.calls[0];
    expect(inputs).toEqual({
      proxy: "generate_video",
      args: { backend_id: "veo-3.1-generate-001", duration: 8, generate_audio: true },
    });
    expect(JSON.stringify(inputs)).not.toMatch(/private|secret/);
    expect(signal).toBeInstanceOf(AbortSignal);
  });

  it("asks about the setting the person chose, not the model's default", async () => {
    render(
      bar(
        pending("generate_video", {
          ...VIDEO,
          resolution: "1080p",
          generate_audio: false,
        }),
      ),
    );
    await screen.findByText(/Up to 96/);
    expect(quoteHold.mock.calls[0][0]).toEqual({
      proxy: "generate_video",
      args: {
        backend_id: "veo-3.1-generate-001",
        duration: 8,
        resolution: "1080p",
        generate_audio: false,
      },
    });
  });

  it("shows only the price to an account with no limit", async () => {
    usage.limit = 0;
    usage.remaining = 0;
    render(bar(pending("generate_image", { prompt: "a car", count: 2 })));
    expect(await screen.findByText("About 96 credits")).toBeInTheDocument();
  });

  it("says about for a call that is charged by what it really used, and tells the chat so", async () => {
    const onPrice = vi.fn();
    const omni = pending("generate_video", { ...VIDEO, model: "gemini-omni-1.2-flash" });
    render(
      <ApprovalBar
        pending={omni}
        work={undefined}
        onApprove={vi.fn()}
        onDeny={vi.fn()}
        onPrice={onPrice}
      />,
    );
    expect(await screen.findByText("About 96 credits · you have 120 left")).toBeInTheDocument();
    expect(onPrice).toHaveBeenLastCalledWith("c1", 96, true);
  });

  it("tells the chat a price the call can never pass as one", async () => {
    const onPrice = vi.fn();
    const veo = pending("generate_video", VIDEO);
    render(
      <ApprovalBar
        pending={veo}
        work={undefined}
        onApprove={vi.fn()}
        onDeny={vi.fn()}
        onPrice={onPrice}
      />,
    );
    await screen.findByText("Up to 96 credits · you have 120 left");
    expect(onPrice).toHaveBeenCalledTimes(1);
    expect(onPrice).toHaveBeenLastCalledWith("c1", 96, false);
  });
});

describe("what an Allow makes", () => {
  it("shows the settings the call left open, and prices that call, whatever the project is by now", async () => {
    const asked = { prompt: "a car", model: "gpt-image-2.6-sunburst", negative_prompt: "text" };
    const settled = settledCall("generate_image", asked, { width: 1920, height: 1080 })!;
    render(bar({ ...pending("generate_image", asked), settled }));
    expect(
      screen.getByText("GPT Image 2.6 Sunburst · 16:9 · 1K · high · 1 picture"),
    ).toBeInTheDocument();
    expect(screen.getByText("Do not include: text.")).toBeInTheDocument();
    await screen.findByText(/About 96/);
    // No project is open here: worked out again from what the model wrote it would be 9:16.
    expect(quoteHold.mock.calls[0][0].args.aspect_ratio).toBe("16:9");
  });

  it("shows no settings line for a call without one", async () => {
    render(bar(pending("generate_video", VIDEO)));
    await screen.findByText(/Up to 96/);
    expect(screen.queryByText(/ · 8 s/)).not.toBeInTheDocument();
  });
});

describe("a delete says which file", () => {
  it("by its name in the library, as plain text, not by what the assistant said", () => {
    const name = '<img src=x onerror=alert(1)> "final".png';
    useEditor.setState({ mediaNames: { media_1: name } });
    const asked = pending("library_op", { action: "delete", id: "media_1" });
    const { container } = render(bar({ ...asked, rationale: "I'll tidy up your library." }));
    expect(screen.getByTitle(name)).toHaveTextContent(`“${name}”`);
    expect(container.querySelector("img")).toBeNull();
    expect(container).not.toHaveTextContent(/tidy up|media_1/);
  });
});

describe("the price never gets in the way", () => {
  it("leaves Allow and Deny working before the price arrives, and if it never does", async () => {
    quoteHold.mockReturnValue(new Promise(() => {}));
    const onApprove = vi.fn();
    const onDeny = vi.fn();
    render(bar(pending("generate_video", VIDEO), onApprove, onDeny));
    fireEvent.click(screen.getByRole("button", { name: "Allow" }));
    fireEvent.click(screen.getByRole("button", { name: "Deny" }));
    expect(onApprove).toHaveBeenCalledTimes(1);
    expect(onDeny).toHaveBeenCalledTimes(1);
    expect(screen.queryByText(/Up to|About/)).not.toBeInTheDocument();
  });

  it("says nothing about price when the server has none", async () => {
    quoteHold.mockResolvedValue(null);
    render(bar(pending("generate_video", VIDEO)));
    await waitFor(() => expect(quoteHold).toHaveBeenCalled());
    await settle();
    expect(screen.queryByText(/Up to|About/)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Allow" })).toBeInTheDocument();
  });

  it("does not break when asking fails", async () => {
    quoteHold.mockRejectedValue(new Error("boom"));
    render(bar(pending("generate_video", VIDEO)));
    await waitFor(() => expect(quoteHold).toHaveBeenCalled());
    await settle();
    expect(screen.getByRole("button", { name: "Allow" })).toBeInTheDocument();
  });
});

describe("it only asks about a call that holds credits", () => {
  it.each([
    "video_ask",
    "image_ask",
    "vision_describe",
    "find_content",
    "extract_style",
    "get_page_image",
    "download_video",
  ])("%s settles its real cost afterwards: no price, and nobody is asked", async (name) => {
    render(bar(pending(name, { prompt: "p", question: "q", url: "https://example.com/v.mp4" })));
    await settle();
    expect(quoteHold).not.toHaveBeenCalled();
    expect(screen.queryByText(/Up to|About/)).not.toBeInTheDocument();
  });

  it("does not ask about a call the tool will refuse", async () => {
    render(bar(pending("generate_image", { prompt: "p", model: "no-such-model" })));
    await settle();
    expect(quoteHold).not.toHaveBeenCalled();
  });
});

describe("it asks again only when the price would change", () => {
  it("is the same question when only the prompt's words differ, not its length", async () => {
    const { rerender } = render(bar(pending("generate_image", { prompt: "a car", count: 2 })));
    await screen.findByText(/About 96/);
    rerender(bar(pending("generate_image", { prompt: "a bus", count: 2 })));
    await settle();
    expect(quoteHold).toHaveBeenCalledTimes(1);
    expect(screen.getByText(/About 96/)).toBeInTheDocument();
  });

  it("is a new question when the prompt's length changes (a longer prompt can cost more)", async () => {
    quoteHold.mockResolvedValueOnce({ credits: 96 }).mockReturnValueOnce(new Promise(() => {}));
    const { rerender } = render(bar(pending("generate_image", { prompt: "a car", count: 2 })));
    await screen.findByText(/About 96/);
    rerender(bar(pending("generate_image", { prompt: "a completely different prompt", count: 2 })));
    await settle();
    expect(quoteHold).toHaveBeenCalledTimes(2);
    expect(screen.queryByText(/About 96/)).not.toBeInTheDocument();
  });

  it("is a new question when the quality changes (it sizes a GPT Image picture)", async () => {
    quoteHold.mockResolvedValueOnce({ credits: 96 }).mockReturnValueOnce(new Promise(() => {}));
    const asked = { prompt: "a car", model: "gpt-image-2" };
    const { rerender } = render(bar(pending("generate_image", { ...asked, quality: "low" })));
    await screen.findByText(/About 96/);
    rerender(bar(pending("generate_image", { ...asked, quality: "high" })));
    await settle();
    expect(quoteHold).toHaveBeenCalledTimes(2);
    expect(screen.queryByText(/About 96/)).not.toBeInTheDocument();
  });

  it("is a new question when the count changes, and the old price is not shown meanwhile", async () => {
    quoteHold.mockResolvedValueOnce({ credits: 96 }).mockReturnValueOnce(new Promise(() => {}));
    const { rerender } = render(bar(pending("generate_image", { prompt: "a car", count: 2 })));
    await screen.findByText(/About 96/);
    rerender(bar(pending("generate_image", { prompt: "a car", count: 4 })));
    await settle();
    expect(quoteHold).toHaveBeenCalledTimes(2);
    expect(screen.queryByText(/About 96/)).not.toBeInTheDocument();
  });

  it("drops a price that arrives after the question was withdrawn", async () => {
    let answer: (quote: { credits: number } | null) => void = () => {};
    quoteHold
      .mockReset()
      .mockReturnValueOnce(new Promise((resolve) => (answer = resolve)))
      .mockReturnValueOnce(new Promise(() => {}));
    const { rerender } = render(bar(pending("generate_image", { prompt: "a car", count: 2 })));
    await waitFor(() => expect(quoteHold).toHaveBeenCalledTimes(1));
    rerender(bar(pending("generate_image", { prompt: "a car", count: 4 })));
    await settle();
    answer({ credits: 96 });
    await settle();
    expect(screen.queryByText(/About 96/)).not.toBeInTheDocument();
  });

  it("withdraws the question when the bar goes away", async () => {
    quoteHold.mockReturnValue(new Promise(() => {}));
    const { unmount } = render(bar(pending("generate_video", VIDEO)));
    await waitFor(() => expect(quoteHold).toHaveBeenCalled());
    const signal = quoteHold.mock.calls[0][2] as AbortSignal;
    expect(signal.aborted).toBe(false);
    unmount();
    expect(signal.aborted).toBe(true);
  });
});
