// Fix 4 of the faster exports (art-daddy/backlog#474) on real pictures: where a span of an export is one opaque layer that fills the canvas
// with nothing over it, the export now makes that span from the clip's own picture and joins the spans end to end, instead of laying every
// clip over a black picture. The picture is the risk, so every case here renders one timeline twice with the shipped ffmpeg, through the
// same builder with the same lean render paths: once as before (no source answers for fix 4, so every frame is drawn over the black
// picture) and once with what the app's own reader says about each source (sourceFacts.ts, through `opaqueSources`), and compares every
// frame handed to the encoder: its pixels (MD5 of the raw picture), its time and its length. One pixel, one frame or one timestamp off fails.
// Each case also says which spans became the clip's own picture, so a builder that quietly stopped joining fails too.
// The boundaries walked: cuts under music, a branded export (the watermark over the spans, the end card after the video's last frame), a cut
// into a crossfade, a gap, a still, clips that do not fill the frame (contain with bars, cover, stretch), frame rates converted at a cut, a
// fade, a caption over a clip, a picture in picture, a dip, a blend, a full-range clip before a 10-bit one under a caption, a graded clip
// with an effect (drawn as before) cut to a plain one, a source that runs out before its slot, spans of one frame, a picture with
// see-through areas, a section export through the clip's own span, and a streamed export part by part; and every fit with every grade knob
// and every effect; and one-pass exports of sources that say what their colours are, encoded for real: the same bytes.
//   npx vitest run --config vitest.smoke.config.ts src/timeline/joinSpans.smoke.e2e.ts
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { promises as fsp } from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { shippedSidecar, shippedSidecarPath } from "../test/sidecars";
import { nodeRunner } from "../tools/__e2e";
import type { ExportOptions } from "./exportOptions";
import type { LeanOptions } from "./leanOptions";
import type { Timeline } from "./model";
import { buildRenderCommand, opaqueSources, type RenderPlan } from "./render";

type Any = any; // eslint-disable-line @typescript-eslint/no-explicit-any

const FF = shippedSidecar("ffmpeg") ?? shippedSidecarPath("ffmpeg");
const DIR = path.join(os.tmpdir(), `artdaddy-join-spans-${Date.now()}`);
const W = 320;
const H = 180;
const FPS = 30;
/** The six lean render paths on, as a whole-timeline export builds with them. */
const ON: LeanOptions = {
  zoom: true,
  fades: true,
  dip: true,
  stills: true,
  grade: true,
  decoders: true,
};

function run(args: string[], cwd = DIR): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(FF, ["-hide_banner", "-nostdin", "-loglevel", "error", ...args], {
      cwd,
      windowsHide: true,
    });
    let err = "";
    child.stderr.on("data", (d) => (err += String(d)));
    child.on("error", reject);
    child.on("close", (code) =>
      code === 0 ? resolve(err) : reject(new Error(`ffmpeg ${code}: ${err.slice(-2000)}`)),
    );
  });
}

