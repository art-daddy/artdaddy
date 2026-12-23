// BENCH ONLY (b609, a Fast vs Quality comparison for choosing the default export mode, 23 Dec 2026). Never part of the product. run.sh copies this
// file into src/timeline/ of a tree for ONE export and nothing else: CMP_PROJECT (P1..P6) is built through the app's own tools, then exported once
// through the tree's REAL export door (the export tool, the queue, the job supervisor's door played by FakeJobs), and one JSON line goes to CMP_OUT.
// Arms (run.sh puts each in its tree):
//   Q  = Quality as the Export window sends it today (v0.32.1: no slot; resolution source, quality medium; the encoder is the app's own rule);
//   FT = the Fast people have today (v0.32.1: the window's Fast slot with nothing touched);
//   FN = the new Fast (art-daddy/artdaddy#255 as merged locally, 282769b0: drawn at Fast's size from the start), called as its window calls it;
//   B  = FN with option B's rule (drawn at the canvas whenever the project has a zoom), by the test switch cmpb adds: drawsAtCanvas answers true.
// The graphics chip: with CMP_CHIP unset (the Linux runner), findChip answers "no chip" (what the Graphics chip switch at Off gives), so the processor
// does every export. CMP_CHIP = amd | nvidia | intel (the chip kit, on a PC with one): findChip answers this PC's chip as passed for a size class
// when the chip encodes the app's own test picture at that size (chipEncodeArgs on the shipped ffmpeg; the test's picture score is not taken).
// Every job the queue hands the app process runs in the app crate's native test program (jobs::tests::render_sequence_real_artifact) on the
// shipped ffmpeg, started directly (CMP_NATIVE_EXE). CMP_DRY=1 builds the project and writes its layout without exporting (the local check).
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, createReadStream, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { promises as fsp } from "node:fs";
import path from "node:path";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { __resetExportFlags, __setExportFlag, __setHeldOffByBuild } from "../api/exportFlags";
import { useExportJob } from "../store/exportJob";
import { FakeJobs } from "../test/fakeJobs";
import { shippedSidecar } from "../test/sidecars";
import { agentToolContext } from "../tools/agentStore";
import type { ClientToolContext } from "../tools/context";
import {
  installE2EDocuments,
  libRef,
  mkCtx,
  nodeFs,
  nodeRunner,
  openE2EDoc,
  resetE2EDocuments,
} from "../tools/__e2e";
import { __resetJobSupervisor, __setJobSupervisor, type JobSpec } from "../tools/jobSupervisor";
import { joinPath } from "../tools/store";
import { ensureTimeline } from "./engine";
import { exportToolCall } from "./exportItems";
import { localDeliveryPort, whenExportEnds, whenExportsSettle } from "./exportQueue";
import { addTrackTool, setCanvasTool } from "./ops";
import { addClipsTool, addTextClipsTool } from "./placement";
import {
  applyColorTool,
  applyEffectsTool,
  setClipPropertiesTool,
  setKeyframesTool,
  setTransitionTool,
} from "./props";

type Rec = Record<string, unknown>;

vi.mock("@tauri-apps/api/path", async () => {
  const p = await import("node:path");
  return { resolveResource: async (r: string) => p.resolve(process.cwd(), "src-tauri", r) };
});
vi.mock("./chipTest", async (importOriginal) => {
  const real = await importOriginal<typeof import("./chipTest")>();
  type Maker = Parameters<typeof real.chipEncodeArgs>[0];
  type Size = Parameters<typeof real.chipEncodeArgs>[1];
  const maker = (process.env.CMP_CHIP ?? "").toLowerCase() as Maker;
  if (!["amd", "nvidia", "intel"].includes(maker)) return { ...real, findChip: vi.fn(async () => ({ chip: null, events: [] })) };
  const { spawnSync } = await import("node:child_process");
  const { rmSync } = await import("node:fs");
  const os = await import("node:os");
  const p = await import("node:path");
  const { shippedSidecar: sidecar } = await import("../test/sidecars");
  const passed = new Map<Size, boolean>();
  const adapter = { maker, device: process.env.CMP_CHIP_DEVICE ?? "", driver: process.env.CMP_CHIP_DRIVER ?? "" };
  return {
    ...real,
    findChip: vi.fn(async (sizeClass: Size) => {
      if (!passed.has(sizeClass)) {
        const out = p.join(os.tmpdir(), `cmp-chip-${process.pid}-${sizeClass}.mp4`);
        const r = spawnSync(sidecar("ffmpeg")!, ["-y", ...real.chipEncodeArgs(maker, sizeClass, out)], { stdio: "ignore", windowsHide: true });
        rmSync(out, { force: true });
        passed.set(sizeClass, r.status === 0);
        console.log(`[cmp] chip ${maker} at size class ${sizeClass}: ${r.status === 0 ? "encodes" : `refused (exit ${String(r.status)})`}`);
      }
      return passed.get(sizeClass)
        ? { chip: { maker, adapter, sizeClass, ok: true as const, result: "passed" as const, ssimMilli: 0, ms: 0 }, events: [] }
        : { chip: null, events: [] };
    }),
  };
});
vi.mock("../api/exportEvents", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../api/exportEvents")>()),
  reportExport: async () => undefined,
}));

