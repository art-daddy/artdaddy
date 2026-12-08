// The stand-in service the lane's app talks to, started so that the app can only ever reach THIS process.
//
// The app sends every request to http://127.0.0.1:<port>, with whatever saved sign-in it has: its own since
// art-daddy/backlog#442 (a QA build keeps its own), the installed app's from a build made before that. A server that
// answered a sign-in route with 401 would clear it. Round 1 took the stand-in as up as soon as anything answered on the
// port, so when another program held the port the spawned stand-in died on it unseen and the app was launched against the
// other program (art-daddy/artdaddy#136, review finding 5). Here the stand-in is up only when:
//   - nothing listens on the port before it is started;
//   - the child itself prints its line "QA stand-in service on <url>" (scripts/qa/standInServer.mjs prints it once it is
//     listening);
//   - it is then the only process listening on the port, on any address;
//   - a request with a fresh nonce sent to the url shows up in the child's own request lines, and the child is still
//     running when the start returns.
// Its start error, its exit or no line in time is a refusal, before any app starts, and the child is ended. Once it is up,
// its stop is reported at once to `onEnded` (the confirmation of round 2: a stand-in that stopped after it was up was
// noticed only when the run ended, after the app had run without it); closing it is not a stop.
import { randomBytes } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import http from "node:http";
import path from "node:path";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** One GET on a connection of its own, closed after the answer (nothing is left in a shared keep-alive pool). */
function getOnce(url) {
  return new Promise((resolve) => {
    const req = http.request(url, { method: "GET", agent: false, timeout: 5000 }, (res) => {
      res.resume();
      res.on("end", () => resolve(res.statusCode));
    });
    req.on("timeout", () => req.destroy());
    req.on("error", () => resolve(null));
    req.end();
  });
}

/** The processes listening on a TCP port, on any local address (IPv4 and IPv6), from the OS's own table (Windows,
 *  `netstat -ano`; a listening socket is the one whose foreign port is 0, whatever language the state is printed in). */
export function portListeners(port) {
  const out =
    spawnSync("netstat", ["-ano"], {
      encoding: "utf8",
      windowsHide: true,
      maxBuffer: 64 * 1024 * 1024,
    }).stdout ?? "";
  const pids = new Set();
  for (const line of out.split(/\r?\n/)) {
    const m = /^\s*TCP\s+\S*:(\d+)\s+\S*:(\d+)\s+\S+\s+(\d+)\s*$/i.exec(line);
    if (m && Number(m[1]) === Number(port) && m[2] === "0" && Number(m[3]) > 0)
      pids.add(Number(m[3]));
  }
  return [...pids].sort((a, b) => a - b);
}

/** Start the stand-in and prove it is the one answering on `port`; throws (having ended it) otherwise. Once it is up,
 *  `onEnded(how)` is told at once if it stops (its exit code or signal); `close()` is not a stop. */
export async function startStandIn({
  root,
  port,
  log = null,
  readyMs = 15_000,
  script = path.join(root, "scripts", "qa", "standInServer.mjs"),
  listeners = portListeners,
  describe = () => "",
  onEnded = () => {},
}) {
  const url = `http://127.0.0.1:${port}`;
  const named = (pids) =>
    pids.map((p) => `pid ${p}${describe(p) ? ` (${describe(p)})` : ""}`).join(", ");
  const before = listeners(port);
  if (before.length)
    throw new Error(
      `port ${port} is already held by ${named(before)}: another program answers there, and the app must only ever ` +
        `reach this run's stand-in. Nothing was started.`,
    );

  const child = spawn(
    process.execPath,
    [script, "--port", String(port), ...(log ? ["--log", log] : [])],
    { cwd: root, stdio: ["ignore", "pipe", "pipe"], windowsHide: true },
  );
  const lines = [];
  let partial = "";
  let errors = "";
  let ended = null;
  // `up` once the start has proven it and returned; `closing` once the launcher ends it on purpose.
  let up = false;
  let closing = false;
  child.on("exit", (code, signal) => {
    ended = signal ?? code;
    if (up && !closing) onEnded(ended);
  });
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    const parts = (partial + chunk).split(/\r?\n/);
    partial = parts.pop();
    lines.push(...parts);
  });
  child.stderr.on("data", (chunk) => (errors += chunk));
  const READY = `QA stand-in service on ${url}`;
  const ready = new Promise((resolve, reject) => {
    let timer = null;
    let check = null;
    const settle = (error) => {
      clearTimeout(timer);
      clearInterval(check);
      if (error) reject(error);
      else resolve();
    };
    timer = setTimeout(
      () =>
        settle(
          new Error(
            `the stand-in (pid ${child.pid}) did not say it was listening within ${readyMs} ms`,
          ),
        ),
      readyMs,
    );
    check = setInterval(() => {
      if (lines.some((l) => l.trim() === READY)) settle(null);
    }, 20);
    child.on("error", (e) => settle(new Error(`the stand-in could not be started: ${e.message}`)));
    child.on("exit", (code, signal) => {
      ended = signal ?? code;
      const why = errors
        .split(/\r?\n/)
        .find((l) => /EADDRINUSE|EACCES|Error/.test(l))
        ?.trim();
      settle(
        new Error(`the stand-in exited (${ended}) before it was listening${why ? `: ${why}` : ""}`),
      );
    });
  });

  const end = () => {
    closing = true;
    if (child.exitCode === null && child.signalCode === null) child.kill();
  };
  try {
    await ready;
    const holders = listeners(port);
    if (holders.length !== 1 || holders[0] !== child.pid)
      throw new Error(
        `port ${port} is held by ${named(holders) || "nobody"}, not by the stand-in alone (pid ${child.pid})`,
      );
    const nonce = randomBytes(6).toString("hex");
    const probe = `/qa-launcher-probe/${nonce}`;
    await getOnce(`${url}${probe}`);
    let seen = false;
    for (let i = 0; i < 50 && !seen; i += 1) {
      seen = lines.some((l) => l.includes(` ${probe} `));
      if (!seen) await sleep(20);
    }
    if (!seen)
      throw new Error(`a request to ${url}${probe} never reached the stand-in (pid ${child.pid})`);
    // Nothing is awaited from here to the return: a stop before this line is a refusal, one after it goes to onEnded.
    if (ended !== null)
      throw new Error(
        `the stand-in (pid ${child.pid}) stopped (${ended}) while it was being proven`,
      );
    up = true;
  } catch (e) {
    end();
    throw e;
  }
  return {
    url,
    pid: child.pid,
    /** The stand-in's own output: its line, then one per request (method, path, status). */
    lines: () => [...lines],
    /** How it ended (exit code or signal) if it has, else null: read it before close(). */
    ended: () => ended,
    close: end,
  };
}
