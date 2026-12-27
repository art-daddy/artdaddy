// One clock for every live time the chat draws, read once a second. The line under a running turn and a running tool's
// own row both show how long the same call has run: each with a timer of its own, they were read in different instants
// and could disagree by a second side by side ("0:04" over "0:03").
import { useEffect, useState } from "react";

const listeners = new Set<(now: number) => void>();
let timer: ReturnType<typeof setInterval> | null = null;
/** The instant of the last tick, while the clock runs: a reader that starts between ticks reads that one too. */
let lastTick: number | null = null;

function tick(): void {
  const now = Date.now();
  lastTick = now;
  for (const listener of [...listeners]) listener(now);
}

/** The time, re-read every second while `active` (and the same instant for every reader); no timer while nothing reads. */
export function useNow(active = true): number {
  const [now, setNow] = useState(() => (timer && lastTick !== null ? lastTick : Date.now()));
  useEffect(() => {
    if (!active) return;
    if (!timer) {
      lastTick = Date.now();
      timer = setInterval(tick, 1000);
    }
    setNow(lastTick ?? Date.now());
    listeners.add(setNow);
    return () => {
      listeners.delete(setNow);
      if (listeners.size === 0 && timer) {
        clearInterval(timer);
        timer = null;
        lastTick = null;
      }
    };
  }, [active]);
  return now;
}
