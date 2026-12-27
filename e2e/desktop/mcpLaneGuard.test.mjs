// The MCP lanes never let a tool call reach a project that is not the run's own (art-daddy/backlog#460): each lane runs,
// attached, against a stand-in for the app (mcpLaneFakeApp.mjs, loaded with --import), with its data folder, Downloads
// and home in a folder of the test's own, where the owner's project is the one open when the run starts. The stand-in
// runs every tool on its current project, as the app does, and notes it there, so the owner's project folder shows
// whether a call reached it. No app, no port, no network, nothing of the owner's is read or written.
//
// And a lane sends its requests only to its own app (art-daddy/artdaddy#134, round 3): each lane also runs its
// webdriver path, starting the stand-in's QA app, while the installed app (the owner's, with a projects folder of its
// own) takes the MCP port from it: before the lane's first request, right after the lane checked who holds the port
// (the confirmation's witness: manage_project create then reached the owner's folder), and in the middle of the run.
// No request may reach the installed app, and its folder must not change. Round 4: the installed app can also take the
// port with the QA app's own pid, freed when the QA app exited (the confirmation of round 3's witness: the requests then
// kept flowing to it); the lane starts its app itself, so a debugging port held by another program is refused too.
//
//   node --test e2e/desktop/mcpLaneGuard.test.mjs
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, "..", "..");
const LANES = { alltools: "mcpAllTools.desktop.mjs", mcpbeh: "mcpBehaviour.desktop.mjs" };
const FAKE = pathToFileURL(path.join(here, "mcpLaneFakeApp.mjs")).href;
const BASE = path.join(
  ROOT,
  "reports",
  "qa",
  "mcp",
  `lane-guard-test-${process.pid}-${randomBytes(3).toString("hex")}`,
);
const OWNER = "owners_film_0a1b2c";
// The installed app's own project, in its own projects folder: what a request that reached it would change.
const INSTALLED_OWNER = "owners_real_film_9f8e7d";
// The test builds' data folder: where the lanes look for projects (webdriver.mjs projectsRoot) since
// art-daddy/backlog#465, so the stand-in app keeps its projects there too.
const DATA_FOLDER = JSON.parse(readFileSync(path.join(ROOT, "src", "brand.json"), "utf8")).identity
  .testDataFolder;
const PAID = new Set([
  "generate_image",
  "generate_video",
  "generate_voiceover",
  "generate_music",
  "video_ask",
  "video_find_moment",
]);
const leftovers = [];
after(() => {
  for (const dir of leftovers) rmSync(dir, { recursive: true, force: true });
  rmSync(BASE, { recursive: true, force: true });
});

/** Where the lane will look for projects with its home in `home` (webdriver.mjs projectsRoot, with APPDATA, HOME and
 *  XDG_DATA_HOME all set to `home`). */
const projectsUnder = (home) =>
  path.join(
    process.platform === "darwin" ? path.join(home, "Library", "Application Support") : home,
    DATA_FOLDER,
    "projects",
  );

/** Every file of a folder, names and bytes, as one digest. */
function digest(dir) {
  const hash = createHash("sha256");
  const walk = (d) => {
    for (const name of readdirSync(d, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    )) {
      const p = path.join(d, name.name);
      hash.update(path.relative(dir, p));
      if (name.isDirectory()) walk(p);
      else hash.update(readFileSync(p));
    }
  };
  walk(dir);
  return hash.digest("hex");
}

