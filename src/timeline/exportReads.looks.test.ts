// A look and a working render read their sources through the same door as an export's preparation (exportReads.ts, for its deadline
// and its Stop: render.ts `resolveClipSources`, `loadForRender`), but they are no export. The app must start their processes as it
// always did, at the window's speed, never owned by the app and at full speed as it starts an export's (art-daddy/backlog#474: the
// owner's "Full speed always" is about exports). The confirmation of #160's round 2 found the door itself marking every read as the
// export's: inspect_timeline on a HEIC photo asked the app for its ffprobe and its ffmpeg with `exportWork`, and on a sound clip for
// its ffprobe (round 3 of #160's review). These drive the real looks, the real working render and the real import of a file through
// the real resolver, on the app's own runner (tauri.ts) with the app's IPC intercepted, and read what every run asked the app for.
import { beforeEach, describe, expect, it, vi } from "vitest";

/** The app on the other side of the IPC: every run the page asked it to start, as it received the request, and what its ffprobe and
 *  ffmpeg do (set by each test). */
const app = vi.hoisted(() => {
  class FakeChannel<T> {
    onmessage: (message: T) => void = () => undefined;
  }
  type Run = { program: string; args: string[]; exportWork?: boolean };
  return {
    FakeChannel,
    runs: [] as Run[],
    answer: async (_run: Run): Promise<{ code: number; stdout: string; stderr: string }> => ({
      code: 0,
      stdout: "",
      stderr: "",
    }),
  };
});

vi.mock("@tauri-apps/api/core", () => ({
  invoke: async (command: string, args: unknown) => {
    if (command === "sidecar_run") {
      const run = args as (typeof app.runs)[number];
      app.runs.push(run);
      return { ...(await app.answer(run)), progress_sent: 0 };
    }
    return command === "sidecar_kill" ? true : undefined;
  },
  Channel: app.FakeChannel,
  convertFileSrc: (path: string) => path,
}));
vi.mock("@tauri-apps/api/path", () => ({
  resolveResource: async (path: string) => `C:/app/${path}`,
  downloadDir: async () => "D:/Downloads",
}));
vi.mock("@tauri-apps/api/event", () => ({ listen: async () => () => undefined }));
// The project's files live in the test's own filesystem: the app's file system is never asked.
vi.mock("@tauri-apps/plugin-fs", () => {
  const unused = async () => {
    throw new Error("the app's file system is not used here");
  };
  return {
    copyFile: unused,
    exists: unused,
    mkdir: unused,
    readDir: unused,
    readFile: unused,
    readTextFile: unused,
    remove: unused,
    rename: unused,
    stat: unused,
    writeFile: unused,
    writeTextFile: unused,
  };
});

import { processImportedMedia } from "../preview/mediaProxy";
import { ExportMemFs } from "../test/timelineKit";
import { exportRunner } from "../tools/command";
import type { ClientToolContext } from "../tools/context";
import { inspectColorTool, inspectTimelineTool } from "../tools/inspect";
import { joinPath, ProjectStoreAccess } from "../tools/store";
import { TauriCommandRunner } from "../tools/tauri";
import type { Timeline } from "./model";
import { clearHasAudioCache } from "./placement";
import { renderTimelineTool, resolveClipSources } from "./render";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

const DIR = "C:/proj";
const PHOTO = joinPath(DIR, "library/photo.heic");
const MUSIC = joinPath(DIR, "library/music.m4a");
const TALK = joinPath(DIR, "library/talk.mp4");

const span = { timeline_in: 0, timeline_out: 60 };
const photo = { id: "photo", kind: "image", media_ref: "library/photo.heic", ...span };
const music = {
  id: "music",
  kind: "audio",
  media_ref: "library/music.m4a",
  source_in: 0,
  source_out: 60,
  ...span,
};
/** A video placed with its sound: the picture and the sound are two clips of one file, linked. */
const talk = {
  id: "talk",
  kind: "video",
  media_ref: "library/talk.mp4",
  source_in: 0,
  source_out: 60,
  link_group: "g1",
  ...span,
};
const talkSound = { ...talk, id: "talk-sound", kind: "audio" };

/** A project whose timeline holds `clips`, each on its own track, on the app's own runner. Its files are on disk, and nothing about
 *  them is known yet (no picture decoded, no sound probed): what a look does after the app starts. */
function project(...clips: Record<string, unknown>[]): ClientToolContext {
  const fs = new ExportMemFs();
  for (const file of [PHOTO, MUSIC, TALK]) fs.files.set(file, `the bytes of ${file}`);
  const timeline = {
    units: "frames",
    canvas: { width: 320, height: 180, fps: 30 },
    tracks: clips.map((clip, z) => ({
      id: `t${z}`,
      kind: clip.kind === "audio" ? "audio" : "video",
      z,
      clips: [clip],
    })),
    failures: [],
  };
  fs.files.set(joinPath(DIR, "internals/timeline.json"), JSON.stringify(timeline));
  // The app's ffprobe and ffmpeg as the shipped ones answer for these files: the photo is one picture, the music and the video have
  // sound, and ffmpeg writes the file it is asked for.
  app.answer = async ({ program, args }) => {
    const target = args.at(-1) ?? "";
    if (program.endsWith("ffmpeg")) {
      await fs.writeTextFile(target, "what ffmpeg made");
      return { code: 0, stdout: "", stderr: "" };
    }
    if (args.some((arg) => arg.startsWith("stream=index,id")))
      return {
        code: 0,
        stdout: JSON.stringify({ streams: [{ index: 0, id: "0x1", disposition: { default: 1 } }] }),
        stderr: "",
      };
    const at = args.indexOf("-select_streams");
    if (at >= 0) {
      const has = args[at + 1] === "a" ? target !== PHOTO : target !== MUSIC;
      return { code: 0, stdout: has ? "0\n" : "", stderr: "" };
    }
    return {
      code: 0,
      stdout: JSON.stringify({
        streams: [
          {
            codec_type: "video",
            codec_name: "h264",
            width: 320,
            height: 180,
            avg_frame_rate: "30/1",
          },
          { codec_type: "audio", codec_name: "aac" },
        ],
        format: { format_name: "mov,mp4,m4a,3gp,3g2,mj2", duration: "2" },
      }),
      stderr: "",
    };
  };
  return { store: new ProjectStoreAccess(DIR, fs), runner: new TauriCommandRunner() };
}

