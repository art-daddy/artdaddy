// A preview proxy is needed when the WebView cannot decode the source — and that is a
// question about the CONTAINER as much as the codec. mp4box parses ISOBMFF only, so
// h264-in-Matroska is undecodable here even though h264 alone is fine. The file that
// exposed this was a screen recording named ".mp4" that ffprobe reported as
// matroska,webm: a codec-only check cleared it, no proxy was built, and the preview
// silently showed nothing.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";

import { processImportedMedia } from "./mediaProxy";
import { recordMedia } from "../api/editorEvents";
import { highH264DecodesCorrectly } from "./h264Support";
import { hevcDecodesCorrectly, hevcRefused } from "./hevcSupport";
import { onMediaDerived } from "./mediaDerived";
import { imageProxyName, posterName, proxyKey, proxyRel, webNoName, webOkName } from "./proxyPaths";
import { setSvgDrawer } from "../media/stillPicture";
import { ExportMemFs, MemFs } from "../test/timelineKit";
import { H264_KINDS, h264KindProbe } from "../test/h264Kinds";
import { HEVC_KINDS, hevcKindProbe } from "../test/hevcKinds";
import { MP4_LAYOUTS } from "../test/mp4Layouts";
import { joinPath, ProjectStoreAccess } from "../tools/store";

vi.mock("./h264Support", () => ({ highH264DecodesCorrectly: vi.fn() }));
vi.mock("./hevcSupport", () => ({ hevcDecodesCorrectly: vi.fn(), hevcRefused: vi.fn() }));
vi.mock("../api/editorEvents", async (orig) => ({
  ...(await orig<typeof import("../api/editorEvents")>()),
  recordMedia: vi.fn(),
}));
beforeEach(() => {
  vi.mocked(highH264DecodesCorrectly).mockResolvedValue(true);
  // As on the lab PC: the web view refuses HEVC outright.
  vi.mocked(hevcDecodesCorrectly).mockResolvedValue(false);
  vi.mocked(hevcRefused).mockResolvedValue(true);
  vi.mocked(recordMedia).mockClear();
});

type Probe = { codec: string; format: string; audioOnly?: boolean };

const fileBytes = (file: string) => new Uint8Array(readFileSync(path.resolve(file)));

/** An ordinary MP4 as the shipped ffmpeg writes it, its whole sample index in its moov: what every test source here
 *  reads as, by range, unless it is given its own bytes. The approval reads a playable source's boxes (mp4Fragments.ts). */
const PLAIN_MP4 = fileBytes("e2e/ui/media-library/fixtures/media/rgb_3s.mp4");

/** MemFs whose files read, by range, as MP4 bytes. */
class MediaFs extends MemFs {
  bytes = new Map<string, Uint8Array>();
  async readRange(p: string, offset: number, maxBytes: number): Promise<Uint8Array> {
    if (!(await this.exists(p))) throw new Error(`ENOENT ${p}`);
    return (this.bytes.get(joinPath(p)) ?? PLAIN_MP4).subarray(offset, offset + maxBytes);
  }
}

/** What the shipped ffprobe says of an ordinary H.264, the check clip's own kind (src/test/h264Kinds.ts). */
const H264_FACTS = { profile: "High", pix_fmt: "yuv420p", field_order: "progressive" };
const videoStream = (codec: string, size = { width: 1920, height: 1080 }) => ({
  codec_type: "video",
  codec_name: codec,
  ...size,
  ...(codec === "h264" ? H264_FACTS : {}),
});

/** Records the ffmpeg invocations a probe of `p` provokes. */
async function run(p: Probe, source = "library/a.mp4", legacyWebOk = false, failProxy = false) {
  const fs = new MediaFs();
  await fs.writeTextFile(`C:/proj/${source}`, "media");
  const store = new ProjectStoreAccess("C:/proj", fs);
  if (legacyWebOk) {
    await fs.writeTextFile(store.artifactPath(`proxies/${proxyKey(source)}.webok`), "");
  }
  const ffmpeg: string[][] = [];
  const runner = {
    run: async (program: string, args: string[]) => {
      if (program === "ffprobe") {
        return {
          code: 0,
          stdout: JSON.stringify({
            format: { format_name: p.format, duration: "5", size: "52428800" },
            streams: [
              p.audioOnly
                ? { codec_type: "audio", codec_name: p.codec, sample_rate: "48000", channels: 1 }
                : videoStream(p.codec),
            ],
          }),
          stderr: "",
        };
      }
      ffmpeg.push(args);
      if (failProxy && args.includes("libx264")) return { code: 1, stdout: "", stderr: "boom" };
      // Whatever ffmpeg was told to write, pretend it wrote it.
      await fs.writeTextFile(args[args.length - 1], "out");
      return { code: 0, stdout: "", stderr: "" };
    },
  };
  await processImportedMedia(store, runner, source);
  return { ffmpeg, store, fs };
}

/** ffmpeg calls that build the H.264 proxy (the poster pass also runs, and is not one). */
const proxyRuns = (calls: string[][]) => calls.filter((a) => a.includes("libx264"));

