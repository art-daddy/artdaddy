// Helpers for the many-thumbnails lane: this run's own identity, each build's page server, the app and its MCP door,
// what the library, the timeline and the source monitor show, and whose picture that is.
import { execFile, execFileSync, spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const HERE = path.dirname(fileURLToPath(import.meta.url));
export const PAGE_PORT = 5348;
export const CDP_PORT = 9348;
export const API_PORT = 8348;
Object.assign(process.env, {
  ARTDADDY_QA_EXPORT_IDENTIFIER: "com.artdaddy.qa.qa348",
  ARTDADDY_QA_EXPORT_LINK_SCHEME: "artdaddy-qa-qa348",
  ARTDADDY_QA_EXPORT_PAGE_PORT: String(PAGE_PORT),
  ARTDADDY_QA_EXPORT_API_PORT: String(API_PORT),
  ARTDADDY_QA_EXPORT_WINDOW_TITLE: "ArtDaddy QA (test)",
  CDP_PORT: String(CDP_PORT),
});
export const appLane = await import("../export/app.mjs");
export const { startBackend } = await import("../export/backend.mjs");

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const ps = (command) => execFileSync("powershell", ["-NoProfile", "-Command", command], { encoding: "utf8" }).trim();
export const listener = (port) =>
  Number(ps(`(Get-NetTCPConnection -LocalPort ${port} -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1).OwningProcess`) || 0);

export async function freePorts(ports, ms = 90_000) {
  for (const port of ports) {
    const end = Date.now() + ms;
    while (listener(port)) {
      if (Date.now() > end) throw new Error(`port ${port} is taken by pid ${listener(port)}`);
      await sleep(1000);
    }
  }
}

export function logger(runDir) {
  mkdirSync(runDir, { recursive: true });
  return (m) => {
    const line = `${new Date().toISOString()} ${m}`;
    console.log(line);
    appendFileSync(path.join(runDir, "driver.log"), `${line}\n`);
  };
}

export const psFile = (script, args = []) =>
  execFileSync("powershell", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", path.join(HERE, script), ...args], {
    encoding: "utf8",
  }).trim();

export const psFileAsync = (script, args = [], timeout = 90_000) =>
  new Promise((resolve) => {
    execFile(
      "powershell",
      ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", path.resolve(HERE, script), ...args],
      { encoding: "utf8", timeout, windowsHide: true },
      (err, stdout, stderr) => resolve({ out: String(stdout ?? "").trim(), err: err ? String(stderr || err).slice(0, 600) : null }),
    );
  });

export const psSpawn = (script, args) =>
  spawn("powershell", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", path.join(HERE, script), ...args], {
    stdio: "ignore",
    windowsHide: true,
  });

/** The page of one build: its own Vite server over that checkout's src, hot reload off, its own pre-bundle cache. */
export async function startPage(pageRoot, apiBase, cacheDir) {
  Object.assign(process.env, { VITE_API_BASE_URL: apiBase, VITE_E2E_AUTH_BYPASS: "1", VITE_SENTRY_DSN: "" });
  // Tailwind finds its config and sources from the working folder.
  process.chdir(pageRoot);
  const vite = pathToFileURL(path.join(appLane.root, "node_modules", "vite", "dist", "node", "index.js")).href;
  const { createServer } = await import(vite);
  const server = await createServer({
    root: pageRoot,
    configFile: path.join(pageRoot, "vite.config.ts"),
    mode: "development",
    logLevel: "warn",
    cacheDir,
    server: {
      host: "127.0.0.1",
      port: PAGE_PORT,
      strictPort: true,
      hmr: false,
      ws: false,
      fs: { allow: [pageRoot, path.join(appLane.root, "node_modules"), path.dirname(cacheDir)] },
    },
  });
  await server.listen();
  return server;
}

// ---------------------------------------------------------------------------------------------- pictures
const colours = new Map();
const run = (ffmpeg, args) =>
  new Promise((resolve) => {
    execFile(ffmpeg, args, { encoding: "buffer", maxBuffer: 64 * 1024 * 1024, windowsHide: true, timeout: 60_000 }, (err, stdout) =>
      resolve(err ? null : stdout),
    );
  });

