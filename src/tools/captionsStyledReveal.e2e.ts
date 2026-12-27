// QA lane of art-daddy/backlog#480 (art-daddy/artdaddy#145): word-by-word captions whose runs carry their own look (a
// coloured run, a hero word), read off the EXPORTED file in colour.
//
// The owner's choice of 8 Dec 2026: "A. The export reveals them word by word, keeping each word's style". Each case puts
// a caption on a real project through the app's own tools (add_text_clips as the assistant writes it, add_captions over
// real speech, update_text, undo and redo), exports it with the app's export tool and the shipped ffmpeg, and decodes
// the frames in colour. A styled word-by-word caption must arrive on the very frames the same words without their looks
// arrive on (the plain reveal of art-daddy/artdaddy#141), each step adding its word in that word's look (a coloured run
// in its colour, the hero in the emphasis colour, a plain run in the caption's), and end on the picture the whole styled
// line draws. Captions that are not word by word must draw as they did. Nothing here reads an .ass string: a caption
// test that did once passed over an export with no caption pixels.
//
//   npx vitest run --config vitest.smoke.config.ts src/tools/captionsStyledReveal.e2e.ts
//
// ARTDADDY_QA_FRAMES=<dir> keeps, per case, a fingerprint of every decoded frame with its measurements, and a picture of
// each step, so two builds can be compared frame for frame (the receipt's "unchanged from staging").
import { createHash } from "node:crypto";
import { existsSync, promises as fsp, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { addCaptionsTool } from "./captions";
import {
  ff,
  have,
  installE2EDocuments,
  libRef,
  mkCtx,
  openE2EDoc,
  resetE2EDocuments,
  srcSolid,
} from "./__e2e";
import { inspectTimelineTool } from "./inspect";
import { VOICE_FILTER_RESOURCE } from "./speechVoiceFilter";
import { getTranscriptTool, whisperModelPath } from "./transcribe";
import type { ClientToolContext } from "./context";
import { __setExportFlag } from "../api/exportFlags";
import { useExportJob } from "../store/exportJob";
import { encodePng } from "../test/png";
import { shippedSidecar } from "../test/sidecars";
import { applyOp, ensureTimeline, loadTimeline } from "../timeline/engine";
import { exportTool } from "../timeline/exportItems";
import {
  whenExportEnds,
  whenExportsSettle,
  whenExportTelemetrySettles,
} from "../timeline/exportQueue";
import { redoTool, undoTool } from "../timeline/ops";
import { addClipsTool, addTextClipsTool, updateTextTool } from "../timeline/placement";
import { exportTimelineTool } from "../timeline/render";

// The voice filter's model where the installer puts it (resources/speech), so the real-speech case transcribes as the
// app does. Every other resource stays out of reach, as it is with no app around: the export's branding among them, so
// no case's frames carry the watermark.
vi.mock("@tauri-apps/api/path", async () => {
  const p = await import("node:path");
  return {
    resolveResource: async (r: string) => {
      if (!r.startsWith("resources/speech/")) throw new Error(`no app resources here (${r})`);
      return p.resolve(process.cwd(), "src-tauri", r);
    },
  };
});

type Rec = Record<string, unknown>;

const W = 640;
const H = 360;
const FPS = 30;
const FRAME = W * H * 3;
const KEEP = process.env.ARTDADDY_QA_FRAMES ?? "";

/** The committed recording of a known script (Windows' own voice, scripts/genSpeechFixture.ps1). */
const SPOKEN = path.resolve(process.cwd(), "src/tools/__fixtures__/speech/spoken.ogg");
/** The real engine can run here: the shipped whisper-cli, the voice filter's model and the speech model already on
 *  this PC (where the app looks for it from a project in the temp folder). This lane never downloads one. */
const realSpeech =
  !!shippedSidecar("whisper-cli") &&
  existsSync(path.resolve(process.cwd(), "src-tauri", VOICE_FILTER_RESOURCE)) &&
  existsSync(whisperModelPath(path.join(os.tmpdir(), "artdaddy-qa-b480-probe"), "small"));

// ---------------------------------------------------------------------------------------------------------------
// Pictures: a decoded frame is RGB, three bytes a pixel, row by row, over a black clip.

/** The looks the cases draw words in, as the decoded frame shows them. */
const LOOKS = {
  white: [255, 255, 255],
  red: [255, 0, 0],
  yellow: [255, 212, 0],
  green: [0, 255, 0],
  blue: [51, 153, 255],
} as const;
type Look = keyof typeof LOOKS;
const HEX: Record<Look, string> = {
  white: "#FFFFFF",
  red: "#FF0000",
  yellow: "#FFD400",
  green: "#00FF00",
  blue: "#3399FF",
};
const ALL_LOOKS = Object.keys(LOOKS) as Look[];

/** The look a pixel is drawn in: the nearest of LOOKS for a bright pixel close to one, else null (a dark pixel, or an
 *  edge blended with the black around it). */
function lookAt(rgb: Uint8Array, p: number): Look | null {
  const [r, g, b] = [rgb[3 * p], rgb[3 * p + 1], rgb[3 * p + 2]];
  if (Math.max(r, g, b) < 150) return null;
  let best: Look | null = null;
  let bestD = 100 * 100;
  for (const k of ALL_LOOKS) {
    const [lr, lg, lb] = LOOKS[k];
    const d = (r - lr) ** 2 + (g - lg) ** 2 + (b - lb) ** 2;
    if (d < bestD) [best, bestD] = [k, d];
  }
  return best;
}

/** A frame as ink: each pixel's brightest channel, so a red or a blue word is as much ink as a white one. */
function valueOf(rgb: Uint8Array): Uint8Array {
  const v = new Uint8Array(W * H);
  for (let p = 0; p < v.length; p++) v[p] = Math.max(rgb[3 * p], rgb[3 * p + 1], rgb[3 * p + 2]);
  return v;
}

interface Ink {
  n: number;
  x0: number;
  x1: number;
  y0: number;
  y1: number;
}

function inkOf(v: Uint8Array, over = 110): Ink {
  let [n, x0, x1, y0, y1] = [0, W, -1, H, -1];
  for (let p = 0; p < v.length; p++)
    if (v[p] > over) {
      const [x, y] = [p % W, Math.floor(p / W)];
      n++;
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
    }
  return { n, x0, x1, y0, y1 };
}

/** Pixels that are ink in `b` where `a` had none: what a new word adds. Encoder noise moves an edge pixel a few
 *  levels; it never turns black into a lit pixel. */
function gained(a: Uint8Array, b: Uint8Array): number {
  let n = 0;
  for (let p = 0; p < a.length; p++) if (a[p] < 60 && b[p] > 160) n++;
  return n;
}

/** Pixels lit in one frame and dark in the other: two pictures of the same words in the same places differ only at
 *  the edges of their glyphs. */
function apart(a: Uint8Array, b: Uint8Array): number {
  let n = 0;
  for (let p = 0; p < a.length; p++) if (a[p] > 110 !== b[p] > 110) n++;
  return n;
}

/** Two frames show the same words in the same places, whatever their colours: a colour moves the glyphs' edges a
 *  little (the encoder keeps colour coarser than brightness), never where the words reach. A word early, late or in
 *  another face moves an edge by a letter or more. */
function expectSameInk(what: string, a: Uint8Array, b: Uint8Array): void {
  const [x, y] = [inkOf(a), inkOf(b)];
  const at = `${what}: ink ${JSON.stringify(x)} against ${JSON.stringify(y)}`;
  expect(x.n > WORD_PX, `${at}: ink in both or neither`).toBe(y.n > WORD_PX);
  if (y.n <= WORD_PX) return;
  for (const k of ["x0", "x1", "y0", "y1"] as const)
    expect(Math.abs(x[k] - y[k]), `${at}: ${k}`).toBeLessThanOrEqual(3);
  expect(x.n / y.n, `${at}: as much ink`).toBeGreaterThan(0.7);
  expect(x.n / y.n, `${at}: as much ink`).toBeLessThan(1.43);
}

/** A word is at least this many new ink pixels (a lone "a" at the default size on 640x360 is several times more). */
const WORD_PX = 12;

/** The frames (from the series' start) at which the caption's words arrive. The first is the first frame with ink;
 *  after each arrival the picture is given time to settle (an entrance moving or fading in is not a new word), and
 *  the next arrival is a frame that holds new ink against the settled picture, for two frames running. */
function arrivals(px: Uint8Array[], settle = 0): number[] {
  const out: number[] = [];
  const i = px.findIndex((f) => inkOf(f).n > WORD_PX);
  if (i < 0) return out;
  out.push(i);
  const settled = (from: number): number => {
    let j = Math.max(from, settle);
    while (
      j + 1 < px.length &&
      (gained(px[j], px[j + 1]) >= WORD_PX || gained(px[j + 1], px[j]) >= WORD_PX)
    )
      j++;
    return j;
  };
  let ref = settled(i);
  for (let k = ref + 1; k < px.length; k++) {
    const next = px[Math.min(k + 1, px.length - 1)];
    if (gained(px[ref], px[k]) >= WORD_PX && gained(px[ref], next) >= WORD_PX) {
      out.push(k);
      ref = settled(k);
      k = ref;
    }
  }
  return out;
}

/** The looks of the pixels `b` lights where `a` was dark (what a step brings), and where they are. */
function looksGained(
  a: Uint8Array,
  b: Uint8Array,
): { by: Partial<Record<Look, number>>; n: number; x0: number; x1: number; y1: number } {
  const out = { by: {} as Partial<Record<Look, number>>, n: 0, x0: W, x1: -1, y1: -1 };
  for (let p = 0; p < W * H; p++) {
    const va = Math.max(a[3 * p], a[3 * p + 1], a[3 * p + 2]);
    const vb = Math.max(b[3 * p], b[3 * p + 1], b[3 * p + 2]);
    if (va >= 60 || vb <= 160) continue;
    const [x, y] = [p % W, Math.floor(p / W)];
    out.x0 = Math.min(out.x0, x);
    out.x1 = Math.max(out.x1, x);
    out.y1 = Math.max(out.y1, y);
    const look = lookAt(b, p);
    if (look) {
      out.by[look] = (out.by[look] ?? 0) + 1;
      out.n++;
    }
  }
  return out;
}

/** How many pixels of each look a picture holds, and where each look reaches (inside `box`, if given). */
function looksIn(
  rgb: Uint8Array,
  box?: { x0: number; x1: number; y0: number; y1: number },
): Record<Look, { n: number; x0: number; x1: number; y0: number; y1: number }> {
  const out = Object.fromEntries(
    ALL_LOOKS.map((k) => [k, { n: 0, x0: W, x1: -1, y0: H, y1: -1 }]),
  ) as Record<Look, { n: number; x0: number; x1: number; y0: number; y1: number }>;
  for (let p = 0; p < W * H; p++) {
    const [x, y] = [p % W, Math.floor(p / W)];
    if (box && (x < box.x0 || x > box.x1 || y < box.y0 || y > box.y1)) continue;
    const look = lookAt(rgb, p);
    if (!look) continue;
    const o = out[look];
    o.n++;
    o.x0 = Math.min(o.x0, x);
    o.x1 = Math.max(o.x1, x);
    o.y0 = Math.min(o.y0, y);
    o.y1 = Math.max(o.y1, y);
  }
  return out;
}

const counts = (l: ReturnType<typeof looksIn>): Partial<Record<Look, number>> =>
  Object.fromEntries(ALL_LOOKS.filter((k) => l[k].n).map((k) => [k, l[k].n]));

// ---------------------------------------------------------------------------------------------------------------
// Projects, exports and frame series.

const ROOT = path.join(os.tmpdir(), `artdaddy-qa-b480-${process.pid}-${Date.now()}`);
let ffmpegAvailable = false;
const fetched: string[] = [];

// The encoder is held at the processor's normal setting, as photoShrink.smoke.e2e.ts holds it. With no chip, the app
// puts an export on x264's faster preset when the slowest export of its kind this PC remembers says it would take over
// a minute and over the promised time (exportEncoder.ts, the promise line), and this lane's own exports are what it
// remembers. On a busy PC (the 0.32.1 release run, 21 Dec 2026) the longer cases went to the faster preset: every drawn
// count fell 1 to 5% and the sixty-word hero kept 3 of its 18 yellow pixels. That trade is the app's, not what this lane
// checks (art-daddy/backlog#989; case 6b).
const ENCODER_FLAGS = ["faster_x264", "chip_default", "plan_rung"] as const;

beforeAll(async () => {
  installE2EDocuments();
  for (const flag of ENCODER_FLAGS) __setExportFlag(flag, false);
  // No case here may reach a network.
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    fetched.push(String(input instanceof Request ? input.url : input));
    throw new TypeError("no network in the styled reveal lane");
  });
  ffmpegAvailable = await have("ffmpeg");
  await fsp.mkdir(ROOT, { recursive: true });
}, 60_000);
afterAll(async () => {
  vi.unstubAllGlobals();
  for (const flag of ENCODER_FLAGS) __setExportFlag(flag, true);
  await resetE2EDocuments();
  await fsp.rm(ROOT, { recursive: true, force: true }).catch(() => undefined);
  for (const d of speechDirs)
    await fsp.rm(d, { recursive: true, force: true }).catch(() => undefined);
  expect(fetched, "a case reached for the network").toEqual([]);
});

