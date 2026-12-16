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
// - The DECODE reads a sample, every frame of it: the first 2 seconds; 1 second at a quarter, a half and three quarters of
//   the file; and the last 2 seconds. A frame can only be decoded from the key frame at or before it, so each spot and the
//   end are read from their key frame on, and through their last frame (`decodePlan`). A file of 10 seconds or less is
//   decoded whole, as before, and so is any file whose sample would not save at least a second of decoding (a short file
//   whose key frames lie far apart: its sample would be most of it anyway).
//
// Two decoders read the sample (fix round 2 of art-daddy/artdaddy#161). The OPENING (the file from its first frame) is
// decoded as the check always decoded: a picture that comes before the file's first real key frame is not shown, so a file
// whose first key frame is broken is refused, as the decode of every frame refused it. The spots and the end are read
// after a seek, with `+showall`: a group of pictures that is open leaves its first pictures depending on the group before
// the seek, and without it a good file would fail. After its first key frame the decode of every frame showed every
// picture too, so the seeked windows are judged as it judged them.
//
// What it no longer catches: a frame that cannot be decoded BETWEEN the sampled stretches (the count still sees it present).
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
  /** Frames a window reads past its last frame. A frame shown before a window's end can be stored after the first frame
   *  shown past it (B-frames: they come after the frame they are shown before), so a window that stopped at its last
   *  frame would miss up to a run of them. x264 puts at most 16 B-frames in a run; the chips' encoders fewer. */
  reorderFrames: 16,
} as const;

/** The frames a file of `duration` seconds at `fps` holds, by the rule the export plans with. */
export function framesOf(duration: number, fps: number): number {
  return Math.ceil(duration * fps - 1e-6);
}

export interface SampleSpots {
  /** The frames the file holds: what the count must find. */
  frames: number;
  /** The first frame of each spot (a quarter, a half and three quarters of the file) and of the end, in that order. */
  starts: number[];
  /** ffprobe's `-read_intervals` that read one packet after each of those seeks: the key frame each window starts at.
   *  null: the file is decoded whole. */
  probe: string | null;
}

export interface DecodeRun {
  /** ffprobe's `-read_intervals` for this decode, or null: every frame of the file. */
  intervals: string | null;
  /** The fewest packets this decode reads from a whole file: every frame of its windows, from each window's key frame.
   *  A decode that read fewer did not read the sample, whatever else it says. */
  leastPackets: number;
}

export interface DecodePlan {
  /** The frames the file holds. */
  frames: number;
  /** Decoded from the first frame, by the decoder as the check always ran it (no `+showall`): the whole file, or the
   *  start and every spot whose key frame lies inside what it reads. */
  opening: DecodeRun;
  /** The spots and the end a seek reaches, decoded with `+showall`; null when the file is decoded whole. */
  seeked: DecodeRun | null;
}

const at = (seconds: number): string => seconds.toFixed(6);
/** A seek lands on the key frame shown at or before its time: half a frame past a frame's own time, so a key frame on that
 *  very frame is found whatever the rounding of the time, and one a frame later is not. */
const seekTo = (frame: number, fps: number): string => at((frame + 0.5) / fps);

/** Where the spots and the end of a finished file of `duration` seconds at `fps` start, and the seeks that find their key
 *  frames. */
export function sampleSpots(duration: number, fps: number): SampleSpots {
  const frames = framesOf(duration, fps);
  if (!(duration > SAMPLE.wholeUpToSeconds) || !(fps > 0) || !Number.isSafeInteger(frames))
    return { frames, starts: [], probe: null };
  const starts: number[] = [];
  for (let index = 1; index <= SAMPLE.spots; index++)
    starts.push(Math.floor((frames * index) / (SAMPLE.spots + 1)));
  starts.push(Math.max(0, frames - Math.ceil(SAMPLE.tailSeconds * fps)));
  return {
    frames,
    starts,
    // Every window names its end (`+#1`): ffprobe (N-127021, the pinned build) leaves the end of a window that names none
    // unset in memory it never cleared, then reads it (150 of a sample's 210 packets on Linux, in 1 run of 25 on Windows).
    probe: starts.map((start) => `${seekTo(start, fps)}%+#1`).join(","),
  };
}

interface Window {
  /** The frame whose seek finds the key frame. */
  seek: number;
  /** The time of that key frame, as the probe read it. */
  landed: number;
  /** From the key frame to the last frame the window must decode (exclusive). */
  from: number;
  to: number;
}

/** What the check decodes from a finished file of `duration` seconds at `fps`. `landings` are the times of the key frames
 *  the probe's seeks found (`sampleSpots(...).probe`, one per start), or null when it could not tell: the file is then
 *  decoded whole, the strongest check, as it is when the sample would not save at least a second of decoding. */
export function decodePlan(
  duration: number,
  fps: number,
  landings: readonly number[] | null,
): DecodePlan {
  const { frames, starts, probe } = sampleSpots(duration, fps);
  const whole: DecodePlan = {
    frames,
    opening: { intervals: null, leastPackets: frames },
    seeked: null,
  };
  if (probe === null || landings === null || landings.length !== starts.length) return whole;
  const extra = SAMPLE.reorderFrames;
  const spot = Math.ceil(SAMPLE.spotSeconds * fps);
  // The opening reads on from the first frame; a window whose key frame lies inside what it reads is read by it, without a
  // seek, and windows that overlap are read as one.
  let opening = Math.min(frames, Math.ceil(SAMPLE.headSeconds * fps));
  const seeked: Window[] = [];
  let previous = 0;
  for (let index = 0; index < starts.length; index++) {
    const start = starts[index];
    const landed = landings[index];
    // A seek finds the key frame at or before its time, so a later spot's is never an earlier one; one shown after its spot
    // can only be a key frame whose first pictures are shown before it (an open group), and never by more than a run of
    // B-frames. Any other answer is not a key frame these seeks found.
    if (!Number.isFinite(landed) || landed < previous || landed > (start + 0.5 + extra) / fps)
      return whole;
    previous = landed;
    const to = index === starts.length - 1 ? frames : Math.min(frames, start + spot);
    const from = Math.min(to, Math.round(landed * fps));
    const last = seeked.at(-1);
    if (from <= opening) opening = Math.max(opening, to);
    else if (last && from <= last.to) last.to = Math.max(last.to, to);
    else seeked.push({ seek: start, landed, from, to });
  }
  // The end's window reaches the last frame, so an opening that took it reads the whole file, and costs as much.
  const cost =
    opening +
    extra +
    seeked.reduce(
      (sum, window) => sum + window.to - window.from + (window.to >= frames ? 0 : extra),
      0,
    );
  if (cost + Math.ceil(fps) >= frames) return whole;
  return {
    frames,
    opening: { intervals: `%+${at((opening + extra - 0.5) / fps)}`, leastPackets: opening },
    seeked: {
      // A window's end is counted from the key frame it starts at (`+duration`), so every part of it is set; the end
      // window reads on past the last frame (`+#frames`).
      intervals: seeked
        .map((window) =>
          window.to >= frames
            ? `${seekTo(window.seek, fps)}%+#${frames}`
            : `${seekTo(window.seek, fps)}%+${at((window.to + extra - 0.5) / fps - window.landed)}`,
        )
        .join(","),
      leastPackets: seeked.reduce((sum, window) => sum + window.to - window.from, 0),
    },
  };
}
