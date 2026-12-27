// The graphics-chip line under the Export dialog's closed "Advanced settings" door (art-daddy/backlog#608), on the real app with the real
// chip: a saved Off is said on the front with one click back to Auto, and "(slower)" sits beside the row's Off choice where Off costs speed.
// What the browser lane (e2e/ui/export/chipNotice.spec.ts, a stand-in PC) cannot see is judged here: the switch kept by the real web view
// across a real restart, the chip's real test after "Turn it back on", which encoder the export's own ffmpeg was started with (read from
// its command line as Windows reports it, never from the app's words), the delivered files, and an export asked for over MCP (an assistant
// in another program, the same export tool the app's chat uses) while Off is saved.
//
// On the lab PC (an AMD Radeon 780M) the chip's encoder is h264_amf and the processor's is libx264. Both wordings of the line can be shown
// here: the plain one while the chip has never been tested, the "take longer" one once it has passed.
//
// Setup, not the journey: the first scenario saves Off the way an earlier session leaves it (the switch's key, before the dialog first
// opens), so the chip has never been tested; every later Off is chosen in the row by a click. The NVIDIA and Intel hints, a failed write
// and the other cases where the line must never show cannot happen on this PC: they are the browser lane's, with stated facts. No chip
// found is the last scenario's, for a PC without one (the QA machine); on a PC with a chip it is not run.
//
//   node --experimental-websocket e2e/desktop/export/run.mjs chipnotice
//   node --experimental-websocket e2e/desktop/export/run.mjs no-chip-found   (a PC with no graphics chip)
import { spawn } from "node:child_process";
import { existsSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";

import { record } from "../../../lib/timing.mjs";
import {
  cardState,
  DIALOG,
  exportProcesses,
  nativeDialog,
  openExportDialog,
  openMenu,
  pressInDialog,
  startExport,
  waitForEnd,
} from "../journey.mjs";
import { mcpClient } from "../mcp.mjs";
import { decodesCleanly, endCardSeconds, probe } from "../media.mjs";
import { near, outDir, projectWith } from "./01-dialog.mjs";

const GROUP = "chipnotice";
const LABEL = "chip";
/** The timeline: one busy 3 s clip on a 1920x1080, 30 fps canvas (the chip's 1080p size class). Long enough for the export's ffmpeg to be
 *  seen running by a watcher looking every 150 ms, even on the chip. */
const SECONDS = 3;
const PREF_ITEM = "artdaddy.chipPref.v1";
const MEMORY_ITEM = "artdaddy.chipTest.v1";

// What a person reads, word for word. The line's words are drafts for the owner's review: a change to them is a change to this file.
const OFF_LINE = "Graphics chip is off, so exports use the processor.";
const OFF_LINE_SLOWER = "Graphics chip is off, so exports use the processor and take longer.";
const TURN_ON = "Turn it back on";
const SLOWER = "(slower)";
const OFF_NOTE = "Off: the graphics chip is not tested, offered or used on this PC. Everything runs on the processor.";
const OFF_COST = "Without the graphics chip, exports are usually slower.";
const AUTO_USED = "Auto: used on this PC. The file is usually larger.";
const OFF_SHOWN = `${OFF_LINE} ${TURN_ON}`;
const OFF_SLOWER_SHOWN = `${OFF_LINE_SLOWER} ${TURN_ON}`;

const DOOR = `${DIALOG} [aria-controls="export-advanced"]`;
const NOTICE = `${DIALOG} [data-testid=chip-notice]`;
const NOTE = `${DIALOG} [data-testid=chip-row-note]`;
/** A graphics chip's encoder on a command line (AMD, NVIDIA, Intel, Media Foundation). */
const CHIP_ENCODER = /\b(h264|hevc|av1)_(amf|nvenc|qsv|mf)\b/;
const q = (s) => JSON.stringify(s);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- what the screen shows -------------------------------------------------------------------------------------------------------

/** The dialog's chip line, the door, the row behind it and where focus is, read from the screen; and the switch's key. */
const LOOK = `(() => {
  const flat = (e) => (e ? e.textContent.replace(/\\s+/g, ' ').trim() : null);
  const noticeAnywhere = [...document.querySelectorAll('[data-testid=chip-notice]')].map(flat);
  const key = localStorage.getItem(${q(PREF_ITEM)});
  const dlg = document.querySelector(${q(DIALOG)});
  if (!dlg) return { open: false, key, noticeAnywhere };
  const shown = (e) => { if (!e) return false; const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
  const door = dlg.querySelector('[aria-controls="export-advanced"]');
  const region = dlg.querySelector('#export-advanced');
  const notice = dlg.querySelector('[data-testid=chip-notice]');
  const auto = dlg.querySelector('input[name=chip-pref][value=auto]');
  const off = dlg.querySelector('input[name=chip-pref][value=off]');
  const slower = dlg.querySelector('[data-testid=chip-row-off-slower]');
  const described = (input) => {
    const ids = (input?.getAttribute('aria-describedby') ?? '').split(/\\s+/).filter(Boolean);
    return ids.length ? ids.map((id) => flat(document.getElementById(id))).join(' ') : null;
  };
  const a = document.activeElement;
  const focus = !a || a === document.body ? 'nothing'
    : a === door ? 'the Advanced settings door'
    : notice && notice.contains(a) ? 'the Turn it back on button'
    : a === auto ? 'the Auto choice'
    : a === off ? 'the Off choice'
    : a.tagName.toLowerCase() + ' "' + (a.innerText || a.getAttribute('aria-label') || a.getAttribute('name') || '').trim().slice(0, 40) + '"';
  const nr = notice ? notice.getBoundingClientRect() : null;
  const dr = door ? door.getBoundingClientRect() : null;
  return {
    open: true, key, noticeAnywhere, focus,
    d2: !!door,
    door: door ? door.getAttribute('aria-expanded') : null,
    regionHidden: region ? region.hidden || region.hasAttribute('inert') : null,
    notice: flat(notice),
    noticeShown: shown(notice),
    noticeButtons: notice ? [...notice.querySelectorAll('button')].map((b) => flat(b)) : [],
    noticeBelowDoor: nr && dr ? nr.top >= dr.bottom - 1 : null,
    row: !!dlg.querySelector('[data-testid=chip-row]'),
    note: flat(dlg.querySelector('[data-testid=chip-row-note]')),
    hint: flat(dlg.querySelector('[data-testid=chip-row-hint]')),
    auto: auto ? auto.checked : null,
    off: off ? off.checked : null,
    offName: flat(off ? off.closest('label') : null),
    slower: flat(slower),
    slowerShown: shown(slower),
    offDescription: described(off),
    autoDescription: described(auto),
  };
})()`;
const look = (d) => d.eval(LOOK);
const key = (d) => d.eval(`localStorage.getItem(${q(PREF_ITEM)})`);

/** What the chip's test remembers on this PC: one entry per chip and size class (maker|device|driver|class|release|revision). */
const memory = (d) =>
  d.eval(`(() => { try { const m = JSON.parse(localStorage.getItem(${q(MEMORY_ITEM)}) ?? 'null'); if (!m) return [];
    return Object.entries(m.results ?? {}).map(([k, v]) => ({ key: k, result: v.result, ok: v.ok, at: v.at })); } catch (e) { return [{ key: 'unreadable', result: String(e) }]; } })()`);
const freshPass = (entries, since) =>
  (entries ?? []).find((e) => {
    const [maker, , , sizeClass] = String(e.key).split("|");
    return maker === "amd" && sizeClass === "hd" && e.result === "passed" && Number(e.at) >= since - 2000;
  }) ?? null;

async function setDoor(t, open) {
  const now = await t.d.eval(`document.querySelector(${q(DOOR)})?.getAttribute('aria-expanded') ?? null`);
  if (now === null) throw new Error("the Export dialog has no Advanced settings door");
  if ((now === "true") !== open) await t.d.click(DOOR);
  await t.d.waitFor(`document.querySelector(${q(DOOR)})?.getAttribute('aria-expanded') === ${q(String(open))}`, 5000);
  await sleep(300);
}

/** The words of the line under the closed door, or null when there is none. */
const READ_LINE = `(() => { const n = document.querySelector(${q(NOTICE)}); return n ? n.textContent.replace(/\\s+/g, ' ').trim() : null; })()`;

/** The line under the closed door once it shows, or null if none shows within `ms`. */
async function lineOnScreen(d, ms) {
  try {
    return await d.waitFor(READ_LINE, ms);
  } catch {
    return null;
  }
}

/** True once `expr` holds, false if it never does within `ms` (the look after it says what was there instead). */
async function settles(d, expr, ms) {
  try {
    await d.waitFor(expr, ms);
    return true;
  } catch {
    return false;
  }
}

/** Auto saved, the line gone and focus on the Advanced settings door: what "Turn it back on" leaves. */
const TURNED_ON = `localStorage.getItem(${q(PREF_ITEM)}) === null && !document.querySelector(${q(NOTICE)}) && !!document.activeElement && document.activeElement === document.querySelector(${q(DOOR)})`;

/** How long until the row's note says `text` (read behind the closed door too), or null if it never does within `ms`. */
async function noteSays(d, text, ms) {
  const t0 = performance.now();
  try {
    await d.waitFor(
      `(() => { const n = document.querySelector(${q(NOTE)}); return !!n && n.textContent.replace(/\\s+/g, ' ').trim() === ${q(text)}; })()`,
      ms,
      200,
    );
    return performance.now() - t0;
  } catch {
    return null;
  }
}

/** Choose Auto or Off in the row behind the door with a click, as a person does; the door is left open. */
async function chooseInRow(t, value) {
  await setDoor(t, true);
  await t.d.click(`${DIALOG} input[name=chip-pref][value=${value}]`);
  await t.d.waitFor(`localStorage.getItem(${q(PREF_ITEM)}) ${value === "off" ? "=== 'off'" : "=== null"}`, 5000).catch(() => {});
  await sleep(300);
}

/** The Export dialog alone, as the person sees it, for the owner's review of the words. */
async function dialogShot(t, name) {
  const file = path.join(t.dir, `qa608-${name}.png`);
  const r = await t.d.eval(`(() => { const e = document.querySelector(${q(DIALOG)}); if (!e) return null; const b = e.getBoundingClientRect();
    const x = Math.max(0, b.x), y = Math.max(0, b.y);
    return { x, y, width: Math.min(b.right, innerWidth) - x, height: Math.min(b.bottom, innerHeight) - y }; })()`);
  if (r && r.width > 0 && r.height > 0) {
    const { data } = await t.d.cdp.send("Page.captureScreenshot", { format: "png", clip: { ...r, scale: 1 } });
    writeFileSync(file, Buffer.from(data, "base64"));
  } else await t.d.screenshot(file);
  t.note(`screenshot ${file}`);
  return file;
}

// ---- the app's ffmpeg, as Windows reports it --------------------------------------------------------------------------------------

/** Every ffmpeg the app ships that starts while the scenario runs, with its command line, read by one long-lived PowerShell looking
 *  every 150 ms. A process is this run's app's when its parent (or its parent's parent) is one of this run's app processes. */
function ffmpegWatcher() {
  const script =
    "$ErrorActionPreference = 'SilentlyContinue'; $seen = @{}; $n = 0; while ($true) { $n++; " +
    "foreach ($p in @(Get-CimInstance Win32_Process -Filter \"Name='artdaddy-ffmpeg.exe'\")) { $id = [string]$p.ProcessId; if (-not $seen.ContainsKey($id)) { $seen[$id] = 1; " +
    "$gp = (Get-CimInstance Win32_Process -Filter ('ProcessId=' + $p.ParentProcessId)).ParentProcessId; " +
    "[pscustomobject]@{ pid = [int]$p.ProcessId; ppid = [int]$p.ParentProcessId; gppid = $gp; sweep = $n; at = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds(); cmd = [string]$p.CommandLine } | ConvertTo-Json -Compress } }; " +
    "'#' + $n; [Console]::Out.Flush(); Start-Sleep -Milliseconds 150 }";
  const child = spawn("powershell", ["-NoProfile", "-Command", script], { windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
  const seen = [];
  let sweep = 0;
  let before = null;
  let buffer = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() ?? "";
    for (const raw of lines) {
      const line = raw.trim();
      if (/^#\d+$/.test(line)) {
        sweep = Number(line.slice(1));
        if (before === null) before = new Set(seen.map((p) => p.pid));
        continue;
      }
      try {
        const p = JSON.parse(line);
        if (p && typeof p.pid === "number") seen.push(p);
      } catch {
        /* not one of the watcher's lines */
      }
    }
  });
  const waitSweep = async (n, ms) => {
    const end = Date.now() + ms;
    while (sweep < n && Date.now() < end) await sleep(50);
    return sweep >= n;
  };
  return {
    async ready(ms = 30_000) {
      if (!(await waitSweep(1, ms))) throw new Error("the ffmpeg watcher never answered");
    },
    /** Two more full looks, so a process that has just started or ended is in. */
    async settle(ms = 15_000) {
      await waitSweep(sweep + 2, ms);
    },
    /** Started since the watch began, by this run's app. */
    mine(t) {
      const apps = appPids(t);
      return seen.filter((p) => !before?.has(p.pid) && (apps.has(Number(p.ppid)) || apps.has(Number(p.gppid))));
    },
    stop() {
      child.kill();
      return { sweeps: sweep, runningAtStart: [...(before ?? [])], seen };
    },
  };
}

const appPids = (t) => new Set([t.pid, ...t.app.launches.map((l) => l.pid)].filter(Boolean).map(Number));
const isWriter = (p) => /ftp:\/\/export:/.test(String(p.cmd ?? ""));
/** The chip's own test encodes a test pattern (testsrc2) with the chip's encoder, and writes no export. */
const isChipTest = (p) => !isWriter(p) && /testsrc2=/.test(String(p.cmd ?? "")) && CHIP_ENCODER.test(String(p.cmd ?? ""));
/** The video encoder an export's ffmpeg was started with: the last one its command line names (an input's decoder comes before it). */
function encoderOf(cmd) {
  const all = [...String(cmd).matchAll(/-(?:c:v|codec:v|vcodec)(?::\d+)?"?\s+"?([\w-]+)/g)];
  return all.length ? all[all.length - 1][1] : null;
}
const describe = (list) => list.map((p) => `pid ${p.pid}: ${encoderOf(p.cmd)}`).join("; ") || "none seen";

/** Wait until no export of this run's app is encoding. */
async function writersGone(t, ms = 60_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const apps = appPids(t);
    if (!exportProcesses().some((p) => apps.has(Number(p.parent)))) return true;
    await sleep(300);
  }
  return false;
}

