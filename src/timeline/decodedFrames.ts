// The decoded frame of each video source an export reads (art-daddy/backlog#474, fix 3): what the decoder budget (decoderBudget.ts) counts per
// thread. One ffprobe of a source's first video stream, read when a deliverable is loaded (render.ts `loadForRender`) and kept on the render's
// copy of each clip that plays it, the way a still's facts are (`still_facts`). Never refuses an export: a probe that fails or says nothing leaves
// the clip without facts, and the budget then counts the largest frame it assumes (decoderBudget.ts `UNKNOWN_FRAME_BYTES`). The same probe reads
// the stream's colour (range, matrix, primaries, transfer, chroma siting). The load's answers are kept for the next export while the file keeps
// its size, so they only say which sources may be worth reading again: a long export the chip encodes in segments cuts them on its key frame
// grid only where every clip it draws was read with the same colour during its own preparation (`readFramesNow`, never the cache; render.ts
// `joinsMayMove`, review of art-daddy/artdaddy#236 round 3: a linked file replaced in place by one of the same size kept the old file's
// answer). A clip without them keeps the segments at today's parts.
import type { ClientToolContext } from "../tools/context";
import type { CommandRunner } from "../tools/command";
import { frameFactsOf, type DecodedFrameFacts } from "./decoderBudget";
import {
  READ_DEADLINE_MS,
  STOPPED_COMMAND,
  readDeadline,
  readForExport,
  type ReadStop,
} from "./exportReads";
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
    const sideData = Array.isArray(stream.side_data_list) ? stream.side_data_list : [];
    return frameFactsOf({
      rotation: (sideData as Record<string, unknown>[]).find((s) => s?.rotation !== undefined)
        ?.rotation,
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
  // Only an answer is kept: a probe that failed is asked again next time, as a slower probe is better than a wrong one.
  const { answered, facts } = await probeFrame(ctx.runner, path, stop);
  if (stamp !== null && answered) known.set(path, { stamp, facts });
  return facts;
}

/** One ffprobe of `path`'s first video stream, a read of the export's preparation under `stop`: answered when ffprobe answered (its facts,
 *  null when it said nothing usable), not when it failed, threw or was stopped. */
async function probeFrame(
  runner: CommandRunner,
  path: string,
  stop: ReadStop,
): Promise<{ answered: boolean; facts: DecodedFrameFacts | null }> {
  try {
    const run = await readForExport(
      stop,
      (signal) =>
        runner.run(
          "ffprobe",
          [
            "-v",
            "error",
            "-select_streams",
            "v:0",
            "-show_entries",
            "stream=width,height,pix_fmt,color_range,color_space,color_primaries,color_transfer,chroma_location",
            "-show_entries",
            "stream_side_data=rotation",
            "-of",
            "json",
            path,
          ],
          signal,
        ),
      { ...STOPPED_COMMAND },
    );
    if (run.code === 0) return { answered: true, facts: parseFrameProbe(run.stdout) };
  } catch {
    // Not answered.
  }
  return { answered: false, facts: null };
}

/** The decoded frame and colour of each of `paths`, read from the file now: one probe a source, three at a time, never answered from the
 *  cache and never kept in it. What a join of a long export's segments moves on (render.ts `joinsMayMove`): the cache knows a file by its
 *  path and size, and a linked file replaced in place by one of the same size would answer what the old file was (review of
 *  art-daddy/artdaddy#236 round 3). The reads are reads of the export's preparation (exportReads.ts `readForExport`) under one stop, their
 *  deadline `deadlineMs` from now or the export's Cancel (`cancel`, required), whichever comes first: no probe is waited for past it, and an
 *  answer that comes after it is left out. A source whose probe failed, said nothing or did not answer in time is not in the map. Never
 *  throws. */
export async function readFramesNow(
  runner: CommandRunner,
  paths: readonly string[],
  cancel: AbortSignal | undefined,
  deadlineMs: number = READ_DEADLINE_MS,
): Promise<Map<string, DecodedFrameFacts>> {
  const distinct = [...new Set(paths)];
  const facts = new Map<string, DecodedFrameFacts>();
  const deadline = readDeadline(deadlineMs);
  const stop: ReadStop = { deadline: deadline.signal, cancel };
  const over = (): boolean => stop.deadline.aborted || stop.cancel?.aborted === true;
  let next = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      if (over()) return;
      const path = distinct[next++];
      if (path === undefined) return;
      const read = await probeFrame(runner, path, stop);
      if (read.facts && !over()) facts.set(path, read.facts);
    }
  };
  try {
    await Promise.all(Array.from({ length: Math.min(3, distinct.length) }, worker));
    return facts;
  } finally {
    deadline.done();
  }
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
