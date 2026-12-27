// How the Graphics chip row tells the Export dialog's front what it knows, so the front can say a saved Off, or an NVIDIA driver too old for the chip,
// while "Advanced settings" is closed (#608; the words and the rule are timeline/chipNotice.ts). The row is the one that reads the PC and owns the
// switch; the front only draws what it is told and asks the row to turn the chip back on. Without a provider (the old dialog, which draws the row
// on its front, or a row drawn alone) the row tells no one.
import { createContext } from "react";

import type { ChipNoticeFacts } from "../timeline/chipNotice";

export interface ChipRowReport {
  /** What the row knows, once its first look has answered. */
  readonly facts: ChipNoticeFacts;
  /** Sets the switch back to Auto exactly as the row's own Auto choice does: saved on this PC, the row looks again (the chip's test for this PC runs
   *  where it has not) and the dialog's encoder look asks again. The same function for the row's whole life. */
  readonly turnOn: () => void;
}

/** Told the row's report whenever it changes, and null when the row goes away. */
export const ChipRowReporter = createContext<((report: ChipRowReport | null) => void) | null>(null);
