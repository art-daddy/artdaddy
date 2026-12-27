// QA of art-daddy/artdaddy#208 (media looks: a file with no seek index read once, the 720p copy only for 8-bit SDR,
// background work below normal, per-run work folders, Stop ending only that look's wait), in the REAL app, the way an
// outside agent and a person meet it (art-daddy/backlog#273).
//
//   python <wiki>/scripts/dispatch.py slot real-app --item <item> -- node --experimental-websocket
//     e2e/desktop/video-understanding/looksMedia.desktop.mjs --arm pr|staging [--only a,b] [--reps 2] [--baseline <report.json>]
//
// The same file runs on staging first (`--arm staging`, copied into a staging worktree: the baseline, where the pull
// request's own claims are recorded, not judged) and on the pull request's build (`--arm pr`: every check judged).
// Scenarios (`--only` picks some, by name; they share one project and the imports of its start):
//   stop-shared  the first look at the 81-minute VP9 file with no seek index (no Cues), from two outside chats at once;
//                one presses Stop 0.4 s in, while the file's index is still being asked: its answer comes at once and its
//                processes end; the other chat still gets its 12 frames.
//   nocues       the same file: the field's look (12 frames in 150 s), the overview, four looks at once (times).
//   cues         the same file with its Cues: the field's look and four at once (times).
//   two-chats    two outside chats ask the same look at once: 12 frames over the file with no index (one pass each), and
//                the same overview of the indexed file: both answer.
//   copy-rule    an 8-bit SDR VP9 1440p60, a 10-bit HEVC 4K60 and an 8-bit HDR (PQ, BT.2020) 1440p60, each with the
//                preview copy the app made: only the 8-bit SDR one is looked at through its copy.
//   hevc10       twelve frames over the whole 10-minute 10-bit HEVC 4K60 file (time, and what was read).
//   background   the import's own work (posters, preview copies, loudness, speech) at below-normal priority from its
//                first moment; a look's processes at normal.
//   stop-chat    the in-app chat's look at a file with one keyframe, and the person's Stop 3 s after its first process.
//   cap          the in-app chat's look at that file runs past the 5-minute bound on a read tool: stopped, nothing left.
//   export       an export of the same project (a clip of each VP9 file) after the looks: its file and its ffmpeg
//                command, against `--baseline` (staging's report): exports are untouched.
//
// What a run needs and does is the timeline lane's (looksTimeline.desktop.mjs): the shell built from THIS worktree under
// the MCP lane's identity, the generation lane's stand-in (no model, no vendor, no paid call), the app's MCP door on a
// port of its own (never 19787) and only free, local tools, one throwaway project `sweep_qa-looks media`, the lab's test set.
// Evidence in reports/qa/looks/media-<arm>-<stamp>/. Exit code 1 when a check failed (on staging, a baseline is never one).
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { spawnSync } from "node:child_process";

import { openMenu, projectDir, removeProjects } from "../export/journey.mjs";
import { callTools, GenStandIn, say } from "../generation/standIn.mjs";
import {
  chatBusy,
  chatStreaming,
  inputsOf,
  installSpy,
  isCopyPath,
  LANE_MCP_PORT,
  liveSidecars,
  lookClient,
  normalizedCommand,
  paneText,
  pressChatStop,
  resilientPage,
  startHeartbeat,
  startPortGuard,
  PRIORITY,
  Report,
  samePath,
  sendChat,
  sha256,
  sleep,
  spyNext,
  spyPlugin,
  spyRuns,
  startProbe,
  TESTSET,
  unlockAi,
  until,
} from "./looksLane.mjs";

process.env.ARTDADDY_QA_MCP_PAGE_PORT ||= "5398";
process.env.ARTDADDY_QA_MCP_CDP_PORT ||= "9398";
// Both read the ports when they load, so they load after the lines above.
const {
  App,
  buildShell,
  exePath,
  IDENTIFIER,
  MCP_PORT,
  portHolder,
  processCommandLine,
  root,
  startPage,
} = await import("../mcp/app.mjs");
const { ownMcpPort } = await import("../uisweep/mcpPort.mjs");

const argv = process.argv.slice(2);
const opt = (name, fallback) => {
  const at = argv.indexOf(`--${name}`);
  return at >= 0 ? argv[at + 1] : fallback;
};
const ARM = opt("arm", "pr");
const STAGING = ARM === "staging";
const REPS = Math.max(1, Number(opt("reps", "2")));
const ONLY = opt("only", "") ? new Set(opt("only", "").split(",")) : null;
const BASELINE = opt("baseline", "");
/** How long this outside agent waits for one look before it presses Stop (the overview on staging ran past 5 minutes). */
const GIVE_UP_MS = Number(opt("give-up-s", "330")) * 1000;
const API_PORT = Number(process.env.ARTDADDY_QA_LOOKS_API_PORT || 8398);
const OURS = /^sweep_qa_looks_/;
const FREE_TOOLS = new Set([
  "manage_project",
  "import_media",
  "inspect_media",
  "export",
  "manage_exports",
]);
const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
const runDir = path.join(root, "reports", "qa", "looks", `media-${ARM}-${stamp}`);
mkdirSync(runDir, { recursive: true });
const git = (...args) =>
  spawnSync("git", ["-C", root, ...args], { encoding: "utf8" }).stdout.trim();

