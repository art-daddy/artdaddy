// QA of the export time estimate after a stall (art-daddy/backlog#366, art-daddy/artdaddy#115), in the REAL app with the
// page as a release build serves it (`vite build --mode e2e`, served at the shell's devUrl: no dev server, no dev seam).
// Judged on what a person sees (the Export dialog's "Expected: …" line, the questions) and on what the app keeps: the
// export history in the web view's own storage (localStorage `artdaddy-export-calibration-v4`), the delivered file and
// the export's command line. Every export runs on the processor (the Graphics chip switch at Off, as the export lane's
// stall journeys do), so the encoder a run is learned under does not depend on when the chip's test ends.
//
//   node e2e/desktop/export/estimate/run.mjs build-page --source <worktree> --out <dist>
//   node e2e/desktop/export/estimate/run.mjs stage-shell --out <folder>
//   node --experimental-websocket e2e/desktop/export/estimate/run.mjs run --label <name> --dist <dist> --shell <folder>
//        --profile <web view folder> --rows <rows> [--seed-template <sample.json>]
//
// Rows (comma-separated, run in the order given):
//   look        a history left by another build loads: open Export for a project of kind P and read what it expects
//   backstop    then one export of P (the app picks the encoder): what it learned, and what the history keeps
//   normal      two exports of P (3 s of 720p), then what Export expects for a third
//   shortstall  an export of P whose encoder is held for under a minute (no question: the rule waits 3 min) is learned;
//               does the next normal export of P, more than 8 times faster, take its time out of the estimate?
//   stall       the owner's case: an export of P whose encoder stands still (the slow-PC shim suspends it), the
//               no-progress question, Keep waiting, it moves again and finishes; then Export again for P, and for Q (the
//               same kind, 400 times longer), pressing Export to see whether "This export will take many hours" is asked
//   heavy       a saved history: a heavy project's sample (gentle rung, high memory peak, slow) and a later light one of the
//               same shape that outruns it; the page loads it; then P is exported: which rung did the planner pick?
//   reload      an export taken over by a reloaded page: does the history learn it?
//   relaunch    art-daddy/backlog#87's journey: the same edit exported twice, quit, start again: does the restart teach it?
//   minimised   an export that runs while the window is minimised for more than five minutes: learned or not, and how long
//   fourhours   the four-hour question on a fast page clock (as e2e/desktop/export/scenarios/13-ask.mjs does): its words,
//               Keep going, and whether the run is learned
//
// Its own identity (the qa skill's rule 12): com.artdaddy.qa.estimate, link scheme artdaddy-qa-estimate, the window titled
// "ArtDaddy QA (test)", the web view's storage in --profile, a stand-in server (../backend.mjs: it answers the build check
// and refuses everything else with 503, /auth/ included). No request can reach a model or a vendor. Projects are named
// `sweep_qa115 …` and removed through the app (Open Project, Delete) and then from the Recycle Bin by their exact ids.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..", "..", "..", "..");

const IDENT = "com.artdaddy.qa.estimate";
const PAGE_PORT = 5366;
const API_PORT = 8366;
const PREFIX = "sweep_qa115";
const KEY = "artdaddy-export-calibration-v4";
const GIB = 1024 ** 3;

const args = process.argv.slice(2);
const cmd = args[0];
const arg = (name, fallback = null) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] !== undefined ? args[i + 1] : fallback;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const round1 = (x) => Math.round(x * 10) / 10;

Object.assign(process.env, {
  ARTDADDY_QA_EXPORT_IDENTIFIER: IDENT,
  ARTDADDY_QA_EXPORT_LINK_SCHEME: "artdaddy-qa-estimate",
  ARTDADDY_QA_EXPORT_PAGE_PORT: String(PAGE_PORT),
  ARTDADDY_QA_EXPORT_WINDOW_TITLE: "ArtDaddy QA (test)",
  CDP_PORT: "9366",
});
const shellDir = arg("shell") ? path.resolve(arg("shell")) : null;
if (shellDir) process.env.ARTDADDY_QA_EXPORT_EXE = path.join(shellDir, "artdaddy.exe");

function cleanEnv(extra = {}) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (/AZURE|GOOGLE|OPENAI|VERTEX|ANTHROPIC/i.test(key)) delete env[key];
  return { ...env, ...extra };
}
const git = (dir, ...a) => spawnSync("git", ["-C", dir, ...a], { encoding: "utf8" }).stdout.trim();

/** The page as a release build makes it, from `source` (a worktree with node_modules), into `out`. */
function buildPage(source, out) {
  const t0 = Date.now();
  const r = spawnSync(
    process.execPath,
    [path.join(root, "node_modules", "vite", "bin", "vite.js"), "build", "--mode", "e2e", "--outDir", out, "--emptyOutDir", "--logLevel", "warn"],
    {
      cwd: source,
      env: cleanEnv({ VITE_API_BASE_URL: `http://127.0.0.1:${API_PORT}`, VITE_E2E_AUTH_BYPASS: "1", VITE_SENTRY_DSN: "" }),
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
    },
  );
  writeFileSync(`${out}.build.log`, `${r.stdout ?? ""}\n${r.stderr ?? ""}`);
  if (r.status !== 0) throw new Error(`vite build failed (${r.status}); see ${out}.build.log`);
  const info = {
    source,
    head: git(source, "rev-parse", "HEAD"),
    trackedChanges: git(source, "status", "--short", "--untracked-files=no"),
    mode: "vite build --mode e2e: a production bundle (import.meta.env.DEV false, no dev seam)",
    builtAt: new Date().toISOString(),
    ms: Date.now() - t0,
  };
  writeFileSync(path.join(out, "qa-build.json"), JSON.stringify(info, null, 2));
  console.log(JSON.stringify(info, null, 2));
}

