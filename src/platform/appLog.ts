// The app's own log on this PC: the file its native half already keeps (src-tauri/src/lib.rs, three of
// 2 MB). Nothing reads it but the person it belongs to, and nothing sends it.
import { platform } from "./index";

const INFO = 3; // the plugin's number for its middle level, the lowest the file keeps

/** Write one line. Best effort: outside the desktop app, or where the log does not answer, it is lost. */
export function appLog(message: string): void {
  if (platform.name !== "tauri") return;
  void import("@tauri-apps/api/core")
    .then(({ invoke }) => invoke("plugin:log|log", { level: INFO, message }))
    .catch(() => {});
}
