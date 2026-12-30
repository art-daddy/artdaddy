// A source's own length, read with ffprobe. A single picture has none, though ffprobe can give it one: `image2` reads a
// JPEG over about 2 KB as one frame of 0.04 s and a one-frame GIF lasts its one frame's delay, which put a 1-frame clip
// on the timeline. An animation (GIF, APNG, animated WebP or AVIF) keeps the length ffprobe gives it.
import { extOf, HEIF_EXTS, kindOf } from "./formats";
import { isSvgStill } from "./svgPicture";

/** A still its name says is one picture: an SVG, a HEIC or a HEIF (an AVIF may animate). Its streams are never asked
 *  for, as only the PNG made from it is read (media/stillPicture.ts). */
function isOnePictureByName(source: string): boolean {
  const ext = extOf(source);
  return isSvgStill(source) || (ext !== "avif" && (HEIF_EXTS as readonly string[]).includes(ext));
}

/** ffmpeg's single-picture demuxers (`jpeg_pipe`, `png_pipe`, `webp_pipe`, ..., and `image2`). */
export const SINGLE_PICTURE = /(^|,)(\w+_pipe|image2)(,|$)/;

type Stream = { codec_type?: unknown; nb_frames?: unknown } | null;

/** Whether a probe is of ONE picture: a single-picture demuxer, or an image whose every video stream holds one frame
 *  (a still GIF or AVIF; an animated AVIF carries a one-frame still beside its animation). */
export function isSinglePicture(
  source: string,
  format: unknown,
  streams: readonly unknown[],
): boolean {
  if (SINGLE_PICTURE.test(String(format ?? ""))) return true;
  if (kindOf(source) !== "image") return false;
  const video = (streams as Stream[]).filter((s) => s?.codec_type === "video");
  return video.length > 0 && video.every((s) => Number(s!.nb_frames) === 1);
}

/** The ffprobe arguments that read `source`'s length; an image is also asked what {@link isSinglePicture} needs. */
export function lengthArgs(source: string): string[] {
  const image = kindOf(source) === "image" && !isOnePictureByName(source);
  const entries = image
    ? "format=format_name,duration:stream=codec_type,nb_frames"
    : "format=duration";
  return ["-v", "error", "-show_entries", entries, "-of", image ? "json" : "csv=p=0", source];
}

/** The length in {@link lengthArgs}'s output, in seconds; 0 when there is none, as for a single picture. */
export function lengthSeconds(source: string, stdout: string): number {
  if (isOnePictureByName(source)) return 0;
  let seconds = NaN;
  if (kindOf(source) !== "image") seconds = parseFloat(stdout.trim());
  else {
    try {
      const read = JSON.parse(stdout) as {
        format?: { format_name?: unknown; duration?: unknown };
        streams?: unknown;
      };
      const streams = Array.isArray(read.streams) ? read.streams : [];
      if (!isSinglePicture(source, read.format?.format_name, streams))
        seconds = parseFloat(String(read.format?.duration));
    } catch {
      /* no reading, no length */
    }
  }
  return Number.isFinite(seconds) ? seconds : 0;
}
