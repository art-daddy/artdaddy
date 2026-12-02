import { useEffect } from "react";

import { askForAttention } from "../lib/attention";

/** For a dialog or a screen that waits on the person: from the moment `waiting` turns true, the system is asked to
 *  call them if the window is not in front (lib/attention.ts decides, once per absence). Every dialog that covers
 *  the window or says it is modal calls this, or sits in `Overlay`, which does (attention.conformance.test.ts). */
export function useAskForAttention(waiting: boolean): void {
  useEffect(() => {
    if (waiting) void askForAttention();
  }, [waiting]);
}

/** The same for a wait that is one state of a larger screen: rendered while that state lasts, it draws nothing. */
export function WaitingOnPerson(): null {
  useAskForAttention(true);
  return null;
}