function stageShell(out) {
  const r = spawnSync(process.execPath, [path.join(root, "e2e", "desktop", "export", "slowpc", "stage.mjs"), "--source", root, "--out", out, "--build", "--shim"], {
    cwd: root,
    env: cleanEnv(),
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  process.stdout.write(r.stdout ?? "");
  process.stderr.write(r.stderr ?? "");
  if (r.status !== 0) throw new Error(`stage.mjs failed (${r.status})`);
  // The questions need an export that stands still or moves, not a small PC: the encoder is not pinned.
  writeFileSync(path.join(out, "slowpc", "config.txt"), "affinity=0\nthreads=0\n");
}

if (cmd === "build-page") {
  buildPage(path.resolve(arg("source", root)), path.resolve(arg("out")));
  process.exit(0);
}
if (cmd === "stage-shell") {
  stageShell(path.resolve(arg("out")));
  process.exit(0);
}
if (cmd !== "run") {
  console.error("usage: run.mjs build-page|stage-shell|run …");
  process.exit(2);
}

const label = arg("label", "run");
const dist = path.resolve(arg("dist"));
const profile = path.resolve(arg("profile"));
const rows = arg("rows", "normal").split(",").filter(Boolean);
const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
const estimateRoot = path.join(root, "reports", "qa", "export", "estimate");
const runDir = path.join(estimateRoot, `${label}-${stamp}`);
const outDir = path.join(runDir, "out");
const fixtures = path.join(estimateRoot, "fixtures");
mkdirSync(outDir, { recursive: true });
process.env.ARTDADDY_TIMING_FILE ??= path.join(runDir, "timing.jsonl");

const { App, clearJournal, signInLinkTarget } = await import("../app.mjs");
const { startBackend } = await import("../backend.mjs");
const { DIALOG, dialogState, exportProcesses, importFiles, nativeDialog, openExportDialog, openMenu, pressInDialog, projectDir, saveAs, savedTimeline } =
  await import("../journey.mjs");
const { busyClip, colourClip, decodesCleanly, probe, sha256 } = await import("../media.mjs");
const { mouse } = await import("../../../../scripts/cdp.mjs");
const { record } = await import("../../../lib/timing.mjs");

const report = { lane: "e2e/desktop/export/estimate/run.mjs", label, rows, started: new Date().toISOString(), build: {}, checks: [], notes: [], rowsRun: {}, histories: {} };
const check = (row, name, ok, detail = "") => {
  const text = typeof detail === "string" ? detail : JSON.stringify(detail);
  report.checks.push({ row, name, ok: !!ok, detail: text });
  console.log(`${ok ? "PASS" : "FAIL"} [${row}] ${name}${text ? ` — ${text}` : ""}`);
  return !!ok;
};
const note = (row, text) => {
  report.notes.push(`[${row}] ${text}`);
  console.log(`note [${row}] ${text}`);
};
const time = (scenario, ms) => {
  record(`qa115.${scenario}`, ms);
  console.log(`time ${scenario}: ${(ms / 1000).toFixed(1)} s`);
};

/** What the slow PC does from now on (../slowpc/ffmpegShim.cs reads control.txt once a second). */
const control = (mode) => writeFileSync(path.join(shellDir, "slowpc", "control.txt"), `${mode}\n`);

const historyOf = (d) => d.eval(`(() => { try { return JSON.parse(localStorage.getItem('${KEY}') ?? '[]'); } catch (e) { return 'unreadable: ' + e; } })()`);
const brief = (h) =>
  Array.isArray(h)
    ? h.map((c) => ({
        s: c?.workload?.durationSeconds,
        size: `${c?.output?.width}x${c?.output?.height}`,
        enc: c?.encoder ?? "x264-crf",
        rung: c?.rung ?? 0,
        elapsed: round1(c?.elapsedSeconds),
        mem: c?.memoryBytes ? round1(c.memoryBytes / GIB) : null,
        // What its time is worth to the estimate (round 2 of art-daddy/artdaddy#115): watched, disproved, or absent (saved before).
        ...(c?.timing ? { timing: c.timing } : {}),
      }))
    : h;
const ESTIMATE = `${DIALOG} [aria-label="export estimate"]`;

/** Open Export and read the line under the settings once it has settled (the same words four looks running). */
async function expected(d) {
  await openExportDialog(d);
  let last = null;
  let same = 0;
  const end = Date.now() + 12_000;
  while (Date.now() < end) {
    const now = await d.eval(`document.querySelector(${JSON.stringify(ESTIMATE)})?.innerText?.trim() ?? null`);
    same = now !== null && now === last ? same + 1 : 0;
    last = now;
    if (same >= 4) break;
    await sleep(250);
  }
  return last;
}

/** The question the app puts in front of the Export dialog after Save As (role=dialog, named by its title), or null. */
const QUESTION = `(() => { const q = [...document.querySelectorAll('[role=dialog][aria-label]')].find((e) => e.getAttribute('aria-label') !== 'export video'
  && [...e.querySelectorAll('button')].some((b) => /^(Continue|Continue anyway)$/.test((b.innerText ?? '').trim())));
  return q ? { title: q.getAttribute('aria-label'), text: q.innerText.replace(/\\s+/g, ' ').trim() } : null; })()`;
async function questionWithin(d, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const q = await d.eval(QUESTION).catch(() => null);
    if (q) return q;
    const s = await dialogState(d);
    if (/Rendering|%/.test(s.status ?? "")) return null;
    await sleep(250);
  }
  return null;
}
const answerQuestion = (d, q, label) => d.clickText(label, { sel: `[role=dialog][aria-label=${JSON.stringify(q.title)}] button` });

const QUESTION_TEXT = (scope, which) => `document.querySelector('${scope} [data-testid=${which}]')?.innerText?.replace(/\\s+/g, ' ').trim() ?? null`;
const CARD = '[aria-label="exports"]';
async function look(d, savedAt) {
  const s = await dialogState(d);
  const q = async (scope, which) => d.eval(QUESTION_TEXT(scope, which)).catch(() => null);
  return {
    at: round1((performance.now() - savedAt) / 1000),
    status: s.open ? s.status : null,
    pace: s.open ? s.pace : null,
    dialogStall: await q(DIALOG, "export-stall-question"),
    cardStall: await q(CARD, "export-stall-question"),
    dialogLong: await q(DIALOG, "export-long-run-question"),
    cardLong: await q(CARD, "export-long-run-question"),
  };
}
const percentOf = (text) => {
  const m = /(\d+)%/.exec(text ?? "");
  return m ? Number(m[1]) : null;
};
const ended = (l) => ["Done", "Failed", "Cancelled"].includes(l?.status ?? "");
const stalled = (l) => !!(l.dialogStall || l.cardStall);
const longAsked = (l) => !!(l.dialogLong || l.cardLong);
/** "under a minute" → 30, "about 4 min" → 240, "about 1 h 20 min" → 4800: the middle of what the words cover. */
function secondsSaid(text) {
  if (!text) return null;
  if (/under a minute/.test(text)) return 30;
  const m = /about (?:(\d+) h)?\s*(?:(\d+) min)?/.exec(text);
  return m && (m[1] || m[2]) ? (Number(m[1] ?? 0) * 60 + Number(m[2] ?? 0)) * 60 : null;
}

// ---- a person's steps ----
let app;
const made = [];
async function closeProject(d) {
  await d.key("Escape");
  if (await d.eval("location.pathname.startsWith('/p/')")) {
    await openMenu(d, "File", "Close Project");
    await d.waitFor("!location.pathname.startsWith('/p/')", 20_000);
    await sleep(500);
  }
}

/** File > New Project, named `sweep_qa115 <name> <time>`; the canvas is Auto (the first video clip sets it). */
async function newProject(d, name) {
  await closeProject(d);
  await openMenu(d, "File", "New Project…");
  const nameBox = 'input[placeholder="Project name…"]';
  await d.waitFor(`!!document.querySelector(${JSON.stringify(nameBox)})`);
  await d.click(nameBox);
  const full = `${PREFIX} ${name} ${new Date().toISOString().slice(11, 19).replaceAll(":", "")}`;
  await d.type(full);
  await d.clickText("Create", { sel: "button" });
  const id = await d.waitFor("location.pathname.startsWith('/p/') && decodeURIComponent(location.pathname.slice(3))", 120_000);
  await d.waitFor("!!document.querySelector('[data-track-id]')", 60_000);
  await sleep(800);
  made.push({ id, name: full });
  writeFileSync(path.join(runDir, "projects.json"), JSON.stringify(made, null, 1));
  return { id, name: full, dir: projectDir(id) };
}

const clipCount = (doc) => (doc?.tracks ?? []).reduce((n, t) => n + (t.clips ?? []).length, 0);

/** The library tile dragged onto the first video lane, near its start, with the pointer (the library's own drag). */
async function placeByDrag(d, project) {
  const before = clipCount(savedTimeline(project));
  const tile = await d.waitFor(
    `(() => { const b = [...document.querySelectorAll('aside button[title]')].find((e) => /\\.(mp4|mov)$/i.test((e.getAttribute('title') ?? '').split('\\n')[0]));
      if (!b) return null; b.scrollIntoView({ block: 'center' }); const r = b.getBoundingClientRect(); return r.width > 0 ? { x: r.x + r.width / 2, y: r.y + r.height / 2 } : null; })()`,
    60_000,
  );
  const lane = await d.waitFor(
    `(() => { const l = document.querySelector("[data-artdaddy-drop='track'][data-track-kind='video']"); if (!l) return null;
      const r = l.getBoundingClientRect(); return { x: r.x, y: r.y + r.height / 2, w: r.width }; })()`,
    30_000,
  );
  const to = { x: lane.x + 6, y: lane.y };
  await mouse(d.cdp, "mouseMoved", tile.x, tile.y, { button: "none", buttons: 0 });
  await mouse(d.cdp, "mousePressed", tile.x, tile.y, { clickCount: 1, buttons: 1 });
  for (let i = 1; i <= 16; i++) {
    await mouse(d.cdp, "mouseMoved", tile.x + ((to.x - tile.x) * i) / 16, tile.y + ((to.y - tile.y) * i) / 16, { buttons: 1 });
    await sleep(25);
  }
  await sleep(150);
  await mouse(d.cdp, "mouseReleased", to.x, to.y, { clickCount: 1, buttons: 0 });
  const end = Date.now() + 30_000;
  while (clipCount(savedTimeline(project)) <= before) {
    if (Date.now() > end) throw new Error("the dragged clip never reached the saved timeline");
    await sleep(200);
  }
  await sleep(1000);
  const clip = (savedTimeline(project)?.tracks ?? []).flatMap((t) => t.clips ?? [])[0];
  return { timeline_in: clip?.timeline_in, timeline_out: clip?.timeline_out };
}

async function projectWith(d, name, file) {
  const p = await newProject(d, name);
  await importFiles(d, p, [file]);
  p.clip = await placeByDrag(d, p);
  return p;
}

/** Press Export, answer Save As, and answer a heads-up if one comes (its words kept). */
async function startExport(d, file, { onQuestion = "Continue" } = {}) {
  await pressInDialog(d, "Export");
  const answer = saveAs(app.pid, file, { timeoutMs: 180_000 });
  if (!answer.ok) throw new Error(`Save As: ${answer.reason ?? JSON.stringify(answer)}`);
  const savedAt = performance.now();
  const question = await questionWithin(d, 8000);
  if (question) await answerQuestion(d, question, onQuestion);
  return { savedAt, question };
}

async function waitEnd(d, savedAt, ms = 900_000, looks = null) {
  const end = Date.now() + ms;
  for (;;) {
    const l = await look(d, savedAt);
    looks?.push(l);
    if (ended(l)) return l;
    if (Date.now() > end) throw new Error(`no end within ${ms} ms: ${JSON.stringify(l)}`);
    await sleep(250);
  }
}

/** One export of the open project to `name`, start to end, with what the dialog said first. */
async function exportOnce(d, row, name, { mode = "open" } = {}) {
  control(mode);
  const said = await expected(d);
  const file = path.join(outDir, name);
  const { savedAt, question } = await startExport(d, file);
  const end = await waitEnd(d, savedAt);
  const took = (performance.now() - savedAt) / 1000;
  time(`${row}.save-to-done`, took * 1000);
  await pressInDialog(d, "Close").catch(() => {});
  await sleep(1500);
  return { said, question, took: round1(took), status: end.status, file };
}

async function encoderGone(ms = 30_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (exportProcesses().length === 0) return true;
    await sleep(250);
  }
  return false;
}

