// QA of art-daddy/artdaddy#112 (art-daddy/backlog#359) on the REAL app: the taskbar flash of the questions an export asks
// while it runs ("No progress for N min": Keep waiting / Stop; "Still exporting after 4 hours": Keep going / Stop) stops
// on every way the question goes, while the person is still away, and nothing else changes. It runs as the group
// `runaskqa` of qa.mjs (that lane's app, stand-in server, test window and clean-up), beside the builder's own `runask`
// group, whose rows it extends: each flash's start and end are timed from the shell's own report (window.ps1 hears
// HSHELL_FLASH), a question's coming and going from the page's own feed (a probe on the export store, on the real clock).
//
//   python <wiki>/scripts/dispatch.py slot real-app --item <item> -- node --experimental-websocket
//     e2e/desktop/attention/qa.mjs --only runaskqa [--page staging --page-commit <sha>] [--runaskqa finish,clock,card,min,dialog,two]
//     [--runaskqa-ref <the finish part's file from another run>]
//
// Parts and the rows of the QA receipt they cover (R…), in the order they run:
//   finish  R2a R6a  an export of one clip stands still (its encoder suspended), asks behind another window, is told Keep
//                    waiting on the card, moves again and finishes; its file is judged (streams, a decode, sha256 and a hash
//                    of every decoded frame) and, with --runaskqa-ref, compared with the same export from another build
//   clock   R3a R3c R3b  four hours on a fake page clock (as the builder's runask group: Date.now 60 times faster, the
//                    export's watch ticking every 250 ms), the encoder held and the no-progress switch off meanwhile: the
//                    four-hour question flashes behind; the switch on, the no-progress question takes its place (the call
//                    must go on); it moves again, the four-hour question comes back, and the export finishes by itself
//   card    R1a R2a R4 R6b R2d  a long export (fifteen copies of the clip), its card in the chat: the question goes as the
//                    export moves again, behind another window; Keep waiting on the card; the question coming back after
//                    another interval calls once more; left unanswered it stops nothing; a cancel through MCP
//                    (manage_exports, from a local client on port 19787) ends it
//   min     R1b      the person minimises the app and goes on in another window: the question asks, then the export moves
//                    again (the app stays minimised throughout)
//   dialog  R2b R1c R2c  the Export dialog left open (a person who started the export there): Keep waiting in the dialog,
//                    the export moving again, the queue's cancel (x). The open dialog is a wait of its own, so the call
//                    lasts until it closes (art-daddy/backlog#354, a bug outside this change: marked as expected failures);
//                    once it closes the flash must stop
//   two     R7 R2e R5a R5b  the person at the window (no flash); the no-progress switch turned off and on; an export an
//                    outside agent asks for over MCP that stops at its confirm question (the PC's free memory made to read
//                    short, as the MCP confirm lane does) while this one's question is up: each answer ends only its own
//                    call and leaves the other question up
//
// What a person does is simulated as qa.mjs does it: nothing is pressed over CDP while the app is behind (CDP input gives the
// page the focus); a question answered "elsewhere" is answered by the page's own code (element.click()) or over MCP, the
// export stands still and moves again by suspending and resuming its encoder (only processes the run's own app started).
// Only `export` and `manage_exports` are called over MCP, and only while this run's app holds port 19787. No paid tool, no
// model, no vendor. Everything it makes goes into the run folder; the projects are qa.mjs's own `sweep_qa97 …`, removed by it.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";

import { record as recordTime } from "../../lib/timing.mjs";
import {
  dialogState,
  exportProcesses,
  openExportDialog,
  pcSays,
  pressInDialog,
  startExport,
} from "../export/journey.mjs";
import { decodesCleanly, ffmpeg, partialsIn, probe, sha256 } from "../export/media.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** The no-progress rule's interval (exportTrace.ts STALL_STOP_SECONDS): the question comes this long after the encoder
 *  stands still and its processes are idle. */
const RULE_S = 180;
/** How long after a question comes up its ask has settled (the record and two of the shell's reports). */
const SETTLE_MS = 3_000;
/** The first flash must come within this long of the question (a person glancing at the taskbar). */
const FIRST_FLASH_MS = 3_000;
/** After a question goes, a flash already on its way may still be heard for this long... */
const STOP_GRACE_MS = 1_500;
/** ...and then none for this long, the person still away. A lasting flash is heard about once a second. */
const STOP_WATCH_MS = 5_000;
/** How long the shell is listened to while the person is at the window. */
const FRONT_WATCH_MS = 8_000;
const CLOCK_RATE = 60;
const FAST_TICK_MS = 250;
const MCP_URL = "http://127.0.0.1:19787/mcp";
const MCP_TOOLS = new Set(["export", "manage_exports"]);
const CARD = '[aria-label="exports"]';
const DIALOG = '[aria-label="export video"]';
const STALL_Q = "[data-testid=export-stall-question]";
const LONG_Q = "[data-testid=export-long-run-question]";
const CONFIRM_Q = "[data-export-question] [role=dialog]";
/** The figure that makes the pre-export check ask "Not enough free memory" (e2e/desktop/mcp/exportConfirm.mjs). */
const SHORT = { available_memory_bytes: 50_000_000 };
const BUG_354 =
  "art-daddy/backlog#354: The taskbar keeps flashing after the question ends if a dialog the person opened (Help > About) is still open";
/** Where the app keeps what earlier exports on this PC took, for its time estimate (store/exportJob.ts). */
const CALIBRATION_KEY = "artdaddy-export-calibration-v4";
/** The Export dialog the person opened is a wait of its own while it is open (ExportDialog.tsx, useAskForAttention(open)):
 *  #354 applies to a flash judged while it is still open, and to nothing else. */
const whileDialogOpen = (l) => (l?.dialogOpen ? BUG_354 : null);
/** Seen in this lane on staging's page, outside #359 (lib/attention.ts asks the window whether it is in front; on Windows
 *  the window's answer follows the caption's blinking while it flashes): a second wait that asks while the taskbar is
 *  flashing can be told the person is back, so the call is taken back with nobody at the window. Not confirmed with a
 *  person's own click: the lane moves the front from its test window, which joins the app's input thread for it
 *  (window.ps1, AttachThreadInput), and that may leave the window's own focus answer stale. No card yet: the QA receipt
 *  reports it. */
const BUG_FOCUS =
  "A wait that asks while the taskbar is already flashing can stop the flash: the app records the person as back (withdrawn, in_front) though its window never came to the front (Windows)";
/** Seen in this lane on the branch's page, outside #359: after the window is minimised the system can go on saying it is
 *  focused, so a question that comes up while it is minimised asks "in front" and the taskbar does not flash. Seen before
 *  the app had made any call to the system, so not caused by #359; not confirmed with a person's own click either (see
 *  BUG_FOCUS). No card yet. */
const BUG_MINIMISED =
  "A question that comes up while ArtDaddy is minimised may not flash the taskbar: the minimised window still says it is focused, so the app records the person as in front (Windows)";
/** Real keyboard and mouse input on this PC (GetLastInputInfo), sampled twice a second: the lane itself makes none (CDP
 *  input, window messages and UI Automation are not input), so any input is a person or another program at the PC. */
const INPUT_WATCH = `Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public static class QaIdle { [StructLayout(LayoutKind.Sequential)] struct LII { public uint cbSize; public uint dwTime; } [DllImport("user32.dll")] static extern bool GetLastInputInfo(ref LII p); public static long IdleMs() { var i = new LII(); i.cbSize = 8; GetLastInputInfo(ref i); return unchecked((uint)Environment.TickCount - i.dwTime); } }'; while ($true) { try { [Console]::Out.WriteLine([QaIdle]::IdleMs()); [Console]::Out.Flush() } catch { break }; Start-Sleep -Milliseconds 500 }`;

const argv = process.argv.slice(2);
const arg = (name, fallback = "") => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
};
const PARTS = new Set(
  arg("runaskqa", "finish,clock,card,min,dialog,two").split(",").filter(Boolean),
);
const REF = arg("runaskqa-ref");

