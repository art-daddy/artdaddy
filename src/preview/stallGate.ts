// How long the playhead waits for the picture to catch up.
//
// The preview decodes off-thread, so at the start of playback (and after an edit swaps a
// decoder) there is a beat with no frame to show. The clock used to run straight through it:
// the playhead moved, audio played, and the canvas held one stale frame until decode caught
// up — so the user lost those seconds of their own video and heard them out of sync.
//
// Holding is only correct if it is both BOUNDED and imperceptibly short. Posters now cover
// decoder warm-up, so a multi-second hold only makes the Play button appear broken. Allow a
// few frames for an in-flight decode, then keep the transport responsive and degrade to the
// poster/stale-frame behaviour rather than delaying playback.
export const MAX_STALL_MS = 100;

// Once the picture has kept up this long, a lateness up to this long is let pass: a hold stops
// the sound and starts it again, which is heard, and a picture a few frames late is hardly seen
// (art-daddy/backlog#1152). Just after Play or a jump it holds at once.
export const HICCUP_MS = 100;

export class StallGate {
  private starved = false;
  private waitedMs = 0;
  private lateMs = 0;
  private keptUpMs = 0;

  constructor(
    private readonly ceilingMs: number = MAX_STALL_MS,
    private readonly hiccupMs: number = HICCUP_MS,
  ) {}

  /** Latest word from the preview worker. Recovery resets the budget, so a later stall
   *  gets its own full wait rather than inheriting an exhausted one. */
  setStarved(v: boolean): void {
    if (v === this.starved) return;
    this.starved = v;
    this.waitedMs = 0;
    this.lateMs = 0;
  }

  /** Whether the clock should HOLD this tick. Call exactly once per frame: it spends the
   *  wait budget. */
  hold(dtMs: number): boolean {
    const dt = dtMs > 0 ? dtMs : 0;
    if (!this.starved) {
      this.keptUpMs += dt;
      return false;
    }
    if (this.keptUpMs >= this.hiccupMs && this.lateMs < this.hiccupMs) {
      this.lateMs += dt;
      return false;
    }
    if (this.waitedMs >= this.ceilingMs) return false;
    this.waitedMs += dt;
    return true;
  }

  /** A fresh press of play, or a jump while playing, gets a full wait budget from the first frame.
   *
   *  Deliberately does NOT clear `starved`: the worker owns that and only reports EDGES, so
   *  a gate that assumed "not starved" here would sit through the exact case this exists for
   *  - play pressed while the decoder is still cold, with no further message coming. */
  reset(): void {
    this.waitedMs = 0;
    this.lateMs = 0;
    this.keptUpMs = 0;
  }
}
