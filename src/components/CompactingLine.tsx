// The line a compaction shows in the chat while it runs: what is happening, and for how long once that is worth
// showing, with the same clock as the line under a running turn (StatusLine).
import { useEffect, useState } from "react";

import { Spinner } from "./ui";
import { clockText, SHOW_ELAPSED_AFTER_S } from "./waitStatus";

/** Re-reads the clock every second while mounted. */
function useNow(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  return now;
}

export default function CompactingLine({ since }: { since: number }) {
  const now = useNow();
  const elapsedS = Number.isFinite(since) ? Math.max(0, Math.floor((now - since) / 1000)) : 0;
  return (
    <div className="flex items-center gap-2 text-xs">
      <Spinner />
      <span role="status" className="shimmer">
        Compacting the conversation…
      </span>
      {elapsedS >= SHOW_ELAPSED_AFTER_S && (
        <span aria-hidden className="tabular-nums text-neutral-500">
          {clockText(elapsedS)}
        </span>
      )}
    </div>
  );
}
