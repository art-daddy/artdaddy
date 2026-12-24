// art-daddy/backlog#757: when Windows' application control (Smart App Control or another app control policy) refused to
// start the app's own ffprobe, the agent was handed Windows' words ("spawn failed: An Application Control policy has
// blocked this file. (os error 4551)"), read them as the person's file being blocked and asked them for another copy,
// and the app said nothing. The refusal is served here as the app receives it: `sidecar_run` rejects with the system's
// words (sidecar_run.rs), in the English, German and Hungarian of the field rows, and the app's jobs end with the job
// supervisor's "could not start <program>: ..." (jobs.rs). Everything between that and the agent's reply is the real
// code: the runner (tauri.ts), the job runner (jobSupervisor.ts) and the tools through the agent's tool context.
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

interface SidecarCall {
  program: string;
  args: string[];
}
type SidecarAnswer = { code: number | null; stdout: string; stderr: string } | { refused: string };

const app = vi.hoisted(() => {
  /** Stands in for Tauri's Channel: nothing here sends progress. */
  class FakeChannel<T> {
    onmessage: (message: T) => void = () => undefined;
  }
  /** What the app does when the page asks it to start a packaged helper: refuse with the system's words, or run it. */
  const state: { answer: (call: SidecarCall) => SidecarAnswer } = {
    answer: () => ({ code: 0, stdout: "", stderr: "" }),
  };
  const invoke = vi.fn(async (cmd: string, args?: unknown): Promise<unknown> => {
    if (cmd === "sidecar_run") {
      const a = state.answer(args as SidecarCall);
      // A command that returns Err(String) rejects the page's call with that string (sidecar_run.rs: `spawn()` failed).
      if ("refused" in a) throw a.refused;
      return { ...a, progress_sent: 0 };
    }
    if (cmd === "sidecar_kill") return true;
    return undefined;
  });
  return { FakeChannel, state, invoke, reportAppError: vi.fn() };
});
const { reportAppError, invoke } = app;
vi.mock("../api/appEvents", async (orig) => ({
  ...(await orig<object>()),
  reportAppError: app.reportAppError,
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: app.invoke, Channel: app.FakeChannel }));
vi.mock("@tauri-apps/api/path", () => ({
  downloadDir: async () => "D:/Downloads",
  resolveResource: async (p: string) => `C:/Program Files/ArtDaddy/${p}`,
}));
vi.mock("@tauri-apps/plugin-fs", () => ({
  copyFile: vi.fn(),
  exists: vi.fn(async () => true),
  mkdir: vi.fn(),
  readDir: vi.fn(async () => []),
  readFile: vi.fn(),
  readTextFile: vi.fn(),
  stat: vi.fn(),
  writeFile: vi.fn(),
  writeTextFile: vi.fn(),
}));

import { createToolRegistry } from ".";
import { reasonOfError } from "../api/exportReason";
import { useProjectNotice } from "../store/projectNotice";
import { FakeJobs } from "../test/fakeJobs";
import { ExportMemFs, resetTestDocuments, seededCtx } from "../test/timelineKit";
import { loadTimeline } from "../timeline/engine";
import { clearDurationCache, clearHasAudioCache, clearHasVideoCache } from "../timeline/placement";
import { agentToolContext } from "./agentStore";
import { __resetHelperBlocked, blockedNotice, blockedReply, windowsBlocked } from "./helperBlocked";
import { runAsJob, supervisedRunner, type JobProgram } from "./jobSupervisor";
import { packagedSidecarName, SIDECAR_BINS } from "./sidecar";
import { joinPath } from "./store";
import { TauriCommandRunner } from "./tauri";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

/** Windows' words for error 4551 on an English PC, and on the German and Hungarian PCs of the field rows, as the app
 *  process hands them over: the system and its number in front (jobs.rs `system_error`). */
const BLOCKED: Record<string, string> = {
  en: "[windows 4551] An Application Control policy has blocked this file. (os error 4551)",
  de: "[windows 4551] Eine Anwendungssteuerungsrichtlinie hat diese Datei blockiert. (os error 4551)",
  hu: "[windows 4551] Egy alkalmazásvezérlési házirend letiltotta ezt a fájlt. (os error 4551)",
};
/** Any of Windows' own words for the refusal, in any of those languages: none may reach a reply. */
const WINDOWS_WORDS = /Application Control|Anwendungssteuerung|alkalmazásvezérlési|spawn failed/i;

const DIR = "D:/Projects/p1";
const VIDEO = "media_a";
const IMAGE = "media_img";