const SRC: Record<string, string> = {};
const make: Record<string, { file: string; args: string[] }> = {
  a: {
    file: "a.mp4",
    args: [
      "-f",
      "lavfi",
      "-i",
      `testsrc2=s=${W}x${H}:r=30:d=4`,
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      "-color_range",
      "tv",
      "-g",
      "15",
    ],
  },
  b: {
    file: "b.mp4",
    args: [
      "-f",
      "lavfi",
      "-i",
      `testsrc2=s=${W}x${H}:r=30:d=4,hue=h=120`,
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      "-g",
      "15",
    ],
  },
  c4x3: {
    file: "c4x3.mp4",
    args: [
      "-f",
      "lavfi",
      "-i",
      "testsrc2=s=240x180:r=24:d=4,hue=h=200",
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      "-g",
      "12",
    ],
  },
  v60: {
    file: "v60.mp4",
    args: [
      "-f",
      "lavfi",
      "-i",
      "testsrc2=s=180x320:r=60:d=4,hue=h=300",
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv444p",
      "-g",
      "30",
    ],
  },
  full: {
    file: "full.mp4",
    args: [
      "-f",
      "lavfi",
      "-i",
      `testsrc2=s=${W}x${H}:r=30:d=4,hue=h=60`,
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuvj420p",
      "-g",
      "15",
    ],
  },
  deep: {
    file: "deep.mp4",
    args: [
      "-f",
      "lavfi",
      "-i",
      "testsrc2=s=400x224:r=25:d=4,hue=h=240",
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p10le",
      "-g",
      "15",
    ],
  },
  short: {
    file: "short.mp4",
    args: [
      "-f",
      "lavfi",
      "-i",
      `testsrc2=s=${W}x${H}:r=30:d=1,hue=h=30`,
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      "-g",
      "15",
    ],
  },
  still: {
    file: "still.jpg",
    args: [
      "-f",
      "lavfi",
      "-i",
      "testsrc2=s=400x300:r=1:d=1,hue=h=90",
      "-frames:v",
      "1",
      "-pix_fmt",
      "yuvj420p",
      "-q:v",
      "3",
    ],
  },
  tone: {
    file: "tone.m4a",
    args: [
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:sample_rate=48000:duration=4",
      "-c:a",
      "aac",
      "-b:a",
      "128k",
    ],
  },
  alpha: {
    file: "alpha.png",
    args: [
      "-f",
      "lavfi",
      "-i",
      `testsrc2=s=${W}x${H}:r=1:d=1,format=rgba,geq=r='r(X,Y)':g='g(X,Y)':b='b(X,Y)':a='if(lt(X,160),255,64)'`,
      "-frames:v",
      "1",
      "-pix_fmt",
      "rgba",
    ],
  },
  /** The brand assets' shapes (branding.ts): a full frame, see-through but for the bug, and a short end card. */
  mark: {
    file: "mark.png",
    args: [
      "-f",
      "lavfi",
      "-i",
      `color=c=black@0:s=${W}x${H}:d=1,format=rgba,drawbox=x=${W - 70}:y=10:w=60:h=20:color=white@0.8:t=fill:replace=1`,
      "-frames:v",
      "1",
      "-pix_fmt",
      "rgba",
    ],
  },
  card: {
    file: "card.mp4",
    args: [
      "-f",
      "lavfi",
      "-i",
      `testsrc2=s=${W}x${H}:r=30:d=1,hue=h=210`,
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      "-g",
      "15",
    ],
  },
  /** Sources whose file says what its colours are (a phone's or a camera's does; the generated ones above say nothing). The tags ride
   *  on the frames (setparams): this ffmpeg's encoder takes them from the first frame, not from -color_primaries and -color_trc. */
  hd709: {
    file: "hd709.mp4",
    args: [
      "-f",
      "lavfi",
      "-i",
      `testsrc2=s=${W}x${H}:r=30:d=4,hue=h=150,setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv`,
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      "-g",
      "15",
    ],
  },
  sd601: {
    file: "sd601.mp4",
    args: [
      "-f",
      "lavfi",
      "-i",
      `testsrc2=s=${W}x${H}:r=30:d=4,hue=h=330,setparams=color_primaries=smpte170m:color_trc=smpte170m:colorspace=smpte170m`,
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      "-g",
      "15",
    ],
  },
  hlg: {
    file: "hlg.mp4",
    args: [
      "-f",
      "lavfi",
      "-i",
      `testsrc2=s=${W}x${H}:r=30:d=4,hue=h=270,setparams=color_primaries=bt2020:color_trc=arib-std-b67:colorspace=bt2020nc`,
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p10le",
      "-g",
      "15",
    ],
  },
};

// Making the sources and reading them runs ffmpeg a dozen times: on a busy two-core runner that is more than the config's 30 s for a hook.
const HOOK_MS = 180_000;

beforeAll(async () => {
  await fsp.mkdir(path.join(DIR, "fonts"), { recursive: true });
  for (const [name, { file, args }] of Object.entries(make)) {
    SRC[name] = path.join(DIR, file);
    await run(["-y", ...args, SRC[name]]);
  }
  for (const font of await fsp.readdir(path.resolve("src-tauri/resources/fonts")))
    await fsp.copyFile(
      path.resolve("src-tauri/resources/fonts", font),
      path.join(DIR, "fonts", font),
    );
}, HOOK_MS);
afterAll(async () => {
  await fsp.rm(DIR, { recursive: true, force: true }).catch(() => undefined);
});

const canvas = { width: W, height: H, fps: FPS };
const video = (id: string, z: number, clips: Any[]) => ({ id, kind: "video", z, clips });
const clip = (src: string, from: number, to: number, extra: Any = {}): Any => ({
  media_ref: SRC[src],
  source_in: 0,
  source_out: to - from,
  timeline_in: from,
  timeline_out: to,
  ...extra,
});
const still = (src: string, from: number, to: number, extra: Any = {}): Any => ({
  media_ref: SRC[src],
  kind: "image",
  timeline_in: from,
  timeline_out: to,
  ...extra,
});
const caption = (text: string, from: number, to: number) => ({
  id: "cap",
  kind: "text",
  z: 9,
  clips: [
    {
      kind: "text",
      text,
      timeline_in: from,
      timeline_out: to,
      style: { size: 28, color: "#ffffff" },
    },
  ],
});
const tl = (...tracks: Any[]): Timeline => ({ canvas, tracks }) as Timeline;

/** What the app's own reader says about every source (sourceFacts.ts, through `opaqueSources`), as the export's boundary asks it. */
let OPAQUE: Map<string, boolean>;
beforeAll(async () => {
  const pictures = Object.entries(SRC).filter(([name]) => name !== "tone");
  OPAQUE = await opaqueSources(
    nodeRunner,
    pictures.map(([, file]) => file),
    undefined,
    60_000,
  );
  expect(OPAQUE.size, "every source was read").toBe(pictures.length);
  expect(OPAQUE.get(SRC.alpha), "the picture with see-through areas is known for one").toBe(false);
  expect(OPAQUE.get(SRC.a)).toBe(true);
}, HOOK_MS);