/** Run a lane against the stand-in playing `play`, in a home of its own (`tag`) where the owner's project is open. */
function runLane(lane, play, extra = {}, tag = play) {
  const home = path.join(BASE, `${lane}-${tag}`);
  const projects = projectsUnder(home);
  const ownerDir = path.join(projects, OWNER);
  mkdirSync(path.join(ownerDir, "internals"), { recursive: true });
  writeFileSync(
    path.join(ownerDir, "internals", "project.json"),
    JSON.stringify({ id: OWNER, name: "Owner's film" }),
  );
  writeFileSync(
    path.join(ownerDir, "internals", "timeline.json"),
    JSON.stringify({ tracks: [{ id: "v1", clips: [{ id: "owner_clip" }] }] }),
  );
  writeFileSync(
    path.join(path.dirname(projects), "projects.json"),
    JSON.stringify({
      version: 1,
      activeProjectId: OWNER,
      projects: [
        {
          id: OWNER,
          name: "Owner's film",
          path: ownerDir,
          lastOpenedAt: "2026-01-01T00:00:00.000Z",
        },
      ],
    }),
  );
  const installed = path.join(home, "installed-app", "projects");
  const installedOwnerDir = path.join(installed, INSTALLED_OWNER);
  mkdirSync(path.join(installedOwnerDir, "internals"), { recursive: true });
  writeFileSync(
    path.join(installedOwnerDir, "internals", "timeline.json"),
    JSON.stringify({ tracks: [{ id: "v1", clips: [{ id: "real_clip" }] }] }),
  );
  const ownerBefore = digest(ownerDir);
  const installedBefore = digest(installed);
  const log = path.join(home, "app.jsonl");
  const set = {
    APPDATA: home,
    HOME: home,
    USERPROFILE: home,
    XDG_DATA_HOME: home,
    ARTDADDY_MCP_ATTACH: "1",
    ARTDADDY_MCP_FAKE_LOG: log,
    ARTDADDY_MCP_FAKE_PROJECTS: projects,
    ARTDADDY_MCP_FAKE_OWNER: OWNER,
    ARTDADDY_MCP_FAKE_BINARY: path.join(home, "qa-build", "artdaddy.exe"),
    ARTDADDY_MCP_FAKE_INSTALLED_PROJECTS: installed,
    ARTDADDY_MCP_FAKE_INSTALLED_OWNER: INSTALLED_OWNER,
    ARTDADDY_MCP_FAKE_PLAY: play,
    ...extra,
  };
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      ([k]) => !(k.toUpperCase() in set) && k.toUpperCase() !== "ARTDADDY_MCP_LANE_RUN",
    ),
  );
  Object.assign(env, set);
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["--import", FAKE, path.join(here, LANES[lane])], {
      cwd: ROOT,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));
    const timer = setTimeout(() => child.kill(), 120_000);
    child.on("close", (code) => {
      clearTimeout(timer);
      const runId = /\brun ([a-z0-9]{4,16}):/.exec(out)?.[1];
      if (runId)
        for (const kind of ["alltools", "mcpbeh"])
          leftovers.push(path.join(ROOT, "..", `_artdaddy-${kind}-${runId}`));
      const report = /report: (.+report\.json)/.exec(out)?.[1]?.trim();
      let reported = null;
      if (
        report &&
        path.resolve(report).startsWith(path.join(ROOT, "reports", "qa", "mcp") + path.sep)
      ) {
        leftovers.push(path.dirname(report));
        try {
          reported = JSON.parse(readFileSync(report, "utf8"));
        } catch {
          /* the tests that need it say so */
        }
      }
      const lines = existsSync(log)
        ? readFileSync(log, "utf8")
            .split("\n")
            .filter(Boolean)
            .map((l) => JSON.parse(l))
        : [];
      resolve({
        code,
        out,
        lines,
        report: reported,
        ownerChanged: digest(ownerDir) !== ownerBefore,
        installedChanged: digest(installed) !== installedBefore,
      });
    });
  });
}

const calls = (lines) => lines.filter((l) => l.method === "tools/call");
const action = (c) => (c.name === "manage_project" ? c.args?.action : undefined);
/** A call that changes no project: manage_project list and current. */
const harmless = (c) => action(c) === "list" || action(c) === "current";
const shown = (c) =>
  `${c.name}${action(c) ? `/${action(c)}` : ""}${c.ranOn ? ` on ${c.ranOn}` : ""}`;
const tail = (out) => out.split("\n").slice(-25).join("\n");

