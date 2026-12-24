// The preview lane's app: the real desktop shell under its own QA identity, showing a PRODUCTION build of the page
// (`vite build --mode e2e`, what `tauri build` bundles: the small H.264 check clip is inlined as a `data:` URL there,
// and only there, which is what art-daddy/backlog#294 was about). A dev server never reproduces that bug, so this lane
// never uses one: it serves a built `dist` folder with `vite preview` at the shell's devUrl.
//
// Its own identity (qa skill rule 12, the pattern of ../export/app.mjs): identifier com.artdaddy.qa.preview, link
// scheme artdaddy-qa-preview, the window titled "ArtDaddy QA (test)", the web view's storage in the run folder. The
// shared cargo target holds whoever built last, so the built shell is staged into a folder of its own (the exe copied,
// its sidecars and resources hard-linked) and run from there. The page talks to the export lane's stand-in server
// (../export/backend.mjs: it answers the build check and refuses everything else with 503, /auth/ included), at the
// API address baked into the build (API_PORT).
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

import { connectPage } from "../export/cdp.mjs";
import { root } from "./media.mjs";

export const IDENTIFIER = "com.artdaddy.qa.preview";
export const LINK_SCHEME = "artdaddy-qa-preview";
export const PAGE_PORT = Number(process.env.ARTDADDY_QA_PREVIEW_PAGE_PORT || 5291);
export const CDP_PORT = Number(process.env.ARTDADDY_QA_PREVIEW_CDP_PORT || 9291);
/** The stand-in's port. It is baked into the page at build time (VITE_API_BASE_URL), so builds and runs must agree. */
export const API_PORT = Number(process.env.ARTDADDY_QA_PREVIEW_API_PORT || 8291);
export const MCP_PORT = 19787;
const PAGE_URL = `http://127.0.0.1:${PAGE_PORT}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const shippedConf = () =>
  JSON.parse(readFileSync(path.join(root, "src-tauri", "tauri.conf.json"), "utf8"));

export function tauriConfig() {
  const [win] = shippedConf().app.windows;
  return {
    identifier: IDENTIFIER,
    build: { devUrl: PAGE_URL, beforeDevCommand: "", beforeBuildCommand: "" },
    app: { windows: [{ ...win, title: "ArtDaddy QA (test)" }] },
    plugins: { "deep-link": { desktop: { schemes: [LINK_SCHEME] } } },
  };
}

/** No model key may reach the app or anything it starts: an AI request must fail, never bill. */
export function cleanEnv(extra = {}) {
  const env = { ...process.env };
  for (const key of Object.keys(env))
    if (/AZURE|GOOGLE|OPENAI|VERTEX|ANTHROPIC/i.test(key)) delete env[key];
  return { ...env, ...extra };
}

const sha256 = (file) => createHash("sha256").update(readFileSync(file)).digest("hex");
const git = (...args) =>
  spawnSync("git", ["-C", root, ...args], { encoding: "utf8" }).stdout.trim();

/** Build the page from the worktree as it is checked out now: `vite build --mode e2e` into `outDir`. Returns what
 *  makes it the field's kind of build: whether the check clip is inlined as a `data:` URL. */
export function buildPage(outDir, log) {
  const t0 = Date.now();
  const r = spawnSync(
    process.execPath,
    [
      path.join(root, "node_modules", "vite", "bin", "vite.js"),
      "build",
      "--mode",
      "e2e",
      "--outDir",
      outDir,
      "--emptyOutDir",
      "--logLevel",
      "warn",
    ],
    {
      cwd: root,
      env: cleanEnv({
        VITE_API_BASE_URL: `http://127.0.0.1:${API_PORT}`,
        VITE_E2E_AUTH_BYPASS: "1",
        VITE_SENTRY_DSN: "",
      }),
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
    },
  );
  if (log) writeFileSync(log, `${r.stdout ?? ""}\n${r.stderr ?? ""}`);
  if (r.status !== 0) throw new Error(`vite build failed (${r.status}); see ${log}`);
  const status = git("status", "--short", "--untracked-files=no");
  const info = {
    head: git("rev-parse", "HEAD"),
    trackedChanges: status ? status.split(/\r?\n/) : [],
    builtAt: new Date().toISOString(),
    ms: Date.now() - t0,
    ...inspectDist(outDir),
  };
  writeFileSync(path.join(outDir, "qa-build.json"), JSON.stringify(info, null, 2));
  return info;
}

