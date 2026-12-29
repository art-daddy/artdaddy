// What the MCP lanes' account of a run must always do (mcpLaneHelpers.mjs), on a data folder of its own beside the run's
// reports, with the app's project creation and removal played by stand-ins that write the folder and the project list
// the way src/tools/project.ts does, and the app's MCP door by a stand-in that answers the lane's tool calls. The run's
// link to its app (McpLink) meets a played MCP port (who listens, who that is), and once the PC's own (Windows). No
// app, no WebDriver, nothing of the owner's is read or written. The lanes themselves, run whole against a stand-in app:
// mcpLaneGuard.test.mjs.
//
//   node --test e2e/desktop/mcpLaneHelpers.test.mjs
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { after, test } from "node:test";

import {
  LaneRun,
  LaneStopped,
  McpLink,
  childRuns,
  holdersOf,
  idStemOf,
  instructionsChecks,
  listenersOn,
  newRunId,
  probeSession,
  projectListFile,
} from "./mcpLaneHelpers.mjs";
import { root } from "./webdriver.mjs";

const BASE = path.join(
  root,
  "reports",
  "qa",
  "mcp",
  `lane-helpers-test-${process.pid}-${randomBytes(3).toString("hex")}`,
);
after(() => rmSync(BASE, { recursive: true, force: true }));

/** A data folder as the app keeps it: the projects folder, and the project list beside it. */
function dataFolder(label) {
  const projects = path.join(BASE, label, "projects");
  mkdirSync(projects, { recursive: true });
  writeList(projects, { version: 1, activeProjectId: null, projects: [] });
  return { projects, report: path.join(BASE, label, "report") };
}
const readList = (projects) => JSON.parse(readFileSync(projectListFile(projects), "utf8"));
const writeList = (projects, list) =>
  writeFileSync(projectListFile(projects), JSON.stringify(list, null, 2));
const listed = (projects, id) => readList(projects).projects.some((e) => e.id === id);
const OLD = "2026-01-01T00:00:00.000Z";

/** What the app does when it creates a project: a folder named by an id that starts with the name's stem and ends in six
 *  hex digits, and an entry in the list, made the active project when `active` (manage_project create opens it). */
function appCreates(
  projects,
  name,
  { active = false, lastOpenedAt = new Date().toISOString() } = {},
) {
  const id = `${idStemOf(name)}_${randomBytes(3).toString("hex")}`;
  mkdirSync(path.join(projects, id, "internals"), { recursive: true });
  writeFileSync(path.join(projects, id, "internals", "project.json"), JSON.stringify({ id, name }));
  const list = readList(projects);
  list.projects.push({ id, name, path: path.join(projects, id), lastOpenedAt });
  if (active) list.activeProjectId = id;
  writeList(projects, list);
  return id;
}

/** The app's removal (ProjectRegistry.deleteProject, permanent): the folder and the entry go, and when the active project
 *  goes, the most recently opened one left takes its place. `leave` injects a fault: the "folder" or the "entry" stays. */
function appRemoval(projects, { leave = null, asked = [] } = {}) {
  return async (ids) =>
    ids.map((id) => {
      asked.push(id);
      if (leave !== "folder") rmSync(path.join(projects, id), { recursive: true, force: true });
      if (leave !== "entry") {
        const list = readList(projects);
        list.projects = list.projects.filter((e) => e.id !== id);
        if (list.activeProjectId === id)
          list.activeProjectId =
            [...list.projects].sort((a, b) => b.lastOpenedAt.localeCompare(a.lastOpenedAt))[0]
              ?.id ?? null;
        writeList(projects, list);
      }
      return { id };
    });
}

async function startRun(label, { lane = "mcpbeh", runId = newRunId({}), setup } = {}) {
  const { projects, report } = dataFolder(label);
  const before = setup ? setup(projects, `sweep_${lane}_${runId}`) : {};
  const lines = [];
  const run = await LaneRun.start({
    lane,
    projectsRoot: projects,
    runId,
    reportDir: report,
    log: (line) => lines.push(String(line)),
  });
  return { run, projects, lines, before };
}

// ---- only what this run made is removed (the review's finding 1) ----

test("a project that was there before the run survives its clean-up, even under the run's own name", async () => {
  const { run, projects, before } = await startRun("survives", {
    setup: (projects, name) => ({
      owner: appCreates(projects, "Owner's film", { active: true, lastOpenedAt: OLD }),
      sameName: appCreates(projects, name, { lastOpenedAt: OLD }),
      longerName: appCreates(projects, `${name} of another run`, { lastOpenedAt: OLD }),
      olderRun: appCreates(projects, "sweep_mcpbeh123456", { lastOpenedAt: OLD }),
    }),
  });
  const own = run.noteCreated(appCreates(projects, run.name, { active: true }), "create");
  const asked = [];
  await run.removeProjects(appRemoval(projects, { asked }));
  const { ok, report } = await run.finish({ mode: "webdriver" });

  assert.deepEqual(asked, [own], "the app is asked to remove this run's project and nothing else");
  for (const [what, id] of Object.entries(before)) {
    assert.ok(existsSync(path.join(projects, id)), `${what} (${id}) keeps its folder`);
    assert.ok(listed(projects, id), `${what} (${id}) keeps its entry`);
  }
  assert.ok(!existsSync(path.join(projects, own)) && !listed(projects, own), "this run's is gone");
  assert.equal(ok, true);
  assert.deepEqual(report.left, []);
});