describe("what a first look at a video says about it (the editor stream)", () => {
  it("a file that needed a preview copy says what it is, that one was made, and how long it took", async () => {
    await run({ codec: "h264", format: "matroska,webm" });
    expect(recordMedia).toHaveBeenCalledTimes(1);
    const [facts, project] = vi.mocked(recordMedia).mock.calls[0];
    expect(project).toBe("proj");
    expect(facts).toMatchObject({
      media: "video",
      codec: "h264",
      width: 1920,
      height: 1080,
      seconds: 5,
      bytes: 52_428_800,
      proxy: "built",
    });
    expect(facts.ms).toBeGreaterThanOrEqual(0);
  });

  it("a file the preview plays as it is says that no copy was needed", async () => {
    await run({ codec: "h264", format: "mov,mp4,m4a,3gp,3g2,mj2" });
    expect(vi.mocked(recordMedia).mock.calls[0][0]).toMatchObject({
      codec: "h264",
      proxy: "none",
      ms: 0,
    });
  });

  it("a copy that could not be made says so, and still says what the file is", async () => {
    await run({ codec: "hevc", format: "matroska,webm" }, "library/a.mp4", false, true);
    expect(vi.mocked(recordMedia).mock.calls[0][0]).toMatchObject({
      codec: "hevc",
      proxy: "failed",
      width: 1920,
    });
  });

  it("is said once for a file: looking at it again finds the copy and says nothing", async () => {
    const fs = new MediaFs();
    await fs.writeTextFile("C:/proj/library/a.mp4", "media");
    const store = new ProjectStoreAccess("C:/proj", fs);
    const runner = {
      run: async (program: string, args: string[]) => {
        if (program === "ffprobe")
          return {
            code: 0,
            stdout: JSON.stringify({
              format: { format_name: "matroska,webm", duration: "5" },
              streams: [{ codec_type: "video", codec_name: "h264", width: 640, height: 360 }],
            }),
            stderr: "",
          };
        await fs.writeTextFile(args[args.length - 1], "out");
        return { code: 0, stdout: "", stderr: "" };
      },
    };
    await processImportedMedia(store, runner, "library/a.mp4");
    await processImportedMedia(store, runner, "library/a.mp4");
    expect(recordMedia).toHaveBeenCalledTimes(1);
  });

  it("carries no file name and no folder", async () => {
    await run({ codec: "h264", format: "matroska,webm" }, "library/My Private Holiday.mp4");
    expect(JSON.stringify(vi.mocked(recordMedia).mock.calls)).not.toMatch(
      /Private|Holiday|library|\.mp4/,
    );
  });

  it("an audio-only file named like a video says nothing about a preview copy", async () => {
    await run({ codec: "aac", format: "mov,mp4,m4a,3gp,3g2,mj2", audioOnly: true });
    expect(recordMedia).not.toHaveBeenCalled();
  });

  it("a recorder that throws costs the preview copy nothing", async () => {
    vi.mocked(recordMedia).mockImplementation(() => {
      throw new Error("the recorder is broken");
    });
    const { store } = await run({ codec: "h264", format: "matroska,webm" });
    expect(await store.exists(`C:/proj/${proxyRel("library/a.mp4")}`)).toBe(true);
    vi.mocked(recordMedia).mockReset();
  });
});

describe("preview proxy — what the WebView can actually decode", () => {
  it("builds a proxy for h264 in a NON-ISOBMFF container, whatever the file is named", async () => {
    const { ffmpeg } = await run({ codec: "h264", format: "matroska,webm" });
    expect(proxyRuns(ffmpeg)).toHaveLength(1);
  });

  it("...and does NOT for h264 in mp4 — the rule is not just transcoding everything", async () => {
    const { ffmpeg } = await run({ codec: "h264", format: "mov,mp4,m4a,3gp,3g2,mj2" });
    expect(proxyRuns(ffmpeg)).toHaveLength(0);
  });

  it("normalizes H.264 on a failing runtime even when an old marker approved it", async () => {
    vi.mocked(highH264DecodesCorrectly).mockResolvedValue(false);
    const source = "library/a.mp4";
    const { store, fs } = await run({ codec: "h264", format: "mov,mp4" }, source, true);
    expect(await store.exists(`C:/proj/${proxyRel(source)}`)).toBe(true);
    expect(
      await store.exists(
        store.artifactPath(`proxies/${webOkName(source, { h264: false, hevc: false })}`),
      ),
    ).toBe(false);
    expect(await fs.readTextFile(`C:/proj/${source}`)).toBe("media");
  });

  it("still permits another supported codec on the same runtime", async () => {
    vi.mocked(highH264DecodesCorrectly).mockResolvedValue(false);
    const source = "library/a.mp4";
    const { store } = await run({ codec: "vp9", format: "mov,mp4" }, source);
    expect(await store.exists(`C:/proj/${proxyRel(source)}`)).toBe(false);
    expect(
      await store.exists(
        store.artifactPath(`proxies/${webOkName(source, { h264: false, hevc: false })}`),
      ),
    ).toBe(true);
  });

  it("does not disable an audio-only MP4 when High-profile video is unavailable", async () => {
    vi.mocked(highH264DecodesCorrectly).mockResolvedValue(false);
    const source = "library/audio.mp4";
    const { store, fs } = await run({ codec: "aac", format: "mov,mp4", audioOnly: true }, source);
    expect(await store.exists(`C:/proj/${proxyRel(source)}`)).toBe(false);
    expect(
      await store.exists(
        store.artifactPath(`proxies/${webOkName(source, { h264: false, hevc: false })}`),
      ),
    ).toBe(true);
    expect(await fs.readTextFile(`C:/proj/${source}`)).toBe("media");
  });

  for (const failure of ["rename", "ignored-abort"] as const) {
    it(`does not publish a proxy or approval after ${failure}`, async () => {
      vi.mocked(highH264DecodesCorrectly).mockResolvedValue(false);
      const fs = Object.assign(new MediaFs(), {
        rename: async (from: string, to: string) => {
          if (failure === "rename") throw new Error("promotion refused");
          await fs.writeTextFile(to, await fs.readTextFile(from));
          fs.files.delete(from);
        },
        remove: async (file: string) => {
          fs.files.delete(file);
        },
      });
      const store = new ProjectStoreAccess("C:/proj", fs);
      const source = "library/refused.mp4";
      const abs = `C:/proj/${source}`;
      await fs.writeTextFile(abs, "original media");
      await fs.writeTextFile(store.artifactPath(`posters/${posterName(source)}`), "poster");
      const abort = new AbortController();
      const runner = {
        run: async (program: string, args: string[]) => {
          if (program === "ffprobe") {
            return {
              code: 0,
              stdout: JSON.stringify({
                format: { format_name: "mov,mp4", duration: "5" },
                streams: [{ codec_type: "video", codec_name: "h264", width: 160, height: 96 }],
              }),
              stderr: "",
            };
          }
          await fs.writeTextFile(args[args.length - 1], "rendered proxy");
          if (failure === "ignored-abort") abort.abort();
          return { code: 0, stdout: "", stderr: "" };
        },
      };
      expect(await processImportedMedia(store, runner, source, undefined, abort.signal)).toBe(true);
      // Nothing that plays is published: no copy, no approval, no half-written file. Only the decision that a
      // copy is needed is kept, so the preview waits for one rather than trying the original.
      expect(
        [...fs.files.keys()]
          .filter((file) => file.includes("/proxies/"))
          .map((f) => f.split("/").pop()),
      ).toEqual([webNoName(source, { h264: false, hevc: false })]);
      expect(await store.exists(`C:/proj/${proxyRel(source)}`)).toBe(false);
      expect(
        await store.exists(
          store.artifactPath(`proxies/${webOkName(source, { h264: false, hevc: false })}`),
        ),
      ).toBe(false);
      expect([...fs.files.keys()].filter((file) => file.includes(".tmp-"))).toEqual([]);
      expect(await fs.readTextFile(abs)).toBe("original media");
    });
  }

  it("still builds one for an undecodable CODEC in a fine container", async () => {
    const { ffmpeg } = await run({ codec: "hevc", format: "mov,mp4,m4a,3gp,3g2,mj2" });
    expect(proxyRuns(ffmpeg)).toHaveLength(1);
  });

  // Media imported by reference lives outside the project; it needs a proxy just the same.
  it("proxies media referenced from OUTSIDE the project", async () => {
    const fs = new MediaFs();
    await fs.writeTextFile("D:/Recordings/screen.mp4", "media");
    const store = new ProjectStoreAccess("C:/proj", fs);
    const ffmpeg: string[][] = [];
    const runner = {
      run: async (program: string, args: string[]) => {
        if (program === "ffprobe")
          return {
            code: 0,
            stdout: JSON.stringify({
              format: { format_name: "matroska,webm" },
              streams: [{ codec_type: "video", codec_name: "h264", width: 1920, height: 1080 }],
            }),
            stderr: "",
          };
        ffmpeg.push(args);
        await fs.writeTextFile(args[args.length - 1], "out");
        return { code: 0, stdout: "", stderr: "" };
      },
    };
    await processImportedMedia(store, runner, "D:/Recordings/screen.mp4");
    expect(proxyRuns(ffmpeg)).toHaveLength(1);
  });

  it("leaves non-video alone", async () => {
    const { ffmpeg } = await run({ codec: "h264", format: "wav" }, "library/a.wav");
    expect(ffmpeg).toHaveLength(0);
  });
});

