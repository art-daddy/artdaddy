// Where a video's own picture changes partway: its size, its pixel format or its colour (art-daddy/backlog#1100). Videos joined into one file
// without converting them do it, and some call and screen recordings. ffmpeg builds the filter graph that reads such a file again at the change, and
// an export whose graph also reads a clip that has already ended stopped there for good. So an export gives a clip that meets a change a graph of its
// own for the work up to its box (render.ts, the clip loop's `own`), and ffmpeg builds only that one again. This module finds those clips: it reads
// their files when a deliverable is loaded (render.ts `loadForRender`), beside the sources' decoded frames (decodedFrames.ts), and keeps what it found
// on the render's copy of each clip. It never refuses an export: a clip whose file did not answer in time is taken to meet a change.
//
// A picture changes only at a key frame, so only key frames are read, and only round the seconds the clips use. Where the codec writes the picture's
// shape in a header of its own the headers are compared, and only round a header that changed are key frames decoded: ten minutes of 4K HEVC that
// never changes take about two seconds, and took 44 with its key frames decoded. A header can change and the picture not (a new level): that is no
// change. Not followed: a file made of key frames alone (ProRes, a camera's intra modes: every frame would have to be read), one that states no frame
// rate, and a VP9 or AV1 stream that changes its size between two key frames.
import type { ClientToolContext } from "../tools/context";
import type { CommandResult, CommandRunner } from "../tools/command";
import { forEachVideoSource, stampOf, videoSources } from "./decodedFrames";
import { STOPPED_COMMAND, readForExport, type ReadStop } from "./exportReads";
import type { Clip, Timeline } from "./model";

/** The field of a render's clip copy that says its file changes its picture where the clip reads it, or did not say (absent: it does not, or its
 *  changes are not followed). Never written to the project. */
export const PICTURE_CHANGE_FIELD = "picture_change";

export interface PictureChange {
  /** The second of the file its pictures are taken up to, just before the last one's end, when the clip reads on past that; null when the file goes
   *  on, or nobody could tell. */
  ends: number | null;
  /** False when the clip sees its picture at one size: its format or colour changes there, or the size changes only just before or after. */
  resizes: boolean;
}

/** Seconds of a file, `from` up to `to`. */
export interface Span {
  from: number;
  to: number;
}

/** What a file's key frames showed, in seconds of the file. */
export interface KeyPictures {
  /** The key frames whose picture (from a header list: whose header) differs from the one before. */
  changes: number[];
  /** Those that change its size; a header list tells none. */
  resizes: number[];
  /** The key frames seen. */
  seen: number[];
}

/** What a file says before its key frames are read. */
export interface FileFacts {
  codec: string;
  /** Where the file's own clock starts, in seconds: an export's seconds count from there. */
  start: number;
  /** One frame, in seconds. */
  frame: number;
}

/** When a picture is shown, in seconds of the file: `from` up to `to`. */
export type Shown = Span;

/** How far round a clip its file is read, and how near a change still reaches the clip, in seconds: ffmpeg decodes from the key frame before the clip,
 *  and past its end by the pictures the codec stores ahead of their turn (up to 16). */
const ROUND_S = 1;
/** How far past a clip's end its file's last picture is looked for, in seconds: a packet listing stops at the first picture past its end, and pictures
 *  shown before that one can be stored after it. */
const PAST_END_S = 3;
/** The most stretches of one file read; with more, the nearest are read as one. */
const MOST_STRETCHES = 16;
/** How many of a file's stretches are decoded at a time. */
const DECODES_AT_ONCE = 2;

/** Per codec, the bitstream filters that leave of each key frame only the header with the picture's size, format and colour. */
const SHAPE_HEADER: ReadonlyMap<string, string> = new Map([
  ["h264", "h264_mp4toannexb,filter_units=pass_types=7"],
  ["hevc", "hevc_mp4toannexb,filter_units=pass_types=33"],
  ["av1", "filter_units=pass_types=1"],
]);

interface Known {
  /** The size of the file the answers describe: a file replaced in place is read again. */
  stamp: string;
  facts: FileFacts | null;
  /** The answer for each stretch a clip was asked about. */
  clips: Map<string, PictureChange | null>;
}