const log = (line: string): void => console.log(`[qa-b480] ${line}`); // eslint-disable-line no-console

/** A fresh project at 640x360, 30 fps (or `fps`), with a black clip of `seconds` (with a tone: it has sound) on its
 *  video track, as a person has before asking for a caption. */
async function project(
  name: string,
  seconds = 5,
  fps = FPS,
): Promise<{ ctx: ClientToolContext; ref: string; dir: string }> {
  const dir = path.join(ROOT, name);
  await fsp.mkdir(dir, { recursive: true });
  const ctx = mkCtx(dir);
  await openE2EDoc(dir);
  await ensureTimeline(ctx.store);
  await applyOp(ctx.store, "canvas", (tl) => {
    tl.canvas = { ...tl.canvas, width: W, height: H, fps };
  });
  const bed = await srcSolid(path.join(dir, "bed.mp4"), {
    color: "black",
    w: W,
    h: H,
    dur: seconds,
    freq: 220,
  });
  const ref = await libRef(ctx, bed, "video");
  const placed = (await addClipsTool(
    { entries: [{ media_ref: ref, timeline_in: 0 }] },
    ctx,
  )) as Rec;
  expect(placed.ok, JSON.stringify(placed)).toBe(true);
  return { ctx, ref, dir };
}

/** The assistant's add_text_clips call; the new clip's id. */
async function addText(ctx: ClientToolContext, entry: Rec): Promise<string> {
  const r = (await addTextClipsTool({ entries: [entry] }, ctx)) as Rec;
  expect(r.ok, JSON.stringify(r)).toBe(true);
  return (r.created as Array<{ clip_id: string }>)[0].clip_id;
}

/** Export through the app's export tool and wait for the file, as the chat does. */
async function exported(ctx: ClientToolContext, name: string): Promise<string> {
  const res = (await exportTimelineTool({ name }, ctx)) as Rec;
  expect(res.ok, JSON.stringify(res)).toBe(true);
  const ended = await whenExportEnds(String(res.job_id));
  expect(ended?.state, String(ended?.error)).toBe("done");
  // On the processor's normal setting (ENCODER_FLAGS): a record names its encoder only when it is another one.
  expect(ended?.encoder, `${name} ran on ${ended?.encoder} (${ended?.reason})`).toBeUndefined();
  return ctx.store.exportPath(`${name}.mp4`);
}

/** Frames [from, to) of an exported file, decoded in colour: kept on disk (raw), with each frame's ink in memory. */
interface Series {
  name: string;
  raw: string;
  v: Uint8Array[];
  at: number[];
}
const series: Series[] = [];
afterEach(async () => {
  for (const s of series.splice(0)) await fsp.rm(s.raw, { force: true }).catch(() => undefined);
});

