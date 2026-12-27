// art-daddy/backlog#1120 (art-daddy/artdaddy#321): on Windows, a drive that is not there when the app starts must not
// stop the exports to other places. The person's journeys, on the real app.
//
// Run on the QA machine (it starts the stand-in server and the page first):
//   qa_win1_lane.ps1 -Item <item> -Ref <commit> -Mode lane -Lane e2e/desktop/export/missingDrive.desktop.mjs
//
// A drive that goes missing, without admin rights: the app exports to a folder on C: (`<run>\stick`), and while the app
// is closed the lane rewrites those paths in the export journal (and the command's hash) to a drive letter `subst` has not
// mapped, or to a network share that is not there. A stick that is back is what the app itself wrote, whose paths answer.
// For a drive pulled while the app runs, the record is rewritten to plain `Q:\` paths on a mapped `subst` drive, which is
// then unmapped. Limits: the journal is rewritten, and a drive pulled while an encode holds its file open keeps that handle.
//
// It never presses a paid tool: the second door to an export is the app's own MCP server on 19787, `export` only.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, truncateSync, writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.ARTDADDY_QA_EXPORT_IDENTIFIER ||= "com.artdaddy.qa.timing";
process.env.ARTDADDY_QA_EXPORT_LINK_SCHEME ||= "artdaddy-qa-timing";
process.env.ARTDADDY_QA_EXPORT_PAGE_PORT ||= "5289";
if (process.env.ARTDADDY_APP_BINARY) process.env.ARTDADDY_QA_EXPORT_EXE ||= process.env.ARTDADDY_APP_BINARY;

const { App, IDENTIFIER, clearJournal, journalDir } = await import("./app.mjs");
const journey = await import("./journey.mjs");
const media = await import("./media.mjs");
const { mcpClient } = await import("./mcp.mjs");
const { projectsRoot } = await import("../webdriver.mjs");

const { DIALOG, sleep } = journey;
const BUILD = process.env.ARTDADDY_BUILD || "unknown";
const stamp = `md-${new Date().toISOString().replace(/[:.]/g, "-")}`;
const home = path.join(os.homedir(), "_artdaddy-qa-missing-drive", stamp);
mkdirSync(home, { recursive: true });
const runDir = realpathSync.native(home);
const evidence = process.env.QA_RUN_DIR ? path.join(process.env.QA_RUN_DIR, "missing-drive") : path.join(runDir, "evidence");
const pc = path.join(runDir, "pc");
const stick = path.join(runDir, "stick");
const fixtures = path.join(runDir, "fixtures");
for (const dir of [evidence, pc, stick, fixtures]) mkdirSync(dir, { recursive: true });
const localData = path.join(process.env.LOCALAPPDATA ?? "", IDENTIFIER);
const stagingList = path.join(path.dirname(projectsRoot()), "export-staging.json");

const results = { build: BUILD, identifier: IDENTIFIER, startedAt: new Date().toISOString(), scenarios: [] };
let current = null;
const app = new App(runDir);

