import { useEffect } from "react";

/** A few milliseconds past the moment, so the redraw reads a clock that has passed it. */
const PAST_MS = 5;

/** One redraw at `at` (ms, on Date.now()'s clock), for words that change by the clock alone between two beats of the
 *  line's own redraw clock (exportWords.ts `nextWordsChangeAt`); none when `at` is null. Set again after every draw, so a
 *  clock that jumped (the PC slept) is read afresh. */
export function useRedrawAt(at: number | null, redraw: () => void): void {
  useEffect(() => {
    if (at === null) return;
    const id = setTimeout(redraw, Math.max(0, at - Date.now()) + PAST_MS);
    return () => clearTimeout(id);
  });
}