// art-daddy/backlog#294: every release build failed the H.264 check, so every H.264 video got a preview copy. What was
// decided for a video is kept in a marker named by the decode answers it was decided under: under other answers (the
// fixed check passing, a project opened on a PC where it fails) the video is looked at again, once.
describe("a video looked at under other decode answers is looked at again", () => {
  /** `source` in a project, with its poster made and, unless `copy` is false, the preview copy an earlier look made. */
  async function project(
    codec: string,
    {
      copy = true,
      format = "mov,mp4,m4a,3gp,3g2,mj2",
      probe = JSON.stringify({
        format: { format_name: format, duration: "5" },
        streams: [videoStream(codec)],
      }),
    } = {},
  ) {
    const source = "library/a.mp4";
    const fs = new MediaFs();
    await fs.writeTextFile(`C:/proj/${source}`, "media");
    const store = new ProjectStoreAccess("C:/proj", fs);
    await fs.writeTextFile(store.artifactPath(`posters/${posterName(source)}`), "poster");
    if (copy) await fs.writeTextFile(`C:/proj/${proxyRel(source)}`, "the 720p copy");
    const calls: string[] = [];
    const runner = {
      run: async (program: string, args: string[]) => {
        calls.push(program === "ffprobe" ? "probe" : args.includes("libx264") ? "copy" : "ffmpeg");
        if (program === "ffprobe") return { code: 0, stdout: probe, stderr: "" };
        await fs.writeTextFile(args[args.length - 1], "out");
        return { code: 0, stdout: "", stderr: "" };
      },
    };
    const marker = (name: string) => store.exists(store.artifactPath(`proxies/${name}`));
    return {
      store,
      calls,
      source,
      marker,
      look: () => processImportedMedia(store, runner, source),
    };
  }

  it("an H.264 video copied while the check failed plays from its original once it passes; the copy stays on disk", async () => {
    const { store, calls, source, marker, look } = await project("h264");
    let told = 0;
    const off = onMediaDerived(() => (told += 1));
    try {
      expect(await look()).toBe(true);
    } finally {
      off();
    }
    expect(calls, "looked at once, and no copy made").toEqual(["probe"]);
    expect(await marker(webOkName(source, { h264: true, hevc: false }))).toBe(true);
    expect(await store.exists(`C:/proj/${proxyRel(source)}`), "left for the media GC").toBe(true);
    expect(told, "the preview is told, so it looks again and finds the original approved").toBe(1);
    expect(vi.mocked(recordMedia).mock.calls.map(([facts]) => facts)).toMatchObject([
      { codec: "h264", proxy: "none" },
    ]);
    await look();
    expect(calls, "and not looked at again").toEqual(["probe"]);
  });

  it("a video whose copy is still needed is looked at once per set of answers, not on every load", async () => {
    const { calls, source, marker, look } = await project("hevc");
    expect(await look()).toBe(false);
    await look();
    expect(calls).toEqual(["probe"]);
    expect(await marker(webNoName(source, { h264: true, hevc: false }))).toBe(true);
    expect(recordMedia, "nothing new became of its copy").not.toHaveBeenCalled();
    // The project opened where the check fails: its copy is looked at once more, under those answers.
    vi.mocked(highH264DecodesCorrectly).mockResolvedValue(false);
    await look();
    await look();
    expect(calls).toEqual(["probe", "probe"]);
  });

  it("the other way: an H.264 video approved where the check passed gets its copy where it fails", async () => {
    const { store, calls, source, marker, look } = await project("h264", { copy: false });
    await store.writeText(
      store.artifactPath(`proxies/${webOkName(source, { h264: true, hevc: false })}`),
      "",
    );
    vi.mocked(highH264DecodesCorrectly).mockResolvedValue(false);
    expect(await look()).toBe(true);
    expect(calls).toEqual(["probe", "copy"]);
    expect(await store.exists(`C:/proj/${proxyRel(source)}`)).toBe(true);
    expect(await marker(webNoName(source, { h264: false, hevc: false }))).toBe(true);
    await look();
    expect(calls, "the copy it made is the one it needs").toEqual(["probe", "copy"]);
  });

  // Measured on a production build in Edge 158: while a 4K HEVC video's copy was made, the preview, handed the
  // original it cannot decode, read it by range 250 to 305 times. Once its copy is decided, it is withheld instead.
  it("a video that needs a copy is marked so before the copy is made, and the preview is told", async () => {
    const source = "library/a.mp4";
    const fs = new MediaFs();
    await fs.writeTextFile(`C:/proj/${source}`, "media");
    const store = new ProjectStoreAccess("C:/proj", fs);
    await fs.writeTextFile(store.artifactPath(`posters/${posterName(source)}`), "poster");
    const webNo = store.artifactPath(`proxies/${webNoName(source, { h264: true, hevc: false })}`);
    const log: string[] = [];
    const off = onMediaDerived(() => log.push("told"));
    const runner = {
      run: async (program: string, args: string[]) => {
        if (program === "ffprobe")
          return {
            code: 0,
            stdout: JSON.stringify({
              format: { format_name: "mov,mp4,m4a,3gp,3g2,mj2", duration: "30" },
              streams: [{ codec_type: "video", codec_name: "hevc", width: 3840, height: 2160 }],
            }),
            stderr: "",
          };
        log.push(`copy (marked: ${await store.exists(webNo)})`);
        await fs.writeTextFile(args[args.length - 1], "out");
        return { code: 0, stdout: "", stderr: "" };
      },
    };
    try {
      await processImportedMedia(store, runner, source);
    } finally {
      off();
    }
    expect(log).toEqual(["told", "copy (marked: true)", "told"]);
  });

  // 6bebf115 approved any H.264 under a passing check, a 10-bit one included, and named its marker without the rule's
  // revision. That marker must not keep approving a file the narrower rule copies.
  it("a 10-bit H.264 approved under the older, wider rule is looked at again and gets its copy", async () => {
    const high10 = H264_KINDS.find((kind) => kind.facts.profile === "High 10")!;
    const { store, calls, source, marker, look } = await project("h264", {
      copy: false,
      probe: h264KindProbe(high10),
    });
    await store.writeText(
      store.artifactPath(`proxies/${proxyKey(source)}.r4.h264-1.webok`), // as 6bebf115 named it
      "",
    );
    expect(await look()).toBe(true);
    expect(calls).toEqual(["probe", "copy"]);
    expect(await store.exists(`C:/proj/${proxyRel(source)}`)).toBe(true);
    expect(await marker(webNoName(source, { h264: true, hevc: false }))).toBe(true);
    expect(await marker(webOkName(source, { h264: true, hevc: false }))).toBe(false);
    expect(vi.mocked(recordMedia).mock.calls.map(([facts]) => facts)).toMatchObject([
      { codec: "h264", proxy: "built" },
    ]);
  });
});