/** The group: `ctx` is qa.mjs's app, page, test window and helpers, read once the app is up. */
export async function runaskQa(ctx) {
  const {
    d,
    app,
    appHwnd,
    hasRecord,
    win,
    report,
    runDir,
    check,
    note,
    toFront: toFrontOnce,
    behind: behindOnce,
    focusState,
    flashes,
    keepRecord,
    ensureClip,
    ref,
    waitBox,
    answerBox,
    shot,
    made,
  } = ctx;
  const out = path.join(runDir, "out");
  mkdirSync(out, { recursive: true });
  made.out = out;
  const mine = (report.runaskqa ??= { parts: [...PARTS], rows: [], files: {}, mcp: [] });
  const iso = (t) =>
    typeof t === "number" && Number.isFinite(t) ? new Date(t).toISOString() : null;

  /** A check that a bug outside this change makes fail: an expected failure (reported, the run not failed); a pass means
   *  the bug is gone, and fails the run so that its mark is removed. */
  const known = (bug, name, ok, detail = {}) => {
    const label = `${bug} | ${name}`;
    report.checks.push({
      name: label,
      ok: false,
      info: !ok,
      expectedFailure: bug,
      passed: !!ok,
      ...detail,
    });
    console.log(`${ok ? "XPASS (remove the mark)" : "XFAIL"} ${label} ${JSON.stringify(detail)}`);
  };

  // -------------------------------------------------------------------------------------------------------------
  // Is a person using the PC? A failure while they were is inconclusive (the qa skill: run it again alone), and moving
  // the front fails while Windows keeps it for the program they are typing in.

  const inputs = [];
  let lastInput = null;
  const watcher = spawn("powershell", ["-NoProfile", "-Command", INPUT_WATCH], {
    stdio: ["ignore", "pipe", "ignore"],
    windowsHide: true,
  });
  const stopWatcher = () => {
    try {
      watcher.kill();
    } catch {
      /* gone */
    }
  };
  process.once("exit", stopWatcher);
  let pending = "";
  watcher.stdout.on("data", (b) => {
    pending += String(b);
    const lines = pending.split(/\r?\n/);
    pending = lines.pop() ?? "";
    for (const line of lines) {
      const idle = Number(line.trim());
      if (!line.trim() || !Number.isFinite(idle)) continue;
      const at = Date.now() - idle;
      if (lastInput !== null && at > lastInput + 300) inputs.push(at);
      lastInput = lastInput === null ? at : Math.max(lastInput, at);
    }
  });
  mine.inputs = inputs;
  const inputsBetween = (from, to = Date.now()) =>
    inputs.filter((t) => t >= from && t <= to).map(iso);
  /** Wait until nobody has used the PC for `quietMs` (at most `maxMs`). */
  const idleFor = async (quietMs, maxMs) => {
    const end = Date.now() + maxMs;
    while (Date.now() < end) {
      if (lastInput !== null && Date.now() - lastInput >= quietMs) return true;
      await sleep(1_000);
    }
    return false;
  };
  /** Which window Windows has in front, as the test window reads it. qa.mjs's toFront also takes the page's own focus for
   *  the person being at the window, and that focus can outlive the window's (a click sent over CDP, a box answered from
   *  outside): then it never brings the window forward, and behind() cannot take a focus the window no longer has. */
  const foreground = async () => (await win.command("fg", "fg")).foreground?.hwnd ?? null;
  /** The person comes to the app's window, for real: Windows has it in front. */
  const toFront = async () => {
    for (let i = 0; ; i++) {
      await toFrontOnce().catch(() => {});
      const end = Date.now() + 5_000;
      while (Date.now() < end) {
        if ((await foreground()) === appHwnd) return;
        await sleep(200);
      }
      if (i >= 3)
        throw new Error(
          `the app could not be brought to the front: ${JSON.stringify(await focusState())}`,
        );
      (mine.disturbances ??= []).push({
        at: new Date().toISOString(),
        what: "the person comes back",
        error: "Windows did not bring the app's window forward",
      });
      note(
        "the person comes back: Windows did not bring the app's window forward; trying again once nobody has used the PC for 20 s",
      );
      await idleFor(20_000, 180_000);
    }
  };
  /** The person turns away: the test window takes the front and neither the page nor the window says focused. When the
   *  page keeps a focus its window has lost, the window is brought forward for real and the person turns away again. */
  const behind = async () => {
    for (let i = 0; ; i++) {
      try {
        return await behindOnce();
      } catch (e) {
        const said = String(e?.message ?? e);
        if (i >= 3 || !/stayed in front|did not answer/.test(said)) throw e;
        (mine.disturbances ??= []).push({
          at: new Date().toISOString(),
          what: "the person turns away",
          error: said.slice(0, 200),
          pageFocus: await focusBetween(Date.now() - 60_000, Date.now()),
        });
        note(
          `the person turns away: ${said.slice(0, 120)}; the window is brought forward for real, then away again`,
        );
        await idleFor(20_000, 180_000);
        await toFront();
      }
    }
  };
  /** A row's verdict: a pass stands; a failure while a person used the PC is inconclusive; a failure where the app took
   *  the call back by itself (`straysAllowed`: a row where a second wait asks while the taskbar flashes) is BUG_FOCUS. */
  const verdict = (name, ok, r, { straysAllowed = false, bug = BUG_FOCUS } = {}) => {
    if (ok) return check(name, true, r);
    if (r.inputsDuring?.length) {
      report.checks.push({
        name: `${name} (inconclusive: the PC was in use)`,
        ok: false,
        info: true,
        ...r,
      });
      console.log(`INCONCLUSIVE ${name} ${JSON.stringify(r)}`);
      return;
    }
    if (straysAllowed && r.strayReturn) return known(bug, name, false, r);
    check(name, false, r);
  };
  /** The app said the person was back (withdrawn, in_front) though its window was never activated and nobody touched the PC. */
  const strayReturn = (said, from) =>
    !!said?.some((o) => o === "withdrawn" || o === "in_front") &&
    !win.events.some((e) => e.event === "activated" && e.hwnd === appHwnd && e.t >= from) &&
    inputsBetween(from).length === 0;

  // -------------------------------------------------------------------------------------------------------------
  // The page: its own feed of the questions (a probe on the export store, timed on the real clock), what it shows.

  const PROBE = `(() => {
    if (window.__qaRunask) return 'already in';
    const store = window.__artdaddyTest?.exportJob;
    if (!store) return 'no store';
    const real = () => performance.timeOrigin + performance.now();
    const read = (s) => ({ asking: s.live?.asking === true, askingLong: s.live?.askingLong === true, jobId: s.live?.jobId ?? null });
    const log = [];
    let prev = read(store.getState());
    log.push({ t: real(), ...prev, first: true });
    store.subscribe((s) => {
      const now = read(s);
      if (now.asking !== prev.asking || now.askingLong !== prev.askingLong || now.jobId !== prev.jobId) {
        log.push({ t: real(), ...now });
        prev = now;
      }
    });
    // Where the page thinks the person is: its focus events, and document.hasFocus() read four times a second (what
    // lib/attention.ts asks first), each change kept with its real time.
    const focus = [];
    const said = (what) => { focus.push({ t: real(), what }); if (focus.length > 400) focus.shift(); };
    window.addEventListener('focus', () => said('window focus'));
    window.addEventListener('blur', () => said('window blur'));
    document.addEventListener('visibilitychange', () => said('visibility ' + document.visibilityState));
    let had = document.hasFocus();
    said('hasFocus ' + had);
    setInterval(() => { const has = document.hasFocus(); if (has !== had) { had = has; said('hasFocus ' + has); } }, 250);
    window.__qaRunask = { log, focus };
    return 'in';
  })()`;
  const installProbe = async () => note(`runaskqa: the question probe is ${await d.eval(PROBE)}`);
  /** The page's own focus changes between two real times. */
  const focusBetween = async (from, to) =>
    ((await d.eval("window.__qaRunask?.focus ?? []").catch(() => [])) ?? [])
      .filter((e) => e.t >= from && e.t <= to)
      .map((e) => `${iso(e.t)?.slice(11, 23)} ${e.what}`);
  const realNow = () => d.eval("performance.timeOrigin + performance.now()");
  const pageNow = () => d.eval("Date.now()");
  /** When the page's feed first turned to `pred` at or after `since` (real clock), or null. */
  const turnedAt = async (pred, since) => {
    const log = (await d.eval("window.__qaRunask?.log ?? []").catch(() => [])) ?? [];
    return log.find((e) => e.t >= since - 50 && pred(e))?.t ?? null;
  };
  const look = () =>
    d.eval(`(() => {
      const live = window.__artdaddyTest?.exportJob?.getState().live ?? null;
      const text = (sel) => document.querySelector(sel)?.innerText?.replace(/\\s+/g, ' ').trim() ?? null;
      return {
        jobId: live?.jobId ?? null, stage: live?.stage ?? null,
        asking: live?.asking === true, askingLong: live?.askingLong === true,
        card: text('${CARD} ${STALL_Q}') ?? text('${CARD} ${LONG_Q}'),
        dialog: text('${DIALOG} ${STALL_Q}') ?? text('${DIALOG} ${LONG_Q}'),
        dialogOpen: !!document.querySelector('${DIALOG}'),
        confirm: text('${CONFIRM_Q}'),
        real: performance.timeOrigin + performance.now(), page: Date.now(),
      };
    })()`);
  const waitLook = async (pred, ms, every = 1_000) => {
    const end = Date.now() + ms;
    for (;;) {
      const l = await look().catch(() => null);
      if (l && pred(l)) return l;
      if (Date.now() > end) return null;
      await sleep(every);
    }
  };
  /** What the app said of its asks since a moment of the page's own clock (the fake one, when it is in). */
  const outcomes = async (sincePage) =>
    hasRecord
      ? (await d.eval("window.__artdaddyTest.attention()"))
          .filter((r) => r.at >= sincePage - 20)
          .map((r) => r.outcome)
      : null;
  /** A click made by the page's own code (element.click()): it moves no focus, so it can happen while the person is away. */
  const press = async (what, js) => {
    const ok = await d.eval(
      `(() => { const e = ${js}; if (!e) return false; e.click(); return true; })()`,
    );
    if (!ok) throw new Error(`nothing to press: ${what}`);
  };
  const buttonIn = (within, text) =>
    `[...(document.querySelector(${JSON.stringify(within)})?.querySelectorAll('button') ?? [])].find((b) => (b.innerText ?? '').trim() === ${JSON.stringify(text)})`;
  /** The no-progress switch (`stall_stop`; the question needs it and `idle_rule` on), set through the page's own module as
   *  the server's answer would set it. Returns whether the question is on now. */
  const setSwitch = (on) =>
    d.eval(
      `import('/src/api/exportFlags.ts').then((m) => { m.__setExportFlag('stall_stop', ${on ? "true" : "false"}); return m.exportFlag('stall_stop') && m.exportFlag('idle_rule'); })`,
    );
  const recordOf = (jobId) =>
    d.eval(`import('/src/timeline/exportQueue.ts').then((m) => {
      const r = m.listExportRecords().find((x) => x.job_id === ${JSON.stringify(jobId)});
      return r ? { state: r.state, error: r.error ?? null, encoder: r.encoder ?? null, filename: r.filename, cancelling: r.cancelling === true } : null;
    })`);
  const waitEnd = async (jobId, ms) => {
    const end = Date.now() + ms;
    for (;;) {
      const r = await recordOf(jobId).catch(() => null);
      if (r && ["done", "failed", "cancelled"].includes(r.state)) return r;
      if (Date.now() > end) return r;
      await sleep(1_000);
    }
  };

  // -------------------------------------------------------------------------------------------------------------
  // The export's encoder (only processes this run's app started), the window, an export.

  /** The app's export encoders, suspended or resumed by the Windows call a debugger uses (the builder's way). */
  const encoders = (how) => {
    const tree = spawnSync(
      "powershell",
      [
        "-NoProfile",
        "-Command",
        "Get-CimInstance Win32_Process | ForEach-Object { '{0} {1}' -f $_.ProcessId, $_.ParentProcessId }",
      ],
      { encoding: "utf8", windowsHide: true },
    );
    const parentOf = new Map(
      (tree.stdout || "")
        .split(/\r?\n/)
        .map((line) => line.trim().split(/\s+/).map(Number))
        .filter(([id, parent]) => id > 0 && parent >= 0),
    );
    const fromApp = (pid) => {
      for (let at = pid, hops = 0; at && hops < 8; at = parentOf.get(at), hops++)
        if (at === app.pid) return true;
      return false;
    };
    const pids = exportProcesses()
      .map((p) => p.pid)
      .filter(fromApp);
    if (!pids.length || how === "list") return pids;
    const fn = how === "suspend" ? "NtSuspendProcess" : "NtResumeProcess";
    const r = spawnSync(
      "powershell",
      [
        "-NoProfile",
        "-Command",
        `Add-Type -Namespace QaNt -Name P -MemberDefinition '[DllImport("ntdll.dll")] public static extern int ${fn}(System.IntPtr h);'; foreach ($id in @(${pids.join(",")})) { $p = Get-Process -Id $id -ErrorAction SilentlyContinue; if ($p) { [void][QaNt.P]::${fn}($p.Handle) } }`,
      ],
      { encoding: "utf8", windowsHide: true },
    );
    if (r.status !== 0) note(`${fn}: ${(r.stderr || "").trim().slice(0, 200)}`);
    return pids;
  };
  /** Suspend the encoder; a render made in parts may be between two processes, so it is tried until one is there. */
  const standStill = async (label) => {
    for (let i = 0; i < 20; i++) {
      const pids = encoders("suspend");
      if (pids.length) {
        note(`${label}: suspended the export's encoder(s) ${pids.join(", ")}`);
        return Date.now();
      }
      await sleep(500);
    }
    throw new Error(`${label}: no encoder of this app's export to suspend`);
  };
  const moveAgain = (label) =>
    note(`${label}: resumed the encoder(s) ${encoders("resume").join(", ") || "(none left)"}`);
  /** The app's window minimised (6), as its own minimise button or a click on its taskbar button does. */
  const minimise = () => {
    const r = spawnSync(
      "powershell",
      [
        "-NoProfile",
        "-Command",
        `Add-Type -Namespace QaWin -Name U -MemberDefinition '[DllImport("user32.dll")] public static extern bool ShowWindow(System.IntPtr h, int c); [DllImport("user32.dll")] public static extern bool IsIconic(System.IntPtr h);'; [void][QaWin.U]::ShowWindow([System.IntPtr]${appHwnd}, 6); Start-Sleep -Milliseconds 400; [QaWin.U]::IsIconic([System.IntPtr]${appHwnd})`,
      ],
      { encoding: "utf8", windowsHide: true },
    );
    return /True/.test(r.stdout || "");
  };
  /** Whether the app's window is minimised now. */
  const iconic = () =>
    /True/.test(
      spawnSync(
        "powershell",
        [
          "-NoProfile",
          "-Command",
          `Add-Type -Namespace QaWin2 -Name U -MemberDefinition '[DllImport("user32.dll")] public static extern bool IsIconic(System.IntPtr h);'; [QaWin2.U]::IsIconic([System.IntPtr]${appHwnd})`,
        ],
        { encoding: "utf8", windowsHide: true },
      ).stdout || "",
    );
  /** The app minimised by its own minimise command (WM_SYSCOMMAND SC_MINIMIZE), as its title bar's button does it. */
  const minimiseByButton = () =>
    /True/.test(
      spawnSync(
        "powershell",
        [
          "-NoProfile",
          "-Command",
          `Add-Type -Namespace QaWin3 -Name U -MemberDefinition '[DllImport("user32.dll")] public static extern bool PostMessage(System.IntPtr h, uint m, System.IntPtr w, System.IntPtr l); [DllImport("user32.dll")] public static extern bool IsIconic(System.IntPtr h);'; [void][QaWin3.U]::PostMessage([System.IntPtr]${appHwnd}, 0x0112, [System.IntPtr]0xF020, [System.IntPtr]0); Start-Sleep -Milliseconds 800; [QaWin3.U]::IsIconic([System.IntPtr]${appHwnd})`,
        ],
        { encoding: "utf8", windowsHide: true },
      ).stdout || "",
    );
  /** File > Export Video, Export, Save As; once its render moves, the dialog is put away (Hide) unless `keepDialog`. */
  const exportNow = async (name, { keepDialog = false } = {}) => {
    await toFront();
    await d.key("Escape");
    await openExportDialog(d);
    const file = path.join(out, name);
    await startExport(d, app.pid, file);
    await d.waitFor(
      `/(\\d+)%/.test(document.querySelector('${DIALOG} [data-testid=export-status]')?.innerText ?? '')`,
      180_000,
    );
    if (!keepDialog && (await dialogState(d)).open) {
      await pressInDialog(d, "Hide");
      await d.waitFor(`!document.querySelector('${DIALOG}')`, 10_000);
    }
    const l = await waitLook((x) => !!x.jobId && x.stage === "rendering", 60_000);
    if (!l) throw new Error(`the export of ${name} is not rendering`);
    note(`runaskqa: ${name} is rendering as ${l.jobId}`);
    return { file, jobId: l.jobId, name };
  };
  /** The Export dialog shown again for the running export (File > Export Video), the person in front. */
  const openDialogAgain = async () => {
    await toFront();
    await d.key("Escape");
    await openExportDialog(d);
    await d.waitFor(`!!document.querySelector('${DIALOG} [data-testid=export-status]')`, 15_000);
  };
  const stopExport = async (jobId) => {
    if (!jobId) return;
    encoders("resume");
    await d
      .eval(
        `import('/src/timeline/exportQueue.ts').then((m) => m.cancelExport(${JSON.stringify(jobId)}, 'person_card'))`,
      )
      .catch(() => {});
    const end = Date.now() + 30_000;
    while (encoders("list").length && Date.now() < end) await sleep(500);
    await waitEnd(jobId, 30_000);
  };
  /** Fifteen copies of the clip on the timeline (37.5 minutes): a long export that never ends by itself in a part. */
  const longTimeline = async (count = 15) => {
    await toFront();
    const have = await d.eval(
      "(window.__artdaddyTest.editor.getState().timeline?.tracks ?? []).flatMap((t) => t.clips ?? []).length",
    );
    if (have >= count) return;
    const appended = d.eval(`(() => {
      const s = window.__artdaddyTest.editor.getState();
      const clips = (s.timeline?.tracks ?? []).flatMap((t) => t.clips ?? []);
      const end = Math.max(0, ...clips.map((c) => c.timeline_out ?? 0));
      return s.addClips([${Array.from({ length: count - have }, () => JSON.stringify(ref)).join(",")}], 'v1', end).then(() => end, (e) => 'threw: ' + e);
    })()`);
    for (let i = 0; i < 3; i++) {
      const differ = await waitBox("Clip and project differ", 6_000).catch(() => null);
      if (!differ) break;
      answerBox(differ, 1000);
    }
    note(`runaskqa: ${count - have} more copies of the clip placed from frame ${await appended}`);
    await d.waitFor(
      `(window.__artdaddyTest.editor.getState().timeline?.tracks ?? []).flatMap((t) => t.clips ?? []).length >= ${count}`,
      30_000,
    );
  };
  /** A hash of every decoded frame of each stream (what a person sees and hears), beside the file's own bytes. */
  const decodedHash = (file) => {
    const r = spawnSync(
      ffmpeg(),
      ["-v", "error", "-i", file, "-map", "0", "-f", "streamhash", "-hash", "sha256", "-"],
      {
        encoding: "utf8",
        windowsHide: true,
        maxBuffer: 16 << 20,
      },
    );
    return r.status === 0
      ? r.stdout.trim().split(/\r?\n/)
      : [`error: ${(r.stderr || "").trim().slice(-300)}`];
  };

  // -------------------------------------------------------------------------------------------------------------
  // A local MCP client: an outside agent on port 19787 (only while this run's app holds it), export and manage_exports only.

  const portHolder = () => {
    const r = spawnSync(
      "powershell",
      [
        "-NoProfile",
        "-Command",
        "(Get-NetTCPConnection -LocalPort 19787 -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1).OwningProcess",
      ],
      { encoding: "utf8", windowsHide: true },
    );
    const pid = Number((r.stdout || "").trim());
    return Number.isFinite(pid) && pid > 0 ? pid : null;
  };
  const mcpClient = async () => {
    let id = 0;
    let session = null;
    const post = async (body) => {
      const holder = portHolder();
      if (holder !== app.pid)
        throw new Error(
          `port 19787 is held by ${holder ?? "nobody"}, not this run's app (${app.pid}): nothing sent`,
        );
      const headers = {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      };
      if (session) headers["mcp-session-id"] = session;
      const res = await fetch(MCP_URL, { method: "POST", headers, body: JSON.stringify(body) });
      session = res.headers.get("mcp-session-id") ?? session;
      const text = (await res.text()).trim();
      if (!text) return null;
      if (text.startsWith("{")) return JSON.parse(text);
      const data = /^data: (.*)$/m.exec(text)?.[1];
      return data ? JSON.parse(data) : { unparsed: text.slice(0, 300) };
    };
    await post({
      jsonrpc: "2.0",
      id: ++id,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "qa-runaskqa", version: "1" },
      },
    });
    await post({ jsonrpc: "2.0", method: "notifications/initialized" }).catch(() => null);
    return {
      async call(name, args = {}) {
        if (!MCP_TOOLS.has(name))
          throw new Error(`refusing ${name}: this lane calls only export and manage_exports`);
        const t0 = performance.now();
        const reply = await post({
          jsonrpc: "2.0",
          id: ++id,
          method: "tools/call",
          params: { name, arguments: args },
        });
        const ms = Math.round(performance.now() - t0);
        const text = reply?.result?.content?.[0]?.text ?? "";
        let body;
        try {
          body = JSON.parse(text);
        } catch {
          body = { raw: text.slice(0, 400), error: reply?.error ?? null };
        }
        mine.mcp.push({ at: new Date().toISOString(), tool: name, args, ms, reply: body });
        return { body, ms };
      },
    };
  };
  const rowsOf = async (mcp) =>
    (await mcp.call("manage_exports", { action: "list" })).body?.exports ?? [];

  // -------------------------------------------------------------------------------------------------------------
  // The judges: a question comes up (the person away, or at the window), a question goes (the person still away).

  /** Wait for the question to come up, then judge it: up on the card or in the dialog, what the app said of its ask, and the
   *  shell's first flash. `expect` "flash" (the person away) or "none" (at the window). */
  const comesUp = async (
    id,
    label,
    {
      kind = "stall",
      away,
      sinceReal,
      sincePage,
      waitMs = (RULE_S + 150) * 1000,
      every = 1_000,
      expect = "flash",
    },
  ) => {
    const want = (x) => (kind === "long" ? x.askingLong && !x.asking : x.asking);
    const l = await waitLook(want, waitMs, every);
    const upAt =
      (await turnedAt((e) => (kind === "long" ? e.askingLong : e.asking), sinceReal)) ??
      l?.real ??
      Date.now();
    await sleep(Math.max(0, upAt + (expect === "none" ? FRONT_WATCH_MS : SETTLE_MS) - Date.now()));
    // The shell's times come from the test window's clock, which can run a timer tick (15.6 ms) behind the page's.
    const before = flashes(upAt - 3_000, upAt - 20);
    const since = flashes(upAt - 20);
    const said = await outcomes(sincePage);
    const r = {
      id,
      label,
      away,
      kind,
      questionUp: !!l,
      question: l?.card ?? l?.dialog ?? null,
      upAt: iso(upAt),
      flashingBefore: before.length,
      firstFlashAt: iso(since[0]?.t),
      firstFlashMs: since.length ? Math.max(0, since[0].t - upAt) : null,
      flashesSinceUp: since.length,
      outcomes: said,
      pageFocus: await focusBetween(upAt - 10_000, Date.now()),
      inputsDuring: inputsBetween(sinceReal ?? upAt - 10_000),
      strayReturn: strayReturn(said, sinceReal ?? upAt - 10_000),
    };
    mine.rows.push(r);
    if (expect === "none") {
      verdict(
        `${id} ${label}: the question is up, nothing is asked of the system and the taskbar does not flash`,
        !!l &&
          since.length === 0 &&
          (!said || (said.length > 0 && said.every((o) => o === "in_front"))),
        r,
      );
    } else {
      const ok =
        !!l &&
        since.length > 0 &&
        (before.length > 0 || r.firstFlashMs <= FIRST_FLASH_MS) &&
        (!said || said.some((o) => o === "requested" || o === "already_asked"));
      verdict(
        `${id} ${label}: the question is up, the app calls the person and the taskbar flashes${before.length ? " (it was flashing already)" : ` within ${FIRST_FLASH_MS / 1000} s`}`,
        ok,
        r,
        { straysAllowed: true, bug: away === "minimised" ? BUG_MINIMISED : BUG_FOCUS },
      );
      if (l && !before.length && r.firstFlashMs !== null)
        recordTime(
          "attention: export question up to the first taskbar flash (real app)",
          r.firstFlashMs,
        );
    }
    return { l, upAt, r };
  };

  /** Run `end` with the person still away; the question must go (`gone`, read from the page). Then `expect` "stop" (no
   *  flash after the grace while still away, the call taken back: "ended") or "goes on" (another wait still calls).
   *  `probe` says how the page's feed shows it gone (null: the question is not the export's own, e.g. a dialog closing). */
  const goes = async (
    id,
    label,
    end,
    gone,
    {
      expect = "stop",
      bug = null,
      goneWaitMs = 30_000,
      probe: feedGone = (e) => !e.asking && !e.askingLong,
    } = {},
  ) => {
    const flashingBefore = flashes(Date.now() - 3_000).length;
    const actedAt = Date.now();
    const sincePage = await pageNow();
    const sinceReal = await realNow();
    await end();
    const l = await waitLook(gone, goneWaitMs, 250);
    const goneAt = (feedGone ? await turnedAt(feedGone, sinceReal) : null) ?? l?.real ?? Date.now();
    await sleep(Math.max(0, goneAt + STOP_GRACE_MS + STOP_WATCH_MS + 300 - Date.now()));
    const focus = await focusState();
    const activated = win.events.filter(
      (e) => e.event === "activated" && e.hwnd === appHwnd && e.t >= actedAt,
    ).length;
    const watch = flashes(goneAt + STOP_GRACE_MS, goneAt + STOP_GRACE_MS + STOP_WATCH_MS);
    const last = flashes(actedAt - 3_000, goneAt + STOP_GRACE_MS + STOP_WATCH_MS).pop();
    const said = await outcomes(sincePage);
    const r = {
      id,
      label,
      questionGone: !!l,
      actedAt: iso(actedAt),
      goneAt: iso(goneAt),
      actionToGoneMs: Math.round(goneAt - actedAt),
      flashingBefore,
      lastFlashAt: iso(last?.t),
      lastFlashMsAfterGone: last ? Math.round(last.t - goneAt) : null,
      flashesInWatch: watch.length,
      stillAway: activated === 0 && focus.page !== true,
      focus,
      outcomes: said,
      pageFocus: await focusBetween(actedAt - 5_000, Date.now()),
      inputsDuring: inputsBetween(actedAt - 3_000),
      strayReturn: strayReturn(said, actedAt - 3_000),
    };
    mine.rows.push(r);
    // A bug outside this change is named only where it applies: the Export dialog still open when the flash is judged.
    const bugNow = typeof bug === "function" ? bug(await look().catch(() => null)) : bug;
    r.knownBug = bugNow;
    if (!flashingBefore) {
      // Nothing was flashing when the question went (the page had found the person at the window): there is no flash to
      // stop, so the row says nothing either way.
      report.checks.push({
        name: `${id} ${label}: not judged, nothing was flashing before`,
        ok: false,
        info: true,
        ...r,
      });
      console.log(`NOT JUDGED ${id} ${label}: nothing was flashing before ${JSON.stringify(r)}`);
      return r;
    }
    if (expect === "stop") {
      const ok =
        r.questionGone &&
        flashingBefore > 0 &&
        watch.length === 0 &&
        r.stillAway &&
        (!said || said.includes("ended"));
      const name = `${id} ${label}: it goes while the person is away, the call is taken back and the taskbar stops flashing`;
      if (bugNow) known(bugNow, name, ok, r);
      else verdict(name, ok, r);
      if (ok && last)
        recordTime(
          "attention: export question gone to the last taskbar flash (real app)",
          Math.max(0, last.t - goneAt),
        );
    } else {
      verdict(
        `${id} ${label}: it goes while the person is away; another wait still calls, so the taskbar goes on flashing`,
        r.questionGone && flashingBefore > 0 && watch.length > 0 && r.stillAway,
        r,
        { straysAllowed: true },
      );
    }
    return r;
  };

  /** One part: its failure is reported and the next part still runs. */
  const part = async (name, fn) => {
    if (!PARTS.has(name)) return;
    console.log(`--- runaskqa: ${name}`);
    try {
      await fn();
    } catch (e) {
      check(`runaskqa ${name}: the part ran to its end`, false, {
        error: String(e?.stack ?? e).slice(0, 800),
      });
      await shot(`error-runaskqa-${name}`);
    } finally {
      await keepRecord().catch(() => {});
    }
  };

  await installProbe();
  await keepRecord();
  await ensureClip();

  // -------------------------------------------------------------------------------------------------------------
  // finish: R2a, R6a. One clip; Keep waiting on the card; it moves again and finishes; the file is judged.
  await part("finish", async () => {
    const D = await exportNow("runaskqa finish.mp4");
    try {
      await behind();
      const sinceReal = await realNow();
      const sincePage = await pageNow();
      const stillAt = await standStill("finish");
      const up = await comesUp(
        "R2a",
        "the no-progress question of an export that will finish, behind another window",
        {
          away: "behind",
          sinceReal,
          sincePage,
        },
      );
      if (!up.l) throw new Error("the no-progress question never came");
      recordTime(
        "export: encoder stood still to the no-progress question (real app)",
        up.upAt - stillAt,
      );
      await goes(
        "R2a",
        "Keep waiting on the card",
        () => press("Keep waiting on the card", buttonIn(`${CARD} ${STALL_Q}`, "Keep waiting")),
        (x) => !x.asking && !x.card,
      );
      moveAgain("finish");
      const ended = await waitEnd(D.jobId, 10 * 60_000);
      const delivered = existsSync(D.file);
      const facts = delivered
        ? {
            probe: probe(D.file),
            sha256: await sha256(D.file),
            decoded: decodedHash(D.file),
            decodes: decodesCleanly(D.file),
          }
        : null;
      mine.files.finish = { file: D.file, record: ended, ...facts };
      check(
        "R6a an export that asked and was told Keep waiting finishes: its file is delivered, whole, and decodes without an error",
        ended?.state === "done" &&
          delivered &&
          facts?.decodes.ok &&
          facts.probe.video &&
          facts.probe.audio,
        { record: ended, probe: facts?.probe, decodes: facts?.decodes },
      );
      if (REF && delivered) {
        const theirs = existsSync(REF)
          ? { file: REF, probe: probe(REF), sha256: await sha256(REF), decoded: decodedHash(REF) }
          : null;
        mine.files.reference = theirs ?? { file: REF, missing: true };
        const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
        const shape = (p) => ({
          duration: p.duration,
          video: p.video,
          audio: p.audio,
          streams: p.streams,
        });
        check(
          "R6a its file equals the other build's file of the same timeline: the same streams and length, every decoded frame the same",
          !!theirs &&
            same(shape(theirs.probe), shape(facts.probe)) &&
            same(theirs.decoded, facts.decoded),
          {
            ours: { probe: facts.probe, decoded: facts.decoded, sha256: facts.sha256 },
            theirs,
            bytesIdentical: theirs?.sha256 === facts.sha256,
          },
        );
      } else
        note(
          `R6a: no reference given (--runaskqa-ref): this run's file is a reference for the other build (${D.file})`,
        );
    } finally {
      await stopExport(D.jobId);
      await toFront();
    }
  });

  // -------------------------------------------------------------------------------------------------------------
  // clock: R3a, R3c, R3b. Four hours on the page's fake clock, the encoder held (the no-progress switch off meanwhile, so
  // only the four-hour question can ask); then the no-progress question takes its place; then it finishes by itself.
  await part("clock", async () => {
    await toFront();
    // The export made on the fake clock teaches the time estimate a pace sixty times too slow ("from earlier exports on
    // this PC", kept in this run's own web view storage: store/exportJob.ts CALIBRATION_KEY): what it knew before is put
    // back after, or every later export of this run asks "This export will take many hours" first.
    const calibration = await d.eval(`localStorage.getItem('${CALIBRATION_KEY}')`);
    note(
      `clock: ${await d.eval(`(() => {
        if (window.__qaClock) return 'already in';
        const realNow = Date.now.bind(Date);
        const realSetInterval = window.setInterval.bind(window);
        const clock = { rate: ${CLOCK_RATE}, base: realNow(), realBase: realNow(), fastTicks: 0 };
        clock.now = () => clock.base + (realNow() - clock.realBase) * clock.rate;
        window.__qaClock = clock;
        Date.now = () => clock.now();
        window.setInterval = function (fn, ms, ...rest) {
          if (ms === 5000 && /\\/src\\/timeline\\/exportQueue\\.ts/.test(new Error().stack ?? '')) {
            clock.fastTicks++;
            return realSetInterval(fn, ${FAST_TICK_MS}, ...rest);
          }
          return realSetInterval(fn, ms, ...rest);
        };
        return 'in: the page clock runs ' + clock.rate + ' times faster';
      })()`)}`,
    );
    note(
      `clock: the no-progress question is ${(await setSwitch(false)) ? "on" : "off"} while the encoder is held`,
    );
    let E = null;
    try {
      E = await exportNow("runaskqa four hours.mp4");
      await standStill("clock");
      await behind();
      const sinceReal = await realNow();
      const sincePage = await pageNow();
      const t0 = Date.now();
      const up = await comesUp(
        "R3a",
        "the four-hour question (page clock 60 times faster), behind another window",
        {
          kind: "long",
          away: "behind",
          sinceReal,
          sincePage,
          waitMs: 9 * 60_000,
          every: 2_000,
        },
      );
      if (!up.l) throw new Error("the four-hour question never came");
      recordTime(
        "export: four hours on the page clock to the question (real app, fake clock)",
        up.upAt - t0,
      );

      // R3c: the switch on again; the encoder still stands: the no-progress question takes the four-hour one's place.
      const swapPage = await pageNow();
      const swapReal = await realNow();
      note(`clock: the no-progress question is ${(await setSwitch(true)) ? "on" : "off"} again`);
      const swapped = await waitLook((x) => x.asking && !x.askingLong, 60_000, 250);
      const swapAt =
        (await turnedAt((e) => e.asking && !e.askingLong, swapReal)) ?? swapped?.real ?? Date.now();
      await sleep(Math.max(0, swapAt + 6_000 - Date.now()));
      const around = flashes(swapAt - 4_000, swapAt + 6_000);
      const gaps = around.slice(1).map((e, i) => e.t - around[i].t);
      const said = await outcomes(swapPage);
      const r3c = {
        id: "R3c",
        label: "the four-hour question makes way for the no-progress one",
        swapAt: iso(swapAt),
        question: swapped?.card ?? null,
        flashesAroundMs: around.map((e) => Math.round(e.t - swapAt)),
        longestGapMs: gaps.length ? Math.max(...gaps) : null,
        outcomes: said,
        pageFocus: await focusBetween(swapAt - 5_000, Date.now()),
      };
      mine.rows.push(r3c);
      check(
        "R3c the four-hour question makes way for the no-progress one: one question up, and the taskbar goes on flashing (no gap over 3 s)",
        !!swapped &&
          flashes(swapAt + 1_000, swapAt + 6_000).length >= 2 &&
          (r3c.longestGapMs ?? 0) < 3_000,
        r3c,
      );
      check(
        "R3c the four-hour question's own call ends as it makes way, and the no-progress question calls anew",
        !said || (said.indexOf("ended") >= 0 && said.indexOf("requested") > said.indexOf("ended")),
        r3c,
      );

      // It moves again: the no-progress question goes, the four-hour one comes back and calls.
      const backReal = await realNow();
      const backPage = await pageNow();
      moveAgain("clock");
      const back = await comesUp(
        "R3c",
        "the four-hour question comes back once the export moves again",
        {
          kind: "long",
          away: "behind",
          sinceReal: backReal,
          sincePage: backPage,
          waitMs: 60_000,
          every: 250,
        },
      );
      if (!back.l) throw new Error("the four-hour question did not come back");

      // R3b: the export finishes by itself while the four-hour question is up.
      await goes(
        "R3b",
        "the export ends (it finishes by itself) while the four-hour question is up",
        async () => {},
        (x) => !x.askingLong && !x.asking,
        { goneWaitMs: 8 * 60_000 },
      );
      const ended = await waitEnd(E.jobId, 5 * 60_000);
      check(
        "R3b the four-hour export was never stopped by the app: it finished",
        ended?.state === "done",
        { record: ended },
      );
    } finally {
      await setSwitch(true).catch(() => {});
      await stopExport(E?.jobId);
      // The record of this part's asks (timed on the fake clock) is kept before the reload wipes it.
      await keepRecord().catch(() => {});
      mine.clockFocus = await focusBetween(0, Date.now() + 60_000);
      note(
        `clock: the time estimate's history put back as it was: ${await d.eval(`(() => { const v = ${JSON.stringify(calibration)}; if (v === null) localStorage.removeItem('${CALIBRATION_KEY}'); else localStorage.setItem('${CALIBRATION_KEY}', v); return localStorage.getItem('${CALIBRATION_KEY}') === v; })()`)}`,
      );
      // The fake clock goes with a reload of the page.
      await d.eval("location.reload()").catch(() => {});
      await sleep(2_000);
      await d.waitFor("!!window.__artdaddyTest?.editor", 120_000);
      await d.waitFor("!!document.querySelector('[data-track-id]')", 60_000);
      note(
        `clock: after the reload the page clock is real: ${await d.eval(`!window.__qaClock && Math.abs(Date.now() - ${Date.now()}) < 60000`)}`,
      );
      await installProbe();
      if (E && existsSync(E.file)) rmSync(E.file, { force: true });
      await toFront();
    }
  });

  if (["card", "min", "dialog", "two"].some((p) => PARTS.has(p))) await longTimeline();

  // -------------------------------------------------------------------------------------------------------------
  // card: R1a, R1b, R2a, R4, R6b, R2d.
  await part("card", async () => {
    let mcp = null;
    const A = await exportNow("runaskqa card.mp4");
    try {
      // R1a: behind another window; it moves again.
      await behind();
      let sinceReal = await realNow();
      let sincePage = await pageNow();
      let stillAt = await standStill("card R1a");
      let up = await comesUp("R1a", "the no-progress question, behind another window", {
        away: "behind",
        sinceReal,
        sincePage,
      });
      if (!up.l) throw new Error("the no-progress question never came");
      recordTime(
        "export: encoder stood still to the no-progress question (real app)",
        up.upAt - stillAt,
      );
      let resumedAt = 0;
      const r1a = await goes(
        "R1a",
        "the export moves again (behind another window)",
        async () => {
          resumedAt = Date.now();
          moveAgain("card R1a");
        },
        (x) => !x.asking && !x.card,
      );
      recordTime(
        "export: encoder resumed to the no-progress question gone (real app)",
        Date.parse(r1a.goneAt) - resumedAt,
      );

      // R1b runs in its own part (min), below.

      // R2a (second witness) and R4: Keep waiting on the card; it still stands; the question comes back after a whole
      // interval more and calls once.
      await toFront();
      await behind();
      sinceReal = await realNow();
      sincePage = await pageNow();
      stillAt = await standStill("card R4");
      up = await comesUp(
        "R4",
        "the no-progress question, behind another window (before Keep waiting)",
        { away: "behind", sinceReal, sincePage },
      );
      if (!up.l) throw new Error("the no-progress question never came");
      await goes(
        "R2a",
        "Keep waiting on the card (the export still stands)",
        () => press("Keep waiting on the card", buttonIn(`${CARD} ${STALL_Q}`, "Keep waiting")),
        (x) => !x.asking && !x.card,
      );
      const keptAt = Date.now();
      const keptPage = await pageNow();
      const keptReal = await realNow();
      const again = await comesUp(
        "R4",
        "the question comes back after another interval with no progress",
        {
          away: "behind",
          sinceReal: keptReal,
          sincePage: keptPage,
        },
      );
      if (!again.l) throw new Error("the question did not come back");
      const asks = (again.r.outcomes ?? []).filter((o) => o !== "ended" && o !== "withdrawn");
      check(
        "R4 the question that comes back calls for attention once: one ask (requested, or already asked while another wait still held the call)",
        !hasRecord || asks.length === 1,
        {
          outcomes: again.r.outcomes,
          asks,
          sinceKeepWaitingS: Math.round((again.upAt - keptAt) / 1000),
        },
      );

      // R6b: left unanswered, the export is not stopped by anything.
      await sleep(60_000);
      mcp = await mcpClient();
      const rec = await recordOf(A.jobId);
      const encs = encoders("list");
      const l = await look();
      const listed = (await rowsOf(mcp)).find((x) => x.job_id === A.jobId) ?? null;
      check(
        "R6b nothing stops an export by itself: several minutes with no progress and the question unanswered, and it still runs",
        rec?.state === "running" && encs.length > 0 && l.asking,
        {
          record: rec,
          encoders: encs,
          stillStandingS: Math.round((Date.now() - stillAt) / 1000),
          card: l.card,
        },
      );
      check(
        "R2d an outside agent reads the question in manage_exports list (waiting for the person's answer)",
        /^Waiting for your answer: no progress for \d+ min\./.test(listed?.note ?? ""),
        { row: listed },
      );

      // R2d: a cancel through MCP.
      await goes(
        "R2d",
        "a cancel through MCP (manage_exports cancel, from an outside agent)",
        async () =>
          note(
            `card R2d: manage_exports cancel answered ${JSON.stringify((await mcp.call("manage_exports", { action: "cancel", job_id: A.jobId })).body)}`,
          ),
        (x) => !x.asking && !x.card,
      );
      const ended = await waitEnd(A.jobId, 60_000);
      check(
        "R2d the cancel ended the export: cancelled, no file and no partial left",
        ended?.state === "cancelled" && !existsSync(A.file) && partialsIn(out).length === 0,
        {
          record: ended,
          partials: partialsIn(out),
        },
      );
    } finally {
      await stopExport(A.jobId);
      await toFront();
    }
  });

  // -------------------------------------------------------------------------------------------------------------
  // min: R1b. The person leaves the app minimised and goes on in another window (that window has the front, the app stays
  // minimised); the export stands still, asks, then moves again. Minimised from another process with nothing activated
  // after it, Windows can leave the minimised window active, which no person's minimise does: so the other window takes
  // the front, and the app must still be minimised.
  await part("min", async () => {
    const M = await exportNow("runaskqa minimised.mp4");
    try {
      // Minimised the way its title bar's button does it (the window's own SC_MINIMIZE), then the person goes on in
      // another window; the app stays minimised. What the page and the window then say is kept: a window that still says
      // it is focused will make the question ask "in front" (BUG_MINIMISED).
      await toFront();
      note(`min R1b: minimised by its own minimise command: ${minimiseByButton()}`);
      await win.command("front", "front");
      await sleep(1_500);
      const f = await focusState();
      mine.minimisedFocus = { iconic: iconic(), focus: f, foreground: await foreground() };
      note(`min R1b: after another window took the front: ${JSON.stringify(mine.minimisedFocus)}`);
      if (!mine.minimisedFocus.iconic) throw new Error("the app did not stay minimised");
      const sinceReal = await realNow();
      const sincePage = await pageNow();
      const stillAt = await standStill("min R1b");
      const up = await comesUp(
        "R1b",
        "the no-progress question, the window minimised (another window in front)",
        {
          away: "minimised",
          sinceReal,
          sincePage,
        },
      );
      if (!up.l) throw new Error("the no-progress question never came while minimised");
      recordTime(
        "export: encoder stood still to the no-progress question (real app)",
        up.upAt - stillAt,
      );
      let resumedAt = 0;
      const r1b = await goes(
        "R1b",
        "the export moves again (minimised)",
        async () => {
          resumedAt = Date.now();
          moveAgain("min R1b");
        },
        (x) => !x.asking && !x.card,
      );
      note(`min R1b: still minimised when judged: ${iconic()}`);
      recordTime(
        "export: encoder resumed to the no-progress question gone (real app)",
        Date.parse(r1b.goneAt) - resumedAt,
      );
    } finally {
      await stopExport(M.jobId);
      await toFront();
    }
  });

  // -------------------------------------------------------------------------------------------------------------
  // dialog: R2b, R1c, R2c. The Export dialog left open; once it closes the flash must stop.
  await part("dialog", async () => {
    const B = await exportNow("runaskqa dialog.mp4", { keepDialog: true });
    try {
      // R2b: Keep waiting in the Export dialog.
      await behind();
      let sinceReal = await realNow();
      let sincePage = await pageNow();
      await standStill("dialog R2b");
      let up = await comesUp(
        "R2b",
        "the no-progress question, the Export dialog left open, behind another window",
        {
          away: "behind",
          sinceReal,
          sincePage,
        },
      );
      if (!up.l) throw new Error("the no-progress question never came");
      check("R2b the Export dialog shows the question too", !!up.l.dialog, {
        dialog: up.l.dialog,
        card: up.l.card,
      });
      await goes(
        "R2b",
        "Keep waiting in the Export dialog (the dialog stays open)",
        () => press("Keep waiting in the dialog", buttonIn(`${DIALOG} ${STALL_Q}`, "Keep waiting")),
        (x) => !x.asking && !x.dialog && !x.card,
        { bug: whileDialogOpen },
      );
      await goes(
        "R2b",
        "then the Export dialog is put away (Hide)",
        () => press("Hide", buttonIn(DIALOG, "Hide")),
        (x) => !x.dialogOpen,
        {
          probe: null,
        },
      );

      // R1c: the dialog open again; the question comes back (a whole interval after Keep waiting); the export moves again.
      await openDialogAgain();
      await behind();
      sinceReal = await realNow();
      sincePage = await pageNow();
      up = await comesUp(
        "R1c",
        "the question comes back, the Export dialog open, behind another window",
        { away: "behind", sinceReal, sincePage },
      );
      if (!up.l) throw new Error("the question did not come back");
      await goes(
        "R1c",
        "the export moves again, the Export dialog left open",
        async () => moveAgain("dialog R1c"),
        (x) => !x.asking && !x.dialog,
        {
          bug: whileDialogOpen,
        },
      );
      await goes(
        "R1c",
        "then the Export dialog is put away (Hide)",
        () => press("Hide", buttonIn(DIALOG, "Hide")),
        (x) => !x.dialogOpen,
        {
          probe: null,
        },
      );

      // R2c: a cancel from the queue (its x in the Export dialog).
      await openDialogAgain();
      await behind();
      sinceReal = await realNow();
      sincePage = await pageNow();
      await standStill("dialog R2c");
      up = await comesUp(
        "R2c",
        "the no-progress question, the Export dialog open, behind another window",
        { away: "behind", sinceReal, sincePage },
      );
      if (!up.l) throw new Error("the no-progress question never came");
      await goes(
        "R2c",
        "a cancel from the queue (its x in the Export dialog)",
        () =>
          press(
            "the queue's cancel",
            `document.querySelector('${DIALOG} section[aria-label="export queue"] button[aria-label^="cancel "]')`,
          ),
        (x) => !x.asking && !x.dialog,
        { bug: whileDialogOpen },
      );
      const ended = await waitEnd(B.jobId, 60_000);
      check("R2c the queue's cancel ended the export", ended?.state === "cancelled", {
        record: ended,
      });
      if ((await look()).dialogOpen)
        await goes(
          "R2c",
          "then the Export dialog is closed (Close)",
          async () => {
            await d.waitFor(`!!(${buttonIn(DIALOG, "Close")})`, 15_000);
            await press("Close", buttonIn(DIALOG, "Close"));
          },
          (x) => !x.dialogOpen,
          { probe: null },
        );
      else note("dialog R2c: the Export dialog closed by itself after the cancel");
    } finally {
      await stopExport(B.jobId);
      await toFront();
      if ((await dialogState(d)).open) await d.key("Escape");
    }
  });

  // -------------------------------------------------------------------------------------------------------------
  // two: R7, R2e, R5a, R5b.
  await part("two", async () => {
    const mcp = await mcpClient();
    const C = await exportNow("runaskqa two.mp4");
    const asked = [];
    /** An export an outside agent asks for over MCP, stopped at its confirm question (free memory reads short meanwhile). */
    const mcpExportThatAsks = async (label) => {
      const undo = await pcSays(d, SHORT);
      try {
        const { body, ms } = await mcp.call("export", {
          output_path: path.join(out, `runaskqa two ${label}.mp4`),
        });
        if (body?.job_id) asked.push(body.job_id);
        const q = await waitLook((x) => !!x.confirm, 30_000, 250);
        recordTime(
          "mcp: export call answered while another export waits on the person (real app)",
          ms,
        );
        check(
          `R5 ${label}: the outside agent's export is answered at once and waits for the person's confirmation in the app`,
          !!body?.job_id && /^Waiting for your confirmation/.test(body?.note ?? "") && !!q,
          { reply: body, ms, question: q?.confirm ?? null },
        );
        return body?.job_id ?? null;
      } finally {
        await undo();
      }
    };
    try {
      // R7: the person at the window when the question comes.
      await toFront();
      await sleep(1_000);
      const sinceReal = await realNow();
      const sincePage = await pageNow();
      await standStill("two R7");
      const front = await comesUp(
        "R7",
        "the no-progress question while the person is at the window (in front, focused)",
        {
          away: "front",
          sinceReal,
          sincePage,
          expect: "none",
        },
      );
      if (!front.l) throw new Error("the no-progress question never came");
      note(`two R7: focus while it was up: ${JSON.stringify(await focusState())}`);

      // The person turns away with the question up: nothing new asks (it was asked in front).
      const leftAt = Date.now();
      await behind();
      await sleep(5_000);
      note(
        `two: after leaving with the question up, ${flashes(leftAt).length} flash(es) in 5 s (it was asked in front)`,
      );

      // R2e (on): the switch off and on: the question goes, then comes back at once (no new interval) and calls.
      note(`two R2e: the question is ${(await setSwitch(false)) ? "on" : "off"}`);
      const off = await waitLook((x) => !x.asking && !x.card, 30_000, 250);
      check("R2e the switch turned off: the question goes at the watch's next tick", !!off, {});
      let r = await realNow();
      let p = await pageNow();
      note(`two R2e: the question is ${(await setSwitch(true)) ? "on" : "off"} again`);
      let up = await comesUp(
        "R2e",
        "the switch on again: the question comes back at once and calls",
        {
          away: "behind",
          sinceReal: r,
          sincePage: p,
          waitMs: 30_000,
          every: 250,
        },
      );
      if (!up.l) throw new Error("the question did not come back with the switch");

      // R5: the outside agent's export asks its confirm question while this export's question flashes. Each confirm that
      // comes up is judged (the taskbar must go on flashing: one call for both); when the app takes its call back by
      // itself as it asks (BUG_FOCUS), that confirm is withdrawn over MCP, this export's question is asked again (the
      // switch off and on: it comes back at once) and the confirm is asked for again, up to three times.
      /** This export's question up again with a call of its own: the switch off and on (no new interval is needed). */
      const askAgain = async (id, label) => {
        await setSwitch(false);
        await waitLook((x) => !x.asking && !x.card, 30_000, 250);
        const sr = await realNow();
        const sp = await pageNow();
        await setSwitch(true);
        const again = await comesUp(id, label, {
          away: "behind",
          sinceReal: sr,
          sincePage: sp,
          waitMs: 30_000,
          every: 250,
        });
        if (!again.l) throw new Error("the question did not come back with the switch");
        return again;
      };
      /** The outside agent's export, stopped at its confirm question while this export's question flashes: judged as it
       *  comes up. Returns its job id and whether the app took its call back by itself as it asked. */
      const confirmComesUp = async (id, label) => {
        const sincePage = await pageNow();
        const from = Date.now();
        const jobId = await mcpExportThatAsks(label);
        const q = await waitLook((x) => !!x.confirm, 30_000, 250);
        const shownAt = q?.real ?? Date.now();
        await sleep(Math.max(0, shownAt + 4_000 - Date.now()));
        const said = await outcomes(sincePage);
        const r = {
          id,
          label: `the outside agent's confirm question comes up while this export's question flashes ${label}`,
          shownAt: iso(shownAt),
          flashesAfterShown: flashes(shownAt + 500, shownAt + 4_000).length,
          outcomes: said,
          inputsDuring: inputsBetween(from),
          strayReturn: strayReturn(said, from),
          pageFocus: await focusBetween(from - 5_000, Date.now()),
        };
        mine.rows.push(r);
        verdict(
          `${id} ${r.label}: both questions are up and the taskbar goes on flashing`,
          !!q && (await look()).asking && r.flashesAfterShown >= 2 && !r.strayReturn,
          r,
          { straysAllowed: true },
        );
        return { jobId, stray: r.strayReturn || r.flashesAfterShown < 2 };
      };
      /** Up to three confirms, until one comes up with the call going on; a confirm withdrawn on the way is cancelled. */
      const cleanConfirm = async (id, label) => {
        for (let attempt = 1; attempt <= 3; attempt++) {
          const c = await confirmComesUp(id, `(${label}, try ${attempt})`);
          if (c.jobId && !c.stray) return c.jobId;
          note(
            `two ${id}: the flash did not go on as the confirm question came up (try ${attempt}); that export is withdrawn and this export's question asked again`,
          );
          if (c.jobId) await mcp.call("manage_exports", { action: "cancel", job_id: c.jobId });
          await waitLook((x) => !x.confirm, 30_000, 250);
          await askAgain(id, `this export's question asked again (before try ${attempt + 1})`);
        }
        return null;
      };

      // R5a: the confirm question is answered first (cancelled over MCP); this export's question keeps the call.
      const b1 = await cleanConfirm("R5a", "mcp 1");
      if (b1) {
        const rows1 = await rowsOf(mcp);
        check(
          "R5a both questions are up and listed: this export waits for an answer, the outside agent's for its confirmation",
          /^Waiting for your answer/.test(rows1.find((x) => x.job_id === C.jobId)?.note ?? "") &&
            rows1.find((x) => x.job_id === b1)?.state === "awaiting_confirmation" &&
            (await look()).asking,
          {
            rows: rows1.map((x) => ({
              job_id: x.job_id,
              state: x.state,
              note: (x.note ?? "").slice(0, 90),
            })),
          },
        );
        await goes(
          "R5a",
          "the outside agent's confirm question answered first (manage_exports cancel)",
          async () =>
            note(
              `two R5a: cancel answered ${JSON.stringify((await mcp.call("manage_exports", { action: "cancel", job_id: b1 })).body)}`,
            ),
          (x) => !x.confirm,
          { expect: "goes on", probe: null },
        );
        const after5a = await look();
        check(
          "R5a the answer did not clear the other question: this export's question is still up",
          after5a.asking && !!after5a.card,
          { card: after5a.card },
        );
        // R2e (off): the switch off: this question goes, nothing else waits, the flash stops.
        await goes(
          "R2e",
          "the switch turned off (stall_stop) while the question is up",
          () => setSwitch(false),
          (x) => !x.asking && !x.card,
        );
      } else
        note(
          "two R5a: not judged: the flash stopped by itself as each of three confirm questions came up",
        );

      // R5b: this export's question again; the confirm question comes up; this export moves again first.
      await askAgain("R5b", "the switch on again: the question comes back and calls");
      const b2 = await cleanConfirm("R5b", "mcp 2");
      if (b2) {
        await goes(
          "R5b",
          "this export moves again while the outside agent's confirm question is up",
          async () => moveAgain("two R5b"),
          (x) => !x.asking && !x.card,
          { expect: "goes on" },
        );
        const rows2 = await rowsOf(mcp);
        check(
          "R5b the answer did not clear the other question: the confirm question is still up and listed as awaiting confirmation",
          !!(await look()).confirm &&
            rows2.find((x) => x.job_id === b2)?.state === "awaiting_confirmation",
          { row: rows2.find((x) => x.job_id === b2) ?? null },
        );
        await goes(
          "R5b",
          "then the outside agent's confirm question is answered (manage_exports cancel)",
          async () =>
            note(
              `two R5b: cancel answered ${JSON.stringify((await mcp.call("manage_exports", { action: "cancel", job_id: b2 })).body)}`,
            ),
          (x) => !x.confirm,
          { probe: null },
        );
      } else
        note(
          "two R5b: not judged: the flash stopped by itself as each of three confirm questions came up",
        );
    } finally {
      await setSwitch(true).catch(() => {});
      for (const id of asked)
        await mcp.call("manage_exports", { action: "cancel", job_id: id }).catch(() => {});
      await stopExport(C.jobId);
      await toFront();
    }
  });

  // -------------------------------------------------------------------------------------------------------------
  const pad = (s, n) =>
    String(s ?? "")
      .padEnd(n)
      .slice(0, n);
  console.log("runaskqa rows (times are the shell's own, UTC):");
  for (const r of mine.rows)
    console.log(
      `  ${pad(r.id, 4)} ${pad(r.label, 70)} ${
        r.upAt
          ? `up ${r.upAt.slice(11, 23)} first flash ${r.firstFlashAt?.slice(11, 23) ?? "-"} (+${r.firstFlashMs ?? "-"} ms) flashes ${r.flashesSinceUp}`
          : r.goneAt
            ? `gone ${r.goneAt.slice(11, 23)} last flash ${r.lastFlashAt?.slice(11, 23) ?? "-"} (${r.lastFlashMsAfterGone ?? "-"} ms) after +${STOP_GRACE_MS} ms: ${r.flashesInWatch}`
            : JSON.stringify(r).slice(0, 120)
      }`,
    );
  note(
    `runaskqa: ${inputs.length} input(s) of a person at the PC during the group${inputs.length ? `: ${inputs.map(iso).join(", ")}` : ""}`,
  );
  stopWatcher();
}
