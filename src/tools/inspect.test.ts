import { afterEach, describe, expect, it, vi } from "vitest";
import fc from "fast-check";

import { __resetExportFlags, __setExportFlag } from "../api/exportFlags";
import { startedForLook, type CommandRunner } from "./command";
import type { ClientToolContext } from "./context";
import { laplacianVariance, noiseSigma } from "./frameMeasures";
import {
  colorGapHints,
  colorScopes,
  evenTimes,
  inspectColorTool,
  inspectMediaTool,
  inspectTimelineTool,
  isGemini,
  mediaKind,
  midpointFrames,
} from "./inspect";
import { paceModel, spanLimitS, SPEECH_PACE_KEY, type SpeechBackend } from "./speechPace";
import { CAP_S } from "./speechPlan";
import { ProjectStoreAccess, joinPath, type FsLike } from "./store";
import { createLookDecoder } from "./lookDecode";
import { agentToolContext } from "./agentStore";
import { _resetSeenBackgrounds } from "../media/seenPicture";
import { __resetLookPool, LookPool, TIMELINE_LOOK_SLOTS } from "./lookPool";
import type { LookReport } from "./lookReport";
import { proxyRel } from "../preview/proxyPaths";
import { failPendingClip, registerLibraryClip, registerPendingClip } from "./import";
import { registerTestDocument, resetTestDocuments } from "../test/timelineKit";
import { emptyTimeline } from "../timeline/model";
import { makeStoryboard } from "./storyboard";
import { __resetSeekIndex } from "./seekIndex";
import { emulatePass, type PacketFile } from "../test/lookPassEmulator";
import { TranscriptionFailure } from "./speechFailure";
import { peekTranscript, runWhisper, transcriptRunning } from "./transcribe";
import { backgroundLoudness, prioritizeTranscript, transcriptQueueStatus } from "./transcriptQueue";
import {
  __resetWakeHost,
  registerPendingWords,
  wakeBeginTurn,
  wakeEndTurn,
  wakeViewOf,
} from "../store/speechWakeHost";

// inspect_media now transcribes audio/video-with-audio via runWhisper; mock it so
// tests don't shell out to whisper-cli / download a model.
vi.mock("@tauri-apps/api/path", () => ({ resolveResource: async () => "C:/res/fonts" }));
vi.mock("../api/appEvents", async (orig) => ({
  ...(await orig<object>()),
  reportAppError: vi.fn(),
}));
vi.mock("./transcriptQueue", () => ({
  prioritizeTranscript: vi.fn(() => true),
  transcriptQueueStatus: vi.fn(() => null),
  backgroundLoudness: vi.fn(() => null),
}));
vi.mock("./storyboard", () => ({
  makeStoryboard: vi.fn(async () => ({
    path: "C:/proj/internals/cache/inspect/ov_sheet.jpg",
    tile_times: [1.5, 6, 11],
  })),
}));
vi.mock("./transcribe", () => ({
  askedNow: (ctx: unknown) => ctx,
  normLanguage: (l: unknown) => {
    const s = String(l ?? "")
      .trim()
      .toLowerCase();
    return !s || s === "auto" ? "" : s;
  },
  peekTranscript: vi.fn(async () => null),
  transcriptRunning: vi.fn(async () => false),
  runWhisper: vi.fn(async () => ({
    language: "en",
    duration_seconds: 12.5,
    segments: [
      {
        segment_id: 1,
        start_seconds: 0,
        end_seconds: 2,
        start_timestamp: "",
        end_timestamp: "",
        text: "hello world",
        words: [],
      },
    ],
    words: [
      {
        word_id: 1,
        segment_id: 1,
        index_in_segment: 1,
        word: "hello",
        start_seconds: 0,
        end_seconds: 1,
        start_timestamp: "",
        end_timestamp: "",
        probability: 0.9,
      },
      {
        word_id: 2,
        segment_id: 1,
        index_in_segment: 2,
        word: "world",
        start_seconds: 1,
        end_seconds: 2,
        start_timestamp: "",
        end_timestamp: "",
        probability: 0.9,
      },
    ],
  })),
}));

class MockFs implements FsLike {
  files = new Map<string, string>();
  bytes = new Map<string, Uint8Array>();
  touch(p: string): void {
    this.files.set(joinPath(p), "");
  }
  putBytes(p: string, b: Uint8Array): void {
    this.bytes.set(joinPath(p), b);
  }
  async exists(p: string): Promise<boolean> {
    return this.files.has(joinPath(p));
  }
  async readTextFile(p: string): Promise<string> {
    const v = this.files.get(joinPath(p));
    if (v === undefined) throw new Error("ENOENT");
    return v;
  }
  async writeTextFile(p: string, c: string): Promise<void> {
    this.files.set(joinPath(p), c);
  }
  async readBytes(p: string): Promise<Uint8Array> {
    const v = this.bytes.get(joinPath(p));
    if (v === undefined) throw new Error("ENOENT");
    return v;
  }
  async writeBytes(p: string, b: Uint8Array): Promise<void> {
    this.bytes.set(joinPath(p), b);
  }
  async copyFile(from: string, to: string): Promise<void> {
    if (!this.files.has(joinPath(from))) throw new Error("ENOENT");
    this.files.set(joinPath(to), this.files.get(joinPath(from))!);
    const bytes = this.bytes.get(joinPath(from));
    if (bytes) this.bytes.set(joinPath(to), bytes.slice());
  }
  async rename(from: string, to: string): Promise<void> {
    await this.copyFile(from, to);
    await this.remove(from);
  }
  async remove(p: string): Promise<void> {
    this.files.delete(joinPath(p));
    this.bytes.delete(joinPath(p));
  }
  async mkdir(): Promise<void> {}
}

const DIR = "C:/proj";
const VIDEO_PROBE = JSON.stringify({
  format: { format_name: "mov,mp4", duration: "12.5", size: "1048576" },
  streams: [
    { codec_type: "video", width: 1080, height: 1920, r_frame_rate: "30/1", codec_name: "h264" },
    { codec_type: "audio", codec_name: "aac", sample_rate: "48000", channels: 2 },
  ],
});
const IMAGE_PROBE = JSON.stringify({
  format: { format_name: "png_pipe", size: "50000" },
  streams: [{ codec_type: "video", width: 800, height: 600, codec_name: "png" }],
});
const AUDIO_PROBE = JSON.stringify({
  format: { format_name: "mp3", duration: "180.0", size: "2000000" },
  streams: [{ codec_type: "audio", codec_name: "mp3", sample_rate: "44100", channels: 2 }],
});

function ctxWith(runner: CommandRunner, fs: MockFs = new MockFs()): ClientToolContext {
  return { store: new ProjectStoreAccess(DIR, fs), runner };
}
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

/** A PC that has measured itself fast (the chip does 100 s of speech in 13 s, 3 s of it to begin), for
 *  the tests that are not about how long a span may be: what this PC does is kept in storage, and on a
 *  PC with no history a 3-minute file is longer than the ten minutes it may be asked to transcribe. */
const asFastPc = (): void =>
  localStorage.setItem(SPEECH_PACE_KEY, JSON.stringify([[100, 13, "gpu", 3]]));
afterEach(() => localStorage.removeItem(SPEECH_PACE_KEY));

describe("clip lookup recovery", () => {
  it("points an unplaced library filename to the available media_ref input", async () => {
    const fs = new MockFs();
    await fs.writeTextFile(
      joinPath(DIR, "internals", "timeline.json"),
      JSON.stringify(emptyTimeline()),
    );
    const runner: CommandRunner = { run: vi.fn(async () => ({ code: 0, stdout: "", stderr: "" })) };
    const result = await inspectMediaTool({ clip_id: "clip1" }, ctxWith(runner, fs));
    expect(result.ok).toBe(false);
    expect(result.error).toContain("media_ref");
    expect(result.error).toContain("get_project_state");
    expect(runner.run).not.toHaveBeenCalled();
  });
});

/** The summary ffmpeg's ebur128 + volumedetect print for the EBU -23 LUFS calibration tone. */
const TONE_STDERR = `[Parsed_ebur128_0 @ 0] Summary:

  Integrated loudness:
    I:         -23.0 LUFS
    Threshold: -33.0 LUFS

  True peak:
    Peak:      -23.0 dBFS
[Parsed_volumedetect_1 @ 0] n_samples: 1920000
[Parsed_volumedetect_1 @ 0] mean_volume: -26.0 dB
[Parsed_volumedetect_1 @ 0] max_volume: -23.0 dB
`;

interface MediaCall {
  program: string;
  args: string[];
  signal?: AbortSignal;
  cwd?: string;
  /** The grid file staged in the run's working dir WHEN ffmpeg started, if the run draws one. */
  grid?: string;
}

/** A runner for inspect_media. ffprobe answers `probe`. A frame run writes BOTH of its outputs
 *  (the JPEG and the raw grey frame, `grey(w, h)` bytes sized from its scale); a loudness run
 *  prints `loudness`. `failFrame(t)` makes the frame at source time t fail. */
function mediaRunner(
  fs: MockFs,
  o: {
    probe: string;
    grey?: (w: number, h: number) => Uint8Array;
    loudness?: string;
    failFrame?: (t: number) => boolean;
  },
): CommandRunner & { calls: MediaCall[] } {
  const calls: MediaCall[] = [];
  return {
    calls,
    run: vi.fn(async (program: string, args: string[], signal?: AbortSignal, cwd?: string) => {
      const graph = args[args.indexOf("-filter_complex") + 1] ?? "";
      const assName = /ass=f=([^:]+):/.exec(graph)?.[1];
      calls.push({
        program,
        args,
        signal,
        cwd,
        grid: cwd && assName ? fs.files.get(joinPath(cwd, assName)) : undefined,
      });
      if (program === "ffprobe") return { code: 0, stdout: o.probe, stderr: "" };
      if (args.some((a) => a.includes("ebur128")))
        return { code: 0, stdout: "", stderr: o.loudness ?? "" };
      const ss = args.indexOf("-ss");
      if (o.failFrame && ss >= 0 && o.failFrame(Number(args[ss + 1])))
        return { code: 1, stdout: "", stderr: "Invalid data found when processing input" };
      const dims = /scale=(\d+):(\d+),setsar/.exec(graph);
      for (const [i, a] of args.entries()) {
        if (i === 0 || args[i - 1] === "-i") continue;
        if (/\.(jpg|png|mp4|mp3)$/.test(a)) fs.touch(a);
        if (/\.gray/.test(a) && dims) {
          const w = Number(dims[1]);
          const h = Number(dims[2]);
          fs.touch(a);
          fs.putBytes(a, o.grey ? o.grey(w, h) : new Uint8Array(w * h).fill(128));
        }
      }
      return { code: 0, stdout: "", stderr: "" };
    }),
  };
}

/** A deterministic texture, so the measures have something to read. */
const texture = (w: number, h: number): Uint8Array =>
  Uint8Array.from({ length: w * h }, (_, i) => ((i % w) * 7 + Math.floor(i / w) * 13) % 256);

const frameRuns = (calls: MediaCall[]): MediaCall[] =>
  calls.filter((c) => c.program === "ffmpeg" && c.args.includes("rawvideo"));

describe("evenTimes", () => {
  it("returns sub-span midpoints", () => {
    expect(evenTimes(0, 4, 4)).toEqual([0.5, 1.5, 2.5, 3.5]);
    expect(evenTimes(0, 10, 1)).toEqual([5]);
    expect(evenTimes(3, 3, 3)).toEqual([3]); // zero span
  });
});

describe("mediaKind", () => {
  it("classifies by extension then streams", () => {
    expect(mediaKind("/a.png", {})).toBe("image");
    expect(mediaKind("/a.mp4", { video: {}, duration_s: 5 })).toBe("video");
    expect(mediaKind("/a.mp3", { audio: {} })).toBe("audio");
    expect(mediaKind("/a.mkv", { video: {}, duration_s: 0 })).toBe("image"); // single still
  });
});

describe("isGemini", () => {
  it("matches gemini-family model ids only", () => {
    expect(isGemini("gemini-2.5-pro")).toBe(true);
    expect(isGemini("GEMINI-flash")).toBe(true);
    expect(isGemini("gpt-5.4")).toBe(false);
    expect(isGemini(undefined)).toBe(false);
  });
});

describe("inspectMediaTool", () => {
  it("errors without a context", async () => {
    expect(((await inspectMediaTool({}, null)) as Any).ok).toBe(false);
  });

  it("errors when the source cannot resolve", async () => {
    const ctx = ctxWith({ run: vi.fn(async () => ({ code: 0, stdout: "", stderr: "" })) });
    const r = (await inspectMediaTool({ media_ref: "missing.mp4" }, ctx)) as Any;
    expect(r.ok).toBe(false);
    expect(String(r.error)).toContain("media not found");
  });

  it("rejects an absolute-path media_ref even when the file exists (arbitrary-file-read guard)", async () => {
    // The narrow resolver refuses a crafted absolute path so inspect_media can't read + describe an
    // arbitrary file (exfil-to-model). Present on disk, yet still refused.
    const fs = new MockFs();
    fs.touch("C:/secret/passwords.txt");
    const ctx = ctxWith({ run: vi.fn(async () => ({ code: 0, stdout: "", stderr: "" })) }, fs);
    const r = (await inspectMediaTool({ media_ref: "C:/secret/passwords.txt" }, ctx)) as Any;
    expect(r.ok).toBe(false);
    expect(String(r.error)).toContain("media not found");
  });

  it.each([
    ["image", "linked.png", IMAGE_PROBE],
    ["video", "linked.mp4", VIDEO_PROBE],
    ["audio", "linked.mp3", AUDIO_PROBE],
  ] as const)(
    "keeps the library identity of linked %s instead of reporting a disk path",
    async (kind, filename, probe) => {
      const fs = new MockFs();
      const path = `C:/Users/customer/Private Media/${filename}`;
      fs.touch(path);
      const ctx = ctxWith(mediaRunner(fs, { probe }), fs);
      const doc = registerTestDocument(DIR);
      await doc.open();
      try {
        const entry = await registerLibraryClip(
          ctx.store,
          new Uint8Array([1, 2, 3]),
          filename,
          kind,
          undefined,
          path,
        );
        for (const reference of [entry.id, filename]) {
          const result = await inspectMediaTool({ media_ref: reference, max_frames: 1 }, ctx);
          expect(result.ok).toBe(true);
          expect(result.media_ref).toBe(entry.id);
          expect(result.media_ref).not.toBe(path);
        }
        const timeline = emptyTimeline(1920, 1080, 30);
        timeline.tracks = [
          {
            id: "linked_track",
            kind: kind === "audio" ? "audio" : "video",
            z: 0,
            clips: [
              {
                id: "linked_clip",
                kind,
                media_ref: path,
                timeline_in: 0,
                timeline_out: 30,
                ...(kind === "image" ? {} : { source_in: 0, source_out: 30 }),
              },
            ],
          },
        ];
        fs.files.set(joinPath(DIR, "internals/timeline.json"), JSON.stringify(timeline));
        const placed = await inspectMediaTool({ clip_id: "linked_clip", max_frames: 1 }, ctx);
        expect(placed.ok).toBe(true);
        expect(placed.media_ref).toBe(entry.id);
        fs.files.set(joinPath(DIR, "internals/library.json"), JSON.stringify({ clips: [] }));
        const unregistered = await inspectMediaTool({ clip_id: "linked_clip", max_frames: 1 }, ctx);
        expect(unregistered.ok).toBe(false);
        expect(unregistered.media_ref).toBeUndefined();
        expect(String(unregistered.error)).toContain("not registered in the library");
        expect(JSON.stringify(unregistered)).not.toContain(path);
      } finally {
        await resetTestDocuments();
      }
    },
  );

  it("attaches an image directly (no frame extraction)", async () => {
    const fs = new MockFs();
    fs.touch(joinPath(DIR, "pic.png"));
    const runner: CommandRunner = {
      run: vi.fn(async (program: string, args: string[]) => {
        if (program === "ffmpeg") {
          fs.touch(args[args.length - 1]);
          return { code: 0, stdout: "", stderr: "" };
        }
        return { code: 0, stdout: IMAGE_PROBE, stderr: "" };
      }),
    };
    const r = (await inspectMediaTool({ media_ref: "pic.png" }, ctxWith(runner, fs))) as Any;
    expect(r.ok).toBe(true);
    expect(r.kind).toBe("image");
    expect(r.width).toBe(800);
    expect(r._attachments).toHaveLength(1);
    expect(r._attachments[0].kind).toBe("image");
    // the still is downscaled client-side for the model (ffmpeg), then attached
    expect((runner.run as Any).mock.calls.some((c: Any[]) => c[0] === "ffmpeg")).toBe(true);
  });

  it("samples N video frames and declares them as image attachments", async () => {
    const fs = new MockFs();
    fs.touch(joinPath(DIR, "vid.mp4"));
    const runner = mediaRunner(fs, { probe: VIDEO_PROBE });
    const r = (await inspectMediaTool(
      { media_ref: "vid.mp4", max_frames: 3 },
      ctxWith(runner, fs),
    )) as Any;
    expect(r.ok).toBe(true);
    expect(r.kind).toBe("video");
    expect(r.frames_attached).toBe(3);
    expect(r._attachments).toHaveLength(3);
    expect(
      r._attachments.every((a: Any) => a.kind === "image" && a.path.includes("inspect/")),
    ).toBe(true);
  });

  it("returns an on-device transcript for audio (no media attachment on gpt)", async () => {
    asFastPc();
    const fs = new MockFs();
    fs.touch(joinPath(DIR, "song.mp3"));
    const runner: CommandRunner = {
      run: vi.fn(async () => ({ code: 0, stdout: AUDIO_PROBE, stderr: "" })),
    };
    const r = (await inspectMediaTool({ media_ref: "song.mp3" }, ctxWith(runner, fs))) as Any;
    expect(r.ok).toBe(true);
    expect(r.kind).toBe("audio");
    expect(r.duration_s).toBe(180);
    expect(r._attachments).toBeUndefined();
    expect(r.transcript.segments[0][0]).toBe("hello world");
    expect(r.transcript.words).toBeUndefined(); // sentence-level unless word_timestamps
  });

  it("returns word-level tuples when word_timestamps is set", async () => {
    asFastPc();
    const fs = new MockFs();
    fs.touch(joinPath(DIR, "song.mp3"));
    const runner: CommandRunner = {
      run: vi.fn(async () => ({ code: 0, stdout: AUDIO_PROBE, stderr: "" })),
    };
    const r = (await inspectMediaTool(
      { media_ref: "song.mp3", word_timestamps: true },
      ctxWith(runner, fs),
    )) as Any;
    expect(r.ok).toBe(true);
    expect(r.transcript.words_format).toBe("[text, start_s, end_s]");
    expect(r.transcript.words).toEqual([
      ["hello", 0, 1],
      ["world", 1, 2],
    ]);
    expect(r.transcript.words_truncated).toBe(false);
  });

  it("attaches the video clip for a Gemini model instead of frames", async () => {
    const fs = new MockFs();
    fs.touch(joinPath(DIR, "vid.mp4"));
    const runner: CommandRunner = {
      run: vi.fn(async (program: string, args: string[]) => {
        if (program === "ffmpeg") {
          fs.touch(args[args.length - 1]);
          return { code: 0, stdout: "", stderr: "" };
        }
        return { code: 0, stdout: VIDEO_PROBE, stderr: "" };
      }),
    };
    const r = (await inspectMediaTool(
      { media_ref: "vid.mp4", _model_id: "gemini-2.5-pro", sample_fps: 2 },
      ctxWith(runner, fs),
    )) as Any;
    expect(r.ok).toBe(true);
    expect(r.video_attached).toBe(true);
    expect(r._attachments).toHaveLength(1);
    expect(r._attachments[0]).toMatchObject({ kind: "video", fps: 2 });
    expect(String(r._attachments[0].path)).toContain("gem_vid_");
    const encodes = (runner.run as Any).mock.calls.filter(
      (c: Any[]) => c[0] === "ffmpeg" && !(c[1] as string[]).some((a) => a.includes("ebur128")),
    );
    expect(encodes).toHaveLength(1); // one clip, not N frames (loudness is measured beside it)
  });

  it("attaches the audio clip for a Gemini model", async () => {
    const fs = new MockFs();
    fs.touch(joinPath(DIR, "song.mp3"));
    const runner: CommandRunner = {
      run: vi.fn(async (program: string, args: string[]) => {
        if (program === "ffmpeg") {
          fs.touch(args[args.length - 1]);
          return { code: 0, stdout: "", stderr: "" };
        }
        return { code: 0, stdout: AUDIO_PROBE, stderr: "" };
      }),
    };
    const r = (await inspectMediaTool(
      { media_ref: "song.mp3", _model_id: "gemini-2.5-flash" },
      ctxWith(runner, fs),
    )) as Any;
    expect(r.ok).toBe(true);
    expect(r.audio_attached).toBe(true);
    expect(r._attachments[0]).toMatchObject({ kind: "audio" });
    expect(String(r._attachments[0].path)).toContain("gem_aud_");
  });

  it("reports attach_error (no attachment) when a Gemini clip fails", async () => {
    const fs = new MockFs();
    fs.touch(joinPath(DIR, "vid.mp4"));
    const runner: CommandRunner = {
      run: vi.fn(async (program: string) =>
        program === "ffmpeg"
          ? { code: 1, stdout: "", stderr: "boom" }
          : { code: 0, stdout: VIDEO_PROBE, stderr: "" },
      ),
    };
    const r = (await inspectMediaTool(
      { media_ref: "vid.mp4", _model_id: "gemini-2.5-pro" },
      ctxWith(runner, fs),
    )) as Any;
    expect(r.ok).toBe(true);
    expect(r.video_attached).toBe(false);
    expect(String(r.attach_error)).toContain("encode for gemini failed");
    expect(r._attachments).toBeUndefined();
  });

  it("honours an explicit start_seconds/end_seconds window and skips frames ffmpeg fails to write", async () => {
    const fs = new MockFs();
    fs.touch(joinPath(DIR, "vid.mp4"));
    const runner = mediaRunner(fs, {
      probe: VIDEO_PROBE,
      failFrame: (t) => Math.abs(t - 5) < 0.01,
    });
    const r = (await inspectMediaTool(
      { media_ref: "vid.mp4", max_frames: 3, start_seconds: 2, end_seconds: 8 },
      ctxWith(runner, fs),
    )) as Any;
    expect(r.ok).toBe(true);
    expect(r.frames_attached).toBe(2); // 3 attempted, 1 failed
    // sampled inside [2, 8]: sub-span midpoints 3, 5, 7
    expect(
      frameRuns(runner.calls)
        .map((c) => Number(c.args[c.args.indexOf("-ss") + 1]))
        .sort((a, b) => a - b),
    ).toEqual([3, 5, 7]);
    expect(r.frames).toEqual([
      { t: 3 },
      { t: 5, error: expect.stringContaining("5.00s") },
      { t: 7 },
    ]);
  });
});

