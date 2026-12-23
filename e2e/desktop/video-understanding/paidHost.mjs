// The real app for a paid-tools run over MCP: a dev build of THIS worktree under its own identity, pointed at a loopback QA
// server, kept running until a stop file appears, then quit through its own File menu (killed by its process id if that
// fails). Run it inside the real-app slot (the qa skill, rule 8):
//
//   python <wiki>/scripts/dispatch.py slot real-app --item <item> -- node --experimental-websocket \
//     e2e/desktop/video-understanding/paidHost.mjs --run <run folder> --api http://127.0.0.1:<port> [--mcp-port 19787]
//
// The pattern is the MCP lane's (e2e/desktop/mcp/app.mjs, which says why each part is there): its own identifier and sign-in
// link scheme through TAURI_CONFIG, its own web view storage in the run folder, a Vite page server with hot reload off, no
// model key in the app's environment. What this host adds: the page is served from http://localhost:5173, the one dev origin
// the media bucket accepts uploads and downloads from (a paid look uploads its clip there, a finished generation is collected
// from there), and the run writes `app.json` (process id, ports, build) for the driver, which refuses to send anything unless
// the MCP port belongs to that process.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { connectPage } from "../export/cdp.mjs";
import { noFileWatcher } from "../../../scripts/qa/exporterVite.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..", "..", "..");

const arg = (name, dflt) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : dflt;
};
const RUN = path.resolve(arg("run", ""));
const API = arg("api", "");
const MCP_PORT = Number(arg("mcp-port", "19787"));
const MAX_HOURS = Number(arg("max-hours", "4"));
const PAGE_PORT = 5173;
const CDP_PORT = 9222;
const IDENTIFIER = "com.artdaddy.qa.paid";
const LINK_SCHEME = "artdaddy-qa-paid";
const WINDOW_TITLE = "ArtDaddy QA (test): paid tools";
const STOP_FILE = path.join(RUN, "STOP_APP");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

if (!arg("run")) throw new Error("--run <folder> is required");
if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(API))
  throw new Error(`--api must be a loopback QA server, not ${API}`);
mkdirSync(RUN, { recursive: true });
rmSync(STOP_FILE, { force: true });

function powershell(command) {
  return (
    spawnSync("powershell", ["-NoProfile", "-Command", command], {
      encoding: "utf8",
    }).stdout?.trim() ?? ""
  );
}
function listener(port) {
  const pid = Number(
    powershell(
      `(Get-NetTCPConnection -LocalPort ${port} -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1).OwningProcess`,
    ),
  );
  return Number.isFinite(pid) && pid > 0 ? pid : null;
}
const git = (...a) => spawnSync("git", ["-C", root, ...a], { encoding: "utf8" }).stdout.trim();

/** No model key may reach the app or anything it starts. */
function cleanEnv(extra = {}) {
  const env = { ...process.env };
  for (const key of Object.keys(env))
    if (/AZURE|GOOGLE|GEMINI|OPENAI|VERTEX|ANTHROPIC|FAL_/i.test(key)) delete env[key];
  return { ...env, ...extra };
}

function shippedWindow() {
  const conf = JSON.parse(readFileSync(path.join(root, "src-tauri", "tauri.conf.json"), "utf8"));
  return conf.app.windows[0];
}
function tauriConfig() {
  return {
    identifier: IDENTIFIER,
    build: {
      devUrl: `http://localhost:${PAGE_PORT}`,
      beforeDevCommand: "",
      beforeBuildCommand: "",
    },
    app: { windows: [{ ...shippedWindow(), title: WINDOW_TITLE }] },
    plugins: { "deep-link": { desktop: { schemes: [LINK_SCHEME] } } },
  };
}
function exePath() {
  const conf = JSON.parse(readFileSync(path.join(root, "src-tauri", "tauri.conf.json"), "utf8"));
  const name = conf.mainBinaryName || conf.productName;
  const target = process.env.CARGO_TARGET_DIR || path.join(root, "src-tauri", "target");
  return path.join(target, "debug", process.platform === "win32" ? `${name}.exe` : name);
}

const report = {
  started: new Date().toISOString(),
  root,
  head: git("rev-parse", "HEAD"),
  dirty: git("status", "--short"),
  api: API,
};

for (const port of [PAGE_PORT, CDP_PORT, MCP_PORT]) {
  const holder = listener(port);
  if (holder) throw new Error(`port ${port} is already held by process ${holder}: nothing started`);
}

// 1. The shell, built with this run's identity (what `tauri dev` runs). Seconds when nothing changed.
const t0 = performance.now();
const build = spawnSync(
  "cargo",
  ["build", "--manifest-path", path.join(root, "src-tauri", "Cargo.toml")],
  {
    cwd: root,
    env: cleanEnv({ TAURI_CONFIG: JSON.stringify(tauriConfig()) }),
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  },
);
writeFileSync(path.join(RUN, "cargo-build.log"), `${build.stdout ?? ""}\n${build.stderr ?? ""}`);
if (build.status !== 0)
  throw new Error(`cargo build failed (${build.status}); see cargo-build.log`);