/** Whether a built page inlines the decode check clips as data: URLs (a production build does; a dev server never), and
 *  which codec each inlined clip carries (its avcC or hvcC box): staging since #101 inlines the H.264 clip, #104 adds
 *  the HEVC one (src/preview/hevcCheck.mp4). */
export function inspectDist(outDir) {
  const assets = path.join(outDir, "assets");
  let inlined = 0;
  let fileClip = [];
  const checkClips = [];
  for (const name of existsSync(assets) ? readdirSync(assets) : []) {
    if (/(h264Calibration|hevcCheck).*\.mp4$/.test(name)) fileClip.push(name);
    if (!name.endsWith(".js")) continue;
    // The clip's ftyp box, base64: "AAAAIGZ0eXBpc29t" (size 32, "ftypisom") follows "data:video/mp4;base64,".
    const text = readFileSync(path.join(assets, name), "utf8");
    inlined += text.split("data:video/mp4;base64,").length - 1;
    for (const m of text.matchAll(/data:video\/mp4;base64,([A-Za-z0-9+/=]+)/g)) {
      const bytes = Buffer.from(m[1], "base64");
      const box = ["avcC", "hvcC"].find((b) => bytes.includes(Buffer.from(b, "latin1"))) ?? null;
      checkClips.push({ asset: name, bytes: bytes.length, box });
    }
  }
  return { dataUrlClips: inlined, clipFiles: fileClip, checkClips };
}

/** Compile the shell with this lane's identity into the shared cargo target, then stage it (exe copied, sidecars and
 *  resources hard-linked) into `dest`, so a later build by anyone else cannot change what this lane runs. */
export function buildShell(dest, log) {
  const t0 = Date.now();
  const r = spawnSync(
    "cargo",
    ["build", "--manifest-path", path.join(root, "src-tauri", "Cargo.toml")],
    {
      cwd: root,
      env: cleanEnv({ TAURI_CONFIG: JSON.stringify(tauriConfig()) }),
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
    },
  );
  if (log) writeFileSync(log, `${r.stdout ?? ""}\n${r.stderr ?? ""}`);
  if (r.status !== 0) throw new Error(`cargo build failed (${r.status}); see ${log}`);
  const target = path.join(
    process.env.CARGO_TARGET_DIR || path.join(root, "src-tauri", "target"),
    "debug",
  );
  const name = shippedConf().mainBinaryName || shippedConf().productName;
  const exe = path.join(target, `${name}.exe`);
  rmSync(dest, { recursive: true, force: true });
  mkdirSync(dest, { recursive: true });
  copyFileSync(exe, path.join(dest, `${name}.exe`));
  const link = (from, to) => {
    if (statSync(from).isDirectory()) {
      mkdirSync(to, { recursive: true });
      for (const e of readdirSync(from)) link(path.join(from, e), path.join(to, e));
    } else linkSync(from, to);
  };
  for (const e of readdirSync(target))
    if (/^artdaddy-.*\.exe$/.test(e)) link(path.join(target, e), path.join(dest, e));
  if (existsSync(path.join(target, "resources")))
    link(path.join(target, "resources"), path.join(dest, "resources"));
  const info = {
    head: git("rev-parse", "HEAD"),
    identifier: IDENTIFIER,
    builtExe: exe,
    stagedExe: path.join(dest, `${name}.exe`),
    exeSha256: sha256(path.join(dest, `${name}.exe`)),
    ms: Date.now() - t0,
    builtAt: new Date().toISOString(),
  };
  writeFileSync(path.join(dest, "build.json"), JSON.stringify(info, null, 2));
  return info;
}

/** Serve a built page at the shell's devUrl. */
export async function startPage(dist) {
  if (!existsSync(path.join(dist, "index.html"))) throw new Error(`no built page in ${dist}`);
  const { preview } = await import("vite");
  const server = await preview({
    root,
    configFile: false,
    logLevel: "warn",
    build: { outDir: dist },
    preview: { host: "127.0.0.1", port: PAGE_PORT, strictPort: true },
  });
  return { url: PAGE_URL, close: () => server.close() };
}

/** The process listening on `port` (the MCP port by default), or null. */
export function mcpPortHolder(port = MCP_PORT) {
  const r = spawnSync(
    "powershell",
    [
      "-NoProfile",
      "-Command",
      `(Get-NetTCPConnection -LocalPort ${port} -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1).OwningProcess`,
    ],
    { encoding: "utf8" },
  );
  const pid = Number(r.stdout.trim());
  return Number.isFinite(pid) && pid > 0 ? pid : null;
}