const MEDIA = {
  nocues: path.join(TESTSET, "media", "vp9_1440p60_81min_nocues.mkv"),
  cues: path.join(TESTSET, "media", "vp9_1440p60_81min_cues.mkv"),
  hevc10long: path.join(TESTSET, "media", "hevc10_2160p60_10min.mp4"),
  vp9: path.join(TESTSET, "media", "segments", "vp9_1440p60_60s.mkv"),
  hevc10: path.join(TESTSET, "media", "segments", "hevc10_2160p60_20s.mp4"),
  pq8: path.join(TESTSET, "qa", "pq8_1440p60_20s.mkv"),
  longgop: path.join(TESTSET, "qa", "longgop_1080p60_30min.mp4"),
};
// The field's look (9 Dec: 12 frames in 2350-2500 s), and four such looks over the file at once.
const FIELD = { start_seconds: 2350, end_seconds: 2500, max_frames: 12 };
const FOUR = [
  [2350, 2500],
  [600, 750],
  [3600, 3750],
  [4500, 4650],
].map(([a, b]) => ({ start_seconds: a, end_seconds: b, max_frames: 12 }));

const report = new Report(path.join(runDir, "report.json"), {
  lane: "e2e/desktop/video-understanding/looksMedia.desktop.mjs",
  arm: ARM,
  started: new Date().toISOString(),
  reps: REPS,
  only: ONLY ? [...ONLY] : null,
});
function claim(name, ok, detail = "") {
  if (!STAGING) return report.check(name, ok, detail);
  report.data.baseline ??= [];
  report.data.baseline.push({
    scenario: report.scenario,
    name,
    holds: !!ok,
    detail: String(detail).slice(0, 2000),
  });
  console.log(
    `[looks] BASELINE ${report.scenario}: ${name}: ${ok ? "holds" : "does not hold"}${detail ? ` (${String(detail).slice(0, 300)})` : ""}`,
  );
  report.write();
  return !!ok;
}

