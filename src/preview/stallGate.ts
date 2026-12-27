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

// Once a picture has been drawn and has kept up this long, a short lateness is let pass instead: a hold stops the sound
// and starts it again, which is heard, and a picture a few frames late is hardly seen (art-daddy/backlog#1152). What is
// let pass is spent, and earned back one for one by keeping up, this much at most. Just after Play, a jump or a cut, and
// before the preview has drawn its first picture, it holds at once.
export const HICCUP_MS = 100;

export class StallGate {
  private starved = false;
  private waitedMs = 0;
  // Since Play or the last jump: where it started, whether a picture has been drawn, whether it has kept up long enough
  // to let lateness pass, and how much may still pass.
  private fromSec = 0;
  private drawn = false;
  private armed = false;
  private graceMs = 0;

  constructor(
    private readonly ceilingMs: number = MAX_STALL_MS,
    private readonly hiccupMs: number = HICCUP_MS,
  ) {}

  /** Latest word from the preview worker. A change gives the hold a fresh budget, so a later stall
   *  gets its own full wait rather than inheriting an exhausted one. */
  setStarved(v: boolean): void {
    if (v === this.starved) return;
    this.starved = v;
    this.waitedMs = 0;
  }

  /** The worker drew every picture due at `atSec`; the playhead is now at `nowSec`. */
  drew(atSec: number, nowSec: number): void {
    // One from before the last Play or jump says nothing of the picture now.
    if (atSec >= this.fromSec && atSec <= nowSec) this.drawn = true;
  }

  /** Call exactly once per display frame, `dtMs` long: whether the clock holds through it. `ends`: running it would
   *  take the playhead to the end. */
  hold(dtMs: number, ends = false): boolean {
    const dt = dtMs > 0 ? dtMs : 0;
    if (!this.starved) {
      if (this.drawn) {
        this.graceMs = Math.min(this.hiccupMs, this.graceMs + dt);
        this.armed ||= this.graceMs >= this.hiccupMs;
      }
      return false;
    }
    // A late picture is let pass a whole tick at a time, never more than the grace left, and never a tick that would
    // end playback: the last pictures would never be asked for.
    if (this.armed && this.graceMs > 0 && dt <= this.graceMs && !ends) {
      this.graceMs -= dt;
      return false;
    }
    this.graceMs = 0;
    if (this.waitedMs >= this.ceilingMs) return false;
    this.waitedMs += dt;
    return true;
  }

  /** A press of Play, a jump while playing, or a new shot, at `fromSec`: a full wait budget, and no grace until a
   *  picture is drawn from there and keeps up.
   *
   *  Deliberately does NOT clear `starved`: the worker owns that and only reports EDGES, so
   *  a gate that assumed "not starved" here would sit through the exact case this exists for
   *  - play pressed while the decoder is still cold, with no further message coming. */
  reset(fromSec: number): void {
    this.fromSec = fromSec;
    this.drawn = this.armed = false;
    this.waitedMs = this.graceMs = 0;
  }
}