/** The app's window: minimised (6) or shown again (9). */
function showWindow(pid, how) {
  const script = `Add-Type -Namespace QaWin -Name U -MemberDefinition '[DllImport("user32.dll")] public static extern bool ShowWindow(System.IntPtr h, int c); [DllImport("user32.dll")] public static extern bool IsIconic(System.IntPtr h);'; $h = (Get-Process -Id ${Number(pid)}).MainWindowHandle; [void][QaWin.U]::ShowWindow($h, ${Number(how)}); Start-Sleep -Milliseconds 400; "$([int64]$h) $([QaWin.U]::IsIconic($h))"`;
  const r = spawnSync("powershell", ["-NoProfile", "-Command", script], { encoding: "utf8", windowsHide: true });
  const [h, iconic] = (r.stdout || "").trim().split(/\s+/);
  return { hwnd: Number(h), minimized: iconic === "True", error: (r.stderr || "").trim().slice(0, 200) };
}

const NATIVE_JOBS = `window.__TAURI_INTERNALS__.invoke('jobs_list').then((list) => list.map((j) => ({ id: j.id, lane: j.lane, state: j.state })), (e) => 'refused: ' + String(e))`;

async function reloadPage(d) {
  await d.cdp.send("Page.reload", { ignoreCache: false });
  await sleep(3000);
  const back = await app.alive();
  await back.waitFor(`[...document.querySelectorAll('button')].some((b) => (b.innerText ?? '').trim() === 'File')`, 120_000);
  await sleep(1500);
  return back;
}