function save() {
  results.launches = app.launches;
  writeFileSync(path.join(evidence, "results.json"), JSON.stringify(results, null, 2));
}
function note(text) {
  console.log(`  note  ${current?.id ?? "-"}: ${text}`);
  current?.notes.push(text);
}
function check(name, ok, detail = "") {
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${current?.id ?? "-"}: ${name}${detail ? ` [${String(detail).slice(0, 600)}]` : ""}`);
  current?.checks.push({ name, ok: !!ok, detail: String(detail).slice(0, 1500) });
  return !!ok;
}
async function scenario(id, title, run) {
  current = { id, title, checks: [], notes: [], startedAt: new Date().toISOString() };
  results.scenarios.push(current);
  console.log(`\n=== ${id} ${title}`);
  try {
    await run();
  } catch (e) {
    check("the scenario ran to its end", false, e?.stack ?? String(e));
    await shot(`${id}-crash`);
    if (app.running()) app.kill();
    await app.waitExit(20_000);
    saveLogs();
    removeBulk();
  }
  current.endedAt = new Date().toISOString();
  save();
}

async function shot(name) {
  try {
    await (await app.alive()).screenshot(path.join(evidence, `${name}.png`));
  } catch (e) {
    note(`no screenshot ${name}: ${e.message}`);
  }
}

function saveLogs() {
  for (const name of readdirSync(runDir).filter((n) => /^app-\d+\.log$/.test(n))) cpSync(path.join(runDir, name), path.join(evidence, name));
}
/** The lines of the last launch's log that say something about the export journal. */
function journalLines() {
  const file = path.join(runDir, `app-${app.launches.length}.log`);
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").split(/\r?\n/).filter((l) =>
    /journal unavailable|set aside|damaged export journal|private export infrastructure|recovery blocked|admission disabled/i.test(l));
}

// ---- the app -------------------------------------------------------------------------------------------------------

async function start(label, menuMs) {
  const { d, ms } = await app.launch(label, menuMs ? { menuMs } : {});
  note(`app started (${label}) in ${ms} ms`);
  return d;
}

/** Close it as the X button does; it asks first while an export runs, and then it is ended. */
async function quit() {
  if (app.running()) {
    journey.nativeDialog(app.pid, ["-Kind", "close"]);
    if (!(await app.waitExit(30_000))) {
      note("the window's close did not end the app within 30 s: ended it");
      app.kill();
      await app.waitExit(15_000);
    }
  }
  saveLogs();
}

async function openProject(project) {
  const d = await app.alive();
  const at = decodeURIComponent(await d.eval("location.pathname"));
  if (at !== `/p/${project.id}`) {
    if (at.startsWith("/p/")) {
      await journey.openMenu(d, "File", "Close Project");
      await d.waitFor("!location.pathname.startsWith('/p/')", 30_000);
      await sleep(400);
    }
    await d.clickText(`sweep_qa-export ${project.label}`, { sel: "button", ms: 60_000 });
  }
  await d.waitFor("!!document.querySelector('[data-track-id]')", 60_000);
  await sleep(2000);
}

async function makeProject(label, clips) {
  const d = await app.alive();
  const p = await journey.newProject(d, label);
  if (clips.length) {
    const lib = await journey.importFiles(d, p, clips);
    for (const clip of clips) await journey.place(d, p, lib[path.basename(clip)], "v1", 0);
  }
  return { ...p, label };
}

const EXPORT_BUTTON = `[...document.querySelectorAll('${DIALOG} button')].some((b) => (b.innerText ?? '').trim() === 'Export' && !b.disabled)`;

/** Answer the app's question before an export, if one is on screen, as a person who wants the export would. */
async function answerQuestion(d) {
  const title = await d.eval(`document.querySelector('[data-export-question] [role=dialog]')?.getAttribute('aria-label') ?? null`);
  if (!title) return false;
  note(`the app asked first: "${title}"; answered with its main button`);
  await d.click("[data-export-question] button.bg-neutral-100").catch((e) => note(`could not answer: ${e.message}`));
  return true;
}

async function openExport() {
  const d = await app.alive();
  await d.key("Escape");
  await journey.openExportDialog(d);
  await d.waitFor(EXPORT_BUTTON, 120_000);
  return d;
}

/** File > Export Video to `file`, as a person does, and what the dialog said at the end. */
async function exportTo(file, label, limitMs = 600_000) {
  let d = await app.alive();
  const t0 = performance.now();
  let end;
  let lane = "";
  try {
    d = await openExport();
    await journey.startExport(d, app.pid, file);
    const deadline = Date.now() + limitMs;
    for (;;) {
      end = await journey.dialogState(d);
      if (end.open && ["Done", "Failed", "Cancelled"].includes(end.status)) break;
      if (Date.now() > deadline) throw new Error(`the export did not end within ${limitMs / 1000} s`);
      await answerQuestion(d);
      await sleep(250);
    }
  } catch (e) {
    end = await journey.dialogState(d).catch(() => ({}));
    lane = `${e.message.slice(0, 300)}; the dialog: ${String(end.all ?? "").replace(/\s+/g, " ").slice(0, 300)}`;
    journey.nativeDialog(app.pid, ["-Kind", "sweep"]);
  }
  const ms = Math.round(performance.now() - t0);
  await shot(label);
  await journey.pressInDialog(d, "Close").catch(() => d.key("Escape"));
  const r = { status: end.status ?? null, error: end.error ?? null, details: end.details ?? null, exists: existsSync(file), ms, lane };
  r.said = `${r.status} ${r.error ?? ""} ${r.details?.slice(0, 400) ?? ""} ${lane}`.trim();
  note(`export ${path.basename(file)} in ${ms} ms: ${r.said}`);
  return r;
}
async function exportWorks(file, label, name, limitMs) {
  const r = await exportTo(file, label, limitMs);
  return check(name, r.status === "Done" && r.exists, r.said);
}
/** What the app's job list and its export card say now. */
async function jobsAndCard() {
  const d = await app.alive();
  return d.eval(`(async () => JSON.stringify({
    jobs: (await window.__TAURI_INTERNALS__.invoke('jobs_list')).map((j) => [j.id.slice(0, 8), j.state, j.code ?? j.exit_code]),
    card: (document.querySelector('[aria-label="exports"]')?.innerText ?? '').replace(/\\s+/g, ' ').slice(0, 300),
  }))()`);
}
/** Refused means the app said so (not only that no file appeared). */
async function exportRefused(file, label, name) {
  const r = await exportTo(file, label);
  return check(name, (r.status === "Failed" || !!r.error) && !r.exists, r.said);
}

/** The export encodes this app runs now. */
const encoders = () => journey.exportProcesses().filter((p) => p.parent === app.pid);

async function until(what, ms, every = 500) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await what();
    if (v) return v;
    if (Date.now() > end) return null;
    await sleep(every);
  }
}

function listenerPid(port) {
  const r = spawnSync("powershell", ["-NoProfile", "-Command",
    `(Get-NetTCPConnection -LocalPort ${port} -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1).OwningProcess`],
  { encoding: "utf8", windowsHide: true });
  return Number(r.stdout.trim()) || null;
}

/** A second export from an assistant over MCP, answering the app's question if it asks one. */
async function mcpExport(file) {
  const owner = listenerPid(19787);
  if (owner !== app.pid) note(`port 19787 is held by process ${owner}, the app is ${app.pid}`);
  const mcp = await mcpClient();
  const call = mcp.call("export", { output_path: file });
  let settled = false;
  call.then(() => (settled = true), () => (settled = true));
  const d = await app.alive();
  await until(async () => settled || (await answerQuestion(d)), 120_000, 200);
  const r = await call;
  if (r?.status === "awaiting_confirmation") await until(() => answerQuestion(d), 60_000, 200);
  return r;
}

// ---- the journal ---------------------------------------------------------------------------------------------------

function records() {
  if (!existsSync(journalDir())) return [];
  return readdirSync(journalDir()).filter((n) => n.endsWith(".json")).map((name) => {
    const text = readFileSync(path.join(journalDir(), name), "utf8");
    let data = null;
    try {
      data = JSON.parse(text);
    } catch {
      /* a damaged one */
    }
    return { name, text, data };
  });
}
const textOf = (name) => readFileSync(path.join(journalDir(), name), "utf8");

/** The journal holding exactly `list`, what was there moved aside into the evidence. */
function journalHolds(tag, list) {
  clearJournal(path.join(evidence, "journal-aside", tag));
  mkdirSync(journalDir(), { recursive: true });
  for (const r of list) {
    writeFileSync(path.join(journalDir(), r.name), r.text);
    mkdirSync(path.join(evidence, "journal-put", tag), { recursive: true });
    writeFileSync(path.join(evidence, "journal-put", tag, r.name), r.text);
  }
}

const finishedRecord = (file) => until(() => records().find((r) => r.data?.followups_done &&
  String(r.data.dest_path).toLowerCase().endsWith(file.toLowerCase())), 120_000);

const inJson = (s) => JSON.stringify(s).slice(1, -1);
const inRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Every path at or under `from` in a record's JSON text, moved under `to`: a drive ("Q:"), a share or a folder. */
function movePaths(text, from, to) {
  const forms = [
    ...(to.startsWith("\\\\") ? [[`\\\\?\\${from}`, `\\\\?\\UNC\\${to.slice(2)}`, "\\"]] : []),
    [from, to, "\\"],
    [from.replaceAll("\\", "/"), to.replaceAll("\\", "/"), "/"],
  ];
  let out = text;
  for (const [find, put, sep] of forms) {
    const re = new RegExp(`${inRegex(inJson(find))}(?=${inRegex(inJson(sep))}|")`, "gi");
    out = out.replace(re, (m, at, all) => inJson(all[at + m.length] === '"' && /^[A-Za-z]:$/.test(put) ? put + sep : put));
  }
  return out;
}

