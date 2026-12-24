// The web view as the preview sees it, stood in for by objects that count the memory a real one holds out of our sight: video
// decoders with their own stock of pictures, decoded frames, textures, photos on their way to the GPU. A test drives a whole
// timeline through the real runtime, scene and file reader, and asks what each layer showed, how many decoders were made, and
// how much was held at the most.
//
// The test file mocks "./renderer" with StageRenderer and "./loader" with loadStagePicture; a new Stage puts in the rest. This
// file must not import previewRuntime itself: the mocks import this file while the runtime is being loaded.
import { readFileSync } from "node:fs";
import path from "node:path";
import MP4Box, { type MP4ArrayBuffer } from "mp4box";
import { vi } from "vitest";
import type { PreviewScope } from "../preview/previewRuntime";
import { timelineSources, type PreviewInbound, type PreviewOutbound } from "../preview/protocol";
import type { Scene } from "../preview/scene";
import { indexedVideoSamples } from "../preview/videoSource";
import { frameAtSeconds } from "../timeline/frames";
import { emptyTimeline, type Clip, type Timeline } from "../timeline/model";

/** One turn of the preview's draw loop. */
const TURN_MS = 16;
/** Pictures a decoder keeps for itself, whatever the page has taken from it: what it refers to and what it decodes into. */
const OWN_PICTURES = 12;
/** How long the memory of a closed decoder takes to come back: a browser frees it on its own time, in another process. */
const CLOSING_MS = 300;
/** Pictures a decoder holds back to put them in the order they are shown in. */
const HELD_BACK = 2;

const data = readFileSync(path.resolve("e2e/ui/fixtures/mac-recording-preview.mp4"));

/** The file every video of a stage is read from: 84 pictures over 3 s at uneven times, in three groups. */
const clip = (() => {
  let scale = 1;
  let size = { w: 0, h: 0 };
  let times: number[] = [];
  const file = MP4Box.createFile();
  file.onReady = (info) => {
    const track = info.videoTracks[0];
    scale = track.timescale;
    size = { w: track.video.width, h: track.video.height };
    times = indexedVideoSamples(file, track.id)
      .map((sample) => sample.cts)
      .sort((a, b) => a - b);
  };
  const whole = data.buffer.slice(
    data.byteOffset,
    data.byteOffset + data.byteLength,
  ) as MP4ArrayBuffer;
  whole.fileStart = 0;
  file.appendBuffer(whole);
  return { scale, size, times };
})();

/** What one decoded picture and one texture of a stage's videos weigh. */
export const PICTURE_BYTES = clip.size.w * clip.size.h * 1.5;
export const TEXTURE_BYTES = clip.size.w * clip.size.h * 4;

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

export function project(tiles: Tile[], { fps = 30, seconds = 3 } = {}): Timeline {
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
    ...emptyTimeline(1920, 1080, fps),
    tracks: [...tracks].map(([z, clips]) => ({
      id: `track-${z}`,
      kind: clips[0].kind === "text" ? "text" : "video",
      z,
      clips,
    })) as Timeline["tracks"],
  };
}

/** What each clip on the canvas at `time` must show there (the time of its picture), by the layer it is drawn in. Clips with
 *  a transition are not covered: they are on the canvas outside their own time. */
export function expected(
  tiles: Tile[],
  time: number,
  { fps = 30, seconds = 3 } = {},
): Map<number, number> {
  const frame = frameAtSeconds(time, fps);
  const out = new Map<number, number>();
  for (const [n, tile] of tiles.entries()) {
    const [start, end] = (tile.at ?? [0, seconds]).map((s) => Math.round(s * fps));
    if ((tile.kind ?? "video") !== "video" || frame < start || frame >= end) continue;
    out.set(
      tile.track ?? n,
      pictureAt((Math.round((tile.from ?? 0) * fps) + frame - start) / fps),
    );
  }
  return out;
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
  close(): void;
}

interface StagePicture {
  name: string;
  width: number;
  height: number;
  close(): void;
}

export class StageRenderer {
  readonly held = new Map<string, { shows: number | string; bytes: number }>();
  drawn: Drawn[] = [];
  constructor() {
    stage.renderer = this;
  }
  setTexture(source: string, picture: Partial<StageFrame & StagePicture>): void {
    const width = picture.displayWidth ?? picture.width ?? 0;
    const height = picture.displayHeight ?? picture.height ?? 0;
    this.held.set(source, {
      shows: picture.timestamp ?? picture.name ?? "",
      bytes: width * height * 4,
    });
    stage.note();
  }
  hasTexture(source: string): boolean {
    return this.held.has(source);
  }
  dropTextures(match: (source: string) => boolean): void {
    for (const key of [...this.held.keys()]) if (match(key)) this.held.delete(key);
  }
  render(scene: Scene): void {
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
  }
}

