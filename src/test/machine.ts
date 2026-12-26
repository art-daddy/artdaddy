// Run a test as on one of the systems the app ships on. Until Rust answers, `hostInfo` reads the webview's user
// agent, and the test browser's says Linux whatever computer it runs on.
import { onTestFinished, vi } from "vitest";

import { __resetHostInfo, type HostOs } from "../platform/host";

const AGENTS: Record<Exclude<HostOs, "unknown">, string> = {
  windows: "Mozilla/5.0 (Windows NT 10.0; Win64; x64)",
  macos: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)",
  linux: "Mozilla/5.0 (X11; Linux x86_64)",
};

export type Machine = keyof typeof AGENTS;

/** Be on `machine` for the rest of this test. */
export function onMachine(machine: Machine): void {
  const agent = vi.spyOn(navigator, "userAgent", "get").mockReturnValue(AGENTS[machine]);
  __resetHostInfo();
  onTestFinished(() => {
    agent.mockRestore();
    __resetHostInfo();
  });
}
