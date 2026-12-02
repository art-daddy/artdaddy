// Exports that ask instead of stopping (art-daddy/backlog#286, art-daddy/artdaddy#98). The owner, 2 Dec 2026: "Ask: 'No
// progress for 3 min: Keep waiting / Stop', never stop by itself" and "No hard stop: ask at 4 hours, the export keeps
// going". Judged in the REAL app: the export card and the Export dialog (read from the screen, answered with clicks), the
// assistant's rows over MCP from another program, the report the app builds when the export ends, the taskbar (the
// shell's own flash notices, attention/flashWatch.cs), the native runner's job list and the delivered file.
//
// The slow PC is 12-slow-pc.mjs's shim (slowpc/): the scenarios that hang or slow an export run on a build staged with it
// (ARTDADDY_QA_EXPORT_EXE). `suspend` is a hung export, `blocked` a disk that takes nothing.
//
// Four hours are not waited for. The four-hour scenarios put a fake clock in the page before the export starts
// (FOUR_HOUR_CLOCK): the page's Date.now runs CLOCK_RATE times faster, and the export watch's 5 s tick (the one setInterval
// of 5 s that timeline/exportQueue.ts makes) comes every FAST_TICK_MS, so each tick is a 15 s step of the watch's clock,
// under the 30 s it reads as the PC asleep, and four hours pass in four minutes. ffmpeg, the native runner and the files
// keep real time, and so does the processes' activity reading (every 5 s real, so it is always stale on the fake clock: only
// the busy ceilings can ask there). The page is reloaded afterwards, which takes the fake clock away.
//
// Named scenarios only (none runs in a default lane run):
//   ARTDADDY_QA_EXPORT_EXE=<shim folder>\artdaddy.exe ... run.mjs ask-hung,ask-moves-again,ask-switch,ask-hung-on-chip
//   ARTDADDY_QA_EXPORT_EXE=<shim folder>\artdaddy.exe ... run.mjs ask-four-hours
//   ARTDADDY_QA_EXPORT_EXE=<shim folder>\artdaddy.exe ... run.mjs ask-assistant-leaves-it   (waits for a person or a Copilot
//                                                         chat over MCP to look, then for <scenario folder>\assistant-done.txt)
//   ARTDADDY_QA_EXPORT_EXE=<any folder>\artdaddy.exe ... run.mjs ask-native-deadline,ask-crash-recovery
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { journalDir, PAGE_ROOT, root, STAGED_EXE } from "../app.mjs";
import { cardState, DIALOG, dialogState, exportProcesses, fileState, nativeDialog, openExportDialog, openMenu, pressInDialog, saveAs, sleep, waitForEnd } from "../journey.mjs";
import { mcpClient } from "../mcp.mjs";
import { busyClip, partialsIn, sha256 } from "../media.mjs";
import { outDir, projectWith } from "./01-dialog.mjs";
import { encoderGone, waitForPercent } from "./02-cancel.mjs";
import { FIXTURES, fileChecks, onTheProcessor, percentOf, rowOf, shimmed, slowPc, stages, startExport, waitNotice, watchReports } from "./12-slow-pc.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const CARD = '[aria-label="exports"]';
const STALL_Q = "[data-testid=export-stall-question]";
const LONG_Q = "[data-testid=export-long-run-question]";
const SHIM_NEEDED = "needs a build staged with the slow-PC shim (ARTDADDY_QA_EXPORT_EXE)";
/** The no-progress rule's interval for an idle export (exportTrace.ts STALL_STOP_SECONDS). */
const RULE_S = 180;
const FOUR_HOURS_S = 4 * 3600;
const CLOCK_RATE = 60;
const FAST_TICK_MS = 250;
/** The commit that took the native runner's deadline off exports (#98's second commit). */
const NO_DEADLINE = "9eb51723";
/** The four-hour scenarios' export: long enough to still be rendering on the shim's two processors after four fake hours
 *  (about 0.65 times real time on the lab PC: 300 s of video take about 8 minutes). */
const LONG_CLIP_S = 300;

const round1 = (x) => Math.round(x * 10) / 10;
const ENDED = ["Done", "Failed", "Cancelled"];
const ended = (l) => !!l && (ENDED.includes(l.status ?? "") || ["done", "failed", "cancelled"].includes(l.row?.state ?? ""));
const asked = (l) => !!(l.cardStall || l.dialogStall);
const askedLong = (l) => !!(l.cardLong || l.dialogLong);

const PAGE_LOOK = `(() => {
  const text = (sel) => { const e = document.querySelector(sel); return e ? e.innerText.replace(/\\s+/g, ' ').trim() : null; };
  const live = window.__artdaddyTest?.exportJob?.getState().live ?? null;
  return {
    card: text('${CARD} [data-testid=export-card-status]'),
    cardText: text('${CARD}'),
    cardStall: text('${CARD} ${STALL_Q}'),
    cardLong: text('${CARD} ${LONG_Q}'),
    dialogStall: text('${DIALOG} ${STALL_Q}'),
    dialogLong: text('${DIALOG} ${LONG_Q}'),
    asking: live ? live.asking === true : null,
    askingLong: live ? live.askingLong === true : null,
    frame: live ? (live.frame ?? null) : null,
    clock: Date.now(),
    visibility: document.visibilityState,
  };
})()`;

/** The page's export records for one file (timeline/exportQueue.ts): its state, when its run began on the page's clock, its
 *  attempt; and how long ago that was on the page's clock (the fake one, when it is in). */
const recordsOf = (name) => `import('/src/timeline/exportQueue.ts').then((m) => m.listExportRecords()
  .filter((r) => String(r.filename ?? '').endsWith(${JSON.stringify(name)}))
  .map((r) => ({ job_id: r.job_id, state: r.state, attempt: r.attempt ?? 1, restarted: r.restarted ?? null, ranAt: r.ranAt ?? null,
    ranForS: r.ranAt ? Math.round((Date.now() - r.ranAt) / 1000) : null })), (e) => 'unreadable: ' + String(e))`;

/** The native runner's jobs as the page can list them (jobs_list): each job's lane, state and the deadline the runner put
 *  on it, if any (`_native_execution_deadline`, ms since 1970). */
const NATIVE_JOBS = `window.__TAURI_INTERNALS__.invoke('jobs_list').then((list) => list.map((j) => ({ id: j.id, lane: j.lane,
  state: j.state, kind: j.meta?.kind ?? null, deadline: j.meta?._native_execution_deadline ?? null, queuedAt: j.queued_at,
  startedAt: j.started_at ?? null })), (e) => 'refused: ' + String(e))`;

/** The fake clock of the four-hour scenarios (see the top of this file). Installed before the export begins, so the export
 *  watch takes this Date.now as its clock and this tick as its rhythm. */
const FOUR_HOUR_CLOCK = `(() => {
  if (window.__qaClock) return 'already in';
  const realNow = Date.now.bind(Date);
  const realSetInterval = window.setInterval.bind(window);
  const t0 = realNow();
  const clock = { rate: ${CLOCK_RATE}, t0, fastTicks: 0 };
  window.__qaClock = clock;
  Date.now = () => { const r = realNow(); return r + (r - t0) * (clock.rate - 1); };
  window.setInterval = function (fn, ms, ...rest) {
    if (ms === 5000 && /\\/src\\/timeline\\/exportQueue\\.ts/.test(new Error().stack ?? '')) {
      clock.fastTicks++;
      return realSetInterval(fn, ${FAST_TICK_MS}, ...rest);
    }
    return realSetInterval(fn, ms, ...rest);
  };
  return 'in: the page clock runs ' + clock.rate + ' times faster, the export watch ticks every ${FAST_TICK_MS} ms';
})()`;

/** What a person can see of one export at one look: the dialog (when it is open), the card, the two questions where each is
 *  shown, the page's own flags, and with `mcp` the assistant's row; with `records` the page's record of the export. */
async function lookAt(t, started, { mcp = null, records = false } = {}) {
  const at = round1((performance.now() - started.savedAt) / 1000);
  const s = await dialogState(t.d);
  const page = await t.d.eval(PAGE_LOOK).catch((e) => ({ error: String(e?.message ?? e) }));
  let row = null;
  let mcpMs = null;
  if (mcp) ({ row, ms: mcpMs } = await rowOf(mcp, started.name));
  const rec = records ? await t.d.eval(recordsOf(started.name)).catch(() => null) : undefined;
  return { at, wall: Date.now(), open: !!s.open, status: s.open ? (s.status ?? "") : null, pace: s.open ? (s.pace ?? "") : null, ...page, row, mcpMs, ...(rec !== undefined ? { rec } : {}) };
}

/** Looks at one export, keeping every look in `looks`. `until` looks every `every` ms (the assistant's row every `mcpEvery`-th
 *  look) until `pred` holds, and resolves with that look, or null after `ms`. */
function looker(t, started, looks, mcp, { records = false } = {}) {
  let n = 0;
  const look = async (withRow = false) => {
    const l = await lookAt(t, started, { mcp: withRow ? mcp : null, records });
    looks.push(l);
    return l;
  };
  const until = async (pred, { every = 2000, mcpEvery = 0, ms = 600_000 } = {}) => {
    const end = Date.now() + ms;
    for (;;) {
      n++;
      const l = await look(!!mcp && mcpEvery > 0 && n % mcpEvery === 0);
      if (pred(l)) return l;
      if (Date.now() > end) return null;
      await sleep(every);
    }
  };
  return { look, until };
}

/** Where an export is made to stand still or slow down (percent made), ARTDADDY_QA_ASK_HANG_AT, default 10: the questions do
 *  not depend on where, and on a busy lab PC an export takes minutes to reach a third. */
const HANG_AT = Number(process.env.ARTDADDY_QA_ASK_HANG_AT || 10);

/** The shim's small PC for the next export (slowpc/config.txt, read as each export starts): pinned to two logical processors
 *  with -threads 2, as 12-slow-pc.mjs runs, or not pinned at all. The questions need an export that stands still or moves,
 *  not a small PC; unpinned, it reaches its hang point quickly even when other work fills the PC. */
function shimPinned(pinned) {
  if (!shimmed()) return;
  writeFileSync(path.join(path.dirname(STAGED_EXE), "slowpc", "config.txt"), pinned ? "affinity=0x3\nthreads=2\n" : "affinity=0\nthreads=0\n");
}

/** An MCP client to this run's app, or null when another program holds port 19787 (an eval host, the owner's app): then
 *  the assistant's rows are not read, and the checks that need them say "not judged". Never a call to someone else's app. */
async function ourMcp(t) {
  const holder = spawnSync("powershell", ["-NoProfile", "-Command", "(Get-NetTCPConnection -LocalPort 19787 -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1).OwningProcess"], { encoding: "utf8" }).stdout.trim();
  if (Number(holder) === t.pid) return mcpClient();
  t.note(`the assistant's rows are not read: port 19787 is held by ${holder || "nobody"}, not this app (pid ${t.pid})`);
  return null;
}

/** An export of a 30 s vertical section on the processor, hung at HANG_AT %: the shim suspends its encoder. */
async function hungExport(t, label, { chip = false, seconds = 30 } = {}) {
  slowPc(t, "open");
  shimPinned(false);
  if (!chip) await onTheProcessor(t);
  const started = await startExport(t, label, busyClip(FIXTURES, { seconds, width: 1080, height: 1920 }));
  const mcp = await ourMcp(t);
  const looks = [];
  const w = looker(t, started, looks, mcp);
  const at = await w.until((l) => (percentOf(l.status) ?? 0) >= HANG_AT || ended(l), { every: 250, ms: 1_200_000 });
  if (!at || ended(at)) throw new Error(`the export never reached ${HANG_AT} % (${at?.status ?? "timed out after 20 min"})`);
  const encoders = exportProcesses();
  slowPc(t, "suspend", at.at);
  return { started, mcp, looks, w, hungAt: at.at, encoders };
}

