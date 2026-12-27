// Guards the Tauri boundary from the TS side: the sidecar wiring (which binary,
// which cwd, which resource), cancellation (Stop must actually kill the child),
// the never-throw contract (a spawn failure must surface as a result, not an
// exception the tool layer never catches), live progress that can neither flood
// the page nor hang a run, and `trash_path` — the only recoverable-delete path a
// user has.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** Stands in for Tauri's Channel: a test delivers messages by calling `onmessage`. */
class FakeChannel<T> {
  onmessage: (message: T) => void = () => undefined;
}

interface RunArgs {
  runId: string;
  program: string;
  args: string[];
  cwd: string | null;
  progress: boolean;
  onStdout: FakeChannel<string>;
  exportWork?: boolean;
  lookWork?: boolean;
  backgroundWork?: boolean;
}
interface RunOutput {
  code: number | null;
  stdout: string;
  stderr: string;
  progress_sent: number;
}

/** Every `sidecar_run` the runner asked the app for, and the hooks to finish it. */
const runs: {
  args: RunArgs;
  resolve: (o: RunOutput) => void;
  reject: (e: unknown) => void;
}[] = [];
/** When set, a run finishes at once with this; when null, a test finishes it by hand. */
let autoFinish: RunOutput | null = null;
const done = (o: Partial<RunOutput> = {}): RunOutput => ({
  code: 0,
  stdout: "",
  stderr: "",
  progress_sent: 0,
  ...o,
});

const fs = {
  copyFile: vi.fn(async () => undefined),
  exists: vi.fn(async () => true),
  mkdir: vi.fn(async () => undefined),
  readDir: vi.fn(async () => [
    { name: "a.mp4", isDirectory: false, isFile: true },
    { name: "sub", isDirectory: true, isFile: false },
  ]),
  readFile: vi.fn(async () => new Uint8Array([1, 2, 3])),
  readTextFile: vi.fn(async () => "hello"),
  remove: vi.fn(async () => undefined),
  rename: vi.fn(async () => undefined),
  writeFile: vi.fn(async () => undefined),
  writeTextFile: vi.fn(async () => undefined),
};
/** What the page hears from the app, by the event's name. */
const heard = new Map<string, (event: { payload: unknown }) => void>();
const invoke = vi.fn(async (cmd: string, args?: unknown): Promise<unknown> => {
  if (cmd === "sidecar_run")
    return new Promise<RunOutput>((resolve, reject) => {
      runs.push({ args: args as RunArgs, resolve, reject });
      if (autoFinish) resolve(autoFinish);
    });
  if (cmd === "sidecar_kill") return true;
  if (cmd === "jobs_export_protocol") return EXPORT_PROTOCOL_VERSION;
  return undefined;
});
const downloadDir = vi.fn(async () => "/Users/me/Downloads");
const resolveResource = vi.fn(async (p: string) => `/app/${p}`);
const resolveSidecar = vi.fn((program: string) => ({ path: program, sidecar: true }));

vi.mock("@tauri-apps/plugin-fs", () => fs);
vi.mock("@tauri-apps/api/path", () => ({
  downloadDir: () => downloadDir(),
  resolveResource: (p: string) => resolveResource(p),
}));
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (c: string, a: unknown) => invoke(c, a),
  Channel: FakeChannel,
}));
vi.mock("@tauri-apps/api/event", () => ({
  listen: async (name: string, fn: (event: { payload: unknown }) => void) => {
    heard.set(name, fn);
    return () => undefined;
  },
}));
// Only `resolveSidecar` is stubbed. BROWSER_BIN keeps its REAL value, because tauri.ts
// builds the binary and resource paths from it — a stand-in here would let those drift
// from what actually ships and no test would notice.
vi.mock("./sidecar", async () => ({
  ...(await vi.importActual<typeof import("./sidecar")>("./sidecar")),
  resolveSidecar: (p: string) => resolveSidecar(p),
}));

const { TauriCommandRunner, TauriFs, makeTauriContext } = await import("./tauri");
const { BROWSER_BIN, packagedSidecarName } = await import("./sidecar");
const { EXPORT_PROTOCOL_VERSION, JOB_PROGRAMS, jobSupervisor, __resetJobSupervisor } =
  await import("./jobSupervisor");
const { copyRunner } = await import("./command");
const { __resetWorkGate, backgroundTurn, onCopiesGiveWay } = await import("./workGate");

/** Let the runner's awaits (resource lookups, the invoke) run. */
const settle = async (): Promise<void> => {
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
};
/** Let everything that can happen without another event happen. */
const quiet = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 5));
const calls = (cmd: string): unknown[] =>
  invoke.mock.calls.filter(([c]) => c === cmd).map(([, a]) => a);

beforeEach(() => {
  runs.length = 0;
  autoFinish = done();
  vi.clearAllMocks();
  resolveSidecar.mockImplementation((program: string) => ({
    path: `binaries/${packagedSidecarName(program)}`,
    sidecar: true,
  }));
  vi.unstubAllGlobals();
  resolveResource.mockImplementation(async (p: string) => `/app/${p}`);
});
afterEach(() => {
  vi.useRealTimers();
});