/** Every frame a command hands its encoder: the raw picture's MD5, its time and its length (framemd5), from the command as built with
 *  only the encoder swapped for the raw picture (and the sound for raw samples) and the container for the frame list. `withSound` keeps the
 *  sound's frames in the list too. */
async function frames(
  args: readonly string[],
  files: RenderPlan["assFiles"],
  tag: string,
  withSound = false,
): Promise<string[]> {
  for (const file of files) await fsp.writeFile(path.join(DIR, file.name), file.content);
  const a = [...args];
  const codec = a.indexOf("-c:v");
  a.splice(codec, 2, "-c:v", "rawvideo");
  for (const flag of ["-crf", "-preset", "-slices"]) {
    const at = a.indexOf(flag, codec);
    if (at >= 0) a.splice(at, 2);
  }
  const sound = a.indexOf("-c:a");
  if (sound >= 0) a.splice(sound, 2, "-c:a", "pcm_s16le");
  a.pop();
  const container = a.lastIndexOf("-f");
  if (container > codec) a.splice(container, 2);
  const out = path.join(DIR, `${tag}.framemd5`);
  await run(["-y", ...a, "-f", "framemd5", out]);
  return (await fsp.readFile(out, "utf8"))
    .split(/\r?\n/)
    .filter((line) => (withSound ? /^[01],/ : /^0,/).test(line))
    .map((line) => line.replace(/\s+/g, ""));
}

/** The same timeline built as before and with fix 4's answers: the plans, and which spans the second one joined. */
function plans(t: Timeline, options: ExportOptions = {}) {
  const before = buildRenderCommand(t, path.join(DIR, "before.mp4"), {
    ...options,
    lean: { ...ON },
  });
  const joined = buildRenderCommand(t, path.join(DIR, "joined.mp4"), {
    ...options,
    lean: { ...ON, opaque: OPAQUE },
  });
  return { before, joined };
}

/** The labels of the graph's own spans of a clip: one per chain that cuts a stream with `trim=start_pts` and ends in a `[seg]` (whatever it
 *  does in between, so a test that breaks the middle still finds the span and compares its frames). */
const ownSpans = (graph: string): string[] =>
  [...graph.matchAll(/\]trim=start_pts=(\d+):end_pts=(\d+),[^;]*\[seg\d+\]/g)].map(
    (m) => `${m[1]}-${m[2]}`,
  );

/** The layers a graph pins as only ever their own picture (`[vI]format=yuv420p`; a layer also drawn somewhere is pinned to yuva420p, one only
 *  drawn is not pinned), the layers whose source a branch also reads from the decoder, and how many pictures the graph's one gather of those
 *  branches asks for (render.ts `picturesAskedFirst`, `firstPictureLines`). */