const PROJECT = (process.env.CMP_PROJECT ?? "P1").toUpperCase();
const ARM = (process.env.CMP_ARM ?? "Q").toUpperCase();
const INDEX = Number(process.env.CMP_INDEX ?? "0");
const MINI = process.env.CMP_MINI === "1";
const DRY = process.env.CMP_DRY === "1";
const MEDIA = process.env.CMP_MEDIA ?? path.resolve("bench-media");
const OUT = process.env.CMP_OUT ?? path.resolve("bench-out", "results.jsonl");
const SAVE = process.env.CMP_SAVE ?? "";
const WORK = process.env.CMP_WORK ?? path.resolve("bench-work");
const EXE = process.env.CMP_NATIVE_EXE ?? "";
const WAIT_MS = process.env.CMP_WAIT_MS ?? "21600000";
const FF = shippedSidecar("ffmpeg")!;
const FP = shippedSidecar("ffprobe")!;
const NAME = `${PROJECT}-${ARM}-${INDEX}`;
const ROOT = path.join(WORK, `${NAME}-${Date.now()}`);

/** Which export door this tree has: the new one (#255) reads `mode` and `advanced` and refuses the old flat names. */
const DOOR = (() => {
  const file = path.join(process.cwd(), "src", "timeline", "exportToolArgs.ts");
  return existsSync(file) && readFileSync(file, "utf8").includes("export function readExportCall(") ? "new" : "old";
})();
const callOf = (arm: string, name: string): Rec =>
  DOOR === "old"
    ? { name, resolution: "source", quality: "medium" }
    : arm === "Q" || arm === "QN"
      ? { name, advanced: { resolution: "source", file_size: "balanced" } }
      : { name, mode: "fast", advanced: { resolution: "source", file_size: "balanced" } };

const log = (line: string) => console.log(`[cmp ${NAME}] ${line}`);

interface Layout {
  project: string;
  title: string;
  canvas: { width: number; height: number; fps: number };
  frames: number;
  /** caption cards on screen, [first, last] timeline frames */
  captions: [number, number][];
  /** zoom ramps (a scale keyframe moving), [first, last] timeline frames */
  zooms: [number, number][];
  /** a stretch where something moves, for the side-by-side clip: [first, last] timeline frames */
  clip: [number, number];
  clips: number;
  texts: number;
  tracks: number;
}

interface Project {
  ctx: ClientToolContext;
  layout: Layout;
}

async function freshProject(canvas: Layout["canvas"]): Promise<ClientToolContext> {
  const dir = joinPath(ROOT, PROJECT);
  await nodeFs.mkdir(dir);
  await openE2EDoc(dir);
  const ctx = mkCtx(dir);
  await ensureTimeline(ctx.store);
  ok(await setCanvasTool(canvas, ctx), "canvas");
  return ctx;
}

const refs = new Map<string, string>();
async function refOf(ctx: ClientToolContext, file: string): Promise<string> {
  if (!refs.has(file)) refs.set(file, await libRef(ctx, path.join(MEDIA, file)));
  return refs.get(file)!;
}

function ok(r: unknown, what: string): Rec {
  const rec = r as Rec;
  expect(rec.ok, `${what}: ${JSON.stringify(rec).slice(0, 800)}`).toBe(true);
  return rec;
}

