// The sweep's start leaves every project it did not make where it was.
//
// It used to begin by deleting every `uisweep_*` folder in the projects folder, which every test build shares (the owner's
// app shared it too until art-daddy/backlog#465): another run's fixture, or a person's own dev project whose id starts that
// way, went with it, and its entry stayed in the project list pointing at nothing (art-daddy/artdaddy#136, review finding
// 1). A run now removes only the projects it recorded making, through the app (e2e/desktop/uisweep/run.mjs). This starts
// the real sweep against a scratch data folder that already holds such projects, with no app to reach, and checks that the
// sweep got as far as looking for the app's page and that every folder and the list are byte for byte what they were.
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const ROOT = path.resolve(import.meta.dirname, "..", "..");
const SWEEP = path.join(ROOT, "scripts", "uisweep", "run.mjs");
// The test builds' data folder: where the app under test, and the sweep (e2e/desktop/webdriver.mjs projectsRoot), keep
// the projects since art-daddy/backlog#465.
const DATA_FOLDER = JSON.parse(readFileSync(path.join(ROOT, "src", "brand.json"), "utf8")).identity
  .testDataFolder;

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

/** A debugging port in a process of its own, as an app's web view holds one: this test's process starts it, so it is
 *  this process's child. It answers the page list with no page, and records each request. */
async function debuggingPortInAChild() {
  const script = `
    const http = require("node:http");
    const server = http.createServer((req, res) => {
      console.log("REQ " + req.method + " " + req.url);
      res.writeHead(200, { "content-type": "application/json" });
      res.end("[]");
    });
    server.listen(0, "127.0.0.1", () => console.log("PORT " + server.address().port));`;
  const child = spawn(process.execPath, ["-e", script], { stdio: ["ignore", "pipe", "ignore"] });
  const asked = [];
  let out = "";
  const port = await new Promise((resolve, reject) => {
    child.stdout.on("data", (chunk) => {
      out += chunk;
      for (const line of out.split(/\r?\n/)) {
        if (line.startsWith("PORT ")) resolve(Number(line.slice(5)));
        if (line.startsWith("REQ ") && !asked.includes(line.slice(4))) asked.push(line.slice(4));
      }
    });
    child.on("exit", () => reject(new Error("the debugging port's process ended")));
  });
  return { port, asked, pid: child.pid, close: () => child.kill() };
}

describe("the sweep's connection", () => {
  it.skipIf(process.platform !== "win32")(
    "asks nothing of a debugging port that the app the launcher named did not start, and connects to the one it did",
    async () => {
      const base = path.join(ROOT, "reports", "uisweep", `bind-test-${process.pid}-${Date.now()}`);
      cleanup.push(() => rmSync(base, { recursive: true, force: true }));
      mkdirSync(dataRoot(base), { recursive: true });
      const home = { APPDATA: base, HOME: base, XDG_DATA_HOME: base };
      const page = await debuggingPortInAChild();
      cleanup.push(() => page.close());
      // Another app: a process that did not start the debugging port's process.
      const other = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
        stdio: "ignore",
      });
      cleanup.push(() => other.kill());

      const refused = await sweep({
        ...home,
        CDP_PORT: String(page.port),
        ARTDADDY_UISWEEP_APP_PID: String(other.pid),
      });
      // Whatever the port's process was asked has reached this process by now.
      await new Promise((resolve) => setTimeout(resolve, 1000));
      expect(page.asked, refused.out).toEqual([]);
      expect(refused.status, refused.out).toBe(1);
      expect(refused.out).toMatch(/not by the web view of the app this run started/);

      // The process that started it, named as the app: the sweep goes on to ask it for its page.
      const bound = await sweep({
        ...home,
        CDP_PORT: String(page.port),
        ARTDADDY_UISWEEP_APP_PID: String(process.pid),
      });
      for (let i = 0; i < 30 && !page.asked.includes("GET /json"); i += 1)
        await new Promise((resolve) => setTimeout(resolve, 100));
      expect(page.asked, bound.out).toContain("GET /json");
      expect(bound.status, bound.out).toBe(1);
    },
    60_000,
  );
});