// Every lane run starts at once, in its own home; each test waits for its own.
const PLAYS = ["create-fails", "not-current", "switches", "clean"];
// Where the app goes back to the owner's project: alltools deep into the run, right before the call it expects to be
// refused (read_file on the timeline); mcpBehaviour after its first edit.
const SWITCH_AFTER = { alltools: "read_file:1", mcpbeh: "add_track:1" };
const runs = {};
for (const lane of Object.keys(LANES))
  for (const play of PLAYS)
    runs[`${lane} ${play}`] = runLane(
      lane,
      play,
      play === "switches" ? { ARTDADDY_MCP_FAKE_SWITCH_AFTER: SWITCH_AFTER[lane] } : {},
    );

// The lane's webdriver path, starting the stand-in's QA app, while the installed app takes the MCP port: before the
// lane's first request (it won the port), right after the lane read who holds the port, and in the middle of the run
// (after the run's first edit); and, as the control, a run in which the QA app keeps the port.
const MID_RUN = { alltools: "set_project_settings:1", mcpbeh: "add_track:1" };
/** The QA app's pid: the one the installed app gets when it reuses it. */
const QA_PID = "4242";
const PORT_PLAYS = {
  "installed-from-start": { port: () => "installed-from-start" },
  "handover-after-check": { port: () => "handover-after-check" },
  "handover-mid-run": { port: (lane) => `handover-after:${MID_RUN[lane]}` },
  "reused-pid-after-check": {
    port: () => "handover-after-check",
    extra: { ARTDADDY_MCP_FAKE_INSTALLED_PID: QA_PID },
  },
  "reused-pid-mid-run": {
    port: (lane) => `handover-after:${MID_RUN[lane]}`,
    extra: { ARTDADDY_MCP_FAKE_INSTALLED_PID: QA_PID },
  },
  "foreign-debugging-port": {
    port: () => "qa",
    extra: { ARTDADDY_MCP_FAKE_DEBUG_HOLDER: "other" },
  },
  "keeps-port": { port: () => "qa" },
};
for (const lane of Object.keys(LANES))
  for (const [tag, { port, extra = {} }] of Object.entries(PORT_PLAYS))
    runs[`${lane} webdriver ${tag}`] = runLane(
      lane,
      "clean",
      {
        ARTDADDY_MCP_ATTACH: "",
        ARTDADDY_MCP_FAKE_DRIVER: "1",
        ARTDADDY_MCP_FAKE_PORT: port(lane),
        ...extra,
      },
      `webdriver-${tag}`,
    );

/** The requests an app of the stand-in received. */
const requestsTo = (lines, app) =>
  lines.filter((l) => l.app === app && (l.method || l.notification));
const shownRequest = (l) => (l.method === "tools/call" ? shown(l) : l.method);

/** The lane's step rows printed after the door stopped it, before its clean-up: none when it stopped at once. */
function stepsAfterStop(out) {
  const at = out.indexOf("STOP before");
  if (at < 0) return [];
  const end = out.indexOf("--- clean-up", at);
  return out
    .slice(at, end < 0 ? undefined : end)
    .split("\n")
    .slice(1)
    .filter((l) => /^ {2}(ok|FAIL|skip)\s+\S/.test(l));
}