async function seriesOf(
  file: string,
  from: number,
  to: number,
  name: string,
  settle = 0,
): Promise<Series> {
  const raw = path.join(ROOT, `${name}-${Math.random().toString(36).slice(2)}.rgb`);
  await ff([
    ...["-y", "-v", "error", "-i", file],
    ...["-vf", `select=between(n\\,${from}\\,${to - 1})`, "-fps_mode", "passthrough"],
    ...["-f", "rawvideo", "-pix_fmt", "rgb24", raw],
  ]);
  expect((await fsp.stat(raw)).size, `${name}: frames ${from}..${to - 1}`).toBe(
    (to - from) * FRAME,
  );
  const v: Uint8Array[] = [];
  const prints: string[] = [];
  const h = await fsp.open(raw, "r");
  try {
    const buf = Buffer.alloc(FRAME);
    for (let i = 0; i < to - from; i++) {
      await h.read(buf, 0, FRAME, i * FRAME);
      v.push(valueOf(buf));
      prints.push(createHash("sha1").update(buf).digest("hex").slice(0, 16));
    }
  } finally {
    await h.close();
  }
  const s: Series = { name, raw, v, at: arrivals(v, settle) };
  series.push(s);
  await keepNote(name, { from, to, arrivals: s.at, ink: v.map((f) => inkOf(f)), frames: prints });
  return s;
}

async function rgbOf(s: Series, i: number): Promise<Uint8Array> {
  const h = await fsp.open(s.raw, "r");
  try {
    const buf = Buffer.alloc(FRAME);
    await h.read(buf, 0, FRAME, i * FRAME);
    if (KEEP) {
      await fsp.mkdir(KEEP, { recursive: true });
      await fsp.writeFile(
        path.join(KEEP, `${s.name}@f${i}.png`),
        encodePng({ w: W, h: H, rgb: buf }),
      );
    }
    return new Uint8Array(buf);
  } finally {
    await h.close();
  }
}

/** Every frame of an exported file, decoded in colour, as one hash a frame (ffmpeg's framemd5). */
async function frameHashes(file: string): Promise<string[]> {
  const out = path.join(ROOT, `${path.basename(file)}-${Math.random().toString(36).slice(2)}.md5`);
  await ff([
    ...["-y", "-v", "error", "-i", file],
    ...["-map", "0:v:0", "-pix_fmt", "rgb24", "-f", "framemd5", out],
  ]);
  return (await fsp.readFile(out, "utf8"))
    .split(/\r?\n/)
    .filter((line) => line.trim() !== "" && !line.startsWith("#"))
    .map((line) => line.slice(line.lastIndexOf(",") + 1).trim());
}

async function keepNote(name: string, note: unknown): Promise<void> {
  if (!KEEP) return;
  await fsp.mkdir(KEEP, { recursive: true });
  await fsp.writeFile(path.join(KEEP, `${name}.json`), JSON.stringify(note));
}

/** One caption on a fresh project, exported and read. */
async function captionOf(
  name: string,
  entry: Rec,
  seconds = 5,
  settle = 0,
  fps = FPS,
): Promise<Series> {
  const { ctx } = await project(name, seconds, fps);
  await addText(ctx, entry);
  return seriesOf(
    await exported(ctx, name),
    Number(entry.timeline_in),
    Number(entry.timeline_out),
    name,
    settle,
  );
}

/** Where each of `words` words starts, in frames from the caption's start, when the caption's time is shared evenly. */
const evenStarts = (frames: number, words: number): number[] =>
  Array.from({ length: words }, (_, k) => Math.round((k * frames) / words));

/** The same words with no look of their own: every run's `style` and `emphasis` taken off. */
function plainOf(entry: Rec): Rec {
  const content = Array.isArray(entry.content)
    ? (entry.content as Rec[]).map((run) => {
        const rest = { ...run };
        delete rest.style;
        delete rest.emphasis;
        return rest;
      })
    : entry.content;
  return { ...entry, content };
}

/** The same styled line with no build: drawn whole, the hero still marked as the caption's emphasis says. */
function wholeOf(entry: Rec): Rec {
  const anim = (entry.animation ?? {}) as Rec;
  const rest = { ...entry };
  delete rest.animation;
  return anim.emphasis ? { ...rest, animation: { emphasis: anim.emphasis } } : rest;
}

// ---------------------------------------------------------------------------------------------------------------
// The rule every styled word-by-word caption is held to.

interface StyledOpts {
  /** Only the words' colours differ from the plain caption (no face, size, mark or ring of their own): every frame of
   *  the two must then light the same pixels. */
  sameShape?: boolean;
  /** Steps whose word is drawn bigger than the plain one (a pop hero): the ink it adds, against the plain step's. */
  bigger?: number[];
  /** The step whose word is underlined: it reaches lower than the plain word, and nothing before it does. */
  underlined?: number;
  /** Looks a step must show at least this many pixels of (an outline ring in its colour). */
  mustShow?: Array<{ step: number; look: Look; px: number }>;
  seconds?: number;
}

/** Each step of `s` (an arrival), read at its last frame, when it has settled: what it adds is its word, in its look
 *  (`steps[k]`: the looks word k's new pixels are drawn in), and no look shows before the first word that wears it. */
async function expectSteps(
  name: string,
  s: Series,
  steps: Look[][],
  mustShow: StyledOpts["mustShow"] = [],
): Promise<void> {
  let before: Uint8Array = new Uint8Array(FRAME);
  const seen: string[] = [];
  const firstStepOf = (look: Look) => steps.findIndex((st) => st.includes(look));
  expect(s.at.length, `${name}: words arrive at frames ${JSON.stringify(s.at)}`).toBe(steps.length);
  for (const [k, at] of s.at.entries()) {
    const last = (s.at[k + 1] ?? s.v.length) - 1;
    const now = await rgbOf(s, last);
    const got = looksGained(before, now);
    const inLook = steps[k].reduce((n, l) => n + (got.by[l] ?? 0), 0);
    const all = looksIn(now);
    seen.push(
      `step ${k + 1} (frames ${at}..${last}): adds ${JSON.stringify(got.by)} at x ${got.x0}..${got.x1}; shows ${JSON.stringify(counts(all))}`,
    );
    const where = `${name}: ${seen.join("; ")}`;
    expect(got.n, `${where}: step ${k + 1} adds a word`).toBeGreaterThan(30);
    expect(inLook / got.n, `${where}: step ${k + 1} adds its word in ${steps[k]}`).toBeGreaterThan(
      0.8,
    );
    for (const look of ALL_LOOKS)
      if (firstStepOf(look) > k || firstStepOf(look) < 0)
        expect(all[look].n, `${where}: no ${look} before the word that wears it`).toBeLessThan(6);
    for (const m of mustShow)
      if (m.step === k)
        expect(got.by[m.look] ?? 0, `${where}: step ${k + 1} shows ${m.look}`).toBeGreaterThan(
          m.px,
        );
    before = now;
  }
  log(`${name}: ${seen.join("; ")}`);
}

/** A styled word-by-word caption reveals exactly as the same words without their looks (the same frames), each step
 *  bringing its word in its look (`steps[k]`: the looks word k's new pixels are drawn in), no look before the first
 *  word that wears it, and the last picture is the whole styled line. */