async function main() {
  const modelVars = Object.keys(process.env).filter((k) =>
    /AZURE|GOOGLE|OPENAI|VERTEX|ANTHROPIC/i.test(k),
  );
  if (modelVars.length)
    throw new Error(`refusing to run with model variables set: ${modelVars.join(", ")}`);
  for (const [k, f] of Object.entries(MEDIA))
    if (!existsSync(f)) throw new Error(`the test set's ${k} is missing: ${f}`);
  const holder = portHolder(LANE_MCP_PORT);
  if (holder !== null)
    throw new Error(
      `the lane's MCP port ${LANE_MCP_PORT} is held by pid ${holder} (${processCommandLine(holder).slice(0, 160)}): nothing run`,
    );
  report.data.shared_port_holder = portHolder(MCP_PORT);

  const build = buildShell(path.join(runDir, "cargo.log"));
  const exe = exePath();
  report.data.build = {
    worktree: root,
    head: git("rev-parse", "HEAD"),
    status: git("status", "--short"),
    shell: {
      exe,
      built_ms: build.ms,
      mtime: statSync(exe).mtime.toISOString(),
      size: statSync(exe).size,
    },
  };
  const standIn = await new GenStandIn({ logFile: path.join(runDir, "stand-in.log") }).start(
    API_PORT,
  );
  const page = await startPage(standIn.url, { plugins: [ownMcpPort(LANE_MCP_PORT), spyPlugin()] });
  const app = new App(runDir);
  const created = [];
  const t = { standIn, app, d: null, refs: {}, dir: null, clients: null, probe: null };
  try {
    const boot = await app.launch("looks-media");
    t.d = resilientPage(app, (ms) =>
      report.note(
        `the page stopped answering for 30 s (a CDP request ran past its limit); reconnected in ${ms} ms`,
      ),
    );
    const identifier = await t.d.eval("window.__TAURI_INTERNALS__.invoke('plugin:app|identifier')");
    if (identifier !== IDENTIFIER)
      throw new Error(`the app reports ${identifier}, not ${IDENTIFIER}: a foreign build`);
    await until(async () => portHolder(LANE_MCP_PORT) === app.pid, 60_000, 250);
    if (portHolder(LANE_MCP_PORT) !== app.pid)
      throw new Error(
        `the lane's MCP port ${LANE_MCP_PORT} is not held by this run's app (pid ${app.pid})`,
      );
    if (portHolder(MCP_PORT) === app.pid)
      throw new Error(`this run's app took the shared MCP port ${MCP_PORT}: stopping`);
    report.data.build.app = {
      pid: app.pid,
      version: await t.d.eval("window.__TAURI_INTERNALS__.invoke('plugin:app|version')"),
      identifier,
      command_line: processCommandLine(app.pid),
      boot_ms: boot.ms,
    };
    report.time("app start to its menu bar", boot.ms);
    const spy = await installSpy(t.d);
    report.data.build.spy = spy;
    if (spy !== "ok") throw new Error(`the process spy could not be installed: ${spy}`);
    t.probe = startProbe(app.pid, path.join(runDir, "probe.jsonl"));
    t.heart = startHeartbeat(t.d);
    const portGuard = startPortGuard(LANE_MCP_PORT, app.pid);
    t.clients = ["a", "b"].map((n) =>
      lookClient({
        name: `artdaddy-qa-looks-media-${n}`,
        tools: FREE_TOOLS,
        guard: () => portGuard.ok(),
      }),
    );
    for (const c of t.clients) {
      const init = await c.initialize();
      if (init.status !== 200) throw new Error(`initialize answered HTTP ${init.status}`);
    }
    const names = new Set((await t.clients[0].listTools()).map((x) => x.name));
    for (const n of FREE_TOOLS)
      if (!names.has(n)) throw new Error(`tools/list does not offer ${n}`);
    const leftovers =
      (await t.d
        .eval(
          `import('/src/store/projects.ts').then(async ({ useProjects }) => { await useProjects.getState().refresh();
            return useProjects.getState().projects.map((p) => p.id).filter((id) => ${OURS}.test(id)); }, () => [])`,
        )
        .catch(() => [])) ?? [];
    if (leftovers.length)
      report.note(
        `removed leftovers of an earlier run: ${JSON.stringify(await removeProjects(t.d, leftovers))}`,
      );
    const made = await t.clients[0].call("manage_project", {
      action: "create",
      name: "sweep_qa-looks media",
    });
    const id = made.payload?.created;
    if (id) created.push(id);
    if (!id || !OURS.test(id))
      throw new Error(`manage_project create answered: ${made.text.slice(0, 300)}`);
    t.dir = projectDir(id);
    // The imports a person makes first: they start the app's own work on each file (posters, preview copies, loudness,
    // speech), and the looks run beside it.
    report.scenario = "import";
    t.importFrom = await spyNext(t.d);
    // The short files first, so the app's copies of them are not queued behind the 81-minute files'.
    for (const k of ["vp9", "hevc10", "pq8", "nocues", "cues", "hevc10long", "longgop"]) {
      const t0 = performance.now();
      const imp = await t.clients[0].call("import_media", { source: { path: MEDIA[k] } });
      t.refs[k] = imp.payload?.media_ref;
      if (!/^media_/.test(String(t.refs[k])))
        throw new Error(`import_media ${k}: ${imp.text.slice(0, 300)}`);
      report.time(`import of ${path.basename(MEDIA[k])} (linked)`, performance.now() - t0);
    }
    t.importedAt = Date.now();
    await unlockAi(t.d);

    const scenarios = [
      ["stop-shared", stopShared],
      ["nocues", nocues],
      ["cues", cues],
      ["two-chats", twoChats],
      ["copy-rule", copyRule],
      ["hevc10", hevc10],
      ["background", background],
      ["stop-chat", stopChat],
      ["cap", capScenario],
      ["export", exportAfterLooks],
    ];
    for (const [name, run] of scenarios) {
      if (ONLY && !ONLY.has(name)) continue;
      report.scenario = name;
      const t0 = performance.now();
      try {
        await run(t);
      } catch (e) {
        report.check("the scenario ran to its end", false, e?.stack ?? String(e));
      }
      report.time(`${name}: the whole scenario`, performance.now() - t0);
      await settle(t);
    }
    portGuard.stop();
    report.scenario = "end";
    const heart = t.heart?.stop();
    report.data.page = heart;
    report.note(
      `the page answered a trivial question every 3 s: ${heart?.asked} asks, slowest ${heart?.max_ms} ms, ${heart?.slow?.length ?? 0} slower than 2 s`,
    );
    const paid = standIn.calls();
    report.check(
      "no paid call reached the stand-in",
      paid.length === 0,
      JSON.stringify(paid.slice(0, 3)),
    );
    report.check(
      "no model round went unscripted",
      standIn.unscripted.rounds === 0,
      JSON.stringify(standIn.unscripted),
    );
  } finally {
    report.scenario = "clean-up";
    try {
      const runs = await spyRuns(t.d, 0).catch(() => null);
      if (runs) writeFileSync(path.join(runDir, "spy.json"), JSON.stringify(runs, null, 1));
    } catch {
      /* the page is gone */
    }
    try {
      if (created.length && app.running()) {
        await t.d.key("Escape");
        if (await t.d.eval("location.pathname.startsWith('/p/')")) {
          await openMenu(t.d, "File", "Close Project");
          await t.d.waitFor("!location.pathname.startsWith('/p/')", 20_000).catch(() => {});
        }
        report.note(`removed: ${JSON.stringify(await removeProjects(t.d, created))}`);
      }
    } catch (e) {
      report.note(`clean-up: ${String(e?.message ?? e)}`);
    }
    t.probe?.stop();
    await app.stop();
    await page.close();
    await standIn.close();
    for (const pid of created)
      if (OURS.test(pid) && existsSync(projectDir(pid)))
        rmSync(projectDir(pid), { recursive: true, force: true });
    report.data.ended = new Date().toISOString();
    report.write();
  }
}

// ---------------------------------------------------------------------------------------------------------------------

const clearCache = (t) =>
  rmSync(path.join(t.dir, "internals", "cache", "inspect"), {
    recursive: true,
    force: true,
    maxRetries: 20,
    retryDelay: 500,
  });

