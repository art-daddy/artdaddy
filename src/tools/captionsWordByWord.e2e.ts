// QA lane of art-daddy/backlog#467: word-by-word captions, read off the EXPORTED file.
//
// The assistant's own calls (the caption_word_by_word runs of the 0.30.1 release batch, replayed) go through the real
// tools on a real project, the app's export tool encodes it with the shipped ffmpeg, and every frame of the caption is
// decoded and measured. A caption that reveals word by word steps once per word: at each word's time new ink appears
// where there was none, to the right of the words before it, and the first word stays put. A caption drawn whole has
// all its ink from the frame its entrance ends. Nothing here reads a filter or an .ass string: a caption test that did
// once passed over an export with no caption pixels.
//
//   npx vitest run --config vitest.smoke.config.ts src/tools/captionsWordByWord.e2e.ts
//
// ARTDADDY_QA_FRAMES=<dir> also keeps, per case, every measured frame (gray, one file) and its measurements there, so
// two builds can be compared frame for frame (the QA receipt's "unchanged from before").
import { existsSync, promises as fsp, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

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
import { getTranscriptTool, transcriptCacheSlot, whisperModelPath } from "./transcribe";
import type { ClientToolContext } from "./context";
import { shippedSidecar } from "../test/sidecars";
import { applyOp, ensureTimeline, loadTimeline } from "../timeline/engine";
import { whenExportEnds } from "../timeline/exportQueue";
import { getTimelineTool, redoTool, undoTool } from "../timeline/ops";
import { addClipsTool, addTextClipsTool, updateTextTool } from "../timeline/placement";
import { setClipPropertiesTool } from "../timeline/props";
import { exportTimelineTool } from "../timeline/render";

// The voice filter's model where the installer puts it (resources/speech), as the speech lane (captionsSpeech.e2e.ts)
// has it, so the real-speech case transcribes as the app does. Every other resource stays out of reach, as it is with
// no app around: the export's branding among them, so no case's frames carry the watermark.
vi.mock("@tauri-apps/api/path", async () => {
  const p = await import("node:path");
  return {
    resolveResource: async (r: string) => {
      if (!r.startsWith("resources/speech/")) throw new Error(`no app resources here (${r})`);
      return p.resolve(process.cwd(), "src-tauri", r);
    },
  };
});

/** The committed recording of a known script (Windows' own voice, scripts/genSpeechFixture.ps1) and when each of its
 *  words is said. */
const SPOKEN = path.resolve(process.cwd(), "src/tools/__fixtures__/speech/spoken.ogg");
const SPOKEN_WORDS = (
  JSON.parse(readFileSync(SPOKEN.replace(/\.ogg$/, ".words.json"), "utf8")) as {
    words: Array<{ word: string; start: number }>;
  }
).words;
/** The real engine can run here: the shipped whisper-cli, the voice filter's model and the speech model already on
 *  this PC (where the app looks for it from a project in the temp folder). This lane never downloads one. */
const realSpeech =
  !!shippedSidecar("whisper-cli") &&
  existsSync(path.resolve(process.cwd(), "src-tauri", VOICE_FILTER_RESOURCE)) &&
  existsSync(whisperModelPath(path.join(os.tmpdir(), "artdaddy-qa-b467-probe"), "small"));

type Rec = Record<string, unknown>;

const W = 640;
const H = 360;
const FPS = 30;
const KEEP = process.env.ARTDADDY_QA_FRAMES ?? "";

/** Where the ink of one frame is: pixels brighter than `over` (white words on a black clip). */
interface Ink {
  n: number;
  x0: number;
  x1: number;
  y0: number;
  y1: number;
}

function inkOf(px: Uint8Array, over = 110): Ink {
  let [n, x0, x1, y0, y1] = [0, W, -1, H, -1];
  for (let y = 0; y < H; y++)
    for (let x = 0; x < W; x++)
      if (px[y * W + x] > over) {
        n++;
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
      }
  return { n, x0, x1, y0, y1 };
}

/** Pixels that are ink in `b` where `a` had none: what a new word adds. Encoder noise moves an edge pixel a few
 *  levels; it never turns black into white. */
function gained(a: Uint8Array, b: Uint8Array): number {
  let n = 0;
  for (let p = 0; p < a.length; p++) if (a[p] < 60 && b[p] > 160) n++;
  return n;
}

/** A word is at least this many new ink pixels (a lone "a" at the default size on 640x360 is several times more). */
const WORD_PX = 12;

/** The frames (from the series' start) at which the caption's words arrive. The first is the first frame with ink;
 *  after each arrival the picture is given time to settle (an entrance moving or fading in is not a new word), and
 *  the next arrival is a frame that holds new ink against the settled picture, for two frames running. */
function arrivals(px: Uint8Array[], settle = 0): number[] {
  const out: number[] = [];
  let i = px.findIndex((f) => inkOf(f).n > WORD_PX);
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

const ROOT = path.join(os.tmpdir(), `artdaddy-qa-b467-${process.pid}-${Date.now()}`);
let ffmpegAvailable = false;
const fetched: string[] = [];

beforeAll(async () => {
  installE2EDocuments();
  // No case here may reach a network.
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    fetched.push(String(input instanceof Request ? input.url : input));
    throw new TypeError("no network in the word-by-word caption lane");
  });
  ffmpegAvailable = await have("ffmpeg");
  await fsp.mkdir(ROOT, { recursive: true });
}, 60_000);
afterAll(async () => {
  vi.unstubAllGlobals();
  await resetE2EDocuments();
  await fsp.rm(ROOT, { recursive: true, force: true }).catch(() => undefined);
  expect(fetched, "a case reached for the network").toEqual([]);
});

