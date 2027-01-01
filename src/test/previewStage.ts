// The web view as the preview sees it, stood in for by objects that count the memory a real one holds out of our sight: video
// decoders with their own stock of pictures, decoded frames, textures, photos on their way to the GPU, the canvas. A test drives
// a whole timeline through the real runtime, scene and file reader, and asks what each layer showed, how often a decoder was
// started, and how much was held at the most.
//
// The test file mocks "./renderer" with StageRenderer and "./loader" with loadStagePicture; a new Stage puts in the rest. This
// file must not import previewRuntime itself: the mocks import this file while the runtime is being loaded.
import { readFileSync } from "node:fs";
import path from "node:path";
import MP4Box, { type MP4ArrayBuffer } from "mp4box";
import { vi } from "vitest";
import type { StillTiming } from "../media/stillFrames";
import { decoderBytes, textureBytes, type Size } from "../preview/previewBudget";
import type { PreviewScope } from "../preview/previewRuntime";
import {
  timelineSources,
  type PreviewInbound,
  type PreviewOutbound,
  type StillAnimation,
} from "../preview/protocol";
import type { Scene } from "../preview/scene";
import { indexedVideoSamples } from "../preview/videoSource";
import { frameAtSeconds } from "../timeline/frames";
import { emptyTimeline, type Clip, type Timeline } from "../timeline/model";

/** One turn of the preview's draw loop. */
const TURN_MS = 16;
/** Pictures a decoder keeps for itself, whatever the page has taken from it: what it refers to and what it decodes into. */
const OWN_PICTURES = 9;
/** How long the memory of a closed decoder takes to come back: a browser frees it on its own time, in another process. */
const CLOSING_MS = 300;
/** Pictures a decoder holds back to put them in the order they are shown in. */
const HELD_BACK = 2;
/** What the canvas takes for each of its pixels, while it is drawn and on its way to the window. */
const CANVAS_PIXEL = 28;
/** Photos and posters nobody reads more of in one turn, when reading takes no time at all. */
const MOST_READS = 1000;

const data = readFileSync(path.resolve("e2e/ui/fixtures/mac-recording-preview.mp4"));

/** The file every video of a stage is read from: 84 pictures over 3 s at uneven times, in three groups. */
const clip = (() => {
  let scale = 1;
  let size = { w: 0, h: 0 };
  let times: number[] = [];
  let end = 0;
  const file = MP4Box.createFile();
  file.onReady = (info) => {
    const track = info.videoTracks[0];
    scale = track.timescale;
    size = { w: track.video.width, h: track.video.height };
    const samples = indexedVideoSamples(file, track.id).sort((a, b) => a.cts - b.cts);
    times = samples.map(({ cts }) => cts);
    end = (times[times.length - 1] + samples[samples.length - 1].duration - times[0]) / scale;
  };
  const whole = data.buffer.slice(
    data.byteOffset,
    data.byteOffset + data.byteLength,
  ) as MP4ArrayBuffer;
  whole.fileStart = 0;
  file.appendBuffer(whole);
  return { scale, size, times, end };
})();

/** What the preview counts for the decoder and the texture of a stage's videos, when nothing else is said of them. */
export const DECODER_BYTES = decoderBytes(clip.size);
export const TEXTURE_BYTES = textureBytes(clip.size);

/** The canvas of a project here, and the smallest budget that leaves `bytes` for what is on it. */
const CANVAS: Size = { w: 1920, h: 1080 };
export function budgetFor(bytes: number): number {
  for (let times = 1; ; times *= 2) {
    const canvas = (CANVAS.w * CANVAS.h * CANVAS_PIXEL) / times ** 2;
    const budget = (bytes + canvas) * (16 / 15);
    if (canvas <= budget / 4) return budget;
  }
}

/** What the pictures of a video are said to be: their size, and whether they have ten bits a value. */
interface Film extends Size {
  tenBit?: boolean;
}