// ---- the rows ----
const P = () => busyClip(fixtures, { seconds: 3, width: 1280, height: 720 });
const Q = () => colourClip(fixtures, { colour: "red", seconds: 1200, width: 1280, height: 720 });
const LONG = () => busyClip(fixtures, { seconds: 30, width: 1280, height: 720 });

async function rowLook(d) {
  const p = await projectWith(d, "look", P());
  const said = await expected(d);
  await d.key("Escape");
  const page = await d.eval(`({ error: /Something went wrong/.test(document.body.innerText), path: location.pathname })`);
  check("look", "a history saved by the other build loads: the page works and the dialog says an expectation", said !== null && !page.error, { said, page });
  report.rowsRun.look = { project: p.id, said, history: brief(await historyOf(d)) };
}

async function rowBackstop(d) {
  const before = await historyOf(d);
  const p = await projectWith(d, "backstop", P());
  const run = await exportOnce(d, "backstop", "backstop.mp4");
  const after = await historyOf(d);
  const saidAfter = await expected(d);
  const dialogAfter = (await dialogState(d)).all;
  await d.key("Escape");
  const worst = (h) => Math.max(0, ...h.filter((c) => (c.encoder ?? "x264-crf") === "x264-crf" && Math.round(c.workload?.durationSeconds ?? 0) === 3).map((c) => c.elapsedSeconds));
  report.rowsRun.backstop = { project: p.id, run, before: brief(before), after: brief(after), saidAfter, dialogAfter };
  check("backstop", "the export finished", run.status === "Done", run.status);
  check("backstop", "Export then expects a sane time for P (under two minutes)", (secondsSaid(saidAfter) ?? Infinity) <= 120, saidAfter);
  note("backstop", `the run was learned under ${after.length > before.length ? after.at(-1).encoder ?? "x264-crf" : "nothing"}; the slowest x264-crf sample of P: ${round1(worst(before))} s before, ${round1(worst(after))} s after`);
}

async function rowNormal(d) {
  const before = await historyOf(d);
  const p = await projectWith(d, "normal", P());
  const runs = [];
  for (const n of [1, 2]) runs.push(await exportOnce(d, "normal", `normal-${n}.mp4`));
  const third = await expected(d);
  await d.key("Escape");
  const after = await historyOf(d);
  const added = after.slice(before.length);
  const files = [];
  for (const r of runs) files.push({ name: path.basename(r.file), sha256: await sha256(r.file), duration: probe(r.file).duration, decodes: decodesCleanly(r.file).ok });
  report.rowsRun.normal = { project: p.id, clip: p.clip, runs, third, added: brief(added), files };
  check("normal", "both exports finished", runs.every((r) => r.status === "Done"), runs.map((r) => r.status).join(", "));
  check("normal", "each export added one sample to the history", added.length === 2, `${before.length} -> ${after.length}`);
  const learned = added.map((c) => round1(c.elapsedSeconds));
  check("normal", "each learned time is the export's own (at most its Save-to-Done, and within 3 s of it)", learned.length === 2 && learned.every((e, i) => e <= runs[i].took + 0.5 && e >= runs[i].took - 3), { learned, took: runs.map((r) => r.took) });
  check("normal", "Export then expects a time near the real one", (secondsSaid(third) ?? Infinity) <= 60, third);
  if (added[0]) writeFileSync(path.join(estimateRoot, "p-sample.json"), JSON.stringify(added[0], null, 1));
}

async function rowShortStall(d) {
  const p = await projectWith(d, "shortstall", P());
  const base = await exportOnce(d, "shortstall", "short-base.mp4");
  // Held long enough that the run takes more than 8 times a normal one, short enough that what it teaches stays under a
  // minute (past a minute the app picks the faster setting for P, another encoder, and the next run is of another kind).
  const holdS = Math.round(Math.min(50, Math.max(20, 8 * base.took + 12 - base.took)));
  const before = await historyOf(d);
  control("suspend");
  const said = await expected(d);
  const file = path.join(outDir, "short-held.mp4");
  const { savedAt } = await startExport(d, file);
  const looks = [];
  while ((performance.now() - savedAt) / 1000 < holdS) {
    looks.push(await look(d, savedAt));
    await sleep(2000);
  }
  control("open");
  const end = await waitEnd(d, savedAt, 300_000, looks);
  const took = round1((performance.now() - savedAt) / 1000);
  await pressInDialog(d, "Close").catch(() => {});
  await sleep(1500);
  const mid = await historyOf(d);
  const saidMid = await expected(d);
  await d.key("Escape");
  const next = await exportOnce(d, "shortstall", "short-next.mp4");
  const after = await historyOf(d);
  const saidAfter = await expected(d);
  await d.key("Escape");
  const held = mid.slice(before.length);
  const heldNow = held.length === 1 ? after.find((c) => c.elapsedSeconds === held[0].elapsedSeconds) : undefined;
  const counted = !!heldNow && heldNow.timing !== "disproved";
  report.rowsRun.shortstall = { project: p.id, base: base.took, holdS, said, took, status: end.status, asked: looks.some(stalled), learned: brief(held), saidMid, next: next.took, saidAfter, heldAfter: brief(heldNow ? [heldNow] : []), counted, after: brief(after) };
  check("shortstall", "the held export finished without a question (the rule waits 3 min)", end.status === "Done" && !looks.some(stalled), `${took} s`);
  note("shortstall", `held ${holdS} s: learned ${JSON.stringify(brief(held))}; Export then said "${saidMid}"; the next normal export took ${next.took} s; afterwards the held sample is ${heldNow ? `kept, its time ${counted ? "STILL COUNTED" : "disproved"}` : "gone"}; Export now says "${saidAfter}"`);
}