/** A probe of the person's video or picture by a helper that ran. */
function probeAnswer(args: string[]): SidecarAnswer {
  const file = args[args.length - 1] ?? "";
  const picture = file.endsWith(".png");
  if (args.includes("-print_format"))
    return {
      code: 0,
      stdout: JSON.stringify({
        format: {
          duration: picture ? undefined : "2.000000",
          format_name: picture ? "png_pipe" : "mov,mp4,m4a,3gp,3g2,mj2",
          size: "1000",
        },
        streams: [
          {
            codec_type: "video",
            codec_name: picture ? "png" : "h264",
            width: 640,
            height: 360,
            r_frame_rate: picture ? "25/1" : "30/1",
          },
        ],
      }),
      stderr: "",
    };
  if (args.includes("-select_streams"))
    return {
      code: 0,
      stdout: args[args.indexOf("-select_streams") + 1] === "v" ? "0\n" : "",
      stderr: "",
    };
  if (args.includes("format=duration")) return { code: 0, stdout: "2.000000\n", stderr: "" };
  return { code: 0, stdout: "", stderr: "" };
}

/** The app as it answers on a PC whose application control blocks `programs` (logical names) with `words`. */
function blocking(
  programs: readonly string[],
  words: string,
): (call: SidecarCall) => SidecarAnswer {
  const packaged = new Set(programs.map(packagedSidecarName));
  return (call) =>
    packaged.has(call.program)
      ? { refused: words }
      : call.program === packagedSidecarName("ffprobe")
        ? probeAnswer(call.args)
        : { code: 0, stdout: "", stderr: "" };
}

/** A project with a video and a picture in its library, run as the agent reaches its tools, on the app's own runner. */
async function project(): Promise<{
  run: (tool: string, args: Record<string, unknown>) => Promise<Any>;
  clips: () => Promise<number>;
}> {
  const fs = new ExportMemFs();
  fs.files.set(joinPath(DIR, "library/media_a.mp4"), "video bytes");
  fs.files.set(joinPath(DIR, "library/media_img.png"), "picture bytes");
  fs.files.set(
    joinPath(DIR, "internals/library.json"),
    JSON.stringify({
      version: 1,
      folders: [],
      clips: [
        { id: VIDEO, path: "library/media_a.mp4", filename: "clip.mp4", kind: "video" },
        { id: IMAGE, path: "library/media_img.png", filename: "logo.png", kind: "image" },
      ],
    }),
  );
  const { ctx, store } = await seededCtx(new TauriCommandRunner(), DIR, fs);
  const registry = createToolRegistry(() => agentToolContext(ctx));
  return {
    run: async (tool, args) => (await registry.run(tool, args)) as Any,
    clips: async () =>
      (await loadTimeline(store)).tracks.reduce((n, t) => n + (t.clips?.length ?? 0), 0),
  };
}

/** Everything a reply says, as the agent reads it. */
const said = (r: unknown): string => JSON.stringify(r);

/** The reply tells the agent it is Windows blocking ArtDaddy's own helper, not the file, and not to retry or to ask
 *  for another copy; and none of Windows' own words reach it. */
function expectBlockedReply(r: Any, helper = "video helper"): void {
  expect(r.ok, said(r)).toBe(false);
  const text = said(r);
  expect(text).toContain(
    `Windows blocked ArtDaddy's own ${helper} on this PC (os error 4551), not the file`,
  );
  expect(text).toMatch(/do not retry/i);
  expect(text).toMatch(/do not ask for another copy/i);
  expect(text).not.toMatch(WINDOWS_WORDS);
}

const notice = (): string | null => useProjectNotice.getState().message;
const reports = (): string[] => reportAppError.mock.calls.map((c) => String(c[0]));

beforeEach(() => {
  reportAppError.mockClear();
  invoke.mockClear();
  useProjectNotice.setState({ message: null });
  __resetHelperBlocked();
  clearHasAudioCache();
  clearHasVideoCache();
  clearDurationCache();
  app.state.answer = () => ({ code: 0, stdout: "", stderr: "" });
});
afterEach(async () => {
  await resetTestDocuments();
});

