// Outputs over 64 MiB entering the library by reference, in the REAL app, driven from another program over MCP
// (art-daddy/backlog#271, art-daddy/artdaddy#62).
//
// An outside agent (this script, speaking MCP to 127.0.0.1:19787 the way Claude Code or Cursor do) joins long clips
// with run_ffmpeg into films of 180 MB and 1.5 GB, crops a picture into an 80 MB PNG, downloads a 90 MB video from a
// file server on this PC (no internet: yt-dlp reads it over loopback) and imports a folder that holds a 90 MB video.
// Each must come back as a media_ref with no path and no "refusing to read", be in the library once (its file's
// sha256 is its id; while it is filed the project holds it at most twice, the output and its copy for the library,
// art-daddy/artdaddy#62's residual 3), show in the library panel, place with add_clips and play on the stage; a small
// join must be filed as before. The ways out: ffmpeg failing midway, writing nothing, a cancel while ffmpeg runs, a
// cancel or a File > Close Project while the finished output is being filed (nothing of it may be left), the catalog
// held by another program while outputs are filed (each output is kept whole in its run folder and the agent is told
// why: residual 2), the app killed during a join or while its output is copied (its run folder is left: residual 1),
// and the project closed and opened again (no sweep removes a run folder; the text output still reads). Judged on the
// saved project (internals/library.json, internals/timeline.json, the project folder on disk), the stage's pixels and
// the replies, with the waits a person feels timed.
//
//   python <wiki>/scripts/dispatch.py slot real-app --item <item> -- node --experimental-websocket e2e/desktop/media-library/bigOutput.mjs [filter] [--label L]
//
// `filter` picks scenarios by name, comma-separated (setup always runs). What a run needs and does is the MCP lane's
// (../mcp/app.mjs and ../mcp/README.md): the real-app slot of the lab PC; port 19787 free at the start and every
// request sent only after Windows said this run's app holds it; the shell built from this worktree under the QA
// identity `com.artdaddy.qa.mcp`, its own link scheme and window title; the shared stand-in server (503 for everything
// but the build check, never 401 on a sign-in route), so nothing can reach a model or a vendor. Only free, local tools
// are called. It creates projects named `sweep_qa-bigout …` only, checks before every tool call that one of them is
// the open project, and removes what it made through the app at the end. The footage is made by the shipped ffmpeg in
// the run folder and removed at the end. The projects folder is the owner's.
//
// Output: reports/qa/media-library/bigout-<label>-<stamp>/report.json. Exit code 1 when a check failed that is not a
// known bug.
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  createReadStream,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  statfsSync,
  statSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

import { record } from "../../lib/timing.mjs";
import { openMenu, projectDir, removeProjects } from "../export/journey.mjs";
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
} from "../mcp/app.mjs";
import { doorAnswers, MCP_URL, mcpClient, NotOurPort } from "../mcp/client.mjs";
import { projectsRoot } from "../webdriver.mjs";

const argv = process.argv.slice(2);
const option = (name) => {
  const at = argv.indexOf(`--${name}`);
  return at >= 0 ? argv[at + 1] : undefined;
};
const label = (option("label") ?? "run").replace(/[^a-z0-9-]/gi, "-");
const filter = argv.find((a, i) => !a.startsWith("--") && !argv[i - 1]?.startsWith("--")) ?? "";
const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
const runDir = path.join(root, "reports", "qa", "media-library", `bigout-${label}-${stamp}`);
const footage = path.join(runDir, "footage");
mkdirSync(footage, { recursive: true });
const API_PORT = Number(process.env.ARTDADDY_QA_BIGOUT_API_PORT || 8394);
const FILE_PORT = Number(process.env.ARTDADDY_QA_BIGOUT_FILE_PORT || 8395);
const OURS = /^sweep_qa_bigout_/;
const MIB64 = 64 * 1024 * 1024;

/** Found by this lane, for the scrum master to file; a mark names the card once it exists. */
const BUG_STORED_NAME =
  "art-daddy/backlog#145: The library shows every file the project holds a copy of under its stored name, media_<id>.<ext>, not its own";

const report = {
  lane: "e2e/desktop/media-library/bigOutput.mjs",
  label,
  started: new Date().toISOString(),
  filter,
  machine: {
    host: os.hostname(),
    cpus: os.cpus().length,
    totalMemoryGb: Math.round(os.totalmem() / 1e9),
  },
  build: {},
  footage: {},
  scenarios: [],
};

const git = (...args) =>
  spawnSync("git", ["-C", root, ...args], { encoding: "utf8" }).stdout.trim();
const brief = (v, n = 400) => {
  const s = typeof v === "string" ? v : JSON.stringify(v);
  return s && s.length > n ? `${s.slice(0, n)}…` : s;
};
const mb = (n) => `${(n / 1e6).toFixed(1)} MB`;

// ---------------------------------------------------------------------------------------------------------------
// Footage, made by the shipped ffmpeg.

function ffmpegExe() {
  for (const name of [
    "artdaddy-ffmpeg-x86_64-pc-windows-msvc.exe",
    "ffmpeg-x86_64-pc-windows-msvc.exe",
  ]) {
    const exe = path.join(root, "src-tauri", "binaries", name);
    if (existsSync(exe)) return exe;
  }
  throw new Error("no staged ffmpeg in src-tauri/binaries");
}

