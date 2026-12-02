// What WebKit plays for an AudioBufferSourceNode that does not loop: a port of WebKit 26.5, the
// revision Playwright 1.61's WebKit is built from (WebKit d8fa5ad85d476be6d60c96ace769a2c9293bc2a8):
// Source/WebCore/Modules/webaudio/AudioBufferSourceNode.cpp (adjustGrainParameters,
// renderFromBuffer, computeSampleUsingLinearInterpolation), AudioScheduledSourceNode.cpp
// (updateSchedulingInfo) and platform/audio/AudioUtilities.cpp (timeToSampleFrame). WebKit is the
// engine of the desktop app on macOS and Linux, and it has no Web Audio on Windows, where these tests
// run. Its arithmetic is kept: the read position is a double the step is added to once per frame, and
// samples are mixed in single precision. webkitSource.test.ts holds it to what CI's WebKit recorded.

export interface StartedSource {
  buffer: {
    length: number;
    sampleRate: number;
    getChannelData(c: number): Float32Array;
  };
  playbackRate: number;
  /** The arguments start() was given. */
  when: number;
  offset?: number;
  duration?: number;
}

/** AudioUtilities::timeToSampleFrame: oversampled by 1024 and rounded there first, so that
 *  `rate * (k / rate)` comes back as k. */
function timeToSampleFrame(time: number, rate: number, rounding: "nearest" | "up"): number {
  const frame = Math.round(time * rate * 1024) / 1024;
  return rounding === "up" ? Math.ceil(frame) : Math.round(frame);
}

const f32 = Math.fround;

/** Adds channel `c` of what `node` plays into `out`, indexed by context frame, and counts in `hits`
 *  each frame it plays on. */
export function webkitPlays(
  node: StartedSource,
  ctxRate: number,
  c: number,
  out: Float32Array,
  hits: Uint8Array,
): void {
  const src = node.buffer.getChannelData(c);
  const length = node.buffer.length;
  const rate = node.buffer.sampleRate;
  const pitch = (rate / ctxRate) * node.playbackRate;
  const seconds = length / rate;
  const offset = Math.min(seconds, node.offset ?? 0);
  const duration = Math.max(0, Math.min(node.duration ?? seconds - offset, seconds - offset));
  const start = timeToSampleFrame(node.when, ctxRate, "up");
  // Negative where `when` falls between two frames: the read starts that much further in.
  const startFrameOffset = node.when * ctxRate - start;
  const maxFrame = Math.min(timeToSampleFrame(offset + duration, rate, "nearest"), length);
  let v = timeToSampleFrame(offset, rate, "nearest");
  if (startFrameOffset < 0 && pitch) v += Math.abs(startFrameOffset * pitch);
  // The straight copy WebKit takes at a step of exactly 1 from a whole frame.
  const copy = pitch === 1 && v === Math.floor(v);
  for (let f = start; f < out.length && v < maxFrame; f++) {
    let s: number;
    if (copy) s = src[v];
    else {
      const r = Math.floor(v);
      const t = f32(v - r);
      const r2 = r + 1 < length ? r + 1 : r;
      // At the buffer's end it extrapolates from its last two samples.
      if (r === r2 && r >= 1) s = f32(src[r] + f32(f32(src[r] - src[r - 1]) * t));
      else s = f32(src[r] + f32(t * f32(src[r2] - src[r])));
    }
    out[f] = f32(out[f] + s);
    hits[f]++;
    v += pitch;
  }
}