// One clip proves one kind of stream (AGENTS.md, test rule 8). The H.264 check clip is 8-bit 4:2:0, limited range, High
// profile, progressive; with it passing, every other kind of H.264 keeps its preview copy, as it had in every release
// build while the check failed (art-daddy/backlog#294). Driven by what the shipped ffprobe says of each kind.
describe("an H.264 plays from its original only as the kind the check clip proves", () => {
  it.each(H264_KINDS.map((kind) => [`${kind.facts.profile} ${kind.made}`, kind] as const))(
    "%s",
    async (_name, kind) => {
      const { ffmpeg, store } = await runKind(kind);
      const source = "library/a.mp4";
      const marked = (name: string) => store.exists(store.artifactPath(`proxies/${name}`));
      expect(proxyRuns(ffmpeg), "a preview copy was made").toHaveLength(kind.proven ? 0 : 1);
      expect(await marked(webOkName(source, { h264: true, hevc: false })), "approved").toBe(
        kind.proven,
      );
      expect(await marked(webNoName(source, { h264: true, hevc: false })), "a copy decided").toBe(
        !kind.proven,
      );
      expect(vi.mocked(recordMedia).mock.calls.map(([facts]) => facts)).toMatchObject([
        { codec: "h264", proxy: kind.proven ? "none" : "built" },
      ]);
    },
  );

  it("and where the check failed, every kind keeps its copy", async () => {
    vi.mocked(highH264DecodesCorrectly).mockResolvedValue(false);
    for (const kind of H264_KINDS) {
      const { ffmpeg } = await runKind(kind);
      expect(proxyRuns(ffmpeg), `${kind.facts.profile} ${kind.made}`).toHaveLength(1);
    }
  });
});

/** processImportedMedia over a file of `kind`, its poster already made. */
async function runKind(kind: (typeof H264_KINDS)[number]) {
  return runProbe(h264KindProbe(kind));
}

/** processImportedMedia over a file ffprobe describes as `probe` (and whose boxes are `bytes`), its poster already made. */
async function runProbe(probe: string, bytes?: Uint8Array) {
  const fs = new MediaFs();
  const source = "library/a.mp4";
  await fs.writeTextFile(`C:/proj/${source}`, "media");
  if (bytes) fs.bytes.set(joinPath(`C:/proj/${source}`), bytes);
  const store = new ProjectStoreAccess("C:/proj", fs);
  await fs.writeTextFile(store.artifactPath(`posters/${posterName(source)}`), "poster");
  const ffmpeg: string[][] = [];
  const runner = {
    run: async (program: string, args: string[]) => {
      if (program === "ffprobe") return { code: 0, stdout: probe, stderr: "" };
      ffmpeg.push(args);
      await fs.writeTextFile(args[args.length - 1], "out");
      return { code: 0, stdout: "", stderr: "" };
    },
  };
  await processImportedMedia(store, runner, source);
  return { ffmpeg, store };
}

