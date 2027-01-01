// What a timeline lane on the real app shares: the build, the stand-in service, one project per scenario, a real drag
// from the Library, the saved timeline, and a report. The app and its identity are the MCP lane's (../mcp/app.mjs: its
// own identifier, sign-in link and web view storage), the service is the generation lane's stand-in
// (../generation/standIn.mjs: every sign-in route is answered 503 unread, and a paid call nothing was queued for fails
// the run), so nothing here reaches a model, a vendor or the owner's account.
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

import {
  importFiles,
  newProject,
  openMenu,
  removeProjects,
  savedTimeline,
} from "../export/journey.mjs";
import { GenStandIn } from "../generation/standIn.mjs";
import { mcpClient } from "../mcp/client.mjs";

process.env.ARTDADDY_QA_MCP_PAGE_PORT ||= "5397";
process.env.ARTDADDY_QA_MCP_CDP_PORT ||= "9397";
const app = await import("../mcp/app.mjs");
export const { root, sleep } = app;
const API_PORT = Number(process.env.ARTDADDY_QA_TIMELINE_API_PORT || 8397);

/** Poll `fn` until it is truthy; its value, or null after `ms`. */
export async function until(fn, ms = 20_000, every = 150) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) return null;
    await sleep(every);
  }
}

/** Every clip of the saved timeline, with its track and its length in frames. */
export function savedClips(project) {
  return (savedTimeline(project)?.tracks ?? []).flatMap((t) =>
    (t.clips ?? []).map((c) => ({ ...c, track: t.id, frames: c.timeline_out - c.timeline_in })),
  );
}

export const savedFps = (project) => Number(savedTimeline(project)?.canvas?.fps) || 30;

export function libraryRows(project) {
  const file = path.join(project.dir, "internals", "library.json");
  try {
    return JSON.parse(readFileSync(file, "utf8")).clips ?? [];
  } catch {
    return [];
  }
}

/** The clips that were not on the saved timeline before `act`, once there are some and the count has settled. */
export async function clipsAddedBy(project, act, ms = 30_000) {
  const before = new Set(savedClips(project).map((c) => c.id));
  const answer = await act();
  const added = () => savedClips(project).filter((c) => !before.has(c.id));
  await until(() => added().length, answer?.isError ? 0 : ms);
  await sleep(600);
  return { clips: added(), answer };
}

/** The AI switched on as a reachable server would leave it: the stand-in refuses every sign-in route. */
export async function unlockAi(d) {
  await d.waitFor(
    "import('/src/store/auth.ts').then(({ useAuth }) => useAuth.getState().status !== 'checking')",
    90_000,
  );
  await d.eval(
    "import('/src/store/auth.ts').then(({ useAuth }) => { useAuth.setState({ status: 'unlocked' }); return true; })",
  );
}

/** Press on `from`, move to `to` in steps and let go: the Library and the trim handles follow the pointer. */
export async function drag(d, from, to, steps = 12) {
  const mouse = (type, x, y, extra = {}) =>
    d.cdp.send("Input.dispatchMouseEvent", { type, x, y, button: "left", ...extra });
  await mouse("mouseMoved", from.x, from.y, { button: "none" });
  await mouse("mousePressed", from.x, from.y, { clickCount: 1, buttons: 1 });
  await sleep(60);
  for (let i = 1; i <= steps; i++) {
    const x = from.x + ((to.x - from.x) * i) / steps;
    const y = from.y + ((to.y - from.y) * i) / steps;
    await mouse("mouseMoved", x, y, { buttons: 1 });
    await sleep(20);
  }
  await sleep(80);
  await mouse("mouseReleased", to.x, to.y, { clickCount: 1 });
  await sleep(150);
}

/** A point on the first video track, `along` of the way across what shows of it. */
export function lanePoint(d, along = 0.3) {
  return d.waitFor(
    `(() => { const all = [...document.querySelectorAll("[data-artdaddy-drop='track']")];
      const el = all.find((e) => /^v/.test(e.dataset.trackId ?? '')) ?? all[0]; if (!el) return null;
      const r = el.getBoundingClientRect(); const right = Math.min(r.right, innerWidth);
      return { x: r.left + (right - r.left) * ${along}, y: r.top + r.height / 2 }; })()`,
    20_000,
  );
}

/** Drag an imported file's tile (named by its library id) onto the first video track, as a person does. */
export async function dragFromLibrary(d, row, along = 0.3) {
  const tile = await d.waitFor(
    `(() => { const el = [...document.querySelectorAll('aside button[title]')]
        .find((b) => b.title.startsWith(${JSON.stringify(row.id)})); if (!el) return null;
      el.scrollIntoView({ block: 'center' }); const r = el.getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`,
    20_000,
  );
  await drag(d, tile, await lanePoint(d, along));
}