/** The file with a head that says so. What it holds stays the same: the decoders here only count. */
function filmed({ w, h, tenBit }: Film): Uint8Array {
  const out = Uint8Array.from(data);
  const view = new DataView(out.buffer);
  const word = (text: string): number[] => [...Buffer.from(text)];
  const entry = data.indexOf("avc1", data.indexOf("stsd"));
  view.setUint16(entry + 28, w);
  view.setUint16(entry + 30, h);
  if (tenBit) {
    const box = data.indexOf("avcC", entry) - 4;
    const length = view.getUint32(box);
    out.set(word("vp09"), entry);
    // Profile 2, level 5.1, ten bits, one colour for four pixels. What is left of the old box is empty space.
    out.set([0, 0, 0, 20, ...word("vpcC"), 1, 0, 0, 0, 2, 51, 0xa2, 1, 1, 1, 0, 0], box);
    view.setUint32(box + 20, length - 20);
    out.set(word("free"), box + 24);
  }
  return out;
}

/** The frames of an animated still as the app writes them: PNGs back to back. Each says its size, and in a chunk of its own its
 *  number. */
export function framePack(frames: number, { w, h }: Size): Uint8Array<ArrayBuffer> {
  const long = (n: number): number[] => [n >>> 24, (n >> 16) & 255, (n >> 8) & 255, n & 255];
  const chunk = (name: string, body: number[]): number[] => [
    ...long(body.length),
    ...Buffer.from(name),
    ...body,
    ...long(0),
  ];
  return new Uint8Array(
    Array.from({ length: frames }, (_, n) => [
      ...[0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
      ...chunk("IHDR", [...long(w), ...long(h), 8, 6, 0, 0, 0]),
      ...chunk("fRAm", [n]),
      ...chunk("IEND", []),
    ]).flat(),
  );
}
/** The size and the number of one of them. */
export async function frameIn(png: Blob): Promise<Size & { n: number }> {
  const bytes = new DataView(await png.arrayBuffer());
  return { w: bytes.getUint32(16), h: bytes.getUint32(20), n: bytes.getUint8(41) };
}

/** The picture of the file that shows at `seconds`, by its own time in microseconds: the last one at or before it. */
export function pictureAt(seconds: number): number {
  const at = Math.max(0, seconds) * clip.scale + clip.times[0];
  const shown = clip.times.filter((time) => time <= at).at(-1) ?? clip.times[0];
  return Math.round((shown * 1e6) / clip.scale);
}

/** One clip of a test project, in seconds. Left out: a video over the whole project, on a track of its own. */
export interface Tile {
  file: string;
  kind?: "video" | "image" | "text";
  /** Where in its file it starts. */
  from?: number;
  /** When it is on the timeline. */
  at?: [number, number];
  track?: number;
  /** Its size on the canvas, 1 = the whole of it. */
  scale?: number;
  more?: Partial<Clip>;
}

export function project(tiles: Tile[], { fps = 30, seconds = 3, canvas = CANVAS } = {}): Timeline {
  const tracks = new Map<number, Clip[]>();
  for (const [n, tile] of tiles.entries()) {
    const [start, end] = (tile.at ?? [0, seconds]).map((s) => Math.round(s * fps));
    const first = Math.round((tile.from ?? 0) * fps);
    const kind = tile.kind ?? "video";
    const clips = tracks.get(tile.track ?? n) ?? [];
    clips.push({
      id: `clip-${n}`,
      kind,
      ...(kind === "text" ? { text: tile.file } : { media_ref: tile.file }),
      source_in: first,
      source_out: first + end - start,
      timeline_in: start,
      timeline_out: end,
      ...(tile.scale === undefined ? {} : { transform: { scale: tile.scale } }),
      ...tile.more,
    } as Clip);
    tracks.set(tile.track ?? n, clips);
  }
  return {
    ...emptyTimeline(canvas.w, canvas.h, fps),
    tracks: [...tracks].map(([z, clips]) => ({
      id: `track-${z}`,
      kind: clips[0].kind === "text" ? "text" : "video",
      z,
      clips,
    })) as Timeline["tracks"],
  };
}

/** The clips on the canvas at `time` by the layer each is drawn in, and the time in its file. Clips with a transition are not
 *  covered: they are on the canvas outside their own time. */
function onCanvas(
  tiles: Tile[],
  time: number,
  { fps = 30, seconds = 3 } = {},
): Map<number, { tile: Tile; at: number }> {
  const frame = frameAtSeconds(time, fps);
  const out = new Map<number, { tile: Tile; at: number }>();
  for (const [n, tile] of tiles.entries()) {
    const [start, end] = (tile.at ?? [0, seconds]).map((s) => Math.round(s * fps));
    if (tile.kind === "text" || frame < start || frame >= end) continue;
    out.set(tile.track ?? n, {
      tile,
      at: (Math.round((tile.from ?? 0) * fps) + frame - start) / fps,
    });
  }
  return out;
}

/** What each of them must show there: the time of its video's picture, the name of its photo, or nothing past the end of its
 *  file. */
export function expected(
  tiles: Tile[],
  time: number,
  of?: { fps?: number; seconds?: number },
): Map<number, number | string | undefined> {
  const shows = ({ tile, at }: { tile: Tile; at: number }): number | string | undefined => {
    if (tile.kind === "image") return tile.file;
    return at < clip.end ? pictureAt(at) : undefined;
  };
  return new Map([...onCanvas(tiles, time, of)].map(([z, one]) => [z, shows(one)]));
}

/** Turns a layer may go on showing the picture from before a cut or a jump: about a second. */
const LEFT_OVER_TURNS = 62;
/** How far a time may move at once, in seconds, and still be the same moment to a layer. */
const NEAR_S = 0.5;

/** From now on, check on every turn that no layer shows a picture of another cut, or of a moment it has left, for longer than
 *  that. Its poster, or nothing, it may show for as long as it takes. `tiles` says what is on the timeline now. */
export function watchLayers(on: Stage, tiles: () => Tile[]): void {
  const seen = new Map<
    number,
    { file: string; at: number; from: number; to: number; turns: number }
  >();
  on.afterTurn = () => {
    const now = onCanvas(tiles(), on.time);
    for (const z of [...seen.keys()]) if (!now.has(z)) seen.delete(z);
    for (const [z, { tile, at }] of now) {
      const last = seen.get(z);
      const same = last?.file === tile.file && Math.abs(at - last.at) <= NEAR_S;
      const one = same
        ? {
            ...last,
            at,
            from: Math.min(last.from, at),
            to: Math.max(last.to, at),
            turns: last.turns + 1,
          }
        : { file: tile.file, at, from: at, to: at, turns: 0 };
      seen.set(z, one);
      for (const { source, shows } of on.renderer?.drawn.filter((layer) => layer.z === z) ?? []) {
        if (shows === undefined) continue;
        if (!source.startsWith(tile.file)) throw new Error(`layer ${z} shows ${source}`);
        if (typeof shows !== "number" || one.turns <= LEFT_OVER_TURNS) continue;
        if (shows < pictureAt(one.from - NEAR_S) || shows > pictureAt(one.to + NEAR_S))
          throw new Error(
            `layer ${z} has shown the picture at ${shows} us of ${tile.file} for ${one.turns} turns, and is at ${at} s`,
          );
      }
    }
  };
}

let stage: Stage;

interface Drawn {
  z: number;
  source: string;
  opacity: number;
  /** What its texture held: a video picture's time, a photo's name; undefined when it had none and drew nothing. */
  shows: number | string | undefined;
}

interface StageFrame {
  timestamp: number;
  displayWidth: number;
  displayHeight: number;
  bytes: number;
  close(): void;
}

interface StagePicture {
  name: string;
  width: number;
  height: number;
  close(): void;
}

export class StageRenderer {
  readonly held = new Map<string, Size & { shows: number | string }>();
  drawn: Drawn[] = [];
  /** The canvas as it was drawn last. */
  canvas: Size = { w: 0, h: 0 };
  constructor() {
    stage.renderer = this;
  }
  setTexture(source: string, picture: Partial<StageFrame & StagePicture>): void {
    this.held.set(source, {
      shows: picture.timestamp ?? picture.name ?? "",
      w: picture.displayWidth ?? picture.width ?? 0,
      h: picture.displayHeight ?? picture.height ?? 0,
    });
    stage.note();
  }
  shrinkTexture(source: string, size: Size): boolean {
    const large = this.held.get(source);
    if (!large) return false;
    this.held.set("its smaller copy", { ...large, ...size });
    stage.note(); // the large one goes once that is made
    this.held.delete("its smaller copy");
    this.held.set(source, { ...large, ...size });
    return true;
  }
  hasTexture(source: string): boolean {
    return this.held.has(source);
  }
  dropTextures(match: (source: string) => boolean): void {
    for (const key of [...this.held.keys()]) if (match(key)) this.held.delete(key);
  }
  render(scene: Scene, times = 1): void {
    this.canvas = { w: Math.ceil(scene.width / times), h: Math.ceil(scene.height / times) };
    stage.note();
    this.drawn = scene.layers.map(({ z, source, opacity }) => ({
      z,
      source,
      opacity,
      shows: this.held.get(source)?.shows,
    }));
  }
  captureJpeg(): Promise<ArrayBuffer> {
    return Promise.resolve(new ArrayBuffer(1));
  }
  dispose(): void {
    this.held.clear();
    this.canvas = { w: 0, h: 0 };
  }
}

class StageDecoder {
  state: "unconfigured" | "configured" | "closed" = "unconfigured";
  /** Pictures it may still decode in this turn. */
  allowance: number;
  private queue: number[] = [];
  private held: number[] = [];
  private drains: Array<{ done: () => void; fail: (error: Error) => void }> = [];
  private size: Size = { w: 0, h: 0 };
  /** What one of its pictures takes, and how many it has for itself now. */
  pictureBytes = 0;
  own = OWN_PICTURES;
  constructor(private readonly to: { output: (frame: unknown) => void }) {
    this.allowance = stage.picturesPerTurn;
  }
  configure(config: { codec: string; codedWidth: number; codedHeight: number }): void {
    this.state = "configured";
    this.size = { w: config.codedWidth, h: config.codedHeight };
    this.pictureBytes = this.size.w * this.size.h * (config.codec.endsWith(".10") ? 3 : 1.5);
    stage.starts += 1;
    stage.running.add(this);
    stage.note();
  }
  /** Emptied, with its stock of pictures. */
  reset(): void {
    this.state = "unconfigured";
    this.queue = [];
    this.held = [];
    for (const { fail } of this.drains.splice(0)) fail(new Error("reset"));
  }
  decode(chunk: { timestamp: number }): void {
    if (this.state !== "configured") throw new Error("the decoder is closed");
    this.queue.push(chunk.timestamp);
    queueMicrotask(() => this.work());
  }
  flush(): Promise<void> {
    return new Promise((done, fail) => {
      this.drains.push({ done, fail });
      queueMicrotask(() => this.work());
    });
  }
  work(): void {
    while (this.state === "configured" && this.queue.length && this.allowance > 0) {
      this.allowance -= 1;
      this.held.push(this.queue.shift()!);
      this.held.sort((a, b) => a - b);
      while (this.held.length > HELD_BACK) this.emit(this.held.shift()!);
    }
    if (this.state !== "configured" || this.queue.length || !this.drains.length) return;
    while (this.held.length) this.emit(this.held.shift()!);
    for (const { done } of this.drains.splice(0)) done();
  }
  close(): void {
    if (this.state === "closed") return;
    this.state = "closed";
    stage.running.delete(this);
    stage.closing.push({ back: stage.now + CLOSING_MS, bytes: OWN_PICTURES * this.pictureBytes });
    for (const { fail } of this.drains.splice(0)) fail(new Error("closed"));
  }
  private emit(timestamp: number): void {
    if (stage.lost(timestamp)) return;
    const frame: StageFrame = {
      timestamp,
      displayWidth: this.size.w,
      displayHeight: this.size.h,
      bytes: this.pictureBytes,
      close: () => stage.frames.delete(frame),
    };
    this.own -= 1; // the one it wrote is the page's now
    stage.frames.add(frame);
    stage.note();
    this.to.output(frame);
    this.own += 1; // and it begins the next
    stage.note();
  }
}

export async function loadStagePicture(
  name: string,
  admit: (size: Size) => number | null = () => 1,
): Promise<{ bitmap: StagePicture; dims: Size }> {
  const mine = stage;
  mine.loads.push(name);
  mine.checkReads(name);
  mine.loading += 1;
  mine.mostLoading = Math.max(mine.mostLoading, mine.loading);
  try {
    await mine.wait(mine.photoMs / 2);
    if (mine.broken.has(name)) throw new Error(`${name} cannot be read`);
    const dims = mine.photoSizes.get(name) ?? mine.photoSize;
    const times = admit(dims);
    if (times === null) throw new Error(`no room for ${name}`);
    await mine.wait(mine.photoMs / 2);
    const full = mine.picture(name, dims);
    if (times === 1) return { bitmap: full, dims };
    const bitmap = mine.picture(name, {
      w: Math.ceil(dims.w / times),
      h: Math.ceil(dims.h / times),
    });
    full.close();
    return { bitmap, dims };
  } finally {
    mine.loading -= 1;
  }
}

type Start = (scope: PreviewScope, budget?: number) => () => void;

export class Stage {
  now = 0;
  /** Where the playhead is. */
  time = 0;
  /** Called after each turn of the draw loop. */
  afterTurn: () => void = () => {};
  /** Times a decoder was started at a keyframe, a new one or one that ran already. */
  starts = 0;
  readonly running = new Set<StageDecoder>();
  /** What each closed decoder still holds, and when that is back. */
  closing: Array<{ back: number; bytes: number }> = [];
  readonly frames = new Set<StageFrame>();
  readonly pictures = new Set<StagePicture>();
  /** The photos and posters read so far, and how many frames of animated stills were decoded. */
  readonly loads: string[] = [];
  frameReads = 0;
  loading = 0;
  mostLoading = 0;
  private loadsBefore = 0;
  private endless: Error | null = null;
  renderer: StageRenderer | null = null;
  /** The most that was held at any moment since the last `forgetPeak`. */
  peak = 0;
  readonly messages: PreviewOutbound[] = [];
  /** How fast the machine is: pictures each decoder decodes in a turn, and how long a read or a photo takes. */
  picturesPerTurn = Infinity;
  readMs = 0;
  photoMs = 0;
  photoSize: Size = { w: 4000, h: 3000 };
  readonly photoSizes = new Map<string, Size>();
  /** Photos and posters that cannot be read. */
  readonly broken = new Set<string>();
  /** How many of the next reads of a video fail. */
  failingReads = 0;
  /** Videos that are not what the file of a stage says of itself. */
  readonly films = new Map<string, Film>();
  /** The poster of each video that has one. */
  posters: Record<string, string> = {};
  readonly animations: Record<string, StillAnimation> = {};
  private readonly packs = new Map<string, Uint8Array<ArrayBuffer>>();
  /** Pictures of the file the decoders never give, as with a damaged one. */
  lost: (timestamp: number) => boolean = () => false;
  private readonly scope: PreviewScope;
  private readonly stop: () => void;

  constructor(
    start: Start,
    readonly budget = Infinity,
  ) {
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    stage = this;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    vi.stubGlobal("VideoDecoder", StageDecoder);
    vi.stubGlobal(
      "EncodedVideoChunk",
      class {
        readonly timestamp: number;
        constructor(input: { timestamp: number }) {
          this.timestamp = input.timestamp;
        }
      },
    );
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      const pack = this.packs.get(url);
      if (pack) return new Response(pack);
      const film = this.films.get(url);
      const whole = film ? filmed(film) : data;
      const range = new Headers(init?.headers).get("Range")!.match(/bytes=(\d+)-(\d+)/)!;
      const from = Number(range[1]);
      const to = Math.min(Number(range[2]) + 1, whole.length);
      await this.wait(this.readMs);
      if (this.failingReads > 0) {
        this.failingReads -= 1;
        throw new Error("the disk is gone");
      }
      return {
        ok: true,
        status: 206,
        headers: new Headers({ "Content-Range": `bytes ${from}-${to - 1}/${whole.length}` }),
        body: null,
        arrayBuffer: async () => new Uint8Array(whole.subarray(from, to)).buffer,
      };
    });
    vi.stubGlobal("createImageBitmap", async (png: Blob) => {
      this.frameReads += 1;
      const { w, h, n } = await frameIn(png);
      await this.wait(this.photoMs);
      return this.picture(`frame ${n}`, { w, h });
    });
    this.scope = {
      onmessage: null,
      postMessage: (message) => {
        this.messages.push(message);
        if (message.type === "needText") this.answerText(message.key, message.layer.box);
      },
    };
    this.stop = start(this.scope, Number.isFinite(budget) ? budget : undefined);
    this.send({ type: "init", canvas: {} as OffscreenCanvas });
  }

  send(message: PreviewInbound): void {
    this.scope.onmessage?.({ data: message } as MessageEvent<PreviewInbound>);
  }

  /** Open or change the project. Every file of it can be read. */
  show(timeline: Timeline, time = 0): void {
    const urls = Object.fromEntries(timelineSources(timeline).map((source) => [source, source]));
    const { posters, animations } = this;
    this.time = time;
    this.send({ type: "render", timeline, time, urls, posters, animations });
  }

  /** From the next change on, the photo `source` moves: `count` frames, a tenth of a second each, over and over. */
  animate(source: string, count: number, size: Size): StillTiming {
    const pts = Array.from({ length: count }, (_, n) => n * 10);
    const timing: StillTiming = { den: 100, pts, period: count * 10, passes: Infinity };
    this.packs.set(`${source}.pack`, framePack(count, size));
    this.animations[source] = { url: `${source}.pack`, timing };
    return timing;
  }

  /** Pictures that push each other out and are read again at once would keep a turn from ever ending. */
  checkReads(name: string): void {
    if (this.loads.length - this.loadsBefore <= MOST_READS) return;
    this.endless = new Error(`${name} and others are read over and over within one turn`);
    throw this.endless;
  }

  wait(ms: number): Promise<void> | void {
    if (ms > 0) return new Promise((resolve) => setTimeout(resolve, ms));
  }

  /** A picture in memory, until it is closed. */
  picture(name: string, { w, h }: Size): StagePicture {
    const bitmap: StagePicture = {
      name,
      width: w,
      height: h,
      close: () => this.pictures.delete(bitmap),
    };
    this.pictures.add(bitmap);
    this.note();
    return bitmap;
  }

  seek(time: number): void {
    this.time = time;
    this.send({ type: "seek", time });
  }

  /** Let the draw loop turn `count` times, with everything it asked for (reads, pictures) landing in between. */
  async turns(count: number): Promise<void> {
    for (let turn = 0; turn < count; turn += 1) {
      this.now += TURN_MS;
      for (const decoder of [...this.running]) {
        decoder.allowance = this.picturesPerTurn;
        decoder.work();
      }
      await vi.advanceTimersByTimeAsync(TURN_MS);
      await new Promise((resolve) => setImmediate(resolve));
      if (this.endless) throw this.endless;
      this.loadsBefore = this.loads.length;
      this.note();
      this.afterTurn();
    }
  }

  /** Play from `from` to `to` seconds as the page does: the time of each of the project's frames, for as long as it lasts. */
  async play(from: number, to: number, fps = 30): Promise<void> {
    for (let frame = Math.round(from * fps); frame <= Math.round(to * fps); frame += 1) {
      this.seek(frame / fps);
      await this.turns(Math.max(1, Math.round(1000 / fps / TURN_MS)));
    }
  }

  /** What the layers on track `z` show now, from the back. */
  shown(z: number): Array<number | string | undefined> {
    return (this.renderer?.drawn ?? []).filter((layer) => layer.z === z).map(({ shows }) => shows);
  }

  /** What is held now: decoders with their own pictures, those just closed, pictures lent to the page, textures, photos, the
   *  canvas. */
  bytes(): number {
    this.closing = this.closing.filter(({ back }) => back > this.now);
    const { w, h } = this.renderer?.canvas ?? { w: 0, h: 0 };
    let sum = w * h * CANVAS_PIXEL + this.textures();
    for (const { own, pictureBytes } of this.running) sum += own * pictureBytes;
    for (const { bytes } of [...this.closing, ...this.frames]) sum += bytes;
    for (const { width, height } of this.pictures) sum += width * height * 4;
    return sum;
  }

  /** What the textures take of it. */
  textures(): number {
    return [...(this.renderer?.held.values() ?? [])].reduce((sum, { w, h }) => sum + w * h * 4, 0);
  }

  note(): void {
    this.peak = Math.max(this.peak, this.bytes());
  }

  forgetPeak(): void {
    this.peak = this.bytes();
  }

  /** Stop the runtime, as leaving the project does. */
  leave(): void {
    this.stop();
  }

  private answerText(key: string, box: Size): void {
    queueMicrotask(() => {
      const bitmap = this.picture(key, { w: Math.round(box.w), h: Math.round(box.h) });
      this.send({ type: "textBitmap", key, bitmap: bitmap as unknown as ImageBitmap });
    });
  }
}

export function closeStage(): void {
  stage?.leave();
  vi.useRealTimers();
  vi.unstubAllGlobals();
}
