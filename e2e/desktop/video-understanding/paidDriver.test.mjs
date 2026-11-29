// The money door of paidDriver.mjs: the eval harness's door (driveScenario and its test, on the spend gates branch) for a
// driver that sends paid MCP tool calls. Without the owner's spend opt-in, exactly "1", a step or a call that names a paid
// tool must refuse before it reads the app, contacts anything or writes anything; with it, the door is not what stops it.
// No app and no QA server are needed: the driver is pointed at a listener here that only counts what reaches it.
//
//   node --test e2e/desktop/video-understanding/paidDriver.test.mjs
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const DRIVER = path.join(here, "paidDriver.mjs");
const PLAN = path.join(here, "paidPlan.json");
const FLAG = "ARTDADDY_SPEND_KEYS";
const REFUSAL =
  "This run calls the real model and spends credits. Run it only with the owner's approval and ARTDADDY_SPEND_KEYS=1.\n";

/** A loopback listener that answers `{}` to everything and records what reached it. */
async function listener() {
  const seen = [];
  const server = http.createServer((req, res) => {
    seen.push(`${req.method} ${req.url}`);
    res.writeHead(200, { "content-type": "application/json" });
    res.end("{}");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { seen, port: server.address().port, close: () => new Promise((r) => server.close(r)) };
}

/** Run the driver in a child process, from an empty run folder, with the flag as given (unset when undefined). */
async function driver(flag, args, { plan = PLAN } = {}) {
  const run = await mkdtemp(path.join(os.tmpdir(), "artdaddy-paid-door-"));
  const box = await listener();
  const env = { ...process.env };
  delete env[FLAG];
  if (flag !== undefined) env[FLAG] = flag;
  const child = spawn(
    process.execPath,
    [
      DRIVER,
      "--run",
      run,
      "--api",
      `http://127.0.0.1:${box.port}`,
      "--mcp-port",
      String(box.port),
      "--plan",
      plan,
      ...args,
    ],
    { env, stdio: ["ignore", "pipe", "pipe"] },
  );
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (d) => (stdout += d));
  child.stderr.on("data", (d) => (stderr += d));
  const status = await new Promise((resolve) => child.on("close", resolve));
  const written = await readdir(run);
  await box.close();
  await rm(run, { recursive: true, force: true });
  return { status, stdout, stderr, written, seen: box.seen };
}

for (const value of [undefined, "", "0", "true", "yes", " 1", "1 "]) {
  test(`a paid step refuses ${JSON.stringify(value)} before it reads, sends or writes anything`, async () => {
    const r = await driver(value, ["run", "A1"]);
    assert.equal(r.status, 2, r.stderr);
    assert.equal(r.stderr, REFUSAL, "the refusal says how to opt in, and nothing else");
    assert.deepEqual(r.seen, [], "nothing reached the QA server or the MCP port");
    assert.deepEqual(r.written, [], "nothing was written to the run folder");
  });
}

test("a step planned as free that names a paid tool refuses the same way (the 29 Nov injected-failure steps)", async () => {
  const r = await driver(undefined, ["free", "F2i"]);
  assert.equal(r.status, 2, r.stderr);
  assert.equal(r.stderr, REFUSAL);
  assert.deepEqual(r.seen, []);
  assert.deepEqual(r.written, []);
});

test("a list is refused whole: the free step before the paid one does not run either", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "artdaddy-paid-door-plan-"));
  const plan = path.join(dir, "plan.json");
  await writeFile(
    plan,
    JSON.stringify({
      steps: [
        { id: "L1", tool: "get_timeline", args: {} },
        { id: "P1", tool: "generate_image", args: { prompt: "a red apple" } },
      ],
    }),
  );
  try {
    const r = await driver("0", ["free", "L1", "P1"], { plan });
    assert.equal(r.status, 2, r.stderr);
    assert.equal(r.stderr, REFUSAL);
    assert.deepEqual(r.seen, [], "L1 would have asked the QA server first");
    assert.deepEqual(r.written, []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('with exactly "1" the door lets it through: what stops it next is the run not being set up, and nothing was sent', async () => {
  const r = await driver("1", ["run", "A1"]);
  assert.notEqual(r.status, 0);
  assert.doesNotMatch(r.stderr, /ARTDADDY_SPEND_KEYS/);
  assert.match(r.stderr, /\{M1\} is not known yet/);
  assert.deepEqual(r.seen, []);
});

test("a command that names no paid tool needs no opt-in", async () => {
  const r = await driver(undefined, ["state"]);
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.stderr, /ARTDADDY_SPEND_KEYS/);
  assert.deepEqual(r.seen, ["GET /__qa/state", "GET /usage"]);
});