async function expectStyledReveal(
  name: string,
  entry: Rec,
  steps: Look[][],
  opts: StyledOpts = {},
): Promise<void> {
  const seconds = opts.seconds ?? 5;
  const s = await captionOf(name, entry, seconds);
  const p = await captionOf(`${name}-plain`, plainOf(entry), seconds);
  const report = `${name}: words arrive at frames ${JSON.stringify(s.at)}; the same words without their looks at ${JSON.stringify(p.at)}`;
  log(report);
  expect(p.at.length, `${report}: the plain caption reveals ${steps.length} words`).toBe(
    steps.length,
  );
  expect(s.at, `${report}: the styled caption reveals on the same frames`).toEqual(p.at);
  await expectSteps(name, s, steps, opts.mustShow);

  if (opts.sameShape)
    for (let f = 0; f < s.v.length; f++)
      expectSameInk(`${name}: frame ${f}, against the plain caption`, s.v[f], p.v[f]);
  for (const k of opts.bigger ?? []) {
    const end = (p.at[k + 1] ?? p.v.length) - 1;
    const prior = k ? (p.at[k] ?? 0) - 1 : -1;
    const blank = new Uint8Array(W * H);
    const sAdds = gained(prior >= 0 ? s.v[prior] : blank, s.v[end]);
    const pAdds = gained(prior >= 0 ? p.v[prior] : blank, p.v[end]);
    log(`${name}: step ${k + 1} adds ${sAdds} px, the plain word ${pAdds}`);
    expect(sAdds, `${name}: step ${k + 1} is drawn bigger than the plain word`).toBeGreaterThan(
      pAdds * 1.2,
    );
  }
  if (opts.underlined !== undefined) {
    const u = opts.underlined;
    for (const [k] of s.at.entries()) {
      const end = (s.at[k + 1] ?? s.v.length) - 1;
      const [sy, py] = [inkOf(s.v[end]).y1, inkOf(p.v[end]).y1];
      log(`${name}: step ${k + 1} reaches down to y ${sy}, the plain caption to ${py}`);
      if (k < u)
        expect(sy, `${name}: no underline before step ${u + 1}`).toBeLessThanOrEqual(py + 1);
      else expect(sy, `${name}: the underline from step ${u + 1} on`).toBeGreaterThan(py + 1);
    }
  }

  // The last picture: every word, each in the look the whole line draws it in. A run of several words written with its
  // own space at an end (" subscribe now", "Like and ") is revealed as the plain caption reads it, one space between
  // words, while the whole line puts a space next to the run's own (two: a few pixels wider). There the line may be
  // narrower by those spaces; everywhere else the last picture is the whole line's.
  const whole = await captionOf(`${name}-whole`, wholeOf(entry), seconds);
  const n = s.v.length - 1;
  const [sEnd, wEnd] = [await rgbOf(s, n), await rgbOf(whole, n)];
  const [sl, wl] = [counts(looksIn(sEnd)), counts(looksIn(wEnd))];
  const [si, wi] = [inkOf(s.v[n]), inkOf(whole.v[n])];
  const d = apart(s.v[n], whole.v[n]);
  const spaced = spacedRuns(entry);
  const end = `${name}: the last frame shows ${JSON.stringify(sl)} at x ${si.x0}..${si.x1}, the whole styled line ${JSON.stringify(wl)} at x ${wi.x0}..${wi.x1}; ${d} pixels apart; ${spaced} run end(s) with a space of their own beside another run`;
  log(end);
  // Where the spacing differs, every glyph sits at another place against the encoder's colour grid (it keeps colour
  // for blocks of 2x2 pixels), so the count of each look's pixels moves more than when the picture is the same.
  const slack = spaced ? 0.25 : 0.1;
  for (const look of ALL_LOOKS)
    expect(Math.abs((sl[look] ?? 0) - (wl[look] ?? 0)), `${end}: ${look}`).toBeLessThanOrEqual(
      10 + (wl[look] ?? 0) * slack,
    );
  expect(Math.abs(si.y0 - wi.y0), `${end}: the same line height`).toBeLessThanOrEqual(2);
  expect(Math.abs(si.y1 - wi.y1), `${end}: the same line height`).toBeLessThanOrEqual(2);
  if (spaced) {
    const narrower = wi.x1 - wi.x0 - (si.x1 - si.x0);
    expect(narrower, `${end}: narrower by the doubled spaces only`).toBeGreaterThanOrEqual(0);
    expect(narrower, `${end}: narrower by the doubled spaces only`).toBeLessThanOrEqual(
      14 * spaced,
    );
  } else expect(d, `${end}: the whole line's picture`).toBeLessThanOrEqual(30 + wi.n * 0.03);
}

/** How many run ends the whole line draws with two spaces: a run of several words with a space of its own at an end
 *  that meets another run. */
function spacedRuns(entry: Rec): number {
  const runs = Array.isArray(entry.content) ? (entry.content as Array<{ text: string }>) : [];
  let n = 0;
  runs.forEach((r, i) => {
    if (!r.text.trim().includes(" ")) return;
    if (i > 0 && r.text !== r.text.trimStart()) n++;
    if (i < runs.length - 1 && r.text !== r.text.trimEnd()) n++;
  });
  return n;
}

const EMPH = (look: Look) => ({ kind: "color", color: HEX[look] });

