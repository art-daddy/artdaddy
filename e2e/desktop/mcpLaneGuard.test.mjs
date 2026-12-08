// The MCP lanes never let a tool call reach a project that is not the run's own (art-daddy/backlog#460): each lane runs,
// attached, against a stand-in for the app (mcpLaneFakeApp.mjs, loaded with --import), with its data folder, Downloads
// and home in a folder of the test's own, where the owner's project is the one open when the run starts. The stand-in
// runs every tool on its current project, as the app does, and notes it there, so the owner's project folder shows
// whether a call reached it. No app, no port, no network, nothing of the owner's is read or written.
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

/** Run a lane against the stand-in playing `play`, in a home of its own where the owner's project is open. */
function runLane(lane, play, extra = {}) {
  const home = path.join(BASE, `${lane}-${play}`);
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
  const ownerBefore = digest(ownerDir);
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
      if (
        report &&
        path.resolve(report).startsWith(path.join(ROOT, "reports", "qa", "mcp") + path.sep)
      )
        leftovers.push(path.dirname(report));
      const lines = existsSync(log)
        ? readFileSync(log, "utf8")
            .split("\n")
            .filter(Boolean)
            .map((l) => JSON.parse(l))
        : [];
      resolve({ code, out, lines, ownerChanged: digest(ownerDir) !== ownerBefore });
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