// The HEVC check (art-daddy/backlog#294, the owner's P1 of 2 Dec): an HEVC plays from its original where this web view
// decodes the HEVC check clip in its true colours, and only as the clip's kind: 8-bit 4:2:0 Main in an `hvc1` entry,
// limited range, SDR. An iPhone's default 10-bit HLG video keeps its copy. The `media` event says which, as it does for
// every video: `codec: "hevc"` and `proxy: "none"` or `"built"`, the count that decides art-daddy/backlog#337.
describe("an HEVC plays from its original only where its check passed, and only as the kind the check clip proves", () => {
  it.each(HEVC_KINDS.map((kind) => [kind.made, kind] as const))(
    "where it passed: %s",
    async (_name, kind) => {
      vi.mocked(hevcDecodesCorrectly).mockResolvedValue(true);
      vi.mocked(hevcRefused).mockResolvedValue(false);
      const { ffmpeg, store } = await runProbe(hevcKindProbe(kind));
      const source = "library/a.mp4";
      const answers = { h264: true, hevc: true };
      const marked = (name: string) => store.exists(store.artifactPath(`proxies/${name}`));
      expect(proxyRuns(ffmpeg), "a preview copy was made").toHaveLength(kind.proven ? 0 : 1);
      expect(await marked(webOkName(source, answers)), "approved").toBe(kind.proven);
      expect(await marked(webNoName(source, answers)), "a copy decided").toBe(!kind.proven);
      expect(vi.mocked(recordMedia).mock.calls.map(([facts]) => facts)).toMatchObject([
        { codec: "hevc", proxy: kind.proven ? "none" : "built" },
      ]);
    },
  );

  // The lab PC: its web view refuses HEVC. Every HEVC keeps its copy, and an H.264 plays as it did before the check.
  it("where it failed, every HEVC keeps its copy and says so, and an H.264 still plays from its original", async () => {
    for (const kind of HEVC_KINDS) {
      vi.mocked(recordMedia).mockClear();
      const { ffmpeg } = await runProbe(hevcKindProbe(kind));
      expect(proxyRuns(ffmpeg), kind.made).toHaveLength(1);
      expect(vi.mocked(recordMedia).mock.calls[0][0]).toMatchObject({
        codec: "hevc",
        proxy: "built",
      });
    }
    const { ffmpeg, store } = await runKind(H264_KINDS[0]);
    expect(proxyRuns(ffmpeg)).toHaveLength(0);
    expect(
      await store.exists(
        store.artifactPath(`proxies/${webOkName("library/a.mp4", { h264: true, hevc: false })}`),
      ),
    ).toBe(true);
  });

  it("an HEVC copied where the check failed is looked at again where it passes, and plays from its original", async () => {
    const proven = hevcKindProbe(HEVC_KINDS[0]);
    const source = "library/a.mp4";
    const fs = new MediaFs();
    await fs.writeTextFile(`C:/proj/${source}`, "media");
    const store = new ProjectStoreAccess("C:/proj", fs);
    await fs.writeTextFile(store.artifactPath(`posters/${posterName(source)}`), "poster");
    const calls: string[] = [];
    const runner = {
      run: async (program: string, args: string[]) => {
        calls.push(program === "ffprobe" ? "probe" : args.includes("libx264") ? "copy" : "ffmpeg");
        if (program === "ffprobe") return { code: 0, stdout: proven, stderr: "" };
        await fs.writeTextFile(args[args.length - 1], "out");
        return { code: 0, stdout: "", stderr: "" };
      },
    };
    const look = () => processImportedMedia(store, runner, source);
    await look(); // where the check fails: the copy
    expect(calls).toEqual(["probe", "copy"]);
    vi.mocked(hevcDecodesCorrectly).mockResolvedValue(true); // a session where it passes
    vi.mocked(hevcRefused).mockResolvedValue(false);
    vi.mocked(recordMedia).mockClear();
    expect(await look()).toBe(true);
    expect(calls, "looked at once more, and no copy made").toEqual(["probe", "copy", "probe"]);
    expect(
      await store.exists(
        store.artifactPath(`proxies/${webOkName(source, { h264: true, hevc: true })}`),
      ),
    ).toBe(true);
    expect(vi.mocked(recordMedia).mock.calls.map(([facts]) => facts)).toMatchObject([
      { codec: "hevc", proxy: "none" },
    ]);
    await look();
    expect(calls, "and not again under the same answers").toEqual(["probe", "copy", "probe"]);
    // Back where it fails, its copy and the decision made there still stand: it is not looked at again.
    vi.mocked(hevcDecodesCorrectly).mockResolvedValue(false);
    vi.mocked(hevcRefused).mockResolvedValue(true);
    await look();
    expect(calls).toEqual(["probe", "copy", "probe"]);
  });
});

// The review of #104 (art-daddy/backlog#294): the preview's reader takes a video's sample index from its moov, and stops
// reading the index once it holds any samples. A fragmented MP4 keeps its index in movie fragments through the file, so
// the reader read only those in its first megabyte: an approved original's picture stopped there, or never came
// (`no_index`), and no copy stood behind it. Whatever its codec and kind, a fragmented MP4 is copied. Read here from real
// files' boxes (src/test/mp4Layouts.ts); fragmentedMp4.smoke.e2e.ts holds the same with files past the first megabyte,
// the shipped ffmpeg and ffprobe, and the reader itself.
describe("a fragmented MP4 plays from its copy, whatever its codec", () => {
  const answers = { h264: true, hevc: true };
  beforeEach(() => {
    // A web view where both checks pass, as a Mac's does: the kinds they prove would play from their originals.
    vi.mocked(hevcDecodesCorrectly).mockResolvedValue(true);
    vi.mocked(hevcRefused).mockResolvedValue(false);
  });
  const probeOf = (codec: string): string =>
    codec === "h264"
      ? h264KindProbe(H264_KINDS[0])
      : codec === "hevc"
        ? hevcKindProbe(HEVC_KINDS[0])
        : JSON.stringify({
            format: { format_name: "mov,mp4,m4a,3gp,3g2,mj2", duration: "2" },
            streams: [videoStream(codec)],
          });

  it.each(
    MP4_LAYOUTS.map(
      (layout) =>
        [
          `${layout.fragmented ? "fragmented" : "its whole index in its moov"}: ${layout.made}`,
          layout,
        ] as const,
    ),
  )("%s", async (_name, layout) => {
    const { ffmpeg, store } = await runProbe(probeOf(layout.codec), fileBytes(layout.file));
    const source = "library/a.mp4";
    const marked = (name: string) => store.exists(store.artifactPath(`proxies/${name}`));
    expect(proxyRuns(ffmpeg), "a preview copy was made").toHaveLength(layout.fragmented ? 1 : 0);
    expect(await marked(webOkName(source, answers)), "approved").toBe(!layout.fragmented);
    expect(await marked(webNoName(source, answers)), "a copy decided").toBe(layout.fragmented);
    expect(vi.mocked(recordMedia).mock.calls.map(([facts]) => facts)).toMatchObject([
      { codec: layout.codec, proxy: layout.fragmented ? "built" : "none" },
    ]);
  });

  it.each(["vp9", "av1"])(
    "a fragmented %s in MP4, a codec no check covers, is copied too",
    async (codec) => {
      const { ffmpeg, store } = await runProbe(
        probeOf(codec),
        fileBytes("src/test/__fixtures__/fragmented/h264.mp4"),
      );
      expect(proxyRuns(ffmpeg)).toHaveLength(1);
      expect(
        await store.exists(store.artifactPath(`proxies/${webNoName("library/a.mp4", answers)}`)),
      ).toBe(true);
      expect(vi.mocked(recordMedia).mock.calls[0][0]).toMatchObject({ codec, proxy: "built" });
    },
  );

  it("a video whose boxes cannot be read is copied: it is not known to be readable", async () => {
    const fs = new MediaFs();
    const source = "library/a.mp4";
    await fs.writeTextFile(`C:/proj/${source}`, "media");
    fs.readRange = async () => {
      throw new Error("the file is locked");
    };
    const store = new ProjectStoreAccess("C:/proj", fs);
    await fs.writeTextFile(store.artifactPath(`posters/${posterName(source)}`), "poster");
    const ffmpeg: string[][] = [];
    const runner = {
      run: async (program: string, args: string[]) => {
        if (program === "ffprobe") return { code: 0, stdout: probeOf("h264"), stderr: "" };
        ffmpeg.push(args);
        await fs.writeTextFile(args[args.length - 1], "out");
        return { code: 0, stdout: "", stderr: "" };
      },
    };
    await processImportedMedia(store, runner, source);
    expect(proxyRuns(ffmpeg)).toHaveLength(1);
    expect(await store.exists(store.artifactPath(`proxies/${webOkName(source, answers)}`))).toBe(
      false,
    );
  });

  /** A fragmented H.264 in a project, approved by a marker named `marker`, and its copy already made if `copy`. */
  async function approvedBefore(marker: string, copy: boolean) {
    const source = "library/a.mp4";
    const fs = new MediaFs();
    await fs.writeTextFile(`C:/proj/${source}`, "media");
    fs.bytes.set(
      joinPath(`C:/proj/${source}`),
      fileBytes("src/test/__fixtures__/fragmented/h264.mp4"),
    );
    const store = new ProjectStoreAccess("C:/proj", fs);
    await fs.writeTextFile(store.artifactPath(`posters/${posterName(source)}`), "poster");
    await fs.writeTextFile(store.artifactPath(`proxies/${proxyKey(source)}.${marker}`), "");
    if (copy) await fs.writeTextFile(`C:/proj/${proxyRel(source)}`, "the 720p copy");
    const calls: string[] = [];
    const runner = {
      run: async (program: string, args: string[]) => {
        calls.push(program === "ffprobe" ? "probe" : args.includes("libx264") ? "copy" : "ffmpeg");
        if (program === "ffprobe") return { code: 0, stdout: probeOf("h264"), stderr: "" };
        await fs.writeTextFile(args[args.length - 1], "out");
        return { code: 0, stdout: "", stderr: "" };
      },
    };
    await processImportedMedia(store, runner, source);
    const marked = (name: string) => store.exists(store.artifactPath(`proxies/${name}`));
    return { calls, fs, store, source, marked };
  }

  // A marker of the previous rule (m2) could approve a fragmented file: #101, in staging, under a passing H.264 check;
  // 975141c7 under both checks passing. It approves nothing now. The file is looked at again and gets its copy, and a
  // copy already made is kept as it is.
  it.each([
    ["#101 (staging), the H.264 check passing", "r4.m2.h264-1.webok"],
    ["an earlier head of #104, both checks passing", "r4.m2.h264-1.hevc-1.webok"],
  ])(
    "a fragmented H.264 approved by %s is looked at again and gets its copy",
    async (_name, marker) => {
      const { calls, store, source, marked } = await approvedBefore(marker, false);
      expect(calls).toEqual(["probe", "copy"]);
      expect(await store.exists(`C:/proj/${proxyRel(source)}`)).toBe(true);
      expect(await marked(webNoName(source, answers))).toBe(true);
      expect(await marked(webOkName(source, answers))).toBe(false);
    },
  );

  it("...and where its copy was already made, that copy is kept as it is", async () => {
    const { calls, fs, source, marked } = await approvedBefore("r4.m2.h264-1.hevc-1.webok", true);
    expect(calls, "looked at again, and no copy made").toEqual(["probe"]);
    expect(await fs.readTextFile(`C:/proj/${proxyRel(source)}`)).toBe("the 720p copy");
    expect(await marked(webNoName(source, answers))).toBe(true);
  });
});