describe.skipIf(!process.env.VITEST)(
  "word-by-word captions whose runs carry their own look, in the exported file (art-daddy/backlog#480)",
  () => {
    // --- 2. Styles: each word arrives at its time, in its run's look, and no word early or late. ---

    it("a coloured run next to a plain run: the red words, then the white ones, each at its time", async () => {
      if (!ffmpegAvailable) return;
      await expectStyledReveal(
        "coloured-and-plain",
        {
          timeline_in: 0,
          timeline_out: 150,
          content: [{ text: "Like and", style: { color: HEX.red } }, { text: " subscribe now" }],
          animation: { preset: "word-reveal" },
        },
        [["red"], ["red"], ["white"], ["white"]],
        { sameShape: true },
      );
    }, 300_000);

    it("two runs in their own looks (a colour; a colour and another face)", async () => {
      if (!ffmpegAvailable) return;
      await expectStyledReveal(
        "two-styled-runs",
        {
          timeline_in: 0,
          timeline_out: 150,
          content: [
            { text: "Big sale", style: { color: HEX.green } },
            { text: " ends today", style: { color: HEX.blue, font: "Anton" } },
          ],
          animation: { build: "word-by-word" },
        },
        [["green"], ["green"], ["blue"], ["blue"]],
      );
    }, 300_000);

    it("a hero word in the middle (emphasis in a colour), as the assistant spaces the runs", async () => {
      if (!ffmpegAvailable) return;
      await expectStyledReveal(
        "hero-middle",
        {
          timeline_in: 0,
          timeline_out: 150,
          content: [{ text: "Only " }, { text: "$9", emphasis: true }, { text: " today" }],
          animation: { preset: "word-reveal", emphasis: EMPH("yellow") },
        },
        [["white"], ["yellow"], ["white"]],
        { sameShape: true },
      );
    }, 300_000);

    it("a hero word that pops (the eval's reference call: kind pop, a colour, scale 1.3) arrives bigger at its time", async () => {
      if (!ffmpegAvailable) return;
      await expectStyledReveal(
        "hero-pop",
        {
          timeline_in: 0,
          timeline_out: 150,
          content: [{ text: "Only " }, { text: "$9", emphasis: true }, { text: " today" }],
          animation: {
            build: "word-by-word",
            emphasis: { kind: "pop", color: HEX.yellow, scale: 1.3 },
          },
        },
        [["white"], ["white"], ["white"]],
        { bigger: [1] },
      );
    }, 300_000);

    it("a box-invert hero: its ring in the emphasis colour arrives with it, not before", async () => {
      if (!ffmpegAvailable) return;
      await expectStyledReveal(
        "hero-box-invert",
        {
          timeline_in: 0,
          timeline_out: 150,
          content: [{ text: "Like " }, { text: "and", emphasis: true }, { text: " subscribe" }],
          // An outline of its own, so the inverted hero (black glyphs, the ring in the emphasis colour) has a ring.
          style: { outline: { color: "#000000", width: 3 } },
          animation: { preset: "word-reveal", emphasis: { kind: "box-invert", color: HEX.yellow } },
        },
        [["white"], ["yellow"], ["white"]],
        { mustShow: [{ step: 1, look: "yellow", px: 30 }] },
      );
    }, 300_000);

    it("a run that sets only its colour keeps the caption's face, size, case and outline", async () => {
      if (!ffmpegAvailable) return;
      await expectStyledReveal(
        "inherited",
        {
          timeline_in: 0,
          timeline_out: 150,
          content: [{ text: "Like and " }, { text: "subscribe", style: { color: HEX.yellow } }],
          style: {
            font: "Anton",
            size: 40,
            case: "upper",
            color: HEX.white,
            outline: { color: "#000000", width: 3 },
          },
          animation: { preset: "word-reveal" },
        },
        [["white"], ["white"], ["yellow"]],
        { sameShape: true },
      );
    }, 300_000);

    it("a run with its own outline: the ring comes with its word, not before", async () => {
      if (!ffmpegAvailable) return;
      await expectStyledReveal(
        "run-outline",
        {
          timeline_in: 0,
          timeline_out: 150,
          content: [
            { text: "Like and " },
            { text: "subscribe", style: { outline: { color: HEX.red, width: 3 } } },
          ],
          animation: { preset: "word-reveal" },
        },
        [["white"], ["white"], ["white", "red"]],
        { mustShow: [{ step: 2, look: "red", px: 40 }] },
      );
    }, 300_000);

    it("a run underlined: the underline comes with its word, not before", async () => {
      if (!ffmpegAvailable) return;
      await expectStyledReveal(
        "run-underline",
        {
          timeline_in: 0,
          timeline_out: 150,
          content: [{ text: "Like and " }, { text: "subscribe", style: { underline: true } }],
          animation: { preset: "word-reveal" },
        },
        [["white"], ["white"], ["white"]],
        { underlined: 2 },
      );
    }, 300_000);

    it("a boxed caption with a coloured run: each word arrives in its look on the box", async () => {
      if (!ffmpegAvailable) return;
      // A dark box (not ink here) so each word's own pixels can be read on it.
      await expectStyledReveal(
        "boxed-caption",
        {
          timeline_in: 0,
          timeline_out: 150,
          content: [{ text: "Like and " }, { text: "subscribe", style: { color: HEX.red } }],
          style: { box: { color: "#202020", opacity: 1, padding: 8 }, color: HEX.white },
          animation: { preset: "word-reveal" },
        },
        [["white"], ["white"], ["red"]],
        { sameShape: true },
      );
    }, 300_000);

    it("a run with a box of its own: its words still arrive one at a time, in the caption's look", async () => {
      if (!ffmpegAvailable) return;
      // A run's own `box` is accepted by the tool; the export draws no box per run (only the caption's), whole or
      // revealed: the reveal is held to the whole line it ends on.
      await expectStyledReveal(
        "run-box",
        {
          timeline_in: 0,
          timeline_out: 150,
          content: [
            { text: "Like and " },
            { text: "subscribe", style: { box: { color: HEX.blue, opacity: 1 } } },
          ],
          animation: { preset: "word-reveal" },
        },
        [["white"], ["white"], ["white", "blue"]],
      );
    }, 300_000);

    // --- 6. Many runs (the review of art-daddy/artdaddy#145, 8 Dec): every run's centiseconds are rounded, and the
    // rounded runs can add up past the caption. 60 one-word runs over 441 frames at 30 fps take 25 cs each (1500 cs in
    // a 1470 cs caption), so the sixtieth word was due after the caption's end and never drawn. The caption must still
    // end on its whole line. The hero is the last word, the one at risk. ---

    const SIXTY = Array.from(
      { length: 60 },
      (_, i) => ["go", "on", "we", "up", "to", "me", "be", "do", "so", "no"][i % 10],
    );
    it.each([
      ["with a hero (the review's repro)", true],
      ["with no look of their own (art-daddy/backlog#479)", false],
    ] as const)(
      "sixty one-word runs %s over 441 frames end on the whole line",
      async (how, hero) => {
        if (!ffmpegAvailable) return;
        const name = `sixty-${hero ? "hero" : "plain"}`;
        const entry = {
          timeline_in: 0,
          timeline_out: 441,
          content: SIXTY.map((text, i) => (hero && i === 59 ? { text, emphasis: true } : { text })),
          style: { size: 14 },
          animation: {
            preset: "word-reveal",
            ...(hero ? { emphasis: EMPH("yellow") } : {}),
          },
        };
        const tail = async (label: string, e: Rec): Promise<Series> => {
          const { ctx } = await project(label, 15);
          await addText(ctx, e);
          return seriesOf(await exported(ctx, label), 436, 441, label);
        };
        const s = await tail(name, entry);
        const whole = await tail(`${name}-whole`, wholeOf(entry));
        const lacks = gained(s.v[4], whole.v[4]);
        const [sl, wl] = [
          counts(looksIn(await rgbOf(s, 4))),
          counts(looksIn(await rgbOf(whole, 4))),
        ];
        const report = `${name} (${how}): the caption's last frame (440) shows ${JSON.stringify(sl)}, the whole line ${JSON.stringify(wl)}; it lacks ${lacks} px of the whole line`;
        log(report);
        expect(inkOf(whole.v[4]).n, `${report}: the whole line drew`).toBeGreaterThan(500);
        expect(lacks, report).toBeLessThan(WORD_PX);
        if (hero) expect(sl.yellow ?? 0, `${report}: the hero, last, in yellow`).toBeGreaterThan(8);
      },
      300_000,
    );

    // --- 6b. The same project exported twice draws the same picture however busy the PC was (art-daddy/backlog#989).
    // The app reads an export's encoder off the times this PC took over the exports of its kind before it
    // (ENCODER_FLAGS), so a busy PC is stood in for by its time: the quiet export's own time made two minutes, which for
    // 15 s of video is over the minute and the promised time and far short of the 20 minutes a person is asked about. ---

    it("the sixty-word hero exported again after this PC took two minutes over it: the same frames, the hero in yellow", async () => {
      if (!ffmpegAvailable) return;
      const entry = {
        timeline_in: 0,
        timeline_out: 441,
        content: SIXTY.map((text, i) => (i === 59 ? { text, emphasis: true } : { text })),
        style: { size: 14 },
        animation: { preset: "word-reveal", emphasis: EMPH("yellow") },
      };
      const { ctx } = await project("sixty-again", 15);
      await addText(ctx, entry);
      const remembered = useExportJob.getState().calibrations;
      const settled = async () => {
        await whenExportsSettle();
        await whenExportTelemetrySettles();
      };
      try {
        // As on a PC with no export of this kind behind it: the first export runs as a quiet PC runs it.
        useExportJob.setState({ calibrations: [] });
        const quiet = await exported(ctx, "sixty-again-quiet");
        await settled();
        const learnt = useExportJob.getState().calibrations;
        expect(learnt.length, "the quiet export taught this PC its time").toBeGreaterThan(0);
        useExportJob.setState({ calibrations: learnt.map((c) => ({ ...c, elapsedSeconds: 120 })) });
        const busy = await exported(ctx, "sixty-again-busy");
        const [q, b] = [await frameHashes(quiet), await frameHashes(busy)];
        const [ql, bl] = [
          counts(looksIn(await rgbOf(await seriesOf(quiet, 436, 441, "sixty-again-quiet"), 4))),
          counts(looksIn(await rgbOf(await seriesOf(busy, 436, 441, "sixty-again-busy"), 4))),
        ];
        const differ = q.filter((hash, i) => hash !== b[i]).length;
        const report = `sixty-again: frame 440 shows ${JSON.stringify(ql)} exported quiet, ${JSON.stringify(bl)} after two minutes; ${differ} of ${q.length} frames differ`;
        log(report);
        expect(ql.yellow ?? 0, `${report}: the hero, last, in yellow`).toBeGreaterThan(8);
        expect(b.length, report).toBe(q.length);
        expect(differ, report).toBe(0);
      } finally {
        await settled();
        useExportJob.setState({ calibrations: remembered });
      }
    }, 300_000);

    // --- 7. A caption that starts after frame 0, its words timed by their own times, as add_captions writes them (the
    // confirm of round 2, 8 Dec): the caption's start was floored a centisecond early (69 / 60 s is
    // 114.99999999999999 cs), and a word starting on a frame came on the frame before. At 60 fps over [69, 129) the
    // three 20-frame words come on at frames 69, 89 and 109; the hero twin on the same frames, yellow only from its
    // own. ---

    it.each([
      ["with no look of their own", false],
      ["with the last a hero", true],
    ] as const)(
      "a caption from frame 69 at 60 fps, three 20-frame words timed by their own times, each on its own frame (%s)",
      async (how, hero) => {
        if (!ffmpegAvailable) return;
        const name = `late-start-60fps-${hero ? "hero" : "plain"}`;
        const entry = {
          timeline_in: 69,
          timeline_out: 129,
          content: ["Every", "word", "counts"].map((text, i) => ({
            text,
            t_in: (20 * i) / 60,
            t_out: (20 * i + 20) / 60,
            ...(hero && i === 2 ? { emphasis: true } : {}),
          })),
          animation: { preset: "word-reveal", ...(hero ? { emphasis: EMPH("yellow") } : {}) },
        };
        const s = await captionOf(name, entry, 3, 0, 60);
        const report = `${name} (${how}): words arrive at timeline frames ${JSON.stringify(s.at.map((f) => 69 + f))}`;
        log(report);
        expect(s.at, `${report}; each is due on its own frame: 69, 89, 109`).toEqual([0, 20, 40]);
        if (hero) await expectSteps(name, s, [["white"], ["white"], ["yellow"]]);
      },
      300_000,
    );
  },
);

