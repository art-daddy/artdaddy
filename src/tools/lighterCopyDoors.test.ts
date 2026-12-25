// No process can be given a lighter copy of a video to read (copyFolders.ts, art-daddy/backlog#335): both doors the app
// starts a process by refuse it before anything starts, and so does what an export hands over beside its command. A file
// is one by where it lies: a person's own video or text that only sounds like one goes through both, and with the
// setting off everything does. That there are only these two doors is helperBlocked.conformance.test.ts's to say.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { lighterRel } from "../preview/lighterCopy";
import { LIGHTER_ROOT, LighterDisk } from "../test/lighterDisk";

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

const { _resetAppCaches, lighterCacheFor } = await import("./appCache");
const { TauriCommandRunner } = await import("./tauri");
const { BROWSER_BIN, SIDECAR_BINS } = await import("./sidecar");
const { EXPORT_PROTOCOL_VERSION, JOB_PROGRAMS, jobSupervisor, __resetJobSupervisor } =
  await import("./jobSupervisor");
type Supervisor = NonNullable<Awaited<ReturnType<typeof jobSupervisor>>>;

const ORIGINAL = "C:/Users/me/Videos/holiday.mp4";
const COPY = `${LIGHTER_ROOT}/${lighterRel("media:holiday:900")}`;
/** The same copy while ffmpeg writes it. */
const UNFINISHED = COPY.replace(/\.mp4$/, ".tmp-a1b2c3.mp4");
/** A person's own video that has a copy's name. */
const NAMESAKE = `C:/Users/me/Videos/${COPY.slice(COPY.lastIndexOf("/") + 1)}`;

/** The app with the setting on, as far as a process can tell: the folder of the copies was opened. */
const turnOn = () => lighterCacheFor(new LighterDisk());
afterEach(_resetAppCaches);

/** The commands that read a file, each way one is named in a command of this app. */
const reads = (file: string): string[][] => [
  ["-i", file, "C:/out.mp4"],
  ["-v", "error", "-show_format", "-i", file],
  ["-ss", "4", "-i", ORIGINAL, "-i", file.replace(/\//g, "\\"), "-frames:v", "1", "C:/look.png"],
];

describe("the page's runner", () => {
  beforeEach(() => void (asked.length = 0));

  // The browser is given a page's address and no file (tauri.ts `build`).
  const programs = [...SIDECAR_BINS].filter((program) => program !== BROWSER_BIN);
  it.each(programs)("starts no %s that would read one, and says why", async (program) => {
    await turnOn();
    for (const file of [COPY, UNFINISHED])
      for (const args of reads(file)) {
        const ran = await new TauriCommandRunner().run(program, args);
        expect(ran.code, args.join(" ")).toBe(-1);
        expect(ran.stderr).toMatch(/lighter copy/);
      }
    expect(asked).toEqual([]);
    for (const file of [ORIGINAL, NAMESAKE])
      for (const args of reads(file))
        expect(await new TauriCommandRunner().run(program, args)).toMatchObject({ stdout: "ran" });
  });

  it.each(programs)("starts every %s while the setting is off", async (program) => {
    for (const file of [NAMESAKE, COPY])
      for (const args of [...reads(file), ["-i", ORIGINAL, "-vf", `drawtext=text='${file}'`, "o"]])
        expect(await new TauriCommandRunner().run(program, args)).toMatchObject({ stdout: "ran" });
  });

  it("starts the ffmpeg that writes one", async () => {
    await turnOn();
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
  /** What an export lays down for its processes beside its command. */
  const staged = (name: string, content: string) =>
    jobs.delivery!.stageScratch("export-1", [{ name, content }], []);
  /** Every way a file reaches an export's processes. */
  const WAYS: Record<string, (file: string) => Promise<unknown>> = {
    "its command": (file) => jobs.submit({ ...job, args: ["-i", file, "C:/stage.mp4"] }),
    "a later step": (file) =>
      jobs.submit({ ...job, steps: [job.args, ["-i", file, "C:/stage.mp4"]] }),
    "the command of its sound": (file) =>
      jobs.submit({ ...job, meta: { renderAudio: { args: ["-i", file, "C:/sound.nut"] } } }),
    "a list it reads": (file) =>
      staged("list.txt", `ffconcat version 1.0\nfile 'part 1.nut'\nfile '${file}'\n`),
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

  /** Every way something a person wrote does. */
  const TEXTS: Record<string, (text: string) => Promise<unknown>> = {
    "a caption": (text) =>
      staged("captions.ass", `Dialogue: 0,0:00:00.00,0:00:04.00,Default,,0,0,0,,${text}\n`),
    "a title in its command": (text) =>
      jobs.submit({ ...job, args: ["-i", ORIGINAL, "-vf", `drawtext=text='${text}'`, "C:/o.mp4"] }),
    "the plan it keeps": (text) => jobs.submit({ ...job, meta: { plan: { title: text } } }),
    "the name of what it makes": (text) =>
      jobs.delivery!.prepare("export-1", "C:/proj", "C:/stage.mp4", `C:/${text}`, {
        kind: "render",
        paths: [ORIGINAL],
      }),
  };

  it.each(Object.keys(WAYS))("refuse one as %s, and hand nothing over", async (way) => {
    await turnOn();
    for (const file of [COPY, UNFINISHED, COPY.replace(/\//g, "\\")])
      await expect(WAYS[way](file), file).rejects.toThrow(/lighter copy/);
    expect(asked).toEqual([]);
    for (const file of [ORIGINAL, NAMESAKE]) {
      asked.length = 0;
      await WAYS[way](file);
      expect(asked.length, `${file} is refused too`).toBeGreaterThan(0);
    }
  });

  it.each(Object.keys({ ...WAYS, ...TEXTS }))(
    "take anything as %s while the setting is off",
    async (way) => {
      for (const said of [NAMESAKE, NAMESAKE.slice(NAMESAKE.lastIndexOf("/") + 1), COPY]) {
        asked.length = 0;
        await { ...WAYS, ...TEXTS }[way](said);
        expect(asked.length, said).toBeGreaterThan(0);
      }
    },
  );

  it.each(Object.keys(TEXTS))("take a text that names one as %s, for it is a text", async (way) => {
    await turnOn();
    await TEXTS[way](COPY);
    expect(asked.length).toBeGreaterThan(0);
  });

  it("are the same for every program they start", async () => {
    await turnOn();
    for (const program of JOB_PROGRAMS)
      await expect(
        jobs.submit({ ...job, program, args: ["-i", COPY, "C:/out"] }),
        program,
      ).rejects.toThrow(/lighter copy/);
    expect(asked).toEqual([]);
  });
});