/** A look's own runs: those whose input or output is about `file`, excluding the app's own work on it (background). */
const isOwnWork = (r) =>
  r.background ||
  r.args.includes("baseline") ||
  r.args.some((a) => /ebur128|whisper|poster/i.test(a));

async function runsOf(t, from, file) {
  const s = await spyRuns(t.d, from);
  return (s?.runs ?? []).filter(
    (r) => !isOwnWork(r) && (file ? r.args.some((a) => samePath(a, file)) : true),
  );
}

async function settle(t) {
  await until(
    async () => {
      const s = await spyRuns(t.d, 0).catch(() => null);
      return !s || s.runs.every((r) => r.t1 !== null || isOwnWork(r) || /whisper/i.test(r.program));
    },
    120_000,
    500,
  );
}

/** One media look over MCP. `want` frames (0: an overview sheet). */
async function look(client, ref, args, want, ms = GIVE_UP_MS) {
  const call = client.start("inspect_media", { media_ref: ref, wait_seconds: 0, ...args }, 0);
  let timer = null;
  const gaveUp = new Promise((r) => {
    timer = setTimeout(() => r("gave-up"), ms);
  });
  const first = await Promise.race([call.done, gaveUp]);
  let a = first;
  let stopped = false;
  if (first === "gave-up") {
    stopped = true;
    await client.cancel(call.id, "the outside agent gave up waiting");
    a = await call.done;
  }
  clearTimeout(timer);
  const p = a.payload ?? {};
  const frames = Array.isArray(p.frames) ? p.frames.length : 0;
  const ok =
    !stopped &&
    !a.isError &&
    (want === 0 ? !!p.overview : frames > 0 && frames <= want && a.images.length > 0);
  return {
    ms: stopped ? ms : a.ms,
    stopped,
    frames,
    ok,
    images: a.images,
    method: p.look?.method ?? p.method ?? null,
    error: ok
      ? null
      : String(
          p.error ??
            a.rpcError ??
            a.transport ??
            (stopped ? "no answer before the agent gave up" : a.text),
        ).slice(0, 300),
    answer: a,
    callId: call.id,
  };
}

/** After a stopped look: its processes all ended (the app says so) and Windows shows none of them. */
async function leftBehind(t, runs, label) {
  const ids = new Set(runs.map((r) => r.runId));
  await until(
    async () => {
      const s = await spyRuns(t.d, 0);
      return s.runs.filter((r) => ids.has(r.runId)).every((r) => r.t1 !== null);
    },
    10_000,
    250,
  );
  const s = await spyRuns(t.d, 0);
  const open = s.runs.filter((r) => ids.has(r.runId) && r.t1 === null);
  // A run's process, told by its longest argument (an output path or a filter graph: one run's own), never by a common
  // token; and never the app's own work on the file (its preview copy, poster, loudness, speech).
  const mark = (r) => r.args.reduce((a, b) => (String(b).length > a.length ? String(b) : a), "");
  const marks = runs.map(mark).filter((m) => m.length >= 12);
  const isTheirs = (cmd) =>
    !OWN_WORK.test(String(cmd)) && marks.some((m) => String(cmd).includes(m));
  const live = (await liveSidecars(t.app.pid)).filter(
    (p) => isTheirs(p.cmd) || (LOOK_WORK.test(String(p.cmd)) && !OWN_WORK.test(String(p.cmd))),
  );
  report.check(
    `${label}: every process it started has ended (the app says so)`,
    open.length === 0,
    `${runs.length} processes started; still running: ${open.length}${
      open.length
        ? ` (${open
            .map((r) => `${r.program} ${r.args.slice(-1)[0]}`)
            .join(", ")
            .slice(0, 300)})`
        : ""
    }`,
  );
  report.check(
    `${label}: Windows shows none of its processes left`,
    live.length === 0,
    live.length ? live.map((p) => `${p.pid} ${String(p.cmd).slice(0, 200)}`).join(" | ") : "none",
  );
}

/** What the look read: originals and copies among its runs' inputs. */
function reads(runs, file, copy) {
  const inputs = runs.flatMap(inputsOf);
  return {
    original: inputs.filter((p) => samePath(p, file)).length,
    copy: copy ? inputs.filter((p) => samePath(p, copy)).length : 0,
    anyCopy: inputs.filter(isCopyPath).length,
  };
}

// ---------------------------------------------------------------------------------------------------------------------