/** A process's image name and command line, to tell an ArtDaddy from another program on the MCP port. */
export function processInfo(pid) {
  const r = spawnSync(
    "powershell",
    [
      "-NoProfile",
      "-Command",
      `Get-CimInstance Win32_Process -Filter "ProcessId=${Number(pid)}" | ForEach-Object { "$($_.Name)|$($_.CommandLine)" }`,
    ],
    { encoding: "utf8" },
  );
  const [name = "", command = ""] = (r.stdout || "").trim().split("|");
  return { pid, name, command: command.slice(0, 300) };
}

/** The app's MCP door, opened by this lane. The page asks for the shipped port (19787) when it starts; when another
 *  program (an eval host, say) already listens there, that fails, and the lane opens the same door on SIDE_MCP_PORT
 *  through the shell's own command (mcp_start takes a port; a second call while running changes nothing). Returns the
 *  port the app listens on. */
export const SIDE_MCP_PORT = Number(process.env.ARTDADDY_QA_PREVIEW_MCP_PORT || 19791);
export async function openMcpDoor(d) {
  await sleep(1500);
  const status = await d.eval(
    `window.__TAURI_INTERNALS__.invoke('mcp_start', { port: ${SIDE_MCP_PORT} })`,
  );
  if (!status?.running)
    throw new Error(`the app's MCP door did not open: ${JSON.stringify(status)}`);
  return Number(status.port);
}

export function otherApps() {
  const r = spawnSync(
    "powershell",
    [
      "-NoProfile",
      "-Command",
      'Get-Process artdaddy -ErrorAction SilentlyContinue | ForEach-Object { "$($_.Id)|$($_.Path)" }',
    ],
    { encoding: "utf8" },
  );
  return (r.stdout || "")
    .split(/\r?\n/)
    .filter(Boolean)
    .map((l) => ({ pid: Number(l.split("|")[0]), path: l.split("|")[1] }));
}

// The shipped window's own WebView2 arguments, kept beside the debugging port so the web view runs as it does for users,
// and --mute-audio: the test clips carry a tone, and the PC's speakers belong to the person using it. The sound is still
// decoded and scheduled; only its output is silenced.
const SHIPPED_ARGS =
  "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection --autoplay-policy=no-user-gesture-required --mute-audio";

export class App {
  constructor(exe, runDir, label) {
    this.exe = exe;
    this.runDir = runDir;
    this.label = label;
    this.webviewDir = path.join(runDir, `webview-${label}`);
    this.child = null;
    this.launches = [];
    this.console = [];
    mkdirSync(this.webviewDir, { recursive: true });
  }

  get pid() {
    return this.child?.pid ?? null;
  }

  running() {
    return !!this.child && this.child.exitCode === null && this.child.signalCode === null;
  }