// A still the WebView has no decoder for is invisible everywhere — preview, source monitor,
// timeline thumbnail — while exporting perfectly well, because ffmpeg reads it and
// createImageBitmap does not.
describe("preview proxy — stills the browser cannot decode", () => {
  /** Runs the generator over an image and reports what ffmpeg was asked to write. */
  async function image(name: string) {
    const fs = new MediaFs();
    await fs.writeTextFile(`C:/proj/${name}`, "media");
    const store = new ProjectStoreAccess("C:/proj", fs);
    const written: string[] = [];
    const runner = {
      run: async (program: string, args: string[]) => {
        // A HEIF still is decoded by its owner (media/stillPicture.ts), which first asks ffprobe
        // which item is the picture. Answer as ffprobe does for a plain one: a single default stream.
        if (program === "ffprobe")
          return {
            code: 0,
            stdout: JSON.stringify({
              streams: [{ index: 0, id: "0x1", disposition: { default: 1 } }],
            }),
            stderr: "",
          };
        const out = args[args.length - 1];
        written.push(out);
        await fs.writeTextFile(out, "out");
        return { code: 0, stdout: "", stderr: "" };
      },
    };
    await processImportedMedia(store, runner, name);
    return written;
  }

  it("writes a PNG stand-in and a poster for a TIFF", async () => {
    const written = await image("library/scan.tiff");
    expect(written.some((p) => /proxies\/.*\.png$/.test(p))).toBe(true);
    expect(written.some((p) => /posters\/.*\.jpg$/.test(p))).toBe(true);
  });

  // A still's stand-in takes a moment: it raises the overlay flag (`onTranscode`) but it is not a copy of a video, so it must not ask for a "Preparing preview" row
  // (`onCopy`): a batch of 40 HEICs would flash 40 cards (found in review of UJ-091).
  it("a still's stand-in raises the overlay but is not a video copy", async () => {
    const calls: string[] = [];
    const fs = new MediaFs();
    await fs.writeTextFile("C:/proj/library/scan.tiff", "media");
    const store = new ProjectStoreAccess("C:/proj", fs);
    const runner = {
      run: async (_program: string, args: string[]) => {
        await fs.writeTextFile(args[args.length - 1], "out");
        return { code: 0, stdout: "", stderr: "" };
      },
    };
    await processImportedMedia(
      store,
      runner,
      "library/scan.tiff",
      () => calls.push("overlay"),
      undefined,
      { onCopy: () => calls.push("row") },
    );
    expect(calls).toEqual(["overlay"]);
  });

  it("...and for a HEIC", async () => {
    const written = await image("library/photo.heic");
    expect(written.some((p) => /proxies\/.*\.png$/.test(p))).toBe(true);
    expect(written.some((p) => /posters\/.*\.jpg$/.test(p))).toBe(true);
  });

  // An SVG is drawn, not decoded (art-daddy/backlog#338): its stand-in is the PNG the drawer made, the poster is cut
  // from that, and ffmpeg is never handed the SVG, which the macOS ffmpeg cannot read at all.
  it("an SVG: the drawn picture is its stand-in, its poster is cut from that, and ffmpeg never sees the SVG", async () => {
    class SvgFs extends ExportMemFs {
      async writeBytes(p: string, b: Uint8Array): Promise<void> {
        this.files.set(joinPath(p), `png of ${b.length} bytes`);
      }
    }
    const fs = new SvgFs();
    await fs.writeTextFile(
      "C:/proj/library/logo.svg",
      '<svg xmlns="http://www.w3.org/2000/svg" width="100" height="50"/>',
    );
    const store = new ProjectStoreAccess("C:/proj", fs);
    const calls: { program: string; args: string[] }[] = [];
    const runner = {
      run: async (program: string, args: string[]) => {
        calls.push({ program, args });
        await fs.writeTextFile(args[args.length - 1], "out");
        return { code: 0, stdout: "", stderr: "" };
      },
    };
    const drawn: string[] = [];
    setSvgDrawer(async (text) => {
      drawn.push(text);
      return { png: new Uint8Array(7), width: 1024, height: 512 };
    });
    try {
      expect(await processImportedMedia(store, runner, "library/logo.svg")).toBe(true);
    } finally {
      setSvgDrawer(null);
    }
    const stand = store.artifactPath(`proxies/${imageProxyName("library/logo.svg")}`);
    expect(fs.files.get(joinPath(stand))).toBe("png of 7 bytes");
    expect(drawn).toHaveLength(1);
    expect(calls.filter((c) => c.args.some((a) => /\.svg$/i.test(a)))).toEqual([]);
    const poster = calls.find((c) => /posters\/.*\.png$/.test(c.args[c.args.length - 1]));
    expect(poster?.args[poster.args.indexOf("-i") + 1]).toBe(stand);
  });

  // The failure direction: a PNG already draws, so generating a PNG OF a PNG is pure waste.
  it("does nothing for an image the browser already decodes", async () => {
    expect(await image("library/shot.png")).toEqual([]);
    expect(await image("library/shot.jpg")).toEqual([]);
    expect(await image("library/shot.webp")).toEqual([]);
  });
});