/** Fit the app's window to this screen, in front, and say where its page begins, in screen pixels. */
function windowOrigin(pid) {
  const script = `Add-Type -AssemblyName System.Windows.Forms
Add-Type -Namespace W -Name U -MemberDefinition @'
[DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
[DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int cmd);
[DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr a, int x, int y, int w, int t, uint f);
[DllImport("user32.dll")] public static extern bool ClientToScreen(IntPtr h, ref P p);
public struct P { public int X; public int Y; }
'@
[W.U]::SetProcessDPIAware() | Out-Null
$h = (Get-Process -Id ${Number(pid)}).MainWindowHandle
$s = [System.Windows.Forms.Screen]::PrimaryScreen.WorkingArea
[W.U]::ShowWindow($h, 9) | Out-Null
[W.U]::SetWindowPos($h, [IntPtr](-1), $s.X, $s.Y, $s.Width, $s.Height, 0x0040) | Out-Null
Start-Sleep -Milliseconds 900
$p = New-Object W.U+P
[W.U]::ClientToScreen($h, [ref]$p) | Out-Null
"$($p.X),$($p.Y),$($s.Right),$($s.Bottom)"`;
  const encoded = Buffer.from(script, "utf16le").toString("base64");
  const out = spawnSync("powershell", ["-NoProfile", "-EncodedCommand", encoded], {
    encoding: "utf8",
  });
  const [x, y, right, bottom] = (out.stdout.trim().split(/\r?\n/).pop() ?? "")
    .split(",")
    .map(Number);
  if (![x, y, right, bottom].every(Number.isFinite))
    throw new Error(`the window's place was not read: ${out.stdout} ${out.stderr}`.slice(0, 400));
  return { x, y, right, bottom };
}

/** Drag a file from outside the app onto the first video track, with the PC's own pointer (../osDrop.ps1). */
export async function dropFromExplorer(t, file, along = 0.5) {
  const origin = windowOrigin(t.app.pid);
  await sleep(800);
  const at = await lanePoint(t.d, along);
  const dpr = await t.d.eval("window.devicePixelRatio");
  const x = Math.round(origin.x + at.x * dpr);
  const y = Math.round(origin.y + at.y * dpr);
  if (x >= origin.right || y >= origin.bottom)
    throw new Error(`the track is off this screen (${x},${y} of ${origin.right},${origin.bottom})`);
  const script = path.join(root, "e2e", "desktop", "osDrop.ps1");
  const args = ["-File", file, "-X", String(x), "-Y", String(y), "-Process", "artdaddy"];
  const r = spawnSync(
    "powershell",
    ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", script, ...args],
    { encoding: "utf8" },
  );
  return `${r.stdout} ${r.stderr}`.trim();
}

/** Quit through File > Exit, start the app again and open the project from the list, by name. */
export async function reopen(t) {
  if (!(await t.app.quit())) throw new Error("the app did not quit");
  await t.app.launch("reopen");
  await unlockAi(t.app.d);
  await openMenu(t.app.d, "File", "Open Project…");
  await t.app.d.clickText(t.project.name, { sel: "button", ms: 20_000 });
  await t.app.d.waitFor(
    `decodeURIComponent(location.pathname.slice(3)) === ${JSON.stringify(t.project.id)} && !!document.querySelector('[data-clip-id]')`,
    60_000,
  );
}

