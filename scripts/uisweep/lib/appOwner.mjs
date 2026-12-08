// Whose page the sweep drives: only the app the launcher started (art-daddy/artdaddy#136, the confirmation of round 2:
// "CDP is not bound to the process the launcher started").
//
// Both CDP helpers take the first page of whatever answers on the debugging port (scripts/cdp.mjs pageTarget,
// e2e/desktop/export/cdp.mjs pageUrl). If that is another program's web view (another run's app on the same port, an app
// that went away and a new one that took its port), the sweep's clicks and keys and the launcher's removal and File > Exit
// would all land in it. The app's debugging port is held by its WebView2 browser process, which the app itself starts;
// so a connection is made only while the one process listening on the port is a child of the app's process, read from
// the OS's own tables (netstat for the listener, Win32_Process for its parent), and checked again once it is made.
import { spawnSync } from "node:child_process";

import { portListeners } from "../../../e2e/desktop/uisweep/standIn.mjs";

/** The launcher names the app whose page the sweep may drive (its pid); with none (a run by hand), nothing is checked. */
export const APP_PID_ENV = "ARTDADDY_UISWEEP_APP_PID";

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

/** Throws unless the one process listening on `port` was started by the process `appPid`; returns the listener's pid. */
export function assertAppOwnsPort(
  port,
  appPid,
  { listeners = portListeners, parentOf = processParent } = {},
) {
  const app = Number(appPid);
  if (!Number.isInteger(app) || app <= 0) throw new Error(`no app process to bind to (${appPid})`);
  const pids = listeners(Number(port));
  if (pids.length !== 1)
    throw new Error(
      `the debugging port ${port} is held by ${pids.length ? `pids ${pids.join(", ")}` : "nobody"}, not by the web view of the app this run started (pid ${app}) alone: nothing is sent to it`,
    );
  const owner = parentOf(pids[0]);
  if (owner?.parent !== app)
    throw new Error(
      `the debugging port ${port} is held by pid ${pids[0]} (${owner?.name ?? "unknown"}, started by ${owner?.parent ?? "unknown"}), not by the web view of the app this run started (pid ${app}): nothing is sent to it`,
    );
  return pids[0];
}