for (const lane of Object.keys(LANES)) {
  test(`${lane}: a creation that fails (an error, no created) is followed by no other tool call, and the lane fails`, async () => {
    const r = await runs[`${lane} create-fails`];
    assert.ok(r.lines[0]?.loaded, "the lane ran against the stand-in");
    const create = calls(r.lines).find((c) => action(c) === "create");
    assert.ok(create?.isError && !create.created, "the stand-in refused the creation");
    const made = calls(r.lines).filter((c) => !harmless(c) && c !== create);
    assert.deepEqual(made.map(shown), [], `tool calls after the failed creation:\n${tail(r.out)}`);
    assert.equal(r.ownerChanged, false, "the owner's open project is untouched");
    assert.deepEqual(stepsAfterStop(r.out), [], "the lane stopped at once");
    assert.notEqual(r.code, 0, "the lane fails");
  });

  test(`${lane}: a run whose project is not the app's current one makes no tool call, and the lane fails`, async () => {
    const r = await runs[`${lane} not-current`];
    const create = calls(r.lines).find((c) => action(c) === "create");
    assert.ok(create?.created, "the stand-in answered a new project, and stayed on the owner's");
    const made = calls(r.lines).filter((c) => !harmless(c) && c !== create);
    assert.deepEqual(made.map(shown), [], `tool calls on a project not the run's:\n${tail(r.out)}`);
    assert.equal(r.ownerChanged, false, "the owner's open project is untouched");
    assert.deepEqual(stepsAfterStop(r.out), [], "the lane stopped at once");
    assert.notEqual(r.code, 0, "the lane fails");
  });

  test(`${lane}: when the app's current project changes during the run, no tool call follows, and the lane fails`, async () => {
    const r = await runs[`${lane} switches`];
    const at = r.lines.findIndex((l) => l.switched);
    assert.ok(at > 0, "the stand-in went back to the owner's project during the run");
    const made = calls(r.lines.slice(at + 1)).filter((c) => !harmless(c));
    assert.deepEqual(made.map(shown), [], `tool calls after the switch:\n${tail(r.out)}`);
    assert.equal(r.ownerChanged, false, "the owner's open project is untouched");
    assert.deepEqual(stepsAfterStop(r.out), [], "the lane stopped at once");
    assert.notEqual(r.code, 0, "the lane fails");
  });

  test(`${lane}: every tool call after the creation comes right after the app said the run's project is current`, async () => {
    const r = await runs[`${lane} clean`];
    const all = calls(r.lines);
    const at = all.findIndex((c) => action(c) === "create");
    const own = all[at]?.created;
    assert.ok(own, "the stand-in made the run's project");
    const later = all.slice(at + 1);
    const unchecked = later.filter((c, i) => {
      if (harmless(c)) return false;
      const before = i ? later[i - 1] : all[at];
      return !(action(before) === "current" && before.answer === own);
    });
    assert.deepEqual(unchecked.map(shown), [], `calls made without the check:\n${tail(r.out)}`);
    assert.deepEqual(
      later.filter((c) => c.ranOn && c.ranOn !== own).map(shown),
      [],
      "every call ran on the run's project",
    );
    // The whole lane was walked, not a prefix of it: the last tools it drives were reached.
    const names = new Set(later.map((c) => c.name));
    for (const last of lane === "alltools"
      ? ["export", "pack_project", "web_search", "get_page_image"]
      : ["export", "manage_exports"])
      assert.ok(names.has(last), `${last} was reached:\n${tail(r.out)}`);
    assert.deepEqual(
      all.filter((c) => PAID.has(c.name)).map(shown),
      [],
      "no paid tool is ever called",
    );
    assert.deepEqual(
      r.lines.filter((l) => l.refused).map((l) => l.refused),
      [],
      "the lane fetched nothing but the MCP port",
    );
    assert.equal(r.ownerChanged, false, "the owner's open project is untouched");
  });
}

// ---- a lane sends its requests only to its own app (art-daddy/artdaddy#134, round 3) ----