/** The text of the record's `render_job`, which its `command_sha256` hashes. */
function renderJobSpan(text) {
  const key = '"render_job":';
  const open = text.indexOf(key) + key.length;
  if (open < key.length || text[open] !== "{") return null;
  let depth = 0;
  let inString = false;
  for (let i = open; i < text.length; i++) {
    const c = text[i];
    if (inString) {
      if (c === "\\") i++;
      else if (c === '"') inString = false;
    } else if (c === '"') inString = true;
    else if (c === "{") depth++;
    else if (c === "}" && --depth === 0) return text.slice(open, i + 1);
  }
  return null;
}
const sha = (s) => createHash("sha256").update(s, "utf8").digest("hex");

/** A record as it would read had its export gone to `to` instead of the stick. `plain` drops the `\\?\` in front of a
 *  drive letter, for a drive that is there at the start: Windows' volume lookup answers error 123 for `\\?\Q:\` when Q: is a
 *  `subst` drive, though it answers it for a real volume. */
function onDrive(original, to, { plain = false } = {}) {
  let text = movePaths(original, stick, to);
  if (plain) text = movePaths(text, `\\\\?\\${to}`, to);
  // A finished record keeps the hash and drops the command it hashed.
  const stored = JSON.parse(original).command_sha256;
  const was = renderJobSpan(original);
  if (stored && was) {
    if (sha(was) !== stored) throw new Error("command_sha256 is not the hash of the render_job text");
    text = text.replace(`"command_sha256":"${stored}"`, `"command_sha256":"${sha(renderJobSpan(text))}"`);
  }
  const left = new RegExp(`${inRegex(stamp)}[\\\\/]+stick(?=[\\\\/"])`, "i").exec(text);
  if (left) throw new Error(`a path on the stick is left in the record near: ${text.slice(Math.max(0, left.index - 100), left.index + 40)}`);
  return text;
}
/** Only the field `name` of a record moved to `to`. */
function fieldOnDrive(text, name, to) {
  return text.replace(new RegExp(`"${name}":"(?:[^"\\\\]|\\\\.)*"`), (m) => movePaths(m, stick, to));
}

