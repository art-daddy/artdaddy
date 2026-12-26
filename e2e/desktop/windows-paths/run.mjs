// The Windows path fixes (art-daddy/backlog#435, #752) and starting ArtDaddy again (#436) on the real app, as a person
// meets them: File > Export Project Bundle through its Save dialog (typed, without an extension, over a file, cancelled,
// a Unicode folder, the suggested name, a drive's root, a share), the agent's bundle, File > Export Video's Save As and
// the folder it opens in, the queue's rows, File > Save Project As, the saved-to line after a reload mid-export, and a
// second start while the window is minimized behind another window or with a Save dialog open. Windows only. Nothing
// reaches a real server or costs money.
//
//   node --experimental-websocket e2e/desktop/windows-paths/run.mjs
//
// With ARTDADDY_APP_BINARY set (the qa-win1 lane: the timing identity's build, its page and stand-in already served)
// that build is driven; without it the lane builds the shell and serves the page itself (export/app.mjs).
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { unzipSync } from "fflate";

const staged = process.env.ARTDADDY_APP_BINARY || null;
Object.assign(
  process.env,
  staged
    ? {
        ARTDADDY_QA_EXPORT_EXE: staged,
        ARTDADDY_QA_EXPORT_IDENTIFIER: "com.artdaddy.qa.timing",
        ARTDADDY_QA_EXPORT_LINK_SCHEME: "artdaddy-qa-timing",
      }
    : { ARTDADDY_QA_EXPORT_WINDOW_TITLE: "ArtDaddy QA (test): windows paths" },
);

const { App, buildShell, clearJournal, exePath, root, startPage } = await import("../export/app.mjs");
const {
  dialogState,
  exportProcesses,
  newProject,
  openExportDialog,
  openMenu,
  place,
  pressInDialog,
  projectDir,
  removeProjects,
  savedTimeline,
  waitForEnd,
} = await import("../export/journey.mjs");
const { busyClip, colourClip, probe, sha256 } = await import("../export/media.mjs");
const { record } = await import("../../lib/timing.mjs");

const RUN = process.env.QA_RUN_DIR
  ? path.join(process.env.QA_RUN_DIR, "windows-paths")
  : path.join(root, "test-results", "windows-paths", new Date().toISOString().replace(/[:.]/g, "-"));
mkdirSync(RUN, { recursive: true });
const dir = (name) => {
  const p = path.join(RUN, name);
  mkdirSync(p, { recursive: true });
  return p;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const TOAST = "div.fixed.bottom-9";
const BUNDLE = "Export Project Bundle (.zip)…";
// The bundle's suggested name (the project's, with brand.ts PACKAGE_EXT); Windows may hide its .zip in the box.
const SUGGESTED = "sweep_qa-export paths.artdaddy.zip";
const HOME_PLACES = [path.join(os.homedir(), "Documents"), path.join(os.homedir(), "Downloads")];

const results = [];
function report(id, name, status, detail = "") {
  results.push({ id, name, status, detail });
  console.log(`${status} ${id} ${name}${detail ? ` :: ${detail}` : ""}`);
  writeFileSync(path.join(RUN, "results.json"), JSON.stringify(results, null, 2));
}
const check = (id, name, ok, detail) => report(id, name, ok ? "PASS" : "FAIL", detail);

const app = new App(RUN);

/** Answer the app's native dialog without blocking this process (export/journey.mjs saveAsAsync says why). */
function answer(args) {
  return new Promise((resolve) => {
    const script = path.join(root, "e2e", "desktop", "export", "nativeDialog.ps1");
    const child = spawn(
      "powershell",
      ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", script, "-ProcessId", String(app.pid), ...args],
      { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] },
    );
    let out = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (b) => (out += b));
    child.stderr.on("data", (b) => (out += b));
    child.on("error", (e) => resolve({ ok: false, reason: e.message }));
    child.on("close", () => {
      const line = out.trim().split(/\r?\n/).pop() ?? "";
      try {
        resolve(JSON.parse(line));
      } catch {
        resolve({ ok: false, reason: out.slice(0, 500) });
      }
    });
  });
}
const saveDialog = (title, ...rest) => answer(["-Kind", "save", "-Title", title, "-TimeoutMs", "90000", ...rest]);

