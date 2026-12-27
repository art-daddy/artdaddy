// "Compact now" in the context ring's popover (the owner's decision 4, art-daddy/backlog#229). What compacting does,
// and the question it asks first (the optional focus), belong to the compaction flow, which hands its opener here:
// provideCompactNow(openCompactDialog). Until one is provided, the button calls compactNowNotWiredYet, which does
// nothing.

type CompactNowHandler = () => void;

/** The placeholder the ring calls until the compaction flow provides its own: it does nothing. */
export function compactNowNotWiredYet(): void {}

let handler: CompactNowHandler = compactNowNotWiredYet;

/** Make `fn` what "Compact now" does. Returns the way to take it back (only while it is still the one in place). */
export function provideCompactNow(fn: CompactNowHandler): () => void {
  handler = fn;
  return () => {
    if (handler === fn) handler = compactNowNotWiredYet;
  };
}

/** What the ring's "Compact now" calls. */
export function compactNow(): void {
  handler();
}
