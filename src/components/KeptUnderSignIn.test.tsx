import { act, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { useAuth } from "../store/auth";
import KeptUnderSignIn from "./KeptUnderSignIn";

const initial = useAuth.getState();
afterEach(() => {
  vi.restoreAllMocks();
  useAuth.setState(initial, true);
});

// An editor opened before its saved sign-in was confirmed (art-daddy/backlog#224) stays mounted, hidden, while the
// sign-in screen takes its place: nothing in it goes on being heard there.
describe("KeptUnderSignIn", () => {
  it("stops what was playing in the editor when the sign-in screen takes its place", () => {
    const paused = vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
    useAuth.setState({ early: true, status: "checking" });
    render(
      <KeptUnderSignIn>
        <video data-testid="source" />
        <audio data-testid="voice" />
      </KeptUnderSignIn>,
    );
    expect(paused).not.toHaveBeenCalled();
    act(() => useAuth.setState({ status: "locked" }));
    expect(paused).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId("source")).not.toBeVisible();
  });
});
