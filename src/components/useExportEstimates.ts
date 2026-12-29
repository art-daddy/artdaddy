// The Export window's two estimates for the project on screen (`choiceEstimates`, timeline/exportEstimates.ts), for the rule of where its Quality | Fast choice starts and the line of both times
// (timeline/exportStart.ts). Asked as the window opens and again whenever this PC's history of exports changes or `epoch` does (the person changed the Graphics chip switch, or the window's look at
// the encoder answered, which may have tested the chip).
import { useEffect, useState } from "react";

import { useExportJob } from "../store/exportJob";
import { choiceEstimates, type ChoiceEstimates } from "../timeline/exportEstimates";
import type { RenderWorkload } from "../timeline/renderPlan";

/** undefined while the first answer is awaited; null where there is no project or no answer (the look failed); else the two estimates. While it is asked again, the last answer for the same
 *  project stays, so the window does not flicker between two answers. */
export function useExportEstimates(
  workload: RenderWorkload | null,
  epoch: string | number = 0,
): ChoiceEstimates | null | undefined {
  const calibrations = useExportJob((s) => s.calibrations);
  const project = workload ? JSON.stringify(workload) : "";
  const key = `${project}|${epoch}`;
  const [answer, setAnswer] = useState<{
    readonly project: string;
    readonly estimates: ChoiceEstimates | null;
  } | null>(null);
  useEffect(() => {
    if (!workload) return;
    let stale = false;
    void choiceEstimates(workload, calibrations)
      .catch(() => null)
      .then((estimates) => {
        if (!stale) setAnswer({ project, estimates });
      });
    return () => {
      stale = true;
    };
  }, [workload, calibrations, key, project]);
  if (workload === null) return null;
  // An answer for another project is not this one's; one for the same project under an older history or epoch stands until the new one comes.
  return answer?.project === project ? answer.estimates : undefined;
}
