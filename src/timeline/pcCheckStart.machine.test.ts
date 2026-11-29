// The PC check as the app starts it, on the facts it reads from the machine: the battery (a check that
// starts by itself is skipped on battery, where it would measure a throttled PC), the processor count
// and the build its answer is stamped with, the storage it keeps the answer in, and how a stop of an
// older start leaves a newer one alone. Only the probe's ffmpeg is a double, as in pcCheckStart.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { __resetExportFlags, refreshExportFlags } from "../api/exportFlags";
import type { ProbeOutcome } from "../platform/host";
import { IDLE_BEFORE_RUN_MS, type PcCheckDeps } from "../platform/pcCheck";
import { EXPORT_SPEED_PROBE_ID } from "../platform/pcCheckProbe";
import { useEditor } from "../store/editor";
import { useProxyJobs } from "../store/proxyJobs";
import { __resetWorkGate } from "../tools/workGate";
import { __resetChipTests } from "./chipTest";
import { __resetExportAsk } from "./exportAsk";
import { __resetExportQueue, whenExportsSettle } from "./exportQueue";
import { emptyTimeline } from "./model";
import { pcCheckService, setPcCheckService } from "./pcCheckHandle";
import { startPcCheck } from "./pcCheckStart";
import { writePcCheck } from "./pcClass";

vi.mock("../api/exportEvents", () => ({ reportExport: vi.fn(async () => undefined) }));
vi.mock("../tools/genJobs", () => ({
  openProjectJobs: async () => ({ begin: async () => "job-x", settle: async () => undefined }),
  __resetProjectJobs: () => undefined,
}));
vi.mock("../store/jobNotes", () => ({ notifyJobSettled: () => undefined }));
vi.mock("../lib/attention", () => ({ askForAttention: vi.fn(async () => undefined) }));

const T0 = 1_700_000_000_000;

/** The speed probe's ffmpeg: each command hangs until stopped, or (`timeout`) gives up at once. */
function scriptedProbe(mode: "hang" | "timeout" = "hang") {
  const calls: string[] = [];
  const signals: (AbortSignal | undefined)[] = [];
  const probe: PcCheckDeps["probe"] = (_args, options) => {
    calls.push(options.kind);
    signals.push(options.signal);
    if (mode === "timeout") return Promise.resolve<ProbeOutcome>({ kind: "timeout" });
    return new Promise<ProbeOutcome>((resolve) => {
      options.signal?.addEventListener("abort", () => resolve({ kind: "stopped" }), { once: true });
    });
  };
  return { calls, signals, probe, checks: () => calls.filter((k) => k.startsWith("pc-check")) };
}

const files: PcCheckDeps["files"] = {
  dir: async () => "C:/cache/pc-check",
  mkdir: async () => undefined,
  remove: async () => undefined,
  rename: async () => undefined,
  size: async () => 1_000_000,
};

const stops: Array<() => void> = [];
/** Starts the check with the machine's own facts: only the probe and the cache folder are doubles. */
function begin(mode: "hang" | "timeout" = "hang") {
  const p = scriptedProbe(mode);
  stops.push(startPcCheck({ service: { probe: p.probe, files } }));
  return p;
}
const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const running = () => pcCheckService()?.status().running ?? null;
const outcome = () => pcCheckService()?.status().lastOutcome[EXPORT_SPEED_PROBE_ID];

beforeEach(() => {
  vi.useFakeTimers({ now: T0 });
  localStorage.clear();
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
  useProxyJobs.setState({ jobs: [] });
  useEditor.setState({ projectId: null, timeline: null, playhead: 0 });
  localStorage.clear();
  vi.useRealTimers();
});

function withBattery(getBattery: unknown) {
  vi.stubGlobal("navigator", { ...navigator, hardwareConcurrency: 8, getBattery });
}

describe("the battery", () => {
  it("on battery, a check that would start by itself is skipped", async () => {
    withBattery(() => Promise.resolve({ charging: false }));
    const world = begin();
    await advance(IDLE_BEFORE_RUN_MS + 1_000);
    expect(running()).toBeNull();
    expect(world.checks()).toHaveLength(0);
    expect(outcome()).toBe("skipped");
  });

  it("plugged in, or when the page cannot tell, the check starts by itself", async () => {
    const cases: [string, unknown][] = [
      ["charging", () => Promise.resolve({ charging: true })],
      ["no answer about charging", () => Promise.resolve({ charging: "yes" })],
      ["an answer that is not yes or no", () => Promise.resolve({ charging: 0 })],
      ["the question fails", () => Promise.reject(new Error("not allowed"))],
      [
        "the question throws",
        () => {
          throw new Error("no battery API");
        },
      ],
      ["no battery interface", undefined],
    ];
    for (const [what, getBattery] of cases) {
      withBattery(getBattery);
      const world = begin();
      await advance(IDLE_BEFORE_RUN_MS + 1_000);
      expect(running(), what).toBe(EXPORT_SPEED_PROBE_ID);
      expect(world.checks().length, what).toBeGreaterThan(0);
      stops.pop()!();
      setPcCheckService(null);
      vi.unstubAllGlobals();
    }
  });
});