/** Build, start, run the scenarios the filter names, clean up, write report.json; ends the process. */
export async function runLane(laneName, scenarios) {
  const wanted = (process.argv[2] ?? "").split(",").filter(Boolean);
  const picked = scenarios.filter((s) =>
    wanted.length ? wanted.some((f) => s.name.includes(f)) : !s.onlyNamed,
  );
  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const runDir = path.join(root, "reports", "qa", "timeline-editing", `${laneName}-${stamp}`);
  mkdirSync(runDir, { recursive: true });
  const report = { lane: laneName, started: new Date().toISOString(), scenarios: [], build: {} };
  const created = [];
  const linkKeyBefore = app.linkKeyExists();
  let failed = !picked.length;
  let standIn;
  let page;
  let own;
  try {
    if (app.portHolder())
      throw new Error("another program holds the MCP port; nothing was started");
    const shell = app.buildShell(path.join(runDir, "cargo.log"));
    const head = spawnSync("git", ["-C", root, "rev-parse", "HEAD"], { encoding: "utf8" });
    report.build = { commit: head.stdout.trim(), exe: shell.exe, buildMs: shell.ms };
    standIn = await new GenStandIn({ logFile: path.join(runDir, "stand-in.log") }).start(API_PORT);
    page = await app.startPage(standIn.url);
    own = new app.App(runDir);
    await own.launch("first");
    const ask = (what) => own.d.eval(`window.__TAURI_INTERNALS__.invoke('plugin:app|${what}')`);
    report.build.identifier = await ask("identifier");
    if (report.build.identifier !== app.IDENTIFIER)
      throw new Error(`a foreign build: ${report.build.identifier}`);
    report.build.version = await ask("version");
    console.log(`build ${report.build.commit.slice(0, 10)} v${report.build.version}`);
    await unlockAi(own.d);

    for (const s of picked) {
      const result = { name: s.name, what: s.what, checks: [], notes: [] };
      console.log(`\n> ${s.name}: ${s.what}`);
      const t = {
        app: own,
        standIn,
        runDir,
        get d() {
          return own.d;
        },
        check(what, ok, detail = "") {
          const said = String(detail).slice(0, 600);
          result.checks.push({ what, ok: !!ok, detail: said });
          console.log(`  ${ok ? "ok  " : "FAIL"} ${what}${said && ` (${said.slice(0, 300)})`}`);
        },
        note(text) {
          result.notes.push(text);
          console.log(`  note ${text.slice(0, 400)}`);
        },
        shot: (name) =>
          own.d.screenshot(path.join(runDir, `${s.name}-${name}.png`)).catch(() => {}),
        async mcp() {
          const client = mcpClient({
            name: "artdaddy-qa-timeline",
            version: "1.0.0",
            guard: () => app.portHolder() === own.pid,
          });
          await client.initialize();
          return client;
        },
        async import(files) {
          const rows = await importFiles(own.d, t.project, files);
          return files.map((f) => rows[path.basename(f)]);
        },
      };
      try {
        const label = `${laneName} ${s.name} ${stamp.slice(11)}`;
        t.project = { ...(await newProject(own.d, label)), name: `sweep_qa-export ${label}` };
        created.push(t.project.id);
        await s.run(t);
      } catch (e) {
        result.error = String(e?.stack ?? e);
        console.log(`  threw: ${String(e?.message ?? e).slice(0, 400)}`);
      }
      result.ok = !result.error && result.checks.length > 0 && result.checks.every((c) => c.ok);
      if (!result.ok) await t.shot("end");
      report.scenarios.push(result);
      console.log(`  ${result.ok ? "PASS" : "FAIL"}`);
    }
    failed ||= report.scenarios.some((s) => !s.ok);
    const { unscripted, orders, withToken } = standIn;
    report.service = { unscripted, orders: orders.size, withToken };
    if (unscripted.paid || unscripted.rounds || withToken) {
      console.error("the app asked the service for what no reply was written for");
      failed = true;
    }
  } catch (e) {
    failed = true;
    report.error = String(e?.stack ?? e);
    console.error(`run failed: ${String(e?.message ?? e)}`);
  } finally {
    try {
      if (own && created.length) {
        if (!own.running()) await own.launch("clean-up");
        await own.d.key("Escape");
        if (await own.d.eval("location.pathname.startsWith('/p/')")) {
          await openMenu(own.d, "File", "Close Project");
          await own.d.waitFor("!location.pathname.startsWith('/p/')", 20_000);
        }
        report.removed = await removeProjects(own.d, created);
        if (report.removed.some((r) => !r.gone)) throw new Error("a project was left behind");
      }
    } catch (e) {
      report.cleanupError = String(e?.message ?? e);
      console.error(`clean-up: ${report.cleanupError}`);
      failed = true;
    }
    await own?.stop();
    await page?.close();
    await standIn?.close();
    if (!linkKeyBefore) app.removeLinkKey();
    writeFileSync(path.join(runDir, "report.json"), JSON.stringify(report, null, 2));
    // On the QA machine only QA_RUN_DIR comes back: the report, pictures and logs, not the web view's storage.
    const back = process.env.QA_RUN_DIR;
    if (back && existsSync(back))
      for (const f of readdirSync(runDir))
        if (/\.(json|png|log)$|^export.*\.mp4$/.test(f))
          copyFileSync(path.join(runDir, f), path.join(back, `${laneName}-${f}`));
  }
  const passed = report.scenarios.filter((s) => s.ok).length;
  console.log(`\n${passed} of ${picked.length} passed; report ${path.join(runDir, "report.json")}`);
  process.exit(failed ? 1 : 0);
}
