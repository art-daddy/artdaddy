// The speech engine in the REAL app when Windows will not let it run, then allowed again, then on music and speech
// (art-daddy/backlog#274 and #278). A person imports takes and puts them on the timeline while Windows ends every start
// of the engine (a stand-in that prints nothing and exits 0xC0E90002, as a code-integrity refusal of one of its files
// does); an assistant over MCP asks for the words and for captions; the engine is allowed again and the person presses
// Retry; then a spoken clip is transcribed and captioned, music is imported before another spoken clip, and speech the
// engine is unsure of is read back. Judged on the engine starts (the stand-in's own log and the page's job supervisor),
// the status bar, the MCP answers, the saved timeline and the arguments every launch of the engine was given.
//
//   node --experimental-websocket e2e/desktop/captions-and-transcription/engineBlocked.mjs [--phases ABCDE]
//
// Phases: A blocked (needs rustc for the stand-in), B Retry with the engine allowed, C a spoken clip transcribed and
// captioned (timed), D music then a spoken clip (the spoken clip's run must be greedy), E speech the engine is unsure of
// (only with ARTDADDY_QA_UNSURE). B to E need the speech model in the test builds' data folder (webdriver.mjs
// testDataRoot(): %APPDATA%\ArtDaddy-test\models on Windows), where this lane's test build looks for it.
//
// Not a `*.desktop.mjs` on purpose: it swaps the speech engine staged in the cargo target (target/debug, as
// `cargo build` left it) for the length of the run, so it runs only inside the PC's real-app slot or lock, never beside
// another ArtDaddy, and never in CI. Every staged file is copied aside first and put back at the end, whatever happens,
// and the run reports whether each one matches its copy byte for byte (`report.engine.restored`). If the run is killed
// before that, the copies are in the run's folder under `staged/`.
//
// Inputs (all optional):
//   ARTDADDY_QA_ENGINE_DIR   the engine to allow in phase B on (whisper-cli plus its DLLs, as a release ships them);
//                            default: the staged one
//   ARTDADDY_QA_SPEECH       a spoken clip for C and D; default: the browser lane's 12 s spoken clip
//   ARTDADDY_QA_SPEECH_TEXT  what is said in it (plain text); default: that clip's script
//   ARTDADDY_QA_MUSIC        music with no voice; default: 32.8 s made with ffmpeg (aevalsrc)
//   ARTDADDY_QA_UNSURE       spoken clips the engine is unsure of (p < 0.5), separated by ";"
//   ARTDADDY_QA_RUN_DIR      where the run's folder goes; default reports/qa/captions-engine
// The shell is built from this worktree under the export lane's own identity (../export/app.mjs) and talks to that
// lane's stand-in server (../export/backend.mjs): no model, no vendor. MCP runs only when this app holds the port;
// only local tools are called. Projects are named `sweep_qa-export speech engine …` and removed at the end.
import { spawnSync } from "node:child_process";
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
import path from "node:path";

import { record } from "../../lib/timing.mjs";
import { testDataRoot } from "../webdriver.mjs";
import { App, buildShell, otherAppsRunning, root, startPage, targetDir } from "../export/app.mjs";
import { startBackend } from "../export/backend.mjs";
import {
  importFiles,
  newProject,
  openMenu,
  place,
  removeProjects,
  savedTimeline,
  sleep,
} from "../export/journey.mjs";

const phases = (process.argv[process.argv.indexOf("--phases") + 1] ?? "ABCDE").toUpperCase();
const want = (p) => (process.argv.includes("--phases") ? phases.includes(p) : true);
const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
const runDir = path.join(
  process.env.ARTDADDY_QA_RUN_DIR || path.join(root, "reports", "qa", "captions-engine"),
  `run-${stamp}`,
);
mkdirSync(runDir, { recursive: true });
const MODEL = path.join(testDataRoot(), "models", "ggml-small.bin");
const SPOKEN = path.join(
  root,
  "e2e/ui/captions-and-transcription/fixtures/media/spoken_scenes.mp4",
);
const SPOKEN_WORDS = path.join(root, "src/tools/__fixtures__/speech/spoken.words.json");
const DEBUG = path.join(targetDir(), "debug");
const ENGINE = path.join(DEBUG, "artdaddy-whisper-cli.exe");
const DLL_DIR = path.join(DEBUG, "resources", "whisper");
const STAGED = path.join(runDir, "staged");
const STARTS_LOG = path.join(runDir, "standin-starts.log");
/** STATUS_SYSTEM_INTEGRITY_POLICY_VIOLATION, as the signed exit code the app reads. */
const BLOCKED_EXIT = 0xc0e90002 - 2 ** 32;
const MOST_STARTS = 3;
const HEADLINE = "Transcription is off: Windows blocked the speech engine";
const TRY_AGAIN = /try(ing)? (it )?again|tries it again|transcription failed/i;