const created = (placed: Rec) => ((placed.created as Rec[]) ?? []);
const visualOf = (placed: Rec) => created(placed).filter((clip) => clip.kind !== "audio");
const idsOf = (clips: Rec[]) => clips.map((clip) => String(clip.clip_id));

const SENTENCES = [
  "We are going back to the Moon",
  "and this time we are going to stay",
  "Four astronauts will fly around the Moon",
  "the first crewed flight of Orion",
  "This crew represents all of us",
  "the dreamers, the believers",
  "Ten days around the Moon and back",
  "testing every system along the way",
  "Every launch is built by thousands of hands",
  "Training starts this year in Houston",
  "We will learn something new every day",
  "and bring it home for the next crew",
  "The rocket is the most powerful ever flown",
  "Its engines lift more than eight million pounds",
  "Our families are here with us tonight",
  "Thank you for believing in this mission",
];

/** Caption cards of `on` frames followed by `gap` frames of nothing, from `from` to `to` (timeline frames). */
function captionCards(from: number, to: number, on: number, gap: number, style: Rec): { entries: Rec[]; spans: [number, number][] } {
  const entries: Rec[] = [];
  const spans: [number, number][] = [];
  for (let at = from, k = 0; at + on <= to; at += on + gap, k++) {
    entries.push({ content: SENTENCES[k % SENTENCES.length], timeline_in: at, duration: on, style });
    spans.push([at, at + on - 1]);
  }
  return { entries, spans };
}

async function addTexts(ctx: ClientToolContext, entries: Rec[], what: string) {
  for (let k = 0; k < entries.length; k += 60) ok(await addTextClipsTool({ entries: entries.slice(k, k + 60) }, ctx), `${what} ${k}`);
}

async function zoom(ctx: ClientToolContext, clipId: string, keyframes: { t: number; v: number }[], what: string) {
  ok(await setKeyframesTool({ clip_id: clipId, property: "scale", keyframes }, ctx), what);
}

/** P1: a 45 s vertical 1080x1920 30 fps short of a person talking, with boxed captions every 3 s and a title. */
async function p1(): Promise<Project> {
  const seconds = MINI ? 15 : 45;
  const canvas = { width: 1080, height: 1920, fps: 30 };
  const ctx = await freshProject(canvas);
  const frames = seconds * 30;
  ok(
    await addClipsTool(
      { entries: [{ media_ref: await refOf(ctx, "p1_vertical.mp4"), timeline_in: 0, source_span: [0.5, 0.5 + seconds], with_audio: true }] },
      ctx,
    ),
    "P1 video",
  );
  const cards = captionCards(90, frames, 78, 12, { preset: "boxed", size: "l", anchor_v: "top" });
  await addTexts(
    ctx,
    [{ content: "THE CREW IS NAMED", timeline_in: 0, duration: 75, style: { preset: "headline", size: "xl" } }, ...cards.entries],
    "P1 text",
  );
  return {
    ctx,
    layout: {
      project: "P1",
      title: "Short vertical clip with captions",
      canvas,
      frames,
      captions: cards.spans,
      zooms: [],
      clip: [cards.spans[1][0], cards.spans[1][0] + 149],
      clips: 1,
      texts: cards.entries.length + 1,
      tracks: 1,
    },
  };
}