test("a reply that names a project from before the run never gets it removed, and the run fails", async () => {
  const { run, projects, before } = await startRun("reply-names-old", {
    setup: (projects, name) => ({ old: appCreates(projects, name, { lastOpenedAt: OLD }) }),
  });
  assert.equal(run.noteCreated(before.old, "manage_project create"), null);
  const asked = [];
  await run.removeProjects(appRemoval(projects, { asked }));
  const { ok, report } = await run.finish({ mode: "webdriver" });
  assert.deepEqual(asked, []);
  assert.ok(existsSync(path.join(projects, before.old)) && listed(projects, before.old));
  assert.equal(ok, false);
  assert.match(report.problems.join("\n"), /was there before this run/);
});

test("a reply that names no project id (a path, say) is never removed and fails the run", async () => {
  const { run, projects } = await startRun("unsafe-id");
  assert.equal(run.noteCreated("..\\..\\Documents", "new_project"), null);
  const asked = [];
  await run.removeProjects(appRemoval(projects, { asked }));
  const { ok } = await run.finish({ mode: "webdriver" });
  assert.deepEqual(asked, []);
  assert.equal(ok, false);
});

test("each run takes an id no other run has, unless a test sets one", () => {
  const ids = new Set(Array.from({ length: 50 }, () => newRunId({})));
  assert.equal(ids.size, 50);
  for (const id of ids) assert.match(id, /^[a-z0-9]{4,16}$/);
  assert.equal(newRunId({ ARTDADDY_MCP_LANE_RUN: "fixed460" }), "fixed460");
  assert.throws(() => newRunId({ ARTDADDY_MCP_LANE_RUN: "../x" }), /ARTDADDY_MCP_LANE_RUN/);
});

// ---- a clean-up that did not finish fails the run, in every mode (finding 3) ----

for (const leave of ["folder", "entry"]) {
  test(`a clean-up that leaves a project's ${leave} fails the run`, async () => {
    const { run, projects, lines } = await startRun(`leaves-${leave}`);
    const own = run.noteCreated(appCreates(projects, run.name, { active: true }), "create");
    await run.removeProjects(appRemoval(projects, { leave }));
    const { ok, report } = await run.finish({ mode: "webdriver" });
    assert.equal(ok, false);
    assert.deepEqual(report.left, [
      { id: own, folder: leave === "folder", entry: leave === "entry" },
    ]);
    assert.match(
      lines.join("\n"),
      new RegExp(
        `FAIL ${own} \\(create\\): its ${leave === "folder" ? "folder" : "project-list entry"} is still there`,
      ),
    );
  });
}

test("a removal the page could not run fails the run and says what the app said", async () => {
  const { run, projects, lines } = await startRun("page-failed");
  const own = run.noteCreated(appCreates(projects, run.name, { active: true }), "create");
  await run.removeProjects(async () => {
    throw new Error("POST /session/1/execute/sync -> no such window");
  });
  const { ok, report } = await run.finish({ mode: "webdriver" });
  assert.equal(ok, false);
  assert.deepEqual(report.left, [{ id: own, folder: true, entry: true }]);
  assert.match(
    lines.join("\n"),
    /the app said: POST \/session\/1\/execute\/sync -> no such window/,
  );
});

test("a removal that fails once is tried again, and passes when the second try takes it", async () => {
  const { run, projects } = await startRun("second-try");
  const own = run.noteCreated(appCreates(projects, run.name, { active: true }), "create");
  const remove = appRemoval(projects);
  let tries = 0;
  await run.removeProjects(async (ids) =>
    ++tries === 1 ? ids.map((id) => ({ id, error: "the folder is in use" })) : remove(ids),
  );
  const { ok } = await run.finish({ mode: "webdriver" });
  assert.equal(tries, 2);
  assert.equal(ok, true);
  assert.ok(!existsSync(path.join(projects, own)) && !listed(projects, own));
});

test("attached to an app it did not start, a run cannot remove what it made, so it fails and names it", async () => {
  const { run, projects, lines } = await startRun("attached");
  const own = run.noteCreated(appCreates(projects, run.name, { active: true }), "create");
  const { ok, report } = await run.finish({ mode: "attach" });
  assert.equal(ok, false);
  assert.equal(report.removedThroughApp, false);
  assert.match(lines.join("\n"), new RegExp(`FAIL ${own} .*remove it in the app`));
});

test("a project that appears under the run's name with no reply naming it fails the run and is left alone", async () => {
  const { run, projects } = await startRun("appeared");
  const own = run.noteCreated(appCreates(projects, run.name, { active: true }), "create");
  const lost = appCreates(projects, `${run.name}-second`);
  const asked = [];
  await run.removeProjects(appRemoval(projects, { asked }));
  const { ok, report } = await run.finish({ mode: "webdriver" });
  assert.deepEqual(asked, [own]);
  assert.deepEqual(report.appeared, [lost]);
  assert.ok(existsSync(path.join(projects, lost)) && listed(projects, lost));
  assert.equal(ok, false);
});