// Keep the fake honest: if probePath's shape changes, these tests must not keep passing.
it("the probe fixture matches what probePath actually returns", async () => {
  const { probePath } = await import("../tools/media");
  const runner = {
    run: vi.fn(async () => ({
      code: 0,
      stdout: JSON.stringify({
        format: { format_name: "matroska,webm", duration: "5" },
        streams: [{ codec_type: "video", codec_name: "h264", width: 16, height: 9 }],
      }),
      stderr: "",
    })),
  };
  const probe = await probePath(runner, "x.mp4");
  expect(probe.format).toBe("matroska,webm");
  expect((probe.video as { codec: string }).codec).toBe("h264");
});

/** One source that needs a preview copy; ffmpeg's `-progress` blocks are fed to whoever listens. */
async function copyRun(hooks?: Parameters<typeof processImportedMedia>[5]) {
  const fs = new MediaFs();
  await fs.writeTextFile("C:/proj/library/a.mp4", "media");
  const store = new ProjectStoreAccess("C:/proj", fs);
  const calls: { args: string[]; streamed: boolean }[] = [];
  const runner = {
    run: async (
      program: string,
      args: string[],
      _signal?: AbortSignal,
      _cwd?: string,
      onStdout?: (chunk: string) => void,
    ) => {
      if (program === "ffprobe")
        return {
          code: 0,
          stdout: JSON.stringify({
            format: { format_name: "matroska,webm", duration: "5" },
            streams: [{ codec_type: "video", codec_name: "hevc", width: 3840, height: 2160 }],
          }),
          stderr: "",
        };
      calls.push({ args, streamed: onStdout !== undefined });
      if (args.includes("libx264")) {
        // A block split in the middle of a line, as the app's stream delivers them.
        onStdout?.("frame=60\nfps=30\nout_time_us=250");
        onStdout?.("0000\nspeed=2.5x\nprogress=continue\n");
        onStdout?.("frame=120\nfps=30\nout_time_us=5000000\nspeed=2.4x\nprogress=end\n");
      }
      await fs.writeTextFile(args[args.length - 1], "out");
      return { code: 0, stdout: "", stderr: "" };
    },
  };
  await processImportedMedia(store, runner, "library/a.mp4", undefined, undefined, hooks);
  return calls;
}

describe("the preview copy says how far it is", () => {
  it("hands over each block ffmpeg reports, with the source's own length, even split mid-line", async () => {
    const seen: unknown[] = [];
    await copyRun({ onProgress: (p) => seen.push(p) });
    expect(seen).toEqual([
      { outMs: 2500, totalMs: 5000, speed: 2.5, done: false },
      { outMs: 5000, totalMs: 5000, speed: 2.4, done: true },
    ]);
  });

  it("asks ffmpeg for its progress report on the copy only, never on the poster", async () => {
    const calls = await copyRun({ onProgress: () => undefined });
    const copy = calls.find((c) => c.args.includes("libx264"))!;
    const poster = calls.find((c) => !c.args.includes("libx264"))!;
    expect(copy.args.join(" ")).toContain("-nostats -progress pipe:1");
    expect(copy.streamed).toBe(true);
    expect(poster.args).not.toContain("-progress");
    expect(poster.streamed).toBe(false);
  });

  it("without a listener the command is exactly what it always was, and with one it only gains the three words, right after -loglevel error", async () => {
    const watched = (await copyRun({ onProgress: () => undefined })).find((c) =>
      c.args.includes("libx264"),
    )!;
    const plain = (await copyRun()).find((c) => c.args.includes("libx264"))!;
    expect(plain.streamed).toBe(false);
    // The literal command (the last word is the temp file, whose name differs by run).
    const COPY = [
      "-i",
      "C:/proj/library/a.mp4",
      "-vf",
      "scale=-2:'max(2,trunc(min(720,ih)/2)*2)'",
      "-c:v",
      "libx264",
      "-profile:v",
      "baseline",
      "-preset",
      "veryfast",
      "-crf",
      "24",
      "-pix_fmt",
      "yuv420p",
      "-g",
      "15",
      "-c:a",
      "aac",
      "-b:a",
      "128k",
      "-movflags",
      "+faststart",
    ];
    expect(plain.args.slice(0, -1)).toEqual(["-y", "-hide_banner", "-loglevel", "error", ...COPY]);
    expect(watched.args.slice(0, -1)).toEqual([
      "-y",
      "-hide_banner",
      "-loglevel",
      "error",
      "-nostats",
      "-progress",
      "pipe:1",
      ...COPY,
    ]);
  });

  // Attaching a listener must not change how a build ends: a copy that fails still fails (and says so), leaves no partial file, and never throws.
  it("a copy that fails with a listener attached fails exactly as without one", async () => {
    for (const listener of [true, false]) {
      const fs = new ExportMemFs(); // can rename and remove, so the copy is written to a temp file first, as on disk
      await fs.writeTextFile("C:/proj/library/a.mp4", "media");
      const store = new ProjectStoreAccess("C:/proj", fs);
      const seen: unknown[] = [];
      const runner = {
        run: async (
          program: string,
          args: string[],
          _signal?: AbortSignal,
          _cwd?: string,
          onStdout?: (chunk: string) => void,
        ) => {
          if (program === "ffprobe")
            return {
              code: 0,
              stdout: JSON.stringify({
                format: { format_name: "matroska,webm", duration: "5" },
                streams: [{ codec_type: "video", codec_name: "hevc", width: 3840, height: 2160 }],
              }),
              stderr: "",
            };
          if (args.includes("libx264")) {
            await fs.writeTextFile(args[args.length - 1], "half a file"); // the temp output ffmpeg had started
            onStdout?.("frame=60\nfps=30\nout_time_us=2000000\nspeed=2x\nprogress=continue\n");
            return { code: 1, stdout: "", stderr: "boom" };
          }
          await fs.writeTextFile(args[args.length - 1], "out");
          return { code: 0, stdout: "", stderr: "" };
        },
      };
      vi.mocked(recordMedia).mockClear();
      const changed = await processImportedMedia(
        store,
        runner,
        "library/a.mp4",
        undefined,
        undefined,
        listener ? { onProgress: (p) => seen.push(p) } : undefined,
      );
      expect(changed, "the poster was still made").toBe(true);
      // The marker that a copy is needed stays (the preview waits for the copy rather than trying the original).
      expect(
        [...fs.files.keys()].filter((p) => /\/proxies\/[^/]*\.mp4$/.test(p)),
        "no copy, and no half-written one, is left behind",
      ).toEqual([]);
      expect(vi.mocked(recordMedia).mock.calls.at(-1)![0]).toMatchObject({ proxy: "failed" });
      expect(seen).toHaveLength(listener ? 1 : 0);
    }
  });
});

