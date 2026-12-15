// The one line about the graphics chip on the front of the Export dialog, drawn under "Advanced settings" while that door is closed (#608). The
// chip's switch and its hints live behind the door, in the Graphics chip row, so a saved Off (the chip is then never tested, offered or used
// again) and an NVIDIA driver too old for the chip were invisible to anyone who never opened it. This module decides which of the two, if either,
// the front says, and holds the words. A pure function of what the row already knows: nothing here reads the PC, tests a chip or reads a flag.
//
// One line, never two, and Off wins: while the switch is Off the chip is not tested, so its driver does not matter yet. Once the person turns the
// chip back on, the row tests it again, and if it fails with an old driver the row's hint comes back and the line becomes the driver line.
//
// "Take longer" is said exactly where the row's own Off note says what Off costs (chipRow.ts, the rule of 19 Nov 2026): the chip passed its test
// for this picture's size, nothing has set it aside and the server's switches allow it. Where Off costs nothing the PC knows of (never tested,
// a test too long ago to remember, did not pass, set aside, a size the chip does not serve, the switches off) the line says only where exports
// run. The same rule marks the Off choice as slower. It is asked of the row's own model, so the line and the row cannot disagree.
import type { ChipAdvice } from "./chipAdvice";
import type { ChipPref } from "./chipPref";
import { CHIP_OFF_COST, chipRowModel, type ChipRowInput } from "./chipRow";

/** What the Graphics chip row knows, as it tells the front. */
export interface ChipNoticeFacts {
  /** The app found a chip of a known maker on this PC. */
  readonly found: boolean;
  readonly pref: ChipPref;
  /** What the chip's test for the delivered picture's size says, or the one remembered: `unknown` when there is none. */
  readonly verdict: ChipRowInput["verdict"];
  /** The chip stopped an export and is set aside for a day. */
  readonly setAside: boolean;
  /** The server's switches that let a chip be used at all are on. */
  readonly flagsOn: boolean;
  /** The delivered picture is in a size class the chip serves. */
  readonly sizeServed: boolean;
  /** The row's hint, where it shows one (only once it has settled on Auto); null otherwise. */
  readonly advice: ChipAdvice | null;
}

export type ChipNoticeKind = "off" | "nvidia_driver";

export interface ChipNoticeLine {
  readonly kind: ChipNoticeKind;
  readonly text: string;
  /** The one click the line offers: the switch back to Auto, only on the Off line. */
  readonly action: "turn_on" | null;
}

/** The words. Drafts for the owner's review: no number and no multiplier, because nothing on this PC has measured one. */
export const CHIP_NOTICE_WORDS = {
  off: "Graphics chip is off, so exports use the processor.",
  offTakesLonger: "Graphics chip is off, so exports use the processor and take longer.",
  turnOn: "Turn it back on",
  /** Beside the Off choice of the Graphics chip row, where Off costs speed. */
  offSlower: "(slower)",
} as const;

/** Whether switching the chip Off costs speed for this picture on this PC: exactly where the row's Off note says so. Plain data of any other
 *  shape is read as no: every read is guarded, so none makes it throw (the row's model reads whatever it is handed the same way). */
export function offCostsSpeed(facts: Partial<Record<keyof ChipNoticeFacts, unknown>>): boolean {
  if (facts === null || typeof facts !== "object") return false;
  // The row as it would stand with the switch on Off. Only its Off note ever ends with what Off costs.
  const row = chipRowModel({
    found: facts.found,
    pref: "off",
    testing: false,
    verdict: facts.verdict,
    setAside: facts.setAside,
    flagsOn: facts.flagsOn,
    quickFlagOn: true,
    sizeServed: facts.sizeServed,
  } as ChipRowInput);
  return row.note !== null && row.note.endsWith(CHIP_OFF_COST);
}

/** The front's line, or null for none. No chip, no line. Off: the Off line with the way back. Auto with the NVIDIA driver hint: that hint, word for
 *  word. Anything else, the Intel hint included (it is about a chip the app cannot see, and stays in the row): no line. Plain data of any other
 *  shape is read as no line: every read is guarded, so none makes it throw. */
export function chipNotice(facts: ChipNoticeFacts | null | undefined): ChipNoticeLine | null {
  if (facts === null || typeof facts !== "object") return null;
  const fields: Partial<Record<keyof ChipNoticeFacts, unknown>> = facts;
  if (fields.found !== true) return null;
  if (fields.pref === "off")
    return {
      kind: "off",
      text: offCostsSpeed(fields) ? CHIP_NOTICE_WORDS.offTakesLonger : CHIP_NOTICE_WORDS.off,
      action: "turn_on",
    };
  if (fields.pref !== "auto") return null;
  const advice = fields.advice as Partial<Record<keyof ChipAdvice, unknown>> | null | undefined;
  if (advice === null || typeof advice !== "object") return null;
  if (
    advice.kind !== "nvidia_driver" ||
    typeof advice.text !== "string" ||
    advice.text.trim() === ""
  )
    return null;
  return { kind: "nvidia_driver", text: advice.text, action: null };
}
