// "Compact now" in the context ring's details (art-daddy/backlog#229). The compaction flow hands its opener here; until
// it does, the button does nothing at all, and a press made then must not wait to open a compaction (a paid call)
// later. Each case loads the module afresh: what the button does lives in it.
import { beforeEach, describe, expect, it, vi } from "vitest";

let compact: typeof import("./compactNow");

beforeEach(async () => {
  vi.resetModules();
  compact = await import("./compactNow");
});

describe("Compact now", () => {
  it("does nothing, and does not throw, before the compaction flow provides what it does", () => {
    expect(() => compact.compactNow()).not.toThrow();
    expect(() => compact.compactNowNotWiredYet()).not.toThrow();
  });

  it("does not keep a press made before it was wired, to run it once it is", () => {
    compact.compactNow();
    compact.compactNow();
    const open = vi.fn();
    compact.provideCompactNow(open);
    expect(open).not.toHaveBeenCalled();
  });

  it("runs the provided opener once for each press", () => {
    const open = vi.fn();
    compact.provideCompactNow(open);
    compact.compactNow();
    expect(open).toHaveBeenCalledTimes(1);
    compact.compactNow();
    expect(open).toHaveBeenCalledTimes(2);
  });

  it("does nothing again once the opener is taken back", () => {
    const open = vi.fn();
    const takeBack = compact.provideCompactNow(open);
    takeBack();
    compact.compactNow();
    expect(open).not.toHaveBeenCalled();
  });

  it("is not unwired by an older opener taken back after a newer one was provided", () => {
    const older = vi.fn();
    const newer = vi.fn();
    const takeBackOlder = compact.provideCompactNow(older);
    const takeBackNewer = compact.provideCompactNow(newer);
    takeBackOlder();
    compact.compactNow();
    expect(newer).toHaveBeenCalledTimes(1);
    expect(older).not.toHaveBeenCalled();
    takeBackNewer();
    takeBackOlder(); // taken back twice: still nothing to remove
    compact.compactNow();
    expect(newer).toHaveBeenCalledTimes(1);
    expect(older).not.toHaveBeenCalled();
  });
});
