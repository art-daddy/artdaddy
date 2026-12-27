import { useMemo } from "react";

import { serverQuietMs } from "../api/serverContact";
import { useLiveWait } from "../store/liveWait";
import { useModelDownload } from "../store/modelDownload";
import { useNow } from "./liveClock";
import { Spinner } from "./ui";
import { clockText, waitStatus } from "./waitStatus";

/** The line under a running turn: what it is waiting on, for how long, and after half a minute that
 *  it is still going and Stop is there. `waiting`: an approval card for the turn is up, so the line says it waits for
 *  the person's OK, with no spinner, even when the wait's own record was lost (backlog#840). */
export default function StatusLine({ waiting = false }: { waiting?: boolean }) {
  const round = useLiveWait((s) => s.round);
  const request = useLiveWait((s) => s.request);
  const calls = useLiveWait((s) => s.calls);
  const approvalSince = useLiveWait((s) => s.approvalSince);
  const retry = useLiveWait((s) => s.retry);
  const speechWaits = useLiveWait((s) => s.speechWaits);
  const downloadingModel = useModelDownload((s) => s.total > 0);
  const downloadingAnother = useModelDownload((s) => s.total > 0 && s.again);
  const speechTools = useMemo(() => speechWaits.map((w) => w.tool), [speechWaits]);
  const now = useNow();
  const status = waitStatus({
    round,
    request,
    serverQuietMs: serverQuietMs(now),
    calls,
    approvalSince: waiting ? (approvalSince ?? now) : approvalSince,
    retry,
    now,
    speechTools,
    downloadingModel,
    downloadingAnother,
  });

  return (
    <div className="flex flex-col gap-0.5 text-xs" data-testid="status-line">
      <div className="flex items-center gap-2">
        {status?.kind === "approval" ? null : <Spinner />}
        <span role="status" className={status?.kind === "approval" ? "text-amber-300" : "shimmer"}>
          {status ? `${status.label}…` : "working…"}
        </span>
        {status?.showElapsed && (
          <span aria-hidden className="tabular-nums text-neutral-500">
            {clockText(status.elapsedS)}
          </span>
        )}
      </div>
      {status?.hint && <p className="pl-6 text-[11px] text-neutral-500">{status.hint}</p>}
    </div>
  );
}
