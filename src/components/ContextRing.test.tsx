// The context ring under the message box (art-daddy/backlog#229), tested through what a person sees and presses: how
// full the chat's window is, as a percent of the whole window, grey, then amber from exactly 75% and red from exactly
// 90%; its details on a hover or a click, with "about" wherever the app had to estimate, the credits this chat has used
// (a dash when they are not known, never a 0 nobody counted), "Compact now" and "Start a new chat"; and what it tells
// about a look, which a pointer passing over the ring is not.
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import type { ComponentProps } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The ring reads the credit balance again after each turn, for the status bar; nothing here may reach a server.
vi.mock("../api/usage", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../api/usage")>()),
  refreshUsage: vi.fn(),
}));

import type { RoundContext } from "../agent/contextWindow";
import type { SessionState } from "../api/types";
import { refreshUsage } from "../api/usage";
import ContextRing, { HOVER_CLOSE_MS, HOVER_LOOK_MS, HOVER_OPEN_MS } from "./ContextRing";

/** A round's account of the window as the app keeps it from a round's result: the model's whole window and the room
 *  kept for the reply (from the server's catalog), and what the round's last model call read. */
const SERVER_CONTEXT: RoundContext = {
  window: 272_000,
  reply_reserve: 32_768,
  input_tokens: 104_213,
  cached_tokens: 98_000,
  continued: 0,
};

/** How full the window is with SERVER_CONTEXT, as the ring tells it. */
const READING = { pct: 38, window: 272_000, estimated: false };

/** A chat's running figures after some rounds, with the server's account of the last one. */
function session(over: Partial<SessionState> = {}): SessionState {
  return {
    cost_usd: 0.21,
    input_tokens: 412_000,
    output_tokens: 6_100,
    reasoning_tokens: 1_900,
    context_tokens: 104_213,
    context: { ...SERVER_CONTEXT },
    credits: 38.6,
    approval_mode: "default",
    finished: true,
    pending: false,
    ...over,
  };
}

type RingProps = ComponentProps<typeof ContextRing>;

function renderRing(over: Partial<Pick<RingProps, "session" | "model" | "blocked">> = {}) {
  const onNewChat = vi.fn();
  const onCompactNow = vi.fn();
  const onReport = vi.fn();
  const props = (more: Partial<RingProps> = {}): RingProps => ({
    session: session(),
    model: "gpt-6-luna",
    onNewChat,
    onCompactNow,
    onReport,
    ...over,
    ...more,
  });
  const view = render(<ContextRing {...props()} />);
  return {
    onNewChat,
    onCompactNow,
    onReport,
    rerender: (more: Partial<RingProps>) => view.rerender(<ContextRing {...props(more)} />),
  };
}

const ring = () => screen.getByRole("button", { name: /^Context window:/ });
const details = () => screen.queryByRole("dialog", { name: "Context window" });
const escape = () => fireEvent.keyDown(document.body, { key: "Escape" });
/** Let the clock run while the person waits. */
const wait = (ms: number) =>
  act(() => {
    vi.advanceTimersByTime(ms);
  });
/** The pointer comes to rest on the ring, long enough for the details to open. */
const restOnRing = () => {
  fireEvent.mouseEnter(ring());
  wait(HOVER_OPEN_MS);
};
/** What the details show beside "Credits used by this chat". */
const creditsShown = () => {
  const label = within(details()!).getByText("Credits used by this chat");
  return (label.parentElement?.textContent ?? "").replace("Credits used by this chat", "").trim();
};
const action = (name: "Compact now" | "Start a new chat") =>
  within(details()!).getByRole("button", { name });

type Level = "grey" | "amber" | "red";

/** How each level is drawn: the colour of the ring's figure and of its arc. No style sheet runs here, so a colour is
 *  read from the class that carries it. */
const DRAWN: Record<Level, { figure: string; arc: string }> = {
  grey: { figure: "text-neutral-400", arc: "stroke-neutral-300" },
  amber: { figure: "text-warning", arc: "stroke-warning" },
  red: { figure: "text-error", arc: "stroke-error" },
};

