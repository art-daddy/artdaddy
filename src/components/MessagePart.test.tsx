import { render, screen, fireEvent } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { refusedNotice } from "../agent/refusedFrames";
import { CUT_LINE } from "../agent/cutReply";
import { closeReplaced } from "../store/replacedTurn";
import MessagePart from "./MessagePart";

describe("MessagePart", () => {
  it("reasoning is collapsed until toggled", () => {
    render(<MessagePart part={{ kind: "reasoning", text: "secret" }} />);
    expect(screen.queryByText("secret")).toBeNull();
    fireEvent.click(screen.getByText(/reasoning/));
    expect(screen.getByText("secret")).toBeInTheDocument();
  });

  it("renders assistant text", () => {
    render(<MessagePart part={{ kind: "text", text: "hello" }} />);
    expect(screen.getByText("hello")).toBeInTheDocument();
  });

  // art-daddy/Akaru#70 (art-daddy/backlog#627): a reply the server cut at its length limit, after its own continuations,
  // says so in one short line under it. Any other reply, and the text a failed round kept, says nothing more.
  it("says under a reply cut at its length limit that it was cut", () => {
    render(
      <MessagePart
        part={{
          kind: "text",
          text: "The plan: the hook, then",
          finish_reason: "max_output_tokens",
        }}
      />,
    );
    expect(screen.getByText("The plan: the hook, then")).toBeInTheDocument();
    expect(screen.getByText(CUT_LINE)).toBeInTheDocument();
  });

  // The owner, 19 Dec 2026: "user facing text must be in normal white letters and agent facing/internal/thinking etc.
  // should be in the small grey ones". The cut line speaks to the person, so it is set like the reply it sits under.
  it("sets the cut line in the reply's own size and colour, not the small grey of the app's notes", () => {
    render(
      <MessagePart
        part={{
          kind: "text",
          text: "The plan: the hook, then",
          finish_reason: "max_output_tokens",
        }}
      />,
    );
    const type = (el: HTMLElement) =>
      el.className
        .split(/\s+/)
        .filter((c) => c.startsWith("text-"))
        .sort();
    expect(type(screen.getByText(CUT_LINE))).toEqual(
      type(screen.getByText("The plan: the hook, then")),
    );
  });

  it.each([
    ["a whole reply", { kind: "text", text: "Done." }],
    ["a reply that ended as usual", { kind: "text", text: "Done.", finish_reason: "stop" }],
    ["a reply from an older server", { kind: "text", text: "Done.", finish_reason: "" }],
    ["the text a failed round kept", { kind: "text", text: "Here is the cut", cut: true }],
  ])("adds no line under %s", (_what, part) => {
    render(<MessagePart part={part} />);
    expect(screen.getByText(part.text)).toBeInTheDocument();
    expect(screen.queryByText(CUT_LINE)).toBeNull();
  });

  it("renders nothing for empty text", () => {
    const { container } = render(<MessagePart part={{ kind: "text", text: "" }} />);
    expect(container.firstChild).toBeNull();
  });

  it("renders nothing for a tool part — ChatView folds those into a ToolCalls row", () => {
    // The transcript no longer shows tool names or argument JSON inline; buildRows pairs a
    // call with its result and ToolCalls renders one sentence, with the payload behind a
    // chevron. Rendering here too would put both on screen.
    for (const part of [
      { kind: "tool_call", name: "get_timeline", args: { a: 1 } },
      { kind: "tool_call", name: "totally_unknown", arguments: { z: 9 } },
      { kind: "tool_result", name: "t", ok: true, result: {} },
      { kind: "tool_result", name: "t", ok: false, result: { error: "bad" } },
    ]) {
      const { container, unmount } = render(<MessagePart part={part} />);
      expect(container.firstChild, `${part.kind} ${part.name} still renders inline`).toBeNull();
      unmount();
    }
  });

  it("renders an error part", () => {
    render(<MessagePart part={{ kind: "error", error: "kaboom" }} />);
    expect(screen.getByText(/kaboom/)).toBeInTheDocument();
  });

  it("renders a notice as a quiet note, never as an error", () => {
    const text = refusedNotice(2);
    const { container } = render(
      <MessagePart part={{ kind: "notice", code: "frames_refused", text }} />,
    );
    expect(screen.getByText(text)).toBeInTheDocument();
    // nothing failed and the person did nothing wrong: no red box, no warning sign
    expect(container.innerHTML).not.toMatch(/red-|⚠/);
  });

  // backlog#840: the calls a new message replaced are told to the person in the reply's own words and type (white, the
  // size of the reply), never in a small grey aside they can miss. The note is the one the chat writes when a new message
  // replaces a card (closeReplaced), not one made up here.
  it("draws what a new message stopped from running exactly as the reply's own words", () => {
    for (const asked of [["video_ask"], ["video_ask", "video_find_moment"]]) {
      const { turn } = closeReplaced(
        {
          id: "t1",
          userText: "look at the beach clip",
          attachments: [],
          parts: [],
          status: "awaiting",
        },
        asked.map((name, i) => ({ call_id: `c${i}`, name, arguments: {} })),
      );
      const notes = turn.parts.filter((p) => p.kind === "notice");
      expect(notes).toHaveLength(1);
      const words = render(<MessagePart part={{ kind: "text", text: "Looking at it." }} />);
      const wordsType = (words.container.firstChild as HTMLElement).className;
      const note = render(<MessagePart part={notes[0]} />);
      const drawn = note.getByText(String(notes[0].text));
      expect(drawn.className).toBe(wordsType);
      expect(drawn.className).toMatch(/\btext-sm\b/);
      expect(drawn.className).toMatch(/\btext-neutral-200\b/);
      expect(note.container.innerHTML).not.toMatch(/text-\[11px\]|text-neutral-[45]00|red-|⚠/);
      words.unmount();
      note.unmount();
    }
  });

  it("renders nothing for a notice that says nothing", () => {
    const { container } = render(
      <MessagePart part={{ kind: "notice", code: "frames_refused", text: "" }} />,
    );
    expect(container.firstChild).toBeNull();
    const { container: bare } = render(
      <MessagePart part={{ kind: "notice", code: "frames_refused" }} />,
    );
    expect(bare.firstChild).toBeNull();
  });

  it("renders nothing for an unknown kind", () => {
    const { container } = render(<MessagePart part={{ kind: "weird" }} />);
    expect(container.firstChild).toBeNull();
  });
});
