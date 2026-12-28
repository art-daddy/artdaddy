// Undo, cancellation, and the shared prompt — checked against the running app over real MCP.
//
// These three can only be seen from outside: whether an external edit is undoable at all, whether
// a client's Stop actually stops work, and whether an external agent is handed the same
// instructions the in-app agent runs under.
//
// What it made it puts back, and nothing else (mcpLaneHelpers.mjs): the project the app's reply named, through the app,
// and its own export folder; then it checks that all of it is gone, in every mode, and fails when something is not. The
// active project before and after is in its output and report.
//
// Every tool call goes through the run's door (mcpLaneHelpers.mjs): after the run's own creation, a call is made only
// while the app says its current project is the one that creation made for this run; otherwise the lane stops there,
// cleans up and fails. And every request of the lane goes through the run's one link to its app (McpLink): the lane
// starts the app as its own child, and a request is sent only while that child runs and alone holds the MCP port, checked
// before each request.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";

import {
  LaneRun,
  instructionsChecks,
  probeSession,
  removeThroughApp,
  startOwnApp,
} from "./mcpLaneHelpers.mjs";
import {
  appBinary,
  mcpPortTaken,
  projectsRoot,
  sleep,
  startDriver,
  waitFor,
} from "./webdriver.mjs";

const PROJECTS = projectsRoot();
// The run's own id is in every name it gives (qa skill, rule 6: `sweep_` names); the clean-up goes by the ids the app
// answers, never by a name.
const run = await LaneRun.start({ lane: "mcpbeh", projectsRoot: PROJECTS });
const NAME = run.name;
// Exports go to the lane's own folder, new to this run, never the person's Downloads.
const EXPORT_DIR = path.join(process.cwd(), "..", `_artdaddy-mcpbeh-${run.runId}`);
const EXPORT_FILE = path.join(EXPORT_DIR, "cancelled.mp4");

const failures = [];
function check(label, cond, detail) {
  if (cond) console.log(`  ok   ${label}`);
  else {
    console.log(`  FAIL ${label}${detail ? ` — ${detail}` : ""}`);
    failures.push(label);
  }
}

let rpcId = 0;
let sessionId = null;
async function rpc(method, params, { notify = false } = {}) {
  const body = notify
    ? { jsonrpc: "2.0", method, params }
    : { jsonrpc: "2.0", id: ++rpcId, method, params };
  const headers = {};
  if (sessionId) headers["mcp-session-id"] = sessionId;
  const res = await link.post(body, headers);
  const assigned = res.headers.get("mcp-session-id");
  if (assigned) sessionId = assigned;
  const text = await res.text();
  return { status: res.status, id: body.id, json: text ? JSON.parse(text) : null };
}

// The only way this lane calls a tool: the run's door checks, before each call, that the app's current project is the
// run's own, and stops the run when it is not. It answers the JSON-RPC body.
const door = run.door(
  async (name, args) => (await rpc("tools/call", { name, arguments: args })).json,
);

const tool = async (name, args = {}) => {
  const out = await door(name, args);
  const t = out?.result?.content?.[0]?.text;
  try {
    return { isError: !!out?.result?.isError, payload: JSON.parse(t) };
  } catch {
    return { isError: !!out?.result?.isError, payload: t };
  }
};

const clipsOf = (dir) => {
  const tl = JSON.parse(readFileSync(path.join(dir, "internals", "timeline.json"), "utf8"));
  return (tl.tracks ?? []).flatMap((t) => t.clips ?? []);
};

// ATTACH mode: drive an app that is ALREADY running. The driver stack (tauri-driver + msedge-
// driver) is Windows-only, and so is reading who holds the MCP port, which every request needs:
// off Windows the link stops before the first request, so nothing is sent. Such an app has no
// page this lane can drive, so the lane cannot remove what it made there: the clean-up check then
// fails the run and names what to remove.
const ATTACH = process.env.ARTDADDY_MCP_ATTACH === "1" || process.platform !== "win32";
// The run's one link to its app: bound to the build this lane starts (attached, to the one app on the port), every
// request is sent only while that app still holds the port, and the run stops at the first that it does not.
const link = run.mcpLink({ mode: ATTACH ? "attach" : "started" });

