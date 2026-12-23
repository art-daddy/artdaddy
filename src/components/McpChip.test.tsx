// The chat chip is where a person who just added the server to an agent looks first. It has to say that the agent got
// through, name it, and fall back to the invitation when nobody has asked lately.
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import McpChip from "./McpChip";
import { ACTIVE_WINDOW_MS, useMcpConnections } from "../mcp/connections";
import { MCP_PORT, mcpStatus } from "../mcp/service";
import { useMcpPanel } from "../store/mcpPanel";

vi.mock("../mcp/service", async () => {
  const actual = await vi.importActual<typeof import("../mcp/service")>("../mcp/service");
  return { ...actual, mcpStatus: vi.fn(async () => ({ running: false, port: actual.MCP_PORT })) };
});

const claude = { name: "claude-code", version: "2.1.4" };
const codex = { name: "codex", version: "0.5" };
const running = (on: boolean) =>
  vi.mocked(mcpStatus).mockResolvedValue({ running: on, port: MCP_PORT });
const chip = () => screen.getByRole("button");

beforeEach(() => {
  useMcpPanel.setState({ open: false, running: false, starting: false });
  useMcpConnections.getState().clear();
});

describe("the chat chip", () => {
  it("invites a connection while the server is off", async () => {
    running(false);
    render(<McpChip />);
    expect(chip()).toHaveTextContent("Connect your own agent/MCP");
    expect(chip()).toHaveAttribute("title", "Let Claude, Cursor or Codex edit this project");
  });

  it("says it is waiting while the server is on and nobody has asked", async () => {
    running(true);
    render(<McpChip />);
    await vi.waitFor(() => expect(chip().title).toMatch(/waiting for Claude, Cursor or Codex/));
    expect(chip()).toHaveTextContent("Connect your own agent/MCP");
  });

  it("names the program that used a tool, and when it last did", async () => {
    running(true);
    act(() => {
      useMcpConnections.getState().asked(claude, Date.now() - 100_000);
      useMcpConnections.getState().answered(claude, "call", Date.now() - 90_000);
    });
    render(<McpChip />);

    await vi.waitFor(() => expect(chip()).toHaveAccessibleName("Connected: Claude Code"));
    expect(chip()).toHaveTextContent(/^Claude Code$/);
    expect(chip().title).toMatch(/Claude Code used a tool 1 min ago and can edit this project/);
  });

  it("says how many more are connected", async () => {
    running(true);
    act(() => {
      const s = useMcpConnections.getState();
      s.asked(claude, Date.now() - 2_000);
      s.answered(claude, "call", Date.now() - 2_000);
      s.asked(codex, Date.now());
      s.answered(codex, "call", Date.now());
    });
    render(<McpChip />);
    await vi.waitFor(() => expect(chip()).toHaveAccessibleName("Connected: Codex +1"));
    // The count is its own piece, so a name too long for the chip is what gets cut, never the count.
    expect(within(chip()).getByText("Codex")).toBeInTheDocument();
    expect(within(chip()).getByText("+1")).toBeInTheDocument();
  });

  // The chat at its default width has room for a short name only (art-daddy/backlog#1011).
  it("shows a long title in its short form and keeps the whole title in words", async () => {
    running(true);
    act(() =>
      useMcpConnections.getState().connected({ name: "Visual Studio Code", version: "1.107.0" }),
    );
    render(<McpChip />);
    await vi.waitFor(() => expect(chip()).toHaveAccessibleName("VS Code / Copilot: connected"));
    expect(chip()).toHaveTextContent(/^VS Code$/);
    expect(chip().title).toBe("VS Code / Copilot connected but has not asked for any tools yet");
  });

  // UJ-085: the chip says what the program has been SEEN to do. An agent that connects, is handed the tool list and never calls a tool
  // was "Connected: Antigravity ... can edit this project" for eleven connections.
  it("does not say 'Connected' or 'can edit this project' for a program that has only said hello", async () => {
    running(true);
    act(() => useMcpConnections.getState().connected(claude));
    render(<McpChip />);
    await vi.waitFor(() => expect(chip()).toHaveAccessibleName("Claude Code: connected"));
    expect(chip()).not.toHaveTextContent("Connected:");
    expect(chip().title).toBe("Claude Code connected but has not asked for any tools yet");
  });

  it("says no tool has been used once the program was handed the tool list", async () => {
    running(true);
    act(() => {
      useMcpConnections.getState().asked(claude);
      useMcpConnections.getState().answered(claude, "list");
    });
    render(<McpChip />);
    await vi.waitFor(() => expect(chip()).toHaveAccessibleName("Claude Code: no tool used yet"));
    expect(chip()).not.toHaveTextContent("Connected:");
    expect(chip().title).toBe("Claude Code has the tool list but has not used a tool yet");
    expect(chip().title).not.toMatch(/can edit/);
  });

  it("does not claim the tool list for a program whose requests were all refused", async () => {
    running(true);
    act(() => {
      useMcpConnections.getState().asked(claude);
      useMcpConnections.getState().asked(claude);
    });
    render(<McpChip />);
    await vi.waitFor(() => expect(chip()).toHaveAccessibleName("Claude Code: connected"));
    expect(chip().title).toBe(
      "Claude Code connected and asked for tools, but has not been given the tool list",
    );
  });

  it("counts after 'Connected:' only the other programs that used a tool too, so it never reads as two connected when one only has the tool list", async () => {
    running(true);
    act(() => {
      const s = useMcpConnections.getState();
      s.asked(claude, Date.now() - 5_000);
      s.answered(claude, "call", Date.now() - 5_000);
      s.asked(codex, Date.now() - 1_000);
      s.answered(codex, "list", Date.now() - 1_000);
    });
    render(<McpChip />);
    await vi.waitFor(() => expect(chip()).toHaveAccessibleName("Connected: Claude Code"));
    expect(chip()).not.toHaveTextContent("+1");
  });

  it("speaks about the program that got furthest, not the one heard from last", async () => {
    running(true);
    act(() => {
      const s = useMcpConnections.getState();
      s.asked(claude, Date.now() - 20_000);
      s.answered(claude, "call", Date.now() - 20_000);
      s.connected(codex, Date.now());
    });
    render(<McpChip />);
    await vi.waitFor(() => expect(chip()).toHaveAccessibleName("Connected: Claude Code"));
    expect(chip()).not.toHaveTextContent("+1"); // the other one only said hello: it is not counted as connected
  });

  it("goes back to the invitation when the only program has gone quiet", async () => {
    running(true);
    act(() => useMcpConnections.getState().asked(claude, Date.now() - ACTIVE_WINDOW_MS - 1_000));
    render(<McpChip />);
    await vi.waitFor(() => expect(chip().title).toMatch(/waiting for Claude, Cursor or Codex/));
    expect(chip()).not.toHaveTextContent("Connected:");
  });

  it("does not say anything is connected when the server is off, even if a program was listed", async () => {
    running(false);
    act(() => useMcpConnections.getState().asked(claude));
    render(<McpChip />);
    await act(async () => undefined);
    expect(chip()).toHaveTextContent("Connect your own agent/MCP");
    expect(chip()).not.toHaveTextContent("Connected:");
  });

  it("opens the panel when clicked", async () => {
    running(true);
    render(<McpChip />);
    fireEvent.click(chip());
    expect(useMcpPanel.getState().open).toBe(true);
  });
});
