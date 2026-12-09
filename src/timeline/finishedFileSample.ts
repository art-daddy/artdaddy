// What the finished-file check decodes (art-daddy/backlog#474; the owner, 9 Dec 2026: "Count frames, plus decode the start,
// the end and a few spots in between (recommended)").
//
// The check (render.ts `validateRendered`) used to decode every frame of the finished file (91f1f438): the count proved no
// frame was missing anywhere, and the decode proved every frame decodes. That decode was the largest part of the app's own
// time after the render (4.7 s of a 22-second 4K export, 23.5 s of a 10-minute one). Now the two jobs are split:
//
// - The COUNT reads every packet of the picture without decoding it (0.2 to 0.3 s on those files, the same counts as the
//   decode). It still catches a truncated file (the MP4's index is written last, so a cut file has none and cannot be
//   read; a cut inside its data leaves packets unread), a missing or extra frame anywhere, and a wrong size, rate or length.
// - The DECODE runs on a sample: the first 2 seconds; 3 spots at a quarter, a half and three quarters of the file, 1 second
//   each, read from the key frame at or before the spot; and the end, from the key frame at or before 2 seconds before it
//   to the last frame. So the start and the end of the file, where a broken encoder start, a broken end card join or a
//   lost last frame would show, are always decoded, and the middle at evenly spaced points. A file of 10 seconds or less
//   is decoded whole, as before (its sample would be most of it anyway).
//
// What it no longer catches: a frame that cannot be decoded BETWEEN the sampled spots (the count still sees it present).
// The owner chose that trade on 9 Dec 2026.

export const SAMPLE = {
  /** Decoded from the first frame. */
  headSeconds: 2,
  /** Decoded up to the last frame, from the key frame at or before this many seconds before the end. */
  tailSeconds: 2,
  /** Spots between the start and the end, evenly spaced: a quarter, a half and three quarters of the file. */
  spots: 3,
  /** Decoded at each spot, from the key frame at or before it. */
  spotSeconds: 1,
  /** A file this long or shorter is decoded whole. */
  wholeUpToSeconds: 10,
} as const;

export interface DecodeSample {
  /** ffprobe's `-read_intervals` for the sample, or null: decode every frame. */
  intervals: string | null;
  /** The fewest packets the sample's decode can read from a whole file of this length. A decode that read fewer did not
   *  read the sample, whatever else it says. */
  leastPackets: number;
  /** The frames the file holds: what the count must find. */
  frames: number;
}

/** The frames a file of `duration` seconds at `fps` holds, by the rule the export plans with. */
export function framesOf(duration: number, fps: number): number {
  return Math.ceil(duration * fps - 1e-6);
}

/** The sample the check decodes from a finished file of `duration` seconds at `fps`. */
export function decodeSample(duration: number, fps: number): DecodeSample {
  const frames = framesOf(duration, fps);
  if (!(duration > SAMPLE.wholeUpToSeconds) || !(fps > 0) || !Number.isSafeInteger(frames))
    return { intervals: null, leastPackets: frames, frames };
  const head = Math.ceil(SAMPLE.headSeconds * fps);
  const spot = Math.ceil(SAMPLE.spotSeconds * fps);
  // A seek lands on the key frame at or before its time, so a window starting there reads at least the frames from the
  // frame AT its time; one frame less for the rounding of a timestamp.
  const after = (seconds: number): number =>
    Math.max(0, frames - Math.ceil(seconds * fps - 1e-6) - 1);
  const at = (seconds: number): string => seconds.toFixed(6);
  const intervals = [`%+#${head}`];
  let leastPackets = Math.min(head, frames);
  for (let index = 1; index <= SAMPLE.spots; index++) {
    const seconds = (duration * index) / (SAMPLE.spots + 1);
    intervals.push(`${at(seconds)}%+#${spot}`);
    leastPackets += Math.min(spot, after(seconds));
  }
  const tail = duration - SAMPLE.tailSeconds;
  // The end window names an end too, the file's frame count, so it still reads to the last frame. ffprobe (N-127021, the
  // pinned build) leaves the end of a window that names none unset in memory it never cleared, then reads it: such a window
  // read nothing at random (150 of a sample's 210 packets on Linux, in 1 run of 25 on Windows), which would fail a good export.
  intervals.push(`${at(tail)}%+#${frames}`);
  leastPackets += after(tail);
  return { intervals: intervals.join(","), leastPackets, frames };
}