// ---------------------------------------------------------------------------------------------------------------
// 1. The assistant's usual case: add_captions over real speech, a hero word in each caption, the word-reveal preset.

const speechDirs: string[] = [];
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

/** A project in the temp folder (from there the app finds the speech model already on this PC), the committed
 *  recording under a black clip, captioned by add_captions with `args` as the assistant calls it, and exported. */
async function spokenCaptions(label: string, args: Rec): Promise<{ caps: Rec[]; file: string }> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), `artdaddy-qa-b480-${label}-`));
  speechDirs.push(dir);
  const ctx = mkCtx(dir);
  await openE2EDoc(dir);
  await ensureTimeline(ctx.store);
  await applyOp(ctx.store, "canvas", (tl) => {
    tl.canvas = { ...tl.canvas, width: W, height: H, fps: FPS };
  });
  const bed = await srcSolid(path.join(dir, "bed.mp4"), { color: "black", w: W, h: H, dur: 11 });
  const placed = (await addClipsTool(
    {
      entries: [
        { media_ref: await libRef(ctx, bed, "video"), timeline_in: 0 },
        { media_ref: await libRef(ctx, SPOKEN, "audio"), timeline_in: 0 },
      ],
    },
    ctx,
  )) as Rec;
  expect(placed.ok, JSON.stringify(placed)).toBe(true);
  // The words first, as the speech lane does: on a slow PC add_captions answers "still being transcribed" and the
  // agent asks again, so it is asked again here too.
  const words = (await getTranscriptTool({}, ctx)) as Rec;
  expect(words.ok, JSON.stringify(words).slice(0, 400)).toBe(true);
  let r: Rec = {};
  for (let i = 0; i < 60; i++) {
    r = (await addCaptionsTool(args, ctx)) as Rec;
    if (!r.pending) break;
    await sleep(5000);
  }
  expect(r.ok, JSON.stringify(r).slice(0, 600)).toBe(true);
  const tl = await loadTimeline(ctx.store);
  const caps = tl.tracks
    .flatMap((t) => t.clips ?? [])
    .filter((c) => c.kind === "text")
    .sort((a, b) => Number(a.timeline_in) - Number(b.timeline_in)) as Rec[];
  return { caps, file: await exported(ctx, label) };
}

describe.skipIf(!process.env.VITEST)("the assistant's styled captions over real speech", () => {
  it.skipIf(!realSpeech)(
    "add_captions over real speech, a hero word and the word-reveal preset: each word at its time, the hero in its colour",
    async () => {
      if (!ffmpegAvailable) return;
      const hero = await spokenCaptions("speech-hero", {
        hero: "longest",
        animation: { preset: "word-reveal", emphasis: EMPH("yellow") },
      });
      const plain = await spokenCaptions("speech-plain", { animation: { preset: "word-reveal" } });
      const said = (cs: Rec[]) =>
        cs.map((c) => (c.content as Array<{ text: string }>).map((w) => w.text.trim()).join(" "));
      log(`real speech captions: ${JSON.stringify(hero.caps.map((c) => c.content))}`);
      expect(said(hero.caps), "the same captions with and without a hero").toEqual(
        said(plain.caps),
      );
      expect(hero.caps.length, "captions made from the speech").toBeGreaterThan(1);
      await expectHeroReveal("speech", hero.file, plain.file, hero.caps);
    },
    600_000,
  );
});

/** Each caption of `caps` (exported with its hero in `heroFile`, and with no hero in `plainFile`) shows the same words
 *  on the same frames in both, word by word; the hero is yellow whenever it shows and absent before. */
async function expectHeroReveal(
  label: string,
  heroFile: string,
  plainFile: string,
  caps: Rec[],
): Promise<void> {
  const said = (c: Rec) =>
    (c.content as Array<{ text: string }>).map((w) => w.text.trim()).join(" ");
  for (const [i, cap] of caps.entries()) {
    const [tin, tout] = [Number(cap.timeline_in), Number(cap.timeline_out)];
    const s = await seriesOf(heroFile, tin, tout, `${label}-hero-${i}`);
    const p = await seriesOf(plainFile, tin, tout, `${label}-plain-${i}`);
    const runs = cap.content as Array<{ text: string; emphasis?: boolean }>;
    const heroWord = runs.find((w) => w.emphasis === true)?.text ?? "";
    const report = `${label} caption ${i} ${JSON.stringify(said(cap))} (hero ${JSON.stringify(heroWord)}): words arrive at ${JSON.stringify(s.at)}, without the hero at ${JSON.stringify(p.at)}`;
    log(report);
    expect(heroWord, `${report}: a hero is marked`).not.toBe("");
    // The same words at the same frames: only the hero's colour differs.
    expect(s.at, report).toEqual(p.at);
    expect(s.at.length, `${report}: it reveals, not the whole line at once`).toBeGreaterThan(1);
    for (let f = 0; f < s.v.length; f++)
      expectSameInk(`${report}: frame ${f}, against the caption without its hero`, s.v[f], p.v[f]);
    // The hero, where the whole caption puts it, is yellow whenever it shows and absent before.
    const end = looksIn(await rgbOf(s, s.v.length - 1));
    const box = {
      x0: end.yellow.x0 - 2,
      x1: end.yellow.x1 + 2,
      y0: end.yellow.y0 - 2,
      y1: end.yellow.y1 + 2,
    };
    expect(end.yellow.n, `${report}: the hero in yellow at the caption's end`).toBeGreaterThan(30);
    expect(end.white.n, `${report}: the other words in white`).toBeGreaterThan(30);
    for (const [k, at] of s.at.entries()) {
      const last = (s.at[k + 1] ?? s.v.length) - 1;
      let heroInk = 0;
      for (let q = 0; q < W * H; q++) {
        const [x, y] = [q % W, Math.floor(q / W)];
        if (x >= box.x0 && x <= box.x1 && y >= box.y0 && y <= box.y1 && p.v[last][q] > 160)
          heroInk++;
      }
      const frame = await rgbOf(s, last);
      const [here, all] = [looksIn(frame, box), looksIn(frame)];
      const step = `${report}; step ${k + 1} (frames ${at}..${last}): the caption without its hero has ${heroInk} px where the hero goes; this one ${JSON.stringify(counts(here))} there, ${JSON.stringify(counts(all))} in all`;
      log(step);
      if (heroInk > 30) {
        expect(here.yellow.n, `${step}: the hero shows in yellow`).toBeGreaterThan(30);
        expect(here.white.n, `${step}: the hero is not white`).toBeLessThan(here.yellow.n * 0.2);
      } else expect(all.yellow.n, `${step}: no yellow before the hero`).toBeLessThan(6);
    }
  }
}

// ---------------------------------------------------------------------------------------------------------------
// 3. Unchanged: captions that are not styled word by word draw as they did (their frames are compared with client
// staging's, ARTDADDY_QA_FRAMES); each case also holds the rule it draws by.

const STYLED_RUNS = [
  { text: "Like", style: { color: HEX.red } },
  { text: " and" },
  { text: " subscribe", emphasis: true },
];

