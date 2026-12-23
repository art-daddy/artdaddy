// The sign-in, launch and settings screens' sentences for the person are drawn in the reply's normal white letters
// (backlog#922). Each check reads the style the words are drawn in, with the app's real stylesheet
// (test/renderedStyle.ts); the clock, the field labels and the raw failures beside them keep their small grey.
import { act, fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, it, vi } from "vitest";

import { useMcpConnections } from "../mcp/connections";
import { clearMcpLastError, recordMcpError } from "../mcp/service";
import { useAuth } from "../store/auth";
import { useMcpPanel } from "../store/mcpPanel";
import { useSignInNotice } from "../store/signInNotice";
import { SHORTCUTS } from "../timeline/shortcuts";
import { useCompatibility } from "../update/compatibility";
import { applyAppStyles, expectNormalWhite, expectSmallGrey } from "../test/renderedStyle";
import CompatibilityGate from "./CompatibilityGate";
import McpPanel from "./McpPanel";
import { ShortcutSheet } from "./ShortcutSheet";
import SignInScreen from "./SignInScreen";
import WakingLine from "./WakingLine";

const fake = vi.hoisted(() => ({
  platform: { name: "tauri" as string, capabilities: {} },
  startDesktopSignIn: vi.fn(),
  mcpRunning: true,
}));
vi.mock("../platform", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../platform")>()),
  platform: fake.platform,
}));
vi.mock("../api/desktopAuth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../api/desktopAuth")>()),
  startDesktopSignIn: fake.startDesktopSignIn,
}));
vi.mock("../api/authEvents", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../api/authEvents")>()),
  reportAuthStep: vi.fn(),
  hasSignedInBefore: () => false,
}));
vi.mock("../api/appEvents", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../api/appEvents")>()),
  reportMcpEvent: vi.fn(),
}));
vi.mock("../lib/attention", () => ({ askForAttention: vi.fn(async () => undefined) }));
vi.mock("../mcp/service", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../mcp/service")>();
  return {
    ...actual,
    mcpStatus: vi.fn(async () => ({ running: fake.mcpRunning, port: actual.MCP_PORT })),
  };
});

beforeEach(() => {
  fake.platform.name = "tauri";
  fake.mcpRunning = true;
  useSignInNotice.getState().clear();
  useMcpPanel.setState({ open: false, running: false, runningSince: null, starting: false });
  useMcpConnections.getState().reset();
  clearMcpLastError();
});

describe("sign-in and launch: a sentence for the person is drawn like the reply", () => {
  it("the sign-in screen's explanation, its failure and its notice", async () => {
    fake.startDesktopSignIn.mockResolvedValue({
      ok: false,
      message: "Sign-in needs the desktop app.",
    });
    render(<SignInScreen />);
    await applyAppStyles();
    expectNormalWhite(screen.getByText(/^Signing in opens your browser\./));

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Log in or sign up" }));
    });
    act(() =>
      useSignInNotice.setState({
        text: "The sign-in link had expired. Try again.",
        at: Date.now(),
      }),
    );
    await applyAppStyles();
    expectNormalWhite(screen.getByText("Sign-in needs the desktop app."));
    expectNormalWhite(screen.getByRole("status"));
  });

  it("the sign-in screen when the server cannot be reached, and off the desktop", async () => {
    const { unmount } = render(<SignInScreen offline />);
    await applyAppStyles();
    expectNormalWhite(screen.getByText(/^Sign in needs a connection\./));
    unmount();

    fake.platform.name = "web";
    render(<SignInScreen />);
    await applyAppStyles();
    expectNormalWhite(screen.getByText(/^Sign-in uses a system-browser handoff/));
  });

  it("the server-waking hint, beside a clock that stays small and grey", async () => {
    render(
      <WakingLine
        line={{
          label: "Waking the server",
          hint: "After a quiet spell this can take up to a minute. Nothing is wrong.",
          elapsedS: 12,
        }}
      />,
    );
    await applyAppStyles();
    expectNormalWhite(screen.getByText(/^After a quiet spell/));
    expectSmallGrey(screen.getByText("0:12"));
  });

  it("the explanation of a build that must be updated", async () => {
    useAuth.setState({ status: "offline" });
    useCompatibility.setState({
      status: "required",
      error: null,
      check: vi.fn(async () => undefined),
    });
    render(
      <CompatibilityGate>
        <span>editor</span>
      </CompatibilityGate>,
    );
    await applyAppStyles();
    expectNormalWhite(screen.getByText(/^This build can no longer be used\./));
  });
});

describe("settings: a sentence for the person is drawn like the reply", () => {
  it("the agent connection window while the server runs, beside its address that stays small and grey", async () => {
    render(<McpPanel />);
    const address = await screen.findByText(/^Running on/);
    await applyAppStyles();
    expectNormalWhite(screen.getByText(/^Let an external agent/));
    expectNormalWhite(screen.getByText(/^Reachable only from this machine/));
    expectNormalWhite(screen.getByText(/^Waiting for an agent to connect\./));
    expectNormalWhite(screen.getByText(/^A session starts with no project selected/));
    expectSmallGrey(address);
  });

  it("the agent connection window while the server is off, beside the raw failure that stays small", async () => {
    fake.mcpRunning = false;
    recordMcpError(new Error("address already in use"));
    render(<McpPanel />);
    await act(async () => undefined);
    await applyAppStyles();
    expectNormalWhite(screen.getByText("Agents cannot connect until you turn it on."));
    expectNormalWhite(screen.getByText(/^Turn this on before adding the server to an agent/));
    expectSmallGrey(screen.getByText(/^It last failed with:/));
  });

  it("the shortcut sheet's introduction and notes, beside section names that stay small and grey", async () => {
    render(<ShortcutSheet />);
    await applyAppStyles();
    expectNormalWhite(screen.getByText(/^Shortcuts work while the timeline has focus\./));
    const notes = SHORTCUTS.flatMap((s) => (s.note ? [s.note] : []));
    for (const note of new Set(notes)) {
      for (const el of screen.getAllByText(note)) expectNormalWhite(el);
    }
    expectSmallGrey(screen.getAllByRole("heading", { level: 3 })[0]);
  });
});