/** The colour of a picture or a film's first frame: a patch near its top left, clear of the number in its middle. */
export async function colourOfFile(ffmpeg, file) {
  let st;
  try {
    st = statSync(file);
  } catch {
    return null;
  }
  const key = `${file}|${st.mtimeMs}|${st.size}`;
  if (colours.has(key)) return colours.get(key);
  const raw = await run(ffmpeg, ["-v", "error", "-i", file, "-vf", "crop=iw/10:ih/10:iw/20:ih/20,scale=1:1:flags=area", "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"]);
  const out = raw && raw.length >= 3 ? [raw[0], raw[1], raw[2]] : null;
  if (out) colours.set(key, out);
  return out;
}

export const dist = (a, b) => (a && b ? Math.max(Math.abs(a[0] - b[0]), Math.abs(a[1] - b[1]), Math.abs(a[2] - b[2])) : 999);

export function fileOfSrc(src) {
  if (!src) return null;
  const m = /^https?:\/\/asset\.localhost\/([^?#]*)/.exec(src) ?? /^asset:\/\/localhost\/([^?#]*)/.exec(src);
  return m ? decodeURIComponent(m[1]) : null;
}

/** The nearest film of the manifest by colour, for saying whose picture a wrong one is. */
export function nearest(refs, colour) {
  let best = null;
  for (const [key, c] of Object.entries(refs)) {
    const d = dist(c, colour);
    if (c && (!best || d < best.d)) best = { key, d };
  }
  return best;
}

export async function decodeShot(ffmpeg, file) {
  const head = readFileSync(file);
  const w = head.readUInt32BE(16);
  const h = head.readUInt32BE(20);
  const raw = await run(ffmpeg, ["-v", "error", "-i", file, "-f", "rawvideo", "-pix_fmt", "rgb24", "-"]);
  if (!raw || raw.length < w * h * 3) throw new Error(`cannot decode ${file}`);
  return { w, h, raw };
}

export function meanOf({ w, h, raw }, x0, y0, x1, y1) {
  const sum = [0, 0, 0];
  let n = 0;
  for (let y = Math.max(0, Math.floor(y0)); y < Math.min(h, Math.ceil(y1)); y++)
    for (let x = Math.max(0, Math.floor(x0)); x < Math.min(w, Math.ceil(x1)); x++) {
      const at = (y * w + x) * 3;
      sum[0] += raw[at];
      sum[1] += raw[at + 1];
      sum[2] += raw[at + 2];
      n++;
    }
  return n ? sum.map((v) => Math.round(v / n)) : null;
}

// ---------------------------------------------------------------------------------------------- page reads
export const TILES_JS = `(() => {
  const grid = document.querySelector('.library-grid');
  if (!grid) return [];
  const box = grid.parentElement.getBoundingClientRect();
  return [...grid.querySelectorAll(':scope > button')].map((b) => {
    const key = Object.keys(b).find((k) => k.startsWith('__reactFiber$'));
    let f = key ? b[key] : null;
    while (f && !f.memoizedProps?.node) f = f.return;
    const node = f?.memoizedProps?.node;
    const img = b.querySelector('img');
    const r = b.getBoundingClientRect();
    const ir = img ? img.getBoundingClientRect() : null;
    return {
      path: node?.path ?? null, name: node?.name ?? null,
      src: img ? img.getAttribute('src') : null,
      drawn: !!img && img.complete && img.naturalWidth > 0,
      offline: /Media Offline/i.test(b.innerText),
      preparing: !!b.querySelector('[data-testid="tile-preparing"]'),
      x: r.x, y: r.y, w: r.width, h: r.height,
      img: ir ? { x: ir.x, y: ir.y, w: ir.width, h: ir.height } : null,
      seen: r.top >= box.top - 1 && r.bottom <= box.bottom + 1,
    };
  });
})()`;

export const COUNT_JS = `(() => {
  const imgs = [...document.querySelectorAll('.library-grid > button img')];
  return [document.querySelectorAll('.library-grid > button').length, imgs.length, imgs.filter((i) => i.complete && i.naturalWidth > 0).length];
})()`;

export const CLIPS_JS = `(() => [...document.querySelectorAll('[data-clip-id]')].map((e) => {
  const img = e.querySelector('img');
  const r = e.getBoundingClientRect();
  return { id: e.getAttribute('data-clip-id'), title: e.title, text: e.innerText.slice(0, 120),
    src: img ? img.getAttribute('src') : null, drawn: !!img && img.complete && img.naturalWidth > 0,
    x: r.x, y: r.y, w: r.width, h: r.height };
}))()`;

export const MON_JS = `(() => {
  const tabs = [...document.querySelectorAll('[role=tablist][aria-label="preview tabs"] [role=tab]')]
    .map((t) => ({ label: t.innerText.trim(), selected: t.getAttribute('aria-selected') === 'true' }));
  const wrap = document.querySelector('div.absolute.inset-0.z-20.bg-black');
  if (!wrap) return { tabs, open: false };
  const v = wrap.querySelector('video');
  const img = wrap.querySelector('img');
  const r = (v || img || wrap).getBoundingClientRect();
  return { tabs, open: true, text: wrap.innerText.trim().slice(0, 300),
    video: v ? { src: v.currentSrc || v.src, ready: v.readyState, vw: v.videoWidth, vh: v.videoHeight, t: v.currentTime, error: v.error ? v.error.code : null } : null,
    img: img ? { src: img.getAttribute('src'), drawn: img.complete && img.naturalWidth > 0 } : null,
    rect: { x: r.x, y: r.y, w: r.width, h: r.height } };
})()`;

/** Long tasks, timer gaps, media loads and visibility of this page load. */
export const PROBE_JS = `(() => {
  if (window.__qa) return 'there';
  window.__qa = { long: [], gaps: [], loads: [], vis: [document.visibilityState] };
  document.addEventListener("visibilitychange", () => window.__qa.vis.push(document.visibilityState));
  new PerformanceObserver((list) => { for (const e of list.getEntries()) window.__qa.long.push([Math.round(e.startTime), Math.round(e.duration)]); }).observe({ type: "longtask" });
  let last = performance.now();
  setInterval(() => { const now = performance.now(); if (now - last > 300) window.__qa.gaps.push([Math.round(last), Math.round(now - last)]); last = now; }, 100);
  document.addEventListener("loadstart", (e) => { const t = e.target; if (t?.tagName === "VIDEO" || t?.tagName === "AUDIO") window.__qa.loads.push([Math.round(performance.now()), t.tagName, (t.currentSrc || t.src || "").slice(-60)]); }, true);
  return 'installed';
})()`;

export const rectCentre = (r) => ({ x: r.x + r.w / 2, y: r.y + r.h / 2 });

// ---------------------------------------------------------------------------------------------- the app
export class Qa {
  constructor({ label, pageRoot, scratch, runDir, say, ffmpeg, version }) {
    Object.assign(this, { label, pageRoot, scratch, runDir, say, ffmpeg, version });
    this.dir = path.join(runDir, label);
    mkdirSync(this.dir, { recursive: true });
    this.projects = [];
    this.shots = 0;
    this.rpcId = 0;
    this.session = null;
  }

  async start() {
    await freePorts([19787, CDP_PORT, PAGE_PORT, API_PORT]);
    this.backend = await startBackend(API_PORT);
    // A repeat run of a build (head2, base2) starts from the same pre-bundle cache as its first.
    this.server = await startPage(this.pageRoot, this.backend.url, path.join(this.scratch, `vite-${this.label.replace(/\d+$/, "")}`));
    this.app = new appLane.App(this.dir);
    const { d, ms } = await this.app.launch(this.label);
    this.launchMs = ms;
    this.say(`${this.label}: app pid ${this.app.pid} up in ${ms} ms from ${appLane.exePath()}`);
    await d.eval(`localStorage.setItem("artdaddy.speech_model_declined.v1", JSON.stringify({ at: Date.now(), version: "artdaddy@${this.version}" }))`);
    let door = 0;
    for (let i = 0; i < 90 && !(door = listener(19787)); i++) await sleep(1000);
    if (door !== this.app.pid) throw new Error(`19787 is held by pid ${door}, not this app ${this.app.pid}`);
    await this.rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "qa-348", version: "1" } });
    this.cmdline = ps(`(Get-CimInstance Win32_Process -Filter "ProcessId=${this.app.pid}").CommandLine`);
    this.title = ps(`(Get-Process -Id ${this.app.pid}).MainWindowTitle`);
    this.say(`${this.label}: window "${this.title}" cmdline ${this.cmdline}`);
  }

  get pid() {
    return this.app.pid;
  }

  d() {
    return this.app.alive();
  }

  async eval(expr) {
    return (await this.d()).eval(expr);
  }

  rpc(method, params) {
    const body = JSON.stringify({ jsonrpc: "2.0", id: ++this.rpcId, method, params });
    const headers = { "content-type": "application/json", accept: "application/json, text/event-stream", "content-length": Buffer.byteLength(body) };
    if (this.session) headers["mcp-session-id"] = this.session;
    return new Promise((resolve, reject) => {
      const req = http.request("http://127.0.0.1:19787/mcp", { method: "POST", headers }, (res) => {
        const sid = res.headers["mcp-session-id"];
        if (sid) this.session = Array.isArray(sid) ? sid[0] : sid;
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (c) => (text += c));
        res.on("end", () => {
          try {
            resolve(text ? JSON.parse(text) : null);
          } catch {
            resolve({ raw: text.slice(0, 2000) });
          }
        });
      });
      req.on("error", reject);
      req.setTimeout(0);
      req.end(body);
    });
  }

  async call(name, args = {}) {
    if (/^(generate_|video_ask$|video_find_moment$|web_search$|youtube_search$)/.test(name)) throw new Error(`refusing ${name}`);
    const out = await this.rpc("tools/call", { name, arguments: args });
    const text = (out?.result?.content ?? []).filter((c) => c.type === "text").map((c) => c.text).join("\n");
    try {
      return JSON.parse(text);
    } catch {
      return { raw: text.slice(0, 500), error: out?.error };
    }
  }

  async newProject(suffix) {
    const made = await this.call("manage_project", { action: "create", name: `sweep_qa348_${this.label}_${suffix}`, aspect: "16:9" });
    const id = made?.created;
    if (!/^sweep_qa348_[a-z0-9_]+$/.test(String(id))) throw new Error(`no project: ${JSON.stringify(made).slice(0, 300)}`);
    this.projects.push(id);
    await (await this.d()).waitFor(`!!document.querySelector('[data-artdaddy-drop="library"]')`, 60_000).catch(async () => {
      await this.eval(`import('/src/store/panes.ts').then(({ usePanes }) => usePanes.getState().setVisible("library", true))`);
      await (await this.d()).waitFor(`!!document.querySelector('[data-artdaddy-drop="library"]')`, 30_000);
    });
    await sleep(3000);
    return id;
  }

  projectDir(id) {
    return path.join(process.env.APPDATA, "ArtDaddy-test", "projects", id);
  }

  posterCount(id) {
    let n = 0;
    const walk = (dir) => {
      let entries = [];
      try {
        entries = readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        if (e.isDirectory()) walk(path.join(dir, e.name));
        else if (/\.jpe?g$/i.test(e.name)) n += 1;
      }
    };
    walk(path.join(this.projectDir(id), "internals", "cache", "posters"));
    return n;
  }

  async library() {
    const r = await this.call("library_op", { action: "list" });
    return r?.clips ?? [];
  }

  tiles() {
    return this.eval(TILES_JS);
  }

  async tile(match) {
    return (await this.tiles()).find(match) ?? null;
  }

  clips() {
    return this.eval(CLIPS_JS);
  }

  monitor() {
    return this.eval(MON_JS);
  }

  async waitUntil(fn, ms, every = 500) {
    const t0 = Date.now();
    let last;
    for (;;) {
      try {
        const v = await fn();
        if (v) return { ok: true, ms: Date.now() - t0, v };
        last = v;
      } catch (e) {
        last = String(e).slice(0, 200);
      }
      if (Date.now() - t0 > ms) return { ok: false, ms: Date.now() - t0, v: last };
      await sleep(every);
    }
  }

  async shot(name) {
    const file = path.join(this.dir, `${String(++this.shots).padStart(2, "0")}-${name}.png`);
    try {
      await (await this.d()).screenshot(file);
    } catch (e) {
      this.say(`${this.label}: screenshot ${name} failed: ${String(e).slice(0, 200)}`);
      return null;
    }
    return file;
  }

  async mouse(type, x, y, extra = {}) {
    await (await this.d()).cdp.send("Input.dispatchMouseEvent", { type, x, y, button: "left", ...extra });
  }

  async click(x, y, { count = 1, button = "left" } = {}) {
    await this.mouse("mouseMoved", x, y, { button: "none" });
    for (let i = 1; i <= count; i++) {
      await this.mouse("mousePressed", x, y, { button, clickCount: i });
      await this.mouse("mouseReleased", x, y, { button, clickCount: i });
    }
    await sleep(150);
  }

  async drag(from, to) {
    await this.mouse("mouseMoved", from.x, from.y, { button: "none" });
    await this.mouse("mousePressed", from.x, from.y, { clickCount: 1 });
    for (let i = 1; i <= 12; i++) {
      await this.mouse("mouseMoved", from.x + ((to.x - from.x) * i) / 12, from.y + ((to.y - from.y) * i) / 12, { buttons: 1 });
      await sleep(30);
    }
    await this.mouse("mouseReleased", to.x, to.y, { clickCount: 1 });
    await sleep(300);
  }

  async wheel(x, y, deltaY) {
    await this.mouse("mouseWheel", x, y, { button: "none", deltaX: 0, deltaY });
    await sleep(200);
  }

  /** A context-menu item by its own words (the ✓ of a checked one is not part of them). */
  async menu(label) {
    const d = await this.d();
    const c = await d.waitFor(
      `(() => { const e = [...document.querySelectorAll('[role=menuitem]')].find((m) => m.textContent.replace('✓', '').trim() === ${JSON.stringify(label)});
        if (!e) return null; const r = e.getBoundingClientRect(); return r.width ? { x: r.x + r.width / 2, y: r.y + r.height / 2 } : null; })()`,
      8000,
    );
    await this.click(c.x, c.y);
  }

  menuItems() {
    return this.eval(`[...document.querySelectorAll('[role=menuitem]')].map((m) => m.textContent.replace('✓', '').trim())`);
  }

  /** The OS file dialog the app opened, answered with `file`. */
  dialog(title, file) {
    return psFileAsync(path.join("..", "export", "nativeDialog.ps1"), ["-ProcessId", String(this.pid), "-Kind", "save", "-Title", title, "-Path", file], 90_000);
  }

  sweepDialogs() {
    return psFileAsync(path.join("..", "export", "nativeDialog.ps1"), ["-ProcessId", String(this.pid), "-Kind", "sweep"], 60_000);
  }

  focusNews() {
    return this.eval(`window.dispatchEvent(new Event("focus"))`);
  }

  /** A real Explorer-style drag of `file` onto the page point (x, y), when this PC can be given the mouse; else the
   *  native event the app would get from it. Says which. */
  async drop(file, x, y, { realMouse }) {
    if (realMouse) {
      const at = psFile("window.ps1", ["-ProcessId", String(this.pid), "-Do", "place"]).split(/\s+/).map(Number);
      const dpr = await this.eval("window.devicePixelRatio");
      const sx = Math.round(at[0] + x * dpr);
      const sy = Math.round(at[1] + y * dpr);
      const under = Number(psFile("window.ps1", ["-Do", "at", "-X", String(sx), "-Y", String(sy)]));
      if (under === this.pid) {
        const r = await psFileAsync(path.join("..", "osDrop.ps1"), ["-File", file, "-X", String(sx), "-Y", String(sy), "-Process", "artdaddy"], 60_000);
        return { how: "os-drag", out: r.out.slice(-300), err: r.err };
      }
      this.say(`${this.label}: point ${sx},${sy} is pid ${under}, not the app; using the drop event`);
    }
    const dpr = await this.eval("window.devicePixelRatio");
    const r = await this.eval(
      `window.__TAURI_INTERNALS__.invoke('plugin:event|emit_to', { target: { kind: 'Webview', label: 'main' }, event: 'tauri://drag-drop', payload: { paths: ${JSON.stringify([file])}, position: { x: ${Math.round(x * dpr)}, y: ${Math.round(y * dpr)} } } }).then(() => 'sent', (e) => 'refused: ' + e)`,
    );
    return { how: "drop-event", out: r };
  }

  async stop() {
    try {
      const drv = await this.d();
      if (this.projects.length) {
        await drv.eval(`history.pushState({}, "", "/"); dispatchEvent(new PopStateEvent("popstate"))`);
        await sleep(4000);
        for (const id of this.projects) {
          const r = await (await this.d()).eval(`import('/src/store/projects.ts').then(async ({ useProjects }) => {
            await useProjects.getState().refresh();
            await useProjects.getState().removePermanently(${JSON.stringify(id)});
            return 'ok';
          }, (e) => 'threw: ' + String(e))`);
          this.say(`${this.label}: removed ${id}: ${r}`);
        }
      }
    } catch (e) {
      this.say(`${this.label}: project removal: ${String(e).slice(0, 200)}`);
    }
    await this.app?.stop().catch((e) => this.say(`stop: ${e}`));
    await this.server?.close().catch(() => {});
    await this.backend?.close().catch(() => {});
    for (const id of this.projects) {
      const dir = this.projectDir(id);
      if (/^sweep_qa348_[a-z0-9_]+$/.test(id) && existsSync(dir)) rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
    }
  }
}

export const writeJson = (file, value) => writeFileSync(file, JSON.stringify(value, null, 1));