function ff(args) {
  const r = spawnSync(ffmpegExe(), ["-hide_banner", "-loglevel", "error", "-y", ...args], {
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  if (r.status !== 0)
    throw new Error(`ffmpeg failed (${r.status}): ${(r.stderr ?? "").slice(-600)}`);
}

/** x264 at a constant 80 Mbit/s: a film that plays everywhere and is large the way camera footage is. */
const CBR = [
  ...["-c:v", "libx264", "-preset", "ultrafast", "-g", "30", "-pix_fmt", "yuv420p"],
  ...[
    "-b:v",
    "80M",
    "-minrate",
    "80M",
    "-maxrate",
    "80M",
    "-bufsize",
    "40M",
    "-x264-params",
    "nal-hrd=cbr",
  ],
];

function makeFootage() {
  const parts = [];
  for (const [i, colour] of ["red", "lime", "blue"].entries()) {
    const file = path.join(footage, "shoot", `part ${i + 1}.mp4`);
    mkdirSync(path.dirname(file), { recursive: true });
    ff([
      ...["-f", "lavfi", "-i", `color=c=${colour}:s=640x360:r=30:d=6`],
      ...["-f", "lavfi", "-i", `sine=frequency=${440 + 110 * i}:duration=6`],
      ...["-c:v", "libx264", "-preset", "ultrafast", "-g", "30", "-pix_fmt", "yuv420p"],
      ...["-c:a", "aac", "-shortest", "-movflags", "+faststart", file],
    ]);
    parts.push(file);
  }
  // A folder of footage: a 9 s camera-like file over the read ceiling, and a short one.
  const folder = path.join(footage, "folder");
  mkdirSync(folder, { recursive: true });
  const longTake = path.join(folder, "long take.mp4");
  ff([
    ...["-f", "lavfi", "-i", "color=c=red:s=640x360:r=30:d=3"],
    ...["-f", "lavfi", "-i", "color=c=lime:s=640x360:r=30:d=3"],
    ...["-f", "lavfi", "-i", "color=c=blue:s=640x360:r=30:d=3"],
    ...["-f", "lavfi", "-i", "sine=frequency=330:duration=9"],
    ...["-filter_complex", "[0:v][1:v][2:v]concat=n=3:v=1:a=0[v]", "-map", "[v]", "-map", "3:a"],
    ...CBR,
    ...["-c:a", "aac", "-shortest", "-movflags", "+faststart", longTake],
  ]);
  const short = path.join(folder, "short.mp4");
  ff([
    ...["-f", "lavfi", "-i", "color=c=lime:s=320x180:r=30:d=2"],
    ...["-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", short],
  ]);
  // Another camera-like file on a web server of this PC, for download_video: its own bytes (another tone), so the
  // download is a new film and not the long take the folder import already linked.
  const web = path.join(footage, "web");
  mkdirSync(web, { recursive: true });
  const webFile = path.join(web, "long-take.mp4");
  ff([
    ...["-f", "lavfi", "-i", "color=c=blue:s=640x360:r=30:d=9"],
    ...["-f", "lavfi", "-i", "sine=frequency=550:duration=9"],
    ...CBR,
    ...["-c:a", "aac", "-shortest", "-movflags", "+faststart", webFile],
  ]);
  // The same take with a title of its own: other bytes, so its download is a film the library does not hold yet.
  const webFile2 = path.join(web, "long-take-2.mp4");
  ff([
    ...["-i", webFile, "-map", "0", "-c", "copy", "-map_metadata", "-1"],
    ...["-metadata", "title=second take", "-movflags", "+faststart", webFile2],
  ]);
  // A recording cut off part way: its index is at the front (faststart), its picture stops at 40 % of the file.
  const full = path.join(footage, "full take.mp4");
  ff([
    ...["-f", "lavfi", "-i", "testsrc2=s=640x360:r=30:d=20"],
    ...["-f", "lavfi", "-i", "sine=frequency=330:duration=20"],
    ...["-c:v", "libx264", "-preset", "ultrafast", "-b:v", "8M", "-g", "30", "-pix_fmt", "yuv420p"],
    ...["-c:a", "aac", "-shortest", "-movflags", "+faststart", full],
  ]);
  const cutOff = path.join(footage, "cut off.mp4");
  const whole = readFileSync(full);
  writeFileSync(cutOff, whole.subarray(0, Math.floor(whole.length * 0.4)));
  rmSync(full);
  // A picture of pure noise, 7000x4000, so its PNG (and a crop of most of it) cannot shrink below the ceiling.
  const raw = path.join(footage, "noise.rgb");
  const fd = openSync(raw, "w");
  for (let row = 0; row < 4000; row += 500) writeSync(fd, randomBytes(7000 * 500 * 3));
  closeSync(fd);
  const noise = path.join(footage, "noise.png");
  ff([
    "-f",
    "rawvideo",
    "-pix_fmt",
    "rgb24",
    "-s",
    "7000x4000",
    "-i",
    raw,
    "-frames:v",
    "1",
    "-compression_level",
    "1",
    noise,
  ]);
  rmSync(raw);
  const sizes = Object.fromEntries(
    [...parts, longTake, short, webFile, webFile2, cutOff, noise].map((f) => [
      path.relative(footage, f),
      statSync(f).size,
    ]),
  );
  return { parts, folder, longTake, short, webFile, webFile2, cutOff, noise, web, sizes };
}

// ---------------------------------------------------------------------------------------------------------------
// The project on disk.

async function sha256(file) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

function readJson(file, fallback) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

const rowsOf = (id) =>
  readJson(path.join(projectDir(id), "internals", "library.json"), { clips: [] }).clips ?? [];

/** Every file in the project folder, with its size and when it was last written, relative with forward slashes. */
function filesUnder(dir) {
  const out = [];
  const walk = (d) => {
    let entries = [];
    try {
      entries = readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const full = path.join(d, e.name);
      if (e.isDirectory()) walk(full);
      else
        try {
          const s = statSync(full);
          out.push({
            rel: path.relative(dir, full).replaceAll("\\", "/"),
            size: s.size,
            mtimeMs: s.mtimeMs,
          });
        } catch {
          /* gone while listed */
        }
    }
  };
  walk(dir);
  return out;
}

/** The folders one execution of a tool writes into (internals/cache/<tool>/run-…), with what is in each. */
function runFolders(id) {
  const cache = path.join(projectDir(id), "internals", "cache");
  const out = [];
  for (const tool of existsSync(cache) ? readdirSync(cache) : []) {
    const dir = path.join(cache, tool);
    let entries = [];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries)
      if (e.isDirectory() && /^run-/.test(e.name))
        out.push({
          rel: `internals/cache/${tool}/${e.name}`,
          files: filesUnder(path.join(dir, e.name)).map((f) => ({ name: f.rel, size: f.size })),
        });
  }
  return out;
}

/** A path on this PC in text the agent was given. */
const PATH_IN_TEXT = /[A-Za-z]:[\\/]|\\\\|\/Users\/|AppData|artdaddy-lab/i;
/** The text around the first path in `text`, or "" when there is none. */
function pathHit(text) {
  const m = PATH_IN_TEXT.exec(String(text ?? ""));
  return m ? String(text).slice(Math.max(0, m.index - 60), m.index + 140) : "";
}

// ---------------------------------------------------------------------------------------------------------------
// The stage, read from a screenshot of the page (the media lane's way: e2e/desktop/media-library/run.mjs).

function meanColour(png) {
  const r = spawnSync(
    ffmpegExe(),
    [
      "-v",
      "error",
      "-i",
      png,
      "-vf",
      "crop=iw/5:ih/5,scale=1:1:flags=area",
      "-f",
      "rawvideo",
      "-pix_fmt",
      "rgb24",
      "-",
    ],
    { maxBuffer: 1024 },
  );
  if (r.status !== 0 || r.stdout.length < 3) throw new Error(`could not read ${png}`);
  return [r.stdout[0], r.stdout[1], r.stdout[2]];
}

function colourName([r, g, b]) {
  if (r < 40 && g < 40 && b < 40) return "black";
  if (r > 150 && g < 90 && b < 90) return "red";
  if (g > 150 && r < 90 && b < 90) return "green";
  if (b > 150 && r < 90 && g < 90) return "blue";
  return `other(${r},${g},${b})`;
}

let shots = 0;
async function stageColour(d) {
  const box =
    await d.eval(`(() => { const tabs = document.querySelector('[aria-label="preview tabs"]');
    const c = tabs && tabs.parentElement.querySelector('canvas'); if (!c) return null; const r = c.getBoundingClientRect();
    return { x: r.x, y: r.y, width: r.width, height: r.height }; })()`);
  if (!box || box.width < 4) return "no canvas";
  const { data } = await d.cdp.send("Page.captureScreenshot", {
    format: "png",
    clip: { ...box, scale: 1 },
  });
  const file = path.join(runDir, `stage-${String(++shots).padStart(3, "0")}.png`);
  writeFileSync(file, Buffer.from(data, "base64"));
  return colourName(meanColour(file));
}

async function waitStage(d, colour, ms = 30_000) {
  const end = Date.now() + ms;
  let seen = "";
  while (Date.now() < end) {
    seen = await stageColour(d).catch((e) => `error ${e.message}`);
    if (seen === colour) return seen;
    await sleep(200);
  }
  return seen;
}

const playhead = (d) =>
  d.eval(`(() => { const s = [...document.querySelectorAll('span')].map((e) => e.textContent.trim())
    .find((t) => /^\\d+\\.\\d\\ds \\/ \\d+\\.\\d\\ds$/.test(t)); return s ? Number(s.split('s')[0]) : null; })()`);

async function clickTransport(d, fraction) {
  const box =
    await d.eval(`(() => { const r = document.querySelector('input[aria-label="preview time"]')?.getBoundingClientRect();
    return r ? { x: r.x, y: r.y, w: r.width, h: r.height } : null; })()`);
  if (!box) throw new Error("no transport on the stage");
  await d.clickAtPoint(box.x + box.w * fraction, box.y + box.h / 2);
}

/** The library panel's tile titles. */
const tileTitles = (d) =>
  d.eval(`(() => { const lib = document.querySelector('[data-artdaddy-drop="library"]');
    return lib ? [...lib.querySelectorAll('button[title]')].map((b) => b.title) : null; })()`);

async function waitTile(d, names, ms = 20_000) {
  const end = Date.now() + ms;
  let titles = [];
  while (Date.now() < end) {
    titles = (await tileTitles(d).catch(() => null)) ?? [];
    const hit = names.find((n) => titles.includes(n));
    if (hit) return { hit, titles };
    await sleep(200);
  }
  return { hit: null, titles };
}

/** Wait for the open document's autosave, then read the saved timeline. */
async function savedTimeline(app, id) {
  await app.d
    .eval(
      `import('/src/project/openDocuments.ts').then(async (m) => { const d = m.openDocumentById(${JSON.stringify(id)});
        if (d) await d.autosave.flush(); return true; }, () => false)`,
    )
    .catch(() => false);
  return readJson(path.join(projectDir(id), "internals", "timeline.json"), null);
}

const clipsOf = (tl) => (tl?.tracks ?? []).flatMap((t) => t.clips ?? []);

// ---------------------------------------------------------------------------------------------------------------
// A file server on this PC, for download_video: loopback only, byte ranges, every request noted.

function startFileServer(dir) {
  const seen = [];
  const streams = new Set();
  const server = http.createServer((req, res) => {
    seen.push(`${req.method} ${req.url} ${req.socket.remoteAddress}`);
    const file = path.join(
      dir,
      path.basename(decodeURIComponent(new URL(req.url, "http://x").pathname)),
    );
    if (!existsSync(file)) {
      res.writeHead(404);
      res.end();
      return;
    }
    const size = statSync(file).size;
    const m = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? "");
    const start = m ? Number(m[1]) : 0;
    const end = m && m[2] ? Number(m[2]) : size - 1;
    res.writeHead(m ? 206 : 200, {
      "Content-Type": "video/mp4",
      "Accept-Ranges": "bytes",
      "Content-Length": end - start + 1,
      ...(m ? { "Content-Range": `bytes ${start}-${end}/${size}` } : {}),
    });
    if (req.method === "HEAD") {
      res.end();
      return;
    }
    const stream = createReadStream(file, { start, end });
    streams.add(stream);
    stream.on("close", () => streams.delete(stream));
    res.on("close", () => stream.destroy());
    stream.pipe(res);
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(FILE_PORT, "127.0.0.1", () =>
      resolve({
        url: `http://127.0.0.1:${FILE_PORT}`,
        seen,
        close: () =>
          new Promise((r) => {
            for (const s of streams) s.destroy();
            server.closeAllConnections?.();
            server.close(() => r());
          }),
      }),
    );
  });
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
// MCP: the shared client for ordinary calls; a raw request when a call must be cancelled or a loopback download let
// through. No request leaves before Windows says this run's app holds the port.

let portVerifiedFor = null;
function verifyPort(app) {
  const holder = portHolder();
  portVerifiedFor = holder !== null && holder === app.pid ? app.pid : null;
  return { ours: portVerifiedFor !== null, holder };
}

function newClient(app) {
  return mcpClient({
    name: "artdaddy-qa-bigout",
    version: "1.0.0",
    guard: () => portVerifiedFor !== null && portVerifiedFor === app.pid,
  });
}

/** A tools/call with an id of our own, so it can be cancelled, and a wait of our own. */
async function rawCall(state, id, name, args, ms = 180_000) {
  if (portVerifiedFor === null || portVerifiedFor !== state.app.pid)
    throw new NotOurPort("the MCP port is not held by this run's app: no request sent");
  const res = await fetch(MCP_URL, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-session-id": state.client.session,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: { name, arguments: args },
    }),
    signal: AbortSignal.timeout(ms),
  });
  const json = await res.json().catch(() => null);
  const text =
    json?.result?.content?.find?.((c) => c.type === "text")?.text ?? json?.error?.message ?? "";
  let payload = text;
  try {
    payload = JSON.parse(text);
  } catch {
    /* plain text */
  }
  return {
    status: res.status,
    json,
    text,
    payload,
    isError: json?.result?.isError === true,
    at: Date.now(),
  };
}

/** What a client's Stop button sends. */
async function cancelCall(state, id) {
  if (portVerifiedFor === null || portVerifiedFor !== state.app.pid)
    throw new NotOurPort("the MCP port is not held by this run's app: no request sent");
  const res = await fetch(MCP_URL, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-session-id": state.client.session,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      method: "notifications/cancelled",
      params: { requestId: id, reason: "QA: the person gave up" },
    }),
  });
  await res.text().catch(() => "");
  return res.status;
}

// ---------------------------------------------------------------------------------------------------------------
// Scenarios. Each judges what the app saved and what it answered.

/** The join of the three parts, end to end, with `codec` (args for the output) and optional extra filters. */
function joinArgs(n, codec, after = "") {
  const streams = Array.from({ length: n }, (_, i) => `[${i}:v][${i}:a]`).join("");
  return [
    ...Array.from({ length: n }, (_, i) => ["-i", `{in${i}}`]).flat(),
    ...["-filter_complex", `${streams}concat=n=${n}:v=1:a=1[j][a];[j]${after || "null"}[v]`],
    ...[
      "-map",
      "[v]",
      "-map",
      "[a]",
      ...codec,
      "-map_metadata",
      "-1",
      "-fflags",
      "+bitexact",
      "{out}",
    ],
  ];
}

const RAW = ["-c:v", "rawvideo", "-pix_fmt", "uyvy422", "-c:a", "pcm_s16le"];

/** The run folders (internals/cache/<tool>/run-…) the project holds now, by their path in the project. */
const runFolderSet = (state) => new Set(runFolders(state.mainId).map((f) => f.rel));

/** A run folder by its path and the names in it (not their sizes: an ffmpeg the app left running may still write). */
const shapeOf = (f) => [f.rel, f.files.map((x) => x.name).sort()];