describe("inspectMediaTool looks at what it returns (UJ-012)", () => {
  const LONG_PROBE = JSON.stringify({
    format: { format_name: "matroska", duration: "1800.0", size: "900000000" },
    streams: [
      { codec_type: "video", width: 1920, height: 1080, r_frame_rate: "60/1", codec_name: "h264" },
      { codec_type: "audio", codec_name: "aac", sample_rate: "48000", channels: 2 },
    ],
  });
  /** A project holding `vid.mp4`; each test hands its own runner the probe it needs. */
  const setup = (): { fs: MockFs } => {
    const fs = new MockFs();
    fs.touch(joinPath(DIR, "vid.mp4"));
    return { fs };
  };

  it("takes 6 frames by default, at the midpoints of the span, each with the grid", async () => {
    const { fs } = setup();
    fs.putBytes("C:/res/fonts/Poppins-Regular.ttf", new Uint8Array([1]));
    const runner = mediaRunner(fs, { probe: VIDEO_PROBE });
    const r = (await inspectMediaTool({ media_ref: "vid.mp4" }, ctxWith(runner, fs))) as Any;
    expect(r.ok).toBe(true);
    expect(r.frames.map((f: Any) => f.t)).toEqual(
      evenTimes(0, 12.5, 6).map((t) => Math.round(t * 1000) / 1000),
    );
    expect(r.frames_attached).toBe(6);
    expect(r.timing).toBe("source_seconds");
    expect(r.coordinate_grid).toBe("0-1, origin top-left");
    const runs = frameRuns(runner.calls);
    expect(runs).toHaveLength(6);
    for (const c of runs) {
      // 1080x1920 portrait fits 512 as 288x512; the grid is drawn at exactly that size.
      expect(c.args[c.args.indexOf("-filter_complex") + 1]).toContain(
        "scale=288:512,setsar=1,split=2[s][m];[s]ass=f=grid_288x512.ass:fontsdir=fonts[g];[m]format=gray[k]",
      );
      expect(c.grid, "the grid was not staged before ffmpeg ran").toContain("PlayResX: 288");
    }
  });

  it("measures sharpness and noise on the grey copy of exactly the pixels shown", async () => {
    const { fs } = setup();
    const runner = mediaRunner(fs, { probe: VIDEO_PROBE, grey: texture });
    const r = (await inspectMediaTool(
      { media_ref: "vid.mp4", max_frames: 2 },
      ctxWith(runner, fs),
    )) as Any;
    const px = texture(288, 512);
    expect(r.sharpness).toBe(Math.round(laplacianVariance(px, 288, 512) * 10) / 10);
    expect(r.noise_sigma).toBe(Math.round(noiseSigma(px, 288, 512) * 10) / 10);
    // ...and a flat picture reads as neither sharp nor noisy: the numbers come from the pixels.
    const flat = setup();
    const r2 = (await inspectMediaTool(
      { media_ref: "vid.mp4", max_frames: 2 },
      ctxWith(mediaRunner(flat.fs, { probe: VIDEO_PROBE }), flat.fs),
    )) as Any;
    expect([r2.sharpness, r2.noise_sigma]).toEqual([0, 0]);
  });

  it("hands every ffmpeg it starts the call's Stop signal", async () => {
    const { fs } = setup();
    const runner = mediaRunner(fs, { probe: VIDEO_PROBE, loudness: TONE_STDERR });
    const stop = new AbortController();
    await inspectMediaTool(
      { media_ref: "vid.mp4", max_frames: 3 },
      { ...ctxWith(runner, fs), signal: stop.signal },
    );
    const ff = runner.calls.filter((c) => c.program === "ffmpeg");
    expect(ff.length).toBe(4); // three frames and the loudness pass
    for (const c of ff) expect(c.signal).toBe(stop.signal);
  });

  it("shows a source with non-square pixels in the shape it is watched in", async () => {
    const { fs } = setup();
    const dv = JSON.stringify({
      format: { format_name: "dv", duration: "10", size: "1000" },
      streams: [
        {
          codec_type: "video",
          width: 720,
          height: 480,
          sample_aspect_ratio: "8:9",
          codec_name: "dvvideo",
        },
      ],
    });
    const runner = mediaRunner(fs, { probe: dv });
    await inspectMediaTool({ media_ref: "vid.mp4", max_frames: 1 }, ctxWith(runner, fs));
    // 720x480 at 8:9 is watched as 640x480 (4:3), so it fits 512 as 512x384, not 512x341.
    expect(frameRuns(runner.calls)[0].args.join(" ")).toContain("scale=512:384,setsar=1");
  });

  it("measures loudness over the span looked at", async () => {
    const { fs } = setup();
    const runner = mediaRunner(fs, { probe: VIDEO_PROBE, loudness: TONE_STDERR });
    const r = (await inspectMediaTool(
      { media_ref: "vid.mp4", start_seconds: 2, end_seconds: 8 },
      ctxWith(runner, fs),
    )) as Any;
    expect(r.loudness).toEqual({ integrated_lufs: -23, true_peak_dbtp: -23, rms_dbfs: -26 });
    const pass = runner.calls.find((c) => c.args.some((a) => a.includes("ebur128")))!.args;
    expect(pass.slice(pass.indexOf("-ss"), pass.indexOf("-ss") + 4)).toEqual([
      "-ss",
      "2.000",
      "-to",
      "8.000",
    ]);
  });

  it("reports no loudness for a video with no sound, and never runs the pass", async () => {
    const { fs } = setup();
    const silent = JSON.stringify({
      format: { format_name: "mov", duration: "10", size: "1000" },
      streams: [{ codec_type: "video", width: 640, height: 360, codec_name: "h264" }],
    });
    const runner = mediaRunner(fs, { probe: silent });
    const r = (await inspectMediaTool(
      { media_ref: "vid.mp4", max_frames: 1 },
      ctxWith(runner, fs),
    )) as Any;
    expect(r.loudness).toBeNull();
    expect(r.transcript).toBeNull();
    expect(runner.calls.some((c) => c.args.some((a) => a.includes("ebur128")))).toBe(false);
  });

  // Owner decision 2026-10-04 (4g): a look never waits for more than 10 minutes of audio to be
  // measured. Every file is measured whole in the background, so a whole-file look finds it kept.
  describe("loudness of a long span", () => {
    const never = new Promise<never>(() => undefined);
    const passes = (runner: { calls: MediaCall[] }): MediaCall[] =>
      runner.calls.filter((c) => c.args.some((a) => a.includes("ebur128")));

    it("is measured in the background, not while the model waits", async () => {
      const { fs } = setup();
      vi.mocked(backgroundLoudness).mockReturnValue({ first: true, result: never });
      const runner = mediaRunner(fs, { probe: LONG_PROBE, loudness: TONE_STDERR });
      const r = (await inspectMediaTool(
        { media_ref: "vid.mp4", max_frames: 1 },
        ctxWith(runner, fs),
      )) as Any;
      expect(r.ok).toBe(true);
      expect(r.loudness.status).toBe("in_progress");
      expect(passes(runner)).toHaveLength(0);
      // The whole file, named as the indexer names it, so the indexer's measurement is the one found.
      expect(vi.mocked(backgroundLoudness)).toHaveBeenCalledWith(
        DIR,
        joinPath(DIR, "vid.mp4"),
        null,
        null,
      );
    });

    it("measures a window of up to 10 minutes of it now", async () => {
      const { fs } = setup();
      const runner = mediaRunner(fs, { probe: LONG_PROBE, loudness: TONE_STDERR });
      const r = (await inspectMediaTool(
        { media_ref: "vid.mp4", max_frames: 1, start_seconds: 600, end_seconds: 1200 },
        ctxWith(runner, fs),
      )) as Any;
      expect(r.loudness).toEqual({ integrated_lufs: -23, true_peak_dbtp: -23, rms_dbfs: -26 });
      expect(passes(runner)).toHaveLength(1);
      expect(vi.mocked(backgroundLoudness)).not.toHaveBeenCalled();
    });

    it("a window covering the whole file measures the whole file", async () => {
      const { fs } = setup();
      const runner = mediaRunner(fs, { probe: VIDEO_PROBE, loudness: TONE_STDERR });
      // Within 50 ms of both ends is the whole file.
      await inspectMediaTool(
        { media_ref: "vid.mp4", max_frames: 1, start_seconds: 0.05, end_seconds: 12.45 },
        ctxWith(runner, fs),
      );
      const [pass] = passes(runner);
      expect(pass.args).not.toContain("-ss");
      expect(pass.args).not.toContain("-to");
    });

    it("a long window that ends where the file ends is still a window", async () => {
      const { fs } = setup();
      vi.mocked(backgroundLoudness).mockReturnValue({ first: true, result: never });
      await inspectMediaTool(
        { media_ref: "vid.mp4", max_frames: 1, start_seconds: 600, end_seconds: 1800 },
        ctxWith(mediaRunner(fs, { probe: LONG_PROBE }), fs),
      );
      expect(vi.mocked(backgroundLoudness)).toHaveBeenCalledWith(
        DIR,
        joinPath(DIR, "vid.mp4"),
        600,
        1800,
      );
    });

    // A file ffprobe gives no duration for: its length is unknown, so the whole of it is not
    // measured while the model waits; a window of it, whose length IS known, is.
    it("a file of unknown length is measured whole in the background, and a window of it now", async () => {
      const fs = new MockFs();
      fs.touch(joinPath(DIR, "song.mp3"));
      const noDuration = JSON.stringify({
        format: { format_name: "mp3", size: "2000000" },
        streams: [{ codec_type: "audio", codec_name: "mp3", sample_rate: "44100", channels: 2 }],
      });
      vi.mocked(backgroundLoudness).mockReturnValue({ first: true, result: never });
      const runner = mediaRunner(fs, { probe: noDuration, loudness: TONE_STDERR });
      const r = (await inspectMediaTool({ media_ref: "song.mp3" }, ctxWith(runner, fs))) as Any;
      expect(r.loudness.status).toBe("in_progress");
      expect(vi.mocked(backgroundLoudness)).toHaveBeenCalledWith(
        DIR,
        joinPath(DIR, "song.mp3"),
        null,
        null,
      );
      expect(passes(runner)).toHaveLength(0);
      const w = (await inspectMediaTool(
        { media_ref: "song.mp3", start_seconds: 0, end_seconds: 300 },
        ctxWith(runner, fs),
      )) as Any;
      expect(w.loudness).toEqual({ integrated_lufs: -23, true_peak_dbtp: -23, rms_dbfs: -26 });
      const [pass] = passes(runner);
      expect(pass.args.slice(pass.args.indexOf("-to"), pass.args.indexOf("-to") + 2)).toEqual([
        "-to",
        "300.000",
      ]);
    });

    it("for a clip, a measurement that lands while the look waits carries the clip's volume", async () => {
      const { fs } = setup();
      // 20 minutes of the 30-minute file, its sound on the linked audio clip at volume 0.5.
      const clip = {
        media_ref: "vid.mp4",
        source_in: 0,
        source_out: 36000,
        timeline_in: 0,
        timeline_out: 36000,
        link_group: "L",
      };
      fs.files.set(
        joinPath(DIR, "internals/timeline.json"),
        JSON.stringify({
          units: "frames",
          canvas: { width: 1920, height: 1080, fps: 30 },
          tracks: [
            { id: "v1", kind: "video", z: 0, clips: [{ id: "v", kind: "video", ...clip }] },
            {
              id: "a1",
              kind: "audio",
              z: 0,
              clips: [{ id: "a", kind: "audio", ...clip, volume: 0.5 }],
            },
          ],
          failures: [],
        }),
      );
      const figures = { integrated_lufs: -23, true_peak_dbtp: -23, rms_dbfs: -26 };
      vi.mocked(backgroundLoudness).mockReturnValue({
        first: false,
        result: Promise.resolve(figures),
      });
      const runner = mediaRunner(fs, { probe: LONG_PROBE, loudness: TONE_STDERR });
      const r = (await inspectMediaTool(
        { clip_id: "v", max_frames: 1 },
        ctxWith(runner, fs),
      )) as Any;
      expect(r.loudness.integrated_lufs).toBe(-23);
      expect(r.loudness.after_clip_volume.integrated_lufs).toBe(-29);
      expect(passes(runner)).toHaveLength(0);
      expect(vi.mocked(backgroundLoudness)).toHaveBeenCalledWith(
        DIR,
        joinPath(DIR, "vid.mp4"),
        0,
        1200,
      );
    });
  });

  /** A timeline holding video clip `v` (200 frames from source frame 30, placed at 100) and its
   *  linked audio clip at `volume`. */
  function linked(fs: MockFs, volume: unknown): void {
    const clip = {
      media_ref: "vid.mp4",
      source_in: 30,
      source_out: 90,
      timeline_in: 100,
      timeline_out: 160,
      link_group: "L",
    };
    fs.files.set(
      joinPath(DIR, "internals/timeline.json"),
      JSON.stringify({
        units: "frames",
        canvas: { width: 1080, height: 1920, fps: 30 },
        tracks: [
          { id: "v1", kind: "video", z: 0, clips: [{ id: "v", kind: "video", ...clip }] },
          { id: "a1", kind: "audio", z: 0, clips: [{ id: "a", kind: "audio", ...clip, volume }] },
        ],
        failures: [],
      }),
    );
  }

  it("for a clip, gives its volume and the loudness after it", async () => {
    const { fs } = setup();
    linked(fs, 0.5);
    const runner = mediaRunner(fs, { probe: VIDEO_PROBE, loudness: TONE_STDERR });
    const r = (await inspectMediaTool({ clip_id: "v", max_frames: 1 }, ctxWith(runner, fs))) as Any;
    expect(r.loudness.clip_volume).toBe(0.5);
    // Half the amplitude is 6.02 dB down, on every figure.
    expect(r.loudness.after_clip_volume).toEqual({
      integrated_lufs: -29,
      true_peak_dbtp: -29,
      rms_dbfs: -32,
    });
    // A keyframed volume is reported, not applied.
    linked(fs, [
      { t: 0, v: 1 },
      { t: 30, v: 0 },
    ]);
    const k = (await inspectMediaTool({ clip_id: "v", max_frames: 1 }, ctxWith(runner, fs))) as Any;
    expect(k.loudness.clip_volume).toBe("keyframed");
    expect(k.loudness.after_clip_volume).toBeUndefined();
  });

  it("for a clip, reports frames in PROJECT frames, inside the clip", async () => {
    const { fs } = setup();
    linked(fs, 1);
    const runner = mediaRunner(fs, { probe: VIDEO_PROBE });
    const r = (await inspectMediaTool({ clip_id: "v", max_frames: 3 }, ctxWith(runner, fs))) as Any;
    expect(r.timing).toBe("project_frames");
    // Source seconds 1-3 (frames 30-90) sit at timeline frames 100-160: midpoints 110, 130, 150.
    expect(r.frames).toEqual([{ frame: 110 }, { frame: 130 }, { frame: 150 }]);
  });

  it("with overview, returns ONE storyboard of the span and takes no frames", async () => {
    const { fs } = setup();
    const runner = mediaRunner(fs, { probe: VIDEO_PROBE });
    const r = (await inspectMediaTool(
      { media_ref: "vid.mp4", overview: true },
      ctxWith(runner, fs),
    )) as Any;
    expect(r.ok).toBe(true);
    expect(r.overview).toEqual({ tile_times: [1.5, 6, 11] });
    expect(r._attachments).toHaveLength(1);
    expect(r._attachments[0].path).toContain("ov_sheet.jpg");
    expect(frameRuns(runner.calls)).toHaveLength(0);
    expect(vi.mocked(makeStoryboard).mock.calls[0].slice(2)).toEqual([
      0,
      12.5,
      { w: 1080, h: 1920 },
      // A small file is seeked as it always was: no probe of its index, no single pass.
      { onePass: false },
    ]);
    // For a clip, the tiles' times come back as project frames (none for a time the clip skips).
    linked(fs, 1);
    const c = (await inspectMediaTool(
      { clip_id: "v", overview: true },
      ctxWith(runner, fs),
    )) as Any;
    expect(c.overview).toEqual({ tile_frames: [115, null, null] });
  });

  describe("transcript", () => {
    it("transcribes a short file inline, as the whole-file transcript", async () => {
      const { fs } = setup();
      await inspectMediaTool(
        { media_ref: "vid.mp4", max_frames: 1 },
        ctxWith(mediaRunner(fs, { probe: VIDEO_PROBE }), fs),
      );
      expect(vi.mocked(runWhisper)).toHaveBeenCalledTimes(1);
      const [, , , language, window] = vi.mocked(runWhisper).mock.calls[0];
      // The whole file, which every later window can reuse.
      expect(window).not.toHaveProperty("start");
      expect(window).not.toHaveProperty("end");
      expect(language).toBe("");
    });

    /** This PC's own measured pace, as the app keeps it: `rate` seconds of work per second of audio
     *  after `startup` seconds the engine takes to begin, on `backend`. */
    const pcThatDoes = (backend: SpeechBackend, rate: number, startup: number): void =>
      localStorage.setItem(
        SPEECH_PACE_KEY,
        JSON.stringify([[100, startup + 100 * rate, backend, startup]]),
      );
    /** A typical processor-only PC (3.8 s of work per audio second): what fits in 10 minutes is 152 s. */
    const SLOW_FITS_S = 152;
    const slowPc = (): void => pcThatDoes("cpu", 3.8, 20);
    const fastPc = (): void => pcThatDoes("gpu", 0.1, 3);
    afterEach(() => {
      localStorage.removeItem(SPEECH_PACE_KEY);
      __resetExportFlags();
    });

    it("answers a span this PC cannot do within ten minutes AT ONCE, with what would fit, and starts and queues nothing", async () => {
      const { fs } = setup();
      slowPc();
      const r = (await inspectMediaTool(
        { media_ref: "vid.mp4", max_frames: 1, language: "es" },
        ctxWith(mediaRunner(fs, { probe: LONG_PROBE }), fs),
      )) as Any;
      expect(r.ok).toBe(true);
      expect(r.frames_attached).toBe(1); // the look itself still returns
      expect(r.transcript).toMatchObject({
        status: "unavailable",
        reason: "too_long",
        would_take_s: Math.round(20 + 3.8 * 1800),
        fits_seconds: SLOW_FITS_S,
      });
      expect(r.transcript.note).toMatch(/start_seconds and end_seconds/);
      expect(r.transcript.note).toMatch(/guess/i);
      expect(vi.mocked(runWhisper), "nothing is started").not.toHaveBeenCalled();
      expect(
        vi.mocked(prioritizeTranscript),
        "nothing is queued whole in the background",
      ).not.toHaveBeenCalled();
    });

    it("runs a span exactly at what fits, and answers the next second at once", async () => {
      const { fs } = setup();
      slowPc();
      expect(
        spanLimitS(paceModel([[100, 400, "cpu", 20]], "cpu", "windows"), CAP_S),
        "the number below is what the pace model says this PC fits in ten minutes",
      ).toBe(SLOW_FITS_S);
      const ask = (end_seconds: number) =>
        inspectMediaTool(
          { media_ref: "vid.mp4", max_frames: 1, start_seconds: 0, end_seconds },
          ctxWith(mediaRunner(fs, { probe: LONG_PROBE }), fs),
        ) as Promise<Any>;
      const fits = await ask(SLOW_FITS_S);
      expect(fits.transcript.status).not.toBe("unavailable");
      expect(vi.mocked(runWhisper)).toHaveBeenCalledTimes(1);
      expect(vi.mocked(runWhisper).mock.calls[0][4]).toEqual({ start: 0, end: SLOW_FITS_S });
      const over = await ask(SLOW_FITS_S + 1);
      expect(over.transcript).toMatchObject({ status: "unavailable", reason: "too_long" });
      expect(vi.mocked(runWhisper), "the second did not start a run").toHaveBeenCalledTimes(1);
      expect(vi.mocked(prioritizeTranscript)).not.toHaveBeenCalled();
    });

    it("lets a fast PC ask for more than the old ten minutes, as a window it transcribes now", async () => {
      const { fs } = setup();
      fastPc();
      const r = (await inspectMediaTool(
        { media_ref: "vid.mp4", max_frames: 1, start_seconds: 0, end_seconds: 1200 },
        ctxWith(mediaRunner(fs, { probe: LONG_PROBE }), fs),
      )) as Any;
      expect(r.transcript.status).not.toBe("unavailable");
      expect(vi.mocked(runWhisper).mock.calls[0][4]).toEqual({ start: 0, end: 1200 });
      expect(vi.mocked(prioritizeTranscript)).not.toHaveBeenCalled();
    });

    it("lets a fast PC transcribe a whole half-hour file now, as the whole-file transcript", async () => {
      const { fs } = setup();
      fastPc();
      await inspectMediaTool(
        { media_ref: "vid.mp4", max_frames: 1 },
        ctxWith(mediaRunner(fs, { probe: LONG_PROBE }), fs),
      );
      const window = vi.mocked(runWhisper).mock.calls[0][4];
      expect(window).not.toHaveProperty("start");
      expect(window).not.toHaveProperty("end");
      expect(vi.mocked(prioritizeTranscript)).not.toHaveBeenCalled();
    });

    it("property: whatever this PC's pace, a span is refused exactly when it is projected past ten minutes, and a refusal starts and queues nothing", async () => {
      const { fs } = setup();
      await fc.assert(
        fc.asyncProperty(
          fc.constantFrom<SpeechBackend>("gpu", "cpu"),
          fc.double({ min: 0.05, max: 6, noNaN: true }),
          fc.integer({ min: 1, max: 60 }),
          fc.integer({ min: 20, max: 1799 }),
          async (backend, rate, startup, span) => {
            // away from the boundary itself, where floating point is the only thing that could differ
            const limit = (600 - startup) / rate;
            fc.pre(Math.abs(span - limit) > 1);
            vi.mocked(runWhisper).mockClear();
            vi.mocked(prioritizeTranscript).mockClear();
            pcThatDoes(backend, rate, startup);
            const r = (await inspectMediaTool(
              { media_ref: "vid.mp4", max_frames: 1, start_seconds: 0, end_seconds: span },
              ctxWith(mediaRunner(fs, { probe: LONG_PROBE }), fs),
            )) as Any;
            if (span > limit) {
              expect(r.transcript).toMatchObject({ status: "unavailable", reason: "too_long" });
              expect(r.transcript.would_take_s).toBe(Math.round(startup + rate * span));
              expect(vi.mocked(runWhisper)).not.toHaveBeenCalled();
              expect(vi.mocked(prioritizeTranscript)).not.toHaveBeenCalled();
            } else {
              expect(r.transcript.status).not.toBe("unavailable");
              expect(vi.mocked(runWhisper)).toHaveBeenCalledTimes(1);
            }
          },
        ),
        { numRuns: 30 },
      );
    });

    it("joins a run that something else is already making for this very span, instead of refusing it", async () => {
      const { fs } = setup();
      slowPc();
      vi.mocked(transcriptRunning).mockResolvedValueOnce(true);
      const r = (await inspectMediaTool(
        { media_ref: "vid.mp4", max_frames: 1, start_seconds: 0, end_seconds: 900 },
        ctxWith(mediaRunner(fs, { probe: LONG_PROBE }), fs),
      )) as Any;
      expect(r.transcript.status).not.toBe("unavailable");
      expect(vi.mocked(runWhisper), "asked for it, which is the join").toHaveBeenCalledTimes(1);
      expect(vi.mocked(runWhisper).mock.calls[0][4]).toEqual({ start: 0, end: 900 });
      expect(vi.mocked(prioritizeTranscript)).not.toHaveBeenCalled();
      // ...but only for that span: another long one, with nothing running for it, is still refused
      const other = (await inspectMediaTool(
        { media_ref: "vid.mp4", max_frames: 1, start_seconds: 0, end_seconds: 901 },
        ctxWith(mediaRunner(fs, { probe: LONG_PROBE }), fs),
      )) as Any;
      expect(other.transcript).toMatchObject({ status: "unavailable", reason: "too_long" });
    });

    it("says that nothing fits, and runs nothing, on a PC that cannot do even ten seconds in ten minutes", async () => {
      const { fs } = setup();
      pcThatDoes("cpu", 80, 30);
      const r = (await inspectMediaTool(
        { media_ref: "vid.mp4", max_frames: 1, start_seconds: 0, end_seconds: 120 },
        ctxWith(mediaRunner(fs, { probe: LONG_PROBE }), fs),
      )) as Any;
      expect(r.transcript).toMatchObject({
        status: "unavailable",
        reason: "too_long",
        fits_seconds: 0,
      });
      expect(r.transcript.note).toMatch(/even/);
      expect(vi.mocked(runWhisper)).not.toHaveBeenCalled();
      expect(vi.mocked(prioritizeTranscript)).not.toHaveBeenCalled();
    });

    it("transcribes a window of a long file now, in the language asked for", async () => {
      const { fs } = setup();
      await inspectMediaTool(
        {
          media_ref: "vid.mp4",
          max_frames: 1,
          start_seconds: 600,
          end_seconds: 660,
          language: "es",
        },
        ctxWith(mediaRunner(fs, { probe: LONG_PROBE }), fs),
      );
      const [, , , language, window] = vi.mocked(runWhisper).mock.calls[0];
      expect(language).toBe("es");
      expect(window).toEqual({ start: 600, end: 660 });
      expect(vi.mocked(prioritizeTranscript)).not.toHaveBeenCalled();
    });

    it("answers a long file from its cached transcript at once, whatever this PC's pace", async () => {
      const { fs } = setup();
      slowPc();
      vi.mocked(peekTranscript).mockResolvedValueOnce({
        language: "en",
        duration_seconds: 1800,
        segments: [
          {
            segment_id: 1,
            start_seconds: 5,
            end_seconds: 6,
            start_timestamp: "",
            end_timestamp: "",
            text: "cached",
            words: [],
          },
        ],
        words: [],
      });
      const r = (await inspectMediaTool(
        { media_ref: "vid.mp4", max_frames: 1 },
        ctxWith(mediaRunner(fs, { probe: LONG_PROBE }), fs),
      )) as Any;
      expect(r.transcript.segments).toEqual([["cached", 5, 6]]);
      expect(vi.mocked(runWhisper)).not.toHaveBeenCalled();
      expect(vi.mocked(prioritizeTranscript)).not.toHaveBeenCalled();
    });

    describe("with the remote switch speech_cpu_cap off (0.27.0 for this)", () => {
      it("keeps the fixed ten minutes: a longer span goes whole to the front of the background queue", async () => {
        const { fs } = setup();
        fastPc(); // a PC that could do it: the old limit does not look at the PC
        __setExportFlag("speech_cpu_cap", false);
        const r = (await inspectMediaTool(
          { media_ref: "vid.mp4", max_frames: 1, language: "es" },
          ctxWith(mediaRunner(fs, { probe: LONG_PROBE }), fs),
        )) as Any;
        expect(r.transcript.status).toBe("in_progress");
        expect(r.transcript.note).toMatch(/start_seconds\/end_seconds/);
        expect(vi.mocked(runWhisper)).not.toHaveBeenCalled();
        expect(vi.mocked(prioritizeTranscript)).toHaveBeenCalledWith(
          DIR,
          joinPath(DIR, "vid.mp4"),
          "es",
        );
      });

      it("says where the file stands in the queue: not 'next' when files are before it (art-daddy/backlog#1081)", async () => {
        const { fs } = setup();
        __setExportFlag("speech_cpu_cap", false);
        const look = async () =>
          (
            (await inspectMediaTool(
              { media_ref: "vid.mp4", max_frames: 1, language: "es" },
              ctxWith(mediaRunner(fs, { probe: LONG_PROBE }), fs),
            )) as Any
          ).transcript;
        vi.mocked(transcriptQueueStatus).mockReturnValueOnce({ state: "queued", ahead: 2 });
        const behind = await look();
        expect(behind.status).toBe("in_progress");
        expect(behind.note).toMatch(/background \(one file at a time, 2 before it\)/);
        expect(vi.mocked(transcriptQueueStatus)).toHaveBeenCalledWith(
          DIR,
          joinPath(DIR, "vid.mp4"),
          "es",
        );
        vi.mocked(transcriptQueueStatus).mockReturnValueOnce({ state: "running" });
        expect((await look()).note).toMatch(/background \(it has started\)/);
        vi.mocked(transcriptQueueStatus).mockReturnValueOnce({ state: "queued", ahead: 0 });
        expect((await look()).note).toMatch(/background \(one file at a time, this one next\)/);
      });

      it("sends a window of 601 s to the background too, and runs one of 600 s now, on any PC", async () => {
        const { fs } = setup();
        slowPc();
        __setExportFlag("speech_cpu_cap", false);
        const ask = (end_seconds: number) =>
          inspectMediaTool(
            { media_ref: "vid.mp4", max_frames: 1, start_seconds: 0, end_seconds },
            ctxWith(mediaRunner(fs, { probe: LONG_PROBE }), fs),
          ) as Promise<Any>;
        expect((await ask(601)).transcript.status).toBe("in_progress");
        expect(vi.mocked(runWhisper)).not.toHaveBeenCalled();
        await ask(600);
        expect(vi.mocked(runWhisper)).toHaveBeenCalledTimes(1);
      });

      it("says so when nothing will transcribe it in the background", async () => {
        const { fs } = setup();
        __setExportFlag("speech_cpu_cap", false);
        vi.mocked(prioritizeTranscript).mockReturnValueOnce(false);
        const r = (await inspectMediaTool(
          { media_ref: "vid.mp4", max_frames: 1 },
          ctxWith(mediaRunner(fs, { probe: LONG_PROBE }), fs),
        )) as Any;
        expect(r.transcript.status).toBe("unavailable");
        expect(vi.mocked(runWhisper)).not.toHaveBeenCalled();
      });
    });

    describe("a transcript that does not land", () => {
      afterEach(() => vi.useRealTimers());

      /** A look on a short video whose transcript never arrives: what it answered, and when. */
      const timedLook = (args: Record<string, unknown>, signal?: AbortSignal) => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
        vi.mocked(runWhisper).mockImplementation(() => new Promise<never>(() => undefined));
        const { fs } = setup();
        const t0 = Date.now();
        const seen: { at: number | null; r: Any } = { at: null, r: undefined };
        const ctx = { ...ctxWith(mediaRunner(fs, { probe: VIDEO_PROBE }), fs), signal };
        void inspectMediaTool({ media_ref: "vid.mp4", max_frames: 1, ...args }, ctx).then((r) => {
          seen.at = Date.now() - t0;
          seen.r = r;
        });
        return seen;
      };

      it.each([
        ["by default", {}, 15_000],
        ["at wait_seconds", { wait_seconds: 5 }, 5_000],
        ["at no more than a minute, however long is asked for", { wait_seconds: 900 }, 60_000],
        ["at the default when wait_seconds is not a number", { wait_seconds: "soon" }, 15_000],
        ["at once when wait_seconds is 0", { wait_seconds: 0 }, 0],
      ])(
        "answers %s, with the frames it had and the transcript still to come",
        async (_how, args, ms) => {
          const seen = timedLook(args);
          if (ms > 0) {
            await vi.advanceTimersByTimeAsync(ms - 1);
            expect(seen.at, "answered before its bound").toBeNull();
          }
          await vi.advanceTimersByTimeAsync(1);
          expect(seen.at).toBeGreaterThanOrEqual(ms);
          expect(seen.at).toBeLessThanOrEqual(ms + 1);
          expect(seen.r.ok).toBe(true);
          expect(seen.r.frames_attached, "the look itself still succeeded").toBe(1);
          expect(seen.r.transcript).toMatchObject({ status: "in_progress", stage: "transcribing" });
        },
      );

      it("is ended by Stop within a second, whatever it was waiting for", async () => {
        const stop = new AbortController();
        const seen = timedLook({ wait_seconds: 60 }, stop.signal);
        await vi.advanceTimersByTimeAsync(1_000);
        expect(seen.at).toBeNull();
        stop.abort();
        await vi.advanceTimersByTimeAsync(0);
        expect(seen.r).toEqual({ ok: false, error: "cancelled" });
        expect(seen.at!).toBeLessThanOrEqual(1_000);
      });
    });

    it("reports a transcription that failed as failed, with its reason, beside the frames that were fine", async () => {
      const { fs } = setup();
      vi.mocked(runWhisper).mockRejectedValueOnce(
        new TranscriptionFailure("model_unavailable", "whisper model download failed: HTTP 503"),
      );
      const r = (await inspectMediaTool(
        { media_ref: "vid.mp4", max_frames: 1 },
        ctxWith(mediaRunner(fs, { probe: VIDEO_PROBE }), fs),
      )) as Any;
      expect(r.ok).toBe(true);
      expect(r.frames_attached).toBe(1);
      expect(r.transcript).toMatchObject({
        status: "failed",
        reason: "model_unavailable",
        error: expect.stringMatching(/HTTP 503/),
      });
      expect(r.transcript.segments, "a failure is never an empty transcript").toBeUndefined();
    });
  });
});

