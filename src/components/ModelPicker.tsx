// The model picker inside the message box, at the left of its bottom row.
import { modelLabel, PICKER_MODELS } from "../store/chatControls";
import ChoiceMenu from "./ChoiceMenu";

const MODEL_CHOICES = PICKER_MODELS.map((value) => ({ value, label: modelLabel(value) }));

export default function ModelPicker({
  model,
  onChange,
}: {
  model: string;
  onChange: (model: string) => void;
}) {
  return (
    <ChoiceMenu
      name="Model"
      value={model}
      choices={MODEL_CHOICES}
      onChoose={onChange}
      menuClassName="bottom-[calc(100%+6px)] left-0 w-44"
    />
  );
}
