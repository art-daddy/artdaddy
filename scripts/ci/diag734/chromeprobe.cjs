// Chrome-level probe for art-daddy/backlog#734 (Chromium issue 572515601).
//
// Launches Chrome the way the real-browser lane does (Playwright 1.61.1, channel "chrome", the lane's
// --enable-unsafe-swiftshader) in several arms and has one page open many fresh TCP connections to loopback servers
// that reset every connection as soon as it is accepted (so nothing enters TIME_WAIT and the probe cannot use up the
// port space itself). Every fetch therefore needs a new connection, i.e. a new implicit bind. Counts the failures by
// Chrome's error text (net::ERR_NO_BUFFER_SPACE is the lane's failure) and records the local port of every
// connection the servers accepted: sequential without SO_RANDOMIZE_PORT, random with it.
//
//   default : Playwright's own switches only (TcpPortRandomizationWin on, as in the lane today)
//   fixed   : + --disable-features=<Playwright's list>,TcpPortRandomizationWin (the fix)
//   shadowed: + --disable-features=TcpPortRandomizationWin, then --disable-features=Translate: if Chrome keeps only
//             the LAST switch the ports stay random here, which is what a lone switch of ours would do to
//             Playwright's own list (it comes before ours)
//
//   node chromeprobe.cjs <fetches per arm> [arms comma-separated] [concurrency]
//   PLAYWRIGHT_CORE=<path to playwright-core> (default: require("playwright-core"))
//   PROBE_CHANNEL=chrome (default) | bundled (Playwright's own Chromium; headless, so its headless shell)
"use strict";

const net = require("node:net");
const http = require("node:http");
const { chromium } = require(process.env.PLAYWRIGHT_CORE || "playwright-core");

const TOTAL = Number(process.argv[2] || 20000);
const ARMS = (process.argv[3] || "default,fixed").split(",");
const CONC = Number(process.argv[4] || 24);
const CHANNEL =
  process.env.PROBE_CHANNEL === "bundled" ? undefined : process.env.PROBE_CHANNEL || "chrome";
const RST_PORTS = 16;

// Playwright 1.61.1's own --disable-features list (packages/playwright-core/src/server/chromium/chromiumSwitches.ts).
const PW_DISABLED = [
  "AvoidUnnecessaryBeforeUnloadCheckSync",
  "BoundaryEventDispatchTracksNodeRemoval",
  "DestroyProfileOnBrowserClose",
  "DialMediaRouteProvider",
  "GlobalMediaControls",
  "HttpsUpgrades",
  "LensOverlay",
  "MediaRouter",
  "PaintHolding",
  "ThirdPartyStoragePartitioning",
  "Translate",
  "AutoDeElevate",
  "RenderDocument",
  "OptimizationHints",
  "msForceBrowserSignIn",
  "msEdgeUpdateLaunchServicesPreferredVersion",
];
const ARGS = {
  default: ["--enable-unsafe-swiftshader"],
  fixed: ["--enable-unsafe-swiftshader", `--disable-features=${[...PW_DISABLED, "TcpPortRandomizationWin"].join(",")}`],
  shadowed: ["--enable-unsafe-swiftshader", "--disable-features=TcpPortRandomizationWin", "--disable-features=Translate"],
};

let seen = [];
function portStats(ports) {
  let near = 0;
  for (let i = 1; i < ports.length; i++) if (Math.abs(ports[i] - ports[i - 1]) <= 64) near++;
  let min = Infinity;
  let max = -Infinity;
  for (const p of ports) {
    if (p < min) min = p;
    if (p > max) max = p;
  }
  return {
    connections: ports.length,
    consecutive_within_64: Number((near / Math.max(1, ports.length - 1)).toFixed(3)),
    min,
    max,
    at_65535: ports.filter((p) => p === 65535).length,
  };
}

function listen(server) {
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
}

async function main() {
  const rstPorts = [];
  for (let i = 0; i < RST_PORTS; i++) {
    rstPorts.push(
      await listen(
        net.createServer((s) => {
          seen.push(s.remotePort);
          s.resetAndDestroy();
        }),
      ),
    );
  }
  const pagePort = await listen(
    http.createServer((req, res) => {
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<!doctype html><title>probe</title>");
    }),
  );
  const out = { node: process.version, platform: process.platform, total: TOTAL, conc: CONC, arms: [] };
  for (const arm of ARMS) {
    const browser = await chromium.launch({ channel: CHANNEL, args: ARGS[arm] });
    const context = await browser.newContext();
    let cmd = null;
    try {
      const v = await context.newPage();
      await v.goto("chrome://version");
      cmd = (await v.locator("#command_line").innerText()).split(/\s+/).filter((a) => a.startsWith("--disable-features"));
      await v.close();
    } catch (e) {
      cmd = `unavailable: ${e.message.slice(0, 160)}`;
    }
    const page = await context.newPage();
    const failed = {};
    let requests = 0;
    page.on("request", () => requests++);
    page.on("requestfailed", (r) => {
      const t = r.failure()?.errorText || "unknown";
      failed[t] = (failed[t] || 0) + 1;
    });
    await page.goto(`http://127.0.0.1:${pagePort}/`);
    seen = [];
    const t0 = Date.now();
    await page.evaluate(
      async ({ ports, total, conc }) => {
        let started = 0;
        async function worker() {
          while (started < total) {
            started++;
            const port = ports[(Math.random() * ports.length) | 0];
            try {
              await fetch(`http://127.0.0.1:${port}/x?${started}`, { mode: "no-cors", cache: "no-store" });
            } catch {}
          }
        }
        await Promise.all(Array.from({ length: conc }, worker));
      },
      { ports: rstPorts, total: TOTAL, conc: CONC },
    );
    const seconds = (Date.now() - t0) / 1000;
    await new Promise((r) => setTimeout(r, 500));
    const version = browser.version();
    await browser.close();
    const row = {
      arm,
      browser: version,
      args: ARGS[arm],
      chrome_version_disable_features: cmd,
      fetches: TOTAL,
      requests_seen: requests,
      failed,
      no_buffer_space: failed["net::ERR_NO_BUFFER_SPACE"] || 0,
      local_ports: portStats(seen),
      seconds,
      per_second: Math.round(TOTAL / seconds),
    };
    out.arms.push(row);
    console.error(JSON.stringify(row));
  }
  console.log(JSON.stringify(out));
  process.exit(0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