// The whisper cwd is Windows-ONLY, so every case below must say which platform it runs on
// rather than inheriting whatever the DOM shim reports.
const asWindows = () =>
  vi.stubGlobal("navigator", { userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64)" });
const asMac = () =>
  vi.stubGlobal("navigator", { userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)" });

describe("TauriCommandRunner — sidecar wiring", () => {
  // The app's own runner (sidecar_run) starts it: the page holds no shell grant, so nothing a
  // process writes reaches the page except through the run's one result and its coalesced
  // progress (2026-10-07: per-chunk events overflowed the page's queue and froze the app).
  it("runs a bundled sidecar by its packaged name, with no live output unless asked", async () => {
    const r = await new TauriCommandRunner().run("ffmpeg", ["-version"]);
    expect(r.code).toBe(0);
    expect(runs).toHaveLength(1);
    expect(runs[0].args).toMatchObject({
      program: "artdaddy-ffmpeg",
      args: ["-hide_banner", "-version"],
      cwd: null,
      progress: false,
    });
    expect(typeof runs[0].args.runId).toBe("string");
  });

  it("refuses a program that is not bundled, without asking the app to start anything", async () => {
    resolveSidecar.mockReturnValueOnce({ path: "/usr/bin/ffmpeg", sidecar: false });
    const r = await new TauriCommandRunner().run("ffmpeg", []);
    expect(r.code).toBe(-1);
    expect(r.stderr).toMatch(/not a bundled program/);
    expect(runs).toHaveLength(0);
  });

  it("gives every run its own id", async () => {
    const runner = new TauriCommandRunner();
    await Promise.all([runner.run("ffmpeg", []), runner.run("ffprobe", [])]);
    expect(new Set(runs.map((r) => r.args.runId)).size).toBe(2);
  });

  // art-daddy/backlog#474, round 2 of #160's review: the app starts an export's own command owned by the app and at full
  // speed, and every other command as it always did. The page says which, as the run is called: a run that asked only after
  // its first await would find no export's launch on the stack any more.
  it("says a command is an export's own exactly when an export starts it, and sends nothing new otherwise", async () => {
    const { launchForExport, exportRunner } = await import("./command");
    const runner = new TauriCommandRunner();
    await launchForExport(() => runner.run("ffprobe", ["-v", "error", "prepared.mp4"]));
    await exportRunner(runner).run("ffprobe", ["-v", "error", "finished.mp4"]);
    // A thumbnail's or a poster's: no export starts it.
    await runner.run("ffmpeg", ["-i", "poster.mp4"]);
    // Started once an export's launch had returned, while the export still waited: not the export's.
    await launchForExport(() => Promise.resolve()).then(() =>
      runner.run("ffprobe", ["-v", "error", "after.mp4"]),
    );
    expect(
      runs.map((r) => [
        r.args.args.find((arg) => arg.endsWith(".mp4")),
        "exportWork" in r.args ? r.args.exportWork : "absent",
      ]),
    ).toEqual([
      ["prepared.mp4", true],
      ["finished.mp4", true],
      ["poster.mp4", "absent"],
      ["after.mp4", "absent"],
    ]);
  });

  // art-daddy/backlog#273: a look's frame processes ran at the window's speed while an export's ran at full speed. A look's
  // frame process now says so, the same way and only then; an export's own command stays an export's.
  it("says a command is a look's frame process exactly when the look pool starts it, and an export's stays an export's", async () => {
    const { launchForExport, launchForLook } = await import("./command");
    const { LookPool } = await import("./lookPool");
    const runner = new TauriCommandRunner();
    await new LookPool().runner(runner).run("ffmpeg", ["-i", "frame.mp4"]);
    await launchForLook(() => runner.run("ffmpeg", ["-i", "launched.mp4"]));
    // A look's probe, outside the pool: as before.
    await runner.run("ffprobe", ["-v", "error", "probe.mp4"]);
    // Started once the look's launch had returned: not the look's.
    await launchForLook(() => Promise.resolve()).then(() =>
      runner.run("ffmpeg", ["-i", "after.mp4"]),
    );
    // An export's command started inside a look's launch is the export's, never both.
    await launchForLook(() => launchForExport(() => runner.run("ffprobe", ["export.mp4"])));
    expect(
      runs.map((r) => [
        r.args.args.find((arg) => arg.endsWith(".mp4")),
        "lookWork" in r.args ? r.args.lookWork : "absent",
        "exportWork" in r.args ? r.args.exportWork : "absent",
      ]),
    ).toEqual([
      ["frame.mp4", true, "absent"],
      ["launched.mp4", true, "absent"],
      ["probe.mp4", "absent", "absent"],
      ["after.mp4", "absent", "absent"],
      ["export.mp4", "absent", true],
    ]);
  });

  // art-daddy/backlog#273: a look took 7 to 51 s beside an import's preview copy or the speech engine at the same priority,
  // 3 s alone. Work nobody waits on now says so, the same way and only then, and the app runs it below normal priority; an
  // export's or a look's command is never background work, whatever launched it.
  it("says a command is background work exactly when the index's runner starts it, and never an export's or a look's", async () => {
    const { backgroundRunner, launchForBackground, launchForExport, launchForLook } =
      await import("./command");
    const runner = new TauriCommandRunner();
    await backgroundRunner(runner).run("ffmpeg", ["-i", "copy.mp4"]);
    await launchForBackground(() => runner.run("ffprobe", ["-v", "error", "poster.mp4"]));
    // A look's probe, outside the index: as before.
    await runner.run("ffprobe", ["-v", "error", "probe.mp4"]);
    // Started once the background launch had returned: not background work.
    await launchForBackground(() => Promise.resolve()).then(() =>
      runner.run("ffmpeg", ["-i", "after.mp4"]),
    );
    // An export's or a look's command started inside a background launch is theirs, never background work.
    await launchForBackground(() => launchForExport(() => runner.run("ffprobe", ["export.mp4"])));
    await launchForBackground(() => launchForLook(() => runner.run("ffmpeg", ["-i", "look.mp4"])));
    expect(
      runs.map((r) => [
        r.args.args.find((arg) => arg.endsWith(".mp4")),
        "backgroundWork" in r.args ? r.args.backgroundWork : "absent",
      ]),
    ).toEqual([
      ["copy.mp4", true],
      ["poster.mp4", true],
      ["probe.mp4", "absent"],
      ["after.mp4", "absent"],
      ["export.mp4", "absent"],
      ["look.mp4", "absent"],
    ]);
  });

  it("runs the browser sidecar through the Node runtime with the bundled script first", async () => {
    await new TauriCommandRunner().run(BROWSER_BIN, ["search", "cats"]);
    expect(resolveResource).toHaveBeenCalledWith(`resources/${BROWSER_BIN}.mjs`);
    expect(runs[0].args).toMatchObject({
      program: BROWSER_BIN,
      args: [`/app/resources/${BROWSER_BIN}.mjs`, "search", "cats"],
    });
  });

  it("runs whisper-cli with the DLL resource dir as cwd (Windows load path)", async () => {
    asWindows();
    await new TauriCommandRunner().run("whisper-cli", ["-m", "model.bin"]);
    expect(resolveResource).toHaveBeenCalledWith("resources/whisper");
    expect(runs[0].args.cwd).toBe("/app/resources/whisper");
    // The args are absolute, so the cwd must NOT be prepended to them.
    expect(runs[0].args.args).toEqual(["-m", "model.bin"]);
  });

  // The mac build is static and ships no resources/whisper. Spawning with a cwd that
  // isn't there fails outright, so transcription would be dead for every mac user
  // while every Windows assertion above still passed.
  it("omits the cwd when the DLL resource dir is absent (static mac build)", async () => {
    asMac();
    fs.exists.mockResolvedValueOnce(false);
    await new TauriCommandRunner().run("whisper-cli", ["-m", "model.bin"]);
    expect(runs[0].args.cwd).toBeNull();
    expect(runs[0].args.program).toBe("artdaddy-whisper-cli");
    expect(runs[0].args.args).toEqual(["-m", "model.bin"]);
  });

  // The shipped mac failure, which every mock above missed: the fs plugin REFUSES the install
  // path (it is outside the scope) exactly as it does on Windows, but here the directory is
  // genuinely not there. Reading that refusal as "keep the cwd" spawned whisper-cli into a
  // non-existent directory, so it died ENOENT and every transcript came back a tool failure.
  it("omits the cwd on mac even when the existence check is REFUSED", async () => {
    asMac();
    fs.exists.mockRejectedValue(new Error("forbidden path: not allowed on the scope"));
    const r = await new TauriCommandRunner().run("whisper-cli", ["-m", "model.bin"]);
    expect(r.code).toBe(0);
    expect(runs[0].args.cwd).toBeNull();
  });

  // A REFUSAL is not an absence. The fs plugin's scope does not cover the install
  // directory, so `exists` throws there — and dropping the cwd on that basis meant
  // whisper-cli started with no way to find ggml.dll. That is not a tool error: the
  // process never starts (0xC0000135) and Windows shows a modal system dialog.
  it("keeps the cwd when the existence check is REFUSED rather than answered", async () => {
    asWindows();
    fs.exists.mockRejectedValueOnce(new Error("forbidden path: not allowed on the scope"));
    const r = await new TauriCommandRunner().run("whisper-cli", []);
    expect(r.code).toBe(0);
    expect(runs[0].args.cwd).toBe("/app/resources/whisper");
  });

  // Windows verbatim paths are rejected as a working directory and match no scope glob.
  it("strips a \\\\?\\ prefix from the resolved DLL dir", async () => {
    asWindows();
    resolveResource.mockResolvedValueOnce("\\\\?\\C:\\Program Files\\ArtDaddy\\resources\\whisper");
    await new TauriCommandRunner().run("whisper-cli", []);
    expect(runs[0].args.cwd).toBe("C:\\Program Files\\ArtDaddy\\resources\\whisper");
  });

  it("passes an explicit cwd through for an ordinary sidecar", async () => {
    await new TauriCommandRunner().run("ffmpeg", [], undefined, "/work");
    expect(runs[0].args.cwd).toBe("/work");
  });

  // The one door every production ffmpeg passes, so the app's ffmpeg rules live here and nowhere
  // else. Checked on what reaches the spawn, for a producer that never asked for them.
  it("spawns an AAC encode at 48 kHz and every ffmpeg without its banner, and leaves other programs exactly as given", async () => {
    const aac = ["-i", "/in/talk16k.wav", "-af", "adelay=5000|5000", "-c:a", "aac", "/out/a.m4a"];
    await new TauriCommandRunner().run("ffmpeg", aac);
    const spawned = runs[0].args.args;
    expect(spawned.slice(spawned.indexOf("-ar"), spawned.indexOf("-ar") + 2)).toEqual([
      "-ar",
      "48000",
    ]);
    expect(spawned[0]).toBe("-hide_banner");
    expect(spawned[spawned.length - 1]).toBe("/out/a.m4a");

    const wav = ["-i", "/in/a.mp4", "-ar", "16000", "-c:a", "pcm_s16le", "/out/a.wav"];
    await new TauriCommandRunner().run("ffmpeg", wav);
    expect(runs[1].args.args).toEqual(["-hide_banner", ...wav]);

    await new TauriCommandRunner().run("ffprobe", aac);
    expect(runs[2].args.args).toEqual(aac);
  });

  it("hands back exactly what the app collected: the exit code and both streams", async () => {
    autoFinish = done({ code: 3, stdout: "out", stderr: "No such filter" });
    const r = await new TauriCommandRunner().run("ffprobe", []);
    expect(r).toEqual({ code: 3, stdout: "out", stderr: "No such filter" });
  });

  it("treats a null exit code as a failure, not a success", async () => {
    autoFinish = done({ code: null, stderr: "killed" });
    const r = await new TauriCommandRunner().run("ffmpeg", []);
    expect(r.code).toBe(-1);
  });

  it("NEVER throws — a build failure comes back as a structured result", async () => {
    resolveResource.mockRejectedValueOnce(new Error("resource missing"));
    const r = await new TauriCommandRunner().run(BROWSER_BIN, []);
    expect(r.code).toBe(-1);
    expect(r.stderr).toMatch(new RegExp(`command failed to run \\(${BROWSER_BIN}\\)`));
  });

  it("surfaces the app refusing or failing to start it as a result, not a rejection", async () => {
    autoFinish = null;
    const p = new TauriCommandRunner().run("ffmpeg", []);
    await settle();
    runs[0].reject("'artdaddy-ffmpeg' is not a bundled program");
    const r = await p;
    expect(r.code).toBe(-1);
    expect(r.stderr).toMatch(/spawn failed: 'artdaddy-ffmpeg' is not a bundled program/);
  });
});

// A job of the app process (jobSupervisor.ts) is the same program started by another door: whisper-cli
// as a job without its DLL folder never loads on Windows, and nothing says why (4i). Every program a
// job may run, in every working directory a caller may ask for, on both platforms.
describe("the app's jobs start each program as the runner does", () => {
  const page = window as unknown as Record<string, unknown>;
  beforeEach(() => {
    page.__TAURI_INTERNALS__ = {};
    __resetJobSupervisor();
  });
  afterEach(() => {
    delete page.__TAURI_INTERNALS__;
    __resetJobSupervisor();
  });

  it.each([
    ["Windows", asWindows],
    ["mac", asMac],
  ])("with the same arguments, in the same working directory, on %s", async (os, platform) => {
    platform();
    const sup = (await jobSupervisor())!;
    expect(sup).not.toBeNull();
    // A 16 kHz AAC encode, which ffmpeg's rule changes, handed to every program alike.
    const args = ["-i", "/in/a.wav", "-c:a", "aac", "-ar", "16000", "/out/a.m4a"];
    const cwds: Array<string | null> = [];
    for (const program of JOB_PROGRAMS) {
      for (const cwd of [undefined, "/scratch"]) {
        runs.length = 0;
        await new TauriCommandRunner().run(program, args, undefined, cwd);
        await sup.submit({ id: `${program}${cwd}`, lane: "l", program, args, cwd, meta: {} });
        const job = (
          calls("jobs_submit").at(-1) as { spec: { args: string[]; cwd: string | null } }
        ).spec;
        expect({ args: job.args, cwd: job.cwd }, `${program} asked for ${cwd}`).toEqual({
          args: runs[0].args.args,
          cwd: runs[0].args.cwd,
        });
        if (program === "ffmpeg") expect(job.args).not.toContain("16000");
        cwds.push(job.cwd);
      }
    }
    expect(cwds.includes("/app/resources/whisper")).toBe(os === "Windows");
  });

  it("applies the ffmpeg launch rule to every continuation and requires a sequence-capable shell", async () => {
    const sup = (await jobSupervisor())!;
    const audio = ["-i", "/in/a.wav", "-c:a", "aac", "-ar", "16000", "/out/a.mp4"];
    const lossless = ["-i", "/in/a.wav", "-c:a", "pcm_f64le", "/out/a.nut"];
    await sup.submit({
      id: "sequence",
      lane: "export",
      program: "ffmpeg",
      args: lossless,
      steps: [lossless, audio],
      cwd: "/scratch",
      meta: {},
    });
    const { spec } = calls("jobs_submit_sequence").at(-1) as {
      spec: { args: string[]; steps: string[][] };
    };
    expect(spec.args).toEqual(["-hide_banner", ...lossless]);
    expect(spec.steps[0]).toEqual(["-hide_banner", ...lossless]);
    expect(spec.steps[1][0]).toBe("-hide_banner");
    expect(spec.steps[1]).toContain("48000");
    expect(spec.steps[1]).not.toContain("16000");
    invoke.mockRejectedValueOnce(new Error("Command jobs_submit_sequence not found"));
    await expect(
      sup.submit({
        id: "old-shell",
        lane: "export",
        program: "ffmpeg",
        args: lossless,
        steps: [audio],
        meta: {},
      }),
    ).rejects.toThrow("jobs_submit_sequence not found");
  });
});

describe("TauriCommandRunner — cancellation", () => {
  it("returns immediately for an ALREADY aborted signal and never starts anything", async () => {
    const ac = new AbortController();
    ac.abort();
    const r = await new TauriCommandRunner().run("ffmpeg", [], ac.signal);
    expect(r).toMatchObject({ code: -1, stderr: "cancelled" });
    expect(invoke).not.toHaveBeenCalled();
  });

  it("KILLS that run's process when the signal aborts mid-run (Stop must stop the process)", async () => {
    autoFinish = null;
    const ac = new AbortController();
    const p = new TauriCommandRunner().run("ffmpeg", [], ac.signal);
    await settle();
    ac.abort();
    const r = await p;
    expect(r).toMatchObject({ code: -1, stderr: "cancelled" });
    expect(calls("sidecar_kill")).toEqual([{ runId: runs[0].args.runId }]);
  });

  it("settles only once — the run ending after the Stop cannot overwrite the result", async () => {
    autoFinish = null;
    const ac = new AbortController();
    const p = new TauriCommandRunner().run("ffmpeg", [], ac.signal);
    await settle();
    ac.abort();
    runs[0].resolve(done({ code: 0, stdout: "late" }));
    await expect(p).resolves.toMatchObject({ code: -1, stderr: "cancelled" });
  });

  it("does not throw when the kill itself fails; it says so", async () => {
    autoFinish = null;
    const err = vi.spyOn(console, "error").mockImplementation(() => undefined);
    invoke.mockImplementationOnce(async () => new Promise(() => undefined)); // the run
    invoke.mockImplementationOnce(async () => {
      throw new Error("taskkill exited with 1");
    });
    const ac = new AbortController();
    const p = new TauriCommandRunner().run("ffmpeg", [], ac.signal);
    await settle();
    ac.abort();
    await expect(p).resolves.toMatchObject({ code: -1, stderr: "cancelled" });
    await settle();
    expect(String(err.mock.calls[0]?.[0])).toMatch(/could not kill ffmpeg/);
    err.mockRestore();
  });

  it("a result that has arrived stands: a Stop while its last progress is on the way is ignored", async () => {
    vi.useFakeTimers();
    autoFinish = null;
    const ac = new AbortController();
    const seen: string[] = [];
    const p = new TauriCommandRunner().run("ffmpeg", [], ac.signal, undefined, (c) => seen.push(c));
    await settle();
    runs[0].resolve(done({ code: 0, stdout: "a", progress_sent: 1 }));
    await settle();
    ac.abort();
    runs[0].args.onStdout.onmessage("a");
    await expect(p).resolves.toMatchObject({ code: 0, stdout: "a" });
    expect(calls("sidecar_kill")).toEqual([]);
  });
});

// A lighter copy of a video (preview/lighterMaker.ts) is made in time nobody needs: whatever the app starts ends it, and
// starts itself once the copy's process is gone, not when it was told to go.
describe("a lighter copy being made gives way to what the app starts", () => {
  const page = window as unknown as Record<string, unknown>;
  beforeEach(() => {
    __resetWorkGate();
    autoFinish = null;
  });
  afterEach(() => {
    delete page.__TAURI_INTERNALS__;
    __resetJobSupervisor();
    __resetWorkGate();
  });

  const jobs = async () => {
    page.__TAURI_INTERNALS__ = {};
    __resetJobSupervisor();
    return (await jobSupervisor())!;
  };
  const JOB = {
    id: "export-1",
    lane: "export",
    program: "ffmpeg" as const,
    args: ["-i", "/in/a.mp4", "/out/a.mp4"],
    meta: {},
  };
  /** A copy whose ffmpeg runs, stopped as store/lighterLane.ts stops it. */
  async function makingACopy() {
    const stop = new AbortController();
    onCopiesGiveWay(() => stop.abort());
    const release = (await backgroundTurn("lighter"))!;
    const made = { over: false };
    void copyRunner(new TauriCommandRunner())
      .run("ffmpeg", ["-i", "/in/a.mp4", "/out/copy.mp4"], stop.signal)
      .then(() => {
        made.over = true;
        release();
      });
    await quiet();
    expect(runs).toHaveLength(1);
    return { runId: runs[0].args.runId, made, gone: () => runs[0].resolve(done({ code: 1 })) };
  }
  /** Whether a copy would be started now. */
  async function mayBeMade(): Promise<boolean> {
    const asking = new AbortController();
    const turn = backgroundTurn("lighter", asking.signal);
    await quiet();
    asking.abort();
    const release = await turn;
    release?.();
    return release !== null;
  }

  it.each(["ffmpeg", "whisper-cli", "yt-dlp", BROWSER_BIN])(
    "%s starts when the copy's process is gone, and none is made until it has ended",
    async (program) => {
      const copy = await makingACopy();
      const wanted = new TauriCommandRunner().run(program, ["-x"]);
      await quiet();
      expect(calls("sidecar_kill")).toEqual([{ runId: copy.runId }]);
      expect(copy.made.over, "said to be over while its process runs").toBe(false);
      expect(runs, "it started beside the copy").toHaveLength(1);
      copy.gone();
      await quiet();
      expect(runs).toHaveLength(2);
      expect(await mayBeMade()).toBe(false);
      runs[1].resolve(done());
      expect(await wanted).toMatchObject({ code: 0 });
      expect(await mayBeMade()).toBe(true);
    },
  );

  it("a copy stopped while it is being started is told to end, or never starts", async () => {
    const started = new Set<number>();
    for (let steps = 0; steps < 20; steps += 1) {
      runs.length = 0;
      invoke.mockClear();
      const stop = new AbortController();
      const made = copyRunner(new TauriCommandRunner()).run("ffmpeg", ["/out/c.mp4"], stop.signal);
      for (let i = 0; i < steps; i += 1) await Promise.resolve();
      stop.abort();
      await quiet();
      started.add(runs.length);
      expect(calls("sidecar_kill"), `stopped after ${steps} steps`).toEqual(
        runs.map((run) => ({ runId: run.args.runId })),
      );
      for (const run of runs) run.resolve(done({ code: 1 }));
      expect(await made).toMatchObject({ code: -1, stderr: "cancelled" });
    }
    expect([...started], "both must have been tried").toEqual([0, 1]);
  });

  it("a probe, a short read of a file's head, neither ends it nor waits for it", async () => {
    await makingACopy();
    const probe = new TauriCommandRunner().run("ffprobe", ["/in/b.mp4"]);
    await quiet();
    expect(runs).toHaveLength(2);
    runs[1].resolve(done());
    expect(await probe).toMatchObject({ code: 0 });
    expect(calls("sidecar_kill")).toEqual([]);
  });

  it("a Stop while it waits for the copy to end starts nothing, and holds nothing back", async () => {
    const copy = await makingACopy();
    const ac = new AbortController();
    const wanted = new TauriCommandRunner().run("ffmpeg", ["-x"], ac.signal);
    await quiet();
    ac.abort();
    expect(await wanted).toMatchObject({ code: -1, stderr: "cancelled" });
    copy.gone();
    await quiet();
    expect(runs).toHaveLength(1);
    expect(await mayBeMade()).toBe(true);
  });

  it("a program that could not be started holds nothing back", async () => {
    invoke.mockRejectedValueOnce(new Error("spawn failed"));
    expect(await new TauriCommandRunner().run("ffmpeg", [])).toMatchObject({ code: -1 });
    expect(await mayBeMade()).toBe(true);
  });

  it("a job is handed to the app when the copy's process is gone", async () => {
    const sup = await jobs();
    const copy = await makingACopy();
    const handed = sup.submit(JOB);
    await quiet();
    expect(calls("sidecar_kill")).toEqual([{ runId: copy.runId }]);
    expect(calls("jobs_submit")).toEqual([]);
    copy.gone();
    await handed;
    expect(calls("jobs_submit")).toHaveLength(1);
  });

  it("none is made while a job waits or runs: not before the app says it ended, or it is forgotten", async () => {
    const sup = await jobs();
    const says = (state: string) => heard.get("jobs:changed")!({ payload: { id: JOB.id, state } });
    await sup.submit(JOB);
    expect(await mayBeMade()).toBe(false);
    says("running");
    expect(await mayBeMade()).toBe(false);
    says("exited");
    expect(await mayBeMade()).toBe(true);

    await sup.submit(JOB);
    await sup.submit(JOB); // the same one again: it waits once
    expect(await mayBeMade()).toBe(false);
    await sup.forget(JOB.id);
    expect(await mayBeMade()).toBe(true);
  });

  it("a job the app did not take holds nothing back", async () => {
    const sup = await jobs();
    invoke.mockRejectedValueOnce(new Error("no such lane"));
    await expect(sup.submit(JOB)).rejects.toThrow("no such lane");
    await expect(sup.submit(JOB, () => false)).rejects.toThrow();
    expect(await mayBeMade()).toBe(true);
  });
});

describe("TauriCommandRunner — live output", () => {
  it("asks for progress only when someone listens, and hands each message on", async () => {
    autoFinish = null;
    const seen: string[] = [];
    const p = new TauriCommandRunner().run("ffmpeg", [], undefined, undefined, (c) => seen.push(c));
    await settle();
    expect(runs[0].args.progress).toBe(true);
    runs[0].args.onStdout.onmessage("frame=1\n");
    runs[0].args.onStdout.onmessage("frame=2\nprogress=end\n");
    runs[0].resolve(done({ stdout: "frame=1\nframe=2\nprogress=end\n", progress_sent: 2 }));
    await p;
    expect(seen).toEqual(["frame=1\n", "frame=2\nprogress=end\n"]);
  });

  // The result and the progress travel by different routes. A render that resolved before its
  // last progress message landed would let that message move a finished export's bar.
  it("does not resolve until every progress message the run sent has been handed on", async () => {
    autoFinish = null;
    const seen: string[] = [];
    let resolved = false;
    const p = new TauriCommandRunner()
      .run("ffmpeg", [], undefined, undefined, (c) => seen.push(c))
      .then((r) => ((resolved = true), r));
    await settle();
    runs[0].args.onStdout.onmessage("one\n");
    runs[0].resolve(done({ stdout: "one\ntwo\n", progress_sent: 2 }));
    await settle();
    expect(resolved).toBe(false);
    runs[0].args.onStdout.onmessage("two\n");
    await p;
    expect(seen).toEqual(["one\n", "two\n"]);
  });

  // The failure direction: a progress message that never arrives must not hang the tool — the
  // exact symptom this runner replaced.
  it("resolves anyway when a progress message never arrives", async () => {
    vi.useFakeTimers();
    autoFinish = null;
    const p = new TauriCommandRunner().run("ffmpeg", [], undefined, undefined, () => undefined);
    await settle();
    runs[0].resolve(done({ code: 0, stdout: "all of it", progress_sent: 3 }));
    await settle();
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(p).resolves.toEqual({ code: 0, stdout: "all of it", stderr: "" });
  });

  it("a progress consumer that throws cannot fail the run", async () => {
    autoFinish = null;
    const p = new TauriCommandRunner().run("ffmpeg", [], undefined, undefined, () => {
      throw new Error("bad consumer");
    });
    await settle();
    runs[0].args.onStdout.onmessage("x");
    runs[0].resolve(done({ code: 0, stdout: "x", progress_sent: 1 }));
    await expect(p).resolves.toMatchObject({ code: 0 });
  });
});

describe("TauriFs", () => {
  it("trash goes through the trash_path IPC command (recoverable delete)", async () => {
    await new TauriFs().trash("C:/projects/p1");
    expect(invoke).toHaveBeenCalledWith("trash_path", { path: "C:/projects/p1" });
  });

  it("trash is NOT a permanent remove — the fs plugin is never called", async () => {
    await new TauriFs().trash("C:/projects/p1");
    expect(fs.remove).not.toHaveBeenCalled();
  });

  it("remove is recursive (a project dir is never empty)", async () => {
    await new TauriFs().remove("/p");
    expect(invoke).toHaveBeenCalledWith("remove_file", { path: "/p" });
    expect(fs.remove).not.toHaveBeenCalled();
  });

  it("removeFile asks the command for a file only, so a folder under the name is refused, not removed", async () => {
    await new TauriFs().removeFile("C:/proj/library/media_x.mp4");
    expect(invoke).toHaveBeenCalledWith("remove_file", {
      path: "C:/proj/library/media_x.mp4",
      fileOnly: true,
    });
    expect(fs.remove).not.toHaveBeenCalled();
  });

  it("a native source-lease refusal cannot fall back to unguarded removal", async () => {
    invoke.mockRejectedValueOnce(new Error("path is leased by an active export"));
    await expect(new TauriFs().remove("/p/source.mp4")).rejects.toThrow(
      "leased by an active export",
    );
    expect(fs.remove).not.toHaveBeenCalled();
  });

  it("mkdir is recursive", async () => {
    await new TauriFs().mkdir("/a/b/c");
    expect(fs.mkdir).toHaveBeenCalledWith("/a/b/c", { recursive: true });
  });

  describe("a destination the fs plugin's scope will not reach", () => {
    // Its scope is $DATA/$DOWNLOAD/$HOME. Sidecars ignore it, so ffmpeg renders onto a second
    // drive and the plugin then refuses to rename the result into place: every export off the
    // home volume failed and left its .part file in the user's folder.
    const forbidden = () => {
      throw new Error(
        "forbidden path: D:/out/x.mp4, maybe it is not allowed on the scope for `allow-rename` permission in your capability file",
      );
    };

    it("commits the export through the native command instead of failing", async () => {
      fs.rename.mockImplementationOnce(forbidden);
      await new TauriFs().rename("D:/out/x.part.mp4", "D:/out/x.mp4");
      expect(invoke).toHaveBeenCalledWith("commit_file", {
        from: "D:/out/x.part.mp4",
        to: "D:/out/x.mp4",
      });
    });

    it("cleans up a staging file there too, so a failed export leaves nothing", async () => {
      fs.remove.mockImplementationOnce(forbidden);
      await new TauriFs().remove("D:/out/x.part.mp4");
      expect(invoke).toHaveBeenCalledWith("remove_file", { path: "D:/out/x.part.mp4" });
    });

    it("does NOT reach for the native command on an ordinary failure", async () => {
      // The failure direction: a real ENOENT / permission error must still surface. Falling
      // back on ANY error would turn a genuine problem into a second, more confusing one.
      invoke.mockRejectedValueOnce(new Error("ENOENT: no such file or directory"));
      await expect(new TauriFs().rename("/a", "/b")).rejects.toThrow(/ENOENT/);
      expect(fs.rename).not.toHaveBeenCalled();
    });

    it("uses the native lease owner even when the path IS in plugin scope", async () => {
      await new TauriFs().rename("/home/me/a.part.mp4", "/home/me/a.mp4");
      expect(invoke).toHaveBeenCalledWith("commit_file", {
        from: "/home/me/a.part.mp4",
        to: "/home/me/a.mp4",
      });
      expect(fs.rename).not.toHaveBeenCalled();
    });
  });

  it("readDir narrows plugin entries to the FsLike shape", async () => {
    await expect(new TauriFs().readDir("/p")).resolves.toEqual([
      { name: "a.mp4", isDirectory: false },
      { name: "sub", isDirectory: true },
    ]);
  });

  it("delegates the remaining fs verbs to the plugin", async () => {
    const t = new TauriFs();
    await expect(t.exists("/p")).resolves.toBe(true);
    await expect(t.readTextFile("/p")).resolves.toBe("hello");
    await expect(t.readBytes("/p")).resolves.toEqual(new Uint8Array([1, 2, 3]));
    await t.writeTextFile("/p", "x");
    await t.writeBytes("/p", new Uint8Array([9]));
    await t.copyFile("/a", "/b");
    await t.rename("/a", "/b");
    await expect(t.downloadDir()).resolves.toBe("/Users/me/Downloads");
    expect(fs.writeTextFile).toHaveBeenCalledWith("/p", "x");
    expect(fs.copyFile).toHaveBeenCalledWith("/a", "/b");
    expect(invoke).toHaveBeenCalledWith("commit_file", { from: "/a", to: "/b" });
    expect(fs.rename).not.toHaveBeenCalled();
  });

  // A command the app does not register fails on every ask, and each window of a source would then be
  // extracted on its own (art-daddy/backlog#289).
  it("asks the native side for a file's change record, by a command the app registers", async () => {
    invoke.mockResolvedValueOnce("4:1:2:3:4");
    await expect(new TauriFs().fileRecord("/a.wav")).resolves.toBe("4:1:2:3:4");
    expect(invoke.mock.calls).toEqual([["file_record", { path: "/a.wav" }]]);
    const lib = readFileSync(resolve(__dirname, "../../src-tauri/src/lib.rs"), "utf8");
    expect(lib).toMatch(/generate_handler!\[[^\]]*\bjobs::file_record\b/);
  });

  // The plugin's `exists` is a sync command, run on the window's own thread; linking a folder asked it
  // hundreds of times per file and the window stopped answering (backlog#740).
  describe("whether files are there, asked off the window's thread", () => {
    it("asks for a whole list in ONE native call and answers in the order asked", async () => {
      invoke.mockResolvedValueOnce([true, false, true]);
      await expect(new TauriFs().existsMany(["/a", "/gone", "/c"])).resolves.toEqual([
        true,
        false,
        true,
      ]);
      expect(invoke.mock.calls).toEqual([["paths_exist", { paths: ["/a", "/gone", "/c"] }]]);
      expect(fs.exists).not.toHaveBeenCalled();
    });

    it("asks the same way for one path, and believes a no", async () => {
      invoke.mockResolvedValueOnce([false]);
      await expect(new TauriFs().exists("/gone")).resolves.toBe(false);
      expect(invoke).toHaveBeenCalledWith("paths_exist", { paths: ["/gone"] });
      expect(fs.exists).not.toHaveBeenCalled();
    });

    it("asks nothing for an empty list", async () => {
      await expect(new TauriFs().existsMany([])).resolves.toEqual([]);
      expect(invoke).not.toHaveBeenCalled();
      expect(fs.exists).not.toHaveBeenCalled();
    });

    it.each([
      [
        "refuses the command (an app without it)",
        () => invoke.mockRejectedValueOnce(new Error("command paths_exist not found")),
      ],
      ["answers too few", () => invoke.mockResolvedValueOnce([true])],
      [
        "answers something that is not a yes or no",
        () => invoke.mockResolvedValueOnce([true, "yes"]),
      ],
    ])("falls back to the plugin, path by path, when the app %s", async (_why, answer) => {
      answer();
      fs.exists.mockImplementation(async (...args: unknown[]) => args[0] === "/a");
      try {
        await expect(new TauriFs().existsMany(["/a", "/gone"])).resolves.toEqual([true, false]);
        expect(fs.exists.mock.calls).toEqual([["/a"], ["/gone"]]);
      } finally {
        fs.exists.mockImplementation(async () => true);
      }
    });

    // review-230 r3, finding 3: a folder the app may not read answered no, and a library behind it
    // was taken for no library at all and shown empty.
    it("tells a path the filesystem could not answer about from one that is not there", async () => {
      invoke.mockResolvedValueOnce([null, false, true]);
      await expect(new TauriFs().existsMany(["/denied", "/gone", "/c"])).resolves.toEqual([
        false,
        false,
        true,
      ]);
      invoke.mockResolvedValueOnce([null]);
      await expect(new TauriFs().existsSure("/denied/library.json")).rejects.toThrow(
        /could not tell whether \/denied\/library.json is there/,
      );
      invoke.mockResolvedValueOnce([false]);
      await expect(new TauriFs().existsSure("/gone")).resolves.toBe(false);
      invoke.mockResolvedValueOnce([true]);
      await expect(new TauriFs().existsSure("/c")).resolves.toBe(true);
      expect(invoke.mock.calls.map((c) => c[1])).toEqual([
        { paths: ["/denied", "/gone", "/c"] },
        { paths: ["/denied/library.json"] },
        { paths: ["/gone"] },
        { paths: ["/c"] },
      ]);
      expect(fs.exists).not.toHaveBeenCalled();
    });
  });
});

describe("makeTauriContext", () => {
  it("binds a store rooted at the project dir and a real command runner", async () => {
    const ctx = makeTauriContext("C:/projects/p1");
    expect(ctx.runner).toBeInstanceOf(TauriCommandRunner);
    // The store must be backed by the Tauri fs plugin, not a memory shim.
    await ctx.store.readText("C:/projects/p1/internals/timeline.json");
    expect(fs.readTextFile).toHaveBeenCalledWith("C:/projects/p1/internals/timeline.json");
  });

  it("roots artifacts inside the project dir it was given", () => {
    const ctx = makeTauriContext("C:/projects/p1");
    expect(ctx.store.artifactPath("gemini/x.jpg")).toContain("C:/projects/p1");
  });
});