/** P2: a 10 minute 1080p30 talk on stage with boxed captions every 3 s and four slow zooms (in over 6 s, out over 6 s). */
async function p2(): Promise<Project> {
  const seconds = MINI ? 60 : 600;
  const canvas = { width: 1920, height: 1080, fps: 30 };
  const ctx = await freshProject(canvas);
  const frames = seconds * 30;
  const placed = ok(
    await addClipsTool(
      { entries: [{ media_ref: await refOf(ctx, "p2_talk.mp4"), timeline_in: 0, source_span: [0, seconds], with_audio: true }] },
      ctx,
    ),
    "P2 video",
  );
  const [video] = idsOf(visualOf(placed));
  // each zoom: in from `at` over 180 frames, hold, out from `back` over 180 frames
  const plan = MINI
    ? [{ at: 300, back: 900, to: 1.3 }]
    : [
        { at: 1800, back: 3600, to: 1.3 },
        { at: 6000, back: 8100, to: 1.25 },
        { at: 10500, back: 12600, to: 1.3 },
        { at: 14700, back: 16500, to: 1.2 },
      ];
  const keyframes: { t: number; v: number }[] = [{ t: 0, v: 1 }];
  const zooms: [number, number][] = [];
  for (const z of plan) {
    keyframes.push({ t: z.at, v: 1 }, { t: z.at + 180, v: z.to }, { t: z.back, v: z.to }, { t: z.back + 180, v: 1 });
    zooms.push([z.at, z.at + 180], [z.back, z.back + 180]);
  }
  keyframes.push({ t: frames - 1, v: 1 });
  await zoom(ctx, video, keyframes, "P2 zooms");
  const cards = captionCards(0, frames, 78, 12, { preset: "boxed", size: "m", anchor_v: "top" });
  await addTexts(ctx, cards.entries, "P2 captions");
  return {
    ctx,
    layout: {
      project: "P2",
      title: "10-minute talk with captions and four slow zooms",
      canvas,
      frames,
      captions: cards.spans,
      zooms,
      clip: [plan[0].at - 15, plan[0].at + 164],
      clips: 1,
      texts: cards.entries.length,
      tracks: 1,
    },
  };
}

/** P3: a one hour 1080p30 recording, plain: one long event video and the start of a second one, one cut, no effects, no text. */
async function p3(): Promise<Project> {
  const canvas = { width: 1920, height: 1080, fps: 30 };
  const ctx = await freshProject(canvas);
  const [first, second] = MINI ? [100, 20] : [3208, 392];
  ok(
    await addClipsTool(
      {
        entries: [
          { media_ref: await refOf(ctx, "p3_event.mp4"), timeline_in: 0, source_span: [0, first], with_audio: true },
          { media_ref: await refOf(ctx, "p3_tail.mp4"), timeline_in: first * 30, source_span: [0, second], with_audio: true },
        ],
      },
      ctx,
    ),
    "P3 video",
  );
  const frames = (first + second) * 30;
  return {
    ctx,
    layout: {
      project: "P3",
      title: "1-hour plain recording",
      canvas,
      frames,
      captions: [],
      zooms: [],
      clip: [Math.round(frames / 3), Math.round(frames / 3) + 149],
      clips: 2,
      texts: 0,
      tracks: 1,
    },
  };
}

/** P4: a 2 minute 3840x2160 30 fps edit: eight 15 s cuts from two 4K sources (one 59.94 fps, one 29.97 fps), crossfades at every cut. */
async function p4(): Promise<Project> {
  const canvas = { width: 3840, height: 2160, fps: 30 };
  const ctx = await freshProject(canvas);
  const cut = MINI ? 7.5 : 15;
  const count = MINI ? 4 : 8;
  const station = await refOf(ctx, "p4_station4k.mp4");
  const talk = await refOf(ctx, "p4_talk4k.mp4");
  const entries: Rec[] = [];
  for (let k = 0; k < count; k++) {
    const from = Math.floor(k / 2) * cut;
    entries.push({
      media_ref: k % 2 ? talk : station,
      timeline_in: Math.round(k * cut * 30),
      source_span: [from, from + cut],
      with_audio: k % 2 === 1,
    });
  }
  const placed = ok(await addClipsTool({ entries }, ctx), "P4 cuts");
  const videos = created(placed).filter((clip) => clip.kind === "video");
  expect(videos.length).toBe(count);
  for (const [k, clip] of videos.entries())
    if (k > 0)
      ok(await setTransitionTool({ clip_id: clip.clip_id, transition_in: { kind: "crossfade", duration: 15 } }, ctx), `P4 crossfade ${k}`);
  const frames = Math.round(count * cut * 30);
  return {
    ctx,
    layout: {
      project: "P4",
      title: "2-minute 4K edit with cuts and crossfades",
      canvas,
      frames,
      captions: [],
      zooms: [],
      clip: [Math.round(cut * 30) - 60, Math.round(cut * 30) + 89],
      clips: count,
      texts: 0,
      tracks: 1,
    },
  };
}

