// run_ffmpeg with real Windows paths, from an outside agent in the REAL app (art-daddy/backlog#279 and #280,
// art-daddy/artdaddy#99).
//
// #279: run_ffmpeg put the absolute path of {out} and {in0}, {in1}, ... into the agent's filtergraph as it was, and on
// Windows the drive's colon ended the filter's option, so every command whose filter names a file failed with -22
// (all 6 MCP run_ffmpeg failures of one person, 25 to 27 Nov: astats measurements written to {out}). #280: a failed
// run's reply showed the agent ffmpeg's version banner, never the line that said what was wrong.
//
// This lane sends the field's calls, and the other filters that name a file, through the real door (Rust's JSON-RPC
// on 127.0.0.1:19787, the web view's bridge, the tool host, the shipped ffmpeg) and judges what the app made: the
// text a measuring filter wrote (read back with read_file, and on disk in the project's folder), the media it filed
// in internals/library.json (and the pixels of a burned-in subtitle), and what a failed run tells the agent. Media
// is made here with the shipped ffmpeg; no person's media is used.
//
//   python <wiki>/scripts/dispatch.py slot real-app --item <item> -- node --experimental-websocket e2e/desktop/mcp/ffmpegPaths.mjs [filter] [--label L] [--baseline <report.json>] [--other-drive]
//
// The project starts in the app's own projects folder (a drive path and nothing else, the field's case), then is
// moved with File > Save Project As... into a folder named `QA paths [it's], a;b=c ü日本` (the native dialog answered by
// export/nativeDialog.ps1), and the rest runs there, with inputs linked from a folder named the same way.
// `--baseline` names the report of an earlier run (the build before the change): each output this lane fingerprints
// (decoded video and audio, size, shape, measured text) must be the same in this run. `--other-drive` maps a free
// drive letter onto a folder of the run (`subst`, removed at the end) and links inputs from it.
//
// What a run needs and does, as numberText.mjs and run.mjs do: the real-app slot of the lab PC; port 19787 free when
// it starts, and every request sent only after Windows said this run's app holds it; the shell built under the MCP
// lane's own identity (app.mjs); the shared stand-in server (503 for everything but the build check, never 401 on a
// sign-in route). Only free, local tools are called (client.mjs refuses the rest). It creates projects named
// `sweep_qa-ffpaths ...` only, checks before every call that one of them is the open project, and removes what it made
// at the end: through the app, and the folder Save As leaves behind in the projects folder.
//
// Output: reports/qa/mcp/ffpaths-<label>-<stamp>/report.json and evidence/. Exit code 1 when a check failed.
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";

import { record } from "../../lib/timing.mjs";
import { nativeDialog, openMenu, projectDir, removeProjects } from "../export/journey.mjs";
import { projectsRoot } from "../webdriver.mjs";
import {
  App,
  artdaddyProcesses,
  buildShell,
  IDENTIFIER,
  linkKeyExists,
  MCP_PORT,
  portHolder,
  processCommandLine,
  removeLinkKey,
  root,
  signInLinkTarget,
  sleep,
  startPage,
  WINDOW_TITLE,
} from "./app.mjs";
import { doorAnswers, mcpClient, NotOurPort } from "./client.mjs";

const argv = process.argv.slice(2);
const option = (name) => {
  const at = argv.indexOf(`--${name}`);
  return at >= 0 ? argv[at + 1] : undefined;
};
const VALUED = new Set(["--label", "--baseline"]);
const label = (option("label") ?? "run").replace(/[^a-z0-9-]/gi, "-");
const baselineFile = option("baseline");
const otherDrive = argv.includes("--other-drive");
const filter = argv.find((a, i) => !a.startsWith("--") && !VALUED.has(argv[i - 1])) ?? "";
const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
const runDir = path.join(root, "reports", "qa", "mcp", `ffpaths-${label}-${stamp}`);
const evidenceDir = path.join(runDir, "evidence");
mkdirSync(evidenceDir, { recursive: true });
const API_PORT = Number(process.env.ARTDADDY_QA_FFPATHS_API_PORT || 8393);
const OURS = /^sweep_qa_ffpaths_/;

/** Every character either of ffmpeg's filtergraph parsers reads as special that Windows allows in a name, a space,
 *  and letters outside ASCII. The project is saved into a folder of this name, and inputs are linked from one. */
const SPECIAL = "QA paths [it's], a;b=c ü日本";
const MEDIA_FOLDER = "media [it's], a;b=c ü日本";
const USER = os.userInfo().username;

const report = {
  lane: "e2e/desktop/mcp/ffmpegPaths.mjs",
  label,
  started: new Date().toISOString(),
  filter,
  baseline: baselineFile ?? null,
  machine: {
    host: os.hostname(),
    cpus: os.cpus().length,
    totalMemoryGb: Math.round(os.totalmem() / 1e9),
  },
  build: {},
  scenarios: [],
};

const git = (...args) =>
  spawnSync("git", ["-C", root, ...args], { encoding: "utf8" }).stdout.trimEnd();
const brief = (v, n = 400) => {
  const s = typeof v === "string" ? v : JSON.stringify(v);
  return s && s.length > n ? `${s.slice(0, n)}…` : s;
};

// ---------------------------------------------------------------------------------------------------------------
// The shipped ffmpeg, for making media and reading what the app made.

function shipped(name) {
  const dir = path.join(root, "src-tauri", "binaries");
  const file = readdirSync(dir).find(
    (f) => f.startsWith(`artdaddy-${name}-`) && /\.exe$|^[^.]+$/.test(f),
  );
  if (!file) throw new Error(`no shipped ${name} in ${dir} (run the sidecar fetch first)`);
  return path.join(dir, file);
}
const FFMPEG = shipped("ffmpeg");
const FFPROBE = shipped("ffprobe");

function ff(args) {
  const r = spawnSync(FFMPEG, ["-hide_banner", "-y", "-nostdin", ...args], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true,
  });
  if (r.status !== 0) throw new Error(`ffmpeg failed: ${(r.stderr ?? "").slice(-600)}`);
  return r;
}

function probe(file) {
  const r = spawnSync(
    FFPROBE,
    [
      ...["-v", "error", "-show_entries"],
      "stream=codec_type,width,height,display_aspect_ratio,sample_rate,channels:format=duration",
      ...["-of", "json", file],
    ],
    { encoding: "utf8", windowsHide: true },
  );
  const j = JSON.parse(r.stdout || "{}");
  const video = (j.streams ?? []).find((s) => s.codec_type === "video") ?? null;
  const audio = (j.streams ?? []).find((s) => s.codec_type === "audio") ?? null;
  return { video, audio, duration: Number(j.format?.duration ?? NaN) };
}

/** The MD5 of one decoded stream: what a person sees or hears, whatever the container says. `pixFmt` decodes the
 *  picture to one pixel format first, for two files that store the same pixels differently. */
function decodedMd5(file, stream, pixFmt = null) {
  const r = spawnSync(
    FFMPEG,
    [
      ...["-hide_banner", "-nostdin", "-i", file, "-map", `0:${stream}:0`],
      ...(pixFmt ? ["-pix_fmt", pixFmt] : []),
      ...["-f", "md5", "-"],
    ],
    { encoding: "utf8", windowsHide: true },
  );
  return r.status === 0 ? ((r.stdout.match(/MD5=([0-9a-f]{32})/) ?? [])[1] ?? null) : null;
}

