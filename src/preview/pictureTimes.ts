// When each picture of a video is shown, as the preview reads the file: what a lighter copy (lighterCopy.ts) is held
// against before it may stand for its original.
//
// The preview's decoder (videoSource.ts) shows every frame of the file's sample table, from the first one on. ffmpeg,
// which makes the copy, also does what the container says around them: it leaves out frames an edit list hides (a
// phone's trim), turns a picture by any angle, and cuts it down to its clean aperture. So a copy can be finished
// without an error and still show another picture than its original at the same moment.
import MP4Box, {
  type MP4ArrayBuffer,
  type MP4CleanAperture,
  type MP4Edit,
  type MP4Info,
} from "mp4box";

import type { ProjectStoreAccess } from "../tools/store";
import { displaySize, wholeTurn } from "./orientation";
import {
  clockOf,
  INDEX_BUDGET,
  INDEX_CHUNK,
  indexedVideoSamples,
  type PictureClock,
} from "./videoSource";

export interface PictureTimes {
  clock: PictureClock;
  /** The tick of each picture, in the order they are shown. */
  ticks: number[];
  /** The size the picture is shown at. */
  w: number;
  h: number;
}

/** The pictures of the video at `path`. Null when its index does not settle which picture the preview and ffmpeg show at
 *  a moment, so nothing made from it could be checked. Throws when the file cannot be read. */
export async function pictureTimes(
  store: ProjectStoreAccess,
  path: string,
): Promise<PictureTimes | null> {
  const file = MP4Box.createFile();
  let told = false;
  let times: PictureTimes | null = null;
  file.onError = () => {
    told = true;
  };
  file.onReady = (info) => {
    told = true;
    times = read(file, info);
  };
  let pos = 0;
  for (let done = 0; !told && done < INDEX_BUDGET;) {
    const bytes = await store.readRange(path, pos, INDEX_CHUNK);
    if (!bytes) throw new Error(`could not be read: ${path}`);
    if (!bytes.length) break;
    done += bytes.length;
    const chunk = bytes.slice().buffer as MP4ArrayBuffer;
    chunk.fileStart = pos;
    const next = file.appendBuffer(chunk);
    pos = typeof next === "number" && next > pos ? next : pos + bytes.length;
  }
  return times;
}

function read(file: ReturnType<typeof MP4Box.createFile>, info: MP4Info): PictureTimes | null {
  const track = info.videoTracks[0];
  // Of a file in fragments the index is only as long as what was read of it.
  if (!track || info.isFragmented) return null;
  const { width, height } = track.video;
  const { mdia, edts } = file.getTrackById(track.id);
  // The preview decodes every picture by the first description, ffmpeg each by its own.
  const [kind, another] = mdia.minf.stbl.stsd.entries;
  if (another || isCut(kind.clap, width, height)) return null;
  const turn = wholeTurn(track.matrix, file.moov?.mvhd?.matrix);
  const samples = indexedVideoSamples(file, track.id);
  if (!turn || !samples.length) return null;
  const clock = clockOf(samples, track.timescale);
  const ticks = samples.map((s) => s.cts).sort((a, b) => a - b);
  if (ticks.some((tick, i) => i > 0 && tick === ticks[i - 1])) return null;
  const edits = edts?.elst?.entries ?? [];
  if (!showsAll(edits, clock, ticks[ticks.length - 1], info.timescale)) return null;
  const { w, h } = displaySize({ w: width, h: height }, turn);
  return w > 0 && h > 0 ? { clock, ticks, w, h } : null;
}

/** Whether ffmpeg cuts a stored picture of this size down to the part that is meant to be seen. */
function isCut(clap: MP4CleanAperture | undefined, w: number, h: number): boolean {
  if (!clap) return false;
  return (
    clap.cleanApertureWidthN !== w * clap.cleanApertureWidthD ||
    clap.cleanApertureHeightN !== h * clap.cleanApertureHeightD
  );
}

/** Whether an edit list shows every picture, once and at its own speed. An empty edit (a picture that starts after the
 *  sound) moves them all alike, which neither the preview nor a copy shows. */
function showsAll(
  edits: readonly MP4Edit[],
  clock: PictureClock,
  last: number,
  movieTimescale: number,
): boolean {
  if (edits.length === 0) return true;
  const shown = edits.filter((e) => e.media_time >= 0);
  if (shown.length !== 1) return false;
  const [only] = shown;
  if (only.media_rate_integer !== 1 || only.media_rate_fraction !== 0) return false;
  if (only.media_time > clock.start) return false;
  const length = (only.segment_duration * clock.timescale) / movieTimescale;
  return length === 0 || only.media_time + length > last;
}

/** Whether `copy` shows at every moment the picture `original` shows then: as many pictures, each at the same tick of the
 *  original's clock, in the same shape. */
export function samePictures(original: PictureTimes, copy: PictureTimes): boolean {
  if (copy.ticks.length !== original.ticks.length) return false;
  // Both sides of the copy are rounded to even pixels.
  if (Math.abs((copy.w * original.h) / (copy.h * original.w) - 1) > 0.01) return false;
  const rate = original.clock.timescale / copy.clock.timescale;
  return original.ticks.every(
    (tick, i) =>
      Math.round((copy.ticks[i] - copy.clock.start) * rate) === tick - original.clock.start,
  );
}