/** The taskbar witness (attention/flashWatch.cs): compiled into the lane's reports folder when its source is newer, started
 *  for one scenario, and read for the flashes of one process's windows. */
const CSC = "C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe";
function startTaskbarWatch(t) {
  const dir = path.join(root, "reports", "qa", "export", "attention");
  mkdirSync(dir, { recursive: true });
  const source = path.join(here, "..", "attention", "flashWatch.cs");
  const exe = path.join(dir, "flashWatch.exe");
  if (!existsSync(exe) || statSync(exe).mtimeMs < statSync(source).mtimeMs) {
    const r = spawnSync(CSC, ["/nologo", "/optimize+", "/target:winexe", "/platform:x64", `/out:${exe}`, source], { encoding: "utf8" });
    if (r.status !== 0) throw new Error(`attention/flashWatch.cs did not compile:\n${r.stdout}${r.stderr}`);
  }
  const log = path.join(t.dir, "taskbar.log");
  const child = spawn(exe, [log], { stdio: "ignore", windowsHide: true });
  const lines = () => (existsSync(log) ? readFileSync(log, "utf8").split(/\r?\n/).filter(Boolean) : []);
  return {
    log,
    ready: () => lines().some((l) => / ready pid=/.test(l)),
    /** The flashes of `pid`'s windows: when (ms since 1970), and which process had the window in front then. */
    flashes: (pid) =>
      lines()
        .map((l) => /^(\S+) flash hwnd=(\d+) pid=(\d+) foreground_pid=(\d+) title=(.*)$/.exec(l))
        .filter((m) => m && Number(m[3]) === pid)
        .map((m) => ({ at: Date.parse(m[1]), front: Number(m[4]), title: m[5] })),
    stop: () => spawnSync("taskkill.exe", ["/PID", String(child.pid), "/F"], { windowsHide: true }),
  };
}

/** The page's requests for the person's attention (askForAttention -> requestUserAttention), as they leave the page: its IPC
 *  call is paused, written down and let go (CDP Fetch). */
async function watchAttention(d) {
  const { cdp } = d;
  const seen = [];
  const before = d.onEvent;
  const mine = (m) => {
    if (m.method !== "Fetch.requestPaused") return before?.(m);
    const { requestId, request } = m.params;
    try {
      seen.push({ cmd: decodeURIComponent(new URL(request.url).pathname.slice(1)), wall: Date.now() });
    } finally {
      cdp.send("Fetch.continueRequest", { requestId }).catch(() => {});
    }
  };
  d.onEvent = mine;
  await cdp.send("Fetch.enable", { patterns: [{ urlPattern: "*ipc.localhost/plugin%3Awindow%7Crequest_user_attention*", requestStage: "Request" }] });
  return {
    seen,
    async stop() {
      await cdp.send("Fetch.disable").catch(() => {});
      if (d.onEvent === mine) d.onEvent = before;
    },
  };
}

/** Whether the app's window has the keyboard focus now (askForAttention flashes the taskbar only when it has not). */
function isFocused(d) {
  return d
    .eval(`window.__TAURI_INTERNALS__.invoke('plugin:window|is_focused', { label: window.__TAURI_INTERNALS__.metadata?.currentWindow?.label ?? 'main' })`)
    .catch((e) => `unknown: ${e?.message ?? e}`);
}

/** The taskbar at a question that came up at `wall` (ms since 1970): what the page asked for and what the shell flashed. A flash
 *  is expected unless the app's window was in front: askForAttention asks nothing then, by design. */
async function taskbarAt(t, taskbar, attention, wall, label) {
  await sleep(3000);
  const near = (x) => x >= wall - 15_000 && x <= wall + 15_000;
  const requests = attention.seen.filter((r) => near(r.wall));
  const flashes = taskbar.flashes(t.pid).filter((f) => near(f.at));
  const focused = await isFocused(t.d);
  const fronts = [...new Set(flashes.map((f) => f.front))];
  t.note(`${label}: the page asked for attention ${requests.length} time(s); the shell flashed the app's taskbar button ${flashes.length} time(s)${fronts.length ? ` (the window in front belonged to pid ${fronts.join(", ")})` : ""}; the app's window has the focus now: ${focused}`);
  if (focused === true && flashes.length === 0)
    t.note(`${label}: no flash, and none is due: the app's window had the focus (askForAttention flashes only a window that is not in front)`);
  else
    t.check(`${label}: the taskbar flashed (the shell announced a flash of the app's window)`, flashes.length > 0,
      `requests seen leaving the page ${requests.length}, flashes ${flashes.length}, focused ${focused}`);
  return { requests, flashes, focused };
}

/** The trace of the report the app built for this export (src/api/exportEvents.ts reportExport, read as 12-slow-pc.mjs reads it). */
function traceOf(reports) {
  return reports.seen.flatMap((s) => {
    try {
      return JSON.parse(s).trace ?? [];
    } catch {
      return [];
    }
  });
}
const showTrace = (events) => events.filter((e) => /dialog_|cancelled|outcome|stall/.test(e.e)).map((e) => `${e.e}:${e.v}:${e.n}:${e.m}`).join(" ");

/** Close the open project (setup for a page reload: nothing of a project is mid-write). */
async function closeProject(t) {
  await t.d.key("Escape");
  if (await t.d.eval("location.pathname.startsWith('/p/')")) {
    await openMenu(t.d, "File", "Close Project");
    await t.d.waitFor("!location.pathname.startsWith('/p/')", 20_000);
    await sleep(500);
  }
}

/** Clean-up only, when a scenario stopped part-way: cancel what still runs or waits, through the queue's own cancel (as the
 *  app's quit does), and let the encoder go. Resolves with what it cancelled. */
async function cancelLeftovers(t) {
  const left = await t.d
    .eval(`import('/src/timeline/exportQueue.ts').then((m) => m.listExportRecords().filter((r) => r.state === 'running' || r.state === 'queued')
      .map((r) => (m.cancelExport(r.job_id, 'app'), r.filename)), (e) => [])`)
    .catch(() => []);
  if (left.length) {
    t.note(`clean-up: cancelled what was left running: ${left.join(", ")}`);
    await encoderGone(30_000);
  }
  return left;
}

/** Load the page again (what a restart of the app does to it): stored answers are read again, and a fake clock is gone. */
async function reloadPage(t) {
  if (shimmed()) slowPc(t, "open");
  await cancelLeftovers(t);
  await closeProject(t).catch((e) => t.note(`closing the project before the reload: ${e.message}`));
  await t.d.eval("setTimeout(() => location.reload(), 100), 'reloading'").catch(() => {});
  await sleep(3000);
  const d = await t.app.alive();
  await d.waitFor(`[...document.querySelectorAll('button')].some((b) => (b.innerText ?? '').trim() === 'File')`, 180_000);
  await d.waitFor("!!window.__artdaddyTest", 60_000);
  await sleep(1500);
}

/** What the server's last answer left on this PC for the export switches (api/exportFlags.ts keeps it under
 *  artdaddy.exportFlags.v1 and reads it as the page loads), then a reload: the way a switch turned off reaches the app. */
async function storedSwitches(t, flags) {
  if (shimmed()) slowPc(t, "open");
  await cancelLeftovers(t);
  await closeProject(t);
  await t.d.eval(flags ? `localStorage.setItem('artdaddy.exportFlags.v1', ${JSON.stringify(JSON.stringify(flags))}), 'set'` : "localStorage.removeItem('artdaddy.exportFlags.v1'), 'removed'");
  await reloadPage(t);
  return t.d.eval(`import('/src/api/exportFlags.ts').then((m) => ({ stall_stop: m.exportFlag('stall_stop'), idle_rule: m.exportFlag('idle_rule'), asks: m.noProgressQuestionOn() }))`);
}

/** Start an export of a new project holding `clips`, with `beforeExport` run just before Export is pressed. */
async function beginExport(t, label, clips, { beforeExport } = {}) {
  await projectWith(t, label, clips);
  const name = `${label.replaceAll(" ", "-")}.mp4`;
  const out = path.join(outDir(t), name);
  if (beforeExport) await beforeExport();
  await openExportDialog(t.d);
  await pressInDialog(t.d, "Export");
  // Five minutes: a freshly written large fixture can keep the PC (and its virus scan) busy before Save As appears.
  const answer = saveAs(t.pid, out, { timeoutMs: 300_000 });
  if (!answer.ok) throw new Error(`Save As: ${answer.reason ?? JSON.stringify(answer)}`);
  const savedAt = performance.now();
  const notice = await waitNotice(t.d, 8000);
  if (notice) {
    t.note(`the app asked first: ${notice}`);
    await t.d.clickText("Continue", { sel: "button" });
  }
  return { out, name, savedAt, notice };
}

/** Export the open project again, to `name`, through the dialog (as a person does after an export ended). */
async function exportAgain(t, name) {
  await t.d.key("Escape");
  await sleep(500);
  await openExportDialog(t.d);
  await pressInDialog(t.d, "Export");
  const out = path.join(outDir(t), name);
  const answer = saveAs(t.pid, out, { timeoutMs: 120_000 });
  if (!answer.ok) throw new Error(`Save As: ${answer.reason ?? JSON.stringify(answer)}`);
  const savedAt = performance.now();
  const notice = await waitNotice(t.d, 6000);
  if (notice) {
    t.note(`the app asked first: ${notice}`);
    await t.d.clickText("Continue", { sel: "button" });
  }
  return { out, name, savedAt };
}

/** The app's window by its process: minimized (6), or shown again without taking the focus (4). */
function showWindow(pid, how, hwnd = null) {
  const handle = hwnd ? `[System.IntPtr]${hwnd}` : `(Get-Process -Id ${Number(pid)}).MainWindowHandle`;
  const script = `Add-Type -Namespace QaWin -Name U -MemberDefinition '[DllImport("user32.dll")] public static extern bool ShowWindow(System.IntPtr h, int c); [DllImport("user32.dll")] public static extern bool IsIconic(System.IntPtr h);'; $h = ${handle}; [void][QaWin.U]::ShowWindow($h, ${Number(how)}); Start-Sleep -Milliseconds 400; "$([int64]$h) $([QaWin.U]::IsIconic($h))"`;
  const r = spawnSync("powershell", ["-NoProfile", "-Command", script], { encoding: "utf8", windowsHide: true });
  const [h, iconic] = (r.stdout || "").trim().split(/\s+/);
  return { hwnd: Number(h), minimized: iconic === "True", error: (r.stderr || "").trim().slice(0, 200) };
}

const STALL_TEXT = /^No progress for (\d+) min\s*Keep waiting\s*Stop$/;
const LONG_TEXT = /^Still exporting after 4 hours\s*Keep going\s*Stop$/;
const WAITING_NOTE = /^Waiting for your answer: no progress for \d+ min\. ArtDaddy is asking on the export card, in its window, whether to keep waiting or stop; it does not stop the export by itself\. Pass this on to the person, and do not cancel the export unless their latest message asks you to stop it\.$/;
const LONG_NOTE = /^Waiting for your answer: still exporting after 4 hours\. ArtDaddy is asking on the export card, in its window, whether to keep going or stop; the export keeps running meanwhile, and the app does not stop it by itself\. Pass this on to the person, and do not cancel the export unless their latest message asks you to stop it\.$/;
const ASKS_LATER = /If it stays stuck, the app asks them on its export card whether to keep waiting or stop\./;

/** The answer to a question, as a person clicks it. `where`: the card (the dialog is hidden first: it covers the card) or the
 *  Export dialog. */
