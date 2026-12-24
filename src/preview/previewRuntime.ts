import {
  timelineSources,
  type PreviewEndpoint,
  type PreviewInbound,
  type PreviewOutbound,
  type StillAnimation,
} from "./protocol";
import { previewFailureOf } from "./previewFailure";
import type { PreviewFailure } from "../api/editorEvents";
import { PreviewRenderer } from "./renderer";
import {
  canvasBytes,
  drawnSize,
  previewBudget,
  smaller,
  textureBytes,
  type Size,
} from "./previewBudget";
import { PreviewMemory } from "./previewMemory";
import { type AssetDims, buildScene, type Layer, textLayerToImageLayer } from "./scene";
import { AnimatedStill } from "./stillAnimation";
import { comingUp, StillPictures } from "./stillPictures";
import { textKey, textSize } from "./text";
import { VideoPlaces } from "./videoPlaces";
import { VideoSource } from "./videoSource";
import { canvasFps } from "../timeline/frames";
import { clipKind } from "../timeline/helpers";
import type { Timeline } from "../timeline/model";

export interface PreviewScope {
  postMessage(message: PreviewOutbound, transfer?: Transferable[]): void;
  onmessage: ((event: MessageEvent<PreviewInbound>) => void) | null;
}

/** How long before it comes on the canvas a photo is read, and a poster read again, in seconds of the timeline. */
const SOON_S = 2;

/** The part of the budget the canvas may take. A larger one is drawn smaller, and the window stretches it. */
const CANVAS_SHARE = 1 / 4;

/** What a thumbnail holds while it is made: a copy of the canvas, and a few of a picture at most twice its own size. */
const thumbnailBytes = (canvas: Size, edge: number): number =>
  textureBytes(canvas) + 5 * textureBytes({ w: edge * 2, h: edge * 2 });

export function createMainThreadPreview(): PreviewEndpoint {
  let disposed = false;
  const scope: PreviewScope = {
    onmessage: null,
    postMessage(message) {
      queueMicrotask(() => {
        if (!disposed) endpoint.onmessage?.({ data: message } as MessageEvent<PreviewOutbound>);
      });
    },
  };
  const dispose = startPreviewRuntime(scope);
  const endpoint: PreviewEndpoint = {
    onmessage: null,
    postMessage(message) {
      queueMicrotask(() => {
        if (!disposed) scope.onmessage?.({ data: message } as MessageEvent<PreviewInbound>);
        else if (message.type === "textBitmap") message.bitmap?.close();
      });
    },
    terminate() {
      if (disposed) return;
      disposed = true;
      endpoint.onmessage = null;
      dispose();
    },
  };
  return endpoint;
}

