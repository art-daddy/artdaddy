// One ffmpeg pass for a look at a file whose seeks are slow (seekIndex.ts: no seek index). Such a file is read from its
// start for every seek, so a look of twelve frames read it twelve times and an overview of 120 tiles 120 times (24.7 GB
// and 247 GB on an 81-minute 4 GB file a look stalled on in the field, 9 Dec 2026). One process instead reads it once,
// up to the last frame wanted:
// - frames over a wide span: only the keyframes near the times asked are decoded (a bitstream filter drops every other
//   packet before the decoder sees it), and each time gets the keyframe nearest it; its own time is what the look reports.
//   12 frames of that file: 2.4 s instead of 14 s (looks-repro, 15 Dec 2026).
// - frames over a short span: the whole span is decoded and each time gets its exact frame, as a seek would give it.
// - an overview: the first keyframe at or after each of its candidates, as a seek would land near it.
// Pure: times in, ffmpeg expressions out; ffmpeg's lines in, frames out. The runs are mediaFrames.ts's and storyboard.ts's.

/** Keyframes within this many seconds of a time asked are decoded, and the nearest is its frame: a file whose keyframes
 *  are further apart than twice this leaves a time without one, which is then seeked to as before. */
export const NEAR_S = 10;
/** Two distances from a time asked that differ by no more than this many seconds are a tie, which the earlier frame wins:
 *  far above the rounding of a source time in a double (under 1e-11 s in a day-long file), far below the millisecond a
 *  frame's time is counted in. */
export const TIE_S = 1e-9;
/** A span whose every frame takes no more than this many decodes is read whole, and each time gets its exact frame. */
export const EXACT_MAX_FRAMES = 1200;
/** How far before the first time an exact pass starts, so that time's frame is never the pass's first. */
const EXACT_LEAD_S = 0.5;
/** The ffmpeg log level of a pass. Never `verbose`: there the input filter that drops packets logs every packet it drops,
 *  290,000 lines (27 MB) for an 81-minute 60 fps file, which doubled the pass (7.8 s against 3.7 s, an overview 10.8 s
 *  against 4.2 s; looks-media-speed, 15 Dec 2026). `info` still carries showinfo's lines, each frame's time and format. */
export const PASS_LOGLEVEL = "level+info";

export type PassMode = "keyframes" | "exact";

export interface FramesPass {
  mode: PassMode;
  /** Where the pass seeks to (`-ss`), seconds of the source: every time ffmpeg reports is counted from here. */
  ss: number;
  /** Where the pass stops, seconds after `ss` (the trim filter's end, which also ends the read). */
  end: number;
  /** keyframes: what the input's bitstream filter drops (`-bsf:v noise=drop=<this>`). */
  drop?: string;
  /** exact: what the select filter keeps (`select=<this>`, already quoted for a filter graph). */
  select?: string;
}

const s3 = (n: number): string => (Math.round(n * 1000) / 1000).toFixed(3);
/** A comma inside a bitstream filter's option is escaped: the filter list is split on bare commas. */
const BSF_COMMA = "\\,";

/** Ranges that touch or overlap, joined; in order. */
function merged(ranges: Array<[number, number]>): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  for (const [a, b] of [...ranges].sort((x, y) => x[0] - y[0])) {
    const last = out[out.length - 1];
    if (last && a <= last[1]) last[1] = Math.max(last[1], b);
    else out.push([a, b]);
  }
  return out;
}

/** The pass that makes the frames of `times` (source seconds, inside `span`) for a file with no seek index. `fps` is the
 *  source's frame rate (null when not known: a span is then never assumed short). */
export function framesPass(
  times: readonly number[],
  span: readonly [number, number],
  fps: number | null,
): FramesPass {
  const lo = Math.max(0, span[0]);
  const hi = Math.max(lo, span[1]);
  const inside = times.map((t) => Math.min(Math.max(t, lo), hi));
  const first = Math.min(...inside);
  const last = Math.max(...inside);
  const rate = fps && Number.isFinite(fps) && fps > 0 ? fps : 0;
  if (rate && (last - first + EXACT_LEAD_S) * rate <= EXACT_MAX_FRAMES) {
    const ss = Math.max(0, first - EXACT_LEAD_S);
    const rel = [...new Set(inside.map((t) => s3(t - ss)))];
    // The first frame at or after each time: a frame is kept when a time falls after the frame before it (or it is the
    // pass's first) and at or before it. Frames reach the filter in display order, so `prev_t` is the frame shown before.
    const keep = rel.map((r) => `gte(t,${r})*(lt(prev_t,${r})+isnan(prev_t))`).join("+");
    return { mode: "exact", ss, end: Number(s3(last - ss + 2 / rate)), select: `'${keep}'` };
  }
  const ss = Math.max(lo, first - NEAR_S);
  const stop = Math.min(hi, last + NEAR_S);
  const windows = merged(
    inside.map((t) => [Math.max(ss, t - NEAR_S) - ss, Math.min(stop, t + NEAR_S) - ss]),
  );
  const near = windows
    .map(([a, b]) => `between(pts*tb${BSF_COMMA}${s3(a)}${BSF_COMMA}${s3(b)})`)
    .join("+");
  const end = Number(s3(stop - ss));
  // A keyframe past the end is let through too: the trim filter sees it and ends the pass. A pass whose last packets were
  // all dropped would otherwise read on to the end of the file.
  return {
    mode: "keyframes",
    ss,
    end,
    drop: `not(key)+not(${near}+gte(pts*tb${BSF_COMMA}${s3(end)}))`,
  };
}