test("a file the run made is removed; one that was there before stays and fails the run", async () => {
  const { run, projects } = await startRun("files");
  const dir = path.dirname(projects);
  const made = path.join(dir, "bundle.artdaddy.zip");
  writeFileSync(made, "zip");
  run.noteFile(made, "pack_project", false);
  const theirs = path.join(dir, "theirs.artdaddy.zip");
  writeFileSync(theirs, "someone else's");
  run.noteFile(theirs, "pack_project", true);
  const { ok, report } = await run.finish({ mode: "webdriver" });
  assert.ok(!existsSync(made), "the run's own file is gone");
  assert.ok(existsSync(theirs), "the file from before stays");
  assert.equal(ok, false);
  assert.match(
    report.problems.join("\n"),
    /theirs\.artdaddy\.zip, which was there before this run/,
  );
});

test("when everything the run made is gone, the run passes", async () => {
  const { run, projects } = await startRun("clean", { lane: "alltools" });
  const main = run.noteCreated(appCreates(projects, run.name, { active: true }), "create");
  run.noteCreated(appCreates(projects, `${run.name}-second`), "new_project");
  run.noteCreated(appCreates(projects, `${run.name}-renamed copy`), "duplicate_project");
  assert.ok(main.startsWith(run.stem));
  await run.removeProjects(appRemoval(projects));
  const { ok, report } = await run.finish({ mode: "webdriver" });
  assert.equal(ok, true);
  assert.equal(report.created.length, 3);
  assert.deepEqual([report.left, report.appeared, report.problems], [[], [], []]);
});

// ---- the active project: reported, warned about, never written (finding 2) ----