/** P5: a heavy 2.5 minute 1080p30 edit: ten cuts from two sources (59.94 and 30 fps) with crossfades, three zooms, blur, sharpen, vignette,
 *  glow and a colour grade, a picture in picture of a talk for two stretches, a logo for the whole edit, a title and boxed captions every 3 s. */
async function p5(): Promise<Project> {
  const canvas = { width: 1920, height: 1080, fps: 30 };
  const ctx = await freshProject(canvas);
  const count = MINI ? 2 : 10;
  const suit = await refOf(ctx, "p5_suit.mp4");
  const station = await refOf(ctx, "p5_station.mp4");
  const suitSpans = [0, 15, 30, 44.5];
  const stationSpans = [0, 40, 80, 120, 160, 200];
  const order = ["S", "T", "S", "T", "S", "T", "S", "T", "T", "T"];
  let s = 0;
  let t = 0;
  const entries: Rec[] = [];
  for (let k = 0; k < count; k++) {
    const isSuit = order[k] === "S";
    const from = isSuit ? suitSpans[s++] : stationSpans[t++];
    entries.push({ media_ref: isSuit ? suit : station, timeline_in: k * 450, source_span: [from, from + 15], with_audio: true });
  }
  const placed = ok(await addClipsTool({ entries }, ctx), "P5 cuts");
  const videos = created(placed).filter((clip) => clip.kind === "video");
  expect(videos.length).toBe(count);
  const zooms: [number, number][] = [];
  for (const [k, clip] of videos.entries()) {
    if (k > 0)
      ok(await setTransitionTool({ clip_id: clip.clip_id, transition_in: { kind: "crossfade", duration: 15 } }, ctx), `P5 crossfade ${k}`);
    if (k % 3 === 1 || (MINI && k === 0)) {
      await zoom(ctx, String(clip.clip_id), [{ t: 0, v: 1 }, { t: 449, v: 1.3 }], `P5 zoom ${k}`);
      zooms.push([k * 450, k * 450 + 449]);
    }
  }
  const looks: [number, Rec][] = MINI
    ? [[0, { type: "vignette", params: { vignette: 0.5 } }], [1, { type: "sharpen", params: { sharpness: 1.5 } }]]
    : [
        [2, { type: "blur", params: { radius: 8 } }],
        [3, { type: "sharpen", params: { sharpness: 1.5 } }],
        [5, { type: "vignette", params: { vignette: 0.5 } }],
        [6, { type: "glow", params: { intensity: 40, opacity: 0.6 } }],
      ];
  for (const [k, look] of looks) ok(await applyEffectsTool({ clip_ids: [String(videos[k].clip_id)], add: [look] }, ctx), `P5 ${look.type}`);
  const graded = MINI ? [0] : [0, 8, 9];
  ok(
    await applyColorTool({ clip_ids: graded.map((k) => String(videos[k].clip_id)), saturation: 1.3, contrast: 1.15, temperature: 5200 }, ctx),
    "P5 grade",
  );
  const frames = count * 450;
  const pipTrack = String(ok(await addTrackTool({ kind: "video", z: 20 }, ctx), "P5 pip track").track_id);
  const talk = await refOf(ctx, "p5_talk.mp4");
  const pip = ok(
    await addClipsTool(
      {
        entries: (MINI ? [[0, 300]] : [[0, 600], [30, 2700]]).map(([from, at]) => ({
          media_ref: talk,
          timeline_in: at,
          source_span: [from, from + (MINI ? 10 : 30)],
          with_audio: false,
          track_id: pipTrack,
        })),
      },
      ctx,
    ),
    "P5 pip",
  );
  ok(
    await setClipPropertiesTool({ clip_ids: idsOf(visualOf(pip)), transform: { position: { x: 0.8, y: 0.24 }, scale: 0.3 } }, ctx),
    "P5 pip place",
  );
  const logoTrack = String(ok(await addTrackTool({ kind: "video", z: 30 }, ctx), "P5 logo track").track_id);
  const logo = ok(
    await addClipsTool({ entries: [{ media_ref: await refOf(ctx, "logo.png"), timeline_in: 0, duration: frames, track_id: logoTrack }] }, ctx),
    "P5 logo",
  );
  ok(
    await setClipPropertiesTool({ clip_ids: idsOf(visualOf(logo)), transform: { position: { x: 0.1, y: 0.88 }, scale: 0.14 } }, ctx),
    "P5 logo place",
  );
  const cards = captionCards(90, frames, 78, 12, { preset: "boxed", size: "m", anchor_v: "top" });
  await addTexts(
    ctx,
    [{ content: "SUITING UP", timeline_in: 0, duration: 75, style: { preset: "headline", size: "xl" } }, ...cards.entries],
    "P5 text",
  );
  return {
    ctx,
    layout: {
      project: "P5",
      title: "Heavy 2.5-minute edit: layers, picture in picture, effects, transitions, captions",
      canvas,
      frames,
      captions: cards.spans,
      zooms,
      clip: MINI ? [300, 449] : [600, 779],
      clips: count + (MINI ? 1 : 2) + 1,
      texts: cards.entries.length + 1,
      tracks: 3,
    },
  };
}