async function answer(t, where, which, label) {
  if (where === "card") {
    if ((await dialogState(t.d)).open) {
      await pressInDialog(t.d, "Hide");
      await sleep(700);
    }
    await t.d.clickText(label, { sel: `${CARD} ${which} button` });
  } else {
    if (!(await dialogState(t.d)).open) await openExportDialog(t.d);
    await t.d.clickText(label, { sel: `${DIALOG} ${which} button` });
  }
}

/** After a Stop clicked at `clickedAt` (performance.now()): the encoder gone, the export cancelled as the person's (`by`),
 *  nothing left at the destination. */
async function stoppedChecks(t, started, mcp, reports, by, clickedAt) {
  const g0 = performance.now();
  const goneMs = await encoderGone(30_000);
  const clickToGone = goneMs === null ? null : g0 - clickedAt + goneMs;
  if (clickToGone !== null) t.time("ask.stop.click-to-encoder-stopped", clickToGone);
  t.check("Stop ended the encoder within 10 s", clickToGone !== null && clickToGone < 10_000, clickToGone === null ? "still running after 30 s" : `${Math.round(clickToGone)} ms`);
  await sleep(2500);
  const s = await dialogState(t.d);
  let row = null;
  if (mcp) {
    ({ row } = await rowOf(mcp, started.name));
    t.check("it ended as a cancel, not a failure (the assistant's row says cancelled, with no failure)", row?.state === "cancelled" && !row.failure && !row.failure_code, JSON.stringify(row));
  } else {
    // Without the assistant's row: the Export dialog's queue (this export's row) and the report's trace below.
    if (!s.open) await openExportDialog(t.d).catch(() => {});
    const queue = (await dialogState(t.d)).queue ?? [];
    const mine = queue.find((r) => r.name === started.name);
    t.check("it ended as a cancel, not a failure (the Export dialog's queue says Cancelled)", /Cancelled/.test(mine?.text ?? ""), JSON.stringify(mine ?? queue));
    if (!s.open) await t.d.key("Escape");
    t.note("the assistant's row was not read (another program holds the MCP port): the queue and the trace judge it");
  }
  if (s.open) t.check('the dialog says "Cancelled"', s.status === "Cancelled", s.status);
  await sleep(1500);
  await reports.stop();
  const events = traceOf(reports);
  t.note(`the report's trace: ${showTrace(events)}`);
  const cancels = events.filter((e) => e.e === "cancelled").map((e) => e.v);
  t.check(`the report says the person cancelled it (cancelled:${by})`, cancels.length === 1 && cancels[0] === by, cancels.join(", ") || "no cancel in the trace");
  const who = by === "person_dialog" ? 1 : 2;
  t.check(`and that the cancel answered the question (dialog_choice cancel, from the ${who === 1 ? "dialog" : "card"})`, events.some((e) => e.e === "dialog_choice" && e.v === "cancel" && e.m === who), showTrace(events));
  t.check("and no outcome other than the cancel (no failure, no time limit)", !events.some((e) => e.e === "outcome" && e.v !== "cancelled"), showTrace(events));
  t.check("nothing was left at the destination", !fileState(started.out), started.out);
  t.check("and no hidden partial beside it", partialsIn(path.dirname(started.out)).length === 0, partialsIn(path.dirname(started.out)).join(", "));
  return { row, events };
}

/** Is the page served from a worktree that has commit `sha`? */
function pageHas(sha) {
  return spawnSync("git", ["-C", PAGE_ROOT, "merge-base", "--is-ancestor", sha, "HEAD"], { encoding: "utf8" }).status === 0;
}

/** The export journal entry (native, this identity's intents-v1) whose destination is `dest` (or whose id is `id`: a
 *  recovered export's destination moves to the name beside), with its file. The journal keeps Windows' long form
 *  (`\\?\C:\...`). */
function journalEntryFor(dest, id = null) {
  const plain = (p) => path.resolve(String(p ?? "").replace(/^\\\\\?\\UNC\\/i, "\\\\").replace(/^\\\\\?\\/, ""));
  const dir = journalDir();
  if (!existsSync(dir)) return null;
  for (const name of readdirSync(dir).filter((n) => n.endsWith(".json"))) {
    const file = path.join(dir, name);
    try {
      const entry = JSON.parse(readFileSync(file, "utf8"));
      if (id ? entry.id === id : plain(entry.dest_path).toLowerCase() === plain(dest).toLowerCase()) return { file, entry };
    } catch {
      /* not one of ours, or mid-write */
    }
  }
  return null;
}

/** A file's size and its three times exactly as Windows keeps them (FILETIME: 100 ns steps since 1601, as text: they pass 2^53). */
function fileTimes(file) {
  const r = spawnSync("powershell", ["-NoProfile", "-Command",
    `$i = Get-Item -LiteralPath '${file.replaceAll("'", "''")}'; "$($i.Length) $($i.CreationTimeUtc.ToFileTimeUtc()) $($i.LastWriteTimeUtc.ToFileTimeUtc()) $($i.LastAccessTimeUtc.ToFileTimeUtc())"`], { encoding: "utf8", windowsHide: true });
  const [size, created, written, accessed] = (r.stdout || "").trim().split(/\s+/);
  return { size: Number(size), created, written, accessed };
}

/** Put a DIFFERENT file at `dest` (a new file: other bytes, another file id) with the same size as the one there and the
 *  given times: what a size-and-times check reads as the file it saw before. Its hash comes from memory: reading the
 *  file back would move its last-access time. */
function swapForLookAlike(dest, times) {
  const other = Buffer.from(readFileSync(dest));
  const mid = Math.floor(other.length / 2);
  for (let i = mid; i < Math.min(other.length, mid + 1024); i++) other[i] ^= 0xff;
  const sha256 = createHash("sha256").update(other).digest("hex");
  const idBefore = statSync(dest, { bigint: true }).ino;
  const fresh = `${dest}.qa-new`;
  writeFileSync(fresh, other);
  rmSync(dest);
  renameSync(fresh, dest);
  const q = dest.replaceAll("'", "''");
  const r = spawnSync("powershell", ["-NoProfile", "-Command",
    `$i = Get-Item -LiteralPath '${q}'; $i.CreationTimeUtc = [DateTime]::FromFileTimeUtc(${times.created}); $i.LastWriteTimeUtc = [DateTime]::FromFileTimeUtc(${times.written}); $i.LastAccessTimeUtc = [DateTime]::FromFileTimeUtc(${times.accessed})`], { encoding: "utf8", windowsHide: true });
  const idAfter = statSync(dest, { bigint: true }).ino;
  return { sha256, newFile: idBefore !== idAfter, idBefore: String(idBefore), idAfter: String(idAfter), error: (r.stderr || "").trim().slice(0, 200) };
}