async function shot(name) {
  try {
    await (await app.alive()).screenshot(path.join(RUN, `${name}.png`));
  } catch (e) {
    console.log(`(no screenshot ${name}: ${e.message})`);
  }
}

async function scenario(id, name, fn) {
  const t0 = performance.now();
  try {
    await fn(await app.alive());
  } catch (e) {
    check(id, name, false, `threw: ${String(e.message).slice(0, 600)}`);
    await answer(["-Kind", "sweep"]);
    await shot(`fail-${id}`);
  }
  console.log(`(${id}: ${Math.round((performance.now() - t0) / 1000)} s)`);
}

const toastNow = (d) => d.eval(`document.querySelector('${TOAST}')?.innerText?.trim() ?? null`);
const noToast = (d) => d.waitFor(`!document.querySelector('${TOAST}')`, 15_000);

/** The toast that says how a save ended (it goes away by itself after a few seconds). */
async function endToast(d, pattern, dialog) {
  let answered = false;
  dialog.then(() => (answered = true));
  const end = Date.now() + 150_000;
  let after = Infinity;
  while (Date.now() < Math.min(end, after)) {
    const text = await toastNow(d);
    if (text && pattern.test(text)) return text;
    if (answered && after === Infinity) after = Date.now() + 8_000;
    await sleep(100);
  }
  return null;
}

async function bundle(d, file, { overwrite = false, cancel = false } = {}) {
  await noToast(d);
  await openMenu(d, "File", BUNDLE);
  const dialog = saveDialog(
    "Export project bundle",
    ...(cancel ? ["-Button", "Cancel"] : ["-Path", file]),
    ...(overwrite ? ["-Overwrite"] : []),
  );
  if (cancel) {
    const answered = await dialog;
    await sleep(1500);
    return { answered, toast: await toastNow(d) };
  }
  const toast = await endToast(d, /^(Saved|Export failed)/, dialog);
  return { answered: await dialog, toast };
}

const entries = (p) =>
  existsSync(p)
    ? readdirSync(p, { withFileTypes: true }).map((e) => (e.isDirectory() ? `${e.name}\\` : e.name)).sort()
    : [];
const newEntries = (p, before) => entries(p).filter((n) => !before.includes(n));
/** Remove any folder an export left, so each case stands alone. */
function dropFolders(p) {
  for (const n of entries(p).filter((x) => x.endsWith("\\"))) rmSync(path.join(p, n), { recursive: true, force: true });
}
/** Folders beside a file that carry its name without the last character (what #435 made). */
function strayFolders(at, found = []) {
  const list = readdirSync(at, { withFileTypes: true });
  const files = list.filter((e) => e.isFile()).map((e) => e.name);
  for (const e of list.filter((x) => x.isDirectory())) {
    const full = path.join(at, e.name);
    if (files.some((f) => f.slice(0, -1) === e.name)) found.push(full);
    strayFolders(full, found);
  }
  return found;
}

async function zipHolds(file, clip, source) {
  const zip = unzipSync(readFileSync(file));
  const names = Object.keys(zip).sort();
  const media = zip[`library/${clip.id}.mp4`];
  const same = !!media && createHash("sha256").update(media).digest("hex") === (await sha256(source));
  const need = ["internals/project.json", "internals/timeline.json", "internals/library.json"];
  return { ok: need.every((n) => names.includes(n)) && same, names: names.join(",") };
}

/** File > Import Media (links the file), answered without blocking this process. */
async function link(d, project, file) {
  const library = path.join(project.dir, "internals", "library.json");
  const read = () => {
    try {
      return JSON.parse(readFileSync(library, "utf8")).clips ?? [];
    } catch {
      return [];
    }
  };
  const before = read().length;
  await openMenu(d, "File", "Import Media…");
  const answered = await saveDialog("Link media*", "-Path", file);
  if (!answered.ok) throw new Error(`Import Media: ${answered.reason}`);
  const end = Date.now() + 120_000;
  while (read().length <= before) {
    if (Date.now() > end) throw new Error(`${path.basename(file)} never reached the library`);
    await sleep(300);
  }
  return read().at(-1);
}