/** What an output is, for comparing two builds: its decoded streams, its shape and its length. */
function fingerprint(file) {
  const p = probe(file);
  return {
    video: p.video ? decodedMd5(file, "v") : null,
    audio: p.audio ? decodedMd5(file, "a") : null,
    width: p.video?.width ?? null,
    height: p.video?.height ?? null,
    dar: p.video?.display_aspect_ratio ?? null,
    channels: p.audio?.channels ?? null,
    sampleRate: p.audio?.sample_rate ?? null,
    duration: Number.isFinite(p.duration) ? Math.round(p.duration * 100) / 100 : null,
    sha256: createHash("sha256").update(readFileSync(file)).digest("hex").slice(0, 16),
  };
}

/** The brightest luma in the bottom third of the frame at `t` seconds: where a subtitle is drawn. */
function bottomYmax(file, t) {
  const r = spawnSync(
    FFMPEG,
    [
      ...["-hide_banner", "-nostdin", "-ss", String(t), "-i", file, "-frames:v", "1", "-vf"],
      "crop=iw:ih/3:0:ih*2/3,signalstats,metadata=mode=print:key=lavfi.signalstats.YMAX",
      ...["-f", "null", "-"],
    ],
    { encoding: "utf8", windowsHide: true },
  );
  const m = (r.stderr ?? "").match(/lavfi\.signalstats\.YMAX=(\d+)/);
  return m ? Number(m[1]) : null;
}

function frameTo(file, t, out) {
  try {
    ff(["-ss", String(t), "-i", file, "-frames:v", "1", out]);
  } catch {
    /* evidence only */
  }
}

/** The media this lane works on, made here: a 3 s clip whose tone goes silent at 1.5 s and whose picture goes black
 *  at 2 s (dark grey before, so a white subtitle stands out), a re-encoded copy of it, subtitles, and a short tone
 *  that is imported as bytes (copied into the project, so it lies inside the project's folder). */
