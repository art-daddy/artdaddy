// Scoped client renderer: compile a timeline to a real mp4 via one ffmpeg
// filter_complex. Mirrors the core of renderer.py::_build_ffmpeg_cmd for the
// COMMON case — a black canvas base, per-clip scale/fit + z-ordered overlays
// gated by an `enable` window, and audio adelay+volume+amix. Deferred (emit a
// warning, not rendered yet): keyframes, rotate/crop/flip/glow/blend, color
// grade, effects, transitions, text clips, audio fade/duck/loop/stretch. These
// grow toward full parity alongside the WebGL preview.
import type { ClientToolContext, ExportRouteSlot } from "../tools/context";
import {
  exportRunner,
  stderrExcerpt,
  untilAborted,
  type CommandResult,
  type CommandStep,
} from "../tools/command";
import { causeAt } from "../api/exportReason";
import { withoutNames } from "../api/failureNames";
import { rememberPrivateNames } from "../api/privateText";
import {
  INTERNAL_DIR,
  isAbsolutePath,
  joinPath,
  type LibraryClip,
  type ProjectStoreAccess,
} from "../tools/store";
import { undecodableImageReason } from "../tools/imageDims";
import { runProjectMutation } from "../tools/coordinator";
import { useExportJob } from "../store/exportJob";
import { fetchExportPolicy } from "../api/auth";
import { exportOwnerOf } from "../api/exportOwner";
import { resumedWork, workNow, type Work } from "../api/sessionGate";
import { isSignedOutGate, signedInAccount, whenAccountKnown } from "../store/auth";
import { compileAnim, sampleAnim } from "./anim";
import { brandRatio, endcardFile, watermarkFile, type Branding } from "./branding";
import {
  brandingChoice,
  MARK_CORNER,
  markPlacement,
  type BrandingSwitches,
} from "./brandingChoice";
import { brandingSwitchesFor } from "../store/brandingSwitches";
import { recoverBrandAsset } from "./brandRecovery";
import { loadTimeline } from "./engine";
import { timelineUnreadable } from "./errors";
import {
  createProgressReader,
  createSequenceProgressReader,
  createSteppedReader,
  etaSeconds,
  progressFraction,
  type RenderProgress,
} from "./ffmpegProgress";
import { canvasFps, isNum, toSecondsView } from "./frames";
import {
  EXPORT_SPEED_REVISION,
  LARGE_PICTURE_PIXELS,
  compositeSize,
  crfFor,
  decoderThreads,
  encoderPeaks,
  exceedsOnePass,
  extraMemoryPeaks,
  extraThreadsSwitchedOn,
  finalEncoderKind,
  finalEncoderPolicy,
  logicalProcessors,
  outputFps,
  outputSize,
  renderedFps,
  runsExtraThreads,
  STREAMED_PART_SECONDS,
  STREAMED_SOURCE_INPUTS,
  STREAMED_X264_EXTRA_BYTES,
  type CalibrationEngine,
  type ExportCalibration,
  type ExportEncoder,
  type ExportEngine,
  type ExportMode,
  type ExportOptions,
} from "./exportOptions";
import {
  RUNG_THREAD_CAPS,
  capThreads,
  ceilingBytes,
  extraMemoryFits,
  peaksFit,
  predictPeak,
  rungOf,
  type Ladder,
  type PeakSample,
  type Rung,
} from "./exportPlan";
import {
  UNKNOWN_FRAME_BYTES,
  decodedFrameBytes,
  frameFactsOf,
  withinBudget,
  type DecodedFrameFacts,
} from "./decoderBudget";
import {
  AS_STORED_FIELD,
  DECODED_FRAME_FIELD,
  noteDecodedFrames,
  readFramesNow,
} from "./decodedFrames";
import { PICTURE_CHANGE_FIELD, notePictureChanges, pictureChangeOf } from "./pictureChanges";
import { resolveExportResources, type ExportResources } from "../platform/host";
import { chipVideoArgs, sizeClassOf, type ChipMaker, type ModeRequest } from "./exportEncoder";
import { decideExportEncoder, type ChoiceFacts } from "./exportChoice";
import { drawnSize, quickSettings } from "./exportRoute";
import { drawsAtCanvas } from "./drawScale";
import type { ExplicitSettings, RouteKind } from "./exportTypes3c";
import { decideRoute, type RouteOutcome } from "./routeDecide";
import { findChip } from "./chipTest";
import { refusalReport, type ExportRefusalFacts } from "../api/agentEvents";
import { decideRung, type RungDecision } from "./exportRung";
import { decodePlan, sampleSpots } from "./finishedFileSample";
import {
  SEGMENT_X264_ENCODER,
  SEGMENTS_AT_ONCE,
  segmentFile,
  segmentPrefix,
  segmentRefusal,
  segmentsConcat,
  segmentWriterOf,
  type SegmentFacts,
} from "./exportSegments";
import { keyframeInterval, segmentKeyframeArgs } from "./keyframeGrid";
import { segmentMakerOf, segmentMakerSwitchedOff, segmentsAtOnce } from "./segmentMakers";
import { exportFlag, type ExportFlagName } from "../api/exportFlags";
import { clipKind, rendersAsStill } from "./helpers";
import { extOf, kindOf, REPLAYED_STILL_EXTS } from "../media/formats";
import { isHeifStill, isMadeStill, stillPicture } from "../media/stillPicture";
import { isSvgStill } from "../media/svgPicture";
import { probeStillFacts, probeStillTiming } from "../media/stillProbe";
import { stillFrameShown, type StillTiming } from "../media/stillFrames";
import {
  NO_FACTS,
  stillLoop,
  type StillFacts,
  type StillLoop,
  type StillReader,
} from "../media/stillReader";
import type { Animatable, Clip, Timeline } from "./model";
import { validateTimeline } from "./validate";
import { LeanTally, mergeLeanRecords, type LeanRecord } from "./leanRecord";
import {
  freshMaskBudget,
  leanZoomMask,
  ownMaskBudget,
  preAlphaIsLeanSafe,
  type LeanMaskBudget,
} from "./leanZoom";
import {
  dipLayerPlan,
  fadeEnable,
  opacityEnable,
  transitionEnable,
  type DipLayerPlan,
} from "./leanFades";
import {
  readLeanFlags,
  type LeanOptions,
  type LeanProbed,
  type LeanProbeRequest,
} from "./leanOptions";
import { PROBE_DEADLINE_MS, probeLean } from "./leanProbe";
import { dipColourLayer, transitionMask, type TransitionMask } from "./leanTransitions";
import {
  MAKE_DEADLINE_MS,
  READ_DEADLINE_MS,
  STOPPED_COMMAND,
  checkForExport,
  ExportCancelled,
  readDeadline,
  readForExport,
  readWithin,
  runnerForExport,
  type ReadStop,
} from "./exportReads";
import { leanDecoderCap } from "./leanDecoders";
import { gradeStackIsFrameIndependent, leanGradeOnce } from "./leanGrade";
import { heldPictureLoop, leanPictureLoop } from "./leanStills";
import {
  framesOf,
  onCanvasFrames,
  onCanvasSec,
  resolveRenderPlan,
  summarizeRenderWorkload,
  type BlendKind,
  type FitKind,
  type RenderWorkload,
  type ResolvedTransition,
} from "./renderPlan";
import { buildBandAss, unrenderableFlags, type CaptionSpec } from "./assCaption";
import { colourSourceFrames, joinedSpans, type JoinedSpan, type SpanCover } from "./joinSpans";
import { readSourceFacts } from "./sourceFacts";
import { withAssScratch } from "../tools/assScratch";
import { jobOwnsScratch, jobSupervisor, supervisedRunner } from "../tools/jobSupervisor";
import { projectIdOfDir } from "../tools/dataRoot";
import {
  ExportRunError,
  RestartRefusedError,
  exportVia,
  isDestinationReserved,
  isNameSpokenFor,
  submitExport,
  type ExportRetry,
  type ExportSubmission,
  type MovedTo,
} from "./exportQueue";
import { restartSwitchedOn } from "./exportRestart";
import { RESTART_SOURCES_CHANGED, SEGMENTS_RESTART_REASON } from "./segmentsRestart";
import { canonical } from "./handRevert";
import type { ClipAgain } from "./exportItems";
import { attempts, type RestartLink } from "./exportAttempts";
import type { ExportStory } from "./exportTrace";
import { CHIP_OFF_ARG, withRoute } from "./exportToolArgs";
import { besideRetryNote, describeExpectedForAssistant } from "./exportWords";
import type { ExportQuestionKind } from "./exportQuestions";
import { sourceHasAudio } from "./placement";
import { canvasDuration, clipPlays, outputGate, suppressClip } from "./visibility";
import { assertNever } from "./transition";

export { canvasDuration };

type Result = Record<string, unknown>;
type Args = Record<string, unknown>;
const NOT_READY: Result = { ok: false, error: "client tool runtime not ready" };

const DEFERRED_FIELDS: string[] = [];

interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
  fit: FitKind;
}

function hasVal(v: unknown): boolean {
  return isNum(v) || Array.isArray(v);
}

/** Chroma-safe pixel size: >= 2 and EVEN. Every dimension handed to scale/crop/pad
 *  must satisfy this because the composite runs in a 4:2:0 pixel format. */
function evenPx(n: number): number {
  return Math.max(2, Math.round(n / 2) * 2);
}

/** The largest value an animated pixel size reaches (eases never overshoot their keyframes). */
function peak(size: Animatable | undefined, fallback: number): number {
  if (size === undefined) return fallback;
  return isNum(size) ? size : Math.max(...size.map((k) => k.v));
}

/** The smallest one. */
function trough(size: Animatable | undefined, fallback: number): number {
  if (size === undefined) return fallback;
  return isNum(size) ? size : Math.min(...size.map((k) => k.v));
}

/** Whether an animated box keeps its shape all the way: its width and its height move by the same keyframes, in proportion (to the 2 pixels their even
 *  sizes round by). */
function keepsShape(w: Animatable | undefined, h: Animatable | undefined): boolean {
  if (!Array.isArray(w) || !Array.isArray(h) || w.length !== h.length) return false;
  const ratio = peak(h, 0) / peak(w, 0);
  return w.every(
    ({ t, v, ease }, k) => h[k].t === t && h[k].ease === ease && Math.abs(v * ratio - h[k].v) <= 2,
  );
}

/** Stills ffmpeg opens with a demuxer of their own (not image2), so they loop by replaying. */
function isReplayedStill(path: string): boolean {
  return (REPLAYED_STILL_EXTS as readonly string[]).includes(extOf(path));
}

const STILL_READERS: readonly StillReader[] = ["picture", "gif", "apng", "webp_anim", "mov"];

/** The reader a still opens with: the one resolveClipSources found in its bytes, or, where nothing
 *  looked (a plan built straight from a document), the one its name suggests. */
function readerOfStill(clip: Clip, path: string): StillReader {
  const found = clip.still_reader;
  if (STILL_READERS.includes(found as StillReader)) return found as StillReader;
  if (!isReplayedStill(path)) return "picture";
  return extOf(path) === "gif" ? "gif" : "mov";
}

/** What resolveClipSources read in the still's bytes about its animation; nothing when it did not. */
function factsOfStill(clip: Clip): StillFacts {
  const f = clip.still_facts as Partial<StillFacts> | undefined;
  if (!f || typeof f !== "object" || f.known !== true) return NO_FACTS;
  const count = (v: unknown): number | null =>
    typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : null;
  return {
    known: true,
    plays: count(f.plays),
    frames: count(f.frames),
    width: count(f.width),
    height: count(f.height),
    ...(f.keyFirst === true ? { keyFirst: true } : {}),
  };
}

/** The still's timing, when resolveClipSources read it for a frame window; null otherwise. */
function timingOfStill(clip: Clip): StillTiming | null {
  const t = clip.still_timing as StillTiming | undefined;
  return t && typeof t === "object" && Array.isArray(t.pts) && t.pts.length > 1 ? t : null;
}

/** The canvas the render composites at, in pixels: the authored size made even (exportOptions.ts `compositeSize`, which the Export dialog
 *  reads too). */
export function canvasPx(timeline: Timeline): { w: number; h: number } {
  const { width, height } = compositeSize({
    width: Number(timeline.canvas.width),
    height: Number(timeline.canvas.height),
  });
  return { w: width, h: height };
}

/** An ffmpeg `enable` window that is open on frames `first` through `end - 1`. UJ-026: a bound
 *  printed to 6 places sits a hair off its own frame time (59/30 prints as 1.966667, above
 *  59/30), so a gate AT a frame decides it by rounding. Each threshold here sits half a frame
 *  from every frame time, where printing cannot carry it across one. */
export function frameGate(first: number, end: number, fps: number): string {
  return `between(t,${((first - 0.5) / fps).toFixed(6)},${((end - 0.5) / fps).toFixed(6)})`;
}

function boxOf(clip: Clip, cw: number, ch: number, fit: FitKind): Box {
  const t = clip.transform;
  if (t && (t.position || hasVal(t.scale) || hasVal(t.scale_x) || hasVal(t.scale_y))) {
    // Normalized centre position + scale -> internal top-left px box (mirrors
    // renderer.py::_parse_transform). Sampled at frame 0 (keyframed transform is
    // a later slice). fit describes how the source fills the box.
    const px = hasVal(t.position?.x) ? sampleAnim(t.position!.x, 0) : 0.5;
    const py = hasVal(t.position?.y) ? sampleAnim(t.position!.y, 0) : 0.5;
    const s = hasVal(t.scale) ? sampleAnim(t.scale as Animatable, 0) : 1;
    const sx = hasVal(t.scale_x) ? sampleAnim(t.scale_x as Animatable, 0) : s;
    const sy = hasVal(t.scale_y) ? sampleAnim(t.scale_y as Animatable, 0) : s;
    // EVEN, always: we composite in a 4:2:0 pixel format, and `pad` rounds its INPUT up
    // to chroma alignment before comparing — so an odd box (scale 0.29 of 1080 -> 313)
    // makes pad see 313 < 314 and abort the whole render with a misleading "padded
    // dimensions cannot be smaller than input dimensions". The keyframed path below
    // already rounds to even; this static one did not.
    const w = evenPx(sx * cw);
    const h = evenPx(sy * ch);
    return { x: Math.round(px * cw - w / 2), y: Math.round(py * ch - h / 2), w, h, fit };
  }
  return { x: 0, y: 0, w: cw, h: ch, fit };
}

/** One frame of a still once the chain has fitted it to its box, in pixels: what an in-graph loop
 *  holds per frame when it runs after the fit (stillLoop). A fixed box is cropped or padded to
 *  exactly its size; an animated one is scaled to its LARGEST box keeping the picture's aspect, and
 *  covering it can overflow it on one side. Infinity when that rests on a size nobody read. */
function fittedPixels(
  box: Box,
  sizeW: Animatable | undefined,
  sizeH: Animatable | undefined,
  crop: { left: number; top: number; right: number; bottom: number },
  facts: StillFacts,
): number {
  const animated = (sizeW !== undefined && !isNum(sizeW)) || (sizeH !== undefined && !isNum(sizeH));
  if (!animated) return box.w * box.h;
  const sw = (facts.width ?? 0) * (1 - crop.left - crop.right);
  const sh = (facts.height ?? 0) * (1 - crop.top - crop.bottom);
  if (!(sw > 0 && sh > 0)) return Infinity;
  const pw = evenPx(peak(sizeW, box.w));
  const ph = evenPx(peak(sizeH, box.h));
  if (box.fit === "stretch") return pw * ph;
  const k =
    fitAspect(box.fit) === "increase" ? Math.max(pw / sw, ph / sh) : Math.min(pw / sw, ph / sh);
  return Math.ceil(sw * k) * Math.ceil(sh * k);
}

/** The pre-scale of a clip whose box animates: its picture at the box's LARGEST size, which the zoom then only shrinks. One text for the chain and for what the lean paths ask ffmpeg
 *  about it (leanProbe.ts: the same key serves the zoom mask).
 *
 *  A picture decoded once (leanStills.ts, art-daddy/backlog#315) is held right after this, at exactly this size, even when that is bigger than the picture: every
 *  effect, grade and turn after it runs at this size, so a copy capped at the picture's own size changed the picture (a blur on a 400 x 300 photo zoomed 1 to 3 came
 *  out 4.8 times as wide, and odd sides lost their shape: the review of 2 Dec 2026). */
function preScaleText(
  sizeW: Animatable | undefined,
  sizeH: Animatable | undefined,
  w: number,
  h: number,
  fit: FitKind,
): string {
  return `scale=w=${evenPx(peak(sizeW, w))}:h=${evenPx(peak(sizeH, h))}:force_original_aspect_ratio=${fitAspect(fit)}:force_divisible_by=2`;
}

/** Per-frame px anims for the ffmpeg overlay/scale, derived from the normalized
 *  transform. When position OR scale is KEYFRAMED, returns CENTRE-px posX/posY and
 *  size-px sizeW/sizeH anims with posCenter:true (the overlay then places the clip
 *  centre at posX/posY via `-overlay_w/2`, so position and scale compose without
 *  coupling). Otherwise returns the static top-left box (byte-identical to the
 *  non-animated path). */
function transformAnims(
  clip: Clip,
  box: Box,
  cw: number,
  ch: number,
): {
  posX: Animatable;
  posY: Animatable;
  sizeW: Animatable;
  sizeH: Animatable;
  posCenter: boolean;
} {
  const t = clip.transform;
  const scaleAnimPx = (a: unknown, dim: number): Animatable =>
    (Array.isArray(a)
      ? a.map((k) => ({
          ...(k as Record<string, unknown>),
          v: Number((k as { v: number }).v) * dim,
        }))
      : Number(a) * dim) as Animatable;
  if (t) {
    const effX = t.scale_x ?? t.scale;
    const effY = t.scale_y ?? t.scale;
    const px = t.position?.x;
    const py = t.position?.y;
    if ([px, py, effX, effY].some((v) => Array.isArray(v))) {
      return {
        posX: scaleAnimPx(px ?? 0.5, cw), // centre px
        posY: scaleAnimPx(py ?? 0.5, ch),
        sizeW: scaleAnimPx(effX ?? 1, cw),
        sizeH: scaleAnimPx(effY ?? 1, ch),
        posCenter: true,
      };
    }
  }
  return { posX: box.x, posY: box.y, sizeW: box.w, sizeH: box.h, posCenter: false };
}

/** HSV (h,s,v in 0..1) -> RGB 0..1. For colour-wheel hue pushes. */
function hsvToRgb(h: number, s: number, v: number): [number, number, number] {
  const i = Math.floor(h * 6);
  const f = h * 6 - i;
  const p = v * (1 - s);
  const q = v * (1 - f * s);
  const t = v * (1 - (1 - f) * s);
  switch (((i % 6) + 6) % 6) {
    case 0:
      return [v, t, p];
    case 1:
      return [q, v, p];
    case 2:
      return [p, v, t];
    case 3:
      return [p, q, v];
    case 4:
      return [t, p, v];
    default:
      return [v, p, q];
  }
}

/** A tone-curve param ([[x,y]..] in 0..1) -> ffmpeg curves point string, or null. */
function curveStr(v: unknown): string | null {
  if (!Array.isArray(v) || v.length === 0) return null;
  const pts = v
    .filter((p): p is number[] => Array.isArray(p) && p.length >= 2 && isNum(p[0]) && isNum(p[1]))
    .map((p) => `${(p[0] as number).toFixed(4)}/${(p[1] as number).toFixed(4)}`);
  return pts.length ? pts.join(" ") : null;
}

/** Static colour grade -> ffmpeg filters (mirrors renderer.py::_parse_color for
 *  the common knobs). Values are used in ffmpeg's native ranges. Primaries, then
 *  levels, colour wheels, tone curves, and a LUT last (on top of the grade). Each
 *  one leaves an opaque alpha plane opaque, so a glowing zoom with a grade takes
 *  the lean mask's plain merge (`VRec.preAlphaOpaque`; glowZoom.smoke.e2e.ts renders
 *  every knob against the `geq`). */
function colorFilters(color: unknown): string[] {
  if (!color || typeof color !== "object") return [];
  const c = color as Record<string, unknown>;
  const num = (k: string, d: number): number => (isNum(c[k]) ? (c[k] as number) : d);
  const out: string[] = [];
  if (isNum(c.exposure)) out.push(`exposure=exposure=${num("exposure", 0).toFixed(4)}`);
  const b = num("brightness", 0);
  const con = num("contrast", 1);
  const sat = num("saturation", 1);
  const gam = num("gamma", 1);
  if (b !== 0 || con !== 1 || sat !== 1 || gam !== 1) {
    out.push(
      `eq=brightness=${b.toFixed(4)}:contrast=${con.toFixed(4)}:saturation=${sat.toFixed(4)}:gamma=${gam.toFixed(4)}`,
    );
  }
  if (isNum(c.temperature))
    out.push(`colortemperature=temperature=${filterKelvin(num("temperature", 6500)).toFixed(1)}`);
  if (isNum(c.tint)) out.push(`colorbalance=gm=${num("tint", 0).toFixed(4)}`);
  if (isNum(c.vibrance)) {
    // FFmpeg's shared RGB24/RGB48 copy can overwrite the next slice's first sample.
    out.push(`vibrance=intensity=${num("vibrance", 0).toFixed(4)}:threads=1`);
  }
  // Levels: black/white points (colorlevels). blacks >0 lifts (faded) / <0 crushes;
  // whites >0 brightens highlights / <0 dims.
  const blacks = num("blacks", 0);
  const whites = num("whites", 0);
  if (blacks !== 0 || whites !== 0) {
    const imin = (blacks < 0 ? -blacks * 0.5 : 0).toFixed(4);
    const omin = (blacks > 0 ? blacks * 0.5 : 0).toFixed(4);
    const imax = (whites > 0 ? 1 - whites * 0.5 : 1).toFixed(4);
    const omax = (whites < 0 ? 1 + whites * 0.5 : 1).toFixed(4);
    out.push(
      `colorlevels=rimin=${imin}:gimin=${imin}:bimin=${imin}:rimax=${imax}:gimax=${imax}:bimax=${imax}:romin=${omin}:gomin=${omin}:bomin=${omin}:romax=${omax}:gomax=${omax}:bomax=${omax}`,
    );
  }
  // Colour wheels: a hue+amount push per tonal zone -> colorbalance shadows/mids/highs.
  const push = (hKey: string, aKey: string): [number, number, number] => {
    const amt = num(aKey, 0);
    if (amt <= 0) return [0, 0, 0];
    const [r, g, bl] = hsvToRgb((((num(hKey, 0) % 360) + 360) % 360) / 360, 1, 1);
    const k = amt * 0.5;
    return [(r - 0.5) * 2 * k, (g - 0.5) * 2 * k, (bl - 0.5) * 2 * k];
  };
  const [rs, gs, bs] = push("shadowsHue", "shadowsAmount");
  const [rm, gm, bm] = push("midsHue", "midsAmount");
  const [rh, gh, bh] = push("highsHue", "highsAmount");
  if (rs || gs || bs || rm || gm || bm || rh || gh || bh) {
    out.push(
      `colorbalance=rs=${rs.toFixed(4)}:gs=${gs.toFixed(4)}:bs=${bs.toFixed(4)}:rm=${rm.toFixed(4)}:gm=${gm.toFixed(4)}:bm=${bm.toFixed(4)}:rh=${rh.toFixed(4)}:gh=${gh.toFixed(4)}:bh=${bh.toFixed(4)}`,
    );
  }
  // Wheel luminance (shadowsLum lift + highsGain) via a tone curve; midsGamma via eq.
  const sLum = num("shadowsLum", 0);
  const hGain = num("highsGain", 1);
  if (sLum !== 0 || hGain !== 1) {
    const lo = Math.max(0, Math.min(1, 0.2 + sLum * 0.3)).toFixed(4);
    const hi = Math.max(0, Math.min(1, 0.8 * hGain)).toFixed(4);
    out.push(`curves=master='0/0 0.2/${lo} 0.8/${hi} 1/1'`);
  }
  const mGamma = num("midsGamma", 1);
  if (mGamma !== 1) out.push(`eq=gamma=${mGamma.toFixed(4)}`);
  // Highlights / shadows recovery via a synthesised master curve.
  const hl = num("highlights", 0);
  const sh = num("shadows", 0);
  if (hl !== 0 || sh !== 0) {
    const p1 = Math.max(0, Math.min(1, 0.25 + sh * 0.15)).toFixed(4);
    const p2 = Math.max(0, Math.min(1, 0.75 + hl * 0.15)).toFixed(4);
    out.push(`curves=master='0/0 0.25/${p1} 0.75/${p2} 1/1'`);
  }
  // Tone curves (master / R / G / B).
  const cm = curveStr(c.masterCurve);
  const cr = curveStr(c.redCurve);
  const cg = curveStr(c.greenCurve);
  const cbl = curveStr(c.blueCurve);
  if (cm || cr || cg || cbl) {
    const cp: string[] = [];
    if (cm) cp.push(`master='${cm}'`);
    if (cr) cp.push(`red='${cr}'`);
    if (cg) cp.push(`green='${cg}'`);
    if (cbl) cp.push(`blue='${cbl}'`);
    out.push(`curves=${cp.join(":")}`);
  }
  if (typeof c.lut === "string" && c.lut.trim())
    out.push(`lut3d=file=${escFilterPath(c.lut.trim())}`);
  return out;
}

/** Ordered per-clip effects -> ffmpeg filters (mirrors renderer.py::_compile_effect). `pxScale` is the factor a look drawn
 *  at its own size (FrameWindow `composite`) scales every size in pixels by: the blur's radius, the sharpen and clarity
 *  kernels (odd, 3 at the least) and denoise's spatial strengths (its temporal ones stay). 1, an export's, leaves every
 *  filter as it always was. `keepsOpaque`: every filter is one written here that leaves an opaque alpha plane opaque
 *  (glowZoom.smoke.e2e.ts renders each against the `geq`), so a glowing zoom's lean mask takes the plain merge (art-daddy/backlog#739);
 *  otherwise it merges through a darken blend that keeps the alpha the bloom carries (art-daddy/backlog#867).
 *  Grain's `noise` grains the alpha plane, a chroma key writes it, and a custom effect is the agent's text, which can do
 *  either whatever filter it names. `customs` gets the index in `filters` of each `custom` effect's text. `grainScale`
 *  scales the grain's strength (the noise of each pixel): an export drawn at its delivered size (ExportOptions `drawSmall`)
 *  passes its factor, so its grain is the grain the picture drawn at the canvas keeps once made smaller (a smaller picture
 *  averages its pixels' noise); 1 (a look, every other export) leaves it as it was. */
function effectFilters(
  effects: unknown,
  clipId: unknown,
  warnings: string[],
  pxScale = 1,
  customs: number[] = [],
  grainScale = 1,
): { filters: string[]; keepsOpaque: boolean } {
  const out: string[] = [];
  let keepsOpaque = true;
  const add = (filter: string, opaque: boolean): void => {
    out.push(filter);
    if (!opaque) keepsOpaque = false;
  };
  if (!Array.isArray(effects)) return { filters: out, keepsOpaque };
  const kernel = (size: number): number =>
    pxScale === 1 ? size : Math.max(3, Math.min(23, 2 * Math.round((size * pxScale - 1) / 2) + 1));
  for (const fx of effects) {
    if (!fx || typeof fx !== "object") continue;
    const e = fx as Record<string, unknown>;
    if (e.enabled === false) continue;
    const type = String(e.type ?? "");
    const p = (e.params ?? {}) as Record<string, unknown>;
    const num = (k: string, d: number): number => (isNum(p[k]) ? (p[k] as number) : d);
    if (type === "blur") add(`gblur=sigma=${(num("radius", 8) * pxScale).toFixed(4)}`, true);
    else if (type === "denoise") {
      const strength = num("strength", 4);
      // hqdn3d derives the other three from the first: chroma 3/4 of it, temporal 3/2 of it, chroma temporal 9/8 of it.
      add(
        pxScale === 1
          ? `hqdn3d=${strength.toFixed(4)}`
          : `hqdn3d=luma_spatial=${(strength * pxScale).toFixed(4)}:chroma_spatial=${(strength * 0.75 * pxScale).toFixed(4)}:luma_tmp=${(strength * 1.5).toFixed(4)}:chroma_tmp=${(strength * 1.125).toFixed(4)}`,
        true,
      );
    } else if (type === "sharpen")
      add(
        `unsharp=luma_msize_x=${kernel(5)}:luma_msize_y=${kernel(5)}:luma_amount=${num("sharpness", 1).toFixed(4)}`,
        true,
      );
    else if (type === "grain")
      add(
        grainScale === 1
          ? `noise=alls=${num("grain", 15).toFixed(4)}:allf=t`
          : `noise=alls=${Math.round(num("grain", 15) * grainScale)}:allf=t`,
        false,
      );
    else if (type === "vignette") {
      const a = Math.max(0, Math.min(1, num("vignette", 0.3)));
      add(`vignette=angle=${(a * (Math.PI / 2)).toFixed(4)}`, true);
    } else if (type === "motion") {
      // Temporal motion blur: average N consecutive frames (video only; a no-op on stills).
      const frames = Math.max(2, Math.min(12, Math.round(num("frames", 3))));
      add(`tmix=frames=${frames}`, true);
    } else if (type === "clarity") {
      const cl = num("clarity", 0);
      const dh = num("dehaze", 0);
      if (cl !== 0)
        add(
          `unsharp=luma_msize_x=${kernel(7)}:luma_msize_y=${kernel(7)}:luma_amount=${(cl * 1.5).toFixed(4)}`,
          true,
        );
      if (dh !== 0)
        add(
          `eq=contrast=${(1 + dh * 0.3).toFixed(4)}:saturation=${(1 + dh * 0.2).toFixed(4)}`,
          true,
        );
    } else if (type === "chroma") {
      const col = String(p.color ?? "#00FF00").replace(/^#/, "") || "00FF00";
      const sim = Math.max(0, Math.min(1, num("similarity", 0.3)));
      const bl = Math.max(0, Math.min(1, num("blend", 0.1)));
      add(`chromakey=0x${col}:${sim.toFixed(4)}:${bl.toFixed(4)}:threads=1`, false);
    } else if (type === "glow") {
      // Rendered as a bloom sub-graph via the clip.glow path (glowFromEffects), not a comma filter.
    } else if (type === "custom") {
      const raw = String(p.expr ?? p.filter ?? "").trim();
      if (raw) {
        customs.push(out.length);
        add(raw, false);
        warnings.push(`clip ${clipId}: UNVERIFIED custom effect injected: ${raw}`);
      }
    } else warnings.push(`clip ${clipId}: unknown effect '${type}' skipped`);
  }
  return { filters: out, keepsOpaque };
}

/** The YUV formats with alpha and 9 to 16 bits a sample that ffmpeg's pad and blend both take (there is no yuva420p12le). */
const DEEP_YUVA =
  "yuva420p9le|yuva422p9le|yuva444p9le|yuva420p10le|yuva422p10le|yuva444p10le|yuva422p12le|yuva444p12le|" +
  "yuva420p16le|yuva422p16le|yuva444p16le";
/** art-daddy/backlog#771: what a contained clip's transparent bars are padded in: a format with an alpha plane. A list,
 *  not one format: ffmpeg gives a filter the format the filters around it agree on, so an RGB grade keeps RGB and a deep
 *  picture keeps its bits (16 for 10). yuva420p alone took an odd crop's last column and row, and 8-bit formats alone cut a
 *  10-bit picture to 8 bits (measured on the bundled ffmpeg). Only formats with alpha: a pad before a filter that takes any
 *  format took the source's, its bars opaque black. No gbrap10le, 12le or 14le: the bundled ffmpeg scrambles a frame it
 *  converts at the same size from planar RGB to planar RGB with alpha of the same depth (gbrp10le to gbrap10le, up to 16
 *  bits; 155 levels off on a test picture), so a deep RGB picture takes gbrap16le, which it converts to cleanly (gbrp16le
 *  itself, to gbrap16le, still meets it). */
const BARS_FORMAT = `format=pix_fmts=yuva420p|yuva422p|yuva444p|gbrap|rgba|bgra|argb|abgr|ya8|${DEEP_YUVA}|gbrap16le|ya16le`;
/** art-daddy/backlog#771, reviewed three times: the bars padded just before a `custom` effect take every format with alpha
 *  the pad does. A custom is ffmpeg text saved against the box in the format it had there, and one that ends in a format of
 *  its own (`crop=1:150:160:14,format=gbrap10le`) runs in it from the pad on, as the filters between agree on one format;
 *  a format the list left out put the crop in the list's choice, where a crop one column wide in 4:2:0 rounds to none and
 *  the export aborted (measured on the bundled ffmpeg). A deep planar-RGB picture the size of its box, before a custom that
 *  takes any format, still meets the same-depth conversion above. */
const BARS_BEFORE_CUSTOM = `${BARS_FORMAT}|gbrap10le|gbrap12le|gbrap14le|vuya|ayuv|uyva`;
/** The formats with alpha blend multiplies in: a deep box's matte keeps its bits. */
const PLANAR_ALPHA = `yuva420p|yuva422p|yuva444p|gbrap|${DEEP_YUVA}|gbrap16le`;
/** The formats without alpha the built-in effects after a custom run in, deep ones included. No deep planar RGB: a deep
 *  RGB box's colour takes 16-bit YUV, as gbrp16le back to gbrap16le meets the same-depth conversion above. */
const OPAQUE =
  "yuv420p|yuv422p|yuv444p|gbrp|rgb24|bgr24|gray|yuv420p9le|yuv422p9le|yuv444p9le|yuv420p10le|yuv422p10le|yuv444p10le|" +
  "yuv420p12le|yuv422p12le|yuv444p12le|yuv420p14le|yuv422p14le|yuv444p14le|yuv420p16le|yuv422p16le|yuv444p16le|" +
  "gray9le|gray10le|gray12le|gray14le|gray16le";

/** How far from a pixel, in pixels, a built-in effect's filter reads to draw it: a blur's three sigmas, sharpening's and
 *  clarity's half kernel, denoise's spatial strength four times; 0 for a filter that reads the pixel alone (or, as grain,
 *  vignette, a chroma key and a grade, its colour and place). */
function reachOf(filter: string): number {
  const blur = /^gblur=sigma=([\d.]+)/.exec(filter);
  if (blur) return 3 * Number(blur[1]);
  const kernel = /^unsharp=luma_msize_x=(\d+)/.exec(filter);
  if (kernel) return Math.floor(Number(kernel[1]) / 2);
  const denoise = /^hqdn3d=(?:luma_spatial=)?([\d.]+)/.exec(filter);
  if (denoise) return 4 * Number(denoise[1]);
  return 0;
}

/** The formats a contained clip's bands are cut in (barsFill): 4:4:4 with alpha, which lut and fillborders take as they
 *  are. gbrap10le and 12le stay in theirs: the bundled ffmpeg, converting back from 16 bits to them, gave alpha 0 as 2 of
 *  1023 (measured). */
const BAND_FORMATS = "yuva444p|gbrap|yuva444p16le|gbrap16le|gbrap10le|gbrap12le";

/** How far round a pixel, in pixels of the box, a zoom that shrinks a box with its bars reads it. */
const ZOOM_REACH = 8;

/** art-daddy/backlog#771, reviewed four times: the bars padded before a `custom` effect when a built-in effect after it
 *  reads around each pixel (a blur, sharpening, clarity, denoise; `reach`, how far they read in all, reachOf). Black bars
 *  there took a blur of the picture's edges to their black (135 where the picture is 235). Only the bars' rectangles are
 *  filled: each edge line of the picture, its alpha set to 0, is repeated `k` pixels out (fillborders), the picture goes
 *  between them unchanged (hstack, then vstack), and the whole is padded and cropped to the box with the picture where the
 *  pad puts it. So the picture's own pixels and alpha pass as they are, translucent ones included, the bars stay clear, and
 *  a picture that fills its box crops every band off: the frame the pad gives, bit for bit (measured on the bundled
 *  ffmpeg). The plan does not know a video's size, so such a clip still carries the text. The bands are cut in formats of
 *  their own (BAND_FORMATS, with `scale` either side), so the custom still gets the pad's format. `k`: twice the reach (a
 *  gaussian blur's tail beyond three sigmas) and at most half the box, the widest a bar is; beyond it the bars stay black.
 *  Left as they are: a custom that sets the bars' alpha shows the bands where it showed black; a custom that crops, scales
 *  or moves the picture moves the bands with it; a picture with an odd width or height in 4:2:0 or 4:2:2 keeps the last
 *  column or row the pad drops; lut tops a deep planar-RGB band at 255/256 of white; gbrap14le, which lut and fillborders
 *  do not take, leaves the bands' alpha at 32 of 16383; ffmpeg's blur only nears a repeated edge at a picture's right and
 *  bottom edges, where the bands repeat it exactly, so detail on those edges blurs as on the left and top ones and not as
 *  on the same picture with no bars (a white column beside black at sigma 1: 189, with no bars 176). */
function barsFill(w: number, h: number, reach: number, clip: number): string {
  const k = 2 * Math.ceil(Math.min(2 * reach + 2, Math.max(w, h) / 2 + 2) / 2);
  const cut = `scale,format=pix_fmts=${BAND_FORMATS},lut=c0=val:c1=val:c2=val:c3=0`;
  const across = `pad=${2 * k - 1}:ih:${k - 1}:0,fillborders=left=${k - 1}:right=${k - 1},crop=${k}:ih:0:0,scale`;
  const down = `pad=iw:${2 * k - 1}:0:${k - 1},fillborders=top=${k - 1}:bottom=${k - 1},crop=iw:${k}:0:0,scale`;
  const n = clip;
  return (
    `split=3[bfl${n}][bfp${n}][bfr${n}];` +
    `[bfl${n}]crop=1:ih:0:0:exact=1,${cut},${across}[bfa${n}];` +
    `[bfr${n}]crop=1:ih:iw-1:0:exact=1,${cut},${across}[bfb${n}];` +
    `[bfa${n}][bfp${n}][bfb${n}]hstack=inputs=3,split=3[bft${n}][bfh${n}][bfu${n}];` +
    `[bft${n}]crop=iw:1:0:0:exact=1,${cut},${down}[bfc${n}];` +
    `[bfu${n}]crop=iw:1:0:ih-1:exact=1,${cut},${down}[bfd${n}];` +
    `[bfc${n}][bfh${n}][bfd${n}]vstack=inputs=3,` +
    `pad=${w + 2 * k}:${h + 2 * k}:(ow-iw)/2:(oh-ih)/2:color=black@0,crop=${w}:${h}:${k}:${k}`
  );
}

/** art-daddy/backlog#771: a contained clip's grade and effects from its first `custom` effect, `from`, on (`customs`: the index in
 *  `preAlpha` of each custom's text), which run on the box with its bars. A custom is raw ffmpeg text and runs as it is.
 *  Each run of built-in effects between them keeps the bars' alpha: it works on the colour alone, and the alpha that
 *  leaves (a chroma key's, else opaque) is multiplied by the box's (blend's `c3_mode=multiply`; the colour is the effects').
 *  Run on the box itself, a chroma key wrote the bars' alpha over, and denoise, vignette, a blur or grain, with no alpha
 *  format, painted them (measured on the bundled ffmpeg). The format before the split: split takes one format for all its
 *  outputs, so the colour branch's could otherwise take the alpha off both. `clip` keeps the labels apart. */
function onTheBox(
  preAlpha: readonly string[],
  customs: readonly number[],
  clip: number,
  from: number,
): string[] {
  const out: string[] = [];
  let run: string[] = [];
  const keepBars = (): void => {
    if (run.length === 0) return;
    const n = `${clip}n${out.length}`;
    out.push(
      `${BARS_FORMAT},split=2[fxc${n}][fxm${n}];` +
        `[fxc${n}]format=pix_fmts=${OPAQUE},${run.join(",")},format=pix_fmts=${PLANAR_ALPHA}[fxg${n}];` +
        `[fxm${n}]format=pix_fmts=${PLANAR_ALPHA}[fxa${n}];[fxg${n}][fxa${n}]blend=c3_mode=multiply`,
    );
    run = [];
  };
  for (let k = from; k < preAlpha.length; k++)
    if (customs.includes(k)) {
      keepBars();
      out.push(preAlpha[k]);
    } else run.push(preAlpha[k]);
  keepBars();
  return out;
}

/** How many of a clip's grade and effects, from the first on, work on one picture alone: the rest starts at the first that remembers pictures or
 *  counts them (denoise, motion blur, grain), or at a `custom` effect, whose text can do either. */
function worksOnOnePicture(preAlpha: readonly string[], customs: readonly number[]): number {
  const rest = preAlpha.findIndex(
    (filter, k) =>
      customs.includes(k) ||
      !(gradeStackIsFrameIndependent([filter]) || /^(vignette|chromakey)=/.test(filter)),
  );
  return rest < 0 ? preAlpha.length : rest;
}

/** Ordered per-clip AUDIO effects -> ffmpeg afilters, applied in a canonical
 *  clean -> tone -> dynamics -> space -> balance -> loudness order. */
function audioEffectFilters(effects: unknown): string[] {
  if (!Array.isArray(effects)) return [];
  const byType = new Map<string, Record<string, unknown>>();
  for (const fx of effects) {
    if (fx && typeof fx === "object" && (fx as Record<string, unknown>).type) {
      const e = fx as Record<string, unknown>;
      if (e.enabled === false) continue;
      byType.set(String(e.type), e);
    }
  }
  const out: string[] = [];
  const n = (e: Record<string, unknown>, k: string, d: number): number => {
    const p = (e.params ?? {}) as Record<string, unknown>;
    return isNum(p[k]) ? (p[k] as number) : d;
  };
  const denoise = byType.get("denoise");
  if (denoise)
    out.push(
      `afftdn=nr=${Math.max(0.01, Math.min(97, n(denoise, "reduction_db", 12))).toFixed(2)}`,
    );
  const eq = byType.get("eq");
  if (eq) {
    const bass = n(eq, "bass", 0);
    const treble = n(eq, "treble", 0);
    if (bass !== 0) out.push(`bass=g=${bass.toFixed(2)}`);
    if (treble !== 0) out.push(`treble=g=${treble.toFixed(2)}`);
  }
  const comp = byType.get("compressor");
  if (comp) {
    const thDb = Math.max(-60, Math.min(0, n(comp, "threshold", -18)));
    const ratio = Math.max(1, Math.min(20, n(comp, "ratio", 4)));
    out.push(
      `acompressor=threshold=${Math.pow(10, thDb / 20).toFixed(6)}:ratio=${ratio.toFixed(2)}`,
    );
  }
  const reverb = byType.get("reverb");
  if (reverb) {
    const amt = Math.max(0, Math.min(1, n(reverb, "room", 0.3)));
    out.push(`aecho=0.8:0.9:1000:${(0.2 + amt * 0.5).toFixed(3)}`);
  }
  const pan = byType.get("pan");
  if (pan) {
    const p = Math.max(-1, Math.min(1, n(pan, "balance", 0)));
    out.push(
      "aformat=channel_layouts=stereo",
      `pan=stereo|c0=${Math.min(1, 1 - p).toFixed(4)}*c0|c1=${Math.min(1, 1 + p).toFixed(4)}*c1`,
    );
  }
  const loud = byType.get("loudnorm");
  if (loud)
    out.push(`loudnorm=I=${Math.max(-70, Math.min(-5, n(loud, "target", -14))).toFixed(1)}`);
  return out;
}

/** A `glow` effect in the effects[] stack -> the clip-level glow value, so glow
 *  authored via apply_effects renders through the same bloom sub-graph. */
function glowFromEffects(effects: unknown): unknown {
  if (!Array.isArray(effects)) return undefined;
  const g = effects.find(
    (e) => e && typeof e === "object" && (e as Record<string, unknown>).type === "glow",
  ) as Record<string, unknown> | undefined;
  if (!g || g.enabled === false) return undefined;
  const p = (g.params ?? {}) as Record<string, unknown>;
  // Registry default (25) applies when intensity is missing, so a glow authored
  // without params still blooms instead of silently rendering nothing.
  const amount = isNum(p.intensity) ? (p.intensity as number) : 25;
  return isNum(p.opacity) ? { amount, opacity: p.opacity } : { amount };
}

/** Parse glow (number or {amount,opacity}) -> blur sigma + screen opacity, or null. */
function parseGlow(glow: unknown): { sig: number; op: number } | null {
  if (glow === undefined || glow === null) return null;
  let amount: number;
  let opacity: number | undefined;
  if (isNum(glow)) amount = glow;
  else if (typeof glow === "object") {
    const g = glow as Record<string, unknown>;
    amount = isNum(g.amount) ? (g.amount as number) : 0;
    opacity = isNum(g.opacity) ? (g.opacity as number) : undefined;
  } else return null;
  if (amount <= 0) return null;
  const sig = (amount / 100) * 14;
  const op = opacity ?? Math.min(0.6, 0.2 + (amount / 100) * 0.35);
  return { sig, op };
}

/** The filters of a clip's grade and effects that keep a YUV picture in YUV (each takes 8-bit 4:2:0 YUV). */
const KEEPS_YUV = new Set([
  "eq",
  "gblur",
  "hqdn3d",
  "unsharp",
  "noise",
  "vignette",
  "tmix",
  "chromakey",
]);

/**
 * What a clip's glow runs before its split: a YUV format, or nothing (art-daddy/backlog#869). The bloom's threshold and
 * its screen (`blend`'s first plane) act on luma, and ffmpeg runs the split and the blend in the format of the filters
 * before them: after an RGB one (exposure, temperature, tint, vibrance, levels, the wheels, the curves, a LUT, or a custom
 * effect's text) that was planar RGB, whose first plane is green, so the glow brightened green alone. A grade and effects
 * of YUV filters alone keep the graph they always had; an allow-list, so a new filter is pinned until it is known to keep
 * YUV. A picture with alpha keeps it (`yuva420p`), and the export is 4:2:0 in the end.
 */
function glowFormat(preAlpha: readonly string[]): string {
  const yuv = preAlpha.every((filter) => {
    const text = filter.trim();
    const name = /^([A-Za-z0-9_]+)(?:=|$)/.exec(text)?.[1];
    const unquoted = text.replace(/'[^']*'/g, "");
    return name !== undefined && KEEPS_YUV.has(name) && !/[,;[\]]/.test(unquoted);
  });
  return yuv ? "" : "format=pix_fmts=yuv420p|yuva420p,";
}

const BLEND_TO_FFMPEG: Record<Exclude<BlendKind, "normal">, string> = {
  multiply: "multiply",
  screen: "screen",
  overlay: "overlay",
  add: "addition",
};
/** Map a clip blend mode to an ffmpeg blend all_mode, or null for normal (plain overlay). The plan
 *  resolves `blend` to the closed BlendKind, so this dispatches exhaustively — assertNever catches a new
 *  contract blend value at compile time. "add" -> ffmpeg's "addition". */
function parseBlend(blend: BlendKind): string | null {
  switch (blend) {
    case "normal":
      return null;
    case "multiply":
    case "screen":
    case "overlay":
    case "add":
      return BLEND_TO_FFMPEG[blend];
    default:
      return assertNever(blend);
  }
}

/** Neutral white point. Both the contract and the preview treat this as "no change". */
const NEUTRAL_K = 6500;

/** Translate the contract's `temperature` into the Kelvin ffmpeg's `colortemperature` wants.
 *
 *  They run in OPPOSITE directions and the export was passing the value straight through. The
 *  contract uses the grading-suite convention every NLE uses — a white-balance TARGET, so higher
 *  Kelvin is WARMER — and the preview implements exactly that (`scene.ts colorGrade`: wb red rises
 *  and blue falls as K climbs). ffmpeg's filter models the LIGHT SOURCE instead, so higher Kelvin
 *  is COOLER. Measured on neutral grey with the bundled binary: K=4500 -> V 137 / U 119 (warm),
 *  K=9200 -> V 124 / U 137 (cool).
 *
 *  So a grade authored in the preview inverted itself on export, and an agent following the
 *  documented "higher is warmer" graded every clip the wrong way. Reflect around neutral in
 *  RECIPROCAL space, not linear: a linear reflection reaches the filter's 1000 K floor at only
 *  12000 K, so everything above that exported as the SAME frame — most of the contract's
 *  1000..40000 range was one indistinguishable look. Measured on neutral grey with the bundled
 *  binary, the reciprocal keeps 12 of 13 sampled settings visually distinct against the linear
 *  form's 9. */
function filterKelvin(kelvin: number): number {
  return Math.min(40000, Math.max(1000, (NEUTRAL_K * NEUTRAL_K) / kelvin));
}

/** Map a clip fit mode to ffmpeg's force_original_aspect_ratio token. Closed FitKind dispatch so a new
 *  contract fit value is caught at compile time (assertNever): cover fills the box (increase, overflow
 *  cropped), contain fits inside it (decrease, padded). */
function fitAspect(fit: FitKind): "increase" | "decrease" | "disable" {
  switch (fit) {
    case "cover":
      return "increase";
    case "contain":
      return "decrease";
    case "stretch":
      return "disable";
    default:
      return assertNever(fit);
  }
}

/** ffmpeg alpha-multiplier expression for a clip's fade in/out (SECONDS), or null.
 *  Linear alpha ramp 0->1 over `fin` at the head, 1->0 over `fout` at the tail — the
 *  visual twin of the audio `afade`. Mirrors the preview's fadeMul so both agree. */
function fadeAlphaExpr(tin: number, tout: number, fin: number, fout: number): string | null {
  const parts: string[] = [];
  if (fin > 0) parts.push(`clip((T-${tin.toFixed(6)})/${fin.toFixed(6)},0,1)`);
  if (fout > 0) parts.push(`clip((${tout.toFixed(6)}-T)/${fout.toFixed(6)},0,1)`);
  if (parts.length === 0) return null;
  return parts.length === 1 ? parts[0] : `min(${parts[0]},${parts[1]})`;
}

/** The schema's closed font enum -> bundled .ttf filename (resources/fonts). The render EXECUTION path
 *  copies these into the per-render temp dir's `fonts/` so libass resolves each caption's family via
 *  `fontsdir=fonts` (no fontconfig on the desktop). Exported so the preview's FontFace registry
 *  (preview/fonts.ts) can be checked against it — the two drifting is invisible at runtime. */
export const FONT_FILES: Record<string, string> = {
  Anton: "Anton-Regular.ttf",
  "Bebas Neue": "BebasNeue-Regular.ttf",
  Oswald: "Oswald-VF.ttf",
  "Playfair Display": "PlayfairDisplay-VF.ttf",
  Poppins: "Poppins-Regular.ttf",
};

/** Preserve a filename through both the filtergraph and filter-option tokenizers. */
function escFilterPath(p: string): string {
  const path = p.replace(/\\/g, "/");
  if (/^[a-zA-Z0-9_./-]+$/.test(path)) return path;
  const option = path.replace(/[\\':\s]/g, "\\$&");
  return `'${option.replace(/'/g, "'\\''")}'`;
}

// The bundled brand assets (resources/brand), resolved lazily like the fonts (tools/assScratch). null outside a
// Tauri context. Missing deliverable assets are recovered before falling back with a warning.
let _brandDirCache: string | null | undefined;
export async function bundledBrandDir(): Promise<string | null> {
  if (_brandDirCache !== undefined) return _brandDirCache;
  try {
    const { resolveResource } = await import("@tauri-apps/api/path");
    _brandDirCache = await resolveResource("resources/brand");
  } catch {
    _brandDirCache = null;
  }
  return _brandDirCache;
}

/** How long an export's branding waits for who is signed in when no check of the sign-in is out; a check that is out is waited for
 *  until it answers, the export is cancelled or the check is plainly broken (store/auth.ts). */
const ACCOUNT_WAIT_MS = 10_000;

/** The watermark + end card for a canvas, recovering missing assets before an explicit
 *  unbranded fallback. Working renders never call this deliverable preflight. */
export async function exportBranding(
  store: Pick<ProjectStoreAccess, "exists">,
  runner: ClientToolContext["runner"],
  canvas: { width: number; height: number },
  cancel: AbortSignal | undefined,
  work?: Work,
  onSignInWait?: (waiting: boolean) => void,
  /** The switches to use in place of the person's current ones; the account's policy still says whether they apply. */
  kept?: BrandingSwitches,
): Promise<{ branding: Branding | null; warning?: string }> {
  // An editor that opened before its saved session was confirmed does not know whose export this is until the check
  // answers: the account's choice of branding waits for that, so that a check still out never counts as the free plan.
  await whenAccountKnown(ACCOUNT_WAIT_MS, cancel, work, onSignInWait);
  if (cancel?.aborted) return { branding: null };
  const account = signedInAccount();
  // An export is for whoever asked for it (`work`) and can have waited in the queue since: its policy is asked for them, and not at all when
  // another account is the one signed in by now.
  const owner = resumedWork(work);
  // The account's export policy is asked first, because it decides what the export carries (art-daddy/backlog#12): a part the person turned
  // off on a paid plan is neither looked for nor waited on. No answer, an answer that comes after the account changed, or a sign-out on the
  // way is the full branding.
  const policy =
    account && owner !== null && !isSignedOutGate()
      ? await untilAborted(fetchExportPolicy(account, owner), cancel)
      : null;
  // A cancelled export is not branded: nothing more is read or fetched for it.
  if (cancel?.aborted) return { branding: null };
  const current = policy !== null && signedInAccount() === account && !isSignedOutGate();
  const choice = brandingChoice(
    current ? policy : null,
    current && account ? (kept ?? brandingSwitchesFor(account)) : null,
  );
  if (!choice.watermark && !choice.endCard) return { branding: null };
  const dir = await bundledBrandDir();
  const ratio = brandRatio(canvas.width, canvas.height);
  // Every look at the brand's files is a read of the export's preparation (exportReads.ts `readForExport`): it ends at its deadline or at the
  // export's Cancel, and one that has not answered by then is one that could not: a file not found, an end card not measured.
  const fetchAgain = (name: string): Promise<string | null> =>
    readWithin(MAKE_DEADLINE_MS, cancel, () => recoverBrandAsset(name), null);
  const locate = async (name: string): Promise<string | null> => {
    if (dir) {
      const bundled = joinPath(dir, name);
      // A file the platform will not say is there counts as there.
      const there = await readWithin(
        READ_DEADLINE_MS,
        cancel,
        () => store.exists(bundled).catch(() => true),
        true,
      );
      if (there) return bundled;
    }
    return fetchAgain(name);
  };
  let endcard: string | null = null;
  let endcardDuration = 0;
  if (choice.endCard) {
    endcard = await locate(endcardFile(ratio));
    if (!endcard)
      return {
        branding: null,
        warning: `brand asset unavailable after backend recovery (${endcardFile(ratio)}) — exported unbranded`,
      };
    const measure = async (file: string): Promise<number | null> => {
      try {
        const probe = await readWithin(
          READ_DEADLINE_MS,
          cancel,
          (signal) =>
            runner.run(
              "ffprobe",
              ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", file],
              signal,
            ),
          { ...STOPPED_COMMAND },
        );
        const duration = Number(probe.stdout.trim());
        return probe.code === 0 && Number.isFinite(duration) && duration > 0 ? duration : null;
      } catch {
        return null;
      }
    };
    let measured = await measure(endcard);
    // A cancelled export is not branded: nothing more is read or fetched for it.
    if (cancel?.aborted) return { branding: null };
    if (measured === null) {
      const recovered = await fetchAgain(endcardFile(ratio));
      if (recovered) {
        endcard = recovered;
        measured = await measure(recovered);
      }
    }
    if (measured === null) {
      return {
        branding: null,
        warning: "brand end card could not be measured after backend recovery — exported unbranded",
      };
    }
    endcardDuration = measured;
  }
  const watermark = choice.watermark ? await locate(watermarkFile(ratio)) : null;
  if (choice.watermark && !watermark)
    return {
      branding: null,
      warning: `brand asset unavailable after backend recovery (${watermarkFile(ratio)}) — exported unbranded`,
    };
  return {
    branding: {
      watermark,
      endcard,
      endcardDuration,
      // Only a mark drawn smaller carries a size: the full mark's plan stays what it always was.
      ...(watermark && choice.scale < 1
        ? { watermarkSize: { scale: choice.scale, corner: MARK_CORNER[ratio] } }
        : {}),
    },
  };
}

export const RENDER_CONTRACT_VERSION = 2;

export interface BackendSelection {
  version: 1;
  policy: ExportEngine;
  backend: Exclude<ExportEngine, "auto">;
  reason:
    | "frame"
    | "standard-policy"
    | "explicit-streaming"
    | "bounded-single-pass"
    | "input-pressure"
    | "command-pressure"
    | "resource-pressure";
  sourceInputs: number;
}

export interface RenderPlan {
  contractVersion: number;
  encoder?: ExportEncoder;
  /** The rung the command was built at (exportPlan.ts); absent is the normal rung. */
  rung?: Rung;
  /** How the encoder was chosen (exportChoice.ts), for the export's story and report; absent for a render nobody chose
   *  an encoder for (a working render). Plain data: it travels with the job. */
  choice?: ChoiceFacts;
  workload: RenderWorkload;
  /** The size a whole export drew its timeline at when it was drawn at its delivered size (ExportOptions `drawSmall`, `drawnComposite`); absent
   *  on every plan drawn at the canvas. `workload` keeps the project's own size (what the project is, for the report and the restart rows);
   *  the measurements the estimate is kept under read this size (`calibrationWorkloadOf`). */
  drawn?: { width: number; height: number };
  selection?: BackendSelection;
  transport?: "partition-pipes-v1";
  args: string[];
  dependencies: string[];
  filterComplex: string;
  duration: number;
  warnings: string[];
  /** libass caption files (one per z-band) the CALLER writes into the ffmpeg working dir before the
   *  run and deletes after (the graph references them by bare name: `ass=f=cap_bandN.ass`). */
  assFiles: { name: string; content: string }[];
  /** Bundled font FILES (resources/fonts basenames) the captions actually REFERENCE — the caller copies
   *  only these into the temp `fonts/` dir, not every bundled family. Empty when there are no captions. */
  fonts: string[];
  /** Absolute paths of the STILL inputs (fed with `-loop 1`). runRenderPlan checks each one is
   *  decodable first: ffmpeg loops forever on an oversized image rather than reporting it. */
  stillImages: string[];
  /** Branded exports pad audio through the end card. Successful ffmpeg exit is not enough for
   *  those plans: the encoded stream is probed before the staged artifact can be committed. */
  audioMustSpanVideo: boolean;
  audioExpected: boolean;
  /** What the DELIVERED file will be, after the delivery scale and fps override — not the
   *  canvas. Reported with the export, where the canvas would describe the wrong artifact. */
  output: { width: number; height: number; fps: number };
  /** A single-frame look (see {@link FrameWindow}), not an export: it reports no progress. */
  frame: boolean;
  /** Every media file the command opens, with the clip that opens it (branding excluded). */
  sources: { clipId: string; path: string }[];
  steps?: CommandStep[];
  audio?: CommandStep;
  /** What the lean render paths did in this export (leanRecord.ts). Absent for a plan built without the `lean` option (a look, a test). Plain data: it
   *  travels with the job to the report, which maps it to the two lean facts. */
  lean?: LeanRecord;
  /** A long export drawn in segments, each encoded by the graphics chip into a file of its own and joined by copying (exportSegments.ts,
   *  art-daddy/backlog#474 phase 3): how many, and each one's frames in order (their sum is the export's window). Absent on every other plan.
   *  Its `steps` are the continuous sound (role `audio`, when it has sound) and the segments (role `segment`), and `args` is the join. */
  segments?: { count: number; frames: number[] };
}

type CompiledRenderPlan = Omit<RenderPlan, "workload">;

export type AudioRenderPlan = Pick<
  RenderPlan,
  | "args"
  | "dependencies"
  | "filterComplex"
  | "duration"
  | "warnings"
  | "assFiles"
  | "fonts"
  | "sources"
>;

interface ComposedRenderInput {
  duration: number;
  audio: boolean;
  audioInput?: number;
  /** The slices every producer cut its lossless intermediate into (`sliceIntermediate`); 0 or absent when one of them was not sliced. */
  slices?: number;
}

/** Render ONE project frame with the export's own graph, cutting away the work around it.
 *
 *  Only clips on canvas near the frame are opened, each seeked close to it, and colour sources run
 *  for two frames instead of the timeline. Every frame placement is computed with the same
 *  arithmetic as the full render, so the result is the export's frame at that instant (UJ-012). */
export interface FrameWindow {
  /** Project frame at canvas fps. */
  frame: number;
  /** Filters applied to the composited frame (an inspect frame's scale, grid and label). */
  post?: string;
  /** .ass files the `post` chain references by bare name; staged like caption bands. */
  postAss?: { name: string; content: string }[];
  /** Bundled font files the `post` chain's .ass needs. */
  postFonts?: string[];
  /** Encoder/muxer args for the one output frame, before the output path. */
  outputArgs?: string[];
  /** Input options for each VIDEO input's decoder, placed before its own `-i` (a look's hardware decode,
   *  tools/lookDecode.ts). Only a frame window can ask: an export's command never carries them, so exports
   *  stay byte-identical. A still is never asked about. */
  decode?: (inputPath: string) => readonly string[];
  /** Whole seconds a seek into this video input may land before the window (see GAP_MARGIN_S): 1 or 2, and 2 (the
   *  margin a screen recording's gaps need) when not said. A look shortens it for a source with no gaps in its frames
   *  (tools/inspect.ts `seekMarginFor`): the margin's frames are decoded for nothing there. */
  seekMargin?: (inputPath: string) => number;
  /** The decoder threads each video input of this one command may use, at most (tools/lookPool.ts): a look's share of
   *  the PC, never above today's count. Absent: today's count. */
  threads?: number;
  /** Composite this window at a look's own size instead of the canvas's (tools/lookLean.ts, on as it ships; never an export): the
   *  canvas and every box shrink by the same factor, and so does every parameter that is a size in pixels: the blur and
   *  glow radii, the sharpen and clarity kernels, denoise's spatial strengths. Text keeps the canvas as its script's
   *  coordinates (PlayRes), so libass scales its size, outline, shadow, box padding, letter spacing, wrap width and
   *  position with the picture. Crop, position, scale, rotation and the transition masks are fractions already. Taken
   *  only when smaller than the canvas, rounded to even sizes. */
  composite?: { w: number; h: number };
  /** The file a VIDEO input reads instead of its own (a look's preview copy, tools/lookLean.ts): the same frames at the same
   *  times, a smaller picture. Absent, or the input's own path back: the original. The input keeps its own path
   *  everywhere else (`sources`, the message of a file that is not on disk). */
  input?: (inputPath: string) => string;
  /** Each video layer logs its frames as they come out of its decoder and past the window's cut (a `showinfo` that
   *  passes them through unchanged), so the look can tell decoding from compositing (tools/lookPhases.ts). Only a window
   *  can ask: an export's command never carries it. */
  marks?: boolean;
}

interface Input {
  path: string;
  si: number;
  so: number;
  isImage: boolean;
  clipId: string;
  /** A still's reader, which decides how it loops. */
  reader?: StillReader;
  /** How the export reads and loops the still (media/stillReader.ts stillLoop). */
  loop?: StillLoop;
  /** The picture is decoded once, fitted or pre-scaled once and its frame repeated in the graph (fix 3 and art-daddy/backlog#315, leanStills.ts): its `loop.graph` is that
   *  repeat, not an animated reader's loop. */
  leanStill?: true;
  /** Frame window: an animated still shown as this ONE decoded frame of a single pass (the frame the
   *  export shows there), repeated like a picture, instead of replaying every pass before it. */
  frozenFrame?: number;
  /** Frame window: the seek (video) or loop length (still) that replaces `si` / the clip span. */
  seekArg?: string;
  lengthArg?: string;
  /** Frame window: whole seconds the seek lands before the window's own start (see GAP_MARGIN_S). */
  marginS?: number;
  /** A video's decoded frame in bytes (decoderBudget.ts): what each of its decoder's threads is counted at. */
  frameBytes?: number;
  /** A video whose fresh read showed no display matrix, rotation or crop: ffmpeg adds no filter of its own, sized at the first frame. */
  asStored?: true;
  /** A video whose file changes its picture where the clip reads it (pictureChanges.ts). `ends`: the second of the clip's source span its file has
   *  pictures up to, when the span goes on past it, else null. `resizes`: the clip plays across a change of the picture's size. `sameShape`: every
   *  size of the file's picture there has one shape. */
  change?: { ends: number | null; resizes: boolean; sameShape: boolean };
}
/** What the load noted of a change in the clip's file (pictureChanges.ts), as its input carries it. */
function changeIn(clip: Clip, si: number, so: number): Pick<Input, "change"> {
  const noted = pictureChangeOf(clip[PICTURE_CHANGE_FIELD]);
  if (!noted || so <= si) return {};
  const ends = noted.ends !== null && noted.ends < so ? noted.ends - si : null;
  return { change: { ends, resizes: noted.resizes, sameShape: noted.sameShape } };
}
/** How far a frame window moves one clip's stream: K of its output frames are never produced. */
interface Shift {
  /** Output frames skipped, lead-in clones included — added back inside `setpts`. */
  k: number;
  /** Source frames (at canvas fps) skipped by the seek; the pre-`setpts` clock starts this late. */
  m: number;
}
interface VRec {
  inputIdx: number;
  ord: number;
  tin: number;
  tout: number;
  box: Box;
  opacity: Animatable | undefined;
  fadeIn: number;
  fadeOut: number;
  speed: number;
  cropExpr: string | null;
  flipH: boolean;
  flipV: boolean;
  rotate: Animatable | undefined;
  posX: Animatable;
  posY: Animatable;
  sizeW: Animatable | undefined;
  sizeH: Animatable | undefined;
  posCenter: boolean;
  preAlpha: string[];
  /** Every filter of `preAlpha` is one the builder wrote and knows leaves an opaque alpha plane opaque (`colorFilters`, `effectFilters`): only then
   *  does a glowing zoom's lean mask replace the alpha its bloom carries (art-daddy/backlog#739); otherwise a darken blend keeps that alpha inside
   *  the aperture (art-daddy/backlog#867). */
  preAlphaOpaque: boolean;
  /** The index in `preAlpha` of each `custom` effect's filter text, in order: a contained clip's bars go in before the first (art-daddy/backlog#771, onTheBox). */
  customs: readonly number[];
  glow: unknown;
  blend: BlendKind;
  transition: ResolvedTransition | null;
  holdDur: number;
  /** On canvas from..to, seconds ({@link onCanvasSec}). */
  span: { from: number; to: number };
  shift: Shift | null;
  /** Frames its temporal effects need before the one shown ({@link temporalPreroll}). */
  preroll: number;
}
/** Whether a video whose picture size changes partway may run on through the graph it started with (`-reinit_filter:v 0`, art-daddy/backlog#1100):
 *  ffmpeg otherwise rebuilds the whole graph there, and the rebuild can wait for ever on an input that has ended. Every filter after the input must
 *  then take the new size. A crop or a flip before the first scale reads the size it was set up with (a flip then fails or writes wrong rows). A
 *  stretched picture keeps one size from its first scale on. A contained picture's size follows its shape, so only the pad right after its scale
 *  (`eval=frame`), or a zoom that places each frame on its own, may come next: a grade, effect or glow before the pad, or a turn, opacity, fade or
 *  transition before a zoom, was sized at the first frame. Such a clip keeps today's rebuild. */
function takesNewSizes(r: VRec): boolean {
  if (r.cropExpr !== null || r.flipH || r.flipV) return false;
  if (r.box.fit === "stretch") return true;
  if (r.box.fit !== "contain" || r.preAlpha.length > 0 || parseGlow(r.glow) !== null) return false;
  const zoomed =
    (r.sizeW !== undefined && !isNum(r.sizeW)) || (r.sizeH !== undefined && !isNum(r.sizeH));
  if (!zoomed) return true;
  return (
    r.rotate === undefined &&
    (r.opacity === undefined || (isNum(r.opacity) && r.opacity >= 1)) &&
    !r.transition &&
    r.fadeIn === 0 &&
    r.fadeOut === 0
  );
}
interface ARec {
  inputIdx: number;
  tin: number;
  /** Constant gain, or a keyframe curve compiled into a per-frame ffmpeg expression. */
  volume: Animatable;
  fadeIn: number;
  fadeOut: number;
  tempo: number;
  tlSpan: number;
  loop: boolean;
  loopSpeed: number;
  srcSpan: number;
  audioEffects: unknown;
  /** The track this clip sits on — what `duck.against` names. */
  trackId: string;
  duck?: { against: string; ratio?: number; threshold?: number };
}

/** ffmpeg reads a time argument as whole microseconds; this is that number for a value the graph
 *  prints with `toFixed(6)`. */
function usOf(sec: number): number {
  return Math.round(Number(sec.toFixed(6)) * 1e6);
}

/** Microseconds back to the 6-decimal seconds ffmpeg parses, without a float round trip. */
function fmtUs(us: number): string {
  const whole = Math.floor(us / 1e6);
  return `${whole}.${String(us - whole * 1e6).padStart(6, "0")}`;
}

function gcd(a: number, b: number): number {
  return b === 0 ? a : gcd(b, a % b);
}

/** Frames a seek moves in. m/fps must be whole microseconds, or a 60 fps source on a 30 fps canvas
 *  can land on the other side of a half-frame tie than the export did: 3 at 24/30/60 fps, 1 at 25. */
function seekStep(fps: number): number {
  return fps / gcd(fps, 1_000_000);
}

/** tpad's own count of lead-in clones: it converts the printed duration to frames, rounding. */
function tpadFrames(sec: number, fps: number): number {
  return Math.round((usOf(sec) * fps) / 1e6);
}

/** A half-open span of project frames, with its edges in seconds. */
function spanOf(
  range: { from: number; to: number },
  fps: number,
): { from: number; to: number; a: number; b: number } {
  const from = Math.max(0, Math.trunc(range.from));
  const to = Math.trunc(range.to);
  if (!(to > from)) throw new Error(`render span [${range.from}, ${range.to}) is empty`);
  return { from, to, a: from / fps, b: to / fps };
}

/** Whole seconds a window's seek lands early. A screen recording sends no frames while the screen
 *  is still, and the export repeats the last frame before such a gap. ffmpeg's MP4 seek into a gap
 *  jumps FORWARD to the next keyframe, so a seek inside it can only show the frame after the gap.
 *  Seeking this far earlier and shifting timestamps back (whole seconds are exact in any time base)
 *  keeps that frame for gaps up to this long. It also hands the fps filter the frames just before
 *  the window's first slot, which it needs to pick the same frame for it the export picks: one
 *  second is plenty for that, so a source with no gaps may ask for {@link MIN_GAP_MARGIN_S}
 *  (FrameWindow `seekMargin`). The margin's frames are dropped by the fps filter before anything
 *  else runs on them: the window's graph runs it first. */
const GAP_MARGIN_S = 2;
/** The least a window's seek lands early: the fps filter's frames before the window's first slot. */
const MIN_GAP_MARGIN_S = 1;

/** The seek margin a look asks for one video source (FrameWindow `seekMargin`), from its probe (tools/media.ts `probePath`
 *  `video`): {@link MIN_GAP_MARGIN_S} when its frames come at one constant rate (its nominal and average rates agree within
 *  0.05 %, so there is no gap in its frames to bridge), else {@link GAP_MARGIN_S}: a screen recording, any variable rate, or
 *  a probe that could not say. Trusts the container's average rate: a gap of 1 to 2 s in an otherwise constant file long
 *  enough to keep its average within 0.05 % (about an hour at 30 fps) is not seen. */
export function seekMarginFor(
  video: { fps?: unknown; avg_fps?: unknown } | null | undefined,
): number {
  const nominal = Number(video?.fps);
  const average = Number(video?.avg_fps);
  if (!Number.isFinite(nominal) || !Number.isFinite(average) || nominal <= 0 || average <= 0)
    return GAP_MARGIN_S;
  return Math.abs(nominal - average) <= nominal * 5e-4 ? MIN_GAP_MARGIN_S : GAP_MARGIN_S;
}

/** A look's composite size (FrameWindow `composite`), in even pixels; null unless it is smaller than the canvas both ways
 *  (the canvas is then drawn as the export draws it). */
function smallerComposite(
  asked: { w: number; h: number },
  canvas: { w: number; h: number },
): { w: number; h: number } | null {
  if (!Number.isFinite(asked.w) || !Number.isFinite(asked.h)) return null;
  const even = (n: number): number => Math.max(2, 2 * Math.round(n / 2));
  const size = { w: even(asked.w), h: even(asked.h) };
  return size.w < canvas.w && size.h < canvas.h ? size : null;
}

/** The size a whole export draws its timeline at (ExportOptions `drawSmall`, art-daddy/backlog#609): Fast's drawn size (exportRoute.ts
 *  `drawnSize`: the delivered size `outputSize(canvas, resolution)` when that is smaller than the canvas both ways) when the export asks to draw
 *  small, else null (the canvas, as every export drew before). A timeline drawScale.ts `drawsAtCanvas` names (burned-in text, a moving zoom, or a
 *  setting whose pixels cannot be scaled: a hand-written ffmpeg effect) is drawn at the canvas too. The ONE reading of the drawn size in the
 *  render: the graph (`buildSingleRenderCommand`), the producers of a streamed export (`segmentedRenderPlan`) and the planner's picture
 *  (`planRenderCommand`) all take it from here. The delivered size's short side is the preset's exactly, so the graph adds no delivery scale after
 *  it. */
export function drawnComposite(
  timeline: Timeline,
  options: Pick<ExportOptions, "drawSmall" | "resolution">,
): { w: number; h: number } | null {
  if (options.drawSmall !== true || drawsAtCanvas(timeline)) return null;
  const size = drawnSize(
    { width: Number(timeline.canvas.width), height: Number(timeline.canvas.height) },
    options.resolution,
  );
  return size ? { w: size.width, h: size.height } : null;
}

/** Whether the same export at the project's size is past what one pass draws, as the processor's rule reads it (exportOptions.ts
 *  `exceedsOnePass`): the Automatic policy then draws it as the streamed engine draws, on its parts or on the chip's one pass, and either
 *  keeps none of the picture's colour tags. Read by a timeline drawn small, whose own picture may be under that rule. */
function pastOnePassAtCanvas(
  raw: Timeline,
  options: ExportOptions,
  canvas: { w: number; h: number },
): boolean {
  if (options.engine !== "auto") return false;
  const workload = summarizeRenderWorkload(raw, options.range, options.maxDurationSec);
  return exceedsOnePass(workload, { width: canvas.w, height: canvas.h }, "processor");
}

/** Frames back from a window's frame to the last one a clip stamps before it, which the overlay draws when none is
 *  stamped at it: one at speed 1 or faster, the gap between stamps in slow motion; and one more for the rounding. */
function stampGap(speed: number): number {
  return (speed >= 1 || !(speed > 0) ? 1 : Math.ceil(1 / speed)) + 1;
}

/** Project frames that hold `preroll` of a clip's own frames (a temporal effect's, counted after the fps filter): as many
 *  at speed 1 or faster; in slow motion each of the clip's frames stays 1/speed project frames, so the span is that much
 *  longer (review of art-daddy/artdaddy#206: a 0.25x clip's motion blur kept only a quarter of the frames it averages). */
function prerollSpan(preroll: number, speed: number): number {
  return speed > 0 && speed < 1 ? Math.ceil(preroll / speed) : preroll;
}

/** Frames a temporal effect needs BEFORE the one shown, counted after the fps filter (the margin's
 *  frames are dropped before effects run): motion blur averages `frames`, denoise accumulates. */
function temporalPreroll(effects: unknown): number {
  let n = 0;
  if (Array.isArray(effects)) {
    for (const fx of effects) {
      const e = (fx ?? {}) as {
        type?: unknown;
        enabled?: unknown;
        params?: Record<string, unknown>;
      };
      if (e.enabled === false) continue;
      if (e.type === "motion") n = Math.max(n, Number(e.params?.frames ?? 3) + 1);
      if (e.type === "denoise") n = Math.max(n, 8);
    }
  }
  return n;
}

/** Decompose a tempo ratio into ffmpeg atempo factors, each within [0.5, 2] (a
 *  single atempo only spans that range); chaining keeps a speed change
 *  PITCH-PRESERVING instead of resampling, which would chipmunk the audio. */
function atempoChain(tempo: number): number[] {
  if (!(tempo > 0) || Math.abs(tempo - 1) < 1e-6) return [];
  const out: number[] = [];
  let t = tempo;
  while (t > 2) {
    out.push(2);
    t /= 2;
  }
  while (t < 0.5) {
    out.push(0.5);
    t *= 2;
  }
  out.push(t);
  return out;
}

/** How to build the same command at another rung, for a plan `buildRenderCommand` made. Kept beside the plan,
 *  not in it: a function does not survive the structured clone a request goes through, and the plan stays a
 *  plain record. */
const rebuilders = new WeakMap<RenderPlan, (patch: Partial<ExportOptions>) => RenderPlan>();

/** The same export with nothing joined (fix 4, joinSpans.ts): built without the answers about its sources, so every frame is drawn
 *  over the black picture. Kept for a plan built with those answers only. */
const unjoined = new WeakMap<RenderPlan, () => RenderPlan>();

/** The same export built at another rung (exportPlan.ts), or null for a plan not made by
 *  `buildRenderCommand`. Only thread counts differ. */
export function rebuildAtRung(plan: RenderPlan, rung: Rung): RenderPlan | null {
  return rebuilders.get(plan)?.({ rung }) ?? null;
}

/** The command of a plan, as text: its arguments, its steps and the graph and files it reads (a streamed graph travels in a file). */
const commandOf = (one: RenderPlan): string =>
  JSON.stringify([one.args, one.steps, one.audio, one.filterComplex, one.assFiles]);

/** The same export built under a memory ceiling (ExportOptions `memoryCeiling`, decoderBudget.ts), or null for a plan not made by
 *  `buildRenderCommand`. Only the clips' decoder thread counts of a one-pass command the graphics chip encodes, or of the segments of a long
 *  export (exportSegments.ts), can differ; a plan the ceiling does not change is given back as it was, the same object. */
export function rebuildWithin(plan: RenderPlan, ceiling: number): RenderPlan | null {
  const within = rebuilders.get(plan)?.({ memoryCeiling: ceiling }) ?? null;
  return within !== null && commandOf(within) === commandOf(plan) ? plan : within;
}

/** The same export built frugal: today's proven command, none of the settings that spend extra memory for speed
 *  (ExportOptions `frugal`), the watermark drawn for every frame as staging 0a8cffaf drew it, the encoder's choice the one made on the
 *  threads it runs ({@link choiceOnItsThreads}), everything else as it was. Null for a plan not made by `buildRenderCommand`. */
export function rebuildFrugal(plan: RenderPlan): RenderPlan | null {
  return rebuilders.get(plan)?.({ frugal: true }) ?? null;
}

/** Whether a build runs the streamed final's x264 on the threads before art-daddy/backlog#596: built frugal, or asked for those threads alone
 *  (ExportOptions `threadsBefore`). The ONE reading, for the plan's encoder id and the final's `-threads:v` both, so the two cannot disagree. */
function onThreadsBefore(options: Pick<ExportOptions, "frugal" | "threadsBefore">): boolean {
  return options.frugal === true || options.threadsBefore === true;
}

/** The options a build runs: those it was asked, except where it runs the streamed final's x264 on the threads before art-daddy/backlog#596
 *  ({@link onThreadsBefore}) while its encoder's choice was made on the four threads at x264's normal setting and is another on the threads
 *  before (ExportOptions `choiceBefore`): there, the choice made on the threads that run. A choice reads the history of the threads it runs on,
 *  so a build the app moves off the four threads (the planner's frugal build, the app's own restart after a memory stop, built frugal) runs what
 *  an export started with the switches off runs, its preset included (review of art-daddy/artdaddy#190, round 6). The faster setting's choice
 *  ran on those threads already and keeps its own: x264's normal setting on them holds more memory than it. Every build passes here. */
function choiceOnItsThreads(options: ExportOptions): ExportOptions {
  const before = options.choiceBefore;
  if (!before || options.faster || !onThreadsBefore(options)) return options;
  return { ...options, faster: before.faster, choice: before.choice, choiceBefore: undefined };
}

/** The same export with the streamed final's x264 on the threads it ran before art-daddy/backlog#596 and everything else as it was (ExportOptions
 *  `threadsBefore`), the encoder's choice included: the command before #596. Null for a plan not made by `buildRenderCommand`. Read for what it is
 *  filed under, the old count's runs of this export at the setting the four threads would run (`fourThreadsKept`); an export that runs on those
 *  threads is built by {@link rebuildSwitchedOff}, its choice made on them. */
export function rebuildThreadsBefore(plan: RenderPlan): RenderPlan | null {
  return rebuilders.get(plan)?.({ threadsBefore: true, choiceBefore: undefined }) ?? null;
}

/** The encoder's choice on the threads before art-daddy/backlog#596, kept beside a plan whose choice was made while the switches of the four
 *  threads were on and is another with them off (ExportOptions `choiceBefore`). */
const choicesBefore = new WeakMap<RenderPlan, NonNullable<ExportOptions["choiceBefore"]>>();

/** Whether the switches of the four threads shape this plan: it runs them, or its encoder's choice is another with the switches off. Only a
 *  plan `buildRenderCommand` made, which can be built again as they stand: one it cannot build again (a structured clone, as the native
 *  exporter QA's conformance step queues, scripts/qa/exporterConformance.ts) runs exactly as it was built, as at every other rebuild door. */
function shapedBySwitches(plan: RenderPlan): boolean {
  return rebuilders.has(plan) && (runsExtraThreads(plan.encoder) || choicesBefore.has(plan));
}

/** The same export as it is built while a switch of the four threads is off ({@link extraThreadsSwitchedOn}): the streamed final's x264 on the
 *  threads before art-daddy/backlog#596 (ExportOptions `threadsBefore`) and the encoder's choice made on them (`choiceBefore`), everything else as
 *  it was: what an export started with the switch off runs, and what the planner hands over wherever the four threads are not kept (`planned`).
 *  The plan itself where the switches shape nothing of it; null for a plan not made by `buildRenderCommand`. */
export function rebuildSwitchedOff(plan: RenderPlan): RenderPlan | null {
  if (!shapedBySwitches(plan)) return plan;
  const before = choicesBefore.get(plan);
  return (
    rebuilders.get(plan)?.({
      threadsBefore: true,
      ...(before ? { faster: before.faster, choice: before.choice, choiceBefore: undefined } : {}),
    }) ?? null
  );
}

/** Whether a plan may still be handed to the app process as it was built, as the switches of the four threads stand now: one that runs them only
 *  while the app can start it again by itself ({@link restartsItself}), one whose choice they shape only while they are on, any other always.
 *  The four threads' part of {@link handOverGate}, the one answer the queue's door and the hand-over both read. */
function switchesAllow(plan: RenderPlan, carry?: Carried): boolean {
  if (runsExtraThreads(plan.encoder)) return restartsItself(carry);
  return !choicesBefore.has(plan) || extraThreadsSwitchedOn();
}

/** Whether an export's command spends extra memory for speed: its frugal build is a different command. Worked out, never
 *  declared (as `ladderOf` finds the rungs that are real), so a setting is covered by the restart and the plan
 *  (exportRestart.ts, the row `extra_memory`) the moment the builder leaves it out of a frugal build. False for a plan
 *  nothing here made, and for a frugal one. Two exceptions: a frugal build leaves out fix 4's joined spans (joinSpans.ts)
 *  and draws the watermark for every frame (ExportOptions `markEachFrame`), so that it stays today's command, but the joined
 *  spans spend less memory than the overlays they replace and the watermark made once holds one picture where the frugal
 *  build decodes one for every frame, not more. So the export is compared as the frugal build draws those two: a joined or
 *  watermarked export spends extra memory exactly when the same export drawn that way does, and a memory stop of it takes
 *  the row that one takes. */
export function spendsExtraMemory(plan: RenderPlan): boolean {
  // A frugal build that cannot be made has nothing to start again on: the export is planned and restarted as it always was.
  let frugal: RenderPlan | null;
  let drawn: RenderPlan;
  try {
    frugal = rebuildFrugal(plan);
    const flat = unjoined.get(plan)?.() ?? plan;
    drawn =
      frugal === null || commandOf(flat) === commandOf(frugal)
        ? flat
        : (rebuilders.get(flat)?.({ markEachFrame: true }) ?? flat);
  } catch {
    return false;
  }
  return frugal !== null && commandOf(drawn) !== commandOf(frugal);
}

/** The same export on the processor's own encoder, whatever the plan had chosen (the graphics chip, or the faster
 *  setting), or null for a plan not made by `buildRenderCommand`. The rung and everything else stay as they were; the
 *  record of how the encoder was chosen now says the processor. */
export function rebuildOnProcessor(plan: RenderPlan): RenderPlan | null {
  const choice: ChoiceFacts | undefined = plan.choice
    ? { ...plan.choice, encoder: "x264", reason: "none", adapter: undefined }
    : undefined;
  return (
    rebuilders.get(plan)?.({
      mode: "quality",
      chip: undefined,
      faster: undefined,
      choice,
      choiceBefore: undefined,
    }) ?? null
  );
}

/** The rungs that really are different commands for this export, gentlest last (exportPlan.ts `Ladder`): the streamed
 *  engine has only the normal one, and a rung whose arguments are those of the rung before it saves nothing: with
 *  thirteen or more video clips the decoders already run on one thread each, so the two gentler rungs are one command,
 *  and with a graphics encoder and nine to twelve clips rung 1 is the same command as rung 0 while rung 2 is a real one
 *  (a one-pass command the graphics chip encodes under a memory ceiling gives its decoders what a share of it holds,
 *  decoderBudget.ts, so there the gentler rungs are real ones again). The plan must not count on a saving that is not
 *  there, and Try again must not promise one. [0] for a plan nothing here made. */
export function ladderOf(plan: RenderPlan): Ladder {
  if (plan.transport) return [0];
  const same = (a: RenderPlan, b: RenderPlan) =>
    JSON.stringify([a.args, a.steps]) === JSON.stringify([b.args, b.steps]);
  const ladder: Rung[] = [0];
  let before = plan;
  for (const rung of [1, 2] as const) {
    const next = rebuildAtRung(plan, rung);
    if (!next) break;
    if (same(next, before)) continue;
    ladder.push(rung);
    before = next;
  }
  return ladder;
}

/** The gentlest rung that really is a different command for this export: the last of its ladder. */
export function gentlestRung(plan: RenderPlan): Rung {
  const ladder = ladderOf(plan);
  return ladder[ladder.length - 1];
}

/** Build the ffmpeg args + filter_complex from a timeline.
 *
 *  The whole body works in SECONDS, so a frames-view timeline is normalised here rather than at
 *  each caller. `validateTimeline` and `buildScene` already self-normalise; leaving this one to
 *  the caller made "forgot to convert" a silent 30x-wrong render plan instead of an error, and it
 *  bit twice — the eval oracle's Tier-0 render check was compiling a plan no export would ever
 *  produce. `toSecondsView` is a no-op for a timeline that is already seconds, so this is safe for
 *  the callers that convert first. */
export function buildRenderCommand(
  raw: Timeline,
  outPath: string,
  asked: ExportOptions = {},
  window?: FrameWindow,
): RenderPlan {
  const options = choiceOnItsThreads(asked);
  const built = planRenderCommand(raw, outPath, options, window);
  const rung = rungOf(options.rung);
  // A normal rung leaves the plan exactly as it always was; only a gentler one says which it is.
  const plan: RenderPlan =
    rung > 0 || options.choice
      ? {
          ...built,
          ...(rung > 0 ? { rung } : {}),
          ...(options.choice ? { choice: options.choice } : {}),
        }
      : built;
  rebuilders.set(plan, (patch) => {
    const again = buildRenderCommand(raw, outPath, { ...options, ...patch }, window);
    // What the person is told about an export (a clip that could not be used, branding left out) is added to the plan
    // after it is built; it belongs to the export, not to the rung it runs at.
    for (const warning of plan.warnings)
      if (!again.warnings.includes(warning)) again.warnings.push(warning);
    return again;
  });
  if (options.choiceBefore) choicesBefore.set(plan, options.choiceBefore);
  if (options.lean?.opaque)
    unjoined.set(plan, () =>
      buildRenderCommand(
        raw,
        outPath,
        { ...options, lean: { ...options.lean, opaque: undefined } },
        window,
      ),
    );
  return plan;
}

/** The frames of the timeline the streamed engine draws (`segmentedRenderPlan` reads them here), counted in the whole frames a second the render
 *  counts (the canvas's rate cut to a whole number): from a section's first frame its own frames, else from the first frame the timeline's
 *  length rounded to those frames; either cut at a length cap (`maxDurationSec`). `timeline` is in seconds. */
function streamedWindow(
  timeline: Timeline,
  options: Pick<ExportOptions, "range" | "maxDurationSec">,
): { fps: number; from: number; frames: number } {
  const fps = renderedFps(canvasFps(timeline));
  const from = options.range ? Math.max(0, Math.trunc(options.range.from)) : 0;
  const available = options.range
    ? Math.trunc(options.range.to) - from
    : Math.round(canvasDuration(timeline) * fps);
  return {
    fps,
    from,
    frames: Math.min(available, Math.ceil((options.maxDurationSec ?? Infinity) * fps)),
  };
}

/** The section the one pass is built over so that it draws the streamed engine's window of the timeline (`streamedWindow`), or undefined where
 *  the one pass drawn as it is draws that window already: a section (its own frames), and the whole timeline where the length it draws, cut at
 *  a cap, is the streamed final's (the window's frames over the render's count, cut at the cap), to the last bit. An app document's always is,
 *  its positions being frames. A timeline in seconds can end between two of the render's frames (1.000001 s at one frame a second, 1.02 s at
 *  25), and the streamed engine draws its length rounded to them; the one pass then draws that window as a section from its first frame, as
 *  the streamed engine's one producer draws it. No tolerance: one bit apart is another window, and gets the section. */
function onePassSection(
  raw: Timeline,
  options: ExportOptions,
): { from: number; to: number } | undefined {
  if (options.range) return undefined;
  const timeline = toSecondsView(raw);
  const { fps, from, frames } = streamedWindow(timeline, options);
  const cap = options.maxDurationSec ?? Infinity;
  if (Math.min(canvasDuration(timeline), cap) === Math.min(frames / fps, cap)) return undefined;
  return { from, to: from + frames };
}

/** Whether the streamed engine draws this export with one producer: its streamed build, made as the plan makes it (`segmentedRenderPlan`),
 *  has one part. The masks' budget is put back as it was (the count spends nothing), and a build that throws is not one part. */
function streamedByOneProducer(
  raw: Timeline,
  outPath: string,
  options: ExportOptions,
  built: CompiledRenderPlan,
): boolean {
  const budget = options.lean?.budget;
  const before = budget ? { ...budget } : null;
  try {
    const streamed = segmentedRenderPlan(
      raw,
      outPath,
      { ...options, engine: "partition-pipes-v1" },
      built,
    );
    return (streamed.steps?.length ?? 0) === 1;
  } catch {
    return false;
  } finally {
    if (budget && before) Object.assign(budget, before);
  }
}

/** A mask budget handed in (`LeanOptions.budget`) is spent by every command the plan builds and keeps; its glowing zooms take only the room the
 *  others leave in all of them (`ownMaskBudget`). Without one, each builder below spends a budget of its own. */
function planRenderCommand(
  raw: Timeline,
  outPath: string,
  options: ExportOptions = {},
  window?: FrameWindow,
): RenderPlan {
  const budget = options.lean?.budget;
  return budget
    ? ownMaskBudget(budget, () => planRenderCommandOnce(raw, outPath, options, window))
    : planRenderCommandOnce(raw, outPath, options, window);
}

function planRenderCommandOnce(
  raw: Timeline,
  outPath: string,
  options: ExportOptions,
  window: FrameWindow | undefined,
): RenderPlan {
  // What the lean masks have spent before this build, so a command built again below spends from the same start (leanOptions.ts `budget`).
  const budget = options.lean?.budget;
  const unspent = budget ? { ...budget } : null;
  const built = buildSingleRenderCommand(raw, outPath, options, window);
  // What they have spent after it: an export that streams spends its parts' masks from here.
  const spentByBuilt = budget ? { ...budget } : null;
  const workload = summarizeRenderWorkload(
    raw,
    window ? { from: window.frame, to: window.frame + 1 } : options.range,
    options.maxDurationSec,
  );
  const policy = options.engine ?? "file-sequence-v1";
  if (!["file-sequence-v1", "partition-pipes-v1", "auto"].includes(policy))
    throw new Error("unsupported exporter planning policy");
  // The size the render composites at (the authored canvas made even), not the authored one: 2561 x 1439 composites at 2562 x 1440. A whole
  // export drawn at its delivered size (`drawnComposite`) composites at that size, and every rule below reads the picture it draws: the engine,
  // and through `drawn` the measurements the estimate is kept under (`calibrationWorkloadOf`).
  const drawn = window ? null : drawnComposite(raw, options);
  const composite = drawn ?? canvasPx(raw);
  const picture = { width: composite.w, height: composite.h };
  const pictureWorkload = drawn ? { ...workload, width: drawn.w, height: drawn.h } : workload;
  // A picture above the one-pass size that the graphics chip encodes stays in one pass only where its frames are today's, exactly. The
  // chip's reading of the rule (exportOptions.ts `exceedsOnePass`: few layers, at most CHIP_ONE_PASS_MAX_CLIPS clips, a length the streamed
  // engine draws in one part, a whole frame rate) must allow it, and so must the export itself: the streamed engine draws it with ONE producer,
  // read on the streamed build itself (`streamedByOneProducer`: each of several producers draws only its own part's sources into its own
  // intermediate, and one command drawing all of them can make other pictures: two clips of different colour ranges on either side of a
  // part's end, 31 of 62 frames differed, review of art-daddy/artdaddy#154). Then it is the streamed engine's drawing of the streamed engine's
  // own window of the timeline (`onePassSection`: a timeline in seconds whose length ends between two frames is drawn over that length rounded
  // to frames, as the streamed engine draws it; drawn as it is, 1.000001 s at one frame a second put the end card a frame later, narrow check
  // of #154), with its thread limits (one decoder thread per input, the graph on one thread), straight into the chip's encoder, with no
  // lossless intermediate written and read back between. Only the Automatic policy decides it, never for a frugal build (ExportOptions
  // `frugal`: today's proven command, so its frugal build is the streamed one and a stop at the memory cap starts it again streamed), never
  // for a look at one frame, and the one-pass command must fit the command budget. Everywhere else the plan is today's, byte for byte: the
  // same build, the same selection.
  // A picture x264 delivers above LARGE_PICTURE_PIXELS takes the same one pass (exportOptions.ts `finalEncoderKind`, `processor-large`): x264 on
  // one thread looking at most LARGE_PICTURE_LOOKAHEAD frames ahead, as in the streamed final, so the same file, without the producer and the raw
  // frames queued between it and the final (art-daddy/backlog#599). There the one pass is the leaner command, so a frugal build takes it too: a
  // frugal build that streamed would be the hungrier one, which a restart after a memory stop and a start the plan knows is short of memory must
  // never pick (and `spendsExtraMemory` would read the one pass as spending extra memory).
  const kind = finalEncoderKind(built.output, options.mode, { chip: options.chip });
  const candidate =
    !window &&
    (!options.frugal || kind === "processor-large") &&
    policy === "auto" &&
    built.sources.length <= STREAMED_SOURCE_INPUTS &&
    exceedsOnePass(pictureWorkload, picture, "processor") &&
    !exceedsOnePass(pictureWorkload, picture, kind);
  let onePass: CompiledRenderPlan | null = null;
  if (candidate && streamedByOneProducer(raw, outPath, options, built)) {
    if (budget && unspent) Object.assign(budget, unspent);
    const section = onePassSection(raw, options);
    const single = buildSingleRenderCommand(
      raw,
      outPath,
      { ...options, engine: "partition-pipes-v1", ...(section ? { range: section } : {}) },
      window,
    );
    if (commandLength(graphFromFile(single.args, single.assFiles).args) <= COMMAND_BUDGET)
      onePass = single;
  }
  if (onePass === null && budget && spentByBuilt) Object.assign(budget, spentByBuilt);
  const plan = onePass ?? built;
  // Wherever the one pass is not kept, the picture and the layers decide as the processor's rule reads them, as before the chip's one pass.
  const resourcePressure =
    onePass === null && exceedsOnePass(pictureWorkload, picture, "processor");
  const commandPressure =
    commandLength(graphFromFile(plan.args, plan.assFiles).args) > COMMAND_BUDGET;
  const stream =
    !window &&
    (policy === "partition-pipes-v1" ||
      (policy === "auto" &&
        (plan.sources.length > STREAMED_SOURCE_INPUTS || commandPressure || resourcePressure)));
  const selection: BackendSelection = {
    version: 1,
    policy,
    backend: stream ? "partition-pipes-v1" : "file-sequence-v1",
    sourceInputs: plan.sources.length,
    reason: window
      ? "frame"
      : policy === "file-sequence-v1"
        ? "standard-policy"
        : policy === "partition-pipes-v1"
          ? "explicit-streaming"
          : commandPressure
            ? "command-pressure"
            : resourcePressure
              ? "resource-pressure"
              : stream
                ? "input-pressure"
                : "bounded-single-pass",
  };
  const encoder = finalEncoderPolicy(plan.output, selection.backend, options.mode, {
    chip: options.chip,
    faster: options.faster,
    frugal: onThreadsBefore(options),
  }).encoder;
  if (window) return { ...plan, selection, workload };
  // Only a plan drawn at its delivered size says so: every other plan is the object it always was.
  const drawnAt = drawn ? { drawn: { width: drawn.w, height: drawn.h } } : {};
  if (stream) {
    const streamOptions: ExportOptions = { ...options, engine: "partition-pipes-v1" };
    const beforeParts = budget ? { ...budget } : null;
    const streamed = segmentedRenderPlan(raw, outPath, streamOptions, plan);
    // A long export the graphics chip encodes, or the processor's x264 on a PC with 16 logical processors (art-daddy/backlog#606), is drawn
    // in parts and each part is encoded into a segment of its own by the final's own encoder, joined by copying (exportSegments.ts): where the
    // chip encodes, its key frames forced onto the streamed final's grid and cut on that grid where every clip it draws is read alike during
    // this export's preparation, else at today's parts; where x264 encodes, at today's parts, its key frames x264's own
    // (`segmentedOnTheSameBudget`); only where the rule admits it, and only where every segment's command can be built. Everywhere else the
    // plan is today's streamed one, byte for byte.
    const facts = segmentFacts(raw, streamOptions, policy, streamed, encoder);
    const segmented =
      segmentRefusal(facts) === null
        ? segmentedOnTheSameBudget(
            raw,
            outPath,
            streamOptions,
            plan,
            streamed,
            beforeParts,
            segmentWriterOf(facts) === SEGMENT_X264_ENCODER ? "own" : "grid",
          )
        : null;
    if (segmented)
      return {
        ...segmented,
        selection: { ...selection, backend: "file-sequence-v1" },
        workload,
        ...drawnAt,
        encoder,
      };
    return {
      ...streamed,
      selection,
      workload,
      ...drawnAt,
      encoder,
      transport: "partition-pipes-v1",
    };
  }
  if (!commandPressure) return { ...plan, selection, workload, ...drawnAt, encoder };
  return {
    ...segmentedRenderPlan(raw, outPath, options, plan),
    selection,
    workload,
    ...drawnAt,
    encoder,
  };
}

/** What the rule of exportSegments.ts reads about an export the planner streams, from its streamed plan and the encoder id the plan is given
 *  (`finalEncoderPolicy`, read once by the door). The project's own rate is read as it states it (`canvasFps`, never cut): the render's clock
 *  (`streamedWindow`) and the delivered rate are counted at its whole part, where a rate that is not whole reads as one that is (29.97 as 29,
 *  review of #170, S1). */
function segmentFacts(
  raw: Timeline,
  options: ExportOptions,
  policy: string,
  streamed: CompiledRenderPlan,
  encoderId: ExportEncoder,
): SegmentFacts {
  const timeline = toSecondsView(raw);
  const { fps, frames } = streamedWindow(timeline, options);
  return {
    policy,
    streamed: true,
    parts: streamedParts.get(streamed)?.length ?? 0,
    frugal: options.frugal === true,
    look: false,
    lean: !options.lean ? "none" : options.lean.plain === true ? "plain" : "on",
    capped: options.maxDurationSec !== undefined,
    switchedOff:
      options.segments === false ||
      segmentMakerSwitchedOff(encodingMaker(streamed.output, options)),
    encoder: finalEncoderKind(streamed.output, options.mode, { chip: options.chip }),
    maker: options.chip ?? null,
    encoderId,
    processors: options.processors ?? 0,
    fps,
    canvasFps: canvasFps(timeline),
    outFps: streamed.output.fps,
    frames,
    width: streamed.output.width,
    height: streamed.output.height,
    sound: streamed.audio !== undefined,
    // The quality the final's encoder is told (the chip's `chipVideoArgs`, x264's rate factor).
    quality: options.quality ?? "medium",
  };
}

/** The maker whose chip encodes an export, or null where the processor does: an export may name a chip that does not encode it. Its segments
 *  are that maker's (segmentMakers.ts): the switch that takes them away, and how many run at once. */
function encodingMaker(
  output: CompiledRenderPlan["output"],
  options: Pick<ExportOptions, "mode" | "chip">,
): ChipMaker | null {
  const kind = finalEncoderKind(output, options.mode, { chip: options.chip });
  return kind === "chip" ? (options.chip ?? null) : null;
}

/** The names ffprobe gives a colour fact a stream does not say for certain. */
const DOUBTFUL_COLOUR = new Set(["unknown", "unspecified", "reserved"]);

/** Whether `value` holds a keyframe list anywhere: a transform that moves or zooms. */
const keyframed = (value: unknown): boolean =>
  Array.isArray(value) ||
  (typeof value === "object" && value !== null && Object.values(value).some(keyframed));

/** Whether moving the joins of an export's parts can change none of its pictures (review of art-daddy/artdaddy#236 round 2). ffmpeg settles one
 *  command's colour range, matrix and depth from the clips it draws, so a part drawn over other clips than today's may draw a clip otherwise: in
 *  BT.709 full range then 10-bit BT.2020 PQ, 116 of 248 frames were not the one-piece file's. True only where every clip the export draws is a
 *  video clip whose source `factsOf` gives (decodedFrames.ts) with its pixel format, range, matrix, primaries, transfer and chroma siting each
 *  said for certain, the same six for every clip, drawn through nothing of its own (no grade, no effect, no glow, no blend but normal, not a
 *  still, no zoom or move, whose lean mask each command decides for itself), and where, with a caption anywhere, a clip is drawn on every frame
 *  of the export (a caption is drawn in the colour its part settles, and a part that shows no clip may settle otherwise; black is black however
 *  it settles). Anything else, or anything this does not know, is false; where it is true, `factsOf` was asked about every clip the export
 *  draws. `raw` is the render's copy of the timeline. */
function drawsAlike(
  raw: Timeline,
  options: Pick<ExportOptions, "range" | "maxDurationSec">,
  factsOf: (clip: Record<string, unknown>) => DecodedFrameFacts | null,
): boolean {
  const timeline = toSecondsView(raw);
  const gate = outputGate(timeline);
  let look: string | null = null;
  let captions = false;
  const shown: Array<{ from: number; to: number }> = [];
  for (const track of gate.tracks)
    for (const clip of track.clips ?? []) {
      // Exactly the clips the render draws (renderPlan.ts `resolveRenderPlan`).
      if (!clipPlays(clip)) continue;
      const kind = String(clip.kind ?? "video");
      if (kind === "audio" || !gate.admits(track, kind)) continue;
      if (kind === "text") {
        const rawAss = (clip as Record<string, unknown>).raw_ass;
        if (typeof rawAss === "string" && rawAss.trim()) return false;
        captions = true;
        continue;
      }
      if (kind !== "video" || clipKind(clip) !== "video") return false;
      if (rendersAsStill(clip, kindOf(String(clip.media_ref ?? "")))) return false;
      const own = clip as Record<string, unknown>;
      const grade = own.color;
      if (grade !== undefined && grade !== null) {
        if (typeof grade !== "object" || Object.keys(grade).length > 0) return false;
      }
      const effects = own.effects;
      if (effects !== undefined && effects !== null) {
        if (!Array.isArray(effects) || effects.length > 0) return false;
      }
      if (parseGlow(own.glow) !== null) return false;
      if (own.blend !== undefined && own.blend !== null && own.blend !== "normal") return false;
      if (keyframed(own.transform)) return false;
      const facts = factsOf(own);
      if (!facts) return false;
      const said = [
        facts.pixFmt,
        facts.range,
        facts.space,
        facts.primaries,
        facts.transfer,
        facts.chroma,
      ];
      if (said.some((fact) => typeof fact !== "string" || !fact || DOUBTFUL_COLOUR.has(fact)))
        return false;
      const key = said.join("|");
      if (look !== null && look !== key) return false;
      look = key;
      shown.push({ from: Number(clip.timeline_in) || 0, to: Number(clip.timeline_out) || 0 });
    }
  if (!captions) return true;
  const { fps, from, frames } = streamedWindow(timeline, options);
  let reached = from;
  for (const { first, end } of shown
    .map((span) => framesOf(span, fps))
    .sort((a, b) => a.first - b.first)) {
    if (first > reached) break;
    reached = Math.max(reached, end);
  }
  return reached >= from + frames;
}

/** Whether the joins of a long export's segments may move onto the key frame grid (`segmentedOnTheSameBudget`): only where every clip it draws
 *  is drawn alike (`drawsAlike`) by the frame and colour read from its file during this export's preparation (review of art-daddy/artdaddy#236
 *  round 3). The load's answers (`decoded_frame`, decodedFrames.ts) are kept for the next export while a file keeps its size, so a linked file
 *  replaced in place by one of the same size kept the old file's answer, the joins moved, and 116 of 248 frames were not the one-piece file's.
 *  So those answers only nominate: where every clip is alike by them, its sources are asked of the async boundary (`colourAsks`), which reads
 *  each file again (decodedFrames.ts `readFramesNow`) and builds again with the answers (`colour`, buildLeanRenderCommand). A build with
 *  `colour` decides by it alone, a source missing from it (not read, or not in time) included; a build without it keeps today's parts. True
 *  where the export draws no file at all (black is black however its part settles). */
function joinsMayMove(
  raw: Timeline,
  options: Pick<ExportOptions, "range" | "maxDurationSec" | "lean">,
): boolean {
  const colour = options.lean?.colour;
  const drawn: string[] = [];
  const alike = drawsAlike(raw, options, (clip) => {
    const path = String(clip.media_ref ?? "");
    drawn.push(path);
    return colour ? (colour.get(path) ?? null) : frameFactsOf(clip[DECODED_FRAME_FIELD]);
  });
  if (!alike) return false;
  if (drawn.length === 0 || colour) return true;
  const asks = options.lean?.colourAsks;
  if (asks) for (const path of drawn) if (path && !asks.includes(path)) asks.push(path);
  return false;
}

/** Where a segment's key frames fall: on the streamed final's grid (keyframeGrid.ts), where the graphics chip encodes, or where its encoder
 *  puts them, where x264 does (art-daddy/backlog#606). */
type SegmentKeyframes = "grid" | "own";

/** The segmented plan (`segmentedPlan`) and where its parts are cut. Where the graphics chip encodes (`keyframes` "grid") and every clip the
 *  export draws is read alike during this export's preparation (`joinsMayMove`), on the streamed final's key frame grid (`keyframeInterval`):
 *  the streamed engine's parts, a part that is cut again cut at the frame of the grid nearest its middle (`segmentedRenderPlan` with the grid),
 *  so every segment starts on a key frame of the one-piece file and its pictures are the one-piece file's from its first frame on
 *  (art-daddy/backlog#831; the decision of 18 Dec 2026 on door bar 8 of art-daddy/artdaddy#174). Everywhere else, or where that cut fails, at
 *  today's parts, the streamed plan's own (the old cut): each segment draws exactly the clips its producer draws, so ffmpeg settles every
 *  command as today, and only the frames at the joins may differ from the one-piece file's. Either way the chip's segments' key frames are
 *  forced onto the grid. Where x264 encodes (`keyframes` "own", art-daddy/backlog#606), at today's parts, each segment's key frames x264's
 *  own: x264 has no grid a segment could share (keyframeGrid.ts), so its segments are x264's own encodes of today's parts (exportSegments.ts
 *  says how close to the one-piece file they were measured). Its segments spend the lean mask budget from where the streamed plan's producers
 *  started (`before`), as producers over the same parts do, and leave it where those leave it: a segment is drawn by the builder its producer
 *  is drawn by, so it must decide every mask as that producer decides it. Null, with the budget where the streamed plan's producers left it,
 *  when the chip's grid is not known, a segment cannot be built, or the segments of the old cut did not spend exactly what the streamed plan's
 *  producers spent: the export then keeps its streamed plan. */
function segmentedOnTheSameBudget(
  raw: Timeline,
  outPath: string,
  options: ExportOptions,
  original: CompiledRenderPlan,
  streamed: CompiledRenderPlan,
  before: LeanMaskBudget | null,
  keyframes: SegmentKeyframes,
): CompiledRenderPlan | null {
  const budget = options.lean?.budget;
  const after = budget ? { ...budget } : null;
  const restart = (): void => {
    if (budget && before) Object.assign(budget, before);
  };
  const putBack = (): void => {
    if (budget && after) Object.assign(budget, after);
  };
  /** The segments over `ranges`, kept only where they spent exactly what producers over the same parts spent (`spent`). */
  const over = (
    ranges: ReadonlyArray<{ from: number; to: number }> | undefined,
    spent: LeanMaskBudget | null,
  ): CompiledRenderPlan | null => {
    if (!ranges) return null;
    try {
      restart();
      const segmented = segmentedPlan(raw, outPath, options, streamed, ranges, keyframes);
      if (segmented && (!budget || JSON.stringify(budget) === JSON.stringify(spent)))
        return segmented;
    } catch {
      // Not built: the next cut, or the streamed plan.
    }
    putBack();
    return null;
  };
  if (keyframes === "own") return over(streamedParts.get(streamed), after);
  const grid = keyframeInterval(streamed.args);
  if (grid === null) return null;
  if (joinsMayMove(raw, options)) {
    let onGrid: ReadonlyArray<{ from: number; to: number }> | undefined;
    let spent: LeanMaskBudget | null = null;
    try {
      restart();
      // Throws where a part that must be cut again holds no frame of the grid.
      onGrid = streamedParts.get(segmentedRenderPlan(raw, outPath, options, original, grid));
      spent = budget ? { ...budget } : null;
    } catch {
      onGrid = undefined;
    }
    putBack();
    const segmented = over(onGrid, spent);
    if (segmented) return segmented;
  }
  return over(streamedParts.get(streamed), after);
}

export function buildAudioRenderCommand(
  raw: Timeline,
  outPath: string,
  options: ExportOptions = {},
): AudioRenderPlan {
  return buildSingleRenderCommand(raw, outPath, options, undefined, undefined, "audio_", "audio");
}

function buildSingleRenderCommand(
  raw: Timeline,
  outPath: string,
  options: ExportOptions,
  window: FrameWindow | undefined,
  composed: ComposedRenderInput | undefined,
  filePrefix: string,
  pass: "audio",
): AudioRenderPlan;
function buildSingleRenderCommand(
  raw: Timeline,
  outPath: string,
  options?: ExportOptions,
  window?: FrameWindow,
  composed?: ComposedRenderInput,
  filePrefix?: string,
  pass?: "all" | "video",
): CompiledRenderPlan;
function buildSingleRenderCommand(
  raw: Timeline,
  outPath: string,
  options: ExportOptions = {},
  window?: FrameWindow,
  composed?: ComposedRenderInput,
  filePrefix = "",
  pass: "all" | "video" | "audio" = "all",
): CompiledRenderPlan | AudioRenderPlan {
  // Its lean masks spend the budget handed in, or one of its own; its glowing zooms take only the room the others leave (`ownMaskBudget`).
  const lean = options.lean;
  if (!lean)
    return buildSingleRenderCommandOnce(raw, outPath, options, window, composed, filePrefix, pass);
  const budget = lean.budget ?? freshMaskBudget();
  const spending: ExportOptions = lean.budget ? options : { ...options, lean: { ...lean, budget } };
  return ownMaskBudget(budget, () =>
    buildSingleRenderCommandOnce(raw, outPath, spending, window, composed, filePrefix, pass),
  );
}

function buildSingleRenderCommandOnce(
  raw: Timeline,
  outPath: string,
  options: ExportOptions,
  window: FrameWindow | undefined,
  composed: ComposedRenderInput | undefined,
  filePrefix: string,
  pass: "all" | "video" | "audio",
): CompiledRenderPlan | AudioRenderPlan {
  const timeline = toSecondsView(raw);
  assertSourcesResolved(timeline);
  const canvas = timeline.canvas;
  // The ONE place canvas pixels enter the render, so the chroma-alignment rule is
  // enforced here rather than at each producer. An odd canvas cannot encode to
  // yuv420p h264 at all, and it fails the same misleading way an odd transform box
  // did: pad rounds its input up to even, then reports the padded size as "smaller".
  const canvasSize = canvasPx(timeline);
  // A look composited at its own size (FrameWindow `composite`) draws the canvas, every box and every size in pixels
  // scaled by `pxScale`; text keeps `canvasSize` as its script's coordinates. A whole export drawn at its delivered size
  // (ExportOptions `drawSmall`, `drawnComposite`) is drawn the same way, at that size. Everything else: the canvas, factor 1.
  const composite = window?.composite
    ? smallerComposite(window.composite, canvasSize)
    : window
      ? null
      : drawnComposite(timeline, options);
  const { w: cw, h: ch } = composite ?? canvasSize;
  const pxScale = composite ? composite.w / canvasSize.w : 1;
  const fps = renderedFps(canvasFps(timeline));
  const duration = composed?.duration ?? canvasDuration(timeline);
  const win = window
    ? {
        frame: Math.max(0, Math.trunc(window.frame)),
        t: Math.max(0, Math.trunc(window.frame)) / fps,
        decode: window.decode,
        seekMargin: window.seekMargin,
        threads:
          window.threads !== undefined && Number.isFinite(window.threads) && window.threads >= 1
            ? Math.trunc(window.threads)
            : undefined,
        input: window.input,
        marks: window.marks === true,
      }
    : null;
  // A span (a clip exported on its own): the whole graph with the canvas running only over the
  // span, so every frame and sample in it is the whole export's.
  const rng = !win && options.range ? spanOf(options.range, fps) : null;
  const availableDuration = rng ? (rng.to - rng.from) / fps : duration;
  const outDuration = Math.min(availableDuration, options.maxDurationSec ?? Infinity);
  const durationCapped = outDuration < availableDuration;
  const warnings: string[] = [];
  if (
    canvasSize.w !== Math.trunc(Number(canvas.width)) ||
    canvasSize.h !== Math.trunc(Number(canvas.height))
  ) {
    warnings.push(
      `canvas ${canvas.width}x${canvas.height} is not even; rendered at ${canvasSize.w}x${canvasSize.h} (h264/yuv420p requires it)`,
    );
  }

  // ONE resolved look plan (transitions, per-clip visibility incl. the neighbour hold, text
  // constraints), in canonical z-then-id clip order. The exporter reads the LOOK decisions from here
  // (killing its private parseTransition + inline hold scan); it still owns media compositing via
  // pc.clipRef. Built from the SECONDS view, so plan times are seconds — byte-exact for ffmpeg.
  const plan = resolveRenderPlan(timeline);

  // The lean render paths (leanOptions.ts) are off for a look (a frame window) and for the audio pass; everything else sees them only when the caller passed the option.
  const lean = options.lean && !win && pass !== "audio" ? options.lean : null;
  const leanTally = new LeanTally();
  const leanBudget: LeanMaskBudget = lean?.budget ?? freshMaskBudget();
  // A clip exported on its own reads each picture once too (art-daddy/backlog#315), without the other lean paths; a look's window never does.
  const holdPictures = !win && pass !== "audio" && options.holdPictures === true;
  const inputs: Input[] = [];
  const vrecs: VRec[] = [];
  const arecs: ARec[] = [];
  // Captions grouped into contiguous z-BANDS: a run of text clips with no VIDEO between them (in the
  // plan's z order) shares one .ass file + one `ass` overlay, so a higher-z video can cover lower
  // captions (a video breaks the band). `ord` is the overlay z-index across all non-audio clips — the
  // key the phase-2 loop interleaves captions and video by.
  const captionBands: { ord: number; specs: CaptionSpec[] }[] = [];
  const usedFontFiles = new Set<string>(); // only the bundled font FILES the captions reference get copied
  let curBand: { ord: number; specs: CaptionSpec[] } | null = null;
  let ord = 0;

  for (const pc of composed ? [] : plan.clips) {
    const clip = pc.clipRef;
    if ((pass === "audio" && clip.kind !== "audio") || (pass === "video" && clip.kind === "audio"))
      continue;
    if (clip.kind === "audio") {
      if (win) continue; // a frame has no sound
      const aSi = Number(clip.source_in) || 0;
      const aTin = Number(clip.timeline_in) || 0;
      const aTout = Number(clip.timeline_out) || 0;
      // source_out is OPTIONAL for audio in the model + validator; when it's absent or
      // degenerate, derive it from the timeline span AT THE CLIP'S SPEED (mirrors
      // appendMediaClip / deriveSourceSpans: source_out = source_in + span*speed) so a
      // source-window-less clip plays its duration at the right tempo instead of
      // collapsing to `-ss 0 -to 0` silence or silently dropping a non-1x speed.
      const aSpeed = Number(clip.speed) > 0 ? Number(clip.speed) : 1;
      const aRawSo = Number(clip.source_out);
      const aSo =
        Number.isFinite(aRawSo) && aRawSo > aSi ? aRawSo : aSi + Math.max(0, aTout - aTin) * aSpeed;
      inputs.push({
        path: String(clip.media_ref),
        si: aSi,
        so: aSo,
        isImage: false,
        clipId: pc.srcClipId,
      });
      const fade = (clip.fade ?? {}) as { in?: number; out?: number };
      const tlSpan = Math.max(0, aTout - aTin);
      const srcSpan = Math.max(0, aSo - aSi);
      arecs.push({
        inputIdx: inputs.length - 1,
        tin: aTin,
        volume: clip.volume === undefined || clip.volume === null ? 1 : clip.volume,
        fadeIn: isNum(fade.in) ? fade.in / fps : 0,
        fadeOut: isNum(fade.out) ? fade.out / fps : 0,
        // Pitch-preserving time factor. A `speed`'d clip (whose audio source span
        // differs from its timeline span) OR an explicit `stretch` both fill the
        // slot via atempo, so 1.2x plays 1.2x faster at the SAME pitch instead of
        // resampling to a chipmunk. Loop clips fill by repetition (below), not tempo.
        tempo:
          !clip.loop && srcSpan > 0 && tlSpan > 0 && Math.abs(srcSpan - tlSpan) > 1e-4
            ? srcSpan / tlSpan
            : 1,
        tlSpan,
        loop: clip.loop === true && srcSpan > 0,
        loopSpeed: aSpeed,
        srcSpan,
        audioEffects: (clip as Record<string, unknown>).audio_effects,
        trackId: pc.srcTrackId,
        ...(clip.duck ? { duck: clip.duck } : {}),
      });
      continue;
    }
    if (clip.kind === "text") {
      // The plan resolved this caption's look (box + align + wrap + colour, unified C2 defaults). Append
      // it to the current z-band (a preceding text with no video between); a video closed the band.
      const rt = pc.text!;
      // A phrase-chunks caption emits ONE timed Dialogue per chunk (one visible at a time); a plain
      // caption emits one. Skip a wholly-empty caption (no glyphs, no chunks, no raw override).
      const chunks = rt.chunks && rt.chunks.length > 0 ? rt.chunks : null;
      if (!chunks && !rt.text.trim() && !rt.rawAss.trim()) continue;
      // Dropped by assEscape because no bundled face can draw them; say so rather than let the
      // caption come out quietly missing a character the author asked for.
      const flags = unrenderableFlags(rt.text);
      if (flags.length)
        warnings.push(
          `clip ${clip.id}: dropped ${flags.length} flag emoji (${[...new Set(flags)].join("")}) — no bundled font can draw them, and keeping them would print their letters instead`,
        );
      if (!curBand) {
        curBand = { ord, specs: [] };
        captionBands.push(curBand);
      }
      const look = {
        font: rt.font,
        sizePx: rt.sizePx,
        color: rt.color,
        align: rt.align,
        anchorV: rt.anchorV,
        bold: rt.bold,
        italic: rt.italic,
        underline: rt.underline,
        strike: rt.strike,
        weight: rt.weight,
        spacingPx: rt.spacingPx,
        scalePct: 100,
        fadeInMs: rt.fadeInMs,
        fadeOutMs: rt.fadeOutMs,
        entranceMotion: rt.entranceMotion,
        karaoke: null as CaptionSpec["karaoke"],
        highlightColor: "",
        karaokeReveal: rt.karaokeReveal,
        runs: rt.runs,
        emphasisSpec: rt.emphasis,
        outline: rt.outline,
        shadow: rt.shadow,
        box: rt.box,
        cxPx: rt.cxPx,
        cyPx: rt.cyPx,
        wPx: rt.wPx,
      };
      if (chunks) {
        const inSec = pc.visibility.inSec;
        for (const ck of chunks) {
          if (!ck.text.trim()) continue;
          // A hero chunk (emphasis:true) gets the emphasis look. A chunk is its OWN Dialogue, so
          // `highlight` can give it a real coloured BOX (its own BorderStyle=3 style) behind base-colour
          // text; `box-invert` boxes it AND inverts the text to black; `color` recolours; `pop` scales.
          const em = ck.emphasis && rt.emphasis ? rt.emphasis : null;
          let color = rt.color;
          let scalePct = 100;
          let box = rt.box;
          if (em) {
            if (em.kind === "pop") scalePct = em.scalePct;
            else if (em.kind === "color") color = em.color || rt.color;
            else if (em.kind === "highlight")
              box = {
                color: em.color || "#ffd400",
                opacity: 1,
                paddingPx: Math.round(rt.sizePx * 0.12),
              };
            else if (em.kind === "box-invert") {
              box = {
                color: em.color || "#ffd400",
                opacity: 1,
                paddingPx: Math.round(rt.sizePx * 0.12),
              };
              color = "#000000";
            }
          }
          curBand.specs.push({
            ...look,
            color,
            scalePct,
            box,
            text: ck.text,
            rawAss: "",
            startSec: inSec + ck.relInSec,
            endSec: inSec + ck.relOutSec,
          });
        }
      } else if (rt.karaoke && rt.karaoke.length) {
        // Word-highlight: ONE karaoke Dialogue over the whole window (the words sweep via \k). The
        // highlight colour is the emphasis colour when set, else the base colour.
        curBand.specs.push({
          ...look,
          karaoke: rt.karaoke,
          highlightColor: rt.emphasis?.color || rt.color,
          text: rt.text,
          rawAss: "",
          startSec: pc.visibility.inSec,
          endSec: pc.visibility.outSec,
        });
      } else {
        curBand.specs.push({
          ...look,
          text: rt.text,
          rawAss: rt.rawAss,
          startSec: pc.visibility.inSec,
          endSec: pc.visibility.outSec,
        });
      }
      const fontFile = FONT_FILES[rt.font];
      if (fontFile) usedFontFiles.add(fontFile); // copy this family's .ttf into the render's fonts/ dir
      ord++;
      continue;
    }
    // A video/image clip closes any open caption band (it will overlay ABOVE lower captions) and takes
    // the next overlay ord.
    curBand = null;
    const vord = ord++;
    const isImg = clipKind(clip) === "image";
    const tin = Number(clip.timeline_in) || 0;
    const tout = Number(clip.timeline_out) || 0;
    // A still has no source window, so its span is what its slot consumes: the slot's length at
    // its speed, as for a video (setpts below divides by the speed). Taking just the slot's length
    // ran a 2x still out of picture halfway through its own slot.
    const si = isImg ? 0 : Number(clip.source_in) || 0;
    const so = isImg
      ? Math.max(0, tout - tin) * (Number(clip.speed ?? 1) || 1)
      : Number(clip.source_out) || 0;
    let shift: Shift | null = null;
    const box = boxOf(clip, cw, ch, pc.media.fit);
    const ta = transformAnims(clip, box, cw, ch);
    const input: Input = {
      path: String(clip.media_ref),
      si,
      so,
      isImage: isImg,
      clipId: pc.srcClipId,
      ...(isImg
        ? (() => {
            const reader = readerOfStill(clip, String(clip.media_ref));
            const facts = factsOfStill(clip);
            const fitted = fittedPixels(box, ta.sizeW, ta.sizeH, pc.media.crop, facts);
            return { reader, loop: stillLoop(reader, fps, facts, fitted) };
          })()
        : {
            frameBytes: decodedFrameBytes(frameFactsOf(clip[DECODED_FRAME_FIELD])),
            ...(clip[AS_STORED_FIELD] === true ? { asStored: true as const } : {}),
            ...changeIn(clip, si, so),
          }),
    };
    const span = onCanvasSec(pc);
    if (win) {
      const lead = pc.transition ? pc.transition.durSec / 2 : 0;
      // Not on canvas near the frame: never opened. The band bookkeeping above still ran, so
      // the captions keep the z-order they have in the full render.
      if (span.from > win.t + 2 / fps || span.to < win.t - 2 / fps) continue;
      const speed = Number(clip.speed ?? 1) || 1;
      // An animated still shows the export's frame at the window directly: one decoded frame of a
      // single pass, held like a picture (stillFrameShown is the export's rule, measured), instead of
      // replaying every pass before it -- 30.7 s nine minutes into a 1080p GIF. A temporal effect
      // needs the frames before it, and keeps the replay.
      const timing = isImg && input.reader !== "picture" ? timingOfStill(clip) : null;
      if (timing && temporalPreroll(clip.effects) === 0) {
        const len = Math.round((tout - tin) * fps);
        const k = win.frame - Math.round(tin * fps);
        input.frozenFrame = stillFrameShown(timing, fps, k, len, speed);
        input.reader = "picture";
        delete input.loop;
      }
      const clones = lead > 0 ? tpadFrames(lead * speed, fps) : 0;
      // The frames a temporal effect reads before the window's are the clip's own: in slow motion they lie further back.
      const skip = Math.floor(
        (win.frame - prerollSpan(temporalPreroll(clip.effects), speed) - (tin - lead) * fps) *
          speed,
      );
      if (skip > clones) {
        const step = seekStep(fps);
        const srcFrames = Math.floor((so - si) * fps + 1e-6);
        const m = Math.min(
          Math.floor((skip - clones) / step) * step,
          Math.floor(Math.max(0, srcFrames - 2) / step) * step,
        );
        const deltaUs = (m * 1e6) / fps;
        // A video is only seeked when the seek moves a whole second, so its margin is never empty.
        // A picture (and an animated still shown as its one frame) skips ahead by shortening its
        // loop; an animated still replayed in full never does, because its frame depends on where its
        // loop is (seeking a looped GIF decodes every earlier loop anyway).
        const skips = isImg ? input.reader === "picture" : deltaUs >= 1e6;
        if (m > 0 && skips) {
          shift = { k: clones + m, m };
          if (isImg) input.lengthArg = fmtUs(usOf(so - si) - deltaUs);
          else {
            const asked = Math.floor(win.seekMargin?.(input.path) ?? GAP_MARGIN_S);
            const margin = Math.min(GAP_MARGIN_S, Math.max(MIN_GAP_MARGIN_S, asked || 0));
            input.marginS = Math.min(margin, Math.floor(deltaUs / 1e6));
            input.seekArg = fmtUs(usOf(si) + deltaUs - input.marginS * 1e6);
          }
        }
      }
    }
    if (rng) {
      const visible = onCanvasFrames(pc, fps);
      if (visible.first >= rng.to || visible.end <= rng.from) continue;
    }
    // Fix 3 and art-daddy/backlog#315 (leanStills.ts): a picture decoded once, fitted or pre-scaled once to the size this export draws it from (its fit, or its zoom's
    // largest box) and that one frame repeated in the graph, or null: today's read of the file for every frame. Decided here, for a picture that is an input of THIS
    // command (a clip outside the exported range counts nothing; a look's window never holds one).
    if ((lean || holdPictures) && isImg && input.reader !== undefined && input.loop !== undefined) {
      const held = lean
        ? leanPictureLoop({ lean, tally: leanTally, reader: input.reader, fps })
        : input.reader === "picture"
          ? heldPictureLoop(fps)
          : null;
      if (held) {
        input.loop = held;
        input.leanStill = true;
      }
    }
    inputs.push(input);
    const deferred = DEFERRED_FIELDS.find((f) => clip[f] !== undefined);
    if (deferred) warnings.push(`clip ${clip.id}: '${deferred}' not rendered (scoped)`);
    const { left: cl, top: ct, right: cr, bottom: cb } = pc.media.crop;
    // The outgoing hold (this clip persists past its out so the NEXT same-track clip's centred
    // incoming transition has it underneath, 0 across a gap) is the neighbour decision the plan
    // resolved — render.ts's old inline scan.
    const holdDur = pc.visibility.holdSec;
    const vfade = (clip.fade ?? {}) as { in?: number; out?: number };
    const grade = colorFilters(pc.media.color);
    const customs: number[] = [];
    const fx = effectFilters(clip.effects, clip.id, warnings, pxScale, customs, win ? 1 : pxScale);
    vrecs.push({
      inputIdx: inputs.length - 1,
      ord: vord,
      tin: pc.visibility.inSec, // the plan's single declared sampling offset (== Number(clip.timeline_in) in the seconds view)
      tout,
      box,
      opacity: pc.media.opacity,
      fadeIn: isNum(vfade.in) ? (vfade.in as number) / fps : 0,
      fadeOut: isNum(vfade.out) ? (vfade.out as number) / fps : 0,
      speed: Number(clip.speed ?? 1) || 1,
      cropExpr:
        cl || ct || cr || cb
          ? `crop=iw*${(1 - cl - cr).toFixed(6)}:ih*${(1 - ct - cb).toFixed(6)}:iw*${cl.toFixed(6)}:ih*${ct.toFixed(6)}`
          : null,
      flipH: pc.media.flip.h,
      flipV: pc.media.flip.v,
      rotate: pc.media.rotate,
      posX: ta.posX,
      posY: ta.posY,
      sizeW: ta.sizeW,
      sizeH: ta.sizeH,
      posCenter: ta.posCenter,
      preAlpha: [...grade, ...fx.filters],
      preAlphaOpaque: fx.keepsOpaque,
      customs: customs.map((k) => grade.length + k),
      glow: clip.glow ?? glowFromEffects(clip.effects),
      blend: pc.media.blend,
      transition: pc.transition,
      holdDur,
      span,
      shift,
      preroll: temporalPreroll(clip.effects),
    });
  }

  // `-progress pipe:1` writes machine-readable key=value blocks to stdout, which nothing else in a
  // render reads; `-nostats` drops the human stderr line it duplicates. The encoded bytes are
  // unaffected — this only makes an otherwise silent multi-minute job observable.
  const cmd: string[] = [
    "-y",
    "-hide_banner",
    "-loglevel",
    "warning",
    ...(options.engine === "partition-pipes-v1" ? ["-filter_complex_threads", "1"] : []),
    "-nostats",
    "-progress",
    "pipe:1",
  ];
  // The graphics chip is the FINAL ENCODER only, and only when the choice (exportEncoder.ts) named one; its arguments
  // come from the one table the chip's own test also reads. Anything else is the processor's x264, exactly as before.
  const chip =
    options.mode === "fast" && options.chip
      ? chipVideoArgs(options.chip, options.quality ?? "medium")
      : null;
  // The ceiling this export was planned under (ExportOptions `memoryCeiling`) reaches only a command the graphics chip encodes and nothing paces
  // from outside, a one-pass command or a segment of a long export (exportSegments.ts, given its share of the ceiling): there the clips'
  // decoders set the pace, and more of their threads made a 2-minute HD edit of 14 clips twice as fast. Where x264 encodes, it
  // is the slowest stage and takes every processor it can, and in a streamed export the final paces its parts: there more decoder threads
  // only took processor time from them (measured slower, art-daddy/backlog#474), so those keep today's counts, as do a look's frame
  // window and the sound pass. A streamed part never names the chip, which encodes only its final. The threads beyond today's count spend
  // memory for speed, so a frugal build (ExportOptions `frugal`: the start again after a stop at the memory cap, or a start the plan knows
  // will not fit) leaves them out and is today's command (`spendsExtraMemory`). Undefined: today's command.
  const memoryCeiling =
    chip !== null && !composed && !win && pass !== "audio" && !options.frugal
      ? options.memoryCeiling
      : undefined;
  // Sound, stills and branding keep the rule they always had: one decoder thread each on the streamed engine, ffmpeg's defaults otherwise.
  // Only the clips' video inputs follow the budget below, because that is what was measured, and the streamed final's read of its intermediate
  // follows its slices when the chip encodes (`intermediateDecoder`).
  const decoder =
    options.engine === "partition-pipes-v1" && pass !== "audio" ? ["-threads:v", "1"] : [];
  // A still holds one frame, so only the inputs that decode video count towards the decoder-thread policy, and only they carry its answer.
  const videoInputIndices = new Set(
    vrecs.filter((rec) => !inputs[rec.inputIdx].isImage).map((rec) => rec.inputIdx),
  );
  // The videos whose picture size may change partway without ffmpeg rebuilding the graph (`takesNewSizes`). One that reads in a graph of its
  // own (`own` below) is left to rebuild that one, which follows a new pixel format or colour too.
  const keepsGraph = new Set(
    pass === "audio"
      ? []
      : vrecs
          .filter((r) => {
            const inp = inputs[r.inputIdx];
            return inp.asStored && takesNewSizes(r) && !(win === null && inp.change);
          })
          .map((r) => r.inputIdx),
  );
  // Today's count (exportOptions.ts `decoderThreads`), raised to what a share of the ceiling holds for these inputs' decoded frames
  // (decoderBudget.ts), then capped by the rung.
  const todaysThreads =
    pass === "audio"
      ? null
      : capThreads(
          withinBudget(
            decoderThreads(options.engine ?? "file-sequence-v1", videoInputIndices.size),
            [...videoInputIndices].map((index) => inputs[index].frameBytes ?? UNKNOWN_FRAME_BYTES),
            memoryCeiling,
          ),
          RUNG_THREAD_CAPS[rungOf(options.rung)].decoder,
        );
  // A look's frame window brings its share of the PC (tools/lookPool.ts), and each of its video inputs decodes on at most that
  // share, never on more than today's count. Not the share split between the inputs: each input decodes only the few frames before
  // the look's, and one thread each made a 4-layer frame a third slower (replay of 15 Dec 2026, art-daddy/backlog#273).
  const videoThreads =
    win?.threads !== undefined && videoInputIndices.size > 0 && pass !== "audio"
      ? Math.min(win.threads, todaysThreads ?? win.threads)
      : todaysThreads;
  const videoDecoder = videoThreads === null ? [] : ["-threads:v", String(videoThreads)];
  // Fix 5 (leanDecoders.ts): on the one-pass engine one decoder thread for a picture that fix 3 reads once; null leaves today's options.
  const decoderCap = (readOnce: boolean): string[] | null =>
    lean ? leanDecoderCap({ lean, tally: leanTally, engine: options.engine, readOnce }) : null;
  if (composed) {
    cmd.push(
      ...(options.engine === "partition-pipes-v1"
        ? intermediateDecoder(options.frugal ? 0 : (composed.slices ?? 0), chip !== null)
        : decoder),
      "-f",
      "concat",
      "-safe",
      "1",
      "-i",
      "segments.ffconcat",
    );
    if (composed.audioInput !== undefined) cmd.push("-f", "nut", "-i", "audio.nut");
  }
  for (const [index, inp] of inputs.entries()) {
    const dur = Math.max(0, inp.so - inp.si);
    if (inp.isImage && inp.frozenFrame !== undefined)
      // One pass, read whole: its frame can be anywhere in it. Its length is cut in the graph.
      cmd.push(...decoder, "-i", inp.path);
    else if (inp.isImage)
      cmd.push(
        // Each reader loops with its own option, and the wrong one fails the export or hangs it
        // (media/stillReader.ts).
        ...(inp.loop ?? stillLoop(inp.reader ?? "picture", fps)).input,
        "-t",
        inp.lengthArg ?? dur.toFixed(6),
        ...(decoderCap(inp.leanStill === true) ?? decoder),
        "-i",
        inp.path,
      );
    else
      cmd.push(
        ...(keepsGraph.has(index) ? ["-reinit_filter:v", "0"] : []),
        "-ss",
        inp.seekArg ?? inp.si.toFixed(6),
        "-to",
        inp.so.toFixed(6),
        ...(videoInputIndices.has(index) ? videoDecoder : decoder),
        ...(win?.decode?.(inp.path) ?? []),
        "-i",
        // A look may read the same frames from the file's preview copy (FrameWindow `input`); an export never does.
        win?.input?.(inp.path) ?? inp.path,
      );
  }
  // The branding inputs go LAST so every clip keeps the input index it had; an unbranded plan
  // pushes nothing and is byte-identical to what it was before branding existed.
  const brand = win || pass === "audio" ? null : (options.branding ?? null);
  const wmIdx = composed ? (composed.audioInput !== undefined ? 2 : 1) : inputs.length;
  const ecIdx = wmIdx + (brand?.watermark ? 1 : 0);
  // One frame longer than the picture, so the mark covers the video's last frame whatever the rounding of the two clocks; the overlay below
  // ends with the video, not with the mark (art-daddy/backlog#484).
  const markLength = (outDuration + 1 / fps).toFixed(6);
  // The mark is read, decoded and scaled once per export, and that one frame is repeated on the project's clock and cut at the same length
  // (art-daddy/backlog#474): read again for every frame, its decode and scale cost a 4K export about 34 processor-seconds, for the same pictures.
  // A frugal build reads it for every frame, as staging 0a8cffaf built it (ExportOptions `markEachFrame`).
  const markRepeat =
    brand?.watermark && !options.frugal && !options.markEachFrame ? heldPictureLoop(fps) : null;
  if (brand?.watermark) {
    cmd.push(
      ...(markRepeat ? [] : ["-loop", "1"]),
      "-framerate",
      String(fps),
      ...(markRepeat ? [] : ["-t", markLength]),
      ...decoder,
      "-i",
      brand.watermark,
    );
  }
  if (brand?.endcard) cmd.push(...decoder, "-i", brand.endcard);

  // A colour source runs the whole timeline in an export. In a frame window it runs two frames,
  // stamped at the window's frame so every expression keyed on time sees the export's clock; over
  // a span it runs the span's frames (half a frame short, so printing cannot add one), stamped alike.
  const colorSrc = (spec: string): string =>
    win
      ? `color=${spec}:s=${cw}x${ch}:r=${fps}:d=${(2 / fps).toFixed(6)},setpts=PTS+${win.frame}`
      : rng
        ? `color=${spec}:s=${cw}x${ch}:r=${fps}:d=${((rng.to - rng.from - 0.5) / fps).toFixed(6)},setpts=PTS+${rng.from}`
        : `color=${spec}:s=${cw}x${ch}:r=${fps}:d=${duration.toFixed(6)}`;
  // Fix 4 (joinSpans.ts, art-daddy/backlog#474): the spans of this command that are one layer's own picture, joined end to end with the
  // spans drawn as before, or null: every frame is drawn over the black picture. Only a command built with the lean render paths asks (a
  // whole-timeline deliverable and every streamed part of one), never a plain Try again, a look, the sound, a streamed final or a capped render,
  // and never a frugal build (ExportOptions `frugal`): the app's restart after a memory stop, and a start the plan knows will not fit, run
  // today's command byte for byte. Joining spends less memory than the overlays, so it makes no export one that spends extra memory
  // (`spendsExtraMemory` compares the export as it is drawn): a joined export's memory stop takes the row the same export drawn takes.
  const joining =
    lean &&
    lean.plain !== true &&
    !options.frugal &&
    !win &&
    !composed &&
    pass !== "audio" &&
    options.maxDurationSec === undefined
      ? joinPlan({
          lean,
          window: rng
            ? { from: rng.from, to: rng.to }
            : { from: 0, to: colourSourceFrames(duration, fps) },
          vrecs,
          inputs,
          bands: captionBands,
          canvas: { w: cw, h: ch },
          fps,
        })
      : null;
  const joined = joining?.joined ?? null;
  // Fix 4: the layers a joined command asks for their first picture at the start (`firstPictureLines`), as the overlays did.
  const askFirst = joined ? picturesAskedFirst(joined.spans, vrecs.length) : null;
  const chains: string[] =
    pass === "audio" || joined
      ? []
      : [composed ? "[0:v]null[base]" : `${colorSrc("c=black")}[base]`];
  let last = "base";
  // Caption z-bands interleave with the video overlays by `ord`: each band burns ONE libass `ass` filter
  // straight onto the running `last` (the .ass Dialogue lines carry their own timing, so NO enable= gate).
  // Emitting a band BELOW a video's ord before that video overlays means a higher-z video covers lower
  // captions (was: text unconditionally last). Video-only renders are byte-identical (no bands -> no-op).
  const assFiles: { name: string; content: string }[] = [];
  let bandPtr = 0;
  const emitBandsBelow = (ordLimit: number): void => {
    while (bandPtr < captionBands.length && captionBands[bandPtr].ord < ordLimit) {
      const b = captionBands[bandPtr];
      const name = `${filePrefix}cap_band${bandPtr}.ass`;
      // The script's coordinates are the canvas's, also when a look composites smaller: libass then scales the text's
      // size, outline, shadow, padding and position to the picture it draws on.
      assFiles.push({
        name,
        content: buildBandAss(b.specs, { w: canvasSize.w, h: canvasSize.h }),
      });
      // Burn the band DIRECTLY onto the accumulated stream. libass's `ass` filter draws over its input's
      // pixels but does NOT write an alpha plane, so the old "draw on a transparent canvas then overlay"
      // produced a fully-transparent layer that composited NOTHING (verified against the bundled binary).
      // Applying `ass` to `[last]` at the band's z-position keeps interleaving intact — a higher-z video
      // overlaid afterwards still paints over the caption.
      chains.push(`[${last}]ass=f=${name}:fontsdir=fonts[capov${bandPtr}]`);
      last = `capov${bandPtr}`;
      bandPtr++;
    }
  };
  // How each layer is drawn over the picture below it (its dip, then its overlay or blend), kept for the drawn spans when fix 4 joins spans.
  const drawLayer: Array<
    (
      below: string,
      input: string,
      suffix: string,
      src: (spec: string) => string,
    ) => {
      lines: string[];
      out: string;
    }
  > = [];
  // The graphs of the clips that have one of their own (`own` below), after the command's main one.
  const ownGraphs: string[] = [];
  vrecs.forEach((r, i) => {
    if (!joined) emitBandsBelow(r.ord); // captions strictly BELOW this video's z paint first
    const { w, h, fit } = r.box;
    // Every transition is CENTRED on the cut: leadIn = half its duration, so the incoming clip
    // renders a frozen lead-in over [tin-leadIn, tin] (tpad below) while the outgoing clip holds
    // under it (holdDur). crossfade/custom dissolve the alpha, wipe/whip mask it spatially, dip
    // flashes a colour between the two — all across this one window (mirrors the preview's centring).
    const cross = r.transition;
    // `custom` carries a raw xfade expr we deliberately do NOT evaluate (an ffmpeg-injection surface); it
    // renders as a plain crossfade. Warn so that silent downgrade is visible (the pre-refactor code warned).
    if (cross?.kind === "custom")
      warnings.push(
        `transition at ${r.tin.toFixed(2)}s: custom expr not evaluated (rendered as a crossfade)`,
      );
    const leadIn = cross ? cross.durSec / 2 : 0;
    // A window seek that landed GAP_MARGIN_S early gets its clock moved back first, so the frames
    // of the margin arrive with negative timestamps and only the gap's last frame survives fps.
    const margin = inputs[r.inputIdx].marginS ?? 0;
    const inp = inputs[r.inputIdx];
    // A still the export loops itself (an APNG: stillLoop) repeats its one decoded pass in the graph,
    // where its frames are smaller (as decoded, or once fitted to its box), and is cut to its span
    // (its input was read once, unbounded).
    const loopParts = inp.loop?.graph
      ? [inp.loop.graph, `trim=duration=${(inp.so - inp.si).toFixed(6)}`]
      : [];
    // Fix 4b (leanGrade.ts): for a picture that fix 3 holds once, whether its grade and spatial effects run on the one frame, before the repeat.
    const gradeOnce =
      lean !== null && inp.leanStill === true
        ? leanGradeOnce({ lean, tally: leanTally, preAlpha: r.preAlpha, heldOnce: true })
        : false;
    // A file whose picture changes partway (pictureChanges.ts): ffmpeg builds the graph that reads it again at the change, and an export whose graph
    // also read a clip that had ended by then waited for that clip for ever; where it went on, the frames inside the old graph were lost
    // (art-daddy/backlog#1100). So the clip's work up to its box is a graph of its own, the only one that is built again: ffmpeg never does that to a
    // graph another one feeds. A graph that ends before the one it feeds leaves that one waiting too, so it repeats its last picture and the main graph
    // takes the clip's length, or its pictures up to the file's last. The first graph of the command stays the main one. A look (one frame) keeps its
    // one graph.
    const own = win === null ? (inp.change ?? null) : null;
    // Its own graph does the work only where the clip plays across a change of size. A change of format or colour alone, or a new size just outside the
    // clip, that graph passes on as it is, and the clip's chain stays as in one graph: moved work would change its pictures for nothing.
    const sized = own?.resizes ? own : null;
    // That graph also runs the grade and the effects that work on one picture alone, `ownStack` of them, then the glow when none is left after them,
    // each where it runs today, before the bars. What remembers or counts pictures would start again with it, so it runs in the main one, on the box.
    const ownStack = sized ? worksOnOnePicture(r.preAlpha, r.customs) : 0;
    const ownAll = sized !== null && ownStack === r.preAlpha.length;
    // The source's decoded pictures, as the decoder gives them (or as its own graph does); a layer asked for its first picture also feeds one branch
    // that takes it. `scale` first, where the pictures of a clip's own graph come in: it converts their colour to the main graph's, as each clip's
    // own scale does in one graph. Without it ffmpeg converted every other clip to an untagged file's colour, so all of them came out shifted.
    // `eval=frame`: it follows their size where that changes (into a zoom), instead of holding the first one. They are cut at the clip's end, or at the
    // file's last picture, after which the graph only repeats it.
    const source = own
      ? `[own${i}]scale=eval=frame,trim=duration=${fmtUs(usOf(inp.so) - usOf(inp.si))},` +
        `trim=end=${fmtUs(usOf(own.ends ?? inp.so - inp.si))},`
      : `[${r.inputIdx}:v]`;
    const decoded = askFirst?.[i] ? `${source}split=2[jin${i}][jpf${i}];[jin${i}]` : source;
    // Screen recorders (especially macOS) may advertise 120 fps while emitting no samples for
    // hundreds of milliseconds when the screen is static. CFR-normalize each occupied clip here,
    // in the renderer, so ffmpeg repeats the previous picture through source PTS gaps instead of
    // exposing the black canvas below it. `start_time=0` also anchors the first project frame after
    // input seeking; real empty TIMELINE spans remain black because no clip overlay is enabled there.
    const fpsFilter = `fps=fps=${fps}:start_time=0:round=near:eof_action=round`;
    // In a look's window a video layer's frames are cut to the ones it can show BEFORE any work on their pixels
    // (art-daddy/backlog#273): the fps filter runs first (a seek's margin frames, before the window's first slot, go
    // there), then the lead-in and hold pads and the clip's place on the timeline, then a trim of every frame before the
    // window (keeping its temporal effects' preroll and the last frame stamped before it), and only then the crop, flip
    // and scale to the box, the grade and the effects. Each of those works on one frame alone, so the frames kept come
    // out the same pixels in either order. Before, every frame of a seek's margin, and of an unseeked clip from its start
    // to the window, was scaled to its box (the canvas, for a full-screen layer), graded and blurred, then thrown away.
    // An export, and a still, keep their order.
    const windowVideo = win !== null && !inp.isImage;
    // The fps filter comes first in a look's window, and where the work on the pixels is in the clip's own graph.
    const fpsFirst = windowVideo || sized !== null;
    const parts = [
      fpsFirst
        ? `${decoded}${margin > 0 ? `setpts=PTS-${margin}/TB,` : ""}setsar=1,${fpsFilter}`
        : `${decoded}setsar=1`,
    ];
    // An animated still in a frame window: the one frame the export shows there, repeated at the
    // project rate for as long as a picture's input would run.
    if (inp.frozenFrame !== undefined)
      parts.push(
        `select='eq(n,${inp.frozenFrame})'`,
        "loop=loop=-1:size=1:start=0",
        `settb=1/${fps}`,
        "setpts=N",
        `trim=duration=${inp.lengthArg ?? Math.max(0, inp.so - inp.si).toFixed(6)}`,
      );
    if (!inp.loop?.graphAfterFit) parts.push(...loopParts);
    // The work on each frame's pixels up to its box: where it runs depends on `windowVideo` and `sized` (above).
    const pixels: string[] = [];
    if (r.cropExpr) pixels.push(r.cropExpr);
    if (r.flipH) pixels.push("hflip");
    if (r.flipV) pixels.push("vflip");
    const wAnimated = r.sizeW !== undefined && !isNum(r.sizeW);
    const hAnimated = r.sizeH !== undefined && !isNum(r.sizeH);
    // Set when the box size animates: the overlay (below) re-centers the
    // aspect-preserved clip in its box. Box-size exprs here are in TIMELINE `t`
    // (offset=tin) to match the post-setpts overlay.
    let sizeAnim: { wBox: string; hBox: string } | null = null;
    // The text of the pre-scale below (the picture at its box's LARGEST size): the lean zoom mask asks ffmpeg what size that gives (leanProbe.ts).
    let preScale: string | null = null;
    // The per-frame zoom, appended as the clip's LAST filter (UJ-007): grade, effects, glow and
    // rotate size their state on the first frame they see, so they run at one size before it.
    let zoom: string | null = null;
    // The clip's grade and effects, with the transparent bars of a contained clip that has any of them in their place (below).
    let graded: readonly string[] = r.preAlpha;
    // A contained clip's bars when they go in after its glow's bloom (below), else empty.
    let barsAfterGlow: readonly string[] = [];
    // Set when a contained clip's bars go in before its glow (a custom effect's box): its bloom leaves them out (below).
    let glowOnBars = false;
    // What brings the pictures of a clip's own graph to one size, after all that runs on them there (`sized`).
    let toOneSize: readonly string[] = [];
    // The clear box they are laid on after their zoom instead, when it has to be there (below), else null.
    let clearBox: { w: number; h: number } | null = null;
    // The clip's glow (bloom), or null.
    const glow = parseGlow(r.glow);
    // How far round a pixel the built-in effects read that run on the box, from the `from`th on.
    const reachFrom = (from: number): number =>
      r.preAlpha.reduce(
        (sum, filter, k) => (k >= from && !r.customs.includes(k) ? sum + reachOf(filter) : sum),
        0,
      );
    const opaAnim = r.opacity !== undefined && !isNum(r.opacity) ? r.opacity : null;
    const dimConst = isNum(r.opacity) && r.opacity < 1;
    const rotAnim = r.rotate !== undefined && !isNum(r.rotate) ? r.rotate : null;
    const hasRotate = isNum(r.rotate) || rotAnim !== null;
    // Fade in/out ramps the clip's ALPHA (visual fade) — the video twin of `afade`,
    // the same `fade` field for both media; mirrors the preview's fadeMul.
    const fadeExpr = fadeAlphaExpr(r.tin, r.tout, r.fadeIn, r.fadeOut);
    // Whether the layers below can show through the clip, or beside it once turned: what the alpha stage (below) is for.
    const seeThrough =
      hasRotate || dimConst || opaAnim !== null || cross !== null || fadeExpr !== null;
    if (wAnimated || hAnimated) {
      // Animated size (Ken Burns zoom): scale to the per-frame box PRESERVING
      // the source aspect — cover fills the box (crop overflow), contain fits
      // inside it — then the overlay re-centers the result. Mirrors the preview
      // (scene.ts fitRects). Everything before it runs at the box's LARGEST size,
      // so the zoom only ever shrinks what was rendered and keeps the detail.
      preScale = preScaleText(r.sizeW, r.sizeH, w, h, fit);
      const widest = evenPx(peak(r.sizeW, w));
      const tallest = evenPx(peak(r.sizeH, h));
      pixels.push(preScale);
      // The pictures of a clip's own graph (`sized`) go to the zoom at the size each was scaled to: it takes any. Whatever else runs on them in the
      // main graph is made for one size, the first it sees. Pictures of one shape have one here as they are; those of different shapes get the box:
      // before the zoom, which takes it along (their overflow cut or their bars added), or, where the box changes its shape as it zooms, a clear one
      // of the largest size after it.
      if (
        sized &&
        !sized.sameShape &&
        fit !== "stretch" &&
        (fit === "cover" || !ownAll || seeThrough)
      ) {
        if (!keepsShape(r.sizeW, r.sizeH)) clearBox = { w: widest, h: tallest };
        else if (fit === "cover") toOneSize = [`crop=${widest}:${tallest}`];
        else {
          const reach = Math.max(ZOOM_REACH, reachFrom(ownStack));
          toOneSize = [BARS_BEFORE_CUSTOM, "copy", barsFill(widest, tallest, reach, i)];
        }
      }
      const aspect = toOneSize.length > 0 ? "disable" : fitAspect(fit);
      sizeAnim = {
        wBox: r.sizeW !== undefined ? compileAnim(r.sizeW, "t", r.tin) : String(w),
        hBox: r.sizeH !== undefined ? compileAnim(r.sizeH, "t", r.tin) : String(h),
      };
      zoom = `scale=w='max(2,round((${sizeAnim.wBox})/2)*2)':h='max(2,round((${sizeAnim.hBox})/2)*2)':force_original_aspect_ratio=${aspect}:force_divisible_by=2:eval=frame`;
    } else {
      // Drawn smaller than the canvas (`composite`), a box is its canvas box rounded to even pixels, so its shape is the canvas box's
      // only to the pixel, and the fit rounds to even as well: a picture that fills its box at the canvas fills it drawn small (a
      // 1280x720 clip on Fast's 854x480 is 854 wide, not 853 and a black column at the edge: art-daddy/backlog#609).
      const even = composite ? ":force_divisible_by=2" : "";
      switch (fit) {
        case "stretch":
          pixels.push(`scale=${w}:${h}`);
          break;
        case "cover":
          pixels.push(
            `scale=${w}:${h}:force_original_aspect_ratio=increase${even}`,
            `crop=${w}:${h}`,
          );
          break;
        case "contain": {
          pixels.push(`scale=${w}:${h}:force_original_aspect_ratio=decrease${even}`);
          // art-daddy/backlog#771: the bars are added AFTER the clip's grade, its effects and its glow. Added before, they went through
          // them: ffmpeg gives the pad the format the filter after it takes, and exposure, temperature, tint, vibrance, levels, wheels,
          // curves, denoise and vignette take none with an alpha plane, so `black@0` came out opaque black over the layers below (a
          // chroma key wrote the bars' alpha itself, a blur spread the picture into them, grain its noise), and a glow's bloom took
          // their black in at the picture's edges. A format with alpha first (BARS_FORMAT): a pad right after an RGB grade took the
          // grade's format and its bars stayed opaque (measured on the bundled ffmpeg). The preview grades only the picture too
          // (scene.ts fitRects). A `custom` effect is raw ffmpeg text written against the box WITH its bars (a `crop=300:150` of a
          // 320 x 180 box: on the picture alone, 180 x 180, ffmpeg refuses it and the whole export fails), so the bars go in just
          // before it, and it, the effects after it and the glow see the box as they always did: the built-in effects after it keep
          // the bars' alpha (onTheBox), those that read around each pixel read the picture's edges repeated into the bars, not
          // their black (barsFill), and the glow's bloom leaves the bars out (below). A clip with nothing to run on its
          // picture keeps its graph. The pad before a custom takes every format with alpha the pad does (BARS_BEFORE_CUSTOM),
          // so a custom that ends in a format of its own gets it, a 10-bit one included. `copy` before the pad when a grade,
          // an effect or a bloom runs before it: the pad hands the filter before it a frame with room for the bars, and lifted
          // blacks (colorlevels in a format with alpha), given a frame it may not change in place (fps keeps each frame it
          // passes), wrote that wider frame wrongly: a third of the picture's alpha came out 0 and the frames changed from run
          // to run (measured on the bundled ffmpeg; CI run 50341033359). With `copy` the grade writes a frame of its own, and
          // copy copies it whole into the pad's. A clip that changes its size (`sized`) gets its bars in its own graph, and what is left to run on its
          // picture runs on the box, as from a custom effect on.
          const pad = `pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2:color=black@0${keepsGraph.has(r.inputIdx) ? ":eval=frame" : ""}`;
          const boxFrom = r.customs.length > 0 ? r.customs[0] : null;
          if (sized) {
            const reach = reachFrom(ownStack);
            if (!ownAll)
              toOneSize = [BARS_BEFORE_CUSTOM, "copy", reach > 0 ? barsFill(w, h, reach, i) : pad];
            else if (glow !== null || r.preAlpha.length > 0) toOneSize = [BARS_FORMAT, "copy", pad];
            else toOneSize = [pad];
          } else if (boxFrom === null) {
            if (glow !== null) barsAfterGlow = [BARS_FORMAT, "copy", pad];
            else if (r.preAlpha.length > 0) graded = [...r.preAlpha, BARS_FORMAT, "copy", pad];
            else pixels.push(pad);
          } else {
            glowOnBars = true;
            const onBox = onTheBox(r.preAlpha, r.customs, i, boxFrom);
            const reach = reachFrom(boxFrom);
            const bars = reach > 0 ? barsFill(w, h, reach, i) : pad;
            if (boxFrom > 0)
              graded = [
                ...r.preAlpha.slice(0, boxFrom),
                BARS_BEFORE_CUSTOM,
                "copy",
                bars,
                ...onBox,
              ];
            else {
              pixels.push(BARS_BEFORE_CUSTOM, bars);
              graded = onBox;
            }
          }
          break;
        }
        default:
          assertNever(fit);
      }
    }
    // Glow (soft bloom) is spliced between the texture stage and the alpha stage:
    // brighten highlights, blur, screen-blend back, then a contained clip's bars (art-daddy/backlog#771, above), then apply rotate/opacity.
    // It blooms in YUV (glowFormat).
    // When the bars went in before it (`glowOnBars`), the blur is weighted by the alpha (premultiplied, blurred, divided again), so
    // the bloom is the picture's alone and does not fade at its edges; the screen keeps the clip's alpha, so the bars stay clear.
    // premultiply works only in 4:4:4 with alpha, and lutyuv's 200 and 16 are 8-bit values, so the bloom runs in yuva444p, and a
    // `scale` at each end keeps its format from the clip's chain (filters a split feeds take one format with it).
    /** The lines that bloom `from`, a chain, into [g<i>o]. */
    const bloom = (from: string, { sig, op }: { sig: number; op: number }): string[] => {
      const highlights = `lutyuv=y='if(gt(val,200),val,16)':u=128:v=128`;
      const blur = `gblur=sigma=${(sig * pxScale).toFixed(4)}`;
      return [
        `${from}[g${i}]`,
        `[g${i}]${glowFormat(r.preAlpha)}split=2[g${i}a][g${i}b]`,
        glowOnBars
          ? `[g${i}b]scale,format=pix_fmts=yuva444p,${highlights},premultiply=inplace=1,${blur},unpremultiply=inplace=1,scale[g${i}bl]`
          : `[g${i}b]${highlights},${blur}[g${i}bl]`,
        `[g${i}a][g${i}bl]blend=c0_mode=screen:c0_opacity=${op.toFixed(4)}[g${i}o]`,
      ];
    };
    // Where the box changes its shape as it zooms and something left to run on the pictures remembers or counts them, that runs before the zoom, as in
    // one graph: on each picture stretched to one size, never smaller than one of them, so nothing is lost, then back at its own.
    const restore = clearBox !== null && !ownAll;
    // A picture inside its box fits the largest box. One that fills it is first cut, in the clip's own graph, to what a box of any of its shapes shows
    // of it and round that what runs on it reads; what is left fits the widest and the tallest of those shapes. Past four times as wide as tall, or as
    // tall as wide, it is squeezed.
    let stretched: { w: number; h: number } | null = restore ? clearBox : null;
    let bounds: readonly string[] = [];
    if (stretched && fit === "cover") {
      const { w: widest, h: tallest } = stretched;
      const narrowest = evenPx(trough(r.sizeW, w));
      const shortest = evenPx(trough(r.sizeH, h));
      const reach =
        Math.ceil(reachFrom(ownStack) + (glow ? 3 * glow.sig * pxScale : 0)) + ZOOM_REACH;
      const cut = (side: string, most: string): string =>
        `'${side}-floor(max(${side}-(${most}),0)/4)*4'`;
      bounds = [
        `crop=w=${cut("iw", `ceil(ih*${(widest / shortest).toFixed(6)})+${2 * reach}`)}` +
          `:h=${cut("ih", `ceil(iw*${(tallest / narrowest).toFixed(6)})+${2 * reach}`)}`,
      ];
      const fits = (side: number, other: number, ratio: number): number =>
        2 *
        Math.ceil(
          Math.max(side + 2, Math.min(4 * other, Math.ceil((other + 2) * ratio) + 2 * reach + 4)) /
            2,
        );
      stretched = {
        w: fits(widest, tallest, widest / shortest),
        h: fits(tallest, widest, tallest / narrowest),
      };
    }
    if (sized) {
      const stack = r.preAlpha.slice(0, ownStack);
      const chain = [`[${r.inputIdx}:v]setsar=1`, ...pixels, ...stack].join(",");
      // The format, where nothing is left to run on the picture, is the one the overlay takes: the pad would otherwise paint its bars opaque. Not on
      // pictures that go to their zoom as they are: it changes the format, as in one graph. ffmpeg passes pictures between two graphs in a clock of
      // whole frames where it knows their rate, so times are rounded and the last picture was lost: `strip_fps` keeps the file's own clock.
      const end = [
        ...bounds,
        ...toOneSize,
        ...(ownAll && (zoom === null || toOneSize.length > 0) ? ["format=yuva420p"] : []),
        `tpad=stop_mode=clone:stop=-1,setpts=PTS:strip_fps=1[own${i}]`,
      ].join(",");
      ownGraphs.push(
        ownAll && glow ? [...bloom(chain, glow), `[g${i}o]${end}`].join(";") : `${chain},${end}`,
      );
      const onBars = !ownAll && !restore && fit === "contain" && toOneSize.length > 0;
      graded = onBars ? onTheBox(r.preAlpha, r.customs, i, ownStack) : r.preAlpha.slice(ownStack);
      glowOnBars = onBars;
    } else if (own) {
      ownGraphs.push(
        `[${r.inputIdx}:v]tpad=stop_mode=clone:stop=-1,setpts=PTS:strip_fps=1[own${i}]`,
      );
    }
    if (!fpsFirst) parts.push(...pixels);
    if (inp.loop?.graphAfterFit) {
      if (gradeOnce) parts.push(...graded);
      parts.push(...loopParts);
    }
    // The CFR normalisation (`fpsFilter` above), here unless it already ran first.
    if (!fpsFirst) parts.push(fpsFilter);
    // Centered crossfade: freeze a lead-in at the FRONT (leadIn) so this clip's
    // dissolve starts half the window before the cut, and hold the last frame at
    // the BACK (holdDur) so the outgoing clip persists under the next clip's
    // incoming fade. tpad runs pre-setpts, so scale durations by speed.
    //
    // The back pad gains one output frame on a RETIMED clip. Its retimed stream ends a fraction
    // of a frame before its slot does whenever the source span doesn't divide evenly by the speed
    // (206 source frames at 1.2x fills 171.67 of its 172 frames), and the compositor's black base
    // showed through for that last frame — a black flash at the end of every such clip, in the
    // EXPORT as well as the preview. `enable` still cuts the clip off at its own tout, so the
    // extra frame can only cover a gap, never overrun the next clip. At speed 1 the source and
    // timeline frames are 1:1, so there is no gap to cover and the graph is left untouched.
    const retimed = Math.abs(r.speed - 1) > 1e-6;
    // A still whose animation plays a set number of times (a GIF, APNG or WebP by its own count)
    // ends before its clip does, and the overlay passes an ended clip through: it would vanish. It
    // holds its last frame (stillLoop decides, including a WebP whose count nobody read).
    const playsByOwnCount = inp.isImage && !!inp.loop?.hold;
    const backPad = Math.max(
      r.holdDur + (retimed ? 1 / fps : 0),
      playsByOwnCount ? Math.max(0, r.tout - r.tin) : 0,
    );
    // A window that seeked past this clip's lead-in has no use for it; `shift.k` counts it instead.
    const frontPad = leadIn > 0 && !r.shift;
    if (frontPad || backPad > 0) {
      const opts: string[] = [];
      if (frontPad)
        opts.push("start_mode=clone", `start_duration=${(leadIn * r.speed).toFixed(6)}`);
      if (backPad > 0)
        opts.push("stop_mode=clone", `stop_duration=${(backPad * r.speed).toFixed(6)}`);
      parts.push(`tpad=${opts.join(":")}`);
    }
    // Anchor in whole FRAMES: the clip's own first frame lands exactly on frame round(tin*fps).
    // UJ-026: anchoring at a printed `(tin-leadIn)/TB` let 37/30 print as 36.99999, which
    // setpts truncated to frame 36, so the cut showed the incoming clip's SECOND frame. `C` is
    // the lead-in clones the export's tpad puts in front; a frame window has no tpad and its
    // `shift.k` counts those clones plus the frames its seek skipped, so both reach the same
    // clip-relative frame index (PTS-STARTPTS + K - C) and the same placement.
    const anchor = Math.round(r.tin * fps);
    const clones = leadIn > 0 ? tpadFrames(leadIn * r.speed, fps) : 0;
    const rel = (r.shift ? r.shift.k : 0) - clones;
    const j = `PTS-STARTPTS${rel === 0 ? "" : rel > 0 ? `+${rel}` : `${rel}`}`;
    // A retimed clip shows source frame floor(k*speed) at its frame k, as the preview does. The
    // overlay draws, at frame k, the FIRST source frame stamped k, or else the last one stamped
    // before k (measured). Slow motion stamps frame j with the first frame that shows it,
    // ceil(j/speed). A speed-up stamps it with the frame that shows it, and a frame it skips with
    // the stamp of the one before, so it is never drawn. Truncating j/speed instead ran the clip
    // up to a frame ahead of the preview, so a retimed cut never showed the clip's first frame.
    const sp = r.speed.toFixed(6);
    parts.push(
      Math.abs(r.speed - 1) < 1e-6
        ? `setpts=${j}+${anchor}`
        : r.speed > 1
          ? `setpts=ceil((${j}+1)/${sp}-0.000001)-1+${anchor}`
          : `setpts=ceil((${j})/${sp}-0.000001)+${anchor}`,
    );
    // A look's window: the frames before it go now, then the work up to the box (`windowVideo` above). Its timestamps are
    // project frames here.
    if (windowVideo && win)
      parts.push(
        `trim=start_pts=${Math.max(0, win.frame - prerollSpan(r.preroll, r.speed) - stampGap(r.speed))}`,
        ...(win.marks ? ["showinfo=checksum=0"] : []),
        ...pixels,
      );
    // The zoomed picture laid on a clear box of the largest size (`clearBox`), for what runs after it.
    const lay =
      clearBox && zoom
        ? `split=2[zb${i}][zp${i}];[zb${i}]scale=${clearBox.w}:${clearBox.h}:flags=neighbor,format=yuva420p,lutyuv=a=0[zc${i}];` +
          `[zp${i}]${zoom}[zz${i}];[zc${i}][zz${i}]overlay=x=(W-w)/2:y=(H-h)/2:threads=1`
        : null;
    if (lay !== null) zoom = null;
    if (stretched)
      parts.push(
        `split=2[zs${i}][zr${i}];[zs${i}]scale=${stretched.w}:${stretched.h}:flags=neighbor`,
      );
    else if (lay !== null) parts.push(lay);
    // The pictures a clip's own graph gave of one shape are one size here (above). Held to the first's all the same, so that one the read did not see
    // cannot break what runs after.
    else if (sized?.sameShape && sizeAnim !== null && fit !== "stretch")
      parts.push(
        `split=2[one${i}][first${i}];[first${i}]trim=end_frame=1[onesize${i}];[one${i}][onesize${i}]scale=w=rw:h=rh:flags=neighbor`,
      );
    // Colour grade + ordered effects act on the opaque, scaled clip, before a contained clip's bars (a picture held once already ran them, before its repeat).
    if (!gradeOnce) parts.push(...graded);
    // Alpha-aware transform stage: fit/crop and per-clip opacity precede rotation.
    // The rotated surface retains its corners; only the canvas clips them. format=yuva420p adds the alpha
    // plane only when one of them is present so the no-transform path is unchanged.
    // The frames this clip is drawn on (whole clip, never the partition's slice): the lean windows of fix 2 are the same text in every partition.
    const drawn = framesOf(r.span, fps);
    const alpha: string[] = [];
    let rotationFilter: string | null = null;
    // Pictures cut to their box before the zoom (`toOneSize`) have no overflow left.
    const coverAperture = sizeAnim !== null && fit === "cover" && toOneSize.length === 0;
    if (seeThrough || coverAperture) alpha.push("format=yuva420p");
    if (hasRotate) {
      const aExpr =
        rotAnim !== null
          ? compileAnim(rotAnim, "t", r.tin)
          : isNum(r.rotate)
            ? r.rotate.toFixed(6)
            : "0.000000";
      // `c=black@0`, NOT `c=none`: ffmpeg does not clear the uncovered corners between frames, so
      // with `none` each frame keeps the previous one's pixels there. A constant angle hides it
      // (the uncovered area never moves); an ANIMATED angle smears, and a curve starting at 0
      // exports completely unrotated. Verified on the artifact — corner reads source-white with
      // `none` and background with `black@0`.
      rotationFilter = `rotate=a='(${aExpr})*PI/180':c=black@0:ow='ceil(hypot(iw,ih)/2)*2':oh=ow`;
    }
    if (isNum(r.opacity) && r.opacity < 1)
      alpha.push(`colorchannelmixer=aa=${r.opacity.toFixed(4)}`);
    else if (opaAnim !== null) {
      const curve = compileAnim(opaAnim, "T", r.tin);
      alpha.push(
        `geq=lum='lum(X,Y)':cb='cb(X,Y)':cr='cr(X,Y)':a='alpha(X,Y)*clip((${curve}),0,1)'` +
          (lean ? opacityEnable(lean, leanTally, curve, drawn.first, drawn.end, fps) : ""),
      );
    }
    let crossMask: TransitionMask | null = null;
    if (cross) {
      // The incoming clip's alpha over the CENTERED window [tin-leadIn, tin+leadIn]. `p` is the
      // shared progress 0->1 (clip((T-start)/dur,0,1), start=tin-leadIn) — the SAME curve the preview
      // reads (transitionProgress). crossfade/custom: linear dissolve (the preview does opacity*=tp
      // for both; a `custom` expr is not evaluated here either). wipe-l/r: hard spatial mask (keep the
      // left/right p of the frame, matching the shader's `discard`). whip: soft 0.12 left wipe =
      // smoothstep(x-0.12,x,p). dip: fade in over the SECOND half only (2p-1); the colour flash that
      // covers the first half is a separate full-canvas quad overlaid below.
      const start = (r.tin - leadIn).toFixed(6);
      const p = `clip((T-${start})/${cross.durSec.toFixed(6)},0,1)`;
      let a: string;
      switch (cross.kind) {
        case "wipe-l":
          a = `alpha(X,Y)*lt(X,W*${p})`;
          break;
        case "wipe-r":
          a = `alpha(X,Y)*gt(X,W*(1-${p}))`;
          break;
        case "whip": {
          const t = `clip((${p}-X/W+0.12)/0.12,0,1)`;
          a = `alpha(X,Y)*(${t})*(${t})*(3-2*(${t}))`;
          break;
        }
        case "dip-to-black":
        case "dip-to-white":
          a = `alpha(X,Y)*clip(2*${p}-1,0,1)`;
          break;
        case "crossfade":
        case "custom":
          a = `alpha(X,Y)*${p}`; // linear cross-dissolve (a `custom` expr is not evaluated here)
          break;
        default:
          a = assertNever(cross.kind); // a new TransitionKind must add a branch above (won't compile otherwise)
      }
      // Fix 2 (Phase 3a): this geq only changes the alpha until the transition has finished, so it is windowed (leanWindows.ts). The owner's wipe-right exception (the thin see-through
      // column that 0.27.0 leaves for the rest of the clip becomes the picture) is taken only for a clip whose left edge sits at one fixed canvas column, the shapes of the proof matrix.
      const wipeRightEligible =
        cross.kind !== "wipe-r" ||
        (sizeAnim === null &&
          isNum(r.posX) &&
          isNum(r.posY) &&
          !r.posCenter &&
          !hasRotate &&
          !parseBlend(r.blend) &&
          r.cropExpr === null &&
          !r.flipH &&
          !r.flipV &&
          parseGlow(r.glow) === null);
      alpha.push(
        `geq=lum='lum(X,Y)':cb='cb(X,Y)':cr='cr(X,Y)':a='${a}'` +
          (lean
            ? transitionEnable(
                lean,
                leanTally,
                cross.kind,
                r.tin - leadIn,
                cross.durSec,
                fps,
                wipeRightEligible,
              )
            : ""),
      );
      // art-daddy/backlog#772: the window's factor worked out on one row and merged into the alpha plane (leanTransitions.ts), where the shape is proven.
      crossMask = lean
        ? transitionMask({
            lean,
            stage: alpha,
            path: inp.path,
            toBox: pixels,
            width: w,
            height: h,
            fps,
            first: anchor + rel,
            unproven:
              glowOnBars ||
              Math.abs(r.speed - 1) > 1e-6 ||
              sizeAnim !== null ||
              !preAlphaIsLeanSafe(r.preAlpha) ||
              !r.preAlphaOpaque ||
              (!!inp.loop?.graph && inp.leanStill !== true) ||
              inp.frozenFrame !== undefined ||
              margin > 0 ||
              !!r.shift ||
              (fit === "contain" && r.cropExpr !== null),
          })
        : null;
      if (crossMask) alpha.pop();
    }
    if (fadeExpr !== null)
      // Visual fade: multiply the alpha plane by the fade envelope over [tin, tout].
      alpha.push(
        `geq=lum='lum(X,Y)':cb='cb(X,Y)':cr='cr(X,Y)':a='alpha(X,Y)*(${fadeExpr})'` +
          (lean ? fadeEnable(lean, leanTally, r.tin, r.tout, r.fadeIn, r.fadeOut, fps) : ""),
      );
    let leanMask: { text: string; fits: string } | null = null;
    if (coverAperture) {
      const boxWidth = r.sizeW !== undefined ? compileAnim(r.sizeW, "T", r.tin) : String(w);
      const boxHeight = r.sizeH !== undefined ? compileAnim(r.sizeH, "T", r.tin) : String(h);
      const targetWidth = `max(2,round((${boxWidth})/2)*2)`;
      const targetHeight = `max(2,round((${boxHeight})/2)*2)`;
      // On a clear box the picture is at its zoom's size already.
      const coverScale = clearBox ? "1" : `max((${targetWidth})/W,(${targetHeight})/H)`;
      const apertureWidth = `((${targetWidth})/(${coverScale}))`;
      const apertureHeight = `((${targetHeight})/(${coverScale}))`;
      const aperture =
        `geq=lum='lum(X,Y)':cb='cb(X,Y)':cr='cr(X,Y)':a='alpha(X,Y)*` +
        `gte(X,(W-(${apertureWidth}))/2)*lt(X,(W+(${apertureWidth}))/2)*` +
        `gte(Y,(H-(${apertureHeight}))/2)*lt(Y,(H+(${apertureHeight}))/2)'`;
      // Fix 1 (Phase 3a): the aperture as an exact mask stream merged FIRST into the alpha plane (leanMasks.ts), where the lean path is on and
      // the shape is proven; every other clip keeps today's per-pixel `geq` below, byte for byte.
      if (lean && preScale !== null && !clearBox) {
        const visible = framesOf(r.span, fps);
        const mask = leanZoomMask({
          lean,
          tally: leanTally,
          budget: leanBudget,
          path: inp.path,
          preScale,
          widthExpr: apertureWidth,
          heightExpr: apertureHeight,
          fps,
          from: rng ? Math.max(visible.first, rng.from) : visible.first,
          to: rng ? Math.min(visible.end, rng.to) : visible.end,
          // A turn runs after the alpha stage, on the masked picture (turnAndFit), so it does not keep a clip off the mask. Nor does a glow
          // (art-daddy/backlog#739): its bloom runs before the alpha stage and keeps the picture's size and timestamps. Over grain or a custom effect
          // the alpha can arrive written (`noise` grains it, a custom `tmix` can dim it) and the bloom carries it, which a replaced alpha plane would
          // lose; such a glowing clip's mask merges through a darken blend that keeps it (below, art-daddy/backlog#867). A chroma key or any filter
          // off the allow-list keeps today's `geq`, glow or not.
          unproven:
            dimConst ||
            !preAlphaIsLeanSafe(r.preAlpha) ||
            Math.abs(r.speed - 1) > 1e-6 ||
            r.cropExpr !== null ||
            r.flipH ||
            r.flipV ||
            (!!inp.loop?.graph && inp.leanStill !== true) ||
            inp.frozenFrame !== undefined ||
            margin > 0,
          glow: parseGlow(r.glow) !== null,
        });
        if (mask) leanMask = { text: mask.text, fits: `eq(w,${mask.width})*eq(h,${mask.height})` };
      }
      // The mask was drawn for the size the probe read on the file's first frame; a recording that changes its frame size mid-stream reaches the merge
      // at another size where the export is trimmed past the change (or runs across it, where ffmpeg rebuilds the graph). The merge takes the mask only
      // while the picture has that size (timeline `w`/`h` are the picture link's); at any other size it passes the picture on and today's `geq`, in its
      // place and off while the sizes match, cuts the aperture: the clip's alpha stage is then today's, filter for filter (art-daddy/backlog#965).
      alpha.push(leanMask ? `${aperture}:enable='not(${leanMask.fits})'` : aperture);
    }
    if (rotationFilter && !zoom) alpha.push(rotationFilter);
    if (zoom && !rotationFilter) alpha.push(zoom);
    // A clip that turns AND zooms ends in a branch: rotate turns the picture at its largest size (its output size is fixed when it
    // is configured), then scale shrinks the turned picture, frame by frame, to the diagonal of the picture the zoom makes, which it
    // reads through its `ref` input. Its predecessor, scale2ref, had to pass those reference frames on to a `nullsink`, and with it
    // ffmpeg rendered all of such a clip's frames long before they were shown and held them all, for a held photo before the export's
    // first picture (art-daddy/backlog#276). `0*n`: with a ref input, scale works its size out again only when a reference frame's
    // size differs from its link's, and the zoom moves its link with every size it makes, so without a per-frame variable the turned
    // picture kept its first size (measured on the bundled ffmpeg; rotatedPhotos.smoke.e2e.ts checks the size frame by frame).
    const turnAndFit =
      rotationFilter && zoom
        ? `split=2[rotationSource${i}][fitSource${i}];` +
          `[rotationSource${i}]${rotationFilter}[rotated${i}];[fitSource${i}]${zoom}[fitted${i}];` +
          `[rotated${i}][fitted${i}]scale=w='ceil(hypot(rw,rh)/2)*2+0*n':h=ow:eval=frame[v${i}]`
        : null;
    /** The end of the clip's chain: `filters` after `lead` (a pad label when `fromPad`, else a chain that ends in a filter), then its output [v]. */
    const finish = (lead: string, fromPad: boolean, filters: readonly string[]): string => {
      const steps = turnAndFit ? [...filters, turnAndFit] : filters;
      if (steps.length === 0) return `${lead}${fromPad ? "null" : ""}[v${i}]`;
      return `${lead}${fromPad ? "" : ","}${steps.join(",")}${turnAndFit ? "" : `[v${i}]`}`;
    };
    // The picture the alpha stage takes: the texture stage's chain, or the glow's output pad (`bloom` above).
    let picture = parts.join(",");
    const bloomed = glow !== null && !ownAll;
    if (bloomed) {
      chains.push(...bloom(picture, glow));
      picture = `[g${i}o]`;
    }
    if (stretched) {
      // Back to each picture's own size, then the zoom, onto the box.
      if (!bloomed) {
        chains.push(`${picture}[zx${i}]`);
        picture = `[zx${i}]`;
      }
      picture +=
        `[zr${i}]scale=w='iw*rw/${stretched.w}+0*n':h='ih*rh/${stretched.h}':eval=frame:flags=neighbor,` +
        lay;
    }
    if (leanMask) {
      // The picture, then its mask stream, merged at the very START of the alpha stage: alphamerge replaces the alpha plane, so anything that touches alpha
      // (opacity, crossfade, fade) must come after it, where it multiplies the aperture exactly as it multiplied the geq's 0 or 1. A turn comes after them all.
      // No bars on this path: the mask is a zooming cover box's (`coverAperture`) and the bars a contained box's that does not zoom, so `barsAfterGlow` is
      // empty here and a glow's bloom is the plain one.
      // Under a glow the bloom carries an alpha a filter before it may have written (grain, custom text: `preAlphaOpaque` false), which a replaced plane would
      // lose: the mask merges into a copy, and a darken blend keeps the lower alpha of the two, the carried one inside the aperture (the mask is 255 there) and
      // 0 outside, the geq's alpha(X,Y) times 0 or 1; its other planes copy the picture's (normal at opacity 1). Before the mask's first frame alphamerge
      // passes the picture on, and the lower of two equal planes is that plane (art-daddy/backlog#867; glowZoom.smoke.e2e.ts renders it against the geq).
      // The mask reaches the merge at the picture's size, whatever the picture's size turns out to be (alphamerge fails its whole export on two sizes): a
      // `scale` reads that size from the picture's first frame (one frame, so it never waits for the picture to reach the mask's first frame, which in a
      // streamed part comes later) and, at the size the mask was drawn for, passes each mask frame on as it is. At any other size the merge and the darken
      // pass the picture on and the aperture `geq` cuts it (above; art-daddy/backlog#965).
      const carry = bloomed && !r.preAlphaOpaque;
      chains.push(
        carry
          ? `${picture}${alpha[0]},split=3[leanpic${i}][leankeep${i}][leanref${i}]`
          : `${picture}${bloomed ? "" : ","}${alpha[0]},split=2[leanpic${i}][leanref${i}]`,
      );
      chains.push(`${leanMask.text}[leanmask${i}]`);
      chains.push(`[leanref${i}]trim=end_frame=1[leansize${i}]`);
      chains.push(`[leanmask${i}][leansize${i}]scale=w=rw:h=rh[leanfit${i}]`);
      const merge = `[leanpic${i}][leanfit${i}]alphamerge=enable='${leanMask.fits}'`;
      if (carry) {
        chains.push(`${merge}[leanmasked${i}]`);
        chains.push(
          finish(`[leankeep${i}][leanmasked${i}]blend=c3_mode=darken`, false, alpha.slice(1)),
        );
      } else chains.push(finish(merge, false, alpha.slice(1)));
    } else if (crossMask) {
      // The transition's mask in its `geq`'s place, after the bars a glow left for last (their alpha is 0, and the darken merge keeps it 0).
      chains.push(
        `${picture}${bloomed ? "" : ","}${[...barsAfterGlow, alpha[0]].join(",")}[xfpic${i}]`,
      );
      chains.push(`${crossMask.mask}[xfmask${i}]`);
      chains.push(finish(`[xfpic${i}][xfmask${i}]${crossMask.merge}`, false, alpha.slice(1)));
    } else {
      chains.push(finish(picture, bloomed && !stretched, [...barsAfterGlow, ...alpha]));
    }
    // Overlay position is integer-only in ffmpeg; round the animated expression
    // (and the WebGL box) so both snap to the same pixel. When the box size
    // animates, the clip was scaled aspect-preserving (so it over/undersizes the
    // box); offset by half the box↔clip delta to keep it centered in the box.
    const posXexpr = isNum(r.posX) ? r.posX.toFixed(6) : compileAnim(r.posX, "t", r.tin);
    const posYexpr = isNum(r.posY) ? r.posY.toFixed(6) : compileAnim(r.posY, "t", r.tin);
    const ovX = r.posCenter
      ? `'round((${posXexpr})-overlay_w/2)'`
      : sizeAnim || rotationFilter
        ? `'round((${posXexpr})+((${sizeAnim?.wBox ?? w})-overlay_w)/2)'`
        : isNum(r.posX)
          ? String(Math.round(r.posX))
          : `'round(${compileAnim(r.posX, "t", r.tin)})'`;
    const ovY = r.posCenter
      ? `'round((${posYexpr})-overlay_h/2)'`
      : sizeAnim || rotationFilter
        ? `'round((${posYexpr})+((${sizeAnim?.hBox ?? h})-overlay_h)/2)'`
        : isNum(r.posY)
          ? String(Math.round(r.posY))
          : `'round(${compileAnim(r.posY, "t", r.tin)})'`;
    // On canvas exactly on the frames the preview draws it (UJ-026).
    const { first, end } = framesOf(r.span, fps);
    const enable = frameGate(first, end, fps);
    // Dip-to-colour: a full-canvas colour flash BETWEEN the outgoing clip (already in `last`) and
    // this incoming clip. Its alpha ramps clip(2p,0,1) — opaque by the midpoint — enable-gated to the
    // transition window so it vanishes after (the preview draws the same solid quad at z=track; a
    // higher-z clip, overlaid later here too, still paints over it). No xfade.
    const dipped = cross && (cross.kind === "dip-to-black" || cross.kind === "dip-to-white");
    const dipRGB = cross?.kind === "dip-to-white" ? "255" : "0";
    const dipStart = (r.tin - leadIn).toFixed(6);
    // The preview draws the colour on both ends of its window, tin-leadIn and tin+leadIn, and
    // only while this clip is on canvas (it is one of the clip's layers there).
    const gateFirst = Math.max(first, Math.ceil((r.tin - leadIn) * fps - 1e-6));
    const gateEnd = Math.min(end, Math.floor((r.tin + leadIn) * fps + 1e-6) + 1);
    // Fix 2 (Phase 3a): the colour layer only has to exist for the frames the overlay's gate opens (plus one on each side), not for the whole timeline.
    const dip: DipLayerPlan | null = !dipped
      ? null
      : lean
        ? dipLayerPlan(
            lean,
            leanTally,
            gateFirst,
            gateEnd,
            rng ? { from: rng.from, to: rng.to } : null,
            Math.ceil(duration * fps),
          )
        : { kind: "keep" };
    const blendMode = parseBlend(r.blend);
    /** The lines that draw this layer (`input`) over the picture `below`, labelled with `suffix`, its colour layers made by `src`. */
    const draw = (
      below: string,
      input: string,
      suffix: string,
      src: (spec: string) => string,
    ): { lines: string[]; out: string } => {
      const lines: string[] = [];
      let under = below;
      if (cross && dip && dip.kind !== "skip") {
        const source =
          dip.kind === "layer"
            ? `color=c=black:s=${cw}x${ch}:r=${fps}:d=${((dip.to - dip.from - 0.5) / fps).toFixed(6)},setpts=PTS+${dip.from}`
            : src("c=black");
        const layer =
          `${source},format=rgba,` +
          `geq=r='${dipRGB}':g='${dipRGB}':b='${dipRGB}':a='255*clip(2*(T-${dipStart})/${cross.durSec.toFixed(6)},0,1)'[dip${i}${suffix}]`;
        // art-daddy/backlog#772: the short layer's ramp on one row (leanTransitions.ts).
        lines.push(...((dip.kind === "layer" && dipColourLayer(lean, layer)) || [layer]));
        const dipGate = frameGate(gateFirst, gateEnd, fps);
        lines.push(
          `[${under}][dip${i}${suffix}]overlay=x=0:y=0:enable='${dipGate}':eof_action=pass[dipov${i}${suffix}]`,
        );
        under = `dipov${i}${suffix}`;
      }
      if (blendMode) {
        // Blend the clip onto the accumulated result using its own alpha as a mask.
        const p = `bl${i}${suffix}`;
        lines.push(`[${under}]split=2[${p}ca][${p}cb]`);
        lines.push(`${src("c=black@0")},format=rgba[${p}ct]`);
        // One thread: overlaying onto this transparent canvas races between slice threads when the
        // clip is semi-transparent, so two exports of one project differed in 89 of 90 frames.
        lines.push(
          `[${p}ct][${input}]overlay=x=${ovX}:y=${ovY}:enable='${enable}':shortest=0:eof_action=pass:threads=1[${p}top]`,
        );
        lines.push(`[${p}top]split=2[${p}ta][${p}tb]`);
        lines.push(`[${p}ca]format=rgba[${p}caf]`);
        lines.push(`[${p}caf][${p}ta]blend=all_mode=${blendMode}:shortest=1[${p}blr]`);
        lines.push(`[${p}tb]alphaextract[${p}bal]`);
        lines.push(`[${p}blr][${p}bal]alphamerge[${p}brg]`);
        lines.push(`[${p}cb][${p}brg]overlay=x=0:y=0:eof_action=pass[ov${i}${suffix}]`);
      } else {
        lines.push(
          `[${under}][${input}]overlay=x=${ovX}:y=${ovY}:enable='${enable}':eof_action=pass[ov${i}${suffix}]`,
        );
      }
      return { lines, out: `ov${i}${suffix}` };
    };
    if (joined) drawLayer[i] = draw;
    else {
      const drawn = draw(last, `v${i}`, "", colorSrc);
      chains.push(...drawn.lines);
      last = drawn.out;
    }
  });
  if (joined) {
    last = joinSpansInGraph({
      spans: joined.spans,
      vrecs,
      bands: captionBands.map((band, index) => {
        const name = `${filePrefix}cap_band${index}.ass`;
        // The script's coordinates are the canvas's, as for the bands drawn one after another (`emitBandsBelow`).
        assFiles.push({ name, content: buildBandAss(band.specs, canvasSize) });
        return { ord: band.ord, name, covers: bandCovers(band.specs, joined.window, fps) };
      }),
      drawLayer,
      chains,
      canvas: { w: cw, h: ch },
      fps,
    });
    if (askFirst?.some(Boolean)) chains.push(...firstPictureLines(askFirst));
  } else {
    // Any remaining caption bands sit ABOVE all video (highest z) — composite them on top.
    emitBandsBelow(Infinity);
    if (rng && pass !== "audio") {
      chains.push(`[${last}]setpts=PTS-STARTPTS[span]`);
      last = "span";
    }
  }
  // The sources fix 4 would like to know about (whether each decodes without see-through areas): the async boundary reads them with the app's
  // one reader of that (`opaqueSources`, sourceFacts.ts) after the lean paths' own probe, so a slow read never keeps a picture's zoom from its answer.
  if (lean?.spanAsks)
    for (const path of joining?.ask ?? [])
      if (!lean.spanAsks.includes(path)) lean.spanAsks.push(path);

  let aout: string | null = composed?.audio ? "acomposed" : null;
  if (composed?.audio) chains.push(composedSound(composed.audioInput ?? 0));
  if (arecs.length) {
    const DECLICK_SEC = 0.005; // 5ms edge micro-fade: declick hard cuts (pops)
    const MIX_FORMAT = "aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo";
    arecs.forEach((r, i) => {
      const filt = ["aresample=48000:async=1:first_pts=0", "asetpts=PTS-STARTPTS", MIX_FORMAT];
      let audioInput = `[${r.inputIdx}:a]`;
      // Loop fill: resample to a known rate so aloop's sample-count `size` is
      // exact, repeat the trimmed source forever, then cut to the clip's slot.
      // tempo is 1 for loop clips, so nothing else retimes it.
      if (r.loop) {
        const SR = 48000;
        filt.push(`aresample=${SR}`, `aloop=loop=-1:size=${Math.round(r.srcSpan * SR)}`);
        // A loop clip fills its slot by REPETITION, so speed can't ride the srcSpan/tlSpan
        // ratio (`tempo` is forced to 1 for loops). Apply the clip's speed as a pitch-
        // preserving atempo to the repeated stream BEFORE trimming to the slot, so the loop
        // plays at the requested speed and still fills tlSpan — matching preview (which loops
        // at playbackRate=speed). loopSpeed=1 -> atempoChain returns [] (unchanged).
        for (const f of atempoChain(r.loopSpeed)) filt.push(`atempo=${f.toFixed(6)}`);
        filt.push(`atrim=duration=${r.tlSpan.toFixed(6)}`, "asetpts=PTS-STARTPTS");
      }
      for (const f of atempoChain(r.tempo)) filt.push(`atempo=${f.toFixed(6)}`);
      const delayMs = Math.round(r.tin * 1000);
      // `volume` sits AFTER adelay, so `t` here is TIMELINE seconds and r.tin makes it
      // clip-relative — the same offset the visual opacity/rotate expressions use.
      // eval=frame is required: without it ffmpeg evaluates the expression once.
      const vol = isNum(r.volume)
        ? r.volume.toFixed(4)
        : `'${compileAnim(r.volume, "t", r.tin)}':eval=frame`;
      if (delayMs > 30_000) {
        chains.push(`${audioInput}${filt.join(",")}[adelay_source${i}]`);
        chains.push(
          `anullsrc=r=48000:cl=stereo:n=2048:d=${(delayMs / 1000).toFixed(3)},${MIX_FORMAT}[adelay_silence${i}]`,
        );
        audioInput = `[adelay_silence${i}][adelay_source${i}]`;
        filt.splice(0, filt.length, "concat=n=2:v=0:a=1", "asettb=1/48000", "asetpts=N/SR/TB");
      } else filt.push(`adelay=${delayMs}|${delayMs}`);
      filt.push(`volume=${vol}`);
      for (const f of audioEffectFilters(r.audioEffects)) filt.push(f);
      // A hard cut lands mid-waveform and pops (esp. after remove_silence's many
      // cuts); ramp a few ms at head + tail. A longer user fade supersedes it.
      const declick = Math.min(DECLICK_SEC, r.tlSpan / 2);
      const fin = Math.max(r.fadeIn, declick);
      const fout = Math.max(r.fadeOut, declick);
      if (fin > 0) filt.push(`afade=t=in:st=${r.tin.toFixed(6)}:d=${fin.toFixed(6)}`);
      if (fout > 0)
        filt.push(`afade=t=out:st=${(r.tin + r.tlSpan - fout).toFixed(6)}:d=${fout.toFixed(6)}`);
      chains.push(`${audioInput}${filt.join(",")}[a${i}]`);
    });
    // Sidechain ducking. `duck` was accepted, persisted, clamped and PREVIEWED, and the exporter
    // emitted `duck not rendered (scoped)` — so the agent truthfully reported a mix the delivered
    // file did not contain (measured once: score -13.7 LUFS against a -21.3 LUFS voiceover, the
    // narration buried). The key is the whole named TRACK, which is what `against` means.
    const mixLabels = arecs.map((_, i) => `a${i}`);
    const duckers = arecs.map((r, i) => ({ r, i })).filter(({ r }) => r.duck && r.duck.against);
    if (duckers.length) {
      const SC_FMT = MIX_FORMAT;
      /** Indices whose stream is the key for `against` — never the ducked clip itself. */
      const keysFor = (against: string, self: number): number[] =>
        arecs.map((_, j) => j).filter((j) => j !== self && arecs[j].trackId === against);
      // A stream used as a key is ALSO still in the mix, so it has to be split: an ffmpeg pad may
      // be consumed exactly once.
      const keyUses = new Map<number, number>();
      for (const { r, i } of duckers)
        for (const j of keysFor(String(r.duck!.against), i))
          keyUses.set(j, (keyUses.get(j) ?? 0) + 1);
      const keyTaps = new Map<number, string[]>();
      for (const [j, uses] of keyUses) {
        const outs = [`k${j}m`, ...Array.from({ length: uses }, (_, n) => `k${j}s${n}`)];
        chains.push(`[a${j}]asplit=${outs.length}${outs.map((o) => `[${o}]`).join("")}`);
        mixLabels[j] = outs[0]; // the mix now reads the split's first tap
        keyTaps.set(j, outs.slice(1));
      }
      const taken = new Map<number, number>();
      for (const { r, i } of duckers) {
        const against = String(r.duck!.against);
        const keys = keysFor(against, i).map((j) => {
          const n = taken.get(j) ?? 0;
          taken.set(j, n + 1);
          return keyTaps.get(j)![n];
        });
        // Nothing to duck under: leave the clip alone and SAY so, rather than silently emitting a
        // graph that does nothing.
        if (!keys.length) {
          warnings.push(
            `audio clip on track '${r.trackId}': duck against '${against}' had no audio to key off, so it was not applied`,
          );
          continue;
        }
        let key = keys[0];
        if (keys.length > 1) {
          key = `dk${i}`;
          chains.push(
            `${keys.map((k) => `[${k}]`).join("")}amix=inputs=${keys.length}:normalize=0[${key}]`,
          );
        }
        const ratio = Math.max(1, Number(r.duck!.ratio ?? 8));
        const threshold = Math.min(1, Math.max(0.001, Number(r.duck!.threshold ?? 0.03)));
        // sidechaincompress refuses mismatched inputs, and each chain above ends in whatever the
        // source happened to be — so normalise BOTH sides rather than hoping they agree. It also
        // ends when its KEY ends, which cut the music at the last voice clip; a padded key is silence.
        // And it drops what it still holds of its MAIN when the main ends before the key catches up,
        // by an amount thread timing decides (3 of 20 exports of one timeline lost 2832 samples,
        // 2026-10-07): the padded main moves that loss into silence, and the trim restores its end.
        const end = (r.tin + r.tlSpan).toFixed(6);
        chains.push(
          `[${mixLabels[i]}]${SC_FMT},apad=pad_dur=1[dm${i}]`,
          `[${key}]${SC_FMT},apad[dk${i}f]`,
        );
        chains.push(
          `[dm${i}][dk${i}f]sidechaincompress=threshold=${threshold}:ratio=${ratio}:attack=20:release=250:level_sc=1,atrim=end=${end}[d${i}]`,
        );
        mixLabels[i] = `d${i}`;
      }
    }
    if (mixLabels.length === 1) {
      aout = mixLabels[0];
    } else {
      chains.push(
        `${mixLabels.map((l) => `[${l}]`).join("")}amix=inputs=${mixLabels.length}:normalize=0[amix]`,
      );
      aout = "amix";
    }
    chains.push(`[${aout}]aresample=48000[amix_rate]`);
    aout = "amix_rate";
    // Every sound is mixed from its own start, so the span's samples are the whole mix's there.
    if (rng) {
      chains.push(
        `[${aout}]atrim=start=${rng.a.toFixed(6)}:end=${rng.b.toFixed(6)},asetpts=PTS-STARTPTS[aspan]`,
      );
      aout = "aspan";
    }
  }

  if (pass === "audio") {
    if (!aout) throw new Error("audio producer has no admitted audio mix");
    const filterComplex = chains.join(";");
    cmd.push(
      "-filter_complex",
      filterComplex,
      "-map",
      `[${aout}]`,
      "-vn",
      "-c:a",
      "pcm_f64le",
      "-ar",
      "48000",
      "-t",
      outDuration.toFixed(6),
      "-f",
      "nut",
      outPath,
    );
    return {
      args: cmd,
      dependencies: [...new Set(inputs.map((input) => input.path))],
      filterComplex,
      duration: outDuration,
      warnings,
      assFiles,
      fonts: [],
      sources: inputs.map((input) => ({ clipId: input.clipId, path: input.path })),
    };
  }

  // A single command drawn as the streamed engine draws (the graphics chip's one pass above 1440p, `planRenderCommand`) delivers the
  // streamed engine's picture. Its producer ends where this chain does, at the canvas size in standard range, and writes a lossless FFV1
  // intermediate that keeps none of the picture's colour tags; its final reads that, scales it to the delivery size and brands it. So the
  // composite is put in standard range at the canvas size and its tags are dropped as the intermediate drops them (its range is tagged
  // standard, which the final's conversion of the untagged intermediate to standard range gives it without changing a pixel, so the chain
  // below does not convert the canvas a second time): the delivery scale, the watermark and the end card are then converted as the final
  // converts them, and the file is tagged as the streamed engine's. (A 4K clip
  // tagged BT.709 gave another watermark and end card on every frame; a full-range photo scaled before its range was converted gave other
  // pixels.) The producers (a part's prefix), the final (composed) and a look at one frame are left as they are. A segment of a long export
  // (ExportOptions `segmentPart`, exportSegments.ts) is one part drawn as its producer draws it and finished as the final finishes it, under its
  // own prefix, so it takes the same step. A whole export drawn at its delivered size takes it too where the same export at the canvas's size is
  // past one pass and so is drawn so (art-daddy/backlog#609: without it a 4K BT.709 clip drawn at 1080p kept its tags, and its end card came out
  // about 1.5 levels of luma from the canvas's).
  if (
    !composed &&
    !win &&
    (filePrefix === "" || options.segmentPart === true) &&
    (options.engine === "partition-pipes-v1" ||
      (composite !== null && pastOnePassAtCanvas(raw, options, canvasSize)))
  ) {
    chains.push(
      `[${last}]scale=out_range=tv,format=yuv420p,setparams=range=tv:colorspace=unknown:color_primaries=unknown:color_trc=unknown:chroma_location=unspecified[intermediate]`,
    );
    last = "intermediate";
  }
  // Delivery size is applied once, at the END of the composite — as a chain inside the graph,
  // NOT as `-vf`. ffmpeg refuses to attach a simple filtergraph to a stream fed from a complex
  // one ("Simple and complex filtering cannot be used together"), so `-vf` here killed the whole
  // render with EINVAL before encoding a frame, while the args string looked perfectly sensible.
  const size = win ? null : outputSize(cw, ch, options.resolution);
  if (size) {
    chains.push(`[${last}]scale=${size.w}:${size.h}:flags=lanczos[scaled]`);
    last = "scaled";
  }
  // Standard (TV) range for every picture the graph delivers. A JPEG or Motion-JPEG clip is
  // full range, and ffmpeg carried that onto the WHOLE export (white 255, black 0, tagged pc),
  // which a player that ignores the tag shows with crushed blacks and clipped whites.
  chains.push(`[${last}]scale=out_range=tv,format=yuv420p[tv]`);
  last = "tv";

  // Branding rides at the very end, on the DELIVERY-sized picture: the watermark asset is a
  // full frame with the bug already inset, so it scales to the output size and composites at
  // 0:0, and the end card is concatenated after it rather than under it.
  const outFps = outputFps(fps, options.fps);
  const ow = size ? size.w : cw;
  const oh = size ? size.h : ch;
  let totalDuration = outDuration;
  let brandedFrames: number | undefined;
  if (brand?.watermark) {
    // A paid plan's mark is the same full-frame asset drawn smaller, placed so its bug keeps the full mark's corner (art-daddy/backlog#12);
    // without a size it is drawn full size at 0:0, as it always was.
    const small = markPlacement(ow, oh, brand.watermarkSize);
    // Keep the TV-range delivery picture out of an RGB round-trip outside the mark. Made once, its one frame is repeated with the tail a held
    // picture uses (leanStills.ts) and cut where the read for every frame stops: the same frames, the same clock.
    chains.push(
      `[${wmIdx}:v]scale=${small ? `${small.w}:${small.h}` : `${ow}:${oh}`}:out_range=tv,format=yuva420p${markRepeat ? `,${markRepeat.graph},trim=duration=${markLength}` : ""}[wm]`,
    );
    // `eof_action=pass`: the video alone says where the branded picture ends. With the overlay's default (`repeat`) the mark kept a say in the
    // sync, so the input that ended LAST set the end, and when that was the mark the end card's `fps` dropped the video's last frame and the
    // card began a frame early (in every such run ffmpeg's framesync logged "Sync level 1": the video had ended first). Which input ended last
    // came down to timing, so the file changed from run to run; the four-thread read made the mark end last almost every time
    // (art-daddy/backlog#484).
    chains.push(
      `[${last}][wm]overlay=${small ? `${small.x}:${small.y}` : "0:0"}:format=yuv420:eof_action=pass[branded]`,
    );
    last = "branded";
  }
  if (brand?.endcard) {
    // concat refuses inputs that disagree on size, pixel format or SAR, and drifts on
    // timestamps when they disagree on rate — so BOTH branches are normalised, not just the
    // card. Doing it only to the card is the version of this that works on one project and
    // fails on the next.
    chains.push(
      `[${last}]${durationCapped ? `trim=duration=${outDuration.toFixed(6)},` : ""}fps=${outFps},format=yuv420p,setsar=1,setpts=PTS-STARTPTS[mainv]`,
    );
    chains.push(
      `[${ecIdx}:v]scale=${ow}:${oh}:flags=lanczos,fps=${outFps},format=yuv420p,setsar=1,setpts=PTS-STARTPTS[ecv]`,
    );
    brandedFrames = brandedFrameCount(outDuration, brand.endcardDuration, outFps);
    totalDuration = brandedFrames / outFps;
    chains.push(`[mainv][ecv]concat=n=2:v=1:a=0[brandjoined]`);
    chains.push(
      `[brandjoined]tpad=stop_mode=clone:stop=1,trim=end_frame=${brandedFrames},setpts=N/(${outFps}*TB)[outv]`,
    );
    last = "outv";
    // The card carries no audio; pad silence to the same frame-aligned video endpoint.
    if (aout) {
      chains.push(soundThroughEndCard(aout, durationCapped ? outDuration : null, totalDuration));
      aout = "abrand";
    }
  }

  if (win) {
    // The look's own finishing (scale, grid, label) applies to the composited frame, from t=0.
    chains.push(`[${last}]setpts=PTS-STARTPTS${window?.post ? `,${window.post}` : ""}[frame]`);
    last = "frame";
    for (const f of window?.postAss ?? []) assFiles.push(f);
    for (const f of window?.postFonts ?? []) usedFontFiles.add(f);
  }

  const filterComplex = chains.join(";");
  const dependencies = [
    ...new Set([
      ...inputs.map((input) => input.path),
      ...plan.clips.flatMap((planned) => {
        const lut = planned.clipRef.color?.lut;
        return typeof lut === "string" && lut.trim() ? [lut.trim()] : [];
      }),
      ...(!win && brand?.watermark ? [brand.watermark] : []),
      ...(!win && brand?.endcard ? [brand.endcard] : []),
    ]),
  ];
  cmd.push(
    ...[filterComplex, ...ownGraphs].flatMap((graph) => ["-filter_complex", graph]),
    "-map",
    `[${last}]`,
  );
  if (win) {
    cmd.push("-frames:v", "1", "-an", ...(window?.outputArgs ?? []), outPath);
    return {
      args: cmd,
      dependencies,
      filterComplex,
      duration: 1 / fps,
      warnings,
      assFiles,
      fonts: [...usedFontFiles],
      stillImages: [...new Set(inputs.filter((i) => i.isImage).map((i) => i.path))],
      audioMustSpanVideo: false,
      audioExpected: false,
      output: { width: cw, height: ch, fps },
      frame: true,
      contractVersion: RENDER_CONTRACT_VERSION,
      sources: inputs.map((i) => ({ clipId: i.clipId, path: i.path })),
    };
  }
  if (aout) cmd.push("-map", `[${aout}]`);
  cmd.push(
    "-c:v",
    chip ? chip.codec : "libx264",
    "-pix_fmt",
    chip ? chip.pixFmt : "yuv420p",
    "-r",
    String(outFps),
  );
  if (options.engine === "partition-pipes-v1") {
    // The final x264's threads are the policy's (at the normal setting four up to DCI 4K; above it, built frugal or on the threads before, and
    // at the faster setting, the count before: one up to 1080p, two above and one above 4096x4096, art-daddy/backlog#599), whatever the rung: the
    // streamed engine has only the normal rung (`ladderOf`), and its gentler command is its frugal build (art-daddy/backlog#596). A segment of a
    // long export (ExportOptions `segmentPart`) encodes its frames as the final encodes them, on the final's threads (art-daddy/backlog#606). A
    // producer (not composed) encodes its part's lossless intermediate, whose threads `sliceIntermediate` sets.
    if (!chip)
      cmd.push(
        "-threads:v",
        String(
          composed || options.segmentPart === true
            ? finalEncoderPolicy({ width: ow, height: oh }, options.engine, options.mode, {
                faster: options.faster,
                frugal: onThreadsBefore(options),
              }).threads
            : 1,
        ),
      );
  } else if (rungOf(options.rung) > 0 && !chip)
    // x264's own thread count follows the processor count; a gentler rung gives it two. The graphics
    // encoder has no such count to give.
    cmd.push("-threads:v", String(RUNG_THREAD_CAPS[rungOf(options.rung)].encoder));
  if (chip) cmd.push(...chip.rate);
  else {
    // The faster processor setting (exportEncoder.ts) is x264's own `veryfast`; an explicit preset (a frame source
    // nobody watches) is that caller's.
    const preset = options.faster ? "veryfast" : options.preset;
    if (preset) cmd.push("-preset", preset);
    const crf = crfFor(options.quality);
    if (crf !== null) cmd.push("-crf", String(crf));
    // A streamed final above LARGE_PICTURE_PIXELS (exportOptions.ts says why) looks at most LARGE_PICTURE_LOOKAHEAD frames ahead, and so does the
    // one command that draws such an export as the streamed engine draws it (planRenderCommand's one pass), and a segment, which encodes as
    // the final does: the same encoder, the same file.
    if (
      (composed || options.segmentPart === true || (!win && filePrefix === "")) &&
      options.engine === "partition-pipes-v1" &&
      ow * oh > LARGE_PICTURE_PIXELS &&
      (X264_PRESET_LOOKAHEAD[preset ?? "medium"] ?? Infinity) > LARGE_PICTURE_LOOKAHEAD
    )
      cmd.push("-rc-lookahead", String(LARGE_PICTURE_LOOKAHEAD));
  }
  if (aout) cmd.push("-c:a", "aac");
  else cmd.push("-an");
  if (brandedFrames !== undefined)
    cmd.push("-frames:v", String(brandedFrames), "-t", totalDuration.toFixed(9));
  else cmd.push("-t", Math.min(outDuration, options.maxDurationSec ?? Infinity).toFixed(6));
  // An export's staging name carries no extension for ffmpeg to pick the container from.
  if (!/\.mp4$/i.test(outPath)) cmd.push("-f", "mp4");
  cmd.push(outPath);
  return {
    args: cmd,
    dependencies,
    filterComplex,
    duration: totalDuration,
    warnings,
    assFiles,
    fonts: [...usedFontFiles],
    stillImages: [...new Set(inputs.filter((i) => i.isImage).map((i) => i.path))],
    // Only an export with an end card pads its audio (through the card).
    audioMustSpanVideo: !!brand?.endcard && aout !== null,
    audioExpected: aout !== null,
    output: { width: ow, height: oh, fps: outFps },
    frame: false,
    contractVersion: RENDER_CONTRACT_VERSION,
    sources: inputs.map((i) => ({ clipId: i.clipId, path: i.path })),
    ...(lean
      ? { lean: joined ? { ...leanTally.record(), joined: true as const } : leanTally.record() }
      : {}),
  };
}

/** The frames a caption band may show text on, for fix 4 (joinSpans.ts): each caption's own time, two frames wider on each side than the
 *  hundredths of a second its Dialogue is written in can move it (assCaption.ts `assTime`); a caption with raw ASS of its own covers the whole
 *  command, because its text is the author's own. */
function bandCovers(
  specs: readonly CaptionSpec[],
  window: { from: number; to: number },
  fps: number,
): SpanCover[] {
  return specs.map((spec) =>
    spec.rawAss.trim()
      ? { first: window.from, end: window.to }
      : {
          first: Math.floor(spec.startSec * fps) - 2,
          end: Math.ceil(Math.max(spec.startSec, spec.endSec) * fps) + 2,
        },
  );
}

/** Fix 4 (joinSpans.ts, art-daddy/backlog#474): the spans of one command's frames (`window`) that can be a layer's own picture, or null: the
 *  command draws every frame over the black picture as before. A layer may stand alone only when what the overlay would draw is exactly its
 *  own picture: nothing about it is drawn over the picture below (no transition, fade, crop, opacity, blend, glow, rotation or animation),
 *  it has no grade and no effect, its box is the whole canvas, it runs at its source's own pace (so its stream holds one frame for every
 *  frame of the export and cutting the stream at a frame cuts the picture there), and ffmpeg said its source decodes without see-through
 *  areas (`lean.opaque`, read by `opaqueSources`). A grade or an effect can change what the overlay reads without the picture showing it
 *  anywhere else: the see-through bars a contain fit pads the picture with (a lift or a blur paints them, the overlay showed black there),
 *  the see-through plane itself (grain roughens it everywhere), or the formats ffmpeg picks inside the chain (a chain ending in a filter
 *  that cannot carry that plane, such as a denoise, ran its last filters in 4:4:4 before the overlay). `ask` lists the sources nobody has
 *  read yet that would make a span by themselves (the caller asks about them, the async boundary answers and builds again); they are drawn
 *  in this build. Read from the same records the overlays are drawn from, never from a second copy of the rule. */
function joinPlan(args: {
  lean: LeanOptions;
  window: { from: number; to: number };
  vrecs: readonly VRec[];
  inputs: readonly Input[];
  bands: readonly { specs: CaptionSpec[] }[];
  canvas: { w: number; h: number };
  fps: number;
}): {
  joined: { spans: JoinedSpan[]; window: { from: number; to: number } } | null;
  ask: string[];
} {
  const { lean, window, vrecs, inputs, canvas, fps } = args;
  const fits = (r: VRec): boolean => {
    const input = inputs[r.inputIdx];
    return (
      r.transition === null &&
      !(r.fadeIn > 0) &&
      !(r.fadeOut > 0) &&
      r.cropExpr === null &&
      (r.opacity == null || (isNum(r.opacity) && r.opacity >= 1)) &&
      r.rotate == null &&
      parseBlend(r.blend) === null &&
      parseGlow(r.glow) === null &&
      r.preAlpha.length === 0 &&
      Math.abs(r.speed - 1) < 1e-6 &&
      isNum(r.posX) &&
      isNum(r.posY) &&
      isNum(r.sizeW) &&
      isNum(r.sizeH) &&
      !r.posCenter &&
      r.box.x === 0 &&
      r.box.y === 0 &&
      r.box.w === canvas.w &&
      r.box.h === canvas.h &&
      r.shift === null &&
      input.marginS === undefined &&
      input.seekArg === undefined &&
      input.lengthArg === undefined &&
      input.frozenFrame === undefined
    );
  };
  const opaque = (path: string): boolean | null => lean.opaque?.get(path) ?? null;
  const covers = args.bands.flatMap((band) => bandCovers(band.specs, window, fps));
  const fitting = vrecs.map(fits);
  const known = vrecs.map((r) => opaque(inputs[r.inputIdx].path));
  const layers = (alone: (index: number) => boolean) =>
    vrecs.map((r, index) => ({ ...framesOf(r.span, fps), alone: alone(index) }));
  // The spans as they would be if every source not read yet decoded opaque: only a source that would then be a span by itself is worth asking about.
  const hoped = joinedSpans(
    window,
    layers((index) => fitting[index] && known[index] !== false),
    covers,
  );
  if (!hoped) return { joined: null, ask: [] };
  const ask = [
    ...new Set(
      hoped.flatMap((span) =>
        span.kind === "clip" && known[span.layer] === null
          ? [inputs[vrecs[span.layer].inputIdx].path]
          : [],
      ),
    ),
  ];
  const spans = joinedSpans(
    window,
    layers((index) => fitting[index] && known[index] === true),
    covers,
  );
  if (!spans) return { joined: null, ask };
  // Every layer feeds some span, or its chain would be left without a reader: such a command is drawn as before.
  const reached = new Set(
    spans.flatMap((span) => (span.kind === "clip" ? [span.layer] : span.layers)),
  );
  return { joined: vrecs.every((_, index) => reached.has(index)) ? { spans, window } : null, ask };
}

/** Fix 4: the graph lines that make the command's picture from its spans (joinSpans.ts) instead of laying every layer over one black picture.
 *  A layer's own span is its stream cut to the span's frames (its stream holds one frame for each project frame from its own first one, so a
 *  frame's number is its time), black where its source runs out as the overlay showed it there, with nothing drawn over it. Every other span
 *  is the black picture of just that span with the layers and caption bands on canvas there drawn over it exactly as the whole command draws
 *  them (`drawLayer`, the same lines). The spans are joined end to end and numbered frame by frame from 0, which is what the black picture's
 *  frames were. A layer that is its own picture somewhere is read in the pixel format the overlay would read it in (yuva420p, transparent
 *  where its fit pads it) wherever it is also drawn, and as yuv420p where it never is: the same picture without the see-through plane (its
 *  chain has no grade and no effect, joinPlan, so only its fit's scale converts and the pad's black is the black below). The
 *  layers' chains keep the order they always had, so ffmpeg settles the colour range and matrix of the picture from the same first clip.
 *  Returns the label of the joined picture. */
function joinSpansInGraph(args: {
  spans: readonly JoinedSpan[];
  vrecs: readonly VRec[];
  bands: readonly { ord: number; name: string; covers: readonly SpanCover[] }[];
  drawLayer: ReadonlyArray<
    (
      below: string,
      input: string,
      suffix: string,
      src: (spec: string) => string,
    ) => { lines: string[]; out: string }
  >;
  chains: string[];
  canvas: { w: number; h: number };
  fps: number;
}): string {
  const { spans, vrecs, bands, drawLayer, chains, canvas, fps } = args;
  const uses = vrecs.map(() => [] as { span: number; alone: boolean }[]);
  spans.forEach((span, k) => {
    if (span.kind === "clip") uses[span.layer].push({ span: k, alone: true });
    else for (const layer of span.layers) uses[layer].push({ span: k, alone: false });
  });
  const reader = new Map<string, string>();
  uses.forEach((list, i) => {
    const alone = list.some((use) => use.alone);
    const drawn = list.some((use) => !use.alone);
    const head = [
      alone ? (drawn ? "format=yuva420p" : "format=yuv420p") : null,
      list.length > 1 ? `split=${list.length}` : null,
    ].filter((filter): filter is string => filter !== null);
    if (head.length === 0) {
      reader.set(`${i}/${list[0].span}`, `v${i}`);
      return;
    }
    const outs = list.map((use) => `j${i}s${use.span}`);
    chains.push(`[v${i}]${head.join(",")}${outs.map((out) => `[${out}]`).join("")}`);
    list.forEach((use, n) => reader.set(`${i}/${use.span}`, outs[n]));
  });
  const colour = (spec: string, from: number, to: number): string =>
    `color=${spec}:s=${canvas.w}x${canvas.h}:r=${fps}:d=${((to - from - 0.5) / fps).toFixed(6)},setpts=PTS+${from}`;
  spans.forEach((span, k) => {
    if (span.kind === "clip") {
      const drawn = uses[span.layer].some((use) => !use.alone);
      chains.push(
        `[${reader.get(`${span.layer}/${k}`)}]trim=start_pts=${span.from}:end_pts=${span.to},` +
          `tpad=stop=-1:color=black,trim=end_frame=${span.to - span.from},` +
          `${drawn ? "format=yuv420p," : ""}setsar=1[seg${k}]`,
      );
      return;
    }
    let below = `base${k}`;
    chains.push(`${colour("c=black", span.from, span.to)}[${below}]`);
    const shows = bands.map((band) =>
      band.covers.some((cover) => Math.max(cover.first, span.from) < Math.min(cover.end, span.to)),
    );
    let band = 0;
    const bandsBelow = (ord: number): void => {
      for (; band < bands.length && bands[band].ord < ord; band++) {
        if (!shows[band]) continue;
        chains.push(`[${below}]ass=f=${bands[band].name}:fontsdir=fonts[capov${band}_${k}]`);
        below = `capov${band}_${k}`;
      }
    };
    for (const i of span.layers) {
      bandsBelow(vrecs[i].ord);
      let input = reader.get(`${i}/${k}`)!;
      // A layer that is also its own picture elsewhere is read once and split: this span takes only its own frames of it.
      if (uses[i].length > 1) {
        chains.push(`[${input}]trim=start_pts=${span.from}:end_pts=${span.to}[j${i}t${k}]`);
        input = `j${i}t${k}`;
      }
      const drawn = drawLayer[i](below, input, `_${k}`, (spec) => colour(spec, span.from, span.to));
      chains.push(...drawn.lines);
      below = drawn.out;
    }
    bandsBelow(Infinity);
    chains.push(`[${below}]null[seg${k}]`);
  });
  // The black picture's frames say nothing about their colour primaries and transfer, and a clip's own frames say what its source says; a
  // file says what its first frame says (the encoder takes it from there), so the joined picture says nothing about them either, as the
  // drawn one did: a one-pass export of a source tagged BT.709 said bt709 where the drawn one said unknown (9 Dec 2026, the same pixels).
  chains.push(
    `${spans.map((_, k) => `[seg${k}]`).join("")}concat=n=${spans.length}:v=1:a=0,settb=1/${fps},setpts=N,` +
      "setparams=color_primaries=unknown:color_trc=unknown[joined]",
  );
  return "joined";
}

/** Fix 4: which layers of a joined command are asked for their first picture at the start (`firstPictureLines`): every layer that is only ever
 *  its own picture (it has a span of its own and is drawn in none), when there are two or more of them; none otherwise. A layer drawn in some
 *  span is never asked: its first picture would reach that span's overlay, whose framesync then asks for every other input it lacks (the span's
 *  black picture and the layers below it, whatever the export wants), so the whole drawn span would be composed at the start and held in front
 *  of concat until the export reached it (a one-pass export with four crossfades, all its layers asked, peaked at 3,685 MiB against 726 drawn,
 *  8 Dec 2026). A layer that is
 *  only its own picture feeds nothing but trims, a pad and concat, which keeps what it gets and asks for nothing more. */
function picturesAskedFirst(spans: readonly JoinedSpan[], layers: number): boolean[] {
  const drawn = new Set(spans.flatMap((span) => (span.kind === "clip" ? [] : span.layers)));
  const own = new Set(spans.flatMap((span) => (span.kind === "clip" ? [span.layer] : [])));
  const asked = Array.from({ length: layers }, (_, i) => own.has(i) && !drawn.has(i));
  return asked.filter(Boolean).length > 1 ? asked : asked.map(() => false);
}

/** Fix 4: the lines that ask the layers `asked` (picturesAskedFirst) for their first picture at the start, all in one request, and throw the
 *  pictures away. Every overlay of the black picture asked its layer for its first picture before the first frame of the export (it must know
 *  when the layer starts), so ffmpeg decoded each source up to its first shown picture (from the key frame before the cut) on all the decoder
 *  threads at once. Concat asks only the span it is on, so without these lines each source began that decoding only when the export reached
 *  its span, one after the other: the two producers of an export of 40 half-second cuts took 1.47 times as long to decode and compose (timed
 *  with nothing encoded, art-daddy/backlog#474, 8 Dec 2026). One sink per layer would not do: ffmpeg asks one sink at a time (the oldest), so a
 *  single framesync filter (hstack) asks for all of them together. Each branch ends after its first picture (trim), so nothing is decoded
 *  ahead of its time after that: a branch that kept asking would make ffmpeg decode the whole clip early and hold it (art-daddy/backlog#276).
 *  The branch takes the source's pictures as the decoder gives them, before any filter of the layer, so the pictures the layer's own lines
 *  read are the same frames in the same pixel format as before. */
function firstPictureLines(asked: readonly boolean[]): string[] {
  const indices = asked.flatMap((yes, i) => (yes ? [i] : []));
  return [
    ...indices.map(
      (i) => `[jpf${i}]trim=end_frame=1,scale=2:2:flags=neighbor,format=gray[jpg${i}]`,
    ),
    `${indices.map((i) => `[jpg${i}]`).join("")}hstack=inputs=${indices.length},nullsink`,
  ];
}

/** The export's window drawn in parts, each by a producer of its own into a lossless intermediate, and one final that encodes them in order.
 *  A part is cut in two again where it is too long, reads too many sources or its command is too long: at its middle, or, given the one-piece
 *  file's key frame grid (`grid`, in frames from the window's first), at the frame of the grid nearest its middle, the earlier of two as near
 *  (a segmented export's parts, `segmentedOnTheSameBudget`). With the grid it throws where such a part holds no frame of it. The parts spend
 *  one mask budget, handed in or their own; its glowing zooms take only the room the others leave in all of them (`ownMaskBudget`). */
function segmentedRenderPlan(
  raw: Timeline,
  outPath: string,
  options: ExportOptions,
  original: CompiledRenderPlan,
  grid?: number,
): CompiledRenderPlan {
  const lean = options.lean;
  if (!lean) return segmentedRenderPlanOnce(raw, outPath, options, original, grid);
  const budget = lean.budget ?? freshMaskBudget();
  return ownMaskBudget(budget, () =>
    segmentedRenderPlanOnce(
      raw,
      outPath,
      { ...options, lean: { ...lean, budget } },
      original,
      grid,
    ),
  );
}

function segmentedRenderPlanOnce(
  raw: Timeline,
  outPath: string,
  options: ExportOptions,
  original: CompiledRenderPlan,
  grid: number | undefined,
): CompiledRenderPlan {
  const timeline = toSecondsView(raw);
  const { fps, from, frames } = streamedWindow(timeline, options);
  const splitAt = (start: number, end: number): number => {
    const middle = start + Math.floor((end - start) / 2);
    if (grid === undefined) return middle;
    const below = from + Math.floor((middle - from) / grid) * grid;
    const inside = [below, below + grid].filter((at) => at > start && at < end);
    if (inside.length === 0)
      throw new Error(`no frame of the key frame grid inside project frames ${start} to ${end}`);
    return inside.reduce((nearest, at) =>
      Math.abs(at - middle) < Math.abs(nearest - middle) ? at : nearest,
    );
  };
  const videoIds = new Set(
    resolveRenderPlan(timeline)
      .clips.filter((clip) => clip.clipRef.kind !== "audio" && clip.clipRef.kind !== "text")
      .map((clip) => clip.srcClipId),
  );
  const files: { name: string; content: string }[] = [];
  const fonts = new Set<string>();
  const parts: { name: string; duration: number }[] = [];
  const steps: CommandStep[] = [];
  // What each ACCEPTED part's lean paths did (a part that is split again is rebuilt, and its first build counts for nothing).
  const leanRecords: Array<LeanRecord | undefined> = [];
  // One mask budget for the whole export (DESIGN-3a 2.1 item 6): the parts spend from the same object, and a part that is rebuilt gives back what its first build spent.
  const leanForParts: LeanOptions | undefined = options.lean
    ? { ...options.lean, budget: options.lean.budget ?? freshMaskBudget() }
    : undefined;
  const persistentAudio = options.engine === "partition-pipes-v1" && original.audioExpected;
  // A whole export drawn at its delivered size (ExportOptions `drawSmall`) is drawn so by its producers too: each part's intermediate is the
  // picture the final finishes, at the size the final reads it (the final, built from these options, composites at the same size).
  const drawnParts = drawnComposite(timeline, options)
    ? { drawSmall: true as const, resolution: options.resolution }
    : {};
  // The slices each accepted part cut its lossless intermediate into (0 for a part left unsliced): the final reads the fewest.
  const partSlices: number[] = [];
  // The project frames of each accepted part, in order (`streamedParts`).
  const ranges: { from: number; to: number }[] = [];
  const append = (start: number, end: number): void => {
    const spanLimit = options.__qaPieceSpanSeconds === 180 ? 180 : STREAMED_PART_SECONDS;
    if (options.engine === "partition-pipes-v1" && end - start > fps * spanLimit) {
      const middle = splitAt(start, end);
      append(start, middle);
      append(middle, end);
      return;
    }
    const prefix = `part${steps.length}_`;
    const name = `${prefix}video.nut`;
    const spent = leanForParts?.budget ? { ...leanForParts.budget } : null;
    const giveBack = (): void => {
      if (spent && leanForParts?.budget) Object.assign(leanForParts.budget, spent);
    };
    const part = buildSingleRenderCommand(
      timeline,
      name,
      {
        engine: options.engine,
        range: { from: start, to: end },
        ...(leanForParts ? { lean: leanForParts } : {}),
        ...(options.holdPictures ? { holdPictures: true } : {}),
        // A producer is built frugal with its export, so a setting that spends memory in the producers is left out with it.
        ...(options.frugal ? { frugal: true } : {}),
        ...drawnParts,
      },
      undefined,
      undefined,
      prefix,
      persistentAudio ? "video" : "all",
    );
    const args = [...part.args];
    const codec = args.indexOf("-c:v");
    const unpacked = rawIntermediate(part.output, options.engine);
    args.splice(codec, 2, "-c:v", unpacked ? "rawvideo" : "ffv1");
    const cut = unpacked ? 0 : sliceIntermediate(args, codec, part.output, options.frugal === true);
    const audio = args.indexOf("-c:a");
    if (audio >= 0) args.splice(audio, 2, "-c:a", "pcm_f64le");
    const format = args.lastIndexOf("-f");
    args.splice(format, 2, "-f", "nut");
    let staged = graphFromFile(
      args,
      part.assFiles,
      `${prefix}${GRAPH_FILE}`,
      options.engine === "partition-pipes-v1",
    );
    if (commandLength(staged.args) > COMMAND_BUDGET)
      staged = shortInputPaths(staged, part.stillImages, prefix);
    const videos = part.sources.filter((source) => videoIds.has(source.clipId)).length;
    if (options.__qaPieceSpanSeconds === 180 && videos > 8 && end - start > fps * 60) {
      giveBack();
      const middle = splitAt(start, end);
      append(start, middle);
      append(middle, end);
      return;
    }
    const readerLimit = options.engine === "partition-pipes-v1" ? 32 : 96;
    if (
      commandLength(staged.args) > COMMAND_BUDGET ||
      (videos > readerLimit && (options.engine === "partition-pipes-v1" || end - start > 1))
    ) {
      if (end - start <= 1)
        throw new Error(
          `too many simultaneous source inputs at project frame ${start} for the safe render command/native reader budget`,
        );
      giveBack();
      const middle = splitAt(start, end);
      append(start, middle);
      append(middle, end);
      return;
    }
    steps.push({ args: staged.args, duration: (end - start) / fps });
    parts.push({ name, duration: (end - start) / fps });
    ranges.push({ from: start, to: end });
    partSlices.push(cut);
    leanRecords.push(part.lean);
    files.push(...staged.files);
    for (const font of part.fonts) fonts.add(font);
  };
  append(from, from + frames);
  let audio: CommandStep | undefined;
  if (persistentAudio) {
    const sound = continuousAudio(timeline, from, frames);
    files.push(...sound.files);
    audio = sound.step;
  }
  files.push({
    name: "segments.ffconcat",
    content: `ffconcat version 1.0\n${parts.map((part) => `file '${part.name}'\nduration ${part.duration.toFixed(9)}`).join("\n")}\n`,
  });
  const final = buildSingleRenderCommand(
    timeline,
    outPath,
    { ...options, range: undefined },
    undefined,
    {
      duration: frames / fps,
      audio: original.args.includes("-c:a"),
      ...(persistentAudio ? { audioInput: 1 } : {}),
      slices: partSlices.length ? partSlices.reduce((fewest, cut) => Math.min(fewest, cut)) : 0,
    },
  );
  const streamed: CompiledRenderPlan = {
    ...final,
    steps,
    ...(audio ? { audio } : {}),
    warnings: original.warnings,
    sources: original.sources,
    stillImages: original.stillImages,
    dependencies: original.dependencies,
    assFiles: [...files, ...final.assFiles],
    fonts: [...fonts, ...final.fonts],
    ...(options.lean ? { lean: mergeLeanRecords(leanRecords) } : {}),
  };
  streamedParts.set(streamed, ranges);
  return streamed;
}

/** The project frames each part of a streamed plan draws, in order, as `segmentedRenderPlan` accepted them: how many parts the rule reads
 *  (`segmentFacts`) and where a segmented export cuts (`segmentedOnTheSameBudget`). Kept beside the plan, never in it, so the streamed plan is
 *  byte for byte what it was. */
const streamedParts = new WeakMap<
  CompiledRenderPlan,
  ReadonlyArray<{ from: number; to: number }>
>();

/** An export's continuous sound: one lossless mix of its window, written as `audio.nut` (the streamed engine's sound, and a segmented export's
 *  sound step). The one builder of that command, so the two engines mix the same samples. */
function continuousAudio(
  timeline: Timeline,
  from: number,
  frames: number,
): { step: CommandStep; files: { name: string; content: string }[] } {
  const mix = buildAudioRenderCommand(timeline, "audio.nut", {
    range: { from, to: from + frames },
  });
  let staged = graphFromFile(mix.args, mix.assFiles, "audio_graph.ffgraph", true);
  if (commandLength(staged.args) > COMMAND_BUDGET) staged = shortInputPaths(staged, [], "audio_");
  if (commandLength(staged.args) > COMMAND_BUDGET)
    throw new Error(
      "continuous audio mix exceeds the native command budget; active-source audio scheduling is required",
    );
  return { step: { args: staged.args, duration: mix.duration }, files: staged.files };
}

/** How many frames a branded file has: the video's own, then the end card's, the card's last frame counted whole. The ONE reading, for the
 *  final that draws the card and for the join of a segmented export, whose last segment drew it. */
function brandedFrameCount(outDuration: number, endcardDuration: number, outFps: number): number {
  return Math.ceil((outDuration + endcardDuration) * outFps - 1e-6);
}

/** The continuous sound as a final reads it: its samples renumbered from the first. The ONE chain, for the streamed final and the join. */
function composedSound(audioInput: number): string {
  return `[${audioInput}:a]asetpts=N/SR/TB[acomposed]`;
}

/** The sound of a branded file, padded with silence through the end card to the file's last frame (`totalDuration`), and cut first at a length cap
 *  (`capped`) when there is one. The ONE chain, for every command that draws or joins an end card. */
function soundThroughEndCard(aout: string, capped: number | null, totalDuration: number): string {
  // Reset timestamps BEFORE padding. ffmpeg 9 can otherwise send INT64_MAX out of apad,
  // after which every AAC packet is clamped to prev+1 and the delivered track is effectively
  // one silent frame. Bound both the pad and the output to the video frame budget.
  return `[${aout}]asetpts=N/SR/TB${capped !== null ? `,atrim=duration=${capped.toFixed(6)}` : ""},apad=whole_dur=${totalDuration.toFixed(9)},atrim=duration=${totalDuration.toFixed(9)}[abrand]`;
}

/** A long export drawn in segments (exportSegments.ts, art-daddy/backlog#474 phase 3), where the graphics chip encodes it or, since
 *  art-daddy/backlog#606, the processor's x264 at the normal setting on its four threads: each of its parts (`ranges`: today's parts, or
 *  those cut on the streamed final's key frame grid where the chip encodes and every clip is read alike, `segmentedOnTheSameBudget`) is drawn
 *  by the builder its producer is drawn by, finished as the streamed final finishes those frames (the step that drops the colour tags the
 *  lossless intermediate drops, the delivery scale, the watermark, and the end card on the last segment), and encoded by the streamed final's
 *  own encoder, told what the final is told, into a file of its own: the chip's key frames forced onto the streamed final's grid
 *  (keyframeGrid.ts, art-daddy/backlog#831, `keyframes` "grid"), x264's where x264 puts them (`keyframes` "own"); the sound is today's
 *  continuous mix, written once; the join copies the segments' video in order, each at its exact length (`segments.ffconcat`), and finishes
 *  and encodes the sound as today's final does. No lossless intermediate is written or read. The lean mask budget is spent part by part, as
 *  the producers spend it. Null when there are fewer than two parts, a segment's command does not fit the command budget or, where the chip
 *  encodes, the final's key frame grid is not known: the export then keeps its streamed plan. */
function segmentedPlan(
  raw: Timeline,
  outPath: string,
  options: ExportOptions,
  streamed: CompiledRenderPlan,
  ranges: ReadonlyArray<{ from: number; to: number }>,
  keyframes: SegmentKeyframes,
): CompiledRenderPlan | null {
  const lean = options.lean;
  if (!lean) return segmentedPlanOnce(raw, outPath, options, streamed, ranges, keyframes);
  const budget = lean.budget ?? freshMaskBudget();
  return ownMaskBudget(budget, () =>
    segmentedPlanOnce(
      raw,
      outPath,
      { ...options, lean: { ...lean, budget } },
      streamed,
      ranges,
      keyframes,
    ),
  );
}

function segmentedPlanOnce(
  raw: Timeline,
  outPath: string,
  options: ExportOptions,
  streamed: CompiledRenderPlan,
  ranges: ReadonlyArray<{ from: number; to: number }>,
  keyframes: SegmentKeyframes,
): CompiledRenderPlan | null {
  if (ranges.length < 2) return null;
  const timeline = toSecondsView(raw);
  const { fps, from, frames } = streamedWindow(timeline, options);
  const sound = streamed.audio !== undefined;
  const leanForParts: LeanOptions | undefined = options.lean
    ? { ...options.lean, budget: options.lean.budget ?? freshMaskBudget() }
    : undefined;
  const files: { name: string; content: string }[] = [];
  const fonts = new Set<string>();
  const steps: CommandStep[] = [];
  const leanRecords: Array<LeanRecord | undefined> = [];
  const listed: { name: string; frames: number }[] = [];
  if (sound) {
    const mix = continuousAudio(timeline, from, frames);
    files.push(...mix.files);
    steps.push({ ...mix.step, role: "audio" });
  }
  for (const [index, range] of ranges.entries()) {
    const name = segmentFile(index);
    const prefix = segmentPrefix(index);
    // The end card follows the video's last frame, so only the last segment draws it; every segment carries the watermark over its own frames.
    // No final paces a segment, so, as in the chip's one pass, its clips' decoders set its pace: they take the threads the decoder budget gives
    // them (fix 3, decoderBudget.ts) on the export's memory ceiling shared by the segments that may run at once (segmentsAtOnce), so those
    // segments' decoders together hold no more than one command's may. One segment of the 10-minute vertical edit on this PC's AMD chip took
    // 40.0 s on one decoder thread a clip and 19.6 s on four, every packet the chip made the same (E-THREADS, 10 Dec 2026). Without a ceiling
    // (a plan not built for this PC's memory) they keep their producer's one thread a clip. Where x264 encodes, it paces the segment as it
    // paces the streamed final, so the ceiling never reaches its decoders (buildSingleRenderCommand reads it only where the chip encodes) and
    // they keep their producer's one thread a clip, while its x264 runs the final's own threads (art-daddy/backlog#606).
    const branding =
      options.branding && index < ranges.length - 1
        ? { ...options.branding, endcard: null, endcardDuration: 0 }
        : options.branding;
    const segment = buildSingleRenderCommand(
      timeline,
      name,
      {
        ...options,
        range: { from: range.from, to: range.to },
        ...(leanForParts ? { lean: leanForParts } : {}),
        branding,
        memoryCeiling:
          options.memoryCeiling === undefined
            ? undefined
            : options.memoryCeiling /
              segmentsAtOnce(encodingMaker(streamed.output, options), SEGMENTS_AT_ONCE),
        segmentPart: true,
      },
      undefined,
      undefined,
      prefix,
      sound ? "video" : "all",
    );
    // The chip's segment's key frames fall on the one-piece file's grid (keyframeGrid.ts): its frames are the export's from `range.from - from`
    // on. x264's fall where x264 puts them, as in the one-piece file (`segmentedOnTheSameBudget`).
    const forced =
      keyframes === "own"
        ? []
        : segmentKeyframeArgs(streamed.args, segment.args, range.from - from);
    if (forced === null) return null;
    const args = [...segment.args];
    const format = args.lastIndexOf("-f");
    args.splice(format, 2, ...forced, "-f", "nut");
    let staged = graphFromFile(args, segment.assFiles, `${prefix}${GRAPH_FILE}`, true);
    if (commandLength(staged.args) > COMMAND_BUDGET)
      staged = shortInputPaths(staged, segment.stillImages, prefix);
    if (commandLength(staged.args) > COMMAND_BUDGET) return null;
    steps.push({ args: staged.args, duration: segment.duration, role: "segment" });
    listed.push({ name, frames: range.to - range.from });
    leanRecords.push(segment.lean);
    files.push(...staged.files);
    for (const font of segment.fonts) fonts.add(font);
  }
  files.push({ name: "segments.ffconcat", content: segmentsConcat(listed, fps) });
  const join = buildJoinCommand(timeline, outPath, options, { duration: frames / fps, sound });
  return {
    ...join,
    steps,
    warnings: streamed.warnings,
    sources: streamed.sources,
    stillImages: streamed.stillImages,
    dependencies: streamed.dependencies,
    assFiles: files,
    fonts: [...fonts],
    ...(options.lean
      ? { lean: { ...mergeLeanRecords(leanRecords), segmented: true as const } }
      : {}),
    segments: { count: listed.length, frames: listed.map((segment) => segment.frames) },
  };
}

/** The join of a segmented export: the segments' video copied as their encoder made it, in the order and at the lengths `segments.ffconcat` lists
 *  (frame k at k / fps), and the continuous sound (`audio.nut`) finished as the streamed final finishes it (`composedSound`, and
 *  `soundThroughEndCard` when the last segment drew the end card) and encoded once, as the final encodes it. The file's frames and length are
 *  the final's: the video's frames, then the card's (`brandedFrameCount`). */
function buildJoinCommand(
  timeline: Timeline,
  outPath: string,
  options: ExportOptions,
  composed: { duration: number; sound: boolean },
): CompiledRenderPlan {
  const { w: cw, h: ch } = canvasPx(timeline);
  const fps = renderedFps(canvasFps(timeline));
  const outFps = outputFps(fps, options.fps);
  const size = outputSize(cw, ch, options.resolution);
  const output = { width: size ? size.w : cw, height: size ? size.h : ch, fps: outFps };
  const outDuration = composed.duration;
  const card = options.branding?.endcard ? options.branding : null;
  const chains: string[] = [];
  let aout: string | null = null;
  if (composed.sound) {
    chains.push(composedSound(1));
    aout = "acomposed";
  }
  let totalDuration = outDuration;
  let brandedFrames: number | undefined;
  if (card) {
    brandedFrames = brandedFrameCount(outDuration, card.endcardDuration, outFps);
    totalDuration = brandedFrames / outFps;
    if (aout) {
      chains.push(soundThroughEndCard(aout, null, totalDuration));
      aout = "abrand";
    }
  }
  const filterComplex = chains.join(";");
  const cmd = [
    "-y",
    "-hide_banner",
    "-loglevel",
    "warning",
    "-nostats",
    "-progress",
    "pipe:1",
    "-f",
    "concat",
    "-safe",
    "1",
    "-i",
    "segments.ffconcat",
    ...(composed.sound ? ["-f", "nut", "-i", "audio.nut"] : []),
    ...(filterComplex ? ["-filter_complex", filterComplex] : []),
    "-map",
    "0:v",
    ...(aout ? ["-map", `[${aout}]`] : []),
    "-c:v",
    "copy",
    ...(aout ? ["-c:a", "aac"] : ["-an"]),
    ...(brandedFrames !== undefined
      ? ["-frames:v", String(brandedFrames), "-t", totalDuration.toFixed(9)]
      : ["-t", outDuration.toFixed(6)]),
    ...(/\.mp4$/i.test(outPath) ? [] : ["-f", "mp4"]),
    outPath,
  ];
  return {
    contractVersion: RENDER_CONTRACT_VERSION,
    args: cmd,
    dependencies: [],
    filterComplex,
    duration: totalDuration,
    warnings: [],
    assFiles: [],
    fonts: [],
    stillImages: [],
    audioMustSpanVideo: card !== null && aout !== null,
    audioExpected: aout !== null,
    output,
    frame: false,
    sources: [],
  };
}

/** A source that is still a LIBRARY REF, not a path — `media_ab12…` or `library/<id>.<ext>`.
 *  ffmpeg cannot open either, and its only complaint is "No such file or directory", which reads
 *  like missing media rather than a step the caller skipped. */
function unresolvedRef(src: string): boolean {
  return /^media_[A-Za-z0-9]+$/.test(src) || src.startsWith("library/");
}

/** Refuse to build a plan whose sources were never resolved.
 *
 *  Resolution needs the filesystem and this builder is pure, so unlike the frames->seconds view it
 *  cannot be done here — only caught here. It was left to each caller to remember and, of the three
 *  that render, inspect_color forgot: measuring a CLIP failed for every user while the same tool on
 *  a raw asset worked. Throwing makes the omission impossible to ship quietly. */
function assertSourcesResolved(timeline: Timeline): void {
  for (const track of timeline.tracks ?? []) {
    for (const clip of track.clips ?? []) {
      const src = typeof clip.media_ref === "string" ? clip.media_ref : "";
      if (src && unresolvedRef(src))
        throw new Error(
          `render plan built from an unresolved source '${src}' — call resolveClipSources(ctx, timeline) first`,
        );
    }
  }
}

/** How the resolution waits on a check of the filesystem: a source's ref or a LUT's resolved to its file. */
type CheckWait = <T>(check: () => Promise<T>) => Promise<T>;

/** Resolve each clip's PORTABLE source ("library/<id>.<ext>") to an absolute
 *  path IN PLACE so ffmpeg can open it. Falls back to the raw ref if it doesn't
 *  resolve (ffmpeg then surfaces the real "No such file"). Absolute paths are
 *  internal-only — never returned to the model.
 *
 *  This is the resolution of a look (inspect_timeline, inspect_color's clip): each check is awaited as it comes, and the
 *  look answers its own Stop. Only an export's start answers a Cancel with ExportCancelled, through {@link resolveExportSources}. */
export async function resolveClipSources(
  ctx: ClientToolContext,
  timeline: Timeline,
  options: {
    /** Frame windows: also read each animated still's timing, so a look far into one shows its
     *  frame directly instead of replaying every pass before it (an export has no use for it). */
    stillTiming?: boolean;
  } = {},
): Promise<string[]> {
  return resolveSources(ctx, timeline, options, (check) => check());
}

/** The export's resolution (loadForRender, where every export's start lands): each check is a check of the export's start
 *  (exportReads.ts `checkForExport`), which its Cancel ends with no deadline. */
function resolveExportSources(ctx: ClientToolContext, timeline: Timeline): Promise<string[]> {
  return resolveSources(ctx, timeline, {}, (check) => checkForExport(ctx.signal, check));
}

async function resolveSources(
  ctx: ClientToolContext,
  timeline: Timeline,
  options: { stillTiming?: boolean },
  wait: CheckWait,
): Promise<string[]> {
  const warnings: string[] = [];
  // One read per file, however often placed.
  const stills = new Map<
    string,
    { reader: StillReader | null; facts: StillFacts; timing: StillTiming | null }
  >();
  for (const track of timeline.tracks ?? []) {
    for (const clip of track.clips ?? []) {
      const src = typeof clip.media_ref === "string" ? clip.media_ref : "";
      // After this pass a source is ALWAYS a path — resolved, or the path it was expected at.
      // Leaving an unresolvable ref as-is made "nobody resolved this" and "the file is gone" the
      // same string, so neither the guard below nor a reader could tell them apart. ffmpeg still
      // reports the real "No such file", now naming where it looked. The resolution checks the file is
      // there: for an export, a check of its start, which its Cancel ends (`wait`).
      if (src)
        clip.media_ref =
          (await wait(() => ctx.store.resolveRef(src))) ??
          joinPath(ctx.store.projectDir, "library", src);
      // A clip stored as "video" whose file is a still renders as the still it is (helpers.ts
      // rendersAsStill): every HEIC placed before 3g was stored that way. The plan is a copy, so
      // the document is untouched.
      if (
        typeof clip.media_ref === "string" &&
        clipKind(clip) !== "image" &&
        rendersAsStill(clip, kindOf(clip.media_ref))
      )
        clip.kind = "image";
      // A HEIF-family still renders as its decoded picture (media/stillPicture.ts): opened directly,
      // a tiled iPhone photo is its first tile, and a thumbnail stored first is taken for the photo.
      // An SVG renders as the PNG drawn from it: ffmpeg on a Mac cannot read SVG at all.
      // One that cannot be decoded or drawn keeps its path, and runRenderPlan refuses it by name.
      if (
        clipKind(clip) === "image" &&
        typeof clip.media_ref === "string" &&
        isMadeStill(clip.media_ref)
      ) {
        // Making the picture is a read of the preparation: it ends at its deadline (a made file's) or at the Cancel, and a picture not
        // made by then is refused by name, as one that cannot be decoded or drawn.
        const source = clip.media_ref;
        const name = source.split(/[\\/]/).pop() ?? source;
        const deadline = readDeadline(MAKE_DEADLINE_MS);
        const stop: ReadStop = { deadline: deadline.signal, cancel: ctx.signal };
        let picture: Awaited<ReturnType<typeof stillPicture>>;
        try {
          picture = await readForExport(
            stop,
            (signal) => stillPicture(ctx.store, runnerForExport(ctx.runner, stop), source, signal),
            { error: `'${name}' could not be made into a picture in time` },
          );
        } finally {
          deadline.done();
        }
        if ("path" in picture) clip.media_ref = picture.path;
        else warnings.push(`image clip ${clip.id ?? "?"}: ${picture.error}`);
      }
      // Which of ffmpeg's readers opens the still, from its own bytes: ffmpeg goes by content, and
      // each reader takes a different loop option (media/stillReader.ts). Unreadable: the name rules.
      // Its own play count, wherever the file keeps it (media/stillProbe.ts), decides how many passes
      // the export plays and whether it holds its last frame after them.
      if (clipKind(clip) === "image" && typeof clip.media_ref === "string") {
        const path = clip.media_ref;
        if (!stills.has(path)) {
          // Its bytes and its probes are reads of the preparation, under one deadline for the file and the Cancel: a read that does not
          // come leaves the file's facts unknown, as one that could not be read.
          const deadline = readDeadline();
          const stop: ReadStop = { deadline: deadline.signal, cancel: ctx.signal };
          const runner = runnerForExport(ctx.runner, stop);
          const read = (offset: number, length: number) =>
            readForExport(stop, () => ctx.store.readRange(path, offset, length), null);
          try {
            const { reader, facts } = await probeStillFacts(read, runner, path, ctx.signal);
            // Only a count that was read: the frame a window shows must be the export's.
            const timed =
              options.stillTiming &&
              facts.known &&
              reader &&
              reader !== "picture" &&
              reader !== "mov"
                ? await probeStillTiming(runner, path, reader, facts, ctx.signal)
                : null;
            stills.set(path, { reader, facts, timing: timed?.timing ?? null });
          } finally {
            deadline.done();
          }
        }
        const found = stills.get(path)!;
        if (found.reader) clip.still_reader = found.reader;
        if (found.facts.known) clip.still_facts = found.facts;
        if (found.timing) clip.still_timing = found.timing;
      }
      // ffmpeg rejects the ENTIRE graph with EINVAL when a `[N:a]` names a source with no audio
      // stream, so one such clip takes down every export AND every inspect_timeline. Placement
      // cannot always know (media still generating has no bytes to probe), and an external file
      // can lose its audio after the fact, so the check belongs at the render boundary every
      // path already passes through. `disabled` is the EXISTING "reaches neither backend" flag,
      // so resolveRenderPlan drops it via visibility.ts rather than a second rule here, and the
      // clip still contributes its duration. Only a POSITIVE "no audio stream" disables: a probe
      // that errors leaves the clip alone, so flaky ffprobe cannot silence real audio.
      if (clip.kind === "audio" && clipPlays(clip)) {
        const abs = typeof clip.media_ref === "string" ? clip.media_ref : "";
        if (abs && !(await hasAudioStreamForRender(ctx, abs))) {
          suppressClip(clip);
          warnings.push(
            `audio clip ${clip.id ?? "?"}: '${abs.split(/[\\/]/).pop()}' has no audio stream — not rendered`,
          );
        }
      }
      // An agent-supplied LUT is a library .cube asset — resolve it through the NARROW resolver so a
      // raw absolute / `..` path can never reach ffmpeg's `lut3d=file=`. Unsafe or unresolvable -> drop
      // it (the grade still applies without the LUT). Deepest boundary before ffmpeg; like media_ref
      // above it mutates this render-only copy, never the persisted timeline. Its resolution checks the
      // file is there: for an export, a check its Cancel ends (`wait`).
      const color = clip.color;
      if (color && typeof color.lut === "string" && color.lut.trim()) {
        const lut = color.lut.trim();
        color.lut = (await wait(() => ctx.store.resolveMediaRef(lut))) ?? "";
      }
    }
  }
  return warnings;
}

/** `sourceHasAudio` THROWS when ffprobe runs and fails; here that must not sink the render, so an
 *  unanswerable probe reads as "assume audio" and leaves ffmpeg to report the real problem. The check is a read of
 *  the preparation (exportReads.ts `readForExport`): one that has not answered by its deadline, or when the export is
 *  cancelled, is one that could not answer. */
async function hasAudioStreamForRender(ctx: ClientToolContext, abs: string): Promise<boolean> {
  const deadline = readDeadline();
  const stop: ReadStop = { deadline: deadline.signal, cancel: ctx.signal };
  try {
    return await readForExport(
      stop,
      () => sourceHasAudio({ ...ctx, runner: runnerForExport(ctx.runner, stop) }, abs),
      true,
    );
  } catch {
    return true;
  } finally {
    deadline.done();
  }
}

/** Longest command line handed to ffmpeg with its filter graph inline. Windows refuses to start
 *  a process whose command line passes 32,767 characters (os error 206); every clip adds an input
 *  and a filter chain, so a montage of ~80 clips crossed it. Well under it, for the program path
 *  and the quoting the runner adds. */
const ARG_BUDGET = 16_000;
const COMMAND_BUDGET = 28_000;

/** Staged beside the caption files, and named so no caption band can take the name. */
const GRAPH_FILE = "graph.ffgraph";

/** A partition producer's last stage is a lossless FFV1 encode, and on one thread it is the slowest stage of a
 *  streamed export: measured at 97-99% of one core on 1080p, and the hottest thread of the producer on 4K, while
 *  the final encoder behind it waited (its x264 threads ran at 60-85%). FFV1 slices are encoded in parallel and the
 *  stream decodes to exactly the same pixels, so slicing cannot change a byte of the delivered video; only how long
 *  the producer takes.
 *
 *  ffv1 accepts a slice count only where it can cut the picture into a grid of that many slices, and a refusal kills the export, so
 *  slicing is confined to the sizes where the count is known to work and every other canvas keeps the single-thread encode it always
 *  had. ffv1 (libavcodec/ffv1enc.c of the pinned build) cuts a picture into rows of columns, from two rows of 2 to 4 columns, then three
 *  rows of 3 to 6, and so on, so the counts it can make are 4, 6 and 8, 9 to 18, 16 to 32 and so on, and it refuses:
 *  - a grid with more columns than half the width or more rows than half the height (4 slices fail at 2x2, 6 at 4x4), so a shorter side
 *    under MIN_SLICED_SIDE is left alone;
 *  - a slice over 8<<24 / (3 planes * 9 bits) = 4,971,026 pixels: 4 slices were accepted up to 19.8 million pixels and refused from
 *    19.9 million (8192x2432), whatever the aspect ratio. MAX_SLICED_PIXELS stays well inside that for every count from 4 up (4096x4096,
 *    which covers every canvas up to 5K) and 6K and 8K canvases are not sliced (the streamed engine hands them over raw, `rawIntermediate`);
 *  - on an odd side, some cuts (they would need new slice coordinates). The canvas is always made even (`canvasPx`); an odd size is left
 *    alone all the same.
 *
 *  INTERMEDIATE_SLICES is 8 (4 columns by 2 rows), twice the 4 of before. Once the final read on as many threads as there are slices when the
 *  graphics chip encodes (`intermediateDecoder`), 4 slices capped such an export: its final's four read threads and the producer's four ffv1
 *  threads all ran at about 100% of a core for most of it (art-daddy/backlog#474, 7 Dec 2026). At 8 they no longer set the pace of a 4K cut on
 *  a 16-thread laptop: a one-thread stage of the producer (its decode and drawing) takes over, so 12 or 16 slices only held more frames there
 *  (about 19 MiB per added read thread at 4K) for no speed (8 Dec 2026). The producer's encode runs on as many threads as the slices and the
 *  chip's read on as many; a final the processor encodes reads on one thread whatever the count. The same pixels whatever the count: a
 *  lossless stream decodes to them on any number of threads. A frugal export cuts LEAN_INTERMEDIATE_SLICES instead. */
const INTERMEDIATE_SLICES = 8;
/** Today's lean command: the slices a frugal export's producers cut (ExportOptions `frugal`: the lean attempt the app starts again after a
 *  memory stop, and the build its check before a start picks when the memory is short). They are the 4 every streamed export cut before
 *  INTERMEDIATE_SLICES went to 8 (art-daddy/artdaddy#148), encoded on as many threads. ffv1 keeps buffers for every slice (libavcodec/ffv1.c),
 *  so more slices hold more memory, and a frugal build is today's lean command byte for byte: its producers never cut more than these. The
 *  frugal fixtures of exportFullGuard.test.ts hold every frugal plan to what staging 0a8cffaf built, leaner only above LARGE_PICTURE_PIXELS. */
const LEAN_INTERMEDIATE_SLICES = 4;
const MIN_SLICED_SIDE = 64;
const MAX_SLICED_PIXELS = 4096 * 4096;

/** Whether a streamed export's producers hand a `width` x `height` picture to the final raw (`rawvideo` in NUT) instead of in lossless ffv1:
 *  above LARGE_PICTURE_PIXELS, where ffv1's packet buffer alone is about 1.2 GB a frame (exportOptions.ts says what that cost). The final reads
 *  both as the same pixels, so the delivered file does not change. Only the streamed engine: its intermediate crosses a pipe and is never
 *  stored, while the standard engine's parts are files on disk, and two seconds of 8K would be 3 GB of them raw. */
function rawIntermediate(
  output: { width: number; height: number },
  engine: ExportEngine | undefined,
): boolean {
  return engine === "partition-pipes-v1" && output.width * output.height > LARGE_PICTURE_PIXELS;
}

/** The most frames x264 looks ahead in a streamed final above LARGE_PICTURE_PIXELS: the faster setting's (`veryfast`) own default. */
const LARGE_PICTURE_LOOKAHEAD = 10;
/** How many frames x264 looks ahead at each preset when nothing else is said (x264's `param_apply_preset`); medium is its default. */
const X264_PRESET_LOOKAHEAD: Readonly<Record<string, number>> = {
  ultrafast: 0,
  superfast: 0,
  veryfast: 10,
  faster: 20,
  fast: 30,
  medium: 40,
  slow: 50,
  slower: 60,
  veryslow: 60,
  placebo: 60,
};

/** How many slices a producer's lossless encode of a `width` x `height` frame is cut into, for an export or for its frugal build (`frugal`:
 *  today's lean command, LEAN_INTERMEDIATE_SLICES); 0 keeps one thread. The same window decides both. */
export function intermediateSlices(width: number, height: number, frugal = false): number {
  return Math.min(width, height) >= MIN_SLICED_SIDE &&
    width * height <= MAX_SLICED_PIXELS &&
    width % 2 === 0 &&
    height % 2 === 0
    ? frugal
      ? LEAN_INTERMEDIATE_SLICES
      : INTERMEDIATE_SLICES
    : 0;
}

/** The input options of the streamed final's read of the lossless intermediate its producers wrote, cut into `slices` (0: not sliced), for a final
 *  that encodes on the graphics chip (`onChip`) or on the processor.
 *
 *  That read ran on one decoder thread, and it was the slowest stage of a streamed export the chip encodes: on a 30-second 4K cut its one thread
 *  ran at 100% of a core for nearly the whole export while the producer and the graphics encoder waited on it (art-daddy/backlog#220, #474).
 *  ffv1 decodes a slice of a frame as soon as the same slice of the frame before it is done (a key frame waits for nothing), so a sliced
 *  intermediate decodes on as many threads as it has slices, and a lossless stream decodes to the same pixels on any number of threads: the
 *  frames handed to the encoder do not change, only how long the read takes and the few frames held while it runs. An intermediate the producers
 *  did not slice keeps one thread, as it always had: ffv1 still cuts it into slices of its own choosing (about 360x288 pixels each, 325 at 8K,
 *  read from the files on 8 Dec 2026), but it was written on one thread and its read on several has not been measured. A raw one (above
 *  LARGE_PICTURE_PIXELS, `rawIntermediate`) has nothing to decode. A final the processor
 *  encodes keeps one thread too: x264 is that export's slowest stage, and reading on four threads made the 4K x264
 *  export about 6% SLOWER in the real app (QA of art-daddy/artdaddy#140, 8 Dec 2026: 191.8 and 192.8 s on one thread, 202.1 and 206.4 s on four,
 *  one same-window pair), so its command stays the command it was before #474. The streamed engine has only the normal rung (exportPlan.ts), so
 *  no rung changes this count. The read on the slices holds a few frames more (a 4K export the chip encodes: +6.4% and +7.1% of its memory
 *  on 4 threads, measured for #140; on 8, the final +50 to +61 MiB more on the lab's 4K E4 commands, one to two decoded frames per added thread,
 *  8 Dec 2026), so it is a setting that spends memory for speed: a frugal export (ExportOptions `frugal`) reads on one thread, as every export
 *  did before #474, and its producers cut today's lean LEAN_INTERMEDIATE_SLICES. */
function intermediateDecoder(slices: number, onChip: boolean): string[] {
  return ["-threads:v", String(onChip && Number.isInteger(slices) && slices > 1 ? slices : 1)];
}

/** Switches a producer's lossless encode to slice threading. `codec` is the index of its `-c:v ffv1`. `frugal`: the producer of a frugal
 *  export, which cuts today's lean count (required: every producer says which it is). Returns the slices it cut the intermediate into, 0 when
 *  it left the single-thread encode alone. */
function sliceIntermediate(
  args: string[],
  codec: number,
  output: { width: number; height: number },
  frugal: boolean,
): number {
  const slices = intermediateSlices(output.width, output.height, frugal);
  if (slices === 0) return 0;
  const threads = args.indexOf("-threads:v", codec);
  if (threads < 0) return 0;
  args[threads + 1] = String(slices);
  args.splice(codec + 2, 0, "-slices", String(slices));
  return slices;
}

/** Conservative Windows command length, including quotes, escapes and spaces. */
function commandLength(args: readonly string[]): number {
  return args.reduce((total, argument) => {
    const escaped = argument.match(/\\+(?="|$)|"/g) ?? [];
    return total + argument.length + 3 + escaped.reduce((extra, token) => extra + token.length, 0);
  }, 0);
}

function shortInputPaths(
  staged: { args: string[]; files: { name: string; content: string }[] },
  stillImages: readonly string[],
  prefix: string,
): { args: string[]; files: { name: string; content: string }[] } {
  const args = [...staged.args];
  const files = [...staged.files];
  const stills = new Set(stillImages);
  let number = 0;
  for (let index = 0; index < args.length - 1; index++) {
    if (args[index] !== "-i" || stills.has(args[index + 1])) continue;
    const path = args[index + 1].replace(/\\/g, "/");
    if (/[\r\n\0]/.test(path))
      throw new Error("a source path containing line breaks cannot be staged for export");
    const name = `${prefix}i${number++}.ffconcat`;
    files.push({ name, content: `ffconcat version 1.0\nfile '${path.replace(/'/g, "'\\''")}'\n` });
    args.splice(index, 2, "-safe", "0", "-i", name);
    index += 3;
  }
  return { args, files };
}

/** The args to run and the files to stage for them. A command over ARG_BUDGET reads its filter
 *  graph from a staged file (`-/filter_complex`, ffmpeg 7+) instead of the command line, and each
 *  graph a clip has of its own from one beside it. */
export function graphFromFile(
  args: readonly string[],
  assFiles: readonly { name: string; content: string }[],
  graphFile = GRAPH_FILE,
  force = false,
): { args: string[]; files: { name: string; content: string }[] } {
  const out = [...args];
  const files = [...assFiles];
  if (!force && commandLength(args) <= ARG_BUDGET) return { args: out, files };
  for (let at = 0, graphs = 0; (at = out.indexOf("-filter_complex", at)) >= 0; graphs++) {
    const name = graphs === 0 ? graphFile : graphFile.replace(/(\.\w+)?$/, `_${graphs}$1`);
    files.push({ name, content: out[at + 1] });
    out.splice(at, 2, "-/filter_complex", name);
  }
  return { args: out, files };
}

/** Run an ffmpeg render whose filter_complex may reference libass caption files by BARE name
 *  (`ass=f=cap_bandN.ass`): stage a per-run scratch dir with those .ass files + the bundled fonts they
 *  resolve by family, run ffmpeg with it as cwd, and ALWAYS delete it (success, failure, OR throw) in
 *  the `finally` — never mid-run. Input media + the output are absolute, so cwd doesn't touch them; a
 *  caption-less render makes no scratch dir (the common path is unchanged). The SHARED boundary every
 *  buildRenderCommand runner goes through (renderTimelineToPath + inspect's timeline preview), so a
 *  captioned timeline can't render in one and silently lose its text in the other. */
export async function runRenderPlan(
  ctx: ClientToolContext,
  plan: RenderPlan,
): Promise<CommandResult> {
  const contractError = renderContractError(plan);
  if (contractError) return { code: -1, stdout: "", stderr: contractError };
  if (plan.transport && !jobOwnsScratch(ctx.runner))
    return {
      code: -1,
      stdout: "",
      stderr: "streaming export requires the matching native job supervisor",
    };
  const refused = await undecodableStill(ctx, plan.stillImages);
  if (refused) return refused;
  let staged = graphFromFile(plan.args, plan.assFiles);
  if (commandLength(staged.args) > COMMAND_BUDGET)
    staged = shortInputPaths(staged, plan.stillImages, "frame_");
  const { args, files } = staged;
  if (
    commandLength(args) > COMMAND_BUDGET ||
    plan.steps?.some((step) => commandLength(step.args) > COMMAND_BUDGET)
  )
    return {
      code: -1,
      stdout: "",
      stderr: "render command exceeds the safe process command-line limit",
    };
  // A one-frame look is not an export: feeding its progress to the export job would move the bar
  // of an export running at the same time.
  const res = await withAssScratch(ctx, files, plan.fonts, async (cwd) => {
    if (plan.steps) {
      const steps = [...plan.steps, { args, duration: plan.duration }];
      // A segmented export's steps say what each makes (tools/command.ts `CommandStep.role`), and the last, the join, is named by progressStepsOf.
      const progressSteps = progressStepsOf(steps);
      if (ctx.runner.runSequence)
        return ctx.runner.runSequence(
          steps,
          ctx.signal,
          cwd,
          sequenceProgressReporter(progressSteps, plan.output.fps),
          plan.audio,
        );
      let result: CommandResult = { code: -1, stdout: "", stderr: "cancelled" };
      const progress = sequenceProgressReporter(progressSteps, plan.output.fps);
      for (let index = 0; index < steps.length; index++) {
        if (ctx.signal?.aborted) return { code: -1, stdout: "", stderr: "cancelled" };
        progress(`artdaddy_step=${index}\n`);
        result = await ctx.runner.run("ffmpeg", steps[index].args, ctx.signal, cwd, progress);
        if (result.code !== 0) return result;
      }
      return ctx.signal?.aborted ? { code: -1, stdout: "", stderr: "cancelled" } : result;
    }
    return ctx.runner.run(
      "ffmpeg",
      args,
      ctx.signal,
      cwd,
      plan.frame ? undefined : progressReporter(plan.duration, plan.output?.fps),
    );
  });
  return explainRenderExit(ctx, plan.sources, res, commandLength(args) > ARG_BUDGET);
}

/** A failed render's result with what the user needs added to ffmpeg's own words. Exported so a
 *  page that commits an export it did not start (3h part 7) explains a failure the same way. */
export async function explainRenderExit(
  ctx: ClientToolContext,
  sources: readonly { clipId: string; path: string }[],
  res: CommandResult,
  overArgBudget: boolean,
): Promise<CommandResult> {
  if (res.code === 0) return res;
  if (/ENAMETOOLONG|os error 206|too long/i.test(withoutNames(res.stderr)) && overArgBudget)
    return {
      ...res,
      stderr:
        `this timeline has too many clips to render in one pass on this computer ` +
        `(${sources.length} inputs). Render a shorter section, or combine clips first.\n${res.stderr}`,
    };
  // Last, so it survives every excerpt: ffmpeg's own account of a missing input is "code=-2"
  // and a path, which names neither the clip nor what to do about it.
  const offline = await offlineInputs(ctx, sources);
  return offline ? { ...res, stderr: `${res.stderr.trimEnd()}\n${offline}` } : res;
}

/** The inputs of a FAILED run that are not on disk, as one line each naming the clip, or null.
 *  Asked only after a failure, so a render that works is never refused on a guess; a path the
 *  platform will not stat counts as present. The file is named as the library knows it: a source
 *  that no longer resolves sits at a placeholder path named after its library id. */
async function offlineInputs(
  ctx: ClientToolContext,
  sources: readonly { clipId: string; path: string }[],
): Promise<string | null> {
  const lines: string[] = [];
  const seen = new Set<string>();
  let library: LibraryClip[] | null = null;
  for (const s of sources) {
    if (seen.has(s.path)) continue;
    seen.add(s.path);
    if (await ctx.store.exists(s.path).catch(() => true)) continue;
    library ??= await ctx.store.listClips().catch(() => []);
    const base = s.path.split(/[\\/]/).pop() || s.path;
    const entry = library.find(
      (c) => c.id === base || c.path.replace(/\\/g, "/") === s.path.replace(/\\/g, "/"),
    );
    const name = entry?.filename || (entry?.path.split(/[\\/]/).pop() ?? base);
    lines.push(
      `media offline: clip ${s.clipId} uses '${name}', which is not on disk (moved, deleted, or still in the cloud). Relink it in the library.`,
    );
  }
  return lines.length ? lines.join("\n") : null;
}

/** Backstop for stills that predate the import guard, or arrived by reference and changed on
 *  disk since. ffmpeg answers an undecodable image under `-loop 1` by retrying forever, so this
 *  has to happen BEFORE the spawn — afterwards there is nothing to observe but a hung process.
 *  Returns the refusal to report, or null when every still can be decoded. */
export async function undecodableStill(
  ctx: ClientToolContext,
  stillImages: readonly string[],
): Promise<CommandResult | null> {
  for (const path of stillImages) {
    // resolveClipSources hands the renderer the DECODED picture of every HEIF-family still it can
    // decode. One still named here could not be, and ffmpeg would show its first tile (or a
    // thumbnail) as though it were the photo.
    if (isHeifStill(path))
      return {
        code: -1,
        stdout: "",
        stderr:
          `render aborted: '${path.split(/[\\/]/).pop()}' could not be decoded into a picture. It may ` +
          `be damaged or not fully downloaded; replace it, or convert it to JPEG or PNG and import that.`,
      };
    // ...and the PNG drawn from every SVG it can draw. One named here could not be drawn, and ffmpeg would read the
    // SVG itself, which the macOS ffmpeg cannot do at all.
    if (isSvgStill(path))
      return {
        code: -1,
        stdout: "",
        stderr:
          `render aborted: '${path.split(/[\\/]/).pop()}' could not be drawn into a picture. It may have ` +
          `been changed or damaged since it was imported; replace it.`,
      };
    let reason: string | null = null;
    try {
      // Reading the still is a read of the export's preparation (exportReads.ts `readForExport`): one not read by its deadline, or when the
      // export is cancelled, is one that could not be read.
      const bytes = await readWithin(
        READ_DEADLINE_MS,
        ctx.signal,
        () => ctx.store.readBytes(path),
        null,
      );
      if (bytes === null) continue;
      reason = undecodableImageReason(bytes);
    } catch {
      continue; // unreadable/missing: let ffmpeg report it, it names the file better than we can
    }
    if (reason)
      return {
        code: -1,
        stdout: "",
        stderr: `render aborted: '${path.split(/[\\/]/).pop()}' ${reason}.`,
      };
  }
  return null;
}

/** How far a one-pass render is, 0..1: the frames written against the frames the file will have (its whole length, the
 *  end card included, at its frame rate), which is the work done. Nothing is made before the first picture, however far
 *  the output time has got: that time follows the stream furthest on, and the sound runs ahead of the pictures (a slow
 *  encoder's bar once read 16 % before its first picture and 2 % at it). The output time is what is left only when the
 *  frame rate or the frame count is not known. */
export function workFraction(
  report: Pick<RenderProgress, "frame" | "outMs">,
  durationSec: number,
  fps: number | undefined,
): number {
  const frames =
    fps !== undefined && fps > 0 && durationSec > 0 ? Math.round(durationSec * fps) : 0;
  if (frames > 0) return Math.min(1, Math.max(0, report.frame) / frames);
  return progressFraction(report.outMs, Math.max(0, durationSec * 1000));
}

/** Feed ffmpeg's `-progress` stream into the export job the UI is watching. */
function progressReporter(durationSec: number, fps?: number): (chunk: string) => void {
  const totalMs = Math.max(0, durationSec * 1000);
  return createProgressReader((r) => {
    useExportJob.getState().update({
      phase: "rendering",
      fraction: workFraction(r, durationSec, fps),
      etaSec: etaSeconds(r.outMs, totalMs, r.speed),
      speed: r.speed,
      frame: r.frame,
      bytes: r.bytes,
      position: r.outMs,
    });
  });
}

function sequenceProgressReporter(
  steps: readonly ProgressStep[],
  fps?: number,
): (chunk: string) => void {
  if (segmentedProgress(steps, fps, new Map()) !== null)
    // A long export made in segments is one run with one bar: no step of it is reported as a part (exportTimeLeft.ts reads the segments'
    // pace from its first picture, and the card says what a render in one go says).
    return segmentedReader(steps.length, new Map(), (said, report) =>
      publishSegmented(steps, fps, said, report),
    );
  const durations = steps.map((step) => step.duration);
  const totalMs = durations.reduce((total, duration) => total + duration * 1000, 0);
  return createSequenceProgressReader(durations, (report) => {
    useExportJob.getState().update({
      phase: "rendering",
      fraction: progressFraction(report.outMs, totalMs),
      etaSec: etaSeconds(report.outMs, totalMs, report.speed),
      speed: report.speed,
      frame: report.frame,
      bytes: report.bytes,
      position: report.outMs,
      step: report.step ?? null,
      steps: report.steps ?? null,
    });
  });
}

/** What one step of a render made in steps makes, as its bar reads it: a long export made in segments (exportSegments.ts) has the export's
 *  continuous sound (`audio`), its segments (`segment`) and, last, the join that copies the segments into the file and encodes the sound
 *  (`join`). The steps of every other render carry none, and their bar is read as it always was. */
export type StepRole = "audio" | "segment" | "join";

const STEP_ROLES: readonly StepRole[] = ["audio", "segment", "join"];

/** One step of a render made in steps as its bar reads it: the length of what it makes, in seconds, and what it makes. */
export interface ProgressStep {
  readonly duration: number;
  readonly role?: StepRole;
}

/** What one step of a segmented export has said of itself so far: the most pictures and output time its reports gave, its pace in its latest
 *  report, and whether it is over (its last block said so, or the app process told a page that joined the export late). A step that started
 *  and has said nothing yet has made nothing. */
export interface StepProgress {
  readonly frame: number;
  readonly outMs: number;
  readonly speed: number;
  readonly over: boolean;
}

/** The share of a segmented export's bar its join takes, after the last segment's last picture: the join copies the pictures into the file and
 *  encodes the sound. It is the share of the export's time, from its first picture, the join took in the 10-minute replays through the app
 *  process with two segments at a time (art-daddy/backlog#474, 10 Dec 2026, the lab PC's AMD chip on a busy PC: 0.108 and 0.089), so the bar
 *  moves at one pace from the first picture to the file and the time left read from it counts the join for as long as it lasts. One segment
 *  at a time the join took 0.074, and the time left comes out a little long, not short. With it the last picture starts "Finishing"
 *  (exportTimeLeft.ts `FINISHING_FROM`). */
export const JOIN_SHARE = 0.1;

/** The steps of a render made in steps as its bar reads them: each one's length and what it makes. A segmented export's join is its `args`, run
 *  after its steps with no role of its own (the page that runs the plan) or named `join` (the job's record, ExportJobPlan `stepRoles`): the last
 *  step of a list that has segments is the join. A role this build does not know is none. */
export function progressStepsOf(
  steps: readonly { readonly duration: number; readonly role?: unknown }[],
): ProgressStep[] {
  const known = (role: unknown): StepRole | undefined => STEP_ROLES.find((one) => one === role);
  const segmented = steps.some((step) => known(step.role) === "segment");
  return steps.map((step, index) => {
    const role = known(step.role) ?? (segmented && index === steps.length - 1 ? "join" : undefined);
    return role ? { duration: step.duration, role } : { duration: step.duration };
  });
}

/** Where a segmented export stands, from what each of its steps has said so far (`said`, by the step's index), or null for steps that are not a
 *  segmented export's (no segment, or segments of no length). Pure.
 *
 *  One bar over all the steps: the segments carry it, all but the join's share, each by the pictures it makes (its frames against the frames of
 *  all the segments, or its seconds where the rate is not known); the last segment's pictures include the end card's, which the join's length
 *  counts. The join takes the rest. The sound makes no picture and moves the bar nothing, as a one-pass render's sound moves nothing before its
 *  first picture (`workFraction`): the share a person is shown is the pictures made, and the pace the time left is read from (exportTimeLeft.ts)
 *  is the segments' own. A step that is over counts in full, and so does every step before a join that started (the app process starts the join
 *  only once all of them ended well). The steps may run one after another or side by side.
 *
 *  `pictures` is how many the segments have made, where the rate is known, and `made` their share of all the segments' pictures, unweighted:
 *  what the export has produced, as the restart's quarter rule reads it (exportRestart.ts `producedFraction`), 1 from the last picture on and
 *  through the join, which makes none; the bar is not that share, since it keeps the join's. `etaSec` is the time left at the pace the running
 *  steps report (the render's own raw pace, which the slow banner reads): the rest of the bar at the running segments' speeds together, or the
 *  rest of the join at its own; none while no segment and no join runs. */
export function segmentedProgress(
  steps: readonly ProgressStep[],
  fps: number | undefined,
  said: ReadonlyMap<number, StepProgress>,
): { fraction: number; made: number; pictures: number | null; etaSec: number | null } | null {
  const seconds = (i: number): number => {
    const duration = steps[i].duration;
    return Number.isFinite(duration) && duration > 0 ? duration : 0;
  };
  const indices = steps.map((_, i) => i);
  const segments = indices.filter((i) => steps[i].role === "segment");
  const joins = indices.filter((i) => steps[i].role === "join");
  const segmentSeconds = segments.reduce((total, i) => total + seconds(i), 0);
  if (!(segmentSeconds > 0)) return null;
  // The last segment draws the end card: the join's length counts it, and the segments' lengths may not.
  const endCard = joins.length ? Math.max(0, seconds(joins[joins.length - 1]) - segmentSeconds) : 0;
  const lastSegment = segments[segments.length - 1];
  const lengthOf = (i: number): number => seconds(i) + (i === lastSegment ? endCard : 0);
  const byFrame = fps !== undefined && Number.isFinite(fps) && fps > 0;
  const sizeOf = (i: number): number =>
    byFrame ? Math.round(lengthOf(i) * (fps as number)) : lengthOf(i) * 1000;
  const all = segments.reduce((total, i) => total + sizeOf(i), 0);
  if (!(all > 0)) return null;
  const carried = joins.length ? 1 - JOIN_SHARE : 1;
  const started = joins.filter((i) => said.has(i));
  const overBefore = started.length ? Math.min(...started) : 0;
  let pictures = 0;
  let joined = 0;
  let speed = 0;
  let joining: StepProgress | null = null;
  let joinMs = 0;
  for (const i of indices) {
    const step = said.get(i);
    const over = i < overBefore || step?.over === true;
    const frame = step && Number.isFinite(step.frame) ? Math.max(0, step.frame) : 0;
    const outMs = step && Number.isFinite(step.outMs) ? Math.max(0, step.outMs) : 0;
    if (steps[i].role === "segment") {
      const size = sizeOf(i);
      pictures += over ? size : Math.min(size, byFrame ? frame : outMs);
      if (step && !over && Number.isFinite(step.speed) && step.speed > 0) speed += step.speed;
    } else if (steps[i].role === "join") {
      const total = seconds(i) * 1000;
      joined += over ? 1 : total > 0 ? Math.min(1, outMs / total) : 0;
      if (step && !over) {
        joining = step;
        joinMs = total;
      }
    }
  }
  // Summed whole, so that every picture made and the join ended give a full bar, not one short of it by a rounding.
  const fraction = Math.min(
    1,
    Math.max(
      0,
      carried * (pictures / all) + (joins.length ? JOIN_SHARE * (joined / joins.length) : 0),
    ),
  );
  // The whole bar in seconds at the segments' pace: their own seconds, with the join's share counted at it.
  const totalMs = ((segmentSeconds + endCard) * 1000) / carried;
  const etaSec = joining
    ? etaSeconds(joining.outMs, joinMs, joining.speed)
    : speed > 0
      ? etaSeconds(fraction * totalMs, totalMs, speed)
      : null;
  return {
    fraction,
    made: Math.min(1, pictures / all),
    pictures: byFrame ? pictures : null,
    etaSec,
  };
}

/** What the card, the Export dialog and the assistant's list are told of a segmented export, from what its steps have said: its one bar, the
 *  share of its pictures made beside it (the restart reads that one), the pace and the time left `segmentedProgress` reads, and no part. */
function publishSegmented(
  steps: readonly ProgressStep[],
  fps: number | undefined,
  said: ReadonlyMap<number, StepProgress>,
  report: Pick<RenderProgress, "speed" | "frame" | "bytes">,
): void {
  const at = segmentedProgress(steps, fps, said);
  if (!at) return;
  useExportJob.getState().update({
    phase: "rendering",
    fraction: at.fraction,
    made: at.made,
    etaSec: at.etaSec,
    speed: report.speed,
    frame: at.pictures ?? report.frame,
    bytes: report.bytes,
    position: [...said.values()].reduce((total, step) => total + step.outMs, 0),
    step: null,
    steps: null,
  });
}

/** The reader of a segmented export's output, which may be several steps' at once (ffmpegProgress.ts `createSteppedReader`): each step's
 *  `-progress` blocks go to that step's own parser (which takes out the app process's own beats), a step's mark says it started, and what every
 *  step has said so far goes to `onSaid` after each block. `seeds` are what a page that joined the export late was told each step had said
 *  (`joinedSegmentsReporter`; none for the page that started it): a step's later reports move it on from there. A step past the plan's is no
 *  step of it. */
function segmentedReader(
  count: number,
  seeds: ReadonlyMap<number, StepProgress>,
  onSaid: (said: ReadonlyMap<number, StepProgress>, report: RenderProgress) => void,
): (chunk: string) => void {
  const said = new Map<number, StepProgress>();
  for (const [step, seed] of seeds)
    if (Number.isInteger(step) && step >= 0 && step < count) said.set(step, { ...seed });
  return createSteppedReader(
    (step) =>
      step < count
        ? createProgressReader((report) => {
            const before = said.get(step);
            said.set(step, {
              frame: Math.max(before?.frame ?? 0, report.frame),
              outMs: Math.max(before?.outMs ?? 0, report.outMs),
              speed: report.speed,
              over: before?.over === true || report.done,
            });
            onSaid(said, report);
          })
        : () => {},
    (step) => {
      if (step < count && !said.has(step))
        said.set(step, { frame: 0, outMs: 0, speed: 0, over: false });
    },
  );
}

/** What a reporter of a job's progress reads of its plan (ExportJobPlan, as the job keeps it). */
type ProgressPlan = Pick<ExportJobPlan, "duration" | "stepDurations"> & {
  /** What each of `stepDurations` makes (ExportJobPlan `stepRoles`): a segmented export's. */
  stepRoles?: readonly unknown[];
  output?: Pick<ExportJobPlan["output"], "fps">;
};

const progressStepsOfPlan = (plan: ProgressPlan): ProgressStep[] =>
  progressStepsOf(
    (plan.stepDurations ?? []).map((duration, index) => ({
      duration,
      role: plan.stepRoles?.[index],
    })),
  );

export function exportProgressReporter(plan: ProgressPlan): (chunk: string) => void {
  return plan.stepDurations
    ? sequenceProgressReporter(progressStepsOfPlan(plan), plan.output?.fps)
    : progressReporter(plan.duration, plan.output?.fps);
}

/** A step mark at the start of a line, as the app process prints it (ffmpegProgress.ts `createSteppedReader` reads the same). */
const FIRST_STEP_MARK = /(?:^|\n)artdaddy_step=\d+\r?\n/;

/** The reporter of a long export made in segments for a page that takes it over while it runs (exportQueue.ts `joinedProgressReader`), already
 *  told where the export stands, or null for a plan that is not a segmented export's. The page is told once, as one report, and reads on from
 *  there: every step the app process says is over counts in full (each step below the one it is at, `step`, and each it names done while steps
 *  run side by side, `done`), and each other step its newest report in what the app process kept of the job's output (`tail`), read by the
 *  mark the app process prints before each step's text. Not the reports as they came: read in one instant they would be minutes of progress
 *  made in no time, and a step left uncounted until its next report would jump by everything it made before the page came; either is old
 *  progress taken for new, which the time left (exportTimeLeft.ts) would be read from. Text before the first mark is no step's when there is a
 *  mark (steps side by side mark every chunk, and one after another it is an earlier step's, which is over); with none, it is the step the app
 *  process is at. */
export function joinedSegmentsReporter(
  plan: ProgressPlan,
  joined: { readonly step: number; readonly done: readonly number[]; readonly tail: string },
): ((chunk: string) => void) | null {
  if (!plan.stepDurations) return null;
  const steps = progressStepsOfPlan(plan);
  const fps = plan.output?.fps;
  if (segmentedProgress(steps, fps, new Map()) === null) return null;
  const latest = new Map<number, RenderProgress>();
  const kept: { newest: RenderProgress | null } = { newest: null };
  const first = FIRST_STEP_MARK.exec(joined.tail);
  createSteppedReader((step) =>
    createProgressReader((report) => {
      latest.set(step, report);
      kept.newest = report;
    }),
  )(
    first
      ? joined.tail.slice(first[0].startsWith("\n") ? first.index + 1 : first.index)
      : `artdaddy_step=${joined.step}\n${joined.tail}`,
  );
  const over = new Set(joined.done);
  const seeds = new Map<number, StepProgress>();
  steps.forEach((_, index) => {
    const report = latest.get(index);
    const ended = index < joined.step || over.has(index) || report?.done === true;
    if (!report && !ended) return;
    seeds.set(index, {
      frame: report?.frame ?? 0,
      outMs: report?.outMs ?? 0,
      speed: report?.speed ?? 0,
      over: ended,
    });
  });
  const publish = (
    said: ReadonlyMap<number, StepProgress>,
    report: Pick<RenderProgress, "speed" | "frame" | "bytes">,
  ) => publishSegmented(steps, fps, said, report);
  if (seeds.size > 0) publish(seeds, kept.newest ?? { speed: 0, frame: 0, bytes: 0 });
  const read = segmentedReader(steps.length, seeds, publish);
  // The output goes on where the kept output stops: in the step that printed its last whole block (one step after another, and in the join, a
  // step's text carries its mark only once, at its start), with whatever it holds of a block not yet whole. No whole block is read again here.
  const ends = [...joined.tail.matchAll(/^progress=[^\r\n]*\r?\n/gm)];
  const lastEnd = ends.length > 0 ? ends[ends.length - 1] : null;
  const cut = lastEnd ? (lastEnd.index ?? 0) + lastEnd[0].length : 0;
  const marks = [...joined.tail.slice(0, cut).matchAll(/(?:^|\n)artdaddy_step=(\d+)\r?\n/g)];
  const goingOn = marks.length ? Number(marks[marks.length - 1][1]) : joined.step;
  read(`artdaddy_step=${goingOn}\n${joined.tail.slice(cut)}`);
  return read;
}

/** Clips whose media is still being generated, or whose generation failed. A render cannot
 *  encode what is not on disk, so it must refuse and NAME them: skipping them ships a video with
 *  holes the user may not notice until after they publish it. */
export async function unresolvedMediaBlockers(
  store: Pick<ProjectStoreAccess, "listClips">,
  timeline: Timeline,
): Promise<{ clip_id: string; media_ref: string; status: string; error?: string }[]> {
  const unresolved = new Map<string, { status: string; error?: string }>();
  for (const row of await store.listClips()) {
    const status = typeof row.status === "string" ? row.status : "";
    if (status === "generating" || status === "failed")
      unresolved.set(row.id, {
        status,
        error: typeof row.error === "string" ? row.error : undefined,
      });
  }
  if (!unresolved.size) return [];
  const out: { clip_id: string; media_ref: string; status: string; error?: string }[] = [];
  for (const track of timeline.tracks ?? []) {
    for (const clip of track.clips ?? []) {
      const ref = typeof clip.media_ref === "string" ? clip.media_ref : "";
      const hit = ref ? unresolved.get(ref) : undefined;
      if (hit) out.push({ clip_id: String(clip.id ?? ""), media_ref: ref, ...hit });
    }
  }
  return out;
}

/** Everything that can REFUSE an export: loading, validation, unresolved media, an empty
 *  timeline, branding. Split from the encode so a submitted export still fails IN THE TURN
 *  that asked for it — a preflight error the agent only learns a minute later is useless.
 *  `routing` is given by the `export` tool for a whole-timeline deliverable: Quality or Fast is decided after the project is read and before the plan is built
 *  (`processor` says this is a start again on the processor, after the graphics chip failed; `again` that it is a start again at all, the card's Try
 *  again or the app's own restart, whose wait for the chip's test is not the dialog's to say). */
async function prepareRender(
  ctx: ClientToolContext,
  outPath: string,
  kind: "deliverable" | "working",
  options: ExportOptions = {},
  routing?: { args: Args; processor: boolean; again?: boolean },
  kept?: BrandingSwitches,
): Promise<
  | { ok: false; result: Result }
  | {
      ok: true;
      plan: RenderPlan;
      branding?: Branding;
      admission: RenderAdmission;
      route?: RouteOutcome;
      /** `ctx` as the plan was built: with the Quality or Fast slot a plain call was given. */
      ctx: ClientToolContext;
    }
> {
  const r = await loadForRender(
    ctx,
    kind,
    options.mode,
    routing && !routing.again ? signInWaitSaid(ctx) : undefined,
    kept,
  );
  if (!r.ok) return r;
  // A plain call's Quality or Fast start (exportItems.ts), read from the same snapshot this render is built from.
  const start = routing && !routing.again ? await ctx.plainStart?.(ctx, r.raw) : undefined;
  if (start && "reply" in start) return { ok: false, result: start.reply };
  const chosen = start ? withRoute(ctx, start.route) : ctx;
  const routed = routing && kind === "deliverable" ? decideRoute(chosen, routing.args) : null;
  // A Fast export asks for Fast's encoder, except that a start again on the processor keeps the processor's own and Fast's size, rate and quality.
  const request: ModeRequest = routed?.quick ? (routing?.processor ? "full" : "quick") : r.request;
  const picked = await encoderOptions(
    ctx,
    { ...r, request },
    options,
    kind,
    routed?.quick ?? undefined,
    routing && !routing.again ? chipWaitSaid(ctx) : undefined,
  );
  const built: ExportOptions = {
    ...options,
    engine: r.engine,
    ...picked,
    branding: r.branding,
    // Fast draws the whole timeline at the size it delivers, from the start (art-daddy/backlog#609): on the chip and on the processor alike.
    ...(routed?.quick ? { drawSmall: true } : {}),
    // Read once, here, for a deliverable: the processor's x264 draws a long export in segments only on a PC with enough logical processors
    // (exportSegments.ts SEGMENT_X264_MIN_PROCESSORS, art-daddy/backlog#606), and every rebuild of the plan keeps this reading.
    ...(kind === "deliverable" ? { processors: logicalProcessors() } : {}),
  };
  // A working render is a frame source nobody watches: it keeps 0.27.0's recipe. A deliverable gets the lean render paths.
  const plan =
    kind === "deliverable"
      ? await buildLeanRenderCommand(ctx, r.seconds, outPath, built)
      : buildRenderCommand(r.seconds, outPath, built);
  if (r.warnings.length) plan.warnings.push(...r.warnings);
  return {
    ok: true,
    plan,
    admission: r.admission,
    ...(r.branding ? { branding: r.branding } : {}),
    ...(routed ? { route: routed } : {}),
    ctx: chosen,
  };
}

/** Build an export's plan with the lean render paths (leanOptions.ts): the six switches as they stand now and, when the builder needs ffmpeg to tell it
 *  something before it can take a lean path (the pre-scaled size of a picture that zooms: the zoom mask's box, or the size of the one frame a held
 *  picture would keep), one round of answers and a second build. Every answer that does not come leaves its clip on 0.27.0's recipe (counted as
 *  unknown). The same round reads again the sources of a long export the chip encodes in segments whose joins may move onto the key frame grid
 *  (`joinsMayMove`): the joins move only by that read, and a source not read in time keeps today's parts. A plan whose switches that ask (zoom,
 *  stills) are off and that asks no colour is built once and asks nothing. */
export async function buildLeanRenderCommand(
  ctx: Pick<ClientToolContext, "runner" | "signal">,
  raw: Timeline,
  outPath: string,
  options: ExportOptions,
): Promise<RenderPlan> {
  // A Try again after a failure of an export that ran a lean fix: 0.27.0's recipe for everything, nothing asked and nothing counted.
  if (options.lean?.plain)
    return buildRenderCommand(raw, outPath, { ...options, lean: { plain: true } });
  const flags = readLeanFlags();
  const asked: LeanOptions = { ...flags, requests: [], spanAsks: [], colourAsks: [] };
  const first = buildRenderCommand(raw, outPath, { ...options, lean: asked });
  const requests: LeanProbeRequest[] = asked.requests ?? [];
  const asks = asked.spanAsks ?? [];
  const colourAsks = asked.colourAsks ?? [];
  if (requests.length === 0 && asks.length === 0 && colourAsks.length === 0) return first;
  // The colour of the sources the joins would move by is read alongside the other reads, so it adds little to the export's preparation; then
  // the lean paths' own questions, then fix 4's (joinSpans.ts). Each read has its own deadline, and a source left unread is drawn as before. Each
  // read ends at its deadline or at the export's Cancel, whatever its probes are doing (decodedFrames.ts, leanProbe.ts, sourceFacts.ts); none
  // throws.
  const reading = colourAsks.length
    ? readFramesNow(ctx.runner, colourAsks, ctx.signal)
    : Promise.resolve(new Map<string, DecodedFrameFacts>());
  const probed = requests.length
    ? await probeLean(ctx.runner, requests, ctx.signal)
    : new Map<string, LeanProbed>();
  const opaque = asks.length
    ? await opaqueSources(ctx.runner, asks, ctx.signal)
    : new Map<string, boolean>();
  const colour = await reading;
  // A cancelled export is not built again: it is refused as cancelled when it is handed to the queue (exportQueue.ts).
  if (ctx.signal?.aborted || (probed.size === 0 && opaque.size === 0 && colour.size === 0))
    return first;
  return buildRenderCommand(raw, outPath, {
    ...options,
    lean: {
      ...flags,
      ...(probed.size ? { probed } : {}),
      ...(opaque.size ? { opaque } : {}),
      ...(colour.size ? { colour } : {}),
    },
  });
}

/** Fix 4 (joinSpans.ts): whether each source decodes without see-through areas, read by the app's one reader of that (sourceFacts.ts, ffprobe's
 *  pixel format), a few at a time and for at most `deadlineMs` in all: a source it could not read in time is left out, and drawn as before.
 *  The reads are reads of the export's preparation (exportReads.ts `readForExport`) under one stop, the deadline or the export's Cancel
 *  (`cancel`, required), whichever comes first: it reaches every probe (the runner stops its process) and ends the read at once; no probe is
 *  waited for past it, and an answer that comes after it is left out. */
export async function opaqueSources(
  runner: ClientToolContext["runner"],
  paths: readonly string[],
  cancel: AbortSignal | undefined,
  deadlineMs: number = PROBE_DEADLINE_MS,
): Promise<Map<string, boolean>> {
  const deadline = readDeadline(deadlineMs);
  try {
    const facts = await readSourceFacts(runner, paths, { deadline: deadline.signal, cancel });
    const opaque = new Map<string, boolean>();
    for (const [path, fact] of facts)
      if (fact.kind !== "audio" && fact.hasAlpha !== null) opaque.set(path, !fact.hasAlpha);
    return opaque;
  } finally {
    deadline.done();
  }
}

/** What the person picked in the Export dialog, as a request: nothing picked is the app's own rule. */
function requestOf(mode: ExportMode | undefined): ModeRequest {
  return mode === "fast" ? "fast" : mode === "quality" ? "full" : "auto";
}

/** The Export dialog says the same while its export waits for the check of the saved sign-in, which decides what it carries (art-daddy/backlog#1143). The
 *  same export is told as for the chip's test: the dialog's own. */
function signInWaitSaid(ctx: ClientToolContext): ((waiting: boolean) => void) | undefined {
  return exportVia(ctx) === "menu"
    ? (waiting) => useExportJob.getState().setCheckingSignIn(waiting)
    : undefined;
}

/** An export started from the Export dialog says there while it waits for a chip's test before it is queued (art-daddy/backlog#750): the dialog's own job follows
 *  it then, and the store keeps the words to that moment (store/exportJob.ts `saysCheckingChip`). The chat and MCP have no such line. Only the dialog's own
 *  export is told (prepareRender): a Try again or the app's own restart reads as the menu here, as it does for the Mode row below (its context is the detached
 *  one, with no chat turn), but it is another export, and its wait must neither set nor clear the dialog's words. */
function chipWaitSaid(ctx: ClientToolContext): ((waiting: boolean) => void) | undefined {
  return exportVia(ctx) === "menu"
    ? (waiting) => useExportJob.getState().setCheckingChip(waiting)
    : undefined;
}

/** The encoder part of an export's options (exportChoice.ts), decided now that the project is loaded: what the person
 *  picked in the Export dialog if they picked, else the app's own rule, the same one for the menu, the chat and MCP. A
 *  working render is a frame source nobody watches and stays on the processor. Never refuses an export: a chip that
 *  cannot be used is the processor. For a Fast export (`quick`) the size, the rate and the quality are composed first, exactly
 *  as the person could have typed them and only where they were not set, and the encoder is then chosen for the picture that will
 *  really be delivered; the composed values are returned beside it, and only the ones that changed. `onWait` is told while the
 *  export waits for the chip's test (exportChoice.ts `ChoiceInput.onWait`). */
export async function encoderOptions(
  ctx: ClientToolContext,
  loaded: { seconds: Timeline; request: ModeRequest },
  options: ExportOptions,
  kind: "deliverable" | "working" = "deliverable",
  quick?: { explicit: ExplicitSettings },
  onWait?: (waiting: boolean) => void,
): Promise<
  Pick<
    ExportOptions,
    "mode" | "chip" | "faster" | "choice" | "choiceBefore" | "resolution" | "fps" | "quality"
  >
> {
  if (kind === "working") return { mode: "quality" };
  const workload = summarizeRenderWorkload(loaded.seconds, options.range, options.maxDurationSec);
  const composed = quick
    ? quickSettings({
        canvas: workload,
        requested: { resolution: options.resolution, fps: options.fps, quality: options.quality },
        explicit: quick.explicit,
      })
    : null;
  const resolution = composed?.changedSize ? composed.resolution : options.resolution;
  const fps = composed?.changedFps ? composed.fps : options.fps;
  const quality = composed?.changedQuality ? composed.quality : options.quality;
  const decision = await decideExportEncoder({
    request: loaded.request,
    ...(onWait ? { onWait } : {}),
    workload,
    settings: { resolution, quality, fps },
    history: useExportJob.getState().calibrations,
    signal: ctx.signal,
    ...(options.chipOff ? { chipOff: true } : {}),
  });
  // The row is shown only in the Export dialog, and only where the dialog drew it: an export from the chat or MCP never saw it, and the dialog leaves it out
  // where the Graphics chip row is drawn (ExportDialog.tsx tells the store which it was when Export is pressed). An export that did not start in the dialog
  // has nothing from it, and claims as it always did.
  const shown =
    exportVia(ctx) === "menu" &&
    decision.showRow &&
    useExportJob.getState().modeRowOnScreen !== false
      ? decision.defaultMode === "fast"
        ? ("fast" as const)
        : ("full" as const)
      : undefined;
  return {
    mode: decision.mode,
    ...(decision.chip ? { chip: decision.chip } : {}),
    ...(decision.faster ? { faster: true } : {}),
    choice: { ...decision.facts, ...(shown ? { shown } : {}) },
    ...(decision.before
      ? {
          choiceBefore: {
            ...(decision.before.faster ? { faster: true as const } : {}),
            choice: { ...decision.before.facts, ...(shown ? { shown } : {}) },
          },
        }
      : {}),
    ...(composed?.changedSize ? { resolution } : {}),
    ...(composed?.changedFps ? { fps } : {}),
    ...(composed?.changedQuality ? { quality } : {}),
  };
}

/** The timeline as a render reads it, once: validated, its media resolved, branding measured.
 *  Several plans may be built from one load (a clip each), all from the same snapshot. */
export async function loadForRender(
  ctx: ClientToolContext,
  kind: "deliverable" | "working",
  requestedMode?: ExportMode,
  onSignInWait?: (waiting: boolean) => void,
  kept?: BrandingSwitches,
): Promise<
  | { ok: false; result: Result }
  | {
      ok: true;
      /** The snapshot as it was read, in frames; `seconds` is the same one. */
      raw: Timeline;
      seconds: Timeline;
      branding?: Branding;
      warnings: string[];
      admission: RenderAdmission;
      engine: ExportEngine;
      /** What the person asked for in the Export dialog: `auto` for every other way an export starts. */
      request: ModeRequest;
    }
> {
  const engine: ExportEngine =
    kind === "deliverable" ? useExportJob.getState().engine : "file-sequence-v1";
  const request: ModeRequest =
    kind === "deliverable" ? requestOf(requestedMode ?? ctx.exportMode) : "full";
  if (engine === "partition-pipes-v1") {
    try {
      if (!(await jobSupervisor())?.delivery)
        return {
          ok: false,
          result: {
            ok: false,
            error:
              "streaming export requires the matching native job supervisor; select Standard to switch back",
          },
        };
    } catch (error) {
      return { ok: false, result: { ok: false, error: String(error) } };
    }
  }
  let raw: Timeline;
  let admission: RenderAdmission;
  try {
    // The snapshot waits on the project's gate, then on the read of its timeline under the gate's lease: waits of the export's start,
    // which its Cancel ends with no deadline (exportReads.ts `checkForExport`). The read is raced inside the lease too, so a Cancel lets go
    // of the project's gate at once, whatever the read still waits on. The gate's own fences (the session, the lease's check) stay.
    const captured = await checkForExport(ctx.signal, () =>
      runProjectMutation(
        ctx.store.projectDir,
        "capture export snapshot",
        async (document, lease) => {
          if (!ctx.store.sessionLive())
            throw new Error("project session ended before export snapshot admission");
          const timeline = await checkForExport(ctx.signal, () => loadTimeline(ctx.store));
          lease?.assertCanCommit();
          return {
            timeline,
            admission: {
              version: 1 as const,
              projectDir: ctx.store.projectDir,
              projectId: document ? String(document.id) : projectIdOfDir(ctx.store.projectDir),
              documentSessionId: document ? String(document.sessionId) : null,
              projectRevision: lease?.baseRevision ?? null,
            },
          };
        },
        { origin: ctx.origin, signal: ctx.signal },
      ),
    );
    raw = captured.timeline;
    admission = { ...captured.admission, snapshotSha256: await renderFingerprint(raw) };
  } catch (e) {
    // The project's gate refuses a snapshot whose export was cancelled: that is a cancel, never a timeline that could not be read.
    if (ctx.signal?.aborted) throw new ExportCancelled();
    return {
      ok: false,
      result: { ok: false, error: timelineUnreadable(String(e)) },
    };
  }
  const errors = validateTimeline(raw);
  if (errors.length) {
    return {
      ok: false,
      result: {
        ok: false,
        error: "timeline preflight failed — fix these before render",
        preflight_errors: errors.slice(0, 20),
      },
    };
  }
  // Before any work: a clip whose media is still generating has nothing to encode. Refusing here
  // covers the agent's export, the menu's Save As and the working render alike, because all three
  // land on this function. The library's catalog is read for it, a check its Cancel ends.
  const unresolved = await checkForExport(ctx.signal, () =>
    unresolvedMediaBlockers(ctx.store, raw),
  );
  if (unresolved.length) {
    const names = unresolved.map((u) => u.clip_id || u.media_ref).join(", ");
    const stillGoing = unresolved.some((u) => u.status === "generating");
    return {
      ok: false,
      result: {
        ok: false,
        error: stillGoing
          ? `still generating — ${names} ${unresolved.length === 1 ? "is" : "are"} not ready yet. Export once it finishes.`
          : `generation failed for ${names}; replace or remove ${unresolved.length === 1 ? "it" : "them"} before exporting.`,
        unresolved_media: unresolved,
      },
    };
  }
  const seconds = toSecondsView(raw);
  const duration = canvasDuration(seconds);
  if (duration <= 0)
    return {
      ok: false,
      result: { ok: false, error: "timeline is empty — add clips before rendering" },
    };

  const extraWarnings: string[] = await resolveExportSources(ctx, seconds);
  // What each video source decodes to, for the decoder budget of the export's command, and its colour, by which a segmented export may ask to
  // cut its parts on the key frame grid (decodedFrames.ts, `joinsMayMove`; the cut itself moves only by a read of its own): a deliverable only,
  // the one build that is planned under a memory ceiling. In the same time, which of its clips meet a change of their file's picture
  // (pictureChanges.ts).
  if (kind === "deliverable") {
    const reads = readDeadline();
    const stop = { deadline: reads.signal, cancel: ctx.signal };
    try {
      await Promise.all([
        noteDecodedFrames(ctx, seconds, stop),
        notePictureChanges(ctx, seconds, stop),
      ]);
    } finally {
      reads.done();
    }
  }

  let branding: Branding | undefined;
  if (kind === "deliverable") {
    const b = await exportBranding(
      ctx.store,
      ctx.runner,
      seconds.canvas,
      ctx.signal,
      ctx.work,
      onSignInWait,
      kept,
    );
    branding = b.branding ?? undefined;
    if (b.warning) extraWarnings.push(b.warning);
  }
  return {
    ok: true,
    raw,
    seconds,
    warnings: extraWarnings,
    admission,
    engine,
    request,
    ...(branding ? { branding } : {}),
  };
}

/** Run a prepared plan and validate the encoded artifact before any caller may commit it. */
async function executeRender(
  ctx: ClientToolContext,
  plan: RenderPlan,
  outPath: string,
): Promise<Result> {
  const r = await runRenderPlan(ctx, plan);
  return validateRendered(ctx, plan, outPath, r);
}

export function renderContractError(
  plan: Pick<
    RenderPlan,
    | "contractVersion"
    | "duration"
    | "output"
    | "frame"
    | "audioExpected"
    | "audioMustSpanVideo"
    | "transport"
  >,
): string | null {
  if (
    plan.contractVersion !== RENDER_CONTRACT_VERSION ||
    typeof plan.audioExpected !== "boolean" ||
    (plan.transport !== undefined && plan.transport !== "partition-pipes-v1")
  ) {
    return "unsupported render contract; export again with the current client";
  }
  const frames = plan.duration * plan.output?.fps;
  if (
    typeof plan.frame !== "boolean" ||
    typeof plan.audioMustSpanVideo !== "boolean" ||
    !plan.output ||
    !Number.isFinite(plan.duration) ||
    plan.duration <= 0 ||
    !Number.isSafeInteger(plan.output.width) ||
    plan.output.width <= 0 ||
    !Number.isSafeInteger(plan.output.height) ||
    plan.output.height <= 0 ||
    !Number.isFinite(plan.output.fps) ||
    plan.output.fps <= 0 ||
    !Number.isFinite(frames) ||
    frames <= 0 ||
    frames > Number.MAX_SAFE_INTEGER ||
    (plan.frame && (plan.audioExpected || plan.audioMustSpanVideo)) ||
    (plan.audioMustSpanVideo && !plan.audioExpected)
  ) {
    return "rendered artifact has no supported output contract; export again with the current client";
  }
  return null;
}

/** What an export job records about its plan, so a page that did not start it can finish it. */
export interface ExportJobPlan {
  contractVersion: number;
  selection?: BackendSelection;
  transport?: RenderPlan["transport"];
  duration: number;
  output: RenderPlan["output"];
  frame: boolean;
  stepDurations?: number[];
  /** What each command of a segmented export makes (exportSegments.ts), in the order of `stepDurations`: its continuous sound, its segments, and
   *  the join last. Absent on every other export. */
  stepRoles?: Array<"audio" | "segment" | "join">;
  audioMustSpanVideo: boolean;
  audioExpected: boolean;
  warnings: string[];
  sources: { clipId: string; path: string }[];
  admission?: RenderAdmission;
  manifest?: { version: 1; snapshotSha256: string; requestSha256: string };
}

export interface RenderAdmission {
  version: 1;
  projectDir: string;
  projectId: string;
  documentSessionId: string | null;
  projectRevision: number | null;
  snapshotSha256: string;
}

async function renderFingerprint(value: unknown): Promise<string> {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  const hash = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** The end of an export whose ffmpeg the app process ran while no page was there (3h part 7): the
 *  same explanation and checks `executeRender` applies, from what the job recorded. The scratch dir
 *  its captions were staged in is removed here, since the page that staged it is gone. */
export async function finishRenderJob(
  ctx: ClientToolContext,
  job: { plan: ExportJobPlan; stagePath: string; scratch?: string | null },
  r: CommandResult,
): Promise<Result> {
  // Every command the end of an export starts is the export's own (the finished-file check, the explanation of a failure): the
  // app starts it owned by the app and at full speed (command.ts `exportRunner`, round 2 of #160's review).
  const exportCtx: ClientToolContext = { ...ctx, runner: exportRunner(ctx.runner) };
  try {
    const explained = await explainRenderExit(exportCtx, job.plan.sources, r, false);
    return await validateRendered(exportCtx, job.plan, job.stagePath, explained);
  } finally {
    const { jobSupervisor } = await import("../tools/jobSupervisor");
    if (job.scratch && !(await jobSupervisor())?.delivery)
      await ctx.store.remove(job.scratch).catch(() => undefined);
  }
}

/** The finished-file check counts every frame of the file and decodes a sample of it (finishedFileSample.ts: the start, the
 *  end and three spots between, each from its key frame and through its last frame; the owner's choice of 9 Dec 2026). The
 *  start is decoded as the check always decoded, without `+showall`, so a file whose first key frame is broken is refused as
 *  before; the spots and the end, reached by a seek, are decoded with it. ffprobe decodes on ONE thread unless told
 *  otherwise: `-threads 0` lets the decoder use the machine (7x faster on a 4K clip, the same frames decoded). A decoder
 *  that does not know the option fails loudly ("Option not found", exit 1). That case, and only that case, is retried once
 *  without it, so an older ffprobe on another platform can never turn a good export into a failed one. */
const VALIDATION_DECODE_THREADS = ["-threads", "0"] as const;
const OPTION_NOT_FOUND = /option not found|unrecognized option|unknown option/i;
/** What ffprobe says of bytes it cannot read as a film. Any other error (a file it could not open, too little memory, a crash, a
 *  stop) means that it did not check the file. */
const UNREADABLE_BYTES = /invalid data found when processing input|moov atom not found/i;

/** About the most of a failed render's text its record keeps. */
const FAILURE_TEXT_CHARS = 1500;

/** A failed render's text for its record: the whole text when it fits in {@link FAILURE_TEXT_CHARS}, as before. A longer
 *  one that carries the app process's own account of the failure (`causeAt`: the failure that happened first, with that
 *  worker's last lines; art-daddy/backlog#591) keeps the account whole, cut only when it alone is longer than the bound,
 *  and cuts what the workers printed before it to the room left. The plain cut keeps the text's start and its last 600
 *  characters, and an account longer than those lost its own start, which says which worker failed and how. */
function failureText(stderr: string): string {
  const text = stderr.trim();
  const at = causeAt(text);
  if (at <= 0 || text.length <= FAILURE_TEXT_CHARS) return stderrExcerpt(text, FAILURE_TEXT_CHARS);
  const cause = stderrExcerpt(text.slice(at), FAILURE_TEXT_CHARS);
  const before = stderrExcerpt(text.slice(0, at), Math.max(300, FAILURE_TEXT_CHARS - cause.length));
  return `${before}\n${cause}`;
}

/** Did ffmpeg produce a file the caller may commit? */
async function validateRendered(
  ctx: ClientToolContext,
  plan: Pick<
    RenderPlan,
    | "audioMustSpanVideo"
    | "audioExpected"
    | "warnings"
    | "duration"
    | "output"
    | "frame"
    | "contractVersion"
  >,
  outPath: string,
  r: CommandResult,
): Promise<Result> {
  const contractError = renderContractError(plan);
  if (contractError) return { ok: false, error: contractError, warnings: plan.warnings };
  // Did ffmpeg actually produce the file? `null` means the platform REFUSED TO SAY, which is
  // not the same as "no". Tauri's fs scope ($DATA/ArtDaddy, $DOWNLOAD, $HOME/**) THROWS for a path
  // outside it, and a Save As destination legitimately can be — another drive, a network share.
  // ffmpeg is a sidecar process and writes there fine; only this check is blocked. Treating the
  // refusal as absence reports "render failed" for a video sitting exactly where the user asked.
  // `existsSure` says so too when another program holds the file for a moment, where `exists` answers no.
  const produced = await ctx.store.existsSure(outPath).catch(() => null);
  if (r.code !== 0 || produced === false) {
    // Self-contained on purpose. It used to read "Read stderr_tail." and put the reason in a
    // SIBLING FIELD — which survives this return but not the export path, where the queue carries
    // only a string. Every export failure therefore reached the user as an instruction to read
    // something that was not there: `ffmpeg render failed (code=-22). Read stderr_tail.`
    const tail = stderrExcerpt(r.stderr);
    return {
      ok: false,
      error:
        `ffmpeg render failed (code=${r.code})` +
        (tail
          ? `: ${failureText(r.stderr)}`
          : produced === false
            ? ": it exited without writing the file and printed nothing."
            : ": it printed nothing."),
      stderr_tail: tail,
      warnings: plan.warnings,
    };
  }
  if (plan.frame !== true) {
    let probe: CommandResult;
    const stderrs: string[] = [];
    const spots = sampleSpots(plan.duration, plan.output.fps);
    // The count: every packet of the picture is read and none is decoded.
    const countArgs = [
      "-v",
      "error",
      "-count_packets",
      "-select_streams",
      "v",
      "-show_entries",
      "stream=codec_type,width,height,avg_frame_rate,nb_read_packets,duration:format=duration",
      "-of",
      "json",
      outPath,
    ];
    // A decode: every packet it reads must make a picture. The opening is decoded as the check always decoded the file, so a
    // picture before the file's first real key frame is not shown; the windows a seek reaches add `+showall`, which hands
    // on a picture whose reference lies before the key frame the seek found (an open group of pictures), as the decode of
    // every frame did once past the file's first key frame. So a picture short is a packet that does not decode at all.
    const decodeArgs = (
      threads: readonly string[],
      showAll: boolean,
      intervals: string | null,
    ): string[] => [
      "-v",
      "error",
      ...threads,
      ...(showAll ? ["-flags2", "+showall"] : []),
      "-count_frames",
      "-count_packets",
      "-select_streams",
      "v",
      ...(intervals ? ["-read_intervals", intervals] : []),
      "-show_entries",
      "stream=codec_type,nb_read_frames,nb_read_packets",
      "-of",
      "json",
      outPath,
    ];
    // What one run of ffprobe said about the file: what it printed, when it ran to its end (exit 0) and printed its list of the
    // file's streams as asked; otherwise null, and it said nothing about the picture. A start the system refused (the desktop
    // runner resolves it as code -1, tauri.ts `sidecar_run`), a run that ended with an error (stopped, crashed, or unable to open
    // the file) or printed nothing that reads as that list, is a check that could not be made (review 187-r3, round 8).
    const readOut = (
      result: CommandResult,
    ): {
      videos: Array<Record<string, unknown>>;
      format?: { duration?: string };
    } | null => {
      if (result.code !== 0) return null;
      try {
        const payload = JSON.parse(result.stdout) as {
          streams?: unknown;
          format?: { duration?: string };
        };
        if (!Array.isArray(payload?.streams)) return null;
        return {
          videos: (payload.streams as Array<Record<string, unknown>>).filter(
            (stream) => stream?.codec_type === "video",
          ),
          format: payload.format,
        };
      } catch {
        return null;
      }
    };
    try {
      probe = await ctx.runner.run("ffprobe", countArgs, ctx.signal);
    } catch (error) {
      return {
        ok: false,
        error: `rendered video could not be validated: ${error instanceof Error ? error.message : String(error)}`,
        checkNotMade: true,
        warnings: plan.warnings,
      };
    }
    let valid = false;
    // Whether the run that refused the file read its picture: ffprobe ran to its end and printed what it found, and what it found is
    // wrong. Only then is the refusal a thing the page saw of the picture (`checkFailed`); a check that could not be made refuses the
    // file the same, and says nothing of the picture.
    let seen = false;
    // Whether the run that refused the file did not check it at all (`checkNotMade`): the film is then kept for another try.
    let notMade = false;
    let detail = "ffprobe returned no usable video stream";
    if (probe.code === 0) {
      const counted = readOut(probe);
      if (!counted) {
        detail = "ffprobe returned malformed artifact metadata";
        notMade = true;
      } else {
        seen = true;
        const videos = counted.videos;
        const video = videos.length === 1 ? videos[0] : undefined;
        if (videos.length !== 1)
          detail = `ffprobe reported ${videos.length} video streams; expected exactly one`;
        if (video) {
          const rate = String(video.avg_frame_rate ?? "")
            .split("/")
            .map(Number);
          const fps = rate.length === 2 && rate[1] > 0 ? rate[0] / rate[1] : NaN;
          const frames = Number(video.nb_read_packets);
          const duration = Number(video.duration ?? counted.format?.duration);
          const expectedFrames = spots.frames;
          valid =
            Number(video.width) === plan.output.width &&
            Number(video.height) === plan.output.height &&
            Math.abs(fps - plan.output.fps) < 1e-6 &&
            frames === expectedFrames &&
            Number.isFinite(duration) &&
            Math.abs(duration - expectedFrames / plan.output.fps) <= 1 / plan.output.fps + 1e-6;
          detail =
            `ffprobe reported ${video.width}x${video.height}, ${frames} frames, ${fps} fps, ${duration}s; ` +
            `expected ${plan.output.width}x${plan.output.height}, ${expectedFrames} frames at ${plan.output.fps} fps`;
        }
      }
    } else {
      detail = `ffprobe failed (code=${probe.code}): ${stderrExcerpt(probe.stderr)}`;
      notMade = !UNREADABLE_BYTES.test(probe.stderr);
    }
    if (valid) {
      const unvalidated = (error: unknown): Result => ({
        ok: false,
        error: `rendered video could not be validated: ${error instanceof Error ? error.message : String(error)}`,
        checkNotMade: true,
        warnings: plan.warnings,
      });
      // Where the spots and the end are read from: one packet read after each seek names the key frame it finds. Any
      // answer that does not name them all leaves the plan to decode the whole file.
      let landings: number[] | null = null;
      if (spots.probe) {
        let found: CommandResult;
        try {
          found = await ctx.runner.run(
            "ffprobe",
            [
              "-v",
              "error",
              "-select_streams",
              "v",
              "-read_intervals",
              spots.probe,
              "-show_entries",
              "packet=pts_time",
              "-of",
              "json",
              outPath,
            ],
            ctx.signal,
          );
        } catch (error) {
          return unvalidated(error);
        }
        if (found.stderr) stderrs.push(found.stderr);
        if (found.code === 0) {
          try {
            const payload = JSON.parse(found.stdout) as { packets?: Array<{ pts_time?: unknown }> };
            landings = Array.isArray(payload.packets)
              ? payload.packets.map((packet) => Number(packet?.pts_time))
              : null;
          } catch {
            landings = null;
          }
        }
      }
      const sample = decodePlan(plan.duration, plan.output.fps, landings);
      const decodes = [
        {
          run: sample.opening,
          showAll: false,
          read: sample.opening.intervals ? "the start" : "the whole file",
        },
        ...(sample.seeked
          ? [{ run: sample.seeked, showAll: true, read: "the spots and the end" }]
          : []),
      ];
      for (const { run, showAll, read } of decodes) {
        let decoded: CommandResult;
        try {
          decoded = await ctx.runner.run(
            "ffprobe",
            decodeArgs(VALIDATION_DECODE_THREADS, showAll, run.intervals),
            ctx.signal,
          );
          if (decoded.code !== 0 && OPTION_NOT_FOUND.test(String(decoded.stderr ?? "")))
            decoded = await ctx.runner.run(
              "ffprobe",
              decodeArgs([], showAll, run.intervals),
              ctx.signal,
            );
        } catch (error) {
          return unvalidated(error);
        }
        if (decoded.stderr) stderrs.push(decoded.stderr);
        valid = false;
        seen = false;
        notMade = false;
        if (decoded.code === 0) {
          const counts = readOut(decoded);
          if (!counts) {
            detail = "ffprobe returned malformed decode counts";
            notMade = true;
          } else {
            seen = true;
            const videos = counts.videos;
            // ffprobe leaves the pictures out when it made none.
            const pictures = Number(videos[0]?.nb_read_frames ?? 0);
            const packets = Number(videos[0]?.nb_read_packets);
            valid =
              videos.length === 1 &&
              Number.isSafeInteger(packets) &&
              packets >= run.leastPackets &&
              pictures === packets;
            detail =
              `ffprobe decoded ${pictures} pictures of the ${packets} frames it read from ${read}` +
              (packets < run.leastPackets ? `, which hold at least ${run.leastPackets}` : "");
          }
        } else {
          detail = `ffprobe could not decode ${read} (code=${decoded.code}): ${stderrExcerpt(decoded.stderr)}`;
          notMade = !UNREADABLE_BYTES.test(decoded.stderr);
        }
        if (!valid) break;
      }
    }
    if (!valid)
      return {
        ok: false,
        error: `rendered video failed validation (${detail})`,
        stderr_tail: stderrExcerpt([r.stderr, probe.stderr, ...stderrs].filter(Boolean).join("\n")),
        // The finished file failed the check of its picture (its count, its size, its decode) when ffprobe read the picture and found it
        // wrong: a thing the page saw, which the one rule for a failure the graphics chip can cause reads (exportQueue.ts
        // `chipFailureOf`), never a word in a text. A check that could not be made (ffprobe refused its start, ended early, printed
        // nothing it could be read from) refuses the file all the same, and says nothing of its picture, so nothing of the chip.
        ...(seen ? { checkFailed: true } : {}),
        ...(notMade ? { checkNotMade: true } : {}),
        warnings: plan.warnings,
      };
  }
  if (!plan.frame) {
    let probe: CommandResult;
    try {
      probe = await ctx.runner.run(
        "ffprobe",
        [
          "-v",
          "error",
          "-show_entries",
          "stream=codec_type,duration:format=duration",
          "-of",
          "json",
          outPath,
        ],
        ctx.signal,
      );
    } catch (e) {
      return {
        ok: false,
        error: `rendered audio could not be validated: ${e instanceof Error ? e.message : String(e)}`,
        stderr_tail: stderrExcerpt(r.stderr),
        checkNotMade: true,
        warnings: plan.warnings,
      };
    }
    let videoDuration = NaN;
    let audioDuration = NaN;
    let audioPresent = false;
    let audioStreams = 0;
    let validPayload = false;
    // ffprobe printed its list of the file's streams.
    let listed = false;
    if (probe.code === 0) {
      try {
        const payload = JSON.parse(probe.stdout) as {
          streams?: Array<{ codec_type?: string; duration?: string }>;
          format?: { duration?: string };
        };
        listed = Array.isArray(payload.streams);
        const streams = Array.isArray(payload.streams) ? payload.streams : [];
        validPayload =
          Array.isArray(payload.streams) &&
          streams.some((stream) => stream?.codec_type === "video");
        audioStreams = streams.filter((stream) => stream?.codec_type === "audio").length;
        audioPresent = audioStreams > 0;
        videoDuration = Number(
          streams.find((s) => s?.codec_type === "video")?.duration ?? payload.format?.duration,
        );
        audioDuration = Number(streams.find((s) => s?.codec_type === "audio")?.duration);
      } catch {
        // The structured failure below includes ffprobe's output and the original ffmpeg stderr.
      }
    }
    if (
      probe.code !== 0 ||
      !validPayload ||
      (plan.audioExpected
        ? audioStreams !== 1 ||
          !Number.isFinite(videoDuration) ||
          !Number.isFinite(audioDuration) ||
          audioDuration <= 0 ||
          (plan.audioMustSpanVideo && Math.abs(audioDuration - videoDuration) >= 0.2)
        : audioPresent)
    ) {
      const probeDetail =
        probe.code === 0
          ? `ffprobe reported video=${videoDuration}s audio=${audioDuration}s audio_streams=${audioStreams}`
          : `ffprobe failed (code=${probe.code}): ${stderrExcerpt(probe.stderr)}`;
      return {
        ok: false,
        error: `rendered audio failed validation (${probeDetail})`,
        stderr_tail: stderrExcerpt(
          [r.stderr, probe.stderr, probe.stdout].filter(Boolean).join("\n"),
        ),
        ...((probe.code === 0 ? !listed : !UNREADABLE_BYTES.test(probe.stderr))
          ? { checkNotMade: true }
          : {}),
        warnings: plan.warnings,
      };
    }
  }
  return {
    ok: true,
    final_mp4: ctx.store.toRef(outPath),
    path: ctx.store.toRef(outPath),
    // The PLAN's duration, not the timeline's: a branded export carries the end card, so the
    // canvas length understates the file by ~2s and the model plans against a length that is
    // not what it can play.
    duration_s: Math.round(plan.duration * 1000) / 1000,
    warnings: plan.warnings,
  };
}

async function renderTimelineToPath(
  ctx: ClientToolContext,
  outPath: string,
  // Not optional, and not a boolean flag with a default: branding applies to the class "user
  // deliverable", and a new caller that forgets to opt in would ship an unbranded export while
  // every test still passed. Making it a required choice is the only version of that rule a
  // future caller cannot bypass by omission.
  kind: "deliverable" | "working",
  options: ExportOptions = {},
): Promise<Result> {
  const prepared = await prepareRender(ctx, outPath, kind, options);
  if (!prepared.ok) return prepared.result;
  return executeRender(ctx, prepared.plan, outPath);
}

export async function renderTimelineTool(
  _args: Args,
  ctx: ClientToolContext | null,
): Promise<Result> {
  if (!ctx) return NOT_READY;
  // Internal working render — a regeneratable cache artifact the model iterates
  // on (other NLEs' in-app preview render), NOT the user's deliverable.
  const outPath = await ctx.store.prepareArtifact("renderer/final.mp4");
  return renderTimelineToPath(ctx, outPath, "working");
}

/** The default export filename stem: the project's TITLE (what the person called it, kept in its project.json) when it
 *  yields a usable name, else the basename of the project folder, which is only an id-like slug (`my_film_c8c180`).
 *  Exported so the Save As dialog pre-fills the SAME name the tool would have chosen; a second copy of this rule in
 *  the UI would drift from the one the agent uses. */
export function defaultExportStem(projectDir: string, title?: string): string {
  const base = projectDir
    .replace(/[\\/]+$/, "")
    .split(/[\\/]/)
    .pop();
  return safeName(title ?? "", "") || safeName(base ?? "", "artdaddy-export");
}

/** The open project's title from its project.json, or "" when it has none or the file cannot be read (a store
 *  without `readJson` included): the caller then falls back to the folder name. */
export async function projectTitle(
  store: Pick<ProjectStoreAccess, "projectDir"> & Partial<Pick<ProjectStoreAccess, "readJson">>,
): Promise<string> {
  try {
    const pj = await store.readJson?.<{ name?: unknown }>(
      joinPath(store.projectDir, INTERNAL_DIR, "project.json"),
      {},
    );
    return typeof pj?.name === "string" ? pj.name : "";
  } catch {
    return "";
  }
}

/** {@link defaultExportStem} for an open project: the tool and the Save As dialog both ask this, so both name the
 *  file after the project's title. */
export async function defaultExportStemOf(
  store: Pick<ProjectStoreAccess, "projectDir"> & Partial<Pick<ProjectStoreAccess, "readJson">>,
): Promise<string> {
  return defaultExportStem(store.projectDir, await projectTitle(store));
}

/** Windows refuses these names outright, whatever the extension follows them. */
const RESERVED_DEVICE_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

/** Reduce a user/model-supplied export name to a SAFE filename stem: basename only
 *  (any directory part dropped, so no `..` traversal and no separators), trailing
 *  extension stripped, filesystem-hostile characters removed. Without this an
 *  export `name` like "../../evil" would ride joinPath(Downloads, name) OUT of the
 *  Downloads dir (joinPath does not resolve `..`) and let ffmpeg write to an
 *  arbitrary path — a prompt-injection-reachable arbitrary-write.
 *
 *  A sanitizer has TWO failure directions and this one used to be wrong in the quiet one: it
 *  allowed only `[\w.\- ]`, and `\w` is ASCII, so "Café" was delivered as "Caf" and any name
 *  in a non-Latin script was thrown away entirely and replaced by the project name. So it
 *  DENIES what is actually unsafe or unwritable instead of allowing only what is familiar.
 *  Admitting Unicode admits the bidi overrides with it — "evil\u202Egpj.mp4" renders as
 *  "evilfpm.jpg" — so those and the zero-width characters are denied by name.
 *  `exportStem.property.test.ts` fuzzes both directions. */
export function exportStem(raw: string, fallback: string): string {
  const base = raw.replace(/\\/g, "/").split("/").pop() ?? ""; // drop any directory part
  return safeName(base.replace(/\.[^.]+$/, ""), fallback); // strip a trailing extension
}

/** {@link exportStem} for a name with no extension to strip: a folder, or a stem already cut. */
export function safeName(raw: string, fallback: string): string {
  const cleaned = raw
    // Separators, the Windows-reserved set, C0/C1 controls, and the invisible
    // zero-width/bidi characters used to disguise one filename as another.
    .replace(
      /[\/\\<>:"|?*\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]+/gu,
      "",
    )
    .replace(/^[.\s]+/u, "") // no leading dots, including ones exposed by trimming
    .trim();
  // Bound stems by code point, not UTF-16 unit. Truncation can expose another
  // dot/whitespace boundary, so canonicalize the end after slicing as well.
  const bounded = [...cleaned]
    .slice(0, 80)
    .join("")
    .replace(/[.\s]+$/u, "");
  if (!bounded || RESERVED_DEVICE_NAME.test(bounded)) return fallback;
  return bounded;
}

/** Where an `output_dir` is: a folder NAME inside Downloads, or an absolute path as given. Nothing
 *  is created here; the caller makes the folder only once everything else about the call is valid.
 *  Each look at the filesystem is a check of the export's start, which `cancel` (the export's Cancel,
 *  required) ends with no deadline (exportReads.ts `checkForExport`). */
export async function exportFolder(
  store: Pick<ProjectStoreAccess, "downloadDir" | "artifactPath" | "exists" | "isDirectory">,
  raw: unknown,
  cancel: AbortSignal | undefined,
): Promise<{ ok: true; dir: string; label: string } | { ok: false; error: string }> {
  const s = typeof raw === "string" ? raw.trim() : "";
  const root =
    (await checkForExport(cancel, () => store.downloadDir())) ?? store.artifactPath("exports");
  if (!s) return { ok: true, dir: root, label: "your Downloads folder" };
  if (isAbsolutePath(s)) {
    const trimmed = s.replace(/\\/g, "/").replace(/(.)\/+$/, "$1");
    // The root of a drive stays a root: "E:" alone means the folder the process happens to be in on drive E.
    const dir = /^[A-Za-z]:$/.test(trimmed) ? `${trimmed}/` : trimmed;
    const there = await checkForExport(cancel, () => store.exists(dir).catch(() => false));
    if (there && !(await checkForExport(cancel, () => store.isDirectory(dir))))
      return { ok: false, error: `output_dir '${s}' is a file, not a folder.` };
    return { ok: true, dir, label: dir };
  }
  if (/[\\/]/.test(s))
    return {
      ok: false,
      error: `output_dir must be a folder name, which is made inside Downloads, or an absolute path (got '${s}').`,
    };
  const name = safeName(s, "");
  if (!name) return { ok: false, error: `output_dir '${s}' is not a usable folder name.` };
  return { ok: true, dir: joinPath(root, name), label: `'${name}' in your Downloads folder` };
}

/** A name in `dir` that no file has, this call has not handed out and no export holds or is to have (exportQueue.ts
 *  {@link isNameSpokenFor}): "stem.ext", then "stem 2.ext"... Compared without case, as Windows and macOS compare names.
 *  Each look is a check of the export's start, which `cancel` (required) ends with no deadline (exportReads.ts). */
export async function freeName(
  store: Pick<ProjectStoreAccess, "exists">,
  dir: string,
  stem: string,
  ext: string,
  taken: Set<string>,
  cancel: AbortSignal | undefined,
): Promise<{ filename: string; path: string }> {
  for (let n = 1; n <= 999; n++) {
    const filename = n === 1 ? `${stem}${ext}` : `${stem} ${n}${ext}`;
    const path = joinPath(dir, filename);
    if (taken.has(path.toLowerCase()) || isNameSpokenFor(path)) continue;
    if (await checkForExport(cancel, () => store.exists(path).catch(() => false))) continue;
    taken.add(path.toLowerCase());
    rememberPrivateNames([filename]);
    return { filename, path };
  }
  const filename = `${stem} ${Date.now()}${ext}`;
  rememberPrivateNames([filename]);
  return { filename, path: joinPath(dir, filename) };
}

/** Where a deliverable is written before it is renamed into place: hidden, and without a video
 *  extension, so a partial a crash leaves cannot pass for a finished file (UJ-022). */
export function stagingPathFor(destPath: string): string {
  const slash = Math.max(destPath.lastIndexOf("/"), destPath.lastIndexOf("\\"));
  return `${destPath.slice(0, slash + 1)}.${destPath.slice(slash + 1)}.${Math.random().toString(36).slice(2, 8)}.partial`;
}

export type ExportDest =
  { ok: true; path: string; filename: string; defaulted: boolean } | { ok: false; error: string };

/**
 * The ONE rule for where an export deliverable is written. Both doors go through it:
 * the menu supplies the path the user chose in the Save As dialog, the agent usually
 * supplies nothing. Mirrors other NLEs' `exportDestination(outputPath:mode:format:)` —
 * given a path, honour it after validating; given none, write a project-named file into
 * the OS Downloads dir. Keeping this in one function is why a hand-typed agent path and
 * a picked UI path cannot land under different rules.
 *
 * The two branches deliberately differ on overwriting, exactly as other NLEs does:
 *   - explicit `output_path` OVERWRITES. Something already asked — the Save As dialog
 *     prompts to replace, and an agent path was named by the user.
 *   - the DEFAULT destination never clobbers: nobody chose it, so a second export must
 *     not silently destroy the first deliverable. It de-dupes to "name 2.mp4",
 *     "name 3.mp4" … (other NLEs' `uniqueExportURL`; Adobe Media Encoder does the same
 *     with a numeric suffix rather than overwriting).
 */
export async function exportDestination(
  store: Pick<ProjectStoreAccess, "exportPath" | "projectDir" | "isDirectory" | "exists"> &
    Partial<Pick<ProjectStoreAccess, "readJson">>,
  opts: { name?: string; outputPath?: unknown },
  /** The export's Cancel, required: every look at the filesystem here is a check of the export's start, which it ends with no deadline
   *  (exportReads.ts `checkForExport`). */
  cancel: AbortSignal | undefined,
): Promise<ExportDest> {
  const raw = typeof opts.outputPath === "string" ? opts.outputPath.trim() : "";
  if (!raw) {
    // Export is the user's DELIVERABLE: render straight into the OS Downloads dir
    // (NLE-style — never inside the project, nothing tracks it). The name is
    // sanitized to a bare basename so it can't traverse out of Downloads.
    const stem = exportStem(
      String(opts.name ?? "").trim(),
      await checkForExport(cancel, () => defaultExportStemOf(store)),
    );
    // Bounded: `exists` that always answers true (or a pathological folder) must not spin
    // forever in the render path. A thrown `exists` means "can't tell" — treat the name as
    // free, which is exactly today's behaviour rather than a refusal to export.
    for (let n = 1; n <= 999; n++) {
      const filename = n === 1 ? `${stem}.mp4` : `${stem} ${n}.mp4`;
      rememberPrivateNames([filename]);
      const path = await checkForExport(cancel, () => store.exportPath(filename));
      if (isNameSpokenFor(path)) continue;
      if (!(await checkForExport(cancel, () => store.exists(path).catch(() => false))))
        return { ok: true, path, filename, defaulted: true };
    }
    const filename = `${stem} ${Date.now()}.mp4`;
    return {
      ok: true,
      path: await checkForExport(cancel, () => store.exportPath(filename)),
      filename,
      defaulted: true,
    };
  }
  if (!isAbsolutePath(raw))
    return { ok: false, error: `output_path must be an absolute path (got '${raw}').` };
  // An existing directory would make ffmpeg fail with an unreadable muxer error; and a bare
  // `.../folder` is far likelier to mean "put it in here" than "overwrite this folder".
  if (await checkForExport(cancel, () => store.isDirectory(raw)))
    return {
      ok: false,
      error: `output_path '${raw}' is a folder; include the filename, e.g. '${raw}/video.mp4'.`,
    };
  const cut = Math.max(raw.lastIndexOf("/"), raw.lastIndexOf("\\"));
  const head = cut > 0 ? raw.slice(0, cut) : "";
  // `C:\out.mp4` leaves head="C:", which is the process's CURRENT dir on that drive, not its
  // root. Spell the root out so the existence check and the join both mean the same place.
  const parent = /^[a-zA-Z]:$/.test(head) ? `${head}/` : head;
  const base = raw.slice(cut + 1);
  if (!base) return { ok: false, error: `output_path '${raw}' has no filename.` };
  const dot = base.lastIndexOf(".");
  const ext = dot > 0 ? base.slice(dot + 1).toLowerCase() : "";
  // The client renders mp4 and nothing else. Silently writing mp4 bytes into a `.mov` the
  // user asked for is worse than refusing: the file plays, so the mislabel is never noticed.
  if (ext && ext !== "mp4")
    return { ok: false, error: `mp4 exports must end in .mp4 (got '.${ext}').` };
  const filename = ext ? base : `${base}.mp4`;
  rememberPrivateNames([filename]);
  // Deliberately NOT checking that the parent folder exists: `isDirectory` degrades to
  // "listing it yields children" on a filesystem without stat, which cannot tell an EMPTY
  // folder from a missing one — and refusing a valid empty destination is worse than
  // letting ffmpeg report the missing directory itself.
  return {
    ok: true,
    path: parent ? joinPath(parent, filename) : `/${filename}`,
    filename,
    defaulted: false,
  };
}

/** Filenames of linked media whose file is gone (the store's offline rule), limited to what THIS
 *  timeline actually uses.
 *
 *  Scoped to the timeline because it iterates the LIBRARY: an offline row that no clip
 *  references blocked every export of every timeline until the user found and deleted it.
 *  Deleting a source you have stopped using is ordinary housekeeping, so this refused a render
 *  it could have completed perfectly. `timeline` null (unreadable) falls back to checking
 *  everything — a preflight that cannot read the timeline should not go quiet. Runs before the
 *  export is prepared: the catalog's read and each linked file's presence are checks of the
 *  export's start, which its Cancel (`ctx.signal`) ends with no deadline (exportReads.ts). */
export async function offlineSources(
  ctx: ClientToolContext,
  timeline: Timeline | null,
): Promise<string[]> {
  const used = timeline ? usedMediaRefs(timeline) : null;
  const out: string[] = [];
  for (const clip of await checkForExport(ctx.signal, () => ctx.store.listClips())) {
    if (used && !referencedBy(clip, used)) continue;
    if (await checkForExport(ctx.signal, () => ctx.store.isOffline(clip)))
      out.push(String(clip.filename || clip.path.split(/[\\/]/).pop() || clip.id));
  }
  return out;
}

/** Every media_ref a clip on the timeline names. */
function usedMediaRefs(timeline: Timeline): Set<string> {
  const refs = new Set<string>();
  for (const track of timeline.tracks ?? [])
    for (const clip of track.clips ?? []) {
      const ref = (clip as Record<string, unknown>).media_ref;
      if (typeof ref === "string" && ref) refs.add(ref.replace(/\\/g, "/"));
    }
  return refs;
}

/** A clip can be named by its id, its path, its filename or an alias — match on any of them
 *  rather than the id alone, so a project that refers to media the older way still counts as
 *  referencing it (missing one here would SKIP a real offline file, not just fail to skip). */
function referencedBy(clip: LibraryClip, used: Set<string>): boolean {
  const names = [clip.id, clip.path, clip.filename, ...(clip.aliases ?? [])];
  return names.some((n) => typeof n === "string" && n && used.has(n.replace(/\\/g, "/")));
}

/** The call as it reads once the person has chosen the folder for the video (the Save to box, or the card's Save
 *  somewhere else): that folder replaces whatever destination the call named, as a folder rather than a file.
 *  Nothing else about the call changes. Pure. */
export function movedArgs(args: Args, dir: string): Args {
  const { output_path: _path, ...rest } = args;
  return { ...rest, output_dir: dir };
}

/** The name a person gave a file in Save As, without its `.mp4`: exactly as typed. Null when the call named no
 *  file. A name typed in Save As is theirs (a version number has dots in it, a title can be long), so it is not
 *  tidied the way a default name is. */
function verbatimStem(path: unknown): string | null {
  const named = typeof path === "string" ? path.trim() : "";
  const stem = named
    .slice(Math.max(named.lastIndexOf("/"), named.lastIndexOf("\\")) + 1)
    .replace(/\.mp4$/i, "");
  return stem === "" ? null : stem;
}

/** The name the person chose with Save As is theirs from the choice on, though the export is admitted later: a finished
 *  film that waits to be saved goes beside it (jobs.rs `claim_export_name`). `made` ends once it is claimed; a claim the
 *  app process refuses leaves the export as it was. */
function claimExportName(path: string): { made: Promise<unknown>; release: () => void } {
  const made = (async () => {
    const port = (await jobSupervisor())?.delivery;
    if (!port) return null;
    const token = `claim-${crypto.randomUUID()}`;
    await port.claim(token, path);
    return () => port.release(token);
  })().catch(() => null);
  return { made, release: () => void made.then((release) => release?.()).catch(() => undefined) };
}

/** What an export was admitted with, which the app's own restart of one drawn in segments keeps to: what stood at the
 *  file the person named (`standingAt`; absent when the app chose a free name itself) and the brand it carried. */
export interface AsAdmitted {
  readonly standing?: string | null;
  readonly brand: Branding | null;
}

/** What is at `path`, as one string: "" for nothing, a file's size and last write. Null when the platform cannot tell. */
async function standingAt(store: ProjectStoreAccess, path: string): Promise<string | null> {
  const seen = await store.lookAt(path);
  if (seen === null) return (await store.exists(path).catch(() => true)) ? null : "";
  if (seen.kind === "missing") return "";
  return seen.kind === "file" && seen.mtimeMs !== null ? `${seen.size}:${seen.mtimeMs}` : null;
}

const drawnParts = (branding: Branding | null): BrandingSwitches => ({
  watermark: !!branding?.watermark,
  endCard: !!branding?.endcard,
});

/** Returns as soon as the export is QUEUED. Everything that can refuse it — validation,
 *  unresolved media, offline sources, a busy destination — still happens in this turn; only the
 *  encode is deferred, and the chat is told when it lands. `retrying` is set only by the chat card's
 *  Try again (see {@link retryOf}), never by the tool call: the rung that failed and the rung this one
 *  starts at. `moved` is the folder the person chose for it instead of the one the call named (the Save
 *  to box of the question about its room, or the card's Save somewhere else), likewise never a tool
 *  argument: it replaces the call's destination, and every Try again after it keeps the folder. */
export async function exportTimelineTool(
  callArgs: Args,
  ctx: ClientToolContext | null,
  retrying?: {
    from: Rung;
    minRung: Rung;
    processor?: true;
    plain?: true;
    /** A Try again, or the app's own restart, of an export drawn in segments (exportQueue.ts `startsUnsegmented`): built without them. */
    unsegmented?: true;
    /** The app's own restart of an export that spent extra memory for speed and stopped for memory: built frugal (ExportOptions `frugal`). */
    frugal?: true;
    restart?: RestartLink;
    /** A Try again, or the app's own restart of one: a file already at its destination is never replaced. */
    noReplace?: true;
    held?: AsAdmitted;
  },
  moved?: MovedTo,
): Promise<Result> {
  // A Save As's name is claimed until the export is admitted to it, or given up (`claimExportName`).
  const claims: Array<() => void> = [];
  try {
    return await exportTimeline(claims, callArgs, ctx, retrying, moved);
  } finally {
    for (const release of claims) release();
  }
}

async function exportTimeline(
  claims: Array<() => void>,
  ...[callArgs, ctx, retrying, moved]: Parameters<typeof exportTimelineTool>
): Promise<Result> {
  if (!ctx) return NOT_READY;
  const args = moved ? movedArgs(callArgs, moved.dir) : callArgs;
  const kept = moved ? verbatimStem(callArgs.output_path) : null;
  const fmt = String(args.format ?? "mp4")
    .trim()
    .toLowerCase();
  if (!["mp4", "video", "mov"].includes(fmt)) {
    return {
      ok: false,
      error: `unsupported export format '${fmt}'; the client renders 'mp4'. NLE interchange (fcpxml) is deferred.`,
    };
  }
  const dest = await exportDestination(
    ctx.store,
    {
      name: String(args.name ?? args.filename ?? ""),
      outputPath: args.output_path,
    },
    ctx.signal,
  );
  if (!dest.ok) return dest;
  // A named folder holds the one file under the default name, numbered past any already there.
  const dirArg = typeof args.output_dir === "string" ? args.output_dir.trim() : "";
  let folder: { dir: string; label: string } | null = null;
  // The name the export was to have, when a file is at it and another was taken: the card says so once it is saved.
  let aside: string | undefined;
  if (dirArg) {
    if (typeof args.output_path === "string" && args.output_path.trim())
      return {
        ok: false,
        error: "pass output_dir for a folder or output_path for one file, not both.",
      };
    const f = await exportFolder(ctx.store, dirArg, ctx.signal);
    if (!f.ok) return f;
    folder = f;
    // Once moved, the file the person named keeps exactly its name (see verbatimStem); any other file takes the
    // default name rule.
    const stem =
      kept ??
      exportStem(
        String(args.name ?? args.filename ?? "").trim(),
        await checkForExport(ctx.signal, () => defaultExportStemOf(ctx.store)),
      );
    const free = await freeName(ctx.store, f.dir, stem, ".mp4", new Set(), ctx.signal);
    Object.assign(dest, { path: free.path, filename: free.filename, defaulted: false });
    // Moved here (Save somewhere else, or the room question's Save to), where a file has its name: the card says why it has another.
    const own = `${stem}.mp4`;
    if (
      moved &&
      free.filename !== own &&
      (await checkForExport(ctx.signal, () =>
        ctx.store.exists(joinPath(f.dir, own)).catch(() => false),
      ))
    ) {
      rememberPrivateNames([own]);
      aside = own;
    }
  }
  if (folder ? kept !== null : !dest.defaulted) {
    const claim = claimExportName(dest.path);
    claims.push(claim.release);
    await checkForExport(ctx.signal, () => claim.made);
  }
  // What stood at a file the person named, as they chose it: the app's restart of a segmented export replaces only that.
  const named = !folder && !dest.defaulted;
  const standing = named
    ? await checkForExport(ctx.signal, () => standingAt(ctx.store, dest.path))
    : undefined;
  // Media linked in place can be moved or deleted between import and export. Premiere renders
  // red "Media Offline" frames; shipping a deliverable with holes in it is worse than being told,
  // so name what is gone. Checked here rather than in runRenderPlan: preview shares that path and
  // must keep working on a project with one missing file. The timeline is read for it as a check
  // of the export's start, which its Cancel ends (exportReads.ts `checkForExport`).
  const offline = await offlineSources(
    ctx,
    await checkForExport(ctx.signal, () => loadTimeline(ctx.store).catch(() => null)),
  );
  if (offline.length)
    return {
      ok: false,
      error:
        `${offline.length} media file${offline.length > 1 ? "s are" : " is"} offline ` +
        `(${offline.join(", ")}). Relink ${offline.length > 1 ? "them" : "it"} in the library, then export again.`,
    };
  // A Try again never replaces a file, nor does the app's own restart of one: the leave to replace was given to the export the
  // person asked for, and the file there now may be another film. It goes beside it. A file the disk cannot answer about is there.
  const noReplace = !!retrying && (!retrying.restart || retrying.noReplace === true);
  // The name the person chose: a Try again may go beside it, and what stood there is still looked at under this name.
  const chosen = dest.path;
  let beside: string | undefined;
  const sure = { exists: (path: string) => ctx.store.existsSure(path).catch(() => true) };
  if (
    noReplace &&
    !folder &&
    !dest.defaulted &&
    (await checkForExport(ctx.signal, () => sure.exists(dest.path)))
  ) {
    const asked = dest.filename;
    const at = dest.path.slice(0, dest.path.lastIndexOf("/"));
    const stem = asked.replace(/\.mp4$/i, "");
    const taken = new Set([dest.path.toLowerCase()]);
    const free = await freeName(sure, at, stem, ".mp4", taken, ctx.signal);
    Object.assign(dest, free);
    beside = besideRetryNote(asked, free.filename);
    aside = asked;
  }
  if (isDestinationReserved(dest.path))
    return {
      ok: false,
      error: `an export to ${dest.filename} is already queued or running; wait for it or choose another name.`,
    };
  // Only the person's own Save As for this export may replace the file it names, and only a file that was there when they chose
  // the name: one saved there while this renders is not theirs to lose. A look that cannot tell leaves the leave as it is. The
  // app's own restart of such an export goes on with that leave, a Try again never does. The app process holds to it at the move
  // itself (jobs.rs `move_into_place`).
  const mayReplace =
    !noReplace &&
    !folder &&
    !dest.defaulted &&
    (await checkForExport(ctx.signal, () => ctx.store.existsSure(dest.path).catch(() => true)));
  // The plan is built against the STAGING path, so the destination only ever receives a finished
  // file. Built here, in the turn, because this is what can still refuse the request. Hidden and
  // without a video extension, so a partial left by a crash cannot pass for a video (UJ-022); the
  // render names the container itself (`-f mp4`) because the name no longer does.
  if (!ctx.store.canRename)
    return {
      ok: false,
      error: "export requires atomic destination-volume staging on this platform",
    };
  const target = stagingPathFor(dest.path);
  // The app's own restart of an export drawn in segments is the export the person started: under the branding it began
  // with, only while what stood at the name they chose is still there, and replacing no file (exportQueue.ts publishes it
  // beside whatever is there when it finishes).
  const restartOfSegments =
    retrying?.restart?.kind === "auto" && retrying.restart.meta.reason === SEGMENTS_RESTART_REASON;
  const prepared = await prepareRender(
    ctx,
    target,
    "deliverable",
    {
      resolution: args.resolution as ExportOptions["resolution"],
      quality: args.quality as ExportOptions["quality"],
      fps: typeof args.fps === "number" ? args.fps : undefined,
      // The call asked for this export without the graphics chip (the tool's `advanced.graphics_chip` 'off'); a Try again keeps it, as it keeps the call.
      ...(args[CHIP_OFF_ARG] === "off" ? { chipOff: true } : {}),
      // A Try again after the graphics chip failed asks for the processor, whatever the app would have chosen.
      ...(retrying?.processor ? { mode: "quality" as const } : {}),
      // A Try again after an export that ran a lean render path builds 0.27.0's recipe (leanOptions.ts `plain`).
      ...(retrying?.plain ? { lean: { plain: true } } : {}),
      // The app's own restart after a memory stop of an export that spent extra memory for speed: today's proven command.
      ...(retrying?.frugal ? { frugal: true } : {}),
      // Long exports in segments (exportSegments.ts): the server's switch takes them away, and so does a start again of one that was drawn in them, and
      // today's streamed plan is built. On, nothing is added. The switch is read again as the export is handed over (`prepareRenderSubmission`, `replan`).
      ...(exportFlag("segments") && !retrying?.unsegmented ? {} : { segments: false }),
    },
    { args, processor: retrying?.processor === true, again: retrying !== undefined },
    restartOfSegments && retrying?.held ? drawnParts(retrying.held.brand) : undefined,
  );
  if (!prepared.ok) return prepared.result;
  // An export the app starts again by itself goes on with the project the first attempt was admitted on: an export is a
  // snapshot, and the minutes of the first attempt are when people keep editing. A project edited since is not started
  // again; the failure stands and the person's own Try again exports the project as it is now.
  if (
    retrying?.restart?.kind === "auto" &&
    retrying.restart.snapshot !== prepared.admission.snapshotSha256
  )
    return {
      ok: false,
      error:
        "the project was edited after this export began, so it was not started again by itself",
    };

  if (restartOfSegments) {
    const held = retrying?.held;
    const now = named
      ? await checkForExport(ctx.signal, () => standingAt(ctx.store, chosen))
      : undefined;
    if (!held || (named && (now === null || now !== held.standing)))
      return {
        ok: false,
        error:
          "the file at the chosen name changed after this export began, so it was not started again by itself",
      };
    // The whole brand, the size of the mark included: with no policy this time the mark is drawn full frame.
    if (canonical(prepared.branding ?? null) !== canonical(held.brand))
      return {
        ok: false,
        error:
          "the branding this export would carry changed after it began, so it was not started again by itself",
      };
  }

  const sub = await queueRenderJob(
    prepared.ctx,
    {
      plan: prepared.plan,
      admission: prepared.admission,
      destPath: dest.path,
      stagePath: target,
      filename: dest.filename,
      quality: String(args.quality ?? ""),
      ...(folder ? { outputDirectory: folder.dir } : {}),
      ...(retrying
        ? { minRung: retrying.minRung, retry: { from: retrying.from, to: retrying.minRung } }
        : {}),
    },
    {
      // This request owns where its file goes, so the question about its room can offer another folder.
      movable: true,
      ...(mayReplace ? { mayReplace: true as const } : {}),
      // It is offered the retry below, which the app's own restart runs through (render.ts `planned`).
      restartable: true,
      ...(moved?.story ? { story: moved.story } : {}),
      ...(moved?.waived?.length ? { waived: moved.waived } : {}),
      ...(moved && retrying ? { moved: true as const } : {}),
      ...(retrying?.restart ? { restart: retrying.restart } : {}),
      // Only a Fast export says so: the record of a Quality export is what it always was.
      ...(prepared.route?.quick ? { route: "quick" as const } : {}),
      // If it fails, one click on the chat card starts it again, and the app's own restart starts it the same way: given with the
      // request, so the export has it from the moment it is admitted, however soon it fails.
      startAgain: retryOf(
        callArgs,
        prepared.ctx,
        moved,
        retrying?.plain,
        retrying?.unsegmented,
        undefined,
        noReplace || !mayReplace || undefined,
        { standing, brand: prepared.branding ?? null },
      ),
      ...(beside ? { note: beside } : {}),
      ...(aside ? { aside } : {}),
    },
  );

  // Don't leak the OS Downloads path to the model — return only the filename. When the caller
  // NAMED the destination it already knows the path, so there is nothing to disclose either way.
  const round3 = (s: number) => Math.round(s * 1000) / 1000;
  const total = prepared.plan.duration;
  const card = prepared.branding?.endcardDuration ?? 0;
  // Without this an agent reads the end card's extra seconds as a broken export. A paid plan can leave either part out (art-daddy/backlog#12),
  // and the note then claims only what the file carries.
  const brandNote = !prepared.branding
    ? ""
    : prepared.branding.endcard === null
      ? `The ArtDaddy watermark is added; the end card is disabled for this account: this file runs ${total.toFixed(1)} s, the timeline's length.`
      : `${prepared.branding.watermark ? "The ArtDaddy watermark and end card are added" : "The ArtDaddy end card is added; the corner watermark is disabled for this account"}: this file runs ` +
        `${total.toFixed(1)} s, ${(total - card).toFixed(1)} s of timeline plus a ${card.toFixed(1)} s end card.`;
  // When the caller NAMED the destination it already knows the path, so there is nothing to disclose either way;
  // a folder the person chose in the app is theirs, not the assistant's, and so is its name.
  const where = moved
    ? "The person chose a different folder to save it in."
    : dest.defaulted
      ? "Saving to your Downloads folder."
      : folder
        ? `Saving to ${folder.label}.`
        : "";
  // How long it is expected to take, in the words the card uses: an assistant that started the export is the one who has to tell the
  // person, and used to be told nothing. Only a time worked out from this PC's own earlier exports is told, never a guess.
  const note = [where, brandNote, describeExpectedForAssistant(sub.expected)]
    .filter(Boolean)
    .join(" ");
  return {
    ok: true,
    status: sub.queue_position > 0 ? "queued" : "exporting",
    job_id: sub.job_id,
    queue_position: sub.queue_position,
    format: "mp4",
    saved_to: dest.filename,
    // The Export window's choice this export runs as, and the size of the file it makes: Fast's own, or the one the call named.
    mode: prepared.route?.quick ? "fast" : "quality",
    size: `${prepared.plan.output.width}x${prepared.plan.output.height}`,
    duration_s: round3(total),
    ...(prepared.branding
      ? {
          branding: {
            watermark: prepared.branding.watermark !== null,
            end_card_s: round3(card),
            timeline_s: round3(total - card),
          },
        }
      : {}),
    warnings: prepared.plan.warnings,
    ...(note ? { note } : {}),
  };
}

/** What {@link retryOf} starts an export again from, as plain data: kept with the job the app process runs, so that a page which takes the export over, in a
 *  later launch of the app too, can offer Try again as well ({@link retryOfKept}). */
export interface KeptRequest {
  readonly args: Args;
  readonly mode?: ExportMode;
  readonly route?: ExportRouteSlot;
  /** The folder the person had chosen for it. */
  readonly dir?: string;
  readonly plain?: true;
  readonly unsegmented?: true;
  readonly clip?: ClipAgain;
}

/** How the chat card starts this export again: the same request, on a context that is no longer bound to the
 *  turn that asked (the work outlives it, like the export itself), in the project as it is open now when its
 *  session has changed, with the plan told the rung to start at. It runs through the `export` tool, so the
 *  questions an export asks and the way a refusal is reported are the first attempt's own. `args` is the call as it
 *  was made, and `placed` the folder the person had chosen for it, if any: a Try again starts in that folder, and the
 *  card's Save somewhere else replaces it for this and every later try. `staysPlain` says this export was itself started
 *  plain (a Try again of one that ran a lean render path): it has no lean path of its own on its record, so every Try again
 *  after it stays plain, as the folder does. `staysUnsegmented` says the same of an export started again without segments
 *  (exportQueue.ts `startsUnsegmented`): its own plan is not segmented, so its record cannot say so, and no later attempt is drawn in them.
 *  `clip` says the export is one clip of a call that delivered several files (exportItems.ts): that clip alone is started again, to
 *  the file it was to be, never the call's other files. `noReplace` says this export was itself started so that it replaces
 *  nothing, and every later start keeps that. A person's press is a request of its own, asked for by whoever is signed in
 *  then; the app's own restart goes on for the account whose export failed. */
export function retryOf(
  args: Args,
  ctx: ClientToolContext,
  placed?: MovedTo,
  staysPlain?: true,
  staysUnsegmented?: true,
  clip?: ClipAgain,
  noReplace?: true,
  held?: AsAdmitted,
): ExportRetry & { readonly kept: KeptRequest } {
  const request = { ...args };
  const later = ctx.detach?.() ?? ctx;
  // The Export dialog's pick of Quality or Fast rides on the detached context. A context put together the other way round (the slot added after its `detach` was made)
  // does not have it there, so it is also read from the context the export was asked on: a Try again and the app's own restart start on the route the person chose.
  const route = later.exportRoute ?? ctx.exportRoute;
  const kept: KeptRequest = {
    args: request,
    ...(later.exportMode ? { mode: later.exportMode } : {}),
    ...(route ? { route } : {}),
    ...(placed ? { dir: placed.dir } : {}),
    ...(staysPlain ? { plain: true as const } : {}),
    ...(staysUnsegmented ? { unsegmented: true as const } : {}),
    ...(clip ? { clip } : {}),
  };
  const start: ExportRetry = async (minRung, from, options) => {
    const started = Date.now();
    const open = options.store;
    // The session this export was asked in may have ended since (the project was closed and opened again):
    // the project is the same, the store is the one open now.
    const alive: ClientToolContext =
      open && open.projectDir === later.store.projectDir && !later.store.sessionLive()
        ? { ...later, store: open }
        : later;
    // An export the app starts by itself stops with the signal it is given: a Cancel in the gap before it is admitted
    // reaches every await of its start, as it does for any request.
    const bound: ClientToolContext = options.signal ? { ...alive, signal: options.signal } : alive;
    const work = options.restart?.kind === "auto" ? ctx.work : workNow();
    const where: ClientToolContext = {
      ...bound,
      work,
      ...(route && bound.exportRoute === undefined ? { exportRoute: route } : {}),
    };
    const { exportTool } = await import("./exportItems");
    const folder = options.saveTo ?? placed?.dir;
    const result = await exportTool(
      request,
      where,
      {
        from,
        minRung,
        ...(options.processor ? { processor: true as const } : {}),
        ...(options.restart ? { restart: options.restart } : {}),
        ...(options.plain || staysPlain ? { plain: true as const } : {}),
        ...(options.unsegmented || staysUnsegmented ? { unsegmented: true as const } : {}),
        ...(options.frugal ? { frugal: true as const } : {}),
        ...(clip ? { clip } : {}),
        ...(noReplace ? { noReplace } : {}),
        ...(held ? { held } : {}),
      },
      folder ? { dir: folder } : undefined,
    );
    if (result.ok !== false) {
      const id = (result as { job_id?: unknown }).job_id;
      return { ok: true, ...(typeof id === "string" ? { job_id: id } : {}) };
    }
    const facts = (result as { export_refusal?: ExportRefusalFacts }).export_refusal;
    // A refusal is reported as any other is, so a Try again that came to nothing is not invisible. One the app started
    // by itself is not: nobody asked for it, and it would count as an export blocked at the door.
    if (options.restart?.kind !== "auto")
      void import("../api/exportEvents")
        .then(({ reportExport }) =>
          reportExport(
            refusalReport(facts, {
              elapsed_ms: Date.now() - started,
              operation: "render",
              error: String(result.error ?? ""),
              work,
            }),
          ),
        )
        .catch(() => undefined);
    return facts?.status === "declined"
      ? { ok: false, declined: true }
      : { ok: false, error: String(result.error ?? "the export was refused") };
  };
  return Object.assign(start, { kept });
}

/** {@link retryOf} from what was kept of it, on the context of the page that took the export over. Nothing it starts replaces a
 *  file: the leave to replace was given before, to the page that asked. */
export function retryOfKept(kept: KeptRequest, ctx: ClientToolContext): ExportRetry {
  return retryOf(
    kept.args,
    { ...ctx, exportMode: kept.mode, exportRoute: kept.route },
    kept.dir ? { dir: kept.dir } : undefined,
    kept.plain,
    kept.unsegmented,
    kept.clip,
    true,
  );
}

/** Queue one rendered deliverable: the whole timeline, or a clip on its own. In the app, ffmpeg
 *  runs under the app process rather than the page, so the export outlives a crash of the page;
 *  the job carries what another page needs to finish it (3h part 7). */
export async function queueRenderJob(
  ctx: ClientToolContext,
  job: {
    plan: RenderPlan;
    admission: RenderAdmission;
    destPath: string;
    stagePath: string;
    filename: string;
    quality: string;
    outputDirectory?: string;
    batch?: string;
    /** The gentlest rung already tried, so a second try starts there or gentler (exportPlan.ts). */
    minRung?: Rung;
    /** Set by Try again: the rung that failed and the one asked for, for the export's story. */
    retry?: { from: Rung; to: Rung };
  },
  carry?: Carried,
): Promise<ExportSubmission> {
  return submitExport(await prepareRenderSubmission(ctx, job, carry));
}

/** What a request carries to the queue beside the command: not part of the render and not fingerprinted with it. */
export interface Carried {
  /** The request's producer offers the retry the app's own restart runs through (the export tool does, render.ts `offerExportRetry` after it
   *  queues; a clip exported on its own has none). Only such an export may run the streamed final's x264 on STREAMED_X264_THREADS, which a
   *  memory stop starts again on the old count wherever it comes (render.ts `planned`); absent, the final runs the threads before
   *  art-daddy/backlog#596, so a producer that does not say so is never given threads only a restart makes safe. */
  restartable?: true;
  /** The request owns where its file goes (see {@link ExportSpec.movable}). */
  movable?: true;
  /** See {@link ExportSpec.mayReplace}. */
  mayReplace?: true;
  /** What happened to the request before it started again at another folder (the one story of both). */
  story?: ExportStory;
  /** What the person already said Start anyway to before the move: not asked again. */
  waived?: readonly ExportQuestionKind[];
  /** The person chose the folder as they started it again: the story's retry says so. */
  moved?: true;
  /** The attempt this one continues, when the app (or the person's Switch) started it again: the queue links the two at
   *  the admission, so they are one export to the person and to the assistant. */
  restart?: RestartLink;
  /** Set only for an export that runs as Fast; absent is Quality. Kept on the record and the spec. */
  route?: RouteKind;
  /** How to start the export again (the card's Try again, the app's own restart): the queue registers it as the export is admitted. */
  startAgain?: ExportRetry & { readonly kept?: KeptRequest };
  /** What the card says from the start (a start again that goes beside a file at its destination). */
  note?: string;
  /** See {@link ExportSpec.aside}. */
  aside?: string;
}

/** The population this PC's measurements of a plan's export are kept under and read from (exportOptions.ts `CalibrationEngine`): its
 *  selection's backend, except a long export drawn in segments (`segmentedPlan`), which runs on the one-pass engine's backend as a plain
 *  step sequence but is measured apart, as `segments-v1`. The ONE reading for a plan: what its run is learned under (`prepareRenderSubmission`)
 *  and what its rung, its frugal build and its estimate read (`planned`, the queue through the recorded descriptor). */
export function calibrationEngineOf(plan: RenderPlan): CalibrationEngine {
  return plan.segments ? "segments-v1" : (plan.selection?.backend ?? "file-sequence-v1");
}

/** The project facts this PC's measurements of a plan's export are kept under and read from: the plan's workload, at the size it drew its
 *  timeline at (RenderPlan `drawn`, a Fast export drawn at its delivered size), so a Fast export drawn small is learned apart from one drawn at
 *  the project's size and is matched by the Export dialog's estimate of it (exportRoute.ts `drawnWorkload`). The ONE reading beside
 *  `calibrationEngineOf`: what a run is learned under (`prepareRenderSubmission`) and what its rung and its frugal build read (`planned`). */
export function calibrationWorkloadOf(
  plan: Pick<RenderPlan, "workload" | "drawn">,
): RenderWorkload {
  return plan.drawn
    ? { ...plan.workload, width: plan.drawn.width, height: plan.drawn.height }
    : plan.workload;
}

/** The command of an export at the rung the plan chooses for this PC right now (exportPlan.ts): the gentlest
 *  rung only when this PC's own history says the normal one will not fit its free memory. Decided here, once,
 *  because the command is captured and fingerprinted from this point on. The free memory is read once, here: the
 *  command is built under its ceiling (ExportOptions `memoryCeiling`, so in a one-pass export the graphics chip encodes
 *  the clips' decoders get the threads a share of it holds, decoderBudget.ts), and the rung is chosen on the same
 *  reading, among the rungs that command really has. A PC whose free memory cannot be read gets today's command. And built
 *  frugal (today's proven command, ExportOptions `frugal`) when its settings that spend extra memory for speed are known
 *  not to fit: a peak they reached on this shape on this PC, a stop at a memory limit included, is over what the PC can
 *  give the export now on that same reading (exportPlan.ts `extraMemoryFits`). Nothing measured with them: they run, and a
 *  stop is started again frugal. The streamed final's x264 keeps STREAMED_X264_THREADS (art-daddy/backlog#596) only where they
 *  cannot cost the export its delivery ({@link fourThreadsKept}); elsewhere the export runs what one started with the switches of the
 *  four threads off runs ({@link rebuildSwitchedOff}): the threads before #596 and the encoder's choice made on them, its preset included,
 *  and nothing else changes. Every deliverable is planned here: the export tool's and a clip exported on its own. */
async function planned(
  ctx: ClientToolContext,
  job: Parameters<typeof queueRenderJob>[1],
  restartable: boolean,
): Promise<{ job: Parameters<typeof queueRenderJob>[1]; decision: RungDecision }> {
  const resources = await resourcesNow(job.destPath, ctx.signal);
  const raw = resources?.available_memory_bytes;
  const free = typeof raw === "number" && Number.isFinite(raw) && raw >= 0 ? raw : null;
  const within = (free !== null ? rebuildWithin(job.plan, ceilingBytes(free)) : null) ?? job.plan;
  const history = useExportJob.getState().calibrations;
  const quality = job.quality || "medium";
  // A long export the processor's x264 draws in segments holds two of its encoders at once: kept only where this PC's runs say they fit
  // ({@link segmentsKept}), else the streamed export it replaces, whose four threads are read next.
  const kept = segmentsKept(within, { quality, history, free })
    ? within
    : (rebuilders.get(within)?.({ segments: false }) ?? within);
  // With a switch of the four threads off, and wherever they are not kept, the export is built as one started with the switches off is, its
  // encoder's choice included. The old count with the choice made while they were on was a third command, which neither switch position
  // runs: an 8K canvas delivered at 4K whose four threads did not fit ran x264's own preset on two threads, where the same export started with
  // a switch off runs veryfast on them, because the choice read the four threads' history and not the old count's (review of
  // art-daddy/artdaddy#190, round 6). The preset changes the file, not only the time. The frugal build below, and the app's own restart after
  // a memory stop (built frugal), take the choice made on the old count from the builder (`choiceOnItsThreads`). A segmented export the
  // processor draws is built so too: on the old count it is the streamed export it replaces (exportSegments.ts refuses the old count).
  const built =
    extraThreadsSwitchedOn() && fourThreadsKept(kept, { quality, history, free, restartable })
      ? kept
      : (rebuildSwitchedOff(kept) ?? kept);
  const shape = {
    workload: calibrationWorkloadOf(built),
    output: built.output,
    quality,
    engine: calibrationEngineOf(built),
    encoder: built.encoder ?? ("x264-crf" as const),
  };
  const decision = await decideRung({
    ...shape,
    history,
    destPath: job.destPath,
    signal: ctx.signal,
    minRung: Math.max(rungOf(job.minRung), rungOf(built.rung)),
    ladder: ladderOf(built),
    enabled: exportFlag("plan_rung"),
    resolve: async () => resources,
  });
  const rebuilt = decision.rung > rungOf(built.rung) ? rebuildAtRung(built, decision.rung) : null;
  const plan = rebuilt ?? built;
  const peaks = extraMemoryPeaks(
    shape.workload,
    shape.output,
    shape.quality,
    shape.engine,
    history,
    shape.encoder,
  );
  // Worked out only for an export of a kind that has run with those settings here: every other export is planned as before.
  const frugal =
    peaks.length > 0 &&
    free !== null &&
    spendsExtraMemory(plan) &&
    !extraMemoryFits(peaks, free, rungOf(plan.rung))
      ? rebuildFrugal(plan)
      : null;
  const chosen = frugal ?? plan;
  return { job: chosen === job.plan ? job : { ...job, plan: chosen }, decision };
}

/** Whether an export keeps the streamed final's x264 on STREAMED_X264_THREADS (art-daddy/backlog#596): only where they cannot cost it its
 *  delivery. They hold more memory than the threads before #596, and the plan cannot see that on a PC that never ran them, so:
 *  - only an export the app can start again by itself (`restartable`: its producer offers the retry the app's own restart runs through, it
 *    is not an attempt the app started again, which has used the one restart an export has, and the switches for restarts are on), whose
 *    memory stop is then started again on the old count wherever it comes (exportRestart.ts, the row `extra_memory`);
 *  - and, where this PC ran the same export at the old count and never at four, only while those runs' peaks with what the four threads may
 *    add (STREAMED_X264_EXTRA_BYTES) fit what the PC can give it now, the reading of `extraMemoryFits` given every such run: a run at the
 *    old count is its own measurement whatever else it spent, so one kept without the tag `extra_memory` (an 8K canvas delivered at 4K,
 *    whose producers hand their frames over raw, spends nothing a frugal build leaves out) speaks as one kept with it. Runs at four threads
 *    speak for themselves (the frugal choice of `planned` reads them) once one of them measured its peak: one that measured none (a time and a
 *    file only) says nothing about their memory, so the old count's runs are read as if it were not there. With nothing measured the four
 *  threads run, the restart their net. The old count's runs are read where the export the old count builds is filed: for a segmented
 *  export the processor draws (art-daddy/backlog#606), the streamed export it replaces, never in segments ({@link segmentsKept} reads them
 *  for its two encoders at once).
 *  True for every plan that does not run them. Pure but for the plan's rebuild. */
function fourThreadsKept(
  plan: RenderPlan,
  on: {
    quality: string;
    history: readonly ExportCalibration[];
    free: number | null;
    restartable: boolean;
  },
): boolean {
  if (!runsExtraThreads(plan.encoder)) return true;
  if (!on.restartable) return false;
  const of = (engine: CalibrationEngine, encoder: ExportEncoder) =>
    [plan.workload, plan.output, on.quality, engine, on.history, encoder] as const;
  if (
    on.free === null ||
    predictPeak(
      extraMemoryPeaks(...of(calibrationEngineOf(plan), plan.encoder ?? "x264-crf")),
      rungOf(plan.rung),
    ) !== null
  )
    return true;
  const before = rebuildThreadsBefore(plan);
  if (!before) return true;
  const withFour = encoderPeaks(
    ...of(calibrationEngineOf(before), before.encoder ?? "x264-crf"),
  ).map((sample) =>
    sample.bytes === null ? sample : { ...sample, bytes: sample.bytes + STREAMED_X264_EXTRA_BYTES },
  );
  return peaksFit(withFour, on.free, rungOf(plan.rung));
}

/** Whether a long export the processor's x264 draws in segments (exportSegments.ts, art-daddy/backlog#606) keeps them. SEGMENTS_AT_ONCE
 *  segments run side by side, each its own producer and its own x264 on the streamed final's four threads, so the export holds up to that many
 *  times what the streamed export it replaces holds (on L10, 20 Dec 2026, each piece's x264 peaked within 4% of the one-piece encode's), and
 *  the plan cannot see that on a PC that never ran them. So, where this PC can say what it has free:
 *  - its own runs in segments decide once one of them measured its peak, finished or stopped (the reading of `peaksFit`);
 *  - else its runs of the streamed export on the same four threads, each peak taken SEGMENTS_AT_ONCE times;
 *  - else its runs of the streamed export on the old count, each with what four threads may add (STREAMED_X264_EXTRA_BYTES), taken
 *    SEGMENTS_AT_ONCE times.
 *  Where that does not fit, the export is the streamed one (`segments: false`, today's command), whose four threads {@link fourThreadsKept}
 *  reads next. With nothing measured the segments run, the restart their net: a memory stop of one is started again frugal, streamed on the
 *  old count (exportRestart.ts, the row `extra_memory`, render.ts `spendsExtraMemory`), at whatever point it comes. Every count errs high: two
 *  segments hold two encoders but no more producers than the streamed export's parts. True for every plan that is not one of the processor's
 *  in segments, a chip's included (its segments run each on the chip, under the same ceiling as before). Pure. */
function segmentsKept(
  plan: RenderPlan,
  on: { quality: string; history: readonly ExportCalibration[]; free: number | null },
): boolean {
  if (!plan.segments || !runsExtraThreads(plan.encoder) || on.free === null) return true;
  const rung = rungOf(plan.rung);
  const of = (engine: CalibrationEngine, encoder: ExportEncoder) =>
    [plan.workload, plan.output, on.quality, engine, on.history, encoder] as const;
  const own = encoderPeaks(...of("segments-v1", plan.encoder ?? "x264-crf"));
  if (predictPeak(own, rung) !== null) return peaksFit(own, on.free, rung);
  const side = (samples: PeakSample[], add: number) =>
    samples.map((sample) =>
      sample.bytes === null
        ? sample
        : { ...sample, bytes: (sample.bytes + add) * SEGMENTS_AT_ONCE },
    );
  const streamed = encoderPeaks(...of("partition-pipes-v1", plan.encoder ?? "x264-crf"));
  if (predictPeak(streamed, rung) !== null) return peaksFit(side(streamed, 0), on.free, rung);
  const before = rebuildThreadsBefore(plan);
  if (!before) return true;
  const old = encoderPeaks(...of(calibrationEngineOf(before), before.encoder ?? "x264-crf"));
  return peaksFit(side(old, STREAMED_X264_EXTRA_BYTES), on.free, rung);
}

/** What the PC has for an export now, or null when it cannot be read; never throws. */
async function resourcesNow(
  destPath: string,
  signal?: AbortSignal,
): Promise<ExportResources | null> {
  try {
    return await resolveExportResources(destPath, signal);
  } catch {
    return null;
  }
}

/** A chip's plan is checked once more as it is handed over (exportChoice.ts, I-S4-1): the choice was made a moment ago,
 *  but a chip may have been set aside since (it failed an export, or the server switched its maker off). It must still
 *  be one that has proven itself on this PC; otherwise this is the same export on the processor. */
async function onProvenEncoder(
  ctx: ClientToolContext,
  job: Parameters<typeof queueRenderJob>[1],
): Promise<Parameters<typeof queueRenderJob>[1]> {
  const encoder = job.plan.encoder ?? "x264-crf";
  if (!encoder.startsWith("chip-")) return job;
  const maker = encoder.slice("chip-".length) as ChipMaker;
  const sizeClass = sizeClassOf(job.plan.output.width, job.plan.output.height, job.plan.output.fps);
  const found = sizeClass
    ? await findChip(sizeClass, { allowRun: false, signal: ctx.signal })
    : null;
  if (found?.chip?.maker === maker) return job;
  const back = rebuildOnProcessor(job.plan);
  if (!back)
    throw new Error(
      "the graphics chip is not available for this export any more. Choose Quality and export again.",
    );
  return { ...job, plan: back };
}

/** The submission of an export built in segments, built again without them from the same snapshot (the plan's own builder, everything else as
 *  it was: `segments: false` is today's command, byte for byte), as the queue asks for it once the server's switch is off (`replan`). Throws
 *  when the plan cannot be built again: the switch is not passed over. */
async function unsegmentedSubmission(
  ctx: ClientToolContext,
  original: Parameters<typeof queueRenderJob>[1],
  carry?: Carried,
): Promise<Parameters<typeof submitExport>[0]> {
  const plan = rebuilders.get(original.plan)?.({ segments: false });
  if (!plan) throw new Error("the export could not be built without segments; export it again");
  return prepareRenderSubmission(ctx, { ...original, plan }, carry);
}

/** Whether the app can start an export again by itself after a memory stop (exportRestart.ts): its producer offers the retry the restart runs
 *  through, the chain it joins has not used its one automatic restart (this attempt is not that restart, and a switch does not reset it,
 *  exportAttempts.ts), and the switches for restarts are on now ({@link extraThreadsSwitchedOn}). Read as the export is planned, again at the
 *  queue's door and as the render is handed over ({@link handOverGate}): only such an export runs the streamed final's x264 on
 *  STREAMED_X264_THREADS. */
function restartsItself(carry?: Carried): boolean {
  return (
    carry?.restartable === true &&
    carry.restart?.kind !== "auto" &&
    !(carry.restart && attempts.autoRestartsUsed(carry.restart.from) > 0) &&
    extraThreadsSwitchedOn()
  );
}

/** Why the server's switches no longer allow an export to be handed over as it was built ({@link handOverGate}): `restart` for the app's own
 *  restart of a failed export once its switches are off (nothing is started, and the failure it was started for shows: exportQueue.ts
 *  `RestartRefusedError`), `switched` once a switch that shaped the plan no longer allows it (it is built again as they stand, or fails with
 *  nothing started). */
type HandOverRefusal = "restart" | "switched";

/** The server's switches that shaped an export as it was built, and those that let the app start it by itself, read as they stand now
 *  ({@link handOverGate}). */
interface HandOverGate {
  /** Why the plan may no longer be handed to the app process as it was built: null while it may. */
  refusal: () => HandOverRefusal | null;
  /** The same export built again from the same snapshot as the switches stand, for when they no longer allow it. Throws for the app's own
   *  restart once its switches are off: there is nothing to build, and the queue's door refuses it. */
  rebuild: () => Promise<Parameters<typeof submitExport>[0]>;
}

/** The one answer the queue's door reads (the spec's `replan`, exportQueue.ts `confirmExportRequest`) and the hand-over reads once more
 *  (`prepareRenderSubmission`'s `run`, asked by the supervisor after its last wait: jobSupervisor.ts `handOver`), so a switch turned off while
 *  the export waits on anything after the door is read with nothing awaited between the reading and the hand-over. It reads every switch that
 *  shapes how an export already planned is run: for one drawn in segments, `segments` and the chip maker's own switch (segmentMakers.ts): either
 *  takes its segments away, and with them `renderParallel`, the app process running them side by side; and the switches of the four threads
 *  ({@link switchesAllow}: the streamed final's x264 on STREAMED_X264_THREADS, the restart that makes them safe, {@link restartsItself}, and
 *  the encoder's choice they shape). Once a switch of its segments is off the export is built without them
 *  ({@link unsegmentedSubmission}, planned again as the switches of the four threads stand); otherwise it
 *  is planned again as those stand. And it reads, whatever the plan's shape, the switches that let the app start an export by itself: the app's
 *  own restart of a failed export (`carry.restart` of kind `auto`) goes on only while `auto_restart` and its reason's switch are on
 *  (exportRestart.ts `restartSwitchedOn`, the reading the decision to restart made), so one turned off between that decision and the hand-over
 *  (while the restart's launch was prepared, say) starts nothing. Null for a plan no switch shapes and no automatic restart: it runs as it was
 *  built. Read on the plan as it was built: a copy is not known to `rebuilders` or `choicesBefore`, so a structured clone is read for its
 *  segments alone and, as it cannot be built again, refused at the door once they are off. */
function handOverGate(
  ctx: ClientToolContext,
  original: Parameters<typeof queueRenderJob>[1],
  plan: RenderPlan,
  carry?: Carried,
): HandOverGate | null {
  const segmented = Boolean(plan.segments);
  const threads = shapedBySwitches(plan);
  const restart = carry?.restart?.kind === "auto" ? carry.restart : null;
  if (!segmented && !threads && !restart) return null;
  const segmentsAllow = (): boolean =>
    !segmented ||
    (exportFlag("segments") && !segmentMakerSwitchedOff(segmentMakerOf(plan.encoder)));
  const restartAllowed = (): boolean =>
    !restart ||
    restartSwitchedOn(restart.meta.reason, (name) => exportFlag(name as ExportFlagName));
  return {
    refusal: () => {
      if (!restartAllowed()) return "restart";
      return segmentsAllow() && (!threads || switchesAllow(plan, carry)) ? null : "switched";
    },
    rebuild: () => {
      if (!restartAllowed()) return Promise.reject(new RestartRefusedError(RESTART_SWITCHED_OFF));
      return segmentsAllow()
        ? prepareRenderSubmission(ctx, original, carry)
        : unsegmentedSubmission(ctx, original, carry);
    },
  };
}

/** Why an export failed whose plan the server's switches no longer allowed as it was handed over ({@link handOverGate}, read by
 *  `prepareRenderSubmission`'s `run`): nothing ran. Read as a render failure (api/exportReason.ts), never as a memory stop or an interruption:
 *  nothing starts it again by itself, and Try again builds it as the switches stand then. */
const SWITCHED_BEFORE_START =
  "the render was not started: how the app runs this export changed as it was about to start, and nothing ran. Try again starts it the new way.";

/** Why the app's own restart of a failed export did not run ({@link handOverGate}): its switches were turned off as it was about to start. The
 *  queue shows the failure it was started for in its place (exportQueue.ts `RestartRefusedError`); these words reach only the export's ledger
 *  and its report, read as a render failure (api/exportReason.ts), never as a memory stop or an interruption. */
const RESTART_SWITCHED_OFF =
  "the render was not started again: the app's switch for starting a failed export again by itself was turned off as it was about to start, and nothing ran.";

export async function prepareRenderSubmission(
  ctx: ClientToolContext,
  original: Parameters<typeof queueRenderJob>[1],
  carry?: Carried,
): Promise<Parameters<typeof submitExport>[0]> {
  const { job, decision } = await planned(
    ctx,
    await onProvenEncoder(ctx, original),
    restartsItself(carry),
  );
  // Worked out on the plan as it was built (its rebuilds are known only by it, not by a copy): the queue keeps it beside the
  // export, never in the job the app process is handed, for the restart and the plan to read (exportRestart.ts).
  const extraMemory = spendsExtraMemory(job.plan);
  const request = structuredClone(job);
  const renderPlan = request.plan;
  if (
    !renderPlan.selection ||
    renderPlan.selection.version !== 1 ||
    renderPlan.selection.backend !== (renderPlan.transport ?? "file-sequence-v1")
  )
    throw new Error("export requires a captured shared backend-planner decision");
  const contractError = renderContractError(renderPlan);
  if (contractError) throw new Error(`${contractError} at export submission`);
  if (request.admission.version !== 1 || !/^[a-f0-9]{64}$/.test(request.admission.snapshotSha256)) {
    throw new Error("captured export has no supported snapshot fingerprint");
  }
  const requestSha256 = await renderFingerprint(request);
  // The request is checked against its project in the project's gate: a wait of the export's start, which its Cancel ends with no deadline
  // (exportReads.ts `checkForExport`). The check itself is the gate's: the session, and the lease's own check of the Cancel and the origin.
  await checkForExport(ctx.signal, () =>
    runProjectMutation(
      ctx.store.projectDir,
      "admit captured export request",
      async (document, lease) => {
        if (
          !ctx.store.sessionLive() ||
          request.admission.projectDir !== ctx.store.projectDir ||
          (document && request.admission.documentSessionId !== String(document.sessionId))
        ) {
          throw new Error("captured export belongs to a closed or different project session");
        }
        lease?.assertCanCommit();
      },
      { origin: ctx.origin, signal: ctx.signal },
    ),
  );
  const jobs = await jobSupervisor();
  if (renderPlan.transport && !jobs?.delivery)
    throw new Error(
      "streaming export requires the matching native job supervisor; select Standard to switch back",
    );
  const telemetry = {
    duration_s: renderPlan.duration,
    width: renderPlan.output.width,
    height: renderPlan.output.height,
    fps: renderPlan.output.fps,
    quality: request.quality,
    project_id: projectIdOfDir(ctx.store.projectDir),
    visual_layers: renderPlan.workload.peakVisualLayers,
    project_width: renderPlan.workload.width,
    project_height: renderPlan.workload.height,
    // The project as this export was admitted on it: an automatic restart goes on only with this one.
    snapshot_sha256: request.admission.snapshotSha256,
    calibration: {
      workload: calibrationWorkloadOf(renderPlan),
      output: renderPlan.output,
      quality: request.quality || "medium",
      engine: calibrationEngineOf(renderPlan),
      encoder: renderPlan.encoder ?? ("x264-crf" as const),
      revision: EXPORT_SPEED_REVISION,
      // Left out at the normal rung, so every measurement made before rungs existed reads the same.
      ...(rungOf(renderPlan.rung) > 0 ? { rung: rungOf(renderPlan.rung) } : {}),
    },
    // What the plan decided and on what: the rung, the peak it predicted and the free memory it saw.
    plan: {
      rung: rungOf(renderPlan.rung),
      max_rung: decision.maxRung,
      ladder: [...decision.ladder],
      basis: decision.plan.basis,
      predicted_bytes: decision.plan.predictedBytes,
      free_bytes: decision.freeBytes,
      fits: decision.plan.fits,
      needed_free_bytes: decision.plan.neededFreeBytes,
      // Which of the lean render paths ran for this export and why a clip kept 0.27.0's recipe (leanRecord.ts: two closed lists of words, no counts),
      // and whether fix 4 joined spans (only the queue reads it: a failure of such an export is started again plain).
      ...(renderPlan.lean
        ? {
            lean: {
              ran: [...renderPlan.lean.ran],
              kept: [...renderPlan.lean.kept],
              ...(renderPlan.lean.joined ? { joined: true as const } : {}),
              // Drawn in segments and joined by copying (exportSegments.ts): read only by the queue, as `joined` is: a failure of such an
              // export is never started again in segments (exportQueue.ts `startsUnsegmented`).
              ...(renderPlan.lean.segmented ? { segmented: true as const } : {}),
            },
          }
        : {}),
    },
    // How the encoder was chosen: the story's chip test and mode events and the report's encoder, chip and reason.
    ...(renderPlan.choice ? { choice: renderPlan.choice } : {}),
  };
  const plan: ExportJobPlan = {
    contractVersion: renderPlan.contractVersion,
    selection: { ...renderPlan.selection },
    ...(renderPlan.transport ? { transport: renderPlan.transport } : {}),
    duration: renderPlan.duration,
    admission: { ...request.admission },
    manifest: { version: 1, snapshotSha256: request.admission.snapshotSha256, requestSha256 },
    output: { ...renderPlan.output },
    frame: renderPlan.frame,
    ...(renderPlan.steps
      ? { stepDurations: [...renderPlan.steps.map((step) => step.duration), renderPlan.duration] }
      : {}),
    ...(renderPlan.segments && renderPlan.steps
      ? {
          stepRoles: [
            ...renderPlan.steps.map((step) => step.role ?? ("segment" as const)),
            "join" as const,
          ],
        }
      : {}),
    audioMustSpanVideo: renderPlan.audioMustSpanVideo,
    audioExpected: renderPlan.audioExpected,
    warnings: [...renderPlan.warnings],
    sources: renderPlan.sources.map((source) => ({ ...source })),
  };
  const submittedAt = Date.now();
  // Read on the plan as it was built (its rebuilds and the choice kept beside it are known only by it, not by a copy).
  const gate = handOverGate(ctx, original, job.plan, carry);
  return {
    store: ctx.store,
    dependencies: [...renderPlan.dependencies],
    destPath: request.destPath,
    stagePath: request.stagePath,
    filename: request.filename,
    // Present only when the AGENT called this tool; the Export menu runs it with no origin.
    origin: ctx.origin,
    // Whoever asked for it: planning it took a while, and another account can have signed in since.
    owner: exportOwnerOf(ctx.work),
    via: exportVia(ctx),
    ...(request.retry
      ? { retry: { ...request.retry, ...(carry?.moved ? { moved: true as const } : {}) } }
      : {}),
    ...(carry?.movable ? { movable: true as const } : {}),
    ...(carry?.mayReplace ? { mayReplace: true as const } : {}),
    ...(carry?.story ? { story: carry.story } : {}),
    ...(carry?.waived?.length ? { waived: carry.waived } : {}),
    ...(carry?.restart ? { restart: carry.restart } : {}),
    ...(carry?.route ? { route: carry.route } : {}),
    ...(carry?.startAgain ? { startAgain: carry.startAgain } : {}),
    ...(carry?.note ? { note: carry.note } : {}),
    ...(carry?.aside ? { aside: carry.aside } : {}),
    ...(extraMemory ? { extraMemory: true as const } : {}),
    // The switches that shaped this export (`handOverGate`: segments, the four threads and the restart they need) are read at the queue's door
    // (exportQueue.ts `confirmExportRequest`): once one no longer allows the plan as it was built, the same export is built again from the same
    // snapshot as they stand and goes through this function again (planned, its request fingerprinted afresh, its job described anew): without
    // segments once `segments` is off, today's command; on the threads before art-daddy/backlog#596 once the app can no longer start it again by
    // itself (`restartsItself`: a switch of the restart turned off while a question about the room for the file was up, say); with the choice
    // made on those threads once a choice they shape (`choiceBefore`) is no longer theirs. The app's own restart of a failed export is refused
    // there once its switches are off (`rebuild` throws). Read once more as the render is handed over (`run`
    // below): one turned off after the door is not handed over. An export the app process already holds, queued there behind another or
    // running, runs as it was handed over: that guarantee is for exports not handed over.
    ...(gate ? { replan: async () => (gate.refusal() === null ? null : gate.rebuild()) } : {}),
    submissionSignal: ctx.signal,
    workload: renderPlan.workload,
    ...(renderPlan.drawn ? { drawn: { ...renderPlan.drawn } } : {}),
    ...(request.outputDirectory ? { outputDirectory: request.outputDirectory } : {}),
    // Describes the artifact the plan will produce, captured here because a failed encode
    // leaves no file to measure and the metric still has to say what was attempted.
    meta: telemetry,
    supervisor: jobs ?? undefined,
    ...(request.batch ? { batch: request.batch } : {}),
    run: async (signal, jobId, submittedMeta) => {
      // Not bound to the turn: it is over by the time ffmpeg runs, and Stop, the next message or a
      // project switch must not kill a render nobody cancelled. Only the queue's signal reaches it.
      const base = ctx.detach?.() ?? ctx;
      // The switches that shaped this export (`handOverGate`: segments, the four threads and the restart they need), and those that let the app
      // start it by itself when it is the app's own restart of a failed export, read once more as the render is handed to the app process, after
      // the supervisor's last wait and with nothing awaited between the reading and the hand-over (jobSupervisor.ts `handOver`, asked by the
      // supervisor once the launch is prepared and its IPC loaded; at the start of the run where no app process takes it): a plan they no longer
      // allow (a switch turned off after the queue's door, while the export's delivery was prepared, while it waited behind another or while its
      // launch was prepared) is not handed over, and the export fails with nothing started. Try again builds it as they stand then, through the
      // door. A restart they no longer allow fails as `RestartRefusedError`: the queue shows the failure it was started for, and starts nothing.
      const stop: { why: "restart" | "switched" | null } = { why: null };
      const allowed = (): boolean => {
        stop.why = gate ? gate.refusal() : null;
        return stop.why === null;
      };
      const refused = (): Error =>
        stop.why === "restart"
          ? new RestartRefusedError(RESTART_SWITCHED_OFF)
          : new ExportRunError(SWITCHED_BEFORE_START);
      if (!jobs && !allowed()) throw refused();
      // Every command this export starts through the page (the checks of the finished file, the explanation of a failure) is the
      // export's own: the app starts it owned by the app and at full speed (command.ts `exportRunner`, round 2 of #160's review).
      // The render itself is the app's job, started by the app's own door (jobs/budget.rs).
      const pageRunner = exportRunner(base.runner);
      const runner = jobs
        ? supervisedRunner(pageRunner, jobs, {
            id: jobId,
            lane: "export",
            ...(gate ? { handOver: allowed } : {}),
            meta: {
              kind: "export",
              ...(renderPlan.transport ? { renderTransport: renderPlan.transport } : {}),
              // A segmented export (exportSegments.ts): its sound and its segments depend on nothing but the export's sources, and the join on
              // all of them, so the app process may run several of them at once (the commands' indices, inclusive, and how many at once). An
              // app process that does not read it runs them one after another, as every step sequence runs.
              ...(renderPlan.segments && renderPlan.steps
                ? {
                    renderParallel: {
                      independent: [0, renderPlan.steps.length - 1],
                      width: segmentsAtOnce(segmentMakerOf(renderPlan.encoder), SEGMENTS_AT_ONCE),
                    },
                  }
                : {}),
              // Whether the app process prints what the export's processes have used on the job's output, which the
              // "no progress" stop reads (the `idle_rule` switch, read as the job is handed over). Silence means on.
              activityMarks: exportFlag("idle_rule"),
              projectDir: ctx.store.projectDir,
              destPath: request.destPath,
              stagePath: request.stagePath,
              filename: request.filename,
              // Who started the export, from its chain (exportAttempts.ts) and not from this context: an attempt the app starts again
              // runs on a context with no turn, and a page that reloads wakes the chat from this field alone.
              startedBy: attempts.startedBy(jobId),
              submittedAt,
              plan,
              telemetry: submittedMeta ?? telemetry,
              ...(carry?.startAgain?.kept ? { again: carry.startAgain.kept } : {}),
            },
          })
        : pageRunner;
      const detached: ClientToolContext = { ...base, runner, signal };
      const res = (await executeRender(detached, renderPlan, request.stagePath)) as {
        ok?: boolean;
        error?: string;
        stderr_tail?: string;
        checkFailed?: boolean;
        checkNotMade?: boolean;
        warnings?: string[];
      };
      if (stop.why !== null) throw refused();
      if (!res.ok && carry?.restart && String(res.error).includes(RESTART_SOURCES_CHANGED))
        throw new RestartRefusedError(
          `${RESTART_SOURCES_CHANGED}: a file this export reads is not what its first attempt read`,
        );
      if (!res.ok)
        throw new ExportRunError(
          String(res.error ?? "render failed"),
          typeof res.stderr_tail === "string" ? res.stderr_tail : undefined,
          res.checkFailed === true,
          res.checkNotMade === true,
        );
      return { warnings: res.warnings ?? [] };
    },
  };
}
