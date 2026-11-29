// The playback clock at its edges: reaching the end on the dot, a duration that grows under the
// playhead, a duration that is negative. Each is a frame the preview shows or a play button that
// does or does not respond.
import { describe, expect, it } from "vitest";

import { Transport } from "./transport";

describe("Transport at its edges", () => {
  it("stops when a tick lands exactly on the end, and a further tick stays there", () => {
    const t = new Transport(2);
    t.play();
    expect(t.tick(2000)).toBe(2);
    expect(t.playing).toBe(false);
    expect(t.tick(1000)).toBe(2);
  });

  it("keeps playing up to the last instant before the end", () => {
    const t = new Transport(2);
    t.play();
    expect(t.tick(1999)).toBeCloseTo(1.999, 9);
    expect(t.playing).toBe(true);
  });

  it("leaves the playhead where it is when the timeline grows, or shrinks to just past it", () => {
    const t = new Transport(10);
    t.seek(3);
    t.setDuration(20);
    expect(t.time).toBe(3);
    t.setDuration(3);
    expect(t.time).toBe(3);
    expect(t.duration).toBe(3);
  });

  it("a negative length is no length: nothing plays and seeking stays at 0", () => {
    const t = new Transport(-5);
    expect(t.duration).toBe(0);
    t.play();
    expect(t.playing).toBe(false);
    t.seek(4);
    expect(t.time).toBe(0);
  });

  it("plays on from where it was paused, not from the top", () => {
    const t = new Transport(10);
    t.play();
    t.tick(4000);
    t.pause();
    expect(t.playing).toBe(false);
    t.play();
    expect(t.time).toBe(4);
    expect(t.tick(1000)).toBe(5);
  });
});
