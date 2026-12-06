// A stand-in for the app's MCP door, for mcpLaneGuard.test.mjs: loaded into a lane's process with `node --import`, it
// answers the lane's fetch to the MCP port, records every request and the project each tool call ran on, and lets
// nothing else out (no port is opened and no other address is fetched). Like the app, it runs every tool on its current
// project: it notes each call in that project's folder (internals/calls.jsonl) and keeps a small timeline there
// (add_track, undo, add_clips), so a call that reached a project other than the run's shows on disk.
//
// Set by the test, in the lane's environment:
//   ARTDADDY_MCP_FAKE_LOG          the file each request is appended to, one JSON line each
//   ARTDADDY_MCP_FAKE_PROJECTS     the projects folder (the test's own)
//   ARTDADDY_MCP_FAKE_OWNER        the project open when the lane starts (the owner's)
//   ARTDADDY_MCP_FAKE_PLAY         create-fails: manage_project create answers an error and no project
//                                  not-current:  it answers a new project, but the app stays on the owner's
//                                  switches:     it opens the new project, and once the run's project has answered
//                                                ARTDADDY_MCP_FAKE_SWITCH_AFTER (`<tool>:<n>`: its n-th call of that
//                                                tool) the app is back on the owner's project
//                                  clean:        it opens the new project, and the app stays there
import { randomBytes } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const LOG = process.env.ARTDADDY_MCP_FAKE_LOG;
const PROJECTS = process.env.ARTDADDY_MCP_FAKE_PROJECTS;
const OWNER = process.env.ARTDADDY_MCP_FAKE_OWNER;
const PLAY = process.env.ARTDADDY_MCP_FAKE_PLAY;
const [SWITCH_TOOL, SWITCH_COUNT] = String(process.env.ARTDADDY_MCP_FAKE_SWITCH_AFTER ?? "").split(
  ":",
);
const PLAYS = new Set(["create-fails", "not-current", "switches", "clean"]);
// Never let a lane run half-configured: without these it would be talking to whatever holds the port.
if (!LOG || !PROJECTS || !OWNER || !PLAYS.has(PLAY) || (PLAY === "switches" && !SWITCH_TOOL))
  throw new Error(
    "mcpLaneFakeApp: ARTDADDY_MCP_FAKE_LOG, _PROJECTS, _OWNER and _PLAY (create-fails, not-current, switches, clean) must be set, and _SWITCH_AFTER for switches",
  );

const MCP_URL = "http://127.0.0.1:19787/mcp";
const catalog = JSON.parse(
  readFileSync(path.join(process.cwd(), "src", "contract", "catalog.json"), "utf8"),
);
const listed = catalog.tools.filter((t) => t.status === "active" && t.surfaces.includes("mcp"));
const withdrawn = new Set(catalog.tools.filter((t) => t.status === "withdrawn").map((t) => t.name));

let current = OWNER;
let own = null;
let onOwn = 0;
let seq = 0;
let sessions = 0;
let counter = 0;

const note = (line) => appendFileSync(LOG, `${JSON.stringify({ seq: ++seq, ...line })}\n`);
note({ loaded: true, play: PLAY, current });

/** An id the way the app makes one (src/tools/project.ts): the name's stem and six hex digits. */
const idFor = (name) =>
  `${(
    String(name)
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "_")
      .replace(/^_+|_+$/g, "") || "project"
  ).slice(0, 32)}_${randomBytes(3).toString("hex")}`;

const timelineOf = (id) => path.join(PROJECTS, id, "internals", "timeline.json");

function editTimeline(id, edit) {
  const file = timelineOf(id);
  if (!existsSync(file)) return;
  const tl = JSON.parse(readFileSync(file, "utf8"));
  edit(tl);
  writeFileSync(file, JSON.stringify(tl));
}

const text = (payload, isError = false) => ({
  content: [
    { type: "text", text: typeof payload === "string" ? payload : JSON.stringify(payload) },
  ],
  isError,
});

function manageProject(args) {
  switch (args.action) {
    case "list":
      return text({ active_id: current, projects: [{ id: OWNER, name: "Owner's film" }] });
    case "current":
      return text({ active_id: current, name: current === OWNER ? "Owner's film" : current });
    case "create": {
      if (PLAY === "create-fails")
        return text("could not create the project (the test's stand-in refuses it)", true);
      const id = idFor(args.name);
      mkdirSync(path.dirname(timelineOf(id)), { recursive: true });
      writeFileSync(timelineOf(id), JSON.stringify({ tracks: [] }));
      own = id;
      if (PLAY !== "not-current") current = id;
      return text({ created: id, name: args.name, ready: true });
    }
    case "open":
      if (typeof args.id === "string" && existsSync(path.join(PROJECTS, args.id)))
        current = args.id;
      return text({ opened: args.id, ready: true });
    default:
      return text(`unknown action '${args.action}'`, true);
  }
}