describe("midpointFrames", () => {
  it("samples the midpoints of n equal parts of [start, end)", () => {
    expect(midpointFrames(0, 60, 3)).toEqual([10, 30, 50]);
    expect(midpointFrames(0, 600, 6)).toEqual([50, 150, 250, 350, 450, 550]);
    expect(midpointFrames(100, 101, 4)).toEqual([100]); // one frame in the span
    expect(midpointFrames(10, 10, 4)).toEqual([10]); // empty span -> the start
    expect(midpointFrames(5, 3, 4)).toEqual([5]); // inverted -> the start
    expect(midpointFrames(0, 2, 9)).toEqual([0, 1]); // fewer frames than asked: each once
  });

  it("never leaves [start, end), never repeats, and gives min(n, span) frames", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: -1000, max: 100_000 }),
        fc.integer({ min: 1, max: 50_000 }),
        fc.integer({ min: 1, max: 12 }),
        (start, span, n) => {
          const f = midpointFrames(start, start + span, n);
          expect(f.length).toBe(Math.min(n, span));
          for (let i = 0; i < f.length; i++) {
            expect(f[i]).toBeGreaterThanOrEqual(start);
            expect(f[i]).toBeLessThan(start + span);
            if (i) expect(f[i]).toBeGreaterThan(f[i - 1]);
          }
        },
      ),
    );
  });
});

const SEED_TIMELINE = {
  units: "frames",
  canvas: { width: 200, height: 100, fps: 30 },
  tracks: [
    {
      id: "v1",
      kind: "video",
      z: 0,
      clips: [
        {
          id: "c1",
          kind: "video",
          media_ref: "/a.mp4",
          source_in: 0,
          source_out: 60,
          timeline_in: 0,
          timeline_out: 60,
          layout: { x: 0, y: 0, w: 200, h: 100 },
        },
      ],
    },
  ],
  failures: [],
};

function seedTimeline(fs: MockFs, tl: unknown = SEED_TIMELINE): void {
  fs.files.set(joinPath(DIR, "internals/timeline.json"), JSON.stringify(tl));
}

const NOOP_RUNNER: CommandRunner = {
  run: vi.fn(async () => ({ code: 0, stdout: "", stderr: "" })),
};

/** The frame a one-frame plan renders, read back from the name of its grid file. */
const frameOf = (args: string[]): number =>
  Number(/grid_f(\d+)\.ass/.exec(args[args.indexOf("-filter_complex") + 1] ?? "")?.[1] ?? NaN);

interface FrameCall {
  frame: number;
  args: string[];
  cwd?: string;
  /** The grid .ass sitting in the run's working dir WHEN ffmpeg started. */
  grid?: string;
  /** Whether the bundled font the grid's labels use was staged beside it. */
  font: boolean;
  /** Whether the run was handed a progress callback (the export's progress bar). */
  progress: boolean;
}

/** ffmpeg that renders one frame by writing its output (the last arg, content `run<n>`), recording
 *  what each run was handed. `fail(frame)` returns that frame's stderr to fail it with; `partial`
 *  makes the failing run leave a file behind first; `write: false` exits 0 having written nothing. */
function frameRunner(
  fs: MockFs,
  opts: {
    fail?: (frame: number) => string | null;
    partial?: boolean;
    write?: (frame: number) => boolean;
    delay?: (frame: number) => number;
    onRun?: () => void;
  } = {},
): CommandRunner & { calls: FrameCall[] } {
  const calls: FrameCall[] = [];
  return {
    calls,
    run: vi.fn(
      async (
        program: string,
        args: string[],
        _signal?: AbortSignal,
        cwd?: string,
        onStdout?: (chunk: string) => void,
      ) => {
        // A .wav has an audio stream, so an audio clip stays in the render plan rather than
        // being dropped as silent before anything could choose not to show it.
        if (program === "ffprobe")
          return { code: 0, stdout: /\.wav$/.test(args[args.length - 1]) ? "0\n" : "", stderr: "" };
        if (program !== "ffmpeg") return { code: 0, stdout: "", stderr: "" };
        const frame = frameOf(args);
        calls.push({
          frame,
          args,
          cwd,
          grid: cwd ? fs.files.get(joinPath(cwd, `grid_f${frame}.ass`)) : undefined,
          font: !!cwd && fs.bytes.has(joinPath(cwd, "fonts", "Poppins-Regular.ttf")),
          progress: onStdout !== undefined,
        });
        opts.onRun?.();
        const ms = opts.delay?.(frame) ?? 0;
        if (ms) await new Promise((r) => setTimeout(r, ms));
        const out = joinPath(args[args.length - 1]);
        const err = opts.fail?.(frame) ?? null;
        if (err !== null) {
          if (opts.partial) fs.files.set(out, "half a jpeg");
          return { code: 1, stdout: "", stderr: err };
        }
        if (opts.write?.(frame) !== false) fs.files.set(out, `run${calls.length}`);
        return { code: 0, stdout: "", stderr: "" };
      },
    ),
  };
}

/** SEED_TIMELINE's one clip, stretched to `frames` long. */
function longTimeline(frames: number): unknown {
  const clip = { ...SEED_TIMELINE.tracks[0].clips[0], source_out: frames, timeline_out: frames };
  return { ...SEED_TIMELINE, tracks: [{ ...SEED_TIMELINE.tracks[0], clips: [clip] }] };
}

