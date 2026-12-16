// A fixed list of paid tool calls, sent over MCP to the real app the way an outside agent would, with no model in the loop.
// It is the by-hand script e2e/byhand/video-understanding/paid-tools-mcp-real.md made repeatable: it spends real vendor money, so it
// runs only at a release or a QA catch-up, with the owner's yes for that run, against a dev build started by paidHost.mjs.
//
//   node e2e/desktop/video-understanding/paidDriver.mjs --run <run folder> --api http://127.0.0.1:<port> --plan <plan.json> \
//     [--mcp-port 19787] [--notes <notes.md>] <hello | setup | run <id...> | free <id...> | state | cleanup>
//
// What it keeps to (qa skill rules 4, 5 and 7, and the run's limits):
// - the money door (the eval harness's): a step or a call that names a paid tool (generate_*, video_ask,
//   video_find_moment), planned as free or not, refuses before it reads, sends or writes anything unless
//   ARTDADDY_SPEND_KEYS is exactly "1", which `spend_guard.py run --approval <id> -- <command>` sets while the
//   owner's recorded approval is live (paidDriver.test.mjs shows it refusing);
// - nothing is sent unless Windows says the MCP port belongs to the app paidHost.mjs started (app.json);
// - calls run one at a time, in the plan's order, at least --gap seconds after the previous paid call FINISHED (for a
//   generation, after its placeholder cleared);
// - it stops at once when the QA server reports a HALT or a reply reads like a refusal on policy or terms grounds;
// - each result is judged on what the person gets: the reply, the library row on disk (placeholder gone, file there), the file
//   itself (ffprobe), what the account's balance moved by, and the time it all took. The QA server keeps its call log in
//   <run>/server-data, where this reads it.
import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

import { record } from "../../lib/timing.mjs";
import { projectsRoot } from "../webdriver.mjs";

const argv = process.argv.slice(2);
const opt = (name, dflt) => {
  const i = argv.indexOf(`--${name}`);
  if (i < 0) return dflt;
  const v = argv[i + 1];
  argv.splice(i, 2);
  return v;
};
const RUN = path.resolve(opt("run", "."));
const API = opt("api", "");
const PLAN = opt("plan", path.join(RUN, "plan.json"));
const NOTES = opt("notes", "");
const MCP_PORT = Number(opt("mcp-port", "19787"));
const GAP_S = Number(opt("gap", "35"));
const [command, ...ids] = argv;
const MCP_URL = `http://127.0.0.1:${MCP_PORT}/mcp`;

// ── the money door: the eval harness's (`driveScenario` in src/eval/harness.ts, and its test, on the spend gates branch) ──
// A paid tool can reach a vendor whenever it is called, a step planned as free included: on 29 Nov two "free" steps spent
// when the QA server did not take their injected failure. So every step and every call that names one refuses before this
// reads the app, contacts anything or writes anything, unless the owner's spend opt-in is set for the run, exactly "1".
// `spend_guard.py run --approval <id> -- <command>` sets it only while his recorded approval is live; never set it by hand.
const PAID_TOOL = /^(?:generate_[a-z]+|video_ask|video_find_moment)$/;
const SPEND_REFUSAL =
  "This run calls the real model and spends credits. Run it only with the owner's approval and ARTDADDY_SPEND_KEYS=1.";
class SpendRefused extends Error {}
function spendDoor(tool) {
  if (PAID_TOOL.test(String(tool)) && process.env.ARTDADDY_SPEND_KEYS !== "1")
    throw new SpendRefused(SPEND_REFUSAL);
}
const POLICY =
  /(terms of use|in accordance with our|policies|prohibited|safety filter|blocked by|PERMISSION_DENIED|responsible ai)/i;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const now = () => new Date().toISOString();
const ist = () =>
  new Date().toLocaleString("en-GB", {
    timeZone: "Asia/Kolkata",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });

if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(API))
  throw new Error(`--api must be the loopback QA server, not ${API}`);
process.env.ARTDADDY_TIMING_FILE ??= path.join(RUN, "timing.jsonl");

const readJson = (file, dflt) => (existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : dflt);
const writeJson = (file, value) => writeFileSync(file, JSON.stringify(value, null, 1));
let appCache;
/** The app paidHost.mjs started (its app.json), read when something is about to be sent to it. */
function appInfo() {
  appCache ??= readJson(path.join(RUN, "app.json"), null);
  if (!appCache?.pid)
    throw new Error("no app.json with a pid in the run folder: start paidHost.mjs first");
  return appCache;
}