// ---- the journey's pieces -------------------------------------------------------------------------------------------------------

/** The scenario's project open in the editor: already open, opened from the start screen, or made again. */
async function ensureProject(t) {
  if (await t.d.eval("!!document.querySelector('[data-track-id]')")) return;
  await t.d.key("Escape");
  if (await t.d.hasText(`sweep_qa-export ${LABEL}`, "button")) {
    await t.d.clickText(`sweep_qa-export ${LABEL}`, { sel: "button", ms: 20_000 });
    await t.d.waitFor("!!document.querySelector('[data-track-id]')", 30_000);
    await sleep(1500);
    return;
  }
  const { canvas } = await projectWith(t, LABEL, [{ file: t.fixtures.busy(SECONDS), at: 0 }]);
  t.note(`made the project again: ${JSON.stringify(canvas)}`);
}

/** The delivered file: H.264 and AAC, 1920x1080 at 30 fps, the timeline plus the end card, every frame decodable. */
function fileChecks(t, file, what) {
  const st = existsSync(file) ? statSync(file) : null;
  if (!t.check(`${what}: the file is there`, !!st && st.size > 0, st ? `${st.size} bytes` : "missing")) return null;
  const info = probe(file);
  const want = SECONDS + endCardSeconds(1920, 1080);
  t.check(
    `${what}: H.264 video at 1920x1080, 30 fps, with AAC sound`,
    info.video?.codec === "h264" && info.video.width === 1920 && info.video.height === 1080 && near(info.video.fps, 30, 0.05) && info.audio?.codec === "aac",
    JSON.stringify({ video: info.video, audio: info.audio }),
  );
  t.check(`${what}: ${SECONDS} s plus the end card (${want.toFixed(2)} s)`, near(info.duration, want, 0.2), `${info.duration} s, ${info.size} bytes`);
  const decoded = decodesCleanly(file);
  t.check(`${what}: every frame decodes`, decoded.ok, decoded.errors);
  return info;
}

