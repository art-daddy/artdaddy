// Where a video's own picture changes partway: its size, its pixel format or its colour (art-daddy/backlog#1100). Videos joined into one file
// without converting them do it, and some call and screen recordings. ffmpeg builds the filter graph that reads such a file again at the change, and
// an export whose graph also reads a clip that has already ended stopped there for good. So an export gives a clip that meets a change a graph of its
// own for the work up to its box (render.ts, the clip loop's `own`), and ffmpeg builds only that one again. This module finds those clips: it reads
// their files when a deliverable is loaded (render.ts `loadForRender`), beside the sources' decoded frames (decodedFrames.ts), and keeps what it found
// on the render's copy of each clip. It never refuses an export, and a clip whose file did not answer in time, or whose file's end it could not
// tell, keeps the one graph.
//
// A picture changes only at a key frame, so only key frames are read, and only round the seconds the clips use. Where the codec writes the picture's
// shape in a header of its own the headers are compared, and only round a header that changed are key frames decoded: ten minutes of 4K HEVC that
// never changes take about two seconds, and took 44 with its key frames decoded. A header can change and the picture not (a new level): that is no
// change. Where the key frames' read cannot tell (a failed read, a changed header whose picture was not decoded) and the pictures are still listed,
// the clips there are taken to meet a change of size. Not followed: a file made of key frames alone (ProRes, a camera's intra modes: every frame
// would have to be read), a VP9 stream that changes its size between two key frames, and an AV1 one that does without a new sequence header.
import type { ClientToolContext } from "../tools/context";
import type { CommandResult, CommandRunner } from "../tools/command";
import { forEachVideoSource, stampOf } from "./decodedFrames";
import { STOPPED_COMMAND, readForExport, type ReadStop } from "./exportReads";
import type { Timeline } from "./model";

/** The field of a render's clip copy that says its file changes its picture where the clip reads it, or that the read could not tell (absent: it
 *  does not, its changes are not followed, or its file did not answer). Never written to the project. */
export const PICTURE_CHANGE_FIELD = "picture_change";

export interface PictureChange {
  /** The second of the file its pictures are taken up to, just before the last one's end, when the clip reads on past that; null when the file goes
   *  on past the clip. Where that is not known, the clip gets no mark. */
  ends: number | null;
  /** False when the clip sees its picture at one size: its format or colour changes there, or the size changes only just before or after. */
  resizes: boolean;
  /** Whether every size read of the file's picture there has one shape (width to height); false when the read could not tell. */
  sameShape: boolean;
}

/** Seconds of a file, `from` up to `to`. */
export interface Span {
  from: number;
  to: number;
}

/** What a decode of a file's key frames showed, in seconds of the file. */
export interface DecodedPictures {
  /** The key frames at which ffmpeg builds its graph again. */
  changes: number[];
  /** Those that change its size. */
  resizes: number[];
  /** The pictures decoded. */
  seen: number[];
  /** Their sizes, width x height. */
  sizes: Set<string>;
}

/** What the header of each key frame of one stretch tells. */
export interface HeaderList {
  /** Where the header changed: from the last key frame with the old one to the first with the new. */
  changes: Span[];
  seen: number[];
}

/** What the read of a file's key frames showed. */
interface KeyPictures extends DecodedPictures {
  /** The latest key frame read, by its header or decoded. */
  latest: number;
  /** Where the read could not tell. */
  unsure: Span[];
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
 *  and past its end by the pictures the codec stores ahead of their turn (`aheadOf`). */
const ROUND_S = 1;
/** How far past a second ffmpeg decodes pictures shown after it: up to 16 are stored ahead of their turn. */
const aheadOf = (frame: number): number => Math.max(ROUND_S, 16 * frame);
/** How far past a clip's end its file's last picture is looked for, in seconds: a packet listing stops at the first picture past its end, and pictures
 *  shown before that one can be stored after it. */
const PAST_END_S = 3;
/** How far before a second a file is read from, in seconds, where a seek to that second can land past it: a transport stream has no index. */
const LOOK_BACK_S = 30;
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
  const { ends, resizes, sameShape } = value as Partial<Record<keyof PictureChange, unknown>>;
  return {
    ends: typeof ends === "number" && Number.isFinite(ends) ? ends : null,
    resizes: resizes !== false,
    sameShape: sameShape === true,
  };
}