/** A fresh project at 640x360 (or `canvas`), 30 fps, with a black clip of `seconds` (with a tone: it has sound) on its
 *  video track, as a person has before asking for a caption. */
async function project(
  name: string,
  seconds = 5,
  canvas: { width: number; height: number } = { width: W, height: H },
): Promise<{ ctx: ClientToolContext; ref: string; dir: string }> {
  const dir = path.join(ROOT, name);
  await fsp.mkdir(dir, { recursive: true });
  const ctx = mkCtx(dir);
  await openE2EDoc(dir);
  await ensureTimeline(ctx.store);
  await applyOp(ctx.store, "canvas", (tl) => {
    tl.canvas = { ...tl.canvas, ...canvas, fps: FPS };
  });
  const bed = await srcSolid(path.join(dir, "bed.mp4"), {
    color: "black",
    w: canvas.width,
    h: canvas.height,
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
  return ctx.store.exportPath(`${name}.mp4`);
}

/** Frames [from, to) of `file`, decoded by ffmpeg to gray. Kept under KEEP when it is set. */
async function framesOf(
  file: string,
  from: number,
  to: number,
  keepAs: string,
): Promise<Uint8Array[]> {
  const raw = path.join(ROOT, `${keepAs}-${Math.random().toString(36).slice(2)}.gray`);
  await ff([
    ...["-y", "-v", "error", "-i", file],
    ...["-vf", `select=between(n\\,${from}\\,${to - 1})`, "-fps_mode", "passthrough"],
    ...["-f", "rawvideo", "-pix_fmt", "gray", raw],
  ]);
  const px = new Uint8Array(await fsp.readFile(raw));
  expect(px.length, `${keepAs}: frames ${from}..${to - 1}`).toBe((to - from) * W * H);
  if (KEEP) {
    await fsp.mkdir(KEEP, { recursive: true });
    await fsp.copyFile(raw, path.join(KEEP, `${keepAs}.gray`));
  }
  await fsp.rm(raw, { force: true });
  return Array.from({ length: to - from }, (_, i) => px.subarray(i * W * H, (i + 1) * W * H));
}

async function keepNote(name: string, note: unknown): Promise<void> {
  if (!KEEP) return;
  await fsp.mkdir(KEEP, { recursive: true });
  await fsp.writeFile(path.join(KEEP, `${name}.json`), JSON.stringify(note, null, 1));
}

/** Where each of `words` words starts, in frames from the caption's start, when the caption's time is shared evenly. */
const evenStarts = (frames: number, words: number): number[] =>
  Array.from({ length: words }, (_, k) => Math.round((k * frames) / words));

interface Reveal {
  px: Uint8Array[];
  at: number[];
}

/** One caption exported and read: its frames and the frames its words arrive at. */
async function revealOf(name: string, entry: Rec, seconds = 5, settle = 0): Promise<Reveal> {
  const { ctx } = await project(name, seconds);
  await addText(ctx, entry);
  const file = await exported(ctx, name);
  const px = await framesOf(file, Number(entry.timeline_in), Number(entry.timeline_out), name);
  const at = arrivals(px, settle);
  await keepNote(name, { entry, arrivals: at, ink: px.map((f) => inkOf(f)) });
  return { px, at };
}

/** Judge a reveal of `words` words starting at `starts` (frames from the caption's start). Each word's picture is read
 *  at the last frame before the next word arrives, once any entrance has played out. */
function expectSteps(
  name: string,
  r: Reveal,
  words: number,
  starts: number[],
  opts: { tolerance?: number; oneLine?: boolean } = {},
): void {
  const ink = r.at.map((_, k) => inkOf(r.px[(r.at[k + 1] ?? r.px.length) - 1]));
  const report = `${name}: words arrive at frames ${JSON.stringify(r.at)} (expected ${words} at ${JSON.stringify(starts)}); ink right edge ${JSON.stringify(ink.map((i) => i.x1))}`;
  console.log(`[qa-b467] ${report}`); // eslint-disable-line no-console
  expect(r.at.length, report).toBe(words);
  const tol = opts.tolerance ?? 1;
  for (const [k, at] of r.at.entries())
    expect(Math.abs(at - starts[k]), `${report}: word ${k + 1}`).toBeLessThanOrEqual(tol);
  if (opts.oneLine ?? true)
    for (let k = 1; k < ink.length; k++) {
      // One line: each word lands to the right of the last, and the first word never moves.
      expect(ink[k].x1, `${report}: word ${k + 1} lands right of word ${k}`).toBeGreaterThan(
        ink[k - 1].x1 + 4,
      );
      expect(
        Math.abs(ink[k].x0 - ink[0].x0),
        `${report}: the first word moved`,
      ).toBeLessThanOrEqual(2);
    }
}

const LIKE = "Like and subscribe!";

describe.skipIf(!process.env.VITEST)(
  "word-by-word captions in the exported file (art-daddy/backlog#467)",
  () => {
    // --- 1. One line, one run, as the assistant wrote it in the 0.30.1 release batch (caption_word_by_word). ---

    it("the word-reveal preset on one run (gpt-6-luna r1): a word at a time, at its share of the caption", async () => {
      if (!ffmpegAvailable) return;
      const entry = {
        timeline_in: 0,
        timeline_out: 150,
        content: [{ text: LIKE }],
        animation: { preset: "word-reveal" },
      };
      expectSteps("reveal-one-run", await revealOf("reveal-one-run", entry), 3, evenStarts(150, 3));
    }, 180_000);

    it("a word-by-word build on one run, popping in late in the clip (gpt-6-luna r2)", async () => {
      if (!ffmpegAvailable) return;
      const entry = {
        timeline_in: 90,
        timeline_out: 150,
        content: [{ text: "Like and subscribe" }],
        animation: { build: "word-by-word", timing: "even", entrance: "pop", entrance_ms: 250 },
      };
      // The pop scales the caption in over 250 ms (8 frames): let it settle before looking for the next word.
      const r = await revealOf("build-one-run-late", entry, 5, 8);
      expectSteps("build-one-run-late", r, 3, evenStarts(60, 3), { tolerance: 2 });
    }, 180_000);

    it("a word-by-word build on one run, lower case with a pop (gpt-6.1-sol r1)", async () => {
      if (!ffmpegAvailable) return;
      const entry = {
        timeline_in: 0,
        timeline_out: 150,
        content: [{ text: "like and subscribe" }],
        animation: { build: "word-by-word", entrance: "pop", timing: "even" },
      };
      const r = await revealOf("build-one-run-lower", entry, 5, 8);
      expectSteps("build-one-run-lower", r, 3, evenStarts(150, 3), { tolerance: 2 });
    }, 180_000);

    it("the caption written as a plain string (one run, as the tool text says) reveals the same way", async () => {
      if (!ffmpegAvailable) return;
      const entry = {
        timeline_in: 0,
        timeline_out: 150,
        content: LIKE,
        animation: { preset: "word-reveal" },
      };
      expectSteps("reveal-string", await revealOf("reveal-string", entry), 3, evenStarts(150, 3));
    }, 180_000);

    // --- 2. The same caption written one word per item: as before, and the very frames of the one-run form. ---

    it("one word per item reveals as before, and the one-run caption draws the very same frames", async () => {
      if (!ffmpegAvailable) return;
      const perWord = await revealOf("reveal-per-word", {
        timeline_in: 0,
        timeline_out: 150,
        content: [{ text: "Like" }, { text: "and" }, { text: "subscribe!" }],
        animation: { preset: "word-reveal" },
      });
      expectSteps("reveal-per-word", perWord, 3, evenStarts(150, 3));
      const oneRun = await revealOf("reveal-one-run-again", {
        timeline_in: 0,
        timeline_out: 150,
        content: [{ text: LIKE }],
        animation: { preset: "word-reveal" },
      });
      // The same words arrive on the same frames, give or take the one frame a step that starts between two frames can
      // land on (CI's Linux export put the third word on frame 100 once and 101 once, at 3.34 s), and each word's
      // picture is the same picture.
      const report = `one run ${JSON.stringify(oneRun.at)} against one word per item ${JSON.stringify(perWord.at)}`;
      expect(oneRun.at.length, report).toBe(perWord.at.length);
      oneRun.at.forEach((f, k) =>
        expect(Math.abs(f - perWord.at[k]), report).toBeLessThanOrEqual(1),
      );
      for (const frame of [25, 75, 125]) {
        let worst = 0;
        for (let p = 0; p < W * H; p++)
          worst = Math.max(worst, Math.abs(perWord.px[frame][p] - oneRun.px[frame][p]));
        expect(worst, `${report}: frame ${frame}`).toBeLessThanOrEqual(8);
      }
    }, 240_000);

    // --- 3. Captions that are not word by word: drawn as before (whole), whatever they are written as. ---

    it.each([
      ["plain (no animation)", {}, 0],
      ["a fade in", { animation: { entrance: "fade", entrance_ms: 300 } }, 0],
      ["the pop-in preset", { animation: { preset: "pop-in" } }, 0],
      ["the slide-up preset", { animation: { preset: "slide-up" } }, 0],
      ["the typewriter preset on one run", { animation: { preset: "typewriter" } }, 0],
      ["an append build on one run", { animation: { build: "append" } }, 0],
      ["the phrase-chunks preset on one run", { animation: { preset: "phrase-chunks" } }, 0],
    ] as const)(
      "%s: the whole line at once",
      async (label, over, settle) => {
        if (!ffmpegAvailable) return;
        const name = `whole-${label.replace(/[^a-z]+/gi, "-").toLowerCase()}`.replace(/-+$/, "");
        const r = await revealOf(
          name,
          { timeline_in: 0, timeline_out: 150, content: [{ text: LIKE }], ...over },
          5,
          settle,
        );
        const [first, last] = [inkOf(r.px[r.at[0] ?? 0]), inkOf(r.px[149])];
        const report = `${name}: arrivals ${JSON.stringify(r.at)}; ink ${first.n} (x ${first.x0}..${first.x1}) when it first shows, ${last.n} (x ${last.x0}..${last.x1}) at the end`;
        console.log(`[qa-b467] ${report}`); // eslint-disable-line no-console
        expect(r.at.length, `${report}: drawn in one piece`).toBe(1);
        expect(last.x1 - last.x0, `${report}: the whole line's width`).toBeGreaterThan(100);
      },
      180_000,
    );

    it("the karaoke preset on one run: every word shows from the start", async () => {
      if (!ffmpegAvailable) return;
      // A highlight sweep recolours words but hides none: the line's extent is the whole line throughout.
      const r = await revealOf("karaoke-one-run", {
        timeline_in: 0,
        timeline_out: 150,
        content: [{ text: LIKE }],
        animation: { preset: "karaoke" },
      });
      const [first, last] = [inkOf(r.px[0], 40), inkOf(r.px[149], 40)];
      const report = `karaoke-one-run: x ${first.x0}..${first.x1} at frame 0, ${last.x0}..${last.x1} at 149`;
      console.log(`[qa-b467] ${report}`); // eslint-disable-line no-console
      expect(first.x1 - first.x0, report).toBeGreaterThan(100);
      expect(Math.abs(first.x1 - last.x1), report).toBeLessThanOrEqual(2);
      expect(Math.abs(first.x0 - last.x0), report).toBeLessThanOrEqual(2);
    }, 180_000);

    // A run that carries its own look (a style, or emphasis) is not split (round 2 of art-daddy/artdaddy#141): the export
    // draws such a caption from its runs, whole, so the reveal shows the whole line from the start.
    it.each([
      ["a run in its own colour", [{ text: LIKE, style: { color: "#FFD400" } }]],
      ["a hero run (emphasis)", [{ text: LIKE, emphasis: true }]],
    ] as const)(
      "%s under the word-reveal preset: the whole line at once",
      async (how, content) => {
        if (!ffmpegAvailable) return;
        const name = `styled-${how.replace(/[^a-z]+/gi, "-")}`.replace(/-+$/, "");
        const r = await revealOf(name, {
          timeline_in: 0,
          timeline_out: 150,
          content,
          animation: { preset: "word-reveal" },
        });
        const [first, last] = [inkOf(r.px[r.at[0] ?? 0]), inkOf(r.px[149])];
        const report = `${name}: arrivals ${JSON.stringify(r.at)}; x ${first.x0}..${first.x1} when it first shows, ${last.x0}..${last.x1} at the end`;
        console.log(`[qa-b467] ${report}`); // eslint-disable-line no-console
        expect(r.at.length, `${report}: drawn in one piece`).toBe(1);
        expect(last.x1 - last.x0, `${report}: the whole line's width`).toBeGreaterThan(100);
        expect(Math.abs(first.x1 - last.x1), report).toBeLessThanOrEqual(2);
      },
      180_000,
    );

    // Known gap, art-daddy/backlog#482. A word-by-word caption with more words than its frames can show never shows its
    // last word (found by the review of round 2 of art-daddy/artdaddy#141, 8 Dec). Over frames [0,4) at 30 fps the six
    // words take the run's 13 centiseconds and "six" comes on at 0.11 s, after the caption's last frame (0.10 s), so the
    // caption ends without it. It should end on the whole line, as the same words drawn plain do.
    it.fails(
      "a word-by-word caption shorter than its words still ends on the whole line (four frames, six words)",
      async () => {
        if (!ffmpegAvailable) return;
        const content = "one two three four five six";
        const r = await revealOf("tiny-six", {
          timeline_in: 0,
          timeline_out: 4,
          content,
          animation: { build: "word-by-word" },
        });
        const plain = await revealOf("tiny-six-plain", {
          timeline_in: 0,
          timeline_out: 4,
          content,
        });
        // Ink of the whole line that the caption's last frame lacks (a word never drawn).
        const missing = gained(r.px[3], plain.px[3]);
        const report = `tiny-six: ink by frame ${JSON.stringify(r.px.map((f) => inkOf(f).n))}, the whole line ${inkOf(plain.px[3]).n}; the last frame lacks ${missing} px of it`;
        console.log(`[qa-b467] ${report}`); // eslint-disable-line no-console
        expect(missing, report).toBeLessThan(WORD_PX);
      },
      180_000,
    );

    // --- 5. Longer lines, punctuation, two lines, a short clip with many words, other languages. ---

    it("a long line of 16 words wraps and reveals 16 steps", async () => {
      if (!ffmpegAvailable) return;
      const text = "This is a much longer caption that still has to show one word at a time";
      const r = await revealOf(
        "long-line",
        {
          timeline_in: 0,
          timeline_out: 240,
          content: [{ text }],
          animation: { preset: "word-reveal" },
        },
        8,
      );
      expectSteps("long-line", r, 16, evenStarts(240, 16), { oneLine: false });
    }, 180_000);

    it("punctuation stays on its word: four steps for four words", async () => {
      if (!ffmpegAvailable) return;
      const r = await revealOf(
        "punctuation",
        {
          timeline_in: 0,
          timeline_out: 120,
          content: [{ text: "Wait... what?! Yes, really." }],
          animation: { preset: "word-reveal" },
        },
        4,
      );
      expectSteps("punctuation", r, 4, evenStarts(120, 4));
    }, 180_000);

    it("two lines: the words of the second line arrive on the second line", async () => {
      if (!ffmpegAvailable) return;
      const r = await revealOf(
        "two-lines",
        {
          timeline_in: 0,
          timeline_out: 120,
          content: [{ text: "Like and\nsubscribe now" }],
          animation: { preset: "word-reveal" },
        },
        4,
      );
      expectSteps("two-lines", r, 4, evenStarts(120, 4), { oneLine: false });
      const at = (k: number) => inkOf(r.px[Math.round((k + 0.5) * 30)]);
      expect(at(2).y1, "the third word is below the first line").toBeGreaterThan(at(1).y1 + 10);
      expect(
        Math.abs(at(1).y0 - at(0).y0),
        "the first line stays where it was",
      ).toBeLessThanOrEqual(2);
      expect(at(1).x1, "the second word lands right of the first").toBeGreaterThan(at(0).x1 + 4);
    }, 180_000);

    it("a very short clip with many words: the words come in, and it ends on the whole line", async () => {
      if (!ffmpegAvailable) return;
      const content = [{ text: "one two three four five six seven eight nine ten eleven twelve" }];
      const r = await revealOf(
        "short-many",
        { timeline_in: 0, timeline_out: 15, content, animation: { preset: "word-reveal" } },
        2,
      );
      const plain = await revealOf(
        "short-many-plain",
        { timeline_in: 0, timeline_out: 15, content },
        2,
      );
      const ink = r.px.map((f) => inkOf(f).n);
      const whole = inkOf(plain.px[14]).n;
      const grew = ink.slice(1).filter((n, i) => n > ink[i] + WORD_PX).length;
      console.log(
        `[qa-b467] short-many: ink by frame ${JSON.stringify(ink)}; whole line ${whole}; it grew on ${grew} of 14 frames`,
      ); // eslint-disable-line no-console
      expect(ink[0], "the first frame shows less than the whole line").toBeLessThan(whole * 0.5);
      // Twelve words in fifteen frames: about one a frame, two on some.
      expect(grew, "frames on which words arrive").toBeGreaterThanOrEqual(9);
      for (let i = 1; i < ink.length; i++)
        expect(ink[i], `frame ${i} lost ink`).toBeGreaterThanOrEqual(ink[i - 1] * 0.95);
      expect(Math.abs(ink[14] - whole) / whole, "the last frame is the whole line").toBeLessThan(
        0.05,
      );
    }, 180_000);

    // A script no bundled font covers is drawn by a system face, which depends on the OS (the captions hub's parity
    // residuals): Hindi, Chinese and Japanese are checked on Windows, where the export uses the system's own faces.
    const systemFace = it.skipIf(process.platform !== "win32");

    it.each([["Spanish", "¡Dale like y suscríbete!", 4]] as const)(
      "%s: a word at a time",
      async (lang, text, words) => {
        if (!ffmpegAvailable) return;
        const name = `lang-${lang.toLowerCase()}`;
        const r = await revealOf(
          name,
          {
            timeline_in: 0,
            timeline_out: 120,
            content: [{ text }],
            animation: { preset: "word-reveal" },
          },
          4,
        );
        expectSteps(name, r, words, evenStarts(120, words));
      },
      180_000,
    );

    systemFace(
      "Hindi: a word at a time",
      async () => {
        if (!ffmpegAvailable) return;
        const r = await revealOf(
          "lang-hindi",
          {
            timeline_in: 0,
            timeline_out: 120,
            content: [{ text: "लाइक और सब्सक्राइब करें" }],
            animation: { preset: "word-reveal" },
          },
          4,
        );
        expectSteps("lang-hindi", r, 4, evenStarts(120, 4), { oneLine: false });
      },
      180_000,
    );

    systemFace.each([
      ["Chinese", "点赞并订阅我们的频道"],
      ["Japanese", "チャンネル登録をお願いします"],
    ] as const)(
      "%s (no spaces): more than one step, ending on the whole line",
      async (lang, text) => {
        if (!ffmpegAvailable) return;
        const name = `lang-${lang.toLowerCase()}`;
        const r = await revealOf(
          name,
          {
            timeline_in: 0,
            timeline_out: 120,
            content: [{ text }],
            animation: { preset: "word-reveal" },
          },
          4,
        );
        const plain = await revealOf(
          `${name}-plain`,
          { timeline_in: 0, timeline_out: 120, content: [{ text }] },
          4,
        );
        const whole = inkOf(plain.px[119]);
        const end = inkOf(r.px[119]);
        console.log(
          `[qa-b467] ${name}: arrivals ${JSON.stringify(r.at)}; ink at the end ${end.n}, the whole line ${whole.n}`,
        ); // eslint-disable-line no-console
        expect(whole.n, `${lang}: the plain caption drew nothing (no font?)`).toBeGreaterThan(200);
        expect(r.at.length, `${lang}: steps`).toBeGreaterThan(1);
        expect(
          Math.abs(end.n - whole.n) / whole.n,
          "the last frame is the whole line",
        ).toBeLessThan(0.05);
      },
      240_000,
    );

    /** The brightest pixel in the outer 3% of each side of frame `n`: a line that runs off the frame leaves ink there. */
    async function edgeInk(file: string, n: number): Promise<number[]> {
      const out: number[] = [];
      for (const crop of ["crop=iw*0.03:ih:0:0", "crop=iw*0.03:ih:iw*0.97:0"]) {
        const raw = path.join(ROOT, `edge-${Math.random().toString(36).slice(2)}.gray`);
        await ff([
          ...["-y", "-v", "error", "-i", file, "-vf", `select=eq(n\\,${n}),${crop}`],
          ...["-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "gray", raw],
        ]);
        out.push(Math.max(...new Uint8Array(await fsp.readFile(raw))));
        await fsp.rm(raw, { force: true });
      }
      return out;
    }
    const VERTICAL = { width: 1080, height: 1920 };
    const JAPANESE = "チャンネル登録をお願いします";

    // UJ-029 (a long Japanese caption ran off both edges of a vertical frame) for a line written as one run: plain, and
    // now under the word-reveal preset (art-daddy/backlog#467: its words are the word-breaker's, so the line breaks
    // between them), it stays inside the frame.
    systemFace.each([
      ["plain", undefined],
      ["the word-reveal preset", { preset: "word-reveal" }],
    ] as const)(
      "a Japanese line on one run, %s, stays inside a vertical frame",
      async (how, animation) => {
        if (!ffmpegAvailable) return;
        const name = `vertical-${how.replace(/[^a-z]+/gi, "-")}`;
        const { ctx } = await project(name, 5, VERTICAL);
        await addText(ctx, {
          timeline_in: 0,
          timeline_out: 150,
          content: [{ text: JAPANESE }],
          ...(animation ? { animation } : {}),
        });
        const edges = await edgeInk(await exported(ctx, name), 125);
        console.log(
          `[qa-b467] ${name}: brightest ink at the left and right edges ${JSON.stringify(edges)}`,
        ); // eslint-disable-line no-console
        for (const e of edges) expect(e, `${how}: ink at the frame's edge`).toBeLessThan(60);
      },
      180_000,
    );

    // Known gap (no card yet): a Japanese or Chinese caption written as one run under a karaoke, word-highlight or
    // typewriter build is one unbroken line that runs off both edges of a vertical frame, in the export and in the
    // preview (the same line plain, or under the word-reveal preset, wraps). The same on client staging.
    (process.platform === "win32" ? it.fails : it.skip).each([
      ["the karaoke preset", { preset: "karaoke" }],
      ["the typewriter preset", { preset: "typewriter" }],
    ] as const)(
      "a Japanese line on one run, %s, stays inside a vertical frame",
      async (how, animation) => {
        if (!ffmpegAvailable) return;
        const name = `vertical-${how.replace(/[^a-z]+/gi, "-")}`;
        const { ctx } = await project(name, 5, VERTICAL);
        await addText(ctx, {
          timeline_in: 0,
          timeline_out: 150,
          content: [{ text: JAPANESE }],
          animation,
        });
        const edges = await edgeInk(await exported(ctx, name), 125);
        console.log(
          `[qa-b467] ${name}: brightest ink at the left and right edges ${JSON.stringify(edges)}`,
        ); // eslint-disable-line no-console
        for (const e of edges) expect(e, `${how}: ink at the frame's edge`).toBeLessThan(60);
      },
      180_000,
    );

    // --- 4. Captions from a transcript: each word when it is spoken, not an even share. ---

    // Known gap, art-daddy/backlog#468. The words' own times are read as durations that add up, so the time between two
    // spoken words is lost: "subscribe", said 2.1 s into the caption after a breath, shows at 0.5 s (frame 15, not 63).
    // The same on client staging before art-daddy/backlog#467 (its frames are identical).
    it.fails(
      "add_captions with the word-reveal preset: each word appears when the speech says it",
      async () => {
        if (!ffmpegAvailable) return;
        const { ctx, ref } = await project("transcript", 5);
        // Spoken unevenly, so the speech's times and an even share of the caption disagree: "and" right after "Like",
        // then a long breath before "subscribe".
        const said: Array<[string, number, number]> = [
          ["Like", 0.5, 0.8],
          ["and", 0.9, 1.1],
          ["subscribe", 2.6, 3.2],
        ];
        await seedTranscript(ctx, ref, said);
        const r = (await addCaptionsTool(
          { max_gap_seconds: 2, animation: { preset: "word-reveal" } },
          ctx,
        )) as Rec;
        expect(r.ok, JSON.stringify(r).slice(0, 600)).toBe(true);
        const tl = await loadTimeline(ctx.store);
        const caps = tl.tracks
          .flatMap((t) => t.clips ?? [])
          .filter((c) => c.kind === "text") as Rec[];
        const shown = JSON.stringify(
          caps.map((c) => ({
            in: c.timeline_in,
            out: c.timeline_out,
            content: c.content,
            animation: c.animation,
          })),
        );
        console.log(`[qa-b467] transcript captions: ${shown}`); // eslint-disable-line no-console
        expect(caps.length, shown).toBe(1);
        const tin = Number(caps[0].timeline_in);
        const tout = Number(caps[0].timeline_out);
        const px = await framesOf(await exported(ctx, "transcript"), tin, tout, "transcript");
        const at = arrivals(px);
        const spoken = said.map(([, s]) => Math.round(s * FPS) - tin);
        const even = evenStarts(tout - tin, 3);
        const report = `transcript: words arrive at ${JSON.stringify(at)} (frames from the caption's start ${tin}); spoken at ${JSON.stringify(spoken)}; an even share would be ${JSON.stringify(even)}`;
        console.log(`[qa-b467] ${report}`); // eslint-disable-line no-console
        await keepNote("transcript", { captions: caps, arrivals: at, spoken, even });
        expect(at.length, report).toBe(3);
        for (const [k, a] of at.entries())
          expect(Math.abs(a - spoken[k]), `${report}: word ${k + 1}`).toBeLessThanOrEqual(2);
      },
      240_000,
    );

    // The same with real speech: the committed recording through the shipped whisper-cli and the speech model already
    // on this PC (no download, no network), add_captions with the word-reveal preset, the export read frame by frame.
    it.skipIf(!realSpeech)(
      "add_captions over real speech with the word-reveal preset: each caption reveals its words, not the whole line",
      async () => {
        if (!ffmpegAvailable) return;
        const { caps, frames } = await speechCaptions();
        for (const [i, cap] of caps.entries()) {
          const words = (cap.content as Array<{ text: string }>).map((w) => w.text.trim());
          const at = arrivals(frames[i]);
          // Two words the engine gives no time between share a frame; most words still arrive on their own.
          expect(
            at.length,
            `caption ${i} ${JSON.stringify(words)} arrives at ${JSON.stringify(at)}`,
          ).toBeGreaterThan(words.length / 2);
          // The export's watermark sits in the corner of every frame: judged on the ink the line gains, not its total.
          const last = frames[i][frames[i].length - 1];
          expect(
            gained(frames[i][0], last),
            `caption ${i}: the line grows after its first frame`,
          ).toBeGreaterThan(WORD_PX * (words.length - 1));
        }
      },
      600_000,
    );

    // Known gap, art-daddy/backlog#468. With real speech too, a word whose transcript time comes after a pause inside the
    // caption shows early, by the pauses before it ("it", said 0.43 s after "while" ends, shows about 0.56 s early on
    // this recording), and a word the engine gives no length shows with the word before it. The same on client staging.
    (realSpeech ? it.fails : it.skip)(
      "add_captions over real speech with the word-reveal preset: each word appears when the transcript says it is spoken",
      async () => {
        if (!ffmpegAvailable) return;
        const { caps, frames } = await speechCaptions();
        const missed: string[] = [];
        for (const [i, cap] of caps.entries()) {
          const runs = cap.content as Array<{ text: string; t_in?: number }>;
          for (const [k, run] of runs.entries()) {
            if (!k || typeof run.t_in !== "number") continue;
            // A word arrives when it is spoken: new ink between two frames a tenth of a second either side of its time.
            const f = Math.round(run.t_in * FPS);
            const [a, b] = [
              frames[i][Math.max(0, f - 3)],
              frames[i][Math.min(frames[i].length - 1, f + 3)],
            ];
            if (!a || !b || gained(a, b) < WORD_PX)
              missed.push(`caption ${i} "${run.text}" at ${run.t_in.toFixed(2)} s`);
          }
        }
        console.log(
          `[qa-b467] real speech: words that did not arrive when the transcript says they are spoken: ${JSON.stringify(missed)}`,
        ); // eslint-disable-line no-console
        expect(missed).toEqual([]);
      },
      600_000,
    );
    // --- 6. Editing: update_text, undo and redo; what get_timeline and inspect_timeline report. ---

    it("rewording the caption, then undo and redo: the export follows each, a word at a time", async () => {
      if (!ffmpegAvailable) return;
      const { ctx } = await project("edit", 5);
      const id = await addText(ctx, {
        timeline_in: 0,
        timeline_out: 150,
        content: [{ text: LIKE }],
        animation: { preset: "word-reveal" },
      });
      const wordsNow = async (label: string): Promise<number[]> => {
        const px = await framesOf(await exported(ctx, `edit-${label}`), 0, 150, `edit-${label}`);
        return arrivals(px);
      };
      const reworded = (await updateTextTool(
        { clip_ids: [id], content: "Hit the bell icon now" },
        ctx,
      )) as Rec;
      expect(reworded.ok, JSON.stringify(reworded)).toBe(true);
      const near = (at: number[], want: number[], what: string) => {
        const report = `${what}: words arrive at ${JSON.stringify(at)}, expected ${JSON.stringify(want)}`;
        console.log(`[qa-b467] ${report}`); // eslint-disable-line no-console
        expect(at.length, report).toBe(want.length);
        for (const [k, a] of at.entries())
          expect(Math.abs(a - want[k]), report).toBeLessThanOrEqual(1);
      };
      near(await wordsNow("reworded"), evenStarts(150, 5), "after update_text");
      expect(((await undoTool({}, ctx)) as Rec).ok).toBe(true);
      near(await wordsNow("undone"), evenStarts(150, 3), "after undo");
      expect(((await redoTool({}, ctx)) as Rec).ok).toBe(true);
      near(await wordsNow("redone"), evenStarts(150, 5), "after redo");
    }, 300_000);

    // Known gap (no card yet): text typed in the Inspector over a word-by-word caption is not drawn: the preview and the
    // export keep revealing the old words. The Inspector's Text box writes the clip's `text` (set_clip_properties, as
    // the box does) and leaves the assistant's `content` runs, which the reveal reads; a whole-line caption reads `text`.
    // The same on client staging before art-daddy/backlog#467.
    it.fails(
      "text typed in the Inspector is what the export reveals, a word at a time",
      async () => {
        const { ctx } = await project("inspector-text", 5);
        const id = await addText(ctx, {
          timeline_in: 0,
          timeline_out: 150,
          content: [{ text: LIKE }],
          animation: { preset: "word-reveal" },
        });
        const typed = (await setClipPropertiesTool(
          { clip_ids: [id], properties: { text: "Hit the bell now" } },
          ctx,
        )) as Rec;
        expect(typed.ok, JSON.stringify(typed)).toBe(true);
        const px = await framesOf(await exported(ctx, "inspector-text"), 0, 150, "inspector-text");
        const at = arrivals(px);
        const report = `typed in the Inspector: words arrive at ${JSON.stringify(at)}, expected ${JSON.stringify(evenStarts(150, 4))}`;
        console.log(`[qa-b467] ${report}`); // eslint-disable-line no-console
        expect(at.length, report).toBe(4);
        for (const [k, a] of at.entries())
          expect(Math.abs(a - evenStarts(150, 4)[k]), report).toBeLessThanOrEqual(1);
      },
      240_000,
    );

    it("get_timeline reports the caption as written, and inspect_timeline's frames show its words one by one", async () => {
      if (!ffmpegAvailable) return;
      const { ctx, dir } = await project("inspect", 5);
      const id = await addText(ctx, {
        timeline_in: 0,
        timeline_out: 150,
        content: [{ text: LIKE }],
        animation: { preset: "word-reveal" },
      });
      const got = (await getTimelineTool({}, ctx)) as Rec;
      const tracks = ((got.timeline as Rec | undefined)?.tracks ?? []) as Array<{ clips?: Rec[] }>;
      const clip = tracks.flatMap((t) => t.clips ?? []).find((c) => c.id === id);
      const said = JSON.stringify(clip ?? got).slice(0, 800);
      console.log(`[qa-b467] get_timeline's caption: ${said}`); // eslint-disable-line no-console
      expect(clip, said).toBeTruthy();
      expect(clip?.content, said).toEqual([{ text: LIKE }]);
      // inspect_timeline at the middle of each word's third: the frame it attaches is the export's picture, under a
      // grid that is the same in every look. So each look is read against the one before: the ink it gains (a word) and
      // the ink it loses (none).
      const looks: Uint8Array[] = [];
      for (const frame of [25, 75, 125]) {
        const r = (await inspectTimelineTool({ start_frame: frame }, ctx)) as Rec;
        expect(r.ok, JSON.stringify(r).slice(0, 400)).toBe(true);
        const shot =
          ((r._attachments as Array<{ path?: string }> | undefined) ?? [])[0]?.path ?? "";
        expect(shot, JSON.stringify(r).slice(0, 400)).toMatch(/\.jpg$/);
        const jpg = /^([a-zA-Z]:)?[\\/]/.test(shot) ? shot : path.join(dir, shot);
        const raw = path.join(ROOT, `inspect-${frame}.gray`);
        await ff([
          "-y",
          "-v",
          "error",
          "-i",
          jpg,
          "-vf",
          `scale=${W}:${H}`,
          "-f",
          "rawvideo",
          "-pix_fmt",
          "gray",
          raw,
        ]);
        const px = new Uint8Array(await fsp.readFile(raw));
        // The caption's band, away from the frame number in the corner.
        for (let y = 0; y < H; y++)
          for (let x = 0; x < W; x++) if (y < H * 0.35 || y > H * 0.65) px[y * W + x] = 0;
        looks.push(px);
        if (KEEP) await fsp.copyFile(jpg, path.join(KEEP, `inspect-${frame}.jpg`));
      }
      const delta = (a: Uint8Array, b: Uint8Array) => {
        const box = { gained: 0, lost: gained(b, a), x0: W, x1: -1 };
        for (let p = 0; p < a.length; p++)
          if (a[p] < 60 && b[p] > 160) {
            box.gained++;
            box.x0 = Math.min(box.x0, p % W);
            box.x1 = Math.max(box.x1, p % W);
          }
        return box;
      };
      const [second, third] = [delta(looks[0], looks[1]), delta(looks[1], looks[2])];
      const report = `inspect_timeline: frame 75 against 25 ${JSON.stringify(second)}, 125 against 75 ${JSON.stringify(third)}`;
      console.log(`[qa-b467] ${report}`); // eslint-disable-line no-console
      expect(second.gained, `${report}: the second word arrives`).toBeGreaterThan(WORD_PX);
      expect(third.gained, `${report}: the third word arrives`).toBeGreaterThan(WORD_PX);
      expect(second.lost + third.lost, `${report}: nothing drawn earlier goes`).toBeLessThan(
        WORD_PX,
      );
      expect(third.x0, `${report}: the third word lands right of the second`).toBeGreaterThan(
        second.x0,
      );
    }, 240_000);
  },
);

/** The real-speech captions, made once for the cases that read them: the committed recording under a black clip,
 *  add_captions with the word-reveal preset (the shipped whisper-cli, the speech model already on this PC), exported
 *  through the app's export tool. Each caption with its frames. */
let speechMade: Promise<{ caps: Rec[]; frames: Uint8Array[][] }> | null = null;
function speechCaptions(): Promise<{ caps: Rec[]; frames: Uint8Array[][] }> {
  speechMade ??= (async () => {
    // Directly in the temp folder: from there the app finds the speech model where it is on this PC.
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "artdaddy-qa-b467-speech-"));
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
      r = (await addCaptionsTool({ animation: { preset: "word-reveal" } }, ctx)) as Rec;
      if (!r.pending) break;
      await new Promise((done) => setTimeout(done, 5000));
    }
    expect(r.ok, JSON.stringify(r).slice(0, 600)).toBe(true);
    const tl = await loadTimeline(ctx.store);
    const caps = tl.tracks
      .flatMap((t) => t.clips ?? [])
      .filter((c) => c.kind === "text")
      .sort((a, b) => Number(a.timeline_in) - Number(b.timeline_in)) as Rec[];
    expect(caps.length, "captions made from the speech").toBeGreaterThan(1);
    const file = await exported(ctx, "speech");
    const frames: Uint8Array[][] = [];
    for (const [i, cap] of caps.entries()) {
      frames.push(
        await framesOf(file, Number(cap.timeline_in), Number(cap.timeline_out), `speech-${i}`),
      );
      console.log(
        `[qa-b467] real speech caption ${i} at frame ${String(cap.timeline_in)}: runs ${JSON.stringify(cap.content)}; words arrive at ${JSON.stringify(arrivals(frames[i]))}`,
      ); // eslint-disable-line no-console
    }
    await keepNote("speech", { captions: caps, said: SPOKEN_WORDS });
    return { caps, frames };
  })();
  return speechMade;
}
const speechDirs: string[] = [];
afterAll(async () => {
  for (const d of speechDirs)
    await fsp.rm(d, { recursive: true, force: true }).catch(() => undefined);
});

/** Seed `ref`'s transcript where a finished transcription leaves it (whisper's JSON, in the app cache), so add_captions
 *  reads these words through its real door without running the speech engine (as captionsWholePath.e2e.ts does). */
async function seedTranscript(
  ctx: ClientToolContext,
  ref: string,
  words: Array<[string, number, number]>,
): Promise<void> {
  const src = await ctx.store.resolveRef(ref);
  const slot = await transcriptCacheSlot(ctx, String(src), "small", undefined);
  const cache = await ctx.store.appCache();
  if (!src || !slot.key || !cache) throw new Error(`cannot seed a transcript for ${ref}`);
  const ms = (s: number): number => Math.round(s * 1000);
  await cache.put(slot.namespace, slot.key, {
    result: { language: "en" },
    transcription: [
      {
        offsets: { from: ms(words[0][1]), to: ms(words[words.length - 1][2]) },
        text: words.map(([w]) => ` ${w}`).join(""),
        tokens: words.map(([w, start, end]) => ({
          text: ` ${w}`,
          offsets: { from: ms(start), to: ms(end) },
          p: 1,
        })),
      },
    ],
  });
}
