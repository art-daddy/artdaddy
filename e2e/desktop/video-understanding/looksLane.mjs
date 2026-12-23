// What the looks QA lanes share (looksTimeline.desktop.mjs for timeline looks, looksMedia.desktop.mjs for media looks;
// art-daddy/backlog#273): an outside agent with a look's patience, a spy on the processes the page asks the app to run,
// a probe of the processes the app really runs, the in-app chat with pre-written replies, and the report.
//
// Nothing here calls a model, a vendor or a paid tool: the MCP client calls only the free, local tools a lane names, and
// the in-app chat's replies come from the lane's stand-in (../generation/standIn.mjs).
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";

import { record } from "../../lib/timing.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** The lanes' app opens its MCP door on a port of its own (../uisweep/mcpPort.mjs), never the installed app's 19787: the
 *  owner's app may hold that one, and every agent on the PC that speaks to ArtDaddy goes there. */
export const LANE_MCP_PORT = Number(process.env.ARTDADDY_QA_LOOKS_MCP_PORT || 19807);
export const MCP_URL = `http://127.0.0.1:${LANE_MCP_PORT}/mcp`;
/** The lab's test set (the media are too large for the repository): ARTDADDY_LAB_DIR/testsets/looks. Besides the files of
 *  its README, the lanes read two made for them (testsets/looks/qa/), each made once with the app's shipped ffmpeg:
 *  - longgop_1080p60_30min.mp4: `-f lavfi -i testsrc2=size=1920x1080:rate=60:duration=1800 -c:v libx264 -preset superfast
 *    -pix_fmt yuv420p -x264-params keyint=infinite:scenecut=0 -movflags +faststart` (one keyframe: every seek decodes from
 *    the first frame, so a look deep in it runs past the 5-minute bound on a read tool);
 *  - pq8_1440p60_20s.mkv: `-f lavfi -i testsrc2=size=2560x1440:rate=60:duration=20 -f lavfi -i sine=frequency=440:
 *    sample_rate=48000:duration=20 -vf setparams=color_primaries=bt2020:color_trc=smpte2084:colorspace=bt2020nc:range=tv
 *    -c:v libx264 -preset veryfast -pix_fmt yuv420p -g 120 -x264-params colorprim=bt2020:transfer=smpte2084:
 *    colormatrix=bt2020nc -c:a aac -b:a 128k -shortest` (8 bits, but HDR: the least typical member of the copy rule). */
export const LAB = process.env.ARTDADDY_LAB_DIR || "";
export const TESTSET = LAB ? path.join(LAB, "testsets", "looks") : "";
export const PANE = 'section[aria-label="Assistant"]';
export const COMPOSER = 'textarea[placeholder="Message the editor…"]';
export const STOP_SHOWN = `[...document.querySelectorAll('button')].some((b) => (b.innerText ?? '').trim() === '⏹ Stop')`;

/** One HTTP POST with no time limit of its own (Node's fetch gives up on an answer after 300 s, which once read as the
 *  app's own limit), unless `ms` is given. */
function post(body, headers, ms) {
  return new Promise((resolve) => {
    const data = Buffer.from(JSON.stringify(body));
    const u = new URL(MCP_URL);
    let timer = null;
    const req = http.request(
      {
        hostname: u.hostname,
        port: u.port,
        path: u.pathname,
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "content-length": data.length,
          ...headers,
        },
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          clearTimeout(timer);
          resolve({
            status: res.statusCode,
            headers: res.headers,
            text: Buffer.concat(chunks).toString("utf8"),
          });
        });
        res.on("error", (e) => {
          clearTimeout(timer);
          resolve({ status: 0, error: String(e?.message ?? e) });
        });
      },
    );
    req.on("error", (e) => {
      clearTimeout(timer);
      resolve({
        status: 0,
        error: String(e?.message ?? e),
        gaveUp: req.destroyed && req.__gaveUp === true,
      });
    });
    if (ms) {
      timer = setTimeout(() => {
        req.__gaveUp = true;
        req.destroy(new Error(`no answer in ${Math.round(ms / 1000)} s`));
      }, ms);
    }
    req.end(data);
  });
}

