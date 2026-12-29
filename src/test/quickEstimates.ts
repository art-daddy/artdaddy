// The Export window's two estimates on a PC that makes every export in well under a minute: the stand-in for components/useExportEstimates.ts in the window's tests of what it shows and
// sends once it is open (`vi.mock("./useExportEstimates", () => import("../test/quickEstimates"))`). On such a PC the window opens on Quality and draws no line of times, the rule for an
// export of a minute or less (timeline/exportStart.ts). It answers even where the real hook has nothing to answer, a window mounted without a workload: those tests leave the workload out
// to keep the app's look at the encoder away, not to test a window without estimates. Where the window starts on every other PC, a window without a workload included, is walked with the
// real hook in ExportSettingsView.start.test.tsx.
import type { ChoiceEstimates } from "../timeline/exportEstimates";

export const QUICK_ESTIMATES: ChoiceEstimates = Object.freeze({
  quality: Object.freeze({ seconds: 40, guessed: false, finalBytes: null }),
  fast: Object.freeze({ seconds: 20, guessed: false, finalBytes: null }),
});

export function useExportEstimates(): ChoiceEstimates {
  return QUICK_ESTIMATES;
}
