// A stand-in for the ffmpeg run of a look's one pass (tools/keyframePass.ts) over a file described by its packets. It
// does what ffmpeg does with the run's own arguments: seeks to the keyframe at or before `-ss`, hands every packet to the
// input's bitstream filter expression (`-bsf:v noise=drop=...`, its times counted from the seek point, or the file's own
// with `-copyts`), decodes what is left, drops frames before the seek point (the accurate seek), ends at the first frame
// past `trim=end`, keeps what `select` keeps (its `t` and `prev_t`), and reports each frame it writes as showinfo does.
// The expressions are evaluated by test/avExpr.ts, so a wrong expression gives the wrong frames here as it would in
// ffmpeg.
import { parseAvExpr, unescapeOption, type AvExpr } from "./avExpr";

/** A file whose keyframes come every `keyEvery` seconds from 0 and whose other frames come at `fps`. */
export interface PacketFile {
  duration: number;
  fps: number;
  keyEvery: number;
}

export interface Packet {
  t: number;
  key: boolean;
}

const made = new Map<string, readonly Packet[]>();

/** The file's packets, in order; the same array for the same file (a property test asks for it many times). */
export function packetsOf(f: PacketFile): readonly Packet[] {
  const key = `${f.duration}|${f.fps}|${f.keyEvery}`;
  const known = made.get(key);
  if (known) return known;
  const out: Packet[] = [];
  const step = 1 / f.fps;
  const perKey = Math.max(1, Math.round(f.keyEvery * f.fps));
  for (let n = 0; n * step < f.duration; n++)
    out.push({ t: Math.round(n * step * 1e6) / 1e6, key: n % perKey === 0 });
  made.set(key, out);
  return out;
}

/** A duration as ffmpeg reads an option (av_parse_time), in whole microseconds: digits past the sixth after the point
 *  are ignored. */
function microseconds(s: string): number {
  const m = /^(\d+)(?:\.(\d*))?$/.exec(s);
  if (!m) throw new Error(`not a duration ffmpeg reads: ${s}`);
  return Number(m[1]) * 1e6 + Number(`${m[2] ?? ""}000000`.slice(0, 6));
}

/** What one pass run writes: its frames' times as showinfo prints them (counted from the seek point, or the file's own
 *  with `-copyts`), in order, and showinfo's lines for them. The file's times are counted in milliseconds. */
export function emulatePass(
  args: readonly string[],
  file: PacketFile,
): { rel: number[]; stderr: string } {
  const ss = Number(args[args.indexOf("-ss") + 1]);
  const copyts = args.includes("-copyts");
  const bsf = args.indexOf("-bsf:v");
  const drop: AvExpr | null =
    bsf >= 0 ? parseAvExpr(unescapeOption(args[bsf + 1].replace(/^noise=drop=/, ""))) : null;
  const graph = args[args.indexOf("-filter_complex") + 1] ?? "";
  const trimEnd = /trim=end=([^,;:[\]]+)/.exec(graph)?.[1];
  // trim keeps a frame while its time is before its end, both counted in its input's time base, the end rounded to it:
  // microseconds after `settb=AVTB`, else the file's milliseconds.
  const endUs = trimEnd === undefined ? Infinity : microseconds(trimEnd);
  const inMicroseconds = /settb=AVTB,trim=/.test(graph);
  const past = (r: number): boolean =>
    inMicroseconds
      ? Math.round(r * 1000) * 1000 >= endUs
      : Math.round(r * 1000) >= Math.round(endUs / 1000);
  const sel = /select='([^']*)'/.exec(graph)?.[1];
  const select = sel ? parseAvExpr(sel) : null;
  const packets = packetsOf(file);
  let from = 0;
  packets.forEach((p, i) => {
    if (p.key && p.t <= ss + 1e-9) from = i;
  });
  const rel: number[] = [];
  let prev = NaN;
  for (const p of packets.slice(from)) {
    // Without -copyts ffmpeg counts the times from the seek point; with it they stay the file's own, and the accurate
    // seek drops the frames before the seek point, rounded to the file's millisecond.
    const r = Math.round((copyts ? p.t : p.t - ss) * 1000) / 1000;
    if (drop && drop.eval({ pts: Math.round(r * 1000), tb: 0.001, key: p.key ? 1 : 0 }) > 0)
      continue;
    if (copyts ? Math.round(r * 1000) < Math.round(ss * 1000) : r < 0) continue;
    if (past(r)) break;
    if (select) {
      const keep = select.eval({ t: r, prev_t: prev }) > 0;
      prev = r;
      if (!keep) continue;
    }
    rel.push(r);
  }
  const stderr = [
    "[Parsed_showinfo_1 @ 0000] [info] config in time_base: 1/1000, frame_rate: 60/1",
    ...rel.map(
      (r, n) =>
        `[Parsed_showinfo_1 @ 0000] [info] n:${String(n).padStart(4)} pts:${String(Math.round(r * 1000)).padStart(7)} pts_time:${r} duration: 17 fmt:yuv420p`,
    ),
    "[AVIOContext @ 0000] [verbose] Statistics: 2191765574 bytes read, 4 seeks",
  ].join("\n");
  return { rel, stderr };
}
