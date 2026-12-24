// Starting ArtDaddy again while its window is minimized brings that window back and to the front
// (art-daddy/backlog#436), for a plain start and for a sign-in link. Windows only.
//
//   node e2e/desktop/secondLaunch.mjs
//
// The app is the MCP lane's build (mcp/app.mjs: its own identifier and link scheme, so the installed app is never
// touched). The window is minimized and maximized with the messages its title bar buttons send, and read back with
// IsIconic, IsZoomed, IsWindowVisible and GetForegroundWindow. No page server runs: the window is all this needs.
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdirSync } from "node:fs";
import path from "node:path";

import {
  buildShell,
  cleanEnv,
  exePath,
  LINK_SCHEME,
  removeLinkKey,
  root,
  sleep,
  WINDOW_TITLE,
} from "./mcp/app.mjs";

const WM_SYSCOMMAND = 0x0112;
const SC_MINIMIZE = 0xf020;
const SC_MAXIMIZE = 0xf030;

const WIN32 = `$ProgressPreference = 'SilentlyContinue'
Add-Type -Namespace QA -Name Win -MemberDefinition @'
[DllImport("user32.dll")] public static extern bool IsIconic(System.IntPtr h);
[DllImport("user32.dll")] public static extern bool IsZoomed(System.IntPtr h);
[DllImport("user32.dll")] public static extern bool IsWindowVisible(System.IntPtr h);
[DllImport("user32.dll")] public static extern System.IntPtr GetForegroundWindow();
[DllImport("user32.dll")] public static extern bool PostMessage(System.IntPtr h, uint m, System.IntPtr w, System.IntPtr l);
'@`;

const runDir = path.join(root, "test-results", "second-launch");
mkdirSync(path.join(runDir, "webview"), { recursive: true });
const env = cleanEnv({ WEBVIEW2_USER_DATA_FOLDER: path.join(runDir, "webview") });
const start = (args = []) => spawn(exePath(), args, { cwd: root, env, stdio: "ignore" });

function ps(script) {
  const encoded = Buffer.from(`${WIN32}\n${script}`, "utf16le").toString("base64");
  const r = spawnSync("powershell", ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded], {
    encoding: "utf8",
  });
  if (r.status !== 0) throw new Error(`powershell failed: ${r.stderr}`);
  return r.stdout.trim();
}

async function findWindow(pid) {
  const end = Date.now() + 60_000;
  while (Date.now() < end) {
    const [h, title] = ps(
      `$p = Get-Process -Id ${pid}; "$([long]$p.MainWindowHandle)|$($p.MainWindowTitle)"`,
    ).split("|");
    if (h !== "0" && title === WINDOW_TITLE) return h;
    await sleep(500);
  }
  throw new Error("the app showed no window");
}

function read(h) {
  const [iconic, zoomed, visible, front] = ps(
    `$h = [IntPtr]${h}; "$([QA.Win]::IsIconic($h))|$([QA.Win]::IsZoomed($h))|$([QA.Win]::IsWindowVisible($h))|$([QA.Win]::GetForegroundWindow() -eq $h)"`,
  )
    .split("|")
    .map((v) => v === "True");
  return { iconic, zoomed, visible, front };
}

/** The window's state once it matches `want`, or as it stands after 10 s. */
async function settle(h, want) {
  const matches = (s) => Object.entries(want).every(([key, value]) => s[key] === value);
  const end = Date.now() + 10_000;
  let state = read(h);
  while (!matches(state) && Date.now() < end) {
    await sleep(200);
    state = read(h);
  }
  return { state, ok: matches(state) };
}

async function press(h, command, want) {
  ps(
    `[void][QA.Win]::PostMessage([IntPtr]${h}, ${WM_SYSCOMMAND}, [IntPtr]${command}, [IntPtr]::Zero)`,
  );
  const { state, ok } = await settle(h, want);
  if (!ok) throw new Error(`the window could not be set up: ${JSON.stringify(state)}`);
}

async function startAgain(args) {
  const second = start(args);
  try {
    await once(second, "exit", { signal: AbortSignal.timeout(30_000) });
  } catch (e) {
    second.kill();
    throw new Error("the second copy did not hand over and exit", { cause: e });
  }
}

const back = { iconic: false, visible: true, front: true };
const cases = [
  { name: "minimized", setup: [], args: [], want: back },
  {
    name: "maximized, then minimized",
    setup: [[SC_MAXIMIZE, { iconic: false, zoomed: true }]],
    args: [],
    want: { ...back, zoomed: true },
  },
  {
    name: "minimized, started by a sign-in link",
    setup: [],
    args: [`${LINK_SCHEME}://auth-callback?qa=1`],
    want: back,
  },
];

buildShell(path.join(runDir, "build.log"));
const app = start();
let failed = 0;
try {
  const h = await findWindow(app.pid);
  for (const { name, setup, args, want } of cases) {
    for (const [command, reached] of setup) await press(h, command, reached);
    await press(h, SC_MINIMIZE, { iconic: true });
    await startAgain(args);
    const { state, ok } = await settle(h, want);
    if (!ok) failed += 1;
    console.log(`${ok ? "PASS" : "FAIL"} ${name}: ${JSON.stringify(state)}`);
  }
} finally {
  spawnSync("taskkill.exe", ["/PID", String(app.pid), "/T", "/F"]);
  removeLinkKey();
}
process.exitCode = failed ? 1 : 0;