async function stopShared(t) {
  const [a, b] = t.clients;
  clearCache(t);
  t.firstLookAt = Date.now();
  const from = await spyNext(t.d);
  const callA = a.start("inspect_media", { media_ref: t.refs.nocues, wait_seconds: 0, ...FIELD });
  const callB = b.start("inspect_media", { media_ref: t.refs.nocues, wait_seconds: 0, ...FIELD });
  await sleep(400);
  const early = await runsOf(t, from, MEDIA.nocues);
  report.note(
    `0.4 s in: ${early.length} processes on the file (${early.map((r) => `${r.program.split(/[\\/]/).pop()} ${r.t1 === null ? "running" : "ended"}`).join(", ")})`,
  );
  const stopAt = performance.now();
  await a.cancel(callA.id);
  const ansA = await callA.done;
  const stopToAnswer = performance.now() - stopAt;
  report.time("Stop of the first look at a file with no index, to its answer", stopToAnswer);
  report.check(
    "the stopped look answers within 5 s of its Stop",
    stopToAnswer < 5000,
    `${Math.round(stopToAnswer)} ms: ${ansA.text.slice(0, 200)}`,
  );
  const ansB = await callB.done;
  const pb = ansB.payload ?? {};
  const fb = Array.isArray(pb.frames) ? pb.frames.length : 0;
  report.time("the other chat's first look at the file, beside a stopped one", ansB.ms);
  report.check(
    "the other chat, which asked at the same moment, still gets its 12 frames",
    !ansB.isError && fb === 12 && ansB.images.length > 0,
    `${fb} frames, ${ansB.images.length} images: ${ansB.text.slice(0, 200)}`,
  );
  const all = await runsOf(t, from, MEDIA.nocues);
  report.note(
    `stop-shared: ${all.length} processes on the file; the index probe: ${all.filter((r) => r.args.includes("-read_intervals")).length}; kills sent: ${(await spyRuns(t.d, 0)).kills.length}`,
  );
  await sleep(2000);
  // Every process on the file has ended once both answered (the one look's Stop never strands the other's).
  await leftBehind(t, all, "both looks at the file, after one was stopped");
}

async function nocues(t) {
  const [a] = t.clients;
  for (let rep = 1; rep <= REPS; rep++) {
    clearCache(t);
    const from = await spyNext(t.d);
    const l = await look(a, t.refs.nocues, FIELD, 12);
    report.check(
      `rep ${rep}: the field's look at the file with no index answers with 12 frames`,
      l.ok,
      l.error ?? `${l.frames} frames`,
    );
    report.time("no index (VP9 81 min, no Cues): 12 frames in 150 s", l.ms, {
      rep,
      method: l.method,
    });
    const r = reads(await runsOf(t, from, null), MEDIA.nocues);
    report.note(`rep ${rep}: method ${l.method}; ${JSON.stringify(r)}`);
  }
  clearCache(t);
  let from = await spyNext(t.d);
  const ov = await look(a, t.refs.nocues, { overview: true }, 0);
  report.time("no index: the overview sheet", ov.ms, { stopped: ov.stopped, method: ov.method });
  claim(
    "the overview of the file with no index answers with its sheet within 60 s",
    ov.ok && ov.ms < 60_000,
    ov.stopped
      ? `no answer in ${GIVE_UP_MS / 1000} s: Stop pressed`
      : `${Math.round(ov.ms / 1000)} s ${ov.error ?? ""}`,
  );
  if (ov.stopped) {
    await sleep(2000);
    await leftBehind(t, await runsOf(t, from, null), "the overview stopped by its agent");
  }
  for (let rep = 1; rep <= REPS; rep++) {
    clearCache(t);
    from = await spyNext(t.d);
    const t0 = performance.now();
    const four = await Promise.all(FOUR.map((args) => look(a, t.refs.nocues, args, 12)));
    const batch = performance.now() - t0;
    report.check(
      `rep ${rep}: four looks at once at the file with no index each answer with 12 frames`,
      four.every((l) => l.ok),
      four.map((l) => (l.ok ? "ok" : l.error)).join("; "),
    );
    report.time("no index: four looks of 12 frames at once, all answered", batch, {
      rep,
      each: four.map((l) => Math.round(l.ms)),
      stopped: four.filter((l) => l.stopped).length,
    });
    if (four.some((l) => l.stopped))
      await leftBehind(t, await runsOf(t, from, null), "four looks, stopped by their agent");
  }
}

async function cues(t) {
  const [a] = t.clients;
  for (let rep = 1; rep <= REPS; rep++) {
    clearCache(t);
    const l = await look(a, t.refs.cues, FIELD, 12);
    report.check(
      `rep ${rep}: the field's look at the indexed file answers with 12 frames`,
      l.ok,
      l.error ?? "",
    );
    report.time("indexed (VP9 81 min, Cues): 12 frames in 150 s", l.ms, { rep, method: l.method });
    clearCache(t);
    const t0 = performance.now();
    const four = await Promise.all(FOUR.map((args) => look(a, t.refs.cues, args, 12)));
    report.check(
      `rep ${rep}: four looks at once at the indexed file each answer with 12 frames`,
      four.every((x) => x.ok),
      four.map((x) => (x.ok ? "ok" : x.error)).join("; "),
    );
    report.time("indexed: four looks of 12 frames at once, all answered", performance.now() - t0, {
      rep,
      each: four.map((x) => Math.round(x.ms)),
    });
  }
}