/** A wait a person feels: in the run's report, and in the shared timing file. No budget has this shape; compare by hand. */
function timed(t, name, ms, extra = {}) {
  t.time(name, ms, extra);
  record(`${name} (real app, #608 QA)`, ms);
}

/** An export asked for over MCP may put a question to the person first. The call either waits for the answer or comes back at once
 *  with status 'awaiting_confirmation' (nothing renders until the person answers in the window): either way, answer it as a person
 *  would, and say what it asked. Resolves with the call's reply and the question asked (null when none was). */
async function replyAnswering(t, call, answer, ms = 120_000) {
  let settled = false;
  let early;
  call.then(
    (r) => {
      settled = true;
      early = r;
    },
    () => (settled = true),
  );
  const end = Date.now() + ms;
  let asked = null;
  while (Date.now() < end) {
    const open = await t.d.eval(`(() => { const q = document.querySelector('[data-export-question] [role=dialog]');
      return q ? { title: q.getAttribute('aria-label'), text: q.textContent.replace(/\\s+/g, ' ').trim() } : null; })()`);
    if (open) {
      t.note(`the app asked first: "${open.title}" (${open.text.slice(0, 400)}); answered ${answer}`);
      await t.d.clickText(answer, { sel: "[data-export-question] button" });
      asked = { ...open, answeredAt: performance.now() };
      break;
    }
    if (settled && early?.status !== "awaiting_confirmation") break;
    await sleep(150);
  }
  if (settled && early?.status === "awaiting_confirmation" && !asked) t.note(`the call is waiting for an answer, but no question showed in ${ms / 1000} s`);
  return { reply: await call, asked };
}

