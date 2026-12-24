// How far past the picture on screen a decoder has to be fed before it gives that picture out
// (art-daddy/backlog#119).
//
// A decoder hands pictures over in the order they are shown, which is not the order they are stored
// in: a P-frame is decoded before the B-frames shown ahead of it. So it keeps some back. HOW MANY is
// the decoder's choice, not only the file's. One the file tells its depth keeps that many; one it
// does not tell keeps as many as the stream's level allows, up to 16; one that works on several
// threads keeps one more for each. And it never says. Fed four samples past the playhead, as the
// preview did, a decoder that keeps more never lets go of the picture wanted: paused there, the
// preview waited for ever, and in playback the picture stood still.
//
// Asking it for what it holds (flush) ends the run: it then wants a keyframe, so every step of the
// playhead would decode its whole group again. So it is fed on instead, and what it keeps is
// measured: once nothing moves any more, it is what is inside it.

/** The most a decoder is believed to keep back: 16 pictures of reordering, all H.264 and HEVC allow,
 *  and a few for its threads. It bounds what is fed, and so the pictures open at once. */
export const MAX_HELD = 24;
/** Pictures wanted decoded past the one on screen, whatever the decoder keeps back. */
export const LOOKAHEAD = 4;
/** The most decoded pictures the reader ever holds open: the one on screen, and after it all that it is
 *  fed for that one, which a keyframe or the end can push out at once. Six for a decoder that keeps one. */
export const MOST_KEPT = 1 + MAX_HELD + LOOKAHEAD;
/** How far back in decode order a picture that is shown later can sit: twice what those allow. */
export const REORDER_WINDOW = 32;
/** Looks (one a pump, 16 ms apart) without a picture less inside before that counts as kept back: at
 *  first, and at the most. */
const PATIENCE = 8;
const MOST_PATIENCE = 64;

/** The last sample to feed (an index in DECODE order) so that the picture of sample `target` comes
 *  out with `later` pictures that are shown after it inside the decoder or already out. */
export function feedUntil(
  samples: ReadonlyArray<{ cts: number }>,
  target: number,
  later: number,
): number {
  const { cts } = samples[target];
  let have = 0;
  for (let i = Math.max(0, target - REORDER_WINDOW); i < target; i++)
    if (samples[i].cts > cts) have++;
  let end = target;
  while (have < later && end < samples.length - 1) if (samples[++end].cts > cts) have++;
  return end;
}

/** How many of the samples up to `end` are shown after the picture of sample `target`. */
export function shownLater(
  samples: ReadonlyArray<{ cts: number }>,
  target: number,
  end: number,
): number {
  const { cts } = samples[target];
  let count = 0;
  for (let i = Math.max(0, target - REORDER_WINDOW); i <= end; i++)
    if (samples[i].cts > cts) count++;
  return count;
}

/** What the decoder of one file keeps back, learned by looking at it. */
export class HeldBack {
  /** Pictures kept back, as far as is known. It stays from one run of the decoder to the next: it
   *  belongs to the file. One before anything is known: with the look-ahead that makes five, what
   *  the levels of most 720p, 1080p and 4K files come to. */
  count = 1;
  private run = -1;
  private atLeast = false;
  private low = Infinity; // the fewest pictures seen inside since the last answer
  private quiet = 0; // looks since then without fewer
  private patience = PATIENCE;

  /** One look at a decoder that has taken in all it was fed: how many pictures are `inside` it.
   *  `atLeast` says a keyframe is among them. A keyframe can push out everything before it, so until
   *  it has come out itself the decoder may keep more than is inside; after that, exactly as many. */
  look(run: number, inside: number, atLeast: boolean): void {
    // No more than was believed kept back: there is nothing to learn from that until more has been fed.
    const idle = atLeast && this.low <= this.count;
    if (run !== this.run || atLeast !== this.atLeast || idle) this.low = Infinity;
    this.run = run;
    this.atLeast = atLeast;
    if (inside < this.low) {
      this.low = inside;
      this.quiet = 0;
      return;
    }
    if (++this.quiet < this.patience) return;
    const low = Math.min(MAX_HELD, this.low);
    this.low = Infinity;
    // A decoder that is slow looks the same as one that wants more. So each time it is believed to
    // want more, it gets twice as long before it is believed again; once it rests, the number is right.
    if (low > this.count) this.patience = Math.min(MOST_PATIENCE, 2 * this.patience);
    // With a keyframe inside there is one more each time one more is fed, and every step costs patience. So a step is a
    // whole look-ahead: four of them get to any number, wherever the playhead rested before, within two seconds.
    this.count = atLeast ? Math.min(MAX_HELD, Math.max(low, this.count + 1 + LOOKAHEAD)) : low;
  }
}
