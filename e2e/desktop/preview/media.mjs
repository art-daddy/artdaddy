// The preview lane's test clips, made here with the shipped ffmpeg from synthetic sources (testsrc2, smptehdbars,
// sine): no clip is downloaded and none is anyone's footage. Big ones (4K at 45 Mbps) are too large to commit, so the
// lane makes them on demand into its media folder and keeps them for the next run (a clip is remade only when missing).
//
// Every clip carries its frame number in a barcode across its top twelfth: 16 cells, white | 12 bits, most significant
// first | parity of the 12 bits | black | white. A captured stage frame (or a frame ffmpeg decodes) therefore says
// which source frame it is, whatever the copy, scale or colour handling did to the rest of the picture.
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
export const root = path.resolve(here, "..", "..", "..");

export const ffmpegPath = () =>
  path.join(root, "src-tauri", "binaries", "artdaddy-ffmpeg-x86_64-pc-windows-msvc.exe");
export const ffprobePath = () =>
  path.join(root, "src-tauri", "binaries", "artdaddy-ffprobe-x86_64-pc-windows-msvc.exe");

const BITS = 12;
const bit = (k) => `mod(floor(N/${2 ** k}),2)`;
const parity = `mod(${Array.from({ length: BITS }, (_, k) => bit(k)).join("+")},2)`;
/** geq on a 16x2 grey source: one cell per column, frame number N. */
const BAR_LUM = `if(eq(X,0)+eq(X,15),255,if(eq(X,14),0,if(eq(X,13),255*${parity},255*mod(floor(N/pow(2,12-X)),2))))`;

/** The frame number from the 16 cell values of one barcode row (any range: the guards set the threshold), or null. */
export function decodeBar(cells) {
  if (!cells || cells.length !== 16) return null;
  const white = (cells[0] + cells[15]) / 2;
  const black = cells[14];
  if (white - black < 40) return null;
  const cut = (white + black) / 2;
  const on = cells.map((v) => (v > cut ? 1 : 0));
  if (!on[0] || !on[15] || on[14]) return null;
  let n = 0;
  let ones = 0;
  for (let x = 1; x <= 12; x++) {
    n = n * 2 + on[x];
    ones += on[x];
  }
  return ones % 2 === on[13] ? n : null;
}

/** A filter graph: `bg` (a source chain giving a yuv picture of w x h at rate r for d seconds) with the barcode on top. */
function withBar({ w, h, r, d, bg, post = "" }) {
  const barH = Math.max(8, Math.round(h / 12 / 2) * 2);
  return (
    `${bg}[bg];` +
    `nullsrc=s=16x2:r=${r}:d=${d},format=gray,geq=lum='${BAR_LUM}',scale=${w}:${barH}:flags=neighbor,format=yuv420p[bar];` +
    `[bg][bar]overlay=0:0:shortest=1${post}[v]`
  );
}

const testsrc = (w, h, r, d, noise = 0) =>
  `testsrc2=s=${w}x${h}:r=${r}:d=${d},format=yuv420p${noise ? `,noise=alls=${noise}:allf=t+u` : ""}`;
const bars = (w, h, r, d) => `smptehdbars=s=${w}x${h}:r=${r}:d=${d},format=yuv420p`;
const tags = (space, primaries, trc, range) => [
  "-colorspace",
  space,
  "-color_primaries",
  primaries,
  "-color_trc",
  trc,
  "-color_range",
  range,
];
const BT709 = tags("bt709", "bt709", "bt709", "tv");
/** The same tags on the frames themselves: this ffmpeg takes a stream's primaries and transfer from its frames, and
 *  the -color_primaries / -color_trc options alone left both "unknown". */
const tagFrames = (cli) => {
  const v = (k) => cli[cli.indexOf(k) + 1];
  return `,setparams=colorspace=${v("-colorspace")}:color_primaries=${v("-color_primaries")}:color_trc=${v("-color_trc")}`;
};
const sine = (d) => ["-f", "lavfi", "-i", `sine=frequency=440:sample_rate=48000:duration=${d}`];
const AAC = ["-map", "0:a", "-c:a", "aac", "-b:a", "128k"];