async function twoChats(t) {
  const [a, b] = t.clients;
  clearCache(t);
  let t0 = performance.now();
  const [la, lb] = await Promise.all([
    look(a, t.refs.nocues, FIELD, 12),
    look(b, t.refs.nocues, FIELD, 12),
  ]);
  report.time(
    "two chats, the same look at the file with no index at once",
    performance.now() - t0,
    { a: Math.round(la.ms), b: Math.round(lb.ms) },
  );
  report.check(
    "both chats' looks at the file with no index answer with their 12 frames",
    la.ok && lb.ok,
    `a: ${la.ok ? "ok" : la.error}; b: ${lb.ok ? "ok" : lb.error}`,
  );
  report.check(
    "both chats see the same pictures",
    la.images.length > 0 && la.images.join() === lb.images.join(),
    `${la.images.length} and ${lb.images.length} images`,
  );
  clearCache(t);
  t0 = performance.now();
  const [oa, ob] = await Promise.all([
    look(a, t.refs.cues, { overview: true }, 0),
    look(b, t.refs.cues, { overview: true }, 0),
  ]);
  report.time("two chats, the same overview of the indexed file at once", performance.now() - t0, {
    a: Math.round(oa.ms),
    b: Math.round(ob.ms),
  });
  report.check(
    "both chats' overviews of the indexed file answer with a sheet",
    oa.ok && ob.ok,
    `a: ${oa.ok ? "ok" : oa.error}; b: ${ob.ok ? "ok" : ob.error}`,
  );
}

async function copyRule(t) {
  const [a] = t.clients;
  const copyOf = {};
  for (const k of ["vp9", "hevc10", "pq8"]) {
    const rel = await t.d.eval(
      `import('/src/preview/proxyPaths.ts').then((m) => m.proxyRel(${JSON.stringify(MEDIA[k])}))`,
    );
    copyOf[k] = path.join(t.dir, ...String(rel).split("/"));
  }
  const sources = ["vp9", "hevc10", "pq8"].map((k) => MEDIA[k]);
  const t0 = performance.now();
  const ready = await until(
    async () => {
      if (!Object.values(copyOf).every((f) => existsSync(f))) return null;
      const s = await spyRuns(t.d, 0);
      return (
        s.runs.filter(
          (r) =>
            r.t1 === null &&
            r.args.includes("baseline") &&
            inputsOf(r).some((p) => sources.some((src) => samePath(p, src))),
        ).length === 0
      );
    },
    600_000,
    2000,
  );
  report.time(
    "the app's preview copies of the three short files, after the lane's other looks",
    performance.now() - t0,
  );
  report.check(
    "the app made a preview copy of each of the three files",
    !!ready,
    JSON.stringify(Object.fromEntries(Object.entries(copyOf).map(([k, f]) => [k, existsSync(f)]))),
  );
  const seen = {};
  for (const k of ["vp9", "hevc10", "pq8"]) {
    clearCache(t);
    const from = await spyNext(t.d);
    const l = await look(a, t.refs[k], { max_frames: 4 }, 4);
    report.check(`${k}: the look answers with its frames`, l.ok, l.error ?? "");
    report.time(`${k}: 4 frames over the file, its copy on disk`, l.ms, { method: l.method });
    seen[k] = { ...reads(await runsOf(t, from, null), MEDIA[k], copyOf[k]), method: l.method };
  }
  report.note(`what each look read: ${JSON.stringify(seen)}`);
  claim(
    "the 8-bit SDR file (VP9 1440p60) is looked at through its preview copy",
    seen.vp9.copy > 0 && seen.vp9.original === 0,
    JSON.stringify(seen.vp9),
  );
  report.check(
    "the 10-bit file (HEVC 4K60) is looked at through its original, never its copy",
    seen.hevc10.original > 0 && seen.hevc10.copy === 0,
    JSON.stringify(seen.hevc10),
  );
  report.check(
    "the 8-bit HDR file (PQ, BT.2020) is looked at through its original, never its copy",
    seen.pq8.original > 0 && seen.pq8.copy === 0,
    JSON.stringify(seen.pq8),
  );
}

async function hevc10(t) {
  const [a] = t.clients;
  clearCache(t);
  const from = await spyNext(t.d);
  const l = await look(a, t.refs.hevc10long, { max_frames: 12 }, 12);
  report.check("twelve frames over the 10-minute 10-bit file", l.ok, l.error ?? "");
  report.time("HEVC 10-bit 4K60 10 min: 12 frames over the whole file", l.ms, { method: l.method });
  const r = reads(await runsOf(t, from, null), MEDIA.hevc10long);
  report.note(`what it read: ${JSON.stringify(r)}`);
  report.check(
    "the 10-bit file is read from its original, never a copy",
    r.original > 0 && r.anyCopy === 0,
    JSON.stringify(r),
  );
}

/** The app's own work on a file (a poster, a preview copy, loudness, speech), told from its command line. */
const OWN_WORK =
  /[\\/]internals[\\/]cache[\\/](posters|proxies)[\\/]|\bbaseline\b|ebur128|whisper|-ar\s+"?16000/i;
const LOOK_WORK = /[\\/]internals[\\/]cache[\\/]inspect[\\/]/i;