/** The page's list of partial files to sweep, without the ones on the stick (a start that cannot see it): what it held of them. */
function forgetStickStaging() {
  if (!existsSync(stagingList)) return [];
  const list = JSON.parse(readFileSync(stagingList, "utf8"));
  const onStick = (e) => String(e.path).toLowerCase().includes(stamp.toLowerCase());
  const had = (list.staging ?? []).filter(onStick);
  list.staging = (list.staging ?? []).filter((e) => !onStick(e));
  writeFileSync(stagingList, JSON.stringify(list));
  return had;
}
/** The stick is back: the page's list names its partial files again. */
function rememberStickStaging(entries) {
  if (!entries.length) return;
  const list = existsSync(stagingList) ? JSON.parse(readFileSync(stagingList, "utf8")) : {};
  list.staging = [...(list.staging ?? []), ...entries];
  writeFileSync(stagingList, JSON.stringify(list));
}

const plain = (p) => String(p).replace(/^\\\\\?\\/, "");
function keepScratch(record) {
  const dir = record.data.render_scratch?.path;
  if (dir && existsSync(plain(dir))) cpSync(plain(dir), path.join(runDir, "scratch-kept", record.data.id), { recursive: true });
}
function giveScratch(record) {
  const dir = record.data.render_scratch?.path;
  const kept = path.join(runDir, "scratch-kept", record.data.id);
  if (dir && !existsSync(plain(dir)) && existsSync(kept)) {
    cpSync(kept, plain(dir), { recursive: true });
    note("put the cut-off export's render folder back");
  }
}

// ---- the drive -----------------------------------------------------------------------------------------------------

const subst = (args) => spawnSync("subst", args, { encoding: "utf8", windowsHide: true });
// A mapping an earlier run of this lane left behind is taken down first.
for (const line of (subst([]).stdout || "").split(/\r?\n/)) {
  const m = /^([A-Z]):\\: => (.*)$/.exec(line.trim());
  if (m && /_artdaddy-qa-missing-drive/i.test(m[2])) subst([`${m[1]}:`, "/d"]);
}
const letter = [..."QRSTUVWXY"].find((l) => !existsSync(`${l}:\\`));
const Q = `${letter}:`;
function mapStick() {
  if (existsSync(`${Q}\\`)) return;
  const r = subst([Q, stick]);
  if (r.status !== 0) throw new Error(`subst ${Q} failed: ${r.stdout}${r.stderr}`);
}
function unmapStick() {
  if (existsSync(`${Q}\\`)) subst([Q, "/d"]);
  if (existsSync(`${Q}\\`)) throw new Error(`${Q} is still there`);
}

// ---- space ---------------------------------------------------------------------------------------------------------

const bulks = new Set();
/** A sparse file that claims `bytes` and takes almost no disk. */
function sparse(file, bytes) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, "");
  bulks.add(file);
  const r = spawnSync("fsutil", ["sparse", "setflag", file], { encoding: "utf8", windowsHide: true });
  if (r.status !== 0) throw new Error(`fsutil sparse setflag: ${r.stdout}${r.stderr}`);
  truncateSync(file, bytes);
}
function removeBulk() {
  for (const file of bulks) rmSync(file, { force: true });
  bulks.clear();
}

// ---- the journeys --------------------------------------------------------------------------------------------------

const made = {};
let finishedOnStick = null;
let cutA = null;
let cutB = null;

/** Start an export to the stick and end the app mid-render, as a crash does. */
async function cutOff(tag, fileName) {
  journalHolds(`before-cut-${tag}`, []);
  await start(`cut ${tag}`);
  await openProject(made.long);
  const d = await openExport();
  // In a folder: the lookup of a `subst` drive's own root (an export straight into it) answers "the parameter is incorrect".
  mkdirSync(path.join(stick, "out"), { recursive: true });
  await journey.startExport(d, app.pid, path.join(stick, "out", fileName));
  await d.waitFor(`(() => { const s = document.querySelector('${DIALOG} [data-testid=export-status]')?.innerText ?? '';
    const m = /(\\d+)%/.exec(s); return !!m && Number(m[1]) >= 6; })()`, 600_000);
  const pids = encoders().map((p) => p.pid);
  app.crash();
  for (const pid of pids) spawnSync("taskkill.exe", ["/PID", String(pid), "/F"], { windowsHide: true });
  await app.waitExit(20_000);
  await sleep(3000); // its webview processes leave after it
  saveLogs();
  const staged = forgetStickStaging();
  const left = records();
  if (left.length !== 1 || left[0].data?.state !== "prepared") throw new Error(`after the crash the journal holds ${left.map((r) => r.data?.state)}`);
  left[0].staged = staged;
  keepScratch(left[0]);
  note(`cut off: ${fileName}, record ${left[0].name}, render folder ${left[0].data.render_scratch?.path ?? "none"}`);
  return left[0];
}