describe("inspectTimelineTool", () => {
  /** c1 (a file) under a pending still; then a video still generating, then a still whose generation failed. */
  async function seedNotReady(fs: MockFs): Promise<void> {
    const store = new ProjectStoreAccess(DIR, fs);
    await registerPendingClip(store, {
      id: "gen_v",
      filename: "gen_v.mp4",
      kind: "video",
      duration_s: 2,
    });
    await registerPendingClip(store, { id: "gen_i", filename: "gen_i.png", kind: "image" });
    await registerPendingClip(store, { id: "gen_f", filename: "gen_f.png", kind: "image" });
    await failPendingClip(store, "gen_f", "the provider returned nothing");
    const clip = (id: string, kind: string, media_ref: string, from: number, to: number) => ({
      id,
      kind,
      media_ref,
      source_in: 0,
      source_out: to - from,
      timeline_in: from,
      timeline_out: to,
      layout: { x: 0, y: 0, w: 200, h: 100 },
    });
    seedTimeline(fs, {
      ...SEED_TIMELINE,
      tracks: [
        {
          id: "v1",
          kind: "video",
          z: 0,
          clips: [
            SEED_TIMELINE.tracks[0].clips[0],
            clip("v", "video", "gen_v", 60, 120),
            clip("f", "image", "gen_f", 120, 150),
          ],
        },
        { id: "v2", kind: "video", z: 1, clips: [clip("i", "image", "gen_i", 30, 60)] },
      ],
    });
  }

  it("draws a look without media still being generated or failed, and answers their status", async () => {
    const fs = new MockFs();
    await seedNotReady(fs);
    const runner = frameRunner(fs);
    const r = (await inspectTimelineTool(
      { start_frame: 0, end_frame: 150, max_frames: 5 },
      ctxWith(runner, fs),
    )) as Any;
    expect(r).toMatchObject({ ok: true, pending: true, frames_attached: 2 });
    expect(r.error).toBeUndefined();
    expect(r.frames).toEqual([
      { frame: 15, time_s: 0.5, ok: true, visible_clips: ["c1"] },
      { frame: 45, time_s: 1.5, ok: true, visible_clips: ["i", "c1"], not_drawn: ["i"] },
      { frame: 75, time_s: 2.5, ok: true, visible_clips: ["v"], not_drawn: ["v"], picture: false },
      { frame: 105, time_s: 3.5, ok: true, visible_clips: ["v"], not_drawn: ["v"], picture: false },
      { frame: 135, time_s: 4.5, ok: true, visible_clips: ["f"], not_drawn: ["f"], picture: false },
    ]);
    expect(r.not_drawn).toEqual([
      expect.objectContaining({ clip_id: "i", media_ref: "gen_i", status: "generating" }),
      expect.objectContaining({ clip_id: "v", media_ref: "gen_v", status: "generating" }),
      expect.objectContaining({
        clip_id: "f",
        status: "failed",
        error: expect.stringMatching(/failed to generate/),
      }),
    ]);
    expect(runner.calls.map((c) => c.frame).sort((a, b) => a - b)).toEqual([15, 45]);
    expect(runner.calls.some((c) => c.args.some((a) => a.includes("gen_")))).toBe(false);
    expect(r._attachments.map((a: Any) => a.caption)).toEqual([
      "timeline frame 15 (0.50s)",
      "timeline frame 45 (1.50s), without 1 clip(s) whose media is not ready",
    ]);
  });

  it("answers a look at nothing but media still being generated without rendering", async () => {
    const fs = new MockFs();
    await seedNotReady(fs);
    const runner = frameRunner(fs);
    const r = (await inspectTimelineTool({ start_frame: 90 }, ctxWith(runner, fs))) as Any;
    expect(r).toMatchObject({ ok: true, pending: true, frames_attached: 0 });
    expect(r.not_drawn).toEqual([expect.objectContaining({ clip_id: "v" })]);
    expect(runner.calls).toEqual([]);
  });

  it("errors without a context", async () => {
    const r = (await inspectTimelineTool({}, null)) as Any;
    expect(r.ok).toBe(false);
    expect(r.error).toBe("client tool runtime not ready");
  });

  it("errors when the timeline is missing, in words that name no file", async () => {
    const r = (await inspectTimelineTool({}, ctxWith(NOOP_RUNNER))) as Any;
    expect(r.ok).toBe(false);
    expect(String(r.error)).toMatch(/the project's timeline could not be read/);
    expect(String(r.error)).not.toMatch(/\.json|author it first|bootstrap/);
  });

  it("errors on an empty timeline", async () => {
    const fs = new MockFs();
    seedTimeline(fs, {
      units: "frames",
      canvas: { width: 200, height: 100, fps: 30 },
      tracks: [],
      failures: [],
    });
    const r = (await inspectTimelineTool({}, ctxWith(NOOP_RUNNER, fs))) as Any;
    expect(r.ok).toBe(false);
    expect(String(r.error)).toContain("empty");
  });

  it("surfaces preflight errors for an invalid timeline", async () => {
    const fs = new MockFs();
    seedTimeline(fs, {
      units: "frames",
      canvas: { width: 0, height: 100, fps: 30 },
      tracks: [],
      failures: [],
    });
    const r = (await inspectTimelineTool({}, ctxWith(NOOP_RUNNER, fs))) as Any;
    expect(r.ok).toBe(false);
    expect(String(r.error)).toMatch(/preflight/);
    expect(r.preflight_errors.length).toBeGreaterThan(0);
  });

  it("renders each sampled frame as its own one-frame window, never the timeline", async () => {
    const fs = new MockFs();
    seedTimeline(fs);
    const runner = frameRunner(fs);
    const r = (await inspectTimelineTool(
      { start_frame: 0, end_frame: 60, max_frames: 3 },
      ctxWith(runner, fs),
    )) as Any;
    expect(r.ok).toBe(true);
    expect(r.frame_numbers).toEqual([10, 30, 50]);
    expect(r.frames_attached).toBe(3);
    // One run per frame asked for and nothing else: no intermediate render of the timeline.
    expect(runner.calls.map((c) => c.frame).sort((a, b) => a - b)).toEqual([10, 30, 50]);
    for (const c of runner.calls) {
      expect(c.args[c.args.indexOf("-frames:v") + 1]).toBe("1");
      expect(c.args[c.args.length - 1]).toMatch(/\.jpg$/);
      expect(c.args.slice(-3, -1), "JPEG quality").toEqual(["-q:v", "4"]);
      expect(c.progress, "a look fed the export's progress bar").toBe(false);
    }
    expect((r.frames as Any[]).map((f) => f.time_s)).toEqual([0.333, 1, 1.667]);
    expect(r._attachments[1].caption).toBe("timeline frame 30 (1.00s)");
    expect(
      r._attachments.every((a: Any) => a.kind === "image" && a.path.includes("inspect/tl_")),
    ).toBe(true);
    expect(r.canvas).toMatchObject({ width: 200, height: 100, fps: 30 });
    expect(r.coordinate_grid).toBe("0-1, origin top-left");
  });

  it("samples 6 frames by default and never more than 12", async () => {
    const fs = new MockFs();
    seedTimeline(fs, longTimeline(900));
    const runner = frameRunner(fs);
    const six = (await inspectTimelineTool(
      { start_frame: 0, end_frame: 600 },
      ctxWith(runner, fs),
    )) as Any;
    expect(six.frame_numbers).toEqual([50, 150, 250, 350, 450, 550]);
    const many = (await inspectTimelineTool(
      { start_frame: 0, end_frame: 900, max_frames: 40 },
      ctxWith(runner, fs),
    )) as Any;
    expect(many.frame_numbers).toHaveLength(12);
    expect(runner.calls).toHaveLength(18);
  });

  it("samples a single frame when end_frame is omitted", async () => {
    const fs = new MockFs();
    seedTimeline(fs);
    const runner = frameRunner(fs);
    const r = (await inspectTimelineTool({ start_frame: 12 }, ctxWith(runner, fs))) as Any;
    expect(r.ok).toBe(true);
    expect(r.frame_numbers).toEqual([12]);
    expect(r.frames_attached).toBe(1);
    expect(runner.calls.map((c) => c.frame)).toEqual([12]);
  });

  it("looks at frame 0 when no frame is given", async () => {
    const fs = new MockFs();
    seedTimeline(fs);
    const runner = frameRunner(fs);
    const r = (await inspectTimelineTool({}, ctxWith(runner, fs))) as Any;
    expect(r.ok).toBe(true);
    expect(r.frame_numbers).toEqual([0]);
    expect(r.out_of_range).toBeUndefined();
    expect(runner.calls.map((c) => c.frame)).toEqual([0]);
  });

  it("reports frames past the end instead of rendering them", async () => {
    const fs = new MockFs();
    seedTimeline(fs); // 60 frames: 0-59
    const runner = frameRunner(fs);
    const r = (await inspectTimelineTool(
      { start_frame: 30, end_frame: 90, max_frames: 3 },
      ctxWith(runner, fs),
    )) as Any;
    expect(r.ok).toBe(true);
    expect(r.frame_numbers).toEqual([40]);
    expect(r.out_of_range).toEqual([60, 80]);
    expect(r.duration_frames).toBe(60);
    expect(runner.calls.map((c) => c.frame)).toEqual([40]);
  });

  it("refuses when every frame is outside the timeline, and names the range", async () => {
    const fs = new MockFs();
    seedTimeline(fs);
    const runner = frameRunner(fs);
    for (const start_frame of [60, -5]) {
      const r = (await inspectTimelineTool({ start_frame }, ctxWith(runner, fs))) as Any;
      expect(r.ok).toBe(false);
      expect(String(r.error)).toMatch(/0.*59/);
      expect(r.out_of_range).toEqual([start_frame]);
    }
    expect(runner.calls).toHaveLength(0);
  });

  it("keeps the other frames when one fails, and says why that one failed", async () => {
    const fs = new MockFs();
    seedTimeline(fs);
    fs.touch("/a.mp4");
    const runner = frameRunner(fs, {
      fail: (f) => (f === 30 ? "Error while filtering: boom at 30" : null),
    });
    const r = (await inspectTimelineTool(
      { start_frame: 0, end_frame: 60, max_frames: 3 },
      ctxWith(runner, fs),
    )) as Any;
    expect(r.ok).toBe(true);
    expect(r.frames_attached).toBe(2);
    const bad = (r.frames as Any[]).find((f) => f.frame === 30);
    expect(bad.ok).toBe(false);
    expect(String(bad.error)).toContain("boom at 30");
    expect((r._attachments as Any[]).some((a) => String(a.caption).includes("frame 30"))).toBe(
      false,
    );
  });

  it("fails as a whole when no frame renders", async () => {
    const fs = new MockFs();
    seedTimeline(fs);
    fs.touch("/a.mp4");
    const runner = frameRunner(fs, { fail: () => "Invalid argument" });
    const r = (await inspectTimelineTool({ start_frame: 12 }, ctxWith(runner, fs))) as Any;
    expect(r.ok).toBe(false);
    expect(String(r.error)).toContain("Invalid argument");
  });

  it("does not report a frame ffmpeg exited cleanly without writing", async () => {
    const fs = new MockFs();
    seedTimeline(fs);
    fs.touch("/a.mp4");
    const runner = frameRunner(fs, { write: (f) => f !== 30 });
    const r = (await inspectTimelineTool(
      { start_frame: 0, end_frame: 60, max_frames: 3 },
      ctxWith(runner, fs),
    )) as Any;
    expect(r.ok).toBe(true);
    expect(r.frames_attached).toBe(2);
    const bad = (r.frames as Any[]).find((f) => f.frame === 30);
    expect(bad.ok).toBe(false);
    expect(String(bad.error)).toMatch(/wrote no image/);
  });

  it("never hands back what a FAILED run left on disk", async () => {
    const fs = new RenameFs();
    seedTimeline(fs);
    fs.touch("/a.mp4");
    const runner = frameRunner(fs, { fail: () => "killed", partial: true });
    const r = (await inspectTimelineTool({ start_frame: 12 }, ctxWith(runner, fs))) as Any;
    expect(r.ok).toBe(false);
    const left = [...fs.files.keys()].filter((k) => k.includes("/inspect/") && /\.jpg$/.test(k));
    expect(left).toEqual([]); // neither the half-written temp nor a frame under the real name
  });

  // ffmpeg's account of a missing input is "code=-2" and a path; a user whose source sat in iCloud
  // got exactly that, naming neither the clip nor what to do (UJ-012, 2026-10-02).
  it("names the clip whose media is not on disk", async () => {
    const fs = new MockFs(); // /a.mp4 was never written: the file is gone
    seedTimeline(fs);
    const runner = frameRunner(fs, { fail: () => "/a.mp4: No such file or directory" });
    const r = (await inspectTimelineTool({ start_frame: 12 }, ctxWith(runner, fs))) as Any;
    expect(r.ok).toBe(false);
    expect(String(r.error)).toMatch(/clip c1 uses 'a\.mp4'.*not on disk/);
  });

  it("lists the clips on canvas in each frame, top layer first", async () => {
    const fs = new MockFs();
    const media = (id: string, ref: string, tin: number, tout: number, extra = {}): Any => ({
      id,
      kind: "video",
      media_ref: ref,
      source_in: 0,
      source_out: tout - tin,
      timeline_in: tin,
      timeline_out: tout,
      ...extra,
    });
    seedTimeline(fs, {
      units: "frames",
      canvas: { width: 200, height: 100, fps: 30 },
      tracks: [
        { id: "v1", kind: "video", z: 0, clips: [media("a", "/a.mp4", 0, 90)] },
        {
          id: "v2",
          kind: "video",
          z: 1,
          clips: [media("b", "/b.mp4", 30, 60), media("d", "/d.mp4", 60, 90, { disabled: true })],
        },
        {
          id: "t1",
          kind: "text",
          z: 2,
          clips: [{ id: "t", kind: "text", content: "Title", timeline_in: 0, timeline_out: 20 }],
        },
        { id: "v3", kind: "video", z: 3, hidden: true, clips: [media("h", "/h.mp4", 0, 90)] },
        {
          id: "a1",
          kind: "audio",
          z: 4,
          clips: [{ ...media("m", "/m.wav", 0, 90), kind: "audio" }],
        },
      ],
      failures: [],
    });
    const look = async (args: Record<string, unknown>): Promise<Record<number, string[]>> => {
      const r = (await inspectTimelineTool(args, ctxWith(frameRunner(fs), fs))) as Any;
      expect(r.ok, JSON.stringify(r)).toBe(true);
      return Object.fromEntries((r.frames as Any[]).map((f) => [f.frame, f.visible_clips]));
    };
    expect(await look({ start_frame: 0, end_frame: 90, max_frames: 3 })).toEqual({
      15: ["t", "a"],
      45: ["b", "a"],
      75: ["a"], // d is disabled, h is on a hidden track, m is sound
    });
    // A clip is on canvas from its first frame up to, not including, its out frame.
    expect(await look({ start_frame: 29 })).toEqual({ 29: ["a"] });
    expect(await look({ start_frame: 30 })).toEqual({ 30: ["b", "a"] });
    expect(await look({ start_frame: 59 })).toEqual({ 59: ["b", "a"] });
    expect(await look({ start_frame: 60 })).toEqual({ 60: ["a"] });
  });

  it("lists both clips through a transition: the incoming lead-in and the outgoing hold", async () => {
    const fs = new MockFs();
    const clip = (id: string, tin: number, tout: number, extra = {}): Any => ({
      id,
      kind: "video",
      media_ref: `/${id}.mp4`,
      source_in: 0,
      source_out: tout - tin,
      timeline_in: tin,
      timeline_out: tout,
      ...extra,
    });
    seedTimeline(fs, {
      units: "frames",
      canvas: { width: 200, height: 100, fps: 30 },
      tracks: [
        {
          id: "v1",
          kind: "video",
          z: 0,
          clips: [
            clip("x", 0, 60),
            clip("y", 60, 120, { transition_in: { kind: "crossfade", duration: 10 } }),
          ],
        },
      ],
      failures: [],
    });
    const visible = async (frame: number): Promise<string[]> => {
      const r = (await inspectTimelineTool(
        { start_frame: frame },
        ctxWith(frameRunner(fs), fs),
      )) as Any;
      return r.frames[0].visible_clips;
    };
    // A 10-frame crossfade is centred on the cut at 60: y fades in from 55, x holds under it to 65.
    expect(await visible(54)).toEqual(["x"]);
    expect(await visible(55)).toEqual(["y", "x"]);
    expect(await visible(64)).toEqual(["y", "x"]);
    expect(await visible(65)).toEqual(["y"]);
  });

  it("passes on what the renderer warned about", async () => {
    const fs = new MockFs();
    const clip = (id: string, tin: number, tout: number, extra = {}): Any => ({
      id,
      kind: "video",
      media_ref: `/${id}.mp4`,
      source_in: 0,
      source_out: tout - tin,
      timeline_in: tin,
      timeline_out: tout,
      ...extra,
    });
    seedTimeline(fs, {
      units: "frames",
      canvas: { width: 200, height: 100, fps: 30 },
      tracks: [
        {
          id: "v1",
          kind: "video",
          z: 0,
          clips: [
            clip("x", 0, 60),
            clip("y", 60, 120, { transition_in: { kind: "custom", duration: 10, expr: "A*P" } }),
          ],
        },
      ],
      failures: [],
    });
    const r = (await inspectTimelineTool({ start_frame: 58 }, ctxWith(frameRunner(fs), fs))) as Any;
    expect(r.ok).toBe(true);
    expect((r.warnings as string[]).some((w) => /custom expr not evaluated/.test(w))).toBe(true);
  });

  it("draws the grid at the size the frame comes out, labelled with its frame number", async () => {
    const fs = new MockFs();
    seedTimeline(fs); // 200x100 canvas -> 768x384 after the fit to 768
    fs.putBytes("C:/res/fonts/Poppins-Regular.ttf", new Uint8Array([1, 2, 3]));
    const runner = frameRunner(fs);
    await inspectTimelineTool({ start_frame: 30 }, ctxWith(runner, fs));
    const [c] = runner.calls;
    const graph = c.args[c.args.indexOf("-filter_complex") + 1];
    expect(graph).toContain(
      "scale=768:768:force_original_aspect_ratio=decrease,ass=f=grid_f30.ass:fontsdir=fonts",
    );
    expect(c.grid, "the grid file was not staged before ffmpeg ran").toBeDefined();
    expect(c.font, "the labels' font was not staged beside it").toBe(true);
    expect(c.grid).toContain("PlayResX: 768");
    expect(c.grid).toContain("PlayResY: 384");
    expect(c.grid).toContain("}f30");
  });

  it("starts no frame once the call is cancelled", async () => {
    const fs = new MockFs();
    seedTimeline(fs, longTimeline(900));
    const stop = new AbortController();
    const runner = frameRunner(fs, { delay: () => 5, onRun: () => stop.abort() });
    const ctx = { ...ctxWith(runner, fs), signal: stop.signal };
    const r = (await inspectTimelineTool(
      { start_frame: 0, end_frame: 900, max_frames: 12 },
      ctx,
    )) as Any;
    expect(r.ok).toBe(false);
    expect(String(r.error)).toMatch(/cancel/i);
    expect(runner.calls.length).toBeLessThanOrEqual(4); // only what was already in flight
  });

  // Frames used to be extracted one after another, so an 8-frame call paid eight ffmpeg startups end
  // to end. A test that only counts calls cannot tell serial from concurrent, so this watches how
  // many are IN FLIGHT at once.
  it("renders frames concurrently, at most 4 at once", async () => {
    const fs = new MockFs();
    seedTimeline(fs, longTimeline(900));
    let inFlight = 0;
    let peak = 0;
    const inner = frameRunner(fs);
    const runner: CommandRunner = {
      run: async (...a: Parameters<CommandRunner["run"]>) => {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await new Promise((r) => setTimeout(r, 5));
        try {
          return await inner.run(...a);
        } finally {
          inFlight -= 1;
        }
      },
    };
    const r = (await inspectTimelineTool(
      { start_frame: 0, end_frame: 900, max_frames: 12 },
      ctxWith(runner, fs),
    )) as Any;
    expect(r.frames_attached).toBe(12);
    expect(peak, "frames rendered one at a time").toBeGreaterThan(1);
    expect(peak, "more renders at once than the machine is promised").toBeLessThanOrEqual(4);
  });

  it("reports frames in REQUEST order even when later ones finish first", async () => {
    const fs = new MockFs();
    seedTimeline(fs);
    const runner = frameRunner(fs, { delay: (f) => Math.max(0, 40 - f / 2) });
    const r = (await inspectTimelineTool(
      { start_frame: 0, end_frame: 60, max_frames: 4 },
      ctxWith(runner, fs),
    )) as Any;
    const reported = (r.frames as Array<{ frame: number }>).map((f) => f.frame);
    expect(reported).toEqual(r.frame_numbers);
    expect([...reported].sort((a, b) => a - b)).toEqual(reported);
    const captions = (r._attachments as Any[]).map((a) =>
      Number(/frame (\d+)/.exec(a.caption)?.[1]),
    );
    expect(captions).toEqual(reported);
  });

  // art-daddy/backlog#273: four looks at once ran sixteen ffmpeg (four lanes each), and in the field one frame of a
  // 480x272 clip then took two minutes. The app runs at most four timeline frames at once, whoever asks, however many
  // processes its pool lets media looks run.
  it("four looks at once run at most four ffmpeg at a time between them, and every frame still comes back", async () => {
    __resetLookPool(new LookPool(16));
    const fs = new MockFs();
    seedTimeline(fs, longTimeline(900));
    let inFlight = 0;
    let peak = 0;
    const inner = frameRunner(fs);
    const runner: CommandRunner = {
      run: async (...a: Parameters<CommandRunner["run"]>) => {
        if (a[0] !== "ffmpeg") return inner.run(...a);
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await new Promise((r) => setTimeout(r, 5));
        try {
          return await inner.run(...a);
        } finally {
          inFlight -= 1;
        }
      },
    };
    const looks = (await Promise.all(
      [0, 200, 400, 600].map((start) =>
        inspectTimelineTool(
          { start_frame: start, end_frame: start + 200, max_frames: 12 },
          ctxWith(runner, fs),
        ),
      ),
    )) as Any[];
    for (const r of looks) expect(r.frames_attached).toBe(12);
    expect(peak, "frames rendered one at a time").toBeGreaterThan(1);
    expect(peak, "more timeline frames at once than the app allows").toBeLessThanOrEqual(
      TIMELINE_LOOK_SLOTS,
    );
  });

  // art-daddy/backlog#273: a look's frames ran at the window's speed on Windows while exports ran at full speed.
  it("starts every frame's ffmpeg as a look's, which the app runs at full speed", async () => {
    const fs = new MockFs();
    seedTimeline(fs, longTimeline(900));
    const inner = frameRunner(fs);
    const asLook: boolean[] = [];
    const runner: CommandRunner = {
      run: (...a: Parameters<CommandRunner["run"]>) => {
        if (a[0] === "ffmpeg") asLook.push(startedForLook());
        return inner.run(...a);
      },
    };
    const r = (await inspectTimelineTool(
      { start_frame: 0, end_frame: 900, max_frames: 6 },
      ctxWith(runner, fs),
    )) as Any;
    expect(r.frames_attached).toBe(6);
    expect(asLook).toEqual([true, true, true, true, true, true]);
  });

  // art-daddy/backlog#273: the seek of a frame deep in a clip lands early so a screen recording's gaps are filled as the
  // export fills them. A source whose probe says its frames come at one constant rate has no gap: one second is enough.
  it.each([
    { rates: ["30/1", "30/1"], early: 1 },
    { rates: ["30/1", "1785/71"], early: 2 }, // a screen recording: frames missing, a lower average
    { rates: null, early: 2 }, // the probe said nothing
  ])(
    "seeks a frame deep in a clip $early s early for a source with rates $rates",
    async ({ rates, early }) => {
      const fs = new MockFs();
      seedTimeline(fs, longTimeline(900));
      const inner = frameRunner(fs);
      const runner: CommandRunner = {
        run: async (...a: Parameters<CommandRunner["run"]>) => {
          if (a[0] === "ffprobe" && a[1].includes("-show_streams"))
            return {
              code: rates ? 0 : 1,
              stdout: rates
                ? JSON.stringify({
                    format: { format_name: "mov,mp4", duration: "30", size: "1000" },
                    streams: [
                      {
                        codec_type: "video",
                        width: 200,
                        height: 100,
                        codec_name: "h264",
                        pix_fmt: "yuv420p",
                        r_frame_rate: rates[0],
                        avg_frame_rate: rates[1],
                      },
                    ],
                  })
                : "",
              stderr: "",
            };
          return inner.run(...a);
        },
      };
      const r = (await inspectTimelineTool(
        { start_frame: 600 },
        {
          ...ctxWith(runner, fs),
          // no GPU proof runs among the frames counted here
          lookDecode: createLookDecoder({ os: () => "linux", storage: null, now: () => 1 }),
        },
      )) as Any;
      expect(r.ok, JSON.stringify(r).slice(0, 400)).toBe(true);
      const args = inner.calls[0].args;
      // frame 600 is 20 s into the clip
      expect(Number(args[args.indexOf("-ss") + 1])).toBeCloseTo(20 - early, 6);
    },
  );

  // art-daddy/backlog#273: each lane took every decoder thread ffmpeg would give it. A look now asks for its share of the
  // PC's logical processors, shared by the processes the app runs at once (tools/lookPool.ts).
  it("gives each frame's decoder its share of the PC's processors", async () => {
    __resetLookPool();
    vi.stubGlobal("navigator", { ...globalThis.navigator, hardwareConcurrency: 16 });
    try {
      const fs = new MockFs();
      seedTimeline(fs, longTimeline(900));
      const runner = frameRunner(fs);
      const r = (await inspectTimelineTool(
        { start_frame: 0, end_frame: 900, max_frames: 6 },
        ctxWith(runner, fs),
      )) as Any;
      expect(r.frames_attached).toBe(6);
      for (const c of runner.calls) expect(c.args[c.args.indexOf("-threads:v") + 1]).toBe("4");
      const one = frameRunner(fs);
      await inspectTimelineTool({ start_frame: 450 }, ctxWith(one, fs));
      // a look of one frame alone may use the whole PC
      expect(one.calls[0].args[one.calls[0].args.indexOf("-threads:v") + 1]).toBe("16");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  // art-daddy/backlog#273: the look switch (lookLean.ts), both speed-ups on as it ships (decided 15 Dec 2026): a layer whose
  // preview copy exists and can stand for it is read from the copy (in software), and the frame is composited at the look's
  // size. "off" switches both off. An export never reads the switch (timeline/render.test.ts).
  describe("the look switch", () => {
    const LEAN = "artdaddy-look-lean-v1";
    const wide = {
      units: "frames",
      canvas: { width: 1920, height: 1080, fps: 30 },
      tracks: [
        {
          id: "v1",
          kind: "video",
          z: 0,
          clips: [
            {
              id: "c1",
              kind: "video",
              media_ref: "/a.mp4",
              source_in: 0,
              source_out: 900,
              timeline_in: 0,
              timeline_out: 900,
            },
          ],
        },
      ],
      failures: [],
    };
    /** A runner whose probe says `facts` of the picture (its pixel format, and its colour where given), and which puts a
     *  preview copy where the app keeps one, if `copy`. */
    const setup = (facts: string | Record<string, string>, copy: boolean) => {
      const fs = new MockFs();
      seedTimeline(fs, wide);
      const inner = gpu(frameRunner(fs));
      const copies: string[] = [];
      const probed: string[] = [];
      const runner: CommandRunner = {
        run: async (...a: Parameters<CommandRunner["run"]>) => {
          if (a[0] === "ffprobe" && a[1].includes("-show_streams")) {
            const source = a[1][a[1].length - 1];
            probed.push(source);
            if (copy) {
              const at = joinPath(DIR, proxyRel(source));
              fs.touch(at);
              copies.push(at);
            }
            return {
              code: 0,
              stdout: JSON.stringify({
                format: { format_name: "mov,mp4", duration: "30", size: "1000" },
                streams: [
                  {
                    codec_type: "video",
                    width: 1920,
                    height: 1080,
                    codec_name: "h264",
                    ...(typeof facts === "string" ? { pix_fmt: facts } : facts),
                    r_frame_rate: "30/1",
                    avg_frame_rate: "30/1",
                  },
                ],
              }),
              stderr: "",
            };
          }
          return inner.run(...a);
        },
      };
      return { fs, inner, runner, copies, probed };
    };
    const look = async (s: ReturnType<typeof setup>): Promise<string[]> => {
      const r = (await inspectTimelineTool(
        { start_frame: 600 },
        { ...ctxWith(s.runner, s.fs), lookDecode: windows() },
      )) as Any;
      expect(r.ok, JSON.stringify(r).slice(0, 400)).toBe(true);
      return s.inner.renders[s.inner.renders.length - 1];
    };
    const inputs = (args: string[]): string[] => args.filter((_, i) => args[i - 1] === "-i");
    const graph = (args: string[]): string => args[args.indexOf("-filter_complex") + 1];
    /** The switch as stored, or nothing stored (null). */
    const switchTo = (word: string | null): void =>
      word === null ? localStorage.removeItem(LEAN) : localStorage.setItem(LEAN, word);
    afterEach(() => localStorage.removeItem(LEAN));

    it("is both on as it ships: with nothing set, an 8-bit SDR layer is read from its copy in software, composited at the look's size", async () => {
      for (const word of [null, "both"]) {
        switchTo(word);
        const s = setup("yuv420p", true);
        const args = await look(s);
        expect(s.copies, String(word)).toHaveLength(1);
        expect(inputs(args), String(word)).toEqual([s.copies[0]]);
        expect(args, String(word)).not.toContain("-hwaccel");
        expect(graph(args), String(word)).toContain("s=768x432");
        expect(graph(args), String(word)).not.toContain("1920x1080");
      }
    });

    it("switched off, reads the original at the canvas's size, on the GPU where it may, even where a copy is kept", async () => {
      switchTo("off");
      const s = setup("yuv420p", true);
      const args = await look(s);
      expect(s.copies).toHaveLength(1);
      expect(inputs(args)).not.toContain(s.copies[0]);
      expect(inputs(args)).toEqual([s.probed[0]]);
      expect(graph(args)).toContain("s=1920x1080");
      expect(graph(args)).not.toContain("768x432");
      expect(args).toContain("-hwaccel");
    });

    it("keeps the original for a 10-bit, an HDR or a wide-gamut layer, and for a layer with no copy, whatever the switch says", async () => {
      const kept: Array<[string, Record<string, string>, boolean]> = [
        ["10-bit", { pix_fmt: "yuv420p10le" }, true],
        [
          "HDR10",
          { pix_fmt: "yuv420p10le", color_transfer: "smpte2084", color_primaries: "bt2020" },
          true,
        ],
        ["PQ at 8 bits", { pix_fmt: "yuv420p", color_transfer: "smpte2084" }, true],
        ["HLG at 8 bits", { pix_fmt: "yuv420p", color_transfer: "arib-std-b67" }, true],
        ["wide gamut", { pix_fmt: "yuv420p", color_primaries: "bt2020" }, true],
        ["no copy", { pix_fmt: "yuv420p" }, false],
      ];
      for (const word of [null, "both", "copy"])
        for (const [what, facts, copy] of kept) {
          switchTo(word);
          const s = setup(facts, copy);
          const args = await look(s);
          const label = `${what}, switch ${String(word)}`;
          expect(inputs(args), label).toEqual([s.probed[0]]);
          expect(
            inputs(args).some((p) => p.includes("proxies")),
            label,
          ).toBe(false);
          // the size follows the switch alone: "copy" keeps the canvas's
          expect(graph(args), label).toContain(word === "copy" ? "s=1920x1080" : "s=768x432");
        }
    });

    // Review of art-daddy/artdaddy#206, later item 2: the mode is on by default and can be switched, so a frame drawn in one
    // mode must never answer a look in another. Each mode's frame keeps its own name in the project's cache.
    it("never serves a frame drawn in one mode for a look in another, in either order", async () => {
      const cached = () => {
        const fs = new StatFs();
        seedTimeline(fs, wide);
        fs.touch("/a.mp4");
        fs.sizes.set(joinPath("/a.mp4"), 1000);
        return { fs, runner: frameRunner(fs) };
      };
      const lookIn = async (
        c: ReturnType<typeof cached>,
        word: string | null,
      ): Promise<{ path: string; ran: string[][] }> => {
        switchTo(word);
        const before = c.runner.calls.length;
        const r = (await inspectTimelineTool({ start_frame: 12 }, ctxWith(c.runner, c.fs))) as Any;
        expect(r.ok, JSON.stringify(r).slice(0, 400)).toBe(true);
        return {
          path: (r._attachments as Any[])[0].path,
          ran: c.runner.calls.slice(before).map((call) => call.args),
        };
      };
      const one = cached();
      const off = await lookIn(one, "off");
      expect(off.ran).toHaveLength(1);
      expect(graph(off.ran[0])).toContain("s=1920x1080");
      // switched on: drawn again, in its own mode, under a name of its own
      const both = await lookIn(one, "both");
      expect(both.ran, "a frame drawn off answered a look with both on").toHaveLength(1);
      expect(graph(both.ran[0])).toContain("s=768x432");
      expect(both.path).not.toBe(off.path);
      // each mode's frame answers its own mode again, never the other's; nothing set is both
      const offAgain = await lookIn(one, "off");
      expect(offAgain.ran, "a frame drawn with both on answered a look switched off").toHaveLength(
        0,
      );
      expect(offAgain.path).toBe(off.path);
      const asShipped = await lookIn(one, null);
      expect(asShipped.ran).toHaveLength(0);
      expect(asShipped.path).toBe(both.path);
      // the size or the copy alone is a mode of its own
      const size = await lookIn(one, "size");
      const copy = await lookIn(one, "copy");
      expect(size.ran).toHaveLength(1);
      expect(copy.ran).toHaveLength(1);
      expect(new Set([off.path, both.path, size.path, copy.path]).size).toBe(4);
      // the opposite order: both first, then off on a fresh cache
      const two = cached();
      const first = await lookIn(two, null);
      const then = await lookIn(two, "off");
      expect(first.ran).toHaveLength(1);
      expect(then.ran, "a frame drawn with both on answered a look switched off").toHaveLength(1);
      expect(graph(then.ran[0])).toContain("s=1920x1080");
    });

    // Review of art-daddy/artdaddy#206, later item 3: every source is probed (its seek margin, and whether its copy may stand
    // for it), so a probe that hangs on a slow disk must end with the look's Stop, as its frames' processes do.
    it("ends a source's probe with the look's Stop: a probe that hangs never holds the look", async () => {
      const fs = new MockFs();
      seedTimeline(fs, wide);
      const inner = frameRunner(fs);
      const stop = new AbortController();
      let probing: () => void = () => undefined;
      const asked = new Promise<void>((resolve) => (probing = resolve));
      let answeredLate = false;
      const late: ReturnType<typeof setTimeout>[] = [];
      const runner: CommandRunner = {
        run: (...a: Parameters<CommandRunner["run"]>) => {
          if (a[0] === "ffprobe" && a[1].includes("-show_streams")) {
            probing();
            // answers when its process is stopped, or, much later, on its own
            return new Promise((resolve) => {
              const done = (): void => resolve({ code: 1, stdout: "", stderr: "stopped" });
              late.push(
                setTimeout(() => {
                  answeredLate = true;
                  done();
                }, 4000),
              );
              a[2]?.addEventListener("abort", done, { once: true });
            });
          }
          return inner.run(...a);
        },
      };
      try {
        const looking = inspectTimelineTool(
          { start_frame: 600 },
          { ...ctxWith(runner, fs), signal: stop.signal, lookDecode: windows() },
        );
        await asked;
        stop.abort();
        const r = (await looking) as Any;
        expect(answeredLate, "the look waited for the probe to end on its own").toBe(false);
        expect(r.ok).toBe(false);
        expect(String(r.error)).toMatch(/cancel/i);
        expect(inner.calls, "a frame was rendered after the Stop").toHaveLength(0);
      } finally {
        for (const t of late) clearTimeout(t);
      }
    }, 15_000);
  });
});

/** MockFs plus the cheap size the frame cache keys on. Without `stat` the store's byteSize
 *  answers null and the cache turns itself off. */
class StatFs extends MockFs {
  sizes = new Map<string, number>();
  async stat(p: string): Promise<{ isDirectory: boolean; size: number }> {
    const k = joinPath(p);
    if (!this.files.has(k)) throw new Error("ENOENT");
    return { isDirectory: false, size: this.sizes.get(k) ?? 1 };
  }
}

/** A StatFs that can delete but not rename (a platform without atomic moves). */
class RemoveFs extends StatFs {
  async remove(p: string): Promise<void> {
    const k = joinPath(p);
    for (const f of [...this.files.keys()])
      if (f === k || f.startsWith(`${k}/`)) this.files.delete(f);
  }
}

/** A StatFs that can rename and delete, as the desktop fs can. */
class RenameFs extends StatFs {
  renamedOnto = new Map<string, string[]>();
  async rename(from: string, to: string): Promise<void> {
    const v = this.files.get(joinPath(from));
    if (v === undefined) throw new Error("ENOENT");
    this.files.delete(joinPath(from));
    this.files.set(joinPath(to), v);
    this.renamedOnto.set(joinPath(to), [...(this.renamedOnto.get(joinPath(to)) ?? []), v]);
  }
  async remove(p: string): Promise<void> {
    const k = joinPath(p);
    for (const f of [...this.files.keys()])
      if (f === k || f.startsWith(`${k}/`)) this.files.delete(f);
  }
}

describe("inspectTimelineTool renders a frame again only when it would look different", () => {
  const setup = <T extends StatFs>(fs: T): T => {
    seedTimeline(fs);
    fs.touch("/a.mp4");
    fs.sizes.set(joinPath("/a.mp4"), 1000);
    return fs;
  };
  const look = async (fs: MockFs, runner: CommandRunner): Promise<Any> =>
    (await inspectTimelineTool(
      { start_frame: 0, end_frame: 60, max_frames: 2 },
      ctxWith(runner, fs),
    )) as Any;
  const paths = (r: Any): string[] => (r._attachments as Any[]).map((a) => a.path);

  it("answers a repeat from the frames it already rendered", async () => {
    const fs = setup(new StatFs());
    const runner = frameRunner(fs);
    const first = await look(fs, runner);
    const second = await look(fs, runner);
    expect(second.ok).toBe(true);
    // The repeat still RETURNS its frames: a cache that skipped the answer too would pass a count.
    expect(paths(second)).toEqual(paths(first));
    expect(runner.calls).toHaveLength(2);
  });

  it("renders again, under new names, when the timeline or its media changed", async () => {
    const fs = setup(new StatFs());
    const runner = frameRunner(fs);
    const first = await look(fs, runner);
    // A generation landing on its placeholder: same clip, same times, different bytes.
    fs.sizes.set(joinPath("/a.mp4"), 2000);
    const media = await look(fs, runner);
    expect(runner.calls).toHaveLength(4);
    seedTimeline(fs, {
      ...SEED_TIMELINE,
      tracks: [
        {
          ...SEED_TIMELINE.tracks[0],
          clips: [{ ...SEED_TIMELINE.tracks[0].clips[0], opacity: 0.5 }],
        },
      ],
    });
    const edited = await look(fs, runner);
    expect(runner.calls).toHaveLength(6);
    // An earlier round's frame keeps showing what that round saw.
    const all = [...paths(first), ...paths(media), ...paths(edited)];
    expect(new Set(all).size).toBe(all.length);
  });

  it("renders every time, under fresh names, when the platform cannot size a file", async () => {
    const fs = new MockFs(); // no stat
    seedTimeline(fs);
    const runner = frameRunner(fs);
    const a = await look(fs, runner);
    const b = await look(fs, runner);
    // Fail toward a slow answer, never a stale one.
    expect(runner.calls).toHaveLength(4);
    expect(paths(a).some((p) => paths(b).includes(p))).toBe(false);
  });

  it("two identical looks at once never rewrite the frame the first one returned", async () => {
    const fs = setup(new RenameFs());
    const runner = frameRunner(fs, { delay: () => 5 });
    const ctx = ctxWith(runner, fs);
    const [x, y] = (await Promise.all([
      inspectTimelineTool({ start_frame: 12 }, ctx),
      inspectTimelineTool({ start_frame: 12 }, ctx),
    ])) as Any[];
    const [px] = paths(x);
    expect(paths(y)).toEqual([px]);
    // Each run wrote a .jpg of its own, never the final name, and only a rename put one there.
    for (const c of runner.calls) {
      expect(c.args[c.args.length - 1]).toMatch(/\.jpg$/);
      expect(joinPath(c.args[c.args.length - 1])).not.toBe(joinPath(px));
    }
    // Written once, by a rename (never half-written in place), and never replaced afterwards.
    expect(fs.renamedOnto.get(joinPath(px))).toHaveLength(1);
    expect(fs.files.get(joinPath(px))).toBe(fs.renamedOnto.get(joinPath(px))![0]);
    expect([...fs.files.keys()].filter((k) => k.includes(".tmp"))).toEqual([]);
  });

  it("keeps the frame on a platform that can delete but not rename", async () => {
    const fs = setup(new RemoveFs());
    const r = await look(fs, frameRunner(fs));
    expect(r.frames_attached).toBe(2);
    for (const p of paths(r)) expect(fs.files.has(joinPath(p)), p).toBe(true);
  });
});

const PROBE_2x2 = JSON.stringify({
  format: { format_name: "png_pipe", size: "100" },
  streams: [{ codec_type: "video", width: 2, height: 2, codec_name: "png" }],
});

/** ffprobe -> 2x2 dims; ffmpeg rawvideo -> writes `buf` bytes to the .raw output
 *  (null = decode produced nothing); any other ffmpeg -> touches its output. */
function colorRunner(
  fs: MockFs,
  buf: Uint8Array | null = new Uint8Array(12).fill(128),
): CommandRunner {
  return {
    run: vi.fn(async (program: string, args: string[]) => {
      if (program === "ffprobe") return { code: 0, stdout: PROBE_2x2, stderr: "" };
      const out = args[args.length - 1];
      if (args.includes("rawvideo")) {
        if (buf) fs.putBytes(out, buf);
        return { code: 0, stdout: "", stderr: "" };
      }
      fs.touch(out);
      return { code: 0, stdout: "", stderr: "" };
    }),
  };
}

describe("colorScopes", () => {
  it("measures a uniform mid-gray field", () => {
    const s = colorScopes(new Uint8Array(12).fill(128), 4) as Any;
    expect(s.mean).toEqual([0.502, 0.502, 0.502]);
    expect(s.mean_luma).toBe(0.502);
    expect(s.black_point).toBe(0.502);
    expect(s.white_point).toBe(0.502);
    expect(s.saturation).toBe(0);
    expect(s.warm_cool).toBe(0);
    expect(s.green_magenta).toBe(0);
    expect(s.clip_low_pct).toBe(0);
    expect(s.clip_high_pct).toBe(0);
    expect(s.hue_histogram).toEqual(new Array(12).fill(0));
  });

  it("measures pure red (saturated, warm, hue bin 0)", () => {
    const s = colorScopes(new Uint8Array([255, 0, 0]), 1) as Any;
    expect(s.mean).toEqual([1, 0, 0]);
    expect(s.mean_luma).toBe(0.299);
    expect(s.saturation).toBe(1);
    expect(s.warm_cool).toBe(1);
    expect(s.green_magenta).toBe(-0.5);
    expect(s.hue_histogram[0]).toBe(1);
    expect(s.hue_histogram.slice(1)).toEqual(new Array(11).fill(0));
  });

  it("computes percentiles + clip percentages on a luma ramp", () => {
    // grayscale 0, 85, 170, 255 -> luma 0, .333, .667, 1
    const buf = new Uint8Array([0, 0, 0, 85, 85, 85, 170, 170, 170, 255, 255, 255]);
    const s = colorScopes(buf, 4) as Any;
    expect(s.mean_luma).toBe(0.5);
    expect(s.black_point).toBe(0.01);
    expect(s.white_point).toBe(0.99);
    expect(s.clip_low_pct).toBe(25);
    expect(s.clip_high_pct).toBe(25);
    expect(s.saturation).toBe(0);
  });
});

describe("colorGapHints", () => {
  it("reports directional exposure/saturation/temperature gaps", () => {
    const subj = { mean_luma: 0.4, saturation: 0.3, warm_cool: -0.1 } as Any;
    const ref = { mean_luma: 0.5, saturation: 0.2, warm_cool: 0.1 } as Any;
    const g = colorGapHints(subj, ref) as Any;
    expect(g.d_luma).toBe(0.1);
    expect(g.d_saturation).toBe(-0.1);
    expect(g.d_warm_cool).toBeCloseTo(0.2, 5);
    expect(g.hints.some((h: string) => h.includes("exposure +0.10") && h.includes("darker"))).toBe(
      true,
    );
    expect(g.hints.some((h: string) => h.includes("saturation -0.10"))).toBe(true);
    expect(g.hints.some((h: string) => h.includes("warmer") && h.includes("+0.20"))).toBe(true);
  });

  it("emits no hints when within tolerance", () => {
    const s = { mean_luma: 0.4, saturation: 0.3, warm_cool: 0.1 } as Any;
    const g = colorGapHints(s, {
      mean_luma: 0.41,
      saturation: 0.32,
      warm_cool: 0.12,
    } as Any) as Any;
    expect(g.hints).toEqual([]);
  });
});

describe("inspectColorTool", () => {
  it("errors without a context", async () => {
    expect(((await inspectColorTool({}, null)) as Any).ok).toBe(false);
  });

  it("errors when neither clip_id nor media_ref is given", async () => {
    const fs = new MockFs();
    const r = (await inspectColorTool({}, ctxWith(colorRunner(fs), fs))) as Any;
    expect(r.ok).toBe(false);
    expect(String(r.error)).toContain("provide clip_id or media_ref");
  });

  it("errors when the media_ref does not resolve", async () => {
    const fs = new MockFs();
    const r = (await inspectColorTool(
      { media_ref: "missing.mp4" },
      ctxWith(colorRunner(fs), fs),
    )) as Any;
    expect(r.ok).toBe(false);
    // Names the asset it could not sample, rather than a generic "could not render".
    expect(String(r.error)).toContain("missing.mp4");
  });

  it("measures an image media_ref directly and attaches the frame", async () => {
    const fs = new MockFs();
    fs.touch(joinPath(DIR, "shot.png"));
    const r = (await inspectColorTool(
      { media_ref: "shot.png" },
      ctxWith(colorRunner(fs), fs),
    )) as Any;
    expect(r.ok).toBe(true);
    expect(r.subject).toBe("media");
    expect(r.frame_attached).toBe(1);
    expect(r._attachments).toHaveLength(1);
    expect(r._attachments[0].kind).toBe("image");
    expect(r.scopes).toHaveProperty("mean_luma");
    expect(r.scopes.hue_histogram as number[]).toHaveLength(12);
  });

  it("extracts a frame from a video media_ref before measuring", async () => {
    const fs = new MockFs();
    fs.touch(joinPath(DIR, "clip.mp4"));
    const runner = colorRunner(fs);
    const r = (await inspectColorTool({ media_ref: "clip.mp4" }, ctxWith(runner, fs))) as Any;
    expect(r.ok).toBe(true);
    expect(r.subject).toBe("media");
    // a frame extract (ffmpeg) happened before the rawvideo decode
    expect(
      (runner.run as Any).mock.calls.filter((c: Any[]) => c[0] === "ffmpeg").length,
    ).toBeGreaterThanOrEqual(2);
  });

  it("renders a graded clip frame for a clip_id", async () => {
    const fs = new MockFs();
    seedTimeline(fs); // SEED_TIMELINE places clip 'c1'
    const r = (await inspectColorTool({ clip_id: "c1" }, ctxWith(colorRunner(fs), fs))) as Any;
    expect(r.ok).toBe(true);
    expect(r.subject).toBe("clip");
    expect(r._attachments).toHaveLength(1);
    expect(r.scopes).toHaveProperty("saturation");
  });

  // UJ-012: measuring a clip rendered ALL of it at deliverable quality to look at one frame (44 s
  // median in production). Now it renders that frame, graded, and nothing else.
  it("renders ONE frame of the graded clip, never the clip", async () => {
    const fs = new MockFs();
    seedTimeline(fs);
    const runner = colorRunner(fs);
    const r = (await inspectColorTool({ clip_id: "c1", at_frame: 40 }, ctxWith(runner, fs))) as Any;
    expect(r.ok).toBe(true);
    const calls = ((runner.run as Any).mock.calls as Any[][]).filter((c) => c[0] === "ffmpeg");
    // A probe of the frame for transparency (media/seenPicture.ts) reads it, renders nothing.
    const renders = calls.filter(
      (c) =>
        (c[1] as string[]).includes("-filter_complex") &&
        !(c[1] as string[]).some((a) => a.includes("alphaextract")),
    );
    expect(renders).toHaveLength(1);
    const args = renders[0][1] as string[];
    expect(args[args.indexOf("-frames:v") + 1]).toBe("1");
    expect(args.at(-1)).toMatch(/\.png$/);
    const graph = args[args.indexOf("-filter_complex") + 1];
    expect(graph).toContain("scale=1024:1024:force_original_aspect_ratio=decrease");
    expect(graph).not.toContain("ass="); // scopes measure the picture, never a grid drawn on it
    expect(calls.some((c) => String((c[1] as string[]).at(-1)).endsWith(".mp4"))).toBe(false);
  });

  it("measures a clip whose source is a LIBRARY REF, not a path", async () => {
    // The regression. The fixture above stores "/a.mp4" — already a path, so it never exercised
    // resolution and stayed green while measuring a real clip failed for everyone: a timeline
    // stores `media_<id>`, and ffmpeg cannot open that.
    const fs = new MockFs();
    const abs = joinPath(DIR, "media/shot.mp4");
    fs.touch(abs);
    fs.files.set(
      joinPath(DIR, "internals/library.json"),
      JSON.stringify({
        version: 1,
        clips: [
          { id: "media_abc123", filename: "shot.mp4", path: abs, kind: "video", external: true },
        ],
      }),
    );
    seedTimeline(fs, {
      ...SEED_TIMELINE,
      tracks: [
        {
          ...SEED_TIMELINE.tracks[0],
          clips: [{ ...SEED_TIMELINE.tracks[0].clips[0], media_ref: "media_abc123" }],
        },
      ],
    });
    const r = (await inspectColorTool({ clip_id: "c1" }, ctxWith(colorRunner(fs), fs))) as Any;
    expect(r.ok, `expected a measurement, got: ${JSON.stringify(r)}`).toBe(true);
    expect(r.subject).toBe("clip");
  });

  it("names the reason a clip could not be measured", async () => {
    // "could not render/sample a frame" told the model nothing, so it burned four calls guessing.
    const fs = new MockFs();
    seedTimeline(fs);
    const r = (await inspectColorTool({ clip_id: "nope" }, ctxWith(colorRunner(fs), fs))) as Any;
    expect(r.ok).toBe(false);
    expect(String(r.error)).toContain("nope");
  });

  // Only an export answers a Cancel as an export (exportReads.ts ExportCancelled, "export cancelled before submission"). A look shares the
  // resolution of its sources with the export, and resolves them, its LUT too, Stop or not, as it did before (art-daddy/backlog#474).
  it("measures a graded clip with the Stop already pressed as it does without it: a look never ends as an export", async () => {
    const fs = new MockFs();
    fs.touch(joinPath(DIR, "grade.cube"));
    const clip = { ...SEED_TIMELINE.tracks[0].clips[0], color: { lut: "grade.cube" } };
    seedTimeline(fs, { ...SEED_TIMELINE, tracks: [{ ...SEED_TIMELINE.tracks[0], clips: [clip] }] });
    const free = (await inspectColorTool({ clip_id: "c1" }, ctxWith(colorRunner(fs), fs))) as Any;
    expect(free.ok, JSON.stringify(free)).toBe(true);
    const stop = new AbortController();
    stop.abort();
    const runner = colorRunner(fs);
    const stopped = (await inspectColorTool(
      { clip_id: "c1" },
      { ...ctxWith(runner, fs), signal: stop.signal },
    )) as Any;
    expect({ ok: stopped.ok, subject: stopped.subject, scopes: stopped.scopes }).toEqual({
      ok: free.ok,
      subject: free.subject,
      scopes: free.scopes,
    });
    // The frame was graded with its LUT, resolved to its file as without the Stop.
    const graphs = ((runner.run as Any).mock.calls as Any[][])
      .map((c) => c[1] as string[])
      .filter((args) => args.includes("-filter_complex"))
      .map((args) => args[args.indexOf("-filter_complex") + 1]);
    expect(graphs.some((g) => g.includes("lut3d=file=") && g.includes("grade.cube"))).toBe(true);
  });

  // Reads OVERLAP, and this tool wrote its scratch to two FIXED paths (`inspect/color_clip.mp4`
  // and `.png`), so one call's ffmpeg was writing the file another call was decoding. Six failures
  // in one session, surfaced as `Invalid data found when processing input` and a raw decoder abort
  // code, on clips that were perfectly fine — a wall of red for something the user never did wrong.
  it("two concurrent calls never write the same scratch file", async () => {
    const fs = new MockFs();
    seedTimeline(fs);
    const runner = colorRunner(fs);
    const ctx = ctxWith(runner, fs);
    const [a, b] = await Promise.all([
      inspectColorTool({ clip_id: "c1" }, ctx) as Promise<Any>,
      inspectColorTool({ clip_id: "c1", at_frame: 5 }, ctx) as Promise<Any>,
    ]);
    expect(a.ok && b.ok).toBe(true);
    // Every path ffmpeg was told to WRITE, across both calls. The rule is about the outcome — no
    // two calls share an output — not about how the name is built.
    const outs = ((runner.run as Any).mock.calls as Any[][])
      .filter((c) => c[0] === "ffmpeg")
      .map((c) => (c[1] as string[]).at(-1) as string)
      .filter((p) => p.includes("inspect/"));
    expect(outs.length).toBeGreaterThan(1);
    expect(new Set(outs).size).toBe(outs.length);
  });

  it("adds reference_scopes + gap hints when a reference is supplied", async () => {
    const fs = new MockFs();
    fs.touch(joinPath(DIR, "shot.png"));
    fs.touch(joinPath(DIR, "ref.png"));
    const r = (await inspectColorTool(
      { media_ref: "shot.png", reference: "ref.png" },
      ctxWith(colorRunner(fs), fs),
    )) as Any;
    expect(r.ok).toBe(true);
    expect(r.reference_scopes).toBeDefined();
    expect(r.gap).toBeDefined();
    expect(r._attachments).toHaveLength(2);
  });

  it("errors when the frame cannot be decoded", async () => {
    const fs = new MockFs();
    fs.touch(joinPath(DIR, "shot.png"));
    const r = (await inspectColorTool(
      { media_ref: "shot.png" },
      ctxWith(colorRunner(fs, null), fs),
    )) as Any;
    expect(r.ok).toBe(false);
    expect(String(r.error)).toContain("decode failed");
  });

  // Both media arguments are typed by the MODEL. They went through the TRUSTED resolver, which
  // accepts any absolute path that exists — so one call measured an arbitrary file on the disk and
  // attached it to the model, exactly what resolveMediaRef exists to stop (inspect_media and
  // video_ask already used it). A local file enters by import_media, which returns a ref.
  /** Every path ffmpeg was handed, from any argument. */
  const touched = (runner: CommandRunner): string[] =>
    ((runner.run as Any).mock.calls as Any[][]).flatMap((c) => c[1] as string[]);

  it.each([
    ["an absolute path", "C:/private/photo.png"],
    ["a path escaping the project", "../private/photo.png"],
  ])("never reads %s given as media_ref", async (_what, ref) => {
    const fs = new MockFs();
    fs.touch("C:/private/photo.png");
    fs.touch(joinPath(DIR, "../private/photo.png"));
    const runner = colorRunner(fs);
    const r = (await inspectColorTool({ media_ref: ref }, ctxWith(runner, fs))) as Any;
    expect(r.ok).toBe(false);
    expect(r._attachments).toBeUndefined();
    expect(touched(runner).some((a) => a.includes("private/photo"))).toBe(false);
  });

  it("never reads an absolute path given as reference, and says so instead of dropping the gap", async () => {
    const fs = new MockFs();
    fs.touch(joinPath(DIR, "shot.png"));
    fs.touch("C:/private/look.png");
    const runner = colorRunner(fs);
    const r = (await inspectColorTool(
      { media_ref: "shot.png", reference: "C:/private/look.png" },
      ctxWith(runner, fs),
    )) as Any;
    expect(r.ok).toBe(true); // the subject is still measured
    expect(r.reference_scopes).toBeUndefined();
    expect(r._attachments).toHaveLength(1);
    expect(touched(runner).some((a) => a.includes("private/look"))).toBe(false);
    expect(String(r.reference_error)).toContain("C:/private/look.png");
  });

  it("still measures linked media outside the project by its library id", async () => {
    // The capability the narrow resolver keeps: a file the user IMPORTED is reachable by its ref,
    // wherever it lives.
    const fs = new MockFs();
    fs.touch("D:/footage/look.png");
    fs.touch("D:/footage/shot.png");
    fs.files.set(
      joinPath(DIR, "internals/library.json"),
      JSON.stringify({
        version: 1,
        clips: [
          {
            id: "media_shot",
            filename: "shot.png",
            path: "D:/footage/shot.png",
            kind: "image",
            external: true,
          },
          {
            id: "media_look",
            filename: "look.png",
            path: "D:/footage/look.png",
            kind: "image",
            external: true,
          },
        ],
      }),
    );
    const r = (await inspectColorTool(
      { media_ref: "media_shot", reference: "media_look" },
      ctxWith(colorRunner(fs), fs),
    )) as Any;
    expect(r.ok, JSON.stringify(r)).toBe(true);
    expect(r.reference_scopes).toBeDefined();
    expect(r._attachments).toHaveLength(2);
  });
});

// Looks decode on the GPU only where this PC has proved it, and never at the price of a failed look or a different
// picture (tools/lookDecode.ts). The decoder is injected, so these run the same on every OS.
const HW_PROBE = JSON.stringify({
  format: { format_name: "mov,mp4", duration: "12.5", size: "1048576" },
  streams: [
    {
      codec_type: "video",
      width: 1080,
      height: 1920,
      r_frame_rate: "30/1",
      codec_name: "h264",
      pix_fmt: "yuv420p",
    },
    { codec_type: "audio", codec_name: "aac", sample_rate: "48000", channels: 2 },
  ],
});

/** Wraps a look runner so this PC can PROVE its GPU (both framemd5 runs print the same bytes), records every frame
 *  run, and, with `hardwareFrames: "fail"`, fails every look frame that asks for the GPU, the way a driver can. */
function gpu(
  inner: CommandRunner,
  o: { hardwareFrames?: "fail" } = {},
): CommandRunner & { proofs: number; renders: string[][] } {
  const state = { proofs: 0, renders: [] as string[][] };
  const run = vi.fn(
    async (
      program: string,
      args: string[],
      signal?: AbortSignal,
      cwd?: string,
      onStdout?: (chunk: string) => void,
    ) => {
      if (program === "ffprobe" && args.includes("-show_streams"))
        return { code: 0, stdout: HW_PROBE, stderr: "" };
      if (program === "ffmpeg" && args.includes("framemd5")) {
        state.proofs++;
        return { code: 0, stdout: "0, 0, 0, 1, 1, aa\n0, 1, 1, 1, 1, bb", stderr: "" };
      }
      if (program === "ffmpeg" && args.includes("-frames:v")) state.renders.push(args);
      if (program === "ffmpeg" && o.hardwareFrames === "fail" && args.includes("-hwaccel"))
        return { code: 1, stdout: "", stderr: "d3d11va: device lost" };
      return inner.run(program, args, signal, cwd, onStdout);
    },
  );
  return Object.assign(state, { run });
}

const windows = () => createLookDecoder({ os: () => "windows", storage: null, now: () => 1 });
const hardwareOf = (args: string[]): string[] =>
  args.indexOf("-hwaccel") < 0
    ? []
    : args.slice(args.indexOf("-hwaccel"), args.indexOf("-hwaccel") + 2);

describe("inspect_media frames on the GPU", () => {
  const project = (): MockFs => {
    const fs = new MockFs();
    fs.touch(joinPath(DIR, "vid.mp4"));
    fs.putBytes("C:/res/fonts/Poppins-Regular.ttf", new Uint8Array([1]));
    return fs;
  };
  const frameArgs = (r: { renders: string[][] }): string[][] =>
    r.renders.filter((a) => a.includes("rawvideo"));

  it("decodes each frame on the GPU once this PC has proved it, with the option before the file, proving once", async () => {
    const fs = project();
    const runner = gpu(mediaRunner(fs, { probe: HW_PROBE }));
    const r = (await inspectMediaTool(
      { media_ref: "vid.mp4" },
      { ...ctxWith(runner, fs), lookDecode: windows() },
    )) as Any;
    expect(r.ok).toBe(true);
    expect(r.frames_attached).toBe(6);
    expect(frameArgs(runner)).toHaveLength(6);
    for (const a of frameArgs(runner)) {
      expect(hardwareOf(a)).toEqual(["-hwaccel", "d3d11va"]);
      expect(a.indexOf("-hwaccel")).toBeLessThan(a.indexOf("-i"));
    }
    expect(runner.proofs).toBe(2); // one software and one hardware run, however many frames
  });

  it("redoes a frame in software when the GPU run fails, returns every frame, and stops asking the GPU", async () => {
    const fs = project();
    const runner = gpu(mediaRunner(fs, { probe: HW_PROBE }), { hardwareFrames: "fail" });
    const decoder = windows();
    const first = (await inspectMediaTool(
      { media_ref: "vid.mp4" },
      { ...ctxWith(runner, fs), lookDecode: decoder },
    )) as Any;
    expect(first.ok).toBe(true);
    expect(first.frames_attached).toBe(6);
    expect(first.frames.every((f: Any) => !f.error)).toBe(true);
    const seen = runner.renders.length;
    const next = (await inspectMediaTool(
      { media_ref: "vid.mp4", start_seconds: 1, end_seconds: 5, max_frames: 2 },
      { ...ctxWith(runner, fs), lookDecode: decoder },
    )) as Any;
    expect(next.frames_attached).toBe(2);
    expect(
      frameArgs({ renders: runner.renders.slice(seen) }).every((a) => !a.includes("-hwaccel")),
    ).toBe(true);
  });

  it("asks nothing of the GPU on Linux: no proof, no option", async () => {
    const fs = project();
    const runner = gpu(mediaRunner(fs, { probe: HW_PROBE }));
    const linux = createLookDecoder({ os: () => "linux", storage: null, now: () => 1 });
    const r = (await inspectMediaTool(
      { media_ref: "vid.mp4" },
      { ...ctxWith(runner, fs), lookDecode: linux },
    )) as Any;
    expect(r.frames_attached).toBe(6);
    expect(runner.proofs).toBe(0);
    expect(frameArgs(runner).every((a) => !a.includes("-hwaccel"))).toBe(true);
  });
});

describe("inspect_timeline frames on the GPU", () => {
  it("puts the GPU option before the clip's own -i in every frame's window, proving once", async () => {
    const fs = new MockFs();
    seedTimeline(fs);
    const runner = gpu(frameRunner(fs));
    const r = (await inspectTimelineTool(
      { start_frame: 0, end_frame: 60, max_frames: 3 },
      { ...ctxWith(runner, fs), lookDecode: windows() },
    )) as Any;
    expect(r.ok).toBe(true);
    expect(r.frames_attached).toBe(3);
    expect(runner.renders).toHaveLength(3);
    for (const a of runner.renders) {
      expect(hardwareOf(a)).toEqual(["-hwaccel", "d3d11va"]);
      expect(a.indexOf("-hwaccel")).toBeLessThan(a.indexOf("-i"));
    }
    expect(runner.proofs).toBe(2);
  });

  it("redoes a frame in software when the GPU run fails, and the next look does not ask the GPU again", async () => {
    const fs = new MockFs();
    seedTimeline(fs, longTimeline(900));
    const runner = gpu(frameRunner(fs), { hardwareFrames: "fail" });
    const decoder = windows();
    const first = (await inspectTimelineTool(
      { start_frame: 0, end_frame: 300, max_frames: 3 },
      { ...ctxWith(runner, fs), lookDecode: decoder },
    )) as Any;
    expect(first.ok).toBe(true);
    expect(first.frames_attached).toBe(3);
    expect(first.frames.every((f: Any) => f.ok)).toBe(true);
    const seen = runner.renders.length;
    const next = (await inspectTimelineTool(
      { start_frame: 400, end_frame: 700, max_frames: 2 },
      { ...ctxWith(runner, fs), lookDecode: decoder },
    )) as Any;
    expect(next.frames_attached).toBe(2);
    expect(runner.renders.slice(seen).every((a) => !a.includes("-hwaccel"))).toBe(true);
  });

  it("asks nothing of the GPU on Linux: no proof, no option, the same frames", async () => {
    const fs = new MockFs();
    seedTimeline(fs);
    const runner = gpu(frameRunner(fs));
    const linux = createLookDecoder({ os: () => "linux", storage: null, now: () => 1 });
    const r = (await inspectTimelineTool(
      { start_frame: 0, end_frame: 60, max_frames: 3 },
      { ...ctxWith(runner, fs), lookDecode: linux },
    )) as Any;
    expect(r.frames_attached).toBe(3);
    expect(runner.proofs).toBe(0);
    expect(runner.renders.every((a) => !a.includes("-hwaccel"))).toBe(true);
  });
});

// A look tells the telemetry what it did (tools/lookReport.ts): how each frame came to exist, where the time went and what the
// source was. These run the real tools against fake ffmpeg, so what is asserted is the report a look makes, never how the
// collector is called.
describe("a look reports what it did", () => {
  const watched = (base: ClientToolContext): { ctx: ClientToolContext; reports: LookReport[] } => {
    const reports: LookReport[] = [];
    return { ctx: { ...base, look: (r) => reports.push(r) }, reports };
  };
  /** Every frame the runner is asked for takes `ms`, so a time in a report is one that was really spent. */
  const slow = (inner: CommandRunner, ms: number): CommandRunner => ({
    run: async (program, args, signal, cwd, onStdout) => {
      if (program === "ffmpeg" && args.includes("-frames:v"))
        await new Promise((r) => setTimeout(r, ms));
      return inner.run(program, args, signal, cwd, onStdout);
    },
  });
  const project = (): MockFs => {
    const fs = new MockFs();
    fs.touch(joinPath(DIR, "vid.mp4"));
    fs.putBytes("C:/res/fonts/Poppins-Regular.ttf", new Uint8Array([1]));
    return fs;
  };

  describe("inspect_media", () => {
    it("says every frame was decoded on the GPU, what the source was, and that the time was real", async () => {
      const fs = project();
      const { ctx, reports } = watched({
        ...ctxWith(slow(gpu(mediaRunner(fs, { probe: HW_PROBE })), 30), fs),
        lookDecode: windows(),
      });
      await inspectMediaTool({ media_ref: "vid.mp4" }, ctx);
      expect(reports).toHaveLength(1);
      expect(reports[0]).toMatchObject({
        tool: "inspect_media",
        outcome: "done",
        frames: 6,
        gpu: 6,
        retried: 0,
        cached: 0,
        failed: 0,
        layers: 1,
        // 1 MiB over 12.5 s is about 671 kilobits a second
        source: { codec: "h264", width: 1080, height: 1920, dur_s: 13, kbps: 671 },
      });
      expect(reports[0].slowest_ms).toBeGreaterThanOrEqual(25);
      expect(reports[0].frames_ms).toBeGreaterThanOrEqual(reports[0].slowest_ms);
      expect(reports[0].ms).toBeGreaterThanOrEqual(reports[0].frames_ms);
    });

    it("says a frame the GPU failed and software redid was retried, and the look still done", async () => {
      const fs = project();
      const runner = gpu(mediaRunner(fs, { probe: HW_PROBE }), { hardwareFrames: "fail" });
      const { ctx, reports } = watched({ ...ctxWith(runner, fs), lookDecode: windows() });
      const r = (await inspectMediaTool({ media_ref: "vid.mp4" }, ctx)) as Any;
      expect(r.frames_attached).toBe(6);
      // The frames already under way when the first failure was seen are redone; once software has worked, the PC stops
      // asking the GPU, so the rest are made in software straight away. So: at least one, at most one per lane.
      expect(reports[0]).toMatchObject({ outcome: "done", frames: 6, gpu: 0, failed: 0 });
      expect(reports[0].retried).toBeGreaterThanOrEqual(1);
      expect(reports[0].retried).toBeLessThanOrEqual(4);
    });

    it("says frames were made in software where there is no GPU to ask (Linux)", async () => {
      const fs = project();
      const linux = createLookDecoder({ os: () => "linux", storage: null, now: () => 1 });
      const { ctx, reports } = watched({
        ...ctxWith(mediaRunner(fs, { probe: HW_PROBE }), fs),
        lookDecode: linux,
      });
      await inspectMediaTool({ media_ref: "vid.mp4" }, ctx);
      expect(reports[0]).toMatchObject({
        outcome: "done",
        frames: 6,
        gpu: 0,
        retried: 0,
        cached: 0,
        failed: 0,
      });
    });

    it("says a repeat look reused the files the first one left, and that reusing costs no decode time", async () => {
      const fs = project();
      const runner = gpu(mediaRunner(fs, { probe: HW_PROBE }));
      const decoder = windows();
      const first = watched({ ...ctxWith(runner, fs), lookDecode: decoder });
      await inspectMediaTool({ media_ref: "vid.mp4" }, first.ctx);
      const second = watched({ ...ctxWith(runner, fs), lookDecode: decoder });
      await inspectMediaTool({ media_ref: "vid.mp4" }, second.ctx);
      expect(first.reports[0]).toMatchObject({ cached: 0, gpu: 6 });
      expect(second.reports[0]).toMatchObject({
        outcome: "done",
        frames: 6,
        cached: 6,
        gpu: 0,
        slowest_ms: 0,
      });
    });

    it("says a look whose frames cannot be read failed, and one with some of them partial", async () => {
      const all = project();
      const failing = watched(
        ctxWith(mediaRunner(all, { probe: VIDEO_PROBE, failFrame: () => true }), all),
      );
      const r = (await inspectMediaTool({ media_ref: "vid.mp4" }, failing.ctx)) as Any;
      expect(r.frames.every((f: Any) => f.error)).toBe(true);
      expect(failing.reports[0]).toMatchObject({ outcome: "failed", frames: 6, failed: 6 });
      const some = project();
      const partial = watched(
        ctxWith(mediaRunner(some, { probe: VIDEO_PROBE, failFrame: (t) => t > 6 }), some),
      );
      await inspectMediaTool({ media_ref: "vid.mp4" }, partial.ctx);
      expect(partial.reports[0].outcome).toBe("partial");
      expect(partial.reports[0].failed).toBeGreaterThan(0);
      expect(partial.reports[0].failed).toBeLessThan(6);
    });

    it("says stopped when the person pressed Stop", async () => {
      const fs = project();
      const stop = new AbortController();
      stop.abort();
      const { ctx, reports } = watched({
        ...ctxWith(mediaRunner(fs, { probe: VIDEO_PROBE }), fs),
        signal: stop.signal,
      });
      await inspectMediaTool({ media_ref: "vid.mp4" }, ctx);
      expect(reports).toHaveLength(1);
      expect(reports[0].outcome).toBe("stopped");
    });

    it("counts an overview as the one frame it is, made or failed", async () => {
      const fs = project();
      const made = watched(ctxWith(mediaRunner(fs, { probe: VIDEO_PROBE }), fs));
      await inspectMediaTool({ media_ref: "vid.mp4", overview: true }, made.ctx);
      expect(made.reports[0]).toMatchObject({ outcome: "done", frames: 1, failed: 0 });
      vi.mocked(makeStoryboard).mockRejectedValueOnce(new Error("could not seek"));
      const broken = watched(ctxWith(mediaRunner(fs, { probe: VIDEO_PROBE }), fs));
      const r = (await inspectMediaTool(
        { media_ref: "vid.mp4", overview: true },
        broken.ctx,
      )) as Any;
      expect(r.overview.error).toContain("could not seek");
      expect(broken.reports).toHaveLength(1);
      expect(broken.reports[0]).toMatchObject({ outcome: "failed", frames: 1, failed: 1 });
    });

    it("counts a still picture as one frame, with its codec and size", async () => {
      const fs = new MockFs();
      fs.touch(joinPath(DIR, "pic.png"));
      const runner: CommandRunner = {
        run: vi.fn(async (program: string, args: string[]) => {
          if (program === "ffmpeg") {
            fs.touch(args[args.length - 1]);
            return { code: 0, stdout: "", stderr: "" };
          }
          return { code: 0, stdout: IMAGE_PROBE, stderr: "" };
        }),
      };
      const { ctx, reports } = watched(ctxWith(runner, fs));
      await inspectMediaTool({ media_ref: "pic.png" }, ctx);
      expect(reports).toHaveLength(1);
      expect(reports[0]).toMatchObject({
        outcome: "done",
        frames: 1,
        source: { codec: "png", width: 800, height: 600 },
      });
    });

    it("says nothing about a call that is not a look: audio, a missing file", async () => {
      const fs = new MockFs();
      fs.touch(joinPath(DIR, "song.mp3"));
      const audio: CommandRunner = {
        run: vi.fn(async () => ({ code: 0, stdout: AUDIO_PROBE, stderr: "" })),
      };
      const heard = watched(ctxWith(audio, fs));
      await inspectMediaTool({ media_ref: "song.mp3" }, heard.ctx);
      const missing = watched(ctxWith(audio, fs));
      const r = (await inspectMediaTool({ media_ref: "nothing.mp4" }, missing.ctx)) as Any;
      expect(r.ok).toBe(false);
      expect([...heard.reports, ...missing.reports]).toEqual([]);
    });

    it("works the same, and reports nothing, when nobody is listening", async () => {
      const fs = project();
      const r = (await inspectMediaTool(
        { media_ref: "vid.mp4" },
        ctxWith(mediaRunner(fs, { probe: VIDEO_PROBE }), fs),
      )) as Any;
      expect(r.frames_attached).toBe(6);
    });

    it("never lets a listener that throws change the look's answer", async () => {
      const fs = project();
      const r = (await inspectMediaTool(
        { media_ref: "vid.mp4" },
        {
          ...ctxWith(mediaRunner(fs, { probe: VIDEO_PROBE }), fs),
          look: () => {
            throw new Error("listener exploded");
          },
        },
      )) as Any;
      expect(r.ok).toBe(true);
      expect(r.frames_attached).toBe(6);
    });
  });

  describe("inspect_timeline", () => {
    const setup = <T extends StatFs>(fs: T, tl: unknown = SEED_TIMELINE): T => {
      seedTimeline(fs, tl);
      fs.touch("/a.mp4");
      fs.touch("/b.mp4");
      fs.sizes.set(joinPath("/a.mp4"), 1000);
      fs.sizes.set(joinPath("/b.mp4"), 1000);
      return fs;
    };
    const args = { start_frame: 0, end_frame: 60, max_frames: 3 };

    // art-daddy/backlog#273: a timeline look of 12 frames was stopped at 5 minutes with nothing on its row but a spinner.
    it("tells the call's row how many of its frames are made, one at a time, up to all of them", async () => {
      const fs = setup(new StatFs());
      const told: Array<{ done: number; total: number; unit: string }> = [];
      const r = (await inspectTimelineTool(args, {
        ...ctxWith(frameRunner(fs), fs),
        lookDecode: createLookDecoder({ os: () => "linux", storage: null, now: () => 1 }),
        progress: (p) => told.push({ ...p }),
      })) as Any;
      expect(r.frames_attached).toBe(3);
      expect(told.map((t) => [t.done, t.total, t.unit])).toEqual([
        [0, 3, "frames"],
        [1, 3, "frames"],
        [2, 3, "frames"],
        [3, 3, "frames"],
      ]);
    });

    it("says each frame was decoded on the GPU, with the source's facts, and that the time was real", async () => {
      const fs = setup(new StatFs());
      const { ctx, reports } = watched({
        ...ctxWith(slow(gpu(frameRunner(fs)), 30), fs),
        lookDecode: windows(),
      });
      await inspectTimelineTool(args, ctx);
      expect(reports).toHaveLength(1);
      expect(reports[0]).toMatchObject({
        tool: "inspect_timeline",
        outcome: "done",
        frames: 3,
        gpu: 3,
        retried: 0,
        failed: 0,
        layers: 1,
        source: { codec: "h264", width: 1080, height: 1920 },
      });
      expect(reports[0].slowest_ms).toBeGreaterThanOrEqual(25);
    });

    it("says a frame the GPU failed and software redid was retried", async () => {
      const fs = setup(new StatFs());
      const runner = gpu(frameRunner(fs), { hardwareFrames: "fail" });
      const { ctx, reports } = watched({ ...ctxWith(runner, fs), lookDecode: windows() });
      const r = (await inspectTimelineTool(args, ctx)) as Any;
      expect(r.frames_attached).toBe(3);
      expect(reports[0]).toMatchObject({
        outcome: "done",
        frames: 3,
        retried: 3,
        gpu: 0,
        failed: 0,
      });
    });

    it("says how many other looks ran beside it, as an inspect_media look does", async () => {
      const fs = setup(new StatFs());
      const { ctx, reports } = watched({
        ...ctxWith(slow(frameRunner(fs), 30), fs),
        lookDecode: createLookDecoder({ os: () => "linux", storage: null, now: () => 1 }),
      });
      await Promise.all([inspectTimelineTool(args, ctx), inspectTimelineTool(args, ctx)]);
      expect(reports).toHaveLength(2);
      for (const r of reports) expect(r.together).toBe(1);
    });

    it("says software where no GPU is asked, and nothing of the source it never probed", async () => {
      const fs = setup(new StatFs());
      const linux = createLookDecoder({ os: () => "linux", storage: null, now: () => 1 });
      const { ctx, reports } = watched({ ...ctxWith(frameRunner(fs), fs), lookDecode: linux });
      await inspectTimelineTool(args, ctx);
      expect(reports[0]).toMatchObject({
        outcome: "done",
        frames: 3,
        gpu: 0,
        retried: 0,
        cached: 0,
      });
      expect(reports[0].source).toBeUndefined();
    });

    it("says a repeat look reused the frames the first one rendered", async () => {
      const fs = setup(new StatFs());
      const runner = frameRunner(fs);
      const first = watched(ctxWith(runner, fs));
      await inspectTimelineTool(args, first.ctx);
      const second = watched(ctxWith(runner, fs));
      await inspectTimelineTool(args, second.ctx);
      expect(first.reports[0]).toMatchObject({ cached: 0, frames: 3 });
      expect(second.reports[0]).toMatchObject({
        outcome: "done",
        frames: 3,
        cached: 3,
        slowest_ms: 0,
      });
      expect(runner.calls).toHaveLength(3);
    });

    it("says the most sources a frame opened, and takes the facts of the heaviest", async () => {
      const two = {
        ...SEED_TIMELINE,
        tracks: [
          SEED_TIMELINE.tracks[0],
          {
            ...SEED_TIMELINE.tracks[0],
            id: "v2",
            z: 1,
            clips: [{ ...SEED_TIMELINE.tracks[0].clips[0], id: "c2", media_ref: "/b.mp4" }],
          },
        ],
      };
      const fs = setup(new StatFs(), two);
      const { ctx, reports } = watched({
        ...ctxWith(gpu(frameRunner(fs)), fs),
        lookDecode: windows(),
      });
      await inspectTimelineTool(args, ctx);
      expect(reports[0].layers).toBe(2);
      expect(reports[0].source).toMatchObject({ codec: "h264" });
    });

    it("says a look whose frames could not be rendered failed, and one with some of them partial", async () => {
      const fs = setup(new StatFs());
      const failing = watched(ctxWith(frameRunner(fs, { fail: () => "Invalid data found" }), fs));
      const r = (await inspectTimelineTool(args, failing.ctx)) as Any;
      expect(r.ok).toBe(false);
      expect(failing.reports[0]).toMatchObject({ outcome: "failed", frames: 3, failed: 3 });
      const some = setup(new StatFs());
      const partial = watched(
        ctxWith(
          frameRunner(some, { fail: (frame) => (frame < 20 ? "Invalid data found" : null) }),
          some,
        ),
      );
      await inspectTimelineTool(args, partial.ctx);
      expect(partial.reports[0]).toMatchObject({ outcome: "partial", frames: 3, failed: 1 });
    });

    it("says stopped when the person pressed Stop", async () => {
      const fs = setup(new StatFs());
      const stop = new AbortController();
      stop.abort();
      const { ctx, reports } = watched({ ...ctxWith(frameRunner(fs), fs), signal: stop.signal });
      await inspectTimelineTool(args, ctx);
      expect(reports).toHaveLength(1);
      expect(reports[0].outcome).toBe("stopped");
    });

    it("says nothing when the call was refused before any frame was asked for", async () => {
      const fs = new StatFs(); // no timeline at all
      const { ctx, reports } = watched(ctxWith(NOOP_RUNNER, fs));
      const r = (await inspectTimelineTool({}, ctx)) as Any;
      expect(r.ok).toBe(false);
      expect(reports).toEqual([]);
    });
  });
});

// The assistant is brought back for words it was told were not ready, unless it has read them since. Reading only part of
// them (a cap cut the answer) is not having read them.
describe("a look that read the words the assistant was waiting for", () => {
  const CHAT = { dir: DIR, session: "chat-1" };
  // A file of 180 seconds: a look cuts rows at its end, so the lines have to fit in it to be more than a look returns.
  const segment = (i: number) => ({
    segment_id: i,
    start_seconds: i * 0.4,
    end_seconds: i * 0.4 + 0.4,
    start_timestamp: "",
    end_timestamp: "",
    text: `line ${i}`,
    words: [],
  });
  const lines = (n: number): Any => ({
    language: "en",
    duration_seconds: n * 0.4,
    segments: Array.from({ length: n }, (_, i) => segment(i)),
    words: [],
  });

  /** A look is cut at 400 lines and at 10 000 words: the same file with its lines short and its words many. */
  const manyWords = (n: number): Any => ({
    language: "en",
    duration_seconds: 100,
    segments: [segment(0)],
    words: Array.from({ length: n }, (_, i) => ({
      word_id: i,
      segment_id: 0,
      index_in_segment: i,
      word: `w${i}`,
      start_seconds: i * 0.001,
      end_seconds: i * 0.001 + 0.001,
      start_timestamp: "",
      end_timestamp: "",
      probability: 0.9,
    })),
  });

  /** A turn of the chat was told the words of song.mp3 were not ready, and they have landed since. */
  async function wordsLandedUnread(): Promise<void> {
    __resetWakeHost();
    wakeBeginTurn(CHAT, 1, false);
    registerPendingWords(
      { ...CHAT, exec: 1, source: "song.mp3", ref: "song.mp3", window: null, path: null },
      "song",
      30,
      Promise.resolve({ ok: true }),
    );
    wakeEndTurn(CHAT, 1, "done");
    await vi.waitFor(() => expect(wakeViewOf(CHAT).ready?.files).toBe(1));
  }
  const lookAtSong = async (args: Record<string, unknown> = {}): Promise<void> => {
    asFastPc();
    const fs = new MockFs();
    fs.touch(joinPath(DIR, "song.mp3"));
    const runner: CommandRunner = {
      run: vi.fn(async () => ({ code: 0, stdout: AUDIO_PROBE, stderr: "" })),
    };
    const ctx = {
      ...ctxWith(runner, fs),
      origin: { chatSessionId: CHAT.session, branchId: 0, executionId: 2 },
    } as ClientToolContext;
    await inspectMediaTool({ media_ref: "song.mp3", ...args }, ctx);
  };
  afterEach(() => __resetWakeHost());

  it("is the words read: nothing is left to bring the assistant back for", async () => {
    await wordsLandedUnread();
    await lookAtSong();
    expect(wakeViewOf(CHAT).ready).toBeNull();
  });

  it("is not the words read when only the first of the lines came back: the rest is still to be told", async () => {
    await wordsLandedUnread();
    vi.mocked(runWhisper).mockResolvedValueOnce(lines(401));
    await lookAtSong();
    expect(wakeViewOf(CHAT).ready).toMatchObject({ files: 1 });
  });

  it("is not the words read when only the first of the words came back: the rest is still to be told", async () => {
    await wordsLandedUnread();
    vi.mocked(runWhisper).mockResolvedValueOnce(manyWords(10_001));
    await lookAtSong({ word_timestamps: true });
    expect(wakeViewOf(CHAT).ready).toMatchObject({ files: 1 });
  });

  it("is the words read when the words fit under the cap, with the same transcript's lines", async () => {
    await wordsLandedUnread();
    vi.mocked(runWhisper).mockResolvedValueOnce(manyWords(10_000));
    await lookAtSong({ word_timestamps: true });
    expect(wakeViewOf(CHAT).ready).toBeNull();
  });
});

// art-daddy/backlog#318: a transcript made with the voice filter carries what it heard (`voice`, source seconds on the
// file's clock). The look reports where it heard no voice in the unit of its sentence rows: source seconds for a
// media_ref, project frames for a clip_id; a span with no voice at all has no language.
describe("inspectMediaTool reports where the voice filter heard no voice", () => {
  const sentence = (text: string, start: number, end: number) => ({
    segment_id: 1,
    start_seconds: start,
    end_seconds: end,
    start_timestamp: "",
    end_timestamp: "",
    text,
    words: [],
  });
  /** A transcript as the app keeps one made with the filter: `spans` is where it heard a voice. */
  const filtered = (
    language: string | null,
    spans: Array<[number, number]>,
    sentences: ReturnType<typeof sentence>[],
  ) => ({
    language,
    duration_seconds: 12.5,
    segments: sentences,
    words: [],
    voice: { found: spans.length > 0, spans },
  });
  /** vid.mp4 (12.5 s) with one clip of it on a 30 fps timeline: frames 100 to 160 play its seconds 1 to 3. */
  const project = (): MockFs => {
    const fs = new MockFs();
    fs.touch(joinPath(DIR, "vid.mp4"));
    const clip = {
      media_ref: "vid.mp4",
      source_in: 30,
      source_out: 90,
      timeline_in: 100,
      timeline_out: 160,
    };
    fs.files.set(
      joinPath(DIR, "internals/timeline.json"),
      JSON.stringify({
        units: "frames",
        canvas: { width: 1080, height: 1920, fps: 30 },
        tracks: [{ id: "a1", kind: "audio", z: 0, clips: [{ id: "a", kind: "audio", ...clip }] }],
        failures: [],
      }),
    );
    return fs;
  };
  const look = async (fs: MockFs, args: Record<string, unknown>): Promise<Any> =>
    (await inspectMediaTool(
      { max_frames: 1, ...args },
      ctxWith(mediaRunner(fs, { probe: VIDEO_PROBE }), fs),
    )) as Any;

  it("gives a media_ref the stretches with no voice in source seconds, beside its sentences", async () => {
    asFastPc();
    vi.mocked(runWhisper).mockResolvedValueOnce(
      filtered("en", [[3.75, 9.25]], [sentence("Welcome back to the show.", 4, 9)]) as Any,
    );
    const r = await look(project(), { media_ref: "vid.mp4" });
    expect(r.timing).toBe("source_seconds");
    expect(r.transcript.segments).toEqual([["Welcome back to the show.", 4, 9]]);
    expect(r.transcript.no_speech).toEqual([
      [0, 3.75],
      [9.25, 12.5],
    ]);
    expect(r.transcript.language).toBe("en");
    expect(r.transcript.speech).toBeUndefined();
  });

  it("says a file with no voice has no speech and no language, whatever language the engine named", async () => {
    asFastPc();
    vi.mocked(runWhisper).mockResolvedValueOnce(filtered("en", [], []) as Any);
    const r = await look(project(), { media_ref: "vid.mp4" });
    expect(r.transcript).toMatchObject({
      segments: [],
      no_speech: [[0, 12.5]],
      speech: "none",
      language: null,
    });
  });

  it("gives a clip_id the same stretch in project frames, through the clip's trim and position", async () => {
    asFastPc();
    // A voice from 2.5 s on: the clip plays 1 s to 3 s, so its first 1.5 s (frames 100 to 145) have none.
    const heard = filtered("en", [[2.5, 9]], [sentence("Hi.", 2.6, 2.9)]);
    vi.mocked(runWhisper).mockResolvedValueOnce(heard as Any);
    const byClip = await look(project(), { clip_id: "a" });
    expect(byClip.timing).toBe("project_frames");
    expect(byClip.transcript.segments).toEqual([["Hi.", 148, 157]]);
    expect(byClip.transcript.no_speech).toEqual([[100, 145]]);
    // The same stretch of the same file asked for by media_ref: source seconds.
    vi.mocked(runWhisper).mockResolvedValueOnce(heard as Any);
    const bySource = await look(project(), {
      media_ref: "vid.mp4",
      start_seconds: 1,
      end_seconds: 3,
    });
    expect(bySource.transcript.no_speech).toEqual([[1, 2.5]]);
  });

  it("says a clip that plays only music has no speech, in frames, with no language", async () => {
    asFastPc();
    vi.mocked(runWhisper).mockResolvedValueOnce(filtered(null, [[6, 9]], []) as Any);
    const r = await look(project(), { clip_id: "a" });
    expect(r.transcript).toMatchObject({
      segments: [],
      no_speech: [[100, 160]],
      speech: "none",
      language: null,
    });
  });

  it("says nothing about voice for a transcript made without the filter", async () => {
    asFastPc();
    const r = await look(project(), { media_ref: "vid.mp4" });
    expect(r.transcript.segments).toEqual([["hello world", 0, 2]]);
    expect(r.transcript.language).toBe("en");
    expect(r.transcript).not.toHaveProperty("no_speech");
    expect(r.transcript).not.toHaveProperty("speech");
  });
});

// A look's row in the chat hears how many of its frames are made, as they are made (art-daddy/backlog#273: 4K looks of
// 13 s and timeline looks stopped at 5 minutes showed nothing but a spinner). Through the real tool, on fake ffmpeg.
describe("a look says how far it is while it runs", () => {
  type Told = { done: number; total: number; unit: string };
  const project = (): MockFs => {
    const fs = new MockFs();
    fs.touch(joinPath(DIR, "vid.mp4"));
    fs.putBytes("C:/res/fonts/Poppins-Regular.ttf", new Uint8Array([1]));
    return fs;
  };
  const watchedLook = (fs: MockFs, failFrame?: (t: number) => boolean) => {
    const told: Told[] = [];
    const ctx: ClientToolContext = {
      ...ctxWith(mediaRunner(fs, { probe: VIDEO_PROBE, failFrame }), fs),
      progress: (p) => told.push({ ...p }),
    };
    return { ctx, told };
  };

  it("inspect_media: from none of its frames to all of them, one at a time, never past the count", async () => {
    const fs = project();
    const { ctx, told } = watchedLook(fs);
    const r = (await inspectMediaTool({ media_ref: "vid.mp4", max_frames: 4 }, ctx)) as Any;
    expect(r.frames_attached).toBe(4);
    expect(told[0]).toEqual({ done: 0, total: 4, unit: "frames" });
    expect(told.at(-1)).toEqual({ done: 4, total: 4, unit: "frames" });
    expect(told.map((t) => t.done)).toEqual([0, 1, 2, 3, 4]);
  });

  it("counts a frame that could not be read as finished, so the count still reaches the end", async () => {
    const fs = project();
    const { ctx, told } = watchedLook(fs, (t) => t > 6);
    const r = (await inspectMediaTool({ media_ref: "vid.mp4", max_frames: 4 }, ctx)) as Any;
    expect(r.frames.some((f: Any) => f.error)).toBe(true);
    expect(told.at(-1)).toEqual({ done: 4, total: 4, unit: "frames" });
  });

  it("works the same with nobody listening (an outside agent, the eval lane)", async () => {
    const fs = project();
    const r = (await inspectMediaTool(
      { media_ref: "vid.mp4", max_frames: 4 },
      ctxWith(mediaRunner(fs, { probe: VIDEO_PROBE }), fs),
    )) as Any;
    expect(r.frames_attached).toBe(4);
  });
});

describe("inspect_media reads a file the way its seek index allows (art-daddy/backlog#273)", () => {
  // An 81-minute 1440p60 Matroska file of 4 GB, a keyframe every 5 s: the shape of a file a look stalled on in the field (9 Dec 2026).
  const bigProbe = (o: {
    w: number;
    h: number;
    codec: string;
    facts?: Record<string, string | undefined>;
  }): string =>
    JSON.stringify({
      format: { format_name: "matroska,webm", duration: "4870.0", size: "4053000000" },
      streams: [
        {
          codec_type: "video",
          width: o.w,
          height: o.h,
          r_frame_rate: "60/1",
          avg_frame_rate: "60/1",
          codec_name: o.codec,
          pix_fmt: "yuv420p",
          ...o.facts,
        },
        { codec_type: "audio", codec_name: "opus", sample_rate: "48000", channels: 2 },
      ],
    });
  const VP9 = bigProbe({ w: 2560, h: 1440, codec: "vp9" });
  const FILE: PacketFile = { duration: 4870, fps: 10, keyEvery: 5 };
  // The index probe's packets a quarter of the way in, and what it read with and without the file's index.
  const PACKETS = "1217.000000,___\n1220.000000,K__\n1225.000000,K__\n1230.000000,K__\n";
  const WITH_INDEX = 2_191_283;
  const WITHOUT = 1_250_000_000;
  const FIELD = { media_ref: "big.mkv", start_seconds: 2350, end_seconds: 2500, max_frames: 12 };
  const asked = evenTimes(2350, 2500, 12).map((t) => Math.round(t * 1000) / 1000);

  function indexRunner(fs: MockFs, o: { probe: string; readBytes: number }) {
    const calls: MediaCall[] = [];
    const runner: CommandRunner & { calls: MediaCall[] } = {
      calls,
      run: vi.fn(async (program: string, args: string[], signal?: AbortSignal, cwd?: string) => {
        calls.push({ program, args, signal, cwd });
        if (program === "ffprobe" && args.includes("-read_intervals"))
          return {
            code: 0,
            stdout: PACKETS,
            stderr: `[AVIOContext @ 1] Statistics: ${o.readBytes} bytes read, 3 seeks`,
          };
        if (program === "ffprobe") return { code: 0, stdout: o.probe, stderr: "" };
        if (args.some((a) => a.includes("ebur128"))) return { code: 0, stdout: "", stderr: "" };
        const graph = args[args.indexOf("-filter_complex") + 1] ?? "";
        const dims = /scale=(\d+):(\d+),setsar/.exec(graph);
        const size = dims ? Number(dims[1]) * Number(dims[2]) : 0;
        if (args.includes("image2")) {
          const { rel, stderr } = emulatePass(args, FILE);
          const pattern = args[args.indexOf("image2") + 1];
          rel.forEach((_, i) => fs.touch(pattern.replace("%03d", String(i).padStart(3, "0"))));
          fs.touch(args.at(-1)!);
          fs.putBytes(args.at(-1)!, new Uint8Array(size * rel.length).fill(128));
          return { code: 0, stdout: "", stderr };
        }
        fs.touch(args[args.indexOf("-q:v") + 2]);
        fs.touch(args.at(-1)!);
        fs.putBytes(args.at(-1)!, new Uint8Array(size).fill(128));
        return { code: 0, stdout: "", stderr: "" };
      }),
    };
    return runner;
  }
  const isPass = (c: MediaCall): boolean => c.args.includes("image2");
  const seekRuns = (calls: MediaCall[]): MediaCall[] =>
    calls.filter((c) => c.program === "ffmpeg" && c.args.includes("-frames:v") && !isPass(c));
  const lookCtx = (
    runner: CommandRunner,
    fs: MockFs,
    reports: LookReport[],
  ): ClientToolContext => ({
    ...ctxWith(runner, fs),
    lookDecode: createLookDecoder({ os: () => "linux", storage: null, now: () => 1 }),
    look: (r) => reports.push(r),
  });
  const big = (): MockFs => {
    const fs = new MockFs();
    fs.touch(joinPath(DIR, "big.mkv"));
    return fs;
  };
  afterEach(() => __resetSeekIndex());

  it("seeks frame by frame, as before, in a file WITH an index, and says so in its report", async () => {
    const fs = big();
    const runner = indexRunner(fs, { probe: VP9, readBytes: WITH_INDEX });
    const reports: LookReport[] = [];
    const r = (await inspectMediaTool(FIELD, lookCtx(runner, fs, reports))) as Any;
    expect(r.frames.map((f: Any) => f.t)).toEqual(asked);
    expect(runner.calls.filter(isPass)).toHaveLength(0);
    expect(seekRuns(runner.calls).map((c) => Number(c.args[c.args.indexOf("-ss") + 1]))).toEqual(
      asked.map((t) => Number(t.toFixed(3))),
    );
    expect(reports[0]).toMatchObject({
      method: "frames",
      source: { index: "present", seek_mb: 2, gop_ms: 5000, fps: 60, container: "matroska" },
    });
  });

  it("reads a file WITHOUT an index once for all its frames, and gives each frame its own time", async () => {
    const fs = big();
    const runner = indexRunner(fs, { probe: VP9, readBytes: WITHOUT });
    const reports: LookReport[] = [];
    const r = (await inspectMediaTool(FIELD, lookCtx(runner, fs, reports))) as Any;
    expect(runner.calls.filter(isPass)).toHaveLength(1);
    expect(seekRuns(runner.calls)).toHaveLength(0);
    expect(r.frames_attached).toBe(12);
    const times = r.frames.map((f: Any) => f.t);
    // Keyframes' own times, near the times asked, never the times asked themselves.
    times.forEach((t: number, i: number) => {
      expect(t % 5).toBeCloseTo(0, 6);
      expect(Math.abs(t - asked[i])).toBeLessThanOrEqual(2.5 + 1e-6);
    });
    expect(times).not.toEqual(asked);
    expect(reports[0]).toMatchObject({
      outcome: "done",
      frames: 12,
      method: "keyframes",
      source: { index: "missing", seek_mb: 1250, gop_ms: 5000 },
    });
  });

  it("asks for the overview of a file without an index in one pass, and of one with an index by seeks", async () => {
    for (const [readBytes, onePass] of [
      [WITHOUT, true],
      [WITH_INDEX, false],
    ] as const) {
      __resetSeekIndex();
      vi.mocked(makeStoryboard).mockClear();
      const fs = big();
      const runner = indexRunner(fs, { probe: VP9, readBytes });
      const reports: LookReport[] = [];
      await inspectMediaTool(
        { media_ref: "big.mkv", overview: true },
        lookCtx(runner, fs, reports),
      );
      expect(vi.mocked(makeStoryboard).mock.calls[0][5]).toEqual({ onePass });
      expect(reports[0].method).toBe(onePass ? "keyframes" : "frames");
    }
  });

  it("reads a heavy file's 720p preview copy when the app has made one, and only then", async () => {
    const fs = big();
    const copy = joinPath(DIR, proxyRel(joinPath(DIR, "big.mkv")));
    const runner = indexRunner(fs, { probe: VP9, readBytes: WITH_INDEX });
    const reports: LookReport[] = [];
    // No copy yet: the original.
    await inspectMediaTool(FIELD, lookCtx(runner, fs, reports));
    for (const c of seekRuns(runner.calls))
      expect(c.args[c.args.indexOf("-i") + 1]).toBe(joinPath(DIR, "big.mkv"));
    fs.touch(copy);
    runner.calls.length = 0;
    const r = (await inspectMediaTool(FIELD, lookCtx(runner, fs, reports))) as Any;
    const runs = seekRuns(runner.calls);
    expect(runs).toHaveLength(12);
    for (const c of runs) expect(c.args[c.args.indexOf("-i") + 1]).toBe(copy);
    expect(r.frames.map((f: Any) => f.t)).toEqual(asked);
    expect(reports[1].method).toBe("preview");
    // A light file (1080p30) is read from its original even with a copy beside it.
    const light = big();
    light.touch(copy);
    const lr = indexRunner(light, {
      probe: bigProbe({ w: 1920, h: 1080, codec: "h264" }).replace(/"60\/1"/g, '"30/1"'),
      readBytes: WITH_INDEX,
    });
    await inspectMediaTool(FIELD, lookCtx(lr, light, reports));
    for (const c of seekRuns(lr.calls))
      expect(c.args[c.args.indexOf("-i") + 1]).toBe(joinPath(DIR, "big.mkv"));
  });

  // The preview copy is 8-bit 4:2:0 made without tone mapping (mediaProxy.ts): banded or in other colours for these.
  const UHD = (facts: Record<string, string | undefined>): string =>
    bigProbe({ w: 3840, h: 2160, codec: "hevc", facts });
  /** Where a look's frames were read from: every frame's own run, or its one pass. */
  const inputsOf = (calls: MediaCall[]): string[] =>
    [...seekRuns(calls), ...calls.filter(isPass)].map((c) => c.args[c.args.indexOf("-i") + 1]);
  const lookWithCopy = async (probe: string, readBytes: number, args: Record<string, unknown>) => {
    const fs = big();
    const copy = joinPath(DIR, proxyRel(joinPath(DIR, "big.mkv")));
    fs.touch(copy);
    const runner = indexRunner(fs, { probe, readBytes });
    const reports: LookReport[] = [];
    const r = (await inspectMediaTool(args, lookCtx(runner, fs, reports))) as Any;
    return { r, inputs: inputsOf(runner.calls), copy, method: reports[0].method };
  };

  it("reads a 10-bit source from its original, never its 8-bit copy, heavy or without a seek index", async () => {
    const tenBit = UHD({
      pix_fmt: "yuv420p10le",
      color_transfer: "bt709",
      color_primaries: "bt709",
    });
    const heavy = await lookWithCopy(tenBit, WITH_INDEX, FIELD);
    expect(heavy.inputs).toHaveLength(12);
    expect(new Set(heavy.inputs)).toEqual(new Set([joinPath(DIR, "big.mkv")]));
    expect(heavy.method).toBe("frames");
    __resetSeekIndex();
    const noIndex = await lookWithCopy(tenBit, WITHOUT, FIELD);
    expect(noIndex.inputs).toEqual([joinPath(DIR, "big.mkv")]);
    expect(noIndex.method).toBe("keyframes");
    expect(noIndex.r.frames_attached).toBe(12);
  });

  it("reads an 8-bit HDR source (PQ or HLG), or one in BT.2020, from its original", async () => {
    for (const facts of [
      { pix_fmt: "yuv420p", color_transfer: "smpte2084", color_primaries: "bt2020" },
      { pix_fmt: "yuv420p", color_transfer: "arib-std-b67", color_primaries: "bt2020" },
      { pix_fmt: "yuvj420p", color_transfer: "arib-std-b67" },
      { pix_fmt: "yuv420p", color_transfer: "bt709", color_primaries: "bt2020" },
    ]) {
      __resetSeekIndex();
      const look = await lookWithCopy(UHD(facts), WITH_INDEX, FIELD);
      expect(look.inputs, JSON.stringify(facts)).toHaveLength(12);
      for (const input of look.inputs) expect(input, JSON.stringify(facts)).not.toBe(look.copy);
      expect(look.method, JSON.stringify(facts)).toBe("frames");
    }
  });

  it("still reads an 8-bit SDR source's copy, its transfer and primaries said or not, and answers with the probe as before", async () => {
    for (const facts of [
      { pix_fmt: "yuv420p", color_transfer: "bt709", color_primaries: "bt709" },
      { pix_fmt: "yuvj420p", color_transfer: undefined, color_primaries: undefined },
      { pix_fmt: "nv12", color_transfer: "smpte170m", color_primaries: "smpte170m" },
    ]) {
      __resetSeekIndex();
      const look = await lookWithCopy(UHD(facts), WITH_INDEX, FIELD);
      expect(look.inputs, JSON.stringify(facts)).toHaveLength(12);
      for (const input of look.inputs) expect(input, JSON.stringify(facts)).toBe(look.copy);
      expect(look.method, JSON.stringify(facts)).toBe("preview");
      expect(look.r.frames_attached).toBe(12);
      // The transfer and primaries were asked for the choice only: the tool's answer is the probe it always gave.
      expect(Object.keys(look.r.metadata.video)).not.toContain("color_transfer");
    }
  });

  it("reads the original when the pixel format is not said, or not one of 8 bits", async () => {
    for (const pix of [undefined, "", "p010le", "yuv422p10le", "gbrp12le", "rgb48le", "y210le"]) {
      __resetSeekIndex();
      const look = await lookWithCopy(UHD({ pix_fmt: pix }), WITH_INDEX, FIELD);
      expect(look.inputs, String(pix)).toHaveLength(12);
      for (const input of look.inputs) expect(input, String(pix)).not.toBe(look.copy);
      expect(look.method, String(pix)).toBe("frames");
    }
  });

  it("never probes a small file: it is read from its start quickly enough", async () => {
    const fs = new MockFs();
    fs.touch(joinPath(DIR, "vid.mp4"));
    const runner = mediaRunner(fs, { probe: VIDEO_PROBE });
    await inspectMediaTool({ media_ref: "vid.mp4" }, ctxWith(runner, fs));
    expect(runner.calls.some((c) => c.args.includes("-read_intervals"))).toBe(false);
  });

  // art-daddy/backlog#273, 16 Dec 2026: the conformance of the look's own runner. Every kind of look starts its processes
  // through it (inspect.ts, at each tool's start), so each of its ffmpeg runs is timed and the report adds up where their
  // time went. A kind that ran a process around it would come back with untimed commands or no phases.
  describe("every kind of look says where its processes' time went", () => {
    /** A real run's marks (lookPhases.ts), 18 ms of them, after whatever the rig's ffmpeg printed. */
    const STAMPED = [
      "12:00:00.000 [info] Input #0, matroska,webm, from 'a.mkv':",
      "12:00:00.010 [info] Output #0, image2, to 'f.jpg':",
      "12:00:00.015 [AVIOContext @ 0] [verbose] Statistics: 100 bytes written, 0 seeks, 1 writeouts",
      "12:00:00.018 [verbose] Exiting with exit code 0",
    ].join("\n");
    /** `inner` with each ffmpeg taking 20 ms and saying so in its log; every ffmpeg command it is handed is kept, but the
     *  look's sound (its loudness): the words and sound are not the look's processes (inspect.ts). */
    const timed = (inner: CommandRunner, ffmpeg: string[][]): CommandRunner => ({
      run: async (program, args, signal, cwd, onStdout) => {
        const r = await inner.run(program, args, signal, cwd, onStdout);
        if (program !== "ffmpeg" || args.some((a) => a.includes("ebur128"))) return r;
        ffmpeg.push(args);
        await new Promise((done) => setTimeout(done, 20));
        return { ...r, stderr: `${r.stderr}\n${STAMPED}` };
      },
    });
    const video = (): MockFs => {
      const fs = new MockFs();
      fs.touch(joinPath(DIR, "vid.mp4"));
      fs.putBytes("C:/res/fonts/Poppins-Regular.ttf", new Uint8Array([1]));
      return fs;
    };
    // Review of art-daddy/artdaddy#216: each kind is called as a test calls it and as an agent's turn does
    // (agentStore.ts `agentToolContext`), whose `detach` hands out the runner from before the turn's Stop: work the look
    // shares with other callers runs there (media/seenPicture.ts), and is still the look's.
    let called: (ctx: ClientToolContext) => ClientToolContext = (ctx) => ctx;
    const asCalled = (runner: CommandRunner, fs: MockFs, reports: LookReport[]) =>
      called(lookCtx(runner, fs, reports));
    /** A PNG whose header says it carries alpha (colour type 6), so its background is probed before a model sees it. */
    const TRANSPARENT_PNG = Uint8Array.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0,
      64, 0, 0, 0, 64, 8, 6, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
    ]);
    const KINDS: Array<{
      kind: string;
      method?: string;
      /** ffmpeg runs the case makes after the look has reported: not in its report. */
      late?: number;
      look: (ffmpeg: string[][], reports: LookReport[]) => Promise<unknown>;
    }> = [
      {
        kind: "a still picture (with transparency: its background is probed first)",
        look: async (ffmpeg, reports) => {
          const fs = new MockFs();
          fs.touch(joinPath(DIR, "pic.png"));
          fs.putBytes(joinPath(DIR, "pic.png"), TRANSPARENT_PNG);
          const still: CommandRunner = {
            run: async (program, args) => {
              if (program !== "ffmpeg") return { code: 0, stdout: IMAGE_PROBE, stderr: "" };
              fs.touch(args[args.length - 1]);
              return { code: 0, stdout: "", stderr: "" };
            },
          };
          const r = await inspectMediaTool(
            { media_ref: "pic.png" },
            asCalled(timed(still, ffmpeg), fs, reports),
          );
          expect(ffmpeg.some((args) => args.join(" ").includes("alphaextract"))).toBe(true);
          return r;
        },
      },
      {
        kind: "frames seeked one by one",
        method: "frames",
        look: (ffmpeg, reports) => {
          const fs = video();
          return inspectMediaTool(
            { media_ref: "vid.mp4", max_frames: 4 },
            asCalled(timed(mediaRunner(fs, { probe: VIDEO_PROBE }), ffmpeg), fs, reports),
          );
        },
      },
      {
        kind: "keyframes in one pass (no seek index, a wide span)",
        method: "keyframes",
        look: (ffmpeg, reports) => {
          const fs = big();
          const runner = timed(indexRunner(fs, { probe: VP9, readBytes: WITHOUT }), ffmpeg);
          return inspectMediaTool(FIELD, asCalled(runner, fs, reports));
        },
      },
      {
        kind: "exact frames in one pass (no seek index, a short span)",
        method: "exact",
        look: (ffmpeg, reports) => {
          const fs = big();
          const runner = timed(indexRunner(fs, { probe: VP9, readBytes: WITHOUT }), ffmpeg);
          const short = {
            media_ref: "big.mkv",
            start_seconds: 2350,
            end_seconds: 2356,
            max_frames: 4,
          };
          return inspectMediaTool(short, asCalled(runner, fs, reports));
        },
      },
      {
        kind: "frames of the preview copy",
        method: "preview",
        look: (ffmpeg, reports) => {
          const fs = big();
          fs.touch(joinPath(DIR, proxyRel(joinPath(DIR, "big.mkv"))));
          const runner = timed(indexRunner(fs, { probe: VP9, readBytes: WITH_INDEX }), ffmpeg);
          return inspectMediaTool(FIELD, asCalled(runner, fs, reports));
        },
      },
      {
        kind: "an overview (its processes run through the context the look hands the storyboard)",
        late: 1,
        look: async (ffmpeg, reports) => {
          const fs = big();
          const runner = timed(indexRunner(fs, { probe: VP9, readBytes: WITHOUT }), ffmpeg);
          vi.mocked(makeStoryboard).mockClear();
          const r = await inspectMediaTool(
            { media_ref: "big.mkv", overview: true },
            asCalled(runner, fs, reports),
          );
          // This file stands the storyboard in (above), so one ffmpeg is run through the context it was handed, as the
          // storyboard runs each of its own: it reaches the look's runner, timed.
          const handed = vi.mocked(makeStoryboard).mock.calls[0][0] as ClientToolContext;
          await handed.runner.run("ffmpeg", [
            "-loglevel",
            "error",
            "-i",
            "a.mkv",
            "-frames:v",
            "1",
            "s.jpg",
          ]);
          return r;
        },
      },
      {
        kind: "timeline frames",
        look: (ffmpeg, reports) => {
          const fs = new MockFs();
          seedTimeline(fs);
          return inspectTimelineTool(
            { start_frame: 0, end_frame: 60, max_frames: 3 },
            asCalled(timed(frameRunner(fs), ffmpeg), fs, reports),
          );
        },
      },
    ];

    describe.each([
      { how: "called on its own", wrap: (ctx: ClientToolContext) => ctx },
      {
        how: "called in an agent's turn (a detached runner beside the turn's)",
        wrap: (ctx: ClientToolContext) => agentToolContext(ctx, new AbortController().signal),
      },
    ])("$how", ({ wrap }) => {
      it.each(KINDS)("$kind", async ({ method, late = 0, look }) => {
        __resetSeekIndex();
        _resetSeenBackgrounds();
        called = wrap;
        const ffmpeg: string[][] = [];
        const reports: LookReport[] = [];
        await look(ffmpeg, reports);
        expect(reports).toHaveLength(1);
        const report = reports[0];
        if (method) expect(report.method).toBe(method);
        // Every ffmpeg it ran was timed as a look's ...
        expect(ffmpeg.length).toBeGreaterThan(0);
        for (const args of ffmpeg) {
          expect(args.slice(0, 2)).toEqual(["-benchmark", "-loglevel"]);
          expect(args[2]).toMatch(/^level\+time\+(info|verbose)$/);
        }
        // ... and the look's report says where their time went: at least the 20 ms each one took.
        const counted = (["open_ms", "decode_ms", "composite_ms", "encode_ms", "close_ms"] as const)
          .map((key) => report[key] ?? 0)
          .reduce((a, b) => a + b, 0);
        expect(counted).toBeGreaterThanOrEqual(15 * (ffmpeg.length - late));
        expect(typeof report.probe_ms).toBe("number");
        expect(typeof report.slot_ms).toBe("number");
      });
    });

    // A clip for a model that watches video is no frame look, so it is not reported; its encode is shared between callers
    // on the detached runner (geminiEncode.ts), and it is still the look's process, logged as a look's are: a failure
    // names ffmpeg's error, not the head of that log.
    it("encodes a clip for a model that watches video as the look's, and names the encode's error", async () => {
      const fs = video();
      const inner = mediaRunner(fs, { probe: VIDEO_PROBE });
      const said = [
        "12:00:00.000 [info] Input #0, mov,mp4,m4a,3gp,3g2,mj2, from 'vid.mp4':",
        "12:00:00.004 [error] Error opening output file encode.mp4.",
        "12:00:00.005 [verbose] Exiting with exit code 1",
      ].join("\n");
      const encodes: string[][] = [];
      const runner: CommandRunner = {
        run: async (program, args, signal, cwd, onStdout) => {
          if (program !== "ffmpeg" || !args.includes("libx264"))
            return inner.run(program, args, signal, cwd, onStdout);
          encodes.push(args);
          return { code: 1, stdout: "", stderr: said };
        },
      };
      const reports: LookReport[] = [];
      const r = await inspectMediaTool(
        { media_ref: "vid.mp4", _model_id: "gemini-3-pro" },
        agentToolContext(lookCtx(runner, fs, reports), new AbortController().signal),
      );
      expect(encodes).toHaveLength(1);
      expect(encodes[0].slice(0, 3)).toEqual(["-benchmark", "-loglevel", "level+time+verbose"]);
      expect(r.attach_error).toBe(
        "Error: encode for gemini failed: Error opening output file encode.mp4.",
      );
      expect(reports).toEqual([]);
    });
  });
});
