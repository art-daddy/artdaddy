import { useCallback, useRef } from "react";

/** How soon after a press the next one still belongs to it: the double-click time Windows and macOS start with. */
export const ANSWER_SHIELD_MS = 500;

/** A double-click on an answer must not also answer the next question, which appears under the cursor the
 *  moment the first is answered. A person's answers from one place (a dialog, the cards in the chat) wrap in
 *  the guard it returns: of the presses of one gesture only the first answers. A press belongs to the one
 *  before it when it comes within {@link ANSWER_SHIELD_MS} of it, or when the system counts it as a later click
 *  of the same gesture (`clicks`, the `detail` of the click), however late it gets here. A key (`clicks` 0)
 *  answers at once: nothing slides under it. An assistant's answer never passes through here. */
export function useAnswerShield(): (act: () => void, clicks?: number) => void {
  const last = useRef(0);
  return useCallback((act: () => void, clicks = 1) => {
    if (clicks === 0) return act();
    const now = Date.now();
    // A clock that stepped backwards (a time sync, waking from sleep) makes the gap negative: that is not
    // "just now", and must not swallow a person's answers until the clock catches up.
    const gap = now - last.current;
    last.current = now;
    if (clicks > 1 || (gap >= 0 && gap < ANSWER_SHIELD_MS)) return;
    act();
  }, []);
}