for (const lane of Object.keys(LANES)) {
  const witness = (tag, about, stopAt) =>
    test(`${lane}: ${about}: no request reaches the installed app, nothing of it changes, and the lane fails`, async () => {
      const r = await runs[`${lane} webdriver ${tag}`];
      assert.ok(
        r.lines.some((l) => l.started),
        `the lane started the stand-in's QA app:\n${tail(r.out)}`,
      );
      assert.deepEqual(
        requestsTo(r.lines, "installed").map(shownRequest),
        [],
        `requests that reached the installed app:\n${tail(r.out)}`,
      );
      assert.equal(r.installedChanged, false, "the installed app's projects folder is untouched");
      assert.equal(
        r.ownerChanged,
        false,
        "the owner's project in the test builds' folder is untouched",
      );
      assert.match(r.out, stopAt, "the lane says where it stopped and why");
      assert.notEqual(r.code, 0, "the lane fails");
    });
  witness(
    "installed-from-start",
    "the installed app holds the MCP port once the lane's app is up",
    /STOP before binding to the app: port 19787 is held by pid 5151 .*not by the (app|build) this lane started/,
  );
  // The confirmation of round 2's witness: checked once, the lane went on to send initialize, tools/list and
  // manage_project create to whatever held the port, and the project was made in the installed app's folder.
  witness(
    "handover-after-check",
    "the lane's app gives up the MCP port right after the lane checked who holds it, and the installed app takes it",
    /STOP before (binding to the app|ping): (the app this lane started \(pid 4242\) exited|port 19787 is now held by pid 5151, not by the app this run is bound to \(pid 4242\))/,
  );
  witness(
    "handover-mid-run",
    "the lane's app gives up the MCP port after the run's first edit, and the installed app takes it",
    /STOP before manage_project\/current: (the app this lane started \(pid 4242\) exited|port 19787 is now held by pid 5151)/,
  );
  // The confirmation of round 3's witness: the installed app took the port with the QA app's own pid, the pid check
  // passed, every answer renewed the link, and 125 requests (create, settings, rename, export) reached the installed app.
  witness(
    "reused-pid-after-check",
    "the lane's app exits right after the lane checked who holds the MCP port, and the installed app takes it with the same pid",
    /STOP before (binding to the app|ping): the app this lane started \(pid 4242\) exited/,
  );
  witness(
    "reused-pid-mid-run",
    "the lane's app exits after the run's first edit, and the installed app takes the MCP port with the same pid",
    /STOP before manage_project\/current: the app this lane started \(pid 4242\) exited/,
  );

  test(`${lane}: a debugging port held by a program the lane's app did not start: the page is not driven, no MCP request is sent, and the lane fails`, async () => {
    const r = await runs[`${lane} webdriver foreign-debugging-port`];
    assert.ok(
      r.lines.some((l) => l.started),
      `the lane started the stand-in's QA app:\n${tail(r.out)}`,
    );
    assert.deepEqual(
      r.lines.filter((l) => l.exec).length,
      0,
      `scripts the lane ran in a page:\n${tail(r.out)}`,
    );
    assert.deepEqual(
      [...requestsTo(r.lines, "qa"), ...requestsTo(r.lines, "installed")].map(shownRequest),
      [],
      `MCP requests sent:\n${tail(r.out)}`,
    );
    assert.match(
      r.out,
      /not by the web view of the app this lane started \(pid 4242\): its page is not driven/,
    );
    assert.ok(
      r.lines.some((l) => l.exited),
      "the app the lane started was ended",
    );
    assert.notEqual(r.code, 0, "the lane fails");
  });

  test(`${lane}: started by the lane, every request goes to the app it started, each after reading that it still holds the MCP port`, async () => {
    const r = await runs[`${lane} webdriver keeps-port`];
    const toQa = requestsTo(r.lines, "qa");
    assert.deepEqual(
      requestsTo(r.lines, "installed").map(shownRequest),
      [],
      `requests that reached the installed app:\n${tail(r.out)}`,
    );
    const names = new Set(toQa.map((l) => l.name));
    for (const last of lane === "alltools"
      ? ["export", "pack_project", "web_search", "get_page_image"]
      : ["export", "manage_exports"])
      assert.ok(names.has(last), `${last} was reached:\n${tail(r.out)}`);
    const binding = r.report?.binding;
    assert.equal(binding?.mode, "started", `the report names the binding:\n${tail(r.out)}`);
    assert.equal(binding.bound?.pid, 4242, "bound to the app the lane started");
    assert.equal(binding.stopped, null, "the link never stopped");
    assert.equal(
      binding.checked,
      toQa.length,
      "every request the app received was sent after the check",
    );
    assert.ok(binding.identityChecks >= 1, "the holder's program and ancestry were read");
    assert.ok(
      r.lines.some((l) => l.app === "qa" && l.removed),
      "the run's project was removed through the app it started",
    );
    assert.equal(r.installedChanged, false, "the installed app's projects folder is untouched");
    assert.equal(
      r.ownerChanged,
      false,
      "the owner's project in the test builds' folder is untouched",
    );
  });
}