const report = {
  lane: "e2e/desktop/captions-and-transcription/engineBlocked.mjs",
  phases,
  started: new Date().toISOString(),
  build: {},
  engine: {},
  checks: [],
  notRun: [],
  times: {},
  launches: {},
  snapshots: [],
};
const check = (name, ok, detail = "") => {
  report.checks.push({ name, ok: !!ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? `: ${detail}` : ""}`);
  return !!ok;
};
const time = (scenario, ms) => {
  report.times[scenario] = ms;
  record(scenario, ms);
};
const sha = (f) => createHash("sha256").update(readFileSync(f)).digest("hex");
const git = (...a) => spawnSync("git", ["-C", root, ...a], { encoding: "utf8" }).stdout.trim();
const words = (text) =>
  String(text)
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s']/gu, " ")
    .split(/\s+/)
    .filter(Boolean);
const captionText = (c) =>
  Array.isArray(c.content) ? c.content.map((x) => x.text).join(" ") : String(c.content ?? "");
const ffmpeg = ["artdaddy-ffmpeg", "ffmpeg"]
  .map((n) => path.join(root, "src-tauri", "binaries", `${n}-x86_64-pc-windows-msvc.exe`))
  .find((p) => existsSync(p));

/** Of `expected`, how many `got` holds in order (a longest common subsequence). */
function inOrder(expected, got) {
  const dp = Array.from({ length: expected.length + 1 }, () => new Array(got.length + 1).fill(0));
  for (let i = 1; i <= expected.length; i++)
    for (let j = 1; j <= got.length; j++)
      dp[i][j] =
        expected[i - 1] === got[j - 1]
          ? dp[i - 1][j - 1] + 1
          : Math.max(dp[i - 1][j], dp[i][j - 1]);
  return dp[expected.length][got.length];
}

/** A copy of `src` with this run's stamp in its metadata: its own bytes, so its own identity, and no transcript an
 *  earlier run kept answers for it. */
function stamped(src, name) {
  const out = path.join(runDir, name);
  const r = spawnSync(ffmpeg, [
    "-y",
    "-v",
    "error",
    "-i",
    src,
    "-map",
    "0",
    "-c",
    "copy",
    "-metadata",
    `comment=qa ${stamp} ${name}`,
    out,
  ]);
  if (r.status !== 0) throw new Error(`ffmpeg could not copy ${src}: ${r.stderr}`);
  return out;
}

/** 32.8 s of music with no voice: an arpeggio, a bass line, a kick and hats (src/tools/speechMusic.smoke.e2e.ts). */
function makeMusic(out) {
  const music =
    "0.18*sin(2*PI*t*440*pow(2,mod(floor(t*4),4)*4/12))" +
    "+0.25*sin(2*PI*t*110*pow(2,mod(floor(t/2),4)*5/12))" +
    "+0.5*sin(2*PI*t*55)*exp(-mod(t,0.5)*18)" +
    "+0.06*(random(0)-0.5)*exp(-mod(t+0.25,0.5)*50)";
  const r = spawnSync(ffmpeg, [
    "-y",
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    `aevalsrc='${music}':s=48000:d=32.8`,
    "-ac",
    "2",
    "-c:a",
    "aac",
    "-b:a",
    "160k",
    out,
  ]);
  if (r.status !== 0) throw new Error(`ffmpeg could not make music: ${r.stderr}`);
  return out;
}

// ── the staged engine: copied aside, swapped, put back ────────────────────────────────────────────────────────────

function stagedFiles() {
  const dlls = existsSync(DLL_DIR) ? readdirSync(DLL_DIR).filter((n) => /\.dll$/i.test(n)) : [];
  return [ENGINE, ...dlls.map((n) => path.join(DLL_DIR, n))];
}

function keepStaged() {
  mkdirSync(path.join(STAGED, "whisper"), { recursive: true });
  const kept = {};
  for (const f of stagedFiles()) {
    const copy =
      f === ENGINE
        ? path.join(STAGED, path.basename(f))
        : path.join(STAGED, "whisper", path.basename(f));
    copyFileSync(f, copy);
    kept[f] = { copy, sha256: sha(copy) };
  }
  report.engine.staged = Object.fromEntries(
    Object.entries(kept).map(([f, k]) => [path.relative(DEBUG, f), k.sha256.slice(0, 16)]),
  );
  return kept;
}

function putBack(kept) {
  for (const n of existsSync(DLL_DIR) ? readdirSync(DLL_DIR) : []) {
    const f = path.join(DLL_DIR, n);
    if (/\.dll$/i.test(n) && !kept[f]) rmSync(f, { force: true });
  }
  let all = true;
  for (const [f, k] of Object.entries(kept)) {
    copyFileSync(k.copy, f);
    all = all && sha(f) === k.sha256;
  }
  return all;
}

/** Allow the engine: the one in ARTDADDY_QA_ENGINE_DIR (as a release ships it), else the staged one. */
function allowEngine(kept) {
  const dir = process.env.ARTDADDY_QA_ENGINE_DIR;
  if (!dir) {
    putBack(kept);
    report.engine.allowed = { from: "staged", sha256: sha(ENGINE).slice(0, 16) };
    return;
  }
  const exe = ["whisper-cli.exe", "artdaddy-whisper-cli.exe"]
    .map((n) => path.join(dir, n))
    .find((p) => existsSync(p));
  if (!exe) throw new Error(`no whisper-cli in ${dir}`);
  copyFileSync(exe, ENGINE);
  for (const n of readdirSync(dir).filter((x) => /\.dll$/i.test(x)))
    copyFileSync(path.join(dir, n), path.join(DLL_DIR, n));
  report.engine.allowed = { from: dir, sha256: sha(ENGINE).slice(0, 16) };
}

/** The stand-in Windows leaves of the engine: it starts, prints nothing, notes the start in this run's log (never on
 *  its own streams) and ends with 0xC0E90002. Compiled here, so the repository carries no binary. */
function compileStandIn() {
  const src = path.join(runDir, "standin.rs");
  writeFileSync(
    src,
    `use std::io::Write;
fn main() {
    if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(r#"${STARTS_LOG}"#) {
        let _ = writeln!(f, "start args={}", std::env::args().count());
    }
    std::process::exit(0xC0E9_0002u32 as i32);
}
`,
  );
  const exe = path.join(runDir, "standin.exe");
  const r = spawnSync("rustc", ["-O", "-C", "target-feature=+crt-static", src, "-o", exe], {
    encoding: "utf8",
  });
  return r.status === 0 && existsSync(exe) ? exe : null;
}

const logged = () =>
  existsSync(STARTS_LOG)
    ? readFileSync(STARTS_LOG, "utf8").split(/\r?\n/).filter(Boolean).length
    : 0;

// ── the page: every launch of the engine, as the app's job supervisor sees it ─────────────────────────────────────

const PROBE = `import('/src/tools/jobSupervisor.ts').then(async (m) => {
  const sup = await m.jobSupervisor();
  if (!sup) return 'no supervisor';
  if (window.__qaSpeech) return 'already';
  const jobs = {};
  const order = [];
  window.__qaSpeech = { jobs, order };
  const submit = sup.submit.bind(sup);
  sup.submit = (spec) => {
    if (spec && spec.program === 'whisper-cli') {
      const a = (spec.args || []).map(String);
      const at = (f) => { const i = a.indexOf(f); return i >= 0 ? a[i + 1] : null; };
      const meta = spec.meta || {};
      jobs[spec.id] = { id: spec.id, submitted: Date.now(), purpose: meta.purpose ?? null, label: meta.label ?? null,
        beam: meta.beam ?? null, rerun: !!meta.rerun, requested: meta.requested ?? null, variant: meta.variant ?? null,
        files: a.filter((x) => x === '-f').length, l: at('-l'), bs: at('-bs'), bo: at('-bo'), ng: a.includes('-ng') };
      order.push(spec.id);
    }
    return submit(spec);
  };
  sup.subscribe((job) => {
    const r = jobs[job.id];
    if (!r || job.state !== 'exited' || r.ended) return;
    const err = (job.stderr_head || '') + '\\n' + (job.stderr_tail || '');
    r.ended = Date.now();
    r.code = job.code;
    r.killed = job.killed;
    r.runMs = job.started_at && job.ended_at ? job.ended_at - job.started_at : null;
    r.elided = job.stderr_elided;
    const total = /total time =\\s*([\\d.]+) ms/.exec(err);
    r.totalMs = total ? Number(total[1]) : null;
    r.heard = [...err.matchAll(/auto-detected language: (\\S+) \\(p = ([\\d.]+)\\)/g)].map((x) => [x[1], Number(x[2])]);
    const fb = /fallbacks =\\s*(\\d+) p/.exec(err);
    r.fallbacks = fb ? Number(fb[1]) : null;
    if (job.code !== 0) r.stderr = err.slice(0, 300);
  });
  return 'ok';
})`;

async function probe(d) {
  return d.eval(PROBE);
}

async function launches(d) {
  const s = await d.eval(
    "JSON.stringify(window.__qaSpeech ? window.__qaSpeech.order.map((id) => window.__qaSpeech.jobs[id]) : null)",
  );
  return JSON.parse(s) ?? [];
}

const language = (d) => d.eval("localStorage.getItem('artdaddy.speech_language')");

/** Wait until no engine start is asked for (and, with the stand-in, none logged) and none runs, for `quietMs`. */
async function quiet(d, quietMs = 20_000, maxMs = 400_000) {
  let last = "";
  let since = Date.now();
  for (const end = Date.now() + maxMs; Date.now() < end; await sleep(1000)) {
    const ls = await launches(d);
    const now = `${ls.length}/${ls.filter((l) => l.ended).length}/${logged()}`;
    if (now !== last || ls.some((l) => !l.ended)) {
      last = now;
      since = Date.now();
    } else if (Date.now() - since >= quietMs) return;
  }
}

async function statusBar(d) {
  return d.eval(`(() => {
    const h = document.querySelector('[data-testid=speech-failure-headline]');
    return { headline: h ? h.innerText.trim() : null, notices: document.querySelectorAll('[data-testid=speech-failure]').length };
  })()`);
}

/** The failure's tooltip, pinned open with a click on its headline as a person does, read, and closed again. */
async function tooltip(d) {
  await d.click("[data-testid=speech-failure-headline]");
  await sleep(400);
  const t =
    await d.eval(`(() => { const t = document.querySelector('[data-testid=speech-failure-tip]');
    return t ? { text: t.innerText, rows: t.querySelectorAll(':scope > div').length } : null; })()`);
  await d.click("[data-testid=speech-failure-headline]");
  return t;
}

async function snapshot(d, when) {
  const s = {
    when,
    at: new Date().toISOString(),
    logged: logged(),
    launches: (await launches(d)).length,
    ...(await statusBar(d)),
  };
  report.snapshots.push(s);
  console.log(
    `${when}: page launches=${s.launches} stand-in starts=${s.logged} notices=${s.notices} headline=${JSON.stringify(s.headline)}`,
  );
  return s;
}

function mcpPortHolder() {
  const r = spawnSync(
    "powershell",
    [
      "-NoProfile",
      "-Command",
      "(Get-NetTCPConnection -LocalPort 19787 -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1).OwningProcess",
    ],
    { encoding: "utf8" },
  );
  const pid = Number(r.stdout.trim());
  return Number.isFinite(pid) && pid > 0 ? pid : null;
}

/** An outside assistant on the app's MCP door. Only local tools: a paid one is refused before anything is sent. */
async function mcpSession() {
  const URL_MCP = "http://127.0.0.1:19787/mcp";
  const PAID = /^(generate_|video_ask$|video_find_moment$|web_search$)/;
  let id = 0;
  let session = null;
  async function rpc(method, params) {
    const headers = {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    };
    if (session) headers["mcp-session-id"] = session;
    const res = await fetch(URL_MCP, {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }),
    });
    session = res.headers.get("mcp-session-id") ?? session;
    const text = await res.text();
    return text ? JSON.parse(text) : null;
  }
  await rpc("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "qa-speech-engine", version: "1" },
  });
  return {
    async call(name, args = {}) {
      if (PAID.test(name)) throw new Error(`refusing a paid tool: ${name}`);
      const t0 = Date.now();
      const out = await rpc("tools/call", { name, arguments: args });
      const text = (out?.result?.content ?? []).find((c) => c.type === "text")?.text ?? "";
      let json;
      try {
        json = JSON.parse(text);
      } catch {
        json = { raw: text.slice(0, 400), error: out?.error };
      }
      return { json, ms: Date.now() - t0 };
    },
  };
}

/** The ended launches of the engine for the file `label`, once none for it runs and none has started for `quietMs`. */
async function launchesFor(d, label, { quietMs = 8_000, maxMs = 400_000 } = {}) {
  let last = -1;
  let since = Date.now();
  for (const end = Date.now() + maxMs; Date.now() < end; await sleep(500)) {
    const mine = (await launches(d)).filter((l) => l.label === label);
    if (mine.length !== last || mine.some((l) => !l.ended)) {
      last = mine.length;
      since = Date.now();
    } else if (mine.length && Date.now() - since >= quietMs) return mine;
  }
  return (await launches(d)).filter((l) => l.label === label);
}

const short = (l) => ({
  beam: l.beam,
  bs: l.bs,
  l: l.l,
  rerun: l.rerun,
  heard: l.heard,
  fallbacks: l.fallbacks,
  code: l.code,
  totalMs: l.totalMs,
  runMs: l.runMs,
  files: l.files,
});

/** The name the app's launches of the engine carry for a library entry: the file as the project stores it (an
 *  imported copy is renamed to its library id), not the name it was imported under. */
const labelOf = (entry) => {
  if (!entry?.path) throw new Error(`no library entry: ${JSON.stringify(entry)}`);
  return path.basename(String(entry.path).replace(/\\/g, "/"));
};

/** Every project of this lane, this run's and any an interrupted run left (their names start the same way). */
const LANE_PROJECTS = /^sweep_qa_export_speech_engine/;

// ── the journey ───────────────────────────────────────────────────────────────────────────────────────────────────

async function main() {
  const modelVars = Object.keys(process.env).filter((k) => /AZURE|GOOGLE|OPENAI|VERTEX/i.test(k));
  if (modelVars.length)
    throw new Error(`refusing to run with model variables set: ${modelVars.join(", ")}`);
  if (process.platform !== "win32") throw new Error("this lane drives the Windows app");
  const others = otherAppsRunning();
  if (others.length)
    throw new Error(`another ArtDaddy is running (${others.map((o) => o.pid).join(", ")})`);
  if (!ffmpeg) throw new Error("the shipped ffmpeg is not staged in src-tauri/binaries");
  const hasModel = existsSync(MODEL);
  if (!hasModel)
    report.notRun.push(
      "B to E: the speech model is not in the app's data folder (never downloaded here)",
    );
  report.build = {
    worktree: root,
    head: git("rev-parse", "HEAD"),
    clean: git("status", "--short", "--untracked-files=no") === "",
  };
  const shell = buildShell(path.join(runDir, "cargo.log"));
  Object.assign(report.build, { exe: shell.exe, builtAt: shell.builtAt, cargoMs: shell.ms });

  // The engine as the build left it is kept aside before anything is swapped.
  const kept = keepStaged();
  const standIn = want("A") ? compileStandIn() : null;
  if (want("A") && !standIn) report.notRun.push("A: rustc could not build the stand-in engine");
  try {
    if (standIn) copyFileSync(standIn, ENGINE);
    else if (hasModel) allowEngine(kept);
    await journey(kept, { standIn: !!standIn, hasModel });
  } finally {
    report.engine.restored = putBack(kept);
    console.log(`staged engine put back, byte for byte: ${report.engine.restored}`);
  }
}

async function journey(kept, { standIn, hasModel }) {
  const backend = await startBackend();
  const page = await startPage(backend.url);
  const app = new App(runDir);
  const projects = [];
  try {
    const { d, ms } = await app.launch("first start");
    report.build.pid = app.pid;
    report.build.launchMs = ms;
    report.build.version = await d.eval(
      "window.__TAURI_INTERNALS__.invoke('plugin:app|version').then(String, (e) => 'unknown: ' + String(e))",
    );
    report.build.commandLine = spawnSync(
      "powershell",
      [
        "-NoProfile",
        "-Command",
        `(Get-CimInstance Win32_Process -Filter "ProcessId=${app.pid}").CommandLine`,
      ],
      { encoding: "utf8" },
    ).stdout.trim();
    const holder = mcpPortHolder();
    const mcp = holder === app.pid ? await mcpSession() : null;
    if (!mcp)
      report.notRun.push(
        `MCP steps: port 19787 is held by ${holder ?? "nobody"}, not this app (${app.pid})`,
      );

    let project = await newProject(d, "speech engine blocked");
    projects.push(project.id);
    report.probe = await probe(d);

    // ── A: Windows ends every start of the engine ──
    const takes = [1, 2, 3, 4].map((i) => stamped(SPOKEN, `take_${i}.mp4`));
    let lib = {};
    if (standIn) {
      const t0 = Date.now();
      lib = await importFiles(d, project, takes);
      const shown = await d
        .waitFor("!!document.querySelector('[data-testid=speech-failure-headline]')", 180_000)
        .then(
          () => true,
          () => false,
        );
      if (shown)
        time(
          "speech engine: four takes imported to the notice that Windows blocked it (dev build)",
          Date.now() - t0,
        );
      check("A: a notice appears after the import", shown);
      await quiet(d, 30_000);
      const a1 = await snapshot(d, "A after import");
      const videoTrack = (savedTimeline(project)?.tracks ?? []).find((t) => t.kind === "video")?.id;
      for (const [i, f] of takes.entries())
        await place(d, project, lib[path.basename(f)], videoTrack, i * 400);
      await quiet(d, 30_000);
      const a2 = await snapshot(d, "A after placing the takes");
      check(
        "A: at most 3 engine starts in all, by the stand-in's own log",
        a2.logged > 0 && a2.logged <= MOST_STARTS,
        `${a1.logged} after import, ${a2.logged} after placing`,
      );
      check(
        "A: the page asked for as many starts as the stand-in logged",
        a2.launches === a2.logged,
        `${a2.launches} asked, ${a2.logged} logged`,
      );
      check(
        "A: one notice, naming the Windows block",
        a2.notices === 1 && a2.headline === HEADLINE,
        JSON.stringify(a2.headline),
      );
      const tip = await tooltip(d);
      check(
        "A: the notice has one row, the engine's, and names no file",
        tip?.rows === 1 && !/take_\d\.mp4/.test(tip?.text ?? ""),
        JSON.stringify(tip),
      );
      check(
        "A: it says what the person can do (Smart App Control, ask whoever manages the PC)",
        /Smart App Control/.test(tip?.text ?? "") &&
          /ask whoever manages it to allow ArtDaddy/.test(tip?.text ?? ""),
      );
      check(
        "A: no 'try again' anywhere on it",
        !TRY_AGAIN.test(`${a2.headline}\n${tip?.text ?? ""}`),
      );
      report.launches.A = (await launches(d)).map(short);
      check(
        "A: every start ended with 0xC0E90002",
        report.launches.A.every((l) => l.code === BLOCKED_EXIT),
        JSON.stringify(report.launches.A.map((l) => l.code)),
      );
      await d.screenshot(path.join(runDir, "A-notice.png")).catch(() => {});

      if (mcp) {
        const asked = {};
        for (const [key, tool] of [
          ["get_transcript", "get_transcript"],
          ["get_transcript again", "get_transcript"],
          ["add_captions", "add_captions"],
        ]) {
          const r = await mcp.call(tool, {});
          asked[key] = {
            ok: r.json?.ok,
            reason: r.json?.reason,
            note: r.json?.note,
            error: String(r.json?.error ?? "").slice(0, 300),
            ms: r.ms,
          };
          time(`speech engine: ${tool} over MCP while Windows blocks the engine (dev build)`, r.ms);
        }
        report.mcpWhileBlocked = asked;
        for (const [key, a] of Object.entries(asked))
          check(
            `A: MCP ${key} is told engine_unavailable and not to retry`,
            a.ok === false &&
              a.reason === "engine_unavailable" &&
              /Do not retry; tell the user\./.test(String(a.note)),
            JSON.stringify(a).slice(0, 300),
          );
        await quiet(d, 10_000);
        const a3 = await snapshot(d, "A after the assistant asked");
        check(
          "A: the assistant's asks started the engine no more times",
          a3.logged === a2.logged && a3.logged <= MOST_STARTS,
          `${a2.logged} -> ${a3.logged}`,
        );
        const captions = (savedTimeline(project)?.tracks ?? [])
          .flatMap((t) => t.clips ?? [])
          .filter((c) => c.caption_group);
        check("A: no captions were placed", captions.length === 0, `${captions.length}`);
      }

      // ── B: the engine is allowed again; the person presses Retry ──
      if (want("B") && hasModel) {
        allowEngine(kept);
        const before = (await launches(d)).length;
        const t1 = Date.now();
        await d.click('[aria-label="Retry transcription"]');
        const gone = await d
          .waitFor("!document.querySelector('[data-testid=speech-failure]')", 180_000)
          .then(
            () => true,
            () => false,
          );
        if (gone)
          time(
            "speech engine: Retry, the engine allowed again, to the notice gone (dev build)",
            Date.now() - t1,
          );
        check("B: Retry with the engine allowed takes the notice away", gone);
        await quiet(d, 15_000);
        const after = (await launches(d)).slice(before);
        report.launches.B = after.map(short);
        check(
          "B: the engine ran again, and every run ended well",
          after.length > 0 && after.every((l) => l.code === 0),
          JSON.stringify(after.map((l) => [l.label, l.code])),
        );
        if (after.length && after.every((l) => l.ended))
          time(
            "speech engine: Retry, the engine allowed again, to the last run of the four takes ended (dev build)",
            Math.max(...after.map((l) => l.ended)) - t1,
          );
        if (mcp) {
          const tr = await mcp.call("get_transcript", {});
          time("speech engine: get_transcript over MCP after Retry (dev build)", tr.ms);
          const clips = tr.json?.clips ?? [];
          report.afterRetry = {
            ok: tr.json?.ok,
            clips: clips.map((c) => (c.words ?? []).length),
            ms: tr.ms,
          };
          check(
            "B: the assistant reads the words of all four takes",
            tr.json?.ok === true &&
              clips.length === 4 &&
              clips.every((c) => (c.words ?? []).length >= 10),
            JSON.stringify(report.afterRetry),
          );
        }
        const b = await snapshot(d, "B after Retry");
        check("B: no notice is left", b.notices === 0, JSON.stringify(b.headline));
        await d.screenshot(path.join(runDir, "B-after-retry.png")).catch(() => {});
      } else if (want("B")) report.notRun.push("B: no speech model");
    } else if (hasModel) report.notRun.push("A: not run (no stand-in); B runs only after A");

    if (!hasModel || !(want("C") || want("D") || want("E"))) return;
    if (!standIn) allowEngine(kept);

    // ── C: a spoken clip, transcribed in the background and captioned ──
    project = await newProject(d, "speech engine healthy");
    projects.push(project.id);
    report.probe2 = await probe(d);
    const speechSrc = process.env.ARTDADDY_QA_SPEECH || SPOKEN;
    const script = process.env.ARTDADDY_QA_SPEECH_TEXT
      ? readFileSync(process.env.ARTDADDY_QA_SPEECH_TEXT, "utf8")
      : speechSrc === SPOKEN
        ? JSON.parse(readFileSync(SPOKEN_WORDS, "utf8")).text
        : null;
    const speechExt = path.extname(speechSrc) || ".mp4";
    report.language = { start: await language(d) };
    if (want("C")) {
      const speech1 = stamped(speechSrc, `speech_1${speechExt}`);
      const t0 = Date.now();
      const lib1 = await importFiles(d, project, [speech1]);
      const entry = lib1[path.basename(speech1)];
      const mine = await launchesFor(d, labelOf(entry));
      report.launches.C = mine.map(short);
      const last = Math.max(0, ...mine.map((l) => l.ended ?? 0));
      if (mine.length && mine.every((l) => l.code === 0))
        time(
          `speech engine: import of ${path.basename(speechSrc)} to its words kept, real engine (dev build)`,
          last - t0,
        );
      // Greedy once this PC has heard a language it was sure of (phase B's takes); the very first run on a PC that
      // has heard nothing yet runs at the engine's default beam (speechDecodingRun.test.ts), as before the fix.
      const beam = report.language.start ? 1 : 5;
      const how =
        beam === 1 ? "greedy" : "at the engine's default beam (nothing heard on this PC yet)";
      check(
        `C: the spoken clip was transcribed, in one run, ${how}`,
        mine.length === 1 && mine[0].code === 0 && mine[0].beam === beam,
        JSON.stringify(report.launches.C),
      );
      if (mine[0]?.totalMs)
        time(
          `speech engine: the engine's own time on ${path.basename(speechSrc)}, beam ${mine[0].beam} (dev build)`,
          Math.round(mine[0].totalMs),
        );
      report.language.afterSpeech = await language(d);
      const videoTrack = (savedTimeline(project)?.tracks ?? []).find(
        (t) => t.kind === "video" || t.kind === "audio",
      )?.id;
      await place(d, project, entry, videoTrack, 0);
      if (mcp) {
        const made = await mcp.call("add_captions", {});
        time(
          "speech engine: add_captions over MCP on a clip already transcribed (dev build)",
          made.ms,
        );
        let captions = [];
        for (
          const end = Date.now() + 15_000;
          Date.now() < end && !captions.length;
          await sleep(250)
        )
          captions = (savedTimeline(project)?.tracks ?? [])
            .flatMap((t) => t.clips ?? [])
            .filter((c) => c.caption_group)
            .sort((a, b) => a.timeline_in - b.timeline_in);
        const text = captions.map(captionText).join(" ");
        report.captions = { ok: made.json?.ok, count: captions.length, text: text.slice(0, 2000) };
        check(
          "C: captions were placed from the words",
          made.json?.ok !== false && captions.length > 0,
          `${captions.length} captions`,
        );
        if (script) {
          const expected = words(script);
          const hit = inOrder(expected, words(text));
          check(
            "C: the captions hold at least 85% of the spoken words, in order",
            hit >= Math.ceil(0.85 * expected.length),
            `${hit} of ${expected.length}`,
          );
        }
      }
    }

    // ── D: music, then a spoken clip ──
    if (want("D")) {
      const before = await language(d);
      const music = stamped(
        process.env.ARTDADDY_QA_MUSIC || makeMusic(path.join(runDir, "music_made.m4a")),
        `music${path.extname(process.env.ARTDADDY_QA_MUSIC || ".m4a")}`,
      );
      const t0 = Date.now();
      const libM = await importFiles(d, project, [music]);
      const mus = await launchesFor(d, labelOf(libM[path.basename(music)]), { quietMs: 15_000 });
      report.launches.music = mus.map(short);
      const done = mus.filter((l) => l.ended).map((l) => l.ended);
      if (done.length)
        time(
          "speech engine: import of 32.8 s of music to its last engine run ended (dev build)",
          Math.max(...done) - t0,
        );
      const heard = mus.flatMap((l) => l.heard ?? []);
      const unsure = heard.filter(([, p]) => p < 0.5).map(([code]) => code);
      report.language.beforeMusic = before;
      report.language.afterMusic = await language(d);
      check(
        "D: the music's runs all ended",
        mus.length > 0 && mus.every((l) => l.ended && l.code === 0),
        JSON.stringify(report.launches.music),
      );
      check(
        "D: a language the engine was unsure of in the music is not remembered",
        unsure.every((code) => report.language.afterMusic !== code) &&
          report.language.afterMusic === before,
        `heard ${JSON.stringify(heard)}; remembered ${before} -> ${report.language.afterMusic}`,
      );
      const speech2 = stamped(speechSrc, `speech_2${speechExt}`);
      const lib2 = await importFiles(d, project, [speech2]);
      const next = await launchesFor(d, labelOf(lib2[path.basename(speech2)]));
      report.launches.afterMusic = next.map(short);
      check(
        "D: the spoken clip after the music starts greedy (-bs 1), not at beam 5",
        next.length >= 1 && next[0].beam === 1 && next[0].bs === "1",
        JSON.stringify(report.launches.afterMusic),
      );
      if (next[0]?.totalMs)
        time(
          `speech engine: the engine's own time on ${path.basename(speechSrc)} after music (dev build)`,
          Math.round(next[0].totalMs),
        );
    }

    // ── E: speech the engine is unsure of: its words are kept ──
    const unsureClips = (process.env.ARTDADDY_QA_UNSURE ?? "")
      .split(";")
      .map((s) => s.trim())
      .filter(Boolean);
    if (want("E") && unsureClips.length) {
      report.launches.unsure = {};
      const before = await language(d);
      for (const [i, src] of unsureClips.entries()) {
        const copy = stamped(src, `unsure_${i + 1}${path.extname(src)}`);
        const lib = await importFiles(d, project, [copy]);
        const runs = await launchesFor(d, labelOf(lib[path.basename(copy)]), { quietMs: 12_000 });
        report.launches.unsure[path.basename(src)] = runs.map(short);
        const heard = runs.flatMap((l) => l.heard ?? []);
        const audioTrack = (savedTimeline(project)?.tracks ?? []).find(
          (t) => t.kind === "audio",
        )?.id;
        const end = Math.max(
          0,
          ...(savedTimeline(project)?.tracks ?? []).flatMap((t) =>
            (t.clips ?? []).map((c) => c.timeline_out ?? 0),
          ),
        );
        await place(d, project, lib[path.basename(copy)], audioTrack, end + 30);
        if (mcp) {
          const stored = labelOf(lib[path.basename(copy)]);
          const placed = (savedTimeline(project)?.tracks ?? [])
            .flatMap((t) => t.clips ?? [])
            .find(
              (c) =>
                c.media_ref === lib[path.basename(copy)]?.id ||
                String(c.media_ref ?? "").includes(stored),
            );
          const tr = await mcp.call("get_transcript", placed ? { clip_id: placed.id } : {});
          const rows = (tr.json?.clips ?? [])
            .filter((c) => !placed || c.clip_id === placed.id)
            .flatMap((c) => c.words ?? []);
          report.launches.unsure[`${path.basename(src)} words`] = rows.length;
          check(
            `E: ${path.basename(src)} (heard ${JSON.stringify(heard)}) keeps its words`,
            rows.length > 0,
            `${rows.length} words: ${rows
              .slice(0, 12)
              .map((r) => r[1])
              .join(" ")}`,
          );
        }
      }
      report.language.afterUnsure = await language(d);
      check(
        "E: none of them is remembered as this PC's language",
        report.language.afterUnsure === before,
        `${before} -> ${report.language.afterUnsure}`,
      );
    }
  } finally {
    if (app.d) {
      try {
        await app.d.key("Escape");
        if (await app.d.eval("location.pathname.startsWith('/p/')")) {
          await openMenu(app.d, "File", "Close Project");
          await app.d.waitFor("!location.pathname.startsWith('/p/')", 20_000).catch(() => {});
        }
        const listed =
          (await app.d
            .eval(
              `import('/src/store/projects.ts').then(async ({ useProjects }) => {
              await useProjects.getState().refresh();
              return useProjects.getState().projects.map((p) => p.id);
            }, () => [])`,
            )
            .catch(() => [])) ?? [];
        const mine = [...new Set([...projects, ...listed.filter((id) => LANE_PROJECTS.test(id))])];
        report.projectsRemoved = await removeProjects(app.d, mine);
      } catch (e) {
        report.cleanupError = String(e?.message ?? e);
      }
    }
    await app.stop();
    await page.close();
    await backend.close();
    report.standInServer = backend.seen;
  }
}

main()
  .catch((e) => {
    report.error = String(e?.stack ?? e);
    console.error(e);
  })
  .finally(() => {
    report.ended = new Date().toISOString();
    writeFileSync(path.join(runDir, "report.json"), JSON.stringify(report, null, 2));
    console.log(`report: ${path.join(runDir, "report.json")}`);
    const failed =
      report.error || report.checks.some((c) => !c.ok) || report.engine.restored !== true;
    process.exit(failed ? 1 : 0);
  });