/** P6: a 2 minute 1080p30 slideshow: twelve photos of about 12 megapixels, 10 s each, a slow zoom on every one, crossfades, music. */
async function p6(): Promise<Project> {
  const canvas = { width: 1920, height: 1080, fps: 30 };
  const ctx = await freshProject(canvas);
  const count = MINI ? 4 : 12;
  const hold = MINI ? 225 : 300;
  const entries: Rec[] = [];
  for (let k = 0; k < count; k++)
    entries.push({ media_ref: await refOf(ctx, `photo_${String(k + 1).padStart(2, "0")}.jpg`), timeline_in: k * hold, duration: hold });
  const placed = ok(await addClipsTool({ entries }, ctx), "P6 photos");
  const photos = visualOf(placed);
  expect(photos.length).toBe(count);
  const zooms: [number, number][] = [];
  for (const [k, clip] of photos.entries()) {
    await zoom(ctx, String(clip.clip_id), [{ t: 0, v: k % 2 ? 1.15 : 1 }, { t: hold - 1, v: k % 2 ? 1 : 1.15 }], `P6 zoom ${k}`);
    zooms.push([k * hold, k * hold + hold - 1]);
    if (k > 0)
      ok(await setTransitionTool({ clip_id: clip.clip_id, transition_in: { kind: "crossfade", duration: 15 } }, ctx), `P6 crossfade ${k}`);
  }
  const frames = count * hold;
  ok(
    await addClipsTool({ entries: [{ media_ref: await refOf(ctx, "music.m4a"), timeline_in: 0, source_span: [0, frames / 30] }] }, ctx),
    "P6 music",
  );
  return {
    ctx,
    layout: {
      project: "P6",
      title: "2-minute photo slideshow with slow zooms and music",
      canvas,
      frames,
      captions: [],
      zooms,
      clip: [hold + 30, hold + 179],
      clips: count + 1,
      texts: 0,
      tracks: 1,
    },
  };
}

const BUILDERS: Record<string, () => Promise<Project>> = { P1: p1, P2: p2, P3: p3, P4: p4, P5: p5, P6: p6 };

/** The app crate's native test program, run directly (the binary cargo built for `jobs::tests::render_sequence_real_artifact`). */
async function runNative(spec: JobSpec): Promise<{ code: number | null; stderr: string }> {
  if (!spec.cwd && spec.steps?.length) throw new Error("a sequence needs its private working directory");
  const dir = spec.cwd ?? (await fsp.mkdtemp(path.join(ROOT, "native-")));
  const file = path.join(dir, "native-spec.json");
  await fsp.writeFile(file, JSON.stringify(spec));
  return new Promise((resolve, reject) => {
    const child = spawn(EXE, ["jobs::tests::render_sequence_real_artifact", "--ignored", "--exact", "--nocapture"], {
      cwd: path.resolve(process.cwd(), "src-tauri"),
      env: { ...process.env, ARTDADDY_QA_RENDER_SPEC: file, ARTDADDY_QA_FFMPEG: FF, ARTDADDY_QA_RENDER_WAIT_MS: WAIT_MS },
      windowsHide: true,
    });
    let stderr = "";
    child.stdout.on("data", (chunk) => (stderr = (stderr + String(chunk)).slice(-20000)));
    child.stderr.on("data", (chunk) => (stderr = (stderr + String(chunk)).slice(-20000)));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stderr }));
  });
}

