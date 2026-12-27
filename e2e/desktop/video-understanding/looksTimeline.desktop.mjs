// QA of art-daddy/artdaddy#206 (timeline looks: one pool, the look door, layers cut before pixel work, and the look switch
// both on as it ships), in the REAL app, the way an outside agent and a person meet it (art-daddy/backlog#273).
//
//   python <wiki>/scripts/dispatch.py slot real-app --item <item> -- node --experimental-websocket
//     e2e/desktop/video-understanding/looksTimeline.desktop.mjs --arm pr|staging [--only a,b] [--reps 2] [--baseline <report.json>]
//
// The same file runs on staging first (`--arm staging`: copied into a staging worktree, the baseline, where the pull
// request's own claims are recorded, not judged) and on the pull request's build (`--arm pr`: every check judged).
// Scenarios (`--only` picks some, by name):
//   alone-four   the field's 4-layer timeline (1080x1920, blur under contain, crossfade, whip, dip to white): one look of
//                6 frames, then four looks at once, `--reps` times each; the look processes' door, job and power state.
//   stop-mcp     two outside chats look at once; one presses Stop (notifications/cancelled) 3 s in: its answer comes
//                at once, its processes end, the other chat's look still answers with all its frames.
//   stop-chat    the in-app chat's look, and the person's Stop button 3 s after its first frame process: the turn ends
//                and no look process is left.
//   two-chats    two outside chats ask the same look at once: both answer, with the same frames.
//   switch       the look switch: `off`, then as it ships (nothing stored), then `off` again, without clearing the frame
//                cache: a frame drawn in one mode never answers a look in the other.
//   export       an export of two clips of the same project after the looks: its file and its ffmpeg command, against
//                `--baseline` (staging's report): exports never take the look's size or copy.
//   copy-rule    an 8-bit SDR layer (VP9 1440p60), a 10-bit layer (HEVC 4K60) and an 8-bit HDR layer (PQ, BT.2020),
//                each with the preview copy the app made: as it ships a look reads only the 8-bit SDR layer's copy.
//   cap          the in-app chat's look deep in a file with one keyframe runs past the 5-minute bound on a read tool:
//                stopped at the bound, and no look process left.
//
// What a run needs and does (the qa skill): the shell built from THIS worktree under the MCP lane's identity
// (../mcp/app.mjs: `com.artdaddy.qa.mcp`, window "ArtDaddy QA (test): MCP lane"), its page from a Vite server, the e2e
// sign-in bypass; the API is the generation lane's stand-in (../generation/standIn.mjs: /auth/ routes 503, unread; the
// in-app chat's replies pre-written; any paid call refused and counted); the app's MCP door on a port of its own
// (../uisweep/mcpPort.mjs; ARTDADDY_QA_LOOKS_MCP_PORT, 19807), never the installed app's 19787, and MCP requests only while
// Windows says this run's app holds it, and only to free, local tools; no model key in the environment. Throwaway data: one project
// `sweep_qa-looks timeline`, removed at the end. The media are the lab's test set (ARTDADDY_LAB_DIR/testsets/looks).
//
// Evidence, in reports/qa/looks/timeline-<arm>-<stamp>/: report.json (every check, wait, note and the build), the spy's
// record of every process the page asked the app to run (spy.json), the process probe (probe.jsonl), the stand-in's
// request log, the app logs and the exported files. Exit code 1 when a check failed (on staging, a baseline is never one).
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
  isLookOutput,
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

process.env.ARTDADDY_QA_MCP_PAGE_PORT ||= "5397";
process.env.ARTDADDY_QA_MCP_CDP_PORT ||= "9397";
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
const API_PORT = Number(process.env.ARTDADDY_QA_LOOKS_API_PORT || 8397);
const OURS = /^sweep_qa_looks_/;
const FREE_TOOLS = new Set([
  "manage_project",
  "import_media",
  "inspect_timeline",
  "export",
  "manage_exports",
]);
const LEAN_KEY = "artdaddy-look-lean-v1";
const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
const runDir = path.join(root, "reports", "qa", "looks", `timeline-${ARM}-${stamp}`);
mkdirSync(runDir, { recursive: true });
const git = (...args) =>
  spawnSync("git", ["-C", root, ...args], { encoding: "utf8" }).stdout.trim();