class StageDecoder {
  state: "unconfigured" | "configured" | "closed" = "unconfigured";
  /** Pictures it may still decode in this turn. */
  allowance: number;
  private queue: number[] = [];
  private held: number[] = [];
  private drains: Array<{ done: () => void; fail: (error: Error) => void }> = [];
  constructor(private readonly to: { output: (frame: unknown) => void }) {
    stage.made += 1;
    this.allowance = stage.picturesPerTurn;
  }
  configure(): void {
    this.state = "configured";
    stage.running.add(this);
    stage.note();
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
    stage.closing.push(stage.now + CLOSING_MS);
    for (const { fail } of this.drains.splice(0)) fail(new Error("closed"));
  }
  private emit(timestamp: number): void {
    if (stage.lost(timestamp)) return;
    const frame: StageFrame = {
      timestamp,
      displayWidth: clip.size.w,
      displayHeight: clip.size.h,
      close: () => stage.frames.delete(frame),
    };
    stage.frames.add(frame);
    stage.note();
    this.to.output(frame);
  }
}

export async function loadStagePicture(
  name: string,
): Promise<{ bitmap: StagePicture; dims: { w: number; h: number } }> {
  const mine = stage;
  mine.loads.push(name);
  mine.loading += 1;
  mine.mostLoading = Math.max(mine.mostLoading, mine.loading);
  if (mine.photoMs) await new Promise((resolve) => setTimeout(resolve, mine.photoMs));
  mine.loading -= 1;
  const { w, h } = mine.photoSize;
  const bitmap: StagePicture = {
    name,
    width: w,
    height: h,
    close: () => mine.pictures.delete(bitmap),
  };
  mine.pictures.add(bitmap);
  mine.note();
  return { bitmap, dims: { w, h } };
}

type Start = (scope: PreviewScope, budget?: number) => () => void;

export class Stage {
  now = 0;
  /** Decoders made so far, running or not. */
  made = 0;
  readonly running = new Set<StageDecoder>();
  /** When the memory of each closed decoder is back. */
  closing: number[] = [];
  readonly frames = new Set<StageFrame>();
  readonly pictures = new Set<StagePicture>();
  readonly loads: string[] = [];
  loading = 0;
  mostLoading = 0;
  renderer: StageRenderer | null = null;
  /** The most that was held at any moment since the last `forgetPeak`. */
  peak = 0;
  readonly messages: PreviewOutbound[] = [];
  /** How fast the machine is: pictures each decoder decodes in a turn, and how long a read or a photo takes. */
  picturesPerTurn = Infinity;
  readMs = 0;
  photoMs = 0;
  photoSize = { w: 4000, h: 3000 };
  /** Pictures of the file the decoders never give, as with a damaged one. */
  lost: (timestamp: number) => boolean = () => false;
  private readonly scope: PreviewScope;
  private readonly stop: () => void;

  constructor(start: Start, budget?: number) {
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
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      const range = new Headers(init.headers).get("Range")!.match(/bytes=(\d+)-(\d+)/)!;
      const from = Number(range[1]);
      const to = Math.min(Number(range[2]) + 1, data.length);
      if (this.readMs) await new Promise((resolve) => setTimeout(resolve, this.readMs));
      return {
        ok: true,
        status: 206,
        headers: new Headers({ "Content-Range": `bytes ${from}-${to - 1}/${data.length}` }),
        body: null,
        arrayBuffer: async () => new Uint8Array(data.subarray(from, to)).buffer,
      };
    });
    this.scope = {
      onmessage: null,
      postMessage: (message) => {
        this.messages.push(message);
        if (message.type === "needText") this.answerText(message.key, message.layer.box);
      },
    };
    this.stop = start(this.scope, budget);
    this.send({ type: "init", canvas: {} as OffscreenCanvas });
  }

  send(message: PreviewInbound): void {
    this.scope.onmessage?.({ data: message } as MessageEvent<PreviewInbound>);
  }

  /** Open or change the project. Every file of it can be read. */
  show(timeline: Timeline, time = 0): void {
    const urls = Object.fromEntries(timelineSources(timeline).map((source) => [source, source]));
    this.send({ type: "render", timeline, time, urls });
  }

  seek(time: number): void {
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
      this.note();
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

  /** What is held now: decoders with their own pictures, those just closed, pictures lent to the page, textures, photos. */
  bytes(): number {
    this.closing = this.closing.filter((back) => back > this.now);
    let sum = (this.running.size + this.closing.length) * OWN_PICTURES * PICTURE_BYTES;
    sum += this.frames.size * PICTURE_BYTES + this.textures();
    for (const { width, height } of this.pictures) sum += width * height * 4;
    return sum;
  }

  /** What the GPU holds of it. */
  textures(): number {
    return [...(this.renderer?.held.values() ?? [])].reduce((sum, { bytes }) => sum + bytes, 0);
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

  private answerText(key: string, box: { w: number; h: number }): void {
    const bitmap: StagePicture = {
      name: key,
      width: Math.round(box.w),
      height: Math.round(box.h),
      close: () => this.pictures.delete(bitmap),
    };
    queueMicrotask(() => {
      this.pictures.add(bitmap);
      this.send({ type: "textBitmap", key, bitmap: bitmap as unknown as ImageBitmap });
    });
  }
}

export function closeStage(): void {
  stage?.leave();
  vi.useRealTimers();
  vi.unstubAllGlobals();
}