/** An outside agent (a chat in another program) speaking MCP to the app's door, calling only `tools`. Every request
 *  goes out only while `guard()` says this run's app holds the lane's port. `start` returns the JSON-RPC id with the answer's
 *  promise, so the agent can press its Stop (`cancel`: MCP's `notifications/cancelled`). */
export function lookClient({ name, tools, guard }) {
  let id = 0;
  let session = null;
  const send = async (body, ms) => {
    if (!guard()) throw new Error("the MCP port is not held by this run's app: no request sent");
    const out = await post(body, session ? { "mcp-session-id": session } : {}, ms);
    if (out.headers?.["mcp-session-id"]) session = out.headers["mcp-session-id"];
    let json = null;
    try {
      json = out.text ? JSON.parse(out.text) : null;
    } catch {
      json = { unparsed: String(out.text).slice(0, 400) };
    }
    return { ...out, json };
  };
  const rpc = (method, params = {}, ms) => send({ jsonrpc: "2.0", id: ++id, method, params }, ms);
  return {
    async initialize() {
      const out = await rpc("initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name, version: "1.0.0" },
      });
      if (out.status === 200)
        await send({ jsonrpc: "2.0", method: "notifications/initialized", params: {} });
      return out;
    },
    async listTools() {
      const out = await rpc("tools/list", {});
      return out.json?.result?.tools ?? [];
    },
    /** Start a call; `{ id, at, done }`, `done` resolving with the parsed answer and `ms` from the start. */
    start(tool, args = {}, ms = 0) {
      if (!tools.has(tool))
        throw new Error(`refusing ${tool}: this lane calls only ${[...tools].join(", ")}`);
      const callId = ++id;
      const at = performance.now();
      const done = send(
        {
          jsonrpc: "2.0",
          id: callId,
          method: "tools/call",
          params: { name: tool, arguments: args },
        },
        ms,
      ).then((out) => ({ ...parseAnswer(out), ms: performance.now() - at }));
      return { id: callId, at, done };
    },
    call(tool, args = {}, ms = 0) {
      return this.start(tool, args, ms).done;
    },
    /** The agent's Stop for one call. */
    cancel(callId, reason = "the user pressed Stop") {
      return send({
        jsonrpc: "2.0",
        method: "notifications/cancelled",
        params: { requestId: callId, reason },
      });
    },
  };
}

/** What a tools/call answer holds: its JSON payload and each image's hash. */
export function parseAnswer(out) {
  const result = out.json?.result;
  const content = Array.isArray(result?.content) ? result.content : [];
  const text =
    content.find((c) => c.type === "text")?.text ?? out.json?.error?.message ?? out.error ?? "";
  let payload = null;
  try {
    payload = JSON.parse(text);
  } catch {
    payload = null;
  }
  const images = content
    .filter((c) => c.type === "image" && typeof c.data === "string")
    .map((c) =>
      createHash("sha256").update(Buffer.from(c.data, "base64")).digest("hex").slice(0, 16),
    );
  return {
    status: out.status,
    isError: result?.isError === true || !!out.json?.error || out.status !== 200,
    rpcError: out.json?.error?.message ?? null,
    transport: out.error ?? null,
    text: String(text),
    payload: payload && typeof payload === "object" ? payload : null,
    images,
  };
}

/** Record every process the page asks the app to run (`sidecar_run`: program, arguments, which door) and every Stop it
 *  sends one (`sidecar_kill`). The page's one way to the app cannot be wrapped from outside (Tauri makes
 *  `__TAURI_INTERNALS__.invoke` read-only), so the lane's page server rewrites the one import of `invoke` in
 *  src/tools/tauri.ts, where every sidecar run starts (`spyPlugin`), to tell `window.__qaSpyHook` of each call; this puts
 *  the hook there and checks that the served module carries it. A run's `t1` is when the app said the process ended. */