await scenario("S0", "baseline: three projects, an export, a warm restart", async () => {
  const red = media.colourClip(fixtures, { colour: "red", seconds: 3, width: 640, height: 360 });
  const busy = media.busyClip(fixtures, { seconds: 90, width: 1280, height: 720 });
  journalHolds("before-run", []);
  // Space a run that was killed midway may have left claimed.
  const work = path.join(localData, "work", "exports");
  if (existsSync(work)) {
    rmSync(path.join(work, "qa321-unreferenced"), { recursive: true, force: true });
    for (const name of readdirSync(work)) rmSync(path.join(work, name, "qa321-bulk.bin"), { force: true });
  }
  await start("first");
  const tag = Date.now().toString(36).slice(-4);
  made.short = await makeProject(`s-short-${tag}`, [red]);
  made.long = await makeProject(`s-long-${tag}`, [busy]);
  // A title over the picture: its export stages a render folder, which the cut-off journeys need.
  const titled = await (await mcpClient()).call("add_text_clips", { entries: [{ timeline_in: 30, duration: 90, content: "QA 321" }] });
  check("the long project has a title", titled?.ok === true, JSON.stringify(titled).slice(0, 400));
  made.trash = await makeProject(`s-trash-${tag}`, []);
  await openProject(made.short);
  await exportWorks(path.join(pc, "s0.mp4"), "S0", "an export works on this build");
  await quit();
});

await scenario("S7a", "control: the shared temp-space limit does refuse an export when the space is taken", async () => {
  journalHolds("S7a", []);
  await start("S7a");
  await openProject(made.short);
  sparse(path.join(localData, "work", "exports", "qa321-unreferenced", "bulk.bin"), 19 * 2 ** 30);
  await exportRefused(path.join(pc, "s7a.mp4"), "S7a-refused", "with 19 GiB in the export work folder, an export is refused");
  removeBulk();
  rmSync(path.join(localData, "work", "exports", "qa321-unreferenced"), { recursive: true, force: true });
  await quit();
  await start("S7a again");
  await openProject(made.short);
  await exportWorks(path.join(pc, "s7a-after.mp4"), "S7a-after", "without it, the export works");
  await quit();
});

await scenario("S1", "a finished export to the stick; the next start is without the stick", async () => {
  journalHolds("S1", []);
  await start("S1 to the stick");
  await openProject(made.short);
  await exportWorks(path.join(stick, "done.mp4"), "S1-to-stick", "export to the stick works");
  finishedOnStick = await finishedRecord("done.mp4");
  if (!finishedOnStick) throw new Error("the export to the stick never finished its record");
  await quit();
  forgetStickStaging();
  const away = { name: finishedOnStick.name, text: onDrive(finishedOnStick.text, Q) };
  journalHolds("S1-away", [away]);
  unmapStick();
  await start("S1 without the stick");
  await openProject(made.short);
  await exportWorks(path.join(pc, "s1.mp4"), "S1-without", "without the stick, an export to the PC works");
  check("the finished record is left as it was", textOf(away.name) === away.text);
  await quit();
  note(`log: ${journalLines().join(" | ") || "nothing about the journal"}`);
});

await scenario("S2", "an export cut off mid-render on the stick; the app starts without the stick", async () => {
  cutA = await cutOff("A", "long.mp4");
  const away = { name: cutA.name, text: onDrive(cutA.text, Q) };
  journalHolds("S2", [away]);
  giveScratch(cutA);
  unmapStick();
  await start("S2 without the stick");
  await openProject(made.short);
  await exportWorks(path.join(pc, "s2.mp4"), "S2-export", "without the stick, an export to the PC works");
  const d = await app.alive();
  const card = await journey.cardState(d);
  const dlg = await openExport();
  const seen = await journey.dialogState(dlg);
  await journey.pressInDialog(dlg, "Cancel").catch(() => dlg.key("Escape"));
  const listed = JSON.stringify(await (await mcpClient()).call("manage_exports", { action: "list" }));
  check("the waiting export is not listed anywhere (nothing is said about it)",
    !/long\.mp4/.test(card?.text ?? "") && !seen.queue.some((r) => /long\.mp4/.test(r.name)) && !/long\.mp4/.test(listed),
    `card: ${card?.text ?? "none"}; dialog queue: ${JSON.stringify(seen.queue)}; manage_exports: ${listed.slice(0, 600)}`);
  check("its record is left as it was", textOf(away.name) === away.text);
  const scratch = cutA.data.render_scratch?.path;
  check("its render folder is kept", !scratch || existsSync(plain(scratch)), scratch ?? "it has none");
  await quit();
  const lines = journalLines();
  note(`log: ${lines.join(" | ") || "nothing about the journal"}`);
  check("the log says one unfinished export is set aside", lines.some((l) => /set aside.*: 1\b/.test(l)), lines.join(" | "));
});

