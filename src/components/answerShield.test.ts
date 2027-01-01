// One gesture gives one answer: the guard that a person's answers go through where the next question comes to the same place.
import { renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useAnswerShield } from "./answerShield";

beforeEach(() => vi.useFakeTimers({ toFake: ["Date"] }));
afterEach(() => vi.useRealTimers());

/** When each press that answers came, of these: when they come (ms), and which click of a gesture the system says each is. */
function answers(...presses: Array<[at: number, clicks: number]>): number[] {
  const { result } = renderHook(() => useAnswerShield());
  const counted: number[] = [];
  for (const [at, clicks] of presses) {
    vi.setSystemTime(20_000_000 + at);
    result.current(() => counted.push(at), clicks);
  }
  return counted;
}

describe("a press that belongs to the one before it does not answer", () => {
  it.each([
    ["a double-click", [0, 1], [120, 2]],
    ["a slow one", [0, 1], [450, 2]],
    ["one whose hand moved, which the system counts as two clicks", [0, 1], [450, 1]],
    ["one whose second press was held, or reached a busy app late", [0, 1], [3_000, 2]],
    ["more presses in a row, however long they take", [0, 1], [300, 1], [600, 1], [900, 1]],
  ] as Array<[string, ...Array<[number, number]>]>)("%s", (_, ...presses) => {
    expect(answers(...presses)).toEqual([0]);
  });
});

it("two answers half a second apart both count, and so does the first press after a double-click", () => {
  expect(answers([0, 1], [500, 1], [620, 2], [1_120, 1])).toEqual([0, 500, 1_120]);
});

it("a key answers at once: nothing slides under it", () => {
  expect(answers([0, 1], [50, 0], [100, 0])).toEqual([0, 50, 100]);
});
