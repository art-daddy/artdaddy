// QA of the export time estimate after a stall (art-daddy/backlog#366, art-daddy/artdaddy#115), in the REAL app with the
// page as a release build serves it (`vite build --mode e2e`, served at the shell's devUrl: no dev server, no dev seam).
// Judged on what a person sees and on what the app keeps. In the shipped dialog (the new settings view) nothing is said of
// the time before the click: a person reads it on the export card above the chat ("Expected: …, from earlier exports on
// this PC", shown only when it is sure: three exports of exactly its kind on this PC said it, and a rough guess is left
// out, art-daddy/backlog#366; and "Using a gentler setting to fit this PC's memory" for the gentle rung)
// and in the questions Export asks ("This export will take many hours"). What the app keeps is the export history in the
// web view's own storage (localStorage `artdaddy-export-calibration-v4`) and the delivered file. Every export runs on the
// processor (the Graphics chip switch at Off, as the export lane's stall journeys do), so the encoder a run is learned
// under does not depend on when the chip's test ends.
//
//   node e2e/desktop/export/estimate/run.mjs build-page --source <worktree> --out <dist>
//   node e2e/desktop/export/estimate/run.mjs stage-shell --out <folder>
//   node --experimental-websocket e2e/desktop/export/estimate/run.mjs run --label <name> --dist <dist> --shell <folder>
//        --rows <rows> [--profile <web view folder>] [--seed-template <sample.json>]
//
// rerun.ps1 beside this file does all three inside the real-app slot, and README.md says how to repeat a run on a commit.
// Without --profile each row starts on a fresh history of its own. The run folder (reports/qa/export/estimate/<label>-<time>)
// gets report.json (every check, time and history) and verdict.json ("verdict": "PASS" when every row asked for passed).
//
// Rows (comma-separated, run in the order given; P is 3 s of 720p, Q the same kind 400 times longer):
//   look        a history left by another build loads: the page works and Export opens
//   backstop    then two exports of P (the app picks the encoder): what they learned, what the history keeps, and what the
//               second one's card expects
//   normal      four exports of P: what each learned, that the third one's card says no time (two exports of P make a rough
//               guess, which the card leaves out), and what the fourth one's card expects
//   shortstall  after three exports of P, an export of P whose encoder is held for under a minute before its first picture (no
//               question: the rule waits 5 min there): what is learned of it, and do the exports of P after it expect P's own
//               time (under a minute)?
//   nearstall   after one normal export of P, an export of P held 4 min before its first picture (no question: the rule waits
//               5 min there), then Q: is it asked "This export will take many hours", and is its estimate hours?
//   underrule   a probe of what the rule leaves: after one normal export of P, P held 15 s before its first picture (under the
//               20 s a standstill must last), two normal exports of P, then Q: what is learned, does it count, what is Q told?
//   stall       the owner's case: after three normal exports of P, an export of P whose encoder stands still (the slow-PC shim
//               suspends it), the no-progress question, Keep waiting, it moves again and finishes; then Export again for P,
//               and for Q, pressing Export to see whether "This export will take many hours" is asked
//   heavy       an old saved history (a build before the rule): the heavy project's sample, gentle rung, a memory peak the
//               normal rung cannot fit; then a real export of a lighter project of the same shape; then the heavy project
//               exported again: is its estimate sane, which rung did the planner pick, did it finish?
//   sleep       the page stops running for 40 s (the debugger holds it: what a PC asleep looks like to the export's watch)
//               (a) while the export renders, (b) while its file is checked and saved: is either run learned?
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
// One web view folder for every row (--profile), or, without it, a fresh one for each row (the app is started again on it), so
// no row's history depends on the rows before it.
const profile = arg("profile") ? path.resolve(arg("profile")) : null;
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
        // Its run's longest standstill the watch could not call waiting (art-daddy/artdaddy#121), when it had one.
        ...(c?.standstillSeconds ? { still: round1(c.standstillSeconds) } : {}),
      }))
    : h;
const ESTIMATE = `${DIALOG} [aria-label="export estimate"]`;

/** Open Export and read the line under the settings once it has settled (the same words four looks running). Only the
 *  0.28.0 dialog has that line (the server's `quick_route` off); the shipped settings view has none, and this is null. */
