import { beforeEach, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { useEffect } from "react";
import CompatibilityGate from "./CompatibilityGate";
import { useCompatibility } from "../update/compatibility";
import { useAuth } from "../store/auth";
import { __testing as launchClock } from "./waking";

vi.mock("../platform", () => ({ platform: { name: "tauri" } }));
// Whether the gate calls the person; what that call does is lib/attention.ts's own test.
const attention = vi.hoisted(() => ({ askForAttention: vi.fn(async () => undefined) }));
vi.mock("../lib/attention", () => attention);
// The local/e2e bypass is compiled in from the build's variables; each case says which build it is.
const build = vi.hoisted(() => ({ bypass: false }));
vi.mock("../store/auth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../store/auth")>()),
  authBypassed: () => build.bypass,
}));
// Saving the open projects before a required update's screen; what the save does is saveOpenProjects.test.ts's own.
const saving = vi.hoisted(() => ({ saveOpenProjects: vi.fn(async (_ms: number) => undefined) }));
vi.mock("../project/saveOpenProjects", () => saving);

beforeEach(() => {
  build.bypass = false;
  useAuth.setState({ status: "offline" });
  useCompatibility.setState({
    status: "checking",
    error: null,
    check: vi.fn(async () => undefined),
  });
});

// art-daddy/backlog#102: a session with no saved sign-in is locked. A person then sees the sign-in screen and the check waits
// for them; under the local/e2e bypass there is no such screen, so the check must go out or the app never opens. Every
// test build has no saved sign-in of its own (art-daddy/backlog#442), so every lane on a PC meets this.
it.each([
  { setting: "the bypass, no saved sign-in (locked)", bypass: true, auth: "locked", sent: true },
  {
    setting: "the bypass, a saved sign-in out of reach (offline)",
    bypass: true,
    auth: "offline",
    sent: true,
  },
  {
    setting: "the bypass, the session still being read",
    bypass: true,
    auth: "checking",
    sent: false,
  },
  { setting: "no bypass, signed out (locked)", bypass: false, auth: "locked", sent: false },
  {
    setting: "no bypass, the session still being read",
    bypass: false,
    auth: "checking",
    sent: false,
  },
  { setting: "no bypass, offline", bypass: false, auth: "offline", sent: true },
  { setting: "no bypass, signed in", bypass: false, auth: "unlocked", sent: true },
] as const)("with $setting, the build check goes out: $sent", ({ bypass, auth, sent }) => {
  build.bypass = bypass;
  useAuth.setState({ status: auth });
  const check = vi.fn(async () => undefined);
  useCompatibility.setState({ status: "checking", check });
  render(
    <CompatibilityGate>
      <button>Editing surface</button>
    </CompatibilityGate>,
  );
  expect(check).toHaveBeenCalledTimes(sent ? 1 : 0);
});

it.each(["checking", "unverified", "required"] as const)(
  "does not mount editing controls while %s",
  (status) => {
    const mount = vi.fn();
    function EditorProbe() {
      mount();
      return <button>Destructive edit</button>;
    }
    useCompatibility.setState({ status });
    render(
      <CompatibilityGate>
        <EditorProbe />
      </CompatibilityGate>,
    );
    expect(mount).not.toHaveBeenCalled();
    expect(screen.queryByText("Destructive edit")).not.toBeInTheDocument();
  },
);

it("permits a previously verified build, blocks it at once when an update becomes required, and puts the update screen in its place once the open projects are saved", async () => {
  const edit = vi.fn();
  const dispose = vi.fn();
  function EditorProbe() {
    useEffect(() => {
      window.addEventListener("keydown", edit);
      return () => {
        window.removeEventListener("keydown", edit);
        dispose();
      };
    }, []);
    return <button onClick={edit}>Editing surface</button>;
  }
  useCompatibility.setState({ status: "allowed" });
  render(
    <CompatibilityGate>
      <EditorProbe />
    </CompatibilityGate>,
  );
  expect(screen.getByText("Editing surface")).toBeVisible();
  fireEvent.click(screen.getByText("Editing surface"));
  expect(edit).toHaveBeenCalledTimes(1);
  let saved!: () => void;
  saving.saveOpenProjects.mockImplementationOnce(
    () => new Promise<undefined>((resolve) => (saved = () => resolve(undefined))),
  );
  act(() => useCompatibility.setState({ status: "required" }));
  fireEvent.click(screen.getByText("Editing surface"));
  fireEvent.keyDown(window, { key: "Delete" });
  expect(edit).toHaveBeenCalledTimes(1);
  // What was done in this build is still being written: it stays in view until it is (art-daddy/backlog#224).
  expect(screen.getByText("Editing surface")).toBeVisible();
  expect(screen.queryByText("ArtDaddy update required")).not.toBeInTheDocument();
  await act(async () => saved());
  expect(screen.getByText("Editing surface")).not.toBeVisible();
  expect(dispose).not.toHaveBeenCalled();
  expect(screen.getByText("ArtDaddy update required")).toBeInTheDocument();
  act(() => useCompatibility.setState({ status: "allowed" }));
  expect(screen.getByText("Editing surface")).toBeVisible();
  expect(dispose).not.toHaveBeenCalled();
});

