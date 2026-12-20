// The Export window's speed figure for Fast: `fastSpeedRatio` (timeline/fastFigure.ts) for the project on screen, asked again whenever this PC's history of exports changes or `epoch` does (the
// person changed the Graphics chip switch, or the window's look at the encoder answered, which may have tested the chip). Null while it is asked, where there is no project, and where either
// estimate is not a measured time.
import { useEffect, useState } from "react";

import { useExportJob } from "../store/exportJob";
import { fastSpeedRatio } from "../timeline/fastFigure";
import type { RenderWorkload } from "../timeline/renderPlan";

export function useFastRatio(
  workload: RenderWorkload | null,
  epoch: string | number = 0,
): number | null {
  const calibrations = useExportJob((s) => s.calibrations);
  const key = `${workload ? JSON.stringify(workload) : ""}|${epoch}`;
  const [answer, setAnswer] = useState<{
    readonly key: string;
    readonly history: typeof calibrations;
    readonly ratio: number | null;
  } | null>(null);
  useEffect(() => {
    if (!workload) return;
    let stale = false;
    void fastSpeedRatio(workload, calibrations)
      .catch(() => null)
      .then((ratio) => {
        if (!stale) setAnswer({ key, history: calibrations, ratio });
      });
    return () => {
      stale = true;
    };
  }, [workload, calibrations, key]);
  // An answer for other settings or another history is not the one on screen.
  return workload !== null && answer?.key === key && answer.history === calibrations
    ? answer.ratio
    : null;
}