async function expected(d) {
  await openExportDialog(d);
  let last = null;
  let same = 0;
  const end = Date.now() + 12_000;
  while (Date.now() < end) {
    const now = await d.eval(`document.querySelector(${JSON.stringify(ESTIMATE)})?.innerText?.trim() ?? null`);
    same = now === last ? same + 1 : 0;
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
    if (/Rendering|%/.test(s.status ?? "") || ["Done", "Failed", "Cancelled"].includes(s.status ?? "")) return null;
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
/** The first time a card or a question names ("about 13 h 4 min", "about 19 min"), in seconds: a size named first is skipped. */
function timeSaid(text) {
  if (!text) return null;
  if (/under a minute/.test(text)) return 30;
  for (const m of text.matchAll(/about (?:(\d+) h)?\s*(?:(\d+) min)?/g)) if (m[1] || m[2]) return (Number(m[1] ?? 0) * 60 + Number(m[2] ?? 0)) * 60;
  return null;
}
/** What Q is told before it runs, held to the card's done-when (art-daddy/backlog#366): one bad sample no longer turns a later
 *  estimate into hours. Q is 400 times P, so P's own pace makes it tens of minutes. When that is over twice Q's length the app
 *  picks the faster setting for Q ("Using light compression to save time"), another kind with no sample yet, so the card shows
 *  no time at all: nothing is said of hours, and the detail says so. From fewer than three exports of P's kind on this PC Q's
 *  time is a rough guess, which the card leaves out as well: no time, so no hours either. */
const Q_HOURS_NOT = (row, long) => {
  const seconds = timeSaid(long.asked ? long.asked.text : long.card?.expected);
  const noTime = !long.asked && !long.card?.expected && !!long.card?.text;
  return check(
    row,
    "Q is not told hours: the time its question or card names is under an hour (no time is shown on the faster setting, or for a rough guess)",
    seconds !== null ? seconds < 3600 : noTime,
    long.asked ? `${long.asked.title}: ${long.asked.text}` : long.card?.expected ? `card "${long.card.expected}"` : `card "${long.card?.text ?? null}"`,
  );
};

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

/** Press Export, answer Save As, and answer a heads-up if one comes (its words kept). Then what the export card above the chat
 *  says of it: in the shipped dialog (the new settings view) nothing is said before the click, so the card's "Expected: …" line
 *  (shown only when it comes from this PC's earlier exports, never for a guess) and its rung line are where a person reads it. */
async function startExport(d, file, { onQuestion = "Continue", readCard = true } = {}) {
  await watchCard(d);
  const pressedAt = performance.now();
  await pressInDialog(d, "Export");
  const answer = saveAs(app.pid, file, { timeoutMs: 180_000 });
  if (!answer.ok) throw new Error(`Save As: ${answer.reason ?? JSON.stringify(answer)}`);
  const savedAt = performance.now();
  const question = readCard ? await questionWithin(d, 8000) : null;
  if (question) await answerQuestion(d, question, onQuestion);
  const card = readCard ? await cardOf(d, path.basename(file)) : null;
  return { pressedAt, savedAt, question, card };
}

/** Every line the export card shows for an export, kept by the page as it appears (a short export's row is gone again
 *  within a second or two, often before Save As has even closed on our side). */
const WATCH_CARD = `(() => { window.__qaSeen = []; const seen = new Set();
  const scan = () => { const card = document.querySelector('${CARD}'); if (!card) return;
    for (const row of [...card.querySelectorAll('[data-testid=export-card-status]')].map((s) => s.parentElement)) {
      if (!row) continue;
      const name = ((row.innerText ?? '').match(/Exporting \\u201c([^\\u201d]+)\\u201d/) ?? [])[1] ?? null;
      const expected = row.querySelector('[data-testid=export-card-expected]')?.innerText?.trim() ?? null;
      const rung = [...row.querySelectorAll('div')].map((x) => (x.innerText ?? '').trim()).find((t) => /gentle(r|st) setting to fit/.test(t)) ?? null;
      const key = name + '|' + expected + '|' + rung;
      if (!seen.has(key)) { seen.add(key); window.__qaSeen.push({ at: Date.now(), name, expected, rung, text: (row.innerText ?? '').replace(/\\s+/g, ' ').trim().slice(0, 400) }); } } };
  if (window.__qaObs) window.__qaObs.disconnect();
  window.__qaObs = new MutationObserver(scan);
  window.__qaObs.observe(document.body, { subtree: true, childList: true, characterData: true });
  scan(); return 'watching'; })()`;
const watchCard = (d) => d.eval(WATCH_CARD).catch(() => null);

/** What the card showed for `name` (kept by WATCH_CARD): its "Expected" line and its rung line, once they have come (up to
 *  `ms` while the export runs). */
async function cardOf(d, name, ms = 6000) {
  const end = Date.now() + ms;
  let best = null;
  let endedAt = null;
  while (Date.now() < end) {
    const rows = (await d.eval("window.__qaSeen ?? []").catch(() => [])).filter((r) => r.name === name);
    if (rows.length) {
      best = {
        expected: rows.map((r) => r.expected).find(Boolean) ?? null,
        rung: rows.map((r) => r.rung).find(Boolean) ?? null,
        text: rows.at(-1).text,
      };
      if (best.expected && best.rung) return best;
    }
    const s = await dialogState(d);
    if (["Done", "Failed", "Cancelled"].includes(s.status ?? "")) {
      // The export is over: the card has said all it will about it.
      endedAt ??= Date.now();
      if (rows.length || Date.now() - endedAt > 1000) return best;
    }
    await sleep(150);
  }
  return best;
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

/** One export of the open project to `name`, start to end, with what the card said of it. */
async function exportOnce(d, row, name, { mode = "open" } = {}) {
  control(mode);
  await expected(d);
  const file = path.join(outDir, name);
  const { pressedAt, savedAt, question, card } = await startExport(d, file);
  const end = await waitEnd(d, savedAt);
  const took = (performance.now() - savedAt) / 1000;
  // A short export can end while the Save As helper is still returning, so Save-to-Done can read near 0: the time the app
  // learns is bounded by Export-press-to-Done instead.
  const fromPress = (performance.now() - pressedAt) / 1000;
  time(`${row}.save-to-done`, took * 1000);
  await pressInDialog(d, "Close").catch(() => {});
  await sleep(1500);
  return { said: card?.expected ?? null, rungLine: card?.rung ?? null, card: card?.text ?? null, question, took: round1(took), fromPress: round1(fromPress), status: end.status, file };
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
const LIGHT = () => busyClip(fixtures, { seconds: 1, width: 1280, height: 720 });
const Q = () => colourClip(fixtures, { colour: "red", seconds: 1200, width: 1280, height: 720 });
const LONG = () => busyClip(fixtures, { seconds: 30, width: 1280, height: 720 });

async function rowLook(d) {
  const p = await projectWith(d, "look", P());
  await openExportDialog(d);
  const shown = (await dialogState(d)).all;
  await d.key("Escape");
  const page = await d.eval(`({ error: /Something went wrong/.test(document.body.innerText), path: location.pathname })`);
  check("look", "a history saved by the other build loads: the page works and Export opens", !!shown && !page.error, { page });
  report.rowsRun.look = { project: p.id, dialog: shown, history: brief(await historyOf(d)) };
}

async function rowBackstop(d) {
  const before = await historyOf(d);
  const p = await projectWith(d, "backstop", P());
  const run = await exportOnce(d, "backstop", "backstop.mp4");
  const mid = await historyOf(d);
  const again = await exportOnce(d, "backstop", "backstop-again.mp4");
  const after = await historyOf(d);
  const worst = (h) => Math.max(0, ...h.filter((c) => (c.encoder ?? "x264-crf") === "x264-crf" && Math.round(c.workload?.durationSeconds ?? 0) === 3 && c.timing !== "disproved").map((c) => c.elapsedSeconds));
  report.rowsRun.backstop = { project: p.id, run, again, before: brief(before), mid: brief(mid), after: brief(after) };
  check("backstop", "both exports finished", run.status === "Done" && again.status === "Done", `${run.status}, ${again.status}`);
  check("backstop", "the second export's card expects a sane time (not over two minutes for seconds)", (secondsSaid(again.said) ?? 0) <= 120, `card "${again.said}" (first: "${run.said}"); took ${run.took} s and ${again.took} s`);
  note("backstop", `learned under ${JSON.stringify(brief(after.slice(before.length)))}; the slowest counted x264-crf time of P: ${round1(worst(before))} s before, ${round1(worst(after))} s after`);
}

async function rowNormal(d) {
  const before = await historyOf(d);
  const p = await projectWith(d, "normal", P());
  const runs = [];
  // Four: three exports of P make its time sure (art-daddy/backlog#366: from three of exactly its kind); from two, the third
  // export's time is a rough guess, which the card leaves out.
  for (const n of [1, 2, 3, 4]) runs.push(await exportOnce(d, "normal", `normal-${n}.mp4`));
  const after = await historyOf(d);
  const added = after.slice(before.length);
  const files = [];
  for (const r of runs) files.push({ name: path.basename(r.file), sha256: await sha256(r.file), duration: probe(r.file).duration, decodes: decodesCleanly(r.file).ok });
  report.rowsRun.normal = { project: p.id, clip: p.clip, runs, added: brief(added), files };
  check("normal", "the exports finished", runs.every((r) => r.status === "Done"), runs.map((r) => r.status).join(", "));
  check("normal", "each export added one sample to the history", added.length === 4, `${before.length} -> ${after.length}`);
  const learned = added.map((c) => round1(c.elapsedSeconds));
  check("normal", "each learned time is a real span of that export (more than 0, at most Export-press-to-Done)", learned.length === 4 && learned.every((e, i) => e > 0 && e <= runs[i].fromPress + 0.5), { learned, fromPress: runs.map((r) => r.fromPress), saveToDone: runs.map((r) => r.took) });
  check("normal", "the third export's card says no time: two exports of P make a rough guess, which the card leaves out", !runs[2].said, `card "${runs[2].said}"`);
  check("normal", "the fourth export's card expects a time near the real one, from this PC's exports (three of P make it sure)", /^Expected: under a minute.*from earlier exports on this PC\.$/.test(runs[3].said ?? ""), `card "${runs[3].said}"; first "${runs[0].said}", second "${runs[1].said}", third "${runs[2].said}"`);
}

async function rowShortStall(d) {
  const p = await projectWith(d, "shortstall", P());
  // Three exports of P first, so that the card can say P's own time afterwards: from fewer of its kind the time is a rough guess,
  // which the card leaves out (art-daddy/backlog#366).
  const bases = [];
  for (const n of [1, 2, 3]) bases.push(await exportOnce(d, "shortstall", `short-base-${n}.mp4`));
  const base = bases.at(-1);
  const before = await historyOf(d);
  // Held long enough that the run takes more than 8 times a normal one and stands still past the rule's 20 s, short enough
  // that what it teaches stays under a minute (past a minute the app picks the faster setting for P, another encoder, and
  // the next run is of another kind). A normal one is P's learned time: Save-to-Done reads near 0 for an export this short.
  const normal = before.at(-1)?.elapsedSeconds ?? base.fromPress ?? 3;
  const holdS = Math.round(Math.min(50, Math.max(36, 8 * normal + 12)));
  control("suspend");
  await expected(d);
  const file = path.join(outDir, "short-held.mp4");
  const { savedAt, card: heldCard } = await startExport(d, file);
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
  const next = await exportOnce(d, "shortstall", "short-next.mp4");
  const after = await historyOf(d);
  const last = await exportOnce(d, "shortstall", "short-last.mp4");
  const held = mid.slice(before.length);
  const heldNow = held.length === 1 ? after.find((c) => c.elapsedSeconds === held[0].elapsedSeconds) : undefined;
  const counted = !!heldNow && heldNow.timing !== "disproved";
  report.rowsRun.shortstall = { project: p.id, base: { took: base.took, said: base.said, learned: round1(normal) }, holdS, heldCard: heldCard?.expected ?? null, took, status: end.status, asked: looks.some(stalled), learned: brief(held), next: { took: next.took, said: next.said }, last: { took: last.took, said: last.said }, heldAfter: brief(heldNow ? [heldNow] : []), counted, after: brief(after) };
  check("shortstall", "the held export finished without a question (the rule waits 5 min before the first picture)", end.status === "Done" && !looks.some(stalled), `${took} s`);
  note("shortstall", `held ${holdS} s (P's learned time ${round1(normal)} s; the held run took ${round1(took / normal)} times it): learned ${JSON.stringify(brief(held))}; the next export's card said "${next.said}" (took ${next.took} s); afterwards the held sample is ${heldNow ? `kept, its time ${counted ? "STILL COUNTED" : "disproved"}` : "gone"}; the export after that: card "${last.said}" (took ${last.took} s)`);
  // What the estimate keeps after the held export (art-daddy/backlog#366, row N): P's own time, not the hold's.
  check("shortstall", "after the next normal export of P the held one's time does not count (it was not learned, or that export disproved it)", !counted, `the held export taught ${JSON.stringify(brief(held))}; afterwards ${heldNow ? JSON.stringify(brief([heldNow])) : "no sample of it"}`);
  check("shortstall", "the two exports of P after the held one expect P's own time (under a minute), from this PC's exports", [next, last].every((r) => /^Expected: under a minute.*from earlier exports on this PC\.$/.test(r.said ?? "")), `cards "${next.said}", "${last.said}"`);
}

async function rowStall(d) {
  const p = await projectWith(d, "stall", P());
  // A PC that has exported P before, as the owner's had: after the stall the card can then say what P takes, not a guess. Three
  // times: from fewer exports of its kind the time is a rough guess, which the card leaves out (art-daddy/backlog#366).
  const bases = [];
  for (const n of [1, 2, 3]) bases.push(await exportOnce(d, "stall", `stall-base-${n}.mp4`));
  const base = bases.at(-1);
  const before = await historyOf(d);
  await expected(d);
  const file = path.join(outDir, "stalled.mp4");
  control("duty 50 1000");
  // The card is read later: the export must be caught near its start. It is held at the first progress the page shows while
  // rendering (its first picture is out, so the rule after the first picture applies): on 3 Dec that progress trailed the
  // encoder's own by most of a 3 s clip (the page at 20 % as the encoder finished), so a later hold can come too late.
  const { savedAt, question: heads } = await startExport(d, file, { readCard: false });
  const looks = [];
  let l;
  for (;;) {
    l = await look(d, savedAt);
    looks.push(l);
    if ((/Rendering and encoding/.test(l.status ?? "") && (percentOf(l.status) ?? 0) > 0) || ended(l)) break;
    if (l.at > 600) throw new Error("the export showed no rendering progress in 10 min");
    await sleep(250);
  }
  /** The hold came after the encoder's work: the progress the page shows lags the encoder's own (seen on 3 Dec, the page at 20 %
   *  as the encoder finished), so this attempt reached nothing the row tests and the lane runs it again (main). */
  const missed = (what) => {
    writeFileSync(path.join(runDir, "stall-looks-missed.json"), JSON.stringify(looks, null, 1));
    return Object.assign(new Error(`the export ${what}: the hold came after the encoder's work, so this attempt tested nothing`), { retry: true });
  };
  if (ended(l)) throw missed(`ended before it could be held (${l.status})`);
  control("suspend");
  const heldAt = l.at;
  note("stall", `encoder suspended at ${heldAt} s (${l.status})`);
  for (;;) {
    l = await look(d, savedAt);
    looks.push(l);
    if (stalled(l) || ended(l) || l.at - heldAt > 480) break;
    await sleep(2000);
  }
  if (ended(l) && l.at - heldAt < 30) throw missed(`ended ${round1(l.at - heldAt)} s after its encoder was to be held (${l.status})`);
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
  check("stall", "the stalled run's time does not count (it was not learned, or it is disproved)", added.every((c) => c.timing === "disproved"), `learned ${JSON.stringify(brief(added))}`);
  writeFileSync(path.join(runDir, "stall-looks.json"), JSON.stringify(looks, null, 1));
  // Export again for the same project: what the card expects now (and whether the app asks first), and what it then takes.
  const again = await exportOnce(d, "stall", "again.mp4");
  const afterAgain = await historyOf(d);
  const out = { project: p.id, base: { took: base.took, said: base.said }, heads, heldAt, askedAfter, question: l.dialogStall, keptAt, movedAt, took, added: brief(added), again, againLearned: brief(afterAgain.slice(after.length)) };
  report.rowsRun.stall = out;
  note("stall", `held at ${heldAt} s, asked ${askedAfter} s later, Keep waiting at ${keptAt} s, moved at ${movedAt} s, Done at ${took} s; the history gained ${JSON.stringify(brief(added))}; exported again: the card said "${again.said}"${again.question ? `, asked first "${again.question.title}"` : ""}, it took ${again.took} s, learned under ${JSON.stringify(brief(afterAgain.slice(after.length)))}`);
  check("stall", "exported again, the same project's card expects a time near its real one (under a minute)", /^Expected: under a minute/.test(again.said ?? "") && !again.question, `card "${again.said}", took ${again.took} s${again.question ? `; asked "${again.question.title}"` : ""}`);
  // Q: the same kind, 400 times longer.
  const q = await projectWith(d, "long", Q());
  await openExportDialog(d);
  await watchCard(d);
  await pressInDialog(d, "Export");
  const answer = saveAs(app.pid, path.join(outDir, "long.mp4"), { timeoutMs: 180_000 });
  if (!answer.ok) throw new Error(`Save As: ${answer.reason ?? JSON.stringify(answer)}`);
  const asked = await questionWithin(d, 10_000);
  let card = null;
  if (asked) await answerQuestion(d, asked, "Cancel");
  else {
    card = await cardOf(d, "long.mp4");
    await pressInDialog(d, "Cancel render").catch((e) => note("stall", `the long export's cancel: ${e.message}`));
    await encoderGone(30_000);
  }
  await sleep(1500);
  await pressInDialog(d, "Close").catch(() => {});
  await d.key("Escape");
  out.long = { project: q.id, asked, card };
  note("stall", `Q (1200 s, the same kind): after Save As ${asked ? `the app asked "${asked.title}": ${asked.text}` : `no question; the card said "${card?.expected}"`}`);
  check("stall", 'Q is not asked "This export will take many hours"', !asked || !/many hours/.test(asked.title), asked ? `${asked.title}: ${asked.text}` : `card "${card?.expected}"`);
  Q_HOURS_NOT("stall", out.long);
}

/** The heavy project's old measurement, as a build from before the rule saved it (no `timing`): P's own shape and length, run
 *  on the gentle rung with a memory peak the normal rung could never fit (2.5 GiB there converts to 11.25 GiB at the normal
 *  rung, over the 8 GiB an export may use whatever the PC has free: the memory is tight), in 60 s. 60 s is the most it can
 *  say without the app picking the faster setting for P (another encoder, so another kind). */
function heavyOld(template) {
  const { timing: _timing, standstillSeconds: _still, ...rest } = template;
  return { ...rest, elapsedSeconds: 60, memoryBytes: Math.round(2.5 * GIB), rung: 1 };
}

/** One export of the open project, with every export command it ran (the thread counts tell the rung). */
async function exportWatched(d, name) {
  await expected(d);
  const { savedAt, card, question } = await startExport(d, path.join(outDir, name));
  const commands = [];
  const stop = Date.now() + 600_000;
  let end;
  for (;;) {
    for (const proc of exportProcesses())
      if (!commands.some((c) => c.pid === proc.pid)) commands.push({ pid: proc.pid, cmd: String(proc.cmd).replace(/ftp:\/\/export:[^@\s"]+@/g, "ftp://export:…@") });
    end = await look(d, savedAt);
    if (ended(end)) break;
    if (Date.now() > stop) throw new Error(`${name} did not end`);
    await sleep(150);
  }
  const took = round1((performance.now() - savedAt) / 1000);
  await pressInDialog(d, "Close").catch(() => {});
  await sleep(2000);
  const threads = commands.map((c) => [...c.cmd.matchAll(/-threads(?::v)?\s+(\d+)|threads=(\d+)/g)].map((m) => m[1] ?? m[2]).join("/"));
  return { said: card?.expected ?? null, rungLine: card?.rung ?? null, card: card?.text ?? null, question, status: end.status, took, threads, commands };
}

async function rowHeavy(d) {
  // The seed's shape comes from the build under test (one export of P), unless --seed-template names a saved sample.
  const tplFile = arg("seed-template") ? path.resolve(arg("seed-template")) : null;
  let template = tplFile ? JSON.parse(readFileSync(tplFile, "utf8")) : null;
  if (!template) {
    const before = (await historyOf(d)).length;
    await projectWith(d, "template", P());
    await exportOnce(d, "heavy", "template.mp4");
    const made = await historyOf(d);
    if (made.length <= before) throw new Error("the template export of P was not learned: no sample to shape the old one on");
    template = made.at(-1);
    note("heavy", `made a template sample: ${JSON.stringify(brief([template]))}`);
  }
  const seeded = [heavyOld(template)];
  await closeProject(d);
  await d.eval(`localStorage.setItem('${KEY}', ${JSON.stringify(JSON.stringify(seeded))}), 'seeded'`);
  // The page reads the saved history as it loads.
  d = await reloadPage(d);
  // A lighter project of the same shape, exported later (a real export: 1 s of the same picture).
  await projectWith(d, "light", LIGHT());
  const light = await exportWatched(d, "light.mp4");
  const mid = await historyOf(d);
  // The heavy project, exported again.
  const p = await projectWith(d, "heavy", P());
  const heavy = await exportWatched(d, "heavy.mp4");
  const after = await historyOf(d);
  const newest = after.at(-1);
  const old = after.find((c) => (c.memoryBytes ?? 0) >= 2 * GIB);
  report.rowsRun.heavy = {
    project: p.id,
    seeded: brief(seeded),
    light: { said: light.said, rungLine: light.rungLine, status: light.status, took: light.took, threads: light.threads },
    afterLight: brief(mid),
    heavy: { said: heavy.said, rungLine: heavy.rungLine, card: heavy.card, question: heavy.question, status: heavy.status, took: heavy.took, threads: heavy.threads },
    after: brief(after),
  };
  writeFileSync(path.join(runDir, "heavy-commands.json"), JSON.stringify({ light: light.commands, heavy: heavy.commands }, null, 1));
  check("heavy", "the light export finished", light.status === "Done", `${light.status}, ${light.took} s, card said "${light.said}"`);
  note("heavy", `after the light export the old heavy sample is ${old ? `kept (timing: ${old.timing ?? "none"})` : "GONE"}: ${JSON.stringify(brief(mid))}`);
  check("heavy", "the heavy project's estimate is not absurd (the card's Expected line, where it says one, is not over two minutes for an export of seconds; a rough guess from fewer than three exports of its kind is left out, art-daddy/backlog#366)", (secondsSaid(heavy.said) ?? 0) <= 120, `card "${heavy.said}", took ${heavy.took} s`);
  check("heavy", "the heavy project's export finished (no memory stop)", heavy.status === "Done", heavy.status);
  check("heavy", "the planner still picked the gentle rung for it (its own sample says rung 1, the card says so)", (newest?.rung ?? 0) === 1 && /gentler setting/.test(heavy.rungLine ?? ""), `${JSON.stringify(brief([newest]))}; card "${heavy.rungLine}"`);
  check("heavy", "the old heavy sample's memory peak is still in the saved history", !!old, JSON.stringify(brief(after)));
  note("heavy", `thread counts per export command: light ${light.threads.join(" | ")}; heavy ${heavy.threads.join(" | ")}`);
}

/** The page stops running for `seconds`: the debugger holds its JavaScript, so no timer of the page fires. To the export's
 *  watch that is what a PC asleep looks like (a gap between its ticks); the export's own processes go on. */
async function pausePage(d, seconds) {
  await d.cdp.send("Debugger.enable");
  await d.cdp.send("Debugger.pause");
  await sleep(seconds * 1000);
  await d.cdp.send("Debugger.resume").catch(() => {});
  await d.cdp.send("Debugger.disable").catch(() => {});
}

async function rowSleep(d) {
  const PAUSE_S = 40;
  // (a) while it renders.
  let before = await historyOf(d);
  await projectWith(d, "sleep render", LONG());
  control("duty 100 1000");
  const saidA = await expected(d);
  const a = await startExport(d, path.join(outDir, "sleep-render.mp4"));
  let l;
  for (;;) {
    l = await look(d, a.savedAt);
    if ((percentOf(l.status) ?? 0) >= 10 || ended(l)) break;
    await sleep(500);
  }
  if (ended(l)) throw new Error(`the export ended before the page could be stopped: ${l.status}`);
  const pausedA = l.at;
  await pausePage(d, PAUSE_S);
  control("open");
  const endA = await waitEnd(d, a.savedAt, 600_000);
  const tookA = round1((performance.now() - a.savedAt) / 1000);
  await pressInDialog(d, "Close").catch(() => {});
  await sleep(2000);
  let after = await historyOf(d);
  const addedA = after.slice(before.length);
  check("sleep", "(a) the export the page stopped watching for 40 s while it rendered finished", endA.status === "Done", endA.status);
  check("sleep", "(a) and taught the estimate nothing", addedA.length === 0, `stopped at ${pausedA} s, took ${tookA} s; learned ${JSON.stringify(brief(addedA))}`);
  // (b) after the render, while the file is checked and saved (round 2's SleepWatch).
  const tries = [];
  for (let attempt = 1; attempt <= 2; attempt++) {
    before = await historyOf(d);
    await projectWith(d, `sleep check ${attempt}`, LONG());
    control("open");
    const said = await expected(d);
    const b = await startExport(d, path.join(outDir, `sleep-check-${attempt}.mp4`), { readCard: false });
    let caught = null;
    for (;;) {
      const s = await dialogState(d);
      if (/Checking the file/.test(s.status ?? "")) {
        caught = round1((performance.now() - b.savedAt) / 1000);
        break;
      }
      if (["Done", "Failed", "Cancelled"].includes(s.status ?? "") || (performance.now() - b.savedAt) / 1000 > 600) break;
      await sleep(80);
    }
    if (caught !== null) await pausePage(d, PAUSE_S);
    const end = await waitEnd(d, b.savedAt, 300_000);
    const took = round1((performance.now() - b.savedAt) / 1000);
    await pressInDialog(d, "Close").catch(() => {});
    await sleep(2000);
    after = await historyOf(d);
    const added = after.slice(before.length);
    tries.push({ attempt, said, caught, took, status: end.status, added: brief(added) });
    if (caught === null) {
      note("sleep", `(b) attempt ${attempt}: the file check went by before it could be caught (took ${took} s); learned ${JSON.stringify(brief(added))}`);
      continue;
    }
    check("sleep", "(b) the export whose page stopped for 40 s during the file check finished", end.status === "Done", end.status);
    check("sleep", "(b) and taught the estimate nothing", added.length === 0, `stopped at ${caught} s ("Checking the file"), took ${took} s; learned ${JSON.stringify(brief(added))}`);
    break;
  }
  report.rowsRun.sleep = { a: { said: saidA, pausedAt: pausedA, took: tookA, status: endA.status, added: brief(addedA) }, b: tries };
  if (!tries.some((t) => t.caught !== null)) note("sleep", "(b) NOT RUN: the check stage was never caught on screen");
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

/** A hold shorter than the no-progress rule (before the first picture the rule waits 5 min): nothing is asked, and the run is
 *  learned as this PC working. Then Q, the same kind 400 times longer: is it asked "This export will take many hours"? */
async function rowNearStall(d) {
  const HOLD_S = 240;
  const p = await projectWith(d, "nearstall", P());
  // A PC that has exported P before, as row N's had: Q's estimate then reads P's own time, not a guess.
  const base = await exportOnce(d, "nearstall", "near-base.mp4");
  const before = await historyOf(d);
  control("suspend");
  await expected(d);
  const { savedAt } = await startExport(d, path.join(outDir, "near-held.mp4"));
  const looks = [];
  while ((performance.now() - savedAt) / 1000 < HOLD_S) {
    const l = await look(d, savedAt);
    looks.push(l);
    if (stalled(l) || ended(l)) break;
    await sleep(3000);
  }
  control("open");
  const end = await waitEnd(d, savedAt, 300_000, looks);
  const took = round1((performance.now() - savedAt) / 1000);
  await pressInDialog(d, "Close").catch(() => {});
  await sleep(2000);
  const after = await historyOf(d);
  const added = after.slice(before.length);
  writeFileSync(path.join(runDir, "nearstall-looks.json"), JSON.stringify(looks, null, 1));
  check("nearstall", `the export held ${HOLD_S} s before its first picture finished, with no question (the rule waits 5 min there)`, end.status === "Done" && !looks.some(stalled), `${end.status}, ${took} s`);
  check("nearstall", "the held run's time does not count (it was not learned, or it is disproved)", added.every((c) => c.timing === "disproved"), `learned ${JSON.stringify(brief(added))}; P's own time ${JSON.stringify(brief(before.slice(-1)))}`);
  note("nearstall", `learned ${JSON.stringify(brief(added))}`);
  const q = await projectWith(d, "nearstall long", Q());
  await openExportDialog(d);
  await watchCard(d);
  await pressInDialog(d, "Export");
  const answer = saveAs(app.pid, path.join(outDir, "near-long.mp4"), { timeoutMs: 180_000 });
  if (!answer.ok) throw new Error(`Save As: ${answer.reason ?? JSON.stringify(answer)}`);
  const asked = await questionWithin(d, 10_000);
  let card = null;
  if (asked) await answerQuestion(d, asked, "Cancel");
  else {
    card = await cardOf(d, "near-long.mp4");
    await pressInDialog(d, "Cancel render").catch((e) => note("nearstall", `the long export's cancel: ${e.message}`));
    await encoderGone(30_000);
  }
  await sleep(1500);
  await pressInDialog(d, "Close").catch(() => {});
  await d.key("Escape");
  report.rowsRun.nearstall = { project: p.id, base: { took: base.took, said: base.said, learned: brief(before.slice(-1)) }, holdS: HOLD_S, took, status: end.status, added: brief(added), long: { project: q.id, asked, card } };
  note("nearstall", `Q (1200 s, the same kind): after Save As ${asked ? `the app asked "${asked.title}": ${asked.text}` : `no question; the card said "${card?.expected}"`}`);
  check("nearstall", 'after a hold shorter than the rule, Q is not asked "This export will take many hours"', !asked || !/many hours/.test(asked.title), asked ? `${asked.title}: ${asked.text}` : `card "${card?.expected}"`);
  Q_HOURS_NOT("nearstall", { asked, card });
}

/** Q exported up to its Save As and stopped there: the question the app asks first, or what its card expects. */
async function longOnce(d, row, name) {
  const q = await projectWith(d, `${row} long`, Q());
  await openExportDialog(d);
  await watchCard(d);
  await pressInDialog(d, "Export");
  const answer = saveAs(app.pid, path.join(outDir, name), { timeoutMs: 180_000 });
  if (!answer.ok) throw new Error(`Save As: ${answer.reason ?? JSON.stringify(answer)}`);
  const asked = await questionWithin(d, 10_000);
  let card = null;
  if (asked) await answerQuestion(d, asked, "Cancel");
  else {
    card = await cardOf(d, name);
    await pressInDialog(d, "Cancel render").catch((e) => note(row, `the long export's cancel: ${e.message}`));
    await encoderGone(30_000);
  }
  await sleep(1500);
  await pressInDialog(d, "Close").catch(() => {});
  await d.key("Escape");
  return { project: q.id, asked, card };
}

/** Under the rule: after one normal export of P, P held 15 s before its first picture (its processes idle), less than the 20 s
 *  a standstill must last to count (exportTrace.ts STANDSTILL_SECONDS); then two normal exports of P, then Q. A probe of what
 *  the rule leaves, not one of art-daddy/artdaddy#121's rows: what is learned of the held run, whether it still counts, and what
 *  Q is told, held to the card's done-when. */
async function rowUnderRule(d) {
  const HOLD_S = 15;
  const p = await projectWith(d, "underrule", P());
  const base = await exportOnce(d, "underrule", "under-base.mp4");
  const before = await historyOf(d);
  control("suspend");
  await expected(d);
  const { savedAt } = await startExport(d, path.join(outDir, "under-held.mp4"));
  const looks = [];
  while ((performance.now() - savedAt) / 1000 < HOLD_S) {
    looks.push(await look(d, savedAt));
    await sleep(1000);
  }
  control("open");
  const end = await waitEnd(d, savedAt, 300_000, looks);
  const took = round1((performance.now() - savedAt) / 1000);
  await pressInDialog(d, "Close").catch(() => {});
  await sleep(1500);
  const mid = await historyOf(d);
  const next = await exportOnce(d, "underrule", "under-next.mp4");
  const last = await exportOnce(d, "underrule", "under-last.mp4");
  const after = await historyOf(d);
  const held = mid.slice(before.length);
  const heldNow = held.length === 1 ? after.find((c) => c.elapsedSeconds === held[0].elapsedSeconds) : undefined;
  const long = await longOnce(d, "underrule", "under-long.mp4");
  report.rowsRun.underrule = { project: p.id, base: { took: base.took, said: base.said, learned: brief(before.slice(-1)) }, holdS: HOLD_S, took, status: end.status, learned: brief(held), next: { took: next.took, said: next.said }, last: { took: last.took, said: last.said }, heldAfter: brief(heldNow ? [heldNow] : []), after: brief(after), long };
  check("underrule", `the export held ${HOLD_S} s before its first picture finished, with no question`, end.status === "Done" && !looks.some(stalled), `${end.status}, ${took} s`);
  note("underrule", `P's own time ${JSON.stringify(brief(before.slice(-1)))}; the held run learned ${JSON.stringify(brief(held))}; after two normal exports of P (cards "${next.said}", "${last.said}") it is ${heldNow ? (heldNow.timing === "disproved" ? "kept, its time disproved" : "kept, its time STILL COUNTED") : "not in the history"}`);
  note("underrule", `Q (1200 s, the same kind): ${long.asked ? `asked "${long.asked.title}": ${long.asked.text}` : `no question; the card said "${long.card?.expected}"`}`);
  Q_HOURS_NOT("underrule", long);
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
  report.build = { page: pageInfo, shell: { head: shellInfo.head, clean: shellInfo.clean, identifier: shellInfo.identifier, exeSha256: shellInfo.exeSha256, builtAt: shellInfo.builtAt, shim: !!shellInfo.shim }, profile: profile ?? "a fresh one per row" };
  const linkBefore = signInLinkTarget();
  const linkKey = `HKCU\\Software\\Classes\\${process.env.ARTDADDY_QA_EXPORT_LINK_SCHEME}`;
  const linkKeyBefore = spawnSync("reg", ["query", linkKey], { encoding: "utf8" }).status === 0;
  report.journalSetAside = clearJournal(path.join(runDir, "journal-before"));
  control("open");
  const backend = await startBackend(API_PORT);
  const { preview } = await import("vite");
  const server = await preview({ root, configFile: false, logLevel: "warn", build: { outDir: dist }, preview: { host: "127.0.0.1", port: PAGE_PORT, strictPort: true } });
  const profileOf = (row) => profile ?? path.join(runDir, `profile-${row}`);
  app = new App(runDir);
  app.webviewDir = profileOf(rows[0] ?? "run");
  mkdirSync(app.webviewDir, { recursive: true });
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
    const table = { look: rowLook, backstop: rowBackstop, normal: rowNormal, shortstall: rowShortStall, nearstall: rowNearStall, underrule: rowUnderRule, stall: rowStall, heavy: rowHeavy, sleep: rowSleep, reload: rowReload, relaunch: rowRelaunch, minimised: rowMinimised, fourhours: rowFourHours };
    for (const [index, row] of rows.entries()) {
      console.log(`\n▶ ${row}`);
      const t0 = performance.now();
      for (let attempt = 1; attempt <= 2; attempt++) {
        const mark = report.checks.length;
        try {
          if (!table[row]) throw new Error(`no row named ${row}`);
          if (!profile && (index > 0 || attempt > 1)) {
            // A fresh history for this row (or this attempt): the app is quit and started again on a web view folder of its own.
            await quitApp();
            app.webviewDir = profileOf(attempt > 1 ? `${row}-${attempt}` : row);
            mkdirSync(app.webviewDir, { recursive: true });
            await app.launch(`${row}: a fresh history`);
            await app.d.eval(`localStorage.setItem('artdaddy.chipPref.v1', 'off')`);
          }
          await table[row](await app.alive());
          break;
        } catch (e) {
          await app.d?.screenshot(path.join(runDir, `${row}${attempt > 1 ? `-${attempt}` : ""}-error.png`)).catch(() => {});
          control("open");
          if (exportProcesses().length) {
            await pressInDialog(app.d, "Cancel render").catch(() => {});
            await encoderGone(30_000);
          }
          if (e?.retry && !profile && attempt < 2) {
            // The attempt never reached what the row tests (a timing the lane missed): its checks are set aside and the row
            // runs once more on a fresh history. The report keeps them under `retried`.
            const dropped = report.checks.splice(mark);
            report.retried = [...(report.retried ?? []), { row, attempt, reason: e.message, dropped }];
            note(row, `attempt ${attempt} tested nothing (${e.message}); the row runs again on a fresh history`);
            continue;
          }
          report.checks.push({ row, name: "the row ran to its end", ok: false, detail: String(e?.stack ?? e).slice(0, 1500) });
          console.log(`  threw: ${String(e?.message ?? e)}`);
          break;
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
    // The test identity's link scheme, registered by its shell: removed again when this run made it.
    if (!linkKeyBefore && spawnSync("reg", ["query", linkKey], { encoding: "utf8" }).status === 0)
      spawnSync("reg", ["delete", linkKey, "/f"], { encoding: "utf8" });
    report.signInLink = { before: linkBefore, after: signInLinkTarget() };
    report.launches = app.launches;
  }
}

/** Quit the app the way a person does (File > Exit), so its web view writes its storage away; a stop if it will not go. */
async function quitApp() {
  try {
    const d = await app.alive();
    await closeProject(d);
    await openMenu(d, "File", "Exit");
    if (!(await app.waitExit(30_000))) await app.stop();
  } catch {
    await app.stop();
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
// The verdict, for a person or a script: PASS only when every row asked for ran and every one of its checks passed.
const byRow = Object.fromEntries(
  rows.map((row) => {
    const mine = report.checks.filter((c) => c.row === row);
    return [row, mine.length === 0 ? "NOT RUN" : mine.every((c) => c.ok) ? "PASS" : "FAIL"];
  }),
);
const verdict = !failed && rows.length > 0 && rows.every((row) => byRow[row] === "PASS") ? "PASS" : "FAIL";
const verdictFile = path.join(runDir, "verdict.json");
writeFileSync(
  verdictFile,
  JSON.stringify(
    {
      verdict,
      rows: byRow,
      failed: fails.map((c) => `[${c.row}] ${c.name}: ${c.detail.slice(0, 400)}`),
      // A row the lane ran again because an attempt tested nothing (its timing missed), and why.
      retried: (report.retried ?? []).map((r) => `[${r.row}] attempt ${r.attempt}: ${r.reason}`),
      error: report.error ?? null,
      page: report.build.page?.head ?? null,
      shell: report.build.shell?.head ?? null,
      version: report.build.version ?? null,
      started: report.started,
      ended: report.ended,
      report: path.join(runDir, "report.json"),
    },
    null,
    2,
  ),
);
console.log(`VERDICT ${verdict} ${JSON.stringify(byRow)}\nverdict file: ${verdictFile}`);
process.exit(verdict === "PASS" ? 0 : 1);
