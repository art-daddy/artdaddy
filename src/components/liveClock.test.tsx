// The chat's one live clock (liveClock.ts): every reader sees the same instant, and no timer runs for nobody.
import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { useNow } from "./liveClock";

afterEach(() => vi.useRealTimers());

describe("the chat's live clock", () => {
  it("gives a reader that starts between two ticks the instant the others read", () => {
    vi.useFakeTimers();
    const first = renderHook(() => useNow());
    act(() => vi.advanceTimersByTime(1_000));
    act(() => vi.advanceTimersByTime(400));
    const second = renderHook(() => useNow());
    expect(second.result.current).toBe(first.result.current);
    for (let i = 0; i < 5; i++) {
      act(() => vi.advanceTimersByTime(350));
      expect(second.result.current).toBe(first.result.current);
    }
    first.unmount();
    second.unmount();
  });

  it("moves once a second", () => {
    vi.useFakeTimers();
    const reader = renderHook(() => useNow());
    const start = reader.result.current;
    act(() => vi.advanceTimersByTime(999));
    expect(reader.result.current).toBe(start);
    act(() => vi.advanceTimersByTime(1));
    expect(reader.result.current).toBe(start + 1_000);
    reader.unmount();
  });

  it("runs no timer while nothing reads it, one for many readers, and none after the last one goes", () => {
    vi.useFakeTimers();
    expect(vi.getTimerCount()).toBe(0);
    const idle = renderHook(() => useNow(false)); // a row from history
    expect(vi.getTimerCount()).toBe(0);
    const a = renderHook(() => useNow());
    const b = renderHook(() => useNow());
    expect(vi.getTimerCount()).toBe(1);
    a.unmount();
    expect(vi.getTimerCount()).toBe(1);
    b.unmount();
    expect(vi.getTimerCount()).toBe(0);
    idle.unmount();
  });
});