async function sha256(file: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

async function probe(file: string): Promise<Rec> {
  const r = await nodeRunner.run(FP, [
    "-v", "error",
    "-show_entries", "stream=codec_type,codec_name,profile,width,height,r_frame_rate,avg_frame_rate,nb_frames,duration,pix_fmt,bit_rate:format=duration,size,bit_rate",
    "-of", "json", file,
  ]); // prettier-ignore
  return JSON.parse(r.stdout || "{}");
}

const flag = (command: string[], name: string): string | undefined => {
  const at = command.lastIndexOf(name);
  return at < 0 ? undefined : command[at + 1];
};

function sizesIn(text: string) {
  return {
    sizes: [...new Set([...text.matchAll(/(?<![\d.])(\d{3,4})x(\d{3,4})(?!\d)/g)].map((m) => m[0]))],
    scales: [...text.matchAll(/scale=(?:w=)?(\d+):(?:h=)?(\d+)/g)].map((m) => `${m[1]}x${m[2]}`),
  };
}

const scrub = (part: string) => part.replace(/\/[^\s"'|]*\/([^/\s"'|]+)(?=$|[\s"'|])/g, "<path>/$1").replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, "<id>");

const native = new Map<string, { ms: number; code: number | null; tail: string }>();
const jobs = new FakeJobs();
const FAST = Object.freeze({ route: "quick", explicit: Object.freeze({ size: false, fps: false, quality: false }) });

let project: Project | null = null;
let buildS = 0;

beforeAll(async () => {
  if (!DRY) expect(EXE, "CMP_NATIVE_EXE names the native test program").not.toBe("");
  const wanted = ARM === "Q" || ARM === "FT" ? "old" : "new";
  expect(DOOR, `arm ${ARM} belongs in a tree with the ${wanted} export door`).toBe(DRY ? DOOR : wanted);
  mkdirSync(path.dirname(OUT), { recursive: true });
  mkdirSync(ROOT, { recursive: true });
  installE2EDocuments();
  __setHeldOffByBuild(false);
  __setExportFlag("quick_route", true);
  jobs.onStart = async (spec) => {
    try {
      const intent = (await jobs.delivery!.list()).find((entry) => entry.id === spec.id);
      const dependencies = intent?.source?.kind === "render" ? intent.source.paths : [];
      const t = performance.now();
      const result = await runNative({ ...spec, meta: { ...spec.meta, dependencies } });
      native.set(spec.id, { ms: performance.now() - t, code: result.code, tail: result.code === 0 ? "" : result.stderr.slice(-4000) });
      jobs.exit(spec.id, result.code, result.stderr);
    } catch (error) {
      jobs.exit(spec.id, -1, String(error));
    }
  };
  __setJobSupervisor(jobs);
  const builder = BUILDERS[PROJECT];
  if (!builder) throw new Error(`unknown project ${PROJECT}`);
  const tb = performance.now();
  project = await builder();
  buildS = (performance.now() - tb) / 1000;
  const { layout } = project;
  log(
    `built ${layout.project} ${layout.canvas.width}x${layout.canvas.height}@${layout.canvas.fps}, ${layout.frames} frames, ${layout.clips} clips, ${layout.texts} texts in ${buildS.toFixed(1)} s; ${DOOR} export door`,
  );
  if (SAVE) {
    mkdirSync(SAVE, { recursive: true });
    writeFileSync(path.join(SAVE, `layout-${PROJECT}.json`), JSON.stringify(layout, null, 1));
  }
}, 1_800_000);

afterAll(async () => {
  await whenExportsSettle().catch(() => undefined);
  __resetJobSupervisor();
  await resetE2EDocuments().catch(() => undefined);
  __resetExportFlags();
  __setHeldOffByBuild(null);
  await fsp.rm(ROOT, { recursive: true, force: true }).catch(() => undefined);
});