/** An export asked for over MCP, watched to its file: what the screen showed meanwhile (any chip line, the chat card's chip line, the
 *  Export dialog), the question the app asked the person first (if any; answered Continue), and how long to a finished file: from the
 *  call, or from the person's answer when a question was asked (the wait before it is the person's, not the export's). */
async function chatExport(t, mcp, file) {
  const seen = new Set();
  let sampling = true;
  const sampler = (async () => {
    while (sampling) {
      const x = await t.d
        .eval(`({ lines: [...document.querySelectorAll('[data-testid=chip-notice]')].map((n) => n.textContent.trim()),
          card: [...document.querySelectorAll('[data-testid=export-card-chip-off]')].map((n) => n.textContent.trim()),
          dialog: !!document.querySelector(${q(DIALOG)}) })`)
        .catch(() => null);
      if (x) {
        for (const l of x.lines) seen.add(`a chip line: ${l}`);
        for (const c of x.card) seen.add(`the chat card's chip line: ${c}`);
        if (x.dialog) seen.add("the Export dialog");
      }
      await sleep(200);
    }
  })();
  const calledAt = Date.now();
  const m0 = performance.now();
  let reply;
  let asked = null;
  let arrived = null;
  let from = "the call";
  try {
    const r = await replyAnswering(t, mcp.call("export", { output_path: file }), "Continue");
    reply = r.reply;
    asked = r.asked;
    const start = asked ? asked.answeredAt : m0;
    if (asked) from = "the answer";
    const end = Date.now() + 180_000;
    while (Date.now() < end) {
      const st = existsSync(file) ? statSync(file) : null;
      if (st && st.size > 0) {
        arrived = performance.now() - start;
        break;
      }
      await sleep(100);
    }
    await writersGone(t);
  } finally {
    sampling = false;
    await sampler;
  }
  return { reply, asked, arrived, from, calledAt, seen: [...seen], card: await cardState(t.d).catch(() => null) };
}

// ---- the scenarios --------------------------------------------------------------------------------------------------------------

