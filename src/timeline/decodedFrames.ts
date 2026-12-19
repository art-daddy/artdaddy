// The decoded frame of each video source an export reads (art-daddy/backlog#474, fix 3): what the decoder budget (decoderBudget.ts) counts per
// thread. One ffprobe of a source's first video stream, read when a deliverable is loaded (render.ts `loadForRender`) and kept on the render's
// copy of each clip that plays it, the way a still's facts are (`still_facts`). Never refuses an export: a probe that fails or says nothing leaves
// the clip without facts, and the budget then counts the largest frame it assumes (decoderBudget.ts `UNKNOWN_FRAME_BYTES`). The same probe reads
// the stream's colour (range, matrix, primaries, transfer, chroma siting): a long export the chip encodes in segments cuts them on its key frame
// grid only where every clip it draws was read with the same colour (render.ts `drawsAlike`, review of art-daddy/artdaddy#236 round 2); a clip
// without them keeps the segments at today's parts.
import type { ClientToolContext } from "../tools/context";
import { frameFactsOf, type DecodedFrameFacts } from "./decoderBudget";
import { STOPPED_COMMAND, readForExport, type ReadStop } from "./exportReads";
import { clipKind } from "./helpers";
import type { Clip, Timeline } from "./model";

/** The field of a render's clip copy that carries its source's decoded frame (absent: unknown). Never written to the project. */
export const DECODED_FRAME_FIELD = "decoded_frame";

interface Known {
  /** The size of the file the answer describes: a file replaced in place is read again. */
  stamp: string;
  facts: DecodedFrameFacts | null;
}

const known = new Map<string, Known>();

/** Test hook: forget every probe. */
export function __resetDecodedFrames(): void {
  known.clear();
}

async function stampOf(
  ctx: Pick<ClientToolContext, "store">,
  path: string,
): Promise<string | null> {
  try {
    const size = await ctx.store.byteSize(path);
    return size === null ? null : String(size);
  } catch {
    return null;
  }
}

/** The facts ffprobe gives for a source's first video stream, or null. */
export function parseFrameProbe(stdout: string): DecodedFrameFacts | null {
  try {
    const streams = (JSON.parse(stdout) as { streams?: unknown }).streams;
    const first = Array.isArray(streams) ? streams[0] : null;
    if (!first || typeof first !== "object") return null;
    const stream = first as Record<string, unknown>;
    return frameFactsOf({
      width: stream.width,
      height: stream.height,
      pixFmt: stream.pix_fmt,
      range: stream.color_range,
      space: stream.color_space,
      primaries: stream.color_primaries,
      transfer: stream.color_transfer,
      chroma: stream.chroma_location,
    });
  } catch {
    return null;
  }
}

/** One source's decoded frame, from the cache while the file keeps its size. The probe is a read of the export's preparation
 *  (exportReads.ts `readForExport`): it ends at `stop` (its deadline or the export's Cancel, both required), and a probe stopped so is
 *  not kept, so it is asked again next time. */
export async function readDecodedFrame(
  ctx: Pick<ClientToolContext, "store" | "runner">,
  path: string,
  stop: ReadStop,
): Promise<DecodedFrameFacts | null> {
  const stamp = await stampOf(ctx, path);
  const hit = stamp === null ? undefined : known.get(path);
  if (hit && hit.stamp === stamp) return hit.facts;
  let facts: DecodedFrameFacts | null = null;
  // Only an answer is kept: a probe that failed is asked again next time, as a slower probe is better than a wrong one.
  let answered = false;
  try {
    const run = await readForExport(
      stop,
      (signal) =>
        ctx.runner.run(
          "ffprobe",
          [
            "-v",
            "error",
            "-select_streams",
            "v:0",
            "-show_entries",
            "stream=width,height,pix_fmt,color_range,color_space,color_primaries,color_transfer,chroma_location",
            "-of",
            "json",
            path,
          ],
          signal,
        ),
      { ...STOPPED_COMMAND },
    );
    if (run.code === 0) {
      facts = parseFrameProbe(run.stdout);
      answered = true;
    }
  } catch {
    facts = null;
  }
  if (stamp !== null && answered) known.set(path, { stamp, facts });
  return facts;
}

/** Keeps each video clip's decoded frame on the render's copy of the timeline (`decoded_frame`): one probe a source, three at a time, after the
 *  sources are resolved to paths. A clip whose probe said nothing keeps no field. Every read ends at `stop` (its deadline, which they share,
 *  or the export's Cancel; both required): a source still being read then keeps no field, as one that said nothing, and the export is refused
 *  by whoever cancelled it, not here. */
export async function noteDecodedFrames(
  ctx: Pick<ClientToolContext, "store" | "runner">,
  timeline: Timeline,
  stop: ReadStop,
): Promise<void> {
  const byPath = new Map<string, Clip[]>();
  for (const track of timeline.tracks ?? [])
    for (const clip of track.clips ?? []) {
      if (clipKind(clip) !== "video" || typeof clip.media_ref !== "string" || !clip.media_ref)
        continue;
      const list = byPath.get(clip.media_ref) ?? [];
      list.push(clip);
      byPath.set(clip.media_ref, list);
    }
  const paths = [...byPath.keys()];
  const over = (): boolean => stop.deadline.aborted || stop.cancel?.aborted === true;
  let next = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      if (over()) return;
      const path = paths[next++];
      if (path === undefined) return;
      // The file's size is read first (the cache's stamp): that wait is a read of the preparation too.
      const facts = await readForExport(stop, () => readDecodedFrame(ctx, path, stop), null);
      if (facts && !over())
        for (const clip of byPath.get(path) ?? []) clip[DECODED_FRAME_FIELD] = facts;
    }
  };
  await Promise.all(Array.from({ length: Math.min(3, paths.length) }, worker));
}