export function startPreviewRuntime(
  scope: PreviewScope,
  /** What the canvas and all layers, photos and captions may hold together (previewBudget.ts). */
  budget = previewBudget(),
): () => void {
  let renderer: PreviewRenderer | null = null;
  const dims = new Map<string, AssetDims>();
  const prepared = new Map<string, string>();
  /** The videos whose size in `dims` is their own, and not their poster's. */
  const measured = new Set<string>();
  /** Posters that could not be read. The next render message tries them again. */
  const posterFailed = new Set<string>();
  const failed = new Set<string>();
  const stills = new Map<string, AnimatedStill>();
  /** The captions asked of the page, and who holds the room for each. */
  const textPending = new Map<string, object>();
  /** The canvas: the project's size, and how many times smaller it is drawn. None while there is no room for it. */
  let canvas: { size: Size; times: number } | null = null;
  const canvasRoom = {};
  let timeline: Timeline | null = null;
  let urls: Record<string, string> = {};
  let posters: Record<string, string> = {};
  let animations: Record<string, StillAnimation> = {};
  let time = 0;
  let dirty = true;
  let lastTime = NaN;
  let lastTimeline: Timeline | null = null;
  let looping = false;
  let stalled = false;
  let disposed = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const post = (message: PreviewOutbound, transfer: Transferable[] = []): void => {
    if (!disposed) scope.postMessage(message, transfer);
  };
  // Said once for a source and a reason: a decoder that dies again on every seek is one failure, not a hundred.
  const failureSaid = new Set<string>();
  const reportFailure = (source: string, reason: PreviewFailure, codec = ""): void => {
    const key = `${source}\u0000${reason}`;
    if (failureSaid.has(key)) return;
    failureSaid.add(key);
    post({ type: "failure", source, reason, codec });
  };
  const current = (source: string, url: string): boolean =>
    !disposed && prepared.get(source) === url;
  const memory: PreviewMemory = new PreviewMemory(
    () => renderer,
    budget,
    (key) => places.dropped(key),
  );
  const places = new VideoPlaces(memory, {
    firstFrame(source) {
      pictures.notNeeded(source);
      post({ type: "firstFrame", source });
    },
    failed: (source) => failed.has(source),
  });
  const pictures = new StillPictures(memory, {
    read(source, size, first, poster) {
      // A poster's shape stands for its video's until the file itself has been read, and the page is not told of it. Without any,
      // the scene stretches the poster over the whole clip box, whatever its aspect.
      if (!poster || !measured.has(source)) dims.set(source, size);
      if (first && !poster) post({ type: "dims", source, w: size.w, h: size.h });
      dirty = true;
    },
    failed(source, error, poster) {
      if (poster) {
        posterFailed.add(source);
        return;
      }
      console.warn(`[preview] image load failed: ${source}`, error);
      reportFailure(source, "image_failed");
      prepared.delete(source);
    },
  });
  /** The pictures to have at hand for those clips: photos, and the posters of videos that have no picture of their own yet. */
  const atHand = ({ photos, videos }: ReturnType<typeof comingUp>): string[] => [
    ...photos,
    ...[...videos].filter((source) => !places.hasPicture(source)),
  ];

  scope.onmessage = (event) => {
    const message = event.data;
    if (disposed) {
      if (message.type === "textBitmap") message.bitmap?.close();
      return;
    }
    if (message.type === "probe") {
      let webgl2 = false;
      try {
        const context = new OffscreenCanvas(1, 1).getContext("webgl2");
        webgl2 = Boolean(context);
        context?.getExtension("WEBGL_lose_context")?.loseContext();
      } catch {}
      post({ type: "capabilities", webgl2 });
    } else if (message.type === "init") {
      try {
        renderer = new PreviewRenderer(message.canvas);
      } catch (error) {
        post({ type: "error", message: String(error) });
        return;
      }
      if (!looping) {
        looping = true;
        loop();
      }
    } else if (message.type === "render") {
      timeline = message.timeline;
      urls = message.urls;
      posters = message.posters ?? {};
      animations = message.animations ?? {};
      time = message.time;
      prepare();
    } else if (message.type === "seek") {
      time = message.time;
    } else if (message.type === "capture") {
      void captureThumbnail(message.requestId, message.maxEdge);
    } else if (message.type === "textBitmap") {
      const room = textPending.get(message.key);
      textPending.delete(message.key);
      try {
        if (message.bitmap && memory.put(message.key, message.bitmap, "caption")) dirty = true;
      } finally {
        message.bitmap?.close();
        if (room) memory.release(room);
      }
    }
  };

  async function captureThumbnail(requestId: number, maxEdge = 480): Promise<void> {
    const room = {};
    try {
      if (!renderer || !timeline?.canvas) throw new Error("nothing to render yet");
      dirty = true;
      render();
      const held = canvas && thumbnailBytes(smaller(canvas.size, canvas.times), maxEdge);
      if (held === null || !memory.claim(room, { bytes: held }, "canvas"))
        throw new Error("no room for a thumbnail now");
      const bytes = await renderer.captureJpeg(maxEdge);
      post({ type: "captured", requestId, bytes }, [bytes]);
    } catch (error) {
      post({ type: "captured", requestId, error: String(error) });
    } finally {
      memory.release(room);
    }
  }

  /** Let go of what no clip uses any more. */
  function keepOnly(used: ReadonlySet<string>): void {
    pictures.keepOnly(used);
    for (const source of new Set([...prepared.keys(), ...dims.keys()])) {
      if (used.has(source)) continue;
      places.remove(source);
      memory.drop((key) => key === source);
      for (const known of [prepared, dims, measured, failed]) known.delete(source);
    }
  }

  function prepare(): void {
    const used = new Set(timelineSources(timeline));
    keepOnly(used);
    for (const [source, still] of stills) {
      if (used.has(source) && animations[source]?.url === still.url) continue;
      still.close();
      stills.delete(source);
    }
    for (const [source, animation] of Object.entries(animations)) {
      if (stills.has(source) || !used.has(source)) continue;
      stills.set(
        source,
        new AnimatedStill(source, animation.url, animation.timing, memory, () => {
          if (!disposed) dirty = true;
        }),
      );
    }
    for (const track of timeline?.tracks ?? []) {
      for (const clip of track.clips ?? []) {
        if (clip.kind === "audio" || clip.kind === "text" || typeof clip.media_ref !== "string")
          continue;
        const source = clip.media_ref;
        const url = urls[source];
        if (!url || prepared.get(source) === url) continue;
        prepared.set(source, url);
        // Its old picture stays on the canvas, in its own shape, until the new one is there.
        measured.delete(source);
        failed.delete(source);
        const kind = clipKind(clip);
        if (kind === "image") pictures.add(source, url);
        else if (kind === "video") {
          const video: VideoSource = places.add(
            source,
            (lease) =>
              new VideoSource(
                url,
                (reason) => reportFailure(source, reason, video.codecFamily),
                lease,
              ),
          );
          void video
            .whenReady()
            .then(() => {
              if (!current(source, url) || places.reader(source) !== video) return;
              dims.set(source, { ...video.dims, end: video.end });
              measured.add(source);
              post({ type: "dims", source, w: video.dims.w, h: video.dims.h });
              dirty = true;
            })
            .catch((error) => {
              if (!current(source, url)) return;
              console.warn(
                `[preview] video not decodable (needs an H.264 proxy?): ${source}`,
                error,
              );
              failed.add(source);
              reportFailure(source, previewFailureOf(error), video.codecFamily);
            });
        }
      }
    }
    posterFailed.clear();
    standInPosters();
    if (!timeline || !renderer) return;
    // How large the next turn draws them is not known before that. Until then they all count as coming up.
    const soon = new Set([
      ...atHand(comingUp(timeline, time, 0)),
      ...atHand(comingUp(timeline, time, SOON_S)),
    ]);
    memory.expect(soon);
    pictures.look([], soon);
  }

  /** A video's poster stands in for its picture until its first real frame is uploaded. It is tried on EVERY render message, not only when the source is first prepared:
   *  the poster of a long clip is made in seconds but its preview copy takes minutes, so the poster arrives AFTER the source was prepared, or for a source that has no URL
   *  at all yet because its codec cannot be decoded here. Both used to be ignored, which left the stage black for the whole wait (UJ-091). A real frame is never replaced
   *  by a poster, however late the poster finishes loading, and one poster is loaded once, unless it had to make room. */
  function standInPosters(): void {
    for (const track of timeline?.tracks ?? []) {
      for (const clip of track.clips ?? []) {
        if (clip.kind === "audio" || clip.kind === "text" || typeof clip.media_ref !== "string")
          continue;
        if (clipKind(clip) === "video" && !places.hasPicture(clip.media_ref))
          standIn(clip.media_ref);
      }
    }
  }

  function standIn(source: string): void {
    const poster = posters[source];
    if (poster && !posterFailed.has(source)) pictures.add(source, poster, true);
  }

  /** Claim the room for a canvas of `size`: as large as it may be, or smaller while there is not that much. Whether it changed. */
  function fitCanvas(size: Size): boolean {
    let finest = 1;
    while (canvasBytes(smaller(size, finest)) > budget * CANVAS_SHARE) finest *= 2;
    if (canvas?.size.w !== size.w || canvas.size.h !== size.h) canvas = null;
    const coarser = canvas?.times ?? finest * 16;
    for (let times = finest; times < coarser; times *= 2) {
      const bytes = canvasBytes(smaller(size, times));
      if (!memory.claim(canvasRoom, { bytes }, "canvas")) continue;
      canvas = { size, times };
      return true;
    }
    return false;
  }

  function loop(): void {
    if (disposed) return;
    memory.turn();
    places.turn();
    try {
      render();
    } catch (error) {
      looping = false;
      post({ type: "error", message: String(error) });
      return;
    }
    timer = setTimeout(loop, 16);
  }

  function render(): void {
    if (disposed || !renderer || !timeline?.canvas) return;
    const drawn = timeline;
    const at = time;
    const changed = dirty || at !== lastTime || drawn !== lastTimeline;
    dirty = false;
    lastTime = at;
    lastTimeline = drawn;
    const scene = buildScene(drawn, at, dims);
    const fps = canvasFps(drawn);
    const resized = fitCanvas({ w: scene.width, h: scene.height });
    /** Every texture this turn draws, whether it is there yet or not, and the layers it is drawn on. */
    const uses = new Map<string, Layer[]>();
    const use = (key: string, layer: Layer): void => {
      uses.set(key, [...(uses.get(key) ?? []), layer]);
    };
    const videoLayers: Layer[] = [];
    for (const layer of scene.layers) {
      if (layer.solid) continue;
      if (layer.kind === "video") {
        videoLayers.push(layer);
        continue;
      }
      const still = stills.get(layer.source);
      if (still && layer.still) {
        // In a transition one picture can be on one track twice, each time at another point of its loop.
        const before = scene.layers.slice(0, scene.layers.indexOf(layer));
        const clip = `${layer.z}:${before.filter(({ still: at, z }) => at && z === layer.z).length}`;
        const key = still.keyFor(fps, layer.still, clip);
        const wanted = still.wantedKey(clip);
        if (wanted !== null && wanted !== key) use(wanted, layer);
        layer.source = key ?? layer.source;
      }
      use(layer.source, layer);
    }
    const textLayers = scene.textLayers.map((text) => textLayerToImageLayer(text, textKey(text)));
    for (const layer of textLayers) use(layer.source, layer);

    const sizes = places.arrange(videoLayers, at);
    for (const [key, layers] of uses) sizes.set(key, drawnSize(layers));
    const times = canvas?.times ?? 1;
    for (const [key, { w, h }] of sizes) sizes.set(key, { w: w / times, h: h / times });
    const soon = atHand(comingUp(drawn, at, SOON_S));
    memory.look(sizes, new Set([...[...stills.values()].flatMap((one) => one.ahead()), ...soon]));

    for (const text of scene.textLayers) {
      const key = textKey(text);
      if (memory.has(key) || textPending.has(key)) continue;
      const texture = textureBytes(textSize(text));
      const room = {};
      if (!memory.claim(room, { bytes: texture, key, texture }, "canvas")) continue;
      textPending.set(key, room);
      post({ type: "needText", key, layer: text });
    }
    for (const { source } of videoLayers) if (sizes.has(source)) standIn(source);
    const inFront = [...scene.layers].sort((left, right) => right.z - left.z);
    pictures.look(
      [...new Set(inFront.map(({ source }) => source))].filter((key) => sizes.has(key)),
      new Set(soon),
    );
    for (const still of stills.values()) still.decode();
    const { changed: moved, starving } = places.show({ w: scene.width, h: scene.height });
    if (starving !== stalled) {
      stalled = starving;
      post({ type: "stalled", stalled });
    }
    if (!canvas) {
      dirty = true;
      return;
    }
    if (!changed && !moved && !resized) return;
    const captions = textLayers.filter(({ source }) => memory.has(source));
    const layers = [...scene.layers, ...captions].sort((left, right) => left.z - right.z);
    renderer.render({ ...scene, layers }, canvas.times);
    post({ type: "rendered", time: at });
  }

  return () => {
    if (disposed) return;
    disposed = true;
    if (timer !== null) clearTimeout(timer);
    scope.onmessage = null;
    places.closeAll();
    pictures.close();
    for (const still of stills.values()) still.close();
    memory.clear();
    renderer?.dispose();
    renderer = null;
    stills.clear();
    prepared.clear();
    dims.clear();
    measured.clear();
    failed.clear();
    textPending.clear();
    timeline = null;
  };
}