/** Whether a part of the ring's drawing carries the class. */
const arcDrawnIn = (cls: string) =>
  [...ring().querySelectorAll("svg *")].some((part) =>
    (part.getAttribute("class") ?? "").split(/\s+/).includes(cls),
  );

/** The ring is drawn in this level's colour, and in no other level's. */
function expectDrawn(level: Level): void {
  for (const [name, drawn] of Object.entries(DRAWN)) {
    expect(ring().classList.contains(drawn.figure), `the figure in ${name}`).toBe(name === level);
    expect(arcDrawnIn(drawn.arc), `the arc in ${name}`).toBe(name === level);
  }
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.mocked(refreshUsage).mockClear();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("the ring", () => {
  it("shows how full the window is as a percent of the whole window, from the server's count", () => {
    renderRing();
    expect(ring()).toHaveAccessibleName("Context window: 104K of 272K used (38%)");
    expect(ring().textContent).toBe("38%");
    expectDrawn("grey");
    expect(details()).toBeNull();
  });

  // The owner's lines (11 Dec 2026): amber at 75% (204K of 272K), red at 90% (244.8K). One token under each line is
  // still the colour before it, and the percent is never rounded up into the next colour.
  const BOUNDARIES: [string, number, string, Level][] = [
    ["grey one token under 75%", 203_999, "74%", "grey"],
    ["amber at exactly 75%", 204_000, "75%", "amber"],
    ["still amber one token under 90%", 244_799, "89%", "amber"],
    ["red at exactly 90%", 244_800, "90%", "red"],
  ];
  it.each(BOUNDARIES)("is %s of the window", (_rule, inputTokens, shown, level) => {
    renderRing({ session: session({ context: { ...SERVER_CONTEXT, input_tokens: inputTokens } }) });
    expect(ring().textContent).toBe(shown);
    expectDrawn(level);
  });

  it("takes the window and the room kept for the reply from the server's count, not from the model in the picker", () => {
    // The chat's last round ran on a model the server counts with a 128K window and a 16K reserve.
    renderRing({
      model: "gpt-6-luna",
      session: session({
        context: {
          window: 128_000,
          reply_reserve: 16_384,
          input_tokens: 104_213,
        },
      }),
    });
    expect(ring()).toHaveAccessibleName("Context window: 104K of 128K used (81%)");
    expectDrawn("amber");
    fireEvent.click(ring());
    expect(within(details()!).getByText("104K / 128K · 81%")).toBeInTheDocument();
    fireEvent.mouseEnter(within(details()!).getByRole("img"));
    expect(screen.getByRole("tooltip").textContent).toBe("Kept for the reply · 16K");
  });

  it("says 'about' wherever it shows the app's own estimate, when no server counted the window", () => {
    const { onReport } = renderRing({
      session: session({ context: undefined, context_tokens: 104_213 }),
    });
    expect(ring()).toHaveAccessibleName("Context window: about 104K of 272K used (38%)");
    fireEvent.click(ring());
    expect(within(details()!).getByText("about 104K / 272K · 38%")).toBeInTheDocument();
    expect(within(details()!).getByRole("img")).toHaveAccessibleName(
      "about 104K in use, 32K kept for the reply",
    );
    expect(onReport).toHaveBeenCalledWith("open", { ...READING, estimated: true }, "click");
  });

  it("says 'about' for the figure a compaction left, until the next round's count replaces it", () => {
    const { rerender } = renderRing({
      session: session({ context: { ...SERVER_CONTEXT, input_tokens: 47_000, estimated: true } }),
    });
    expect(ring()).toHaveAccessibleName("Context window: about 47K of 272K used (17%)");
    rerender({ session: session({ context: { ...SERVER_CONTEXT, input_tokens: 52_400 } }) });
    expect(ring()).toHaveAccessibleName("Context window: 52K of 272K used (19%)");
  });

  it("is empty, and not an estimate, for a chat with nothing in it", () => {
    renderRing({ session: null });
    expect(ring()).toHaveAccessibleName("Context window: 0 of 272K used (0%)");
    expect(ring().textContent).toBe("0%");
    fireEvent.click(ring());
    expect(creditsShown()).toBe("0");
  });

  it("is drawn pressed while its details are open, and in its level's colour again once they close", () => {
    renderRing({ session: session({ context: { ...SERVER_CONTEXT, input_tokens: 250_000 } }) });
    expectDrawn("red");
    fireEvent.click(ring());
    expect(ring()).toHaveClass("text-neutral-200");
    expect(ring()).not.toHaveClass("text-error");
    escape();
    expect(ring()).not.toHaveClass("text-neutral-200");
    expectDrawn("red");
  });
});

describe("the ring's details", () => {
  it("show the window's use, the chat's credits and the two actions, and no size choice or usage table", () => {
    renderRing();
    fireEvent.click(ring());
    const shown = details()!;
    expect(within(shown).getByText("Context window")).toBeInTheDocument();
    expect(within(shown).getByText("104K / 272K · 38%")).toBeInTheDocument();
    expect(within(shown).getByRole("img")).toHaveAccessibleName(
      "104K in use, 32K kept for the reply",
    );
    expect(creditsShown()).toBe("38.6");
    expect(action("Compact now")).toBeEnabled();
    expect(action("Start a new chat")).toBeEnabled();
    // The size choice went to the effort panel, and the used / reserved / free table went (the owner, 11 Dec 2026).
    expect(within(shown).queryByRole("radio")).toBeNull();
    expect(shown.textContent).not.toMatch(/1M|\bfree\b|\breserved\b|about/i);
  });

  it("name the hatched end of the bar, the room kept for the reply, while the pointer rests on it", () => {
    renderRing();
    fireEvent.click(ring()); // pinned: the pointer moving over the bar cannot close them
    const bar = within(details()!).getByRole("img");
    expect(screen.queryByRole("tooltip")).toBeNull();
    fireEvent.mouseEnter(bar);
    expect(screen.getByRole("tooltip").textContent).toBe("Kept for the reply · 32K");
    fireEvent.mouseLeave(bar);
    expect(screen.queryByRole("tooltip")).toBeNull();
    // Closed with the pointer still on the bar: opened again, the name is not left showing.
    fireEvent.mouseEnter(bar);
    escape();
    fireEvent.click(ring());
    expect(details()).not.toBeNull();
    expect(screen.queryByRole("tooltip")).toBeNull();
  });

  it("draw the part in use and the room kept for the reply in proportion to the whole window", () => {
    renderRing({ session: session({ context: { ...SERVER_CONTEXT, input_tokens: 136_000 } }) });
    fireEvent.click(ring());
    const parts = [
      ...within(details()!).getByRole("img").querySelectorAll<HTMLElement>("[style]"),
    ].map((part) => parseFloat(part.style.width));
    expect(parts).toHaveLength(2);
    expect(parts[0]).toBeCloseTo(50, 6); // 136K of 272K in use
    expect(parts[1]).toBeCloseTo((32_768 / 272_000) * 100, 6); // the 32K kept for the reply
  });

  const UNKNOWN: [string, Partial<SessionState>][] = [
    ["a round came back without its charge", { credits: null }],
    ["an older server charged before any count came", { credits: undefined, cost_usd: 0.21 }],
  ];
  it.each(UNKNOWN)("show a dash, never 0, for credits that are not known: %s", (_why, over) => {
    renderRing({ session: session(over) });
    fireEvent.click(ring());
    expect(creditsShown()).toBe("—");
    expect(within(details()!).getByTitle("Not known for this chat")).toHaveTextContent("—");
  });

  it("show 0 credits, not a dash, for a chat that has spent nothing", () => {
    renderRing({ session: session({ credits: undefined, cost_usd: 0 }) });
    fireEvent.click(ring());
    expect(creditsShown()).toBe("0");
    expect(within(details()!).queryByTitle("Not known for this chat")).toBeNull();
  });

  it("add what the chat's paid tools were charged to its rounds' credits, and show a dash when that is not known", () => {
    const view = renderRing({ session: session({ credits: 1 }) });
    view.rerender({ toolCredits: 24 });
    fireEvent.click(ring());
    expect(creditsShown()).toBe("25");
    view.rerender({ toolCredits: null });
    expect(creditsShown()).toBe("—");
    expect(within(details()!).getByTitle("Not known for this chat")).toHaveTextContent("—");
  });

  it("open while the pointer rests on the ring, and close shortly after it leaves", () => {
    renderRing();
    restOnRing();
    expect(details()).not.toBeNull();
    expect(ring()).toHaveAttribute("aria-expanded", "true");
    fireEvent.mouseLeave(ring());
    wait(HOVER_CLOSE_MS - 1);
    expect(details()).not.toBeNull();
    wait(1);
    expect(details()).toBeNull();
    expect(ring()).toHaveAttribute("aria-expanded", "false");
  });

  // The ring sits right under Send: details that opened under a pointer on its way to Send would take the click.
  it("do not open for a pointer only passing over the ring", () => {
    renderRing();
    fireEvent.mouseEnter(ring());
    wait(HOVER_OPEN_MS - 1);
    expect(details()).toBeNull();
    fireEvent.mouseLeave(ring());
    wait(10 * HOVER_OPEN_MS);
    expect(details()).toBeNull();
  });

  it("stay open when the pointer comes back in time, as it does on its way from the ring to them", () => {
    renderRing();
    restOnRing();
    fireEvent.mouseLeave(ring());
    wait(HOVER_CLOSE_MS - 1);
    fireEvent.mouseEnter(details()!);
    wait(10 * HOVER_CLOSE_MS);
    expect(details()).not.toBeNull();
  });

  it("stay open after the pointer leaves when a click opened them, until a second click", () => {
    renderRing();
    fireEvent.click(ring());
    fireEvent.mouseLeave(ring());
    wait(10 * HOVER_CLOSE_MS);
    expect(details()).not.toBeNull();
    fireEvent.mouseEnter(ring());
    fireEvent.mouseDown(ring());
    fireEvent.click(ring());
    expect(details()).toBeNull();
    expect(ring()).toHaveAttribute("aria-expanded", "false");
  });

  it("are pinned, not closed, by a click while the pointer holds them open", () => {
    renderRing();
    restOnRing();
    expect(details()).not.toBeNull();
    fireEvent.mouseDown(ring());
    fireEvent.click(ring());
    expect(details()).not.toBeNull();
    fireEvent.mouseLeave(ring());
    wait(10 * HOVER_CLOSE_MS);
    expect(details()).not.toBeNull();
  });

  it("close on Escape and on a press outside, not on a press inside, and Escape gives the keys back to the ring", () => {
    renderRing();
    fireEvent.click(ring());
    fireEvent.mouseDown(within(details()!).getByText("Credits used by this chat"));
    expect(details()).not.toBeNull();
    escape();
    expect(details()).toBeNull();
    expect(ring()).toHaveFocus();

    fireEvent.click(ring());
    fireEvent.mouseDown(document.body);
    expect(details()).toBeNull();

    restOnRing();
    expect(details()).not.toBeNull();
    escape();
    expect(details()).toBeNull();
  });

  it("'Compact now' tells it, closes the details and compacts", () => {
    const { onCompactNow, onNewChat, onReport } = renderRing();
    fireEvent.click(ring());
    fireEvent.mouseDown(action("Compact now"));
    fireEvent.click(action("Compact now"));
    expect(onCompactNow).toHaveBeenCalledTimes(1);
    expect(onNewChat).not.toHaveBeenCalled();
    expect(onReport).toHaveBeenLastCalledWith("compact_now", READING);
    expect(details()).toBeNull();
  });

  it("'Start a new chat' tells it, closes the details and starts one", () => {
    const { onCompactNow, onNewChat, onReport } = renderRing();
    fireEvent.click(ring());
    fireEvent.mouseDown(action("Start a new chat"));
    fireEvent.click(action("Start a new chat"));
    expect(onNewChat).toHaveBeenCalledTimes(1);
    expect(onCompactNow).not.toHaveBeenCalled();
    expect(onReport).toHaveBeenLastCalledWith("new_chat", READING);
    expect(details()).toBeNull();
  });

  it("offer neither action while it cannot be taken, and say why on each", () => {
    const why = "Available when the assistant is done";
    const { onCompactNow, onNewChat, onReport } = renderRing({ blocked: why });
    fireEvent.click(ring());
    for (const name of ["Compact now", "Start a new chat"] as const) {
      expect(action(name)).toBeDisabled();
      expect(action(name)).toHaveAttribute("title", why);
      fireEvent.click(action(name));
    }
    expect(onCompactNow).not.toHaveBeenCalled();
    expect(onNewChat).not.toHaveBeenCalled();
    expect(onReport.mock.calls.map((call) => call[0])).toEqual(["open"]);
    expect(details()).not.toBeNull();
  });
});

describe("what the ring tells about a look", () => {
  it("tells at once that a click opened the details, with how full the window was", () => {
    const { onReport } = renderRing();
    fireEvent.click(ring());
    expect(onReport).toHaveBeenCalledTimes(1);
    expect(onReport).toHaveBeenCalledWith("open", READING, "click");
  });

  it("tells that the pointer opened them only once they have stayed open long enough to be read, and only once", () => {
    const { onReport } = renderRing();
    restOnRing();
    wait(HOVER_LOOK_MS - 1);
    expect(onReport).not.toHaveBeenCalled();
    wait(1);
    expect(onReport).toHaveBeenCalledTimes(1);
    expect(onReport).toHaveBeenCalledWith("open", READING, "hover");
    wait(10 * HOVER_LOOK_MS);
    expect(onReport).toHaveBeenCalledTimes(1);
  });

  it("tells one look once: a click that pins details the pointer opened and already told is not a second look", () => {
    const { onReport } = renderRing();
    restOnRing();
    wait(HOVER_LOOK_MS);
    fireEvent.mouseDown(ring());
    fireEvent.click(ring());
    expect(details()).not.toBeNull();
    expect(onReport.mock.calls).toEqual([["open", READING, "hover"]]);
  });

  it("tells a click that pinned details the pointer opened before they counted as read, once, as a click", () => {
    const { onReport } = renderRing();
    restOnRing();
    wait(HOVER_LOOK_MS - 1);
    fireEvent.mouseDown(ring());
    fireEvent.click(ring());
    wait(10 * HOVER_LOOK_MS);
    expect(onReport.mock.calls).toEqual([["open", READING, "click"]]);
  });

  it("tells nothing when the pointer only passed over the ring", () => {
    const { onReport } = renderRing();
    fireEvent.mouseEnter(ring());
    fireEvent.mouseLeave(ring());
    wait(HOVER_CLOSE_MS);
    expect(details()).toBeNull();
    wait(10 * HOVER_LOOK_MS);
    expect(onReport).not.toHaveBeenCalled();
  });

  it("tells nothing when the details closed before they could be read, though the pointer rested a while", () => {
    const { onReport } = renderRing();
    restOnRing();
    // Left just in time for the details to close one tick before they would count as read.
    wait(HOVER_LOOK_MS - HOVER_CLOSE_MS - 1);
    fireEvent.mouseLeave(ring());
    wait(HOVER_CLOSE_MS);
    expect(details()).toBeNull();
    wait(10 * HOVER_LOOK_MS);
    expect(onReport).not.toHaveBeenCalled();
  });

  it("tells nothing about details the pointer opened and Escape closed before they could be read", () => {
    const { onReport } = renderRing();
    restOnRing();
    escape();
    expect(details()).toBeNull();
    wait(10 * HOVER_LOOK_MS);
    expect(onReport).not.toHaveBeenCalled();
  });
});

describe("the credit balance", () => {
  it("is read again when the ring appears and each time a turn changes the chat's cost, not while it stays the same", () => {
    const { rerender } = renderRing({ session: session({ cost_usd: 0.21 }) });
    expect(refreshUsage).toHaveBeenCalledTimes(1);
    rerender({
      session: session({ cost_usd: 0.21, context: { ...SERVER_CONTEXT, input_tokens: 120_000 } }),
    });
    expect(refreshUsage).toHaveBeenCalledTimes(1);
    rerender({ session: session({ cost_usd: 0.27 }) });
    expect(refreshUsage).toHaveBeenCalledTimes(2);
  });
});
