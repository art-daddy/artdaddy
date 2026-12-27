// The gate decides whether playback waits for the decoder. Both directions matter: not
// waiting is the reported bug (playhead runs over a frozen picture), and waiting forever
// would be worse than the bug it fixes.
import { describe, expect, it } from "vitest";

import { MAX_STALL_MS, StallGate } from "./stallGate";

const hold = (g: StallGate, dtMs: number): boolean => g.tick(dtMs).hold;

describe("StallGate", () => {
  it("does not hold while frames are arriving", () => {
    const g = new StallGate();
    expect(hold(g, 16)).toBe(false);
    expect(hold(g, 16)).toBe(false);
  });

  it("holds the clock once the compositor runs dry", () => {
    const g = new StallGate();
    g.setStarved(true);
    expect(hold(g, 16)).toBe(true);
  });

  it("gives up rather than freezing playback forever", () => {
    // A source that never decodes must not deadlock the transport. Past the ceiling the
    // clock runs again and the preview degrades to its old behaviour.
    const g = new StallGate(100);
    g.setStarved(true);
    let waited = 0;
    for (let i = 0; i < 1000 && hold(g, 16); i++) waited += 16;
    expect(waited).toBeGreaterThan(0);
    expect(waited).toBeLessThanOrEqual(100 + 16);
    expect(hold(g, 16)).toBe(false); // and it stays given up while still starved
  });

  it("waits the full ceiling, not one frame of it", () => {
    // An off-by-one that spends the budget in a single tick would make the fix inert.
    const g = new StallGate(MAX_STALL_MS);
    g.setStarved(true);
    let ticks = 0;
    while (hold(g, 16) && ticks < 10_000) ticks++;
    expect(ticks * 16).toBeGreaterThanOrEqual(MAX_STALL_MS);
  });

  it("resumes immediately when frames arrive", () => {
    const g = new StallGate();
    g.setStarved(true);
    expect(hold(g, 16)).toBe(true);
    g.setStarved(false);
    expect(hold(g, 16)).toBe(false);
  });

  it("gives a later stall its own full budget", () => {
    // The failure direction: carrying an exhausted budget forward would make every stall
    // after the first one silently do nothing.
    const g = new StallGate(100);
    g.setStarved(true);
    while (hold(g, 16));
    g.setStarved(false);
    g.setStarved(true);
    expect(hold(g, 16)).toBe(true);
  });

  it("ignores a repeated starve report instead of restarting the wait", () => {
    // The worker is edge-triggered, but a duplicate must not renew the budget - that is
    // how a bounded wait turns back into an unbounded one.
    const g = new StallGate(100);
    g.setStarved(true);
    let ticks = 0;
    while (ticks < 1000) {
      g.setStarved(true);
      if (!hold(g, 16)) break;
      ticks++;
    }
    expect(ticks * 16).toBeLessThanOrEqual(100 + 16);
  });

  it("reset() renews the budget without forgetting that we are starved", () => {
    // The bug this guards: the worker reports EDGES only. If pressing play cleared the
    // starved flag, a decoder that was already cold would never be reported again and the
    // clock would run straight through the stall - the original symptom, restored.
    const g = new StallGate(100);
    g.setStarved(true);
    while (hold(g, 16));
    g.reset(0);
    expect(hold(g, 16)).toBe(true);
  });

  it("cannot be starved of budget by a negative or absurd frame delta", () => {
    const g = new StallGate(100);
    g.setStarved(true);
    expect(hold(g, -1000)).toBe(true);
    expect(hold(g, NaN)).toBe(true);
  });

  // art-daddy/backlog#1152: a hold stops the sound and starts it again, which is heard; a picture a frame or two late
  // is not seen. Once a picture is drawn and keeps up, the gate lets a short lateness pass.
  const playOn = (g: StallGate, ms = 200): void => {
    g.drew(0, 0);
    for (let t = 0; t < ms; t += 16) g.tick(16);
  };

  it("lets a picture a frame or two late pass while playing", () => {
    const g = new StallGate();
    playOn(g);
    for (let i = 0; i < 3; i++) {
      g.setStarved(true);
      expect([hold(g, 16), hold(g, 16)]).toEqual([false, false]);
      g.setStarved(false);
      for (let t = 0; t < 48; t += 16) expect(hold(g, 16)).toBe(false);
    }
  });

  it("still holds, for a bounded time, a picture that stays late while playing", () => {
    const g = new StallGate(100, 100);
    playOn(g);
    g.setStarved(true);
    let passed = 0;
    while (!hold(g, 16) && passed < 10_000) passed += 16;
    expect(passed).toBeGreaterThanOrEqual(100 - 16);
    expect(passed).toBeLessThanOrEqual(100 + 16);
    let held = 16;
    while (hold(g, 16) && held < 10_000) held += 16;
    expect(held).toBeLessThanOrEqual(100 + 16);
  });

  it("runs a delayed tick no further than the grace left", () => {
    const g = new StallGate();
    playOn(g);
    g.setStarved(true);
    expect(g.tick(16)).toEqual({ runMs: 16, hold: false });
    expect(g.tick(280)).toEqual({ runMs: 84, hold: true });
  });

  it("holds at once a picture late again before the grace it spent is earned back", () => {
    // A decoder that keeps flapping must not run a whole grace each time.
    const g = new StallGate();
    playOn(g);
    g.setStarved(true);
    for (let t = 0; t < 96; t += 16) g.tick(16);
    g.setStarved(false);
    g.tick(16);
    g.setStarved(true);
    expect(g.tick(100).runMs).toBeLessThanOrEqual(16 + 4);
  });

  it("holds at once again after Play or a jump, until the picture has kept up", () => {
    const g = new StallGate();
    playOn(g);
    g.reset(0);
    g.setStarved(true);
    expect(hold(g, 16)).toBe(true);
  });

  it("gives no grace before a picture has been drawn", () => {
    // A worker still starting up names no stall at all, and draws nothing.
    const g = new StallGate();
    for (let t = 0; t < 400; t += 16) g.tick(16);
    g.setStarved(true);
    expect(hold(g, 16)).toBe(true);
  });

  it("does not count a picture drawn for a time before the jump, or ahead of the playhead", () => {
    for (const [atSec, nowSec] of [
      [1, 4.1],
      [6, 4.1],
    ]) {
      const g = new StallGate();
      g.reset(4);
      g.drew(atSec, nowSec);
      for (let t = 0; t < 200; t += 16) g.tick(16);
      g.setStarved(true);
      expect(hold(g, 16)).toBe(true);
    }
  });
});