async function background(t) {
  const procs = await t.probe.procs();
  // The import's own work: what the app started on its files before any look (the first scenario's start).
  const before = t.firstLookAt ?? (t.importedAt ?? Date.now()) + 60_000;
  const own = procs.filter(
    (p) =>
      p.t < before &&
      (OWN_WORK.test(String(p.cmd)) || /whisper/i.test(p.name)) &&
      !LOOK_WORK.test(String(p.cmd)),
  );
  const looks = procs.filter((p) => LOOK_WORK.test(String(p.cmd)));
  const tally = (ps) => {
    const out = {};
    for (const p of ps)
      out[PRIORITY[p.priority] ?? String(p.priority)] =
        (out[PRIORITY[p.priority] ?? String(p.priority)] ?? 0) + 1;
    return out;
  };
  const ownPrio = tally(own);
  const lookPrio = tally(looks);
  const s = await spyRuns(t.d, t.importFrom ?? 0);
  report.note(
    `the import's own work before the first look: ${own.length} processes, first-seen priority ${JSON.stringify(ownPrio)} (${own
      .map((p) => p.name.replace(/-x86_64.*$/, ""))
      .join(", ")
      .slice(
        0,
        300,
      )}); runs the page asked below normal: ${s.runs.filter((r) => r.background).length}`,
  );
  report.note(`look processes: ${looks.length}, first-seen priority ${JSON.stringify(lookPrio)}`);
  claim(
    "the import's own work (posters, preview copies, loudness, speech) runs below normal from its first moment",
    own.length > 0 && (ownPrio.BelowNormal ?? 0) + (ownPrio.Idle ?? 0) === own.length,
    JSON.stringify(ownPrio),
  );
  report.check(
    "a look's own frame processes are never lowered by the app (normal at first sight)",
    looks.length > 0 && (lookPrio.Normal ?? 0) >= Math.ceil(looks.length * 0.95),
    `${JSON.stringify(lookPrio)} (the lab's priority guard may lower a process between its start and the probe's first sight)`,
  );
}

async function stopChat(t) {
  clearCache(t);
  t.standIn.replies.length = 0;
  t.standIn.script(
    callTools(
      [
        {
          name: "inspect_media",
          arguments: { media_ref: t.refs.longgop, max_frames: 12, wait_seconds: 0 },
        },
      ],
      "I'll look at it.",
    ),
    say("Here is what I saw."),
  );
  const from = await spyNext(t.d);
  await sendChat(t.d, "Look at the long recording.");
  const started = await until(
    async () => (await runsOf(t, from, MEDIA.longgop)).length > 0,
    60_000,
    200,
  );
  report.check("the chat's look starts its processes", !!started);
  await sleep(3000);
  const stop = await pressChatStop(t.d, 20_000);
  report.check(
    "the chat shows its Stop button while its look runs",
    !!stop.pressed,
    stop.pressed ? "" : JSON.stringify(stop.state),
  );
  if (!stop.pressed) {
    await t.d.screenshot(path.join(runDir, "stop-chat-no-stop-button.png")).catch(() => {});
    await until(async () => (await chatStreaming(t.d)) === false, 400_000, 500);
    t.standIn.replies.length = 0;
    return;
  }
  const idle = await until(async () => (await chatStreaming(t.d)) === false, 30_000, 100);
  const stopToIdle = performance.now() - stop.pressed;
  report.time("the chat's Stop during a media look to the chat being free", stopToIdle);
  report.check(
    "Stop ends the chat's turn within 10 s",
    !!idle && stopToIdle < 10_000,
    `${Math.round(stopToIdle)} ms`,
  );
  await sleep(2000);
  await leftBehind(t, await runsOf(t, from, MEDIA.longgop), "the stopped media look (in-app chat)");
  t.standIn.replies.length = 0;
}

async function capScenario(t) {
  clearCache(t);
  t.standIn.replies.length = 0;
  let toolResult = null;
  let toolResultAt = null;
  t.standIn.script(
    callTools(
      [
        {
          name: "inspect_media",
          arguments: { media_ref: t.refs.longgop, max_frames: 12, wait_seconds: 0 },
        },
      ],
      "I'll look at it.",
    ),
    (round) => {
      toolResult = round.toolResults?.[0]?.result ?? null;
      toolResultAt = performance.now();
      return say("Done.");
    },
  );
  const from = await spyNext(t.d);
  const t0 = performance.now();
  await sendChat(t.d, "Look at the whole long recording.");
  await until(async () => toolResultAt !== null, 420_000, 1000);
  const idle = await until(async () => (await chatStreaming(t.d)) === false, 60_000, 250);
  const ms = (toolResultAt ?? performance.now()) - t0;
  report.time(
    "a chat's media look at a file with one keyframe, from Enter to the tool's answer",
    ms,
  );
  report.note(`the tool's answer the model was sent: ${JSON.stringify(toolResult).slice(0, 400)}`);
  report.check(
    "the tool answers within 340 s (the 5-minute bound and its grace)",
    !!toolResultAt && ms < 340_000,
    `${Math.round(ms / 1000)} s`,
  );
  report.check("the chat's turn ends after it", !!idle);
  if (toolResult?.timed_out === true) {
    report.check(
      "stopped at the 5-minute bound (290-340 s), and the model is told",
      ms > 290_000,
      `${Math.round(ms / 1000)} s`,
    );
  } else
    report.note(
      `the look did not reach the bound: it answered ok=${toolResult?.ok} in ${Math.round(ms / 1000)} s`,
    );
  await sleep(3000);
  await leftBehind(
    t,
    await runsOf(t, from, MEDIA.longgop),
    toolResult?.timed_out ? "the look stopped at the bound" : "the long look",
  );
  report.note(`the chat after it: ${(await paneText(t.d)).slice(-300)}`);
  t.standIn.replies.length = 0;
}