// The sign-in screen that stands in for an editor opened before its sign-in was confirmed (art-daddy/backlog#224) sits
// outside this gate: whatever the build check is waiting for, the person must be able to sign in there.
it("lets the sign-in screen over a kept editor answer while the build is not confirmed", () => {
  const signIn = vi.fn();
  const edit = vi.fn();
  useCompatibility.setState({
    status: "unverified",
    error: "Verify this build with the selected service before continuing.",
  });
  render(
    <>
      <CompatibilityGate>
        <button onClick={edit}>Editing surface</button>
      </CompatibilityGate>
      <div data-sign-in-gate>
        <button onClick={signIn}>Log in or sign up</button>
      </div>
      <button onClick={edit}>Something else</button>
    </>,
  );
  fireEvent.click(screen.getByText("Log in or sign up"));
  fireEvent.click(screen.getByText("Something else"));
  expect(signIn).toHaveBeenCalledOnce();
  expect(edit).not.toHaveBeenCalled();
});

// UJ-082, launch screen 2: the build check is a request to the server. While it is out and the app has been up for 3 s, the screen says what is slow;
// it says it of nothing else (not of an update that is required, nor of a check that failed).
it("says the server is waking once the build check has made the person wait 3 s, and carries on from the launch clock", () => {
  vi.useFakeTimers();
  try {
    launchClock.setLaunchedAt(Date.now() - 14_000); // screen 1 already took 14 s: this screen does not start its own 3 s
    render(
      <CompatibilityGate>
        <button>Editing surface</button>
      </CompatibilityGate>,
    );
    expect(screen.getByRole("status").textContent).toBe("Waking the server…");
    expect(screen.getByText("0:14")).toBeInTheDocument();
    expect(screen.getByText(/nothing is wrong/i)).toBeInTheDocument();
    expect(screen.getByText("Checking this build with the service.")).toBeInTheDocument();
    act(() => void vi.advanceTimersByTime(3_000));
    expect(screen.getByText("0:17")).toBeInTheDocument();
    act(() => useCompatibility.setState({ status: "allowed" }));
    expect(screen.queryByText(/waking the server/i)).not.toBeInTheDocument();
  } finally {
    vi.useRealTimers();
  }
});

// A check that comes later in a running session (the app was already open once) is its own wait: it counts from its own start, not from a launch hours ago.
it("counts a later re-check from its own start, not from the launch", () => {
  vi.useFakeTimers();
  try {
    launchClock.setLaunchedAt(Date.now() - 2 * 3600_000);
    useCompatibility.setState({ status: "allowed" });
    render(
      <CompatibilityGate>
        <button>Editing surface</button>
      </CompatibilityGate>,
    );
    act(() => useCompatibility.setState({ status: "checking" })); // checked again, hours into the session
    expect(screen.queryByText(/waking the server/i)).not.toBeInTheDocument();
    act(() => void vi.advanceTimersByTime(3_000));
    expect(screen.getByRole("status").textContent).toBe("Waking the server…");
    expect(screen.getByText("0:03")).toBeInTheDocument();
  } finally {
    vi.useRealTimers();
  }
});

it("says nothing of it on a warm start, where the check answers within a second or two", () => {
  vi.useFakeTimers();
  try {
    launchClock.setLaunchedAt(Date.now() - 1_500);
    render(
      <CompatibilityGate>
        <button>Editing surface</button>
      </CompatibilityGate>,
    );
    expect(screen.queryByText(/waking the server/i)).not.toBeInTheDocument();
  } finally {
    vi.useRealTimers();
  }
});

// Nothing goes on until the person picks Update, Retry Check or Quit, and a check can end that way while they are in
// another window (a later check in a running session): they are called to it, once, and not while the check is only out.
it("calls the person to a build that must be updated or could not be verified, and not while it is being checked", () => {
  render(
    <CompatibilityGate>
      <button>Editing surface</button>
    </CompatibilityGate>,
  );
  expect(attention.askForAttention).not.toHaveBeenCalled();
  act(() => useCompatibility.setState({ status: "required" }));
  expect(attention.askForAttention).toHaveBeenCalledTimes(1);
  act(() => useCompatibility.setState({ status: "allowed" }));
  act(() => useCompatibility.setState({ status: "checking" }));
  expect(attention.askForAttention).toHaveBeenCalledTimes(1);
  act(() =>
    useCompatibility.setState({ status: "unverified", error: "Couldn't verify this build." }),
  );
  expect(attention.askForAttention).toHaveBeenCalledTimes(2);
});

it.each(["required", "unverified"] as const)(
  "never says the server is waking when the check has already ended as %s",
  (status) => {
    vi.useFakeTimers();
    try {
      launchClock.setLaunchedAt(Date.now() - 60_000);
      useCompatibility.setState({
        status,
        error: status === "unverified" ? "Couldn't verify this build." : null,
      });
      render(
        <CompatibilityGate>
          <button>Editing surface</button>
        </CompatibilityGate>,
      );
      expect(screen.queryByText(/waking the server/i)).not.toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  },
);

// The update feed offers the shipped app, which would take the testers' app's place.
it("offers a refused testers' app no update, and says to install the newest test build", () => {
  const refused = () => {
    useCompatibility.setState({ status: "required" });
    return render(
      <CompatibilityGate>
        <p>Editing surface</p>
      </CompatibilityGate>,
    );
  };
  const shipped = refused();
  expect(screen.getByRole("button", { name: "Update" })).toBeInTheDocument();
  shipped.unmount();
  vi.stubGlobal("__ARTDADDY_BUILD__", { production: false, tester: true });
  refused();
  expect(screen.queryByRole("button", { name: "Update" })).not.toBeInTheDocument();
  expect(screen.getByText(/install the newest test build/i)).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Quit" })).toBeEnabled();
});