const known = new Map<string, Known>();

/** Test hook: forget every read. */
export function __resetPictureChanges(): void {
  known.clear();
}

/** The change a render's clip copy carries, or null. */
export function pictureChangeOf(value: unknown): PictureChange | null {
  if (!value || typeof value !== "object") return null;
  const { ends, resizes } = value as { ends?: unknown; resizes?: unknown };
  return {
    ends: typeof ends === "number" && Number.isFinite(ends) ? ends : null,
    resizes: resizes !== false,
  };
}

/** The facts ffprobe gave of a file, or null for a file whose changes are not followed (above) or that has no picture. */
export function parseFileFacts(stdout: string): FileFacts | null {
  const read = parsed(stdout);
  const stream = rows(read.streams)[0];
  const packets = rows(read.packets);
  const [frames, seconds] = String(stream?.r_frame_rate ?? "")
    .split("/")
    .map(Number);
  if (!(frames > 0 && seconds > 0)) return null;
  if (packets.every((packet) => String(packet.flags ?? "").startsWith("K"))) return null;
  const format = (read.format ?? {}) as Record<string, unknown>;
  return {
    codec: String(stream.codec_name ?? ""),
    start: Number(format.start_time) || 0,
    frame: seconds / frames,
  };
}

function parsed(stdout: string): Record<string, unknown> {
  try {
    const read: unknown = JSON.parse(stdout);
    return read && typeof read === "object" ? (read as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function rows(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value)
    ? value.filter((row): row is Record<string, unknown> => !!row && typeof row === "object")
    : [];
}

/** The stretches of a file to read for clips that play `spans` of it, in order: each with a second either side, those that meet as one. */
export function stretchesToRead(spans: readonly Span[]): Span[] {
  const wide = spans
    .map(({ from, to }) => ({ from: Math.max(0, from - ROUND_S), to: to + ROUND_S }))
    .sort((a, b) => a.from - b.from);
  const stretches: Span[] = [];
  for (const span of wide) {
    const open = stretches[stretches.length - 1];
    if (open && span.from <= open.to) open.to = Math.max(open.to, span.to);
    else stretches.push(span);
  }
  while (stretches.length > MOST_STRETCHES) {
    const gaps = stretches.slice(1).map((span, i) => span.from - stretches[i].to);
    const nearest = gaps.indexOf(Math.min(...gaps));
    stretches[nearest].to = stretches[nearest + 1].to;
    stretches.splice(nearest + 1, 1);
  }
  return stretches;
}

/** The key frames of `stretches` by the header each carries, from ffmpeg's `framemd5` list (stream, dts, pts, duration, size, hash; a transport
 *  stream's lines go on after the hash). A time in it counts from its stretch's start. */
export function parseHeaderList(stdout: string, stretches: readonly Span[]): KeyPictures {
  const tick = new Map<number, number>();
  const before = new Map<number, string>();
  const found: KeyPictures = { changes: [], resizes: [], seen: [] };
  for (const line of stdout.split(/\r?\n/)) {
    const clock = /^#tb (\d+): (\d+)\/(\d+)/.exec(line);
    if (clock) tick.set(Number(clock[1]), Number(clock[2]) / Number(clock[3]));
    const row = /^(\d+),\s*([^,\s]+),\s*([^,\s]+),\s*[^,\s]+,\s*[^,\s]+,\s*([0-9a-f]+)/.exec(line);
    if (!row) continue;
    const stretch = Number(row[1]);
    const stamp = [row[3], row[2]].map(Number).find(Number.isFinite);
    const at = stretches[stretch]?.from + (stamp ?? NaN) * (tick.get(stretch) ?? NaN);
    if (!Number.isFinite(at)) continue;
    found.seen.push(at);
    const header = before.get(stretch);
    if (header !== undefined && header !== row[4]) found.changes.push(at);
    before.set(stretch, row[4]);
  }
  return found;
}

/** The key frames, of a stretch that starts at `from`, at which ffmpeg built its graph, from a decode's log: a graph counts its pictures from 0 and
 *  only its first is listed, so each after the stretch's first is a change, and one whose `s:` (width x height) differs is a resize. A line is not
 *  asked to begin with its filter's name: another thread's half-written line can come before it. */
export function parseGraphStarts(stderr: string, from: number): KeyPictures {
  const found: KeyPictures = { changes: [], resizes: [], seen: [] };
  let size: string | undefined;
  for (const line of stderr.split(/\r?\n/)) {
    const start = /n:\s*0 pts:\s*\S+\s+pts_time:(\S+).*?\ss:(\d+x\d+)/.exec(line);
    if (!start) continue;
    const at = from + Number(start[1]);
    if (!Number.isFinite(at)) continue;
    found.seen.push(at);
    if (size !== undefined) found.changes.push(at);
    if (size !== undefined && size !== start[2]) found.resizes.push(at);
    size = start[2];
  }
  return found;
}

/** When the pictures of ffprobe's packet list are shown, those an edit list leaves out not counted, a picture of no stated length for one frame. */
export function parsePictureTimes(
  stdout: string,
  { start, frame }: Pick<FileFacts, "start" | "frame">,
): Shown[] {
  return rows(parsed(stdout).packets)
    .filter((packet) => !String(packet.flags ?? "").includes("D"))
    .map((packet) => {
      const from = Number(packet.pts_time ?? packet.dts_time) - start;
      return { from, to: from + (Number(packet.duration_time) || frame) };
    })
    .filter(({ from }) => Number.isFinite(from));
}

/** Whether one of the pictures at `times` is inside a clip's span. The seconds are rounded to the microsecond; the last millisecond is left out, as
 *  the clip's end may cut there. */
function shows(times: readonly number[], { from, to }: Span): boolean {
  return times.some((at) => at > from - 0.000002 && at < to - 0.001);
}

/** The last of the pictures. One said to be shown for much less than the time since the one before it is taken to stay that long, as ffmpeg takes
 *  it: a file that states no lengths (WebM) gives each picture its clock's smallest step. */
function latest(shown: readonly Shown[]): Shown | null {
  const [last, before] = [...shown].sort((a, b) => b.from - a.from);
  if (!last) return null;
  const since = before ? last.from - before.from : 0;
  return last.to - last.from < since / 2 ? { from: last.from, to: last.from + since } : last;
}

/** Just before a picture's end: the clip's own graph repeats the last picture from its end on, and the first repeat is what must close it. */
const justBeforeEnd = ({ from, to }: Shown): number => to - Math.min(0.002, 0.3 * (to - from));

/** One command's answer, a read of the export's preparation under `stop`; null when it was stopped, or could not start. */
async function ask(
  runner: CommandRunner,
  program: string,
  args: string[],
  stop: ReadStop,
): Promise<CommandResult | null> {
  try {
    const run = await readForExport(stop, (signal) => runner.run(program, args, signal), {
      ...STOPPED_COMMAND,
    });
    return run.code === null ? null : run;
  } catch {
    return null;
  }
}

const QUESTION = ["-v", "error", "-select_streams", "v:0", "-read_intervals"];

/** The arguments that open each stretch of a file for its key frames alone, from the one before the stretch on. */
function keyFramesOf(path: string, stretches: readonly Span[], decoder: readonly string[]) {
  return stretches.flatMap(({ from, to }) => [
    ...["-noaccurate_seek", "-discard:v", "nokey", ...decoder],
    ...["-ss", from.toFixed(6), "-to", to.toFixed(6), "-i", path],
  ]);
}

/** The key frames of `stretches`, by their headers where the codec has one, else decoded; null when neither answered. */
async function readKeyFrames(
  runner: CommandRunner,
  path: string,
  codec: string,
  stretches: readonly Span[],
  stop: ReadStop,
): Promise<KeyPictures | null> {
  const header = SHAPE_HEADER.get(codec);
  if (header) {
    const run = await ask(
      runner,
      "ffmpeg",
      [
        ...["-hide_banner", "-nostdin", "-v", "error"],
        ...keyFramesOf(path, stretches, []),
        ...stretches.flatMap((_, k) => ["-map", `${k}:v:0`]),
        ...["-c", "copy", "-bsf:v", header, "-f", "framemd5", "-"],
      ],
      stop,
    );
    const found = run && parseHeaderList(run.stdout, stretches);
    if (found && found.seen.length > 0) {
      if (found.changes.length === 0) return found;
      // A header can change and the picture not (a new level): the key frames round each change are decoded.
      const around = stretchesToRead(found.changes.map((at) => ({ from: at, to: at })));
      const decoded = await decodeKeyFrames(runner, path, around, stop);
      return decoded && { ...decoded, seen: found.seen };
    }
  }
  return decodeKeyFrames(runner, path, stretches, stop);
}

/** The key frames of `stretches` at which ffmpeg builds its graph again, decoded; null when the file did not answer. Each stretch is a command of its
 *  own, a few at a time, its decoder on two threads: the graphs of one command write their lines at once and showinfo writes a picture's line in
 *  pieces, so changes of one stretch were lost in another's lines, and with a decoder's own count of threads sixteen stretches of a 4K file held
 *  6 GB. */
async function decodeKeyFrames(
  runner: CommandRunner,
  path: string,
  stretches: readonly Span[],
  stop: ReadStop,
): Promise<KeyPictures | null> {
  const quick = ["-skip_frame", "nokey", "-skip_loop_filter", "all", "-skip_idct", "all"];
  const found: KeyPictures = { changes: [], resizes: [], seen: [] };
  let next = 0;
  let answered = true;
  const worker = async (): Promise<void> => {
    while (answered && next < stretches.length) {
      const stretch = stretches[next++];
      const run = await ask(
        runner,
        "ffmpeg",
        [
          ...["-hide_banner", "-nostdin", "-v", "info", "-nostats"],
          ...keyFramesOf(path, [stretch], [...quick, "-threads:v", "2"]),
          ...["-map", "0:v:0", "-vf", "select='eq(n,0)',showinfo=checksum=0"],
          ...["-f", "null", "-"],
        ],
        stop,
      );
      const part = run && parseGraphStarts(run.stderr, stretch.from);
      if (part && (run?.code === 0 || part.seen.length > 0))
        for (const key of ["changes", "resizes", "seen"] as const) found[key].push(...part[key]);
      else answered = false;
    }
  };
  await Promise.all(Array.from({ length: Math.min(DECODES_AT_ONCE, stretches.length) }, worker));
  return answered && found.seen.length > 0 ? found : null;
}

/** For each of the clips that play `spans` of a file, the change it meets or null; null for them all when the file did not answer. */
async function changesIn(
  runner: CommandRunner,
  path: string,
  facts: FileFacts,
  spans: readonly Span[],
  stop: ReadStop,
): Promise<(PictureChange | null)[] | null> {
  const keys = await readKeyFrames(runner, path, facts.codec, stretchesToRead(spans), stop);
  if (!keys) return null;
  const meets = ({ from, to }: Span): boolean =>
    to > from && keys.changes.some((at) => at > from - ROUND_S && at < to + ROUND_S);
  const met = spans.filter(meets);
  if (met.length === 0) return spans.map(() => null);
  const at = (second: number): string => (facts.start + second).toFixed(6);
  const pictures = async (intervals: readonly string[]) => {
    const fields = "packet=pts_time,dts_time,duration_time,flags";
    const entries = ["-show_entries", fields, "-of", "json", path];
    const listed = await ask(
      runner,
      "ffprobe",
      [...QUESTION, intervals.join(","), ...entries],
      stop,
    );
    return listed?.code === 0 ? parsePictureTimes(listed.stdout, facts) : null;
  };
  // The clip's own graph repeats the last picture it was given until the export has all it needs (render.ts). So a clip with no picture in it keeps
  // today's graph (its own would have nothing to repeat), and the export must know where a file's pictures end before its clip does.
  const end = Math.max(...met.map((span) => span.to));
  const listed = await pictures([
    `${at(Math.max(0, end - ROUND_S))}%${at(end + PAST_END_S)}`,
    ...met
      .filter((span) => !shows(keys.seen, span))
      .map(({ from, to }) => `${at(from)}%${at(to + PAST_END_S)}`),
  ]);
  if (!listed) return null;
  const times = listed.map(({ from }) => from);
  let last = latest(listed);
  if (last && last.to < end) {
    // The file's last picture, or the last before a pause longer than the list went on for (a call, a still screen): read from it to the file's end.
    // A count of pictures ran out first where key frames are far apart: the read starts at the key frame before it.
    const rest = await pictures([`${at(last.from)}%`]);
    if (!rest) return null;
    last = latest(rest);
  }
  // A file joined byte by byte (transport streams, MPEG) starts its clock again at the join. ffmpeg plays on from there and ffprobe's list does not, so
  // its last picture comes before a key frame ffmpeg found: the file goes on, nobody knows for how long.
  if (last && Math.max(...keys.seen) > last.from + facts.frame / 2) last = null;
  return spans.map((span) =>
    meets(span) && (shows(keys.seen, span) || shows(times, span))
      ? {
          ends: last && last.to < span.to ? justBeforeEnd(last) : null,
          // A size change the clip does not play across (its own end lands on it) leaves it one size.
          resizes: keys.resizes.some((at) => at > span.from + 0.001 && at < span.to - 0.000002),
        }
      : null,
  );
}

/** For each of the clips that play `spans` of the file at `path`, the change of its picture it meets; null: the file does not change there, or its
 *  changes are not followed (above); undefined: the file did not answer. Answered from the cache while the file keeps its size; only an answer is
 *  kept, so a file that did not answer before `stop` is asked again next time. */
export async function readPictureChanges(
  ctx: Pick<ClientToolContext, "store" | "runner">,
  path: string,
  spans: readonly Span[],
  stop: ReadStop,
): Promise<(PictureChange | null | undefined)[]> {
  const stamp = await stampOf(ctx, path);
  let file = known.get(path);
  if (!file || stamp === null || file.stamp !== stamp) {
    const entries = "stream=codec_name,r_frame_rate:format=start_time:packet=flags";
    const args = [...QUESTION, "%+#4", "-show_entries", entries, "-of", "json", path];
    const run = await ask(ctx.runner, "ffprobe", args, stop);
    if (run?.code !== 0) return spans.map(() => undefined);
    file = { stamp: stamp ?? "", facts: parseFileFacts(run.stdout), clips: new Map() };
    if (stamp !== null) known.set(path, file);
  }
  const { facts, clips } = file;
  if (!facts) return spans.map(() => null);
  const keyOf = ({ from, to }: Span): string => `${from}:${to}`;
  const fresh = spans.filter((span) => !clips.has(keyOf(span)));
  if (fresh.length > 0)
    (await changesIn(ctx.runner, path, facts, fresh, stop))?.forEach((change, i) =>
      clips.set(keyOf(fresh[i]), change),
    );
  return spans.map((span) => clips.get(keyOf(span)));
}

/** Keeps on the render's copy of each video clip the change of its file's picture that it meets (`picture_change`), after the sources are resolved to
 *  paths. Every read ends at `stop` (the load's deadline or the export's Cancel; both required). A clip whose file did not answer by then is taken to
 *  meet one: its own graph gives the same pictures where the file does not change, and without it an export of one that does could say Done with
 *  wrong ones. */
export async function notePictureChanges(
  ctx: Pick<ClientToolContext, "store" | "runner">,
  timeline: Timeline,
  stop: ReadStop,
): Promise<void> {
  const answered = new Set<Clip>();
  await forEachVideoSource(timeline, stop, async (path, clips) => {
    const spans = clips.map((clip) => ({
      from: Number(clip.source_in) || 0,
      to: Number(clip.source_out) || 0,
    }));
    const read = () => readPictureChanges(ctx, path, spans, stop);
    const changes = await readForExport(stop, read, null);
    changes?.forEach((change, i) => {
      if (change === undefined) return;
      answered.add(clips[i]);
      if (change) clips[i][PICTURE_CHANGE_FIELD] = change;
    });
  });
  // A cancelled export is refused by whoever cancelled it.
  if (stop.cancel?.aborted) return;
  for (const clips of videoSources(timeline).values())
    for (const clip of clips)
      if (!answered.has(clip)) clip[PICTURE_CHANGE_FIELD] = { ends: null, resizes: true };
}