await scenario("S7b", "a waiting export's render folder takes none of the shared temp space", async () => {
  if (!cutA) throw new Error("no cut-off record from S2");
  const scratch = cutA.data.render_scratch?.path;
  if (!scratch) throw new Error("the cut-off export has no render folder");
  const away = { name: cutA.name, text: onDrive(cutA.text, Q) };
  journalHolds("S7b", [away]);
  giveScratch(cutA);
  unmapStick();
  sparse(path.join(plain(scratch), "qa321-bulk.bin"), 19 * 2 ** 30);
  await start("S7b without the stick");
  await openProject(made.short);
  await exportWorks(path.join(pc, "s7b.mp4"), "S7b-export", "with 19 GiB in the waiting export's folder, an export works");
  await quit();
  removeBulk();
  await start("S7b second start without the stick");
  await openProject(made.short);
  await exportWorks(path.join(pc, "s7b-2.mp4"), "S7b-again", "a second start without the stick: exports still work");
  check("the waiting record is still as it was", textOf(away.name) === away.text);
  await quit();
});

await scenario("S2b", "the waiting export keeps its file's name; other files beside it are free", async () => {
  if (!cutA) throw new Error("no cut-off record from S2");
  // Its staging file on the missing drive, its file's own name in the folder that is there.
  const mixed = { name: cutA.name, text: fieldOnDrive(cutA.text, "stage_path", Q) };
  journalHolds("S2b", [mixed]);
  giveScratch(cutA);
  unmapStick();
  await start("S2b");
  await openProject(made.short);
  await exportRefused(path.join(stick, "out", "long.mp4"), "S2b-taken", "an export to the waiting export's own name is refused");
  await exportWorks(path.join(stick, "out", "other.mp4"), "S2b-other", "an export beside it, to another name, works");
  mapStick();
  await sleep(10_000);
  check("the stick back while the app runs: the waiting record is left as it was (no live take-back)",
    textOf(mixed.name) === mixed.text && !existsSync(path.join(stick, "out", "long.mp4")));
  await quit();
});

await scenario("S2c", "the stick is back at the next start: the cut-off export lands", async () => {
  if (!cutA) throw new Error("no cut-off record from S2");
  // What the app wrote, whose paths answer again: the record a stick that is back leaves.
  journalHolds("S2c", [cutA]);
  giveScratch(cutA);
  rememberStickStaging(cutA.staged ?? []);
  const t0 = performance.now();
  await start("S2c with the stick");
  const file = path.join(stick, "out", "long.mp4");
  const end = await until(() => {
    const record = records().find((r) => r.name === cutA.name);
    if (existsSync(file) && (!record || record.data?.followups_done)) return "done";
    // Nothing more comes once the record failed or the journal was refused.
    return record?.data?.state === "failed" || journalLines().some((l) => /admission disabled/i.test(l)) ? "failed" : null;
  }, 900_000, 1000);
  const done = end === "done";
  check("the cut-off export finishes at the start that finds the stick", done,
    done ? `${Math.round(performance.now() - t0)} ms after the start` : `record ${records().find((r) => r.name === cutA.name)?.data?.state ?? "gone"}; ${journalLines().join(" | ")}`);
  if (done) {
    const info = media.probe(file);
    const want = 90 + media.endCardSeconds(1280, 720);
    check("the file is whole (90 s and the end card)", Math.abs(info.duration - want) < 0.5, `${info.duration} s, expected ${want} s`);
    const decoded = media.decodesCleanly(file);
    check("every frame of it decodes", decoded.ok, decoded.errors);
    await sleep(3000);
    const partials = media.partialsIn(path.join(stick, "out"));
    check("no partial file is left on the stick", partials.length === 0, partials.join(", "));
  }
  await shot("S2c");
  await quit();
  note(`log: ${journalLines().join(" | ") || "nothing about the journal"}`);
});