const firstPictures = (graph: string) => ({
  ownOnly: [...graph.matchAll(/\[v(\d+)\]format=yuv420p[,[]/g)].map((m) => Number(m[1])),
  asked: [...graph.matchAll(/\[\d+:v\]split=2\[jin(\d+)\]\[jpf\1\];\[jin\1\]/g)].map((m) =>
    Number(m[1]),
  ),
  gathered: Number(/hstack=inputs=(\d+),nullsink/.exec(graph)?.[1] ?? 0),
});

/** A joined graph asks every layer that is only ever its own picture for its first picture at the start, all in one request, when it has two
 *  or more such layers, as the overlays of the black picture asked theirs: concat asks only the span it is on, so without it each cut waited
 *  for its source to decode from the key frame before the cut, one source after the other (the producers of 40 half-second cuts took 1.47
 *  times as long, 8 Dec 2026). It never asks a layer drawn in a span: that picture would start the span's overlays, which would compose the
 *  whole span at the start and hold it (all layers of a one-pass export with four crossfades asked: 3,685 MiB against 726). */
function expectAsksFirst(graph: string): void {
  const { ownOnly, asked, gathered } = firstPictures(graph);
  const want = ownOnly.length > 1 ? ownOnly : [];
  expect(
    { asked, gathered },
    "the layers that are only their own picture are asked for their first picture together, and no other",
  ).toEqual({ asked: want, gathered: want.length });
}

interface Case {
  name: string;
  timeline: () => Timeline;
  options?: ExportOptions;
  /** The spans (project frames, `from-to`) that must be a clip's own picture; [] when nothing may be joined. */
  own: string[];
  frames: number;
  /** Compare the sound's frames too. */
  sound?: true;
}

const CASES: Case[] = [
  {
    name: "plain cuts, the shape fix 4 is for",
    timeline: () =>
      tl(video("v", 0, [clip("a", 0, 1.5), clip("b", 1.5, 3, { source_in: 0.5, source_out: 2 })])),
    own: ["0-45", "45-90"],
    frames: 90,
  },
  {
    name: "cuts under music: the sound is the same too",
    timeline: () =>
      tl(video("v", 0, [clip("a", 0, 1.5), clip("b", 1.5, 3)]), {
        id: "m",
        kind: "audio",
        z: 0,
        clips: [
          {
            kind: "audio",
            media_ref: SRC.tone,
            source_in: 0,
            source_out: 3,
            timeline_in: 0,
            timeline_out: 3,
          },
        ],
      }),
    own: ["0-45", "45-90"],
    frames: 90,
    sound: true,
  },
  {
    name: "a branded export: the watermark over the joined spans, then the end card after the video's last frame (art-daddy/backlog#484)",
    timeline: () => tl(video("v", 0, [clip("a", 0, 1.5), clip("b", 1.5, 3)])),
    get options(): ExportOptions {
      return { branding: { watermark: SRC.mark, endcard: SRC.card, endcardDuration: 1 } };
    },
    own: ["0-45", "45-90"],
    frames: 120,
  },
  {
    name: "a cut into a crossfade and out of it",
    timeline: () =>
      tl(
        video("v", 0, [
          clip("a", 0, 2),
          clip("b", 2, 3, { transition_in: { kind: "crossfade", duration: 0.5 } }),
          clip("a", 3, 4, { source_in: 1, source_out: 2 }),
        ]),
      ),
    own: ["0-53", "90-120"],
    frames: 120,
  },
  {
    name: "a gap between two clips",
    timeline: () => tl(video("v", 0, [clip("a", 0, 1), clip("b", 1.5, 2.5)])),
    own: ["0-30", "45-75"],
    frames: 75,
  },
  {
    name: "a still picture, then a clip",
    timeline: () => tl(video("v", 0, [still("still", 0, 1), clip("a", 1, 2)])),
    own: ["0-30", "30-60"],
    frames: 60,
  },
  {
    name: "clips that do not fill the frame: contain with bars, cover, stretch",
    timeline: () =>
      tl(
        video("v", 0, [
          clip("c4x3", 0, 1),
          clip("v60", 1, 2),
          clip("v60", 2, 3, { fit: "cover", source_in: 1, source_out: 2 }),
          clip("c4x3", 3, 4, { fit: "stretch", source_in: 1, source_out: 2 }),
          clip("deep", 4, 5, { fit: "contain" }),
        ]),
      ),
    own: ["0-30", "30-60", "60-90", "90-120", "120-150"],
    frames: 150,
  },
  {
    name: "frame rates converted at a cut: 24 and 60 frames a second on a 30 canvas",
    timeline: () =>
      tl(video("v", 0, [clip("c4x3", 0, 1.1), clip("a", 1.1, 2), clip("v60", 2, 2.9)])),
    own: ["0-33", "33-60", "60-87"],
    frames: 87,
  },
  {
    name: "a fade out, then a clip by itself",
    timeline: () => tl(video("v", 0, [clip("a", 0, 1.5, { fade: { out: 9 } }), clip("b", 1.5, 3)])),
    own: ["45-90"],
    frames: 90,
  },
  {
    name: "a caption over the middle of a clip",
    timeline: () => tl(video("v", 0, [clip("a", 0, 3)]), caption("Over the clip", 1, 2)),
    own: ["0-28", "62-90"],
    frames: 90,
  },
  {
    name: "a picture in picture over the middle of a clip",
    timeline: () =>
      tl(
        video("v", 0, [clip("a", 0, 3)]),
        video("pip", 1, [
          clip("b", 1, 2, { transform: { position: { x: 0.7, y: 0.3 }, scale: 0.4 } }),
        ]),
      ),
    own: ["0-30", "60-90"],
    frames: 90,
  },
  {
    name: "a dip to black between two clips",
    timeline: () =>
      tl(
        video("v", 0, [
          clip("a", 0, 2),
          clip("b", 2, 4, { transition_in: { kind: "dip-to-black", duration: 0.6 } }),
        ]),
      ),
    own: ["0-51"],
    frames: 120,
  },
  {
    name: "a clip blended over another",
    timeline: () =>
      tl(video("v", 0, [clip("a", 0, 3)]), video("top", 1, [clip("b", 1, 2, { blend: "screen" })])),
    own: ["0-30", "60-90"],
    frames: 90,
  },
  {
    name: "a full-range clip under a caption before a 10-bit clip: the colour range is settled as before",
    timeline: () =>
      tl(video("v", 0, [clip("full", 0, 2), clip("deep", 2, 3)]), caption("Range", 0.5, 1)),
    own: ["0-13", "32-60", "60-90"],
    frames: 90,
  },
  {
    name: "a full-range clip cut to a 4:4:4 clip of another shape: each is its own picture, the range as before",
    timeline: () => tl(video("v", 0, [clip("full", 0, 1), clip("v60", 1, 2)])),
    own: ["0-30", "30-60"],
    frames: 60,
  },
  {
    name: "a graded clip with an effect is drawn over the black picture as before, and the clip after it is its own picture",
    timeline: () =>
      tl(
        video("v", 0, [
          clip("a", 0, 1, {
            color: { saturation: 1.3, temperature: 5000 },
            effects: [{ type: "clarity", params: { clarity: 0.4, dehaze: 0.2 } }],
          }),
          clip("b", 1, 2),
        ]),
      ),
    own: ["30-60"],
    frames: 60,
  },
  {
    name: "a source that runs out a second before its slot ends",
    timeline: () => tl(video("v", 0, [clip("short", 0, 2), clip("a", 2, 3)])),
    own: ["0-60", "60-90"],
    frames: 90,
  },
  {
    name: "spans of one frame",
    timeline: () =>
      tl(
        video("v", 0, [
          clip("a", 0, 1 / 30),
          clip("b", 1 / 30, 2 / 30),
          clip("v60", 2 / 30, 3 / 30),
          clip("a", 3 / 30, 1, { source_in: 1, source_out: 1.9 }),
        ]),
      ),
    own: ["0-1", "1-2", "2-3", "3-30"],
    frames: 30,
  },
  {
    name: "a picture with see-through areas stays over the black picture",
    timeline: () => tl(video("v", 0, [still("alpha", 0, 1), clip("a", 1, 2)])),
    own: ["30-60"],
    frames: 60,
  },
  {
    name: "a section export through the clip's own spans",
    timeline: () =>
      tl(
        video("v", 0, [
          clip("a", 0, 2),
          clip("b", 2, 4, { transition_in: { kind: "crossfade", duration: 0.5 } }),
        ]),
      ),
    options: { range: { from: 20, to: 100 } },
    own: ["20-53"],
    frames: 80,
  },
];

describe("fix 4: a span joined as the clip's own picture is the picture drawn over the black one", () => {
  for (const c of CASES)
    it(c.name, async () => {
      const { before, joined } = plans(c.timeline(), c.options);
      expect(before.filterComplex, "the plan as before draws every frame").not.toContain(
        "[joined]",
      );
      expect(
        ownSpans(joined.filterComplex),
        "the spans that became the clip's own picture",
      ).toEqual(c.own);
      if (c.own.length > 0) expectAsksFirst(joined.filterComplex);
      // The record a failure is retried by: joined, so Try again builds 0.27.0's recipe (exportQueue.ts startsPlain).
      expect(joined.lean?.joined ?? false, "the plan's record says it joined spans").toBe(
        c.own.length > 0,
      );
      expect(before.lean?.joined).toBeUndefined();
      const tag = c.name.replace(/[^a-z0-9]+/gi, "-").slice(0, 40);
      const was = await frames(before.args, before.assFiles, `${tag}-before`, c.sound);
      const now = await frames(joined.args, joined.assFiles, `${tag}-joined`, c.sound);
      expect(was.filter((line) => line.startsWith("0,"))).toHaveLength(c.frames);
      if (c.sound)
        expect(
          was.some((line) => line.startsWith("1,")),
          "the sound is in the list",
        ).toBe(true);
      expect(now, "every frame's picture, time and length").toEqual(was);
    });

  it("a streamed export: every part's intermediate is the same frames", async () => {
    const t = tl(
      video("v", 0, [
        clip("a", 0, 2),
        clip("b", 2, 3, { transition_in: { kind: "crossfade", duration: 0.5 } }),
        clip("short", 3, 4),
      ]),
    );
    const { before, joined } = plans(t, { engine: "partition-pipes-v1" });
    expect(joined.steps?.length).toBeGreaterThan(0);
    expect(joined.steps!.length).toBe(before.steps!.length);
    const staged = (plan: RenderPlan, name: string) =>
      plan.assFiles.find((file) => file.name === name)?.content ?? "";
    expect(staged(joined, "part0_graph.ffgraph")).toContain("[joined]");
    for (const file of joined.assFiles)
      if (file.name.endsWith("_graph.ffgraph") && file.content.includes("[joined]"))
        expectAsksFirst(file.content);
    expect(joined.lean?.joined, "the merged record of the parts says a part joined spans").toBe(
      true,
    );
    for (const [k, step] of joined.steps!.entries()) {
      const was = await frames(before.steps![k].args, before.assFiles, `part${k}-before`);
      const now = await frames(step.args, joined.assFiles, `part${k}-joined`);
      expect(now.length).toBeGreaterThan(0);
      expect(now, `part ${k}`).toEqual(was);
    }
  });
});

// What a file says about its colours (primaries, transfer, matrix, range) comes from the frames the encoder gets, the first one's above all:
// the black picture's frames say nothing about primaries and transfer, a clip's own frames say what its source says. So the walk above,
// which compares the pictures, cannot see it: a joined one-pass export of a source tagged BT.709 said bt709 primaries and transfer where
// the drawn export said unknown (the real-app pairs of 9 Dec, the same pixels in a file 19 bytes longer). Here one-pass exports of sources
// that say what their colours are, and of one that says nothing, are encoded for real with the app's own encoder settings, before and
// joined, and the two files must be the same bytes.
describe("fix 4: a one-pass export's file is the same bytes as before, whatever its sources say about their colours", () => {
  const sha = async (file: string) =>
    createHash("sha256")
      .update(await fsp.readFile(file))
      .digest("hex");
  /** The video stream's line of ffmpeg's report on a file: its format, range, matrix, primaries and transfer. */
  const streamLine = (file: string): Promise<string> =>
    new Promise((resolve) => {
      const child = spawn(FF, ["-hide_banner", "-i", file], { windowsHide: true });
      let err = "";
      child.stderr.on("data", (d) => (err += String(d)));
      child.on("close", () => resolve(/Stream #0:0[^\n]*Video:[^\n]*/.exec(err)?.[0] ?? err));
    });
  const COLOURS: [string, () => Timeline][] = [
    [
      "a source tagged BT.709 first, then one that says nothing",
      () => tl(video("v", 0, [clip("hd709", 0, 1), clip("a", 1, 2)])),
    ],
    [
      "a source that says nothing first, then one tagged BT.709",
      () => tl(video("v", 0, [clip("a", 0, 1), clip("hd709", 1, 2)])),
    ],
    [
      "a source tagged BT.601 (SMPTE 170M)",
      () => tl(video("v", 0, [clip("sd601", 0, 1), clip("b", 1, 2)])),
    ],
    [
      "a 10-bit HLG source tagged BT.2020",
      () => tl(video("v", 0, [clip("hlg", 0, 1), clip("hd709", 1, 2)])),
    ],
    [
      "a full-range source, then one tagged BT.709",
      () => tl(video("v", 0, [clip("full", 0, 1), clip("hd709", 1, 2)])),
    ],
  ];
  for (const [name, timeline] of COLOURS)
    it(name, async () => {
      const { before, joined } = plans(timeline());
      expect(joined.filterComplex, "the export joins spans").toContain("[joined]");
      expect(joined.steps ?? [], "one pass: the graph's frames go straight to the encoder").toEqual(
        [],
      );
      const out: string[] = [];
      for (const plan of [before, joined]) {
        for (const file of plan.assFiles)
          await fsp.writeFile(path.join(DIR, file.name), file.content);
        await run([...plan.args]);
        out.push(plan.args[plan.args.length - 1]);
      }
      const [was, now] = await Promise.all(out.map(sha));
      const lines = now === was ? [] : await Promise.all(out.map(streamLine));
      expect(now, `the joined file's bytes (before: ${lines[0]}; joined: ${lines[1]})`).toBe(was);
    });
});

// Whether a clip is its own picture depends on what its chain does after the fit: a contain fit pads the picture with see-through black,
// which the overlay shows as the black below and a joined span would show as whatever the chain left there, and a filter after the pad can
// change that area, spread the see-through edge or (grain) roughen the see-through plane itself; a grade can also move the formats ffmpeg
// picks inside the chain. So every fit (bars, an exact fit, cover, stretch, a still with bars) is walked with every grade knob and every
// effect, each on a clip cut to a plain one: every frame must be as before, and only a clip with no grade and no effect (a flip is neither)
// is its own picture. Joining any of the others gave other frames (2026-12-08, lab): a lift, a blur, a sharpen or clarity over the bars,
// and grain on every fit.
describe("fix 4: every fit with every grade knob and every effect", () => {
  const FITS: Record<string, (extra: Any) => Any> = {
    "contain with bars": (extra) => clip("c4x3", 0, 1, extra),
    "contain, exact": (extra) => clip("a", 0, 1, extra),
    cover: (extra) => clip("c4x3", 0, 1, { fit: "cover", ...extra }),
    stretch: (extra) => clip("c4x3", 0, 1, { fit: "stretch", ...extra }),
    "a still with bars": (extra) => still("still", 0, 1, extra),
  };
  const TREATMENTS: Record<string, Any> = {
    nothing: {},
    flip: { flip: { h: true, v: true } },
    exposure: { color: { exposure: 0.5 } },
    "brightness and contrast": { color: { brightness: 0.1, contrast: 1.2 } },
    temperature: { color: { temperature: 4000 } },
    tint: { color: { tint: 0.2 } },
    vibrance: { color: { vibrance: 0.5 } },
    "lifted blacks": { color: { blacks: 0.2, whites: -0.2 } },
    "colour wheels": { color: { shadowsHue: 200, shadowsAmount: 0.5 } },
    curves: {
      color: {
        masterCurve: [
          [0, 0.1],
          [1, 0.9],
        ],
      },
    },
    blur: { effects: [{ type: "blur", params: { radius: 4 } }] },
    denoise: { effects: [{ type: "denoise", params: { strength: 5 } }] },
    sharpen: { effects: [{ type: "sharpen", params: { sharpness: 1.2 } }] },
    grain: { effects: [{ type: "grain", params: { grain: 20 } }] },
    vignette: { effects: [{ type: "vignette", params: { vignette: 0.4 } }] },
    motion: { effects: [{ type: "motion", params: { frames: 4 } }] },
    clarity: { effects: [{ type: "clarity", params: { clarity: 0.4 } }] },
    dehaze: { effects: [{ type: "clarity", params: { dehaze: 0.4 } }] },
  };
  for (const [fit, first] of Object.entries(FITS))
    for (const [treatment, extra] of Object.entries(TREATMENTS))
      it(`${fit}: ${treatment}`, async () => {
        const { before, joined } = plans(tl(video("v", 0, [first(extra), clip("b", 1, 2)])));
        const own = treatment === "nothing" || treatment === "flip";
        expect(
          ownSpans(joined.filterComplex),
          own ? "both clips are their own picture" : "only the plain clip is its own picture",
        ).toEqual(own ? ["0-30", "30-60"] : ["30-60"]);
        expectAsksFirst(joined.filterComplex);
        const tag = `m-${fit}-${treatment}`.replace(/[^a-z0-9]+/gi, "-");
        const was = await frames(before.args, before.assFiles, `${tag}-before`);
        const now = await frames(joined.args, joined.assFiles, `${tag}-joined`);
        expect(was).toHaveLength(60);
        expect(now, "every frame's picture, time and length").toEqual(was);
      });
});

// The graphs of render.corpus.test.ts (the thin, intricate paths: crossfades with their holds, speed, a zoom, blends, z-order, a caption
// between videos, rotation and fades, every transition kind, effects on a picture), rendered on real 1080p pictures. Where a corpus timeline
// has a span one layer can be by itself, the joined export must give every frame of the export as before; where it has none, the plan must
// not change at all.
describe("fix 4 on the render corpus: every frame as before", () => {
  const C: Record<string, string> = {};
  beforeAll(async () => {
    const hd = (name: string, hue: number | null, seconds: number) => ({
      name,
      out: `${name}.mp4`,
      filter: `testsrc2=s=1920x1080:r=30:d=${seconds}${hue === null ? "" : `,hue=h=${hue}`}`,
    });
    for (const s of [
      hd("ca", null, 4),
      hd("cb", 90, 4),
      hd("cc", 180, 2),
      hd("cbg", 270, 2),
      hd("cfg", 45, 2),
    ]) {
      C[s.name] = path.join(DIR, s.out);
      await run([
        "-y",
        "-f",
        "lavfi",
        "-i",
        s.filter,
        "-c:v",
        "libx264",
        "-preset",
        "ultrafast",
        "-pix_fmt",
        "yuv420p",
        "-g",
        "15",
        C[s.name],
      ]);
    }
    C.cjpg = path.join(DIR, "cjpg.jpg");
    await run([
      "-y",
      "-f",
      "lavfi",
      "-i",
      "testsrc2=s=1920x1080:r=1:d=1",
      "-frames:v",
      "1",
      "-q:v",
      "3",
      C.cjpg,
    ]);
    const facts = await opaqueSources(nodeRunner, Object.values(C), undefined, 60_000);
    for (const [p, opaque] of facts) OPAQUE.set(p, opaque);
  }, HOOK_MS);

  const HD = { width: 1920, height: 1080, fps: 30 };
  const at = (ref: string, from: number, to: number, extra: Any = {}): Any => ({
    media_ref: C[ref],
    source_in: 0,
    source_out: to - from,
    timeline_in: from,
    timeline_out: to,
    ...extra,
  });
  const corpus = (tracks: Any[]): Timeline => ({ canvas: HD, tracks }) as Timeline;
  const pair = (kind: string, extra: Any = {}) =>
    corpus([
      video("v", 0, [
        at("ca", 0, 2),
        at("cb", 2, 4, { source_out: 2, transition_in: { kind, duration: 0.5 }, ...extra }),
      ]),
    ]);
  const EFFECTS = [
    { type: "blur", params: { radius: 6 } },
    { type: "denoise", params: { strength: 5 } },
    { type: "sharpen", params: { sharpness: 1.2 } },
    { type: "grain", params: { grain: 20 } },
    { type: "vignette", params: { vignette: 0.4 } },
    { type: "motion", params: { frames: 4 } },
    { type: "clarity", params: { clarity: 0.4, dehaze: 0.2 } },
    { type: "chroma", params: { color: "#00FF00", similarity: 0.3, blend: 0.1 } },
  ];
  const picture = (extra: Any) =>
    corpus([video("v", 0, [{ ...at("cjpg", 0, 2), kind: "image", ...extra }])]);
  const ROWS: Array<{ name: string; t: () => Timeline; joins: boolean }> = [
    { name: "centred crossfade + outgoing tpad hold", t: () => pair("crossfade"), joins: true },
    {
      name: "speed change combined with a centred crossfade",
      t: () => pair("crossfade", { source_out: 4, speed: 2 }),
      joins: true,
    },
    ...["wipe-l", "wipe-r", "whip", "dip-to-black", "dip-to-white"].map((kind) => ({
      name: `${kind} renders a centred spatial/colour transition`,
      t: () => pair(kind),
      joins: true,
    })),
    {
      name: "Ken-Burns size animation (cover)",
      t: () =>
        corpus([
          video("v", 0, [
            at("ca", 0, 2, {
              fit: "cover",
              transform: {
                position: {
                  x: [
                    { t: 0, v: 0.5 },
                    { t: 2, v: 0.55 },
                  ],
                  y: 0.5,
                },
                scale: [
                  { t: 0, v: 1 },
                  { t: 2, v: 1.2 },
                ],
              },
            }),
          ]),
        ]),
      joins: false,
    },
    {
      name: "blend mode composites via the split/alphamerge chain",
      t: () =>
        corpus([
          video("bg", 0, [at("cbg", 0, 2)]),
          video("fg", 1, [at("cfg", 0, 2, { blend: "screen" })]),
        ]),
      joins: false,
    },
    {
      name: "multi-track z-ordering stacks overlays low-z first",
      t: () =>
        corpus([
          video("hi", 2, [
            at("cc", 0, 2, { transform: { position: { x: 0.7, y: 0.7 }, scale: 0.3 } }),
          ]),
          video("lo", 0, [at("ca", 0, 2)]),
          video("mid", 1, [
            at("cb", 0, 2, { transform: { position: { x: 0.5, y: 0.5 }, scale: 0.6 } }),
          ]),
        ]),
      joins: false,
    },
    {
      name: "text composites at its z-band",
      t: () =>
        corpus([
          video("v0", 0, [at("ca", 0, 2)]),
          {
            id: "cap",
            kind: "text",
            z: 1,
            clips: [
              {
                kind: "text",
                text: "Lower third",
                timeline_in: 0,
                timeline_out: 2,
                style: { size: 64, color: "#ffffff", font: "Anton" },
                transform: { position: { x: 0.5, y: 0.85 } },
              },
            ],
          },
          video("v2", 2, [
            at("cb", 0, 2, { transform: { position: { x: 0.5, y: 0.5 }, scale: 0.4 } }),
          ]),
        ]),
      joins: false,
    },
    {
      name: "rotate + opacity animation + visual fade stack on one clip",
      t: () =>
        corpus([
          video("v", 0, [
            at("ca", 0, 2, {
              rotate: [
                { t: 0, v: 0 },
                { t: 2, v: 90 },
              ],
              opacity: [
                { t: 0, v: 0.2 },
                { t: 2, v: 1 },
              ],
              fade: { in: 0.3, out: 0.3 },
            }),
          ]),
        ]),
      joins: false,
    },
    {
      name: "every effect, cover, scaled",
      t: () =>
        picture({
          fit: "cover",
          transform: { position: { x: 0.4, y: 0.6 }, scale: 1.6 },
          effects: EFFECTS,
        }),
      joins: false,
    },
    {
      name: "every effect, contain (a chroma key among them)",
      t: () => picture({ fit: "contain", effects: EFFECTS }),
      joins: false,
    },
    {
      name: "every effect but the chroma key, contain: a graded picture by itself",
      t: () =>
        picture({
          fit: "contain",
          effects: EFFECTS.slice(0, 7),
          color: { contrast: 1.3, saturation: 1.4, temperature: 5000 },
        }),
      joins: false,
    },
    {
      name: "grade + glow + static rotate + crop + flip",
      t: () =>
        picture({
          color: { contrast: 1.3, saturation: 1.4, temperature: 5000 },
          glow: { amount: 30 },
          rotate: 12,
          crop: { left: 0.1, top: 0.05, right: 0, bottom: 0.1 },
          flip: { h: true, v: false },
          transform: { scale: 1.2 },
        }),
      joins: false,
    },
  ];
  for (const row of ROWS)
    it(row.name, async () => {
      const { before, joined } = plans(row.t());
      if (!row.joins) {
        expect(joined.args.slice(0, -1), "nothing to join: the plan as before").toEqual(
          before.args.slice(0, -1),
        );
        return;
      }
      expect(joined.filterComplex).toContain("[joined]");
      expectAsksFirst(joined.filterComplex);
      const tag = `corpus-${row.name.replace(/[^a-z0-9]+/gi, "-").slice(0, 32)}`;
      const was = await frames(before.args, before.assFiles, `${tag}-before`);
      const now = await frames(joined.args, joined.assFiles, `${tag}-joined`);
      expect(was.length).toBeGreaterThanOrEqual(60);
      expect(now, "every frame's picture, time and length").toEqual(was);
    });
});