export interface OverviewPass {
  /** The pass's input options, before its `-i`: `-copyts -start_at_zero`, the seek and the packet filter. Every time the
   *  pass reads is then the file's own, counted from the file's start as a seek counts it. Without `-copyts` ffmpeg
   *  counted them from the seek point rounded to the file's time base: a seek to 10 s in 1001/30000 counted from 300
   *  ticks (10.01 s), so a 29.97 fps AVI's frames all read 10 ms early and the pass took the frame after each one it
   *  should and labelled it 10 ms early (review of art-daddy/artdaddy#224, 18 Dec 2026). */
  input: string[];
  /** Where the pass seeks to (`-ss`): the whole second at or before the span's start. Only where it starts to read: the
   *  frames before it are dropped by ffmpeg's accurate seek, and the times stay the file's own. */
  ss: number;
  /** The head of the pass's filter graph: each frame's time counted in microseconds, and the pass ended at the first
   *  frame at or past the span's end (`trim`, its end the first microsecond not before the span's end). */
  cut: string;
  /** What the input's bitstream filter drops (`-bsf:v noise=drop=<this>`, in `input`). */
  drop: string;
  /** The interval between the overview's candidates, seconds. */
  interval: number;
}

/** The first whole microsecond not before `end` seconds: a frame on microsecond n is before the end exactly when n / 1e6
 *  is, both doubles. The end is rounded to its microsecond and compared back, never rounded up: 2.035 * 1e6 is
 *  2035000.0000000002 in a double, and rounded up it let a keyframe on 2.035 s, the end itself, in (review of
 *  art-daddy/artdaddy#224, 18 Dec 2026). */
export function endMicrosecond(end: number): number {
  const n = Math.round(end * 1e6);
  return Math.max(0, n / 1e6 < end ? n + 1 : n);
}

/** The pass that makes an overview's tiles over [start, end) for a file with no seek index: of the keyframes it reads,
 *  only the first at or after each candidate (storyboard.ts `candidateTimes`: one per interval of max(1 s, span/120), at
 *  its middle) is decoded, so at most one per candidate, and every keyframe before the span's end can be one. The choice
 *  is kept in the filter's own memory (`st`/`ld`): the candidate the last kept keyframe served, plus one. */
export function overviewPass(start: number, end: number, candidates = 120): OverviewPass {
  const from = Math.max(0, start);
  const ss = Math.floor(from);
  const span = Math.max(end - from, 0.001);
  const interval = Math.max(1, span / candidates);
  // The span's start and the candidates' interval written in full (a double's shortest form, which ffmpeg reads back to
  // the same double): one written to 6 places drifted up to 60 us from storyboard.ts's over 120 candidates.
  const slot = `floor((pts*tb-${from})/${interval}+0.5)`;
  // A frame's time in microseconds is a whole number (settb=AVTB), so trim ends the pass at the first frame on or past
  // the end's microsecond. The packet filter lets the first keyframe at or past it through, so the read ends there too.
  const stopUs = endMicrosecond(end);
  const stop = `${Math.floor(stopUs / 1e6)}.${String(stopUs % 1e6).padStart(6, "0")}`;
  const c = BSF_COMMA;
  const drop = `if(not(key)${c}1${c}if(gte(pts*tb${c}${stop})${c}0${c}if(gte(ld(0)${c}${slot})${c}1${c}st(0${c}${slot})*0)))`;
  return {
    input: ["-copyts", "-start_at_zero", "-ss", String(ss), "-bsf:v", `noise=drop=${drop}`],
    ss,
    cut: `settb=AVTB,trim=end=${stop}`,
    interval,
    drop,
  };
}

/** The frames a pass made, in the order it wrote them: each one's time in source seconds (`ss` plus the time showinfo
 *  printed; an overview pass's times are the file's own, so its `ss` here is 0). */
export function passFrameTimes(stderr: string, ss: number): number[] {
  const out: number[] = [];
  for (const m of stderr.matchAll(
    /Parsed_showinfo_\d+[^\n]*?\bn:\s*(\d+)[^\n]*?pts_time:\s*(-?[\d.]+)/g,
  )) {
    const n = Number(m[1]);
    const t = Number(m[2]);
    if (Number.isInteger(n) && n === out.length && Number.isFinite(t)) out.push(Number(s3(ss + t)));
  }
  return out;
}

/** Which of the pass's frames (their times, in order) each time asked gets: the nearest keyframe within {@link NEAR_S}
 *  (an earlier one on a tie, {@link TIE_S}), or for an exact pass the first frame at or after it. Null where none
 *  qualifies. */
export function pickFrames(
  frames: readonly number[],
  times: readonly number[],
  mode: PassMode,
): Array<number | null> {
  return times.map((t) => {
    let best: number | null = null;
    frames.forEach((f, i) => {
      if (mode === "exact") {
        if (f >= t - 1e-3 && (best === null || f < frames[best])) best = i;
        return;
      }
      const d = Math.abs(f - t);
      if (d > NEAR_S + 1e-3) return;
      if (best === null || d < Math.abs(frames[best] - t) - TIE_S) best = i;
    });
    return best;
  });
}