function portHolder(port) {
  const out = execFileSync(
    "powershell",
    [
      "-NoProfile",
      "-Command",
      `(Get-NetTCPConnection -LocalPort ${port} -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1).OwningProcess`,
    ],
    { encoding: "utf8" },
  ).trim();
  const pid = Number(out);
  return Number.isFinite(pid) && pid > 0 ? pid : null;
}
function guard() {
  const { pid } = appInfo();
  const holder = portHolder(MCP_PORT);
  if (holder !== pid)
    throw new Error(
      `port ${MCP_PORT} is held by ${holder}, not this run's app ${pid}: nothing sent`,
    );
}

// ── the QA server's own view (loopback control routes; nothing here reaches a vendor) ──
async function qa(pathname, body) {
  const res = await fetch(`${API}${pathname}`, {
    method: body ? "POST" : "GET",
    headers: body ? { "content-type": "application/json" } : {},
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok)
    throw new Error(
      `QA server ${pathname} answered ${res.status}: ${(await res.text()).slice(0, 300)}`,
    );
  return res.json();
}
const serverState = () => qa("/__qa/state");
const usage = () =>
  fetch(`${API}/usage`, { signal: AbortSignal.timeout(20_000) }).then((r) => r.json());
function paidRows() {
  const file = path.join(RUN, "server-data", "paid_calls.jsonl");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split(/\r?\n/)
    .filter(Boolean)
    .map((l) => JSON.parse(l));
}

// ── MCP over HTTP (JSON-RPC), one session kept in the run folder ──
const sessionFile = path.join(RUN, "mcp_session.json");
let session = readJson(sessionFile, {}).id ?? null;
let rpcId = Number(readJson(sessionFile, {}).next ?? 1);
async function post(body, timeoutMs, { checked = false } = {}) {
  if (!checked) guard();
  const headers = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
  };
  if (session) headers["mcp-session-id"] = session;
  const res = await fetch(MCP_URL, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  session = res.headers.get("mcp-session-id") ?? session;
  writeJson(sessionFile, { id: session, next: rpcId });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = { unparsed: text.slice(0, 2000) };
  }
  return { status: res.status, json };
}
const rpc = (method, params = {}, timeoutMs = 60_000, opts = {}) =>
  post({ jsonrpc: "2.0", id: rpcId++, method, params }, timeoutMs, opts);
async function initialize() {
  const out = await rpc("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "qa-paid-driver", version: "1.0" },
  });
  if (out.status === 200)
    await post({ jsonrpc: "2.0", method: "notifications/initialized", params: {} }, 30_000);
  return out;
}
async function call(tool, args, timeoutMs = 180_000) {
  spendDoor(tool); // the one function that sends a tool call: whoever calls it, a paid tool needs the opt-in
  guard(); // checked right before sending; the time below is the app's alone
  const t0 = performance.now();
  const out = await rpc("tools/call", { name: tool, arguments: args }, timeoutMs, {
    checked: true,
  });
  const ms = Math.round(performance.now() - t0);
  const result = out.json?.result;
  const text = (result?.content ?? [])
    .filter((c) => c.type === "text")
    .map((c) => c.text)
    .join("\n");
  let payload = text;
  try {
    payload = JSON.parse(text);
  } catch {
    /* plain text */
  }
  return {
    status: out.status,
    ms,
    isError: result?.isError === true,
    rpcError: out.json?.error ?? null,
    text,
    payload,
    images: (result?.content ?? []).filter((c) => c.type === "image").length,
  };
}

// ── the project on disk ──
// The app is a test build (paidHost.mjs: its own identity), so its projects are in the test builds' folder.
const setupFile = path.join(RUN, "setup.json");
const assetsFile = path.join(RUN, "assets.json");
function catalogRow(projectDir, id) {
  const lib = readJson(path.join(projectDir, "internals", "library.json"), { clips: [] });
  return (lib.clips ?? []).find((c) => c && c.id === id) ?? null;
}
function probe(file) {
  try {
    const out = execFileSync(
      "ffprobe",
      [
        "-v",
        "error",
        "-show_entries",
        "format=duration,size,format_name:stream=codec_type,codec_name,width,height,sample_rate,channels,r_frame_rate",
        "-of",
        "json",
        file,
      ],
      { encoding: "utf8" },
    );
    return JSON.parse(out);
  } catch (e) {
    return { error: String(e.message).slice(0, 300) };
  }
}
/** Wait for a placeholder to stop being "generating": the person's wait for a generation. */
async function landing(projectDir, id, timeoutMs) {
  const t0 = performance.now();
  let row = catalogRow(projectDir, id);
  while ((!row || row.status === "generating") && performance.now() - t0 < timeoutMs) {
    await sleep(1000);
    row = catalogRow(projectDir, id);
  }
  const ms = Math.round(performance.now() - t0);
  const file = row?.path ? path.join(projectDir, row.path) : null;
  const onDisk =
    file && existsSync(file) ? { bytes: statSync(file).size, probe: probe(file) } : null;
  return { ms, row, file, onDisk, stillGenerating: row?.status === "generating" };
}

