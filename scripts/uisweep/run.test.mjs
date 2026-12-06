// The sweep's start leaves every project it did not make where it was.
//
// It used to begin by deleting every `uisweep_*` folder in the projects folder, which the owner's app shares: a project
// of his whose id starts that way, or another run's fixture, went with it, and its entry stayed in his project list
// pointing at nothing (art-daddy/artdaddy#136, review finding 1). A run now removes only the projects it recorded making,
// through the app (e2e/desktop/uisweep/run.mjs). This starts the real sweep against a scratch data folder that already
// holds such projects, with no app to reach, and checks that the sweep got as far as looking for the app's page and
// that every folder and the list are byte for byte what they were.
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const ROOT = path.resolve(import.meta.dirname, "..", "..");
const SWEEP = path.join(ROOT, "scripts", "uisweep", "run.mjs");
const DATA_FOLDER = JSON.parse(readFileSync(path.join(ROOT, "src", "brand.json"), "utf8")).identity
  .dataFolder;

/** The app's data folder for a user whose profile folders all point at `base` (e2e/desktop/webdriver.mjs, projectsRoot). */
const dataRoot = (base) =>
  process.platform === "darwin"
    ? path.join(base, "Library", "Application Support", DATA_FOLDER)
    : path.join(base, DATA_FOLDER);

/** Every file under `top`, with its bytes, so "untouched" can be checked exactly. */
function files(top, dir = top, out = {}) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) files(top, p, out);
    else out[path.relative(top, p).split(path.sep).join("/")] = readFileSync(p, "utf8");
  }
  return out;
}

/** A debugging port with no app behind it: it answers the page list with no page, and records who asked. */
async function noApp() {
  const asked = [];
  const server = http.createServer((req, res) => {
    asked.push(`${req.method} ${req.url}`);
    res.writeHead(200, { "content-type": "application/json" });
    res.end("[]");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { port: server.address().port, asked, close: () => server.close() };
}

function sweep(env) {
  // Node 20 has no global WebSocket without the flag (scripts/cdp.mjs); 22 and later have it.
  const flags =
    Number(process.versions.node.split(".")[0]) < 22 ? ["--experimental-websocket"] : [];
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [...flags, SWEEP], {
      cwd: ROOT,
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    child.stdout.on("data", (c) => (out += c));
    child.stderr.on("data", (c) => (out += c));
    const timer = setTimeout(() => child.kill(), 50_000);
    child.on("close", (status) => {
      clearTimeout(timer);
      resolve({ status, out });
    });
  });
}

let cleanup = [];
afterEach(() => {
  for (const step of cleanup.reverse()) step();
  cleanup = [];
});

describe("the sweep's start", () => {
  it("leaves every project that was there, its folder and its list entry, even one named like the sweep's own", async () => {
    const base = path.join(ROOT, "reports", "uisweep", `start-test-${process.pid}-${Date.now()}`);
    cleanup.push(() => rmSync(base, { recursive: true, force: true }));
    const data = dataRoot(base);
    const projects = [
      // someone's own project whose id happens to start like the sweep's fixture
      { id: "uisweep_owner_123abc", name: "uisweep owner" },
      // an earlier run's fixture: that run's to remove, not this one's
      { id: "uisweep_2026_12_05t10_00_00_abcdef", name: "uisweep-2026-12-05T10-00-00" },
      // another lane's throwaway project
      { id: "sweep_otherlane_0a1b2c", name: "sweep-otherlane" },
    ];
    for (const p of projects) {
      const dir = path.join(data, "projects", p.id, "internals");
      mkdirSync(dir, { recursive: true });
      writeFileSync(path.join(dir, "project.json"), JSON.stringify({ id: p.id, name: p.name }));
    }
    writeFileSync(
      path.join(data, "projects.json"),
      JSON.stringify(
        {
          version: 1,
          activeProjectId: projects[0].id,
          projects: projects.map((p) => ({
            ...p,
            path: path.join(data, "projects", p.id),
            lastOpenedAt: "2026-12-05T10:00:00.000Z",
          })),
        },
        null,
        2,
      ),
    );
    const before = files(data);
    const registryWritten = statSync(path.join(data, "projects.json")).mtimeMs;

    const app = await noApp();
    cleanup.push(() => app.close());
    const run = await sweep({
      APPDATA: base,
      HOME: base,
      XDG_DATA_HOME: base,
      CDP_PORT: String(app.port),
    });

    // It got as far as looking for the app's page (and stopped there, with nothing to drive).
    expect(app.asked).toContain("GET /json");
    expect(run.status, run.out).toBe(1);
    // Every project folder, every file in it and the list are exactly as they were.
    expect(files(data)).toEqual(before);
    expect(statSync(path.join(data, "projects.json")).mtimeMs).toBe(registryWritten);
  }, 60_000);
});