async function rowStall(d) {
  const before = await historyOf(d);
  const p = await projectWith(d, "stall", P());
  const saidBefore = await expected(d);
  const file = path.join(outDir, "stalled.mp4");
  control("duty 50 1000");
  const { savedAt, question: heads } = await startExport(d, file);
  const looks = [];
  let l;
  for (;;) {
    l = await look(d, savedAt);
    looks.push(l);
    if ((percentOf(l.status) ?? 0) >= 10 || ended(l)) break;
    if (l.at > 600) throw new Error("the export never reached 10 %");
    await sleep(250);
  }
  if (ended(l)) throw new Error(`it ended before it could be held: ${l.status}`);
  control("suspend");
  const heldAt = l.at;
  note("stall", `encoder suspended at ${heldAt} s (${l.status})`);
  for (;;) {
    l = await look(d, savedAt);
    looks.push(l);
    if (stalled(l) || ended(l) || l.at - heldAt > 480) break;
    await sleep(2000);
  }
  const askedAfter = round1(l.at - heldAt);
  time("stall.stood-still-to-question", askedAfter * 1000);
  check("stall", "the no-progress question came 175 to 240 s after the export stood still", stalled(l) && askedAfter >= 175 && askedAfter <= 240, `${askedAfter} s`);
  check("stall", 'its words, on the card and in the dialog: "No progress for N min / Keep waiting / Stop"', /^No progress for \d+ min\s*Keep waiting\s*Stop$/.test(l.dialogStall ?? "") && /^No progress for \d+ min\s*Keep waiting\s*Stop$/.test(l.cardStall ?? ""), `dialog "${l.dialogStall}" | card "${l.cardStall}"`);
  await d.clickText("Keep waiting", { sel: `${DIALOG} [data-testid=export-stall-question] button` });
  const keptAt = round1((performance.now() - savedAt) / 1000);
  await sleep(3000);
  const afterKeep = await look(d, savedAt);
  looks.push(afterKeep);
  check("stall", "Keep waiting takes the question away and the export goes on", !stalled(afterKeep) && !ended(afterKeep), JSON.stringify(afterKeep));
  control("open");
  const movedAt = round1((performance.now() - savedAt) / 1000);
  const end = await waitEnd(d, savedAt, 600_000, looks);
  const took = round1((performance.now() - savedAt) / 1000);
  time("stall.save-to-done", took * 1000);
  check("stall", "the stalled export finished", end.status === "Done", end.status);
  check("stall", "the question never came back once it moved", !looks.filter((x) => x.at > keptAt + 2).some(stalled), "");
  await pressInDialog(d, "Close").catch(() => {});
  await sleep(2000);
  const after = await historyOf(d);
  const added = after.slice(before.length);
  const saidAfter = await expected(d);
  const dialogAfter = (await dialogState(d)).all;
  await d.key("Escape");
  writeFileSync(path.join(runDir, "stall-looks.json"), JSON.stringify(looks, null, 1));
  const out = { project: p.id, saidBefore, heads, heldAt, askedAfter, question: l.dialogStall, keptAt, movedAt, took, added: brief(added), saidAfter, dialogAfter };
  report.rowsRun.stall = out;
  note("stall", `held at ${heldAt} s, asked ${askedAfter} s later, Keep waiting at ${keptAt} s, moved at ${movedAt} s, Done at ${took} s; the history gained ${JSON.stringify(brief(added))}; Export for the same project then said "${saidAfter}" (before the stall: "${saidBefore}")`);
  // Q: the same kind, 400 times longer.
  const q = await projectWith(d, "long", Q());
  const saidLong = await expected(d);
  await pressInDialog(d, "Export");
  const answer = saveAs(app.pid, path.join(outDir, "long.mp4"), { timeoutMs: 180_000 });
  if (!answer.ok) throw new Error(`Save As: ${answer.reason ?? JSON.stringify(answer)}`);
  const asked = await questionWithin(d, 10_000);
  if (asked) await answerQuestion(d, asked, "Cancel");
  else {
    await sleep(1500);
    await pressInDialog(d, "Cancel render").catch((e) => note("stall", `the long export's cancel: ${e.message}`));
    await encoderGone(30_000);
  }
  await sleep(1500);
  await pressInDialog(d, "Close").catch(() => {});
  await d.key("Escape");
  out.long = { project: q.id, saidLong, asked };
  note("stall", `Q (1200 s, the same kind): Export said "${saidLong}"; after Save As: ${asked ? `"${asked.title}": ${asked.text}` : "no question"}`);
}

/** A saved history: a heavy project's sample (gentle rung, a high memory peak, slow) and a later light one of the same shape
 *  that took less than an eighth of its time. Their time per second of video stays under the line where the app picks the
 *  faster setting for P, so P's export is of this kind. */
function heavyHistory(template) {
  const workload = { ...template.workload, durationSeconds: 300 };
  const base = { ...template, workload, finalBytes: template.finalBytes * 100 };
  return [
    { ...base, elapsedSeconds: 590, memoryBytes: Math.round(2.5 * GIB), rung: 1 },
    { ...base, elapsedSeconds: 60, memoryBytes: Math.round(0.3 * GIB), rung: 1 },
  ];
}