/** Every other tool runs on the current project, as in the app (src/mcp/bridge.ts callTool). */
function runTool(name, args) {
  const on = current;
  const dir = path.join(PROJECTS, on, "internals");
  if (existsSync(dir))
    appendFileSync(path.join(dir, "calls.jsonl"), `${JSON.stringify({ name })}\n`);
  if (withdrawn.has(name)) return { on, reply: text(`unknown tool: ${name}`, true) };
  let payload = { ok: true };
  if (name === "add_track") {
    const trackId = `v${++counter}`;
    editTimeline(on, (tl) => tl.tracks.push({ id: trackId, clips: [] }));
    payload = { ok: true, track_id: trackId };
  } else if (name === "undo") editTimeline(on, (tl) => tl.tracks.pop());
  else if (name === "add_clips") {
    const entries = Array.isArray(args.entries) ? args.entries : [];
    const created = entries.map(() => ({ clip_id: `clip_${++counter}` }));
    editTimeline(on, (tl) => {
      if (!tl.tracks.length) tl.tracks.push({ id: "v1", clips: [] });
      tl.tracks[0].clips.push(...created.map((c) => ({ id: c.clip_id })));
    });
    payload = { ok: true, created };
  } else if (name === "import_media") payload = { ok: true, media_ref: `media_${++counter}` };
  else if (name === "new_project" || name === "duplicate_project")
    payload = { ok: true, id: idFor(args.name ?? "copy"), name: args.name ?? "copy" };
  else if (name === "export") payload = { ok: true, job_id: `job_${++counter}`, status: "queued" };
  else if (name === "manage_exports") payload = { ok: true, cancelled: true, jobs: [] };
  return { on, reply: text(payload) };
}

/** In the play `switches`: after the set call of the run's project, the app is back on the owner's. */
function maybeSwitch(name, on) {
  if (PLAY !== "switches" || !own || on !== own || name !== SWITCH_TOOL) return;
  if (++onOwn !== Number(SWITCH_COUNT || 1)) return;
  current = OWNER;
  note({ switched: OWNER });
}

function answer(req, headers) {
  const reply = (result) => ({ jsonrpc: "2.0", id: req.id, result });
  switch (req.method) {
    case "ping":
      return reply({});
    case "initialize":
      headers["mcp-session-id"] = `stand-in-${++sessions}`;
      return reply({
        protocolVersion: "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "mcpLaneFakeApp", version: "1" },
        instructions: "# Projects\nThe test's stand-in for the app: call manage_project first.",
      });
    case "tools/list":
      return reply({
        tools: listed.map((t) => ({ name: t.name, description: "", inputSchema: t.parameters })),
      });
    case "tools/call": {
      const name = String(req.params?.name ?? "");
      const args = req.params?.arguments ?? {};
      if (name === "manage_project") {
        const result = manageProject(args);
        note({
          method: req.method,
          name,
          args,
          ...(args.action === "current" ? { answer: current } : {}),
          ...(args.action === "create" && !result.isError ? { created: own } : {}),
          isError: result.isError,
        });
        return reply(result);
      }
      const { on, reply: result } = runTool(name, args);
      note({ method: req.method, name, args, ranOn: on, isError: result.isError });
      maybeSwitch(name, on);
      return reply(result);
    }
    default:
      return { jsonrpc: "2.0", id: req.id, error: { code: -32601, message: "no such method" } };
  }
}

globalThis.fetch = async (input, init = {}) => {
  const url = typeof input === "string" ? input : String(input?.url ?? input);
  if (url !== MCP_URL) {
    note({ refused: url });
    throw new Error(`the test's stand-in app lets nothing out: ${url}`);
  }
  const req = JSON.parse(String(init.body ?? "{}"));
  if (req.id === undefined) {
    note({ method: req.method, notification: true });
    return new Response("", { status: 202 });
  }
  const headers = { "content-type": "application/json" };
  const body = answer(req, headers);
  if (req.method !== "tools/call" || req.params?.name === undefined) note({ method: req.method });
  return new Response(JSON.stringify(body), { status: 200, headers });
};