function makeMedia(base) {
  const dir = path.join(base, MEDIA_FOLDER);
  mkdirSync(dir, { recursive: true });
  const video = path.join(dir, "it's, v=2; ü.mp4");
  ff([
    ...["-f", "lavfi", "-i", "color=c=0x202020:s=320x240:r=25:d=3"],
    ...["-f", "lavfi", "-i", "sine=frequency=440:duration=3", "-filter_complex"],
    "[1:a]volume=enable='gte(t,1.5)':volume=0,pan=stereo|c0=c0|c1=c0[a];[0:v]drawbox=enable='gte(t,2)':color=black:t=fill[v]",
    ...["-map", "[v]", "-map", "[a]", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac"],
    ...["-shortest", video],
  ]);
  const exported = path.join(dir, "export [final].mp4");
  ff(["-i", video, "-c:v", "copy", "-c:a", "aac", exported]);
  const srt = path.join(dir, "subs [it's] ü日本.srt");
  writeFileSync(srt, "1\r\n00:00:00,000 --> 00:00:02,000\r\nQA SUBTITLE LINE\r\n");
  const tone = path.join(base, "tone copied in.wav");
  ff([
    ...["-f", "lavfi", "-i", "sine=frequency=330:sample_rate=16000:duration=2"],
    ...["-af", "volume=enable='gte(t,1)':volume=0", "-ac", "1", tone],
  ]);
  return { dir, video, exported, srt, tone };
}

// ---------------------------------------------------------------------------------------------------------------
// The stand-in server: the shared one, as its own process, logging method, path and status only.

async function startStandIn() {
  const log = path.join(runDir, "stand-in.log");
  const child = spawn(
    process.execPath,
    [
      path.join(root, "scripts", "qa", "standInServer.mjs"),
      "--port",
      String(API_PORT),
      "--log",
      log,
    ],
    { cwd: root, stdio: "ignore", windowsHide: true },
  );
  const url = `http://127.0.0.1:${API_PORT}`;
  for (let i = 0; i < 100; i += 1) {
    if (
      await fetch(`${url}/health`).then(
        () => true,
        () => false,
      )
    )
      break;
    await sleep(100);
  }
  return {
    url,
    lines: () => {
      try {
        return readFileSync(log, "utf8").split(/\r?\n/).filter(Boolean);
      } catch {
        return [];
      }
    },
    close: () => {
      try {
        child.kill();
      } catch {
        /* gone */
      }
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------
// The saved project, as the app wrote it.

const registryFile = () => path.join(path.dirname(projectsRoot()), "projects.json");
function registry() {
  try {
    return JSON.parse(readFileSync(registryFile(), "utf8"));
  } catch {
    return null;
  }
}

function libraryRows(dir) {
  try {
    return (
      JSON.parse(readFileSync(path.join(dir, "internals", "library.json"), "utf8")).clips ?? []
    );
  } catch {
    return [];
  }
}

/** The library row `id`, once the app has written it (it files an output before it answers, so this rarely waits). */
async function libraryRow(dir, id, ms = 5000) {
  const end = Date.now() + ms;
  for (;;) {
    const row = libraryRows(dir).find((c) => c.id === id) ?? null;
    if (row || Date.now() > end) return row;
    await sleep(200);
  }
}

const isAbs = (p) => /^[A-Za-z]:[\\/]/.test(p) || /^[\\/]{2}/.test(p) || p.startsWith("/");
const rowFile = (dir, row) =>
  isAbs(String(row.path)) ? String(row.path) : path.join(dir, ...String(row.path).split("/"));

/** What a reply must never show the agent: a drive path, the Windows account's name, the app's data folder, or
 *  the names of the folders this run put the project and the media in. Read from the reply's own strings: its
 *  JSON text escapes a line break as `\r\n`, which would read as a drive path after any letter and a colon. */
function leaks(out, { folders = true } = {}) {
  const text = replyStrings(out);
  const found = [];
  if (/[A-Za-z]:[\\/]/.test(text)) found.push("a drive path");
  if (/\\\\[^\\\s]+\\/.test(text)) found.push("a UNC path");
  if (USER && text.toLowerCase().includes(USER.toLowerCase())) found.push("the account's name");
  if (/AppData/i.test(text)) found.push("AppData");
  if (folders)
    for (const name of [SPECIAL, MEDIA_FOLDER, "QA paths", "ü日本"])
      if (text.includes(name)) found.push(`the folder name "${name}"`);
  return found;
}

/** Every string a reply holds, decoded. */
function replyStrings(out) {
  const all = [];
  const walk = (v) => {
    if (typeof v === "string") all.push(v);
    else if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === "object") Object.values(v).forEach(walk);
  };
  walk(out.payload ?? out.text ?? "");
  return all.join("\n");
}

// ---------------------------------------------------------------------------------------------------------------
// Scenarios. Phase "plain" runs in the projects folder before Save As; the rest after it, in the special folder.

/** run_ffmpeg wrote a text file through a filter: the reply names it by a project-relative `output_ref`, read_file
 *  reads what the filter measured, and the file is in this project's folder on disk. */
async function textOutput(t, what, out, pattern) {
  const p = out.payload ?? {};
  const ok = t.check(
    `${what}: run_ffmpeg succeeded`,
    !out.isError && p.ok === true,
    brief(String(out.text).replace(/\s+/g, " "), 700),
  );
  if (!ok) {
    t.failure(out);
    return null;
  }
  const ref = String(p.output_ref ?? "");
  t.check(
    `${what}: the reply names the file by a project-relative output_ref`,
    /^internals\/cache\/ffmpeg\//.test(ref) &&
      !isAbs(ref) &&
      !leaks(out, { folders: false }).length,
    ref,
  );
  const read = await t.call("read_file", { path_or_key: ref });
  const content = String(read.payload?.content ?? "");
  t.check(
    `${what}: read_file gives what the filter measured`,
    pattern.test(content),
    brief(content, 160),
  );
  const onDisk = path.join(t.state.dir, ...ref.split("/"));
  const disk = existsSync(onDisk) ? readFileSync(onDisk, "utf8") : null;
  t.check(
    `${what}: the file is in the open project's own folder (${t.state.where})`,
    disk !== null && pattern.test(disk),
    disk === null ? "not on disk there" : `${disk.length} chars`,
  );
  if (disk !== null)
    writeFileSync(path.join(evidenceDir, `${t.result.name}-${path.basename(onDisk)}`), disk);
  return content;
}

/** run_ffmpeg made a media file: the reply gives a media_ref, library.json holds that row, and its file is there. */
async function mediaOutput(t, what, out, kind) {
  const p = out.payload ?? {};
  const ok = t.check(
    `${what}: run_ffmpeg succeeded`,
    !out.isError && p.ok === true,
    brief(String(out.text).replace(/\s+/g, " "), 700),
  );
  if (!ok) {
    t.failure(out);
    return null;
  }
  t.check(
    `${what}: the reply gives a media_ref and no path`,
    /^media_[0-9a-f]+$/.test(String(p.media_ref)) &&
      p.kind === kind &&
      !leaks(out, { folders: false }).length,
    `${p.media_ref} ${p.kind}`,
  );
  const row = await libraryRow(t.state.dir, p.media_ref);
  const file = row ? rowFile(t.state.dir, row) : null;
  t.check(
    `${what}: internals/library.json files it by reference (${p.media_ref}, ${kind}, made by run_ffmpeg) and its file exists`,
    !!row &&
      row.kind === kind &&
      row.source?.added_by === "run_ffmpeg" &&
      !!file &&
      existsSync(file),
    row ? `path ${row.path}, source ${JSON.stringify(row.source ?? null)}` : "no row",
  );
  return file && existsSync(file) ? file : null;
}

/** A failed run: what the agent reads. */
function failureText(out) {
  const p = out.payload ?? {};
  return `${p.error ?? ""}\n${p.stderr_tail ?? out.text ?? ""}`;
}

const FIELD_BEAT =
  "lowpass=f=125,aresample=1000,asetnsamples=n=10,astats=metadata=1:reset=1,ametadata=mode=print:key=lavfi.astats.Overall.RMS_level:file={out}";
const MIX_DIFFERENCE =
  "[0:a:0]atrim=start=0.2:end=2.8,asetpts=PTS-STARTPTS,volume=2,aresample=48000[a0];[1:a:0]asetpts=PTS-STARTPTS,aresample=48000[a1];[a0][a1]amix=inputs=2:weights='1 -1':normalize=0:duration=shortest,astats=metadata=1:reset=0,aselect='gte(t,1.0)',ametadata=mode=print:key=lavfi.astats.Overall.RMS_level:file={out}[qc]";
const CONTINUITY =
  "[0:a:0]atrim=start=0.2:end=2.8,asetpts=PTS-STARTPTS,volume=2,aresample=48000,aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo[a0];[1:a:0]asetpts=PTS-STARTPTS,aresample=48000,aeval='-val(0)|-val(1)':c=stereo,aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo[a1];[a0][a1]amix=inputs=2:weights='1 1':normalize=0:duration=shortest,astats=metadata=1:reset=0,aselect='gte(t,1.0)',ametadata=mode=print:key=lavfi.astats.Overall.RMS_level:file={out}[qc]";
const NULL_TEST =
  "[0:a:0]atrim=start=0.2:end=2.8,asetpts=PTS-STARTPTS,volume=2,aresample=48000[a0];[1:a:0]asetpts=PTS-STARTPTS,aresample=48000[a1];[a0][a1]amerge=inputs=2,aeval='val(0)-val(2)|val(1)-val(3)':c=stereo,astats=metadata=1:reset=0,aselect='gte(t,1.0)',ametadata=mode=print:key=lavfi.astats.Overall.RMS_level:file={out}[qc]";
/** A person's expression graph from the field (scale and crop by frame number, a grade, a format), on this media. */
const EXPRESSIONS =
  "[0:v:0]fps=25,trim=start_frame=5:end_frame=55,setpts=PTS-STARTPTS,scale=w='if(lt(n,20)+between(n,30,40),340,320)':h='if(lt(n,20)+between(n,30,40),256,240)':eval=frame:flags=lanczos,crop=320:240,setsar=1,eq=contrast=1.035:brightness=-0.003:saturation=0.97,format=yuv420p[v];[0:a:0]atrim=start=0.2:end=2.2,asetpts=PTS-STARTPTS,volume='if(lt(t,1),0.5,1)':eval=frame,aresample=48000[a]";

const scenarios = [
  // ---- before Save As: the projects folder, a drive path and nothing else (the field's case) -------------------
  {
    name: "plain-silences",
    phase: "plain",
    journey: 1,
    what: "In the app's own projects folder, silencedetect writes the silences to {out} (the drive's colon alone broke it)",
    async run(t) {
      const out = await t.ffmpeg(
        [t.refs.video],
        [
          ...["-ss", "0.2", "-t", "2.6", "-i", "{in0}", "-vn", "-af"],
          "silencedetect=n=-40dB:d=0.04,ametadata=mode=print:file={out}",
          ...["-f", "null", "-"],
        ],
        "phrase_silences.txt",
      );
      await textOutput(t, "silences", out, /lavfi\.silence_start=1\.\d/);
    },
  },
  {
    name: "plain-beat-analysis",
    phase: "plain",
    journey: 1,
    what: "The field's failing call exactly: astats levels written to {out}; then its retry with file='{out}' and -v error",
    async run(t) {
      const out = await t.ffmpeg(
        [t.refs.video],
        ["-i", "{in0}", "-t", "20", "-vn", "-af", FIELD_BEAT, "-f", "null", "-"],
        "beat-analysis.txt",
      );
      await textOutput(t, "beat analysis", out, /lavfi\.astats\.Overall\.RMS_level=/);
      const quoted = await t.ffmpeg(
        [t.refs.video],
        [
          ...["-v", "error", "-i", "{in0}", "-t", "2.5", "-af"],
          "lowpass=f=140,asetnsamples=n=1600:p=0,astats=metadata=1:reset=1:measure_perchannel=none:measure_overall=RMS_level,ametadata=mode=print:key=lavfi.astats.Overall.RMS_level:file='{out}'",
          ...["-f", "null", "-"],
        ],
        "beat-analysis-quoted.txt",
      );
      await textOutput(
        t,
        "beat analysis, {out} in quotes",
        quoted,
        /lavfi\.astats\.Overall\.RMS_level=/,
      );
    },
  },

  // ---- journey 1, in the special folder ------------------------------------------------------------------------
  {
    name: "special-silences",
    journey: 1,
    what: "silencedetect to {out}, the output itself named with every special character",
    async run(t) {
      const out = await t.ffmpeg(
        [t.refs.video],
        [
          ...["-i", "{in0}", "-vn", "-af"],
          "silencedetect=n=-40dB:d=0.04,ametadata=mode=print:file={out}",
          ...["-f", "null", "-"],
        ],
        "silences [it's], a;b=c ü日本.txt",
      );
      await textOutput(t, "silences", out, /lavfi\.silence_start=1\.[45]\d*/);
    },
  },
  {
    name: "special-ebur128",
    journey: 1,
    what: "An EBU R128 loudness measurement written to {out}",
    async run(t) {
      const out = await t.ffmpeg(
        [t.refs.video],
        [
          ...["-i", "{in0}", "-vn", "-af"],
          "ebur128=metadata=1,ametadata=mode=print:key=lavfi.r128.I:file={out}",
          ...["-f", "null", "-"],
        ],
        "loudness.txt",
      );
      await textOutput(t, "ebur128", out, /lavfi\.r128\.I=-\d/);
    },
  },
  {
    name: "special-loudnorm",
    journey: 1,
    what: "loudnorm to -16 LUFS, then the result measured into {out} (a filter_complex ending in a label)",
    async run(t) {
      const out = await t.ffmpeg(
        [t.refs.video],
        [
          ...["-i", "{in0}", "-vn", "-filter_complex"],
          "[0:a]loudnorm=I=-16:TP=-1.5:LRA=11,ebur128=metadata=1,ametadata=mode=print:key=lavfi.r128.I:file={out}[m]",
          ...["-map", "[m]", "-f", "null", "-"],
        ],
        "loudnorm-check.txt",
      );
      await textOutput(t, "loudnorm", out, /lavfi\.r128\.I=-\d/);
    },
  },
  {
    name: "special-mix-difference",
    journey: 1,
    what: "The field's two-input checks: a mix difference measured into {out} from a graph ending in [qc], and its variant with the layouts set",
    async run(t) {
      const diff = await t.ffmpeg(
        [t.refs.video, t.refs.exported],
        [
          "-i",
          "{in0}",
          "-i",
          "{in1}",
          "-filter_complex",
          MIX_DIFFERENCE,
          "-map",
          "[qc]",
          "-vn",
          "-f",
          "null",
          "-",
        ],
        "audio_check.txt",
      );
      await textOutput(t, "mix difference", diff, /lavfi\.astats\.Overall\.RMS_level=-?\d/);
      const cont = await t.ffmpeg(
        [t.refs.video, t.refs.exported],
        [
          "-i",
          "{in0}",
          "-i",
          "{in1}",
          "-filter_complex",
          CONTINUITY,
          "-map",
          "[qc]",
          "-vn",
          "-f",
          "null",
          "-",
        ],
        "continuity.txt",
      );
      await textOutput(t, "continuity", cont, /lavfi\.astats\.Overall\.RMS_level=/);
    },
  },
  {
    name: "special-blackdetect",
    journey: 1,
    what: "blackdetect with the video filter writing the black frames to {out}",
    async run(t) {
      const out = await t.ffmpeg(
        [t.refs.exported],
        [
          ...["-i", "{in0}", "-an", "-vf"],
          "blackdetect=d=0.05:pix_th=0.02:pic_th=0.98,metadata=mode=print:file={out}",
          ...["-f", "null", "-"],
        ],
        "black_frames.txt",
      );
      await textOutput(t, "blackdetect", out, /lavfi\.black_start=2/);
    },
  },
  {
    name: "special-subtitles",
    journey: 1,
    what: "Burn in a linked .srt with subtitles={in1}: the video is filed in the library and the text is in its pixels",
    async run(t) {
      const out = await t.ffmpeg(
        [t.refs.video, t.refs.srt],
        [
          ...["-i", "{in0}", "-vf", "subtitles={in1}", "-c:v", "libx264", "-pix_fmt", "yuv420p"],
          ...["-c:a", "aac", "{out}"],
        ],
        "subtitled.mp4",
      );
      const file = await mediaOutput(t, "subtitles", out, "video");
      if (file) t.subtitlePixels("subtitles", file);
    },
  },
  {
    name: "special-ass",
    journey: 1,
    what: "Turn the .srt into .ass with run_ffmpeg (an output_ref), then burn that file in with ass={in1}",
    async run(t) {
      const conv = await t.ffmpeg([t.refs.srt], ["-i", "{in0}", "{out}"], "subs.ass");
      const p = conv.payload ?? {};
      t.check(
        "the .srt became an .ass output_ref",
        p.ok === true && /\.ass$/.test(String(p.output_ref)),
        brief(conv.text, 300),
      );
      if (p.ok !== true) return t.failure(conv);
      const out = await t.ffmpeg(
        [t.refs.video, String(p.output_ref)],
        [
          "-i",
          "{in0}",
          "-vf",
          "ass={in1}",
          "-c:v",
          "libx264",
          "-pix_fmt",
          "yuv420p",
          "-an",
          "{out}",
        ],
        "ass burned.mp4",
      );
      const file = await mediaOutput(t, "ass", out, "video");
      if (file) t.subtitlePixels("ass", file);
    },
  },
  {
    name: "special-amovie",
    journey: 1,
    what: "An input read by a filter: -f lavfi -i amovie={in0} (the input's own folder and name hold the special characters)",
    async run(t) {
      const out = await t.ffmpeg(
        [t.refs.video],
        ["-f", "lavfi", "-i", "amovie={in0}", "-t", "1", "{out}"],
        "tone.wav",
      );
      const file = await mediaOutput(t, "amovie", out, "audio");
      if (file) {
        const d = probe(file).duration;
        t.check(
          "amovie: the sound read from the linked file lasts 1 s",
          Math.abs(d - 1) < 0.1,
          `${d} s`,
        );
      }
    },
  },
  {
    name: "copied-input-amovie",
    journey: 1,
    what: "A file imported as bytes (copied into the project, inside the special folder) read by amovie, its silences written to {out}",
    async run(t) {
      const out = await t.ffmpeg(
        [t.refs.tone],
        [
          ...["-f", "lavfi", "-i"],
          "amovie={in0},silencedetect=n=-40dB:d=0.1,ametadata=mode=print:file={out}",
          ...["-f", "null", "-"],
        ],
        "copied silences.txt",
      );
      await textOutput(t, "copied input", out, /lavfi\.silence_start=(0\.9|1)/);
    },
  },

  // ---- journey 2: a real error ---------------------------------------------------------------------------------
  {
    name: "error-no-such-filter",
    journey: 2,
    what: "A filter that does not exist: the reply names it, with the files as {in0} and {out}, and no banner, path or name",
    async run(t) {
      const out = await t.ffmpeg([t.refs.video], ["-i", "{in0}", "-af", "foo", "{out}"], "x.wav");
      const text = t.failed(out);
      t.check(
        "the reply names the cause: No such filter: 'foo'",
        text.includes("No such filter: 'foo'"),
        brief(text, 600),
      );
      t.check("the input is shown as {in0}", text.includes("{in0}"), "");
      t.check("the output is shown as {out}", text.includes("{out}"), "");
    },
  },
  {
    name: "error-amerge",
    journey: 2,
    what: "The field's null test (amerge of two stereo inputs): the reply carries amerge's own words",
    async run(t) {
      const out = await t.ffmpeg(
        [t.refs.video, t.refs.exported],
        [
          "-i",
          "{in0}",
          "-i",
          "{in1}",
          "-filter_complex",
          NULL_TEST,
          "-map",
          "[qc]",
          "-vn",
          "-f",
          "null",
          "-",
        ],
        "null_test.txt",
      );
      const text = t.failed(out);
      t.check(
        "the reply names the cause: No channel layout for input 1, Consider inserting the (a)format filter",
        text.includes("No channel layout for input 1") &&
          text.includes("Consider inserting the (a)format filter"),
        brief(text, 900),
      );
    },
  },
  {
    name: "error-unparseable-graph",
    journey: 2,
    what: "A graph ffmpeg cannot parse is echoed back with {out} where the path went",
    async run(t) {
      const out = await t.ffmpeg(
        [t.refs.video],
        [
          "-i",
          "{in0}",
          "-filter_complex",
          "[0:a]ametadata=mode=print:file={out}[qc",
          "-f",
          "null",
          "-",
        ],
        "broken.txt",
      );
      const text = t.failed(out);
      t.check(
        "the echoed graph reads as the agent wrote it",
        text.includes("ametadata=mode=print:file={out}[qc"),
        brief(text, 600),
      );
    },
  },

  // ---- journey 4: not broken ----------------------------------------------------------------------------------
  {
    name: "plain-transcode",
    journey: 4,
    what: "A plain transcode to H.264 and AAC",
    async run(t) {
      const out = await t.ffmpeg(
        [t.refs.video],
        ["-i", "{in0}", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "{out}"],
        "h264.mp4",
      );
      const file = await mediaOutput(t, "transcode", out, "video");
      if (file)
        t.same(
          "h264.mp4",
          fingerprint(file),
          (f) => f.width === 320 && Math.abs(f.duration - 3) < 0.1,
        );
    },
  },
  {
    name: "time-colons",
    journey: 4,
    what: "Times with colons: -ss 00:00:00.500 and -t 00:00:01.000 as arguments, and atrim's start and end written as 00\\:00\\:00.200 in quotes in a filter",
    async run(t) {
      const out = await t.ffmpeg(
        [t.refs.video],
        [
          ...["-ss", "00:00:00.500", "-i", "{in0}", "-t", "00:00:01.000", "-af"],
          "atrim=start='00\\:00\\:00.200':end='00\\:00\\:00.800',asetpts=PTS-STARTPTS",
          ...["-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "{out}"],
        ],
        "times.mp4",
      );
      const file = await mediaOutput(t, "times", out, "video");
      // The picture keeps 1 s from 0.5 s on (the sound, 0.6 s of it, is cut by atrim).
      if (file) t.same("times.mp4", fingerprint(file), (x) => Math.abs(x.duration - 1) < 0.1);
    },
  },
  {
    name: "ratio-16-9",
    journey: 4,
    what: "A ratio: scale=640:360 (the agent's own colons still separate options) and -aspect 16:9",
    async run(t) {
      const out = await t.ffmpeg(
        [t.refs.video],
        [
          ...["-i", "{in0}", "-vf", "scale=640:360,setsar=1", "-aspect", "16:9"],
          ...["-c:v", "libx264", "-pix_fmt", "yuv420p", "-an", "{out}"],
        ],
        "wide.mp4",
      );
      const file = await mediaOutput(t, "ratio", out, "video");
      if (file)
        t.same(
          "wide.mp4",
          fingerprint(file),
          (f) => f.width === 640 && f.height === 360 && f.dar === "16:9",
        );
    },
  },
  {
    name: "expression-filter",
    journey: 4,
    what: "A person's expression graph: scale by frame number with if() and between(), eq, crop, and volume by time",
    async run(t) {
      const out = await t.ffmpeg(
        [t.refs.video],
        [
          ...["-i", "{in0}", "-filter_complex", EXPRESSIONS, "-map", "[v]", "-map", "[a]"],
          ...["-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "{out}"],
        ],
        "graded.mp4",
      );
      const file = await mediaOutput(t, "expressions", out, "video");
      if (file) t.same("graded.mp4", fingerprint(file), (f) => f.width === 320 && f.height === 240);
    },
  },

  // ---- journey 5: the other ffmpeg tools, now started with -hide_banner ---------------------------------------
  {
    name: "crop-image",
    journey: 5,
    what: "A frame from run_ffmpeg, then crop_image: exactly the source's pixels inside the box",
    async run(t) {
      const frame = await t.ffmpeg(
        [t.refs.video],
        ["-ss", "0.5", "-i", "{in0}", "-frames:v", "1", "{out}"],
        "frame.png",
      );
      const framePath = await mediaOutput(t, "frame", frame, "image");
      if (!framePath) return;
      const bbox = { x: 40, y: 30, w: 120, h: 90 };
      const crop = await t.call("crop_image", { media_ref: frame.payload.media_ref, bbox });
      t.time("mcp ffmpeg-paths: crop_image answered over MCP", crop.ms);
      const p = crop.payload ?? {};
      t.check(
        "crop_image succeeded with a media_ref",
        !crop.isError && p.ok === true && /^media_/.test(String(p.media_ref)),
        brief(crop.text, 400),
      );
      if (p.ok !== true) return;
      const row = await libraryRow(t.state.dir, p.media_ref);
      const file = row ? rowFile(t.state.dir, row) : null;
      t.check(
        "internals/library.json files the crop and its file exists",
        !!file && existsSync(file),
        row ? row.path : "no row",
      );
      if (!file || !existsSync(file)) return;
      const f = fingerprint(file);
      const expected = path.join(evidenceDir, "crop-expected.png");
      ff(["-i", framePath, "-vf", `crop=${bbox.w}:${bbox.h}:${bbox.x}:${bbox.y}`, expected]);
      const got = decodedMd5(file, "v", "rgb24");
      t.check(
        "the crop is 120x90 and holds the source's pixels inside the box",
        f.width === 120 &&
          f.height === 90 &&
          got !== null &&
          got === decodedMd5(expected, "v", "rgb24"),
        `${f.width}x${f.height} ${got}`,
      );
      t.same("crop.png", f, () => true);
    },
  },
  {
    name: "clip-video-withdrawn",
    journey: 5,
    what: "clip_video over MCP: withdrawn from the catalog, so the door refuses it before anything runs",
    async run(t) {
      const out = await t.call("clip_video", {
        media_ref: t.refs.video,
        start_s: 0.5,
        end_s: 1.5,
        output_name: "cut.mp4",
      });
      t.check(
        "refused by name, nothing run",
        out.isError && /unknown tool: clip_video/.test(out.text),
        brief(out.text, 300),
      );
      t.note(
        "clip_video's code runs only in the node smoke tests (src/tools/smoke.e2e.ts, media.libraryDoors.smoke.e2e.ts)",
      );
    },
  },

  // ---- journey 3: inputs on another drive (only with --other-drive) -------------------------------------------
  {
    name: "other-drive",
    journey: 3,
    needs: "otherDrive",
    what: "Inputs linked from another drive letter: amovie={in0} and subtitles={in1} read them, the output goes to the project on C:",
    async run(t) {
      const rows = libraryRows(t.state.dir);
      for (const ref of [t.refs.driveVideo, t.refs.driveSrt]) {
        const row = rows.find((c) => c.id === ref);
        t.check(
          `${ref} is linked from ${t.state.drive}`,
          !!row && String(row.path).toUpperCase().startsWith(t.state.drive.toUpperCase()),
          row ? row.path : "no row",
        );
      }
      const tone = await t.ffmpeg(
        [t.refs.driveVideo],
        ["-f", "lavfi", "-i", "amovie={in0}", "-t", "1", "{out}"],
        "from other drive.wav",
      );
      await mediaOutput(t, "amovie from the other drive", tone, "audio");
      const subs = await t.ffmpeg(
        [t.refs.driveVideo, t.refs.driveSrt],
        [
          "-i",
          "{in0}",
          "-vf",
          "subtitles={in1}",
          "-c:v",
          "libx264",
          "-pix_fmt",
          "yuv420p",
          "-an",
          "{out}",
        ],
        "subtitled from other drive.mp4",
      );
      const file = await mediaOutput(t, "subtitles from the other drive", subs, "video");
      if (file) t.subtitlePixels("subtitles from the other drive", file);
    },
  },
];

// ---------------------------------------------------------------------------------------------------------------

const baseline = (() => {
  if (!baselineFile) return null;
  try {
    return JSON.parse(readFileSync(baselineFile, "utf8"));
  } catch (e) {
    throw new Error(`cannot read the baseline ${baselineFile}: ${e.message}`);
  }
})();

function context(s, app, client, state) {
  const result = {
    name: s.name,
    journey: s.journey,
    phase: s.phase ?? "special",
    what: s.what,
    checks: [],
    calls: [],
    times: [],
    notes: [],
    outputs: {},
  };
  const t = {
    result,
    app,
    state,
    refs: state.refs,
    check(what, ok, detail = "") {
      result.checks.push({ label: what, ok: !!ok, detail: String(detail ?? "") });
      console.log(
        `  ${ok ? "ok  " : "FAIL"} ${what}${detail !== "" ? ` — ${brief(String(detail), 300)}` : ""}`,
      );
      return !!ok;
    },
    note(text) {
      result.notes.push(text);
      console.log(`  note ${text}`);
    },
    time(name, ms) {
      result.times.push({ name, ms: Math.round(ms) });
      record(name, ms);
    },
    /** One tool call over MCP. Before it, the open project must be this run's. */
    async call(tool, args) {
      if (tool !== "manage_project") {
        const cur = await client.call("manage_project", { action: "current" });
        const open = cur.payload?.active_id;
        if (open !== state.openId || !OURS.test(String(open)))
          throw new Error(
            `the open project is not this run's (${open ? "another" : "none"}): nothing sent`,
          );
      }
      const t0 = performance.now();
      const out = await client.call(tool, args);
      const ms = performance.now() - t0;
      result.calls.push({
        tool,
        args,
        isError: out.isError,
        ms: Math.round(ms),
        reply: out.payload ?? out.text,
      });
      if (out.timedOut || out.status !== 200)
        throw new Error(`${tool}: ${out.error ?? `HTTP ${out.status}`}`);
      return { ...out, ms };
    },
    async ffmpeg(inputs, args, output) {
      const out = await t.call("run_ffmpeg", { inputs, args, output_name: output });
      t.time("mcp ffmpeg-paths: run_ffmpeg on a 3 s clip answered over MCP", out.ms);
      return out;
    },
    /** A failed run_ffmpeg: what the agent reads must say why, and show no path, name or banner. */
    failed(out) {
      const p = out.payload ?? {};
      t.check(
        "run_ffmpeg failed, as it should",
        out.isError || p.ok === false,
        brief(out.text, 200),
      );
      const text = failureText(out);
      writeFileSync(path.join(evidenceDir, `${result.name}-reply.txt`), String(out.text));
      t.check(
        "no ffmpeg banner in the reply",
        !/ffmpeg version|configuration:|libavutil/.test(text),
        "",
      );
      const found = leaks(out);
      t.check("no path, account name or folder name in the reply", !found.length, found.join(", "));
      return text;
    },
    /** A failed call where success was expected: keep what the agent read, for the report. */
    failure(out) {
      const p = out.payload ?? {};
      const code = String(p.error ?? "").match(/code=(-?\d+)/)?.[1] ?? null;
      result.failedWith = { code, error: p.error ?? null, stderr_tail: p.stderr_tail ?? null };
      writeFileSync(path.join(evidenceDir, `${result.name}-reply.txt`), String(out.text));
    },
    /** Burned-in subtitles: the bottom third of the frame at 0.5 s is much brighter than the source's. */
    subtitlePixels(what, file) {
      const shown = bottomYmax(file, 0.5);
      const source = bottomYmax(state.media.video, 0.5);
      frameTo(file, 0.5, path.join(evidenceDir, `${result.name}-frame.png`));
      t.check(
        `${what}: the text is drawn (the bottom third's brightest luma at 0.5 s, source → output)`,
        shown !== null && source !== null && shown >= 180 && source <= 80,
        `${source} → ${shown}`,
      );
    },
    /** An output the build before the change made too: the same decoded pixels and sound, shape and length. */
    same(key, f, shapeOk) {
      result.outputs[key] = f;
      t.check(`${key}: the output has the shape asked for`, shapeOk(f), JSON.stringify(f));
      if (!baseline) return;
      const before = baseline.scenarios?.find((x) => x.name === result.name)?.outputs?.[key];
      const fields = [
        "video",
        "audio",
        "width",
        "height",
        "dar",
        "channels",
        "sampleRate",
        "duration",
      ];
      const diff = before ? fields.filter((k) => before[k] !== f[k]) : ["(not in the baseline)"];
      t.check(
        `${key}: the same output as the baseline build`,
        !diff.length,
        diff.length ? `differs in ${diff.join(", ")}` : "",
      );
    },
  };
  return t;
}

/** Whether this run's app holds the MCP port, as Windows says. Every request waits for it. */
let portVerifiedFor = null;
function verifyPort(app) {
  const holder = portHolder();
  portVerifiedFor = holder !== null && holder === app.pid ? app.pid : null;
  return { ours: portVerifiedFor !== null, holder };
}

async function runScenario(s, app, client, state) {
  const t = context(s, app, client, state);
  console.log(`\n▶ ${s.name} (journey ${s.journey}): ${s.what}`);
  const began = performance.now();
  try {
    const port = verifyPort(app);
    if (!port.ours)
      throw new NotOurPort(
        `port ${MCP_PORT} is held by ${port.holder ?? "nobody"}, not this run's app (pid ${app.pid})`,
      );
    await s.run(t);
  } catch (e) {
    t.result.error = String(e?.stack ?? e);
    if (e instanceof NotOurPort) t.result.notRun = e.message;
    console.log(`  threw: ${String(e?.message ?? e).split("\n")[0]}`);
    await app.d?.screenshot(path.join(runDir, `${s.name}-error.png`)).catch(() => {});
  }
  t.result.ms = Math.round(performance.now() - began);
  t.result.status = t.result.notRun
    ? "not run"
    : t.result.error || t.result.checks.some((c) => !c.ok)
      ? "fail"
      : "pass";
  report.scenarios.push(t.result);
  console.log(`  ${t.result.status.toUpperCase()} (${(t.result.ms / 1000).toFixed(1)} s)`);
}

/** Import one file over MCP, linked where it lies (a path) or copied in (bytes). Resolves with its media_ref. */
async function importOne(client, state, source, name) {
  const cur = await client.call("manage_project", { action: "current" });
  if (cur.payload?.active_id !== state.openId)
    throw new Error("the open project is not this run's: nothing imported");
  const out = await client.call("import_media", { source, ...(name ? { name } : {}) });
  const ref = out.payload?.media_ref;
  if (out.isError || !/^media_/.test(String(ref)))
    throw new Error(`import_media ${name ?? ""} answered: ${brief(out.text, 300)}`);
  return ref;
}

/** File > Save Project As..., answered in Windows' own dialog with `dest`: the project goes on in that folder. */
async function saveProjectAs(app, state, dest) {
  const result = {
    name: "save-as-special-folder",
    journey: 1,
    phase: "save-as",
    what: `File > Save Project As... into a folder named "${SPECIAL}"`,
    checks: [],
    calls: [],
    times: [],
    notes: [],
  };
  const check = (what, ok, detail = "") => {
    result.checks.push({ label: what, ok: !!ok, detail: String(detail ?? "") });
    console.log(
      `  ${ok ? "ok  " : "FAIL"} ${what}${detail !== "" ? ` — ${brief(String(detail), 300)}` : ""}`,
    );
    return !!ok;
  };
  console.log(`\n▶ ${result.name}: ${result.what}`);
  const began = performance.now();
  try {
    await openMenu(app.d, "File", "Save Project As…");
    const answer = nativeDialog(app.pid, [
      "-Kind",
      "save",
      "-Title",
      "Save project as",
      "-Path",
      dest,
      "-TimeoutMs",
      "60000",
    ]);
    const savedAt = performance.now();
    check(
      "Windows' Save dialog took the folder's name as typed",
      answer.ok === true,
      brief(answer, 400),
    );
    if (!answer.ok) throw new Error(`the Save dialog: ${answer.reason ?? JSON.stringify(answer)}`);
    // Done when the project list points at the new folder and the editor is back on the project, or the app says
    // the copy failed. The toast is read on the way, as the person would see it.
    const norm = (p) =>
      String(p ?? "")
        .replace(/\\/g, "/")
        .replace(/\/+$/, "")
        .toLowerCase();
    const listed = () => registry()?.projects?.find((p) => p.id === state.mainId)?.path ?? null;
    let toast = null;
    const end = Date.now() + 120_000;
    for (;;) {
      const seen = await app.d
        .eval(
          `(() => { const m = document.body.innerText.match(/(Saved to [^\\n]+|Save As failed[^\\n]*)/); return { toast: m ? m[0] : null, open: location.pathname.startsWith('/p/') }; })()`,
        )
        .catch(() => ({ toast: null, open: false }));
      toast = seen.toast ?? toast;
      if (/^Save As failed/.test(toast ?? "") || (norm(listed()) === norm(dest) && seen.open))
        break;
      if (Date.now() > end) break;
      await sleep(200);
    }
    const ms = performance.now() - savedAt;
    result.times.push({
      name: "mcp ffmpeg-paths: Save Project As to the project open again",
      ms: Math.round(ms),
    });
    record("mcp ffmpeg-paths: Save Project As to the project open again", ms);
    check(
      "the app does not say the copy failed",
      !/^Save As failed/.test(toast ?? ""),
      toast ?? "(no toast seen)",
    );
    check(
      "the project list points the project at the new folder",
      norm(listed()) === norm(dest),
      listed() ?? "no entry",
    );
    const dirNow = await app.d.eval(
      `import('/src/tools/dataRoot.ts').then((m) => m.projectDirFor(${JSON.stringify(state.mainId)}), (e) => 'threw ' + e)`,
    );
    check("the app resolves the project to the new folder", norm(dirNow) === norm(dest), dirNow);
    check(
      "the new folder holds the project and its library",
      existsSync(path.join(dest, "internals", "project.json")) &&
        libraryRows(dest).length === libraryRows(state.plainDir).length,
      `${libraryRows(dest).length} library rows`,
    );
    await app.d.waitFor("location.pathname.startsWith('/p/')", 30_000);
    state.dir = dest;
    state.where = "the special folder";
  } catch (e) {
    result.error = String(e?.stack ?? e);
    console.log(`  threw: ${String(e?.message ?? e).split("\n")[0]}`);
    await app.d?.screenshot(path.join(runDir, `${result.name}-error.png`)).catch(() => {});
  }
  result.ms = Math.round(performance.now() - began);
  result.status = result.error || result.checks.some((c) => !c.ok) ? "fail" : "pass";
  report.scenarios.push(result);
  console.log(`  ${result.status.toUpperCase()} (${(result.ms / 1000).toFixed(1)} s)`);
  return result.status === "pass";
}

/** A drive letter nothing uses, mapped onto `dir` with subst (no administrator needed). */
function mapDrive(dir) {
  for (const letter of "QRSTUVWXYZ") {
    if (existsSync(`${letter}:\\`)) continue;
    const r = spawnSync("subst", [`${letter}:`, dir], { encoding: "utf8", windowsHide: true });
    if (r.status === 0 && existsSync(`${letter}:\\`)) return `${letter}:`;
  }
  return null;
}

async function main() {
  const modelVars = Object.keys(process.env).filter((k) => /AZURE|GOOGLE|OPENAI|VERTEX/i.test(k));
  if (modelVars.length)
    throw new Error(`refusing to run with model variables set: ${modelVars.join(", ")}`);
  if (process.platform !== "win32")
    throw new Error("this lane drives the Windows app (drive paths are the point)");

  report.othersAtStart = artdaddyProcesses();
  const holderAtStart = portHolder();
  report.portHolderAtStart = holderAtStart;
  if (holderAtStart !== null)
    throw new Error(
      `port ${MCP_PORT} is held by pid ${holderAtStart} (${processCommandLine(holderAtStart).slice(0, 160)}): this lane runs nothing while another program holds it`,
    );

  const linkBefore = signInLinkTarget();
  const linkKeyBefore = linkKeyExists();
  const activeBefore = registry()?.activeProjectId;
  const shell = buildShell(path.join(runDir, "cargo.log"));
  const status = git("status", "--short").split(/\r?\n/).filter(Boolean);
  report.build = {
    worktree: root,
    head: git("rev-parse", "HEAD"),
    clean: status.length === 0,
    status,
    appSourceChanged: status.some((line) => !/(e2e\/|reports\/)/.test(line.replaceAll("\\", "/"))),
    identifier: IDENTIFIER,
    windowTitle: WINDOW_TITLE,
    exe: shell.exe,
    exeBuiltAt: shell.builtAt,
    shellBuildMs: shell.ms,
    ffmpeg: path.basename(FFMPEG),
  };

  const media = makeMedia(runDir);
  const state = {
    created: [],
    mainId: null,
    openId: null,
    refs: {},
    media,
    dir: null,
    plainDir: null,
    where: "the projects folder",
    drive: null,
  };
  const standIn = await startStandIn();
  const page = await startPage(standIn.url);
  const app = new App(runDir);
  let client = null;
  try {
    if (portHolder() !== null)
      throw new Error(`port ${MCP_PORT} was taken while the shell was built: nothing run`);
    const boot = await app.launch("first launch");
    let doorMs = null;
    const t0 = performance.now();
    while (performance.now() - t0 < 60_000) {
      if ((await doorAnswers()) !== null) {
        doorMs = boot.ms + (performance.now() - t0);
        break;
      }
      await sleep(100);
    }
    report.build.version = await app.d.eval(
      "window.__TAURI_INTERNALS__.invoke('plugin:app|version')",
    );
    report.build.identifierReported = await app.d.eval(
      "window.__TAURI_INTERNALS__.invoke('plugin:app|identifier')",
    );
    report.build.commandLine = processCommandLine(app.pid);
    report.build.pid = app.pid;
    if (report.build.identifierReported !== IDENTIFIER)
      throw new Error(
        `the app reports ${report.build.identifierReported}, not ${IDENTIFIER}: stale or foreign build`,
      );
    const port = verifyPort(app);
    if (!port.ours)
      throw new NotOurPort(
        `port ${MCP_PORT} is held by ${port.holder ?? "nobody"}, not this run's app (pid ${app.pid})`,
      );
    console.log(
      `build ${report.build.head.slice(0, 10)}${report.build.clean ? "" : report.build.appSourceChanged ? " (app source changed!)" : " (only test files are new)"} · v${report.build.version} · ${shell.exe}`,
    );
    console.log(
      `app up in ${boot.ms} ms (pid ${app.pid}), MCP door ${doorMs === null ? "never answered" : `at ${Math.round(doorMs)} ms`}; run folder ${runDir}`,
    );
    if (doorMs !== null) record("mcp ffmpeg-paths: launch to the MCP door", doorMs);

    client = mcpClient({
      name: "artdaddy-qa-ffpaths",
      version: "1.0.0",
      guard: () => portVerifiedFor !== null && portVerifiedFor === app.pid,
    });
    const init = await client.initialize();
    if (init.status !== 200) throw new Error(`initialize answered HTTP ${init.status}`);
    const names = new Set((await client.listTools()).tools.map((tool) => tool.name));
    for (const name of ["manage_project", "run_ffmpeg", "import_media", "read_file", "crop_image"])
      if (!names.has(name))
        throw new Error(`tools/list does not offer ${name} (${names.size} tools)`);
    report.toolsListed = names.size;
    report.clipVideoListed = names.has("clip_video");

    // What an interrupted earlier run of this lane left: its own projects, through the app, and the folders Save As
    // left behind in the projects folder (no longer registered, named for this lane).
    const leftovers =
      (await app.d
        .eval(
          `import('/src/store/projects.ts').then(async ({ useProjects }) => {
            await useProjects.getState().refresh();
            return useProjects.getState().projects.map((p) => p.id).filter((id) => ${OURS}.test(id));
          }, () => [])`,
        )
        .catch(() => [])) ?? [];
    if (leftovers.length) {
      report.leftoversRemoved = await removeProjects(app.d, leftovers);
      console.log(`removed ${leftovers.length} project(s) an earlier run left`);
    }
    const registered = new Set((registry()?.projects ?? []).map((p) => p.id));
    for (const name of readdirSync(projectsRoot()))
      if (OURS.test(name) && !registered.has(name)) {
        rmSync(path.join(projectsRoot(), name), { recursive: true, force: true });
        (report.orphansRemoved ??= []).push(name);
      }

    // One project, made over MCP, with the clip linked from the special media folder.
    const created = await client.call("manage_project", {
      action: "create",
      name: "sweep_qa-ffpaths main",
    });
    const id = created.payload?.created;
    if (id) state.created.push(id);
    if (!id || !OURS.test(id) || created.isError || created.payload?.ready !== true)
      throw new Error(`manage_project create answered: ${brief(created.text, 300)}`);
    const cur = await client.call("manage_project", { action: "current" });
    if (cur.payload?.active_id !== id)
      throw new Error("the project just created is not the one open: nothing else sent");
    state.mainId = state.openId = id;
    state.dir = state.plainDir = projectDir(id);
    state.refs.video = await importOne(client, state, { path: media.video });
    console.log(
      `project ${id} open in the projects folder; the clip linked as ${state.refs.video}`,
    );

    const wanted = filter
      .split(",")
      .map((f) => f.trim())
      .filter(Boolean);
    const picked = (s) => !wanted.length || wanted.some((f) => s.name.includes(f));
    for (const s of scenarios.filter((x) => x.phase === "plain"))
      if (picked(s)) await runScenario(s, app, client, state);

    const dest = path.join(runDir, SPECIAL);
    report.specialFolder = dest;
    if (!(await saveProjectAs(app, state, dest)))
      throw new Error(
        "Save As did not move the project: the special-folder scenarios were not run",
      );
    state.refs.exported = await importOne(client, state, { path: media.exported });
    state.refs.srt = await importOne(client, state, { path: media.srt });
    state.refs.tone = await importOne(
      client,
      state,
      { bytes: readFileSync(media.tone).toString("base64"), mimeType: "audio/wav" },
      "tone copied in.wav",
    );
    const toneRow = libraryRows(state.dir).find((c) => c.id === state.refs.tone);
    report.copiedInputPath = toneRow?.path ?? null;
    if (otherDrive) {
      const driveDir = path.join(runDir, "other drive");
      mkdirSync(driveDir, { recursive: true });
      state.drive = mapDrive(driveDir);
      report.otherDrive = state.drive;
      if (state.drive) {
        // Bytes of their own: the library would answer a byte-identical import with the copy it already links.
        ff([
          "-i",
          media.video,
          "-c",
          "copy",
          "-metadata",
          "title=on another drive",
          path.join(driveDir, "on another drive [it's] ü.mp4"),
        ]);
        writeFileSync(
          path.join(driveDir, "subs on another drive.srt"),
          "1\r\n00:00:00,000 --> 00:00:02,000\r\nQA SUBTITLE FROM ANOTHER DRIVE\r\n",
        );
        state.refs.driveVideo = await importOne(client, state, {
          path: `${state.drive}\\on another drive [it's] ü.mp4`,
        });
        state.refs.driveSrt = await importOne(client, state, {
          path: `${state.drive}\\subs on another drive.srt`,
        });
      }
    }
    for (const s of scenarios.filter((x) => x.phase !== "plain")) {
      if (!picked(s)) continue;
      if (s.needs === "otherDrive" && !state.drive) {
        report.scenarios.push({
          name: s.name,
          journey: s.journey,
          what: s.what,
          status: "not run",
          notRun: otherDrive ? "no free drive letter could be mapped" : "run with --other-drive",
          checks: [],
        });
        continue;
      }
      await runScenario(s, app, client, state);
    }
    for (const f of ["library.json", "timeline.json", "project.json"])
      if (existsSync(path.join(state.dir, "internals", f)))
        copyFileSync(path.join(state.dir, "internals", f), path.join(evidenceDir, `saved-${f}`));
  } finally {
    // Put it back: close the project the way a person does, remove it through the app, then the folder Save As left.
    try {
      if (state.created.length) {
        if (app.running() && !(await app.pageAlive())) {
          app.kill();
          for (let i = 0; i < 50 && app.running(); i += 1) await sleep(200);
        }
        if (!app.running()) await app.launch("clean-up");
        await app.d.key("Escape");
        if (await app.d.eval("location.pathname.startsWith('/p/')")) {
          await openMenu(app.d, "File", "Close Project");
          await app.d.waitFor("!location.pathname.startsWith('/p/')", 20_000).catch(() => {});
        }
        report.projectsRemoved = await removeProjects(app.d, state.created);
      }
    } catch (e) {
      report.cleanupError = String(e?.message ?? e);
    }
    await app.stop();
    for (const id of state.created)
      if (
        OURS.test(id) &&
        existsSync(projectDir(id)) &&
        !(registry()?.projects ?? []).some((p) => p.id === id)
      )
        rmSync(projectDir(id), { recursive: true, force: true });
    if (state.drive) {
      spawnSync("subst", [state.drive, "/D"], { encoding: "utf8", windowsHide: true });
      report.otherDriveRemoved = !existsSync(`${state.drive}\\`);
    }
    report.launches = app.launches;
    await page.close();
    standIn.close();
    report.standIn = standIn.lines().map((l) => l.replace(/^\S+ /, ""));
    report.paidRoutesCalled = report.standIn.filter((l) => /\s\/ai\//.test(l));
    if (!linkKeyBefore && linkKeyExists()) removeLinkKey();
    report.signInLink = { before: linkBefore, after: signInLinkTarget() };
    report.projectListActiveUnchanged = registry()?.activeProjectId === activeBefore;
    report.projectsLeft = state.created.filter(
      (id) => existsSync(projectDir(id)) || (registry()?.projects ?? []).some((p) => p.id === id),
    );
    report.portHolderAtEnd = portHolder();
  }
}

let failed = false;
try {
  await main();
} catch (e) {
  report.error = String(e?.stack ?? e);
  console.error(`\nrun failed: ${String(e?.message ?? e)}`);
  failed = true;
}
report.ended = new Date().toISOString();
writeFileSync(path.join(runDir, "report.json"), JSON.stringify(report, null, 2));
const counts = {};
for (const s of report.scenarios) counts[s.status] = (counts[s.status] ?? 0) + 1;
console.log(
  `\n${
    Object.entries(counts)
      .map(([k, v]) => `${v} ${k}`)
      .join(", ") || "no scenarios ran"
  }`,
);
console.log(`report: ${path.join(runDir, "report.json")}`);
if (report.paidRoutesCalled?.length) {
  console.error(`a paid route was asked for: ${report.paidRoutesCalled.join("; ")}`);
  failed = true;
}
if (report.signInLink && report.signInLink.before !== report.signInLink.after) {
  console.error(
    `the artdaddy:// sign-in link changed: ${report.signInLink.before} -> ${report.signInLink.after}`,
  );
  failed = true;
}
if (report.projectsLeft?.length) {
  console.error(`projects left behind: ${report.projectsLeft.join(", ")}`);
  failed = true;
}
if (report.scenarios.some((s) => s.status === "fail")) failed = true;
process.exit(failed ? 1 : 0);
