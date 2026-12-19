import { render, screen, fireEvent } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { refusedNotice } from "../agent/refusedFrames";
import { CUT_LINE } from "../agent/cutReply";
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
