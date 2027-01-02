// One-line warnings that belong to the project rather than to whatever the user just clicked.
//
// Everything else here reports through the control that started it (a toast next to the menu,
// an error on the export dialog). A project opened somewhere else has no such control: nobody
// asked for it, it is discovered during open, and it still has to reach the user.
import { create } from "zustand";

/** How long a passing line stays: as long as the app's other toasts. */
const PASSING_MS = 4000;
let passingTimer: ReturnType<typeof setTimeout> | undefined;

interface ProjectNotice {
  /** A warning: it stays until the person dismisses it. */
  message: string | null;
  /** Something the app did by itself: it goes away by itself too. */
  passing: string | null;
  notify: (message: string) => void;
  notifyPassing: (message: string) => void;
  clear: () => void;
}

export const useProjectNotice = create<ProjectNotice>((set) => ({
  message: null,
  passing: null,
  notify: (message) => set({ message }),
  notifyPassing: (passing) => {
    clearTimeout(passingTimer);
    passingTimer = setTimeout(() => set({ passing: null }), PASSING_MS);
    set({ passing });
  },
  clear: () => {
    clearTimeout(passingTimer);
    set({ message: null, passing: null });
  },
}));