  async launch() {
    if (this.running()) throw new Error("the app is already running");
    const t0 = performance.now();
    const log = path.join(this.runDir, `app-${this.label}-${this.launches.length + 1}.log`);
    const child = spawn(this.exe, [], {
      cwd: path.dirname(this.exe),
      env: cleanEnv({
        WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${CDP_PORT} ${SHIPPED_ARGS}`,
        WEBVIEW2_USER_DATA_FOLDER: this.webviewDir,
        RUST_LOG: process.env.RUST_LOG || "info",
      }),
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: false,
    });
    const chunks = [];
    child.stdout.on("data", (d) => chunks.push(d));
    child.stderr.on("data", (d) => chunks.push(d));
    const launch = { pid: child.pid, at: new Date().toISOString(), log };
    // How the process ended: an exit code says whether it quit by itself, a signal whether it was killed. A crash on
    // Windows ends with an NTSTATUS code (0xC0000005 is 3221225477, heap corruption 0xC0000374 is 3221226356).
    child.on("exit", (code, signal) => {
      writeFileSync(log, Buffer.concat(chunks));
      launch.exit = { code, signal, at: new Date().toISOString() };
    });
    this.child = child;
    const d = await connectPage(CDP_PORT, 120_000, () => !this.running());
    this.d = d;
    // The page's own console (console.debug included), kept whole for the report: the preview's decisions
    // ("[mediaProxy] proxy check ... needsProxy=", "[resolve] using original", "[resolve] preview via proxy") are the
    // app's own record of what it chose.
    d.onEvent = (m) => {
      if (m.method === "Runtime.consoleAPICalled") {
        const text = (m.params?.args ?? []).map((a) => a.value ?? a.description ?? "").join(" ");
        this.console.push({ at: Date.now(), type: m.params?.type, text: text.slice(0, 600) });
      } else if (m.method === "Runtime.exceptionThrown") {
        const e = m.params?.exceptionDetails;
        this.console.push({
          at: Date.now(),
          type: "exception",
          text: String(e?.exception?.description ?? e?.text ?? "").slice(0, 600),
        });
      }
    };
    await d.waitFor(
      `[...document.querySelectorAll('button')].some(b => (b.innerText ?? '').trim() === 'File')`,
      180_000,
    );
    const ms = Math.round(performance.now() - t0);
    this.launches.push(Object.assign(launch, { ms }));
    return { d, ms };
  }

  /** Close the window the way a person does (WM_CLOSE, no /F), and wait for the process to end. */
  async close(ms = 30_000) {
    if (!this.running()) return true;
    try {
      this.d?.close();
    } catch {
      /* gone */
    }
    spawnSync("taskkill.exe", ["/PID", String(this.child.pid)], { encoding: "utf8" });
    const end = Date.now() + ms;
    while (this.running() && Date.now() < end) await sleep(200);
    return !this.running();
  }

  kill() {
    if (!this.child?.pid) return;
    try {
      this.d?.close();
    } catch {
      /* gone */
    }
    spawnSync("taskkill.exe", ["/PID", String(this.child.pid), "/T", "/F"], { encoding: "utf8" });
  }

  async stop() {
    if (!this.running()) return;
    if (!(await this.close(20_000))) this.kill();
    const end = Date.now() + 15_000;
    while (this.running() && Date.now() < end) await sleep(200);
  }

  /** The app's console lines since `since` (Date.now() clock) matching `re`. */
  lines(re, since = 0) {
    return this.console.filter((l) => l.at >= since && re.test(l.text)).map((l) => l.text);
  }
}

// ---- MCP, the app's own door for another program (port 19787, or the lane's side port), as
// previewColdStart.desktop.mjs drives it.
export class Mcp {
  constructor(port = MCP_PORT) {
    this.port = port;
    this.id = 0;
    this.session = null;
  }
  async rpc(method, params) {
    const headers = {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    };
    if (this.session) headers["mcp-session-id"] = this.session;
    const res = await fetch(`http://127.0.0.1:${this.port}/mcp`, {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", id: ++this.id, method, params }),
    });
    this.session = res.headers.get("mcp-session-id") ?? this.session;
    const text = await res.text();
    const json =
      text.startsWith("event:") || text.startsWith("data:")
        ? JSON.parse(
            text
              .split(/\r?\n/)
              .find((l) => l.startsWith("data:"))
              .slice(5),
          )
        : text
          ? JSON.parse(text)
          : null;
    return json;
  }
  async connect(ms = 60_000) {
    const end = Date.now() + ms;
    for (;;) {
      try {
        await this.rpc("initialize", {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "qa-preview-lane", version: "1" },
        });
        return;
      } catch (e) {
        if (Date.now() > end) throw new Error(`the app's MCP door never answered: ${e.message}`);
        await sleep(500);
      }
    }
  }
  async tool(name, args) {
    const out = await this.rpc("tools/call", { name, arguments: args });
    const text = out?.result?.content?.[0]?.text ?? JSON.stringify(out);
    if (out?.result?.isError) throw new Error(`${name} failed: ${text.slice(0, 400)}`);
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }
}

// ---- A second CDP connection to the page, in flatten mode, attached to its workers: the preview's video reads run in
// its worker, so the worker's network requests (each byte range of a video) and console are seen here. `prepare` is an
// expression to evaluate in each worker before its own code runs; `ask` evaluates one in every worker alive now and gives
// their answers. `network: false` leaves the requests alone (a run that measures memory does not want them kept).
export async function watchWorkers(port = CDP_PORT, { prepare = null, network = true } = {}) {
  const targets = await fetch(`http://127.0.0.1:${port}/json`).then((r) => r.json());
  const page = targets.find((t) => t.type === "page");
  if (!page) throw new Error("no page target");
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => {
    ws.onopen = res;
    ws.onerror = () => rej(new Error("CDP websocket failed"));
  });
  let id = 0;
  const pending = new Map();
  const workers = new Set();
  const requests = [];
  const workerConsole = [];
  const send = (method, params = {}, sessionId) =>
    new Promise((res, rej) => {
      const mid = ++id;
      pending.set(mid, { res, rej });
      ws.send(JSON.stringify({ id: mid, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) {
      const p = pending.get(m.id);
      pending.delete(m.id);
      m.error ? p.rej(new Error(JSON.stringify(m.error))) : p.res(m.result);
      return;
    }
    if (m.method === "Target.attachedToTarget") {
      const sid = m.params.sessionId;
      if (m.params.targetInfo?.type === "worker") workers.add(sid);
      void (async () => {
        if (network) await send("Network.enable", {}, sid).catch(() => {});
        await send("Runtime.enable", {}, sid).catch(() => {});
        if (prepare) await send("Runtime.evaluate", { expression: prepare }, sid).catch(() => {});
        await send("Runtime.runIfWaitingForDebugger", {}, sid).catch(() => {});
      })();
    } else if (m.method === "Target.detachedFromTarget") {
      workers.delete(m.params.sessionId);
    } else if (m.method === "Network.requestWillBeSent") {
      const r = m.params.request;
      requests.push({
        at: Date.now(),
        worker: !!m.sessionId,
        url: r.url,
        range: r.headers?.Range ?? r.headers?.range ?? null,
      });
      if (requests.length > 200_000) requests.splice(0, 50_000);
    } else if (m.method === "Runtime.consoleAPICalled" && m.sessionId) {
      workerConsole.push({
        at: Date.now(),
        type: m.params.type,
        text: (m.params.args ?? [])
          .map((a) => a.value ?? a.description ?? "")
          .join(" ")
          .slice(0, 600),
      });
    } else if (m.method === "Runtime.exceptionThrown" && m.sessionId) {
      workerConsole.push({
        at: Date.now(),
        type: "exception",
        text: String(m.params.exceptionDetails?.exception?.description ?? "").slice(0, 600),
      });
    }
  };
  if (network) await send("Network.enable");
  await send("Target.setAutoAttach", {
    autoAttach: true,
    waitForDebuggerOnStart: true,
    flatten: true,
  });
  const ask = async (expression) => {
    const asked = [...workers].map((sid) =>
      send("Runtime.evaluate", { expression, returnByValue: true }, sid).then(
        (r) => r?.result?.value ?? null,
        () => null,
      ),
    );
    // A worker that ends while it is asked never answers.
    const late = new Promise((r) => setTimeout(() => r(null), 5000));
    return (await Promise.all(asked.map((a) => Promise.race([a, late])))).filter((v) => v !== null);
  };
  return { requests, workerConsole, ask, close: () => ws.close() };
}

// ---- Memory of the app and every process under it (its WebView2 browser, renderers, GPU process), sampled by
// memSampler.ps1 into a JSON-lines file until the app ends or the sampler is stopped. With `stopAtMB` the sampler ends the
// app once its private bytes reach that many MB (a build that can take more memory than the PC has).
export function startMemSampler(pid, out, intervalMs = 1000, stopAtMB = 0) {
  const child = spawn(
    "powershell",
    [
      "-NoProfile",
      "-ExecutionPolicy",
      "Bypass",
      "-File",
      path.join(root, "e2e", "desktop", "preview", "memSampler.ps1"),
      "-RootPid",
      String(pid),
      "-Out",
      out,
      "-IntervalMs",
      String(intervalMs),
      "-StopAtMB",
      String(stopAtMB),
    ],
    { stdio: "ignore", windowsHide: true },
  );
  return {
    // A sampler that has ended by itself (the app ended, or it ended the app) must not be ended again: its pid may
    // belong to another program by now.
    stop: () => {
      if (child.exitCode === null && child.signalCode === null)
        spawnSync("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"]);
    },
  };
}

/** The samples of the memory file between two Date.now() times. */
export function memRows(file, from, to) {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split(/\r?\n/)
    .filter(Boolean)
    .map((l) => {
      try {
        return JSON.parse(l);
      } catch {
        return null;
      }
    })
    .filter((r) => r && r.t >= from && r.t <= to);
}

/** The same samples summed up: peak and mean of each measure. */
export function memWindow(file, from, to) {
  const rows = memRows(file, from, to);
  if (!rows.length) return null;
  const stat = (k) => ({
    peak: Math.max(...rows.map((r) => r[k])),
    mean: Math.round(rows.reduce((s, r) => s + r[k], 0) / rows.length),
  });
  return {
    samples: rows.length,
    processes: Math.max(...rows.map((r) => r.n)),
    privMB: stat("privMB"),
    wsMB: stat("wsMB"),
    gpuDedMB: stat("gpuDedMB"),
    gpuShMB: stat("gpuShMB"),
  };
}