describe("what a check's answer is stamped with, and where it is kept", () => {
  it("this PC's processor count and this build, in the app's storage", async () => {
    vi.stubGlobal("navigator", { ...navigator, hardwareConcurrency: 6 });
    begin("timeout");
    await advance(IDLE_BEFORE_RUN_MS + 1_000);
    expect(pcCheckService()!.result(EXPORT_SPEED_PROBE_ID)).toMatchObject({
      outcome: "unfinished",
      cores: 6,
      build: __ARTDADDY_RELEASE__,
    });
    const kept = Object.keys(localStorage).map((k) => localStorage.getItem(k) ?? "");
    expect(kept.some((v) => v.includes('"unfinished"'))).toBe(true);
  });

  it("one processor when the page cannot say how many", async () => {
    for (const nav of [{ hardwareConcurrency: undefined }, { hardwareConcurrency: 0 }, undefined]) {
      vi.stubGlobal("navigator", nav === undefined ? undefined : { ...navigator, ...nav });
      begin("timeout");
      await advance(IDLE_BEFORE_RUN_MS + 1_000);
      expect(pcCheckService()!.result(EXPORT_SPEED_PROBE_ID), JSON.stringify(nav)).toMatchObject({
        cores: 1,
      });
      stops.pop()!();
      setPcCheckService(null);
      localStorage.clear();
      vi.unstubAllGlobals();
    }
  });

  it("only in this run of the app when the page has no storage", async () => {
    vi.stubGlobal("localStorage", undefined);
    begin("timeout");
    await advance(IDLE_BEFORE_RUN_MS + 1_000);
    expect(pcCheckService()!.result(EXPORT_SPEED_PROBE_ID)).toMatchObject({
      outcome: "unfinished",
    });
    vi.unstubAllGlobals();
    expect(localStorage.length).toBe(0);
  });
});

describe("stopping", () => {
  it("a stop of an older start leaves a newer one in place, and a second stop does nothing", async () => {
    const first = startPcCheck({ service: { probe: scriptedProbe().probe, files } });
    const older = pcCheckService();
    const second = startPcCheck({ service: { probe: scriptedProbe().probe, files } });
    stops.push(second);
    const newer = pcCheckService();
    expect(newer).not.toBe(older);
    first();
    expect(pcCheckService()).toBe(newer);
    first();
    expect(pcCheckService()).toBe(newer);
    second();
    expect(pcCheckService()).toBeNull();
    second();
    expect(pcCheckService()).toBeNull();
  });
});

describe("what the check hears at once, without waiting for the next beat", () => {
  /** A check that started by itself, at the moment a beat has just read the world. */
  async function under(): Promise<AbortSignal> {
    const world = begin();
    await advance(IDLE_BEFORE_RUN_MS + 1_000);
    expect(running()).toBe(EXPORT_SPEED_PROBE_ID);
    const signal = world.signals[world.calls.findIndex((k) => k.startsWith("pc-check"))]!;
    expect(signal.aborted).toBe(false);
    return signal;
  }

  it("a preview copy beginning stops it", async () => {
    const signal = await under();
    useProxyJobs.getState().begin("C:/library/clip.mov", "clip.mov", ["m1"]);
    await advance(200);
    expect(signal.aborted).toBe(true);
  });

  it("a key pressed stops it", async () => {
    const signal = await under();
    window.dispatchEvent(new Event("keydown"));
    await advance(200);
    expect(signal.aborted).toBe(true);
  });
});

describe("a project still loading", () => {
  it("is not open for the check: its files are being read", async () => {
    useEditor.setState({ projectId: "p", timeline: null });
    const world = begin();
    await advance(10 * 60_000);
    expect(world.checks()).toHaveLength(0);
    useEditor.setState({ timeline: emptyTimeline(1920, 1080, 30) });
    await advance(IDLE_BEFORE_RUN_MS + 2_000);
    expect(running()).toBe(EXPORT_SPEED_PROBE_ID);
  });
});

describe("the class cut-offs", () => {
  it("are the server's: the same measurement is weak once the server moves the line", async () => {
    vi.stubGlobal("navigator", { ...navigator, hardwareConcurrency: 8 });
    writePcCheck(localStorage, EXPORT_SPEED_PROBE_ID, {
      revision: 1,
      build: __ARTDADDY_RELEASE__,
      atMs: T0 - 86_400_000,
      cores: 8,
      outcome: "done",
      aFps: 90,
      bFps: 12,
      cFps: 40,
      rHat: 2.5,
      cls: "ok",
    });
    begin();
    expect(pcCheckService()!.pcClass()).toBe("ok");
    await refreshExportFlags({
      force: true,
      signedIn: async () => true,
      fetcher: async () =>
        new Response(
          JSON.stringify({ v: 1, flags: {}, pc_class: { ok_over: 0.5, weak_over: 2 } }),
          {
            status: 200,
            headers: { "content-type": "application/json" },
          },
        ),
    });
    expect(pcCheckService()!.pcClass()).toBe("weak");
  });
});