async function exportVideo(d, typed) {
  await openExportDialog(d);
  await pressInDialog(d, "Export");
  const answered = await saveDialog("Export video", "-Path", typed);
  if (!answered.ok) throw new Error(`Save As: ${answered.reason}`);
  return { answered, end: await waitForEnd(d, { ms: 600_000 }) };
}
const closeExport = async (d) => {
  await pressInDialog(d, "Close").catch(() => d.key("Escape"));
  await sleep(600);
};
const queueTitles = (d) =>
  d.eval(`[...document.querySelectorAll('section[aria-label="export queue"] li[title]')].map((li) => li.getAttribute('title').split('\\n')[0])`);
const windowsPath = (s) => /^[A-Za-z]:\\/.test(s) && !s.includes("/");

function holdProcess(pid, still) {
  const fn = still ? "NtSuspendProcess" : "NtResumeProcess";
  const script = `Add-Type -Namespace QaPaths -Name Nt -MemberDefinition '[DllImport("ntdll.dll")] public static extern int ${fn}(System.IntPtr process);'; [QaPaths.Nt]::${fn}([System.Diagnostics.Process]::GetProcessById(${Number(pid)}).Handle)`;
  return new Promise((resolve) => spawn("powershell", ["-NoProfile", "-Command", script], { windowsHide: true }).on("close", resolve));
}

// ── window state (as e2e/desktop/secondLaunch.mjs reads it) ──
const WIN32 = `$ProgressPreference = 'SilentlyContinue'
Add-Type -Namespace QaW -Name Win -MemberDefinition @'
[DllImport("user32.dll")] public static extern bool IsIconic(System.IntPtr h);
[DllImport("user32.dll")] public static extern bool IsWindowVisible(System.IntPtr h);
[DllImport("user32.dll")] public static extern System.IntPtr GetForegroundWindow();
[DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(System.IntPtr h, out uint pid);
[DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern System.IntPtr FindWindowW(string cls, string title);
[DllImport("user32.dll")] public static extern bool PostMessage(System.IntPtr h, uint m, System.IntPtr w, System.IntPtr l);
[DllImport("user32.dll")] public static extern bool SetForegroundWindow(System.IntPtr h);
[DllImport("user32.dll")] public static extern bool ShowWindowAsync(System.IntPtr h, int cmd);
[DllImport("user32.dll")] public static extern void keybd_event(byte vk, byte scan, uint flags, System.UIntPtr extra);
'@
`;
const encoded = (script) => Buffer.from(`${WIN32}${script}`, "utf16le").toString("base64");
function ps(script) {
  const r = spawnSync("powershell", ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded(script)], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`powershell failed: ${r.stderr.slice(0, 400)}`);
  return r.stdout.trim();
}
const FRONT_PID = "$f = [QaW.Win]::GetForegroundWindow(); $p = [uint32]0; [void][QaW.Win]::GetWindowThreadProcessId($f, [ref]$p)";
function windowState(h, dialog = 0) {
  const [iconic, visible, front, frontPid, dialogVisible, dialogFront] = ps(
    `$h = [IntPtr]${h}; $g = [IntPtr]${dialog}; ${FRONT_PID}; "$([QaW.Win]::IsIconic($h))|$([QaW.Win]::IsWindowVisible($h))|$($f -eq $h)|$p|$([QaW.Win]::IsWindowVisible($g))|$($f -eq $g)"`,
  ).split("|");
  return { iconic: iconic === "True", visible: visible === "True", front: front === "True", frontPid: Number(frontPid), dialogVisible: dialogVisible === "True", dialogFront: dialogFront === "True" };
}
/** The title bar's minimize button. */
const minimize = (h) => ps(`[void][QaW.Win]::PostMessage([IntPtr]${h}, 0x0112, [IntPtr]0xf020, [IntPtr]::Zero)`);
/** A window with a modal dialog up is disabled and ignores its title bar; the shell minimizes it with ShowWindow. */
const shellMinimize = (h) => ps(`[void][QaW.Win]::ShowWindowAsync([IntPtr]${h}, 6)`);

