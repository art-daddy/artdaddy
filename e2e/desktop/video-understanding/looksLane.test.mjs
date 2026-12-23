// The looks lanes' process probe (looksProbe.ps1 writes probe.jsonl, startProbe in looksLane.mjs reads it) while both run
// at once, as they do in a lane (art-daddy/backlog#859): one EBUSY on a read ended looksMedia's export scenario, and a
// line the probe wrote while the lane read was lost. A lane fails for what the app did, never for its own race.
// No app is needed: the processes the probe watches are copies of this Node, named as the app's sidecars are.
//
//   node --test e2e/desktop/video-understanding/looksLane.test.mjs
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  closeSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

import * as lane from "./looksLane.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..", "..", "..");
const windowsOnly = { skip: process.platform !== "win32" && "the probe is PowerShell" };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

mkdirSync(path.join(root, "reports", "unit"), { recursive: true });
const scratch = mkdtempSync(path.join(root, "reports", "unit", "looks-probe-"));
after(() => rmSync(scratch, { recursive: true, force: true }));
let n = 0;
const fresh = (name) => {
  const dir = path.join(scratch, String(++n));
  mkdirSync(dir);
  return path.join(dir, name);
};

const SEEN = '{"ev":"seen","t":1000,"pid":4242,"ppid":1,"name":"artdaddy-ffmpeg.exe","cmd":"x"}';
const GONE = '{"ev":"gone","t":2000,"pid":4242}';

/** Another process holding `file` the way PowerShell's Add-Content does: open for writing, sharing nothing, for `ms`.
 *  Resolves once the file is held. */
function holdFile(file, ms) {
  const ps = `$f = [IO.File]::Open('${file.replace(/'/g, "''")}', 'Open', 'ReadWrite', 'None'); [Console]::Out.WriteLine('held'); [Console]::Out.Flush(); Start-Sleep -Milliseconds ${ms}; $f.Dispose()`;
  const child = spawn("powershell", ["-NoProfile", "-Command", ps], { windowsHide: true });
  const done = new Promise((r) => child.on("exit", r));
  return new Promise((resolve, reject) => {
    child.stdout.on("data", (d) => String(d).includes("held") && resolve({ done }));
    child.on("exit", (code) =>
      reject(new Error(`the holder ended (${code}) before it held ${file}`)),
    );
  });
}

test("a read that meets EBUSY twice, then the file, returns the file", async () => {
  let calls = 0;
  const read = () => {
    calls += 1;
    if (calls <= 2)
      throw Object.assign(new Error("EBUSY: resource busy or locked"), { code: "EBUSY" });
    return "whole";
  };
  assert.equal(await lane.readShared("probe.jsonl", { ms: 2_000, every: 5, read }), "whole");
  assert.equal(calls, 3);
});

test("a file held longer than the bound ends with a message that names it, the wait and the cause", async () => {
  const read = () => {
    throw Object.assign(new Error("EPERM: operation not permitted"), { code: "EPERM" });
  };
  await assert.rejects(
    lane.readShared("C:\\run\\probe.jsonl", { ms: 120, every: 20, read }),
    (e) => {
      assert.match(e.message, /C:\\run\\probe\.jsonl/);
      assert.match(e.message, /120 ms/);
      assert.match(e.message, /EPERM/);
      assert.equal(e.cause?.code, "EPERM");
      return true;
    },
  );
});

test(
  "the probe read while another process holds its file waits for it and gets every process",
  windowsOnly,
  async () => {
    const out = fresh("probe.jsonl");
    writeFileSync(out, `${SEEN}\n${GONE}\n`);
    // The probe itself stops at once: this test is about the read.
    writeFileSync(`${out}.stop`, "stop");
    const held = await holdFile(out, 700);
    const probe = lane.startProbe(process.pid, out);
    try {
      const procs = await probe.procs();
      assert.deepEqual(
        procs.map((p) => ({ pid: p.pid, gone: p.gone })),
        [{ pid: 4242, gone: 2000 }],
      );
    } finally {
      probe.stop();
      await held.done;
    }
  },
);

test(
  "a probe file held past the read's bound ends the read with a clear message, not a bare EBUSY",
  windowsOnly,
  async () => {
    const out = fresh("probe.jsonl");
    writeFileSync(out, `${SEEN}\n`);
    writeFileSync(`${out}.stop`, "stop");
    const held = await holdFile(out, 2_500);
    const probe = lane.startProbe(process.pid, out, { readWaitMs: 300 });
    try {
      const t0 = Date.now();
      await assert.rejects(
        Promise.resolve().then(() => probe.procs()),
        (e) => {
          assert.match(e.message, /probe\.jsonl/);
          assert.match(e.message, /300 ms/);
          return true;
        },
      );
      assert.ok(
        Date.now() - t0 < 2_000,
        "the read gave up at its bound, not when the holder let go",
      );
    } finally {
      probe.stop();
      await held.done;
    }
  },
);

test(
  "the probe writes every line while the lane holds its file open to read",
  windowsOnly,
  async () => {
    const out = fresh("probe.jsonl");
    // A process the probe counts: a child of the "app" (this Node) named as the app's sidecars are. A copy, not a link:
    // a link to the Node that runs this test could not be deleted while it runs.
    const exe = path.join(path.dirname(out), "artdaddy-qa-probe-test.exe");
    copyFileSync(process.execPath, exe);
    writeFileSync(out, "");
    // The lane's read, held open the whole time (Node opens a file sharing reads, writes and deletes).
    const fd = openSync(out, "r");
    const probe = lane.startProbe(process.pid, out);
    let child = null;
    try {
      child = spawn(exe, ["-e", "setTimeout(() => {}, 60000)"], {
        stdio: "ignore",
        windowsHide: true,
      });
      const seen = await lane.until(
        async () => (await probe.procs()).find((p) => p.pid === child.pid),
        20_000,
        100,
      );
      assert.ok(
        seen,
        "the probe wrote the sidecar's first sight while the file was open for reading",
      );
      assert.equal(seen.name, "artdaddy-qa-probe-test.exe");
      child.kill();
      const gone = await lane.until(
        async () => (await probe.procs()).find((p) => p.pid === child.pid && p.gone !== null),
        20_000,
        100,
      );
      assert.ok(gone, "the probe wrote the sidecar's end while the file was open for reading");
      probe.stop();
      const ended = await lane.until(
        async () => (await probe.lines()).some((l) => l.ev === "end"),
        20_000,
        100,
      );
      assert.ok(ended, "the probe wrote its end line while the file was open for reading");
    } finally {
      closeSync(fd);
      if (child && child.exitCode === null) child.kill();
      probe.stop();
      for (let i = 0; i < 40 && existsSync(exe); i++) {
        try {
          rmSync(exe, { force: true });
        } catch {
          await sleep(250);
        }
      }
    }
  },
);
