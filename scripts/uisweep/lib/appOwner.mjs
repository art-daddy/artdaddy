// Whose page the launcher and the sweep drive: only the app the launcher started (art-daddy/artdaddy#136, the
// confirmations of rounds 2 and 3: "CDP is not bound to the process the launcher started"; "the launcher's first requests
// come before the PID check").
//
// A CDP client takes the first page of whatever answers on the debugging port. If that is another program's web view
// (another run's app on the same port, an app that went away and a new one that took its port), the sweep's clicks and
// keys and the launcher's removal and File > Exit would all land in it. The app's debugging port is held by its WebView2
// browser process, which the app itself starts. So every CDP connection the launcher (e2e/desktop/mcp/app.mjs App) and
// the sweep (lib/driver.mjs open) make to the app is made here, by connectOwnPage: before its first request (the page
// list) and before each retry, the one process listening on the port must be a child of the app's process, read from the
// OS's own tables (netstat for the listener, Win32_Process for its parent); while nothing listens yet it waits, and
// anything else listening there stops it at once, with nothing sent. The page it is given must be on that same port, and
// the connection is checked again once it is open, before it is handed back: no command is sent on a connection that
// was not proven to be the app's.
import { spawnSync } from "node:child_process";

import { connect } from "../../cdp.mjs";
import { portListeners } from "../../../e2e/desktop/uisweep/standIn.mjs";

/** The launcher names the app whose page the sweep may drive (its pid); with none (a run by hand), nothing is checked. */
export const APP_PID_ENV = "ARTDADDY_UISWEEP_APP_PID";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** The debugging port is not the app's: nothing was or is sent to it, and trying again does not help. */
export class NotTheAppsPort extends Error {
  constructor(message) {
    super(message);
    this.name = "NotTheAppsPort";
  }
}

/** A process's parent and image name, from Win32_Process; null when it is gone or cannot be read. */
export function processParent(pid) {
  const r = spawnSync(
    "powershell",
    [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      `Get-CimInstance Win32_Process -Filter "ProcessId=${Number(pid)}" | ForEach-Object { [pscustomobject]@{ parent = [int]$_.ParentProcessId; name = [string]$_.Name } } | ConvertTo-Json -Compress`,
    ],
    { encoding: "utf8", windowsHide: true },
  );
  try {
    const found = JSON.parse(r.stdout.trim() || "null");
    return found && Number.isInteger(found.parent) ? found : null;
  } catch {
    return null;
  }
}

const appPidOf = (appPid) => {
  const app = Number(appPid);
  if (!Number.isInteger(app) || app <= 0)
    throw new NotTheAppsPort(`no app process to bind to (${appPid}): nothing is sent`);
  return app;
};

/** Who holds the debugging port: "app" when its one listener is a child of the app's process, "nobody" when nothing
 *  listens there; anything else throws NotTheAppsPort. */
export function portOwner(
  port,
  appPid,
  { listeners = portListeners, parentOf = processParent } = {},
) {
  const app = appPidOf(appPid);
  const pids = listeners(Number(port));
  if (!pids.length) return "nobody";
  if (pids.length > 1)
    throw new NotTheAppsPort(
      `the debugging port ${port} is held by pids ${pids.join(", ")}, not by the web view of the app this run started (pid ${app}) alone: nothing is sent to it`,
    );
  const owner = parentOf(pids[0]);
  if (owner?.parent !== app)
    throw new NotTheAppsPort(
      `the debugging port ${port} is held by pid ${pids[0]} (${owner?.name ?? "unknown"}, started by ${owner?.parent ?? "unknown"}), not by the web view of the app this run started (pid ${app}): nothing is sent to it`,
    );
  return "app";
}

/** Throws unless the one process listening on `port` was started by the process `appPid`; returns the listener's pid. */
export function assertAppOwnsPort(port, appPid, deps = {}) {
  const { listeners = portListeners } = deps;
  if (portOwner(port, appPid, deps) !== "app")
    throw new NotTheAppsPort(
      `the debugging port ${port} is held by nobody, not by the web view of the app this run started (pid ${appPid}): nothing is sent to it`,
    );
  return listeners(Number(port))[0];
}

/** The page list of the debugging port, asked once (no redirect followed). */
async function pageList(port) {
  const res = await fetch(`http://127.0.0.1:${port}/json`, {
    redirect: "error",
    signal: AbortSignal.timeout(5000),
  });
  return res.json();
}

/** A CDP connection (scripts/cdp.mjs connect: `{ send, close }`) to the page of the app `appPid` on `port`, made as the
 *  header says; `onEvent` gets the connection's events. Throws NotTheAppsPort when another process holds the port (or
 *  shares it, or the page it lists is elsewhere), having sent nothing; waits up to `ms` while nothing listens yet or the
 *  page does not answer; `gone()` ends the wait when the app has exited. */
export async function connectOwnPage({
  port,
  appPid,
  ms = 30_000,
  gone = () => false,
  onEvent,
  listeners = portListeners,
  parentOf = processParent,
  pages = pageList,
  open = connect,
}) {
  const app = appPidOf(appPid);
  const owned = () => portOwner(port, app, { listeners, parentOf });
  const end = Date.now() + ms;
  let last = null;
  for (;;) {
    if (gone()) throw new Error("the app exited before its page could be reached");
    if (owned() === "app") {
      let cdp = null;
      try {
        const page = [await pages(port)].flat().find((t) => t?.type === "page");
        if (!page) throw new Error(`no page target on CDP port ${port}`);
        const ws = new URL(String(page.webSocketDebuggerUrl));
        if (!["127.0.0.1", "localhost"].includes(ws.hostname) || Number(ws.port) !== Number(port))
          throw new NotTheAppsPort(
            `the app's page list on port ${port} points at ${ws.host}, not at its own port: nothing is sent there`,
          );
        cdp = await open(ws.href, onEvent);
        // Checked again before the connection is handed back: nothing is sent on it unless the port is still the app's.
        if (owned() === "app") return cdp;
        cdp.close();
        cdp = null;
        last = new Error(
          `the debugging port ${port} stopped listening while it was being connected`,
        );
      } catch (e) {
        cdp?.close();
        if (e instanceof NotTheAppsPort) throw e;
        last = e;
      }
    }
    if (Date.now() > end)
      throw new Error(
        `the app's page never answered on CDP port ${port}: ${last?.message ?? "nothing listened there"}`,
      );
    await sleep(300);
  }
}
