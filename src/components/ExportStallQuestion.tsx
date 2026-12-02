// The export's questions, as the chat card and the Export dialog show them. The app never stops an export for making no
// progress, nor for running long (the owner, 2 Dec 2026, art-daddy/backlog#286): it asks the person. An export that has
// made no progress for the rule's interval asks "No progress for 3 min: Keep waiting / Stop"; one that has been running for
// four hours asks once "Still exporting after 4 hours: Keep going / Stop", and runs on whatever the answer. The questions
// are the exporter's watch's (exportTrace.ts RunWatch), never both at once: the no-progress one goes by itself when the
// export moves again, Keep waiting and Keep going answer in the queue, and Stop is the person's cancel, through the same door
// as the card's Cancel. Answering in either place closes both.
import { useState } from "react";

import { liveFeedOf, useExportJob } from "../store/exportJob";
import { keepGoingOnLongExport, keepWaitingOnExport } from "../timeline/exportQueue";
import {
  describeLongRunQuestion,
  describeNoProgressQuestion,
  KEEP_GOING_WORDS,
  KEEP_WAITING_WORDS,
  STOP_WORDS,
} from "../timeline/exportWords";
import { cn } from "./ui";

const quiet = "rounded px-1.5 py-0.5 text-[11px] text-neutral-400 hover:bg-neutral-800";
const primary =
  "rounded-md bg-neutral-100 px-2.5 py-1 text-xs font-medium text-neutral-900 hover:bg-white";

export default function ExportStallQuestion({
  jobId,
  from,
  onStop,
}: {
  /** Any attempt's id of the export. */
  jobId: string;
  /** Where it is shown, which the story tells as who answered. */
  from: "card" | "dialog";
  /** The person's cancel of this export from where the question is shown. */
  onStop: () => void;
}): JSX.Element | null {
  const feed = useExportJob((s) => liveFeedOf(s, jobId));
  const [stopping, setStopping] = useState(false);
  if (stopping || !feed || (feed.stage !== "preparing" && feed.stage !== "rendering")) return null;
  const long = !feed.asking && feed.askingLong === true;
  if (!feed.asking && !long) return null;
  return (
    <div
      role="group"
      aria-label={long ? "export running for hours" : "export made no progress"}
      data-testid={long ? "export-long-run-question" : "export-stall-question"}
      className="mt-2 rounded-md border border-amber-500/40 bg-amber-500/5 p-2"
    >
      <div className="font-medium text-neutral-100">
        {long ? describeLongRunQuestion() : describeNoProgressQuestion(feed, Date.now())}
      </div>
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <button
          type="button"
          onClick={() =>
            long ? keepGoingOnLongExport(jobId, from) : keepWaitingOnExport(jobId, from)
          }
          className={primary}
        >
          {long ? KEEP_GOING_WORDS : KEEP_WAITING_WORDS}
        </button>
        <button
          type="button"
          onClick={() => {
            setStopping(true);
            onStop();
          }}
          className={cn(quiet, "hover:text-red-400")}
        >
          {STOP_WORDS}
        </button>
      </div>
    </div>
  );
}
