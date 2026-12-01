// A clip's sound at the AudioContext's own rate, worked out here and never by the browser
// (art-daddy/backlog#268, QA of art-daddy/artdaddy#67).
//
// The preview plays a long clip's sound in pieces, one AudioBufferSourceNode each. A piece whose
// buffer is at another rate than the context (the extract is 48 kHz; a Mac's or a Linux PC's output
// often runs at 44.1 kHz) or that plays at another speed is resampled by the browser on its own, and
// where it ends is then the browser's own arithmetic. WebKit 26.5, the engine of the app on macOS and
// Linux, adds the step (48000/44100, a hair under its true value as a double) one output frame at a
// time and stops once the sum reaches the piece's end: a piece that ends on a whole context frame
// plays one frame more, the very frame the next piece starts on, and both sound there: a click at
// every seam. So a piece is built here at the context's rate, each frame a pure function of its
// place in the clip's sound, and the browser only copies it (playbackRate 1, from a whole frame).

/** Where a voice's frames come from in its sound: from frame `first` on; a loop goes back to
 *  `loopFrom` when it reaches `until`. */
export interface VoicePath {
  first: number;
  /** Frames in the sound: a voice that runs past its last frame holds it. */
  frames: number;
  until: number;
  loopFrom: number | null;
}

/** 16-bit samples of a sound, interleaved by channel, from frame `start` on. */
export interface Pcm {
  start: number;
  samples: Int16Array;
}

/** The frame of the sound a voice plays as its `w`-th (0 at `first`). */
export function sourceFrame(path: VoicePath, w: number): number {
  const f = path.first + w;
  if (path.loopFrom !== null && f >= path.until) {
    const span = path.until - path.loopFrom;
    return path.loopFrom + ((f - path.until) % span);
  }
  return Math.min(f, path.frames - 1);
}

/** Frames [k0, k0 + n) of a voice at the context's rate, channel c into out[c]. Its frame k is its
 *  sound at `k * step` frames past `first` (step: the sound's frames per context frame, its rate
 *  times the clip's speed over the context's rate), interpolated linearly between the two frames
 *  around it; at step 1 it is the sound's own samples. Returns how many frames it wrote: fewer than
 *  n where a frame it needs has not been read (`pcmAt` answers null, and starts reading it). */
export function renderSpan(
  pcmAt: (frame: number) => Pcm | null,
  path: VoicePath,
  channels: number,
  step: number,
  k0: number,
  n: number,
  out: Float32Array[],
): number {
  let held: Pcm | null = null;
  let from = 0;
  let to = 0;
  const find = (f: number): Pcm | null => {
    if (held && f >= from && f < to) return held;
    const p = pcmAt(f);
    if (!p || f < p.start || f >= p.start + Math.floor(p.samples.length / channels)) return null;
    held = p;
    from = p.start;
    to = p.start + Math.floor(p.samples.length / channels);
    return p;
  };
  for (let m = 0; m < n; m++) {
    const q = (k0 + m) * step;
    const w = Math.floor(q);
    const t = q - w;
    const fa = sourceFrame(path, w);
    const a = find(fa);
    if (!a) return m;
    const ia = (fa - a.start) * channels;
    if (t === 0) {
      for (let c = 0; c < channels; c++) out[c][m] = a.samples[ia + c] / 32768;
      continue;
    }
    const fb = sourceFrame(path, w + 1);
    const b = find(fb);
    if (!b) return m;
    const ib = (fb - b.start) * channels;
    for (let c = 0; c < channels; c++) {
      const x = a.samples[ia + c];
      out[c][m] = (x + t * (b.samples[ib + c] - x)) / 32768;
    }
  }
  return n;
}

/** The chunks (of `chunkFrames` frames each) that frames [k0, k1) of a voice read, in the order it
 *  reaches them. */
export function chunksFor(
  path: VoicePath,
  step: number,
  k0: number,
  k1: number,
  chunkFrames: number,
): number[] {
  const out: number[] = [];
  const add = (a: number, b: number): void => {
    for (let c = Math.floor(a / chunkFrames); c <= Math.floor(b / chunkFrames); c++)
      if (!out.includes(c)) out.push(c);
  };
  if (k1 <= k0) return out;
  // Every frame read: the one at or before each frame's position, and the one after it.
  const w0 = Math.floor(k0 * step);
  const w1 = Math.floor((k1 - 1) * step) + 1;
  if (path.loopFrom === null) {
    add(sourceFrame(path, w0), sourceFrame(path, w1));
    return out;
  }
  // A loop, in runs that do not wrap; once a whole lap is covered, every chunk of it is.
  const lap = path.until - path.loopFrom;
  for (let w = w0; w <= w1 && w - w0 <= lap;) {
    const f = sourceFrame(path, w);
    const run = Math.min(w1 - w, path.until - 1 - f);
    add(f, f + run);
    w += run + 1;
  }
  return out;
}