test("a changed active project is reported before and after and warned about with backlog#465, not failed", async () => {
  const { run, projects, lines, before } = await startRun("active-changed", {
    setup: (projects) => ({
      owner: appCreates(projects, "Owner's film", { active: true, lastOpenedAt: OLD }),
      newer: appCreates(projects, "Opened later", { lastOpenedAt: "2026-06-01T00:00:00.000Z" }),
    }),
  });
  run.noteCreated(appCreates(projects, run.name, { active: true }), "create");
  await run.removeProjects(appRemoval(projects));
  const { ok, report } = await run.finish({ mode: "webdriver" });
  assert.equal(ok, true, "a changed active project is not a failure of the lane");
  assert.deepEqual(report.activeProjectId, {
    before: before.owner,
    after: before.newer,
    changed: true,
    warning: "art-daddy/backlog#465",
  });
  const text = lines.join("\n");
  assert.match(text, new RegExp(`before ${before.owner}, after ${before.newer}`));
  assert.match(text, /WARNING art-daddy\/backlog#465: the active project changed/);
  const saved = JSON.parse(readFileSync(path.join(run.reportDir, "report.json"), "utf8"));
  assert.deepEqual(
    saved.activeProjectId,
    report.activeProjectId,
    "the report on disk says the same",
  );
});

test("an unchanged active project is reported with no warning", async () => {
  const { run, projects, lines, before } = await startRun("active-same", {
    setup: (projects) => ({ owner: appCreates(projects, "Owner's film", { active: true }) }),
  });
  run.noteCreated(appCreates(projects, run.name, { active: true, lastOpenedAt: OLD }), "create");
  await run.removeProjects(appRemoval(projects));
  const { report } = await run.finish({ mode: "webdriver" });
  assert.deepEqual(report.activeProjectId, {
    before: before.owner,
    after: before.owner,
    changed: false,
  });
  assert.doesNotMatch(lines.join("\n"), /WARNING/);
});

test("the run itself never writes the project list", async () => {
  const { run, projects } = await startRun("never-writes", {
    setup: (projects) => ({ owner: appCreates(projects, "Owner's film", { active: true }) }),
  });
  const file = projectListFile(projects);
  const bytes = readFileSync(file);
  const written = statSync(file).mtimeMs;
  await run.removeProjects(appRemoval(projects));
  await run.finish({ mode: "webdriver" });
  assert.deepEqual(readFileSync(file), bytes);
  assert.equal(statSync(file).mtimeMs, written);
});

// ---- only a verified answer picks the instructions checks (finding 4) ----

const SESSIONLESS =
  "# Projects\nCall manage_project first. Generations and exports finish AFTER your turn ends. Never SPEND THE USER'S CREDITS without asking: WAIT for the user to confirm.";
const SHARED = `You are ArtDaddy, a video editor's assistant. ${"x".repeat(2100)}\n${SESSIONLESS}`;
const verdict = (webdriver, probe, instructions) =>
  instructionsChecks({ webdriver, probe, instructions }).checks.map((c) => [c.label, c.pass]);

test("a session probe that failed, with the shared prompt missing, fails the check", () => {
  const { checks, note } = instructionsChecks({
    webdriver: true,
    probe: { ok: false, error: "javascript error: injected" },
    instructions: SESSIONLESS,
  });
  assert.equal(note, undefined, "no session-less skip is announced");
  assert.deepEqual(
    checks.map((c) => [c.label, c.pass]),
    [["the page answers whether the app holds a session", false]],
  );
  assert.match(checks[0].detail, /javascript error: injected/);
});

test("a rejected page call is a failed probe, never false or a guess", async () => {
  const rejecting = {
    exec: async () => {
      throw new Error("POST /session/1/execute/sync -> javascript error: injected");
    },
  };
  const probe = await probeSession(rejecting);
  assert.equal(probe.ok, false);
  assert.match(probe.error, /injected/);
});

/** A session whose page runs the probe and answers `value` (WebDriver's execute, as inPage drives it). */
const answering = (value) => {
  let calls = 0;
  return { exec: async () => (++calls === 1 ? true : { value }) };
};

test("an answer that is not a boolean is a failed probe", async () => {
  for (const value of ["yes", null, 1])
    assert.equal((await probeSession(answering(value))).ok, false);
  assert.deepEqual(await probeSession(answering(false)), { ok: true, value: false });
  assert.deepEqual(await probeSession(answering(true)), { ok: true, value: true });
});

test("only a verified false selects the session-less checks; a session or no page requires the shared prompt", () => {
  const asked = "the page answers whether the app holds a session";
  const own = "a session-less app sends its own sections, not a piece of the shared prompt";
  const carries = "instructions carry the shared system prompt, not a local summary";
  assert.deepEqual(verdict(true, { ok: true, value: false }, SESSIONLESS), [
    [asked, true],
    [own, true],
  ]);
  assert.deepEqual(verdict(true, { ok: true, value: false }, SHARED), [
    [asked, true],
    [own, false],
  ]);
  assert.deepEqual(verdict(true, { ok: true, value: true }, SESSIONLESS), [
    [asked, true],
    [carries, false],
  ]);
  assert.deepEqual(verdict(true, { ok: true, value: true }, SHARED), [
    [asked, true],
    [carries, true],
  ]);
  assert.deepEqual(verdict(false, null, SESSIONLESS), [[carries, false]]);
  assert.deepEqual(verdict(false, null, SHARED), [[carries, true]]);
});

// ---- the door: no tool call reaches a project that is not the run's own (round 3) ----

/** A tools/call reply as the app's MCP door sends it (src/mcp/bridge.ts textResult). */
const reply = (payload, isError = false) => ({
  jsonrpc: "2.0",
  id: 1,
  result: {
    content: [
      { type: "text", text: typeof payload === "string" ? payload : JSON.stringify(payload) },
    ],
    isError,
  },
});
const currentIs = (id) => reply({ active_id: id, name: "a project" });
const withOwner = (projects) => ({
  owner: appCreates(projects, "Owner's film", { active: true, lastOpenedAt: OLD }),
});

/** The app's MCP door as a lane's door sees it: `create` answers manage_project create; `current` answers each
 *  manage_project current in turn (the last one again once they run out; an Error is thrown, as a request that failed);
 *  every other tool answers ok. `sent` is what reached it, in order. */
function standIn({ create, current = [] }) {
  const sent = [];
  let i = 0;
  const send = async (name, args) => {
    sent.push(name === "manage_project" ? `manage_project ${args.action}` : name);
    if (name === "manage_project" && args.action === "create") return create;
    if (name === "manage_project" && args.action === "current") {
      const answer = current[Math.min(i++, current.length - 1)];
      if (answer instanceof Error) throw answer;
      return answer;
    }
    return reply({ ok: true });
  };
  return { send, sent };
}

test("before the run has a project of its own, only manage_project list and current reach the app; any other call stops it", async () => {
  const { run, before } = await startRun("door-no-project", { setup: withOwner });
  const app = standIn({ current: [currentIs(before.owner)] });
  const tool = run.door(app.send);
  await tool("manage_project", { action: "list" });
  await tool("manage_project", { action: "current" });
  await assert.rejects(tool("set_project_settings", { fps: 30 }), LaneStopped);
  assert.deepEqual(app.sent, ["manage_project list", "manage_project current"]);
});

test("a creation that gives the run no project of its own stops the run at the next call, before that reaches the app", async () => {
  const cases = [
    ["an error and no created", () => reply("could not create the project", true)],
    ["no reply at all", () => null],
    ["a project that was there before the run", (b) => reply({ created: b.owner, ready: true })],
    ["a path, not a project id", () => reply({ created: "..\\..\\Documents", ready: true })],
  ];
  for (const [i, [what, answer]] of cases.entries()) {
    const { run, before } = await startRun(`door-create-${i}`, { setup: withOwner });
    // The app stayed on the owner's project, as it does when no project of the run's was opened.
    const app = standIn({ create: answer(before), current: [currentIs(before.owner)] });
    const tool = run.door(app.send);
    await tool("manage_project", { action: "create", name: run.name });
    assert.equal(run.project, null, what);
    await assert.rejects(tool("set_project_settings", { fps: 30 }), LaneStopped, what);
    await assert.rejects(tool("rename_project", { name: "renamed" }), LaneStopped, what);
    assert.deepEqual(
      app.sent,
      ["manage_project create"],
      `${what}: nothing after it reached the app`,
    );
  }
});

test("a call is made only while the app says the run's project is its current one, asked again before every call", async () => {
  const { run, before } = await startRun("door-current", { setup: withOwner });
  const own = `${run.stem}_0a0b0c`;
  const app = standIn({
    create: reply({ created: own, ready: true }),
    current: [currentIs(own), currentIs(own), currentIs(before.owner)],
  });
  const tool = run.door(app.send);
  await tool("manage_project", { action: "create", name: run.name });
  assert.equal(run.project, own);
  await tool("add_track", { kind: "video" });
  await tool("undo", {});
  await assert.rejects(tool("import_media", { source: { path: "clip.mp4" } }), LaneStopped);
  assert.deepEqual(app.sent, [
    "manage_project create",
    "manage_project current",
    "add_track",
    "manage_project current",
    "undo",
    "manage_project current",
  ]);
});

test("another project the run made is not the one it works in: the app being on it stops the run", async () => {
  const { run } = await startRun("door-second");
  const own = `${run.stem}_0a0b0c`;
  const second = `${run.stem}_second_0d0e0f`;
  const app = standIn({
    create: reply({ created: own, ready: true }),
    current: [currentIs(second)],
  });
  const tool = run.door(app.send);
  await tool("manage_project", { action: "create", name: run.name });
  assert.equal(run.noteCreated(second, "new_project"), second);
  await assert.rejects(tool("set_project_settings", { fps: 30 }), LaneStopped);
  assert.deepEqual(app.sent, ["manage_project create", "manage_project current"]);
});

test("an app that does not say which project is current stops the run, and the call is not made", async () => {
  const answers = [
    ["the request failed", () => new Error("fetch failed")],
    ["an error reply", () => reply("the app is signed out", true)],
    ["an error reply, though it names the run's project", (own) => reply({ active_id: own }, true)],
    [
      "a JSON-RPC error",
      () => ({ jsonrpc: "2.0", id: 1, error: { code: -32000, message: "boom" } }),
    ],
    ["no project open", () => reply({ active_id: null, hint: "no project open" })],
    ["text, not JSON", () => reply("ok")],
    ["no reply", () => null],
  ];
  for (const [i, [what, answer]] of answers.entries()) {
    const { run } = await startRun(`door-unknown-${i}`);
    const own = `${run.stem}_0a0b0c`;
    const app = standIn({ create: reply({ created: own, ready: true }), current: [answer(own)] });
    const tool = run.door(app.send);
    await tool("manage_project", { action: "create", name: run.name });
    await assert.rejects(tool("add_track", { kind: "video" }), LaneStopped, what);
    assert.deepEqual(app.sent, ["manage_project create", "manage_project current"], what);
  }
});

test("a call that names a project the run did not make stops the run, even while the run's project is current", async () => {
  const named = [
    ["open_project", (b) => ({ project: b.owner })],
    ["rename_project", (b) => ({ project: b.owner, name: "renamed" })],
    ["duplicate_project", (b) => ({ project: b.owner })],
    ["manage_project", (b) => ({ action: "open", id: b.owner })],
    ["manage_project", (b) => ({ action: "open", project_id: b.owner })],
    ["open_project", () => ({ project: null })],
    ["open_project", (b) => ({ project: path.join("..", b.owner) })],
  ];
  for (const [i, [name, args]] of named.entries()) {
    const { run, before } = await startRun(`door-named-${i}`, { setup: withOwner });
    const own = `${run.stem}_0a0b0c`;
    const app = standIn({
      create: reply({ created: own, ready: true }),
      current: [currentIs(own)],
    });
    const tool = run.door(app.send);
    await tool("manage_project", { action: "create", name: run.name });
    const second = run.noteCreated(`${run.stem}_second_0d0e0f`, "new_project");
    // The run's own projects may be named.
    await tool("open_project", { project: own });
    await tool("rename_project", { project: second, name: "renamed" });
    await assert.rejects(tool(name, args(before)), LaneStopped, `${name} ${i}`);
    assert.deepEqual(app.sent, [
      "manage_project create",
      "manage_project current",
      "open_project",
      "manage_project current",
      "rename_project",
    ]);
  }
});

test("once the run has its project, a further creation is checked like any other call", async () => {
  const { run, before } = await startRun("door-second-create", { setup: withOwner });
  const own = `${run.stem}_0a0b0c`;
  const app = standIn({
    create: reply({ created: own, ready: true }),
    current: [currentIs(before.owner)],
  });
  const tool = run.door(app.send);
  await tool("manage_project", { action: "create", name: run.name });
  await assert.rejects(tool("manage_project", { action: "create", name: "another" }), LaneStopped);
  assert.deepEqual(app.sent, ["manage_project create", "manage_project current"]);
});

test("once the run has stopped nothing reaches the app again, and the run fails, saying where it stopped", async () => {
  const { run, lines } = await startRun("door-stopped");
  const own = `${run.stem}_0a0b0c`;
  const app = standIn({
    create: reply({ created: own, ready: true }),
    current: [currentIs("someone_else_0a0b0c"), currentIs(own)],
  });
  const tool = run.door(app.send);
  await tool("manage_project", { action: "create", name: run.name });
  await assert.rejects(tool("set_project_settings", { fps: 30 }), LaneStopped);
  // The app is on the run's project again: still nothing passes, not even a read.
  await assert.rejects(tool("set_project_settings", { fps: 30 }), LaneStopped);
  await assert.rejects(tool("manage_project", { action: "list" }), LaneStopped);
  assert.deepEqual(app.sent, ["manage_project create", "manage_project current"]);
  const { ok, report } = await run.finish({ mode: "webdriver" });
  assert.equal(ok, false);
  assert.equal(report.cleanupOk, true, "nothing was left: the failure is the stop");
  assert.equal(report.guard.stopped.call, "set_project_settings");
  assert.match(report.guard.stopped.why, /someone_else_0a0b0c, not this run's/);
  assert.match(lines.join("\n"), /FAIL the run stopped before set_project_settings/);
});

test("a run whose every call found its project current passes, and reports how many calls were checked", async () => {
  const { run } = await startRun("door-clean");
  const own = `${run.stem}_0a0b0c`;
  const app = standIn({ create: reply({ created: own, ready: true }), current: [currentIs(own)] });
  const tool = run.door(app.send);
  await tool("manage_project", { action: "list" });
  await tool("manage_project", { action: "create", name: run.name });
  for (const name of ["add_track", "undo", "export"]) await tool(name, {});
  const { ok, report } = await run.finish({ mode: "webdriver" });
  assert.equal(ok, true);
  assert.deepEqual(report.guard, { project: own, checked: 3, stopped: null });
});

// ---- the run's link to its app: every request goes only to the app the lane started (art-daddy/artdaddy#134) ----

/** A process as the lane holds it once it started it (a ChildProcess): its pid, its program, and the ways it ends. */
function childOf(pid, file) {
  const child = new EventEmitter();
  Object.assign(child, { pid, spawnfile: file, exitCode: null, signalCode: null, killed: false });
  child.exit = (code = 0) => {
    child.exitCode = code;
    child.emit("exit", code, null);
    child.emit("close", code, null);
  };
  return child;
}

/** The OS and the MCP port as a link sees them, played. `on` is who listens (`qa`: the build the lane started, its child
 *  `app`; `installed`: the owner's app), `running` the pids that run (what process.kill(pid, 0) would say), `received`
 *  each request with the app that held the port when it was sent, and `reads` how often the listener and the holder
 *  were read. */
function portWorld({ lanePid = 1000 } = {}) {
  const dir = path.join(BASE, "holders");
  mkdirSync(path.join(dir, "installed"), { recursive: true });
  const build = path.join(dir, "artdaddy.exe");
  const installedFile = path.join(dir, "installed", "artdaddy.exe");
  writeFileSync(build, "");
  writeFileSync(installedFile, "");
  const apps = {
    qa: { pid: 7, path: build, ancestors: [lanePid, 1], started: "2026-12-09T08:00:00.0000000Z" },
    installed: {
      pid: 8,
      path: installedFile,
      ancestors: [900, 1],
      started: "2026-12-09T08:20:00.0000000Z",
    },
  };
  const world = {
    on: ["qa"],
    running: new Set([7, 8]),
    clock: 0,
    reads: { listener: 0, holder: 0 },
    received: [],
    apps,
    build,
    app: childOf(7, build),
  };
  world.options = (extra = {}) => ({
    port: 19787,
    lanePid,
    listeners: () => {
      world.reads.listener++;
      return world.on.map((a) => apps[a].pid);
    },
    holders: () => {
      world.reads.holder++;
      return world.on.map((a) => ({ ...apps[a], ancestors: [...apps[a].ancestors] }));
    },
    runs: (child) => world.running.has(child.pid),
    send: async (url, init) => {
      const { method, params } = JSON.parse(init.body);
      const what =
        method === "tools/call" ? `${params.name}/${params.arguments?.action ?? ""}` : method;
      world.received.push(`${world.on[0] ?? "nobody"} ${what}`);
      return new Response("{}", { status: 200 });
    },
    now: () => world.clock,
    log: () => {},
    ...extra,
  });
  world.link = (mode, extra) => new McpLink({ mode, ...world.options(extra) });
  /** The app the lane started exits, and the installed app takes the port with `pid` (the freed one, by default). */
  world.exitAndReplace = (pid = 7) => {
    world.app.exit(1);
    world.running.delete(7);
    apps.installed.pid = pid;
    world.running.add(pid);
    world.on = ["installed"];
  };
  return world;
}
const rpcBody = (method, params = {}) => ({ jsonrpc: "2.0", id: 1, method, params });
const create = rpcBody("tools/call", {
  name: "manage_project",
  arguments: { action: "create", name: "x" },
});

test("a lane's link binds only to the app it started (its own child, running the build), alone on the MCP port, and sends nothing while it binds", async () => {
  const w = portWorld();
  assert.deepEqual(await w.link("started").bind({ build: w.build, app: w.app }), {
    pid: 7,
    path: w.build,
  });
  const refused = async (why, setup) => {
    const v = portWorld();
    setup(v);
    const link = v.link("started");
    await assert.rejects(
      link.bind({ build: v.build, app: v.app, timeout: 30, interval: 5 }),
      LaneStopped,
      why.source,
    );
    assert.match(link.stopped?.why ?? "not stopped", why);
    assert.deepEqual(v.received, [], "nothing was sent");
    await assert.rejects(link.post(rpcBody("ping")), LaneStopped, "a stop is final");
    assert.deepEqual(v.received, [], "nothing was sent after the stop either");
  };
  // The installed app on the port: another pid, the same program name, another file.
  await refused(/held by pid 8 \(.*\), not by the app this lane started \(pid 7\)/, (v) => {
    v.on = ["installed"];
  });
  // The very build, but another process of it (one the lane did not start).
  await refused(/held by pid 8 \(.*\), not by the app this lane started \(pid 7\)/, (v) => {
    v.apps.installed.path = v.build;
    v.on = ["installed"];
  });
  // The lane's child runs another program than the build.
  await refused(/not by the build this lane started/, (v) => {
    v.app.spawnfile = v.apps.installed.path;
  });
  await refused(/held by 2 programs \(pids 7, 8\)/, (v) => {
    v.on = ["qa", "installed"];
  });
  await refused(/held by pid 7, whose program cannot be read/, (v) => {
    v.apps.qa.path = "";
  });
  await refused(/the app this lane started \(pid 7\) exited/, (v) => v.app.exit(0));
  await refused(/the MCP port's holder is read on Windows only/, (v) => {
    v.options = ((options) => (extra) => ({
      ...options(extra),
      listeners: () => {
        throw new Error(
          "the MCP port's holder is read on Windows only, so no request is sent here",
        );
      },
    }))(v.options);
  });
  const nobody = portWorld();
  nobody.on = [];
  const waited = nobody.link("started", { now: Date.now });
  await assert.rejects(
    waited.bind({ build: nobody.build, app: nobody.app, timeout: 30, interval: 5 }),
    LaneStopped,
  );
  assert.match(waited.stopped.why, /nothing listened on port 19787 in 30 ms/);
  await assert.rejects(
    w.link("started").bind({ app: w.app }),
    /binds only to the build it started/,
  );
  await assert.rejects(
    w.link("started").bind({ build: w.build, app: 7 }),
    /binds to that app's process \(its ChildProcess\), not to a pid/,
  );
});

test("the app the lane started exits and the installed app takes the MCP port with the same pid: nothing more is sent, however steady the traffic", async () => {
  // The confirmation of round 3's probe: the pid check passed, every answer renewed the link, and it kept sending.
  const w = portWorld();
  const link = w.link("started");
  await link.bind({ build: w.build, app: w.app });
  for (let i = 0; i < 3; i++) {
    w.clock += 1000;
    await link.post(rpcBody("tools/call", { name: "add_track" }));
  }
  w.exitAndReplace(7);
  // A request a second for 12 s.
  for (let i = 0; i < 12; i++) {
    w.clock += 1000;
    await assert.rejects(link.post(i % 2 ? create : rpcBody("tools/list")), LaneStopped);
  }
  assert.deepEqual(w.received, ["qa add_track/", "qa add_track/", "qa add_track/"]);
  assert.match(link.stopped.why, /the app this lane started \(pid 7\) exited/);
  assert.equal(link.report.checked, 3);
});

test("the lane's child is checked before every request, whichever way its end shows: an exit code, a signal, the killed flag, an exit, close or error event, or the OS saying it no longer runs", async () => {
  const ways = {
    "an exit code (set before Node says exit)": (v) => {
      v.app.exitCode = 0;
    },
    "a signal": (v) => {
      v.app.signalCode = "SIGTERM";
    },
    "the killed flag": (v) => {
      v.app.killed = true;
    },
    "an exit event": (v) => v.app.emit("exit", 1, null),
    "a close event": (v) => v.app.emit("close", 1, null),
    "an error event": (v) => v.app.emit("error", new Error("spawn EPERM")),
    // The process has ended but Node has not yet said so; its pid still shows on the port in a stale table.
    "the OS (process.kill(pid, 0))": (v) => v.running.delete(7),
  };
  for (const [way, end] of Object.entries(ways)) {
    const v = portWorld();
    const link = v.link("started");
    await link.bind({ build: v.build, app: v.app });
    await link.post(rpcBody("ping"));
    end(v);
    await assert.rejects(link.post(create), LaneStopped, way);
    assert.match(link.stopped.why, /the app this lane started \(pid 7\) /, way);
    assert.deepEqual(v.received, ["qa ping"], way);
  }
});

test("every request goes only to the app the link is bound to: the first one after the port changed hands is not sent, nor any later one, and the port is read before each", async () => {
  for (const [after, held] of [
    [["installed"], /now held by pid 8, not by the app this run is bound to \(pid 7\)/],
    [[], /now held by nobody, not by the app this run is bound to \(pid 7\)/],
  ]) {
    const w = portWorld();
    const link = w.link("started");
    await link.bind({ build: w.build, app: w.app });
    const before = w.reads.listener;
    await link.post(rpcBody("initialize"));
    await link.post(rpcBody("tools/list"));
    assert.equal(w.reads.listener - before, 2, "the port was read before each request");
    // Another program takes the port (or nobody holds it) while the lane's app still runs.
    w.on = after;
    await assert.rejects(link.post(create), LaneStopped);
    assert.equal(link.stopped.request, "manage_project/create");
    assert.match(link.stopped.why, held);
    // Even with the lane's app back on the port, the stop holds: nothing is reconnected.
    w.on = ["qa"];
    await assert.rejects(link.post(rpcBody("tools/call", { name: "add_track" })), LaneStopped);
    await assert.rejects(
      link.ready({ timeout: 60_000 }),
      LaneStopped,
      "ready() does not wait out a stop",
    );
    assert.deepEqual(w.received, ["qa initialize", "qa tools/list"]);
    assert.equal(link.report.checked, 2);
  }
});

test("attached, the link reads the holder in full before every request: the same pid as another process (another program, or the same one started again) stops it", async () => {
  const w = portWorld();
  w.apps.qa.ancestors = [900, 1];
  const link = w.link("attach");
  assert.equal((await link.bind()).pid, 7);
  const reads = w.reads.holder;
  await link.post(rpcBody("ping"));
  await link.post(rpcBody("tools/list"));
  assert.equal(w.reads.holder - reads, 2, "the holder was read in full before each request");
  for (const [what, change, why] of [
    [
      "started again with the same pid",
      (v) => (v.apps.qa.started = "2026-12-09T09:00:00.0000000Z"),
      /pid 7 is now another process/,
    ],
    [
      "another program with the same pid",
      (v) => (v.apps.qa.path = v.apps.installed.path),
      /pid 7 now runs/,
    ],
    ["another pid", (v) => (v.on = ["installed"]), /now held by pid 8/],
  ]) {
    const v = portWorld();
    v.apps.qa.ancestors = [900, 1];
    const attached = v.link("attach");
    await attached.bind();
    await attached.post(rpcBody("ping"));
    change(v);
    await assert.rejects(attached.post(create), LaneStopped, what);
    assert.match(attached.stopped.why, why, what);
    assert.deepEqual(v.received, ["qa ping"], what);
  }
  const unread = portWorld();
  unread.apps.qa.path = "";
  await assert.rejects(
    unread.link("attach").bind(),
    LaneStopped,
    "an app whose program cannot be read",
  );
  const timeless = portWorld();
  timeless.apps.qa.started = "";
  await assert.rejects(
    timeless.link("attach").bind(),
    LaneStopped,
    "an app whose start cannot be read",
  );
});

test("a run whose link stopped fails, says where, and reports the binding; one whose link held passes", async () => {
  const stopped = await startRun("link-stopped");
  const w = portWorld();
  const link = stopped.run.mcpLink({ mode: "started", ...w.options() });
  await link.bind({ build: w.build, app: w.app });
  await link.post(rpcBody("initialize"));
  w.exitAndReplace(7);
  await assert.rejects(link.post(create), LaneStopped);
  const lost = await stopped.run.finish({ mode: "webdriver" });
  assert.equal(lost.ok, false);
  assert.equal(lost.report.cleanupOk, true, "nothing was left: the failure is the stop");
  assert.equal(lost.report.binding.stopped.request, "manage_project/create");
  assert.match(
    stopped.lines.join("\n"),
    /FAIL the link to the app stopped before manage_project\/create: the app this lane started \(pid 7\) exited/,
  );
  assert.throws(() => stopped.run.mcpLink({ mode: "started" }), /one link/);

  const held = await startRun("link-held");
  const v = portWorld();
  const kept = held.run.mcpLink({ mode: "started", ...v.options() });
  await kept.bind({ build: v.build, app: v.app });
  for (const method of ["initialize", "tools/list", "ping"]) await kept.post(rpcBody(method));
  const fine = await held.run.finish({ mode: "webdriver" });
  assert.equal(fine.ok, true);
  assert.deepEqual(
    { bound: fine.report.binding.bound.pid, checked: fine.report.binding.checked },
    { bound: 7, checked: 3 },
  );
  assert.match(held.lines.join("\n"), /app binding: 3 request\(s\) sent/);
});

test(
  "on the PC itself: the port's listener and holder are read from the OS, and once the lane's child has exited nothing is sent, whoever then holds the port",
  {
    skip: process.platform !== "win32" && "the port's holders are read on Windows",
    timeout: 60_000,
  },
  async () => {
    /** A program of this test's own (node, its child) answering on `port` (0: any free one). */
    const answering = (port = 0) => {
      const child = spawn(
        process.execPath,
        [
          "-e",
          `const s = require('node:http').createServer((q, r) => { r.setHeader('content-type', 'application/json'); r.end('{}'); });
           s.once('listening', () => console.log(s.address().port));
           s.on('error', () => setTimeout(() => s.listen(${port}, '127.0.0.1'), 100));
           s.listen(${port}, '127.0.0.1');`,
        ],
        { stdio: ["ignore", "pipe", "ignore"] },
      );
      const ready = new Promise((resolve) =>
        child.stdout.once("data", (chunk) => resolve(Number(String(chunk).trim()))),
      );
      return { child, ready };
    };
    const same = (a, b) =>
      realpathSync.native(a).toLowerCase() === realpathSync.native(b).toLowerCase();
    const first = answering();
    let second = null;
    try {
      const port = await first.ready;
      assert.deepEqual(listenersOn(port), [first.child.pid]);
      const [holder, ...more] = holdersOf(port);
      assert.deepEqual(more, []);
      assert.equal(holder.pid, first.child.pid);
      assert.ok(same(holder.path, process.execPath), `${holder.path} is this node`);
      assert.ok(holder.ancestors.includes(process.pid), "its ancestry reaches this process");
      assert.match(holder.started, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d/, "its start is read");
      assert.equal(childRuns(first.child), true, "the OS says the child runs");
      const link = new McpLink({ mode: "started", port, log: () => {} });
      await link.bind({ build: process.execPath, app: first.child });
      assert.equal((await link.post(rpcBody("ping"))).status, 200);
      // The child the link is bound to exits, and another program takes its port.
      const ended = new Promise((resolve) => first.child.once("exit", resolve));
      process.kill(first.child.pid);
      await ended;
      second = answering(port);
      assert.equal(await second.ready, port);
      await assert.rejects(link.post(create), LaneStopped);
      assert.match(
        link.stopped.why,
        new RegExp(`the app this lane started \\(pid ${first.child.pid}\\) exited`),
      );
      // A child that runs another program than the build the lane means binds to nothing.
      const notOurs = new McpLink({ mode: "started", port, log: () => {} });
      await assert.rejects(
        notOurs.bind({ build: path.join(BASE, "holders", "artdaddy.exe"), app: second.child }),
        LaneStopped,
      );
      assert.match(notOurs.stopped.why, /not by the build this lane started/);
    } finally {
      first.child.kill();
      second?.child.kill();
    }
  },
);
