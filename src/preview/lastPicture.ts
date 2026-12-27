// How long a video's last picture may stand in for the one the playhead is on (art-daddy/backlog#119).
//
// Until the decoder has the picture that is wanted, the one shown before it is still there. For a moment that is what a
// seek is expected to look like. For longer it is a picture that looks right and is not: the export has a different one at
// this place. So after that the video's poster shows. Where none is loaded the picture stays all the same (previewRuntime.ts):
// black, where there was a picture before, is worse.

/** For how long, counted from when it was last the right one, or from when the playhead last moved. */
export const REST_MS = 1000;
/** For how long at the most where the poster would look like a jump of the film: while the playhead moves and a slow disk or
 *  PC does not keep up with it, and next to the picture that is wanted. */
export const LONGEST_MS = 10_000;
/** Next to it: no further away in the film than this, in microseconds. A step back in a long group of a 4K file takes a slow
 *  PC some seconds. */
export const NEAR_US = 500_000;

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

  /** Whether `clip`, which is to show the picture at `wanted`, may show this one, right or not. `before`: where it has only
   *  just come on screen, the clips of this file that were on its track until then (a cut, a jump of the playhead, an edit).
   *  It takes over the picture one of them showed, for what is left of its time: without that every cut inside one file would
   *  blink. Any other clip has to wait for its own picture. A no holds until this is the right one, or another comes. */
  mayStay(
    clip: string,
    before: readonly string[],
    wanted: number,
    now: number,
    movedAt: number,
  ): boolean {
    const since =
      this.rightAt.get(clip) ??
      Math.max(-Infinity, ...before.map((other) => this.rightAt.get(other) ?? -Infinity));
    const goesOn = now - movedAt <= REST_MS || Math.abs(wanted - this.timestamp) <= NEAR_US;
    const stays = now - since <= (goesOn ? LONGEST_MS : REST_MS);
    this.rightAt.set(clip, stays ? since : -Infinity);
    return stays;
  }
}