report.build = {
  ms: Math.round(performance.now() - t0),
  exe: exePath(),
  builtAt: statSync(exePath()).mtime.toISOString(),
};
console.log(`[host] shell built in ${report.build.ms} ms: ${report.build.exe}`);

// 2. The page: this worktree's source, the API on the loopback QA server, the e2e sign-in bypass, no Sentry.
Object.assign(process.env, {
  VITE_API_BASE_URL: API,
  VITE_E2E_AUTH_BYPASS: "1",
  VITE_SENTRY_DSN: "",
});
const { createServer } = await import("vite");
const page = await createServer({
  root,
  configFile: path.join(root, "vite.config.ts"),
  mode: "development",
  logLevel: "warn",
  plugins: [noFileWatcher()],
  server: { host: "localhost", port: PAGE_PORT, strictPort: true, hmr: false, ws: false },
});
await page.listen();
console.log(`[host] page on http://localhost:${PAGE_PORT}, API ${API}`);

// 3. The app.
const webview = path.join(RUN, "webview");
mkdirSync(webview, { recursive: true });
const t1 = performance.now();
const chunks = [];
const child = spawn(exePath(), [], {
  cwd: root,
  env: cleanEnv({
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${CDP_PORT}`,
    WEBVIEW2_USER_DATA_FOLDER: webview,
    RUST_LOG: process.env.RUST_LOG || "info",
  }),
  stdio: ["ignore", "pipe", "pipe"],
  windowsHide: false,
});
child.stdout.on("data", (d) => chunks.push(d));
child.stderr.on("data", (d) => chunks.push(d));
const flushLog = () => writeFileSync(path.join(RUN, "app.log"), Buffer.concat(chunks));
child.on("exit", flushLog);
const running = () => child.exitCode === null && child.signalCode === null;

let d;
try {
  d = await connectPage(CDP_PORT, 120_000, () => !running());
  await d.waitFor(
    `[...document.querySelectorAll('button')].some(b => (b.innerText ?? '').trim() === 'File')`,
    300_000,
  );
  report.launchMs = Math.round(performance.now() - t1);
  console.log(`[host] app ${child.pid} shows its menu after ${report.launchMs} ms`);
  const t2 = performance.now();
  while (listener(MCP_PORT) !== child.pid && performance.now() - t2 < 60_000) await sleep(500);
  report.mcp = {
    port: MCP_PORT,
    holder: listener(MCP_PORT),
    readyMs: Math.round(performance.now() - t2),
  };
  if (report.mcp.holder !== child.pid)
    throw new Error(`port ${MCP_PORT} is not held by the app (holder ${report.mcp.holder})`);
  report.version = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")).version;
  report.apiBase = await d
    .eval("import('/src/api/config.ts').then((m) => m.apiBase(), (e) => 'threw: ' + String(e))")
    .catch((e) => `threw: ${e.message}`);
  report.commandLine = powershell(
    `(Get-CimInstance Win32_Process -Filter "ProcessId=${child.pid}").CommandLine`,
  );
  report.pid = child.pid;
  report.ports = { page: PAGE_PORT, cdp: CDP_PORT, mcp: MCP_PORT };
  report.identifier = IDENTIFIER;
  writeFileSync(path.join(RUN, "app.json"), JSON.stringify(report, null, 1));
  console.log(
    `[host] READY ${JSON.stringify({ pid: child.pid, mcp: report.mcp, apiBase: report.apiBase, version: report.version })}`,
  );
  if (report.apiBase !== API) throw new Error(`the page talks to ${report.apiBase}, not ${API}`);

  // 4. Keep it up until the stop file appears (or the app exits, or the time runs out).
  const until = Date.now() + MAX_HOURS * 3600_000;
  while (running() && !existsSync(STOP_FILE) && Date.now() < until) await sleep(2000);
} finally {
  // 5. Quit the way a person does (File > Exit); kill it by its process id when that fails.
  if (running() && d) {
    try {
      await d.key("Escape");
      await d.clickText("File", { sel: "button" });
      await d.clickText("Exit", { sel: "button,[role=menuitem]" });
    } catch {
      /* the kill below */
    }
    const end = Date.now() + 30_000;
    while (running() && Date.now() < end) await sleep(200);
  }
  if (running())
    spawnSync("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], { encoding: "utf8" });
  try {
    d?.close();
  } catch {
    /* gone with the app */
  }
  await page.close();
  flushLog();
  writeFileSync(
    path.join(RUN, "app-exit.json"),
    JSON.stringify(
      {
        at: new Date().toISOString(),
        pid: child.pid,
        exit: child.exitCode,
        mcpHolderAfter: listener(MCP_PORT),
      },
      null,
      1,
    ),
  );
  console.log(`[host] stopped (app ${child.pid}, exit ${child.exitCode})`);
}