async function exportAfterLooks(t) {
  const [a] = t.clients;
  const at = 600 * 60;
  const doc = {
    units: "frames",
    canvas: { width: 2560, height: 1440, fps: 60 },
    tracks: [
      {
        id: "v1",
        kind: "video",
        z: 0,
        clips: [
          {
            id: "with_cues",
            kind: "video",
            media_ref: t.refs.cues,
            timeline_in: 0,
            timeline_out: 180,
            source_in: at,
            source_out: at + 180,
            fit: "contain",
          },
          {
            id: "no_cues",
            kind: "video",
            media_ref: t.refs.nocues,
            timeline_in: 180,
            timeline_out: 360,
            source_in: at,
            source_out: at + 180,
            fit: "contain",
          },
        ],
      },
    ],
    failures: [],
  };
  writeFileSync(path.join(t.dir, "internals", "timeline.json"), JSON.stringify(doc));
  const reloaded = await t.d
    .eval(
      `window.__artdaddyTest?.editor.getState().reload().then(() => 'ok', (e) => 'threw: ' + String(e))`,
    )
    .catch((e) => `threw: ${e.message}`);
  if (reloaded !== "ok") throw new Error(`the editor did not reload the timeline: ${reloaded}`);
  const outDir = path.join(runDir, "export");
  mkdirSync(outDir, { recursive: true });
  const file = path.join(outDir, "media-export.mp4");
  const seenBefore = new Set((await t.probe.procs()).map((p) => p.pid));
  const t0 = performance.now();
  const call = a.start("export", { output_path: file });
  const answered = { v: null };
  call.done.then((x) => (answered.v = x));
  let asked = 0;
  let last = "";
  const done = await until(
    async () => {
      const q = await t.d
        .eval(
          `[...document.querySelectorAll('[data-export-question] button')].map((b) => b.innerText.trim())`,
        )
        .catch(() => []);
      if (Array.isArray(q) && q.some((b) => /^Continue/.test(b))) {
        asked += 1;
        await t.d
          .clickText(
            q.find((b) => /^Continue/.test(b)),
            { sel: "[data-export-question] button" },
          )
          .catch(() => {});
      }
      const encoding = (await t.probe.procs()).some(
        (p) => p.gone === null && /ftp:\/\/export:/.test(String(p.cmd)),
      );
      const size = existsSync(file) ? statSync(file).size : -1;
      const steady = `${size}` === last;
      last = `${size}`;
      return answered.v && size > 0 && !encoding && steady;
    },
    900_000,
    2000,
  );
  report.time(
    "export of the media project after looks, to the file on disk",
    performance.now() - t0,
    { asked },
  );
  report.note(`the export call answered: ${answered.v?.text?.slice(0, 300)}`);
  report.check("the export delivered its file", !!done);
  const files = existsSync(file)
    ? [{ name: path.basename(file), size: statSync(file).size, sha256: sha256(file) }]
    : [];
  const cmds = (await t.probe.procs())
    .filter((p) => !seenBefore.has(p.pid) && /ftp:\/\/export:/.test(String(p.cmd)))
    .map((p) => normalizedCommand(p.cmd));
  report.data.export = { files, commands: cmds };
  report.note(`export: ${JSON.stringify(files)}; ${cmds.length} encoder command(s)`);
  if (files.length) {
    const pr = spawnSync(
      path.join(root, "src-tauri", "binaries", "artdaddy-ffprobe-x86_64-pc-windows-msvc.exe"),
      [
        "-v",
        "error",
        "-show_entries",
        "stream=codec_name,width,height,nb_frames,duration",
        "-of",
        "json",
        file,
      ],
      { encoding: "utf8" },
    );
    report.note(`${files[0].name}: ${pr.stdout.replace(/\s+/g, " ").slice(0, 400)}`);
  }
  if (BASELINE && existsSync(BASELINE)) {
    const base = JSON.parse(readFileSync(BASELINE, "utf8")).export;
    report.check(
      "the exported file is byte-identical to staging's",
      !!base &&
        base.files.length === files.length &&
        base.files.every((f, i) => f.sha256 === files[i].sha256),
      `staging ${JSON.stringify(base?.files)} | this ${JSON.stringify(files)}`,
    );
    const sameCmd = base && JSON.stringify(base.commands) === JSON.stringify(cmds);
    report.check(
      "the export's encoder commands are the same as staging's",
      !!sameCmd,
      sameCmd
        ? ""
        : `staging ${JSON.stringify(base?.commands).slice(0, 900)} | this ${JSON.stringify(cmds).slice(0, 900)}`,
    );
  } else report.note("no --baseline: the export is recorded for the next arm to compare");
}

main().then(
  () => {
    const failed = report.failed;
    console.log(
      `[looks] ${ARM}: ${report.data.checks.length - failed.length} passed, ${failed.length} failed; report ${report.file}`,
    );
    process.exit(failed.length ? 1 : 0);
  },
  (e) => {
    console.error(`[looks] FAILED: ${e?.stack ?? e}`);
    report.data.error = String(e?.stack ?? e);
    report.write();
    process.exit(1);
  },
);