export async function installSpy(d) {
  const served = await d
    .eval(
      `fetch('/src/tools/tauri.ts').then((r) => r.text()).then((t) => t.includes('__qaSpyHook') ? 'ok' : 'the served module has no spy', (e) => 'unreadable: ' + e)`,
    )
    .catch((e) => `unreadable: ${e.message}`);
  if (served !== "ok") return served;
  return d.eval(`(() => {
    if (window.__qaSpy) return 'ok';
    const spy = { runs: [], kills: [], n: 0 };
    window.__qaSpyHook = (cmd, args, p) => {
      if (cmd === 'sidecar_run') {
        const r = { n: spy.n++, runId: args && args.runId, program: String(args && args.program),
          args: Array.isArray(args && args.args) ? args.args.map(String) : [], look: !!(args && args.lookWork),
          background: !!(args && args.backgroundWork), export: !!(args && args.exportWork), t0: Date.now(), t1: null, code: null };
        spy.runs.push(r);
        Promise.resolve(p).then((o) => { r.t1 = Date.now(); r.code = o && o.code !== undefined ? o.code : null; },
          () => { r.t1 = Date.now(); r.code = 'threw'; });
      } else if (cmd === 'sidecar_kill') {
        spy.kills.push({ runId: args && args.runId, t: Date.now() });
      }
    };
    window.__qaSpy = spy;
    return 'ok';
  })()`);
}

/** A page driver that survives its connection being closed. scripts/cdp.mjs ends a connection whenever one request waits
 *  past its limit (30 s): the page did not answer for that long (its main thread busy), which a person sees as a frozen
 *  window. Every call here reconnects once (through the app's own proven connection, App.page) and tries again;
 *  `onReconnect` is told, so the stall is recorded rather than ending the run. */
export function resilientPage(app, onReconnect) {
  let d = app.d;
  const closedErr = (e) =>
    /CDP connection closed|CDP connection failed|CDP \S+ timed out/.test(String(e?.message ?? e));
  async function live() {
    if (!d) {
      const t0 = performance.now();
      app.d = null;
      d = await app.page(120_000);
      onReconnect?.(Math.round(performance.now() - t0));
    }
    return d;
  }
  const wrap =
    (name) =>
    async (...args) => {
      let cur = await live();
      try {
        return await cur[name](...args);
      } catch (e) {
        if (!closedErr(e)) throw e;
        d = null;
        cur = await live();
        return await cur[name](...args);
      }
    };
  return {
    eval: wrap("eval"),
    waitFor: wrap("waitFor"),
    click: wrap("click"),
    clickText: wrap("clickText"),
    key: wrap("key"),
    type: wrap("type"),
    screenshot: wrap("screenshot"),
  };
}

/** How long the page takes to answer a trivial question, every few seconds while the lane runs: what a person feels as
 *  the window hanging. Each answer slower than `slowMs` is kept with when it was asked. */
export function startHeartbeat(d, { every = 3000, slowMs = 2000 } = {}) {
  const stalls = [];
  let max = 0;
  let n = 0;
  let stopped = false;
  (async () => {
    while (!stopped) {
      const at = Date.now();
      const t0 = performance.now();
      try {
        await d.eval("1");
      } catch {
        /* recorded by its time */
      }
      const ms = Math.round(performance.now() - t0);
      n += 1;
      max = Math.max(max, ms);
      if (ms > slowMs) stalls.push({ at: new Date(at).toISOString(), ms });
      await sleep(every);
    }
  })();
  return {
    stop() {
      stopped = true;
      return { asked: n, max_ms: max, slow: stalls };
    },
  };
}

const comparable = (p) => {
  const full = path.resolve(p);
  return process.platform === "win32" ? full.toLowerCase() : full;
};
const TAURI_TS = path.resolve(here, "..", "..", "..", "src", "tools", "tauri.ts");
const INVOKE_IMPORT = /^import \{ Channel, invoke \} from "@tauri-apps\/api\/core";(?=\r?$)/gm;

/** A Vite plugin for the lane's page: src/tools/tauri.ts tells `window.__qaSpyHook` of every `invoke` it makes (see
 *  installSpy). It refuses to serve the file when the import is not there exactly once as expected, so a lane can never
 *  run believing it watches what it does not. */