/** A window of this run's own, put in front of everything, as another program a person works in would be. */
function otherWindow() {
  const script = `Add-Type -AssemblyName System.Windows.Forms
$w = New-Object System.Windows.Forms.Form
$w.Text = 'QA other window (test)'; $w.Width = 700; $w.Height = 500; $w.StartPosition = 'CenterScreen'
$w.Add_Shown({ [QaW.Win]::keybd_event(0x12, 0, 0, [UIntPtr]::Zero); [QaW.Win]::keybd_event(0x12, 0, 2, [UIntPtr]::Zero); [void][QaW.Win]::SetForegroundWindow($w.Handle); [Console]::Out.WriteLine('SHOWN'); [Console]::Out.Flush() })
[System.Windows.Forms.Application]::Run($w)`;
  const child = spawn("powershell", ["-NoProfile", "-NonInteractive", "-STA", "-EncodedCommand", encoded(script)], {
    stdio: ["ignore", "pipe", "ignore"],
  });
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("the other window never showed")), 30_000);
    child.stdout.on("data", (b) => {
      if (String(b).includes("SHOWN")) {
        clearTimeout(timer);
        resolve(child);
      }
    });
  });
}

/** Start the app again (a second launch), and time until its window is not minimized and its process is in front. */
function secondStart(h) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/AZURE|GOOGLE|OPENAI|VERTEX|ANTHROPIC/i.test(k)));
  env.WEBVIEW2_USER_DATA_FOLDER = app.webviewDir;
  const watch = `$h = [IntPtr]${h}
'READY'; [Console]::Out.Flush()
$sw = [Diagnostics.Stopwatch]::StartNew()
while ($sw.ElapsedMilliseconds -lt 20000) {
  ${FRONT_PID}
  if (-not [QaW.Win]::IsIconic($h) -and $p -eq ${app.pid}) { break }
  Start-Sleep -Milliseconds 30
}
"MS $($sw.ElapsedMilliseconds)"`;
  const watcher = spawn("powershell", ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded(watch)], {
    stdio: ["ignore", "pipe", "ignore"],
  });
  return new Promise((resolve) => {
    let out = "";
    let second = null;
    watcher.stdout.on("data", (b) => {
      out += b;
      if (!second && out.includes("READY")) second = spawn(exePath(), [], { cwd: root, env, stdio: "ignore" });
    });
    watcher.on("close", async () => {
      const ms = Number(/MS (\d+)/.exec(out)?.[1] ?? -1);
      const end = Date.now() + 20_000;
      while (second && second.exitCode === null && Date.now() < end) await sleep(100);
      const stayed = !!second && second.exitCode === null;
      if (stayed) spawnSync("taskkill.exe", ["/PID", String(second.pid), "/T", "/F"]);
      resolve({ ms, exit: second?.exitCode ?? null, stayed });
    });
  });
}

const ids = [];
const toDelete = HOME_PLACES.map((p) => path.join(p, SUGGESTED));
let server = null;
let backend = null;
let letter = null;
let other = null;