function fill(value, refs) {
  if (typeof value === "string")
    return value.replace(/\{(\w+)\}/g, (m, k) => (k in refs ? refs[k] : m));
  if (Array.isArray(value)) return value.map((v) => fill(v, refs));
  if (value && typeof value === "object")
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, fill(v, refs)]));
  return value;
}
function note(line) {
  if (NOTES)
    appendFileSync(NOTES, `- ${new Date().toISOString().slice(0, 10)} ${ist()} IST: ${line}\n`);
  console.log(line);
}

async function waitGap() {
  const st = readJson(path.join(RUN, "driver_state.json"), {});
  const due = (st.lastPaidEnd ?? 0) + GAP_S * 1000;
  const wait = due - Date.now();
  if (wait > 0) {
    console.log(
      `[driver] waiting ${Math.ceil(wait / 1000)} s (at least ${GAP_S} s after the last paid call finished)`,
    );
    await sleep(wait);
  }
}
const markEnd = () =>
  writeJson(path.join(RUN, "driver_state.json"), {
    ...readJson(path.join(RUN, "driver_state.json"), {}),
    lastPaidEnd: Date.now(),
  });

async function runOne(step, { paid }) {
  spendDoor(step.tool); // before anything is read, set up or sent for this step
  const setup = readJson(setupFile, null);
  const assets = readJson(assetsFile, {});
  const refs = { ...(setup?.refs ?? {}), ...assets };
  const args = fill(step.args ?? {}, refs);
  const unresolved = JSON.stringify(args).match(/\{\w+\}/);
  if (unresolved) throw new Error(`${step.id}: ${unresolved[0]} is not known yet`);
  const st0 = await serverState();
  if (st0.halt || st0.halt_file)
    throw new Error(`HALT is set on the QA server: ${JSON.stringify(st0.halt)}`);
  if (paid) await waitGap();
  if (step.inject) {
    // A free step that leans on an injected failure must never reach the vendor: no injection, no call.
    const taken = await qa("/__qa/fail_next", step.inject);
    const pending = (await serverState()).fail_next?.[step.inject.name] ?? 0;
    if (!taken?.ok || pending < 1)
      throw new Error(`${step.id}: the injected failure was not registered: nothing sent`);
  }
  const before = { usage: await usage(), server: await serverState(), rows: paidRows().length };
  const startedAt = now();
  console.log(`[driver] ${step.id}: ${step.tool} ${JSON.stringify(args)}`);
  const reply = await call(step.tool, args, step.timeout_s ? step.timeout_s * 1000 : 900_000);
  const out = { id: step.id, tool: step.tool, args, startedAt, reply, paid };
  // A generation answers at once with placeholders; the person's wait is until they are filled.
  const made = [];
  const p = reply.payload && typeof reply.payload === "object" ? reply.payload : {};
  for (const a of p.assets ?? []) if (a?.media_ref) made.push(a.media_ref);
  if (p.media_ref && !made.includes(p.media_ref)) made.push(p.media_ref);
  if (step.tool.startsWith("generate_") && made.length && setup?.projectDir) {
    out.landed = [];
    for (const id of made)
      out.landed.push({
        id,
        ...(await landing(setup.projectDir, id, (step.land_timeout_s ?? 900) * 1000)),
      });
    if (step.save_as)
      writeJson(assetsFile, { ...readJson(assetsFile, {}), [step.save_as]: made[0] });
  }
  out.finishedAt = now();
  if (paid) markEnd();
  await sleep(1500); // the settlement of an order is written just before the app collects it
  out.after = {
    usage: await usage(),
    server: await serverState(),
    rows: paidRows().slice(before.rows),
  };
  // What the account's balance (the app's own /usage reading) moved by: the charge, once the call has settled.
  out.booked_credits = Number(out.after.usage.used ?? 0) - Number(before.usage.used ?? 0);
  out.server_calls_added = out.after.server.calls - before.server.calls;
  appendFileSync(path.join(RUN, "results.jsonl"), JSON.stringify(out) + "\n");

  const row = out.after.rows.find((r) => r.seq) ?? out.after.rows[0] ?? null;
  const landedMs = out.landed?.[0]?.ms;
  const totalS = ((reply.ms + (landedMs ?? 0)) / 1000).toFixed(1);
  const replyWord = reply.isError || p.ok === false ? "ERROR" : "ok";
  const landWord = out.landed
    ? out.landed.every((l) => l.row && !l.row.status && l.onDisk)
      ? "landed"
      : `NOT landed (${out.landed.map((l) => l.row?.status ?? "missing").join(",")})`
    : "";
  note(
    `${paid ? "paid" : "free"} ${step.id} ${step.tool}${row?.model ? ` ${row.model}` : ""}: reply ${replyWord} in ${(reply.ms / 1000).toFixed(1)} s${landWord ? `, ${landWord} after ${(landedMs / 1000).toFixed(1)} s` : ""} (total ${totalS} s); ` +
      `vendor ${row?.vendor_s ?? "-"} s; cost from usage $${row?.cost_from_usage_usd ?? "-"}; booked ${out.booked_credits.toFixed(4)} credits; ` +
      `server calls +${out.server_calls_added}; vendor running total $${out.after.server.spent_usd} (${out.after.server.calls} calls)`,
  );
  if (step.timing) record(step.timing, landedMs != null ? reply.ms + landedMs : reply.ms);
  const said = `${reply.text} ${JSON.stringify(out.landed?.map((l) => l.row?.error) ?? [])}`;
  if (out.after.server.halt || out.after.server.halt_file)
    throw new Error(
      `HALT on the QA server after ${step.id}: ${JSON.stringify(out.after.server.halt)}`,
    );
  if (!paid && out.server_calls_added > 0)
    throw new Error(
      `${step.id} was meant to be free but reached the vendor (${out.server_calls_added} call): stopping`,
    );
  if (paid && POLICY.test(said))
    throw new Error(
      `${step.id}: the reply reads like a refusal on policy grounds; stopping: ${said.slice(0, 300)}`,
    );
  return out;
}