async function rowHeavy(d) {
  const tplFile = path.resolve(arg("seed-template", path.join(estimateRoot, "p-sample.json")));
  let template = existsSync(tplFile) ? JSON.parse(readFileSync(tplFile, "utf8")) : null;
  if (!template) {
    await projectWith(d, "template", P());
    await exportOnce(d, "heavy", "template.mp4");
    template = (await historyOf(d)).at(-1);
    note("heavy", `made a template sample: ${JSON.stringify(brief([template]))}`);
  }
  const seeded = heavyHistory(template);
  await closeProject(d);
  await d.eval(`localStorage.setItem('${KEY}', ${JSON.stringify(JSON.stringify(seeded))}), 'seeded'`);
  // The page reads the saved history as it loads.
  d = await reloadPage(d);
  const p = await projectWith(d, "heavy", P());
  const said = await expected(d);
  const { savedAt } = await startExport(d, path.join(outDir, "heavy.mp4"));
  const commands = [];
  const stop = Date.now() + 600_000;
  let end;
  for (;;) {
    for (const proc of exportProcesses())
      if (!commands.some((c) => c.pid === proc.pid)) commands.push({ pid: proc.pid, cmd: String(proc.cmd).replace(/ftp:\/\/export:[^@\s"]+@/g, "ftp://export:…@") });
    end = await look(d, savedAt);
    if (ended(end)) break;
    if (Date.now() > stop) throw new Error("the heavy-shaped export did not end");
    await sleep(150);
  }
  await pressInDialog(d, "Close").catch(() => {});
  await sleep(2000);
  const after = await historyOf(d);
  const newest = after.at(-1);
  const threads = commands.map((c) => [...c.cmd.matchAll(/-threads(?::v)?\s+(\d+)|threads=(\d+)/g)].map((m) => m[1] ?? m[2]).join("/"));
  report.rowsRun.heavy = { project: p.id, seeded: brief(seeded), said, status: end.status, after: brief(after), threads };
  writeFileSync(path.join(runDir, "heavy-commands.json"), JSON.stringify(commands, null, 1));
  check("heavy", "the heavy-shaped export finished (no memory stop)", end.status === "Done", end.status);
  check("heavy", "the planner picked the gentle rung (the run's own sample says rung 1)", (newest?.rung ?? 0) === 1, JSON.stringify(brief([newest])));
  check("heavy", "the heavy project's memory peak is still in the saved history afterwards", after.some((c) => (c.memoryBytes ?? 0) >= 2 * GIB), JSON.stringify(brief(after)));
  note("heavy", `the export's thread counts (-threads per command): ${threads.join(" | ")}`);
}

async function rowReload(d) {
  const before = await historyOf(d);
  const p = await projectWith(d, "reload", P());
  control("duty 50 1000");
  const said = await expected(d);
  const file = path.join(outDir, "reloaded.mp4");
  const { savedAt } = await startExport(d, file);
  let l;
  for (;;) {
    l = await look(d, savedAt);
    if ((percentOf(l.status) ?? 0) >= 15 || ended(l)) break;
    await sleep(250);
  }
  if (ended(l)) throw new Error(`it ended before the reload: ${l.status}`);
  note("reload", `the page is reloaded at ${l.at} s (${l.status})`);
  d = await reloadPage(d);
  control("open");
  const stop = Date.now() + 300_000;
  let jobs;
  for (;;) {
    jobs = await d.eval(NATIVE_JOBS).catch((e) => `unreadable: ${e.message}`);
    const running = Array.isArray(jobs) && jobs.some((j) => j.lane === "export" && /running|queued/i.test(String(j.state)));
    if ((!running && existsSync(file)) || Date.now() > stop) break;
    await sleep(1000);
  }
  await sleep(8000);
  const after = await historyOf(d);
  report.rowsRun.reload = { project: p.id, said, reloadedAt: l.at, jobs, size: existsSync(file) ? statSync(file).size : null, added: brief(after.slice(before.length)) };
  check("reload", "the export the reloaded page took over still delivered its file", existsSync(file) && statSync(file).size > 0, file);
  check("reload", "and taught the history nothing", after.length === before.length, `${before.length} -> ${after.length}: ${JSON.stringify(brief(after.slice(before.length)))}`);
}

async function rowRelaunch(d) {
  const p = await projectWith(d, "relaunch", P());
  const one = await exportOnce(d, "relaunch", "first.mp4");
  renameSync(one.file, path.join(outDir, "moved away.mp4"));
  const two = await exportOnce(d, "relaunch", "second.mp4");
  await sleep(4000);
  const before = await historyOf(d);
  await openMenu(d, "File", "Exit");
  const quit = await app.waitExit(30_000);
  check("relaunch", "the app quits", quit);
  if (!quit) await app.stop();
  const start = await app.launch("relaunch: after quit");
  time("relaunch.to-menu", start.ms);
  d = app.d;
  if (!(await d.eval("location.pathname.startsWith('/p/')"))) await d.clickText(p.name, { sel: "button", ms: 30_000 });
  await d.waitFor("!!document.querySelector('[data-track-id]')", 60_000);
  await sleep(6000);
  await openExportDialog(d);
  const s = await dialogState(d);
  await d.key("Escape");
  const after = await historyOf(d);
  report.rowsRun.relaunch = { project: p.id, took: [one.took, two.took], queueAfter: s.queue, before: before.length, after: after.length, added: brief(after.slice(before.length)) };
  check("relaunch", "the restart teaches the time estimate nothing", after.length === before.length, `${before.length} -> ${after.length}: ${JSON.stringify(brief(after.slice(before.length)))}`);
  note("relaunch", `the queue after the restart (art-daddy/backlog#87): ${JSON.stringify(s.queue)}`);
}

async function rowMinimised(d) {
  const before = await historyOf(d);
  const p = await projectWith(d, "minimised", LONG());
  control("duty 10 1000");
  const said = await expected(d);
  await d.eval(`(() => { const t = window.__qa115 = { last: Date.now(), maxGap: 0, gaps: [], vis: [[Date.now(), document.visibilityState]] };
    setInterval(() => { const n = Date.now(); const g = n - t.last; if (g > t.maxGap) t.maxGap = g; if (g > 2500) t.gaps.push([n, g]); t.last = n; }, 1000);
    document.addEventListener('visibilitychange', () => t.vis.push([Date.now(), document.visibilityState])); return 'probe in'; })()`);
  const file = path.join(outDir, "minimised.mp4");
  const { savedAt } = await startExport(d, file);
  let l;
  for (;;) {
    l = await look(d, savedAt);
    if ((percentOf(l.status) ?? 0) >= 1 || ended(l)) break;
    await sleep(500);
  }
  const win = showWindow(app.pid, 6);
  const minimisedAt = performance.now();
  note("minimised", `minimised at ${round1((minimisedAt - savedAt) / 1000)} s (${l.status}): ${JSON.stringify(win)}`);
  let sped = null;
  let encoderEnd = null;
  let encoderSeen = false;
  let lastLook = 0;
  const looks = [];
  for (;;) {
    const running = exportProcesses().length > 0;
    if (running) encoderSeen = true;
    if (encoderSeen && !running && encoderEnd === null) encoderEnd = performance.now();
    const minimisedFor = (performance.now() - minimisedAt) / 1000;
    if (sped === null && minimisedFor >= 330) {
      control("open");
      sped = round1((performance.now() - savedAt) / 1000);
    }
    if (performance.now() - lastLook > 30_000) {
      lastLook = performance.now();
      looks.push({ minimisedFor: round1(minimisedFor), ...(await look(d, savedAt)), vis: await d.eval("document.visibilityState").catch(() => null) });
    }
    if ((encoderEnd !== null && performance.now() - encoderEnd > 15_000) || minimisedFor > 1500) break;
    await sleep(1000);
  }
  const timer = await d.eval("JSON.parse(JSON.stringify(window.__qa115))").catch((e) => `unreadable: ${e.message}`);
  const minimisedFor = round1((performance.now() - minimisedAt) / 1000);
  const back = showWindow(app.pid, 9);
  await sleep(2000);
  const end = await waitEnd(d, savedAt, 300_000);
  const took = round1((performance.now() - savedAt) / 1000);
  await pressInDialog(d, "Close").catch(() => {});
  await sleep(2000);
  const after = await historyOf(d);
  const added = after.slice(before.length);
  const encoderSpan = encoderEnd === null ? null : round1((encoderEnd - savedAt) / 1000);
  report.rowsRun.minimised = { project: p.id, said, minimisedFor, sped, encoderEnd: encoderSpan, took, status: end.status, win, back, timer, looks, added: brief(added) };
  check("minimised", "the window stayed minimised for more than five minutes of the export", minimisedFor > 300 && win.minimized, `${minimisedFor} s`);
  check("minimised", "the export finished", end.status === "Done", end.status);
  if (added.length === 0) note("minimised", "NOT LEARNED (acceptable): the run taught the history nothing");
  else
    check("minimised", "LEARNED, and its time is the export's own: not over Save-to-encoder-end plus 30 s, not under it", added.length === 1 && encoderSpan !== null && added[0].elapsedSeconds <= encoderSpan + 30 && added[0].elapsedSeconds >= encoderSpan - 2, { learned: round1(added[0].elapsedSeconds), encoderEnd: encoderSpan, took });
  note("minimised", `page timer: longest gap ${timer?.maxGap} ms; gaps over 2.5 s: ${JSON.stringify(timer?.gaps?.slice(0, 12))}; visibility: ${JSON.stringify(timer?.vis)}`);
}

/** The page's clock runs 60 times faster and each 5 s interval made from now on comes every 250 ms (a 15 s step of the fast
 *  clock, under the 30 s the export watch reads as the PC asleep): four hours pass in four minutes. A release build has no
 *  module names in its stacks, so every 5 s interval made meanwhile is sped up, not only the export watch's. */
const FAST_CLOCK = `(() => { if (window.__qaClock) return 'already in'; const realNow = Date.now.bind(Date); const realSet = window.setInterval.bind(window);
  const t0 = realNow(); const clock = window.__qaClock = { rate: 60, t0, fast: 0 };
  Date.now = () => { const r = realNow(); return r + (r - t0) * (clock.rate - 1); };
  window.setInterval = function (fn, ms, ...rest) { if (ms === 5000) { clock.fast++; return realSet(fn, 250, ...rest); } return realSet(fn, ms, ...rest); };
  return 'fast clock in'; })()`;

async function rowFourHours(d) {
  const before = await historyOf(d);
  const p = await projectWith(d, "fourhours", LONG());
  control("duty 10 1000");
  const said = await expected(d);
  note("fourhours", await d.eval(FAST_CLOCK));
  const { savedAt } = await startExport(d, path.join(outDir, "fourhours.mp4"));
  const looks = [];
  let l;
  for (;;) {
    l = await look(d, savedAt);
    looks.push(l);
    if (longAsked(l) || ended(l) || l.at > 600) break;
    await sleep(2000);
  }
  const fakeS = await d.eval("Math.round((Date.now() - window.__qaClock.t0) / 1000)").catch(() => null);
  check("fourhours", 'the four-hour question came, on the card and in the dialog: "Still exporting after 4 hours / Keep going / Stop"', /^Still exporting after 4 hours\s*Keep going\s*Stop$/.test(l.dialogLong ?? "") && /^Still exporting after 4 hours\s*Keep going\s*Stop$/.test(l.cardLong ?? ""), `at ${l.at} s real, ${fakeS} s on the page clock: dialog "${l.dialogLong}" | card "${l.cardLong}"`);
  if (longAsked(l)) {
    await d.clickText("Keep going", { sel: `${DIALOG} [data-testid=export-long-run-question] button` });
    const keptAt = (await look(d, savedAt)).at;
    for (const until = Date.now() + 60_000; Date.now() < until; ) {
      looks.push(await look(d, savedAt));
      await sleep(2000);
    }
    check("fourhours", "Keep going takes it away for good (a fast hour later it has not come back) and the export goes on", !looks.filter((x) => x.at > keptAt + 2).some(longAsked) && !ended(looks.at(-1)), JSON.stringify(looks.at(-1)));
  }
  control("open");
  const end = await waitEnd(d, savedAt, 600_000, looks);
  await pressInDialog(d, "Close").catch(() => {});
  await sleep(2000);
  const after = await historyOf(d);
  report.rowsRun.fourhours = { project: p.id, said, fakeS, status: end.status, added: brief(after.slice(before.length)) };
  writeFileSync(path.join(runDir, "fourhours-looks.json"), JSON.stringify(looks, null, 1));
  check("fourhours", "the export finished", end.status === "Done", end.status);
  note("fourhours", `the history gained ${JSON.stringify(brief(after.slice(before.length)))}`);
  // The page is loaded again, which takes the fast clock away.
  await closeProject(d);
  await reloadPage(d);
}

// ---- clean-up ----
/** The Delete button on this project's row of Open Project (the list holds the owner's projects too: only this exact name). */
const DELETE_OF = (name) => `[...document.querySelectorAll('button[title="Delete"]')].find((x) => [...(x.parentElement?.querySelectorAll('button') ?? [])].some((b) => (b.innerText ?? '').trim() === ${JSON.stringify(name)}))`;

async function removeProject(d, proj) {
  await closeProject(d);
  await openMenu(d, "File", "Open Project…");
  await d.waitFor(`!!${DELETE_OF(proj.name)}`, 20_000);
  const at = await d.eval(`(() => { const del = ${DELETE_OF(proj.name)}; if (!del) return null; del.scrollIntoView({ block: 'center' });
    const r = del.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
  if (!at) throw new Error(`no Delete on the row of ${proj.name}`);
  await d.clickAtPoint(at.x, at.y);
  const box = nativeDialog(app.pid, ["-Kind", "message", "-Title", "ArtDaddy", "-Button", "OK", "-TimeoutMs", "30000"]);
  if (!box.ok) throw new Error(`the Delete box: ${box.reason ?? JSON.stringify(box)}`);
  await d.waitFor(`!${DELETE_OF(proj.name)}`, 20_000).catch(() => {});
  await d.key("Escape");
  await sleep(500);
  return { id: proj.id, folderGone: !existsSync(projectDir(proj.id)) };
}

function purgeRecycleBin(ids) {
  const mine = ids.filter((x) => x.startsWith(`${PREFIX}_`));
  if (!mine.length) return 0;
  const r = spawnSync(
    "powershell",
    ["-NoProfile", "-Command",
      `$ids = @(${mine.map((x) => `'${x}'`).join(",")}); $s = New-Object -ComObject Shell.Application; $b = $s.NameSpace(10); $n = 0; foreach ($i in @($b.Items() | Where-Object { $ids -contains $_.Name })) { $r = $i.Path; $leaf = Split-Path $r -Leaf; $meta = Join-Path (Split-Path $r) ('$I' + $leaf.Substring(2)); Remove-Item -LiteralPath $r -Recurse -Force; if (Test-Path -LiteralPath $meta) { Remove-Item -LiteralPath $meta -Force }; $n++ }; $n`],
    { encoding: "utf8" },
  );
  return Number(r.stdout.trim()) || 0;
}

async function main() {
  const modelVars = Object.keys(process.env).filter((k) => /AZURE|GOOGLE|OPENAI|VERTEX/i.test(k));
  if (modelVars.length) throw new Error(`refusing to run with model variables set: ${modelVars.join(", ")}`);
  if (!shellDir || !existsSync(path.join(shellDir, "artdaddy.exe"))) throw new Error(`no staged shell in ${shellDir}`);
  if (!existsSync(path.join(dist, "index.html"))) throw new Error(`no built page in ${dist}`);
  const shellInfo = JSON.parse(readFileSync(path.join(shellDir, "build.json"), "utf8"));
  const pageInfo = JSON.parse(readFileSync(path.join(dist, "qa-build.json"), "utf8"));
  report.build = { page: pageInfo, shell: { head: shellInfo.head, clean: shellInfo.clean, identifier: shellInfo.identifier, exeSha256: shellInfo.exeSha256, builtAt: shellInfo.builtAt, shim: !!shellInfo.shim }, profile };
  const linkBefore = signInLinkTarget();
  report.journalSetAside = clearJournal(path.join(runDir, "journal-before"));
  control("open");
  const backend = await startBackend(API_PORT);
  const { preview } = await import("vite");
  const server = await preview({ root, configFile: false, logLevel: "warn", build: { outDir: dist }, preview: { host: "127.0.0.1", port: PAGE_PORT, strictPort: true } });
  app = new App(runDir);
  app.webviewDir = profile;
  mkdirSync(profile, { recursive: true });
  try {
    const boot = await app.launch("first launch");
    time("app.launch.to-menu", boot.ms);
    const d = app.d;
    report.build.version = await d.eval("window.__TAURI_INTERNALS__.invoke('plugin:app|version')");
    report.build.identifierReported = await d.eval("window.__TAURI_INTERNALS__.invoke('plugin:app|identifier')");
    report.build.devSeam = await d.eval("typeof window.__artdaddyTest");
    report.build.commandLine = spawnSync("powershell", ["-NoProfile", "-Command", `(Get-CimInstance Win32_Process -Filter "ProcessId=${app.pid}").CommandLine`], { encoding: "utf8" }).stdout.trim();
    report.build.windowTitle = spawnSync("powershell", ["-NoProfile", "-Command", `(Get-Process -Id ${app.pid}).MainWindowTitle`], { encoding: "utf8" }).stdout.trim();
    if (report.build.identifierReported !== IDENT) throw new Error(`the app reports ${report.build.identifierReported}, not ${IDENT}`);
    console.log(`page ${pageInfo.head.slice(0, 10)} (release build; dev seam: ${report.build.devSeam}) · shell ${String(shellInfo.head).slice(0, 10)} · v${report.build.version} · "${report.build.windowTitle}"`);
    report.histories.atStart = brief(await historyOf(d));
    note("start", `history at start: ${JSON.stringify(report.histories.atStart)}`);
    // The processor, not the graphics chip (Advanced settings > Graphics chip: Off, as this PC remembers it).
    await d.eval(`localStorage.setItem('artdaddy.chipPref.v1', 'off')`);
    const table = { look: rowLook, backstop: rowBackstop, normal: rowNormal, shortstall: rowShortStall, stall: rowStall, heavy: rowHeavy, reload: rowReload, relaunch: rowRelaunch, minimised: rowMinimised, fourhours: rowFourHours };
    for (const row of rows) {
      console.log(`\n▶ ${row}`);
      const t0 = performance.now();
      try {
        await table[row](await app.alive());
      } catch (e) {
        report.checks.push({ row, name: "the row ran to its end", ok: false, detail: String(e?.stack ?? e).slice(0, 1500) });
        console.log(`  threw: ${String(e?.message ?? e)}`);
        await app.d?.screenshot(path.join(runDir, `${row}-error.png`)).catch(() => {});
        control("open");
        if (exportProcesses().length) {
          await pressInDialog(app.d, "Cancel render").catch(() => {});
          await encoderGone(30_000);
        }
      }
      report.rowsRun[`${row}.ms`] = Math.round(performance.now() - t0);
      writeFileSync(path.join(runDir, "report.json"), JSON.stringify(report, null, 2));
    }
  } finally {
    control("open");
    try {
      if (!app.running()) await app.launch("clean-up");
      const d = await app.alive();
      report.histories.atEnd = brief(await historyOf(d));
      report.removed = [];
      for (const proj of made) report.removed.push(await removeProject(await app.alive(), proj).catch((e) => ({ id: proj.id, error: e.message })));
      // A quit, not a kill, so the web view writes its storage away (the next run may start from this history).
      await openMenu(await app.alive(), "File", "Exit");
      if (!(await app.waitExit(30_000))) report.notes.push("the app did not quit within 30 s: stopped");
    } catch (e) {
      report.cleanupError = String(e?.message ?? e);
    }
    await app.stop();
    report.recycleBinPurged = purgeRecycleBin(made.map((m) => m.id));
    await server.close();
    report.standIn = backend.seen;
    await backend.close();
    report.signInLink = { before: linkBefore, after: signInLinkTarget() };
    report.launches = app.launches;
  }
}

let failed = false;
try {
  await main();
} catch (e) {
  report.error = String(e?.stack ?? e);
  console.error(`run failed: ${report.error}`);
  failed = true;
}
report.ended = new Date().toISOString();
writeFileSync(path.join(runDir, "report.json"), JSON.stringify(report, null, 2));
const fails = report.checks.filter((c) => !c.ok);
console.log(`\n${report.checks.length - fails.length} passed, ${fails.length} failed; report ${path.join(runDir, "report.json")}`);
process.exit(failed || fails.length ? 1 : 0);
