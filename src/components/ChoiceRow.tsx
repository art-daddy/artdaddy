// The Quality | Fast toggle of the Export window (design D2, the owner's pick for art-daddy/backlog#609, variant (ii)): one radio group of two segments, drawn low in the window just above the door.
// Every word comes from exportChoiceWords.ts. The one white line under it is the view's (`resolveChoice(...).line`); this row draws the two segments only, with no figure and no tooltip.
import type { Choice } from "../timeline/exportChoiceView";
import { D2_WORDS } from "../timeline/exportChoiceWords";

export interface ChoiceRowProps {
  /** The selected choice: the checked radio follows it. Null: neither is checked (the person picks). */
  choice: Choice | null;
  /** A pick of either radio. Called from onChange and from onClick, because picking the radio that is already checked fires a click but no change: the handler must be idempotent. */
  onPick: (choice: Choice) => void;
}

const groupCls = "inline-flex rounded-md border border-edge bg-[#0f0f11] p-0.5";
// The radio itself is drawn as its segment (sr-only keeps it in the page, focusable and named by its label): the checked one lights up, and keyboard focus rings the segment.
const segmentCls =
  "min-w-[96px] cursor-pointer select-none rounded px-3.5 py-1 text-center text-sm leading-5 text-neutral-400 has-[:checked]:bg-[#2c2c33] has-[:checked]:text-neutral-100 has-[:checked]:shadow-[inset_0_0_0_1px_#3A3A44] has-[:focus-visible]:outline has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-1 has-[:focus-visible]:outline-accent";

const SEGMENTS: readonly { value: Choice; word: string }[] = [
  { value: "quality", word: D2_WORDS.choiceQuality },
  { value: "fast", word: D2_WORDS.choiceFast },
];

export default function ChoiceRow({ choice, onPick }: ChoiceRowProps): JSX.Element {
  return (
    <div
      role="radiogroup"
      aria-label={D2_WORDS.choiceGroupName}
      data-testid="export-choice"
      className={groupCls}
    >
      {SEGMENTS.map((segment) => (
        <label key={segment.value} className={segmentCls}>
          <input
            type="radio"
            name="export-choice"
            value={segment.value}
            checked={choice === segment.value}
            onChange={() => onPick(segment.value)}
            onClick={() => onPick(segment.value)}
            className="sr-only"
          />
          <span>{segment.word}</span>
        </label>
      ))}
    </div>
  );
}