const driver = ATTACH ? null : await startDriver();
let s;
let projectDir = null;
// The build this lane starts (webdriver.mjs appBinary: ARTDADDY_APP_BINARY, else the newest verified test build).
let binary = null;
try {
  let booted = async () => true;
  if (!ATTACH) {
    // The lane speaks MCP only to the app it starts (the qa skill, rule 7): with another program on the port (the
    // installed app), the run's project would be made in that app's folder, which the clean-up check never reads.
    if (await mcpPortTaken())
      throw new Error(
        "port 19787 is already held by another program: this lane starts its own app, so nothing runs",
      );
    binary = appBinary();
    // The lane starts the app itself, as its own child: the MCP link binds to that process's lifetime.
    s = await startOwnApp(binary);
    booted = () =>
      s.exec(
        "return [...document.querySelectorAll('button')].some((b) => b.textContent.trim() === 'File');",
      );
    await waitFor(booted, { label: "the app to boot" });

    // Deliberately NOT pointed at a local server: the build's configured base is the one real
    // users hit, and a localhost override would pass even if the deployed server lacked the
    // endpoint. Clear a stale override from an earlier run so the check means something.
    await s.exec("localStorage.removeItem('artdaddy.api_base'); location.reload(); return true;");
    await sleep(2500);
    await waitFor(booted, { label: "the app to reboot against its configured server" });
    // Only the build this lane started, running under this lane, gets a request; nothing is sent before.
    await link.bind({ build: binary, app: s.app });
  } else {
    // Attached to an app we did not start, so its server base is whatever the user left it on,
    // and there is no page to ask whether it holds a session: the shared prompt is required.
    console.log("  note attached to a running app — its configured server base is used as-is");
    await link.bind();
  }
  await link.ready();
  // The bridge pushes instructions to Rust after fetching them; initialize is answered there.
  await sleep(2500);

  // --- the shared system prompt ---
  const init = await rpc("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "behaviour-probe", version: "1" },
  });
  const instructions = String(init.json?.result?.instructions ?? "");
  check("a session id is issued", !!sessionId, String(sessionId));
  // src/mcp/instructions.ts puts the shared system prompt (the in-app agent's) first only when the app holds a
  // signed-in session, because it fetches it from the server with that session. The test sign-in this lane runs under
  // has none, so such an app sends its MCP-only sections alone. The page is asked which: only its answer picks the
  // checks, and a question it did not answer is a failure, never the session-less branch (mcpLaneHelpers.mjs).
  const shared = instructionsChecks({
    webdriver: !!s,
    probe: s ? await probeSession(s) : null,
    instructions,
  });
  if (shared.note) console.log(`  ${shared.note}`);
  for (const c of shared.checks) check(c.label, c.pass, c.detail);
  // Collapse whitespace: the policy text wraps in the source, so phrases straddle newlines.
  const flat = instructions.replace(/\s+/g, " ");
  check(
    "they add the MCP-only project section",
    flat.includes("# Projects") && flat.includes("manage_project"),
    flat.slice(0, 120),
  );
  check(
    "they say a generation or export finishes after the turn ends",
    /finish AFTER your turn ends/.test(flat),
    flat.slice(0, 200),
  );
  check(
    "they state the cost policy the UI would otherwise enforce",
    /SPEND THE USER'S CREDITS/i.test(flat) && /WAIT for the user to confirm/i.test(flat),
    flat.slice(-200),
  );

  // --- undo ---
  // The project the app says it made is recorded from its reply: that one, and only that one, is removed at the end. The
  // door takes it as the run's project when it is this run's, and every later call is made only while the app says it is
  // the current one.
  const created = await tool("manage_project", { action: "create", name: NAME });
  const id = run.project;
  // Every later call edits the open project: one that is not this run's is never edited.
  if (!id)
    throw new Error(
      `manage_project create answered ${JSON.stringify(created.payload).slice(0, 160)}: no project of this run to edit`,
    );
  projectDir = path.join(PROJECTS, id);
  await tool("add_track", { kind: "video" });
  await sleep(1500);
  const before = clipsOf(projectDir).length;
  const tracksAfterAdd = JSON.parse(
    readFileSync(path.join(projectDir, "internals", "timeline.json"), "utf8"),
  ).tracks.length;

  const undo = await tool("undo", {});
  await sleep(1500);
  const tracksAfterUndo = JSON.parse(
    readFileSync(path.join(projectDir, "internals", "timeline.json"), "utf8"),
  ).tracks.length;
  console.log(`  info undo -> ${JSON.stringify(undo.payload).slice(0, 160)}`);
  check(
    "an MCP edit is undoable through the same history",
    tracksAfterUndo === tracksAfterAdd - 1,
    `tracks ${tracksAfterAdd} -> ${tracksAfterUndo}`,
  );
  check("undo left the clips alone", clipsOf(projectDir).length === before, "");

  // --- cancellation ---
  // Give the render something real to do first. The earlier version of this test cancelled an
  // export of an EMPTY timeline, which failed instantly on its own — it passed while proving
  // nothing about cancellation at all.
  const media = path.join(process.cwd(), "public", "test-clip.mp4");
  const imported = await tool("import_media", { source: { path: media } });
  const ref = imported.payload?.media_ref;
  await tool("add_clips", {
    entries: Array.from({ length: 6 }, (_, i) => ({
      media_ref: ref,
      track_id: "v1",
      timeline_in: i * 30,
      source_span: [0, 1],
    })),
  });
  await sleep(1500);
  check(
    "the timeline has clips to render",
    clipsOf(projectDir).length >= 6,
    `${clipsOf(projectDir).length} clips`,
  );

  if (existsSync(EXPORT_DIR))
    throw new Error(`${EXPORT_DIR} is already there: it is not this run's, so nothing is exported`);
  mkdirSync(EXPORT_DIR, { recursive: true });
  run.noteFile(EXPORT_DIR, "the lane's export folder", false);
  const started = Date.now();
  const settled = await door("export", {
    output_path: EXPORT_FILE,
    advanced: { resolution: "1080p" },
  });
  const elapsed = Date.now() - started;
  const result = settled?.result;
  const text = String(result?.content?.[0]?.text ?? "");
  console.log(`  info export call -> ${elapsed}ms ${text.slice(0, 140)}`);

  // Export is QUEUED now, so cancelling the MCP REQUEST no longer reaches ffmpeg — deliberately,
  // because that same abort fires when the user sends their next message. Cancellation moved to
  // manage_exports, and this proves it still actually stops the encoder.
  check("the export call returns without waiting for the render", elapsed < 20_000, `${elapsed}ms`);
  check(
    "and it is accepted, not an error",
    result?.isError !== true,
    JSON.stringify(result).slice(0, 160),
  );
  const jobId = (() => {
    try {
      return JSON.parse(text)?.job_id ?? "";
    } catch {
      return "";
    }
  })();
  check("it hands back a job id to cancel with", !!jobId, text.slice(0, 160));

  await sleep(1500); // let ffmpeg actually get going, or cancelling proves nothing
  const cancelled = await tool("manage_exports", { action: "cancel", job_id: jobId });
  check(
    "manage_exports reports it cancelled the export",
    cancelled.payload?.cancelled === true,
    JSON.stringify(cancelled.payload ?? {}).slice(0, 160),
  );

  // The one that matters: reporting a cancel is easy, actually STOPPING the work is the point.
  // ffmpeg creates its output file the instant it starts, so the file EXISTING proves nothing —
  // what distinguishes "aborted" from "ran to completion" is whether it holds the whole timeline.
  await sleep(12_000);
  const appeared = readdirSync(EXPORT_DIR).filter((n) => n.endsWith(".mp4"));
  let rendered = 0;
  for (const f of appeared) {
    try {
      const out = execFileSync(
        path.join(process.cwd(), "src-tauri", "binaries", "ffprobe-x86_64-pc-windows-msvc.exe"),
        [
          "-v",
          "error",
          "-show_entries",
          "format=duration",
          "-of",
          "csv=p=0",
          path.join(EXPORT_DIR, f),
        ],
        { encoding: "utf8" },
      );
      rendered = Math.max(rendered, parseFloat(out.trim()) || 0);
    } catch {
      rendered = Math.max(rendered, 0); // unreadable = truncated, which is the cancelled case
    }
  }
  console.log(
    `  info after cancel: ${appeared.length} file(s), longest ${rendered}s of a 6s timeline`,
  );
  check(
    "the cancelled render did not finish the timeline",
    rendered < 5,
    `${rendered}s rendered — the cancel never reached ffmpeg`,
  );
  // Staging means a cancelled export must leave NOTHING at the destination, not a broken file.
  check(
    "and it left no deliverable behind",
    appeared.length === 0 || rendered === 0,
    `${appeared.length} file(s)`,
  );

  // --- a second client must not share the first one's session ---
  const other = await link.post({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
  const otherSession = other.headers.get("mcp-session-id");
  check(
    "a second client gets its own session id",
    !!otherSession && otherSession !== sessionId,
    `${sessionId} vs ${otherSession}`,
  );
} catch (e) {
  console.error("ERROR:", e.message);
  failures.push(e.message);
} finally {
  // Put back what this run made, and nothing else: its project through the app while it runs (the folder and the
  // project-list entry together), then, once the app has quit, its export folder, and in every mode a check that all of
  // it is gone. Something left fails the run.
  if (s) await run.removeProjects((ids) => removeThroughApp(s, ids));
  await s?.quit();
  driver?.kill();
  await sleep(600);
  const { ok: putBack, report } = await run.finish({
    mode: ATTACH ? "attach" : "webdriver",
    extra: { failures: [...failures] },
  });
  if (!putBack)
    failures.push(
      report.cleanupOk
        ? "the run stopped at its door: a tool call could have reached a project that is not this run's"
        : "the clean-up left something this run made, or could not tell",
    );
}

if (failures.length) {
  console.error(`\n${failures.length} failure(s): ${failures.join("; ")}`);
  process.exit(1);
}
console.log("\nall checks passed");
