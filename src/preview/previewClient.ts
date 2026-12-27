// Main-thread half of the worker-backed preview. Owns the Worker and the
// source→URL resolution (which needs Tauri, so it MUST stay on the main thread),
// and turns timeline/time changes into worker messages:
//   - timeline changed  -> full `render` with freshly resolved asset urls
//   - only the time moved -> cheap `seek` (worker reuses the last timeline+urls)
// so we never re-clone a 300-clip timeline across the worker boundary per frame.
import { loadBundledFonts } from "./fonts";
import { setAssetDims } from "./assetDims";
import { sharedNow } from "./firstPicture";
import { FirstPictureLog } from "./firstPictureLog";
import type {
  LighterShown,
  PreviewEndpoint,
  PreviewInbound,
  PreviewOutbound,
  StillAnimation,
} from "./protocol";
import { timelineSources } from "./protocol";
import { lighterCopiesOn, onLighterCopiesChanged } from "./lighterSwitch";
import {
  checkLighterPictures,
  knownFile,
  lighterPictureFailed,
  resolveLighterPicture,
  resolvePosterUrl,
  resolvePreviewUrl,
  resolveStillAnimation,
} from "./resolve";
import type { TextLayer } from "./scene";
import { rasterizeText } from "./text";
import { recordPreview, type PreviewFacts } from "../api/editorEvents";
import { kindOf } from "../media/formats";
import { appLog } from "../platform/appLog";
import { withStillKinds } from "../timeline/helpers";
import type { Timeline } from "../timeline/model";
import { projectIdOfDir } from "../tools/dataRoot";
import type { ProjectStoreAccess } from "../tools/store";

export interface PreviewClient {
  /** Push the current timeline + playhead to the worker. */
  render(timeline: Timeline | null, time: number): void;
  /** Update the project store used to resolve sources (e.g. after a project switch). */
  setStore(store: ProjectStoreAccess | null): void;
  /** Grab the current composited frame as JPEG bytes (project thumbnail), or
   *  null if capture failed / timed out. */
  capture(maxEdge?: number): Promise<Uint8Array | null>;
  /** Tear down the worker, which closes what it holds first. */
  dispose(): void;
}

export interface PreviewClientDeps {
  /** Override worker construction (tests inject a fake). */
  createWorker?: () => Worker;
  createFallback?: () => PreviewEndpoint | Promise<PreviewEndpoint>;
  /** Override source resolution (tests inject a fake). */
  resolve?: (
    store: ProjectStoreAccess,
    source: string,
    checking?: (waiting: boolean) => void,
  ) => Promise<string | null>;
  /** Override the animated-still lookup (tests inject a fake). */
  resolveAnimation?: (store: ProjectStoreAccess, source: string) => Promise<StillAnimation | null>;
  /** Override the look-up of a video's lighter copy (tests inject a fake). */
  resolveLighter?: typeof resolveLighterPicture;
  /** Called when the worker reports it could not start / render. */
  onError?: (message: string) => void;
  /** Called when a visible video layer runs out of decoded frames, and again when it
   *  recovers. Drives the playhead hold; see stallGate.ts. */
  onStalled?: (stalled: boolean) => void;
  /** Called for each picture drawn with every frame it needs, with the time it was drawn for. A worker still starting
   *  up draws none, which its silence about a stall would not show. */
  onDrawn?: (atSec: number) => void;
  /** Where what the preview learns about itself goes: how long the first picture took, a stretch where the picture stood still,
   *  a video it could not show. Words and numbers only (api/editorEvents.ts). Tests inject a fake. */
  report?: (facts: PreviewFacts) => void;
  /** Where the lines go that say what the first picture of each video waited for (firstPictureLog.ts): the app's own log, which
   *  stays on this PC. Tests inject a fake. */
  log?: (line: string) => void;
  /** The clock, in milliseconds, behind those times. Tests inject a fake. */
  now?: () => number;
}

/** How often the files whose lighter copies are on screen are looked at: one can be replaced while nobody edits. */
const CHECK_LIGHTER_MS = 3_000;

/** A stretch where the picture stood still shorter than this is the ordinary catching up after a seek, not worth a record. */
const MIN_STALL_MS = 1_000;

/** How long a worker may take to close what it holds. One that has not by then hangs, and is ended as it is. */
const SHUTDOWN_MS = 1_000;