await scenario("S3", "the stick is pulled while the app runs, mid-render: other work goes on", async () => {
  cutB = await cutOff("B", "longb.mp4");
  const back = { name: cutB.name, text: onDrive(cutB.text, Q, { plain: true }) };
  journalHolds("S3", [back]);
  giveScratch(cutB);
  mapStick();
  await start("S3 with the stick");
  await openProject(made.short);
  const rendering = await until(() => encoders().length > 0, 180_000);
  check("the cut-off export renders again (the stick is there)", !!rendering, journalLines().join(" | "));
  await sleep(3000);
  unmapStick();
  note(`${Q} removed while ${encoders().length} export encode(s) ran`);
  const gone = await journey.removeProjects(await app.alive(), [made.trash.id]);
  check("with the stick pulled, a project can be deleted (the app changes its files)", gone[0]?.gone === true, gone[0]?.result);
  const second = path.join(pc, "s3-mcp.mp4");
  const r = await mcpExport(second);
  check("with the stick pulled, a second export is accepted", r?.ok === true, JSON.stringify(r).slice(0, 600));
  // 3 s of plain colour: seconds of work once it starts
  const landed = !!r?.ok && !!(await until(() => existsSync(second) && encoders().length === 0, 180_000, 1000));
  check("and lands within 3 minutes", landed, landed ? "" : await jobsAndCard());
  if (!landed) {
    await shot("S3-stuck");
    // the person gives up on it and tries again
    await (await app.alive()).click('[aria-label="cancel s3-mcp.mp4"]').catch((e) => note(`no Cancel on the card: ${e.message}`));
    await sleep(5000);
    note(`after Cancel: ${await jobsAndCard()}`);
  }
  await exportWorks(path.join(pc, "s3-dialog.mp4"), "S3-dialog", "the next export from the Export dialog works", 120_000);
  note(`the pulled export's record: ${records().map((x) => `${x.name} ${x.data?.state} followups_done=${x.data?.followups_done}`).join("; ") || "gone"}`);
  await quit();
  note(`log: ${journalLines().join(" | ") || "nothing about the journal"}`);
  await start("S3 next start without the stick");
  await openProject(made.short);
  await exportWorks(path.join(pc, "s3-after.mp4"), "S3-after", "the next start without the stick: exports work");
  await quit();
  note(`log: ${journalLines().join(" | ") || "nothing about the journal"}`);
});

await scenario("S5", "a network share that is gone at the start", async () => {
  if (!cutB) throw new Error("no cut-off record from S3");
  // an address nothing answers on, so the share is slow and gone rather than refused at once
  const away = { name: cutB.name, text: onDrive(cutB.text, "\\\\10.255.255.1\\qa321") };
  journalHolds("S5", [away]);
  giveScratch(cutB);
  unmapStick();
  await start("S5 offline share", 900_000);
  await openProject(made.short);
  await exportWorks(path.join(pc, "s5.mp4"), "S5-export", "with a share gone, an export to the PC works");
  check("the waiting record is left as it was", textOf(away.name) === away.text);
  await quit();
  note(`log: ${journalLines().join(" | ") || "nothing about the journal"}`);
});

await scenario("S4a", "control: a damaged record still refuses exports", async () => {
  journalHolds("S4a", [{ name: "qa321-damaged.json", text: "{ not a record" }]);
  await start("S4a");
  await openProject(made.short);
  await exportRefused(path.join(pc, "s4a.mp4"), "S4a-refused", "a damaged record: the export is refused");
  await quit();
  note(`log: ${journalLines().join(" | ") || "nothing about the journal"}`);
  journalHolds("S4a-after", []);
});

await scenario("S4b", "control: a record naming the app's private folder is refused, missing drive or not", async () => {
  if (!finishedOnStick) throw new Error("no finished record from S1");
  const inside = path.join(journalDir(), "film.mp4");
  let text = fieldOnDrive(finishedOnStick.text, "stage_path", Q);
  text = text.replace(/"dest_path":"(?:[^"\\]|\\.)*"/, `"dest_path":"${inJson(`\\\\?\\${inside}`)}"`);
  journalHolds("S4b", [{ name: finishedOnStick.name, text }]);
  unmapStick();
  await start("S4b");
  await openProject(made.short);
  await exportRefused(path.join(pc, "s4b.mp4"), "S4b-refused", "the export is refused");
  await quit();
  note(`log: ${journalLines().join(" | ") || "nothing about the journal"}`);
  journalHolds("S4b-after", []);
});

await scenario("S6a", "control: a finished export whose folder was deleted", async () => {
  journalHolds("S6a", []);
  const folder = path.join(pc, "gone");
  mkdirSync(folder, { recursive: true });
  await start("S6a");
  await openProject(made.short);
  await exportWorks(path.join(folder, "x.mp4"), "S6a-x", "export to a folder that will be deleted");
  if (!(await finishedRecord("x.mp4"))) throw new Error("its record never finished");
  await quit();
  rmSync(folder, { recursive: true, force: true });
  await start("S6a after");
  await openProject(made.short);
  await exportWorks(path.join(pc, "s6a.mp4"), "S6a-after", "after the folder is deleted, exports work");
  await quit();
});

