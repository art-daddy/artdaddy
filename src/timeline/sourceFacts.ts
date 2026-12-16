// ONE reader of a source file's size, codec and see-through-ness (lane L3, Phase 3a; asked for by lane L2's report bands and lane L3c's cost model, and used by the
// lean render paths' eligibility). A thin, cached-per-call wrapper over the app's existing probe (`probePath`, tools/media.ts: display size with a
// quarter-turn applied, an EXIF orientation read from the first frame of a still): nothing here reads a file a second way.
//
// UNKNOWN IS NULL. A value that could not be read is null and a file that could not be probed has no entry; no stand-in word (`other`, `unknown`, 0) is
// ever written, so a consumer that bands a value leaves its field ABSENT when the value is null (lane L2's rule).
import { probePath } from "../tools/media";
import type { CommandRunner } from "../tools/command";
import { readForExport, runnerForExport, type ReadStop } from "./exportReads";
import { pixFmtHasAlpha } from "./pixelFormats";

export { pixFmtHasAlpha };

export interface SourceFacts {
  /** What the file is to ffmpeg: a video, a still picture, or sound only. */
  kind: "video" | "image" | "audio";
  /** Display size in pixels (a quarter-turn rotation already applied). Null: unknown. */
  width: number | null;
  height: number | null;
  /** ffprobe's codec name of the first video stream (a still picture's own codec for an image; the audio codec for sound only). Null: unknown. */
  codec: string | null;
  /** True or false when the pixel format says; null when it is not a format this table knows. */
  hasAlpha: boolean | null;
}

const SINGLE_PICTURE = /(^|,)(\w+_pipe|image2)(,|$)/;
const asDimension = (v: unknown): number | null =>
  typeof v === "number" && Number.isInteger(v) && v > 0 ? v : null;
// An empty name and ffprobe's own placeholder ("unknown", "unknown_codec") say nothing, so they are unknown: null.
const asCodec = (v: unknown): string | null =>
  typeof v === "string" && v !== "" && !/^unknown/i.test(v) ? v : null;

/** Read one file's facts, or null when the probe fails. `signal` stops its processes (probePath). */
export async function readOneSourceFacts(
  runner: CommandRunner,
  path: string,
  signal?: AbortSignal,
): Promise<SourceFacts | null> {
  let probed: Record<string, unknown>;
  try {
    probed = await probePath(runner, path, signal ? { signal } : {});
  } catch {
    return null;
  }
  if (probed.ok !== true) return null;
  const video = (probed.video ?? null) as Record<string, unknown> | null;
  const audio = (probed.audio ?? null) as Record<string, unknown> | null;
  if (!video) {
    if (!audio) return null;
    return {
      kind: "audio",
      width: null,
      height: null,
      codec: asCodec(audio.codec),
      hasAlpha: null,
    };
  }
  return {
    kind: SINGLE_PICTURE.test(String(probed.format ?? "")) ? "image" : "video",
    width: asDimension(video.width),
    height: asDimension(video.height),
    codec: asCodec(video.codec),
    hasAlpha: pixFmtHasAlpha(video.pix_fmt),
  };
}

/** The facts of several files, a few probes at a time. A file that could not be read is left out of the map. Never throws.
 *  Every read is a read of an export's preparation (exportReads.ts `readForExport`), under `stop` (its deadline and the export's Cancel,
 *  both required): both of the probe's commands run through it, so the runner stops their process when either fires, a probe still running
 *  is not waited for, and an answer that comes after it is left out. */
export async function readSourceFacts(
  runner: CommandRunner,
  paths: readonly string[],
  stop: ReadStop,
): Promise<Map<string, SourceFacts>> {
  const distinct = [...new Set(paths)];
  const facts = new Map<string, SourceFacts>();
  const bounded = runnerForExport(runner, stop);
  const over = (): boolean => stop.deadline.aborted || stop.cancel?.aborted === true;
  let next = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      if (over()) return;
      const path = distinct[next++];
      if (path === undefined) return;
      let read: SourceFacts | null;
      try {
        read = await readForExport(
          stop,
          (signal) => readOneSourceFacts(bounded, path, signal),
          null,
        );
      } catch {
        read = null;
      }
      if (read && !over()) facts.set(path, read);
    }
  };
  await Promise.all(Array.from({ length: Math.min(3, distinct.length) }, worker));
  return facts;
}