function x264(o) {
  const { w, h, r = 30, d, bg, post, gop = 30, bf = 0, rate, extra = [], audio = true } = o;
  const { pix = "yuv420p", profile = "high", tag = BT709, params = "" } = o;
  return [
    ...(audio ? sine(d) : []),
    "-filter_complex",
    withBar({ w, h, r, d, bg, post: `${post ?? ""}${tagFrames(tag)}` }),
    "-map",
    "[v]",
    ...(audio ? AAC : ["-an"]),
    "-c:v",
    "libx264",
    "-preset",
    "veryfast",
    "-profile:v",
    profile,
    "-pix_fmt",
    pix,
    "-g",
    String(gop),
    "-keyint_min",
    String(gop),
    "-sc_threshold",
    "0",
    "-bf",
    String(bf),
    ...(rate ? ["-b:v", rate, "-maxrate", rate, "-bufsize", rate] : ["-crf", "18"]),
    ...(params ? ["-x264-params", params] : []),
    ...tag,
    ...extra,
    "-t",
    String(d),
  ];
}

function x265({ w, h, r = 30, d, bg, pix, profile, rate }) {
  return [
    ...sine(d),
    "-filter_complex",
    withBar({ w, h, r, d, bg, post: tagFrames(BT709) }),
    "-map",
    "[v]",
    ...AAC,
    "-c:v",
    "libx265",
    "-preset",
    "ultrafast",
    "-profile:v",
    profile,
    "-pix_fmt",
    pix,
    "-tag:v",
    "hvc1",
    "-b:v",
    rate,
    "-x265-params",
    "log-level=error:keyint=30:min-keyint=30",
    ...BT709,
    "-t",
    String(d),
  ];
}

const HD = { w: 1920, h: 1080 };
const UHD = { w: 3840, h: 2160 };
/** A 5 s 1080p colour-bar clip of one H.264 kind. */
const kind = (name, o) => ({
  name,
  args: x264({ ...HD, d: 5, bg: bars(1920, 1080, o.r ?? 30, 5), audio: false, ...o }),
});
const KINDS = [
  "k_high10",
  "k_high422",
  "k_high444",
  "k_1080i",
  "k_fullrange",
  "k_hlg10",
  "k_pq10",
  "k_hlg8",
];

