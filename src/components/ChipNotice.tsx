// The line about the graphics chip on the front of the Export dialog's D2 view, under the closed "Advanced settings" door (#608): a saved Off with the
// one click back to Auto, or the NVIDIA driver hint. The rule and the words are timeline/chipNotice.ts; what it knows comes from the Graphics chip
// row (chipRowReport.ts). The view draws it only while the door is closed: open, the row says the same in its own place.
import { chipNotice, CHIP_NOTICE_WORDS } from "../timeline/chipNotice";
import type { ChipRowReport } from "./chipRowReport";

export default function ChipNotice({
  report,
  onTurnedOn,
}: {
  /** What the Graphics chip row last told the view, or null before it has answered or without a row. */
  report: ChipRowReport | null;
  /** Called after the click back to Auto, which takes the line (and the button with it) away: where focus goes next is the view's to say. */
  onTurnedOn?: () => void;
}): JSX.Element | null {
  const line = report ? chipNotice(report.facts) : null;
  if (report === null || line === null) return null;

  const turnOn = (): void => {
    report.turnOn();
    onTurnedOn?.();
  };

  return (
    <p data-testid="chip-notice" className="text-xs leading-snug text-neutral-300">
      {line.text}
      {line.action === "turn_on" && (
        <>
          {" "}
          <button
            type="button"
            onClick={turnOn}
            className="underline underline-offset-2 hover:text-neutral-100"
          >
            {CHIP_NOTICE_WORDS.turnOn}
          </button>
        </>
      )}
    </p>
  );
}