describe.each(Object.entries(BLOCKED))(
  "Windows refuses to start ArtDaddy's ffprobe (%s)",
  (_lang, words) => {
    it("inspect_media, add_clips and insert_clips say it is Windows blocking ArtDaddy's helper, not the file; one notice, one report", async () => {
      app.state.answer = blocking(["ffprobe"], words);
      const p = await project();
      const before = await p.clips();

      expectBlockedReply(await p.run("inspect_media", { media_ref: VIDEO }));
      expectBlockedReply(
        await p.run("add_clips", {
          entries: [{ media_ref: VIDEO, track_id: "v1", timeline_in: 0, timeline_out: 30 }],
        }),
      );
      expectBlockedReply(
        await p.run("insert_clips", { at: 0, track_id: "v1", entries: [{ media_ref: VIDEO }] }),
      );
      expectBlockedReply(await p.run("probe_media", { media_ref: VIDEO }));

      // Nothing was placed on the strength of a probe that never ran.
      expect(await p.clips()).toBe(before);
      // The person is told, in the app's own words, once (the notice holds one line).
      expect(notice()).toBe(blockedNotice("ffprobe"));
      expect(notice()).toMatch(
        /^Windows blocked ArtDaddy's video helper on this PC \(Smart App Control/,
      );
      expect(notice()).toMatch(/not your file/);
      // We are told once, in a category of our own, with the number and no words in the PC's language.
      expect(reports()).toEqual(["helper_blocked: ffprobe (start refused, os error 4551)"]);
    });
  },
);

describe.each(Object.entries(BLOCKED))(
  "Windows refuses to start ArtDaddy's ffmpeg, ffprobe runs (%s)",
  (_lang, words) => {
    it("clip_video, crop_image and run_ffmpeg say the same, and the report names ffmpeg", async () => {
      app.state.answer = blocking(["ffmpeg"], words);
      const p = await project();

      expectBlockedReply(
        await p.run("clip_video", {
          media_ref: VIDEO,
          start_s: 0,
          end_s: 1,
          output_name: "cut.mp4",
        }),
      );
      expectBlockedReply(
        await p.run("crop_image", { media_ref: IMAGE, bbox: { x: 0, y: 0, w: 10, h: 10 } }),
      );
      expectBlockedReply(
        await p.run("run_ffmpeg", {
          inputs: [VIDEO],
          args: ["-i", "{in0}", "{out}"],
          output_name: "o.mp4",
        }),
      );

      expect(notice()).toBe(blockedNotice("ffmpeg"));
      expect(reports()).toEqual(["helper_blocked: ffmpeg (start refused, os error 4551)"]);
    });
  },
);