/** Whether the page asked the app to run `program` on `file`. */
const asked = (program: "ffprobe" | "ffmpeg", file: string): boolean =>
  app.runs.some((run) => run.program === `artdaddy-${program}` && run.args.includes(file));

/** Every run the page asked for as the export's own: the app starts those owned by the app and at full speed. */
const asTheExports = (): string[] =>
  app.runs
    .filter((run) => "exportWork" in run)
    .map((run) => `${run.program} ${run.args.join(" ")}`);

/** The sound probe the resolver runs on a file (placement.ts `sourceHasAudio`). */
const soundProbed = (file: string): boolean =>
  app.runs.some(
    (run) =>
      run.program === "artdaddy-ffprobe" &&
      run.args.at(-1) === file &&
      run.args[run.args.indexOf("-select_streams") + 1] === "a",
  );

beforeEach(() => {
  app.runs.length = 0;
  clearHasAudioCache();
});

describe("a look and a working render are no export: the app starts their processes as it always did", () => {
  it("inspect_timeline on a HEIC photo: its picture is read and decoded for the look, and neither run is the export's", async () => {
    const result = (await inspectTimelineTool({ start_frame: 0 }, project(photo))) as Any;
    expect(result.ok, JSON.stringify(result)).toBe(true);
    expect(asked("ffprobe", PHOTO), "the photo's pictures were read").toBe(true);
    expect(asked("ffmpeg", PHOTO), "the photo was decoded").toBe(true);
    expect(asTheExports(), "a look's process started as the export's").toEqual([]);
  });

  it("inspect_timeline on a sound clip: its sound is probed for the look, not as the export's", async () => {
    await inspectTimelineTool({ start_frame: 0 }, project(music));
    expect(soundProbed(MUSIC), "the music's sound was probed").toBe(true);
    expect(asTheExports(), "a look's process started as the export's").toEqual([]);
  });

  it("inspect_timeline on a video placed with its sound: the sound is probed and the frame drawn, neither as the export's", async () => {
    const result = (await inspectTimelineTool({ start_frame: 0 }, project(talk, talkSound))) as Any;
    expect(result.ok, JSON.stringify(result)).toBe(true);
    expect(soundProbed(TALK), "the video's sound was probed").toBe(true);
    expect(asked("ffmpeg", TALK), "the frame was drawn from the video").toBe(true);
    expect(asTheExports(), "a look's process started as the export's").toEqual([]);
  });

  it("inspect_color on a HEIC photo's clip: its picture is decoded for the look, not as the export's", async () => {
    await inspectColorTool({ clip_id: "photo" }, project(photo));
    expect(asked("ffprobe", PHOTO), "the photo's pictures were read").toBe(true);
    expect(asked("ffmpeg", PHOTO), "the photo was decoded").toBe(true);
    expect(asTheExports(), "a look's process started as the export's").toEqual([]);
  });

  it("the working render: every source's read and the render itself, none as the export's", async () => {
    await renderTimelineTool({}, project(photo, music, talk, talkSound));
    expect(asked("ffmpeg", PHOTO), "the photo was decoded").toBe(true);
    expect(soundProbed(MUSIC), "the music's sound was probed").toBe(true);
    expect(soundProbed(TALK), "the video's sound was probed").toBe(true);
    expect(
      app.runs.some(
        (run) =>
          run.program === "artdaddy-ffmpeg" && run.args.at(-1)?.includes("renderer/final") === true,
      ),
      "the working render ran",
    ).toBe(true);
    expect(asTheExports(), "a working render's process started as the export's").toEqual([]);
  });

  it("a file brought into the project: its poster and the photo's stand-in are made as they always were, not as the export's", async () => {
    const ctx = project();
    await processImportedMedia(ctx.store, ctx.runner, "library/talk.mp4");
    await processImportedMedia(ctx.store, ctx.runner, "library/photo.heic");
    expect(asked("ffmpeg", TALK), "the video's poster was made").toBe(true);
    expect(asked("ffmpeg", PHOTO), "the photo was decoded").toBe(true);
    expect(asTheExports(), "a poster's process started as the export's").toEqual([]);
  });

  // The other direction, so the reads above cannot pass for a page that never says it at all: the very same reads, through the same
  // resolver, in a context an export owns, are the export's, every one.
  it("the same reads, in a context an export owns, are every one the export's", async () => {
    const ctx = project(photo, music);
    const timeline = JSON.parse(
      await ctx.store.readText(joinPath(DIR, "internals/timeline.json")),
    ) as Timeline;
    await resolveClipSources({ ...ctx, runner: exportRunner(ctx.runner) }, timeline);
    expect(asked("ffmpeg", PHOTO), "the photo was decoded").toBe(true);
    expect(soundProbed(MUSIC), "the music's sound was probed").toBe(true);
    expect(app.runs.filter((run) => run.exportWork !== true)).toEqual([]);
  });
});