describe.skipIf(!process.env.VITEST)("captions this change leaves as they were", () => {
  it.each([
    ["a plain word-by-word caption on one run", [{ text: "Like and subscribe!" }]],
    ["a plain word-by-word caption written as a string", "Like and subscribe!"],
    ["one word per item", [{ text: "Like" }, { text: "and" }, { text: "subscribe!" }]],
  ] as const)(
    "%s reveals a word at a time",
    async (label, content) => {
      if (!ffmpegAvailable) return;
      const name = `unchanged-${label.replace(/[^a-z]+/gi, "-").toLowerCase()}`;
      const s = await captionOf(name, {
        timeline_in: 0,
        timeline_out: 150,
        content,
        animation: { preset: "word-reveal" },
      });
      log(`${name}: words arrive at ${JSON.stringify(s.at)}`);
      expect(s.at.length, name).toBe(3);
      s.at.forEach((f, k) =>
        expect(
          Math.abs(f - evenStarts(150, 3)[k]),
          `${name}: ${JSON.stringify(s.at)}`,
        ).toBeLessThanOrEqual(1),
      );
    },
    180_000,
  );

  it.each([
    ["append", { build: "append" }, 0],
    ["typewriter", { preset: "typewriter" }, 0],
    ["pop-in", { preset: "pop-in" }, 8],
    ["no animation", {}, 0],
  ] as const)(
    "styled runs (a coloured run, a hero) under %s: the whole line at once, each run in its look",
    async (label, animation, settle) => {
      if (!ffmpegAvailable) return;
      const name = `unchanged-styled-${label.replace(/[^a-z]+/gi, "-").toLowerCase()}`;
      const s = await captionOf(
        name,
        {
          timeline_in: 0,
          timeline_out: 150,
          content: STYLED_RUNS,
          animation: { ...animation, emphasis: EMPH("yellow") },
        },
        5,
        settle,
      );
      const end = counts(looksIn(await rgbOf(s, 149)));
      const report = `${name}: arrivals ${JSON.stringify(s.at)}; the last frame shows ${JSON.stringify(end)}`;
      log(report);
      expect(s.at.length, `${report}: drawn in one piece`).toBe(1);
      for (const look of ["red", "white", "yellow"] as const)
        expect(end[look] ?? 0, `${report}: ${look}`).toBeGreaterThan(30);
    },
    180_000,
  );

  it("styled runs under the karaoke preset: every word shows from the start", async () => {
    if (!ffmpegAvailable) return;
    const s = await captionOf("unchanged-styled-karaoke", {
      timeline_in: 0,
      timeline_out: 150,
      content: STYLED_RUNS,
      animation: { preset: "karaoke" },
    });
    const [first, last] = [inkOf(s.v[0], 40), inkOf(s.v[149], 40)];
    const report = `unchanged-styled-karaoke: x ${first.x0}..${first.x1} at frame 0, ${last.x0}..${last.x1} at 149`;
    log(report);
    expect(first.x1 - first.x0, report).toBeGreaterThan(100);
    expect(Math.abs(first.x1 - last.x1), report).toBeLessThanOrEqual(2);
    expect(Math.abs(first.x0 - last.x0), report).toBeLessThanOrEqual(2);
  }, 180_000);

  it("styled runs under the phrase-chunks preset: one chunk at a time", async () => {
    if (!ffmpegAvailable) return;
    const s = await captionOf("unchanged-styled-phrase-chunks", {
      timeline_in: 0,
      timeline_out: 150,
      content: STYLED_RUNS,
      animation: { preset: "phrase-chunks", emphasis: EMPH("yellow") },
    });
    const looks = await Promise.all(
      [25, 75, 125].map(async (f) => counts(looksIn(await rgbOf(s, f)))),
    );
    const [a, b, c] = [s.v[25], s.v[75], s.v[125]];
    const report = `unchanged-styled-phrase-chunks: frames 25, 75, 125 show ${JSON.stringify(looks)}; ${apart(a, b)} and ${apart(b, c)} pixels apart`;
    log(report);
    for (const f of [a, b, c]) expect(inkOf(f).n, report).toBeGreaterThan(30);
    expect(apart(a, b), `${report}: the chunk changes`).toBeGreaterThan(100);
    expect(apart(b, c), `${report}: the chunk changes`).toBeGreaterThan(100);
  }, 180_000);
});

// ---------------------------------------------------------------------------------------------------------------
// 4. Editing: update_text, undo and redo; what inspect_timeline shows the agent; a section export.

/** "Like and" in red, then the hero "subscribe" in the emphasis colour, word by word over [0, 150). */
const LIKE_STYLED = {
  timeline_in: 0,
  timeline_out: 150,
  content: [
    { text: "Like and", style: { color: HEX.red } },
    { text: " subscribe", emphasis: true },
  ],
  animation: { preset: "word-reveal", emphasis: EMPH("yellow") },
};
/** Where LIKE_STYLED's words start: "Like" and "and" share the first run's 2.5 s, "subscribe" has the second. */
const LIKE_STARTS = [0, 38, 75];