/** End a worker that draws. Ended at once, it would leave open the pictures its decoders gave out, and their memory would
 *  come back only when the browser gets to it. So it is asked to close them, and ended when it says that it has. */
function retire(worker: Worker): void {
  const end = (): void => {
    clearTimeout(limit);
    worker.terminate();
  };
  const limit = setTimeout(end, SHUTDOWN_MS);
  worker.onmessage = (event: MessageEvent<PreviewOutbound>) => {
    if (event.data.type === "disposed") end();
  };
  worker.postMessage({ type: "dispose" } satisfies PreviewInbound);
}

/** Cold-start timing, as standard performance entries so a driver session (or DevTools) can read
 *  them without the app carrying its own log. Each phase is marked ONCE: what matters is the first
 *  picture after a project opens, and a mark per frame would bury it. */
const marked = new Set<string>();
function mark(phase: string): void {
  if (marked.has(phase) || typeof performance === "undefined") return;
  marked.add(phase);
  try {
    performance.mark(`preview:${phase}`);
    if (phase !== "render-requested") {
      performance.measure(`preview:${phase}-since-request`, "preview:render-requested");
    }
  } catch {
    /* the origin mark is missing (a seek before any render): timing is best-effort */
  }
}

export function createPreviewClient(
  canvas: HTMLCanvasElement,
  deps: PreviewClientDeps = {},
): PreviewClient {
  const resolve = deps.resolve ?? resolvePreviewUrl;
  const resolveAnimation = deps.resolveAnimation ?? resolveStillAnimation;
  let worker: Worker | null = null;
  try {
    worker = deps.createWorker
      ? deps.createWorker()
      : new Worker(new URL("./previewWorker.ts", import.meta.url), { type: "module" });
  } catch {}

  let ready = false;
  let disposed = false;
  let failed = false;
  let startingFallback = false;
  let endpoint: PreviewEndpoint | null = worker;
  let probeTimer: ReturnType<typeof setTimeout> | null = null;

  // What the preview learns about itself, said once each and never able to disturb the picture.
  const clock =
    deps.now ?? (() => (typeof performance === "undefined" ? Date.now() : performance.now()));
  const say =
    deps.report ??
    ((facts: PreviewFacts) => recordPreview(facts, projectIdOfDir(store?.projectDir ?? "")));
  const tell = (facts: PreviewFacts): void => {
    try {
      say(facts);
    } catch {
      /* a record is a beacon, not a feature */
    }
  };
  // From the moment a timeline that has video was first asked for to the first decoded picture of it: the wait a person
  // feels at the start of a project. Counted once for each project (the store), and only for one that has video in it.
  let videoAskedAt: number | null = null;
  let firstPictureSaid = false;
  // A stretch where a visible video layer had no picture to show, after the first one had come. The playhead holds meanwhile.
  let stoodStillSince: number | null = null;
  // The same wait cut into what it was for, for every video, written to this PC's own log and never told to `say`.
  const first = new FirstPictureLog(deps.log ?? appLog, deps.now ?? sharedNow);
  // The worker's last word on a missing picture: what it draws meanwhile is not every picture due.
  let lacking = false;
  const failuresSaid = new Set<string>();
  const failureOnce = (source: string, reason: PreviewFacts["reason"], codec = ""): void => {
    const key = `${source}\u0000${reason}`;
    if (failuresSaid.has(key)) return;
    failuresSaid.add(key);
    first.failed(source, reason);
    tell({ what: "failure", reason, codec });
  };
  const endStandStill = (): void => {
    if (stoodStillSince === null) return;
    const ms = clock() - stoodStillSince;
    stoodStillSince = null;
    if (ms >= MIN_STALL_MS) tell({ what: "stall", ms });
  };
  const resetForProject = (): void => {
    endStandStill();
    videoAskedAt = null;
    firstPictureSaid = false;
    failuresSaid.clear();
    first.reset();
  };
  const queued: Array<{ message: PreviewInbound; transfer: Transferable[] }> = [];
  const post = (message: PreviewInbound, transfer: Transferable[] = []): void => {
    if (disposed || failed) {
      if (message.type === "textBitmap") message.bitmap?.close();
      return;
    }
    if (!ready) queued.push({ message, transfer });
    else endpoint?.postMessage(message, transfer);
  };
  const pendingCaptures = new Map<
    number,
    {
      settle: (bytes: Uint8Array | null) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  const settleCaptures = (): void => {
    for (const pending of pendingCaptures.values()) {
      clearTimeout(pending.timer);
      pending.settle(null);
    }
    pendingCaptures.clear();
  };
  const retireQueued = (): void => {
    for (const pending of queued.splice(0)) {
      if (pending.message.type === "textBitmap") pending.message.bitmap?.close();
    }
  };
  /** End whatever draws, once. A worker that never got the canvas has nothing open. */
  const end = (): void => {
    if (worker && endpoint === worker && ready) retire(worker);
    else {
      endpoint?.terminate();
      if (endpoint !== worker) worker?.terminate();
    }
    endpoint = worker = null;
  };
  const fail = (message: string): void => {
    if (disposed || failed) return;
    failed = true;
    if (probeTimer !== null) clearTimeout(probeTimer);
    retireQueued();
    settleCaptures();
    end();
    failureOnce("", "worker_failed");
    deps.onError?.(message);
  };
  const receive = (e: MessageEvent<PreviewOutbound>): void => {
    if (disposed || failed) return;
    if (e.data.type === "capabilities") {
      first.graphics(e.data.chip ?? "unknown");
      if (ready || startingFallback) return;
      if (!e.data.webgl2) {
        void startFallback();
        return;
      }
      if (probeTimer !== null) clearTimeout(probeTimer);
      try {
        const offscreen = canvas.transferControlToOffscreen();
        endpoint?.postMessage({ type: "init", canvas: offscreen } satisfies PreviewInbound, [
          offscreen,
        ]);
        ready = true;
        flushQueued();
      } catch (error) {
        fail(String(error));
      }
    } else if (e.data.type === "error") fail(e.data.message);
    else if (e.data.type === "stalled") {
      lacking = e.data.stalled;
      deps.onStalled?.(e.data.stalled);
      // Only after the first picture: the wait before it is the first picture's own time.
      if (e.data.stalled) {
        if (firstPictureSaid && stoodStillSince === null) stoodStillSince = clock();
      } else endStandStill();
    } else if (e.data.type === "rendered") {
      first.drew();
      if (!lacking) deps.onDrawn?.(e.data.time);
    } else if (e.data.type === "firstFrame") {
      mark("first-frame");
      if (videoAskedAt !== null && !firstPictureSaid) {
        firstPictureSaid = true;
        tell({ what: "first_frame", ms: clock() - videoAskedAt });
      }
    } else if (e.data.type === "picture") first.heard(e.data);
    else if (e.data.type === "failure") failureOnce(e.data.source, e.data.reason, e.data.codec);
    else if (e.data.type === "lighterFailed") lighterPictureFailed(e.data.url);
    else if (e.data.type === "needText") void answerText(e.data.key, e.data.layer);
    else if (e.data.type === "dims") setAssetDims(e.data.source, { w: e.data.w, h: e.data.h });
    else if (e.data.type === "captured") {
      const pending = pendingCaptures.get(e.data.requestId);
      if (pending) {
        pendingCaptures.delete(e.data.requestId);
        clearTimeout(pending.timer);
        pending.settle(e.data.bytes ? new Uint8Array(e.data.bytes) : null);
      }
    }
  };
  const attach = (next: PreviewEndpoint): void => {
    next.onmessage = (event) => {
      if (endpoint === next) receive(event);
    };
  };
  function flushQueued(): void {
    for (const pending of queued.splice(0))
      endpoint?.postMessage(pending.message, pending.transfer);
  }
  async function startFallback(): Promise<void> {
    if (disposed || failed || ready || startingFallback) return;
    startingFallback = true;
    if (probeTimer !== null) clearTimeout(probeTimer);
    endpoint = null;
    worker?.terminate();
    try {
      const local = deps.createFallback
        ? await deps.createFallback()
        : (await import("./previewRuntime")).createMainThreadPreview();
      if (disposed || failed) {
        local.terminate();
        return;
      }
      endpoint = local;
      attach(local);
      local.postMessage({ type: "init", canvas } satisfies PreviewInbound);
      ready = true;
      flushQueued();
    } catch (error) {
      fail(String(error));
    }
  }

  /** Rasterize a caption HERE, not in the worker: a FontFace registered on a
   *  worker loads but never reaches its OffscreenCanvas, so the worker would draw
   *  the bundled families in Times and the preview would stop matching the export.
   *  Waits for the faces so the first caption isn't cached in the fallback. */
  async function answerText(key: string, layer: TextLayer): Promise<void> {
    let bitmap: ImageBitmap | null = null;
    try {
      await loadBundledFonts(document.fonts);
      bitmap = await rasterizeText(layer);
    } catch {
      /* fall through: the worker skips a layer it never receives a bitmap for */
    }
    if (disposed || failed) {
      bitmap?.close();
      return;
    }
    post(
      { type: "textBitmap", key, ...(bitmap ? { bitmap } : {}) } satisfies PreviewInbound,
      bitmap ? [bitmap] : [],
    );
  }

  let captureSeq = 0;
  let store: ProjectStoreAccess | null = null;
  /** The file `src` names, or null: what the look-up of its URL found, else asked now. The timeline is drawn again at every
   *  finished picture and copy, whichever film's it is, and asking the disk then about every source still waiting for its
   *  copy read the whole library once for each (art-daddy/backlog#740). */
  const lookedUpFile = async (s: ProjectStoreAccess, src: string): Promise<string | null> => {
    const known = knownFile(s, src);
    return known === undefined ? s.resolveRef(src) : known;
  };
  /** A source with no URL is a failure only when its FILE is not there. Otherwise the preview is waiting for the smaller copy it
   *  needs (made right after an import, and the timeline is drawn again when it lands), and that wait is already part of the
   *  first picture's time. A copy that cannot be made is told by the media fact (`proxy: failed`), apart from a missing file.
   *  `file` is what `fileOf` found: a path it kept may be of a file that is gone by now, so `lookedUpFile` is asked. Dropped when
   *  it cannot be told (the filesystem did not answer) or the project changed while it was asked. */
  const sayWhyNoUrl = async (
    s: ProjectStoreAccess,
    src: string,
    file: string | null | undefined,
    lookUp: number,
  ): Promise<void> => {
    if (file !== null) {
      try {
        file = await lookedUpFile(s, src);
      } catch {
        return;
      }
    }
    if (disposed || failed || store !== s) return;
    // A look-up that began after this one asks for itself, and may have found the URL.
    if (lookUp === token) first.noAddress(src, file === null ? "offline" : "copy_turn");
    if (file === null) failureOnce(src, "unresolved");
  };
  let lastTimeline: Timeline | null = null;
  // The page's latest time: a render sent after its look-up must not undo a seek made during it.
  let playhead = 0;
  let token = 0; // guards against a slow resolve clobbering a newer timeline
  // Where the FILE each ref names is (its type never changes), so a clip stored as "video" whose file
  // is a still is drawn as the still it is: the export's rule (helpers.withStillKinds).
  const filePaths = new Map<string, string>();
  /** Its path; null when it is not there, and undefined when nobody can tell now. */
  async function fileOf(s: ProjectStoreAccess, src: string): Promise<string | null | undefined> {
    const key = `${s.projectDir}\u0000${src}`;
    const known = filePaths.get(key);
    if (known) return known;
    try {
      const abs = await lookedUpFile(s, src);
      if (abs) filePaths.set(key, abs); // an unresolved ref is asked again once its file lands
      return abs;
    } catch {
      return undefined; // best-effort: the stored kind stands
    }
  }

  /** Where a source's picture is decoded from: its file, or with the switch on the lighter copy of it (lighterCopy.ts),
   *  which then comes with how the file is shown. */
  async function pictureOf(
    s: ProjectStoreAccess,
    src: string,
  ): Promise<{ url: string | null; shown?: LighterShown }> {
    const url = await resolve(s, src, (waiting) => first.checks(src, waiting));
    if (!url || !lighterCopiesOn()) return { url };
    const find = deps.resolveLighter ?? resolveLighterPicture;
    const copy = await find(s, src, url).catch(() => null);
    return copy ? { url: copy.url, shown: { w: copy.w, h: copy.h, clock: copy.clock } } : { url };
  }

  /** Runs only while a lighter copy is on the timeline that was drawn last. */
  let lighterCheck: ReturnType<typeof setInterval> | null = null;
  function checkLighter(shown: boolean): void {
    if (shown === (lighterCheck !== null)) return;
    if (lighterCheck !== null) clearInterval(lighterCheck);
    lighterCheck = shown
      ? setInterval(() => {
          if (store) void checkLighterPictures(store);
        }, CHECK_LIGHTER_MS)
      : null;
  }

  async function resolveAndRender(timeline: Timeline): Promise<void> {
    const mine = ++token;
    const asked = clock();
    mark("render-requested");
    const urls: Record<string, string> = {};
    const posters: Record<string, string> = {};
    const animations: Record<string, StillAnimation> = {};
    const lighter: Record<string, LighterShown> = {};
    const files = new Map<string, string>();
    const s = store;
    if (s) {
      first.lookUp(timeline, playhead);
      await Promise.all(
        timelineSources(timeline).map(async (src) => {
          // Concurrently: resolution is ~85% of the time to the first picture (measured in-app at
          // 363ms of 433ms), so awaiting the poster after the source would have added its IPC
          // round-trips to the critical path rather than alongside it.
          const [u, p, f, a] = await Promise.all([
            pictureOf(s, src),
            resolvePosterUrl(s, src).catch(() => null), // best-effort: no poster, old black start
            fileOf(s, src),
            resolveAnimation(s, src).catch(() => null), // best-effort: the still draws unmoving
          ]);
          if (u.url) {
            urls[src] = u.url;
            if (u.shown) lighter[src] = u.shown;
          } else {
            console.warn(`[preview] timeline source did not resolve to a file: ${src}`);
            void sayWhyNoUrl(s, src, f, mine);
          }
          if (p) posters[src] = p;
          if (a) animations[src] = a;
          if (f) files.set(src, f);
        }),
      );
    }
    mark("urls-resolved");
    if (mine !== token) return; // a newer timeline superseded this resolve
    const drawn = withStillKinds(timeline, (ref) => kindOf(files.get(ref) ?? ""));
    // The clock for the first picture starts when video was first asked for, which is the render that carries it.
    if (videoAskedAt === null && timelineSources(drawn, "video").length) videoAskedAt = asked;
    first.found(drawn, urls, files, lighter);
    checkLighter(!disposed && !failed && Object.keys(lighter).length > 0);
    post({
      type: "render",
      timeline: drawn,
      time: playhead,
      urls,
      posters,
      animations,
      ...(Object.keys(lighter).length ? { lighter } : {}),
    } satisfies PreviewInbound);
  }

  // A copy was finished or given up, or the switch moved: the same timeline is asked for again, and the runtime changes
  // the videos over without their picture going away (decoderSwap.ts).
  const unlisten = onLighterCopiesChanged(() => {
    if (lastTimeline && !disposed && !failed) void resolveAndRender(lastTimeline);
  });

  if (worker) {
    attach(worker);
    worker.onerror = (event) => {
      if (endpoint !== worker || disposed || failed) return;
      if (ready) fail(event.message || "Preview worker failed");
      else void startFallback();
    };
    probeTimer = setTimeout(() => {
      void startFallback();
    }, 3000);
    worker.postMessage({ type: "probe" } satisfies PreviewInbound);
  } else {
    void startFallback();
  }

  return {
    render(timeline, time) {
      if (disposed || failed || !timeline) return;
      playhead = time;
      if (timeline !== lastTimeline) {
        lastTimeline = timeline;
        void resolveAndRender(timeline);
      } else {
        first.moved(timeline, time);
        post({ type: "seek", time } satisfies PreviewInbound);
      }
    },
    setStore(next) {
      if (disposed || failed) return;
      if (store !== next) {
        token++;
        lastTimeline = null;
        checkLighter(false);
        // What was said about this project stays with it; the next one starts its own first-picture clock.
        resetForProject();
      }
      store = next;
    },
    capture(maxEdge) {
      if (disposed || failed) return Promise.resolve(null);
      return new Promise<Uint8Array | null>((resolve) => {
        const requestId = ++captureSeq;
        // Never hang the caller if the worker is wedged / WebGL is unavailable.
        const timer = setTimeout(() => {
          if (pendingCaptures.delete(requestId)) resolve(null);
        }, 4000);
        pendingCaptures.set(requestId, { settle: resolve, timer });
        post({ type: "capture", requestId, maxEdge } satisfies PreviewInbound);
      });
    },
    dispose() {
      endStandStill();
      first.dispose();
      disposed = true;
      unlisten();
      checkLighter(false);
      token++; // strand any in-flight resolve
      if (probeTimer !== null) clearTimeout(probeTimer);
      retireQueued();
      settleCaptures();
      end();
    },
  };
}
