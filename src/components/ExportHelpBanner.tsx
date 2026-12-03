// The slow-export banner for one export, joined to the exporter's watch: it reads that export's banner state, answers Keep going through the queue (which refuses a click that comes after the render is over), and is not
// drawn for an export that is being cancelled. The chat card and the Export dialog each mount one and read the same state, so answering in either closes both. While one of the export's questions is up (no progress for
// the rule's interval: Keep waiting / Stop; still exporting after 4 hours: Keep going / Stop) the question takes the banner's place.
import { useSyncExternalStore } from "react";

import { liveFeedOf, useExportJob } from "../store/exportJob";
import { attempts } from "../timeline/exportAttempts";
import { helpOf3c, subscribeHelp3c } from "../timeline/exportHelpWatch";
import { keepExportGoing } from "../timeline/exportKeepGoing";
import { listExportRecords, subscribeExports } from "../timeline/exportQueue";
import ExportStallQuestion from "./ExportStallQuestion";
import SlowBanner from "./SlowBanner";

export default function ExportHelpBanner({
  jobId,
  onCancel,
  onSwitchToQuick,
  from = "card",
}: {
  /** Any attempt's id of the export. */
  jobId: string;
  onCancel: () => void;
  /** Starts the export again as a Quick export; given only where Quick exists. */
  onSwitchToQuick?: (jobId: string) => void;
  /** Where the banner is shown: the chat card or the Export dialog (the no-progress question tells who answered). */
  from?: "card" | "dialog";
}): JSX.Element | null {
  const id = attempts.current(jobId);
  const state = useSyncExternalStore(
    subscribeHelp3c,
    () => helpOf3c(id),
    () => null,
  );
  const rows = useSyncExternalStore(subscribeExports, listExportRecords, listExportRecords);
  const asking = useExportJob((s) => {
    const feed = liveFeedOf(s, jobId);
    return feed?.asking === true || feed?.askingLong === true;
  });
  if (rows.find((row) => row.job_id === id)?.cancelling) return null;
  if (asking) return <ExportStallQuestion jobId={jobId} from={from} onStop={onCancel} />;
  if (!state) return null;
  const kind = state.view.kind === "quiet" ? "quiet" : "slow";
  return (
    <SlowBanner
      key={state.view.kind}
      view={state.view}
      keptGoing={state.keptGoing}
      mayWarnAgain={state.mayWarnAgain}
      onKeepGoing={() => keepExportGoing(jobId, kind)}
      onCancel={onCancel}
      onSwitchToQuick={onSwitchToQuick ? () => onSwitchToQuick(id) : undefined}
    />
  );
}