const MEDIA = {
  field: path.join(TESTSET, "timeline", "tl_480x272_h264.mp4"),
  vp9: path.join(TESTSET, "media", "segments", "vp9_1440p60_60s.mkv"),
  hevc10: path.join(TESTSET, "media", "segments", "hevc10_2160p60_20s.mp4"),
  pq8: path.join(TESTSET, "qa", "pq8_1440p60_20s.mkv"),
  longgop: path.join(TESTSET, "qa", "longgop_1080p60_30min.mp4"),
};

// The field's timeline (user report of 8 Dec): a 1080x1920 canvas at 30 fps, two tracks of the same four spans of one
// clip, a blurred cover layer under a contain layer, the field's grade and transitions.
const SPANS = [
  [427, 624],
  [1785, 2077],
  [2136, 2350],
  [3375, 3759],
];
const TRANSITIONS = [
  null,
  { kind: "crossfade", duration: 18 },
  { kind: "whip", duration: 12 },
  { kind: "dip-to-white", duration: 12 },
];
const GRADE = { contrast: 1.05, saturation: 1.12, vibrance: 0.1 };
const LOOKS = {
  dip: { start_frame: 697, end_frame: 709, max_frames: 6 },
  "xfade-a": { start_frame: 188, end_frame: 206, max_frames: 6 },
  whip: { start_frame: 483, end_frame: 495, max_frames: 6 },
  "xfade-b": { start_frame: 187, end_frame: 205, max_frames: 6 },
};

function fieldTimeline(ref) {
  const clips = (prefix, extra) => {
    let t = 0;
    return SPANS.map(([si, so], i) => {
      const clip = {
        id: `${prefix}${i + 1}`,
        kind: "video",
        media_ref: ref,
        timeline_in: t,
        timeline_out: t + (so - si),
        source_in: si,
        source_out: so,
        color: GRADE,
        ...extra,
        ...(TRANSITIONS[i] ? { transition_in: TRANSITIONS[i] } : {}),
      };
      t += so - si;
      return clip;
    });
  };
  return {
    units: "frames",
    canvas: { width: 1080, height: 1920, fps: 30 },
    tracks: [
      {
        id: "blur_bg",
        kind: "video",
        z: 0,
        clips: clips("b", {
          fit: "cover",
          opacity: 0.72,
          effects: [{ type: "blur", params: { radius: 18 } }],
        }),
      },
      { id: "v1", kind: "video", z: 1, clips: clips("a", { fit: "contain" }) },
    ],
    failures: [],
  };
}

/** Three layers of 5 s each, one per source, all on canvas together (contain, half opacity on top). */
function copyRuleTimeline(refs) {
  const clip = (id, ref, z) => ({
    id,
    kind: "video",
    media_ref: ref,
    timeline_in: 0,
    timeline_out: 150,
    source_in: 150,
    source_out: 300,
    fit: "contain",
    ...(z ? { opacity: 0.6 } : {}),
  });
  return {
    units: "frames",
    canvas: { width: 1920, height: 1080, fps: 30 },
    tracks: [
      { id: "sdr8", kind: "video", z: 0, clips: [clip("c_sdr8", refs.vp9, 0)] },
      { id: "ten", kind: "video", z: 1, clips: [clip("c_ten", refs.hevc10, 1)] },
      { id: "pq", kind: "video", z: 2, clips: [clip("c_pq", refs.pq8, 2)] },
    ],
    failures: [],
  };
}

/** One clip 29 minutes into a file whose only keyframe is its first frame: every frame of a look decodes 29 minutes. */
function capTimeline(ref) {
  const at = 29 * 60 * 30;
  return {
    units: "frames",
    canvas: { width: 1920, height: 1080, fps: 30 },
    tracks: [
      {
        id: "v1",
        kind: "video",
        z: 0,
        clips: [
          {
            id: "deep",
            kind: "video",
            media_ref: ref,
            timeline_in: 0,
            timeline_out: 300,
            source_in: at,
            source_out: at + 300,
            fit: "contain",
          },
        ],
      },
    ],
    failures: [],
  };
}

