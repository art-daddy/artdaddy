// How long a video's last picture may stand in for the one the playhead is on (art-daddy/backlog#119).
//
// Until the decoder has the picture that is wanted, the one shown before it is still there. For a moment that is what a
// seek is expected to look like. For longer, or in another clip, it is a picture that looks right and is not: the export
// has a different one at this place. So after that the video's poster shows, or nothing.

/** For how long, counted from when it was last the right one, or from when the playhead last moved. */
export const REST_MS = 1000;
/** For how long at the most while the playhead moves: a decoder that is chasing it can have nothing to show all that time. */
export const MOVING_MS = 3000;
/** How far the playhead goes, in seconds, from one draw to the next while it plays or is stepped, and not when it jumps. */
export const STEP_S = 0.25;

/** The picture a video's texture holds. A new one for each that is put there. */
export class LastPicture {
  /** The clips it was the right picture for, and when last. */
  private readonly rightAt = new Map<string, number>();

  constructor(readonly timestamp: number) {}

  /** Another decoder plays the source now: its picture goes over this one, even at the same timestamp. */
  replaced = false;

  /** It is the picture `clip` is to show now. */
  isRight(clip: string, now: number): void {
    this.rightAt.set(clip, now);
  }

  /** Whether `clip` may show it, right or not. `follows`: the clip has come on screen after another of this file, on the same
   *  track and without a jump of the playhead (a cut played over, an edit). Then it takes over the picture there is, for what
   *  is left of its time: without that every cut inside one file would blink. Any other clip has to wait for its own picture,
   *  and what was answered first for a clip holds until another picture comes. */
  mayStay(clip: string, now: number, movedAt: number, follows: boolean): boolean {
    let since = this.rightAt.get(clip);
    if (since === undefined) {
      since = follows ? Math.max(...this.rightAt.values()) : -Infinity;
      this.rightAt.set(clip, since);
    }
    const behind = now - since;
    return behind <= REST_MS || (now - movedAt <= REST_MS && behind <= MOVING_MS);
  }
}
