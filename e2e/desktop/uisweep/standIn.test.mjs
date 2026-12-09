// The stand-in's start, without an app: the launcher's app may only ever talk to the stand-in it started
// (e2e/desktop/uisweep/standIn.mjs; art-daddy/artdaddy#136, review finding 5 and the confirmation of round 2).
//
//   node --test e2e/desktop/uisweep/standIn.test.mjs
//
// Round 1 took any HTTP answer on the port as the stand-in being up; when another program held the port the spawned
// stand-in died unseen and the app was started against the other program (which could answer the app's saved sign-in
// with a 401 and clear it: art-daddy/backlog#442). Round 2 noticed a stand-in that stopped after it was up only when the
// run ended. Windows only: the port's holders come from the OS's own table, as the launcher reads them.
import assert from "node:assert/strict";
import http from "node:http";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { portListeners, startStandIn } from "./standIn.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const windowsOnly = {
  skip: process.platform !== "win32" && "the port's holders are read on Windows",
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Another program answering on a port: any HTTP answer, and a record of what reached it. */
async function anotherProgram(host = "127.0.0.1", port = 0) {
  const seen = [];
  const server = http.createServer((req, res) => {
    seen.push(`${req.method} ${req.url}`);
    res.writeHead(200, { "content-type": "application/json" });
    res.end('{"another":"program"}');
  });
  await new Promise((resolve) => server.listen(port, host, resolve));
  return {
    port: server.address().port,
    seen,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

async function freePort() {
  const p = await anotherProgram();
  await p.close();
  return p.port;
}

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

test(
  "with another program answering on the port, it refuses before it starts anything",
  windowsOnly,
  async () => {
    const other = await anotherProgram();
    try {
      await assert.rejects(
        startStandIn({ root, port: other.port }),
        new RegExp(`port ${other.port} is already held by pid ${process.pid}.*Nothing was started`),
      );
      assert.deepEqual(other.seen, [], "nothing was sent to the other program");
    } finally {
      await other.close();
    }
  },
);

test(
  "when another program takes the port after the check, the stand-in's own failure is a refusal",
  windowsOnly,
  async () => {
    // The other program binds every address; the check before the start is told the port is free, as in a race. The
    // stand-in then cannot have the port to itself: either it dies on it (EADDRINUSE) or it shares it, and both refuse.
    const other = await anotherProgram("0.0.0.0");
    let calls = 0;
    const raced = (port) => (calls++ === 0 ? [] : portListeners(port));
    try {
      await assert.rejects(
        startStandIn({ root, port: other.port, listeners: raced }),
        /exited \(1\) before it was listening: .*EADDRINUSE|not by the stand-in alone/,
      );
      assert.ok(
        !other.seen.some((r) => r.startsWith("GET /qa-launcher-probe/")),
        "no probe reached it",
      );
    } finally {
      await other.close();
    }
  },
);

test(
  "no word from the stand-in in time is a refusal, and the stand-in is ended",
  windowsOnly,
  async () => {
    const port = await freePort();
    const error = await startStandIn({ root, port, readyMs: 1 }).then(
      () => null,
      (e) => e,
    );
    assert.match(String(error?.message), /did not say it was listening within 1 ms/);
    const pid = Number(/pid (\d+)/.exec(error.message)[1]);
    for (let i = 0; i < 50 && alive(pid); i += 1) await sleep(100);
    assert.equal(alive(pid), false, `the stand-in ${pid} was left running`);
    assert.deepEqual(portListeners(port), []);
  },
);

test(
  "the stand-in it starts is the one that answers, alone on its port, until it is closed",
  windowsOnly,
  async () => {
    const port = await freePort();
    const standIn = await startStandIn({ root, port });
    try {
      assert.deepEqual(portListeners(port), [standIn.pid]);
      const answer = await fetch(`${standIn.url}/auth/desktop/refresh`, {
        method: "POST",
        body: "{}",
      });
      assert.equal(answer.status, 503, "a sign-in route is never answered 401 or with tokens");
      for (
        let i = 0;
        i < 50 && !standIn.lines().some((l) => l.includes(" /auth/desktop/refresh "));
        i += 1
      )
        await sleep(20);
      assert.ok(standIn.lines().some((l) => / POST \/auth\/desktop\/refresh 503$/.test(l)));
      assert.ok(standIn.lines().some((l) => / GET \/qa-launcher-probe\/[0-9a-f]{12} 503$/.test(l)));
      assert.equal(standIn.ended(), null);
    } finally {
      standIn.close();
    }
    for (let i = 0; i < 50 && portListeners(port).length; i += 1) await sleep(100);
    assert.deepEqual(portListeners(port), []);
  },
);

test(
  "once it is up, a stop of the stand-in is reported at once; closing it is not a stop",
  windowsOnly,
  async () => {
    const stops = [];
    const standIn = await startStandIn({
      root,
      port: await freePort(),
      onEnded: (how) => stops.push(how),
    });
    // It ends the way a crash ends it: nothing in the launcher asked it to.
    process.kill(standIn.pid);
    for (let i = 0; i < 50 && !stops.length; i += 1) await sleep(100);
    assert.equal(stops.length, 1, "the stand-in stopped and the launcher was not told");
    assert.notEqual(standIn.ended(), null);

    const closed = await startStandIn({
      root,
      port: await freePort(),
      onEnded: (how) => stops.push(`closed: ${how}`),
    });
    closed.close();
    for (let i = 0; i < 50 && alive(closed.pid); i += 1) await sleep(100);
    await sleep(300);
    assert.equal(alive(closed.pid), false, `the stand-in ${closed.pid} was left running`);
    assert.equal(stops.length, 1, `closing it was reported as a stop: ${stops.join(", ")}`);
  },
);