describe.skipIf(!process.env.VITEST)("editing a styled word-by-word caption", () => {
  /** Export the project as it is now and hold each word to its frame (one either way) and its look. */
  async function exportedSteps(
    ctx: ClientToolContext,
    name: string,
    steps: Look[][],
    starts: number[],
  ): Promise<Series> {
    const s = await seriesOf(await exported(ctx, name), 0, 150, name);
    const report = `${name}: words arrive at ${JSON.stringify(s.at)}, expected near ${JSON.stringify(starts)}`;
    log(report);
    expect(s.at.length, report).toBe(starts.length);
    s.at.forEach((f, k) => expect(Math.abs(f - starts[k]), report).toBeLessThanOrEqual(1));
    await expectSteps(name, s, steps);
    return s;
  }

  it("update_text rewords it into new styled runs, then undo and redo: the export follows each, every word in its look", async () => {
    if (!ffmpegAvailable) return;
    const { ctx } = await project("edit-words", 5);
    const id = await addText(ctx, LIKE_STYLED);
    const r = (await updateTextTool(
      {
        clip_ids: [id],
        content: [
          { text: "Hit the", style: { color: HEX.blue } },
          { text: " bell", emphasis: true },
          { text: " now" },
        ],
      },
      ctx,
    )) as Rec;
    expect(r.ok, JSON.stringify(r)).toBe(true);
    // Three runs of 50 frames: "Hit" and "the" share the first, then "bell", then "now".
    const reworded: Look[][] = [["blue"], ["blue"], ["yellow"], ["white"]];
    await exportedSteps(ctx, "edit-words-reworded", reworded, [0, 25, 50, 100]);
    expect(((await undoTool({}, ctx)) as Rec).ok).toBe(true);
    await exportedSteps(ctx, "edit-words-undone", [["red"], ["red"], ["yellow"]], LIKE_STARTS);
    expect(((await redoTool({}, ctx)) as Rec).ok).toBe(true);
    await exportedSteps(ctx, "edit-words-redone", reworded, [0, 25, 50, 100]);
  }, 400_000);

  it("update_text changes only the hero's colour (a partial animation patch): it still reveals, the hero in the new colour; undo and redo", async () => {
    if (!ffmpegAvailable) return;
    const { ctx } = await project("edit-colour", 5);
    const id = await addText(ctx, LIKE_STYLED);
    const r = (await updateTextTool(
      { clip_ids: [id], animation: { emphasis: { color: HEX.green } } },
      ctx,
    )) as Rec;
    expect(r.ok, JSON.stringify(r)).toBe(true);
    const saved = (await loadTimeline(ctx.store)).tracks
      .flatMap((t) => t.clips ?? [])
      .find((c) => c.id === id) as Rec | undefined;
    log(`edit-colour: the saved animation ${JSON.stringify(saved?.animation)}`);
    await exportedSteps(ctx, "edit-colour-green", [["red"], ["red"], ["green"]], LIKE_STARTS);
    expect(((await undoTool({}, ctx)) as Rec).ok).toBe(true);
    await exportedSteps(ctx, "edit-colour-undone", [["red"], ["red"], ["yellow"]], LIKE_STARTS);
    expect(((await redoTool({}, ctx)) as Rec).ok).toBe(true);
    await exportedSteps(ctx, "edit-colour-redone", [["red"], ["red"], ["green"]], LIKE_STARTS);
  }, 400_000);

  it("inspect_timeline shows the agent each word arrive in its look, the hero only from its time", async () => {
    if (!ffmpegAvailable) return;
    const { ctx, dir } = await project("inspect", 5);
    const id = await addText(ctx, LIKE_STYLED);
    const band = { x0: 0, x1: W - 1, y0: Math.round(H * 0.35), y1: Math.round(H * 0.65) };
    const seen: Array<Partial<Record<Look, number>>> = [];
    // The middles of "Like" (frames 0-37), "and" (38-74) and "subscribe" (75-149).
    for (const frame of [18, 56, 112]) {
      const r = (await inspectTimelineTool({ start_frame: frame }, ctx)) as Rec;
      expect(r.ok, JSON.stringify(r).slice(0, 400)).toBe(true);
      const visible = (r.frames as Array<{ visible_clips?: string[] }>)[0]?.visible_clips ?? [];
      expect(visible, `frame ${frame}: visible_clips`).toContain(id);
      const shot = ((r._attachments as Array<{ path?: string }> | undefined) ?? [])[0]?.path ?? "";
      expect(shot, JSON.stringify(r).slice(0, 400)).toMatch(/\.(jpe?g|png)$/);
      const pic = /^([a-zA-Z]:)?[\\/]/.test(shot) ? shot : path.join(dir, shot);
      const raw = path.join(ROOT, `inspect-${frame}.rgb`);
      await ff([
        ...["-y", "-v", "error", "-i", pic, "-vf", `scale=${W}:${H}`],
        ...["-f", "rawvideo", "-pix_fmt", "rgb24", raw],
      ]);
      const rgb = new Uint8Array(await fsp.readFile(raw));
      if (KEEP) await fsp.copyFile(pic, path.join(KEEP, `inspect@f${frame}${path.extname(pic)}`));
      seen.push(counts(looksIn(rgb, band)));
    }
    const report = `inspect_timeline at frames 18, 56, 112 shows ${JSON.stringify(seen)} in the caption's band`;
    log(report);
    const [like, and, sub] = seen;
    expect(like.red ?? 0, `${report}: "Like" in red`).toBeGreaterThan(30);
    expect(like.yellow ?? 0, `${report}: no hero yet`).toBeLessThan(6);
    expect(and.red ?? 0, `${report}: "and" arrives, in red`).toBeGreaterThan((like.red ?? 0) * 1.3);
    expect(and.yellow ?? 0, `${report}: no hero yet`).toBeLessThan(6);
    expect(sub.yellow ?? 0, `${report}: the hero, in yellow`).toBeGreaterThan(30);
  }, 300_000);

  it("a section export (the bed's second clip, starting inside the caption) holds the words already shown and brings the rest at their times, as the whole export does", async () => {
    if (!ffmpegAvailable) return;
    const dir = path.join(ROOT, "section");
    await fsp.mkdir(dir, { recursive: true });
    const ctx = mkCtx(dir);
    await openE2EDoc(dir);
    await ensureTimeline(ctx.store);
    await applyOp(ctx.store, "canvas", (tl) => {
      tl.canvas = { ...tl.canvas, width: W, height: H, fps: FPS };
    });
    const bed = await srcSolid(path.join(dir, "bed.mp4"), {
      color: "black",
      w: W,
      h: H,
      dur: 7,
      freq: 220,
    });
    const ref = await libRef(ctx, bed, "video");
    const placed = (await addClipsTool(
      {
        entries: [
          { media_ref: ref, timeline_in: 0, source_span: [0, 3] },
          { media_ref: ref, timeline_in: 90, source_span: [3, 7] },
        ],
      },
      ctx,
    )) as Rec;
    expect(placed.ok, JSON.stringify(placed)).toBe(true);
    // Three runs of 40 frames from frame 60: "Like" at 60, "and" at 100, the hero "subscribe" at 140.
    await addText(ctx, {
      timeline_in: 60,
      timeline_out: 180,
      content: [
        { text: "Like", style: { color: HEX.red } },
        { text: " and" },
        { text: " subscribe", emphasis: true },
      ],
      animation: { preset: "word-reveal", emphasis: EMPH("yellow") },
    });
    const second = (await loadTimeline(ctx.store)).tracks
      .filter((t) => t.kind === "video")
      .flatMap((t) => t.clips ?? [])
      .find((c) => Number(c.timeline_in) === 90);
    expect(second, "the bed's second clip").toBeTruthy();
    const out = path.join(dir, "section-out");
    // The export tool as the assistant calls it: separate files for the clips it names (exportItems.ts).
    const res = (await exportTool({ clip_ids: [String(second?.id)], output_dir: out }, ctx)) as Rec;
    expect(res.ok, JSON.stringify(res)).toBe(true);
    for (const job of (res.exports as Array<{ job_id: string }> | undefined) ?? []) {
      const ended = await whenExportEnds(String(job.job_id));
      expect(ended?.state, String(ended?.error)).toBe("done");
    }
    const files = (await fsp.readdir(out)).filter((f) => f.endsWith(".mp4"));
    expect(files, JSON.stringify(res)).toHaveLength(1);
    // The section's frames 0..89 are the timeline's 90..179, the rest of the caption.
    const part = await seriesOf(path.join(out, files[0]), 0, 90, "section-part");
    const whole = await seriesOf(await exported(ctx, "section-whole"), 90, 180, "section-whole");
    const report = `section: words arrive at ${JSON.stringify(part.at)} (frames from the section's start, the timeline's 90); the whole export over the same frames at ${JSON.stringify(whole.at)}`;
    log(report);
    expect(part.at, report).toEqual(whole.at);
    await expectSteps("section-part", part, [["red"], ["white"], ["yellow"]]);
    expect(
      Math.abs(part.at[1] - 10),
      `${report}: "and" at the timeline's frame 100`,
    ).toBeLessThanOrEqual(1);
    expect(Math.abs(part.at[2] - 50), `${report}: "subscribe" at 140`).toBeLessThanOrEqual(1);
    for (let f = 0; f < part.v.length; f++)
      expectSameInk(`${report}: frame ${f}, against the whole export`, part.v[f], whole.v[f]);
  }, 400_000);
});

// ---------------------------------------------------------------------------------------------------------------
// 5. A project saved by 0.30.1: the captions its add_captions made with a hero word and the word-reveal preset, as its
// store saved them (src/tools/__fixtures__/captions/v0.30.1-hero-word-reveal.json says how they were made). 0.30.1, and
// client staging before art-daddy/artdaddy#145, drew each of them whole from its first frame. The owner's choice of
// 8 Dec 2026 is the intended change: opened on this build, they reveal word by word, each hero in its colour.

const V0301 = JSON.parse(
  readFileSync(
    path.resolve(process.cwd(), "src/tools/__fixtures__/captions/v0.30.1-hero-word-reveal.json"),
    "utf8",
  ),
) as { track: Rec & { clips: Rec[] } };

describe.skipIf(!process.env.VITEST)("a project saved by 0.30.1", () => {
  it("its hero captions, as 0.30.1 saved them, now reveal word by word, each hero in its colour", async () => {
    if (!ffmpegAvailable) return;
    /** A project whose timeline holds `track` as saved, next to the black clip; exported. */
    const withTrack = async (name: string, track: Rec): Promise<string> => {
      const { ctx } = await project(name, 11);
      await applyOp(ctx.store, "the caption track as 0.30.1 saved it", (tl) => {
        tl.tracks.push(JSON.parse(JSON.stringify(track)) as (typeof tl.tracks)[number]);
      });
      return exported(ctx, name);
    };
    const saved = V0301.track;
    const heroFile = await withTrack("v0301-hero", saved);
    const plainFile = await withTrack("v0301-plain", {
      ...saved,
      clips: saved.clips.map((c) => plainOf(c)),
    });
    await expectHeroReveal("v0301", heroFile, plainFile, saved.clips);
  }, 400_000);
});