const plan = readJson(PLAN, { steps: [] });
const stepById = Object.fromEntries((plan.steps ?? []).map((s) => [s.id, s]));

async function main() {
  if (command === "hello") {
    console.log("init", JSON.stringify((await initialize()).json).slice(0, 600));
    const tools = await rpc("tools/list", {});
    const list = tools.json?.result?.tools ?? [];
    writeJson(path.join(RUN, "tools.json"), list);
    console.log(
      `tools: ${list.length}; paid present: ${list
        .filter((t) => /^(generate_|video_ask|video_find_moment)/.test(t.name))
        .map((t) => t.name)
        .join(", ")}`,
    );
    console.log(
      "current",
      JSON.stringify((await call("manage_project", { action: "current" })).payload).slice(0, 600),
    );
  } else if (command === "setup") {
    const name = plan.project ?? "sweep_qa_paid_2911";
    const created = await call("manage_project", {
      action: "create",
      name,
      aspect: "16:9",
      fps: 30,
    });
    console.log("create", created.text.slice(0, 800));
    const cur = await call("manage_project", { action: "current" });
    console.log("current", cur.text.slice(0, 800));
    const pid =
      cur.payload?.id ??
      cur.payload?.project?.id ??
      created.payload?.id ??
      created.payload?.project?.id;
    let projectDir = cur.payload?.path ?? cur.payload?.project?.path ?? null;
    if (!projectDir && pid && existsSync(path.join(projectsRoot(), pid)))
      projectDir = path.join(projectsRoot(), pid);
    if (!projectDir) {
      const mine = readdirSync(projectsRoot())
        .filter((n) => /^sweep_qa_paid/.test(n))
        .map((n) => ({ n, t: statSync(path.join(projectsRoot(), n)).mtimeMs }));
      mine.sort((a, b) => b.t - a.t);
      projectDir = mine[0] ? path.join(projectsRoot(), mine[0].n) : null;
    }
    if (!projectDir || !/sweep_qa_paid/.test(projectDir))
      throw new Error(`could not find this run's project folder (${projectDir})`);
    const refs = {};
    for (const m of plan.media ?? []) {
      // A plan names its clips relative to the run folder (paidPlan.json), or by an absolute path.
      const r = await call("import_media", {
        source: { path: path.resolve(RUN, m.path) },
        name: m.name,
      });
      console.log("import", m.key, r.text.slice(0, 400));
      refs[m.key] = r.payload?.media_ref;
    }
    for (const c of plan.clips ?? []) {
      const r = await call("add_clips", { entries: [fill(c.entry, refs)] });
      console.log("add_clips", c.key, r.text.slice(0, 600));
    }
    const tl = await call("get_timeline", {});
    writeFileSync(path.join(RUN, "timeline-after-setup.json"), tl.text);
    const clips = [];
    const walk = (v) => {
      if (Array.isArray(v)) v.forEach(walk);
      else if (v && typeof v === "object") {
        if (
          typeof v.id === "string" &&
          /clip/.test(v.id) &&
          (v.media_ref || v.asset_id || v.media_id)
        )
          clips.push(v);
        Object.values(v).forEach(walk);
      }
    };
    walk(tl.payload);
    for (const c of plan.clips ?? []) {
      const media = refs[c.entry.media_ref.replace(/[{}]/g, "")];
      const hit = clips.find(
        (x) =>
          (x.media_ref ?? x.asset_id ?? x.media_id) === media &&
          (x.kind ?? x.type ?? "video") !== "audio" &&
          !Object.values(refs).includes(x.id) &&
          !Object.entries(refs).some(([k, v]) => k.startsWith("C") && v === x.id),
      );
      if (hit) refs[c.key] = hit.id;
    }
    writeJson(setupFile, { project: pid, projectDir, refs, at: now() });
    console.log("setup", JSON.stringify({ project: pid, projectDir, refs }));
  } else if (command === "run" || command === "free") {
    const steps = ids.map((id) => {
      const step = stepById[id];
      if (!step) throw new Error(`no step ${id} in the plan`);
      return step;
    });
    // The whole list is refused up front: a run is not half done because its paid step comes last.
    for (const step of steps) spendDoor(step.tool);
    for (const step of steps) await runOne(step, { paid: command === "run" });
  } else if (command === "call") {
    // One free, read-only look at the app (get_timeline, library_op list, manage_project current): never a paid tool.
    const [tool, json] = ids;
    if (
      /^(generate_|video_ask$|video_find_moment$|web_search$|download_video$|get_page_image$)/.test(
        tool,
      )
    )
      throw new Error("call is for free tools only");
    const r = await call(tool, JSON.parse(json ?? "{}"));
    console.log(r.text.slice(0, 4000));
  } else if (command === "state") {
    console.log(
      JSON.stringify({ server: await serverState(), usage: await usage() }, null, 1).slice(0, 6000),
    );
  } else if (command === "cleanup") {
    const { connectPage } = await import("../export/cdp.mjs");
    const d = await connectPage(appInfo().ports.cdp, 30_000);
    try {
      await d.key("Escape");
      if (await d.eval("location.pathname.startsWith('/p/')")) {
        await d.clickText("File", { sel: "button" });
        await d.clickText("Close Project", { sel: "button,[role=menuitem]" });
        await d.waitFor("!location.pathname.startsWith('/p/')", 20_000).catch(() => {});
      }
      const mine = await d.eval(`import('/src/store/projects.ts').then(async ({ useProjects }) => {
        await useProjects.getState().refresh();
        return useProjects.getState().projects.map((p) => p.id).filter((id) => /^sweep_qa_paid/.test(id));
      }, () => [])`);
      const out = [];
      for (const id of mine ?? []) {
        const r = await d.eval(`import('/src/store/projects.ts').then(async ({ useProjects }) => {
          await useProjects.getState().refresh();
          await useProjects.getState().removePermanently(${JSON.stringify(id)});
          return 'ok';
        }, (e) => 'threw: ' + String(e))`);
        out.push({ id, result: r, gone: !existsSync(path.join(projectsRoot(), id)) });
      }
      console.log("removed", JSON.stringify(out));
    } finally {
      d.close();
    }
  } else {
    console.log(
      "commands: hello | setup | run <id...> | free <id...> | call <tool> <json> | state | cleanup",
    );
  }
}

// A refusal at the money door is an answer, not a crash: one line, exit code 2, nothing else done.
try {
  await main();
} catch (e) {
  if (!(e instanceof SpendRefused)) throw e;
  process.stderr.write(`${e.message}\n`);
  process.exitCode = 2;
}