/** Every clip, by name. `from` makes a clip by remuxing another one, stream for stream (audio re-encoded with `audio`). */
export const CLIPS = [
  // 1: 8-bit 4:2:0 H.264, the kind the check clip proves.
  {
    name: "phone1080_g30.mp4",
    args: x264({
      ...HD,
      d: 30,
      bg: testsrc(1920, 1080, 30, 30, 6),
      rate: "17M",
      extra: ["-level", "4.0"],
    }),
  },
  {
    name: "phone4k_g30_45m.mp4",
    args: x264({
      ...UHD,
      d: 30,
      bg: testsrc(3840, 2160, 30, 30, 12),
      rate: "45M",
      extra: ["-level", "5.1"],
    }),
  },
  {
    name: "screen1080_g300.mp4",
    args: x264({
      ...HD,
      d: 30,
      bg: testsrc(1920, 1080, 30, 30),
      gop: 300,
      bf: 3,
      rate: "6M",
      params: "scenecut=0",
    }),
  },
  { name: "phone1080_g30.mov", from: "phone1080_g30.mp4", mux: "mov" },
  { name: "phone4k_g30_45m.mov", from: "phone4k_g30_45m.mp4", mux: "mov" },
  { name: "screen1080_g300.mov", from: "screen1080_g300.mp4", mux: "mov" },
  // 0: a web-decodable video that is not H.264: a build whose H.264 check fails still writes an h264-0 marker for it.
  {
    name: "vp9_360.mp4",
    args: [
      "-filter_complex",
      withBar({ w: 640, h: 360, r: 30, d: 3, bg: testsrc(640, 360, 30, 3) }),
      "-map",
      "[v]",
      "-an",
      "-c:v",
      "libvpx-vp9",
      "-b:v",
      "1M",
      "-deadline",
      "realtime",
      "-cpu-used",
      "8",
      "-t",
      "3",
    ],
  },
  // 3: H.264 the check clip does not prove.
  kind("k_high10.mp4", { pix: "yuv420p10le", profile: "high10" }),
  kind("k_high422.mp4", { pix: "yuv422p", profile: "high422" }),
  kind("k_high444.mp4", { pix: "yuv444p", profile: "high444" }),
  kind("k_1080i.mp4", {
    r: "30000/1001",
    params: "tff=1",
    extra: ["-flags", "+ildct+ilme", "-field_order", "tt"],
  }),
  kind("k_fullrange.mp4", { pix: "yuvj420p", tag: tags("bt709", "bt709", "bt709", "pc") }),
  kind("k_hlg10.mp4", {
    pix: "yuv420p10le",
    profile: "high10",
    tag: tags("bt2020nc", "bt2020", "arib-std-b67", "tv"),
  }),
  kind("k_pq10.mp4", {
    pix: "yuv420p10le",
    profile: "high10",
    tag: tags("bt2020nc", "bt2020", "smpte2084", "tv"),
  }),
  kind("k_hlg8.mp4", { tag: tags("bt2020nc", "bt2020", "arib-std-b67", "tv") }),
  ...KINDS.map((k) => ({ name: `${k}.mov`, from: `${k}.mp4`, mux: "mov" })),
  // 4: containers the preview's demuxer cannot read.
  { name: "c_src.mp4", args: x264({ ...HD, d: 5, bg: testsrc(1920, 1080, 30, 5) }) },
  { name: "c_h264.mkv", from: "c_src.mp4", mux: "matroska" },
  {
    name: "c_h264.mts",
    from: "c_src.mp4",
    mux: "mpegts",
    audio: ["-bsf:v", "h264_mp4toannexb", "-c:a", "ac3", "-b:a", "192k"],
  },
  {
    name: "c_h264.avi",
    from: "c_src.mp4",
    mux: "avi",
    audio: ["-bsf:v", "h264_mp4toannexb", "-c:a", "ac3", "-b:a", "192k"],
  },
  { name: "c_mkv_named.mp4", from: "c_src.mp4", mux: "matroska" },
  // 6 and 10: HEVC, which this web view cannot decode.
  {
    name: "hevc8_4k.mp4",
    args: x265({
      ...UHD,
      d: 30,
      bg: testsrc(3840, 2160, 30, 30, 10),
      pix: "yuv420p",
      profile: "main",
      rate: "25M",
    }),
  },
  {
    name: "hevc10_4k.mp4",
    args: x265({
      ...UHD,
      d: 30,
      bg: testsrc(3840, 2160, 30, 30, 10),
      pix: "yuv420p10le",
      profile: "main10",
      rate: "25M",
    }),
  },
  {
    name: "hevc8_4k_60s.mp4",
    args: x265({
      ...UHD,
      d: 60,
      bg: testsrc(3840, 2160, 30, 60),
      pix: "yuv420p",
      profile: "main",
      rate: "20M",
    }),
  },
  // 8: frame accuracy. A phone-like variable frame rate (intervals of 22 to 45 ms around 30 fps; the fine timebase keeps
  // the jitter, which ticks of 1/30 s would round away), and B-frames in open GOPs.
  {
    name: "vfr_phone.mp4",
    args: x264({
      ...HD,
      d: 10,
      bg: testsrc(1920, 1080, 30, 10),
      post: ",settb=1/600,setpts='(N/30+0.012*sin(N))/TB'",
      extra: ["-fps_mode", "vfr", "-enc_time_base:v", "1/600", "-video_track_timescale", "600"],
    }),
  },
  {
    name: "bframes_opengop.mp4",
    args: x264({
      ...HD,
      d: 10,
      bg: testsrc(1920, 1080, 30, 10),
      gop: 60,
      bf: 3,
      params: "open-gop=1:b-pyramid=normal:scenecut=0",
    }),
  },
];

/** The clip named `name` from `CLIPS`. */
export const clip = (name) => {
  const c = CLIPS.find((x) => x.name === name);
  if (!c) throw new Error(`no clip named ${name}`);
  return c;
};