await scenario("S6b", "control: a cut-off export whose folder is gone from a drive that is there", async () => {
  if (!cutA) throw new Error("no cut-off record from S2");
  const nowhere = { name: cutA.name, text: onDrive(cutA.text, path.join(runDir, "nowhere")) };
  journalHolds("S6b", [nowhere]);
  giveScratch(cutA);
  await start("S6b");
  await openProject(made.short);
  await sleep(5000);
  await until(() => encoders().length === 0, 600_000, 1000);
  await exportWorks(path.join(pc, "s6b.mp4"), "S6b-export", "exports work");
  note(`its record now: ${records().map((x) => `${x.data?.state} followups_done=${x.data?.followups_done}`).join("; ")}`);
  await quit();
  note(`log: ${journalLines().join(" | ") || "nothing about the journal"}`);
});

await scenario("S3c", "the stick is pulled while other exports wait behind the one writing to it: they all end", async () => {
  if (!cutA || !cutB) throw new Error("no cut-off records from S2 and S3");
  // Two cut-off exports resume on the stick (a fresh export to a `subst` letter would be saved as its C: path), and one to
  // the PC is queued behind them before the stick is pulled.
  journalHolds("S3c", [cutA, cutB].map((r) => ({ name: r.name, text: onDrive(r.text, Q, { plain: true }) })));
  giveScratch(cutA);
  giveScratch(cutB);
  mkdirSync(path.join(stick, "out"), { recursive: true });
  for (const f of ["long.mp4", "longb.mp4"]) rmSync(path.join(stick, "out", f), { force: true });
  mapStick();
  await start("S3c with the stick");
  await openProject(made.short);
  const rendering = await until(() => encoders().length > 0, 180_000);
  check("a cut-off export renders again (the stick is there)", !!rendering, journalLines().join(" | "));
  const third = path.join(pc, "s3c-queued.mp4");
  const r = await mcpExport(third);
  check("an export to the PC is accepted behind them", r?.ok === true, JSON.stringify(r).slice(0, 600));
  const jobs = async () => JSON.parse(await jobsAndCard()).jobs;
  const open = (list) => list.filter(([, state]) => state !== "exited");
  const before = await jobs();
  check("the two on the stick and the queued one are all still open", open(before).length >= 3, JSON.stringify(before));
  unmapStick();
  note(`${Q} removed while ${encoders().length} export encode(s) ran`);
  const t0 = performance.now();
  const landed = !!r?.ok && !!(await until(() => existsSync(third) && encoders().length === 0, 420_000, 1000));
  check("the queued export to the PC lands", landed, landed ? `${Math.round(performance.now() - t0)} ms after the pull` : await jobsAndCard());
  if (landed) {
    const info = media.probe(third);
    const want = 3 + media.endCardSeconds(640, 360);
    check("its file is whole", Math.abs(info.duration - want) < 0.5, `${info.duration} s, expected ${want} s`);
    const decoded = media.decodesCleanly(third);
    check("every frame of it decodes", decoded.ok, decoded.errors);
  } else {
    await shot("S3c-stuck");
  }
  const after = await until(async () => { const l = await jobs(); return open(l).length === 0 ? l : null; }, 60_000, 1000);
  check("no export is left queued or running", !!after, after ? JSON.stringify(after) : await jobsAndCard());
  await exportWorks(path.join(pc, "s3c-dialog.mp4"), "S3c-dialog", "a plain export from the dialog after that works", 180_000);
  await quit();
  note(`log: ${journalLines().join(" | ") || "nothing about the journal"}`);
});

// ---- the end -------------------------------------------------------------------------------------------------------

await scenario("cleanup", "remove the test projects and the drive letter", async () => {
  unmapStick();
  journalHolds("end", []);
  await start("cleanup");
  const gone = await journey.removeProjects(await app.alive(), Object.values(made).map((p) => p.id));
  note(`projects removed: ${JSON.stringify(gone.map((g) => [g.id, g.gone]))}`);
  await quit();
});
removeBulk();
const logs = path.join(localData, "logs");
if (existsSync(logs)) cpSync(logs, path.join(evidence, "tauri-logs"), { recursive: true });
const all = results.scenarios.flatMap((s) => s.checks.map((c) => ({ ...c, id: s.id })));
results.passed = all.filter((c) => c.ok).length;
results.failed = all.filter((c) => !c.ok).map((c) => `${c.id}: ${c.name}`);
results.finishedAt = new Date().toISOString();
save();
console.log(`\n${BUILD}: ${results.passed}/${all.length} checks passed`);
for (const f of results.failed) console.log(`  FAILED ${f}`);
process.exit(results.failed.length ? 1 : 0);