// Posters are produced in the background, after the clip or library tile is already drawn.
// Without an announcement the thumbnail resolves once, finds nothing, and keeps its
// placeholder for the whole session — observed on a real project with the poster sitting on
// disk beside it, 2m32s after the asset appeared.
describe("telling the UI that derived media arrived", () => {
  it("announces the poster BEFORE a long preview copy starts, and the copy when it lands", async () => {
    // Once, at the end of the job, kept a finished picture off the screen for as long as the copy took
    // (the poster was on disk 6 s after the drop and was shown 162 s later). Two announcements, in this order.
    // Each names the film, by its file and by the library ids the caller knows: a view looks again only for its own.
    const log: string[] = [];
    const off = onMediaDerived((news) => log.push(`announce ${news.source} ${news.refs}`));
    try {
      const fs = new MediaFs();
      await fs.writeTextFile("C:/proj/library/a.mp4", "media");
      const store = new ProjectStoreAccess("C:/proj", fs);
      const runner = {
        run: async (program: string, args: string[]) => {
          if (program === "ffprobe")
            return {
              code: 0,
              stdout: JSON.stringify({
                format: { format_name: "matroska,webm", duration: "5" },
                streams: [{ codec_type: "video", codec_name: "hevc", width: 3840, height: 2160 }],
              }),
              stderr: "",
            };
          log.push(args.includes("libx264") ? "copy" : "poster");
          await fs.writeTextFile(args[args.length - 1], "out");
          return { code: 0, stdout: "", stderr: "" };
        },
      };
      await processImportedMedia(store, runner, "library/a.mp4", undefined, undefined, {
        refs: () => ["media_a"],
      });
    } finally {
      off();
    }
    const announced = "announce library/a.mp4 media_a";
    expect(log).toEqual(["poster", announced, "copy", announced]);
  });

  it("calls the caller's hook at the same moment, so what is on screen refreshes before the copy", async () => {
    const log: string[] = [];
    const fs = new MediaFs();
    await fs.writeTextFile("C:/proj/library/a.mp4", "media");
    const store = new ProjectStoreAccess("C:/proj", fs);
    const runner = {
      run: async (program: string, args: string[]) => {
        if (program === "ffprobe")
          return {
            code: 0,
            stdout: JSON.stringify({
              format: { format_name: "matroska,webm", duration: "5" },
              streams: [{ codec_type: "video", codec_name: "hevc", width: 3840, height: 2160 }],
            }),
            stderr: "",
          };
        log.push(args.includes("libx264") ? "copy" : "poster");
        await fs.writeTextFile(args[args.length - 1], "out");
        return { code: 0, stdout: "", stderr: "" };
      },
    };
    await processImportedMedia(
      store,
      runner,
      "library/a.mp4",
      () => log.push("overlay"),
      undefined,
      {
        onArtifacts: () => log.push("artifacts"),
        onCopy: () => log.push("row"),
      },
    );
    expect(log).toEqual(["poster", "artifacts", "overlay", "row", "copy"]);
  });

  it("a video that needs no copy keeps its single announcement at the end", async () => {
    let fired = 0;
    const off = onMediaDerived(() => (fired += 1));
    try {
      await run({ codec: "h264", format: "mov,mp4,m4a,3gp,3g2,mj2" });
    } finally {
      off();
    }
    expect(fired).toBe(1);
  });

  it("announces when eligibility arrives without a video proxy", async () => {
    vi.mocked(highH264DecodesCorrectly).mockResolvedValue(false);
    let fired = 0;
    const off = onMediaDerived(() => (fired += 1));
    try {
      const source = "library/audio.mp4";
      const fs = new MediaFs();
      await fs.writeTextFile(`C:/proj/${source}`, "audio");
      const store = new ProjectStoreAccess("C:/proj", fs);
      await fs.writeTextFile(store.artifactPath(`posters/${posterName(source)}`), "poster");
      const runner = {
        run: async () => ({
          code: 0,
          stdout: JSON.stringify({
            format: { format_name: "mov,mp4" },
            streams: [
              { codec_type: "audio", codec_name: "aac", sample_rate: "48000", channels: 1 },
            ],
          }),
          stderr: "",
        }),
      };
      await processImportedMedia(store, runner, source);
      expect(
        await store.exists(
          store.artifactPath(`proxies/${webOkName(source, { h264: false, hevc: false })}`),
        ),
      ).toBe(true);
    } finally {
      off();
    }
    expect(fired).toBe(1);
  });

  // The other direction, and the one that keeps this honest: announcing unconditionally would
  // make every already-resolved thumbnail re-look on every pass over an untouched library.
  it("stays quiet when everything was already derived", async () => {
    const fs = new MediaFs();
    const source = "library/a.mp4";
    await fs.writeTextFile(`C:/proj/${source}`, "media");
    const store = new ProjectStoreAccess("C:/proj", fs);
    await fs.writeTextFile(await store.prepareArtifact(`posters/${posterName(source)}`), "p");
    await fs.writeTextFile(
      await store.prepareArtifact(`proxies/${webOkName(source, { h264: true, hevc: false })}`),
      "",
    );

    let fired = 0;
    const off = onMediaDerived(() => (fired += 1));
    try {
      const changed = await processImportedMedia(
        store,
        { run: async () => ({ code: 0, stdout: "", stderr: "" }) },
        source,
      );
      expect(changed).toBe(false);
    } finally {
      off();
    }
    expect(fired).toBe(0);
  });
});