export function spyPlugin() {
  const file = comparable(TAURI_TS);
  return {
    name: "artdaddy-qa-looks-run-spy",
    enforce: "pre",
    transform(code, id) {
      if (comparable(id.split("?")[0]) !== file) return null;
      const found = code.match(INVOKE_IMPORT)?.length ?? 0;
      if (found !== 1)
        throw new Error(
          `src/tools/tauri.ts imports invoke ${found} times in the form the looks lanes expect, not once: not served`,
        );
      return {
        code: code.replace(
          INVOKE_IMPORT,
          'import { Channel, invoke as __qaInvoke } from "@tauri-apps/api/core"; ' +
            "const invoke = ((cmd: string, args?: any, options?: any) => { const p = __qaInvoke(cmd, args, options); " +
            "try { (window as any).__qaSpyHook?.(cmd, args, p); } catch { /* the spy never breaks a run */ } return p; }) as typeof __qaInvoke;",
        ),
        map: null,
      };
    },
  };
}

/** The runs the spy saw since `from` (a run index), with the page clock's `now`. */
export async function spyRuns(d, from = 0) {
  return d.eval(`(() => { const s = window.__qaSpy; if (!s) return null;
    return { now: Date.now(), runs: s.runs.slice(${Number(from)}), kills: s.kills.slice(), next: s.runs.length }; })()`);
}

export const spyNext = (d) => d.eval("window.__qaSpy ? window.__qaSpy.runs.length : 0");

/** The input files (`-i`) of a run. */
export function inputsOf(run) {
  const out = [];
  for (let i = 0; i < run.args.length - 1; i++) if (run.args[i] === "-i") out.push(run.args[i + 1]);
  return out;
}

