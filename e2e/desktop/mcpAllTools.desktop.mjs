// Exercise EVERY tool over MCP and report what actually works.
//
// "The tool is listed" is not "the tool works" — discovery only proves the catalog. This drives
// each one against a real project in dependency order (project -> media -> clips -> edits) and
// records the tool's own ok/error, so a broken tool shows up as a failing row rather than as a
// surprise the first time an external agent reaches for it.
//
// What "every tool" means is read from the app, not from this file: the tools/list the app answers must be exactly the
// catalog's active tools (src/contract/catalog.json), a withdrawn tool must be neither listed nor callable, and every
// listed tool is either driven here or named as skipped with its reason. A tool the lane never reaches fails it.
//
// What it made it puts back, and nothing else (mcpLaneHelpers.mjs): the projects the app's replies named, through the
// app, the bundle pack_project wrote and its own media folder; then it checks that all of it is gone, in every mode,
// and fails when something is not. The active project before and after is in its output and report.
//
// Every tool call goes through the run's door (mcpLaneHelpers.mjs): after the run's own creation, a call is made only
// while the app says its current project is the one that creation made for this run; otherwise the lane stops there,
// cleans up and fails. And every request of the lane goes through the run's one link to its app (McpLink): the lane
// starts the app as its own child, and a request is sent only while that child runs and alone holds the MCP port, checked
// before each request.
//
//   node e2e/desktop/mcpAllTools.desktop.mjs
import {
  existsSync,
  mkdirSync,
  copyFileSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

import { LaneRun, LaneStopped, removeThroughApp, startOwnApp } from "./mcpLaneHelpers.mjs";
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
const run = await LaneRun.start({ lane: "alltools", projectsRoot: PROJECTS });
const NAME = run.name;
// The lane's own media, in a folder new to this run.
const MEDIA_DIR = path.join(process.cwd(), "..", `_artdaddy-alltools-${run.runId}`);
const VIDEO = path.join(MEDIA_DIR, "clip.mp4");
const IMAGE = path.join(MEDIA_DIR, "still.png");
const SUBS = path.join(MEDIA_DIR, "cues.srt");
const EXPORTED = path.join(MEDIA_DIR, "exported.mp4");
// pack_project writes its bundle into the person's Downloads. USERPROFILE is Windows-only.
const DOWNLOADS = path.join(process.env.USERPROFILE || process.env.HOME || "", "Downloads");

const catalog = JSON.parse(
  readFileSync(path.join(process.cwd(), "src", "contract", "catalog.json"), "utf8"),
);
const advertisedByCatalog = catalog.tools
  .filter((t) => t.status === "active" && t.surfaces.includes("mcp"))
  .map((t) => t.name);
const withdrawn = catalog.tools.filter((t) => t.status === "withdrawn").map((t) => t.name);

// Bill a vendor (Azure or Google) through our proxy: never called from a lane, whoever is watching.
const PAID_TOOLS = new Set([
  "generate_image",
  "generate_video",
  "generate_voiceover",
  "generate_music",
  "video_ask",
  "video_find_moment",
]);
const PAID_WHY = "bills a vendor — a lane never calls it";
// Free, but too slow or too heavy to belong in a sweep.
const HEAVY = new Map([
  ["get_transcript", "downloads a ~465 MB whisper model on first use"],
  ["download_video", "pulls a real video off the internet"],
]);

const results = [];
const record = (name, status, detail = "") => {
  results.push({ name, status, detail: String(detail).replace(/\s+/g, " ").slice(0, 110) });
  const mark = { ok: "ok  ", fail: "FAIL", skip: "skip" }[status];
  console.log(`  ${mark} ${name.padEnd(22)} ${results.at(-1).detail}`);
};

let rpcId = 0;
let sessionId = null;
async function rpc(method, params) {
  const headers = {};
  if (sessionId) headers["mcp-session-id"] = sessionId;
  const res = await link.post({ jsonrpc: "2.0", id: ++rpcId, method, params }, headers);
  const assigned = res.headers.get("mcp-session-id");
  if (assigned) sessionId = assigned;
  const text = await res.text();
  return text ? JSON.parse(text) : null;
}

// The only way this lane calls a tool: the run's door checks, before each call, that the app's current project is the
// run's own, and stops the run when it is not.
const tool = run.door((name, args) => rpc("tools/call", { name, arguments: args }));

/** Call a tool and classify the outcome from the tool's OWN result, not just transport success. */
async function call(name, args = {}) {
  const out = await tool(name, args);
  const block = out?.result?.content?.[0]?.text ?? "";
  let payload;
  try {
    payload = JSON.parse(block);
  } catch {
    payload = block;
  }
  const failed =
    !!out?.error ||
    out?.result?.isError === true ||
    (payload && typeof payload === "object" && payload.ok === false);
  return {
    failed,
    payload,
    error: out?.error?.message ?? payload?.error ?? (failed ? String(block).slice(0, 120) : ""),
  };
}

/** A call that must be REFUSED: ok when the tool answers an error, FAIL when it goes through. */
async function refused(label, name, args, pattern) {
  try {
    const r = await call(name, args);
    if (!r.failed) return record(label, "fail", "was accepted, it must be refused");
    if (pattern && !pattern.test(r.error)) return record(label, "fail", `refused, but: ${r.error}`);
    record(label, "ok", `refused: ${r.error}`);
  } catch (e) {
    if (e instanceof LaneStopped) throw e;
    record(label, "fail", e.message);
  }
}

async function step(name, args, pick) {
  if (PAID_TOOLS.has(name)) return record(name, "skip", PAID_WHY);
  if (HEAVY.has(name)) return record(name, "skip", HEAVY.get(name));
  try {
    const r = await call(name, typeof args === "function" ? args() : args);
    if (r.failed) record(name, "fail", r.error);
    else record(name, "ok", pick ? pick(r.payload) : summarise(r.payload));
    return r.payload;
  } catch (e) {
    // The door stopped the run: nothing more is called, the clean-up runs and the run fails.
    if (e instanceof LaneStopped) throw e;
    record(name, "fail", e.message);
    return null;
  }
}

const summarise = (p) => {
  if (p == null) return "";
  if (typeof p === "string") return p.slice(0, 80);
  const keys = ["count", "clip_id", "media_ref", "saved_to", "path", "id", "op", "ok"];
  const hit = keys.filter((k) => p[k] !== undefined).map((k) => `${k}=${JSON.stringify(p[k])}`);
  return hit.length ? hit.join(" ") : Object.keys(p).slice(0, 4).join(",");
};

// ATTACH mode: drive an app that is ALREADY running instead of launching one. The driver stack
// (tauri-driver + msedgedriver) is Windows-only, and so is reading who holds the MCP port, which
// every request needs: off Windows the link stops before the first request, so nothing is sent.
// Such an app has no page this lane can drive, so the lane cannot remove what it made there: the
// clean-up check then fails the run and names what to remove.
const ATTACH = process.env.ARTDADDY_MCP_ATTACH === "1" || process.platform !== "win32";
// The run's one link to its app: bound to the build this lane starts (attached, to the one app on the port), every
// request is sent only while that app still holds the port, and the run stops at the first that it does not.
const link = run.mcpLink({ mode: ATTACH ? "attach" : "started" });

const driver = ATTACH ? null : await startDriver();
let s;
// The build this lane starts (webdriver.mjs appBinary: ARTDADDY_APP_BINARY, else the newest verified test build).
let binary = null;
try {
  if (existsSync(MEDIA_DIR))
    throw new Error(`${MEDIA_DIR} is already there: it is not this run's, so nothing runs`);
  mkdirSync(MEDIA_DIR, { recursive: true });
  run.noteFile(MEDIA_DIR, "the lane's media folder", false);
  copyFileSync(path.join(process.cwd(), "public", "test-clip.mp4"), VIDEO);
  copyFileSync(path.join(process.cwd(), "public", "parity-fg.png"), IMAGE);
  writeFileSync(
    SUBS,
    "1\n00:00:00,000 --> 00:00:01,000\nfirst cue\n\n2\n00:00:01,500 --> 00:00:02,500\nsecond cue\n",
  );

  if (!ATTACH) {
    // The lane speaks MCP only to the app it starts (the qa skill, rule 7): with another program on the port (the
    // installed app), the run's projects would be made in that app's folder, which the clean-up check never reads.
    if (await mcpPortTaken())
      throw new Error(
        "port 19787 is already held by another program: this lane starts its own app, so nothing runs",
      );
    binary = appBinary();
    // The lane starts the app itself, as its own child: the MCP link binds to that process's lifetime.
    s = await startOwnApp(binary);
    await waitFor(
      () =>
        s.exec(
          "return [...document.querySelectorAll('button')].some((b) => b.textContent.trim() === 'File');",
        ),
      { label: "the app to boot" },
    );
    // Only the build this lane started, running under this lane, gets a request; nothing is sent before.
    await link.bind({ build: binary, app: s.app });
  } else await link.bind();
  await link.ready();
  await rpc("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "sweep", version: "1" },
  });

  const listed = (await rpc("tools/list", {}))?.result?.tools ?? [];
  console.log(`\n${listed.length} tools advertised\n`);
  const listedNames = new Set(listed.map((t) => t.name));
  const notListed = advertisedByCatalog.filter((n) => !listedNames.has(n));
  const notInCatalog = [...listedNames].filter((n) => !advertisedByCatalog.includes(n));
  record(
    "tools/list = the catalog",
    notListed.length || notInCatalog.length ? "fail" : "ok",
    notListed.length || notInCatalog.length
      ? `not listed: ${notListed.join(",") || "-"}; listed but not in the catalog: ${notInCatalog.join(",") || "-"}`
      : `${listed.length} active tools`,
  );
  // ---- projects ----
  // Each project the app says it made is recorded from its reply: those, and only those, are removed at the end. The door
  // takes the run's own project from the reply to its creation (an id that is this run's, absent before it); from here
  // on every call is made only while the app says that project is its current one, and the run stops at the first that
  // is not, so a failed creation never goes on to edit whatever project the app has open.
  await step("manage_project", { action: "list" });
  await step("manage_project", { action: "create", name: NAME });
  const projectId = run.project;
  await step("manage_project", { action: "current" });
  await step("get_project_state", {});
  await step("set_project_settings", { fps: 30 });
  await step("manage_project", { action: "rename", name: `${NAME}-renamed` });
  const copy = await step("manage_project", { action: "duplicate" });
  run.noteCreated(copy?.created, "manage_project duplicate");
  await step("manage_project", { action: "open", project_id: projectId });

  // A withdrawn tool is gone for an agent: not listed, and a call by its name is refused as unknown (with no project
  // open the app says so first, which is why this waits for one).
  for (const name of withdrawn) {
    if (listedNames.has(name)) record(`${name} (withdrawn)`, "fail", "still listed");
    else await refused(`${name} (withdrawn)`, name, {}, /unknown tool/i);
  }

  // ---- media ----
  const vid = await step("import_media", { source: { path: VIDEO } });
  const img = await step("import_media", { source: { path: IMAGE } });
  const videoRef = vid?.media_ref;
  const imageRef = img?.media_ref;
  await step("inspect_media", { media_ref: videoRef });
  await step("library_op", { action: "list" });
  await step("crop_image", { media_ref: imageRef, bbox: { x: 0, y: 0, w: 50, h: 50 } });
  await step("run_ffmpeg", {
    inputs: [videoRef],
    args: ["-i", "{in0}", "-t", "1", "-c", "copy", "{out}"],
    output_name: "ff.mp4",
  });
  // A command that writes text, read back by the `output_ref` it returns.
  const measured = await step("run_ffmpeg", {
    inputs: [videoRef],
    args: [
      "-i",
      "{in0}",
      "-t",
      "1",
      "-an",
      "-vf",
      "signalstats,metadata=mode=print:file={out}",
      "-f",
      "null",
      "-",
    ],
    output_name: "stats.txt",
  });
  const statsRef = measured?.output_ref;
  const read = await step(
    "read_file",
    { path: statsRef },
    (p) => `${String(p?.content).length} chars`,
  );
  record(
    "read_file gives what ffmpeg measured",
    /lavfi\.signalstats/.test(String(read?.content)) ? "ok" : "fail",
    String(read?.content).slice(0, 60),
  );
  // By design read_file does not read the project's own records: the timeline is get_timeline's.
  await refused(
    "read_file (the timeline)",
    "read_file",
    { path: "internals/timeline.json" },
    /editor's own records.*get_timeline/i,
  );

  // ---- tracks ----
  await step("add_track", { kind: "video" });
  await step("set_track", { track_id: "v1", mute: false });
  await step("set_tracks", { tracks: [{ track_id: "v1", mute: false }] });

  // ---- clips ----
  const added = await step("add_clips", {
    entries: [
      { media_ref: videoRef, track_id: "v1", timeline_in: 0, source_span: [0, 1] },
      { media_ref: videoRef, track_id: "v1", timeline_in: 30, source_span: [0, 1] },
    ],
  });
  const clipIds = (added?.created ?? []).map((c) => c.clip_id);
  const timeline = await step("get_timeline", {});
  // The saved timeline, read the way an agent reads it: both placed clips come back by id.
  record(
    "get_timeline shows the placed clips",
    clipIds.length === 2 && clipIds.every((id) => JSON.stringify(timeline).includes(id))
      ? "ok"
      : "fail",
    `placed ${clipIds.join(",")}`,
  );
  await step("inspect_timeline", {});
  await step("insert_clips", {
    at: 60,
    entries: [{ media_ref: videoRef, track_id: "v1", source_span: [0, 1] }],
  });
  const titles = await step("add_text_clips", {
    entries: [{ content: "hello", timeline_in: 0, timeline_out: 30 }],
  });
  const titleId = titles?.created?.[0]?.clip_id;
  await step("update_text", { clip_ids: [titleId], content: "hello again", style: { size: "l" } });
  // The SRT door into add_captions: same tool, but no 465 MB whisper model to download.
  const sub = await step("import_media", { source: { path: SUBS } });
  await step("add_captions", { subtitle_media_ref: sub?.media_ref });
  await step("set_clip_properties", { clip_ids: [clipIds[0]], opacity: 0.8 });
  await step("set_keyframes", {
    clip_id: clipIds[0],
    property: "opacity",
    keyframes: [
      { t: 0, v: 0 },
      { t: 29, v: 1 },
    ],
  });
  await step("set_transition", {
    clip_id: clipIds[1],
    transition_in: { kind: "crossfade", duration: 10 },
  });
  await step("apply_color", { clip_ids: [clipIds[0]], saturation: 0.9 });
  await step("apply_effects", {
    clip_ids: [clipIds[0]],
    add: [{ type: "blur", params: { radius: 2 } }],
  });
  await step("link_clips", { clip_ids: clipIds.slice(0, 2) });
  await step("unlink_clips", { clip_ids: clipIds.slice(0, 2) });
  await step("move_clips", { moves: [{ clip_id: clipIds[1], to_timeline_in: 40 }] });
  await step("split_clips", { splits: [{ clip_id: clipIds[0], at: 15 }] });
  await step("inspect_color", { media_ref: imageRef });
  await step("ripple_delete", { track_id: "v1", ranges: [{ start: 0, end: 5 }] });
  await step("remove_clips", { clip_ids: [clipIds[1]] });
  await step("undo", {});
  await step("redo", {});
  const spare = await step("add_track", { kind: "video" });
  await step("remove_tracks", { track_ids: [spare?.track_id ?? spare?.created?.track_id ?? "v3"] });

  // ---- deliverables + misc ----
  // The file goes into the lane's own folder, and the lane judges the file, not the reply.
  const exported = await step("export", {
    output_path: EXPORTED,
    advanced: { resolution: "720p" },
  });
  const jobs = await step("manage_exports", { action: "list", wait_seconds: 60 });
  const delivered = existsSync(EXPORTED) ? statSync(EXPORTED).size : 0;
  record(
    "export delivered a file",
    delivered > 0 ? "ok" : "fail",
    delivered > 0
      ? `${delivered} bytes`
      : `no file at the destination; export said ${JSON.stringify(exported).slice(0, 80)}; list ${JSON.stringify(jobs).slice(0, 80)}`,
  );
  // pack_project writes the bundle into the person's Downloads under the project's name: the run removes exactly the
  // file the reply names, and only when Downloads did not hold it before the call.
  const downloadsBefore = new Set(existsSync(DOWNLOADS) ? readdirSync(DOWNLOADS) : []);
  const packed = await step("pack_project", {});
  const bundle = packed?.path ? path.basename(String(packed.path)) : "";
  if (bundle)
    run.noteFile(path.join(DOWNLOADS, bundle), "pack_project", downloadsBefore.has(bundle));
  // The saved timeline, read through get_timeline (read_file refuses it by design): the title is still on it.
  const saved = await step("get_timeline", {});
  record(
    "get_timeline still holds the title",
    titleId && JSON.stringify(saved).includes(titleId) ? "ok" : "fail",
    String(titleId),
  );
  await step("list_models", {});

  // ---- network / server-backed ----
  await step("web_search", { query: "video editing" });
  await step("youtube_search", { query: "b-roll" });
  await step("video_get_metadata", { url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ" });
  await step("get_page_image", { url: "https://example.com" });

  // Last, because over MCP create opens the new project and the door lets a call through only while the run's first
  // project is the open one.
  await step("manage_project", { action: "create", name: `${NAME}-second`, aspect: "16:9" });

  // ---- paid tools: recorded as skipped, so the report names every advertised tool ----
  for (const t of PAID_TOOLS) if (!results.some((r) => r.name === t)) record(t, "skip", PAID_WHY);
  for (const [t, why] of HEAVY) if (!results.some((r) => r.name === t)) record(t, "skip", why);

  // ---- coverage: every advertised tool must appear in the report ----
  const seen = new Set(results.map((r) => r.name));
  const missed = listed.map((t) => t.name).filter((n) => !seen.has(n));
  console.log(`\n--- summary ---`);
  const ok = results.filter((r) => r.status === "ok").length;
  const fail = results.filter((r) => r.status === "fail");
  const skip = results.filter((r) => r.status === "skip").length;
  console.log(
    `ok ${ok} | failed ${fail.length} | skipped ${skip} | advertised ${listed.length} | never exercised ${missed.length}`,
  );
  if (missed.length) console.log(`never exercised: ${missed.join(", ")}`);
  if (fail.length) {
    console.log(`\nfailures:`);
    for (const f of fail) console.log(`  ${f.name}: ${f.detail}`);
  }
  // A sweep that prints its problems and exits 0 is a report nobody is obliged to read. An
  // unexercised tool counts: the whole point is that a tool added later cannot quietly ship
  // untried, which is exactly how add_captions and update_text sat unrun.
  if (fail.length || missed.length) process.exitCode = 1;
} catch (e) {
  console.error("ERROR:", e.message);
  process.exitCode = 1;
} finally {
  // Put back what this run made, and nothing else: its projects through the app while it runs (the folder and the
  // project-list entry together), then, once the app has quit, its files, and in every mode a check that all of it is
  // gone. Something left fails the run.
  if (s) await run.removeProjects((ids) => removeThroughApp(s, ids));
  await s?.quit();
  driver?.kill();
  await sleep(600);
  const { ok: putBack } = await run.finish({
    mode: ATTACH ? "attach" : "webdriver",
    extra: { results },
  });
  if (!putBack) process.exitCode = 1;
}
