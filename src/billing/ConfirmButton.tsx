// The answer to a billing question: the button that changes the plan or starts a payment once the person has seen what
// it does (the #243 review's F1, 20 Dec 2026). A double-click on "Downgrade to Pro" asked the question with its first
// click and answered it with its second, because the question's Downgrade had appeared under the pointer, and the plan
// moved with nobody agreeing to it. No part of the gesture that asks a question may answer it, so an answer takes a
// press only when
// - it has been on screen, enabled and asking the same question, for CONFIRM_ARM_MS: a new question in its place, or the
//   button coming back from busy, starts the wait again;
// - the press began on it after that: a press begun before, and let go after, is still part of the asking;
// - the press is not the second or a later click of a double- or triple-click (the click's `detail`).
// Enter and Space, which the browser reports as a click with no count, answer once the wait is over. Nothing puts the
// keyboard on an answer (the downgrade question starts on Keep), so a key held from the asking cannot answer either.
// Until it is ready a screen reader hears it as unavailable, and it looks the same throughout: the wait is shorter than a
// person takes to read the question. Not covered: once an answer has been taken, the screen is busy and its other
// buttons off until the server answers, but a click can still land on what the screen shows after that.
import { useLayoutEffect, useRef, useState } from "react";
import type { ComponentProps, MouseEvent, PointerEvent } from "react";

import { Button } from "../components/ui";

/** How long an answer waits, after it appears, before a press can give it. */
export const CONFIRM_ARM_MS = 500;

type ConfirmButtonProps = Omit<ComponentProps<typeof Button>, "onClick" | "aria-disabled"> & {
  /** What is being asked. When it changes, the answer waits again, so a press meant for one question cannot answer the
   *  next one shown in its place. */
  question: string;
  onConfirm: () => void;
};

export default function ConfirmButton({
  question,
  onConfirm,
  disabled,
  onPointerDown,
  ...props
}: ConfirmButtonProps) {
  const [ready, setReady] = useState(false);
  // What the handlers read: the wait ends for them the moment the timer fires, not at the next render.
  const live = useRef({ ready: false, pressed: false });
  // A layout effect, so a new question is never painted, or pressed, while the last one's wait is over.
  useLayoutEffect(() => {
    live.current = { ready: false, pressed: false };
    setReady(false);
    if (disabled) return;
    const timer = window.setTimeout(() => {
      live.current.ready = true;
      setReady(true);
    }, CONFIRM_ARM_MS);
    return () => window.clearTimeout(timer);
  }, [question, disabled]);
  return (
    <Button
      {...props}
      disabled={disabled}
      aria-disabled={ready ? undefined : true}
      onPointerDown={(e: PointerEvent<HTMLButtonElement>) => {
        live.current.pressed = live.current.ready;
        onPointerDown?.(e);
      }}
      onClick={(e: MouseEvent<HTMLButtonElement>) => {
        const { ready: waited, pressed } = live.current;
        live.current.pressed = false;
        // `detail` counts the clicks of one gesture: 1 for a click, 2 and up for the rest of a double- or triple-click, 0
        // for a key.
        if (!waited || e.detail > 1 || (e.detail === 1 && !pressed)) return;
        onConfirm();
      }}
    />
  );
}