try {
  for (const f of toDelete) rmSync(f, { force: true }); // an earlier run's leftovers, under this lane's own name
  if (!staged) {
    buildShell(path.join(RUN, "cargo-build.log"));
    backend = await (await import("../export/backend.mjs")).startBackend();
    server = await startPage(backend.url);
  }
  clearJournal(path.join(RUN, "journal-before"));
  const exe = exePath();
  const { d, ms } = await app.launch("first");
  record("windows-paths: start the app to the File menu", ms);
  const facts = {
    head: spawnSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).stdout.trim(),
    dirty: spawnSync("git", ["status", "--porcelain"], { cwd: root, encoding: "utf8" }).stdout.trim(),
    exe,
    exeBuilt: statSync(exe).mtime.toISOString(),
    commandLine: spawnSync("powershell", ["-NoProfile", "-Command", `(Get-CimInstance Win32_Process -Filter 'ProcessId=${app.pid}').CommandLine`], { encoding: "utf8" }).stdout.trim(),
    version: await d.eval("window.__TAURI_INTERNALS__.invoke('plugin:app|version')").catch((e) => `unknown: ${e.message}`),
  };
  writeFileSync(path.join(RUN, "build.json"), JSON.stringify(facts, null, 2));
  console.log(`BUILD ${JSON.stringify(facts)}`);

  // ── project 1: a linked clip from a folder with a space and accented letters ──
  const project = await newProject(d, "paths");
  ids.push(project.id);
  const red = colourClip(dir("Linked Media Ünï"), { colour: "red", seconds: 4 });
  const clip = await link(d, project, red);
  await place(d, project, clip, "v1", 0);

  const b1 = dir("b1");
  const typed = path.join(b1, "My bundle.zip");
  await scenario("1", "bundle to a typed path with a space: only the zip, holding the project and the media", async (d) => {
    const r = await bundle(d, typed);
    const made = entries(b1);
    const zip = existsSync(typed) ? await zipHolds(typed, clip, red) : { ok: false, names: "" };
    check("1", "bundle to a typed path with a space: only the zip, holding the project and the media",
      r.toast === "Saved My bundle.zip (1 clips)" && made.join() === "My bundle.zip" && zip.ok,
      JSON.stringify({ toast: r.toast, made, zip: zip.names }));
    await shot("1-bundle-saved");
    dropFolders(b1);
  });

  await scenario("2", "bundle typed without an extension: Windows adds .zip, nothing else appears", async (d) => {
    const before = entries(b1);
    const r = await bundle(d, path.join(b1, "no extension"));
    const made = newEntries(b1, before);
    check("2", "bundle typed without an extension: Windows adds .zip, nothing else appears",
      made.join() === "no extension.zip" && r.toast === "Saved no extension.zip (1 clips)", JSON.stringify({ toast: r.toast, made }));
    dropFolders(b1);
  });

  await scenario("3", "bundle over an existing file: Windows asks, the zip is replaced, nothing else appears", async (d) => {
    const before = entries(b1);
    const was = existsSync(typed) ? statSync(typed).mtimeMs : null;
    const r = await bundle(d, typed, { overwrite: true });
    const now = existsSync(typed) ? statSync(typed).mtimeMs : null;
    const made = newEntries(b1, before);
    check("3", "bundle over an existing file: Windows asks, the zip is replaced, nothing else appears",
      r.answered.overwriteAsked === true && now !== null && now !== was && made.length === 0 && /^Saved My bundle\.zip/.test(r.toast ?? ""),
      JSON.stringify({ asked: r.answered.overwriteAsked, toast: r.toast, made }));
    dropFolders(b1);
  });

  await scenario("4", "bundle cancelled: the project's name suggested, nothing written, no message left", async (d) => {
    const before = entries(b1);
    const r = await bundle(d, "", { cancel: true });
    check("4", "bundle cancelled: the project's name suggested, nothing written, no message left",
      [SUGGESTED, SUGGESTED.replace(/\.zip$/, "")].includes(r.answered.suggested) && r.toast === null && newEntries(b1, before).length === 0,
      JSON.stringify({ suggested: r.answered.suggested, toast: r.toast, made: newEntries(b1, before) }));
  });

  const uni = dir("Ünïcode folder 日本");
  await scenario("5", "bundle into a Japanese and accented folder under such a name", async (d) => {
    const file = path.join(uni, "Ünïcode bundle 日本.zip");
    const r = await bundle(d, file);
    const made = entries(uni);
    const zip = existsSync(file) ? await zipHolds(file, clip, red) : { ok: false };
    check("5", "bundle into a Japanese and accented folder under such a name",
      made.join() === "Ünïcode bundle 日本.zip" && zip.ok && r.toast === "Saved Ünïcode bundle 日本.zip (1 clips)",
      JSON.stringify({ toast: r.toast, made }));
    dropFolders(uni);
  });

  await scenario("6", "bundle saved under the suggested name in the folder the dialog opens in", async (d) => {
    const places = [uni, b1, ...HOME_PLACES];
    const had = places.map((p) => entries(p));
    const r = await bundle(d, SUGGESTED);
    const landed = places.filter((p, i) => newEntries(p, had[i]).includes(SUGGESTED));
    const extra = places.flatMap((p, i) => newEntries(p, had[i]).filter((n) => n.endsWith("\\")));
    landed.forEach((p) => toDelete.push(path.join(p, SUGGESTED)));
    check("6", "bundle saved under the suggested name in the folder the dialog opens in",
      landed.length === 1 && extra.length === 0 && r.toast === `Saved ${SUGGESTED} (1 clips)`,
      JSON.stringify({ toast: r.toast, landed, folder: r.answered.folder, extra }));
  });

  await scenario("7", "bundle at a drive's root: no folder beside it", async (d) => {
    letter = [..."QRSTUVW"].find((l) => !existsSync(`${l}:\\`));
    const at = dir("subst-root");
    const made = spawnSync("subst.exe", [`${letter}:`, at], { encoding: "utf8" });
    if (made.status !== 0) throw new Error(`subst: ${made.stdout}${made.stderr}`);
    const r = await bundle(d, `${letter}:\\bundle-root.zip`);
    check("7", "bundle at a drive's root: no folder beside it",
      entries(at).join() === "bundle-root.zip" && r.toast === "Saved bundle-root.zip (1 clips)",
      JSON.stringify({ drive: `${letter}:`, toast: r.toast, made: entries(at) }));
    dropFolders(at);
  });

  const unc = dir("unc");
  const share = `\\\\localhost\\${unc[0].toLowerCase()}$${unc.slice(2)}`;
  if (existsSync(share)) {
    await scenario("7b", "bundle to a network share path: only the zip", async (d) => {
      const r = await bundle(d, `${share}\\bundle-share.zip`);
      check("7b", "bundle to a network share path: only the zip",
        entries(unc).join() === "bundle-share.zip" && r.toast === "Saved bundle-share.zip (1 clips)",
        JSON.stringify({ toast: r.toast, made: entries(unc) }));
      dropFolders(unc);
    });
  } else report("7b", "bundle to a network share path", "NOT RUN", `${share} is not reachable for this account`);

  await scenario("9", "the agent's pack_project writes the zip to Downloads with no folder beside it", async (d) => {
    const r = JSON.parse(await d.eval(`import('/src/tools/host.ts').then(async ({ openToolHost }) => {
        const h = openToolHost(${JSON.stringify(project.id)});
        await h.ready;
        return JSON.stringify(await h.run("pack_project", {}, { surface: "app", signal: new AbortController().signal, model: "", transcriptId: "" }));
      }).catch((e) => JSON.stringify({ ok: false, error: String(e) }))`));
    const file = r.path ? path.resolve(r.path) : null;
    const stray = file ? existsSync(file.slice(0, -1)) : null;
    if (file) toDelete.push(file);
    check("9", "the agent's pack_project writes the zip to Downloads with no folder beside it",
      r.ok === true && !!file && existsSync(file) && stray === false, JSON.stringify({ ok: r.ok, path: r.path, error: r.error, stray }));
  });

  const videos = dir("videos");
  await scenario("10", "Export video to a typed path: Done, the saved-to line written the Windows way", async (d) => {
    const file = path.join(videos, "first.mp4");
    const r = await exportVideo(d, file);
    const video = existsSync(file) ? probe(file) : null;
    check("10", "Export video to a typed path: Done, the saved-to line written the Windows way",
      r.end.status === "Done" && r.end.saved === `Saved to ${file}` && (video?.duration ?? 0) >= 4,
      JSON.stringify({ status: r.end.status, saved: r.end.saved, error: r.end.error, seconds: video?.duration }));
    const titles = await queueTitles(d);
    check("13a", "the export queue row's hover text is the Windows path", titles.length > 0 && titles.every(windowsPath), JSON.stringify(titles));
    await shot("10-export-done");
    await closeExport(d);
  });

  await scenario("11", "the next Export video opens where the last one went, after another save elsewhere", async (d) => {
    const elsewhere = dir("elsewhere");
    await bundle(d, path.join(elsewhere, "elsewhere.zip"));
    for (const p of HOME_PLACES) toDelete.push(path.join(p, "probe11.mp4"));
    const r = await exportVideo(d, "probe11.mp4");
    const inVideos = existsSync(path.join(videos, "probe11.mp4"));
    const inElsewhere = existsSync(path.join(elsewhere, "probe11.mp4"));
    check("11", "the next Export video opens where the last one went, after another save elsewhere",
      inVideos && !inElsewhere,
      JSON.stringify({ dialogFolder: r.answered.folder, inVideos, inElsewhere, saved: r.end.saved }));
    dropFolders(elsewhere);
    await closeExport(d);
  });

  // ── a second start ──
  const h = ps(`(Get-Process -Id ${app.pid}).MainWindowHandle`);
  await scenario("14a", "started again while minimized behind another window: restored and in front", async () => {
    other = await otherWindow();
    minimize(h);
    await sleep(1500);
    const before = windowState(h);
    const r = await secondStart(h);
    await sleep(1000);
    const after = windowState(h);
    if (r.ms >= 0 && r.ms < 20_000) record("windows-paths: second start to the minimized window back in front", r.ms);
    check("14a", "started again while minimized behind another window: restored and in front",
      before.iconic && before.frontPid === other.pid && !after.iconic && after.visible && after.front && !r.stayed,
      JSON.stringify({ before, after, ...r }));
    await shot("14a-restored");
  });
  if (other) spawnSync("taskkill.exe", ["/PID", String(other.pid), "/T", "/F"]);

  await scenario("14c", "started again while minimized with a Save dialog open: the window and dialog come back", async (d) => {
    await noToast(d);
    await openMenu(d, "File", BUNDLE);
    const dialog = ps(`$e = [DateTime]::UtcNow.AddSeconds(60); $x = [IntPtr]::Zero
while ($x -eq [IntPtr]::Zero -and [DateTime]::UtcNow -lt $e) { $x = [QaW.Win]::FindWindowW([NullString]::Value, 'Export project bundle'); Start-Sleep -Milliseconds 100 }
"$([long]$x)"`);
    if (dialog === "0") throw new Error("the Save dialog never opened");
    await sleep(500);
    shellMinimize(h);
    await sleep(1500);
    const before = windowState(h, dialog);
    const r = await secondStart(h);
    await sleep(1000);
    const after = windowState(h, dialog);
    const cancelled = await answer(["-Kind", "save", "-Title", "Export project bundle", "-Button", "Cancel", "-TimeoutMs", "15000"]);
    await sleep(800);
    const usable = await openExportDialog(await app.alive()).then(() => true, () => false);
    await closeExport(await app.alive());
    check("14c", "started again while minimized with a Save dialog open: the window and dialog come back",
      before.iconic && !after.iconic && after.visible && after.dialogVisible && after.frontPid === app.pid && !r.stayed && cancelled.ok && usable,
      JSON.stringify({ before, after, ...r, cancelled: cancelled.ok, usable }));
  });

  await scenario("8", "Save Project As: the project goes on in the new folder, the original stays", async (d) => {
    const parent = dir("saveas-parent");
    const dest = path.join(parent, "Saved Project Ünï");
    const clipsIn = (at) => (savedTimeline({ dir: at })?.tracks ?? []).flatMap((t) => t.clips ?? []).length;
    const placed = clipsIn(projectDir(project.id)); // the video and its audio
    await noToast(d);
    await openMenu(d, "File", "Save Project As…");
    const dialog = saveDialog("Save project as", "-Path", dest);
    const toast = await endToast(d, /^(Saved to|Save As failed)/, dialog);
    await d.waitFor("!!document.querySelector('[data-track-id]')", 60_000);
    await sleep(1000);
    await place(d, { id: project.id, dir: dest }, clip, "v1", 4 * 30);
    const stray = strayFolders(dest);
    check("8", "Save Project As: the project goes on in the new folder, the original stays",
      toast === `Saved to ${dest}` && entries(parent).join() === "Saved Project Ünï\\" && placed > 0 && clipsIn(dest) === 2 * placed && clipsIn(projectDir(project.id)) === placed && stray.length === 0,
      JSON.stringify({ toast, parent: entries(parent), placed, newClips: clipsIn(dest), original: clipsIn(projectDir(project.id)), stray }));
  });

  // ── project 2: long enough to reload the page while it exports ──
  await scenario("12", "reload mid-export: the dialog comes back and the saved-to line is the Windows path", async (d) => {
    const long = await newProject(d, "paths-long");
    ids.push(long.id);
    const busy = busyClip(dir("media"), { seconds: 45 });
    toDelete.push(busy);
    const busyEntry = await link(d, long, busy);
    await place(d, long, busyEntry, "v1", 0);
    const file = path.join(videos, "reload.mp4");
    toDelete.push(file);
    await openExportDialog(d);
    await pressInDialog(d, "Export");
    const answered = await saveDialog("Export video", "-Path", file);
    if (!answered.ok) throw new Error(`Save As: ${answered.reason}`);
    // Hold the encoder as soon as it runs, so the export is still going when the page comes back.
    let held = [];
    let back;
    try {
      const until = Date.now() + 60_000;
      while (!held.length && Date.now() < until) held = exportProcesses().filter((p) => p.parent === app.pid).map((p) => p.pid);
      for (const pid of held) await holdProcess(pid, true);
      await d.eval("setTimeout(() => location.reload(), 50), 'reloading'").catch(() => {});
      const t0 = performance.now();
      await sleep(3000);
      d = await app.alive();
      await d.waitFor(`[...document.querySelectorAll('button')].some((b) => (b.innerText ?? '').trim() === 'File')`, 120_000);
      await sleep(2000);
      if ((await d.eval("decodeURIComponent(location.pathname.slice(3))")) !== long.id) {
        await d.clickText("sweep_qa-export paths-long", { sel: "button", ms: 30_000 });
        await d.waitFor("!!document.querySelector('[data-track-id]')", 60_000);
      }
      await openExportDialog(d);
      back = await dialogState(d);
      record("windows-paths: reload mid-export to the dialog showing it again", performance.now() - t0);
    } finally {
      for (const pid of held) await holdProcess(pid, false);
    }
    const end = await waitForEnd(d, { ms: 600_000 });
    const video = existsSync(file) ? probe(file) : null;
    check("12", "reload mid-export: the dialog comes back and the saved-to line is the Windows path",
      held.length > 0 && back.status !== "Done" && end.status === "Done" && end.saved === `Saved to ${file}` && (video?.duration ?? 0) >= 45,
      JSON.stringify({ held: held.length, back: back.status, status: end.status, saved: end.saved, error: end.error, seconds: video?.duration }));
    const titles = await queueTitles(d);
    check("13b", "after the reload the queue row's hover text is the Windows path", titles.length > 0 && titles.every(windowsPath), JSON.stringify(titles));
    await shot("12-after-reload");
    await closeExport(d);
  });
} catch (e) {
  report("setup", "lane setup", "FAIL", String(e.stack ?? e).slice(0, 1500));
  await answer(["-Kind", "sweep"]).catch(() => {});
  await shot("setup-failed");
} finally {
  if (other && other.exitCode === null) spawnSync("taskkill.exe", ["/PID", String(other.pid), "/T", "/F"]);
  try {
    const d = await app.alive();
    await d.key("Escape");
    if (await d.eval("location.pathname.startsWith('/p/')")) {
      await openMenu(d, "File", "Close Project");
      await sleep(1000);
    }
    console.log(`removed: ${JSON.stringify(await removeProjects(d, ids))}`);
  } catch (e) {
    console.log(`clean-up through the app failed: ${e.message}`);
  }
  await app.stop();
  for (const id of ids) if (/^sweep_/.test(id)) rmSync(projectDir(id), { recursive: true, force: true });
  for (const f of toDelete) rmSync(f, { force: true });
  if (letter) spawnSync("subst.exe", [`${letter}:`, "/D"]);
  await server?.close();
  await backend?.close();
}

const count = (s) => results.filter((r) => r.status === s).length;
console.log(`\n${count("PASS")} passed, ${count("FAIL")} failed, ${count("NOT RUN")} not run; evidence in ${RUN}`);
process.exit(count("FAIL") ? 1 : 0);