async function exportOnce(): Promise<Rec> {
  const p = project!;
  jobs.delivery = localDeliveryPort(p.ctx.store);
  useExportJob.setState({ engine: "auto", calibrations: [] });
  const slot = ARM === "Q" || ARM === "QN" ? undefined : FAST;
  const base: ClientToolContext = {
    ...p.ctx,
    runner: nodeRunner,
    surface: "app",
    ...(slot ? { exportRoute: slot as unknown as ClientToolContext["exportRoute"] } : {}),
  };
  const call = callOf(ARM, NAME);
  const startedAt = new Date().toISOString();
  const t0 = performance.now();
  const res = (await exportToolCall(call, agentToolContext(base, new AbortController().signal))) as Rec;
  const jobId = String(res.job_id ?? "");
  const ended = res.ok ? await whenExportEnds(jobId) : null;
  const totalMs = performance.now() - t0;
  const mine = jobs.submitted;
  const last = mine.at(-1);
  const steps = last ? [last.args, ...(last.steps ?? [])] : [];
  const final = steps.at(-1) ?? [];
  const at = final.indexOf("-c:v");
  const file = await p.ctx.store.exportPath(`${NAME}.mp4`);
  const done = ended?.state === "done";
  const row: Rec = {
    project: PROJECT,
    arm: ARM,
    index: INDEX,
    name: NAME,
    mini: MINI,
    tree: process.env.CMP_TREE ?? null,
    door: DOOR,
    cpu: process.env.CMP_CPU ?? null,
    chip: process.env.CMP_CHIP || "none",
    call,
    canvas: p.layout.canvas,
    frames: p.layout.frames,
    buildS: Number(buildS.toFixed(3)),
    startedAt,
    ok: done,
    state: ended?.state ?? null,
    route: (ended as Rec | null)?.route ?? null,
    error: res.ok ? (done ? null : ended) : res,
    totalS: Number((totalMs / 1000).toFixed(3)),
    nativeS: mine.map((j) => Number(((native.get(j.id)?.ms ?? NaN) / 1000).toFixed(3))),
    nativeCodes: mine.map((j) => native.get(j.id)?.code ?? null),
    nativeTail: mine.map((j) => native.get(j.id)?.tail ?? "").filter(Boolean),
    jobs: mine.length,
    steps: steps.length,
    reached: ((last?.meta as Rec | undefined)?.telemetry as Rec | undefined)?.quality ?? null,
    telemetry: ((last?.meta as Rec | undefined)?.telemetry as Rec | undefined) ?? null,
    encoder: at >= 0 ? final.slice(at, -1).map(scrub) : null,
    rate: flag(final, "-r") ?? null,
    finalSizes: sizesIn(final.join(" ")),
    stepSizes: steps.slice(0, -1).map((s) => ({ ...sizesIn(s.join(" ")), r: flag(s, "-r") ?? null, cv: flag(s, "-c:v") ?? null })),
    commands: steps.map((s) => s.map(scrub).join(" ").slice(0, 6000)),
  };
  if (done) {
    const stat = await fsp.stat(file);
    row.bytes = stat.size;
    row.sha256 = await sha256(file);
    row.probe = await probe(file);
    if (SAVE && process.env.CMP_KEEP === "1") {
      row.saved = path.join(SAVE, `${NAME}.mp4`);
      await fsp.copyFile(file, row.saved as string);
    }
    await fsp.rm(file, { force: true });
  }
  appendFileSync(OUT, `${JSON.stringify(row)}\n`);
  log(
    `${done ? "done" : `NOT DONE (${String(ended?.state)})`} in ${row.totalS} s (native ${JSON.stringify(row.nativeS)}), ${mine.length} job(s), ${steps.length} step(s), quality handed ${JSON.stringify(row.reached)}, ` +
      `encoder ${JSON.stringify((row.encoder as string[] | null)?.slice(0, 14) ?? null)}, -r ${String(row.rate)}, final sizes ${JSON.stringify(row.finalSizes)}, ${String(row.bytes ?? "-")} bytes`,
  );
  return row;
}

describe(`cmp ${NAME}`, () => {
  it(
    DRY ? `builds ${PROJECT}` : `exports ${PROJECT} once as ${ARM}`,
    async () => {
      expect(project, "the project was built").not.toBeNull();
      if (DRY) return;
      const row = await exportOnce();
      expect(row.ok, `${NAME}: ${JSON.stringify(row.error ?? row.nativeTail).slice(0, 3000)}`).toBe(true);
      expect(row.reached, `${NAME}: the exporter was not handed the call's quality (${DOOR} door)`).toBe("medium");
    },
    6 * 3600_000,
  );
});