describe("what Windows did not block keeps its own words", () => {
  it("a damaged file stays the file's: ffprobe ran and said why, and nobody is told of a block", async () => {
    app.state.answer = (call) =>
      call.program === packagedSidecarName("ffprobe")
        ? {
            code: 1,
            stdout: "",
            stderr:
              "[mov,mp4,m4a,3gp,3g2,mj2 @ 000001] moov atom not found\nC:/x/clip.mp4: Invalid data found when processing input",
          }
        : { code: 0, stdout: "", stderr: "" };
    const p = await project();

    const looked = await p.run("inspect_media", { media_ref: VIDEO });
    expect(looked.ok).toBe(false);
    expect(said(looked)).toMatch(/moov atom not found/);
    const placed = await p.run("add_clips", {
      entries: [{ media_ref: VIDEO, track_id: "v1", timeline_in: 0, timeline_out: 30 }],
    });
    expect(said(placed)).toMatch(/couldn't probe .* \(ffprobe: .*moov atom not found/);
    for (const r of [looked, placed]) expect(said(r)).not.toMatch(/Windows blocked/);
    expect(notice()).toBeNull();
    expect(reports()).toEqual([]);
  });

  it.each([
    [
      "a helper that is not there",
      "[windows 2] The system cannot find the file specified. (os error 2)",
    ],
    ["access denied", "[windows 5] Access is denied. (os error 5)"],
    [
      "not a program Windows can run",
      "[windows 193] %1 is not a valid Win32 application. (os error 193)",
    ],
    [
      "a command line too long",
      "[windows 206] The filename or extension is too long. (os error 206)",
    ],
    ["the app's own refusal", "'artdaddy-ffprobe' is not a bundled program"],
  ])(
    "a start refused for another reason (%s) is handed on as it always was",
    async (_why, words) => {
      app.state.answer = blocking(["ffprobe"], words);
      const p = await project();
      const r = await p.run("inspect_media", { media_ref: VIDEO });
      expect(r).toEqual({ ok: false, error: `spawn failed: ${words}` });
      expect(notice()).toBeNull();
      expect(reports()).toEqual([]);
    },
  );
});

describe("the runner: every helper the app starts", () => {
  it.each([...SIDECAR_BINS])(
    "%s refused by Windows' application control is told, not handed on",
    async (program) => {
      app.state.answer = () => ({ refused: BLOCKED.de });
      const r = await new TauriCommandRunner().run(program, ["-version"]);
      expect(r.code).not.toBe(0);
      expect(r.stdout).toBe("");
      expect(r.stderr).toBe(
        blockedReply(program, {
          code: -1,
          stdout: "",
          stderr: `could not start ${program}: ${BLOCKED.de}`,
        }),
      );
      expect(r.stderr).toMatch(/^Windows blocked ArtDaddy's own /);
      expect(r.stderr).not.toMatch(WINDOWS_WORDS);
      expect(notice()).toBe(blockedNotice(program));
      expect(reports()).toEqual([`helper_blocked: ${program} (start refused, os error 4551)`]);
    },
  );

  it("one ended by Windows' code integrity before it printed a word (0xC0E90002) is told the same", async () => {
    app.state.answer = () => ({ code: 0xc0e90002 - 2 ** 32, stdout: "", stderr: "" });
    const r = await new TauriCommandRunner().run("ffprobe", ["-version"]);
    expect(r.stderr).toContain(
      "Windows blocked ArtDaddy's own video helper on this PC (exit 0xC0E90002)",
    );
    expect(reports()).toEqual(["helper_blocked: ffprobe (exit 0xC0E90002)"]);
  });

  it("a report that cannot be made never keeps the run from ending, by either door", async () => {
    const ended = <T>(p: Promise<T>): Promise<T | "never ended"> =>
      Promise.race([
        p,
        new Promise<"never ended">((r) => setTimeout(() => r("never ended"), 2000)),
      ]);
    reportAppError.mockImplementation(() => {
      throw new Error("the app's events cannot be sent");
    });
    app.state.answer = () => ({ refused: BLOCKED.hu });
    const run = await ended(new TauriCommandRunner().run("ffprobe", []));
    expect(run).toMatchObject({
      code: -1,
      stderr: expect.stringMatching(/^Windows blocked ArtDaddy's own video helper/),
    });

    const jobs = new FakeJobs();
    jobs.onStart = (s) => jobs.exit(s.id, null, `could not start ffmpeg: ${BLOCKED.hu}`);
    const job = await ended(
      runAsJob(jobs, { id: "e2", lane: "export", program: "ffmpeg", args: [], meta: {} }),
    );
    expect(job).toMatchObject({
      code: -1,
      stderr: expect.stringMatching(/^Windows blocked ArtDaddy's own video helper/),
    });
    // The person is still told.
    expect(notice()).toBe(blockedNotice("ffmpeg"));
  });

  it("a helper that ran keeps what it said, whatever its exit, and a block is reported once per kind", async () => {
    // A Windows error status after the helper printed something: its own code ran, so it is its failure.
    app.state.answer = () => ({
      code: 0xc0e90002 - 2 ** 32,
      stdout: "",
      stderr: "ffprobe version 7.1",
    });
    const ran = await new TauriCommandRunner().run("ffprobe", ["-version"]);
    expect(ran).toEqual({ code: 0xc0e90002 - 2 ** 32, stdout: "", stderr: "ffprobe version 7.1" });
    expect(notice()).toBeNull();

    app.state.answer = () => ({ refused: BLOCKED.en });
    for (let i = 0; i < 5; i++) await new TauriCommandRunner().run("ffprobe", []);
    await new TauriCommandRunner().run("ffmpeg", []);
    expect(reports()).toEqual([
      "helper_blocked: ffprobe (start refused, os error 4551)",
      "helper_blocked: ffmpeg (start refused, os error 4551)",
    ]);
  });

  it("is read by the error number, never by the words, for every number a start can be refused with", async () => {
    // In the German and Hungarian of the field rows only the number can say it. (English words that name the policy
    // are read too, by the same rule, for a refusal that carries no number.) Both edges of each range, and any number.
    const number = fc.oneof(
      fc.integer({ min: 4540, max: 4610 }),
      fc.integer({ min: 1250, max: 1270 }),
      fc.integer({ min: 1, max: 20_000 }),
    );
    await fc.assert(
      fc.asyncProperty(number, fc.constantFrom(BLOCKED.de, BLOCKED.hu), async (os, blocked) => {
        reportAppError.mockClear();
        useProjectNotice.setState({ message: null });
        __resetHelperBlocked();
        // Windows' words of one refusal, with the number of another: the number decides.
        const refused = blocked.replaceAll("4551", String(os));
        app.state.answer = () => ({ refused });
        const r = await new TauriCommandRunner().run("ffprobe", []);
        const isBlock = (os >= 4550 && os <= 4599) || os === 1260;
        expect(r.stderr.startsWith("Windows blocked ArtDaddy's own video helper")).toBe(isBlock);
        expect(notice() !== null).toBe(isBlock);
        expect(reports().length).toBe(isBlock ? 1 : 0);
        if (isBlock) expect(r.stderr).toContain(`(os error ${os})`);
        // An export that ends on that refusal is told as blocked exactly then, in the page's words or in the app process's own.
        for (const words of [r.stderr, `could not start ffmpeg: ${refused}`])
          expect(
            reasonOfError(`ffmpeg render failed (code=-1): ${words}`) === "helper_blocked",
            words,
          ).toBe(isBlock);
      }),
      { numRuns: 300 },
    );
  });
});

describe("the words", () => {
  it("pass whole through the smallest cut any tool makes of a failed run's words, for every helper and every block", () => {
    const hows = [
      {
        code: -1,
        stdout: "",
        stderr:
          "could not start x: An Application Control policy has blocked this file. (os error 4599)",
      },
      {
        code: -1,
        stdout: "",
        stderr: "could not start x: This program is blocked by group policy. (os error 1260)",
      },
      { code: -1, stdout: "", stderr: "could not start x: blocked by Smart App Control" },
      { code: 0xc0e9ffff - 2 ** 32, stdout: "", stderr: "" },
    ];
    for (const program of SIDECAR_BINS)
      for (const run of hows) {
        const reply = windowsBlocked(program, run)!.stderr;
        expect(reply.length, reply).toBeLessThanOrEqual(160); // placement.ts probeFail keeps 160 characters
        expect(reply).not.toMatch(/\n/); // one line: a tool that keeps the last line keeps all of it
        expect(blockedNotice(program)).toMatch(
          /^Windows blocked ArtDaddy's .+ on this PC \(Smart App Control/,
        );
      }
  });
});

describe("the app's jobs", () => {
  const refusedJob = (program: string): string => `could not start ${program}: ${BLOCKED.hu}`;

  it("an export's ffmpeg the app could not start is told as the page's runs are", async () => {
    const jobs = new FakeJobs();
    jobs.onStart = (s) => jobs.exit(s.id, null, refusedJob(s.program));
    const runner = supervisedRunner(new TauriCommandRunner(), jobs, {
      id: "export-1",
      lane: "export",
      meta: { kind: "export" },
    });
    const r = await runner.run("ffmpeg", ["-i", "a.mp4", "out.mp4"]);
    expect(r.stderr).toBe(
      blockedReply("ffmpeg", { code: -1, stdout: "", stderr: refusedJob("ffmpeg") }),
    );
    expect(r.stderr).not.toMatch(WINDOWS_WORDS);
    // The card and the assistant read why the export failed off that text (art-daddy/backlog#792).
    expect(reasonOfError(`ffmpeg render failed (code=${r.code}): ${r.stderr}`)).toBe(
      "helper_blocked",
    );
    expect(notice()).toBe(blockedNotice("ffmpeg"));
    expect(reports()).toEqual(["helper_blocked: ffmpeg (start refused, os error 4551)"]);
  });

  it("the speech engine's job is left to the speech engine, which reads how its own start ended", async () => {
    const jobs = new FakeJobs();
    jobs.onStart = (s) => jobs.exit(s.id, null, refusedJob(s.program));
    const r = await runAsJob(jobs, {
      id: "w1",
      lane: "w1",
      program: "whisper-cli" as JobProgram,
      args: [],
      meta: {},
    });
    // As it always was: speechEngineStart.ts reads these words (speech_engine_blocked, its own notice).
    expect(r).toEqual({ code: -1, stdout: "", stderr: refusedJob("whisper-cli") });
    expect(notice()).toBeNull();
    expect(reports()).toEqual([]);
  });

  it("a job that ran and failed keeps its words", async () => {
    const jobs = new FakeJobs();
    jobs.onStart = (s) =>
      jobs.exit(
        s.id,
        1,
        "Error while decoding stream #0:0: Invalid data found when processing input",
      );
    const r = await runAsJob(jobs, {
      id: "e1",
      lane: "export",
      program: "ffmpeg",
      args: [],
      meta: {},
    });
    expect(r).toEqual({
      code: 1,
      stdout: "",
      stderr: "Error while decoding stream #0:0: Invalid data found when processing input",
    });
    expect(notice()).toBeNull();
  });
});
