// Where the PC check keeps its reference clip: in the app's cache folder, through the app's own file
// layer (TauriFs and appCacheRoot, the two things this file stands in for). The check makes the clip
// once, measures it, renames it into place, and clears what an earlier check left half made. Only the
// file layer and the probe's ffmpeg are doubles.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { __resetExportFlags } from "../api/exportFlags";
import type { ProbeOutcome } from "../platform/host";
import { IDLE_BEFORE_RUN_MS, type PcCheckDeps } from "../platform/pcCheck";
import { EXPORT_SPEED_PROBE_ID } from "../platform/pcCheckProbe";
import { useEditor } from "../store/editor";
import { __resetWorkGate } from "../tools/workGate";
import { __resetChipTests } from "./chipTest";
import { __resetExportAsk } from "./exportAsk";
import { __resetExportQueue, whenExportsSettle } from "./exportQueue";
import { emptyTimeline } from "./model";
import { pcCheckService, setPcCheckService } from "./pcCheckHandle";
import { startPcCheck } from "./pcCheckStart";

const disk = vi.hoisted(() => ({
  calls: [] as string[],
  files: new Map<string, { isDirectory: boolean; size: number }>(),
}));
vi.mock("../tools/tauri", () => ({
  TauriFs: class {
    async mkdir(path: string) {
      disk.calls.push(`mkdir ${path}`);
    }
    async remove(path: string) {
      disk.calls.push(`remove ${path}`);
      disk.files.delete(path);
    }
    async rename(from: string, to: string) {
      disk.calls.push(`rename ${from} ${to}`);
      const f = disk.files.get(from);
      if (f) disk.files.set(to, f);
      disk.files.delete(from);
    }
    async stat(path: string) {
      disk.calls.push(`stat ${path}`);
      const f = disk.files.get(path);
      if (!f) throw new Error("ENOENT");
      return f;
    }
  },
}));
vi.mock("../tools/dataRoot", () => ({ appCacheRoot: async () => "C:/cache/app" }));
vi.mock("../api/exportEvents", () => ({ reportExport: vi.fn(async () => undefined) }));
vi.mock("../tools/genJobs", () => ({
  openProjectJobs: async () => ({ begin: async () => "job-x", settle: async () => undefined }),
  __resetProjectJobs: () => undefined,
}));
vi.mock("../store/jobNotes", () => ({ notifyJobSettled: () => undefined }));
vi.mock("../lib/attention", () => ({ askForAttention: vi.fn(async () => undefined) }));

const DIR = "C:/cache/app/pc-check";
const T0 = 1_700_000_000_000;

/** ffmpeg for the check: the reference clip is made (a sound 2 MB file appears where it was asked to
 *  write), and every measuring run hangs until the check stops it. */
function probe(): { kinds: string[]; run: PcCheckDeps["probe"] } {
  const kinds: string[] = [];
  return {
    kinds,
    run: (args, options) => {
      kinds.push(options.kind);
      if (options.kind === "pc-check-reference") {
        const out = String(args[args.length - 1]);
        disk.files.set(out, { isDirectory: false, size: 2_000_000 });
        return Promise.resolve<ProbeOutcome>({
          kind: "ran",
          code: 0,
          stdout: "",
          stderr: "",
          ms: 5,
        });
      }
      return new Promise<ProbeOutcome>((resolve) => {
        options.signal?.addEventListener("abort", () => resolve({ kind: "stopped" }), {
          once: true,
        });
      });
    },
  };
}

const stops: Array<() => void> = [];
function begin() {
  const p = probe();
  const memory = new Map<string, string>();
  stops.push(
    startPcCheck({
      service: {
        probe: p.run,
        cores: 8,
        storage: {
          getItem: (k) => memory.get(k) ?? null,
          setItem: (k, v) => void memory.set(k, String(v)),
          removeItem: (k) => void memory.delete(k),
        },
      },
    }),
  );
  return p;
}

beforeEach(() => {
  vi.useFakeTimers({ now: T0 });
  disk.calls.length = 0;
  disk.files.clear();
  useEditor.setState({ projectId: "p", timeline: emptyTimeline(1920, 1080, 30) });
});
afterEach(async () => {
  for (const stop of stops.splice(0)) stop();
  await whenExportsSettle();
  __resetExportQueue();
  __resetExportAsk();
  __resetWorkGate();
  __resetChipTests();
  __resetExportFlags();
  setPcCheckService(null);
  useEditor.setState({ projectId: null, timeline: null, playhead: 0 });
  vi.useRealTimers();
});

/** The part file and the finished clip, as the check named them in the folder. */
function names() {
  const statted = disk.calls
    .map((c) => /^stat (.*\.mp4)$/.exec(c)?.[1])
    .filter(Boolean) as string[];
  const part = statted.find((p) => p.endsWith(".part.mp4"))!;
  const reference = statted.find((p) => !p.endsWith(".part.mp4"))!;
  return { part, reference };
}

describe("the check's reference clip", () => {
  it("is made in a folder of its own in the app's cache, measured, and renamed into place", async () => {
    const p = begin();
    await vi.advanceTimersByTimeAsync(IDLE_BEFORE_RUN_MS + 1_000);
    expect(pcCheckService()!.status().running).toBe(EXPORT_SPEED_PROBE_ID);
    const { part, reference } = names();
    expect(part.startsWith(`${DIR}/`)).toBe(true);
    expect(reference.startsWith(`${DIR}/`)).toBe(true);
    expect(disk.calls).toEqual([
      `stat ${part}`,
      `stat ${reference}`,
      `mkdir ${DIR}`,
      `stat ${part}`,
      `rename ${part} ${reference}`,
    ]);
    expect(disk.files.get(reference)).toEqual({ isDirectory: false, size: 2_000_000 });
    expect(p.kinds).toEqual(["pc-check-reference", "pc-check-b"]);
  });

  it("clears a part file an earlier check left, and a kept clip that is not a sound one", async () => {
    // Learn the two names from a first run, then start over with both left behind, the kept clip too small.
    begin();
    await vi.advanceTimersByTimeAsync(IDLE_BEFORE_RUN_MS + 1_000);
    const { part, reference } = names();
    stops.pop()!();
    setPcCheckService(null);
    disk.calls.length = 0;
    disk.files.clear();
    disk.files.set(part, { isDirectory: false, size: 10 });
    disk.files.set(reference, { isDirectory: false, size: 10 });
    const p = begin();
    await vi.advanceTimersByTimeAsync(IDLE_BEFORE_RUN_MS + 1_000);
    expect(disk.calls.slice(0, 5)).toEqual([
      `stat ${part}`,
      `remove ${part}`,
      `stat ${reference}`,
      `remove ${reference}`,
      `mkdir ${DIR}`,
    ]);
    expect(p.kinds).toContain("pc-check-reference");
  });

  it("uses a sound clip it already has, and makes nothing", async () => {
    begin();
    await vi.advanceTimersByTimeAsync(IDLE_BEFORE_RUN_MS + 1_000);
    const { part, reference } = names();
    stops.pop()!();
    setPcCheckService(null);
    disk.calls.length = 0;
    const p = begin();
    await vi.advanceTimersByTimeAsync(IDLE_BEFORE_RUN_MS + 1_000);
    expect(disk.calls).toEqual([`stat ${part}`, `stat ${reference}`]);
    expect(p.kinds).toEqual(["pc-check-b"]);
  });
});