/** Another program holds the project's catalog (internals/library.json) open for reading only, as a sync or virus
 *  scanner can: the app still reads it, but can neither replace it nor write it, so the catalog's write fails
 *  (Windows: os error 32). `release()` lets it go. Only this run's project's catalog, by its full path. */
async function holdCatalog(state) {
  const file = path.join(projectDir(state.mainId), "internals", "library.json");
  if (!OURS.test(state.mainId) || !existsSync(file))
    throw new Error("only this run's own catalog may be held");
  const flag = path.join(runDir, `release-catalog-${Date.now()}.flag`);
  const q = (s) => s.replaceAll("'", "''");
  const script =
    `$f = [System.IO.File]::Open('${q(file)}', 'Open', 'Read', 'Read'); [Console]::Out.WriteLine('held'); ` +
    `while (-not (Test-Path -LiteralPath '${q(flag)}')) { Start-Sleep -Milliseconds 50 }; $f.Close()`;
  const child = spawn("powershell", ["-NoProfile", "-NonInteractive", "-Command", script], {
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  let said = "";
  child.stdout.on("data", (b) => (said += b));
  child.stderr.on("data", (b) => (said += b));
  await waitFor(() => /held/.test(said) || child.exitCode !== null, 20_000, 50);
  if (!/held/.test(said)) {
    child.kill();
    throw new Error(`could not hold the catalog: ${brief(said, 200)}`);
  }
  return {
    pid: child.pid,
    async release() {
      writeFileSync(flag, "");
      for (let i = 0; i < 100 && child.exitCode === null; i += 1) await sleep(50);
      if (child.exitCode === null) child.kill();
      rmSync(flag, { force: true });
    },
  };
}

/** Wait until the app is done with a call's output: no run folder of the call is left (or what is left has stopped
 *  changing) and the library has stopped changing, for 2 s in a row. */
async function settled(state, foldersBefore, ms = 120_000) {
  const dir = projectDir(state.mainId);
  let last = "";
  let still = 0;
  const end = Date.now() + ms;
  while (Date.now() < end && still < 8) {
    const now = JSON.stringify([
      runFolders(state.mainId).filter((f) => !foldersBefore.has(f.rel)),
      filesUnder(path.join(dir, "library")).map((f) => `${f.rel}:${f.size}`),
    ]);
    still = now === last ? still + 1 : 0;
    last = now;
    await sleep(250);
  }
  return still >= 8;
}

/** Watch a run folder of `tool` for `name` while a call runs: the last time the output was written (ffmpeg's end),
 *  when the library's copy appeared, the most bytes the run folder and the library held together, and the least
 *  free space the project's drive had (its free space when the watch began is `freeAtStart`). */
function watchOutput(state, tool, name, libraryBefore) {
  const dir = projectDir(state.mainId);
  const libDir = path.join(dir, "library");
  const free = () => {
    const s = statfsSync(dir);
    return Number(s.bavail) * Number(s.bsize);
  };
  const w = {
    lastWrite: null,
    copyAt: null,
    copyBytes: 0,
    peakBytes: 0,
    outputBytes: 0,
    seenFolder: null,
    freeAtStart: free(),
    freeMin: Infinity,
    stop: false,
  };
  (async () => {
    while (!w.stop) {
      // Bytes by file identity: a copy renamed into library/ between two listings is the same file, counted once.
      const held = new Map();
      const count = (full) => {
        try {
          const s = statSync(full, { bigint: true });
          held.set(`${s.dev}:${s.ino}`, Number(s.size));
        } catch {
          /* gone while listed */
        }
      };
      for (const f of runFolders(state.mainId)) {
        if (!f.rel.startsWith(`internals/cache/${tool}/`)) continue;
        const out = f.files.find((x) => x.name === name);
        if (!out) continue;
        w.seenFolder = f.rel;
        try {
          const s = statSync(path.join(dir, f.rel, name));
          w.lastWrite = Math.max(w.lastWrite ?? 0, s.mtimeMs);
          w.outputBytes = s.size;
        } catch {
          /* gone */
        }
        const copy = f.files.find((x) => x.name === `${name}.library`);
        if (copy) {
          w.copyAt ??= Date.now();
          w.copyBytes = copy.size;
        }
        for (const x of f.files) count(path.join(dir, f.rel, x.name));
      }
      for (const f of filesUnder(libDir))
        if (!libraryBefore.has(f.rel)) count(path.join(libDir, f.rel));
      const total = [...held.values()].reduce((n, b) => n + b, 0);
      w.peakBytes = Math.max(w.peakBytes, total);
      try {
        w.freeMin = Math.min(w.freeMin, free());
      } catch {
        /* the drive could not be asked this time */
      }
      await sleep(25);
    }
  })();
  return w;
}

/** The common judgement of a media output a tool filed: reply, catalog row, the file, the disk, the panel.
 *  `foldersBefore` are the run folders the project held before the call (a text output's stays while it is open). */
async function judgeFiled(t, out, { name, ext, kind, minBytes, maxBytes, tool, foldersBefore }) {
  const p = out.payload ?? {};
  const text = out.text ?? "";
  t.check(
    `${name}: the reply is a success with a media_ref`,
    !out.isError && p.ok === true && /^media_[0-9a-f]{12}$/.test(String(p.media_ref)),
    brief(text, 300),
  );
  t.check(`${name}: the reply names no path on this PC`, !PATH_IN_TEXT.test(text), pathHit(text));
  t.check(`${name}: no "refusing to read" anywhere in the reply`, !/refusing to read/i.test(text));
  const ref = String(p.media_ref ?? "");
  const dir = projectDir(t.state.mainId);
  const row = rowsOf(t.state.mainId).find((r) => r.id === ref);
  const file = path.join(dir, "library", `${ref}${ext}`);
  const size = existsSync(file) ? statSync(file).size : -1;
  t.check(
    `${name}: its catalog row is library/${ref}${ext}, ${kind}, with its size`,
    row?.path === `library/${ref}${ext}` &&
      row?.kind === kind &&
      row?.size_bytes === size &&
      row?.source?.added_by === tool,
    brief(row),
  );
  t.check(
    `${name}: the library file is ${minBytes ? `over ${mb(minBytes)}` : `under ${mb(maxBytes)}`}`,
    size > 0 && (!minBytes || size > minBytes) && (!maxBytes || size < maxBytes),
    mb(size),
  );
  const hash = size > 0 ? await sha256(file) : "";
  t.check(
    `${name}: the file's sha256 is its id`,
    hash.slice(0, 12) === ref.slice("media_".length),
    hash.slice(0, 16),
  );
  const same = filesUnder(dir).filter((f) => f.size === size);
  t.check(
    `${name}: on the disk once (no other file of its size anywhere in the project)`,
    same.length === 1,
    brief(same.map((f) => f.rel)),
  );
  const left = runFolders(t.state.mainId).filter((f) => !foldersBefore?.has(f.rel));
  t.check(`${name}: the call's own output folder is gone`, left.length === 0, brief(left));
  const temps = filesUnder(dir).filter((f) => /\.library$/.test(f.rel));
  t.check(`${name}: no copy left half-way (.library)`, temps.length === 0, brief(temps));
  return { ref, file, size, row, mtimeMs: size > 0 ? statSync(file).mtimeMs : null };
}

const scenarios = [
  {
    name: "join-big",
    what: "run_ffmpeg joins three clips into an 18 s H.264 film of about 180 MB: filed by reference, shown in the library",
    async run(t) {
      const libBefore = new Set(
        filesUnder(path.join(projectDir(t.state.mainId), "library")).map((f) => f.rel),
      );
      const w = watchOutput(t.state, "ffmpeg", "joined long.mp4", libBefore);
      const foldersBefore = runFolderSet(t.state);
      const sent = Date.now();
      const out = await t.call("run_ffmpeg", {
        inputs: t.state.parts,
        output_name: "joined long.mp4",
        args: joinArgs(3, [...CBR, "-c:a", "aac"]),
      });
      const replied = Date.now();
      w.stop = true;
      const filed = await judgeFiled(t, out, {
        name: "joined long.mp4",
        ext: ".mp4",
        kind: "video",
        minBytes: MIB64,
        tool: "run_ffmpeg",
        foldersBefore,
      });
      t.check(
        "the reply says 18 s of 640x360 video with sound",
        Math.abs(Number(out.payload?.duration_s) - 18) < 0.5 &&
          out.payload?.video?.width === 640 &&
          !!out.payload?.audio,
        brief(out.payload),
      );
      const ended = w.lastWrite ?? filed.mtimeMs;
      if (ended) {
        const ms = replied - ended;
        t.time(
          "run_ffmpeg over MCP: ffmpeg's end to the media_ref reply, a 180 MB join (dev build)",
          ms,
        );
        t.note(
          `ffmpeg ran ${((ended - sent) / 1000).toFixed(1)} s; its end to the reply ${(ms / 1000).toFixed(2)} s for ${mb(filed.size)}; the run folder and the library held ${mb(w.peakBytes)} at most (${(w.peakBytes / Math.max(1, filed.size)).toFixed(2)}x the film)`,
        );
      }
      t.state.big = filed;
      const tile = await waitTile(t.app.d, ["joined long.mp4", `${filed.ref}.mp4`]);
      t.check("the library panel shows the film", !!tile.hit, brief(tile.titles));
      t.knownBug(
        BUG_STORED_NAME,
        "the library panel shows it as joined long.mp4",
        tile.hit === "joined long.mp4",
        tile.hit,
      );
    },
  },
  {
    name: "place-and-play",
    what: "add_clips places the film by its media_ref, and the stage plays it: red, then green, then blue",
    async run(t) {
      const ref = t.state.big?.ref;
      if (!ref) throw new Error("join-big did not file a film");
      const out = await t.call("add_clips", { entries: [{ media_ref: ref, timeline_in: 0 }] });
      t.check(
        "add_clips answers success",
        !out.isError && out.payload?.ok !== false,
        brief(out.text, 300),
      );
      const tl = await savedTimeline(t.app, t.state.mainId);
      const clip = clipsOf(tl).find((c) => c.media_ref === ref && (c.kind ?? "video") === "video");
      t.check(
        "the saved timeline holds a clip of the film, by its media_ref (no path)",
        !!clip && !PATH_IN_TEXT.test(JSON.stringify(clip)),
        brief(clip),
      );
      const d = t.app.d;
      for (const [fraction, colour] of [
        [0.15, "red"],
        [0.5, "green"],
        [0.85, "blue"],
      ]) {
        const s0 = performance.now();
        await clickTransport(d, fraction);
        const seen = await waitStage(d, colour);
        t.check(
          `a seek to ${Math.round(fraction * 100)} % shows ${colour}`,
          seen === colour,
          `${seen} at ${await playhead(d)} s`,
        );
        if (seen === colour)
          t.time(
            "preview: a seek in the 180 MB film to its new picture (MCP lane, dev build)",
            performance.now() - s0,
          );
      }
      await clickTransport(d, 0.3);
      await waitStage(d, "red");
      const before = await playhead(d);
      await d.clickText("play", { sel: "button" });
      await sleep(2500);
      const after = await playhead(d);
      const colourPlaying = await stageColour(d);
      await d.clickText("pause", { sel: "button" }).catch(() => {});
      t.check(
        "Play moves the playhead and the picture follows it",
        after > before + 1 &&
          colourPlaying !== "no canvas" &&
          !/^other|black|error/.test(colourPlaying),
        `${before} s -> ${after} s, ${colourPlaying}`,
      );
    },
  },
  {
    name: "join-small",
    what: "a small join (under 64 MiB) is filed as before, and the wait after ffmpeg is timed",
    async run(t) {
      const libBefore = new Set(
        filesUnder(path.join(projectDir(t.state.mainId), "library")).map((f) => f.rel),
      );
      const w = watchOutput(t.state, "ffmpeg", "joined short.mp4", libBefore);
      const foldersBefore = runFolderSet(t.state);
      const out = await t.call("run_ffmpeg", {
        inputs: t.state.parts,
        output_name: "joined short.mp4",
        args: joinArgs(3, ["-c:v", "libx264", "-preset", "ultrafast", "-c:a", "aac"]),
      });
      const replied = Date.now();
      w.stop = true;
      const filed = await judgeFiled(t, out, {
        name: "joined short.mp4",
        ext: ".mp4",
        kind: "video",
        maxBytes: MIB64,
        tool: "run_ffmpeg",
        foldersBefore,
      });
      const keys = Object.keys(out.payload ?? {})
        .sort()
        .join(",");
      t.check(
        "the reply has the same fields as the large join's",
        keys === "audio,duration_s,filename,kind,media_ref,ok,video",
        keys,
      );
      const ended = w.lastWrite ?? filed.mtimeMs;
      if (ended)
        t.time(
          "run_ffmpeg over MCP: ffmpeg's end to the media_ref reply, a small join (dev build)",
          replied - ended,
        );
      t.state.small = filed;
    },
  },
  {
    name: "join-again",
    what: "the same join run again: one row and one file, the same media_ref",
    async run(t) {
      const before = rowsOf(t.state.mainId).length;
      const foldersBefore = runFolderSet(t.state);
      const out = await t.call("run_ffmpeg", {
        inputs: t.state.parts,
        output_name: "joined long.mp4",
        args: joinArgs(3, [...CBR, "-c:a", "aac"]),
      });
      const ref = String(out.payload?.media_ref ?? "");
      if (ref !== t.state.big?.ref) {
        t.note(
          `the second join wrote other bytes (${ref} vs ${t.state.big?.ref}): x264 is not bit-exact here, so this is a second film, judged as one`,
        );
        await judgeFiled(t, out, {
          name: "joined long.mp4 (again)",
          ext: ".mp4",
          kind: "video",
          minBytes: MIB64,
          tool: "run_ffmpeg",
          foldersBefore,
        });
        return;
      }
      t.check(
        "the reply names the film already in the library",
        !out.isError && out.payload?.ok === true,
        brief(out.text, 200),
      );
      t.check(
        "no second row",
        rowsOf(t.state.mainId).length === before,
        `${before} -> ${rowsOf(t.state.mainId).length}`,
      );
      const size = t.state.big.size;
      const same = filesUnder(projectDir(t.state.mainId)).filter((f) => f.size === size);
      t.check(
        "the film is still on the disk once",
        same.length === 1,
        brief(same.map((f) => f.rel)),
      );
      t.check(
        "no output folder left",
        runFolders(t.state.mainId).filter((f) => !foldersBefore.has(f.rel)).length === 0,
        brief(runFolders(t.state.mainId)),
      );
    },
  },
  {
    name: "join-1-5gb",
    what: "a 1.5 GB join (raw video): filed by reference; how long after ffmpeg and how much disk while it is filed",
    async run(t) {
      const libBefore = new Set(
        filesUnder(path.join(projectDir(t.state.mainId), "library")).map((f) => f.rel),
      );
      const w = watchOutput(t.state, "ffmpeg", "joined raw.mov", libBefore);
      const foldersBefore = runFolderSet(t.state);
      const sent = Date.now();
      const out = await t.call("run_ffmpeg", {
        inputs: t.state.parts,
        output_name: "joined raw.mov",
        args: joinArgs(3, RAW, "scale=1600:900"),
      });
      const replied = Date.now();
      w.stop = true;
      const filed = await judgeFiled(t, out, {
        name: "joined raw.mov",
        ext: ".mov",
        kind: "video",
        minBytes: 1_000_000_000,
        tool: "run_ffmpeg",
        foldersBefore,
      });
      const ended = w.lastWrite ?? filed.mtimeMs;
      if (ended) {
        t.time(
          "run_ffmpeg over MCP: ffmpeg's end to the media_ref reply, a 1.5 GB join (dev build)",
          replied - ended,
        );
        t.note(
          `ffmpeg ran ${((ended - sent) / 1000).toFixed(1)} s; its end to the reply ${((replied - ended) / 1000).toFixed(2)} s for ${mb(filed.size)}; the copy for the library appeared ${w.copyAt ? `${((w.copyAt - ended) / 1000).toFixed(2)} s after ffmpeg's end` : "unseen"}; the run folder and the library held ${mb(w.peakBytes)} at most (${(w.peakBytes / Math.max(1, filed.size)).toFixed(2)}x the film); the drive's free space fell by ${mb(w.freeAtStart - w.freeMin)} at the least (${((w.freeAtStart - w.freeMin) / Math.max(1, filed.size)).toFixed(2)}x the film)`,
        );
      }
      t.state.peak15 = {
        film: filed.size,
        peakBytes: w.peakBytes,
        freeDrop: w.freeAtStart - w.freeMin,
        ffmpegMs: ended ? ended - sent : null,
        filingMs: ended ? replied - ended : null,
      };
      // Sampled every 25 ms while the call ran: ffmpeg's output in its run folder plus anything new in library/. The
      // copy for the library is made beside the output, so twice the film is expected while it is filed (#62's named
      // residual 3); more would be a third copy somewhere. Once filed, judgeFiled saw it on the disk once.
      t.check(
        "while it was filed, the project held the film at most twice (the output and its copy: residual 3)",
        filed.size > 0 && w.peakBytes > 0 && w.peakBytes <= filed.size * 2.05,
        `${mb(w.peakBytes)} at most for a ${mb(filed.size)} film (${(w.peakBytes / Math.max(1, filed.size)).toFixed(2)}x)`,
      );
      t.state.raw = filed;
    },
  },
  {
    name: "text-output",
    what: "a join's metadata written as text: an output_ref (no path) that read_file opens",
    async run(t) {
      const out = await t.call("run_ffmpeg", {
        inputs: [t.state.parts[0]],
        output_name: "metadata.txt",
        args: ["-i", "{in0}", "-f", "ffmetadata", "{out}"],
      });
      const p = out.payload ?? {};
      t.check(
        "the reply is a success with an output_ref and no media_ref",
        p.ok === true && typeof p.output_ref === "string" && !p.media_ref,
        brief(out.text, 300),
      );
      t.check(
        "the output_ref names no path on this PC",
        !PATH_IN_TEXT.test(String(p.output_ref)),
        p.output_ref,
      );
      const read = await t.call("read_file", { path_or_key: p.output_ref });
      t.check(
        "read_file opens it and reads ffmpeg's metadata",
        read.payload?.ok === true && /;FFMETADATA1/.test(String(read.payload?.content)),
        brief(read.text, 200),
      );
      t.check(
        "no library row for text",
        !rowsOf(t.state.mainId).some((r) => /metadata\.txt/.test(String(r.filename))),
      );
      // Read again later in the session (reopen does, before it closes the project and after it opens it again).
      t.state.textRef = p.output_ref;
      t.state.textFolder = runFolders(t.state.mainId).find((f) =>
        f.files.some((x) => x.name === "metadata.txt"),
      )?.rel;
      t.check(
        "its run folder stays while the project is open: the output_ref reads it",
        !!t.state.textFolder,
      );
    },
  },
  {
    name: "folder",
    what: "import_media of a folder that holds a 90 MB video and a short one: both linked in place, nothing copied",
    async run(t) {
      const out = await t.call("import_media", { source: { path: t.state.footage.folder } });
      const p = out.payload ?? {};
      const names = (p.imported ?? []).map((e) => e.filename).sort();
      t.check(
        "both files are imported, none failed",
        p.ok === true && names.join(",") === "long take.mp4,short.mp4" && !p.failed,
        brief(out.text, 400),
      );
      t.check(
        "the reply names no path on this PC",
        !PATH_IN_TEXT.test(out.text),
        pathHit(out.text),
      );
      const big = t.state.footage.longTake;
      const size = statSync(big).size;
      const row = rowsOf(t.state.mainId).find((r) => r.filename === "long take.mp4");
      t.check(
        "the long take's row links the file where it lies, with its size",
        row?.external === true &&
          path.resolve(row.path) === path.resolve(big) &&
          row.size_bytes === size,
        brief(row),
      );
      t.check(
        "its id is the file's sha256",
        row?.id === `media_${(await sha256(big)).slice(0, 12)}`,
        row?.id,
      );
      const copies = filesUnder(projectDir(t.state.mainId)).filter((f) => f.size === size);
      t.check(
        "the project holds no copy of it (its bytes are on the disk once)",
        copies.length === 0,
        brief(copies),
      );
      t.check("the video is over 64 MiB", size > MIB64, mb(size));
      const tile = await waitTile(t.app.d, ["long take.mp4"]);
      t.check(
        "the library panel shows long take.mp4",
        tile.hit === "long take.mp4",
        brief(tile.titles),
      );
      t.state.longTakeRef = row?.id;
    },
  },
  {
    name: "crop",
    what: "crop_image of a 7000x4000 noise picture into an 80 MB PNG: filed by reference",
    async run(t) {
      const imp = await t.call("import_media", { source: { path: t.state.footage.noise } });
      const src = imp.payload?.media_ref;
      if (!src) throw new Error(`the picture did not import: ${brief(imp.text, 300)}`);
      const foldersBefore = runFolderSet(t.state);
      const out = await t.call("crop_image", {
        media_ref: src,
        bbox: { x: 40, y: 30, w: 6900, h: 3900 },
      });
      const filed = await judgeFiled(t, out, {
        name: "the crop",
        ext: ".png",
        kind: "image",
        minBytes: MIB64,
        tool: "crop_image",
        foldersBefore,
      });
      t.check(
        "the crop is 6900x3900",
        out.payload?.size?.w === 6900 && out.payload?.size?.h === 3900,
        brief(out.payload?.size),
      );
      const exe = ffmpegExe();
      const probe = spawnSync(
        path.join(path.dirname(exe), path.basename(exe).replace("ffmpeg", "ffprobe")),
        ["-v", "error", "-show_entries", "stream=width,height", "-of", "csv=p=0", filed.file],
        { encoding: "utf8" },
      );
      t.check(
        "the delivered PNG decodes at 6900x3900",
        String(probe.stdout ?? "").trim() === "6900,3900",
        String(probe.stdout ?? "").trim() || String(probe.stderr ?? probe.error ?? ""),
      );
    },
  },
  {
    name: "clip-video",
    what: "clip_video over MCP: withdrawn, so refused by name (its code is checked by the real-ffmpeg smoke test)",
    async run(t) {
      const ref = t.state.longTakeRef ?? t.state.parts[0];
      const out = await t.call("clip_video", {
        media_ref: ref,
        start_s: 0,
        end_s: 8,
        output_name: "long cut.mp4",
      });
      t.check(
        "clip_video is refused, not run",
        out.isError || out.payload?.ok === false,
        brief(out.text, 300),
      );
      t.check(
        "no cut was filed",
        !rowsOf(t.state.mainId).some((r) => r.filename === "long cut.mp4"),
      );
      t.note(`clip_video answered: ${brief(out.text, 300)}`);
    },
  },
  {
    name: "download",
    what: "download_video of a 90 MB video from a file server on this PC: filed by reference",
    async run(t) {
      const url = `${t.state.files.url}/long-take.mp4`;
      if (!/^http:\/\/127\.0\.0\.1:\d+\//.test(url))
        throw new Error("only a loopback download is allowed here");
      const libBefore = new Set(
        filesUnder(path.join(projectDir(t.state.mainId), "library")).map((f) => f.rel),
      );
      const w = watchOutput(t.state, "downloads", "downloaded take.mp4", libBefore);
      const foldersBefore = runFolderSet(t.state);
      await t.ensureOurs();
      const t0 = performance.now();
      const out = await rawCall(t.state, "qa-download", "download_video", {
        url,
        output_name: "downloaded take.mp4",
        with_audio: true,
      });
      w.stop = true;
      t.result.calls.push({
        tool: "download_video",
        args: { url, output_name: "downloaded take.mp4", with_audio: true },
        reply: out.payload ?? out.text,
        ms: Math.round(performance.now() - t0),
      });
      const filed = await judgeFiled(t, out, {
        name: "downloaded take.mp4",
        ext: ".mp4",
        kind: "video",
        minBytes: MIB64,
        tool: "download_video",
        foldersBefore,
      });
      const served = t.state.footage.webFile;
      t.check(
        "the download is the served file, byte for byte",
        filed.size === statSync(served).size &&
          (await sha256(served)).slice(0, 12) === filed.ref.slice(6),
        mb(filed.size),
      );
      t.check(
        "its row is the downloaded take, a new film",
        filed.row?.filename === "downloaded take.mp4" && !filed.row?.external,
        brief(filed.row),
      );
      t.check(
        "only this PC's file server was asked",
        t.state.files.seen.length > 0 && t.state.files.seen.every((l) => /127\.0\.0\.1$/.test(l)),
        brief(t.state.files.seen),
      );
    },
  },
  {
    name: "catalog-fail",
    what: "another program holds the catalog while a finished 180 MB join and a 90 MB download are filed: each is kept whole in its run folder, the agent is told why with no path; run again, each is filed",
    async run(t) {
      const dir = projectDir(t.state.mainId);
      const rows = rowsOf(t.state.mainId).length;
      const libBefore = new Set(filesUnder(path.join(dir, "library")).map((f) => f.rel));
      const foldersBefore = runFolderSet(t.state);
      const url = `${t.state.files.url}/long-take-2.mp4`;
      if (!/^http:\/\/127\.0\.0\.1:\d+\//.test(url))
        throw new Error("only a loopback download is allowed here");
      // Bytes the library does not hold yet (the join's negative, another take), so filing must write the catalog. The
      // footage is solid colours, so a flip would not do: it leaves the bytes as they were.
      const join = {
        inputs: t.state.parts,
        output_name: "joined kept.mp4",
        args: joinArgs(3, [...CBR, "-c:a", "aac"], "negate"),
      };
      const download = { url, output_name: "downloaded kept.mp4", with_audio: true };
      await t.ensureOurs();
      const hold = await holdCatalog(t.state);
      t.note(
        `the catalog is held open by another program (pid ${hold.pid}): it reads, it cannot be replaced`,
      );
      let joined;
      let downloaded;
      try {
        joined = await t.call("run_ffmpeg", join);
        await t.ensureOurs();
        const t0 = performance.now();
        downloaded = await rawCall(t.state, "qa-download-kept", "download_video", download);
        t.result.calls.push({
          tool: "download_video",
          args: download,
          reply: downloaded.payload ?? downloaded.text,
          ms: Math.round(performance.now() - t0),
        });
        // What the person sees in the app while an outside agent's call fails (MCP lane: the agent is told).
        await t.app.d.screenshot(path.join(runDir, "catalog-fail-app.png")).catch(() => {});
      } finally {
        await hold.release();
      }
      const kept = runFolders(t.state.mainId).filter((f) => !foldersBefore.has(f.rel));
      const cases = [
        ["the join", joined, "ffmpeg", "joined kept.mp4"],
        ["the download", downloaded, "downloads", "downloaded kept.mp4"],
      ];
      for (const [what, out, tool, name] of cases) {
        const text = String(out?.text ?? "");
        t.note(`${what}: the agent was told: ${brief(text, 400)}`);
        t.check(
          `${what}: the reply is a failure with no media_ref`,
          (out?.isError || out?.payload?.ok === false) && !out?.payload?.media_ref,
          brief(text, 200),
        );
        t.check(
          `${what}: it says the output was made, that filing it failed and why, and that it has no media_ref`,
          text.includes(`'${name}' was made, but adding it to the library failed: `) &&
            /It has no media_ref/.test(text),
          brief(text, 300),
        );
        t.check(
          `${what}: the reply names no path on this PC`,
          !PATH_IN_TEXT.test(text),
          pathHit(text),
        );
        const folder = kept.find(
          (f) =>
            f.rel.startsWith(`internals/cache/${tool}/`) && f.files.some((x) => x.name === name),
        );
        t.check(
          `${what}: the output is kept in its run folder, alone (no copy beside it)`,
          folder?.files.length === 1 && folder.files[0].size > MIB64,
          brief(folder ?? kept),
        );
        t.state.keptFolders = [...(t.state.keptFolders ?? []), ...(folder ? [folder.rel] : [])];
        if (tool === "downloads" && folder) {
          const served = t.state.footage.webFile2;
          t.check(
            "the kept download is the served file, byte for byte",
            (await sha256(path.join(dir, folder.rel, name))) === (await sha256(served)),
          );
        }
      }
      t.check("nothing else was left: those two run folders only", kept.length === 2, brief(kept));
      t.check(
        "no row was added, and the catalog is whole",
        rowsOf(t.state.mainId).length === rows &&
          !rowsOf(t.state.mainId).some((r) => /kept\.mp4$/.test(String(r.filename))),
        `${rows} -> ${rowsOf(t.state.mainId).length}`,
      );
      const newLib = filesUnder(path.join(dir, "library")).filter((f) => !libBefore.has(f.rel));
      t.check("nothing was added to library/", newLib.length === 0, brief(newLib));
      const temps = filesUnder(path.join(dir, "internals")).filter((f) =>
        /^library\.tmp-/.test(f.rel),
      );
      t.note(
        `the catalog's temporary files left in internals/: ${temps.length ? brief(temps) : "none"}`,
      );
      t.state.catalogTemps = temps.map((f) => f.rel);

      // Run again, as the agent was told: each is filed now. The join's bytes are the kept file's (its id is that
      // file's sha256), so what was kept was the whole film.
      const keptJoin = (t.state.keptFolders ?? []).find((rel) => rel.includes("/ffmpeg/"));
      const keptHash = keptJoin ? await sha256(path.join(dir, keptJoin, "joined kept.mp4")) : "";
      const again = await t.call("run_ffmpeg", join);
      t.check(
        "run again, the join is filed, and it is the very film that was kept",
        /^media_[0-9a-f]{12}$/.test(String(again.payload?.media_ref)) &&
          String(again.payload?.media_ref).slice(6) === keptHash.slice(0, 12),
        `${brief(again.text, 160)}; kept ${keptHash.slice(0, 12)}`,
      );
      await t.ensureOurs();
      const againDown = await rawCall(t.state, "qa-download-again", "download_video", download);
      t.check(
        "run again, the download is filed",
        /^media_[0-9a-f]{12}$/.test(String(againDown.payload?.media_ref)),
        brief(againDown.text, 160),
      );
      const nowKept = runFolders(t.state.mainId)
        .filter((f) => !foldersBefore.has(f.rel))
        .map((f) => f.rel)
        .sort();
      t.check(
        "the kept run folders are still there, and the second runs left none (residual 2: nothing removes them)",
        JSON.stringify(nowKept) === JSON.stringify([...kept.map((f) => f.rel)].sort()),
        brief(nowKept),
      );
    },
  },
  {
    name: "fail-midway",
    what: "ffmpeg fails midway (a recording cut off part way, -xerror): the agent hears why; no row, nothing left",
    async run(t) {
      const imp = await t.call("import_media", { source: { path: t.state.footage.cutOff } });
      const src = imp.payload?.media_ref;
      if (!src) throw new Error(`the cut-off recording did not import: ${brief(imp.text, 300)}`);
      const rows = rowsOf(t.state.mainId).length;
      const lib = filesUnder(path.join(projectDir(t.state.mainId), "library")).length;
      const out = await t.call("run_ffmpeg", {
        inputs: [src],
        output_name: "fails midway.mp4",
        args: [
          "-xerror",
          "-i",
          "{in0}",
          "-c:v",
          "libx264",
          "-preset",
          "ultrafast",
          "-c:a",
          "aac",
          "{out}",
        ],
      });
      const p = out.payload ?? {};
      t.check(
        "the reply is a failure that says ffmpeg failed and gives its stderr",
        p.ok === false &&
          /ffmpeg failed \(code=/.test(String(p.error)) &&
          String(p.stderr_tail ?? "").length > 0,
        brief(out.text, 400),
      );
      t.check(
        "the reply names no path on this PC",
        !PATH_IN_TEXT.test(out.text),
        pathHit(out.text),
      );
      t.check("no row was added", rowsOf(t.state.mainId).length === rows);
      t.check(
        "no file was added to library/",
        filesUnder(path.join(projectDir(t.state.mainId), "library")).length === lib,
      );
      const left = runFolders(t.state.mainId).filter((f) =>
        f.files.some((x) => /fails midway/.test(x.name)),
      );
      t.check("nothing of the half-written output is left", left.length === 0, brief(left));
    },
  },
  {
    name: "no-output",
    what: "ffmpeg exits 0 and writes nothing at {out}: the agent hears it; no row, nothing left",
    async run(t) {
      const rows = rowsOf(t.state.mainId).length;
      const out = await t.call("run_ffmpeg", {
        inputs: [t.state.parts[0]],
        output_name: "never written.mp4",
        args: ["-i", "{in0}", "-t", "1", "-metadata", "title={out}", "-f", "null", "-"],
      });
      const p = out.payload ?? {};
      t.check(
        "the reply is a failure (no output)",
        p.ok === false && /ffmpeg failed \(code=0\)/.test(String(p.error)),
        brief(out.text, 300),
      );
      t.check("no row was added", rowsOf(t.state.mainId).length === rows);
      const left = runFolders(t.state.mainId).filter(
        (f) => /\/ffmpeg\//.test(f.rel) && f.files.length === 0,
      );
      t.check("no empty output folder is left", left.length === 0, brief(left));
    },
  },
  {
    name: "cancel-encoding",
    what: "a client cancels while ffmpeg is still writing the join: no row, and nothing of it is left",
    async run(t) {
      const name = "cancelled while encoding.mp4";
      const rows = rowsOf(t.state.mainId).length;
      await t.ensureOurs();
      const pending = rawCall(t.state, "qa-cancel-encoding", "run_ffmpeg", {
        inputs: t.state.parts,
        output_name: name,
        args: ["-re", ...joinArgs(3, [...CBR, "-c:a", "aac"])],
      });
      const growing = await waitFor(() => {
        const f = runFolders(t.state.mainId)
          .flatMap((r) => r.files.map((x) => ({ ...x, rel: r.rel })))
          .find((x) => x.name === name);
        return f && f.size > 2_000_000 ? f : null;
      }, 30_000);
      t.check(
        "ffmpeg is writing the join (its output is growing in a folder of its own)",
        !!growing,
        brief(growing),
      );
      const c0 = performance.now();
      await cancelCall(t.state, "qa-cancel-encoding");
      const out = await pending;
      t.check(
        "the cancelled call answers at once that it was cancelled",
        /cancelled/i.test(out.text) && performance.now() - c0 < 5000,
        `${brief(out.text, 200)} after ${Math.round(performance.now() - c0)} ms`,
      );
      const gone = await waitFor(
        () =>
          runFolders(t.state.mainId).some((r) => r.files.some((x) => x.name === name))
            ? null
            : true,
        20_000,
      );
      t.check(
        "ffmpeg is stopped and its folder removed",
        !!gone,
        brief(runFolders(t.state.mainId)),
      );
      await sleep(1500);
      t.check("no row was added", rowsOf(t.state.mainId).length === rows);
    },
  },
  {
    name: "cancel-filing",
    what: "a client cancels after ffmpeg finished, while the 1.5 GB output is being filed: no row, and nothing left",
    async run(t) {
      const name = "cancelled while filed.mov";
      const rows = rowsOf(t.state.mainId).length;
      const libBefore = new Set(
        filesUnder(path.join(projectDir(t.state.mainId), "library")).map((f) => f.rel),
      );
      const foldersBefore = runFolderSet(t.state);
      const w = watchOutput(t.state, "ffmpeg", name, libBefore);
      await t.ensureOurs();
      const pending = rawCall(t.state, "qa-cancel-filing", "run_ffmpeg", {
        inputs: t.state.parts,
        output_name: name,
        // A film the library does not hold (solid colours: a flip would give joined raw.mov's bytes again).
        args: joinArgs(3, RAW, "scale=1600:900,negate"),
      });
      // ffmpeg has finished and the app is copying the 1.5 GB output for the library (the copy is growing beside it).
      const copying = await waitFor(() => w.copyAt, 120_000, 10);
      t.check("ffmpeg finished and the app began filing the output (its copy appeared)", !!copying);
      await cancelCall(t.state, "qa-cancel-filing");
      const cancelledAt = Date.now();
      const copiedThen = w.copyBytes;
      const out = await pending;
      t.check(
        "the cancelled call answers that it was cancelled",
        /cancelled/i.test(out.text),
        brief(out.text, 200),
      );
      const calm = await settled(t.state, foldersBefore);
      // The app answers the cancel at once, but removes the cancelled output's run folder by itself only once the copy
      // it was making for the library is done: 2.1 to 2.6 s after the copy appeared, in the real app on 4 Dec 2026.
      // settled() cannot see that coming (Windows lists the copy at its full size from the start, so nothing it lists
      // changes meanwhile), so the row waits for the folder to go and fails only if it is still there 10 s later
      // (art-daddy/backlog#459).
      const leftNow = () => runFolders(t.state.mainId).filter((r) => !foldersBefore.has(r.rel));
      const goneAt = await waitFor(() => (leftNow().length === 0 ? Date.now() : null), 10_000, 250);
      w.stop = true;
      t.note(
        `the cancel left ${copying ? `${((cancelledAt - copying) / 1000).toFixed(2)} s after the copy appeared (listed at ${mb(copiedThen)}: Windows sizes a copy in full as it begins)` : "with no copy seen"}; settled ${calm ? "yes" : "no (2 min)"}; ${goneAt ? `no run folder of it was left ${((goneAt - cancelledAt) / 1000).toFixed(1)} s after the cancel` : "its run folder was still there after the 10 s wait"}`,
      );
      const late = rowsOf(t.state.mainId).length > rows;
      if (late)
        t.note(
          "the cancel came after the row was written: the hand-over finished first, so this run says nothing about a cancel during it",
        );
      t.check("no row was added", !late, `${rows} -> ${rowsOf(t.state.mainId).length}`);
      const newLib = filesUnder(path.join(projectDir(t.state.mainId), "library")).filter(
        (f) => !libBefore.has(f.rel),
      );
      t.check("no file was added to library/", newLib.length === 0, brief(newLib));
      const left = leftNow();
      t.state.cancelLeft = left;
      t.check(
        "nothing of the output is left in the project, before any close (waited up to 10 s: the app answers the cancel at once and removes the run folder itself once its copy for the library is done)",
        left.length === 0,
        brief(left),
      );
    },
  },
  {
    name: "close-filing",
    what: "File > Close Project after ffmpeg finished, while a 1.5 GB output is being filed: no row, nothing left, and the project opens again",
    async run(t) {
      const name = "closed while filed.mov";
      const d = t.app.d;
      const rows = rowsOf(t.state.mainId).length;
      const libBefore = new Set(
        filesUnder(path.join(projectDir(t.state.mainId), "library")).map((f) => f.rel),
      );
      const foldersBefore = runFolderSet(t.state);
      const w = watchOutput(t.state, "ffmpeg", name, libBefore);
      await t.ensureOurs();
      const pending = rawCall(t.state, "qa-close-filing", "run_ffmpeg", {
        inputs: t.state.parts,
        output_name: name,
        args: joinArgs(3, RAW, "scale=1600:900,drawbox=x=0:y=0:w=200:h=200:color=white:t=fill"),
      });
      // ffmpeg has finished and the app is copying the output for the library: the person closes the project now.
      const copying = await waitFor(() => w.copyAt, 120_000, 10);
      t.check("ffmpeg finished and the app began filing the output (its copy appeared)", !!copying);
      const c0 = performance.now();
      const closeAt = Date.now();
      await openMenu(d, "File", "Close Project");
      const closed = await d
        .waitFor("!location.pathname.startsWith('/p/')", 60_000)
        .then(() => true)
        .catch(() => false);
      t.check("the project closes", closed);
      if (closed)
        t.time(
          "project: File > Close Project while a 1.5 GB output is filed, to the start screen (MCP lane, dev build)",
          performance.now() - c0,
        );
      const out = await pending;
      t.note(
        `the close began ${((closeAt - copying) / 1000).toFixed(2)} s after the copy appeared; the agent was told: ${brief(out.text, 300)}`,
      );
      t.check(
        "the agent is not told the output was filed",
        !(out.payload?.ok === true && out.payload?.media_ref),
        brief(out.text, 200),
      );
      const calm = await settled(t.state, foldersBefore);
      w.stop = true;
      t.note(`settled ${calm ? "yes" : "no (2 min)"}`);
      t.check(
        "no row was added",
        rowsOf(t.state.mainId).length === rows,
        `${rows} -> ${rowsOf(t.state.mainId).length}`,
      );
      const newLib = filesUnder(path.join(projectDir(t.state.mainId), "library")).filter(
        (f) => !libBefore.has(f.rel),
      );
      t.check("no file was added to library/", newLib.length === 0, brief(newLib));
      const left = runFolders(t.state.mainId).filter((r) => !foldersBefore.has(r.rel));
      t.check("nothing of the output is left in the project", left.length === 0, brief(left));
      await t.openMain();
      const opened = await d
        .waitFor("!!document.querySelector('[data-track-id]')", 120_000)
        .then(() => true)
        .catch(() => false);
      t.check(
        "the project opens again with its library as it was",
        opened &&
          rowsOf(t.state.mainId).length === rows &&
          !!t.state.big &&
          existsSync(t.state.big.file),
        `${rowsOf(t.state.mainId).length} rows`,
      );
    },
  },
  {
    name: "reopen",
    what: "File > Close Project, then open it again: the film is still there and plays; no run folder is swept or added, the text output still reads, library/ matches its rows",
    async run(t) {
      const d = t.app.d;
      const dir = projectDir(t.state.mainId);
      if (t.state.textRef) {
        const again = await t.call("read_file", { path_or_key: t.state.textRef });
        t.check(
          "the text output still reads by its output_ref, many calls later in the session",
          again.payload?.ok === true && /;FFMETADATA1/.test(String(again.payload?.content)),
          brief(again.text, 200),
        );
      }
      const beforeClose = runFolders(t.state.mainId)
        .map((f) => f.rel)
        .sort();
      await openMenu(d, "File", "Close Project");
      await d.waitFor("!location.pathname.startsWith('/p/')", 30_000);
      await sleep(3000); // the close-time clean-ups run in the background
      const afterClose = runFolders(t.state.mainId);
      const t0 = performance.now();
      await t.openMain();
      await d.waitFor("!!document.querySelector('[data-track-id]')", 120_000);
      t.time(
        "project: reopen over MCP to the editor (MCP lane, dev build)",
        performance.now() - t0,
      );
      const big = t.state.big;
      t.check(
        "the film's row is still in the catalog",
        rowsOf(t.state.mainId).some((r) => r.id === big?.ref),
      );
      t.check(
        "its file is still in library/, unchanged",
        !!big && existsSync(big.file) && statSync(big.file).size === big.size,
      );
      const tile = await waitTile(d, ["joined long.mp4", `${big?.ref}.mp4`]);
      t.check("the library panel shows it again", !!tile.hit, brief(tile.titles));
      await clickTransport(d, 0.5);
      const seen = await waitStage(d, "green", 60_000);
      t.check("the stage plays it again: green at the middle", seen === "green", seen);
      const afterOpen = runFolders(t.state.mainId)
        .map((f) => f.rel)
        .sort();
      t.check(
        "closing and opening the project neither removes nor adds a run folder (no sweep judges them)",
        JSON.stringify(afterOpen) === JSON.stringify(beforeClose) &&
          JSON.stringify(afterClose.map((f) => f.rel).sort()) === JSON.stringify(beforeClose),
        `${beforeClose.length} before, ${afterOpen.length} after: ${brief(afterOpen)}`,
      );
      const expected = new Set(
        [t.state.textFolder, ...(t.state.keptFolders ?? [])].filter(Boolean),
      );
      const unexpected = afterOpen.filter((rel) => !expected.has(rel));
      t.check(
        "the only run folders left are those #62 keeps: the text output's and those whose filing failed",
        unexpected.length === 0,
        brief(runFolders(t.state.mainId).filter((f) => unexpected.includes(f.rel))),
      );
      const rowsNow = rowsOf(t.state.mainId);
      const named = new Set(rowsNow.filter((r) => !r.external).map((r) => r.path));
      const libFiles = filesUnder(path.join(dir, "library")).map((f) => `library/${f.rel}`);
      const orphans = libFiles.filter((p) => !named.has(p));
      const dangling = [...named].filter((p) => !existsSync(path.join(dir, p)));
      t.check(
        "library/ holds exactly the files its rows name (no copy without a row, no row without its file)",
        orphans.length === 0 && dangling.length === 0,
        brief({ orphans, dangling }),
      );
      const halfCopies = filesUnder(dir).filter((f) => /\.library$/.test(f.rel));
      t.check(
        "no copy for the library (.library) is left anywhere",
        halfCopies.length === 0,
        brief(halfCopies),
      );
      const links = rowsNow.filter((r) => r.external);
      t.check(
        "the folder's links are still in place: external rows whose files are where they were",
        links.length >= 2 &&
          links.every((r) => existsSync(r.path) && statSync(r.path).size === r.size_bytes) &&
          rowsNow.some((r) => r.id === t.state.longTakeRef && r.external),
        brief(links.map((r) => [r.filename, r.external])),
      );
      if (t.state.textRef) {
        const later = await t.call("read_file", { path_or_key: t.state.textRef });
        t.check(
          "after the close and reopen, the text output still reads by its output_ref",
          later.payload?.ok === true && /;FFMETADATA1/.test(String(later.payload?.content)),
          brief(later.text, 200),
        );
      }
    },
  },
  {
    name: "play-raw",
    what: "add_clips places the 1.5 GB film after the 180 MB one, by its media_ref, and the stage plays it: red, then green, then blue",
    async run(t) {
      const ref = t.state.raw?.ref;
      const first = t.state.big?.ref;
      if (!ref || !first) throw new Error("join-1-5gb or join-big did not file a film");
      const before = await savedTimeline(t.app, t.state.mainId);
      const end = Math.max(
        0,
        ...clipsOf(before)
          .filter((c) => (c.kind ?? "video") === "video")
          .map((c) => Number(c.timeline_out) || 0),
      );
      const out = await t.call("add_clips", { entries: [{ media_ref: ref, timeline_in: end }] });
      t.check(
        "add_clips answers success",
        !out.isError && out.payload?.ok !== false,
        brief(out.text, 300),
      );
      const tl = await savedTimeline(t.app, t.state.mainId);
      const clip = clipsOf(tl).find((c) => c.media_ref === ref && (c.kind ?? "video") === "video");
      t.check(
        "the saved timeline holds the 1.5 GB film after the first one, by its media_ref",
        !!clip && Number(clip.timeline_in) === end && !PATH_IN_TEXT.test(JSON.stringify(clip)),
        brief(clip),
      );
      const total = Math.max(...clipsOf(tl).map((c) => Number(c.timeline_out) || 0));
      const d = t.app.d;
      // Fractions of the whole timeline that land in the second film's first, second and last thirds.
      const at = (share) => (end + (total - end) * share) / Math.max(1, total);
      // No wait between add_clips and the first seek, on purpose: a seek made while the preview is still looking up
      // the new film's file must not be undone when the film arrives (art-daddy/backlog#458).
      for (const [share, colour] of [
        [0.15, "red"],
        [0.5, "green"],
        [0.85, "blue"],
      ]) {
        const s0 = performance.now();
        await clickTransport(d, at(share));
        const seen = await waitStage(d, colour, 120_000);
        t.check(
          `a seek to ${Math.round(share * 100)} % of the 1.5 GB film shows ${colour}`,
          seen === colour,
          `${seen} at ${await playhead(d)} s`,
        );
        if (seen === colour)
          t.time(
            "preview: a seek in the 1.5 GB raw film to its new picture (MCP lane, dev build)",
            performance.now() - s0,
          );
      }
    },
  },
  {
    name: "killed-filing",
    what: "the app is killed while a finished 1.5 GB output is copied for the library, started again: no row, nothing in library/; its run folder is left (residual 1) and nothing else, and no close removes it",
    async run(t) {
      const name = "killed while filed.mov";
      const dir = projectDir(t.state.mainId);
      const rows = rowsOf(t.state.mainId).length;
      const libBefore = new Set(filesUnder(path.join(dir, "library")).map((f) => f.rel));
      const foldersBefore = runFolderSet(t.state);
      const w = watchOutput(t.state, "ffmpeg", name, libBefore);
      await t.ensureOurs();
      rawCall(t.state, "qa-killed-filing", "run_ffmpeg", {
        inputs: t.state.parts,
        output_name: name,
        args: joinArgs(3, RAW, "scale=1600:900,drawbox=x=0:y=0:w=200:h=200:color=black:t=fill"),
      }).catch(() => {});
      const copying = await waitFor(() => w.copyAt, 120_000, 10);
      t.check("ffmpeg finished and the app began copying the output for the library", !!copying);
      t.app.kill();
      const killedAt = Date.now();
      for (let i = 0; i < 100 && t.app.running(); i += 1) await sleep(100);
      w.stop = true;
      t.check("the app is gone", !t.app.running());
      t.note(`killed ${((killedAt - copying) / 1000).toFixed(2)} s after the copy appeared`);
      await sleep(1500);
      const boot = await t.app.launch("after the kill while filing");
      t.note(`started again in ${boot.ms} ms`);
      await t.reconnect();
      await t.openMain();
      await t.app.d.waitFor("!!document.querySelector('[data-track-id]')", 120_000);
      t.check(
        "no row for the output",
        rowsOf(t.state.mainId).length === rows &&
          !rowsOf(t.state.mainId).some((r) => r.filename === name),
      );
      const newLib = filesUnder(path.join(dir, "library")).filter((f) => !libBefore.has(f.rel));
      t.check("nothing was added to library/", newLib.length === 0, brief(newLib));
      const left = runFolders(t.state.mainId).filter((r) => !foldersBefore.has(r.rel));
      t.note(`after the restart, left: ${brief(left)}`);
      t.check(
        "what is left is its own run folder only, with the output and at most a part-made copy beside it (residual 1)",
        left.length === 1 &&
          left[0].files.some((x) => x.name === name && x.size === w.outputBytes) &&
          left[0].files.every((x) => x.name === name || x.name === `${name}.library`),
        brief(left),
      );
      await openMenu(t.app.d, "File", "Close Project");
      await t.app.d.waitFor("!location.pathname.startsWith('/p/')", 30_000);
      await sleep(3000);
      const afterClose = runFolders(t.state.mainId).filter((r) => !foldersBefore.has(r.rel));
      t.check(
        "a close leaves it as it was (residual 1: nothing sweeps run folders), and adds nothing",
        JSON.stringify(afterClose.map(shapeOf)) === JSON.stringify(left.map(shapeOf)),
        brief(afterClose),
      );
      await t.openMain();
      await t.app.d.waitFor("!!document.querySelector('[data-track-id]')", 120_000);
      t.state.keptFolders = [...(t.state.keptFolders ?? []), ...left.map((f) => f.rel)];
    },
  },
  {
    name: "killed",
    what: "the app is killed during a join, started again: no row, nothing in library/; the half-written output's run folder is left (residual 1) and nothing else, and no close removes it",
    async run(t) {
      const name = "killed mid-join.mp4";
      const dir = projectDir(t.state.mainId);
      const rows = rowsOf(t.state.mainId).length;
      const libBefore = new Set(filesUnder(path.join(dir, "library")).map((f) => f.rel));
      const foldersBefore = runFolderSet(t.state);
      await t.ensureOurs();
      rawCall(t.state, "qa-killed", "run_ffmpeg", {
        inputs: t.state.parts,
        output_name: name,
        args: ["-re", ...joinArgs(3, [...CBR, "-c:a", "aac"])],
      }).catch(() => {});
      const growing = await waitFor(() => {
        const f = runFolders(t.state.mainId)
          .flatMap((r) => r.files)
          .find((x) => x.name === name);
        return f && f.size > 2_000_000 ? f : null;
      }, 30_000);
      t.check("ffmpeg is writing the join", !!growing, brief(growing));
      t.app.kill();
      for (let i = 0; i < 100 && t.app.running(); i += 1) await sleep(100);
      t.check("the app is gone", !t.app.running());
      await sleep(1500);
      const boot = await t.app.launch("after the kill");
      t.note(`started again in ${boot.ms} ms`);
      await t.reconnect();
      await t.openMain();
      await t.app.d.waitFor("!!document.querySelector('[data-track-id]')", 120_000);
      t.check(
        "no row for the killed join",
        rowsOf(t.state.mainId).length === rows &&
          !rowsOf(t.state.mainId).some((r) => r.filename === name),
      );
      const newLib = filesUnder(path.join(dir, "library")).filter((f) => !libBefore.has(f.rel));
      t.check("nothing was added to library/", newLib.length === 0, brief(newLib));
      const crashLeft = runFolders(t.state.mainId).filter((r) => !foldersBefore.has(r.rel));
      t.note(`after the restart, left: ${brief(crashLeft)}`);
      t.check(
        "what is left is the join's own run folder only, with the half-written join (residual 1)",
        crashLeft.length === 1 && crashLeft[0].files.every((x) => x.name === name),
        brief(crashLeft),
      );
      await openMenu(t.app.d, "File", "Close Project");
      await t.app.d.waitFor("!location.pathname.startsWith('/p/')", 30_000);
      await sleep(3000);
      const afterClose = runFolders(t.state.mainId).filter((r) => !foldersBefore.has(r.rel));
      t.check(
        "a close leaves it as it was (residual 1: nothing sweeps run folders), and adds nothing",
        JSON.stringify(afterClose.map(shapeOf)) === JSON.stringify(crashLeft.map(shapeOf)),
        brief(afterClose),
      );
      await t.openMain();
      await t.app.d.waitFor("!!document.querySelector('[data-track-id]')", 120_000);
      t.state.keptFolders = [...(t.state.keptFolders ?? []), ...crashLeft.map((f) => f.rel)];
    },
  },
];

async function waitFor(fn, ms, every = 100) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await fn();
    if (v) return v;
    await sleep(every);
  }
  return null;
}

function context(s, state) {
  const result = { name: s.name, what: s.what, checks: [], calls: [], times: [], notes: [] };
  const t = {
    result,
    state,
    get app() {
      return state.app;
    },
    check(what, ok, detail = "") {
      result.checks.push({ label: what, ok: !!ok, detail: String(detail ?? "") });
      console.log(`  ${ok ? "ok  " : "FAIL"} ${what}${detail !== "" ? ` — ${detail}` : ""}`);
      return !!ok;
    },
    knownBug(title, what, ok, detail = "") {
      result.checks.push({ label: what, ok: !!ok, detail: String(detail ?? ""), knownBug: title });
      console.log(
        `  ${ok ? "PASS (known bug fixed? remove the mark)" : "xfail"} ${what}${detail ? ` — ${detail}` : ""} [${title}]`,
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
    /** The open project must be this run's before anything but manage_project is sent. */
    async ensureOurs() {
      const cur = await state.client.call("manage_project", { action: "current" });
      const open = cur.payload?.active_id;
      if (open !== state.mainId || !OURS.test(String(open)))
        throw new Error(
          `the open project is not this run's (${open ? "another" : "none"}): nothing sent`,
        );
    },
    async call(tool, args) {
      if (tool !== "manage_project") await t.ensureOurs();
      const t0 = performance.now();
      const out = await state.client.call(tool, args);
      result.calls.push({
        tool,
        args,
        isError: out.isError,
        ms: Math.round(performance.now() - t0),
        reply: out.payload ?? out.text,
      });
      if (out.timedOut || out.status !== 200)
        throw new Error(`${tool}: ${out.error ?? `HTTP ${out.status}`}`);
      return out;
    },
    async openMain() {
      const out = await state.client.call("manage_project", { action: "open", id: state.mainId });
      if (out.isError || out.payload?.ready !== true)
        throw new Error(`could not open this run's project: ${brief(out.text, 200)}`);
    },
    async reconnect() {
      const port = verifyPort(state.app);
      if (!port.ours)
        throw new NotOurPort(
          `port ${MCP_PORT} is held by ${port.holder ?? "nobody"}, not this run's app`,
        );
      state.client = newClient(state.app);
      const init = await state.client.initialize();
      if (init.status !== 200) throw new Error(`initialize answered HTTP ${init.status}`);
    },
  };
  return t;
}

async function runScenario(s, state) {
  const t = context(s, state);
  console.log(`\n▶ ${s.name}: ${s.what}`);
  const began = performance.now();
  try {
    const port = verifyPort(state.app);
    if (!port.ours)
      throw new NotOurPort(
        `port ${MCP_PORT} is held by ${port.holder ?? "nobody"}, not this run's app (pid ${state.app.pid})`,
      );
    await s.run(t);
  } catch (e) {
    t.result.error = String(e?.stack ?? e);
    if (e instanceof NotOurPort) t.result.notRun = e.message;
    console.log(`  threw: ${String(e?.message ?? e).split("\n")[0]}`);
    await state.app.d?.screenshot(path.join(runDir, `${s.name}-error.png`)).catch(() => {});
  }
  t.result.ms = Math.round(performance.now() - began);
  t.result.status = t.result.notRun
    ? "not run"
    : t.result.error || t.result.checks.some((c) => !c.ok && !c.knownBug)
      ? "fail"
      : t.result.checks.some((c) => !c.ok && c.knownBug)
        ? "expected failure"
        : "pass";
  report.scenarios.push(t.result);
  console.log(`  ${t.result.status.toUpperCase()} (${(t.result.ms / 1000).toFixed(1)} s)`);
}

function registryActive() {
  try {
    return (
      JSON.parse(readFileSync(path.join(path.dirname(projectsRoot()), "projects.json"), "utf8"))
        .activeProjectId ?? null
    );
  } catch {
    return undefined;
  }
}

async function main() {
  const modelVars = Object.keys(process.env).filter((k) => /AZURE|GOOGLE|OPENAI|VERTEX/i.test(k));
  if (modelVars.length)
    throw new Error(`refusing to run with model variables set: ${modelVars.join(", ")}`);
  if (process.platform !== "win32") throw new Error("this lane drives the Windows app");
  report.othersAtStart = artdaddyProcesses();
  const holderAtStart = portHolder();
  report.portHolderAtStart = holderAtStart;
  if (holderAtStart !== null)
    throw new Error(
      `port ${MCP_PORT} is held by pid ${holderAtStart} (${processCommandLine(holderAtStart).slice(0, 160)}): this lane runs nothing while another program holds it`,
    );

  console.log("making the footage with the shipped ffmpeg…");
  const made = makeFootage();
  report.footage = made.sizes;

  const linkBefore = signInLinkTarget();
  const linkKeyBefore = linkKeyExists();
  const activeBefore = registryActive();
  const shell = buildShell(path.join(runDir, "cargo.log"));
  const status = git("status", "--short").split(/\r?\n/).filter(Boolean);
  report.build = {
    worktree: root,
    head: git("rev-parse", "HEAD"),
    clean: status.length === 0,
    status,
    appSourceChanged: status.some(
      (line) => !/(e2e\/|reports\/|\.smoke\.e2e\.ts)/.test(line.replaceAll("\\", "/")),
    ),
    identifier: IDENTIFIER,
    windowTitle: WINDOW_TITLE,
    exe: shell.exe,
    exeBuiltAt: shell.builtAt,
    shellBuildMs: shell.ms,
  };

  const standIn = await startStandIn();
  const files = await startFileServer(made.web);
  const page = await startPage(standIn.url);
  const app = new App(runDir);
  const state = { app, client: null, created: [], mainId: null, parts: [], footage: made, files };
  try {
    if (portHolder() !== null)
      throw new Error(`port ${MCP_PORT} was taken while the shell was built: nothing run`);
    const boot = await app.launch("first launch");
    const t0 = performance.now();
    let doorMs = null;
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

    state.client = newClient(app);
    const init = await state.client.initialize();
    if (init.status !== 200) throw new Error(`initialize answered HTTP ${init.status}`);
    const listed = await state.client.listTools();
    const names = new Set(listed.tools.map((tool) => tool.name));
    report.toolsListed = names.size;
    report.clipVideoListed = names.has("clip_video");
    for (const name of [
      "manage_project",
      "run_ffmpeg",
      "crop_image",
      "download_video",
      "import_media",
      "read_file",
      "add_clips",
    ])
      if (!names.has(name)) throw new Error(`tools/list does not offer ${name}`);

    const leftovers =
      (await app.d
        .eval(
          `import('/src/store/projects.ts').then(async ({ useProjects }) => {
            await useProjects.getState().refresh();
            return useProjects.getState().projects.map((p) => p.id).filter((id) => ${OURS}.test(id));
          }, () => [])`,
        )
        .catch(() => [])) ?? [];
    if (leftovers.length) report.leftoversRemoved = await removeProjects(app.d, leftovers);

    const created = await state.client.call("manage_project", {
      action: "create",
      name: "sweep_qa-bigout main",
      aspect: "16:9",
    });
    const id = created.payload?.created;
    if (id) state.created.push(id);
    if (!id || !OURS.test(id) || created.isError || created.payload?.ready !== true)
      throw new Error(`manage_project create answered: ${brief(created.text, 300)}`);
    const cur = await state.client.call("manage_project", { action: "current" });
    if (cur.payload?.active_id !== id)
      throw new Error("the project just created is not the one open: nothing else sent");
    state.mainId = id;
    for (const part of made.parts) {
      const out = await state.client.call("import_media", { source: { path: part } });
      if (!out.payload?.media_ref)
        throw new Error(`could not import ${path.basename(part)}: ${brief(out.text, 300)}`);
      state.parts.push(out.payload.media_ref);
    }
    console.log(`project ${id} open with ${state.parts.length} parts`);

    const wanted = filter
      .split(",")
      .map((f) => f.trim())
      .filter(Boolean);
    for (const s of scenarios)
      if (!wanted.length || wanted.some((f) => s.name.includes(f))) await runScenario(s, state);
  } finally {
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
          await app.d.waitFor("!location.pathname.startsWith('/p/')", 30_000).catch(() => {});
        }
        report.projectsRemoved = await removeProjects(app.d, state.created);
      }
    } catch (e) {
      report.cleanupError = String(e?.message ?? e);
    }
    await app.stop();
    report.launches = app.launches;
    await page.close();
    standIn.close();
    await files.close();
    report.fileServerSeen = files.seen;
    report.standIn = standIn.lines().map((l) => l.replace(/^\S+ /, ""));
    report.paidRoutesCalled = report.standIn.filter((l) => /\s\/ai\//.test(l));
    if (!linkKeyBefore && linkKeyExists()) removeLinkKey();
    report.signInLink = { before: linkBefore, after: signInLinkTarget() };
    report.projectListActiveUnchanged = registryActive() === activeBefore;
    report.projectsLeft = state.created.filter((pid) => existsSync(projectDir(pid)));
    report.portHolderAtEnd = portHolder();
    try {
      rmSync(footage, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
      rmSync(path.join(runDir, "webview"), {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 500,
      });
    } catch (e) {
      report.notRemoved = String(e?.message ?? e);
    }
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
  console.error(`a paid route was called: ${report.paidRoutesCalled.join("; ")}`);
  failed = true;
}
process.exit(failed || report.scenarios.some((s) => s.status === "fail") ? 1 : 0);
