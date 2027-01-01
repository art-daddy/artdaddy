// What happens when something a person adds doesn't fit the project (the rule is in timeline/canvasQuestion.ts). One answer for every
// project on this computer, whoever is signed in, so it is kept in the app and not in a project. Two places change it: the tick in the
// question, and the line in the Inspector.
import { create } from "zustand";

import {
  ASK_ME,
  pickCanvasChoice,
  readCanvasSetting,
  type CanvasChoice,
  type CanvasSetting,
} from "../timeline/canvasQuestion";

const KEY = "artdaddy:canvas-question";

function load(): CanvasSetting {
  try {
    return readCanvasSetting(localStorage.getItem(KEY));
  } catch {
    return ASK_ME;
  }
}

function save(setting: CanvasSetting): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(setting));
  } catch {
    /* private mode / quota: the choice lasts until the app closes */
  }
}

interface CanvasSettingState {
  setting: CanvasSetting;
  pick: (choice: CanvasChoice) => void;
}

export const useCanvasSetting = create<CanvasSettingState>((set) => ({
  setting: load(),
  pick: (choice) =>
    set((state) => {
      const setting = pickCanvasChoice(state.setting, choice, Date.now());
      save(setting);
      return { setting };
    }),
}));