const report = new Report(path.join(runDir, "report.json"), {
  lane: "e2e/desktop/video-understanding/looksTimeline.desktop.mjs",
  arm: ARM,
  started: new Date().toISOString(),
  reps: REPS,
  only: ONLY ? [...ONLY] : null,
});
/** A claim of the pull request: judged on its build, recorded as the baseline on staging. */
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
  let probe = null;
  const created = [];
  const t = { standIn, app, d: null, ref: null, dir: null, clients: null, frames: {} };
  try {
    const boot = await app.launch("looks-timeline");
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
    probe = startProbe(app.pid, path.join(runDir, "probe.jsonl"));
    t.probe = probe;
    const portGuard = startPortGuard(LANE_MCP_PORT, app.pid);
    t.clients = ["a", "b"].map((n) =>
      lookClient({
        name: `artdaddy-qa-looks-${n}`,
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
      name: "sweep_qa-looks timeline",
    });
    const id = made.payload?.created;
    if (id) created.push(id);
    if (!id || !OURS.test(id))
      throw new Error(`manage_project create answered: ${made.text.slice(0, 300)}`);
    t.dir = projectDir(id);
    const imported = await t.clients[0].call("import_media", { source: { path: MEDIA.field } });
    t.ref = imported.payload?.media_ref;
    if (!/^media_/.test(String(t.ref)))
      throw new Error(`import_media answered: ${imported.text.slice(0, 300)}`);
    await unlockAi(t.d);
    t.heart = startHeartbeat(t.d);

    const scenarios = [
      ["alone-four", aloneFour],
      ["stop-mcp", stopMcp],
      ["stop-chat", stopChat],
      ["two-chats", twoChats],
      ["switch", lookSwitch],
      ["export", exportAfterLooks],
      ["copy-rule", copyRule],
      ["cap", capScenario],
    ];
    for (const [name, run] of scenarios) {
      if (ONLY && !ONLY.has(name)) continue;
      report.scenario = name;
      const t0 = performance.now();
      try {
        await setLean(t.d, null);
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
    probe?.stop();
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

async function setLean(d, word) {
  return d.eval(
    word === null
      ? `(localStorage.removeItem(${JSON.stringify(LEAN_KEY)}), String(localStorage.getItem(${JSON.stringify(LEAN_KEY)})))`
      : `(localStorage.setItem(${JSON.stringify(LEAN_KEY)}, ${JSON.stringify(word)}), String(localStorage.getItem(${JSON.stringify(LEAN_KEY)})))`,
  );
}

async function useTimeline(t, doc) {
  writeFileSync(path.join(t.dir, "internals", "timeline.json"), JSON.stringify(doc));
  const reloaded = await t.d
    .eval(
      `window.__artdaddyTest?.editor.getState().reload().then(() => (window.__artdaddyTest.editor.getState().timeline?.tracks ?? []).map((t) => (t.clips ?? []).length).join(','), (e) => 'threw: ' + String(e))`,
    )
    .catch((e) => `threw: ${e.message}`);
  if (String(reloaded).startsWith("threw"))
    throw new Error(`the editor did not reload the timeline: ${reloaded}`);
  return reloaded;
}

const clearCache = (t) =>
  rmSync(path.join(t.dir, "internals", "cache", "inspect"), {
    recursive: true,
    force: true,
    maxRetries: 20,
    retryDelay: 500,
  });
const cacheNames = (t) => {
  try {
    return readdirSync(path.join(t.dir, "internals", "cache", "inspect")).filter(
      (n) => /^tl_.*\.jpg$/.test(n) && !/\.tmp\.jpg$/.test(n),
    );
  } catch {
    return [];
  }
};

/** Wait until no look process of the page is running (so one scenario's work never runs into the next one's). */
async function settle(t) {
  await until(
    async () => {
      const s = await spyRuns(t.d, 0).catch(() => null);
      return !s || s.runs.every((r) => r.t1 !== null || r.background || !isLookOutput(r.args));
    },
    120_000,
    500,
  );
}

/** One timeline look over MCP: the answer, its time, its frames. */
async function look(client, name, args = LOOKS[name]) {
  const a = await client.call("inspect_timeline", args);
  const p = a.payload ?? {};
  const frames = Array.isArray(p.frames) ? p.frames.length : 0;
  return {
    name,
    ms: a.ms,
    frames,
    ok:
      !a.isError &&
      p.ok === true &&
      frames === (args.max_frames ?? 6) &&
      p.frames_attached === frames &&
      a.images.length === frames,
    images: a.images,
    numbers: Array.isArray(p.frame_numbers) ? p.frame_numbers : [],
    error:
      p.ok === true ? null : String(p.error ?? a.rpcError ?? a.transport ?? a.text).slice(0, 300),
    answer: a,
  };
}

/** The look runs (not background work) the spy saw from index `from`, and their frames. */
async function lookRunsSince(t, from) {
  const s = await spyRuns(t.d, from);
  return (s?.runs ?? []).filter((r) => isLookOutput(r.args));
}
const frameOf = (r) => {
  const m = r.args.map((a) => /tl_[^\\/]*?_(\d+)_768g/.exec(a)).find(Boolean);
  return m ? Number(m[1]) : null;
};

/** After a stopped or bounded look: are its processes all ended (the app says so, and Windows shows none)? */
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
  const live = (await liveSidecars(t.app.pid)).filter((p) =>
    /[\\/]internals[\\/]cache[\\/]inspect[\\/]/i.test(String(p.cmd)),
  );
  report.check(
    `${label}: every process it started has ended (the app says so)`,
    open.length === 0,
    `${runs.length} look processes started; still running: ${open.length}${
      open.length
        ? ` (${open
            .map((r) => r.args.slice(-1)[0])
            .join(", ")
            .slice(0, 300)})`
        : ""
    }`,
  );
  report.check(
    `${label}: Windows shows no look process of the app left`,
    live.length === 0,
    live.length ? live.map((p) => `${p.pid} ${String(p.cmd).slice(0, 200)}`).join(" | ") : "none",
  );
  return { open: open.length, live: live.length };
}

// ---------------------------------------------------------------------------------------------------------------------

async function aloneFour(t) {
  await useTimeline(t, fieldTimeline(t.ref));
  const [a] = t.clients;
  clearCache(t);
  const warm = await look(a, "dip");
  report.time("one timeline look of 6 frames, the first after start (not judged)", warm.ms, {
    ok: warm.ok,
  });
  t.frames.dip = warm.numbers;
  for (let rep = 1; rep <= REPS; rep++) {
    clearCache(t);
    const one = await look(a, "dip");
    report.check(
      `rep ${rep}: one look answers with its 6 frames`,
      one.ok,
      one.error ?? `${one.frames} frames`,
    );
    report.time("one timeline look of 6 frames, 4 layers", one.ms, { rep, ok: one.ok });
    clearCache(t);
    const from = await spyNext(t.d);
    const t0 = performance.now();
    const four = await Promise.all(Object.keys(LOOKS).map((n) => look(a, n)));
    const batch = performance.now() - t0;
    report.check(
      `rep ${rep}: four looks at once each answer with their 6 frames`,
      four.every((l) => l.ok),
      four.map((l) => `${l.name}:${l.ok ? "ok" : l.error}`).join("; "),
    );
    report.time("four timeline looks at once, all answered", batch, {
      rep,
      each: four.map((l) => Math.round(l.ms)),
    });
    for (const l of four)
      report.time("each of four timeline looks at once", l.ms, { rep, look: l.name });
    const runs = await lookRunsSince(t, from);
    if (rep === 1) {
      await sleep(1500);
      const procs = (await t.probe.procs()).filter(
        (p) =>
          /[\\/]internals[\\/]cache[\\/]inspect[\\/]/i.test(String(p.cmd)) &&
          p.t >= Date.now() - batch - 60_000,
      );
      const fast = procs.filter((p) => p.control === 1 && p.state === 0).length;
      const inJob = procs.filter((p) => p.injob === true).length;
      const prio = {};
      for (const p of procs)
        prio[PRIORITY[p.priority] ?? p.priority] =
          (prio[PRIORITY[p.priority] ?? p.priority] ?? 0) + 1;
      report.note(
        `four at once: ${runs.length} look processes asked for; the probe saw ${procs.length}: ${fast} at full speed (power throttling off), ${inJob} in a job; first-seen priority ${JSON.stringify(prio)}`,
      );
      claim(
        "each look process is started by the look door (lookWork)",
        runs.length > 0 && runs.every((r) => r.look),
        `${runs.filter((r) => r.look).length} of ${runs.length}`,
      );
      claim(
        "each look process the probe saw runs at full speed (power throttling off) in the app's job",
        procs.length > 0 && fast === procs.length && inJob === procs.length,
        `${fast} full speed, ${inJob} in a job, of ${procs.length} seen`,
      );
      const concurrent = maxConcurrent(runs);
      report.note(`four at once: at most ${concurrent} look processes ran at the same moment`);
      claim(
        "at most 4 timeline frame processes run at once",
        concurrent <= 4,
        `at most ${concurrent}`,
      );
      // The look's own size (the switch's `size`, on as it ships): the graph's canvas is 768 px on its long side, not the
      // project's 1080x1920.
      const canvases = new Set(
        runs.map((r) => {
          const graph = r.args[r.args.indexOf("-filter_complex") + 1] ?? "";
          return /color=c=[^:]+:s=(\d+x\d+)/.exec(graph)?.[1] ?? "?";
        }),
      );
      report.note(`the canvas each look process composited at: ${[...canvases].join(", ")}`);
      claim(
        "as it ships, a look composites at its own 768 px (432x768), not the canvas's 1080x1920",
        canvases.size === 1 && canvases.has("432x768"),
        [...canvases].join(", "),
      );
    }
  }
}

function maxConcurrent(runs) {
  const ev = [];
  for (const r of runs) {
    ev.push([r.t0, 1]);
    ev.push([r.t1 ?? Number.MAX_SAFE_INTEGER, -1]);
  }
  ev.sort((x, y) => x[0] - y[0] || x[1] - y[1]);
  let n = 0;
  let max = 0;
  for (const [, d] of ev) {
    n += d;
    max = Math.max(max, n);
  }
  return max;
}

async function stopMcp(t) {
  await useTimeline(t, fieldTimeline(t.ref));
  const [a, b] = t.clients;
  clearCache(t);
  const from = await spyNext(t.d);
  const callA = a.start("inspect_timeline", LOOKS.dip);
  const callB = b.start("inspect_timeline", LOOKS.whip);
  await sleep(3000);
  const stopAt = performance.now();
  await a.cancel(callA.id);
  const answerA = await callA.done;
  const stopToAnswer = performance.now() - stopAt;
  report.time("Stop of an outside chat's look to its answer", stopToAnswer);
  report.check(
    "the stopped look answers within 15 s of its Stop",
    stopToAnswer < 15_000,
    `${Math.round(stopToAnswer)} ms: ${answerA.text.slice(0, 200)}`,
  );
  const answerB = await callB.done;
  const pb = answerB.payload ?? {};
  report.check(
    "the other chat's look, running beside it, still answers with all 6 frames",
    !answerB.isError && pb.ok === true && pb.frames_attached === 6,
    answerB.text.slice(0, 200),
  );
  report.time("the other chat's look, beside a stopped one", answerB.ms);
  const runs = await lookRunsSince(t, from);
  const dipFrames = new Set(t.frames.dip?.length ? t.frames.dip : [697, 699, 701, 703, 705, 707]);
  const mine = runs.filter((r) => dipFrames.has(frameOf(r)));
  report.note(
    `stop-mcp: ${runs.length} look processes in the window, ${mine.length} of the stopped look; kills sent: ${(await spyRuns(t.d, 0)).kills.length}`,
  );
  await sleep(2000);
  await leftBehind(t, mine, "the stopped look (outside chat)");
}

async function stopChat(t) {
  await useTimeline(t, fieldTimeline(t.ref));
  clearCache(t);
  t.standIn.replies.length = 0;
  t.standIn.script(
    callTools(
      [{ name: "inspect_timeline", arguments: LOOKS.dip }],
      "I'll look at the dip to white.",
    ),
    say("Here is what I saw."),
  );
  const from = await spyNext(t.d);
  await sendChat(t.d, "Look at the dip to white in the middle.");
  const started = await until(async () => (await lookRunsSince(t, from)).length > 0, 60_000, 200);
  report.check("the chat's look starts its frame processes", !!started);
  await sleep(3000);
  const stop = await pressChatStop(t.d, 20_000);
  report.check(
    "the chat shows its Stop button while its look runs",
    !!stop.pressed,
    stop.pressed ? "" : JSON.stringify(stop.state),
  );
  if (!stop.pressed) {
    await t.d.screenshot(path.join(runDir, "stop-chat-no-stop-button.png")).catch(() => {});
    await until(async () => (await chatStreaming(t.d)) === false, 180_000, 500);
    t.standIn.replies.length = 0;
    return;
  }
  const idle = await until(async () => (await chatStreaming(t.d)) === false, 30_000, 100);
  const stopToIdle = performance.now() - stop.pressed;
  report.time("the chat's Stop during a look to the chat being free", stopToIdle);
  report.check(
    "Stop ends the chat's turn within 10 s",
    !!idle && stopToIdle < 10_000,
    `${Math.round(stopToIdle)} ms`,
  );
  await sleep(2000);
  await leftBehind(t, await lookRunsSince(t, from), "the stopped look (in-app chat)");
  t.standIn.replies.length = 0;
}

async function twoChats(t) {
  await useTimeline(t, fieldTimeline(t.ref));
  const [a, b] = t.clients;
  clearCache(t);
  const t0 = performance.now();
  const [la, lb] = await Promise.all([look(a, "dip"), look(b, "dip")]);
  report.time("two chats, the same look at once, both answered", performance.now() - t0, {
    a: Math.round(la.ms),
    b: Math.round(lb.ms),
  });
  report.check(
    "both chats' looks answer with their 6 frames",
    la.ok && lb.ok,
    `a: ${la.ok ? "ok" : la.error}; b: ${lb.ok ? "ok" : lb.error}`,
  );
  report.check(
    "both chats see the same 6 pictures",
    la.images.length === 6 && la.images.join() === lb.images.join(),
    `${la.images.join(",")} | ${lb.images.join(",")}`,
  );
}

async function lookSwitch(t) {
  await useTimeline(t, fieldTimeline(t.ref));
  const [a] = t.clients;
  clearCache(t);
  report.note(`switch set to: ${await setLean(t.d, "off")}`);
  let from = await spyNext(t.d);
  const off1 = await look(a, "dip");
  const runsOff1 = (await lookRunsSince(t, from)).length;
  const namesOff = cacheNames(t);
  report.check("switched off: the look answers with its 6 frames", off1.ok, off1.error ?? "");
  report.note(`off: ${runsOff1} frame processes; cache ${namesOff.join(", ")}`);
  report.note(`switch set to: ${await setLean(t.d, null)} (nothing stored: as it ships)`);
  from = await spyNext(t.d);
  const def = await look(a, "dip");
  const runsDef = (await lookRunsSince(t, from)).length;
  const namesDef = cacheNames(t);
  report.check("as it ships: the look answers with its 6 frames", def.ok, def.error ?? "");
  report.note(`as it ships: ${runsDef} frame processes; cache ${namesDef.join(", ")}`);
  claim(
    "as it ships, after a look switched off, the frames are drawn anew (no frame drawn off answers)",
    runsDef > 0 && def.images.every((h) => !off1.images.includes(h)),
    `${runsDef} processes; same pictures as off: ${def.images.filter((h) => off1.images.includes(h)).length} of 6`,
  );
  claim(
    "each mode's frames are kept under their own names (off: no suffix; as it ships: _both)",
    namesDef.some((n) => /_both\.jpg$/.test(n)) &&
      namesOff.every((n) => !/_(both|size|copy)\.jpg$/.test(n)),
    `${namesDef.length} names`,
  );
  report.note(`switch set to: ${await setLean(t.d, "off")}`);
  from = await spyNext(t.d);
  const off2 = await look(a, "dip");
  const runsOff2 = (await lookRunsSince(t, from)).length;
  report.check("switched off again: the look answers with its 6 frames", off2.ok, off2.error ?? "");
  report.check(
    "switched off again: the same 6 pictures as the first look switched off",
    off2.images.join() === off1.images.join(),
    `${runsOff2} processes`,
  );
  claim(
    "switched off again: answered from the frames drawn off (no process)",
    runsOff2 === 0,
    `${runsOff2} processes`,
  );
  await setLean(t.d, null);
}

async function exportAfterLooks(t) {
  await useTimeline(t, fieldTimeline(t.ref));
  const [a] = t.clients;
  // A look first, as the brief says: exports after looks.
  clearCache(t);
  await look(a, "dip");
  const outDir = path.join(runDir, "export");
  mkdirSync(outDir, { recursive: true });
  const seenBefore = new Set(((await t.probe?.procs?.()) ?? []).map((p) => p.pid));
  const t0 = performance.now();
  const call = a.start("export", { clip_ids: ["a2", "a3"], output_dir: outDir });
  // The app may ask the person first (memory, space, a heads-up): Continue, as a person would.
  let asked = 0;
  const answered = { v: null };
  call.done.then((x) => (answered.v = x));
  let lastSizes = "";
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
      const files = readdirSync(outDir).filter((f) => /\.mp4$/i.test(f));
      const encoding = ((await t.probe?.procs?.()) ?? []).some(
        (p) => p.gone === null && /ftp:\/\/export:/.test(String(p.cmd)),
      );
      const sizes = files.map((f) => `${f}:${statSync(path.join(outDir, f)).size}`).join("|");
      const steady = sizes === lastSizes;
      lastSizes = sizes;
      return answered.v && files.length >= 2 && !encoding && steady ? files : null;
    },
    900_000,
    2000,
  );
  const ms = performance.now() - t0;
  report.time("export of two clips after looks, to both files on disk", ms, { asked });
  report.note(`the export call answered: ${answered.v?.text?.slice(0, 300)}`);
  report.check(
    "the export delivered both clips' files",
    !!done && done.length >= 2,
    JSON.stringify(done),
  );
  const files = (done ?? []).sort().map((f) => {
    const file = path.join(outDir, f);
    return { name: f, size: statSync(file).size, sha256: sha256(file) };
  });
  const cmds = ((await t.probe?.procs?.()) ?? [])
    .filter((p) => !seenBefore.has(p.pid) && /ftp:\/\/export:/.test(String(p.cmd)))
    .map((p) => normalizedCommand(p.cmd));
  report.data.export = { files, commands: cmds };
  report.note(`export files: ${JSON.stringify(files)}; ${cmds.length} encoder command(s)`);
  for (const f of files) {
    const probeOut = spawnSync(
      path.join(root, "src-tauri", "binaries", "artdaddy-ffprobe-x86_64-pc-windows-msvc.exe"),
      [
        "-v",
        "error",
        "-show_entries",
        "stream=codec_name,width,height,nb_frames,duration",
        "-of",
        "json",
        path.join(outDir, f.name),
      ],
      { encoding: "utf8" },
    );
    report.note(`${f.name}: ${probeOut.stdout.replace(/\s+/g, " ").slice(0, 400)}`);
  }
  if (BASELINE && existsSync(BASELINE)) {
    const base = JSON.parse(readFileSync(BASELINE, "utf8")).export;
    const same =
      base &&
      base.files.length === files.length &&
      base.files.every((f, i) => f.sha256 === files[i].sha256);
    report.check(
      "the exported files are byte-identical to staging's",
      !!same,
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

async function copyRule(t) {
  const [a] = t.clients;
  const refs = {};
  for (const k of ["vp9", "hevc10", "pq8"]) {
    const imp = await a.call("import_media", { source: { path: MEDIA[k] } });
    refs[k] = imp.payload?.media_ref;
    if (!/^media_/.test(String(refs[k])))
      throw new Error(`import_media ${k}: ${imp.text.slice(0, 200)}`);
  }
  // The preview copies the app makes on import, for files its web view cannot play (Matroska, HEVC).
  const copyOf = {};
  for (const k of ["vp9", "hevc10", "pq8"]) {
    const rel = await t.d.eval(
      `import('/src/preview/proxyPaths.ts').then((m) => m.proxyRel(${JSON.stringify(MEDIA[k])}))`,
    );
    copyOf[k] = path.join(t.dir, ...String(rel).split("/"));
  }
  const t0 = performance.now();
  const sources = ["vp9", "hevc10", "pq8"].map((k) => MEDIA[k]);
  const ready = await until(
    async () => {
      if (!Object.values(copyOf).every((f) => existsSync(f))) return null;
      const s = await spyRuns(t.d, 0);
      // A copy is made by the app's own recipe (preview/mediaProxy.ts: x264 baseline, veryfast) from its source.
      const making = s.runs.filter(
        (r) =>
          r.t1 === null &&
          r.args.includes("baseline") &&
          inputsOf(r).some((p) => sources.some((src) => samePath(p, src))),
      );
      return making.length === 0;
    },
    480_000,
    2000,
  );
  report.time(
    "the app's preview copies of the three sources, from their import",
    performance.now() - t0,
  );
  report.check(
    "the app made a preview copy of each of the three sources",
    !!ready,
    JSON.stringify(Object.fromEntries(Object.entries(copyOf).map(([k, f]) => [k, existsSync(f)]))),
  );
  await useTimeline(t, copyRuleTimeline(refs));
  clearCache(t);
  const from = await spyNext(t.d);
  const l = await look(a, "copy", { start_frame: 30, end_frame: 90, max_frames: 2 });
  report.check("the look over the three layers answers with its 2 frames", l.ok, l.error ?? "");
  const runs = await lookRunsSince(t, from);
  const inputs = runs.flatMap(inputsOf);
  const reads = (k) => ({
    original: inputs.filter((p) => samePath(p, MEDIA[k])).length,
    copy: inputs.filter((p) => samePath(p, copyOf[k])).length,
  });
  const r = { vp9: reads("vp9"), hevc10: reads("hevc10"), pq8: reads("pq8") };
  report.note(
    `inputs read by the look's ${runs.length} processes: ${JSON.stringify(r)}; all inputs: ${[...new Set(inputs)].map((p) => path.basename(p)).join(", ")}`,
  );
  claim(
    "as it ships, the 8-bit SDR layer (VP9) is read from its preview copy",
    r.vp9.copy > 0 && r.vp9.original === 0,
    JSON.stringify(r.vp9),
  );
  report.check(
    "the 10-bit layer (HEVC) is read from its original, never its copy",
    r.hevc10.original > 0 && r.hevc10.copy === 0,
    JSON.stringify(r.hevc10),
  );
  report.check(
    "the 8-bit HDR layer (PQ, BT.2020) is read from its original, never its copy",
    r.pq8.original > 0 && r.pq8.copy === 0,
    JSON.stringify(r.pq8),
  );
  report.check(
    "no look input is any other copy",
    inputs.every((p) => !isCopyPath(p) || samePath(p, copyOf.vp9)),
    [...new Set(inputs)].join(" | ").slice(0, 600),
  );
}

async function capScenario(t) {
  const [a] = t.clients;
  const imp = await a.call("import_media", { source: { path: MEDIA.longgop } });
  const ref = imp.payload?.media_ref;
  if (!/^media_/.test(String(ref)))
    throw new Error(`import_media longgop: ${imp.text.slice(0, 200)}`);
  await useTimeline(t, capTimeline(ref));
  clearCache(t);
  t.standIn.replies.length = 0;
  let toolResult = null;
  let toolResultAt = null;
  t.standIn.script(
    callTools(
      [{ name: "inspect_timeline", arguments: { start_frame: 0, end_frame: 300, max_frames: 12 } }],
      "I'll look at the timeline.",
    ),
    (round) => {
      toolResult = round.toolResults?.[0]?.result ?? null;
      toolResultAt = performance.now();
      return say("That look took too long, so I stopped it.");
    },
  );
  const from = await spyNext(t.d);
  const t0 = performance.now();
  await sendChat(t.d, "Look at the whole timeline.");
  const started = await until(async () => (await lookRunsSince(t, from)).length > 0, 60_000, 250);
  report.check("the chat's look starts its frame processes", !!started);
  await until(async () => toolResultAt !== null, 420_000, 1000);
  const idle = await until(async () => (await chatStreaming(t.d)) === false, 60_000, 250);
  const ms = (toolResultAt ?? performance.now()) - t0;
  report.time("a chat look past the bound, from Enter to the tool's answer", ms);
  report.note(`the tool's answer the model was sent: ${JSON.stringify(toolResult).slice(0, 400)}`);
  report.check(
    "the look is stopped at the 5-minute bound (its answer in 290-340 s)",
    !!toolResultAt && ms > 290_000 && ms < 340_000,
    `${Math.round(ms / 1000)} s`,
  );
  report.check(
    "the model is told the look timed out",
    toolResult?.timed_out === true,
    JSON.stringify(toolResult).slice(0, 300),
  );
  report.check("the chat's turn ends after it", !!idle);
  await sleep(3000);
  await leftBehind(t, await lookRunsSince(t, from), "the look stopped at the bound");
  report.note(`the chat after it: ${(await paneText(t.d)).slice(-300)}`);
  t.standIn.replies.length = 0;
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
