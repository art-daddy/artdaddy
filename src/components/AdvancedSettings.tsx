// The door "Advanced settings" of the Export dialog's Quality / Fast view (design D2) and the region behind it: the Resolution row (while the window offers the choice: the owner's pick for
// art-daddy/backlog#609, variant (ii)), the Frame rate and File size rows and the Graphics chip row. Controlled: the view owns whether the door is open and every value, and this file only draws them.
// Every word comes from exportChoiceWords.ts.
//
// The region is ALWAYS mounted and carries the HTML `hidden` attribute while the door is closed (not a CSS class, so role queries skip it; not unmounted). The Graphics chip row inside it makes its
// first look when the dialog opens, and that look decides what Quality sends (spec F3): a row drawn only when the door is open would change what Quality sends.
import { useId, useLayoutEffect, useRef } from "react";

import { D2_WORDS } from "../timeline/exportChoiceWords";
import type { ExportQuality, ExportResolution } from "../timeline/exportOptions";
import ChipRow from "./ChipRow";
import { Field, selectCls } from "./exportFields";

export interface AdvancedSettingsProps {
  /** Whether the door is open. */
  open: boolean;
  /** The door was pressed. */
  onToggle: () => void;
  /** The sentence about the faster setting (0.28.0's), drawn first behind the door when not null. */
  fasterLine: string | null;
  /** The Resolution list, drawn first behind the door. Absent or with fewer than two entries: no row (the window without the choice draws it in front, and with one entry there is nothing to choose). */
  sizes?: { value: ExportResolution; label: string }[];
  /** The shown size. */
  resolution?: ExportResolution;
  onResolution?: (resolution: ExportResolution) => void;
  /** The Frame rate list (`null` is the project's own rate). The row is drawn only when it has two entries or more: with one there is nothing to choose. */
  rates: { value: number | null; label: string }[];
  /** The shown rate (`null`: the project's own). */
  fps: number | null;
  onFps: (fps: number | null) => void;
  /** The File size list. */
  qualities: { value: ExportQuality; label: string }[];
  quality: ExportQuality;
  onQuality: (quality: ExportQuality) => void;
  /** The Graphics chip row's basis. Null (no project): no row and no chip test, as in 0.28.0. */
  chip: null | {
    workload: { width: number; height: number; fps: number };
    /** The SHOWN size: the chip is tested at the size class the export will deliver. */
    resolution: ExportResolution;
    fps: number | null;
    /** The person changed what the app does about the chip (its switch, Try it again now). */
    onChange: () => void;
    /** The chip row's first look has answered, told before paint. */
    onDrawn: (drawn: boolean) => void;
  };
  /** Fast is the choice: the File size list is locked on Fast's own and greyed, with `fileSizeNote` under it, and the chip row's note for the passed state says what a Fast export does. */
  fastChosen?: boolean;
  /** The line under the locked File size list (Fast only). */
  fileSizeNote?: string | null;
}

// The note for the state where the chip passed its test; the other four states keep the row's own notes. The chip is used whenever it passed, so Quality and Fast say the same sentence; the two entries stay
// apart so that the dialog can word them apart again without touching the component.
const CHIP_NOTES = { auto_passed: D2_WORDS.chipNotePassed } as const;
const CHIP_NOTES_FAST = { auto_passed: D2_WORDS.chipNotePassedFast } as const;

const doorCls = "flex items-center gap-[7px] text-xs text-neutral-300";
const triangleCls =
  "inline-block h-0 w-0 border-y-[3.5px] border-l-[5px] border-y-transparent border-l-neutral-400";
// Under a row, in line with its list (the label's 80px and the 12px gap of `Field`).
const noteCls = "mt-0.5 pl-[92px] text-xs leading-snug text-neutral-400";

const rateValue = (value: number | null): string => (value === null ? "" : String(value));

export default function AdvancedSettings({
  open,
  onToggle,
  fasterLine,
  sizes = [],
  resolution = "source",
  onResolution,
  rates,
  fps,
  onFps,
  qualities,
  quality,
  onQuality,
  chip,
  fastChosen = false,
  fileSizeNote = null,
}: AdvancedSettingsProps): JSX.Element {
  const doorId = useId();
  const regionRef = useRef<HTMLDivElement>(null);
  // Closed, `hidden` takes the region out of the tab order and out of the accessibility tree in a browser; `inert` says the same to anything that does not read that attribute. A property, not a
  // prop: React 18 does not know the attribute.
  useLayoutEffect(() => {
    if (regionRef.current) regionRef.current.inert = !open;
  }, [open]);
  const fileSizeLocked = fastChosen;

  return (
    <>
      <button
        type="button"
        id={doorId}
        aria-expanded={open}
        aria-controls="export-advanced"
        onClick={onToggle}
        className={doorCls}
      >
        <span aria-hidden="true" className={`${triangleCls}${open ? " rotate-90" : ""}`} />
        {D2_WORDS.door}
      </button>
      {/* No flex or grid class on the region: its display would override `hidden`. */}
      <div
        ref={regionRef}
        id="export-advanced"
        data-testid="export-advanced"
        role="group"
        aria-labelledby={doorId}
        hidden={!open}
        className="mt-2.5 space-y-3"
      >
        {fasterLine !== null && (
          <p className="text-xs leading-snug text-neutral-400">{fasterLine}</p>
        )}
        {sizes.length >= 2 && (
          <Field label={D2_WORDS.resolutionLabel}>
            <select
              aria-label={D2_WORDS.resolutionName}
              value={resolution}
              onChange={(e) => onResolution?.(e.target.value as ExportResolution)}
              className={selectCls}
            >
              {sizes.map((entry) => (
                <option key={entry.value} value={entry.value}>
                  {entry.label}
                </option>
              ))}
            </select>
          </Field>
        )}
        {rates.length >= 2 && (
          <Field label={D2_WORDS.rateLabel}>
            <select
              aria-label={D2_WORDS.rateName}
              value={rateValue(fps)}
              onChange={(e) => onFps(e.target.value === "" ? null : Number(e.target.value))}
              className={selectCls}
            >
              {rates.map((rate) => (
                <option key={rateValue(rate.value)} value={rateValue(rate.value)}>
                  {rate.label}
                </option>
              ))}
            </select>
          </Field>
        )}
        <div>
          <Field label={D2_WORDS.fileSizeLabel}>
            <select
              aria-label={D2_WORDS.fileSizeName}
              value={quality}
              disabled={fileSizeLocked}
              onChange={(e) => onQuality(e.target.value as ExportQuality)}
              className={`${selectCls} disabled:cursor-not-allowed disabled:opacity-50`}
            >
              {qualities.map((entry) => (
                <option key={entry.value} value={entry.value}>
                  {entry.label}
                </option>
              ))}
            </select>
          </Field>
          {fileSizeLocked && fileSizeNote !== null && fileSizeNote !== "" && (
            <p className={noteCls}>{fileSizeNote}</p>
          )}
        </div>
        {chip !== null && (
          <ChipRow
            workload={chip.workload}
            resolution={chip.resolution}
            fps={chip.fps}
            onChange={chip.onChange}
            onDrawn={chip.onDrawn}
            notes={fastChosen ? CHIP_NOTES_FAST : CHIP_NOTES}
          />
        )}
      </div>
    </>
  );
}