export const scenarios = [
  {
    name: "chip-notice-off-before-any-test",
    group: GROUP,
    named: true,
    async run(t) {
      const w = ffmpegWatcher();
      await w.ready();
      try {
        const before = await t.d.eval(`({ key: localStorage.getItem(${q(PREF_ITEM)}), memory: localStorage.getItem(${q(MEMORY_ITEM)}) })`);
        t.note(`before: the switch's key ${q(before.key)}; the chip's test memory ${before.memory === null ? "empty" : before.memory.slice(0, 300)}`);
        await t.d.eval(`localStorage.setItem(${q(PREF_ITEM)}, 'off'); localStorage.removeItem(${q(MEMORY_ITEM)}); 'ok'`);
        t.note("setup: Off saved as an earlier session leaves it (the switch's key) before the dialog first opens, so the chip has never been tested");

        const { canvas: cv } = await projectWith(t, LABEL, [{ file: t.fixtures.busy(SECONDS), at: 0 }]);
        t.check(
          `the timeline is one ${SECONDS} s clip on a 1920x1080, 30 fps canvas`,
          cv.width === 1920 && cv.height === 1080 && cv.fps === 30 && cv.frames === SECONDS * 30,
          JSON.stringify(cv),
        );

        const t0 = performance.now();
        await openExportDialog(t.d);
        const line = await lineOnScreen(t.d, 15_000);
        if (line !== null) timed(t, "export dialog: the saved Off line on screen after File > Export Video", performance.now() - t0);
        let s = await look(t.d);
        t.check("the dialog opens on its D2 view with the Advanced settings door closed", s.d2 && s.door === "false" && s.regionHidden === true, q({ d2: s.d2, door: s.door, regionHidden: s.regionHidden }));
        const said = t.check(
          "under the closed door: the plain Off line and its one button, word for word",
          line === OFF_SHOWN && s.noticeShown && q(s.noticeButtons) === q([TURN_ON]),
          q({ line, buttons: s.noticeButtons }),
        );
        if (!said) {
          await dialogShot(t, "no-off-line");
          return;
        }
        t.check("the line sits below the door", s.noticeBelowDoor === true);
        await dialogShot(t, "off-line-plain");

        await setDoor(t, true);
        s = await look(t.d);
        t.check("door open: the line is gone", s.notice === null && s.noticeAnywhere.length === 0, q(s.noticeAnywhere));
        t.check(
          "door open: the row has Off chosen and its Off note, with no (slower): nothing on this PC says the chip would be used",
          s.off === true && s.auto === false && s.note === OFF_NOTE && s.slower === null && s.offDescription === null,
          q({ off: s.off, note: s.note, slower: s.slower, described: s.offDescription }),
        );
        await dialogShot(t, "row-off-plain");

        await setDoor(t, false);
        s = await look(t.d);
        t.check("door closed again by a click: the line is back, and focus stays on the door", s.notice === OFF_SHOWN && s.focus === "the Advanced settings door", q({ notice: s.notice, focus: s.focus }));

        // Export with the dialog: the processor writes the file, and nothing touches the chip.
        const file = path.join(outDir(t), "off before any test.mp4");
        const { savedAt } = await startExport(t.d, t.pid, file);
        const end = await waitForEnd(t.d, { ms: 180_000 });
        timed(t, `export: ${SECONDS} s 1080p timeline with Off, Save to Done`, performance.now() - savedAt, { timelineSeconds: SECONDS, resolution: "1920x1080" });
        t.check("the dialog says Done", end.status === "Done", end.status ?? end.all);
        await w.settle();
        const writers = w.mine(t).filter(isWriter);
        t.check("the export's ffmpeg was started with libx264, the processor's encoder", writers.length > 0 && writers.every((p) => encoderOf(p.cmd) === "libx264"), describe(writers));
        fileChecks(t, file, "the Off export");
        const chip = w.mine(t).filter((p) => CHIP_ENCODER.test(String(p.cmd)));
        t.check("no ffmpeg of this app touched the graphics chip: no test, no chip export", chip.length === 0, chip.map((p) => String(p.cmd).slice(0, 240)).join(" | "));
        t.check("the switch's key still says off", (await key(t.d)) === "off");
        await pressInDialog(t.d, "Close").catch(() => {});
      } finally {
        writeFileSync(path.join(t.dir, "ffmpeg-seen.json"), JSON.stringify(w.stop(), null, 1));
      }
    },
  },
  {
    name: "chip-notice-turn-on-by-keyboard",
    group: GROUP,
    named: true,
    async run(t) {
      const w = ffmpegWatcher();
      await w.ready();
      try {
        await ensureProject(t);
        await openExportDialog(t.d);
        if ((await key(t.d)) !== "off") {
          t.note("Off was not saved (the scenario before did not get that far): chosen in the row first");
          await chooseInRow(t, "off");
          await setDoor(t, false);
        }
        const line = await lineOnScreen(t.d, 15_000);
        if (!t.check("the Off line is on the front", line === OFF_SHOWN || line === OFF_SLOWER_SHOWN, String(line))) return;

        // Tab through the dialog as a person does, until the line's button has focus.
        const first = (await look(t.d)).focus;
        const stops = [];
        let reached = false;
        for (let i = 0; i < 60 && !reached; i++) {
          await t.d.key("Tab");
          const f = (await look(t.d)).focus;
          stops.push(f);
          reached = f === "the Turn it back on button";
        }
        t.note(`focus at the start: ${first}; Tab stops: ${stops.join(" → ")}`);
        if (!t.check("Tab reaches Turn it back on", reached, stops.join(" → "))) return;
        const route = [first, ...stops];
        t.check(
          "the stop before it is the Advanced settings door, and the closed door's choices are never stops",
          route.at(-2) === "the Advanced settings door" && !route.some((f) => f === "the Auto choice" || f === "the Off choice"),
          route.slice(-3).join(" → "),
        );

        const pressedAt = Date.now();
        const k0 = performance.now();
        await t.d.key("Enter");
        await settles(t.d, TURNED_ON, 5000);
        let s = await look(t.d);
        t.check("Enter saves Auto: the switch's key is gone", s.key === null, q(s.key));
        t.check("the line and its button are gone", s.notice === null && s.noticeAnywhere.length === 0, q(s.noticeAnywhere));
        t.check("focus is on the Advanced settings door, which stays closed", s.focus === "the Advanced settings door" && s.door === "false", q({ focus: s.focus, door: s.door }));

        // The chip is tested again: its encoder runs on the test pattern, a fresh pass is remembered, and the row says Auto is used.
        let pass = null;
        const giveUp = Date.now() + 180_000;
        while (!pass && Date.now() < giveUp) {
          pass = freshPass(await memory(t.d), pressedAt);
          if (!pass) await sleep(250);
        }
        if (pass) timed(t, "export dialog: Turn it back on to the chip's test remembered as passed", performance.now() - k0);
        const noteMs = await noteSays(t.d, AUTO_USED, 30_000);
        if (noteMs !== null) timed(t, "export dialog: Turn it back on to the row saying Auto is used", performance.now() - k0);
        t.check("the chip's test ran after the click and passed (a new pass for this 1080p size, remembered on this PC)", !!pass, q(await memory(t.d)));
        await w.settle();
        const tests = w.mine(t).filter(isChipTest);
        t.check(
          "the chip's test encode was seen running: the app's ffmpeg with h264_amf on the test pattern",
          tests.length > 0 && tests.every((p) => /\bh264_amf\b/.test(String(p.cmd))),
          tests.map((p) => `pid ${p.pid} at +${Number(p.at) - pressedAt} ms`).join("; ") || "none seen",
        );
        if (tests.length) timed(t, "export dialog: Turn it back on to the chip's test encode running", Number(tests[0].at) - pressedAt);
        t.check("the row's note says Auto is used on this PC", noteMs !== null, (await look(t.d)).note);

        // The row behind the door: Auto chosen, "(slower)" beside Off (the chip passed and would be used), never beside Auto.
        await setDoor(t, true);
        s = await look(t.d);
        t.check("door open: Auto is chosen, the note says it is used", s.auto === true && s.off === false && s.note === AUTO_USED, q({ auto: s.auto, note: s.note }));
        t.check(
          "door open: (slower) sits beside Off, outside its name, and is read as Off's description; Auto has none",
          s.slower === SLOWER && s.slowerShown && s.offName === "Off" && s.offDescription === SLOWER && s.autoDescription === null,
          q({ slower: s.slower, offName: s.offName, offDescription: s.offDescription, autoDescription: s.autoDescription }),
        );
        await dialogShot(t, "row-auto-slower");
        await setDoor(t, false);
        s = await look(t.d);
        t.check("Auto with the chip passed and no driver hint: no line under the closed door", s.notice === null, String(s.notice));

        // Export with the dialog: the chip writes the file.
        await sleep(1500);
        const file = path.join(outDir(t), "auto on the chip.mp4");
        const { savedAt } = await startExport(t.d, t.pid, file);
        const end = await waitForEnd(t.d, { ms: 180_000 });
        timed(t, `export: ${SECONDS} s 1080p timeline on the chip, Save to Done`, performance.now() - savedAt, { timelineSeconds: SECONDS, resolution: "1920x1080" });
        t.check("the dialog says Done", end.status === "Done", end.status ?? end.all);
        await w.settle();
        const writers = w.mine(t).filter(isWriter);
        t.check("the export's ffmpeg was started with h264_amf, the chip's encoder", writers.length > 0 && writers.every((p) => encoderOf(p.cmd) === "h264_amf"), describe(writers));
        fileChecks(t, file, "the Auto export");
        await pressInDialog(t.d, "Close").catch(() => {});
      } finally {
        writeFileSync(path.join(t.dir, "ffmpeg-seen.json"), JSON.stringify(w.stop(), null, 1));
      }
    },
  },
  {
    name: "chip-notice-off-costly-and-restart",
    group: GROUP,
    named: true,
    async run(t) {
      const w = ffmpegWatcher();
      await w.ready();
      try {
        await ensureProject(t);
        await openExportDialog(t.d);
        if ((await key(t.d)) === "off") {
          t.note("Off was still saved (the scenario before did not get that far): Auto chosen in the row first, so the row tests the chip");
          await chooseInRow(t, "auto");
          await setDoor(t, false);
        }
        // Without a remembered pass the row tests the chip first, in its turn behind the PC check: on a busy PC that can take a while.
        const answered = await noteSays(t.d, AUTO_USED, 120_000);
        let s = await look(t.d);
        t.check("Auto, with the chip's pass remembered: the row answers, and no line shows under the closed door", answered !== null && s.notice === null, q({ note: s.note, notice: s.notice }));

        // Off, chosen in the row with a click.
        await chooseInRow(t, "off");
        const offAt = Date.now();
        s = await look(t.d);
        t.check("Off chosen by a click is saved", s.key === "off" && s.off === true, q({ key: s.key, off: s.off }));
        t.check("the row's Off note says what Off costs", s.note === `${OFF_NOTE} ${OFF_COST}`, String(s.note));
        t.check(
          "(slower) sits beside Off, outside its name, read as its description; Auto has none",
          s.slower === SLOWER && s.slowerShown && s.offName === "Off" && s.offDescription === SLOWER && s.autoDescription === null,
          q({ slower: s.slower, offName: s.offName, offDescription: s.offDescription, autoDescription: s.autoDescription }),
        );
        t.check("no line while the door is open", s.notice === null && s.noticeAnywhere.length === 0, q(s.noticeAnywhere));
        await dialogShot(t, "row-off-slower");
        await setDoor(t, false);
        const line = await lineOnScreen(t.d, 5000);
        t.check("door closed: the 'take longer' line and its button, word for word", line === OFF_SLOWER_SHOWN, String(line));
        if (line !== null) await dialogShot(t, "off-line-slower");
        await t.d.key("Escape");

        // Quit and start again, as a person does: File > Exit, the app again, the project from the start screen.
        const waited = Date.now() - offAt;
        if (waited < 6000) await sleep(6000 - waited);
        t.note(`File > Exit ${Math.round((Date.now() - offAt) / 1000)} s after Off was chosen`);
        await openMenu(t.d, "File", "Exit");
        let exited = await t.app.waitExit(15_000);
        if (!exited) {
          const asked = nativeDialog(t.pid, ["-Kind", "message", "-Title", "ArtDaddy", "-Button", "OK", "-TimeoutMs", "20000"]);
          t.note(`the app asked on Exit: ${q(asked)}`);
          exited = await t.app.waitExit(15_000);
        }
        if (!t.check("File > Exit closes the app", exited)) return;
        const start = await t.app.launch("after File > Exit, with Off saved");
        timed(t, "app start after File > Exit: launch to the menu", start.ms, { warm: true });
        if (!(await t.d.eval("!!document.querySelector('[data-track-id]')"))) {
          await t.d.clickText(`sweep_qa-export ${LABEL}`, { sel: "button", ms: 20_000 });
          await t.d.waitFor("!!document.querySelector('[data-track-id]')", 30_000);
        }
        await sleep(1500);
        t.check("after the restart the switch's key still says off", (await key(t.d)) === "off", q(await key(t.d)));
        const t0 = performance.now();
        await openExportDialog(t.d);
        const again = await lineOnScreen(t.d, 15_000);
        if (again !== null) timed(t, "export dialog after a restart: the saved Off line on screen after File > Export Video", performance.now() - t0);
        t.check("after the restart the 'take longer' line is on the front of the dialog", again === OFF_SLOWER_SHOWN, String(again));
        if (again === null) return;
        await dialogShot(t, "off-line-slower-after-restart");

        // Turn it back on, with the mouse.
        const clickedAt = Date.now();
        await t.d.clickText(TURN_ON, { sel: `${NOTICE} button` });
        await settles(t.d, TURNED_ON, 5000);
        s = await look(t.d);
        t.check("a click on Turn it back on saves Auto (the key is gone)", s.key === null, q(s.key));
        t.check("the line goes, and focus is on the Advanced settings door, still closed", s.notice === null && s.focus === "the Advanced settings door" && s.door === "false", q({ notice: s.notice, focus: s.focus, door: s.door }));
        const back = await noteSays(t.d, AUTO_USED, 60_000);
        t.check("the row says Auto is used again", back !== null, (await look(t.d)).note);
        await w.settle();
        const tests = w.mine(t).filter((p) => isChipTest(p) && Number(p.at) >= clickedAt - 500);
        t.note(`chip test encodes after the click: ${tests.length} (the pass remembered ${Math.round((clickedAt - (freshPass(await memory(t.d), 0)?.at ?? clickedAt)) / 1000)} s earlier stands, so none is expected)`);
        await t.d.key("Escape");
      } finally {
        writeFileSync(path.join(t.dir, "ffmpeg-seen.json"), JSON.stringify(w.stop(), null, 1));
      }
    },
  },
  {
    name: "chip-notice-chat-export",
    group: GROUP,
    named: true,
    needsMcp: true,
    async run(t) {
      const w = ffmpegWatcher();
      await w.ready();
      try {
        await ensureProject(t);
        await openExportDialog(t.d);
        if ((await key(t.d)) === "off") {
          t.note("Off was still saved (the scenario before did not get that far): Auto chosen in the row first, so the row tests the chip");
          await chooseInRow(t, "auto");
          await setDoor(t, false);
        }
        // On a fresh profile the row tests the chip first, and the test waits its turn in the PC check's slot: on a busy PC that can take a while.
        const used = await noteSays(t.d, AUTO_USED, 90_000);
        if (used === null) t.note(`the row had not said "${AUTO_USED}" in 90 s; it said: ${q((await look(t.d)).note)}`);
        await chooseInRow(t, "off");
        // From here on Off is saved: any chip test before this (Auto's own, when the row answers) is allowed and is not counted below.
        const offFrom = Date.now();
        const offNote = (await look(t.d)).note;
        await setDoor(t, false);
        const control = await lineOnScreen(t.d, 5000);
        // The line's words follow the row's own Off note (the same rule): "take longer" exactly where that note says what Off costs.
        const costly = offNote === `${OFF_NOTE} ${OFF_COST}`;
        t.check(
          "control: Off chosen in the row, and the dialog's front says so, in the words the row's Off note calls for",
          control === (costly ? OFF_SLOWER_SHOWN : OFF_SHOWN),
          `${control} (the row's Off note: ${offNote})`,
        );
        if (used !== null) t.check("the chip had passed before Off was chosen, so the row's Off note says what Off costs", costly, String(offNote));
        await t.d.key("Escape");
        await t.d.waitFor(`!document.querySelector(${q(DIALOG)})`, 5000).catch(() => {});
        t.check("the switch's key says off before the chat export", (await key(t.d)) === "off");

        // The export, asked for over MCP as the chat's tools ask for it.
        const mcp = await mcpClient();
        const out = outDir(t);
        const offFile = path.join(out, "chat export with off.mp4");
        const a = await chatExport(t, mcp, offFile);
        t.check("the export tool accepts the export", a.reply?.ok === true && !!a.reply?.job_id, q(a.reply).slice(0, 300));
        if (a.reply?.status === "awaiting_confirmation") t.check("the question it waits on showed in the window and was answered Continue", a.asked !== null, a.asked ? a.asked.title : "none showed");
        if (a.arrived !== null) timed(t, `export from chat: ${SECONDS} s 1080p timeline with Off, ${a.from} to a finished file`, a.arrived, { timelineSeconds: SECONDS, resolution: "1920x1080" });
        t.check("no chip line, no chat card chip line and no Export dialog showed during the chat export", a.seen.length === 0, a.seen.join(" | "));
        t.note(`the chat card said: ${q(a.card?.text ?? null)}`);
        await w.settle();
        const offWriters = w.mine(t).filter((p) => isWriter(p) && Number(p.at) >= a.calledAt - 500);
        t.check("the chat export's ffmpeg was started with libx264, the processor's encoder", offWriters.length > 0 && offWriters.every((p) => encoderOf(p.cmd) === "libx264"), describe(offWriters));
        const chip = w.mine(t).filter((p) => CHIP_ENCODER.test(String(p.cmd)) && Number(p.at) >= offFrom);
        t.check("no ffmpeg of this app touched the graphics chip from Off being chosen to the end of the chat export", chip.length === 0, chip.map((p) => String(p.cmd).slice(0, 240)).join(" | "));
        const before = w.mine(t).filter((p) => isChipTest(p) && Number(p.at) < offFrom);
        if (before.length) t.note(`a chip test ran while Auto was still chosen, before Off (the row's own test): ${describe(before)}`);
        fileChecks(t, offFile, "the chat export with Off");
        t.check("the switch's key still says off after the chat export", (await key(t.d)) === "off");

        // The contrast: Auto again, and the same chat export goes to the chip.
        await openExportDialog(t.d);
        const line = await lineOnScreen(t.d, 15_000);
        if (line !== null) await t.d.clickText(TURN_ON, { sel: `${NOTICE} button` });
        else {
          t.check("the Off line is there to turn the chip back on", false, "no line: Auto chosen in the row instead");
          await chooseInRow(t, "auto");
        }
        await noteSays(t.d, AUTO_USED, 60_000);
        t.check("Auto is saved again (the key is gone)", (await key(t.d)) === null);
        await t.d.key("Escape");
        await t.d.waitFor(`!document.querySelector(${q(DIALOG)})`, 5000).catch(() => {});
        const autoFile = path.join(out, "chat export with auto.mp4");
        const b = await chatExport(t, mcp, autoFile);
        t.check("the export tool accepts the second export", b.reply?.ok === true && !!b.reply?.job_id, q(b.reply).slice(0, 300));
        if (b.reply?.status === "awaiting_confirmation") t.check("the question it waits on showed in the window and was answered Continue", b.asked !== null, b.asked ? b.asked.title : "none showed");
        if (b.arrived !== null) timed(t, `export from chat: ${SECONDS} s 1080p timeline on the chip, ${b.from} to a finished file`, b.arrived, { timelineSeconds: SECONDS, resolution: "1920x1080" });
        await w.settle();
        const autoWriters = w.mine(t).filter((p) => isWriter(p) && Number(p.at) >= b.calledAt - 500);
        t.check("with Auto the chat export's ffmpeg was started with h264_amf: the chat's door does use the chip, so Off is what kept it off", autoWriters.length > 0 && autoWriters.every((p) => encoderOf(p.cmd) === "h264_amf"), describe(autoWriters));
        fileChecks(t, autoFile, "the chat export with Auto");
        t.note(`seen during the second chat export: ${b.seen.join(" | ") || "nothing"}; the chat card said: ${q(b.card?.text ?? null)}`);
      } finally {
        writeFileSync(path.join(t.dir, "ffmpeg-seen.json"), JSON.stringify(w.stop(), null, 1));
      }
    },
  },
  {
    // Where Windows reports no graphics chip there is no switch to undo: no row behind the door and no line in front of it, even with an Off
    // saved by an earlier session (a chip since removed, a profile from another PC). For a PC with no chip, such as the QA machine:
    //   qa_win1_lane.ps1 -Mode lane -Lane e2e/desktop/export/run.mjs -Filter no-chip-found
    // On a PC with a chip it is not run. Its group is not "chipnotice", so the lab PC's chip run leaves it out.
    name: "no-chip-found-no-chip-line",
    group: "nochip",
    named: true,
    async run(t) {
      const w = ffmpegWatcher();
      await w.ready();
      try {
        await t.d.eval(`localStorage.setItem(${q(PREF_ITEM)}, 'off'); 'ok'`);
        t.note("setup: Off saved as an earlier session leaves it (the switch's key), before the dialog first opens");
        const { canvas: cv } = await projectWith(t, `${LABEL} none`, [{ file: t.fixtures.busy(SECONDS), at: 0 }]);
        t.check(`the timeline is one ${SECONDS} s clip on a 1920x1080, 30 fps canvas`, cv.width === 1920 && cv.height === 1080 && cv.fps === 30, JSON.stringify(cv));

        // The front, watched for long enough for the row to have answered many times over (it answers within a second where a chip is).
        const watchFront = async (ms) => {
          const lines = new Set();
          const end = Date.now() + ms;
          while (Date.now() < end) {
            const l = await t.d.eval(READ_LINE);
            if (l !== null) lines.add(l);
            await sleep(200);
          }
          return [...lines];
        };
        await openExportDialog(t.d);
        const offLines = await watchFront(8000);
        let s = await look(t.d);
        t.check("the dialog opens on its D2 view with the Advanced settings door closed", s.d2 && s.door === "false", q({ d2: s.d2, door: s.door }));
        await setDoor(t, true);
        const row = await settles(t.d, `!!document.querySelector(${q(`${DIALOG} [data-testid=chip-row]`)})`, 8000);
        if (row) {
          await t.d.eval(`localStorage.removeItem(${q(PREF_ITEM)}); 'ok'`);
          await t.d.key("Escape");
          return t.notRun("this PC reports a graphics chip (the row shows behind the door): no chip found is for a PC without one, such as the QA machine");
        }
        t.check("no chip found, Off saved: no line under the closed door in 8 s of looking", offLines.length === 0 && s.notice === null, q(offLines));
        s = await look(t.d);
        t.check("door open: no Graphics chip row to switch", s.row === false && s.auto === null && s.off === null, q({ row: s.row, note: s.note }));
        await dialogShot(t, "no-chip-door-open");
        await setDoor(t, false);
        t.check("door closed again: still no line", (await watchFront(2000)).length === 0);
        await dialogShot(t, "no-chip-off-saved");

        // Export with the dialog: the processor writes the file (there is nothing else), and the saved Off is left as it was.
        const file = path.join(outDir(t), "no chip.mp4");
        const { savedAt } = await startExport(t.d, t.pid, file);
        const end = await waitForEnd(t.d, { ms: 300_000 });
        timed(t, `export: ${SECONDS} s 1080p timeline with no chip, Save to Done`, performance.now() - savedAt, { timelineSeconds: SECONDS, resolution: "1920x1080" });
        t.check("the dialog says Done", end.status === "Done", end.status ?? end.all);
        await w.settle();
        const writers = w.mine(t).filter(isWriter);
        t.check("the export's ffmpeg was started with libx264, the processor's encoder", writers.length > 0 && writers.every((p) => encoderOf(p.cmd) === "libx264"), describe(writers));
        fileChecks(t, file, "the export with no chip");
        const chip = w.mine(t).filter((p) => CHIP_ENCODER.test(String(p.cmd)));
        t.check("no ffmpeg of this app touched a graphics chip: no test, no chip export", chip.length === 0, chip.map((p) => String(p.cmd).slice(0, 240)).join(" | "));
        t.check("the switch's key still says off: nothing rewrote it", (await key(t.d)) === "off");
        await pressInDialog(t.d, "Close").catch(() => {});

        // Auto (the key gone): nothing either.
        await t.d.eval(`localStorage.removeItem(${q(PREF_ITEM)}); 'ok'`);
        await openExportDialog(t.d);
        const autoLines = await watchFront(5000);
        t.check("no chip found, Auto: no line under the closed door either", autoLines.length === 0, q(autoLines));
        await t.d.key("Escape");
      } finally {
        writeFileSync(path.join(t.dir, "ffmpeg-seen.json"), JSON.stringify(w.stop(), null, 1));
      }
    },
  },
];
