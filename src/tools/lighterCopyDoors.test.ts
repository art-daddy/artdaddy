// No process can be given a lighter copy of a video to read (preview/lighterCopy.ts, art-daddy/backlog#335): both doors
// the app starts a process by refuse it before anything starts, and so does what an export hands over beside its
// command. That there are only these two doors is helperBlocked.conformance.test.ts's to say.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { lighterRel } from "../preview/lighterCopy";

/** What the app process was asked to do. */
const asked: string[] = [];
vi.mock("@tauri-apps/api/core", () => ({
  invoke: async (cmd: string): Promise<unknown> => {
    asked.push(cmd);
    if (cmd === "sidecar_run") return { code: 0, stdout: "ran", stderr: "", progress_sent: 0 };
    if (cmd === "jobs_export_protocol") return EXPORT_PROTOCOL_VERSION;
    return undefined;
  },
  Channel: class {
    onmessage = (): void => undefined;
  },
}));
vi.mock("@tauri-apps/api/event", () => ({ listen: async () => () => undefined }));
vi.mock("@tauri-apps/api/path", () => ({
  downloadDir: async () => "C:/Users/me/Downloads",
  resolveResource: async (p: string) => `C:/app/${p}`,
}));
vi.mock("@tauri-apps/plugin-fs", () => ({
  copyFile: vi.fn(),
  exists: vi.fn(async () => true),
  mkdir: vi.fn(),
  readDir: vi.fn(),
  readFile: vi.fn(),
  readTextFile: vi.fn(),
  remove: vi.fn(),
  rename: vi.fn(),
  writeFile: vi.fn(),
  writeTextFile: vi.fn(),
}));

const { TauriCommandRunner } = await import("./tauri");
const { BROWSER_BIN, SIDECAR_BINS } = await import("./sidecar");
const { EXPORT_PROTOCOL_VERSION, JOB_PROGRAMS, jobSupervisor, __resetJobSupervisor } =
  await import("./jobSupervisor");
type Supervisor = NonNullable<Awaited<ReturnType<typeof jobSupervisor>>>;

const ORIGINAL = "C:/Users/me/Videos/holiday.mp4";
const COPY = `C:/Users/me/AppData/Local/app/lighter/${lighterRel("media:holiday:900")}`;
/** The same copy while ffmpeg writes it. */
const UNFINISHED = COPY.replace(/\.mp4$/, ".tmp-a1b2c3.mp4");

/** The commands that read a file, each way one is named in a command of this app. */
const reads = (file: string): string[][] => [
  ["-i", file, "C:/out.mp4"],
  ["-v", "error", "-show_format", "-i", file],
  ["-filter_complex", `movie='${file.replace(/:/g, "\\:")}'[v]`, "-map", "[v]", "C:/out.mp4"],
  ["-ss", "4", "-i", ORIGINAL, "-i", file.replace(/\//g, "\\"), "-frames:v", "1", "C:/look.png"],
];

describe("the page's runner", () => {
  beforeEach(() => void (asked.length = 0));

  // The browser is given a page's address and no file (tauri.ts `build`).
  const programs = [...SIDECAR_BINS].filter((program) => program !== BROWSER_BIN);
  it.each(programs)("starts no %s that would read one, and says why", async (program) => {
    for (const file of [COPY, UNFINISHED])
      for (const args of reads(file)) {
        const ran = await new TauriCommandRunner().run(program, args);
        expect(ran.code, args.join(" ")).toBe(-1);
        expect(ran.stderr).toMatch(/lighter copy/);
      }
    expect(asked).toEqual([]);
    for (const args of reads(ORIGINAL))
      expect(await new TauriCommandRunner().run(program, args)).toMatchObject({ stdout: "ran" });
  });

  it("starts the ffmpeg that writes one", async () => {
    const made = await new TauriCommandRunner().run("ffmpeg", ["-i", ORIGINAL, "-an", UNFINISHED]);
    expect(made).toMatchObject({ code: 0, stdout: "ran" });
  });
});

describe("the app's jobs", () => {
  const page = window as unknown as Record<string, unknown>;
  let jobs: Supervisor;
  beforeEach(async () => {
    page.__TAURI_INTERNALS__ = {};
    __resetJobSupervisor();
    jobs = (await jobSupervisor())!;
    asked.length = 0;
  });
  afterEach(() => {
    delete page.__TAURI_INTERNALS__;
    __resetJobSupervisor();
  });

  const job = {
    id: "export-1",
    lane: "export",
    program: "ffmpeg" as const,
    args: ["-i", ORIGINAL, "C:/stage.mp4"],
    meta: {},
  };
  /** Every way a file reaches an export's processes. */
  const WAYS: Record<string, (file: string) => Promise<unknown>> = {
    "its command": (file) => jobs.submit({ ...job, args: ["-i", file, "C:/stage.mp4"] }),
    "a later step": (file) =>
      jobs.submit({ ...job, steps: [job.args, ["-i", file, "C:/stage.mp4"]] }),
    "the command of its sound": (file) =>
      jobs.submit({ ...job, meta: { audio: { args: ["-i", file, "C:/sound.nut"] } } }),
    "the plan it keeps": (file) => jobs.submit({ ...job, meta: { plan: { sources: [file] } } }),
    "a list it reads": (file) =>
      jobs.delivery!.stageScratch(
        "export-1",
        [{ name: "list.txt", content: `ffconcat version 1.0\nfile '${file}'\n` }],
        [],
      ),
    "a file laid beside it": (file) =>
      jobs.delivery!.stageScratch("export-1", [{ name: "a.ass", content: "" }], [file]),
    "the files it is made of": (file) =>
      jobs.delivery!.prepare("export-1", "C:/proj", "C:/stage.mp4", "C:/out.mp4", {
        kind: "render",
        paths: [ORIGINAL, file],
      }),
    "the file it copies": (file) =>
      jobs.delivery!.prepare("export-1", "C:/proj", "C:/stage.mp4", "C:/out.mp4", {
        kind: "copy",
        path: file,
        media_ref: "holiday",
      }),
  };

  it.each(Object.keys(WAYS))("refuse one as %s, and hand nothing over", async (way) => {
    for (const file of [COPY, UNFINISHED, COPY.replace(/\//g, "\\")])
      await expect(WAYS[way](file), file).rejects.toThrow(/lighter copy/);
    expect(asked).toEqual([]);
    await WAYS[way](ORIGINAL);
    expect(asked.length, "the original is refused too").toBeGreaterThan(0);
  });

  it("are the same for every program they start", async () => {
    for (const program of JOB_PROGRAMS)
      await expect(
        jobs.submit({ ...job, program, args: ["-i", COPY, "C:/out"] }),
        program,
      ).rejects.toThrow(/lighter copy/);
    expect(asked).toEqual([]);
  });
});