/** The facts ffprobe gave of a file; null for a file whose changes are not followed (above) or that has no picture; undefined when it gave none. */
export function parseFileFacts(stdout: string): FileFacts | null | undefined {
  const read = parsed(stdout);
  if (!Array.isArray(read.streams)) return undefined;
  const stream = rows(read.streams)[0];
  if (!stream) return null;
  const packets = rows(read.packets);
  if (packets.length > 0 && packets.every((packet) => String(packet.flags ?? "").startsWith("K")))
    return null;
  const [frames, seconds] = String(stream.r_frame_rate ?? "")
    .split("/")
    .map(Number);
  const format = (read.format ?? {}) as Record<string, unknown>;
  return {
    codec: String(stream.codec_name ?? ""),
    start: Number(format.start_time) || 0,
    frame: frames > 0 && seconds > 0 ? seconds / frames : 1 / 30,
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

/** The key frames of each of `stretches` by the header it carries, from ffmpeg's `framemd5` list (stream, dts, pts, duration, size, hash; a
 *  transport stream's lines go on after the hash). A time in it counts from its stretch's start. A key frame is timed by its dts, at or before the
 *  time it is shown: with its other packets left out, an MP4 gives key frames after the first the wrong pts. */
export function parseHeaderList(stdout: string, stretches: readonly Span[]): HeaderList[] {
  const tick = new Map<number, number>();
  const before: ({ header: string; at: number } | undefined)[] = [];
  const lists: HeaderList[] = stretches.map(() => ({ changes: [], seen: [] }));
  for (const line of stdout.split(/\r?\n/)) {
    const clock = /^#tb (\d+): (\d+)\/(\d+)/.exec(line);
    if (clock) tick.set(Number(clock[1]), Number(clock[2]) / Number(clock[3]));
    const row = /^(\d+),\s*([^,\s]+),\s*([^,\s]+),\s*[^,\s]+,\s*[^,\s]+,\s*([0-9a-f]+)/.exec(line);
    if (!row) continue;
    const stretch = Number(row[1]);
    const stamp = [row[2], row[3]].map(Number).find(Number.isFinite);
    const at = stretches[stretch]?.from + (stamp ?? NaN) * (tick.get(stretch) ?? NaN);
    if (!Number.isFinite(at)) continue;
    const last = before[stretch];
    if (last && last.header !== row[4]) lists[stretch].changes.push({ from: last.at, to: at });
    lists[stretch].seen.push(at);
    before[stretch] = { header: row[4], at };
  }
  return lists;
}

/** The pictures a decode's log lists of a stretch that starts at `from`, or null when a line of one could not be read: showinfo writes it in pieces
 *  and another thread's line can come between them. A graph counts its pictures from 0, so a count that does not go up is a graph ffmpeg built
 *  again, a change, as is a new `s:` (width x height), which is a resize too. */
export function parseDecodedList(stderr: string, from: number): DecodedPictures | null {
  const found: DecodedPictures = { changes: [], resizes: [], seen: [], sizes: new Set() };
  let before: { n: number; size: string } | undefined;
  for (const line of stderr.split(/\r?\n/)) {
    if (!line.includes("pts_time:")) continue;
    const picture = /n:\s*(\d+) pts:\s*\S+\s+pts_time:(\S+).*?\ss:(\d+x\d+)/.exec(line);
    if (!picture) return null;
    const [n, at, size] = [Number(picture[1]), from + Number(picture[2]), picture[3]];
    if (!Number.isFinite(at)) return null;
    found.seen.push(at);
    found.sizes.add(size);
    if (before && (n <= before.n || size !== before.size)) found.changes.push(at);
    if (before && size !== before.size) found.resizes.push(at);
    before = { n, size };
  }
  return found;
}

/** Whether pictures of `sizes` (width x height) all have one shape. */
function oneShape(sizes: ReadonlySet<string>): boolean {
  const [first, ...rest] = [...sizes].map((size) => size.split("x").map(Number));
  return !!first && rest.every(([w, h]) => w * first[1] === h * first[0]);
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

/** The arguments that open each stretch of a file for its key frames alone, from the one before the stretch on; from the file's start without a
 *  seek, which can land past the first one in a file without an index. */
function keyFramesOf(path: string, stretches: readonly Span[], options: readonly string[]) {
  return stretches.flatMap(({ from, to }) => [
    ...["-noaccurate_seek", ...options],
    ...(from > 0 ? ["-ss", from.toFixed(6)] : []),
    ...["-to", to.toFixed(6), "-i", path],
  ]);
}

/** `read`'s list for each of `stretches`, from the key frame before the stretch on: a seek can land past its second, and a stretch whose first key
 *  frame comes later than it asks is read again from further back, then from the file's start. Null when a read failed. */
async function fromBefore<List extends { seen: number[] }>(
  stretches: readonly Span[],
  frame: number,
  read: (wanted: readonly Span[]) => Promise<List[] | null>,
): Promise<List[] | null> {
  const lists = await read(stretches);
  const from = stretches.map((stretch) => stretch.from);
  for (const back of [LOOK_BACK_S, Infinity]) {
    if (!lists) break;
    const late = stretches.flatMap((stretch, k) =>
      from[k] > 0 && !(lists[k].seen[0] <= stretch.from + frame + 0.002) ? [k] : [],
    );
    if (late.length === 0) break;
    for (const k of late) from[k] = Math.max(0, stretches[k].from - back);
    const again = await read(late.map((k) => ({ from: from[k], to: stretches[k].to })));
    if (!again) return null;
    late.forEach((k, i) => (lists[k] = again[i]));
  }
  return lists;
}

/** The key frames of `stretches` by the header each carries (SHAPE_HEADER); null when ffmpeg failed. */
async function listHeaders(
  runner: CommandRunner,
  path: string,
  header: string,
  stretches: readonly Span[],
  stop: ReadStop,
): Promise<HeaderList[] | null> {
  const run = await ask(
    runner,
    "ffmpeg",
    [
      ...["-hide_banner", "-nostdin", "-v", "error"],
      ...keyFramesOf(path, stretches, ["-discard:v", "nokey"]),
      ...stretches.flatMap((_, k) => ["-map", `${k}:v:0`]),
      ...["-c", "copy", "-bsf:v", header, "-f", "framemd5", "-"],
    ],
    stop,
  );
  return run?.code === 0 ? parseHeaderList(run.stdout, stretches) : null;
}

/** The key frames of `stretches` decoded; null when one failed. Each stretch is a command of its own, a few at a time, its decoder on two threads:
 *  the graphs of one command write their lines at once and showinfo writes a picture's line in pieces, so changes of one stretch were lost in
 *  another's lines, and with a decoder's own count of threads sixteen stretches of a 4K file held 6 GB. */
async function decodePictures(
  runner: CommandRunner,
  path: string,
  stretches: readonly Span[],
  stop: ReadStop,
): Promise<DecodedPictures[] | null> {
  const quick = ["-skip_frame", "nokey", "-skip_loop_filter", "all", "-skip_idct", "all"];
  const lists: DecodedPictures[] = [];
  let next = 0;
  let failed = false;
  const worker = async (): Promise<void> => {
    while (!failed && next < stretches.length) {
      const k = next++;
      const run = await ask(
        runner,
        "ffmpeg",
        [
          ...["-hide_banner", "-nostdin", "-v", "info", "-nostats"],
          ...keyFramesOf(path, [stretches[k]], [...quick, "-threads:v", "2"]),
          ...["-map", "0:v:0", "-vf", "showinfo=checksum=0", "-f", "null", "-"],
        ],
        stop,
      );
      const list = run?.code === 0 ? parseDecodedList(run.stderr, stretches[k].from) : null;
      if (list) lists[k] = list;
      else failed = true;
    }
  };
  await Promise.all(Array.from({ length: Math.min(DECODES_AT_ONCE, stretches.length) }, worker));
  return failed ? null : lists;
}

const together = (lists: readonly DecodedPictures[]): DecodedPictures => ({
  changes: lists.flatMap((list) => list.changes),
  resizes: lists.flatMap((list) => list.resizes),
  seen: lists.flatMap((list) => list.seen),
  sizes: new Set(lists.flatMap((list) => [...list.sizes])),
});

/** The key frames of `stretches`: by their headers where the codec has one, decoding only round the headers that changed, else decoded. Where a read
 *  failed, or a changed header's picture was not decoded, it says it could not tell. */
async function readKeyFrames(
  runner: CommandRunner,
  path: string,
  { codec, frame }: FileFacts,
  stretches: readonly Span[],
  stop: ReadStop,
): Promise<KeyPictures> {
  const decode = (wanted: readonly Span[]) =>
    fromBefore(wanted, frame, (reads) => decodePictures(runner, path, reads, stop));
  const none = (): KeyPictures => ({ ...together([]), latest: -Infinity, unsure: [] });
  const header = SHAPE_HEADER.get(codec);
  const listed = header
    ? await fromBefore(stretches, frame, (reads) => listHeaders(runner, path, header, reads, stop))
    : null;
  if (listed?.some((list) => list.seen.length > 0)) {
    const latest = Math.max(...listed.flatMap((list) => list.seen));
    const changed = listed.flatMap((list) => list.changes);
    if (changed.length === 0) return { ...none(), latest };
    // A header can change and the picture not (a new level): the key frames round each change are decoded.
    const margin = aheadOf(frame);
    const spans = changed.map(({ from, to }) => ({ from, to: to + margin }));
    const decoded = await decode(stretchesToRead(spans));
    if (!decoded) return { ...none(), latest, unsure: spans };
    const found = together(decoded);
    // A change the decode saw, or a header that changed nothing: a picture before it and the new one decoded, and ffmpeg's graph the same.
    const unsure = spans.filter((span, k) => {
      const { from, to } = changed[k];
      const after = (at: number): boolean => at > to - 0.002 && at < span.to + 0.002;
      const before = (at: number): boolean => at > from - 0.002 && at < to - 0.002;
      return !found.changes.some(after) && !(found.seen.some(before) && found.seen.some(after));
    });
    return { ...found, latest: Math.max(latest, ...found.seen), unsure };
  }
  const decoded = await decode(stretches);
  const found = decoded && together(decoded);
  // Not one picture of a video decoded tells nothing.
  if (!found || found.seen.length === 0) return { ...none(), unsure: [{ from: 0, to: Infinity }] };
  return { ...found, latest: Math.max(...found.seen), unsure: [] };
}

/** For each of the clips that play `spans` of a file, the change it meets or null (undefined: where the file's pictures end for it is not known), and
 *  whether the read could tell them all; null when the file's pictures were not listed. */
async function changesIn(
  runner: CommandRunner,
  path: string,
  facts: FileFacts,
  spans: readonly Span[],
  stop: ReadStop,
): Promise<{ changes: (PictureChange | null | undefined)[]; sure: boolean } | null> {
  const keys = await readKeyFrames(runner, path, facts, stretchesToRead(spans), stop);
  const sure = keys.unsure.length === 0;
  const untold = ({ from, to }: Span): boolean =>
    keys.unsure.some((gap) => gap.from < to + ROUND_S && gap.to > from - ROUND_S);
  const meets = (span: Span): boolean =>
    span.to > span.from &&
    (untold(span) ||
      keys.changes.some((at) => at > span.from - ROUND_S && at < span.to + aheadOf(facts.frame)));
  const met = spans.filter(meets);
  if (met.length === 0) return { changes: spans.map(() => null), sure };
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
  if (!last || last.to < end) {
    // The file's last picture, or the last before a pause longer than the list went on for (a call, a still screen): read from it to the file's end.
    // A count of pictures ran out first where key frames are far apart: the read starts at the key frame before it. A file that lists nothing from
    // past its last picture (FLV): from the last key frame found. The end is far past any file's, never left out: the app's ffprobe takes a missing
    // one from memory it never set, so it can list nothing, or stop partway, and still say it worked.
    const from = last?.from ?? Math.max(0, keys.latest);
    const rest = await pictures([`${at(from)}%+100000000`]);
    last = rest && latest(rest);
    // A read from a picture that lists neither it nor a later one failed.
    if (!last || last.from < from - 0.002) return null;
  }
  const final = last;
  // A file joined byte by byte (transport streams, MPEG) starts its clock again at the join. ffmpeg plays on from there and ffprobe's list does not, so
  // its last picture comes before a key frame ffmpeg found: the file goes on, nobody knows for how long. Only a clip that ends by that key frame is
  // known to have pictures to its end.
  const further = keys.latest > final.from + facts.frame / 2;
  const changes = spans.map((span) => {
    if (!meets(span) || !(shows(keys.seen, span) || shows(times, span))) return null;
    if (further && span.to > keys.latest + facts.frame) return undefined;
    return {
      ends: !further && final.to < span.to ? justBeforeEnd(final) : null,
      // A size change the clip does not play across (its own end lands on it) leaves it one size. Where the read could not tell, it has one.
      resizes:
        untold(span) ||
        keys.resizes.some((at) => at > span.from + 0.001 && at < span.to - 0.000002),
      sameShape: !untold(span) && oneShape(keys.sizes),
    };
  });
  return { changes, sure };
}

/** For each of the clips that play `spans` of the file at `path`, the change of its picture it meets; null: the file does not change there, or its
 *  changes are not followed (above); undefined: the file did not answer, or where its pictures end is not known. Answered from the cache while the
 *  file keeps its size; only a read that could tell is kept, so one that failed or ran out of time is made again next time. */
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
    const args = [...QUESTION, "%+#16", "-show_entries", entries, "-of", "json", path];
    const run = await ask(ctx.runner, "ffprobe", args, stop);
    const facts = run?.code === 0 ? parseFileFacts(run.stdout) : undefined;
    if (facts === undefined) return spans.map(() => undefined);
    file = { stamp: stamp ?? "", facts, clips: new Map() };
    if (stamp !== null) known.set(path, file);
  }
  const { facts, clips } = file;
  if (!facts) return spans.map(() => null);
  const keyOf = ({ from, to }: Span): string => `${from}:${to}`;
  const fresh = spans.filter((span) => !clips.has(keyOf(span)));
  const answers = new Map<string, PictureChange | null>();
  const read = fresh.length > 0 ? await changesIn(ctx.runner, path, facts, fresh, stop) : null;
  read?.changes.forEach((change, i) => {
    if (change === undefined) return;
    answers.set(keyOf(fresh[i]), change);
    if (read.sure) clips.set(keyOf(fresh[i]), change);
  });
  return spans.map((span) => {
    const key = keyOf(span);
    return clips.has(key) ? clips.get(key) : answers.get(key);
  });
}

/** Keeps on the render's copy of each video clip the change of its file's picture that it meets (`picture_change`), after the sources are resolved to
 *  paths. Every read ends at `stop` (the load's deadline or the export's Cancel; both required). A clip whose file did not answer by then keeps the
 *  one graph: nobody knows where its file's pictures end, so a graph of its own would hold the last one past them, where the export shows black. */
export async function notePictureChanges(
  ctx: Pick<ClientToolContext, "store" | "runner">,
  timeline: Timeline,
  stop: ReadStop,
): Promise<void> {
  await forEachVideoSource(timeline, stop, async (path, clips) => {
    const spans = clips.map((clip) => ({
      from: Number(clip.source_in) || 0,
      to: Number(clip.source_out) || 0,
    }));
    const read = () => readPictureChanges(ctx, path, spans, stop);
    const changes = await readForExport(stop, read, null);
    changes?.forEach((change, i) => {
      if (change) clips[i][PICTURE_CHANGE_FIELD] = change;
    });
  });
}
