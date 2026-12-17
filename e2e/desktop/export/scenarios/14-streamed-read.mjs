// The streamed export end to end in the real app (art-daddy/backlog#474): a project too big for one command (a 4K canvas, or more
// than 32 sources) is drawn in parts by producers that write a lossless intermediate, and one final command reads it back and
// encodes the delivered file. Judged on what a person gets and what the PC is left with, never on a command's text:
//   - b474-4k-cuts: a 4K project of hard cuts exports; the progress bar, the time left and the export journal are read as it
//     runs; the file is whole (every frame decodes, the right length) and its SHA-256 is kept for the scenarios below.
//   - b474-vertical-mix: a vertical project of many short cuts, music, a title, captions, a crossfade and an effect exports.
//   - b474-cancel-kill: on the same 4K project, Cancel part-way and export again; then the final command (the intermediate's
//     reader) killed part-way, then a producer killed part-way, each followed by Try again. After each stop no export process
//     of the app is left, no partial file is left beside the destination, nothing hangs, and every export that finishes is
//     byte for byte the file of b474-4k-cuts.
//   - b474-l10-timed (heavy): ten minutes of vertical video in 180 cuts with music, timed from Save to Done on a quiet PC.
// Each scenario writes what it saw to <run>/<scenario>/b474.json (hashes, the live command lines, the progress it showed, the
// memory the export's processes held), so two builds can be compared run against run.
//
//   node --experimental-websocket e2e/desktop/export/run.mjs b474-4k,b474-vertical,b474-cancel
//   node --experimental-websocket e2e/desktop/export/run.mjs b474-l10
//
// Media: ARTDADDY_QA_STREAMED_MEDIA names a folder with a 4K clip of 30 s or more (`*4k*.mp4`), a vertical 1080x1920 clip of
// 180 s or more (`vert*.mp4`) and ten minutes of music (`music*.m4a`); without it the lane makes stand-ins (a moving test
// pattern and a tone). The projects build over the app's own MCP door (local tools only) and export through the Export dialog.
import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import { journalDir } from "../app.mjs";
import { mcpClient } from "../mcp.mjs";
import { canvas, cardState, dialogState, openExportDialog, pressInDialog, savedTimeline, startExport, waitForEnd } from "../journey.mjs";
import { busyClip, decodesCleanly, endCardSeconds, ffmpeg, ffprobe, partialsIn, probe, sha256 } from "../media.mjs";
import { near, outDir } from "./01-dialog.mjs";

const MEDIA_DIR = process.env.ARTDADDY_QA_STREAMED_MEDIA || "";
/** What b474-4k-cuts delivered: every later export of the same project must be byte for byte this file. */
const shared = { sha4k: null, ref4k: null, frames4k: null, encoder4k: null, shaBy: {} };

function mediaFile(pattern) {
  if (!MEDIA_DIR || !existsSync(MEDIA_DIR)) return null;
  const name = readdirSync(MEDIA_DIR).find((n) => pattern.test(n));
  return name ? path.join(MEDIA_DIR, name) : null;
}

