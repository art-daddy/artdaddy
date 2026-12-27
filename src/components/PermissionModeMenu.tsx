// The permission mode under the message box: "Ask" (once "Default permissions") and "Auto" (once "Autopilot"). Only the
// names and their sentences changed (the owner, 11 Dec 2026); what each mode lets the agent do did not, and the values
// stored and sent stay "default" and "autopilot".
import type { ApprovalMode } from "../api/types";
import ChoiceMenu, { type MenuChoice } from "./ChoiceMenu";

const MODE_NAMES: Readonly<Record<ApprovalMode, { label: string; tip: string }>> = {
  default: {
    label: "Ask",
    tip: "You're asked before anything that spends credits or deletes.",
  },
  autopilot: {
    label: "Auto",
    tip: "Works on its own to finish the job; it doesn't ask you before generating.",
  },
};

/** The modes as the menu lists them, Ask first. */
export const MODE_CHOICES: readonly MenuChoice<ApprovalMode>[] = (
  ["default", "autopilot"] as const
).map((value) => ({ value, ...MODE_NAMES[value] }));

export default function PermissionModeMenu({
  mode,
  onChange,
}: {
  mode: ApprovalMode;
  onChange: (mode: ApprovalMode) => void;
}) {
  return (
    <ChoiceMenu
      name="Permissions"
      value={mode}
      choices={MODE_CHOICES}
      onChoose={onChange}
      caret
      menuClassName="bottom-[calc(100%+4px)] left-0 w-[140px]"
    />
  );
}
