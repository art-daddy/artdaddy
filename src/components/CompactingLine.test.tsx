import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import CompactingLine from "./CompactingLine";

const CLOCK = /\d+:\d\d/;
const tick = (ms: number) => act(() => void vi.advanceTimersByTime(ms));

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-11T10:00:00Z"));
});
afterEach(() => {
  cleanup();
  vi.clearAllTimers();
  vi.useRealTimers();
});

describe("CompactingLine: while a compaction runs", () => {
  it("says what it is doing, and shows a clock only from 3 seconds on, counting each second", () => {
    const { container } = render(<CompactingLine since={Date.now()} />);
    expect(screen.getByRole("status").textContent).toBe("Compacting the conversation…");
    expect(container.textContent).not.toMatch(CLOCK);

    tick(2_999);
    expect(container.textContent).not.toMatch(CLOCK);
    tick(1);
    expect(container.textContent).toContain("0:03");

    tick(3_000);
    expect(container.textContent).toContain("0:06");
    tick(1_000);
    expect(container.textContent).toContain("0:07");
    expect(container.textContent).not.toContain("0:06");
  });

  it("measures from when the compaction began, not from when the line appeared", () => {
    const { container } = render(<CompactingLine since={Date.now() - 125_000} />);
    expect(container.textContent).toContain("2:05");
  });

  it("stops its timer when it goes away", () => {
    const { unmount } = render(<CompactingLine since={Date.now()} />);
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    unmount();
    expect(vi.getTimerCount()).toBe(0);
  });
});