function tone(dir, seconds) {
  const file = path.join(dir, `tone_${seconds}s.m4a`);
  if (existsSync(file)) return file;
  const r = spawnSync(ffmpeg(), ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", `sine=frequency=330:sample_rate=48000:duration=${seconds}`, "-c:a", "aac", "-b:a", "128k", file], { windowsHide: true });
  if (r.status !== 0) throw new Error(`the tone did not encode: ${String(r.stderr).slice(-300)}`);
  return file;
}

export function fixtures(t) {
  const dir = path.join(path.dirname(t.dir), "..", "fixtures");
  return {
    fourK: () => mediaFile(/4k.*\.mp4$/i) ?? busyClip(dir, { seconds: 30, width: 3840, height: 2160 }),
    vertical: () => mediaFile(/^vert.*\.mp4$/i) ?? busyClip(dir, { seconds: 180, width: 1080, height: 1920 }),
    music: () => mediaFile(/^music.*\.m4a$/i) ?? tone(dir, 600),
  };
}

/** The app's ffmpeg processes now (children of the app), each with its role in a streamed export. */
export function appEncoders(appPid) {
  const r = spawnSync(
    "powershell",
    ["-NoProfile", "-Command", "Get-CimInstance Win32_Process -Filter \"Name='artdaddy-ffmpeg.exe'\" | ForEach-Object { [pscustomobject]@{ pid = $_.ProcessId; parent = $_.ParentProcessId; ws = [int64]$_.WorkingSetSize; cmd = $_.CommandLine } } | ConvertTo-Json -Compress"],
    { encoding: "utf8", windowsHide: true, maxBuffer: 64 * 1024 * 1024 },
  );
  let list = [];
  try {
    const parsed = JSON.parse(r.stdout || "[]");
    list = Array.isArray(parsed) ? parsed : [parsed];
  } catch {
    list = [];
  }
  return list
    .filter((p) => {
      if (!p) return false;
      if (Number(p.parent) === Number(appPid)) return true;
      strangers.set(Number(p.pid), { parent: Number(p.parent), role: roleOf(String(p.cmd ?? "")) });
      return false;
    })
    .map((p) => ({ ...p, role: roleOf(String(p.cmd ?? "")) }));
}

/** ffmpeg processes seen that are not the app's children (another worker's, or a tree this lane misreads): kept for the report. */
const strangers = new Map();

/** What an ffmpeg of the app does in a streamed export, from its command line. A producer writes the intermediate: lossless ffv1, or raw
 *  frames (rawvideo in NUT) for a picture above 4096 x 4096 (art-daddy/backlog#599). */
export function roleOf(cmd) {
  if (/segments\.ffconcat/.test(cmd)) return "final";
  if (/-c:v\s+"?(ffv1|rawvideo)\b/.test(cmd)) return "producer";
  if (/-f\s+"?nut/.test(cmd)) return "sound";
  return "other";
}

/** The decoder threads the final gives its read of the intermediate (the value before `-f concat ... segments.ffconcat`; the app's
 *  supervisor names the list by its full path and turns `-safe 1` into `-safe 0`). */
export function readThreads(cmd) {
  const m = /-threads:v\s+"?(\d+)"?\s+-f\s+"?concat"?\s+-safe\s+"?\d"?\s+-i\s+"?[^"\s]*segments\.ffconcat/.exec(String(cmd));
  return m ? Number(m[1]) : null;
}

/** The video encoder the final writes the delivered file with, with its preset when it names one (the processor's faster setting is
 *  libx264 at `veryfast`: another encoder as far as the bytes go). */
export function encoderOf(cmd) {
  const tail = String(cmd).split(/segments\.ffconcat/)[1] ?? "";
  const codec = /-c:v\s+"?([\w]+)/.exec(tail)?.[1] ?? null;
  const preset = /-preset\s+"?([\w]+)/.exec(tail)?.[1];
  return codec && preset ? `${codec}/${preset}` : codec;
}

/** Every second, the memory the app's ffmpeg processes hold (working set and private bytes, summed and per role), read from the
 *  kernel's counters by one long-lived PowerShell. `stop()` returns the peaks. */
function memorySampler(appPid, everyMs = 1000) {
  const script = `while ($true) { $t = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds(); Get-CimInstance Win32_Process -Filter "Name='artdaddy-ffmpeg.exe' AND ParentProcessId=${Number(appPid)}" | ForEach-Object { '{0}|{1}|{2}|{3}|{4}' -f $t, $_.ProcessId, [int64]$_.WorkingSetSize, [int64]$_.PrivatePageCount, ($(if ($_.CommandLine -match 'segments\\.ffconcat') { 'final' } elseif ($_.CommandLine -match 'ffv1|-c:v rawvideo') { 'producer' } else { 'other' })) }; '#' + $t; [Console]::Out.Flush(); Start-Sleep -Milliseconds ${everyMs} }`;
  const child = spawn("powershell", ["-NoProfile", "-Command", script], { windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
  const peaks = { wsSum: 0, privateSum: 0, finalWs: 0, producerWs: 0, samples: 0 };
  let current = [];
  let buffer = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      if (line.startsWith("#")) {
        const ws = current.reduce((s, p) => s + p.ws, 0);
        const pv = current.reduce((s, p) => s + p.pv, 0);
        if (current.length) peaks.samples++;
        peaks.wsSum = Math.max(peaks.wsSum, ws);
        peaks.privateSum = Math.max(peaks.privateSum, pv);
        for (const p of current) {
          if (p.role === "final") peaks.finalWs = Math.max(peaks.finalWs, p.ws);
          if (p.role === "producer") peaks.producerWs = Math.max(peaks.producerWs, p.ws);
        }
        current = [];
      } else {
        const [, , ws, pv, role] = line.split("|");
        if (role) current.push({ ws: Number(ws), pv: Number(pv), role: role.trim() });
      }
    }
  });
  return {
    stop() {
      child.kill();
      const mib = (b) => Math.round((b / 2 ** 20) * 10) / 10;
      return { samples: peaks.samples, wsSumMiB: mib(peaks.wsSum), privateSumMiB: mib(peaks.privateSum), finalWsMiB: mib(peaks.finalWs), producerWsMiB: mib(peaks.producerWs) };
    },
  };
}

/** What this identity's native export journal holds now: each intent's name and the top-level fields it carries. */
export function journal() {
  const dir = journalDir();
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((n) => n.endsWith(".json"))
    .map((name) => {
      try {
        const doc = JSON.parse(readFileSync(path.join(dir, name), "utf8"));
        return { name, keys: Object.keys(doc).sort(), state: doc.state ?? doc.phase ?? doc.status ?? null };
      } catch (e) {
        return { name, unreadable: String(e?.message ?? e) };
      }
    });
}

export async function mcp(t) {
  const holder = spawnSync("powershell", ["-NoProfile", "-Command", "(Get-NetTCPConnection -LocalPort 19787 -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1).OwningProcess"], { encoding: "utf8" }).stdout.trim();
  if (Number(holder) !== Number(t.pid)) throw new Error(`MCP port 19787 is held by ${holder || "nobody"}, not this run's app (pid ${t.pid})`);
  return mcpClient();
}

export async function importLinked(client, file) {
  const r = await client.call("import_media", { source: { path: file } });
  const ref = r?.media_ref ?? r?.payload?.media_ref ?? r?.refs?.[0]?.media_ref ?? null;
  if (!ref) throw new Error(`import_media ${path.basename(file)}: ${JSON.stringify(r).slice(0, 400)}`);
  return ref;
}

export async function addClips(client, entries) {
  for (let i = 0; i < entries.length; i += 60) {
    const r = await client.call("add_clips", { entries: entries.slice(i, i + 60) });
    if (r?.ok === false || r?.error) throw new Error(`add_clips: ${JSON.stringify(r).slice(0, 400)}`);
  }
}

export function clipsOn(project) {
  return (savedTimeline(project)?.tracks ?? []).flatMap((tr) => (tr.clips ?? []).map((c) => ({ ...c, track: tr.id, trackKind: tr.kind })));
}

/** Wait until the saved project holds at least `count` clips that `pick` accepts (the editor saves a moment after a change). */
export async function savedClips(project, count, pick = () => true, ms = 30_000) {
  const end = Date.now() + ms;
  for (;;) {
    const clips = clipsOn(project).filter(pick);
    if (clips.length >= count || Date.now() > end) return clips;
    await new Promise((r) => setTimeout(r, 300));
  }
}

/** The 4K project of b474-4k-cuts: three hard cuts of ten seconds each from one 4K clip (the shape of the research's E1). */
export async function fourKProject(t, label) {
  const p = await t.project(label);
  const client = await mcp(t);
  const settings = await client.call("set_project_settings", { size: "3840x2160", fps: 30 });
  if (settings?.ok === false) throw new Error(`set_project_settings: ${JSON.stringify(settings).slice(0, 300)}`);
  const ref = await importLinked(client, fixtures(t).fourK());
  await addClips(client, [0, 1, 2].map((i) => ({ media_ref: ref, timeline_in: i * 300, source_span: [i * 10, (i + 1) * 10], with_audio: false })));
  const saved = await savedClips(p, 3);
  const shown = await canvas(t.d);
  t.check("the project is a 4K canvas of 900 frames in three cuts", shown.width === 3840 && shown.height === 2160 && shown.frames === 900 && saved.length === 3, JSON.stringify(shown));
  return p;
}

/** Wait until the dialog's status shows at least `percent` %. */
function waitForPercent(d, percent, ms = 300_000) {
  return d.waitFor(
    `(() => { const s = document.querySelector('[aria-label="export video"] [data-testid=export-status]')?.innerText ?? '';
      const m = /(\\d+)%/.exec(s); return m && Number(m[1]) >= ${percent} ? s : null; })()`,
    ms,
    250,
  );
}

/** Until no ffmpeg of the app is left (ms), or null after `ms`. */
export async function encodersGone(appPid, ms = 30_000) {
  const t0 = performance.now();
  while (performance.now() - t0 < ms) {
    if (appEncoders(appPid).length === 0) return performance.now() - t0;
    await new Promise((r) => setTimeout(r, 300));
  }
  return null;
}

/** One export through the Export dialog to `file`, watched to the end: the estimate the dialog offered, the bar and time left
 *  every second, the live command lines, the journal, the memory the export's processes held. `onRunning(state)` is called with
 *  the processes once the final command runs (a scenario stops it there); it may return a promise. */
async function watchedExport(t, file, { overwrite = false, label, onRunning, endMs = 3 * 3600_000 } = {}) {
  await openExportDialog(t.d);
  await t.sleep(1500);
  const before = await dialogState(t.d);
  const estimate = await t.d.eval(`document.querySelector('[aria-label="export estimate"]')?.innerText?.trim() ?? null`);
  const journalBefore = journal();
  const { savedAt } = await startExport(t.d, t.pid, file, { overwrite });
  const memory = memorySampler(t.pid);
  const series = [];
  const seen = { final: null, producer: null, sound: null, finalPid: null, producers: new Set(), finals: new Map() };
  let journalDuring = null;
  let route = null;
  let busy = false;
  let lookedAt = 0;
  let stopped = null;
  const look = () => {
    const procs = appEncoders(t.pid);
    for (const p of procs) {
      if (p.role === "final" && !seen.final) (seen.final = String(p.cmd)), (seen.finalPid = p.pid);
      // Every final that ran (an automatic restart runs a new one), in order: the last one made the delivered file.
      if (p.role === "final" && !seen.finals.has(p.pid))
        seen.finals.set(p.pid, { pid: p.pid, encoder: encoderOf(p.cmd), readThreads: readThreads(p.cmd), at: Math.round((performance.now() - savedAt) / 100) / 10 });
      if (p.role === "producer") {
        seen.producers.add(p.pid);
        seen.producer ??= String(p.cmd);
      }
      if (p.role === "sound") seen.sound ??= String(p.cmd);
    }
    return procs;
  };
  let end;
  try {
    end = await waitForEnd(t.d, {
      ms: endMs,
      every: 1000,
      onSample: (s) => {
        const at = (performance.now() - savedAt) / 1000;
        series.push({ s: Math.round(at * 10) / 10, bar: s.bar ?? null, status: s.status, pace: s.pace });
        if (busy) return;
        busy = true;
        (async () => {
          try {
            if (performance.now() - lookedAt > 2500 || !seen.final) {
              lookedAt = performance.now();
              const procs = look();
              if (journalDuring === null && procs.length) journalDuring = journal();
              if (onRunning && !stopped && seen.final && /(\d+)%/.test(s.status ?? "") && Number(/(\d+)%/.exec(s.status)[1]) >= 25) {
                stopped = { at, percent: Number(/(\d+)%/.exec(s.status)[1]), procs };
                await onRunning({ procs, status: s.status, at });
              }
            }
            if (route === null)
              route = await t.d.eval(`(() => { const c = document.querySelector('[aria-label="exports"]'); return c ? [...c.querySelectorAll('div,p,span')].map((e) => e.innerText.trim()).find((x) => /^Using /.test(x)) ?? null : null; })()`).catch(() => null);
          } finally {
            busy = false;
          }
        })();
      },
    });
  } finally {
    memory.peak = memory.stop();
  }
  const ms = performance.now() - savedAt;
  const journalAfter = journal();
  const restarted = await t.d.eval(`document.querySelector('[aria-label="export video"] [data-testid=export-dialog-restarted]')?.innerText?.trim() ?? null`).catch(() => null);
  const finals = [...seen.finals.values()];
  const out = {
    label,
    file,
    status: end.status,
    saved: end.saved,
    error: end.error,
    restarted,
    finals,
    deliveredBy: finals.at(-1) ?? null,
    dialogAfter: (end.all ?? "").slice(0, 800),
    details: (end.details ?? "").slice(0, 1200),
    queue: end.queue,
    saveToEndMs: Math.round(ms),
    estimateBefore: estimate,
    dialogBefore: (before.all ?? "").slice(0, 600),
    route,
    finalCmd: seen.final,
    producerCmd: seen.producer,
    soundCmd: seen.sound,
    producers: seen.producers.size,
    readThreads: readThreads(seen.final),
    encoder: encoderOf(seen.final),
    memory: memory.peak,
    series,
    journalBefore,
    journalDuring,
    journalAfter,
    stopped,
    strangers: [...strangers].map(([pid, s]) => ({ pid, ...s })),
  };
  t.note(`${label}: ${end.status} in ${(ms / 1000).toFixed(1)} s; estimate before: ${estimate ?? "none"}; route: ${route ?? "none shown"}; encoder ${out.encoder}; read threads ${out.readThreads}; producers ${out.producers}; memory ${JSON.stringify(out.memory)}`);
  return out;
}

/* Found by this lane on 8 Dec 2026 (QA of art-daddy/artdaddy#140, art-daddy/backlog#484): the final laid the watermark (a still read for
 * exactly the video's length) over the intermediate and then joined the end card, and the video's last frame was sometimes missing, so the
 * end card started one frame early, from run to run on the same command. Fixed in the same pull request (the overlay ends with the video,
 * the mark is read a frame longer; src/timeline/endCardJoin.smoke.e2e.ts): every check of the join below is an ordinary check again. */

/** The three frames around the join of the video and the end card (`videoFrames` is the video's length in frames), as small grey
 *  thumbnails: how far the video's last frame is from the one before it, and from the frame after it. `kept` is null when the two
 *  distances cannot tell (the video ends on a picture like the end card's). Null when the frames cannot be read.
 *  `-fps_mode passthrough`: without it ffmpeg pads a long file's trimmed frames from zero with copies of the first one (a 600 s
 *  export gave 12,958 copies of one frame, overflowed the buffer and read as "lost", 8 Dec 2026). */
export function joinOf(file, videoFrames) {
  const n = 96 * 54;
  const r = spawnSync(ffmpeg(), ["-v", "error", "-i", file, "-map", "0:v", "-vf", `trim=start_frame=${videoFrames - 2}:end_frame=${videoFrames + 1},scale=96:54:flags=area,format=gray`, "-fps_mode", "passthrough", "-f", "rawvideo", "-"], { maxBuffer: 1024 * 1024, windowsHide: true });
  const b = r.stdout;
  if (r.error || r.status !== 0 || !b || b.length !== 3 * n) return null;
  const mad = (x, y) => {
    let s = 0;
    for (let i = 0; i < n; i++) s += Math.abs(b[x + i] - b[y + i]);
    return Math.round((s / n) * 100) / 100;
  };
  const before = mad(0, n);
  const join = mad(n, 2 * n);
  return { before, join, kept: before < 20 && join > 20 ? true : before > 20 && join < 20 ? false : null };
}

/** The delivered file, judged: its streams and length, every frame decoding, the frame before the end card, and its SHA-256 and frame count. */
export async function judged(t, file, { width, height, seconds }) {
  const info = probe(file);
  t.check(`the picture is ${width}x${height}`, info.video?.width === width && info.video?.height === height, JSON.stringify(info.video));
  t.check(`the length is ${seconds} s plus the end card`, near(info.duration, seconds + endCardSeconds(width, height), 0.3), `${info.duration} s`);
  const decoded = decodesCleanly(file);
  t.check("every frame decodes without an error", decoded.ok, decoded.errors);
  const frames = Number(
    spawnSync(ffprobe(), ["-v", "error", "-threads", "0", "-count_frames", "-select_streams", "v:0", "-show_entries", "stream=nb_read_frames", "-of", "csv=p=0", file], { encoding: "utf8" }).stdout.trim(),
  );
  const join = joinOf(file, Math.round(seconds * 30));
  if (!join) t.check("the frames around the end card's join can be read", false, "three frames expected");
  else if (join.kept === null) t.note(`the frame before the end card cannot be judged on this project: ${JSON.stringify(join)}`);
  else t.check("the frame before the end card is the video's own last frame", join.kept, JSON.stringify(join));
  return { sha256: await sha256(file), bytes: info.size, frames, duration: info.duration, video: info.video, audio: info.audio, join };
}

function keep(t, name, value) {
  const file = path.join(t.dir, "b474.json");
  let all = {};
  try {
    all = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    /* first */
  }
  all[name] = value;
  writeFileSync(file, JSON.stringify(all, null, 2));
}

/** Kill one process by id, as Task Manager's End task does (nothing else of the tree). */
export function killPid(pid) {
  return spawnSync("taskkill.exe", ["/PID", String(pid), "/F"], { encoding: "utf8", windowsHide: true }).status === 0;
}

/** Wait until the card above the chat says the export of `name` ended. */
export async function cardEnded(d, name, ms = 3600_000) {
  const end = Date.now() + ms;
  for (;;) {
    const c = await cardState(d);
    const text = c?.text ?? "";
    if (text.includes(`Exported “${name}”`)) return { state: "done", text };
    if (c?.tryAgain.includes(`try again ${name}`) && !/Starting…/.test(text)) return { state: "failed", text };
    if (Date.now() > end) return { state: "timeout", text };
    await new Promise((r) => setTimeout(r, 500));
  }
}

/** The delivered 4K file of the stop scenarios, judged whole and against the file this project made before on the same encoder (the same
 *  project on the same encoder makes the same bytes: the first file made on each encoder is the reference for every later one). */
async function judgedAgainstEarlier(t, how, file, encoder) {
  const got = await judged(t, file, { width: 3840, height: 2160, seconds: 30 });
  const reference = encoder === null ? shared.ref4k : shared.shaBy[encoder];
  if (reference) {
    const label = `${how}: the file is byte for byte the one this project made before on ${encoder ?? "the same encoder"}`;
    const detail = `${got.sha256} (join ${JSON.stringify(got.join)}) vs ${reference.sha256} (join ${JSON.stringify(reference.join)})`;
    t.check(label, got.sha256 === reference.sha256, detail);
  } else {
    shared.shaBy[encoder] = { sha256: got.sha256, join: got.join };
    t.note(`${how}: the first file of this project on ${encoder} (b474-4k-cuts ran on ${shared.encoder4k}): ${got.sha256}, the reference for the next`);
  }
  return got;
}

/** A stop part-way (`how`: cancel, or kill the final or a producer), then the export again; judged on what is left. A killed process
 *  may be taken for a failure of the graphics chip, which the app answers by starting the export again on the processor by itself
 *  (one automatic restart): then the export ends Done, and the file it delivers is judged instead of the failure. */
async function stopThenAgain(t, how, oldFile) {
  const out = outDir(t);
  const name = `${how}.mp4`;
  const file = path.join(out, name);
  copyFileSync(oldFile, file);
  const oldHash = await sha256(file);
  let killed = null;
  const first = await watchedExport(t, file, {
    overwrite: true,
    label: `${how}: first`,
    endMs: 1800_000,
    onRunning: async ({ procs }) => {
      if (how === "cancel") {
        killed = { how, at: performance.now() };
        await pressInDialog(t.d, "Cancel render");
        return;
      }
      const target = procs.find((p) => p.role === (how === "kill-final" ? "final" : "producer"));
      if (!target) return;
      killed = { how, pid: target.pid, role: target.role, encoder: encoderOf(target.cmd), ok: killPid(target.pid), at: performance.now(), cmd: String(target.cmd).slice(0, 300) };
    },
  });
  const endedAfterStopMs = killed ? Math.round(performance.now() - killed.at) : null;
  t.check(`${how}: the stop happened part-way (at 25% or more)`, !!killed && (killed.ok ?? true), JSON.stringify(first.stopped ?? null).slice(0, 300));
  const gone = await encodersGone(t.pid, 30_000);
  t.check(`${how}: no export process of the app is left within 30 s of the end`, gone !== null, gone === null ? JSON.stringify(appEncoders(t.pid).map((p) => ({ pid: p.pid, role: p.role }))) : `${Math.round(gone)} ms after the end`);
  const restartedItself = first.status === "Done" && first.finals.length > 1;
  t.note(`${how}: the export ended ${first.status} ${Math.round((endedAfterStopMs ?? 0) / 1000)} s after the stop; finals ${JSON.stringify(first.finals)}; restart line: ${first.restarted ?? "none"}; error: ${first.error ?? "none"}`);
  if (how === "cancel") {
    t.check(`${how}: the export ended within 60 s of Cancel (nothing hangs)`, endedAfterStopMs !== null && endedAfterStopMs < 60_000, `${endedAfterStopMs} ms`);
    t.check(`${how}: the dialog says Cancelled, and names no saved file`, first.status === "Cancelled" && !first.saved, first.status);
  } else if (restartedItself) {
    t.check(`${how}: the app started it again by itself and delivered the file`, first.saved === `Saved to ${file}`, first.saved ?? first.status);
  } else {
    t.check(`${how}: the export ended within 60 s of the kill (nothing hangs)`, endedAfterStopMs !== null && endedAfterStopMs < 60_000, `${endedAfterStopMs} ms`);
    t.check(`${how}: the dialog says Failed, and names no saved file`, first.status === "Failed" && !first.saved, first.status);
    t.check(`${how}: the reason is a sentence, with the raw text one click away`, (first.error ?? "").length > 0 && (first.details ?? "").length > 0, first.error ?? "");
  }
  await t.sleep(1500);
  let firstFile = null;
  if (first.status === "Done") firstFile = await judgedAgainstEarlier(t, `${how} (restarted)`, file, first.deliveredBy?.encoder ?? null);
  else t.check(`${how}: the file that was already there is untouched`, (await sha256(file)) === oldHash);
  t.check(`${how}: no partial is left beside it`, partialsIn(out).length === 0, partialsIn(out).join(", "));
  const journalSettled = journal();
  keep(t, `${how}.first`, { ...first, killed, endedAfterStopMs, encodersGoneMs: gone === null ? null : Math.round(gone), journalSettled, file: firstFile });

  // Again: Export again for a cancel or a finished export, Try again on the card for a failure (what the person is offered).
  let again;
  await pressInDialog(t.d, "Close");
  const card = await cardState(t.d);
  const tryAgain = card?.tryAgain.includes(`try again ${name}`);
  if (how !== "cancel" && first.status !== "Done") t.check(`${how}: the card above the chat offers Try again`, !!tryAgain, card?.text ?? "no card");
  if (how !== "cancel" && tryAgain) {
    const r0 = performance.now();
    const finals = new Map();
    const timer = setInterval(() => {
      for (const p of appEncoders(t.pid))
        if (p.role === "final" && !finals.has(p.pid)) finals.set(p.pid, { pid: p.pid, encoder: encoderOf(p.cmd), readThreads: readThreads(p.cmd) });
    }, 2500);
    await t.d.click(`button[aria-label="try again ${name}"]`);
    let after;
    try {
      after = await cardEnded(t.d, name);
    } finally {
      clearInterval(timer);
    }
    again = { via: "try again", state: after.state, text: after.text, ms: Math.round(performance.now() - r0), finals: [...finals.values()] };
  } else {
    const second = await watchedExport(t, file, { overwrite: true, label: `${how}: again`, endMs: 1800_000 });
    again = { via: "export again", state: second.status === "Done" ? "done" : second.status, run: second };
    await pressInDialog(t.d, "Close").catch(() => {});
  }
  t.time(`b474.${how}.again`, again.ms ?? again.run?.saveToEndMs ?? 0);
  t.check(`${how}: the export again delivers the file`, again.state === "done" && existsSync(file), JSON.stringify({ state: again.state, text: again.text }).slice(0, 300));
  if (again.state === "done")
    again.file = await judgedAgainstEarlier(t, `${how}: again`, file, again.run?.deliveredBy?.encoder ?? again.finals?.at(-1)?.encoder ?? null);
  t.check(`${how}: no partial is left after the export again`, partialsIn(out).length === 0, partialsIn(out).join(", "));
  keep(t, `${how}.again`, again);
  return { first, again, killed };
}

/** Open the Export dialog and wait until this PC's graphics-chip test for `sizeClass` is remembered (the dialog runs it when it opens; a
 *  fresh profile has none, and an export that starts before it ends runs on the processor). Resolves with what is remembered. */
export async function chipKnown(t, sizeClass, ms = 120_000) {
  await openExportDialog(t.d);
  const end = Date.now() + ms;
  let said = null;
  while (Date.now() < end) {
    said = await t.d.eval(`(() => { try { const m = JSON.parse(localStorage.getItem('artdaddy.chipTest.v1') ?? 'null');
        return m ? Object.entries(m.results ?? {}).filter(([k]) => k.split('|')[3] === ${JSON.stringify(sizeClass)}).map(([k, v]) => ({ key: k, ok: v.ok, result: v.result })) : []; }
      catch (e) { return String(e); } })()`);
    if (Array.isArray(said) && said.length) break;
    await t.sleep(1000);
  }
  await t.d.key("Escape");
  await t.sleep(800);
  return said;
}

export const scenarios = [
  {
    name: "b474-4k-cuts",
    group: "b474",
    named: true,
    needsMcp: true,
    async run(t) {
      await fourKProject(t, "b474 4k");
      const file = path.join(outDir(t), "b474 4k.mp4");
      const run = await watchedExport(t, file, { label: "4k" });
      t.time("b474.4k.save-to-done", run.saveToEndMs, { timelineSeconds: 30, encoder: run.encoder, readThreads: run.readThreads });
      t.check("the export finished", run.status === "Done" && run.saved === `Saved to ${file}`, run.saved ?? run.status);
      t.check("it ran on the streamed engine (a final reads the producers' intermediate)", !!run.finalCmd && run.producers >= 1, `${run.producers} producer(s)`);
      t.check("the progress bar moved up through the export and never went back", run.series.filter((s) => typeof s.bar === "number").every((s, i, a) => i === 0 || s.bar >= a[i - 1].bar), JSON.stringify(run.series.map((s) => s.bar)).slice(0, 300));
      t.check("a time left was shown while it ran", run.series.some((s) => typeof s.bar === "number" && s.bar < 100 && (s.pace ?? "").trim() !== ""), JSON.stringify([...new Set(run.series.map((s) => s.pace))]).slice(0, 300));
      const got = await judged(t, file, { width: 3840, height: 2160, seconds: 30 });
      shared.sha4k = got.sha256;
      shared.ref4k = { sha256: got.sha256, join: got.join };
      shared.frames4k = got.frames;
      shared.encoder4k = run.encoder;
      if (run.encoder) shared.shaBy[run.encoder] = { sha256: got.sha256, join: got.join };
      t.note(`4k file: ${got.sha256} ${got.bytes} B ${got.frames} frames`);
      keep(t, "4k", { ...run, file: got });
      await pressInDialog(t.d, "Close");
    },
  },
  {
    name: "b474-vertical-mix",
    group: "b474",
    named: true,
    needsMcp: true,
    async run(t) {
      const p = await t.project("b474 vertical");
      const client = await mcp(t);
      await client.call("set_project_settings", { size: "1080x1920", fps: 30 });
      const media = fixtures(t);
      const vid = await importLinked(client, media.vertical());
      const music = await importLinked(client, media.music());
      // 40 cuts of half a second from all over the clip: more sources than one command takes, so the export streams.
      await addClips(client, Array.from({ length: 40 }, (_, k) => ({ media_ref: vid, timeline_in: k * 15, source_span: [k * 4 + 1, k * 4 + 1.5], with_audio: false })));
      await addClips(client, [{ media_ref: music, timeline_in: 0, source_span: [0, 20] }]);
      const titles = await client.call("add_text_clips", {
        entries: [
          { timeline_in: 0, timeline_out: 90, content: "Streamed read", style: { preset: "headline" } },
          { timeline_in: 120, timeline_out: 450, content: [{ text: "every" }, { text: "word", emphasis: true }, { text: "on screen" }], style: { preset: "boxed" } },
        ],
      });
      t.check("the title and the captions were placed", titles?.ok !== false && !titles?.error, JSON.stringify(titles).slice(0, 300));
      await savedClips(p, 43);
      const video = clipsOn(p)
        .filter((c) => c.trackKind === "video" || c.kind === "video")
        .sort((a, b) => Number(a.timeline_in) - Number(b.timeline_in));
      const crossed = await client.call("set_transition", { clip_id: video[10]?.id, transition_in: { kind: "crossfade", duration: 8 } });
      t.check("a crossfade was set", crossed?.ok !== false && !crossed?.error, JSON.stringify(crossed).slice(0, 300));
      const fx = await client.call("apply_effects", { clip_ids: [video[20]?.id, video[21]?.id], add: [{ type: "vignette" }, { type: "blur" }] });
      t.check("effects were applied", fx?.ok !== false && !fx?.error, JSON.stringify(fx).slice(0, 300));
      const shown = await canvas(t.d);
      t.check("the project is a vertical 1080x1920 canvas of 600 frames", shown.width === 1080 && shown.height === 1920 && shown.frames === 600, JSON.stringify(shown));
      const file = path.join(outDir(t), "b474 vertical.mp4");
      const run = await watchedExport(t, file, { label: "vertical" });
      t.time("b474.vertical.save-to-done", run.saveToEndMs, { timelineSeconds: 20, encoder: run.encoder, readThreads: run.readThreads });
      t.check("the export finished", run.status === "Done", run.saved ?? run.status);
      t.check("it ran on the streamed engine", !!run.finalCmd && run.producers >= 1, `${run.producers} producer(s)`);
      const got = await judged(t, file, { width: 1080, height: 1920, seconds: 20 });
      t.check("it has sound", !!got.audio, JSON.stringify(got.audio));
      t.note(`vertical file: ${got.sha256} ${got.bytes} B ${got.frames} frames`);
      keep(t, "vertical", { ...run, file: got });
      await pressInDialog(t.d, "Close");
    },
  },
  {
    name: "b474-cancel-kill",
    group: "b474",
    named: true,
    needsMcp: true,
    async run(t) {
      if (!shared.sha4k) return t.notRun("b474-4k-cuts did not deliver its file in this run");
      await fourKProject(t, "b474 stops");
      const old = path.join(outDir(t, "old"), "old.mp4");
      copyFileSync(path.join(path.dirname(t.dir), "b474-4k-cuts", "out", "b474 4k.mp4"), old);
      for (const how of ["cancel", "kill-final", "kill-producer"]) {
        const r = await stopThenAgain(t, how, old);
        t.note(`${how}: first ${r.first.status} (${r.first.error ?? ""}); again ${r.again.state}`);
      }
    },
  },
  {
    name: "b474-l10-timed",
    group: "b474-heavy",
    heavy: true,
    needsMcp: true,
    async run(t) {
      const spansFile = process.env.ARTDADDY_QA_L10_SPANS;
      const spans = spansFile && existsSync(spansFile)
        ? JSON.parse(readFileSync(spansFile, "utf8").replace(/^\uFEFF/, "")).clips
        : Array.from({ length: 180 }, (_, k) => ({ at: k * 100, from: 30 + ((k * 1800 + Math.floor(k / 3) * 135) % 5100), to: 130 + ((k * 1800 + Math.floor(k / 3) * 135) % 5100) }));
      const p = await t.project("b474 l10");
      const client = await mcp(t);
      await client.call("set_project_settings", { size: "1080x1920", fps: 30 });
      const media = fixtures(t);
      const vid = await importLinked(client, media.vertical());
      const music = await importLinked(client, media.music());
      await addClips(client, spans.map((c) => ({ media_ref: vid, timeline_in: c.at, source_span: [c.from / 30, c.to / 30], with_audio: false })));
      await addClips(client, [{ media_ref: music, timeline_in: 0, source_span: [0, 600] }]);
      const cuts = await savedClips(p, 180, (c) => c.trackKind === "video" || c.kind === "video", 60_000);
      const shown = await canvas(t.d);
      t.check("the project is ten minutes of vertical video in 180 cuts with music", shown.width === 1080 && shown.height === 1920 && shown.frames === 18000 && cuts.length === 180, JSON.stringify({ ...shown, cuts: cuts.length }));
      // The encoder this PC picks once its chip test is known (a person's steady state), not the first export of a fresh profile.
      const chip = await chipKnown(t, "hd");
      t.note(`chip test for hd: ${JSON.stringify(chip)}`);
      const quiet = await t.waitQuiet();
      t.note(`PC before the export: ${quiet.quiet ? "quiet" : "NOT quiet"}: ${quiet.said}`);
      if (!quiet.quiet && process.env.ARTDADDY_QA_ALLOW_BUSY !== "1") return t.notRun(`the PC never got quiet enough to time an export (${quiet.said})`);
      const machine = await t.machine();
      const sampler = t.cpuSampler();
      const file = path.join(outDir(t), "b474 l10.mp4");
      let run;
      let cpu;
      try {
        run = await watchedExport(t, file, { label: "l10" });
      } finally {
        cpu = sampler.stop();
      }
      run.cpu = cpu;
      t.time("b474.l10.save-to-done", run.saveToEndMs, { timelineSeconds: 600, encoder: run.encoder, readThreads: run.readThreads, quiet: quiet.quiet, machine, cpu: run.cpu, memory: run.memory });
      t.check("the export finished", run.status === "Done", run.saved ?? run.status);
      const got = await judged(t, file, { width: 1080, height: 1920, seconds: 600 });
      t.note(`l10 file: ${got.sha256} ${got.bytes} B ${got.frames} frames`);
      keep(t, "l10", { ...run, machine, quiet, file: got });
      await pressInDialog(t.d, "Close");
    },
  },
];