function run(exe, args, label) {
  const r = spawnSync(exe, args, { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  if (r.status !== 0)
    throw new Error(`${label} failed (${r.status}): ${(r.stderr || "").slice(-1500)}`);
  return r;
}

const MUX = { ".mp4": "mp4", ".mov": "mov" };

/** Make every clip in `names` (default: all) that is not in `dir` yet. Returns { name: { made, ms, bytes } }. */
export function ensureMedia(dir, names = CLIPS.map((c) => c.name), log = console.log) {
  mkdirSync(dir, { recursive: true });
  const out = {};
  const make = (name) => {
    const target = path.join(dir, name);
    if (out[name]) return out[name];
    if (existsSync(target)) return (out[name] = { made: false, bytes: statSync(target).size });
    const c = clip(name);
    if (c.from) make(c.from);
    const t0 = Date.now();
    const tmp = path.join(dir, `.tmp-${name}`);
    rmSync(tmp, { force: true });
    const head = ["-hide_banner", "-loglevel", "error", "-y"];
    if (c.from) {
      const muxFlags = c.mux === "mov" ? ["-movflags", "+faststart"] : [];
      const inp = ["-i", path.join(dir, c.from), "-map", "0", "-c", "copy"];
      run(
        ffmpegPath(),
        [...head, ...inp, ...(c.audio ?? []), ...muxFlags, "-f", c.mux, tmp],
        `remux ${name}`,
      );
    } else {
      const fmt = MUX[path.extname(name)];
      run(
        ffmpegPath(),
        [...head, ...c.args, "-movflags", "+faststart", "-f", fmt, tmp],
        `make ${name}`,
      );
    }
    renameSync(tmp, target);
    out[name] = { made: true, ms: Date.now() - t0, bytes: statSync(target).size };
    log(
      `  made ${name} in ${((Date.now() - t0) / 1000).toFixed(1)} s (${(out[name].bytes / 1e6).toFixed(1)} MB)`,
    );
    return out[name];
  };
  for (const name of names) make(name);
  return out;
}

/** Twenty distinct 3 s 1080p H.264 clips (each its own hue, so no two files are alike and the library keeps twenty
 *  assets, not one) in a folder of their own, for one import of a whole folder. Returns the folder. */
export function ensureMany(dir, count = 20) {
  const folder = path.join(dir, `many${count}`);
  mkdirSync(folder, { recursive: true });
  for (let i = 1; i <= count; i++) {
    const target = path.join(folder, `clip_${String(i).padStart(2, "0")}.mp4`);
    if (existsSync(target)) continue;
    const bg = `testsrc2=s=1920x1080:r=30:d=3,format=yuv420p,hue=h=${i * 18}`;
    const args = x264({ ...HD, d: 3, bg });
    run(
      ffmpegPath(),
      [
        "-hide_banner",
        "-loglevel",
        "error",
        "-y",
        ...args,
        "-movflags",
        "+faststart",
        "-f",
        "mp4",
        `${target}.tmp`,
      ],
      `make ${target}`,
    );
    renameSync(`${target}.tmp`, target);
  }
  return folder;
}

/** The rotation fixtures this lane places (a subset of the repository's set, every turn and a flip). */
export const ROTATIONS = [
  "h264_rot0.mp4",
  "h264_rot90.mp4",
  "h264_rot180.mp4",
  "h264_rot270.mp4",
  "h264_rot90_hflip.mp4",
  "h264_rot0_movie90.mp4",
];
/** Copy the repository's rotation fixtures into `dir`; returns their expected display sizes and corner colours. */
export function rotationFixtures(dir) {
  const from = path.join(root, "e2e", "ui", "fixtures", "rotation");
  mkdirSync(dir, { recursive: true });
  for (const n of ROTATIONS) copyFileSync(path.join(from, n), path.join(dir, n));
  return JSON.parse(readFileSync(path.join(from, "expected.json"), "utf8")).fixtures;
}

/** ffprobe's view of a file's first video stream and its container. */
export function probe(file) {
  const r = run(
    ffprobePath(),
    [
      "-v",
      "error",
      "-print_format",
      "json",
      "-show_format",
      "-show_streams",
      "-select_streams",
      "v:0",
      file,
    ],
    `ffprobe ${file}`,
  );
  const j = JSON.parse(r.stdout);
  const v = j.streams?.[0] ?? {};
  return {
    container: j.format?.format_name,
    codec: v.codec_name,
    profile: v.profile,
    level: v.level,
    pix_fmt: v.pix_fmt,
    field_order: v.field_order ?? null,
    color_range: v.color_range ?? null,
    color_space: v.color_space ?? null,
    color_transfer: v.color_transfer ?? null,
    width: v.width,
    height: v.height,
    r_frame_rate: v.r_frame_rate,
    bit_rate: Number(j.format?.bit_rate) || null,
    duration: Number(j.format?.duration) || null,
  };
}

/** Every video frame's presentation time in seconds, in presentation order. */
export function frameTimes(file) {
  const r = run(
    ffprobePath(),
    [
      "-v",
      "error",
      "-select_streams",
      "v:0",
      "-show_entries",
      "frame=best_effort_timestamp_time",
      "-of",
      "csv=p=0",
      file,
    ],
    `ffprobe frames ${file}`,
  );
  return r.stdout
    .split(/\r?\n/)
    .map((line) => parseFloat(line))
    .filter((t) => Number.isFinite(t))
    .sort((a, b) => a - b);
}

/** The top strip's middle row, 16 cells wide (each the mean of its cell). */
const BAR_READ = "crop=iw:ih/48:0:ih/96,scale=16:1:flags=area";

/** The barcode of the frame ffmpeg shows at `t` seconds of `file` (an accurate seek), or of frame `index`. */
export function ffmpegFrameNumber(file, { t, index } = {}) {
  const vf = index !== undefined ? `select=eq(n\\,${index}),${BAR_READ}` : BAR_READ;
  const r = spawnSync(
    ffmpegPath(),
    [
      "-v",
      "error",
      ...(t !== undefined ? ["-ss", String(t)] : []),
      "-i",
      file,
      "-vf",
      vf,
      "-frames:v",
      "1",
      "-f",
      "rawvideo",
      "-pix_fmt",
      "gray",
      "-",
    ],
    { maxBuffer: 1 << 20 },
  );
  if (r.status !== 0 || r.stdout.length < 16) return null;
  return decodeBar([...r.stdout.subarray(0, 16)]);
}

/** Decode frame `index` of `file` to RGB24 of w x h as a correct player shows it (the given matrix and range). */
export function ffmpegFrameRgb(file, { index, w = 320, h = 180, matrix = "bt709", range = "tv" }) {
  const scale = `scale=${w}:${h}:flags=area:in_color_matrix=${matrix}:in_range=${range},format=rgb24`;
  const r = spawnSync(
    ffmpegPath(),
    [
      "-v",
      "error",
      "-i",
      file,
      "-vf",
      `select=eq(n\\,${index}),${scale}`,
      "-frames:v",
      "1",
      "-f",
      "rawvideo",
      "-pix_fmt",
      "rgb24",
      "-",
    ],
    { maxBuffer: 64 << 20 },
  );
  return r.status === 0 && r.stdout.length === w * h * 3 ? r.stdout : null;
}

/** A PNG on disk, cropped to `crop` ({x,y,w,h} in its pixels) when given, scaled to w x h RGB24 (area average). */
export function pngRgb(png, { w = 320, h = 180, crop } = {}) {
  const vf = `${crop ? `crop=${crop.w}:${crop.h}:${crop.x}:${crop.y},` : ""}scale=${w}:${h}:flags=area,format=rgb24`;
  const r = spawnSync(
    ffmpegPath(),
    [
      "-v",
      "error",
      "-i",
      png,
      "-vf",
      vf,
      "-frames:v",
      "1",
      "-f",
      "rawvideo",
      "-pix_fmt",
      "rgb24",
      "-",
    ],
    { maxBuffer: 64 << 20 },
  );
  return r.status === 0 && r.stdout.length === w * h * 3 ? r.stdout : null;
}

/** The barcode in a PNG (a stage capture), read like ffmpegFrameNumber reads a decoded frame. */
export function pngFrameNumber(png, crop) {
  const vf = `${crop ? `crop=${crop.w}:${crop.h}:${crop.x}:${crop.y},` : ""}${BAR_READ}`;
  const r = spawnSync(
    ffmpegPath(),
    [
      "-v",
      "error",
      "-i",
      png,
      "-vf",
      vf,
      "-frames:v",
      "1",
      "-f",
      "rawvideo",
      "-pix_fmt",
      "gray",
      "-",
    ],
    {
      maxBuffer: 1 << 20,
    },
  );
  return r.status === 0 && r.stdout.length >= 16 ? decodeBar([...r.stdout.subarray(0, 16)]) : null;
}

/** Mean absolute difference per channel (0..255) between two RGB24 pictures of the same size, below the barcode's
 *  rows (the top `skipTop` fraction), and the worst 8x8 block's mean. */
export function rgbDiff(a, b, w = 320, h = 180, skipTop = 1 / 10) {
  if (!a || !b || a.length !== b.length) return null;
  const y0 = Math.ceil(h * skipTop);
  let sum = 0;
  let count = 0;
  const blocks = new Map();
  for (let y = y0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 3;
      const d =
        (Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2])) / 3;
      sum += d;
      count += 1;
      const key = `${Math.floor(x / 8)},${Math.floor(y / 8)}`;
      const blk = blocks.get(key) ?? [0, 0];
      blk[0] += d;
      blk[1] += 1;
      blocks.set(key, blk);
    }
  let worst = 0;
  for (const [s, n] of blocks.values()) worst = Math.max(worst, s / n);
  return { mean: +(sum / count).toFixed(2), worstBlock: +worst.toFixed(1) };
}