export const scenarios = [
  {
    // J1: hung -> asks at 3 min; waiting on it still runs at 10 min; Keep waiting brings it back only after a whole interval;
    // Stop is the person's cancel; the next export starts normally. J4 (taskbar) and J5 (the assistant's row) ride along.
    name: "ask-hung-keep-waiting-then-stop",
    group: "ask",
    named: true,
    needsMcp: true,
    async run(t) {
      if (!shimmed()) return t.notRun(SHIM_NEEDED);
      const taskbar = startTaskbarWatch(t);
      const attention = await watchAttention(t.d);
      let h = null;
      try {
        h = await hungExport(t, "hung asks");
        const { started, mcp, looks, w, hungAt } = h;
        t.note(`hung at ${hungAt} s after Save (${HANG_AT} %); encoder: ${/-c:v\s+(\S+)/.exec(h.encoders[0]?.cmd ?? "")?.[1] ?? "unknown"}`);
        const jobs = await t.d.eval(NATIVE_JOBS);
        t.note(`the native runner's jobs while it renders: ${JSON.stringify(jobs)}`);

        // 1. The question, at three minutes.
        const q1 = await w.until((l) => asked(l) || ended(l), { every: 2000, mcpEvery: 3, ms: 420_000 });
        if (!q1 || !asked(q1)) {
          t.check("the app asked within seven minutes of the export standing still", false, q1 ? `it ended: ${q1.status}` : "no question");
          return;
        }
        const after1 = round1(q1.at - hungAt);
        t.time("ask.hung.stood-still-to-question", after1 * 1000, { rule: `${RULE_S} s of idle` });
        // The rule asks once the export has stood still for three minutes AND the app's own reading of its processes has
        // been idle for those three minutes (#86's activity reading, unchanged by #98): a hung encoder's memory can still be
        // read as busy for a while after it stops (paging), which moves the question later by that while.
        const busyLooks = looks.filter((l) => l.at > hungAt && l.at < q1.at && /Still working/.test(l.card ?? ""));
        t.note(`looks that read the hung export as busy before the question: ${busyLooks.length}${busyLooks.length ? ` (last at ${round1(busyLooks.at(-1).at - hungAt)} s after the hang: "${busyLooks.at(-1).card}")` : ""}`);
        t.check("the question came no earlier than three minutes after the export stopped moving, and within a minute more (175 to 240 s)", after1 >= 175 && after1 <= 240, `${after1} s`);
        t.check('the card asks "No progress for 3 min" with Keep waiting and Stop', /^No progress for 3 min\s*Keep waiting\s*Stop$/.test(q1.cardStall ?? ""), q1.cardStall);
        t.check("the Export dialog asks the same", q1.dialogStall === q1.cardStall, q1.dialogStall);
        await t.shot("question-at-3-min");
        const before = looks.filter((l) => l.at > hungAt && l.at < q1.at);
        t.check("before the three minutes nothing was asked and nothing stopped", before.length > 0 && !before.some((l) => asked(l) || l.asking === true || ended(l)), `${before.length} looks`);
        t.check("the card never said ArtDaddy would stop it", !looks.some((l) => /stops it|will stop|be stopped/i.test(l.cardText ?? "")), "");
        const banner = [...new Set(before.map((l) => /If nothing moves for 3 minutes[^.]*\./.exec(l.cardText ?? "")?.[0]).filter(Boolean))];
        t.note(`the stopped-moving banner before the question: ${banner.join(" | ") || "not shown"}`);
        const quietRows = before.map((l) => l.row).filter((r) => r && r.state === "running" && r.note && r.working !== true);
        t.note(`a row before the question: ${JSON.stringify(quietRows.at(-1) ?? null)}`);
        t.check('before the question the assistant was told, for a quiet export not read as busy, that the app will ask ("If it stays stuck, the app asks them …")', quietRows.length > 0 && quietRows.every((r) => ASKS_LATER.test(r.note)), quietRows.map((r) => r.note).join(" | ").slice(0, 400));
        await taskbarAt(t, taskbar, attention, q1.wall, "the first question");

        // 2. Waiting on, to ten minutes after the export stood still.
        const alive = [];
        let lastPs = 0;
        for (let i = 1; ; i++) {
          const l = await w.look(i % 5 === 0);
          if (Date.now() - lastPs > 30_000) {
            lastPs = Date.now();
            alive.push({ at: l.at, encoders: exportProcesses().length });
          }
          if (l.at - hungAt >= 600 || ended(l)) break;
          await sleep(2000);
        }
        const during = looks.filter((l) => l.at >= q1.at);
        const last = during.at(-1);
        t.time("ask.hung.waited-on", (last.at - hungAt) * 1000);
        t.check("waiting on, it still runs ten minutes after it stood still", !ended(last) && last.at - hungAt >= 600 && /Rendering/.test(last.status ?? ""), `${round1(last.at - hungAt)} s: ${last.status}`);
        t.check("it was never stopped (no look said Done, Failed or Cancelled)", !looks.some(ended), "");
        t.check("the question stayed up at every look", during.every(asked), during.filter((l) => !asked(l)).slice(0, 3).map((l) => `${l.at} s`).join(", "));
        t.check("its encoder was alive at every check (a process the app could still stop)", alive.length >= 10 && alive.every((x) => x.encoders >= 1), JSON.stringify(alive));
        const waitingRows = during.map((l) => l.row).filter(Boolean);
        t.note(`a row while it asked: ${JSON.stringify(waitingRows.at(-1) ?? null)}`);
        t.check('the assistant\'s row said "Waiting for your answer: no progress for N min." at every look, as running', waitingRows.length >= 5 && waitingRows.every((r) => r.state === "running" && WAITING_NOTE.test(r.note ?? "")), waitingRows.map((r) => r.note).find((n) => !WAITING_NOTE.test(n ?? "")) ?? "");
        t.check("and its count followed the card's (minutes of the whole silence)", waitingRows.every((r) => Number(/no progress for (\d+) min/.exec(r.note)?.[1]) >= 3), "");
        const ms = looks.map((l) => l.mcpMs).filter((x) => x !== null).sort((a, b) => a - b);
        if (ms.length) t.time("mcp.manage_exports.list", ms.at(-1), { median: ms[Math.floor(ms.length / 2)], calls: ms.length });

        // 3. Keep waiting, on the card.
        await answer(t, "card", STALL_Q, "Keep waiting");
        const keptAt = round1((performance.now() - started.savedAt) / 1000);
        const gone = await w.until((l) => !l.cardStall && l.asking === false, { every: 100, ms: 10_000 });
        if (gone) t.time("ask.keep-waiting.click-to-gone", (gone.at - keptAt) * 1000);
        t.check("Keep waiting took the question away at once (under 2 s)", !!gone && gone.at - keptAt < 2, gone ? `${round1(gone.at - keptAt)} s` : "still up after 10 s");
        await openExportDialog(t.d);
        const reopened = await w.look(true);
        t.check("the Export dialog, opened again, asks nothing: one answer closed both", !asked(reopened) && /Rendering/.test(reopened.status ?? ""), `${reopened.status} | ${reopened.dialogStall ?? "no question"}`);
        t.check("the export runs on (row running)", reopened.row?.state === "running", JSON.stringify(reopened.row));
        t.check("the assistant's row no longer says it waits for an answer", !/^Waiting for your answer/.test(reopened.row?.note ?? ""), reopened.row?.note);
        t.note(`the row after Keep waiting: ${JSON.stringify(reopened.row)}`);

        // 4. Back only after a whole interval more.
        const q2 = await w.until((l) => asked(l) || ended(l), { every: 1000, mcpEvery: 15, ms: 300_000 });
        if (!q2 || !asked(q2)) {
          t.check("the question came back after another interval", false, q2 ? `it ended: ${q2.status}` : "not within 5 min");
          return;
        }
        const after2 = round1(q2.at - keptAt);
        t.time("ask.keep-waiting.answer-to-question-again", after2 * 1000, { rule: `${RULE_S} s` });
        t.check("it came back only after another whole interval (175 to 195 s after Keep waiting)", after2 >= 175 && after2 <= 195, `${after2} s`);
        const minutes = Number(STALL_TEXT.exec(q2.cardStall ?? q2.dialogStall ?? "")?.[1] ?? NaN);
        const silence = (q2.at - hungAt) / 60;
        t.check("it says how long the export has made no progress in all (the whole silence)", minutes >= Math.floor(silence) - 1 && minutes <= Math.floor(silence), `"${q2.dialogStall ?? q2.cardStall}" at ${round1(silence)} min of silence`);
        await t.shot("question-again");
        await taskbarAt(t, taskbar, attention, q2.wall, "the question again");

        // 5. Stop, in the Export dialog.
        const reports = await watchReports(t.d);
        const s0 = performance.now();
        await answer(t, "dialog", STALL_Q, "Stop");
        await stoppedChecks(t, started, mcp, reports, "person_dialog", s0);

        // 6. The next export, of the same project, right after (the encoder is no longer held).
        slowPc(t, "open");
        const again = await exportAgain(t, "after-stop.mp4");
        const startedIn = await waitForPercent(t.d, 1, 120_000).then(() => (performance.now() - again.savedAt) / 1000, () => null);
        t.check("the next export started (its bar moved within two minutes)", startedIn !== null, startedIn === null ? "no progress" : `${round1(startedIn)} s`);
        const e2 = await waitForEnd(t.d, { ms: 900_000, every: 500 });
        t.time("export.after-stop.save-to-done", performance.now() - again.savedAt, { timelineSeconds: 30, encoder: "x264 on two processors (the shim)" });
        t.check("and finished", e2.status === "Done", e2.all?.slice(0, 200));
        if (e2.status === "Done") fileChecks(t, again.out, 30, 1080, 1920);
      } finally {
        slowPc(t, "open");
        shimPinned(true);
        await cancelLeftovers(t);
        if (h) writeFileSync(path.join(t.dir, "looks.json"), JSON.stringify(h.looks, null, 1));
        writeFileSync(path.join(t.dir, "attention.json"), JSON.stringify(attention.seen, null, 1));
        await attention.stop();
        taskbar.stop();
      }
    },
  },
  {
    // J1, short: hung -> asks at 3 min -> Stop in the Export dialog is the person's cancel, nothing is left, the next export
    // starts normally. Runs without the MCP door (the assistant's row is then not judged), so a build can be re-checked while
    // another program holds port 19787.
    name: "ask-hung-stop",
    group: "ask",
    named: true,
    async run(t) {
      if (!shimmed()) return t.notRun(SHIM_NEEDED);
      let h = null;
      try {
        h = await hungExport(t, "hung stop");
        const { started, mcp, w, hungAt } = h;
        t.note(`hung at ${hungAt} s after Save (${HANG_AT} %)`);
        const q = await w.until((l) => asked(l) || ended(l), { every: 2000, mcpEvery: mcp ? 5 : 0, ms: 600_000 });
        if (!q || !asked(q)) {
          t.check("the app asked within ten minutes of the export standing still", false, q ? `it ended: ${q.status}` : "no question");
          return;
        }
        const after = round1(q.at - hungAt);
        t.time("ask.hung.stood-still-to-question", after * 1000, { rule: `${RULE_S} s of idle` });
        t.check("it asked no earlier than three minutes after the export stopped moving (175 s or more)", after >= 175, `${after} s`);
        t.check('the card asks "No progress for N min" with Keep waiting and Stop', STALL_TEXT.test(q.cardStall ?? ""), q.cardStall);
        t.check("nothing ended before the question", !h.looks.some((l) => l.at < q.at && ended(l)), "");
        await t.shot("question");
        const reports = await watchReports(t.d);
        const s0 = performance.now();
        await answer(t, "dialog", STALL_Q, "Stop");
        await stoppedChecks(t, started, mcp, reports, "person_dialog", s0);
        slowPc(t, "open");
        const again = await exportAgain(t, "after-stop.mp4");
        const startedIn = await waitForPercent(t.d, 1, 120_000).then(() => (performance.now() - again.savedAt) / 1000, () => null);
        t.check("the next export started (its bar moved within two minutes)", startedIn !== null, startedIn === null ? "no progress" : `${round1(startedIn)} s`);
        const e2 = await waitForEnd(t.d, { ms: 900_000, every: 500 });
        t.time("export.after-stop.save-to-done", performance.now() - again.savedAt, { timelineSeconds: 30 });
        t.check("and finished", e2.status === "Done", e2.all?.slice(0, 200));
        if (e2.status === "Done") fileChecks(t, again.out, 30, 1080, 1920);
      } finally {
        slowPc(t, "open");
        shimPinned(true);
        await cancelLeftovers(t);
        if (h) writeFileSync(path.join(t.dir, "looks.json"), JSON.stringify(h.looks, null, 1));
      }
    },
  },
  {
    // J1b: an export that stands still before its first progress (its encoder held from the start). The rule waits five minutes
    // there (SLOW_START_SECONDS), not three: what does the card promise meanwhile, and when does it ask?
    name: "ask-hung-before-first-picture",
    group: "ask",
    named: true,
    needsMcp: true,
    async run(t) {
      if (!shimmed()) return t.notRun(SHIM_NEEDED);
      const looks = [];
      let started = null;
      try {
        shimPinned(false);
        await onTheProcessor(t);
        slowPc(t, "suspend");
        started = await startExport(t, "hung at start", busyClip(FIXTURES, { seconds: 30, width: 1080, height: 1920 }));
        const mcp = await mcpClient();
        const w = looker(t, started, looks, mcp);
        const q = await w.until((l) => asked(l) || ended(l), { every: 2000, mcpEvery: 5, ms: 540_000 });
        if (!q || !asked(q)) {
          t.check("the app asked within nine minutes", false, q ? `it ended: ${q.status}` : "no question");
          return;
        }
        t.time("ask.hung-at-start.save-to-question", q.at * 1000, { rule: "300 s of idle before the first progress" });
        t.note(`asked at ${q.at} s after Save: card "${q.cardStall}"; the card's line then: "${q.card}"`);
        t.check("it asked no earlier than five minutes (the rule before the first progress)", q.at >= 295, `${q.at} s`);
        await t.shot("question-before-first-picture");
        const promises = looks.filter((l) => l.at < q.at && /If nothing moves for 3 minutes/.test(l.cardText ?? ""));
        const late = promises.filter((l) => Number(/No progress for (\d+) min/.exec(l.cardText ?? "")?.[1] ?? 0) >= 3);
        t.note(`the banner's promise was shown from ${promises[0]?.at ?? "-"} s to ${promises.at(-1)?.at ?? "-"} s; e.g. "${/This export has stopped moving.*?Keep going/.exec(late[0]?.cardText ?? promises[0]?.cardText ?? "")?.[0] ?? ""}"`);
        t.check("the card never promised a question at 3 minutes once 3 minutes had passed with no question", late.length === 0,
          late.length ? `${late.length} looks from ${late[0].at} s to ${late.at(-1).at} s said "No progress for 3+ min" and "If nothing moves for 3 minutes, ArtDaddy will ask you what to do." with no question yet` : "");
        const reports = await watchReports(t.d);
        const s0 = performance.now();
        await answer(t, "card", STALL_Q, "Stop");
        await stoppedChecks(t, started, mcp, reports, "person_card", s0);
      } finally {
        slowPc(t, "open");
        shimPinned(true);
        await cancelLeftovers(t);
        writeFileSync(path.join(t.dir, "looks.json"), JSON.stringify(looks, null, 1));
      }
    },
  },
  {
    // J4 (probe): does the app's request for the person's attention reach the taskbar on this PC, in the window states a person
    // leaves it in? The app's own askForAttention (src/lib/attention.ts) and the window API under it, each with the taskbar
    // witness listening: the window minimized, then shown again but not in front.
    name: "ask-taskbar-probe",
    group: "ask-taskbar",
    named: true,
    async run(t) {
      const taskbar = startTaskbarWatch(t);
      let hwnd = null;
      const label = "window.__TAURI_INTERNALS__.metadata?.currentWindow?.label ?? 'main'";
      const APP_ASK = "import('/src/lib/attention.ts').then((m) => m.askForAttention()).then(() => 'asked (no error)', (e) => 'threw: ' + e)";
      const RAW = (type) => `window.__TAURI_INTERNALS__.invoke('plugin:window|request_user_attention', { label: ${label}, value: { type: '${type}' } }).then(() => 'ok', (e) => 'refused: ' + e)`;
      const results = [];
      const probe = async (what, call) => {
        await sleep(1500);
        const focused = await isFocused(t.d);
        const at = Date.now();
        const answer = await t.d.eval(call).catch((e) => `threw: ${e.message}`);
        await sleep(6000);
        const flashes = taskbar.flashes(t.pid).filter((f) => f.at >= at - 500);
        results.push({ what, focused, answer, flashes: flashes.length });
        t.note(`${what}: focused ${focused}; the call: ${JSON.stringify(answer)}; the shell flashed the app's button ${flashes.length} time(s)`);
        return flashes.length;
      };
      try {
        await sleep(2000);
        t.check("the taskbar witness is listening", taskbar.ready(), taskbar.log);
        hwnd = showWindow(t.pid, 6).hwnd;
        const appMin = await probe("minimized: the app's own askForAttention", APP_ASK);
        const infoMin = await probe("minimized: requestUserAttention Informational", RAW("Informational"));
        const critMin = await probe("minimized: requestUserAttention Critical", RAW("Critical"));
        showWindow(t.pid, 4, hwnd);
        const appBehind = await probe("shown but not in front: the app's own askForAttention", APP_ASK);
        const infoBehind = await probe("shown but not in front: requestUserAttention Informational", RAW("Informational"));
        writeFileSync(path.join(t.dir, "probe.json"), JSON.stringify(results, null, 1));
        t.check("minimized, the app's own request for attention flashes its taskbar button", appMin > 0, JSON.stringify(results[0]));
        t.check("shown but not in front, the app's own request for attention flashes its taskbar button", results[3]?.focused === true || appBehind > 0, JSON.stringify(results[3]));
        t.note(`the window API alone: Informational minimized ${infoMin}, Critical minimized ${critMin}, Informational behind ${infoBehind}`);
      } finally {
        if (hwnd) showWindow(t.pid, 4, hwnd);
        await t.d.eval(`window.__TAURI_INTERNALS__.invoke('plugin:window|request_user_attention', { label: ${label}, value: null }).then(() => 'stopped', (e) => String(e))`).catch(() => {});
        taskbar.stop();
      }
    },
  },
  {
    // J2: a disk that takes nothing for over three minutes, then takes again: the question goes by itself, the file completes.
    name: "ask-moves-again",
    group: "ask",
    named: true,
    needsMcp: true,
    async run(t) {
      if (!shimmed()) return t.notRun(SHIM_NEEDED);
      slowPc(t, "open");
      shimPinned(false);
      await onTheProcessor(t);
      const seconds = 30;
      const started = await startExport(t, "moves again", busyClip(FIXTURES, { seconds, width: 1080, height: 1920 }));
      const mcp = await mcpClient();
      const looks = [];
      const w = looker(t, started, looks, mcp);
      try {
        const at30 = await w.until((l) => (percentOf(l.status) ?? 0) >= HANG_AT || ended(l), { every: 250, ms: 1_200_000 });
        if (!at30 || ended(at30)) throw new Error(`the export never reached ${HANG_AT} % (${at30?.status ?? "timed out after 20 min"})`);
        slowPc(t, "blocked", at30.at);
        const q = await w.until((l) => asked(l) || ended(l), { every: 2000, mcpEvery: 3, ms: 420_000 });
        if (!q || !asked(q)) {
          t.check("the app asked when the disk took nothing for three minutes", false, q ? `it ended: ${q.status}` : "no question");
          return;
        }
        t.time("ask.blocked.stood-still-to-question", (q.at - at30.at) * 1000, { rule: `${RULE_S} s` });
        t.check("the question came no earlier than three minutes after the file stopped taking bytes, and within a minute more (175 to 240 s)", q.at - at30.at >= 175 && q.at - at30.at <= 240, `${round1(q.at - at30.at)} s`);
        t.note(`it asked: card "${q.cardStall}", dialog "${q.dialogStall}"`);
        await w.until(() => false, { every: 2000, mcpEvery: 3, ms: 20_000 });
        const reports = await watchReports(t.d);
        slowPc(t, "open", (performance.now() - started.savedAt) / 1000);
        const resumedAt = round1((performance.now() - started.savedAt) / 1000);
        const gone = await w.until((l) => (!asked(l) && l.asking === false) || ended(l), { every: 250, ms: 120_000 });
        if (gone) t.time("ask.moves-again.disk-back-to-question-gone", (gone.at - resumedAt) * 1000);
        t.check("the question went by itself once the file took bytes again (within 10 s: the activity is read every 5 s)", !!gone && !ended(gone) && gone.at - resumedAt <= 10, gone ? `${round1(gone.at - resumedAt)} s; ${gone.status}` : "still up after 2 min");
        const end = await w.until((l) => ended(l), { every: 1000, mcpEvery: 5, ms: 900_000 });
        t.check("the export finished", end?.status === "Done", end?.status ?? "did not end");
        const afterGone = looks.filter((l) => gone && l.at > gone.at);
        t.check("the question never came back once it moved", !afterGone.some(asked), afterGone.filter(asked).slice(0, 2).map((l) => `${l.at} s`).join(", "));
        const rows = afterGone.map((l) => l.row).filter((r) => r && r.state === "running");
        t.check("once it moved, the assistant's row no longer said it waits for an answer", !rows.some((r) => /^Waiting for your answer/.test(r.note ?? "")), "");
        await sleep(2000);
        await reports.stop();
        const events = traceOf(reports);
        t.note(`the report's trace: ${showTrace(events)}`);
        t.check("the report tells the question shown and gone by itself (dialog_shown frozen, dialog_choice dismiss by the app)", events.some((e) => e.e === "dialog_shown" && e.v === "frozen") && events.some((e) => e.e === "dialog_choice" && e.v === "dismiss" && e.m === 4), showTrace(events));
        t.check("and an export that was done", events.some((e) => e.e === "outcome" && e.v === "done"), showTrace(events));
        if (end?.status === "Done") fileChecks(t, started.out, seconds, 1080, 1920);
      } finally {
        slowPc(t, "open");
        shimPinned(true);
        await cancelLeftovers(t);
        writeFileSync(path.join(t.dir, "looks.json"), JSON.stringify(looks, null, 1));
      }
    },
  },
  {
    // J4b: the person leaves the app minimized while it exports: is the question still asked on time, and does the taskbar flash?
    name: "ask-hung-while-minimized",
    group: "ask",
    named: true,
    needsMcp: true,
    async run(t) {
      if (!shimmed()) return t.notRun(SHIM_NEEDED);
      const taskbar = startTaskbarWatch(t);
      const attention = await watchAttention(t.d);
      let h = null;
      let win = null;
      try {
        h = await hungExport(t, "hung minimized");
        const { started, mcp, w, hungAt } = h;
        win = showWindow(t.pid, 6);
        t.note(`minimized the app's window ${win.hwnd} at ${round1((performance.now() - started.savedAt) / 1000)} s: minimized ${win.minimized} ${win.error}`);
        const q = await w.until((l) => asked(l) || l.asking === true || ended(l), { every: 5000, mcpEvery: 3, ms: 720_000 });
        const vis = [...new Set(h.looks.filter((l) => l.at > hungAt).map((l) => l.visibility))];
        t.note(`the page's visibility while minimized: ${vis.join(", ")}`);
        if (!q || ended(q)) {
          t.check("minimized, the app still asked (within twelve minutes)", false, q ? `it ended: ${q.status}` : "no question in 12 min");
        } else {
          const after = round1(q.at - hungAt);
          t.time("ask.minimized.stood-still-to-question", after * 1000, { rule: `${RULE_S} s` });
          t.check("minimized, the question still came no earlier than three minutes after the export stopped moving, and within a minute more (175 to 240 s)", after >= 175 && after <= 240, `${after} s (looks every 5 s)`);
          await taskbarAt(t, taskbar, attention, q.wall, "the question while minimized");
        }
      } finally {
        if (win?.hwnd) {
          const back = showWindow(t.pid, 4, win.hwnd);
          t.note(`shown again without the focus: minimized ${back.minimized}`);
        }
        await sleep(1500);
        if (h) {
          const reports = await watchReports(t.d);
          const s0 = performance.now();
          if (asked(await h.w.look(false))) {
            await answer(t, "card", STALL_Q, "Stop");
            await stoppedChecks(t, h.started, h.mcp, reports, "person_card", s0);
          } else {
            await reports.stop();
            if ((await dialogState(t.d)).open) {
              await pressInDialog(t.d, "Hide");
              await sleep(700);
            }
            await t.d.click(`button[aria-label="cancel ${h.started.name}"]`).catch((e) => t.note(`cancel on the card: ${e.message}`));
            await encoderGone(30_000);
          }
          writeFileSync(path.join(t.dir, "looks.json"), JSON.stringify(h.looks, null, 1));
        }
        slowPc(t, "open");
        writeFileSync(path.join(t.dir, "attention.json"), JSON.stringify(attention.seen, null, 1));
        await attention.stop();
        taskbar.stop();
      }
    },
  },
  ...["stall_stop", "idle_rule"].map((flag) => ({
    // J6: with a switch off there is no question and no stop: the stall is only logged.
    name: `ask-switch-${flag.replace("_", "-")}-off`,
    group: "ask-switch",
    named: true,
    needsMcp: true,
    async run(t) {
      if (!shimmed()) return t.notRun(SHIM_NEEDED);
      let h = null;
      try {
        const flags = await storedSwitches(t, { [flag]: false });
        t.note(`switches after the reload: ${JSON.stringify(flags)}`);
        t.check(`the stored answer turned ${flag} off, and the question with it`, flags?.[flag] === false && flags?.asks === false, JSON.stringify(flags));
        h = await hungExport(t, `${flag} off`);
        const { started, mcp, looks, w, hungAt } = h;
        await w.until((l) => ended(l) || l.at - hungAt >= 360, { every: 2000, mcpEvery: 3, ms: 480_000 });
        const held = looks.filter((l) => l.at > hungAt);
        const last = held.at(-1);
        t.time("ask.switch-off.watched", (last.at - hungAt) * 1000);
        t.check("six minutes after it stood still, it was neither asked about nor stopped", last.at - hungAt >= 360 && !held.some((l) => asked(l) || l.asking === true || ended(l)), `${round1(last.at - hungAt)} s; ${last.status}`);
        t.check("it still runs (Rendering), its encoder alive", /Rendering/.test(last.status ?? "") && exportProcesses().length >= 1, last.status);
        t.note(`the card, by stage: ${JSON.stringify(stages(held, "card"))}`);
        // With idle_rule off the app reads no activity, so the line says "No new picture" (it cannot tell), with it on "No progress".
        t.check('the card says "No progress for N min" or "No new picture for N min" in its status line (logged, not asked)', held.some((l) => /No (progress|new picture) for \d+ min/.test(l.card ?? "")), stages(held, "card").join(" | "));
        t.check("and never that ArtDaddy will ask", !held.some((l) => /ArtDaddy will ask you/.test(l.cardText ?? "")), "");
        const rows = held.map((l) => l.row).filter((r) => r && r.state === "running" && r.note);
        t.note(`a row: ${JSON.stringify(rows.at(-1) ?? null)}`);
        t.check("the assistant's row says it is stuck and leaves it to the person, without saying the app will ask", rows.length > 0 && rows.every((r) => /only the person decides to stop it\.$/.test(r.note) && !ASKS_LATER.test(r.note) && !/^Waiting for your answer/.test(r.note)), rows.map((r) => r.note).find((n) => ASKS_LATER.test(n) || /^Waiting/.test(n)) ?? "");
        const reports = await watchReports(t.d);
        await pressInDialog(t.d, "Hide");
        await sleep(700);
        await t.d.click(`button[aria-label="cancel ${started.name}"]`);
        const gone = await encoderGone(30_000);
        t.check("the card's Cancel ended it", gone !== null, gone === null ? "encoder still running" : `${Math.round(gone)} ms`);
        await sleep(3000);
        await reports.stop();
        const events = traceOf(reports);
        t.note(`the report's trace: ${showTrace(events)}`);
        t.check("the report logs the stall and shows no question", events.some((e) => e.e === "stall_detected") && !events.some((e) => e.e === "dialog_shown"), showTrace(events));
        t.check("and the cancel is the person's", events.some((e) => e.e === "cancelled" && e.v === "person_card"), showTrace(events));
      } finally {
        slowPc(t, "open");
        if (h) writeFileSync(path.join(t.dir, "looks.json"), JSON.stringify(h.looks, null, 1));
        const back = await storedSwitches(t, null).catch((e) => ({ error: e.message }));
        t.note(`switches put back: ${JSON.stringify(back)}`);
        t.check("the switches are back on after the scenario", back?.asks === true, JSON.stringify(back));
      }
    },
  })),
  {
    // J8: a hung export on the graphics chip. Before #98 the app stopped it at 3 min and started it again on the processor
    // by itself, the chip set aside for a day. What happens now, and what does the person see? A finding for the owner.
    name: "ask-hung-on-chip",
    group: "ask-chip",
    named: true,
    needsMcp: true,
    async run(t) {
      if (!shimmed()) return t.notRun(SHIM_NEEDED);
      const chipKeys = () => t.d.eval(`Object.keys(localStorage).filter((k) => /chip/i.test(k)).map((k) => k + '=' + String(localStorage.getItem(k)).slice(0, 160))`);
      await t.d.eval("localStorage.removeItem('artdaddy.chipPref.v1'), 'auto'");
      t.note(`chip storage at the start: ${JSON.stringify(await chipKeys())}`);
      slowPc(t, "open");
      // Left at Auto, the chip is tested while the Export dialog is open ("Checking this PC's graphics chip…", in the seconds a
      // person spends choosing): the warm-up waits in the dialog for the chip row's verdict before Export, so the exports after
      // it can go to the chip.
      await projectWith(t, "chip warm up", [{ file: t.fixtures.red(), at: 0 }]);
      await openExportDialog(t.d);
      const chipRow = await t.d
        .waitFor(`(() => { const s = document.querySelector('${DIALOG} [data-testid=chip-row]')?.innerText ?? ''; return /Auto: used|Auto: not used|set aside|Off:/.test(s) ? s.replace(/\\s+/g, ' ') : null; })()`, 120_000, 500)
        .catch(() => null);
      t.note(`the dialog's chip row before the warm-up: ${chipRow ?? "no verdict in 2 min"}`);
      await pressInDialog(t.d, "Export");
      const warmOut = path.join(outDir(t), "chip-warm-up.mp4");
      const warmSave = saveAs(t.pid, warmOut, { timeoutMs: 120_000 });
      if (!warmSave.ok) throw new Error(`Save As: ${warmSave.reason ?? JSON.stringify(warmSave)}`);
      const e0 = await waitForEnd(t.d, { ms: 300_000, every: 500 });
      t.note(`warm-up: ${e0.status}; encoder ${await t.d.eval(`(() => { try { const all = JSON.parse(localStorage.getItem('artdaddy-export-calibration-v4') ?? '[]'); return String(all.at(-1)?.encoder ?? 'none'); } catch (e) { return String(e); } })()`)}`);
      await t.d.key("Escape");
      let h = null;
      try {
        h = await hungExport(t, "hung on chip", { chip: true, seconds: 120 });
        const { started, mcp, looks, w, hungAt } = h;
        const encoder = /-c:v\s+(\S+)/.exec(h.encoders[0]?.cmd ?? "")?.[1] ?? "unknown";
        t.note(`the hung export's encoder: ${encoder}`);
        if (!/amf|nvenc|qsv|mf$/.test(encoder)) t.note("the export did not go to the graphics chip on this run: what follows is the processor's");
        const q = await w.until((l) => asked(l) || ended(l), { every: 2000, mcpEvery: 3, ms: 420_000 });
        await t.shot("chip-hung-question");
        t.note(`at ${q ? round1(q.at - hungAt) : "-"} s after it stood still: card "${q?.cardStall ?? q?.card ?? ""}", dialog "${q?.status} | ${q?.dialogStall ?? ""}", row ${JSON.stringify(q?.row ?? null)}`);
        t.check("the person is asked (No progress … Keep waiting / Stop)", !!q && asked(q), q?.status ?? "no question");
        await w.until(() => false, { every: 2000, mcpEvery: 5, ms: 120_000 });
        const recs = await t.d.eval(recordsOf(started.name));
        const decisions = await t.d.eval(`import('/src/timeline/exportQueue.ts').then((m) => m.restartDecisions().map((d) => d.record ?? d), (e) => String(e))`);
        t.note(`two minutes later: records ${JSON.stringify(recs)}; restart decisions ${JSON.stringify(decisions)}; encoders ${exportProcesses().length}; chip storage ${JSON.stringify(await chipKeys())}`);
        t.check("nothing started it again by itself (one attempt, no restart decided)", Array.isArray(recs) && recs.length === 1 && recs[0].attempt === 1 && Array.isArray(decisions) && decisions.length === 0, JSON.stringify({ recs, decisions }));
        const reports = await watchReports(t.d);
        const s0 = performance.now();
        await answer(t, "card", STALL_Q, "Stop");
        await stoppedChecks(t, started, mcp, reports, "person_card", s0);
        await sleep(10_000);
        const after = await t.d.eval(recordsOf(started.name));
        t.check("after Stop, nothing starts it again", exportProcesses().length === 0 && Array.isArray(after) && after.every((r) => r.state === "cancelled"), JSON.stringify(after));
        t.note(`chip storage after Stop: ${JSON.stringify(await chipKeys())}`);
        const card = await cardState(t.d);
        t.note(`the card after Stop: ${card?.text ?? "no card"}; buttons: try again ${JSON.stringify(card?.tryAgain ?? [])}`);
        // What the person's next try does: export the same project again (the encoder no longer held).
        slowPc(t, "open");
        const again = await exportAgain(t, "chip-next-try.mp4");
        await waitForPercent(t.d, 3, 180_000).catch(() => {});
        const next = /-c:v\s+(\S+)/.exec(exportProcesses()[0]?.cmd ?? "")?.[1] ?? "unknown";
        const e2 = await waitForEnd(t.d, { ms: 900_000, every: 500 });
        t.note(`the next try ran on ${next} and ended ${e2.status} in ${round1((performance.now() - again.savedAt) / 1000)} s`);
      } finally {
        slowPc(t, "open");
        shimPinned(true);
        await cancelLeftovers(t);
        if (h) writeFileSync(path.join(t.dir, "looks.json"), JSON.stringify(h.looks, null, 1));
        await onTheProcessor(t);
      }
    },
  },
  {
    // J3a-c: four hours of running on the watch's clock: asked once, the export keeps going, one question at a time, Keep going
    // removes it for good.
    name: "ask-four-hours-keep-going",
    group: "ask-clock",
    named: true,
    async run(t) {
      if (!shimmed()) return t.notRun(SHIM_NEEDED);
      const taskbar = startTaskbarWatch(t);
      const attention = await watchAttention(t.d);
      const looks = [];
      try {
        slowPc(t, "open");
        shimPinned(true);
        await onTheProcessor(t);
        const file = busyClip(FIXTURES, { seconds: LONG_CLIP_S, width: 1080, height: 1920 });
        const started = await beginExport(t, "four hours", [{ file, at: 0 }], { beforeExport: async () => t.note(`fake clock: ${await t.d.eval(FOUR_HOUR_CLOCK)}`) });
        const mcp = await ourMcp(t);
        const w = looker(t, started, looks, mcp, { records: true });
        const q = await w.until((l) => askedLong(l) || asked(l) || ended(l), { every: 1000, mcpEvery: 5, ms: 600_000 });
        t.note(`fake clock: ${JSON.stringify(await t.d.eval("({ fastTicks: window.__qaClock?.fastTicks, rate: window.__qaClock?.rate })"))}`);
        if (!q || !askedLong(q)) {
          t.check("the four-hour question came", false, q ? `${q.status} | stall ${q.cardStall ?? q.dialogStall ?? "-"}` : "no question in 10 min");
          return;
        }
        const ran = q.rec?.[0]?.ranForS ?? null;
        t.time("ask.four-hours.real-wait-for-question", q.at * 1000, { pageClockSeconds: ran });
        t.check("not asked before four hours of running on the page's clock (14,400 s)", ran !== null && ran >= FOUR_HOURS_S, `asked at ${ran} s of the page clock (${q.at} s real)`);
        const earlier = looks.filter((l) => l !== q && l.at < q.at);
        t.check("nothing was asked before", !earlier.some((l) => asked(l) || askedLong(l) || l.askingLong === true), `${earlier.length} looks`);
        t.check('the card asks "Still exporting after 4 hours" with Keep going and Stop', LONG_TEXT.test(q.cardLong ?? ""), q.cardLong);
        t.check("the Export dialog asks the same", LONG_TEXT.test(q.dialogLong ?? ""), q.dialogLong);
        await t.shot("four-hours-question");
        await taskbarAt(t, taskbar, attention, q.wall, "the four-hour question");
        // It keeps going while the question is up.
        await w.until(() => false, { every: 1000, mcpEvery: 5, ms: 20_000 });
        const up = looks.filter((l) => l.at >= q.at);
        const p0 = percentOf(up[0].status) ?? -1;
        const p1 = percentOf(up.at(-1).status) ?? -1;
        t.check("while it asked, the export kept going (new pictures were made, nothing ended)", (up.at(-1).frame ?? -1) > (up[0].frame ?? -1) && !up.some(ended) && up.every(askedLong), `frame ${up[0].frame} -> ${up.at(-1).frame} (${p0} % -> ${p1} %)`);
        const rows = up.map((l) => l.row).filter(Boolean);
        t.note(`a row while it asked: ${JSON.stringify(rows.at(-1) ?? null)}`);
        if (mcp) t.check('the assistant\'s row says "Waiting for your answer: still exporting after 4 hours." and runs on', rows.length > 0 && rows.every((r) => r.state === "running" && LONG_NOTE.test(r.note ?? "")), rows.map((r) => r.note).find((n) => !LONG_NOTE.test(n ?? "")) ?? "");
        else t.note("the assistant's row while it asked: not judged (another program holds the MCP port)");
        // One question at a time: the encoder stands still while the four-hour question is up.
        slowPc(t, "suspend", (performance.now() - started.savedAt) / 1000);
        const stall = await w.until((l) => asked(l) || ended(l), { every: 500, ms: 90_000 });
        t.note(`with the encoder standing still: ${stall ? `${stall.status} | card "${stall.cardStall ?? stall.cardLong ?? ""}"` : "nothing in 90 s"}`);
        t.check("the no-progress question took the four-hour one's place (never both)", !!stall && asked(stall) && !askedLong(stall), stall ? `stall "${stall.cardStall}" long "${stall.cardLong}"` : "no stall question");
        slowPc(t, "open", (performance.now() - started.savedAt) / 1000);
        const back = await w.until((l) => (!asked(l) && askedLong(l)) || ended(l), { every: 500, ms: 90_000 });
        t.check("once it moved again, the four-hour question came back", !!back && askedLong(back) && !asked(back), back ? `${back.cardLong} | ${back.cardStall}` : "not back in 90 s");
        t.check("no look showed the two questions at once", !looks.some((l) => (l.cardStall && l.cardLong) || (l.dialogStall && l.dialogLong) || (l.asking && l.askingLong)), "");
        // Keep going, in the dialog: gone for good.
        const reports = await watchReports(t.d);
        await answer(t, "dialog", LONG_Q, "Keep going");
        const keptAt = round1((performance.now() - started.savedAt) / 1000);
        const gone = await w.until((l) => (!askedLong(l) && l.askingLong === false) || ended(l), { every: 100, ms: 10_000 });
        t.check("Keep going took the question away at once", !!gone && !ended(gone) && gone.at - keptAt < 2, gone ? `${round1(gone.at - keptAt)} s` : "still up");
        const endMin = Number(process.env.ARTDADDY_QA_ASK_LONG_END_MIN ?? 20);
        const end = await w.until((l) => ended(l), { every: 1000, mcpEvery: 10, ms: endMin * 60_000 });
        const rest = looks.filter((l) => gone && l.at > gone.at);
        const ranEnd = end?.rec?.[0]?.ranForS ?? rest.at(-1)?.rec?.[0]?.ranForS ?? null;
        t.check("after Keep going it never asked again, to the end of the watch", rest.length > 0 && !rest.some((l) => askedLong(l) || asked(l)), `${rest.length} looks, to ${ranEnd} s of the page clock`);
        if (end) {
          t.check("the export kept going to a finished file", end.status === "Done", end.status);
          t.note(`it ended at ${round1(end.at)} s real, about ${ranEnd !== null ? round1(ranEnd / 3600) : "?"} hours on the page clock`);
        } else {
          // A busy lab PC can make the rest of the export take longer than the watch: then it must at least still be moving,
          // and the person's own Cancel ends it (the report then still tells the questions).
          const p0 = percentOf(rest[0]?.status) ?? -1;
          const p1 = percentOf(rest.at(-1)?.status) ?? -1;
          t.note(`not finished ${endMin} min after Keep going (about ${ranEnd !== null ? round1(ranEnd / 3600) : "?"} hours on the page clock): ${rest.at(-1)?.status}`);
          t.check("after Keep going the export kept going (new pictures were made, nothing stopped it)", (rest.at(-1)?.frame ?? -1) > (rest[0]?.frame ?? -1) && !rest.some(ended), `frame ${rest[0]?.frame} -> ${rest.at(-1)?.frame} (${p0} % -> ${p1} %)`);
          if ((await dialogState(t.d)).open) {
            await pressInDialog(t.d, "Hide");
            await sleep(700);
          }
          await t.d.click(`button[aria-label="cancel ${started.name}"]`);
          await encoderGone(30_000);
        }
        await sleep(2000);
        await reports.stop();
        const events = traceOf(reports);
        t.note(`the report's trace: ${showTrace(events)}`);
        const clockAsks = events.filter((e) => e.e === "dialog_shown" && e.v === "clock");
        // The watch's own count of the running at the question (seconds, the PC asleep left out): four hours, within one tick.
        t.check("the watch asked at four hours of running by its own count (14,400 to 14,430 s)", clockAsks.length > 0 && clockAsks[0].n >= FOUR_HOURS_S && clockAsks[0].n <= FOUR_HOURS_S + 30, clockAsks.map((e) => e.n).join(", ") || "no dialog_shown clock");
        t.check("the report tells the four-hour question twice (shown, made way, shown again) and Keep going from the dialog", clockAsks.length === 2 && events.some((e) => e.e === "dialog_choice" && e.v === "continue" && e.m === 1), showTrace(events));
        if (end?.status === "Done") fileChecks(t, started.out, LONG_CLIP_S, 1080, 1920);
      } finally {
        slowPc(t, "open");
        writeFileSync(path.join(t.dir, "looks.json"), JSON.stringify(looks, null, 1));
        writeFileSync(path.join(t.dir, "attention.json"), JSON.stringify(attention.seen, null, 1));
        await attention.stop();
        taskbar.stop();
        await reloadPage(t).catch((e) => t.note(`reload after the fake clock: ${e.message}`));
        t.note(`after the reload the page clock is real again: ${await t.d.eval("!window.__qaClock && Math.abs(Date.now() - " + Date.now() + ") < 60000").catch((e) => String(e))}`);
      }
    },
  },
  {
    // J3d: Stop at the four-hour question is the person's cancel. A 10-minute timeline (the clip twice), so the export would run
    // for longer than the four hours on any clock; with the four-hour run's history on this PC, a notice may be asked first.
    name: "ask-four-hours-stop",
    group: "ask-clock",
    named: true,
    async run(t) {
      if (!shimmed()) return t.notRun(SHIM_NEEDED);
      const looks = [];
      try {
        slowPc(t, "open");
        shimPinned(true);
        await onTheProcessor(t);
        const file = busyClip(FIXTURES, { seconds: LONG_CLIP_S, width: 1080, height: 1920 });
        const started = await beginExport(t, "four hours stop", [{ file, at: 0 }, { file, at: LONG_CLIP_S * 30 }], { beforeExport: async () => t.note(`fake clock: ${await t.d.eval(FOUR_HOUR_CLOCK)}`) });
        if (started.notice) t.note(`the notice before the export: ${started.notice}`);
        const mcp = await ourMcp(t);
        const w = looker(t, started, looks, mcp, { records: true });
        const q = await w.until((l) => askedLong(l) || asked(l) || ended(l), { every: 1000, mcpEvery: 5, ms: 600_000 });
        if (!q || !askedLong(q)) {
          t.check("the four-hour question came", false, q ? `${q.status}` : "no question in 10 min");
          return;
        }
        t.note(`asked at ${q.rec?.[0]?.ranForS} s on the page clock (${q.at} s real)`);
        const reports = await watchReports(t.d);
        const s0 = performance.now();
        await answer(t, "card", LONG_Q, "Stop");
        await stoppedChecks(t, started, mcp, reports, "person_card", s0);
      } finally {
        slowPc(t, "open");
        writeFileSync(path.join(t.dir, "looks.json"), JSON.stringify(looks, null, 1));
        await reloadPage(t).catch((e) => t.note(`reload after the fake clock: ${e.message}`));
      }
    },
  },
  {
    // J5b: an outside assistant looks at an export the app is asking about. The scenario holds the question up and waits for
    // <scenario folder>\assistant-done.txt (written once the assistant, a Copilot chat over MCP, has answered), then checks
    // that nothing cancelled the export meanwhile, and stops it on the card: the report must name only the person's cancel.
    name: "ask-assistant-leaves-it",
    group: "ask-assistant",
    named: true,
    needsMcp: true,
    async run(t) {
      if (!shimmed()) return t.notRun(SHIM_NEEDED);
      let h = null;
      try {
        h = await hungExport(t, "assistant looks");
        const { started, mcp, looks, w } = h;
        const q = await w.until((l) => asked(l) || ended(l), { every: 2000, mcpEvery: 3, ms: 420_000 });
        if (!q || !asked(q)) {
          t.check("the app asked", false, q?.status ?? "no question");
          return;
        }
        const signal = path.join(t.dir, "assistant-done.txt");
        writeFileSync(path.join(t.dir, "asking.json"), JSON.stringify({ name: started.name, askedAt: new Date().toISOString(), signal }, null, 1));
        console.log(`  ASKING ${started.name}; the assistant may look now; waiting for ${signal}`);
        const giveUp = Date.now() + Number(process.env.ARTDADDY_QA_ASSISTANT_WAIT_MIN ?? 25) * 60_000;
        let i = 0;
        while (!existsSync(signal) && Date.now() < giveUp) {
          const l = await w.look(++i % 6 === 0);
          if (ended(l)) break;
          await sleep(5000);
        }
        t.note(existsSync(signal) ? `the assistant was done: ${readFileSync(signal, "utf8").trim().slice(0, 300)}` : "no word from the assistant: gave up waiting");
        const last = await w.look(true);
        t.check("while the assistant looked, the export was not cancelled and still asks", !looks.some(ended) && asked(last) && last.row?.state === "running", `${last.status}; ${JSON.stringify(last.row)}`);
        const reports = await watchReports(t.d);
        const s0 = performance.now();
        await answer(t, "card", STALL_Q, "Stop");
        await stoppedChecks(t, started, mcp, reports, "person_card", s0);
      } finally {
        slowPc(t, "open");
        shimPinned(true);
        await cancelLeftovers(t);
        if (h) writeFileSync(path.join(t.dir, "looks.json"), JSON.stringify(h.looks, null, 1));
      }
    },
  },
  {
    // J7 (part): the native runner gives an export no execution deadline (#98's 9eb51723); before it, every export carried one
    // of eight hours. Read from the runner's own job list while a normal export renders.
    name: "ask-native-deadline",
    group: "ask-native",
    named: true,
    async run(t) {
      await onTheProcessor(t);
      if (shimmed()) slowPc(t, "open");
      const started = await startExport(t, "native deadline", t.fixtures.busy(20));
      await waitForPercent(t.d, 5, 300_000);
      const jobs = await t.d.eval(NATIVE_JOBS);
      const sawAt = Date.now();
      const end = await waitForEnd(t.d, { ms: 600_000, every: 500 });
      t.note(`the runner's jobs while it rendered: ${JSON.stringify(jobs)}`);
      t.check("the export finished", end.status === "Done", end.status);
      const exports = Array.isArray(jobs) ? jobs.filter((j) => j.lane === "export" || j.kind === "export") : [];
      t.check("the runner listed the export", exports.length >= 1, typeof jobs === "string" ? jobs : `${exports.length} export job(s)`);
      if (pageHas(NO_DEADLINE)) {
        t.check("the export carries no execution deadline (nothing ends it for the time it runs)", exports.length >= 1 && exports.every((j) => j.deadline === null), JSON.stringify(exports));
      } else {
        const hours = exports.map((j) => (j.deadline - sawAt) / 3_600_000);
        t.note(`a build without ${NO_DEADLINE}: the export's deadline is ${hours.map((x) => x.toFixed(2)).join(", ")} h away`);
        t.check("(a build before #98) the export carries an eight-hour deadline", exports.length >= 1 && hours.every((x) => x > 7.9 && x <= 8.01), JSON.stringify(exports));
      }
      void started;
    },
  },
  ...[
    { name: "ask-crash-recovery-keeps-saved-file", way: "crash", admitted: "empty", then: "saved" },
    { name: "ask-crash-recovery-untouched-destination", way: "crash", admitted: "empty", then: "untouched" },
    { name: "ask-crash-recovery-keeps-same-size-and-times", way: "crash", admitted: "file", then: "same-size-and-times" },
    { name: "ask-crash-recovery-admitted-file-untouched", way: "crash", admitted: "file", then: "untouched" },
    { name: "ask-quit-recovery-keeps-saved-file", way: "quit", admitted: "empty", then: "saved" },
  ].map(({ name, way, admitted, then }) => ({
    // J9, the restart journey (the review of #98: a recovered export overwrote work saved at its destination). The rule of #98's
    // final round: on a later launch a recovered export never replaces a file at its destination; it is saved beside it
    // ("<name> 2.mp4") and the card and the assistant's row say so; with nothing there it is published at its destination.
    // `admitted`: what the destination held when the export was admitted (nothing, or a file the person chose to replace in
    // Save As). `then`, between the app's end and its next start: another file saved there; a DIFFERENT file with the very
    // size and times of the admitted one (what the review's last case read as "unchanged"); or nothing. The export's journal
    // entry can be made ARTDADDY_QA_RECOVERY_AGE_H hours old first (default 0). `way`: the app dies (crash) or is quit.
    name,
    group: "ask-recovery",
    named: true,
    async run(t) {
      const ageH = Number(process.env.ARTDADDY_QA_RECOVERY_AGE_H ?? 0);
      await onTheProcessor(t);
      if (shimmed()) {
        slowPc(t, "open");
        shimPinned(false);
      }
      const seconds = 60;
      const label = name.replace(/^ask-/, "").replaceAll("-", " ");
      const { p: project } = await projectWith(t, label, [{ file: t.fixtures.busy(seconds), at: 0 }]);
      const fileName = `${label.replaceAll(" ", "-")}.mp4`;
      const dir = outDir(t);
      const dest = path.join(dir, fileName);
      const stem = fileName.replace(/\.mp4$/, "");
      let admittedHash = null;
      if (admitted === "file") {
        // What the person had at the destination and chose to replace in Save As.
        copyFileSync(t.fixtures.red(), dest);
        admittedHash = await sha256(dest);
      }
      const admittedTimes = admitted === "file" ? fileTimes(dest) : null;
      await openExportDialog(t.d);
      await pressInDialog(t.d, "Export");
      const answered = saveAs(t.pid, dest, { timeoutMs: 120_000, overwrite: admitted === "file" });
      if (!answered.ok) throw new Error(`Save As: ${answered.reason ?? JSON.stringify(answered)}`);
      const notice = await waitNotice(t.d, 6000);
      if (notice) {
        t.note(`the app asked first: ${notice}`);
        await t.d.clickText("Continue", { sel: "button" });
      }
      await waitForPercent(t.d, 10, 600_000);
      const entryBefore = journalEntryFor(dest);
      const jobId = entryBefore?.entry.id ?? null;
      t.note(`the journal entry while it renders: ${entryBefore ? `${path.basename(entryBefore.file)} state ${entryBefore.entry.state}` : "none found"}${admitted === "file" ? `; the admitted file is still at the destination: ${(await sha256(dest)) === admittedHash}` : ""}`);
      if (way === "crash") {
        t.app.crash();
        await t.app.waitExit(15_000);
      } else {
        await t.d.key("Escape");
        await openMenu(t.d, "File", "Exit");
        const ok = nativeDialog(t.pid, ["-Kind", "message", "-Title", "ArtDaddy", "-Button", "OK", "-TimeoutMs", "60000"]);
        t.note(`quit: ${JSON.stringify(ok)}`);
        await t.app.waitExit(30_000);
      }
      t.check(`after the ${way} the app is gone, and its encoder with it`, !t.app.running() && (await encoderGone(15_000)) !== null, "");
      t.check("the interrupted export delivered nothing: the destination holds what it held before", admitted === "file" ? (await sha256(dest)) === admittedHash : !existsSync(dest), dest);
      let keep = null;
      if (then === "saved") {
        copyFileSync(t.fixtures.green(), dest);
        keep = await sha256(dest);
        t.note(`saved another file at the destination: ${fileName}, sha256 ${keep.slice(0, 16)}`);
      } else if (then === "same-size-and-times") {
        const swapped = swapForLookAlike(dest, admittedTimes);
        keep = swapped.sha256;
        const now = fileTimes(dest);
        t.note(`put a different file at the destination: ${JSON.stringify(swapped)}; sha256 ${keep.slice(0, 16)} (the admitted one: ${admittedHash.slice(0, 16)}); times now ${JSON.stringify(now)}, at admission ${JSON.stringify(admittedTimes)}; last access ${now.accessed === admittedTimes.accessed ? "the same too" : "differs (any read moves it, so no check can use it)"}`);
        // Size, created and written: what a size-and-times check reads (the brief's row sets these two times).
        t.check("the file now at the destination differs from the admitted one in content (and is a new file), with the same size, creation and write times", keep !== admittedHash && swapped.newFile && now.size === admittedTimes.size && now.created === admittedTimes.created && now.written === admittedTimes.written, JSON.stringify({ now, admittedTimes, swapped }));
      } else if (admitted === "file") keep = admittedHash;
      const entry = journalEntryFor(dest, jobId);
      t.note(`the journal entry after the ${way}: ${entry ? `state ${entry.entry.state}, created ${new Date(entry.entry.created_at).toISOString()}, recovery attempts ${entry.entry.recovery_attempts}` : "none"}`);
      if (entry && ageH > 0) {
        const aged = { ...entry.entry, created_at: entry.entry.created_at - ageH * 3_600_000 };
        writeFileSync(entry.file, JSON.stringify(aged));
        t.note(`aged the journal entry by ${ageH} h (created_at ${new Date(aged.created_at).toISOString()}), as if the PC had been off since`);
      }
      const start = await t.app.launch(`after ${way}`);
      t.time(`app.relaunch-after-${way}.to-menu`, start.ms);
      // The next start takes the export over (it renders again and is saved) or refuses it: wait until nothing runs and the
      // journal entry has settled for 30 s, for as long as an export takes.
      const r0 = performance.now();
      let changedAt = null;
      let landedAt = null;
      let quietSince = null;
      const others = () => readdirSync(dir).filter((n) => /\.mp4$/i.test(n) && n !== fileName && !/\.partial$/i.test(n));
      while (performance.now() - r0 < 900_000) {
        if (keep !== null && changedAt === null && (!fileState(dest) || (await sha256(dest)) !== keep)) changedAt = round1((performance.now() - r0) / 1000);
        if (landedAt === null && (others().length || (keep === null && fileState(dest)))) landedAt = round1((performance.now() - r0) / 1000);
        const e = journalEntryFor(dest, jobId);
        if (exportProcesses().length === 0 && (!e || !["prepared", "verified", "publishing"].includes(e.entry.state))) quietSince ??= performance.now();
        else quietSince = null;
        if (quietSince && performance.now() - quietSince > 30_000) break;
        await sleep(1000);
      }
      if (landedAt !== null) t.time(`export.recovered-after-${way}.launch-to-file`, landedAt * 1000 + start.ms);
      const e2 = journalEntryFor(dest, jobId);
      const beside = others();
      t.note(`after the start: journal entry ${e2 ? `state ${e2.entry.state}, recovery attempts ${e2.entry.recovery_attempts}` : "gone"}; in the folder: ${readdirSync(dir).join(", ")}`);
      // What the person and the assistant are told: the project opened again (its card), the Export dialog's queue, the row.
      await t.d.clickText(`sweep_qa-export ${label}`, { sel: "button", ms: 30_000 }).catch((e) => t.note(`opening the project again: ${e.message}`));
      await t.d.waitFor("!!document.querySelector('[data-track-id]')", 30_000).catch(() => {});
      await sleep(2500);
      const card = await cardState(t.d).catch(() => null);
      t.note(`the card: ${card?.text ?? "none"}`);
      await t.shot("card-after-restart").catch(() => {});
      await openExportDialog(t.d).catch(() => {});
      const queue = (await dialogState(t.d)).queue ?? [];
      await t.d.key("Escape");
      t.note(`the Export dialog's queue: ${JSON.stringify(queue)}`);
      let rows = [];
      let rowsRead = false;
      const holder = spawnSync("powershell", ["-NoProfile", "-Command", "(Get-NetTCPConnection -LocalPort 19787 -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1).OwningProcess"], { encoding: "utf8" }).stdout.trim();
      if (Number(holder) === t.pid) {
        const mcp = await mcpClient();
        const list = await mcp.call("manage_exports", { action: "list" });
        rows = (list?.exports ?? []).filter((r) => String(r.filename ?? "").startsWith(stem));
        rowsRead = Array.isArray(list?.exports);
        t.note(`the assistant's rows: ${JSON.stringify(rows)}`);
      } else t.note(`the assistant's rows not read: port 19787 is held by ${holder || "nobody"}, not this app (pid ${t.pid})`);
      t.check("no partial is left in the folder", partialsIn(dir).length === 0, partialsIn(dir).join(", "));
      const want = `${stem} 2.mp4`;
      const sentence = `A file was already at “${fileName}” when ArtDaddy reopened, so this export was saved beside it as “${want}”. That file was not touched.`;
      // The library: its entry for the export (internals/library.json) and its tile, hovered with the pointer (the tile's
      // tooltip is its title: the name, then the note).
      const library = (() => {
        try {
          return JSON.parse(readFileSync(path.join(project.dir, "internals", "library.json"), "utf8")).clips ?? [];
        } catch {
          return [];
        }
      })();
      const entries = library.filter((c) => [c.filename, c.path, c.external_path].some((x) => String(x ?? "").replaceAll("\\", "/").endsWith(`/${want}`) || String(x ?? "") === want));
      t.note(`the library's entries for "${want}": ${JSON.stringify(entries.map((c) => ({ id: c.id, filename: c.filename, notes: c.notes ?? null })))}`);
      const tile = await t.d
        .eval(`(() => { const e = [...document.querySelectorAll('[title]')].find((x) => (x.getAttribute('title') ?? '').split('\\n')[0].endsWith(${JSON.stringify(want)}));
          if (!e) return null; e.scrollIntoView({ block: 'center' }); const r = e.getBoundingClientRect();
          return { title: e.getAttribute('title'), x: r.x + r.width / 2, y: r.y + r.height / 2, tag: e.tagName }; })()`)
        .catch(() => null);
      if (tile) {
        await t.d.cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: tile.x, y: tile.y }).catch(() => {});
        await sleep(1500);
        const hovered = await t.d.eval(`(() => { const e = document.elementFromPoint(${tile.x}, ${tile.y}); const h = e?.closest('[title]'); return h ? { title: h.getAttribute('title'), hover: h.matches(':hover') } : null; })()`).catch(() => null);
        t.note(`the library tile under the pointer: ${JSON.stringify(hovered)}`);
        await t.shot("library-tile-hovered").catch(() => {});
        tile.hovered = hovered;
      } else t.note(`no library tile is titled "${want}"`);
      const chat = await t.d.eval(`document.querySelector('[aria-label="chat"], [data-testid="chat"], aside')?.innerText?.replace(/\\s+/g, ' ').slice(0, 1500) ?? null`).catch(() => null);
      if (keep !== null) {
        t.check(`the file at the destination survives the next start, byte for byte (${then === "untouched" ? "the file the person chose to replace, untouched" : then === "saved" ? "a file saved there after the export began" : "a different file with the admitted one's size and times"}; interrupted ${ageH} h before)`, changedAt === null && !!fileState(dest) && (await sha256(dest)) === keep, changedAt !== null ? `replaced or removed ${changedAt} s after the start` : "");
        if (way === "crash") {
          t.check(`the export was saved beside it as "${want}"`, beside.length === 1 && beside[0] === want, beside.join(", ") || "no other file");
          if (beside.includes(want)) fileChecks(t, path.join(dir, want), seconds, 1920, 1080);
          t.check("the card says so, in the app's words", (card?.text ?? "").includes(sentence), card?.text ?? "no card");
          if (rowsRead) t.check("the assistant's row names the file it was saved as and says so", rows.some((r) => r.filename === want && [r.note, ...(r.warnings ?? [])].some((x) => String(x ?? "").includes(sentence))), JSON.stringify(rows));
          else t.note("the assistant's row was not read (another program holds the MCP port): not judged");
          t.check("the library keeps the note with the export's entry", entries.length >= 1 && entries.some((c) => String(c.notes ?? "").includes(sentence)), JSON.stringify(entries));
          t.check("hovering its library tile shows the name and the note", !!tile?.hovered && tile.hovered.title === `${want}\n${sentence}`, JSON.stringify(tile?.hovered ?? tile));
          t.note(`the chat panel ${chat && chat.includes(sentence) ? "says it too" : "does not say it (an export started from the Export dialog wakes no chat)"}`);
        } else t.note(`after a quit: ${beside.length ? `other files: ${beside.join(", ")}` : "no other file (the quit stopped the export)"}`);
      } else {
        t.check("with nothing at the destination, the export was published at its own name", !!fileState(dest) && beside.length === 0, `${fileState(dest) ? "file there" : "no file"}; others: ${beside.join(", ") || "none"}`);
        if (fileState(dest)) fileChecks(t, dest, seconds, 1920, 1080);
        t.check("and nothing says it was saved elsewhere (card, row, library)", !/saved beside it/.test(`${card?.text ?? ""} ${JSON.stringify(rows)} ${JSON.stringify(library)}`), "");
      }
    },
  })),];
