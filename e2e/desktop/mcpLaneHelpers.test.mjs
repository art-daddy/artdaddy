// What the MCP lanes' account of a run must always do (mcpLaneHelpers.mjs), on a data folder of its own beside the run's
// reports, with the app's project creation and removal played by stand-ins that write the folder and the project list
// the way src/tools/project.ts does. No app, no WebDriver, nothing of the owner's is read or written.
//
//   node --test e2e/desktop/mcpLaneHelpers.test.mjs
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { after, test } from "node:test";

import {
  LaneRun,
  idStemOf,
  instructionsChecks,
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