const norm = (p) => String(p).replace(/\\/g, "/").toLowerCase();
export const samePath = (a, b) => norm(a) === norm(b);
export const isCopyPath = (p) => /\/internals\/cache\/proxies\//.test(norm(p));
/** A look's frame output: in the inspect cache. */
export const isLookOutput = (args) =>
  args.some((a) => /\/internals\/cache\/inspect\//.test(norm(a)));

/** A file another process writes while the lane reads it, read whole: Windows refuses the read (EBUSY, at times EPERM)
 *  while a writer holds the file without sharing it, for as long as its write takes. Tries again every `every` ms; when
 *  `ms` have passed, ends with a message that names the file and the wait. Null when there is no file (yet). */
export async function readShared(
  file,
  { ms = 2_000, every = 50, read = (f) => readFileSync(f, "utf8") } = {},
) {
  const start = performance.now();
  for (let tries = 1; ; tries++) {
    try {
      return read(file);
    } catch (e) {
      if (e?.code === "ENOENT") return null;
      if (e?.code !== "EBUSY" && e?.code !== "EPERM") throw e;
      if (performance.now() - start >= ms)
        throw new Error(
          `${file} stayed held by another process for ${ms} ms (${tries} reads, the last ${e.code}): the lane cannot read it`,
          { cause: e },
        );
      await sleep(every);
    }
  }
}

/** The processes the app really runs (looksProbe.ps1): one line per first sight and per end. The probe writes while the
 *  lane reads, so a read that finds the file held waits for it, at most `readWaitMs`. */
export function startProbe(appPid, out, { readWaitMs = 2_000 } = {}) {
  const stopFile = `${out}.stop`;
  const child = spawn(
    "powershell",
    [
      "-NoProfile",
      "-ExecutionPolicy",
      "Bypass",
      "-File",
      path.join(here, "looksProbe.ps1"),
      "-AppPid",
      String(appPid),
      "-Out",
      out,
      "-StopFile",
      stopFile,
    ],
    { stdio: "ignore", windowsHide: true },
  );
  return {
    async lines() {
      const text = await readShared(out, { ms: readWaitMs });
      if (text === null) return [];
      return text
        .replace(/^\uFEFF/, "")
        .split(/\r?\n/)
        .map((l) => l.replace(/^\uFEFF/, "").trim())
        .filter(Boolean)
        .map((l) => {
          try {
            return JSON.parse(l);
          } catch {
            return null;
          }
        })
        .filter(Boolean);
    },
    /** Every process seen, with `gone` (ms) when it ended, or null while it runs. */
    async procs() {
      const by = new Map();
      for (const l of await this.lines()) {
        if (l.ev === "seen") by.set(l.pid, { ...l, gone: null });
        else if (l.ev === "gone" && by.has(l.pid)) by.get(l.pid).gone = l.t;
      }
      return [...by.values()];
    },
    stop() {
      try {
        writeFileSync(stopFile, "stop");
      } catch {
        /* the folder is gone */
      }
      setTimeout(() => {
        try {
          child.kill();
        } catch {
          /* ended */
        }
      }, 3000);
    },
  };
}

/** The app's sidecar processes alive now (descendants of `appPid` named artdaddy-*), from Windows. Asked without blocking
 *  the lane's own event loop (its page server and stand-in run in it). */
export function liveSidecars(appPid) {
  const ps = `$all = @(Get-CimInstance Win32_Process -Filter "Name LIKE 'artdaddy-%'" -Property ProcessId,ParentProcessId,Name,CommandLine);
    $tree = @{ ${Number(appPid)} = $true }; $grew = $true
    while ($grew) { $grew = $false; foreach ($p in $all) { if (-not $tree.ContainsKey([int]$p.ProcessId) -and $tree.ContainsKey([int]$p.ParentProcessId)) { $tree[[int]$p.ProcessId] = $true; $grew = $true } } }
    @($all | Where-Object { $tree.ContainsKey([int]$_.ProcessId) -and [int]$_.ProcessId -ne ${Number(appPid)} } | ForEach-Object { [pscustomobject]@{ pid = [int]$_.ProcessId; name = $_.Name; cmd = $_.CommandLine } }) | ConvertTo-Json -Compress -Depth 3`;
  return powershellAsync(ps).then((stdout) => {
    try {
      const parsed = JSON.parse(stdout || "[]");
      return Array.isArray(parsed) ? parsed : parsed ? [parsed] : [];
    } catch {
      return [];
    }
  });
}

/** One PowerShell command's output, without blocking the event loop (spawnSync would hold the lane's page server and
 *  stand-in for as long as PowerShell takes, seconds on a busy PC). */
export function powershellAsync(command) {
  return new Promise((resolve) => {
    const child = spawn("powershell", ["-NoProfile", "-Command", command], { windowsHide: true });
    let out = "";
    child.stdout.on("data", (b) => (out += b));
    child.on("close", () => resolve(out.trim()));
    child.on("error", () => resolve(""));
  });
}

/** Whether this run's app still holds the lane's MCP port, checked every `every` ms in the background (never blocking):
 *  no MCP request goes out unless the last check said so. */
export function startPortGuard(port, pid, every = 10_000) {
  let ok = true;
  let stopped = false;
  (async () => {
    while (!stopped) {
      const out = await powershellAsync(
        `(Get-NetTCPConnection -LocalPort ${Number(port)} -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1).OwningProcess`,
      );
      ok = Number(out) === Number(pid);
      await sleep(every);
    }
  })();
  return {
    ok: () => ok,
    stop() {
      stopped = true;
    },
  };
}

export const PRIORITY = {
  32: "Normal",
  16384: "BelowNormal",
  64: "Idle",
  32768: "AboveNormal",
  128: "High",
};

/** The in-app chat: the AI switched on as a reachable server would leave it (the one test hook, as the generation lane
 *  does), then typing and Enter, and the Stop button, as a person does. */
export async function unlockAi(d) {
  await d.waitFor(
    `import('/src/store/auth.ts').then(({ useAuth }) => { const s = useAuth.getState().status; return s === 'checking' ? null : s; })`,
    90_000,
  );
  const status = await d.eval(
    `import('/src/store/auth.ts').then(({ useAuth }) => { useAuth.setState({ status: 'unlocked' }); return useAuth.getState().status; })`,
  );
  // The AI switched on makes the app check its build with the service again; until that answers, every tool call is
  // refused ("ArtDaddy must verify this build..."), as it would be for a person at that moment.
  await d.waitFor(
    `import('/src/update/compatibility.ts').then((m) => m.compatibilityAllowsWork() === true)`,
    60_000,
    250,
  );
  return status;
}

export async function sendChat(d, text) {
  await d.waitFor(
    `(() => { const b = document.querySelector(${JSON.stringify(COMPOSER)}); return !!b && !b.disabled; })()`,
    60_000,
  );
  await d.click(COMPOSER);
  await d.type(text);
  await d.key("Enter");
}

export const chatBusy = (d) => d.eval(STOP_SHOWN);
/** Whether the chat's turn is still running, from the chat store itself (the Stop button is what a person sees of it). */
export const chatStreaming = (d) =>
  d.eval(
    `import('/src/store/chat.ts').then(({ useChat }) => useChat.getState().streaming === true, () => null)`,
  );
export const paneText = (d) =>
  d.eval(`document.querySelector(${JSON.stringify(PANE)})?.innerText ?? ''`);

/** What the chat shows and holds now: its buttons, and the chat store's own state (for a Stop that is not there). */
export function chatState(d) {
  return d.eval(`import('/src/store/chat.ts').then(({ useChat }) => { const s = useChat.getState(); const last = s.turns[s.turns.length - 1];
    return { streaming: s.streaming, pending: (s.pending ?? []).length, closing: !!s.closing, switching: !!s.switching, last: last ? last.status : null,
      buttons: [...document.querySelectorAll(${JSON.stringify(PANE)} + ' button')].map((b) => (b.innerText || b.getAttribute('aria-label') || '').trim()).filter(Boolean) }; },
    (e) => ({ error: String(e) }))`);
}

/** The person's Stop in the chat: the chat's own Stop button, once it shows. Resolves with when it was pressed, or null
 *  (and what the chat showed instead) when it never showed within `ms`. */
export async function pressChatStop(d, ms = 20_000) {
  const shown = await until(async () => (await d.eval(STOP_SHOWN)) === true, ms, 100);
  if (!shown)
    return { pressed: null, state: await chatState(d).catch((e) => ({ error: String(e) })) };
  const at = performance.now();
  await d.clickText("⏹ Stop", { sel: "button", ms: 5_000 });
  return { pressed: at, state: null };
}

/** The run's report: checks (pass or fail), waits (also to the shared timing file), notes. */
export class Report {
  constructor(file, head) {
    this.file = file;
    this.data = { ...head, checks: [], times: [], notes: [] };
    this.scenario = "";
  }
  check(name, ok, detail = "") {
    const line = { scenario: this.scenario, name, ok: !!ok, detail: String(detail).slice(0, 2000) };
    this.data.checks.push(line);
    console.log(
      `[looks] ${ok ? "PASS" : "FAIL"} ${this.scenario}: ${name}${detail ? ` (${String(detail).slice(0, 400)})` : ""}`,
    );
    this.write();
    return !!ok;
  }
  time(name, ms, extra = {}) {
    const line = { scenario: this.scenario, name, ms: Math.round(ms), ...extra };
    this.data.times.push(line);
    console.log(`[looks] time ${name}: ${Math.round(ms)} ms`);
    try {
      record(`looks: ${name} [real app]`, Math.round(ms));
    } catch {
      /* the timing file is optional */
    }
    this.write();
  }
  note(text) {
    this.data.notes.push({ scenario: this.scenario, text: String(text).slice(0, 4000) });
    console.log(`[looks] note ${this.scenario}: ${String(text).slice(0, 400)}`);
    this.write();
  }
  write() {
    mkdirSync(path.dirname(this.file), { recursive: true });
    writeFileSync(this.file, JSON.stringify(this.data, null, 1));
  }
  get failed() {
    return this.data.checks.filter((c) => !c.ok);
  }
}

/** A file's sha256. */
export function sha256(file) {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

/** Wait until `fn()` is truthy (polled), or null at `ms`. */
export async function until(fn, ms, every = 250) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) return null;
    await sleep(every);
  }
}

/** The export ffmpeg's command line with the run's own names taken out (its broker's address and token, temp names),
 *  so two runs' commands can be compared. */
export function normalizedCommand(cmd) {
  return String(cmd)
    .replace(/ftp:\/\/export:[^@\s"]+@[\d.]+:\d+[^\s"]*/g, "ftp://export:<token>@<broker>")
    .replace(/[A-Za-z]:[\\/][^\s"]*?[\\/](sweep_qa_looks_[^\\/\s"]+)/g, "<project>")
    .replace(/[A-Za-z]:\\[^\s"]*artdaddy-ffmpeg[^\s"]*\.exe/gi, "<ffmpeg>")
    .replace(/\b[0-9a-f]{12,}\b/g, "<hex>")
    .replace(/\s+/g, " ")
    .trim();
}
